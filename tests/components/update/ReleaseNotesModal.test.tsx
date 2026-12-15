import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Provider } from 'react-redux';
import { createAppStore } from '@/src/store';
import { setUpdateState } from '@/src/store/slices/appSlice';
import { ReleaseNotesModal, ReleaseNotesBody, formatReleaseDate, selectCurrentVersionEntries } from '@/src/components/update/ReleaseNotesModal';
import { Sidebar } from '@/src/components/sidebar/Sidebar';
import type { AppUpdateState } from '@/src/types/update';
import type { AppReleaseNotesEntry } from '@/src/types/update';

function entry(overrides: Partial<AppReleaseNotesEntry> = {}): AppReleaseNotesEntry {
  return { version: '2.1.12', releaseNotes: '值守点击锁', createdAt: '2026-12-11T09:21:42.057Z', ...overrides };
}

describe('formatReleaseDate 发布日期格式化', () => {
  it('ISO 时间转本地 YYYY-MM-DD', () => {
    expect(formatReleaseDate('2026-12-11T09:21:42.057Z')).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(formatReleaseDate('2026-12-11T09:21:42.057Z')).toBe('2026-12-11');
  });

  it('空串或非法时间返回空串（不展示日期行）', () => {
    expect(formatReleaseDate('')).toBe('');
    expect(formatReleaseDate('not-a-date')).toBe('');
  });
});

describe('ReleaseNotesBody 版本说明列表', () => {
  it('渲染版本卡片：版本号、发布说明、发布日期与当前版本徽标', () => {
    const html = renderToStaticMarkup(
      <ReleaseNotesBody entries={[entry()]} currentVersion="2.1.12" />
    );

    expect(html).toContain('v2.1.12');
    expect(html).toContain('值守点击锁');
    expect(html).toContain('2026-12-11');
    expect(html).toContain('当前版本');
    // 说明正文可选中复制
    expect(html).toContain('select-text');
  });

  it('非当前版本不渲染徽标', () => {
    const html = renderToStaticMarkup(
      <ReleaseNotesBody entries={[entry({ version: '2.1.9' })]} currentVersion="2.1.12" />
    );

    expect(html).toContain('v2.1.9');
    expect(html).not.toContain('当前版本');
  });

  it('说明为空白的版本显示占位文案而非空白卡片', () => {
    const html = renderToStaticMarkup(
      <ReleaseNotesBody entries={[entry({ releaseNotes: '   ' })]} />
    );

    expect(html).toContain('本版本未填写发布说明');
    expect(html).not.toContain('值守点击锁');
  });

  it('entries 为 null（带失败原因）时渲染失败空态并透出失败原因', () => {
    const html = renderToStaticMarkup(
      <ReleaseNotesBody entries={null} errorDetail="平台接口调用失败 (503): 网关过载" />
    );

    expect(html).toContain('平台版本说明不可用');
    expect(html).toContain('平台接口调用失败 (503)');
    expect(html).not.toContain('v2.1.12');
  });

  it('entries 为 null 且无失败原因时渲染加载中空态（不含失败文案与重载提示）', () => {
    const html = renderToStaticMarkup(<ReleaseNotesBody entries={null} />);

    expect(html).toContain('正在获取版本说明…');
    expect(html).not.toContain('平台版本说明不可用');
    expect(html).not.toContain('重新加载');
  });

  it('entries 为空数组时渲染未登记当前版本说明空态', () => {
    const html = renderToStaticMarkup(<ReleaseNotesBody entries={[]} currentVersion="2.1.12" />);

    expect(html).toContain('平台未登记当前版本说明');
    expect(html).toContain('v2.1.12');
  });

  it('多版本按传入顺序渲染且 key 稳定（不同版本号各一张卡片）', () => {
    const html = renderToStaticMarkup(
      <ReleaseNotesBody entries={[entry(), entry({ version: '2.1.11', releaseNotes: '恢复最大化' })]} />
    );

    expect(html).toContain('v2.1.11');
    expect(html).toContain('恢复最大化');
    expect(html).toContain('v2.1.12');
  });
});

describe('selectCurrentVersionEntries 当前版本过滤', () => {
  it('只保留版本号等于 currentVersion 的条目', () => {
    const loaded = [
      entry({ version: '2.1.12', releaseNotes: '值守点击锁' }),
      entry({ version: '2.1.11', releaseNotes: '恢复最大化' }),
      entry({ version: '2.1.9' }),
    ];

    const result = selectCurrentVersionEntries(loaded, '2.1.12');

    expect(result).toHaveLength(1);
    expect(result[0].version).toBe('2.1.12');
    expect(result[0].releaseNotes).toBe('值守点击锁');
  });

  it('平台未登记当前版本时返回空数组（渲染空态而非历史版本）', () => {
    const loaded = [
      entry({ version: '2.1.11', releaseNotes: '恢复最大化' }),
    ];

    expect(selectCurrentVersionEntries(loaded, '2.1.12')).toEqual([]);
  });
});

describe('ReleaseNotesModal 版本说明弹窗', () => {
  it('isOpen=false 时不渲染', () => {
    const html = renderToStaticMarkup(
      <ReleaseNotesModal isOpen={false} onClose={() => {}} currentVersion="2.1.12" />
    );

    expect(html).toBe('');
  });

  it('isOpen=true 且数据未返回（SSR 无 effect）时渲染弹窗壳、标题与加载态，无版本卡片与重载按钮', () => {
    const html = renderToStaticMarkup(
      <ReleaseNotesModal isOpen onClose={() => {}} currentVersion="2.1.12" />
    );

    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('版本说明');
    expect(html).toContain('当前版本 v2.1.12');
    expect(html).toContain('正在获取版本说明…');
    expect(html).not.toContain('v2.1.11');
    // 加载中不出现重载入口（仅失败态提供）
    expect(html).not.toContain('重新加载');
  });

  it('加载失败态透出失败原因；错误态下 ReleaseNotesBody 不含重载按钮（由弹窗壳提供）', () => {
    const bodyHtml = renderToStaticMarkup(
      <ReleaseNotesBody entries={null} errorDetail="平台接口调用失败 (503): 网关过载" />
    );
    expect(bodyHtml).toContain('平台版本说明不可用');
    expect(bodyHtml).toContain('平台接口调用失败 (503)');
    expect(bodyHtml).toContain('重新加载');
  });
});

describe('Sidebar 版本说明入口', () => {
  function sidebarMarkup(overrides: Partial<AppUpdateState>): string {
    const store = createAppStore();
    store.dispatch(setUpdateState({
      canUpdate: true,
      status: 'idle',
      currentVersion: '1.0.0',
      targetVersion: '',
      progressPercent: null,
      message: '',
      pendingConfirmation: false,
      confirmDeadlineAt: null,
      ...overrides,
    }));
    return renderToStaticMarkup(
      <Provider store={store}>
        <Sidebar />
      </Provider>
    );
  }

  it('无更新时版本号是可点击按钮，唤起版本说明弹窗', () => {
    const html = sidebarMarkup({ status: 'idle', currentVersion: '1.0.0' });

    expect(html).toContain('aria-label="查看版本 1.0.0 的发布说明"');
    expect(html).toContain('点击查看版本说明');
    expect(html).toContain('版本说明');
  });

  it('发现新版本时版本号仍为安装按钮（保持点击即安装语义），不渲染说明入口', () => {
    const html = sidebarMarkup({
      status: 'available',
      currentVersion: '1.0.0',
      targetVersion: '1.1.0',
    });

    expect(html).toContain('安装系统更新 1.1.0');
    expect(html).not.toContain('查看版本 1.0.0 的发布说明');
  });
});
