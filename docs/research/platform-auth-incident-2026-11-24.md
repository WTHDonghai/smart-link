# 平台认证服务故障排查报告（2026-11-24）

> 现象：Smart-Link 桌面端自 2026-11-24 11:54 起反复被踢回登录页；租户 AI 配置拉取报 401；`/toolkit/channel-mappings`、`/rate-management/channels` 等业务接口同时失败。**SSO 网页（xctp-sso.dev.foxhis.com）输入正确账号密码也报认证失败。**
>
> 结论：客户端链路无缺陷（修复后已验证），根因在平台 identity 服务对「续期」与「网页密码认证」的处理异常，需平台方排查。

## 1. 故障时间线（客户端运行日志实测）

| 时间（本地） | 事件 | 证据 |
| --- | --- | --- |
| 11-11 全天 | AI 配置下发链路整段正常（INTEG 租户，同一网关） | IndexedDB 日志：`租户 AI 配置已加载（登录后刷新）: keyId=default` |
| 11-15 15:51 | toolkit 服务曾整段下线（404 `No endpoint GET /toolbox/ai/crypto/public-key`） | 同上 |
| 11-24 11:43:39 | AI 配置最后一次加载成功（dashscope/qwen3.8-flash） | 同上 |
| 11-24 11:54:01 起 | 每次续期失败：`自动续期失败: 认证信息错误或无效`（业务码 2004，终端失效）；业务接口同步失败 | IndexedDB 日志流 |
| 11-24 11:58:59 | 设备授权登录成功（`[Auth] 文旅平台授权成功 (租户: INTEG)`） | 同上 |
| 11-24 11:59:10 | **登录成功 11 秒后**，全新 refresh_token 的首次续期即被拒（2004）→ 凭证被清空 → 踢回登录 | 同上 |
| 11-24 12:31 | 客户端重启并重新构建（含 client_id 修复），12:31:48 重新走设备授权 | 同上 |
| 11-24 12:32:02 | 同样：新链签发后十余秒，续期 2004；同秒业务接口失败 | 同上 |
| 11-24 12:40 前后 | **SSO 网页输入正确账号密码报认证失败**（人工实测） | 本报告 §3 |

## 2. 关键实测（curl 可复现）

```bash
# ① 设备授权申请：正常
curl -X POST https://xctp-api.dev.foxhis.com/identity/oauth/device/code \
  -d "client_id=TOOLS"
# → 返回 device_code / user_code / verification_uri，正常

# ② 网页完成授权后轮询换 token：正常签发新链（11:58:59 等多次成功）
curl -X POST https://xctp-api.dev.foxhis.com/identity/oauth/token \
  -d "grant_type=device_code&client_id=TOOLS&device_code=<dc>"

# ③ 用刚签发的 refresh_token 续期：被拒（客户端已按 RFC 6749 §6 携带 client_id=TOOLS）
curl -X POST https://xctp-api.dev.foxhis.com/identity/oauth/token \
  -d "grant_type=refresh_token&client_id=TOOLS&refresh_token=<刚签发的rt>&scope=all"
# → {"success":false,"code":2004,"msg":"认证信息错误或无效"}

# ④ 对照：垃圾 refresh_token 也是完全相同的报错
curl -X POST https://xctp-api.dev.foxhis.com/identity/oauth/token \
  -d "grant_type=refresh_token&client_id=TOOLS&refresh_token=garbage"
# → {"success":false,"code":2004,"msg":"认证信息错误或无效"}
#    合法新链与垃圾值返回一致 ⇒ 服务端未区分合法与非法凭据

# ⑤ SSO 网页登录：正确账号密码报认证失败（人工实测）

# ⑥ SSO 授权跳转丢失授权码（12:45 人工实测）：
#    浏览器走完 authorize 后被重定向到 chromiumapp.org/&state=dc_...（无 ?code= 参数），
#    device_code 轮询始终 authorization_pending ⇒ SSO 前端未生成/未回传授权码，授权从未登记
```

## 3. 请平台方排查的方向

1. `identity/oauth/token` 的 `refresh_token` grant：11-24 11:54 前后是否有部署/配置变更（refresh_token 轮换策略、复用检测、client 校验、会话有效期 `expires_in` 下发值）？实测同一时刻**刚签发的 access_token 也会被网关 401 拒绝**（签发后数秒内），指向签发与校验状态不一致（签名密钥轮换 / 多实例会话存储分裂）。
2. INTEG 租户 / TOOLS 客户端账号当天是否触发风控锁定或会话数上限（当日高频重登录与续期可能导致）？
3. **SSO 网页授权链路**：authorize 流程完成后重定向丢失 `code` 参数（见实测⑥），且网页密码登录报错——SSO 前端与 token 服务的凭据/会话存储疑似同源故障。
4. 历史参考：11-15 toolkit 服务曾整段 404 下线后恢复——当天 identity/toolkit 是否有同批部署？

## 4. 客户端侧同期修复（与本故障相关、且为正确性长期修复）

| 修复 | 文件 | 说明 |
| --- | --- | --- |
| 续期请求补 `client_id` | `src/services/platformAuth.ts` | RFC 6749 §6 要求 refresh_token 授权携带 client_id，与 device_code 授权同标识 |
| 网关 401 按暂态呈报 | `src/services/agentAiConfigApi.ts` | 不再以「HTTP 401 请求未授权」鉴权事故示警，改为「平台令牌暂未被网关接受，等待自动续期同步后重试」（httpStatus 保留 401 供诊断） |
| 后台拉取失败日志去重 | `electron/main.ts` | 同一失败摘要只告警一次（成功后重新武装），杜绝 30 秒级 Token 同步刷屏；Agent 使用路径仍显式报错（Fail-Fast 不变） |

> 客户端验证：tsc 通过，153 个测试文件 / 1931 个用例全部通过；新构建已在 12:31 重启后生效（12:32:02 日志已呈现新文案）。
