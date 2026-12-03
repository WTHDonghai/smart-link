/**
 * 发布产物上传（浏览器版）。
 *
 * 与 scripts/uploadDesktopReleaseCli.ts 同一套契约：latest.yml 解析、对象键规范、
 * 预签名直传协议全部复用桌面端模块（desktopReleaseUploadApi / fileUploadApi），
 * 只把「从磁盘读文件」换成「从用户拖入的 File 读 ArrayBuffer」。
 *
 * 上传顺序与 CLI 一致：安装包 → blockmap → latest.yml（描述符最后上传，
 * 避免更新源声明一个安装包尚不存在的版本）。
 */

import { parseDesktopReleaseManifest, buildDesktopReleaseObjectKey, WINDOWS_UPDATE_INFO_FILE_NAME, type DesktopReleaseManifest } from '@/src/services/desktopReleaseManifest';
import {
  parseReleaseIntegrityFields,
  publishRelease,
  type PublishReleaseInput,
  type PublishReleaseResult,
} from '@/src/services/desktopReleasePublishApi';
import { fetchPresignedUploadUrl, uploadBinaryViaPresign } from '@/src/services/fileUploadApi';
import { describeErrorMessage } from '@/src/utils/errorCauses';

/**
 * 文件服务预签名接口的业务模块标识，与桌面端 desktopReleaseUploadApi 同值。
 * 有意不跨模块引用：desktopReleaseUploadApi 依赖 node:fs / node:path，浏览器 bundle 不能引入。
 */
const DESKTOP_RELEASE_UPLOAD_MODULE = 'smart-link';

export interface ReleaseFile {
  name: string;
  /** 文件大小（字节） */
  size: number;
  read: () => Promise<ArrayBuffer>;
}

export interface ReleaseUploadProgress {
  fileName: string;
  objectKey: string;
  status: 'pending' | 'uploading' | 'done' | 'failed';
  byteSize?: number;
  error?: string;
}

export interface ReleaseUploadResult {
  manifest: DesktopReleaseManifest;
  uploaded: Array<{ objectKey: string; byteSize: number }>;
}

export interface ReleaseUploadDeps {
  platformBaseUrl: string;
  accessToken: string;
  fetchImpl?: typeof fetch;
  onProgress?: (progress: ReleaseUploadProgress) => void;
}

export interface ResolvedRelease {
  manifest: DesktopReleaseManifest;
  byName: Map<string, ReleaseFile>;
  /** latest.yml 顶层 sha512 与 files[0].size：发布接口入参，与客户端下载校验同源 */
  integrity: { sha512: string; fileSize: number };
}

/** 从一组拖入的文件里找出 latest.yml 并解析清单；缺文件直接报错并列明缺哪些 */
export async function resolveReleaseManifest(files: ReleaseFile[]): Promise<ResolvedRelease> {
  const byName = new Map(files.map((f) => [f.name, f] as const));
  const updateInfo = byName.get(WINDOWS_UPDATE_INFO_FILE_NAME);
  if (!updateInfo) {
    throw new Error(`缺少 ${WINDOWS_UPDATE_INFO_FILE_NAME}：请把 release/desktop/ 下的三件套一起拖入`);
  }
  const text = new TextDecoder().decode(await updateInfo.read());
  const manifest = parseDesktopReleaseManifest(text);
  const integrity = parseReleaseIntegrityFields(text);

  const missing = manifest.files.filter((name) => !byName.has(name));
  if (missing.length > 0) {
    throw new Error(`latest.yml 引用的产物缺失: ${missing.join(', ')}`);
  }
  // 本地文件大小应与 latest.yml 声明一致；不一致说明三件套不是同一次打包产物
  const localSize = byName.get(manifest.installerFileName)!.size;
  if (localSize !== integrity.fileSize) {
    throw new Error(
      `安装包大小与 latest.yml 不一致（本地 ${localSize} 字节，latest.yml 声明 ${integrity.fileSize} 字节）：三件套不是同一次打包产物，请重新拖入`
    );
  }
  return { manifest, byName, integrity };
}

/** 上传清单内全部产物 */
export async function uploadRelease(
  manifest: DesktopReleaseManifest,
  byName: Map<string, ReleaseFile>,
  deps: ReleaseUploadDeps
): Promise<ReleaseUploadResult> {
  const uploaded: Array<{ objectKey: string; byteSize: number }> = [];
  const fileDeps = { baseUrl: deps.platformBaseUrl, accessToken: deps.accessToken, fetchImpl: deps.fetchImpl };

  for (const fileName of manifest.files) {
    const objectKey = buildDesktopReleaseObjectKey(manifest.version, fileName);
    const file = byName.get(fileName)!;
    deps.onProgress?.({ fileName, objectKey, status: 'uploading' });

    try {
      const body = await file.read();
      const descriptor = await fetchPresignedUploadUrl(fileDeps, DESKTOP_RELEASE_UPLOAD_MODULE, objectKey);
      await uploadBinaryViaPresign(descriptor, body, { fetchImpl: deps.fetchImpl, timeoutMs: 10 * 60 * 1000 });
      uploaded.push({ objectKey, byteSize: body.byteLength });
      deps.onProgress?.({ fileName, objectKey, status: 'done', byteSize: body.byteLength });
    } catch (error) {
      const message = describeErrorMessage(error);
      deps.onProgress?.({ fileName, objectKey, status: 'failed', error: message });
      throw new Error(`上传 ${fileName} 失败: ${message}`);
    }
  }

  return { manifest, uploaded };
}

/** 从浏览器的 FileList / File[] 构造 ReleaseFile（忽略隐藏文件与目录） */
export function toReleaseFiles(fileList: Iterable<File>): ReleaseFile[] {
  const result: ReleaseFile[] = [];
  for (const file of fileList) {
    if (file.name.startsWith('.') || file.size === 0) continue;
    result.push({
      name: file.name,
      size: file.size,
      read: () => file.arrayBuffer(),
    });
  }
  return result;
}

/** 管理端侧的发布依赖：字段名沿用 session 的 platformBaseUrl，内部映射到桌面端客户端的 baseUrl */
export interface AdminPublishReleaseDeps {
  platformBaseUrl: string;
  accessToken: string;
  fetchImpl?: typeof fetch;
}

/**
 * 向平台登记已上传的版本（发布到客户端自动更新源）。
 * sha512 / fileSize 取自解析 latest.yml 的结果，与客户端下载校验同源；发布说明由用户填写。
 * 调用方必须先做二次确认：一发布，所有开了自动更新的客户端即收到推送。
 */
export async function publishResolvedRelease(
  resolved: ResolvedRelease,
  releaseNotes: string,
  deps: AdminPublishReleaseDeps,
  options?: { appId?: string; rolloutMode?: string }
): Promise<PublishReleaseResult> {
  const input: PublishReleaseInput = {
    appId: options?.appId,
    version: resolved.manifest.version,
    installerFileName: resolved.manifest.installerFileName,
    sha512: resolved.integrity.sha512,
    fileSize: resolved.integrity.fileSize,
    releaseNotes,
    rolloutMode: options?.rolloutMode,
  };
  return publishRelease(input, {
    baseUrl: deps.platformBaseUrl,
    accessToken: deps.accessToken,
    fetchImpl: deps.fetchImpl,
  });
}
