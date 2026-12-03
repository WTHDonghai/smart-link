import React from 'react';
import { Settings2 } from 'lucide-react';
import { Modal } from '../common/Modal';
import type { AppUpdateSettings } from '../../types/update';
import type { AgentSettingKey, AgentSettingsSnapshot, AgentUserSettings } from '@/src/types/agent';
import { describeErrorMessage } from '@/src/utils/errorCauses';

interface UpdateSettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  onToast: (toast: { title: string; description?: string; type: 'success' | 'error' }) => void;
}

const Switch: React.FC<{ checked: boolean; disabled: boolean; onChange: (next: boolean) => void }> = ({
  checked,
  disabled,
  onChange,
}) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    disabled={disabled}
    onClick={() => onChange(!checked)}
    className={`relative w-10 h-6 rounded-full transition-colors shrink-0 cursor-pointer disabled:opacity-50 ${
      checked ? 'bg-[#004ac6]' : 'bg-[#c3c6d7]'
    }`}
  >
    <span
      className={`absolute top-0.5 w-5 h-5 rounded-full bg-white shadow transition-all ${
        checked ? 'left-[18px]' : 'left-0.5'
      }`}
    />
  </button>
);

/**
 * 设置弹窗：AI 能力 / 异常通知 / 自动更新 三个开关，经主进程持久化，即时生效。
 * 用户设置 > .env 出厂默认，关掉的开关不会被打包固化的 true 盖回来。
 */
export const UpdateSettingsModal: React.FC<UpdateSettingsModalProps> = ({ isOpen, onClose, onToast }) => {
  const [settings, setSettings] = React.useState<AppUpdateSettings | null>(null);
  const [agent, setAgent] = React.useState<AgentSettingsSnapshot | null>(null);
  const [saving, setSaving] = React.useState(false);

  React.useEffect(() => {
    if (!isOpen) {
      return;
    }
    let isActive = true;
    const updateApi = window.host?.update;
    if (updateApi) {
      void updateApi.getSettings().then((loaded) => {
        if (isActive) {
          setSettings(loaded);
        }
      });
    }
    const agentApi = window.host?.agent;
    if (agentApi) {
      void agentApi.getSettings().then((loaded) => {
        if (isActive) {
          setAgent(loaded);
        }
      });
    }
    return () => {
      isActive = false;
    };
  }, [isOpen]);

  const handleToggle = async (enabled: boolean) => {
    const updateApi = window.host?.update;
    if (!updateApi || saving) {
      return;
    }
    setSaving(true);
    try {
      const result = await updateApi.setAutoInstallEnabled(enabled);
      if (result.success) {
        setSettings({ autoInstallEnabled: enabled });
        onToast({
          title: enabled ? '已开启自动更新' : '已关闭自动更新',
          type: 'success',
        });
      } else {
        onToast({
          title: '保存设置失败',
          description: result.error,
          type: 'error',
        });
      }
    } catch (error) {
      onToast({ title: '保存设置失败', description: describeErrorMessage(error), type: 'error' });
    } finally {
      setSaving(false);
    }
  };

  const applyAgentPatch = async (patch: Partial<AgentUserSettings>, title: string) => {
    const agentApi = window.host?.agent;
    if (!agentApi || saving) {
      return;
    }
    setSaving(true);
    try {
      const result = await agentApi.updateSettings(patch);
      if (result.success) {
        setAgent((prev) =>
          prev
            ? {
                ...prev,
                settings: { ...prev.settings, ...patch },
                effective: {
                  ...prev.effective,
                  ...Object.fromEntries(
                    Object.entries(patch).map(([key, value]) => [
                      key,
                      value === undefined ? prev.defaults[key as AgentSettingKey] : value,
                    ])
                  ),
                },
              }
            : prev
        );
        onToast({ title, type: 'success' });
      } else {
        onToast({ title: '保存设置失败', description: result.error, type: 'error' });
      }
    } catch (error) {
      // IPC 拒绝（主进程 handler 抛错 / 桥接缺失）也要让用户看到，开关保持原状态
      onToast({ title: '保存设置失败', description: describeErrorMessage(error), type: 'error' });
    } finally {
      setSaving(false);
    }
  };

  if (!settings) {
    return null;
  }

  const aiEnabled = Boolean(agent?.effective.productMappingEnabled || agent?.effective.exceptionRecoveryEnabled);

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      maxWidth="sm"
      icon={<Settings2 className="w-4 h-4" />}
      title="设置"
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
      <div className="space-y-4">
        <label className="flex items-center justify-between gap-4 cursor-pointer select-none">
          <span className="text-sm text-[#0b1c30]">AI 能力</span>
          <Switch
            checked={aiEnabled}
            disabled={saving || !agent}
            onChange={(next) =>
              void applyAgentPatch(
                { productMappingEnabled: next, exceptionRecoveryEnabled: next },
                next ? '已开启 AI 能力' : '已关闭 AI 能力'
              )
            }
          />
        </label>

        <div className="space-y-1">
          <label className="flex items-center justify-between gap-4 cursor-pointer select-none">
            <span className="text-sm text-[#0b1c30]">异常通知</span>
            <Switch
              checked={Boolean(agent?.effective.notifyEnabled)}
              disabled={saving || !agent}
              onChange={(next) => void applyAgentPatch({ notifyEnabled: next }, next ? '已开启异常通知' : '已关闭异常通知')}
            />
          </label>
          {/* 通知配置非法时显式说明：开关的「关」来自配置错误，不是用户关的 */}
          {agent?.notifyError && (
            <p role="alert" className="text-xs text-amber-800">
              通知配置有误，异常通知当前不可用：{agent.notifyError}
            </p>
          )}
        </div>

        <label className="flex items-center justify-between gap-4 cursor-pointer select-none">
          <span className="text-sm text-[#0b1c30]">自动更新</span>
          <Switch checked={settings.autoInstallEnabled} disabled={saving} onChange={(next) => void handleToggle(next)} />
        </label>
      </div>
    </Modal>
  );
};
