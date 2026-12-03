/**
 * 应用外壳：hash 路由（#/releases / #/logs）+ 侧边栏 + 登录门禁。
 * 不引入 react-router：只有两个页面，hash 足够。
 */

import { useEffect, useState, type ReactNode } from 'react';
import { SessionProvider, useSession } from '@admin/store/session';
import { LoginPage } from '@admin/pages/LoginPage';
import { ReleasePage } from '@admin/pages/ReleasePage';
import { LogAnalysisPage } from '@admin/pages/LogAnalysisPage';
import { Badge, Button, Modal } from '@admin/components/ui';

type Route = 'releases' | 'logs';

function readRoute(): Route {
  const hash = window.location.hash.replace(/^#\/?/, '');
  return hash === 'logs' ? 'logs' : 'releases';
}

export function App() {
  return (
    <SessionProvider>
      <Shell />
    </SessionProvider>
  );
}

function Shell() {
  const { session, usable, signOut, platformBaseUrl, setPlatformBaseUrl } = useSession();
  const [route, setRoute] = useState<Route>(() => readRoute());
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [baseUrlDraft, setBaseUrlDraft] = useState(platformBaseUrl);

  useEffect(() => {
    const onHash = () => setRoute(readRoute());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => setBaseUrlDraft(platformBaseUrl), [platformBaseUrl]);

  // 日志分析不需要登录（纯本地）；版本管理需要
  const needsLogin = route === 'releases' && !usable;

  return (
    <div className="flex min-h-screen">
      <aside className="flex w-56 shrink-0 flex-col border-r border-neutral-200 bg-white">
        <div className="px-5 py-4">
          <h1 className="text-base font-semibold text-neutral-1000">Smart Link 管理端</h1>
          <p className="text-xs text-neutral-500">开发员工具 · 纯本地</p>
        </div>
        <nav className="flex-1 space-y-1 px-3">
          <NavLink active={route === 'releases'} href="#/releases" label="版本管理" />
          <NavLink active={route === 'logs'} href="#/logs" label="日志分析" />
        </nav>
        <div className="space-y-2 border-t border-neutral-100 px-3 py-3">
          {session ? (
            <div className="flex items-center justify-between">
              <div className="min-w-0">
                <p className="truncate text-xs text-neutral-600">租户 <code>{session.tenantId}</code></p>
                <Badge tone={usable ? 'success' : 'warning'}>{usable ? '已登录' : 'token 已过期'}</Badge>
              </div>
              <Button size="sm" variant="tertiary" onClick={signOut}>
                退出登录
              </Button>
            </div>
          ) : (
            <Button size="sm" variant="secondary" className="w-full" onClick={() => { window.location.hash = '#/releases'; }}>
              登录平台
            </Button>
          )}
          <Button size="sm" variant="tertiary" className="w-full" onClick={() => setSettingsOpen(true)}>
            设置网关地址
          </Button>
        </div>
      </aside>

      <main className="flex-1 p-6">
        {needsLogin ? (
          <LoginPage onSignedIn={() => setRoute(readRoute())} />
        ) : route === 'releases' ? (
          <ReleasePage />
        ) : (
          <LogAnalysisPage />
        )}
      </main>

      {settingsOpen && (
        <Modal
          title={<h2 className="text-base font-semibold">平台网关地址</h2>}
          onClose={() => setSettingsOpen(false)}
          maxWidthClassName="max-w-md"
        >
          <p className="mt-1 text-xs text-neutral-500">用于 OAuth 登录与文件服务预签名。留空恢复默认值。浏览器直接访问该网关需要平台侧允许本站跨域（CORS）。</p>
          <input
            value={baseUrlDraft}
            onChange={(e) => setBaseUrlDraft(e.target.value)}
            placeholder="https://bridgex-api.wop.foxhis.com"
            className="mt-3 h-10 w-full rounded-md border border-neutral-300 px-3 font-mono text-sm"
          />
          <div className="mt-4 flex justify-end gap-2">
            <Button variant="tertiary" onClick={() => setSettingsOpen(false)}>取消</Button>
            <Button
              variant="primary"
              onClick={() => {
                setPlatformBaseUrl(baseUrlDraft);
                setSettingsOpen(false);
              }}
            >
              保存地址
            </Button>
          </div>
        </Modal>
      )}
    </div>
  );
}

function NavLink({ active, href, label }: { active: boolean; href: string; label: string }) {
  return (
    <a
      href={href}
      className={`block rounded-md px-3 py-2 text-sm font-medium ${
        active ? 'bg-brand-50 text-brand-700' : 'text-neutral-600 hover:bg-neutral-100'
      }`}
    >
      {label}
    </a>
  );
}
