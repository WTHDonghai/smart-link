# Smart-Link 架构设计与工程技术文档索引 (Documentation Index)

> 本目录集中维护 Smart-Link 系统的系统级架构设计规范、核心业务流转契约与工程治理指南。
> 所有参与本项目的开发者与 AI Agents 在新增特性、重构模块或编写代码前，必须先查阅并遵循相关设计文档。

---

## 📚 核心设计与架构文档

### 1. 桌面原生运行时与工程架构
- **文档路径**：[`docs/architecture/electron-runtime-architecture.md`](../docs/architecture/electron-runtime-architecture.md)
- **核心内容**：
  - **Electron-Only 进程拓扑**：Main 进程、Preload 脚本、Renderer 沙箱的分层职责与通信拓扑。
  - **安全隔离与 IPC 契约**：`window.host` 挂载标准、`DesktopOperationResult` 强类型响应规范与通道命名约束。
  - **唯一日志数据源流水线**：主进程日志暂存 (`pendingMainLogs`)、实时推送与渲染层 Redux + IndexedDB (`SmartLink_LogDB`) 唯一持久化机制。
  - **生命周期与安全纵深防御**：单实例互斥锁 (`SingleInstanceLock`)、导航拦截 (`will-navigate`)、CSP 与优雅清退 (`teardownApplicationResources`)。

### 2. 全栈统一采集与值守架构
- **文档路径**：[`docs/architecture/unified-crawler-and-duty-architecture.md`](../docs/architecture/unified-crawler-and-duty-architecture.md)
- **核心内容**：
  - **五层同心圆原生架构**：表现层、状态层、服务与网关层、预加载层、主进程自动化引擎层。
  - **端层职责与命名刚性契约**：严格区分 `*Api.ts`（前端网络请求）与 `*Bridge.ts`（桌面 IPC 网关），彻底杜绝跨层同名冲突。
  - **全链路渠道标识归一化**：大写 `channelCode`（`MEITUAN`, `DOUYIN`, `CTRIP` 等）统一规范。
  - **浏览器会话与反爬规避**：按渠道独立持久化 Profile、物理锁自动清理、Stealth 反爬指纹伪造与 HUD 视觉指示器。

### 3. 订单值守业务流程与流转契约
- **文档路径**：[`docs/architecture/order-guardian-design.md`](../docs/architecture/order-guardian-design.md)
- **核心内容**：
  - **业务双重视角流程图**：渠道值守控制（IPC 驱动）与文旅中台订单运维（REST 驱动）全景流转。
  - **订单操作状态矩阵**：`FAILED`（编辑/导入/删除）、`SUCCESS`（取消）、`PENDING` / `IMPORTING` / `CANCEL`（禁用）状态机规则。
  - **关键数据与报文契约**：实际状态上报 (`POST /toolbox/actual-state/report`) 与任务回执 (`PUT /toolbox/tasks/:id/result`) 强契约定义。

### 3a. 订单值守 · 产品采集映射 · 备注模板 技术说明
- **文档路径**：[`architecture/duty-product-mapping-remark-template-tech-notes.md`](architecture/duty-product-mapping-remark-template-tech-notes.md)
- **文档状态**：技术说明，以 `main` @ `3122cb0`（v2.1.7）代码为准核对
- **核心内容**：
  - **订单值守全流程**：启动检查 → 执行器与工位心跳 → 认领循环 → 单任务处理（前置校验、四种执行路径、下游派发、回执）→ 弹窗处置与异常诊断 → 停止与自恢复，附错误码速查、时序参数与中台接口一览。
  - **产品采集映射**：接口拦截采集、与平台映射合并、大模型智能匹配的输入/校验/代码评级/草稿回填规则与规模上限。
  - **备注模板**：模板语法、协议 Schema 与变量来源、入单时的渲染与回退。
  - **现状说明（非功能承诺）**：风控命中不自动置 `DEGRADED`、`manualVerificationRequired` 未被置位、「管理协议字段」不进入入单链路、抖音订单号在列表采集与详情清洗两处规则不同，均已在代码中核对，详见文档 §2.9.2、§2.9.1、§4.5。
  - **依据范围**：两份文档只描述本仓库（客户端）行为。中台一侧的行为（任务是否重派、巡检派发周期、如何依据产品映射落 PMS 等）不在本仓库内：技术说明标注「中台侧，未核实」，会议简版写作「由中台决定」/「未核实」。
- **会议用简版**：[`architecture/duty-product-mapping-remark-template-briefing.md`](architecture/duty-product-mapping-remark-template-briefing.md)——面向非开发读者的功能说明，不含错误码、时序参数与代码路径；§9 列出 4 项待决策的现状问题（风控后面板状态、人工验证提示、协议字段入口定位、抖音订单号规则）。

### 4. 美团订单采集、详情抓取与确认号回填技术方案
- **文档路径**：[`docs/architecture/meituan-order-collection-trust-plan.md`](../docs/architecture/meituan-order-collection-trust-plan.md)
- **文档状态**：生产级架构基线（v2.2.0 已全面实施并完成子模块解耦重构）
- **核心内容**：
  - **权威网络响应为唯一数据源**：列表与详情 100% 来源于接口 JSON 响应，DOM 仅作交互与就绪断言，零 DOM 业务数据拼接（Fail-Fast）。
  - **公共基类下沉 + 领域子模块解耦门面架构**：`BaseChannelDutyRunner` 统一抽象 session 与单页面任务互斥锁；美团渠道解耦为卡片定位、列表收集、详情嗅探、业务执行、风控防卫与纯函数解析等子模块，由 `MeituanDutyRunner` 门面统一对外委派。
  - **Master-Detail 左右双栏联动与 MTD 模态回填**：左侧卡片点击即激活，头部「接受」弹出模态弹窗严格执行四步录入（防覆盖校验、模拟打字、读回校验、提交或演练取消）。
  - **请求合并与防抖等待补偿**：在途 Promise 复用门禁位于互斥锁之前，`performance.now()` 高精度时钟补齐防抖差额，杜绝误报 `VERIFIED_EMPTY`。
  - **重试透传与边缘触发 Toast**：全链路结构化异常透传 `retryable: false` 杜绝无效重推，渲染层边缘触发避免 Toast 轰炸。


### 5. 美团商家后台（E-booking）DOM 结构与自动化交互参考规范
- **文档路径**：[`docs/architecture/meituan-ebooking-dom-and-interaction-spec.md`](../docs/architecture/meituan-ebooking-dom-and-interaction-spec.md)
- **文档状态**：实测权威规范（生产实测取证与反思基准）
- **核心内容**：
  - **Master-Detail 左右双栏拓扑**：左侧卡片流与右侧详情面板，彻底破除弹窗模态对话框（Modal）与表格操作列伪脑补。
  - **无“详情”按钮事实**：卡片自身即整体可点击项，禁止查找不存在的 `detailBtn`，消除 800ms 无效等待。
  - **敏感信息解密标准**：姓名解密（DOM 结构 + MTD 确认弹窗）与智能跳过电话解密（规避 1 秒双重敏感解密风控）。
  - **接单“接受”按钮定位标准**：基于 `.detail-header .btn-wrap .btn-container button.mtd-btn.op-btn.mtd-btn-primary` 结构与主要操作样式精准定位，禁止裸文本匹配。
  - **自动化操作速查对照表**：详细比对错误脑补与规范标准实现。

---

### 6. LLM Agent 产品采集映射、异常处置与执行追踪
- **文档路径**：[`architecture/llm-agent-integration-design.md`](architecture/llm-agent-integration-design.md)
- **文档状态**：设计提案，待评审，尚未实施
- **核心内容**：
  - 产品采集后自动填写 PMS 房型、房价码、预订类型，附带置信度评级，保留人工修改与现有保存流程。
  - 轻量模型客户端、Alibaba Page Agent、Browser Use、AI SDK 与自行实现的取舍，以及 Electron 和附加运行时的版本约束。
  - 搬单异常诊断、同一 Playwright 页面上的受限弹窗关闭、恢复验证与消息推送。
  - 遵循 IndexedDB 唯一日志源的执行追踪、关键持久化确认、时间线、取消与中断处理。
- **选型依据**：[`research/llm-agent-framework-research-2026-10-15.md`](research/llm-agent-framework-research-2026-10-15.md)
- **Page Agent 补充评估**：[`research/alibaba-page-agent-evaluation-2026-10-15.md`](research/alibaba-page-agent-evaluation-2026-10-15.md)
- **Browser Use 对比评估**：[`research/browser-use-evaluation-2026-10-15.md`](research/browser-use-evaluation-2026-10-15.md)
- **产品身份键决策（P0-①）**：[`research/agent-identity-key-decision-2026-11-02.md`](research/agent-identity-key-decision-2026-11-02.md)
- **浏览器 Agent 选型决策（P0-②）**：[`research/browser-use-selection-decision-2026-11-02.md`](research/browser-use-selection-decision-2026-11-02.md)（选定 Browser Use，Python 主库 worker 路线）
- **实施进度**：P1 追踪基础已落地；P0 全部决策完成；模型配置与消息通知已预留（环境变量手工配置）；P2a+b 产品自动映射全链路已落地；**P3 异常诊断与通知已落地**：引擎异常捕获缝隙（`registerIncidentHandler`，回执前采集、诊断旁路、SUCCESS/FAIL 契约不变）、只读页面观察器 `dutyPageObserver`（浮层/文本/跨域容错/证据脱敏）、诊断工作流 `exceptionDiagnosisWorkflow`（单次结构化模型调用 + 契约校验 + 确定性模板兑底 analysisUnavailable 如实标记）、通知去重器（渠道+订单+错误码+30 分钟窗口聚合，unknown 也登记防轰炸）、完整追踪事件链（含通知状态）。P4 首期弹窗处置恢复链已落地（白名单公告类关闭+验证+仅重试一次，风控/验证码零动作，动作意图先落库确认，`dutyDialogRecovery` + `dialogActionPolicy`，验收基线六用例全绿）。恢复链已接入美团/抖音 Runner 的订单详情查看步骤（读步骤安全重试；确认/取消类提交步骤有意不接，防双提交）。待办：采集列表刷新步骤接入、Browser Use worker POC（未知弹窗语义处置）、真实脱敏样本评估（设计 13.2/13.3 发布门槛）。

---

## 🌐 渠道专项接入规范与调研文档 (Channel Integrations)

集中维护各 OTA 渠道的后台调研、网络接口契约、DOM 拓扑定位规范与脱敏样本：
- **渠道接入索引总览**：[`channels/README.md`](../docs/channels/README.md)
- **标准化调研模板**：[`channels/_template/`](../docs/channels/_template/)
- **美团（MEITUAN）接入规范与实例文档**：
  - [美团概况与运行环境规范](../docs/channels/meituan/01-survey-and-overview.md) (`01-survey-and-overview.md`)
  - [美团订单网络接口与契约规范](../docs/channels/meituan/02-order-api-spec.md) (`02-order-api-spec.md`)
  - [美团 DOM 拓扑与自动化交互规范](../docs/channels/meituan/03-dom-interaction-spec.md) (`03-dom-interaction-spec.md`)
  - [美团真实脱敏报文样例库](../docs/channels/meituan/samples/) (`samples/`)

---

## 🏛️ 项目最高治理准则
- **开发与 AI 协同治理规范**：[`AGENTS.md`](../AGENTS.md)
  - 规定了本项目的架构分层、技术栈标准、设计系统、Fail-Fast 刚性红线、诚实测试准则与极简设计原则。

