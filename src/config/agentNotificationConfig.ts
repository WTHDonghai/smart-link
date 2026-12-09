/**
 * Agent 值守消息通知配置（仅主进程消费，P3 异常诊断与通知工作流读取）。
 *
 * 唯一通道为 apollo-push（2026-11-23 决策，webhook 群机器人通道已移除）：
 * - 经文旅平台网关调 apollo-push 发送接口（POST /notification/message/send，单变量文本模板，变量 content，钉钉渠道）；
 * - 凭据沿用桌面端平台登录态，无地址/密钥类新配置；
 * - 模板不再配置：dev 与生产网关的模板 ID 各不相同，写死必然在其中一个环境失效。
 *   发送前由 notificationApi 从推送服务查询当前租户的自建模板并自动匹配（见 selectNotificationTemplate）；
 * - 接收人可选：不配置时发送回落模板配置的接收人。
 *
 * Fail-Fast：开关开启而必要配置取值非法时立即抛错并指明键名，禁止静默跳过通知或用占位值兜底。
 * 遗留的 webhook 环境变量（WEBHOOK_TYPE / WEBHOOK_URL / DINGTALK_SECRET）与已废弃的模板环境变量
 * （TEMPLATE_ID / TEMPLATE_SOURCE）不再被读取：仍配置会显式报错，避免值守告警静默失效。
 */

import { PROCESS_ENV_KEYS } from '@/src/types/env';
import { type EnvSource, readTrimmedEnv, isEnabledEnvValue, readPositiveIntEnv } from '@/src/config/agentEnvReader';

/**
 * 不再被读取的环境变量，仍配置时显式报错：
 * - webhook 三项：通道已移除（2026-11-23）；
 * - 模板两项：2026-12-08 起模板改为从推送服务接口获取，写死的模板 ID 在不同环境必然失效。
 * 静默忽略会让值守告警无声失效，或让人误以为配置的模板仍在生效。
 */
export const REMOVED_WEBHOOK_ENV_KEYS: readonly string[] = [
  'SMARTLINK_AGENT_NOTIFY_WEBHOOK_TYPE',
  'SMARTLINK_AGENT_NOTIFY_WEBHOOK_URL',
  'SMARTLINK_AGENT_NOTIFY_DINGTALK_SECRET',
];
export const REMOVED_TEMPLATE_ENV_KEYS: readonly string[] = [
  PROCESS_ENV_KEYS.agentNotifyTemplateId,
  PROCESS_ENV_KEYS.agentNotifyTemplateSource,
];

export interface AgentNotificationConfig {
  enabled: boolean;
  timeoutMs: number;
  /**
   * 接收人列表（钉钉渠道为钉钉 userId）；可选：空数组表示未配置，
   * 发送时服务端回落到推送服务模板配置的接收人（2026-11-24 服务端改版）。
   */
  receivers: string[];
}

export const DEFAULT_AGENT_NOTIFY_TIMEOUT_MS = 10_000;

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

  // 遗留配置显式拒绝：静默忽略会让值守告警无声失效，或让人误以为写死的模板仍在生效
  const configured = (keys: readonly string[]): string[] => keys.filter((key) => (env[key] ?? '').trim() !== '');
  const removedWebhookKeys = configured(REMOVED_WEBHOOK_ENV_KEYS);
  if (removedWebhookKeys.length > 0) {
    throw new Error(
      `群机器人 webhook 通道已移除（2026-11-23），以下环境变量不再生效且必须删除: ${removedWebhookKeys.join(', ')}。` +
        `请改用 apollo-push 通道: ${PROCESS_ENV_KEYS.agentNotifyEnabled}（配置示例见 .env.example）。`
    );
  }
  const removedTemplateKeys = configured(REMOVED_TEMPLATE_ENV_KEYS);
  if (removedTemplateKeys.length > 0) {
    throw new Error(
      `通知模板已改为从推送服务接口自动获取（2026-12-08），以下环境变量不再生效且必须删除: ${removedTemplateKeys.join(', ')}。` +
        '值守通知模板请在推送服务台维护：当前租户的自建模板，渠道钉钉，正文 {content}（不带 $），状态激活。'
    );
  }

  const receiversRaw = readTrimmedEnv(env, 'agentNotifyReceivers');

  // 已提供的取值必须立即校验（即使功能关闭），让配置错误在启动阶段暴露而非静默沉睡
  return {
    enabled,
    timeoutMs: readPositiveIntEnv(env, 'agentNotifyTimeoutMs', DEFAULT_AGENT_NOTIFY_TIMEOUT_MS),
    receivers: receiversRaw ? parseReceivers(receiversRaw) : [],
  };
}
