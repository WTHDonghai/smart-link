/**
 * 平台 R 信封（{ code, success, data, msg }）的统一业务成败判定。
 *
 * 各服务此前各自手写信封校验，口径已漂移：成功码集合不一（有的只认 '0'/'200'，
 * 有的认 '0'/'0000'/'200'）、成功码判定缺失（logUpload 漏判字符串 code）、
 * 内外层信封校验不一致（extractDataItems 外层认 '0000'、内层拒绝）。
 * 本模块收敛为单一口径：
 * - success 显式 false → 业务失败（无论 code 为何，以服务端显式裁决为准）；
 * - code 存在且不在成功码集合 → 业务失败；
 * - success 与 code 均缺失 → 视为裸响应体（非信封），不判定失败。
 * 错误文案前缀（如「保存渠道映射失败:」）由各服务自行拼接，本模块只输出失败说明。
 */

import { isRecord } from './typeGuards';

/** 平台网关通用成功码：文档为 200；同网关其它服务存在 0 / 0000 形态 */
export const ENVELOPE_SUCCESS_CODES: ReadonlySet<string> = new Set(['200', '0', '0000']);

export interface EnvelopeVerdict {
  /** 业务失败：success 显式 false，或 code 存在且不在成功码集合 */
  readonly failed: boolean;
  /** 失败驱动因素：success 显式 false / code 异常；未失败时为 null */
  readonly reason: 'success' | 'code' | null;
  /** code 的字符串形态；缺失时为空串（供 404 特判等场景使用） */
  readonly code: string;
  /** 失败说明原文：依次取 msg / message / error；均缺失或非字符串时为空串 */
  readonly message: string;
}

/** 对一个疑似 R 信封的响应体做业务成败判定；非对象结构（含数组）视为裸响应体 */
export function judgeEnvelope(payload: unknown): EnvelopeVerdict {
  if (!isRecord(payload)) {
    return { failed: false, reason: null, code: '', message: '' };
  }
  const hasCode = payload.code !== undefined && payload.code !== null;
  const code = hasCode ? String(payload.code) : '';
  const message =
    (typeof payload.msg === 'string' && payload.msg) ||
    (typeof payload.message === 'string' && payload.message) ||
    (typeof payload.error === 'string' && payload.error) ||
    '';
  if (payload.success === false) {
    return { failed: true, reason: 'success', code, message };
  }
  if (hasCode && !ENVELOPE_SUCCESS_CODES.has(code)) {
    return { failed: true, reason: 'code', code, message };
  }
  return { failed: false, reason: null, code, message };
}

/** 失败说明兜底：verdict.message 为空时给出「业务状态异常 (code: X)」 */
export function envelopeFailureMessage(verdict: EnvelopeVerdict): string {
  return verdict.message || `业务状态异常 (code: ${verdict.code || 'unknown'})`;
}

/** 解出信封 data；data 缺失时返回原响应体本身（兼容裸响应体接口） */
export function unwrapEnvelopeData<T = unknown>(payload: unknown): T {
  if (isRecord(payload) && 'data' in payload && payload.data !== undefined && payload.data !== null) {
    return payload.data as T;
  }
  return payload as T;
}
