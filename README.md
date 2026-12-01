<p align="center">
  <img src="build/icon.png" width="96" height="96" alt="ServiceDeck Logo" />
</p>

<h1 align="center">ServiceDeck</h1>

<p align="center">
  基于 <strong>Rust + Tauri v2 + React</strong> 构建的本地多服务统一启动器与实时日志控制台（单文件仅 ~7 MB，极低内存占用，支持系统托盘）。
</p>

---

## 界面预览

### 主界面 · 实时彩色日志控制台
![实时日志控制台](docs/screenshots/console.png)

### 编排组聚合日志 & `Ctrl+K` 命令面板
![编排组聚合日志与命令面板](docs/screenshots/group-logs.png)

### 环境预设 & 运行环境管理（JDK / Node / Maven）
![环境配置与运行环境管理](docs/screenshots/env-runtime.png)

---

## 核心特性

- **选择即启动，状态一目了然**：顶部快捷栏直接选择服务或编排组及目标环境（`dev` / `test` / `prod` 等），已启动环境自动置灰提示「✓ 已启动」，切换环境时自动高亮提示一键重启生效。
- **高性能实时日志控制台**：
  - 完整 ANSI 256 / TrueColor 彩色渲染，自动兼容 UTF-8 与 Windows GB18030 防中文乱码。
  - `Ctrl+F` 实时关键字搜索与高亮、正则、区分大小写、**仅看匹配行**过滤。
  - 日志级别一键筛选（`全部` / `ERROR` / `WARN` / `INFO` / `DEBUG`），侧边栏实时错误/警告角标。
  - **服务编排组聚合日志**：同一控制台交错查看整组服务日志，彩色 `[服务名]` 标签支持筛选与直达跳转。
  - 智能自动滚屏、自动换行、时间戳/行号切换、字号调整、复制/导出 `.log`、运行中发送 `stdin`、URL 自动可点击。
- **智能运行环境管理（JDK / Node.js / Maven）**：
  - 自动识别项目版本要求（`pom.xml`、`build.gradle(.kts)`、`.java-version`、`.nvmrc`、`package.json`）。
  - 自动扫描本机 `PATH`、`JAVA_HOME`、`~/.jdks`、`nvm` 等已有环境。
  - 缺少对应版本时支持 **手动选择本地目录** 或 **指定文件夹一键下载免安装绿色版**（内置国内高速镜像），启动时自动注入 `JAVA_HOME` / `MAVEN_HOME` / `PATH`，互不干扰系统全局环境。
- **灵活的配置环境体系**：支持多套环境预设、项目内 `.env.*` 与 Spring `application-*.yml` / `.properties` 自动读取、可复用全局环境变量组 + 单服务覆盖，以及最终生效命令与变量来源预览。
- **工作区自动扫描 & 端口一键释放**：原生目录选择框一键发现 Java / Node 项目，内置本机监听端口冲突检测与 `taskkill /T /F` 进程树清理。
- **内置 MCP Server（AI 时代联动）**：
  - 原生提供 Streamable HTTP 端点（`http://127.0.0.1:19527/mcp`）与 `ServiceDeck.exe --mcp` Stdio 桥接模式，Cursor / Claude Code / Codex / Antigravity 可直接接入。
  - 提供 13 个工具，支持 AI 实时查询服务状态、检索过滤 `ERROR` 日志堆栈、一键重启服务或释放端口；支持 **只读模式 / 完整控制模式** 一键切换与实时调用审计记录。
- **纯 Rust + Tauri 原生轻量桌面体验**：支持系统托盘、点击日志链接调用默认浏览器打开、退出时自动清理所有子进程树。

---

## 下载与使用

前往 [**Releases 页面**](https://github.com/xiaoshi164/service-deck/releases) 下载最新版 Windows 程序：

- **`ServiceDeck-Tauri-Portable-*.exe`**：单文件绿色免安装版（约 7 MB），双击即用。
- **`ServiceDeck-Tauri-Setup-*.exe`**：标准 Windows 安装包（约 3 MB），支持创建桌面与开始菜单快捷方式。

> 首次运行内置了演示服务（Spring Boot 风格 + Vite 前端与全栈编排组），点击「一键加载演示服务体验日志」即可立刻体验全部日志与环境切换功能。

## 本地开发

```bash
npm install
npm run dev
```
