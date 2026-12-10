use crate::models::{now_ms, ManagedMcpServer};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub suggestion: Option<String>,
}

const QUERY_TOOL_GUIDANCE: &str =
    "Use describe_table if column names are unknown.";

fn is_tool_execution_rpc_error(code: Option<i64>) -> bool {
    matches!(code, Some(-32602 | -32603))
}

fn format_exposed_tool_description(server_name: &str, tool: &McpUpstreamToolInfo, has_describe_table: bool) -> String {
    let base = tool
        .description
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(tool.name.trim());
    let with_prefix = format!("[{}] {}", server_name, base);
    if tool.name.trim().eq_ignore_ascii_case("query")
        && has_describe_table
        && base.split(|c: char| !c.is_ascii_alphanumeric() && c != '_').any(|w| w.eq_ignore_ascii_case("sql"))
        && !base.contains("describe_table")
    {
        format!("{} {}", with_prefix, QUERY_TOOL_GUIDANCE)
    } else {
        with_prefix
    }
}

struct GatewayErr {
    message: String,
    detail: Option<String>,
    suggestion: Option<String>,
    rpc_code: Option<i64>,
}

impl GatewayErr {
    fn simple(msg: impl Into<String>) -> Self {
        Self {
            message: msg.into(),
            detail: None,
            suggestion: None,
            rpc_code: None,
        }
    }

    fn tool_rpc(code: i64, msg: impl Into<String>) -> Self {
        Self {
            message: msg.into(),
            detail: None,
            suggestion: None,
            rpc_code: Some(code),
        }
    }
}

fn decode_line_bytes(bytes: &[u8]) -> String {
    let trimmed = bytes
        .strip_suffix(b"\r\n")
        .or_else(|| bytes.strip_suffix(b"\n"))
        .unwrap_or(bytes);
    if let Ok(s) = std::str::from_utf8(trimmed) {
        return s.to_string();
    }
    let (cow, _, _) = encoding_rs::GB18030.decode(trimmed);
    cow.into_owned()
}

fn suggest_mcp_fix(srv: &ManagedMcpServer, combined: &str) -> Option<String> {
    let lower = combined.to_ascii_lowercase();
    let cmd_lower = srv
        .command
        .as_deref()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();

    let not_found_cmd = combined.contains("不是内部或外部命令")
        || lower.contains("is not recognized")
        || lower.contains("command not found")
        || lower.contains("os error 2")
        || lower.contains("enoent");

    if not_found_cmd && (lower.contains("uvx") || cmd_lower == "uvx") {
        return Some(
            "本机未安装 uv / uvx：请先安装 Python uv（或在 PowerShell 执行 irm https://astral.sh/uv/install.ps1 | iex），或改用 npx 版本的 MCP。"
                .into(),
        );
    }
    if not_found_cmd && (lower.contains("npx") || lower.contains("node") || cmd_lower == "npx") {
        return Some(
            "系统 PATH 中未找到 Node.js / npx：请确认已安装 Node.js 并将目录加入系统 PATH，或把 command 改为 npx.cmd 的完整路径。"
                .into(),
        );
    }
    if not_found_cmd && (lower.contains("docker") || cmd_lower == "docker") {
        return Some("未检测到 Docker 命令或 Docker Desktop 未启动，请先启动 Docker Desktop。".into());
    }
    if lower.contains("e404") || lower.contains("404 not found - get https://registry") {
        return Some(
            "npm 仓库中找不到该包名（404）：请点击「编辑」核对 args 中的 npm 包名是否拼写正确。"
                .into(),
        );
    }
    if lower.contains("access denied")
        || lower.contains("authentication failed")
        || lower.contains("password authentication")
        || lower.contains("login failed for user")
        || lower.contains("invalid dsn")
        || lower.contains("unknown database")
    {
        return Some(
            "数据库连接或鉴权失败：请点击「编辑」检查 DSN 连接串或数据库账号、密码、库名环境变量是否正确。"
                .into(),
        );
    }
    if lower.contains("econnrefused")
        || lower.contains("actively refused")
        || lower.contains("connection refused")
        || combined.contains("积极拒绝")
    {
        if srv.transport == "http" {
            return Some(
                "目标 HTTP MCP 端口拒绝连接：请确认远程/本地 MCP 服务已启动且 URL 端口正确。"
                    .into(),
            );
        }
        return Some(
            "连接被拒绝（ECONNREFUSED）：请确认该 MCP 依赖的本地服务（如 MySQL / PostgreSQL / Redis / Docker）已经启动。"
                .into(),
        );
    }
    if lower.contains("http 401")
        || lower.contains("http 403")
        || lower.contains("unauthorized")
        || lower.contains("forbidden")
    {
        return Some(
            "远程 MCP 鉴权失败（HTTP 401/403）：请点击「编辑」检查 Authorization / API Key 请求头是否填写正确且未过期。"
                .into(),
        );
    }
    if lower.contains("http 404") || lower.contains("http 405") {
        return Some(
            "远程 MCP 接口返回 404/405：请核对 URL 路径是否正确（常见后缀为 /mcp 或 /sse）。"
                .into(),
        );
    }
    if lower.contains("missing required")
        || lower.contains("api_key")
        || lower.contains("token is required")
        || lower.contains("must be set")
    {
        return Some(
            "缺少必填的环境变量或启动参数：请点击「编辑」补全对应 API Key / Token 或 args 参数。"
                .into(),
        );
    }
    if combined.contains("超时")
        || lower.contains("timed out")
        || lower.contains("timeout")
        || lower.contains("etimedout")
    {
        if srv.transport == "http" {
            return Some(
                "请求远程 MCP 超时：请检查网络连通性、代理设置或目标服务响应状态。".into(),
            );
        }
        return Some(
            "启动或首次拉取依赖超时：npx / uvx 首次下载包可能较慢，请稍后重试「测试」，或先在命令行手动运行一次该命令查看下载/代理情况。"
                .into(),
        );
    }
    if lower.contains("dns") || lower.contains("enotfound") || lower.contains("failed to lookup") {
        return Some("域名解析失败（DNS）：请检查 URL 域名拼写以及本机网络 / 代理配置。".into());
    }
    if lower.contains("certificate") || lower.contains("tls") || lower.contains("ssl") {
        return Some(
            "HTTPS/TLS 证书校验失败：请检查目标地址证书是否有效或公司代理是否拦截了 HTTPS。"
                .into(),
        );
    }
    None
}

fn pick_key_error_line(stderr_lines: &[String], stdout_noise: &[String]) -> Option<String> {
    for line in stderr_lines.iter().chain(stdout_noise.iter()).rev() {
        let lower = line.to_ascii_lowercase();
        if lower.contains("error")
            || lower.contains("err!")
            || lower.contains("exception")
            || lower.contains("failed")
            || lower.contains("denied")
            || lower.contains("refused")
            || lower.contains("not found")
            || lower.contains("not recognized")
            || line.contains("不是内部或外部命令")
            || lower.contains("unauthorized")
            || lower.contains("invalid")
            || lower.contains("missing")
        {
            return Some(line.clone());
        }
    }
    stderr_lines
        .last()
        .or_else(|| stdout_noise.last())
        .cloned()
}

fn build_stdio_error(
    srv: &ManagedMcpServer,
    headline: &str,
    stderr_lines: &[String],
    stdout_noise: &[String],
    exit_info: Option<&str>,
) -> GatewayErr {
    let mut cmd_parts = Vec::new();
    if let Some(c) = srv.command.as_deref() {
        cmd_parts.push(c.to_string());
    }
    if let Some(ref args) = srv.args {
        cmd_parts.extend(args.iter().cloned());
    }
    let cmd_display = cmd_parts.join(" ");

    let key_line = pick_key_error_line(stderr_lines, stdout_noise);
    let full_headline = match key_line {
        Some(ref kl) if !headline.contains(kl.as_str()) => {
            let short: String = kl.chars().take(220).collect();
            format!("{}: {}", headline, short)
        }
        _ => headline.to_string(),
    };

    let mut sections = vec![format!("启动命令: {}", cmd_display)];
    if let Some(ei) = exit_info {
        sections.push(format!("进程状态: {}", ei));
    }
    if !stderr_lines.is_empty() {
        sections.push(format!(
            "--- stderr 输出 ({} 行) ---\n{}",
            stderr_lines.len(),
            stderr_lines.join("\n")
        ));
    }
    if !stdout_noise.is_empty() {
        sections.push(format!(
            "--- 非 JSON stdout 输出 ({} 行) ---\n{}",
            stdout_noise.len(),
            stdout_noise.join("\n")
        ));
    }
    if stderr_lines.is_empty() && stdout_noise.is_empty() {
        sections.push(
            "（进程未输出任何 stderr / stdout 日志，可能是命令无响应或被安全软件/网络拦截）".into(),
        );
    }
    let detail = sections.join("\n");
    let suggestion = suggest_mcp_fix(srv, &format!("{}\n{}", full_headline, detail));
    GatewayErr {
        message: full_headline,
        detail: Some(detail),
        suggestion,
        rpc_code: None,
    }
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
    stderr_lines: Arc<Mutex<VecDeque<String>>>,
    stdout_noise: VecDeque<String>,
    next_id: u64,
    initialized: bool,
}

impl StdioProc {
    fn kill_and_drop(&mut self) {
        let pid = self.child.id();
        let _ = self.child.start_kill();
        kill_child_tree(pid);
    }

    async fn snapshot_stderr(&self) -> Vec<String> {
        self.stderr_lines.lock().await.iter().cloned().collect()
    }

    fn snapshot_stdout_noise(&self) -> Vec<String> {
        self.stdout_noise.iter().cloned().collect()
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

fn spawn_stdio_proc(srv: &ManagedMcpServer) -> Result<StdioProc, GatewayErr> {
    let cmd_str = srv
        .command
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| GatewayErr {
            message: "Stdio MCP 缺少 command 配置".into(),
            detail: Some("请填写启动命令（例如 npx、uvx、node 或可执行文件路径）".into()),
            suggestion: Some("请点击「编辑」填写启动命令 (command)。".into()),
            rpc_code: None,
        })?;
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
        .stderr(Stdio::piped());

    let mut child = command.spawn().map_err(|e| {
        let msg = format!("启动上游 MCP 进程失败 ({}): {}", cmd_str, e);
        build_stdio_error(srv, &msg, &[], &[], Some(&e.to_string()))
    })?;
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| GatewayErr::simple("无法获取上游 MCP stdin 管道"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| GatewayErr::simple("无法获取上游 MCP stdout 管道"))?;

    let stderr_lines = Arc::new(Mutex::new(VecDeque::<String>::new()));
    if let Some(stderr) = child.stderr.take() {
        let buf_ref = Arc::clone(&stderr_lines);
        tokio::spawn(async move {
            let mut reader = BufReader::new(stderr);
            let mut raw = Vec::new();
            loop {
                raw.clear();
                match reader.read_until(b'\n', &mut raw).await {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        let line = decode_line_bytes(&raw).trim().to_string();
                        if !line.is_empty() {
                            let mut guard = buf_ref.lock().await;
                            guard.push_back(line);
                            while guard.len() > 40 {
                                guard.pop_front();
                            }
                        }
                    }
                }
            }
        });
    }

    Ok(StdioProc {
        child,
        stdin,
        stdout: BufReader::new(stdout),
        stderr_lines,
        stdout_noise: VecDeque::new(),
        next_id: 1,
        initialized: false,
    })
}

async fn stdio_rpc(
    srv: &ManagedMcpServer,
    proc: &mut StdioProc,
    method: &str,
    params: Value,
    timeout_secs: u64,
) -> Result<Value, GatewayErr> {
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
    if let Err(e) = proc.stdin.write_all(payload.as_bytes()).await {
        tokio::time::sleep(Duration::from_millis(80)).await;
        let stderr = proc.snapshot_stderr().await;
        let noise = proc.snapshot_stdout_noise();
        return Err(build_stdio_error(
            srv,
            &format!("写入上游 MCP 失败: {}", e),
            &stderr,
            &noise,
            None,
        ));
    }
    if let Err(e) = proc.stdin.flush().await {
        tokio::time::sleep(Duration::from_millis(80)).await;
        let stderr = proc.snapshot_stderr().await;
        let noise = proc.snapshot_stdout_noise();
        return Err(build_stdio_error(
            srv,
            &format!("刷新上游 MCP 管道失败: {}", e),
            &stderr,
            &noise,
            None,
        ));
    }

    enum StdioReadErr {
        ToolRpc { code: i64, message: String },
        Fatal(String),
    }

    let read_fut = async {
        let mut raw_buf = Vec::new();
        loop {
            raw_buf.clear();
            let n = match proc.stdout.read_until(b'\n', &mut raw_buf).await {
                Ok(n) => n,
                Err(e) => return Err(StdioReadErr::Fatal(format!("读取上游 MCP 响应失败: {}", e))),
            };
            if n == 0 {
                return Err(StdioReadErr::Fatal("EOF".to_string()));
            }
            let decoded = decode_line_bytes(&raw_buf);
            let trimmed = decoded.trim();
            if !trimmed.starts_with('{') {
                if !trimmed.is_empty() {
                    proc.stdout_noise.push_back(trimmed.to_string());
                    while proc.stdout_noise.len() > 20 {
                        proc.stdout_noise.pop_front();
                    }
                }
                continue;
            }
            if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
                if val.get("id").and_then(|v| v.as_u64()) == Some(id) {
                    if let Some(err) = val.get("error") {
                        let code = err.get("code").and_then(|v| v.as_i64());
                        let msg = err
                            .get("message")
                            .and_then(|v| v.as_str())
                            .map(str::to_string)
                            .unwrap_or_else(|| err.to_string());
                        if method == "tools/call" && is_tool_execution_rpc_error(code) {
                            return Err(StdioReadErr::ToolRpc {
                                code: code.unwrap(),
                                message: msg,
                            });
                        }
                        return Err(StdioReadErr::Fatal(format!("上游 MCP 返回协议错误: {}", msg)));
                    }
                    return Ok(val.get("result").cloned().unwrap_or_else(|| json!({})));
                }
            } else {
                proc.stdout_noise.push_back(trimmed.to_string());
                while proc.stdout_noise.len() > 20 {
                    proc.stdout_noise.pop_front();
                }
            }
        }
    };

    match tokio::time::timeout(Duration::from_secs(timeout_secs), read_fut).await {
        Ok(Ok(val)) => Ok(val),
        Ok(Err(StdioReadErr::ToolRpc { code, message })) => Err(GatewayErr::tool_rpc(code, message)),
        Ok(Err(StdioReadErr::Fatal(reason))) => {
            tokio::time::sleep(Duration::from_millis(80)).await;
            let exit_status = proc
                .child
                .try_wait()
                .ok()
                .flatten()
                .map(|st| format!("{}", st));
            let stderr = proc.snapshot_stderr().await;
            let noise = proc.snapshot_stdout_noise();
            let headline = if reason == "EOF" {
                match exit_status {
                    Some(ref st) => format!("上游 MCP 进程已退出 ({})", st),
                    None => "上游 MCP 进程已提前退出".to_string(),
                }
            } else {
                reason
            };
            Err(build_stdio_error(
                srv,
                &headline,
                &stderr,
                &noise,
                exit_status.as_deref(),
            ))
        }
        Err(_) => {
            let stderr = proc.snapshot_stderr().await;
            let noise = proc.snapshot_stdout_noise();
            Err(build_stdio_error(
                srv,
                &format!("调用上游 MCP ({}) 超时 ({}s)", method, timeout_secs),
                &stderr,
                &noise,
                Some("超时无响应"),
            ))
        }
    }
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

async fn ensure_stdio_initialized(
    srv: &ManagedMcpServer,
    proc: &mut StdioProc,
) -> Result<(), GatewayErr> {
    if proc.initialized {
        return Ok(());
    }
    let _ = stdio_rpc(
        srv,
        proc,
        "initialize",
        json!({
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": { "name": "ServiceDeck-Gateway", "version": "1.0.0" }
        }),
        45,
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
        let snippet: String = trimmed.chars().take(300).collect();
        return last_obj.ok_or_else(|| format!("上游 SSE 响应中未包含有效 JSON-RPC 结果: {}", snippet));
    }
    serde_json::from_str::<Value>(trimmed).map_err(|e| {
        let snippet: String = trimmed.chars().take(300).collect();
        format!("上游返回了非 JSON 响应 ({}): {} | 内容: {}", content_type, e, snippet)
    })
}

fn build_http_error(srv: &ManagedMcpServer, method: &str, headline: &str, extra_body: Option<&str>) -> GatewayErr {
    let url = srv.url.as_deref().unwrap_or("").trim();
    let mut parts = vec![
        format!("请求地址: POST {}", url),
        format!("RPC 方法: {}", method),
        format!("错误信息: {}", headline),
    ];
    if let Some(body) = extra_body.filter(|s| !s.trim().is_empty()) {
        let snippet: String = body.trim().chars().take(600).collect();
        parts.push(format!("--- 响应内容 ---\n{}", snippet));
    }
    let detail = parts.join("\n");
    let suggestion = suggest_mcp_fix(srv, &format!("{}\n{}", headline, detail));
    GatewayErr {
        message: headline.to_string(),
        detail: Some(detail),
        suggestion,
        rpc_code: None,
    }
}

async fn http_post_jsonrpc(
    session: &mut HttpSession,
    srv: &ManagedMcpServer,
    body: Value,
    timeout_secs: u64,
) -> Result<Value, GatewayErr> {
    let method = body
        .get("method")
        .and_then(|v| v.as_str())
        .unwrap_or("unknown")
        .to_string();
    let url = srv
        .url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| GatewayErr {
            message: "HTTP MCP 缺少 url 配置".into(),
            detail: Some("请填写有效的 http:// 或 https:// MCP 服务端点地址".into()),
            suggestion: Some("请点击「编辑」填写远程 MCP URL。".into()),
            rpc_code: None,
        })?;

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
    let resp = req.body(body.to_string()).send().await.map_err(|e| {
        build_http_error(srv, &method, &format!("请求上游 HTTP MCP 失败: {}", e), None)
    })?;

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
    let text = resp.text().await.map_err(|e| {
        build_http_error(srv, &method, &format!("读取上游 HTTP 响应体失败: {}", e), None)
    })?;

    if !status.is_success() {
        let short_body: String = text.trim().chars().take(160).collect();
        let headline = if short_body.is_empty() {
            format!("HTTP {}", status.as_u16())
        } else {
            format!("HTTP {}: {}", status.as_u16(), short_body)
        };
        return Err(build_http_error(srv, &method, &headline, Some(&text)));
    }
    parse_http_mcp_body(&content_type, &text, expected_id)
        .map_err(|e| build_http_error(srv, &method, &e, Some(&text)))
}

async fn ensure_http_initialized(
    session: &mut HttpSession,
    srv: &ManagedMcpServer,
) -> Result<(), GatewayErr> {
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
        25,
    )
    .await?;
    if let Some(err) = res.get("error") {
        let msg = err
            .get("message")
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .unwrap_or_else(|| err.to_string());
        return Err(build_http_error(srv, "initialize", &msg, None));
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
) -> Result<Value, GatewayErr> {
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
        let code = err.get("code").and_then(|v| v.as_i64());
        let msg = err
            .get("message")
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .unwrap_or_else(|| err.to_string());
        if method == "tools/call" && is_tool_execution_rpc_error(code) {
            return Err(GatewayErr::tool_rpc(code.unwrap(), msg));
        }
        return Err(build_http_error(srv, method, &msg, None));
    }
    Ok(resp.get("result").cloned().unwrap_or_else(|| json!({})))
}

fn is_loopback_http_url(raw_url: Option<&str>) -> bool {
    let Some(raw) = raw_url.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    let Ok(parsed) = reqwest::Url::parse(raw) else {
        return false;
    };
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    host == "127.0.0.1" || host == "localhost" || host == "::1" || host == "[::1]"
}

fn new_pool_entry(srv: &ManagedMcpServer) -> Arc<RwLock<PoolEntry>> {
    let prefix = sanitize_mcp_prefix(&srv.name);
    let mut builder = reqwest::Client::builder().connect_timeout(Duration::from_secs(10));
    if is_loopback_http_url(srv.url.as_deref()) {
        builder = builder.no_proxy();
    }
    let client = builder.build().unwrap_or_else(|_| reqwest::Client::new());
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
            error_detail: None,
            suggestion: None,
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
                        error_detail: None,
                        suggestion: None,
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
                        error_detail: None,
                        suggestion: None,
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
                error_detail: None,
                suggestion: None,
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
                error_detail: Some(format!(
                    "配置 URL ({}) 指向了当前 ServiceDeck 本机网关端口 {}，会导致无限递归调用。",
                    srv.url.as_deref().unwrap_or(""),
                    self_port
                )),
                suggestion: Some("请删除该条目，或改为其他真实的外部/第三方 MCP 地址。".into()),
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
            g.status.error_detail = None;
            g.status.suggestion = None;
        }

        let res: Result<Value, GatewayErr> = if srv.transport == "http" {
            let http_lock = { entry.read().await.http.clone() };
            let mut guard = http_lock.lock().await;
            http_rpc(&mut guard, srv, "tools/list", json!({}), 30).await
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
                            error: Some(e.message),
                            error_detail: e.detail,
                            suggestion: e.suggestion,
                        };
                        entry.write().await.status = status.clone();
                        return status;
                    }
                }
            }
            let proc = guard.as_mut().unwrap();
            match ensure_stdio_initialized(srv, proc).await {
                Ok(()) => stdio_rpc(srv, proc, "tools/list", json!({}), 30).await,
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
                    error_detail: None,
                    suggestion: None,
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
                    error: Some(err.message),
                    error_detail: err.detail,
                    suggestion: err.suggestion,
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
            // Wait up to 4s so fast/healthy upstreams appear immediately, while slow or broken
            // upstreams finish in the background without timing out tools/list or gateway probes.
            let _ = tokio::time::timeout(Duration::from_secs(4), async move {
                for h in handles {
                    let _ = h.await;
                }
            })
            .await;
        }

        let map = self.pool.read().await;
        let mut out = Vec::new();
        for srv in servers.iter().filter(|s| s.enabled) {
            if let Some(entry) = map.get(&srv.id) {
                let g = entry.read().await;
                if g.status.state != "connected" {
                    continue;
                }
                let has_describe_table = srv.exposes_tool("describe_table")
                    && g.status.tools.iter().any(|t| t.name == "describe_table");
                for tool in g.status.tools.iter().filter(|t| srv.exposes_tool(&t.name)) {
                    out.push(json!({
                        "name": tool.exposed_name,
                        "description": format_exposed_tool_description(&srv.name, tool, has_describe_table),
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
            if sanitize_mcp_prefix(&srv.name) == prefix && srv.exposes_tool(orig_name) {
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
            match http_rpc(
                &mut guard,
                srv,
                "tools/call",
                json!({ "name": orig_name, "arguments": args }),
                60,
            )
            .await
            {
                Ok(v) => Ok(v),
                Err(e) if is_tool_execution_rpc_error(e.rpc_code) => {
                    return Ok(json!({
                        "content": [{ "type": "text", "text": e.message }],
                        "isError": true
                    }));
                }
                Err(e) => Err(e.message),
            }
        } else {
            let stdio_lock = { entry.read().await.stdio.clone() };
            let mut guard = stdio_lock.lock().await;
            if guard.is_none() {
                *guard = Some(spawn_stdio_proc(srv).map_err(|e| e.message)?);
            }
            let proc = guard.as_mut().unwrap();
            if let Err(e) = ensure_stdio_initialized(srv, proc).await {
                proc.kill_and_drop();
                *guard = None;
                return Err(e.message);
            }
            match stdio_rpc(
                srv,
                proc,
                "tools/call",
                json!({ "name": orig_name, "arguments": args }),
                60,
            )
            .await
            {
                Ok(v) => Ok(v),
                Err(e) if is_tool_execution_rpc_error(e.rpc_code) => {
                    // Preserve healthy stdio subprocess; return standard MCP tool error
                    return Ok(json!({
                        "content": [{ "type": "text", "text": e.message }],
                        "isError": true
                    }));
                }
                Err(e) => {
                    proc.kill_and_drop();
                    *guard = None;
                    Err(e.message)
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loopback_http_url_detection_handles_v4_localhost_and_v6() {
        assert!(is_loopback_http_url(Some("http://127.0.0.1:19527/mcp")));
        assert!(is_loopback_http_url(Some("http://localhost:8080/sse")));
        assert!(is_loopback_http_url(Some("http://[::1]:9000/mcp")));
        assert!(!is_loopback_http_url(Some("https://mcp.example.com/mcp")));
        assert!(!is_loopback_http_url(None));
    }

    #[test]
    fn query_tool_description_appends_select_guidance_without_duplication() {
        let query_tool = McpUpstreamToolInfo {
            name: "query".into(),
            exposed_name: "mysql__query".into(),
            description: Some("Execute a read-only SQL query.".into()),
            input_schema: None,
        };
        let desc = format_exposed_tool_description("mysql", &query_tool, true);
        assert!(desc.contains("[mysql] Execute a read-only SQL query."));
        assert!(desc.contains(QUERY_TOOL_GUIDANCE));

        // Do not duplicate if already present
        let pre_guided = McpUpstreamToolInfo {
            name: "query".into(),
            exposed_name: "mysql__query".into(),
            description: Some(format!("Run SQL. {}", QUERY_TOOL_GUIDANCE)),
            input_schema: None,
        };
        let deduped = format_exposed_tool_description("mysql", &pre_guided, true);
        assert_eq!(deduped.matches(QUERY_TOOL_GUIDANCE).count(), 1);

        // Non-query tool remains untouched
        let other = McpUpstreamToolInfo {
            name: "describe_table".into(),
            exposed_name: "mysql__describe_table".into(),
            description: Some("Describe columns of a table.".into()),
            input_schema: None,
        };
        let other_desc = format_exposed_tool_description("mysql", &other, true);
        assert_eq!(other_desc, "[mysql] Describe columns of a table.");
    }

    #[test]
    fn tool_execution_rpc_error_matches_only_32602_and_32603() {
        assert!(is_tool_execution_rpc_error(Some(-32602)));
        assert!(is_tool_execution_rpc_error(Some(-32603)));
        assert!(!is_tool_execution_rpc_error(Some(-32601)));
        assert!(!is_tool_execution_rpc_error(Some(-32700)));
        assert!(!is_tool_execution_rpc_error(None));
    }
}
