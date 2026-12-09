/**
 * apollo-push 通知通道联调验收 CLI（一次性工具，不进生产代码路径）。
 *
 * 用法：
 *   npx vite-node scripts/verifyApolloPushCli.ts --token <accessToken> [--base-url <gateway>] \
 *        [--receiver <钉钉userId>]... [--text "自定义通知全文"] [--no-send] [--list-templates]
 *
 * 登录态来源（二选一）：
 *   a. 桌面端已登录后，从 localStorage 的 smartlink.platform.tokens 里复制 accessToken + platformBaseUrl；
 *   b. 临时环境变量 SMARTLINK_TEST_ACCESS_TOKEN（同源 token，取后尽快用）。
 *
 * 模板不写死：与客户端同一条路径——先查当前租户的自建模板，按「已激活 + 正文含 {content}」匹配，
 * 再发送。因此这个 CLI 验证的就是客户端真实走的那条链路。
 *
 * 本脚本不触发 Token 续期（与主进程"不续期"约束一致），token 过期即失败重取。
 *   --list-templates  只查询并打印模板列表（不发送）
 *   --no-send         只列出将要使用的模板，不真实发送
 *   都不带            真实发送一条验收消息到模板配置的接收人
 */

import {
  listCustomerMessageTemplates,
  sendMessage,
  MESSAGE_SEND_PATH,
  MESSAGE_SEND_VARIABLE_ROOT_NAME,
  type MessageSendClientDeps,
} from '../src/services/messageSendApi';
import { selectNotificationTemplate } from '../src/services/notificationApi';

interface CliArgs {
  token: string;
  baseUrl: string;
  receivers: string[];
  text: string;
  noSend: boolean;
  listTemplates: boolean;
}

function printUsage(): void {
  console.log(`
================================================================================
🧪 apollo-push 通知通道联调验收 CLI
================================================================================

【用法】
  npx vite-node scripts/verifyApolloPushCli.ts --token <accessToken> [选项]

  --base-url <url>        平台网关地址（默认取 SMARTLINK_PLATFORM_BASE_URL 环境变量）
  --receiver <userId>     钉钉接收人，可重复传多个；不传则走模板配置的接收人
  --text <文案>           自定义通知全文（默认发送一条标准验收文案）
  --list-templates        只查询并打印当前租户的自建模板，不发送
  --no-send               查询并打印将使用的模板，不真实发送
`);
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    token: '',
    baseUrl: '',
    receivers: [],
    text: '',
    noSend: false,
    listTemplates: false,
  };
  const requireValue = (flag: string, value: string | undefined): string => {
    if (value === undefined || value === '') {
      throw new Error(`参数 ${flag} 缺少取值`);
    }
    return value;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const value = argv[i + 1];
    switch (argv[i]) {
      case '--token': args.token = requireValue('--token', value); i += 1; break;
      case '--base-url': args.baseUrl = requireValue('--base-url', value); i += 1; break;
      case '--receiver': args.receivers.push(requireValue('--receiver', value)); i += 1; break;
      case '--text': args.text = requireValue('--text', value); i += 1; break;
      case '--no-send': args.noSend = true; break;
      case '--list-templates': args.listTemplates = true; break;
      case '--help': printUsage(); process.exit(0); break;
      default: throw new Error(`未知参数: ${argv[i]}（使用 --help 查看用法）`);
    }
  }
  if (!args.token) args.token = process.env.SMARTLINK_TEST_ACCESS_TOKEN ?? '';
  if (!args.baseUrl) args.baseUrl = (process.env.SMARTLINK_PLATFORM_BASE_URL ?? '').trim();
  return args;
}

function printTemplate(template: { id: string; name: string; active: boolean; content: string }): void {
  console.log(
    `    · ${template.id}  「${template.name || '未命名'}」  ${template.active ? '已激活' : '未激活'}  正文=${JSON.stringify(template.content)}`
  );
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  const problems: string[] = [];
  if (!args.token) problems.push('缺少 --token（或 SMARTLINK_TEST_ACCESS_TOKEN）：从桌面端 localStorage 的 smartlink.platform.tokens 复制 accessToken');
  if (!args.baseUrl) problems.push('缺少 --base-url（或 SMARTLINK_PLATFORM_BASE_URL）');
  if (problems.length > 0) {
    printUsage();
    for (const problem of problems) console.error(`✗ ${problem}`);
    process.exit(1);
  }

  const deps: MessageSendClientDeps = { baseUrl: args.baseUrl, accessToken: args.token };

  console.log(`网关 ${args.baseUrl}`);
  console.log(`→ GET  ${args.baseUrl}${'/notification/customer/message/templates/list'}`);
  let templates;
  try {
    templates = await listCustomerMessageTemplates(deps);
  } catch (error) {
    console.error(`✗ 模板列表查询失败：${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }
  console.log(`← 当前租户自建模板 ${templates.length} 个`);
  for (const template of templates) printTemplate(template);

  if (args.listTemplates) return;

  let template;
  try {
    template = selectNotificationTemplate(templates);
  } catch (error) {
    console.error(`✗ ${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }
  console.log(`✓ 选定模板 ${template.id}「${template.name}」`);

  const text = args.text || [
    '【SmartLink 值守提醒】',
    '验收酒店 的测试渠道订单验收单号暂未完成搬单。',
    '这是一条 apollo-push 通道联调验收消息，收到后请忽略。',
    '处理记录：VERIFY-MANUAL',
  ].join('\n');

  if (args.noSend) {
    console.log('✓ --no-send：不发起真实发送');
    return;
  }

  console.log(
    `→ POST ${args.baseUrl}${MESSAGE_SEND_PATH}（${
      args.receivers.length > 0 ? `接收人 ${args.receivers.length} 个` : '接收人缺省（模板兜底）'
    }）`
  );
  const startedAt = Date.now();
  const result = await sendMessage(
    {
      messageTemplateId: template.id,
      source: 'customer',
      receivers: args.receivers,
      variables: { [MESSAGE_SEND_VARIABLE_ROOT_NAME]: text },
    },
    `VERIFY-MANUAL-${startedAt}`,
    deps
  );

  console.log(`← ${result.status}（${Date.now() - startedAt}ms）`);
  console.log(`  ${result.detail}`);
  if (result.status === 'accepted') {
    console.log('✓ 验收通过：服务端已受理。请到钉钉确认消息送达，并到推送服务消息记录页核对落库。');
  } else if (result.status === 'failed') {
    console.log('✗ 明确拒绝。上方详情含业务错误码与处理指引。');
    process.exit(2);
  } else {
    console.log('? 结果未知（超时/5xx）。请检查网关地址与链路连通性后重试。');
    process.exit(3);
  }
}

main().catch((error: unknown) => {
  console.error(`✗ ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
