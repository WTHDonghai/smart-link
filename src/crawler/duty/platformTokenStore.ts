import path from 'node:path';
import fs from 'node:fs';
import type { PlatformAuthTokens } from '../../types';
import { resolveUserDataDir } from '../paths';
import { saveTokensToStorage, clearTokensFromStorage } from '../../services/platformAuth';
import { logger } from '../../services/logger';

export interface FilePersistenceResult {
  success: boolean;
  error?: string;
}

/** 租户标识读缓存：键为 token 文件的 (mtime, size)，文件重写后自动失效 */
let tenantIdCache: { key: string; value: string } | null = null;

/**
 * 获取 Electron 标准用户数据目录下的 Token 缓存文件路径
 */
export function getDefaultTokenCacheFile(): string {
  return path.join(resolveUserDataDir(), 'platform-token.json');
}

/**
 * 从本地安全配置文件中读取 PlatformAuthTokens
 */
export function loadPlatformTokenFile(filePath = getDefaultTokenCacheFile()): PlatformAuthTokens | null {
  try {
    if (!fs.existsSync(filePath)) {
      return null;
    }
    const raw = fs.readFileSync(filePath, 'utf-8');
    if (!raw.trim()) {
      return null;
    }

    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }

    const accessToken = typeof parsed.accessToken === 'string' ? parsed.accessToken.trim() : '';
    const refreshToken = typeof parsed.refreshToken === 'string' ? parsed.refreshToken.trim() : '';
    const expiresAt = Number(parsed.expiresAt || 0);

    if (!accessToken || !refreshToken || !expiresAt) {
      return null;
    }

    return {
      accessToken,
      refreshToken,
      expiresAt,
      tokenType: typeof parsed.tokenType === 'string' ? parsed.tokenType : 'bearer',
      platformBaseUrl: typeof parsed.platformBaseUrl === 'string' ? parsed.platformBaseUrl : '',
      tenantId: typeof parsed.tenantId === 'string' ? parsed.tenantId : 'DEFAULT',
      authenticatedAt: typeof parsed.authenticatedAt === 'string' ? parsed.authenticatedAt : new Date().toISOString(),
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
    };
  } catch (error) {
    logger.warn('[平台凭证] 读取本地 Token 缓存文件异常', {
      module: 'AUTH',
      details: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * 当前登录租户标识，供接口失败上下文透出（通知里的「失败租户」）。
 *
 * token 文件每次续期/重登都会重写且 updatedAt 随之变化，以它作缓存键：
 * 切换租户登录后下一次读取即拿到新值，同时避免值守热路径上反复同步读盘。
 * 读不到或值缺失时如实返回 unknown，不猜测。
 */
export function resolveDutyTenantId(filePath: string = getDefaultTokenCacheFile()): string {
  try {
    const stat = fs.statSync(filePath);
    const cacheKey = `${stat.mtimeMs}:${stat.size}`;
    const cached = tenantIdCache;
    if (cached && cached.key === cacheKey) {
      return cached.value;
    }
    const tenantId = loadPlatformTokenFile(filePath)?.tenantId?.trim();
    const resolved = tenantId && tenantId !== 'DEFAULT' ? tenantId : 'unknown';
    tenantIdCache = { key: cacheKey, value: resolved };
    return resolved;
  } catch {
    return 'unknown';
  }
}

/**
 * 安全持久化 Token 至本地标准用户数据目录（0o600 权限）
 */
export function savePlatformTokenFile(
  tokens: PlatformAuthTokens,
  filePath = getDefaultTokenCacheFile()
): FilePersistenceResult {
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(filePath, JSON.stringify(tokens, null, 2), {
      encoding: 'utf-8',
      mode: 0o600,
    });
    return { success: true };
  } catch (error) {
    const message = `写入平台凭证文件失败: ${error instanceof Error ? error.message : String(error)}`;
    logger.warn('[平台凭证] 写入本地 Token 缓存文件异常', {
      module: 'AUTH',
      details: message,
    });

    return { success: false, error: message };
  }
}

/**
 * 清除本地 Token 缓存文件
 */
export function clearPlatformTokenFile(filePath = getDefaultTokenCacheFile()): void {
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch (error) {
    logger.warn('[平台凭证] 删除本地 Token 缓存文件异常', {
      module: 'AUTH',
      details: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Node.js 运行时宿主初始化：从标准 userData 目录读取已存 Token 并注入内存
 */
export function initNodePlatformTokens(filePath = getDefaultTokenCacheFile()): PlatformAuthTokens | null {
  const tokens = loadPlatformTokenFile(filePath);
  if (tokens) {
    saveTokensToStorage(tokens);
  } else {
    clearTokensFromStorage();
  }
  return tokens;
}
