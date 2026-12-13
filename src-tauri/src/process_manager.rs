use crate::env_resolver::resolve_service_execution;
use crate::log_ring_buffer::LogRingBuffer;
use crate::models::{
    now_ms, AppConfig, LogEntry, ServiceConfig, ServiceGroup, ServiceReadinessInfo,
    ServiceReadinessMethod, ServiceReadinessStatus, ServiceRuntime, ServiceRuntimeStatus,
    WsServerMessage,
};
use crate::port_manager::{
    get_alive_pids, get_process_memory_map, hide_window, list_descendant_pids,
    terminate_process_tree_verified, TerminateTreeResult,
};
use crate::runtime_manager::discover_all_runtimes;
use crate::wsl::WslService;
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock, Weak};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::process::Command;
use tokio::sync::{broadcast, mpsc, watch, Mutex, Notify, RwLock};

async fn probe_tcp_port(port: u16) -> bool {
    let timeout = std::time::Duration::from_millis(250);
    if matches!(
        tokio::time::timeout(timeout, TcpStream::connect(("127.0.0.1", port))).await,
        Ok(Ok(_))
    ) {
        return true;
    }
    matches!(
        tokio::time::timeout(timeout, TcpStream::connect(("::1", port))).await,
        Ok(Ok(_))
    )
}

/// Remove self-dependencies, unknown IDs, and any cycle edges so DAG orchestration can never deadlock.
fn sanitize_group_dependencies(
    items: &[crate::models::ServiceGroupItem],
) -> HashMap<String, Vec<String>> {
    let member_ids: HashSet<&str> = items.iter().map(|it| it.service_id.as_str()).collect();
    let mut deps_map: HashMap<String, Vec<String>> = HashMap::new();
    for it in items {
        let mut clean = Vec::new();
        for dep in &it.depends_on {
            if dep != &it.service_id
                && member_ids.contains(dep.as_str())
                && !clean.contains(dep)
            {
                clean.push(dep.clone());
            }
        }
        deps_map.insert(it.service_id.clone(), clean);
    }

    // Break cycles greedily using DFS color marking
    let mut state: HashMap<String, u8> = HashMap::new(); // 0=unvisited, 1=visiting, 2=done
    fn dfs(
        node: &str,
        deps_map: &mut HashMap<String, Vec<String>>,
        state: &mut HashMap<String, u8>,
    ) {
        state.insert(node.to_string(), 1);
        let neighbors = deps_map.get(node).cloned().unwrap_or_default();
        let mut kept = Vec::with_capacity(neighbors.len());
        for nb in neighbors {
            match state.get(&nb).copied().unwrap_or(0) {
                1 => {
                    // Back-edge (cycle): drop to guarantee acyclic execution
                }
                0 => {
                    kept.push(nb.clone());
                    dfs(&nb, deps_map, state);
                }
                _ => {
                    kept.push(nb);
                }
            }
        }
        deps_map.insert(node.to_string(), kept);
        state.insert(node.to_string(), 2);
    }

    let keys: Vec<String> = items.iter().map(|it| it.service_id.clone()).collect();
    for k in keys {
        if state.get(&k).copied().unwrap_or(0) == 0 {
            dfs(&k, &mut deps_map, &mut state);
        }
    }
    deps_map
}

fn collect_upstream_dependency_ids(
    deps_map: &HashMap<String, Vec<String>>,
    items: &[crate::models::ServiceGroupItem],
    target_service_id: &str,
) -> HashSet<String> {
    let mut result = HashSet::new();
    if !items.iter().any(|it| it.service_id == target_service_id) {
        return result;
    }
    fn visit(
        id: &str,
        deps_map: &HashMap<String, Vec<String>>,
        result: &mut HashSet<String>,
    ) {
        if !result.insert(id.to_string()) {
            return;
        }
        if let Some(deps) = deps_map.get(id) {
            for dep in deps {
                visit(dep, deps_map, result);
            }
        }
    }
    visit(target_service_id, deps_map, &mut result);
    result
}

#[derive(Default, Clone)]
pub struct StartGroupOptions {
    pub preset_name_override: Option<String>,
    pub wait_for_all_ready: bool,
    pub wait_timeout_ms: Option<u64>,
    pub target_service_id: Option<String>,
}

pub fn validate_ready_pattern(pattern: Option<&str>) -> Result<Option<String>, String> {
    let Some(trimmed) = pattern.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    Regex::new(&format!("(?i){}", trimmed))
        .map_err(|e| format!("就绪日志正则 (readyPattern) 无效: {}", e))?;
    Ok(Some(trimmed.to_string()))
}

fn ansi_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07").unwrap())
}

fn default_ready_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)Started .* in .* seconds|Tomcat started on port|ready in \d+|listening on|started on https?://|running (?:on|at) https?://|SERVICE_READY|Local:\s*https?://").unwrap()
    })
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
            Regex::new(
                r"(?i)(?:listening|started|running|serving|ready)\s+(?:on|at)\s+(?:port\s*|https?://[^:\s]+:|.*:)(\d{2,5})",
            )
            .unwrap(),
            Regex::new(r"(?i)Local:\s*https?://[^:\s]+:(\d{2,5})").unwrap(),
        ]
    });
    let mut port = None;
    for re in port_res {
        if let Some(caps) = re.captures(plain) {
            if let Ok(p) = caps[1].parse::<u16>() {
                if p > 0 {
                    port = Some(p);
                    break;
                }
            }
        }
    }
    if port.is_none() && !urls.is_empty() {
        static IGNORE_LINE_RE: OnceLock<Regex> = OnceLock::new();
        static LOOPBACK_PORT_RE: OnceLock<Regex> = OnceLock::new();
        let ignore_re = IGNORE_LINE_RE.get_or_init(|| {
            Regex::new(r"(?i)(?:ECONNREFUSED|ECONNRESET|connect\s+to|upstream|proxy|_URL=|target=)")
                .unwrap()
        });
        let lb_re = LOOPBACK_PORT_RE.get_or_init(|| {
            Regex::new(r"(?i)^https?://(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\]):(\d{2,5})")
                .unwrap()
        });
        if !ignore_re.is_match(plain) {
            for u in &urls {
                if let Some(caps) = lb_re.captures(u) {
                    if let Ok(p) = caps[1].parse::<u16>() {
                        if p > 0 {
                            port = Some(p);
                            break;
                        }
                    }
                }
            }
        }
    }
    (urls, port)
}

struct ManagedProc {
    run_token: u64,
    tracked_pids: HashSet<u32>,
    stopping: bool,
    stdin_tx: mpsc::UnboundedSender<String>,
    ready_notify: Arc<Notify>,
    probe_wake: Arc<Notify>,
    wsl: Option<WslService>,
    target_port: Option<u16>,
    explicit_ready_pattern: Option<String>,
    explicit_ready_re: Option<Regex>,
    was_port_open_before_spawn: bool,
    pattern_matched: bool,
    port_listening: bool,
    default_ready_matched: bool,
    ready_method: ServiceReadinessMethod,
}

pub struct ProcessManager {
    procs: RwLock<HashMap<String, ManagedProc>>,
    lifecycle: Mutex<HashMap<String, Weak<Mutex<()>>>>,
    runtimes: RwLock<HashMap<String, ServiceRuntime>>,
    logs: RwLock<HashMap<String, LogRingBuffer>>,
    pending_logs: Mutex<HashMap<String, Vec<LogEntry>>>,
    dirty_status_ids: Mutex<HashSet<String>>,
    next_log_id: AtomicU64,
    next_run_token: AtomicU64,
    exit_cleanup_done: AtomicBool,
    ws_tx: broadcast::Sender<String>,
}

impl ProcessManager {
    pub fn new(ws_tx: broadcast::Sender<String>) -> Arc<Self> {
        let pm = Arc::new(Self {
            procs: RwLock::new(HashMap::new()),
            lifecycle: Mutex::new(HashMap::new()),
            runtimes: RwLock::new(HashMap::new()),
            logs: RwLock::new(HashMap::new()),
            pending_logs: Mutex::new(HashMap::new()),
            dirty_status_ids: Mutex::new(HashSet::new()),
            next_log_id: AtomicU64::new(1),
            next_run_token: AtomicU64::new(1),
            exit_cleanup_done: AtomicBool::new(false),
            ws_tx,
        });

        let pm_flush = Arc::clone(&pm);
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(std::time::Duration::from_millis(30));
            loop {
                interval.tick().await;
                let drained: Vec<(String, Vec<LogEntry>)> = {
                    let mut guard = pm_flush.pending_logs.lock().await;
                    if guard.is_empty() {
                        Vec::new()
                    } else {
                        guard.drain().collect()
                    }
                };
                for (service_id, entries) in drained {
                    if !entries.is_empty() {
                        pm_flush.broadcast(&WsServerMessage::Logs { service_id, entries });
                    }
                }
                let dirty_ids: Vec<String> = {
                    let mut guard = pm_flush.dirty_status_ids.lock().await;
                    if guard.is_empty() {
                        Vec::new()
                    } else {
                        guard.drain().collect()
                    }
                };
                if !dirty_ids.is_empty() {
                    let snapshots: Vec<ServiceRuntime> = {
                        let rts = pm_flush.runtimes.read().await;
                        dirty_ids
                            .iter()
                            .filter_map(|sid| rts.get(sid).cloned())
                            .collect()
                    };
                    for rt in snapshots {
                        pm_flush.broadcast(&WsServerMessage::Status { runtime: rt });
                    }
                }
            }
        });

        let pm_mem = Arc::clone(&pm);
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(std::time::Duration::from_millis(3500));
            loop {
                interval.tick().await;
                let running: Vec<(String, u32)> = {
                    let procs = pm_mem.procs.read().await;
                    let rts = pm_mem.runtimes.read().await;
                    rts.iter()
                        .filter_map(|(sid, rt)| {
                            if procs.get(sid).is_some_and(|p| p.wsl.is_none()) && matches!(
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
                let procs = pm_mem.procs.read().await;
                let mut rts = pm_mem.runtimes.write().await;
                for (sid, pid) in running {
                    if !procs.get(&sid).is_some_and(|p| p.wsl.is_none() && p.tracked_pids.contains(&pid)) {
                        continue;
                    }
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

    pub async fn get_runtime(&self, service_id: &str) -> ServiceRuntime {
        let rts = self.runtimes.read().await;
        rts.get(service_id)
            .cloned()
            .unwrap_or_else(|| ServiceRuntime::stopped(service_id.to_string()))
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

    pub async fn get_tracked_pids_by_service(&self) -> HashMap<String, Vec<u32>> {
        let procs = self.procs.read().await;
        procs
            .iter()
            .map(|(sid, p)| (sid.clone(), p.tracked_pids.iter().copied().collect()))
            .collect()
    }

    pub async fn get_logs(&self, service_id: &str, limit: Option<usize>) -> Vec<LogEntry> {
        let logs = self.logs.read().await;
        let Some(buf) = logs.get(service_id) else {
            return Vec::new();
        };
        buf.to_vec(limit)
    }

    pub async fn get_group_logs(&self, group: &ServiceGroup) -> Vec<LogEntry> {
        let mut entries = Vec::new();
        {
            let logs = self.logs.read().await;
            for item in &group.items {
                if let Some(buffer) = logs.get(&item.service_id) {
                    entries.extend(buffer.iter().cloned());
                }
            }
        }
        entries.sort_by_key(|e| e.id);
        entries
    }

    pub async fn get_logs_since(
        &self,
        service_id: &str,
        limit: Option<usize>,
        after_id: Option<u64>,
    ) -> (Vec<LogEntry>, bool) {
        let logs = self.logs.read().await;
        let Some(buf) = logs.get(service_id) else {
            return (Vec::new(), after_id.filter(|n| *n > 0).is_some());
        };
        buf.get_since(limit, after_id)
    }

    pub async fn clear_logs(&self, service_id: &str) {
        {
            let mut logs = self.logs.write().await;
            logs.entry(service_id.to_string()).or_default().clear();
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

    pub async fn append_external_log(&self, service_id: &str, raw: String, stream: &str) {
        self.push_log(service_id, raw, stream, None, None).await;
    }

    pub async fn set_preparing(
        &self,
        service_id: &str,
        preparing: bool,
        last_error: Option<Option<String>>,
    ) -> ServiceRuntime {
        let snapshot = {
            let mut rts = self.runtimes.write().await;
            let rt = rts
                .entry(service_id.to_string())
                .or_insert_with(|| ServiceRuntime::stopped(service_id.to_string()));
            rt.preparing = if preparing { Some(true) } else { None };
            if let Some(err_opt) = last_error {
                rt.last_error = err_opt;
            }
            rt.clone()
        };
        {
            let mut dirty = self.dirty_status_ids.lock().await;
            dirty.remove(service_id);
        }
        self.broadcast(&WsServerMessage::Status {
            runtime: snapshot.clone(),
        });
        snapshot
    }

    async fn mark_service_ready(
        &self,
        service_id: &str,
        run_token: u64,
        method: ServiceReadinessMethod,
        port_for_url: Option<u16>,
    ) -> Option<u64> {
        let (ready_notify, probe_wake) = {
            let procs = self.procs.read().await;
            match procs.get(service_id) {
                Some(p) if p.run_token == run_token && !p.stopping => {
                    (Arc::clone(&p.ready_notify), Arc::clone(&p.probe_wake))
                }
                _ => return None,
            }
        };
        let dur_ms = {
            let mut rts = self.runtimes.write().await;
            let Some(cur) = rts.get_mut(service_id) else {
                return None;
            };
            if cur.status != ServiceRuntimeStatus::Starting {
                return None;
            }
            let ready_now = now_ms();
            let dur = cur
                .started_at
                .map(|sa| ready_now.saturating_sub(sa))
                .unwrap_or(0);
            cur.status = ServiceRuntimeStatus::Running;
            cur.ready_at = Some(ready_now);
            cur.startup_duration_ms = Some(dur);
            cur.readiness = Some(ServiceReadinessInfo {
                status: ServiceReadinessStatus::Ready,
                method,
                duration_ms: Some(dur),
                reason: None,
            });
            if let Some(port) = port_for_url {
                if cur.detected_port.is_none() {
                    cur.detected_port = Some(port);
                }
                let url = format!("http://127.0.0.1:{}", port);
                if !cur.detected_urls.contains(&url) {
                    cur.detected_urls.push(url);
                }
            }
            self.broadcast(&WsServerMessage::Status {
                runtime: cur.clone(),
            });
            dur
        };
        {
            let mut dirty = self.dirty_status_ids.lock().await;
            dirty.remove(service_id);
        }
        ready_notify.notify_waiters();
        probe_wake.notify_waiters();
        Some(dur_ms)
    }

    async fn push_log(
        &self,
        service_id: &str,
        raw: String,
        stream: &str,
        _ready_pattern: Option<&str>,
        expected_run_token: Option<u64>,
    ) {
        if let Some(tok) = expected_run_token {
            let current_ok = self
                .procs
                .read()
                .await
                .get(service_id)
                .map(|p| p.run_token == tok)
                .unwrap_or(false);
            if !current_ok {
                return;
            }
        }

        let wsl_port = if stream == "system" { None } else {
            self.procs.read().await.get(service_id).and_then(|p| p.wsl.as_ref()).and_then(|wsl| wsl.port)
        };
        let plain = strip_ansi(&raw);
        let level = detect_log_level(&plain, stream);
        let entry = {
            // Publish IDs in insertion order so incremental readers cannot skip a pending entry.
            let mut logs = self.logs.write().await;
            let entry = LogEntry {
                id: self.next_log_id.fetch_add(1, Ordering::Relaxed),
                service_id: service_id.to_string(),
                ts: now_ms(),
                stream: stream.to_string(),
                level: level.to_string(),
                raw,
                plain: plain.clone(),
            };
            let buf = logs.entry(service_id.to_string()).or_default();
            buf.push(entry.clone());
            entry
        };

        let mut counter_dirty = false;
        let mut was_starting = false;
        let mut extracted_port: Option<u16> = None;
        {
            let mut rts = self.runtimes.write().await;
            if let Some(rt) = rts.get_mut(service_id) {
                let mut immediate_dirty = false;
                rt.log_count += 1;
                if level == "ERROR" {
                    rt.error_count += 1;
                    counter_dirty = true;
                } else if level == "WARN" {
                    rt.warn_count += 1;
                    counter_dirty = true;
                }

                if stream != "system" {
                    let (urls, port) = extract_urls_and_port(&plain);
                    extracted_port = port;
                    if let Some(p) = port.filter(|_| wsl_port.is_none()) {
                        if rt.detected_port != Some(p) {
                            rt.detected_port = Some(p);
                            immediate_dirty = true;
                        }
                    }
                    for u in urls {
                        if !rt.detected_urls.contains(&u) && rt.detected_urls.len() < 6 {
                            rt.detected_urls.push(u);
                            immediate_dirty = true;
                        }
                    }
                    was_starting = rt.status == ServiceRuntimeStatus::Starting;
                }

                if immediate_dirty {
                    counter_dirty = false;
                    self.broadcast(&WsServerMessage::Status {
                        runtime: rt.clone(),
                    });
                }
            }
        }

        if counter_dirty {
            let mut dirty = self.dirty_status_ids.lock().await;
            dirty.insert(service_id.to_string());
        }

        if stream != "system" && was_starting {
            enum ReadyLogAction {
                None,
                Wake(Arc<Notify>),
                ReadyNow(ServiceReadinessMethod, Option<u16>, u64),
            }
            let action = {
                let mut procs = self.procs.write().await;
                if let Some(p) = procs.get_mut(service_id) {
                    let token_ok = expected_run_token.map_or(true, |tok| p.run_token == tok);
                    if token_ok && !p.stopping {
                        if let Some(ref re) = p.explicit_ready_re {
                            if !p.pattern_matched && re.is_match(&plain) {
                                p.pattern_matched = true;
                                if wsl_port.is_some() {
                                    ReadyLogAction::None
                                } else if p.target_port.is_some() {
                                    // Always re-verify live TCP connectivity before marking ready
                                    ReadyLogAction::Wake(Arc::clone(&p.probe_wake))
                                } else {
                                    ReadyLogAction::ReadyNow(
                                        ServiceReadinessMethod::Regex,
                                        None,
                                        p.run_token,
                                    )
                                }
                            } else {
                                ReadyLogAction::None
                            }
                        } else if wsl_port.is_none() && p.target_port.is_some() {
                            let tp = p.target_port.unwrap();
                            if !p.default_ready_matched
                                && (default_ready_re().is_match(&plain)
                                    || extracted_port == Some(tp))
                            {
                                p.default_ready_matched = true;
                                ReadyLogAction::Wake(Arc::clone(&p.probe_wake))
                            } else {
                                ReadyLogAction::None
                            }
                        } else if wsl_port.is_none()
                            && (default_ready_re().is_match(&plain) || extracted_port.is_some())
                        {
                            p.default_ready_matched = true;
                            ReadyLogAction::ReadyNow(
                                ServiceReadinessMethod::Regex,
                                None,
                                p.run_token,
                            )
                        } else {
                            ReadyLogAction::None
                        }
                    } else {
                        ReadyLogAction::None
                    }
                } else {
                    ReadyLogAction::None
                }
            };
            match action {
                ReadyLogAction::Wake(wake) => wake.notify_one(),
                ReadyLogAction::ReadyNow(method, port_opt, tok) => {
                    let _ = self
                        .mark_service_ready(service_id, tok, method, port_opt)
                        .await;
                }
                ReadyLogAction::None => {}
            }
        }

        let mut pending = self.pending_logs.lock().await;
        pending
            .entry(service_id.to_string())
            .or_default()
            .push(entry);
    }

    async fn lock_service(&self, service_id: &str) -> tokio::sync::OwnedMutexGuard<()> {
        let lock = {
            let mut lifecycle = self.lifecycle.lock().await;
            lifecycle.retain(|_, lock| lock.strong_count() > 0);
            if let Some(lock) = lifecycle.get(service_id).and_then(Weak::upgrade) {
                lock
            } else {
                let lock = Arc::new(Mutex::new(()));
                lifecycle.insert(service_id.to_owned(), Arc::downgrade(&lock));
                lock
            }
        };
        lock.lock_owned().await
    }

    pub async fn start_service(
        self: &Arc<Self>,
        service: ServiceConfig,
        config: AppConfig,
        preset_id: Option<String>,
        preset_name: Option<String>,
        clear_previous_logs: bool,
    ) -> Result<ServiceRuntime, String> {
        let _guard = self.lock_service(&service.id).await;
        if self.procs.read().await.contains_key(&service.id) {
            // Confirm old instance stopped before launching a new one
            self.stop_current_service(&service.id).await?;
        }
        if clear_previous_logs {
            self.clear_logs(&service.id).await;
        }
        if service.wsl_distro.is_none() && !Path::new(&service.cwd).exists() {
            return Err(format!("工作目录不存在: {}", service.cwd));
        }

        let all_runtimes = if service.wsl_distro.is_some() { Vec::new() } else { discover_all_runtimes(&config).await };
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

        let prev_startup_duration_ms = {
            let rts = self.runtimes.read().await;
            rts.get(&service.id)
                .and_then(|old| old.startup_duration_ms.or(old.prev_startup_duration_ms))
        };

        let explicit_ready_pattern = validate_ready_pattern(service.ready_pattern.as_deref())?;
        let explicit_ready_re = match explicit_ready_pattern.as_deref() {
            Some(pat) => Some(
                Regex::new(&format!("(?i){}", pat))
                    .map_err(|e| format!("就绪日志正则 (readyPattern) 无效: {}", e))?,
            ),
            None => None,
        };
        let has_explicit_ready_re = explicit_ready_re.is_some();
        let target_port = resolved.preview.port;
        let ready_method = if target_port.is_some() {
            ServiceReadinessMethod::Tcp
        } else if has_explicit_ready_re {
            ServiceReadinessMethod::Regex
        } else {
            ServiceReadinessMethod::Process
        };

        let rt = ServiceRuntime {
            wsl_distro: service.wsl_distro.clone(),
            service_id: service.id.clone(),
            status: ServiceRuntimeStatus::Starting,
            readiness: Some(ServiceReadinessInfo {
                status: ServiceReadinessStatus::Pending,
                method: ready_method.clone(),
                duration_ms: None,
                reason: None,
            }),
            pid: None,
            started_at: Some(now_ms()),
            ready_at: None,
            startup_duration_ms: None,
            prev_startup_duration_ms,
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
            last_error: None,
            preparing: None,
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
            None,
        )
        .await;
        self.push_log(
            &service.id,
            format!("\x1b[2m  工作目录: {}{}\x1b[0m", service.wsl_distro.as_ref().map(|distro| format!("WSL ({distro}) · ")).unwrap_or_default(), service.cwd),
            "system",
            None,
            None,
        )
        .await;
        self.push_log(
            &service.id,
            format!("\x1b[2m  执行命令: {}\x1b[0m", resolved.preview.command),
            "system",
            None,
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
            if let Some(ref g) = rr.gradle {
                parts.push(format!("{} ({})", g.name, g.home_dir));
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
                    None,
                )
                .await;
            }
        }

        let was_port_open_before_spawn = if service.wsl_distro.is_none() {
            if let Some(port) = target_port {
                probe_tcp_port(port).await
            } else {
                false
            }
        } else {
            false
        };

        let mut wsl = None;
        let mut startup_input = None;
        let spawn_result = async {
            let mut cmd = if let Some(distro) = &service.wsl_distro {
                let target = WslService::new(distro, &service.cwd, resolved.preview.port)?;
                let input = target.launch_input(&resolved.preview.command, &resolved.spawn_env)?;
                wsl = Some(target.clone());
                target.prepare().await?;
                startup_input = Some(input);
                target.command()
            } else {
                let mut cmd = Command::new("cmd.exe");
                #[cfg(windows)]
                cmd.raw_arg("/D").raw_arg("/S").raw_arg("/C")
                    .raw_arg(format!("\"{}\"", resolved.preview.command));
                #[cfg(not(windows))]
                cmd.args(["/C", &resolved.preview.command]);
                cmd.current_dir(&service.cwd).env_clear().envs(&resolved.spawn_env);
                cmd
            };
            cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
            hide_window(&mut cmd);
            cmd.spawn().map_err(|e| e.to_string())
        }.await;

        let mut child = match spawn_result {
            Ok(c) => c,
            Err(e) => {
                if let Some(wsl) = &wsl {
                    wsl.discard().await;
                }
                self.push_log(
                    &service.id,
                    format!("\x1b[31m✖ 进程启动失败: {}\x1b[0m", e),
                    "system",
                    None,
                    None,
                )
                .await;
                let mut rts = self.runtimes.write().await;
                if let Some(cur) = rts.get_mut(&service.id) {
                    let stopped_at = now_ms();
                    cur.readiness = Some(ServiceReadinessInfo {
                        status: ServiceReadinessStatus::Failed,
                        method: ready_method.clone(),
                        duration_ms: Some(
                            cur.started_at
                                .map(|sa| stopped_at.saturating_sub(sa))
                                .unwrap_or(0),
                        ),
                        reason: Some(e.to_string()),
                    });
                    cur.status = ServiceRuntimeStatus::Error;
                    cur.last_error = Some(e.to_string());
                    cur.stopped_at = Some(stopped_at);
                    self.broadcast(&WsServerMessage::Status {
                        runtime: cur.clone(),
                    });
                }
                return Err(e.to_string());
            }
        };

        let pid = if wsl.is_some() { None } else { child.id() };
        let run_token = self.next_run_token.fetch_add(1, Ordering::Relaxed);
        let ready_notify = Arc::new(Notify::new());
        let probe_wake = Arc::new(Notify::new());
        let (stdin_tx, mut stdin_rx) = mpsc::unbounded_channel::<String>();
        let mut tracked_pids = HashSet::new();
        if let Some(p) = pid {
            tracked_pids.insert(p);
        }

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
                    tracked_pids,
                    stopping: false,
                    stdin_tx,
                    ready_notify: Arc::clone(&ready_notify),
                    probe_wake: Arc::clone(&probe_wake),
                    wsl: wsl.clone(),
                    target_port,
                    explicit_ready_pattern,
                    explicit_ready_re,
                    was_port_open_before_spawn,
                    pattern_matched: false,
                    port_listening: false,
                    default_ready_matched: false,
                    ready_method: ready_method.clone(),
                },
            );
        }

        // Snapshot descendant PIDs shortly after launch
        if let Some(root_pid) = pid {
            let pm_desc = Arc::clone(self);
            let sid_desc = service.id.clone();
            tokio::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(600)).await;
                let desc = list_descendant_pids(&[root_pid]).await;
                let mut procs = pm_desc.procs.write().await;
                if let Some(p) = procs.get_mut(&sid_desc) {
                    if p.run_token == run_token {
                        for dp in desc {
                            p.tracked_pids.insert(dp);
                        }
                    }
                }
            });
        }

        if let Some(mut stdin) = child.stdin.take() {
            tokio::spawn(async move {
                if let Some(input) = startup_input {
                    if stdin.write_all(input.as_bytes()).await.is_err() { return; }
                }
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

        let pm_fb = Arc::clone(self);
        let sid_fb = service.id.clone();
        let notify_fb = Arc::clone(&ready_notify);
        let probe_wake_fb = Arc::clone(&probe_wake);
        let wsl_probe = wsl.clone();
        tokio::spawn(async move {
            if let Some(target) = wsl_probe {
                pm_fb.monitor_wsl(sid_fb, run_token, notify_fb, target).await;
                return;
            }
            if let Some(port) = target_port {
                // Real TCP port readiness probe: never falsely mark Running on timeout
                let already_signaled = pm_fb
                    .procs
                    .read()
                    .await
                    .get(&sid_fb)
                    .map(|p| p.run_token == run_token && (p.pattern_matched || p.default_ready_matched))
                    .unwrap_or(false);
                if !already_signaled {
                    tokio::select! {
                        _ = tokio::time::sleep(std::time::Duration::from_millis(250)) => {}
                        _ = probe_wake_fb.notified() => {}
                    }
                }
                loop {
                    let same_and_starting = {
                        let same_run = pm_fb
                            .procs
                            .read()
                            .await
                            .get(&sid_fb)
                            .map(|p| p.run_token == run_token && !p.stopping)
                            .unwrap_or(false);
                        if !same_run {
                            false
                        } else {
                            pm_fb
                                .runtimes
                                .read()
                                .await
                                .get(&sid_fb)
                                .map(|rt| rt.status == ServiceRuntimeStatus::Starting)
                                .unwrap_or(false)
                        }
                    };
                    if !same_and_starting {
                        break;
                    }

                    let listening = probe_tcp_port(port).await;
                    let can_ready = {
                        let mut procs = pm_fb.procs.write().await;
                        if let Some(p) = procs.get_mut(&sid_fb) {
                            if p.run_token == run_token && !p.stopping {
                                p.port_listening = listening;
                                if listening {
                                    if p.explicit_ready_re.is_some() {
                                        p.pattern_matched
                                    } else {
                                        !p.was_port_open_before_spawn || p.default_ready_matched
                                    }
                                } else {
                                    false
                                }
                            } else {
                                false
                            }
                        } else {
                            false
                        }
                    };
                    if can_ready {
                        if let Some(dur_ms) = pm_fb
                            .mark_service_ready(
                                &sid_fb,
                                run_token,
                                ServiceReadinessMethod::Tcp,
                                Some(port),
                            )
                            .await
                        {
                            pm_fb
                                .push_log(
                                    &sid_fb,
                                    format!(
                                        "\x1b[32m✓ TCP 端口 :{} 探活已连通，服务就绪（启动耗时 {:.1}s）\x1b[0m",
                                        port,
                                        dur_ms as f64 / 1000.0
                                    ),
                                    "system",
                                    None,
                                    Some(run_token),
                                )
                                .await;
                        }
                        break;
                    }

                    tokio::select! {
                        _ = tokio::time::sleep(std::time::Duration::from_millis(350)) => {}
                        _ = probe_wake_fb.notified() => {}
                    }
                }
            } else if !has_explicit_ready_re {
                // Process-alive fallback ONLY when neither port nor readyPattern is configured
                tokio::time::sleep(std::time::Duration::from_millis(2500)).await;
                let _ = pm_fb
                    .mark_service_ready(&sid_fb, run_token, ServiceReadinessMethod::Process, None)
                    .await;
            }
        });

        let stdout_task = child.stdout.take().map(|stdout| {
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
                                .push_log(&sid, line, "stdout", rpat.as_deref(), Some(run_token))
                                .await;
                        }
                    }
                }
            })
        });

        let stderr_task = child.stderr.take().map(|stderr| {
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
                                .push_log(&sid, line, "stderr", rpat.as_deref(), Some(run_token))
                                .await;
                        }
                    }
                }
            })
        });

        let pm_wait = Arc::clone(self);
        let sid_wait = service.id.clone();
        let notify_wait = Arc::clone(&ready_notify);
        let probe_wake_wait = Arc::clone(&probe_wake);
        let ready_method_wait = ready_method.clone();
        tokio::spawn(async move {
            let exit_code = match child.wait().await {
                Ok(status) => status.code(),
                Err(_) => None,
            };
            probe_wake_wait.notify_waiters();
            if wsl.is_some() {
                let _ = tokio::time::timeout(Duration::from_secs(1), async {
                    if let Some(task) = stdout_task { let _ = task.await; }
                    if let Some(task) = stderr_task { let _ = task.await; }
                }).await;
            }
            let _guard = pm_wait.lock_service(&sid_wait).await;

            let (is_current, is_stopping, tracked) = {
                let procs = pm_wait.procs.read().await;
                match procs.get(&sid_wait) {
                    Some(p) if p.run_token == run_token => (
                        true,
                        p.stopping,
                        p.tracked_pids.iter().copied().collect::<Vec<_>>(),
                    ),
                    _ => (false, false, Vec::new()),
                }
            };
            // If replaced by a newer run or currently managed by stop_service(), do not overwrite state!
            if !is_current || is_stopping {
                notify_wait.notify_waiters();
                return;
            }

            // Only continue tracking surviving detached children when the outer launcher exited cleanly (code == 0).
            // If the root launch command exited with a non-zero error code, treat it as a real failure rather than
            // mistaking a lingering build daemon (e.g. Gradle Daemon) for a healthy running service.
            let is_clean_exit = wsl.is_none() && exit_code == Some(0);
            if is_clean_exit {
                let surviving = get_alive_pids(&tracked).await;
                if !surviving.is_empty() {
                    let can_fallback_ready = {
                        let mut procs = pm_wait.procs.write().await;
                        if let Some(p) = procs.get_mut(&sid_wait) {
                            if p.run_token == run_token && !p.stopping {
                                p.tracked_pids = surviving.iter().copied().collect();
                                Some(p.target_port.is_none() && p.explicit_ready_re.is_none())
                            } else {
                                None
                            }
                        } else {
                            None
                        }
                    };
                    if let Some(fallback_ready) = can_fallback_ready {
                        {
                            let mut rts = pm_wait.runtimes.write().await;
                            if let Some(cur) = rts.get_mut(&sid_wait) {
                                cur.pid = surviving.first().copied();
                                if !fallback_ready {
                                    pm_wait.broadcast(&WsServerMessage::Status {
                                        runtime: cur.clone(),
                                    });
                                }
                            }
                        }
                        if fallback_ready {
                            let _ = pm_wait
                                .mark_service_ready(
                                    &sid_wait,
                                    run_token,
                                    ServiceReadinessMethod::Process,
                                    None,
                                )
                                .await;
                        }
                        let pids_str = surviving
                            .iter()
                            .map(|x| x.to_string())
                            .collect::<Vec<_>>()
                            .join(", ");
                        pm_wait
                            .push_log(
                                &sid_wait,
                                format!(
                                    "\x1b[33m⚠ 外层启动进程已退出，但托管子进程仍在运行 (PID: {})，继续跟踪中\x1b[0m",
                                    pids_str
                                ),
                                "system",
                                None,
                                Some(run_token),
                            )
                            .await;
                        return;
                    }
                }
            }

            if let Some(target) = wsl.as_ref().filter(|_| exit_code != Some(0)) {
                target.discard().await;
                if let Err(error) = target.stop().await {
                    let mut rts = pm_wait.runtimes.write().await;
                    if let Some(rt) = rts.get_mut(&sid_wait) {
                        rt.status = ServiceRuntimeStatus::Error;
                        rt.last_error = Some(error);
                        pm_wait.broadcast(&WsServerMessage::Status { runtime: rt.clone() });
                    }
                    notify_wait.notify_waiters();
                    return;
                }
            }

            {
                let mut procs = pm_wait.procs.write().await;
                if procs
                    .get(&sid_wait)
                    .map(|p| p.run_token == run_token && !p.stopping)
                    .unwrap_or(false)
                {
                    procs.remove(&sid_wait);
                } else {
                    notify_wait.notify_waiters();
                    return;
                }
            }

            {
                let mut rts = pm_wait.runtimes.write().await;
                if let Some(cur) = rts.get_mut(&sid_wait) {
                    let stopped_at = now_ms();
                    if cur.status == ServiceRuntimeStatus::Starting {
                        cur.readiness = Some(ServiceReadinessInfo {
                            status: ServiceReadinessStatus::Failed,
                            method: ready_method_wait,
                            duration_ms: Some(
                                cur.started_at
                                    .map(|sa| stopped_at.saturating_sub(sa))
                                    .unwrap_or(0),
                            ),
                            reason: Some(match exit_code {
                                Some(c) => format!("进程在就绪前退出 (exit code: {})", c),
                                None => "进程在就绪前退出".into(),
                            }),
                        });
                    }
                    cur.exit_code = exit_code;
                    cur.stopped_at = Some(stopped_at);
                    cur.memory_mb = None;
                    if wsl.is_some() { cur.pid = None; }
                    cur.status = if exit_code == Some(0) || (wsl.is_none() && exit_code.is_none()) {
                        ServiceRuntimeStatus::Stopped
                    } else {
                        ServiceRuntimeStatus::Error
                    };
                    pm_wait.broadcast(&WsServerMessage::Status {
                        runtime: cur.clone(),
                    });
                }
            }
            notify_wait.notify_waiters();

            let exit_msg = match exit_code {
                Some(0) => "\x1b[32m■ 进程已正常退出 (exit code: 0)\x1b[0m".to_string(),
                Some(c) => format!("\x1b[33m■ 进程已终止 (exit code: {})\x1b[0m", c),
                None => "\x1b[33m■ 进程已终止\x1b[0m".to_string(),
            };
            pm_wait.push_log(&sid_wait, exit_msg, "system", None, None).await;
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

    async fn monitor_wsl(self: Arc<Self>, service_id: String, run_token: u64, notify: Arc<Notify>, wsl: WslService) {
        loop {
            let stopping = match self.procs.read().await.get(&service_id) {
                Some(p) if p.run_token == run_token => p.stopping,
                _ => return,
            };
            if stopping {
                tokio::time::sleep(Duration::from_millis(750)).await;
                continue;
            }
            let status = wsl.status().await;
            let mut delay = 750;
            let mut ready = false;
            {
                let procs = self.procs.read().await;
                let Some(p) = procs.get(&service_id).filter(|p| p.run_token == run_token) else { return; };
                let mut rts = self.runtimes.write().await;
                let Some(rt) = rts.get_mut(&service_id) else { return; };
                if let Some(status) = status.filter(|_| !p.stopping) {
                    let elapsed = now_ms().saturating_sub(rt.started_at.unwrap_or_else(now_ms));
                    let has_explicit = p.explicit_ready_re.is_some();
                    ready = rt.status == ServiceRuntimeStatus::Starting
                        && if wsl.port.is_some() {
                            status.listening && (!has_explicit || p.pattern_matched)
                        } else if has_explicit {
                            p.pattern_matched
                        } else {
                            elapsed >= 2500
                        };
                    let changed = rt.pid != status.pid || rt.memory_mb != Some(status.memory_mb);
                    rt.pid = status.pid;
                    rt.memory_mb = Some(status.memory_mb);
                    if ready {
                        let method = if wsl.port.is_some() {
                            ServiceReadinessMethod::Tcp
                        } else if has_explicit {
                            ServiceReadinessMethod::Regex
                        } else {
                            ServiceReadinessMethod::Process
                        };
                        rt.status = ServiceRuntimeStatus::Running;
                        rt.ready_at = Some(now_ms());
                        rt.startup_duration_ms = Some(elapsed);
                        rt.readiness = Some(ServiceReadinessInfo {
                            status: ServiceReadinessStatus::Ready,
                            method,
                            duration_ms: Some(elapsed),
                            reason: None,
                        });
                        if let Some(port) = wsl.port {
                            let url = format!("http://127.0.0.1:{port}");
                            if !rt.detected_urls.contains(&url) { rt.detected_urls.push(url); }
                        }
                        notify.notify_waiters();
                    }
                    if changed || ready { self.broadcast(&WsServerMessage::Status { runtime: rt.clone() }); }
                }
                if rt.status != ServiceRuntimeStatus::Starting { delay = 3500; }
            }
            if let Some(port) = wsl.port.filter(|_| ready) {
                self.push_log(&service_id, format!("\x1b[32m✓ WSL 服务正在监听端口 :{port}\x1b[0m"), "system", None, Some(run_token)).await;
            }
            tokio::time::sleep(Duration::from_millis(delay)).await;
        }
    }

    pub async fn stop_service(&self, service_id: &str) -> Result<ServiceRuntime, String> {
        let _guard = self.lock_service(service_id).await;
        self.stop_current_service(service_id).await
    }

    async fn stop_current_service(&self, service_id: &str) -> Result<ServiceRuntime, String> {
        let (run_token, seed_pids, wsl) = {
            let mut procs = self.procs.write().await;
            match procs.get_mut(service_id) {
                Some(p) => {
                    p.stopping = true;
                    p.probe_wake.notify_waiters();
                    (p.run_token, p.tracked_pids.iter().copied().collect::<Vec<_>>(), p.wsl.clone())
                }
                None => {
                    let mut rts = self.runtimes.write().await;
                    let rt = rts
                        .entry(service_id.to_string())
                        .or_insert_with(|| ServiceRuntime::stopped(service_id.to_string()));
                    rt.status = ServiceRuntimeStatus::Stopped;
                    rt.last_error = None;
                    self.broadcast(&WsServerMessage::Status {
                        runtime: rt.clone(),
                    });
                    return Ok(rt.clone());
                }
            }
        };

        {
            let mut rts = self.runtimes.write().await;
            if let Some(rt) = rts.get_mut(service_id) {
                rt.status = ServiceRuntimeStatus::Stopping;
                rt.last_error = None;
                self.broadcast(&WsServerMessage::Status {
                    runtime: rt.clone(),
                });
            }
        }
        self.push_log(
            service_id,
            "\x1b[33m■ 正在停止服务及其全部子进程树...\x1b[0m".into(),
            "system",
            None,
            None,
        )
        .await;

        let expanded = if wsl.is_some() { Vec::new() } else { list_descendant_pids(&seed_pids).await };
        {
            let mut procs = self.procs.write().await;
            if let Some(p) = procs.get_mut(service_id) {
                if p.run_token == run_token {
                    for dp in &expanded {
                        p.tracked_pids.insert(*dp);
                    }
                }
            }
        }

        let all_seeds: Vec<u32> = {
            let procs = self.procs.read().await;
            procs
                .get(service_id)
                .map(|p| p.tracked_pids.iter().copied().collect())
                .unwrap_or(expanded)
        };

        let timeout_ms = std::env::var("SERVICEDECK_STOP_TIMEOUT_MS")
            .ok()
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(5000);
        let term = if let Some(wsl) = &wsl {
            let result = wsl.stop().await;
            TerminateTreeResult { ok: result.is_ok(), error: result.err(), surviving_pids: Vec::new() }
        } else {
            terminate_process_tree_verified(&all_seeds, timeout_ms).await
        };

        if !term.ok || !term.surviving_pids.is_empty() {
            let surviving = if term.surviving_pids.is_empty() {
                all_seeds
            } else {
                term.surviving_pids
            };
            {
                let mut procs = self.procs.write().await;
                if let Some(p) = procs.get_mut(service_id) {
                    if p.run_token == run_token {
                        p.stopping = false;
                        p.tracked_pids = surviving.iter().copied().collect();
                    }
                }
            }
            let err_msg = term.error.unwrap_or_else(|| {
                format!(
                    "停止超时：仍有进程存活 PID={:?}，请重试停止",
                    surviving
                )
            });
            {
                let mut rts = self.runtimes.write().await;
                if let Some(rt) = rts.get_mut(service_id) {
                    rt.status = ServiceRuntimeStatus::Running;
                    if wsl.is_none() { rt.pid = surviving.first().copied(); }
                    rt.last_error = Some(err_msg.clone());
                    self.broadcast(&WsServerMessage::Status {
                        runtime: rt.clone(),
                    });
                }
            }
            self.push_log(
                service_id,
                format!("\x1b[31m✖ 停止服务失败: {}\x1b[0m", err_msg),
                "system",
                None,
                None,
            )
            .await;
            return Err(err_msg);
        }

        // Verified dead -> remove tracking & broadcast stopped
        {
            let mut procs = self.procs.write().await;
            if procs
                .get(service_id)
                .map(|p| p.run_token == run_token)
                .unwrap_or(false)
            {
                procs.remove(service_id);
            }
        }
        let rt_out = {
            let mut rts = self.runtimes.write().await;
            let rt = rts
                .entry(service_id.to_string())
                .or_insert_with(|| ServiceRuntime::stopped(service_id.to_string()));
            rt.status = ServiceRuntimeStatus::Stopped;
            rt.readiness = None;
            rt.stopped_at = Some(now_ms());
            rt.memory_mb = None;
            if wsl.is_some() { rt.pid = None; }
            rt.last_error = None;
            self.broadcast(&WsServerMessage::Status {
                runtime: rt.clone(),
            });
            rt.clone()
        };
        self.push_log(
            service_id,
            "\x1b[32m■ 服务及全部子进程已确认退出\x1b[0m".into(),
            "system",
            None,
            None,
        )
        .await;
        Ok(rt_out)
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
            self.push_log(
                service_id,
                format!("\x1b[35m> {}\x1b[0m", input),
                "system",
                None,
                None,
            )
            .await;
            true
        } else {
            false
        }
    }

    pub async fn wait_for_ready(&self, service_id: &str, timeout_ms: u64) {
        let proc_info = self
            .procs
            .read()
            .await
            .get(service_id)
            .map(|p| (Arc::clone(&p.ready_notify), p.run_token));
        let Some((n, run_token)) = proc_info else {
            return;
        };
        let notified = n.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();

        let still_starting = self
            .runtimes
            .read()
            .await
            .get(service_id)
            .map(|rt| rt.status == ServiceRuntimeStatus::Starting)
            .unwrap_or(false);
        if !still_starting {
            return;
        }
        let timed_out = tokio::time::timeout(
            std::time::Duration::from_millis(timeout_ms),
            notified,
        )
        .await
        .is_err();

        if timed_out {
            let pending_state = {
                let procs = self.procs.read().await;
                procs
                    .get(service_id)
                    .filter(|p| p.run_token == run_token && !p.stopping)
                    .map(|p| {
                        (
                            p.ready_method.clone(),
                            p.target_port,
                            p.port_listening,
                            p.explicit_ready_pattern.clone(),
                            p.pattern_matched,
                        )
                    })
            };
            if let Some((method, target_port, port_listening, explicit_pat, pattern_matched)) =
                pending_state
            {
                let mut rts = self.runtimes.write().await;
                if let Some(cur) = rts.get_mut(service_id) {
                    if cur.status == ServiceRuntimeStatus::Starting {
                        let dur = cur
                            .started_at
                            .map(|sa| now_ms().saturating_sub(sa))
                            .unwrap_or(0);
                        let mut missing: Vec<String> = Vec::new();
                        if let Some(port) = target_port {
                            if !port_listening {
                                missing.push(format!("TCP 端口 :{} 尚未监听", port));
                            }
                        }
                        if let Some(pat) = explicit_pat {
                            if !pattern_matched {
                                missing.push(format!("就绪日志正则 /{}/ 未匹配", pat));
                            }
                        }
                        let detail = if missing.is_empty() {
                            "进程未在限定时间内就绪".to_string()
                        } else {
                            missing.join("，且")
                        };
                        cur.readiness = Some(ServiceReadinessInfo {
                            status: ServiceReadinessStatus::Timeout,
                            method,
                            duration_ms: Some(dur),
                            reason: Some(format!("等待就绪超时 ({}ms)：{}", timeout_ms, detail)),
                        });
                        self.broadcast(&WsServerMessage::Status {
                            runtime: cur.clone(),
                        });
                    }
                }
            }
        }
    }

    pub async fn start_group(
        self: &Arc<Self>,
        group: ServiceGroup,
        config: AppConfig,
        options: StartGroupOptions,
    ) {
        let target_preset = options
            .preset_name_override
            .or(group.default_preset_name.clone());
        let wait_for_all_ready = options.wait_for_all_ready;
        let wait_timeout_ms = options.wait_timeout_ms.unwrap_or(60_000).clamp(2_000, 120_000);
        let service_map: HashMap<String, ServiceConfig> = config
            .services
            .iter()
            .map(|s| (s.id.clone(), s.clone()))
            .collect();

        // Deduplicate items by service_id while preserving declaration order
        let mut seen_ids = HashSet::new();
        let all_unique_items: Vec<crate::models::ServiceGroupItem> = group
            .items
            .into_iter()
            .filter(|it| seen_ids.insert(it.service_id.clone()))
            .collect();

        let full_deps_map = sanitize_group_dependencies(&all_unique_items);
        let (unique_items, deps_map) = if let Some(ref target_id) = options.target_service_id {
            let chain_ids =
                collect_upstream_dependency_ids(&full_deps_map, &all_unique_items, target_id);
            if chain_ids.is_empty() {
                return;
            }
            let filtered_items: Vec<crate::models::ServiceGroupItem> = all_unique_items
                .into_iter()
                .filter(|it| chain_ids.contains(&it.service_id))
                .collect();
            let mut filtered_deps = HashMap::new();
            for it in &filtered_items {
                let deps = full_deps_map
                    .get(&it.service_id)
                    .map(|ds| {
                        ds.iter()
                            .filter(|d| chain_ids.contains(*d))
                            .cloned()
                            .collect()
                    })
                    .unwrap_or_default();
                filtered_deps.insert(it.service_id.clone(), deps);
            }
            (filtered_items, filtered_deps)
        } else {
            (all_unique_items, full_deps_map)
        };
        let has_explicit_deps = deps_map.values().any(|v| !v.is_empty());

        if has_explicit_deps {
            // Dependency-graph (DAG) orchestration: independent nodes launch in parallel,
            // downstream nodes strictly require every declared upstream service to reach Running;
            // failed or timed-out upstreams block dependent downstreams with a clear diagnostic.
            #[derive(Clone)]
            struct UpstreamOutcome {
                ok: bool,
                reason: Option<String>,
            }

            let mut depended_by_someone: HashSet<String> = HashSet::new();
            for deps in deps_map.values() {
                for d in deps {
                    depended_by_someone.insert(d.clone());
                }
            }

            let mut tx_map: HashMap<String, watch::Sender<Option<UpstreamOutcome>>> = HashMap::new();
            let mut rx_map: HashMap<String, watch::Receiver<Option<UpstreamOutcome>>> =
                HashMap::new();
            for item in &unique_items {
                let (tx, rx) = watch::channel(None);
                tx_map.insert(item.service_id.clone(), tx);
                rx_map.insert(item.service_id.clone(), rx);
            }

            let mut handles = Vec::new();
            for item in unique_items {
                let Some(svc) = service_map.get(&item.service_id).cloned() else {
                    if let Some(tx) = tx_map.remove(&item.service_id) {
                        let _ = tx.send(Some(UpstreamOutcome {
                            ok: false,
                            reason: Some("服务配置不存在".into()),
                        }));
                    }
                    continue;
                };
                let pm = Arc::clone(self);
                let cfg = config.clone();
                let pname = if item.preset_id.is_some() {
                    None
                } else {
                    target_preset.clone()
                };
                let my_deps = deps_map.get(&item.service_id).cloned().unwrap_or_default();
                let dep_receivers: Vec<(String, String, watch::Receiver<Option<UpstreamOutcome>>)> =
                    my_deps
                        .iter()
                        .filter_map(|dep_id| {
                            rx_map.get(dep_id).map(|rx| {
                                let dep_name = service_map
                                    .get(dep_id)
                                    .map(|s| {
                                        if let Some(p) = s.port {
                                            format!("{} (:{})", s.name, p)
                                        } else {
                                            s.name.clone()
                                        }
                                    })
                                    .unwrap_or_else(|| dep_id.clone());
                                (dep_id.clone(), dep_name, rx.clone())
                            })
                        })
                        .collect();
                let my_tx = tx_map.remove(&item.service_id);
                let must_wait_ready = depended_by_someone.contains(&item.service_id)
                    || item.wait_for_ready == Some(true)
                    || wait_for_all_ready;

                handles.push(tokio::spawn(async move {
                    let finish = |ok: bool, reason: Option<String>| {
                        if let Some(ref tx) = my_tx {
                            let _ = tx.send(Some(UpstreamOutcome { ok, reason }));
                        }
                    };

                    if !dep_receivers.is_empty() {
                        let dep_names: Vec<String> =
                            dep_receivers.iter().map(|(_, n, _)| n.clone()).collect();
                        pm.push_log(
                            &svc.id,
                            format!(
                                "\x1b[36m⏳ 编排依赖：等待上游服务 [{}] 就绪...\x1b[0m",
                                dep_names.join("、")
                            ),
                            "system",
                            None,
                            None,
                        )
                        .await;

                        let mut failed_deps = Vec::new();
                        for (_dep_id, dep_name, mut rx) in dep_receivers {
                            let outcome = loop {
                                let current = rx.borrow_and_update().clone();
                                if let Some(res) = current {
                                    break res;
                                }
                                if rx.changed().await.is_err() {
                                    let fallback = rx.borrow().clone();
                                    break fallback.unwrap_or(UpstreamOutcome {
                                        ok: false,
                                        reason: Some("上游任务中断".into()),
                                    });
                                }
                            };
                            if !outcome.ok {
                                match outcome.reason {
                                    Some(r) => failed_deps.push(format!("{}（{}）", dep_name, r)),
                                    None => failed_deps.push(dep_name),
                                }
                            }
                        }

                        if !failed_deps.is_empty() {
                            let reason_text = format!("上游依赖 [{}] 未就绪", failed_deps.join("、"));
                            pm.push_log(
                                &svc.id,
                                format!(
                                    "\x1b[31m⛔ 编排阻塞：{}，已跳过启动当前服务\x1b[0m",
                                    reason_text
                                ),
                                "system",
                                None,
                                None,
                            )
                            .await;
                            {
                                let mut rts = pm.runtimes.write().await;
                                let entry = rts
                                    .entry(svc.id.clone())
                                    .or_insert_with(|| ServiceRuntime::stopped(svc.id.clone()));
                                if entry.status == ServiceRuntimeStatus::Stopped {
                                    entry.last_error = Some(reason_text);
                                    pm.broadcast(&WsServerMessage::Status {
                                        runtime: entry.clone(),
                                    });
                                }
                            }
                            finish(false, Some("上游依赖未就绪".into()));
                            return;
                        }

                        pm.push_log(
                            &svc.id,
                            "\x1b[32m✓ 上游依赖已满足，开始启动当前服务\x1b[0m".into(),
                            "system",
                            None,
                            None,
                        )
                        .await;
                    }

                    let cur_status = pm.get_runtime(&svc.id).await.status;
                    if cur_status != ServiceRuntimeStatus::Running
                        && cur_status != ServiceRuntimeStatus::Starting
                    {
                        if let Err(e) = pm
                            .start_service(svc.clone(), cfg, item.preset_id, pname, false)
                            .await
                        {
                            finish(false, Some(format!("启动失败: {}", e)));
                            return;
                        }
                    }

                    if must_wait_ready {
                        pm.wait_for_ready(&svc.id, wait_timeout_ms).await;
                        let after_status = pm.get_runtime(&svc.id).await.status;
                        if after_status != ServiceRuntimeStatus::Running {
                            let reason = if after_status == ServiceRuntimeStatus::Starting {
                                "等待就绪超时"
                            } else {
                                "启动异常退出"
                            };
                            finish(false, Some(reason.into()));
                            return;
                        }
                    } else if pm.get_runtime(&svc.id).await.status == ServiceRuntimeStatus::Error {
                        finish(false, Some("启动异常退出".into()));
                        return;
                    }

                    if let Some(ms) = item.delay_ms {
                        if ms > 0 {
                            tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
                        }
                    }
                    finish(true, None);
                }));
            }
            for h in handles {
                let _ = h.await;
            }
            return;
        }

        if group.launch_mode == "parallel" {
            let mut handles = Vec::new();
            for item in unique_items {
                if let Some(svc) = service_map.get(&item.service_id).cloned() {
                    let pm = Arc::clone(self);
                    let cfg = config.clone();
                    let pname = if item.preset_id.is_some() {
                        None
                    } else {
                        target_preset.clone()
                    };
                    let item_wait = wait_for_all_ready || item.wait_for_ready == Some(true);
                    handles.push(tokio::spawn(async move {
                        let st = pm.get_runtime(&svc.id).await.status;
                        if st != ServiceRuntimeStatus::Running
                            && st != ServiceRuntimeStatus::Starting
                        {
                            if pm
                                .start_service(svc.clone(), cfg, item.preset_id, pname, false)
                                .await
                                .is_err()
                            {
                                return;
                            }
                        }
                        if item_wait {
                            pm.wait_for_ready(&svc.id, wait_timeout_ms).await;
                        }
                    }));
                }
            }
            for h in handles {
                let _ = h.await;
            }
            return;
        }

        for item in unique_items {
            let Some(svc) = service_map.get(&item.service_id).cloned() else {
                continue;
            };
            let st = self.get_runtime(&svc.id).await.status;
            if st == ServiceRuntimeStatus::Running {
                continue;
            }
            let pname = if item.preset_id.is_some() {
                None
            } else {
                target_preset.clone()
            };
            if st != ServiceRuntimeStatus::Starting {
                if self
                    .start_service(svc.clone(), config.clone(), item.preset_id, pname, false)
                    .await
                    .is_err()
                {
                    continue;
                }
            }
            if item.wait_for_ready == Some(true) || wait_for_all_ready {
                let seq_timeout = if wait_for_all_ready {
                    wait_timeout_ms
                } else {
                    15_000
                };
                self.wait_for_ready(&svc.id, seq_timeout).await;
            }
            if let Some(ms) = item.delay_ms {
                if ms > 0 {
                    tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
                }
            }
        }
    }

    pub async fn stop_group(&self, group: &ServiceGroup) -> Result<(), String> {
        let mut failures = Vec::new();
        for item in group.items.iter().rev() {
            if let Err(e) = self.stop_service(&item.service_id).await {
                failures.push(format!("{}: {}", item.service_id, e));
            }
        }
        if failures.is_empty() {
            Ok(())
        } else {
            Err(format!("编排组停止部分失败: {}", failures.join("; ")))
        }
    }

    pub fn mark_exit_cleanup_done(&self) {
        self.exit_cleanup_done.store(true, Ordering::SeqCst);
    }

    pub fn is_exit_cleanup_done(&self) -> bool {
        self.exit_cleanup_done.load(Ordering::SeqCst)
    }

    pub async fn active_service_ids(&self) -> Vec<String> {
        let mut ids: HashSet<_> = self.procs.read().await.keys().cloned().collect();
        ids.extend(self.lifecycle.lock().await.iter()
            .filter(|(_, lock)| lock.strong_count() > 0)
            .map(|(id, _)| id.clone()));
        ids.into_iter().collect()
    }

    pub async fn stop_all(&self) {
        let ids = self.active_service_ids().await;
        if ids.is_empty() {
            return;
        }
        let this = self;
        let futures = ids.into_iter().map(move |id| async move {
            match tokio::time::timeout(
                Duration::from_secs(20),
                this.stop_service(&id),
            )
            .await
            {
                Ok(Ok(_)) => {}
                Ok(Err(e)) => {
                    eprintln!("[ServiceDeck] stop_all failed for {}: {}", id, e);
                }
                Err(_) => {
                    eprintln!("[ServiceDeck] stop_all timed out for {}", id);
                }
            }
        });
        futures_util::future::join_all(futures).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::ServiceGroupItem;

    fn mk_item(id: &str, deps: &[&str]) -> ServiceGroupItem {
        ServiceGroupItem {
            service_id: id.to_string(),
            preset_id: None,
            delay_ms: None,
            wait_for_ready: Some(true),
            depends_on: deps.iter().map(|s| s.to_string()).collect(),
        }
    }

    #[test]
    fn sanitize_group_dependencies_strips_unknown_self_and_cycles() {
        let items = vec![
            mk_item("a", &["a", "missing", "b"]),
            mk_item("b", &["c"]),
            mk_item("c", &["a"]), // cycle a -> b -> c -> a
        ];
        let map = sanitize_group_dependencies(&items);
        assert_eq!(map.get("a").unwrap(), &vec!["b".to_string()]);
        assert_eq!(map.get("b").unwrap(), &vec!["c".to_string()]);
        assert!(map.get("c").unwrap().is_empty(), "cycle edge c -> a must be dropped");
    }

    #[tokio::test]
    async fn get_logs_since_returns_incremental_delta_and_detects_clear_reset() {
        let (tx, _rx) = broadcast::channel(64);
        let pm = ProcessManager::new(tx);
        pm.append_external_log("svc-log-1", "line 1".to_string(), "stdout").await;
        pm.append_external_log("svc-log-1", "line 2".to_string(), "stdout").await;
        pm.append_external_log("svc-log-1", "line 3".to_string(), "stdout").await;

        let (all, reset0) = pm.get_logs_since("svc-log-1", None, None).await;
        assert!(!reset0);
        assert_eq!(all.len(), 3);
        let first_id = all[0].id;

        let (delta, reset1) = pm.get_logs_since("svc-log-1", None, Some(first_id)).await;
        assert!(!reset1);
        assert_eq!(delta.len(), 2);
        assert_eq!(delta[0].plain, "line 2");
        assert_eq!(delta[1].plain, "line 3");

        // Clear logs and emit a fresh entry -> client passing old anchor receives reset=true
        pm.clear_logs("svc-log-1").await;
        pm.append_external_log("svc-log-1", "after clear".to_string(), "stdout").await;
        let (after_clear, reset2) = pm.get_logs_since("svc-log-1", None, Some(first_id)).await;
        assert!(reset2);
        assert_eq!(after_clear.len(), 1);
        assert_eq!(after_clear[0].plain, "after clear");
    }

    #[test]
    fn validate_ready_pattern_accepts_valid_and_rejects_broken_regex() {
        assert_eq!(validate_ready_pattern(None).unwrap(), None);
        assert_eq!(validate_ready_pattern(Some("   ")).unwrap(), None);
        assert_eq!(
            validate_ready_pattern(Some("  READY_OK\\d+  ")).unwrap(),
            Some("READY_OK\\d+".to_string())
        );
        let err = validate_ready_pattern(Some("[")).unwrap_err();
        assert!(err.contains("readyPattern"));
    }

    #[test]
    fn collect_upstream_dependency_ids_returns_transitive_ancestors_only() {
        let items = vec![
            mk_item("db", &[]),
            mk_item("api", &["db"]),
            mk_item("web", &["api"]),
            mk_item("other", &[]),
        ];
        let deps = sanitize_group_dependencies(&items);
        let chain = collect_upstream_dependency_ids(&deps, &items, "web");
        assert!(chain.contains("db"));
        assert!(chain.contains("api"));
        assert!(chain.contains("web"));
        assert!(!chain.contains("other"));
        assert!(collect_upstream_dependency_ids(&deps, &items, "missing").is_empty());
    }
}
