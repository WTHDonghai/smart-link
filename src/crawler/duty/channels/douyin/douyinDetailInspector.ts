import type { Page, Locator, FrameLocator } from 'playwright';
import { logger } from '@/src/services/logger';
import { serializeDouyinOriginalError } from '@/src/utils/douyinRiskDiagnostics';
import { updateVisualTrackerStatus, visualClickLocator } from '@/src/crawler/visualTracker';
import {
  DouyinDutyErrorCode,
  DutyExecutionError,
} from './douyinDutyContracts';
import {
  ACTION_TIMEOUT,
  HUMAN_DELAY,
  getScaledTimeout,
  humanDelay,
  isElementVisible,
} from '../../dutyTimingConfig';
import { logSensitiveApiFallback } from '../../apiFailureContext';
import { resolveDutyTenantId } from '../../platformTokenStore';
import { assertNoDouyinPageRisk, assertNoDouyinResponseRisk, buildDouyinApiFailureContext, recordDouyinResponseFailure } from './douyinRiskGuard';
import { dismissDouyinNoticeModals } from './douyinModalGuard';
import { getDouyinOrderScope, locateDouyinOrderCard } from './douyinCardLocator';
import {
  DOUYIN_SECRET_NUM_PATH,
  isDouyinOrderDetailUrl,
  isDouyinSecretNumUrl,
  extractDouyinRealPhoneFromSecretNumResponse,
  applyDouyinDecryptedPhone,
  DOUYIN_COPY_ORDER_BUTTON_SELECTOR,
} from './douyinOrderParsers';
import { DOUYIN_API_RESPONSE_TIMEOUT_MS } from './douyinListCollector';

export interface DouyinDetailInspectorOptions {
  refreshOrderList: (page: Page) => Promise<unknown>;
}

type ResponseLike = {
  url: () => string;
  status: () => number;
  text: () => Promise<string>;
  request?: () => { method: () => string };
};

/**
 * 判断网络响应是否属于抖音详情 POST 接口（过滤 OPTIONS 预检请求）
 */
function isDouyinDetailResponse(res: { url: () => string; request?: () => { method: () => string } }): boolean {
  if (!isDouyinOrderDetailUrl(res.url())) return false;
  return res.request?.().method().toUpperCase() === 'POST';
}

/**
 * 校验并反序列化抖音详情权威网络报文
 * 遵循 Fail-Fast 原则：风控拦截、非 0 业务状态码、单号缺失等均立即阻断
 */
function parseDouyinDetailPayload(text: string, cleanOrderId: string): Record<string, unknown> {
  if (!text) {
    throw new Error('详情接口响应体为空');
  }

  let json: Record<string, unknown>;
  try {
    json = JSON.parse(text);
  } catch (err) {
    throw new Error(`详情响应 JSON 反序列化失败: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }

  if (!json || typeof json !== 'object') {
    throw new Error('详情接口返回非对象类型的 JSON 报文');
  }

  // 业务状态码校验 (Fail-Fast: status_code !== 0)
  if (json.status_code !== undefined && json.status_code !== 0) {
    const msg = String(json.status_msg || '无详细错误信息');
    throw new Error(`详情接口返回业务错误 (code: ${json.status_code}, msg: ${msg})`);
  }

  // 目标订单单号校验
  if (!text.includes(cleanOrderId)) {
    throw new Error(`详情接口响应不包含目标单号「${cleanOrderId}」`);
  }

  return json;
}

/**
 * 抖音订单详情查看器：负责卡片定位、展开交互、网络响应权威拦截与敏感数据解密
 * 遵循 KISS 与 Fail-Fast 原则：100% 权威网络接口为源，零 DOM 业务数据拼接
 */
export class DouyinDetailInspector {
  public async inspectOrderDetail(
    page: Page,
    otaOrderId: string,
    options: DouyinDetailInspectorOptions
  ): Promise<Record<string, unknown>> {
    await assertNoDouyinPageRisk(page, '详情采集入口');

    const cleanOrderId = String(otaOrderId || '').trim();
    if (!cleanOrderId) {
      throw new DutyExecutionError(
        'otaOrderId 不能为空',
        DouyinDutyErrorCode.ORDER_CARD_NOT_FOUND,
        false
      );
    }

    await updateVisualTrackerStatus(page, `正在定位抖音订单「${cleanOrderId}」卡片并展示详情...`, 'action');
    logger.info(`[抖音详情] 开始定位订单「${cleanOrderId}」卡片并准备抓取权威详情报文`, {
      module: 'DUTY_TASK',
      channelId: 'DOUYIN',
      orderNo: cleanOrderId,
    });

    const scope = getDouyinOrderScope(page);

    // 1. 在任何交互前启动目标详情响应等待（监听前置，消除迟到竞态）：
    //    工作台列表刷新/后台预取可能在途其他订单的详情响应，必须丢弃非目标单号响应并继续等待，
    //    而非捕获首个详情响应后因单号不匹配直接终态失败（真实事故: 详情接口响应不包含目标单号）
    const detailResponsePromise = this.waitForTargetDetailResponse(page, cleanOrderId);
    // 避免在卡片定位异常提前退出时，后台网络等待超时引发未捕获的 Promise Rejection
    detailResponsePromise.catch(() => {});

    let rawDetail: Record<string, unknown>;

    try {
      // 2. 定位目标订单卡片，若未可见先刷新列表
      const orderCard = await this.locateOrderCard(page, scope, cleanOrderId, options);

      // 3. 点击订单卡片展开详情抽屉并触发详情接口
      await this.triggerDetailExpand(page, orderCard, cleanOrderId);

      // 4. 等待包含目标单号的权威网络响应
      let response: ResponseLike;
      try {
        response = await detailResponsePromise;
      } catch (err) {
        if (err instanceof DutyExecutionError) throw err;
        await assertNoDouyinPageRisk(page, '详情响应等待失败', err);
        throw new DutyExecutionError(
          `抖音订单「${cleanOrderId}」详情网络响应超时或未捕获到原始报文（诊断原因: ${err instanceof Error ? err.message : String(err)}）`,
          DouyinDutyErrorCode.ORDER_DETAIL_TIMEOUT,
          true,
          { cause: err }
        );
      }

      // 5. HTTP 状态码校验 (Fail-Fast: status !== 200)
      if (response.status() !== 200) {
        logger.warn(`[抖音详情] 订单「${cleanOrderId}」详情接口非 200 (HTTP ${response.status()})`, {
          module: 'DUTY_TASK',
          channelId: 'DOUYIN',
          orderNo: cleanOrderId,
          httpStatus: response.status(),
          apiUrl: response.url(),
        });
        // 响应体读取失败不单独成错：失败上下文如实标注「读取失败」，主错误仍是 HTTP 状态异常
        const errorBody = await response.text().catch(() => null);
        const httpFailureContext = {
          apiUrl: response.url(), httpStatus: response.status(), method: response.request?.().method(),
        };
        if (errorBody !== null) {
          assertNoDouyinResponseRisk(errorBody, httpFailureContext, '详情接口 HTTP 异常');
          recordDouyinResponseFailure(errorBody, httpFailureContext, '详情接口 HTTP 异常');
        }
        await assertNoDouyinPageRisk(page, '详情接口 HTTP 异常');
        throw new DutyExecutionError(
          `抖音订单「${cleanOrderId}」详情接口返回异常 HTTP 状态码: ${response.status()}`,
          DouyinDutyErrorCode.ORDER_DETAIL_HTTP_ERROR,
          false,
          { apiFailure: buildDouyinApiFailureContext(errorBody, httpFailureContext, resolveDutyTenantId()) }
        );
      }

      // 6. 反序列化与业务校验
      let responseText: string | null = null;
      try {
        responseText = await response.text();
        const parseCheckContext = {
          apiUrl: response.url(), httpStatus: response.status(), method: response.request?.().method(),
        };
        assertNoDouyinResponseRisk(responseText, parseCheckContext, '详情接口报文检查');
        rawDetail = parseDouyinDetailPayload(responseText, cleanOrderId);
      } catch (err) {
        if (err instanceof DutyExecutionError && err.errorCode === DouyinDutyErrorCode.RISK_VERIFICATION_REQUIRED) throw err;
        // 无论响应体是否读到，接口地址/方法/HTTP 状态都已观测到，失败上下文一律附带
        const parseFailureContext = {
          apiUrl: response.url(), httpStatus: response.status(), method: response.request?.().method(),
        };
        if (responseText !== null) {
          recordDouyinResponseFailure(responseText, parseFailureContext, '详情报文解析失败', err);
        }
        logger.error(`[抖音详情] 订单「${cleanOrderId}」详情解析失败: ${err instanceof Error ? err.message : String(err)}`, {
          module: 'DUTY_TASK',
          channelId: 'DOUYIN',
          orderNo: cleanOrderId,
        });
        await assertNoDouyinPageRisk(page, '详情报文解析失败', err);
        throw new DutyExecutionError(
          `抖音订单「${cleanOrderId}」详情解析失败（诊断原因: ${err instanceof Error ? err.message : String(err)}）`,
          DouyinDutyErrorCode.ORDER_DETAIL_FIELD_MISSING,
          false,
          {
            cause: err,
            apiFailure: buildDouyinApiFailureContext(responseText, parseFailureContext, resolveDutyTenantId()),
          }
        );
      }

      logger.info(`[抖音详情] 订单「${cleanOrderId}」权威详情网络原始报文捕获成功`, {
        module: 'DUTY_TASK',
        channelId: 'DOUYIN',
        orderNo: cleanOrderId,
        apiUrl: response.url(),
      });
    } finally {
      await dismissDouyinNoticeModals(page, scope).catch(() => false);
    }

    // 7. 真实手机号获取：点击详情区「一键复制」触发 get_secret_num 接口并拦截响应
    return await this.copyAndCaptureRealPhone(page, scope, rawDetail, cleanOrderId);
  }

  /**
   * 循环等待「包含目标单号」的详情权威响应：
   * 列表刷新或后台预取产生的其他订单在途详情响应会被先行捕获，必须丢弃并继续等待，
   * 直到等到包含目标单号的报文或等待预算耗尽（超时为可重试错误，交由中台重派自愈）。
   */
  private async waitForTargetDetailResponse(
    page: Page,
    cleanOrderId: string
  ): Promise<ResponseLike> {
    const deadline = Date.now() + getScaledTimeout(DOUYIN_API_RESPONSE_TIMEOUT_MS);

    while (Date.now() < deadline) {
      const remainingMs = deadline - Date.now();
      let response: ResponseLike;
      try {
        response = await page.waitForResponse(
          (res) => isDouyinDetailResponse(res),
          { timeout: remainingMs }
        );
      } catch (err) {
        // 等待预算耗尽：整个窗口内未捕获到包含目标单号的详情报文
        throw new DutyExecutionError(
          `抖音订单「${cleanOrderId}」详情响应等待超时：等待窗口内未捕获到包含目标单号的详情报文（诊断原因: ${err instanceof Error ? err.message : String(err)}）`,
          DouyinDutyErrorCode.ORDER_DETAIL_TIMEOUT,
          true,
          { cause: err }
        );
      }

      // 非 200 响应直接交由上层 HTTP 错误路径处理（保持原语义）
      if (response.status() !== 200) {
        return response;
      }

      const text = await response.text().catch((error: unknown) => {
        throw new DutyExecutionError('抖音详情响应体读取失败', DouyinDutyErrorCode.ORDER_DETAIL_FIELD_MISSING, false, { cause: error });
      });
      if (text && text.includes(cleanOrderId)) {
        return response;
      }

      // 业务级失败（如登录态失效）与单号无关：立即上抛交由解析层 Fail-Fast，绝不能丢弃空转等待
      if (text) {
        try {
          const json = JSON.parse(text) as { status_code?: unknown };
          if (typeof json.status_code === 'number' && json.status_code !== 0) {
            return response;
          }
        } catch {
          // 验证页可能不含目标单号，记录实际内容；其他非 JSON 响应继续按非目标处理。
          assertNoDouyinResponseRisk(text, {
            apiUrl: response.url(), httpStatus: response.status(), method: response.request?.().method(),
          }, '详情非 JSON 响应');
        }
      }

      logger.warn(
        `[抖音详情] 捕获到非目标订单的详情响应，已丢弃并继续等待目标单号「${cleanOrderId}」`,
        {
          module: 'DUTY_TASK',
          channelId: 'DOUYIN',
          orderNo: cleanOrderId,
          apiUrl: response.url(),
        }
      );
    }

    throw new DutyExecutionError(
      `抖音订单「${cleanOrderId}」详情响应等待超时：等待窗口内未捕获到包含目标单号的详情报文`,
      DouyinDutyErrorCode.ORDER_DETAIL_TIMEOUT,
      true
    );
  }

  /**
   * 定位订单卡片，若不可见则触发列表刷新并二次查找
   */
  private async locateOrderCard(
    page: Page,
    scope: Page | FrameLocator,
    cleanOrderId: string,
    options: DouyinDetailInspectorOptions
  ): Promise<Locator> {
    let orderCard = await locateDouyinOrderCard(page, scope, cleanOrderId);

    if (!orderCard) {
      await updateVisualTrackerStatus(
        page,
        `🔄 列表中未直接发现订单「${cleanOrderId}」，正在刷新列表...`,
        'action'
      );
      await options.refreshOrderList(page);
      await humanDelay(page, ...HUMAN_DELAY.MEDIUM);
      orderCard = await locateDouyinOrderCard(page, scope, cleanOrderId);
    }

    if (!orderCard || !await isElementVisible(orderCard, ACTION_TIMEOUT.QUICK_ACTION)) {
      await assertNoDouyinPageRisk(page, '详情订单卡片未找到');
      throw new DutyExecutionError(
        `待处理列表中未找到抖音订单「${cleanOrderId}」卡片，订单可能已被处理或取消`,
        DouyinDutyErrorCode.ORDER_CARD_NOT_FOUND,
        false
      );
    }

    return orderCard;
  }

  /**
   * 点击订单卡片展开详情抽屉并触发详情接口调用
   * 依据抖音商户后台真实 DOM 调研：卡片根节点 (.hotel-book-list-order-card) 整体自带 cursor-pointer，
   * 点击卡片任意区域即可触发详情抽屉展开与网络接口调用，页面不存在独立的“详情”按钮。
   */
  private async triggerDetailExpand(
    page: Page,
    orderCard: Locator,
    cleanOrderId: string
  ): Promise<void> {
    await visualClickLocator(page, orderCard, `点击订单「${cleanOrderId}」卡片展开详情`);
    await humanDelay(page, ...HUMAN_DELAY.SHORT);
  }


  /**
   * 点击详情区「一键复制」触发 get_secret_num 接口，拦截响应提取真实手机号。
   * 生产通道依据 docs/channels/douyin/02-order-api-spec.md §4 同接口双语义结论：
   * 电话图标通道返回隐私虚拟号（带「转」分机）已废弃；「一键复制」触发同接口返回真实手机号。
   * 实测点击后接口会被连续调用两次、仅一次携带手机号，必须循环收集丢弃空响应。
   *
   * 降级口径（2026-11-25 决策）：拿不到手机号不阻断搬单——联系电话按空值入单，详情主体照常使用。
   * 因此这里不发告警（告警只在任务失败时产生），接口失败在调用处记一条完整的
   * SENSITIVE_API_FALLBACK 日志，需要时按订单号查。
   */
  private async copyAndCaptureRealPhone(
    page: Page,
    scope: Page | FrameLocator,
    rawDetail: Record<string, unknown>,
    cleanOrderId: string
  ): Promise<Record<string, unknown>> {
    try {
      // 1. 定位详情区「一键复制」按钮；订单类型无此入口时，联系电话由协议层按空值策略置空
      const copyBtn = scope.locator(DOUYIN_COPY_ORDER_BUTTON_SELECTOR).first();
      if (!await isElementVisible(copyBtn, ACTION_TIMEOUT.SENSITIVE_FIELD)) {
        logger.warn(`[抖音详情] 订单「${cleanOrderId}」详情区未找到「一键复制」入口，联系电话将按空值策略处理`, {
          module: 'DUTY_TASK',
          channelId: 'DOUYIN',
          orderNo: cleanOrderId,
        });
        return rawDetail;
      }

      // 2. 监听前置：先启动响应收集循环再点击，消除迟到竞态
      const realPhonePromise = this.waitForRealPhoneResponse(page, cleanOrderId);
      // 避免在点击路径异常提前退出时，后台网络等待产生未捕获的 Promise Rejection
      realPhonePromise.catch(() => {});

      // 3. 拟人化点击「一键复制」
      await updateVisualTrackerStatus(
        page,
        `正在点击订单「${cleanOrderId}」一键复制获取真实手机号...`,
        'action'
      );
      await visualClickLocator(page, copyBtn, `点击订单「${cleanOrderId}」一键复制获取真实手机号`);
      await humanDelay(page, ...HUMAN_DELAY.SENSITIVE_REVEAL);

      // 4. 等待循环收集结果（首次响应可能为空，循环内已丢弃继续等待）
      const realPhone = await realPhonePromise;
      if (!realPhone) {
        return rawDetail;
      }

      logger.info(`[抖音详情] 订单「${cleanOrderId}」真实手机号获取成功`, {
        module: 'DUTY_TASK',
        channelId: 'DOUYIN',
        orderNo: cleanOrderId,
      });
      return applyDouyinDecryptedPhone(rawDetail, realPhone);
    } catch (err) {
      // 风控命中原样上抛（走 RISK_VERIFICATION_REQUIRED 告警链）；其余页面操作意外降级不炸详情
      if (err instanceof DutyExecutionError && err.errorCode === DouyinDutyErrorCode.RISK_VERIFICATION_REQUIRED) throw err;
      const errText = err instanceof Error ? err.message : String(err);
      logger.warn(`[抖音详情] 订单「${cleanOrderId}」获取真实手机号异常，联系电话将按空值策略处理: ${errText}`, {
        module: 'DUTY_TASK',
        channelId: 'DOUYIN',
        orderNo: cleanOrderId,
        meta: { originalError: serializeDouyinOriginalError(err) },
      });
      return rawDetail;
    } finally {
      await dismissDouyinNoticeModals(page, scope).catch(() => false);
    }
  }

  /**
   * 循环等待携带真实手机号的 get_secret_num 响应：
   * 实测点击「一键复制」后接口连续调用两次、仅一次 secret_nums 携带手机号（首次可能为空），
   * 空响应丢弃继续等待；每个响应先过风控断言（命中验证特征立即阻断）。
   * 其余接口故障不抛错，在故障发生的分支就地记录降级现场后返回 null。
   */
  private async waitForRealPhoneResponse(page: Page, cleanOrderId: string): Promise<string | null> {
    const deadline = Date.now() + getScaledTimeout(ACTION_TIMEOUT.NETWORK);
    // 最后一次观测到的响应现场：预算耗尽时据此记录（未收到任何响应则为 null）
    let lastObserved: { url: string; method?: string; status: number; body: string } | null = null;

    while (Date.now() < deadline) {
      const remainingMs = deadline - Date.now();
      let response: ResponseLike;
      try {
        response = await page.waitForResponse(
          (res) => isDouyinSecretNumUrl(res.url()),
          { timeout: remainingMs }
        );
      } catch (err) {
        // 等待被拒绝：多数是预算耗尽，但页面导航/销毁等也会走到这里——按实际错误信息如实记录，不一律归为超时
        const reason = err instanceof Error ? err.message : String(err);
        logSensitiveApiFallback({
          channelId: 'DOUYIN',
          reason: /timeout/i.test(reason) ? 'wait_timeout_no_response' : 'wait_interrupted',
          message: `真实手机号接口（get_secret_num）等待失败，窗口内未捕获到任何响应（${reason.slice(0, 160)}）`,
          orderNo: cleanOrderId,
          // 未观测到响应：只给出按路径匹配规则确定的预期接口地址，并明确标注不是观测结果
          apiUrl: `（预期接口，未观测到响应）…${DOUYIN_SECRET_NUM_PATH}`,
          apiMethod: 'UNKNOWN',
          httpStatus: null,
        });
        return null;
      }

      const responseText = await response.text().catch(() => null);
      if (responseText === null) {
        logSensitiveApiFallback({
          channelId: 'DOUYIN',
          reason: 'body_read_failed',
          message: `真实手机号接口（get_secret_num）HTTP ${response.status()} 响应体读取失败`,
          orderNo: cleanOrderId,
          apiUrl: response.url(),
          apiMethod: response.request?.().method(),
          httpStatus: response.status(),
        });
        return null;
      }
      lastObserved = {
        url: response.url(),
        method: response.request?.().method(),
        status: response.status(),
        body: responseText,
      };
      assertNoDouyinResponseRisk(responseText, {
        apiUrl: response.url(), httpStatus: response.status(), method: response.request?.().method(),
      }, '真实手机号接口响应');

      const realPhone = extractDouyinRealPhoneFromSecretNumResponse(responseText);
      if (realPhone) {
        return realPhone;
      }

      logger.warn(
        `[抖音详情] 订单「${cleanOrderId}」捕获到未携带真实手机号的 get_secret_num 响应，丢弃并继续等待`,
        { module: 'DUTY_TASK', channelId: 'DOUYIN', orderNo: cleanOrderId, apiUrl: response.url() }
      );
    }

    // 预算耗尽（收到过响应但均未携带手机号）：附最后一次响应实体，便于判断是接口改字段还是确实无数据
    logSensitiveApiFallback({
      channelId: 'DOUYIN',
      reason: 'empty_responses',
      message: '真实手机号接口（get_secret_num）连续响应均未携带手机号，等待预算耗尽',
      orderNo: cleanOrderId,
      apiUrl: lastObserved?.url,
      apiMethod: lastObserved?.method,
      httpStatus: lastObserved?.status ?? null,
      body: lastObserved?.body ?? null,
    });
    return null;
  }
}
