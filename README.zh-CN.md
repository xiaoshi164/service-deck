<p align="center">
  <img src="build/icon.png" width="112" height="112" alt="ServiceDeck Logo" />
</p>

<h1 align="center">ServiceDeck</h1>

<p align="center">
  <strong>面向 Windows 开发者的本地服务编排器、内置代码编辑器、AI 跨端场景测试平台与统一 MCP 管理中心</strong>
</p>

<p align="center">
  基于 <strong>Rust + Tauri v2 + React</strong> · 轻量级 Windows 安装包（约 4 MB） · 多版本运行环境管家 · 系统凭据密钥 · 多 CLI 统一 MCP 同步
</p>

<p align="center">
  <a href="./README.md">English</a> · <strong>简体中文</strong>
</p>

<p align="center">
  <a href="https://github.com/xiaoshi164/service-deck/releases/latest">
    <img src="https://img.shields.io/github/v/release/xiaoshi164/service-deck?style=flat-square&color=5b7cfa&label=最新版本" alt="Latest Release" />
  </a>
  <img src="https://img.shields.io/badge/平台-仅支持%20Windows%2010%2F11-0078D6?style=flat-square&logo=windows" alt="Windows 10/11" />
  <img src="https://img.shields.io/badge/内核-Rust%20%2B%20Tauri%20v2-orange?style=flat-square&logo=rust" alt="Rust + Tauri v2" />
  <img src="https://img.shields.io/badge/MCP-统一管理中心%20%2B%20内置%20Server-16805c?style=flat-square" alt="MCP Ready" />
  <img src="https://img.shields.io/badge/协议-MIT-4c8bf5?style=flat-square" alt="MIT License" />
</p>

---

## 界面预览

### 主界面 · 黑曜极夜（深色）与 苹果极简白（浅色）
<table>
  <tr>
    <td align="center">
      <img src="docs/screenshots/console-dark.png" alt="ServiceDeck 黑曜极夜主题" />
      <br />
      <sub><strong>黑曜极夜 (Obsidian Dark)</strong> — Material 3 左侧导轨、彩色自定义分组、实时端口探活与 ANSI 控制台</sub>
    </td>
    <td align="center">
      <img src="docs/screenshots/console-light.png" alt="ServiceDeck 苹果极简白主题" />
      <br />
      <sub><strong>苹果极简白 (Alabaster Light)</strong> — 珍珠灰侧栏、微阴影纯白卡片与浅色终端色板</sub>
    </td>
  </tr>
</table>

### 统一 MCP 网关管理与 AI + Playwright 跨端场景测试
<table>
  <tr>
    <td align="center">
      <img src="docs/screenshots/mcp-hub.png" alt="统一 MCP 网关管理中心" />
      <br />
      <sub><strong>统一 MCP 网关管理</strong> — 一键无损注入 8 款 AI CLI / IDE，实时校验配置一致性与连通状态</sub>
    </td>
    <td align="center">
      <img src="docs/screenshots/scenarios.png" alt="AI + Playwright 分组场景测试" />
      <br />
      <sub><strong>AI + Playwright 场景测试</strong> — 智能分析跨服务链路依赖、代理连通自检与 0-AI 固化回放</sub>
    </td>
  </tr>
</table>

### 内置代码编辑器与外观设置中心
<table>
  <tr>
    <td align="center">
      <img src="docs/screenshots/code-editor.png" alt="内置多标签代码编辑器" />
      <br />
      <sub><strong>内置文件与代码编辑器</strong> — 服务内嵌文件树、多标签语法高亮与「保存并重启服务」</sub>
    </td>
    <td align="center">
      <img src="docs/screenshots/settings-themes.png" alt="设置中心、主色调色板与 6 套精选主题" />
      <br />
      <sub><strong>统一设置中心</strong> — 6 套精选深浅主题、Accent Seed 主色调色板、灵动/精简动效与低分屏清晰度调节</sub>
    </td>
  </tr>
</table>

---

## 核心特性

### 1. 内置运行环境管家（JDK / Node.js / Maven / Gradle）
- 自动识别项目版本需求（`pom.xml`、`build.gradle(.kts)`、`.java-version`、`.nvmrc`、`package.json`），并扫描本机 `PATH`、`JAVA_HOME`、`~/.jdks`、`nvm` 等已有环境。
- **全版本绿色免安装下载**：内置主流 LTS 目录并支持输入任意版本号下载（优先国内高速镜像），单服务隔离注入，不污染全局环境变量。
- **Windows Java 实战护航**：自动通过 Pathing JAR 缩短长类路径，避免 Windows 下 Gradle `CreateProcess error=206` 与非 ASCII 路径启动失败问题。

### 2. TCP 端口真实探活 + 编排组 DAG 前置依赖
- 启动后异步探测 `127.0.0.1` / `[::1]` 端口真实连通状态，接受连接后才标记为「运行中」。
- 支持编排组前置依赖（`dependsOn`，自动破环），无依赖服务并行拉起，下游服务等待上游就绪后再启动，并精准记录启动耗时与对比差值。

### 3. 实时 ANSI 日志控制台 & 报错根因置顶诊断
- 完整 ANSI 256 / TrueColor 渲染、UTF-8 + Windows GB18030 流式防乱码、`Ctrl+F` 正则/大小写/仅看匹配、级别筛选、右键快捷菜单（清空日志/复制/导出）与分组聚合日志。
- **报错根因置顶卡片**：自动剥离 Gradle/npm 冗余输出，提取端口冲突（带一键释放入口）、JDK 字节码版本不匹配、Spring Boot 启动失败说明、数据库/Redis 鉴权失败及最深层业务堆栈。

### 4. 内置代码文件管理器与多标签语法高亮编辑器
- 服务页支持 `控制台 | 文件编辑` 一键切换，直接在 ServiceDeck 内浏览项目文件、修改配置/SQL/前后端代码，`Ctrl+S` 保存或 **「保存并重启服务」**。
- 零外部依赖语法高亮（支持 SQL、TS/TSX/JS/JSX、Vue/HTML、CSS/SCSS、Java/Kotlin、YAML、JSON、TOML、`.env`、Shell 等），适配全部深浅主题。
- 已打开标签页支持右键菜单（关闭当前、保留当前、关闭左边、关闭右边、全部关闭、复制相对路径），切换不同服务时自动保留各自已打开的文件标签、未保存修改与目录展开状态。

### 5. AI + Playwright 跨端分组场景测试
- 填写需求，在「我的测试数据」中粘贴文本或 JSON。点击「AI 生成参数、入口与预期」后可查看服务检查、CLI 输出量与等待时间，随时停止。AI 会建议所需服务、参数、入口和预期结果，可手动修改。重新分析会保留手动改动。数据随场景保存，请勿填写密码或令牌。
- 固定参数随场景保存。勾选「每轮生成」可用 `订单-{{runId}}` 这样的模板。同一轮共用一个编号，结束后释放临时值，重跑会换新编号。截图、日志和被测系统中的业务记录会保留。
- 选中服务，点击「AI 直接操作浏览器」即可运行，也可以跳过分析。新场景默认显示独立的 Chrome 或 Edge 窗口。工作台按动作更新进度、关键截图和错误记录，可随时终止。失败后可查看对应步骤的截图、网络请求与服务日志，再按原方式重测。
- 浏览器操作可能提交真实请求。请使用测试环境和测试账号。页面内容与关联错误会交给配置的 AI CLI。已录制的 Playwright 登录态仅用于脚本模式。
- 接入本机 AI CLI（Codex / Claude Code / Gemini / OpenCode / Qoder）与内置 Playwright / CDP 浏览器自动化，面向整个服务分组执行跨端业务场景验证。
- 支持 AI 前置检查、DOM 自动探索、冻结动作 0-AI 确定性回放、登录态凭证库（Auth Vault）、失败瞬间自动关联后端服务错误日志，并可导出内嵌截图的独立离线 HTML 测试报告。

### 6. 统一 MCP 网关管理 & 低 Token 消耗的内置 MCP Server
- **统一 MCP 管理中心（左侧导航「MCP 管理」）**：在一个地方维护全部 Stdio / HTTP 上游 MCP 服务，支持按工具精细勾选公开范围以节省模型上下文；支持从本机已有 CLI 扫描导入或粘贴 JSON 导入，并一键**无损注入同步**到 **Claude Code CLI**、**Codex CLI（TOML）**、**Gemini CLI**、**OpenCode CLI**、**Qoder CLI**、**Cursor**、**Windsurf**、**Antigravity**，实时检测配置漂移与网关连通性。
- **内置 ServiceDeck MCP Server**：提供本机回环 Streamable HTTP 网关（`http://127.0.0.1:19527/mcp`）与 `ServiceDeck.exe --mcp` Stdio 桥接，支持 Bearer Token 鉴权、只读（约 600 tokens，8 工具）/ 完整控制模式切换、精简状态响应、`afterId` 增量日志轮询与调用审计。

### 7. 系统凭据密钥保护 & 桌面体验
- 服务变量、环境覆盖变量与分组共享变量支持 **🔒 密钥锁**：Rust 正式版写入 **Windows 凭据管理器**，Node 开发版使用 **Windows DPAPI 加密保险箱（AES-256-GCM）**，`config.json` 绝不落明文。
- Material 3 × HeroUI 灵动界面设计，工作区导轨严格隔离，无边框原生 Tauri v2 窗口、系统托盘、安装更新时并行停服并实时展示进度；内置 6 套深浅主题、**Accent Seed 主色调色板**、灵动/精简动效模式、低分屏字号缩放（90%–150%）、ClearType 锐化增强以及中英文切换。

---

## 托管 WSL 服务

在 **添加服务** 中将执行环境设为 **WSL**，选择发行版并选择 Windows 本地项目目录（如 `D:\Projects\app`，会自动映射为 `/mnt/d/Projects/app`）或浏览 WSL 内部目录。也可以粘贴资源管理器里的 WSL 目录路径，ServiceDeck 会自动填入发行版；对于映射到 `/mnt/<盘符>/...` 的本地项目，文件浏览、编辑、代码搜索和打开文件夹会直接访问 Windows 本地磁盘，不绕 WSL 网络路径。常见的 Node、Maven 和 Gradle 项目会预填启动命令，可在保存前修改。运行时和依赖在发行版内安装。环境预设可以扫描或手动添加 `.env` 文件。

服务沿用原有的启停、重启、日志和分组编排入口。填写端口后，ServiceDeck 会在发行版内确认监听套接字属于该服务进程组。发行版需提供 Bash、`setsid`、`ps` 和 `awk`，端口检查需要 `iproute2` 提供的 `ss`。HTTP 探测和浏览器访问依赖 Windows 能访问该 WSL 服务。会另建进程组或转为后台守护进程的服务，请配置为前台运行。

## 平台定位与正式发布形态

> 官方安装包面向 **Windows 10 / 11（x64）**。CI 同时在 Linux 上验证 WSL 进程组脚本。

| 形态 | 技术栈 | 说明 |
| :--- | :--- | :--- |
| **`ServiceDeck-Tauri-Setup-*.exe`**（约 4 MB） | Rust + Tauri v2 NSIS 安装包（`rust-embed` 内嵌前端） | 官方标准 Windows 安装包，含快捷方式与在线升级 |
| **`npm run dev`**（开发调试模式） | Node Express (`server/`) + Vite React (`src/`) | 用于前端/接口快速联调与黑盒测试，并非正式打包形态 |

前往 [**GitHub Releases**](https://github.com/xiaoshi164/service-deck/releases/latest) 下载最新版 Windows 安装包。

---

## 安全模型与权限边界

ServiceDeck 本质上是一个**高权限本机开发编排工具**：按设计它会执行你配置的本地启动命令、读写服务目录内的项目文件、结束本机占用端口的进程，以及同步修改你本机的 AI CLI / IDE 配置文件。

为将风险收敛在本机当前登录用户的受信任桌面会话内，项目内置了以下防线：
- **仅监听本机回环**：HTTP / WebSocket 服务仅绑定 `127.0.0.1`，不向局域网暴露。
- **全量接口鉴权与防 CSRF**：受保护的 `/api/*`、`/ws`、`/mcp` 接口全部强制常量时间 Token 校验（`X-ServiceDeck-Token` / `Authorization: Bearer` / `HttpOnly` Cookie）以及严格的 `Host` 与 `Origin` 白名单检查。
- **凭据与 Token 存储加固**：
  - Rust 正式桌面端将 🔒 密钥变量与 `auth.token` 均存储在 **Windows 凭据管理器**（升级后自动迁移并清理旧版明文 `auth.token`；使用自定义 `SERVICEDECK_DATA_DIR` 隔离目录时回退至仅当前用户可读的受限文件）。
  - Node 开发后端将 🔒 密钥变量存入 **Windows DPAPI 保护的 AES-256-GCM 加密库**，并对 `auth.token` 强制收紧为仅当前用户可访问的 ACL 权限。
- **严格 CSP 与路径 / SSRF 防护**：Tauri WebView 与静态页面响应均启用严格 `Content-Security-Policy`（`script-src 'self'`、`object-src 'none'`、`frame-ancestors 'none'`）；工作区文件读写严格拦截目录穿越；HTTP 探活拦截非回环与 `userinfo@` 伪造地址。

> **使用建议**：切勿将 ServiceDeck 的本地端口通过反向代理或内网穿透暴露到公网；请始终将当前 Windows 用户会话视为信任边界。

---

## 本地开发与构建

自行运行或二次开发前，建议优先阅读 [**`AGENTS.md`**](./AGENTS.md) 与 [**`.github/workflows/build-exe.yml`**](./.github/workflows/build-exe.yml)，了解双后端（Node 开发后端 + Rust 正式后端）的对齐约束：

```bash
# 1. 安装依赖
npm ci

# 2. 启动前端 + Node 开发后端（仅用于本地调试）
npm run dev

# 3. 执行完整校验（类型检查、构建、双后端不变量、单元测试、黑盒端到端验证）
npm run harness:all
```

构建**正式 Windows 桌面端（Rust + Tauri v2）**需要本机安装 Rust 工具链与 Tauri CLI（与 CI 保持一致）：

```bash
cargo test --manifest-path src-tauri/Cargo.toml
npx @tauri-apps/cli@^2 build --bundles nsis
```

---

## 开源协议

本项目基于 [MIT](./LICENSE) 协议开源 © ServiceDeck Contributors
