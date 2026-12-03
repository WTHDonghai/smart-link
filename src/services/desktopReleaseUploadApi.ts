/**
 * 桌面发布产物上传服务（Node 侧）：把 electron-builder 生成的更新三件套从磁盘发布到对象存储。
 *
 * 清单解析与对象键构造已抽到 desktopReleaseManifest.ts（纯函数、浏览器可用的），
 * 本模块 re-export 以保持既有调用方（发布 CLI、测试）不变。
 * 管理端（浏览器）直接 import desktopReleaseManifest，不把 node:fs 带进 bundle。
 *
 * 鉴权约定：baseUrl / accessToken 由调用方注入，本模块不读取登录态、不续期 Token。
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import {
  fetchPresignedUploadUrl,
  uploadBinaryViaPresign,
  type FileUploadClientDeps,
} from './fileUploadApi';

export {
  DESKTOP_RELEASE_DIRECTORY_ROOT,
  DESKTOP_RELEASE_PLATFORM,
  WINDOWS_UPDATE_INFO_FILE_NAME,
  assertSafeFileName,
  buildDesktopReleaseDirectory,
  buildDesktopReleaseObjectKey,
  parseDesktopReleaseManifest,
  type DesktopReleaseManifest,
} from './desktopReleaseManifest';
import { buildDesktopReleaseObjectKey, type DesktopReleaseManifest } from './desktopReleaseManifest';

/** 文件服务预签名接口的业务模块标识（与日志上传同一 module；对象键前缀与它无关） */
export const DESKTOP_RELEASE_UPLOAD_MODULE = 'smart-link';

export interface DesktopReleaseUploadResult {
  version: string;
  uploadedFiles: DesktopReleaseUploadedFile[];
}

export interface DesktopReleaseUploadedFile {
  objectKey: string;
  byteSize: number;
}

/** 安装包可达数十 MB，直传超时放宽到 10 分钟 */
const UPLOAD_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * 上传发布清单中的全部产物并返回对象键列表。
 *
 * 先读文件再取签名：取到的预签名地址有时效，读盘失败时不应留下一个无用的签名请求。
 */
export async function uploadDesktopReleaseFiles(input: {
  manifest: DesktopReleaseManifest;
  directory: string;
  deps: FileUploadClientDeps;
}): Promise<DesktopReleaseUploadResult> {
  const uploadedFiles: DesktopReleaseUploadedFile[] = [];

  for (const fileName of input.manifest.files) {
    const objectKey = buildDesktopReleaseObjectKey(input.manifest.version, fileName);
    const body = await fs.readFile(path.join(input.directory, fileName));

    const descriptor = await fetchPresignedUploadUrl(input.deps, DESKTOP_RELEASE_UPLOAD_MODULE, objectKey);
    await uploadBinaryViaPresign(descriptor, body, {
      fetchImpl: input.deps.fetchImpl,
      timeoutMs: UPLOAD_TIMEOUT_MS,
    });

    uploadedFiles.push({ objectKey, byteSize: body.byteLength });
  }

  return { version: input.manifest.version, uploadedFiles };
}
