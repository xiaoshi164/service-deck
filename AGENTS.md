# AGENTS.md — ServiceDeck Engineering & Harness Guide

ServiceDeck (`service-launcher/`) is a local service orchestrator, runtime manager, log console, and **MCP Runtime Harness** built with **React + Vite** and **dual backends**:
- **Dev backend**: Node.js + Express (`server/`) — used by `npm run dev` / `npm start`
- **Release backend**: Rust + Tauri v2 + Axum (`src-tauri/src/`) — packaged into Windows EXE via `.github/workflows/build-exe.yml`

---

## 1. Repository Map & Dual-Backend Parity Table

Every backend behavior change MUST stay synchronized across both backends unless explicitly platform-only.

| Concern | Shared / UI | Node Backend (`server/`) | Rust Backend (`src-tauri/src/`) |
| :--- | :--- | :--- | :--- |
| Data models | `shared/types.ts` | imports `shared/types.js` | `models.rs` |
| Root-cause diagnosis | `shared/errorDiagnosis.ts` (re-exported by `src/lib/errorDiagnosis.ts`) | `mcp.ts` | `diagnosis.rs` |
| HTTP / WS API & Auth | `src/lib/api.ts` | `index.ts` | `server.rs` |
| MCP Server & Runtime Harness | `src/components/McpModal.tsx` | `mcp.ts` | `mcp.rs` + `main.rs` (stdio bridge) |
| Process tree & readiness | — | `processManager.ts` | `process_manager.rs` |
| Port inspection & kill | `src/components/PortManagerDrawer.tsx` | `portManager.ts` | `port_manager.rs` |
| Env & profile resolution | `src/components/EnvConfigPanel.tsx` | `envResolver.ts` | `env_resolver.rs` |
| Config atomic storage | — | `storage.ts` | `storage.rs` |
| Runtime manager | `src/components/RuntimeManagerModal.tsx` | `runtimeManager.ts` | `runtime_manager.rs` |
| Workspace scanner | `src/components/WorkspaceScannerModal.tsx` | `scanner.ts` | `scanner.rs` |
| OS Credential secrets | `src/components/EnvVarRow.tsx` | *(Rust-only)* | `secrets.rs` |
| Self-updater | `src/components/UpdateModal.tsx` | `updater.ts` | `updater.rs` |

---

## 2. Hard Architectural Invariants (Enforced by Harness)

1. **Version Sync & SemVer Policy**: `package.json`, `src-tauri/Cargo.toml`, and `src-tauri/tauri.conf.json` must share the exact same version. Never hardcode a version string in `server/mcp.ts` (use `getAppVersion()`). Bump rules:
   - Bugfix / small fix → **Patch** (`x.y.Z+1`)
   - New feature → **Minor** (`x.Y+1.0`)
   - Major product upgrade / breaking milestone → **Major** (`X+1.0.0`)
   - Release trigger: after verification passes, push `main` and push tag `v<version>` to trigger `.github/workflows/build-exe.yml` & GitHub Release.
2. **MCP Tool & Permission Parity**: Every MCP tool name and its `READ` vs `WRITE` classification must match identically across `server/mcp.ts`, `src-tauri/src/mcp.rs`, and `src/components/McpModal.tsx`.
3. **Loopback-Only Safety**: `probe_service_http` and `verify_service` HTTP probes must strictly enforce loopback targets (`127.0.0.1`, `localhost`, `[::1]`) with redirects disabled to prevent SSRF.
4. **Readonly-by-Default MCP**: `mcp.mode` defaults to `"readonly"`. All mutating tools (`start_service`, `restart_service`, `stop_service`, `start_group`, `stop_group`, `clear_logs`, `kill_port`, `verify_service`) must be blocked unless `mode === "full"`.
5. **Atomic & Non-Destructive Storage**: Config writes must be serialized and atomic. Corrupted `config.json` files must be preserved with a warning, never silently overwritten with defaults.
6. **Isolated Verification**: All automated tests must run against a temporary `SERVICEDECK_DATA_DIR` and ephemeral ports (`SERVICEDECK_PORT=0`), never modifying `data/config.json` or user processes.

---

## 3. Standard Verification Commands

Run these before concluding any change:

```bash
# Fast static check (TypeScript + dual-backend invariants)
npm run harness:check

# Full local verification loop (typecheck + build + invariants + unit tests + black-box backend E2E)
npm run harness:all

# Run black-box verification against an already-running ServiceDeck instance (e.g. Tauri EXE)
node scripts/harness/verify-backend.mjs --url http://127.0.0.1:19527 --token <AUTH_TOKEN>
```

When Rust toolchain (`cargo`) is available (or in GitHub Actions):
```bash
cargo test --manifest-path src-tauri/Cargo.toml
```

---

## 4. Runtime Harness MCP Workflow (For Downstream Projects)

ServiceDeck exposes 16 MCP tools, including 3 Runtime Harness primitives for AI coding agents:
- `diagnose_service` *(READ)*: Structured root-cause diagnosis + business stack frame without dumping raw logs.
- `probe_service_http` *(READ)*: Safe loopback-only HTTP smoke check (status, latency, body assertion).
- `verify_service` *(WRITE)*: One-shot `restart/start → waitForReady → optional HTTP health probe → automatic root-cause diagnosis` returning deterministic `verdict: "pass" | "fail"`.
