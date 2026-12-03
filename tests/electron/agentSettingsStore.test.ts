import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  getAgentSettingsFile,
  loadAgentSettings,
  saveAgentSettings,
  parseAgentSettings,
} from '../../electron/agentSettingsStore';
import { applyAgentUserSettings } from '../../src/config/agentSettingsOverlay';
import { readAgentFeatureSwitches } from '../../src/config/agentModelConfig';
import { readAgentNotificationConfig } from '../../src/config/agentNotificationConfig';
import { PROCESS_ENV_KEYS } from '../../src/types/env';

describe('agentSettingsStore', () => {
  let tempDir: string;
  let tempFile: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartlink-agent-settings-test-'));
    tempFile = path.join(tempDir, 'agent-settings.json');
  });

  afterEach(() => {
    try {
      if (fs.existsSync(tempDir)) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    } catch {
      // ignore
    }
  });

  it('设置文件位于标准 userData 目录下', () => {
    const file = getAgentSettingsFile();
    expect(file).toContain('agent-settings.json');
    expect(path.isAbsolute(file)).toBe(true);
  });

  it('文件缺失 / 为空时返回空设置（全部沿用出厂默认）', () => {
    expect(loadAgentSettings(tempFile)).toEqual({});
    fs.writeFileSync(tempFile, '   ', 'utf-8');
    expect(loadAgentSettings(tempFile)).toEqual({});
  });

  it('保存后读回：三态保留，未设置的项不落盘', () => {
    saveAgentSettings({ productMappingEnabled: false, notifyEnabled: true }, tempFile);
    const raw = JSON.parse(fs.readFileSync(tempFile, 'utf-8')) as Record<string, unknown>;
    expect(raw.version).toBe(1);
    expect(raw.productMappingEnabled).toBe(false);
    expect(raw.notifyEnabled).toBe(true);
    expect('exceptionRecoveryEnabled' in raw).toBe(false);
    expect(loadAgentSettings(tempFile)).toEqual({ productMappingEnabled: false, notifyEnabled: true });
  });

  it('版本不符 / 结构非法时整体按空设置处理，不做部分恢复', () => {
    fs.writeFileSync(tempFile, JSON.stringify({ version: 99, notifyEnabled: false }), 'utf-8');
    expect(loadAgentSettings(tempFile)).toEqual({});
    fs.writeFileSync(tempFile, 'not json', 'utf-8');
    expect(loadAgentSettings(tempFile)).toEqual({});
  });

  it('parse：只接受布尔项，其他类型视为未设置', () => {
    expect(parseAgentSettings({ version: 1, notifyEnabled: 'false', productMappingEnabled: 1 })).toEqual({});
    expect(parseAgentSettings({ version: 1, notifyEnabled: true, productMappingEnabled: null })).toEqual({
      notifyEnabled: true,
    });
  });
});

describe('applyAgentUserSettings（用户设置 > .env 出厂默认）', () => {
  const baseEnv = {
    [PROCESS_ENV_KEYS.agentProductMappingEnabled]: 'true',
    [PROCESS_ENV_KEYS.agentExceptionRecoveryEnabled]: 'true',
    [PROCESS_ENV_KEYS.agentNotifyEnabled]: 'true',
    [PROCESS_ENV_KEYS.agentNotifyTemplateId]: '2125064379419971586',
    [PROCESS_ENV_KEYS.agentNotifyTemplateSource]: 'customer',
  };

  it('用户关掉的开关不被 env 里的 true 盖回来', () => {
    const env = applyAgentUserSettings(baseEnv, { notifyEnabled: false, productMappingEnabled: false });
    expect(readAgentFeatureSwitches(env)).toEqual({ productMappingEnabled: false, exceptionRecoveryEnabled: true });
    expect(readAgentNotificationConfig(env).enabled).toBe(false);
    // 未触碰的 env 项原样保留（模板配置不受影响）
    expect(readAgentNotificationConfig(env).messageTemplateId).toBe('2125064379419971586');
  });

  it('未设置的项沿用 env 默认', () => {
    const env = applyAgentUserSettings(baseEnv, {});
    expect(readAgentFeatureSwitches(env)).toEqual({ productMappingEnabled: true, exceptionRecoveryEnabled: true });
    expect(readAgentNotificationConfig(env).enabled).toBe(true);
  });

  it('用户可反向打开 env 里为 false 的开关', () => {
    const offEnv = { ...baseEnv, [PROCESS_ENV_KEYS.agentNotifyEnabled]: 'false' };
    const env = applyAgentUserSettings(offEnv, { notifyEnabled: true });
    expect(readAgentNotificationConfig(env).enabled).toBe(true);
  });

  it('不修改传入的 base 对象', () => {
    const snapshot = { ...baseEnv };
    applyAgentUserSettings(baseEnv, { notifyEnabled: false });
    expect(baseEnv).toEqual(snapshot);
  });
});
