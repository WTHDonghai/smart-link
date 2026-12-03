/**
 * 登录态：Context + useReducer，管理端体量小，不引入 Redux。
 * session 存 sessionStorage（关标签页即登出），平台网关地址存 localStorage（可覆盖默认值）。
 */

import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  loadSession,
  saveSession,
  clearSession,
  isSessionFresh,
  SESSION_FRESH_MARGIN_MS,
  type PlatformSession,
} from '@admin/services/platformAuth';

export const DEFAULT_PLATFORM_BASE_URL = 'https://bridgex-api.wop.foxhis.com';
const BASE_URL_STORAGE_KEY = 'smartlink_admin_platform_base_url';

export function loadPlatformBaseUrl(): string {
  return localStorage.getItem(BASE_URL_STORAGE_KEY) || DEFAULT_PLATFORM_BASE_URL;
}

export function savePlatformBaseUrl(url: string): void {
  localStorage.setItem(BASE_URL_STORAGE_KEY, url);
}

interface SessionState {
  session: PlatformSession | null;
  platformBaseUrl: string;
  /** 当前会话是否可用于发请求（token 未过期） */
  usable: boolean;
}

interface SessionActions {
  signIn: (session: PlatformSession) => void;
  signOut: () => void;
  setPlatformBaseUrl: (url: string) => void;
}

const SessionContext = createContext<(SessionState & SessionActions) | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<PlatformSession | null>(() => loadSession());
  const [platformBaseUrl, setBaseUrl] = useState<string>(() => loadPlatformBaseUrl());
  // 时间本身也参与 usable 的计算：token 过期那一刻要重新求值，否则标签页开着不动会一直显示「可用」
  const [nowTick, setNowTick] = useState(() => Date.now());

  useEffect(() => {
    if (!session) return;
    const remaining = session.expiresAt - SESSION_FRESH_MARGIN_MS - Date.now();
    if (remaining <= 0) return;
    const timer = window.setTimeout(() => setNowTick(Date.now()), remaining + 1);
    return () => window.clearTimeout(timer);
  }, [session]);

  const value = useMemo<SessionState & SessionActions>(
    () => ({
      session,
      platformBaseUrl,
      usable: isSessionFresh(session, nowTick),
      signIn: (next) => {
        saveSession(next);
        setNowTick(Date.now());
        setSession(next);
      },
      signOut: () => {
        clearSession();
        setSession(null);
      },
      setPlatformBaseUrl: (url) => {
        const normalized = url.trim().replace(/\/+$/, '');
        savePlatformBaseUrl(normalized);
        setBaseUrl(normalized);
      },
    }),
    [session, platformBaseUrl, nowTick]
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionState & SessionActions {
  const ctx = useContext(SessionContext);
  if (!ctx) throw new Error('useSession 必须在 SessionProvider 内使用');
  return ctx;
}
