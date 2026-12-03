/**
 * 桌面发布产物上传 CLI：把 release/desktop 下的更新三件套发布到对象存储
 *
 * 用法（经 esbuild 打包后由 Node 运行，见 runReleaseUploadCli.mjs）：
 *   npm run release:upload -- [--directory <目录>] [--token <accessToken>] [--base-url <平台网关>] [--dry-run]
 *
 * 由 `npm run desktop:dist:win` 在打包成功后自动调用；也可单独执行补传既有产物。
 *
 * 登录态：只读取 SMARTLINK_RELEASE_ACCESS_TOKEN（短时效 accessToken），不触发 Token 续期
 * （续期由渲染进程单飞调度负责，脚本侧并发续期会触发 refresh_token 轮换竞态导致登出）。
 *
 * 对象键：app/release/win32/x64/{version}/{文件名}（与平台既有发布包路径对齐）。历史版本目录必须保留：差分下载按
 * 「新版本号 → 旧版本号」字符串替换推导旧版本目录，本脚本只新增对象、不删除任何对象。
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { loadProjectEnv } from '../src/config/envLoader';
import {
  WINDOWS_UPDATE_INFO_FILE_NAME,
  buildDesktopReleaseObjectKey,
  parseDesktopReleaseManifest,
  uploadDesktopReleaseFiles,
} from '../src/services/desktopReleaseUploadApi';

const RELEASE_ACCESS_TOKEN_ENV_KEY = 'SMARTLINK_RELEASE_ACCESS_TOKEN';
const PLATFORM_BASE_URL_ENV_KEY = 'SMARTLINK_PLATFORM_BASE_URL';

function printUsage(): void {
  console.log(`
================================================================================
📦 桌面发布产物上传
================================================================================

【用法】
  npm run release:upload -- [选项]

  --directory <dir>   产物目录（默认 release/desktop）
  --token <token>     平台 accessToken（默认取 ${RELEASE_ACCESS_TOKEN_ENV_KEY}）
  --base-url <url>    平台网关地址（默认取 ${PLATFORM_BASE_URL_ENV_KEY}）
  --dry-run           只解析清单与打印对象键，不发起任何请求
`);
}

function parseArgs(argv: string[]): { directory: string; token: string; baseUrl: string; dryRun: boolean } {
  const args = { directory: '', token: '', baseUrl: '', dryRun: false };
  const requireValue = (flag: string, value: string | undefined): string => {
    if (value === undefined || value === '') {
      throw new Error(`参数 ${flag} 缺少取值`);
    }
    return value;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const value = argv[i + 1];
    switch (argv[i]) {
      case '--directory': args.directory = requireValue('--directory', value); i += 1; break;
      case '--token': args.token = requireValue('--token', value); i += 1; break;
      case '--base-url': args.baseUrl = requireValue('--base-url', value); i += 1; break;
      case '--dry-run': args.dryRun = true; break;
      case '--help': printUsage(); process.exit(0); break;
      default: throw new Error(`未知参数: ${argv[i]}（使用 --help 查看用法）`);
    }
  }
  return args;
}

/**
 * 解析发布凭证，优先级：命令行参数 > 宿主环境变量 > 项目 env 文件。
 *
 * 本 CLI 必须经 esbuild 打包后由 Node 直接运行（见 runReleaseUploadCli.mjs），
 * 不能用 vite-node：vite.config.ts 加载时会把项目 env 文件写进 process.env，
 * 覆盖宿主传入的网关地址，导致发布请求打到错误的环境。
 */
function resolveReleaseCredentials(args: { token: string; baseUrl: string }): { token: string; baseUrl: string } {
  const fileEnv = loadProjectEnv('production', process.cwd(), {});
  const token = args.token || process.env[RELEASE_ACCESS_TOKEN_ENV_KEY]?.trim() || fileEnv[RELEASE_ACCESS_TOKEN_ENV_KEY]?.trim() || '';
  const baseUrl = args.baseUrl || process.env[PLATFORM_BASE_URL_ENV_KEY]?.trim() || fileEnv[PLATFORM_BASE_URL_ENV_KEY]?.trim() || '';
  const problems: string[] = [];
  if (!token) problems.push(`缺少平台 accessToken：请设置 ${RELEASE_ACCESS_TOKEN_ENV_KEY} 或传 --token`);
  if (!baseUrl) problems.push(`缺少平台网关地址：请设置 ${PLATFORM_BASE_URL_ENV_KEY} 或传 --base-url`);
  if (problems.length > 0) {
    printUsage();
    for (const problem of problems) {
      console.error(`✗ ${problem}`);
    }
    process.exit(1);
  }
  return { token, baseUrl };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const directory = path.resolve(args.directory || 'release/desktop');

  const updateInfoText = await fs.readFile(path.join(directory, WINDOWS_UPDATE_INFO_FILE_NAME), 'utf8');
  const manifest = parseDesktopReleaseManifest(updateInfoText);

  console.log(`发布版本 ${manifest.version}（${directory}）`);
  for (const objectKey of manifest.files.map((fileName) => buildDesktopReleaseObjectKey(manifest.version, fileName))) {
    console.log(`  ${objectKey}`);
  }
  if (args.dryRun) {
    console.log('✓ --dry-run：未发起任何请求');
    return;
  }

  const { token, baseUrl } = resolveReleaseCredentials(args);
  const startedAt = Date.now();
  const result = await uploadDesktopReleaseFiles({
    manifest,
    directory,
    deps: { baseUrl, accessToken: token },
  });
  const totalBytes = result.uploadedFiles.reduce((sum, file) => sum + file.byteSize, 0);
  console.log(`✓ 已上传 ${result.uploadedFiles.length} 个文件，共 ${(totalBytes / 1024 / 1024).toFixed(1)} MB（${Date.now() - startedAt}ms）`);
}

main().catch((error: unknown) => {
  console.error(`✗ 发布产物上传失败: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
