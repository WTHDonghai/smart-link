# 开发员管理端设计（admin-web）

> 状态：第一期已实施（版本上传 + 发布登记 + 本地日志分析 + Agent 调用统计）；OSS 下载 / 日志拉取待平台开放
> 适用目录：`admin-web/`（独立 Vite + React 19 + Tailwind v4 SPA，纯前端，无自建后端）
> 关联文档：`auto-update-duty-resume-design.md`（更新链路与对象键规范）、`llm-agent-integration-design.md`（Agent 事件契约）

---

## 1. 定位

管理端是**开发员工具**，不是租户控制台。服务三个场景：

1. **版本发布**：把 `release/desktop/` 三件套上传到 OSS（替代命令行 `npm run release:upload`），向平台登记版本（发布到客户端自动更新源），并查询平台已登记的最新版本。
2. **日志分析**：客户机测试后回收的 `.log` 文件拖进浏览器，本地解析、浏览、按 Agent run 回放模型输入输出。
3. **Agent 调用统计**：token 用量、耗时分布、失败率、按提示词版本对比——评估大模型能力改进效果的数据依据。

**不做的事**（本期明确排除，见 §6）：OSS 文件下载、从 OSS 拉取日志。

## 2. 架构

```
┌──────────────────────────────────────────────────────────┐
│ admin-web (静态站点)                                      │
│                                                          │
│  版本管理 ──┬── OAuth device code ──► 平台网关 /identity  │
│             ├── upload/sign (预签名) ──► 平台网关 /configuration
│             ├── PUT 直传 ──────────────► OSS              │
│             └── apps/{appId}/updates ──► 平台网关 /toolkit │
│                                                          │
│  日志分析 ──── 拖入 .log → 浏览器内解析/聚合（零网络）    │
└──────────────────────────────────────────────────────────┘
```

**为什么纯前端**：仓库里已有的平台能力（OAuth device flow、文件预签名、更新描述符查询）全部可以经浏览器直接调用；管理端的使用者是开发员，单机运行，不需要多用户会话、审计、持久化服务端状态。

**复用桌面端模块的方式**：Vite `@` 别名指向仓库根目录，直接 import 桌面端的纯函数：

| 管理端用到的桌面端模块 | 用途 |
| --- | --- |
| `src/utils/logExport.ts` | 日志行格式（反向解析的依据；测试里用它生成输入做 round-trip） |
| `src/types/agent.ts` | `AgentTraceEventMeta` 契约与 `readAgentTraceMeta` 校验 |
| `src/services/desktopReleaseManifest.ts` | `latest.yml` 解析、对象键构造（本次从 `desktopReleaseUploadApi.ts` 抽出，去掉 Node 依赖） |
| `src/services/fileUploadApi.ts` | 预签名获取与直传协议 |
| `src/utils/semver.ts` | 版本排序 |

**约束**：只 import 无 Electron / IndexedDB / Node 副作用的模块。根 `tsconfig.json` 已 `exclude: ["admin-web"]`，两端类型检查互不干扰。

## 3. 登录

OAuth 2.0 Device Flow，与桌面端 `src/services/platformAuth.ts` 同协议（client_id `TOOLS`、`/identity/oauth/device/code` → `/identity/oauth/token`），但桌面端 service 有 `window.host` 守卫，纯浏览器不能复用，管理端独立实现 `admin-web/src/services/platformAuth.ts`。

| 决策 | 理由 |
| --- | --- |
| token 只存 `sessionStorage` | 关标签页即登出；开发员工具不需要长期会话 |
| 不做 refresh_token 续期 | 避免和桌面端并发续期触发服务端 refresh_token 轮换竞态（桌面端已踩过这个坑）；过期重新走 device flow |
| 过期判定预留 30 秒 skew | 不拿着临界 token 发请求 |

**部署前提**：平台网关必须允许管理端域名的跨域（CORS）。桌面端走 Electron 主进程没有这个问题，浏览器有。代码不做任何绕过；网关未放行时登录页会报「无法连接平台网关」。

## 4. 日志解析（admin-web/src/lib/logParser.ts）

把 `formatLogsForExport` 的输出解析回 `SystemLogEntry`。导出格式的标签段顺序固定：

```
[timestamp] [level] [module] [event] [method] [url] [HTTP s] [stage] [msgType:x] [orderNo:x] [taskId:x]
  message | details | params: J | response: J | result: J | meta: J
```

解析器用**顺序状态机**识别标签（而非按内容猜）：`GET` 可能是 event 也可能是 method，HTTP 方法是封闭集合所以优先匹配。

**导出格式的已知歧义**（无法在解析侧消除）：

| 歧义 | 表现 | 处理 |
| --- | --- | --- |
| message 与 details 之间是 ` | `，消息正文含 ` | ` 时 | `定位失败 \| 重试 2 次` 被拆成 message=`定位失败` + details=`重试 2 次` | 内容不丢失，两段拼回即原文；测试显式覆盖 |
| details 是自由文本，可能含 ` \| response: xxx` 伪键名 | 误切为带键尾段 | 切分点要求「键名后的值是合法 JSON」，否则并回 details |

**解析失败不抛错**：无法解析的行计入 `unparsed`，UI 单独展示，不让整份文件作废。主进程日志文件的会话横幅（`# ===== ... =====`）跳过。

## 5. Agent 统计（admin-web/src/lib/agentStats.ts）

一次模型调用在日志里是**两个事件**：`model.started`（带 `request` / `promptVersion`）+ `model.completed|failed`（带 `response` / `error`）。聚合时按 run 配对为一条记录：

- 并发 2 的产品映射 run 里 started 事件会交错（s1 started, s2 started, s1 completed, s2 completed）。产品映射的 started 与终态事件 payload **都带 `batchIndex`**，按 `batchIndex` 精确配对；诊断 run 的 payload 无批次标识，回退到 **FIFO** 配对「最早的未配对 started」（started 一定先于终态）。
- 有 started 无终态（run 中途崩溃 / 日志截断）计为 `incomplete`，不静默丢弃。
- `decision` 事件的 `category` 在 `outcomeCode`（顶层），其余结论字段在 `payload`。

## 5.1 发布（登记版本）

上传成功后，页面出现「发布版本 X 到客户端」区：填写发布说明 → 二次确认弹窗（版本 / 对象键 / 网关 / 说明）→ 调平台发布接口。**没有**「上传并发布」一键操作，也不自动发布。

契约（Apifox 2649652 / 492210278「发布应用版本」；Apifox 上请求体模型为空，字段以平台方 curl 示例为准）：

```
POST /toolkit/admin/toolbox/apps/{appId}/versions
App-Auth: bearer <accessToken>

{
  "version": "2.1.7",
  "platform": "windows",
  "objectKey": "app/release/win32/x64/2.1.7/Smart Link Auto-Setup-2.1.7-x64.exe",
  "sha512": "<latest.yml 顶层 sha512>",
  "fileSize": <latest.yml files[0].size>,
  "updateType": "NSIS",
  "releaseNotes": "<用户填写>",
  "rolloutMode": "GLOBAL"
}
```

| 决策 | 理由 |
| --- | --- |
| `sha512` / `fileSize` 取自 `latest.yml`，不用本地文件重算 | 客户端下载后用同一份 `latest.yml` 校验，必须一致 |
| 解析时校验本地安装包大小 == `latest.yml` 声明 | 拦住「三件套不是同一次打包产物」的误操作 |
| **入参不含 `downloadDirectory`** | 发布接口没有路径参数；平台按 `objectKey` 推导下载目录并在查询接口下发。早先文档写「登记时填 downloadDirectory」是错的，已修正 |
| `rolloutMode` 固定 `GLOBAL` | 示例只给了这一个值；平台若支持灰度需平台方补充取值，不猜测 |
| 不自动重试 | 发布是外部副作用；网络异常直接抛错，由用户决定是否重试 |
| 二次确认弹窗 + `Button variant="error"` | 一发布所有开了自动更新的客户端即收到推送，不可逆 |

## 6. 待平台开放的能力（明确排除在本期之外）

以下两项被问过、确认**平台当前不支持**，记录在此作为后续接入点：

| 能力 | 阻塞点 | 接入方式（平台就绪后） |
| --- | --- | --- |
| **安装包下载** | OSS 当前未开放文件下载；管理端无法生成可用的下载 URL | 平台开放 GET 预签名（或公开读）后，在版本记录表加「复制下载链接」列，对象键已有 |
| **从 OSS 拉取日志** | 文件服务只有 `upload/sign`，没有 list / download；日志文件名含毫秒时间戳，无 list 即不可发现 | 需要 list 接口，或客户端上传后写一份索引对象 `smart-link/_index/{tenantId}/{yyyyMMdd}.json`。就绪后日志分析页的「拖入文件」旁加「从 OSS 拉取」 |

注意：electron-updater 能从 `downloadDirectory` 下载，说明平台对更新链路另有下载通道或对特定路径放行，但这不是管理端能直接用的能力，不要据此假设 OSS 公开可读。

## 7. 本地记录的局限

OSS 没有 list，**版本列表只记录在本浏览器 `localStorage` 上传过的版本**（`smartlink_admin_releases`）。换浏览器 / 清缓存即丢失。对象本身不受影响。这是本期接受的折中；平台开放 list 后替换为真实列表。

## 8. 运行

```bash
cd admin-web
npm install
npm run dev      # http://127.0.0.1:3100
npm run lint     # tsc --noEmit
npm test         # vitest（jsdom；Node 22+ 需 --localstorage-file，已配在 vite.config.ts）
npm run build    # 产物 admin-web/dist/，纯静态，可部署到任意静态托管
```

**测试环境注意**：Node 22+ 自带实验性 `localStorage` 全局，未传 `--localstorage-file` 时为 `undefined` 且会盖住 jsdom 的实现。`vite.config.ts` 的 `poolOptions.forks.execArgv` 已处理。

## 9. 测试策略

- 解析器测试**直接用桌面端 `formatLogsForExport` 生成输入**做 round-trip，而不是手写格式串——导出格式一变，测试立即失败。
- Agent 统计测试用与桌面端 workflow 一致的 payload 形状构造事件。
- 服务层全部注入 `fetchImpl`，不发真实请求。
- `tests/e2e-real-artifacts.test.ts`：仓库里有 `release/desktop/` 打包产物时，用真实 `latest.yml` 跑一遍解析（CI 无产物时跳过）。

## 10. 后续建议

1. 平台开放 list / download 后，优先接日志拉取——这是「自动收集」闭环的最后一环，目前依赖开发员手动从客户机拷文件。
2. 版本记录迁到服务端（哪怕只是一个 JSON 对象），摆脱浏览器绑定。
3. 日志分析可加「按订单号聚合」视图：同一订单跨多次任务的失败/重试链路。
