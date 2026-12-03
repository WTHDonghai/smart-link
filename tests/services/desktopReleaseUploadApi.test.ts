import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildDesktopReleaseDirectory,
  buildDesktopReleaseObjectKey,
  parseDesktopReleaseManifest,
  uploadDesktopReleaseFiles,
} from '../../src/services/desktopReleaseUploadApi';

/** electron-builder 25.x 为 Windows NSIS 目标生成的 latest.yml 原始形态 */
const LATEST_YML = [
  'version: 2.1.7',
  'files:',
  '  - url: Smart Link Auto-Setup-2.1.7-x64.exe',
  '    sha512: newHash',
  '    size: 104857600',
  'path: Smart Link Auto-Setup-2.1.7-x64.exe',
  'sha512: oldHash',
  'releaseDate: \'2026-11-25T06:00:00.000Z\'',
  '',
].join('\n');

const SETUP_FILE_NAME = 'Smart Link Auto-Setup-2.1.7-x64.exe';

function createReleaseDirectory(): string {
  const directory = mkdtempSync(path.join(tmpdir(), 'smart-link-release-'));
  writeFileSync(path.join(directory, 'latest.yml'), LATEST_YML);
  writeFileSync(path.join(directory, SETUP_FILE_NAME), 'installer-bytes');
  writeFileSync(path.join(directory, `${SETUP_FILE_NAME}.blockmap`), 'blockmap-bytes');
  // 打包目录里的非发布产物（安装器构建缓存），不得被上传
  writeFileSync(path.join(directory, 'builder-effective-config.yaml'), 'not-a-release-artifact');
  return directory;
}

interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

/** 只替换网络 I/O：签名接口按 R 信封应答，直传记录完整请求后应答 2xx */
function createFakeGateway() {
  const requests: CapturedRequest[] = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const body = init?.body;
    requests.push({
      url,
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof body === 'string' ? body : await new Response(body).text(),
    });
    if (url.includes('/configuration/file/upload/sign?')) {
      return new Response(JSON.stringify({
        code: 200,
        success: true,
        data: { url: `https://oss.example.test/signed?sig=${requests.length}`, method: 'PUT' },
      }), { status: 200 });
    }
    return new Response(null, { status: 200 });
  });
  return { requests, fetchImpl };
}

const depsFor = (fetchImpl: typeof fetch) => ({
  baseUrl: 'https://gateway.example.test',
  accessToken: 'release-access-token',
  fetchImpl: fetchImpl as typeof fetch,
});

describe('desktopReleaseUploadApi', () => {
  let directory: string;

  beforeEach(() => {
    directory = createReleaseDirectory();
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  describe('parseDesktopReleaseManifest', () => {
    it('解析 electron-builder 生成的 latest.yml，得出更新描述符、安装包与差分块映射三件套', () => {
      expect(parseDesktopReleaseManifest(LATEST_YML)).toEqual({
        version: '2.1.7',
        installerFileName: SETUP_FILE_NAME,
        files: [SETUP_FILE_NAME, `${SETUP_FILE_NAME}.blockmap`, 'latest.yml'],
      });
    });

    it('缺少 version 字段时抛错', () => {
      expect(() => parseDesktopReleaseManifest(`path: ${SETUP_FILE_NAME}\n`)).toThrow(
        'latest.yml 缺少 version 字段'
      );
    });

    it('version 不是合法 SemVer 时抛错（版本目录必须与平台 latestVersion 严格一致）', () => {
      expect(() => parseDesktopReleaseManifest(`version: v2.1.7\npath: ${SETUP_FILE_NAME}\n`)).toThrow(
        '无效的 latest.yml version SemVer: v2.1.7'
      );
    });

    it('缺少 path 字段时抛错且不猜测安装包文件名', () => {
      expect(() => parseDesktopReleaseManifest('version: 2.1.7\nfiles:\n')).toThrow(
        'latest.yml 缺少 path 字段，无法定位安装包'
      );
    });

    it('path 含路径分隔符时抛错，拒绝把文件名解析成目录穿越', () => {
      expect(() => parseDesktopReleaseManifest('version: 2.1.7\npath: ../../evil.exe\n')).toThrow(
        '发布产物文件名不合法: ../../evil.exe'
      );
    });

    it('安装包不是 Windows x64 产物时抛错，不放进 win32/x64 目录', () => {
      expect(() => parseDesktopReleaseManifest('version: 2.1.7\npath: Smart Link Auto-Setup-2.1.7-ia32.exe\n')).toThrow(
        '安装包 Smart Link Auto-Setup-2.1.7-ia32.exe 不是 Windows x64 产物，发布目录 win32/x64 与之不符'
      );
    });
  });

  describe('buildDesktopReleaseObjectKey', () => {
    it('与平台既有发布包路径对齐：app/release/win32/x64/{version}/{fileName}', () => {
      // 字面量取自线上既有对象的键，规则必须逐字对齐，不做拼接
      expect(buildDesktopReleaseObjectKey('2.0.5', 'Smart Link Auto-Setup-2.0.5-x64.exe')).toBe(
        'app/release/win32/x64/2.0.5/Smart Link Auto-Setup-2.0.5-x64.exe'
      );
      expect(buildDesktopReleaseDirectory('2.0.5')).toBe('app/release/win32/x64/2.0.5');
    });
  });

  describe('uploadDesktopReleaseFiles', () => {
    it('按清单上传三件套：逐个取签名并携带文件体直传，不触碰目录内其它文件', async () => {
      const gateway = createFakeGateway();
      const manifest = parseDesktopReleaseManifest(LATEST_YML);

      const result = await uploadDesktopReleaseFiles({ manifest, directory, deps: depsFor(gateway.fetchImpl) });

      expect(result.uploadedFiles).toEqual([
        { objectKey: `app/release/win32/x64/2.1.7/${SETUP_FILE_NAME}`, byteSize: 'installer-bytes'.length },
        { objectKey: `app/release/win32/x64/2.1.7/${SETUP_FILE_NAME}.blockmap`, byteSize: 'blockmap-bytes'.length },
        { objectKey: 'app/release/win32/x64/2.1.7/latest.yml', byteSize: LATEST_YML.length },
      ]);

      // 每个产物恰好两次请求：一次取签名 + 一次直传
      expect(gateway.requests).toHaveLength(6);

      const signRequests = gateway.requests.filter((request) => request.url.includes('/file/upload/sign?'));
      expect(signRequests.map((request) => request.url)).toEqual([
        `https://gateway.example.test/configuration/file/upload/sign?module=smart-link&path=app%2Frelease%2Fwin32%2Fx64%2F2.1.7%2F${encodeURIComponent(SETUP_FILE_NAME)}`,
        `https://gateway.example.test/configuration/file/upload/sign?module=smart-link&path=app%2Frelease%2Fwin32%2Fx64%2F2.1.7%2F${encodeURIComponent(`${SETUP_FILE_NAME}.blockmap`)}`,
        'https://gateway.example.test/configuration/file/upload/sign?module=smart-link&path=app%2Frelease%2Fwin32%2Fx64%2F2.1.7%2Flatest.yml',
      ]);
      for (const request of signRequests) {
        expect(request.method).toBe('GET');
        expect(request.headers['App-Auth']).toBe('bearer release-access-token');
      }

      const uploadRequests = gateway.requests.filter((request) => !request.url.includes('/file/upload/sign?'));
      expect(uploadRequests.map((request) => request.body)).toEqual([
        'installer-bytes',
        'blockmap-bytes',
        LATEST_YML,
      ]);
      for (const request of uploadRequests) {
        expect(request.url).toMatch(/^https:\/\/oss\.example\.test\/signed\?sig=\d+$/);
        expect(request.method).toBe('PUT');
        expect(request.headers['Content-Type']).toBe('application/octet-stream');
      }
    });

    it('更新描述符必须最后上传：它是客户端发现更新的入口', () => {
      const { files } = parseDesktopReleaseManifest(LATEST_YML);
      expect(files.at(-1)).toBe('latest.yml');
      expect(files.slice(0, -1)).toEqual([SETUP_FILE_NAME, `${SETUP_FILE_NAME}.blockmap`]);
    });

    it('安装包直传失败时，更新描述符不会被上传（更新源不会声明一个安装包缺失的版本）', async () => {
      const gateway = createFakeGateway();
      gateway.fetchImpl.mockImplementation(async (input: string | URL | Request): Promise<Response> => {
        if (String(input).includes('/file/upload/sign?')) {
          return new Response(JSON.stringify({
            code: 200,
            success: true,
            data: { url: 'https://oss.example.test/signed?sig=1', method: 'PUT' },
          }), { status: 200 });
        }
        return new Response('AccessDenied', { status: 403 });
      });

      await expect(uploadDesktopReleaseFiles({
        manifest: parseDesktopReleaseManifest(LATEST_YML),
        directory,
        deps: depsFor(gateway.fetchImpl as unknown as typeof fetch),
      })).rejects.toThrow('文件直传失败 (HTTP 403): AccessDenied');

      // 安装包签名 → 直传被拒即停止；blockmap 与 latest.yml 均未发出任何请求
      expect(gateway.fetchImpl).toHaveBeenCalledTimes(2);
      expect(gateway.requests.some((request) => request.url.includes('latest.yml'))).toBe(false);
    });

    it('签名接口业务失败时立即阻断，不再上传任何文件', async () => {
      const fetchImpl = vi.fn(async (): Promise<Response> => new Response(JSON.stringify({
        code: 500,
        success: false,
        data: null,
        msg: '签名服务不可用',
      }), { status: 200 }));

      await expect(uploadDesktopReleaseFiles({
        manifest: parseDesktopReleaseManifest(LATEST_YML),
        directory,
        deps: depsFor(fetchImpl as unknown as typeof fetch),
      })).rejects.toThrow('预签名请求失败：签名服务不可用');

      // 只发出了首个产物的签名请求，未产生任何直传
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    it('直传被对象存储拒绝时抛出带状态码的错误，并停止后续产物', async () => {
      const gateway = createFakeGateway();
      gateway.fetchImpl.mockImplementation(async (input: string | URL | Request): Promise<Response> => {
        if (String(input).includes('/file/upload/sign?')) {
          return new Response(JSON.stringify({
            code: 200,
            success: true,
            data: { url: 'https://oss.example.test/signed?sig=1', method: 'PUT' },
          }), { status: 200 });
        }
        return new Response('AccessDenied', { status: 403 });
      });

      await expect(uploadDesktopReleaseFiles({
        manifest: parseDesktopReleaseManifest(LATEST_YML),
        directory,
        deps: depsFor(gateway.fetchImpl as unknown as typeof fetch),
      })).rejects.toThrow('文件直传失败 (HTTP 403): AccessDenied');

      // 三件套只走到第一个（安装包签名 → 直传被拒），后续产物未被触碰
      expect(gateway.fetchImpl).toHaveBeenCalledTimes(2);
    });

    it('清单引用的安装包在目录中不存在时抛错，而非上传空对象', async () => {
      const gateway = createFakeGateway();
      const missingInstaller = parseDesktopReleaseManifest(LATEST_YML);
      rmSync(path.join(directory, SETUP_FILE_NAME));

      await expect(uploadDesktopReleaseFiles({
        manifest: missingInstaller,
        directory,
        deps: depsFor(gateway.fetchImpl),
      })).rejects.toThrow('ENOENT');

      // 安装包首个上传：先读盘再取签名，读盘失败时未发出任何请求，latest.yml 自然也未上传
      expect(gateway.fetchImpl).toHaveBeenCalledTimes(0);
    });
  });
});
