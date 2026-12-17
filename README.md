<p align="center">
  <img src="build/icon.png" width="112" height="112" alt="ServiceDeck Logo" />
</p>

<h1 align="center">ServiceDeck</h1>

<p align="center">
  <strong>Native Local Service Orchestrator, Built-in Code Editor, AI Scenario Tester & Unified MCP Hub for Windows</strong>
</p>

<p align="center">
  Built with <strong>Rust + Tauri v2 + React</strong> · ~4 MB Native Windows Installer · Built-in Runtime Manager · OS Keychain Secrets · Unified Multi-CLI MCP Hub
</p>

<p align="center">
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://github.com/xiaoshi164/service-deck/releases/latest">
    <img src="https://img.shields.io/github/v/release/xiaoshi164/service-deck?style=flat-square&color=5b7cfa&label=Release" alt="Latest Release" />
  </a>
  <img src="https://img.shields.io/badge/Platform-Windows%2010%2F11%20Only-0078D6?style=flat-square&logo=windows" alt="Windows 10/11" />
  <img src="https://img.shields.io/badge/Stack-Rust%20%2B%20Tauri%20v2-orange?style=flat-square&logo=rust" alt="Rust + Tauri v2" />
  <img src="https://img.shields.io/badge/MCP-Unified%20Hub%20%2B%20Built--in%20Server-16805c?style=flat-square" alt="MCP Ready" />
  <img src="https://img.shields.io/badge/License-MIT-4c8bf5?style=flat-square" alt="MIT License" />
</p>

---

## Interface Showcase

### Main Console · Obsidian Dark & Alabaster Light
<table>
  <tr>
    <td align="center">
      <img src="docs/screenshots/console-dark.png" alt="ServiceDeck Obsidian Dark" />
      <br />
      <sub><strong>Obsidian Dark</strong> — Material 3 Activity Rail, color groups, live TCP status & ANSI log console</sub>
    </td>
    <td align="center">
      <img src="docs/screenshots/console-light.png" alt="ServiceDeck Alabaster Light" />
      <br />
      <sub><strong>Alabaster Light</strong> — Crisp elevated light surfaces with light-tuned ANSI palette</sub>
    </td>
  </tr>
</table>

### Unified MCP Gateway Hub & AI + Playwright Scenario Testing
<table>
  <tr>
    <td align="center">
      <img src="docs/screenshots/mcp-hub.png" alt="Unified MCP Gateway Hub" />
      <br />
      <sub><strong>Unified MCP Hub</strong> — One-click gateway injection & live config status across 8 AI CLIs/IDEs</sub>
    </td>
    <td align="center">
      <img src="docs/screenshots/scenarios.png" alt="AI + Playwright Group Scenario Testing" />
      <br />
      <sub><strong>AI + Playwright Scenarios</strong> — Cross-service dependency plan, connectivity self-checks & frozen replay</sub>
    </td>
  </tr>
</table>

### Built-in Code Editor & Settings Center
<table>
  <tr>
    <td align="center">
      <img src="docs/screenshots/code-editor.png" alt="Built-in Multi-Tab Code Editor" />
      <br />
      <sub><strong>Built-in Code Editor</strong> — Service file explorer, syntax highlighting & one-click Save & Restart</sub>
    </td>
    <td align="center">
      <img src="docs/screenshots/settings-themes.png" alt="Settings Center, Accent Seed & 6 Curated Themes" />
      <br />
      <sub><strong>Settings Center</strong> — 6 themes, Accent Seed palette, Fluid/Reduced motion, Bilingual UI & DPI scaling</sub>
    </td>
  </tr>
</table>

---

## Key Capabilities

### 1. Built-in Runtime Manager (JDK / Node.js / Maven / Gradle)
- Auto-detects project requirements from `pom.xml`, `build.gradle(.kts)`, `.java-version`, `.nvmrc`, and `package.json`, and scans `PATH`, `JAVA_HOME`, `~/.jdks`, `nvm`, and custom directories.
- **Any-Version Portable Downloads**: search preset catalogs or type exact versions of JDK (`8–25`), Node.js, Maven, or Gradle to install isolated portable toolchains per service without polluting global env vars.
- **Windows Gradle Hardening**: automatic Pathing JAR classpath shortener eliminates Windows `CreateProcess error=206` ("command line too long") without breaking compiled classes or non-ASCII paths.

### 2. Real TCP Port Readiness & DAG Group Orchestration
- Monitors `127.0.0.1` / `[::1]` until a service's port genuinely accepts connections before marking it `Running`.
- Declare upstream dependencies (`dependsOn`, cycle-safe): independent services launch in parallel while downstream services wait for upstream ports.
- Tracks exact launch-to-ready duration (`⚡ 3.8s`) with delta vs. previous run.

### 3. Real-Time ANSI Console & Pinned Root-Cause Error Diagnosis
- 256/TrueColor ANSI rendering, UTF-8 + Windows GB18030 stream decoding, `Ctrl+F` regex/case/match-only search, level filters, right-click context menu, and group-wide aggregated logs.
- **Pinned Root-Cause Card**: strips Gradle/npm boilerplate to surface **Port Conflicts** (with one-click port release), **JDK Bytecode Mismatches**, **Spring Boot `APPLICATION FAILED TO START`**, **DB/Redis Auth Errors**, and **deepest `Caused by:` frames**.

### 4. Built-in Service File Explorer & Multi-Tab Code Editor
- Switch between `Console` and `File Editor` directly inside any service workspace—edit config files, SQL scripts, frontend/backend source files, hit `Ctrl+S` or **Save & Restart** without leaving ServiceDeck.
- Zero-dependency syntax highlighting for SQL, TypeScript/JavaScript/JSX/TSX, Vue/HTML, CSS/SCSS, Java/Kotlin, YAML, JSON, TOML, `.env`, and Shell scripts.
- Multi-tab bar with right-click context menu (Close, Keep Current, Close Left/Right, Close All, Copy Relative Path) and automatic per-service session persistence across switches and restarts.

### 5. AI + Playwright Cross-End Group Scenario Testing
- Enter your goal and paste test data as text or JSON. Optional analysis shows service checks, CLI output volume and time since the last output. Stop it at any time. Review or edit the suggested parameters, entry point and expected outcome. Reanalysis preserves manual changes. Test data is saved with the scenario, so omit passwords and tokens.
- Fixed values persist. Use `order-{{runId}}` for a temporary parameter. Each run shares one identifier and discards the expanded inputs when it ends. Screenshots, logs and records in the target app can retain those values.
- Select services, describe the expected behavior and start a direct AI browser run. New scenarios open a visible Chrome or Edge window by default. Follow actions and screenshots, stop the run, inspect network and service errors, or retry in the same mode.
- Use a test environment and test accounts. Actions can submit real requests. The configured AI CLI receives page content and related errors. Saved Playwright sessions apply only to script runs.
- Group-level end-to-end verification driven by local AI CLIs (Codex / Claude Code / Gemini / OpenCode / Qoder) and built-in Playwright / CDP browser automation.
- Supports AI preflight checks, live DOM exploration, deterministic frozen replay (zero AI calls on re-runs), Playwright Auth Vault for login sessions, correlated backend error extraction, and self-contained offline HTML test reports with embedded screenshots.

### 6. Unified MCP Gateway Hub & Token-Optimized Built-in MCP Server
- **Unified MCP Hub (`MCP Hub` rail tab)**: manage Stdio & HTTP upstream MCP servers in one registry, select per-server allowed tools to keep AI context lean, import existing configs from local CLIs or JSON, and inject/sync the ServiceDeck gateway non-destructively across **Claude Code CLI**, **Codex CLI (TOML)**, **Gemini CLI**, **OpenCode CLI**, **Qoder CLI**, **Cursor**, **Windsurf**, and **Antigravity** with live drift detection.
- **Token-Optimized Built-in MCP Server**: local loopback Streamable HTTP gateway (`http://127.0.0.1:19527/mcp`) and `ServiceDeck.exe --mcp` Stdio bridge with Bearer Token auth, Read-Only (~600 tokens, 8 tools) / Full Control mode toggle, compact status responses, incremental `afterId` log polling, and live audit log.

### 7. Secret Protection & Crafted Desktop Experience
- Lock sensitive env variables (`🔒`) to store them in **Windows Credential Manager** (Rust desktop) or **Windows DPAPI-sealed AES-256-GCM vault** (Node dev backend)—masked in UI and never saved in plaintext to `config.json`.
- Material 3 × HeroUI fluid desktop UI with isolated Activity Rail workspaces, frameless Tauri v2 window, system tray, parallel clean shutdown with live progress during in-app updates, 6 curated dark/light themes, dynamic **Accent Seed** color tinting, Fluid / Reduced motion mode, low-DPI font scaling (`90%–150%`), ClearType sharpness boost, and instant **English / 简体中文** UI switching.

---

## Services running in WSL

In **Add service**, select **WSL** as the execution environment, choose a distribution, and pick either a local Windows project folder (e.g. `D:\Projects\app`, automatically mapped to `/mnt/d/Projects/app`) or a folder inside the WSL distribution. Pasting a WSL folder path from File Explorer also selects its distribution. For `/mnt/<drive>/...` local projects, file browsing, editing, code search, and opening folders access the Windows host directory directly. ServiceDeck pre-fills launch commands for common Node, Maven, and Gradle projects. You can review or edit the command before saving. Install runtimes and dependencies inside the distribution. Environment presets can discover `.env` files or accept paths entered by hand.

Start, stop, restart, logs, and group startup use the usual ServiceDeck controls. Configure a port to check whether the service's Linux process group owns the listening socket. The distribution needs Bash, `setsid`, `ps`, `awk`, and `ss` (from `iproute2`) for port checks. HTTP probes and browser URLs use the Windows host's access to the WSL service. Services that create a separate process group or daemonize should be configured to run in the foreground.

## Platform Support & Release Architecture

> **Platform Scope**: Official installers target **Windows 10 / 11 (x64)**. CI also exercises the WSL process-group script on Linux.

| Distribution | Tech Stack | Purpose |
| :--- | :--- | :--- |
| **`ServiceDeck-Tauri-Setup-*.exe`** (~4 MB) | Rust + Tauri v2 NSIS installer (`rust-embed` frontend) | Official Windows installer with Start Menu & Desktop shortcuts |
| **`npm run dev`** (Node + Vite) | Express + WebSocket (`server/`) + Vite React (`src/`) | Fast local UI/API development & automated Node harness verification |

---

## Security Model & Threat Boundaries

ServiceDeck is a **high-privilege local developer tool**: by design, it launches user-configured OS commands, reads and writes files inside configured service directories, terminates local listening ports, and updates local AI CLI/IDE MCP configuration files.

To contain that blast radius to the local authenticated desktop session:
- **Loopback-Only Binding**: HTTP/WS servers bind strictly to `127.0.0.1` (never exposed to LAN).
- **Mandatory Authentication & Anti-CSRF**: Protected `/api/*`, `/ws`, and `/mcp` endpoints enforce constant-time Bearer / header / HttpOnly-cookie token verification plus strict `Host` and `Origin` allowlists.
- **Secret & Token Storage**:
  - Production Rust desktop stores both locked env secrets (`🔒`) and the local `auth.token` inside **Windows Credential Manager** (migrating and deleting legacy plaintext `auth.token` files automatically; isolated custom `SERVICEDECK_DATA_DIR` runs fall back to owner-only ACL files).
  - Node dev backend stores locked env secrets in a **Windows DPAPI-encrypted AES-256-GCM vault** (`secrets.vault.json` + `secrets.key.dpapi`) and restricts `auth.token` permissions to the current OS user.
- **Restrictive CSP & Path / SSRF Guards**: Tauri WebView and static HTML responses enforce a strict Content-Security-Policy (`script-src 'self'`, `object-src 'none'`, `frame-ancestors 'none'`). Workspace file APIs reject path traversal outside the service root; HTTP probes reject non-loopback / userinfo-spoofed URLs.

> **Important**: Never expose ServiceDeck's local port through reverse proxies or tunnels, and treat your local Windows user session as the trust boundary.

---

## Development & Verification

Before contributing or modifying the codebase, read [**`AGENTS.md`**](./AGENTS.md) and [**`.github/workflows/build-exe.yml`**](./.github/workflows/build-exe.yml) to understand the dual-backend architecture and parity invariants.

```bash
# 1. Install frontend/dev dependencies
npm ci

# 2. Fast local development (Node dev backend + Vite HMR)
npm run dev

# 3. Full verification suite (typecheck, build, static parity invariants, unit tests, isolated black-box E2E)
npm run harness:all
```

Building the **official Windows desktop binary** requires the Rust toolchain + Tauri CLI (as executed in CI):

```bash
cargo test --manifest-path src-tauri/Cargo.toml
npx @tauri-apps/cli@^2 build --bundles nsis
```

---

## License

[MIT](./LICENSE) © ServiceDeck Contributors
