mod ai_browser_explorer;
mod ai_cli;
mod browser_runner;
mod cross_end_diagnosis;
mod dependency_manager;
pub mod diagnosis;
mod env_resolver;
mod frontend_analyzer;
mod group_scenario_runner;
mod log_ring_buffer;
mod mcp;
mod mcp_gateway;
mod mcp_hub;
mod mcp_probe;
mod mcp_registry_search;
mod mcp_schema;
pub mod models;
mod playwright_auth_vault;
mod playwright_runner;
mod port_manager;
mod process_group;
mod process_manager;
mod readiness_probe;
mod wsl;
mod runtime_manager;
mod scanner;
mod scenario_runner;
mod scenario_source_audit;
mod secrets;
mod server;
mod server_groups;
mod server_ops;
pub mod storage;
mod uniapp;
mod updater;
mod workspace_files;
mod workspace_search;

use server::{start_axum_server, AppState};
use std::sync::Arc;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::webview::NewWindowResponse;
use tauri::window::Color;
use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let preferred_port = std::env::var("SERVICEDECK_PORT")
        .ok()
        .and_then(|v| v.trim().parse::<u16>().ok())
        .unwrap_or(19527);

    let app = tauri::Builder::default()
        .setup(move |app| {
            let app_handle = app.handle().clone();
            let (app_state, port) = tauri::async_runtime::block_on(async {
                let state = AppState::new();
                state.set_app_handle(app_handle).await;
                let port = start_axum_server(Arc::clone(&state), preferred_port)
                    .await
                    .expect("Failed to start ServiceDeck Rust backend server");
                (state, port)
            });

            app.manage(app_state);

            let url_str = format!("http://127.0.0.1:{}", port);
            let url: tauri::Url = url_str.parse().expect("Invalid local server URL");

            // Create frameless WebView2 window with native shadow and unified icon
            let mut win_builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                .title("ServiceDeck")
                .decorations(false)
                .shadow(true)
                .inner_size(1420.0, 880.0)
                .min_inner_size(960.0, 620.0)
                .background_color(Color(24, 26, 31, 255))
                .on_navigation(move |nav_url| {
                    let is_local_app = nav_url.host_str() == Some("127.0.0.1")
                        && nav_url.port() == Some(port);
                    if is_local_app {
                        true
                    } else {
                        let _ = open::that(nav_url.as_str());
                        false
                    }
                })
                .on_new_window(|new_url, _features| {
                    if new_url.scheme() == "http" || new_url.scheme() == "https" {
                        let _ = open::that(new_url.as_str());
                    }
                    NewWindowResponse::Deny
                });
            if let Some(icon) = app.default_window_icon() {
                win_builder = win_builder.icon(icon.clone())?;
            }
            let _win = win_builder.build()?;

            // System Tray Icon (click to toggle window, menu to show/hide/quit)
            let show_item = MenuItem::with_id(app, "show", "显示主窗口", true, None::<&str>)?;
            let hide_item = MenuItem::with_id(app, "hide", "最小化到托盘", true, None::<&str>)?;
            let quit_item =
                MenuItem::with_id(app, "quit", "退出并停止所有服务", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &hide_item, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::new()
                .menu(&menu)
                .tooltip("ServiceDeck")
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => {
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.unminimize();
                            let _ = w.set_focus();
                        }
                    }
                    "hide" => {
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.hide();
                        }
                    }
                    "quit" => {
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let app = tray.app_handle();
                        if let Some(w) = app.get_webview_window("main") {
                            if w.is_visible().unwrap_or(false) {
                                let _ = w.hide();
                            } else {
                                let _ = w.show();
                                let _ = w.unminimize();
                                let _ = w.set_focus();
                            }
                        }
                    }
                });

            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            let _ = tray_builder.build(app)?;

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building ServiceDeck Tauri application");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            if let Some(state) = app_handle.try_state::<Arc<AppState>>() {
                let gw = Arc::clone(&state.mcp_gateway);
                let need_pm = !state.pm.is_exit_cleanup_done();
                let pm = Arc::clone(&state.pm);
                tauri::async_runtime::block_on(async move {
                    if need_pm {
                        pm.stop_all().await;
                    }
                    gw.shutdown_all().await;
                });
            }
            storage::clear_instance_info_if_owned(std::process::id());
        }
    });
}

pub fn run_headless_server() {
    let preferred_port = std::env::var("SERVICEDECK_PORT")
        .ok()
        .and_then(|v| v.trim().parse::<u16>().ok())
        .unwrap_or(19527);

    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("Failed to build Tokio runtime for ServiceDeck headless server");

    rt.block_on(async move {
        let state = AppState::new();
        let port = start_axum_server(Arc::clone(&state), preferred_port)
            .await
            .expect("Failed to start ServiceDeck headless Rust backend server");
        eprintln!(
            "[ServiceDeck] Headless Rust backend listening on http://127.0.0.1:{}",
            port
        );

        let _ = tokio::signal::ctrl_c().await;
        if !state.pm.is_exit_cleanup_done() {
            state.pm.stop_all().await;
        }
        state.mcp_gateway.shutdown_all().await;
        storage::clear_instance_info_if_owned(std::process::id());
    });
}
