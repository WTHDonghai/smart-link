import { describe, it, expect, vi, beforeEach, type MockInstance } from 'vitest';
import {
  buildApiFailureContext,
  describeResponseBody,
  logSensitiveApiFallback,
  readApiResponseMeta,
  stripUrlQuery,
  API_FAILURE_EXCERPT_MAX_LENGTH,
  type ApiResponseLike,
} from '../../../src/crawler/duty/apiFailureContext';
import { logger } from '../../../src/services/logger';
import { resolveDutyTenantId } from '../../../src/crawler/duty/platformTokenStore';

/**
 * 接口失败上下文（通知四要素：租户/接口/HTTP 状态码/响应实体）。
 *
 * 口径（2026-11-25 决策）：
 * - 手机号、姓名等订单信息明文保留，便于用户直接核对——不脱敏；
 * - 但只保留截断摘录，不输出完整报文/异常栈；
 * - 上下文是在「接口已经失败」之后构造的，它自己绝不能再成为新的失败源。
 */

vi.mock('../../../src/crawler/duty/platformTokenStore', () => ({
  resolveDutyTenantId: vi.fn(() => 'INTEG'),
}));

const BASE = {
  apiUrl: 'https://ebooking.example.com/api/v1/orders/123',
  apiMethod: 'post',
  httpStatus: 200,
  body: '{"code":0}',
};

describe('stripUrlQuery', () => {
  it('去掉 query 与 fragment，保留协议/主机/路径', () => {
    expect(stripUrlQuery('https://a.com/p/q?x=1&y=2#frag')).toBe('https://a.com/p/q');
  });

  it('无 query 时原样返回；空串返回空串', () => {
    expect(stripUrlQuery('https://a.com/p')).toBe('https://a.com/p');
    expect(stripUrlQuery('')).toBe('');
    expect(stripUrlQuery('   ')).toBe('');
  });

  it('无法解析为 URL 的文本按第一个 ? 或 # 截断，不抛错', () => {
    expect(stripUrlQuery('（预期接口，未观测到响应）/life/get_secret_num?x=1')).toBe(
      '（预期接口，未观测到响应）/life/get_secret_num'
    );
  });
});

describe('describeResponseBody', () => {
  it('null 表示读取失败，与成功读到空响应体严格区分', () => {
    expect(describeResponseBody(null)).toBe('（响应体读取失败）');
    expect(describeResponseBody('')).toBe('（响应体为空）');
    expect(describeResponseBody('   \n  ')).toBe('（响应体为空）');
  });

  it('手机号与姓名明文保留，不做脱敏', () => {
    const body = '{"name":"张三","phone":"13800138000"}';
    expect(describeResponseBody(body)).toBe(body);
  });

  it('压平换行与缩进，超长截断并带省略标记', () => {
    const html = '<html>\n  <body>\n\t<h1>502 Bad Gateway</h1>\n  </body>\n</html>';
    expect(describeResponseBody(html)).toBe('<html> <body> <h1>502 Bad Gateway</h1> </body> </html>');

    const long = 'x'.repeat(API_FAILURE_EXCERPT_MAX_LENGTH + 500);
    const result = describeResponseBody(long);
    expect(result.length).toBe(API_FAILURE_EXCERPT_MAX_LENGTH + 1);
    expect(result.endsWith('…')).toBe(true);
  });
});

describe('buildApiFailureContext', () => {
  it('四要素齐全：URL 去 query、方法大写、状态码与实体明文', () => {
    const context = buildApiFailureContext({ ...BASE, tenantId: 'INTEG' });
    expect(context).toEqual({
      tenantId: 'INTEG',
      apiUrl: 'https://ebooking.example.com/api/v1/orders/123',
      apiMethod: 'POST',
      httpStatus: 200,
      apiResponseExcerpt: '{"code":0}',
    });
  });

  it('未拿到 HTTP 响应：状态码为 null，实体说明读取失败', () => {
    const context = buildApiFailureContext({ apiUrl: BASE.apiUrl, httpStatus: null, body: null });
    expect(context.httpStatus).toBeNull();
    expect(context.apiResponseExcerpt).toBe('（响应体读取失败）');
  });

  it('租户/方法/地址缺失时如实标注，不猜测、不抛错', () => {
    const context = buildApiFailureContext({ apiUrl: '', httpStatus: null, body: null, tenantId: '' });
    expect(context.tenantId).toBe('unknown');
    expect(context.apiMethod).toBe('UNKNOWN');
    expect(context.apiUrl).toBe('（未观测到接口地址）');
  });

  it('异常长的接口地址被截断，不会撑爆通知', () => {
    const longUrl = `https://a.com/${'p/'.repeat(400)}`;
    const context = buildApiFailureContext({ apiUrl: longUrl, httpStatus: 200, body: '' });
    expect(context.apiUrl.length).toBeLessThanOrEqual(301);
    expect(context.apiUrl.endsWith('…')).toBe(true);
  });
});

describe('readApiResponseMeta', () => {
  it('正常读出接口/方法/状态码', () => {
    const res = { url: () => 'https://a.com/x', status: () => 502, request: () => ({ method: () => 'GET' }) };
    expect(readApiResponseMeta(res)).toEqual({ apiUrl: 'https://a.com/x', httpStatus: 502, apiMethod: 'GET' });
  });

  it('响应对象缺方法或方法抛错：对应项为 undefined，绝不抛出', () => {
    // 模拟只实现了 text() 的残缺响应替身（运行时确实可能出现这种对象）
    expect(readApiResponseMeta({ text: () => Promise.resolve('') } as unknown as ApiResponseLike)).toEqual({});
    expect(readApiResponseMeta({ status: () => { throw new Error('disposed'); } })).toEqual({});
    // 无响应对象时返回空元信息（而非 undefined），调用方可直接解构
    expect(readApiResponseMeta(null)).toEqual({});
    expect(readApiResponseMeta(undefined)).toEqual({});
  });

  it('request() 返回缺 method 的对象时不抛错', () => {
    expect(readApiResponseMeta({ status: () => 200, request: () => ({}) })).toEqual({ httpStatus: 200 });
  });
});

describe('logSensitiveApiFallback', () => {
  // 全局 setup 每个用例后会 restoreAllMocks，spy 必须逐用例重新安装
  let trackSpy: MockInstance<typeof logger.track>;

  beforeEach(() => {
    trackSpy = vi.spyOn(logger, 'track');
  });

  it('解密接口降级：ERROR 级记录，带租户与真实观测到的接口四要素，明文响应体', () => {
    const body = '{"data":[{"name":"李四","mobile":"13900139000"}]}';
    logSensitiveApiFallback({
      channelId: 'MEITUAN',
      reason: 'invalid_json',
      message: '敏感信息接口响应非合法 JSON',
      orderNo: 'ORD-1',
      apiUrl: 'https://ebooking.example.com/api/sensitiveData?token=secret',
      apiMethod: 'GET',
      httpStatus: 200,
      body,
    });

    expect(trackSpy).toHaveBeenCalledWith(
      'SENSITIVE_API_FALLBACK',
      expect.objectContaining({
        level: 'ERROR',
        module: 'DUTY_TASK',
        channelId: 'MEITUAN',
        orderNo: 'ORD-1',
        httpStatus: 200,
        apiMethod: 'GET',
        // query 被去掉（会话参数无诊断价值），响应体明文
        apiUrl: 'https://ebooking.example.com/api/sensitiveData',
        apiResponse: body,
        meta: expect.objectContaining({ reason: 'invalid_json', tenantId: 'INTEG' }),
      })
    );
  });

  it('未观测到响应：状态码缺省、实体说明读取失败，不伪造观测结果', () => {
    logSensitiveApiFallback({
      channelId: 'DOUYIN',
      reason: 'wait_timeout_no_response',
      message: '解密接口等待超时',
      orderNo: 'ORD-2',
      apiUrl: '（预期接口，未观测到响应）/life/get_secret_num',
    });

    const entry = trackSpy.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(entry.httpStatus).toBeUndefined();
    expect(entry.apiResponse).toBe('（响应体读取失败）');
    expect(entry.apiUrl).toBe('（预期接口，未观测到响应）/life/get_secret_num');
  });

  it('租户取自平台登录态解析器', () => {
    vi.mocked(resolveDutyTenantId).mockReturnValueOnce('TENANT-X');
    logSensitiveApiFallback({ channelId: 'DOUYIN', reason: 'r', message: 'm', orderNo: 'ORD-3' });
    const entry = trackSpy.mock.calls[0]?.[1] as { meta: { tenantId: string } };
    expect(entry.meta.tenantId).toBe('TENANT-X');
  });
});
