# 美团订单采集、详情抓取与确认号回填技术方案 (Meituan Order Guardian Architecture Specification)

> **版本**：2.2.0 (Production Architecture Baseline - Decoupled Sub-handlers & Base Runner Refined)  
> **适用范围**：美团待处理订单采集 (`OTA_COLLECT_ORDER`)、详情抓取与中台入单 (`OTA_IMPORT_ORDER`)、确认号回填 (`OTA_CONFIRM_IMPORT`)、渠道风控熔断与状态同步  
> **核心原则**：Electron-Only、Fail-Fast（权威网络响应为唯一数据源，零 DOM 业务数据拼接）、公共基类继承 (`BaseChannelDutyRunner`) + 领域子模块解耦门面模式、单一可信日志源、零技术暴露  

---

## 1. 系统定位与核心设计原则

### 1.1 系统定位
本方案是 Smart Link 订单守护系统中美团渠道的核心执行链路。系统在 Electron 桌面端主进程中通过 Playwright 驱动美团商家中心后台（E-booking），实现待处理订单的自动化采集、同页详情提取、中台入单编排与确认号回填。

### 1.2 订单值守整体流程概览

订单值守以「**启动就绪 → 主动巡检 / 领任务 → 路由执行 → 统一回执与异常闭环**」为主线持续循环：客户端负责在真实浏览器中完成列表扫描、详情抓取、入单提交、确认号回填与退单确认，中台负责任务排队、PMS 落单生成确认号及失败重试编排。

```mermaid
%%{init: {"theme": "base", "themeVariables": {"fontFamily": "Inter, -apple-system, Segoe UI, sans-serif", "fontSize": "13px", "primaryColor": "#ffffff", "primaryTextColor": "#0b1c30", "primaryBorderColor": "#cbd5e1", "lineColor": "#94a3b8", "clusterBkg": "#f8f9ff", "clusterBorder": "#dce9ff", "edgeLabelBackground": "#ffffff"}, "flowchart": {"curve": "basis", "htmlLabels": true, "nodeSpacing": 45, "rankSpacing": 55, "padding": 12}}}%%
flowchart TD
    subgraph S1["一、启动值守与工位就绪"]
        Start["启动渠道值守<br/>（手动开启 / 应用重启自恢复）"] --> Browser["唤起前台浏览器进入美团订单页<br/>（页面就绪门禁 / 商旅分流联动 MEITUANBIZ）"]
        Browser --> Station["注册中台工位身份 & 上报值守渠道<br/>（开启定时心跳维持在线）"]
        Station --> Bootstrap["启动即时主动巡检<br/>扫描待确认订单并批量建单<br/>（POST /toolkit/toolbox/tasks）"]
        Station --> ClaimStart["进入任务认领长轮询"]
    end

    subgraph S2["二、任务领取与前置校验"]
        ClaimStart --> Claim["从中台领取任务<br/>（POST /toolkit/toolbox/task-claims）"]
        Claim --> HasTask{"是否领到任务?"}
        HasTask -->|"无任务"| IdleWait["空闲态随机退避休眠（IDLE）"] --> Claim
        HasTask -->|"领到任务"| PreCheck{"前置校验<br/>协议合规 / 渠道运行中 / 能力支持?"}
        PreCheck -->|"不通过"| Reject["直接拒单并回报 FAIL"] --> Claim
        PreCheck -->|"通过"| Dispatch{"按任务类型分发执行"}
    end

    subgraph S3["三、四类核心任务执行（Playwright + 权威网络 JSON）"]
        Dispatch -->|"OTA_COLLECT_ORDER<br/>采集待处理订单"| Collect["请求合并 & 3s 防抖刷新待确认列表<br/>拦截列表 JSON 响应并清洗"]
        Collect --> FoundOrder{"发现待处理订单?"}
        FoundOrder -->|"无（VERIFIED_EMPTY）"| Report
        FoundOrder -->|"有（FOUND）"| CreateDownstream["批量向中台创建下游任务<br/>（POST /toolkit/toolbox/tasks）<br/>新单 → OTA_IMPORT_ORDER<br/>退单 → OTA_CANCEL_ORDER"] --> Report

        Dispatch -->|"OTA_IMPORT_ORDER<br/>抓详情并入单"| Import1["定位订单卡片并点击加载详情<br/>拦截权威详情 JSON + 敏感姓名/手机解密"]
        Import1 --> Import2["协议清洗 & 拉取备注模板渲染<br/>Fail-Fast 校验关键字段与防掩码残留"]
        Import2 --> Import3["调用中台入单接口<br/>（POST /toolkit/orders/import）<br/>中台落单 PMS 后异步下发确认号回填任务"] --> Report

        Dispatch -->|"OTA_CONFIRM_IMPORT<br/>确认号回填与接单"| Confirm1["校验回填开关与确认号入参<br/>定位卡片 → 点击「接受」唤起弹窗"]
        Confirm1 --> Confirm2["防串单核对 + 填号读回校验<br/>点击提交并拦截权威网络响应确认"] --> Report

        Dispatch -->|"OTA_CANCEL_ORDER /<br/>OTA_CONFIRM_CANCEL"| Cancel["定位取消订单卡片<br/>执行取消确认（「我已知晓」）"] --> Report
    end

    subgraph S4["四、统一回执与异常熔断闭环"]
        Report["组装结果并回执中台<br/>（PUT /toolkit/toolbox/tasks/:id/result）<br/>透传 errorCode 与 retryable"] --> Outcome{"执行结果?"}
        Outcome -->|"SUCCESS"| Claim
        Outcome -->|"FAIL（瞬态异常 retryable=true）"| Retry["中台按策略自动重推<br/>前端静默不弹窗打扰"] --> Claim
        Outcome -->|"FAIL（业务终态 retryable=false）"| Terminal["停止自动重试 + 旁路异常诊断<br/>UI 边缘触发友好 Toast 提醒人工核对"] --> Claim
        Outcome -->|"命中风控 / 浏览器会话断开"| Degraded["渠道降级为 DEGRADED<br/>保持浏览器可见并提示人工介入"] --> Manual["人工完成验证或重新开启值守<br/>复检通过恢复 RUNNING"] --> Claim
    end

    classDef entry fill:#eff4ff,stroke:#004ac6,stroke-width:1.5px,color:#003da6
    classDef step fill:#ffffff,stroke:#cbd5e1,stroke-width:1px,color:#0b1c30
    classDef api fill:#faf5ff,stroke:#9333ea,stroke-width:1px,color:#6b21a8
    classDef decision fill:#f1f5f9,stroke:#64748b,stroke-width:1px,color:#334155
    classDef warn fill:#fffbeb,stroke:#d97706,stroke-width:1.5px,color:#92400e
    classDef fail fill:#fff1f2,stroke:#e11d48,stroke-width:1.5px,color:#be123c

    class Start entry
    class Browser,Station,ClaimStart,Claim,IdleWait,Collect,Import1,Import2,Confirm1,Confirm2,Cancel step
    class Bootstrap,CreateDownstream,Import3,Report api
    class HasTask,PreCheck,Dispatch,FoundOrder,Outcome decision
    class Retry,Degraded,Manual warn
    class Reject,Terminal fail

    linkStyle default stroke:#94a3b8,stroke-width:1.5px
    linkStyle 9,30,32 stroke:#e11d48,stroke-width:1.5px
    linkStyle 27 stroke:#059669,stroke-width:2px
    linkStyle 28 stroke:#d97706,stroke-width:1.5px
```

> **图例**：蓝色 = 启动入口 · 白色 = 页面交互步骤 · 紫色 = 中台接口调用 · 灰色菱形 = 判定分支 · 绿色连线 = 成功回执 · 琥珀 = 自动重试 / 人工介入 · 红色 = 拒单与终态失败

| 阶段 | 核心任务 / 接口 | 做了什么 | 流转去向 |
| :--- | :--- | :--- | :--- |
| **1. 启动就绪** | `startDuty` / 工位注册与心跳 | 唤起美团后台浏览器、同步值守状态，并立即执行首轮主动巡检补漏 | 进入持续任务认领循环 |
| **2. 任务领取** | `POST /toolkit/toolbox/task-claims` | 轮询领取中台下发任务，完成协议与渠道状态前置校验 | 校验通过按 `msgType` 分发；异常直接拒单 |
| **3. 订单采集** | `OTA_COLLECT_ORDER` | 防抖刷新待确认列表、拦截权威 JSON，识别新单与退单 | 批量调 `POST /toolkit/toolbox/tasks` 生成入单/退单任务 |
| **4. 详情入单** | `OTA_IMPORT_ORDER` | 抓权威详情 JSON、按需解密客人信息、渲染备注并调 `POST /toolkit/orders/import` | 中台落单至 PMS 并生成确认号，随后下发回填任务 |
| **5. 确认/退单** | `OTA_CONFIRM_IMPORT` / `OTA_CANCEL_ORDER` | 弹窗填确认号（防串单 + 读回校验）并提交，或确认退单「我已知晓」 | 完成后回报中台，单笔订单值守闭环 |
| **6. 回执与保护** | `PUT /toolkit/toolbox/tasks/:id/result` | 统一上报 `SUCCESS/FAIL` 及 `retryable`；区分自动重试、终态告警与风控降级 `DEGRADED` | 正常继续领下一任务；风控/断会话等待人工恢复 |

### 1.3 核心设计原则

1. **权威网络响应为唯一数据源 (Network Authority & Zero DOM Data Extraction)**：
   - 订单列表数据与订单详情数据**必须 100% 来源于美团后台网络请求（JSON 响应）**；
   - DOM 仅用于定位交互控件（Tab、订单卡片、输入框、提交按钮）以及断言状态就绪（元素可见性、无风控遮罩）；
   - **严禁从 DOM 拼接或提取任何业务数据**（如入住人、房型、日期、金额等），坚决废除脆弱的 DOM 文本爬虫与模糊“多路融合”逻辑；
   - 网络接口超时、非 200 状态码、业务返回失败或核心字段缺失时，系统立即阻断并抛出确定错误码（Fail-Fast）。

2. **公共基类下沉与领域子模块解耦门面模式 (Base Runner & Decoupled Domain Handlers)**：
   - 通用基础设施下沉：`BaseChannelDutyRunner`（位于 `src/crawler/duty/dutyContracts.ts`）集中维护 session、单页面任务互斥锁 `runWithMutex`、`getActivePage` 自愈探测、以及 `waitForBrowserClose` 浏览器关闭安全监听；
   - 美团渠道采用门面模式（Facade），由 `MeituanDutyRunner` 继承基类对外提供统一 API，内部解耦为单一职责子模块：
     - `meituanCardLocator.ts`：Iframe 作用域穿透与多阶梯卡片定位；
     - `meituanListCollector.ts`：Tab 切换状态机、网络屏障、高精度防抖补偿与在途请求合并；
     - `meituanDetailInspector.ts`：网络监听预注册、卡片激活防抖、单号严格比对与敏感数据解密；
     - `meituanActionExecutor.ts`：接单弹窗回填、输入读回校验、取消确认与 `dryRun` 演练；
     - `meituanRiskGuard.ts` / `meituanModalGuard.ts`：风控探测与提示弹窗自动穿透；
     - `meituanOrderParsers.ts`：纯函数解析清洗器（100% 单测覆盖）；
     - `meituanDutyContracts.ts`：美团错误码与结构化异常。

3. **Master-Detail 左右双栏联动与模态回填 (Master-Detail Layout & Modal Confirmation)**：
   - 美团后台订单展示结构为经典的**左右分栏 Master-Detail** 联动，左侧为待处理订单卡片流，右侧为当前选定订单的完整详情面板；
   - 点击左侧卡片直接触发右侧详情刷新，卡片自身即为可点击项，无需寻找“详情”按钮；
   - 确认号回填基于详情头部「接受」按钮唤起的 MTD 模态弹窗，在弹窗作用域内严格执行四步录入（防覆盖校验、模拟打字、读回校验、提交或演练取消）。

4. **请求合并门禁与 3 秒防抖等待补偿 (Coalesced Debounce & Wait Compensation)**：
   - 针对美团后台接口的高频调用频控，列表刷新引入在途请求合并（In-flight Promise Coalescing）与基于 `performance.now()` 的 3 秒防抖时间戳保护；
   - **请求合并门禁位于获取锁之前**：若当前已有正在进行中的刷新 Promise，直接复用其返回结果，避免并发请求进入锁排队击穿；
   - 若调度引擎在防抖窗口内触发采集，系统通过拟真等待补齐剩余时间后再触发刷新，**严禁直接返回空数组**，从源头防止将真实订单误报为 `VERIFIED_EMPTY`。

5. **智能跳过电话解密 (Smart Skip Phone Privacy)**：
   - 美团在点击“查看姓名”解密时，接口报文通常已同步返回真实手机号；
   - 系统通过 `hasPlainMobileNumber()` 严格校验；若原始详情或姓名解密响应中已存在 11 位有效明文手机号，**强制跳过点击“查看电话”控件**，彻底规避 1 秒内连续发起双重敏感解密的极高危风控探针。

6. **全链路错误码与 `retryable` 贯穿透传 (End-to-End Retryable Propagation)**：
   - 底层 Runner 抛出带有确定 `errorCode` 与 `retryable: false` 的结构化异常 `DutyExecutionError`；
   - 通用编排层 `dutyTaskDispatcher.ts` 捕获异常时，提取并透传 `errorCode` 与 `retryable`；
   - 调度引擎 `dutyOrchestrationEngine.ts` 在结果回执组装阶段优先透传 `execRes.retryable` 上报中台，形成完整的不可重试闭环，杜绝中台盲目反复推单，同时保持其他渠道既有重试机制不受影响。

7. **去技术暴露与边缘触发 Toast 门禁 (Edge-Triggered Toast & Zero Technical Leakage)**：
   - 废除日志流嗅探 Toast 反模式；
   - 渲染进程通过**边缘触发机制 (Edge-triggered)** 监听渠道状态跃迁，仅在状态由非 `DEGRADED` 变为 `DEGRADED` 或收到不可重试终态失败时触发单次 Toast，杜绝轮询过程中的弹窗轰炸；
   - 提示文案严格遵循人文关怀语言，严禁向终端用户展示 URL、HTTP 状态码、JSON 字段或 DOM 选择器。

---

## 2. 总体架构与模块划分

### 2.1 模块分层架构

```
src/crawler/duty/channels/meituan/
├── index.ts                      # 统一聚合导出出口
├── meituanDutyContracts.ts       # 契约层：错误码枚举、DutyExecutionError 结构化异常类、任务回执
├── meituanOrderParsers.ts        # 纯函数层：列表/详情/敏感解密响应的纯函数解析器 (100% 单测)
├── meituanDutyRunner.ts          # 门面层：继承 BaseChannelDutyRunner，串行互斥锁调度各子模块
├── meituanCardLocator.ts         # 子模块：Iframe 作用域穿透与多阶梯卡片定位
├── meituanListCollector.ts       # 子模块：Tab 切换状态机、网络屏障、高精度防抖与在途请求合并
├── meituanDetailInspector.ts     # 子模块：网络监听预注册、卡片激活、单号防串单比对与智能解密
├── meituanActionExecutor.ts      # 子模块：接单弹窗回填、输入读回校验、取消确认与 dryRun 演练
├── meituanRiskGuard.ts           # 子模块：页面与 Frame 级安全风控探针
└── meituanModalGuard.ts          # 子模块：非业务提示弹窗自动清理与模态穿透执行器

src/crawler/duty/ (通用协同模块)
├── dutyContracts.ts             # 通用契约：BaseChannelDutyRunner 抽象基类、retryable?: boolean 属性
├── dutyTaskDispatcher.ts        # 通用编排：中台入单、模板拉取、备注渲染、异常 errorCode/retryable 透传
└── dutyOrchestrationEngine.ts   # 调度引擎：认领任务、上报结果、结果回执优先透传 retryable

src/store/slices/
├── appSlice.ts                  # 基础状态：ToastOptions.type 扩充支持 'warning'
└── orderGuardianSlice.ts        # 业务状态：边缘触发监听渠道状态、终态失败显式 Toast 门禁
```

### 2.2 模块职责矩阵

| 文件路径 | 分层定位 | 职责边界 |
| :--- | :--- | :--- |
| `src/crawler/duty/channels/meituan/meituanDutyContracts.ts` | 领域契约 | 集中定义美团核心错误码枚举 `MeituanDutyErrorCode`、结构化异常类 `DutyExecutionError` 与轻量任务回执类型。 |
| `src/crawler/duty/channels/meituan/meituanOrderParsers.ts` | 纯函数计算 | 负责对美团列表接口、详情接口、敏感数据接口的 JSON 响应进行强类型校验、字段提取与清洗。不依赖任何 DOM 或 Playwright API。 |
| `src/crawler/duty/channels/meituan/meituanDutyRunner.ts` | 渠道自动化门面 | 继承 `BaseChannelDutyRunner`。对外暴露标准 `ChannelDutyRunner` 接口；持有任务互斥锁 `runWithMutex` 保证单页面交互串行化；将具体业务委派给各专业子模块。 |
| `src/crawler/duty/channels/meituan/meituanCardLocator.ts` | DOM 定位 | 负责 E-booking Iframe 作用域穿透 (`getMeituanOrderScope`) 与多阶梯订单卡片查找定位 (`locateMeituanOrderCard`)。 |
| `src/crawler/duty/channels/meituan/meituanListCollector.ts` | 列表流转 | 负责在途请求合并门禁 (`inFlightListPromise`)、Tab 切换状态机、网络屏障与高精度防抖等待补偿。 |
| `src/crawler/duty/channels/meituan/meituanDetailInspector.ts` | 详情嗅探 | 负责先挂载网络监听后点击卡片、卡片激活防抖、单号严格比对 (`payloadOrderId === otaOrderId`) 与敏感数据解密。 |
| `src/crawler/duty/channels/meituan/meituanActionExecutor.ts` | 业务动作 | 负责详情头部「接受」按钮点击、接单弹窗内确认号回填与读回校验、取消确认「我已知晓」执行与 `dryRun` 演练退出。 |
| `src/crawler/duty/channels/meituan/meituanRiskGuard.ts` | 安全风控 | 负责探查 Yoda 滑块验证、拼图验证与重定向挑战，发现风控立即阻断。 |
| `src/crawler/duty/channels/meituan/meituanModalGuard.ts` | 弹窗治理 | 负责非业务公告/须知弹窗的自动清理与模态遮挡智能穿透 (`clickWithModalBypass`)。 |
| `src/crawler/duty/dutyContracts.ts` | 通用契约 | 提供 `BaseChannelDutyRunner` 抽象基类，并在 `DutyTaskExecutionResult` 接口中补充 `retryable?: boolean` 字段。 |
| `src/crawler/duty/dutyTaskDispatcher.ts` | 通用编排调度 | 调度各渠道 Runner 获取数据；执行字段校验（Fail-Fast）；调用中台 API；**在捕获 Runner 异常时，解构并透传底层抛出的 `errorCode` 与 `retryable` 至 `DutyTaskExecutionResult`**。 |
| `src/crawler/duty/dutyOrchestrationEngine.ts` | 调度引擎 | 负责任务认领与中台结果上报；在结果回执组装阶段优先透传 `execRes.retryable`。 |
| `src/store/slices/appSlice.ts` | 全局状态 | Toast Payload 的 `type` 扩充支持 `'warning'`，以契合风控告警语义。 |
| `src/store/slices/orderGuardianSlice.ts` | 表现与状态 | 接收渠道状态与失败信息，采用**边缘触发机制**在渠道降级或不可恢复终态失败时显式触发用户友好的 Toast 提示。 |


### 2.3 核心数据流向图

```mermaid
%%{init: {"theme": "base", "themeVariables": {"fontFamily": "Inter, -apple-system, Segoe UI, sans-serif", "fontSize": "13px", "primaryColor": "#ffffff", "primaryTextColor": "#0b1c30", "primaryBorderColor": "#cbd5e1", "lineColor": "#94a3b8", "clusterBkg": "#f8f9ff", "clusterBorder": "#dce9ff", "edgeLabelBackground": "#ffffff"}, "flowchart": {"curve": "basis", "htmlLabels": true, "nodeSpacing": 40, "rankSpacing": 55, "padding": 12}}}%%
flowchart TD
    subgraph Engine["主进程任务调度引擎 (dutyOrchestrationEngine.ts)"]
      E1["从中台认领任务<br/>(GET /tasks/claim)"] --> E2["调用 dispatchDutyTask(task, runner)"]
      E2 --> E3["向中台报告任务结果<br/>(PUT /tasks/id/result)"]
    end

    subgraph Dispatcher["通用任务编排层 (dutyTaskDispatcher.ts)"]
      D1{"分发任务类型"}
      D2["OTA_COLLECT_ORDER<br/>→ runner.collectUnhandledOrders()"]
      D3["OTA_IMPORT_ORDER<br/>→ runner.inspectOrderDetail(orderId)"]
      D4["对齐统一协议 → 拉取模板 → 渲染备注<br/>→ 调用中台 importToolkitOrder"]
      D6["OTA_CONFIRM_IMPORT<br/>→ runner.confirmImport(confirmNo, orderId)"]
      D7["捕获异常<br/>提取 err.errorCode 与 err.retryable 完整透传"]

      D1 --> D2
      D1 --> D3
      D3 --> D4
      D1 --> D6
      D2 -.->|"异常"| D7
      D3 -.->|"异常"| D7
      D6 -.->|"异常"| D7
      D7 --> E3
    end

    subgraph MeituanRunner["美团门面执行器与子模块 (channels/meituan/)"]
      R_Gate["meituanListCollector<br/>在途合并门禁 (In-flight Coalescing)"]
      R0["BaseChannelDutyRunner<br/>单页面任务互斥锁 (runWithMutex)"]
      R1["meituanListCollector<br/>Tab 切换 → 网络屏障 → 待确认列表拦截"]
      R2["meituanCardLocator & meituanDetailInspector<br/>预注册监听 → 卡片激活 → 详情拦截 → 智能解密"]
      R3["meituanActionExecutor<br/>头部接受 → MTD 弹窗回填校验 → 提交闭环"]
      R_Guard["meituanRiskGuard & meituanModalGuard<br/>Yoda 风控拦截 & 提示弹窗自动穿透"]

      R_Gate --> R0
      R0 --> R1
      R0 --> R2
      R0 --> R3
      R0 -.-> R_Guard
    end

    subgraph Parsers["纯函数解析层 (meituanOrderParsers.ts)"]
      P1["parseMeituanOrderListResponse()<br/>提取待处理订单概要"]
      P2["parseMeituanOrderDetailResponse()<br/>提取详情字段"]
      P3["parseMeituanSensitiveResponse()<br/>提取真实姓名与手机号"]
    end

    R1 -->|"拦截 JSON"| P1
    R2 -->|"拦截 JSON"| P2
    R2 -->|"拦截 JSON"| P3
    E2 --> D1
    D2 --> R_Gate
    D3 --> R0
    D6 --> R0

    classDef entry fill:#eff4ff,stroke:#004ac6,stroke-width:1.5px,color:#003da6
    classDef step fill:#ffffff,stroke:#cbd5e1,stroke-width:1px,color:#0b1c30
    classDef automation fill:#faf5ff,stroke:#9333ea,stroke-width:1px,color:#6b21a8
    classDef decision fill:#f1f5f9,stroke:#64748b,stroke-width:1px,color:#334155
    classDef pure fill:#ecfdf5,stroke:#059669,stroke-width:1.5px,color:#047857
    classDef guard fill:#fffbeb,stroke:#d97706,stroke-width:1.5px,color:#92400e
    classDef fail fill:#fff1f2,stroke:#e11d48,stroke-width:1.5px,color:#be123c

    class E1,E2,E3 entry
    class D2,D3,D4,D6 step
    class D1 decision
    class D7 fail
    class R_Gate,R0,R1,R2,R3 automation
    class R_Guard guard
    class P1,P2,P3 pure

    linkStyle default stroke:#94a3b8,stroke-width:1.5px
    linkStyle 6,7,8,9 stroke:#e11d48,stroke-width:1.5px
    linkStyle 14 stroke:#d97706,stroke-width:1.5px
    linkStyle 15,16,17 stroke:#059669,stroke-width:1.5px
```

---

## 3. 核心执行链路设计

### 3.1 待处理订单列表采集 (`OTA_COLLECT_ORDER`)

#### 执行流程
1. **在途请求合并门禁 (In-flight Coalescing & Debounce)**：
   - 检查当前是否存在正在执行的列表采集 Promise (`inFlightListPromise`)；若存在，直接 `await inFlightListPromise` 并返回其结果，避免并发请求进入锁排队击穿；
   - 读取上次成功触发刷新的时间戳 `lastListRefreshTime`；
   - 若 `Date.now() - lastListRefreshTime < 3000`：计算剩余延迟 `remainMs = 3000 - elapsed`，调用 `await humanDelay(page, remainMs, remainMs + 200)` 等待补齐，然后再发起交互；
2. **获取任务互斥锁 (Task Mutex Lock)**：
   - 仅真正需要发起页面交互的执行流竞争获取互斥锁，确保单页面操作串行化；
   - 将当前执行流程封装赋值给 `inFlightListPromise`，并在 `finally` 中清空；
3. **前置风控与页面预检**：
   - 检查页面是否存在人机验证码、滑块或 Yoda 风控遮罩；若命中，抛出 `DutyExecutionError('...', RISK_VERIFICATION_REQUIRED, false)`；
   - 校验当前页面 URL 是否属于美团订单中心；若不匹配，抛出 `DutyExecutionError('...', TARGET_PAGE_NOT_READY, false)`；
4. **注册单次网络响应监听**：
   - 使用 `page.waitForResponse()` 监听符合美团列表特征的 URL（如 `/orders/task/list`、`/orders/list`、`/orders/unhandled` 等），设定超时时间为 8000ms；
5. **触发交互刷新**：
   - 优先定位并点击「待确认订单」/「待确认」Tab 按钮；
   - 若 Tab 不可见，寻找页面上的「查询」/「搜索」/「刷新」按钮点击；
   - 若均不可见，抛出 `DutyExecutionError('...', LIST_TRIGGER_UNAVAILABLE, false)`；
   - 记录最新刷新时间戳 `lastListRefreshTime = Date.now()`；
6. **响应解析与 Fail-Fast**：
   - 等待列表网络响应到达：
     - 若超时未收到响应，抛出 `DutyExecutionError('...', LIST_RESPONSE_TIMEOUT, true)`；
     - 若 HTTP 状态码非 200，抛出 `DutyExecutionError('...', LIST_HTTP_ERROR, true)`；
     - 将响应文本交付纯函数 `parseMeituanOrderListResponse` 解析：
       - 若业务状态码非成功，抛出 `DutyExecutionError('...', LIST_BUSINESS_FAILED, false)`；
       - 若订单数组长度为 0，返回成功结果，状态标记为 `VERIFIED_EMPTY`；
       - 若订单数组长度 > 0，执行去重并规范化，返回成功结果，状态标记为 `FOUND`。

---

### 3.2 订单详情抓取与中台入单 (`OTA_IMPORT_ORDER`)

#### 执行流程
1. **获取任务互斥锁**；
2. **前置风控嗅探**：若页面存在风控特征，抛出 `DutyExecutionError('...', RISK_VERIFICATION_REQUIRED, false)`；
3. **定位目标订单卡片 (`orderCard`)**：
   - 在页面中定位包含 `otaOrderId` 的订单卡片容器元素；
   - 若超时 2000ms 未找到，抛出 `DutyExecutionError('...', ORDER_CARD_NOT_FOUND, false)`（不可重试）；
4. **注册单次详情网络响应监听**：
   - 监听匹配该 `otaOrderId` 的详情接口响应（如 `/api/v1/ebooking/orders/`、`/orders/detail` 等），设定超时时间为 8000ms；
5. **触发卡片内联展开 (Inline Expand)**：
   - 检查卡片是否已展开；若未展开，点击卡片上的“详情”、“查看”按钮或直接点击卡片主体触发展开；
6. **权威详情响应解析**：
   - 等待详情网络响应到达：
     - 若超时未收到响应，抛出 `DutyExecutionError('...', ORDER_DETAIL_TIMEOUT, true)`；
     - 若 HTTP 状态码非 200，抛出 `DutyExecutionError('...', ORDER_DETAIL_HTTP_ERROR, true)`；
     - 交付纯函数 `parseMeituanOrderDetailResponse` 解析出关键字段（房型、入离日期、金额、间数等）；
     - **Fail-Fast 核心校验**：若入离日期、房型等关键字段缺失，立即抛出 `DutyExecutionError('...', ORDER_DETAIL_FIELD_MISSING, false)` 阻断流程；
7. **处理敏感客人数据 (智能跳过电话解密)**：
   - **姓名解密**：
     - 若详情响应中姓名已是明文，直接使用；
     - 若姓名处于脱敏状态，在当前卡片内寻找“查看姓名”/“获取姓名”按钮；
     - 注册敏感数据接口响应监听（`/sensitiveData`、`/confirmPhone`），点击按钮；
     - 若出现平台二次确认弹窗（如“我已知晓”、“确定”），点击确认；
     - 解析敏感数据响应获取真实姓名；若解密失败抛出 `DutyExecutionError('...', GUEST_NAME_DECRYPT_FAILED, false)`；
   - **智能跳过电话解密 (Smart Skip Phone Privacy)**：
     - 检查上述解密响应或原始详情中是否已获取到真实明文手机号；
     - 若已存在明文手机号，**强制跳过点击“查看电话”按钮**，杜绝 1 秒内连续发起双重敏感解密的高危行为；
     - 仅当手机号仍脱敏且中台有明确需要时，才在安全间隔后受控尝试单次解密；若电话按钮缺失或解密失败，记录日志，不阻断入单（中台允许手机号脱敏）；
8. **组装并交付编排层**：
   - 将强类型 `ExtractedOrderDetail` 返回给 `dutyTaskDispatcher.ts`；
   - Dispatcher 执行统一订单协议规范化（`alignOrderToProtocol`）；
   - 拉取远端渠道备注模板（`fetchChannelRemarkTemplate`）并渲染备注（`renderRemarkFromProtocol`）；
   - 转换为中台入单请求载荷（`buildImportPayloadFromProtocol`）；
   - 调用统一中台入单接口（`importToolkitOrder`）并记录审计日志；详情保持当前展开状态，无需亦无单独“关闭详情”操作。

---

### 3.3 确认号回填 (`OTA_CONFIRM_IMPORT`)

#### 执行流程图

```mermaid
%%{init: {"theme": "base", "themeVariables": {"fontFamily": "Inter, -apple-system, Segoe UI, sans-serif", "fontSize": "13px", "primaryColor": "#ffffff", "primaryTextColor": "#0b1c30", "primaryBorderColor": "#cbd5e1", "lineColor": "#94a3b8", "clusterBkg": "#f8f9ff", "clusterBorder": "#dce9ff", "edgeLabelBackground": "#ffffff"}, "flowchart": {"curve": "basis", "htmlLabels": true, "nodeSpacing": 45, "rankSpacing": 50, "padding": 12}}}%%
flowchart TD
    Start["开始确认号回填<br/>confirmImport(confirmNo, otaOrderId)"] --> Step1["定位目标订单卡片 orderCard"]

    Step1 --> Step2{"检查卡片内确认号输入框<br/>是否可见就绪?"}

    Step2 -->|"未展开 / 不可见"| ExpandCard["点击订单卡片或展开按钮<br/>执行内联展开 (Expand Card)"] --> LocateInput["在 orderCard 范围内定位输入框"]
    Step2 -->|"已展开 / 可见 (就绪)"| LocateInput

    LocateInput --> CheckConflict{"防串单校验<br/>输入框当前是否已有值?"}

    CheckConflict -->|"存在其他非空确认号"| BlockConflict["阻断并抛出 CONFIRM_INPUT_ALREADY_FILLED<br/>(标记 retryable: false，防止串单)"]
    CheckConflict -->|"与当前 confirmNo 一致"| SkipFill["视为已填入，避免重复输入"]
    CheckConflict -->|"当前值为空"| DoFill["执行 input.fill(confirmNo)"]

    DoFill --> ReadBackVerify{"立即读回二次校验<br/>input.inputValue() === confirmNo ?"}
    ReadBackVerify -->|"不一致"| MismatchFail["抛出 CONFIRM_VALUE_MISMATCH 阻断"]
    ReadBackVerify -->|"一致"| ReadyToSubmit
    SkipFill --> ReadyToSubmit["就绪提交"]

    ReadyToSubmit --> SubmitAction["定位卡片内提交按钮<br/>注册确认接口网络响应监听<br/>点击提交按钮"]

    SubmitAction --> VerifyRes{"校验提交接口网络响应"}
    VerifyRes -->|"HTTP 200 且业务成功"| Success["回填成功完成 (CONFIRMED)"]
    VerifyRes -->|"超时 / HTTP错误 / 业务失败"| FailFast["抛出 CONFIRM_RESULT_UNVERIFIED<br/>标记 FAILED，绝不假装成功"]

    classDef entry fill:#eff4ff,stroke:#004ac6,stroke-width:1.5px,color:#003da6
    classDef step fill:#ffffff,stroke:#cbd5e1,stroke-width:1px,color:#0b1c30
    classDef decision fill:#f1f5f9,stroke:#64748b,stroke-width:1px,color:#334155
    classDef ok fill:#ecfdf5,stroke:#059669,stroke-width:1.5px,color:#047857
    classDef fail fill:#fff1f2,stroke:#e11d48,stroke-width:1.5px,color:#be123c

    class Start entry
    class Step1,ExpandCard,LocateInput,SkipFill,DoFill,ReadyToSubmit,SubmitAction step
    class Step2,CheckConflict,ReadBackVerify,VerifyRes decision
    class Success ok
    class BlockConflict,MismatchFail,FailFast fail

    linkStyle default stroke:#94a3b8,stroke-width:1.5px
    linkStyle 6,10,16 stroke:#e11d48,stroke-width:1.5px
    linkStyle 15 stroke:#059669,stroke-width:2px
```

#### 关键约束
1. **入参严格校验**：`confirmNo` 必须为非空字符串（长度 1~64，无控制字符），`otaOrderId` 必须为非空字符串；
2. **防串单严格校验**：读取输入框现有值，若已存在其他非空确认号，立即抛出 `DutyExecutionError('...', CONFIRM_INPUT_ALREADY_FILLED, false)`，绝对禁止盲目覆盖；
3. **回填后二次读回校验**：执行 `fill` 后必须通过 `inputValue()` 读回比对，确保内容 100% 准确写入；若不一致抛出 `CONFIRM_VALUE_MISMATCH`；
4. **权威网络确认**：提交后必须校验平台确认接口网络响应，HTTP 200 且业务成功码匹配才视为成功；若响应超时或未知，抛出 `CONFIRM_RESULT_UNVERIFIED`，严禁在未获明确回执时假装成功。

---

## 4. 契约定义与数据模型

### 4.1 核心错误码枚举与结构化异常 (`meituanDutyContracts.ts`)

```typescript
export enum MeituanDutyErrorCode {
  // 页面与环境状态
  TARGET_PAGE_NOT_READY = 'TARGET_PAGE_NOT_READY',         // 未处于美团订单中心页面
  RISK_VERIFICATION_REQUIRED = 'RISK_VERIFICATION_REQUIRED', // 命中安全验证/滑块/Yoda风控

  // 列表采集链路
  LIST_TRIGGER_UNAVAILABLE = 'LIST_TRIGGER_UNAVAILABLE',     // 列表刷新按钮/Tab不可用
  LIST_RESPONSE_TIMEOUT = 'LIST_RESPONSE_TIMEOUT',           // 列表网络响应超时
  LIST_HTTP_ERROR = 'LIST_HTTP_ERROR',                       // 列表网络请求返回非200
  LIST_BUSINESS_FAILED = 'LIST_BUSINESS_FAILED',             // 列表接口业务状态码失败

  // 详情抓取链路
  ORDER_CARD_NOT_FOUND = 'ORDER_CARD_NOT_FOUND',             // 列表中未找到目标订单卡片
  ORDER_DETAIL_TIMEOUT = 'ORDER_DETAIL_TIMEOUT',             // 详情网络响应超时
  ORDER_DETAIL_HTTP_ERROR = 'ORDER_DETAIL_HTTP_ERROR',       // 详情网络请求返回非200
  ORDER_DETAIL_FIELD_MISSING = 'ORDER_DETAIL_FIELD_MISSING', // 详情关键业务字段缺失
  GUEST_NAME_DECRYPT_FAILED = 'GUEST_NAME_DECRYPT_FAILED',   // 客人姓名解密失败

  // 确认号回填链路
  CONFIRM_INPUT_NOT_FOUND = 'CONFIRM_INPUT_NOT_FOUND',       // 未找到确认号输入框
  CONFIRM_INPUT_ALREADY_FILLED = 'CONFIRM_INPUT_ALREADY_FILLED', // 输入框已存在不同确认号
  CONFIRM_VALUE_MISMATCH = 'CONFIRM_VALUE_MISMATCH',         // 确认号填入后读回比对不一致
  CONFIRM_SUBMIT_NOT_FOUND = 'CONFIRM_SUBMIT_NOT_FOUND',     // 未找到确认提交按钮
  CONFIRM_RESPONSE_TIMEOUT = 'CONFIRM_RESPONSE_TIMEOUT',     // 确认接口网络响应超时
  CONFIRM_RESULT_UNVERIFIED = 'CONFIRM_RESULT_UNVERIFIED',   // 确认接口返回失败或未通过校验
}

/**
 * 结构化执行异常，支持精准透传错误码与重试属性
 */
export class DutyExecutionError extends Error {
  public readonly errorCode: string;
  public readonly retryable?: boolean;

  constructor(message: string, errorCode: string, retryable?: boolean) {
    super(message);
    this.name = 'DutyExecutionError';
    this.errorCode = errorCode;
    this.retryable = retryable;
  }
}
```

### 4.2 列表采集结果模型

```typescript
/** 列表采集结构化结果 */
export interface MeituanOrderCollectionResult {
  otaChannelCode: 'MEITUAN';
  collectionStatus: 'VERIFIED_EMPTY' | 'FOUND';
  recordCount: number;
  orders: DutyUnhandledOrderSummary[];
}
```

### 4.3 通用契约补全 (`src/crawler/duty/dutyContracts.ts`)

```typescript
export interface DutyTaskExecutionResult {
  status: 'SUCCEEDED' | 'FAILED';
  result?: Record<string, unknown>;
  errorCode?: string;
  errorMessage?: string;
  retryable?: boolean; // 底层执行器显式声明失败是否可重试
}
```

---

## 5. 重试策略与调度引擎协同

### 5.1 通用编排层与调度引擎透传闭环

#### ① `dutyTaskDispatcher.ts` 异常解构与透传
重构 `src/crawler/duty/dutyTaskDispatcher.ts` 中的异常捕获逻辑，避免硬编码抹除错误码：

```typescript
// src/crawler/duty/dutyTaskDispatcher.ts 异常透传范式
catch (err) {
  const errMsg = err instanceof Error ? err.message : String(err);
  const isRisk = isRiskControlError(err);
  const customCode = (err as { errorCode?: string })?.errorCode;
  const customRetryable = (err as { retryable?: boolean })?.retryable;

  return {
    status: 'FAILED',
    errorCode: isRisk ? 'RISK_VERIFICATION_REQUIRED' : (customCode || 'ORDER_DETAIL_FETCH_FAILED'),
    errorMessage: errMsg,
    retryable: typeof customRetryable === 'boolean' ? customRetryable : (isRisk ? false : undefined),
  };
}
```

#### ② `dutyOrchestrationEngine.ts` 回执组装向后兼容透传
在主进程任务调度引擎中，中台结果上报载荷 (`resultPayload`) 的 `retryable` 计算做最小向后兼容修改：

```typescript
// src/crawler/duty/dutyOrchestrationEngine.ts 回执组装
const isRiskIntercepted = execRes.errorCode === 'RISK_VERIFICATION_REQUIRED';
const wireStatus: DutyTaskWireStatus = isSuccess ? 'SUCCESS' : 'FAIL';

const resultPayload = buildTaskResultPayload(task, identity.stationId, {
  status: wireStatus,
  confirmationNo,
  result: execRes.result,
  errorCode: execRes.errorCode || (isSuccess ? undefined : 'TASK_EXECUTION_FAILED'),
  errorMessage: execRes.errorMessage,
  // 优先透传底层执行器显式指定的 retryable；若未指定，沿用原逻辑（风控不可重试，其余默认可重试）
  retryable: isSuccess
    ? undefined
    : (typeof execRes.retryable === 'boolean'
        ? execRes.retryable
        : (isRiskIntercepted ? false : true)),
});
```

### 5.2 业务失败不可重试性判定矩阵

| 场景 / 错误码 | 是否可重试 (`retryable`) | 业务依据与流转处理 |
| :--- | :---: | :--- |
| `RISK_VERIFICATION_REQUIRED` | **false** | 命中人机风控，机器重试只会加剧封禁；渠道置为 `DEGRADED`，通知人工介入 |
| `ORDER_CARD_NOT_FOUND` | **false** | 列表中不存在该订单，订单可能已被取消或处理，重试无意义，直接标记不可重试 |
| `CONFIRM_INPUT_ALREADY_FILLED` | **false** | 输入框已有其他确认号，存在串单风险，禁止机器反复重推覆盖，人工核对 |
| `ORDER_DETAIL_FIELD_MISSING` | **false** | 美团后台返回报文确实缺少必须业务字段，属于数据协议异常，通知人工核对 |
| `LIST_RESPONSE_TIMEOUT` | **true** (默认) | 网络抖动或接口慢，允许调度引擎按既有策略重试 |
| `ORDER_DETAIL_TIMEOUT` | **true** (默认) | 临时网络超时，允许调度引擎按既有策略重试 |
| `CONFIRM_RESPONSE_TIMEOUT` | **true** (默认) | 网络瞬态超时，允许中台重新下发确认 |

---

## 6. 风控熔断与状态同步机制

### 6.1 风控状态模型与流转

风控状态复用既有系统模型中的 `DEGRADED` 渠道状态：

```typescript
export interface ChannelDutyInfo {
  channelCode: string;
  status: 'IDLE' | 'RUNNING' | 'DEGRADED' | 'STOPPED';
  lastStartedAt?: number;
  error?: string;
  manualVerificationRequired?: boolean;
  manualVerificationReason?: string;
}
```

1. **风控探测熔断**：
   - 页面任意环节检测到验证码、滑块或 Yoda 特征时，立即抛出 `DutyExecutionError('...', RISK_VERIFICATION_REQUIRED, false)`；
   - 调度引擎将美团渠道状态置为 `DEGRADED`，`manualVerificationRequired = true`，并停止后续自动化点击任务；
2. **保持会话与窗口可见**：
   - 保持 Playwright 浏览器窗口处于开启与前台激活状态，绝不自动关闭窗口，供操作人员进行人工验证；
3. **人工验证后恢复**：
   - 用户在浏览器窗口中完成滑动或验证后，在桌面控制台点击“已完成验证，继续值守”；
   - 系统执行一次页面无风控复检，复检通过后清除 `DEGRADED` 状态，恢复为 `RUNNING` 正常轮询。

---

## 7. UI 与显式 Toast 通知工程规范

### 7.1 跨进程通信与边缘触发 Toast 门禁

- **严格遵守进程边界**：
  - 主进程（执行器、编排层、调度引擎）严禁直接调用 Redux `dispatch`；
  - 废除任何基于 Redux 日志流监听的 Toast 嗅探中间件。
- **Toast 触发门禁 (Gated Toast)**：
  - **严禁在瞬态重试时弹出 Toast**：对于网络瞬态超时（`LIST_RESPONSE_TIMEOUT`、`ORDER_DETAIL_TIMEOUT` 等），系统仍在自动重试阶段，严禁向用户弹窗“已停止导入”，防止造成弹窗轰炸和恐慌；
  - **仅在终态或需人工介入时触发**：
    1. **边缘触发 (Edge-triggered)**：在 `orderGuardianSlice.ts` 中引入状态前值比对（如 `previousStatus !== 'DEGRADED' && nextStatus === 'DEGRADED'`），确保仅在状态跃迁的边缘单次触发 Toast，轮询维持态严禁重复弹窗；
    2. 任务执行返回且 `retryable === false`（终态不可恢复失败）时，触发错误 Toast。
- **Toast 类型兼容扩充**：
  - 在 `src/store/slices/appSlice.ts` 中将 Toast `type` 扩充支持 `'warning'`，以匹配告警语义。

### 7.2 用户友好提示映射表 (Zero Technical Leakage)

面向最终一线用户的提示必须彻底消除技术细节，严禁包含 URL、HTTP 码、选择器等：

| 错误码 | Toast 类型 | Toast 标题 | Toast 友好文案 |
| :--- | :---: | :--- | :--- |
| `RISK_VERIFICATION_REQUIRED` | warning | 需要人工处理 | 美团后台出现安全验证，请在浏览器窗口中完成验证后再继续 |
| `TARGET_PAGE_NOT_READY` | error | 当前无法处理订单 | 美团后台未处于待处理订单页，请检查浏览器页面 |
| `ORDER_CARD_NOT_FOUND` | error | 未找到目标订单 | 请核对订单是否已在美团商户后台被人工处理或取消 |
| `CONFIRM_INPUT_ALREADY_FILLED` | error | 确认号已有内容 | 输入框已存在不同确认号，系统已停止自动覆盖以防串单 |
| `ORDER_DETAIL_FIELD_MISSING` | error | 订单信息不完整 | 美团后台返回的订单关键信息缺失，请在商户后台核对 |
| `CONFIRM_RESULT_UNVERIFIED` | error | 确认结果无法核实 | 请在美团商户后台人工核对订单确认状态 |

---

## 8. 分阶段实施记录与架构演进里程碑

### Phase 1：契约与纯函数解析器开发 (已完成 ✅)
1. 创建 `src/crawler/duty/channels/meituan/meituanDutyContracts.ts`：定义 `MeituanDutyErrorCode`、`DutyExecutionError` 与回执类型；
2. 在 `src/crawler/duty/dutyContracts.ts` 中为 `DutyTaskExecutionResult` 增加 `retryable?: boolean`；
3. 创建 `src/crawler/duty/channels/meituan/meituanOrderParsers.ts`：实现列表、详情与敏感解密纯函数解析器；
4. 编写 `meituanOrderParsers.test.ts`，实现 100% 独立单测覆盖。

### Phase 2：美团核心执行器与互斥锁重构 (已完成 ✅)
1. 落地 `MeituanDutyRunner`：
   - 引入在途请求合并门禁 (`inFlightListPromise`) 与任务互斥锁（Mutex）；
   - 实现带 3 秒防抖等待补偿的 `collectUnhandledOrders`；
   - 实现基于 Master-Detail 的 `inspectOrderDetail`（含智能跳过电话解密）；
   - 实现基于 MTD 模态弹窗的 `confirmImport`（含当前值核对与读回比对）。

### Phase 3：调度协同与重试透传闭环 (已完成 ✅)
1. 重构 `src/crawler/duty/dutyTaskDispatcher.ts` 中的异常捕获分支，提取底层 Runner 抛出的 `errorCode` 与 `retryable` 并透传至 `DutyTaskExecutionResult`；
2. 在 `src/crawler/duty/dutyOrchestrationEngine.ts` 增加 `retryable` 向后兼容透传。

### Phase 4：UI Toast 门禁与状态集成 (已完成 ✅)
1. 在 `src/store/slices/appSlice.ts` 中将 Toast `type` 联合类型扩充支持 `'warning'`；
2. 在 `src/store/slices/orderGuardianSlice.ts` 中实现边缘触发机制与 Toast 门禁；
3. 清理废弃的临时中间件代码与冗余引用；
4. 补充集成测试用例并执行全量验证。

### Phase 5：公共基类下沉与领域子模块解耦重构 (已完成 ✅)
1. **公共基类下沉 (`BaseChannelDutyRunner`)**：
   - 下沉到 `src/crawler/duty/dutyContracts.ts`，统一会话生命周期、单页面任务互斥锁 `runWithMutex`、`getActivePage` 自动探测与唤醒、`stop` 资源清退、以及 `waitForBrowserClose` 浏览器关闭监控（带 `isClosed?.()` 短路安全检测）；
   - `DouyinDutyRunner` 与 `MeituanDutyRunner` 均继承基类，彻底消除会话与锁样板代码。
2. **美团子模块拆解与门面模式**：
   - 将原单体 Runner 拆分为：`meituanCardLocator.ts`、`meituanListCollector.ts`、`meituanDetailInspector.ts`、`meituanActionExecutor.ts`、`meituanRiskGuard.ts`、`meituanModalGuard.ts`；
   - `MeituanDutyRunner` 演进为纯粹门面，对外 100% 保持向后兼容；
   - 强化单号强比对防串单防线（`payloadOrderId === otaOrderId`）；
   - 采用先挂载网络监听后点击卡片的刚性时序；
   - 补充 4 套全新独立子模块单测，全量单测通过。


---

## 9. 验收标准与测试矩阵

### 9.1 自动化测试矩阵

| 模块 | 测试文件 | 核心断言内容 |
| :--- | :--- | :--- |
| **纯函数解析** | `meituanOrderParsers.test.ts` | 1. 列表空数据准确返回 `VERIFIED_EMPTY`，非空返回 `FOUND`；<br>2. 详情必需字段缺失准确阻断抛错；<br>3. 敏感数据提取支持明文与脱敏识别；<br>4. 金额单位与时间戳规范化准确无误。 |
| **执行器防抖与合并** | `meituanDutyRunner.test.ts` | 1. 并发请求准确复用在途 `inFlightListPromise`，仅发起一次网络交互；<br>2. 3 秒防抖期内发起采集时执行等待补偿，绝不返回假性空数组。 |
| **卡片内联回填** | `meituanDutyRunner.test.ts` | 1. 断言在目标卡片内精确定位输入框，不跨卡片污染；<br>2. 输入框存在冲突确认号时断言抛出 `CONFIRM_INPUT_ALREADY_FILLED` 并标记 `retryable: false`；<br>3. 模拟读回不一致时断言抛出 `CONFIRM_VALUE_MISMATCH`。 |
| **调度透传闭环** | `dutyOrchestrationEngine.test.ts` | 1. `dutyTaskDispatcher` 准确解构并透传 `errorCode` 与 `retryable`；<br>2. 底层返回 `retryable: false` 时，中台结果上报载荷准确包含 `retryable: false`；<br>3. 其他渠道未指定时，沿用既有默认策略。 |

### 9.2 验收基线
1. **代码洁净度**：`npm run lint` 零错误、零警告，TypeScript 类型编译 100% 通过；
2. **测试覆盖**：所有纯函数与重构模块单元测试 100% 通过，无形式化空断言；
3. **零 DOM 业务数据拼接**：自动化执行过程中若网络中断或接口异常，严格 Fail-Fast 抛错，绝不从 DOM 拼接伪造字段；
4. **零弹窗遮挡假设**：全链路完全基于卡片内联流式交互，无任何弹窗关闭阻断与 `Escape` 快捷键依赖。
