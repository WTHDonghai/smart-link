import { describe, it, expect, vi, beforeEach } from 'vitest';
import { dispatchDutyTask } from '../../../src/crawler/duty/dutyTaskDispatcher';
import { DutyExecutionError, type ChannelDutyRunner } from '../../../src/crawler/duty/dutyContracts';
import { resolveDutyTenantId } from '../../../src/crawler/duty/platformTokenStore';
import type { ApiFailureContext } from '../../../src/types/agent';
import type { DutyClaimedTask } from '../../../src/types';
import type { IChannelOrderProtocol, UnifiedOrderProtocol } from '../../../src/types/template';

/**
 * 调度器失败阶段与副作用状态标注（设计 7.1 incident.phase / sideEffectState）：
 * 真实执行 dispatchDutyTask 编排逻辑，仅注入外部 I/O
 * （页面动作 Runner、协议清洗依赖的渠道协议实体、中台入单接口、备注模板拉取）。
 */

vi.mock('../../../src/services/protocols', () => ({
  cleanChannelOrder: vi.fn(() => buildChannelOrder()),
}));

vi.mock('../../../src/crawler/duty/remarkTemplateManager', () => ({
  remarkTemplateManager: { getTemplate: vi.fn(async () => null) },
}));

import { importToolkitOrder } from '../../../src/services/dutyRuntimeApi';

vi.mock('../../../src/services/dutyRuntimeApi', () => ({
  importToolkitOrder: vi.fn(),
}));

// 租户取自平台登录态：测试固定为 INTEG，不读真实 token 文件
vi.mock('../../../src/crawler/duty/platformTokenStore', () => ({
  resolveDutyTenantId: vi.fn(() => 'INTEG'),
}));

import { cleanChannelOrder } from '../../../src/services/protocols';

function buildUnifiedOrder(): UnifiedOrderProtocol {
  return {
    otaOrderId: 'ORD-1001',
    otaChannel: 'MOCK_OTA',
    unitId: 'UNIT-1',
    contact: { name: '张三', mobile: '13800000000' },
    booking: {
      roomTypeName: '豪华大床房',
      roomTypeId: 'R-1',
      rateCode: 'ADV',
      arrival: '2026-11-10',
      departure: '2026-11-11',
      nights: 1,
      quantity: 1,
      totalPrice: 300,
      paytype: 'PREPAY',
      pricing: [],
    },
    remark: '',
  };
}

function buildChannelOrder(): IChannelOrderProtocol {
  return {
    channelCode: 'MOCK_OTA',
    getTemplateVariables: () => ({}) as never,
    toUnifiedOrder: (renderedRemark: string) => ({ ...buildUnifiedOrder(), remark: renderedRemark }),
  };
}

function buildTask(overrides?: { msgType?: DutyClaimedTask['msgType']; data?: Record<string, unknown> }): DutyClaimedTask {
  return {
    id: 'task-dispatch-1',
    businessId: 'ORD-1001',
    businessType: 'OTA_MIGRATION',
    msgType: overrides?.msgType ?? 'OTA_IMPORT_ORDER',
    stationId: 'st-1',
    leaseToken: 'lease-1',
    data: Buffer.from(JSON.stringify(overrides?.data ?? { otaChannelCode: 'MOCK_OTA' })).toString('base64'),
  };
}

function buildRunner(overrides?: Partial<ChannelDutyRunner>): ChannelDutyRunner {
  return {
    channelCode: 'MOCK_OTA',
    isRunning: () => true,
    start: async () => {},
    stop: async () => {},
    inspectOrderDetail: vi.fn(async () => ({ otaOrderId: 'ORD-1001' })),
    confirmImport: vi.fn(async () => {}),
    confirmCancel: vi.fn(async () => {}),
    ...overrides,
  } as ChannelDutyRunner;
}

beforeEach(() => {
  vi.mocked(importToolkitOrder).mockReset();
});

describe('dispatchDutyTask 失败阶段与副作用状态标注（设计 7.1）', () => {
  it('页面查看详情失败：failedPhase=inspect-order-detail，副作用未开始', async () => {
    const runner = buildRunner({
      inspectOrderDetail: vi.fn(async () => {
        throw new Error('定位订单卡片超时');
      }),
    });

    const result = await dispatchDutyTask(buildTask(), runner);

    expect(result.status).toBe('FAILED');
    expect(result.errorCode).toBe('ORDER_DETAIL_FETCH_FAILED');
    expect(result.failedPhase).toBe('inspect-order-detail');
    expect(result.sideEffectState).toBe('not_started');
  });

  it('中台入单提交失败：failedPhase=submit-import，副作用状态如实取 unknown', async () => {
    vi.mocked(importToolkitOrder).mockRejectedValue(new Error('请求超时(30000ms)'));

    const result = await dispatchDutyTask(buildTask(), buildRunner());

    expect(result.status).toBe('FAILED');
    expect(result.errorCode).toBe('IMPORT_FAILED');
    // 请求是否已送达中台无法断言：必须按结果未知处理，不得伪装 not_started
    expect(result.failedPhase).toBe('submit-import');
    expect(result.sideEffectState).toBe('unknown');
  });

  it('页面确认回填失败：failedPhase=confirm-import，副作用状态如实取 unknown', async () => {
    const runner = buildRunner({
      confirmImport: vi.fn(async () => {
        throw new Error('确认按钮点击后页面无响应');
      }),
    });
    const task = buildTask({
      msgType: 'OTA_CONFIRM_IMPORT',
      data: { channelCode: 'MOCK_OTA', confirmNo: 'CFM-1' },
    });

    const result = await dispatchDutyTask(task, runner);

    expect(result.status).toBe('FAILED');
    expect(result.errorCode).toBe('CONFIRM_IMPORT_FAILED');
    expect(result.failedPhase).toBe('confirm-import');
    expect(result.sideEffectState).toBe('unknown');
  });

  it('载荷解析失败：failedPhase=payload-parse，副作用未开始', async () => {
    const task = buildTask({ data: { otaChannelCode: 'MOCK_OTA' } });
    const invalidTask = { ...task, businessId: '   ' };

    const result = await dispatchDutyTask(invalidTask, buildRunner());

    expect(result.status).toBe('FAILED');
    expect(result.errorCode).toBe('MISSING_ORDER_ID');
    expect(result.failedPhase).toBe('payload-parse');
    expect(result.sideEffectState).toBe('not_started');
  });

  it('成功任务不携带失败阶段字段', async () => {
    vi.mocked(importToolkitOrder).mockResolvedValue({
      success: true,
      pmsOrderId: 'PMS-1',
      confirmationNo: 'CFM-9',
      batchId: 'B-1',
    });

    const result = await dispatchDutyTask(buildTask(), buildRunner());

    expect(result.status).toBe('SUCCEEDED');
    expect(result.failedPhase).toBeUndefined();
    expect(result.sideEffectState).toBeUndefined();
  });
});

/**
 * 接口失败上下文透传（通知四要素：租户/接口/HTTP 状态码/响应实体）。
 * 上下文由采集器在接口调用处挂到 DutyExecutionError 上，调度器只负责原样带到任务失败结果，
 * 供异常诊断与通知使用——任何一处丢失都会让接口类告警退化为「不知道哪个接口、返回了什么」。
 */
describe('dispatchDutyTask 接口失败上下文透传', () => {
  const apiFailure: ApiFailureContext = {
    tenantId: 'INTEG',
    apiUrl: 'https://ebooking.example.com/api/v1/orders/ORD-1001',
    apiMethod: 'POST',
    httpStatus: 200,
    apiResponseExcerpt: '{"code":500,"msg":"系统异常"}',
  };

  function dutyError(errorCode: string, withContext = true): DutyExecutionError {
    return new DutyExecutionError('渠道接口调用失败', errorCode, false, {
      apiFailure: withContext ? apiFailure : undefined,
    });
  }

  it('采集订单失败：执行器抛出的接口上下文原样出现在失败结果中', async () => {
    const runner = buildRunner({
      collectUnhandledOrders: vi.fn(async () => {
        throw dutyError('LIST_BUSINESS_FAILED');
      }),
    });
    const task = buildTask({ msgType: 'OTA_COLLECT_ORDER' });

    const result = await dispatchDutyTask(task, runner);

    expect(result.status).toBe('FAILED');
    expect(result.errorCode).toBe('LIST_BUSINESS_FAILED');
    expect(result.failedPhase).toBe('collect-orders');
    expect(result.apiFailure).toEqual(apiFailure);
  });

  it('查看订单详情失败：接口上下文原样透传', async () => {
    const runner = buildRunner({
      inspectOrderDetail: vi.fn(async () => {
        throw dutyError('ORDER_DETAIL_HTTP_ERROR');
      }),
    });

    const result = await dispatchDutyTask(buildTask(), runner);

    expect(result.errorCode).toBe('ORDER_DETAIL_HTTP_ERROR');
    expect(result.failedPhase).toBe('inspect-order-detail');
    expect(result.apiFailure).toEqual(apiFailure);
  });

  it('普通 Error（非 DutyExecutionError）不携带接口上下文，即便碰巧带有同名字段', async () => {
    // 上下文只认 DutyExecutionError 上的类型化字段：防止任意错误对象把未经整理的内容送进告警
    const plain = new Error('页面点击超时') as Error & { apiFailure?: unknown };
    plain.apiFailure = { tenantId: '伪造', apiUrl: 'x' };
    const runner = buildRunner({ inspectOrderDetail: vi.fn(async () => { throw plain; }) });

    const result = await dispatchDutyTask(buildTask(), runner);

    expect(result.status).toBe('FAILED');
    expect(result.apiFailure).toBeUndefined();
  });

  it('风控命中：错误码归一为 RISK_VERIFICATION_REQUIRED，接口上下文不丢失', async () => {
    const runner = buildRunner({
      inspectOrderDetail: vi.fn(async () => {
        throw new DutyExecutionError('抖音接口响应特征命中安全验证或操作频繁', 'RISK_VERIFICATION_REQUIRED', false, {
          apiFailure,
        });
      }),
    });

    const result = await dispatchDutyTask(buildTask(), runner);

    expect(result.errorCode).toBe('RISK_VERIFICATION_REQUIRED');
    expect(result.retryable).toBe(false);
    expect(result.apiFailure).toEqual(apiFailure);
  });

  it('报文解析失败：接口已返回 200，响应实体取自手中的原始报文', async () => {
    // 接口调用成功（inspect 正常返回），但报文结构不符合协议——此前这类失败不带任何接口上下文
    vi.mocked(cleanChannelOrder).mockImplementationOnce(() => {
      throw new Error('缺少必填字段 book_detail_info');
    });
    const rawDetail = { order_base_info: { order_id: 'ORD-1001' }, status_code: 0 };

    const result = await dispatchDutyTask(buildTask(), buildRunner({
      inspectOrderDetail: vi.fn(async () => rawDetail),
    }));

    expect(result.errorCode).toBe('ORDER_DETAIL_PARSE_FAILED');
    expect(result.failedPhase).toBe('parse-order-detail');
    expect(result.apiFailure).toMatchObject({
      tenantId: 'INTEG',
      apiMethod: 'POST',
      httpStatus: 200,
      apiResponseExcerpt: JSON.stringify(rawDetail),
    });
  });

  it('业务字段校验类失败不是接口失败：不携带接口上下文', async () => {
    // 字段齐全性与掩码拦截是本地校验结论，没有「失败的接口」，不得伪造四要素
    vi.mocked(cleanChannelOrder).mockImplementationOnce(() => ({
      ...buildChannelOrder(),
      toUnifiedOrder: () => ({ ...buildUnifiedOrder(), contact: { name: '张**', mobile: '138****0000' } }),
    }) as unknown as IChannelOrderProtocol);

    const result = await dispatchDutyTask(buildTask(), buildRunner());

    expect(result.errorCode).toBe('GUEST_INFO_MASKED');
    expect(result.apiFailure).toBeUndefined();
    // 错误信息只陈述现象与处置，不指向可能并不存在的日志事件
    expect(result.errorMessage).not.toContain('DECRYPT_API_FALLBACK');
    expect(result.errorMessage).not.toContain('SENSITIVE_API_FALLBACK');
  });
});
