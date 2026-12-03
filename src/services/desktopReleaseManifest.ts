/**
 * 桌面发布清单的纯函数部分（无 Node / 浏览器依赖）。
 *
 * 从 desktopReleaseUploadApi.ts 抽出：manifest 解析与对象键构造被两端共用——
 * 桌面端发布 CLI（Node）与开发员管理端（浏览器）。原模块继续 re-export 这些符号，
 * 调用方无需改动；管理端直接 import 本模块，不把 node:fs 带进浏览器 bundle。
 *
 * 产物契约（与 electron-updater generic provider 消费端同源）：
 *   - latest.yml：版本描述符，path 字段指向安装包文件名；
 *   - 安装包：latest.yml 的 path / files[].url 指向的文件；
 *   - 差分块映射：<安装包文件名>.blockmap。
 *
 * 对象键规范（与平台既有发布包存放路径对齐）：
 *   app/release/win32/x64/{version}/{文件名}
 *
 * 版本目录以版本号结尾，可直接作为平台更新描述符接口的 downloadDirectory；
 * 差分下载按「新版本号 → 旧版本号」字符串替换推导旧版本目录，因此历史版本目录必须保留。
 */

import { parseSemVer } from '@/src/utils/semver';

/** 发布包在对象存储中的固定目录前缀：app/release/{os}/{arch} */
export const DESKTOP_RELEASE_DIRECTORY_ROOT = 'app/release';

/** 发布包的目标平台（electron-builder 的平台命名）：本项目只发 Windows x64 */
export const DESKTOP_RELEASE_PLATFORM = {
  os: 'win32',
  arch: 'x64',
} as const;

/** electron-builder 为 Windows 生成的更新描述符文件名 */
export const WINDOWS_UPDATE_INFO_FILE_NAME = 'latest.yml';

export interface DesktopReleaseManifest {
  version: string;
  installerFileName: string;
  /** 发布目录内的全部产物文件名：更新描述符、安装包、差分块映射 */
  files: string[];
}

/**
 * 发布产物文件名是对象键的最后一段：允许字母、数字、空格与 . _ -
 * （productName 带空格，安装包名形如 "Smart Link Auto-Setup-2.1.7-x64.exe"），
 * 拒绝路径分隔符与 ..，杜绝目录穿越。
 */
export function assertSafeFileName(fileName: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/.test(fileName) || fileName.includes('..')) {
    throw new Error(`发布产物文件名不合法: ${fileName || '<empty>'}`);
  }
}

/** 组装发布版本的对象键目录前缀：app/release/win32/x64/{version} */
export function buildDesktopReleaseDirectory(version: string): string {
  return `${DESKTOP_RELEASE_DIRECTORY_ROOT}/${DESKTOP_RELEASE_PLATFORM.os}/${DESKTOP_RELEASE_PLATFORM.arch}/${version}`;
}

/** 组装发布产物的对象键：app/release/win32/x64/{version}/{fileName} */
export function buildDesktopReleaseObjectKey(version: string, fileName: string): string {
  assertSafeFileName(fileName);
  return `${buildDesktopReleaseDirectory(version)}/${fileName}`;
}

/**
 * 从 latest.yml 文本中解析发布清单。
 *
 * 只读取顶层 version / path / files 三个字段，不引入 YAML 依赖：
 * 文件由 electron-builder 机器生成，格式稳定（见 electron-builder updateInfoBuilder）。
 */
export function parseDesktopReleaseManifest(updateInfoText: string): DesktopReleaseManifest {
  const version = matchScalarField(updateInfoText, 'version');
  if (!version) {
    throw new Error(`${WINDOWS_UPDATE_INFO_FILE_NAME} 缺少 version 字段`);
  }

  // 版本目录是平台 downloadDirectory 的末段，客户端会校验其与 latestVersion 一致，必须是合法 SemVer
  parseSemVer(version, 'latest.yml version');

  // path 为 electron-updater 2.x 起的主字段；files[].url 是等价的新式写法，二者必存其一
  const installerFileName =
    matchScalarField(updateInfoText, 'path') || matchNestedUrlField(updateInfoText);
  if (!installerFileName) {
    throw new Error(`${WINDOWS_UPDATE_INFO_FILE_NAME} 缺少 path 字段，无法定位安装包`);
  }
  assertSafeFileName(installerFileName);
  if (!installerFileName.endsWith(`-${DESKTOP_RELEASE_PLATFORM.arch}.exe`)) {
    throw new Error(
      `安装包 ${installerFileName} 不是 Windows ${DESKTOP_RELEASE_PLATFORM.arch} 产物，发布目录 ${DESKTOP_RELEASE_PLATFORM.os}/${DESKTOP_RELEASE_PLATFORM.arch} 与之不符`
    );
  }

  // 更新描述符最后上传：它是客户端发现更新的入口。若先传描述符、后传安装包失败，
  // 更新源会声明一个安装包不存在的版本，客户端检查到更新后下载 404
  const fileNames = [installerFileName, `${installerFileName}.blockmap`, WINDOWS_UPDATE_INFO_FILE_NAME];
  const files = fileNames.filter((fileName, index) => fileNames.indexOf(fileName) === index);

  return { version, installerFileName, files };
}

/** 读取顶层标量字段的值；字段缺失或值不是单行标量时返回空串 */
function matchScalarField(updateInfoText: string, field: string): string {
  const match = new RegExp(`^${field}:\\s*(.+?)\\s*$`, 'm').exec(updateInfoText);
  if (!match) {
    return '';
  }
  const value = match[1];
  const unquoted = value.startsWith('"') || value.startsWith("'") ? value.slice(1, -1) : value;
  return unquoted && !/[[{]/.test(unquoted) ? unquoted.trim() : '';
}

/** 读取 files 列表首项的 url（缩进 2 格的列表项，位于顶层 files: 之后） */
function matchNestedUrlField(updateInfoText: string): string {
  const match = /^files:\s*\n\s+-\s+url:\s*(.+?)\s*$/m.exec(updateInfoText);
  if (!match) {
    return '';
  }
  const value = match[1];
  return value.startsWith('"') || value.startsWith("'") ? value.slice(1, -1).trim() : value.trim();
}
