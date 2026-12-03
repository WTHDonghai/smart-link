/**
 * 渲染冒烟：用 react-dom/server 把三个页面真实渲染一遍（不依赖浏览器）。
 * 目的：捕获单测覆盖不到的组件运行时错误（hook 误用、undefined 解引用、key 重复等）。
 */
import { describe, it, expect } from 'vitest';
import { renderToString } from 'react-dom/server';
import { SessionProvider } from '@admin/store/session';
import { LoginPage } from '@admin/pages/LoginPage';
import { ReleasePage } from '@admin/pages/ReleasePage';
import { LogAnalysisPage } from '@admin/pages/LogAnalysisPage';
import { Button, Card, Badge, EmptyState, StatTile, Pre } from '@admin/components/ui';

function render(node: React.ReactElement): string {
  return renderToString(<SessionProvider>{node}</SessionProvider>);
}

describe('页面渲染冒烟', () => {
  it('LoginPage 渲染开始登录按钮与网关地址', () => {
    const html = render(<LoginPage onSignedIn={() => {}} />);
    expect(html).toContain('开始登录');
    expect(html).toContain('Smart Link 管理端');
    expect(html).toContain('bridgex-api.wop.foxhis.com');
  });

  it('ReleasePage 渲染三块卡片与空态', () => {
    localStorage.clear();
    const html = render(<ReleasePage />);
    expect(html).toContain('上传新版本');
    expect(html).toContain('版本记录（本浏览器）');
    expect(html).toContain('还没有上传记录');
    expect(html).toContain('未登录');
  });

  it('LogAnalysisPage 空态渲染拖入区', () => {
    const html = render(<LogAnalysisPage />);
    expect(html).toContain('把客户机回收的日志文件拖到这里');
    expect(html).toContain('还没有日志');
  });

  it('UI 原语可独立渲染', () => {
    const html = renderToString(
      <>
        <Button variant="primary">上传到 OSS</Button>
        <Card title="标题" extra={<Badge tone="info">x</Badge>}>内容</Card>
        <StatTile label="KPI" value={42} hint="hint" />
        <EmptyState title="空" />
        <Pre>{'{"a":1}'}</Pre>
      </>
    );
    expect(html).toContain('上传到 OSS');
    expect(html).toContain('标题');
    expect(html).toContain('42');
    // SSR 会把引号转义为 &quot;
    expect(html).toContain('{&quot;a&quot;:1}');
  });
});
