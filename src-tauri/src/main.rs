#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::io::{BufRead, Write};

fn run_stdio_mcp_bridge() {
    let port = std::env::var("SERVICEDECK_PORT").unwrap_or_else(|_| "19527".to_string());
    let endpoint = format!("http://127.0.0.1:{}/mcp", port);

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("Failed to build Tokio runtime for MCP stdio bridge");

    let client = reqwest::Client::new();
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();
    let mut session_id: Option<String> = None;

    for line_res in stdin.lock().lines() {
        let Ok(line) = line_res else { break };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let body: serde_json::Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(_) => continue,
        };

        let body_text = trimmed.to_string();
        let res = rt.block_on(async {
            let mut req = client
                .post(&endpoint)
                .header("Content-Type", "application/json")
                .body(body_text);
            if let Some(ref sid) = session_id {
                req = req.header("mcp-session-id", sid);
            }
            req.send().await
        });

        match res {
            Ok(resp) => {
                if let Some(sid) = resp
                    .headers()
                    .get("mcp-session-id")
                    .and_then(|v| v.to_str().ok())
                {
                    session_id = Some(sid.to_string());
                }
                if resp.status().as_u16() == 202 {
                    continue;
                }
                if let Ok(text) = rt.block_on(resp.text()) {
                    let t = text.trim();
                    if !t.is_empty() {
                        let _ = writeln!(stdout, "{}", t);
                        let _ = stdout.flush();
                    }
                }
            }
            Err(err) => {
                if let Some(id) = body.get("id") {
                    let err_resp = serde_json::json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "error": {
                            "code": -32000,
                            "message": format!("无法连接到正在运行的 ServiceDeck ({}): {}。请先打开 ServiceDeck 桌面程序。", endpoint, err)
                        }
                    });
                    let _ = writeln!(stdout, "{}", err_resp);
                    let _ = stdout.flush();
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
    service_deck_lib::run()
}
