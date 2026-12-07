use crate::models::{now_ms, ManagedMcpServer};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::{Mutex, RwLock};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpUpstreamToolInfo {
    pub name: String,
    pub exposed_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_schema: Option<Value>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpUpstreamServerStatus {
    pub server_id: String,
    pub server_name: String,
    pub prefix: String,
    pub state: String,
    pub tools: Vec<McpUpstreamToolInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_checked_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub fn sanitize_mcp_prefix(name: &str) -> String {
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
        "mcp".to_string()
    } else {
        trimmed
    }
}

fn server_fingerprint(s: &ManagedMcpServer) -> String {
    json!({
        "name": s.name,
        "transport": s.transport,
        "command": s.command,
        "args": s.args,
        "env": s.env,
        "url": s.url,
        "headers": s.headers,
    })
    .to_string()
}

fn is_self_gateway_url(raw_url: Option<&str>, self_port: u16) -> bool {
    let Some(raw) = raw_url.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    let Ok(parsed) = reqwest::Url::parse(raw) else {
        return false;
    };
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    let port = parsed.port_or_known_default().unwrap_or(0);
    let path = parsed.path().trim_end_matches('/');
    (host == "127.0.0.1" || host == "localhost" || host == "::1")
        && port == self_port
        && path == "/mcp"
}

fn kill_child_tree(pid: Option<u32>) {
    let Some(p) = pid else {
        return;
    };
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = std::process::Command::new("taskkill")
            .args(["/PID", &p.to_string(), "/T", "/F"])
            .creation_flags(0x08000000)
            .output();
    }
    #[cfg(not(windows))]
    {
        let _ = std::process::Command::new("kill")
            .args(["-TERM", &p.to_string()])
            .output();
    }
}

struct StdioProc {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    next_id: u64,
    initialized: bool,
}

impl StdioProc {
    fn kill_and_drop(&mut self) {
        let pid = self.child.id();
        let _ = self.child.start_kill();
        kill_child_tree(pid);
    }
}

struct HttpSession {
    client: reqwest::Client,
    session_id: Option<String>,
    initialized: bool,
    next_id: u64,
}

struct PoolEntry {
    fingerprint: String,
    stdio: Arc<Mutex<Option<StdioProc>>>,
    http: Arc<Mutex<HttpSession>>,
    status: McpUpstreamServerStatus,
}

pub struct McpGateway {
    pool: RwLock<HashMap<String, Arc<RwLock<PoolEntry>>>>,
}

fn spawn_stdio_proc(srv: &ManagedMcpServer) -> Result<StdioProc, String> {
    let cmd_str = srv
        .command
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Stdio MCP 缺少 command 配置".to_string())?;
    let args = srv.args.clone().unwrap_or_default();

    let mut command = {
        #[cfg(windows)]
        {
            if cmd_str.to_ascii_lowercase().ends_with(".exe") {
                let mut c = Command::new(cmd_str);
                c.args(&args);
                c
            } else {
                let mut c = Command::new("cmd.exe");
                c.arg("/d").arg("/s").arg("/c").arg(cmd_str).args(&args);
                c
            }
        }
        #[cfg(not(windows))]
        {
            let mut c = Command::new(cmd_str);
            c.args(&args);
            c
        }
    };

    #[cfg(windows)]
    {
        command.creation_flags(0x08000000);
    }

    if let Some(ref env_map) = srv.env {
        for (k, v) in env_map {
            if !k.trim().is_empty() {
                command.env(k.trim(), v);
            }
        }
    }

    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

    let mut child = command
        .spawn()
        .map_err(|e| format!("启动上游 MCP 进程失败 ({}): {}", cmd_str, e))?;
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| "无法获取上游 MCP stdin 管道".to_string())?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "无法获取上游 MCP stdout 管道".to_string())?;

    Ok(StdioProc {
        child,
        stdin,
        stdout: BufReader::new(stdout),
        next_id: 1,
        initialized: false,
    })
}

async fn stdio_rpc(
    proc: &mut StdioProc,
    method: &str,
    params: Value,
    timeout_secs: u64,
) -> Result<Value, String> {
    let id = proc.next_id;
    proc.next_id += 1;
    let payload = format!(
        "{}\n",
        json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params
        })
    );
    proc.stdin
        .write_all(payload.as_bytes())
        .await
        .map_err(|e| format!("写入上游 MCP 失败: {}", e))?;
    proc.stdin
        .flush()
        .await
        .map_err(|e| format!("刷新上游 MCP 管道失败: {}", e))?;

    let read_fut = async {
        let mut line = String::new();
        loop {
            line.clear();
            let n = proc
                .stdout
                .read_line(&mut line)
                .await
                .map_err(|e| format!("读取上游 MCP 响应失败: {}", e))?;
            if n == 0 {
                return Err("上游 MCP 进程已提前退出".to_string());
            }
            let trimmed = line.trim();
            if !trimmed.starts_with('{') {
                continue;
            }
            if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
                if val.get("id").and_then(|v| v.as_u64()) == Some(id) {
                    if let Some(err) = val.get("error") {
                        let msg = err
                            .get("message")
                            .and_then(|v| v.as_str())
                            .map(str::to_string)
                            .unwrap_or_else(|| err.to_string());
                        return Err(msg);
                    }
                    return Ok(val.get("result").cloned().unwrap_or_else(|| json!({})));
                }
            }
        }
    };

    tokio::time::timeout(Duration::from_secs(timeout_secs), read_fut)
        .await
        .map_err(|_| format!("调用上游 MCP ({}) 超时 ({}s)", method, timeout_secs))?
}

async fn stdio_notify(proc: &mut StdioProc, method: &str, params: Value) {
    let payload = format!(
        "{}\n",
        json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params
        })
    );
    let _ = proc.stdin.write_all(payload.as_bytes()).await;
    let _ = proc.stdin.flush().await;
}

async fn ensure_stdio_initialized(proc: &mut StdioProc) -> Result<(), String> {
    if proc.initialized {
        return Ok(());
    }
    let _ = stdio_rpc(
        proc,
        "initialize",
        json!({
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": { "name": "ServiceDeck-Gateway", "version": "1.0.0" }
        }),
        25,
    )
    .await?;
    stdio_notify(proc, "notifications/initialized", json!({})).await;
    proc.initialized = true;
    Ok(())
}

fn parse_http_mcp_body(content_type: &str, raw: &str, expected_id: Option<u64>) -> Result<Value, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(json!({}));
    }
    if content_type.to_ascii_lowercase().contains("text/event-stream")
        || trimmed.starts_with("event:")
        || trimmed.starts_with("data:")
    {
        let mut last_obj: Option<Value> = None;
        for line in trimmed.lines() {
            let Some(rest) = line.strip_prefix("data:") else {
                continue;
            };
            let data = rest.trim();
            if data.is_empty() || data == "[DONE]" {
                continue;
            }
            if let Ok(obj) = serde_json::from_str::<Value>(data) {
                if let Some(eid) = expected_id {
                    if obj.get("id").and_then(|v| v.as_u64()) == Some(eid) {
                        return Ok(obj);
                    }
                }
                if obj.get("result").is_some() || obj.get("error").is_some() {
                    last_obj = Some(obj);
                }
            }
        }
        return last_obj.ok_or_else(|| "上游 SSE 响应中未包含有效 JSON-RPC 结果".to_string());
    }
    serde_json::from_str::<Value>(trimmed).map_err(|e| format!("解析上游 JSON 失败: {}", e))
}

async fn http_post_jsonrpc(
    session: &mut HttpSession,
    srv: &ManagedMcpServer,
    body: Value,
    timeout_secs: u64,
) -> Result<Value, String> {
    let url = srv
        .url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "HTTP MCP 缺少 url 配置".to_string())?;

    let mut req = session
        .client
        .post(url)
        .timeout(Duration::from_secs(timeout_secs))
        .header("Content-Type", "application/json")
        .header("Accept", "application/json, text/event-stream");
    if let Some(ref hdrs) = srv.headers {
        for (k, v) in hdrs {
            if !k.trim().is_empty() {
                req = req.header(k.trim(), v.as_str());
            }
        }
    }
    if let Some(ref sid) = session.session_id {
        req = req.header("Mcp-Session-Id", sid.as_str());
    }
    let expected_id = body.get("id").and_then(|v| v.as_u64());
    let resp = req
        .body(body.to_string())
        .send()
        .await
        .map_err(|e| format!("请求上游 HTTP MCP 失败: {}", e))?;

    if let Some(sid) = resp
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
    {
        if !sid.is_empty() {
            session.session_id = Some(sid.to_string());
        }
    }

    let status = resp.status();
    let content_type = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let text = resp
        .text()
        .await
        .map_err(|e| format!("读取上游 HTTP 响应体失败: {}", e))?;

    if !status.is_success() {
        let snippet: String = text.chars().take(240).collect();
        return Err(format!("HTTP {}: {}", status.as_u16(), snippet));
    }
    parse_http_mcp_body(&content_type, &text, expected_id)
}

async fn ensure_http_initialized(session: &mut HttpSession, srv: &ManagedMcpServer) -> Result<(), String> {
    if session.initialized {
        return Ok(());
    }
    let id = session.next_id;
    session.next_id += 1;
    let res = http_post_jsonrpc(
        session,
        srv,
        json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "initialize",
            "params": {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": { "name": "ServiceDeck-Gateway", "version": "1.0.0" }
            }
        }),
        20,
    )
    .await?;
    if let Some(err) = res.get("error") {
        let msg = err
            .get("message")
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .unwrap_or_else(|| err.to_string());
        return Err(msg);
    }
    let _ = http_post_jsonrpc(
        session,
        srv,
        json!({ "jsonrpc": "2.0", "method": "notifications/initialized", "params": {} }),
        8,
    )
    .await;
    session.initialized = true;
    Ok(())
}

async fn http_rpc(
    session: &mut HttpSession,
    srv: &ManagedMcpServer,
    method: &str,
    params: Value,
    timeout_secs: u64,
) -> Result<Value, String> {
    ensure_http_initialized(session, srv).await?;
    let id = session.next_id;
    session.next_id += 1;
    let first = http_post_jsonrpc(
        session,
        srv,
        json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params.clone() }),
        timeout_secs,
    )
    .await;
    let resp = match first {
        Ok(v) => v,
        Err(first_err) => {
            session.initialized = false;
            session.session_id = None;
            if ensure_http_initialized(session, srv).await.is_err() {
                return Err(first_err);
            }
            let retry_id = session.next_id;
            session.next_id += 1;
            http_post_jsonrpc(
                session,
                srv,
                json!({ "jsonrpc": "2.0", "id": retry_id, "method": method, "params": params }),
                timeout_secs,
            )
            .await
            .map_err(|_| first_err)?
        }
    };
    if let Some(err) = resp.get("error") {
        let msg = err
            .get("message")
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .unwrap_or_else(|| err.to_string());
        return Err(msg);
    }
    Ok(resp.get("result").cloned().unwrap_or_else(|| json!({})))
}

fn new_pool_entry(srv: &ManagedMcpServer) -> Arc<RwLock<PoolEntry>> {
    let prefix = sanitize_mcp_prefix(&srv.name);
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new());
    Arc::new(RwLock::new(PoolEntry {
        fingerprint: server_fingerprint(srv),
        stdio: Arc::new(Mutex::new(None)),
        http: Arc::new(Mutex::new(HttpSession {
            client,
            session_id: None,
            initialized: false,
            next_id: 1,
        })),
        status: McpUpstreamServerStatus {
            server_id: srv.id.clone(),
            server_name: srv.name.clone(),
            prefix,
            state: "idle".into(),
            tools: Vec::new(),
            last_checked_at: None,
            latency_ms: None,
            error: None,
        },
    }))
}

async fn drop_entry_resources(entry: &Arc<RwLock<PoolEntry>>) {
    let stdio_lock = { entry.read().await.stdio.clone() };
    let mut guard = stdio_lock.lock().await;
    if let Some(ref mut proc) = *guard {
        proc.kill_and_drop();
    }
    *guard = None;
}

impl McpGateway {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            pool: RwLock::new(HashMap::new()),
        })
    }

    pub async fn reconcile(&self, servers: &[ManagedMcpServer]) {
        let valid_ids: HashSet<&str> = servers.iter().map(|s| s.id.as_str()).collect();
        let mut stale: Vec<Arc<RwLock<PoolEntry>>> = Vec::new();
        {
            let mut map = self.pool.write().await;
            let to_remove: Vec<String> = map
                .keys()
                .filter(|k| !valid_ids.contains(k.as_str()))
                .cloned()
                .collect();
            for id in to_remove {
                if let Some(e) = map.remove(&id) {
                    stale.push(e);
                }
            }
            for srv in servers {
                let fp = server_fingerprint(srv);
                let needs_drop = if let Some(existing) = map.get(&srv.id) {
                    let g = existing.read().await;
                    !srv.enabled || g.fingerprint != fp
                } else {
                    false
                };
                if needs_drop {
                    if let Some(e) = map.remove(&srv.id) {
                        stale.push(e);
                    }
                }
            }
        }
        for e in stale {
            drop_entry_resources(&e).await;
        }
    }

    pub async fn get_statuses(
        &self,
        servers: &[ManagedMcpServer],
    ) -> HashMap<String, McpUpstreamServerStatus> {
        self.reconcile(servers).await;
        let map = self.pool.read().await;
        let mut out = HashMap::new();
        for srv in servers {
            let prefix = sanitize_mcp_prefix(&srv.name);
            if !srv.enabled {
                out.insert(
                    srv.id.clone(),
                    McpUpstreamServerStatus {
                        server_id: srv.id.clone(),
                        server_name: srv.name.clone(),
                        prefix,
                        state: "disabled".into(),
                        tools: Vec::new(),
                        last_checked_at: None,
                        latency_ms: None,
                        error: None,
                    },
                );
                continue;
            }
            if let Some(entry) = map.get(&srv.id) {
                out.insert(srv.id.clone(), entry.read().await.status.clone());
            } else {
                out.insert(
                    srv.id.clone(),
                    McpUpstreamServerStatus {
                        server_id: srv.id.clone(),
                        server_name: srv.name.clone(),
                        prefix,
                        state: "idle".into(),
                        tools: Vec::new(),
                        last_checked_at: None,
                        latency_ms: None,
                        error: None,
                    },
                );
            }
        }
        out
    }

    async fn get_or_create_entry(&self, srv: &ManagedMcpServer) -> Arc<RwLock<PoolEntry>> {
        let fp = server_fingerprint(srv);
        let mut stale: Option<Arc<RwLock<PoolEntry>>> = None;
        let entry = {
            let mut map = self.pool.write().await;
            let reuse = if let Some(existing) = map.get(&srv.id) {
                existing.read().await.fingerprint == fp
            } else {
                false
            };
            if reuse {
                map.get(&srv.id).unwrap().clone()
            } else {
                if let Some(old) = map.remove(&srv.id) {
                    stale = Some(old);
                }
                let created = new_pool_entry(srv);
                map.insert(srv.id.clone(), created.clone());
                created
            }
        };
        if let Some(old) = stale {
            drop_entry_resources(&old).await;
        }
        entry
    }

    pub async fn refresh_server(
        &self,
        srv: &ManagedMcpServer,
        self_port: u16,
        force_reconnect: bool,
    ) -> McpUpstreamServerStatus {
        let prefix = sanitize_mcp_prefix(&srv.name);
        if !srv.enabled {
            let removed = { self.pool.write().await.remove(&srv.id) };
            if let Some(old) = removed {
                drop_entry_resources(&old).await;
            }
            return McpUpstreamServerStatus {
                server_id: srv.id.clone(),
                server_name: srv.name.clone(),
                prefix,
                state: "disabled".into(),
                tools: Vec::new(),
                last_checked_at: None,
                latency_ms: None,
                error: None,
            };
        }

        if srv.transport == "http" && is_self_gateway_url(srv.url.as_deref(), self_port) {
            let entry = self.get_or_create_entry(srv).await;
            let err_status = McpUpstreamServerStatus {
                server_id: srv.id.clone(),
                server_name: srv.name.clone(),
                prefix,
                state: "error".into(),
                tools: Vec::new(),
                last_checked_at: Some(now_ms()),
                latency_ms: Some(0),
                error: Some("检测到循环引用：不能把 ServiceDeck 自身网关地址添加为上游 MCP".into()),
            };
            entry.write().await.status = err_status.clone();
            return err_status;
        }

        if force_reconnect {
            let removed = { self.pool.write().await.remove(&srv.id) };
            if let Some(old) = removed {
                drop_entry_resources(&old).await;
            }
        }

        let entry = self.get_or_create_entry(srv).await;
        let started = now_ms();
        {
            let mut g = entry.write().await;
            g.status.state = "connecting".into();
            g.status.error = None;
        }

        let res: Result<Value, String> = if srv.transport == "http" {
            let http_lock = { entry.read().await.http.clone() };
            let mut guard = http_lock.lock().await;
            http_rpc(&mut guard, srv, "tools/list", json!({}), 25).await
        } else {
            let stdio_lock = { entry.read().await.stdio.clone() };
            let mut guard = stdio_lock.lock().await;
            if guard.is_none() {
                match spawn_stdio_proc(srv) {
                    Ok(p) => *guard = Some(p),
                    Err(e) => {
                        let status = McpUpstreamServerStatus {
                            server_id: srv.id.clone(),
                            server_name: srv.name.clone(),
                            prefix,
                            state: "error".into(),
                            tools: Vec::new(),
                            last_checked_at: Some(now_ms()),
                            latency_ms: Some(now_ms().saturating_sub(started)),
                            error: Some(e),
                        };
                        entry.write().await.status = status.clone();
                        return status;
                    }
                }
            }
            let proc = guard.as_mut().unwrap();
            match ensure_stdio_initialized(proc).await {
                Ok(()) => stdio_rpc(proc, "tools/list", json!({}), 25).await,
                Err(e) => Err(e),
            }
        };

        let elapsed = now_ms().saturating_sub(started);
        match res {
            Ok(val) => {
                let tools: Vec<McpUpstreamToolInfo> = val
                    .get("tools")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|t| {
                                let name = t.get("name")?.as_str()?.trim();
                                if name.is_empty() {
                                    return None;
                                }
                                Some(McpUpstreamToolInfo {
                                    name: name.to_string(),
                                    exposed_name: format!("{}__{}", prefix, name),
                                    description: t
                                        .get("description")
                                        .and_then(|v| v.as_str())
                                        .map(str::to_string),
                                    input_schema: t
                                        .get("inputSchema")
                                        .cloned()
                                        .or_else(|| Some(json!({ "type": "object", "properties": {} }))),
                                })
                            })
                            .collect()
                    })
                    .unwrap_or_default();

                let status = McpUpstreamServerStatus {
                    server_id: srv.id.clone(),
                    server_name: srv.name.clone(),
                    prefix,
                    state: "connected".into(),
                    tools,
                    last_checked_at: Some(now_ms()),
                    latency_ms: Some(elapsed),
                    error: None,
                };
                entry.write().await.status = status.clone();
                status
            }
            Err(err) => {
                drop_entry_resources(&entry).await;
                let status = McpUpstreamServerStatus {
                    server_id: srv.id.clone(),
                    server_name: srv.name.clone(),
                    prefix,
                    state: "error".into(),
                    tools: Vec::new(),
                    last_checked_at: Some(now_ms()),
                    latency_ms: Some(elapsed),
                    error: Some(err),
                };
                entry.write().await.status = status.clone();
                status
            }
        }
    }

    pub async fn refresh_all(
        self: &Arc<Self>,
        servers: &[ManagedMcpServer],
        self_port: u16,
        force_reconnect: bool,
    ) -> HashMap<String, McpUpstreamServerStatus> {
        self.reconcile(servers).await;
        let mut handles = Vec::new();
        for srv in servers.iter().filter(|s| s.enabled).cloned() {
            let gw = Arc::clone(self);
            handles.push(tokio::spawn(async move {
                gw.refresh_server(&srv, self_port, force_reconnect).await
            }));
        }
        for h in handles {
            let _ = h.await;
        }
        self.get_statuses(servers).await
    }

    pub async fn list_aggregated_tool_defs(
        self: &Arc<Self>,
        servers: &[ManagedMcpServer],
        self_port: u16,
    ) -> Vec<Value> {
        self.reconcile(servers).await;
        let mut to_probe = Vec::new();
        {
            let map = self.pool.read().await;
            for srv in servers.iter().filter(|s| s.enabled) {
                let needs_probe = match map.get(&srv.id) {
                    Some(e) => e.read().await.status.state == "idle",
                    None => true,
                };
                if needs_probe {
                    to_probe.push(srv.clone());
                }
            }
        }
        if !to_probe.is_empty() {
            let mut handles = Vec::new();
            for srv in to_probe {
                let gw = Arc::clone(self);
                handles.push(tokio::spawn(async move {
                    gw.refresh_server(&srv, self_port, false).await
                }));
            }
            for h in handles {
                let _ = h.await;
            }
        }

        let map = self.pool.read().await;
        let mut out = Vec::new();
        for srv in servers.iter().filter(|s| s.enabled) {
            if let Some(entry) = map.get(&srv.id) {
                let g = entry.read().await;
                if g.status.state != "connected" {
                    continue;
                }
                for tool in &g.status.tools {
                    out.push(json!({
                        "name": tool.exposed_name,
                        "description": format!("[{}] {}", srv.name, tool.description.as_deref().unwrap_or(&tool.name)),
                        "inputSchema": tool.input_schema.clone().unwrap_or_else(|| json!({ "type": "object", "properties": {} })),
                    }));
                }
            }
        }
        out
    }

    pub fn find_upstream_target<'a>(
        servers: &'a [ManagedMcpServer],
        exposed_tool_name: &str,
    ) -> Option<(&'a ManagedMcpServer, String)> {
        let (prefix, orig_name) = exposed_tool_name.split_once("__")?;
        if prefix.is_empty() || orig_name.is_empty() {
            return None;
        }
        for srv in servers {
            if !srv.enabled {
                continue;
            }
            if sanitize_mcp_prefix(&srv.name) == prefix {
                return Some((srv, orig_name.to_string()));
            }
        }
        None
    }

    pub async fn call_upstream_tool(
        &self,
        servers: &[ManagedMcpServer],
        exposed_tool_name: &str,
        args: &Value,
        self_port: u16,
    ) -> Result<Value, String> {
        let Some((srv, orig_name)) = Self::find_upstream_target(servers, exposed_tool_name) else {
            return Err(format!("未找到已启用的上游 MCP 工具: {}", exposed_tool_name));
        };
        if srv.transport == "http" && is_self_gateway_url(srv.url.as_deref(), self_port) {
            return Err("检测到循环引用：不能把 ServiceDeck 自身网关地址添加为上游 MCP".into());
        }

        let entry = self.get_or_create_entry(srv).await;
        let res = if srv.transport == "http" {
            let http_lock = { entry.read().await.http.clone() };
            let mut guard = http_lock.lock().await;
            http_rpc(
                &mut guard,
                srv,
                "tools/call",
                json!({ "name": orig_name, "arguments": args }),
                60,
            )
            .await
        } else {
            let stdio_lock = { entry.read().await.stdio.clone() };
            let mut guard = stdio_lock.lock().await;
            if guard.is_none() {
                *guard = Some(spawn_stdio_proc(srv)?);
            }
            let proc = guard.as_mut().unwrap();
            if let Err(e) = ensure_stdio_initialized(proc).await {
                proc.kill_and_drop();
                *guard = None;
                return Err(e);
            }
            match stdio_rpc(
                proc,
                "tools/call",
                json!({ "name": orig_name, "arguments": args }),
                60,
            )
            .await
            {
                Ok(v) => Ok(v),
                Err(e) => {
                    proc.kill_and_drop();
                    *guard = None;
                    Err(e)
                }
            }
        }?;

        if res.get("content").and_then(|v| v.as_array()).is_some() {
            return Ok(res);
        }
        let text = match res {
            Value::String(s) => s,
            other => serde_json::to_string_pretty(&other).unwrap_or_default(),
        };
        Ok(json!({
            "content": [{ "type": "text", "text": text }]
        }))
    }

    pub async fn shutdown_all(&self) {
        let entries: Vec<Arc<RwLock<PoolEntry>>> = {
            let mut map = self.pool.write().await;
            map.drain().map(|(_, v)| v).collect()
        };
        for e in entries {
            drop_entry_resources(&e).await;
        }
    }
}
