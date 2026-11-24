import { describe, it, expect } from 'vitest';
import {
  readAgentNotificationConfig,
  REMOVED_WEBHOOK_ENV_KEYS,
  DEFAULT_AGENT_NOTIFY_TIMEOUT_MS,
} from '../../src/config/agentNotificationConfig';
import { PROCESS_ENV_KEYS } from '../../src/types/env';

/**
 * Agent 通知配置（唯一通道 apollo-push）。
 * 必填两项：模板 ID（雪花 ID 字符串）/ 来源（system/customer）；
 * 接收人可选：不配置时发送回落模板配置的接收人（2026-11-24 服务端改版）；
 * 遗留 webhook 环境变量在配置时显式报错（通道已移除，告警不可静默失效）。
 */

const SNOWFLAKE_TEMPLATE_ID = '1648173576341270529';

function buildEnabledEnv(overrides?: Record<string, string>): Record<string, string | undefined> {
  return {
    [PROCESS_ENV_KEYS.agentNotifyEnabled]: 'true',
    [PROCESS_ENV_KEYS.agentNotifyTemplateId]: SNOWFLAKE_TEMPLATE_ID,
    [PROCESS_ENV_KEYS.agentNotifyTemplateSource]: 'system',
    [PROCESS_ENV_KEYS.agentNotifyReceivers]: 'ding-user-001, ding-user-002',
    ...overrides,
  };
}

describe('readAgentNotificationConfig 开关与默认值', () => {
  it('未配置时返回关闭态配置，不强制任何项', () => {
    const config = readAgentNotificationConfig({});
    expect(config.enabled).toBe(false);
    expect(config.messageTemplateId).toBe('');
    expect(config.receivers).toEqual([]);
    expect(config.timeoutMs).toBe(DEFAULT_AGENT_NOTIFY_TIMEOUT_MS);
  });

  it('开关支持 1/true/yes/on，空串与 false 视为关闭', () => {
    expect(readAgentNotificationConfig(buildEnabledEnv({ [PROCESS_ENV_KEYS.agentNotifyEnabled]: '1' })).enabled).toBe(true);
    expect(readAgentNotificationConfig(buildEnabledEnv({ [PROCESS_ENV_KEYS.agentNotifyEnabled]: 'ON' })).enabled).toBe(true);
    expect(readAgentNotificationConfig(buildEnabledEnv({ [PROCESS_ENV_KEYS.agentNotifyEnabled]: 'false' })).enabled).toBe(false);
  });

  it('完整配置被精确解析（模板、来源、接收人去重）', () => {
    const config = readAgentNotificationConfig(buildEnabledEnv());
    expect(config.enabled).toBe(true);
    expect(config.messageTemplateId).toBe(SNOWFLAKE_TEMPLATE_ID);
    expect(config.messageTemplateSource).toBe('system');
    expect(config.receivers).toEqual(['ding-user-001', 'ding-user-002']);
  });

  it('雪花 ID 模板 ID 全链路按字符串保存，不经 Number 失真', () => {
    const config = readAgentNotificationConfig(buildEnabledEnv({ [PROCESS_ENV_KEYS.agentNotifyTemplateId]: SNOWFLAKE_TEMPLATE_ID }));
    // Number(SNOWFLAKE_TEMPLATE_ID) === 1648173576341270500 —— 末三位失真；字符串原样保留
    expect(config.messageTemplateId).toBe(SNOWFLAKE_TEMPLATE_ID);
    expect(config.messageTemplateId).not.toBe(String(Number(SNOWFLAKE_TEMPLATE_ID)));
  });

  it('接收人自动去重并过滤空白项', () => {
    const config = readAgentNotificationConfig(
      buildEnabledEnv({ [PROCESS_ENV_KEYS.agentNotifyReceivers]: 'a, b ,a,,  c' })
    );
    expect(config.receivers).toEqual(['a', 'b', 'c']);
  });
});

describe('readAgentNotificationConfig Fail-Fast 校验', () => {
  it('开启但缺少模板 ID / 来源时逐项列明缺失键', () => {
    expect(() => readAgentNotificationConfig({ [PROCESS_ENV_KEYS.agentNotifyEnabled]: 'true' })).toThrow(
      'Agent 通知已开启但配置缺失: SMARTLINK_AGENT_NOTIFY_TEMPLATE_ID, SMARTLINK_AGENT_NOTIFY_TEMPLATE_SOURCE。请在环境配置文件中补齐后重启应用。'
    );
  });

  it('接收人未配置时放行（可选，发送走模板兜底接收人）', () => {
    const config = readAgentNotificationConfig({
      [PROCESS_ENV_KEYS.agentNotifyEnabled]: 'true',
      [PROCESS_ENV_KEYS.agentNotifyTemplateId]: SNOWFLAKE_TEMPLATE_ID,
      [PROCESS_ENV_KEYS.agentNotifyTemplateSource]: 'customer',
    });
    expect(config.enabled).toBe(true);
    expect(config.receivers).toEqual([]);
  });

  it('模板 ID 必须为纯十进制正整数 ID（拒绝字母、负数、小数、科学计数、十六进制、前导零）', () => {
    const invalidValues = ['abc', '-1', '1.5', '1e3', '0x10', '0123', '0', '12 34'];
    for (const value of invalidValues) {
      expect(() =>
        readAgentNotificationConfig(buildEnabledEnv({ [PROCESS_ENV_KEYS.agentNotifyTemplateId]: value }))
      ).toThrow('SMARTLINK_AGENT_NOTIFY_TEMPLATE_ID 必须为正整数 ID');
    }
  });

  it('模板来源必须为 system / customer', () => {
    expect(() => readAgentNotificationConfig(buildEnabledEnv({ [PROCESS_ENV_KEYS.agentNotifyTemplateSource]: 'tenant' }))).toThrow(
      'SMARTLINK_AGENT_NOTIFY_TEMPLATE_SOURCE 必须为 system / customer 之一'
    );
  });

  it('超时配置仅接受十进制正整数（拒绝 0x10 / 1e3 等写法）', () => {
    expect(() => readAgentNotificationConfig(buildEnabledEnv({ [PROCESS_ENV_KEYS.agentNotifyTimeoutMs]: '0x10' }))).toThrow(
      'SMARTLINK_AGENT_NOTIFY_TIMEOUT_MS 必须为正整数'
    );
    expect(() => readAgentNotificationConfig(buildEnabledEnv({ [PROCESS_ENV_KEYS.agentNotifyTimeoutMs]: '1e3' }))).toThrow(
      'SMARTLINK_AGENT_NOTIFY_TIMEOUT_MS 必须为正整数'
    );
  });

  it('关闭状态下已提供的取值仍立即校验（配置错误不得静默沉睡）', () => {
    expect(() =>
      readAgentNotificationConfig(
        buildEnabledEnv({
          [PROCESS_ENV_KEYS.agentNotifyEnabled]: 'false',
          [PROCESS_ENV_KEYS.agentNotifyTemplateSource]: 'invalid',
        })
      )
    ).toThrow('SMARTLINK_AGENT_NOTIFY_TEMPLATE_SOURCE 必须为 system / customer 之一');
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
      expect(message).toContain('SMARTLINK_AGENT_NOTIFY_TEMPLATE_ID');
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
