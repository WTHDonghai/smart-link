/**
 * Agent 配置环境变量读取公共件（agentModelConfig / agentNotificationConfig 共用）。
 *
 * 约束：值仅来源于主进程环境变量；报错只回显键名，绝不回显密钥、地址等敏感值。
 */

import { PROCESS_ENV_KEYS, type ProcessEnvKeyName } from '@/src/types/env';

export type EnvSource = Record<string, string | undefined>;

/** 布尔开关的统一真值集合（1/true/yes/on，大小写不敏感） */
const ENABLED_VALUES = new Set(['1', 'true', 'yes', 'on']);

export function readTrimmedEnv(env: EnvSource, keyName: ProcessEnvKeyName): string {
  return (env[PROCESS_ENV_KEYS[keyName]] ?? '').trim();
}

export function isEnabledEnvValue(raw: string): boolean {
  return ENABLED_VALUES.has(raw.toLowerCase());
}

/**
 * 读取正整数配置项；未配置时返回 fallback。
 * 只接受纯十进制写法：Number() 会把 '0x10'、'1e3' 当合法数字放行，
 * 对超时/并发这类数值一旦误配会让功能静默异常，故显式拒绝。
 */
export function readPositiveIntEnv(
  env: EnvSource,
  keyName: ProcessEnvKeyName,
  fallback: number
): number {
  const raw = readTrimmedEnv(env, keyName);
  if (!raw) return fallback;
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new Error(`环境变量 ${PROCESS_ENV_KEYS[keyName]} 必须为正整数，当前值非法: ${raw}`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`环境变量 ${PROCESS_ENV_KEYS[keyName]} 超出安全整数范围，当前值非法: ${raw}`);
  }
  return parsed;
}
