import type { BrowserContext, Frame, Page } from 'playwright';

/** 每次进程启动动态派生状态键，避免固定属性名被平台页面脚本探测。 */
const CLICK_LOCK_STATE_KEY = `__sl_click_lock_${Math.random().toString(36).slice(2, 10)}`;

interface BrowserClickLockState {
  locked: boolean;
  bypassDepth: number;
  /** 把锁状态同步到页面视觉表现（禁用 hover/指针样式）；由锁脚本在同一 state 上挂载。 */
  syncVisualState?: () => void;
  /** 已注入的构造样式表；同一 document 内重复安装时复用，避免叠加规则。 */
  visualStyleSheet?: CSSStyleSheet;
}

interface BrowserClickLockScriptOptions {
  stateKey: string;
  locked: boolean;
}

/**
 * 页面初始化脚本：在每一个 document/frame 中安装人工点击拦截器。
 *
 * 值守运行期间默认锁定，仅放行由 `withBrowserClickUnlocked` 包裹的自动化点击，
 * 避免操作人员在值守浏览器中误点导致页面状态被改变或遮挡自动化操作。
 * 通过捕获阶段拦截 pointer/mouse/touch 类事件，不依赖页面自身的事件处理能力。
 * 同一锁状态同时驱动页面视觉禁用（无 hover 高亮，光标显示禁用态），让禁用状态对操作人员可见。
 */
export function installBrowserClickLockScript(options: BrowserClickLockScriptOptions): void {
  const { stateKey, locked } = options;

  // 登录/扫码页必须保留人工点击能力，否则首次登录或登录态失效后无法完成验证
  const currentUrl = String(window.location.href || '');
  if (
    /(?:passport|login|signin|sso)\./i.test(currentUrl) ||
    /\/(?:login|signin|passport|sso)(?:[/?#]|$)/i.test(currentUrl)
  ) {
    return;
  }

  const target = window as unknown as Record<string, BrowserClickLockState | undefined>;
  const visualClass = `${stateKey}-visual`;
  let state = target[stateKey];

  const syncVisualState = (): void => {
    if (typeof document === 'undefined') return;
    const root = document.documentElement;
    if (!root) return;
    if (state?.locked && state.bypassDepth === 0) {
      root.classList.add(visualClass);
    } else {
      root.classList.remove(visualClass);
    }
  };

  if (!state) {
    state = { locked, bypassDepth: 0 };
    target[stateKey] = state;

    const blockUserClick = (event: Event): void => {
      if (!state?.locked || state.bypassDepth > 0) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };

    const blockedEvents = [
      'pointerdown',
      'pointerup',
      'mousedown',
      'mouseup',
      'click',
      'auxclick',
      'dblclick',
      'contextmenu',
      'touchstart',
      'touchend',
      'dragstart',
      'drop',
    ];
    for (const eventType of blockedEvents) {
      window.addEventListener(eventType, blockUserClick, { capture: true, passive: false });
    }
  }

  state.locked = locked;
  state.syncVisualState = syncVisualState;

  // 视觉层复用同一把锁的状态：锁定期间禁用指针命中，页面不会触发 :hover 高亮；
  // 光标统一显示 not-allowed，明确告知操作人员当前页面不可点击。
  // 保留 body/iframe 的文档级滚动能力，避免值守页面完全无法滚动观察。
  // 自动化点击通过 bypassDepth 临时解除，解锁后恢复页面原始指针表现。
  // 使用构造样式表而不是 <style>，避免平台页面的 CSP style-src 将注入规则拦截。
  if (typeof document !== 'undefined' && typeof CSSStyleSheet !== 'undefined') {
    if (!state.visualStyleSheet) {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(
        `html.${visualClass} * { pointer-events: none !important; cursor: not-allowed !important; }
         html.${visualClass} body, html.${visualClass} iframe { pointer-events: auto !important; }`
      );
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
      state.visualStyleSheet = sheet;
    }
  }

  syncVisualState();
}

/** 收集当前页面及其全部子 frame；Playwright 的 Page 与 Frame 均支持 evaluate。 */
function collectPageFrames(page: Page): Array<Page | Frame> {
  try {
    const frames = typeof page.frames === 'function' ? page.frames() : [];
    return frames.length > 0 ? frames : [page];
  } catch {
    return [page];
  }
}

/**
 * 收集同一浏览器上下文中所有页面及其全部子 frame。
 *
 * 值守浏览器是多 Tab 窗口：只锁定当前受控 Tab 时，操作人员仍可切换到其他 Tab 点击。
 * 因此安装/解锁/绕过都按整个 Context 覆盖，确保整个浏览器窗口内的人工点击行为一致。
 */
function collectBrowserTargets(page: Page): Array<Page | Frame> {
  const targets = new Set<Page | Frame>();
  const collectPage = (candidate?: Page | null): void => {
    if (!candidate) return;
    try {
      if (candidate.isClosed?.()) return;
    } catch {
      return;
    }
    for (const frame of collectPageFrames(candidate)) {
      targets.add(frame);
    }
  };

  try {
    const context = typeof page.context === 'function' ? page.context() : null;
    const pages = context && typeof context.pages === 'function' ? context.pages() : [];
    for (const candidate of pages) collectPage(candidate);
  } catch {
    // Context 已关闭或测试桩不支持时退回单页模式
  }

  collectPage(page);
  return Array.from(targets);
}

/**
 * 安装值守浏览器人工点击锁。
 *
 * - `context.addInitScript` 保证后续导航与新 iframe 默认锁定；
 * - 对上下文中已加载的所有页面、全部子 frame 立即补装。
 */
export async function installBrowserClickLock(
  context: BrowserContext,
  page: Page
): Promise<void> {
  // 安装失败必须显式抛出，避免值守在“看起来已锁定”但实际未生效的状态下继续运行。
  await context.addInitScript(installBrowserClickLockScript, {
    stateKey: CLICK_LOCK_STATE_KEY,
    locked: true,
  });

  const frames = collectBrowserTargets(page);
  await Promise.all(
    frames.map((frame) =>
      typeof frame.evaluate === 'function'
        ? frame.evaluate(installBrowserClickLockScript, {
            stateKey: CLICK_LOCK_STATE_KEY,
            locked: true,
          })
        : Promise.resolve()
    )
  );
}

/**
 * 设置当前浏览器上下文内所有页面（含全部子 frame）的人工点击锁状态。
 * 传入 false 仅用于风控/验证码场景下临时放行人工验证。
 */
export async function setBrowserClickLocked(page: Page, locked: boolean): Promise<void> {
  if (!page) return;

  const frames = collectBrowserTargets(page);
  await Promise.allSettled(
    frames.map((frame) =>
      typeof frame.evaluate === 'function'
        ? frame.evaluate(
            (options: { stateKey: string; locked: boolean }) => {
              const state = (window as unknown as Record<
                string,
                BrowserClickLockState | undefined
              >)[options.stateKey];
              if (state) {
                state.locked = options.locked;
                state.syncVisualState?.();
              }
            },
            { stateKey: CLICK_LOCK_STATE_KEY, locked }
          )
        : Promise.resolve()
    )
  );
}

/** 风控/验证码出现时临时解锁，供操作人员在浏览器中完成人工验证。 */
export function unlockBrowserClickForManualVerification(page: Page): Promise<void> {
  return setBrowserClickLocked(page, false);
}

/** 调整自动化点击的放行深度；支持嵌套调用且不会因异常导致锁状态泄漏。 */
async function changeBypassDepth(page: Page, delta: number): Promise<void> {
  if (!page) return;

  const frames = collectBrowserTargets(page);
  await Promise.allSettled(
    frames.map((frame) =>
      typeof frame.evaluate === 'function'
        ? frame.evaluate(
            (options: { stateKey: string; depthDelta: number }) => {
              const state = (window as unknown as Record<
                string,
                BrowserClickLockState | undefined
              >)[options.stateKey];
              if (!state) return;
              state.bypassDepth = Math.max(0, state.bypassDepth + options.depthDelta);
              state.syncVisualState?.();
            },
            { stateKey: CLICK_LOCK_STATE_KEY, depthDelta: delta }
          )
        : Promise.resolve()
    )
  );
}

/**
 * 在自动化点击期间临时放行页面点击事件。
 * 只包裹自动化自身的 click 调用，用户的人工点击在其余时间仍会被拦截。
 */
export async function withBrowserClickUnlocked<T>(
  page: Page,
  action: () => Promise<T>
): Promise<T> {
  await changeBypassDepth(page, 1);
  try {
    return await action();
  } finally {
    await changeBypassDepth(page, -1);
  }
}
