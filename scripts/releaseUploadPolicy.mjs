/**
 * 桌面打包的发布策略（纯函数，无副作用，供 packageDesktop.mjs 与单测共用）
 */

const skipReleaseUploadKey = 'SMARTLINK_SKIP_RELEASE_UPLOAD';

/**
 * 判定 electron-builder 成功退出后是否需要把产物发布到对象存储。
 *
 * - --dir 只产出免安装目录（安装形态自检用），不含 latest.yml，不是可发布的更新源；
 * - SMARTLINK_SKIP_RELEASE_UPLOAD=1 显式跳过发布，用于只需打包不发布的场景。
 */
export function shouldUploadRelease(builderArgs, env = process.env) {
  if (builderArgs.includes('--dir')) {
    return false;
  }
  return env[skipReleaseUploadKey] !== '1';
}

export { skipReleaseUploadKey };
