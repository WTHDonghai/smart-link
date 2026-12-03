/**
 * Agent 本地设置叠加层：把用户在设置页调整过的开关盖到环境变量源之上。
 *
 * 背景：Agent 的功能开关 / 通知开关原本只读 process.env（打包时固化的出厂默认），
 * 客户无法在客户端关闭。现在用户设置持久化在主进程 userData（见 electron/agentSettingsStore），
 * 运行时由本模块合成一个 EnvSource 喂给 readAgentFeatureSwitches / readAgentNotificationConfig，
 * 两个读取函数本身零改动。
 *
 * 优先级：用户显式设置 > 环境变量。用户关掉的开关不会被 env 里的 true 盖回来；
 * 用户没碰过的项回落 env 默认。纯函数、不触碰 process.env，便于 100% 真实逻辑单测。
 */

import { PROCESS_ENV_KEYS } from '@/src/types/env';
import type { EnvSource } from '@/src/config/agentEnvReader';
import type { AgentUserSettings } from '@/src/types/agent';

/** 用户设置项 → 环境变量键名（与 agentEnvReader 的 PROCESS_ENV_KEYS 同源） */
const SETTING_ENV_KEYS = {
  productMappingEnabled: 'agentProductMappingEnabled',
  exceptionRecoveryEnabled: 'agentExceptionRecoveryEnabled',
  notifyEnabled: 'agentNotifyEnabled',
} as const satisfies Record<keyof AgentUserSettings, keyof typeof PROCESS_ENV_KEYS>;

/** 合成环境变量源：base 之上盖用户显式设置的开关 */
export function applyAgentUserSettings(base: EnvSource, settings: AgentUserSettings): EnvSource {
  const overlay: EnvSource = { ...base };
  for (const [settingKey, envKeyName] of Object.entries(SETTING_ENV_KEYS)) {
    const value = settings[settingKey as keyof AgentUserSettings];
    if (value === undefined) continue;
    overlay[PROCESS_ENV_KEYS[envKeyName]] = value ? 'true' : 'false';
  }
  return overlay;
}
