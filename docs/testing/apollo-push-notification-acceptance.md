# apollo-push 通知通道验收指南

> 适用版本：Smart-Link 2.1.8 起（发送接口与模板获取方式于 2026-12-08 变更，见下方「2026-12-08 变更」）
> 功能：值守异常通知的 apollo-push 通道（经文旅平台网关调 `POST /notification/message/send`，钉钉渠道，单变量文本模板）
> 依据：`docs/architecture/llm-agent-integration-design.md` §8.2

---

## ⚠️ 2026-12-08 变更（先读这一段）

**变更 1：发送接口统一为 `POST /notification/message/send`，旧的 `/message-sends` 已移除。**
客户正式版 2.1.7 的通知全部 404（`No endpoint POST /message-sends.`）。带令牌实测：`/message-sends` 在生产网关 bridgex 上未部署。客户端不再使用它。

**变更 2：模板不再写死在环境变量里，改为发送前从接口获取。**
`SMARTLINK_AGENT_NOTIFY_TEMPLATE_ID` 与 `SMARTLINK_AGENT_NOTIFY_TEMPLATE_SOURCE` 已废弃——仍配置时应用启动会显式报错，请删除。原因：dev 与 bridgex 的模板 ID 不同（dev `2125064379419971586`，bridgex `2129872828183228417`），写死必然在其中一个环境失效。

**当前状态（2026-12-08）**：`/notification/message/send` 在 bridgex 上**尚未发布**（服务方已确认），同样返回 404。本指南的发送验收需等服务方发布后再执行；下文标注「待发布后验证」的步骤均为此列。

### 发布后的验收步骤

```bash
# 1. 只查模板（不发送）：确认当前租户有「已激活 + 正文 {content}」的自建模板
npx vite-node scripts/verifyApolloPushCli.ts --token <accessToken> --list-templates

# 2. 真实发送：与客户端同一条链路（查模板 → 匹配 → 发送）
npx vite-node scripts/verifyApolloPushCli.ts --token <accessToken>
```

| # | 检查点 | 预期 |
|---|---|---|
| 1 | 模板列表 | CLI 打印当前租户自建模板，其中恰有 1 个「已激活 + 正文 `{content}`」 |
| 2 | 发送接口可用 | CLI 输出 `accepted`（不再出现 `No endpoint`） |
| 3 | **请求字段集（待发布后验证）** | 若服务端返回参数校验错误（如提示缺少 `unitId` / `data`），说明 `/message/send` 需要文档示例之外的必填字段——把报错原文反馈给开发，在 `messageSendApi.ts` 的 `buildRequestBody` 补字段 |
| 4 | 钉钉实收 | 模板配置的接收人收到验收文案 |
| 5 | 桌面端端到端 | 见 §4.3 |

> **第 3 项是本次变更唯一未经验证的部分**：`/message/send` 的真实请求格式因线上未发布而无法实测，代码按接口文档示例的最小集（`messageTemplateId + source + variables`）编写。

---

## 0. 通道架构速览（验收前读这一段就够）

```
值守异常 → 诊断工作流 → sendAgentNotification（唯一通道）
                            → ① GET  /notification/customer/message/templates/list  查当前租户自建模板
                            → ② selectNotificationTemplate                          匹配：已激活 + 正文 {content}
                            → ③ sendMessage（依赖注入 token，直接 fetch）
                            → 平台网关 /notification/message/send
                            → apollo-push 服务 → 钉钉
```

> 历史通道说明：首期的群机器人 webhook 通道已于 2026-11-23 移除。若环境变量中仍残留
> `SMARTLINK_AGENT_NOTIFY_WEBHOOK_TYPE / _WEBHOOK_URL / _DINGTALK_SECRET`，应用启动会显式报错并给出迁移指引——验收前请先清理这三项。

关键设计（验收时会被反复验证）：

| 设计点 | 一句话 | 验证手段 |
|---|---|---|
| 主进程不续期 | Token 过期时通知归 failed（未发送），绝不拿 refresh_token 续期 | 阶段 2 场景 E、阶段 3 步骤 5 |
| 状态三态 | accepted=受理 / failed=明确拒绝 / unknown=结果未知（超时或 5xx） | 阶段 2 场景 B/D、阶段 3 步骤 6 |
| 模板不唯一即失败 | 命中 0 个或多个模板都归 failed，不猜、不取第一个 | 阶段 2 场景 F、G |
| 雪花 ID 字符串透传 | 模板 ID 超过 JS 安全整数，经 Number 会失真成另一个 ID | 单测已覆盖 |
| 敏感负载不落日志 | 请求体（接收人、通知全文）不进入会持久化上传的日志通道 | 阶段 3 步骤 4 |
| 去重窗口 | 同一异常短时间重复发生只通知一次（含 unknown） | 阶段 3 步骤 3 |

---

## 1. 验收前置物（缺一项则阻塞，先向服务方/运维索取）

| # | 前置物 | 来源 | 验收检查点 |
|---|---|---|---|
| 1 | 网关地址 | **无需新增**：生产链路复用桌面端登录态里的 `platformBaseUrl`（优先会话保存值，兜底 `SMARTLINK_PLATFORM_BASE_URL`）。仅验收 CLI 需要在 `--base-url` 里填这同一个地址 | 与桌面端登录地址一致即可 |
| 2 | `/message/send` 已发布到目标网关 | 服务方部署（2026-12-08：bridgex 上尚未发布） | CLI 报 `No endpoint POST /message/send.` 即未发布 |
| 3 | 测试模板 | 服务方或租户在推送服务侧创建**当前租户的自建模板**：渠道绑定**钉钉**，正文配置单变量 `{content}`，状态激活（status = A） | `--list-templates` 能看到，且恰有 1 个匹配 |
| 4 | 接收人 | 钉钉 userId 若干（可选：也可只配在模板侧） | 用测试群/测试人，避免打扰真实值班 |
| 5 | 登录态 | 桌面端完成一次正常登录 | 阶段 2/3 都需要 |

> 模板正文在服务端的存储形态是 `{content}`（不带 `$`）；`${content}` 是文档里模板引擎的变量引用写法。
> 建议另用「消息记录列表」（`GET /notification/message/records`）核对落库。

---

## 2. 阶段一：本地自动化（已就绪，验收时复核）

```bash
npm run lint   # 类型检查
npm test       # 全量用例
```

已覆盖（无需人工重验）：错误码映射、成功码 200/0/0000、HTTP 4xx→failed / 5xx→unknown、雪花 ID 字符串透传、401 只发一次请求、登录态缺失归 failed、空文案与超长守卫、模板匹配（唯一命中 / 未激活 / 正文不符 / 命中多个 / 真实存储形态回归）、模板正文 Base64 解码、模板查询失败不发发送请求、工作流异常消化、requestId 透传。

---

## 3. 阶段二：CLI 单发验收（核心环节，待发布后执行）

### 3.1 准备登录态

Access Token 有效期以网关下发为准（dev 约 60~120 秒；bridgex 实测约 16 小时），**复制后尽快跑**：

1. 打开已登录的桌面端，DevTools（`Ctrl+Shift+I`）→ Application → Local Storage
2. 找到键 `smartlink.platform.tokens`，复制其中 `accessToken` 字段的值
3. 顺手记下 `platformBaseUrl`（若与已知网关一致可省）

### 3.2 运行验收 CLI

模板 ID 不再需要传：CLI 与客户端走同一条路径——查当前租户的自建模板并自动匹配。

```bash
npx vite-node scripts/verifyApolloPushCli.ts \
  --token <粘贴 accessToken> \
  --base-url <网关地址>
```

可选参数：`--list-templates` 只查询并打印模板；`--no-send` 打印将使用的模板但不真实发送；`--text "自定义全文"` 覆盖默认文案；`--receiver <钉钉userId>` 显式指定接收人（覆盖模板兜底）。

### 3.3 通过标准（场景 A 必须全过，B–G 各验一次失败归类）

| 场景 | 操作 | 预期 |
|---|---|---|
| **A. 正常发送（不传 receivers）** | 上方命令原样执行 | CLI 输出 `accepted`（detail 含 `VERIFY-MANUAL-` 前缀的 X-Request-ID）；**模板配置的接收人在钉钉工作通知收到消息**；推送服务消息记录页可查到该条且状态已投递 |
| **B. 接口未发布** | 对未部署 `/message/send` 的网关执行 | `failed`，detail 含 `HTTP 404` 与 `No endpoint POST /message/send.` |
| **C. 无可用模板** | 租户没有「已激活 + 正文 `{content}`」的自建模板 | `failed`，detail 含 `未找到可用的值守通知模板`；**不发发送请求** |
| **D. 模板不唯一** | 租户有两个已激活且正文含 `{content}` 的自建模板 | `failed`，detail 含 `值守通知模板不唯一` 并列出候选 ID |
| **E. Token 过期** | 复制 token 后等其过期再跑 | 桌面端**不被登出**（主进程未续期的直接证据） |
| **F. 模板查询失败** | 模板列表接口不可用 | `failed`，detail 含 `消息模板查询失败` |
| **G. 模板业务拒绝** | 服务端拒绝发送（如模板被停用后又发送） | `failed`，detail 含业务错误码（1500030 等） |

> 场景 B–D、F、G 触发的失败都是「未发送」，不登记去重窗口，下次异常可再尝试——这与 unknown（结果未知）严格区分。

---

## 4. 阶段三：桌面端端到端验收

CLI 只证明传输层正确；本阶段验证分发器、工作流、去重与日志约束的真实接线。

### 4.1 配置

模板不再需要配置。通知只需一个开关：

```bash
# .env（或运维下发方式）：
SMARTLINK_AGENT_NOTIFY_ENABLED=true
# 接收人可选：不配置时走模板兜底接收人（推送服务台维护）；显式配置则覆盖模板
# SMARTLINK_AGENT_NOTIFY_RECEIVERS=<钉钉userId1>,<钉钉userId2>
# 同时确认以下已废弃配置均已删除，残留会启动报错：
#   旧的 webhook 三项（_WEBHOOK_TYPE / _WEBHOOK_URL / _DINGTALK_SECRET）
#   旧的模板两项（SMARTLINK_AGENT_NOTIFY_TEMPLATE_ID / _TEMPLATE_SOURCE）
```

配置错误会在启动时 fail-fast 报错（只报键名），先启动一次确认无报错。

### 4.2 触发真实异常

启动值守后人为制造一次搬单失败（最简单：让某渠道登录态失效，等待值守任务命中异常诊断路径）。

### 4.3 通过标准

| # | 检查点 | 方法 |
|---|---|---|
| 1 | 钉钉收到通知，全文含酒店名、渠道名、订单号、处理建议、`AG-YYYYMMDD-xxxx` 处理记录号 | 人工核对 |
| 2 | 追踪链完整：`AGENT_RUN_STARTED → … → notification(accepted) → AGENT_RUN_COMPLETED(notified)` | 日志检索 outcomeCode |
| 3 | 去重生效：同一异常短时间内再次发生，第二次被抑制（`suppressed_duplicate`），钉钉不轰炸 | 再触发一次同异常 |
| 4 | **敏感负载不落日志**：在日志存储/上传中搜索接收人 userId 与通知文案片段，应无结果 | 全文检索 |
| 5 | 断网或停推送服务后再触发：追踪 outcomeCode 为 `unknown`，日志如实记录「结果未知」，不伪装成功 | 拔网/停服重试 |
| 6 | 恢复网络后，窗口期外的下一次异常能正常送达（unknown 登记的窗口会过期，不永久静音） | 等待窗口过期 |
| 7 | 遗留配置检测：环境变量中故意留一个 `SMARTLINK_AGENT_NOTIFY_WEBHOOK_URL=任意值`，启动应显式报错指明通道已移除 | 启动验证 |
| 8 | 废弃模板配置检测：环境变量中故意留一个 `SMARTLINK_AGENT_NOTIFY_TEMPLATE_ID=任意值`，启动应显式报错指明模板已改为接口获取 | 启动验证 |
| 9 | 模板不唯一时告警可见：给租户再建一个「已激活 + 正文 `{content}`」的自建模板后触发异常，通知归 `notify_failed`，日志含「值守通知模板不唯一」及候选模板 ID | 推送服务台操作后触发 |

---

## 5. 验收记录模板

验收完成后填写并归档到本文件末尾或评审附件：

```
验收日期：
网关地址：（记录实际值与 SMARTLINK_PLATFORM_BASE_URL 是否一致）
/message/send 是否已发布到该网关：是/否
/message/send 真实请求字段集：与文档示例最小集一致 / 需补字段（列出）：
真实成功码形态：200 / 0 / 0000 / 其它
选定的值守通知模板 ID（CLI 输出）：
场景 A（正常发送）：通过/失败 —— CLI 输出摘录：
场景 B（接口未发布 → 404）：通过/失败
场景 C（无可用模板）：通过/失败
场景 D（模板不唯一）：通过/失败
场景 E（过期 token 不续期）：通过/失败 —— 桌面端是否保持登录：
场景 F（模板查询失败）：通过/失败
场景 G（模板业务拒绝）：通过/失败
端到端 9 项检查点：逐项 通过/失败
遗留配置清理（webhook 三项 + 模板两项）：已删除/未涉及
遗留问题：
验收人：
```

---

## 6. 已知边界与遗留确认项

- **`/message/send` 请求字段集未经实测（2026-12-08）**：该接口在生产网关 bridgex 上尚未发布，客户端按接口文档示例的最小集（`messageTemplateId + source + variables`，`receivers` 仅显式配置时携带）编写。文档示例里还出现过 `data`、`unitId`、`unitType`，是否必填未知；发布后若返回参数校验错误，按实测在 `messageSendApi.ts` 的 `buildRequestBody` 补字段。
- **成功码**：客户端兼容 `200 / 0 / 0000`；以场景 A 实际响应为准，如为其它形态需在 `ENVELOPE_SUCCESS_CODES` 中追加。
- **10 秒重复提交保护**：工作流自身不重试，正常验收碰不到；只有手工在 10 秒内用相同请求体重发才可能命中服务端拒绝（CLI 每次用新 X-Request-ID，不受影响）。
- **无服务端幂等**：重复告警完全依赖本地去重窗口（30 分钟聚合维度：渠道 + 订单 + 错误码），重启应用会清空窗口——重启后首轮异常可能重复通知，属已知行为。
- **CLI 的 token 是副本**：过期即失效，不影响桌面端自身会话；未来服务方提供机器账号时 CLI 无需改动。
- **receivers 缺省语义（2026-11-24 实测）**：不传/空数组 → 服务端回落模板配置的接收人；传了则逐元素校验非空白（空白元素 → 417）。客户端未配置接收人时不携带 `receivers` 字段。
- **模板匹配只认当前租户的自建模板（customer）**：系统模板（system）不参与匹配。租户需要自己的「异常通知」模板：渠道钉钉、正文 `{content}`、状态激活。
- **模板正文存储形态是 `{content}`**（2026-12-08 bridgex 实测，`msgContent` 为 Base64）；`${content}` 是文档里的变量引用写法，不是存储形态。
- **已知环境事实（2026-12-08）**：dev 与 bridgex 的值守通知模板 ID 不同；bridgex 租户 023190 的自建模板为 `2129872828183228417`「异常通知」（引用系统模板 `2125064063605657602`，接收人配置在系统模板上）。这些 ID 仅作排查参考，客户端不依赖。
