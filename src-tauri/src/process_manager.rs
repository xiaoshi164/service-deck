use crate::env_resolver::resolve_service_execution;
use crate::models::{
    now_ms, AppConfig, LogEntry, ServiceConfig, ServiceGroup, ServiceRuntime,
    ServiceRuntimeStatus, WsServerMessage,
};
use crate::port_manager::{get_process_memory_map, hide_window, kill_process_tree};
use crate::runtime_manager::discover_all_runtimes;
use regex::Regex;
use std::collections::{HashMap, VecDeque};
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::{broadcast, mpsc, Mutex, Notify, RwLock};

const MAX_LOG_LINES: usize = 10_000;

fn ansi_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07").unwrap())
}

pub fn strip_ansi(text: &str) -> String {
    ansi_re().replace_all(text, "").into_owned()
}

fn decode_line_bytes(bytes: &[u8]) -> String {
    let trimmed = bytes.strip_suffix(b"\n").unwrap_or(bytes);
    let trimmed = trimmed.strip_suffix(b"\r").unwrap_or(trimmed);
    if let Ok(s) = std::str::from_utf8(trimmed) {
        return s.to_string();
    }
    let (cow, _, _) = encoding_rs::GB18030.decode(trimmed);
    cow.into_owned()
}

fn detect_log_level(plain: &str, stream: &str) -> &'static str {
    if stream == "system" {
        return "SYSTEM";
    }
    static ERR_RE: OnceLock<Regex> = OnceLock::new();
    static WARN_RE: OnceLock<Regex> = OnceLock::new();
    static DEBUG_RE: OnceLock<Regex> = OnceLock::new();
    static INFO_RE: OnceLock<Regex> = OnceLock::new();
    static BENIGN_RE: OnceLock<Regex> = OnceLock::new();
    static NON_ERR_LEVEL: OnceLock<Regex> = OnceLock::new();

    let err_re = ERR_RE.get_or_init(|| {
        Regex::new(r"\b(ERROR|FATAL|SEVERE|CRITICAL)\b|Exception:|Error:|Caused by:|\tat [a-zA-Z0-9_.$]+\(").unwrap()
    });
    let warn_re = WARN_RE.get_or_init(|| Regex::new(r"\b(WARN|WARNING)\b").unwrap());
    let debug_re = DEBUG_RE.get_or_init(|| Regex::new(r"\b(DEBUG|TRACE)\b").unwrap());
    let info_re = INFO_RE.get_or_init(|| Regex::new(r"\bINFO\b").unwrap());
    let benign_re = BENIGN_RE.get_or_init(|| {
        Regex::new(r"(?i)Downloading|Downloaded|Progress|ExperimentalWarning|DeprecationWarning").unwrap()
    });
    let non_err_level = NON_ERR_LEVEL.get_or_init(|| Regex::new(r"\b(INFO|WARN|WARNING|DEBUG|TRACE)\b").unwrap());

    if err_re.is_match(plain)
        || (stream == "stderr" && !non_err_level.is_match(plain) && !plain.trim().is_empty())
    {
        if stream == "stderr" && benign_re.is_match(plain) {
            return if plain.to_lowercase().contains("warning") {
                "WARN"
            } else {
                "INFO"
            };
        }
        return "ERROR";
    }
    if warn_re.is_match(plain) {
        return "WARN";
    }
    if debug_re.is_match(plain) {
        return "DEBUG";
    }
    if info_re.is_match(plain) {
        return "INFO";
    }
    "PLAIN"
}

fn extract_urls_and_port(plain: &str) -> (Vec<String>, Option<u16>) {
    static URL_RE: OnceLock<Regex> = OnceLock::new();
    static PORT_PATTERNS: OnceLock<Vec<Regex>> = OnceLock::new();

    let url_re = URL_RE.get_or_init(|| {
        Regex::new(r#"(?i)https?://(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|[\w.-]+)(?::\d{2,5})[^\s"'<>)]*"#).unwrap()
    });
    let urls: Vec<String> = url_re
        .find_iter(plain)
        .map(|m| m.as_str().trim_end_matches(['.', ',', ';']).to_string())
        .collect();

    let port_res = PORT_PATTERNS.get_or_init(|| {
        vec![
            Regex::new(r"(?i)Tomcat started on port\(s\):\s*(\d{2,5})").unwrap(),
            Regex::new(r"(?i)Netty started on port\s*(\d{2,5})").unwrap(),
            Regex::new(r"(?i)Undertow started on port\(s\)\s*(\d{2,5})").unwrap(),
            Regex::new(r"(?i)listening on (?:port\s*|.*:)(\d{2,5})").unwrap(),
            Regex::new(r"(?i)Local:\s*https?://[^:\s]+:(\d{2,5})").unwrap(),
        ]
    });
    let mut port = None;
    for re in port_res {
        if let Some(caps) = re.captures(plain) {
            if let Ok(p) = caps[1].parse::<u16>() {
                port = Some(p);
                break;
            }
        }
    }
    (urls, port)
}

struct ManagedProc {
    run_token: u64,
    pid: Option<u32>,
    stdin_tx: mpsc::UnboundedSender<String>,
    ready_notify: Arc<Notify>,
}

pub struct ProcessManager {
    procs: RwLock<HashMap<String, ManagedProc>>,
    runtimes: RwLock<HashMap<String, ServiceRuntime>>,
    logs: RwLock<HashMap<String, VecDeque<LogEntry>>>,
    pending_logs: Mutex<HashMap<String, Vec<LogEntry>>>,
    next_log_id: AtomicU64,
    next_run_token: AtomicU64,
    ws_tx: broadcast::Sender<String>,
}

impl ProcessManager {
    pub fn new(ws_tx: broadcast::Sender<String>) -> Arc<Self> {
        let pm = Arc::new(Self {
            procs: RwLock::new(HashMap::new()),
            runtimes: RwLock::new(HashMap::new()),
            logs: RwLock::new(HashMap::new()),
            pending_logs: Mutex::new(HashMap::new()),
            next_log_id: AtomicU64::new(1),
            next_run_token: AtomicU64::new(1),
            ws_tx,
        });

        // 30ms log batch flusher
        let pm_flush = Arc::clone(&pm);
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(std::time::Duration::from_millis(30));
            loop {
                interval.tick().await;
                let drained: Vec<(String, Vec<LogEntry>)> = {
                    let mut guard = pm_flush.pending_logs.lock().await;
                    if guard.is_empty() {
                        continue;
                    }
                    guard.drain().collect()
                };
                for (service_id, entries) in drained {
                    if !entries.is_empty() {
                        pm_flush.broadcast(&WsServerMessage::Logs { service_id, entries });
                    }
                }
            }
        });

        // Memory usage poller every 3.5s
        let pm_mem = Arc::clone(&pm);
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(std::time::Duration::from_millis(3500));
            loop {
                interval.tick().await;
                let running: Vec<(String, u32)> = {
                    let rts = pm_mem.runtimes.read().await;
                    rts.iter()
                        .filter_map(|(sid, rt)| {
                            if matches!(
                                rt.status,
                                ServiceRuntimeStatus::Running | ServiceRuntimeStatus::Starting
                            ) {
                                rt.pid.map(|p| (sid.clone(), p))
                            } else {
                                None
                            }
                        })
                        .collect()
                };
                if running.is_empty() {
                    continue;
                }
                let pids: Vec<u32> = running.iter().map(|(_, p)| *p).collect();
                let mem_map = get_process_memory_map(&pids).await;
                let mut rts = pm_mem.runtimes.write().await;
                for (sid, pid) in running {
                    if let Some(&mb) = mem_map.get(&pid) {
                        if let Some(rt) = rts.get_mut(&sid) {
                            if rt.memory_mb != Some(mb) {
                                rt.memory_mb = Some(mb);
                                pm_mem.broadcast(&WsServerMessage::Status {
                                    runtime: rt.clone(),
                                });
                            }
                        }
                    }
                }
            }
        });

        pm
    }

    pub fn broadcast(&self, msg: &WsServerMessage) {
        if let Ok(json) = serde_json::to_string(msg) {
            let _ = self.ws_tx.send(json);
        }
    }

    pub async fn get_all_runtimes(&self, services: &[ServiceConfig]) -> HashMap<String, ServiceRuntime> {
        let rts = self.runtimes.read().await;
        let mut out = HashMap::new();
        for s in services {
            let rt = rts
                .get(&s.id)
                .cloned()
                .unwrap_or_else(|| ServiceRuntime::stopped(s.id.clone()));
            out.insert(s.id.clone(), rt);
        }
        for (id, rt) in rts.iter() {
            out.entry(id.clone()).or_insert_with(|| rt.clone());
        }
        out
    }

    pub async fn get_logs(&self, service_id: &str, limit: Option<usize>) -> Vec<LogEntry> {
        let logs = self.logs.read().await;
        let Some(deque) = logs.get(service_id) else {
            return Vec::new();
        };
        if let Some(lim) = limit {
            if deque.len() > lim {
                return deque.iter().skip(deque.len() - lim).cloned().collect();
            }
        }
        deque.iter().cloned().collect()
    }

    pub async fn clear_logs(&self, service_id: &str) {
        {
            let mut logs = self.logs.write().await;
            logs.insert(service_id.to_string(), VecDeque::new());
        }
        {
            let mut pending = self.pending_logs.lock().await;
            pending.remove(service_id);
        }
        {
            let mut rts = self.runtimes.write().await;
            if let Some(rt) = rts.get_mut(service_id) {
                rt.error_count = 0;
                rt.warn_count = 0;
                rt.log_count = 0;
                self.broadcast(&WsServerMessage::Status {
                    runtime: rt.clone(),
                });
            }
        }
        self.broadcast(&WsServerMessage::LogsCleared {
            service_id: service_id.to_string(),
        });
    }

    async fn push_log(
        &self,
        service_id: &str,
        raw: String,
        stream: &str,
        ready_pattern: Option<&str>,
    ) {
        let plain = strip_ansi(&raw);
        let level = detect_log_level(&plain, stream);
        let entry = LogEntry {
            id: self.next_log_id.fetch_add(1, Ordering::Relaxed),
            service_id: service_id.to_string(),
            ts: now_ms(),
            stream: stream.to_string(),
            level: level.to_string(),
            raw,
            plain: plain.clone(),
        };

        {
            let mut logs = self.logs.write().await;
            let buf = logs.entry(service_id.to_string()).or_default();
            buf.push_back(entry.clone());
            while buf.len() > MAX_LOG_LINES {
                buf.pop_front();
            }
        }

        let mut became_ready = false;
        {
            let mut rts = self.runtimes.write().await;
            if let Some(rt) = rts.get_mut(service_id) {
                let mut dirty = false;
                rt.log_count += 1;
                if level == "ERROR" {
                    rt.error_count += 1;
                    dirty = true;
                } else if level == "WARN" {
                    rt.warn_count += 1;
                    dirty = true;
                }

                if stream != "system" {
                    let (urls, port) = extract_urls_and_port(&plain);
                    if let Some(p) = port {
                        if rt.detected_port != Some(p) {
                            rt.detected_port = Some(p);
                            dirty = true;
                        }
                    }
                    for u in urls {
                        if !rt.detected_urls.contains(&u) && rt.detected_urls.len() < 6 {
                            rt.detected_urls.push(u);
                            dirty = true;
                        }
                    }
                    if rt.status == ServiceRuntimeStatus::Starting {
                        let matched_ready = if let Some(pat) = ready_pattern {
                            Regex::new(&format!("(?i){}", pat))
                                .map(|re| re.is_match(&plain))
                                .unwrap_or(false)
                        } else {
                            static DEFAULT_READY: OnceLock<Regex> = OnceLock::new();
                            let re = DEFAULT_READY.get_or_init(|| {
                                Regex::new(r"(?i)Started .* in .* seconds|Tomcat started on port|ready in \d+|listening on|Local:\s*https?://").unwrap()
                            });
                            re.is_match(&plain)
                        };
                        if matched_ready || port.is_some() {
                            rt.status = ServiceRuntimeStatus::Running;
                            became_ready = true;
                            dirty = true;
                        }
                    }
                }

                if dirty {
                    self.broadcast(&WsServerMessage::Status {
                        runtime: rt.clone(),
                    });
                }
            }
        }

        if became_ready {
            let procs = self.procs.read().await;
            if let Some(p) = procs.get(service_id) {
                p.ready_notify.notify_waiters();
            }
        }

        let mut pending = self.pending_logs.lock().await;
        pending
            .entry(service_id.to_string())
            .or_default()
            .push(entry);
    }

    pub async fn start_service(
        self: &Arc<Self>,
        service: ServiceConfig,
        config: AppConfig,
        preset_id: Option<String>,
        preset_name: Option<String>,
        clear_previous_logs: bool,
    ) -> Result<ServiceRuntime, String> {
        if self.procs.read().await.contains_key(&service.id) {
            let _ = self.stop_service(&service.id).await;
        }
        if clear_previous_logs {
            self.clear_logs(&service.id).await;
        }
        if !Path::new(&service.cwd).exists() {
            return Err(format!("工作目录不存在: {}", service.cwd));
        }

        let all_runtimes = discover_all_runtimes(&config).await;
        let resolved = resolve_service_execution(
            &service,
            &config,
            preset_id.as_deref(),
            preset_name.as_deref(),
            &all_runtimes,
        );

        let existing_log_count = self
            .logs
            .read()
            .await
            .get(&service.id)
            .map(|d| d.len() as u64)
            .unwrap_or(0);

        let rt = ServiceRuntime {
            service_id: service.id.clone(),
            status: ServiceRuntimeStatus::Starting,
            pid: None,
            started_at: Some(now_ms()),
            stopped_at: None,
            exit_code: None,
            active_preset_id: resolved.preset.as_ref().map(|p| p.id.clone()),
            active_preset_name: resolved.preset.as_ref().map(|p| p.name.clone()),
            detected_port: resolved.preview.port,
            detected_urls: Vec::new(),
            error_count: 0,
            warn_count: 0,
            log_count: existing_log_count,
            memory_mb: None,
            resolved_command: Some(resolved.preview.command.clone()),
        };

        {
            let mut rts = self.runtimes.write().await;
            rts.insert(service.id.clone(), rt.clone());
        }
        self.broadcast(&WsServerMessage::Status {
            runtime: rt.clone(),
        });

        let env_summary = match &resolved.preview.preset_name {
            Some(pn) => match &resolved.preview.spring_profile {
                Some(sp) => format!("环境: [{}] (Spring Profile: {})", pn, sp),
                None => format!("环境: [{}]", pn),
            },
            None => "环境: 默认配置".into(),
        };
        self.push_log(
            &service.id,
            format!("\x1b[36m▶ 启动服务 [{}] · {}\x1b[0m", service.name, env_summary),
            "system",
            None,
        )
        .await;
        self.push_log(
            &service.id,
            format!("\x1b[2m  工作目录: {}\x1b[0m", service.cwd),
            "system",
            None,
        )
        .await;
        self.push_log(
            &service.id,
            format!("\x1b[2m  执行命令: {}\x1b[0m", resolved.preview.command),
            "system",
            None,
        )
        .await;

        if !resolved.preview.loaded_files.is_empty() {
            let desc = resolved
                .preview
                .loaded_files
                .iter()
                .map(|f| {
                    if f.exists {
                        format!("{}({}项)", f.path, f.count)
                    } else {
                        format!("{}(未找到)", f.path)
                    }
                })
                .collect::<Vec<_>>()
                .join(", ");
            self.push_log(
                &service.id,
                format!("\x1b[2m  加载文件: {}\x1b[0m", desc),
                "system",
                None,
            )
            .await;
        }

        if let Some(ref rr) = resolved.preview.resolved_runtimes {
            let mut parts = Vec::new();
            if let Some(ref j) = rr.java {
                parts.push(format!("{} ({})", j.name, j.home_dir));
            }
            if let Some(ref m) = rr.maven {
                parts.push(format!("{} ({})", m.name, m.home_dir));
            }
            if let Some(ref n) = rr.node {
                parts.push(format!("{} ({})", n.name, n.home_dir));
            }
            if !parts.is_empty() {
                self.push_log(
                    &service.id,
                    format!("\x1b[36m  运行环境: {}\x1b[0m", parts.join("  |  ")),
                    "system",
                    None,
                )
                .await;
            }
        }

        let mut cmd = Command::new("cmd.exe");
        #[cfg(windows)]
        {
            cmd.raw_arg("/C").raw_arg(&resolved.preview.command);
        }
        #[cfg(not(windows))]
        {
            cmd.args(["/C", &resolved.preview.command]);
        }
        cmd.current_dir(&service.cwd)
            .env_clear()
            .envs(&resolved.spawn_env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        hide_window(&mut cmd);

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                self.push_log(
                    &service.id,
                    format!("\x1b[31m✖ 进程启动失败: {}\x1b[0m", e),
                    "system",
                    None,
                )
                .await;
                let mut rts = self.runtimes.write().await;
                if let Some(cur) = rts.get_mut(&service.id) {
                    cur.status = ServiceRuntimeStatus::Error;
                    cur.stopped_at = Some(now_ms());
                    self.broadcast(&WsServerMessage::Status {
                        runtime: cur.clone(),
                    });
                }
                return Err(e.to_string());
            }
        };

        let pid = child.id();
        let run_token = self.next_run_token.fetch_add(1, Ordering::Relaxed);
        let ready_notify = Arc::new(Notify::new());
        let (stdin_tx, mut stdin_rx) = mpsc::unbounded_channel::<String>();

        {
            let mut rts = self.runtimes.write().await;
            if let Some(cur) = rts.get_mut(&service.id) {
                cur.pid = pid;
                self.broadcast(&WsServerMessage::Status {
                    runtime: cur.clone(),
                });
            }
        }

        {
            let mut procs = self.procs.write().await;
            procs.insert(
                service.id.clone(),
                ManagedProc {
                    run_token,
                    pid,
                    stdin_tx,
                    ready_notify: Arc::clone(&ready_notify),
                },
            );
        }

        // Stdin writer task
        if let Some(mut stdin) = child.stdin.take() {
            tokio::spawn(async move {
                while let Some(line) = stdin_rx.recv().await {
                    let payload = if line.ends_with('\n') {
                        line
                    } else {
                        format!("{}\n", line)
                    };
                    if stdin.write_all(payload.as_bytes()).await.is_err() {
                        break;
                    }
                    let _ = stdin.flush().await;
                }
            });
        }

        // Fallback mark running after 2.5s
        let pm_fb = Arc::clone(self);
        let sid_fb = service.id.clone();
        let notify_fb = Arc::clone(&ready_notify);
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(2500)).await;
            let same_run = pm_fb
                .procs
                .read()
                .await
                .get(&sid_fb)
                .map(|p| p.run_token == run_token)
                .unwrap_or(false);
            if same_run {
                let mut rts = pm_fb.runtimes.write().await;
                if let Some(cur) = rts.get_mut(&sid_fb) {
                    if cur.status == ServiceRuntimeStatus::Starting {
                        cur.status = ServiceRuntimeStatus::Running;
                        pm_fb.broadcast(&WsServerMessage::Status {
                            runtime: cur.clone(),
                        });
                        notify_fb.notify_waiters();
                    }
                }
            }
        });

        // Stdout reader
        if let Some(stdout) = child.stdout.take() {
            let pm_out = Arc::clone(self);
            let sid = service.id.clone();
            let rpat = service.ready_pattern.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(stdout);
                let mut buf = Vec::new();
                loop {
                    buf.clear();
                    match reader.read_until(b'\n', &mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {
                            let line = decode_line_bytes(&buf);
                            pm_out
                                .push_log(&sid, line, "stdout", rpat.as_deref())
                                .await;
                        }
                    }
                }
            });
        }

        // Stderr reader
        if let Some(stderr) = child.stderr.take() {
            let pm_err = Arc::clone(self);
            let sid = service.id.clone();
            let rpat = service.ready_pattern.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(stderr);
                let mut buf = Vec::new();
                loop {
                    buf.clear();
                    match reader.read_until(b'\n', &mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {
                            let line = decode_line_bytes(&buf);
                            pm_err
                                .push_log(&sid, line, "stderr", rpat.as_deref())
                                .await;
                        }
                    }
                }
            });
        }

        // Wait for process exit
        let pm_wait = Arc::clone(self);
        let sid_wait = service.id.clone();
        let notify_wait = Arc::clone(&ready_notify);
        tokio::spawn(async move {
            let exit_code = match child.wait().await {
                Ok(status) => status.code(),
                Err(_) => None,
            };

            let was_current = {
                let mut procs = pm_wait.procs.write().await;
                if procs.get(&sid_wait).map(|p| p.run_token == run_token).unwrap_or(false) {
                    procs.remove(&sid_wait);
                    true
                } else {
                    false
                }
            };
            notify_wait.notify_waiters();

            if was_current {
                let mut rts = pm_wait.runtimes.write().await;
                if let Some(cur) = rts.get_mut(&sid_wait) {
                    let was_stopping = cur.status == ServiceRuntimeStatus::Stopping;
                    cur.exit_code = exit_code;
                    cur.stopped_at = Some(now_ms());
                    cur.memory_mb = None;
                    cur.status = if was_stopping || exit_code == Some(0) || exit_code.is_none() {
                        ServiceRuntimeStatus::Stopped
                    } else {
                        ServiceRuntimeStatus::Error
                    };
                    pm_wait.broadcast(&WsServerMessage::Status {
                        runtime: cur.clone(),
                    });
                }
            }

            let exit_msg = match exit_code {
                Some(0) => "\x1b[32m■ 进程已正常退出 (exit code: 0)\x1b[0m".to_string(),
                Some(c) => format!("\x1b[33m■ 进程已终止 (exit code: {})\x1b[0m", c),
                None => "\x1b[33m■ 进程已终止\x1b[0m".to_string(),
            };
            pm_wait.push_log(&sid_wait, exit_msg, "system", None).await;
        });

        let latest = self
            .runtimes
            .read()
            .await
            .get(&service.id)
            .cloned()
            .unwrap_or(rt);
        Ok(latest)
    }

    pub async fn stop_service(&self, service_id: &str) -> ServiceRuntime {
        let pid_opt = self.procs.read().await.get(service_id).and_then(|p| p.pid);
        if pid_opt.is_none() && !self.procs.read().await.contains_key(service_id) {
            let mut rts = self.runtimes.write().await;
            let rt = rts
                .entry(service_id.to_string())
                .or_insert_with(|| ServiceRuntime::stopped(service_id.to_string()));
            rt.status = ServiceRuntimeStatus::Stopped;
            self.broadcast(&WsServerMessage::Status {
                runtime: rt.clone(),
            });
            return rt.clone();
        }

        {
            let mut rts = self.runtimes.write().await;
            if let Some(rt) = rts.get_mut(service_id) {
                rt.status = ServiceRuntimeStatus::Stopping;
                self.broadcast(&WsServerMessage::Status {
                    runtime: rt.clone(),
                });
            }
        }
        self.push_log(
            service_id,
            "\x1b[33m■ 正在停止服务及其子进程树...\x1b[0m".into(),
            "system",
            None,
        )
        .await;

        if let Some(pid) = pid_opt {
            let _ = kill_process_tree(pid).await;
        }

        // Wait briefly for waiter task to observe exit
        for _ in 0..18 {
            if !self.procs.read().await.contains_key(service_id) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }

        self.procs.write().await.remove(service_id);
        let mut rts = self.runtimes.write().await;
        let rt = rts
            .entry(service_id.to_string())
            .or_insert_with(|| ServiceRuntime::stopped(service_id.to_string()));
        rt.status = ServiceRuntimeStatus::Stopped;
        rt.stopped_at = Some(now_ms());
        rt.memory_mb = None;
        self.broadcast(&WsServerMessage::Status {
            runtime: rt.clone(),
        });
        rt.clone()
    }

    pub async fn send_input(&self, service_id: &str, input: String) -> bool {
        let tx = self
            .procs
            .read()
            .await
            .get(service_id)
            .map(|p| p.stdin_tx.clone());
        let Some(tx) = tx else {
            return false;
        };
        if tx.send(input.clone()).is_ok() {
            self.push_log(service_id, format!("\x1b[35m> {}\x1b[0m", input), "system", None)
                .await;
            true
        } else {
            false
        }
    }

    pub async fn wait_for_ready(&self, service_id: &str, timeout_ms: u64) {
        let notify = {
            let rts = self.runtimes.read().await;
            if let Some(rt) = rts.get(service_id) {
                if rt.status != ServiceRuntimeStatus::Starting {
                    return;
                }
            } else {
                return;
            }
            self.procs
                .read()
                .await
                .get(service_id)
                .map(|p| Arc::clone(&p.ready_notify))
        };
        if let Some(n) = notify {
            let _ = tokio::time::timeout(
                std::time::Duration::from_millis(timeout_ms),
                n.notified(),
            )
            .await;
        }
    }

    pub async fn start_group(
        self: &Arc<Self>,
        group: ServiceGroup,
        config: AppConfig,
        preset_name_override: Option<String>,
    ) {
        let target_preset = preset_name_override.or(group.default_preset_name.clone());
        let service_map: HashMap<String, ServiceConfig> = config
            .services
            .iter()
            .map(|s| (s.id.clone(), s.clone()))
            .collect();

        if group.launch_mode == "parallel" {
            let mut handles = Vec::new();
            for item in group.items {
                if let Some(svc) = service_map.get(&item.service_id).cloned() {
                    let pm = Arc::clone(self);
                    let cfg = config.clone();
                    let pname = if item.preset_id.is_some() {
                        None
                    } else {
                        target_preset.clone()
                    };
                    handles.push(tokio::spawn(async move {
                        let _ = pm
                            .start_service(svc, cfg, item.preset_id, pname, false)
                            .await;
                    }));
                }
            }
            for h in handles {
                let _ = h.await;
            }
            return;
        }

        for item in group.items {
            let Some(svc) = service_map.get(&item.service_id).cloned() else {
                continue;
            };
            let pname = if item.preset_id.is_some() {
                None
            } else {
                target_preset.clone()
            };
            let _ = self
                .start_service(svc.clone(), config.clone(), item.preset_id, pname, false)
                .await;
            if item.wait_for_ready == Some(true) {
                self.wait_for_ready(&svc.id, 30_000).await;
            }
            if let Some(ms) = item.delay_ms {
                if ms > 0 {
                    tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
                }
            }
        }
    }

    pub async fn stop_group(&self, group: &ServiceGroup) {
        for item in group.items.iter().rev() {
            let _ = self.stop_service(&item.service_id).await;
        }
    }

    pub async fn stop_all(&self) {
        let ids: Vec<String> = self.procs.read().await.keys().cloned().collect();
        for id in ids {
            let _ = self.stop_service(&id).await;
        }
    }
}
