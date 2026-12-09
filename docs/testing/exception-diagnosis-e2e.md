# 值守异常诊断 → 钉钉通知：端到端测试流程

> 适用版本：Smart-Link 2.1.6（feat 未提交工作区）
> 被测链路：值守任务失败 → 事件捕获（页面观察）→ 资格过滤 → 诊断（LLM/模板兜底）→ 去重 → apollo-push 通知 → 钉钉
> 依据：`docs/architecture/llm-agent-integration-design.md` §7/§8.2、`docs/testing/apollo-push-notification-acceptance.md`（通知通道细节验收）
> 配套脚本：`scripts/verifyApolloPushCli.ts`（传输层单发验收）

---

## 链路总览

```
值守任务失败（dutyOrchestrationEngine 回执前缝隙）
  ├─ ① 同步页面观察（现场仍完好时采集浮层证据）
  ├─ ② 回执照常提交（SUCCESS/FAIL 契约不变，诊断走异步旁路）
  └─ ③ 异步诊断工作流（exceptionDiagnosisWorkflow）
        ├─ 资格过滤：9 种配置/契约类错误码 skip（不告警）
        ├─ 诊断：LLM 结构化结论，不可用/不合规 → 确定性模板（analysisUnavailable=true，照发）
        ├─ 去重：渠道+订单+错误码，30 分钟窗口内重复 → suppressed
        └─ 发送：apollo-push → 钉钉
              ├─ ① GET /notification/customer/message/templates/list（查当前租户自建模板）
              ├─ ② 匹配「已激活 + 正文 {content}」；命中 0 个或多个 → failed（不猜）
              └─ ③ POST /notification/message/send
                 ├─ accepted → 登记去重窗口
                 ├─ failed   → 不登记（下次可再报）
                 └─ unknown  → 登记窗口（防轰炸，窗口过期后可再报）
```

---

## 阶段 0：前置物清单（缺一项先解决，勿带病测试）

| # | 前置物 | 来源/要求 | 验收检查点 |
|---|---|---|---|
| 1 | 已激活钉钉模板 | 推送服务侧创建**当前租户的自建模板**：渠道绑**钉钉**、正文单变量 `{content}`、status=A；租户下这样的模板只能有 1 个（多了客户端会报「模板不唯一」并拒绝发送） | 模板 ID 不需要记：客户端发送前自动查询并匹配（2026-12-08 起） |
| 1b | `/notification/message/send` 已发布到目标网关 | 服务方部署（2026-12-08：生产网关 bridgex 上尚未发布） | CLI 报 `No endpoint POST /message/send.` 即未发布 |
| 2 | 接收人钉钉 userId | 测试群/测试人 1-2 个 | 避免打扰真实值班 |
| 3 | 租户 AI 配置已下发 | 平台侧：baseUrl/apiKey/model、enabled=true、diagnosisModel 可用 | 需要测 LLM 诊断路径；缺失则只能测模板兜底路径（也要测） |
| 4 | 桌面端登录态 | 正常登录一次 | Token 约 60 秒有效，主进程不续期，渲染进程负责续期 |
| 5 | 值守环境 | 至少一个渠道（美团/抖音）可登录领单 | 用于制造真实失败 |
| 6 | 已废弃配置已删除 | 旧 webhook 三项 `SMARTLINK_AGENT_NOTIFY_WEBHOOK_TYPE/_WEBHOOK_URL/_DINGTALK_SECRET`；旧模板两项 `SMARTLINK_AGENT_NOTIFY_TEMPLATE_ID/_TEMPLATE_SOURCE` | 残留会启动报错（这也是检查点 1 的测试项） |

---

## 阶段 1：本地自动化回归（测试前先跑）

```bash
npm run lint   # 类型检查
npm test       # 全量用例
```

预期全绿。任何失败先解决再进入阶段 2。

---

## 阶段 2：CLI 传输层单发验收（先证明"路通"）

详细步骤与场景表见 `docs/testing/apollo-push-notification-acceptance.md` §3，此处仅列大纲：

1. 从已登录桌面端 localStorage（`smartlink.platform.tokens`）复制 accessToken，复制后尽快跑（有效期以网关下发为准：dev 约 60 秒，bridgex 实测约 16 小时）；
2. 运行 `scripts/verifyApolloPushCli.ts --list-templates` 确认租户下恰有 1 个匹配的模板；
3. 运行 `scripts/verifyApolloPushCli.ts` 正常发送（场景 A）→ `accepted`，钉钉收到文案；
4. 依次验证失败归类：接口未发布（HTTP 404）、无可用模板、模板不唯一、过期 token（failed 而非 unknown，桌面端不被登出）。

> 本阶段全过才继续。传输层不通时，阶段 4 的所有失败都无从归因。

---

## 阶段 3：桌面端接线验收（证明"开关与配置正确接上"）

### 3.1 配置环境变量并启动

```bash
# .env 追加：
SMARTLINK_AGENT_EXCEPTION_RECOVERY_ENABLED=true
SMARTLINK_AGENT_NOTIFY_ENABLED=true
# 模板不配置：发送前自动从推送服务查询当前租户的自建模板并匹配（2026-12-08 起）
# 接收人可选：不配置时走模板兜底接收人；显式配置则覆盖模板
# SMARTLINK_AGENT_NOTIFY_RECEIVERS=<钉钉userId1>,<钉钉userId2>
# 确认已废弃配置均已删除（残留会启动报错）：
#   旧 webhook 三项（_WEBHOOK_TYPE/_WEBHOOK_URL/_DINGTALK_SECRET）
#   旧模板两项（SMARTLINK_AGENT_NOTIFY_TEMPLATE_ID / _TEMPLATE_SOURCE）
```

### 3.2 检查点

| # | 检查点 | 操作 | 预期 |
|---|---|---|---|
| 1 | 配置 fail-fast | 故意保留已废弃的 `SMARTLINK_AGENT_NOTIFY_TEMPLATE_ID` 启动 | 启动报错，指明该键已失效、模板改为接口获取，**不静默** |
| 2 | 遗留配置检测 | 环境变量留 `SMARTLINK_AGENT_NOTIFY_WEBHOOK_URL=任意值` 启动 | 显式报错指明通道已移除 |
| 3 | 能力查询 | 启动后在 DevTools console 执行 `window.host.getAgentCapabilities()`（或经前端设置页观察） | `exceptionRecoveryEnabled=true`；远端 AI enabled=false 时它应为 false |
| 4 | 零开销确认 | 不设 `SMARTLINK_AGENT_EXCEPTION_RECOVERY_ENABLED` 启动，触发任务失败 | 无诊断事件产生，任务回执照常 |

---

## 阶段 4：端到端全链路验收（核心环节）

### 4.1 触发真实异常

启动值守，人为制造一次**任务执行失败**。可行手段（按易难度排序）：

1. **登录态失效**：让某渠道在渠道后台被登出（或改动会话数据），值守领单后执行必失败；
2. **风控/验证码**：低概率，遇到即抓住验证 `RISK_VERIFICATION_REQUIRED` 模板；
3. **拔网线**：制造网络层失败（注意：这同时会打断通知发送，用于测 unknown 路径而非诊断本身）。

### 4.2 通过标准（逐项核对）

| # | 检查点 | 方法 | 预期 |
|---|---|---|---|
| 1 | 钉钉收到通知 | 人工核对 | 全文含酒店名、渠道名、订单号、处理建议、`AG-YYYYMMDD-xxxx` 记录号 |
| 2 | 诊断结论质量 | 核对文案中的「已观察事实」 | LLM 路径：事实与页面现场一致；模板路径：summary 与错误码模板一致，且文案含「自动分析暂不可用」 |
| 3 | 追踪链完整 | 日志检索 `AGENT_RUN_STARTED` / `notification` / `AGENT_RUN_COMPLETED` | `started → snapshot → model → decision → notification(accepted) → completed(notified)` 完整有序 |
| 4 | 去重生效 | 同一异常短时间再次触发 | 第二次 `suppressed_duplicate`，钉钉不轰炸 |
| 5 | 敏感负载不落日志 | 日志存储中全文检索接收人 userId、通知文案片段 | 应无结果（请求体不进日志通道） |
| 6 | unknown 归类 | 拔网线/停推送服务后触发 | 追踪 outcomeCode=`unknown`，日志如实记录「结果未知」，不伪装成功 |
| 7 | 窗口恢复 | 等 30 分钟窗口过期后再触发同异常 | 能再次正常送达（unknown 登记的窗口会过期，不永久静音） |
| 8 | 回执照常 | 任一诊断发生时核对任务回执 | 任务的 SUCCESS/FAIL 回执与未接诊断时一致（诊断旁路不改变主流程契约） |

### 4.3 模板兜底路径（AI 配置异常专项）

| # | 操作 | 预期 |
|---|---|---|
| 1 | 平台侧把租户 AI 配置 `enabled=false`（或下线 AI 配置），触发异常 | 通知照发，summary 为错误码模板文案，文案含「自动分析暂不可用」；日志含「AI 配置不可用，本次退回确定性模板告警」 |
| 2 | diagnosisModel 名非法（下发 extras 配错误模型名） | 同上走模板路径，追踪 `model(failed)` 事件带 WARN |
| 3 | 恢复 AI 配置后再触发 | LLM 结论恢复（文案含「已观察事实」而非模板说明） |

### 4.4 去重窗口行为专项

> 去重键 = 渠道 + 订单 + 错误码；窗口 30 分钟（`DEFAULT_NOTIFY_DEDUP_WINDOW_MS`）

| # | 操作 | 预期 |
|---|---|---|
| 1 | 同渠道同订单同错误码 30 分钟内第二次发生 | suppressed，钉钉静默 |
| 2 | 同渠道**不同订单**同错误码 | **正常通知**（去重键含订单号，不同订单是不同键） |
| 3 | 同订单**不同错误码** | **正常通知**（错误码不同是不同键） |
| 4 | accepted 后 30 分钟窗口过期，再触发 | 正常通知 |
| 5 | 重启应用后触发同异常 | **正常通知**（窗口是内存态，重启清空——已知行为，见验收文档 §6） |

---

## 阶段 5：验收记录

```
验收日期：
/message/send 是否已发布到目标网关：是/否
选定的值守通知模板 ID（CLI 输出）/ 接收人：（记录实际值）
租户 AI 配置 enabled / diagnosisModel：（记录实际值）
阶段 2 CLI 场景：A__/B__/C__/D__/E__（通过/失败，场景定义见 apollo-push-notification-acceptance.md §3.3）
阶段 3 四检查点：1__/2__/3__/4__
阶段 4.2 八检查点：1__/2__/3__/4__/5__/6__/7__/8__
阶段 4.3 模板兜底三场景：1__/2__/3__
阶段 4.4 去重五场景：1__/2__/3__/4__/5__
遗留问题：
验收人：
```

---

## 已知边界（测试时别误判为缺陷）

- **去重窗口是内存态**：重启清空，重启后首轮异常会重复通知——设计如此（见 apollo-push 验收文档 §6）；
- **诊断不执行页面动作**：只诊断、只通知，弹窗自动关闭属 P4 范围——验收时若页面浮层仍在，属预期；
- **主进程不续期 Token**：Token 同步间隙内通知会如实 failed（「平台授权缺失或已过期」），桌面端自身登录不受影响——预期行为，不是 bug；
- **CLI token 是副本**：过期即失效，不影响桌面端会话；
- **10 秒重复提交保护**：工作流不重试，验收碰不到；只有手工 10 秒内同请求体重发才命中服务端拒绝。
