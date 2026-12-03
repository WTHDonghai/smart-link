/**
 * Agent 调用统计：从解析后的日志行中提取 Agent 事件并聚合。
 *
 * 事件契约见 src/types/agent.ts：meta.agent 含 traceId / runId / sequence / kind / phase / payload。
 * 两个工作流的 payload 形状：
 *   - 异常诊断：model.started.request{model,messages}  model.completed.response{model,durationMs,usage,content}
 *   - 产品映射：  model.started{request,promptVersion}  model.completed{response}  model.failed{error}
 *
 * 纯函数、无副作用；所有聚合都在浏览器内存完成，不上传任何数据。
 */

import type { ParsedLogFile, ParsedLogLine } from './logParser';
import type { AgentTraceEventKind, AgentTraceEventPhase } from '@/src/types/agent';

export interface ModelUsage {
  promptTokens: number | null;
  completionTokens: number | null;
}

export interface ModelCallRecord {
  runId: string;
  traceId: string;
  sequence: number;
  kind: AgentTraceEventKind;
  phase: AgentTraceEventPhase;
  occurredAt: string;
  /** 请求侧：模型名 / 提示词版本 / 消息列表（脱敏后） */
  request?: {
    model?: string;
    promptVersion?: string;
    messages?: Array<{ role: string; content: string }>;
    timeoutMs?: number;
  };
  /** 响应侧：模型名 / 耗时 / 用量 / 原文（脱敏后） */
  response?: {
    model?: string;
    durationMs?: number;
    usage?: ModelUsage;
    content?: string;
  };
  /** 失败侧：结构化错误 */
  error?: { code?: string; httpStatus?: number | null; message?: string };
  /** 产品映射批次号（诊断事件无此字段） */
  batchIndex?: number;
  summary: string;
  level: string;
}

/** 一次完整的 Agent run（诊断或映射）及其事件序列 */
export interface AgentRun {
  runId: string;
  traceId: string;
  /** 首个事件的 occurredAt */
  startedAt: string;
  /** 末个事件的 occurredAt */
  endedAt: string;
  /** run 的工作流类型：按 traceId 前缀推断（incident- / map-） */
  workflow: 'diagnosis' | 'mapping' | 'unknown';
  kindCounts: Record<AgentTraceEventKind, number>;
  modelCalls: ModelCallRecord[];
  /** run 终态（phase of kind=run 的最后一个事件） */
  outcome: AgentTraceEventPhase | null;
  outcomeCode?: string;
  /** 诊断结论（decision 事件） */
  decision?: {
    category?: string;
    severity?: string;
    confidence?: string;
    analysisUnavailable?: boolean;
    summary?: string;
    manualAction?: string;
  };
}

export interface AgentStatsSummary {
  /** 文件数 / 事件数 / run 数 */
  fileCount: number;
  agentEventCount: number;
  runCount: number;
  /** 模型调用：按成功 / 失败 / 契约违规计数 */
  modelCalls: {
    total: number;
    completed: number;
    failed: number;
    contractViolations: number;
    /** 有 started 无终态（run 中途崩溃 / 日志截断） */
    incomplete: number;
  };
  /** token 用量合计（null 表示供应商未返回 usage） */
  usage: {
    promptTokens: number | null;
    completionTokens: number | null;
    /** 有 usage 的调用数 / 模型调用总数 */
    coverage: { withUsage: number; total: number };
  };
  /** 模型响应耗时（ms）：成功调用 */
  durationMs: {
    count: number;
    min: number;
    max: number;
    avg: number;
    p50: number;
    p95: number;
  };
  /** 按 promptVersion 分组的调用数（对比提示词效果） */
  byPromptVersion: Record<string, { calls: number; failed: number }>;
  /** 按错误码分组的失败数 */
  failuresByCode: Record<string, number>;
  /** 诊断结论分布 */
  diagnosisCategories: Record<string, number>;
  /** analysisUnavailable=true 的诊断数（模型不可用或契约违规） */
  analysisUnavailableCount: number;
}

/**
 * 去重键：同一 Agent 事件会同时存在于 main.log（文件 sink）与导出的 IndexedDB 日志里
 * （README 要求客户回传的组合），按 runId + sequence 只算一次；sequence 在 run 内严格递增。
 */
function eventKey(meta: { runId: string; sequence: number }): string {
  return `${meta.runId}#${meta.sequence}`;
}

/** 去重后各 run 的 model 事件与 validation/failed 事件（后者的 payload 带 batchIndex，用于合并契约违规），按 sequence 升序 */
function collectModelEventsByRun(files: ParsedLogFile[]): Map<string, Array<{ meta: NonNullable<ParsedLogLine['agent']>; level: string }>> {
  const byRun = new Map<string, Array<{ meta: NonNullable<ParsedLogLine['agent']>; level: string }>>();
  const seen = new Set<string>();
  for (const file of files) {
    for (const line of file.lines) {
      const meta = line.agent;
      // 映射 run 的契约违规以 kind:'validation' 发出（不是 model），统计口径上属于同一次模型调用
      if (!meta || (meta.kind !== 'model' && !(meta.kind === 'validation' && meta.phase === 'failed'))) continue;
      const key = eventKey(meta);
      if (seen.has(key)) continue;
      seen.add(key);
      let list = byRun.get(meta.runId);
      if (!list) {
        list = [];
        byRun.set(meta.runId, list);
      }
      list.push({ meta, level: line.entry.level });
    }
  }
  for (const list of byRun.values()) {
    list.sort((a, b) => a.meta.sequence - b.meta.sequence);
  }
  return byRun;
}

export function aggregateAgentRuns(files: ParsedLogFile[]): AgentRun[] {
  const byRun = new Map<string, AgentRun>();
  const seen = new Set<string>();

  for (const file of files) {
    for (const line of file.lines) {
      if (!line.agent) continue;
      const meta = line.agent;
      const key = eventKey(meta);
      // 同一事件出现在多份文件里（main.log + IndexedDB 导出）：只计一次
      if (seen.has(key)) continue;
      seen.add(key);
      let run = byRun.get(meta.runId);
      if (!run) {
        run = {
          runId: meta.runId,
          traceId: meta.traceId,
          startedAt: meta.occurredAt,
          endedAt: meta.occurredAt,
          workflow: meta.traceId.startsWith('incident-') ? 'diagnosis' : meta.traceId.startsWith('map-') ? 'mapping' : 'unknown',
          kindCounts: { run: 0, snapshot: 0, model: 0, decision: 0, tool: 0, validation: 0, draft: 0, save: 0, notification: 0 },
          modelCalls: [],
          outcome: null,
        };
        byRun.set(meta.runId, run);
      }
      run.kindCounts[meta.kind] += 1;
      if (meta.occurredAt < run.startedAt) run.startedAt = meta.occurredAt;
      if (meta.occurredAt > run.endedAt) run.endedAt = meta.occurredAt;
      if (meta.kind === 'run') {
        run.outcome = meta.phase;
        if (meta.outcomeCode) run.outcomeCode = meta.outcomeCode;
      }
      if (meta.kind === 'decision') {
        // category 在 outcomeCode（顶层），其余结论字段在 payload
        run.decision = { ...(meta.payload ?? {}), category: meta.outcomeCode } as AgentRun['decision'];
      }
    }
  }

  // model 事件按 run 配对：started 携带 request/promptVersion，终态（completed/failed）携带 response/error；
  // 一次调用在日志里是两个事件，聚合时合并为一条记录（以终态为准，request 从对应的 started 继承）
  const modelEventsByRun = collectModelEventsByRun(files);
  for (const run of byRun.values()) {
    run.modelCalls = pairModelEvents(modelEventsByRun.get(run.runId) ?? []);
  }

  return [...byRun.values()].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}

/**
 * 把 model 事件流配对为调用记录。
 * started 与终态（completed / failed）payload 都带 batchIndex 时按 batchIndex 精确配对
 * （映射 run 并发时批次乱序完成，FIFO 会把请求贴到别的批次的响应上）；
 * 否则（诊断 run 的 payload 无批次标识）回退到 FIFO：started 一定先于终态。
 */
function pairModelEvents(events: Array<{ meta: NonNullable<ParsedLogLine['agent']>; level: string }>): ModelCallRecord[] {
  type ModelEvent = { meta: NonNullable<ParsedLogLine['agent']>; level: string };
  const pendingStarts: ModelEvent[] = [];
  const pendingByBatch = new Map<number, ModelEvent>();
  const records: ModelCallRecord[] = [];
  const startOnly: ModelCallRecord[] = [];

  const batchIndexOf = (payload: Record<string, unknown> | undefined): number | undefined =>
    typeof payload?.batchIndex === 'number' ? payload.batchIndex : undefined;

  for (const event of events) {
    // 映射契约违规：kind:'validation' + error.code=OUTPUT_CONTRACT_VIOLATION，对应批次已有 completed 记录，
    // 回填为该记录的失败原因（一次调用，不另计）
    if (event.meta.kind === 'validation') {
      const payload = (event.meta.payload ?? {}) as Record<string, unknown>;
      const error = payload.error as ModelCallRecord['error'] | undefined;
      const batchIndex = batchIndexOf(payload);
      const target = batchIndex !== undefined ? records.find((r) => r.batchIndex === batchIndex && r.phase === 'completed') : undefined;
      if (target && error?.code === 'OUTPUT_CONTRACT_VIOLATION') {
        applyContractViolation(target, event, error);
      }
      continue;
    }
    if (event.meta.phase === 'started') {
      pendingStarts.push(event);
      const batchIndex = batchIndexOf(event.meta.payload as Record<string, unknown> | undefined);
      if (batchIndex !== undefined) pendingByBatch.set(batchIndex, event);
      continue;
    }
    // 诊断契约违规：model/completed 之后紧跟一条无 error 的 model/failed（payload 只有 response），
    // 是同一次调用的「弃用结论」标记，不是第二次调用
    if (
      event.meta.phase === 'failed' &&
      !hasErrorPayload(event.meta.payload) &&
      pendingStarts.length === 0 &&
      records.length > 0
    ) {
      const previous = records[records.length - 1];
      if (previous.phase === 'completed' && previous.batchIndex === undefined && previous.kind === 'model') {
        applyContractViolation(previous, event, { code: 'OUTPUT_CONTRACT_VIOLATION', httpStatus: null, message: event.meta.summary });
        continue;
      }
    }
    // completed / failed / cancelled：优先按 batchIndex 找到同批次的 started，否则配对到最早的未配对 started
    const batchIndex = batchIndexOf(event.meta.payload as Record<string, unknown> | undefined);
    let start: ModelEvent | undefined;
    if (batchIndex !== undefined && pendingByBatch.has(batchIndex)) {
      start = pendingByBatch.get(batchIndex);
      pendingByBatch.delete(batchIndex);
      const idx = pendingStarts.indexOf(start!);
      if (idx >= 0) pendingStarts.splice(idx, 1);
    } else {
      start = pendingStarts.shift();
      if (start) {
        const startBatch = batchIndexOf(start.meta.payload as Record<string, unknown> | undefined);
        if (startBatch !== undefined) pendingByBatch.delete(startBatch);
      }
    }
    const record = toModelCallRecord(event.meta, event.level);
    if (start) {
      const startPayload = (start.meta.payload ?? {}) as Record<string, unknown>;
      const request = startPayload.request as ModelCallRecord['request'] | undefined;
      if (request) record.request = request;
      if (typeof startPayload.promptVersion === 'string') {
        record.request = { ...record.request, promptVersion: startPayload.promptVersion };
      }
      if (typeof startPayload.batchIndex === 'number' && record.batchIndex === undefined) {
        record.batchIndex = startPayload.batchIndex;
      }
    }
    records.push(record);
  }

  // 没有终态事件的 started（run 中途崩溃 / 日志截断）：保留为 started-only 记录，不静默丢弃
  for (const orphan of pendingStarts) {
    startOnly.push(toModelCallRecord(orphan.meta, orphan.level));
  }

  return [...records, ...startOnly];
}

/** 把一次调用的记录改写为「输出契约违规」：phase=failed + 结构化 error，统计层按 error.code 计入 contractViolations */
function applyContractViolation(
  record: ModelCallRecord,
  event: { meta: NonNullable<ParsedLogLine['agent']>; level: string },
  error: NonNullable<ModelCallRecord['error']>
): void {
  record.phase = 'failed';
  record.level = event.level;
  record.summary = event.meta.summary;
  record.error = error;
}

function hasErrorPayload(payload: unknown): boolean {
  return typeof (payload as Record<string, unknown> | undefined)?.error === 'object' && (payload as Record<string, unknown>).error !== null;
}

function toModelCallRecord(
  meta: NonNullable<ParsedLogLine['agent']>,
  level: string
): ModelCallRecord {
  const payload = (meta.payload ?? {}) as Record<string, unknown>;
  const record: ModelCallRecord = {
    runId: meta.runId,
    traceId: meta.traceId,
    sequence: meta.sequence,
    kind: meta.kind,
    phase: meta.phase,
    occurredAt: meta.occurredAt,
    summary: meta.summary,
    level,
  };
  const request = payload.request as ModelCallRecord['request'] | undefined;
  if (request && typeof request === 'object') {
    record.request = request;
  }
  const response = payload.response as ModelCallRecord['response'] | undefined;
  if (response && typeof response === 'object') {
    record.response = response;
  }
  const error = payload.error as ModelCallRecord['error'] | undefined;
  if (error && typeof error === 'object') {
    record.error = error;
  }
  if (typeof payload.batchIndex === 'number') record.batchIndex = payload.batchIndex;
  return record;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export function summarizeAgentStats(files: ParsedLogFile[]): AgentStatsSummary {
  const runs = aggregateAgentRuns(files);
  const summary: AgentStatsSummary = {
    fileCount: files.length,
    agentEventCount: 0,
    runCount: runs.length,
    modelCalls: { total: 0, completed: 0, failed: 0, contractViolations: 0, incomplete: 0 },
    usage: { promptTokens: null, completionTokens: null, coverage: { withUsage: 0, total: 0 } },
    durationMs: { count: 0, min: 0, max: 0, avg: 0, p50: 0, p95: 0 },
    byPromptVersion: {},
    failuresByCode: {},
    diagnosisCategories: {},
    analysisUnavailableCount: 0,
  };

  const durations: number[] = [];
  let promptSum: number | null = null;
  let completionSum: number | null = null;

  // 与 aggregateAgentRuns 同口径去重（main.log + IndexedDB 导出会含同一事件）
  {
    const seen = new Set<string>();
    for (const file of files) {
      for (const line of file.lines) {
        if (!line.agent) continue;
        const key = eventKey(line.agent);
        if (seen.has(key)) continue;
        seen.add(key);
        summary.agentEventCount += 1;
      }
    }
  }

  for (const run of runs) {
    if (run.decision?.category) {
      summary.diagnosisCategories[run.decision.category] = (summary.diagnosisCategories[run.decision.category] ?? 0) + 1;
    }
    if (run.decision?.analysisUnavailable === true) {
      summary.analysisUnavailableCount += 1;
    }

    for (const call of run.modelCalls) {
      const promptVersion = call.request?.promptVersion ?? '(unknown)';

      // 已配对的调用记录以终态计数；started-only（无终态）单独计入 incomplete
      if (call.phase === 'started') {
        summary.modelCalls.total += 1;
        summary.modelCalls.incomplete += 1;
        summary.byPromptVersion[promptVersion] = summary.byPromptVersion[promptVersion] ?? { calls: 0, failed: 0 };
        summary.byPromptVersion[promptVersion].calls += 1;
        continue;
      }

      if (call.phase === 'completed') {
        summary.modelCalls.total += 1;
        summary.modelCalls.completed += 1;
        summary.byPromptVersion[promptVersion] = summary.byPromptVersion[promptVersion] ?? { calls: 0, failed: 0 };
        summary.byPromptVersion[promptVersion].calls += 1;

        if (call.response?.durationMs !== undefined) {
          durations.push(call.response.durationMs);
        }
        const usage = call.response?.usage;
        summary.usage.coverage.total += 1;
        if (usage) {
          summary.usage.coverage.withUsage += 1;
          if (usage.promptTokens !== null) {
            promptSum = (promptSum ?? 0) + usage.promptTokens;
          }
          if (usage.completionTokens !== null) {
            completionSum = (completionSum ?? 0) + usage.completionTokens;
          }
        }
      } else if (call.phase === 'failed') {
        summary.modelCalls.total += 1;
        summary.modelCalls.failed += 1;
        summary.byPromptVersion[promptVersion] = summary.byPromptVersion[promptVersion] ?? { calls: 0, failed: 0 };
        summary.byPromptVersion[promptVersion].calls += 1;
        summary.byPromptVersion[promptVersion].failed += 1;
        const code = call.error?.code ?? '(unknown)';
        if (code === 'OUTPUT_CONTRACT_VIOLATION') {
          summary.modelCalls.contractViolations += 1;
        }
        summary.failuresByCode[code] = (summary.failuresByCode[code] ?? 0) + 1;
      }
    }
  }

  summary.usage.promptTokens = promptSum;
  summary.usage.completionTokens = completionSum;

  durations.sort((a, b) => a - b);
  if (durations.length > 0) {
    summary.durationMs.count = durations.length;
    summary.durationMs.min = durations[0];
    summary.durationMs.max = durations[durations.length - 1];
    summary.durationMs.avg = Math.round(durations.reduce((s, v) => s + v, 0) / durations.length);
    summary.durationMs.p50 = percentile(durations, 50);
    summary.durationMs.p95 = percentile(durations, 95);
  }

  return summary;
}
