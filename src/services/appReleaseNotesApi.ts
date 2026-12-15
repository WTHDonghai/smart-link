/**
 * 平台版本发布说明查询（release note 弹窗数据源）。
 *
 * 契约来源：Apifox 项目 2649652 接口 492210277「查询应用版本列表」
 *   GET /toolkit/admin/toolbox/apps/{appId}/versions
 *   鉴权：App-Auth: bearer <accessToken>（与桌面端平台调用同一 token，经 requestPlatformApi 自动续期）
 *   200 响应 data 为 AppVersionResponse 数组：{ id, appId, version, platform, objectKey,
 *   sha512, fileSize, manifestJson, publishedBy, releaseStatus, rolloutMode, updateType,
 *   releaseNotes, createdAt, updatedAt }
 *
 * 关键事实（Apifox 模型 333910303 / 333910310，2026-12-03 核实）：
 * - 更新检查接口 GET /toolbox/apps/{appId}/updates 的响应不含 releaseNotes，
 *   版本列表接口是客户端获取发布说明的唯一来源；
 * - 该列表覆盖平台登记过的全部版本（含当前版本），弹窗据此展示完整历史。
 *
 * Fail-Fast：信封业务失败或响应形状非法时直接抛错，由弹窗显式降级为内置说明并标注
 * 「平台说明不可用」，绝不静默吞掉伪装成「平台没有登记过说明」。
 */

import { requestPlatformApi } from './platformApi';
import { judgeEnvelope, unwrapEnvelopeData } from '../utils/platformEnvelope';
import { compareSemVer, parseSemVer } from '../utils/semver';
import { isRecord } from '../utils/typeGuards';
import type { AppReleaseNotesEntry } from '../types/update';

/** 工具箱管理端路由前缀（与发布接口 desktopReleasePublishApi 同模块） */
export const TOOLKIT_ADMIN_MODULE = 'toolkit/admin';
/** 桌面端在平台登记的应用 ID（与 stationIdentity / desktopReleasePublishApi 一致） */
export const DESKTOP_RELEASE_NOTES_APP_ID = 'smart-link';

/**
 * 解析版本列表响应为发布说明条目（按版本号降序）。
 * 独立成纯函数以便单测真实覆盖结构收敛逻辑；service 只负责取数。
 */
export function parseReleaseNotesResponse(response: unknown): AppReleaseNotesEntry[] {
  const verdict = judgeEnvelope(response);
  if (verdict.failed) {
    throw new Error(verdict.message || '平台版本列表接口返回失败');
  }

  const data = unwrapEnvelopeData<unknown>(response);
  if (!Array.isArray(data)) {
    throw new Error('平台版本列表响应格式无效：data 不是数组');
  }

  const entries: AppReleaseNotesEntry[] = [];
  const seenVersions = new Set<string>();
  for (const item of data) {
    if (!isRecord(item)) {
      throw new Error('平台版本列表响应格式无效：存在非对象条目');
    }
    const version = typeof item.version === 'string' ? item.version.trim() : '';
    if (!version) {
      throw new Error('平台版本列表响应格式无效：条目缺少版本号');
    }
    // 语义合法才可比较排序；平台不会登记非法版本号，遇到即视为协议破坏（Fail-Fast）
    parseSemVer(version, 'version');
    // 同版本可能因灰度/撤回重登而重复出现，取第一条（接口按登记时间倒序时即最新一条）
    if (seenVersions.has(version)) {
      continue;
    }
    seenVersions.add(version);
    entries.push({
      version,
      releaseNotes: typeof item.releaseNotes === 'string' ? item.releaseNotes : '',
      createdAt: typeof item.createdAt === 'string' ? item.createdAt : '',
    });
  }

  // 降序排列（大版本在前），弹窗自上而下从最新看到最旧
  return entries.sort((a, b) => compareSemVer(parseSemVer(b.version), parseSemVer(a.version)));
}

export async function fetchAppReleaseNotes(): Promise<AppReleaseNotesEntry[]> {
  const url = `/${TOOLKIT_ADMIN_MODULE}/toolbox/apps/${DESKTOP_RELEASE_NOTES_APP_ID}/versions`;
  const response = await requestPlatformApi<unknown>(url, { timeoutMs: 15000 });
  return parseReleaseNotesResponse(response);
}
