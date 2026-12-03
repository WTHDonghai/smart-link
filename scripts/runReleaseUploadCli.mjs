/**
 * 发布上传 CLI 启动器：把 uploadDesktopReleaseCli.ts 打成单文件 ESM 后交给 Node 运行，透传全部参数。
 *
 * 不用 vite-node：它加载 vite.config.ts 时会把项目 env 文件写进 process.env，覆盖宿主传入的
 * 网关地址与凭证，导致发布请求打到错误的环境。esbuild 在打包期解析 @/ 别名，产物无外部依赖。
 *
 * 用法：node scripts/runReleaseUploadCli.mjs [--directory <目录>] [--token <accessToken>] [--base-url <url>] [--dry-run]
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import process from 'node:process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 把 CLI 连同依赖打成单文件 ESM，返回产物路径；打包失败即抛错并清理临时目录 */
export async function bundleReleaseUploadCli() {
  const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smart-link-release-cli-'));
  const outfile = path.join(bundleDir, 'upload.mjs');
  try {
    await build({
      entryPoints: [path.join(rootDir, 'scripts', 'uploadDesktopReleaseCli.ts')],
      outfile,
      bundle: true,
      platform: 'node',
      format: 'esm',
      tsconfig: path.join(rootDir, 'tsconfig.json'),
      // 仅在出错时输出：成功保持安静，失败时保留 esbuild 的文件与行号供排障
      logLevel: 'error',
    });
  } catch (error) {
    fs.rmSync(bundleDir, { recursive: true, force: true });
    throw new Error(`发布上传脚本打包失败: ${error instanceof Error ? error.message : String(error)}`);
  }
  return outfile;
}

/** 运行打包后的 CLI；resolve 为子进程退出码，被信号终止时向自身重发同一信号 */
export function runBundledReleaseUploadCli(bundledCli, argv) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bundledCli, ...argv], {
      cwd: rootDir,
      stdio: 'inherit',
    });
    const cleanup = () => fs.rmSync(path.dirname(bundledCli), { recursive: true, force: true });
    child.on('exit', (code, signal) => {
      cleanup();
      if (signal) {
        process.kill(process.pid, signal);
        return;
      }
      resolve(code ?? 1);
    });
    child.on('error', (error) => {
      cleanup();
      reject(error);
    });
  });
}

/**
 * 是否为直接执行（npm run release:upload / node scripts/xxx.mjs），而非被 import。
 * 两侧都取 realpath 再比较：仓库经 symlink 路径运行、或 Windows 盘符大小写不同（argv[1]=c:\ vs import.meta.url=C:\）时，
 * 单纯 resolve 后的字符串不相等，会让守卫静默跳过——上传什么都没发生却以 0 退出。
 */
function isDirectRun() {
  if (!process.argv[1]) return false;
  const toReal = (p) => {
    try {
      return fs.realpathSync.native(path.resolve(p));
    } catch {
      return path.resolve(p);
    }
  };
  return toReal(process.argv[1]) === toReal(fileURLToPath(import.meta.url));
}

if (isDirectRun()) {
  try {
    const bundledCli = await bundleReleaseUploadCli();
    const code = await runBundledReleaseUploadCli(bundledCli, process.argv.slice(2));
    process.exit(code);
  } catch (error) {
    console.error(`✗ ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
