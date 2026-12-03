import { describe, it, expect } from 'vitest';
import {
  clipForTrace,
  buildModelRequestTrace,
  buildModelResponseTrace,
  buildModelErrorTrace,
  MODEL_TRACE_FIELD_CHAR_LIMIT,
} from '../../src/agent/agentModelTrace';
import { AgentModelClientError } from '../../src/agent/agentModelClient';

describe('clipForTrace', () => {
  it('returns short text unchanged and masks phone numbers / long digit runs', () => {
    expect(clipForTrace('订单 13812345678 失败')).toBe('订单 138****5678 失败');
    expect(clipForTrace('plain')).toBe('plain');
  });

  it('truncates over the limit and annotates the original length', () => {
    const long = 'x'.repeat(MODEL_TRACE_FIELD_CHAR_LIMIT + 50);
    const clipped = clipForTrace(long);
    expect(clipped.startsWith('x'.repeat(MODEL_TRACE_FIELD_CHAR_LIMIT))).toBe(true);
    expect(clipped).toContain(`[truncated 50 chars, total ${MODEL_TRACE_FIELD_CHAR_LIMIT + 50}]`);
  });

  it('honours a custom limit', () => {
    expect(clipForTrace('abcdef', 3)).toBe('abc…[truncated 3 chars, total 6]');
  });
});

describe('buildModelRequestTrace', () => {
  it('carries model, timeout and the full message list with masked content', () => {
    const trace = buildModelRequestTrace({
      model: 'qwen',
      timeoutMs: 30_000,
      messages: [
        { role: 'system', content: '系统指令' },
        { role: 'user', content: '联系电话 13812345678' },
      ],
    });
    expect(trace).toEqual({
      model: 'qwen',
      timeoutMs: 30_000,
      messages: [
        { role: 'system', content: '系统指令' },
        { role: 'user', content: '联系电话 138****5678' },
      ],
    });
  });
});

describe('buildModelResponseTrace', () => {
  it('carries model, duration, usage and raw content', () => {
    const trace = buildModelResponseTrace({
      content: '{"category":"unknown"}',
      parsedJson: { category: 'unknown' },
      usage: { promptTokens: 10, completionTokens: 5 },
      model: 'qwen',
      durationMs: 42,
    });
    expect(trace).toEqual({
      model: 'qwen',
      durationMs: 42,
      usage: { promptTokens: 10, completionTokens: 5 },
      content: '{"category":"unknown"}',
    });
  });
});

describe('buildModelErrorTrace', () => {
  it('extracts code / httpStatus / message from AgentModelClientError', () => {
    const trace = buildModelErrorTrace(new AgentModelClientError('HTTP_ERROR', '模型服务返回 HTTP 429', 429));
    expect(trace).toEqual({ code: 'HTTP_ERROR', httpStatus: 429, message: '模型服务返回 HTTP 429' });
  });

  it('falls back to UNKNOWN / null for plain errors', () => {
    const trace = buildModelErrorTrace(new Error('boom'));
    expect(trace).toEqual({ code: 'UNKNOWN', httpStatus: null, message: 'boom' });
    expect(buildModelErrorTrace('raw')).toEqual({ code: 'UNKNOWN', httpStatus: null, message: 'raw' });
  });
});
