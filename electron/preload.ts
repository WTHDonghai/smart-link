import { contextBridge, ipcRenderer } from 'electron';
import type {
  HotelCrawlRequest,
  HotelCrawlResult,
  ProductCrawlRequest,
  ProductCrawlResult,
} from '../src/crawler/types';
import type {
  HostBridgeApi,
  CrawlerBridgeApi,
  DutyBridgeApi,
  LogBridgeApi,
  PlatformAuthTokens,
  SystemLogEntry,
} from '../src/types';
import type {
  AgentCapabilities,
  AgentLogPersistedAck,
  ProductMappingProgressEvent,
  ProductMappingSnapshot,
} from '../src/types/agent';
import type { AgentBridgeApi } from '../src/types/host';
import type { AgentUserSettings } from '../src/types/agent';
import type { AppUpdateState } from '../src/types/update';
import { selectAppEnv } from '../src/types/env';

const HOST_LOG_CHANNEL = 'host:log-entry';

const crawlerApi: CrawlerBridgeApi = {
  collectHotels: (request: HotelCrawlRequest): Promise<HotelCrawlResult> => {
    return ipcRenderer.invoke('crawler:collect-hotels', request);
  },
  collectProducts: (request: ProductCrawlRequest): Promise<ProductCrawlResult> => {
    return ipcRenderer.invoke('crawler:collect-products', request);
  },
  syncProfile: (channelCode?: string) => {
    return ipcRenderer.invoke('crawler:sync-profile', channelCode);
  },
  cancelChannelJob: (channelCode: string) => {
    return ipcRenderer.invoke('crawler:cancel-channel-job', channelCode);
  },
};

const dutyApi: DutyBridgeApi = {
  startDuty: (channelCode: string) => {
    return ipcRenderer.invoke('duty:start', channelCode);
  },
  stopDuty: (channelCode: string) => {
    return ipcRenderer.invoke('duty:stop', channelCode);
  },
  stopAllDuty: () => {
    return ipcRenderer.invoke('duty:stop-all');
  },
  teardownApp: () => {
    return ipcRenderer.invoke('app:teardown');
  },
  getStatus: (since?: number) => {
    return ipcRenderer.invoke('duty:status', since);
  },
  setConfirmImportEnabled: (enabled: boolean) => {
    return ipcRenderer.invoke('duty:set-confirm-import-enabled', enabled);
  },
  setMeituanBizSplitEnabled: (enabled: boolean) => {
    return ipcRenderer.invoke('duty:set-meituan-biz-split-enabled', enabled);
  },
  syncTokens: (tokens: PlatformAuthTokens) => {
    return ipcRenderer.invoke('duty:sync-tokens', tokens);
  },
  clearTokens: () => {
    return ipcRenderer.invoke('duty:clear-tokens');
  },
  updateTemplateCache: (payload: { channelCode: string; template?: string | null }) => {
    return ipcRenderer.invoke('duty:update-template-cache', payload);
  },
  notifyHostActive: () => {
    return ipcRenderer.invoke('duty:notify-host-active');
  },
};

const logApi: LogBridgeApi = {
  takePendingLogs: (): Promise<SystemLogEntry[]> => {
    return ipcRenderer.invoke('host:pending-logs');
  },
  onLog: (callback: (entry: SystemLogEntry) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, entry: SystemLogEntry) => callback(entry);
    ipcRenderer.on(HOST_LOG_CHANNEL, listener);
    return () => {
      ipcRenderer.removeListener(HOST_LOG_CHANNEL, listener);
    };
  },
};

const agentApi: HostBridgeApi['agent'] = {
  confirmLogPersisted: (ack: AgentLogPersistedAck): Promise<{ accepted: boolean; error?: string }> => {
    return ipcRenderer.invoke('host:log-persisted', ack);
  },
  getCapabilities: (): Promise<AgentCapabilities> => {
    return ipcRenderer.invoke('agent:get-capabilities');
  },
  getSettings: (): ReturnType<AgentBridgeApi['getSettings']> => {
    return ipcRenderer.invoke('agent:get-settings');
  },
  updateSettings: (patch: Partial<AgentUserSettings>): Promise<{ success: boolean; error?: string }> => {
    return ipcRenderer.invoke('agent:update-settings', patch);
  },
  startProductMapping: (snapshot: ProductMappingSnapshot): Promise<{
    accepted: boolean;
    runId?: string;
    error?: string;
  }> => {
    return ipcRenderer.invoke('agent:start-product-mapping', snapshot);
  },
  cancelProductMappingRun: (runId: string): Promise<{ accepted: boolean; error?: string }> => {
    return ipcRenderer.invoke('agent:cancel-product-mapping', runId);
  },
  onProductMappingProgress: (
    callback: (event: ProductMappingProgressEvent) => void
  ): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: ProductMappingProgressEvent) =>
      callback(payload);
    ipcRenderer.on('agent:product-mapping-progress', listener);
    return () => {
      ipcRenderer.removeListener('agent:product-mapping-progress', listener);
    };
  },
};

const platformApi = {
  request: (options: import('../src/types').PlatformBridgeRequestOptions): Promise<import('../src/types').PlatformBridgeResponse> => {
    return ipcRenderer.invoke('platform:request', options);
  },
};

const exposedEnv = selectAppEnv(process.env);

const updateApi: HostBridgeApi['update'] = {
  getState: () => ipcRenderer.invoke('app-update:get-state'),
  checkForUpdate: () => ipcRenderer.invoke('app-update:check'),
  installUpdate: () => ipcRenderer.invoke('app-update:install'),
  confirmInstall: () => ipcRenderer.invoke('app-update:confirm-install'),
  deferInstall: () => ipcRenderer.invoke('app-update:defer-install'),
  getSettings: () => ipcRenderer.invoke('app-update:get-settings'),
  setAutoInstallEnabled: (enabled: boolean) => {
    return ipcRenderer.invoke('app-update:set-auto-install', enabled);
  },
  notifyUserInput: () => {
    ipcRenderer.send('host:user-input-heartbeat');
  },
  onUpdateState: (callback: (state: AppUpdateState) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, state: AppUpdateState) => callback(state);
    ipcRenderer.on('host:update-state', listener);
    return () => {
      ipcRenderer.removeListener('host:update-state', listener);
    };
  },
};

const clipboardApi: NonNullable<HostBridgeApi['clipboard']> = {
  writeText: (text: string) => ipcRenderer.invoke('clipboard:write-text', text),
  readText: () => ipcRenderer.invoke('clipboard:read-text'),
};

// 安全隔离注入至渲染进程主世界
contextBridge.exposeInMainWorld('host', {
  crawler: crawlerApi,
  duty: dutyApi,
  log: logApi,
  agent: agentApi,
  update: updateApi,
  env: exposedEnv,
  platform: platformApi,
  clipboard: clipboardApi,
});
