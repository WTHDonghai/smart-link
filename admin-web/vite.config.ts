import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'node:fs';
import path from 'path';
import { defineConfig } from 'vitest/config';

const projectDir = __dirname;
const vitestCacheDir = path.join(projectDir, 'node_modules', '.vite');
const vitestLocalStorageFile = path.join(vitestCacheDir, 'vitest-localstorage.json');
// --localstorage-file 所在目录不会被 Node 自动创建；配置文件在主进程先于 worker 执行，在这里确保存在
fs.mkdirSync(vitestCacheDir, { recursive: true });

/**
 * 管理端独立构建：与 Electron 渲染层解耦，产物为纯静态站点。
 *
 * 复用仓库根目录的 @/ 别名，以便直接 import 桌面端的纯函数模块
 * （semver、logExport 格式、Agent 类型与契约），避免复制一份解析逻辑。
 * 只引用无 Electron / IndexedDB 副作用的模块。
 */
export default defineConfig({
  base: './',
  plugins: [react(), tailwindcss()],
  build: {
    target: 'chrome130',
    outDir: 'dist',
  },
  resolve: {
    alias: {
      '@': path.resolve(projectDir, '..'),
      '@admin': path.resolve(projectDir, 'src'),
    },
  },
  server: {
    port: 3100,
    host: '127.0.0.1',
  },
  test: {
    globals: true,
    include: ['tests/**/*.test.ts', 'tests/**/*.test.tsx'],
    environment: 'jsdom',
    // jsdom 在 opaque origin（about:blank）下不提供 localStorage / sessionStorage，必须给一个 http origin
    environmentOptions: {
      jsdom: { url: 'http://localhost/' },
    },
    // Node 22+ 自带实验性 localStorage 全局，未传 --localstorage-file 时为 undefined 且会盖住 jsdom 的实现；
    // 显式给一个文件让 Node 侧 storage 可用（必须绝对路径且目录存在）
    poolOptions: {
      forks: {
        execArgv: [`--localstorage-file=${vitestLocalStorageFile}`],
      },
    },
  },
});
