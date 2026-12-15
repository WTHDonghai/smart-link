#!/usr/bin/env node
/**
 * 平台 Device Flow 登录 CLI：申请设备授权码 → 用户在浏览器完成平台网页登录 → 轮询换取 accessToken。
 *
 * 用途：为 `npm run release:upload` / admin-web 等需要短时效 accessToken 的场景提供非交互窗口内可完成的登录。
 * 凭据边界：用户凭据只进平台网页；本脚本只经手短时效 accessToken，不落盘、不写 env 文件。
 *
 * 用法：
 *   node scripts/releaseLoginCli.mjs                 # 从 .env.production 解析网关，打印 verification_uri
 *   node scripts/releaseLoginCli.mjs --base-url <url>
 *
 * 输出（stdout，末行 JSON，供脚本管道消费）：
 *   { "accessToken": "...", "baseUrl": "...", "tenantId": "...", "expiresAt": 1760000000000 }
 * 轮询进度与人读提示走 stderr。
 *
 * 退出码：0 成功；1 参数/网络/授权失败；2 用户未在有效期内完成网页登录（授权超时）。
 */

import process from 'node:process';
import fs from 'node:fs';
import path from 'node:path';

// .mjs 不能直接 import 项目 .ts 模块，此处内联 src/utils/url.ts 的两个纯函数（与 uploadDesktopReleaseCli
// 经 esbuild 打包不同，本脚本保持零构建直跑）。修改 src/utils/url.ts 时需同步此处。
function formatBaseUrl(rawUrl) {
  if (!rawUrl) return '';
  return rawUrl.trim().replace(/\/+$/, '');
}

function joinApiUrl(baseUrl, urlPath) {
  const cleanBase = formatBaseUrl(baseUrl);
  if (!cleanBase) {
    throw new Error('无法拼接 API 请求地址：Base URL 为空');
  }
  const cleanPath = (urlPath || '').trim().replace(/^\/+/, '');
  return cleanPath ? `${cleanBase}/${cleanPath}` : cleanBase;
}

/** 极简 env 文件解析：只取 KEY=VALUE 行（值支持引号包裹）；与 src/config/envLoader 同口径的关键路径 */
function readEnvFileValue(filePath, key) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    if (trimmed.slice(0, eq).trim() !== key) continue;
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    return value.trim();
  }
  return '';
}

const DEVICE_CODE_PATH = '/identity/oauth/device/code';
const TOKEN_PATH = '/identity/oauth/token';
const CLIENT_ID = 'TOOLS';

function parseArgs(argv) {
  const args = { baseUrl: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const value = argv[i + 1];
    switch (argv[i]) {
      case '--base-url':
        if (!value) throw new Error('参数 --base-url 缺少取值');
        args.baseUrl = value;
        i += 1;
        break;
      case '--help':
        console.log('用法: node scripts/releaseLoginCli.mjs [--base-url <平台网关>]');
        process.exit(0);
        break;
      default:
        throw new Error(`未知参数: ${argv[i]}`);
    }
  }
  return args;
}

function resolveBaseUrl(args) {
  const fileEnvValue = readEnvFileValue(path.resolve(process.cwd(), '.env.production'), 'SMARTLINK_PLATFORM_BASE_URL');
  const raw = args.baseUrl || process.env.SMARTLINK_PLATFORM_BASE_URL?.trim() || fileEnvValue || '';
  if (!raw) {
    throw new Error('缺少平台网关地址：请传 --base-url 或设置 SMARTLINK_PLATFORM_BASE_URL');
  }
  return formatBaseUrl(raw);
}

async function requestDeviceCode(baseUrl) {
  const response = await fetch(joinApiUrl(baseUrl, DEVICE_CODE_PATH), {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ client_id: CLIENT_ID }),
  });
  const body = await response.json().catch(() => ({}));
  const payload = body.data || body;
  if (!response.ok || !payload.device_code) {
    const detail = body.error_description || body.error || body.msg || `HTTP ${response.status}`;
    throw new Error(`申请设备授权码失败: ${detail}`);
  }
  return {
    deviceCode: payload.device_code,
    verificationUri: payload.verification_uri_complete || payload.verification_uri || joinApiUrl(baseUrl, '/login'),
    expiresInSeconds: Number(payload.expires_in || 600),
    intervalSeconds: Number(payload.interval || 5),
  };
}

async function pollForToken(baseUrl, deviceCode, { expiresInSeconds, intervalSeconds }) {
  const deadline = Date.now() + expiresInSeconds * 1000;
  let interval = Math.max(2, intervalSeconds);
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, interval * 1000));
    let response;
    try {
      response = await fetch(joinApiUrl(baseUrl, TOKEN_PATH), {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          grant_type: 'device_code',
          client_id: CLIENT_ID,
          device_code: deviceCode,
        }),
      });
    } catch {
      continue; // 网络抖动可继续轮询
    }
    const body = await response.json().catch(() => ({}));
    const payload = body.data || body;
    if (response.ok && payload.access_token) {
      const expiresAt = Date.now() + Number(payload.expires_in || 3600) * 1000;
      return { accessToken: payload.access_token, tenantId: payload.tenant_id || 'DEFAULT', expiresAt };
    }
    const errCode = (payload.error || body.error || body.msg || '').toLowerCase();
    if (errCode.includes('authorization_pending')) {
      process.stderr.write('.');
      continue;
    }
    if (errCode.includes('slow_down')) {
      interval = Math.min(15, interval + 2);
      continue;
    }
    if (response.status >= 500) {
      continue;
    }
    throw new Error(`轮询授权失败: ${payload.error_description || body.msg || errCode || `HTTP ${response.status}`}`);
  }
  process.exit(2);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const baseUrl = resolveBaseUrl(args);
  process.stderr.write(`平台网关: ${baseUrl}\n正在申请设备授权码…\n`);

  const grant = await requestDeviceCode(baseUrl);
  process.stderr.write('\n================================================================================\n');
  process.stderr.write('请在浏览器打开以下链接完成平台登录（登录成功后本命令会自动继续）:\n');
  process.stderr.write(`  ${grant.verificationUri}\n`);
  if (grant.expiresInSeconds) {
    process.stderr.write(`链接 ${Math.round(grant.expiresInSeconds / 60)} 分钟内有效，期间请勿关闭本命令\n`);
  }
  process.stderr.write('================================================================================\n正在等待授权');
  let token;
  try {
    token = await pollForToken(baseUrl, grant.deviceCode, grant);
  } catch (error) {
    process.stderr.write(`\n✗ ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
  process.stderr.write('\n✓ 登录成功\n');
  process.stdout.write(`${JSON.stringify(token)}\n`);
}

main().catch((error) => {
  process.stderr.write(`✗ ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
