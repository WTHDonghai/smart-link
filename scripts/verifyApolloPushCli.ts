/**
 * apollo-push 通知通道联调验收 CLI（一次性工具，不进生产代码路径）。
 *
 * 用法：
 *   npx vite-node scripts/verifyApolloPushCli.ts --token <accessToken> [--base-url <gateway>] \
 *        [--template-id <id>] [--source system|customer] [--receiver <钉钉userId>]... \
 *        [--text "自定义通知全文"] [--no-send]
 *
 * 登录态来源（二选一）：
 *   a. 桌面端已登录后，从 localStorage 的 smartlink.platform.tokens 里复制 accessToken + platformBaseUrl；
 *   b. 临时环境变量 SMARTLINK_TEST_ACCESS_TOKEN（同源 token，约 60 秒有效，取后尽快用）。
 *
 * 本脚本只读不写：不触发 Token 续期（与主进程"不续期"约束一致），token 过期即失败重取。
 * --no-send 模式只校验参数与本地断言，不产生真实发送。
 */

import { sendMessage, MESSAGE_SEND_VARIABLE_ROOT_NAME, type MessageSendClientDeps } from '../src/services/messageSendApi';

interface CliArgs {
  token: string;
  baseUrl: string;
  templateId: string;
  source: 'system' | 'customer';
  receivers: string[];
  text: string;
  noSend: boolean;
}

function printUsage(): void {
  console.log(`
================================================================================
🧪 apollo-push 通知通道联调验收 CLI
================================================================================

【用法】
  npx vite-node scripts/verifyApolloPushCli.ts --token <accessToken> [选项]

  --base-url <url>        平台网关地址（默认取 SMARTLINK_PLATFORM_BASE_URL 环境变量）
  --template-id <id>      已激活模板 ID（雪花 ID 字符串）
  --source <s>            system | customer（默认 system）
  --receiver <userId>     钉钉接收人，可重复传多个
  --text <文案>           自定义通知全文（默认发送一条标准验收文案）
  --no-send               只做本地校验与路径构造，不真实发送
`);
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    token: '',
    baseUrl: '',
    templateId: '',
    source: 'system',
    receivers: [],
    text: '',
    noSend: false,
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
      case '--template-id': args.templateId = requireValue('--template-id', value); i += 1; break;
      case '--source': {
        const source = requireValue('--source', value);
        if (source !== 'system' && source !== 'customer') {
          throw new Error(`--source 必须为 system / customer 之一，当前值: ${source}`);
        }
        args.source = source;
        i += 1;
        break;
      }
      case '--receiver': args.receivers.push(requireValue('--receiver', value)); i += 1; break;
      case '--text': args.text = requireValue('--text', value); i += 1; break;
      case '--no-send': args.noSend = true; break;
      case '--help': printUsage(); process.exit(0); break;
      default: throw new Error(`未知参数: ${argv[i]}（使用 --help 查看用法）`);
    }
  }
  if (!args.token) args.token = process.env.SMARTLINK_TEST_ACCESS_TOKEN ?? '';
  if (!args.baseUrl) args.baseUrl = (process.env.SMARTLINK_PLATFORM_BASE_URL ?? '').trim();
  return args;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  const problems: string[] = [];
  if (!args.token) problems.push('缺少 --token（或 SMARTLINK_TEST_ACCESS_TOKEN）：从桌面端 localStorage 的 smartlink.platform.tokens 复制 accessToken');
  if (!args.baseUrl) problems.push('缺少 --base-url（或 SMARTLINK_PLATFORM_BASE_URL）');
  if (!args.templateId) problems.push('缺少 --template-id');
  if (problems.length > 0) {
    printUsage();
    for (const problem of problems) console.error(`✗ ${problem}`);
    process.exit(1);
  }

  const text = args.text || [
    '【SmartLink 值守提醒】',
    '验收酒店 的测试渠道订单验收单号暂未完成搬单。',
    '这是一条 apollo-push 通道联调验收消息，收到后请忽略。',
    '处理记录：VERIFY-MANUAL',
  ].join('\n');

  const deps: MessageSendClientDeps = { baseUrl: args.baseUrl, accessToken: args.token };

  if (args.noSend) {
    console.log('✓ 本地参数齐备（--no-send：不发起真实发送）');
    console.log(`  网关: ${args.baseUrl}${' → POST /notification/message-sends'}`);
    console.log(`  模板: ${args.templateId} (${args.source})`);
    console.log(`  接收人: ${args.receivers.length > 0 ? args.receivers.join(', ') : '（缺省，回落模板配置的接收人）'}`);
    return;
  }

  console.log(
    `→ POST ${args.baseUrl}/notification/message-sends（模板 ${args.templateId} / ${args.source}，${
      args.receivers.length > 0 ? `接收人 ${args.receivers.length} 个` : '接收人缺省（模板兜底）'
    }）`
  );
  const startedAt = Date.now();
  const result = await sendMessage(
    {
      messageTemplateId: args.templateId,
      source: args.source,
      // 服务端 receivers 已非必填（缺省回落模板配置的接收人）：显式传入仅用于覆盖兜底
      receivers: args.receivers,
      variables: { [MESSAGE_SEND_VARIABLE_ROOT_NAME]: text },
    },
    `VERIFY-MANUAL-${startedAt}`,
    deps
  );

  const elapsed = Date.now() - startedAt;
  console.log(`← ${result.status}（${elapsed}ms）`);
  console.log(`  ${result.detail}`);
  if (result.status === 'accepted') {
    console.log(
      args.receivers.length > 0
        ? '✓ 验收通过：服务端已受理。请到钉钉确认消息送达，并到推送服务消息记录页核对落库。'
        : '✓ 验收通过：服务端已受理（接收人走模板兜底配置）。请到模板配置的接收人钉钉确认消息送达。'
    );
  } else if (result.status === 'failed') {
    console.log('✗ 明确拒绝。上方详情含业务错误码与处理指引；若为 1500006/1500030 请先到模板管理确认模板已激活且 ID 正确。');
    process.exit(2);
  } else {
    console.log('? 结果未知（超时/5xx）。请检查网关地址与链路连通性后重试。');
    process.exit(3);
  }
}

main().catch((error: unknown) => {
  // 本地校验抛错（ID 非法等）：请求未发出
  console.error(`✗ ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
