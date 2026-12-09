import { describe, it, expect } from 'vitest';
import {
  readAgentNotificationConfig,
  REMOVED_WEBHOOK_ENV_KEYS,
  REMOVED_TEMPLATE_ENV_KEYS,
  DEFAULT_AGENT_NOTIFY_TIMEOUT_MS,
} from '../../src/config/agentNotificationConfig';
import { PROCESS_ENV_KEYS } from '../../src/types/env';

/**
 * Agent 通知配置（唯一通道 apollo-push）。
 * 2026-12-08 起模板不再配置（改为发送前从推送服务接口获取）：配置里只剩开关、超时与可选接收人；
 * 遗留的 webhook / 模板环境变量在仍配置时显式报错——静默忽略会让值守告警无声失效，
 * 或让人误以为写死的模板仍在生效。
 */

function buildEnabledEnv(overrides?: Record<string, string>): Record<string, string | undefined> {
  return {
    [PROCESS_ENV_KEYS.agentNotifyEnabled]: 'true',
    ...overrides,
  };
}

describe('readAgentNotificationConfig 开关与默认值', () => {
  it('未配置时返回关闭态配置，不强制任何项', () => {
    const config = readAgentNotificationConfig({});
    expect(config.enabled).toBe(false);
    expect(config.receivers).toEqual([]);
    expect(config.timeoutMs).toBe(DEFAULT_AGENT_NOTIFY_TIMEOUT_MS);
  });

  it('开关支持 1/true/yes/on，空串与 false 视为关闭', () => {
    expect(readAgentNotificationConfig(buildEnabledEnv({ [PROCESS_ENV_KEYS.agentNotifyEnabled]: '1' })).enabled).toBe(true);
    expect(readAgentNotificationConfig(buildEnabledEnv({ [PROCESS_ENV_KEYS.agentNotifyEnabled]: 'ON' })).enabled).toBe(true);
    expect(readAgentNotificationConfig(buildEnabledEnv({ [PROCESS_ENV_KEYS.agentNotifyEnabled]: 'false' })).enabled).toBe(false);
  });

  it('只配开关即可开启：模板不是配置项，不再要求模板 ID / 来源', () => {
    const config = readAgentNotificationConfig(buildEnabledEnv());
    expect(config).toEqual({ enabled: true, timeoutMs: DEFAULT_AGENT_NOTIFY_TIMEOUT_MS, receivers: [] });
    expect('messageTemplateId' in config).toBe(false);
    expect('messageTemplateSource' in config).toBe(false);
  });

  it('接收人自动去重并过滤空白项', () => {
    const config = readAgentNotificationConfig(
      buildEnabledEnv({ [PROCESS_ENV_KEYS.agentNotifyReceivers]: 'a, b ,a,,  c' })
    );
    expect(config.receivers).toEqual(['a', 'b', 'c']);
  });

  it('超时可配置为十进制正整数', () => {
    const config = readAgentNotificationConfig(
      buildEnabledEnv({ [PROCESS_ENV_KEYS.agentNotifyTimeoutMs]: '3000' })
    );
    expect(config.timeoutMs).toBe(3000);
  });
});

describe('readAgentNotificationConfig Fail-Fast 校验', () => {
  it('超时配置仅接受十进制正整数（拒绝 0x10 / 1e3 等写法）', () => {
    expect(() => readAgentNotificationConfig(buildEnabledEnv({ [PROCESS_ENV_KEYS.agentNotifyTimeoutMs]: '0x10' }))).toThrow(
      'SMARTLINK_AGENT_NOTIFY_TIMEOUT_MS 必须为正整数'
    );
    expect(() => readAgentNotificationConfig(buildEnabledEnv({ [PROCESS_ENV_KEYS.agentNotifyTimeoutMs]: '1e3' }))).toThrow(
      'SMARTLINK_AGENT_NOTIFY_TIMEOUT_MS 必须为正整数'
    );
  });
});

describe('遗留模板配置显式拒绝（模板已改为接口获取）', () => {
  it('仍配置模板 ID 或来源时报错，指明模板不再由环境变量决定', () => {
    expect(() =>
      readAgentNotificationConfig(buildEnabledEnv({ [PROCESS_ENV_KEYS.agentNotifyTemplateId]: '1648173576341270529' }))
    ).toThrow(`通知模板已改为从推送服务接口自动获取（2026-12-08），以下环境变量不再生效且必须删除: SMARTLINK_AGENT_NOTIFY_TEMPLATE_ID。`);
    expect(() =>
      readAgentNotificationConfig(buildEnabledEnv({ [PROCESS_ENV_KEYS.agentNotifyTemplateSource]: 'customer' }))
    ).toThrow(`通知模板已改为从推送服务接口自动获取（2026-12-08），以下环境变量不再生效且必须删除: SMARTLINK_AGENT_NOTIFY_TEMPLATE_SOURCE。`);
    // 报错文案要指明模板该在哪里维护、正文写成什么，否则用户不知道该把配置挪到哪
    expect(() =>
      readAgentNotificationConfig(buildEnabledEnv({ [PROCESS_ENV_KEYS.agentNotifyTemplateId]: '1' }))
    ).toThrow('正文 {content}（不带 $），状态激活');
  });

  it('两项同时残留时一并列出', () => {
    expect(() =>
      readAgentNotificationConfig(
        buildEnabledEnv({
          [PROCESS_ENV_KEYS.agentNotifyTemplateId]: '1648173576341270529',
          [PROCESS_ENV_KEYS.agentNotifyTemplateSource]: 'customer',
        })
      )
    ).toThrow('必须删除: SMARTLINK_AGENT_NOTIFY_TEMPLATE_ID, SMARTLINK_AGENT_NOTIFY_TEMPLATE_SOURCE。');
  });

  it('通知关闭时残留的模板配置同样报错（错误配置不得静默沉睡）', () => {
    expect(() =>
      readAgentNotificationConfig({
        [PROCESS_ENV_KEYS.agentNotifyEnabled]: 'false',
        [PROCESS_ENV_KEYS.agentNotifyTemplateId]: '1648173576341270529',
      })
    ).toThrow('通知模板已改为从推送服务接口自动获取');
  });

  it('模板环境变量为空白时不报错', () => {
    expect(() =>
      readAgentNotificationConfig(
        buildEnabledEnv({
          [PROCESS_ENV_KEYS.agentNotifyTemplateId]: '   ',
          [PROCESS_ENV_KEYS.agentNotifyTemplateSource]: '',
        })
      )
    ).not.toThrow();
  });
});

describe('遗留 webhook 配置显式拒绝（通道已移除）', () => {
  it('任一遗留 webhook 环境变量有值时启动即报错，指明删除与迁移路径', () => {
    for (const key of REMOVED_WEBHOOK_ENV_KEYS) {
      let message = '';
      try {
        readAgentNotificationConfig(buildEnabledEnv({ [key]: 'legacy-value' }));
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toContain('群机器人 webhook 通道已移除');
      expect(message).toContain(key);
      expect(message).toContain('SMARTLINK_AGENT_NOTIFY_ENABLED');
    }
  });

  it('三个遗留变量全部为空时不报错', () => {
    expect(() =>
      readAgentNotificationConfig(
        buildEnabledEnv({
          SMARTLINK_AGENT_NOTIFY_WEBHOOK_TYPE: '',
          SMARTLINK_AGENT_NOTIFY_WEBHOOK_URL: '   ',
          SMARTLINK_AGENT_NOTIFY_DINGTALK_SECRET: '',
        })
      )
    ).not.toThrow();
  });

  it('通知关闭时遗留 webhook 配置同样报错（错误配置不得静默沉睡）', () => {
    expect(() =>
      readAgentNotificationConfig({
        [PROCESS_ENV_KEYS.agentNotifyEnabled]: 'false',
        SMARTLINK_AGENT_NOTIFY_WEBHOOK_URL: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=x',
      })
    ).toThrow('群机器人 webhook 通道已移除');
  });
});

describe('被移除的环境变量键清单', () => {
  it('模板两项与 processEnvKeys 中的键名保持一致，后续删键时测试会先报', () => {
    expect(REMOVED_TEMPLATE_ENV_KEYS).toEqual([
      'SMARTLINK_AGENT_NOTIFY_TEMPLATE_ID',
      'SMARTLINK_AGENT_NOTIFY_TEMPLATE_SOURCE',
    ]);
  });
});
