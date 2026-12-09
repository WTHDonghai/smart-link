import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  buildIncidentNotificationText,
  sendAgentNotification,
  selectNotificationTemplate,
  MAX_NOTIFICATION_TEXT_LENGTH,
} from '../../src/services/notificationApi';
import {
  MESSAGE_SEND_PATH,
  MESSAGE_TEMPLATE_LIST_PATH,
  MESSAGE_SEND_VARIABLE_ROOT_NAME,
  type MessageTemplateSummary,
} from '../../src/services/messageSendApi';
import type { AgentNotificationConfig } from '../../src/config/agentNotificationConfig';
import type { ApiFailureContext } from '../../src/types/agent';
import { clearTokensFromStorage, saveTokensToStorage } from '../../src/services/platformAuth';
import type { PlatformAuthTokens } from '../../src/types';

/**
 * Agent 值守通知客户端（唯一通道 apollo-push）。
 * 仅 Mock 不可控外部 I/O（fetch），文案构造、登录态门禁、模板匹配、请求体映射、状态语义全部为真实逻辑。
 */

// 取自 2026-12-08 bridgex 真实模板：租户 023190 的自建模板「异常通知」，msgContent = base64("{content}")
const CUSTOMER_TEMPLATE_ID = '2129872828183228417';
const TEMPLATE_BASE64_CONTENT = Buffer.from('{content}', 'utf-8').toString('base64');

function buildConfig(overrides?: Partial<AgentNotificationConfig>): AgentNotificationConfig {
  return {
    enabled: true,
    timeoutMs: 10_000,
    receivers: ['ding-user-001', 'ding-user-002'],
    ...overrides,
  };
}

function buildText(): string {
  return buildIncidentNotificationText({
    hotelName: '青山酒店',
    channelName: '美团',
    orderNo: '202611021234',
    summaryLines: ['页面出现登录验证，自动处理已停止。', '系统未再次提交订单。'],
    manualAction: '在该电脑完成登录验证后核对订单状态',
    traceRef: 'AG-20261102-0001',
  });
}

interface FetchCall {
  url: string;
  init: RequestInit;
}

function installFetchMock(respond: (call: FetchCall) => Promise<Response>): FetchCall[] {
  const calls: FetchCall[] = [];
  const mocked = vi.fn(async (url: string | URL, init?: RequestInit) => {
    const call = { url: String(url), init: init ?? {} };
    calls.push(call);
    return respond(call);
  });
  vi.stubGlobal('fetch', mocked);
  return calls;
}

function acceptedEnvelopeResponse(): Response {
  return new Response(JSON.stringify({ code: 200, success: true, msg: 'success', data: true }), {
    status: 200,
    statusText: 'OK',
    headers: { 'Content-Type': 'application/json' },
  });
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    headers: { 'Content-Type': 'application/json' },
  });
}

/** 模板列表接口的响应（结构与真实网关一致：data 为数组，正文 Base64） */
function templateListResponse(records: unknown[]): Response {
  return jsonResponse({ code: 200, success: true, msg: '操作成功', data: records });
}

/** 按真实响应形态构造一条模板记录 */
function templateRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: CUSTOMER_TEMPLATE_ID,
    status: 'A',
    name: '异常通知',
    channelCode: 'DING_TALK_ROBOT',
    msgContent: TEMPLATE_BASE64_CONTENT,
    ...overrides,
  };
}

/** 按请求路径分发的应答：模板列表 → templates，发送 → send */
function installPlatform(responses: { templates: Response; send: Response }): FetchCall[] {
  return installFetchMock(({ url }) => Promise.resolve(url.endsWith(MESSAGE_TEMPLATE_LIST_PATH) ? responses.templates : responses.send));
}

/** 只取出发送请求（排除模板列表查询），断言发送请求体时用 */
function sendCalls(calls: FetchCall[]): FetchCall[] {
  return calls.filter((call) => call.url.endsWith(MESSAGE_SEND_PATH));
}

function login(expiresInMs = 3600_000): void {
  saveTokensToStorage({
    accessToken: 'test-access-token',
    refreshToken: 'r',
    expiresAt: Date.now() + expiresInMs,
    tokenType: 'bearer',
    platformBaseUrl: 'https://gateway.example.com',
    tenantId: 'XR-01',
    authenticatedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  } as PlatformAuthTokens);
}

describe('buildIncidentNotificationText 确定性模板', () => {
  it('完整文案包含全部字段且格式正确', () => {
    const text = buildText();
    expect(text).toContain('【SmartLink 值守提醒】');
    expect(text).toContain('青山酒店 的美团订单 202611021234 暂未完成搬单。');
    expect(text).toContain('页面出现登录验证，自动处理已停止。');
    expect(text).toContain('请人工处理：在该电脑完成登录验证后核对订单状态');
    expect(text).toContain('处理记录：AG-20261102-0001');
    expect(text.length).toBeLessThanOrEqual(MAX_NOTIFICATION_TEXT_LENGTH);
  });

  it('任一必填字段缺失时立即报错（禁止兜底拼接）', () => {
    expect(() =>
      buildIncidentNotificationText({
        hotelName: '  ',
        channelName: '美团',
        orderNo: '1',
        summaryLines: ['事实'],
        manualAction: '处理',
        traceRef: 'AG-1',
      })
    ).toThrow('hotelName');
    expect(() =>
      buildIncidentNotificationText({
        hotelName: '酒店',
        channelName: '美团',
        orderNo: '1',
        summaryLines: [],
        manualAction: '处理',
        traceRef: 'AG-1',
      })
    ).toThrow('summaryLines');
  });

  it('超长文案显式报错，禁止悄悄截断', () => {
    expect(() =>
      buildIncidentNotificationText({
        hotelName: '酒'.repeat(MAX_NOTIFICATION_TEXT_LENGTH),
        channelName: '美团',
        orderNo: '1',
        summaryLines: ['事实'],
        manualAction: '处理',
        traceRef: 'AG-1',
      })
    ).toThrow('超出 2000 字上限');
  });
});

describe('buildIncidentNotificationText 接口四要素块（租户/接口/响应代码/响应实体）', () => {
  function buildWithApiFailure(
    apiFailure: ApiFailureContext,
    overrides?: Partial<Parameters<typeof buildIncidentNotificationText>[0]>
  ): string {
    return buildIncidentNotificationText({
      hotelName: '青山酒店',
      channelName: '美团',
      orderNo: '202611021234',
      summaryLines: ['渠道接口返回业务错误，自动入单已停止。'],
      manualAction: '请人工在渠道后台核对订单后重试',
      traceRef: 'AG-20261125-0001',
      apiFailure,
      ...overrides,
    });
  }

  const apiFailure: ApiFailureContext = {
    tenantId: 'INTEG',
    apiUrl: 'https://ebooking.example.com/api/v1/orders/202611021234',
    apiMethod: 'POST',
    httpStatus: 200,
    apiResponseExcerpt: '{"code":500,"msg":"系统异常"}',
  };

  it('非接口类失败：文案不包含四要素块', () => {
    const text = buildText();
    expect(text).not.toContain('失败租户');
    expect(text).not.toContain('失败接口');
    expect(text).not.toContain('响应实体');
  });

  it('四要素齐全且顺序固定，位于处置建议之前', () => {
    const text = buildWithApiFailure(apiFailure);
    expect(text).toContain('失败租户：INTEG');
    expect(text).toContain('失败接口：POST https://ebooking.example.com/api/v1/orders/202611021234');
    expect(text).toContain('响应代码：HTTP 200');
    expect(text).toContain('响应实体：{"code":500,"msg":"系统异常"}');
    expect(text.indexOf('响应实体')).toBeLessThan(text.indexOf('请人工处理'));
  });

  it('手机号与姓名明文保留，便于用户核对订单信息（不脱敏）', () => {
    const text = buildWithApiFailure({
      ...apiFailure,
      apiResponseExcerpt: '{"guestName":"张三","mobile":"13800138000","status_msg":"客人信息校验失败"}',
    });
    expect(text).toContain('张三');
    expect(text).toContain('13800138000');
  });

  it('未获得 HTTP 响应时如实说明，不显示伪造的状态码', () => {
    const text = buildWithApiFailure({ ...apiFailure, httpStatus: null, apiResponseExcerpt: '（响应体读取失败）' });
    expect(text).toContain('响应代码：未获得 HTTP 响应');
    expect(text).toContain('响应实体：（响应体读取失败）');
  });

  it('接口要素超长时逐字段截断，告警仍发得出去（不因超长丢失）', () => {
    // 模拟最坏情况：URL、实体、租户全部超长，叠加模型给出的最长摘要与建议
    const text = buildWithApiFailure(
      {
        tenantId: 'T'.repeat(200),
        apiUrl: `https://ebooking.example.com/${'path/'.repeat(200)}`,
        apiMethod: 'POST',
        httpStatus: 502,
        apiResponseExcerpt: '<html>'.repeat(200),
      },
      {
        summaryLines: ['摘'.repeat(200), `已观察事实：${'事'.repeat(160)}；${'实'.repeat(160)}`],
        manualAction: '建'.repeat(200),
      }
    );

    expect(text.length).toBeLessThanOrEqual(MAX_NOTIFICATION_TEXT_LENGTH);
    // 截断发生在接口要素上，处置建议与处理记录完整保留
    expect(text).toContain('失败租户：TTTT');
    expect(text).toContain('响应代码：HTTP 502');
    expect(text).toContain(`请人工处理：${'建'.repeat(200)}`);
    expect(text).toContain('处理记录：AG-20261125-0001');
  });

  it('空字段不会被截断成空行：缺省值如实显示', () => {
    const text = buildWithApiFailure({
      tenantId: '',
      apiUrl: '',
      apiMethod: '',
      httpStatus: null,
      apiResponseExcerpt: '',
    });
    expect(text).toContain('失败租户：unknown');
    expect(text).toContain('失败接口：');
    expect(text).toContain('响应实体：（响应体为空）');
  });
});

describe('selectNotificationTemplate 模板匹配（已激活 + 正文含 {content}）', () => {
  const template = (overrides: Partial<MessageTemplateSummary> = {}): MessageTemplateSummary => ({
    id: '2129872828183228417',
    name: '异常通知',
    active: true,
    content: '{content}',
    ...overrides,
  });

  it('唯一命中时返回该模板', () => {
    const target = template();
    expect(selectNotificationTemplate([template({ id: '1', active: false }), target])).toBe(target);
  });

  it('未激活的模板不参与匹配', () => {
    expect(() => selectNotificationTemplate([template({ active: false })])).toThrow('未找到可用的值守通知模板');
  });

  it('正文不含 {content} 的模板不参与匹配（不是值守通知用的单变量模板）', () => {
    expect(() => selectNotificationTemplate([template({ content: '您的验证码是{code}' })])).toThrow('未找到可用的值守通知模板');
  });

  it('回归：按服务端真实存储形态匹配——正文是 {content}，不带 $ 前缀', () => {
    // 2026-12-08 bridgex 实测 msgContent = "e2NvbnRlbnR9"，即 base64("{content}")。
    // 曾经按文档里的变量引用写法 ${content} 去匹配，结果一个模板都命不中，每条通知都会失败。
    expect(Buffer.from('e2NvbnRlbnR9', 'base64').toString('utf-8')).toBe('{content}');
    expect(selectNotificationTemplate([template()]).id).toBe('2129872828183228417');
    // 带 $ 的写法不是服务端的存储形态，不能作为匹配依据
    expect(template().content).not.toContain('$');
  });

  it('没有模板时报错，并列出现有模板数量供排查', () => {
    expect(() => selectNotificationTemplate([])).toThrow(
      '未找到可用的值守通知模板：当前租户没有「已激活且正文含 {content}」的自建消息模板（现有自建模板 0 个: 无）'
    );
  });

  it('命中多个时报错并列出候选，不取第一个——发错模板等于把告警发给错误的人', () => {
    expect(() => selectNotificationTemplate([template({ id: '11', name: '异常通知' }), template({ id: '12', name: '异常通知-备份' })])).toThrow(
      '值守通知模板不唯一：有 2 个「已激活且正文含 {content}」的自建消息模板（11（异常通知）、12（异常通知-备份））。请在推送服务台只保留一个激活的值守通知模板。'
    );
  });
});

describe('sendAgentNotification 发送（唯一通道 apollo-push）', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    clearTokensFromStorage();
  });

  it('先查模板再发送：模板 ID 取自接口而非配置，请求体映射文案，携带 App-Auth 与 X-Request-ID', async () => {
    login();
    const calls = installPlatform({
      templates: templateListResponse([templateRecord()]),
      send: acceptedEnvelopeResponse(),
    });
    const timeoutArgs: number[] = [];
    const originalTimeout = AbortSignal.timeout;
    AbortSignal.timeout = ((ms: number) => {
      timeoutArgs.push(ms);
      return new AbortController().signal;
    }) as typeof AbortSignal.timeout;
    try {
      const result = await sendAgentNotification(buildConfig({ timeoutMs: 7000 }), buildText(), {
        requestId: ' AG-20261123-0001 ',
      });
      expect(result.status).toBe('accepted');
    } finally {
      AbortSignal.timeout = originalTimeout;
    }

    // 两次请求：先 GET 模板列表，再 POST 发送；两次都套用通知超时
    expect(calls).toHaveLength(2);
    expect(calls.map((call) => call.url)).toEqual([
      `https://gateway.example.com${MESSAGE_TEMPLATE_LIST_PATH}`,
      `https://gateway.example.com${MESSAGE_SEND_PATH}`,
    ]);
    expect(timeoutArgs).toEqual([7000, 7000]);
    expect(MESSAGE_SEND_PATH).toBe('/notification/message/send');

    const [{ url, init }] = sendCalls(calls);
    const headers = new Headers(init.headers);
    expect(headers.get('App-Auth')).toBe('bearer test-access-token');
    expect(headers.get('X-Request-ID')).toBe('AG-20261123-0001');

    const body = JSON.parse(String(init.body));
    expect(body.messageTemplateId).toBe(CUSTOMER_TEMPLATE_ID);
    expect(typeof body.messageTemplateId).toBe('string');
    expect(body.source).toBe('customer');
    expect(body.receivers).toEqual(['ding-user-001', 'ding-user-002']);
    expect(body.variables).toEqual({ [MESSAGE_SEND_VARIABLE_ROOT_NAME]: buildText() });
    expect(url).not.toContain('message-sends');
  });

  it('未配置接收人时回落模板接收人：请求体不带 receivers 字段', async () => {
    login();
    const calls = installPlatform({ templates: templateListResponse([templateRecord()]), send: acceptedEnvelopeResponse() });
    const result = await sendAgentNotification(buildConfig({ receivers: [] }), buildText(), { requestId: 'AG-1' });
    expect(result.status).toBe('accepted');
    expect('receivers' in (JSON.parse(String(sendCalls(calls)[0].init.body)) as object)).toBe(false);
  });

  it('租户没有可用模板：返回 failed（未发送），不发发送请求', async () => {
    login();
    const calls = installPlatform({ templates: templateListResponse([]), send: acceptedEnvelopeResponse() });
    const result = await sendAgentNotification(buildConfig(), buildText(), { requestId: 'AG-2' });
    expect(result.status).toBe('failed');
    expect(result.detail).toContain('本次通知未发送');
    expect(result.detail).toContain('未找到可用的值守通知模板');
    expect(sendCalls(calls)).toHaveLength(0);
  });

  it('模板命中多个：返回 failed（未发送），不猜测、不取第一个', async () => {
    login();
    const calls = installPlatform({
      templates: templateListResponse([templateRecord(), templateRecord({ id: '2129872828183228999', name: '备份' })]),
      send: acceptedEnvelopeResponse(),
    });
    const result = await sendAgentNotification(buildConfig(), buildText(), { requestId: 'AG-3' });
    expect(result.status).toBe('failed');
    expect(result.detail).toContain('值守通知模板不唯一');
    expect(sendCalls(calls)).toHaveLength(0);
  });

  it('模板查询失败（接口 404）：返回 failed（未发送），如实带上服务端说明', async () => {
    login();
    const calls = installPlatform({
      templates: jsonResponse({ code: 404, success: false, msg: 'No endpoint GET /customer/message/templates/list.' }, 404),
      send: acceptedEnvelopeResponse(),
    });
    const result = await sendAgentNotification(buildConfig(), buildText(), { requestId: 'AG-4' });
    expect(result.status).toBe('failed');
    expect(result.detail).toContain('消息模板查询失败（HTTP 404）');
    expect(sendCalls(calls)).toHaveLength(0);
  });

  it('模板查询断连：返回 failed（未发送），不发起发送', async () => {
    login();
    const calls = installFetchMock(({ url }) =>
      url.endsWith(MESSAGE_TEMPLATE_LIST_PATH)
        ? Promise.reject(new DOMException('The operation was aborted', 'AbortError'))
        : Promise.resolve(acceptedEnvelopeResponse())
    );
    const result = await sendAgentNotification(buildConfig(), buildText(), { requestId: 'AG-5' });
    expect(result.status).toBe('failed');
    expect(result.detail).toContain('本次通知未发送');
    expect(sendCalls(calls)).toHaveLength(0);
  });

  it('缺少 requestId：抛错且不发任何请求（无幂等键不投递，也不去查模板）', async () => {
    login();
    const calls = installPlatform({ templates: templateListResponse([templateRecord()]), send: acceptedEnvelopeResponse() });
    await expect(sendAgentNotification(buildConfig(), buildText())).rejects.toThrow('requestId');
    await expect(sendAgentNotification(buildConfig(), buildText(), { requestId: '   ' })).rejects.toThrow('requestId');
    expect(calls).toHaveLength(0);
  });

  it('文案守卫：空文案与超长在发送前拒绝，请求不发出', async () => {
    login();
    const calls = installPlatform({ templates: templateListResponse([templateRecord()]), send: acceptedEnvelopeResponse() });
    await expect(sendAgentNotification(buildConfig(), '   ', { requestId: 'AG-1' })).rejects.toThrow('通知内容不能为空');
    await expect(
      sendAgentNotification(buildConfig(), 'x'.repeat(MAX_NOTIFICATION_TEXT_LENGTH + 1), { requestId: 'AG-2' })
    ).rejects.toThrow(`超出 ${MAX_NOTIFICATION_TEXT_LENGTH} 字上限`);
    expect(calls).toHaveLength(0);
  });

  it('平台授权缺失或已过期：返回 failed（未发送），不发起请求、不触发续期', async () => {
    const calls = installPlatform({ templates: templateListResponse([templateRecord()]), send: acceptedEnvelopeResponse() });

    const noLogin = await sendAgentNotification(buildConfig(), buildText(), { requestId: 'AG-1' });
    expect(noLogin.status).toBe('failed');
    expect(noLogin.detail).toContain('未发送');

    login(-1000);
    const expired = await sendAgentNotification(buildConfig(), buildText(), { requestId: 'AG-2' });
    expect(expired.status).toBe('failed');
    expect(expired.detail).toContain('未发送');

    // 关键：主进程不得为发通知而续期 Token（与渲染进程争用 refresh_token 会触发服务端轮换竞态）
    expect(calls).toHaveLength(0);
  });

  it('服务端明确拒绝与链路故障的状态透传：业务码与 5xx 分别为 failed / unknown', async () => {
    login();

    installPlatform({
      templates: templateListResponse([templateRecord()]),
      send: jsonResponse({ code: 1500033, success: false, msg: '缺少必填模板变量: content', data: null }),
    });
    const failed = await sendAgentNotification(buildConfig(), buildText(), { requestId: 'AG-3' });
    expect(failed.status).toBe('failed');
    expect(failed.detail).toContain('1500033');

    installPlatform({ templates: templateListResponse([templateRecord()]), send: jsonResponse({ msg: '网关故障' }, 502) });
    const unknown = await sendAgentNotification(buildConfig(), buildText(), { requestId: 'AG-4' });
    expect(unknown.status).toBe('unknown');
    expect(unknown.detail).toContain('结果未知');
  });
});
