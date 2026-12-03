/**
 * 平台 OAuth 2.0 Device Flow（浏览器版）。
 *
 * 协议与桌面端 src/services/platformAuth.ts 同源（同一 client_id / 路径 / 响应形状），
 * 但桌面端 service 有 `window.host` 守卫，纯浏览器不能直接复用，此处独立实现一份轻量版。
 *
 * 凭证只保存在 sessionStorage：管理端是开发员工具，关掉标签页即登出，不把 refreshToken 落到磁盘。
 * 上传接口需要的是短时效 accessToken；过期后重新走 device flow，不做 refresh_token 续期
 * （避免和桌面端并发续期触发服务端 refresh_token 轮换竞态）。
 */

import { joinApiUrl } from '@/src/utils/url';
import { describeErrorMessage } from '@/src/utils/errorCauses';

export const PLATFORM_OAUTH_CLIENT_ID = 'TOOLS';
export const DEVICE_CODE_PATH = '/identity/oauth/device/code';
export const TOKEN_PATH = '/identity/oauth/token';

export interface DeviceCodeInfo {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
  expiresAt: number;
}

export interface PlatformSession {
  accessToken: string;
  expiresAt: number;
  tenantId: string;
  platformBaseUrl: string;
  authenticatedAt: string;
}

const SESSION_STORAGE_KEY = 'smartlink_admin_session';

export class PlatformAuthError extends Error {
  readonly kind: 'device_code_failed' | 'poll_terminal' | 'expired' | 'cancelled' | 'network';
  readonly status?: number;

  constructor(kind: PlatformAuthError['kind'], message: string, status?: number) {
    super(message);
    this.name = 'PlatformAuthError';
    this.kind = kind;
    this.status = status;
  }
}

/** 申请设备授权码 */
export async function requestDeviceCode(
  platformBaseUrl: string,
  fetchImpl: typeof fetch = fetch
): Promise<DeviceCodeInfo> {
  const form = new URLSearchParams({ client_id: PLATFORM_OAUTH_CLIENT_ID });
  let response: Response;
  try {
    response = await fetchImpl(joinApiUrl(platformBaseUrl, DEVICE_CODE_PATH), {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form,
    });
  } catch (error) {
    throw new PlatformAuthError('network', `无法连接平台网关: ${error instanceof Error ? error.message : String(error)}`);
  }

  const body = (await response.json().catch(() => ({}))) as {
    device_code?: string;
    user_code?: string;
    verification_uri?: string;
    verification_uri_complete?: string;
    expires_in?: number;
    interval?: number;
    error?: string;
    error_description?: string;
    msg?: string;
    data?: Record<string, unknown>;
  };
  const payload = { ...body, ...(body.data && typeof body.data === 'object' ? (body.data as Record<string, unknown>) : {}) };
  if (!response.ok || !payload.device_code) {
    const detail = payload.error_description || payload.error || payload.msg || `HTTP ${response.status}`;
    throw new PlatformAuthError('device_code_failed', `申请设备授权码失败: ${detail}`, response.status);
  }

  const expiresIn = Number(payload.expires_in || 600);
  return {
    deviceCode: String(payload.device_code),
    userCode: String(payload.user_code || ''),
    verificationUri: String(payload.verification_uri_complete || payload.verification_uri || joinApiUrl(platformBaseUrl, '/login')),
    expiresIn,
    interval: Number(payload.interval || 5),
    expiresAt: Date.now() + expiresIn * 1000,
  };
}

/**
 * 轮询换取 token。
 * authorization_pending 时继续；slow_down 时拉长间隔；access_denied / 错误码为终止态时抛错。
 */
export async function pollDeviceToken(
  platformBaseUrl: string,
  deviceCode: string,
  options: {
    expiresIn: number;
    interval: number;
    signal?: AbortSignal;
    onAttempt?: (attempt: number) => void;
    fetchImpl?: typeof fetch;
    sleep?: (ms: number) => Promise<void>;
  }
): Promise<PlatformSession> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const deadline = Date.now() + options.expiresIn * 1000;
  let intervalSec = Math.max(2, options.interval);
  let attempt = 0;

  while (Date.now() < deadline) {
    if (options.signal?.aborted) throw new PlatformAuthError('cancelled', '授权流程已被用户取消');
    await sleep(intervalSec * 1000);
    if (options.signal?.aborted) throw new PlatformAuthError('cancelled', '授权流程已被用户取消');

    attempt += 1;
    options.onAttempt?.(attempt);

    const form = new URLSearchParams({
      grant_type: 'device_code',
      client_id: PLATFORM_OAUTH_CLIENT_ID,
      device_code: deviceCode,
    });
    let response: Response;
    try {
      response = await fetchImpl(joinApiUrl(platformBaseUrl, TOKEN_PATH), {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form,
      });
    } catch {
      continue;
    }

    const body = (await response.json().catch(() => ({}))) as {
      access_token?: string;
      expires_in?: number;
      tenant_id?: string;
      error?: string;
      error_description?: string;
      msg?: string;
      data?: { access_token?: string; expires_in?: number; tenant_id?: string };
    };
    const payload = { ...body, ...(body.data ?? {}) };

    if (response.ok && payload.access_token) {
      const expiresIn = Number(payload.expires_in || 3600);
      const session: PlatformSession = {
        accessToken: payload.access_token,
        expiresAt: Date.now() + expiresIn * 1000,
        tenantId: payload.tenant_id || 'DEFAULT',
        platformBaseUrl,
        authenticatedAt: new Date().toISOString(),
      };
      saveSession(session);
      return session;
    }

    const errCode = String(payload.error || body.error || body.msg || '').toLowerCase();
    if (errCode.includes('authorization_pending')) continue;
    if (errCode.includes('slow_down')) {
      intervalSec += 5;
      continue;
    }
    if (errCode.includes('access_denied')) {
      throw new PlatformAuthError('poll_terminal', '用户拒绝了授权');
    }
    // 5xx 视为瞬时故障继续轮询；其余按终止态
    if (response.status >= 500) continue;
    throw new PlatformAuthError(
      'poll_terminal',
      `换取 token 失败: ${payload.error_description || payload.error || payload.msg || `HTTP ${response.status}`}`,
      response.status
    );
  }
  throw new PlatformAuthError('expired', '设备授权码已过期，请重新发起登录');
}

export function loadSession(): PlatformSession | null {
  try {
    const raw = sessionStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PlatformSession;
    if (!parsed.accessToken || typeof parsed.expiresAt !== 'number') return null;
    return parsed;
  } catch {
    return null;
  }
}

export function saveSession(session: PlatformSession): void {
  sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
}

export function clearSession(): void {
  sessionStorage.removeItem(SESSION_STORAGE_KEY);
}

/** 判定 token 有效时预留的 skew：避免拿着临界 token 发请求 */
export const SESSION_FRESH_MARGIN_MS = 30_000;

/** token 是否仍有效（预留 SESSION_FRESH_MARGIN_MS skew，避免拿着临界 token 发请求） */
export function isSessionFresh(session: PlatformSession | null, now = Date.now()): session is PlatformSession {
  return Boolean(session && session.expiresAt - now > SESSION_FRESH_MARGIN_MS);
}
