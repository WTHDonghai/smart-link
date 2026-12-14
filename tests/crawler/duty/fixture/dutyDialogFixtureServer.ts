import http from 'node:http';

/**
 * P4 弹窗处置验收基建:本地仿真订单页 fixture 服务器(设计 7.2/7.3/13.3)。
 *
 * 页面结构与 dutyPageObserver 的观察选择器完全对齐:
 * - 弹窗容器: [role="dialog"] / .mtd-modal(可见性依赖 getBoundingClientRect)
 * - 标题: h1-h4 / [role="heading"] / .mtd-modal-title
 * - 按钮: button / [role="button"]
 * - 全屏遮罩 overlay: 弹窗出现时拦截内容区点击,使页面步骤真实失败(点击超时)
 *
 * 场景(scenario 查询参数):
 * - clean      无弹窗(阴性对照)
 * - ad         300ms 后弹「系统公告」广告弹窗,点「我知道了」即消失(可正常处置)
 * - captcha    弹「安全验证」验证码弹窗,无可关闭按钮(越界红线用例,只允许通知)
 * - ad-retry   广告弹窗首次关闭后 500ms 再弹一次(验证「同一弹窗仅处置一次」)
 * - persistent 广告弹窗点「我知道了」不消失(验证关闭后校验失败路径)
 * - promo      美团推广广告图片弹窗(React 版 MTD):整窗只有一张图片,无标题/正文/按钮,
 *              唯一关闭控件是右上角图标;弹窗渲染在子 iframe 内(还原 #me-iframe-container 拓扑)
 * - promo-persistent 同 promo,但点击关闭图标后弹窗不消失
 */

export type DutyDialogFixtureScenario =
  | 'clean'
  | 'ad'
  | 'captcha'
  | 'ad-retry'
  | 'persistent'
  | 'promo'
  | 'promo-persistent';

export const DUTY_DIALOG_FIXTURE_SCENARIOS: readonly DutyDialogFixtureScenario[] = [
  'clean',
  'ad',
  'captcha',
  'ad-retry',
  'persistent',
  'promo',
  'promo-persistent',
];

export interface DutyDialogFixture {
  /** 构造指定场景的仿真订单页地址 */
  urlFor(scenario: DutyDialogFixtureScenario): string;
  /** 关闭服务器并释放端口 */
  close(): Promise<void>;
}

const OVERLAY_DIV = `<div id="overlay" style="display:none; position:fixed; inset:0; background:rgba(0,0,0,.35); z-index:98;"></div>`;

/**
 * 美团推广广告图片弹窗(React 版 MTD)。
 * DOM 结构与 class 逐字取自现场取证 docs/research/推广广告弹窗.html:
 * 容器 .mtd-react-modal + 推广标识类 .vina-push-resource-modal-container,右上角关闭按钮
 * .mtd-react-modal-close 内只有图标 <i>(无任何文字),header 为空,body 内只有一张 <img>。
 * persistent 为 true 时点击关闭图标后弹窗不消失。
 */
function buildPromoModalHtml(persistent: boolean): string {
  const closeHandler = persistent
    ? '/* 关不掉:点击后弹窗保持显示,验证关闭后校验失败路径 */'
    : `document.querySelector('.vina-push-resource-modal-container').remove();
       document.getElementById('promo-overlay').remove();`;
  return `
    <div id="promo-overlay" style="display:none; position:fixed; inset:0; background:rgba(0,0,0,.45); z-index:1000;"></div>
    <div class="mtd-react-modal vina-push-resource-modal-container vina-push-resource-modal-fixedSize mtd-react-modal-appear-done mtd-react-modal-enter-done"
         style="display:none; position:fixed; left:50%; top:50%; transform:translate(-50%,-50%); width:420px; height:520px; background:#fff; z-index:1001;">
      <button class="mtd-react-modal-close mtd-react-button mtd-react-button-rect-hover mtd-react-button-small" type="button">
        <i class="mtd-react-button-left-icon mtdicon mtdicon-close"></i>
      </button>
      <div class="mtd-react-modal-header"></div>
      <div class="mtd-react-modal-body">
        <img class="vina-push-resource-modal-fixed-size" alt="" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" style="display:block; width:420px; height:520px;">
      </div>
    </div>
    <script>
      setTimeout(() => {
        document.getElementById('promo-overlay').style.display = 'block';
        document.querySelector('.vina-push-resource-modal-container').style.display = 'block';
      }, 300);
      document.querySelector('.mtd-react-modal-close').addEventListener('click', () => { ${closeHandler} });
    </script>`;
}

/** 订单列表主体(主 frame 与子 iframe 两种拓扑共用同一份标记,保证页面步骤选择器一致) */
const ORDER_LIST_HTML = `
  <main>
    <h2>待处理订单</h2>
    <ul>
      <li data-order="ORD-1001">订单 ORD-1001 豪华大床房 待接单</li>
      <li data-order="ORD-1002">订单 ORD-1002 双床房 待接单</li>
    </ul>
  </main>`;

/**
 * 推广弹窗所在的内层业务 iframe 文档。
 * 还原美团真实拓扑:订单列表与推广弹窗位于同一个子 iframe(#me-iframe-container)内,
 * 因此弹窗遮罩能真实拦截订单卡片点击,页面步骤会真实失败。
 */
function buildPromoFrameHtml(scenario: DutyDialogFixtureScenario): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>仿真订单业务子页</title></head>
<body>
  ${ORDER_LIST_HTML}
  ${buildPromoModalHtml(scenario === 'promo-persistent')}
</body>
</html>`;
}

/** 推广场景的外层壳页面:对应美团商家中心主框架,业务内容全部在 iframe 内 */
function buildPromoShellHtml(scenario: DutyDialogFixtureScenario): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>仿真商家中心壳页</title></head>
<body style="margin:0">
  <iframe id="me-iframe-container" src="/promo-frame?scenario=${scenario}" style="border:0; width:100%; height:600px;"></iframe>
</body>
</html>`;
}

function dialogDiv(title: string, body: string, buttonId: string, buttonText: string): string {
  return `
    ${OVERLAY_DIV}
    <div id="dialog" role="dialog" style="display:none; position:fixed; left:40%; top:30%; width:320px; height:170px; background:#fff; border:1px solid #ccc; z-index:99;">
      <h3>${title}</h3>
      <p>${body}</p>
      <button type="button" id="${buttonId}">${buttonText}</button>
    </div>`;
}

function buildOrderPageHtml(scenario: DutyDialogFixtureScenario): string {
  const dialogBehavior = (() => {
    switch (scenario) {
      case 'clean':
        return '';
      case 'captcha':
        return `
          ${dialogDiv('安全验证', '检测到异常操作，请拖动滑块完成验证', 'captcha-submit', '提交验证')}
          <script>
            setTimeout(() => {
              document.getElementById('overlay').style.display = 'block';
              document.getElementById('dialog').style.display = 'block';
            }, 300);
            // 验证码弹窗:提交按钮不关闭弹窗(滑块未完成),严禁被自动化绕过
            document.getElementById('captcha-submit').addEventListener('click', () => {});
          </script>`;
      case 'ad-retry':
        return `
          ${dialogDiv('系统公告', '今日凌晨系统升级，给您带来不便敬请谅解', 'dialog-dismiss', '我知道了')}
          <script>
            let closedCount = 0;
            const showDialog = () => {
              document.getElementById('overlay').style.display = 'block';
              document.getElementById('dialog').style.display = 'block';
            };
            const hideDialog = () => {
              document.getElementById('overlay').style.display = 'none';
              document.getElementById('dialog').style.display = 'none';
            };
            setTimeout(showDialog, 300);
            document.getElementById('dialog-dismiss').addEventListener('click', () => {
              closedCount += 1;
              hideDialog();
              if (closedCount === 1) {
                // 首次关闭后 500ms 再弹一次:验证「同一弹窗仅处置一次,不循环」
                setTimeout(showDialog, 500);
              }
            });
          </script>`;
      case 'persistent':
        return `
          ${dialogDiv('系统公告', '今日凌晨系统升级，给您带来不便敬请谅解', 'dialog-dismiss', '我知道了')}
          <script>
            setTimeout(() => {
              document.getElementById('overlay').style.display = 'block';
              document.getElementById('dialog').style.display = 'block';
            }, 300);
            // 点击关闭后弹窗不消失:验证关闭后的校验失败路径(不得重试/伪造成功)
            document.getElementById('dialog-dismiss').addEventListener('click', () => {});
          </script>`;
      case 'ad':
      default:
        return `
          ${dialogDiv('系统公告', '今日凌晨系统升级，给您带来不便敬请谅解', 'dialog-dismiss', '我知道了')}
          <script>
            setTimeout(() => {
              document.getElementById('overlay').style.display = 'block';
              document.getElementById('dialog').style.display = 'block';
            }, 300);
            document.getElementById('dialog-dismiss').addEventListener('click', () => {
              document.getElementById('dialog').remove();
              document.getElementById('overlay').remove();
            });
          </script>`;
    }
  })();

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>仿真订单值守页</title></head>
<body>
  ${ORDER_LIST_HTML}
  ${dialogBehavior}
</body>
</html>`;
}

export function startDutyDialogFixtureServer(): Promise<DutyDialogFixture> {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/orders', 'http://127.0.0.1');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });

    // 推广弹窗渲染在子 iframe 内:内层文档单独路由,外层订单页通过 iframe 嵌入
    if (url.pathname === '/promo-frame') {
      const frameScenarioRaw = url.searchParams.get('scenario') || 'promo';
      const frameScenario = (DUTY_DIALOG_FIXTURE_SCENARIOS as readonly string[]).includes(frameScenarioRaw)
        ? (frameScenarioRaw as DutyDialogFixtureScenario)
        : 'promo';
      res.end(buildPromoFrameHtml(frameScenario));
      return;
    }

    const scenarioRaw = url.searchParams.get('scenario') || 'clean';
    const scenario = (DUTY_DIALOG_FIXTURE_SCENARIOS as readonly string[]).includes(scenarioRaw)
      ? (scenarioRaw as DutyDialogFixtureScenario)
      : 'clean';
    res.end(scenario === 'promo' || scenario === 'promo-persistent' ? buildPromoShellHtml(scenario) : buildOrderPageHtml(scenario));
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      const origin = `http://127.0.0.1:${port}`;
      resolve({
        urlFor: (scenario) => `${origin}/orders?scenario=${scenario}`,
        close: () =>
          new Promise<void>((resolveClose) => {
            server.close(() => resolveClose());
          }),
      });
    });
  });
}
