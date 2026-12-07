use crate::ai_browser_explorer::ai_explore_service_browser;
use crate::ai_cli::{
    ai_analyze_service_scenarios, ai_diagnose_service, ai_generate_service_testdata,
    get_ai_cli_status, install_ai_cli, test_ai_cli, update_ai_cli_config,
};
use crate::browser_runner::get_scenario_artifact;
use crate::dependency_manager::{
    cancel_service_setup, get_service_deps, inspect_service_dependencies, run_service_setup,
    start_service_setup, update_npm_registry, RunSetupOptions,
};
use crate::env_resolver::resolve_service_execution;
use crate::group_scenario_runner::{
    cancel_group_scenario_run, list_group_scenario_runs, preflight_group_scenario_handler,
    run_group_scenario, GroupScenarioRunner,
};
use crate::mcp::{
    get_mcp_status, install_mcp_client, list_mcp_clients, mcp_delete_handler, mcp_get_handler,
    mcp_post_handler, uninstall_mcp_client, update_mcp_config,
};
use crate::mcp_hub::{
    get_mcp_hub, import_mcp_hub_from_clients, sync_mcp_hub_to_clients, update_mcp_hub,
};
use crate::models::{
    now_ms, AppConfig, ConfigLoadWarning, EnvGroup, McpCallRecord, RuntimeDownloadTask,
    RuntimeKind, ServiceConfig, ServiceGroup, ServiceType, UpdateCheckResult, UpdateDownloadTask,
    WsServerMessage,
};
use crate::updater::{
    apply_downloaded_update, check_for_updates, current_version, open_updates_folder,
    start_update_download,
};
use crate::workspace_files::{
    get_service_file_content, get_service_file_tree, save_service_file_content,
};
use crate::playwright_auth_vault::{
    delete_group_auth_state_handler, finish_group_auth_capture_handler,
    list_group_auth_states_handler, start_group_auth_capture_handler, PlaywrightAuthVault,
};
use crate::port_manager::{kill_process_tree, list_listening_ports_with_context};
use crate::process_manager::ProcessManager;
use crate::runtime_manager::{
    detect_project_runtime_requirement, discover_all_runtimes, download_and_install_runtime,
    inspect_runtime_directory, invalidate_runtime_cache, runtime_catalog,
};
use crate::scanner::{
    inspect_project_environments, inspect_project_launch_options, scan_workspace_directory,
};
use crate::scenario_runner::{suggest_scenario_commands, ScenarioRunner};
use tauri::Manager;
use crate::storage::{
    backup_corrupted_config_and_reset, default_runtime_storage_dir, ensure_demo_services_installed,
    load_config_detailed, load_or_create_auth_token, save_config, write_instance_info,
    InstanceInfo,
};
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path as AxumPath, Query, Request, State};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post, put};
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use rust_embed::Embed;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU16, AtomicU64, Ordering};
use std::sync::Arc;
use tokio::sync::{broadcast, Mutex, RwLock};

#[derive(Embed)]
#[folder = "../dist"]
struct FrontendAssets;

pub enum CommitError {
    NotFound(String),
    BadRequest(String),
    ConfigCorrupted(String),
    SaveFailed(String),
}

impl CommitError {
    pub fn into_response(self) -> Response {
        match self {
            CommitError::NotFound(m) => err_json(StatusCode::NOT_FOUND, m),
            CommitError::BadRequest(m) => err_json(StatusCode::BAD_REQUEST, m),
            CommitError::ConfigCorrupted(m) => err_json(StatusCode::CONFLICT, m),
            CommitError::SaveFailed(m) => err_json(StatusCode::INTERNAL_SERVER_ERROR, m),
        }
    }

    pub fn into_message(self) -> String {
        match self {
            CommitError::NotFound(m)
            | CommitError::BadRequest(m)
            | CommitError::ConfigCorrupted(m)
            | CommitError::SaveFailed(m) => m,
        }
    }
}

pub struct AppState {
    pub config: RwLock<AppConfig>,
    pub config_warning: RwLock<Option<ConfigLoadWarning>>,
    pub config_write_lock: Mutex<()>,
    pub auth_token: String,
    pub pm: Arc<ProcessManager>,
    pub scenario_runner: Arc<ScenarioRunner>,
    pub group_scenario_runner: Arc<GroupScenarioRunner>,
    pub auth_vault: Arc<PlaywrightAuthVault>,
    pub ws_tx: broadcast::Sender<String>,
    pub download_tasks: RwLock<HashMap<String, RuntimeDownloadTask>>,
    pub mcp_calls: RwLock<VecDeque<McpCallRecord>>,
    pub next_mcp_call_id: AtomicU64,
    pub server_port: AtomicU16,
    pub update_check: RwLock<Option<UpdateCheckResult>>,
    pub update_task: RwLock<UpdateDownloadTask>,
    pub app_handle: RwLock<Option<tauri::AppHandle>>,
}

impl AppState {
    pub fn new() -> Arc<Self> {
        let (ws_tx, _) = broadcast::channel::<String>(4096);
        let pm = ProcessManager::new(ws_tx.clone());
        let scenario_runner = ScenarioRunner::new(Arc::clone(&pm), ws_tx.clone());
        let group_scenario_runner = GroupScenarioRunner::new(Arc::clone(&pm), ws_tx.clone());
        let auth_vault = PlaywrightAuthVault::new();
        let loaded = load_config_detailed();
        let auth_token = load_or_create_auth_token().unwrap_or_else(|e| {
            eprintln!("[ServiceDeck] auth token init fallback: {}", e);
            format!("sd-ephemeral-{}-{}", std::process::id(), now_ms())
        });
        Arc::new(Self {
            config: RwLock::new(loaded.config),
            config_warning: RwLock::new(loaded.warning),
            config_write_lock: Mutex::new(()),
            auth_token,
            pm,
            scenario_runner,
            group_scenario_runner,
            auth_vault,
            ws_tx,
            download_tasks: RwLock::new(HashMap::new()),
            mcp_calls: RwLock::new(VecDeque::new()),
            next_mcp_call_id: AtomicU64::new(1),
            server_port: AtomicU16::new(19527),
            update_check: RwLock::new(None),
            update_task: RwLock::new(UpdateDownloadTask::default()),
            app_handle: RwLock::new(None),
        })
    }

    pub async fn set_app_handle(&self, handle: tauri::AppHandle) {
        *self.app_handle.write().await = Some(handle);
    }

    pub fn broadcast(&self, msg: &WsServerMessage) {
        if let Ok(text) = serde_json::to_string(msg) {
            let _ = self.ws_tx.send(text);
        }
    }

    /// Transactional, serialized config update:
    /// 1. Refuses writes when existing config.json failed to load/parse so broken files are never overwritten.
    /// 2. Mutates a cloned candidate config.
    /// 3. Persists atomically to disk FIRST.
    /// 4. Commits to memory and broadcasts ConfigUpdated ONLY AFTER disk persistence succeeds.
    pub async fn commit_config<F, R>(&self, mutate: F) -> Result<(AppConfig, R), CommitError>
    where
        F: FnOnce(&mut AppConfig) -> Result<R, CommitError>,
    {
        let _guard = self.config_write_lock.lock().await;
        if self.config_warning.read().await.is_some() {
            return Err(CommitError::ConfigCorrupted(
                "配置文件存在读取或解析异常，已禁止覆盖写入以防丢失原数据。请手动修复 config.json 后重启，或点击顶部「备份损坏文件并重置」。".into(),
            ));
        }

        let mut candidate = self.config.read().await.clone();
        let out = mutate(&mut candidate)?;

        let sealed_and_saved = tokio::task::spawn_blocking(move || -> Result<AppConfig, String> {
            crate::secrets::seal_config_secrets(&mut candidate)?;
            save_config(&candidate)?;
            Ok(candidate)
        })
        .await
        .map_err(|e| CommitError::SaveFailed(format!("保存配置任务异常: {}", e)))?
        .map_err(|e| CommitError::SaveFailed(format!("保存配置失败: {}", e)))?;

        *self.config.write().await = sealed_and_saved.clone();
        self.broadcast(&WsServerMessage::ConfigUpdated {
            config: sealed_and_saved.clone(),
        });
        Ok((sealed_and_saved, out))
    }
}

fn err_json(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(json!({ "error": msg.into() }))).into_response()
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn is_allowed_host(host: &str) -> bool {
    let h = host.trim().to_ascii_lowercase();
    if h.starts_with('[') {
        return h == "[::1]" || h.starts_with("[::1]:");
    }
    let hostname = h.split(':').next().unwrap_or("");
    hostname == "127.0.0.1" || hostname == "localhost"
}

fn is_allowed_origin(origin: &str, actual_port: u16) -> bool {
    let o = origin.trim().trim_end_matches('/').to_ascii_lowercase();
    let allowed = [
        format!("http://127.0.0.1:{}", actual_port),
        format!("http://localhost:{}", actual_port),
        "http://127.0.0.1:5179".to_string(),
        "http://localhost:5179".to_string(),
        "tauri://localhost".to_string(),
        "http://tauri.localhost".to_string(),
    ];
    allowed.iter().any(|a| a == &o)
}

fn extract_bearer_token(headers: &HeaderMap) -> Option<String> {
    let val = headers.get(header::AUTHORIZATION)?.to_str().ok()?.trim();
    if val.len() > 7 && val[..7].eq_ignore_ascii_case("bearer ") {
        let tok = val[7..].trim();
        if !tok.is_empty() {
            return Some(tok.to_string());
        }
    }
    None
}

fn extract_header_token(headers: &HeaderMap) -> Option<String> {
    headers
        .get("x-servicedeck-token")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn extract_cookie_token(headers: &HeaderMap) -> Option<String> {
    let raw = headers.get(header::COOKIE)?.to_str().ok()?;
    for pair in raw.split(';') {
        let p = pair.trim();
        if let Some(rest) = p.strip_prefix("sd_token=") {
            let v = rest.trim();
            if !v.is_empty() {
                return Some(v.to_string());
            }
        }
    }
    None
}

fn has_valid_auth(headers: &HeaderMap, expected: &str) -> bool {
    let exp_bytes = expected.as_bytes();
    if let Some(tok) = extract_bearer_token(headers) {
        if constant_time_eq(tok.as_bytes(), exp_bytes) {
            return true;
        }
    }
    if let Some(tok) = extract_header_token(headers) {
        if constant_time_eq(tok.as_bytes(), exp_bytes) {
            return true;
        }
    }
    if let Some(tok) = extract_cookie_token(headers) {
        if constant_time_eq(tok.as_bytes(), exp_bytes) {
            return true;
        }
    }
    false
}

fn apply_cors_headers(resp: &mut Response, origin: &str) {
    if let Ok(val) = HeaderValue::from_str(origin) {
        let h = resp.headers_mut();
        h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, val);
        h.insert(header::VARY, HeaderValue::from_static("Origin"));
        h.insert(
            header::ACCESS_CONTROL_ALLOW_CREDENTIALS,
            HeaderValue::from_static("true"),
        );
        h.insert(
            header::ACCESS_CONTROL_ALLOW_HEADERS,
            HeaderValue::from_static(
                "Content-Type, Authorization, X-ServiceDeck-Token, Mcp-Session-Id",
            ),
        );
        h.insert(
            header::ACCESS_CONTROL_ALLOW_METHODS,
            HeaderValue::from_static("GET, POST, PUT, DELETE, OPTIONS"),
        );
    }
}

async fn security_middleware(
    State(state): State<Arc<AppState>>,
    req: Request,
    next: Next,
) -> Response {
    let path = req.uri().path().to_string();
    let method = req.method().clone();
    let actual_port = state.server_port.load(Ordering::Relaxed);

    // 1. Strict loopback Host validation (blocks DNS rebinding)
    if let Some(host_hdr) = req.headers().get(header::HOST).and_then(|v| v.to_str().ok()) {
        if !is_allowed_host(host_hdr) {
            return err_json(
                StatusCode::FORBIDDEN,
                "Forbidden: non-loopback Host header rejected",
            );
        }
    }

    // 2. Strict Origin & Sec-Fetch-Site validation (blocks cross-origin REST/WS/MCP)
    let origin_opt = req
        .headers()
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let sec_fetch_site = req
        .headers()
        .get("sec-fetch-site")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_ascii_lowercase());

    if let Some(ref origin) = origin_opt {
        if !is_allowed_origin(origin, actual_port) {
            return err_json(
                StatusCode::FORBIDDEN,
                "Forbidden: cross-origin request rejected",
            );
        }
    }

    let is_health = path == "/api/health";
    let is_protected =
        (path.starts_with("/api/") && !is_health) || path == "/ws" || path == "/mcp";

    if is_protected && sec_fetch_site.as_deref() == Some("cross-site") {
        return err_json(
            StatusCode::FORBIDDEN,
            "Forbidden: cross-site request rejected",
        );
    }

    // Handle preflight OPTIONS only for verified allowed loopback origins
    if method == Method::OPTIONS {
        let mut resp = StatusCode::NO_CONTENT.into_response();
        if let Some(ref origin) = origin_opt {
            apply_cors_headers(&mut resp, origin);
        }
        return resp;
    }

    // 3. Local authentication for all control, WebSocket, and MCP endpoints
    if is_protected && !has_valid_auth(req.headers(), &state.auth_token) {
        let mut resp = if path == "/mcp" {
            (
                StatusCode::UNAUTHORIZED,
                Json(json!({
                    "jsonrpc": "2.0",
                    "id": Value::Null,
                    "error": {
                        "code": -32001,
                        "message": "Unauthorized: missing or invalid ServiceDeck local auth token"
                    }
                })),
            )
                .into_response()
        } else {
            err_json(
                StatusCode::UNAUTHORIZED,
                "Unauthorized: missing or invalid ServiceDeck local auth token",
            )
        };
        if let Some(ref origin) = origin_opt {
            apply_cors_headers(&mut resp, origin);
        }
        return resp;
    }

    let should_set_cookie = method == Method::GET
        && (path == "/" || path == "/index.html")
        && origin_opt.is_none()
        && sec_fetch_site.as_deref() != Some("cross-site");

    let mut resp = next.run(req).await;

    if should_set_cookie {
        let cookie_val = format!(
            "sd_token={}; HttpOnly; SameSite=Strict; Path=/",
            state.auth_token
        );
        if let Ok(hv) = HeaderValue::from_str(&cookie_val) {
            resp.headers_mut().append(header::SET_COOKIE, hv);
        }
        resp.headers_mut().insert(
            HeaderName::from_static("x-frame-options"),
            HeaderValue::from_static("DENY"),
        );
        resp.headers_mut().insert(
            HeaderName::from_static("content-security-policy"),
            HeaderValue::from_static("frame-ancestors 'none'"),
        );
    }

    if let Some(ref origin) = origin_opt {
        apply_cors_headers(&mut resp, origin);
    }

    resp
}

pub async fn start_axum_server(state: Arc<AppState>, preferred_port: u16) -> Result<u16, String> {
    let app = Router::new()
        .route("/ws", get(ws_handler))
        .route(
            "/mcp",
            post(mcp_post_handler)
                .get(mcp_get_handler)
                .delete(mcp_delete_handler),
        )
        .route("/api/mcp/status", get(get_mcp_status))
        .route("/api/mcp/config", put(update_mcp_config))
        .route("/api/mcp-hub", get(get_mcp_hub).put(update_mcp_hub))
        .route("/api/mcp-hub/import", post(import_mcp_hub_from_clients))
        .route("/api/mcp-hub/sync", post(sync_mcp_hub_to_clients))
        .route("/api/mcp/clients", get(list_mcp_clients))
        .route("/api/mcp/install-client", post(install_mcp_client))
        .route("/api/mcp/uninstall-client", post(uninstall_mcp_client))
        .route("/api/secrets/reveal", post(reveal_secret))
        .route("/api/health", get(health))
        .route("/api/bootstrap", get(bootstrap))
        .route(
            "/api/config/reset-after-backup",
            post(reset_config_after_backup),
        )
        .route("/api/demo/install", post(install_demo))
        // Services
        .route("/api/services", post(create_service))
        .route("/api/services/batch-import", post(batch_import_services))
        .route("/api/services/batch-action", post(batch_action))
        .route(
            "/api/services/{id}",
            put(update_service).delete(delete_service),
        )
        .route("/api/services/{id}/preview-env", post(preview_env))
        .route(
            "/api/services/{id}/detect-runtime",
            post(detect_service_runtime),
        )
        .route(
            "/api/services/{id}/refresh-envs",
            post(refresh_service_envs),
        )
        .route("/api/services/{id}/start", post(start_service))
        .route("/api/services/{id}/deps", get(get_service_deps))
        .route("/api/services/{id}/setup", post(run_service_setup))
        .route("/api/services/{id}/stop", post(stop_service))
        .route("/api/services/{id}/restart", post(restart_service))
        .route("/api/services/{id}/stdin", post(send_stdin))
        .route("/api/services/{id}/logs", get(get_logs))
        .route("/api/services/{id}/logs/clear", post(clear_logs))
        .route("/api/services/{id}/files/tree", get(get_service_file_tree))
        .route("/api/services/{id}/files/content", get(get_service_file_content).put(save_service_file_content))
        .route("/api/services/{id}/diagnose-ai", post(ai_diagnose_service))
        .route("/api/services/{id}/scenarios/runs", get(list_scenario_runs))
        .route(
            "/api/services/{id}/scenarios/suggestions",
            get(get_scenario_suggestions),
        )
        .route(
            "/api/services/{id}/scenarios/{scenarioId}/run",
            post(run_service_scenario),
        )
        .route(
            "/api/services/{id}/scenarios/runs/{runId}/cancel",
            post(cancel_scenario_run),
        )
        .route(
            "/api/scenarios/artifacts/{runId}/{file}",
            get(get_scenario_artifact),
        )
        .route(
            "/api/services/{id}/scenarios/ai-analyze",
            post(ai_analyze_service_scenarios),
        )
        .route(
            "/api/services/{id}/scenarios/ai-testdata",
            post(ai_generate_service_testdata),
        )
        .route(
            "/api/services/{id}/scenarios/ai-explore",
            post(ai_explore_service_browser),
        )
        // AI CLI Settings
        .route("/api/ai-cli/status", get(get_ai_cli_status))
        .route("/api/ai-cli/config", put(update_ai_cli_config))
        .route("/api/ai-cli/test", post(test_ai_cli))
        .route("/api/ai-cli/install", post(install_ai_cli))
        .route("/api/settings/npm-registry", put(update_npm_registry))
        .route("/api/logs/multi", post(get_multi_logs))
        // Env Groups
        .route("/api/env-groups", post(create_env_group))
        .route(
            "/api/env-groups/{id}",
            put(update_env_group).delete(delete_env_group),
        )
        // Service Groups
        .route("/api/groups", post(create_group))
        .route("/api/groups/{id}", put(update_group).delete(delete_group))
        .route("/api/groups/{id}/start", post(start_group))
        .route("/api/groups/{id}/stop", post(stop_group))
        .route("/api/groups/{id}/restart", post(restart_group))
        .route("/api/groups/{id}/scenarios/preflight", post(preflight_group_scenario_handler))
        .route("/api/groups/{id}/scenarios/runs", get(list_group_scenario_runs))
        .route("/api/groups/{id}/scenarios/{scenarioId}/run", post(run_group_scenario))
        .route("/api/groups/{id}/scenarios/runs/{runId}/cancel", post(cancel_group_scenario_run))
        .route("/api/groups/{id}/scenarios/auth-states", get(list_group_auth_states_handler))
        .route("/api/groups/{id}/scenarios/auth-states/{role}", delete(delete_group_auth_state_handler))
        .route("/api/groups/{id}/scenarios/auth-states/capture/start", post(start_group_auth_capture_handler))
        .route("/api/groups/{id}/scenarios/auth-states/capture/finish", post(finish_group_auth_capture_handler))
        // Scanner & System
        .route("/api/scan", post(scan_directory))
        .route("/api/system/pick-folder", post(pick_folder))
        .route("/api/system/inspect-launch-options", post(inspect_launch_options_handler))
        // Desktop Window Controls (frameless Tauri window)
        .route("/api/window/state", get(get_window_state))
        .route("/api/window/minimize", post(window_minimize))
        .route("/api/window/toggle-maximize", post(window_toggle_maximize))
        .route("/api/window/close", post(window_close))
        .route("/api/window/start-dragging", post(window_start_dragging))
        // Runtimes
        .route("/api/runtimes", get(list_runtimes))
        .route("/api/runtimes/rescan", post(rescan_runtimes))
        .route("/api/runtimes/storage-dir", put(set_storage_dir))
        .route("/api/runtimes/add-dir", post(add_runtime_dir))
        .route("/api/runtimes/download", post(download_runtime))
        .route("/api/runtimes/{id}", delete(delete_runtime))
        // Ports
        .route("/api/ports", get(list_ports))
        .route("/api/ports/kill", post(kill_port))
        // Online Updater
        .route("/api/update/status", get(get_update_status))
        .route("/api/update/check", get(check_update))
        .route("/api/update/download", post(download_update))
        .route("/api/update/apply", post(apply_update))
        .route("/api/update/open-folder", post(open_update_folder))
        // Static frontend fallback
        .fallback(serve_static)
        .layer(middleware::from_fn_with_state(
            Arc::clone(&state),
            security_middleware,
        ))
        .with_state(Arc::clone(&state));

    let listener = match tokio::net::TcpListener::bind(("127.0.0.1", preferred_port)).await {
        Ok(l) => l,
        Err(_) => tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .map_err(|e| e.to_string())?,
    };
    let actual_port = listener.local_addr().map_err(|e| e.to_string())?.port();
    state.server_port.store(actual_port, Ordering::Relaxed);

    let instance_info = InstanceInfo {
        pid: std::process::id(),
        port: actual_port,
        endpoint: format!("http://127.0.0.1:{}/mcp", actual_port),
        started_at: now_ms(),
        engine: "rust-tauri".into(),
        version: current_version().into(),
    };
    if let Err(e) = write_instance_info(&instance_info) {
        eprintln!("[ServiceDeck] failed to write instance.json: {}", e);
    }

    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    Ok(actual_port)
}

async fn serve_static(uri: Uri) -> Response {
    let raw_path = uri.path().trim_start_matches('/');
    let path = if raw_path.is_empty() {
        "index.html"
    } else {
        raw_path
    };

    let asset = FrontendAssets::get(path).or_else(|| FrontendAssets::get("index.html"));
    match asset {
        Some(content) => {
            let mime = mime_guess::from_path(path).first_or_octet_stream();
            ([(header::CONTENT_TYPE, mime.as_ref())], content.data).into_response()
        }
        None => (StatusCode::NOT_FOUND, "Not Found").into_response(),
    }
}

async fn ws_handler(ws: WebSocketUpgrade, State(state): State<Arc<AppState>>) -> Response {
    ws.on_upgrade(move |socket| handle_ws(socket, state))
}

async fn handle_ws(socket: WebSocket, state: Arc<AppState>) {
    let (mut sender, mut receiver) = socket.split();
    let services = state.config.read().await.services.clone();
    let runtimes = state.pm.get_all_runtimes(&services).await;
    if let Ok(snap) = serde_json::to_string(&WsServerMessage::Snapshot { runtimes }) {
        if sender.send(Message::Text(snap.into())).await.is_err() {
            return;
        }
    }

    let mut rx = state.ws_tx.subscribe();
    let state_send = Arc::clone(&state);
    let mut send_task = tokio::spawn(async move {
        let mut ping_interval = tokio::time::interval(std::time::Duration::from_secs(20));
        ping_interval.tick().await;
        loop {
            tokio::select! {
                recv_res = rx.recv() => {
                    match recv_res {
                        Ok(msg) => {
                            if sender.send(Message::Text(msg.into())).await.is_err() {
                                break;
                            }
                        }
                        Err(broadcast::error::RecvError::Lagged(_)) => {
                            // Never drop the WebSocket sender on burst lag; resync latest state and keep streaming.
                            let cfg = state_send.config.read().await.clone();
                            let rts = state_send.pm.get_all_runtimes(&cfg.services).await;
                            if let Ok(cfg_msg) = serde_json::to_string(&WsServerMessage::ConfigUpdated { config: cfg }) {
                                if sender.send(Message::Text(cfg_msg.into())).await.is_err() {
                                    break;
                                }
                            }
                            if let Ok(snap_msg) = serde_json::to_string(&WsServerMessage::Snapshot { runtimes: rts }) {
                                if sender.send(Message::Text(snap_msg.into())).await.is_err() {
                                    break;
                                }
                            }
                        }
                        Err(broadcast::error::RecvError::Closed) => break,
                    }
                }
                _ = ping_interval.tick() => {
                    if sender.send(Message::Ping(Vec::<u8>::new().into())).await.is_err() {
                        break;
                    }
                }
            }
        }
    });

    let mut recv_task = tokio::spawn(async move {
        while let Some(frame) = receiver.next().await {
            match frame {
                Ok(Message::Close(_)) | Err(_) => break,
                _ => {}
            }
        }
    });

    tokio::select! {
        _ = &mut send_task => {
            recv_task.abort();
        }
        _ = &mut recv_task => {
            send_task.abort();
        }
    }
}

async fn health(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    Json(json!({
        "ok": true,
        "app": "servicedeck",
        "pid": std::process::id(),
        "port": state.server_port.load(Ordering::Relaxed),
        "engine": "rust-tauri",
        "version": current_version()
    }))
}

async fn bootstrap(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let cfg = state.config.read().await.clone();
    let warning = state.config_warning.read().await.clone();
    let runtimes = state.pm.get_all_runtimes(&cfg.services).await;
    Json(json!({
        "config": cfg,
        "runtimes": runtimes,
        "configWarning": warning
    }))
}

async fn reset_config_after_backup(State(state): State<Arc<AppState>>) -> Response {
    let _guard = state.config_write_lock.lock().await;
    let res = tokio::task::spawn_blocking(backup_corrupted_config_and_reset).await;
    match res {
        Ok(Ok((fresh, backup_path))) => {
            *state.config.write().await = fresh.clone();
            *state.config_warning.write().await = None;
            state.broadcast(&WsServerMessage::ConfigUpdated {
                config: fresh.clone(),
            });
            let runtimes = state.pm.get_all_runtimes(&fresh.services).await;
            Json(json!({
                "config": fresh,
                "runtimes": runtimes,
                "backupPath": backup_path,
                "configWarning": Value::Null
            }))
            .into_response()
        }
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, e),
        Err(e) => err_json(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("重置配置任务失败: {}", e),
        ),
    }
}

async fn install_demo(State(state): State<Arc<AppState>>) -> Response {
    match state
        .commit_config(|cfg| {
            ensure_demo_services_installed(cfg).map_err(CommitError::SaveFailed)
        })
        .await
    {
        Ok((cfg, ())) => {
            let runtimes = state.pm.get_all_runtimes(&cfg.services).await;
            Json(json!({ "config": cfg, "runtimes": runtimes })).into_response()
        }
        Err(e) => e.into_response(),
    }
}

fn build_service_from_value(v: Value, now: u64) -> Result<ServiceConfig, String> {
    let name = v
        .get("name")
        .and_then(|x| x.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or("服务名称不能为空")?
        .to_string();
    let cwd = v
        .get("cwd")
        .and_then(|x| x.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or("工作目录不能为空")?
        .to_string();
    let command = v
        .get("command")
        .and_then(|x| x.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or("启动命令不能为空")?
        .to_string();

    let svc_type: ServiceType = v
        .get("type")
        .cloned()
        .and_then(|x| serde_json::from_value(x).ok())
        .unwrap_or(ServiceType::Custom);

    let presets = v
        .get("presets")
        .cloned()
        .and_then(|x| serde_json::from_value::<Vec<crate::models::EnvPreset>>(x).ok())
        .unwrap_or_default();

    let active_preset_id = v
        .get("activePresetId")
        .and_then(|x| x.as_str())
        .map(str::to_string)
        .or_else(|| presets.first().map(|p| p.id.clone()));

    let required_runtime = v
        .get("requiredRuntime")
        .cloned()
        .and_then(|x| serde_json::from_value(x).ok())
        .or_else(|| detect_project_runtime_requirement(&cwd, Some(&svc_type)));

    Ok(ServiceConfig {
        id: v
            .get("id")
            .and_then(|x| x.as_str())
            .map(str::to_string)
            .unwrap_or_else(|| format!("svc-{}-{}", now, rand_suffix())),
        name,
        r#type: svc_type,
        category: v
            .get("category")
            .and_then(|x| x.as_str())
            .map(str::to_string),
        cwd,
        command,
        args: v.get("args").and_then(|x| x.as_str()).map(str::to_string),
        port: v.get("port").and_then(|x| x.as_u64()).map(|n| n as u16),
        spring_build_tool: v
            .get("springBuildTool")
            .and_then(|x| x.as_str())
            .map(str::to_string),
        jvm_args: v
            .get("jvmArgs")
            .and_then(|x| x.as_str())
            .map(str::to_string),
        spring_config_files: v
            .get("springConfigFiles")
            .cloned()
            .and_then(|x| serde_json::from_value(x).ok())
            .unwrap_or_default(),
        discovered_env_files: v
            .get("discoveredEnvFiles")
            .cloned()
            .and_then(|x| serde_json::from_value(x).ok())
            .unwrap_or_default(),
        env_group_ids: v
            .get("envGroupIds")
            .cloned()
            .and_then(|x| serde_json::from_value(x).ok())
            .unwrap_or_default(),
        vars: v
            .get("vars")
            .cloned()
            .and_then(|x| serde_json::from_value(x).ok())
            .unwrap_or_default(),
        presets,
        active_preset_id,
        ready_pattern: v
            .get("readyPattern")
            .and_then(|x| x.as_str())
            .map(str::to_string),
        required_runtime,
        java_runtime_id: v
            .get("javaRuntimeId")
            .and_then(|x| x.as_str())
            .map(str::to_string),
        node_runtime_id: v
            .get("nodeRuntimeId")
            .and_then(|x| x.as_str())
            .map(str::to_string),
        maven_runtime_id: v
            .get("mavenRuntimeId")
            .and_then(|x| x.as_str())
            .map(str::to_string),
        gradle_runtime_id: v
            .get("gradleRuntimeId")
            .and_then(|x| x.as_str())
            .map(str::to_string),
        setup_command: v
            .get("setupCommand")
            .and_then(|x| x.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        auto_setup_on_missing: v.get("autoSetupOnMissing").and_then(|x| x.as_bool()),
        scenarios: v
            .get("scenarios")
            .cloned()
            .and_then(|x| serde_json::from_value(x).ok())
            .unwrap_or_default(),
        created_at: now,
        updated_at: now,
    })
}

fn rand_suffix() -> String {
    let n = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(12345);
    format!("{:x}", n)
}

async fn create_service(State(state): State<Arc<AppState>>, Json(body): Json<Value>) -> Response {
    let now = now_ms();
    let svc = match build_service_from_value(body, now) {
        Ok(s) => s,
        Err(e) => return err_json(StatusCode::BAD_REQUEST, e),
    };
    match state
        .commit_config(|cfg| {
            let created_id = svc.id.clone();
            cfg.services.push(svc);
            Ok(created_id)
        })
        .await
    {
        Ok((cfg, created_id)) => {
            if let Some(sealed) = cfg.services.into_iter().find(|s| s.id == created_id) {
                Json(sealed).into_response()
            } else {
                err_json(StatusCode::INTERNAL_SERVER_ERROR, "创建服务后未找到记录")
            }
        }
        Err(e) => e.into_response(),
    }
}

async fn batch_import_services(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Response {
    let items = body
        .get("services")
        .and_then(|s| s.as_array())
        .cloned()
        .unwrap_or_default();
    let now = now_ms();
    match state
        .commit_config(|cfg| {
            let mut created = Vec::new();
            for (i, v) in items.into_iter().enumerate() {
                if let Ok(mut svc) = build_service_from_value(v, now + i as u64) {
                    svc.id = format!("svc-{}-{}", now + i as u64, i);
                    cfg.services.push(svc.clone());
                    created.push(svc);
                }
            }
            Ok(created)
        })
        .await
    {
        Ok((cfg, created)) => Json(json!({ "created": created, "config": cfg })).into_response(),
        Err(e) => e.into_response(),
    }
}

async fn update_service(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
    Json(patch): Json<Value>,
) -> Response {
    match state
        .commit_config(|cfg| {
            let Some(svc) = cfg.services.iter_mut().find(|s| s.id == id) else {
                return Err(CommitError::NotFound("未找到对应服务".into()));
            };
            let mut base_val = serde_json::to_value(&*svc)
                .map_err(|_| CommitError::BadRequest("配置格式无效".into()))?;
            if let (Some(base_obj), Some(patch_obj)) = (base_val.as_object_mut(), patch.as_object())
            {
                for (k, v) in patch_obj {
                    if k != "id" {
                        base_obj.insert(k.clone(), v.clone());
                    }
                }
                base_obj.insert("updatedAt".into(), json!(now_ms()));
            }
            let merged = serde_json::from_value::<ServiceConfig>(base_val)
                .map_err(|_| CommitError::BadRequest("服务配置格式无效".into()))?;
            let updated_id = merged.id.clone();
            *svc = merged;
            Ok(updated_id)
        })
        .await
    {
        Ok((cfg, updated_id)) => {
            if let Some(sealed) = cfg.services.into_iter().find(|s| s.id == updated_id) {
                Json(sealed).into_response()
            } else {
                err_json(StatusCode::NOT_FOUND, "未找到对应服务")
            }
        }
        Err(e) => e.into_response(),
    }
}

async fn delete_service(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
) -> Response {
    if let Err(e) = state.pm.stop_service(&id).await {
        return err_json(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("停止服务失败，已取消删除: {}", e),
        );
    }
    match state
        .commit_config(|cfg| {
            cfg.services.retain(|s| s.id != id);
            for g in &mut cfg.groups {
                g.items.retain(|it| it.service_id != id);
            }
            Ok(())
        })
        .await
    {
        Ok(_) => Json(json!({ "ok": true })).into_response(),
        Err(e) => e.into_response(),
    }
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct PresetReq {
    preset_id: Option<String>,
    preset_name: Option<String>,
    clear_previous_logs: Option<bool>,
}

async fn preview_env(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
    body: Option<Json<PresetReq>>,
) -> Response {
    let cfg = state.config.read().await.clone();
    let Some(svc) = cfg.services.iter().find(|s| s.id == id) else {
        return err_json(StatusCode::NOT_FOUND, "未找到服务");
    };
    let req = body.map(|b| b.0).unwrap_or_default();
    let all_runtimes = discover_all_runtimes(&cfg).await;
    let res = resolve_service_execution(
        svc,
        &cfg,
        req.preset_id.as_deref(),
        req.preset_name.as_deref(),
        &all_runtimes,
    );
    Json(res.preview).into_response()
}

async fn detect_service_runtime(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
) -> Response {
    match state
        .commit_config(|cfg| {
            let Some(svc) = cfg.services.iter_mut().find(|s| s.id == id) else {
                return Err(CommitError::NotFound("未找到服务".into()));
            };
            let req = detect_project_runtime_requirement(&svc.cwd, Some(&svc.r#type));
            svc.required_runtime = req.clone();
            svc.updated_at = now_ms();
            Ok((svc.clone(), req))
        })
        .await
    {
        Ok((_, (svc, req))) => {
            Json(json!({ "service": svc, "requiredRuntime": req })).into_response()
        }
        Err(e) => e.into_response(),
    }
}

async fn refresh_service_envs(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
) -> Response {
    let target = {
        let cfg = state.config.read().await;
        cfg.services
            .iter()
            .find(|s| s.id == id)
            .map(|s| (s.cwd.clone(), s.command.clone()))
    };
    let Some((cwd, command)) = target else {
        return err_json(StatusCode::NOT_FOUND, "未找到服务");
    };

    let (spring_profiles, env_files, detected_port) = tokio::task::spawn_blocking(move || {
        inspect_project_environments(&cwd, Some(&command))
    })
    .await
    .unwrap_or_else(|_| (Vec::new(), Vec::new(), None));

    let preset_colors = [
        "#57965C", "#E5C07B", "#F75464", "#3574F0", "#C77DBB", "#2AACB8",
    ];
    let sp_for_resp = spring_profiles.clone();
    let ef_for_resp = env_files.clone();

    match state
        .commit_config(|cfg| {
            let Some(svc) = cfg.services.iter_mut().find(|s| s.id == id) else {
                return Err(CommitError::NotFound("未找到服务".into()));
            };
            let mut existing_names: std::collections::HashSet<String> = svc
                .presets
                .iter()
                .map(|p| p.name.to_lowercase())
                .collect();
            let mut existing_profiles: std::collections::HashSet<String> = svc
                .presets
                .iter()
                .filter_map(|p| p.spring_profile.as_deref())
                .map(|s| s.trim().to_lowercase())
                .filter(|s| !s.is_empty())
                .collect();

            let mut added_names: Vec<String> = Vec::new();
            let now = now_ms();

            let add_env_file_presets = |presets: &mut Vec<crate::models::EnvPreset>,
                                        existing_names: &mut std::collections::HashSet<String>,
                                        added_names: &mut Vec<String>,
                                        files_list: &[String]| {
                let has_base_env = files_list.iter().any(|x| x == ".env");
                for ef in files_list {
                    let clean_name = if ef == ".env" {
                        "default".to_string()
                    } else {
                        ef.strip_prefix(".env.").unwrap_or(ef).to_string()
                    };
                    if clean_name.is_empty() || existing_names.contains(&clean_name.to_lowercase()) {
                        continue;
                    }
                    existing_names.insert(clean_name.to_lowercase());
                    let files = if ef == ".env" {
                        vec![".env".to_string()]
                    } else if has_base_env {
                        vec![".env".to_string(), ef.clone()]
                    } else {
                        vec![ef.clone()]
                    };
                    let color = preset_colors[presets.len() % preset_colors.len()].to_string();
                    presets.push(crate::models::EnvPreset {
                        id: format!("preset-{}-{}-{}", now, added_names.len(), rand_suffix()),
                        name: clean_name.clone(),
                        color: Some(color),
                        port: None,
                        spring_profile: None,
                        jvm_args: None,
                        extra_args: None,
                        env_files: Some(files),
                        env_group_ids: None,
                        vars: Some(Vec::new()),
                    });
                    added_names.push(clean_name);
                }
            };

            if svc.r#type == ServiceType::Spring {
                for prof in &spring_profiles {
                    let key = prof.to_lowercase();
                    if existing_names.contains(&key) || existing_profiles.contains(&key) {
                        continue;
                    }
                    existing_names.insert(key.clone());
                    existing_profiles.insert(key);
                    let color = preset_colors[svc.presets.len() % preset_colors.len()].to_string();
                    svc.presets.push(crate::models::EnvPreset {
                        id: format!("preset-{}-{}-{}", now, added_names.len(), rand_suffix()),
                        name: prof.clone(),
                        color: Some(color),
                        port: None,
                        spring_profile: Some(prof.clone()),
                        jvm_args: None,
                        extra_args: None,
                        env_files: Some(Vec::new()),
                        env_group_ids: None,
                        vars: Some(Vec::new()),
                    });
                    added_names.push(prof.clone());
                }
                if spring_profiles.is_empty() && !env_files.is_empty() {
                    add_env_file_presets(
                        &mut svc.presets,
                        &mut existing_names,
                        &mut added_names,
                        &env_files,
                    );
                }
            } else {
                add_env_file_presets(
                    &mut svc.presets,
                    &mut existing_names,
                    &mut added_names,
                    &env_files,
                );
            }

            svc.discovered_env_files = env_files;
            if svc.port.is_none() {
                svc.port = detected_port;
            }
            let active_valid = svc
                .active_preset_id
                .as_deref()
                .map(|aid| svc.presets.iter().any(|p| p.id == aid))
                .unwrap_or(false);
            if !active_valid {
                svc.active_preset_id = svc.presets.first().map(|p| p.id.clone());
            }
            svc.updated_at = now;

            let total_presets = svc.presets.len();
            Ok((svc.id.clone(), added_names, total_presets))
        })
        .await
    {
        Ok((cfg, (updated_id, added_names, total_presets))) => {
            if let Some(sealed) = cfg.services.into_iter().find(|s| s.id == updated_id) {
                Json(json!({
                    "service": sealed,
                    "addedNames": added_names,
                    "totalPresets": total_presets,
                    "springProfiles": sp_for_resp,
                    "envFiles": ef_for_resp,
                }))
                .into_response()
            } else {
                err_json(StatusCode::NOT_FOUND, "未找到服务")
            }
        }
        Err(e) => e.into_response(),
    }
}

async fn start_service(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
    body: Option<Json<PresetReq>>,
) -> Response {
    let req = body.map(|b| b.0).unwrap_or_default();

    let (svc, cfg) = if let Some(ref pid) = req.preset_id {
        let should_persist = {
            let cfg_r = state.config.read().await;
            let Some(s) = cfg_r.services.iter().find(|s| s.id == id) else {
                return err_json(StatusCode::NOT_FOUND, "未找到服务");
            };
            s.presets.iter().any(|p| &p.id == pid)
                && s.active_preset_id.as_deref() != Some(pid.as_str())
        };
        if should_persist {
            match state
                .commit_config(|c| {
                    let Some(s) = c.services.iter_mut().find(|s| s.id == id) else {
                        return Err(CommitError::NotFound("未找到服务".into()));
                    };
                    s.active_preset_id = Some(pid.clone());
                    Ok(s.clone())
                })
                .await
            {
                Ok((c, s)) => (s, c),
                Err(e) => return e.into_response(),
            }
        } else {
            let cfg_r = state.config.read().await.clone();
            let Some(s) = cfg_r.services.iter().find(|s| s.id == id).cloned() else {
                return err_json(StatusCode::NOT_FOUND, "未找到服务");
            };
            (s, cfg_r)
        }
    } else {
        let cfg_r = state.config.read().await.clone();
        let Some(s) = cfg_r.services.iter().find(|s| s.id == id).cloned() else {
            return err_json(StatusCode::NOT_FOUND, "未找到服务");
        };
        (s, cfg_r)
    };

    if svc.auto_setup_on_missing == Some(true) {
        let svc_check = svc.clone();
        let dep = tokio::task::spawn_blocking(move || inspect_service_dependencies(&svc_check, false))
            .await
            .ok();
        if let Some(d) = dep {
            if d.status == "missing" && d.effective_command.is_some() {
                let opts = RunSetupOptions {
                    command: None,
                    start_after: true,
                    preset_id: req.preset_id,
                    preset_name: req.preset_name,
                    clear_previous_logs: req.clear_previous_logs.unwrap_or(false),
                    reason_label: Some("检测到缺少依赖，启动前自动准备环境".into()),
                };
                if let Err(e) =
                    start_service_setup(Arc::clone(&state.pm), svc.clone(), cfg, opts).await
                {
                    return err_json(StatusCode::INTERNAL_SERVER_ERROR, e);
                }
                let rt = state.pm.get_runtime(&svc.id).await;
                return Json(rt).into_response();
            }
        }
    }

    match state
        .pm
        .start_service(
            svc,
            cfg,
            req.preset_id,
            req.preset_name,
            req.clear_previous_logs.unwrap_or(false),
        )
        .await
    {
        Ok(rt) => Json(rt).into_response(),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

async fn stop_service(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
) -> Response {
    let _ = cancel_service_setup(&id).await;
    match state.pm.stop_service(&id).await {
        Ok(rt) => Json(rt).into_response(),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

async fn restart_service(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
    body: Option<Json<PresetReq>>,
) -> Response {
    if let Err(e) = state.pm.stop_service(&id).await {
        return err_json(StatusCode::INTERNAL_SERVER_ERROR, e);
    }
    start_service(State(state), AxumPath(id), body).await
}

#[derive(Deserialize)]
struct StdinReq {
    input: String,
}

async fn send_stdin(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<StdinReq>,
) -> Response {
    if state.pm.send_input(&id, body.input).await {
        Json(json!({ "ok": true })).into_response()
    } else {
        err_json(StatusCode::BAD_REQUEST, "服务未运行或不支持标准输入")
    }
}

#[derive(Deserialize)]
struct LogsQuery {
    limit: Option<usize>,
}

async fn get_logs(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
    Query(q): Query<LogsQuery>,
) -> impl IntoResponse {
    let entries = state.pm.get_logs(&id, q.limit).await;
    Json(json!({ "entries": entries }))
}

async fn clear_logs(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
) -> impl IntoResponse {
    state.pm.clear_logs(&id).await;
    Json(json!({ "ok": true }))
}

async fn list_scenario_runs(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
) -> Response {
    let exists = state.config.read().await.services.iter().any(|s| s.id == id);
    if !exists {
        return err_json(StatusCode::NOT_FOUND, "未找到服务");
    }
    let runs = state.scenario_runner.get_runs(&id).await;
    Json(json!({ "runs": runs })).into_response()
}

async fn get_scenario_suggestions(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
) -> Response {
    let svc = {
        let cfg = state.config.read().await;
        cfg.services.iter().find(|s| s.id == id).cloned()
    };
    let Some(svc) = svc else {
        return err_json(StatusCode::NOT_FOUND, "未找到服务");
    };
    let commands = tokio::task::spawn_blocking(move || suggest_scenario_commands(&svc))
        .await
        .unwrap_or_default();
    Json(json!({ "commands": commands })).into_response()
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct RunScenarioReq {
    preset_id: Option<String>,
}

async fn run_service_scenario(
    State(state): State<Arc<AppState>>,
    AxumPath((id, scenario_id)): AxumPath<(String, String)>,
    body: Option<Json<RunScenarioReq>>,
) -> Response {
    let cfg = state.config.read().await.clone();
    let Some(svc) = cfg.services.iter().find(|s| s.id == id).cloned() else {
        return err_json(StatusCode::NOT_FOUND, "未找到服务");
    };
    let Some(scenario) = svc
        .scenarios
        .iter()
        .find(|sc| sc.id == scenario_id)
        .cloned()
    else {
        return err_json(StatusCode::NOT_FOUND, "未找到对应测试场景");
    };
    let preset_id = body.and_then(|b| b.0.preset_id);
    let run = state
        .scenario_runner
        .start_run(svc, cfg, scenario, preset_id)
        .await;
    Json(json!({ "run": run })).into_response()
}

async fn cancel_scenario_run(
    State(state): State<Arc<AppState>>,
    AxumPath((_id, run_id)): AxumPath<(String, String)>,
) -> impl IntoResponse {
    let ok = state.scenario_runner.cancel_run(&run_id).await;
    Json(json!({ "ok": ok }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MultiLogsReq {
    service_ids: Vec<String>,
}

async fn get_multi_logs(
    State(state): State<Arc<AppState>>,
    Json(body): Json<MultiLogsReq>,
) -> impl IntoResponse {
    let mut merged = Vec::new();
    for sid in body.service_ids {
        merged.extend(state.pm.get_logs(&sid, None).await);
    }
    merged.sort_by(|a, b| a.ts.cmp(&b.ts).then(a.id.cmp(&b.id)));
    if merged.len() > 10_000 {
        let start = merged.len() - 10_000;
        merged = merged.split_off(start);
    }
    Json(json!({ "entries": merged }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BatchActionReq {
    action: String,
    service_ids: Vec<String>,
    preset_name: Option<String>,
}

async fn batch_action(
    State(state): State<Arc<AppState>>,
    Json(body): Json<BatchActionReq>,
) -> Response {
    let cfg = state.config.read().await.clone();
    let map: HashMap<String, ServiceConfig> = cfg
        .services
        .iter()
        .map(|s| (s.id.clone(), s.clone()))
        .collect();
    let mut errors = Vec::new();
    for id in body.service_ids {
        match body.action.as_str() {
            "stop" => {
                if let Err(e) = state.pm.stop_service(&id).await {
                    errors.push(format!("{}: {}", id, e));
                }
            }
            "start" => {
                if let Some(svc) = map.get(&id).cloned() {
                    if let Err(e) = state
                        .pm
                        .start_service(svc, cfg.clone(), None, body.preset_name.clone(), false)
                        .await
                    {
                        errors.push(format!("{}: {}", id, e));
                    }
                }
            }
            "restart" => {
                if let Some(svc) = map.get(&id).cloned() {
                    if let Err(e) = state.pm.stop_service(&id).await {
                        errors.push(format!("{}: {}", id, e));
                        continue;
                    }
                    if let Err(e) = state
                        .pm
                        .start_service(svc, cfg.clone(), None, body.preset_name.clone(), false)
                        .await
                    {
                        errors.push(format!("{}: {}", id, e));
                    }
                }
            }
            _ => {}
        }
    }
    if errors.is_empty() {
        Json(json!({ "ok": true })).into_response()
    } else {
        err_json(StatusCode::INTERNAL_SERVER_ERROR, errors.join("; "))
    }
}

async fn create_env_group(State(state): State<Arc<AppState>>, Json(body): Json<Value>) -> Response {
    let name = body
        .get("name")
        .and_then(|x| x.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let Some(name) = name else {
        return err_json(StatusCode::BAD_REQUEST, "环境变量组名称不能为空");
    };
    let group = EnvGroup {
        id: body
            .get("id")
            .and_then(|x| x.as_str())
            .map(str::to_string)
            .unwrap_or_else(|| format!("env-grp-{}-{}", now_ms(), rand_suffix())),
        name: name.to_string(),
        description: body
            .get("description")
            .and_then(|x| x.as_str())
            .map(str::to_string),
        color: body
            .get("color")
            .and_then(|x| x.as_str())
            .map(str::to_string)
            .or_else(|| Some("#3574F0".into())),
        vars: body
            .get("vars")
            .cloned()
            .and_then(|x| serde_json::from_value(x).ok())
            .unwrap_or_default(),
    };
    match state
        .commit_config(|cfg| {
            cfg.env_groups.push(group.clone());
            Ok(group)
        })
        .await
    {
        Ok((_, g)) => Json(g).into_response(),
        Err(e) => e.into_response(),
    }
}

async fn update_env_group(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
    Json(patch): Json<Value>,
) -> Response {
    match state
        .commit_config(|cfg| {
            let Some(g) = cfg.env_groups.iter_mut().find(|g| g.id == id) else {
                return Err(CommitError::NotFound("未找到环境变量组".into()));
            };
            let mut base = serde_json::to_value(&*g)
                .map_err(|_| CommitError::BadRequest("环境变量组格式无效".into()))?;
            if let (Some(bo), Some(po)) = (base.as_object_mut(), patch.as_object()) {
                for (k, v) in po {
                    if k != "id" {
                        bo.insert(k.clone(), v.clone());
                    }
                }
            }
            let merged = serde_json::from_value::<EnvGroup>(base)
                .map_err(|_| CommitError::BadRequest("环境变量组格式无效".into()))?;
            *g = merged.clone();
            Ok(merged)
        })
        .await
    {
        Ok((_, g)) => Json(g).into_response(),
        Err(e) => e.into_response(),
    }
}

async fn delete_env_group(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
) -> Response {
    match state
        .commit_config(|cfg| {
            cfg.env_groups.retain(|g| g.id != id);
            for s in &mut cfg.services {
                s.env_group_ids.retain(|gid| gid != &id);
                for p in &mut s.presets {
                    if let Some(ref mut gids) = p.env_group_ids {
                        gids.retain(|gid| gid != &id);
                    }
                }
            }
            Ok(())
        })
        .await
    {
        Ok(_) => Json(json!({ "ok": true })).into_response(),
        Err(e) => e.into_response(),
    }
}

async fn create_group(State(state): State<Arc<AppState>>, Json(body): Json<Value>) -> Response {
    let Some(name) = body
        .get("name")
        .and_then(|x| x.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return err_json(StatusCode::BAD_REQUEST, "编排组名称不能为空");
    };
    let grp = ServiceGroup {
        id: body
            .get("id")
            .and_then(|x| x.as_str())
            .map(str::to_string)
            .unwrap_or_else(|| format!("grp-{}-{}", now_ms(), rand_suffix())),
        name: name.to_string(),
        description: body
            .get("description")
            .and_then(|x| x.as_str())
            .map(str::to_string),
        color: body
            .get("color")
            .and_then(|x| x.as_str())
            .map(str::to_string)
            .or_else(|| Some("#3574F0".into())),
        default_preset_name: body
            .get("defaultPresetName")
            .and_then(|x| x.as_str())
            .map(str::to_string),
        launch_mode: body
            .get("launchMode")
            .and_then(|x| x.as_str())
            .map(str::to_string)
            .unwrap_or_else(|| "sequential".into()),
        items: body
            .get("items")
            .cloned()
            .and_then(|x| serde_json::from_value(x).ok())
            .unwrap_or_default(),
        vars: body
            .get("vars")
            .cloned()
            .and_then(|x| serde_json::from_value(x).ok())
            .unwrap_or_default(),
        scenarios: body
            .get("scenarios")
            .cloned()
            .and_then(|x| serde_json::from_value(x).ok()),
        scenario_params: body
            .get("scenarioParams")
            .cloned()
            .and_then(|x| serde_json::from_value(x).ok()),
    };
    match state
        .commit_config(|cfg| {
            let gid = grp.id.clone();
            cfg.groups.push(grp);
            Ok(gid)
        })
        .await
    {
        Ok((cfg, gid)) => {
            if let Some(sealed) = cfg.groups.into_iter().find(|g| g.id == gid) {
                Json(sealed).into_response()
            } else {
                err_json(StatusCode::INTERNAL_SERVER_ERROR, "创建编排组后未找到记录")
            }
        }
        Err(e) => e.into_response(),
    }
}

async fn update_group(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
    Json(patch): Json<Value>,
) -> Response {
    match state
        .commit_config(|cfg| {
            let Some(g) = cfg.groups.iter_mut().find(|g| g.id == id) else {
                return Err(CommitError::NotFound("未找到编排组".into()));
            };
            let mut base = serde_json::to_value(&*g)
                .map_err(|_| CommitError::BadRequest("编排组格式无效".into()))?;
            if let (Some(bo), Some(po)) = (base.as_object_mut(), patch.as_object()) {
                for (k, v) in po {
                    if k != "id" {
                        bo.insert(k.clone(), v.clone());
                    }
                }
            }
            let merged = serde_json::from_value::<ServiceGroup>(base)
                .map_err(|_| CommitError::BadRequest("编排组格式无效".into()))?;
            let gid = merged.id.clone();
            *g = merged;
            Ok(gid)
        })
        .await
    {
        Ok((cfg, gid)) => {
            if let Some(sealed) = cfg.groups.into_iter().find(|g| g.id == gid) {
                Json(sealed).into_response()
            } else {
                err_json(StatusCode::NOT_FOUND, "未找到编排组")
            }
        }
        Err(e) => e.into_response(),
    }
}

async fn delete_group(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
) -> Response {
    match state
        .commit_config(|cfg| {
            cfg.groups.retain(|g| g.id != id);
            Ok(())
        })
        .await
    {
        Ok(_) => Json(json!({ "ok": true })).into_response(),
        Err(e) => e.into_response(),
    }
}

async fn start_group(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
    body: Option<Json<PresetReq>>,
) -> Response {
    let cfg = state.config.read().await.clone();
    let Some(group) = cfg.groups.iter().find(|g| g.id == id).cloned() else {
        return err_json(StatusCode::NOT_FOUND, "未找到编排组");
    };
    let pname = body.and_then(|b| b.0.preset_name);
    let pm = Arc::clone(&state.pm);
    tokio::spawn(async move {
        pm.start_group(group, cfg, pname).await;
    });
    Json(json!({ "ok": true })).into_response()
}

async fn stop_group(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
) -> Response {
    let cfg = state.config.read().await.clone();
    let Some(group) = cfg.groups.iter().find(|g| g.id == id).cloned() else {
        return err_json(StatusCode::NOT_FOUND, "未找到编排组");
    };
    match state.pm.stop_group(&group).await {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

async fn restart_group(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
    body: Option<Json<PresetReq>>,
) -> Response {
    let cfg = state.config.read().await.clone();
    let Some(group) = cfg.groups.iter().find(|g| g.id == id).cloned() else {
        return err_json(StatusCode::NOT_FOUND, "未找到编排组");
    };
    if let Err(e) = state.pm.stop_group(&group).await {
        return err_json(StatusCode::INTERNAL_SERVER_ERROR, e);
    }
    let pname = body.and_then(|b| b.0.preset_name);
    let pm = Arc::clone(&state.pm);
    tokio::spawn(async move {
        pm.start_group(group, cfg, pname).await;
    });
    Json(json!({ "ok": true })).into_response()
}

#[derive(Deserialize)]
struct PathReq {
    path: String,
}

async fn scan_directory(
    State(state): State<Arc<AppState>>,
    Json(body): Json<PathReq>,
) -> Response {
    let dir = body.path.trim().to_string();
    if dir.is_empty() {
        return err_json(StatusCode::BAD_REQUEST, "请输入要扫描的目录路径");
    }
    let existing = state.config.read().await.services.clone();
    match scan_workspace_directory(&dir, &existing) {
        Ok(candidates) => {
            let needs_save = !state.config.read().await.recent_scan_paths.contains(&dir);
            if needs_save {
                let dir_clone = dir.clone();
                if let Err(e) = state
                    .commit_config(|cfg| {
                        if !cfg.recent_scan_paths.contains(&dir_clone) {
                            cfg.recent_scan_paths.insert(0, dir_clone);
                            cfg.recent_scan_paths.truncate(8);
                        }
                        Ok(())
                    })
                    .await
                {
                    return e.into_response();
                }
            }
            Json(json!({ "candidates": candidates })).into_response()
        }
        Err(e) => err_json(StatusCode::BAD_REQUEST, e),
    }
}

async fn pick_folder() -> impl IntoResponse {
    let picked = rfd::AsyncFileDialog::new()
        .set_title("选择目录")
        .pick_folder()
        .await
        .map(|h| h.path().to_string_lossy().to_string());
    Json(json!({ "path": picked }))
}

async fn inspect_launch_options_handler(Json(body): Json<Value>) -> impl IntoResponse {
    let dir = body
        .get("path")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let command = body
        .get("command")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let (options, spring_profiles, env_files, port) = tokio::task::spawn_blocking(move || {
        let opts = inspect_project_launch_options(&dir);
        let (sp, ef, p) = inspect_project_environments(&dir, command.as_deref());
        (opts, sp, ef, p)
    })
    .await
    .unwrap_or_else(|_| (Vec::new(), Vec::new(), Vec::new(), None));
    Json(json!({
        "options": options,
        "springProfiles": spring_profiles,
        "envFiles": env_files,
        "port": port,
    }))
}

async fn get_window_state(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let handle = state.app_handle.read().await.clone();
    if let Some(app) = handle {
        if let Some(w) = app.get_webview_window("main") {
            let maximized = w.is_maximized().unwrap_or(false);
            return Json(json!({ "isDesktop": true, "isMaximized": maximized }));
        }
    }
    Json(json!({ "isDesktop": false, "isMaximized": false }))
}

async fn window_minimize(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    if let Some(app) = state.app_handle.read().await.clone() {
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.minimize();
        }
    }
    Json(json!({ "ok": true }))
}

async fn window_toggle_maximize(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let mut is_maximized = false;
    if let Some(app) = state.app_handle.read().await.clone() {
        if let Some(w) = app.get_webview_window("main") {
            if w.is_maximized().unwrap_or(false) {
                let _ = w.unmaximize();
                is_maximized = false;
            } else {
                let _ = w.maximize();
                is_maximized = true;
            }
        }
    }
    Json(json!({ "ok": true, "isMaximized": is_maximized }))
}

async fn window_close(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    if let Some(app) = state.app_handle.read().await.clone() {
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.close();
        }
    }
    Json(json!({ "ok": true }))
}

async fn window_start_dragging(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    if let Some(app) = state.app_handle.read().await.clone() {
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.start_dragging();
        }
    }
    Json(json!({ "ok": true }))
}

async fn list_runtimes(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let cfg = state.config.read().await.clone();
    let installed = discover_all_runtimes(&cfg).await;
    let storage_dir = cfg
        .runtime_storage_dir
        .unwrap_or_else(|| default_runtime_storage_dir().to_string_lossy().to_string());
    let active_tasks: Vec<RuntimeDownloadTask> =
        state.download_tasks.read().await.values().cloned().collect();
    Json(json!({
        "installed": installed,
        "catalog": runtime_catalog(),
        "storageDir": storage_dir,
        "activeTasks": active_tasks,
    }))
}

async fn rescan_runtimes(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    invalidate_runtime_cache();
    let cfg = state.config.read().await.clone();
    let installed = discover_all_runtimes(&cfg).await;
    let storage_dir = cfg
        .runtime_storage_dir
        .unwrap_or_else(|| default_runtime_storage_dir().to_string_lossy().to_string());
    Json(json!({ "installed": installed, "storageDir": storage_dir }))
}

async fn set_storage_dir(
    State(state): State<Arc<AppState>>,
    Json(body): Json<PathReq>,
) -> Response {
    let dir = body.path.trim();
    if dir.is_empty() {
        return err_json(StatusCode::BAD_REQUEST, "请指定有效的环境存放目录");
    }
    let resolved = PathBuf::from(dir);
    if let Err(e) = fs::create_dir_all(&resolved) {
        return err_json(StatusCode::BAD_REQUEST, e.to_string());
    }
    let resolved_str = resolved.to_string_lossy().to_string();
    let resolved_clone = resolved_str.clone();
    match state
        .commit_config(|cfg| {
            cfg.runtime_storage_dir = Some(resolved_clone);
            Ok(())
        })
        .await
    {
        Ok((cfg, ())) => {
            invalidate_runtime_cache();
            let installed = discover_all_runtimes(&cfg).await;
            Json(json!({ "storageDir": resolved_str, "installed": installed })).into_response()
        }
        Err(e) => e.into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AddRuntimeDirReq {
    path: String,
    kind: Option<RuntimeKind>,
    bind_service_id: Option<String>,
}

async fn add_runtime_dir(
    State(state): State<Arc<AppState>>,
    Json(body): Json<AddRuntimeDirReq>,
) -> Response {
    let Some(found) = inspect_runtime_directory(
        body.path.trim(),
        body.kind,
        crate::models::RuntimeSource::Manual,
    )
    .await
    else {
        return err_json(
            StatusCode::BAD_REQUEST,
            "该目录下未检测到有效的 java.exe (bin/java.exe)、node.exe、mvn.cmd (bin/mvn.cmd) 或 gradle.bat (bin/gradle.bat)",
        );
    };

    let found_clone = found.clone();
    let bind_sid = body.bind_service_id.clone();
    match state
        .commit_config(|cfg| {
            cfg.custom_runtimes.retain(|r| {
                !(r.kind == found_clone.kind
                    && r.home_dir.eq_ignore_ascii_case(&found_clone.home_dir))
            });
            cfg.custom_runtimes.push(found_clone.clone());
            if let Some(ref sid) = bind_sid {
                if let Some(svc) = cfg.services.iter_mut().find(|s| &s.id == sid) {
                    match found_clone.kind {
                        RuntimeKind::Java => svc.java_runtime_id = Some(found_clone.id.clone()),
                        RuntimeKind::Node => svc.node_runtime_id = Some(found_clone.id.clone()),
                        RuntimeKind::Maven => svc.maven_runtime_id = Some(found_clone.id.clone()),
                        RuntimeKind::Gradle => svc.gradle_runtime_id = Some(found_clone.id.clone()),
                    }
                    svc.updated_at = now_ms();
                }
            }
            Ok(())
        })
        .await
    {
        Ok((cfg, ())) => {
            invalidate_runtime_cache();
            let installed = discover_all_runtimes(&cfg).await;
            Json(json!({ "added": found, "installed": installed })).into_response()
        }
        Err(e) => e.into_response(),
    }
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct DeleteRuntimeQuery {
    delete_files: Option<bool>,
}

fn is_path_inside_dir(child: &std::path::Path, parent: &std::path::Path) -> bool {
    let Ok(c) = fs::canonicalize(child) else {
        return false;
    };
    let Ok(p) = fs::canonicalize(parent) else {
        return false;
    };
    c.starts_with(&p) && c != p
}

async fn delete_runtime(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
    Query(q): Query<DeleteRuntimeQuery>,
) -> Response {
    let delete_files = q.delete_files.unwrap_or(false);
    let cfg_snapshot = state.config.read().await.clone();
    let all_runtimes = discover_all_runtimes(&cfg_snapshot).await;
    let target_rt = all_runtimes.iter().find(|r| r.id == id).cloned();

    if delete_files {
        if let Some(ref rt) = target_rt {
            let storage_dir = cfg_snapshot
                .runtime_storage_dir
                .as_deref()
                .map(PathBuf::from)
                .unwrap_or_else(default_runtime_storage_dir);
            let rt_home = PathBuf::from(&rt.home_dir);

            if is_path_inside_dir(&rt_home, &storage_dir) {
                let dir_to_remove = rt_home
                    .parent()
                    .filter(|p| is_path_inside_dir(p, &storage_dir))
                    .map(|p| p.to_path_buf())
                    .unwrap_or(rt_home);

                if let Err(e) = fs::remove_dir_all(&dir_to_remove) {
                    return err_json(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        format!("删除目录失败（请先停止正在使用该环境的服务）: {}", e),
                    );
                }
            } else {
                return err_json(
                    StatusCode::BAD_REQUEST,
                    "出于安全保护，仅支持从磁盘删除下载到「环境下载存放目录」内的托管环境",
                );
            }
        }
    }

    match state
        .commit_config(|cfg| {
            cfg.custom_runtimes.retain(|r| r.id != id);
            for s in &mut cfg.services {
                if s.java_runtime_id.as_deref() == Some(id.as_str()) {
                    s.java_runtime_id = None;
                }
                if s.node_runtime_id.as_deref() == Some(id.as_str()) {
                    s.node_runtime_id = None;
                }
                if s.maven_runtime_id.as_deref() == Some(id.as_str()) {
                    s.maven_runtime_id = None;
                }
                if s.gradle_runtime_id.as_deref() == Some(id.as_str()) {
                    s.gradle_runtime_id = None;
                }
            }
            Ok(())
        })
        .await
    {
        Ok((cfg, ())) => {
            invalidate_runtime_cache();
            let installed = discover_all_runtimes(&cfg).await;
            Json(json!({ "installed": installed })).into_response()
        }
        Err(e) => e.into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DownloadRuntimeReq {
    catalog_id: String,
    target_dir: Option<String>,
    bind_service_id: Option<String>,
}

async fn download_runtime(
    State(state): State<Arc<AppState>>,
    Json(body): Json<DownloadRuntimeReq>,
) -> Response {
    if body.catalog_id.trim().is_empty() {
        return err_json(StatusCode::BAD_REQUEST, "请指定要下载的运行环境版本");
    }
    let target_dir = body
        .target_dir
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            state
                .config
                .try_read()
                .ok()
                .and_then(|c| c.runtime_storage_dir.clone())
        })
        .unwrap_or_else(|| default_runtime_storage_dir().to_string_lossy().to_string());

    let needs_dir_update = state
        .config
        .read()
        .await
        .runtime_storage_dir
        .as_deref()
        != Some(target_dir.as_str());
    if needs_dir_update {
        let tdir_save = target_dir.clone();
        if let Err(e) = state
            .commit_config(|cfg| {
                cfg.runtime_storage_dir = Some(tdir_save);
                Ok(())
            })
            .await
        {
            return e.into_response();
        }
    }

    let state_bg = Arc::clone(&state);
    let tdir_clone = target_dir.clone();
    let bind_sid = body.bind_service_id.clone();

    tokio::spawn(async move {
        let state_prog = Arc::clone(&state_bg);
        let res = download_and_install_runtime(
            body.catalog_id,
            tdir_clone,
            bind_sid.clone(),
            move |task| {
                let s = Arc::clone(&state_prog);
                let t = task.clone();
                tokio::spawn(async move {
                    s.download_tasks
                        .write()
                        .await
                        .insert(t.task_id.clone(), t.clone());
                    s.broadcast(&WsServerMessage::RuntimeDownload { task: t });
                });
            },
        )
        .await;

        if let Ok(rt) = res {
            invalidate_runtime_cache();
            let bind_clone = bind_sid.clone();
            if let Err(e) = state_bg
                .commit_config(|cfg| {
                    cfg.custom_runtimes.retain(|r| {
                        !(r.kind == rt.kind && r.home_dir.eq_ignore_ascii_case(&rt.home_dir))
                    });
                    cfg.custom_runtimes.push(rt.clone());
                    if let Some(ref sid) = bind_clone {
                        if let Some(svc) = cfg.services.iter_mut().find(|s| &s.id == sid) {
                            match rt.kind {
                                RuntimeKind::Java => svc.java_runtime_id = Some(rt.id.clone()),
                                RuntimeKind::Node => svc.node_runtime_id = Some(rt.id.clone()),
                                RuntimeKind::Maven => svc.maven_runtime_id = Some(rt.id.clone()),
                                RuntimeKind::Gradle => svc.gradle_runtime_id = Some(rt.id.clone()),
                            }
                            svc.updated_at = now_ms();
                        }
                    }
                    Ok(())
                })
                .await
            {
                eprintln!(
                    "[ServiceDeck] failed to persist installed runtime: {}",
                    e.into_message()
                );
            }
        }
    });

    Json(json!({ "ok": true, "targetDir": target_dir })).into_response()
}

async fn list_ports(State(state): State<Arc<AppState>>) -> Response {
    let cfg = state.config.read().await.clone();
    let runtimes = state.pm.get_all_runtimes(&cfg.services).await;
    let tracked = state.pm.get_tracked_pids_by_service().await;
    match list_listening_ports_with_context(&cfg, &runtimes, &tracked).await {
        Ok((ports, effective_ports)) => Json(json!({ "ports": ports, "effectivePorts": effective_ports })).into_response(),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

#[derive(Deserialize)]
struct KillPortReq {
    pid: u32,
}

async fn kill_port(Json(body): Json<KillPortReq>) -> Response {
    match kill_process_tree(body.pid).await {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

#[derive(Deserialize, Default)]
struct CheckUpdateQuery {
    force: Option<bool>,
}

async fn get_update_status(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let check = state.update_check.read().await.clone();
    let task = state.update_task.read().await.clone();
    Json(json!({
        "currentVersion": current_version(),
        "check": check,
        "task": task,
    }))
}

async fn check_update(
    State(state): State<Arc<AppState>>,
    Query(q): Query<CheckUpdateQuery>,
) -> Response {
    match check_for_updates(&state, q.force.unwrap_or(false)).await {
        Ok(res) => Json(res).into_response(),
        Err(e) => err_json(StatusCode::BAD_GATEWAY, e),
    }
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct DownloadUpdateReq {
    variant: Option<String>,
    use_mirror: Option<bool>,
}

async fn download_update(
    State(state): State<Arc<AppState>>,
    body: Option<Json<DownloadUpdateReq>>,
) -> Response {
    let req = body.map(|b| b.0).unwrap_or_default();
    let variant = req.variant.unwrap_or_else(|| "portable".into());
    let use_mirror = req.use_mirror.unwrap_or(true);
    match start_update_download(state, variant, use_mirror).await {
        Ok(task) => Json(task).into_response(),
        Err(e) => err_json(StatusCode::BAD_REQUEST, e),
    }
}

async fn apply_update(State(state): State<Arc<AppState>>) -> Response {
    match apply_downloaded_update(state).await {
        Ok(mode) => Json(json!({ "ok": true, "mode": mode })).into_response(),
        Err(e) => err_json(StatusCode::BAD_REQUEST, e),
    }
}

async fn open_update_folder(State(state): State<Arc<AppState>>) -> Response {
    let saved = state.update_task.read().await.saved_path.clone();
    match open_updates_folder(saved.as_deref()) {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RevealSecretReq {
    secret_ref: String,
}

fn config_owns_secret_ref(cfg: &AppConfig, secret_ref: &str) -> bool {
    let matches_vars = |vars: &[crate::models::EnvVarItem]| {
        vars.iter()
            .any(|v| v.secret == Some(true) && v.secret_ref.as_deref() == Some(secret_ref))
    };
    if cfg.services.iter().any(|s| {
        matches_vars(&s.vars)
            || s.presets
                .iter()
                .any(|p| p.vars.as_deref().map(matches_vars).unwrap_or(false))
    }) {
        return true;
    }
    if cfg.groups.iter().any(|g| matches_vars(&g.vars)) {
        return true;
    }
    cfg.env_groups.iter().any(|g| matches_vars(&g.vars))
}

async fn reveal_secret(
    State(state): State<Arc<AppState>>,
    Json(body): Json<RevealSecretReq>,
) -> Response {
    let secret_ref = body.secret_ref.trim().to_string();
    if secret_ref.is_empty() || !secret_ref.starts_with("sd-sec-") {
        return err_json(StatusCode::BAD_REQUEST, "无效的密钥引用 ID");
    }
    let allowed = {
        let cfg = state.config.read().await;
        config_owns_secret_ref(&cfg, &secret_ref)
    };
    if !allowed {
        return err_json(StatusCode::NOT_FOUND, "未找到对应的密钥项");
    }
    let val = tokio::task::spawn_blocking(move || crate::secrets::get_secret(&secret_ref))
        .await
        .ok()
        .flatten()
        .unwrap_or_default();
    Json(json!({ "value": val })).into_response()
}
