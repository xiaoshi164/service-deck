use crate::mcp_gateway::McpUpstreamServerStatus;
use crate::mcp_hub::{check_client_config_parse_errors_in, current_gateway_meta, home_dir_path};
use crate::mcp_schema::{is_valid_exposed_mcp_tool_name, validate_and_sanitize_tool_schema};
use crate::models::now_ms;
use crate::server::AppState;
use crate::updater::current_version;
use axum::extract::State;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

fn collect_isolated_tools(statuses: &HashMap<String, McpUpstreamServerStatus>) -> Vec<Value> {
    let mut out = Vec::new();
    for st in statuses.values() {
        if st.state != "connected" {
            continue;
        }
        for tool in &st.tools {
            if tool.schema_valid == Some(false) {
                let first_err = tool
                    .schema_issues
                    .as_ref()
                    .and_then(|arr| arr.iter().find(|i| i.severity == "error"));
                out.push(json!({
                    "serverId": st.server_id,
                    "serverName": st.server_name,
                    "toolName": tool.name,
                    "exposedName": tool.exposed_name,
                    "issuePath": first_err.map(|e| e.path.as_str()).unwrap_or("inputSchema"),
                    "reason": first_err
                        .map(|e| e.message.as_str())
                        .or(tool.isolated_reason.as_deref())
                        .unwrap_or("参数 Schema 定义不合法"),
                }));
            }
        }
    }
    out
}

fn fail_response(
    endpoint: &str,
    status_code: Option<u16>,
    latency_ms: u64,
    server_version: Option<&str>,
    error: &str,
    checked_at: u64,
    steps: &[Value],
) -> Response {
    let mut body = json!({
        "ok": false,
        "endpoint": endpoint,
        "latencyMs": latency_ms,
        "error": error,
        "checkedAt": checked_at,
        "steps": steps,
    });
    if let Some(code) = status_code {
        body["statusCode"] = json!(code);
    }
    if let Some(ver) = server_version {
        body["serverVersion"] = json!(ver);
    }
    Json(body).into_response()
}

pub async fn ping_mcp_hub_gateway(State(state): State<Arc<AppState>>) -> Response {
    let (_enabled, _port, endpoint, token) = current_gateway_meta(&state).await;
    let started = Instant::now();
    let checked_at = now_ms();
    let mut steps: Vec<Value> = Vec::new();

    // Stage 1: Client config parse check
    let cfg_t = Instant::now();
    let cfg_errs = tokio::task::spawn_blocking(|| {
        home_dir_path()
            .map(|h| check_client_config_parse_errors_in(&h))
            .unwrap_or_default()
    })
    .await
    .unwrap_or_default();
    if !cfg_errs.is_empty() {
        steps.push(json!({
            "id": "client_configs",
            "label": "客户端配置文件解析",
            "status": "warn",
            "detail": cfg_errs.join("；"),
            "durationMs": cfg_t.elapsed().as_millis() as u64,
        }));
    } else {
        steps.push(json!({
            "id": "client_configs",
            "label": "客户端配置文件解析",
            "status": "pass",
            "detail": "本机已检测客户端配置文件格式均有效",
            "durationMs": cfg_t.elapsed().as_millis() as u64,
        }));
    }

    let client = match reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(12))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            let err_msg = format!("初始化 HTTP 客户端失败: {}", e);
            steps.push(json!({
                "id": "connectivity_auth",
                "label": "网关连通性、鉴权与 initialize 握手",
                "status": "fail",
                "detail": &err_msg,
            }));
            return fail_response(
                &endpoint,
                None,
                started.elapsed().as_millis() as u64,
                None,
                &err_msg,
                checked_at,
                &steps,
            );
        }
    };

    // Stage 2: initialize
    let init_t = Instant::now();
    let init_body = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2025-03-26",
            "capabilities": {},
            "clientInfo": { "name": "servicedeck-self-probe", "version": current_version() }
        }
    });
    let init_resp = match client
        .post(&endpoint)
        .header("Content-Type", "application/json")
        .header("Accept", "application/json, text/event-stream")
        .header("Authorization", format!("Bearer {}", token))
        .body(init_body.to_string())
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            let err_msg = format!("连接网关失败: {}", e);
            steps.push(json!({
                "id": "connectivity_auth",
                "label": "网关连通性、鉴权与 initialize 握手",
                "status": "fail",
                "detail": &err_msg,
                "durationMs": init_t.elapsed().as_millis() as u64,
            }));
            return fail_response(
                &endpoint,
                None,
                started.elapsed().as_millis() as u64,
                None,
                &err_msg,
                checked_at,
                &steps,
            );
        }
    };

    let status_code = init_resp.status().as_u16();
    let session_id = init_resp
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let init_text = init_resp.text().await.unwrap_or_default();

    if status_code < 200 || status_code >= 300 {
        let mut err_msg = format!("HTTP {}", status_code);
        if let Ok(parsed) = serde_json::from_str::<Value>(&init_text) {
            if let Some(m) = parsed
                .get("error")
                .and_then(|e| e.get("message"))
                .and_then(|v| v.as_str())
            {
                err_msg = m.to_string();
            }
        } else if !init_text.trim().is_empty() {
            err_msg = format!(
                "HTTP {}: {}",
                status_code,
                init_text.chars().take(180).collect::<String>()
            );
        }
        steps.push(json!({
            "id": "connectivity_auth",
            "label": "网关连通性、鉴权与 initialize 握手",
            "status": "fail",
            "detail": &err_msg,
            "durationMs": init_t.elapsed().as_millis() as u64,
        }));
        return fail_response(
            &endpoint,
            Some(status_code),
            started.elapsed().as_millis() as u64,
            None,
            &err_msg,
            checked_at,
            &steps,
        );
    }

    let init_json = match serde_json::from_str::<Value>(&init_text) {
        Ok(v) => v,
        Err(_) => {
            let err_msg = "initialize 返回非 JSON 响应";
            steps.push(json!({
                "id": "connectivity_auth",
                "label": "网关连通性、鉴权与 initialize 握手",
                "status": "fail",
                "detail": err_msg,
                "durationMs": init_t.elapsed().as_millis() as u64,
            }));
            return fail_response(
                &endpoint,
                Some(status_code),
                started.elapsed().as_millis() as u64,
                None,
                err_msg,
                checked_at,
                &steps,
            );
        }
    };
    if let Some(rpc_err) = init_json.get("error") {
        let err_msg = rpc_err
            .get("message")
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .unwrap_or_else(|| rpc_err.to_string());
        steps.push(json!({
            "id": "connectivity_auth",
            "label": "网关连通性、鉴权与 initialize 握手",
            "status": "fail",
            "detail": format!("JSON-RPC 错误: {}", err_msg),
            "durationMs": init_t.elapsed().as_millis() as u64,
        }));
        return fail_response(
            &endpoint,
            Some(status_code),
            started.elapsed().as_millis() as u64,
            None,
            &err_msg,
            checked_at,
            &steps,
        );
    }

    let server_version = init_json
        .get("result")
        .and_then(|r| r.get("serverInfo"))
        .and_then(|s| s.get("version"))
        .and_then(|ver| ver.as_str())
        .map(str::to_string);
    steps.push(json!({
        "id": "connectivity_auth",
        "label": "网关连通性、鉴权与 initialize 握手",
        "status": "pass",
        "detail": match server_version.as_deref() {
            Some(v) => format!("HTTP {} · v{}", status_code, v),
            None => format!("HTTP {}", status_code),
        },
        "durationMs": init_t.elapsed().as_millis() as u64,
    }));

    // Stage 3: notifications/initialized
    let notif_t = Instant::now();
    let mut notif_req = client
        .post(&endpoint)
        .header("Content-Type", "application/json")
        .header("Accept", "application/json, text/event-stream")
        .header("Authorization", format!("Bearer {}", token))
        .body(json!({ "jsonrpc": "2.0", "method": "notifications/initialized", "params": {} }).to_string());
    if let Some(ref sid) = session_id {
        notif_req = notif_req.header("Mcp-Session-Id", sid.as_str());
    }
    match notif_req.send().await {
        Ok(r) if r.status().is_success() => {
            steps.push(json!({
                "id": "initialized_notify",
                "label": "notifications/initialized 握手通知",
                "status": "pass",
                "detail": format!("HTTP {}", r.status().as_u16()),
                "durationMs": notif_t.elapsed().as_millis() as u64,
            }));
        }
        Ok(r) => {
            let code = r.status().as_u16();
            let err_msg = format!("notifications/initialized 返回 HTTP {}", code);
            steps.push(json!({
                "id": "initialized_notify",
                "label": "notifications/initialized 握手通知",
                "status": "fail",
                "detail": &err_msg,
                "durationMs": notif_t.elapsed().as_millis() as u64,
            }));
            return fail_response(
                &endpoint,
                Some(code),
                started.elapsed().as_millis() as u64,
                server_version.as_deref(),
                &err_msg,
                checked_at,
                &steps,
            );
        }
        Err(e) => {
            let err_msg = e.to_string();
            steps.push(json!({
                "id": "initialized_notify",
                "label": "notifications/initialized 握手通知",
                "status": "fail",
                "detail": &err_msg,
                "durationMs": notif_t.elapsed().as_millis() as u64,
            }));
            return fail_response(
                &endpoint,
                Some(status_code),
                started.elapsed().as_millis() as u64,
                server_version.as_deref(),
                &err_msg,
                checked_at,
                &steps,
            );
        }
    }

    // Stage 4: tools/list
    let list_t = Instant::now();
    let mut list_req = client
        .post(&endpoint)
        .header("Content-Type", "application/json")
        .header("Accept", "application/json, text/event-stream")
        .header("Authorization", format!("Bearer {}", token))
        .body(json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }).to_string());
    if let Some(ref sid) = session_id {
        list_req = list_req.header("Mcp-Session-Id", sid.as_str());
    }
    let exposed_tools: Vec<Value> = match list_req.send().await {
        Ok(resp) => {
            let st = resp.status().as_u16();
            let is_ok = resp.status().is_success();
            let txt = resp.text().await.unwrap_or_default();
            if !is_ok {
                let err_msg = format!("tools/list 返回 HTTP {}", st);
                steps.push(json!({
                    "id": "tools_list",
                    "label": "tools/list 工具发现",
                    "status": "fail",
                    "detail": &err_msg,
                    "durationMs": list_t.elapsed().as_millis() as u64,
                }));
                return fail_response(
                    &endpoint,
                    Some(st),
                    started.elapsed().as_millis() as u64,
                    server_version.as_deref(),
                    &err_msg,
                    checked_at,
                    &steps,
                );
            }
            let parsed = match serde_json::from_str::<Value>(&txt) {
                Ok(v) => v,
                Err(_) => {
                    let err_msg = "tools/list 返回非 JSON 响应";
                    steps.push(json!({
                        "id": "tools_list",
                        "label": "tools/list 工具发现",
                        "status": "fail",
                        "detail": err_msg,
                        "durationMs": list_t.elapsed().as_millis() as u64,
                    }));
                    return fail_response(
                        &endpoint,
                        Some(st),
                        started.elapsed().as_millis() as u64,
                        server_version.as_deref(),
                        err_msg,
                        checked_at,
                        &steps,
                    );
                }
            };
            if let Some(rpc_err) = parsed.get("error") {
                let msg = rpc_err
                    .get("message")
                    .and_then(|v| v.as_str())
                    .map(str::to_string)
                    .unwrap_or_else(|| rpc_err.to_string());
                let err_msg = format!("tools/list 失败: {}", msg);
                steps.push(json!({
                    "id": "tools_list",
                    "label": "tools/list 工具发现",
                    "status": "fail",
                    "detail": format!("JSON-RPC 错误: {}", msg),
                    "durationMs": list_t.elapsed().as_millis() as u64,
                }));
                return fail_response(
                    &endpoint,
                    Some(st),
                    started.elapsed().as_millis() as u64,
                    server_version.as_deref(),
                    &err_msg,
                    checked_at,
                    &steps,
                );
            }
            match parsed
                .get("result")
                .and_then(|r| r.get("tools"))
                .and_then(|a| a.as_array())
            {
                Some(arr) => {
                    steps.push(json!({
                        "id": "tools_list",
                        "label": "tools/list 工具发现",
                        "status": "pass",
                        "detail": format!("共发现 {} 个对外暴露工具", arr.len()),
                        "durationMs": list_t.elapsed().as_millis() as u64,
                    }));
                    arr.clone()
                }
                None => {
                    let err_msg = "tools/list 响应缺少合法的 result.tools 数组";
                    steps.push(json!({
                        "id": "tools_list",
                        "label": "tools/list 工具发现",
                        "status": "fail",
                        "detail": err_msg,
                        "durationMs": list_t.elapsed().as_millis() as u64,
                    }));
                    return fail_response(
                        &endpoint,
                        Some(st),
                        started.elapsed().as_millis() as u64,
                        server_version.as_deref(),
                        err_msg,
                        checked_at,
                        &steps,
                    );
                }
            }
        }
        Err(e) => {
            let err_msg = format!("tools/list 请求异常: {}", e);
            steps.push(json!({
                "id": "tools_list",
                "label": "tools/list 工具发现",
                "status": "fail",
                "detail": &err_msg,
                "durationMs": list_t.elapsed().as_millis() as u64,
            }));
            return fail_response(
                &endpoint,
                Some(status_code),
                started.elapsed().as_millis() as u64,
                server_version.as_deref(),
                &err_msg,
                checked_at,
                &steps,
            );
        }
    };

    // Stage 5: Tool names validation
    let name_t = Instant::now();
    let mut seen_names: HashSet<String> = HashSet::new();
    let mut bad_names: Vec<String> = Vec::new();
    for t in &exposed_tools {
        let name = t.get("name").and_then(|v| v.as_str()).unwrap_or("");
        if !is_valid_exposed_mcp_tool_name(name) {
            bad_names.push(format!("{} (非法字符或超 44 字符)", name));
        } else if !seen_names.insert(name.to_string()) {
            bad_names.push(format!("{} (重复名称)", name));
        }
    }
    if !bad_names.is_empty() {
        steps.push(json!({
            "id": "tool_names",
            "label": "工具名称合法性校验",
            "status": "fail",
            "detail": format!("发现 {} 个异常名称: {}", bad_names.len(), bad_names.iter().take(3).cloned().collect::<Vec<_>>().join(", ")),
            "durationMs": name_t.elapsed().as_millis() as u64,
        }));
    } else {
        steps.push(json!({
            "id": "tool_names",
            "label": "工具名称合法性校验",
            "status": "pass",
            "detail": format!("全部 {} 个工具名称均满足 ≤44 字符且无冲突", exposed_tools.len()),
            "durationMs": name_t.elapsed().as_millis() as u64,
        }));
    }

    // Stage 6: Exposed tool schemas validation
    let schema_t = Instant::now();
    let mut bad_schemas: Vec<String> = Vec::new();
    for t in &exposed_tools {
        let name = t.get("name").and_then(|v| v.as_str()).unwrap_or("<unknown>");
        let check = validate_and_sanitize_tool_schema(t.get("inputSchema"));
        if !check.valid {
            let first = check.issues.iter().find(|i| i.severity == "error");
            bad_schemas.push(format!(
                "{} ({}: {})",
                name,
                first.map(|i| i.path.as_str()).unwrap_or("inputSchema"),
                first.map(|i| i.message.as_str()).unwrap_or("非法")
            ));
        }
    }
    if !bad_schemas.is_empty() {
        steps.push(json!({
            "id": "tool_schemas",
            "label": "工具参数 Schema 校验",
            "status": "fail",
            "detail": format!("{} 个对外工具 Schema 不合规: {}", bad_schemas.len(), bad_schemas.iter().take(2).cloned().collect::<Vec<_>>().join("; ")),
            "durationMs": schema_t.elapsed().as_millis() as u64,
        }));
    } else {
        steps.push(json!({
            "id": "tool_schemas",
            "label": "工具参数 Schema 校验",
            "status": "pass",
            "detail": format!("全部 {} 个对外工具 Schema 均通过兼容校验", exposed_tools.len()),
            "durationMs": schema_t.elapsed().as_millis() as u64,
        }));
    }

    // Stage 7: Built-in readonly tool call (`list_services`)
    let call_t = Instant::now();
    let mut call_req = client
        .post(&endpoint)
        .header("Content-Type", "application/json")
        .header("Accept", "application/json, text/event-stream")
        .header("Authorization", format!("Bearer {}", token))
        .body(json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": { "name": "list_services", "arguments": {} }
        }).to_string());
    if let Some(ref sid) = session_id {
        call_req = call_req.header("Mcp-Session-Id", sid.as_str());
    }
    match call_req.send().await {
        Ok(resp) if resp.status().is_success() => {
            let txt = resp.text().await.unwrap_or_default();
            match serde_json::from_str::<Value>(&txt) {
                Ok(v) if v.get("error").is_some() => {
                    steps.push(json!({
                        "id": "builtin_tool_call",
                        "label": "内置只读工具调用 (list_services)",
                        "status": "fail",
                        "detail": format!("JSON-RPC 错误: {}", v["error"]),
                        "durationMs": call_t.elapsed().as_millis() as u64,
                    }));
                }
                Ok(v)
                    if v.get("result")
                        .and_then(|r| r.get("isError"))
                        .and_then(|b| b.as_bool())
                        == Some(true)
                        || v.get("result")
                            .and_then(|r| r.get("content"))
                            .and_then(|c| c.as_array())
                            .is_none() =>
                {
                    steps.push(json!({
                        "id": "builtin_tool_call",
                        "label": "内置只读工具调用 (list_services)",
                        "status": "fail",
                        "detail": "内置工具调用返回异常或缺少 content 数组",
                        "durationMs": call_t.elapsed().as_millis() as u64,
                    }));
                }
                Ok(_) => {
                    steps.push(json!({
                        "id": "builtin_tool_call",
                        "label": "内置只读工具调用 (list_services)",
                        "status": "pass",
                        "detail": "真实调用成功，返回标准 MCP content",
                        "durationMs": call_t.elapsed().as_millis() as u64,
                    }));
                }
                Err(_) => {
                    steps.push(json!({
                        "id": "builtin_tool_call",
                        "label": "内置只读工具调用 (list_services)",
                        "status": "fail",
                        "detail": "内置工具调用返回非 JSON 响应",
                        "durationMs": call_t.elapsed().as_millis() as u64,
                    }));
                }
            }
        }
        Ok(resp) => {
            steps.push(json!({
                "id": "builtin_tool_call",
                "label": "内置只读工具调用 (list_services)",
                "status": "fail",
                "detail": format!("HTTP {}", resp.status().as_u16()),
                "durationMs": call_t.elapsed().as_millis() as u64,
            }));
        }
        Err(e) => {
            steps.push(json!({
                "id": "builtin_tool_call",
                "label": "内置只读工具调用 (list_services)",
                "status": "fail",
                "detail": e.to_string(),
                "durationMs": call_t.elapsed().as_millis() as u64,
            }));
        }
    }

    // Stage 8: Upstream tool compatibility & isolation summary
    let hub_servers = {
        let cfg = state.config.read().await;
        cfg.mcp_hub.clone().unwrap_or_default().servers
    };
    let latest_statuses = state.mcp_gateway.get_statuses(&hub_servers).await;
    let isolated_tools = collect_isolated_tools(&latest_statuses);
    if !isolated_tools.is_empty() {
        steps.push(json!({
            "id": "upstream_isolation",
            "label": "上游工具兼容性检查",
            "status": "warn",
            "detail": format!("发现 {} 个上游工具参数 Schema 不兼容，已自动隔离（其余工具正常可用）", isolated_tools.len()),
        }));
    } else {
        let conn_cnt = latest_statuses
            .values()
            .filter(|s| s.state == "connected")
            .count();
        steps.push(json!({
            "id": "upstream_isolation",
            "label": "上游工具兼容性检查",
            "status": "pass",
            "detail": if conn_cnt > 0 {
                format!("已连接 {} 个上游服务，无异常隔离工具", conn_cnt)
            } else {
                "当前无异常隔离的上游工具".into()
            },
        }));
    }

    let failed_step = steps
        .iter()
        .find(|s| s.get("status").and_then(|v| v.as_str()) == Some("fail"));
    let err_out = failed_step.map(|s| {
        format!(
            "{}: {}",
            s.get("label").and_then(|v| v.as_str()).unwrap_or("校验"),
            s.get("detail").and_then(|v| v.as_str()).unwrap_or("失败")
        )
    });

    let mut payload = json!({
        "ok": failed_step.is_none(),
        "endpoint": endpoint,
        "statusCode": status_code,
        "latencyMs": started.elapsed().as_millis() as u64,
        "serverVersion": server_version,
        "totalTools": exposed_tools.len(),
        "checkedAt": checked_at,
        "steps": steps,
    });
    if let Some(err_str) = err_out {
        payload["error"] = json!(err_str);
    }
    if !isolated_tools.is_empty() {
        payload["isolatedTools"] = json!(isolated_tools);
    }
    Json(payload).into_response()
}
