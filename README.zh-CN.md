<p align="center">
  <img src="build/icon.png" width="112" height="112" alt="ServiceDeck Logo" />
</p>

<h1 align="center">ServiceDeck</h1>

<p align="center">
  <strong>专为 Java / Spring Boot 与 Node.js 打造的原生轻量级本地服务编排器与实时日志控制台</strong>
</p>

<p align="center">
  基于 <strong>Rust + Tauri v2 + React</strong> · 单文件仅 ~7 MB · 内置多版本运行环境管家 · 系统凭据密钥 · 一键接入 MCP
</p>

<p align="center">
  <a href="./README.md">English</a> · <strong>简体中文</strong>
</p>

<p align="center">
  <a href="https://github.com/xiaoshi164/service-deck/releases/latest">
    <img src="https://img.shields.io/github/v/release/xiaoshi164/service-deck?style=flat-square&color=5b7cfa&label=最新版本" alt="Latest Release" />
  </a>
  <img src="https://img.shields.io/badge/平台-Windows%2010%2F11-0078D6?style=flat-square&logo=windows" alt="Windows" />
  <img src="https://img.shields.io/badge/内核-Rust%20%2B%20Tauri%20v2-orange?style=flat-square&logo=rust" alt="Rust + Tauri v2" />
  <img src="https://img.shields.io/badge/MCP-Cursor%20%7C%20Claude%20%7C%20Codex%20%7C%20Windsurf-16805c?style=flat-square" alt="MCP Ready" />
  <img src="https://img.shields.io/badge/界面-简体中文%20%2F%20English-7aa2f7?style=flat-square" alt="中英文双语" />
</p>

---

## 界面预览

### 主界面 · 黑曜极夜（深色）与 苹果极简白（浅色）
<table>
  <tr>
    <td align="center">
      <img src="docs/screenshots/console-dark.png" alt="ServiceDeck 黑曜极夜主题" />
      <br />
      <sub><strong>黑曜极夜 (Obsidian Dark)</strong> — 无边框一体化顶栏、彩色自定义分组与实时 ANSI 控制台</sub>
    </td>
    <td align="center">
      <img src="docs/screenshots/console-light.png" alt="ServiceDeck 苹果极简白主题" />
      <br />
      <sub><strong>苹果极简白 (Alabaster Light)</strong> — 珍珠灰侧栏、微阴影纯白卡片与浅色终端色板</sub>
    </td>
  </tr>
</table>

### 设置中心 · 6 套精选主题、低分屏字号调节与启动卡片
<table>
  <tr>
    <td align="center">
      <img src="docs/screenshots/settings-themes.png" alt="设置中心与 6 套精选主题" />
      <br />
      <sub><strong>统一设置中心</strong> — 6 套深浅主题、中英文语言切换、界面字号缩放与 ClearType 低分屏增强</sub>
    </td>
    <td align="center">
      <img src="docs/screenshots/launch-env.png" alt="服务启动方式卡片与真实环境扫描" />
      <br />
      <sub><strong>智能启动卡片与真实环境扫描</strong> — 多模块 Gradle/Maven 任务列表、真实 Profile 识别</sub>
    </td>
  </tr>
</table>

---

## 核心特性

### 1. 内置运行环境管家（JDK / Node.js / Maven / Gradle）
- 自动识别项目版本需求（`pom.xml`、`build.gradle(.kts)`、`.java-version`、`.nvmrc`、`package.json`），并扫描本机 `PATH`、`JAVA_HOME`、`~/.jdks`、`nvm` 等已有环境。
- **四大环境全支持任意版本搜索与一键下载**：不仅内置主流 LTS 目录，还支持直接输入任意版本号下载绿色免安装版（JDK `8–25`、Node.js、Maven、Gradle，优先使用国内高速镜像），单服务隔离注入，不污染系统全局环境。
- **Windows Java 实战护航**：内置 Pathing JAR 长类路径保护，彻底解决 Windows 下 Gradle `CreateProcess error=206`（命令行太长）与中文路径找不到启动类问题；支持强制覆盖 `gradlew` / `mvnw` Wrapper。

### 2. TCP 端口真实探活 + 编排组 DAG 前置依赖
- **端口真实就绪检测**：启动后持续异步探测 `127.0.0.1` / `[::1]` 端口，真正开始接受连接才标记为「运行中」。
- **编排组前置依赖（`dependsOn`）**：可为组内服务指定上游依赖（自动破环防死锁），无依赖服务并行启动，下游服务自动等待上游端口连通后再拉起。
- **启动耗时追踪**：精准统计每次启动到就绪的耗时（`⚡ 3.8s`），重启后自动对比上次显示变快/变慢差值。

### 3. 高性能实时日志控制台 & 报错根因置顶诊断
- 完整 ANSI 256 / TrueColor 彩色渲染、UTF-8 + Windows GB18030 防乱码、`Ctrl+F` 正则/大小写/仅看匹配、级别筛选（`ERROR`/`WARN`/`INFO`/`DEBUG`）、分组聚合日志、URL 自动可点击。
- **报错根因置顶诊断卡片**：服务异常退出时，自动过滤 Gradle / npm 尾部废话，精准提取**端口占用冲突（带一键释放端口入口）**、**JDK 字节码版本不兼容**、**Spring Boot `APPLICATION FAILED TO START`**、**数据库/Redis 连接鉴权失败**以及**最深层 `Caused by:` 异常与业务代码行**，支持 **「定位日志行」** 与 **「一键复制诊断给 AI」**。

### 4. 系统凭据密钥保护 & 真实项目环境扫描
- 服务变量、环境覆盖变量、分组共享变量均支持开启 **🔒 密钥锁**：界面自动密码打码（支持按需点击 👁️ 查看），保存时直接写入 **Windows 凭据管理器**，`config.json` 与预览界面绝不落明文。
- 真实解析项目中的 `application-*.yml`、`on-profile` 与 `.env.*`，未扫描到环境配置时绝不凭空虚构 `dev/test/prod`。

### 5. AI / MCP 一键接入（Cursor / Claude Code / Codex / Windsurf）
- 原生内置本机回环 MCP Server（`http://127.0.0.1:19527/mcp`）与 `ServiceDeck.exe --mcp` Stdio 桥接，支持 Bearer Token 鉴权、只读/完整控制模式切换与实时调用审计。
- 设置页支持 **一键自动写入 / 更新 / 移除** Cursor、Claude Code、Codex CLI、Windsurf 配置文件，安全增量合并，不破坏你原有的其他 MCP 服务。

### 6. 精致桌面体验与低分屏优化
- 无边框原生 Tauri v2 窗口、系统托盘常驻、退出自动清理全进程树、应用内一键检查与热更新。
- **6 套精选深浅主题**：黑曜极夜、东京夜色、摩卡微醺、苹果极简白、玫瑰晨曦、松烟浅绿。
- **低分屏清晰适配**：支持 **90%–150% 全局界面字号缩放**、日志终端独立字号调节、**Windows ClearType 次像素锐化增强**，以及设置内 **简体中文 / English** 一键切换。

---

## 下载与使用

前往 [**GitHub Releases**](https://github.com/xiaoshi164/service-deck/releases/latest) 下载最新版 Windows 程序：

| 安装包 | 说明 |
| :--- | :--- |
| **`ServiceDeck-Tauri-Portable-*.exe`** | 单文件绿色免安装版（约 7 MB），双击即用 |
| **`ServiceDeck-Tauri-Setup-*.exe`** | 标准 Windows NSIS 安装包（约 3 MB），支持桌面与开始菜单快捷方式 |

> **零系统侵入**：不修改 `hosts`、不安装系统根证书、不需要管理员权限，企业办公电脑放心使用。

---

## 本地开发

```bash
npm install
npm run dev
```

类型检查与生产构建：

```bash
npm run typecheck && npm run build
```

---

## License

MIT © ServiceDeck Contributors
