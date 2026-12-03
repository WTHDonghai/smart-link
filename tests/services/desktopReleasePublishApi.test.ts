import { describe, it, expect } from 'vitest';
import {
  parseReleaseIntegrityFields,
  buildPublishReleaseRequest,
  publishRelease,
  RELEASE_ROLLOUT_MODE,
} from '../../src/services/desktopReleasePublishApi';

/** 平台方 curl 示例对应的 electron-builder latest.yml 形态（真实结构） */
const LATEST_YML_217 = [
  'version: 2.1.7',
  'files:',
  '  - url: Smart Link Auto-Setup-2.1.7-x64.exe',
  '    sha512: 1zoReE7Y52NSPLu22DC7XR+85XxooJLtCwXwk4WOx2L2MTt9/gz21GwxrmwuGA0YPe4oyEoc65kBrz0sTVGluQ==',
  '    size: 85799322',
  'path: Smart Link Auto-Setup-2.1.7-x64.exe',
  'sha512: 1zoReE7Y52NSPLu22DC7XR+85XxooJLtCwXwk4WOx2L2MTt9/gz21GwxrmwuGA0YPe4oyEoc65kBrz0sTVGluQ==',
  "releaseDate: '2026-12-01T07:34:32.312Z'",
  '',
].join('\n');

function baseInput() {
  const { sha512, fileSize } = parseReleaseIntegrityFields(LATEST_YML_217);
  return {
    version: '2.1.7',
    installerFileName: 'Smart Link Auto-Setup-2.1.7-x64.exe',
    sha512,
    fileSize,
    releaseNotes: 'Agent 日志证据补全；主进程日志落盘',
  };
}

describe('parseReleaseIntegrityFields', () => {
  it('读取顶层 sha512 与 files[0].size', () => {
    expect(parseReleaseIntegrityFields(LATEST_YML_217)).toEqual({
      sha512: '1zoReE7Y52NSPLu22DC7XR+85XxooJLtCwXwk4WOx2L2MTt9/gz21GwxrmwuGA0YPe4oyEoc65kBrz0sTVGluQ==',
      fileSize: 85799322,
    });
  });

  it('sha512 缺失或非 Base64 时报错', () => {
    expect(() => parseReleaseIntegrityFields('version: 1.0.0\n')).toThrow(/sha512/);
    expect(() => parseReleaseIntegrityFields('sha512: not base64!!\n')).toThrow(/sha512/);
  });

  it('files[0].size 缺失时报错', () => {
    const text = LATEST_YML_217.replace(/    size: 85799322\n/, '');
    expect(() => parseReleaseIntegrityFields(text)).toThrow(/size/);
  });
});

describe('buildPublishReleaseRequest', () => {
  it('组装与平台 curl 示例一致的入参（字段名、固定值、对象键）', () => {
    const { url, payload } = buildPublishReleaseRequest(baseInput(), { baseUrl: 'https://xctp-api.dev.foxhis.com' });
    expect(url).toBe('https://xctp-api.dev.foxhis.com/toolkit/admin/toolbox/apps/smart-link/versions');
    expect(payload).toEqual({
      version: '2.1.7',
      platform: 'windows',
      objectKey: 'app/release/win32/x64/2.1.7/Smart Link Auto-Setup-2.1.7-x64.exe',
      sha512: '1zoReE7Y52NSPLu22DC7XR+85XxooJLtCwXwk4WOx2L2MTt9/gz21GwxrmwuGA0YPe4oyEoc65kBrz0sTVGluQ==',
      fileSize: 85799322,
      updateType: 'NSIS',
      releaseNotes: 'Agent 日志证据补全；主进程日志落盘',
      rolloutMode: 'GLOBAL',
    });
    // 入参不含 downloadDirectory：发布接口没有路径参数，平台按 objectKey 推导
    expect(payload).not.toHaveProperty('downloadDirectory');
    expect(payload).not.toHaveProperty('path');
  });

  it('baseUrl 带末尾斜杠或子路径时正确拼接；appId 自定义时 URL 编码', () => {
    const a = buildPublishReleaseRequest(baseInput(), { baseUrl: 'https://g.example.com/' });
    expect(a.url).toBe('https://g.example.com/toolkit/admin/toolbox/apps/smart-link/versions');
    const b = buildPublishReleaseRequest({ ...baseInput(), appId: 'my app' }, { baseUrl: 'https://g.example.com' });
    expect(b.url).toBe('https://g.example.com/toolkit/admin/toolbox/apps/my%20app/versions');
  });

  it('校验：非法版本号、空发布说明、非法 fileSize、目录穿越文件名均拒绝', () => {
    const deps = { baseUrl: 'https://g' };
    expect(() => buildPublishReleaseRequest({ ...baseInput(), version: 'not-semver' }, deps)).toThrow(/SemVer/);
    expect(() => buildPublishReleaseRequest({ ...baseInput(), releaseNotes: '   ' }, deps)).toThrow(/releaseNotes/);
    expect(() => buildPublishReleaseRequest({ ...baseInput(), fileSize: 0 }, deps)).toThrow(/fileSize/);
    expect(() => buildPublishReleaseRequest({ ...baseInput(), installerFileName: '../evil.exe' }, deps)).toThrow(/文件名不合法/);
  });

  it('rolloutMode 可覆盖，空白时回落 GLOBAL', () => {
    expect(buildPublishReleaseRequest({ ...baseInput(), rolloutMode: '  ' }, { baseUrl: 'https://g' }).payload.rolloutMode).toBe(RELEASE_ROLLOUT_MODE);
    expect(buildPublishReleaseRequest({ ...baseInput(), rolloutMode: 'CANARY' }, { baseUrl: 'https://g' }).payload.rolloutMode).toBe('CANARY');
  });
});

describe('publishRelease', () => {
  function stubFetch(status: number, body: unknown, capture?: { url: string; init: RequestInit } | null) {
    return ((input: RequestInfo | URL, init?: RequestInit) => {
      if (capture) {
        capture.url = String(input);
        capture.init = init as RequestInit;
      }
      return Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));
    }) as unknown as typeof fetch;
  }

  it('成功：POST JSON、携带 App-Auth、返回版本与对象键', async () => {
    const captured: { url: string; init: RequestInit } = { url: '', init: {} };
    const result = await publishRelease(baseInput(), {
      baseUrl: 'https://g',
      accessToken: 'tok',
      fetchImpl: stubFetch(200, { code: 200, success: true, data: { id: 1 }, msg: '操作成功' }, captured),
    });
    expect(captured.url).toBe('https://g/toolkit/admin/toolbox/apps/smart-link/versions');
    expect(captured.init.method).toBe('POST');
    expect((captured.init.headers as Record<string, string>)['App-Auth']).toBe('bearer tok');
    expect((captured.init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
    expect(JSON.parse(String(captured.init.body))).toMatchObject({ version: '2.1.7', updateType: 'NSIS', rolloutMode: 'GLOBAL' });
    expect(result).toEqual({
      version: '2.1.7',
      objectKey: 'app/release/win32/x64/2.1.7/Smart Link Auto-Setup-2.1.7-x64.exe',
      data: { id: 1 },
      message: '操作成功',
    });
  });

  it('HTTP 2xx 但 success=false：按平台裁决抛错', async () => {
    await expect(
      publishRelease(baseInput(), {
        baseUrl: 'https://g',
        accessToken: 'tok',
        fetchImpl: stubFetch(200, { code: 500, success: false, msg: '版本已存在' }),
      })
    ).rejects.toThrow(/版本已存在/);
  });

  it('HTTP 401：带状态码与平台说明抛错', async () => {
    await expect(
      publishRelease(baseInput(), { baseUrl: 'https://g', accessToken: 'bad', fetchImpl: stubFetch(401, { code: 401, success: false, msg: '请求未授权' }) })
    ).rejects.toThrow(/401.*请求未授权/);
  });

  it('非 JSON 响应体（网关重定向到登录页）：截取正文前 200 字报错', async () => {
    const fetchImpl = ((_u: unknown, _i: unknown) =>
      Promise.resolve(new Response('<html>login</html>', { status: 200 }))) as unknown as typeof fetch;
    await expect(publishRelease(baseInput(), { baseUrl: 'https://g', accessToken: 'tok', fetchImpl })).rejects.toThrow(/非对象结构/);
  });

  it('网络异常：不自动重试，直接抛错', async () => {
    let calls = 0;
    const fetchImpl = (() => {
      calls += 1;
      return Promise.reject(new TypeError('Failed to fetch'));
    }) as unknown as typeof fetch;
    await expect(publishRelease(baseInput(), { baseUrl: 'https://g', accessToken: 'tok', fetchImpl })).rejects.toThrow(/网络异常/);
    expect(calls).toBe(1);
  });
});
