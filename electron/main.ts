import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, clipboard, ipcMain, session, shell } from 'electron';
import { hotelCollectionEngine } from '../src/crawler/engine';
import { syncChromeSessionViaCDP } from '../src/crawler/profileSync';
import { dutyOrchestrationEngine } from '../src/crawler/duty/dutyOrchestrationEngine';
import { getOrRegisterStationIdentity } from '../src/crawler/duty/stationIdentity';
import { remarkTemplateManager } from '../src/crawler/duty/remarkTemplateManager';
import { closeAllBrowserSessions, closeChannelBrowserSessions } from '../src/crawler/browserManager';
import { logger } from '../src/services/logger';
import { getPlatformBaseUrl } from '../src/services/platformAuth';
import { PlatformApiTimeoutError } from '../src/services/platformApi';
import { findPlatformAppUpdateDescriptor, type PlatformUpdatePlatform } from '../src/services/platformUpdateApi';
import {
  initNodePlatformTokens,
  savePlatformTokenFile,
  clearPlatformTokenFile,
} from '../src/crawler/duty/platformTokenStore';
import { stationIdentityManager } from '../src/crawler/duty/stationIdentity';
import {
  saveTokensToStorage,
  clearTokensFromStorage,
  loadTokensFromStorage,
} from '../src/services/platformAuth';
import type {
  HotelCrawlRequest,
  HotelCrawlResult,
  ProductCrawlRequest,
  ProductCrawlResult,
} from '../src/crawler/types';
import type {
  DesktopOperationResult,
  PlatformAuthTokens,
  PlatformBridgeRequestOptions,
  PlatformBridgeResponse,
  SystemLogEntry,
} from '../src/types';
import type { ProductMappingProgressEvent } from '../src/types/agent';
import { loadProjectEnv } from '../src/config/envLoader';
import rendererServerConfig from '../src/config/rendererServer.json';
import { PROCESS_ENV_KEYS } from '../src/types/env';
import {
  DesktopUpdateService,
} from './desktopUpdateService';
import {
  loadUpdateSettings,
  saveUpdateSettings,
} from './updateSettingsStore';
import {
  AGENT_SETTING_KEYS,
  loadAgentSettings,
  saveAgentSettings,
} from './agentSettingsStore';
import { applyAgentUserSettings } from '../src/config/agentSettingsOverlay';
import type { EnvSource } from '../src/config/agentEnvReader';
import { isAgentLogPersistedAck, isProductMappingSnapshot, type AgentUserSettings } from '../src/types/agent';
import { agentTraceLedger } from '../src/agent/agentTraceLedger';
import { AgentTraceEmitter } from '../src/agent/agentTraceEmitter';
import { runProductMappingWorkflow } from '../src/agent/productMappingWorkflow';
import {
  resolveAgentModelConfig,
  readAgentFeatureSwitches,
} from '../src/config/agentModelConfig';
import { remoteAgentAiConfigProvider, hasUsableAccessToken } from '../src/config/remoteAgentModelConfig';
import { describeAgentAiConfigForLog } from '../src/services/agentAiConfigApi';
import { readAgentNotificationConfig, type AgentNotificationConfig } from '../src/config/agentNotificationConfig';
import { NotificationDeduplicator } from '../src/agent/notificationDeduplicator';
import {
  runExceptionDiagnosis,
  type IncidentCaptureInput,
} from '../src/agent/exceptionDiagnosisWorkflow';
import { MainLogPendingBuffer } from './mainLogPendingBuffer';
import { MainProcessLogFile, buildMainLogBanner } from './mainProcessLogFile';
import { describeErrorMessage } from '../src/utils/errorCauses';
import { randomIdSuffix } from '../src/utils/randomIdSuffix';
import type { AppUpdateState } from '../src/types/update';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let mainWindow: BrowserWindow | null = null;

const rendererAssetServerUrl = rendererServerConfig.url;

/**
 * 主进程日志启动缓冲：普通日志 50 条上限淘汰最旧；Agent 关键事件
 * （requiresCommitAck，设计 9.5）不进入淘汰路径，静默丢失会使提交确认永久等待。
 */
let mainLogBuffer = new MainLogPendingBuffer();
let desktopUpdateService: DesktopUpdateService | null = null;
/**
 * 主进程日志文件（IndexedDB 之外的独立兜底）：渲染进程未就绪 / 崩溃 / 窗口关闭时，
 * 主进程产生的 Agent 配置加载、模型调用等关键日志仍有落盘路径。
 * 写失败只计数不抛错，绝不拖垮主进程。
 */
let mainProcessLogFile: MainProcessLogFile | null = null;

function publishMainLog(entry: SystemLogEntry): void {
  // 文件落盘先于 IPC：无论渲染进程是否存活，主进程日志都已写入磁盘
  mainProcessLogFile?.write(entry);

  if (!mainLogBuffer.isDrained) {
    mainLogBuffer.publish(entry);
    return;
  }

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('host:log-entry', entry);
  }
}

/**
 * 启用主进程日志文件落盘（须在 app.whenReady 之后调用，依赖 userData 目录）。
 * 初始化失败只记录到 stderr，不阻断应用启动。
 */
export function enableMainProcessLogFile(input: {
  userDataDir: string;
  version: string;
  platform: string;
  startupMode: string;
}): MainProcessLogFile | null {
  try {
    const logDir = path.join(input.userDataDir, 'logs');
    const logFile = new MainProcessLogFile({ logDir });
    logFile.initialize(
      buildMainLogBanner({
        version: input.version,
        platform: input.platform,
        startupMode: input.startupMode,
      })
    );
    return logFile;
  } catch (error) {
    console.error('[Smart-Link] 主进程日志文件初始化失败:', describeErrorMessage(error));
    return null;
  }
}

function registerMainLogIpcHandlers(): void {
  ipcMain.handle('host:pending-logs', () => mainLogBuffer.drain());

  // Agent 关键追踪事件的持久化确认：仅受信任主窗口可确认，报文必须符合契约。
  // 主进程在收到 committed 确认前不得放行后续受限动作（见设计 9.5 关键事件持久化确认）。
  ipcMain.handle('host:log-persisted', (event, payload: unknown) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
      return { accepted: false, error: '拒绝非受信任窗口的日志提交确认' };
    }
    if (!isAgentLogPersistedAck(payload)) {
      return { accepted: false, error: '日志提交确认报文不符合契约' };
    }
    agentTraceLedger.record(payload);
    return { accepted: true };
  });
}

/** 进行中的产品映射 run 注册表：runId -> 取消控制器 */
const activeProductMappingRuns = new Map<string, AbortController>();

function generateMappingRunId(collectionRunId: string): string {
  return `maprun-${collectionRunId}-${randomIdSuffix()}`;
}

function publishMappingProgress(event: ProductMappingProgressEvent): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('agent:product-mapping-progress', event);
  }
}

/**
 * 是否存在「可立即使用」的登录态（主进程内存）。
 * Access Token 只有 60 秒有效期，过期后由渲染进程单飞续期并经 duty:sync-tokens 同步；
 * 主进程不主动续期，也不在持有过期 Token 时发起注定 401 的请求。
 */
function hasUsablePlatformAccessToken(): boolean {
  try {
    return hasUsableAccessToken(loadTokensFromStorage());
  } catch {
    return false;
  }
}

/**
 * Agent 本地设置（AI 开关 / 钉钉通知开关）：启动时从 userData 读入内存，设置页调整后即时更新。
 * 开关读取统一经 agentEnv() 合成环境变量源（用户设置 > .env 出厂默认），
 * 不直接读 process.env——否则用户在设置页关掉的开关会被打包固化的 env 值盖回来。
 */
let agentUserSettings: AgentUserSettings = loadAgentSettings();
function agentEnv() {
  return applyAgentUserSettings(process.env, agentUserSettings);
}

/**
 * 后台拉取/刷新租户 AI 配置。
 * 只记录 keyId、enabled 与安全错误摘要，绝不记录 apiKey、AES 密钥或密文。
 * 同一失败摘要只告警一次（成功后重新武装），避免 30 秒级的 Token 同步反复刷屏；
 * lastError 仍实时更新，Agent 使用路径照常显式报错，不隐式吞错。
 */
let lastLoggedAiConfigError: string | null = null;
function refreshRemoteAgentAiConfig(
  reason: string,
  options: { force?: boolean } = {}
): void {
  // 两项功能开关均关闭时 Agent 不会发起任何模型请求，无需拉取租户密钥
  const switches = readAgentFeatureSwitches(agentEnv());
  if (!switches.productMappingEnabled && !switches.exceptionRecoveryEnabled) return;
  if (!hasUsablePlatformAccessToken()) return;

  const wasFresh = remoteAgentAiConfigProvider.isFresh();
  void remoteAgentAiConfigProvider
    .ensureLoaded(options)
    .then((config) => {
      // 缓存命中（无网络请求）不打日志，避免每 30 秒的 Token 同步刷屏
      if (!wasFresh) {
        logger.info(
          `租户 AI 配置已加载（${reason}）: keyId=${config.keyId}, ${describeAgentAiConfigForLog(config.payload)}`
        );
      }
      lastLoggedAiConfigError = null;
    })
    .catch((error: unknown) => {
      const summary = describeErrorMessage(error);
      if (summary === lastLoggedAiConfigError) return;
      lastLoggedAiConfigError = summary;
      logger.warn(`租户 AI 配置加载失败（${reason}）: ${summary}`);
    });
}

function registerAgentIpcHandlers(): void {
  ipcMain.handle('agent:get-capabilities', () => {
    const switches = readAgentFeatureSwitches(agentEnv());
    const remoteSnapshot = remoteAgentAiConfigProvider.getSnapshot();
    // 远端 enabled=false 时 Agent 不得调用 AI，能力查询同步反映该状态
    const aiEnabled = remoteSnapshot ? remoteSnapshot.payload.enabled : true;
    return {
      productMappingEnabled: switches.productMappingEnabled && aiEnabled,
      exceptionRecoveryEnabled: switches.exceptionRecoveryEnabled && aiEnabled,
    };
  });

  // Agent 本地设置：三态开关（未设置 = 沿用 .env 出厂默认）。返回当前生效值与出厂默认，
  // 设置页据此显示「沿用默认」态；用户显式设置 > env，关掉的开关不会被打包固化的 true 盖回来。
  ipcMain.handle('agent:get-settings', () => {
    const switchesFrom = (env: EnvSource) => readAgentFeatureSwitches(env);
    // 通知配置非法（遗留 webhook 键 / 超时值非整数）时 readAgentNotificationConfig 抛错。
    // 不静默按「关闭」呈现——那会让用户误以为是自己关的；把原因透传给设置页显式展示
    const notifyEnabledFrom = (env: EnvSource): { enabled: boolean; error: string | null } => {
      try {
        return { enabled: readAgentNotificationConfig(env).enabled, error: null };
      } catch (error) {
        return { enabled: false, error: describeErrorMessage(error) };
      }
    };
    const notifyDefaults = notifyEnabledFrom(process.env);
    const notifyEffective = notifyEnabledFrom(agentEnv());
    return {
      settings: agentUserSettings,
      defaults: { ...switchesFrom(process.env), notifyEnabled: notifyDefaults.enabled },
      effective: { ...switchesFrom(agentEnv()), notifyEnabled: notifyEffective.enabled },
      notifyError: notifyEffective.error,
    };
  });
  ipcMain.handle(
    'agent:update-settings',
    (_event, patch: Partial<AgentUserSettings>) => {
      // 逐项收敛：只接受布尔，忽略未知键，不让渲染层传来的任意字段落盘
      const next: AgentUserSettings = { ...agentUserSettings };
      for (const key of AGENT_SETTING_KEYS) {
        if (patch && typeof patch[key] === 'boolean') {
          next[key] = patch[key];
        }
      }
      const result = saveAgentSettings(next);
      if (result.success) {
        agentUserSettings = next;
        logger.info('[Agent] 用户调整本地设置', {
          module: 'SYSTEM',
          details: `产品映射: ${next.productMappingEnabled ?? '默认'} | 异常诊断: ${next.exceptionRecoveryEnabled ?? '默认'} | 钉钉通知: ${next.notifyEnabled ?? '默认'}`,
        });
      }
      return result;
    }
  );

  // P3 异常诊断旁路：功能开启时注册，未开启保持零开销。
  // 模型配置缺失/非法时不吞掉值班告警（设计 8.2 异常告警路径）：
  // 诊断退回确定性模板（analysisUnavailable 如实标记）并照常推送，配置错误同步 ERROR 留档。
  const dutyNotificationDeduplicator = new NotificationDeduplicator();
  dutyOrchestrationEngine.registerIncidentHandler((capture) => {
    if (!readAgentFeatureSwitches(agentEnv()).exceptionRecoveryEnabled) return;

    let modelConfig: ReturnType<typeof resolveAgentModelConfig> | null = null;
    let modelConfigError: string | null = null;

    // 诊断路径不阻塞告警：先用当前快照，缓存过期或未加载时在后台刷新
    const remoteSnapshot = remoteAgentAiConfigProvider.getSnapshot();
    if (remoteSnapshot) {
      try {
        const resolved = resolveAgentModelConfig(remoteSnapshot);
        if (resolved.exceptionRecoveryEnabled) {
          modelConfig = resolved;
        } else {
          // 远端 enabled=false 或本地开关关闭：保留确定性模板告警，不调用模型
          modelConfigError = '租户 AI 配置已禁用';
        }
      } catch (error) {
        modelConfigError = describeErrorMessage(error);
      }
      if (!remoteAgentAiConfigProvider.isFresh()) {
        refreshRemoteAgentAiConfig('缓存过期');
      }
    } else {
      modelConfigError =
        remoteAgentAiConfigProvider.getLastError() ?? '租户 AI 配置尚未加载';
      refreshRemoteAgentAiConfig('异常诊断前按需加载');
    }

    if (modelConfigError) {
      logger.error(`异常诊断 AI 配置不可用，本次退回确定性模板告警: ${modelConfigError}`);
    }

    let notificationConfig: AgentNotificationConfig;
    try {
      notificationConfig = readAgentNotificationConfig(agentEnv());
    } catch (error) {
      // 通知配置非法：诊断照常落追踪，推送显式降级为跳过并报错，不中断诊断（设计 8.2）
      logger.error(`通知配置非法，本次诊断将跳过推送: ${describeErrorMessage(error)}`);
      notificationConfig = readAgentNotificationConfig({});
    }

    const diagnosisCapture: IncidentCaptureInput = {
      taskId: capture.task.id,
      channelCode: capture.channelCode,
      orderNo: capture.orderNo,
      hotelScope: capture.task.unitId ? `酒店 ${capture.task.unitId}` : '未指定酒店门店',
      msgType: capture.task.msgType,
      failurePhase: capture.failurePhase,
      errorCode: capture.errorCode,
      errorMessage: capture.errorMessage,
      retryable: capture.retryable ?? null,
      sideEffectState: capture.sideEffectState,
      apiFailure: capture.apiFailure,
      observePage: capture.observePage,
    };

    void runExceptionDiagnosis(diagnosisCapture, {
      ...(modelConfig
        ? {
            endpoint: { baseUrl: modelConfig.baseUrl, apiKey: modelConfig.apiKey },
            model: modelConfig.diagnosisModel,
          }
        : {}),
      timeoutMs: modelConfig?.timeoutMs ?? 30_000,
      // 配置缺失：注入必败模型调用，让工作流走既有的确定性模板告警路径
      ...(modelConfigError
        ? {
            modelCall: async () => {
              throw new Error(`诊断模型配置缺失: ${modelConfigError}`);
            },
          }
        : {}),
      notification: notificationConfig,
      deduplicator: dutyNotificationDeduplicator,
    }).catch((error: unknown) => {
      // 工作流自身不抛出；此处为最终防线，如实暴露
      logger.error(`异常诊断工作流意外终止: ${describeErrorMessage(error)}`);
    });
  });

  ipcMain.handle('agent:start-product-mapping', async (_event, payload: unknown) => {
    if (!isProductMappingSnapshot(payload)) {
      logger.warn('产品自动映射启动被拒: 映射快照报文不符合契约');
      return { accepted: false, error: '映射快照报文不符合契约' };
    }
    if (!readAgentFeatureSwitches(agentEnv()).productMappingEnabled) {
      return { accepted: false, error: '产品自动映射功能未开启' };
    }

    // 开关已开但远端配置缺失/非法时立即失败，不用占位配置或本机密钥兜底推进
    let remoteSnapshot: Awaited<ReturnType<typeof remoteAgentAiConfigProvider.ensureLoaded>>;
    try {
      remoteSnapshot = await remoteAgentAiConfigProvider.ensureLoaded();
    } catch (error) {
      const message = describeErrorMessage(error);
      logger.warn(`产品自动映射启动被拒: 获取租户 AI 配置失败: ${message}`);
      return {
        accepted: false,
        error: `获取租户 AI 配置失败: ${message}`,
      };
    }

    let config: ReturnType<typeof resolveAgentModelConfig>;
    try {
      config = resolveAgentModelConfig(remoteSnapshot);
    } catch (error) {
      const message = describeErrorMessage(error);
      logger.warn(`产品自动映射启动被拒: ${message}`);
      return { accepted: false, error: message };
    }
    if (!config.productMappingEnabled) {
      return { accepted: false, error: '产品自动映射功能未开启' };
    }

    const runId = generateMappingRunId(payload.collectionRunId);
    const traceId = `map-${payload.collectionRunId}`;
    const emitter = new AgentTraceEmitter({ traceId, runId });
    const abortController = new AbortController();
    activeProductMappingRuns.set(runId, abortController);

    // 启动即返回 runId；执行进度与最终结果经 agent:product-mapping-progress 推送
    void (async () => {
      try {
        await runProductMappingWorkflow(payload, {
          emitter,
          endpoint: { baseUrl: config.baseUrl, apiKey: config.apiKey },
          model: config.mappingModel,
          timeoutMs: config.timeoutMs,
          concurrency: config.maxConcurrency,
          signal: abortController.signal,
          onProgress: publishMappingProgress,
        });
      } catch (error) {
        // 工作流自身不应抛出（错误都收敛为结果），此处为最终防线：如实暴露
        logger.error(`产品自动映射 run 异常终止: ${describeErrorMessage(error)}`);
        publishMappingProgress({
          runId,
          phase: 'failed',
          processedProducts: 0,
          totalProducts: payload.products.length,
          error: describeErrorMessage(error),
        });
      } finally {
        activeProductMappingRuns.delete(runId);
      }
    })();

    return { accepted: true, runId };
  });

  ipcMain.handle('agent:cancel-product-mapping', (_event, runId: unknown) => {
    if (typeof runId !== 'string' || !runId.trim()) {
      return { accepted: false, error: '缺少有效的 runId' };
    }
    const controller = activeProductMappingRuns.get(runId);
    if (!controller) {
      return { accepted: false, error: `映射 run 不存在或已结束: ${runId}` };
    }
    controller.abort();
    return { accepted: true };
  });
}

function publishDesktopUpdateState(state: AppUpdateState): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('host:update-state', state);
  }
}

/** 用户输入活跃判定窗口：窗口聚焦 + 窗口期内有渲染层上报的鼠标/键盘输入才算「用户在场」 */
const USER_ACTIVE_WINDOW_MS = 5 * 60 * 1000;
let lastUserInputAt = 0;

function isUserPresentForUpdate(): boolean {
  const focused = mainWindow && !mainWindow.isDestroyed() ? mainWindow.isFocused() : false;
  const recentlyActive = Date.now() - lastUserInputAt < USER_ACTIVE_WINDOW_MS;
  return Boolean(focused) && recentlyActive;
}

function createDesktopUpdateService(): DesktopUpdateService {
  const updateMetadataPath = path.join(process.resourcesPath, 'app-update.yml');
  const canUpdate = app.isPackaged && fs.existsSync(updateMetadataPath);
  if (!canUpdate) {
    logger.info('[系统更新] 当前运行环境不支持应用内更新', {
      module: 'SYSTEM',
      details: app.isPackaged ? '缺少更新元数据文件 app-update.yml' : '仅打包安装版支持应用内更新',
      meta: {
        isPackaged: app.isPackaged,
        hasUpdateMetadata: fs.existsSync(updateMetadataPath),
      },
    });
  }

  return new DesktopUpdateService({
    canUpdate,
    currentVersion: app.getVersion(),
    teardownApplicationResources,
    onState: publishDesktopUpdateState,
    readDescriptor: readPlatformUpdateDescriptor,
    // 自动安装开关走设置文件动态读取（设置界面实时生效），默认开启
    readAutoInstallEnabled: () => loadUpdateSettings().autoInstallEnabled,
    isUserPresent: isUserPresentForUpdate,
    hasActiveCollectionJobs: () => {
      // 任一渠道存在活跃采集作业（门店或产品采集）即视为占用，自动安装顺延
      return ['MEITUAN', 'DOUYIN'].some((code) => hotelCollectionEngine.isChannelActive(code));
    },
  });
}

function desktopUpdatePlatform(): PlatformUpdatePlatform {
  if (process.platform === 'win32') return 'windows';
  if (process.platform === 'darwin') return 'mac';
  return 'linux';
}

async function readPlatformUpdateDescriptor() {
  const identity = await getOrRegisterStationIdentity(
    'smart-link',
    undefined,
    getPlatformBaseUrl()
  );

  return findPlatformAppUpdateDescriptor({
    appId: identity.appId,
    stationId: identity.stationId,
    platform: desktopUpdatePlatform(),
    currentVersion: app.getVersion(),
  });
}

export function registerDesktopUpdateIpcHandlers(service: DesktopUpdateService): void {
  desktopUpdateService = service;
  ipcMain.handle('app-update:get-state', () => service.state());
  ipcMain.handle('app-update:check', () => service.check());
  ipcMain.handle('app-update:install', () => service.install());
  ipcMain.handle('app-update:confirm-install', () => service.confirmInstall());
  ipcMain.handle('app-update:defer-install', () => service.deferInstall());
  ipcMain.handle('app-update:get-settings', () => loadUpdateSettings());
  ipcMain.handle('app-update:set-auto-install', (_event, enabled: boolean) => {
    const result = saveUpdateSettings({ autoInstallEnabled: Boolean(enabled) });
    logger.info('[系统更新] 用户调整自动安装开关', {
      module: 'SYSTEM',
      details: `自动安装: ${enabled ? '开启' : '关闭'}${result.success ? '' : ` | ${result.error}`}`,
    });
    return result;
  });
  // 渲染层用户输入活跃心跳：仅刷新时间戳，单向通知无返回
  ipcMain.on('host:user-input-heartbeat', () => {
    lastUserInputAt = Date.now();
  });
}

if (process.type === 'browser') {
  logger.subscribe(publishMainLog);
}

export interface ProcessEnvironmentHost {
  args: readonly string[];
  currentMode: string | undefined;
  isPackaged: boolean;
  cwd: string;
  appPath: string;
}

export type ApplicationStartupMode = 'dev' | 'built';

export interface ApplicationTeardownResult {
  completed: boolean;
  timedOut: boolean;
  failureReasons: string[];
}

function getCliOption(args: readonly string[], name: string): string | undefined {
  const flag = `--${name}`;
  const index = args.indexOf(flag);
  if (index >= 0) return args[index + 1]?.trim();
  return args.find((arg) => arg.startsWith(`${flag}=`))?.slice(flag.length + 1);
}

export function resolveProcessEnvironment(host: ProcessEnvironmentHost): {
  mode: string;
  startupMode: ApplicationStartupMode;
  cwd: string;
} {
  const cliMode = getCliOption(host.args, 'mode');
  const cliStartupMode = getCliOption(host.args, 'start-mode');

  const fallbackMode = host.isPackaged ? 'production' : 'development';
  const mode =
    cliMode ||
    (host.isPackaged ? fallbackMode : host.currentMode?.trim() || fallbackMode);

  const startupMode: ApplicationStartupMode = host.isPackaged
    ? 'built'
    : cliStartupMode === 'built'
      ? 'built'
      : 'dev';

  if (cliStartupMode && cliStartupMode !== 'built' && cliStartupMode !== 'dev') {
    throw new Error(`启动模式无效: ${cliStartupMode}，仅支持 dev 或 built`);
  }

  return {
    mode,
    startupMode,
    cwd: host.isPackaged ? host.appPath : host.cwd,
  };
}

function initProcessEnvironment(): void {
  if (!gotSingleInstanceLock) {
    return;
  }

  const { mode, startupMode, cwd } = resolveProcessEnvironment({
    args: process.argv.slice(2),
    currentMode: process.env[PROCESS_ENV_KEYS.mode],
    isPackaged: app.isPackaged,
    cwd: process.cwd(),
    appPath: app.getAppPath(),
  });

  const projectEnv = loadProjectEnv(mode, cwd);
  for (const [key, value] of Object.entries(projectEnv)) {
    process.env[key] = value;
  }
  process.env[PROCESS_ENV_KEYS.mode] = mode;
  process.env[PROCESS_ENV_KEYS.startupMode] = startupMode;
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();

if (!gotSingleInstanceLock) {
  app.quit();
} else {
  initProcessEnvironment();

  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) {
        mainWindow.restore();
      }
      mainWindow.focus();
    }
  });
}


/**
 * 注册桌面端原生 IPC 通信监听器
 */
export function registerCrawlerIpcHandlers(): void {
  // 1. 门店自动化采集 (直接调度 hotelCollectionEngine，零 HTTP 端口开销)
  ipcMain.handle(
    'crawler:collect-hotels',
    async (_event, request: HotelCrawlRequest): Promise<HotelCrawlResult> => {
      try {
        const code = (request.channelCode || '').trim().toUpperCase();
        if (!code) {
          throw new Error('未指定采集渠道代码 channelCode');
        }
        return await hotelCollectionEngine.collectHotels(
          {
            ...request,
            channelCode: code,
          },
          (logPayload) => {
            logger.track('CRAWLER_LOG', {
              module: 'HOTEL',
              level: logPayload.level === 'PLAYWRIGHT' ? 'INFO' : logPayload.level,
              message: logPayload.message,
              details: logPayload.details,
            });
          }
        );
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        return {
          success: false,
          channelCode: request?.channelCode || '',
          error: errorMsg,
          hotels: [],
          diagnostics: {
            targetUrl: '',
            source: 'electron-main-ipc',
            scannedCount: 0,
            discoveredCount: 0,
            verifiedEmpty: true,
            durationMs: 0,
            warnings: [errorMsg],
          },
        };
      }
    }
  );

  // 2. 产品自动化采集 (直接调度 hotelCollectionEngine.collectProducts)
  ipcMain.handle(
    'crawler:collect-products',
    async (_event, request: ProductCrawlRequest): Promise<ProductCrawlResult> => {
      try {
        const code = (request.channelCode || '').trim().toUpperCase();
        if (!code) {
          throw new Error('未指定采集渠道代码 channelCode');
        }
        const extUnitCode = (request.extUnitCode || '').trim();
        if (!extUnitCode) {
          throw new Error('未指定外部门店编码 extUnitCode');
        }
        const result = await hotelCollectionEngine.collectProducts(
          {
            ...request,
            channelCode: code,
            extUnitCode,
          },
          (logPayload) => {
            logger.track('CRAWLER_LOG', {
              module: 'PRODUCT',
              level: logPayload.level === 'PLAYWRIGHT' ? 'INFO' : logPayload.level,
              message: logPayload.message,
              details: logPayload.details,
            });
          }
        );
        // 成功后的浏览器回收由引擎在持锁区间内完成（避免与值守启动竞态），此处不再触碰共享会话注册表
        return result;
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        return {
          success: false,
          channelCode: request?.channelCode || '',
          extUnitCode: request?.extUnitCode || '',
          error: errorMsg,
          products: [],
        };
      }
    }
  );

  // 3. 取消指定渠道进行中的采集作业：关闭其浏览器会话，在途页面操作立即失败收敛并释放互斥
  ipcMain.handle(
    'crawler:cancel-channel-job',
    async (_event, channelCode: unknown): Promise<{ cancelled: boolean; reason?: string }> => {
      const code = typeof channelCode === 'string' ? channelCode.trim().toUpperCase() : '';
      if (!code) {
        return { cancelled: false, reason: '缺少采集渠道编码' };
      }
      // 守卫：仅在该渠道确有采集/门店作业在跑时才关闭会话，避免误伤同渠道其他用途的浏览器
      if (!hotelCollectionEngine.isChannelActive(code)) {
        return { cancelled: false, reason: '该渠道当前没有进行中的采集作业' };
      }
      const closed = await closeChannelBrowserSessions(code);
      return { cancelled: true, reason: closed ? undefined : '未找到该渠道的活跃浏览器会话，等待采集自然结束' };
    }
  );

  // 2. Profile 本地登录态同步 (开发阶段：CDP 调试端口精准同步)
  ipcMain.handle(
    'crawler:sync-profile',
    async (_event, channelCode?: string) => {
      try {
        const code = (channelCode || 'MEITUAN').trim().toUpperCase();
        const result = await syncChromeSessionViaCDP({ channelCode: code });
        return result;
      } catch (error) {
        return {
          success: false,
          sourceDir: '',
          sourceProfile: '',
          targetDir: '',
          error: describeErrorMessage(error),
        };
      }
    }
  );
}

/**
 * 注册文旅平台网络请求原生代理 IPC 监听器
 * 由 Electron 主进程 Node.js 原生发起，彻底脱离浏览器端 CORS 与 OPTIONS 预检限制
 */
export function registerPlatformIpcHandlers(): void {
  ipcMain.handle(
    'platform:request',
    async (_event, options: PlatformBridgeRequestOptions): Promise<PlatformBridgeResponse> => {
      const controller = new AbortController();
      const timeoutMs = options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : 15000;
      const timer = setTimeout(
        () =>
          controller.abort(
            new PlatformApiTimeoutError(timeoutMs, (options.method || 'GET').toUpperCase(), options.url)
          ),
        timeoutMs
      );

      try {
        const response = await fetch(options.url, {
          method: (options.method || 'GET').toUpperCase(),
          headers: options.headers,
          body: options.body,
          signal: controller.signal,
        });

        const text = await response.text();
        const headersRecord: Record<string, string> = {};
        response.headers.forEach((val, key) => {
          headersRecord[key.toLowerCase()] = val;
        });

        return {
          ok: response.ok,
          status: response.status,
          statusText: response.statusText,
          headers: headersRecord,
          body: text,
        };
      } finally {
        clearTimeout(timer);
      }
    }
  );
}

/**
 * 注册桌面端原生值守 IPC 监听器
 */
export function registerDutyIpcHandlers(): void {
  ipcMain.handle('duty:start', async (_event, channelCode: string) => {
    const code = (channelCode || '').trim().toUpperCase();
    if (!code) {
      return { success: false, error: '渠道编码不能为空' };
    }
    try {
      const res = await dutyOrchestrationEngine.startDuty(code);
      const result = { success: res.success, error: res.error } satisfies DesktopOperationResult;
      if (result.success) {
        dutyOrchestrationEngine.persistDutyAutostart();
      }
      return result;
    } catch (err) {
      return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  ipcMain.handle('duty:stop', async (_event, channelCode: string) => {
    const code = (channelCode || '').trim().toUpperCase();
    if (!code) {
      return { success: false, error: '渠道编码不能为空' };
    }
    try {
      const res = await dutyOrchestrationEngine.stopDuty(code);
      const result = { success: res.success, error: res.error } satisfies DesktopOperationResult;
      if (result.success) {
        dutyOrchestrationEngine.persistDutyAutostart();
      }
      return result;
    } catch (err) {
      return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  ipcMain.handle('duty:status', async (_event, since?: number) => {
    return {
      channels: dutyOrchestrationEngine.getChannelDutyStatus(),
      coordinatorStatus: dutyOrchestrationEngine.getCoordinatorStatus(),
      station: dutyOrchestrationEngine.getStationIdentity(),
      logs: dutyOrchestrationEngine.getRecentDutyLogs(since || 0),
      confirmImportEnabled: dutyOrchestrationEngine.isConfirmImportEnabled(),
    };
  });

  ipcMain.handle('duty:set-confirm-import-enabled', async (_event, enabled: boolean) => {
    try {
      dutyOrchestrationEngine.setConfirmImportEnabled(Boolean(enabled));
      return { success: true };
    } catch (err) {
      return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  ipcMain.handle('duty:set-meituan-biz-split-enabled', async (_event, enabled: boolean) => {
    try {
      dutyOrchestrationEngine.setMeituanBizSplitEnabled(Boolean(enabled));
      return { success: true };
    } catch (err) {
      return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  ipcMain.handle('duty:sync-tokens', async (_event, tokens: PlatformAuthTokens) => {
    if (!tokens || !tokens.accessToken) {
      return { success: false, error: '无效的 Token 载荷' };
    }

    try {
      saveTokensToStorage(tokens);
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }

    const fileResult = savePlatformTokenFile(tokens);
    if (!fileResult.success) {
      return { success: false, error: fileResult.error };
    }

    if (tokens.platformBaseUrl) {
      stationIdentityManager.setPlatformBaseUrl(tokens.platformBaseUrl);
    }

    // Token 同步可能来自登录、切换租户或每 30 秒一次的自动续期：
    // 按需加载，缓存仍新鲜时不重复请求，避免把 Token 续期放大成配置接口压力
    refreshRemoteAgentAiConfig('Token 同步');

    return { success: true };
  });

  ipcMain.handle('duty:clear-tokens', async () => {
    clearTokensFromStorage();
    clearPlatformTokenFile();
    // 退出登录即丢弃内存中的租户密钥，避免被后续操作误用
    remoteAgentAiConfigProvider.clear();
    return { success: true };
  });

  // 更新/失效值守渠道备注模板内存缓存
  ipcMain.handle(
    'duty:update-template-cache',
    async (_event, payload: { channelCode: string; template?: string | null }) => {
      const code = (payload?.channelCode || '').trim().toUpperCase();
      if (!code) {
        return { success: false, error: '渠道编码不能为空' };
      }
      try {
        if (payload.template !== undefined) {
          remarkTemplateManager.updateCache(code, payload.template);
        } else {
          remarkTemplateManager.invalidateCache(code);
        }
        return { success: true };
      } catch (err) {
        return {
          success: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
  );

  // 3. 一键停止所有渠道值守与后台调度
  ipcMain.handle('duty:stop-all', async () => {
    try {
      const result = await dutyOrchestrationEngine.stopAllDuty();
      const ipcResult = { success: result.success, error: result.error } satisfies DesktopOperationResult;
      if (ipcResult.success) {
        dutyOrchestrationEngine.persistDutyAutostart();
      }
      return ipcResult;
    } catch (err) {
      return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  // 4. 响应主机网络恢复或唤醒通知，即时同步工位状态
  ipcMain.handle('duty:notify-host-active', async () => {
    try {
      await dutyOrchestrationEngine.handleHostActive();
      return { success: true };
    } catch (err) {
      return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  // 5. 应用级退出与全量资源回收调度
  ipcMain.handle('app:teardown', async () => {
    try {
      const result = await teardownApplicationResources();
      return {
        success: result.completed && result.failureReasons.length === 0,
        error: result.failureReasons.join('; ') || undefined,
      };
    } catch (err) {
      return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });
}

/**
 * 注册操作系统级剪贴板 IPC 监听器
 * 直接读写系统底层 Pasteboard，脱离 Chromium 窗口焦点与权限限制
 */
export function registerClipboardIpcHandlers(): void {
  ipcMain.handle('clipboard:write-text', async (_event, text: string) => {
    clipboard.writeText(String(text ?? ''));
    return true;
  });

  ipcMain.handle('clipboard:read-text', async () => {
    return clipboard.readText();
  });
}

let isTearingDown = false;
let teardownPromise: Promise<ApplicationTeardownResult> | null = null;

/**
 * 唯一的应用退出与全量资源回收调度函数
 * 具备幂等性防护、2.5 秒超时兜底熔断与异常隔离保障，按序关闭值守、清退浏览器子进程并持久化日志
 */
export async function teardownApplicationResources(
  timeoutMs = 2500
): Promise<ApplicationTeardownResult> {
  if (isTearingDown && teardownPromise) {
    return teardownPromise;
  }
  isTearingDown = true;

  const teardownAction = async (): Promise<ApplicationTeardownResult> => {
    const failureReasons: string[] = [];

    // 1. 停止所有值守任务、清除心跳并通知中台离线
    try {
      const result = await dutyOrchestrationEngine.stopAllDuty();
      if (!result.success) {
        failureReasons.push(result.error || '停止值守任务失败');
      }
      dutyOrchestrationEngine.dispose();
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      failureReasons.push(reason);
      logger.warn('[Smart-Link] 停止值守任务异常', {
        module: 'SYSTEM',
        details: reason,
      });
    }

    // 2. 并发安全关闭所有未释放的 BrowserContext，清空活跃集合并释放 Profile 物理锁文件
    try {
      await closeAllBrowserSessions();
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      failureReasons.push(reason);
      logger.warn('[Smart-Link] 关闭浏览器子进程异常', {
        module: 'SYSTEM',
        details: reason,
      });
    }

    return { completed: true, timedOut: false, failureReasons };
  };

  const timeoutFallback = new Promise<ApplicationTeardownResult>((resolve) => {
    const timer = setTimeout(() => {
      const reason = `资源回收超时 ${timeoutMs}ms`;
      logger.warn(`[Smart-Link] teardownApplicationResources 超时 ${timeoutMs}ms，执行强制兜底熔断`, {
        module: 'SYSTEM',
      });
      resolve({ completed: false, timedOut: true, failureReasons: [reason] });
    }, timeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  });

  teardownPromise = Promise.race([teardownAction(), timeoutFallback]);
  return await teardownPromise;
}

/**
 * 重置资源回收状态标志（仅供单元测试隔离使用）
 */
export function resetTeardownStateForTest(): void {
  isTearingDown = false;
  teardownPromise = null;
}

/**
 * 加载视窗内容：打包态读取本地构建产物，开发态仅连接 Electron 渲染层资源服务。
 */
async function loadWindowContent(
  window: BrowserWindow,
  startupMode: ApplicationStartupMode
): Promise<void> {
  const indexPath = path.resolve(__dirname, '../dist/index.html');

  // 1. built 模式（打包态或 start:built）直接加载新构建产物。
  if (startupMode === 'built') {
    if (fs.existsSync(indexPath)) {
      await window.loadFile(indexPath);
      return;
    }
    throw new Error(`未找到已打包的应用主页文件: ${indexPath}`);
  }

  // 2. dev 模式由 devRunner 先确保资源服务就绪；这里不可回退到旧构建产物。
  await window.loadURL(rendererAssetServerUrl);
}

function isAllowedNavigationUrl(
  navigationUrl: string,
  startupMode: ApplicationStartupMode,
  builtIndexPath: string
): boolean {
  try {
    const parsedUrl = new URL(navigationUrl);
    if (startupMode === 'dev') {
      return parsedUrl.origin === new URL(rendererAssetServerUrl).origin;
    }
    return parsedUrl.protocol === 'file:' && fileURLToPath(parsedUrl) === builtIndexPath;
  } catch {
    return false;
  }
}

function configureWindowSecurity(
  window: BrowserWindow,
  startupMode: ApplicationStartupMode,
  builtIndexPath: string
): void {
  window.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsedUrl = new URL(url);
      if (parsedUrl.protocol === 'https:' || parsedUrl.protocol === 'http:') {
        void shell.openExternal(url);
      }
    } catch {
      // Invalid payloads are denied; they are never handed to the OS.
    }
    return { action: 'deny' };
  });

  window.webContents.on('will-navigate', (event, navigationUrl) => {
    if (!isAllowedNavigationUrl(navigationUrl, startupMode, builtIndexPath)) {
      event.preventDefault();
    }
  });

  window.webContents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });

  session.defaultSession?.setPermissionRequestHandler?.((_webContents, permission, callback) => {
    if (permission === 'clipboard-sanitized-write' || permission === 'clipboard-read') {
      callback(true);
      return;
    }
    callback(false);
  });

  session.defaultSession?.setPermissionCheckHandler?.((_webContents, permission) => {
    return permission === 'clipboard-sanitized-write' || permission === 'clipboard-read';
  });
}

/**
 * 创建应用主视窗
 */
export async function createMainWindow(): Promise<BrowserWindow> {
  const preloadPath = path.resolve(__dirname, 'preload.cjs');
  const builtIndexPath = path.resolve(__dirname, '../dist/index.html');

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 850,
    minWidth: 1024,
    minHeight: 700,
    title: 'Smart-Link 智能直连控制台',
    backgroundColor: '#f8f9ff',
    webPreferences: {
      preload: preloadPath,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });

  try {
    const startupMode = process.env[PROCESS_ENV_KEYS.startupMode] === 'built' ? 'built' : 'dev';
    configureWindowSecurity(mainWindow, startupMode, builtIndexPath);
    if (desktopUpdateService) {
      publishDesktopUpdateState(desktopUpdateService.state());
    }
    await loadWindowContent(mainWindow, startupMode);
  } catch (error) {
    logger.error('[Smart-Link] 加载主视窗内容异常', {
      module: 'SYSTEM',
      details: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
    // 视窗重建后重新进入暂存态，直至新的渲染进程取走启动日志
    mainLogBuffer = new MainLogPendingBuffer();
  });

  return mainWindow;
}

let isAppQuitting = false;

// 仅在被 Electron 主进程直接启动时激活生命周期
if (process.type === 'browser') {
  // 拦截应用退出，保证后台值守、浏览器子进程与日志资源彻底清理完成后退出
  app.on('before-quit', (event) => {
    if (isAppQuitting) {
      return;
    }
    event.preventDefault();
    isAppQuitting = true;
    desktopUpdateService?.stopPeriodicChecks();
    void teardownApplicationResources().finally(() => {
      app.exit(0);
    });
  });

  // 注册操作系统中断信号处理
  process.on('SIGINT', () => {
    void teardownApplicationResources().finally(() => {
      process.exit(0);
    });
  });

  process.on('SIGTERM', () => {
    void teardownApplicationResources().finally(() => {
      process.exit(0);
    });
  });

  app.whenReady().then(async () => {
    // 注入应用数据持久化目录，防止在打包后的只读安装目录下引发 EACCES
    process.env[PROCESS_ENV_KEYS.userDataDir] = app.getPath('userData');

    // 主进程日志文件落盘：尽早启用，让启动阶段的配置加载 / 值守恢复日志都有磁盘副本
    mainProcessLogFile = enableMainProcessLogFile({
      userDataDir: app.getPath('userData'),
      version: app.getVersion(),
      platform: process.platform,
      startupMode: process.env[PROCESS_ENV_KEYS.startupMode] === 'built' ? 'built' : 'dev',
    });

    // 初始化已持久化的文旅平台 Token 凭据至 Node 内存
    const restoredTokens = initNodePlatformTokens();

    // 有可用登录态时在启动阶段拉取租户 AI 配置（不阻塞窗口创建）。
    // 持久化 Access Token 已过期时不发注定失败的请求，等渲染进程续期后的 Token 同步再拉
    if (restoredTokens?.accessToken) {
      refreshRemoteAgentAiConfig('应用启动');
    }

    registerMainLogIpcHandlers();
    registerAgentIpcHandlers();
    registerPlatformIpcHandlers();
    registerCrawlerIpcHandlers();
    registerDutyIpcHandlers();
    registerClipboardIpcHandlers();
    registerDesktopUpdateIpcHandlers(createDesktopUpdateService());
    await createMainWindow();
    void desktopUpdateService?.check();
    desktopUpdateService?.startPeriodicChecks();

    // 值守自恢复：读取持久化清单并串行恢复渠道值守，失败渠道显式告警后跳过（尽力补偿，不阻塞主流程）
    void dutyOrchestrationEngine.resumeDutyFromAutostart();

    app.on('activate', async () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        await createMainWindow();
      }
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}
