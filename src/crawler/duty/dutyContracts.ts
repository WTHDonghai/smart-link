import type { Page } from 'playwright';
import type { DutyClaimedTask, DutyTaskMessageType, SystemLogEntry } from '@/src/types';
import type { IncidentSideEffectState } from '@/src/types/agent';
import { isPageAlive, type BrowserSession } from '@/src/crawler/browserManager';
import { resolveChannelMeta } from '@/src/utils/channelMeta';
import { dispatchDutyTask } from './dutyTaskDispatcher';
import { observeDutyPage } from './dutyPageObserver';
import type { DutyPageObservation } from '@/src/types/agent';
import type { DutyOrderStatus } from './dutyTaskContext';

/**
 * 客户端自动化执行器支持的任务消息类型白名单
 */
export const SUPPORTED_DUTY_TASK_TYPES = [
  'OTA_COLLECT_ORDER',
  'OTA_IMPORT_ORDER',
  'OTA_CONFIRM_IMPORT',
  'OTA_CONFIRM_CANCEL',
  'OTA_CANCEL_ORDER',
] as const satisfies readonly DutyTaskMessageType[];

export type SupportedDutyTaskType = (typeof SUPPORTED_DUTY_TASK_TYPES)[number];

export function isSupportedDutyTaskType(msgType: unknown): msgType is SupportedDutyTaskType {
  return (
    typeof msgType === 'string' &&
    (SUPPORTED_DUTY_TASK_TYPES as readonly string[]).includes(msgType)
  );
}

export interface DutyTaskExecutionResult {
  status: 'SUCCEEDED' | 'FAILED';
  result?: Record<string, unknown>;
  errorCode?: string;
  errorMessage?: string;
  retryable?: boolean;
  /** 失败发生的编排阶段标识（Runner 管理的页面步骤或数据/提交步骤，设计 7.1 incident.phase） */
  failedPhase?: string;
  /** 失败时外部副作用状态；副作用步骤（入单提交/页面确认）失败时无法断言未生效，如实取 unknown（设计 7.1） */
  sideEffectState?: IncidentSideEffectState;
  /** 接口解析失败时的接口诊断上下文（租户/接口/HTTP 状态码/响应实体摘录，均已脱敏）；非接口类失败缺省 */
  apiFailure?: import('@/src/types/agent').ApiFailureContext;
}

export interface DutyUnhandledOrderSummary {
  orderId: string;
  /** 抖音预约单号（预售券履约单号，列表卡片埋点键；无双单号体系的渠道缺省） */
  bookOrderId?: string;
  /** 抖音订单编号（电商层交易单号；无双单号体系的渠道缺省） */
  mainOrderId?: string;
  /** 是否抖音预售券单（列表报文 play_methods_v2.is_hotel_presale === true 判定） */
  isVoucher?: boolean;
  hotelId?: string;
  hotelName?: string;
  cancelOrder?: boolean;
  afterSaleId?: string;
  orderDisplayLabel?: string;
}

import type { DutyTaskLogSink } from './dutyTaskLogger';

export interface ExtractedOrderDetail {
  otaOrderId: string;
  otaChannel: string;
  unitId?: string;
  unitName?: string;
  guestName: string;
  guestMobile?: string;
  roomTypeName: string;
  ratePlanName?: string;
  arrival: string;     // YYYY-MM-DD
  departure: string;   // YYYY-MM-DD
  nights: number;
  quantity: number;
  totalPrice: number;
  remark?: string;
  raw?: Record<string, unknown>;
}

export class DutyExecutionError extends Error {
  public readonly errorCode: string;
  public readonly retryable?: boolean;
  /** 接口解析失败时的接口诊断上下文（脱敏后），供异常通知透出租户/接口/状态码/响应实体 */
  public readonly apiFailure?: import('@/src/types/agent').ApiFailureContext;

  constructor(
    message: string,
    errorCode: string,
    retryable?: boolean,
    options?: ErrorOptions & { apiFailure?: import('@/src/types/agent').ApiFailureContext }
  ) {
    super(message.includes(errorCode) ? message : `[${errorCode}] ${message}`, options);
    this.name = 'DutyExecutionError';
    this.errorCode = errorCode;
    this.retryable = retryable;
    this.apiFailure = options?.apiFailure;
    Object.setPrototypeOf(this, DutyExecutionError.prototype);
  }
}

export interface RawMeituanDutyOrder {
  orderId: string;
  hotelId?: string;
  hotelName?: string;
  orderDisplayLabel: string;
  orderTime?: string;
  roomName: string;
  ratePlanName?: string;
  checkInDate: string;
  checkOutDate: string;
  nights: number;
  quantity: number;
  totalAmount: number;
  contacts: Array<{ name: string; phone: string }>;
  paymentType?: string;

  // 美团渠道特定协议字段（阶段一清洗提取）
  status: string; 
  rescheduledOrderId?: string;
  reversePriceTmcOrderTag?: string;
  raw: Record<string, unknown>;
}

export interface RawDouyinDutyOrder {
  orderId: string;
  bookId?: string;
  mainOrderId?: string;
  isVoucher?: boolean;
  afterSaleId?: string;
  hotelId?: string;
  hotelName?: string;
  orderDisplayLabel: string;
  orderTime?: string;
  roomName: string;
  productName?: string;
  productId: string;
  checkInDate?: string;
  checkOutDate?: string;
  nights?: number;
  quantity?: number;
  totalAmount?: number;
  contacts?: Array<{ name: string; phone?: string }>;
  cancelOrder?: boolean;
  raw: Record<string, unknown>;
}

export interface DutyActionDryRunOptions {
  dryRun?: boolean;
}

export interface DutyActionVerificationResult {
  verified: boolean;
  orderId: string;
  action: 'confirmImport' | 'confirmCancel';
  dryRun: boolean;
  verifiedSteps: string[];
  fieldValues?: Record<string, unknown>;
  message?: string;
}

export interface ChannelDutyRunner {
  readonly channelCode: string;
  readonly channelName?: string;
  readonly supportedTaskTypes?: readonly SupportedDutyTaskType[];
  start(): Promise<void>;
  stop(): Promise<void>;
  isRunning(): boolean;
  isSessionAlive?(): boolean;
  setSessionLostHandler?(handler?: () => void): void;

  /** 页面操作：刷新订单列表并获取当前待处理订单概要（orderStatus 指定目标状态 Tab，缺省新订；不支持状态区分的渠道忽略之）
   * channelId 为任务目标渠道身份：别名渠道（如 MEITUANBIZ 复用美团 Runner）时用于选用对应渠道的过滤规则，缺省为 Runner 主渠道 */
  collectUnhandledOrders(
    orderStatus?: DutyOrderStatus,
    audit?: DutyTaskLogSink,
    channelId?: string
  ): Promise<DutyUnhandledOrderSummary[]>;

  /** 页面操作：在当前渠道后台点击打开订单详情并抓取原始数据（回写明文客人姓名） */
  inspectOrderDetail(otaOrderId: string): Promise<Record<string, unknown>>;

  /** 页面操作：在渠道后台页面执行确认号回填（支持安全演练 dryRun 模式） */
  confirmImport?(
    confirmNo: string,
    otaOrderId: string,
    options?: DutyActionDryRunOptions
  ): Promise<DutyActionVerificationResult | void>;

  /** 页面操作：在渠道后台确认取消（我已知晓，支持安全演练 dryRun 模式） */
  confirmCancel?(
    otaOrderId: string,
    options?: DutyActionDryRunOptions
  ): Promise<DutyActionVerificationResult | void>;

  /** 可选：是否允许回填订单确认号（安全控制开关） */
  confirmImportEnabled?: boolean;
  setConfirmImportEnabled?(enabled: boolean): void;

  /** 统一任务执行入口：执行认领到的具体值守任务 */
  executeTask(
    task: DutyClaimedTask,
    onLog?: (entry: Omit<SystemLogEntry, 'id' | 'timestamp' | 'createdAt'>) => void
  ): Promise<DutyTaskExecutionResult>;

  /** P3 只读页面观察：返回当前活动页面现场快照（不执行任何页面动作，设计 7.3） */
  observeActivePage?(): Promise<DutyPageObservation>;
}

/**
 * 渠道自动化值守执行器通用抽象基类
 * 统一管理各渠道的生命周期状态、确认号回填开关，并默认提供客户端支持的全量标准任务白名单
 */
export abstract class BaseChannelDutyRunner implements ChannelDutyRunner {
  public abstract readonly channelCode: string;

  /**
   * 渠道中文名称，统一由 channelMeta 根据 channelCode 解析
   */
  public get channelName(): string {
    return resolveChannelMeta(this.channelCode).name || this.channelCode;
  }

  /**
   * 渠道支持的任务类型白名单。
   * 默认具备系统标准的全量值守任务能力（采集、导入、接单、取消）。
   * 处于分期开发或特定受限渠道可显式重写此属性。
   */
  public readonly supportedTaskTypes: readonly SupportedDutyTaskType[] = SUPPORTED_DUTY_TASK_TYPES;

  protected running = false;
  public confirmImportEnabled = true;

  protected session: BrowserSession | null = null;
  protected explicitTargetUrl?: string;
  protected taskMutex: Promise<void> = Promise.resolve();
  protected sessionLostHandler?: () => void;
  private cleanupSessionListeners?: () => void;

  constructor(targetUrl?: string) {
    if (targetUrl && targetUrl.trim()) {
      this.explicitTargetUrl = targetUrl.trim();
    }
  }

  public isRunning(): boolean {
    return this.running;
  }

  public isSessionAlive(): boolean {
    if (!this.running || !this.session) return false;
    return isPageAlive(this.session.page);
  }

  public setSessionLostHandler(handler?: () => void): void {
    this.sessionLostHandler = handler;
  }

  /**
   * 监听底层 BrowserContext 与 Page 的 close 事件（如用户手动关闭浏览器窗口或页面崩溃）。
   * 触发时自动将 running 置为 false，清理 session，并通知调度引擎处理渠道降级与状态即时同步。
   */
  protected watchSessionLifecycle(session: BrowserSession): void {
    if (this.cleanupSessionListeners) {
      this.cleanupSessionListeners();
      this.cleanupSessionListeners = undefined;
    }

    let triggered = false;
    const onSessionClosed = () => {
      if (triggered) return;
      triggered = true;
      this.running = false;
      this.session = null;
      if (this.cleanupSessionListeners) {
        this.cleanupSessionListeners();
        this.cleanupSessionListeners = undefined;
      }
      this.sessionLostHandler?.();
    };

    const context = session.context;
    const page = session.page;

    context?.once?.('close', onSessionClosed);
    page?.once?.('close', onSessionClosed);

    this.cleanupSessionListeners = () => {
      context?.removeListener?.('close', onSessionClosed);
      page?.removeListener?.('close', onSessionClosed);
    };
  }

  public setConfirmImportEnabled(enabled: boolean): void {
    this.confirmImportEnabled = Boolean(enabled);
  }

  /**
   * 互斥锁封装：确保同一时刻只有一个页面交互动作在驱动 Playwright Page
   */
  protected async runWithMutex<T>(action: () => Promise<T>): Promise<T> {
    const previous = this.taskMutex;
    let release: () => void = () => {};
    this.taskMutex = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous.catch(() => {});
    try {
      return await action();
    } finally {
      release();
    }
  }

  /**
   * 获取当前活动的 Playwright Page，若未启动或已关闭则抛出 Fail-Fast 异常
   */
  protected getActivePage(operation: string): Page {
    const channelName = this.channelName;
    if (!this.running || !this.session) {
      throw new DutyExecutionError(
        `${channelName}值守执行器未运行，无法${operation}`,
        'RUNNER_NOT_RUNNING',
        false
      );
    }
    if (this.session.page.isClosed?.()) {
      throw new DutyExecutionError(
        `${channelName}浏览器页面已关闭，无法${operation}`,
        'TARGET_PAGE_NOT_READY',
        true
      );
    }
    return this.session.page;
  }

  public abstract start(): Promise<void>;

  public async stop(): Promise<void> {
    // 关键竞态规避：主动停止执行器时先行摘除会话生命周期监听，避免触发会话失联误报
    if (this.cleanupSessionListeners) {
      this.cleanupSessionListeners();
      this.cleanupSessionListeners = undefined;
    }
    this.running = false;
    if (this.session) {
      try {
        await this.session.close();
      } catch {
        // 忽略关闭异常
      }
      this.session = null;
    }
  }

  /**
   * 等待用户手动关闭浏览器；仅在诊断/验收 CLI 中使用
   */
  public async waitForBrowserClose(): Promise<void> {
    const session = this.session;
    if (!session || session.page.isClosed?.()) return;

    await new Promise<void>((resolve) => {
      let settled = false;
      const close = () => {
        if (settled) return;
        settled = true;
        resolve();
      };

      session.context.once('close', close);
      session.page.once('close', close);
    });
  }

  public abstract collectUnhandledOrders(
    orderStatus?: DutyOrderStatus,
    audit?: DutyTaskLogSink,
    channelId?: string
  ): Promise<DutyUnhandledOrderSummary[]>;
  public abstract inspectOrderDetail(otaOrderId: string): Promise<Record<string, unknown>>;

  /** P3 只读页面观察：在互斥区间内提取当前活动页面现场，不执行任何动作 */
  public async observeActivePage(): Promise<DutyPageObservation> {
    return this.runWithMutex(async () => observeDutyPage(this.getActivePage('观察页面现场')));
  }

  /**
   * 统一任务执行默认实现：委托给顶层通用任务编排调度器 dispatchDutyTask。
   * 如有特殊渠道需深度定制任务生命周期，亦可单独 override 此方法。
   */
  public async executeTask(
    task: DutyClaimedTask,
    onLog?: (entry: Omit<SystemLogEntry, 'id' | 'timestamp' | 'createdAt'>) => void
  ): Promise<DutyTaskExecutionResult> {
    return dispatchDutyTask(task, this, onLog, {
      confirmImportEnabled: this.confirmImportEnabled,
    });
  }
}

