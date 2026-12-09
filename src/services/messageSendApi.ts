/**
 * apollo-push 消息客户端（仅主进程消费，P3 值守通知通道调用）。
 *
 * 发送接口（2026-12-08 统一收敛）：经网关调 POST /notification/message/send。
 * 旧的手工发送接口 /message-sends 已移除——它在生产网关 bridgex 上未部署，客户正式版通知全部 404。
 * - 校验通过后投递发送任务（受理 ≠ 渠道送达，无同步回执）；
 * - 请求体为接口文档示例的最小集：messageTemplateId + source + variables，receivers 仅在显式配置时携带。
 *   该接口线上尚未发布，字段集未经实测；发布后若返回参数校验错误，按实测补字段。
 *
 * 模板选择：模板 ID 不写死在配置里。dev 与 bridgex 的模板 ID 各不相同，写死必然在其中一个环境失效；
 * 每次发送前经 listCustomerMessageTemplates 查询当前租户的自建模板，按「已激活 + 正文含 {content}」匹配。
 *
 * 主进程约束（与 agentAiConfigApi 同一范式，刻意不走 requestPlatformApi）：
 * - 不主动续期 Token：续期由渲染进程单飞调度负责，两个进程用同一 refresh_token 并发续期
 *   会触发服务端轮换竞态导致登出。本客户端只消费调用方注入的 accessToken；
 * - 请求体不进日志通道：requestPlatformApi 会把 apiParams（含接收人与通知全文）落到
 *   持久化日志并随日志上传，本客户端直接 fetch，敏感负载不出本模块。
 *
 * 状态语义与 notificationApi 对齐（唯一通知通道 apollo-push）：
 * - accepted：服务端返回 data === true（任务已投递到消息队列）；
 * - failed：明确的拒绝（业务错误码 / HTTP 4xx / 契约异常响应）——未产生发送；
 * - unknown：传输层失败、超时或 HTTP 5xx（请求可能已到达，结果未知），由调用方决定是否重发。
 * 本地参数非法时抛错而非返回状态：此时请求未发出，由分发器按"未发送"处理。
 */

import { isRecord, isValidEntityId } from '@/src/utils/typeGuards';
import { joinApiUrl } from '@/src/utils/url';
import { ENVELOPE_SUCCESS_CODES } from '../utils/platformEnvelope';
import type { MessageTemplateSource } from '@/src/types/agent';
import type { NotificationSendResult } from './notificationApi';

/** 经网关调用需带 notification 模块前缀（xctp 网关剥前缀后转发 apollo-push，2026-11-24 实测确认） */
export const MESSAGE_SEND_PATH = '/notification/message/send';
/** 当前租户自建消息模板列表（不分页；2026-12-08 bridgex 实测可用） */
export const MESSAGE_TEMPLATE_LIST_PATH = '/notification/customer/message/templates/list';

/**
 * 单变量文本模板的变量根名：通知全文经该变量传入，发送时作为 variables 的 key。
 * 模板正文在服务端存储为 `{content}`（不带 `$`）；文档里的 `${content}` 是模板引擎的变量引用语法。
 */
export const MESSAGE_SEND_VARIABLE_ROOT_NAME = 'content';

/** 当前租户的一个自建消息模板（已做结构收敛与正文解码） */
export interface MessageTemplateSummary {
  /** 雪花 ID，按十进制数字字符串透传 */
  id: string;
  name: string;
  /** 已激活（服务端 status = A） */
  active: boolean;
  /** 已解码的模板正文；服务端未返回或解码失败时为空串 */
  content: string;
}

export interface MessageSendRequest {
  /**
   * 已激活（status = A）的消息模板 ID。服务端主键为雪花 ID（如 1648173576341270529），
   * 超出 JS 安全整数范围，经 Number 会静默失真，因此全链路按十进制数字字符串透传。
   */
  messageTemplateId: string;
  source: MessageTemplateSource;
  /**
   * 接收人列表；含义由模板绑定渠道决定（钉钉渠道为钉钉 userId）。
   * 空数组表示缺省：服务端回落到模板配置的接收人（2026-11-24 服务端改版后行为，
   * 实测不传/空数组均受理）；显式传入时元素不能为空白（服务端对空白元素同样拒绝）。
   */
  receivers: string[];
  /** 模板变量键值对，key 为模板中的变量根名 */
  variables?: Record<string, unknown>;
}

/** 客户端依赖：网关地址与 access token 由调用方从当前登录态解析并注入，本模块不读取存储、不续期 */
export interface MessageSendClientDeps {
  baseUrl: string;
  accessToken: string;
  timeoutMs?: number;
  /** 测试注入点：仅替换外部网络 I/O */
  fetchImpl?: typeof fetch;
}

/** 平台统一响应信封（R 结构） */
interface PlatformEnvelope {
  code: number | string | undefined;
  success: boolean | undefined;
  msg: unknown;
  data: unknown;
}

/** apollo-push 手工发送业务错误码 → 处理说明（文档第 6 节；417 为实测补充的框架参数校验码） */
const MESSAGE_SEND_ERROR_HINTS: Record<string, string> = {
  417: '请求参数校验失败（如 receivers 缺失/为空/含空白元素），见 msg 中的具体字段',
  '1500006': '消息模板不存在（该来源下无此 messageTemplateId）',
  '1500019': '接收信息不能为空（receivers 为空或含空白元素）',
  '1500021': '推送服务内部异常，需联系推送服务排查',
  '1500030': '消息模板未激活（状态不是启用 A），请先激活',
  '1500031': '消息模板不可用（system 模板未对租户开放，或 customer 模板不属于当前租户）',
  '1500032': '消息模板来源不合法（source 不是 system / customer）',
  '1500033': '缺少必填模板变量（见 msg 中列出的变量名）',
  '1500034': '该渠道暂不支持手工发送（模板绑定了 MQTT 渠道）',
};

/**
 * 将业务错误码映射为可操作的失败说明。
 * msg 里通常带服务端给出的具体缺失项（如 1500033 的变量名列表），原样保留。
 */
export function interpretMessageSendError(code: number | string, msg: string): string {
  const key = String(code);
  const hint = MESSAGE_SEND_ERROR_HINTS[key];
  const reason = msg.trim() || '未知原因';
  return hint ? `推送服务拒绝（${key}）: ${hint}；服务端说明: ${reason}` : `推送服务拒绝（${key}）: ${reason}`;
}

/**
 * 校验 R 信封结构并解出 data；业务失败时抛出带错误码说明的异常。
 * 成功码判定：success 必须为 true，且 code 属于平台网关通用成功码集合（文档为 200；
 * 同网关其它服务存在 0 形态，与 logUploadApi / agentAiConfigApi 的信封判定口径一致）。
 * success 显式为 false 时一律视为失败，即使 code 命中成功码（以服务端显式裁决为准）。
 */
function unwrapEnvelope(payload: unknown): unknown {
  if (!isRecord(payload)) {
    throw new Error(`推送服务响应不是合法的 R 信封（${typeof payload}）`);
  }
  const envelope = payload as unknown as PlatformEnvelope;
  const codeKey = String(envelope.code ?? '');
  const ok = envelope.success === true && ENVELOPE_SUCCESS_CODES.has(codeKey);
  if (!ok) {
    const msg = typeof envelope.msg === 'string' ? envelope.msg : '';
    throw new Error(interpretMessageSendError(envelope.code ?? 'unknown', msg));
  }
  return envelope.data;
}

function assertSendableRequest(request: MessageSendRequest): void {
  if (!isValidEntityId(request.messageTemplateId)) {
    throw new Error(
      `messageTemplateId 必须为正整数 ID 字符串（当前为 ${typeof request.messageTemplateId}，请以字符串形式传入雪花 ID）`
    );
  }
  if (request.source !== 'system' && request.source !== 'customer') {
    throw new Error(`source 必须为 system / customer 之一，当前值: ${request.source}`);
  }
  // receivers 语义（2026-11-24 服务端改版实测）：空数组 = 缺省，回落模板配置的接收人；
  // 显式传入则逐元素非空白校验（服务端对空白元素同样拒绝，本地先行拦截保持口径一致）
  if (!Array.isArray(request.receivers)) {
    throw new Error('receivers 必须为字符串数组（空数组表示缺省，回落模板配置的接收人）');
  }
  if (request.receivers.some((receiver) => !String(receiver).trim())) {
    throw new Error('receivers 元素不能为空白字符串');
  }
}

function buildRequestBody(request: MessageSendRequest): string {
  const body: Record<string, unknown> = {
    messageTemplateId: request.messageTemplateId,
    source: request.source,
  };
  // 接收人缺省时不携带该字段：由服务端回落模板配置的接收人
  if (request.receivers.length > 0) {
    body.receivers = request.receivers;
  }
  if (request.variables && Object.keys(request.variables).length > 0) {
    body.variables = request.variables;
  }
  return JSON.stringify(body);
}

/**
 * 解码模板正文。服务端以 Base64 存储正文（2026-12-08 bridgex 实测：msgContent = base64("{content}")）；
 * 不是合法 Base64 时按原文返回，不因编码差异把一个可用模板判成不可用。
 */
function decodeTemplateContent(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || !/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) {
    return trimmed;
  }
  return Buffer.from(trimmed, 'base64').toString('utf-8');
}

/**
 * 把模板列表接口的一条记录收敛为 MessageTemplateSummary。
 * 结构不符合契约的记录抛错：宁可这次通知显式失败，也不悄悄跳过一条可能就是目标模板的记录。
 */
function parseTemplateRecord(raw: unknown): MessageTemplateSummary {
  if (!isRecord(raw) || !isValidEntityId(raw.id)) {
    throw new Error('消息模板列表含结构非法的记录（id 不是正整数 ID 字符串）');
  }
  return {
    id: raw.id,
    name: typeof raw.name === 'string' ? raw.name : '',
    active: raw.status === 'A',
    content: decodeTemplateContent(typeof raw.msgContent === 'string' ? raw.msgContent : ''),
  };
}

/**
 * 查询当前租户的自建消息模板（只读）。传输失败与业务失败均抛错，由调用方归为"未发送"。
 */
export async function listCustomerMessageTemplates(deps: MessageSendClientDeps): Promise<MessageTemplateSummary[]> {
  const response = await requestJson(deps, 'GET', MESSAGE_TEMPLATE_LIST_PATH, false);
  if (response.status < 200 || response.status >= 300) {
    const detail = extractHttpErrorDetail(response.payload);
    throw new Error(`消息模板查询失败（HTTP ${response.status}）${detail ? `: ${detail}` : ''}`);
  }
  if (response.readError) {
    throw new Error(`消息模板列表响应正文读取失败: ${response.readError}`);
  }
  const data = unwrapEnvelope(response.payload);
  if (!Array.isArray(data)) {
    throw new Error('消息模板列表响应结构异常（data 不是数组）');
  }
  return data.map(parseTemplateRecord);
}

interface RawResponse {
  status: number;
  payload: unknown;
  /** 响应正文读取失败的原因；空串表示读取成功 */
  readError: string;
}

/**
 * 发起一次请求并解析 JSON；网络异常与超时抛出带原因的 Error。
 * GET 不带请求体与 Content-Type（不带该头发 GET 会让部分网关返回 415）。
 * outcomeUnknown：写操作（发送）断连后请求可能已到达服务端，报错须如实说明结果未知；只读查询无此语义。
 */
async function requestJson(
  deps: MessageSendClientDeps,
  method: 'GET' | 'POST',
  path: string,
  outcomeUnknown: boolean,
  body?: string,
  headers: Record<string, string> = {}
): Promise<RawResponse> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.timeoutMs;
  const init: RequestInit = {
    method,
    headers: {
      Accept: '*/*',
      'App-Auth': `bearer ${deps.accessToken}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body } : {}),
  };
  let response: Response;
  if (timeoutMs !== undefined) {
    init.signal = AbortSignal.timeout(timeoutMs);
  }
  try {
    response = await fetchImpl(joinApiUrl(deps.baseUrl, path), init);
  } catch (error) {
    // 只携带错误名，不带请求体与 URL：错误对象可能含敏感负载
    const reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    const unknownNote = outcomeUnknown ? '，结果未知' : '';
    throw new Error(`请求未获有效响应（可能超时或网络中断${unknownNote}）: ${reason}`);
  }

  let text = '';
  let readError = '';
  try {
    text = await response.text();
  } catch (error) {
    // 正文读取失败不吞掉原因：后续无法解析受理结果时，详情要如实指向这一层
    readError = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  }
  let payload: unknown = null;
  if (text.trim()) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = text;
    }
  }
  return { status: response.status, payload, readError };
}

/** 从非 2xx 响应中提取服务端给出的说明（只取 msg，不回显整个响应体） */
function extractHttpErrorDetail(payload: unknown): string {
  if (isRecord(payload) && typeof payload.msg === 'string' && payload.msg.trim()) {
    return payload.msg.trim().slice(0, 160);
  }
  return '';
}

/**
 * 投递一次发送。返回受理状态：
 * - accepted：data === true（任务已投递到消息队列，非渠道送达回执）；
 * - failed：明确拒绝（R 信封业务失败如缺变量/模板不可用、HTTP 4xx）——请求已到达且被拒，未产生发送；
 * - unknown：结果未知（超时/断连、HTTP 5xx 网关或服务端故障）——请求可能未到达推送服务，
 *   重发是安全的；由调用方按幂等键决策。
 * requestId 作为 X-Request-ID 头：不同值视为不同请求，绕开 10 秒重复提交保护。
 * 本地参数非法时抛错（请求未发出），由调用方按"未发送"处理。
 */
export async function sendMessage(
  request: MessageSendRequest,
  requestId: string,
  deps: MessageSendClientDeps
): Promise<NotificationSendResult> {
  assertSendableRequest(request);
  const trimmedRequestId = requestId.trim();
  if (!trimmedRequestId) {
    throw new Error('requestId（X-Request-ID）不能为空');
  }

  let response: RawResponse;
  try {
    response = await requestJson(deps, 'POST', MESSAGE_SEND_PATH, true, buildRequestBody(request), {
      'X-Request-ID': trimmedRequestId,
    });
  } catch (error) {
    return { status: 'unknown', detail: error instanceof Error ? error.message : String(error) };
  }

  // HTTP 层已明确失败：不解析 R 信封（网关错误页通常不是 JSON）
  // 4xx = 请求已到达且被拒（未产生发送）；5xx = 网关/服务端故障，请求可能未到达推送服务
  if (response.status < 200 || response.status >= 300) {
    const detail = extractHttpErrorDetail(response.payload);
    const suffix = detail ? `: ${detail}` : '';
    if (response.status >= 500) {
      return {
        status: 'unknown',
        detail: `推送服务链路异常（HTTP ${response.status}，请求可能未到达，结果未知）${suffix}`,
      };
    }
    return { status: 'failed', detail: `推送服务拒绝（HTTP ${response.status}）${suffix}` };
  }

  let data: unknown;
  if (response.readError) {
    // 2xx 但正文不可读：受理裁决在信封里，读不出来就是结果未知（不能谎报"未发送"）
    return {
      status: 'unknown',
      detail: `推送服务响应正文读取失败，无法确认受理结果（HTTP ${response.status}）: ${response.readError}`,
    };
  }
  try {
    data = unwrapEnvelope(response.payload);
  } catch (error) {
    return { status: 'failed', detail: error instanceof Error ? error.message : String(error) };
  }

  if (data !== true) {
    return { status: 'failed', detail: `推送服务返回异常 data（期望 true，实际: ${JSON.stringify(data)}）` };
  }
  return { status: 'accepted', detail: `推送服务已受理（X-Request-ID: ${trimmedRequestId}）` };
}
