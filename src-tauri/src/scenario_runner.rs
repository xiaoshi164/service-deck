use crate::ai_cli::{get_effective_ai_cli_config, invoke_ai_cli, StreamTextDecoder};
use crate::browser_runner::run_browser_scenario_step;
use crate::env_resolver::resolve_service_execution;
use crate::models::{
    now_ms, AppConfig, ScenarioCommandSuggestion, ScenarioRunRecord, ScenarioStep,
    ScenarioStepKind, ScenarioStepResult, ServiceConfig, ServiceRuntimeStatus, ServiceScenario,
    ServiceType, WsServerMessage,
};
use crate::port_manager::{hide_window, terminate_process_tree_verified};
use crate::process_manager::{strip_ansi, ProcessManager};
use crate::runtime_manager::discover_all_runtimes;
use regex::Regex;
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::sync::{broadcast, Mutex, RwLock};

const MAX_RUNS_PER_SERVICE: usize = 20;
const MAX_STEP_OUTPUT_BYTES: usize = 32_000;

fn trim_output_tail(text: &str) -> String {
    if text.len() <= MAX_STEP_OUTPUT_BYTES {
        return text.to_string();
    }
    let mut start = text.len().saturating_sub(MAX_STEP_OUTPUT_BYTES);
    while start < text.len() && !text.is_char_boundary(start) {
        start += 1;
    }
    format!("...(已截断更早输出)\n{}", &text[start..])
}

pub fn suggest_scenario_commands(service: &ServiceConfig) -> Vec<ScenarioCommandSuggestion> {
    let mut suggestions = Vec::new();
    let dir = Path::new(&service.cwd);
    let exists = |rel: &str| !service.cwd.is_empty() && dir.join(rel).exists();

    if service.r#type == ServiceType::Spring
        || exists("pom.xml")
        || exists("build.gradle")
        || exists("build.gradle.kts")
    {
        if exists("pom.xml") {
            let mvn = if exists("mvnw.cmd") {
                ".\\mvnw.cmd"
            } else {
                "mvn"
            };
            suggestions.push(ScenarioCommandSuggestion {
                label: "Maven 全部测试".into(),
                command: format!("{} test", mvn),
                description: "使用当前服务绑定的 JDK 与环境变量运行 Maven 单元测试/集成测试".into(),
            });
            suggestions.push(ScenarioCommandSuggestion {
                label: "Maven 指定测试类".into(),
                command: format!("{} test -Dtest=YourTestClass", mvn),
                description: "仅运行指定测试类或测试方法（可替换为 -Dtest=ClassName#method）".into(),
            });
        }
        if exists("build.gradle") || exists("build.gradle.kts") {
            let gradle = if exists("gradlew.bat") {
                ".\\gradlew.bat"
            } else {
                "gradle"
            };
            suggestions.push(ScenarioCommandSuggestion {
                label: "Gradle 全部测试".into(),
                command: format!("{} test --rerun-tasks", gradle),
                description: "强制重跑 Gradle test 任务并继承当前服务 JDK/环境配置".into(),
            });
            suggestions.push(ScenarioCommandSuggestion {
                label: "Gradle 指定测试".into(),
                command: format!("{} test --tests \"*Test*\" --rerun-tasks", gradle),
                description: "按类名或通配符运行指定场景测试".into(),
            });
        }
    }

    if exists("package.json") {
        if let Ok(raw) = fs::read_to_string(dir.join("package.json")) {
            if let Ok(pkg) = serde_json::from_str::<serde_json::Value>(&raw) {
                let pm = if exists("pnpm-lock.yaml") {
                    "pnpm"
                } else if exists("yarn.lock") {
                    "yarn"
                } else {
                    "npm"
                };
                let run_prefix = if pm == "npm" { "npm run" } else { pm };

                if let Some(scripts) = pkg.get("scripts").and_then(|v| v.as_object()) {
                    let mut count = 0usize;
                    for (name, val) in scripts {
                        let lower = name.to_ascii_lowercase();
                        let is_test = lower.contains("test")
                            || lower.starts_with("e2e")
                            || lower.starts_with("spec")
                            || lower.starts_with("check")
                            || lower.starts_with("smoke")
                            || lower.starts_with("verify");
                        if !is_test {
                            continue;
                        }
                        let desc = val
                            .as_str()
                            .map(str::to_string)
                            .unwrap_or_else(|| format!("运行 package.json 中的 {} 脚本", name));
                        suggestions.push(ScenarioCommandSuggestion {
                            label: format!("{}: {}", pm, name),
                            command: format!("{} {}", run_prefix, name),
                            description: desc,
                        });
                        count += 1;
                        if count >= 6 {
                            break;
                        }
                    }
                }

                let has_pw = pkg
                    .get("dependencies")
                    .and_then(|d| d.get("@playwright/test").or_else(|| d.get("playwright")))
                    .is_some()
                    || pkg
                        .get("devDependencies")
                        .and_then(|d| d.get("@playwright/test").or_else(|| d.get("playwright")))
                        .is_some();
                if has_pw {
                    suggestions.push(ScenarioCommandSuggestion {
                        label: "Playwright 端到端测试".into(),
                        command: "npx playwright test".into(),
                        description: "运行项目中的 Playwright 场景测试套件".into(),
                    });
                }
            }
        }
    }

    if exists("pytest.ini") || exists("pyproject.toml") || exists("tests") {
        suggestions.push(ScenarioCommandSuggestion {
            label: "Pytest 测试套件".into(),
            command: "pytest -v".into(),
            description: "运行 Python pytest 场景/接口测试".into(),
        });
    }

    if let Some(port) = service.port {
        suggestions.push(ScenarioCommandSuggestion {
            label: "PowerShell 接口冒烟检查".into(),
            command: format!(
                "powershell -NoProfile -Command \"(Invoke-WebRequest -UseBasicParsing http://127.0.0.1:{}/actuator/health).StatusCode\"",
                port
            ),
            description: format!("向当前服务端口 :{} 发起快速 HTTP 冒烟请求（可改路径）", port),
        });
    }

    suggestions
}

struct ActiveRunControl {
    cancelled: AtomicBool,
    active_child_pid: AtomicU32,
}

impl ActiveRunControl {
    fn new() -> Self {
        Self {
            cancelled: AtomicBool::new(false),
            active_child_pid: AtomicU32::new(0),
        }
    }

    fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }
}

pub struct ScenarioRunner {
    runs_by_service: RwLock<HashMap<String, VecDeque<ScenarioRunRecord>>>,
    active_controls: Mutex<HashMap<String, Arc<ActiveRunControl>>>,
    next_seq: AtomicU64,
    pm: Arc<ProcessManager>,
    ws_tx: broadcast::Sender<String>,
}

impl ScenarioRunner {
    pub fn new(pm: Arc<ProcessManager>, ws_tx: broadcast::Sender<String>) -> Arc<Self> {
        Arc::new(Self {
            runs_by_service: RwLock::new(HashMap::new()),
            active_controls: Mutex::new(HashMap::new()),
            next_seq: AtomicU64::new(1),
            pm,
            ws_tx,
        })
    }

    pub async fn get_runs(&self, service_id: &str) -> Vec<ScenarioRunRecord> {
        let guard = self.runs_by_service.read().await;
        guard
            .get(service_id)
            .map(|d| d.iter().cloned().collect())
            .unwrap_or_default()
    }

    pub async fn cancel_run(&self, run_id: &str) -> bool {
        let ctrl = {
            let guard = self.active_controls.lock().await;
            guard.get(run_id).cloned()
        };
        let Some(ctrl) = ctrl else {
            return false;
        };
        ctrl.cancelled.store(true, Ordering::SeqCst);
        let pid = ctrl.active_child_pid.load(Ordering::SeqCst);
        if pid > 0 {
            tokio::spawn(async move {
                let _ = terminate_process_tree_verified(&[pid], 3000).await;
            });
        }
        true
    }

    async fn store_and_broadcast(&self, run: &ScenarioRunRecord) {
        {
            let mut guard = self.runs_by_service.write().await;
            let list = guard.entry(run.service_id.clone()).or_default();
            if let Some(existing) = list.iter_mut().find(|r| r.run_id == run.run_id) {
                *existing = run.clone();
            } else {
                list.push_front(run.clone());
                while list.len() > MAX_RUNS_PER_SERVICE {
                    list.pop_back();
                }
            }
        }
        if let Ok(json) = serde_json::to_string(&WsServerMessage::ScenarioRun { run: run.clone() }) {
            let _ = self.ws_tx.send(json);
        }
    }

    pub async fn start_run(
        self: &Arc<Self>,
        service: ServiceConfig,
        config: AppConfig,
        scenario: ServiceScenario,
        preset_id_override: Option<String>,
    ) -> ScenarioRunRecord {
        let now = now_ms();
        let seq = self.next_seq.fetch_add(1, Ordering::Relaxed);
        let run_id = format!("srun-{}-{}", now, seq);
        let effective_preset_id = preset_id_override
            .filter(|s| !s.trim().is_empty())
            .or_else(|| scenario.preset_id.clone().filter(|s| !s.trim().is_empty()))
            .or_else(|| service.active_preset_id.clone());

        let preset_name = effective_preset_id
            .as_deref()
            .and_then(|pid| service.presets.iter().find(|p| p.id == pid))
            .map(|p| p.name.clone());

        let steps: Vec<ScenarioStepResult> = scenario
            .steps
            .iter()
            .map(|s| ScenarioStepResult {
                step_id: s.id.clone(),
                name: s.name.clone(),
                kind: s.kind.clone(),
                status: if s.enabled == Some(false) {
                    "skipped".into()
                } else {
                    "pending".into()
                },
                started_at: None,
                finished_at: None,
                duration_ms: None,
                exit_code: None,
                command: if s.kind == ScenarioStepKind::Command {
                    s.command.clone()
                } else {
                    None
                },
                output: None,
                matched_log_line: None,
                matched_log_entry_id: None,
                screenshots: None,
                browser_console_errors: None,
                browser_network_errors: None,
                error: None,
            })
            .collect();

        let initial_run = ScenarioRunRecord {
            run_id: run_id.clone(),
            service_id: service.id.clone(),
            scenario_id: scenario.id.clone(),
            scenario_name: scenario.name.clone(),
            preset_name,
            status: "running".into(),
            auto_started: None,
            started_at: now,
            finished_at: None,
            duration_ms: None,
            steps,
            service_error_lines: Vec::new(),
            error: None,
        };

        let ctrl = Arc::new(ActiveRunControl::new());
        {
            let mut active = self.active_controls.lock().await;
            active.insert(run_id.clone(), Arc::clone(&ctrl));
        }

        self.store_and_broadcast(&initial_run).await;

        let runner = Arc::clone(self);
        let run_for_task = initial_run.clone();
        let run_id_cleanup = run_id;
        tokio::spawn(async move {
            runner
                .execute_run(
                    run_for_task,
                    ctrl,
                    service,
                    config,
                    scenario,
                    effective_preset_id,
                )
                .await;
            runner.active_controls.lock().await.remove(&run_id_cleanup);
        });

        initial_run
    }

    async fn latest_log_id(&self, service_id: &str) -> u64 {
        let logs = self.pm.get_logs(service_id, Some(1)).await;
        logs.last().map(|e| e.id).unwrap_or(0)
    }

    async fn collect_service_error_lines(&self, service_id: &str, after_log_id: u64) -> Vec<String> {
        let logs = self.pm.get_logs(service_id, None).await;
        let mut errs: Vec<String> = logs
            .into_iter()
            .filter(|e| e.id > after_log_id && e.level == "ERROR")
            .map(|e| e.plain.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        if errs.len() > 30 {
            errs = errs.split_off(errs.len() - 30);
        }
        errs
    }

    fn mark_remaining(run: &mut ScenarioRunRecord, status: &str) {
        for st in &mut run.steps {
            if st.status == "pending" {
                st.status = status.to_string();
            }
        }
    }

    async fn finish_run(
        &self,
        run: &mut ScenarioRunRecord,
        status: &str,
        run_start_log_id: u64,
        error: Option<String>,
    ) {
        let finished = now_ms();
        run.status = status.to_string();
        run.finished_at = Some(finished);
        run.duration_ms = Some(finished.saturating_sub(run.started_at));
        run.error = error;
        run.service_error_lines = self
            .collect_service_error_lines(&run.service_id, run_start_log_id)
            .await;
        self.store_and_broadcast(run).await;
    }

    async fn execute_run(
        &self,
        mut run: ScenarioRunRecord,
        ctrl: Arc<ActiveRunControl>,
        service: ServiceConfig,
        config: AppConfig,
        scenario: ServiceScenario,
        effective_preset_id: Option<String>,
    ) {
        let run_start_log_id = self.latest_log_id(&service.id).await;
        let auto_start = scenario.auto_start_service.unwrap_or(true);
        let ready_timeout_ms = scenario.ready_timeout_ms.unwrap_or(45_000);
        let stop_after_run = scenario.stop_after_run.unwrap_or(false);

        if auto_start {
            let cur_rt = self.pm.get_runtime(&service.id).await;
            if cur_rt.status != ServiceRuntimeStatus::Running {
                if cur_rt.status != ServiceRuntimeStatus::Starting {
                    run.auto_started = Some(true);
                    self.store_and_broadcast(&run).await;
                    if let Err(e) = self
                        .pm
                        .start_service(
                            service.clone(),
                            config.clone(),
                            effective_preset_id.clone(),
                            None,
                            false,
                        )
                        .await
                    {
                        Self::mark_remaining(&mut run, "skipped");
                        self.finish_run(&mut run, "failed", run_start_log_id, Some(format!("自动启动服务失败: {}", e)))
                            .await;
                        return;
                    }
                }
                self.pm.wait_for_ready(&service.id, ready_timeout_ms).await;
                if ctrl.is_cancelled() {
                    Self::mark_remaining(&mut run, "cancelled");
                    if stop_after_run {
                        let _ = self.pm.stop_service(&service.id).await;
                    }
                    self.finish_run(&mut run, "cancelled", run_start_log_id, Some("已手动终止测试".into()))
                        .await;
                    return;
                }
                let after_rt = self.pm.get_runtime(&service.id).await;
                if after_rt.status != ServiceRuntimeStatus::Running {
                    Self::mark_remaining(&mut run, "skipped");
                    let err_msg = after_rt.last_error.unwrap_or_else(|| {
                        format!(
                            "自动启动服务失败（当前状态: {:?}{}）",
                            after_rt.status,
                            after_rt
                                .exit_code
                                .map(|c| format!(", exitCode={}", c))
                                .unwrap_or_default()
                        )
                    });
                    if stop_after_run {
                        let _ = self.pm.stop_service(&service.id).await;
                    }
                    self.finish_run(&mut run, "failed", run_start_log_id, Some(err_msg))
                        .await;
                    return;
                }
            }
        }

        let all_runtimes = discover_all_runtimes(&config).await;
        let resolved = resolve_service_execution(
            &service,
            &config,
            effective_preset_id.as_deref(),
            None,
            &all_runtimes,
        );
        let live_rt = self.pm.get_runtime(&service.id).await;
        let active_port = live_rt
            .actual_port
            .or(live_rt.detected_port)
            .or(resolved.preview.port)
            .or(service.port);
        let browser_entry_url = live_rt
            .entry_url
            .clone()
            .or_else(|| resolved.preview.entry_url.clone())
            .or_else(|| {
                active_port.map(|p| {
                    crate::frontend_analyzer::build_entry_url(
                        p,
                        resolved
                            .preview
                            .base_path
                            .as_deref()
                            .or(service.base_path.as_deref()),
                        "127.0.0.1",
                    )
                })
            });
        let mut step_env = resolved.spawn_env;
        step_env.insert("SERVICEDECK_SERVICE_NAME".into(), service.name.clone());
        step_env.insert(
            "SERVICEDECK_PRESET_NAME".into(),
            resolved.preview.preset_name.unwrap_or_default(),
        );
        if let Some(p) = active_port {
            step_env.insert("SERVICEDECK_SERVICE_PORT".into(), p.to_string());
            let clean_url = browser_entry_url
                .as_deref()
                .map(|u| u.trim_end_matches('/').to_string())
                .unwrap_or_else(|| format!("http://127.0.0.1:{}", p));
            step_env.insert("SERVICEDECK_SERVICE_URL".into(), clean_url);
            if let Some(ref eu) = browser_entry_url {
                step_env.insert("SERVICEDECK_SERVICE_ENTRY_URL".into(), eu.clone());
            }
        }

        for idx in 0..scenario.steps.len() {
            let step = scenario.steps[idx].clone();
            if step.enabled == Some(false) {
                continue;
            }
            if ctrl.is_cancelled() {
                Self::mark_remaining(&mut run, "cancelled");
                if stop_after_run {
                    let _ = self.pm.stop_service(&service.id).await;
                }
                self.finish_run(&mut run, "cancelled", run_start_log_id, Some("已手动终止测试".into()))
                    .await;
                return;
            }

            let step_started = now_ms();
            run.steps[idx].status = "running".into();
            run.steps[idx].started_at = Some(step_started);
            self.store_and_broadcast(&run).await;

            let ok = match step.kind {
                ScenarioStepKind::Command => {
                    self.run_command_step(&mut run, idx, &step, &ctrl, &service.cwd, &step_env)
                        .await
                }
                ScenarioStepKind::AiCli => {
                    self.run_ai_cli_step(&mut run, idx, &step, &ctrl, &service.cwd, &step_env, &config)
                        .await
                }
                ScenarioStepKind::Browser => {
                    self.run_browser_step(
                        &mut run,
                        idx,
                        &step,
                        &ctrl,
                        browser_entry_url
                            .as_deref()
                            .or_else(|| step_env.get("SERVICEDECK_SERVICE_URL").map(String::as_str)),
                    )
                    .await
                }
                ScenarioStepKind::LogAssert => {
                    self.run_log_assert_step(&mut run.steps[idx], &step, &ctrl, &service.id, run_start_log_id)
                        .await
                }
                ScenarioStepKind::Delay => {
                    self.run_delay_step(&mut run.steps[idx], &step, &ctrl).await
                }
            };

            let step_finished = now_ms();
            run.steps[idx].finished_at = Some(step_finished);
            run.steps[idx].duration_ms = Some(step_finished.saturating_sub(step_started));
            self.store_and_broadcast(&run).await;

            if ctrl.is_cancelled() {
                run.steps[idx].status = "cancelled".into();
                if run.steps[idx].error.is_none() {
                    run.steps[idx].error = Some("已手动终止".into());
                }
                Self::mark_remaining(&mut run, "cancelled");
                if stop_after_run {
                    let _ = self.pm.stop_service(&service.id).await;
                }
                self.finish_run(&mut run, "cancelled", run_start_log_id, Some("已手动终止测试".into()))
                    .await;
                return;
            }

            if !ok {
                let err = run.steps[idx]
                    .error
                    .clone()
                    .unwrap_or_else(|| format!("步骤「{}」执行失败", step.name));
                Self::mark_remaining(&mut run, "skipped");
                if stop_after_run {
                    let _ = self.pm.stop_service(&service.id).await;
                }
                self.finish_run(&mut run, "failed", run_start_log_id, Some(err))
                    .await;
                return;
            }
        }

        if stop_after_run {
            let _ = self.pm.stop_service(&service.id).await;
        }
        self.finish_run(&mut run, "passed", run_start_log_id, None).await;
    }

    async fn run_delay_step(
        &self,
        step_res: &mut ScenarioStepResult,
        step: &ScenarioStep,
        ctrl: &ActiveRunControl,
    ) -> bool {
        let total_ms = step.delay_ms.unwrap_or(1000);
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(total_ms);
        while tokio::time::Instant::now() < deadline {
            if ctrl.is_cancelled() {
                step_res.status = "cancelled".into();
                return false;
            }
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            tokio::time::sleep(remaining.min(std::time::Duration::from_millis(150))).await;
        }
        step_res.status = "passed".into();
        true
    }

    async fn run_log_assert_step(
        &self,
        step_res: &mut ScenarioStepResult,
        step: &ScenarioStep,
        ctrl: &ActiveRunControl,
        service_id: &str,
        run_start_log_id: u64,
    ) -> bool {
        let raw_pattern = step.pattern.as_deref().unwrap_or("").trim().to_string();
        if raw_pattern.is_empty() {
            step_res.status = "failed".into();
            step_res.error = Some("日志断言关键字不能为空".into());
            return false;
        }

        let compiled_re = if step.use_regex == Some(true) {
            match Regex::new(&format!("(?i){}", raw_pattern)) {
                Ok(re) => Some(re),
                Err(e) => {
                    step_res.status = "failed".into();
                    step_res.error = Some(format!("正则表达式无效: {}", e));
                    return false;
                }
            }
        } else {
            None
        };

        let timeout_ms = step.timeout_ms.unwrap_or(30_000).max(500);
        let baseline_id = if step.since_step_start == Some(false) {
            0
        } else {
            run_start_log_id
        };
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(timeout_ms);
        let lower_pat = raw_pattern.to_lowercase();

        loop {
            if ctrl.is_cancelled() {
                step_res.status = "cancelled".into();
                return false;
            }

            let logs = self.pm.get_logs(service_id, None).await;
            for entry in logs.iter().rev() {
                if entry.id <= baseline_id {
                    break;
                }
                if entry.stream == "system" {
                    continue;
                }
                let matched = match &compiled_re {
                    Some(re) => re.is_match(&entry.plain),
                    None => entry.plain.to_lowercase().contains(&lower_pat),
                };
                if matched {
                    step_res.status = "passed".into();
                    step_res.matched_log_line = Some(entry.plain.clone());
                    step_res.matched_log_entry_id = Some(entry.id);
                    return true;
                }
            }

            let rt = self.pm.get_runtime(service_id).await;
            if matches!(
                rt.status,
                ServiceRuntimeStatus::Error | ServiceRuntimeStatus::Stopped
            ) {
                step_res.status = "failed".into();
                step_res.error = Some(format!(
                    "服务已退出 ({:?})，未在日志中匹配到「{}」",
                    rt.status, raw_pattern
                ));
                return false;
            }

            if tokio::time::Instant::now() >= deadline {
                step_res.status = "failed".into();
                step_res.error = Some(format!(
                    "等待超时 ({}s)，未在服务日志中匹配到「{}」",
                    (timeout_ms + 500) / 1000,
                    raw_pattern
                ));
                return false;
            }

            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        }
    }

    async fn run_command_step(
        &self,
        run: &mut ScenarioRunRecord,
        idx: usize,
        step: &ScenarioStep,
        ctrl: &ActiveRunControl,
        default_cwd: &str,
        env: &HashMap<String, String>,
    ) -> bool {
        let cmd_text = step.command.as_deref().unwrap_or("").trim().to_string();
        if cmd_text.is_empty() {
            run.steps[idx].status = "failed".into();
            run.steps[idx].error = Some("测试命令不能为空".into());
            return false;
        }

        let work_dir = step
            .cwd
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(default_cwd);
        if !Path::new(work_dir).exists() {
            run.steps[idx].status = "failed".into();
            run.steps[idx].error = Some(format!("工作目录不存在: {}", work_dir));
            return false;
        }

        let timeout_ms = step.timeout_ms.unwrap_or(120_000).max(1000);
        run.steps[idx].command = Some(cmd_text.clone());
        run.steps[idx].output = Some(String::new());

        let mut cmd = Command::new("cmd.exe");
        #[cfg(windows)]
        {
            cmd.raw_arg("/D")
                .raw_arg("/S")
                .raw_arg("/C")
                .raw_arg(format!("\"{}\"", cmd_text));
        }
        #[cfg(not(windows))]
        {
            cmd.args(["/C", &cmd_text]);
        }
        cmd.current_dir(work_dir)
            .env_clear()
            .envs(env)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        hide_window(&mut cmd);

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                run.steps[idx].status = "failed".into();
                run.steps[idx].error = Some(format!("启动测试命令失败: {}", e));
                return false;
            }
        };

        let pid = child.id().unwrap_or(0);
        ctrl.active_child_pid.store(pid, Ordering::SeqCst);

        let shared_output = Arc::new(Mutex::new(String::new()));
        let mut readers = Vec::new();

        if let Some(mut stdout) = child.stdout.take() {
            let out_buf = Arc::clone(&shared_output);
            readers.push(tokio::spawn(async move {
                let mut chunk = [0u8; 4096];
                let mut decoder = StreamTextDecoder::new();
                loop {
                    match stdout.read(&mut chunk).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            let decoded = decoder.push(&chunk[..n]);
                            if !decoded.is_empty() {
                                let s = strip_ansi(&decoded)
                                    .replace("\r\n", "\n")
                                    .replace('\r', "\n");
                                let mut g = out_buf.lock().await;
                                g.push_str(&s);
                                if g.len() > MAX_STEP_OUTPUT_BYTES * 2 {
                                    *g = trim_output_tail(&g);
                                }
                            }
                        }
                    }
                }
                let tail = decoder.finish();
                if !tail.is_empty() {
                    let s = strip_ansi(&tail)
                        .replace("\r\n", "\n")
                        .replace('\r', "\n");
                    let mut g = out_buf.lock().await;
                    g.push_str(&s);
                    if g.len() > MAX_STEP_OUTPUT_BYTES * 2 {
                        *g = trim_output_tail(&g);
                    }
                }
            }));
        }

        if let Some(mut stderr) = child.stderr.take() {
            let out_buf = Arc::clone(&shared_output);
            readers.push(tokio::spawn(async move {
                let mut chunk = [0u8; 4096];
                let mut decoder = StreamTextDecoder::new();
                loop {
                    match stderr.read(&mut chunk).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            let decoded = decoder.push(&chunk[..n]);
                            if !decoded.is_empty() {
                                let s = strip_ansi(&decoded)
                                    .replace("\r\n", "\n")
                                    .replace('\r', "\n");
                                let mut g = out_buf.lock().await;
                                g.push_str(&s);
                                if g.len() > MAX_STEP_OUTPUT_BYTES * 2 {
                                    *g = trim_output_tail(&g);
                                }
                            }
                        }
                    }
                }
                let tail = decoder.finish();
                if !tail.is_empty() {
                    let s = strip_ansi(&tail)
                        .replace("\r\n", "\n")
                        .replace('\r', "\n");
                    let mut g = out_buf.lock().await;
                    g.push_str(&s);
                    if g.len() > MAX_STEP_OUTPUT_BYTES * 2 {
                        *g = trim_output_tail(&g);
                    }
                }
            }));
        }

        let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(timeout_ms);
        let mut timed_out = false;
        let mut exit_code: Option<i32> = None;
        let mut last_sent_len: usize = 0;

        loop {
            match child.try_wait() {
                Ok(Some(status)) => {
                    exit_code = status.code();
                    break;
                }
                Ok(None) => {}
                Err(_) => break,
            }

            if ctrl.is_cancelled() {
                if pid > 0 {
                    let _ = terminate_process_tree_verified(&[pid], 3000).await;
                } else {
                    let _ = child.kill().await;
                }
                break;
            }

            if tokio::time::Instant::now() >= deadline {
                timed_out = true;
                if pid > 0 {
                    let _ = terminate_process_tree_verified(&[pid], 3000).await;
                } else {
                    let _ = child.kill().await;
                }
                break;
            }

            {
                let g = shared_output.lock().await;
                if g.len() != last_sent_len {
                    last_sent_len = g.len();
                    run.steps[idx].output = Some(trim_output_tail(&g));
                    drop(g);
                    self.store_and_broadcast(run).await;
                }
            }

            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        }

        ctrl.active_child_pid.store(0, Ordering::SeqCst);
        for h in readers {
            let _ = tokio::time::timeout(std::time::Duration::from_millis(800), h).await;
        }

        let final_out = shared_output.lock().await.clone();
        run.steps[idx].output = Some(trim_output_tail(&final_out));
        run.steps[idx].exit_code = exit_code;

        if ctrl.is_cancelled() {
            run.steps[idx].status = "cancelled".into();
            run.steps[idx].error = Some("已手动终止测试命令".into());
            return false;
        }
        if timed_out {
            run.steps[idx].status = "failed".into();
            run.steps[idx].error = Some(format!("测试命令执行超时 ({}s)", (timeout_ms + 500) / 1000));
            return false;
        }
        if exit_code != Some(0) {
            run.steps[idx].status = "failed".into();
            run.steps[idx].error = Some(format!(
                "测试命令返回非零退出码 ({})",
                exit_code
                    .map(|c| c.to_string())
                    .unwrap_or_else(|| "null".into())
            ));
            return false;
        }

        if let Some(expected) = step
            .expect_output_contains
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if !final_out.to_lowercase().contains(&expected.to_lowercase()) {
                run.steps[idx].status = "failed".into();
                run.steps[idx].error = Some(format!(
                    "命令退出码为 0，但输出未包含期望关键字「{}」",
                    expected
                ));
                return false;
            }
        }

        run.steps[idx].status = "passed".into();
        true
    }

    async fn run_ai_cli_step(
        &self,
        run: &mut ScenarioRunRecord,
        idx: usize,
        step: &ScenarioStep,
        ctrl: &ActiveRunControl,
        default_cwd: &str,
        env: &HashMap<String, String>,
        config: &AppConfig,
    ) -> bool {
        let prompt = step.ai_prompt.as_deref().unwrap_or("").trim();
        if prompt.is_empty() {
            run.steps[idx].status = "failed".into();
            run.steps[idx].error = Some("AI CLI 提示词不能为空".into());
            return false;
        }
        let ai_cfg = get_effective_ai_cli_config(config, step.ai_provider.as_ref());
        let work_dir = step
            .cwd
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(default_cwd);

        let res = invoke_ai_cli(
            &ai_cfg,
            prompt,
            work_dir,
            Some(env),
            step.timeout_ms,
            Some(&ctrl.cancelled),
            Some(&ctrl.active_child_pid),
        )
        .await;

        run.steps[idx].command = Some(res.command);
        run.steps[idx].output = Some(trim_output_tail(&res.output));
        run.steps[idx].exit_code = res.exit_code;

        if res.cancelled == Some(true) {
            run.steps[idx].status = "cancelled".into();
            run.steps[idx].error = res.error;
            return false;
        }
        if !res.ok {
            run.steps[idx].status = "failed".into();
            run.steps[idx].error = res.error.or_else(|| Some("AI CLI 步骤执行失败".into()));
            return false;
        }

        if let Some(expected) = step
            .expect_output_contains
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if !res.output.to_lowercase().contains(&expected.to_lowercase()) {
                run.steps[idx].status = "failed".into();
                run.steps[idx].error = Some(format!(
                    "AI CLI 执行成功，但输出未包含期望关键字「{}」",
                    expected
                ));
                return false;
            }
        }

        run.steps[idx].status = "passed".into();
        true
    }

    async fn run_browser_step(
        &self,
        run: &mut ScenarioRunRecord,
        idx: usize,
        step: &ScenarioStep,
        ctrl: &ActiveRunControl,
        base_url: Option<&str>,
    ) -> bool {
        let res = run_browser_scenario_step(
            &run.run_id,
            step,
            base_url,
            &ctrl.cancelled,
            &ctrl.active_child_pid,
        )
        .await;

        run.steps[idx].output = Some(trim_output_tail(&res.output));
        run.steps[idx].screenshots = if res.screenshots.is_empty() {
            None
        } else {
            Some(res.screenshots)
        };
        run.steps[idx].browser_console_errors = if res.browser_console_errors.is_empty() {
            None
        } else {
            Some(res.browser_console_errors)
        };
        run.steps[idx].browser_network_errors = if res.browser_network_errors.is_empty() {
            None
        } else {
            Some(res.browser_network_errors)
        };

        if res.cancelled || ctrl.is_cancelled() {
            run.steps[idx].status = "cancelled".into();
            run.steps[idx].error = res.error.or_else(|| Some("已手动终止浏览器测试".into()));
            return false;
        }
        if !res.ok {
            run.steps[idx].status = "failed".into();
            run.steps[idx].error = res.error.or_else(|| Some("浏览器页面测试失败".into()));
            return false;
        }
        run.steps[idx].status = "passed".into();
        true
    }
}
