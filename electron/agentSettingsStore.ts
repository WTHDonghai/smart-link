import path from 'node:path';
import fs from 'node:fs';
import { resolveUserDataDir } from '../src/crawler/paths';
import { logger } from '../src/services/logger';
import { describeErrorMessage } from '../src/utils/errorCauses';
import type { AgentSettingKey, AgentUserSettings } from '../src/types/agent';

/**
 * Agent 本地设置（AI 开关 / 钉钉通知开关）：持久化于主进程 userData。
 *
 * 设计约束与 updateSettingsStore 一致：三态开关（未设置 / true / false），
 * 未设置即沿用 .env 出厂默认；结构非法整体判无效并按默认处理（全部未设置）。
 */
const SETTINGS_FORMAT_VERSION = 1;

/** 全部可持久化的开关键；IPC 更新与文件读写共用同一份，避免三处手抄 */
export const AGENT_SETTING_KEYS: readonly AgentSettingKey[] = ['productMappingEnabled', 'exceptionRecoveryEnabled', 'notifyEnabled'];

/** 获取 Electron 标准用户数据目录下的 Agent 设置文件路径 */
export function getAgentSettingsFile(): string {
  return path.join(resolveUserDataDir(), 'agent-settings.json');
}

/**
 * 校验并收敛设置载荷：结构非法整体判无效（返回 null），不做部分恢复。
 * 每个开关只接受 boolean；缺失或为 null 视为「未设置」（沿用出厂默认）。
 */
export function parseAgentSettings(parsed: unknown): AgentUserSettings {
  const settings: AgentUserSettings = {};
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return settings;
  }
  const record = parsed as Record<string, unknown>;
  if (record.version !== SETTINGS_FORMAT_VERSION) {
    return settings;
  }
  for (const key of AGENT_SETTING_KEYS) {
    if (typeof record[key] === 'boolean') {
      settings[key] = record[key] as boolean;
    }
  }
  return settings;
}

/**
 * 读取 Agent 设置。文件缺失属正常态（从未调整过设置），静默返回空设置（全部沿用出厂默认）；
 * 版本不符或读取异常时显式 WARN 后按空设置处理（设置读取是尽力恢复，不阻断启动）
 */
export function loadAgentSettings(filePath = getAgentSettingsFile()): AgentUserSettings {
  try {
    if (!fs.existsSync(filePath)) {
      return {};
    }
    const raw = fs.readFileSync(filePath, 'utf-8');
    if (!raw.trim()) {
      return {};
    }
    const settings = parseAgentSettings(JSON.parse(raw));
    return settings;
  } catch (error) {
    logger.warn('[Agent] 读取设置文件异常，已按出厂默认处理', {
      module: 'SYSTEM',
      details: `${describeErrorMessage(error)} | 文件: ${filePath}`,
    });
    return {};
  }
}

/**
 * 持久化 Agent 设置至标准用户数据目录（0o600 权限）
 */
export function saveAgentSettings(
  settings: AgentUserSettings,
  filePath = getAgentSettingsFile()
): { success: boolean; error?: string } {
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const payload: Record<string, unknown> = {
      version: SETTINGS_FORMAT_VERSION,
      savedAt: new Date().toISOString(),
    };
    for (const key of AGENT_SETTING_KEYS) {
      if (typeof settings[key] === 'boolean') {
        payload[key] = settings[key];
      }
    }
    fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), {
      encoding: 'utf-8',
      mode: 0o600,
    });
    return { success: true };
  } catch (error) {
    const message = `写入 Agent 设置失败: ${describeErrorMessage(error)}`;
    logger.warn('[Agent] 写入设置文件异常', {
      module: 'SYSTEM',
      details: message,
    });
    return { success: false, error: message };
  }
}
