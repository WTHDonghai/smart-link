import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Page, Frame } from 'playwright';
import { logger } from '@/src/services/logger';
import { dismissMeituanNoticeModals, clickWithModalBypass, confirmMeituanRightsModal } from '@/src/crawler/duty/channels/meituan/meituanModalGuard';
import { checkMeituanPageRisk, assertNoMeituanPageRisk } from '@/src/crawler/duty/channels/meituan/meituanRiskGuard';
import { DutyExecutionError, MeituanDutyErrorCode } from '@/src/crawler/duty/channels/meituan/meituanDutyContracts';

describe('meituanGuards (Single Responsibility Principle Extraction)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  describe('assertNoMeituanPageRisk', () => {
    it('should pass cleanly when no risk is detected', async () => {
      const mockPage = {
        url: () => 'https://eb.meituan.com/order/list',
        frames: () => [],
        evaluate: vi.fn().mockResolvedValue(false),
      } as unknown as Page;

      await expect(assertNoMeituanPageRisk(mockPage)).resolves.toBeUndefined();
    });

    it('should throw DutyExecutionError with RISK_VERIFICATION_REQUIRED when risk is detected', async () => {
      const mockPage = {
        url: () => 'https://verify.meituan.com/v2/captcha',
        frames: () => [],
      } as unknown as Page;

      await expect(assertNoMeituanPageRisk(mockPage)).rejects.toThrowError(DutyExecutionError);
      try {
        await assertNoMeituanPageRisk(mockPage);
      } catch (err: unknown) {
        expect((err as DutyExecutionError).errorCode).toBe(MeituanDutyErrorCode.RISK_VERIFICATION_REQUIRED);
        expect((err as DutyExecutionError).retryable).toBe(false);
      }
    });
  });
  describe('checkMeituanPageRisk', () => {
    it('should return false if page is null or undefined', async () => {
      expect(await checkMeituanPageRisk(null as unknown as Page)).toBe(false);
      expect(await checkMeituanPageRisk(undefined as unknown as Page)).toBe(false);
    });

    it('should detect risk when page URL contains risk keyword', async () => {
      const mockPage = {
        url: () => 'https://verify.meituan.com/v2/captcha',
        frames: () => [],
      } as unknown as Page;

      expect(await checkMeituanPageRisk(mockPage)).toBe(true);
    });

    it('should detect risk when subframe URL contains risk keyword', async () => {
      const mockFrame = {
        url: () => 'https://rules-center.meituan.com/secsdk-verify',
        evaluate: vi.fn().mockResolvedValue(false),
      } as unknown as Frame;

      const mockPage = {
        url: () => 'https://eb.meituan.com/order/list',
        frames: () => [mockFrame],
        evaluate: vi.fn().mockResolvedValue(false),
      } as unknown as Page;

      expect(await checkMeituanPageRisk(mockPage)).toBe(true);
    });

    it('should detect risk when DOM elements contain yoda or captcha verification selectors', async () => {
      const mockPage = {
        url: () => 'https://eb.meituan.com/order/list',
        frames: () => [],
        evaluate: vi.fn().mockResolvedValue(true),
      } as unknown as Page;

      expect(await checkMeituanPageRisk(mockPage)).toBe(true);
    });

    // 与 Playwright 一致把第二参透传给页面回调，保证真实嗔探回调执行
    const executeRealProbe = vi.fn(async (probe: (arg?: unknown) => unknown, arg?: unknown) => probe(arg));

    it('顾客备注中的「无人机表演」不触发页面风控（客户环境回归）', async () => {
      vi.stubGlobal('document', {
        querySelector: () => null,
        title: '美团订单列表',
        body: { innerText: '订单信息 顾客备注 不要角落房；要看到无人机表演和烟花的房间，谢谢 商家备注 暂无备注' },
      });
      vi.stubGlobal('location', { href: 'https://eb.meituan.com/order/list' });
      const mockPage = {
        url: () => 'https://eb.meituan.com/order/list',
        frames: () => [],
        evaluate: executeRealProbe,
      } as unknown as Page;

      expect(await checkMeituanPageRisk(mockPage)).toBe(false);
    });

    it('真实安全验证提示文案仍可命中', async () => {
      vi.stubGlobal('document', {
        querySelector: () => null,
        title: '美团订单列表',
        body: { innerText: '安全验证\n为了您的账号安全，请完成滑动验证' },
      });
      vi.stubGlobal('location', { href: 'https://eb.meituan.com/order/list' });
      const mockPage = {
        url: () => 'https://eb.meituan.com/order/list',
        frames: () => [],
        evaluate: executeRealProbe,
      } as unknown as Page;

      expect(await checkMeituanPageRisk(mockPage)).toBe(true);
    });

    it('should return false when no risk factors are detected', async () => {
      const mockPage = {
        url: () => 'https://eb.meituan.com/order/list',
        frames: () => [],
        evaluate: vi.fn().mockResolvedValue(false),
      } as unknown as Page;

      expect(await checkMeituanPageRisk(mockPage)).toBe(false);
    });
  });

  describe('dismissMeituanNoticeModals', () => {
    it('should return false when page is null or undefined', async () => {
      expect(await dismissMeituanNoticeModals(null as unknown as Page)).toBe(false);
    });

    it('should return false when no notice modal is visible', async () => {
      const mockPage = {
        locator: vi.fn().mockReturnValue({
          first: () => ({
            isVisible: vi.fn().mockResolvedValue(false),
          }),
        }),
      } as unknown as Page;

      const dismissed = await dismissMeituanNoticeModals(mockPage);
      expect(dismissed).toBe(false);
    });

    it('should click dismiss button, wait for modal hidden, and record info logs when notice modal is visible', async () => {
      const infoSpy = vi.spyOn(logger, 'info');
      let modalVisible = true;
      const clickSpy = vi.fn().mockImplementation(async () => {
        modalVisible = false;
      });
      const waitForSpy = vi.fn().mockResolvedValue(undefined);

      const mockDismissBtn = {
        first: () => mockDismissBtn,
        isVisible: vi.fn().mockImplementation(async () => modalVisible),
        click: clickSpy,
      };

      const mockTitle = {
        innerText: vi.fn().mockResolvedValue('联系客人'),
      };

      const mockModal = {
        first: () => mockModal,
        count: vi.fn().mockResolvedValue(1),
        nth: () => mockModal,
        getAttribute: vi.fn().mockResolvedValue('mtd-modal-wrapper mtd-modal-center'),
        isVisible: vi.fn().mockImplementation(async () => modalVisible),
        innerText: vi.fn().mockResolvedValue('联系客人\n请拨打虚拟号码\n我知道了'),
        locator: vi.fn((sel: string) => {
          if (sel.includes('.mtd-modal-title')) {
            return mockTitle;
          }
          return mockDismissBtn;
        }),
        waitFor: waitForSpy,
      };

      const mockPage = {
        url: vi.fn().mockReturnValue('https://eb.meituan.com/order'),
        locator: vi.fn().mockReturnValue(mockModal),
      } as unknown as Page;

      const dismissed = await dismissMeituanNoticeModals(mockPage);
      expect(dismissed).toBe(true);
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(waitForSpy).toHaveBeenCalledWith(expect.objectContaining({ state: 'hidden' }));

      // 验证找到弹窗与点击弹窗的日志记录
      expect(infoSpy).toHaveBeenCalledWith(
        expect.stringContaining('检测到可关闭的提示性通知弹窗「联系客人」'),
        expect.objectContaining({ module: 'DUTY_TASK', channelId: 'MEITUAN' })
      );
      expect(infoSpy).toHaveBeenCalledWith(
        expect.stringContaining('正在点击关闭提示弹窗「联系客人」...'),
        expect.objectContaining({ module: 'DUTY_TASK', channelId: 'MEITUAN' })
      );
      expect(infoSpy).toHaveBeenCalledWith(
        expect.stringContaining('成功关闭提示弹窗「联系客人」'),
        expect.objectContaining({ module: 'DUTY_TASK', channelId: 'MEITUAN' })
      );
    });

    it('should log info when skipping modal with hotel confirmation red line', async () => {
      const infoSpy = vi.spyOn(logger, 'info');
      const mockModal = {
        first: () => mockModal,
        count: vi.fn().mockResolvedValue(1),
        nth: () => mockModal,
        getAttribute: vi.fn().mockResolvedValue('mtd-modal-wrapper mtd-modal-center'),
        isVisible: vi.fn().mockResolvedValue(true),
        innerText: vi.fn().mockResolvedValue('接单确认\n酒店确认号：\n确认接受'),
        locator: vi.fn().mockReturnValue({ first: () => ({ isVisible: vi.fn().mockResolvedValue(true) }) }),
      };
      const mockPage = { locator: vi.fn().mockReturnValue(mockModal) } as unknown as Page;

      const dismissed = await dismissMeituanNoticeModals(mockPage);
      expect(dismissed).toBe(false);
      expect(infoSpy).toHaveBeenCalledWith(
        expect.stringContaining('包含核心业务填报内容（酒店确认号/确认接受），安全避让不予关闭'),
        expect.objectContaining({ module: 'DUTY_TASK', channelId: 'MEITUAN' })
      );
    });

    it('should log warn when skipping modal with risk/captcha verification', async () => {
      const warnSpy = vi.spyOn(logger, 'warn');
      const mockModal = {
        first: () => mockModal,
        count: vi.fn().mockResolvedValue(1),
        nth: () => mockModal,
        getAttribute: vi.fn().mockResolvedValue('mtd-modal-wrapper mtd-modal-center'),
        isVisible: vi.fn().mockResolvedValue(true),
        innerText: vi.fn().mockResolvedValue('安全验证\n为了您的账号安全，请完成滑动验证码'),
        locator: vi.fn().mockReturnValue({ first: () => ({ isVisible: vi.fn().mockResolvedValue(true) }) }),
      };
      const mockPage = { locator: vi.fn().mockReturnValue(mockModal) } as unknown as Page;

      const dismissed = await dismissMeituanNoticeModals(mockPage);
      expect(dismissed).toBe(false);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('包含安全风控/人机验证内容，保留弹窗交由风控模块处理'),
        expect.objectContaining({ module: 'DUTY_TASK', channelId: 'MEITUAN' })
      );
    });

    it('should log info when skipping modal with dangerous decision keywords', async () => {
      const infoSpy = vi.spyOn(logger, 'info');
      const mockModal = {
        first: () => mockModal,
        count: vi.fn().mockResolvedValue(1),
        nth: () => mockModal,
        getAttribute: vi.fn().mockResolvedValue('mtd-modal-wrapper mtd-modal-center'),
        isVisible: vi.fn().mockResolvedValue(true),
        innerText: vi.fn().mockResolvedValue('提示\n确认取消该笔订单吗？取消后不可恢复'),
        locator: vi.fn().mockReturnValue({ first: () => ({ isVisible: vi.fn().mockResolvedValue(true) }) }),
      };
      const mockPage = { locator: vi.fn().mockReturnValue(mockModal) } as unknown as Page;

      const dismissed = await dismissMeituanNoticeModals(mockPage);
      expect(dismissed).toBe(false);
      expect(infoSpy).toHaveBeenCalledWith(
        expect.stringContaining('包含业务决策指令（取消/拒绝/退款），安全避让不予关闭'),
        expect.objectContaining({ module: 'DUTY_TASK', channelId: 'MEITUAN' })
      );
    });

    it('should log warn when modal dismiss button is not visible', async () => {
      const warnSpy = vi.spyOn(logger, 'warn');
      const mockDismissBtn = {
        first: () => mockDismissBtn,
        isVisible: vi.fn().mockResolvedValue(false),
      };
      const mockTitle = {
        innerText: vi.fn().mockResolvedValue('公告'),
      };
      const mockModal = {
        first: () => mockModal,
        count: vi.fn().mockResolvedValue(1),
        nth: () => mockModal,
        getAttribute: vi.fn().mockResolvedValue('mtd-modal-wrapper mtd-modal-center'),
        isVisible: vi.fn().mockResolvedValue(true),
        innerText: vi.fn().mockResolvedValue('纯展示信息公告'),
        locator: vi.fn((sel: string) => {
          if (sel.includes('.mtd-modal-title')) return mockTitle;
          return mockDismissBtn;
        }),
      };
      const mockPage = { locator: vi.fn().mockReturnValue(mockModal) } as unknown as Page;

      const dismissed = await dismissMeituanNoticeModals(mockPage);
      expect(dismissed).toBe(false);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('未找到符合白名单的可见关闭按钮'),
        expect.objectContaining({ module: 'DUTY_TASK', channelId: 'MEITUAN' })
      );
    });

    it('should log warn when clicking dismiss button throws error', async () => {
      const warnSpy = vi.spyOn(logger, 'warn');
      const mockDismissBtn = {
        first: () => mockDismissBtn,
        isVisible: vi.fn().mockResolvedValue(true),
        click: vi.fn().mockRejectedValue(new Error('Click intercepted by overlay')),
      };
      const mockTitle = {
        innerText: vi.fn().mockResolvedValue('通知'),
      };
      const mockModal = {
        first: () => mockModal,
        count: vi.fn().mockResolvedValue(1),
        nth: () => mockModal,
        getAttribute: vi.fn().mockResolvedValue('mtd-modal-wrapper mtd-modal-center'),
        isVisible: vi.fn().mockResolvedValue(true),
        innerText: vi.fn().mockResolvedValue('通知\n请注意防疫政策\n我知道了'),
        locator: vi.fn((sel: string) => {
          if (sel.includes('.mtd-modal-title')) return mockTitle;
          return mockDismissBtn;
        }),
        waitFor: vi.fn(),
      };
      const mockPage = { locator: vi.fn().mockReturnValue(mockModal) } as unknown as Page;

      const dismissed = await dismissMeituanNoticeModals(mockPage);
      expect(dismissed).toBe(false);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('点击提示弹窗「通知」关闭按钮失败: Click intercepted by overlay'),
        expect.objectContaining({ module: 'DUTY_TASK', channelId: 'MEITUAN' })
      );
    });

    it('should log warn when waiting for modal hidden times out but still return dismissed true', async () => {
      const warnSpy = vi.spyOn(logger, 'warn');
      const mockDismissBtn = {
        first: () => mockDismissBtn,
        isVisible: vi.fn().mockResolvedValue(true),
        click: vi.fn().mockResolvedValue(undefined),
      };
      const mockTitle = {
        innerText: vi.fn().mockResolvedValue('通知'),
      };
      const mockModal = {
        first: () => mockModal,
        count: vi.fn().mockResolvedValue(1),
        nth: () => mockModal,
        getAttribute: vi.fn().mockResolvedValue('mtd-modal-wrapper mtd-modal-center'),
        isVisible: vi.fn().mockResolvedValue(true),
        innerText: vi.fn().mockResolvedValue('通知\n请注意防疫政策\n我知道了'),
        locator: vi.fn((sel: string) => {
          if (sel.includes('.mtd-modal-title')) return mockTitle;
          return mockDismissBtn;
        }),
        waitFor: vi.fn().mockRejectedValue(new Error('Timeout 1500ms waiting for hidden')),
      };
      const mockPage = { locator: vi.fn().mockReturnValue(mockModal) } as unknown as Page;

      const dismissed = await dismissMeituanNoticeModals(mockPage);
      expect(dismissed).toBe(true);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('等待提示弹窗「通知」隐藏消失超时: Timeout 1500ms waiting for hidden'),
        expect.objectContaining({ module: 'DUTY_TASK', channelId: 'MEITUAN' })
      );
    });
  });

  /**
   * 推广广告弹窗(React 版 MTD):容器 .mtd-react-modal + 推广标识类名,整窗只有一张图片,
   * 没有标题/正文/按钮,唯一的关闭控件是右上角图标 .mtd-react-modal-close。
   * DOM 形态取自现场取证 docs/research/推广广告弹窗.html。
   */
  describe('推广广告弹窗(结构白名单)', () => {
    const PROMO_CLASS =
      'mtd-react-modal vina-push-resource-modal-container vina-push-resource-modal-fixedSize ' +
      'mtd-react-modal-appear-done mtd-react-modal-enter-done';

    /**
     * 构造一个纯图片推广弹窗 mock:innerText 为空串,只有精确的关闭图标选择器能定位到控件。
     * 忠实模拟真实行为:点击关闭图标后弹窗消失(可见性变 false、waitFor hidden 成功),
     * unless 显式指定「点击后仍不消失」。
     */
    function buildPromoModal(options: {
      className?: string;
      closeIconVisible?: boolean;
      staysVisibleAfterClick?: boolean;
    } = {}) {
      let visible = true;
      const closeBtn = {
        first: () => closeBtn,
        isVisible: vi.fn().mockResolvedValue(options.closeIconVisible ?? true),
        click: vi.fn().mockImplementation(async () => {
          if (!options.staysVisibleAfterClick) visible = false;
        }),
      };
      const modal = {
        first: () => modal,
        count: vi.fn().mockImplementation(async () => (visible ? 1 : 0)),
        nth: () => modal,
        getAttribute: vi.fn().mockResolvedValue(options.className ?? PROMO_CLASS),
        isVisible: vi.fn().mockImplementation(async () => visible),
        // 纯图片弹窗:没有任何可读文字
        innerText: vi.fn().mockResolvedValue(''),
        locator: vi.fn((sel: string) => {
          if (sel === '.mtd-react-modal-close') return closeBtn;
          if (sel.includes('.mtd-modal-title')) return { innerText: vi.fn().mockResolvedValue('') };
          return { first: () => ({ isVisible: vi.fn().mockResolvedValue(false) }) };
        }),
        waitFor: vi.fn().mockImplementation(async () => {
          if (visible) throw new Error('Timeout 3500ms waiting for hidden');
        }),
      };
      return { modal, closeBtn };
    }

    it('识别纯图片推广弹窗并只点击其右上角关闭图标', async () => {
      const infoSpy = vi.spyOn(logger, 'info');
      const { modal, closeBtn } = buildPromoModal();
      const mockPage = { locator: vi.fn().mockReturnValue(modal) } as unknown as Page;

      const dismissed = await dismissMeituanNoticeModals(mockPage);

      expect(dismissed).toBe(true);
      expect(closeBtn.click).toHaveBeenCalledTimes(1);
      // 走的是结构白名单路径:读取了容器 class,并用精确的关闭图标选择器定位控件
      expect(modal.getAttribute).toHaveBeenCalledWith('class');
      expect(modal.locator.mock.calls.map((call) => call[0])).toEqual(['.mtd-react-modal-close']);
      // 纯图片弹窗不读取文字(文字红线对它无意义)
      expect(modal.innerText).not.toHaveBeenCalled();
      expect(infoSpy).toHaveBeenCalledWith(
        expect.stringContaining('成功关闭推广广告弹窗'),
        expect.objectContaining({ module: 'DUTY_TASK', channelId: 'MEITUAN' })
      );
    });

    it('弹窗容器选择器同时覆盖 Vue 版与 React 版容器', async () => {
      const { modal } = buildPromoModal();
      const locatorSpy = vi.fn().mockReturnValue(modal);
      const mockPage = { locator: locatorSpy } as unknown as Page;

      await dismissMeituanNoticeModals(mockPage);

      const containerSelector = locatorSpy.mock.calls[0][0] as string;
      expect(containerSelector).toContain('.mtd-react-modal');
      expect(containerSelector).toContain('.mtd-modal-wrapper');
      expect(containerSelector).toContain('.mtd-modal');
    });

    it('React 版弹窗但未命中推广标识类名 → 不关闭(防止误关其他 React 业务弹窗)', async () => {
      const { modal, closeBtn } = buildPromoModal({ className: 'mtd-react-modal mtd-react-modal-appear-done' });
      const mockPage = { locator: vi.fn().mockReturnValue(modal) } as unknown as Page;

      const dismissed = await dismissMeituanNoticeModals(mockPage);

      // 无标识类名不走结构白名单;又因无文字可读、无白名单文字按钮,最终什么都没关
      expect(dismissed).toBe(false);
      expect(closeBtn.click).not.toHaveBeenCalled();
      expect(closeBtn.isVisible).not.toHaveBeenCalled();
    });

    it('推广弹窗缺少关闭图标 → 不点击任何东西,如实返回 false 并记录 warn', async () => {
      const warnSpy = vi.spyOn(logger, 'warn');
      const { modal, closeBtn } = buildPromoModal({ closeIconVisible: false });
      const mockPage = { locator: vi.fn().mockReturnValue(modal) } as unknown as Page;

      const dismissed = await dismissMeituanNoticeModals(mockPage);

      expect(dismissed).toBe(false);
      expect(closeBtn.click).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('发现推广广告弹窗，但未找到可见的关闭图标'),
        expect.objectContaining({ module: 'DUTY_TASK', channelId: 'MEITUAN' })
      );
    });

    it('点击关闭图标后弹窗仍未消失 → 不记为已关闭,且同一弹窗只点击一次', async () => {
      const warnSpy = vi.spyOn(logger, 'warn');
      const { modal, closeBtn } = buildPromoModal({ staysVisibleAfterClick: true });
      const mockPage = { locator: vi.fn().mockReturnValue(modal) } as unknown as Page;

      const dismissed = await dismissMeituanNoticeModals(mockPage);

      // 点击已执行,但校验未通过:必须如实返回 false,由上层决定重试还是转人工
      expect(dismissed).toBe(false);
      // 红线:关不掉的弹窗不得被反复点击(否则 3 轮循环会对同一控件连点 3 次)
      expect(closeBtn.click).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('推广广告弹窗点击关闭后未消失'),
        expect.objectContaining({ module: 'DUTY_TASK', channelId: 'MEITUAN' })
      );
    });

    it('推广弹窗与「酒店确认号」接单弹窗叠加:只关推广弹窗,业务弹窗原样保留', async () => {
      const { modal: promoModal, closeBtn } = buildPromoModal();
      const bizModalLocator = vi.fn();
      const bizModal = {
        first: () => bizModal,
        count: vi.fn().mockResolvedValue(1),
        nth: () => bizModal,
        getAttribute: vi.fn().mockResolvedValue('mtd-modal-wrapper mtd-modal-center'),
        isVisible: vi.fn().mockResolvedValue(true),
        innerText: vi.fn().mockResolvedValue('接单确认\n酒店确认号：\n确认接受'),
        locator: bizModalLocator,
      };
      // 推广弹窗排在前、业务弹窗排在后:关闭推广弹窗后重新扫描,业务弹窗必须被红线避让
      // 忠实模拟 DOM 与 Playwright:推广弹窗消失后从列表移除、业务弹窗前移;nth 为同步调用
      const visibleModals = () => (closeBtn.click.mock.calls.length > 0 ? [bizModal] : [promoModal, bizModal]);
      const mockPage = {
        locator: vi.fn().mockReturnValue({
          count: vi.fn().mockImplementation(async () => visibleModals().length),
          nth: vi.fn().mockImplementation((i: number) => visibleModals()[i]),
        }),
      } as unknown as Page;

      const dismissed = await dismissMeituanNoticeModals(mockPage);

      expect(dismissed).toBe(true);
      expect(closeBtn.click).toHaveBeenCalledTimes(1);
      // 业务弹窗被红线识别(读取了文字)
      expect(bizModal.innerText).toHaveBeenCalled();
      // 但从未定位过任何关闭控件:唯一允许的子查询是日志用的标题文本读取
      const bizSubSelectors = bizModalLocator.mock.calls.map((call) => call[0] as string);
      expect(bizSubSelectors).toEqual(['.mtd-modal-title']);
    });
  });

  describe('confirmMeituanRightsModal', () => {
    it('should detect order-member-rights modal and click its primary confirmation button', async () => {
      let modalVisible = true;
      const clickSpy = vi.fn().mockImplementation(async () => {
        modalVisible = false;
      });

      const confirmBtn = {
        first: () => confirmBtn,
        isVisible: vi.fn().mockResolvedValue(true),
        click: clickSpy,
      };

      const rightsModal = {
        first: () => rightsModal,
        isVisible: vi.fn().mockImplementation(async () => modalVisible),
        locator: vi.fn().mockReturnValue(confirmBtn),
        waitFor: vi.fn().mockResolvedValue(undefined),
      };

      const locatorSpy = vi.fn().mockReturnValue(rightsModal);
      const evaluateSpy = vi.fn().mockResolvedValue(true);
      const mockPage = {
        locator: locatorSpy,
        waitForTimeout: vi.fn().mockResolvedValue(undefined),
        isClosed: vi.fn().mockReturnValue(false),
        evaluate: evaluateSpy,
      } as unknown as Page;

      const confirmed = await confirmMeituanRightsModal(mockPage);

      expect(confirmed).toBe(true);
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(locatorSpy.mock.calls[0][0]).toContain('.order-member-rights-edit-wrapper');
      // HUD 状态必须在点击完成后从「正在点击」推进为最终成功态
      expect(
        evaluateSpy.mock.calls.some(([, payload]) =>
          String((payload as { text?: string } | undefined)?.text || '').includes('权益确认已完成')
        )
      ).toBe(true);
    });

    it('should return false when rights modal is not visible', async () => {
      const rightsModal = {
        first: () => rightsModal,
        isVisible: vi.fn().mockResolvedValue(false),
        locator: vi.fn(),
      };
      const mockPage = {
        locator: vi.fn().mockReturnValue(rightsModal),
      } as unknown as Page;

      const confirmed = await confirmMeituanRightsModal(mockPage);

      expect(confirmed).toBe(false);
    });
  });

  describe('clickWithModalBypass', () => {
    it('should click directly when not obstructed', async () => {
      const clickSpy = vi.fn().mockResolvedValue(undefined);
      const mockLocator = { click: clickSpy } as unknown as import('playwright').Locator;
      const mockPage = {} as unknown as Page;

      await clickWithModalBypass(mockPage, mockLocator);
      expect(clickSpy).toHaveBeenCalledTimes(1);
    });

    it('should dismiss modal, retry click, and record warn & info logs when first click throws due to obstruction', async () => {
      const warnSpy = vi.spyOn(logger, 'warn');
      const infoSpy = vi.spyOn(logger, 'info');
      const clickSpy = vi.fn()
        .mockRejectedValueOnce(new Error('Element is obscured by modal'))
        .mockResolvedValueOnce(undefined);
      const mockLocator = { click: clickSpy } as unknown as import('playwright').Locator;
      const mockPage = {} as unknown as Page;
      const dismissSpy = vi.fn().mockResolvedValue(true);

      await clickWithModalBypass(mockPage, mockLocator, dismissSpy);
      expect(clickSpy).toHaveBeenCalledTimes(2);
      expect(dismissSpy).toHaveBeenCalledWith(mockPage);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('目标元素点击受阻，可能存在弹窗遮挡'),
        expect.objectContaining({ module: 'DUTY_TASK', channelId: 'MEITUAN' })
      );
      expect(infoSpy).toHaveBeenCalledWith(
        expect.stringContaining('遮挡弹窗已成功关闭，正在重试点击目标元素'),
        expect.objectContaining({ module: 'DUTY_TASK', channelId: 'MEITUAN' })
      );
      expect(infoSpy).toHaveBeenCalledWith(
        expect.stringContaining('弹窗关闭后目标元素重试点击成功'),
        expect.objectContaining({ module: 'DUTY_TASK', channelId: 'MEITUAN' })
      );
    });

    it('should rethrow error and log warn when dismissal did not close any modal', async () => {
      const warnSpy = vi.spyOn(logger, 'warn');
      const clickError = new Error('Element is obscured');
      const clickSpy = vi.fn().mockRejectedValue(clickError);
      const mockLocator = { click: clickSpy } as unknown as import('playwright').Locator;
      const mockPage = {} as unknown as Page;
      const dismissSpy = vi.fn().mockResolvedValue(false);

      await expect(clickWithModalBypass(mockPage, mockLocator, dismissSpy)).rejects.toThrow(clickError);
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('未能检测到或未能关闭遮挡弹窗，向外抛出原始点击异常'),
        expect.objectContaining({ module: 'DUTY_TASK', channelId: 'MEITUAN' })
      );
    });
  });
});
