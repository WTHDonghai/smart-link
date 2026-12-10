import { describe, it, expect, vi, afterEach } from 'vitest';
import type { BrowserContext, Page } from 'playwright';
import {
  installBrowserClickLock,
  installBrowserClickLockScript,
  setBrowserClickLocked,
  unlockBrowserClickForManualVerification,
  withBrowserClickUnlocked,
} from '@/src/crawler/browserClickLock';

describe('browserClickLock', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('should install the click lock into the context init scripts and all current frames', async () => {
    const frame = { evaluate: vi.fn().mockResolvedValue(undefined) };
    const page = { frames: vi.fn().mockReturnValue([frame]) } as unknown as Page;
    const context = { addInitScript: vi.fn().mockResolvedValue(undefined) } as unknown as BrowserContext;

    await installBrowserClickLock(context, page);

    expect(context.addInitScript).toHaveBeenCalledWith(expect.any(Function), {
      stateKey: expect.any(String),
      locked: true,
    });
    expect(frame.evaluate).toHaveBeenCalledWith(expect.any(Function), {
      stateKey: expect.any(String),
      locked: true,
    });
  });

  it('should install the click lock into every page and frame in the same browser context', async () => {
    const frameA = { evaluate: vi.fn().mockResolvedValue(undefined) };
    const frameB = { evaluate: vi.fn().mockResolvedValue(undefined) };
    const pageA = { frames: vi.fn().mockReturnValue([frameA]) } as unknown as Page;
    const pageB = { frames: vi.fn().mockReturnValue([frameB]) } as unknown as Page;
    Object.assign(pageA, {
      context: () => ({ pages: () => [pageA, pageB] }),
    });
    const context = { addInitScript: vi.fn().mockResolvedValue(undefined) } as unknown as BrowserContext;

    await installBrowserClickLock(context, pageA);

    expect(frameA.evaluate).toHaveBeenCalledWith(expect.any(Function), {
      stateKey: expect.any(String),
      locked: true,
    });
    expect(frameB.evaluate).toHaveBeenCalledWith(expect.any(Function), {
      stateKey: expect.any(String),
      locked: true,
    });
  });

  it('should keep installation best-effort for test doubles or unsupported external contexts', async () => {
    const page = {} as unknown as Page;
    const context = {} as unknown as BrowserContext;

    await expect(installBrowserClickLock(context, page)).resolves.toBeUndefined();
  });

  it('should set the lock state on every frame', async () => {
    const frame = { evaluate: vi.fn().mockResolvedValue(undefined) };
    const page = { frames: vi.fn().mockReturnValue([frame]) } as unknown as Page;

    await setBrowserClickLocked(page, false);
    await unlockBrowserClickForManualVerification(page);

    const states = frame.evaluate.mock.calls.map((call) => (call[1] as { locked: boolean }).locked);
    expect(states).toEqual([false, false]);
  });

  it('should bypass the lock only during the wrapped automated click and restore it on failure', async () => {
    const frame = { evaluate: vi.fn().mockResolvedValue(undefined) };
    const page = { frames: vi.fn().mockReturnValue([frame]) } as unknown as Page;

    const action = vi.fn().mockRejectedValue(new Error('click failed'));
    await expect(withBrowserClickUnlocked(page, action)).rejects.toThrow('click failed');

    expect(action).toHaveBeenCalledTimes(1);
    const bypassDepths = frame.evaluate.mock.calls.map(
      (call) => (call[1] as { depthDelta: number }).depthDelta
    );
    expect(bypassDepths).toEqual([1, -1]);
  });

  it('should block trusted-like user clicks while locked and allow them inside bypass depth', () => {
    const listeners = new Map<string, EventListener>();
    const target = window as unknown as Record<string, unknown>;
    const testStateKey = '__test_click_lock__';
    const originalAddEventListener = target.addEventListener;
    const originalLocation = target.location;
    const originalState = target[testStateKey];

    target.addEventListener = vi.fn((type: string, listener: EventListener) => {
      listeners.set(type, listener);
    });
    target.location = { href: 'https://eb.meituan.com/order/list' };

    try {
      installBrowserClickLockScript({ stateKey: testStateKey, locked: true });
      const clickListener = listeners.get('click');
      expect(clickListener).toBeTypeOf('function');

      const blockedEvent = {
        preventDefault: vi.fn(),
        stopImmediatePropagation: vi.fn(),
      } as unknown as Event;
      clickListener!(blockedEvent);
      expect(blockedEvent.preventDefault).toHaveBeenCalledTimes(1);
      expect(blockedEvent.stopImmediatePropagation).toHaveBeenCalledTimes(1);

      const state = (target as Record<string, { locked: boolean; bypassDepth: number }>)[
        testStateKey
      ];
      state.bypassDepth = 1;

      const allowedEvent = {
        preventDefault: vi.fn(),
        stopImmediatePropagation: vi.fn(),
      } as unknown as Event;
      clickListener!(allowedEvent);
      expect(allowedEvent.preventDefault).not.toHaveBeenCalled();
      expect(allowedEvent.stopImmediatePropagation).not.toHaveBeenCalled();
    } finally {
      if (originalAddEventListener === undefined) {
        delete target.addEventListener;
      } else {
        target.addEventListener = originalAddEventListener;
      }
      if (originalLocation === undefined) {
        delete target.location;
      } else {
        target.location = originalLocation;
      }
      if (originalState === undefined) {
        delete target[testStateKey];
      } else {
        target[testStateKey] = originalState;
      }
    }
  });
});
