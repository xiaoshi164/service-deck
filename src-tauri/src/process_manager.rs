use crate::env_resolver::resolve_service_execution;
use crate::frontend_analyzer::{
    build_entry_url, is_service_frontend_dev_server, resolve_effective_service_base_path,
};
use crate::log_ring_buffer::{LogRingBuffer, DEFAULT_MAX_LOG_ENTRY_BYTES};
use crate::models::{
    now_ms, AppConfig, LogEntry, ServiceConfig, ServiceGroup, ServiceReadinessInfo,
    ServiceReadinessMethod, ServiceReadinessStatus, ServiceRuntime, ServiceRuntimeStatus,
    WsServerMessage,
};
use crate::port_manager::{
    get_alive_pids, get_process_memory_map, hide_window, list_descendant_pids,
    terminate_process_tree_verified, verify_service_port_ownership, TerminateTreeResult,
};
use crate::readiness_probe::{
    default_ready_re, detect_log_level, extract_startup_endpoint_info,
    normalize_loopback_entry_url, probe_frontend_dev_server_http_ready, StartupEndpointInfo,
};
use crate::runtime_manager::discover_all_runtimes;
pub use crate::process_group::{
    validate_ready_pattern, GroupMemberWaitStatus, StartGroupOptions,
};
use crate::wsl::WslService;
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock, Weak};
use std::time::Duration;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::process::Command;
use tokio::sync::{broadcast, mpsc, oneshot, Mutex, Notify, RwLock};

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

fn ansi_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07").unwrap())
}

pub fn strip_ansi(text: &str) -> String {
    ansi_re().replace_all(text, "").into_owned()
}

fn pick_shifted_port_candidate(configured_port: u16, service_ports: &[u16]) -> Option<u16> {
    let candidates: Vec<u16> = service_ports
        .iter()
        .copied()
        .filter(|&p| p != configured_port && p != 9229 && p != 9230 && p >= 1024)
        .collect();
    if candidates.is_empty() {
        return None;
    }
    let mut nearby: Vec<u16> = candidates
        .iter()
        .copied()
        .filter(|&p| p > configured_port && p <= configured_port.saturating_add(50))
        .collect();
    nearby.sort_unstable();
    if let Some(&first) = nearby.first() {
        return Some(first);
    }
    if candidates.len() == 1 {
        return Some(candidates[0]);
    }
    None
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

// Bound read_until itself. Emit a single prefix, then drain the rest of
// the physical line in bounded chunks without decoding or broadcasting it.
#[derive(Default)]
struct LogLineReader {
    buf: Vec<u8>,
    skipping: bool,
}

impl LogLineReader {
    async fn next<R: AsyncBufRead + Unpin>(&mut self, reader: &mut R) -> Option<String> {
        const LIMIT: usize = DEFAULT_MAX_LOG_ENTRY_BYTES / 2;
        loop {
            self.buf.clear();
            let mut limited = (&mut *reader).take((LIMIT + 1) as u64);
            if limited.read_until(b'\n', &mut self.buf).await.ok()? == 0 {
                return None;
            }
            let complete = self.buf.ends_with(b"\n");
            if self.skipping {
                self.skipping = !complete;
                continue;
            }
            if complete || self.buf.len() <= LIMIT {
                return Some(decode_line_bytes(&self.buf));
            }
            self.skipping = true;
            let mut prefix = &self.buf[..LIMIT];
            if let Err(err) = std::str::from_utf8(prefix) {
                if err.error_len().is_none() {
                    prefix = &prefix[..err.valid_up_to()];
                }
            }
            return Some(format!("{}... [truncated]", decode_line_bytes(prefix)));
        }
    }
}

struct ManagedProc {
    run_token: u64,
    tracked_pids: HashSet<u32>,
    stopping: bool,
    stdin_tx: mpsc::UnboundedSender<String>,
    ready_notify: Arc<Notify>,
    probe_wake: Arc<Notify>,
    wechat_ready_tx: Option<oneshot::Sender<()>>,
    wsl: Option<WslService>,
    configured_port: Option<u16>,
    target_port: Option<u16>,
    effective_base_path: Option<String>,
    is_frontend_dev_server: bool,
    compile_ready_matched: bool,
    last_http_probe_reason: Option<String>,
    foreign_port_owner_pids: Vec<u32>,
    explicit_ready_pattern: Option<String>,
    explicit_ready_re: Option<Regex>,
    was_port_open_before_spawn: bool,
    pattern_matched: bool,
    port_listening: bool,
    default_ready_matched: bool,
    ready_method: ServiceReadinessMethod,
}

pub(crate) enum LaunchPolicy {
    Replace,
    Ensure,
    Group(tokio::sync::watch::Receiver<bool>),
}

pub struct ProcessManager {
    pub(crate) active_groups: std::sync::Mutex<HashMap<String, tokio::sync::watch::Sender<bool>>>,
    procs: RwLock<HashMap<String, ManagedProc>>,
    lifecycle: Mutex<HashMap<String, Weak<Mutex<()>>>>,
    pub(crate) runtimes: RwLock<HashMap<String, ServiceRuntime>>,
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
            active_groups: std::sync::Mutex::new(HashMap::new()),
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
        let (ready_notify, probe_wake, eff_base_path, wechat_ready_tx) = {
            let mut procs = self.procs.write().await;
            match procs.get_mut(service_id) {
                Some(p) if p.run_token == run_token && !p.stopping => (
                    Arc::clone(&p.ready_notify),
                    Arc::clone(&p.probe_wake),
                    p.effective_base_path.clone(),
                    p.wechat_ready_tx.take(),
                ),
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
                cur.actual_port = Some(port);
                cur.detected_port = Some(port);
                let url = cur
                    .entry_url
                    .clone()
                    .unwrap_or_else(|| build_entry_url(port, eff_base_path.as_deref(), "127.0.0.1"));
                cur.entry_url = Some(url.clone());
                if !cur.detected_urls.contains(&url) {
                    cur.detected_urls.insert(0, url);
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
        if let Some(tx) = wechat_ready_tx {
            let _ = tx.send(());
        }
        Some(dur_ms)
    }

    pub(crate) async fn push_log(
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

        let plain = strip_ansi(&raw);
        let level = detect_log_level(&plain, stream);
        let ep_opt: Option<StartupEndpointInfo> = if stream == "system" {
            None
        } else {
            Some(extract_startup_endpoint_info(&plain))
        };

        let (wsl_port, managed_base_path) = if stream == "system" {
            (None, None)
        } else {
            let mut procs = self.procs.write().await;
            if let Some(p) = procs.get_mut(service_id) {
                let token_ok = expected_run_token.map_or(true, |tok| p.run_token == tok);
                if token_ok {
                    if let Some(ref ep) = ep_opt {
                        if let Some(ref bp_hint) = ep.base_path_hint {
                            if p.effective_base_path.is_none()
                                || p.effective_base_path.as_deref() == Some("/")
                                || ep.authoritative_url.is_some()
                            {
                                p.effective_base_path = Some(bp_hint.clone());
                            }
                        }
                    }
                    (
                        p.wsl.as_ref().and_then(|wsl| wsl.port),
                        p.effective_base_path.clone(),
                    )
                } else {
                    (None, None)
                }
            } else {
                (None, None)
            }
        };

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
            buf.push(entry)
        };

        let mut counter_dirty = false;
        let mut was_starting = false;
        let mut extracted_port: Option<u16> = None;
        let mut switched_port: Option<u16> = None;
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

                if let Some(ref ep) = ep_opt {
                    extracted_port = ep.port;
                    if ep.is_key_startup_line && !plain.trim().is_empty() {
                        let clipped: String = plain.trim().chars().take(240).collect();
                        if !rt.startup_key_lines.contains(&clipped)
                            && rt.startup_key_lines.len() < 12
                        {
                            rt.startup_key_lines.push(clipped);
                            immediate_dirty = true;
                        }
                    }

                    if let Some(p) = ep.port.filter(|_| wsl_port.is_none()) {
                        let can_update_port = match rt.configured_port {
                            Some(cfg_p) => {
                                if p == cfg_p {
                                    rt.actual_port.is_none()
                                } else {
                                    ep.is_authoritative_port
                                        && (rt.actual_port.is_none()
                                            || rt.actual_port == Some(cfg_p))
                                }
                            }
                            None => rt.actual_port.is_none(),
                        };
                        if can_update_port {
                            rt.actual_port = Some(p);
                            rt.detected_port = Some(p);
                            switched_port = Some(p);
                            immediate_dirty = true;
                        } else if rt.detected_port.is_none() {
                            rt.detected_port = Some(p);
                            immediate_dirty = true;
                        }
                    }

                    let eff_port_for_entry = wsl_port.or(rt.actual_port).or(rt.detected_port);
                    if let Some(ep_port) = eff_port_for_entry {
                        if ep.port.is_some()
                            || ep.base_path_hint.is_some()
                            || ep.authoritative_url.is_some()
                        {
                            let bp_for_entry = ep
                                .base_path_hint
                                .as_deref()
                                .or(managed_base_path.as_deref());
                            let next_entry_url = normalize_loopback_entry_url(
                                ep_port,
                                bp_for_entry,
                                ep.authoritative_url.as_deref(),
                            );
                            if rt.entry_url.as_deref() != Some(next_entry_url.as_str()) {
                                rt.entry_url = Some(next_entry_url);
                                immediate_dirty = true;
                            }
                        }
                    }

                    for u in &ep.urls {
                        if !rt.detected_urls.contains(u) && rt.detected_urls.len() < 6 {
                            rt.detected_urls.push(u.clone());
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

        if stream != "system" && (was_starting || switched_port.is_some()) {
            enum ReadyLogAction {
                None,
                Wake(Arc<Notify>),
                ReadyNow(ServiceReadinessMethod, Option<u16>, u64),
            }
            let is_compile_signal = ep_opt
                .as_ref()
                .map(|e| e.is_compile_ready_signal)
                .unwrap_or(false);
            let action = {
                let mut procs = self.procs.write().await;
                if let Some(p) = procs.get_mut(service_id) {
                    let token_ok = expected_run_token.map_or(true, |tok| p.run_token == tok);
                    if token_ok && !p.stopping {
                        let mut should_wake = false;
                        if let Some(sp) = switched_port {
                            if p.target_port.is_some() && p.target_port != Some(sp) {
                                p.target_port = Some(sp);
                                p.port_listening = false;
                                p.foreign_port_owner_pids.clear();
                                should_wake = true;
                            }
                        }
                        if was_starting {
                            if is_compile_signal && !p.compile_ready_matched {
                                p.compile_ready_matched = true;
                                should_wake = true;
                            }
                            if let Some(ref re) = p.explicit_ready_re {
                                if !p.pattern_matched && re.is_match(&plain) {
                                    p.pattern_matched = true;
                                    if wsl_port.is_some() {
                                        ReadyLogAction::None
                                    } else if p.target_port.is_some() {
                                        ReadyLogAction::Wake(Arc::clone(&p.probe_wake))
                                    } else {
                                        ReadyLogAction::ReadyNow(
                                            ServiceReadinessMethod::Regex,
                                            None,
                                            p.run_token,
                                        )
                                    }
                                } else if should_wake {
                                    ReadyLogAction::Wake(Arc::clone(&p.probe_wake))
                                } else {
                                    ReadyLogAction::None
                                }
                            } else if wsl_port.is_none() && p.target_port.is_some() {
                                let tp = p.target_port.unwrap();
                                if !p.default_ready_matched
                                    && (default_ready_re().is_match(&plain)
                                        || is_compile_signal
                                        || extracted_port == Some(tp))
                                {
                                    p.default_ready_matched = true;
                                    should_wake = true;
                                }
                                if should_wake {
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
                        } else if should_wake {
                            ReadyLogAction::Wake(Arc::clone(&p.probe_wake))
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
        self.start_with_policy(
            service, config, preset_id, preset_name, clear_previous_logs, LaunchPolicy::Replace,
        ).await
    }

    pub(crate) async fn start_with_policy(
        self: &Arc<Self>,
        service: ServiceConfig,
        config: AppConfig,
        preset_id: Option<String>,
        preset_name: Option<String>,
        clear_previous_logs: bool,
        policy: LaunchPolicy,
    ) -> Result<ServiceRuntime, String> {
        let _guard = self.lock_service(&service.id).await;
        if let LaunchPolicy::Group(cancel) = &policy {
            if *cancel.borrow() {
                return Err("编排启动已取消".into());
            }
        }
        if !matches!(policy, LaunchPolicy::Replace) {
            let current = self.get_runtime(&service.id).await;
            if matches!(current.status, ServiceRuntimeStatus::Starting | ServiceRuntimeStatus::Running) {
                return Ok(current);
            }
        }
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
        let is_mp_weixin = service.wsl_distro.is_none()
            && service
                .uniapp
                .as_ref()
                .is_some_and(|u| u.platform == "mp-weixin");
        let explicit_ready_pattern = if is_mp_weixin {
            match explicit_ready_pattern {
                Some(pat) => Some(format!(
                    "(?:{})|(?:{})",
                    pat,
                    crate::uniapp::UNIAPP_MP_READY_PATTERN
                )),
                None => Some(crate::uniapp::UNIAPP_MP_READY_PATTERN.to_string()),
            }
        } else {
            explicit_ready_pattern
        };
        let explicit_ready_re = match explicit_ready_pattern.as_deref() {
            Some(pat) => Some(
                Regex::new(&format!("(?i){}", pat))
                    .map_err(|e| format!("就绪日志正则 (readyPattern) 无效: {}", e))?,
            ),
            None => None,
        };
        let has_explicit_ready_re = explicit_ready_re.is_some();
        let target_port = if is_mp_weixin {
            None
        } else {
            resolved.preview.port
        };
        let effective_base_path = resolved
            .preview
            .base_path
            .clone()
            .or_else(|| resolve_effective_service_base_path(&service));
        let is_frontend_dev_server =
            service.wsl_distro.is_none() && !is_mp_weixin && is_service_frontend_dev_server(&service);
        let mp_output_dir = if is_mp_weixin {
            Some(crate::uniapp::resolve_uniapp_output_dir(&service))
        } else {
            None
        };
        let pre_spawn_app_json_mtime = mp_output_dir
            .as_ref()
            .and_then(|d| std::fs::metadata(d.join("app.json")).ok())
            .and_then(|m| m.modified().ok());
        let ready_method = if target_port.is_some() {
            if is_frontend_dev_server {
                ServiceReadinessMethod::Http
            } else {
                ServiceReadinessMethod::Tcp
            }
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
            configured_port: target_port,
            actual_port: None,
            port_pid_verified: None,
            detected_port: target_port,
            entry_url: target_port
                .map(|p| build_entry_url(p, effective_base_path.as_deref(), "127.0.0.1")),
            detected_urls: Vec::new(),
            startup_key_lines: Vec::new(),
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

        let should_auto_open_wechat = is_mp_weixin
            && service
                .uniapp
                .as_ref()
                .is_some_and(|u| u.auto_open_we_chat_dev_tools != Some(false));
        let (wechat_ready_tx, wechat_ready_rx) = if should_auto_open_wechat {
            let (tx, rx) = oneshot::channel::<()>();
            (Some(tx), Some(rx))
        } else {
            (None, None)
        };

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
                    wechat_ready_tx,
                    wsl: wsl.clone(),
                    configured_port: target_port,
                    target_port,
                    effective_base_path,
                    is_frontend_dev_server,
                    compile_ready_matched: false,
                    last_http_probe_reason: None,
                    foreign_port_owner_pids: Vec::new(),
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

        // Auto-open WeChat DevTools once initial uni-app mp-weixin compilation becomes ready (race-free oneshot)
        if let Some(rx_wx) = wechat_ready_rx {
            let pm_wx = Arc::clone(self);
            let sid_wx = service.id.clone();
            let out_dir = mp_output_dir
                .clone()
                .unwrap_or_else(|| crate::uniapp::resolve_uniapp_output_dir(&service));
            let cfg_wx = config.clone();
            tokio::spawn(async move {
                if rx_wx.await.is_err() {
                    return;
                }
                let still_running = {
                    let procs = pm_wx.procs.read().await;
                    let ok_proc = procs
                        .get(&sid_wx)
                        .is_some_and(|p| p.run_token == run_token && !p.stopping);
                    drop(procs);
                    if !ok_proc {
                        false
                    } else {
                        let rts = pm_wx.runtimes.read().await;
                        rts.get(&sid_wx)
                            .is_some_and(|r| r.status == ServiceRuntimeStatus::Running)
                    }
                };
                if !still_running {
                    return;
                }
                pm_wx
                    .push_log(
                        &sid_wx,
                        "\x1b[36m▶ 编译已就绪，正在自动拉起微信开发者工具...\x1b[0m".into(),
                        "system",
                        None,
                        Some(run_token),
                    )
                    .await;
                let app_json = out_dir.join("app.json");
                for _ in 0..12 {
                    if app_json.exists() {
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(250)).await;
                }
                let out_clone = out_dir.clone();
                let res = tokio::task::spawn_blocking(move || {
                    crate::uniapp::open_in_wechat_devtools(&out_clone, &cfg_wx)
                })
                .await;
                if let Ok(r) = res {
                    if r.ok {
                        pm_wx
                            .push_log(
                                &sid_wx,
                                format!("\x1b[32m✔ {}\x1b[0m", r.message),
                                "system",
                                None,
                                Some(run_token),
                            )
                            .await;
                    } else {
                        let msg = r.error.unwrap_or(r.message);
                        pm_wx
                            .push_log(
                                &sid_wx,
                                format!("\x1b[33m⚠ 自动拉起微信开发者工具失败: {}\x1b[0m", msg),
                                "system",
                                None,
                                Some(run_token),
                            )
                            .await;
                    }
                }
            });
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
            if let Some(initial_port) = target_port {
                let already_signaled = pm_fb
                    .procs
                    .read()
                    .await
                    .get(&sid_fb)
                    .map(|p| {
                        p.run_token == run_token
                            && (p.pattern_matched || p.default_ready_matched || p.compile_ready_matched)
                    })
                    .unwrap_or(false);
                if !already_signaled {
                    tokio::select! {
                        _ = tokio::time::sleep(std::time::Duration::from_millis(250)) => {}
                        _ = probe_wake_fb.notified() => {}
                    }
                }
                let mut empty_owner_grace_checks = 0u32;
                let mut loop_count = 0u32;
                loop {
                    loop_count = loop_count.wrapping_add(1);
                    let proc_snap = {
                        let procs = pm_fb.procs.read().await;
                        procs
                            .get(&sid_fb)
                            .filter(|p| p.run_token == run_token && !p.stopping)
                            .map(|p| {
                                (
                                    p.target_port.unwrap_or(initial_port),
                                    p.configured_port.unwrap_or(initial_port),
                                    p.tracked_pids.iter().copied().collect::<Vec<u32>>(),
                                    p.was_port_open_before_spawn,
                                    p.default_ready_matched,
                                    p.is_frontend_dev_server,
                                    p.effective_base_path.clone(),
                                )
                            })
                    };
                    let Some((
                        mut active_port,
                        configured_base,
                        seed_pids,
                        was_open_before,
                        default_matched,
                        is_fe_dev,
                        eff_bp,
                    )) = proc_snap
                    else {
                        break;
                    };
                    let still_starting = pm_fb
                        .runtimes
                        .read()
                        .await
                        .get(&sid_fb)
                        .map(|rt| rt.status == ServiceRuntimeStatus::Starting)
                        .unwrap_or(false);
                    if !still_starting {
                        break;
                    }

                    let mut tcp_open = probe_tcp_port(active_port).await;
                    let mut port_owned = false;
                    let mut pid_verified = false;
                    let mut adopted_shift: Option<u16> = None;
                    let mut foreign_owners: Vec<u32> = Vec::new();
                    let mut expanded_pids: Vec<u32> = Vec::new();

                    if tcp_open || loop_count % 2 == 0 {
                        let ownership =
                            verify_service_port_ownership(active_port, &seed_pids).await;
                        expanded_pids = ownership.expanded_pids;
                        if !ownership.available {
                            port_owned = tcp_open && (!was_open_before || default_matched);
                        } else if ownership.owned_by_service {
                            port_owned = tcp_open;
                            pid_verified = tcp_open;
                        } else {
                            let has_foreign_owner = !ownership.owner_pids.is_empty();
                            if has_foreign_owner {
                                port_owned = false;
                                foreign_owners = ownership.owner_pids;
                            } else if tcp_open {
                                empty_owner_grace_checks += 1;
                                if !was_open_before && empty_owner_grace_checks >= 2 {
                                    port_owned = true;
                                }
                            }
                            if is_fe_dev && has_foreign_owner {
                                if let Some(shifted) = pick_shifted_port_candidate(
                                    configured_base,
                                    &ownership.service_listening_ports,
                                ) {
                                    if shifted != active_port && probe_tcp_port(shifted).await {
                                        active_port = shifted;
                                        adopted_shift = Some(shifted);
                                        foreign_owners.clear();
                                        tcp_open = true;
                                        port_owned = true;
                                        pid_verified = true;
                                    }
                                }
                            }
                        }
                    }

                    let port_listening = tcp_open && port_owned;
                    let readiness_gate = {
                        let mut procs = pm_fb.procs.write().await;
                        if let Some(p) = procs.get_mut(&sid_fb) {
                            if p.run_token == run_token && !p.stopping {
                                for ep in expanded_pids {
                                    p.tracked_pids.insert(ep);
                                }
                                if let Some(sh) = adopted_shift {
                                    p.target_port = Some(sh);
                                }
                                p.foreign_port_owner_pids = foreign_owners;
                                p.port_listening = port_listening;
                                if port_listening {
                                    if p.is_frontend_dev_server {
                                        let log_ready = if p.explicit_ready_re.is_some() {
                                            p.pattern_matched
                                        } else {
                                            p.compile_ready_matched
                                        };
                                        Some((true, log_ready, p.effective_base_path.clone()))
                                    } else {
                                        let can_tcp = if p.explicit_ready_re.is_some() {
                                            p.pattern_matched
                                        } else {
                                            pid_verified
                                                || !p.was_port_open_before_spawn
                                                || p.default_ready_matched
                                        };
                                        Some((false, can_tcp, p.effective_base_path.clone()))
                                    }
                                } else {
                                    None
                                }
                            } else {
                                None
                            }
                        } else {
                            None
                        }
                    };

                    if pid_verified || adopted_shift.is_some() {
                        let mut rts = pm_fb.runtimes.write().await;
                        if let Some(cur) = rts.get_mut(&sid_fb) {
                            if cur.port_pid_verified != Some(true)
                                || cur.actual_port != Some(active_port)
                            {
                                cur.actual_port = Some(active_port);
                                cur.detected_port = Some(active_port);
                                cur.port_pid_verified = Some(true);
                                if adopted_shift.is_some() || cur.entry_url.is_none() {
                                    cur.entry_url = Some(build_entry_url(
                                        active_port,
                                        eff_bp.as_deref(),
                                        "127.0.0.1",
                                    ));
                                }
                                pm_fb.broadcast(&WsServerMessage::Status {
                                    runtime: cur.clone(),
                                });
                            }
                        }
                    }

                    if let Some((fe_mode, gate_ok, cur_bp)) = readiness_gate {
                        if fe_mode && gate_ok && is_fe_dev {
                            let probe_url = {
                                let rts = pm_fb.runtimes.read().await;
                                rts.get(&sid_fb)
                                    .and_then(|r| r.entry_url.clone())
                                    .unwrap_or_else(|| {
                                        build_entry_url(
                                            active_port,
                                            cur_bp.as_deref(),
                                            "127.0.0.1",
                                        )
                                    })
                            };
                            let http_res =
                                probe_frontend_dev_server_http_ready(&probe_url, 2500).await;
                            if http_res.ready {
                                {
                                    let mut procs = pm_fb.procs.write().await;
                                    if let Some(p) = procs.get_mut(&sid_fb) {
                                        if p.run_token == run_token {
                                            p.last_http_probe_reason = None;
                                        }
                                    }
                                }
                                if let Some(dur_ms) = pm_fb
                                    .mark_service_ready(
                                        &sid_fb,
                                        run_token,
                                        ServiceReadinessMethod::Http,
                                        Some(active_port),
                                    )
                                    .await
                                {
                                    pm_fb
                                        .push_log(
                                            &sid_fb,
                                            format!(
                                                "\x1b[32m✓ 前端入口 {} 编译完成且 HTTP 探活通过 (HTTP {})，服务就绪（启动耗时 {:.1}s）\x1b[0m",
                                                probe_url,
                                                http_res.status.unwrap_or(200),
                                                dur_ms as f64 / 1000.0
                                            ),
                                            "system",
                                            None,
                                            Some(run_token),
                                        )
                                        .await;
                                }
                                break;
                            } else {
                                let mut procs = pm_fb.procs.write().await;
                                if let Some(p) = procs.get_mut(&sid_fb) {
                                    if p.run_token == run_token {
                                        p.last_http_probe_reason = http_res.reason;
                                    }
                                }
                            }
                        } else if !fe_mode && gate_ok {
                            if has_explicit_ready_re && !probe_tcp_port(active_port).await {
                                let mut procs = pm_fb.procs.write().await;
                                if let Some(p) = procs.get_mut(&sid_fb) {
                                    if p.run_token == run_token {
                                        p.port_listening = false;
                                    }
                                }
                                tokio::time::sleep(std::time::Duration::from_millis(250)).await;
                                continue;
                            }
                            if let Some(dur_ms) = pm_fb
                                .mark_service_ready(
                                    &sid_fb,
                                    run_token,
                                    ServiceReadinessMethod::Tcp,
                                    Some(active_port),
                                )
                                .await
                            {
                                let pid_tag = if pid_verified { " (PID 已核验)" } else { "" };
                                pm_fb
                                    .push_log(
                                        &sid_fb,
                                        format!(
                                            "\x1b[32m✓ TCP 端口 :{}{} 探活已连通，服务就绪（启动耗时 {:.1}s）\x1b[0m",
                                            active_port,
                                            pid_tag,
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
                    }

                    tokio::select! {
                        _ = tokio::time::sleep(std::time::Duration::from_millis(350)) => {}
                        _ = probe_wake_fb.notified() => {}
                    }
                }
            } else if let Some(ref mp_dir) = mp_output_dir {
                // Fallback disk watcher for mini-program builds in case a custom compiler emits non-standard logs
                let app_json = mp_dir.join("app.json");
                loop {
                    let keep_watching = {
                        let procs = pm_fb.procs.read().await;
                        let ok_p = procs
                            .get(&sid_fb)
                            .is_some_and(|p| p.run_token == run_token && !p.stopping);
                        drop(procs);
                        if !ok_p {
                            false
                        } else {
                            pm_fb
                                .runtimes
                                .read()
                                .await
                                .get(&sid_fb)
                                .is_some_and(|r| r.status == ServiceRuntimeStatus::Starting)
                        }
                    };
                    if !keep_watching {
                        break;
                    }
                    if let Ok(meta) = std::fs::metadata(&app_json) {
                        let updated = match (pre_spawn_app_json_mtime, meta.modified().ok()) {
                            (None, _) => true,
                            (Some(prev), Some(curr)) => curr > prev,
                            _ => false,
                        };
                        if updated {
                            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                            if pm_fb
                                .mark_service_ready(
                                    &sid_fb,
                                    run_token,
                                    ServiceReadinessMethod::Regex,
                                    None,
                                )
                                .await
                                .is_some()
                            {
                                pm_fb
                                    .push_log(
                                        &sid_fb,
                                        format!(
                                            "\x1b[32m✓ 检测到小程序产物 ({}) 已更新，编译就绪\x1b[0m",
                                            app_json.to_string_lossy()
                                        ),
                                        "system",
                                        None,
                                        Some(run_token),
                                    )
                                    .await;
                            }
                            break;
                        }
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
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
                let mut lines = LogLineReader::default();
                while let Some(line) = lines.next(&mut reader).await {
                    pm_out.push_log(&sid, line, "stdout", rpat.as_deref(), Some(run_token)).await;
                }
            })
        });

        let stderr_task = child.stderr.take().map(|stderr| {
            let pm_err = Arc::clone(self);
            let sid = service.id.clone();
            let rpat = service.ready_pattern.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(stderr);
                let mut lines = LogLineReader::default();
                while let Some(line) = lines.next(&mut reader).await {
                    pm_err.push_log(&sid, line, "stderr", rpat.as_deref(), Some(run_token)).await;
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
                            rt.actual_port = Some(port);
                            rt.detected_port = Some(port);
                            let url = format!("http://127.0.0.1:{port}/");
                            if rt.entry_url.is_none() {
                                rt.entry_url = Some(url.clone());
                            }
                            if !rt.detected_urls.contains(&url) {
                                rt.detected_urls.push(url);
                            }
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
                            p.foreign_port_owner_pids.clone(),
                            p.explicit_ready_pattern.clone(),
                            p.pattern_matched,
                            p.is_frontend_dev_server,
                            p.compile_ready_matched,
                            p.last_http_probe_reason.clone(),
                        )
                    })
            };
            if let Some((
                method,
                target_port,
                port_listening,
                foreign_pids,
                explicit_pat,
                pattern_matched,
                is_fe_dev,
                compile_ready,
                last_http_reason,
            )) = pending_state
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
                                if !foreign_pids.is_empty() {
                                    let pids_str = foreign_pids
                                        .iter()
                                        .map(|x| x.to_string())
                                        .collect::<Vec<_>>()
                                        .join(", ");
                                    missing.push(format!(
                                        "端口 :{} 已被其它进程 (PID: {}) 占用，当前服务尚未绑定端口",
                                        port, pids_str
                                    ));
                                } else {
                                    missing.push(format!("TCP 端口 :{} 尚未监听", port));
                                }
                            }
                        }
                        if let Some(pat) = explicit_pat {
                            if !pattern_matched {
                                missing.push(format!("就绪日志正则 /{}/ 未匹配", pat));
                            }
                        } else if is_fe_dev && !compile_ready {
                            missing.push(
                                "前端编译完成日志 (Compiled successfully / App running at / ready in) 尚未出现"
                                    .to_string(),
                            );
                        } else if is_fe_dev {
                            if let Some(reason) = last_http_reason {
                                missing.push(format!("前端入口 HTTP 探活未通过 ({})", reason));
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

    #[test]
    fn incidental_urls_are_not_listener_hints() {
        let ep1 = extract_startup_endpoint_info("Metrics listening on http://127.0.0.1:9001");
        assert_eq!(ep1.urls.len(), 1);
        assert_eq!(ep1.port, None);
        assert_eq!(extract_startup_endpoint_info("Docs: http://localhost:9002").port, None);
        assert_eq!(extract_startup_endpoint_info("Local: http://localhost:9003").port, Some(9003));
    }

    #[tokio::test]
    async fn giant_pipe_line_is_bounded_and_the_next_line_survives() {
        let input = format!("{}🙂{}\r\nnext\nlast", "a".repeat(DEFAULT_MAX_LOG_ENTRY_BYTES / 2 - 1), "x".repeat(2_000_000));
        let mut reader = input.as_bytes();
        let mut lines = LogLineReader::default();
        let first = lines.next(&mut reader).await.unwrap();
        assert!(first.ends_with("... [truncated]"));
        assert!(!first.contains('�'));
        assert!(reader.len() > 1_000_000);
        assert_eq!(lines.next(&mut reader).await.as_deref(), Some("next"));
        assert_eq!(lines.next(&mut reader).await.as_deref(), Some("last"));
        assert_eq!(lines.next(&mut reader).await, None);
        assert!(lines.buf.capacity() <= DEFAULT_MAX_LOG_ENTRY_BYTES + 2);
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
}
