---
date: 2026-12-25
description: 移除第三方 MCP 桥接，改用 Obsidian 官方 CLI eval 访问插件只读 API 与 workspace.json 状态
status: accepted
---

# 官方 CLI 只读 API — 决策记录

> 外部 Agent 的工作目录就是笔记仓库，直接调用 Obsidian 自带 CLI 读取插件状态与能力，零第三方插件依赖。
> ✅ 已验收（2026-12-25）

## 1. 约束

- [约束] 对外能力只能通过 `app.plugins.plugins['moyu-mode'].api` 暴露，方法为 `tools`、`getCurrentWebState`、`getSelection`、`getSelectionStatus`、`getPageText`；新增方法必须同步 `src/tool-catalog.ts`，由 `verify.mjs` 断言清单与 API 一一对应 ｜ 失效条件：公共 API 破坏性改名
- [约束] 不引入 Local REST API 或任何第三方宿主依赖；不自建 HTTP/MCP 服务、不新增设置开关 ｜ 失效条件：用户明确需要跨进程非 CLI 接入
- [约束] 选区仅接受出现在页面正文（`inPage: true`）的划选文本，缓存最后一次有效划选并在主框架导航时清空 ｜ 失效条件：站点渲染方式变化
- [约束] 每次新增功能后执行 `npm run build` 并在测试库 `MoyuMode测试/` 更新对应测试笔记 ｜ 失效条件：测试库联接调整

## 2. 入口与锚点

- 启动 / 验证：`npm run build && npm run lint && node target/review/cli-public-api/verify.mjs`
- `createPublicApi` — `src/public-api.ts`，构建 `MoyuPublicApi`，挂载 `tools()`，选取激活/可见/后台网页视图并转译读取异常
- `TOOL_CATALOG` / `getToolCatalog` — `src/tool-catalog.ts`，工具自发现清单与副本返回
- `MoyuPlugin.api` — `src/main.ts:onload` 挂载，CLI 访问入口
- `MoyuWebView.getState()` / `updateNavigation()` — `src/moyu-view.ts`，把真实 `url` 持久化到 `.obsidian/workspace.json`
- `WebviewPane.getCurrentUrl()` / `getSelection()` / `getSelectionStatus()` / `getPageText()` — `src/webview-pane.ts`
- 测试库联接：`test-vault/test-plugin/.obsidian/plugins/moyu-mode` → 项目根；启用列表在测试库 `.obsidian/community-plugins.json`

## 3. 已否决的路

- Local REST API + `addMcpTool` 桥接 — 多一个第三方宿主与端口/密钥管理；Agent 已在仓库目录内，CLI 更直接。
- 插件自建 HTTP/MCP 服务 — 端口冲突、鉴权与生命周期成本不必要。
- 仅靠 `.obsidian/workspace.json` 文件契约 — 有落盘延迟且无法触发插件计算，仅作补充。

## 4. 已知边界

- `obsidian eval` 需 Obsidian 1.12+ 且用户在设置中开启 CLI（默认关闭）；权限等同插件，无沙箱。CLI 按当前工作目录匹配 vault，需在目标笔记仓库目录执行。
- 插件热重载后已打开的旧视图实例可能不具新方法，需 `obsidian command id=app:reload` 并重新打开网页标签。
- 跨域 iframe 内选区读不到；严格 CSP 禁止脚本注入的页面无法缓存与校验选区，读取会抛「无法读取网页内容」。
- 微信读书阅读页等自定义/异步渲染页面，正文不在可读 DOM，仅能读到书名与工具栏。
- 无网页标签时 `getCurrentWebState()` 返回 `null`，其余读取抛「未打开摸鱼网页标签」。
