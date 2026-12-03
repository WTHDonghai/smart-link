import { afterEach, vi } from 'vitest';
import { loadProjectEnv } from '../src/config/envLoader';
import type { HostBridgeApi } from '../src/types';
import type { AppUpdateBridgeApi } from '../src/types/update';

Object.assign(process.env, loadProjectEnv('test', process.cwd()));

const desktopHost: HostBridgeApi = {
  crawler: {
    collectHotels: () => Promise.reject(new Error('测试未预期调用门店采集')),
    collectProducts: () => Promise.reject(new Error('测试未预期调用产品采集')),
    syncProfile: () => Promise.reject(new Error('测试未预期调用登录态同步')),
    cancelChannelJob: () => Promise.reject(new Error('测试未预期取消采集')),
  },
  duty: {
    startDuty: () => Promise.reject(new Error('测试未预期启动值守')),
    stopDuty: () => Promise.reject(new Error('测试未预期停止值守')),
    stopAllDuty: () => Promise.reject(new Error('测试未预期停止全部值守')),
    getStatus: () => Promise.reject(new Error('测试未预期查询值守状态')),
    setConfirmImportEnabled: () => Promise.reject(new Error('测试未预期设置确认号回填开关')),
    setMeituanBizSplitEnabled: () => Promise.reject(new Error('测试未预期设置商旅分流开关')),
    syncTokens: () => Promise.reject(new Error('测试未预期同步 Token')),
    clearTokens: () => Promise.reject(new Error('测试未预期清除 Token')),
    updateTemplateCache: () => Promise.resolve({ success: true }),
  },
  log: {
    takePendingLogs: () => Promise.resolve([]),
    onLog: () => () => undefined,
  },
  agent: {
    confirmLogPersisted: () => Promise.reject(new Error('测试未预期确认 Agent 日志提交')),
    getCapabilities: () => Promise.reject(new Error('测试未预期查询 Agent 能力')),
    getSettings: () => Promise.reject(new Error('测试未预期查询 Agent 本地设置')),
    updateSettings: () => Promise.reject(new Error('测试未预期调整 Agent 本地设置')),
    startProductMapping: () => Promise.reject(new Error('测试未预期启动产品映射')),
    cancelProductMappingRun: () => Promise.reject(new Error('测试未预期取消产品映射')),
    onProductMappingProgress: () => () => undefined,
  },
  update: {
    getState: () => Promise.reject(new Error('测试未预期查询更新状态')),
    checkForUpdate: () => Promise.reject(new Error('测试未预期检查更新')),
    installUpdate: () => Promise.reject(new Error('测试未预期安装更新')),
    confirmInstall: () => Promise.reject(new Error('测试未预期确认安装更新')),
    deferInstall: () => Promise.reject(new Error('测试未预期顺延安装更新')),
    notifyUserInput: () => undefined,
    getSettings: () => Promise.reject(new Error('测试未预期查询更新设置')),
    setAutoInstallEnabled: () => Promise.reject(new Error('测试未预期设置自动安装开关')),
    onUpdateState: () => () => undefined,
  } satisfies AppUpdateBridgeApi,
  env: {},
};

class LocalStorageMock implements Storage {
  private store = new Map<string, string>();

  get length(): number {
    return this.store.size;
  }

  clear(): void {
    this.store.clear();
  }

  getItem(key: string): string | null {
    return this.store.get(key) ?? null;
  }

  key(index: number): string | null {
    const keys = Array.from(this.store.keys());
    return keys[index] ?? null;
  }

  removeItem(key: string): void {
    this.store.delete(key);
  }

  setItem(key: string, value: string): void {
    this.store.set(key, String(value));
  }
}

const mockStorage = new LocalStorageMock();

if (typeof (globalThis as unknown as { Storage?: unknown }).Storage === 'undefined') {
  Object.defineProperty(globalThis, 'Storage', {
    value: LocalStorageMock,
    writable: true,
  });
}

if (typeof globalThis.localStorage === 'undefined') {
  Object.defineProperty(globalThis, 'localStorage', {
    value: mockStorage,
    writable: true,
  });
}

if (typeof (globalThis as unknown as { window?: unknown }).window === 'undefined') {
  Object.defineProperty(globalThis, 'window', {
    value: globalThis,
    writable: true,
  });
}

if (typeof window !== 'undefined') {
  window.host = desktopHost;
}

afterEach(() => {
  if (typeof window !== 'undefined') {
    window.host = desktopHost;
  }
  mockStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
