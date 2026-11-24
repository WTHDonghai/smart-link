import { describe, it, expect, vi } from 'vitest';
import {
  interpretMessageSendError,
  sendMessage,
  MESSAGE_SEND_PATH,
  MESSAGE_SEND_VARIABLE_ROOT_NAME,
  type MessageSendClientDeps,
  type MessageSendRequest,
} from '../../src/services/messageSendApi';

/**
 * apollo-push 手工发送客户端。
 * 依赖全部注入（fetch / token / 网关地址），仅 Mock 外部网络 I/O；
 * 信封解包、错误码映射、HTTP 状态归类、雪花 ID 透传全部为真实逻辑。
 */

/** 服务端模板主键为雪花 ID，超出 JS 安全整数范围，作为全链路不失真的回归样本 */
const SNOWFLAKE_TEMPLATE_ID = '1648173576341270529';

function buildRequest(overrides?: Partial<MessageSendRequest>): MessageSendRequest {
  return {
    messageTemplateId: SNOWFLAKE_TEMPLATE_ID,
    source: 'system',
    receivers: ['ding-user-001'],
    variables: { [MESSAGE_SEND_VARIABLE_ROOT_NAME]: '【SmartLink 值守提醒】测试通知' },
    ...overrides,
  };
}

interface FetchCall {
  url: string;
  init: RequestInit;
}

interface FetchHarness {
  fetchImpl: typeof fetch;
  calls: FetchCall[];
}

/** 安装可观测的 fetch 替身：记录每次调用的 URL 与 init，交由 respond 决定响应 */
function installFetch(respond: (call: FetchCall) => Response | Promise<Response>): FetchHarness {
  const calls: FetchCall[] = [];
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(url), init: init ?? {} };
    calls.push(call);
    return respond(call);
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, calls };
}

/** 固定返回指定 JSON 响应的 fetch 替身（最常用形态） */
function stubJson(payload: unknown, status = 200): FetchHarness {
  return installFetch(() => json(payload, status));
}

function accepted(): FetchHarness {
  return stubJson({ code: 200, success: true, msg: 'success', data: true });
}

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    headers: { 'Content-Type': 'application/json' },
  });
}

function envelope(data: unknown, code: number | string = 200, success = true, msg = 'success'): string {
  return JSON.stringify({ code, success, msg, data });
}

function deps(harness: FetchHarness, overrides?: Partial<MessageSendClientDeps>): MessageSendClientDeps {
  return {
    baseUrl: 'https://gateway.example.com',
    accessToken: 'test-access-token',
    timeoutMs: 5000,
    fetchImpl: harness.fetchImpl,
    ...overrides,
  };
}

describe('interpretMessageSendError 错误码映射', () => {
  it('已知错误码附带处理指引并保留服务端 msg', () => {
    expect(interpretMessageSendError(1500033, '缺少必填模板变量: code,memberName')).toContain('1500033');
    expect(interpretMessageSendError(1500033, '缺少必填模板变量: code,memberName')).toContain(
      '缺少必填模板变量'
    );
    expect(interpretMessageSendError('1500030', '模板未激活')).toContain('先激活');
    expect(interpretMessageSendError('1500034', 'MQTT')).toContain('不支持手工发送');
  });

  it('未知错误码原样透传 msg', () => {
    expect(interpretMessageSendError(9999999, '神秘故障')).toBe('推送服务拒绝（9999999）: 神秘故障');
  });

  it('msg 为空时不输出空白', () => {
    expect(interpretMessageSendError(1500021, '')).toContain('未知原因');
  });
});

describe('sendMessage 请求构造', () => {
  it('data === true 时返回 accepted；携带 App-Auth 与 X-Request-ID；请求体不含单位字段', async () => {
    const harness = accepted();
    const result = await sendMessage(buildRequest(), 'AG-20261123-0001', deps(harness));

    expect(result.status).toBe('accepted');
    expect(result.detail).toContain('AG-20261123-0001');

    expect(harness.calls).toHaveLength(1);
    const [{ url, init }] = harness.calls;
    expect(url).toBe(`https://gateway.example.com${MESSAGE_SEND_PATH}`);
    const headers = new Headers(init.headers);
    expect(headers.get('App-Auth')).toBe('bearer test-access-token');
    expect(headers.get('X-Request-ID')).toBe('AG-20261123-0001');
    expect(headers.get('Content-Type')).toBe('application/json');

    const rawBody = String(init.body);
    // 雪花 ID 必须原样出现在序列化文本中（JSON.parse 后仍是 string，未被转成失真的 Number）
    expect(rawBody).toContain(`"messageTemplateId":"${SNOWFLAKE_TEMPLATE_ID}"`);
    expect(rawBody).not.toContain(String(Number(SNOWFLAKE_TEMPLATE_ID)));
    const body = JSON.parse(rawBody);
    expect(typeof body.messageTemplateId).toBe('string');
    expect(body.source).toBe('system');
    expect(body.receivers).toEqual(['ding-user-001']);
    expect(body.variables[MESSAGE_SEND_VARIABLE_ROOT_NAME]).toContain('值守提醒');
    expect(Object.keys(body).sort()).toEqual(['messageTemplateId', 'receivers', 'source', 'variables']);
  });

  it('未配置 timeoutMs 时不设置 abort 信号（由调用方决定超时策略）', async () => {
    const harness = accepted();
    await sendMessage(buildRequest(), 'req-no-timeout', {
      baseUrl: 'https://gateway.example.com',
      accessToken: 't',
      fetchImpl: harness.fetchImpl,
    });
    expect(harness.calls[0].init.signal).toBeUndefined();
  });

  it('网关地址末尾斜杠不会产生双斜杠路径', async () => {
    const harness = accepted();
    await sendMessage(buildRequest(), 'req-slash', deps(harness, { baseUrl: 'https://gateway.example.com/' }));
    expect(harness.calls[0].url).toBe(`https://gateway.example.com${MESSAGE_SEND_PATH}`);
  });
});

describe('sendMessage 本地校验（请求不发出）', () => {
  it.each([
    ['空模板 ID', { messageTemplateId: '' }],
    ['非数字模板 ID', { messageTemplateId: '12a' }],
    ['number 形态模板 ID', { messageTemplateId: 123 as unknown as string }],
    ['number 形态雪花 ID', { messageTemplateId: Number(SNOWFLAKE_TEMPLATE_ID) as unknown as string }],
  ])('%s 时抛错', async (_label, overrides) => {
    const harness = accepted();
    await expect(sendMessage(buildRequest(overrides), 'req-x', deps(harness))).rejects.toThrow();
    expect(harness.calls).toHaveLength(0);
  });

  it('number 形态模板 ID 的报错明确指引以字符串传入雪花 ID', async () => {
    const harness = accepted();
    await expect(
      sendMessage(
        buildRequest({ messageTemplateId: Number(SNOWFLAKE_TEMPLATE_ID) as unknown as string }),
        'req-msg',
        deps(harness)
      )
    ).rejects.toThrow('请以字符串形式传入雪花 ID');
    expect(harness.calls).toHaveLength(0);
  });

  it('receivers 含空白元素、source 非法时抛错且不发请求', async () => {
    const harness = accepted();
    await expect(sendMessage(buildRequest({ receivers: [' ', ''] }), 'r', deps(harness))).rejects.toThrow('空白');
    await expect(
      sendMessage(buildRequest({ source: 'invalid' as never }), 'r', deps(harness))
    ).rejects.toThrow('source');
    expect(harness.calls).toHaveLength(0);
  });

  it('receivers 空数组按缺省语义放行（服务端回落模板配置的接收人，2026-11-24 实测）', async () => {
    const harness = stubJson({ code: 200, success: true, msg: 'success', data: true });
    const result = await sendMessage(buildRequest({ receivers: [] }), 'r-empty-receivers', deps(harness));
    expect(result.status).toBe('accepted');
    expect(harness.calls).toHaveLength(1);
    const body = JSON.parse(String(harness.calls[0].init.body)) as { receivers: string[] };
    expect(body.receivers).toEqual([]);
  });

  it('requestId 为空白时抛错，不发请求', async () => {
    const harness = accepted();
    await expect(sendMessage(buildRequest(), '   ', deps(harness))).rejects.toThrow('requestId');
    expect(harness.calls).toHaveLength(0);
  });
});

describe('sendMessage 成功码判定', () => {
  it.each([
    ['200', 200],
    ['0', 0],
    ['0000', '0000'],
  ])('成功码 %s 视为受理（同网关其它服务存在 0 / 0000 形态）', async (_label, code) => {
    const harness = stubJson({ code, success: true, msg: 'success', data: true });
    const result = await sendMessage(buildRequest(), `req-code-${code}`, deps(harness));
    expect(result.status).toBe('accepted');
  });

  it.each([
    ['success 显式为 false', { code: 200, success: false, msg: '受理失败', data: true }],
    ['code 为非成功业务码', { code: 500, success: true, msg: '内部错误', data: null }],
    ['缺少 success 字段', { code: 200, data: true }],
  ])('%s 时不得判为受理', async (_label, payload) => {
    const harness = stubJson(payload);
    const result = await sendMessage(buildRequest(), 'req-bad-envelope', deps(harness));
    expect(result.status).toBe('failed');
  });

  it('业务拒绝（1500033 缺变量）时返回 failed 且详情含缺失变量', async () => {
    const harness = stubJson({ code: 1500033, success: false, msg: '缺少必填模板变量: content', data: null });
    const result = await sendMessage(buildRequest({ variables: {} }), 'req-001', deps(harness));
    expect(result.status).toBe('failed');
    expect(result.detail).toContain('content');
    expect(result.detail).toContain('1500033');
  });

  it('data 非 true 时返回 failed（契约异常）', async () => {
    const harness = stubJson({ code: 200, success: true, msg: 'success', data: 'unexpected' });
    const result = await sendMessage(buildRequest(), 'req-005', deps(harness));
    expect(result.status).toBe('failed');
    expect(result.detail).toContain('unexpected');
  });

  it('2xx 但响应不是 JSON 对象时返回 failed', async () => {
    const harness = installFetch(
      () => new Response('<html>gateway error page</html>', { status: 200, headers: { 'Content-Type': 'text/html' } })
    );
    const result = await sendMessage(buildRequest(), 'req-006', deps(harness));
    expect(result.status).toBe('failed');
    expect(result.detail).toContain('R 信封');
  });

  it('2xx 但响应正文读取失败时返回 unknown，且详情保留读取失败原因', async () => {
    const harness = installFetch(() => {
      return {
        status: 200,
        text: () => Promise.reject(new Error('body stream aborted')),
      } as unknown as Response;
    });
    const result = await sendMessage(buildRequest(), 'req-read-fail', deps(harness));
    expect(result.status).toBe('unknown');
    expect(result.detail).toContain('正文读取失败');
    expect(result.detail).toContain('body stream aborted');
  });
});

describe('sendMessage HTTP 状态与传输异常归类', () => {
  it('HTTP 5xx（网关/服务端故障，请求可能未到达）返回 unknown 而非 failed', async () => {
    const harness = stubJson({ msg: '网关故障' }, 502);
    const result = await sendMessage(buildRequest(), 'req-002', deps(harness));
    expect(result.status).toBe('unknown');
    expect(result.detail).toContain('502');
    expect(result.detail).toContain('结果未知');
    expect(result.detail).toContain('网关故障');
  });

  it('HTTP 4xx（请求已到达，服务端明确拒绝）返回 failed 且详情含服务端说明', async () => {
    const harness = stubJson({ msg: '无该接口访问权限' }, 403);
    const result = await sendMessage(buildRequest(), 'req-007', deps(harness));
    expect(result.status).toBe('failed');
    expect(result.detail).toContain('403');
    expect(result.detail).toContain('无该接口访问权限');
  });

  it('HTTP 401 返回 failed（不自动续期、不重试——主进程不持有 refresh 语义）', async () => {
    const harness = stubJson({ msg: '未授权' }, 401);
    const result = await sendMessage(buildRequest(), 'req-401', deps(harness));
    expect(result.status).toBe('failed');
    // 关键：只发一次请求，不得像 requestPlatformApi 那样触发 401 → 刷新 → 重试
    expect(harness.calls).toHaveLength(1);
  });

  it('传输层异常（超时/断连）返回 unknown，且详情不回显请求体', async () => {
    const harness = installFetch(() => Promise.reject(new DOMException('The operation was aborted', 'AbortError')));
    const result = await sendMessage(buildRequest(), 'req-003', deps(harness));
    expect(result.status).toBe('unknown');
    expect(result.detail).toContain('结果未知');
    expect(result.detail).not.toContain('ding-user-001');
    expect(result.detail).not.toContain('值守提醒');
  });
});
