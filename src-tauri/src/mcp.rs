use crate::diagnosis::{diagnose_latest_failure, ErrorDiagnosis};
use crate::env_resolver::resolve_service_execution;
use crate::models::{
    now_ms, McpCallRecord, McpConfig, ServiceConfig, ServiceGroup, ServiceRuntime,
    ServiceRuntimeStatus,
};
use crate::port_manager::{kill_process_tree, list_listening_ports};
use crate::runtime_manager::discover_all_runtimes;
use crate::server::{AppState, CommitError};
use axum::extract::State;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::atomic::Ordering;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

const WRITE_TOOLS: &[&str] = &[
    "start_service",
    "restart_service",
    "stop_service",
    "start_group",
    "stop_group",
    "clear_logs",
    "kill_port",
    "verify_service",
];

pub fn tool_definitions() -> Value {
    json!([
        {
            "name": "list_services",
            "description": "List all configured services in ServiceDeck with their live status (running/starting/stopped/error), PID, active environment preset, available presets, detected ports/URLs, error/warn counts, and bound runtimes.",
            "inputSchema": {
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }
        },
        {
            "name": "list_groups",
            "description": "List all service orchestration groups, their member services, launch mode (sequential/parallel), and running counts.",
            "inputSchema": {
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }
        },
        {
            "name": "get_service_status",
            "description": "Get detailed runtime status, resolved startup command, effective environment variables preview, and recent log summary for a specific service.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "service": { "type": "string", "description": "Service name or serviceId (case-insensitive substring match supported)." }
                },
                "required": ["service"]
            }
        },
        {
            "name": "get_logs",
            "description": "Read recent real-time console logs from a service or an entire orchestration group. Supports filtering by log level (ERROR/WARN/INFO/DEBUG) and keyword/regex.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "service": { "type": "string", "description": "Service name or ID. Provide either `service` or `group`." },
                    "group": { "type": "string", "description": "Orchestration group name or ID to fetch combined logs across all services in the group." },
                    "level": {
                        "type": "string",
                        "enum": ["ALL", "ERROR", "WARN", "INFO", "DEBUG"],
                        "description": "Filter logs by severity level (default: ALL)."
                    },
                    "keyword": { "type": "string", "description": "Optional substring or regex to filter matching log lines." },
                    "tail": { "type": "integer", "description": "Maximum number of most recent matching lines to return (default: 120, max: 1000)." }
                }
            }
        },
        {
            "name": "list_ports",
            "description": "List active listening TCP ports on this Windows machine along with PID, process name, and any ServiceDeck service port conflicts.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "port": { "type": "integer", "description": "Optional specific port number to check." }
                }
            }
        },
        {
            "name": "list_runtimes",
            "description": "List all detected, manually added, and downloaded JDK / Node.js / Maven runtimes available in ServiceDeck.",
            "inputSchema": {
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }
        },
        {
            "name": "start_service",
            "description": "Start a configured service using its default or a specified environment preset (e.g. dev/test/prod). Optionally wait until the service logs ready or opens its port.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "service": { "type": "string", "description": "Service name or ID." },
                    "preset": { "type": "string", "description": "Optional environment preset name (e.g. 'dev', 'test', 'prod') or presetId." },
                    "clearPreviousLogs": { "type": "boolean", "description": "Clear previous console logs before starting (default: false)." },
                    "waitForReady": { "type": "boolean", "description": "Wait up to 25 seconds for the service to reach running/ready state (default: true)." }
                },
                "required": ["service"]
            }
        },
        {
            "name": "restart_service",
            "description": "Stop and restart a service, optionally switching to a different environment preset (e.g. dev -> test). Useful after modifying backend/frontend code.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "service": { "type": "string", "description": "Service name or ID." },
                    "preset": { "type": "string", "description": "Optional environment preset name or presetId." },
                    "waitForReady": { "type": "boolean", "description": "Wait up to 25 seconds for ready state (default: true)." }
                },
                "required": ["service"]
            }
        },
        {
            "name": "stop_service",
            "description": "Stop a running service and cleanly terminate its entire Windows child process tree.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "service": { "type": "string", "description": "Service name or ID." }
                },
                "required": ["service"]
            }
        },
        {
            "name": "start_group",
            "description": "Start an entire service orchestration group (sequential or parallel), optionally applying a unified environment preset name across all services in the group.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "group": { "type": "string", "description": "Group name or ID." },
                    "preset": { "type": "string", "description": "Optional unified environment preset name (e.g. 'dev', 'test')." }
                },
                "required": ["group"]
            }
        },
        {
            "name": "stop_group",
            "description": "Stop all services belonging to a service orchestration group.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "group": { "type": "string", "description": "Group name or ID." }
                },
                "required": ["group"]
            }
        },
        {
            "name": "clear_logs",
            "description": "Clear the buffered console logs for a service.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "service": { "type": "string", "description": "Service name or ID." }
                },
                "required": ["service"]
            }
        },
        {
            "name": "kill_port",
            "description": "Terminate the Windows process tree occupying a specific TCP listening port or PID.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "port": { "type": "integer", "description": "Listening TCP port to free." },
                    "pid": { "type": "integer", "description": "Optional explicit PID to terminate." }
                }
            }
        },
        {
            "name": "diagnose_service",
            "description": "Analyze the latest launch logs and runtime state of a service to extract structured root-cause diagnosis (port conflict, JDK mismatch, Spring failure, DB connection, missing dependency, deepest Java Caused-by stack frame) without dumping raw logs.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "service": { "type": "string", "description": "Service name or ID." },
                    "includeLogExcerpt": { "type": "boolean", "description": "Include markdown log excerpt in diagnosis.copyText (default: true)." }
                },
                "required": ["service"]
            }
        },
        {
            "name": "probe_service_http",
            "description": "Send a safe loopback-only HTTP smoke probe (127.0.0.1 / localhost / [::1]) to a managed service or local URL and verify status code, latency, and optional response body substring.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "service": { "type": "string", "description": "Service name or ID (auto-resolves http://127.0.0.1:<port><path>)." },
                    "path": { "type": "string", "description": "HTTP path appended to service port (default: \"/\")." },
                    "url": { "type": "string", "description": "Explicit loopback URL override (must target 127.0.0.1, localhost, or [::1])." },
                    "method": { "type": "string", "enum": ["GET", "HEAD", "POST"], "description": "HTTP method (default: GET)." },
                    "expectedStatus": { "type": "integer", "description": "Expected exact HTTP status code (default: any 2xx/3xx)." },
                    "expectBodyContains": { "type": "string", "description": "Optional substring that must appear in the response body." },
                    "timeoutMs": { "type": "integer", "description": "Request timeout in milliseconds (500-15000, default: 5000)." }
                }
            }
        },
        {
            "name": "verify_service",
            "description": "End-to-end Runtime Harness verification loop: restart/start/ensure a service is running, wait for real readiness, optionally run a loopback HTTP smoke probe, and return a deterministic pass/fail verdict with structured root-cause diagnosis on failure.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "service": { "type": "string", "description": "Service name or ID." },
                    "action": { "type": "string", "enum": ["restart", "ensure_running", "start", "check_only"], "description": "Verification lifecycle action (default: restart)." },
                    "preset": { "type": "string", "description": "Optional environment preset name or ID." },
                    "clearPreviousLogs": { "type": "boolean", "description": "Clear previous logs before launching (default: true for start/restart)." },
                    "waitTimeoutMs": { "type": "integer", "description": "Readiness wait timeout in milliseconds (2000-120000, default: 25000)." },
                    "healthPath": { "type": "string", "description": "Optional loopback HTTP path to probe after readiness (e.g. \"/actuator/health\")." },
                    "expectedStatus": { "type": "integer", "description": "Expected exact HTTP status code for healthPath probe." },
                    "expectBodyContains": { "type": "string", "description": "Optional substring expected in healthPath response body." }
                },
                "required": ["service"]
            }
        }
    ])
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct LoopbackProbeResult {
    ok: bool,
    url: String,
    method: String,
    status: Option<u16>,
    expected_status: Option<u16>,
    latency_ms: u64,
    body_match: Option<bool>,
    body_preview: String,
    error: Option<String>,
}

fn validate_loopback_url(raw_url: &str) -> Result<reqwest::Url, String> {
    let parsed = reqwest::Url::parse(raw_url).map_err(|_| format!("无效的探测 URL: {}", raw_url))?;
    let scheme = parsed.scheme();
    if scheme != "http" && scheme != "https" {
        return Err("probe_service_http 仅支持 http/https 协议。".into());
    }
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    let is_loopback = host == "127.0.0.1" || host == "localhost" || host == "::1" || host == "[::1]";
    if !is_loopback {
        return Err(
            "出于安全限制，probe_service_http 仅允许探测本机回环地址 (127.0.0.1 / localhost / [::1])。"
                .into(),
        );
    }
    Ok(parsed)
}

fn resolve_service_probe_url(
    svc: &ServiceConfig,
    rt: Option<&ServiceRuntime>,
    raw_path: &str,
) -> Result<String, String> {
    let trimmed = raw_path.trim();
    let path_part = if trimmed.is_empty() {
        "/".to_string()
    } else if trimmed.starts_with('/') {
        trimmed.to_string()
    } else {
        format!("/{}", trimmed)
    };
    if let Some(port) = rt.and_then(|r| r.detected_port).or(svc.port) {
        return Ok(format!("http://127.0.0.1:{}{}", port, path_part));
    }
    if let Some(rt_ref) = rt {
        for url in &rt_ref.detected_urls {
            if validate_loopback_url(url).is_ok() {
                let base = url.trim_end_matches('/');
                return Ok(format!("{}{}", base, path_part));
            }
        }
    }
    Err(format!(
        "服务「{}」未配置端口且尚未探测到监听端口，请传入显式 `url` 或为服务配置端口。",
        svc.name
    ))
}

async fn run_loopback_http_probe(
    raw_url: &str,
    method_str: &str,
    expected_status: Option<u16>,
    expect_body: Option<&str>,
    timeout_ms: u64,
    auth_token: &str,
) -> Result<LoopbackProbeResult, String> {
    let parsed = validate_loopback_url(raw_url)?;
    let normalized_method = match method_str.to_ascii_uppercase().as_str() {
        "HEAD" => "HEAD",
        "POST" => "POST",
        _ => "GET",
    };
    let req_method = match normalized_method {
        "HEAD" => reqwest::Method::HEAD,
        "POST" => reqwest::Method::POST,
        _ => reqwest::Method::GET,
    };
    let clamped_timeout = timeout_ms.clamp(500, 15_000);
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_millis(clamped_timeout))
        .build()
        .map_err(|e| format!("初始化 HTTP 探测客户端失败: {}", e))?;

    let started = Instant::now();
    let resp_res = client.request(req_method, parsed.clone()).send().await;
    let latency_ms = started.elapsed().as_millis() as u64;

    match resp_res {
        Ok(resp) => {
            let status_code = resp.status().as_u16();
            let text = if normalized_method == "HEAD" {
                String::new()
            } else {
                resp.text().await.unwrap_or_default()
            };
            let status_ok = match expected_status {
                Some(exp) => status_code == exp,
                None => (200..400).contains(&status_code),
            };
            let body_match = expect_body.map(|needle| text.contains(needle));
            let ok = status_ok && body_match.unwrap_or(true);
            let cleaned = redact_text(&text, auth_token);
            let body_preview = if cleaned.chars().count() > 400 {
                let prefix: String = cleaned.chars().take(400).collect();
                format!("{}…", prefix)
            } else {
                cleaned
            };
            let error = if ok {
                None
            } else if !status_ok {
                let exp_label = expected_status
                    .map(|v| v.to_string())
                    .unwrap_or_else(|| "2xx/3xx".to_string());
                Some(format!(
                    "HTTP 状态码不符合预期（实际 {}，期望 {}）",
                    status_code, exp_label
                ))
            } else {
                Some(format!(
                    "响应体未包含预期内容: {}",
                    expect_body.unwrap_or("")
                ))
            };
            Ok(LoopbackProbeResult {
                ok,
                url: parsed.to_string(),
                method: normalized_method.into(),
                status: Some(status_code),
                expected_status,
                latency_ms,
                body_match,
                body_preview,
                error,
            })
        }
        Err(err) => Ok(LoopbackProbeResult {
            ok: false,
            url: parsed.to_string(),
            method: normalized_method.into(),
            status: None,
            expected_status,
            latency_ms,
            body_match: expect_body.map(|_| false),
            body_preview: String::new(),
            error: Some(redact_text(&err.to_string(), auth_token)),
        }),
    }
}

fn build_suggested_next_steps(
    status: &ServiceRuntimeStatus,
    diagnosis: Option<&ErrorDiagnosis>,
    has_port: bool,
) -> Vec<String> {
    let mut steps = Vec::new();
    if let Some(diag) = diagnosis {
        if diag.category == "port_conflict" {
            if let Some(port) = diag.conflict_port {
                steps.push(format!(
                    "调用 kill_port(port={}) 释放冲突端口，或修改服务端口后重试。",
                    port
                ));
            }
        } else if diag.category == "jdk_mismatch" {
            steps.push("调用 list_runtimes 查看可用 JDK，并为该服务切换匹配版本的 JDK。".into());
        } else if let Some(ref s) = diag.suggestion {
            steps.push(s.clone());
        }
        if let Some(ref frame) = diag.stack_frame {
            steps.push(format!("重点排查栈帧: {}", frame));
        }
        steps.push("修复代码或配置后，调用 verify_service 进行端到端重启与验收。".into());
        return steps;
    }

    match status {
        ServiceRuntimeStatus::Stopped => {
            steps.push("服务当前未运行，可调用 start_service 或 verify_service 启动并验证。".into());
        }
        ServiceRuntimeStatus::Starting => {
            steps.push(
                "服务正在启动中，可稍后调用 get_service_status 或 verify_service(action=\"check_only\") 确认就绪状态。"
                    .into(),
            );
        }
        ServiceRuntimeStatus::Running => {
            if has_port {
                steps.push("服务运行正常，可调用 probe_service_http 验证具体业务健康检查接口。".into());
            } else {
                steps.push("服务进程运行正常，可通过 get_logs 进一步确认业务日志。".into());
            }
        }
        _ => {}
    }
    steps
}

fn find_service<'a>(services: &'a [ServiceConfig], query: &str) -> Result<&'a ServiceConfig, String> {
    let q = query.trim();
    if q.is_empty() {
        return Err("请提供服务名称或 ID".into());
    }
    if let Some(s) = services.iter().find(|s| s.id == q) {
        return Ok(s);
    }
    let ql = q.to_lowercase();
    if let Some(s) = services.iter().find(|s| s.name.to_lowercase() == ql) {
        return Ok(s);
    }
    let partial: Vec<&ServiceConfig> = services
        .iter()
        .filter(|s| s.name.to_lowercase().contains(&ql) || s.id.to_lowercase().contains(&ql))
        .collect();
    match partial.len() {
        1 => Ok(partial[0]),
        0 => Err(format!(
            "未找到匹配的服务「{}」。可用服务: {}",
            q,
            services
                .iter()
                .map(|s| s.name.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        )),
        _ => Err(format!(
            "服务名「{}」匹配到多个服务，请指定更精确的名称: {}",
            q,
            partial
                .iter()
                .map(|s| s.name.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        )),
    }
}

fn find_group<'a>(groups: &'a [ServiceGroup], query: &str) -> Result<&'a ServiceGroup, String> {
    let q = query.trim();
    if let Some(g) = groups.iter().find(|g| g.id == q) {
        return Ok(g);
    }
    let ql = q.to_lowercase();
    if let Some(g) = groups.iter().find(|g| g.name.to_lowercase() == ql) {
        return Ok(g);
    }
    groups
        .iter()
        .find(|g| g.name.to_lowercase().contains(&ql))
        .ok_or_else(|| format!("未找到匹配的编排组「{}」", q))
}

fn is_sensitive_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    [
        "token",
        "secret",
        "password",
        "passwd",
        "auth",
        "apikey",
        "api_key",
        "cookie",
        "bearer",
        "private_key",
        "credential",
    ]
    .iter()
    .any(|kw| lower.contains(kw))
}

fn redact_text(input: &str, auth_token: &str) -> String {
    let mut out = if !auth_token.is_empty() {
        input.replace(auth_token, "[REDACTED]")
    } else {
        input.to_string()
    };
    static BEARER_RE: OnceLock<Regex> = OnceLock::new();
    let bearer_re = BEARER_RE.get_or_init(|| Regex::new(r"(?i)bearer\s+[A-Za-z0-9._\-]+").unwrap());
    out = bearer_re.replace_all(&out, "Bearer [REDACTED]").to_string();

    static COOKIE_RE: OnceLock<Regex> = OnceLock::new();
    let cookie_re = COOKIE_RE.get_or_init(|| Regex::new(r"(?i)sd_token=[^;\s]+").unwrap());
    out = cookie_re.replace_all(&out, "sd_token=[REDACTED]").to_string();
    out
}

fn summarize_args(args: &Value, auth_token: &str) -> String {
    let Some(obj) = args.as_object() else {
        return String::new();
    };
    obj.iter()
        .take(4)
        .map(|(k, v)| {
            if is_sensitive_key(k) {
                return format!("{}=[REDACTED]", k);
            }
            let raw = match v {
                Value::String(s) => s.clone(),
                other => other.to_string(),
            };
            let cleaned = redact_text(&raw, auth_token);
            let truncated = if cleaned.chars().count() > 80 {
                let prefix: String = cleaned.chars().take(80).collect();
                format!("{}...", prefix)
            } else {
                cleaned
            };
            format!("{}={}", k, truncated)
        })
        .collect::<Vec<_>>()
        .join(", ")
}

fn format_ts_short(ms: u64) -> String {
    let secs = ms / 1000;
    let millis = ms % 1000;
    let s = secs % 60;
    let m = (secs / 60) % 60;
    let h = ((secs / 3600) + 8) % 24;
    format!("{:02}:{:02}:{:02}.{:03}", h, m, s, millis)
}

async fn execute_tool(state: &Arc<AppState>, name: &str, args: &Value) -> Result<String, String> {
    let cfg = state.config.read().await.clone();
    let mcp_cfg = cfg.mcp.clone().unwrap_or_default();

    if mcp_cfg.mode != "full" && WRITE_TOOLS.contains(&name) {
        return Err(
            "ServiceDeck MCP 当前处于「只读模式」，不允许执行写操作。请在 ServiceDeck 顶部的 MCP 设置中显式切换为「完整控制模式」。".into(),
        );
    }

    match name {
        "list_services" => {
            let rts = state.pm.get_all_runtimes(&cfg.services).await;
            let list: Vec<Value> = cfg
                .services
                .iter()
                .map(|s| {
                    let rt = rts.get(&s.id);
                    json!({
                        "id": s.id,
                        "name": s.name,
                        "type": s.r#type,
                        "cwd": s.cwd,
                        "command": s.command,
                        "status": rt.map(|r| &r.status),
                        "pid": rt.and_then(|r| r.pid),
                        "lastError": rt.and_then(|r| r.last_error.clone()),
                        "activePreset": rt.and_then(|r| r.active_preset_name.clone()).or_else(|| {
                            s.active_preset_id.as_deref().and_then(|pid| s.presets.iter().find(|p| p.id == pid).map(|p| p.name.clone()))
                        }),
                        "availablePresets": s.presets.iter().map(|p| &p.name).collect::<Vec<_>>(),
                        "port": rt.and_then(|r| r.detected_port).or(s.port),
                        "urls": rt.map(|r| &r.detected_urls),
                        "errorCount": rt.map(|r| r.error_count).unwrap_or(0),
                        "warnCount": rt.map(|r| r.warn_count).unwrap_or(0),
                        "logCount": rt.map(|r| r.log_count).unwrap_or(0),
                        "memoryMb": rt.and_then(|r| r.memory_mb),
                    })
                })
                .collect();
            Ok(serde_json::to_string_pretty(&list).unwrap_or_else(|_| "[]".into()))
        }

        "list_groups" => {
            let rts = state.pm.get_all_runtimes(&cfg.services).await;
            let list: Vec<Value> = cfg
                .groups
                .iter()
                .map(|g| {
                    let members: Vec<Value> = g
                        .items
                        .iter()
                        .map(|it| {
                            let svc = cfg.services.iter().find(|s| s.id == it.service_id);
                            let rt = rts.get(&it.service_id);
                            json!({
                                "serviceId": it.service_id,
                                "name": svc.map(|s| s.name.as_str()).unwrap_or(&it.service_id),
                                "status": rt.map(|r| &r.status),
                            })
                        })
                        .collect();
                    json!({
                        "id": g.id,
                        "name": g.name,
                        "launchMode": g.launch_mode,
                        "defaultPresetName": g.default_preset_name,
                        "members": members,
                    })
                })
                .collect();
            Ok(serde_json::to_string_pretty(&list).unwrap_or_else(|_| "[]".into()))
        }

        "get_service_status" => {
            let query = args.get("service").and_then(|v| v.as_str()).unwrap_or("");
            let svc = find_service(&cfg.services, query)?;
            let rts = state.pm.get_all_runtimes(&cfg.services).await;
            let rt = rts.get(&svc.id);
            let all_runtimes = discover_all_runtimes(&cfg).await;
            let preview = resolve_service_execution(svc, &cfg, None, None, &all_runtimes).preview;
            let recent_logs = state.pm.get_logs(&svc.id, Some(15)).await;
            let tail: Vec<String> = recent_logs
                .iter()
                .map(|l| format!("[{}][{}] {}", format_ts_short(l.ts), l.level, l.plain))
                .collect();

            Ok(serde_json::to_string_pretty(&json!({
                "service": {
                    "id": svc.id,
                    "name": svc.name,
                    "type": svc.r#type,
                    "cwd": svc.cwd,
                    "availablePresets": svc.presets.iter().map(|p| &p.name).collect::<Vec<_>>(),
                    "requiredRuntime": svc.required_runtime,
                },
                "runtime": rt,
                "effectivePreview": preview,
                "recentLogs": tail,
            }))
            .unwrap_or_default())
        }

        "get_logs" => {
            let svc_query = args
                .get("service")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let grp_query = args
                .get("group")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let level = args
                .get("level")
                .and_then(|v| v.as_str())
                .unwrap_or("ALL")
                .to_uppercase();
            let keyword = args
                .get("keyword")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let tail = args
                .get("tail")
                .and_then(|v| v.as_u64())
                .unwrap_or(120)
                .clamp(1, 1000) as usize;

            let mut entries = if !svc_query.is_empty() {
                let svc = find_service(&cfg.services, svc_query)?;
                state.pm.get_logs(&svc.id, None).await
            } else if !grp_query.is_empty() {
                let grp = find_group(&cfg.groups, grp_query)?;
                let mut merged = Vec::new();
                for it in &grp.items {
                    merged.extend(state.pm.get_logs(&it.service_id, None).await);
                }
                merged.sort_by(|a, b| a.ts.cmp(&b.ts).then(a.id.cmp(&b.id)));
                merged
            } else {
                return Err("请至少指定 `service` 或 `group` 参数".into());
            };

            let svc_name_map: std::collections::HashMap<&str, &str> = cfg
                .services
                .iter()
                .map(|s| (s.id.as_str(), s.name.as_str()))
                .collect();

            if level != "ALL" {
                entries.retain(|e| e.level == level);
            }
            if let Some(kw) = keyword {
                let re_opt = Regex::new(&format!("(?i){}", kw)).ok();
                let kw_lower = kw.to_lowercase();
                entries.retain(|e| {
                    re_opt
                        .as_ref()
                        .map(|re| re.is_match(&e.plain))
                        .unwrap_or_else(|| e.plain.to_lowercase().contains(&kw_lower))
                });
            }

            let total_matched = entries.len();
            if entries.len() > tail {
                let start = entries.len() - tail;
                entries = entries.split_off(start);
            }

            if entries.is_empty() {
                return Ok(format!(
                    "未找到匹配的日志（level={}, keyword={:?}）。",
                    level, keyword
                ));
            }

            let is_group = svc_query.is_empty();
            let mut lines = Vec::with_capacity(entries.len() + 1);
            lines.push(format!(
                "--- 显示最近 {} 条（共匹配 {} 条，level={}）---",
                entries.len(),
                total_matched,
                level
            ));
            for e in entries {
                if is_group {
                    let sname = svc_name_map
                        .get(e.service_id.as_str())
                        .copied()
                        .unwrap_or(&e.service_id);
                    lines.push(format!(
                        "[{}][{}][{}] {}",
                        format_ts_short(e.ts),
                        sname,
                        e.level,
                        e.plain
                    ));
                } else {
                    lines.push(format!(
                        "[{}][{}] {}",
                        format_ts_short(e.ts),
                        e.level,
                        e.plain
                    ));
                }
            }
            Ok(lines.join("\n"))
        }

        "list_ports" => {
            let mut ports = list_listening_ports(&cfg.services).await?;
            if let Some(p) = args.get("port").and_then(|v| v.as_u64()) {
                ports.retain(|x| x.port == p as u16);
            }
            Ok(serde_json::to_string_pretty(&ports).unwrap_or_else(|_| "[]".into()))
        }

        "list_runtimes" => {
            let installed = discover_all_runtimes(&cfg).await;
            Ok(serde_json::to_string_pretty(&json!({
                "storageDir": cfg.runtime_storage_dir,
                "installed": installed,
            }))
            .unwrap_or_default())
        }

        "start_service" | "restart_service" => {
            let query = args.get("service").and_then(|v| v.as_str()).unwrap_or("");
            let svc = find_service(&cfg.services, query)?.clone();
            let preset_arg = args
                .get("preset")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let clear_prev = args
                .get("clearPreviousLogs")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let wait_ready = args
                .get("waitForReady")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);

            let (preset_id, preset_name) = match preset_arg {
                Some(p) => {
                    if let Some(found) = svc
                        .presets
                        .iter()
                        .find(|pr| pr.id == p || pr.name.eq_ignore_ascii_case(p))
                    {
                        (Some(found.id.clone()), None)
                    } else {
                        (None, Some(p.to_string()))
                    }
                }
                None => (None, None),
            };

            if let Some(ref pid) = preset_id {
                let svc_id = svc.id.clone();
                let pid_clone = pid.clone();
                state
                    .commit_config(|wcfg| {
                        if let Some(s) = wcfg.services.iter_mut().find(|s| s.id == svc_id) {
                            s.active_preset_id = Some(pid_clone);
                        }
                        Ok(())
                    })
                    .await
                    .map_err(CommitError::into_message)?;
            }

            if name == "restart_service" {
                state.pm.stop_service(&svc.id).await?;
            }

            let fresh_cfg = state.config.read().await.clone();
            let _ = state
                .pm
                .start_service(svc.clone(), fresh_cfg, preset_id, preset_name, clear_prev)
                .await?;

            if wait_ready {
                state.pm.wait_for_ready(&svc.id, 25_000).await;
            }

            let rts = state.pm.get_all_runtimes(&cfg.services).await;
            let rt = rts.get(&svc.id);
            let recent = state.pm.get_logs(&svc.id, Some(25)).await;
            let tail: Vec<String> = recent
                .iter()
                .map(|l| format!("[{}] {}", l.level, l.plain))
                .collect();
            Ok(serde_json::to_string_pretty(&json!({
                "service": svc.name,
                "runtime": rt,
                "startupLogs": tail,
            }))
            .unwrap_or_default())
        }

        "stop_service" => {
            let query = args.get("service").and_then(|v| v.as_str()).unwrap_or("");
            let svc = find_service(&cfg.services, query)?.clone();
            let rt = state.pm.stop_service(&svc.id).await?;
            Ok(serde_json::to_string_pretty(&json!({
                "service": svc.name,
                "runtime": rt,
            }))
            .unwrap_or_default())
        }

        "start_group" => {
            let query = args.get("group").and_then(|v| v.as_str()).unwrap_or("");
            let grp = find_group(&cfg.groups, query)?.clone();
            let preset = args
                .get("preset")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let pm = Arc::clone(&state.pm);
            let cfg_clone = cfg.clone();
            tokio::spawn(async move {
                pm.start_group(grp, cfg_clone, preset).await;
            });
            Ok("已触发编排组启动，可通过 list_services 或 get_logs(group=...) 查看进度与聚合日志。".into())
        }

        "stop_group" => {
            let query = args.get("group").and_then(|v| v.as_str()).unwrap_or("");
            let grp = find_group(&cfg.groups, query)?.clone();
            state.pm.stop_group(&grp).await?;
            Ok(format!("已停止编排组「{}」内的全部服务。", grp.name))
        }

        "clear_logs" => {
            let query = args.get("service").and_then(|v| v.as_str()).unwrap_or("");
            let svc = find_service(&cfg.services, query)?;
            state.pm.clear_logs(&svc.id).await;
            Ok(format!("已清空服务「{}」的控制台日志。", svc.name))
        }

        "kill_port" => {
            let pid_opt = args.get("pid").and_then(|v| v.as_u64()).map(|n| n as u32);
            let port_opt = args.get("port").and_then(|v| v.as_u64()).map(|n| n as u16);

            let pids: Vec<u32> = if let Some(pid) = pid_opt {
                vec![pid]
            } else if let Some(port) = port_opt {
                let ports = list_listening_ports(&cfg.services).await?;
                ports
                    .into_iter()
                    .filter(|p| p.port == port)
                    .map(|p| p.pid)
                    .collect()
            } else {
                return Err("请提供 `port` 或 `pid` 参数".into());
            };

            if pids.is_empty() {
                return Ok("未发现占用该端口的监听进程。".into());
            }
            for pid in &pids {
                kill_process_tree(*pid).await?;
            }
            Ok(format!("已终止进程树 PID: {:?}", pids))
        }

        "diagnose_service" => {
            let query = args.get("service").and_then(|v| v.as_str()).unwrap_or("");
            let svc = find_service(&cfg.services, query)?.clone();
            let include_excerpt = args
                .get("includeLogExcerpt")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let rts = state.pm.get_all_runtimes(&cfg.services).await;
            let rt_owned = rts
                .get(&svc.id)
                .cloned()
                .unwrap_or_else(|| ServiceRuntime::stopped(svc.id.clone()));
            let logs = state.pm.get_logs(&svc.id, None).await;
            let raw_diag = diagnose_latest_failure(&logs, Some(&svc), Some(&rt_owned), true);
            let diag_out = raw_diag.as_ref().map(|d| {
                let mut cloned = d.clone();
                if !include_excerpt {
                    cloned.copy_text.clear();
                }
                cloned
            });
            let recent_error_logs: Vec<String> = logs
                .iter()
                .filter(|l| l.level == "ERROR" || l.stream == "stderr")
                .rev()
                .take(12)
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .map(|l| format!("[{}][{}] {}", format_ts_short(l.ts), l.level, l.plain))
                .collect();
            let port = rt_owned.detected_port.or(svc.port);
            let healthy = rt_owned.status == ServiceRuntimeStatus::Running
                && raw_diag.is_none()
                && rt_owned.error_count == 0;
            let next_steps =
                build_suggested_next_steps(&rt_owned.status, raw_diag.as_ref(), port.is_some());

            Ok(serde_json::to_string_pretty(&json!({
                "service": {
                    "id": svc.id,
                    "name": svc.name,
                    "type": svc.r#type,
                    "port": port,
                    "urls": rt_owned.detected_urls,
                },
                "status": rt_owned.status,
                "healthy": healthy,
                "exitCode": rt_owned.exit_code,
                "startupDurationMs": rt_owned.startup_duration_ms,
                "errorCount": rt_owned.error_count,
                "warnCount": rt_owned.warn_count,
                "lastError": rt_owned.last_error,
                "diagnosis": diag_out,
                "recentErrorLogs": recent_error_logs,
                "suggestedNextSteps": next_steps,
            }))
            .unwrap_or_default())
        }

        "probe_service_http" => {
            let explicit_url = args
                .get("url")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let svc_query = args
                .get("service")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let path_arg = args.get("path").and_then(|v| v.as_str()).unwrap_or("/");
            let target_url = if let Some(u) = explicit_url {
                u.to_string()
            } else if let Some(q) = svc_query {
                let svc = find_service(&cfg.services, q)?;
                let rts = state.pm.get_all_runtimes(&cfg.services).await;
                resolve_service_probe_url(svc, rts.get(&svc.id), path_arg)?
            } else {
                return Err("请提供 `service` 或 `url` 参数".into());
            };
            let method = args.get("method").and_then(|v| v.as_str()).unwrap_or("GET");
            let expected_status = args
                .get("expectedStatus")
                .and_then(|v| v.as_u64())
                .map(|n| n as u16);
            let expect_body = args.get("expectBodyContains").and_then(|v| v.as_str());
            let timeout_ms = args
                .get("timeoutMs")
                .and_then(|v| v.as_u64())
                .unwrap_or(5000);
            let probe = run_loopback_http_probe(
                &target_url,
                method,
                expected_status,
                expect_body,
                timeout_ms,
                &state.auth_token,
            )
            .await?;
            Ok(serde_json::to_string_pretty(&probe).unwrap_or_default())
        }

        "verify_service" => {
            let query = args.get("service").and_then(|v| v.as_str()).unwrap_or("");
            let svc = find_service(&cfg.services, query)?.clone();
            let action_raw = args
                .get("action")
                .and_then(|v| v.as_str())
                .unwrap_or("restart")
                .to_ascii_lowercase();
            let action = match action_raw.as_str() {
                "restart" | "ensure_running" | "start" | "check_only" => action_raw.as_str(),
                _ => "restart",
            };
            let preset_arg = args
                .get("preset")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let wait_timeout_ms = args
                .get("waitTimeoutMs")
                .and_then(|v| v.as_u64())
                .unwrap_or(25_000)
                .clamp(2_000, 120_000);
            let clear_prev = args
                .get("clearPreviousLogs")
                .and_then(|v| v.as_bool())
                .unwrap_or(action == "restart" || action == "start");

            let (preset_id, preset_name) = match preset_arg {
                Some(p) => {
                    if let Some(found) = svc
                        .presets
                        .iter()
                        .find(|pr| pr.id == p || pr.name.eq_ignore_ascii_case(p))
                    {
                        (Some(found.id.clone()), None)
                    } else {
                        (None, Some(p.to_string()))
                    }
                }
                None => (None, None),
            };
            if let Some(ref pid) = preset_id {
                let svc_id = svc.id.clone();
                let pid_clone = pid.clone();
                state
                    .commit_config(|wcfg| {
                        if let Some(s) = wcfg.services.iter_mut().find(|s| s.id == svc_id) {
                            s.active_preset_id = Some(pid_clone);
                        }
                        Ok(())
                    })
                    .await
                    .map_err(CommitError::into_message)?;
            }

            let cur_rts = state.pm.get_all_runtimes(&cfg.services).await;
            let cur_running = cur_rts
                .get(&svc.id)
                .map(|r| r.status == ServiceRuntimeStatus::Running)
                .unwrap_or(false);
            let should_launch = action == "restart"
                || action == "start"
                || (action == "ensure_running" && !cur_running);

            if action == "restart" {
                state.pm.stop_service(&svc.id).await?;
            }
            if should_launch {
                let fresh_cfg = state.config.read().await.clone();
                let latest_svc = fresh_cfg
                    .services
                    .iter()
                    .find(|s| s.id == svc.id)
                    .cloned()
                    .unwrap_or_else(|| svc.clone());
                let _ = state
                    .pm
                    .start_service(latest_svc, fresh_cfg, preset_id, preset_name, clear_prev)
                    .await?;
                state.pm.wait_for_ready(&svc.id, wait_timeout_ms).await;
            }

            let latest_cfg = state.config.read().await.clone();
            let latest_svc = latest_cfg
                .services
                .iter()
                .find(|s| s.id == svc.id)
                .cloned()
                .unwrap_or(svc);
            let rts = state.pm.get_all_runtimes(&latest_cfg.services).await;
            let rt_owned = rts
                .get(&latest_svc.id)
                .cloned()
                .unwrap_or_else(|| ServiceRuntime::stopped(latest_svc.id.clone()));
            let logs = state.pm.get_logs(&latest_svc.id, None).await;

            let health_path = args
                .get("healthPath")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let expected_status = args
                .get("expectedStatus")
                .and_then(|v| v.as_u64())
                .map(|n| n as u16);
            let expect_body = args.get("expectBodyContains").and_then(|v| v.as_str());

            let mut http_probe: Option<LoopbackProbeResult> = None;
            if let Some(hp) = health_path {
                if rt_owned.status == ServiceRuntimeStatus::Running {
                    let probe_url =
                        resolve_service_probe_url(&latest_svc, Some(&rt_owned), hp)?;
                    for attempt in 0..4u8 {
                        let res = run_loopback_http_probe(
                            &probe_url,
                            "GET",
                            expected_status,
                            expect_body,
                            5000,
                            &state.auth_token,
                        )
                        .await?;
                        let is_ok = res.ok;
                        http_probe = Some(res);
                        if is_ok || attempt == 3 {
                            break;
                        }
                        tokio::time::sleep(Duration::from_millis(400)).await;
                    }
                }
            }

            let diagnosis = diagnose_latest_failure(&logs, Some(&latest_svc), Some(&rt_owned), true);
            let recent_error_logs: Vec<String> = logs
                .iter()
                .filter(|l| l.level == "ERROR" || l.stream == "stderr")
                .rev()
                .take(12)
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .map(|l| format!("[{}][{}] {}", format_ts_short(l.ts), l.level, l.plain))
                .collect();

            let runtime_passed = rt_owned.status == ServiceRuntimeStatus::Running;
            let probe_passed = health_path.is_none()
                || http_probe.as_ref().map(|p| p.ok).unwrap_or(false);
            let verdict = if runtime_passed && probe_passed {
                "pass"
            } else {
                "fail"
            };
            let summary = if verdict == "pass" {
                let probe_info = http_probe
                    .as_ref()
                    .map(|p| format!(", HTTP {} {}ms", p.status.unwrap_or(0), p.latency_ms))
                    .unwrap_or_default();
                format!(
                    "服务「{}」验证通过（status=running{}）",
                    latest_svc.name, probe_info
                )
            } else if !runtime_passed {
                let reason = diagnosis
                    .as_ref()
                    .map(|d| format!(", 根因: {}", d.headline))
                    .unwrap_or_default();
                format!(
                    "服务「{}」未能就绪（status={:?}{}）",
                    latest_svc.name, rt_owned.status, reason
                )
            } else {
                format!(
                    "服务「{}」进程运行中，但 HTTP 探活失败：{}",
                    latest_svc.name,
                    http_probe
                        .as_ref()
                        .and_then(|p| p.error.as_deref())
                        .unwrap_or("unknown")
                )
            };

            Ok(serde_json::to_string_pretty(&json!({
                "verdict": verdict,
                "summary": summary,
                "service": {
                    "id": latest_svc.id,
                    "name": latest_svc.name,
                    "type": latest_svc.r#type,
                },
                "action": action,
                "status": rt_owned.status,
                "pid": rt_owned.pid,
                "port": rt_owned.detected_port.or(latest_svc.port),
                "urls": rt_owned.detected_urls,
                "startupDurationMs": rt_owned.startup_duration_ms,
                "errorCount": rt_owned.error_count,
                "warnCount": rt_owned.warn_count,
                "httpProbe": http_probe,
                "diagnosis": diagnosis,
                "recentErrorLogs": recent_error_logs,
            }))
            .unwrap_or_default())
        }

        other => Err(format!("未知的 MCP 工具: {}", other)),
    }
}

pub async fn mcp_post_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let mcp_cfg = state
        .config
        .read()
        .await
        .mcp
        .clone()
        .unwrap_or_default();
    if !mcp_cfg.enabled {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({
                "jsonrpc": "2.0",
                "id": body.get("id").cloned().unwrap_or(Value::Null),
                "error": {
                    "code": -32001,
                    "message": "ServiceDeck MCP 服务当前已关闭，请在 ServiceDeck 顶部点击 MCP 按钮开启。"
                }
            })),
        )
            .into_response();
    }

    let method = body
        .get("method")
        .and_then(|m| m.as_str())
        .unwrap_or("");
    let id_opt = body.get("id").cloned();

    // JSON-RPC notifications (no id) -> 202 Accepted
    if id_opt.is_none() || method.starts_with("notifications/") {
        return StatusCode::ACCEPTED.into_response();
    }
    let id = id_opt.unwrap();

    let session_id = headers
        .get("mcp-session-id")
        .and_then(|h| h.to_str().ok())
        .map(str::to_string)
        .unwrap_or_else(|| format!("sd-{}", now_ms()));

    let response_json = match method {
        "initialize" => {
            let client_ver = body
                .pointer("/params/protocolVersion")
                .and_then(|v| v.as_str())
                .unwrap_or("2025-03-26");
            json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "protocolVersion": client_ver,
                    "capabilities": {
                        "tools": { "listChanged": false }
                    },
                    "serverInfo": {
                        "name": "servicedeck",
                        "version": env!("CARGO_PKG_VERSION")
                    },
                    "instructions": "ServiceDeck manages local microservices, Spring Boot/Node apps, environment presets, ports, runtimes, and real-time logs. Use `list_services` to discover services, `diagnose_service` for structured root-cause analysis, `probe_service_http` for safe loopback HTTP smoke checks, `get_logs` for live logs, and `verify_service` / `start_service` / `restart_service` when full-control mode is enabled."
                }
            })
        }
        "ping" => json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
        "tools/list" => {
            let mut tools = tool_definitions()
                .as_array()
                .cloned()
                .unwrap_or_default();
            let servers = {
                let cfg = state.config.read().await;
                cfg.mcp_hub
                    .as_ref()
                    .map(|h| h.servers.clone())
                    .unwrap_or_default()
            };
            if !servers.is_empty() {
                let port = state.server_port.load(Ordering::Relaxed);
                let upstream_tools = state
                    .mcp_gateway
                    .list_aggregated_tool_defs(&servers, port)
                    .await;
                tools.extend(upstream_tools);
            }
            json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "tools": tools
                }
            })
        }
        "tools/call" => {
            let tool_name = body
                .pointer("/params/name")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let args = body
                .pointer("/params/arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));

            let started = now_ms();
            let servers = {
                let cfg = state.config.read().await;
                cfg.mcp_hub
                    .as_ref()
                    .map(|h| h.servers.clone())
                    .unwrap_or_default()
            };
            let is_upstream =
                crate::mcp_gateway::McpGateway::find_upstream_target(&servers, tool_name).is_some();

            if is_upstream {
                let port = state.server_port.load(Ordering::Relaxed);
                let up_res = state
                    .mcp_gateway
                    .call_upstream_tool(&servers, tool_name, &args, port)
                    .await;
                let duration_ms = now_ms().saturating_sub(started);
                let is_tool_err = up_res
                    .as_ref()
                    .ok()
                    .and_then(|v| v.get("isError"))
                    .and_then(|b| b.as_bool())
                    .unwrap_or(false);
                let safe_error = match &up_res {
                    Err(e) => Some(redact_text(e, &state.auth_token)),
                    Ok(v) if is_tool_err => v
                        .get("content")
                        .and_then(|c| c.as_array())
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|item| item.get("text").and_then(|t| t.as_str()))
                                .collect::<Vec<_>>()
                                .join("\n")
                        })
                        .filter(|s| !s.is_empty())
                        .map(|s| redact_text(&s, &state.auth_token)),
                    Ok(_) => None,
                };
                let record = McpCallRecord {
                    id: state.next_mcp_call_id.fetch_add(1, Ordering::Relaxed),
                    ts: started,
                    tool: tool_name.to_string(),
                    summary: summarize_args(&args, &state.auth_token),
                    ok: up_res.is_ok() && !is_tool_err,
                    duration_ms,
                    error: safe_error,
                };
                {
                    let mut calls = state.mcp_calls.write().await;
                    calls.push_front(record);
                    while calls.len() > 30 {
                        calls.pop_back();
                    }
                }
                match up_res {
                    Ok(result_val) => json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": result_val
                    }),
                    Err(err_text) => json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "content": [{ "type": "text", "text": redact_text(&err_text, &state.auth_token) }],
                            "isError": true
                        }
                    }),
                }
            } else {
                let res = execute_tool(&state, tool_name, &args).await;
                let duration_ms = now_ms().saturating_sub(started);

                let safe_error = res
                    .as_ref()
                    .err()
                    .map(|e| redact_text(e, &state.auth_token));

                let record = McpCallRecord {
                    id: state.next_mcp_call_id.fetch_add(1, Ordering::Relaxed),
                    ts: started,
                    tool: tool_name.to_string(),
                    summary: summarize_args(&args, &state.auth_token),
                    ok: res.is_ok(),
                    duration_ms,
                    error: safe_error,
                };
                {
                    let mut calls = state.mcp_calls.write().await;
                    calls.push_front(record);
                    while calls.len() > 30 {
                        calls.pop_back();
                    }
                }

                match res {
                    Ok(text) => json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "content": [{ "type": "text", "text": text }],
                            "isError": false
                        }
                    }),
                    Err(err_text) => json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "content": [{ "type": "text", "text": redact_text(&err_text, &state.auth_token) }],
                            "isError": true
                        }
                    }),
                }
            }
        }
        _ => json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": {
                "code": -32601,
                "message": format!("Method not found: {}", method)
            }
        }),
    };

    (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "application/json"),
            (
                header::HeaderName::from_static("mcp-session-id"),
                session_id.as_str(),
            ),
        ],
        serde_json::to_string(&response_json).unwrap_or_else(|_| "{}".into()),
    )
        .into_response()
}

pub async fn mcp_get_handler() -> Response {
    (
        StatusCode::METHOD_NOT_ALLOWED,
        [(header::ALLOW, "POST, DELETE")],
        "Use POST /mcp for MCP Streamable HTTP JSON-RPC requests.",
    )
        .into_response()
}

pub async fn mcp_delete_handler() -> Response {
    StatusCode::OK.into_response()
}

pub async fn get_mcp_status(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let cfg = state.config.read().await.mcp.clone().unwrap_or_default();
    let port = state.server_port.load(Ordering::Relaxed);
    let recent_calls: Vec<McpCallRecord> = state.mcp_calls.read().await.iter().cloned().collect();
    Json(json!({
        "config": cfg,
        "port": port,
        "endpoint": format!("http://127.0.0.1:{}/mcp", port),
        "authToken": state.auth_token,
        "toolCount": tool_definitions().as_array().map(|a| a.len()).unwrap_or(16),
        "recentCalls": recent_calls,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateMcpConfigReq {
    pub enabled: Option<bool>,
    pub mode: Option<String>,
    pub mode_confirmed_by_user: Option<bool>,
}

pub async fn update_mcp_config(
    State(state): State<Arc<AppState>>,
    Json(body): Json<UpdateMcpConfigReq>,
) -> Response {
    let cur = state.config.read().await.mcp.clone().unwrap_or_default();
    let next_enabled = body.enabled.unwrap_or(cur.enabled);
    let requested_mode = body.mode.as_deref().unwrap_or(cur.mode.as_str());
    let normalized = McpConfig {
        enabled: next_enabled,
        mode: if requested_mode == "full" {
            "full".into()
        } else {
            "readonly".into()
        },
        mode_confirmed_by_user: body.mode_confirmed_by_user.unwrap_or(true),
    };
    let saved_clone = normalized.clone();
    match state
        .commit_config(|cfg| {
            cfg.mcp = Some(saved_clone);
            Ok(())
        })
        .await
    {
        Ok(_) => Json(json!({ "config": normalized })).into_response(),
        Err(e) => e.into_response(),
    }
}

/* ============================================================================
   One-Click MCP Client Auto-Configuration (Cursor / Claude Code / Codex / Windsurf)
   ============================================================================ */

struct McpClientSpec {
    id: &'static str,
    name: &'static str,
    description: &'static str,
    rel_path: &'static [&'static str],
    is_toml: bool,
}

const MCP_CLIENT_SPECS: &[McpClientSpec] = &[
    McpClientSpec {
        id: "cursor",
        name: "Cursor",
        description: "全局 MCP 配置 (~/.cursor/mcp.json)",
        rel_path: &[".cursor", "mcp.json"],
        is_toml: false,
    },
    McpClientSpec {
        id: "claude",
        name: "Claude Code",
        description: "用户级 MCP 配置 (~/.claude.json)",
        rel_path: &[".claude.json"],
        is_toml: false,
    },
    McpClientSpec {
        id: "codex",
        name: "Codex CLI",
        description: "TOML 配置文件 (~/.codex/config.toml)",
        rel_path: &[".codex", "config.toml"],
        is_toml: true,
    },
    McpClientSpec {
        id: "windsurf",
        name: "Windsurf",
        description: "MCP 配置文件 (~/.codeium/windsurf/mcp_config.json)",
        rel_path: &[".codeium", "windsurf", "mcp_config.json"],
        is_toml: false,
    },
];

fn resolve_client_path(spec: &McpClientSpec) -> Option<std::path::PathBuf> {
    let mut p = dirs::home_dir()?;
    for seg in spec.rel_path {
        p.push(seg);
    }
    Some(p)
}

fn inspect_codex_toml(content: &str) -> (bool, Option<&'static str>) {
    let mut in_block = false;
    let mut found = false;
    let mut transport: Option<&'static str> = None;
    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.starts_with('[') && line.ends_with(']') {
            if line == "[mcp_servers.servicedeck]" || line.starts_with("[mcp_servers.servicedeck.")
            {
                in_block = true;
                found = true;
            } else {
                in_block = false;
            }
            continue;
        }
        if in_block {
            if line.starts_with("command") {
                transport = Some("stdio");
            } else if line.starts_with("url") && transport.is_none() {
                transport = Some("http");
            }
        }
    }
    (found, transport)
}

fn remove_codex_toml_block(content: &str) -> String {
    let mut out: Vec<&str> = Vec::new();
    let mut skipping = false;
    for raw_line in content.lines() {
        let trimmed = raw_line.trim();
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            if trimmed == "[mcp_servers.servicedeck]"
                || trimmed.starts_with("[mcp_servers.servicedeck.")
            {
                skipping = true;
                continue;
            } else {
                skipping = false;
            }
        }
        if !skipping {
            out.push(raw_line);
        }
    }
    let joined = out.join("\n");
    joined.trim_end().to_string()
}

fn escape_toml_str(s: &str) -> String {
    s.replace('\\', "\\\\").replace('"', "\\\"")
}

fn inspect_client(spec: &McpClientSpec) -> Value {
    let path_opt = resolve_client_path(spec);
    let Some(path) = path_opt else {
        return json!({
            "id": spec.id,
            "name": spec.name,
            "description": spec.description,
            "configPath": "",
            "dirExists": false,
            "fileExists": false,
            "installed": false,
            "transport": Value::Null,
        });
    };
    let dir_exists = path.parent().map(|d| d.exists()).unwrap_or(false);
    let file_exists = path.exists();
    let mut installed = false;
    let mut transport: Option<&str> = None;

    if file_exists {
        if let Ok(content) = std::fs::read_to_string(&path) {
            if spec.is_toml {
                let (f, t) = inspect_codex_toml(&content);
                installed = f;
                transport = t;
            } else if let Ok(v) = serde_json::from_str::<Value>(&content) {
                if let Some(entry) = v
                    .get("mcpServers")
                    .and_then(|m| m.as_object())
                    .and_then(|m| m.get("servicedeck"))
                {
                    installed = true;
                    if entry.get("command").is_some() {
                        transport = Some("stdio");
                    } else if entry.get("url").is_some() {
                        transport = Some("http");
                    }
                }
            }
        }
    }

    json!({
        "id": spec.id,
        "name": spec.name,
        "description": spec.description,
        "configPath": path.to_string_lossy().to_string(),
        "dirExists": dir_exists,
        "fileExists": file_exists,
        "installed": installed,
        "transport": transport,
    })
}

pub async fn list_mcp_clients() -> impl IntoResponse {
    let clients: Vec<Value> = MCP_CLIENT_SPECS.iter().map(inspect_client).collect();
    let exe_path = std::env::current_exe()
        .ok()
        .map(|p| p.to_string_lossy().to_string());
    Json(json!({
        "clients": clients,
        "exePath": exe_path,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallMcpClientReq {
    pub client_id: String,
    pub transport: Option<String>,
}

pub async fn install_mcp_client(
    State(state): State<Arc<AppState>>,
    Json(body): Json<InstallMcpClientReq>,
) -> Response {
    let Some(spec) = MCP_CLIENT_SPECS.iter().find(|s| s.id == body.client_id) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": format!("不支持的客户端: {}", body.client_id) })),
        )
            .into_response();
    };
    let Some(path) = resolve_client_path(spec) else {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "无法定位用户主目录" })),
        )
            .into_response();
    };

    let transport = match body.transport.as_deref() {
        Some("stdio") => "stdio",
        _ => "http",
    };
    let port = state.server_port.load(Ordering::Relaxed);
    let endpoint = format!("http://127.0.0.1:{}/mcp", port);
    let token = state.auth_token.clone();
    let exe_path = std::env::current_exe()
        .ok()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|| "ServiceDeck.exe".into());

    let res: Result<(), String> = (|| {
        if spec.is_toml {
            let existing = if path.exists() {
                std::fs::read_to_string(&path).map_err(|e| format!("读取配置失败: {}", e))?
            } else {
                String::new()
            };
            let cleaned = remove_codex_toml_block(&existing);
            let block = if transport == "stdio" {
                format!(
                    "[mcp_servers.servicedeck]\ncommand = \"{}\"\nargs = [\"--mcp\"]\n",
                    escape_toml_str(&exe_path)
                )
            } else {
                format!(
                    "[mcp_servers.servicedeck]\nurl = \"{}\"\nhttp_headers = {{ Authorization = \"Bearer {}\" }}\n",
                    escape_toml_str(&endpoint),
                    escape_toml_str(&token)
                )
            };
            let next_content = if cleaned.is_empty() {
                block
            } else {
                format!("{}\n\n{}", cleaned, block)
            };
            crate::storage::atomic_write_file(&path, &next_content)
        } else {
            let mut root: Value = if path.exists() {
                let raw =
                    std::fs::read_to_string(&path).map_err(|e| format!("读取配置失败: {}", e))?;
                if raw.trim().is_empty() {
                    json!({})
                } else {
                    serde_json::from_str(&raw).map_err(|e| {
                        format!(
                            "目标文件 {} 不是合法 JSON（为保护原配置已取消写入）: {}",
                            path.display(),
                            e
                        )
                    })?
                }
            } else {
                json!({})
            };

            let Some(root_obj) = root.as_object_mut() else {
                return Err("目标 JSON 根节点不是对象，已取消写入".into());
            };
            if !root_obj.contains_key("mcpServers") || !root_obj["mcpServers"].is_object() {
                root_obj.insert("mcpServers".into(), json!({}));
            }
            let server_entry = if transport == "stdio" {
                json!({
                    "command": exe_path,
                    "args": ["--mcp"],
                })
            } else if spec.id == "claude" {
                json!({
                    "type": "http",
                    "url": endpoint,
                    "headers": {
                        "Authorization": format!("Bearer {}", token),
                    },
                })
            } else {
                json!({
                    "url": endpoint,
                    "headers": {
                        "Authorization": format!("Bearer {}", token),
                    },
                })
            };
            if let Some(servers) = root_obj.get_mut("mcpServers").and_then(|v| v.as_object_mut()) {
                servers.insert("servicedeck".into(), server_entry);
            }
            let pretty = serde_json::to_string_pretty(&root)
                .map_err(|e| format!("序列化 JSON 失败: {}", e))?;
            crate::storage::atomic_write_file(&path, &format!("{}\n", pretty))
        }
    })();

    match res {
        Ok(()) => Json(json!({
            "ok": true,
            "client": inspect_client(spec),
            "message": format!("已将 ServiceDeck MCP ({}) 写入 {}", transport.to_uppercase(), path.display()),
        }))
        .into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e }))).into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UninstallMcpClientReq {
    pub client_id: String,
}

pub async fn uninstall_mcp_client(Json(body): Json<UninstallMcpClientReq>) -> Response {
    let Some(spec) = MCP_CLIENT_SPECS.iter().find(|s| s.id == body.client_id) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": format!("不支持的客户端: {}", body.client_id) })),
        )
            .into_response();
    };
    let Some(path) = resolve_client_path(spec) else {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "无法定位用户主目录" })),
        )
            .into_response();
    };
    if !path.exists() {
        return Json(json!({ "ok": true, "client": inspect_client(spec) })).into_response();
    }

    let res: Result<(), String> = (|| {
        if spec.is_toml {
            let existing =
                std::fs::read_to_string(&path).map_err(|e| format!("读取配置失败: {}", e))?;
            let cleaned = remove_codex_toml_block(&existing);
            let next = if cleaned.is_empty() {
                String::new()
            } else {
                format!("{}\n", cleaned)
            };
            crate::storage::atomic_write_file(&path, &next)
        } else {
            let raw = std::fs::read_to_string(&path).map_err(|e| format!("读取配置失败: {}", e))?;
            let mut root: Value =
                serde_json::from_str(&raw).map_err(|e| format!("解析 JSON 失败: {}", e))?;
            if let Some(servers) = root
                .get_mut("mcpServers")
                .and_then(|v| v.as_object_mut())
            {
                servers.remove("servicedeck");
            }
            let pretty = serde_json::to_string_pretty(&root)
                .map_err(|e| format!("序列化 JSON 失败: {}", e))?;
            crate::storage::atomic_write_file(&path, &format!("{}\n", pretty))
        }
    })();

    match res {
        Ok(()) => Json(json!({
            "ok": true,
            "client": inspect_client(spec),
            "message": format!("已从 {} 移除 ServiceDeck MCP 配置", spec.name),
        }))
        .into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e }))).into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loopback_url_guard_allows_local_and_rejects_remote() {
        assert!(validate_loopback_url("http://127.0.0.1:8080/health").is_ok());
        assert!(validate_loopback_url("http://localhost:5179/").is_ok());
        assert!(validate_loopback_url("http://[::1]:19527/api/health").is_ok());

        assert!(validate_loopback_url("http://example.com/health").is_err());
        assert!(validate_loopback_url("http://127.0.0.1@evil.com/").is_err());
        assert!(validate_loopback_url("http://192.168.1.10:8080/").is_err());
        assert!(validate_loopback_url("file:///C:/Windows/win.ini").is_err());
    }

    #[test]
    fn tool_definitions_include_runtime_harness_tools() {
        let defs = tool_definitions();
        let arr = defs.as_array().expect("tool_definitions must be an array");
        let names: Vec<&str> = arr
            .iter()
            .filter_map(|v| v.get("name").and_then(|n| n.as_str()))
            .collect();
        assert_eq!(names.len(), 16);
        assert!(names.contains(&"diagnose_service"));
        assert!(names.contains(&"probe_service_http"));
        assert!(names.contains(&"verify_service"));
        assert!(WRITE_TOOLS.contains(&"verify_service"));
        assert!(!WRITE_TOOLS.contains(&"diagnose_service"));
        assert!(!WRITE_TOOLS.contains(&"probe_service_http"));
    }
}
