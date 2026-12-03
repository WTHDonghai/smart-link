/**
 * 平台文件服务通用客户端：预签名 URL 直传对象存储（OSS）
 *
 * 1. GET /configuration/file/upload/sign?module={module}&path={objectKey} 获取预签名上传地址
 * 2. 携带签名 query 直接按 descriptor.method 上传文件体
 *
 * 预签名字段契约（string 型字段全部做强类型收敛，缺失即抛错）：
 *   - url：预签名上传地址（含签名 query）
 *   - method：可选，默认 PUT
 *   - headers：可选，直传时须携带的请求头（如 Content-Type）
 *
 * 鉴权约定：baseUrl / accessToken 由调用方注入，本模块不读取登录态、不续期 Token。
 */

import { judgeEnvelope, unwrapEnvelopeData } from '@/src/utils/platformEnvelope';
import { joinApiUrl } from '@/src/utils/url';
import { isRecord } from '@/src/utils/typeGuards';

/** 文件服务所属微服务路由前缀（网关路径：/configuration/file/upload/sign） */
export const FILE_UPLOAD_SERVICE_PREFIX = 'configuration';

export interface PresignedUploadDescriptor {
  url: string;
  method: string;
  headers: Record<string, string>;
}

/** 发起平台文件服务请求所需的连接凭证 */
export interface FileUploadClientDeps {
  baseUrl: string;
  accessToken: string;
  fetchImpl?: typeof fetch;
}

function text(value: unknown): string {
  return value == null ? '' : String(value).trim();
}

/** 解包 R 结构 { code, success, data, msg }，失败即抛错（Fail-Fast，不静默兜底） */
function unwrapPlatformEnvelope(response: unknown): unknown {
  if (!isRecord(response)) {
    throw new Error('预签名响应格式异常：非对象结构');
  }
  const verdict = judgeEnvelope(response);
  if (verdict.failed) {
    // success 显式 false 时按服务端裁决呈现，code 异常时才带 code 前缀
    const detail =
      verdict.reason === 'code' ? `code=${verdict.code} ${verdict.message}`.trim() : verdict.message || '未知业务错误';
    throw new Error(`预签名请求失败：${detail}`);
  }
  return unwrapEnvelopeData(response);
}

/** 非 2xx 响应的错误说明（只取正文前 200 字符，避免回显大段错误页） */
async function describeHttpFailure(response: Response): Promise<string> {
  const bodyText = await response.text().catch(() => '');
  return bodyText ? bodyText.slice(0, 200) : response.statusText;
}

/** 从 data 中解析预签名描述符；url 缺失即抛错 */
export function parsePresignedUploadDescriptor(data: unknown): PresignedUploadDescriptor {
  if (!isRecord(data)) {
    throw new Error('预签名响应缺少 data 对象');
  }

  // 兼容 url 字段的多种命名（url / uploadUrl / presignedUrl / host）
  const url = text(data.url) || text(data.uploadUrl) || text(data.presignedUrl) || text(data.host);
  if (!url) {
    throw new Error('预签名响应缺少 url 字段，无法直传');
  }

  const headers: Record<string, string> = {};
  if (isRecord(data.headers)) {
    for (const [key, value] of Object.entries(data.headers)) {
      const headerValue = text(value);
      if (headerValue) {
        headers[key] = headerValue;
      }
    }
  }

  return { url, method: text(data.method).toUpperCase() || 'PUT', headers };
}

/** 调平台文件服务获取对象键的预签名上传地址 */
export async function fetchPresignedUploadUrl(
  deps: FileUploadClientDeps,
  module: string,
  objectKey: string
): Promise<PresignedUploadDescriptor> {
  const normalizedKey = objectKey.replace(/^\/+/, '');
  if (!normalizedKey) {
    throw new Error('预签名请求缺少对象键（objectKey 为空）');
  }

  const query = `module=${encodeURIComponent(module)}&path=${encodeURIComponent(normalizedKey)}`;
  const response = await (deps.fetchImpl ?? fetch)(joinApiUrl(deps.baseUrl, `/${FILE_UPLOAD_SERVICE_PREFIX}/file/upload/sign?${query}`), {
    method: 'GET',
    headers: { Accept: 'application/json', 'App-Auth': `bearer ${deps.accessToken}` },
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    throw new Error(`预签名请求失败 (HTTP ${response.status}): ${await describeHttpFailure(response)}`);
  }

  // 先读为文本再解析：json() 失败后响应体已被消费，届时无法再取正文片段放进错误说明
  const bodyText = await response.text();
  let payload: unknown;
  try {
    payload = JSON.parse(bodyText);
  } catch {
    // 2xx 但正文不是 JSON：多为网关把未授权请求重定向到登录页
    throw new Error(`预签名响应不是 JSON (HTTP ${response.status}): ${bodyText.slice(0, 200) || '空响应体'}`);
  }
  return parsePresignedUploadDescriptor(unwrapPlatformEnvelope(payload));
}

/** 携带预签名按 descriptor.method 直传文件体 */
export async function uploadBinaryViaPresign(
  descriptor: PresignedUploadDescriptor,
  body: BodyInit,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}
): Promise<void> {
  const headers: Record<string, string> = { ...descriptor.headers };
  if (!Object.keys(headers).some((key) => key.toLowerCase() === 'content-type')) {
    headers['Content-Type'] = 'application/octet-stream';
  }

  const response = await (options.fetchImpl ?? fetch)(descriptor.url, {
    method: descriptor.method,
    headers,
    body,
    signal: options.timeoutMs === undefined ? undefined : AbortSignal.timeout(options.timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`文件直传失败 (HTTP ${response.status}): ${await describeHttpFailure(response)}`);
  }
}
