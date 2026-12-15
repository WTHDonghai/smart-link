import { beforeEach, describe, expect, it, vi } from 'vitest';

const { requestPlatformApiMock } = vi.hoisted(() => ({
  requestPlatformApiMock: vi.fn(),
}));

vi.mock('../../src/services/platformApi', () => ({
  requestPlatformApi: requestPlatformApiMock,
}));

import {
  DESKTOP_RELEASE_NOTES_APP_ID,
  TOOLKIT_ADMIN_MODULE,
  fetchAppReleaseNotes,
  parseReleaseNotesResponse,
} from '../../src/services/appReleaseNotesApi';
import type { AppReleaseNotesEntry } from '../../src/types/update';

function versionEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 1,
    appId: 'smart-link',
    version: '2.1.12',
    platform: 'windows',
    objectKey: 'app/release/win32/x64/2.1.12/Smart Link Auto-Setup-2.1.12-x64.exe',
    sha512: 'rFI3oQ2aK==',
    fileSize: 85803059,
    manifestJson: '{}',
    publishedBy: 'daniel',
    releaseStatus: 'PUBLISHED',
    rolloutMode: 'GLOBAL',
    updateType: 'NSIS',
    releaseNotes: '值守点击锁与推广弹窗自动处置',
    createdAt: '2026-12-11T09:21:42.057Z',
    updatedAt: '2026-12-11T09:21:42.057Z',
    ...overrides,
  };
}

function envelope(data: unknown): Record<string, unknown> {
  return { code: 200, success: true, data, msg: '操作成功' };
}

describe('parseReleaseNotesResponse 版本说明响应解析', () => {
  it('解析版本列表并按版本号降序排列（最新在最前）', () => {
    const entries = parseReleaseNotesResponse(envelope([
      versionEntry({ version: '2.1.9', releaseNotes: '价格解析优化' }),
      versionEntry({ version: '2.1.12', releaseNotes: '点击锁' }),
      versionEntry({ version: '2.1.10', releaseNotes: 'Kiosk 全屏' }),
    ]));

    expect(entries.map((e) => e.version)).toEqual(['2.1.12', '2.1.10', '2.1.9']);
    expect(entries[0].releaseNotes).toBe('点击锁');
    expect(entries[0].createdAt).toBe('2026-12-11T09:21:42.057Z');
  });

  it('同版本重复条目只保留第一条（接口倒序时即最新登记）', () => {
    const entries = parseReleaseNotesResponse(envelope([
      versionEntry({ id: 101, version: '2.1.12', releaseNotes: '重登后的说明' }),
      versionEntry({ id: 100, version: '2.1.12', releaseNotes: '首次登记的说明' }),
    ]));

    expect(entries).toHaveLength(1);
    expect(entries[0].releaseNotes).toBe('重登后的说明');
  });

  it('releaseNotes / createdAt 缺失或非字符串时收敛为空串，不抛错', () => {
    const entries = parseReleaseNotesResponse(envelope([
      versionEntry({ releaseNotes: null, createdAt: 42 }),
    ]));

    expect(entries).toEqual([{ version: '2.1.12', releaseNotes: '', createdAt: '' } satisfies AppReleaseNotesEntry]);
  });

  it('success=false 的信封按业务失败抛出平台 msg', () => {
    expect(() => parseReleaseNotesResponse({ code: 500, success: false, msg: '服务内部错误' }))
      .toThrow('服务内部错误');
  });

  it('code 不在成功码集合时抛业务失败', () => {
    expect(() => parseReleaseNotesResponse({ code: 403, success: true, msg: '无权限' }))
      .toThrow('无权限');
  });

  it('data 不是数组时抛格式错误', () => {
    expect(() => parseReleaseNotesResponse(envelope({ list: [] })))
      .toThrow('平台版本列表响应格式无效：data 不是数组');
  });

  it('条目缺少版本号时抛格式错误（协议破坏不静默跳过）', () => {
    expect(() => parseReleaseNotesResponse(envelope([versionEntry({ version: '  ' })])))
      .toThrow('平台版本列表响应格式无效：条目缺少版本号');
  });

  it('版本号不是合法 SemVer 时抛错（无法排序比较，拒绝进入展示）', () => {
    expect(() => parseReleaseNotesResponse(envelope([versionEntry({ version: 'v2' })])))
      .toThrow(/无效的 version SemVer/);
  });

  it('存在非对象条目时抛格式错误', () => {
    expect(() => parseReleaseNotesResponse(envelope(['2.1.12'])))
      .toThrow('平台版本列表响应格式无效：存在非对象条目');
  });
});

describe('fetchAppReleaseNotes 版本说明查询', () => {
  beforeEach(() => {
    requestPlatformApiMock.mockReset();
  });

  it('请求 smart-link 的管理端版本列表接口并解出条目', async () => {
    requestPlatformApiMock.mockResolvedValue(envelope([versionEntry()]));

    const entries = await fetchAppReleaseNotes();

    expect(requestPlatformApiMock).toHaveBeenCalledWith(
      `/${TOOLKIT_ADMIN_MODULE}/toolbox/apps/${DESKTOP_RELEASE_NOTES_APP_ID}/versions`,
      { timeoutMs: 15000 }
    );
    expect(DESKTOP_RELEASE_NOTES_APP_ID).toBe('smart-link');
    expect(entries.map((e) => e.version)).toEqual(['2.1.12']);
  });

  it('平台接口失败时原样抛出（弹窗据此显式降级，不做静默兜底）', async () => {
    requestPlatformApiMock.mockRejectedValue(new Error('平台接口调用失败 (503): 网关过载'));

    await expect(fetchAppReleaseNotes()).rejects.toThrow('平台接口调用失败 (503)');
    expect(requestPlatformApiMock).toHaveBeenCalledTimes(1);
  });
});
