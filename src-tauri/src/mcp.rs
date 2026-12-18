use crate::process_manager::LaunchPolicy;
use crate::diagnosis::{diagnose_latest_failure, ErrorDiagnosis};
use crate::env_resolver::resolve_service_execution;
use crate::models::{
    now_ms, LogEntry, McpCallRecord, McpConfig, ServiceConfig, ServiceGroup, ServiceRuntime,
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

const DEFAULT_DIAG_EXCERPT_MAX_BYTES: usize = 4096;
const MIN_DIAG_EXCERPT_MAX_BYTES: usize = 256;
const MAX_DIAG_EXCERPT_MAX_BYTES: usize = 16384;
const MAX_LAST_ERROR_BYTES: usize = 512;
const MAX_DIAG_HEADLINE_BYTES: usize = 256;
const MAX_DIAG_DETAIL_BYTES: usize = 512;

fn clip_utf8(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_string();
    }
    let ellipsis_len = '…'.len_utf8();
    if max_bytes <= ellipsis_len {
        return "…".to_string();
    }
    let mut end = max_bytes - ellipsis_len;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    let mut out = text[..end].to_string();
    out.push('…');
    out
}

fn parse_diag_excerpt_options(args: &Value) -> (bool, usize) {
    let include_excerpt = args
        .get("includeLogExcerpt")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let max_bytes = args
        .get("maxBytes")
        .and_then(Value::as_u64)
        .filter(|&v| v > 0)
        .unwrap_or(DEFAULT_DIAG_EXCERPT_MAX_BYTES as u64)
        .clamp(
            MIN_DIAG_EXCERPT_MAX_BYTES as u64,
            MAX_DIAG_EXCERPT_MAX_BYTES as u64,
        ) as usize;
    (include_excerpt, max_bytes)
}

fn collect_bounded_error_logs(err_entries: &[&LogEntry], max_bytes: usize) -> Vec<String> {
    if err_entries.is_empty() || max_bytes == 0 {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut used = 0usize;
    for l in err_entries.iter().rev() {
        let mut line = format!("[{}][{}] {}", format_ts_short(l.ts), l.level, l.plain);
        let sep = usize::from(!out.is_empty());
        if used + sep + line.len() > max_bytes {
            if !out.is_empty() {
                break;
            }
            line = clip_utf8(&line, max_bytes);
        }
        used += sep + line.len();
        out.push(line);
    }
    out.reverse();
    out
}

fn build_mcp_diagnosis_bundle(
    logs: &[LogEntry],
    raw_diag: Option<&ErrorDiagnosis>,
    include_excerpt: bool,
    max_bytes: usize,
) -> (Value, Vec<u64>, Option<Vec<String>>) {
    let mut err_entries: Vec<&LogEntry> = logs
        .iter()
        .filter(|l| l.level == "ERROR")
        .rev()
        .take(12)
        .collect();
    err_entries.reverse();
    let recent_error_log_ids: Vec<u64> = err_entries.iter().map(|l| l.id).collect();

    if !include_excerpt {
        let diag_val = match raw_diag {
            Some(d) => {
                let mut val = serde_json::to_value(d).unwrap_or(Value::Null);
                if let Some(obj) = val.as_object_mut() {
                    obj.insert(
                        "headline".into(),
                        Value::String(clip_utf8(&d.headline, MAX_DIAG_HEADLINE_BYTES)),
                    );
                    obj.insert(
                        "detail".into(),
                        Value::String(clip_utf8(&d.detail, MAX_DIAG_DETAIL_BYTES)),
                    );
                    obj.remove("copyText");
                }
                val
            }
            None => Value::Null,
        };
        return (diag_val, recent_error_log_ids, None);
    }

    let mut copy_used = 0usize;
    let diag_val = match raw_diag {
        Some(d) => {
            let copy_budget = max_bytes / 2;
            let clipped_copy = clip_utf8(&d.copy_text, copy_budget);
            copy_used = clipped_copy.len();
            let mut val = serde_json::to_value(d).unwrap_or(Value::Null);
            if let Some(obj) = val.as_object_mut() {
                obj.insert(
                    "headline".into(),
                    Value::String(clip_utf8(&d.headline, MAX_DIAG_HEADLINE_BYTES)),
                );
                obj.insert(
                    "detail".into(),
                    Value::String(clip_utf8(&d.detail, MAX_DIAG_DETAIL_BYTES)),
                );
                obj.insert("copyText".into(), Value::String(clipped_copy));
            }
            val
        }
        None => Value::Null,
    };
    let logs_budget = max_bytes.saturating_sub(copy_used);
    let recent_error_logs = collect_bounded_error_logs(&err_entries, logs_budget);
    (diag_val, recent_error_log_ids, Some(recent_error_logs))
}

struct BuiltinToolMeta {
    name: String,
    is_write: bool,
    schema: Value,
}

fn builtin_tool_catalog() -> &'static [BuiltinToolMeta] {
    static TOOLS: OnceLock<Vec<BuiltinToolMeta>> = OnceLock::new();
    TOOLS.get_or_init(|| {
        let raw: Vec<Value> = serde_json::from_str(include_str!("../../shared/mcp-tools.json"))
            .expect("valid built-in MCP tool catalog");
        raw.into_iter()
            .map(|item| {
                let name = item["name"].as_str().unwrap_or_default().to_string();
                let is_write = item["access"].as_str() == Some("write");
                let schema = json!({
                    "name": item["name"],
                    "description": item["description"],
                    "inputSchema": item["inputSchema"],
                });
                BuiltinToolMeta {
                    name,
                    is_write,
                    schema,
                }
            })
            .collect()
    })
}

pub fn is_write_tool(name: &str) -> bool {
    builtin_tool_catalog()
        .iter()
        .any(|tool| tool.is_write && tool.name == name)
}

pub fn builtin_tools(mode: &str) -> Vec<Value> {
    builtin_tool_catalog()
        .iter()
        .filter(|tool| mode == "full" || !tool.is_write)
        .map(|tool| tool.schema.clone())
        .collect()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LoopbackProbeResult {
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

pub(crate) fn resolve_service_probe_url(
    svc: &ServiceConfig,
    rt: Option<&ServiceRuntime>,
    raw_path: &str,
) -> Result<String, String> {
    if let Some(raw_entry) = rt
        .and_then(|r| r.entry_url.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let mut normalized = raw_entry.to_string();
        if let Ok(mut u) = reqwest::Url::parse(&normalized) {
            if matches!(u.host_str(), Some("0.0.0.0") | Some("::")) {
                let _ = u.set_host(Some("127.0.0.1"));
                normalized = u.to_string();
            }
        }
        return Ok(crate::frontend_analyzer::join_service_entry_url(
            &normalized,
            Some(raw_path),
        ));
    }
    if let Some(port) = rt
        .and_then(|r| r.actual_port.or(r.detected_port))
        .or(svc.port)
    {
        let eff_bp = crate::frontend_analyzer::resolve_effective_service_base_path(svc);
        let base_entry =
            crate::frontend_analyzer::build_entry_url(port, eff_bp.as_deref(), "127.0.0.1");
        return Ok(crate::frontend_analyzer::join_service_entry_url(
            &base_entry,
            Some(raw_path),
        ));
    }
    Err(format!(
        "服务「{}」未配置端口且尚未探测到监听端口，请传入显式 `url` 或为服务配置端口。",
        svc.name
    ))
}

pub(crate) async fn run_loopback_http_probe(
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
    use_wsl: bool,
) -> Vec<String> {
    let mut steps = Vec::new();
    if let Some(diag) = diagnosis {
        if diag.category == "port_conflict" {
            if let Some(port) = diag.conflict_port {
                steps.push(if use_wsl {
                    format!("在服务的 WSL 发行版内检查端口 {port} 的占用，或切换端口。")
                } else {
                    format!("调用 kill_port(port={port}) 释放冲突端口，或修改服务端口后重试。")
                });
            }
        } else if diag.category == "jdk_mismatch" {
            steps.push(if use_wsl { "在服务的 WSL 发行版内切换到匹配的 JDK。" } else {
                "调用 list_runtimes 查看可用 JDK，并为该服务切换匹配版本的 JDK。"
            }.into());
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
    if q.is_empty() {
        return Err("请提供编排组名称或 ID".into());
    }
    if let Some(g) = groups.iter().find(|g| g.id == q) {
        return Ok(g);
    }
    let lower = q.to_lowercase();
    let mut matches: Vec<_> = groups.iter().filter(|g| g.name.to_lowercase() == lower).collect();
    if matches.is_empty() {
        matches = groups.iter().filter(|g| g.name.to_lowercase().contains(&lower)).collect();
    }
    match matches.as_slice() {
        [group] => Ok(*group),
        [] => Err(format!("未找到匹配的编排组「{}」", q)),
        _ => Err(format!("「{}」匹配多个编排组，请指定编排组 ID", q)),
    }
}

fn verify_action(args: &Value) -> Result<&str, String> {
    match args.get("action") {
        None => Ok("restart"),
        Some(Value::String(action))
            if matches!(action.as_str(), "restart" | "ensure_running" | "start" | "check_only") =>
        {
            Ok(action.as_str())
        }
        _ => Err("无效的 action，请指定 restart、ensure_running、start 或 check_only".into()),
    }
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

    if mcp_cfg.mode != "full" && is_write_tool(name) {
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
                        "readiness": rt.and_then(|r| r.readiness.as_ref()),
                        "pid": rt.filter(|r| r.wsl_distro.is_none()).and_then(|r| r.pid),
                        "lastError": rt.and_then(|r| r.last_error.clone()),
                        "activePreset": rt.and_then(|r| r.active_preset_name.clone()).or_else(|| {
                            s.active_preset_id.as_deref().and_then(|pid| s.presets.iter().find(|p| p.id == pid).map(|p| p.name.clone()))
                        }),
                        "availablePresets": s.presets.iter().map(|p| &p.name).collect::<Vec<_>>(),
                        "port": rt.and_then(|r| r.actual_port.or(r.detected_port)).or(s.port),
                        "configuredPort": rt.and_then(|r| r.configured_port).or(s.port),
                        "actualPort": rt.and_then(|r| r.actual_port),
                        "basePath": s.base_path,
                        "entryUrl": rt.and_then(|r| r.entry_url.as_ref()),
                        "urls": rt.map(|r| &r.detected_urls),
                        "startupDurationMs": rt.and_then(|r| r.startup_duration_ms),
                        "prevStartupDurationMs": rt.and_then(|r| r.prev_startup_duration_ms),
                        "errorCount": rt.map(|r| r.error_count).unwrap_or(0),
                        "warnCount": rt.map(|r| r.warn_count).unwrap_or(0),
                        "logCount": rt.map(|r| r.log_count).unwrap_or(0),
                        "memoryMb": rt.and_then(|r| r.memory_mb),
                    })
                })
                .collect();
            Ok(serde_json::to_string(&list).unwrap_or_else(|_| "[]".into()))
        }

        "list_groups" => {
            let rts = state.pm.get_all_runtimes(&cfg.services).await;
            let list: Vec<Value> = cfg
                .groups
                .iter()
                .map(|g| {
                    let edges: Vec<Value> = g
                        .items
                        .iter()
                        .flat_map(|it| {
                            it.depends_on
                                .iter()
                                .map(|dep| json!({ "from": dep, "to": it.service_id }))
                        })
                        .collect();
                    let members: Vec<Value> = g
                        .items
                        .iter()
                        .map(|it| {
                            let svc = cfg.services.iter().find(|s| s.id == it.service_id);
                            let rt = rts.get(&it.service_id);
                            let blocked_reason = rt
                                .filter(|r| r.status == ServiceRuntimeStatus::Stopped)
                                .and_then(|r| r.last_error.as_deref());
                            json!({
                                "serviceId": it.service_id,
                                "name": svc.map(|s| s.name.as_str()).unwrap_or(&it.service_id),
                                "status": rt.map(|r| &r.status),
                                "readiness": rt.and_then(|r| r.readiness.as_ref()),
                                "dependsOn": it.depends_on,
                                "blockedReason": blocked_reason,
                            })
                        })
                        .collect();
                    json!({
                        "id": g.id,
                        "name": g.name,
                        "launchMode": g.launch_mode,
                        "defaultPresetName": g.default_preset_name,
                        "dependencyEdges": edges,
                        "members": members,
                    })
                })
                .collect();
            Ok(serde_json::to_string(&list).unwrap_or_else(|_| "[]".into()))
        }

        "get_service_status" => {
            let query = args.get("service").and_then(|v| v.as_str()).unwrap_or("");
            let svc = find_service(&cfg.services, query)?;
            let rt = state.pm.get_runtime(&svc.id).await;
            if args.get("detail").and_then(Value::as_str) != Some("full") {
                return Ok(json!({
                    "service": { "id": svc.id, "name": svc.name },
                    "runtime": {
                        "status": rt.status,
                        "pid": rt.pid.filter(|_| rt.wsl_distro.is_none()),
                        "port": rt.actual_port.or(rt.detected_port).or(svc.port),
                        "configuredPort": rt.configured_port.or(svc.port),
                        "actualPort": rt.actual_port,
                        "entryUrl": rt.entry_url,
                        "lastError": rt.last_error,
                        "errorCount": rt.error_count,
                        "warnCount": rt.warn_count
                    }
                }).to_string());
            }
            let all_runtimes = discover_all_runtimes(&cfg).await;
            let preview = resolve_service_execution(svc, &cfg, None, None, &all_runtimes).preview;
            let recent_logs = state.pm.get_logs(&svc.id, Some(15)).await;
            let tail: Vec<String> = recent_logs
                .iter()
                .map(|l| format!("[{}][{}] {}", format_ts_short(l.ts), l.level, l.plain))
                .collect();

            Ok(serde_json::to_string(&json!({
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
                .unwrap_or(40)
                .clamp(1, 1000) as usize;

            let mut entries = if !svc_query.is_empty() {
                let svc = find_service(&cfg.services, svc_query)?;
                state.pm.get_logs(&svc.id, None).await
            } else if !grp_query.is_empty() {
                let grp = find_group(&cfg.groups, grp_query)?;
                state.pm.get_group_logs(grp).await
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

            let after_id = args.get("afterId").and_then(Value::as_u64);
            if let Some(id) = after_id {
                entries.retain(|e| e.id > id);
            }
            let total = entries.len();
            if total == 0 {
                return Ok(format!("没有匹配的新日志（afterId={}）", after_id.unwrap_or(0)));
            }
            if after_id.is_none() {
                entries.reverse();
            }
            let max_bytes = args.get("maxBytes").and_then(Value::as_u64)
                .unwrap_or(8192).clamp(256, 65536) as usize;
            let mut used = 0;
            let mut cursor = 0;
            let mut lines = Vec::new();
            for e in entries.into_iter().take(tail) {
                let source = if svc_query.is_empty() {
                    format!("[{}]", svc_name_map.get(e.service_id.as_str()).copied().unwrap_or(&e.service_id))
                } else {
                    String::new()
                };
                let mut line = format!("[{}]{}[{}] {}", format_ts_short(e.ts), source, e.level, e.plain);
                let separator = usize::from(!lines.is_empty());
                if used + separator + line.len() > max_bytes {
                    if !lines.is_empty() {
                        break;
                    }
                    let mut end = max_bytes - '…'.len_utf8();
                    while !line.is_char_boundary(end) { end -= 1; }
                    line.truncate(end);
                    line.push('…');
                }
                used += separator + line.len();
                lines.push(line);
                cursor = cursor.max(e.id);
            }
            if after_id.is_none() {
                lines.reverse();
            }
            Ok(format!("--- {}/{} 条 · afterId={} ---\n{}", lines.len(), total, cursor, lines.join("\n")))
        }

        "list_ports" => {
            let mut ports = list_listening_ports(&cfg.services).await?;
            if let Some(p) = args.get("port").and_then(|v| v.as_u64()) {
                ports.retain(|x| x.port == p as u16);
            }
            Ok(serde_json::to_string(&ports).unwrap_or_else(|_| "[]".into()))
        }

        "list_runtimes" => {
            let installed = discover_all_runtimes(&cfg).await;
            Ok(serde_json::to_string(&json!({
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
            Ok(serde_json::to_string(&json!({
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
            Ok(serde_json::to_string(&json!({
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
            let wait_for_ready = args
                .get("waitForReady")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            if wait_for_ready {
                let wait_timeout_ms = args
                    .get("waitTimeoutMs")
                    .and_then(|v| v.as_u64())
                    .map(|n| n.clamp(2_000, 120_000))
                    .unwrap_or(60_000);
                let start_result = state
                    .pm
                    .start_group(
                        grp.clone(),
                        cfg.clone(),
                        crate::process_manager::StartGroupOptions {
                            preset_name_override: preset,
                            wait_for_all_ready: true,
                            wait_timeout_ms: Some(wait_timeout_ms),
                            target_service_id: None,
                        },
                    )
                    .await;
                let latest_cfg = state.config.read().await.clone();
                let rts = state.pm.get_all_runtimes(&latest_cfg.services).await;
                let mut all_passed = !grp.items.is_empty();
                let mut failed_names: Vec<String> = Vec::new();
                let members: Vec<Value> = grp
                    .items
                    .iter()
                    .map(|it| {
                        let svc = latest_cfg.services.iter().find(|s| s.id == it.service_id);
                        let rt = rts.get(&it.service_id);
                        let outcome = start_result.members.get(&it.service_id);
                        let is_run = rt
                            .map(|r| r.status == ServiceRuntimeStatus::Running)
                            .unwrap_or(false);
                        let timed_out = outcome
                            .map(|o| {
                                o.wait_outcome
                                    == crate::process_manager::GroupMemberWaitStatus::Timeout
                            })
                            .unwrap_or(false);
                        let wait_outcome = outcome
                            .map(|o| o.wait_outcome.clone())
                            .unwrap_or(if is_run {
                                crate::process_manager::GroupMemberWaitStatus::Ready
                            } else {
                                crate::process_manager::GroupMemberWaitStatus::Failed
                            });
                        let member_passed = is_run
                            && !timed_out
                            && matches!(
                                wait_outcome,
                                crate::process_manager::GroupMemberWaitStatus::Ready
                                    | crate::process_manager::GroupMemberWaitStatus::AlreadyRunning
                            );
                        let svc_name = svc.map(|s| s.name.as_str()).unwrap_or(&it.service_id);
                        if !member_passed {
                            all_passed = false;
                            let st_str = if timed_out {
                                "timeout".to_string()
                            } else {
                                rt.map(|r| format!("{:?}", r.status).to_lowercase())
                                    .unwrap_or_else(|| "stopped".into())
                            };
                            failed_names.push(format!("{}({})", svc_name, st_str));
                        }
                        let blocked_reason = if !member_passed {
                            outcome
                                .and_then(|o| o.reason.as_deref())
                                .or_else(|| {
                                    rt.and_then(|r| {
                                        r.readiness
                                            .as_ref()
                                            .and_then(|rd| rd.reason.as_deref())
                                            .or(r.last_error.as_deref())
                                    })
                                })
                        } else {
                            None
                        };
                        json!({
                            "serviceId": it.service_id,
                            "name": svc_name,
                            "status": rt.map(|r| &r.status).unwrap_or(&ServiceRuntimeStatus::Stopped),
                            "waitOutcome": wait_outcome,
                            "timedOut": timed_out,
                            "readiness": rt.and_then(|r| r.readiness.as_ref()),
                            "port": rt.and_then(|r| r.actual_port.or(r.detected_port)).or_else(|| svc.and_then(|s| s.port)),
                            "entryUrl": rt.and_then(|r| r.entry_url.as_ref()),
                            "blockedReason": blocked_reason,
                        })
                    })
                    .collect();
                let verdict = if all_passed { "pass" } else { "fail" };
                let summary = if all_passed {
                    format!("编排组「{}」全部 {} 个服务已按依赖就绪", grp.name, members.len())
                } else {
                    format!("编排组「{}」未全部就绪：{}", grp.name, failed_names.join("、"))
                };
                return Ok(serde_json::to_string(&json!({
                    "group": { "id": grp.id, "name": grp.name },
                    "verdict": verdict,
                    "summary": summary,
                    "members": members,
                }))
                .unwrap_or_default());
            }
            let pm = Arc::clone(&state.pm);
            let cfg_clone = cfg.clone();
            tokio::spawn(pm.start_group(
                grp,
                cfg_clone,
                crate::process_manager::StartGroupOptions {
                    preset_name_override: preset,
                    ..Default::default()
                },
            ));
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
            let (include_excerpt, max_bytes) = parse_diag_excerpt_options(args);
            let rts = state.pm.get_all_runtimes(&cfg.services).await;
            let rt_owned = rts
                .get(&svc.id)
                .cloned()
                .unwrap_or_else(|| ServiceRuntime::stopped(svc.id.clone()));
            let all_logs = state.pm.get_logs(&svc.id, None).await;
            let after_id = args
                .get("afterId")
                .and_then(|v| v.as_u64())
                .filter(|&n| n > 0);
            let logs: Vec<LogEntry> = match after_id {
                Some(aid) => all_logs.iter().filter(|l| l.id > aid).cloned().collect(),
                None => all_logs.clone(),
            };
            let latest_log_id = all_logs.last().map(|l| l.id);
            let raw_diag = diagnose_latest_failure(&logs, Some(&svc), Some(&rt_owned), true);
            let (diag_out, recent_error_log_ids, recent_error_logs) =
                build_mcp_diagnosis_bundle(&logs, raw_diag.as_ref(), include_excerpt, max_bytes);
            let port = rt_owned.actual_port.or(rt_owned.detected_port).or(svc.port);
            let healthy = rt_owned.status == ServiceRuntimeStatus::Running
                && raw_diag.is_none()
                && rt_owned.error_count == 0;
            let next_steps = build_suggested_next_steps(
                &rt_owned.status,
                raw_diag.as_ref(),
                port.is_some(),
                rt_owned.wsl_distro.is_some() || svc.wsl_distro.is_some(),
            );
            let last_error = rt_owned
                .last_error
                .as_deref()
                .map(|s| clip_utf8(s, MAX_LAST_ERROR_BYTES));

            let mut payload = json!({
                "service": {
                    "id": svc.id,
                    "name": svc.name,
                    "type": svc.r#type,
                    "port": port,
                    "configuredPort": rt_owned.configured_port.or(svc.port),
                    "actualPort": rt_owned.actual_port,
                    "basePath": svc.base_path,
                    "entryUrl": rt_owned.entry_url,
                    "urls": rt_owned.detected_urls,
                },
                "status": rt_owned.status,
                "readiness": &rt_owned.readiness,
                "healthy": healthy,
                "exitCode": rt_owned.exit_code,
                "startupDurationMs": rt_owned.startup_duration_ms,
                "latestLogId": latest_log_id,
                "startupTimeline": {
                    "startedAt": rt_owned.started_at,
                    "readyAt": rt_owned.ready_at,
                    "stoppedAt": rt_owned.stopped_at,
                    "startupDurationMs": rt_owned.startup_duration_ms,
                    "prevStartupDurationMs": rt_owned.prev_startup_duration_ms,
                    "exitCode": rt_owned.exit_code,
                    "readiness": &rt_owned.readiness,
                },
                "errorCount": rt_owned.error_count,
                "warnCount": rt_owned.warn_count,
                "lastError": last_error,
                "diagnosis": diag_out,
                "recentErrorLogIds": recent_error_log_ids,
                "suggestedNextSteps": next_steps,
            });
            if let Some(err_logs) = recent_error_logs {
                if let Some(obj) = payload.as_object_mut() {
                    obj.insert("recentErrorLogs".into(), json!(err_logs));
                }
            }

            Ok(serde_json::to_string(&payload).unwrap_or_default())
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
            Ok(serde_json::to_string(&probe).unwrap_or_default())
        }

        "verify_service" => {
            let query = args.get("service").and_then(|v| v.as_str()).unwrap_or("");
            let svc = find_service(&cfg.services, query)?.clone();
            let action = verify_action(args)?;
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
            let cur_rts = state.pm.get_all_runtimes(&cfg.services).await;
            let prev_rt = cur_rts.get(&svc.id);
            let prev_status = prev_rt
                .map(|r| r.status.clone())
                .unwrap_or(ServiceRuntimeStatus::Stopped);
            let prev_started_at = prev_rt.and_then(|r| r.started_at);
            let prev_error_count = prev_rt.map(|r| r.error_count).unwrap_or(0);
            let prev_startup_duration_ms = prev_rt.and_then(|r| r.startup_duration_ms);
            let prev_had_non_running_failure = prev_rt
                .map(|r| {
                    r.status == ServiceRuntimeStatus::Error
                        || matches!(
                            r.readiness.as_ref().map(|rd| &rd.status),
                            Some(crate::models::ServiceReadinessStatus::Timeout)
                                | Some(crate::models::ServiceReadinessStatus::Failed)
                        )
                })
                .unwrap_or(false);
            let cur_running = prev_status == ServiceRuntimeStatus::Running;
            let already_starting = prev_status == ServiceRuntimeStatus::Starting;
            let should_launch = action == "restart"
                || action == "start"
                || (action == "ensure_running" && !cur_running && !already_starting);

            if let Some(pid) = preset_id.as_ref().filter(|_| should_launch) {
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
                    .start_with_policy(
                        latest_svc, fresh_cfg, preset_id, preset_name, clear_prev,
                        if action == "ensure_running" { LaunchPolicy::Ensure } else { LaunchPolicy::Replace },
                    )
                    .await?;
            }
            if should_launch || (action == "ensure_running" && already_starting) {
                state.pm.wait_for_ready(&svc.id, wait_timeout_ms).await;
            }

            let latest_cfg = state.config.read().await.clone();
            let latest_svc = latest_cfg
                .services
                .iter()
                .find(|s| s.id == svc.id)
                .cloned()
                .unwrap_or(svc);
            let mut rt_owned = state.pm.get_runtime(&latest_svc.id).await;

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
                    // Let stdout/stderr pipes emitted while serving the HTTP probe settle before re-reading runtime & logs
                    tokio::time::sleep(Duration::from_millis(60)).await;
                    rt_owned = state.pm.get_runtime(&latest_svc.id).await;
                }
            }

            let logs = state.pm.get_logs(&latest_svc.id, None).await;

            let (include_excerpt, max_bytes) = parse_diag_excerpt_options(args);
            let raw_diag = diagnose_latest_failure(&logs, Some(&latest_svc), Some(&rt_owned), true);
            let (diagnosis, recent_error_log_ids, recent_error_logs) =
                build_mcp_diagnosis_bundle(&logs, raw_diag.as_ref(), include_excerpt, max_bytes);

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
                let reason = raw_diag
                    .as_ref()
                    .map(|d| format!(", 根因: {}", d.headline))
                    .or_else(|| {
                        rt_owned
                            .readiness
                            .as_ref()
                            .and_then(|r| r.reason.as_deref())
                            .map(|msg| format!(", {}", msg))
                    })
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

            let current_healthy =
                verdict == "pass" && rt_owned.error_count == 0 && raw_diag.is_none();
            let instance_changed = should_launch
                && (rt_owned.started_at != prev_started_at
                    || prev_status != ServiceRuntimeStatus::Running);
            let resolved_previous_failure = current_healthy
                && (prev_had_non_running_failure
                    || (prev_error_count > 0 && instance_changed));

            let mut payload = json!({
                "verdict": verdict,
                "summary": summary,
                "service": {
                    "id": latest_svc.id,
                    "name": latest_svc.name,
                    "type": latest_svc.r#type,
                },
                "action": action,
                "status": rt_owned.status,
                "readiness": rt_owned.readiness,
                "pid": rt_owned.pid.filter(|_| rt_owned.wsl_distro.is_none()),
                "port": rt_owned.actual_port.or(rt_owned.detected_port).or(latest_svc.port),
                "configuredPort": rt_owned.configured_port.or(latest_svc.port),
                "actualPort": rt_owned.actual_port,
                "entryUrl": rt_owned.entry_url,
                "urls": rt_owned.detected_urls,
                "startupDurationMs": rt_owned.startup_duration_ms,
                "errorCount": rt_owned.error_count,
                "warnCount": rt_owned.warn_count,
                "comparison": {
                    "previousStatus": prev_status,
                    "previousErrorCount": prev_error_count,
                    "previousStartupDurationMs": prev_startup_duration_ms,
                    "resolvedPreviousFailure": resolved_previous_failure,
                },
                "httpProbe": http_probe,
                "diagnosis": diagnosis,
                "recentErrorLogIds": recent_error_log_ids,
            });
            if let Some(err_logs) = recent_error_logs {
                if let Some(obj) = payload.as_object_mut() {
                    obj.insert("recentErrorLogs".into(), json!(err_logs));
                }
            }

            Ok(serde_json::to_string(&payload).unwrap_or_default())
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
                    "instructions": "Discover local services with list_services. For failures, start with diagnose_service. Use get_logs for more evidence."
                }
            })
        }
        "ping" => json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
        "tools/list" => {
            let mut tools = builtin_tools(&mcp_cfg.mode);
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
            let port = state.server_port.load(Ordering::Relaxed);
            let is_upstream = state
                .mcp_gateway
                .resolve_upstream_target(&servers, tool_name, port)
                .await
                .is_some();

            if is_upstream {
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
        "toolCount": builtin_tools(&cfg.mode).len(),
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
    fn invalid_actions_and_ambiguous_groups_do_not_default_to_writes() {
        assert_eq!(verify_action(&json!({})).unwrap(), "restart");
        for value in [json!("check-only"), json!(null), json!(""), json!(false)] {
            assert!(verify_action(&json!({"action":value})).is_err());
        }
        let groups: Vec<ServiceGroup> = serde_json::from_value(json!([
            {"id":"a","name":"site-dev"}, {"id":"b","name":"site-qa"}
        ])).unwrap();
        assert!(find_group(&groups, " ").is_err());
        assert!(find_group(&groups, "site").is_err());
        assert_eq!(find_group(&groups, "b").unwrap().name, "site-qa");
        assert_eq!(find_group(&groups, "DEV").unwrap().id, "a");
    }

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
        let arr = builtin_tools("full");
        let names: Vec<&str> = arr
            .iter()
            .filter_map(|v| v.get("name").and_then(|n| n.as_str()))
            .collect();
        assert_eq!(names.len(), 16);
        assert!(names.contains(&"diagnose_service"));
        assert!(names.contains(&"probe_service_http"));
        assert!(names.contains(&"verify_service"));
        assert!(is_write_tool("verify_service"));
        assert!(!is_write_tool("diagnose_service"));
        assert!(!is_write_tool("probe_service_http"));
    }

    #[test]
    fn diagnosis_bundle_omits_excerpts_by_default_and_caps_bytes_when_enabled() {
        let logs: Vec<LogEntry> = (1..=12)
            .map(|id| LogEntry {
                id,
                service_id: "svc-1".into(),
                ts: 1_760_000_000_000 + id,
                stream: "stderr".into(),
                level: "ERROR".into(),
                raw: format!("Error line {} {}", id, "你".repeat(350)),
                plain: format!("Error line {} {}", id, "你".repeat(350)),
            })
            .collect();
        let diag = ErrorDiagnosis {
            category: "generic_error".into(),
            badge: "错误".into(),
            headline: "boom".into(),
            detail: "detail".into(),
            suggestion: None,
            stack_frame: Some("at App.main(App.java:10)".into()),
            conflict_port: None,
            entry_id: 12,
            copy_text: "x".repeat(5000),
        };

        let (compact, ids, no_logs) =
            build_mcp_diagnosis_bundle(&logs, Some(&diag), false, DEFAULT_DIAG_EXCERPT_MAX_BYTES);
        assert!(compact.get("copyText").is_none());
        assert_eq!(compact.get("entryId").and_then(Value::as_u64), Some(12));
        assert_eq!(ids.len(), 12);
        assert!(no_logs.is_none());

        let (with_excerpt, _, some_logs) =
            build_mcp_diagnosis_bundle(&logs, Some(&diag), true, 1024);
        let copy_text = with_excerpt
            .get("copyText")
            .and_then(Value::as_str)
            .unwrap_or("");
        let err_logs = some_logs.unwrap_or_default();
        assert!(!copy_text.is_empty());
        assert!(!err_logs.is_empty());
        let joined_logs = err_logs.join("\n");
        assert!(copy_text.len() + joined_logs.len() <= 1024);
    }
}
