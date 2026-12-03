/**
 * 桌面发布：向平台登记一个已上传的应用版本（发布接口客户端）。
 *
 * 契约来源：Apifox 项目 2649652 接口 492210278「发布应用版本」
 *   POST /toolkit/admin/toolbox/apps/{appId}/versions
 *   鉴权：App-Auth: bearer <accessToken>（与桌面端平台调用同一种 token）
 *
 * Apifox 上请求体与 200 响应的模型为空（内联模型 318033229 / 318033231 未维护），
 * 字段以平台方提供的 curl 示例为准：
 *   { version, platform, objectKey, sha512, fileSize, updateType, releaseNotes, rolloutMode }
 *
 * 关键约束：
 * - sha512 / fileSize 直接取自 latest.yml（客户端下载后用同一份 latest.yml 校验，必须一致），不用本地文件重算；
 * - objectKey 是安装包对象键，平台据此推导 downloadDirectory（查询接口返回的就是它），发布入参不含路径目录；
 * - 发布是不可逆的外部动作，一发布所有开了自动更新的客户端即收到推送；调用方必须做二次确认。
 *
 * 鉴权约定：baseUrl / accessToken 由调用方注入，本模块不读取登录态、不续期 Token。
 */

import { judgeEnvelope, unwrapEnvelopeData } from '@/src/utils/platformEnvelope';
import { joinApiUrl } from '@/src/utils/url';
import { isRecord } from '@/src/utils/typeGuards';
import { parseSemVer } from '@/src/utils/semver';
import {
  buildDesktopReleaseObjectKey,
  DESKTOP_RELEASE_PLATFORM,
  WINDOWS_UPDATE_INFO_FILE_NAME,
} from './desktopReleaseManifest';

/** 工具箱管理端路由前缀（与查询接口 /toolkit/toolbox/apps/{appId}/updates 同模块，发布在 /admin 下） */
export const TOOLKIT_ADMIN_MODULE = 'toolkit/admin';
/** 桌面端在平台登记的应用 ID */
export const DEFAULT_APP_ID = 'smart-link';
/** 平台只发 Windows x64 NSIS 安装器 */
export const RELEASE_PLATFORM = 'windows';
export const RELEASE_UPDATE_TYPE = 'NSIS';
/**
 * 发布范围：示例仅给出 GLOBAL（全量）。
 * 平台若支持灰度（按工位白名单等）需平台方补充取值，当前不猜测。
 */
export const RELEASE_ROLLOUT_MODE = 'GLOBAL';

export interface PublishReleaseDeps {
  baseUrl: string;
  accessToken: string;
  fetchImpl?: typeof fetch;
  /** 测试注入：覆盖请求超时 */
  timeoutMs?: number;
}

/** 发布入参：字段全部来自 latest.yml + 调用方提供的发布说明 */
export interface PublishReleaseInput {
  appId?: string;
  version: string;
  installerFileName: string;
  /** latest.yml 顶层 sha512（Base64） */
  sha512: string;
  /** latest.yml files[0].size */
  fileSize: number;
  releaseNotes: string;
  rolloutMode?: string;
}

export interface PublishReleaseResult {
  version: string;
  objectKey: string;
  /** 平台返回的 data（原样，当前契约未定义形状） */
  data: unknown;
  message: string;
}

/** 从 latest.yml 文本中读取发布所需的 sha512 与 files[0].size（不引入 YAML 依赖，与 desktopReleaseManifest 同风格） */
export function parseReleaseIntegrityFields(updateInfoText: string): { sha512: string; fileSize: number } {
  const sha512Match = /^sha512:\s*(.+?)\s*$/m.exec(updateInfoText);
  const sha512 = sha512Match ? unquote(sha512Match[1]) : '';
  if (!sha512 || !/^[A-Za-z0-9+/]+={0,2}$/.test(sha512)) {
    throw new Error(`${WINDOWS_UPDATE_INFO_FILE_NAME} 顶层 sha512 缺失或不是合法 Base64`);
  }
  // files 列表首项的 size（缩进 4 格，位于 url 之后；electron-builder 固定输出顺序 url, sha512, size）
  const sizeMatch = /^files:\s*\n\s+-\s+url:\s*.+?\n(?:\s{4}[a-z0-9]+:\s*.+?\n)*?\s{4}size:\s*(\d+)\s*$/m.exec(updateInfoText);
  const fileSize = sizeMatch ? Number(sizeMatch[1]) : Number.NaN;
  if (!Number.isSafeInteger(fileSize) || fileSize <= 0) {
    throw new Error(`${WINDOWS_UPDATE_INFO_FILE_NAME} files[0].size 缺失或非法`);
  }
  return { sha512, fileSize };
}

function unquote(value: string): string {
  const trimmed = value.trim();
  return trimmed.startsWith('"') || trimmed.startsWith("'") ? trimmed.slice(1, -1).trim() : trimmed;
}

/** 组装发布入参；版本必须是合法 SemVer，安装包文件名走对象键同一套安全校验 */
export function buildPublishReleasePayload(input: PublishReleaseInput): Record<string, unknown> {
  const version = input.version.trim();
  parseSemVer(version, 'version');
  const installerFileName = input.installerFileName.trim();
  if (!installerFileName) {
    throw new Error('缺少安装包文件名');
  }
  const releaseNotes = input.releaseNotes.trim();
  if (!releaseNotes) {
    throw new Error('缺少发布说明 releaseNotes');
  }
  const sha512 = input.sha512.trim();
  if (!sha512) {
    throw new Error('缺少安装包 sha512');
  }
  if (!Number.isSafeInteger(input.fileSize) || input.fileSize <= 0) {
    throw new Error('安装包 fileSize 非法');
  }

  return {
    version,
    platform: RELEASE_PLATFORM,
    objectKey: buildDesktopReleaseObjectKey(version, installerFileName),
    sha512,
    fileSize: input.fileSize,
    updateType: RELEASE_UPDATE_TYPE,
    releaseNotes,
    rolloutMode: input.rolloutMode?.trim() || RELEASE_ROLLOUT_MODE,
  };
}

export interface PublishReleaseRequest {
  url: string;
  payload: Record<string, unknown>;
}

/** 构造最终请求（url + body），供 UI 在二次确认时展示、也便于单测断言 */
export function buildPublishReleaseRequest(input: PublishReleaseInput, deps: Pick<PublishReleaseDeps, 'baseUrl'>): PublishReleaseRequest {
  const appId = (input.appId ?? DEFAULT_APP_ID).trim();
  if (!appId) {
    throw new Error('缺少应用 appId');
  }
  const url = joinApiUrl(deps.baseUrl, `/${TOOLKIT_ADMIN_MODULE}/toolbox/apps/${encodeURIComponent(appId)}/versions`);
  return { url, payload: buildPublishReleasePayload(input) };
}

/** 解析平台 R 信封；success=false 或 code≠200 时抛错并带平台 msg */
function unwrapPublishEnvelope(response: unknown, httpStatus: number): { data: unknown; message: string } {
  if (!isRecord(response)) {
    throw new Error(`发布接口响应格式异常（HTTP ${httpStatus}）：非对象结构`);
  }
  const verdict = judgeEnvelope(response);
  if (verdict.failed) {
    const detail =
      verdict.reason === 'code' ? `code=${verdict.code} ${verdict.message}`.trim() : verdict.message || '未知业务错误';
    throw new Error(`发布失败（HTTP ${httpStatus}）：${detail}`);
  }
  return {
    data: unwrapEnvelopeData(response),
    message: typeof response.msg === 'string' ? response.msg : '',
  };
}

/** 调平台发布接口；任何失败抛错（不自动重试：发布是外部副作用，重试语义由调用方决定） */
export async function publishRelease(input: PublishReleaseInput, deps: PublishReleaseDeps): Promise<PublishReleaseResult> {
  const { url, payload } = buildPublishReleaseRequest(input, deps);
  let response: Response;
  try {
    response = await (deps.fetchImpl ?? fetch)(url, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'App-Auth': `bearer ${deps.accessToken}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(deps.timeoutMs ?? 15_000),
    });
  } catch (error) {
    throw new Error(`发布请求未送达（网络异常）: ${error instanceof Error ? error.message : String(error)}`);
  }

  const bodyText = await response.text().catch(() => '');
  let parsed: unknown = null;
  if (bodyText.trim()) {
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      parsed = null;
    }
  }
  if (!response.ok) {
    const { message } = parsed ? unwrapPublishEnvelope(parsed, response.status) : { message: bodyText.slice(0, 200) || response.statusText };
    throw new Error(message);
  }
  const { data, message } = unwrapPublishEnvelope(parsed, response.status);

  return {
    version: String(payload.version),
    objectKey: String(payload.objectKey),
    data,
    message,
  };
}
