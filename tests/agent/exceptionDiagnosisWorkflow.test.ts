import { describe, it, expect, beforeEach, afterEach, vi, type MockInstance } from 'vitest';
import type { AgentLogPersistedAck, ExceptionIncident } from '../../src/types/agent';
import type { LogEventType } from '../../src/types';
import type { TrackOptions } from '../../src/services/logger';
import {
  runExceptionDiagnosis,
  validateDiagnosisModelResponse,
  type IncidentCaptureInput,
  type ExceptionDiagnosisOptions,
} from '../../src/agent/exceptionDiagnosisWorkflow';
import { NotificationDeduplicator } from '../../src/agent/notificationDeduplicator';
import { agentTraceLedger } from '../../src/agent/agentTraceLedger';
import { logger } from '../../src/services/logger';
import type { SystemLogEntry } from '../../src/types';
import type { AgentNotificationConfig } from '../../src/config/agentNotificationConfig';
import type { ModelCallInput, ModelCallResult } from '../../src/agent/agentModelClient';
import type { NotificationSendResult } from '../../src/services/notificationApi';
import { buildExceptionDiagnosisMessages } from '../../src/agent/prompts/exceptionDiagnosisInstructions';

/**
 * 异常诊断工作流：真实编排/校验/兑底/去重逻辑，
 * 仅注入外部 I/O（模型调用、通知发送、账本确认）。
 */

function buildCapture(overrides?: Partial<IncidentCaptureInput>): IncidentCaptureInput {
  return {
    taskId: 'task-1',
    channelCode: 'MEITUAN',
    orderNo: 'ORD-1001',
    hotelScope: '酒店 1001',
    msgType: 'OTA_IMPORT_ORDER',
    failurePhase: 'inspect-order-detail',
    errorCode: 'ORDER_DETAIL_FETCH_FAILED',
    errorMessage: '定位订单卡片超时 ORDER_CARD_NOT_FOUND',
    retryable: true,
    sideEffectState: 'not_started',
    apiFailure: null,
    observePage: async () => ({
      observedAt: '2026-11-03T10:00:00.000Z',
      pageUrl: 'https://ota.example.com/orders',
      visibleTextExcerpt: '页面可见文本',
      dialogs: [
        {
          frameUrl: 'https://ota.example.com/orders',
          role: 'dialog',
          title: '系统公告',
          bodyText: '今日凌晨系统升级',
          buttons: ['我知道了'],
          className: '',
          imageOnly: false,
          hasCloseIcon: false,
        },
      ],
    }),
    ...overrides,
  };
}

function buildNotificationConfig(enabled = true): AgentNotificationConfig {
  return {
    enabled,
    timeoutMs: 5000,
    receivers: [],
  };
}

function buildOptions(overrides?: {
  modelCall?: ExceptionDiagnosisOptions['modelCall'];
  notifySend?: ExceptionDiagnosisOptions['notifySend'];
  notification?: AgentNotificationConfig;
  deduplicator?: NotificationDeduplicator;
}): ExceptionDiagnosisOptions {
  return {
    endpoint: { baseUrl: 'https://gateway.example.com/v1', apiKey: 'sk-x' },
    model: 'test-diagnosis-model',
    timeoutMs: 5000,
    notification: overrides?.notification ?? buildNotificationConfig(),
    deduplicator: overrides?.deduplicator ?? new NotificationDeduplicator(),
    modelCall: overrides?.modelCall,
    notifySend: overrides?.notifySend,
  };
}

function buildModelResult(parsedJson: unknown): ModelCallResult {
  return {
    content: JSON.stringify(parsedJson),
    parsedJson,
    usage: { promptTokens: 50, completionTokens: 20 },
    model: 'test-diagnosis-model',
    durationMs: 4,
  };
}

const VALID_DIAGNOSIS = {
  category: 'page_blocked',
  severity: 'high',
  confidence: 'medium',
  summary: '页面被系统公告遮挡，订单详情未能打开',
  manualAction: '请人工关闭公告后重试该订单',
  facts: ['错误信息：定位订单卡片超时', '页面观察：存在标题为「系统公告」的浮层'],
};

let trackSpy: MockInstance<(event: LogEventType | string, options?: TrackOptions) => SystemLogEntry>;
let ackSpy: MockInstance<
  (entryId: string, options?: { timeoutMs?: number }) => Promise<AgentLogPersistedAck>
>;

beforeEach(() => {
  let entryId = 0;
  trackSpy = vi.spyOn(logger, 'track').mockImplementation(() => {
    entryId += 1;
    return { id: `log-${entryId}` } as SystemLogEntry;
  });
  ackSpy = vi
    .spyOn(agentTraceLedger, 'waitForLogCommitAck')
    .mockResolvedValue({ entryId: 'log-1', runId: 'r', sequence: 1, status: 'committed' });
});

afterEach(() => {
  trackSpy.mockRestore();
  ackSpy.mockRestore();
});

describe('validateDiagnosisModelResponse 契约校验', () => {
  it('接受合法诊断输出', () => {
    const outcome = validateDiagnosisModelResponse(VALID_DIAGNOSIS, 'AG-1');
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.conclusion.category).toBe('page_blocked');
    expect(outcome.conclusion.analysisUnavailable).toBe(false);
  });

  it('拒绝越界枚举、缺失字段与超长内容', () => {
    expect(validateDiagnosisModelResponse({ ...VALID_DIAGNOSIS, category: 'hacked' }, 'AG-1')).toMatchObject({ ok: false });
    expect(validateDiagnosisModelResponse({ ...VALID_DIAGNOSIS, severity: 'critical' }, 'AG-1')).toMatchObject({ ok: false });
    expect(validateDiagnosisModelResponse({ ...VALID_DIAGNOSIS, summary: '' }, 'AG-1')).toMatchObject({ ok: false });
    expect(validateDiagnosisModelResponse({ ...VALID_DIAGNOSIS, facts: [] }, 'AG-1')).toMatchObject({ ok: false });
    expect(validateDiagnosisModelResponse({ ...VALID_DIAGNOSIS, facts: Array.from({ length: 11 }, () => 'f') }, 'AG-1')).toMatchObject({ ok: false });
    expect(validateDiagnosisModelResponse('not-object', 'AG-1')).toMatchObject({ ok: false });
  });
});

describe('runExceptionDiagnosis 主链路', () => {
  it('模型诊断成功且通知受理：notified，追踪事件齐备', async () => {
    const modelCall = vi.fn(async () => buildModelResult(VALID_DIAGNOSIS));
    // 用生产类型标注 mock：保证 mock 签名与 notifySend 契约同步，新增参数不会被测试"看不见"
    const notifySend = vi.fn<NonNullable<ExceptionDiagnosisOptions['notifySend']>>(
      async (): Promise<NotificationSendResult> => ({
        status: 'accepted',
        detail: '企业微信机器人已受理',
      })
    );

    const result = await runExceptionDiagnosis(buildCapture(), buildOptions({ modelCall, notifySend }));

    expect(result.outcome).toBe('notified');
    expect(result.conclusion?.category).toBe('page_blocked');
    expect(result.conclusion?.analysisUnavailable).toBe(false);
    expect(result.incidentId).toMatch(/^AG-\d{8}-/);

    // 通知文案包含真实字段：酒店、订单、事实与处理记录号
    const notifyText = notifySend.mock.calls[0][1];
    expect(notifyText).toContain('酒店 1001');
    expect(notifyText).toContain('ORD-1001');
    expect(notifyText).toContain('请人工关闭公告后重试该订单');
    expect(notifyText).toContain(result.incidentId);
    expect(notifyText).not.toContain('13812345678');

    // apollo-push 通道的幂等键（X-Request-ID）必须随 incidentId 传入：丢掉第三个参数会让
    // 服务端 10 秒重复提交保护成为唯一去重手段
    expect(notifySend.mock.calls[0][2]).toEqual({ requestId: result.incidentId });

    const eventNames = trackSpy.mock.calls.map((call) => call[0]);
    expect(eventNames).toEqual([
      'AGENT_RUN_STARTED',
      'AGENT_SNAPSHOT_COMPLETED',
      'AGENT_MODEL_STARTED',
      'AGENT_MODEL_COMPLETED',
      'AGENT_DECISION_COMPLETED',
      'AGENT_NOTIFICATION_COMPLETED',
      'AGENT_RUN_COMPLETED',
    ]);
    // 诊断提示词版本随追踪事件留档（与产品映射对齐）
    const modelStarted = trackSpy.mock.calls.find((call) => call[0] === 'AGENT_MODEL_STARTED');
    const agentMeta = modelStarted?.[1]?.meta?.agent as {
      payload?: {
        promptVersion?: string;
        request?: { model: string; timeoutMs: number; messages: Array<{ role: string; content: string }> };
      };
    } | undefined;
    expect(agentMeta?.payload?.promptVersion).toBe('exception-diagnosis-v1');

    // 模型完整输入随「调用开始」事件落日志：可逐字复现发给模型的 system 指令与当次证据
    expect(agentMeta?.payload?.request?.model).toBe('test-diagnosis-model');
    expect(agentMeta?.payload?.request?.timeoutMs).toBe(5000);
    expect(agentMeta?.payload?.request?.messages).toHaveLength(2);
    expect(agentMeta?.payload?.request?.messages[0].role).toBe('system');
    expect(agentMeta?.payload?.request?.messages[1].role).toBe('user');
    // user 消息即送模型的原始输入：必须包含当次异常的关键证据
    const userContent = agentMeta?.payload?.request?.messages[1].content ?? '';
    expect(userContent).toContain('ORD-1001');
    expect(userContent).toContain('ORDER_DETAIL_FETCH_FAILED');
    expect(userContent).toContain('系统公告');

    // 模型原始回复随「返回」事件落日志：供离线核对 parsedJson 与原文一致
    const modelCompleted = trackSpy.mock.calls.find((call) => call[0] === 'AGENT_MODEL_COMPLETED');
    const completedMeta = modelCompleted?.[1]?.meta?.agent as {
      payload?: { response?: { model: string; durationMs: number; content: string; usage: unknown } };
    } | undefined;
    expect(completedMeta?.payload?.response?.model).toBe('test-diagnosis-model');
    expect(completedMeta?.payload?.response?.durationMs).toBe(4);
    expect(completedMeta?.payload?.response?.usage).toEqual({ promptTokens: 50, completionTokens: 20 });
    expect(JSON.parse(completedMeta?.payload?.response?.content ?? 'null')).toEqual(VALID_DIAGNOSIS);
  });

  it('模型不可用：退回确定性模板并照常通知，analysisUnavailable 如实标记', async () => {
    const modelCall = vi.fn(async () => {
      throw new Error('模型服务返回 HTTP 503');
    });
    const notifySend = vi.fn(
      async (_config: AgentNotificationConfig, _text: string): Promise<NotificationSendResult> => ({
        status: 'accepted',
        detail: '企业微信机器人已受理',
      })
    );

    const result = await runExceptionDiagnosis(
      buildCapture({ errorCode: 'RISK_VERIFICATION_REQUIRED' }),
      buildOptions({ modelCall, notifySend })
    );

    expect(result.outcome).toBe('notified');
    expect(result.conclusion?.analysisUnavailable).toBe(true);
    expect(result.conclusion?.category).toBe('risk_verification');
    expect(result.conclusion?.manualAction).toContain('安全验证');
    expect(notifySend).toHaveBeenCalledTimes(1);

    // 模型失败事件携带结构化错误证据（码 / HTTP 状态 / 消息），不只是一句散文
    const modelFailed = trackSpy.mock.calls.find((call) => call[0] === 'AGENT_MODEL_FAILED');
    const failedMeta = modelFailed?.[1]?.meta?.agent as {
      payload?: { error?: { code: string; httpStatus: number | null; message: string } };
    } | undefined;
    expect(failedMeta?.payload?.error).toEqual({
      code: 'UNKNOWN',
      httpStatus: null,
      message: '模型服务返回 HTTP 503',
    });
  });

  it('诊断消息构造抛错（证据序列化失败）：同样退回确定性模板并照常通知，而不是让整次运行逃逸', async () => {
    const modelCall = vi.fn(async () => buildModelResult(VALID_DIAGNOSIS));
    const notifySend = vi.fn(
      async (_config: AgentNotificationConfig, _text: string): Promise<NotificationSendResult> => ({
        status: 'accepted',
        detail: '企业微信机器人已受理',
      })
    );
    // buildExceptionDiagnosisMessages 会 JSON.stringify 现场证据；buttons 原样进入 payload，
    // 让它在序列化时抛错（模拟证据里混入不可序列化内容），确定性模板不序列化 buttons 所以仍可降级
    const buttons = ['我知道了'] as string[] & { toJSON: () => never };
    buttons.toJSON = () => {
      throw new TypeError('Do not know how to serialize');
    };
    const capture = buildCapture({
      observePage: async () => ({
        observedAt: '2026-11-03T10:00:00.000Z',
        pageUrl: 'https://ota.example.com/orders',
        visibleTextExcerpt: '页面可见文本',
        dialogs: [{ frameUrl: 'https://ota.example.com/orders', role: 'dialog', title: '系统公告', bodyText: '今日凌晨系统升级', buttons, className: '', imageOnly: false, hasCloseIcon: false }],
      }),
    });

    const result = await runExceptionDiagnosis(capture, buildOptions({ modelCall, notifySend }));

    expect(modelCall).not.toHaveBeenCalled();
    expect(result.outcome).toBe('notified');
    expect(result.conclusion?.analysisUnavailable).toBe(true);
    expect(notifySend).toHaveBeenCalledTimes(1);
    expect(trackSpy.mock.calls.some((call) => call[0] === 'AGENT_MODEL_FAILED')).toBe(true);
  });

  it('模型输出不符合契约：弃用模型结论退回模板', async () => {
    const modelCall = vi.fn(async () => buildModelResult({ category: 'guess', summary: 'x' }));
    const notifySend = vi.fn(async (): Promise<NotificationSendResult> => ({ status: 'accepted', detail: 'ok' }));

    const result = await runExceptionDiagnosis(buildCapture(), buildOptions({ modelCall, notifySend }));

    expect(result.outcome).toBe('notified');
    expect(result.conclusion?.analysisUnavailable).toBe(true);
    expect(result.conclusion?.category).toBe('unknown');

    // 契约违规时完整保留模型原文：离线可核对是哪条输出规则没被遵守
    const modelFailed = trackSpy.mock.calls.find((call) => call[0] === 'AGENT_MODEL_FAILED');
    const failedMeta = modelFailed?.[1]?.meta?.agent as {
      payload?: { response?: { content: string } };
    } | undefined;
    expect(JSON.parse(failedMeta?.payload?.response?.content ?? 'null')).toEqual({ category: 'guess', summary: 'x' });
  });

  it('同窗口重复异常被抑制：不调用模型也不推送，但留下审计事件', async () => {
    const modelCall = vi.fn(async () => buildModelResult(VALID_DIAGNOSIS));
    const notifySend = vi.fn(async (): Promise<NotificationSendResult> => ({ status: 'accepted', detail: 'ok' }));
    const deduplicator = new NotificationDeduplicator();
    const options = buildOptions({ modelCall, notifySend, deduplicator });

    const first = await runExceptionDiagnosis(buildCapture(), options);
    const second = await runExceptionDiagnosis(buildCapture(), options);

    expect(first.outcome).toBe('notified');
    expect(second.outcome).toBe('suppressed_duplicate');
    expect(modelCall).toHaveBeenCalledTimes(1);
    expect(notifySend).toHaveBeenCalledTimes(1);

    const suppressedEvents = trackSpy.mock.calls.filter((call) => call[0] === 'AGENT_RUN_COMPLETED');
    expect(suppressedEvents).toHaveLength(2);
    const lastMeta = suppressedEvents[1][1]?.meta?.agent as Record<string, unknown>;
    expect(lastMeta.outcomeCode).toBe('suppressed_duplicate');
  });

  it('通知未开启：诊断照常落追踪，推送显式跳过', async () => {
    const modelCall = vi.fn(async () => buildModelResult(VALID_DIAGNOSIS));
    const notifySend = vi.fn(async (): Promise<NotificationSendResult> => ({ status: 'accepted', detail: 'ok' }));

    const result = await runExceptionDiagnosis(
      buildCapture(),
      buildOptions({ modelCall, notifySend, notification: buildNotificationConfig(false) })
    );

    expect(result.outcome).toBe('skipped');
    expect(result.skipReason).toBe('消息通知未开启');
    expect(result.conclusion?.category).toBe('page_blocked');
    expect(notifySend).not.toHaveBeenCalled();
  });

  it('通知传输结果未知（unknown）：登记去重窗口避免轰炸，终态 notify_failed', async () => {
    const modelCall = vi.fn(async () => buildModelResult(VALID_DIAGNOSIS));
    const notifySend = vi.fn(async (): Promise<NotificationSendResult> => ({
      status: 'unknown',
      detail: '通知请求未获响应（可能超时或网络中断），结果未知',
    }));
    const deduplicator = new NotificationDeduplicator();
    const options = buildOptions({ modelCall, notifySend, deduplicator });

    const first = await runExceptionDiagnosis(buildCapture(), options);
    const second = await runExceptionDiagnosis(buildCapture(), options);

    expect(first.outcome).toBe('notify_failed');
    // unknown 也登记窗口：短时间内同异常不再轰炸
    expect(second.outcome).toBe('suppressed_duplicate');
  });

  it('通知客户端自身抛错：不逃逸出工作流，落追踪并终态 notify_failed，且不登记去重窗口', async () => {
    const modelCall = vi.fn(async () => buildModelResult(VALID_DIAGNOSIS));
    const notifySend = vi.fn(async (): Promise<NotificationSendResult> => {
      throw new Error('apollo-push 通道需要 requestId（X-Request-ID）作为幂等键');
    });
    const deduplicator = new NotificationDeduplicator();
    const options = buildOptions({ modelCall, notifySend, deduplicator });

    // 抛错必须被工作流消化：runExceptionDiagnosis 不得 reject（否则 main 进程只能记一条"意外终止"而无审计）
    const result = await runExceptionDiagnosis(buildCapture(), options);
    expect(result.outcome).toBe('notify_failed');
    expect(result.notifyDetail).toContain('requestId');
    expect(result.failureReason).toContain('requestId');
    expect(result.conclusion?.category).toBe(VALID_DIAGNOSIS.category);

    // 未发起有效投递：不登记去重窗口，下一次同异常仍应尝试通知
    expect(deduplicator.shouldNotify(
      { channelCode: buildCapture().channelCode, orderNo: buildCapture().orderNo ?? '', errorCode: buildCapture().errorCode },
      Date.now()
    ).notify).toBe(true);
  });

  it('配置/契约类失败不触发诊断（零模型调用零追踪）', async () => {
    const modelCall = vi.fn();
    const notifySend = vi.fn();

    const result = await runExceptionDiagnosis(
      buildCapture({ errorCode: 'CONFIRM_IMPORT_DISABLED' }),
      buildOptions({ modelCall, notifySend })
    );

    expect(result.outcome).toBe('skipped');
    expect(result.skipReason).toContain('不触发异常诊断');
    expect(modelCall).not.toHaveBeenCalled();
    expect(notifySend).not.toHaveBeenCalled();
    expect(trackSpy).not.toHaveBeenCalled();
  });

  it('页面观察不可用：继续诊断并如实记录证据缺失', async () => {
    const modelCall = vi.fn(async () => buildModelResult(VALID_DIAGNOSIS));
    const notifySend = vi.fn(async (): Promise<NotificationSendResult> => ({ status: 'accepted', detail: 'ok' }));

    const result = await runExceptionDiagnosis(
      buildCapture({ observePage: async () => null }),
      buildOptions({ modelCall, notifySend })
    );

    expect(result.outcome).toBe('notified');
    const snapshotEvent = trackSpy.mock.calls.find((call) => call[0] === 'AGENT_SNAPSHOT_COMPLETED');
    expect(snapshotEvent?.[1]?.message).toContain('页面观察不可用');
  });

  it('错误信息含敏感数据时：送模型与通知前统一脱敏（设计 7.1）', async () => {
    const modelCall = vi.fn(async (_input: ModelCallInput) => buildModelResult(VALID_DIAGNOSIS));
    const notifySend = vi.fn(
      async (): Promise<NotificationSendResult> => ({ status: 'accepted', detail: 'ok' })
    );

    const result = await runExceptionDiagnosis(
      buildCapture({ errorMessage: '下单人 13812345678 联系失败，证件 11010119900307867X 校验未通过' }),
      buildOptions({ modelCall, notifySend })
    );

    expect(result.outcome).toBe('notified');
    // 模型输入中不得出现未脱敏的原始敏感串，脱敏形态保留供诊断
    const modelInput = modelCall.mock.calls[0][0].messages.map((message) => message.content).join('\n');
    expect(modelInput).not.toContain('13812345678');
    expect(modelInput).not.toContain('11010119900307867X');
    expect(modelInput).toContain('138****5678');
    expect(modelInput).toContain('1101************7X');
  });

  it('确定性模板包含失败阶段事实；副作用未知时提示先权威核对（设计 7.1）', async () => {
    const modelCall = vi.fn(async (_input: ModelCallInput) => {
      throw new Error('模型服务返回 HTTP 503');
    });
    const notifySend = vi.fn(
      async (_config: AgentNotificationConfig, _text: string): Promise<NotificationSendResult> => ({
        status: 'accepted',
        detail: 'ok',
      })
    );

    const result = await runExceptionDiagnosis(
      buildCapture({ failurePhase: 'submit-import', sideEffectState: 'unknown' }),
      buildOptions({ modelCall, notifySend })
    );

    expect(result.conclusion?.analysisUnavailable).toBe(true);
    expect(result.conclusion?.observedFacts).toContain('失败阶段：submit-import');
    expect(result.conclusion?.observedFacts).toContain('外部提交状态未知，请先权威核对订单是否已提交');
    // 通知文案携带模板的人工核对指引（阶段与副作用事实进结论 facts 与追踪审计）
    const notifyText = notifySend.mock.calls[0][1];
    expect(notifyText).toContain('请人工核对订单状态与渠道后台');
  });

  it('模型配置缺失（省略 endpoint/model）：直接退回确定性模板并照常通知（设计 8.2 异常告警路径）', async () => {
    const notifySend = vi.fn(
      async (_config: AgentNotificationConfig, _text: string): Promise<NotificationSendResult> => ({
        status: 'accepted',
        detail: 'ok',
      })
    );
    const options = buildOptions({ notifySend });
    delete (options as Partial<ExceptionDiagnosisOptions>).endpoint;
    delete (options as Partial<ExceptionDiagnosisOptions>).model;

    const result = await runExceptionDiagnosis(
      buildCapture({ errorCode: 'RISK_VERIFICATION_REQUIRED' }),
      options
    );

    expect(result.outcome).toBe('notified');
    expect(result.conclusion?.analysisUnavailable).toBe(true);
    expect(result.conclusion?.category).toBe('risk_verification');
    // 配置缺失如实进入追踪事件，不伪装成模型结论
    const failedEvent = trackSpy.mock.calls.find((call) => call[0] === 'AGENT_MODEL_FAILED');
    expect(failedEvent?.[1]?.message).toContain('诊断模型配置缺失');
  });

  it('首条关键事件确认失败：诊断终止，不发起模型调用', async () => {
    ackSpy.mockRejectedValue(new Error('等待 Agent 日志提交确认超时'));
    const modelCall = vi.fn();
    const notifySend = vi.fn();

    const result = await runExceptionDiagnosis(buildCapture(), buildOptions({ modelCall, notifySend }));

    expect(result.outcome).toBe('skipped');
    expect(result.failureReason).toContain('关键追踪事件持久化确认失败');
    expect(modelCall).not.toHaveBeenCalled();
    expect(notifySend).not.toHaveBeenCalled();
  });
});

describe('buildExceptionDiagnosisMessages 弹窗证据(纯函数)', () => {
  const baseIncident: ExceptionIncident = {
    incidentId: 'AG-20261214-a1b2c3',
    taskId: 'TASK-1',
    channelCode: 'MEITUAN',
    orderNo: 'ORD-1001',
    hotelScope: '酒店 1001',
    msgType: 'OTA_IMPORT_ORDER',
    failurePhase: 'inspect-order-detail',
    errorCode: 'ORDER_DETAIL_FETCH_FAILED',
    errorMessage: '定位订单卡片超时',
    retryable: true,
    sideEffectState: 'not_started',
    occurredAt: '2026-12-14T10:00:00.000Z',
    apiFailure: null,
    observation: null,
  };

  /** 从用户消息中解出发给模型的弹窗证据列表(消息格式:一行指令前缀 + 换行 + JSON 载荷) */
  const dialogEvidence = (incident: ExceptionIncident): Array<Record<string, unknown>> => {
    const userContent = buildExceptionDiagnosisMessages(incident)[1].content;
    const payload = JSON.parse(userContent.slice(userContent.indexOf('\n') + 1)) as {
      pageObservation: { dialogs: Array<Record<string, unknown>> } | null;
    };
    return payload.pageObservation?.dialogs ?? [];
  };

  it('纯图片推广弹窗标注 kind=image-only:文字线索全空时模型仍能知道这是图片弹窗', () => {
    const evidence = dialogEvidence({
      ...baseIncident,
      observation: {
        observedAt: '2026-12-14T10:00:00.000Z',
        pageUrl: 'https://ebooking.example.com/orders',
        visibleTextExcerpt: '',
        dialogs: [
          {
            frameUrl: 'https://ebooking.example.com/orders',
            role: 'mtd-react-modal vina-push-resource-modal-container',
            title: '',
            bodyText: '',
            buttons: [],
            className: 'mtd-react-modal vina-push-resource-modal-container',
            imageOnly: true,
            hasCloseIcon: true,
          },
        ],
      },
    });

    expect(evidence).toHaveLength(1);
    expect(evidence[0]).toEqual({
      kind: 'image-only',
      title: '',
      bodyText: '',
      buttons: [],
    });
  });

  it('有文字的弹窗标注 kind=text,且容器 class 不外泄给模型(页面不可信内容,诊断无需 DOM 类名)', () => {
    const evidence = dialogEvidence({
      ...baseIncident,
      observation: {
        observedAt: '2026-12-14T10:00:00.000Z',
        pageUrl: 'https://ebooking.example.com/orders',
        visibleTextExcerpt: '',
        dialogs: [
          {
            frameUrl: 'https://ebooking.example.com/orders',
            role: 'dialog',
            title: '系统公告',
            bodyText: '今日凌晨系统升级',
            buttons: ['我知道了'],
            className: 'mtd-modal-wrapper mtd-modal-center',
            imageOnly: false,
            hasCloseIcon: false,
          },
        ],
      },
    });

    expect(evidence[0]).toEqual({ kind: 'text', title: '系统公告', bodyText: '今日凌晨系统升级', buttons: ['我知道了'] });
    expect(Object.keys(evidence[0])).not.toContain('className');
  });
});
