import { requestPlatformApi } from './platformApi';
import { logger } from './logger';
import { judgeEnvelope, unwrapEnvelopeData } from '../utils/platformEnvelope';
import { LOG_UPLOAD_MODULE } from '../utils/logUploadPath';
import {
  FILE_UPLOAD_SERVICE_PREFIX,
  parsePresignedUploadDescriptor,
  type PresignedUploadDescriptor,
} from './fileUploadApi';

/**
 * 日志文件上传服务：预签名 URL 直传对象存储
 *
 * 1. GET /file/upload/sign?module={module}&path={objectKey} 获取预签名上传地址
 * 2. 携带签名 query 直接 PUT 文件体
 *
 * 预签名解析与直传协议见 fileUploadApi；本模块负责渲染进程侧的登录态鉴权与结构化遥测。
 */

export { parsePresignedUploadDescriptor, type PresignedUploadDescriptor };
export { FILE_UPLOAD_SERVICE_PREFIX };

/** 解包 R 结构 { code, success, data, msg }，失败即抛错（Fail-Fast，不静默兜底） */
function unwrapPlatformEnvelope(response: unknown, action: string): unknown {
  if (typeof response !== 'object' || response === null || Array.isArray(response)) {
    throw new Error(`日志上传${action}响应格式异常：非对象结构`);
  }
  const verdict = judgeEnvelope(response);
  if (verdict.failed) {
    // success 显式 false 时按服务端裁决呈现，code 异常时才带 code 前缀
    const detail =
      verdict.reason === 'code' ? `code=${verdict.code} ${verdict.message}`.trim() : verdict.message || '未知业务错误';
    throw new Error(`日志上传${action}失败：${detail}`);
  }
  return unwrapEnvelopeData(response);
}

/** 调平台文件服务获取对象键的预签名上传地址 */
export async function fetchLogUploadPresign(objectKey: string): Promise<PresignedUploadDescriptor> {
  const normalizedKey = objectKey.replace(/^\/+/, '');
  if (!normalizedKey) {
    throw new Error('日志上传预签名请求缺少对象键（objectKey 为空）');
  }

  const query = `module=${encodeURIComponent(LOG_UPLOAD_MODULE)}&path=${encodeURIComponent(normalizedKey)}`;
  const response = await requestPlatformApi<unknown>(`/${FILE_UPLOAD_SERVICE_PREFIX}/file/upload/sign?${query}`);

  return parsePresignedUploadDescriptor(unwrapPlatformEnvelope(response, '预签名'));
}

/** 携带预签名直传文本内容（日志文件为纯文本，body 以 string 经主进程桥发送） */
export async function uploadTextViaPresign(
  descriptor: PresignedUploadDescriptor,
  content: string
): Promise<void> {
  const headers: Record<string, string> = { ...descriptor.headers };
  const hasContentType = Object.keys(headers).some((key) => key.toLowerCase() === 'content-type');
  if (!hasContentType) {
    headers['Content-Type'] = 'text/plain;charset=utf-8';
  }

  let response: { ok: boolean; status: number; bodyText: string };
  if (typeof window !== 'undefined' && window.host?.platform?.request) {
    const resp = await window.host.platform.request({
      url: descriptor.url,
      method: descriptor.method,
      headers,
      body: content,
      timeoutMs: 60000,
    });
    response = { ok: resp.ok, status: resp.status, bodyText: resp.body };
  } else {
    // 单元测试 / 独立环境回退标准 fetch（与 requestPlatformApi 同一约定）
    const fetchResponse = await fetch(descriptor.url, {
      method: descriptor.method,
      headers,
      body: content,
    });
    response = {
      ok: fetchResponse.ok,
      status: fetchResponse.status,
      bodyText: typeof fetchResponse.text === 'function' ? await fetchResponse.text() : '',
    };
  }

  if (!response.ok) {
    throw new Error(`日志文件直传失败 (HTTP ${response.status})${response.bodyText ? `: ${response.bodyText.slice(0, 200)}` : ''}`);
  }
}

export interface LogUploadResult {
  objectKey: string;
  fileName: string;
  byteSize: number;
  entryCount: number;
}

/**
 * 上传日志文本到指定对象键（组签名 + 直传 + 结构化遥测）
 */
export async function uploadLogContent(input: {
  objectKey: string;
  fileName: string;
  content: string;
  entryCount: number;
}): Promise<LogUploadResult> {
  const startTime = Date.now();
  try {
    const descriptor = await fetchLogUploadPresign(input.objectKey);
    await uploadTextViaPresign(descriptor, input.content);

    const durationMs = Date.now() - startTime;
    const byteSize = new TextEncoder().encode(input.content).length;
    logger.track('LOG_UPLOAD_SUCCESS', {
      level: 'SUCCESS',
      module: 'SYSTEM',
      message: `[日志上传] ${input.fileName} (${byteSize} 字节, ${input.entryCount} 条) - ${durationMs}ms`,
      details: `对象键: ${input.objectKey}`,
      durationMs,
      meta: {
        objectKey: input.objectKey,
        byteSize,
        entryCount: input.entryCount,
      },
    });

    return { objectKey: input.objectKey, fileName: input.fileName, byteSize, entryCount: input.entryCount };
  } catch (error) {
    const durationMs = Date.now() - startTime;
    const message = error instanceof Error ? error.message : String(error);
    logger.track('LOG_UPLOAD_FAILED', {
      level: 'ERROR',
      module: 'SYSTEM',
      message: `[日志上传失败] ${input.fileName}: ${message}`,
      details: `对象键: ${input.objectKey}`,
      durationMs,
      apiUrl: `/${FILE_UPLOAD_SERVICE_PREFIX}/file/upload/sign`,
      apiMethod: 'GET',
      apiParams: { module: LOG_UPLOAD_MODULE, path: input.objectKey },
      apiResponse: { error: message },
      meta: {
        objectKey: input.objectKey,
        entryCount: input.entryCount,
      },
    });
    throw error;
  }
}
