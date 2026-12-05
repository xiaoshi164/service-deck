use crate::ai_browser_explorer::exec_single_action;
use crate::ai_cli::{get_effective_ai_cli_config, invoke_ai_cli};
use crate::browser_runner::{
    capture_screenshot, find_local_browser_executable, get_free_port, resolve_target_url,
    wait_for_cdp_ws_url, CdpSession, DOM_SNAPSHOT_SCRIPT, TMP_PROFILE_SEQ,
};
use crate::env_resolver::resolve_service_execution;
use crate::models::{
    now_ms, AiCliProviderId, AppConfig, BrowserAction, BrowserActionKind,
    BrowserScreenshotArtifact, CorrelatedServiceError, EnvVarItem, GroupActiveServiceEndpoint,
    GroupScenario, GroupScenarioCheckpoint, GroupScenarioConnectivityCheck,
    GroupScenarioEnvOverride, GroupScenarioFrozenAction, GroupScenarioInputField,
    GroupScenarioPreflight, GroupScenarioRunRecord, GroupScenarioServicePlan, ServiceConfig,
    ServiceGroup, ServiceRuntimeStatus, ServiceType, WsServerMessage,
};
use crate::playwright_auth_vault::{format_prompt_input_lines, resolve_effective_scenario_inputs};
use crate::playwright_runner::{
    extract_last_json_object, is_negative_auth_goal, pick_smart_default_start_service_id,
    run_playwright_group_scenario, with_fast_single_shot_ai_cfg,
};
use crate::port_manager::{hide_window, terminate_process_tree_verified};
use crate::process_manager::ProcessManager;
use crate::runtime_manager::discover_all_runtimes;
use crate::server::AppState;
use axum::extract::{Path as AxumPath, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use regex::Regex;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, OnceLock};
use tokio::process::Command;
use tokio::sync::{broadcast, Mutex, RwLock};

const API_URL_ENV_KEYS: &[&str] = &[
    "VITE_API_BASE_URL",
    "VITE_API_URL",
    "VITE_BASE_API",
    "VITE_PROXY_TARGET",
    "NEXT_PUBLIC_API_URL",
    "REACT_APP_API_URL",
    "VUE_APP_BASE_API",
    "API_BASE_URL",
];

fn infer_default_role(svc: &ServiceConfig) -> String {
    let text = format!(
        "{} {} {}",
        svc.name,
        svc.category.as_deref().unwrap_or(""),
        svc.command
    )
    .to_lowercase();
    if svc.r#type == ServiceType::Spring
        || text.contains("api")
        || text.contains("backend")
        || text.contains("server")
        || text.contains("后端")
        || text.contains("网关")
        || text.contains("gateway")
    {
        return "backend".into();
    }
    if text.contains("h5")
        || text.contains("mobile")
        || text.contains("wap")
        || text.contains("移动")
        || text.contains("小程序")
    {
        return "h5".into();
    }
    if text.contains("admin")
        || text.contains("manage")
        || text.contains("console")
        || text.contains("管理")
        || text.contains("后台")
    {
        return "admin".into();
    }
    if text.contains("worker")
        || text.contains("job")
        || text.contains("cron")
        || text.contains("sync")
        || text.contains("定时")
        || text.contains("同步")
    {
        return "worker".into();
    }
    "frontend".into()
}

fn extract_first_json_object(raw: &str) -> Option<Value> {
    extract_last_json_object(raw)
}

fn to_browser_action(act: &GroupScenarioFrozenAction) -> BrowserAction {
    BrowserAction {
        id: act.id.clone(),
        kind: act.kind.clone(),
        label: act.label.clone(),
        url: act.url.clone(),
        selector: act.selector.clone(),
        value: act.value.clone(),
        timeout_ms: act.timeout_ms,
        delay_ms: act.delay_ms,
    }
}

pub struct ActiveGroupRunCtrl {
    pub cancel_flag: AtomicBool,
    pub browser_pid: AtomicU32,
    pub cli_pid: AtomicU32,
}

impl ActiveGroupRunCtrl {
    pub(crate) fn new_inactive() -> Self {
        Self {
            cancel_flag: AtomicBool::new(false),
            browser_pid: AtomicU32::new(0),
            cli_pid: AtomicU32::new(0),
        }
    }
}

pub struct GroupScenarioRunner {
    pm: Arc<ProcessManager>,
    ws_tx: broadcast::Sender<String>,
    runs_by_group: RwLock<HashMap<String, Vec<GroupScenarioRunRecord>>>,
    active_runs: Mutex<HashMap<String, Arc<ActiveGroupRunCtrl>>>,
}

#[derive(Clone, Default)]
pub struct GroupRunOptions {
    pub mode: String,
    pub preset_name: Option<String>,
    pub headed: Option<bool>,
    pub input_values: HashMap<String, String>,
    pub required_service_ids: Vec<String>,
    pub env_overrides: Vec<GroupScenarioEnvOverride>,
    pub stop_started_services_after_run: Option<bool>,
    pub provider: Option<AiCliProviderId>,
    pub playwright_spec_override: Option<String>,
}

impl GroupScenarioRunner {
    pub fn new(pm: Arc<ProcessManager>, ws_tx: broadcast::Sender<String>) -> Arc<Self> {
        Arc::new(Self {
            pm,
            ws_tx,
            runs_by_group: RwLock::new(HashMap::new()),
            active_runs: Mutex::new(HashMap::new()),
        })
    }

    pub async fn get_runs(&self, group_id: &str) -> Vec<GroupScenarioRunRecord> {
        self.runs_by_group
            .read()
            .await
            .get(group_id)
            .cloned()
            .unwrap_or_default()
    }

    pub async fn cancel_run(&self, run_id: &str) -> bool {
        let ctrl = {
            let map = self.active_runs.lock().await;
            map.get(run_id).cloned()
        };
        let Some(ctrl) = ctrl else {
            return false;
        };
        ctrl.cancel_flag.store(true, Ordering::SeqCst);
        let bpid = ctrl.browser_pid.load(Ordering::SeqCst);
        let cpid = ctrl.cli_pid.load(Ordering::SeqCst);
        let mut pids = Vec::new();
        if bpid > 0 {
            pids.push(bpid);
        }
        if cpid > 0 {
            pids.push(cpid);
        }
        if !pids.is_empty() {
            tokio::spawn(async move {
                let _ = terminate_process_tree_verified(&pids, 3000).await;
            });
        }
        true
    }

    pub(crate) async fn emit(&self, run: &GroupScenarioRunRecord) {
        let snap = run.clone();
        {
            let mut map = self.runs_by_group.write().await;
            let list = map.entry(snap.group_id.clone()).or_default();
            if let Some(pos) = list.iter().position(|r| r.run_id == snap.run_id) {
                list[pos] = snap.clone();
            } else {
                list.insert(0, snap.clone());
                if list.len() > 20 {
                    list.pop();
                }
            }
        }
        if let Ok(txt) = serde_json::to_string(&WsServerMessage::GroupScenarioRun { run: snap }) {
            let _ = self.ws_tx.send(txt);
        }
    }

    pub(crate) async fn collect_correlated_errors(
        &self,
        service_map: &HashMap<String, ServiceConfig>,
        baseline_log_ids: &HashMap<String, u64>,
    ) -> Vec<CorrelatedServiceError> {
        static ERR_LINE_RE: OnceLock<Regex> = OnceLock::new();
        let re = ERR_LINE_RE.get_or_init(|| {
            Regex::new(
                r"(?i)\b(Exception|Error:|Traceback|panic:|status code 5\d\d|Internal Server Error)\b",
            )
            .unwrap()
        });
        let mut errors = Vec::new();
        for (sid, svc) in service_map {
            let base_id = baseline_log_ids.get(sid).copied().unwrap_or(0);
            let entries = self.pm.get_logs(sid, Some(120)).await;
            for e in entries {
                if e.id <= base_id {
                    continue;
                }
                if e.level == "ERROR" || re.is_match(&e.plain) {
                    let sample: String = e.plain.chars().take(500).collect();
                    errors.push(CorrelatedServiceError {
                        service_id: sid.clone(),
                        service_name: svc.name.clone(),
                        ts: e.ts,
                        level: e.level,
                        line: sample,
                    });
                }
            }
        }
        if errors.len() > 25 {
            errors.split_off(errors.len() - 25)
        } else {
            errors
        }
    }

    pub async fn start_run(
        self: &Arc<Self>,
        group: ServiceGroup,
        config: AppConfig,
        scenario: GroupScenario,
        opts: GroupRunOptions,
    ) -> GroupScenarioRunRecord {
        let now = now_ms();
        let seq = TMP_PROFILE_SEQ.fetch_add(1, Ordering::Relaxed);
        let run_id = format!("grun-{}-{}", now, seq);
        let mode = match opts.mode.as_str() {
            "playwright_replay" | "playwright_ai" | "frozen_replay" | "ai" => opts.mode.clone(),
            _ => "playwright_ai".to_string(),
        };

        let run = GroupScenarioRunRecord {
            run_id: run_id.clone(),
            group_id: group.id.clone(),
            group_name: group.name.clone(),
            scenario_id: scenario.id.clone(),
            scenario_name: scenario.name.clone(),
            goal: scenario.goal.clone(),
            mode,
            status: "running".into(),
            phase_label: Some("准备拉起分组服务与检查连通性...".into()),
            started_at: now,
            finished_at: None,
            duration_ms: None,
            started_service_ids: Vec::new(),
            active_services: Vec::new(),
            checkpoints: Vec::new(),
            recorded_actions: Vec::new(),
            screenshots: Vec::new(),
            browser_console_errors: Vec::new(),
            browser_network_errors: Vec::new(),
            correlated_backend_errors: Vec::new(),
            playwright_spec: None,
            playwright_assertions_count: None,
            playwright_heal_attempts: None,
            auth_state_roles: Vec::new(),
            summary: None,
            failure_reason: None,
            expected_behavior: None,
            actual_behavior: None,
            root_cause_analysis: None,
            log: String::new(),
            cli_used: None,
            error: None,
        };

        let ctrl = Arc::new(ActiveGroupRunCtrl {
            cancel_flag: AtomicBool::new(false),
            browser_pid: AtomicU32::new(0),
            cli_pid: AtomicU32::new(0),
        });
        self.active_runs
            .lock()
            .await
            .insert(run_id.clone(), Arc::clone(&ctrl));
        self.emit(&run).await;

        let runner = Arc::clone(self);
        let run_clone = run.clone();
        tokio::spawn(async move {
            runner
                .execute_run(run_clone, ctrl, group, config, scenario, opts)
                .await;
            runner.active_runs.lock().await.remove(&run_id);
        });

        run
    }

    async fn execute_run(
        self: &Arc<Self>,
        mut run: GroupScenarioRunRecord,
        ctrl: Arc<ActiveGroupRunCtrl>,
        group: ServiceGroup,
        config: AppConfig,
        scenario: GroupScenario,
        opts: GroupRunOptions,
    ) {
        let safe_run_id = run.run_id.clone();
        let mut logs: Vec<String> = Vec::new();

        if run.mode == "playwright_replay" {
            let has_pw_spec = opts
                .playwright_spec_override
                .as_deref()
                .map(|s| !s.trim().is_empty())
                .unwrap_or(false)
                || scenario
                    .playwright_spec
                    .as_deref()
                    .map(|s| !s.trim().is_empty())
                    .unwrap_or(false);
            if !has_pw_spec {
                let msg = "当前场景尚未保存 Playwright 确定性脚本，无法执行 0-Token 脚本回归".to_string();
                run.status = "failed".into();
                run.phase_label = Some("缺少 Playwright 回归脚本".into());
                run.failure_reason = Some(msg.clone());
                run.error = Some(msg.clone());
                let fin = now_ms();
                run.finished_at = Some(fin);
                run.duration_ms = Some(fin.saturating_sub(run.started_at));
                logs.push(format!("✖ {}", msg));
                run.log = logs.join("\n");
                self.emit(&run).await;
                return;
            }
        }
        if run.mode == "frozen_replay"
            && !scenario
                .frozen_actions
                .as_ref()
                .map(|a| !a.is_empty())
                .unwrap_or(false)
        {
            let msg = "当前场景尚未保存 CDP 固化浏览器动作，无法执行固化回放".to_string();
            run.status = "failed".into();
            run.phase_label = Some("缺少固化回放动作".into());
            run.failure_reason = Some(msg.clone());
            run.error = Some(msg.clone());
            let fin = now_ms();
            run.finished_at = Some(fin);
            run.duration_ms = Some(fin.saturating_sub(run.started_at));
            logs.push(format!("✖ {}", msg));
            run.log = logs.join("\n");
            self.emit(&run).await;
            return;
        }

        let preset_name = opts
            .preset_name
            .clone()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| scenario.preset_name.clone().filter(|s| !s.trim().is_empty()))
            .or_else(|| group.default_preset_name.clone());
        let headed = opts.headed.or(scenario.headed).unwrap_or(false);
        let stop_after = opts
            .stop_started_services_after_run
            .or(scenario.stop_started_services_after_run)
            .unwrap_or(false);

        let resolved_inputs =
            resolve_effective_scenario_inputs(Some(&group), &scenario, &opts.input_values);
        let input_values = resolved_inputs.values.clone();

        let member_services: Vec<ServiceConfig> = group
            .items
            .iter()
            .filter_map(|it| config.services.iter().find(|s| s.id == it.service_id).cloned())
            .collect();

        let preflight_plans = scenario
            .preflight
            .as_ref()
            .map(|p| p.services.clone())
            .unwrap_or_default();

        let mut selected_services: Vec<ServiceConfig> = member_services
            .into_iter()
            .filter(|svc| {
                if !opts.required_service_ids.is_empty() {
                    return opts.required_service_ids.contains(&svc.id);
                }
                if let Some(plan) = preflight_plans.iter().find(|p| p.service_id == svc.id) {
                    return plan.needed;
                }
                infer_default_role(svc) != "worker"
            })
            .collect();

        selected_services.sort_by_key(|svc| {
            preflight_plans
                .iter()
                .find(|p| p.service_id == svc.id)
                .and_then(|p| p.start_order)
                .unwrap_or_else(|| {
                    if infer_default_role(svc) == "backend" {
                        1
                    } else {
                        2
                    }
                })
        });

        let mut service_map: HashMap<String, ServiceConfig> = HashMap::new();
        let mut baseline_log_ids: HashMap<String, u64> = HashMap::new();
        for svc in &selected_services {
            service_map.insert(svc.id.clone(), svc.clone());
            let last_id = self
                .pm
                .get_logs(&svc.id, Some(1))
                .await
                .last()
                .map(|e| e.id)
                .unwrap_or(0);
            baseline_log_ids.insert(svc.id.clone(), last_id);
        }

        // Phase 0: Bring up needed services & inject temporary env overrides
        let phase0_start = now_ms();
        run.checkpoints.push(GroupScenarioCheckpoint {
            id: "cp-env-bringup".into(),
            title: "环境准备：按序拉起缺失服务与连通校验".into(),
            service_id: None,
            service_name: None,
            status: "running".into(),
            detail: None,
            expected: None,
            actual: None,
            screenshot_url: None,
            screenshot_label: None,
            duration_ms: None,
        });
        self.emit(&run).await;

        let phase0_res: Result<(), String> = async {
            for svc in &selected_services {
                if ctrl.cancel_flag.load(Ordering::SeqCst) {
                    return Err("已手动终止场景测试".into());
                }
                let rt = self.pm.get_runtime(&svc.id).await;
                let overrides_for_svc: Vec<&GroupScenarioEnvOverride> = opts
                    .env_overrides
                    .iter()
                    .filter(|ov| ov.service_id == svc.id && !ov.key.trim().is_empty())
                    .collect();

                if rt.status == ServiceRuntimeStatus::Running && overrides_for_svc.is_empty() {
                    let p_str = rt
                        .detected_port
                        .or(svc.port)
                        .map(|p| p.to_string())
                        .unwrap_or_else(|| "?".into());
                    logs.push(format!(
                        "[Env] ✓ 复用运行中服务「{}」(:{})",
                        svc.name, p_str
                    ));
                    run.log = logs.join("\n");
                    continue;
                }

                let mut svc_clone = svc.clone();
                for ov in &overrides_for_svc {
                    let item = EnvVarItem::plain(ov.key.trim(), ov.value.clone());
                    svc_clone.vars.push(item.clone());
                    for p in &mut svc_clone.presets {
                        p.vars.get_or_insert_with(Vec::new).push(item.clone());
                    }
                }

                run.phase_label = Some(format!("正在启动服务「{}」...", svc.name));
                let ov_desc = if overrides_for_svc.is_empty() {
                    String::new()
                } else {
                    let pairs: Vec<String> = overrides_for_svc
                        .iter()
                        .map(|o| format!("{}={}", o.key, o.value))
                        .collect();
                    format!("（注入覆盖变量: {}）", pairs.join(", "))
                };
                logs.push(format!("[Env] ▶ 启动服务「{}」{}...", svc.name, ov_desc));
                run.log = logs.join("\n");
                self.emit(&run).await;

                self.pm
                    .start_service(
                        svc_clone,
                        config.clone(),
                        None,
                        preset_name.clone(),
                        false,
                    )
                    .await?;
                run.started_service_ids.push(svc.id.clone());
                self.pm.wait_for_ready(&svc.id, 45_000).await;

                let after_rt = self.pm.get_runtime(&svc.id).await;
                if after_rt.status != ServiceRuntimeStatus::Running {
                    let extra = after_rt
                        .last_error
                        .map(|e| format!(" · {}", e))
                        .unwrap_or_default();
                    return Err(format!(
                        "服务「{}」未能正常就绪（状态: {:?}{}）",
                        svc.name, after_rt.status, extra
                    ));
                }
                let p_str = after_rt
                    .detected_port
                    .or(svc.port)
                    .map(|p| p.to_string())
                    .unwrap_or_else(|| "?".into());
                logs.push(format!("[Env] ✓ 服务「{}」已就绪 (:{})", svc.name, p_str));
                run.log = logs.join("\n");
            }
            Ok(())
        }
        .await;

        if let Err(msg) = phase0_res {
            if let Some(cp0) = run.checkpoints.first_mut() {
                cp0.status = "failed".into();
                cp0.duration_ms = Some(now_ms().saturating_sub(phase0_start));
                cp0.detail = Some(msg.clone());
            }
            run.status = if ctrl.cancel_flag.load(Ordering::SeqCst) {
                "cancelled".into()
            } else {
                "failed".into()
            };
            run.error = Some(msg.clone());
            run.failure_reason = Some(msg.clone());
            run.correlated_backend_errors = self
                .collect_correlated_errors(&service_map, &baseline_log_ids)
                .await;
            let fin = now_ms();
            run.finished_at = Some(fin);
            run.duration_ms = Some(fin.saturating_sub(run.started_at));
            logs.push(format!("✖ 环境准备阶段失败: {}", msg));
            run.log = logs.join("\n");
            self.emit(&run).await;
            return;
        }

        let all_runtimes = discover_all_runtimes(&config).await;
        let mut active_endpoints = Vec::new();
        for svc in &selected_services {
            let rt = self.pm.get_runtime(&svc.id).await;
            let resolved = resolve_service_execution(
                svc,
                &config,
                None,
                preset_name.as_deref(),
                &all_runtimes,
            );
            let port = rt.detected_port.or(resolved.preview.port).or(svc.port);
            active_endpoints.push(GroupActiveServiceEndpoint {
                service_id: svc.id.clone(),
                service_name: svc.name.clone(),
                port,
                base_url: port.map(|p| format!("http://127.0.0.1:{}", p)),
            });
        }
        run.active_services = active_endpoints;

        if let Some(cp0) = run.checkpoints.first_mut() {
            cp0.status = "passed".into();
            cp0.duration_ms = Some(now_ms().saturating_sub(phase0_start));
            cp0.detail = Some(format!(
                "已就绪 {} 个服务（新拉起 {} 个）",
                run.active_services.len(),
                run.started_service_ids.len()
            ));
        }
        self.emit(&run).await;

        // Option 1 Engine: Playwright Deterministic Test Framework (+ AI Generation & Self-Healing)
        if run.mode == "playwright_ai" || run.mode == "playwright_replay" {
            let smart_cands: Vec<(String, String, bool, String)> = selected_services
                .iter()
                .map(|svc| (svc.id.clone(), svc.name.clone(), true, infer_default_role(svc)))
                .collect();
            let start_sid = scenario
                .start_service_id
                .clone()
                .or_else(|| {
                    scenario
                        .preflight
                        .as_ref()
                        .and_then(|p| p.suggested_start_service_id.clone())
                })
                .or_else(|| pick_smart_default_start_service_id(&scenario.goal, &smart_cands));
            let eff_start_url = scenario
                .start_url
                .clone()
                .filter(|s| !s.trim().is_empty())
                .or_else(|| {
                    scenario
                        .preflight
                        .as_ref()
                        .and_then(|p| p.suggested_start_url.clone())
                })
                .unwrap_or_else(|| "/".into());

            let is_replay_only = run.mode == "playwright_replay";
            if let Err(err_msg) = run_playwright_group_scenario(
                self,
                &mut run,
                &mut logs,
                &ctrl,
                &config,
                Some(&group),
                &scenario,
                &service_map,
                &baseline_log_ids,
                infer_default_role,
                start_sid,
                eff_start_url,
                &input_values,
                headed,
                is_replay_only,
                opts.playwright_spec_override.clone(),
                opts.provider.as_ref(),
            )
            .await
            {
                run.correlated_backend_errors = self
                    .collect_correlated_errors(&service_map, &baseline_log_ids)
                    .await;
                let cancelled = ctrl.cancel_flag.load(Ordering::SeqCst);
                run.status = if cancelled { "cancelled" } else { "failed" }.into();
                run.phase_label = Some(
                    if cancelled {
                        "已手动终止"
                    } else {
                        "Playwright 执行异常中断"
                    }
                    .into(),
                );
                run.failure_reason = Some(err_msg.clone());
                run.actual_behavior = Some(err_msg.clone());
                run.root_cause_analysis = Some(err_msg.clone());
                run.error = Some(err_msg.clone());
                let fin = now_ms();
                run.finished_at = Some(fin);
                run.duration_ms = Some(fin.saturating_sub(run.started_at));
                logs.push(format!("✖ Playwright 执行中断: {}", err_msg));
                run.log = logs.join("\n");
                self.emit(&run).await;
            }
            if stop_after && !run.started_service_ids.is_empty() {
                for sid in &run.started_service_ids {
                    let _ = self.pm.stop_service(sid).await;
                }
            }
            return;
        }

        let Some(browser_exe) = find_local_browser_executable() else {
            let msg = "未在本机找到 Microsoft Edge 或 Google Chrome 浏览器".to_string();
            run.status = "failed".into();
            run.error = Some(msg.clone());
            run.failure_reason = Some(msg);
            let fin = now_ms();
            run.finished_at = Some(fin);
            run.duration_ms = Some(fin.saturating_sub(run.started_at));
            self.emit(&run).await;
            return;
        };

        let debug_port = match get_free_port() {
            Ok(p) => p,
            Err(e) => {
                run.status = "failed".into();
                run.error = Some(e.clone());
                run.failure_reason = Some(e);
                let fin = now_ms();
                run.finished_at = Some(fin);
                run.duration_ms = Some(fin.saturating_sub(run.started_at));
                self.emit(&run).await;
                return;
            }
        };

        let seq = TMP_PROFILE_SEQ.fetch_add(1, Ordering::Relaxed);
        let profile_dir =
            std::env::temp_dir().join(format!("servicedeck-grp-scenario-{}-{}", now_ms(), seq));
        let _ = fs::create_dir_all(&profile_dir);
        let mut args = vec![
            format!("--remote-debugging-port={}", debug_port),
            format!("--user-data-dir={}", profile_dir.to_string_lossy()),
            "--no-first-run".into(),
            "--no-default-browser-check".into(),
            "--disable-popup-blocking".into(),
            "--disable-background-networking".into(),
            "--window-size=1280,800".into(),
        ];
        if !headed {
            args.push("--headless=new".into());
            args.push("--disable-gpu".into());
        }
        args.push("about:blank".into());

        let mut cmd = Command::new(&browser_exe);
        cmd.args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if !headed {
            hide_window(&mut cmd);
        }

        let child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                let _ = fs::remove_dir_all(&profile_dir);
                let msg = format!("启动浏览器失败: {}", e);
                run.status = "failed".into();
                run.error = Some(msg.clone());
                run.failure_reason = Some(msg);
                let fin = now_ms();
                run.finished_at = Some(fin);
                run.duration_ms = Some(fin.saturating_sub(run.started_at));
                self.emit(&run).await;
                return;
            }
        };
        let bpid = child.id().unwrap_or(0);
        ctrl.browser_pid.store(bpid, Ordering::SeqCst);

        let mut session: Option<CdpSession> = None;
        let mut shot_seq: usize = 1;
        let suggested_start_sid = scenario.start_service_id.clone().or_else(|| {
            scenario
                .preflight
                .as_ref()
                .and_then(|p| p.suggested_start_service_id.clone())
        });

        let resolve_base_url = |target_sid: Option<&str>,
                                endpoints: &[GroupActiveServiceEndpoint]|
         -> Option<String> {
            if let Some(sid) = target_sid {
                if let Some(hit) = endpoints.iter().find(|s| s.service_id == sid) {
                    if hit.base_url.is_some() {
                        return hit.base_url.clone();
                    }
                }
            }
            if let Some(ref sid) = suggested_start_sid {
                if let Some(hit) = endpoints.iter().find(|s| &s.service_id == sid) {
                    if hit.base_url.is_some() {
                        return hit.base_url.clone();
                    }
                }
            }
            if let Some(front) = endpoints.iter().find(|s| {
                service_map
                    .get(&s.service_id)
                    .map(|svc| infer_default_role(svc) != "backend")
                    .unwrap_or(false)
                    && s.base_url.is_some()
            }) {
                return front.base_url.clone();
            }
            endpoints.iter().find_map(|s| s.base_url.clone())
        };

        let exec_outcome: Result<(), String> = async {
            let ws_url = wait_for_cdp_ws_url(debug_port, &ctrl.cancel_flag).await?;
            let mut cdp = CdpSession::connect(&ws_url).await?;
            cdp.send("Page.enable", json!({}), 10_000).await?;
            cdp.send("Runtime.enable", json!({}), 10_000).await?;
            cdp.send("Network.enable", json!({}), 10_000).await?;
            cdp.send("Log.enable", json!({}), 10_000).await?;
            cdp.send(
                "Emulation.setDeviceMetricsOverride",
                json!({ "width": 1280, "height": 800, "deviceScaleFactor": 1, "mobile": false }),
                10_000,
            )
            .await?;
            session = Some(cdp);

            // Mode A: Frozen deterministic replay
            if run.mode == "frozen_replay" {
                let frozen_list = scenario.frozen_actions.clone().unwrap_or_default();
                if !frozen_list.is_empty() {
                    run.phase_label = Some("正在按固化动作跨服务回放并截取界面...".into());
                    run.checkpoints.push(GroupScenarioCheckpoint {
                        id: "cp-frozen-replay".into(),
                        title: format!("固化链路回放（共 {} 个跨端动作）", frozen_list.len()),
                        service_id: None,
                        service_name: None,
                        status: "running".into(),
                        detail: None,
                        expected: None,
                        actual: None,
                        screenshot_url: None,
                        screenshot_label: None,
                        duration_ms: None,
                    });
                    self.emit(&run).await;
                    let replay_start = now_ms();
                    let mut cur_sid = suggested_start_sid.clone();

                    for (idx, act) in frozen_list.iter().enumerate() {
                        if ctrl.cancel_flag.load(Ordering::SeqCst) {
                            return Err("已手动终止场景测试".into());
                        }
                        if let Some(ref sid) = act.service_id {
                            cur_sid = Some(sid.clone());
                        }
                        let base_url = resolve_base_url(cur_sid.as_deref(), &run.active_services);
                        let b_act = to_browser_action(act);
                        logs.push(format!("[Replay {}/{}] {:?}", idx + 1, frozen_list.len(), act.kind));
                        exec_single_action(
                            session.as_mut().unwrap(),
                            &b_act,
                            base_url.as_deref(),
                            &safe_run_id,
                            &mut shot_seq,
                            &mut run.screenshots,
                            &mut logs,
                            &ctrl.cancel_flag,
                        )
                        .await?;
                        run.recorded_actions.push(act.clone());
                        run.log = logs.join("\n");
                    }

                    capture_screenshot(
                        session.as_mut().unwrap(),
                        &safe_run_id,
                        "固化回放最终界面截图",
                        &mut shot_seq,
                        &mut run.screenshots,
                        &mut logs,
                    )
                    .await;
                    run.log = logs.join("\n");
                    let final_shot = run.screenshots.last().cloned();
                    if let Some(cp) = run.checkpoints.last_mut() {
                        cp.status = "passed".into();
                        cp.duration_ms = Some(now_ms().saturating_sub(replay_start));
                        cp.screenshot_url = final_shot.as_ref().map(|s| s.url.clone());
                        cp.screenshot_label = final_shot.as_ref().map(|s| s.label.clone());
                    }
                    run.correlated_backend_errors = self
                        .collect_correlated_errors(&service_map, &baseline_log_ids)
                        .await;
                    if let Some(ref c) = session {
                        run.browser_console_errors = c.console_errors.clone();
                        run.browser_network_errors = c.network_errors.clone();
                    }
                    run.status = "passed".into();
                    run.phase_label = Some("测试通过".into());
                    run.summary = Some(format!(
                        "固化跨端链路回放通过（执行 {} 个动作，留存 {} 张真实界面截图）。",
                        frozen_list.len(),
                        run.screenshots.len()
                    ));
                    let fin = now_ms();
                    run.finished_at = Some(fin);
                    run.duration_ms = Some(fin.saturating_sub(run.started_at));
                    self.emit(&run).await;
                    return Ok(());
                }
            }

            // Mode B: AI CLI Goal-Driven Cross-Service Execution
            let ai_cfg = get_effective_ai_cli_config(&config, opts.provider.as_ref());
            run.cli_used = Some(format!("{:?}", ai_cfg.provider).to_lowercase());

            let mut current_service_id = suggested_start_sid
                .clone()
                .or_else(|| {
                    run.active_services
                        .iter()
                        .find(|s| {
                            service_map
                                .get(&s.service_id)
                                .map(|svc| infer_default_role(svc) != "backend")
                                .unwrap_or(false)
                                && s.base_url.is_some()
                        })
                        .map(|s| s.service_id.clone())
                })
                .or_else(|| run.active_services.first().map(|s| s.service_id.clone()));

            let start_url = scenario
                .start_url
                .clone()
                .filter(|s| !s.trim().is_empty())
                .or_else(|| {
                    scenario
                        .preflight
                        .as_ref()
                        .and_then(|p| p.suggested_start_url.clone())
                })
                .unwrap_or_else(|| "/".into());

            if let Some(init_base) =
                resolve_base_url(current_service_id.as_deref(), &run.active_services)
            {
                let init_act = GroupScenarioFrozenAction {
                    id: format!("act-init-{}", now_ms()),
                    service_id: current_service_id.clone(),
                    kind: BrowserActionKind::Goto,
                    label: None,
                    url: Some(start_url.clone()),
                    selector: None,
                    value: None,
                    timeout_ms: None,
                    delay_ms: None,
                };
                if let Ok(full_u) = resolve_target_url(Some(&start_url), Some(&init_base)) {
                    logs.push(format!("[Init] 打开入口页面: {}", full_u));
                }
                let b_act = to_browser_action(&init_act);
                exec_single_action(
                    session.as_mut().unwrap(),
                    &b_act,
                    Some(&init_base),
                    &safe_run_id,
                    &mut shot_seq,
                    &mut run.screenshots,
                    &mut logs,
                    &ctrl.cancel_flag,
                )
                .await?;
                run.recorded_actions.push(init_act);
                run.log = logs.join("\n");
            }

            let max_rounds = 8usize;
            let mut last_action_error: Option<String> = None;

            for round in 1..=max_rounds {
                if ctrl.cancel_flag.load(Ordering::SeqCst) {
                    return Err("已手动终止场景测试".into());
                }
                run.phase_label = Some(format!(
                    "AI 正在执行跨端验证（第 {}/{} 步）...",
                    round, max_rounds
                ));
                self.emit(&run).await;

                let snapshot = session
                    .as_mut()
                    .unwrap()
                    .eval_value(DOM_SNAPSHOT_SCRIPT, 10_000)
                    .await?;
                run.correlated_backend_errors = self
                    .collect_correlated_errors(&service_map, &baseline_log_ids)
                    .await;
                if let Some(ref c) = session {
                    run.browser_console_errors = c.console_errors.clone();
                    run.browser_network_errors = c.network_errors.clone();
                }

                let snap_url = snapshot.get("url").and_then(|v| v.as_str()).unwrap_or("");
                let snap_title = snapshot
                    .get("title")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or("(无标题)");
                let snap_body = snapshot
                    .get("bodyText")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or("(空白页)");

                let mut elem_lines = Vec::new();
                if let Some(arr) = snapshot.get("elements").and_then(|v| v.as_array()) {
                    for (i, el) in arr.iter().enumerate() {
                        let tag = el.get("tag").and_then(|v| v.as_str()).unwrap_or("el");
                        let sel = el.get("selector").and_then(|v| v.as_str()).unwrap_or("");
                        let mut attrs = Vec::new();
                        for (k, q) in [
                            ("type", false),
                            ("placeholder", true),
                            ("text", true),
                            ("value", true),
                            ("href", true),
                        ] {
                            if let Some(val) = el.get(k).and_then(|v| v.as_str()) {
                                if q {
                                    attrs.push(format!("{}=\"{}\"", k, val));
                                } else {
                                    attrs.push(format!("{}={}", k, val));
                                }
                            }
                        }
                        let attr_str = if attrs.is_empty() {
                            String::new()
                        } else {
                            format!(" {}", attrs.join(" "))
                        };
                        let sel_json = serde_json::to_string(sel).unwrap_or_else(|_| "\"\"".into());
                        elem_lines.push(format!(
                            "[{}] <{}{}> selector: {}",
                            i + 1,
                            tag,
                            attr_str,
                            sel_json
                        ));
                    }
                }

                let endpoints_text: String = run
                    .active_services
                    .iter()
                    .map(|s| {
                        let svc = service_map.get(&s.service_id);
                        let role = svc
                            .map(infer_default_role)
                            .unwrap_or_else(|| "service".into());
                        let cwd = svc.map(|x| x.cwd.as_str()).unwrap_or("");
                        format!(
                            "- serviceId=\"{}\" | 名称=\"{}\" | 角色={} | 地址={} | 代码目录={}",
                            s.service_id,
                            s.service_name,
                            role,
                            s.base_url.as_deref().unwrap_or("无HTTP端口"),
                            cwd
                        )
                    })
                    .collect::<Vec<_>>()
                    .join("\n");

                let inputs_text = format_prompt_input_lines(&resolved_inputs);

                let backend_err_text: String = run
                    .correlated_backend_errors
                    .iter()
                    .rev()
                    .take(8)
                    .rev()
                    .map(|e| format!("[{}] {}: {}", e.service_name, e.level, e.line))
                    .collect::<Vec<_>>()
                    .join("\n");

                let hist_text: String = run
                    .recorded_actions
                    .iter()
                    .enumerate()
                    .map(|(idx, a)| {
                        let target = a
                            .url
                            .as_deref()
                            .or(a.selector.as_deref())
                            .or(a.value.as_deref())
                            .or(a.label.as_deref())
                            .unwrap_or("");
                        format!(
                            "{}. [{}] {:?} {}",
                            idx + 1,
                            a.service_id.as_deref().unwrap_or("browser"),
                            a.kind,
                            target
                        )
                    })
                    .collect::<Vec<_>>()
                    .join("\n");

                let mut prompt_lines = vec![
                    "你正在作为 ServiceDeck 的「分组级跨端自动化测试执行专家」，通过控制真实浏览器（可在组内管理端、H5端等不同服务 URL 间自由跳转）并结合后端实时日志，完整验证用户的业务需求。".to_string(),
                    String::new(),
                    "## 业务测试需求".into(),
                    scenario.goal.clone(),
                ];
                if !inputs_text.is_empty() {
                    prompt_lines.push(format!("\n## 用户已确认的测试账号与补充参数\n{}", inputs_text));
                }
                prompt_lines.push(format!(
                    "\n## 当前分组内已就绪的服务列表（可通过 goto 切换任意服务的完整 URL 或指定 serviceId）\n{}",
                    endpoints_text
                ));
                prompt_lines.push(format!(
                    "\n## 当前浏览器页面状态（第 {}/{} 轮）\n- 当前 URL: {}\n- 页面标题: {}\n- 可交互元素 ({} 个):\n{}\n- 页面可见文本摘要:\n{}",
                    round,
                    max_rounds,
                    snap_url,
                    snap_title,
                    elem_lines.len(),
                    if elem_lines.is_empty() {
                        "(当前页面无可见交互元素，注意检查是否白屏)".into()
                    } else {
                        elem_lines.join("\n")
                    },
                    snap_body
                ));
                if !run.browser_console_errors.is_empty() {
                    let tail: Vec<String> = run
                        .browser_console_errors
                        .iter()
                        .rev()
                        .take(5)
                        .rev()
                        .cloned()
                        .collect();
                    prompt_lines.push(format!("- 浏览器 Console 报错:\n{}", tail.join("\n")));
                }
                if !run.browser_network_errors.is_empty() {
                    let tail: Vec<String> = run
                        .browser_network_errors
                        .iter()
                        .rev()
                        .take(5)
                        .rev()
                        .cloned()
                        .collect();
                    prompt_lines.push(format!("- 浏览器网络请求失败:\n{}", tail.join("\n")));
                }
                if !backend_err_text.is_empty() {
                    prompt_lines.push(format!("- 组内后端服务实时错误日志:\n{}", backend_err_text));
                }
                prompt_lines.push(format!(
                    "\n## 已执行动作历史\n{}",
                    if hist_text.is_empty() {
                        "(刚打开首屏)".into()
                    } else {
                        hist_text
                    }
                ));
                if let Some(ref le) = last_action_error {
                    prompt_lines.push(format!("- 上一轮动作执行异常: {}", le));
                }
                prompt_lines.push(
                    r##"
## 输出要求（严格只输出一个 JSON 代码块）
```json
{
  "done": false,
  "passed": true,
  "checkpointTitle": "本轮执行的业务验收节点名称",
  "serviceId": "本轮主要操作的目标 serviceId",
  "thought": "简短说明本轮观察与操作意图",
  "summary": "当 done=true 且 passed=true 时填写完整验收通过总结",
  "expectedBehavior": "当 passed=false 时必填：按需求原本期望出现的页面或接口结果",
  "actualBehavior": "当 passed=false 时必填：实际在页面/接口/日志观察到的错误现象",
  "failureReason": "当 passed=false 时必填：一句话概括失败原因",
  "rootCauseAnalysis": "当 passed=false 时必填：结合前端现象、接口状态码与后端报错日志定位具体代码/逻辑根因",
  "actions": [
    { "serviceId": "可选，切换服务时填写", "kind": "goto | wait_selector | fill | click | press | wait | assert_text | assert_url | screenshot", "url": "/...", "selector": "...", "value": "...", "label": "截图说明" }
  ]
}
```
注意：
1. 跨端切换时，请在 goto 动作中填写目标服务的完整地址或设置对应 serviceId + 相对路径。
2. 若发现功能不符合需求、页面白屏、越权未被拦截或后端抛出 500 异常，请立即设 "done": true, "passed": false 并详细填写 expectedBehavior / actualBehavior / failureReason / rootCauseAnalysis！
3. 若全部业务链路均验证通过，设 "done": true, "passed": true，并附上最终 assert_text / screenshot 动作。"##
                        .into(),
                );

                last_action_error = None;
                let primary_cwd = current_service_id
                    .as_ref()
                    .and_then(|sid| service_map.get(sid))
                    .map(|s| s.cwd.clone())
                    .or_else(|| selected_services.first().map(|s| s.cwd.clone()))
                    .unwrap_or_else(|| ".".into());

                let ai_res = invoke_ai_cli(
                    &ai_cfg,
                    &prompt_lines.join("\n"),
                    &primary_cwd,
                    None,
                    Some(95_000),
                    Some(&ctrl.cancel_flag),
                    Some(&ctrl.cli_pid),
                )
                .await;
                run.cli_used = Some(ai_res.cli_used.clone());
                if !ai_res.ok {
                    return Err(ai_res
                        .error
                        .unwrap_or_else(|| "AI CLI 调用失败".into()));
                }

                let Some(parsed) = extract_first_json_object(&ai_res.output) else {
                    return Err("AI CLI 未返回可解析的 JSON 执行计划".into());
                };

                let done = parsed.get("done").and_then(|v| v.as_bool()).unwrap_or(false);
                let passed = parsed
                    .get("passed")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(true);
                let cp_title = parsed
                    .get("checkpointTitle")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("步骤 {} 跨端交互验证", round));
                if let Some(sid) = parsed
                    .get("serviceId")
                    .and_then(|v| v.as_str())
                    .filter(|s| service_map.contains_key(*s))
                {
                    current_service_id = Some(sid.to_string());
                }
                let thought = parsed
                    .get("thought")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .unwrap_or("")
                    .to_string();
                if !thought.is_empty() {
                    logs.push(format!("[Round {}] 🤖 {}", round, thought));
                    run.log = logs.join("\n");
                }

                run.checkpoints.push(GroupScenarioCheckpoint {
                    id: format!("cp-round-{}-{}", round, now_ms()),
                    title: cp_title.clone(),
                    service_id: current_service_id.clone(),
                    service_name: current_service_id
                        .as_ref()
                        .and_then(|sid| service_map.get(sid).map(|s| s.name.clone())),
                    status: "running".into(),
                    detail: if thought.is_empty() {
                        None
                    } else {
                        Some(thought.clone())
                    },
                    expected: None,
                    actual: None,
                    screenshot_url: None,
                    screenshot_label: None,
                    duration_ms: None,
                });
                self.emit(&run).await;
                let cp_start = now_ms();

                let prev_shot_len = run.screenshots.len();
                let mut action_err: Option<String> = None;

                if let Some(arr) = parsed.get("actions").and_then(|v| v.as_array()) {
                    for (ai_idx, item) in arr.iter().enumerate() {
                        let Some(kind) = item
                            .get("kind")
                            .and_then(|v| serde_json::from_value::<BrowserActionKind>(v.clone()).ok())
                        else {
                            let bad_kind = item
                                .get("kind")
                                .and_then(|v| v.as_str())
                                .unwrap_or("");
                            let e = format!(
                                "不支持的浏览器动作类型: \"{}\"（仅允许 goto / wait_selector / fill / click / press / wait / assert_text / assert_url / screenshot）",
                                bad_kind
                            );
                            logs.push(format!("  ⚠ {}", e));
                            run.log = logs.join("\n");
                            action_err = Some(e.clone());
                            last_action_error = Some(e);
                            break;
                        };
                        let act_sid = item
                            .get("serviceId")
                            .and_then(|v| v.as_str())
                            .filter(|s| service_map.contains_key(*s))
                            .map(str::to_string)
                            .or_else(|| current_service_id.clone());
                        if act_sid.is_some() {
                            current_service_id = act_sid.clone();
                        }

                        let frozen_act = GroupScenarioFrozenAction {
                            id: format!("act-{}-{}-{}", round, ai_idx + 1, now_ms()),
                            service_id: act_sid.clone(),
                            kind,
                            label: item
                                .get("label")
                                .and_then(|v| v.as_str())
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .map(str::to_string),
                            url: item
                                .get("url")
                                .and_then(|v| v.as_str())
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .map(str::to_string),
                            selector: item
                                .get("selector")
                                .and_then(|v| v.as_str())
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .map(str::to_string),
                            value: item
                                .get("value")
                                .and_then(|v| v.as_str())
                                .map(str::to_string),
                            timeout_ms: item.get("timeoutMs").and_then(|v| v.as_u64()),
                            delay_ms: item.get("delayMs").and_then(|v| v.as_u64()),
                        };

                        let base_url =
                            resolve_base_url(act_sid.as_deref(), &run.active_services);
                        let b_act = to_browser_action(&frozen_act);
                        match exec_single_action(
                            session.as_mut().unwrap(),
                            &b_act,
                            base_url.as_deref(),
                            &safe_run_id,
                            &mut shot_seq,
                            &mut run.screenshots,
                            &mut logs,
                            &ctrl.cancel_flag,
                        )
                        .await
                        {
                            Ok(()) => {
                                run.recorded_actions.push(frozen_act);
                                run.log = logs.join("\n");
                            }
                            Err(e) => {
                                logs.push(format!("  ⚠ 动作执行异常: {}", e));
                                run.log = logs.join("\n");
                                action_err = Some(e.clone());
                                last_action_error = Some(e);
                                break;
                            }
                        }
                    }
                }

                // Always guarantee a real UI screenshot per checkpoint / failure
                if run.screenshots.len() == prev_shot_len {
                    let auto_lbl = if done && !passed {
                        format!("步骤 {} 失败现场 · {}", round, cp_title)
                    } else {
                        format!("步骤 {} · {}", round, cp_title)
                    };
                    capture_screenshot(
                        session.as_mut().unwrap(),
                        &safe_run_id,
                        &auto_lbl,
                        &mut shot_seq,
                        &mut run.screenshots,
                        &mut logs,
                    )
                    .await;
                    run.log = logs.join("\n");
                }
                let latest_shot = run.screenshots.last().cloned();
                if let Some(cp) = run.checkpoints.last_mut() {
                    cp.duration_ms = Some(now_ms().saturating_sub(cp_start));
                    cp.screenshot_url = latest_shot.as_ref().map(|s| s.url.clone());
                    cp.screenshot_label = latest_shot.as_ref().map(|s| s.label.clone());
                }

                if let Some(ref err_msg) = action_err {
                    if !done {
                        if let Some(cp) = run.checkpoints.last_mut() {
                            cp.status = "failed".into();
                            cp.detail = Some(err_msg.clone());
                        }
                        self.emit(&run).await;
                        continue;
                    }
                }

                if done {
                    run.correlated_backend_errors = self
                        .collect_correlated_errors(&service_map, &baseline_log_ids)
                        .await;
                    if let Some(ref c) = session {
                        run.browser_console_errors = c.console_errors.clone();
                        run.browser_network_errors = c.network_errors.clone();
                    }

                    if passed && action_err.is_none() {
                        let executed_assertions = run
                            .recorded_actions
                            .iter()
                            .filter(|a| {
                                matches!(
                                    a.kind,
                                    BrowserActionKind::AssertText | BrowserActionKind::AssertUrl
                                )
                            })
                            .count();
                        let on_login_gate = session
                            .as_mut()
                            .unwrap()
                            .eval_value(
                                r#"(() => {
                                    const vis = (el) => {
                                        const r = el.getBoundingClientRect();
                                        if (r.width <= 0 || r.height <= 0) return false;
                                        const st = window.getComputedStyle(el);
                                        return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity) !== 0;
                                    };
                                    const pwds = Array.from(document.querySelectorAll('input[type="password"]')).filter(vis);
                                    const txt = String(document.body?.innerText || '');
                                    return pwds.length > 0 && /(登录|sign\s*in|log\s*in|账号|密码)/i.test(txt);
                                })()"#,
                                4000,
                            )
                            .await
                            .ok()
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false);
                        let allow_auth_gate = is_negative_auth_goal(
                            &scenario.goal,
                            scenario.expected_outcome.as_deref(),
                        );
                        if executed_assertions < 1 || (on_login_gate && !allow_auth_gate) {
                            let gate_msg = if on_login_gate && !allow_auth_gate {
                                "硬门禁拦截：页面仍停留在权限/登录页，未进入实际业务页面".to_string()
                            } else {
                                "硬门禁拦截：未执行任何 assert_text / assert_url 浏览器断言，拒绝直接判通过".to_string()
                            };
                            logs.push(format!("  ⚠ {}", gate_msg));
                            run.log = logs.join("\n");
                            last_action_error = Some(gate_msg.clone());
                            if let Some(cp) = run.checkpoints.last_mut() {
                                cp.status = "failed".into();
                                cp.detail = Some(gate_msg.clone());
                            }
                            self.emit(&run).await;
                            if round < max_rounds {
                                continue;
                            }
                            run.status = "failed".into();
                            run.phase_label = Some("硬门禁拦截：未满足验收条件".into());
                            run.failure_reason = Some(gate_msg.clone());
                            run.actual_behavior = Some(gate_msg.clone());
                            run.error = Some(gate_msg);
                            let fin = now_ms();
                            run.finished_at = Some(fin);
                            run.duration_ms = Some(fin.saturating_sub(run.started_at));
                            self.emit(&run).await;
                            return Ok(());
                        }
                        if let Some(cp) = run.checkpoints.last_mut() {
                            cp.status = "passed".into();
                        }
                        run.status = "passed".into();
                        run.phase_label = Some("全链路验收通过".into());
                        let sum = parsed
                            .get("summary")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                            .unwrap_or_else(|| {
                                if !thought.is_empty() {
                                    thought.clone()
                                } else {
                                    format!("需求「{}」跨服务验证通过", scenario.name)
                                }
                            });
                        logs.push(format!("✓ 全链路测试通过：{}", sum));
                        run.log = logs.join("\n");
                        run.summary = Some(sum);
                        let fin = now_ms();
                        run.finished_at = Some(fin);
                        run.duration_ms = Some(fin.saturating_sub(run.started_at));
                        self.emit(&run).await;
                        return Ok(());
                    } else {
                        let exp = parsed
                            .get("expectedBehavior")
                            .and_then(|v| v.as_str())
                            .map(str::to_string);
                        let act_beh = parsed
                            .get("actualBehavior")
                            .and_then(|v| v.as_str())
                            .map(str::to_string)
                            .or_else(|| action_err.clone());
                        if let Some(cp) = run.checkpoints.last_mut() {
                            cp.status = "failed".into();
                            cp.expected = exp.clone();
                            cp.actual = act_beh.clone();
                        }
                        run.status = "failed".into();
                        run.phase_label = Some(format!("在「{}」未通过", cp_title));
                        run.expected_behavior =
                            Some(exp.unwrap_or_else(|| format!("满足需求：{}", scenario.goal)));
                        run.actual_behavior = Some(
                            act_beh
                                .or_else(|| {
                                    parsed
                                        .get("summary")
                                        .and_then(|v| v.as_str())
                                        .map(str::to_string)
                                })
                                .unwrap_or_else(|| "页面或接口实际表现与预期不符".into()),
                        );
                        let reason = parsed
                            .get("failureReason")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                            .or(action_err)
                            .unwrap_or_else(|| "业务场景验收未通过".into());
                        let backend_hint = if run.correlated_backend_errors.is_empty() {
                            String::new()
                        } else {
                            let lines: Vec<String> = run
                                .correlated_backend_errors
                                .iter()
                                .rev()
                                .take(3)
                                .rev()
                                .map(|e| format!("[{}] {}", e.service_name, e.line))
                                .collect();
                            format!("\n关联后端异常日志：\n{}", lines.join("\n"))
                        };
                        run.root_cause_analysis = Some(
                            parsed
                                .get("rootCauseAnalysis")
                                .and_then(|v| v.as_str())
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .map(str::to_string)
                                .unwrap_or_else(|| format!("{}{}", reason, backend_hint)),
                        );
                        run.failure_reason = Some(reason.clone());
                        run.error = Some(reason.clone());
                        logs.push(format!("✖ 测试未通过：{}", reason));
                        run.log = logs.join("\n");
                        let fin = now_ms();
                        run.finished_at = Some(fin);
                        run.duration_ms = Some(fin.saturating_sub(run.started_at));
                        self.emit(&run).await;
                        return Ok(());
                    }
                }

                if let Some(cp) = run.checkpoints.last_mut() {
                    cp.status = "passed".into();
                }
                self.emit(&run).await;
            }

            // Reached max_rounds
            capture_screenshot(
                session.as_mut().unwrap(),
                &safe_run_id,
                "达到最大执行轮次现场截图",
                &mut shot_seq,
                &mut run.screenshots,
                &mut logs,
            )
            .await;
            run.log = logs.join("\n");
            run.correlated_backend_errors = self
                .collect_correlated_errors(&service_map, &baseline_log_ids)
                .await;
            if let Some(ref c) = session {
                run.browser_console_errors = c.console_errors.clone();
                run.browser_network_errors = c.network_errors.clone();
            }
            let msg = format!(
                "已执行 {} 轮仍未完成全部验收断言，请检查截图与日志",
                max_rounds
            );
            run.status = "failed".into();
            run.phase_label = Some("达到最大轮次未完成全部断言".into());
            run.failure_reason = Some(msg.clone());
            run.error = Some(msg);
            let fin = now_ms();
            run.finished_at = Some(fin);
            run.duration_ms = Some(fin.saturating_sub(run.started_at));
            self.emit(&run).await;
            Ok(())
        }
        .await;

        if let Err(err_msg) = exec_outcome {
            if let Some(ref mut cdp) = session {
                capture_screenshot(
                    cdp,
                    &safe_run_id,
                    "异常中断现场定格截图",
                    &mut shot_seq,
                    &mut run.screenshots,
                    &mut logs,
                )
                .await;
                run.browser_console_errors = cdp.console_errors.clone();
                run.browser_network_errors = cdp.network_errors.clone();
            }
            run.correlated_backend_errors = self
                .collect_correlated_errors(&service_map, &baseline_log_ids)
                .await;
            let cancelled = ctrl.cancel_flag.load(Ordering::SeqCst);
            run.status = if cancelled {
                "cancelled".into()
            } else {
                "failed".into()
            };
            run.phase_label = Some(if cancelled {
                "已手动终止".into()
            } else {
                "执行异常中断".into()
            });
            run.failure_reason = Some(err_msg.clone());
            run.actual_behavior = Some(err_msg.clone());
            run.root_cause_analysis = Some(if run.correlated_backend_errors.is_empty() {
                err_msg.clone()
            } else {
                let tail: Vec<String> = run
                    .correlated_backend_errors
                    .iter()
                    .rev()
                    .take(4)
                    .rev()
                    .map(|e| format!("[{}] {}", e.service_name, e.line))
                    .collect();
                format!("{}\n同一时刻组内后端异常：\n{}", err_msg, tail.join("\n"))
            });
            run.error = Some(err_msg.clone());
            logs.push(format!("✖ 执行中断: {}", err_msg));
            run.log = logs.join("\n");
            let fin = now_ms();
            run.finished_at = Some(fin);
            run.duration_ms = Some(fin.saturating_sub(run.started_at));
            self.emit(&run).await;
        }

        if let Some(cdp) = session {
            cdp.close().await;
        }
        ctrl.browser_pid.store(0, Ordering::SeqCst);
        if bpid > 0 {
            let _ = terminate_process_tree_verified(&[bpid], 3000).await;
        }
        let _ = fs::remove_dir_all(&profile_dir);

        if stop_after {
            for sid in &run.started_service_ids {
                let _ = self.pm.stop_service(sid).await;
            }
        }
    }
}

// --- Axum HTTP Handlers ---

pub async fn preflight_group_scenario_handler(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    let cfg = state.config.read().await.clone();
    let Some(group) = cfg.groups.iter().find(|g| g.id == id).cloned() else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "未找到编排组" }))).into_response();
    };
    let goal = body
        .get("goal")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    if goal.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "请输入自然语言业务测试需求" })),
        )
            .into_response();
    }

    let member_services: Vec<ServiceConfig> = group
        .items
        .iter()
        .filter_map(|it| cfg.services.iter().find(|s| s.id == it.service_id).cloned())
        .collect();
    if member_services.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "当前分组内尚未包含任何服务，请先向分组添加服务" })),
        )
            .into_response();
    }

    let preset_name = body
        .get("presetName")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| group.default_preset_name.clone());
    let name_override = body
        .get("name")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let provider_override = body
        .get("provider")
        .and_then(|v| serde_json::from_value::<AiCliProviderId>(v.clone()).ok());

    let analyzed_at = now_ms();
    let all_runtimes = discover_all_runtimes(&cfg).await;

    struct ResolvedItem {
        svc: ServiceConfig,
        role: String,
        already_running: bool,
        active_port: Option<u16>,
        base_url: Option<String>,
        env_entries: Vec<(String, String, bool)>,
    }

    let mut resolved_list = Vec::new();
    for svc in member_services {
        let rt = state.pm.get_runtime(&svc.id).await;
        let resolved =
            resolve_service_execution(&svc, &cfg, None, preset_name.as_deref(), &all_runtimes);
        let active_port = rt.detected_port.or(resolved.preview.port).or(svc.port);
        let base_url = active_port.map(|p| format!("http://127.0.0.1:{}", p));
        let entries = resolved
            .preview
            .env_entries
            .into_iter()
            .map(|e| (e.key, e.value, e.secret == Some(true)))
            .collect();
        resolved_list.push(ResolvedItem {
            role: infer_default_role(&svc),
            already_running: rt.status == ServiceRuntimeStatus::Running,
            active_port,
            base_url,
            env_entries: entries,
            svc,
        });
    }

    static LOCAL_PORT_RE: OnceLock<Regex> = OnceLock::new();
    let port_re = LOCAL_PORT_RE
        .get_or_init(|| Regex::new(r"(?i)https?://(?:127\.0\.0\.1|localhost):(\d+)").unwrap());

    let mut connectivity_checks: Vec<GroupScenarioConnectivityCheck> = Vec::new();
    let primary_backend = resolved_list.iter().find(|r| r.role == "backend");

    for item in &resolved_list {
        if item.already_running {
            connectivity_checks.push(GroupScenarioConnectivityCheck {
                id: format!("live-{}", item.svc.id),
                status: "ok".into(),
                title: format!(
                    "{} 已运行就绪 ({})",
                    item.svc.name,
                    item.base_url.as_deref().unwrap_or("无端口")
                ),
                detail: "执行测试时将直接复用当前运行实例，无需重复编译重启".into(),
                suggested_env_override: None,
                apply_override: None,
            });
        }
        if let Some(back) = primary_backend {
            if let Some(back_port) = back.active_port {
                if item.svc.id != back.svc.id {
                    for (ek, ev, _) in &item.env_entries {
                        if !API_URL_ENV_KEYS.contains(&ek.as_str()) {
                            continue;
                        }
                        if let Some(caps) = port_re.captures(ev) {
                            if let Some(cfg_port) =
                                caps.get(1).and_then(|m| m.as_str().parse::<u16>().ok())
                            {
                                if cfg_port != back_port {
                                    let fixed = ev.replacen(
                                        &format!(":{}", cfg_port),
                                        &format!(":{}", back_port),
                                        1,
                                    );
                                    connectivity_checks.push(GroupScenarioConnectivityCheck {
                                        id: format!("mismatch-{}-{}", item.svc.id, ek),
                                        status: "warn".into(),
                                        title: format!(
                                            "{} → {} 接口地址端口不一致",
                                            item.svc.name, back.svc.name
                                        ),
                                        detail: format!(
                                            "{}={} 指向 :{}，但组内后端 {} 端口为 :{}",
                                            ek, ev, cfg_port, back.svc.name, back_port
                                        ),
                                        suggested_env_override: Some(GroupScenarioEnvOverride {
                                            service_id: item.svc.id.clone(),
                                            key: ek.clone(),
                                            value: fixed,
                                        }),
                                        apply_override: Some(true),
                                    });
                                } else {
                                    connectivity_checks.push(GroupScenarioConnectivityCheck {
                                        id: format!("match-{}-{}", item.svc.id, ek),
                                        status: "ok".into(),
                                        title: format!(
                                            "{} → {} 接口连接配置一致",
                                            item.svc.name, back.svc.name
                                        ),
                                        detail: format!(
                                            "{}={} 与组内后端端口 :{} 匹配",
                                            ek, ev, back_port
                                        ),
                                        suggested_env_override: None,
                                        apply_override: None,
                                    });
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    let svc_desc_lines: Vec<String> = resolved_list
        .iter()
        .enumerate()
        .map(|(idx, item)| {
            let env_summary: String = item
                .env_entries
                .iter()
                .filter(|(k, _, sec)| {
                    !*sec && {
                        let kl = k.to_lowercase();
                        kl.contains("api")
                            || kl.contains("url")
                            || kl.contains("port")
                            || kl.contains("proxy")
                            || kl.contains("host")
                    }
                })
                .take(6)
                .map(|(k, v, _)| format!("{}={}", k, v))
                .collect::<Vec<_>>()
                .join(", ");
            let mut lines = vec![
                format!(
                    "{}. serviceId=\"{}\" | 名称=\"{}\" | 类型={:?} | 默认角色={}",
                    idx + 1,
                    item.svc.id,
                    item.svc.name,
                    item.svc.r#type,
                    item.role
                ),
                format!("   - 代码目录(cwd): {}", item.svc.cwd),
                format!("   - 启动命令: {}", item.svc.command),
                format!(
                    "   - 当前状态: {} | 预期端口: {}",
                    if item.already_running {
                        format!("运行中 ({})", item.base_url.as_deref().unwrap_or(""))
                    } else {
                        "未启动".into()
                    },
                    item.active_port
                        .map(|p| p.to_string())
                        .unwrap_or_else(|| "未知".into())
                ),
            ];
            if !env_summary.is_empty() {
                lines.push(format!("   - 关键环境变量: {}", env_summary));
            }
            lines.join("\n")
        })
        .collect();

    let prompt = format!(
        r##"你正在作为 ServiceDeck 的「分组级全链路测试前置分析专家」。用户希望在服务分组「{}」上执行一项跨服务业务场景测试。
请结合组内各服务的目录结构/配置与用户的测试需求，分析本次测试需要启动哪些服务、服务间连接注意事项，以及执行测试前需要用户确认或补充的信息（如账号密码、测试角色策略等）。

## 用户测试需求
{}

## 当前分组包含的服务列表 ({} 个)
{}

## 输出要求（严格只输出一个 JSON 代码块，不要修改任何代码文件）
```json
{{
  "suggestedName": "简短中文场景名称（12字以内）",
  "summary": "1~2句话说明本次全链路测试将如何跨组内各服务协同验证该需求",
  "suggestedStartServiceId": "测试首屏应先打开的前端/入口 serviceId",
  "suggestedStartUrl": "/",
  "services": [
    {{
      "serviceId": "必须对应上方列表中的 serviceId",
      "needed": true,
      "role": "backend | admin | h5 | frontend | worker",
      "startOrder": 1,
      "reason": "简明中文说明该服务在本次场景中的职责，或为什么无需启动"
    }}
  ],
  "inputs": [
    {{
      "key": "admin_account",
      "label": "需确认的参数标题（中文）",
      "description": "说明用途",
      "defaultValue": "从配置识别到的默认值或推荐策略",
      "required": false
    }}
  ]
}}
```"##,
        group.name,
        goal,
        resolved_list.len(),
        svc_desc_lines.join("\n")
    );

    let ai_cfg = with_fast_single_shot_ai_cfg(&get_effective_ai_cli_config(
        &cfg,
        provider_override.as_ref(),
    ));
    let work_cwd = resolved_list
        .first()
        .map(|r| r.svc.cwd.clone())
        .unwrap_or_else(|| ".".into());
    let preflight_timeout_ms = ai_cfg.timeout_sec.unwrap_or(180).max(120) * 1000;
    let ai_res = invoke_ai_cli(
        &ai_cfg,
        &prompt,
        &work_cwd,
        None,
        Some(preflight_timeout_ms),
        None,
        None,
    )
    .await;
    let parsed = if ai_res.ok {
        extract_first_json_object(&ai_res.output)
    } else {
        None
    };

    let ai_services = parsed
        .as_ref()
        .and_then(|p| p.get("services"))
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let ai_inputs = parsed
        .as_ref()
        .and_then(|p| p.get("inputs"))
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    let services_plan: Vec<GroupScenarioServicePlan> = resolved_list
        .iter()
        .enumerate()
        .map(|(idx, item)| {
            let matched = ai_services.iter().find(|r| {
                r.get("serviceId").and_then(|v| v.as_str()) == Some(item.svc.id.as_str())
            });
            let default_needed = item.role != "worker";
            let needed = matched
                .and_then(|m| m.get("needed"))
                .and_then(|v| v.as_bool())
                .unwrap_or(default_needed);
            let role = matched
                .and_then(|m| m.get("role"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| item.role.clone());
            let start_order = matched
                .and_then(|m| m.get("startOrder"))
                .and_then(|v| v.as_i64())
                .map(|n| n as i32)
                .unwrap_or_else(|| if role == "backend" { 1 } else { 2 + idx as i32 });
            let reason = matched
                .and_then(|m| m.get("reason"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| {
                    if needed {
                        "参与本次跨端业务链路验证".into()
                    } else {
                        "与当前测试需求无直接关联，本次可跳过启动".into()
                    }
                });
            GroupScenarioServicePlan {
                service_id: item.svc.id.clone(),
                service_name: item.svc.name.clone(),
                needed,
                reason,
                role: Some(role),
                already_running: Some(item.already_running),
                active_port: item.active_port,
                base_url: item.base_url.clone(),
                start_order: Some(start_order),
            }
        })
        .collect();

    let inputs: Vec<GroupScenarioInputField> = ai_inputs
        .iter()
        .take(6)
        .enumerate()
        .filter_map(|(idx, x)| {
            if !x.is_object() {
                return None;
            }
            let def_val = x
                .get("defaultValue")
                .and_then(|v| v.as_str())
                .map(str::to_string);
            Some(GroupScenarioInputField {
                key: x
                    .get("key")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("input_{}", idx + 1)),
                label: x
                    .get("label")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("补充信息 {}", idx + 1)),
                description: x
                    .get("description")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string),
                value: Some(def_val.clone().unwrap_or_default()),
                default_value: def_val,
                required: Some(x.get("required").and_then(|v| v.as_bool()).unwrap_or(false)),
            })
        })
        .collect();

    let smart_cands: Vec<(String, String, bool, String)> = services_plan
        .iter()
        .map(|s| {
            (
                s.service_id.clone(),
                s.service_name.clone(),
                s.needed,
                s.role.clone().unwrap_or_else(|| "frontend".into()),
            )
        })
        .collect();
    let default_front_id = pick_smart_default_start_service_id(&goal, &smart_cands);

    let suggested_start_service_id = parsed
        .as_ref()
        .and_then(|p| p.get("suggestedStartServiceId"))
        .and_then(|v| v.as_str())
        .filter(|sid| services_plan.iter().any(|s| s.service_id == *sid))
        .map(str::to_string)
        .or(default_front_id);

    let suggested_start_url = parsed
        .as_ref()
        .and_then(|p| p.get("suggestedStartUrl"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| Some("/".into()));

    let goal_short: String = goal.chars().take(22).collect();
    let suggested_name = name_override.unwrap_or_else(|| {
        parsed
            .as_ref()
            .and_then(|p| p.get("suggestedName"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.chars().take(36).collect())
            .unwrap_or(goal_short)
    });

    let summary = parsed
        .as_ref()
        .and_then(|p| p.get("summary"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            let needed_cnt = services_plan.iter().filter(|s| s.needed).count();
            let running_cnt = services_plan
                .iter()
                .filter(|s| s.needed && s.already_running == Some(true))
                .count();
            format!(
                "已分析分组内 {} 个服务：需启用 {} 个服务（其中 {} 个已在运行）。",
                services_plan.len(),
                needed_cnt,
                running_cnt
            )
        });

    let preflight = GroupScenarioPreflight {
        summary,
        services: services_plan,
        connectivity_checks,
        inputs,
        suggested_start_service_id,
        suggested_start_url,
        analyzed_at,
        cli_used: Some(ai_res.cli_used),
    };

    Json(json!({
        "suggestedName": suggested_name,
        "preflight": preflight,
    }))
    .into_response()
}

pub async fn list_group_scenario_runs(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
) -> Response {
    let exists = state.config.read().await.groups.iter().any(|g| g.id == id);
    if !exists {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "未找到编排组" }))).into_response();
    }
    let runs = state.group_scenario_runner.get_runs(&id).await;
    Json(json!({ "runs": runs })).into_response()
}

pub async fn run_group_scenario(
    State(state): State<Arc<AppState>>,
    AxumPath((id, scenario_id)): AxumPath<(String, String)>,
    body: Option<Json<Value>>,
) -> Response {
    let cfg = state.config.read().await.clone();
    let Some(group) = cfg.groups.iter().find(|g| g.id == id).cloned() else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "未找到编排组" }))).into_response();
    };
    let Some(scenario) = group
        .scenarios
        .as_ref()
        .and_then(|list| list.iter().find(|s| s.id == scenario_id))
        .cloned()
    else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "未找到该分组测试场景，请先保存场景配置" })),
        )
            .into_response();
    };

    let b = body.map(|x| x.0).unwrap_or_else(|| json!({}));
    let raw_mode = b
        .get("mode")
        .and_then(|v| v.as_str())
        .unwrap_or("playwright_ai");
    let run_mode = match raw_mode {
        "playwright_ai" | "playwright_replay" | "frozen_replay" | "ai" => raw_mode.to_string(),
        _ => "playwright_ai".to_string(),
    };
    let spec_override = b
        .get("playwrightSpecOverride")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    if run_mode == "playwright_replay" {
        let has_pw_spec = spec_override
            .as_deref()
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false)
            || scenario
                .playwright_spec
                .as_deref()
                .map(|s| !s.trim().is_empty())
                .unwrap_or(false);
        if !has_pw_spec {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "当前场景尚未保存 Playwright 确定性脚本，无法执行 0-Token 脚本回归" })),
            )
                .into_response();
        }
    }
    if run_mode == "frozen_replay"
        && !scenario
            .frozen_actions
            .as_ref()
            .map(|a| !a.is_empty())
            .unwrap_or(false)
    {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "当前场景尚未保存 CDP 固化浏览器动作，无法执行固化回放" })),
        )
            .into_response();
    }
    let opts = GroupRunOptions {
        mode: run_mode,
        preset_name: b
            .get("presetName")
            .and_then(|v| v.as_str())
            .map(str::to_string),
        headed: b.get("headed").and_then(|v| v.as_bool()),
        input_values: b
            .get("inputValues")
            .cloned()
            .and_then(|v| serde_json::from_value(v).ok())
            .unwrap_or_default(),
        required_service_ids: b
            .get("requiredServiceIds")
            .cloned()
            .and_then(|v| serde_json::from_value(v).ok())
            .unwrap_or_default(),
        env_overrides: b
            .get("envOverrides")
            .cloned()
            .and_then(|v| serde_json::from_value(v).ok())
            .unwrap_or_default(),
        stop_started_services_after_run: b
            .get("stopStartedServicesAfterRun")
            .and_then(|v| v.as_bool()),
        provider: b
            .get("provider")
            .cloned()
            .and_then(|v| serde_json::from_value(v).ok()),
        playwright_spec_override: spec_override,
    };

    let run = state
        .group_scenario_runner
        .start_run(group, cfg, scenario, opts)
        .await;
    Json(json!({ "run": run })).into_response()
}

pub async fn cancel_group_scenario_run(
    State(state): State<Arc<AppState>>,
    AxumPath((_id, run_id)): AxumPath<(String, String)>,
) -> Response {
    let ok = state.group_scenario_runner.cancel_run(&run_id).await;
    Json(json!({ "ok": ok })).into_response()
}
