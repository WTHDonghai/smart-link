/**
 * Agent 值守消息推送客户端（仅主进程消费，P3 异常诊断工作流调用）。
 *
 * 唯一通知通道为 apollo-push（2026-11-23 决策，webhook 群机器人通道已移除）：
 * - 经文旅平台网关调 POST /notification/message/send（2026-12-08 统一，旧 /message-sends 已移除），
 *   钉钉渠道 + 单变量文本模板（变量 content，正文存储形态 {content}）；
 * - 模板不写死：发送前从推送服务查询当前租户的自建模板，按「已激活 + 正文含 {content}」匹配；
 * - 登录态复用桌面端会话，主进程不续期（约束详见 messageSendApi 头注释）；
 * - 服务端只承诺受理（任务投递到消息队列），无送达回执，状态收敛为
 *   accepted（受理）/ failed（明确拒绝）/ unknown（结果未知）；
 * - 通知文案使用确定性模板构造（不经过模型），必填字段缺失时立即报错，不用占位值兜底；
 *   接口四要素块逐字段限长，保证接口类异常的通知一定发得出去。
 */

import type { AgentNotificationConfig } from '../config/agentNotificationConfig';
import type { ApiFailureContext } from '../types/agent';
import {
  listCustomerMessageTemplates,
  sendMessage,
  MESSAGE_SEND_VARIABLE_ROOT_NAME,
  type MessageSendClientDeps,
  type MessageTemplateSummary,
} from './messageSendApi';
import { getPlatformBaseUrl, loadTokensFromStorage } from './platformAuth';

/** 钉钉渠道文本消息上限 2048 字节；预留安全余量并禁止悄悄截断 */
export const MAX_NOTIFICATION_TEXT_LENGTH = 2000;

export type NotificationSendStatus = 'accepted' | 'failed' | 'unknown';

export interface NotificationSendResult {
  status: NotificationSendStatus;
  /** accepted: 受理回执摘要；failed/unknown: 具体原因 */
  detail: string;
}

export interface IncidentNotificationInput {
  hotelName: string;
  channelName: string;
  /** 已脱敏的订单号 */
  orderNo: string;
  /** 已观察事实与处置结论，每行一条（必须已脱敏） */
  summaryLines: string[];
  /** 人工需要执行的下一步 */
  manualAction: string;
  /** 本机可查询的处理记录编号（如 AG-20261015-xxxx） */
  traceRef: string;
  /**
   * 接口诊断上下文（可选，接口调用失败时提供）：租户/接口/HTTP 状态码/响应实体摘录。
   * 明文不脱敏（便于用户核对订单信息）；各字段在文案内按上限截断，保证通知一定发得出去。
   */
  apiFailure?: ApiFailureContext | null;
}

/**
 * 通知内接口要素各字段的展示上限。
 * 四要素块总预算 = 租户 40 + 接口 200 + 实体 300 + 标签，合计远小于通知上限；
 * 完整现场不靠通知承载，按处理记录号查任务日志。
 */
const API_FIELD_LIMITS = {
  tenantId: 40,
  apiLine: 200,
  excerpt: 300,
} as const;

function requireNonEmpty(value: string, fieldName: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`值守通知内容缺少必须字段: ${fieldName}`);
  }
  return trimmed;
}

function clip(value: string, maxLength: number): string {
  const normalized = value.replace(/\s+/g, ' ').trim();
  return normalized.length > maxLength ? `${normalized.slice(0, maxLength)}…` : normalized;
}

/** 接口四要素块：失败租户 / 失败接口 / 响应代码 / 响应实体（字段逐个限长，不撑爆通知） */
function buildApiFailureLines(apiFailure: ApiFailureContext): string[] {
  const apiLine = clip(`${apiFailure.apiMethod} ${apiFailure.apiUrl}`, API_FIELD_LIMITS.apiLine) || '（未观测到接口地址）';
  const statusText = apiFailure.httpStatus === null ? '未获得 HTTP 响应' : `HTTP ${apiFailure.httpStatus}`;
  return [
    `失败租户：${clip(apiFailure.tenantId, API_FIELD_LIMITS.tenantId) || 'unknown'}`,
    `失败接口：${apiLine}`,
    `响应代码：${statusText}`,
    `响应实体：${clip(apiFailure.apiResponseExcerpt, API_FIELD_LIMITS.excerpt) || '（响应体为空）'}`,
  ];
}

/**
 * 构造确定性的值守异常通知文案（设计 8.1 示例形态）。
 * 必填字段缺失时显式报错，禁止用占位值兜底；接口四要素块按字段上限截断（见 API_FIELD_LIMITS），
 * 其余字段超长仍显式报错——它们全部来自本地模板且有契约长度约束，超长只可能是代码缺陷。
 */
export function buildIncidentNotificationText(input: IncidentNotificationInput): string {
  const hotelName = requireNonEmpty(input.hotelName, 'hotelName');
  const channelName = requireNonEmpty(input.channelName, 'channelName');
  const orderNo = requireNonEmpty(input.orderNo, 'orderNo');
  const manualAction = requireNonEmpty(input.manualAction, 'manualAction');
  const traceRef = requireNonEmpty(input.traceRef, 'traceRef');

  if (!Array.isArray(input.summaryLines) || input.summaryLines.length === 0) {
    throw new Error('值守通知内容缺少必须字段: summaryLines（至少一条已观察事实）');
  }
  const summaryLines = input.summaryLines.map((line, index) => {
    const trimmed = requireNonEmpty(line, `summaryLines[${index}]`);
    return trimmed;
  });

  const lines = [
    '【SmartLink 值守提醒】',
    `${hotelName} 的${channelName}订单 ${orderNo} 暂未完成搬单。`,
    ...summaryLines,
    ...(input.apiFailure ? buildApiFailureLines(input.apiFailure) : []),
    `请人工处理：${manualAction}`,
    `处理记录：${traceRef}`,
  ];
  const text = lines.join('\n');

  if (text.length > MAX_NOTIFICATION_TEXT_LENGTH) {
    throw new Error(
      `值守通知内容超出 ${MAX_NOTIFICATION_TEXT_LENGTH} 字上限（当前 ${text.length} 字），请精简事实描述，禁止悄悄截断`
    );
  }
  return text;
}

export interface SendNotificationOptions {
  /** 幂等键（X-Request-ID）：服务端按请求体去重 10 秒，本键让每次发送都是独立请求 */
  requestId?: string;
}

/** 文案守卫：空文案与超长一律拒绝，禁止悄悄截断（请求不发出） */
function assertNotifiableText(text: string): void {
  if (!text.trim()) {
    throw new Error('通知内容不能为空');
  }
  if (text.length > MAX_NOTIFICATION_TEXT_LENGTH) {
    throw new Error(
      `通知内容超出 ${MAX_NOTIFICATION_TEXT_LENGTH} 字上限（当前 ${text.length} 字），禁止悄悄截断`
    );
  }
}

/**
 * 解析 apollo-push 通道所需的登录态。Access Token 仅 60 秒有效、由渲染进程续期后同步到主进程；
 * 主进程不主动续期（避免与渲染进程争用同一 refresh_token 触发服务端轮换竞态），
 * 因此同步间隙内 Token 可能已过期——此时如实返回"未发送"，而非发一个注定 401 的请求。
 */
function resolveApolloPushDeps(config: AgentNotificationConfig): { ok: true; deps: MessageSendClientDeps } | { ok: false; reason: string } {
  const tokens = loadTokensFromStorage();
  if (!tokens?.accessToken || tokens.expiresAt <= Date.now()) {
    return { ok: false, reason: '平台授权缺失或已过期（等待自动续期同步），本次通知未发送' };
  }
  return {
    ok: true,
    deps: { baseUrl: getPlatformBaseUrl(), accessToken: tokens.accessToken, timeoutMs: config.timeoutMs },
  };
}

/**
 * 模板正文里变量占位符的写法。服务端存储的正文不带 `$` 前缀
 * （2026-12-08 bridgex 实测：模板「异常通知」msgContent = base64("{content}")，解码后是 `{content}`）。
 * 文档里的 `${content}` 是模板引擎的变量引用语法，不是存储形态；按 `${content}` 匹配会一个都命不中。
 */
export const TEMPLATE_VARIABLE_PLACEHOLDER = `{${MESSAGE_SEND_VARIABLE_ROOT_NAME}}`;

/**
 * 从当前租户的自建模板中选出值守通知模板。
 * 模板 ID 不写死在配置里：按「已激活 + 正文为单变量 {content}」匹配。
 * - 命中 0 个或多个都显式报错，不猜、不取第一个——发错模板等于把告警发给错误的人或渲染成错误的内容；
 * - 多个命中时列出候选 ID 与名称，便于在推送服务台停用多余的模板。
 */
export function selectNotificationTemplate(templates: readonly MessageTemplateSummary[]): MessageTemplateSummary {
  const matches = templates.filter(
    (template) => template.active && template.content.includes(TEMPLATE_VARIABLE_PLACEHOLDER)
  );
  if (matches.length === 1) {
    return matches[0];
  }
  const describe = (list: readonly MessageTemplateSummary[]): string =>
    list.map((template) => `${template.id}（${template.name || '未命名'}）`).join('、') || '无';
  if (matches.length === 0) {
    throw new Error(
      `未找到可用的值守通知模板：当前租户没有「已激活且正文含 ${TEMPLATE_VARIABLE_PLACEHOLDER}」的自建消息模板` +
        `（现有自建模板 ${templates.length} 个: ${describe(templates)}）。请在推送服务台创建或激活模板。`
    );
  }
  throw new Error(
    `值守通知模板不唯一：有 ${matches.length} 个「已激活且正文含 ${TEMPLATE_VARIABLE_PLACEHOLDER}」的自建消息模板` +
      `（${describe(matches)}）。请在推送服务台只保留一个激活的值守通知模板。`
  );
}

/**
 * 发送一条值守通知文本（唯一通道 apollo-push）。
 * 模板由推送服务实时查询得到（不读配置里的模板 ID），发送前先查后发，共两次请求。
 * 返回契约：accepted（服务受理）/ failed（明确拒绝，含登录态缺失即"未发送"）/ unknown（结果未知）；
 * 空文案、超长、缺 requestId 时抛错，请求不发出。
 */
export async function sendAgentNotification(
  config: AgentNotificationConfig,
  text: string,
  options?: SendNotificationOptions
): Promise<NotificationSendResult> {
  assertNotifiableText(text);

  const requestId = options?.requestId?.trim();
  if (!requestId) {
    throw new Error('通知发送需要 requestId（X-Request-ID）作为幂等键');
  }
  const resolved = resolveApolloPushDeps(config);
  if (!resolved.ok) {
    // 请求未发出：归 failed 而非 unknown，避免把"未登录"误报成"网络结果未知"并错误登记去重窗口
    return { status: 'failed', detail: resolved.reason };
  }

  let template: MessageTemplateSummary;
  try {
    template = selectNotificationTemplate(await listCustomerMessageTemplates(resolved.deps));
  } catch (error) {
    // 查询失败或模板不唯一：本次通知未发出，如实归 failed（不登记去重窗口，下次异常可再尝试）
    const reason = error instanceof Error ? error.message : String(error);
    return { status: 'failed', detail: `值守通知模板获取失败，本次通知未发送: ${reason}` };
  }

  return sendMessage(
    {
      messageTemplateId: template.id,
      source: 'customer',
      receivers: config.receivers,
      variables: { [MESSAGE_SEND_VARIABLE_ROOT_NAME]: text },
    },
    requestId,
    resolved.deps
  );
}
