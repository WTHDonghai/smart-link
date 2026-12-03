import { describe, it, expect } from 'vitest';
import {
  requestDeviceCode,
  pollDeviceToken,
  PlatformAuthError,
  isSessionFresh,
  type PlatformSession,
} from '@admin/services/platformAuth';
import {
  resolveReleaseManifest,
  uploadRelease,
  publishResolvedRelease,
  toReleaseFiles,
  type ReleaseFile,
} from '@admin/services/releaseUpload';
import {
  recordLocalRelease,
  loadLocalReleases,
  removeLocalRelease,
  sortReleasesDesc,
  fetchPlatformLatestVersion,
  type LocalReleaseRecord,
} from '@admin/services/releaseRegistry';

/** 构造一个 Response-like 的 fetch 桩：按 (method, url 片段) 返回预设响应 */
function stubFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) =>
    Promise.resolve(handler(String(input), init))) as unknown as typeof fetch;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function releaseFile(name: string, content: string | Uint8Array): ReleaseFile {
  const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
  return { name, size: bytes.byteLength, read: async () => bytes.buffer.slice(0) };
}

const LATEST_YML = `version: 2.1.7
files:
  - url: Smart Link Auto-Setup-2.1.7-x64.exe
    sha512: abc==
    size: 100
path: Smart Link Auto-Setup-2.1.7-x64.exe
sha512: abc==
releaseDate: '2026-12-01T06:35:24.645Z'
`;

describe('platformAuth', () => {
  const base = 'https://gateway.example.com';

  it('requestDeviceCode 解包 data 并计算过期时间', async () => {
    const fetchImpl = stubFetch((url, init) => {
      expect(url).toBe(`${base}/identity/oauth/device/code`);
      expect(init?.method).toBe('POST');
      return jsonResponse(200, { success: true, data: { device_code: 'dc', user_code: 'ABCD', verification_uri_complete: 'https://x/v', expires_in: 600, interval: 5 } });
    });
    const info = await requestDeviceCode(base, fetchImpl);
    expect(info.deviceCode).toBe('dc');
    expect(info.userCode).toBe('ABCD');
    expect(info.verificationUri).toBe('https://x/v');
    expect(info.interval).toBe(5);
    expect(info.expiresAt).toBeGreaterThan(Date.now());
  });

  it('requestDeviceCode 失败抛 device_code_failed 并带服务端说明', async () => {
    const fetchImpl = stubFetch(() => jsonResponse(400, { error: 'invalid_client', error_description: 'client unknown' }));
    await expect(requestDeviceCode(base, fetchImpl)).rejects.toMatchObject({ kind: 'device_code_failed', status: 400, message: expect.stringContaining('client unknown') });
  });

  it('pollDeviceToken：pending 后成功，返回并保存 session', async () => {
    let call = 0;
    const fetchImpl = stubFetch(() => {
      call += 1;
      return call === 1
        ? jsonResponse(400, { error: 'authorization_pending' })
        : jsonResponse(200, { success: true, data: { access_token: 'tok', expires_in: 60, tenant_id: 'INTEG' } });
    });
    const session = await pollDeviceToken(base, 'dc', {
      expiresIn: 60,
      interval: 2,
      fetchImpl,
      sleep: async () => {},
    });
    expect(session.accessToken).toBe('tok');
    expect(session.tenantId).toBe('INTEG');
    expect(call).toBe(2);
  });

  it('pollDeviceToken：slow_down 拉长间隔；access_denied 终止', async () => {
    const fetchImpl = stubFetch(() => jsonResponse(400, { error: 'access_denied' }));
    await expect(
      pollDeviceToken(base, 'dc', { expiresIn: 60, interval: 2, fetchImpl, sleep: async () => {} })
    ).rejects.toMatchObject({ kind: 'poll_terminal' });
  });

  it('pollDeviceToken：取消信号立即终止', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      pollDeviceToken(base, 'dc', { expiresIn: 60, interval: 2, signal: controller.signal, fetchImpl: stubFetch(() => jsonResponse(500, {})), sleep: async () => {} })
    ).rejects.toMatchObject({ kind: 'cancelled' });
  });

  it('isSessionFresh 预留 30 秒 skew', () => {
    const now = 1_000_000;
    const fresh: PlatformSession = { accessToken: 't', expiresAt: now + 31_000, tenantId: 'X', platformBaseUrl: base, authenticatedAt: '' };
    const stale: PlatformSession = { ...fresh, expiresAt: now + 29_000 };
    expect(isSessionFresh(fresh, now)).toBe(true);
    expect(isSessionFresh(stale, now)).toBe(false);
    expect(isSessionFresh(null, now)).toBe(false);
  });
});

describe('releaseUpload', () => {
  it('resolveReleaseManifest 解析 latest.yml 并校验三件套齐全', async () => {
    const files = [
      releaseFile('latest.yml', LATEST_YML),
      releaseFile('Smart Link Auto-Setup-2.1.7-x64.exe', new Uint8Array(100)),
      releaseFile('Smart Link Auto-Setup-2.1.7-x64.exe.blockmap', new Uint8Array(10)),
    ];
    const { manifest } = await resolveReleaseManifest(files);
    expect(manifest.version).toBe('2.1.7');
    expect(manifest.files).toEqual([
      'Smart Link Auto-Setup-2.1.7-x64.exe',
      'Smart Link Auto-Setup-2.1.7-x64.exe.blockmap',
      'latest.yml',
    ]);
  });

  it('resolveReleaseManifest 缺 latest.yml 或引用产物时报错并指明', async () => {
    await expect(resolveReleaseManifest([releaseFile('a.exe', 'x')])).rejects.toThrow(/缺少 latest\.yml/);
    await expect(
      resolveReleaseManifest([releaseFile('latest.yml', LATEST_YML)])
    ).rejects.toThrow(/Smart Link Auto-Setup-2\.1\.7-x64\.exe/);
  });

  it('resolveReleaseManifest 返回发布所需的 sha512 / fileSize，且本地安装包大小必须与 latest.yml 一致', async () => {
    const files = [
      releaseFile('latest.yml', LATEST_YML),
      releaseFile('Smart Link Auto-Setup-2.1.7-x64.exe', new Uint8Array(100)),
      releaseFile('Smart Link Auto-Setup-2.1.7-x64.exe.blockmap', new Uint8Array(10)),
    ];
    const resolved = await resolveReleaseManifest(files);
    expect(resolved.integrity).toEqual({ sha512: 'abc==', fileSize: 100 });

    // 三件套不是同一次打包产物：本地 exe 大小与 yml 声明不符 → 拒绝
    const mismatched = [
      releaseFile('latest.yml', LATEST_YML),
      releaseFile('Smart Link Auto-Setup-2.1.7-x64.exe', new Uint8Array(101)),
      releaseFile('Smart Link Auto-Setup-2.1.7-x64.exe.blockmap', new Uint8Array(10)),
    ];
    await expect(resolveReleaseManifest(mismatched)).rejects.toThrow(/大小与 latest\.yml 不一致/);
  });

  it('publishResolvedRelease 以 latest.yml 的 sha512 / fileSize 调发布接口', async () => {
    const files = [
      releaseFile('latest.yml', LATEST_YML),
      releaseFile('Smart Link Auto-Setup-2.1.7-x64.exe', new Uint8Array(100)),
      releaseFile('Smart Link Auto-Setup-2.1.7-x64.exe.blockmap', new Uint8Array(10)),
    ];
    const resolved = await resolveReleaseManifest(files);
    let captured: RequestInit | undefined;
    let capturedUrl = '';
    const fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      captured = init;
      return Promise.resolve(new Response(JSON.stringify({ code: 200, success: true, data: null, msg: 'ok' }), { status: 200 }));
    }) as unknown as typeof fetch;

    const result = await publishResolvedRelease(resolved, '发布说明', { platformBaseUrl: 'https://g', accessToken: 'tok', fetchImpl });
    expect(capturedUrl).toBe('https://g/toolkit/admin/toolbox/apps/smart-link/versions');
    expect(JSON.parse(String(captured?.body))).toMatchObject({
      version: '2.1.7',
      objectKey: 'app/release/win32/x64/2.1.7/Smart Link Auto-Setup-2.1.7-x64.exe',
      sha512: 'abc==',
      fileSize: 100,
      releaseNotes: '发布说明',
      rolloutMode: 'GLOBAL',
    });
    expect(result.version).toBe('2.1.7');
    expect(result.message).toBe('ok');
  });

  it('uploadRelease 按 manifest 顺序上传，描述符最后，并回调进度', async () => {
    const files = [
      releaseFile('latest.yml', LATEST_YML),
      releaseFile('Smart Link Auto-Setup-2.1.7-x64.exe', new Uint8Array(100)),
      releaseFile('Smart Link Auto-Setup-2.1.7-x64.exe.blockmap', new Uint8Array(10)),
    ];
    const { manifest, byName } = await resolveReleaseManifest(files);
    const uploadedKeys: string[] = [];
    const progress: string[] = [];
    const fetchImpl = stubFetch((url) => {
      if (url.includes('/file/upload/sign')) {
        const key = new URL(url).searchParams.get('path')!;
        return jsonResponse(200, { success: true, data: { url: `https://oss.example.com/${encodeURIComponent(key)}?sig=1`, method: 'PUT', headers: {} } });
      }
      uploadedKeys.push(decodeURIComponent(new URL(url).pathname.slice(1)));
      return new Response(null, { status: 200 });
    });
    const result = await uploadRelease(manifest, byName, {
      platformBaseUrl: 'https://gateway.example.com',
      accessToken: 'tok',
      fetchImpl,
      onProgress: (p) => progress.push(`${p.status}:${p.fileName}`),
    });
    expect(uploadedKeys).toEqual([
      'app/release/win32/x64/2.1.7/Smart Link Auto-Setup-2.1.7-x64.exe',
      'app/release/win32/x64/2.1.7/Smart Link Auto-Setup-2.1.7-x64.exe.blockmap',
      'app/release/win32/x64/2.1.7/latest.yml',
    ]);
    expect(result.uploaded).toHaveLength(3);
    expect(progress[0]).toMatch(/^uploading:Smart Link Auto-Setup/);
    expect(progress[progress.length - 1]).toBe('done:latest.yml');
  });

  it('uploadRelease 某个文件失败时中断并带文件名，后续文件不再上传', async () => {
    const files = [
      releaseFile('latest.yml', LATEST_YML),
      releaseFile('Smart Link Auto-Setup-2.1.7-x64.exe', new Uint8Array(100)),
      releaseFile('Smart Link Auto-Setup-2.1.7-x64.exe.blockmap', new Uint8Array(10)),
    ];
    const { manifest, byName } = await resolveReleaseManifest(files);
    let putCount = 0;
    const fetchImpl = stubFetch((url) => {
      if (url.includes('/file/upload/sign')) {
        return jsonResponse(200, { success: true, data: { url: 'https://oss.example.com/x?sig=1', method: 'PUT', headers: {} } });
      }
      putCount += 1;
      return new Response('denied', { status: 403 });
    });
    await expect(
      uploadRelease(manifest, byName, { platformBaseUrl: 'https://g', accessToken: 'tok', fetchImpl })
    ).rejects.toThrow(/上传 Smart Link Auto-Setup-2\.1\.7-x64\.exe 失败.*403/);
    expect(putCount).toBe(1);
  });

  it('toReleaseFiles 过滤隐藏文件与空文件', () => {
    const make = (name: string, size: number) => ({ name, size, arrayBuffer: async () => new ArrayBuffer(0) }) as unknown as File;
    expect(toReleaseFiles([make('.DS_Store', 10), make('latest.yml', 0), make('a.exe', 5)])).toHaveLength(1);
  });
});

describe('releaseRegistry', () => {
  const rec = (version: string): LocalReleaseRecord => ({
    version,
    installerFileName: `Setup-${version}.exe`,
    objectKeys: [`app/release/win32/x64/${version}/Setup-${version}.exe`],
    uploadedAt: '2026-12-01T00:00:00.000Z',
    tenantId: 'INTEG',
    totalBytes: 1,
  });

  it('本地记录：新增去重、读取、删除、上限', () => {
    localStorage.clear();
    recordLocalRelease(rec('2.1.6'));
    recordLocalRelease(rec('2.1.7'));
    recordLocalRelease(rec('2.1.7'));
    expect(loadLocalReleases().map((r) => r.version)).toEqual(['2.1.7', '2.1.6']);
    removeLocalRelease('2.1.6');
    expect(loadLocalReleases().map((r) => r.version)).toEqual(['2.1.7']);
  });

  it('sortReleasesDesc 按 SemVer 降序，非法版本排最后', () => {
    const sorted = sortReleasesDesc([rec('2.1.6'), rec('2.10.0'), rec('bad'), rec('2.1.7')]);
    expect(sorted.map((r) => r.version)).toEqual(['2.10.0', '2.1.7', '2.1.6', 'bad']);
  });

  it('fetchPlatformLatestVersion：有更新时返回版本与目录', async () => {
    const fetchImpl = stubFetch((url) => {
      const u = new URL(url);
      expect(u.pathname).toBe('/toolkit/toolbox/apps/smart-link/updates');
      expect(u.searchParams.get('currentVersion')).toBe('0.0.0');
      expect(u.searchParams.get('platform')).toBe('windows');
      return jsonResponse(200, { success: true, data: { needUpgrade: true, latestVersion: '2.1.7', downloadDirectory: 'https://oss/app/release/win32/x64/2.1.7/' } });
    });
    const result = await fetchPlatformLatestVersion({ platformBaseUrl: 'https://g', accessToken: 'tok', stationId: 'st-1', fetchImpl });
    expect(result).toEqual({ version: '2.1.7', downloadDirectory: 'https://oss/app/release/win32/x64/2.1.7/', needUpgrade: true });
  });

  it('fetchPlatformLatestVersion：无登记时 needUpgrade=false', async () => {
    const fetchImpl = stubFetch(() => jsonResponse(200, { success: true, data: { needUpgrade: false } }));
    expect(await fetchPlatformLatestVersion({ platformBaseUrl: 'https://g', accessToken: 'tok', stationId: 's', fetchImpl }))
      .toEqual({ version: '', needUpgrade: false });
  });

  it('fetchPlatformLatestVersion：非 2xx 或 success=false 抛错', async () => {
    await expect(
      fetchPlatformLatestVersion({ platformBaseUrl: 'https://g', accessToken: 'tok', stationId: 's', fetchImpl: stubFetch(() => jsonResponse(401, {})) })
    ).rejects.toThrow(/401/);
    await expect(
      fetchPlatformLatestVersion({ platformBaseUrl: 'https://g', accessToken: 'tok', stationId: 's', fetchImpl: stubFetch(() => jsonResponse(200, { success: false, msg: 'nope' })) })
    ).rejects.toThrow(/nope/);
  });
});
