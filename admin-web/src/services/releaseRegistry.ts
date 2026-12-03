/**
 * 版本记录与平台描述符查询。
 *
 * - 本地记录：OSS 没有 list 接口，管理端上传过的版本只记在 localStorage（版本号、时间、对象键、操作人）。
 *   这是「版本列表」的唯一来源，换浏览器即丢失——文档里明确标注。
 * - 平台描述符查询：GET /toolkit/toolbox/apps/{appId}/updates?platform&currentVersion&stationId，
 *   传 currentVersion=0.0.0 即可拿到平台已登记的最新版本。登记（写入）见
 *   desktopReleasePublishApi.publishRelease，由 ReleasePage 在上传成功后二次确认触发。
 */

import { compareSemVer, parseSemVer } from '@/src/utils/semver';

export const TOOLKIT_MODULE = 'toolkit';
/** 桌面端的应用标识（与平台登记的 appId 一致；由调用方传入，此处仅作缺省） */
export const DEFAULT_APP_ID = 'smart-link';
/** 查询「最新」用的哨兵版本：任何已登记版本都高于它 */
export const SENTINEL_CURRENT_VERSION = '0.0.0';

export interface LocalReleaseRecord {
  version: string;
  installerFileName: string;
  objectKeys: string[];
  uploadedAt: string;
  /** 上传时的租户（来自登录态） */
  tenantId: string;
  /** 文件大小合计（字节） */
  totalBytes: number;
}

const STORAGE_KEY = 'smartlink_admin_releases';
const MAX_RECORDS = 200;

export function loadLocalReleases(): LocalReleaseRecord[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as LocalReleaseRecord[]) : [];
  } catch {
    return [];
  }
}

export function recordLocalRelease(record: LocalReleaseRecord): LocalReleaseRecord[] {
  const existing = loadLocalReleases().filter((r) => r.version !== record.version);
  const next = [record, ...existing].slice(0, MAX_RECORDS);
  localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  return next;
}

export function removeLocalRelease(version: string): LocalReleaseRecord[] {
  const next = loadLocalReleases().filter((r) => r.version !== version);
  localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  return next;
}

/** 按 SemVer 降序排列（最新在前）；非法版本号排到最后 */
export function sortReleasesDesc(records: LocalReleaseRecord[]): LocalReleaseRecord[] {
  return [...records].sort((a, b) => {
    const pa = safeParse(a.version);
    const pb = safeParse(b.version);
    if (!pa && !pb) return 0;
    if (!pa) return 1;
    if (!pb) return -1;
    return compareSemVer(pb, pa);
  });
}

function safeParse(version: string) {
  try {
    return parseSemVer(version);
  } catch {
    return null;
  }
}

export interface PlatformLatestVersion {
  version: string;
  /** 平台下发的更新目录（版本目录 URL） */
  downloadDirectory?: string;
  /** 查询时平台判定无需升级（即平台侧最新 ≤ 哨兵版本，意味着没有任何登记） */
  needUpgrade: boolean;
}

/**
 * 查询平台已登记的最新版本。
 * 响应形状与桌面端 parsePlatformUpdateResponse 同源，但此处 currentVersion 固定为哨兵值，
 * 且不强制 downloadDirectory 校验（查询场景只是「看看平台登记了什么」，不是真要更新）。
 */
export async function fetchPlatformLatestVersion(input: {
  platformBaseUrl: string;
  accessToken: string;
  appId?: string;
  stationId: string;
  fetchImpl?: typeof fetch;
}): Promise<PlatformLatestVersion | null> {
  const appId = (input.appId ?? DEFAULT_APP_ID).trim();
  const query = new URLSearchParams({
    platform: 'windows',
    currentVersion: SENTINEL_CURRENT_VERSION,
    stationId: input.stationId.trim(),
  });
  const url = `${input.platformBaseUrl.replace(/\/+$/, '')}/${TOOLKIT_MODULE}/toolbox/apps/${encodeURIComponent(appId)}/updates?${query.toString()}`;

  const response = await (input.fetchImpl ?? fetch)(url, {
    headers: { Accept: 'application/json', 'App-Auth': `bearer ${input.accessToken}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new Error(`平台版本查询失败 (HTTP ${response.status})`);
  }
  const envelope = (await response.json().catch(() => null)) as {
    success?: boolean;
    msg?: string;
    message?: string;
    data?: { needUpgrade?: boolean; latestVersion?: string; downloadDirectory?: string };
  } | null;
  if (!envelope || typeof envelope !== 'object') {
    throw new Error('平台版本查询响应格式无效');
  }
  if (envelope.success !== true) {
    throw new Error(envelope.msg || envelope.message || '平台版本查询接口返回失败');
  }
  const data = envelope.data;
  if (!data || data.needUpgrade !== true) {
    return { version: '', needUpgrade: false };
  }
  return {
    version: String(data.latestVersion ?? '').trim(),
    downloadDirectory: typeof data.downloadDirectory === 'string' ? data.downloadDirectory : undefined,
    needUpgrade: true,
  };
}
