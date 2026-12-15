# Smart Link - 西软智能 OTA 搬单后台系统

> 面向高星级酒店与连锁酒店集团的跨平台 OTA 智能搬单、房态映射与数据采集值守管理系统。

---

## 📖 系统定位与核心功能

Smart Link 致力于打通主流 OTA 渠道（携程、美团、飞猪、抖音生活服务、同程等）与西软 PMS 之间的实时数据屏障，提供全流程自动化搬单、异常拦截治理与全链路采集日志跟踪能力。

- **渠道接入与映射 (Channel Mapping)**：主流 OTA 渠道直连对接、目标 PMS 接入系统参数与多渠道订单备注模版配置。
- **酒店数据匹配 (Hotel Sync)**：OTA 渠道酒店与 PMS 内部酒店的多对一精准映射与房态同步监控。
- **房型与产品映射 (Product Mapping)**：物理房型/产品代码与内部房型、Rate Code、预订类型的双向映射及加价规则（Markup Rules）管理。
- **订单守护与流转 (Order Guardian)**：全天候自动化拦截、字段校验、清洗并转入 PMS，支持批量重推、直接强制导入、异常告警与利润核算。
- **自动化采集调度与日志 (Crawler Engine & Logs)**：基于 Playwright 的会话 Cookie 保活、滑块验证码解析、网络请求嗅探及系统全链路日志控制台。

---

## 🛠️ 技术栈与架构

- **核心框架**：React 19 (`^19.0.1`) + Vite 6
- **开发语言**：TypeScript 5.8 (Strict Mode)
- **状态流转**：Redux Toolkit (`^2.12.0`) + React-Redux (`^9.3.0`)
- **样式体系**：Tailwind CSS v4 (`@tailwindcss/vite`)
- **设计规范**：西软科技蓝（`#004ac6` / `#003ea8` / `#eff4ff`）、桌面高密度无边框风格
- **图标与组件**：Lucide React (`^0.546.0`)
- **自动化采集**：Playwright Headless Chromium 集群与多会话调度

---

## 🚀 快速开始

### 前置要求
- **Node.js**：`v22.0.0+` (推荐 LTS) 或 **Bun** `v1.2+`
- **npm**：`v10.0+`

### 1. 安装依赖
```bash
npm install
```

### 2. 配置环境变量
复制配置示例文件并按需调整：
```bash
cp .env.example .env
```

### 3. 本地启动开发服务器
```bash
npm run dev
```
默认开发服务将运行于：`http://localhost:3000`

### 4. 生产环境构建与类型检查
```bash
# 执行严格 TypeScript 类型检查
npm run lint

# 构建渲染层与 Electron 主进程
npm run build:package

# 构建 Windows x64 目录包（安装形态检查）
npm run desktop:pack:win

# 构建 Windows x64 NSIS 发布包（成功后自动上传到 OSS）
npm run desktop:dist:win

# 单独补传 release/desktop/ 下已有的发布产物
npm run release:upload
```

安装包与更新元数据输出到 `release/desktop/`。打包版应用启动时立即检查更新，运行中每小时检查一次。侧边栏无更新时点击版本号可查看各版本发布说明（来自平台版本列表接口，`releaseNotes` 字段；拉取失败时弹窗显式报错并可重试，不静默降级）；发现新版本后显示更新入口并展示下载进度；安装前会先停止值守任务并关闭浏览器会话，再通过 NSIS 安装器重启。未签名的本地产物不能视为正式 Windows 升级验收结果。
打包版版本发现走文旅中台平台更新描述符接口，并通过注册工位身份携带 `stationId` 与当前版本；接口返回的 HTTPS 版本目录必须包含配套 `latest.yml`。构建只使用 `https://updates.invalid/` 生成元数据，真实更新地址由平台描述符在运行时提供。

### 发布产物上传

`desktop:dist:win` 打包成功后自动把更新三件套（`latest.yml`、NSIS 安装包、`.blockmap`）上传到对象存储，对象键为 `app/release/win32/x64/{version}/{文件名}`，与平台既有发布包的存放路径一致（例：`app/release/win32/x64/2.0.5/Smart Link Auto-Setup-2.0.5-x64.exe`）；`desktop:pack:win`（`--dir` 自检包）不上传。上传失败会让整条命令以非零退出——安装包已生成但更新源未就绪，不算发布完成；修复后用 `npm run release:upload` 补传，无需重新打包。

| 环境变量 | 必填 | 说明 |
| :--- | :--- | :--- |
| `SMARTLINK_RELEASE_ACCESS_TOKEN` | 是 | 平台 accessToken（桌面端登录后可取，短时效），仅用于调用文件服务取预签名地址 |
| `SMARTLINK_PLATFORM_BASE_URL` | 否 | 平台网关地址；缺省取 `.env.production` |

发布凭证优先级：命令行参数 > 环境变量 > 项目 env 文件。`desktop:dist:win` 在 CI 上通过环境变量指定目标环境时必须生效，因此不能用 `vite-node` 执行上传脚本（它会把项目 env 文件写回 `process.env` 覆盖宿主变量）；上传脚本经 esbuild 打成单文件后由 Node 直接运行。

上传后需向平台登记该版本才算发布完成：`POST /toolkit/admin/toolbox/apps/smart-link/versions`（Apifox 492210278「发布应用版本」，`App-Auth` 鉴权），入参 `{ version, platform: "windows", objectKey, sha512, fileSize, updateType: "NSIS", releaseNotes, rolloutMode: "GLOBAL" }`——`sha512` / `fileSize` 直接取自 `latest.yml`，**不含下载目录参数**，平台按 `objectKey` 推导 `downloadDirectory` 并在查询接口下发。一发布，所有开启自动更新的客户端即收到推送。可用开发员管理端（`admin-web`）或平台后台执行。

历史版本目录必须保留：客户端差分下载按「新版本号 → 旧版本号」字符串替换推导旧版本目录，删除旧目录会使差分下载退化为全量下载。上传只新增对象，不删除任何对象。`SMARTLINK_SKIP_RELEASE_UPLOAD=1` 可跳过上传，仅打包。

### 日志采集与回传（大模型能力测试）

打包版的 Agent 功能（产品自动映射、值守异常诊断）开关在 `.env.production` 中随包发布，密钥（baseUrl / apiKey / model）仍由平台「租户 AI 配置接口」加密下发，远端 `enabled=false` 时不调用模型。日志有两条落盘路径（一条权威源 + 一条取证副本）：

| 路径 | 位置 | 内容 |
| :--- | :--- | :--- |
| 渲染进程 IndexedDB | `%APPDATA%\Smart Link Auto\`（`userData` 目录） | 全链路系统日志；系统日志页可查询、导出，每日 02:00 自动上传 OSS（`smart-link/{tenantId}/{yyyyMMdd}/`），保留 7 天 |
| 主进程日志文件 | `%APPDATA%\Smart Link Auto\logs\main.log` | 主进程产生的全部日志（配置加载、模型调用、通知发送）；独立于渲染进程，窗口关闭或渲染进程崩溃时仍有记录；单文件 20 MB 自动滚动为 `main.log.1`。**它是取证副本而非数据源**：不进系统日志页、不参与导出 / 上传 / 7 天保留，界面可见日志以 IndexedDB 为准（`AGENTS.md` §1.3） |

导出与上传的日志行均包含 `event` 与 `meta` 字段，Agent 追踪事件以 `[AGENT_MODEL_STARTED]` 等事件名标识，`meta.agent` 内含 `traceId` / `runId` / `sequence` 与完整 payload：`model` 类事件携带 `request`（发给模型的完整消息列表）与 `response`（模型原始回复），敏感信息按 `sensitiveTextMask` 统一脱敏，单字段超过 8 KB 截断并标注原始长度。

客户机回传时请同时提供：① 系统日志页「上传日志」后的 OSS 对象键（或「导出」的本地文件）；② `logs/main.log`；③ 复现问题的时间段与订单号。

### 开发员管理端（admin-web）

`admin-web/` 是一个独立的纯前端 SPA（Vite + React 19 + Tailwind v4），供开发员在本机运行，与 Electron 渲染层解耦构建：

| 页面 | 能力 | 登录 |
| :--- | :--- | :--- |
| 版本管理 | 拖入 `release/desktop/` 三件套，解析 `latest.yml` 校验版本后经平台预签名直传 OSS；发布到平台（`POST /toolkit/admin/toolbox/apps/smart-link/versions`，二次确认，不可逆）；查询平台已登记的最新版本 | 需要（OAuth device code，token 只存 sessionStorage） |
| 日志分析 | 拖入客户机回收的 `.log`，浏览器内解析；按 Agent run 回放模型完整输入/输出；token 用量、耗时分位、失败率、按提示词版本对比 | 不需要（纯本地，不上传） |

```bash
cd admin-web && npm install && npm run dev   # http://127.0.0.1:3100
```

安装包下载、从 OSS 拉取日志两项**当前未做**——平台 OSS 尚未开放文件下载 / list。详见 `docs/architecture/admin-web-design.md` §6。

---

## 📁 核心项目目录结构

```text
Smart-Link/
├── AGENTS.md                 # 协同开发规范与治理指引 (Fail-Fast 与测试准则)
├── README.md                 # 项目文档与快速指南
├── package.json              # 依赖与脚本
├── vite.config.ts            # Vite 6 + Tailwind CSS v4 配置
├── electron/                 # Electron 桌面原生主进程与预加载脚本
│   ├── main.ts               # 主进程入口 (单实例锁、生命周期、安全防御、IPC 路由)
│   ├── preload.ts            # 预加载脚本 (window.host 安全白名单隔离)
│   └── tsconfig.json         # 主进程 TypeScript 编译配置
├── docs/                     # 架构设计、渠道调研与工程技术文档索引
└── src/
    ├── main.tsx              # 前端挂载入口
    ├── App.tsx               # 桌面主框架与 Tab 导航
    ├── types/                # 全局领域类型与契约定义 (ToolkitOrder, HostBridgeApi 等)
    ├── utils/                # 纯函数计算工具库 (orderHelpers, template 等)
    ├── services/             # 客户端 SDK (*Api.ts)、桌面 IPC 网关 (*Bridge.ts) 与日志存储
    ├── crawler/              # 自动化采集与值守引擎 (Playwright, DutyOrchestrationEngine, MeituanRunner)
    ├── store/                # Redux Toolkit 全局状态管理中心与 IndexedDB 幂等落库中间件
    └── components/           # 业务视图组件体系
        ├── common/           # 通用原子组件 (Modal, StatusBadge, EmptyState 等)
        ├── orders/           # 订单值守工作区 (OrderTable, ChannelDutyPanel, EditOrderDrawer 等)
        ├── channels/         # 渠道映射与备注模板配置
        ├── hotels/           # 酒店匹配与房态同步
        ├── products/         # 房型与价格规则映射
        ├── sidebar/          # 侧边栏导航与版本更新指示
        └── logs/             # 系统全链路运行日志中枢控制台
```

---

## 🛡️ 开发准则

所有参与开发的人员与 AI 代理均需严格遵守 `AGENTS.md` 规范：
1. **严格类型安全**：全面启用 Strict TypeScript，严禁使用 `any`。
2. **禁止静默兜底 (Fail-Fast)**：遇到异常绝不静默捕获或伪造假数据，必须直面暴露并置为失败/待人工核对状态。
3. **诚实与严密的测试**：禁止无实质断言的假性测试，确保数据流真实可靠。
4. **统一设计规范**：严格遵循西软品牌科技蓝色彩系统，杜绝未经统筹的第三方色系。
