import React from 'react';
import { RefreshCw, ScrollText } from 'lucide-react';
import dayjs from 'dayjs';
import { Modal } from '../common/Modal';
import { EmptyState } from '../common/EmptyState';
import { describeErrorMessage } from '@/src/utils/errorCauses';
import { fetchAppReleaseNotes } from '@/src/services/appReleaseNotesApi';
import type { AppReleaseNotesEntry } from '@/src/types/update';

export interface ReleaseNotesBodyProps {
  /** null = 平台说明加载失败；[] = 平台未登记任何版本 */
  entries: AppReleaseNotesEntry[] | null;
  /** 拉取平台说明失败的原因（entries 为 null 时展示） */
  errorDetail?: string;
  /** 当前运行版本；与条目一致时高亮「当前版本」徽标 */
  currentVersion?: string;
}

/** 版本发布日期的展示口径：无有效时间则不展示日期行 */
export function formatReleaseDate(createdAt: string): string {
  if (!createdAt.trim()) return '';
  const parsed = dayjs(createdAt);
  return parsed.isValid() ? parsed.format('YYYY-MM-DD') : '';
}

/**
 * 从平台版本列表中筛出当前版本的条目（独立成纯函数以便单测）。
 * 弹窗只展示当前版本的发布说明；平台未登记该版本时结果为空数组，渲染空态。
 */
export function selectCurrentVersionEntries(
  loaded: AppReleaseNotesEntry[],
  currentVersion: string,
): AppReleaseNotesEntry[] {
  return loaded.filter((entry) => entry.version === currentVersion);
}

export const ReleaseNotesBody: React.FC<ReleaseNotesBodyProps> = ({
  entries,
  errorDetail,
  currentVersion = '',
}) => {
  if (entries === null) {
    // errorDetail 为空 = 请求在途（加载态）；非空 = 拉取失败（错误态 + 重载入口由弹窗壳提供）
    if (!errorDetail) {
      return (
        <EmptyState
          icon={<ScrollText className="w-6 h-6" />}
          title="正在获取版本说明…"
          description="正在从平台读取版本发布说明"
        />
      );
    }
    return (
      <EmptyState
        icon={<ScrollText className="w-6 h-6" />}
        title="平台版本说明不可用"
        description={`拉取平台版本说明失败：${errorDetail}。请检查网络后点击「重新加载」。`}
      />
    );
  }

  if (entries.length === 0) {
    return (
      <EmptyState
        icon={<ScrollText className="w-6 h-6" />}
        title="平台未登记当前版本说明"
        description={
          currentVersion
            ? `平台还没有登记版本 v${currentVersion} 的发布说明，此弹窗展示的版本说明来自平台版本列表。`
            : '平台还没有登记过任何版本，此弹窗展示的版本说明来自平台版本列表。'
        }
      />
    );
  }

  return (
    <div className="space-y-3">
      {entries.map((entry) => {
        const releaseDate = formatReleaseDate(entry.createdAt);
        const notes = entry.releaseNotes.trim();
        return (
          <div
            key={entry.version}
            className="rounded-xl border border-[#e2e8f0] bg-white overflow-hidden"
          >
            <div className="flex items-center justify-between gap-2 px-3.5 py-2 bg-[#f8faff] border-b border-[#eff4ff]">
              <div className="flex items-center gap-2 min-w-0">
                <span className="font-mono text-xs font-bold text-[#0b1c30]">
                  v{entry.version}
                </span>
                {currentVersion && entry.version === currentVersion && (
                  <span className="px-1.5 py-0.5 rounded-full bg-[#eff4ff] text-[#004ac6] text-[10px] font-semibold border border-[#dce9ff] shrink-0">
                    当前版本
                  </span>
                )}
              </div>
              {releaseDate && (
                <span className="text-[11px] text-[#737686] shrink-0">{releaseDate}</span>
              )}
            </div>
            <div className="px-3.5 py-2.5">
              {notes ? (
                <p className="text-xs text-[#434655] leading-5 whitespace-pre-wrap select-text break-words">
                  {notes}
                </p>
              ) : (
                <p className="text-xs text-[#94a3b8] italic">本版本未填写发布说明</p>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
};

export interface ReleaseNotesModalProps {
  isOpen: boolean;
  onClose: () => void;
  currentVersion: string;
}

/**
 * 版本说明弹窗：点击侧边栏版本号唤起，展示平台登记的**当前版本**发布说明。
 * 数据来自「查询应用版本列表」接口（发布说明的唯一来源：更新检查接口不下发 releaseNotes），
 * 拉取后按 currentVersion 过滤，仅保留当前版本条目；
 * 拉取失败时显式降级为错误空态并提供「重新加载」，绝不静默伪装成「平台无说明」。
 */
export const ReleaseNotesModal: React.FC<ReleaseNotesModalProps> = ({
  isOpen,
  onClose,
  currentVersion,
}) => {
  const [entries, setEntries] = React.useState<AppReleaseNotesEntry[] | null>(null);
  const [errorDetail, setErrorDetail] = React.useState('');
  const [reloadToken, setReloadToken] = React.useState(0);

  React.useEffect(() => {
    if (!isOpen) {
      return;
    }
    let isActive = true;
    setEntries(null);
    setErrorDetail('');
    fetchAppReleaseNotes()
      .then((loaded) => {
        if (isActive) {
          // 只展示当前版本的说明：版本列表是 releaseNotes 的唯一来源，过滤掉历史版本
          setEntries(selectCurrentVersionEntries(loaded, currentVersion));
        }
      })
      .catch((error: unknown) => {
        if (isActive) {
          setErrorDetail(describeErrorMessage(error));
        }
      });
    return () => {
      isActive = false;
    };
  }, [isOpen, reloadToken, currentVersion]);

  const handleReload = React.useCallback(() => {
    setReloadToken((prev) => prev + 1);
  }, []);

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      maxWidth="sm"
      icon={<ScrollText className="w-4 h-4" />}
      title="版本说明"
      subtitle={`当前版本 v${currentVersion}`}
      footer={
        <button
          type="button"
          onClick={onClose}
          className="px-4 py-2 text-xs font-semibold text-[#434655] hover:bg-[#eff4ff] rounded-lg transition-colors cursor-pointer"
        >
          关闭
        </button>
      }
    >
      <ReleaseNotesBody
        entries={entries}
        errorDetail={errorDetail}
        currentVersion={currentVersion}
      />
      {entries === null && errorDetail && (
        <div className="mt-3 flex justify-center">
          <button
            type="button"
            onClick={handleReload}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-[#004ac6] bg-[#edf4ff] hover:bg-[#dce9ff] rounded-lg transition-colors cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>重新加载</span>
          </button>
        </div>
      )}
    </Modal>
  );
};
