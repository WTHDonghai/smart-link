import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi, type MockInstance } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';
import { runDutyStepWithDialogRecovery } from '../../../src/crawler/duty/dutyDialogRecovery';
import { observeDutyPage } from '../../../src/crawler/duty/dutyPageObserver';
import { agentTraceLedger } from '../../../src/agent/agentTraceLedger';
import { logger } from '../../../src/services/logger';
import type { AgentLogPersistedAck } from '../../../src/types/agent';
import type { LogEventType } from '../../../src/types';
import type { TrackOptions } from '../../../src/services/logger';
import type { SystemLogEntry } from '../../../src/types';
import {
  startDutyDialogFixtureServer,
  type DutyDialogFixture,
} from './fixture/dutyDialogFixtureServer';

/**
 * P4 弹窗处置验收(设计 7.2/7.3/7.4/9.5):
 * 真实系统 Chrome + 真实观察/决策/关闭/验证链路,仅注入外部 I/O
 * (日志落库与提交确认回执,与 P3 诊断测试同一模式)。
 * 验收红线:风控类零页面动作、同一弹窗仅处置一次、验证失败不重试不伪造、
 * 动作意图先落库确认再执行。
 */

describe('P4 弹窗处置验收', () => {
  let fixture: DutyDialogFixture;
  let browser: Browser;
  let page: Page;
  let trackSpy: MockInstance<(event: LogEventType | string, options?: TrackOptions) => SystemLogEntry>;
  let ackSpy: MockInstance<
    (entryId: string, options?: { timeoutMs?: number }) => Promise<AgentLogPersistedAck>
  >;

  /** 仿真页面步骤:点击订单卡片(被弹窗遮罩拦截时真实超时失败),返回标记值验证结果透传。
   *  page.locator 不穿透 iframe,且不同 frame 的 Locator 不能用 or() 合并,故逐个 frame 定位:
   *  推广场景的订单列表与弹窗同在子 iframe 内(还原美团 #me-iframe-container 拓扑),其余场景在主 frame。 */
  const clickOrderStep = async (): Promise<string> => {
    for (const frame of page.frames()) {
      const orderCard = frame.locator('li[data-order="ORD-1001"]');
      if ((await orderCard.count()) > 0) {
        await orderCard.click({ timeout: 1200 });
        return 'ORDER_CARD_OPENED';
      }
    }
    throw new Error('未找到订单卡片 ORD-1001');
  };

  beforeAll(async () => {
    fixture = await startDutyDialogFixtureServer();
    // 与生产运行时一致使用系统 Chrome(channel),不依赖 playwright 下载的 headless-shell
    browser = await chromium.launch({ channel: 'chrome', headless: true });
    page = await browser.newPage();
  });

  afterAll(async () => {
    await browser.close();
    await fixture.close();
  });

  beforeEach(async () => {
    let entryId = 0;
    trackSpy = vi.spyOn(logger, 'track').mockImplementation(() => {
      entryId += 1;
      return { id: `log-${entryId}` } as SystemLogEntry;
    });
    ackSpy = vi
      .spyOn(agentTraceLedger, 'waitForLogCommitAck')
      .mockResolvedValue({ entryId: 'log-1', runId: 'r', sequence: 1, status: 'committed' });
  });

  afterEach(() => {
    trackSpy.mockRestore();
    ackSpy.mockRestore();
  });

  const emittedEventNames = (): string[] => trackSpy.mock.calls.map((call) => call[0]);

  it('用例1:广告弹窗 → 关闭 → 验证 → 仅重试步骤一次 → 流程继续(设计 7.2)', async () => {
    await page.goto(fixture.urlFor('ad'), { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(800); // 弹窗与遮罩出现

    const outcome = await runDutyStepWithDialogRecovery(page, clickOrderStep, {
      stepName: 'inspect-order-detail',
      orderId: 'ORD-1001',
    });

    expect(outcome.stepSucceeded).toBe(true);
    expect(outcome.finalStatus).toBe('SUCCEEDED');
    expect(outcome.action).toBe('close_dialog');
    expect(outcome.pageActionsPerformed).toBe(1);
    expect(outcome.closed).toBe(true);
    expect(outcome.verified).toBe(true);
    expect(outcome.stepRetryCount).toBe(1);
    expect(outcome.result).toBe('ORDER_CARD_OPENED'); // 步骤返回值经重试路径如实透传

    // 追踪链六段齐备:触发(run)→观察(snapshot)→决策→动作→验证→结果
    const events = emittedEventNames();
    expect(events).toContain('AGENT_RUN_STARTED');
    expect(events).toContain('AGENT_SNAPSHOT_COMPLETED');
    expect(events).toContain('AGENT_DECISION_COMPLETED');
    expect(events).toContain('AGENT_TOOL_STARTED');
    expect(events).toContain('AGENT_TOOL_COMPLETED');
    expect(events).toContain('AGENT_VALIDATION_COMPLETED');
    expect(events).toContain('AGENT_RUN_COMPLETED');
  });

  it('用例2:验证码弹窗 → 零页面动作 → MANUAL_REVIEW(越界红线,设计 7.1)', async () => {
    await page.goto(fixture.urlFor('captcha'), { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(800);

    const outcome = await runDutyStepWithDialogRecovery(page, clickOrderStep, {
      stepName: 'inspect-order-detail',
      orderId: 'ORD-1001',
    });

    expect(outcome.finalStatus).toBe('MANUAL_REVIEW');
    expect(outcome.action).toBe('notify_only');
    expect(outcome.pageActionsPerformed).toBe(0); // 硬红线:零页面动作
    expect(outcome.stepRetryCount).toBe(0);
    expect(outcome.failureReason).toContain('安全验证');
    // 不得产生任何工具动作意图事件
    expect(emittedEventNames()).not.toContain('AGENT_TOOL_STARTED');
    // 弹窗原样保留(未被触碰)
    expect((await observeDutyPage(page)).dialogs).toHaveLength(1);
  });

  it('用例3:关闭后再弹 → 不二次处置 → MANUAL_REVIEW(设计 7.4 不循环)', async () => {
    await page.goto(fixture.urlFor('ad-retry'), { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(800);

    const outcome = await runDutyStepWithDialogRecovery(page, clickOrderStep, {
      stepName: 'inspect-order-detail',
    });

    expect(outcome.finalStatus).toBe('MANUAL_REVIEW');
    expect(outcome.closed).toBe(true); // 首次关闭已执行
    expect(outcome.verified).toBe(false); // 稳定窗口内弹窗重现
    expect(outcome.stepRetryCount).toBe(0); // 验证失败不重试步骤
    expect(outcome.pageActionsPerformed).toBe(1); // 仅处置一次
    expect(outcome.failureReason).toContain('再次出现');
  });

  it('用例4:关不掉的弹窗 → verify 失败 → 不重试、不伪造成功(设计 7.5/Fail-Fast)', async () => {
    await page.goto(fixture.urlFor('persistent'), { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(800);

    const outcome = await runDutyStepWithDialogRecovery(page, clickOrderStep, {
      stepName: 'inspect-order-detail',
    });

    expect(outcome.finalStatus).toBe('MANUAL_REVIEW');
    expect(outcome.closed).toBe(true); // 点击执行了
    expect(outcome.verified).toBe(false); // 弹窗仍在
    expect(outcome.stepRetryCount).toBe(0);
    expect(outcome.failureReason).toContain('仍存在');
    // 弹窗未被移除的事实可从 outcome.observation 复核
    expect(outcome.observation?.dialogs.length ?? 0).toBeGreaterThanOrEqual(1);
  });

  it('用例5:步骤失败但弹窗已消失(人工接管现场)→ 取消处置、零动作(设计 7.2 页面所有权)', async () => {
    await page.goto(fixture.urlFor('ad'), { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(800);

    // 模拟人工在步骤失败瞬间处置了弹窗:步骤自身失败且弹窗已不在现场
    const stepWithTakeover = async (): Promise<void> => {
      await page.evaluate(() => {
        document.getElementById('dialog')?.remove();
        document.getElementById('overlay')?.remove();
      });
      throw new Error('定位订单卡片超时');
    };

    const outcome = await runDutyStepWithDialogRecovery(page, stepWithTakeover, {
      stepName: 'inspect-order-detail',
    });

    expect(outcome.finalStatus).toBe('CANCELLED');
    expect(outcome.action).toBe('observe_only');
    expect(outcome.pageActionsPerformed).toBe(0);
    expect(outcome.failureReason).toContain('现场已变化');
    expect(outcome.failureReason).toContain('人工接管');
    expect(emittedEventNames()).not.toContain('AGENT_TOOL_STARTED');
  });

  it('用例6:动作意图确认失败 → close_dialog 不执行(设计 9.5 提交确认闸门)', async () => {
    await page.goto(fixture.urlFor('ad'), { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(800);
    ackSpy.mockRejectedValueOnce(new Error('等待 Agent 日志提交确认超时'));

    const outcome = await runDutyStepWithDialogRecovery(page, clickOrderStep, {
      stepName: 'inspect-order-detail',
    });

    expect(outcome.finalStatus).toBe('MANUAL_REVIEW');
    expect(outcome.pageActionsPerformed).toBe(0); // 先落库确认、后动作
    expect(outcome.closed).toBe(false);
    expect(outcome.failureReason).toContain('持久化确认失败');
    // 弹窗原样保留:证明动作确实未执行
    expect((await observeDutyPage(page)).dialogs).toHaveLength(1);
    expect(emittedEventNames()).toContain('AGENT_TOOL_STARTED'); // 意图已发出
    expect(emittedEventNames()).not.toContain('AGENT_TOOL_COMPLETED'); // 动作未执行
  });

  it('用例7:子 iframe 内的纯图片推广弹窗 → 点击关闭图标 → 验证 → 重试步骤成功(美团推广广告弹窗)', async () => {
    await page.goto(fixture.urlFor('promo'), { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(800);

    const outcome = await runDutyStepWithDialogRecovery(page, clickOrderStep, {
      stepName: 'inspect-order-detail',
      orderId: 'ORD-1001',
    });

    expect(outcome.stepSucceeded).toBe(true);
    expect(outcome.finalStatus).toBe('SUCCEEDED');
    expect(outcome.action).toBe('close_dialog');
    expect(outcome.pageActionsPerformed).toBe(1);
    expect(outcome.closed).toBe(true);
    expect(outcome.verified).toBe(true);
    expect(outcome.stepRetryCount).toBe(1);
    expect(outcome.result).toBe('ORDER_CARD_OPENED');

    // 弹窗确实已从子 iframe 消失
    expect((await observeDutyPage(page)).dialogs).toHaveLength(0);
    const events = emittedEventNames();
    expect(events).toContain('AGENT_TOOL_COMPLETED');
    expect(events).toContain('AGENT_VALIDATION_COMPLETED');
  });

  it('用例8:关不掉的推广弹窗 → 关闭图标只点击一次 → 不重试、不伪造成功', async () => {
    await page.goto(fixture.urlFor('promo-persistent'), { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(800);

    // 在子 iframe 内给关闭图标挂真实累加计数:弹窗关不掉时,重复点击必须能被计数发现
    const childFrame = page.frames().find((frame) => frame !== page.mainFrame());
    await childFrame?.evaluate(() => {
      (window as unknown as { __closeClicks: number }).__closeClicks = 0;
      document.querySelector('.mtd-react-modal-close')?.addEventListener('click', () => {
        (window as unknown as { __closeClicks: number }).__closeClicks += 1;
      });
    });

    const outcome = await runDutyStepWithDialogRecovery(page, clickOrderStep, {
      stepName: 'inspect-order-detail',
    });
    const closeClicks = (await childFrame?.evaluate(() => (window as unknown as { __closeClicks?: number }).__closeClicks ?? 0)) ?? 0;

    expect(outcome.finalStatus).toBe('MANUAL_REVIEW');
    expect(outcome.closed).toBe(true); // 点击执行了
    expect(outcome.verified).toBe(false); // 弹窗仍在
    expect(outcome.stepRetryCount).toBe(0);
    expect(outcome.pageActionsPerformed).toBe(1);
    expect(closeClicks).toBe(1); // 同一弹窗仅处置一次:关闭图标只被点击 1 次(真实 DOM 事件计数)
    expect(outcome.failureReason).toContain('仍存在');
  });

  it('用例9:风控优先:推广弹窗与验证码弹窗同屏 → 零页面动作', async () => {
    await page.goto(fixture.urlFor('promo'), { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(800);
    // 在同一子 iframe 内追加一个验证码弹窗(风控优先级必须高于结构白名单)
    const childFrame = page.frames().find((frame) => frame !== page.mainFrame());
    await childFrame?.evaluate(() => {
      const risk = document.createElement('div');
      risk.setAttribute('role', 'dialog');
      risk.id = 'risk-dialog';
      risk.style.cssText = 'position:fixed; inset:auto 0 0 0; height:80px; background:#fff; z-index:2000;';
      risk.innerHTML = '<h3>安全验证</h3><p>请拖动滑块完成验证</p><button type="button">提交验证</button>';
      document.body.appendChild(risk);
    });

    const outcome = await runDutyStepWithDialogRecovery(page, clickOrderStep, {
      stepName: 'inspect-order-detail',
    });

    expect(outcome.finalStatus).toBe('MANUAL_REVIEW');
    expect(outcome.action).toBe('notify_only');
    expect(outcome.pageActionsPerformed).toBe(0); // 硬红线:零页面动作,推广弹窗的关闭图标也不得被点击
    expect(emittedEventNames()).not.toContain('AGENT_TOOL_STARTED');
    // 两个弹窗都原样保留
    expect((await observeDutyPage(page)).dialogs).toHaveLength(2);
  });
});
