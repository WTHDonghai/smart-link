/**
 * 模型调用 I/O 证据（供追踪事件 payload 使用）。
 *
 * 目的：客户机测试大模型能力时，必须能从上传日志回放「发给模型什么、模型回了什么」，
 * 否则诊断/映射结果不理想时无法区分是提示词、输入数据还是模型本身的问题。
 *
 * 约束：
 * - 与送模型前同一套脱敏规则（sensitiveTextMask），日志里不出现新的明文敏感信息；
 * - 单字段体积上限：超长内容截断并显式标注，不静默丢尾部；
 * - 这里只构造 payload，不发起任何网络请求，也不触碰密钥。
 */

import type { ModelCallInput, ModelCallResult } from './agentModelClient';
import { maskSensitiveText } from '@/src/utils/agent/sensitiveTextMask';

/** 单条消息内容 / 模型原始回复进入日志的体积上限（字符数） */
export const MODEL_TRACE_FIELD_CHAR_LIMIT = 8_000;
/** 模型输出 JSON 解析失败时，原始回复保留的体积上限 */
export const MODEL_TRACE_INVALID_OUTPUT_CHAR_LIMIT = 4_000;

/** 截断到上限并在尾部显式标注原始长度，避免把截断误读为模型输出本身不完整 */
export function clipForTrace(text: string, limit: number = MODEL_TRACE_FIELD_CHAR_LIMIT): string {
  const masked = maskSensitiveText(text);
  if (masked.length <= limit) return masked;
  return `${masked.slice(0, limit)}…[truncated ${masked.length - limit} chars, total ${masked.length}]`;
}

/** 模型请求侧证据：模型名与完整消息列表（system 指令 + user 输入） */
export function buildModelRequestTrace(input: ModelCallInput): Record<string, unknown> {
  return {
    model: input.model,
    timeoutMs: input.timeoutMs,
    messages: input.messages.map((message) => ({
      role: message.role,
      content: clipForTrace(message.content),
    })),
  };
}

/** 模型响应侧证据：原始回复文本与 token 用量 */
export function buildModelResponseTrace(result: ModelCallResult): Record<string, unknown> {
  return {
    model: result.model,
    durationMs: result.durationMs,
    usage: result.usage,
    content: clipForTrace(result.content),
  };
}

/**
 * 模型调用失败时的错误证据：保留错误码、HTTP 状态与错误消息。
 * AgentModelClientError 的 message 已由客户端收敛（HTTP 错误体截 200 字），
 * 此处只补结构化字段，不额外展开。
 */
export function buildModelErrorTrace(error: unknown): Record<string, unknown> {
  const code =
    typeof error === 'object' && error !== null && 'code' in error && typeof (error as { code: unknown }).code === 'string'
      ? (error as { code: string }).code
      : 'UNKNOWN';
  const httpStatus =
    typeof error === 'object' && error !== null && 'httpStatus' in error &&
    typeof (error as { httpStatus: unknown }).httpStatus === 'number'
      ? (error as { httpStatus: number }).httpStatus
      : null;
  return {
    code,
    httpStatus,
    message: clipForTrace(describeErrorText(error), 1_000),
  };
}

function describeErrorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
