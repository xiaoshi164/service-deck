<p align="center">
  <img src="build/icon.png" width="112" height="112" alt="ServiceDeck Logo" />
</p>

<h1 align="center">ServiceDeck</h1>

<p align="center">
  <strong>Lightweight, Native Local Service Orchestrator & Real-Time Log Console for Java / Spring Boot & Node.js</strong>
</p>

<p align="center">
  Built with <strong>Rust + Tauri v2 + React</strong> · ~7 MB Portable Single-EXE · Built-in Runtime Manager · OS Keychain Secrets · One-Click MCP
</p>

<p align="center">
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://github.com/xiaoshi164/service-deck/releases/latest">
    <img src="https://img.shields.io/github/v/release/xiaoshi164/service-deck?style=flat-square&color=5b7cfa&label=Release" alt="Latest Release" />
  </a>
  <img src="https://img.shields.io/badge/Platform-Windows%2010%2F11-0078D6?style=flat-square&logo=windows" alt="Windows" />
  <img src="https://img.shields.io/badge/Stack-Rust%20%2B%20Tauri%20v2-orange?style=flat-square&logo=rust" alt="Rust + Tauri v2" />
  <img src="https://img.shields.io/badge/MCP-Cursor%20%7C%20Claude%20%7C%20Codex%20%7C%20Windsurf-16805c?style=flat-square" alt="MCP Ready" />
  <img src="https://img.shields.io/badge/UI-English%20%2F%20%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-7aa2f7?style=flat-square" alt="Bilingual UI" />
</p>

---

## Interface Showcase

### Main Console · Obsidian Dark & Alabaster Light
<table>
  <tr>
    <td align="center">
      <img src="docs/screenshots/console-dark.png" alt="ServiceDeck Obsidian Dark" />
      <br />
      <sub><strong>Obsidian Dark</strong> — Frameless titlebar, custom color groups & real-time ANSI log console</sub>
    </td>
    <td align="center">
      <img src="docs/screenshots/console-light.png" alt="ServiceDeck Alabaster Light" />
      <br />
      <sub><strong>Alabaster Light</strong> — Crisp elevated light surfaces with light-tuned ANSI palette</sub>
    </td>
  </tr>
</table>

### Settings Center · 6 Designer Themes, Low-DPI Font Scale & Launch Options
<table>
  <tr>
    <td align="center">
      <img src="docs/screenshots/settings-themes.png" alt="Settings Center & 6 Curated Themes" />
      <br />
      <sub><strong>Settings Center</strong> — 6 curated themes, Bilingual UI, Font Scale (90%–150%) & ClearType boost</sub>
    </td>
    <td align="center">
      <img src="docs/screenshots/launch-env.png" alt="Launch Option Cards & Real Environment Detection" />
      <br />
      <sub><strong>Smart Launch & Real Env Scanner</strong> — Multi-module Gradle/Maven cards & zero fake profiles</sub>
    </td>
  </tr>
</table>

---

## Why ServiceDeck?

Most local process managers only run shell commands and leave you stranded when **one machine needs JDK 8, 17, and 21 alongside Gradle 7/8/9, Maven 3.6/3.9, and multiple Node.js versions**. ServiceDeck combines **IntelliJ-grade Spring Boot / Node ergonomics** with **native Rust performance (~7 MB)**:

### 1. Built-in Runtime Manager (JDK / Node.js / Maven / Gradle)
- Auto-detects project requirements from `pom.xml`, `build.gradle(.kts)`, `.java-version`, `.nvmrc`, and `package.json`.
- Scans system `PATH`, `JAVA_HOME`, `~/.jdks`, `nvm`, and custom local folders.
- **Universal Version Search & One-Click Download**: search preset catalogs or type **any exact version** of JDK (`8–25`), Node.js (`18.20.8 / 22.14.0`), Maven (`3.6.3 / 3.8.8 / 3.9.9`), or Gradle (`6.x–9.x`) to install portable editions with fast mirrors—automatically isolated per service without polluting global system env vars.
- **Windows Gradle Battle-Tested**: automatic Pathing JAR classpath shortener eliminates Windows `CreateProcess error=206` ("command line too long") without breaking compiled classes or non-ASCII paths.

### 2. Real TCP Port Readiness & DAG Group Orchestration
- **Live TCP Readiness Probing**: monitors `127.0.0.1` / `[::1]` until a service's port genuinely accepts connections before marking it `Running`.
- **DAG Dependency Graph (`dependsOn`)**: declare upstream dependencies per group member (cycle-safe)—independent services start in parallel while downstream services wait automatically for upstream ports to open.
- **Startup Duration Tracking**: displays exact launch-to-ready time (`⚡ 3.8s`) with live delta vs. your previous run (`-1.2s`).

### 3. Real-Time ANSI Console & Pinned Root-Cause Error Diagnosis
- Full 256/TrueColor ANSI rendering, UTF-8 + Windows GB18030 auto-decoding, `Ctrl+F` regex/case/match-only search, level filters (`ERROR`/`WARN`/`INFO`/`DEBUG`), and group-wide aggregated logs.
- **Pinned Failure Root-Cause Card**: when a service crashes, ServiceDeck strips Gradle/npm boilerplate and pins the real root cause at the top—identifying **Port Conflicts** (with one-click port release), **JDK Bytecode Mismatches**, **Spring Boot `APPLICATION FAILED TO START`**, **DB/Redis Auth Errors**, and **deepest `Caused by:` frames**, with one-click **Jump to Line** and **Copy Diagnosis for AI**.

### 4. OS Credential Manager Secrets & Clean Env Profiles
- Lock any service, preset, or group shared variable (`🔒`) to store its value securely in **Windows Credential Manager**—masked (`••••••••`) in UI/previews and **never written in plaintext to `config.json`**.
- Real project profile scanner reads actual `application-*.yml` / `on-profile` and `.env.*` files—never fabricates fake `dev/test/prod` presets when your project doesn't have them.

### 5. Native AI / MCP Integration (One-Click Client Setup)
- Built-in local loopback MCP server (`http://127.0.0.1:19527/mcp`) and `ServiceDeck.exe --mcp` Stdio bridge with Bearer Token authentication, Read-Only / Full Control toggle, and live audit log.
- **One-Click Auto-Install** into **Cursor**, **Claude Code**, **Codex CLI**, and **Windsurf** with safe incremental JSON/TOML merging.

### 6. Crafted Desktop Experience
- Frameless native Tauri v2 window with integrated window controls, system tray, and in-app one-click updates.
- **6 Curated Themes**: *Obsidian Dark*, *Tokyo Night*, *Catppuccin Mocha*, *Alabaster Light*, *Rosé Pine Dawn*, and *Matcha Sage*.
- **Low-DPI Friendly**: global UI Font Scale (`90%–150%`), persistent console font size, ClearType sharpness boost, and instant **English / 简体中文** language switching.

---

## Download & Install

Grab the latest Windows build from [**GitHub Releases**](https://github.com/xiaoshi164/service-deck/releases/latest):

| Package | Description |
| :--- | :--- |
| **`ServiceDeck-Tauri-Portable-*.exe`** | Single-file portable binary (~7 MB), double-click and run immediately |
| **`ServiceDeck-Tauri-Setup-*.exe`** | Standard Windows NSIS installer (~3 MB) with Start Menu & Desktop shortcuts |

> **Zero System Intrusion**: ServiceDeck never modifies `hosts`, never installs custom root CA certificates, and runs entirely locally without requiring Administrator elevation.

---

## Development

```bash
npm install
npm run dev
```

Build frontend & verify TypeScript:

```bash
npm run typecheck && npm run build
```

---

## License

MIT © ServiceDeck Contributors
