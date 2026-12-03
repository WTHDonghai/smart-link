/**
 * 轻量 UI 原语：与桌面端 Geist/西软蓝风格对齐，不引入组件库。
 * 状态不只用颜色表达：徽章带文字，按钮有明确动词+名词。
 */

import { useEffect, useRef, type ButtonHTMLAttributes, type ReactNode } from 'react';

type ButtonVariant = 'primary' | 'secondary' | 'tertiary' | 'error';

const BUTTON_VARIANTS: Record<ButtonVariant, string> = {
  primary: 'bg-brand-600 text-white hover:bg-brand-700 disabled:bg-neutral-300 disabled:text-neutral-500',
  secondary: 'bg-white text-neutral-900 border border-neutral-300 hover:border-neutral-400 disabled:opacity-50',
  tertiary: 'text-brand-600 hover:bg-brand-50 disabled:text-neutral-400',
  error: 'bg-red-700 text-white hover:bg-red-800 disabled:opacity-50',
};

export function Button({
  variant = 'secondary',
  size = 'md',
  className = '',
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant; size?: 'sm' | 'md' | 'lg' }) {
  const sizing = size === 'sm' ? 'h-8 px-3 text-sm' : size === 'lg' ? 'h-12 px-5 text-base' : 'h-10 px-4 text-sm';
  return (
    <button
      type="button"
      className={`inline-flex items-center justify-center gap-2 rounded-md font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 disabled:cursor-not-allowed ${BUTTON_VARIANTS[variant]} ${sizing} ${className}`}
      {...props}
    />
  );
}

/**
 * 模态浮层：遮罩点击 / Escape 关闭、激活期间锁定 body 滚动、role="dialog" + aria-modal。
 * 用于不可逆操作的二次确认与设置面板；页面内联 fixed 骨架一律改用本组件。
 */
export function Modal({
  title,
  onClose,
  maxWidthClassName = 'max-w-lg',
  children,
}: {
  title: ReactNode;
  onClose: () => void;
  maxWidthClassName?: string;
  children: ReactNode;
}) {
  // 调用方通常传内联箭头函数；用 ref 持有最新 onClose，让 effect 只在挂载/卸载时绑定一次，
  // 否则每次父组件重渲染都会解锁再锁一次 body 滚动
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onCloseRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={typeof title === 'string' ? title : undefined}
        className={`w-full ${maxWidthClassName} rounded-lg bg-white p-6 shadow-xl`}
        onClick={(event) => event.stopPropagation()}
      >
        {title}
        {children}
      </div>
    </div>
  );
}

export function Card({ title, extra, children, className = '' }: { title?: ReactNode; extra?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`rounded-lg border border-neutral-200 bg-white shadow-[0_2px_2px_rgba(0,0,0,0.04)] ${className}`}>
      {(title || extra) && (
        <header className="flex items-center justify-between border-b border-neutral-100 px-5 py-3">
          <h2 className="text-base font-semibold text-neutral-1000">{title}</h2>
          {extra}
        </header>
      )}
      <div className="p-5">{children}</div>
    </section>
  );
}

type BadgeTone = 'neutral' | 'success' | 'warning' | 'danger' | 'info';

const BADGE_TONES: Record<BadgeTone, string> = {
  neutral: 'bg-neutral-100 text-neutral-700',
  success: 'bg-green-50 text-green-800',
  warning: 'bg-amber-50 text-amber-800',
  danger: 'bg-red-50 text-red-800',
  info: 'bg-brand-50 text-brand-700',
};

export function Badge({ tone = 'neutral', children, className = '' }: { tone?: BadgeTone; children: ReactNode; className?: string }) {
  return (
    <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${BADGE_TONES[tone]} ${className}`}>
      {children}
    </span>
  );
}

export function EmptyState({ title, hint, action }: { title: string; hint?: string; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-neutral-300 bg-neutral-50 px-6 py-12 text-center">
      <p className="text-sm font-medium text-neutral-700">{title}</p>
      {hint && <p className="max-w-md text-sm text-neutral-500">{hint}</p>}
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}

/** KPI 数字块：label / value / 可选说明 */
export function StatTile({ label, value, hint, tone }: { label: string; value: ReactNode; hint?: string; tone?: BadgeTone }) {
  return (
    <div className="rounded-lg border border-neutral-200 bg-white px-4 py-3">
      <p className="text-xs text-neutral-500">{label}</p>
      <p className={`mt-1 font-mono text-2xl font-semibold ${tone === 'danger' ? 'text-red-700' : tone === 'success' ? 'text-green-700' : tone === 'warning' ? 'text-amber-700' : 'text-neutral-1000'}`}>
        {value}
      </p>
      {hint && <p className="mt-1 text-xs text-neutral-500">{hint}</p>}
    </div>
  );
}

export function Pre({ children, className = '' }: { children: ReactNode; className?: string }) {
  return (
    <pre className={`max-h-96 overflow-auto rounded-md bg-neutral-50 p-3 text-xs leading-relaxed text-neutral-800 ${className}`}>
      {children}
    </pre>
  );
}
