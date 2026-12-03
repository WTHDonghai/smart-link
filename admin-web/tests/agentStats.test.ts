import { describe, it, expect } from 'vitest';
import { formatLogsForExport } from '@/src/utils/logExport';
import { parseLogFileText } from '@admin/lib/logParser';
import { aggregateAgentRuns, summarizeAgentStats } from '@admin/lib/agentStats';
import type { SystemLogEntry } from '@/src/types';
import type { AgentTraceEventMeta } from '@/src/types/agent';

/**
 * 用与桌面端 workflow 一致的 payload 形状构造 Agent 事件日志，
 * 再经 formatLogsForExport → parseLogFileText → aggregate，保证端到端契约。
 */

let seq = 0;
function agentEntry(input: {
  traceId: string;
  runId: string;
  kind: AgentTraceEventMeta['kind'];
  phase: AgentTraceEventMeta['phase'];
  summary: string;
  payload?: Record<string, unknown>;
  outcomeCode?: string;
  level?: SystemLogEntry['level'];
}): string {
  seq += 1;
  const meta: AgentTraceEventMeta = {
    schemaVersion: 1,
    traceId: input.traceId,
    runId: input.runId,
    spanId: `${input.runId}-s${seq}`,
    sequence: seq,
    kind: input.kind,
    phase: input.phase,
    occurredAt: `2026-12-01T10:00:${String(seq).padStart(2, '0')}.000Z`,
    summary: input.summary,
    ...(input.outcomeCode ? { outcomeCode: input.outcomeCode } : {}),
    ...(input.payload ? { payload: input.payload } : {}),
  };
  return formatLogsForExport([
    {
      id: `log-${seq}`,
      timestamp: `2026-12-01 10:00:${String(seq).padStart(2, '0')}.000`,
      createdAt: 0,
      level: input.level ?? 'INFO',
      event: `AGENT_${input.kind.toUpperCase()}_${input.phase.toUpperCase()}`,
      message: input.summary,
      meta: { agent: meta },
    },
  ]);
}

/** 一条完整的诊断 run：run.started → snapshot → model.started → model.completed → decision → run.completed */
function diagnosisRun(runId: string, opts: { durationMs: number; usage: { promptTokens: number; completionTokens: number } | null; category: string; analysisUnavailable?: boolean }): string[] {
  seq = 0;
  const traceId = `incident-${runId}`;
  return [
    agentEntry({ traceId, runId, kind: 'run', phase: 'started', summary: '异常诊断启动', payload: { incidentId: runId } }),
    agentEntry({ traceId, runId, kind: 'snapshot', phase: 'completed', summary: '页面现场观察完成', payload: { dialogCount: 1 } }),
    agentEntry({
      traceId, runId, kind: 'model', phase: 'started', summary: '诊断模型调用开始',
      payload: { promptVersion: 'exception-diagnosis-v1', request: { model: 'qwen', timeoutMs: 30000, messages: [{ role: 'system', content: 'SYS' }, { role: 'user', content: 'USER' }] } },
    }),
    agentEntry({
      traceId, runId, kind: 'model', phase: 'completed', summary: `诊断模型返回（${opts.durationMs}ms）`,
      payload: { response: { model: 'qwen', durationMs: opts.durationMs, usage: opts.usage, content: '{"category":"x"}' } },
    }),
    agentEntry({
      traceId, runId, kind: 'decision', phase: 'completed', outcomeCode: opts.category, summary: `诊断结论: ${opts.category}`,
      payload: { severity: 'high', confidence: 'medium', analysisUnavailable: opts.analysisUnavailable ?? false, manualAction: 'do', facts: [] },
    }),
    agentEntry({ traceId, runId, kind: 'run', phase: 'completed', outcomeCode: 'notified', summary: '异常诊断结束' }),
  ];
}

/** 一条模型失败的映射 run */
function mappingRunWithFailure(runId: string, errorCode: string): string[] {
  seq = 0;
  const traceId = `map-${runId}`;
  return [
    agentEntry({ traceId, runId, kind: 'run', phase: 'started', summary: '产品自动映射启动', payload: { productCount: 2 } }),
    agentEntry({
      traceId, runId, kind: 'model', phase: 'started', summary: '批次 1/1 模型调用开始',
      payload: { batchIndex: 0, promptVersion: 'product-mapping-v2', model: 'qwen', request: { model: 'qwen', timeoutMs: 30000, messages: [{ role: 'system', content: 'SYS' }] } },
    }),
    agentEntry({
      traceId, runId, kind: 'model', phase: 'failed', summary: '批次 1/1 模型调用失败: HTTP_ERROR', level: 'ERROR',
      payload: { batchIndex: 0, error: { code: errorCode, httpStatus: 503, message: '模型服务返回 HTTP 503' } },
    }),
    agentEntry({ traceId, runId, kind: 'validation', phase: 'failed', summary: '输出校验失败', level: 'WARN', payload: { batchIndex: 0 } }),
    agentEntry({ traceId, runId, kind: 'run', phase: 'completed', outcomeCode: 'mapping_completed', summary: '产品自动映射结束', level: 'INFO' }),
  ];
}

function toFile(lines: string[], fileName: string) {
  return parseLogFileText(lines.join('\n'), fileName);
}

describe('aggregateAgentRuns', () => {
  it('按 runId 分组，事件计数、工作流类型、终态正确', () => {
    const file = toFile(diagnosisRun('AG-1', { durationMs: 1200, usage: { promptTokens: 1000, completionTokens: 200 }, category: 'page_blocked' }), 'a.log');
    const runs = aggregateAgentRuns([file]);
    expect(runs).toHaveLength(1);
    const run = runs[0];
    expect(run.runId).toBe('AG-1');
    expect(run.traceId).toBe('incident-AG-1');
    expect(run.workflow).toBe('diagnosis');
    expect(run.kindCounts.run).toBe(2);
    expect(run.kindCounts.model).toBe(2);
    expect(run.kindCounts.decision).toBe(1);
    expect(run.outcome).toBe('completed');
    expect(run.outcomeCode).toBe('notified');
    expect(run.decision?.category).toBe('page_blocked');
  });

  it('started+completed 配对为一条记录：request 与 response 同在', () => {
    const file = toFile(diagnosisRun('AG-1', { durationMs: 1200, usage: { promptTokens: 1000, completionTokens: 200 }, category: 'page_blocked' }), 'a.log');
    const run = aggregateAgentRuns([file])[0];
    expect(run.modelCalls).toHaveLength(1);
    const call = run.modelCalls[0];
    expect(call.phase).toBe('completed');
    // request 继承自 started 事件
    expect(call.request?.promptVersion).toBe('exception-diagnosis-v1');
    expect(call.request?.messages).toHaveLength(2);
    expect(call.request?.messages?.[1].content).toBe('USER');
    // response 来自 completed 事件
    expect(call.response?.durationMs).toBe(1200);
    expect(call.response?.content).toBe('{"category":"x"}');
    expect(call.response?.usage).toEqual({ promptTokens: 1000, completionTokens: 200 });
  });

  it('多文件多 run 按开始时间排序；映射 run 识别 batchIndex', () => {
    const f1 = toFile(diagnosisRun('AG-1', { durationMs: 100, usage: null, category: 'unknown' }), '1.log');
    const f2 = toFile(mappingRunWithFailure('run-2', 'HTTP_ERROR'), '2.log');
    const runs = aggregateAgentRuns([f1, f2]);
    expect(runs.map((r) => r.runId)).toEqual(['AG-1', 'run-2']);
    const mapping = runs[1];
    expect(mapping.workflow).toBe('mapping');
    // started+failed 配对为一条失败记录
    expect(mapping.modelCalls).toHaveLength(1);
    expect(mapping.modelCalls[0].batchIndex).toBe(0);
    expect(mapping.modelCalls[0].phase).toBe('failed');
    expect(mapping.modelCalls[0].error).toEqual({ code: 'HTTP_ERROR', httpStatus: 503, message: '模型服务返回 HTTP 503' });
  });
});

describe('summarizeAgentStats', () => {
  it('模型调用计数、用量合计、覆盖率、耗时分位数', () => {
    const files = [
      toFile(diagnosisRun('AG-1', { durationMs: 100, usage: { promptTokens: 100, completionTokens: 10 }, category: 'page_blocked' }), '1.log'),
      toFile(diagnosisRun('AG-2', { durationMs: 300, usage: { promptTokens: 200, completionTokens: 20 }, category: 'login_required' }), '2.log'),
      toFile(diagnosisRun('AG-3', { durationMs: 200, usage: null, category: 'unknown', analysisUnavailable: true }), '3.log'),
    ];
    const s = summarizeAgentStats(files);
    expect(s.fileCount).toBe(3);
    expect(s.runCount).toBe(3);
    expect(s.modelCalls).toEqual({ total: 3, completed: 3, failed: 0, contractViolations: 0, incomplete: 0 });
    expect(s.usage.promptTokens).toBe(300);
    expect(s.usage.completionTokens).toBe(30);
    expect(s.usage.coverage).toEqual({ withUsage: 2, total: 3 });
    expect(s.durationMs).toMatchObject({ count: 3, min: 100, max: 300, avg: 200, p50: 200, p95: 300 });
    expect(s.byPromptVersion).toEqual({ 'exception-diagnosis-v1': { calls: 3, failed: 0 } });
    expect(s.diagnosisCategories).toEqual({ page_blocked: 1, login_required: 1, unknown: 1 });
    expect(s.analysisUnavailableCount).toBe(1);
  });

  it('失败按错误码统计；契约违规单独计数；started+failed 配对为一次调用', () => {
    const files = [toFile(mappingRunWithFailure('run-1', 'HTTP_ERROR'), 'a.log')];
    const s = summarizeAgentStats(files);
    // started + failed 两个 model 事件配对为一条记录 → total=1
    expect(s.modelCalls).toEqual({ total: 1, completed: 0, failed: 1, contractViolations: 0, incomplete: 0 });
    expect(s.failuresByCode).toEqual({ HTTP_ERROR: 1 });
    expect(s.byPromptVersion).toEqual({ 'product-mapping-v2': { calls: 1, failed: 1 } });
    expect(s.durationMs.count).toBe(0);
  });

  it('契约违规（OUTPUT_CONTRACT_VIOLATION）单独计数', () => {
    const files = [toFile(mappingRunWithFailure('run-1', 'OUTPUT_CONTRACT_VIOLATION'), 'a.log')];
    const s = summarizeAgentStats(files);
    expect(s.modelCalls.contractViolations).toBe(1);
    expect(s.failuresByCode).toEqual({ OUTPUT_CONTRACT_VIOLATION: 1 });
  });

  it('映射契约违规的真实形态（model/completed → validation/failed）：一次调用、计入 contractViolations，不重复计失败', () => {
    // productMappingWorkflow 实际发出的序列：违规以 kind:'validation' 发出，model 侧只有 started + completed
    seq = 0;
    const traceId = 'map-run-v';
    const runId = 'run-v';
    const lines = [
      agentEntry({ traceId, runId, kind: 'model', phase: 'started', summary: '批次 1/1 模型调用开始', payload: { batchIndex: 0, promptVersion: 'product-mapping-v2', request: { model: 'qwen', messages: [{ role: 'user', content: 'batch-0' }] } } }),
      agentEntry({ traceId, runId, kind: 'model', phase: 'completed', summary: '批次 1/1 模型返回', payload: { batchIndex: 0, response: { model: 'qwen', durationMs: 800, usage: { promptTokens: 10, completionTokens: 5 }, content: '{"x":1}' } } }),
      agentEntry({ traceId, runId, kind: 'validation', phase: 'failed', summary: '批次 1/1 输出校验失败: selections 缺失', level: 'WARN', payload: { batchIndex: 0, error: { code: 'OUTPUT_CONTRACT_VIOLATION', httpStatus: null, message: 'selections 缺失' }, response: { model: 'qwen', durationMs: 800, content: '{"x":1}' } } }),
    ];
    const files = [toFile(lines, 'a.log')];
    const run = aggregateAgentRuns(files)[0];
    expect(run.modelCalls).toHaveLength(1);
    expect(run.modelCalls[0].phase).toBe('failed');
    expect(run.modelCalls[0].error?.code).toBe('OUTPUT_CONTRACT_VIOLATION');
    const s = summarizeAgentStats(files);
    expect(s.modelCalls).toEqual({ total: 1, completed: 0, failed: 1, contractViolations: 1, incomplete: 0 });
    expect(s.failuresByCode).toEqual({ OUTPUT_CONTRACT_VIOLATION: 1 });
    expect(s.durationMs.count).toBe(0);
  });

  it('诊断契约违规的真实形态（model/completed → 无 error 的 model/failed）：合并为一次失败调用', () => {
    // exceptionDiagnosisWorkflow 实际发出的序列：completed 后紧跟一条只带 response 的 failed
    seq = 0;
    const traceId = 'incident-run-d';
    const runId = 'run-d';
    const lines = [
      agentEntry({ traceId, runId, kind: 'model', phase: 'started', summary: '诊断模型调用开始', payload: { promptVersion: 'exception-diagnosis-v1', request: { model: 'qwen', messages: [{ role: 'user', content: 'u' }] } } }),
      agentEntry({ traceId, runId, kind: 'model', phase: 'completed', summary: '诊断模型返回（900ms）', payload: { response: { model: 'qwen', durationMs: 900, usage: null, content: '{"category":"bad"}' } } }),
      agentEntry({ traceId, runId, kind: 'model', phase: 'failed', summary: '诊断输出契约违规，退回确定性模板: category 不在枚举内', level: 'WARN', payload: { response: { model: 'qwen', durationMs: 900, content: '{"category":"bad"}' } } }),
    ];
    const files = [toFile(lines, 'a.log')];
    const run = aggregateAgentRuns(files)[0];
    expect(run.modelCalls).toHaveLength(1);
    expect(run.modelCalls[0].phase).toBe('failed');
    expect(run.modelCalls[0].error?.code).toBe('OUTPUT_CONTRACT_VIOLATION');
    const s = summarizeAgentStats(files);
    expect(s.modelCalls).toEqual({ total: 1, completed: 0, failed: 1, contractViolations: 1, incomplete: 0 });
    expect(s.failuresByCode).toEqual({ OUTPUT_CONTRACT_VIOLATION: 1 });
  });

  it('同一事件出现在 main.log 与 IndexedDB 导出两份文件里：只计一次', () => {
    const lines = diagnosisRun('AG-dup', { durationMs: 500, usage: { promptTokens: 100, completionTokens: 20 }, category: 'page_blocked' });
    const files = [toFile(lines, 'main.log'), toFile(lines, 'export.txt')];
    const runs = aggregateAgentRuns(files);
    expect(runs).toHaveLength(1);
    expect(runs[0].kindCounts.model).toBe(2);
    expect(runs[0].modelCalls).toHaveLength(1);
    const s = summarizeAgentStats(files);
    expect(s.fileCount).toBe(2);
    expect(s.runCount).toBe(1);
    expect(s.agentEventCount).toBe(6);
    expect(s.modelCalls.total).toBe(1);
    expect(s.usage.promptTokens).toBe(100);
    expect(s.durationMs.count).toBe(1);
  });

  it('并发乱序完成的批次按 batchIndex 精确配对：请求贴到正确的响应上', () => {
    // 映射 run 并发 2 的真实形态：s(b0) started, s(b1) started, b1 先完成, b0 后失败
    seq = 0;
    const traceId = 'map-run-c';
    const runId = 'run-c';
    const lines = [
      agentEntry({ traceId, runId, kind: 'model', phase: 'started', summary: '批次 1/2 开始', payload: { batchIndex: 0, promptVersion: 'product-mapping-v2', request: { model: 'qwen', messages: [{ role: 'user', content: 'batch-0' }] } } }),
      agentEntry({ traceId, runId, kind: 'model', phase: 'started', summary: '批次 2/2 开始', payload: { batchIndex: 1, promptVersion: 'product-mapping-v2', request: { model: 'qwen', messages: [{ role: 'user', content: 'batch-1' }] } } }),
      agentEntry({ traceId, runId, kind: 'model', phase: 'completed', summary: '批次 2/2 返回', payload: { batchIndex: 1, response: { model: 'qwen', durationMs: 500, usage: { promptTokens: 10, completionTokens: 5 }, content: 'b1' } } }),
      agentEntry({ traceId, runId, kind: 'model', phase: 'failed', summary: '批次 1/2 失败', level: 'ERROR', payload: { batchIndex: 0, error: { code: 'TIMEOUT', httpStatus: null, message: 'timeout' } } }),
    ];
    const run = aggregateAgentRuns([toFile(lines, 'a.log')])[0];
    expect(run.modelCalls).toHaveLength(2);
    const completed = run.modelCalls.find((c) => c.phase === 'completed')!;
    expect(completed.batchIndex).toBe(1);
    expect(completed.request?.messages?.[0].content).toBe('batch-1');
    expect(completed.response?.content).toBe('b1');
    expect(completed.request?.promptVersion).toBe('product-mapping-v2');
    const failed = run.modelCalls.find((c) => c.phase === 'failed')!;
    expect(failed.batchIndex).toBe(0);
    expect(failed.request?.messages?.[0].content).toBe('batch-0');
    expect(failed.error?.code).toBe('TIMEOUT');
  });

  it('孤儿 started（无终态，run 中途崩溃）计为 incomplete 而非静默丢弃', () => {
    seq = 0;
    const lines = [
      agentEntry({ traceId: 'incident-x', runId: 'x', kind: 'model', phase: 'started', summary: '开始', payload: { promptVersion: 'exception-diagnosis-v1', request: { model: 'qwen' } } }),
    ];
    const run = aggregateAgentRuns([toFile(lines, 'a.log')])[0];
    expect(run.modelCalls).toHaveLength(1);
    expect(run.modelCalls[0].phase).toBe('started');
    const s = summarizeAgentStats([toFile(lines, 'a.log')]);
    expect(s.modelCalls).toEqual({ total: 1, completed: 0, failed: 0, contractViolations: 0, incomplete: 1 });
  });

  it('空输入返回零值摘要而非抛错', () => {
    const s = summarizeAgentStats([toFile([], 'empty.log')]);
    expect(s.runCount).toBe(0);
    expect(s.modelCalls.total).toBe(0);
    expect(s.usage.promptTokens).toBeNull();
    expect(s.durationMs.count).toBe(0);
  });
});
