use crate::ai_cli::StreamTextDecoder;
use crate::env_resolver::resolve_service_execution;
use crate::models::{now_ms, AppConfig, ServiceConfig, ServiceDependencyStatus};
use crate::port_manager::{hide_window, terminate_process_tree_verified};
use crate::process_manager::ProcessManager;
use crate::runtime_manager::discover_all_runtimes;
use crate::server::AppState;
use axum::extract::{Path as AxumPath, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::UNIX_EPOCH;
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::sync::Mutex;

struct ActiveSetupHandle {
    pid: AtomicU32,
    cancelled: AtomicBool,
}

fn active_setups() -> &'static Mutex<HashMap<String, Arc<ActiveSetupHandle>>> {
    static MAP: OnceLock<Mutex<HashMap<String, Arc<ActiveSetupHandle>>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

fn file_mtime_ms(path: &Path) -> u64 {
    fs::metadata(path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn has_populated_node_modules(dir: &Path) -> bool {
    let nm = dir.join("node_modules");
    if !nm.is_dir() {
        return false;
    }
    let Ok(rd) = fs::read_dir(&nm) else {
        return false;
    };
    for entry in rd.flatten() {
        if let Some(name) = entry.file_name().to_str() {
            if name != ".cache" && name != ".DS_Store" {
                return true;
            }
        }
    }
    false
}

fn find_lockfile(dir: &Path) -> (&'static str, Option<PathBuf>) {
    let candidates = [
        ("pnpm-lock.yaml", "pnpm"),
        ("yarn.lock", "yarn"),
        ("bun.lockb", "bun"),
        ("bun.lock", "bun"),
        ("package-lock.json", "npm"),
    ];
    for (file, pm) in candidates {
        let full = dir.join(file);
        if full.exists() {
            return (pm, Some(full));
        }
    }
    ("npm", None)
}

fn find_monorepo_root(cwd: &Path) -> Option<PathBuf> {
    let mut cur = fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
    for _ in 0..3 {
        let Some(parent) = cur.parent().map(Path::to_path_buf) else {
            break;
        };
        if parent == cur {
            break;
        }
        cur = parent;
        if cur.join("pnpm-workspace.yaml").exists() {
            return Some(cur);
        }
        let parent_pkg = cur.join("package.json");
        if parent_pkg.exists() {
            if let Ok(raw) = fs::read_to_string(&parent_pkg) {
                if let Ok(parsed) = serde_json::from_str::<Value>(&raw) {
                    if parsed.get("workspaces").is_some() {
                        return Some(cur);
                    }
                }
            }
        }
    }
    None
}

fn get_installed_marker_mtime(base_dir: &Path) -> u64 {
    let nm = base_dir.join("node_modules");
    let markers = [
        nm.join(".modules.yaml"),
        nm.join(".package-lock.json"),
        nm.join(".yarn-integrity"),
        nm,
    ];
    markers
        .iter()
        .map(|p| file_mtime_ms(p))
        .max()
        .unwrap_or(0)
}

fn has_declared_dependencies(pkg_path: &Path) -> bool {
    let Ok(raw) = fs::read_to_string(pkg_path) else {
        return true;
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
        return true;
    };
    let count = |key: &str| {
        parsed
            .get(key)
            .and_then(|v| v.as_object())
            .map(|o| o.len())
            .unwrap_or(0)
    };
    count("dependencies") + count("devDependencies") + count("optionalDependencies") > 0
}

pub fn inspect_service_dependencies(
    service: &ServiceConfig,
    is_running_setup: bool,
) -> ServiceDependencyStatus {
    let cwd_path = Path::new(&service.cwd);
    let custom_setup = service
        .setup_command
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    if service.wsl_distro.is_some() || service.cwd.trim().is_empty() || !cwd_path.exists() {
        return ServiceDependencyStatus {
            service_id: service.id.clone(),
            status: "unknown".into(),
            kind: "none".into(),
            package_manager: None,
            suggested_command: None,
            effective_command: if service.wsl_distro.is_some() { None } else { custom_setup },
            reason: Some(if service.wsl_distro.is_some() { "请在 WSL 发行版中安装依赖" } else { "工作目录不存在" }.into()),
            workspace_root: None,
            is_running_setup: Some(is_running_setup),
        };
    }

    let pkg_path = cwd_path.join("package.json");
    if pkg_path.exists() {
        let workspace_root_pb = find_monorepo_root(cwd_path);
        let workspace_root_str = workspace_root_pb
            .as_ref()
            .map(|p| p.to_string_lossy().to_string());
        let (local_pm, local_lock) = find_lockfile(cwd_path);
        let root_lock_pair = workspace_root_pb.as_deref().map(find_lockfile);
        let (pm, lock_path) = if local_lock.is_some() {
            (local_pm, local_lock)
        } else if let Some((rpm, Some(rlp))) = root_lock_pair {
            (rpm, Some(rlp))
        } else {
            (local_pm, None)
        };
        let suggested = format!("{} install", pm);
        let effective = custom_setup.clone().unwrap_or_else(|| suggested.clone());

        let local_nm = has_populated_node_modules(cwd_path);
        let root_nm = workspace_root_pb
            .as_deref()
            .map(has_populated_node_modules)
            .unwrap_or(false);
        let needs_deps = has_declared_dependencies(&pkg_path);

        if !local_nm && !root_nm && needs_deps {
            let reason = if workspace_root_pb.is_some() {
                format!(
                    "未检测到 node_modules（含 Workspace 根目录），建议先执行 {}",
                    effective
                )
            } else {
                format!("未检测到 node_modules，建议先执行 {}", effective)
            };
            return ServiceDependencyStatus {
                service_id: service.id.clone(),
                status: "missing".into(),
                kind: "node".into(),
                package_manager: Some(pm.into()),
                suggested_command: Some(suggested),
                effective_command: Some(effective),
                reason: Some(reason),
                workspace_root: workspace_root_str,
                is_running_setup: Some(is_running_setup),
            };
        }

        if (local_nm || root_nm) && lock_path.is_some() {
            let lp = lock_path.unwrap();
            let lock_mtime = file_mtime_ms(&lp);
            let marker_mtime = std::cmp::max(
                if local_nm {
                    get_installed_marker_mtime(cwd_path)
                } else {
                    0
                },
                if root_nm {
                    workspace_root_pb
                        .as_deref()
                        .map(get_installed_marker_mtime)
                        .unwrap_or(0)
                } else {
                    0
                },
            );
            if marker_mtime > 0 && lock_mtime > marker_mtime.saturating_add(5_000) {
                let fname = lp
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("lockfile");
                return ServiceDependencyStatus {
                    service_id: service.id.clone(),
                    status: "outdated".into(),
                    kind: "node".into(),
                    package_manager: Some(pm.into()),
                    suggested_command: Some(suggested),
                    effective_command: Some(effective),
                    reason: Some(format!("{} 已更新，依赖可能过期", fname)),
                    workspace_root: workspace_root_str,
                    is_running_setup: Some(is_running_setup),
                };
            }
        }

        return ServiceDependencyStatus {
            service_id: service.id.clone(),
            status: "ok".into(),
            kind: "node".into(),
            package_manager: Some(pm.into()),
            suggested_command: Some(suggested),
            effective_command: Some(effective),
            reason: None,
            workspace_root: workspace_root_str,
            is_running_setup: Some(is_running_setup),
        };
    }

    if cwd_path.join("pom.xml").exists() {
        let has_mvnw = cwd_path.join("mvnw.cmd").exists() || cwd_path.join("mvnw").exists();
        let suggested = if has_mvnw {
            ".\\mvnw.cmd compile -DskipTests".to_string()
        } else {
            "mvn compile -DskipTests".to_string()
        };
        let effective = custom_setup.unwrap_or_else(|| suggested.clone());
        return ServiceDependencyStatus {
            service_id: service.id.clone(),
            status: "ok".into(),
            kind: "maven".into(),
            package_manager: Some("maven".into()),
            suggested_command: Some(suggested),
            effective_command: Some(effective),
            reason: None,
            workspace_root: None,
            is_running_setup: Some(is_running_setup),
        };
    }

    if cwd_path.join("build.gradle").exists() || cwd_path.join("build.gradle.kts").exists() {
        let has_gradlew =
            cwd_path.join("gradlew.bat").exists() || cwd_path.join("gradlew").exists();
        let suggested = if has_gradlew {
            ".\\gradlew.bat classes -x test".to_string()
        } else {
            "gradle classes -x test".to_string()
        };
        let effective = custom_setup.unwrap_or_else(|| suggested.clone());
        return ServiceDependencyStatus {
            service_id: service.id.clone(),
            status: "ok".into(),
            kind: "gradle".into(),
            package_manager: Some("gradle".into()),
            suggested_command: Some(suggested),
            effective_command: Some(effective),
            reason: None,
            workspace_root: None,
            is_running_setup: Some(is_running_setup),
        };
    }

    let kind = if custom_setup.is_some() {
        "custom"
    } else {
        "none"
    };
    ServiceDependencyStatus {
        service_id: service.id.clone(),
        status: "ok".into(),
        kind: kind.into(),
        package_manager: None,
        suggested_command: None,
        effective_command: custom_setup,
        reason: None,
        workspace_root: None,
        is_running_setup: Some(is_running_setup),
    }
}

pub async fn cancel_service_setup(service_id: &str) -> bool {
    let handle = {
        let map = active_setups().lock().await;
        map.get(service_id).cloned()
    };
    let Some(h) = handle else {
        return false;
    };
    h.cancelled.store(true, Ordering::SeqCst);
    let pid = h.pid.load(Ordering::SeqCst);
    if pid > 0 {
        let _ = terminate_process_tree_verified(&[pid], 3500).await;
    }
    true
}

pub struct RunSetupOptions {
    pub command: Option<String>,
    pub start_after: bool,
    pub preset_id: Option<String>,
    pub preset_name: Option<String>,
    pub clear_previous_logs: bool,
    pub reason_label: Option<String>,
}

pub async fn start_service_setup(
    pm: Arc<ProcessManager>,
    service: ServiceConfig,
    config: AppConfig,
    options: RunSetupOptions,
) -> Result<(String, String, bool), String> {
    if service.wsl_distro.is_some() {
        return Err("请在 WSL 发行版中安装依赖".into());
    }
    {
        let map = active_setups().lock().await;
        if map.contains_key(&service.id) {
            return Ok((
                service.setup_command.clone().unwrap_or_default(),
                service.cwd.clone(),
                true,
            ));
        }
    }

    if !Path::new(&service.cwd).exists() {
        return Err(format!("工作目录不存在: {}", service.cwd));
    }

    let dep_status = inspect_service_dependencies(&service, false);
    let effective_cmd = options
        .command
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| dep_status.effective_command.clone())
        .unwrap_or_default();

    if effective_cmd.is_empty() {
        return Err("未检测到可用的依赖安装/准备命令，请先在服务配置中填写「准备命令」".into());
    }

    let has_custom_override = options
        .command
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some()
        || service
            .setup_command
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_some();
    let local_has_lock = find_lockfile(Path::new(&service.cwd)).1.is_some();
    let work_dir = if !has_custom_override && !local_has_lock {
        dep_status
            .workspace_root
            .clone()
            .unwrap_or_else(|| service.cwd.clone())
    } else {
        service.cwd.clone()
    };

    if options.clear_previous_logs {
        pm.clear_logs(&service.id).await;
    }

    let all_runtimes = discover_all_runtimes(&config).await;
    let resolved = resolve_service_execution(
        &service,
        &config,
        options.preset_id.as_deref(),
        options.preset_name.as_deref(),
        &all_runtimes,
    );

    let mut env = resolved.spawn_env;
    let registry = config
        .npm_registry
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if let Some(ref reg) = registry {
        env.insert("npm_config_registry".into(), reg.clone());
    }

    pm.set_preparing(&service.id, true, Some(None)).await;
    let header = options
        .reason_label
        .as_deref()
        .unwrap_or("执行依赖安装 / 环境准备");
    pm.append_external_log(
        &service.id,
        format!(
            "\x1b[36m▶ {} [{}]: {}\x1b[0m",
            header, service.name, effective_cmd
        ),
        "system",
    )
    .await;
    pm.append_external_log(
        &service.id,
        format!("\x1b[2m  工作目录: {}\x1b[0m", work_dir),
        "system",
    )
    .await;
    if let Some(ref reg) = registry {
        if dep_status.kind == "node" {
            pm.append_external_log(
                &service.id,
                format!("\x1b[2m  镜像源 (npm_config_registry): {}\x1b[0m", reg),
                "system",
            )
            .await;
        }
    }
    if let Some(ref rts) = resolved.preview.resolved_runtimes {
        let mut parts = Vec::new();
        if let Some(ref n) = rts.node {
            parts.push(n.name.as_str());
        }
        if let Some(ref j) = rts.java {
            parts.push(j.name.as_str());
        }
        if let Some(ref m) = rts.maven {
            parts.push(m.name.as_str());
        }
        if let Some(ref g) = rts.gradle {
            parts.push(g.name.as_str());
        }
        if !parts.is_empty() {
            pm.append_external_log(
                &service.id,
                format!("\x1b[36m  运行环境: {}\x1b[0m", parts.join(" | ")),
                "system",
            )
            .await;
        }
    }

    let handle = Arc::new(ActiveSetupHandle {
        pid: AtomicU32::new(0),
        cancelled: AtomicBool::new(false),
    });
    {
        let mut map = active_setups().lock().await;
        map.insert(service.id.clone(), Arc::clone(&handle));
    }

    let cmd_clone = effective_cmd.clone();
    let dir_clone = work_dir.clone();
    tokio::spawn(async move {
        let started_at = now_ms();
        let mut cmd = Command::new("cmd.exe");
        #[cfg(windows)]
        {
            cmd.raw_arg("/D")
                .raw_arg("/S")
                .raw_arg("/C")
                .raw_arg(format!("\"{}\"", cmd_clone));
        }
        #[cfg(not(windows))]
        {
            cmd.args(["/C", &cmd_clone]);
        }
        cmd.current_dir(&dir_clone)
            .env_clear()
            .envs(&env)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        hide_window(&mut cmd);

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                active_setups().lock().await.remove(&service.id);
                let msg = format!("环境准备命令启动失败: {}", e);
                pm.append_external_log(&service.id, format!("\x1b[31m✖ {}\x1b[0m", msg), "system")
                    .await;
                pm.set_preparing(&service.id, false, Some(Some(msg))).await;
                return;
            }
        };

        let pid = child.id().unwrap_or(0);
        handle.pid.store(pid, Ordering::SeqCst);

        let mut readers = Vec::new();
        if let Some(mut stdout) = child.stdout.take() {
            let pm_ref = Arc::clone(&pm);
            let sid = service.id.clone();
            readers.push(tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let mut decoder = StreamTextDecoder::new();
                let mut rem = String::new();
                loop {
                    match stdout.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            let decoded = decoder.push(&buf[..n]);
                            if !decoded.is_empty() {
                                let s = decoded.replace("\r\n", "\n").replace('\r', "\n");
                                rem.push_str(&s);
                                while let Some(pos) = rem.find('\n') {
                                    let line = rem[..pos].to_string();
                                    rem = rem[pos + 1..].to_string();
                                    if !line.is_empty() {
                                        pm_ref.append_external_log(&sid, line, "stdout").await;
                                    }
                                }
                            }
                        }
                    }
                }
                let tail = decoder.finish();
                if !tail.is_empty() {
                    rem.push_str(&tail.replace("\r\n", "\n").replace('\r', "\n"));
                }
                for line in rem.split('\n') {
                    if !line.is_empty() {
                        pm_ref.append_external_log(&sid, line.to_string(), "stdout").await;
                    }
                }
            }));
        }

        if let Some(mut stderr) = child.stderr.take() {
            let pm_ref = Arc::clone(&pm);
            let sid = service.id.clone();
            readers.push(tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let mut decoder = StreamTextDecoder::new();
                let mut rem = String::new();
                loop {
                    match stderr.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            let decoded = decoder.push(&buf[..n]);
                            if !decoded.is_empty() {
                                let s = decoded.replace("\r\n", "\n").replace('\r', "\n");
                                rem.push_str(&s);
                                while let Some(pos) = rem.find('\n') {
                                    let line = rem[..pos].to_string();
                                    rem = rem[pos + 1..].to_string();
                                    if !line.is_empty() {
                                        pm_ref.append_external_log(&sid, line, "stderr").await;
                                    }
                                }
                            }
                        }
                    }
                }
                let tail = decoder.finish();
                if !tail.is_empty() {
                    rem.push_str(&tail.replace("\r\n", "\n").replace('\r', "\n"));
                }
                for line in rem.split('\n') {
                    if !line.is_empty() {
                        pm_ref.append_external_log(&sid, line.to_string(), "stderr").await;
                    }
                }
            }));
        }

        let mut exit_code: Option<i32> = None;
        loop {
            match child.try_wait() {
                Ok(Some(st)) => {
                    exit_code = st.code();
                    break;
                }
                Ok(None) => {}
                Err(_) => break,
            }
            if handle.cancelled.load(Ordering::SeqCst) {
                if pid > 0 {
                    let _ = terminate_process_tree_verified(&[pid], 3500).await;
                } else {
                    let _ = child.kill().await;
                }
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(150)).await;
        }

        for r in readers {
            let _ = tokio::time::timeout(std::time::Duration::from_millis(800), r).await;
        }
        active_setups().lock().await.remove(&service.id);

        let sec = (now_ms().saturating_sub(started_at) as f64) / 1000.0;
        if handle.cancelled.load(Ordering::SeqCst) {
            pm.append_external_log(
                &service.id,
                format!("\x1b[33m■ 已手动终止环境准备 ({:.1}s)\x1b[0m", sec),
                "system",
            )
            .await;
            pm.set_preparing(&service.id, false, Some(None)).await;
            return;
        }

        if exit_code == Some(0) {
            pm.append_external_log(
                &service.id,
                format!("\x1b[32m✓ 环境准备/依赖安装完成 ({:.1}s)\x1b[0m", sec),
                "system",
            )
            .await;
            pm.set_preparing(&service.id, false, Some(None)).await;
            if options.start_after {
                if let Err(e) = pm
                    .start_service(
                        service.clone(),
                        config,
                        options.preset_id,
                        options.preset_name,
                        false,
                    )
                    .await
                {
                    pm.append_external_log(
                        &service.id,
                        format!("\x1b[31m✖ 自动启动服务失败: {}\x1b[0m", e),
                        "system",
                    )
                    .await;
                }
            }
        } else {
            let msg = format!(
                "环境准备失败 (退出码: {}, 耗时 {:.1}s)",
                exit_code
                    .map(|c| c.to_string())
                    .unwrap_or_else(|| "null".into()),
                sec
            );
            pm.append_external_log(&service.id, format!("\x1b[31m✖ {}\x1b[0m", msg), "system")
                .await;
            pm.set_preparing(&service.id, false, Some(Some(msg))).await;
        }
    });

    Ok((effective_cmd, work_dir, false))
}

// --- Axum HTTP Handlers ---

pub async fn get_service_deps(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
) -> Response {
    let svc = {
        let cfg = state.config.read().await;
        cfg.services.iter().find(|s| s.id == id).cloned()
    };
    let Some(svc) = svc else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "未找到服务" }))).into_response();
    };
    let is_running = active_setups().lock().await.contains_key(&svc.id);
    let status = tokio::task::spawn_blocking(move || inspect_service_dependencies(&svc, is_running))
        .await
        .unwrap_or_else(|_| ServiceDependencyStatus {
            service_id: id,
            status: "unknown".into(),
            kind: "none".into(),
            package_manager: None,
            suggested_command: None,
            effective_command: None,
            reason: None,
            workspace_root: None,
            is_running_setup: Some(is_running),
        });
    Json(status).into_response()
}

pub async fn run_service_setup(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
    body: Option<Json<Value>>,
) -> Response {
    let cfg = state.config.read().await.clone();
    let Some(svc) = cfg.services.iter().find(|s| s.id == id).cloned() else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "未找到服务" }))).into_response();
    };
    let val = body.map(|b| b.0).unwrap_or(Value::Null);
    let opts = RunSetupOptions {
        command: val.get("command").and_then(|v| v.as_str()).map(str::to_string),
        start_after: val
            .get("startAfter")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        preset_id: val
            .get("presetId")
            .and_then(|v| v.as_str())
            .map(str::to_string),
        preset_name: val
            .get("presetName")
            .and_then(|v| v.as_str())
            .map(str::to_string),
        clear_previous_logs: val
            .get("clearPreviousLogs")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        reason_label: None,
    };

    match start_service_setup(Arc::clone(&state.pm), svc.clone(), cfg, opts).await {
        Ok((command, cwd, already_running)) => {
            let rt = state.pm.get_runtime(&svc.id).await;
            Json(json!({
                "ok": true,
                "command": command,
                "cwd": cwd,
                "alreadyRunning": already_running,
                "runtime": rt,
            }))
            .into_response()
        }
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))).into_response(),
    }
}

pub async fn update_npm_registry(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Response {
    let cleaned = body
        .get("npmRegistry")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let saved = cleaned.clone();
    match state
        .commit_config(|cfg| {
            cfg.npm_registry = saved;
            Ok(())
        })
        .await
    {
        Ok(_) => Json(json!({ "npmRegistry": cleaned })).into_response(),
        Err(e) => e.into_response(),
    }
}
