import { describe, expect, it, vi } from 'vitest';
import {
  fetchPresignedUploadUrl,
  parsePresignedUploadDescriptor,
  uploadBinaryViaPresign,
} from '../../src/services/fileUploadApi';

const SIGN_PATH = '/configuration/file/upload/sign?module=smart-link&path=app%2Frelease%2Fwin32%2Fx64%2F2.1.7%2Flatest.yml';

const jsonGateway = (payload: unknown, status = 200) =>
  vi.fn(async (): Promise<Response> => new Response(JSON.stringify(payload), { status }));

const depsFor = (fetchImpl: unknown) => ({
  baseUrl: 'https://gateway.example.test',
  accessToken: 'release-access-token',
  fetchImpl: fetchImpl as typeof fetch,
});

describe('fileUploadApi', () => {
  describe('parsePresignedUploadDescriptor', () => {
    it('解析 url 并默认 PUT', () => {
      expect(parsePresignedUploadDescriptor({ url: 'https://oss.example.com/a?sig=1' })).toEqual({
        url: 'https://oss.example.com/a?sig=1',
        method: 'PUT',
        headers: {},
      });
    });

    it('兼容 uploadUrl / presignedUrl / host 命名，并透传 method 与 headers', () => {
      expect(parsePresignedUploadDescriptor({ uploadUrl: 'https://a/1' }).url).toBe('https://a/1');
      expect(parsePresignedUploadDescriptor({ presignedUrl: 'https://a/2' }).url).toBe('https://a/2');
      expect(parsePresignedUploadDescriptor({ host: 'https://a/3' }).url).toBe('https://a/3');
      expect(parsePresignedUploadDescriptor({
        url: 'https://a/4',
        method: 'put',
        headers: { 'Content-Type': 'text/plain' },
      })).toEqual({ url: 'https://a/4', method: 'PUT', headers: { 'Content-Type': 'text/plain' } });
    });

    it('url 缺失或 data 非对象时抛错', () => {
      expect(() => parsePresignedUploadDescriptor({})).toThrow('预签名响应缺少 url 字段，无法直传');
      expect(() => parsePresignedUploadDescriptor(null)).toThrow('预签名响应缺少 data 对象');
    });
  });

  describe('fetchPresignedUploadUrl', () => {
    it('携带 App-Auth 请求签名接口，module 与 path 作为 query 参数', async () => {
      const fetchImpl = jsonGateway({ code: 200, success: true, data: { url: 'https://oss.example.test/x?sig=abc' } });

      const descriptor = await fetchPresignedUploadUrl(depsFor(fetchImpl), 'smart-link', 'app/release/win32/x64/2.1.7/latest.yml');

      expect(descriptor.url).toBe('https://oss.example.test/x?sig=abc');
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe(`https://gateway.example.test${SIGN_PATH}`);
      expect(init.method).toBe('GET');
      expect((init.headers as Record<string, string>)['App-Auth']).toBe('bearer release-access-token');
    });

    it('对象键为空时不发起请求', async () => {
      const fetchImpl = jsonGateway({});

      await expect(fetchPresignedUploadUrl(depsFor(fetchImpl), 'smart-link', '///')).rejects.toThrow('预签名请求缺少对象键（objectKey 为空）');
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('HTTP 非 2xx 时抛出带状态码与正文摘要的错误', async () => {
      const fetchImpl = jsonGateway({ msg: '请求未授权', code: 401 }, 401);

      await expect(fetchPresignedUploadUrl(depsFor(fetchImpl), 'smart-link', 'a')).rejects.toThrow(
        '预签名请求失败 (HTTP 401): {"msg":"请求未授权","code":401}'
      );
    });

    it('信封业务失败（success=false）时按服务端裁决报错', async () => {
      const fetchImpl = jsonGateway({ code: 500, success: false, data: null, msg: '签名服务不可用' });

      await expect(fetchPresignedUploadUrl(depsFor(fetchImpl), 'smart-link', 'a')).rejects.toThrow(
        '预签名请求失败：签名服务不可用'
      );
    });

    it('2xx 但正文是 HTML（如网关重定向到登录页）时，错误如实带出正文片段', async () => {
      const fetchImpl = vi.fn(async (): Promise<Response> => new Response(
        '<!DOCTYPE html><html><body>Please sign in</body></html>',
        { status: 200, headers: { 'content-type': 'text/html' } },
      ));

      await expect(fetchPresignedUploadUrl(depsFor(fetchImpl), 'smart-link', 'a')).rejects.toThrow(
        '预签名响应不是 JSON (HTTP 200): <!DOCTYPE html><html><body>Please sign in</body></html>'
      );
    });

    it('2xx 但正文为空时报空响应体', async () => {
      const fetchImpl = vi.fn(async (): Promise<Response> => new Response('', { status: 200 }));

      await expect(fetchPresignedUploadUrl(depsFor(fetchImpl), 'smart-link', 'a')).rejects.toThrow(
        '预签名响应不是 JSON (HTTP 200): 空响应体'
      );
    });
  });

  describe('uploadBinaryViaPresign', () => {
    it('按 descriptor.method 直传，缺省 Content-Type 为 octet-stream', async () => {
      const fetchImpl = jsonGateway(null);

      await uploadBinaryViaPresign(
        { url: 'https://oss.example.test/x?sig=abc', method: 'PUT', headers: {} },
        new Uint8Array([1, 2, 3]),
        { fetchImpl: fetchImpl as unknown as typeof fetch },
      );

      const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe('https://oss.example.test/x?sig=abc');
      expect(init.method).toBe('PUT');
      expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/octet-stream');
      expect(init.signal).toBeUndefined();
    });

    it('保留签名服务下发的请求头，设置超时后携带 signal', async () => {
      const fetchImpl = jsonGateway(null);

      await uploadBinaryViaPresign(
        { url: 'https://oss.example.test/x', method: 'PUT', headers: { 'x-oss-meta-key': 'value' } },
        new Uint8Array([1]),
        { fetchImpl: fetchImpl as unknown as typeof fetch, timeoutMs: 1000 },
      );

      const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
      const headers = init.headers as Record<string, string>;
      expect(headers['x-oss-meta-key']).toBe('value');
      expect(headers['Content-Type']).toBe('application/octet-stream');
      expect(init.signal).toBeInstanceOf(AbortSignal);
    });

    it('直传被拒时抛出带状态码的错误', async () => {
      const fetchImpl = vi.fn(async (): Promise<Response> => new Response('AccessDenied', { status: 403 }));

      await expect(uploadBinaryViaPresign(
        { url: 'https://oss.example.test/x', method: 'PUT', headers: {} },
        new Uint8Array([1]),
        { fetchImpl: fetchImpl as unknown as typeof fetch },
      )).rejects.toThrow('文件直传失败 (HTTP 403): AccessDenied');
    });
  });
});
