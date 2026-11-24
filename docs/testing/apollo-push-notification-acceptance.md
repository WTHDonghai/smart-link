# apollo-push 通知通道验收指南

> 适用版本：Smart-Link 2.1.6（feat 未提交工作区）
> 功能：值守异常通知的 apollo-push 通道（经文旅平台网关调 `POST /notification/message-sends`，钉钉渠道，单变量文本模板）
> 依据：《手工发送通知接口调用说明》（apollo-push）、`docs/architecture/llm-agent-integration-design.md` §8.2

---

## 0. 通道架构速览（验收前读这一段就够）

```
值守异常 → 诊断工作流 → sendAgentNotification（唯一通道）
                            → sendMessage（依赖注入 token，直接 fetch）
                            → 平台网关 /notification/message-sends
                            → apollo-push 服务 → 钉钉
```

> 历史通道说明：首期的群机器人 webhook 通道已于 2026-11-23 移除。若环境变量中仍残留
> `SMARTLINK_AGENT_NOTIFY_WEBHOOK_TYPE / _WEBHOOK_URL / _DINGTALK_SECRET`，应用启动会显式报错并给出迁移指引——验收前请先清理这三项。

关键设计（验收时会被反复验证）：

| 设计点 | 一句话 | 验证手段 |
|---|---|---|
| 主进程不续期 | Token 过期时通知归 failed（未发送），绝不拿 refresh_token 续期 | 阶段 2 场景 E、阶段 3 步骤 5 |
| 状态三态 | accepted=受理 / failed=明确拒绝 / unknown=结果未知（超时或 5xx） | 阶段 2 场景 B/D、阶段 3 步骤 6 |
| 雪花 ID 字符串透传 | 模板 ID 超过 JS 安全整数，经 Number 会失真成另一个 ID | 单测已覆盖；真实 ID 由阶段 2 场景 A 验证 |
| 敏感负载不落日志 | 请求体（接收人、通知全文）不进入会持久化上传的日志通道 | 阶段 3 步骤 4 |
| 去重窗口 | 同一异常短时间重复发生只通知一次（含 unknown） | 阶段 3 步骤 3 |

---

## 1. 验收前置物（缺一项则阻塞，先向服务方/运维索取）

| # | 前置物 | 来源 | 验收检查点 |
|---|---|---|---|
| 1 | 网关地址 | **无需新增**：生产链路复用桌面端登录态里的 `platformBaseUrl`（优先会话保存值，兜底 `SMARTLINK_PLATFORM_BASE_URL`）。仅验收 CLI 需要在 `--base-url` 里填这同一个地址 | 与桌面端登录地址一致即可 |
| 2 | `/message-sends` 对外路径 | ~~服务方确认~~ **已确认（2026-11-24）**：网关需带 notification 模块前缀，完整路径 `/notification/message-sends`（网关剥前缀后转发 apollo-push）；`MESSAGE_SEND_PATH` 已按此更新 | dev 网关已实测路由+鉴权通 |
| 3 | 测试模板 | 服务方在推送服务侧创建：渠道绑定**钉钉**，正文配置单变量 `${content}`，状态激活（status = A） | 记下 `messageTemplateId`（雪花 ID）与来源（`system`/`customer`）；**模板需配置接收人**（接收人环境变量不配置时靠它兜底） |
| 4 | 接收人 | 钉钉 userId 若干（可选：也可只配在模板侧） | 用测试群/测试人，避免打扰真实值班 |
| 5 | 登录态 | 桌面端完成一次正常登录 | 阶段 2/3 都需要 |

> 建议另用 Apifox 的「消息记录列表」（`GET /messageRecords`）核对落库，该接口在 apollo-push-admin 项目中已存在。

---

## 2. 阶段一：本地自动化（已就绪，验收时复核）

```bash
npm run lint   # 类型检查（仅剩既有 fake-indexeddb 缺依赖报错，与本功能无关，可忽略）
npm test       # 全量 1940 用例通过；唯一失败文件为上述既有问题
```

已覆盖（无需人工重验）：错误码映射、成功码 200/0/0000、HTTP 4xx→failed / 5xx→unknown、雪花 ID 字符串透传、401 只发一次请求、登录态缺失归 failed、空文案与超长守卫、工作流异常消化、requestId 透传。

---

## 3. 阶段二：CLI 单发验收（核心环节）

### 3.1 准备登录态

Access Token 有效期约 60 秒，**复制后立刻跑，一气呵成**：

1. 打开已登录的桌面端，DevTools（`Ctrl+Shift+I`）→ Application → Local Storage
2. 找到键 `smartlink.platform.tokens`，复制其中 `accessToken` 字段的值
3. 顺手记下 `platformBaseUrl`（若与已知网关一致可省）

### 3.2 运行验收 CLI

场景 A 按服务端当前契约（receivers 非必填，缺省回落模板配置的接收人）执行，**不传 receiver**：

```bash
npx vite-node scripts/verifyApolloPushCli.ts \
  --token <粘贴 accessToken> \
  --base-url <网关地址> \
  --template-id <服务方给的模板ID> \
  --source customer
```

可选参数：`--text "自定义全文"` 覆盖默认文案；`--no-send` 只校验参数不真实发送；显式指定接收人可加 `--receiver <钉钉userId>`（客户端仍支持本地必填校验语义，显式传参覆盖模板兜底）。

> CLI 与客户端均已支持 receivers 缺省语义（空数组透传，服务端回落模板配置的接收人，2026-11-24 实测受理）；空白元素仍本地先行拦截（与服务端 417 行为一致）。

### 3.3 通过标准（场景 A 必须全过，B–E 各验一次失败归类）

| 场景 | 操作 | 预期 |
|---|---|---|
| **A. 正常发送（不传 receivers）** | 上方命令原样执行 | CLI 输出 `accepted`（detail 含 `VERIFY-MANUAL-` 前缀的 X-Request-ID）；**模板配置的接收人在钉钉工作通知收到消息**，内容为模板渲染后的验收文案；推送服务消息记录页可查到该条且状态已投递 |
| **B. 模板不存在** | `--template-id` 改成 `1`（合法格式但不存在） | `failed`，detail 含 `1500006` |
| **C. 模板未激活** | 服务方把模板停用后再跑场景 A | `failed`，detail 含 `1500030` |
| **D. 缺变量/非法来源** | `--source system` + customer 模板（或反之） | `failed`，detail 含 `1500031`（本地模板 `2125064379419971586` 用 system 来源即可复现） |
| **E. Token 过期** | 复制 token 后等 60 秒以上再跑 | `failed`，detail 为「平台授权缺失或已过期…未发送」；**不得是 unknown**；桌面端**不被登出**（主进程未续期的直接证据） |

> 场景 B–D 触发的失败是服务端明确拒绝，不产生发送——这正是三态契约里 failed 的定义，与 unknown（结果未知）严格区分。

---

## 4. 阶段三：桌面端端到端验收

CLI 只证明传输层正确；本阶段验证分发器、工作流、去重与日志约束的真实接线。

### 4.1 配置

```bash
# .env（或运维下发方式）追加：
SMARTLINK_AGENT_NOTIFY_ENABLED=true
SMARTLINK_AGENT_NOTIFY_TEMPLATE_ID=<模板ID>
SMARTLINK_AGENT_NOTIFY_TEMPLATE_SOURCE=customer
# 接收人可选：不配置时走模板兜底接收人（推送服务台维护）；显式配置则覆盖模板
# SMARTLINK_AGENT_NOTIFY_RECEIVERS=<钉钉userId1>,<钉钉userId2>
# 同时确认旧的 webhook 三项（_WEBHOOK_TYPE / _WEBHOOK_URL / _DINGTALK_SECRET）已删除，残留会启动报错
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

---

## 5. 验收记录模板

验收完成后填写并归档到本文件末尾或评审附件：

```
验收日期：
网关地址：（记录实际值与 SMARTLINK_PLATFORM_BASE_URL 是否一致）
/message-sends 是否带前缀：是（2026-11-24 确认为 /notification 前缀，MESSAGE_SEND_PATH 已更新）
真实成功码形态：200 / 0 / 0000 / 其它
场景 A（正常发送）：通过/失败 —— CLI 输出摘录：
场景 B（1500006）：通过/失败
场景 C（1500030）：通过/失败（如服务方配合）
场景 D（1500031）：通过/失败
场景 E（过期 token 不续期）：通过/失败 —— 桌面端是否保持登录：
端到端 7 项检查点：逐项 通过/失败
遗留 webhook 配置清理：已删除/未涉及
遗留问题：
验收人：
```

---

## 6. 已知边界与遗留确认项

- **成功码**：客户端兼容 `200 / 0 / 0000`；apollo-push 文档只写了 200，以场景 A 实际响应为准，如为其它形态需在 `SUCCESS_ENVELOPE_CODES` 中追加。
- **10 秒重复提交保护**：工作流自身不重试，正常验收碰不到；只有手工在 10 秒内用相同请求体重发才可能命中服务端拒绝（CLI 每次用新 X-Request-ID，不受影响）。
- **无服务端幂等**：重复告警完全依赖本地去重窗口（30 分钟聚合维度：渠道 + 订单 + 错误码），重启应用会清空窗口——重启后首轮异常可能重复通知，属已知行为。
- **CLI 的 token 是副本**：过期即失效，不影响桌面端自身会话；未来服务方提供机器账号时 CLI 无需改动。
- **服务端 receivers 已改非必填（2026-11-24 实测）**：不传/空数组 → `data:true`（回落到模板配置的接收人）；传了则逐元素校验非空白（空白元素 → 417）。本客户端仍按文档原契约（必填）保持本地 Fail-Fast 校验——接收人显式配置在环境变量，优于散落在推送服务模板配置里；若服务方正式更新接口文档，再评估是否放宽。
- **联调模板事实（dev 环境）**：验收模板 `2125064379419971586` 来源为 **customer**（租户自建表，与 system 主键独立，`SMARTLINK_AGENT_NOTIFY_TEMPLATE_SOURCE=customer`）；正文为单变量 `${content}`；框架参数校验失败返回 **code=417**（非文档第 6 节的业务码 1500019），客户端错误码映射已补。
