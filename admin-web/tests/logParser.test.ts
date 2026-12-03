import { describe, it, expect } from 'vitest';
import { formatLogsForExport } from '@/src/utils/logExport';
import { parseLogFileText, parseLogLine } from '@admin/lib/logParser';
import type { SystemLogEntry } from '@/src/types';

/**
 * 解析器测试直接用桌面端 formatLogsForExport 生成输入：保证 round-trip 一致，
 * 而不是手写一份"看起来像"的格式串。
 */

function createEntry(overrides: Partial<SystemLogEntry> = {}): SystemLogEntry {
  return {
    id: 'log-1',
    timestamp: '2026-12-01 10:00:00.000',
    createdAt: 1764554400000,
    level: 'INFO',
    message: '基础日志',
    ...overrides,
  };
}

const AGENT_META = {
  agent: {
    schemaVersion: 1 as const,
    traceId: 'incident-AG-1',
    runId: 'diag-AG-1',
    spanId: 'diag-AG-1-s2',
    sequence: 2,
    kind: 'model' as const,
    phase: 'completed' as const,
    occurredAt: '2026-12-01T02:00:00.000Z',
    summary: '诊断模型返回（1234ms）',
    requiresCommitAck: true,
    payload: { response: { model: 'qwen', durationMs: 1234, content: '{"category":"unknown"}', usage: { promptTokens: 1200, completionTokens: 300 } } },
  },
};

describe('parseLogLine（round-trip 对 formatLogsForExport）', () => {
  it('最小条目：时间、级别、消息', () => {
    const line = formatLogsForExport([createEntry()]);
    const parsed = parseLogLine(line, 0, 'a.log');
    expect(parsed).not.toBeNull();
    expect(parsed!.entry.timestamp).toBe('2026-12-01 10:00:00.000');
    expect(parsed!.entry.level).toBe('INFO');
    expect(parsed!.entry.message).toBe('基础日志');
    expect(parsed!.entry.module).toBeUndefined();
    expect(parsed!.entry.event).toBeUndefined();
    expect(parsed!.agent).toBeNull();
  });

  it('含 module / event / 接口与任务上下文的完整条目', () => {
    const entry = createEntry({
      level: 'SUCCESS',
      module: 'API',
      event: 'API_REQUEST_SUCCESS',
      apiMethod: 'POST',
      apiUrl: '/toolkit/orders/import',
      httpStatus: 200,
      taskActionStage: 'order-import-submit',
      msgType: 'OTA_IMPORT_ORDER',
      orderNo: 'MT-889900',
      taskId: 'task-42',
      message: '入单成功',
      details: 'PMS-001',
      apiParams: { orderNo: 'MT-889900' },
      apiResponse: { success: true },
      taskResult: { imported: true },
    });
    const parsed = parseLogLine(formatLogsForExport([entry]), 0, 'a.log')!;
    expect(parsed.entry.module).toBe('API');
    expect(parsed.entry.event).toBe('API_REQUEST_SUCCESS');
    expect(parsed.entry.apiMethod).toBe('POST');
    expect(parsed.entry.apiUrl).toBe('/toolkit/orders/import');
    expect(parsed.entry.httpStatus).toBe(200);
    expect(parsed.entry.taskActionStage).toBe('order-import-submit');
    expect(parsed.entry.msgType).toBe('OTA_IMPORT_ORDER');
    expect(parsed.entry.orderNo).toBe('MT-889900');
    expect(parsed.entry.taskId).toBe('task-42');
    expect(parsed.entry.message).toBe('入单成功');
    expect(parsed.entry.details).toBe('PMS-001');
    expect(parsed.entry.apiParams).toEqual({ orderNo: 'MT-889900' });
    expect(parsed.entry.apiResponse).toEqual({ success: true });
    expect(parsed.entry.taskResult).toEqual({ imported: true });
  });

  it('event 省略时标签段仍按顺序识别（method / url / HTTP / stage）', () => {
    const entry = createEntry({
      module: 'DUTY_TASK',
      apiMethod: 'GET',
      apiUrl: '/toolkit/task/claim',
      httpStatus: 500,
      taskActionStage: 'claim',
      message: '认领失败',
    });
    const parsed = parseLogLine(formatLogsForExport([entry]), 0, 'a.log')!;
    expect(parsed.entry.event).toBeUndefined();
    expect(parsed.entry.apiMethod).toBe('GET');
    expect(parsed.entry.apiUrl).toBe('/toolkit/task/claim');
    expect(parsed.entry.httpStatus).toBe(500);
    expect(parsed.entry.taskActionStage).toBe('claim');
    expect(parsed.entry.message).toBe('认领失败');
  });

  it('Agent 事件：meta.agent 通过契约校验后可直接读取', () => {
    const entry = createEntry({
      event: 'AGENT_MODEL_COMPLETED',
      message: '诊断模型返回（1234ms）',
      meta: AGENT_META,
    });
    const parsed = parseLogLine(formatLogsForExport([entry]), 0, 'a.log')!;
    expect(parsed.entry.event).toBe('AGENT_MODEL_COMPLETED');
    expect(parsed.agent).not.toBeNull();
    expect(parsed.agent!.runId).toBe('diag-AG-1');
    expect(parsed.agent!.sequence).toBe(2);
    expect(parsed.agent!.payload).toEqual(AGENT_META.agent.payload);
  });

  it('消息正文含方括号时不被误判为标签', () => {
    const entry = createEntry({
      event: 'CRAWLER_LOG',
      message: '定位 [data-id="x"] 失败',
    });
    const parsed = parseLogLine(formatLogsForExport([entry]), 0, 'a.log')!;
    // 第一个 [data-id="x"] 不符合 stage=Done 后的任何标签 → 作为消息起点
    expect(parsed.entry.message).toBe('定位 [data-id="x"] 失败');
  });

  it('消息正文含 " | " 时按导出格式歧义拆为 message + details，内容不丢失', () => {
    // 导出格式里 message 与 details 之间就是 " | "，导出侧无法转义；解析器只能按首个分隔符拆分。
    // 这是格式的已知歧义，不是解析 bug：两段拼接回去等于原文。
    const entry = createEntry({ message: '定位失败 | 重试 2 次' });
    const parsed = parseLogLine(formatLogsForExport([entry]), 0, 'a.log')!;
    expect(parsed.entry.message).toBe('定位失败');
    expect(parsed.entry.details).toBe('重试 2 次');
    expect(`${parsed.entry.message} | ${parsed.entry.details}`).toBe(entry.message);
  });

  it('details 含有 JSON 与竖线时完整保留到下一个已知尾键', () => {
    const entry = createEntry({
      message: '错误',
      details: 'a | b: {"k":1} | response: fake',
      meta: { x: 1 },
    });
    const parsed = parseLogLine(formatLogsForExport([entry]), 0, 'a.log')!;
    expect(parsed.entry.details).toBe('a | b: {"k":1} | response: fake');
    expect(parsed.entry.meta).toEqual({ x: 1 });
  });

  it('无 apiMethod 的条目（值守/Agent 日志的常态）：stage / msgType / orderNo / taskId 仍是结构化字段而非混入消息', () => {
    const entry = createEntry({
      module: 'DUTY_TASK',
      event: 'ORDER_DETAIL_FETCH_FAILED',
      taskActionStage: 'collect-order',
      msgType: 'OTA_IMPORT_ORDER',
      orderNo: 'MT-1',
      taskId: 'task-9',
      message: '订单详情获取失败',
    });
    const parsed = parseLogLine(formatLogsForExport([entry]), 0, 'a.log')!;
    expect(parsed.entry.event).toBe('ORDER_DETAIL_FETCH_FAILED');
    expect(parsed.entry.apiMethod).toBeUndefined();
    expect(parsed.entry.taskActionStage).toBe('collect-order');
    expect(parsed.entry.msgType).toBe('OTA_IMPORT_ORDER');
    expect(parsed.entry.orderNo).toBe('MT-1');
    expect(parsed.entry.taskId).toBe('task-9');
    expect(parsed.entry.message).toBe('订单详情获取失败');
  });

  it('仅带 orderNo/taskId（无 event / method / stage）的条目', () => {
    const entry = createEntry({ orderNo: 'MT-2', taskId: 'task-10', message: '处理中' });
    const parsed = parseLogLine(formatLogsForExport([entry]), 0, 'a.log')!;
    expect(parsed.entry.orderNo).toBe('MT-2');
    expect(parsed.entry.taskId).toBe('task-10');
    expect(parsed.entry.message).toBe('处理中');
  });

  it('消息以全小写方括号词开头且条目无 stage：不被误吞为 taskActionStage', () => {
    const entry = createEntry({ event: 'CRAWLER_LOG', message: '[retry] 重试 3 次' });
    const parsed = parseLogLine(formatLogsForExport([entry]), 0, 'a.log')!;
    // stage 只认已知集合；未知小写词不匹配 method / url / HTTP / stage 任一段 → 整段作为消息
    expect(parsed.entry.taskActionStage).toBeUndefined();
    expect(parsed.entry.message).toBe('[retry] 重试 3 次');
  });

  it('meta 字符串字面量含 " | key: " 时（模型回复引用表格/日志行）仍能整体解析', () => {
    const entry = createEntry({
      event: 'AGENT_MODEL_COMPLETED',
      message: '诊断模型返回',
      details: '响应含竖线',
      meta: { agent: { ...AGENT_META.agent, payload: { response: { content: 'a | b\n | result: {"fake":true} | meta: x' } } } },
    });
    const parsed = parseLogLine(formatLogsForExport([entry]), 0, 'a.log')!;
    expect(parsed.entry.details).toBe('响应含竖线');
    expect(parsed.agent).not.toBeNull();
    expect(parsed.agent!.payload).toEqual({ response: { content: 'a | b\n | result: {"fake":true} | meta: x' } });
  });

  it('多段带键尾段中前段值含伪键名时不串段', () => {
    const entry = createEntry({
      message: 'm',
      apiParams: { note: 'x | response: 1' },
      apiResponse: { ok: true },
      meta: { k: 'v | meta: 2' },
    });
    const parsed = parseLogLine(formatLogsForExport([entry]), 0, 'a.log')!;
    expect(parsed.entry.apiParams).toEqual({ note: 'x | response: 1' });
    expect(parsed.entry.apiResponse).toEqual({ ok: true });
    expect(parsed.entry.meta).toEqual({ k: 'v | meta: 2' });
  });

  it('非日志行（空行 / 横幅 / 乱码）返回 null', () => {
    expect(parseLogLine('', 0, 'a.log')).toBeNull();
    expect(parseLogLine('# ===== Smart Link main process started =====', 0, 'a.log')).toBeNull();
    expect(parseLogLine('random garbage', 0, 'a.log')).toBeNull();
  });
});

describe('parseLogFileText', () => {
  it('多行解析、Agent 计数、unparsed 统计', () => {
    const text = [
      '# ===== banner =====',
      formatLogsForExport([createEntry()]),
      '',
      formatLogsForExport([createEntry({ event: 'AGENT_RUN_STARTED', meta: AGENT_META })]),
      'not a log line',
      formatLogsForExport([createEntry({ event: 'AGENT_RUN_COMPLETED', meta: AGENT_META })]),
    ].join('\n');
    const file = parseLogFileText(text, 'a.log');
    expect(file.fileName).toBe('a.log');
    expect(file.lines).toHaveLength(3);
    expect(file.agentEventCount).toBe(2);
    expect(file.unparsed).toEqual(['not a log line']);
  });

  it('主进程日志横幅被跳过而非计入 unparsed', () => {
    const file = parseLogFileText('# ===== Smart Link main process started | version=2.1.7 =====\n', 'main.log');
    expect(file.lines).toHaveLength(0);
    expect(file.unparsed).toHaveLength(0);
  });
});
