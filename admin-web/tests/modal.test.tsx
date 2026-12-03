/**
 * Modal 行为测试（jsdom + react-dom/client，不引入 testing-library）。
 * 验证 AGENTS.md §3.3-4 弹窗三条硬约束：Escape 关闭、激活期间锁定 body 滚动、卸载后恢复。
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Modal } from '@admin/components/ui';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function renderModal(onClose: () => void) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <Modal title="确认发布 1.2.3？" onClose={onClose}>
        <p>发布后无法撤回</p>
      </Modal>
    );
  });
}

function unmount() {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null;
  container = null;
}

afterEach(() => {
  unmount();
  document.body.style.overflow = '';
});

describe('Modal 弹窗规范', () => {
  it('渲染 role=dialog / aria-modal，标题作为 aria-label', () => {
    renderModal(() => {});
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.getAttribute('aria-modal')).toBe('true');
    expect(dialog!.getAttribute('aria-label')).toBe('确认发布 1.2.3？');
    expect(dialog!.textContent).toContain('发布后无法撤回');
  });

  it('挂载时锁定 body 滚动，卸载后恢复原值', () => {
    document.body.style.overflow = 'auto';
    renderModal(() => {});
    expect(document.body.style.overflow).toBe('hidden');
    unmount();
    expect(document.body.style.overflow).toBe('auto');
  });

  it('按 Escape 触发 onClose，且只触发一次', () => {
    const onClose = vi.fn();
    renderModal(onClose);
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('按其他键不触发 onClose', () => {
    const onClose = vi.fn();
    renderModal(onClose);
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('点击遮罩触发 onClose，点击对话框内部不触发', () => {
    const onClose = vi.fn();
    renderModal(onClose);
    const overlay = document.querySelector('.fixed.inset-0') as HTMLElement;
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    act(() => {
      overlay.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    act(() => {
      dialog.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('父组件重渲染换入新的 onClose 后，Escape 调用的是最新回调', () => {
    const first = vi.fn();
    const second = vi.fn();
    renderModal(first);
    act(() => {
      root!.render(
        <Modal title="t" onClose={second}>
          <p>x</p>
        </Modal>
      );
    });
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
    // effect 只在挂载时绑定一次：重渲染不应解锁 body
    expect(document.body.style.overflow).toBe('hidden');
  });
});
