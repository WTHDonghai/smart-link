/**
 * 值守渠道接口失败上下文（接口调用处是异常的源头，四要素在源头一次采齐）：
 * 租户 / 接口 / HTTP 状态码 / 响应实体摘录。
 *
 * 随 DutyExecutionError.apiFailure 透传到任务失败结果，最终进入异常通知与诊断输入。
 *
 * 取值口径（2026-11-25 决策）：
 * - 响应实体与 URL 明文保留（含手机号、姓名）：目的是让用户直接核对订单信息，不做脱敏；
 * - 但响应实体是截断的摘录而非完整报文/异常栈：通知有长度上限，完整报文无助于人工判断，
 *   需要完整现场时按 orderNo 查任务日志。
 * - URL 仅去掉 query（query 多为会话/追踪参数，对定位无价值且最长，是撑爆文案的主要来源）。
 */

import type { ApiFailureContext } from '@/src/types/agent';
import { logger } from '@/src/services/logger';
import { resolveDutyTenantId } from './platformTokenStore';

/** 响应实体摘录保留的最大字符数 */
export const API_FAILURE_EXCERPT_MAX_LENGTH = 400;

/** URL 截断的最大字符数（去 query 后仍超长时截断，防异常长路径撑爆通知） */
const API_FAILURE_URL_MAX_LENGTH = 300;

/** 去掉 query 与 fragment，保留协议/主机/路径；无法解析时原样截断返回 */
export function stripUrlQuery(url: string): string {
  const trimmed = String(url || '').trim();
  if (!trimmed) {
    return '';
  }
  try {
    const parsed = new URL(trimmed);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return trimmed.split(/[?#]/)[0];
  }
}

function truncateWithMarker(text: string, maxLength: number): string {
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

/**
 * 折行压平：响应体（尤其 HTML 错误页）常含大量换行与缩进，压平后同样字符预算能装下更多有效内容。
 */
function flattenWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * 把响应体读取结果转成摘录文案。
 * `body` 为 null 表示响应体读取失败（与「成功读到空响应体」严格区分，二者根因不同）。
 */
export function describeResponseBody(body: string | null): string {
  if (body === null) {
    return '（响应体读取失败）';
  }
  const flattened = flattenWhitespace(body);
  return flattened ? truncateWithMarker(flattened, API_FAILURE_EXCERPT_MAX_LENGTH) : '（响应体为空）';
}

export interface BuildApiFailureContextInput {
  /** 接口完整 URL（内部去 query） */
  apiUrl: string;
  apiMethod?: string;
  /** 未拿到 HTTP 响应时传 null */
  httpStatus: number | null;
  /** 响应体原文；读取失败传 null */
  body: string | null;
  tenantId?: string;
}

/** 构造接口失败上下文：URL 去 query、响应体压平截断，字段非法时如实标注而不猜测 */
export function buildApiFailureContext(input: BuildApiFailureContextInput): ApiFailureContext {
  return {
    tenantId: input.tenantId || 'unknown',
    apiUrl: truncateWithMarker(stripUrlQuery(input.apiUrl), API_FAILURE_URL_MAX_LENGTH) || '（未观测到接口地址）',
    apiMethod: (input.apiMethod || '').toUpperCase() || 'UNKNOWN',
    httpStatus: typeof input.httpStatus === 'number' ? input.httpStatus : null,
    apiResponseExcerpt: describeResponseBody(input.body),
  };
}

/** 构造失败上下文时允许遇到的最小响应形态（Playwright Response 或其替身） */
export interface ApiResponseLike {
  url?: () => string;
  status?: () => number;
  request?: () => { method?: () => string };
}

/**
 * 从响应对象上安全读出接口/方法/状态码。
 *
 * 失败上下文是在「接口已经失败」之后构造的，它自己绝不能再成为新的失败源：
 * 任何一项取不到都返回 undefined（由 buildApiFailureContext 如实标注），不抛异常，
 * 以免把真正的接口错误替换成一个 TypeError。
 */
export function readApiResponseMeta(res: ApiResponseLike | null | undefined): {
  apiUrl?: string;
  apiMethod?: string;
  httpStatus?: number;
} {
  const safe = <T>(read: () => T): T | undefined => {
    try {
      return read();
    } catch {
      return undefined;
    }
  };
  if (!res) {
    return {};
  }
  const status = safe(() => res.status?.());
  return {
    apiUrl: safe(() => res.url?.()),
    apiMethod: safe(() => res.request?.().method?.()),
    httpStatus: typeof status === 'number' ? status : undefined,
  };
}

/**
 * 敏感信息接口（手机号/姓名）拿不到数据时的降级记录。
 *
 * 降级不阻断搬单、不告警（告警只在任务失败时产生，2026-11-25 决策），所以失败现场只在调用处
 * 落这一条日志。抖音与美团共用本函数，保证事件名与字段形态一致，可按事件名统一检索。
 */
export function logSensitiveApiFallback(input: {
  channelId: string;
  /** 机器可读的降级原因，如 wait_timeout_no_response / body_read_failed / invalid_json */
  reason: string;
  message: string;
  orderNo: string;
  apiUrl?: string;
  apiMethod?: string;
  httpStatus?: number | null;
  body?: string | null;
}): void {
  const context = buildApiFailureContext({
    apiUrl: input.apiUrl ?? '',
    apiMethod: input.apiMethod,
    httpStatus: input.httpStatus ?? null,
    body: input.body ?? null,
    tenantId: resolveDutyTenantId(),
  });
  logger.track('SENSITIVE_API_FALLBACK', {
    level: 'ERROR',
    module: 'DUTY_TASK',
    channelId: input.channelId,
    orderNo: input.orderNo,
    message: input.message,
    details: '联系电话按空值入单，搬单流程继续（不告警）；如该单出现电话相关问题，根因即此',
    apiUrl: context.apiUrl,
    apiMethod: context.apiMethod,
    httpStatus: context.httpStatus ?? undefined,
    apiResponse: context.apiResponseExcerpt,
    meta: { reason: input.reason, orderId: input.orderNo, tenantId: context.tenantId },
  });
}
