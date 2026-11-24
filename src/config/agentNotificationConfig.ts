/**
 * Agent 值守消息通知配置（仅主进程消费，P3 异常诊断与通知工作流读取）。
 *
 * 唯一通道为 apollo-push（2026-11-23 决策，webhook 群机器人通道已移除）：
 * - 经文旅平台网关调 apollo-push 手工发送接口（POST /notification/message-sends，单变量文本模板 ${content}，钉钉渠道）；
 * - 凭据沿用桌面端平台登录态，无地址/密钥类新配置；
 * - 必填两项：模板 ID（雪花 ID 字符串）、模板来源（system/customer）；
 *   接收人可选（2026-11-24 服务端改版）：不配置时发送空 receivers，服务端回落模板配置的接收人。
 *
 * Fail-Fast：开关开启而必要配置缺失或取值非法时立即抛错并指明键名，禁止静默跳过通知或用占位值兜底。
 * 遗留的 webhook 环境变量（WEBHOOK_TYPE / WEBHOOK_URL / DINGTALK_SECRET）已不被读取：
 * 若仍配置会显式报错指明通道已移除，避免值守告警静默失效。
 */

import { PROCESS_ENV_KEYS } from '@/src/types/env';
import { type EnvSource, readTrimmedEnv, isEnabledEnvValue, readPositiveIntEnv } from '@/src/config/agentEnvReader';
import { isValidEntityId } from '@/src/utils/typeGuards';
import type { MessageTemplateSource } from '@/src/types/agent';

/** 通道已移除的遗留 webhook 环境变量（真实网关键名）：仍在配置时显式报错，绝不静默忽略 */
export const REMOVED_WEBHOOK_ENV_KEYS: readonly string[] = [
  'SMARTLINK_AGENT_NOTIFY_WEBHOOK_TYPE',
  'SMARTLINK_AGENT_NOTIFY_WEBHOOK_URL',
  'SMARTLINK_AGENT_NOTIFY_DINGTALK_SECRET',
];

export interface AgentNotificationConfig {
  enabled: boolean;
  timeoutMs: number;
  /**
   * 消息模板 ID（必须已激活，status = A）。服务端为雪花 ID，超出 JS 安全整数范围，
   * 全链路按字符串保存与透传，绝不经 Number 转换（会静默失真为另一个 ID）。空串表示未配置。
   */
  messageTemplateId: string;
  /** 模板来源：system / customer（两类主键独立，不能猜） */
  messageTemplateSource: MessageTemplateSource;
  /**
   * 接收人列表（钉钉渠道为钉钉 userId）；可选：空数组表示未配置，
   * 发送时服务端回落到推送服务模板配置的接收人（2026-11-24 服务端改版）。
   */
  receivers: string[];
}

export const DEFAULT_AGENT_NOTIFY_TIMEOUT_MS = 10_000;

function parseTemplateId(raw: string): string {
  // 雪花 ID 超 JS 安全整数范围，只做格式校验、不经 Number；
  // 报错只回显位数不回显原值，与其它配置项"只报键名"的口径一致
  const length = raw.length;
  if (!isValidEntityId(raw)) {
    throw new Error(`环境变量 ${PROCESS_ENV_KEYS.agentNotifyTemplateId} 必须为正整数 ID，当前值非法（${length} 字符）`);
  }
  return raw;
}

function parseTemplateSource(raw: string): MessageTemplateSource {
  const candidate = raw.toLowerCase();
  if (candidate !== 'system' && candidate !== 'customer') {
    throw new Error(
      `环境变量 ${PROCESS_ENV_KEYS.agentNotifyTemplateSource} 必须为 system / customer 之一，当前值非法: ${raw}`
    );
  }
  return candidate;
}

/** 接收人逗号分隔；服务端同样按逗号拼接后去重，此处仅做空白过滤与去重 */
function parseReceivers(raw: string): string[] {
  const receivers = raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return Array.from(new Set(receivers));
}

export function readAgentNotificationConfig(env: EnvSource = process.env): AgentNotificationConfig {
  const enabledRaw = readTrimmedEnv(env, 'agentNotifyEnabled');
  const enabled = isEnabledEnvValue(enabledRaw);

  // 遗留 webhook 配置显式拒绝：通道已移除，静默忽略会让值守告警无声失效
  const removedKeys = REMOVED_WEBHOOK_ENV_KEYS.filter((key) => (env[key] ?? '').trim() !== '');
  if (removedKeys.length > 0) {
    throw new Error(
      `群机器人 webhook 通道已移除（2026-11-23），以下环境变量不再生效且必须删除: ${removedKeys.join(', ')}。` +
        `请改用 apollo-push 通道: ${PROCESS_ENV_KEYS.agentNotifyTemplateId} / ${PROCESS_ENV_KEYS.agentNotifyTemplateSource} / ${PROCESS_ENV_KEYS.agentNotifyReceivers}（配置示例见 .env.example）。`
    );
  }

  const templateIdRaw = readTrimmedEnv(env, 'agentNotifyTemplateId');
  const templateSourceRaw = readTrimmedEnv(env, 'agentNotifyTemplateSource');
  const receiversRaw = readTrimmedEnv(env, 'agentNotifyReceivers');

  // 已提供的取值必须立即校验（即使功能关闭），让配置错误在启动阶段暴露而非静默沉睡
  const config: AgentNotificationConfig = {
    enabled,
    timeoutMs: readPositiveIntEnv(env, 'agentNotifyTimeoutMs', DEFAULT_AGENT_NOTIFY_TIMEOUT_MS),
    messageTemplateId: templateIdRaw ? parseTemplateId(templateIdRaw) : '',
    messageTemplateSource: templateSourceRaw ? parseTemplateSource(templateSourceRaw) : 'system',
    receivers: receiversRaw ? parseReceivers(receiversRaw) : [],
  };

  if (!enabled) {
    return config;
  }

  const missingKeys: string[] = [];
  if (!templateIdRaw) missingKeys.push(PROCESS_ENV_KEYS.agentNotifyTemplateId);
  if (!templateSourceRaw) missingKeys.push(PROCESS_ENV_KEYS.agentNotifyTemplateSource);
  // receivers 可选（2026-11-24 服务端改版）：不配置时发送走模板兜底接收人（推送服务侧维护）

  if (missingKeys.length > 0) {
    throw new Error(
      `Agent 通知已开启但配置缺失: ${missingKeys.join(', ')}。请在环境配置文件中补齐后重启应用。`
    );
  }

  return config;
}
