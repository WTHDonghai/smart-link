/**
 * apollo-push 手工发送消息客户端（仅主进程消费，P3 值守通知通道调用）。
 *
 * 依据《手工发送通知接口调用说明》（apollo-push /message-sends）：
 * - POST /message-sends 校验通过后投递发送任务（受理 ≠ 渠道送达，无同步回执）；
 * - 同一租户相同请求体约 10 秒内重复提交会被拒绝；需要精确控制幂等时
 *   传 X-Request-ID（不同值视为不同请求）。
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
export const MESSAGE_SEND_PATH = '/notification/message-sends';

/** 单变量文本模板的变量根名：模板 msgContent 配置为 `${content}`，通知全文经该变量传入 */
export const MESSAGE_SEND_VARIABLE_ROOT_NAME = 'content';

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
    receivers: request.receivers,
  };
  if (request.variables && Object.keys(request.variables).length > 0) {
    body.variables = request.variables;
  }
  return JSON.stringify(body);
}

interface RawResponse {
  status: number;
  payload: unknown;
  /** 响应正文读取失败的原因；空串表示读取成功 */
  readError: string;
}

/** 发起一次请求并解析 JSON；网络异常与超时原样向上抛，由调用方归类为 unknown */
async function postJson(
  deps: MessageSendClientDeps,
  path: string,
  body: string,
  headers: Record<string, string>
): Promise<RawResponse> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.timeoutMs;
  const init: RequestInit = {
    method: 'POST',
    headers: { Accept: '*/*', 'Content-Type': 'application/json', 'App-Auth': `bearer ${deps.accessToken}`, ...headers },
    body,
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
    throw new Error(`发送请求未获有效响应（可能超时或网络中断，结果未知）: ${reason}`);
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
 * 投递一次手工发送。返回受理状态：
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
    response = await postJson(deps, MESSAGE_SEND_PATH, buildRequestBody(request), {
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
