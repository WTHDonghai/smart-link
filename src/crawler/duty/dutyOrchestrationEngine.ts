import type {
  ChannelDutyInfo,
  ChannelDutyStatus,
  DutyCoordinatorStatus,
  StationIdentity,
  SystemLogEntry,
  DutyClaimedTask,
  DutyTaskResultDetail,
  DutyTaskResultPayload,
  DutyTaskWireStatus,
  DutyTaskCreationBatch,
  DesktopOperationResult,
} from '../../types';
import type { ApiFailureContext, DutyPageObservation, IncidentSideEffectState } from '@/src/types/agent';
import type { ChannelDutyRunner, DutyTaskExecutionResult } from './dutyContracts';
import { isSupportedDutyTaskType } from './dutyContracts';
import { MeituanDutyRunner } from './channels/meituan/meituanDutyRunner';
import { DouyinDutyRunner } from './channels/douyin/douyinDutyRunner';
import { SYSTEM_TIMING } from './dutyTimingConfig';
import { StationCoordinator } from './stationCoordinator';
import {
  claimDutyTask,
  createDutyTasks,
  submitDutyTaskResult,
} from '../../services/dutyRuntimeApi';
import { logger } from '../../services/logger';
import { parseDutyTaskContext, type ParsedDutyTaskContext } from './dutyTaskContext';
import { createTaskLogger, type DutyTaskLogger } from './dutyTaskLogger';
import { hotelCollectionEngine } from '../engine';
import { resolveChannelMeta } from '@/src/utils/channelMeta';
import { describeErrorMessage, describeErrorCauses } from '@/src/utils/errorCauses';
import { setMeituanBizSplitEnabled } from './channels/meituan/meituanOrderFilter';
import {
  loadDutyAutostart,
  saveDutyAutostart,
  type DutyAutostartSnapshot,
} from './dutyAutostartStore';

export interface TaskResultPayloadOptions {
  status: DutyTaskWireStatus;
  confirmationNo?: string;
  result?: Record<string, unknown>;
  errorCode?: string;
  errorMessage?: string;
  retryable?: boolean;
}

/**
 * 依据文旅中台线缆契约与标准 DTO 组装任务回执载荷 (PUT /toolkit/toolbox/tasks/:id/result)
 * 1. ackData 严格按照 Base64 编码的 JSON 对象封装：
 *    - 成功时包裹 { result: ... }；
 *    - 失败时严格仅包含 { errorCode: ... }，严禁将 errorMessage 混入 ackData（errorMessage 位于顶层 DTO）；
 * 2. 顶层 DTO 条件序列化：透传 msgId、retryable、严格按有效值输出 unitId / unitType / direction / delaySendTime，杜绝非法空串；
 * 3. station 优先取自任务实体携带的 stationId，若缺失回退当前注册工位。
 */
export function buildTaskResultPayload(
  task: DutyClaimedTask,
  fallbackStationId: string,
  options: TaskResultPayloadOptions
): DutyTaskResultPayload {
  const isSuccess = options.status === 'SUCCESS';
  const confirmationNo = String(options.confirmationNo || '').trim();
  const businessId = String(task.businessId || '').trim();

  const completionData: Record<string, unknown> = isSuccess
    ? { result: options.result || {} }
    : {
        errorCode: options.errorCode || 'TASK_EXECUTION_FAILED',
        ...(options.result ? { result: options.result } : {}),
      };

  const ackData = Buffer.from(JSON.stringify(completionData), 'utf-8').toString('base64');

  const detail: DutyTaskResultDetail = {
    confirmNo: confirmationNo,
    businessId,
    status: options.status,
    ackData,
  };

  const station = String(task.stationId || fallbackStationId || '').trim();
  const leaseToken = String(task.leaseToken || '').trim();

  const payload: DutyTaskResultPayload = {
    station,
    leaseToken,
    businessType: 'OTA_MIGRATION',
    businessId,
    scope: 'INTERFACE',
    status: options.status,
    ...(task.msgId && task.msgId.trim() ? { msgId: task.msgId.trim() } : {}),
    ...(task.msgType ? { msgType: task.msgType } : {}),
    ...(task.unitId && task.unitId.trim() ? { unitId: task.unitId.trim() } : {}),
    ...(task.unitType && task.unitType.trim() ? { unitType: task.unitType.trim() } : {}),
    ...(task.direction && task.direction.trim() ? { direction: task.direction.trim() } : {}),
    ...(task.createdTime && task.createdTime.trim() ? { createdTime: task.createdTime.trim() } : {}),
    ...(typeof task.delaySendTime === 'number' ? { delaySendTime: task.delaySendTime } : {}),
    details: [detail],
    ...(!isSuccess && options.errorMessage ? { errorMessage: options.errorMessage } : {}),
    ...(typeof options.retryable === 'boolean' ? { retryable: options.retryable } : {}),
  };

  return payload;
}

/**
 * 值守任务异常事件捕获缝隙（P3，设计 7.1）：
 * 在任务执行失败后、回执提交前构造；页面观察必须在现场仍完好时最先执行。
 * 诊断与通知由注册方异步完成，不阻塞、不改变原 SUCCESS/FAIL 回执契约。
 */
export interface DutyIncidentCapture {
  task: DutyClaimedTask;
  channelCode: string;
  /** 失败发生的编排阶段标识（设计 7.1 phase；执行器未上报时如实取 execute-task） */
  failurePhase: string;
  errorCode: string;
  errorMessage: string;
  retryable: boolean | undefined;
  /** 失败时外部副作用状态（设计 7.1 sideEffectState；执行器未上报时如实取 unknown） */
  sideEffectState: IncidentSideEffectState;
  orderNo: string | null;
  /** 接口解析失败时的接口诊断上下文（租户/接口/状态码/响应实体摘录）；非接口类失败为 null */
  apiFailure: ApiFailureContext | null;
  observePage(): Promise<DutyPageObservation | null>;
}

export type DutyIncidentHandler = (capture: DutyIncidentCapture) => void;

export class DutyOrchestrationEngine {
  private runners = new Map<string, ChannelDutyRunner>();
  private channelStates = new Map<string, ChannelDutyInfo>();
  /** 别名渠道 → 主渠道 映射（别名是主渠道的派生值守状态，无独立启停入口） */
  private aliasToPrimary = new Map<string, string>();
  /** 商旅分流开关（引擎侧副本：作为主渠道启停时联动激活别名渠道的触发信号） */
  private meituanBizSplitEnabled = false;
  private coordinatorStatus: DutyCoordinatorStatus = 'STOPPED';
  private stationCoordinator = new StationCoordinator();
  private isClaimingLoopRunning = false;
  private stopSignal = false;
  private recentLogs: SystemLogEntry[] = [];
  private readonly MAX_LOGS = 200;
  private confirmImportEnabled = process.env.CONFIRM_IMPORT_ENABLED !== 'false';
  private unsubscribeLogger?: () => void;
  /** P3 异常诊断旁路：任务失败后回执前捕获事件（未注册时为零开销空操作） */
  private incidentHandler: DutyIncidentHandler | null = null;

  constructor() {
    // 注册内置渠道执行器（美团酒店、抖音生活服务）；
    // 美团商旅 (MEITUANBIZ) 与美团共用同一浏览器值守会话：单浏览器 + 别名路由，
    // MEITUANBIZ 任务路由至美团 Runner 执行，采集时按任务渠道选用商旅过滤规则
    const meituanRunner = new MeituanDutyRunner();
    this.registerRunner(meituanRunner);
    this.registerRunnerAlias('MEITUANBIZ', meituanRunner);
    this.registerRunner(new DouyinDutyRunner());

    // 绑定工位调度器的日志回调至本地日志系统
    this.stationCoordinator.setLogCallback((entry) => {
      this.appendDutyLog(entry);
    });

    // 订阅系统统一日志中枢，将值守任务关联日志镜像保留至最近缓存供前端轮询补偿查询
    this.unsubscribeLogger = logger.subscribe((entry) => {
      if (entry.module === 'DUTY_TASK' || entry.taskId) {
        this.appendDutyLogDirect(entry);
      }
    });
  }

  public dispose(): void {
    if (this.unsubscribeLogger) {
      this.unsubscribeLogger();
      this.unsubscribeLogger = undefined;
    }
    this.stationCoordinator.dispose();
  }

  public setConfirmImportEnabled(enabled: boolean): void {
    this.confirmImportEnabled = Boolean(enabled);
    for (const runner of this.runners.values()) {
      if (typeof runner.setConfirmImportEnabled === 'function') {
        runner.setConfirmImportEnabled(this.confirmImportEnabled);
      }
    }
  }

  /**
   * 商旅分流开关（由渲染层根据用户是否配置 MEITUANBIZ 渠道映射推送）：
   * 关闭时 MEITUAN 值守不做商旅分流过滤（TMC 订单照常走散客渠道），
   * 开启时双侧互斥分流；同时作为美团值守启动时联动激活商旅别名渠道的触发信号
   */
  public setMeituanBizSplitEnabled(enabled: boolean): void {
    this.meituanBizSplitEnabled = Boolean(enabled);
    setMeituanBizSplitEnabled(enabled);
  }

  public isConfirmImportEnabled(): boolean {
    return this.confirmImportEnabled;
  }

  /**
   * 持久化当前值守自恢复清单：仅记录主渠道（别名渠道是派生态，恢复时由主渠道联动重建）
   * 与商旅分流开关。由 main.ts 在值守启停 IPC 成功分支调用，写入失败仅告警不阻断值守操作。
   */
  public persistDutyAutostart(): { success: boolean; error?: string } {
    const primaryChannels = this.getActiveChannelCodes().filter(
      (code) => !this.aliasToPrimary.has(code)
    );
    return saveDutyAutostart({
      channels: primaryChannels,
      meituanBizSplitEnabled: this.meituanBizSplitEnabled,
    });
  }

  /**
   * 应用启动时的值守自恢复：读取持久化清单，先同步商旅分流开关（别名渠道联动的触发信号），
   * 再逐渠道串行 startDuty（共享浏览器会话不能并发唤起）。单渠道恢复失败显式告警后继续，
   * 不阻断其他渠道——自恢复是尽力补偿，各渠道互不依赖。
   */
  public async resumeDutyFromAutostart(): Promise<{ resumed: string[]; failed: Array<{ channelCode: string; error: string }> }> {
    const snapshot = loadDutyAutostart();
    if (snapshot.channels.length === 0) {
      return { resumed: [], failed: [] };
    }

    this.appendDutyLog({
      level: 'INFO',
      module: 'DUTY_TASK',
      event: 'DUTY_AUTOSTART_RESUME_BEGIN',
      message: `[值守恢复] 检测到自恢复清单，开始恢复 ${snapshot.channels.length} 个渠道值守: ${snapshot.channels.join('、')}`,
      details: `清单渠道: ${snapshot.channels.join(', ')} | 商旅分流: ${snapshot.meituanBizSplitEnabled ? '开启' : '关闭'}`,
    });

    // 恢复前先还原商旅分流开关：主渠道启动时的别名渠道联动激活依赖该信号
    if (snapshot.meituanBizSplitEnabled) {
      this.setMeituanBizSplitEnabled(true);
    }

    const resumed: string[] = [];
    const failed: Array<{ channelCode: string; error: string }> = [];
    for (const code of snapshot.channels) {
      try {
        const result = await this.startDuty(code);
        if (!result.success) {
          failed.push({ channelCode: code, error: result.error || '值守恢复失败' });
          continue;
        }
        resumed.push(code);
        this.appendDutyLog({
          level: 'INFO',
          module: 'DUTY_TASK',
          event: 'DUTY_AUTOSTART_RESUME_CHANNEL_OK',
          channelId: code,
          message: `[值守恢复] 渠道「${code}」值守已自动恢复`,
          details: `渠道: ${code} | 状态: RUNNING`,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        failed.push({ channelCode: code, error: msg });
        this.appendDutyLog({
          level: 'WARN',
          module: 'DUTY_TASK',
          event: 'DUTY_AUTOSTART_RESUME_CHANNEL_FAILED',
          channelId: code,
          message: `[值守恢复] 渠道「${code}」自动恢复失败，已跳过: ${msg}`,
          details: err instanceof Error ? err.stack ?? msg : msg,
        });
      }
    }

    this.appendDutyLog({
      level: failed.length > 0 ? 'WARN' : 'INFO',
      module: 'DUTY_TASK',
      event: 'DUTY_AUTOSTART_RESUME_DONE',
      message: `[值守恢复] 自恢复流程完成: 成功 ${resumed.length} 个${failed.length > 0 ? `，失败 ${failed.length} 个（${failed.map((f) => `${f.channelCode}: ${f.error}`).join('；')}）` : ''}`,
      details: `成功: ${resumed.join(', ') || '无'} | 失败: ${failed.map((f) => f.channelCode).join(', ') || '无'}`,
    });

    // 恢复结束按实际结果刷新清单：失败渠道不再留在清单里反复重试，下次启停重新落盘
    this.persistDutyAutostart();
    return { resumed, failed };
  }

  public registerRunner(runner: ChannelDutyRunner): void {
    if (typeof runner.setConfirmImportEnabled === 'function') {
      runner.setConfirmImportEnabled(this.confirmImportEnabled);
    }
    if (typeof runner.setSessionLostHandler === 'function') {
      runner.setSessionLostHandler(() => {
        void this.handleRunnerSessionLost(runner);
      });
    }
    this.runners.set(runner.channelCode.toUpperCase(), runner);
    this.channelStates.set(runner.channelCode.toUpperCase(), {
      channelCode: runner.channelCode.toUpperCase(),
      status: 'STOPPED',
    });
  }

  /**
   * 渠道执行器底层会话失联（浏览器窗口被用户关闭或崩溃）回调处理：
   * 1. 查找共享该 Runner 实例的所有渠道代号（主渠道及别名渠道）；
   * 2. 将正在运行的关联渠道安全标记为 DEGRADED，释放失活状态；
   * 3. 立即向中台重新上报存活值守目标，避免中台继续向失活工位下发任务。
   */
  public async handleRunnerSessionLost(runner: ChannelDutyRunner): Promise<void> {
    const affectedCodes: string[] = [];
    for (const [code, r] of this.runners.entries()) {
      if (r === runner) {
        affectedCodes.push(code);
      }
    }

    const degradedChannels: string[] = [];
    for (const code of affectedCodes) {
      if (this.isChannelDutyOn(code)) {
        this.channelStates.set(code, {
          channelCode: code,
          status: 'DEGRADED',
          error: '浏览器会话或页面已意外关闭，请重新启动值守',
        });
        degradedChannels.push(code);
      }
    }

    if (degradedChannels.length > 0) {
      this.appendDutyLog({
        level: 'WARN',
        module: 'DUTY_TASK',
        event: 'DUTY_RUNNER_SESSION_LOST',
        taskActionStage: 'execute',
        channelId: runner.channelCode,
        message: `[会话中断] 渠道执行器「${runner.channelCode}」浏览器窗口或页面已关闭，关联渠道「${degradedChannels.join('、')}」已降级为 DEGRADED`,
        details: `关联渠道: ${degradedChannels.join(', ')} | 请在控制面板中重新启动值守以唤起浏览器窗口`,
      });

      // 关键修复：立即向中台同步真实有效值守目标，不等 60s 心跳，防止中台继续向失活工位下发任务
      const remainingCodes = this.getActiveChannelCodes();
      const identity = this.stationCoordinator.getIdentity();
      if (identity?.stationId) {
        try {
          await this.stationCoordinator.reportActualState(remainingCodes, remainingCodes.length === 0);
        } catch {
          // 忽略上报异常，依赖后续心跳自愈
        }
      }
    }
  }

  /**
   * 注册渠道别名：将别名渠道路由至已有 Runner 实例（共享同一浏览器值守会话），
   * 别名渠道是主渠道的派生值守状态：不提供独立启动/停止入口，
   * 由主渠道启停时按分流开关联动置位，用于接受后台按渠道下发的任务与工位目标上报
   */
  public registerRunnerAlias(aliasCode: string, runner: ChannelDutyRunner): void {
    const code = aliasCode.trim().toUpperCase();
    if (!code) {
      throw new Error('渠道别名 aliasCode 不能为空');
    }
    this.runners.set(code, runner);
    this.channelStates.set(code, {
      channelCode: code,
      status: 'STOPPED',
    });
    this.aliasToPrimary.set(code, runner.channelCode.trim().toUpperCase());
  }

  public getCoordinatorStatus(): DutyCoordinatorStatus {
    return this.coordinatorStatus;
  }

  /**
   * 检查指定渠道是否正在执行自动化值守
   */
  public isChannelActive(channelCode: string): boolean {
    const code = (channelCode || '').trim().toUpperCase();
    const runner = this.runners.get(code);
    if (runner && runner.isRunning()) {
      return true;
    }
    const state = this.channelStates.get(code);
    return state?.status === 'RUNNING' || state?.status === 'STARTING';
  }

  public getChannelDutyStatus(): Record<string, ChannelDutyInfo> {
    const result: Record<string, ChannelDutyInfo> = {};
    for (const [code, info] of this.channelStates.entries()) {
      result[code] = { ...info };
    }
    return result;
  }

  public getStationIdentity(): StationIdentity | null {
    return this.stationCoordinator.getIdentity();
  }

  public getRecentDutyLogs(sinceTime = 0): SystemLogEntry[] {
    if (sinceTime <= 0) return [...this.recentLogs];
    return this.recentLogs.filter((l) => l.createdAt >= sinceTime);
  }

  public appendDutyLogDirect(entry: SystemLogEntry): void {
    const existingIndex = this.recentLogs.findIndex((l) => l.id === entry.id);
    if (existingIndex >= 0) {
      this.recentLogs[existingIndex] = entry;
      return;
    }

    this.recentLogs.push(entry);
    if (this.recentLogs.length > this.MAX_LOGS) {
      this.recentLogs.splice(0, this.recentLogs.length - this.MAX_LOGS);
    }
  }

  public appendDutyLog(
    entryPartial: Omit<SystemLogEntry, 'id' | 'timestamp' | 'createdAt'>
  ): SystemLogEntry {
    const entry = logger.track(entryPartial.event || 'DUTY_LOG', {
      module: entryPartial.module || 'DUTY_TASK',
      level: entryPartial.level,
      message: entryPartial.message,
      channelId: entryPartial.channelId,
      orderNo: entryPartial.orderNo,
      durationMs: entryPartial.durationMs,
      details: entryPartial.details,
      meta: entryPartial.meta,
      taskId: entryPartial.taskId,
      msgType: entryPartial.msgType,
      taskActionStage: entryPartial.taskActionStage,
      taskStatus: entryPartial.taskStatus,
      taskResult: entryPartial.taskResult,
      apiUrl: entryPartial.apiUrl,
      apiMethod: entryPartial.apiMethod,
      apiParams: entryPartial.apiParams,
      apiResponse: entryPartial.apiResponse,
      httpStatus: entryPartial.httpStatus,
    });

    return entry;
  }

  private getActiveRunners(): ChannelDutyRunner[] {
    // 按实例去重：别名渠道与主渠道共享同一 Runner，避免重复计数与重复停止
    const unique = new Set<ChannelDutyRunner>();
    for (const runner of this.runners.values()) {
      if (runner.isRunning()) unique.add(runner);
    }
    return Array.from(unique);
  }

  private getActiveChannelCodes(): string[] {
    // 从值守开关状态派生活跃渠道（含别名渠道），作为工位上报的唯一可信来源
    const codes: string[] = [];
    for (const [code] of this.channelStates) {
      if (this.isChannelDutyOn(code)) {
        codes.push(code);
      }
    }
    return codes;
  }

  /**
   * 主渠道启动成功后联动激活其别名渠道派生态（当前触发信号：商旅分流开关）。
   * 返回被联动激活的别名渠道码列表（未激活返回空数组）。
   */
  private linkAliasChannelsForPrimary(primaryCode: string): string[] {
    const linked: string[] = [];
    if (!this.meituanBizSplitEnabled) {
      return linked;
    }
    for (const [alias, primary] of this.aliasToPrimary) {
      if (primary !== primaryCode) continue;
      this.channelStates.set(alias, {
        channelCode: alias,
        status: 'RUNNING',
        lastStartedAt: Date.now(),
      });
      linked.push(alias);
      this.appendDutyLog({
        level: 'INFO',
        module: 'DUTY_TASK',
        channelId: alias,
        message: `[值守联动] 渠道「${alias}」随主渠道「${primaryCode}」联动激活（商旅分流开启，工位上报双目标，接受后台按渠道下发任务）`,
        details: `主渠道: ${primaryCode} | 派生渠道: ${alias} | 状态: RUNNING`,
      });
    }
    return linked;
  }

  /**
   * 主渠道停止时无条件连带清理其全部别名渠道派生态。
   * 返回被连带停止的别名渠道码列表（原本不在运行态的不计入）。
   */
  private stopAliasChannelsForPrimary(primaryCode: string): string[] {
    const stopped: string[] = [];
    for (const [alias, primary] of this.aliasToPrimary) {
      if (primary !== primaryCode) continue;
      const wasOn = this.isChannelDutyOn(alias);
      this.channelStates.set(alias, {
        channelCode: alias,
        status: 'STOPPED',
      });
      if (wasOn) {
        stopped.push(alias);
        this.appendDutyLog({
          level: 'INFO',
          module: 'DUTY_TASK',
          channelId: alias,
          message: `[值守联动] 渠道「${alias}」随主渠道「${primaryCode}」联动停止（派生值守状态清理）`,
          details: `主渠道: ${primaryCode} | 派生渠道: ${alias} | 状态: STOPPED`,
        });
      }
    }
    return stopped;
  }

  /**
   * 渠道值守开关是否已开启（含启动过渡态 STARTING）。
   * 与 Runner 存活语义 (isChannelActive) 分离：共享 Runner 存活不代表该渠道开关已开。
   */
  private isChannelDutyOn(channelCode: string): boolean {
    const status = this.channelStates.get(channelCode)?.status;
    return status === 'RUNNING' || status === 'STARTING';
  }

  /**
   * P3：注册异常事件处理器（主进程启动时由 electron/main.ts 接线真实诊断工作流）。
   * incident 携带调度器标注的失败阶段与副作用状态（设计 7.1）；页面同一性由
   * observePage 在同一互斥区间内立即观察保证，导航级 pageEpoch 追踪属 P4 弹窗处置阶段。
   */
  public registerIncidentHandler(handler: DutyIncidentHandler | null): void {
    this.incidentHandler = handler;
  }

  /**
   * 启动指定渠道值守。
   * 别名渠道（如 MEITUANBIZ）是主渠道的派生值守状态，不提供独立启动入口：
   * 由主渠道启动时按商旅分流开关联动激活，共享同一浏览器会话并接受后台按渠道下发的任务。
   */
  public async startDuty(channelCode: string): Promise<DesktopOperationResult> {
    const code = (channelCode || '').trim().toUpperCase();
    const runner = this.runners.get(code);
    if (!runner) {
      throw new Error(`暂不支持渠道「${code}」自动化值守`);
    }

    const aliasPrimary = this.aliasToPrimary.get(code);
    if (aliasPrimary) {
      throw new Error(
        `渠道「${code}」为渠道「${aliasPrimary}」的共享值守别名，不提供独立值守启动，请启动主渠道「${aliasPrimary}」值守`
      );
    }

    if (hotelCollectionEngine.isChannelActive(channelCode)) {
      throw new Error(
        `渠道「${channelCode}」当前正在执行自动化采集作业（门店或产品采集），请等待采集完成后再开启值守。`
      );
    }

    const runnerAlive = typeof runner.isSessionAlive === 'function' ? runner.isSessionAlive() : runner.isRunning();
    if (this.isChannelDutyOn(code) && runnerAlive) {
      return { success: true };
    }

    // 僵尸态自愈：若状态显示运行中但底层会话已死亡，先行安全停止并清理遗留句柄
    if (!runnerAlive && runner.isRunning()) {
      await runner.stop().catch(() => {});
    }

    this.channelStates.set(code, {
      channelCode: code,
      status: 'STARTING' as ChannelDutyStatus,
      lastStartedAt: Date.now(),
    });

    try {
      // 1. 优先启动渠道自动化执行器 (唤起前台 Playwright 窗口 / 导航)；共享 Runner 已在运行时直接复用会话
      const sharedSession = runner.isRunning() && (typeof runner.isSessionAlive === 'function' ? runner.isSessionAlive() : true);
      if (!sharedSession) {
        await runner.start();
      }

      this.channelStates.set(code, {
        channelCode: code,
        status: 'RUNNING',
        lastStartedAt: Date.now(),
      });

      // 主渠道启动成功：商旅分流开启时联动激活别名渠道派生态（工位上报双目标，接受后台按渠道下发的任务）
      this.linkAliasChannelsForPrimary(code);

      this.appendDutyLog({
        level: 'PLAYWRIGHT',
        module: 'DUTY_TASK',
        event: 'PLAYWRIGHT_WORKER_START',
        channelId: code,
        taskActionStage: "execute",
        message: sharedSession
          ? `[值守启动] 渠道「${code}」复用已运行的共享浏览器值守会话 (渠道「${runner.channelCode}」)`
          : `[值守启动] 渠道「${code}」可视化前台浏览器窗口已唤起，进入订单自动化值守监听`,
        details: `渠道: ${code} | 状态: RUNNING | 监听目标: ${(runner as unknown as { targetUrl?: string })?.targetUrl || code}`,
      });

      // 2. 建立中台工位身份并启动心跳
      try {
        await this.stationCoordinator.ensureIdentity();
        await this.stationCoordinator.reportActualState(this.getActiveChannelCodes());
        this.stationCoordinator.startHeartbeat(() => this.getActiveChannelCodes());
      } catch (stationErr) {
        const msg = stationErr instanceof Error ? stationErr.message : String(stationErr);
        this.appendDutyLog({
          level: 'WARN',
          module: 'DUTY_TASK',
          event: 'DUTY_ACTUAL_STATE_REPORT',
          channelId: code,
          taskActionStage: "report",
          message: `[中台协同] 渠道「${code}」前台浏览器已启动，中台工位申请中: ${msg}`,
          details: `若未完成文旅平台登录授权，请在登录界面完成登录，工位将在后台自愈激活`,
        });
      }

      // 3. 激活认领调度循环 (具备自愈重试与工位后置绑定能力)
      this.ensureClaimLoop();

      // 4. 关键修复：启动/重启即时主动巡检补偿 (Bootstrap Immediate Collect)，无需干等中台定时器
      void this.runBootstrapCollect(code);

      return { success: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.channelStates.set(code, {
        channelCode: code,
        status: 'DEGRADED',
        error: msg,
      });
      this.appendDutyLog({
        level: 'ERROR',
        module: 'DUTY_TASK',
        event: 'DUTY_TASK_EXECUTE_FAILED',
        channelId: code,
        message: `[值守失败] 渠道「${code}」值守启动异常: ${msg}`,
        details: msg,
      });
      throw err;
    }
  }

  /**
   * 停止指定渠道值守。
   * 别名渠道为派生状态无独立停止入口；停止主渠道时无条件连带清理其全部别名渠道派生态。
   */
  public async stopDuty(channelCode: string): Promise<DesktopOperationResult> {
    const code = (channelCode || '').trim().toUpperCase();
    const runner = this.runners.get(code);
    if (!runner) {
      throw new Error(`未知渠道「${code}」`);
    }

    const aliasPrimary = this.aliasToPrimary.get(code);
    if (aliasPrimary) {
      throw new Error(
        `渠道「${code}」为渠道「${aliasPrimary}」的共享值守别名，不提供独立值守停止，请停止主渠道「${aliasPrimary}」值守`
      );
    }

    this.channelStates.set(code, {
      channelCode: code,
      status: 'STOPPED',
    });

    // 派生清理：主渠道停止时，其别名渠道派生态无条件一并停止（无论分流开关当前取值）
    const stoppedAliases = this.stopAliasChannelsForPrimary(code);

    this.appendDutyLog({
      level: 'INFO',
      module: 'DUTY_TASK',
      channelId: code,
      message: `[值守停止] 渠道「${code}」值守已安全终止${stoppedAliases.length > 0 ? `（连带停止派生渠道: ${stoppedAliases.join('、')}）` : ''}`,
      details: `渠道: ${code} | 状态: STOPPED`,
    });

    // 共享同一 Runner 的其他渠道仍在值守时，保留浏览器会话，仅更新工位上报的值守目标
    const runnerStillShared = this.getActiveChannelCodes().some((c) => this.runners.get(c) === runner);
    if (!runnerStillShared) {
      await runner.stop();
    }

    // 等待执行器停止期间可能有其它渠道完成 startDuty 重启值守：
    // 必须基于恢复后的真实剩余渠道决策，按陈旧空快照误置 stopSignal 会杀死新启动的认领循环
    const remainingChannels = this.getActiveChannelCodes();

    if (remainingChannels.length === 0) {
      this.coordinatorStatus = 'STOPPED';
      this.stopSignal = true;
      this.stationCoordinator.stopHeartbeat();
      if (this.stationCoordinator.getIdentity()) {
        await this.stationCoordinator.reportActualState([], true);
      }
    } else if (this.stationCoordinator.getIdentity()) {
      await this.stationCoordinator.reportActualState(remainingChannels);
    }

    return { success: true };
  }

  /**
   * 一键停止所有渠道值守与后台调度引擎，向中台发送工位离线报文，彻底释放所有资源
   */
  public async stopAllDuty(): Promise<DesktopOperationResult> {
    // 1. 设置 stopSignal = true 阻断长轮询任务认领
    this.stopSignal = true;

    // 2. 清除心跳定时器
    this.stationCoordinator.stopHeartbeat();

    // 3. 安全停止所有当前激活的渠道 Runner
    const activeRunners = this.getActiveRunners();
    await Promise.allSettled(
      activeRunners.map(async (runner) => {
        const code = runner.channelCode.toUpperCase();
        try {
          await runner.stop();
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          this.appendDutyLog({
            level: 'WARN',
            event: 'DUTY_RUNNER_STOP_FAILED',
            taskActionStage: 'execute',
            channelId: code,
            message: `[值守调度] 停止渠道「${code}」值守异常: ${errMsg}`,
            details: err instanceof Error ? err.stack : errMsg,
          });
        } finally {
          this.channelStates.set(code, {
            channelCode: code,
            status: 'STOPPED',
          });
        }
      })
    );

    // 确保所有注册渠道状态均确认为 STOPPED
    for (const [code] of this.runners) {
      this.channelStates.set(code, {
        channelCode: code,
        status: 'STOPPED',
      });
    }

    // 4. 确切将 coordinatorStatus 置为 'STOPPED'
    this.coordinatorStatus = 'STOPPED';

    // 5. 向中台发送工位离线报文 (status: 'STOP', otaCollectionTargets: [])
    const station = this.stationCoordinator.getIdentity();
    if (station?.stationId) {
      try {
        await this.stationCoordinator.reportActualState([], true);
      } catch (reportErr) {
        const errMsg = reportErr instanceof Error ? reportErr.message : String(reportErr);
        this.appendDutyLog({
          level: 'WARN',
          event: 'DUTY_ACTUAL_STATE_REPORT_FAILED',
          taskActionStage: 'report',
          message: `[值守调度] 离线状态上报异常: ${errMsg}`,
          details: reportErr instanceof Error ? reportErr.stack : errMsg,
        });
      }
    }

    // 6. 记录结构化系统停止日志
    this.appendDutyLog({
      level: 'INFO',
      module: 'DUTY_TASK',
      event: 'DUTY_STOP_ALL',
      taskActionStage: "execute",
      message: '[值守终止] 全局值守已安全终止，所有渠道自动化监听与心跳均已清退',
      details: `停止渠道数: ${activeRunners.length} | 工位: ${station?.stationId || '未分配'} | 状态: STOPPED`,
    });

    return { success: true };
  }

  private ensureClaimLoop(): void {
    // 无条件清除停止信号必须先于存活守卫：快速「停止→重启」时，旧循环可能仍挂在
    // 认领长轮询 (CLAIM_LONG_POLL) 中未退出，此时守卫早退若保留 stopSignal=true，
    // 旧循环醒来即静默退出，值守将永久失去任务认领调度（界面与心跳仍显示运行中）
    this.stopSignal = false;
    if (this.isClaimingLoopRunning) return;
    this.isClaimingLoopRunning = true;
    void this.runClaimLoop();
  }

  /**
   * 统一拒单辅助方法：构造标准失败回执、记录结构化审计日志并提交中台
   */
  public async rejectClaimedTask(
    task: DutyClaimedTask,
    stationId: string,
    errorCode: string,
    errorMessage: string,
    logTag: string,
    customStage: SystemLogEntry['taskActionStage'] = 'result',
    customRetryable = false,
    options?: {
      event?: SystemLogEntry['event'];
      level?: SystemLogEntry['level'];
      channelId?: string;
      orderId?: string;
      orderNo?: string;
    }
  ): Promise<DutyTaskResultPayload> {
    const isConfirmIntercept = errorCode === 'CONFIRM_IMPORT_DISABLED';
    const event =
      options?.event ?? (isConfirmIntercept ? 'DUTY_TASK_CONFIRM_IMPORT_INTERCEPTED' : 'DUTY_TASK_EXECUTE_FAILED');
    const level = options?.level ?? (isConfirmIntercept ? 'WARN' : 'ERROR');

    const rejectPayload = buildTaskResultPayload(task, stationId, {
      status: 'FAIL',
      errorCode,
      errorMessage,
      retryable: customRetryable,
    });

    const resolvedOrderNo = options?.orderId ?? options?.orderNo;

    this.appendDutyLog({
      level,
      module: 'DUTY_TASK',
      event,
      taskActionStage: customStage,
      msgType: task.msgType,
      taskId: task.id,
      taskStatus: 'FAILED',
      ...(options?.channelId ? { channelId: options.channelId } : {}),
      ...(resolvedOrderNo ? { orderNo: resolvedOrderNo } : {}),
      apiUrl: `/toolkit/toolbox/tasks/${task.id}/result`,
      apiMethod: 'PUT',
      apiParams: rejectPayload,
      message: `[${logTag}] ${errorMessage} (ID: ${task.id})`,
      details: errorMessage,
    });

    try {
      await submitDutyTaskResult(task.id, rejectPayload);
    } catch (submitErr) {
      const submitErrMsg = submitErr instanceof Error ? submitErr.message : String(submitErr);
      this.appendDutyLog({
        level: 'ERROR',
        module: 'DUTY_TASK',
        event: 'DUTY_TASK_RESULT_SUBMIT_FAILED',
        taskActionStage: customStage,
        msgType: task.msgType,
        taskId: task.id,
        taskStatus: 'FAILED',
        ...(options?.channelId ? { channelId: options.channelId } : {}),
        ...(resolvedOrderNo ? { orderNo: resolvedOrderNo } : {}),
        apiUrl: `/toolkit/toolbox/tasks/${task.id}/result`,
        apiMethod: 'PUT',
        apiParams: rejectPayload,
        apiResponse: { error: submitErrMsg },
        message: `[回执提交失败] 任务 ${task.msgType} 异常回执提交中台失败: ${submitErrMsg} (ID: ${task.id})`,
        details: submitErrMsg,
      });
      throw submitErr;
    }
    return rejectPayload;
  }

  /**
   * 任务前置协议校验与上下文解析逻辑：Fail-Fast 阻断非法报文并向中台如实报告
   */
  public async validateAndParseClaimedTask(
    task: DutyClaimedTask,
    stationId: string
  ): Promise<ParsedDutyTaskContext | null> {
    // 1. 基础报文结构合规性校验 (Fail-Fast 阻断，向中台如实报告协议违规)
    if (task.businessType !== 'OTA_MIGRATION') {
      const failureMsg = `中台任务 businessType 必须为 OTA_MIGRATION (实际: ${task.businessType || '-'})`;
      await this.rejectClaimedTask(task, stationId, 'TASK_PAYLOAD_INVALID', failureMsg, '任务协议校验失败');
      return null;
    }

    if (!task.businessId || !String(task.businessId).trim()) {
      const failureMsg = '中台任务缺失有效的 businessId 业务标识';
      await this.rejectClaimedTask(task, stationId, 'TASK_PAYLOAD_INVALID', failureMsg, '任务协议校验失败');
      return null;
    }

    // 校验任务消息类型是否在客户端执行器支持范围内（前置 Fail-Fast，避免进入无意义重试）
    if (!isSupportedDutyTaskType(task.msgType)) {
      const failureMsg = `不支持的任务消息类型: ${task.msgType}`;
      await this.rejectClaimedTask(task, stationId, 'TASK_TYPE_UNSUPPORTED', failureMsg, '不支持的任务类型');
      return null;
    }

    // 解码与校验中台下发任务的上下文载荷
    let parsedContext: ParsedDutyTaskContext;
    try {
      parsedContext = parseDutyTaskContext(task);
    } catch (decodeErr) {
      const failureMsg = `任务 data 解码校验失败: ${decodeErr instanceof Error ? decodeErr.message : String(decodeErr)}`;
      await this.rejectClaimedTask(task, stationId, 'TASK_PAYLOAD_INVALID', failureMsg, '任务载荷解析失败');
      return null;
    }

    if (!parsedContext.channelCode) {
      const failureMsg = '任务载荷缺失目标渠道代号 (channelCode)';
      await this.rejectClaimedTask(task, stationId, 'MISSING_CHANNEL_CODE', failureMsg, '任务缺失渠道');
      return null;
    }

    return parsedContext;
  }

  /**
   * 纯函数：将订单列表映射为标准下游中台任务创建项清单（OTA_CANCEL_ORDER 或 OTA_IMPORT_ORDER）
   */
  public buildDownstreamCreationItems(
    targetChannel: string,
    orders: Array<{ orderId: string; hotelId?: string; cancelOrder?: boolean }>
  ): DutyTaskCreationBatch['items'] {
    const channelCode = targetChannel.toLowerCase();
    return orders.map((o) => {
      if (o.cancelOrder) {
        return {
          msgType: 'OTA_CANCEL_ORDER',
          businessType: 'OTA_MIGRATION',
          businessId: o.orderId,
          data: {
            channelCode: targetChannel.toUpperCase(),
            reason: '待处理取消订单',
          },
        };
      } else {
        return {
          msgType: 'OTA_IMPORT_ORDER',
          businessType: 'OTA_MIGRATION',
          businessId: o.orderId,
          unitId: o.hotelId || undefined,
          data: {
            channel: channelCode,
            extUnitCode: o.hotelId || '',
            orders: [
              {
                otaOrderId: o.orderId,
                otaChannel: targetChannel.toUpperCase(),
              },
            ],
          },
        };
      }
    });
  }

  /**
   * 启动/重启即时主动巡检补偿 (Bootstrap Immediate Collect)
   * 解决客户“断网或关浏览器重启后没有唤起采集定时任务”的被动等待痛点：
   * 在渠道执行器启动就绪且向中台成功上报 RUNNING 状态后，立即主动调度一轮订单巡检，
   * 发现订单直接复用下游入单创建机制，无需干等中台定时调度周期。
   */
  public async runBootstrapCollect(primaryCode: string): Promise<void> {
    const code = primaryCode.trim().toUpperCase();
    const runner = this.runners.get(code);
    if (!runner || !runner.isRunning()) {
      return;
    }

    const targetChannels = [code];
    if (code === 'MEITUAN' && this.meituanBizSplitEnabled) {
      targetChannels.push('MEITUANBIZ');
    }

    const identity = this.stationCoordinator.getIdentity();
    if (!identity?.stationId) {
      return;
    }

    for (const channelCode of targetChannels) {
      if (!this.isChannelDutyOn(channelCode)) {
        continue;
      }
      try {
        this.appendDutyLog({
          level: 'PLAYWRIGHT',
          module: 'DUTY_TASK',
          event: 'DUTY_BOOTSTRAP_COLLECT_START',
          taskActionStage: 'execute',
          channelId: channelCode,
          message: `[即时巡检] 渠道「${channelCode}」启动完成，正在执行首轮主动订单巡检...`,
        });

        const unhandledOrders = await runner.collectUnhandledOrders(
          undefined,
          (entry) => this.appendDutyLog(entry),
          channelCode
        );

        if (unhandledOrders.length === 0) {
          this.appendDutyLog({
            level: 'INFO',
            module: 'DUTY_TASK',
            event: 'DUTY_BOOTSTRAP_COLLECT_SUCCESS',
            taskActionStage: 'result',
            channelId: channelCode,
            message: `[即时巡检] 渠道「${channelCode}」首轮巡检完成，暂无待确认订单`,
          });
          continue;
        }

        const creationItems = this.buildDownstreamCreationItems(channelCode, unhandledOrders);
        await createDutyTasks({
          stationId: identity.stationId,
          appId: identity.appId,
          items: creationItems,
        });

        this.appendDutyLog({
          level: 'SUCCESS',
          module: 'DUTY_TASK',
          event: 'DUTY_BOOTSTRAP_COLLECT_SUCCESS',
          taskActionStage: 'result',
          channelId: channelCode,
          message: `[即时巡检] 渠道「${channelCode}」首轮巡检完成，发现 ${unhandledOrders.length} 笔待处理订单并已成功创建入单任务`,
          details: `订单号清单: ${unhandledOrders.map((o) => o.orderId).join(', ')}`,
        });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        this.appendDutyLog({
          level: 'WARN',
          module: 'DUTY_TASK',
          event: 'DUTY_BOOTSTRAP_COLLECT_FAILED',
          taskActionStage: 'execute',
          channelId: channelCode,
          message: `[即时巡检] 渠道「${channelCode}」首轮巡检异常: ${errMsg}`,
          details: errMsg,
        });
      }
    }
  }

  /**
   * 响应渲染层网络恢复或休眠唤醒事件，立即向中台同步工位状态，消除 60s 心跳盲区
   */
  public async handleHostActive(): Promise<void> {
    const activeCodes = this.getActiveChannelCodes();
    if (activeCodes.length === 0) return;
    const identity = this.stationCoordinator.getIdentity();
    if (!identity?.stationId) return;

    try {
      await this.stationCoordinator.reportActualState(activeCodes);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.appendDutyLog({
        level: 'WARN',
        module: 'DUTY_TASK',
        event: 'DUTY_ACTUAL_STATE_REPORT',
        message: `[网络恢复上报] 主机网络恢复或唤醒，工位状态即时同步异常: ${errMsg}`,
        details: errMsg,
      });
    }
  }

  /**
   * 采集任务下游任务派发逻辑：处理 OTA_COLLECT_ORDER 成功后的订单映射、createDutyTasks、日志与异常降级
   */
  public async dispatchDownstreamTasks(
    task: DutyClaimedTask,
    identity: StationIdentity,
    targetChannel: string,
    execRes: DutyTaskExecutionResult,
    taskLogger: DutyTaskLogger,
    currentPayload: DutyTaskResultPayload
  ): Promise<DutyTaskResultPayload> {
    if (task.msgType !== 'OTA_COLLECT_ORDER' || execRes.status !== 'SUCCEEDED' || !execRes.result?.orders) {
      return currentPayload;
    }

    const orders = execRes.result.orders as Array<{ orderId: string; hotelId?: string; cancelOrder?: boolean }>;
    if (orders.length === 0) {
      return currentPayload;
    }

    try {
      const creationItems = this.buildDownstreamCreationItems(targetChannel, orders);

      await createDutyTasks({
        stationId: identity.stationId,
        appId: identity.appId,
        items: creationItems,
      });

      taskLogger.log({
        level: 'INFO',
        event: 'DUTY_TASK_CREATE_DOWNSTREAM',
        taskActionStage: 'downstream-create',
        apiUrl: '/toolkit/toolbox/tasks',
        apiMethod: 'POST',
        apiParams: {
          stationId: identity.stationId,
          appId: identity.appId,
          items: creationItems,
        },
        apiResponse: { success: true, count: orders.length },
        message: `[下游派发 downstream-create] 发现 ${orders.length} 个订单，已批量创建下游中台处理任务`,
        details: `订单列表: ${orders.map((o) => `${o.orderId}(${o.cancelOrder ? '退单' : '入单'})`).join(', ')}`,
      });

      return currentPayload;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      taskLogger.log({
        level: 'ERROR',
        event: 'DUTY_TASK_CREATE_DOWNSTREAM',
        taskActionStage: 'downstream-create',
        apiUrl: '/toolkit/toolbox/tasks',
        apiMethod: 'POST',
        apiParams: {
          stationId: identity.stationId,
          appId: identity.appId,
          count: orders.length,
        },
        apiResponse: { error: errMsg },
        message: `[下游派发失败 downstream-create] 创建下游订单处理任务异常: ${errMsg}`,
        details: errMsg,
      });

      // Fail-Fast 刚性约束：下游任务创建失败绝不能向中台虚报成功，转为失败回执并标明可重试
      return buildTaskResultPayload(task, identity.stationId, {
        status: 'FAIL',
        errorCode: 'DOWNSTREAM_CREATION_FAILED',
        errorMessage: `下游订单处理任务创建失败: ${errMsg}`,
        retryable: true,
        result: execRes.result,
      });
    }
  }

  /**
   * 单任务执行与回执主干方法：驱动认领、前置校验、执行器调度、下游派发及结果回执提交
   */
  public async processClaimedTask(task: DutyClaimedTask, identity: StationIdentity): Promise<void> {
    const parsedContext = await this.validateAndParseClaimedTask(task, identity.stationId);
    if (!parsedContext) {
      return;
    }

    const targetChannel = parsedContext.channelCode!;
    const taskOrderId = parsedContext.orderId;
    const taskLogger = createTaskLogger(
      task,
      { channelCode: targetChannel, orderId: taskOrderId },
      (entry) => this.appendDutyLog(entry)
    );

    // 1. 任务认领日志 (CLAIM)
    taskLogger.log({
      level: 'INFO',
      event: 'DUTY_TASK_CLAIM',
      taskActionStage: 'claim',
      taskStatus: 'PROCESSING',
      apiUrl: '/toolkit/toolbox/task-claims',
      apiMethod: 'POST',
      apiParams: {
        stationId: identity.stationId,
        appId: identity.appId,
        direction: 'INBOUND',
      },
      apiResponse: task,
      httpStatus: 200,
      message: `[任务认领 claim] 任务类型: ${task.msgType} (ID: ${task.id})`,
      details: `业务标识: ${task.businessId || '-'} | 所属渠道: ${targetChannel} | 工位: ${identity.stationId}${
        taskOrderId ? ` | 订单号: ${taskOrderId}` : ''
      }`,
    });

    // 开发调试保护：若关闭确认号回填开关，拦截 OTA_CONFIRM_IMPORT 任务，避免误在渠道后台接单确认
    if (task.msgType === 'OTA_CONFIRM_IMPORT' && !this.confirmImportEnabled) {
      const failureMsg = '已关闭订单确认号回填开关，系统已拦截确认号回填与接单操作（开发调试保护模式）';
      await this.rejectClaimedTask(
        task,
        identity.stationId,
        'CONFIRM_IMPORT_DISABLED',
        failureMsg,
        '回填拦截',
        'result',
        false,
        { channelId: targetChannel, orderId: taskOrderId }
      );
      return;
    }

    const runner = this.runners.get(targetChannel);
    // 共享 Runner 场景：Runner 存活不等于该渠道开关已开启，必须同时校验渠道值守状态，
    // 避免已关闭渠道的滞留任务被其他共享渠道的会话代执行
    const channelDutyOn = this.channelStates.get(targetChannel)?.status === 'RUNNING';
    if (!runner || !runner.isRunning() || !channelDutyOn) {
      const failureMsg = `渠道「${targetChannel}」当前未在运行状态`;
      const isCollect = task.msgType === 'OTA_COLLECT_ORDER';
      await this.rejectClaimedTask(
        task,
        identity.stationId,
        'TASK_ROUTE_UNAVAILABLE',
        failureMsg,
        '渠道未就绪',
        'result',
        !isCollect,
        { channelId: targetChannel, orderId: taskOrderId }
      );
      return;
    }

    // 检查渠道能力白名单：若渠道执行器明确声明不支持该任务类型，立即 Fail-Fast 拒单
    if (
      runner.supportedTaskTypes &&
      !runner.supportedTaskTypes.includes(task.msgType as import('./dutyContracts').SupportedDutyTaskType)
    ) {
      const failureMsg = `渠道「${targetChannel}」执行器暂不支持任务类型「${task.msgType}」`;
      await this.rejectClaimedTask(
        task,
        identity.stationId,
        'TASK_NOT_SUPPORTED_BY_CHANNEL',
        failureMsg,
        '能力不支持',
        'result',
        false,
        { channelId: targetChannel, orderId: taskOrderId }
      );
      return;
    }

    this.coordinatorStatus = 'EXECUTING';

    // 2. 任务执行开始日志 (EXECUTE)
    taskLogger.log({
      level: 'PLAYWRIGHT',
      event: 'DUTY_TASK_EXECUTE_START',
      taskActionStage: 'execute',
      taskStatus: 'PROCESSING',
      message: `[任务执行 execute] 正在执行 ${task.msgType} (ID: ${task.id})`,
      details: `执行渠道: ${targetChannel} | 业务主键: ${task.businessId || '-'}${
        taskOrderId ? ` | 订单号: ${taskOrderId}` : ''
      }`,
    });

    const startTime = Date.now();
    const execRes: DutyTaskExecutionResult = await runner.executeTask(task, (entry) => taskLogger.log(entry));
    const durationMs = Date.now() - startTime;

    // 2.5 P3 异常事件捕获（回执前缝隙）：仅失败任务；页面观察由处理器最先同步采集，
    //     诊断与通知异步旁路，不阻塞回执、不改变 SUCCESS/FAIL 契约
    if (execRes.status !== 'SUCCEEDED' && this.incidentHandler) {
      try {
        this.incidentHandler({
          task,
          channelCode: targetChannel,
          failurePhase: execRes.failedPhase || 'execute-task',
          errorCode: execRes.errorCode || 'TASK_EXECUTION_FAILED',
          errorMessage: execRes.errorMessage || '',
          retryable: execRes.retryable,
          sideEffectState: execRes.sideEffectState || 'unknown',
          orderNo: taskOrderId || null,
          apiFailure: execRes.apiFailure ?? null,
          observePage: async () => {
            try {
              return (await runner.observeActivePage?.()) ?? null;
            } catch {
              // 观察失败属证据缺失而非流程阻断：诊断工作流会如实记录「页面观察不可用」
              return null;
            }
          },
        });
      } catch (err) {
        this.appendDutyLog({
          level: 'WARN',
          event: 'AGENT_INCIDENT_CAPTURE_FAILED',
          message: `[异常捕获] 事件处理器构造失败，诊断已跳过 (ID: ${task.id})`,
          details: describeErrorMessage(err),
          channelId: targetChannel,
          orderNo: taskOrderId || undefined,
        });
      }
    }

    // 3. 任务执行完成与结果日志 (RESULT)
    const isSuccess = execRes.status === 'SUCCEEDED';
    const isRiskIntercepted = execRes.errorCode === 'RISK_VERIFICATION_REQUIRED';
    const wireStatus: DutyTaskWireStatus = isSuccess ? 'SUCCESS' : 'FAIL';
    const confirmationNo =
      isSuccess && execRes.result
        ? String(
            execRes.result.confirmationNo ||
              execRes.result.confirmNo ||
              execRes.result.confirmationNumber ||
              ''
          )
        : '';

    let resultPayload = buildTaskResultPayload(task, identity.stationId, {
      status: wireStatus,
      confirmationNo,
      result: execRes.result,
      errorCode: execRes.errorCode || (isSuccess ? undefined : 'TASK_EXECUTION_FAILED'),
      errorMessage: execRes.errorMessage,
      retryable: isSuccess
        ? undefined
        : typeof execRes.retryable === 'boolean'
          ? execRes.retryable
          : (isRiskIntercepted ? false : true),
    });

    if (isRiskIntercepted) {
      const channelLabel = resolveChannelMeta(targetChannel).name || targetChannel;
      taskLogger.log({
        level: 'WARN',
        event: 'DUTY_TASK_RISK_CONTROL_INTERCEPTED',
        taskActionStage: 'execute',
        message: `[风控拦截熔断] ${channelLabel}任务命中安全校验相关规则，已阻断自动重试`,
        details: `渠道: ${targetChannel} | ${execRes.errorMessage || '查看风控命中日志确认具体来源与内容'}`,
      });
    }

    taskLogger.log({
      level: isSuccess ? 'SUCCESS' : 'ERROR',
      event: isSuccess ? 'DUTY_TASK_EXECUTE_SUCCESS' : 'DUTY_TASK_EXECUTE_FAILED',
      taskActionStage: 'result',
      taskStatus: execRes.status,
      taskResult: execRes.result,
      durationMs,
      apiUrl: `/toolkit/toolbox/tasks/${task.id}/result`,
      apiMethod: 'PUT',
      apiParams: resultPayload,
      apiResponse: execRes.result,
      message: `[任务结果 result] 任务 ${task.msgType} 执行${isSuccess ? '成功' : '失败'} (ID: ${task.id})`,
      details: isSuccess
        ? `耗时: ${durationMs}ms | 状态: SUCCESS${execRes.result ? ` | 结果: ${JSON.stringify(execRes.result)}` : ''}`
        : `状态: FAIL | 错误代码: ${execRes.errorCode || '-'} | 错误信息: ${execRes.errorMessage || '未知异常'}`,
    });

    // 4. 下游任务派发
    resultPayload = await this.dispatchDownstreamTasks(
      task,
      identity,
      targetChannel,
      execRes,
      taskLogger,
      resultPayload
    );

    this.coordinatorStatus = 'REPORTING';
    try {
      await submitDutyTaskResult(task.id, resultPayload);
      const isResultSuccess = resultPayload.status === 'SUCCESS';
      taskLogger.log({
        level: isResultSuccess ? 'INFO' : 'ERROR',
        event: isResultSuccess ? 'DUTY_TASK_RESULT_SUBMIT' : 'DUTY_TASK_RESULT_SUBMIT_FAILED',
        taskActionStage: 'result',
        taskStatus: isResultSuccess ? 'SUCCEEDED' : 'FAILED',
        apiUrl: `/toolkit/toolbox/tasks/${task.id}/result`,
        apiMethod: 'PUT',
        apiParams: resultPayload,
        apiResponse: { success: isResultSuccess },
        httpStatus: 200,
        message: `[回执提交 RESULT] 任务 ${task.msgType} 执行结果已成功回执中台 (ID: ${task.id})`,
        details: `回执状态: ${resultPayload.status}${taskOrderId ? ` | 订单号: ${taskOrderId}` : ''}`,
      });
    } catch (submitErr) {
      const submitErrMsg = submitErr instanceof Error ? submitErr.message : String(submitErr);
      taskLogger.log({
        level: 'ERROR',
        event: 'DUTY_TASK_RESULT_SUBMIT_FAILED',
        taskActionStage: 'result',
        taskStatus: 'FAILED',
        apiUrl: `/toolkit/toolbox/tasks/${task.id}/result`,
        apiMethod: 'PUT',
        apiParams: resultPayload,
        apiResponse: { error: submitErrMsg },
        message: `[回执提交失败 RESULT] 任务 ${task.msgType} 回执中台失败: ${submitErrMsg} (ID: ${task.id})`,
        details: submitErrMsg,
      });
      throw submitErr;
    }

    this.coordinatorStatus = 'IDLE';
  }

  private async acquireStationIdentity(): Promise<StationIdentity | null> {
    try {
      const identity = await this.stationCoordinator.ensureIdentity();
      if (!this.stationCoordinator.isHeartbeatActive()) {
        void this.stationCoordinator.reportActualState(this.getActiveChannelCodes());
        this.stationCoordinator.startHeartbeat(() => this.getActiveChannelCodes());
      }
      return identity;
    } catch {
      this.coordinatorStatus = 'CLAIM_BACKOFF';
      return null;
    }
  }

  private async handleClaimLoopError(err: unknown): Promise<void> {
    if (!this.stopSignal && this.getActiveRunners().length > 0) {
      this.coordinatorStatus = 'CLAIM_BACKOFF';
    }
    const errMsg = describeErrorMessage(err);
    this.appendDutyLog({
      level: 'ERROR',
      module: 'DUTY_TASK',
      event: 'DUTY_TASK_CLAIM_LOOP_ERROR',
      taskActionStage: 'claim',
      message: `[任务调度异常] 任务调度认领与回执循环异常: ${errMsg}`,
      details:
        err instanceof Error
          ? `${err.stack ?? err.message}${describeErrorCauses(err)}`
          : '调度器已进入退避状态，将在 3 秒后自动重试',
    });
    if (this.stopSignal || this.getActiveRunners().length === 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, SYSTEM_TIMING.CLAIM_BACKOFF));
  }

  private async runClaimLoop(): Promise<void> {
    while (!this.stopSignal && this.getActiveRunners().length > 0) {
      try {
        const identity = await this.acquireStationIdentity();
        if (!identity || this.stopSignal || this.getActiveRunners().length === 0) {
          if (this.stopSignal || this.getActiveRunners().length === 0) break;
          await new Promise((resolve) => setTimeout(resolve, SYSTEM_TIMING.CLAIM_BACKOFF));
          continue;
        }

        this.coordinatorStatus = 'CLAIMING';
        const task = await claimDutyTask({ stationId: identity.stationId, appId: identity.appId, direction: 'INBOUND' });
        if (this.stopSignal || this.getActiveRunners().length === 0) break;
        if (!task) {
          this.coordinatorStatus = 'IDLE';
          const jitter = SYSTEM_TIMING.CLAIM_IDLE_JITTER_BASE + Math.floor(Math.random() * SYSTEM_TIMING.CLAIM_IDLE_JITTER_SPREAD);
          await new Promise((resolve) => setTimeout(resolve, jitter));
          continue;
        }

        await this.processClaimedTask(task, identity);
      } catch (err) {
        await this.handleClaimLoopError(err);
      }
    }
    this.isClaimingLoopRunning = false;
    const activeChannelCodes = this.getActiveChannelCodes();
    // 值守开关仍在开但已无存活执行器：属必须暴露的僵尸态，升级 WARN 提示人工介入
    const zombieDuty = !this.stopSignal && activeChannelCodes.length > 0;
    this.coordinatorStatus = 'STOPPED';
    this.appendDutyLog({
      level: zombieDuty ? 'WARN' : 'INFO',
      module: 'DUTY_TASK',
      event: 'DUTY_CLAIM_LOOP_EXITED',
      taskActionStage: 'claim',
      message: `[任务调度] 任务认领调度循环退出: ${
        zombieDuty
          ? '渠道值守仍在运行但执行器已失活，请检查浏览器会话'
          : this.stopSignal
            ? '值守已停止'
            : '已无运行中的渠道执行器'
      }`,
      details: `停止信号: ${this.stopSignal} | 值守开关渠道数: ${activeChannelCodes.length}`,
    });
  }
}

export const dutyOrchestrationEngine = new DutyOrchestrationEngine();
