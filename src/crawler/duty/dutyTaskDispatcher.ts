import type { DutyClaimedTask, SystemLogEntry } from '../../types';
import { DutyExecutionError } from './dutyContracts';
import type {
  ChannelDutyRunner,
  DutyTaskExecutionResult,
} from './dutyContracts';
import type {
  IChannelOrderProtocol,
} from '../../types/template';
import { parseDutyTaskContext, isRiskControlError, RISK_CONTROL_PATTERN, type ParsedDutyTaskContext } from './dutyTaskContext';
import type { DouyinExceptionRiskEvidence } from '@/src/types/douyinRisk';
import { douyinRiskSnippet, serializeDouyinOriginalError } from '@/src/utils/douyinRiskDiagnostics';
import { createTaskLogger } from './dutyTaskLogger';
import { importToolkitOrder } from '../../services/dutyRuntimeApi';
import { cleanChannelOrder } from '../../services/protocols';
import {
  renderRemarkFromVariables,
  buildImportPayloadFromUnifiedOrder,
} from '../../utils/template/orderPayloadTransformer';
import { logger } from '../../services/logger';
import { remarkTemplateManager } from './remarkTemplateManager';
import { buildApiFailureContext } from './apiFailureContext';
import { resolveDutyTenantId } from './platformTokenStore';
import type { ApiFailureContext } from '@/src/types/agent';
import { DOUYIN_BOOK_ORDER_DETAIL_PATH } from './channels/douyin/douyinOrderParsers';

/**
 * 各渠道订单详情接口的路径（与采集器的响应匹配规则保持一致）。
 * 报文解析失败时 inspect 阶段已成功返回、没有错误对象可取，按此给出「失败接口」。
 */
const DETAIL_API_PATH: Readonly<Record<string, string>> = {
  DOUYIN: DOUYIN_BOOK_ORDER_DETAIL_PATH,
  MEITUAN: '/api/v1/ebooking/orders/{订单号}',
};

/**
 * 从执行器抛出的错误上取接口失败上下文。
 * 仅 DutyExecutionError 会携带（采集器在接口调用处挂载），其余错误一律视为无接口上下文。
 */
function extractApiFailure(err: unknown): ApiFailureContext | undefined {
  return err instanceof DutyExecutionError ? err.apiFailure : undefined;
}

/**
 * 顶层任务生命周期通用编排调度器 (Top-Level Duty Task Dispatcher)
 * 对所有 OTA 渠道（美团、携程、抖音等）提供统一通用的任务编排流转：
 * 1. OTA_COLLECT_ORDER: 路由至渠道页面操作收集待处理订单 -> 返回概要供中台创建下游任务；
 * 2. OTA_IMPORT_ORDER: 解析任务入参 -> 路由至渠道执行页面查看详情并抓取字段 -> Fail-Fast 严格校验 -> 统一调用中台 importToolkitOrder -> 调度关闭详情；
 * 3. OTA_CONFIRM_IMPORT: 解析确认号 -> 路由至渠道执行页面回填；
 * 4. OTA_CONFIRM_CANCEL / OTA_CANCEL_ORDER: 解析单号 -> 路由至渠道执行取消确认；
 */

export interface DutyTaskDispatcherOptions {
  confirmImportEnabled?: boolean;
}

export async function dispatchDutyTask(
  task: DutyClaimedTask,
  runner: ChannelDutyRunner,
  onLog?: (entry: Omit<SystemLogEntry, 'id' | 'timestamp' | 'createdAt'>) => void,
  options?: DutyTaskDispatcherOptions
): Promise<DutyTaskExecutionResult> {
  if (!runner.isRunning()) {
    return {
      status: 'FAILED',
      errorCode: 'RUNNER_NOT_RUNNING',
      errorMessage: `渠道「${runner.channelCode}」值守执行器未运行，无法处理任务`,
      failedPhase: 'pre-dispatch',
      sideEffectState: 'not_started',
    };
  }

  const recordLog = (entry: Omit<SystemLogEntry, 'id' | 'timestamp' | 'createdAt'>) => {
    if (onLog) {
      onLog(entry);
    } else {
      logger.track(entry.event || 'DUTY_LOG', {
        level: entry.level,
        module: entry.module || 'DUTY_TASK',
        message: entry.message,
        details: entry.details,
        channelId: entry.channelId,
        orderNo: entry.orderNo,
        durationMs: entry.durationMs,
        meta: entry.meta,
        taskId: entry.taskId,
        msgType: entry.msgType,
        taskActionStage: entry.taskActionStage,
        taskStatus: entry.taskStatus,
        taskResult: entry.taskResult,
        apiUrl: entry.apiUrl,
        apiMethod: entry.apiMethod,
        apiParams: entry.apiParams,
        apiResponse: entry.apiResponse,
        httpStatus: entry.httpStatus,
      });
    }
  };

  let context: ParsedDutyTaskContext;
  try {
    context = parseDutyTaskContext(task);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    return {
      status: 'FAILED',
      errorCode: 'TASK_PAYLOAD_INVALID',
      errorMessage: `任务载荷解析失败: ${errMsg}`,
      failedPhase: 'payload-parse',
      sideEffectState: 'not_started',
    };
  }

  const taskLogger = createTaskLogger(
    task,
    { channelCode: context.channelCode || runner.channelCode, orderId: context.orderId },
    recordLog
  );

  // 原始异常与人性化提示分开存储；守卫已有来源证据时不再二次归类。
  const riskErrorMessage = (err: unknown, message: string, isRisk: boolean): string => {
    if (runner.channelCode !== 'DOUYIN') return message;
    const originalError = serializeDouyinOriginalError(err);
    taskLogger.log({
      level: 'ERROR', event: 'DOUYIN_TASK_EXECUTION_ERROR',
      message: '抖音任务执行失败，原始异常已记录',
      details: JSON.stringify(originalError), meta: { originalError },
    });
    if (!isRisk) return message;
    const candidate = typeof err === 'object' && err !== null ? err as Record<string, unknown> : { message };
    if (candidate.riskEvidence) return message;
    const field = ['message', 'name', 'errorMessage', 'errorCode', 'code', 'details']
      .find((key) => typeof candidate[key] === 'string' && RISK_CONTROL_PATTERN.test(candidate[key]));
    if (!field) return message;
    const text = String(candidate[field]);
    const match = RISK_CONTROL_PATTERN.exec(text)!;
    const riskEvidence: DouyinExceptionRiskEvidence = {
      origin: 'exception',
      match: { source: 'exception-text', fieldPath: field, matched: match[0], snippet: douyinRiskSnippet(text, match.index) },
    };
    taskLogger.log({
      level: 'ERROR', event: 'DOUYIN_RISK_CONTROL_MATCHED',
      message: '抖音异常文本命中风控关键词，未确认页面或接口来源',
      details: JSON.stringify(riskEvidence), meta: { riskEvidence, originalError },
    });
    return `${message}；异常文本归类，未确认页面或接口来源；命中信息：${JSON.stringify(riskEvidence)}`;
  };

  switch (task.msgType) {
    case 'OTA_COLLECT_ORDER': {
      try {
        const unhandledOrders = await runner.collectUnhandledOrders(
          context.orderStatus,
          (entry) => taskLogger.log(entry),
          context.channelCode || runner.channelCode
        );
        return {
          status: 'SUCCEEDED',
          result: {
            otaChannelCode: context.channelCode || runner.channelCode,
            recordCount: unhandledOrders.length,
            orders: unhandledOrders,
          },
        };
      } catch (err) {
        const isRisk = isRiskControlError(err);
        const errMsg = riskErrorMessage(err, err instanceof Error ? err.message : String(err), isRisk);
        const customCode = (err as { errorCode?: string })?.errorCode;
        const customRetryable = (err as { retryable?: boolean })?.retryable;
        const apiFailure = extractApiFailure(err);
        return {
          status: 'FAILED',
          errorCode: isRisk ? 'RISK_VERIFICATION_REQUIRED' : (customCode || 'COLLECT_FAILED'),
          errorMessage: errMsg,
          retryable: typeof customRetryable === 'boolean' ? customRetryable : (isRisk ? false : undefined),
          failedPhase: 'collect-orders',
          sideEffectState: 'not_started',
          apiFailure,
        };
      }
    }

    case 'OTA_IMPORT_ORDER': {
      const orderId = context.orderId || '';
      if (!orderId) {
        return {
          status: 'FAILED',
          errorCode: 'MISSING_ORDER_ID',
          errorMessage: '任务载荷中缺少订单编号 orderId / businessId',
          failedPhase: 'payload-parse',
          sideEffectState: 'not_started',
        };
      }

      // 1. 路由至对应渠道专属页面操作：点击打开详情卡片并抓取原始数据（已回写明文敏感数据）
      let rawDetail: Record<string, unknown>;
      try {
        rawDetail = await runner.inspectOrderDetail(orderId);
      } catch (inspectErr) {
        const isRisk = isRiskControlError(inspectErr);
        const errMsg = riskErrorMessage(inspectErr, inspectErr instanceof Error ? inspectErr.message : String(inspectErr), isRisk);
        const customCode = (inspectErr as { errorCode?: string })?.errorCode;
        const customRetryable = (inspectErr as { retryable?: boolean })?.retryable;
        const apiFailure = extractApiFailure(inspectErr);
        return {
          status: 'FAILED',
          errorCode: isRisk ? 'RISK_VERIFICATION_REQUIRED' : (customCode || 'ORDER_DETAIL_FETCH_FAILED'),
          errorMessage: errMsg,
          retryable: typeof customRetryable === 'boolean' ? customRetryable : (isRisk ? false : undefined),
          failedPhase: 'inspect-order-detail',
          sideEffectState: 'not_started',
          apiFailure,
        };
      }

      // 2. 渠道协议清洗：得到强类型 IChannelOrderProtocol 实体（以任务渠道身份透传，确保商旅单 otaChannel 正确标记）
      const taskChannel = context.channelCode || runner.channelCode;
      let channelOrder: IChannelOrderProtocol;
      try {
        channelOrder = cleanChannelOrder(taskChannel, rawDetail, null, orderId);
      } catch (cleanErr) {
        const errMsg = cleanErr instanceof Error ? cleanErr.message : String(cleanErr);
        return {
          status: 'FAILED',
          errorCode: 'ORDER_DETAIL_PARSE_FAILED',
          errorMessage: `渠道「${taskChannel}」提取的订单「${orderId}」详情原始报文解析失败: ${errMsg}`,
          retryable: false,
          failedPhase: 'parse-order-detail',
          sideEffectState: 'not_started',
          // 报文已成功拿到却解析失败，多半是接口结构变了——响应实体就是手里的 rawDetail，直接作为诊断依据
          apiFailure: buildApiFailureContext({
            apiUrl: DETAIL_API_PATH[taskChannel] ?? `（${taskChannel} 订单详情接口）`,
            apiMethod: 'POST',
            httpStatus: 200,
            body: JSON.stringify(rawDetail),
            tenantId: resolveDutyTenantId(),
          }),
        };
      }

      // 3. 拉取远端模版 (带 10 分钟内存级 TTL 缓存) -> 基于渠道协议变量字典渲染 Remark
      let template: string | null = null;
      try {
        template = await remarkTemplateManager.getTemplate(channelOrder.channelCode);
      } catch (err) {
        logger.warn(
          `渠道「${channelOrder.channelCode}」获取备注模板失败，将回退至渠道原始备注: ${err instanceof Error ? err.message : String(err)}`
        );
      }
      const rawRemark = String(
        rawDetail.remark ||
          (rawDetail.raw as Record<string, unknown> | undefined)?.remark ||
          (rawDetail.data as Record<string, unknown> | undefined)?.remark ||
          (rawDetail.data as Record<string, unknown> | undefined)?.memo ||
          ''
      );
      const remark = renderRemarkFromVariables(channelOrder.getTemplateVariables(), template, rawRemark);

      // 4. 转换为统一入单协议 UnifiedOrderProtocol
      const unifiedOrder = channelOrder.toUnifiedOrder(remark);

      // 5. 顶层 Fail-Fast 严格校验：确保关键字段非空，绝不兜底假数据
      if (
        !unifiedOrder.contact.name ||
        !unifiedOrder.booking.roomTypeName ||
        !unifiedOrder.booking.arrival ||
        !unifiedOrder.booking.departure
      ) {
        return {
          status: 'FAILED',
          errorCode: 'ORDER_DETAIL_INVALID',
          errorMessage: `渠道「${taskChannel}」提取的订单「${orderId}」详情字段不完整，缺少必须的业务字段 (入住人/房型/日期)`,
          retryable: false,
          failedPhase: 'validate-order-fields',
          sideEffectState: 'not_started',
        };
      }

      // 5.1 脱敏残留拦截：姓名/电话仍含未解密掩码时显式阻断自动入单，杜绝掩码数据污染 PMS
      const maskedName = unifiedOrder.contact.name.includes('*');
      const maskedMobile = unifiedOrder.contact.mobile
        ? unifiedOrder.contact.mobile.includes('*')
        : false;
      if (maskedName || maskedMobile) {
        return {
          status: 'FAILED',
          errorCode: 'GUEST_INFO_MASKED',
          errorMessage: `订单「${orderId}」客人信息仍含未解密掩码 (姓名: ${unifiedOrder.contact.name || '-'} / 电话: ${unifiedOrder.contact.mobile || '-'})，已阻断自动入单，请人工在渠道后台完成解密后重试`,
          retryable: true,
          failedPhase: 'validate-order-fields',
          sideEffectState: 'not_started',
        };
      }

      // 6. 提取 extUnitCode
      const extUnitCode =
        (typeof context.payload.extUnitCode === 'string' && context.payload.extUnitCode.trim())
          ? context.payload.extUnitCode.trim()
          : (typeof context.payload.unitId === 'string' && context.payload.unitId.trim())
            ? context.payload.unitId.trim()
            : (task.unitId || unifiedOrder.unitId || null);

      // 7. 统一导入协议 -> 转换为中台入单请求 (ImportPayload)
      const importPayload = buildImportPayloadFromUnifiedOrder(unifiedOrder, extUnitCode);

      try {
        // 7. 调用统一中台入单接口
        const importStartTime = Date.now();
        const importRes = await importToolkitOrder(importPayload);
        const importDurationMs = Date.now() - importStartTime;

        taskLogger.log({
          level: 'INFO',
          event: 'DUTY_TASK_ORDER_IMPORT_SUBMIT',
          taskActionStage: 'order-import-submit',
          taskStatus: 'SUCCEEDED',
          apiUrl: '/toolkit/orders/import',
          apiMethod: 'POST',
          apiParams: importPayload,
          apiResponse: importRes,
          durationMs: importDurationMs,
          httpStatus: 200,
          message: `[入单提交 order-import-submit] 订单 ${orderId} 成功提交中台导入 (ID: ${task.id})`,
          details: `PMS单号: ${importRes.pmsOrderId || '-'} | 确认号: ${importRes.confirmationNo || '-'} | 批次: ${importRes.batchId || '-'} | 耗时: ${importDurationMs}ms`,
        });

        return {
          status: 'SUCCEEDED',
          result: {
            imported: true,
            orderId,
            otaOrderId: orderId,
            pmsOrderId: importRes.pmsOrderId,
            confirmationNo: importRes.confirmationNo,
            batchId: importRes.batchId,
          },
        };
      } catch (importErr) {
        const isRisk = isRiskControlError(importErr);
        const errMsg = riskErrorMessage(importErr, importErr instanceof Error ? importErr.message : String(importErr), isRisk);
        const customCode = (importErr as { errorCode?: string })?.errorCode;
        const customRetryable = (importErr as { retryable?: boolean })?.retryable;

        taskLogger.log({
          level: 'ERROR',
          event: 'DUTY_TASK_ORDER_IMPORT_SUBMIT_FAILED',
          taskActionStage: 'order-import-submit',
          taskStatus: 'FAILED',
          apiUrl: '/toolkit/orders/import',
          apiMethod: 'POST',
          apiParams: importPayload,
          apiResponse: { error: errMsg },
          message: `[入单提交失败 order-import-submit] 订单 ${orderId} 提交中台导入异常: ${errMsg} (ID: ${task.id})`,
          details: errMsg,
        });

        return {
          status: 'FAILED',
          errorCode: isRisk ? 'RISK_VERIFICATION_REQUIRED' : (customCode || 'IMPORT_FAILED'),
          errorMessage: errMsg,
          retryable: typeof customRetryable === 'boolean' ? customRetryable : (isRisk ? false : undefined),
          // 提交中台后失败：请求是否已生效无法断言，必须按结果未知处理（设计 7.1）
          failedPhase: 'submit-import',
          sideEffectState: 'unknown',
        };
      }
    }

    case 'OTA_CONFIRM_IMPORT': {
      const runnerConfirmEnabled = runner.confirmImportEnabled;
      const isEnabled = options?.confirmImportEnabled ?? runnerConfirmEnabled ?? true;

      if (!isEnabled) {
        return {
          status: 'FAILED',
          errorCode: 'CONFIRM_IMPORT_DISABLED',
          errorMessage: '已关闭订单确认号回填开关，系统已拦截确认号回填与接单操作（开发调试保护模式）',
          retryable: false,
          failedPhase: 'confirm-import',
          sideEffectState: 'not_started',
        };
      }

      const confirmNo = String(context.payload.confirmNo || '').trim();
      const orderId = context.orderId || '';

      if (!confirmNo) {
        return {
          status: 'FAILED',
          errorCode: 'CONFIRM_NO_MISSING',
          errorMessage: 'OTA_CONFIRM_IMPORT 任务缺失有效的确认号 (confirmNo)',
          retryable: false,
          failedPhase: 'payload-parse',
          sideEffectState: 'not_started',
        };
      }
      if (!orderId) {
        return {
          status: 'FAILED',
          errorCode: 'ORDER_ID_MISSING',
          errorMessage: 'OTA_CONFIRM_IMPORT 任务缺失有效的订单号 (orderId)',
          retryable: false,
          failedPhase: 'payload-parse',
          sideEffectState: 'not_started',
        };
      }
      if (typeof runner.confirmImport !== 'function') {
        return {
          status: 'FAILED',
          errorCode: 'METHOD_NOT_IMPLEMENTED',
          errorMessage: `渠道「${runner.channelCode}」执行器未实现 confirmImport 方法`,
          retryable: false,
          failedPhase: 'confirm-import',
          sideEffectState: 'not_started',
        };
      }

      try {
        await runner.confirmImport(confirmNo, orderId);
        return {
          status: 'SUCCEEDED',
          result: {
            confirmed: true,
            confirmNo,
            orderId,
            otaOrderId: orderId,
          },
        };
      } catch (err) {
        const isRisk = isRiskControlError(err);
        const errMsg = riskErrorMessage(err, err instanceof Error ? err.message : String(err), isRisk);
        const customCode = (err as { errorCode?: string })?.errorCode;
        const customRetryable = (err as { retryable?: boolean })?.retryable;
        return {
          status: 'FAILED',
          errorCode: isRisk ? 'RISK_VERIFICATION_REQUIRED' : (customCode || 'CONFIRM_IMPORT_FAILED'),
          errorMessage: errMsg,
          retryable: typeof customRetryable === 'boolean' ? customRetryable : (isRisk ? false : undefined),
          // 页面确认动作可能已点击后才抛错：副作用是否生效无法断言
          failedPhase: 'confirm-import',
          sideEffectState: 'unknown',
        };
      }
    }

    case 'OTA_CANCEL_ORDER':
    case 'OTA_CONFIRM_CANCEL': {
      const orderId = context.orderId || '';
      if (!orderId) {
        return {
          status: 'FAILED',
          errorCode: 'ORDER_ID_MISSING',
          errorMessage: `${task.msgType} 任务缺失有效的订单号 (orderId)`,
          retryable: false,
          failedPhase: 'payload-parse',
          sideEffectState: 'not_started',
        };
      }
      if (typeof runner.confirmCancel !== 'function') {
        return {
          status: 'FAILED',
          errorCode: 'METHOD_NOT_IMPLEMENTED',
          errorMessage: `渠道「${runner.channelCode}」执行器未实现 confirmCancel 方法`,
          retryable: false,
          failedPhase: 'confirm-cancel',
          sideEffectState: 'not_started',
        };
      }
      try {
        await runner.confirmCancel(orderId);
        return {
          status: 'SUCCEEDED',
          result: {
            acknowledged: true,
            orderId,
            otaOrderId: orderId,
          },
        };
      } catch (err) {
        const isRisk = isRiskControlError(err);
        const errMsg = riskErrorMessage(err, err instanceof Error ? err.message : String(err), isRisk);
        const customCode = (err as { errorCode?: string })?.errorCode;
        const customRetryable = (err as { retryable?: boolean })?.retryable;
        return {
          status: 'FAILED',
          errorCode: isRisk ? 'RISK_VERIFICATION_REQUIRED' : (customCode || 'CONFIRM_CANCEL_FAILED'),
          errorMessage: errMsg,
          retryable: typeof customRetryable === 'boolean' ? customRetryable : (isRisk ? false : undefined),
          // 页面确认动作可能已点击后才抛错：副作用是否生效无法断言
          failedPhase: 'confirm-cancel',
          sideEffectState: 'unknown',
        };
      }
    }

    default:
      return {
        status: 'FAILED',
        errorCode: 'UNSUPPORTED_TASK_TYPE',
        errorMessage: `不支持的任务消息类型: ${task.msgType}`,
        failedPhase: 'pre-dispatch',
        sideEffectState: 'not_started',
      };
  }
}
