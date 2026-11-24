import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  buildIncidentNotificationText,
  sendAgentNotification,
  MAX_NOTIFICATION_TEXT_LENGTH,
} from '../../src/services/notificationApi';
import { MESSAGE_SEND_PATH, MESSAGE_SEND_VARIABLE_ROOT_NAME } from '../../src/services/messageSendApi';
import type { AgentNotificationConfig } from '../../src/config/agentNotificationConfig';
import { clearTokensFromStorage, saveTokensToStorage } from '../../src/services/platformAuth';
import type { PlatformAuthTokens } from '../../src/types';

/**
 * Agent 值守通知客户端（唯一通道 apollo-push）。
 * 仅 Mock 不可控外部 I/O（fetch），文案构造、登录态门禁、请求体映射、状态语义全部为真实逻辑。
 */

const SNOWFLAKE_TEMPLATE_ID = '1648173576341270529';

function buildConfig(overrides?: Partial<AgentNotificationConfig>): AgentNotificationConfig {
  return {
    enabled: true,
    timeoutMs: 10_000,
    messageTemplateId: SNOWFLAKE_TEMPLATE_ID,
    messageTemplateSource: 'system',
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

describe('sendAgentNotification 发送（唯一通道 apollo-push）', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    clearTokensFromStorage();
  });

  it('经网关发送：请求体正确映射配置与文案，携带 App-Auth 与 X-Request-ID', async () => {
    login();
    const calls = installFetchMock(() => Promise.resolve(acceptedEnvelopeResponse()));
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

    expect(calls).toHaveLength(1);
    const [{ url, init }] = calls;
    expect(url).toBe(`https://gateway.example.com${MESSAGE_SEND_PATH}`);
    expect(url.endsWith(MESSAGE_SEND_PATH)).toBe(true);
    const headers = new Headers(init.headers);
    expect(headers.get('App-Auth')).toBe('bearer test-access-token');
    expect(headers.get('X-Request-ID')).toBe('AG-20261123-0001');
    expect(timeoutArgs).toEqual([7000]);

    const body = JSON.parse(String(init.body));
    expect(body.messageTemplateId).toBe(SNOWFLAKE_TEMPLATE_ID);
    expect(body.source).toBe('system');
    expect(body.receivers).toEqual(['ding-user-001', 'ding-user-002']);
    expect(body.variables).toEqual({ [MESSAGE_SEND_VARIABLE_ROOT_NAME]: buildText() });
  });

  it('缺少 requestId：抛错且不发请求（无幂等键不投递）', async () => {
    login();
    const calls = installFetchMock(() => Promise.resolve(acceptedEnvelopeResponse()));
    await expect(sendAgentNotification(buildConfig(), buildText())).rejects.toThrow('requestId');
    await expect(sendAgentNotification(buildConfig(), buildText(), { requestId: '   ' })).rejects.toThrow('requestId');
    expect(calls).toHaveLength(0);
  });

  it('文案守卫：空文案与超长在发送前拒绝，请求不发出', async () => {
    login();
    const calls = installFetchMock(() => Promise.resolve(acceptedEnvelopeResponse()));
    await expect(sendAgentNotification(buildConfig(), '   ', { requestId: 'AG-1' })).rejects.toThrow('通知内容不能为空');
    await expect(
      sendAgentNotification(buildConfig(), 'x'.repeat(MAX_NOTIFICATION_TEXT_LENGTH + 1), { requestId: 'AG-2' })
    ).rejects.toThrow(`超出 ${MAX_NOTIFICATION_TEXT_LENGTH} 字上限`);
    expect(calls).toHaveLength(0);
  });

  it('平台授权缺失或已过期：返回 failed（未发送），不发起请求、不触发续期', async () => {
    const calls = installFetchMock(() => Promise.resolve(acceptedEnvelopeResponse()));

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

    installFetchMock(() =>
      Promise.resolve(
        new Response(JSON.stringify({ code: 1500033, success: false, msg: '缺少必填模板变量: content', data: null }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      )
    );
    const failed = await sendAgentNotification(buildConfig(), buildText(), { requestId: 'AG-3' });
    expect(failed.status).toBe('failed');
    expect(failed.detail).toContain('1500033');

    installFetchMock(() =>
      Promise.resolve(new Response(JSON.stringify({ msg: '网关故障' }), { status: 502, headers: { 'Content-Type': 'application/json' } }))
    );
    const unknown = await sendAgentNotification(buildConfig(), buildText(), { requestId: 'AG-4' });
    expect(unknown.status).toBe('unknown');
    expect(unknown.detail).toContain('结果未知');
  });
});
