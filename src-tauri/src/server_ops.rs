use crate::models::{now_ms, AppConfig, RuntimeDownloadTask, RuntimeKind, WsServerMessage};
use crate::port_manager::{kill_process_tree, list_listening_ports_with_context};
use crate::runtime_manager::{
    discover_all_runtimes, download_and_install_runtime, inspect_runtime_directory,
    invalidate_runtime_cache, runtime_catalog,
};
use crate::scanner::{
    inspect_project_environments, inspect_project_launch_options, scan_workspace_directory,
};
use crate::server::{err_json, AppState};
use crate::storage::default_runtime_storage_dir;
use crate::updater::{
    apply_downloaded_update, check_for_updates, current_version, open_updates_folder,
    start_update_download,
};
use axum::body::Bytes;
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::Manager;

#[derive(Deserialize)]
pub struct PathReq {
    path: String,
}

pub async fn scan_directory(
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

pub async fn pick_folder(body: Bytes) -> Response {
    let input = serde_json::from_slice::<Value>(&body).unwrap_or(Value::Null);
    let mut dialog = rfd::AsyncFileDialog::new().set_title("选择目录");
    let distro = match input.get("wslDistro") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.as_str()),
        Some(_) => return err_json(StatusCode::BAD_REQUEST, "请输入有效的 WSL 发行版名称"),
    };
    if let Some(distro) = distro {
        let [primary, legacy] = match crate::wsl::project_path_candidates(distro, "/") {
            Ok(paths) => paths,
            Err(error) => return err_json(StatusCode::BAD_REQUEST, error),
        };
        let initial = tokio::task::spawn_blocking(move || {
            if std::path::Path::new(&primary).is_dir() {
                primary
            } else if std::path::Path::new(&legacy).is_dir() {
                legacy
            } else {
                primary
            }
        })
        .await
        .unwrap_or_else(|_| crate::wsl::host_path(distro, "/"));
        dialog = dialog.set_directory(initial);
    }
    let picked = dialog
        .pick_folder()
        .await
        .map(|h| h.path().to_string_lossy().to_string());
    Json(json!({ "path": picked })).into_response()
}

pub async fn inspect_launch_options_handler(Json(body): Json<Value>) -> Response {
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
    let distro = match body.get("wslDistro") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.as_str()),
        Some(_) => return err_json(StatusCode::BAD_REQUEST, "请输入有效的 WSL 发行版名称"),
    };
    let linux = distro.is_some();
    let distro_owned = distro.map(str::to_owned);
    let result = tokio::task::spawn_blocking(move || {
        let resolved_dir = if let Some(distro) = distro_owned {
            match crate::wsl::resolve_existing_wsl_dir(&distro, &dir) {
                Ok(Some(resolved)) => resolved.to_string_lossy().to_string(),
                Ok(None) => return Err("无法读取 WSL 项目目录，请确认发行版和路径".to_string()),
                Err(error) => return Err(error),
            }
        } else {
            dir
        };
        let opts = inspect_project_launch_options(&resolved_dir, linux);
        let (sp, ef, p) = inspect_project_environments(&resolved_dir, command.as_deref());
        let analyzed = crate::frontend_analyzer::analyze_frontend_project(
            std::path::Path::new(&resolved_dir),
            command.as_deref(),
            linux,
        );
        let uniapp_detected = if linux {
            None
        } else {
            crate::uniapp::detect_uniapp_project(std::path::Path::new(&resolved_dir))
        };
        Ok((opts, sp, ef, p, analyzed, uniapp_detected))
    })
    .await;
    let (options, spring_profiles, env_files, port, analyzed, uniapp_detected) = match result {
        Ok(Ok(inspected)) => inspected,
        Ok(Err(msg)) => return err_json(StatusCode::BAD_REQUEST, msg),
        Err(_) => return err_json(StatusCode::INTERNAL_SERVER_ERROR, "扫描项目目录失败"),
    };
    let mut final_port = port.or(analyzed.port);
    let mut final_recommended = analyzed.recommended_command;
    let mut final_framework = if analyzed.has_package_json {
        Some(analyzed.framework.to_string())
    } else {
        None
    };
    let mut final_ready_pattern: Option<String> = None;
    let mut final_uniapp: Option<crate::models::UniAppServiceConfig> = None;
    if let Some(u) = uniapp_detected {
        final_framework = Some(u.framework_label.clone());
        let is_mp = u.recommended_platform == "mp-weixin";
        final_uniapp = Some(crate::models::UniAppServiceConfig {
            project_kind: u.project_kind.clone(),
            vue_version: u.vue_version.clone(),
            platform: u.recommended_platform.clone(),
            output_dir: Some(u.output_dir.clone()),
            auto_open_we_chat_dev_tools: Some(is_mp),
        });
        if u.project_kind == "hbuilderx" {
            let vue_flag = if u.vue_version.as_deref() == Some("2") {
                " vue2"
            } else {
                ""
            };
            final_recommended = Some(format!(
                "{} mp-weixin{}",
                crate::uniapp::UNIAPP_CMD_PREFIX,
                vue_flag
            ));
            final_port = None;
            final_ready_pattern = Some(crate::uniapp::UNIAPP_MP_READY_PATTERN.to_string());
        } else if u.project_kind == "cli" && u.has_mp_weixin_script {
            let script_name = u
                .mp_weixin_script_name
                .as_deref()
                .unwrap_or("dev:mp-weixin");
            final_recommended = Some(crate::frontend_analyzer::format_node_script_command(
                analyzed.package_manager,
                script_name,
                linux,
            ));
            final_port = None;
            final_ready_pattern = Some(crate::uniapp::UNIAPP_MP_READY_PATTERN.to_string());
        } else if u.project_kind == "native-mp" {
            final_recommended = Some(format!("{} native-mp", crate::uniapp::UNIAPP_CMD_PREFIX));
            final_port = None;
            final_ready_pattern = Some(crate::uniapp::UNIAPP_MP_READY_PATTERN.to_string());
        }
    }
    Json(json!({
        "options": options,
        "springProfiles": spring_profiles,
        "envFiles": env_files,
        "port": final_port,
        "recommendedCommand": final_recommended,
        "basePath": analyzed.base_path,
        "entryUrl": analyzed.entry_url,
        "framework": final_framework,
        "uniapp": final_uniapp,
        "readyPattern": final_ready_pattern,
        "scripts": analyzed.scripts,
    })).into_response()
}

pub async fn get_uniapp_status(State(state): State<Arc<AppState>>) -> Response {
    let cfg = state.config.read().await.clone();
    match tokio::task::spawn_blocking(move || crate::uniapp::get_uniapp_tools_status(&cfg)).await {
        Ok(status) => Json(status).into_response(),
        Err(_) => err_json(StatusCode::INTERNAL_SERVER_ERROR, "获取 uni-app 状态失败"),
    }
}

pub async fn update_uniapp_config(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Response {
    let has_wx = body.get("wechatDevtoolsPath").is_some();
    let wx_val = body
        .get("wechatDevtoolsPath")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let has_hx = body.get("hbuilderxPath").is_some();
    let hx_val = body
        .get("hbuilderxPath")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    match state
        .commit_config(|cfg| {
            let mut u = cfg.uniapp.clone().unwrap_or_default();
            if has_wx {
                u.wechat_devtools_path = wx_val.clone();
            }
            if has_hx {
                u.hbuilderx_path = hx_val.clone();
            }
            cfg.uniapp = Some(u);
            Ok(())
        })
        .await
    {
        Ok((cfg, _)) => match tokio::task::spawn_blocking(move || {
            crate::uniapp::get_uniapp_tools_status(&cfg)
        })
        .await
        {
            Ok(status) => Json(status).into_response(),
            Err(_) => err_json(StatusCode::INTERNAL_SERVER_ERROR, "读取 uni-app 状态失败"),
        },
        Err(e) => e.into_response(),
    }
}

pub async fn install_uniapp_kernel(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Response {
    let vue_ver = body
        .get("vueVersion")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("3")
        .to_string();
    let cfg = state.config.read().await.clone();
    let runtimes = discover_all_runtimes(&cfg).await;
    match tokio::task::spawn_blocking(move || {
        crate::uniapp::start_uniapp_kernel_install(cfg, vue_ver, runtimes)
    })
    .await
    {
        Ok(Ok(task)) => Json(json!({ "ok": true, "task": task })).into_response(),
        Ok(Err(e)) => err_json(StatusCode::INTERNAL_SERVER_ERROR, e),
        Err(_) => err_json(StatusCode::INTERNAL_SERVER_ERROR, "启动内核安装失败"),
    }
}

pub async fn open_service_wechat_devtools(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
) -> Response {
    let cfg = state.config.read().await.clone();
    let Some(svc) = cfg.services.iter().find(|s| s.id == id).cloned() else {
        return err_json(StatusCode::NOT_FOUND, "未找到服务");
    };
    let out_dir = crate::uniapp::resolve_uniapp_output_dir(&svc);
    match tokio::task::spawn_blocking(move || {
        crate::uniapp::open_in_wechat_devtools(&out_dir, &cfg)
    })
    .await
    {
        Ok(res) if res.ok => Json(res).into_response(),
        Ok(res) => (StatusCode::BAD_REQUEST, Json(res)).into_response(),
        Err(_) => err_json(StatusCode::INTERNAL_SERVER_ERROR, "拉起微信开发者工具失败"),
    }
}

pub async fn get_window_state(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let handle = state.app_handle.read().await.clone();
    if let Some(app) = handle {
        if let Some(w) = app.get_webview_window("main") {
            let maximized = w.is_maximized().unwrap_or(false);
            return Json(json!({ "isDesktop": true, "isMaximized": maximized }));
        }
    }
    Json(json!({ "isDesktop": false, "isMaximized": false }))
}

pub async fn window_minimize(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    if let Some(app) = state.app_handle.read().await.clone() {
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.minimize();
        }
    }
    Json(json!({ "ok": true }))
}

pub async fn window_toggle_maximize(State(state): State<Arc<AppState>>) -> impl IntoResponse {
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

pub async fn window_close(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    if let Some(app) = state.app_handle.read().await.clone() {
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.close();
        }
    }
    Json(json!({ "ok": true }))
}

pub async fn window_start_dragging(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    if let Some(app) = state.app_handle.read().await.clone() {
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.start_dragging();
        }
    }
    Json(json!({ "ok": true }))
}

pub async fn list_runtimes(State(state): State<Arc<AppState>>) -> impl IntoResponse {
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

pub async fn rescan_runtimes(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    invalidate_runtime_cache();
    let cfg = state.config.read().await.clone();
    let installed = discover_all_runtimes(&cfg).await;
    let storage_dir = cfg
        .runtime_storage_dir
        .unwrap_or_else(|| default_runtime_storage_dir().to_string_lossy().to_string());
    Json(json!({ "installed": installed, "storageDir": storage_dir }))
}

pub async fn set_storage_dir(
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
pub struct AddRuntimeDirReq {
    path: String,
    kind: Option<RuntimeKind>,
    bind_service_id: Option<String>,
}

pub async fn add_runtime_dir(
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
pub struct DeleteRuntimeQuery {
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

pub async fn delete_runtime(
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
pub struct DownloadRuntimeReq {
    catalog_id: String,
    target_dir: Option<String>,
    bind_service_id: Option<String>,
}

pub async fn download_runtime(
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

pub async fn list_ports(State(state): State<Arc<AppState>>) -> Response {
    let cfg = state.config.read().await.clone();
    let runtimes = state.pm.get_all_runtimes(&cfg.services).await;
    let tracked = state.pm.get_tracked_pids_by_service().await;
    match list_listening_ports_with_context(&cfg, &runtimes, &tracked).await {
        Ok((ports, effective_ports)) => {
            Json(json!({ "ports": ports, "effectivePorts": effective_ports })).into_response()
        }
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

#[derive(Deserialize)]
pub struct KillPortReq {
    pid: u32,
}

pub async fn kill_port(Json(body): Json<KillPortReq>) -> Response {
    match kill_process_tree(body.pid).await {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

#[derive(Deserialize, Default)]
pub struct CheckUpdateQuery {
    force: Option<bool>,
}

pub async fn get_update_status(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let check = state.update_check.read().await.clone();
    let task = state.update_task.read().await.clone();
    Json(json!({
        "currentVersion": current_version(),
        "check": check,
        "task": task,
    }))
}

pub async fn check_update(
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
pub struct DownloadUpdateReq {
    use_mirror: Option<bool>,
}

pub async fn download_update(
    State(state): State<Arc<AppState>>,
    body: Option<Json<DownloadUpdateReq>>,
) -> Response {
    let req = body.map(|b| b.0).unwrap_or_default();
    let use_mirror = req.use_mirror.unwrap_or(false);
    match start_update_download(state, use_mirror).await {
        Ok(task) => Json(task).into_response(),
        Err(e) => err_json(StatusCode::BAD_REQUEST, e),
    }
}

pub async fn apply_update(State(state): State<Arc<AppState>>) -> Response {
    match apply_downloaded_update(state).await {
        Ok(mode) => Json(json!({ "ok": true, "mode": mode })).into_response(),
        Err(e) => err_json(StatusCode::BAD_REQUEST, e),
    }
}

pub async fn open_update_folder(State(state): State<Arc<AppState>>) -> Response {
    let saved = state.update_task.read().await.saved_path.clone();
    match open_updates_folder(saved.as_deref()) {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(e) => err_json(StatusCode::INTERNAL_SERVER_ERROR, e),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RevealSecretReq {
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

pub async fn reveal_secret(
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
