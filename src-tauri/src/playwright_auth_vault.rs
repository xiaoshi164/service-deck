use crate::browser_runner::{find_local_browser_executable, resolve_target_url};
use crate::env_resolver::resolve_service_execution;
use crate::models::{
    now_ms, ActiveAuthCaptureInfo, AppConfig, GroupScenario, PlaywrightAuthRoleInfo,
    ServiceConfig, ServiceGroup, ServiceRuntimeStatus,
};
use crate::playwright_runner::{ensure_playwright_workspace_ready, playwright_workspace_dir};
use crate::port_manager::terminate_process_tree_verified;
use crate::process_manager::ProcessManager;
use crate::runtime_manager::discover_all_runtimes;
use crate::server::AppState;
use axum::extract::{Path as AxumPath, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use regex::Regex;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::UNIX_EPOCH;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, Command};
use tokio::sync::{mpsc, Mutex};

pub(crate) const SD_AUTH_CAPTURE_SCRIPT: &str = r###"import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { chromium } from '@playwright/test';

const cfgRaw = process.env.SERVICEDECK_CAPTURE_CFG;
if (!cfgRaw) {
  process.stderr.write('Missing SERVICEDECK_CAPTURE_CFG\n');
  process.exit(2);
}
const cfg = JSON.parse(cfgRaw);

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

const browser = await chromium.launch({
  headless: false,
  executablePath: cfg.browserExe,
  args: ['--no-first-run', '--no-default-browser-check'],
});

const ctxOpts = { viewport: { width: 1280, height: 820 } };
if (cfg.outFile && fs.existsSync(cfg.outFile)) {
  try {
    ctxOpts.storageState = cfg.outFile;
  } catch {
    // start clean if existing file is corrupted
  }
}

const context = await browser.newContext(ctxOpts);
const page = await context.newPage();

let finished = false;
async function cleanup(code = 0) {
  if (finished) return;
  finished = true;
  try {
    await browser.close();
  } catch {
    // ignore
  }
  process.exit(code);
}

browser.on('disconnected', () => {
  if (!finished) {
    emit({ event: 'closed' });
    finished = true;
    process.exit(0);
  }
});

try {
  await page.goto(cfg.targetUrl, { waitUntil: 'domcontentloaded', timeout: 25000 });
} catch {
  // allow manual navigation even if initial page load is slow
}

emit({ event: 'ready', url: page.url() });

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  const cmd = String(line || '').trim().toUpperCase();
  if (cmd === 'SAVE') {
    try {
      fs.mkdirSync(path.dirname(cfg.outFile), { recursive: true });
      await context.storageState({ path: cfg.outFile });
      const raw = fs.readFileSync(cfg.outFile, 'utf-8');
      const parsed = JSON.parse(raw);
      emit({
        event: 'saved',
        cookies: Array.isArray(parsed.cookies) ? parsed.cookies.length : 0,
        origins: Array.isArray(parsed.origins) ? parsed.origins.length : 0,
        bytes: Buffer.byteLength(raw, 'utf-8'),
      });
      await cleanup(0);
    } catch (err) {
      emit({ event: 'error', message: err instanceof Error ? err.message : String(err) });
      await cleanup(1);
    }
  } else if (cmd === 'CANCEL') {
    emit({ event: 'cancelled' });
    await cleanup(0);
  }
});
"###;

static CAPTURE_SEQ: AtomicU64 = AtomicU64::new(1);

pub(crate) fn safe_auth_segment(name: &str, fallback: &str) -> String {
    let mut out = String::new();
    let mut prev_underscore = false;
    for ch in name.trim().to_ascii_lowercase().chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            out.push(ch);
            prev_underscore = false;
        } else if !prev_underscore && !out.is_empty() {
            out.push('_');
            prev_underscore = true;
        }
    }
    let trimmed = out.trim_matches('_').to_string();
    if trimmed.is_empty() {
        fallback.to_string()
    } else {
        trimmed
    }
}

pub(crate) fn group_auth_states_dir(group_id: &str) -> PathBuf {
    let safe_gid: String = group_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect();
    playwright_workspace_dir().join("auth-states").join(safe_gid)
}

pub(crate) fn is_likely_secret_param_key(key: &str) -> bool {
    static SECRET_KEY_RE: OnceLock<Regex> = OnceLock::new();
    let re = SECRET_KEY_RE.get_or_init(|| {
        Regex::new(r"(?i)(pass|pwd|secret|token|cookie|auth|credential|api.?key|密码|口令|密钥|令牌)")
            .unwrap()
    });
    re.is_match(key)
}

#[derive(Debug, Default, Clone)]
pub(crate) struct ResolvedScenarioInputs {
    pub values: HashMap<String, String>,
    pub secret_keys: HashSet<String>,
    pub labels: HashMap<String, String>,
}

pub(crate) fn resolve_effective_scenario_inputs(
    group: Option<&ServiceGroup>,
    scenario: &GroupScenario,
    runtime_overrides: &HashMap<String, String>,
) -> ResolvedScenarioInputs {
    let mut out = ResolvedScenarioInputs::default();

    if let Some(grp) = group {
        if let Some(ref params) = grp.scenario_params {
            for item in params {
                let k = item.key.trim();
                if k.is_empty() {
                    continue;
                }
                if !item.value.trim().is_empty() {
                    out.values.insert(k.to_string(), item.value.clone());
                }
                if let Some(ref lbl) = item.label {
                    let t = lbl.trim();
                    if !t.is_empty() {
                        out.labels.insert(k.to_string(), t.to_string());
                    }
                }
                if item.secret == Some(true) || is_likely_secret_param_key(k) {
                    out.secret_keys.insert(k.to_string());
                }
            }
        }
    }

    if let Some(ref pre) = scenario.preflight {
        for f in &pre.inputs {
            let k = f.key.trim();
            let l = f.label.trim();
            if !k.is_empty() && !l.is_empty() {
                out.labels.insert(k.to_string(), l.to_string());
            }
        }
    }

    if let Some(ref iv) = scenario.input_values {
        for (k, v) in iv {
            let key = k.trim();
            if key.is_empty() {
                continue;
            }
            if !v.trim().is_empty() {
                out.values.insert(key.to_string(), v.clone());
            }
            if is_likely_secret_param_key(key) {
                out.secret_keys.insert(key.to_string());
            }
        }
    }

    if let Some(ref cparams) = scenario.custom_params {
        for item in cparams {
            let k = item.key.trim();
            if k.is_empty() {
                continue;
            }
            if !item.value.trim().is_empty() {
                out.values.insert(k.to_string(), item.value.clone());
            }
            if let Some(ref lbl) = item.label {
                let t = lbl.trim();
                if !t.is_empty() {
                    out.labels.insert(k.to_string(), t.to_string());
                }
            }
            if item.secret == Some(true) || is_likely_secret_param_key(k) {
                out.secret_keys.insert(k.to_string());
            }
        }
    }

    for (k, v) in runtime_overrides {
        let key = k.trim();
        if key.is_empty() {
            continue;
        }
        if !v.trim().is_empty() {
            out.values.insert(key.to_string(), v.clone());
        }
        if is_likely_secret_param_key(key) {
            out.secret_keys.insert(key.to_string());
        }
    }

    out
}

pub(crate) fn format_prompt_input_lines(resolved: &ResolvedScenarioInputs) -> String {
    let mut keys: Vec<&String> = resolved
        .values
        .iter()
        .filter(|(_, v)| !v.trim().is_empty())
        .map(|(k, _)| k)
        .collect();
    keys.sort();
    keys.into_iter()
        .map(|k| {
            let v = resolved.values.get(k).map(String::as_str).unwrap_or("");
            let lbl = resolved
                .labels
                .get(k)
                .map(|l| format!(" ({})", l))
                .unwrap_or_default();
            let k_json = serde_json::to_string(k).unwrap_or_else(|_| format!("\"{}\"", k));
            if resolved.secret_keys.contains(k) {
                format!(
                    "- {}{} [敏感凭据 · 已注入运行时]: **严禁在脚本里写死明文**，请务必通过 `sd.inputs[{}]` 读取",
                    k, lbl, k_json
                )
            } else {
                format!(
                    "- {}{}: {}（运行时也可通过 `sd.inputs[{}]` 读取）",
                    k, lbl, v, k_json
                )
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

pub(crate) fn read_auth_role_info(file_path: &Path, role: &str) -> Option<PlaywrightAuthRoleInfo> {
    let meta = fs::metadata(file_path).ok()?;
    let raw = fs::read_to_string(file_path).ok()?;
    let parsed = serde_json::from_str::<Value>(&raw).ok()?;
    let updated_at = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or_else(now_ms);
    let cookie_count = parsed
        .get("cookies")
        .and_then(|v| v.as_array())
        .map(|a| a.len())
        .unwrap_or(0);
    let origin_count = parsed
        .get("origins")
        .and_then(|v| v.as_array())
        .map(|a| a.len())
        .unwrap_or(0);
    Some(PlaywrightAuthRoleInfo {
        role: role.to_string(),
        file_path: Some(file_path.to_string_lossy().to_string()),
        updated_at,
        cookie_count,
        origin_count,
        bytes: meta.len(),
    })
}

pub(crate) fn list_group_auth_roles(group_id: &str) -> Vec<PlaywrightAuthRoleInfo> {
    let dir = group_auth_states_dir(group_id);
    let Ok(rd) = fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut roles: Vec<PlaywrightAuthRoleInfo> = rd
        .flatten()
        .filter_map(|entry| {
            let p = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            let role = name.strip_suffix(".json")?;
            read_auth_role_info(&p, role)
        })
        .collect();
    roles.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    roles
}

pub(crate) fn delete_group_auth_role(group_id: &str, role: &str) -> bool {
    let safe_role = safe_auth_segment(role, "");
    if safe_role.is_empty() {
        return false;
    }
    let target = group_auth_states_dir(group_id).join(format!("{}.json", safe_role));
    if !target.exists() {
        return false;
    }
    fs::remove_file(target).is_ok()
}

struct ActiveCaptureSession {
    info: ActiveAuthCaptureInfo,
    out_file: PathBuf,
    pid: u32,
    stdin: ChildStdin,
    events_rx: mpsc::UnboundedReceiver<Value>,
}

pub struct PlaywrightAuthVault {
    sessions: Mutex<HashMap<String, ActiveCaptureSession>>,
}

impl PlaywrightAuthVault {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            sessions: Mutex::new(HashMap::new()),
        })
    }

    pub async fn get_active_capture(&self, group_id: &str) -> Option<ActiveAuthCaptureInfo> {
        self.sessions
            .lock()
            .await
            .get(group_id)
            .map(|s| s.info.clone())
    }

    pub async fn start_capture(
        &self,
        group: &ServiceGroup,
        config: &AppConfig,
        pm: &Arc<ProcessManager>,
        role: &str,
        service_id: Option<&str>,
        start_url: Option<&str>,
        preset_name: Option<&str>,
    ) -> Result<ActiveAuthCaptureInfo, String> {
        let safe_role = safe_auth_segment(role, "");
        if safe_role.is_empty() {
            return Err("请输入有效的角色标识（例如 buyer、admin、operator）".into());
        }
        let Some(browser_exe) = find_local_browser_executable() else {
            return Err("未在本机找到 Microsoft Edge 或 Google Chrome 浏览器".into());
        };

        // Close any previous open session in this group
        if let Some(prev) = self.sessions.lock().await.remove(&group.id) {
            if prev.pid > 0 {
                let _ = terminate_process_tree_verified(&[prev.pid], 3000).await;
            }
        }

        let mut resolved_url = start_url.unwrap_or("").trim().to_string();
        if !resolved_url.to_ascii_lowercase().starts_with("http://")
            && !resolved_url.to_ascii_lowercase().starts_with("https://")
        {
            let member_svcs: Vec<ServiceConfig> = group
                .items
                .iter()
                .filter_map(|it| config.services.iter().find(|s| s.id == it.service_id).cloned())
                .collect();
            let target_svc = service_id
                .and_then(|sid| member_svcs.iter().find(|s| s.id == sid).cloned())
                .or_else(|| {
                    member_svcs
                        .iter()
                        .find(|s| {
                            s.port.is_some()
                                && !["api", "backend", "gateway", "server"]
                                    .iter()
                                    .any(|kw| s.name.to_ascii_lowercase().contains(kw))
                        })
                        .cloned()
                })
                .or_else(|| member_svcs.iter().find(|s| s.port.is_some()).cloned())
                .or_else(|| member_svcs.first().cloned())
                .ok_or_else(|| {
                    "当前分组内没有可用的服务，请填写完整登录 URL（如 http://127.0.0.1:5101）"
                        .to_string()
                })?;

            let eff_preset = preset_name
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .or_else(|| group.default_preset_name.clone());

            let rt = pm.get_runtime(&target_svc.id).await;
            if rt.status != ServiceRuntimeStatus::Running {
                pm.start_service(target_svc.clone(), config.clone(), None, eff_preset.clone(), false)
                    .await?;
                pm.wait_for_ready(&target_svc.id, 30_000).await;
            }
            let after_rt = pm.get_runtime(&target_svc.id).await;
            let all_runtimes = discover_all_runtimes(config).await;
            let resolved = resolve_service_execution(
                &target_svc,
                config,
                None,
                eff_preset.as_deref(),
                &all_runtimes,
            );
            let port = after_rt
                .detected_port
                .or(resolved.preview.port)
                .or(target_svc.port)
                .ok_or_else(|| format!("服务「{}」未配置端口，请直接输入完整登录地址", target_svc.name))?;
            let rel = if resolved_url.is_empty() {
                "/"
            } else {
                resolved_url.as_str()
            };
            resolved_url = resolve_target_url(Some(rel), Some(&format!("http://127.0.0.1:{}", port)))?;
        }

        ensure_playwright_workspace_ready(config).await?;
        let ws_dir = playwright_workspace_dir();
        let capture_script = ws_dir.join("sd-auth-capture.mjs");
        fs::write(&capture_script, SD_AUTH_CAPTURE_SCRIPT)
            .map_err(|e| format!("写入登录态录制脚本失败: {}", e))?;

        let auth_dir = group_auth_states_dir(&group.id);
        let _ = fs::create_dir_all(&auth_dir);
        let out_file = auth_dir.join(format!("{}.json", safe_role));

        let capture_cfg = json!({
            "browserExe": browser_exe,
            "targetUrl": resolved_url,
            "outFile": out_file.to_string_lossy(),
        });

        let mut cmd = Command::new("node");
        cmd.current_dir(&ws_dir)
            .arg(&capture_script)
            .env("PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD", "1")
            .env("SERVICEDECK_CAPTURE_CFG", capture_cfg.to_string())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("启动人工登录浏览器进程失败（请确认 Node.js 在 PATH 中）: {}", e))?;
        let pid = child.id().unwrap_or(0);
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "无法建立人工登录进程输入管道".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "无法建立人工登录进程输出管道".to_string())?;
        let mut stderr = child.stderr.take();

        let (tx, mut rx) = mpsc::unbounded_channel::<Value>();
        let tx_out = tx.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let t = line.trim();
                if t.starts_with('{') {
                    if let Ok(v) = serde_json::from_str::<Value>(t) {
                        let _ = tx_out.send(v);
                    }
                }
            }
        });
        tokio::spawn(async move {
            let mut buf = Vec::new();
            if let Some(ref mut s) = stderr {
                let _ = s.read_to_end(&mut buf).await;
            }
            let _ = child.wait().await;
            let err_str = String::from_utf8_lossy(&buf).to_string();
            let _ = tx.send(json!({ "event": "closed", "stderr": err_str }));
        });

        let ready_ev = tokio::time::timeout(std::time::Duration::from_secs(25), rx.recv())
            .await
            .map_err(|_| "打开人工登录浏览器窗口超时 (25s)".to_string())?
            .ok_or_else(|| "人工登录浏览器进程意外退出".to_string())?;

        if ready_ev.get("event").and_then(|v| v.as_str()) != Some("ready") {
            if pid > 0 {
                let _ = terminate_process_tree_verified(&[pid], 3000).await;
            }
            let detail = ready_ev
                .get("message")
                .or_else(|| ready_ev.get("stderr"))
                .and_then(|v| v.as_str())
                .unwrap_or("进程提前退出");
            return Err(format!("无法打开人工登录浏览器窗口: {}", detail));
        }

        let seq = CAPTURE_SEQ.fetch_add(1, Ordering::Relaxed);
        let info = ActiveAuthCaptureInfo {
            session_id: format!("authcap-{}-{}", now_ms(), seq),
            group_id: group.id.clone(),
            role: safe_role,
            target_url: resolved_url,
            started_at: now_ms(),
        };
        let sess = ActiveCaptureSession {
            info: info.clone(),
            out_file,
            pid,
            stdin,
            events_rx: rx,
        };
        self.sessions.lock().await.insert(group.id.clone(), sess);
        Ok(info)
    }

    pub async fn finish_capture(
        &self,
        group_id: &str,
        session_id: &str,
        action: &str,
    ) -> Result<(bool, Option<PlaywrightAuthRoleInfo>), String> {
        let maybe_sess = {
            let mut guard = self.sessions.lock().await;
            if let Some(s) = guard.get(group_id) {
                if !session_id.is_empty() && s.info.session_id != session_id {
                    None
                } else {
                    guard.remove(group_id)
                }
            } else {
                None
            }
        };

        let Some(mut sess) = maybe_sess else {
            if action == "cancel" {
                return Ok((true, None));
            }
            return Err("人工登录录制窗口已关闭或会话不存在，请重新点击打开浏览器".into());
        };

        let cmd_str = if action == "cancel" { "CANCEL\n" } else { "SAVE\n" };
        let _ = sess.stdin.write_all(cmd_str.as_bytes()).await;
        let _ = sess.stdin.flush().await;

        let ev_res = tokio::time::timeout(std::time::Duration::from_secs(15), sess.events_rx.recv()).await;
        if sess.pid > 0 {
            let _ = terminate_process_tree_verified(&[sess.pid], 3000).await;
        }

        if action == "cancel" {
            return Ok((true, None));
        }

        let ev = ev_res
            .map_err(|_| "保存登录态响应超时 (15s)".to_string())?
            .ok_or_else(|| "浏览器窗口已关闭，无法保存登录态".to_string())?;

        match ev.get("event").and_then(|v| v.as_str()) {
            Some("saved") => {
                let info = read_auth_role_info(&sess.out_file, &sess.info.role)
                    .ok_or_else(|| "保存 storageState 文件后校验失败".to_string())?;
                Ok((false, Some(info)))
            }
            Some("closed") => Err(
                "浏览器窗口在点击保存前已被关闭，请重新打开并在登录后先点「保存角色态」".into(),
            ),
            _ => Err(ev
                .get("message")
                .and_then(|v| v.as_str())
                .unwrap_or("保存登录态失败")
                .to_string()),
        }
    }
}

pub async fn list_group_auth_states_handler(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
) -> Response {
    let exists = state.config.read().await.groups.iter().any(|g| g.id == id);
    if !exists {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "未找到编排组" }))).into_response();
    }
    let roles = list_group_auth_roles(&id);
    let active_capture = state.auth_vault.get_active_capture(&id).await;
    Json(json!({ "roles": roles, "activeCapture": active_capture })).into_response()
}

pub async fn delete_group_auth_state_handler(
    State(state): State<Arc<AppState>>,
    AxumPath((id, role)): AxumPath<(String, String)>,
) -> Response {
    let exists = state.config.read().await.groups.iter().any(|g| g.id == id);
    if !exists {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "未找到编排组" }))).into_response();
    }
    let ok = delete_group_auth_role(&id, &role);
    Json(json!({ "ok": ok })).into_response()
}

pub async fn start_group_auth_capture_handler(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
    body: Option<Json<Value>>,
) -> Response {
    let cfg = state.config.read().await.clone();
    let Some(group) = cfg.groups.iter().find(|g| g.id == id).cloned() else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "未找到编排组" }))).into_response();
    };
    let b = body.map(|x| x.0).unwrap_or_else(|| json!({}));
    let role = b.get("role").and_then(|v| v.as_str()).unwrap_or("");
    let service_id = b.get("serviceId").and_then(|v| v.as_str());
    let start_url = b.get("startUrl").and_then(|v| v.as_str());
    let preset_name = b.get("presetName").and_then(|v| v.as_str());

    match state
        .auth_vault
        .start_capture(&group, &cfg, &state.pm, role, service_id, start_url, preset_name)
        .await
    {
        Ok(session) => Json(json!({ "session": session })).into_response(),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))).into_response(),
    }
}

pub async fn finish_group_auth_capture_handler(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
    body: Option<Json<Value>>,
) -> Response {
    let exists = state.config.read().await.groups.iter().any(|g| g.id == id);
    if !exists {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "未找到编排组" }))).into_response();
    }
    let b = body.map(|x| x.0).unwrap_or_else(|| json!({}));
    let session_id = b.get("sessionId").and_then(|v| v.as_str()).unwrap_or("");
    let action = b.get("action").and_then(|v| v.as_str()).unwrap_or("save");

    match state.auth_vault.finish_capture(&id, session_id, action).await {
        Ok((cancelled, role)) => {
            if cancelled {
                Json(json!({ "ok": true, "cancelled": true })).into_response()
            } else {
                Json(json!({ "ok": true, "role": role })).into_response()
            }
        }
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))).into_response(),
    }
}
