import { spawn } from 'node:child_process';
import process from 'node:process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { shouldUploadRelease, skipReleaseUploadKey } from './releaseUploadPolicy.mjs';
import { bundleReleaseUploadCli, runBundledReleaseUploadCli } from './runReleaseUploadCli.mjs';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const electronBuilderCli = path.join(rootDir, 'node_modules', 'electron-builder', 'cli.js');
const crossPlatformBuildAllowKey = 'SMARTLINK_ALLOW_CROSS_PLATFORM_WIN_DESKTOP_BUILD';

function targetsWindows(builderArgs) {
  return builderArgs.some((arg) => arg === '--win' || arg === '--windows' || arg === '-w');
}

function assertSupportedPackagingHost(builderArgs) {
  if (process.platform === 'win32' || !targetsWindows(builderArgs)) {
    return;
  }
  if (process.env[crossPlatformBuildAllowKey] === '1') {
    return;
  }

  throw new Error([
    'Windows 桌面包必须在 Windows 构建机或 Windows CI 上构建。',
    `如确需本机实验，请设置 ${crossPlatformBuildAllowKey}=1。`,
  ].join(' '));
}

/** 退出码透传：子进程被信号终止时向自身重发同一信号，保持 CI 对中断语义的判断 */
function exitWithChildStatus(code, signal) {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
}

/**
 * 打包成功后把更新三件套发布到对象存储。
 * 发布失败即整体失败：安装包已生成但更新源未就绪，不能让调用方误以为发布完成。
 */
async function uploadRelease() {
  let code;
  try {
    const bundledCli = await bundleReleaseUploadCli();
    code = await runBundledReleaseUploadCli(bundledCli, []);
  } catch (error) {
    console.error(`✗ ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }

  if (code !== 0) {
    console.error([
      '发布产物上传失败。',
      '安装包已生成在 release/desktop/，修复后可单独补传：npm run release:upload',
      `如本次只需打包、不发布，请设置 ${skipReleaseUploadKey}=1。`,
    ].join(' '));
  }
  // 显式收尾，不让 CI 挂在已完成的任务上
  process.exit(code);
}

const builderArgs = process.argv.slice(2);
assertSupportedPackagingHost(builderArgs);

const child = spawn(process.execPath, [
  electronBuilderCli,
  '--config',
  path.join(rootDir, 'electron-builder.config.mjs'),
  ...builderArgs,
  '--publish',
  'never',
], {
  cwd: rootDir,
  stdio: 'inherit',
});

child.on('exit', (code, signal) => {
  if (signal || code !== 0) {
    exitWithChildStatus(code, signal);
    return;
  }
  if (shouldUploadRelease(builderArgs)) {
    void uploadRelease();
  }
});

child.on('error', (error) => {
  console.error(error.message);
  process.exit(1);
});
