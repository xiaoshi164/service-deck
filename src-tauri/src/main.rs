#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use service_deck_lib::storage::{instance_file, read_auth_token_if_exists, read_instance_info};
use std::io::{BufRead, Write};
use std::time::Duration;

struct DiscoveredTarget {
    port: u16,
    endpoint: String,
    auth_token: Option<String>,
}

async fn verify_servicedeck_port(client: &reqwest::Client, port: u16) -> Result<bool, String> {
    let url = format!("http://127.0.0.1:{}/api/health", port);
    let resp = client
        .get(&url)
        .timeout(Duration::from_millis(1500))
        .send()
        .await
        .map_err(|e| format!("连接端口 {} 失败: {}", port, e))?;

    if !resp.status().is_success() {
        return Err(format!("端口 {} 健康检查返回状态 {}", port, resp.status()));
    }

    let text = resp
        .text()
        .await
        .map_err(|e| format!("读取端口 {} 健康检查响应失败: {}", port, e))?;
    let parsed: serde_json::Value = serde_json::from_str(&text)
        .map_err(|_| format!("端口 {} 响应非 JSON（可能被其他程序占用）", port))?;

    let ok = parsed.get("ok").and_then(|v| v.as_bool()) == Some(true);
    let is_sd = parsed
        .get("app")
        .and_then(|v| v.as_str())
        .map(|s| s.eq_ignore_ascii_case("servicedeck"))
        .unwrap_or(false);

    if ok && is_sd {
        Ok(true)
    } else {
        eprintln!(
            "[servicedeck-mcp] port {} responded to /api/health but is not ServiceDeck, skipping",
            port
        );
        Ok(false)
    }
}

async fn discover_target(client: &reqwest::Client) -> Result<DiscoveredTarget, String> {
    let mut candidates: Vec<(u16, &'static str)> = Vec::new();
    let explicit_env = std::env::var("SERVICEDECK_PORT")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    if let Some(raw_port) = explicit_env {
        let port = raw_port
            .parse::<u16>()
            .map_err(|_| format!("SERVICEDECK_PORT 环境变量无效: {}", raw_port))?;
        candidates.push((port, "SERVICEDECK_PORT"));
    } else {
        if let Some(info) = read_instance_info() {
            if info.port > 0 {
                candidates.push((info.port, "instance.json"));
            }
        }
        if !candidates.iter().any(|(p, _)| *p == 19527) {
            candidates.push((19527, "default"));
        }
    }

    let mut notes = Vec::new();
    for (port, source) in candidates {
        match verify_servicedeck_port(client, port).await {
            Ok(true) => {
                eprintln!(
                    "[servicedeck-mcp] discovered ServiceDeck at 127.0.0.1:{} (source={})",
                    port, source
                );
                return Ok(DiscoveredTarget {
                    port,
                    endpoint: format!("http://127.0.0.1:{}/mcp", port),
                    auth_token: read_auth_token_if_exists(),
                });
            }
            Ok(false) => {
                notes.push(format!("端口 {}({}) 属于其他服务而非 ServiceDeck", port, source));
            }
            Err(e) => {
                notes.push(format!("{}({})", e, source));
            }
        }
    }

    Err(format!(
        "未能发现正在运行的 ServiceDeck 实例（检测路径: {}；详情: {}）。请先启动 ServiceDeck 桌面程序，或检查 SERVICEDECK_PORT / SERVICEDECK_DATA_DIR。",
        instance_file().display(),
        notes.join("; ")
    ))
}

// A group can spend its full per-service budget on each sequential member.
// Let the backend own that deadline instead of timing out an in-flight launch.
fn forward_timeout(body: &serde_json::Value) -> Option<Duration> {
    if body["method"] == "tools/call" {
        let params = &body["params"];
        match params["name"].as_str() {
            Some("start_group") if params["arguments"]["waitForReady"] == true => return None,
            // 120s readiness plus stop/start and four HTTP attempts.
            Some("verify_service") => return Some(Duration::from_secs(180)),
            _ => {}
        }
    }
    Some(Duration::from_secs(60))
}

fn safe_to_retry(result: &Result<reqwest::Response, reqwest::Error>) -> bool {
    match result {
        Err(err) => err.is_connect() && !err.is_timeout(),
        Ok(response) => response.status().as_u16() == 401,
    }
}

async fn forward_request(
    client: &reqwest::Client,
    target: &DiscoveredTarget,
    body_text: &str,
    timeout: Option<Duration>,
    session_id: Option<&str>,
) -> Result<reqwest::Response, reqwest::Error> {
    let mut req = client
        .post(&target.endpoint)
        .header("Content-Type", "application/json")
        .body(body_text.to_string());
    if let Some(limit) = timeout {
        req = req.timeout(limit);
    }
    if let Some(ref tok) = target.auth_token {
        req = req.header("Authorization", format!("Bearer {}", tok));
    }
    if let Some(sid) = session_id {
        req = req.header("mcp-session-id", sid);
    }
    req.send().await
}

fn write_jsonrpc_error(stdout: &mut std::io::Stdout, id: &serde_json::Value, code: i32, msg: String) {
    let err_resp = serde_json::json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": code,
            "message": msg
        }
    });
    let _ = writeln!(stdout, "{}", err_resp);
    let _ = stdout.flush();
}

fn run_stdio_mcp_bridge() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("Failed to build Tokio runtime for MCP stdio bridge");

    let client = reqwest::Client::builder()
        .no_proxy()
        .connect_timeout(Duration::from_secs(5))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("Failed to build HTTP client for MCP stdio bridge");

    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();
    let mut session_id: Option<String> = None;
    let mut cached_target: Option<DiscoveredTarget> = None;

    for line_res in stdin.lock().lines() {
        let Ok(line) = line_res else { break };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let body: serde_json::Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(e) => {
                eprintln!("[servicedeck-mcp] ignoring invalid JSON line: {}", e);
                continue;
            }
        };

        // Ensure we have a verified ServiceDeck endpoint
        if cached_target.is_none() {
            match rt.block_on(discover_target(&client)) {
                Ok(t) => cached_target = Some(t),
                Err(msg) => {
                    eprintln!("[servicedeck-mcp] discovery failed: {}", msg);
                    if let Some(id) = body.get("id") {
                        write_jsonrpc_error(&mut stdout, id, -32000, msg);
                    }
                    continue;
                }
            }
        }

        let target_ref = cached_target.as_ref().unwrap();
        let mut resp_res = rt.block_on(forward_request(
            &client,
            target_ref,
            trimmed,
            forward_timeout(&body),
            session_id.as_deref(),
        ));

        // Only retry a connection that was never established or an explicit
        // auth rejection. A timeout/reset may have already executed a write.
        if safe_to_retry(&resp_res) {
            let old_port = target_ref.port;
            eprintln!(
                "[servicedeck-mcp] request to port {} failed or unauthorized, rediscovering ServiceDeck...",
                old_port
            );
            cached_target = None;
            session_id = None;
            match rt.block_on(discover_target(&client)) {
                Ok(new_target) => {
                    cached_target = Some(new_target);
                    let new_ref = cached_target.as_ref().unwrap();
                    resp_res = rt.block_on(forward_request(
                        &client, new_ref, trimmed, forward_timeout(&body), None,
                    ));
                }
                Err(discover_err) => {
                    eprintln!("[servicedeck-mcp] rediscovery failed: {}", discover_err);
                    if let Some(id) = body.get("id") {
                        write_jsonrpc_error(&mut stdout, id, -32000, discover_err);
                    }
                    continue;
                }
            }
        }

        match resp_res {
            Ok(resp) => {
                if let Some(sid) = resp
                    .headers()
                    .get("mcp-session-id")
                    .and_then(|v| v.to_str().ok())
                {
                    session_id = Some(sid.to_string());
                }
                let status = resp.status().as_u16();
                if status == 202 {
                    continue;
                }
                match rt.block_on(resp.text()) {
                    Ok(text) => {
                        let t = text.trim();
                        if !t.is_empty() {
                            if serde_json::from_str::<serde_json::Value>(t).is_ok() {
                                let _ = writeln!(stdout, "{}", t);
                                let _ = stdout.flush();
                            } else {
                                eprintln!(
                                    "[servicedeck-mcp] non-JSON response (HTTP {}): {}",
                                    status, t
                                );
                                if let Some(id) = body.get("id") {
                                    write_jsonrpc_error(
                                        &mut stdout,
                                        id,
                                        -32000,
                                        format!("ServiceDeck 返回了非 JSON 响应 (HTTP {})", status),
                                    );
                                }
                            }
                        }
                    }
                    Err(e) => {
                        eprintln!("[servicedeck-mcp] failed reading response body: {}", e);
                        if let Some(id) = body.get("id") {
                            write_jsonrpc_error(
                                &mut stdout,
                                id,
                                -32000,
                                format!("读取 ServiceDeck MCP 响应失败: {}", e),
                            );
                        }
                    }
                }
            }
            Err(err) => {
                cached_target = None;
                eprintln!("[servicedeck-mcp] forward error: {}", err);
                if let Some(id) = body.get("id") {
                    write_jsonrpc_error(
                        &mut stdout,
                        id,
                        -32000,
                        if err.is_connect() && !err.is_timeout() {
                            format!("无法连接到 ServiceDeck: {}", err)
                        } else {
                            format!("未收到完整响应，操作可能已执行。请先检查服务状态: {}", err)
                        },
                    );
                }
            }
        }
    }
}

fn main() {
    if std::env::args().any(|a| a == "--mcp") {
        run_stdio_mcp_bridge();
        return;
    }
    if std::env::args().any(|a| a == "--headless-server") {
        service_deck_lib::run_headless_server();
        return;
    }
    service_deck_lib::run()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn bridge_accounts_for_per_member_timeouts() {
        let mut request = json!({"method":"tools/call", "params":{
            "name":"start_group", "arguments":{"waitForReady":true,"waitTimeoutMs":120000}
        }});
        assert_eq!(forward_timeout(&request), None);
        request["params"]["name"] = json!("verify_service");
        assert!(forward_timeout(&request).unwrap() > Duration::from_secs(145));
        request["params"]["name"] = json!("list_services");
        assert_eq!(forward_timeout(&request), Some(Duration::from_secs(60)));
    }

    #[tokio::test]
    async fn a_timed_out_post_is_not_replayed() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let target = DiscoveredTarget {
            port,
            endpoint: format!("http://127.0.0.1:{}/mcp", port),
            auth_token: None,
        };
        let result = forward_request(&client, &target, "{}", Some(Duration::from_millis(200)), None).await;
        assert!(result.as_ref().unwrap_err().is_timeout());
        assert!(!safe_to_retry(&result));
    }
}
