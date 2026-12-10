import fs from 'node:fs';
import path from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { injectStealthScripts, getStealthLaunchArgs } from './stealth';
import { installVisualTracker, ensureVisualTrackerInjected } from './visualTracker';
import { resolveChromeProfileDir } from './paths';
import { PROCESS_ENV_KEYS } from '../types/env';

export interface LaunchBrowserOptions {
  channelCode: string;
  headless?: boolean;
  /** 可视化模式下以最大化窗口启动（订单值守场景） */
  startMaximized?: boolean;
  /**
   * 可视化模式下以 Chrome Kiosk 全屏启动（订单值守场景）。
   * Kiosk 会隐藏标签栏、地址栏与窗口控制按钮，避免值守期间人工操作浏览器外壳。
   */
  kioskMode?: boolean;
}

export interface BrowserSession {
  context: BrowserContext;
  page: Page;
  close: () => Promise<void>;
  profileDir?: string;
  channelCode?: string;
  isExternalCdp?: boolean;
}

/** 模块内活跃浏览器会话集合，用于全生命周期追踪与统一退出清场 */
const activeBrowserSessions = new Set<BrowserSession>();

/**
 * 释放 Profile 物理锁文件 (SingletonLock / LOCK / SingletonSocket / SingletonCookie)
 * 杜绝异常崩溃后遗留锁导致 Chromium 报 "Profile in use" 或产生孤儿进程残留
 */
export function releaseProfileLocks(profileDir: string): void {
  if (!profileDir || !fs.existsSync(profileDir)) return;
  const lockNames = ['SingletonLock', 'SingletonSocket', 'SingletonCookie', 'LOCK', 'lockfile'];
  for (const name of lockNames) {
    const p = path.join(profileDir, name);
    try {
      if (fs.existsSync(p) || fs.lstatSync(p).isSymbolicLink()) {
        fs.rmSync(p, { force: true, recursive: true });
      }
    } catch {
      // 忽略无法删除的情况
    }
  }

  const defaultDir = path.join(profileDir, 'Default');
  if (fs.existsSync(defaultDir)) {
    for (const name of lockNames) {
      const p = path.join(defaultDir, name);
      try {
        if (fs.existsSync(p) || fs.lstatSync(p).isSymbolicLink()) {
          fs.rmSync(p, { force: true, recursive: true });
        }
      } catch {
        // 忽略
      }
    }
  }
}

/**
 * 获取当前活跃浏览器会话数量（用于测试与系统健康检查）
 */
export function getActiveBrowserSessionsCount(): number {
  return activeBrowserSessions.size;
}

/**
 * 获取当前活跃浏览器会话只读集合
 */
export function getActiveBrowserSessions(): ReadonlySet<BrowserSession> {
  return activeBrowserSessions;
}

/**
 * 关闭指定渠道的全部活跃浏览器会话（取消进行中的采集作业）：
 * 关闭会话会使在途页面操作立即 reject，采集流水线随即失败收敛并释放渠道互斥。
 * 返回是否存在匹配渠道的活跃会话。
 */
export async function closeChannelBrowserSessions(channelCode: string): Promise<boolean> {
  const code = (channelCode || '').trim().toUpperCase();
  const targets = Array.from(activeBrowserSessions).filter(
    (session) => (session.channelCode || '').trim().toUpperCase() === code
  );
  await Promise.allSettled(
    targets.map(async (session) => {
      try {
        await session.close();
      } catch {
        // 忽略单个关闭异常：context close 监听器同样会完成注销与锁释放
      }
    })
  );
  return targets.length > 0;
}

/**
 * 统一清场函数：并发安全关闭所有未释放的 BrowserContext，完全清空活跃集合，释放 Profile 物理锁文件
 */
export async function closeAllBrowserSessions(): Promise<void> {
  const sessions = Array.from(activeBrowserSessions);
  activeBrowserSessions.clear();

  await Promise.allSettled(
    sessions.map(async (session) => {
      try {
        await session.close();
      } catch {
        // 忽略单个关闭异常，确保所有 session 都被尝试关闭
      } finally {
        // 关键保护：仅对非外部 CDP 连接（即本进程所启动）的 session 清理物理锁，严禁误删外部运行实例的锁文件
        if (session.profileDir && !session.isExternalCdp) {
          releaseProfileLocks(session.profileDir);
        }
      }
    })
  );
}

/**
 * 判定 Page 实例是否存活可用（排查已关闭或发生 OOM 渲染进程崩溃的 Page）
 */
export function isPageAlive(page?: Page | null): boolean {
  if (!page) return false;
  if ((page as { __sl_crashed?: boolean }).__sl_crashed) return false;
  return typeof page.isClosed === 'function' ? !page.isClosed() : true;
}

/**
 * 绑定 Page 崩溃监听器，标记崩溃状态以便生命周期探测和自动自愈
 */
function attachPageCrashListener(page: Page): void {
  if (typeof page?.on === 'function') {
    page.on('crash', () => {
      (page as { __sl_crashed?: boolean }).__sl_crashed = true;
    });
  }
}

/**
 * 解析指定渠道的专属 Chrome Remote Debugging 端口
 * 使得同一渠道跨进程（如 CLI 重复执行、桌面端与脚本协同）能够通过 CDP 复用已开启的浏览器视窗与 Tab
 */
export function resolveChannelDebugPort(channelCode: string): number {
  const code = (channelCode || 'MEITUAN').trim().toUpperCase();
  const PORT_MAP: Record<string, number> = {
    MEITUAN: 9222,
    MEITUANBIZ: 9223,
    DOUYIN: 9224,
    CTRIP: 9225,
  };
  if (PORT_MAP[code]) return PORT_MAP[code];
  let hash = 0;
  for (let i = 0; i < code.length; i++) {
    hash = (hash * 31 + code.charCodeAt(i)) & 0xffff;
  }
  return 9226 + (hash % 74);
}

/**
 * 尝试通过 CDP 连接当前渠道已在本地运行的 Chrome 实例
 */
async function tryConnectExistingBrowser(
  port: number,
  channelCode?: string
): Promise<{
  browser: { close: () => Promise<void> };
  context: BrowserContext;
  page: Page;
} | null> {
  try {
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, {
      timeout: 1200,
    });
    const contexts = browser.contexts?.() || [];
    if (contexts.length === 0) {
      await browser.close?.();
      return null;
    }
    const context = contexts[0];
    const pages = context.pages?.() || [];
    const alivePages = pages.filter((p) => isPageAlive(p));

    // 优先匹配非空白页或属于该渠道域名的活跃 Tab
    let page: Page | null = null;
    if (channelCode) {
      const code = channelCode.toUpperCase();
      const channelPatterns: Record<string, RegExp> = {
        DOUYIN: /douyin\.com/i,
        MEITUAN: /meituan\.com/i,
        MEITUANBIZ: /meituan\.com/i,
        CTRIP: /ctrip\.com/i,
      };
      const pattern = channelPatterns[code];
      if (pattern) {
        page = alivePages.find((p) => typeof p.url === 'function' && pattern.test(p.url())) || null;
      }
    }
    if (!page) {
      // 其次优先非 about:blank 页面
      page = alivePages.find((p) => typeof p.url === 'function' && p.url() && !p.url().startsWith('about:blank')) || null;
    }
    if (!page) {
      page = alivePages.length > 0 ? alivePages[0] : await context.newPage();
    }

    attachPageCrashListener(page);

    return { browser, context, page };
  } catch {
    return null;
  }
}

/**
 * 通过 CDP 调整已存在的浏览器窗口（兼容复用会话/外部 CDP 场景）
 */
async function setBrowserWindowState(
  page: Page,
  windowState: 'maximized' | 'fullscreen'
): Promise<void> {
  try {
    const context = typeof page.context === 'function' ? page.context() : null;
    if (!context || typeof context.newCDPSession !== 'function') return;

    const cdp = await context.newCDPSession(page);
    try {
      const { windowId } = await cdp.send('Browser.getWindowForTarget');
      await cdp.send('Browser.setWindowBounds', {
        windowId,
        bounds: { windowState },
      });
    } finally {
      await cdp.detach().catch(() => {});
    }
  } catch {
    // 窗口状态调整失败不阻断值守启动
  }
}

/**
 * 获取或创建渠道绑定的持久化 Chromium 会话；同一渠道只保留一个浏览器上下文并唯一绑定一个 Tab。
 */
export async function createPersistentBrowserSession(
  options: LaunchBrowserOptions
): Promise<BrowserSession> {
  const profileDir = resolveChromeProfileDir(options.channelCode);
  const existingSession = Array.from(activeBrowserSessions)
    .find((session) => session.profileDir === profileDir);

  const isHeadless = options.headless ?? (process.env[PROCESS_ENV_KEYS.playwrightHeadless] === 'true');

  // 1. 进程内已有活跃会话：直接复用 Tab 或自愈恢复
  if (existingSession) {
    if (isPageAlive(existingSession.page)) {
      if (!isHeadless) {
        try {
          await existingSession.page.bringToFront();
        } catch {
          // 忽略前台激活异常
        }
        if (options.kioskMode) {
          await setBrowserWindowState(existingSession.page, 'fullscreen');
        } else if (options.startMaximized) {
          await setBrowserWindowState(existingSession.page, 'maximized');
        }
      }
      return existingSession;
    }

    const pages = existingSession.context.pages?.() || [];
    const availablePages = pages.filter((p) => isPageAlive(p));
    const restoredPage = availablePages.length > 0 ? availablePages[0] : await existingSession.context.newPage();

    if (!isHeadless) {
      try {
        await restoredPage.bringToFront();
      } catch {
        // 忽略前台激活异常
      }
      if (options.kioskMode) {
        await setBrowserWindowState(restoredPage, 'fullscreen');
      } else if (options.startMaximized) {
        await setBrowserWindowState(restoredPage, 'maximized');
      }
    }

    attachPageCrashListener(restoredPage);
    existingSession.page = restoredPage;
    return existingSession;
  }

  // 2. 跨进程探测（如 CLI 重复执行、独立脚本接入）：尝试连接已在本地端口运行的同渠道 Chrome 实例
  const debugPort = resolveChannelDebugPort(options.channelCode);
  const cdpSession = await tryConnectExistingBrowser(debugPort, options.channelCode);
  if (cdpSession) {
    if (!isHeadless) {
      try {
        await cdpSession.page.bringToFront?.();
      } catch {
        // 忽略前台激活异常
      }
      if (options.kioskMode) {
        await setBrowserWindowState(cdpSession.page, 'fullscreen');
      } else if (options.startMaximized) {
        await setBrowserWindowState(cdpSession.page, 'maximized');
      }
    }

    // 为外部 CDP 连接补充反爬与视觉追踪注入
    try {
      await injectStealthScripts(cdpSession.context);
      if (!isHeadless) {
        await installVisualTracker(cdpSession.context);
        await ensureVisualTrackerInjected(cdpSession.page);
      }
    } catch {
      // 忽略注入异常
    }

    const session: BrowserSession = {
      context: cdpSession.context,
      page: cdpSession.page,
      profileDir,
      channelCode: options.channelCode,
      isExternalCdp: true,
      close: async () => {
        activeBrowserSessions.delete(session);
        try {
          // 断开 CDP 连接，绝不关闭外部已运行的浏览器窗口与 Tab
          await cdpSession.browser.close();
        } catch {
          // 忽略断开异常
        }
      },
    };

    activeBrowserSessions.add(session);
    return session;
  }

  // 3. 确保 profile 目录存在
  if (!fs.existsSync(profileDir)) {
    fs.mkdirSync(profileDir, { recursive: true });
  } else {
    // 启动前先行清理可能残留的遗留物理锁
    releaseProfileLocks(profileDir);
  }

  const shouldUseKiosk = Boolean(options.kioskMode) && !isHeadless;
  const shouldStartMaximized = Boolean(options.startMaximized) && !isHeadless && !shouldUseKiosk;
  const launchArgs = getStealthLaunchArgs();
  if (shouldUseKiosk || shouldStartMaximized) {
    // --window-size 会覆盖窗口启动参数，二者同时存在时需移除固定窗口尺寸
    const windowSizeIndex = launchArgs.findIndex((arg) => arg.startsWith('--window-size='));
    if (windowSizeIndex >= 0) {
      launchArgs.splice(windowSizeIndex, 1);
    }
  }
  if (shouldUseKiosk) {
    // Kiosk 全屏且隐藏标签栏/地址栏/窗口控制按钮，值守期间无法通过浏览器外壳切换页面
    launchArgs.push('--kiosk');
  } else if (shouldStartMaximized) {
    launchArgs.push('--start-maximized');
  }
  launchArgs.push(`--remote-debugging-port=${debugPort}`);

  const context = await chromium.launchPersistentContext(profileDir, {
    headless: isHeadless,
    channel: 'chrome',
    chromiumSandbox: true,
    args: launchArgs,
    ignoreDefaultArgs: ['--enable-automation', '--no-sandbox', '--use-mock-keychain', '--password-store=basic'],
    viewport: null,
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    ignoreHTTPSErrors: true,
  });

  // 注入反爬脚本
  await injectStealthScripts(context);

  // 注入大模型接管风格的视觉自动化轨迹与状态 HUD (在可视化模式下)
  if (!isHeadless) {
    await installVisualTracker(context);
  }

  const pages = context.pages?.() || [];
  const alivePages = pages.filter((p) => isPageAlive(p));
  const page = alivePages.length > 0 ? alivePages[0] : await context.newPage();
  attachPageCrashListener(page);

  // 若以可视化模式运行，将窗口置于前台激活，并确保视觉指示器与接管渲染在当前页面就绪
  if (!isHeadless) {
    try {
      await page.bringToFront();
    } catch {
      // 忽略前台激活异常
    }
    if (shouldUseKiosk) {
      // 双保险：部分 Chrome 版本会忽略 --kiosk，再通过 CDP 置为全屏
      await setBrowserWindowState(page, 'fullscreen');
    } else if (shouldStartMaximized) {
      await setBrowserWindowState(page, 'maximized');
    }
    await ensureVisualTrackerInjected(page);
  }

  const session: BrowserSession = {
    context,
    page,
    profileDir,
    channelCode: options.channelCode,
    close: async () => {
      activeBrowserSessions.delete(session);
      try {
        await context.close();
      } catch {
        // 忽略关闭时的非致命异常
      } finally {
        releaseProfileLocks(profileDir);
      }
    },
  };

  // 监听底层 Context close 事件（如用户手动关闭浏览器窗口），自动注销并释放锁
  context.on?.('close', () => {
    activeBrowserSessions.delete(session);
    releaseProfileLocks(profileDir);
  });

  activeBrowserSessions.add(session);

  return session;
}
