use crate::models::{
    now_ms, BrowserActionKind, BrowserNetworkAnomaly, BrowserScreenshotArtifact, PageHtmlDigest,
    ScenarioStep,
};
use crate::port_manager::{hide_window, terminate_process_tree_verified};
use crate::storage::data_dir;
use axum::extract::Path as AxumPath;
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use tokio::net::TcpStream;
use tokio::process::Command;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

type CdpWs = WebSocketStream<MaybeTlsStream<TcpStream>>;
pub(crate) static TMP_PROFILE_SEQ: AtomicU64 = AtomicU64::new(1);
const MAX_ARTIFACT_RUN_DIRS: usize = 30;

pub(crate) const DOM_FINDER_SNIPPET: &str = r#"
function __sdFind(sel) {
  if (!sel) return null;
  if (sel.startsWith('text=')) {
    const target = sel.slice(5).trim();
    if (!target) return null;
    const all = Array.from(document.querySelectorAll('button, a, [role="button"], input[type="submit"], input[type="button"], label, span, div, li, p, h1, h2, h3, h4'));
    const visible = all.filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    const exact = visible.find((el) => (el.innerText || el.value || '').trim() === target);
    if (exact) return exact;
    const partial = visible
      .filter((el) => (el.innerText || el.value || '').trim().includes(target))
      .sort((a, b) => (a.innerText || '').length - (b.innerText || '').length);
    return partial[0] || null;
  }
  if (sel.startsWith('placeholder=')) {
    const ph = sel.slice(12).trim();
    const inputs = Array.from(document.querySelectorAll('input, textarea'));
    return inputs.find((el) => (el.getAttribute('placeholder') || '').includes(ph)) || null;
  }
  return document.querySelector(sel);
}
"#;

pub(crate) const DOM_SNAPSHOT_SCRIPT: &str = r#"(() => {
  const isVisible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const st = window.getComputedStyle(el);
    return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity) !== 0;
  };
  const safeId = (id) => /^[a-zA-Z][a-zA-Z0-9_-]*$/.test(id);
  const pickSelector = (el) => {
    const tid = el.getAttribute('data-testid') || el.getAttribute('data-test');
    if (tid) return '[data-testid="' + tid.replace(/"/g, '\\"') + '"]';
    if (el.id && safeId(el.id)) return '#' + el.id;
    const tag = el.tagName.toLowerCase();
    const name = el.getAttribute('name');
    if ((tag === 'input' || tag === 'textarea' || tag === 'select') && name) {
      return tag + '[name="' + name.replace(/"/g, '\\"') + '"]';
    }
    const ph = el.getAttribute('placeholder');
    if ((tag === 'input' || tag === 'textarea') && ph && ph.trim().length > 0 && ph.trim().length <= 40) {
      return 'placeholder=' + ph.trim();
    }
    const txt = (el.innerText || el.value || '').trim().replace(/\s+/g, ' ');
    if (txt && txt.length <= 30 && (tag === 'button' || tag === 'a' || el.getAttribute('role') === 'button')) {
      return 'text=' + txt;
    }
    if (el.getAttribute('aria-label')) {
      return '[aria-label="' + el.getAttribute('aria-label').replace(/"/g, '\\"') + '"]';
    }
    const siblings = el.parentElement ? Array.from(el.parentElement.children).filter((c) => c.tagName === el.tagName) : [];
    const idx = siblings.indexOf(el) + 1;
    return tag + (siblings.length > 1 ? ':nth-of-type(' + idx + ')' : '');
  };
  const nodes = Array.from(document.querySelectorAll('a, button, input, textarea, select, [role="button"], [role="link"], [role="textbox"], [onclick]'));
  const elements = [];
  for (const el of nodes) {
    if (!isVisible(el)) continue;
    const tag = el.tagName.toLowerCase();
    const type = el.getAttribute('type') || undefined;
    const text = (el.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 60);
    const placeholder = (el.getAttribute('placeholder') || '').trim().slice(0, 60) || undefined;
    const val = (tag === 'input' || tag === 'textarea' || tag === 'select') && type !== 'password'
      ? String(el.value || '').slice(0, 40)
      : undefined;
    elements.push({
      tag,
      type,
      text: text || undefined,
      placeholder,
      value: val || undefined,
      href: tag === 'a' ? (el.getAttribute('href') || '').slice(0, 100) : undefined,
      selector: pickSelector(el),
    });
    if (elements.length >= 60) break;
  }
  const bodyText = String(document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 1800);
  return {
    url: window.location.href,
    title: document.title || '',
    bodyText,
    elements,
  };
})()"#;

pub(crate) const PAGE_HTML_DIGEST_SCRIPT: &str = r#"(() => {
  const url = String(window.location?.href || '');
  const title = String(document.title || '');
  const headEl = document.head || document.querySelector('head');
  const bodyEl = document.body || document.querySelector('body');
  const headHtml = headEl ? String(headEl.outerHTML || '').slice(0, 2048) : '';
  const bodyHtml = bodyEl ? String(bodyEl.outerHTML || '').slice(0, 2048) : '';
  const combined = headHtml + '\n' + bodyHtml;
  const matches = combined.match(/(?:<%=|&lt;%=)[\s\S]*?(?:%>|%&gt;)|%PUBLIC_URL%/gi) || [];
  const uncompiledTemplateTokens = Array.from(
    new Set(matches.map((t) => t.replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').trim()))
  ).slice(0, 10);
  return {
    url,
    title,
    headHtml,
    bodyHtml,
    uncompiledTemplateTokens: uncompiledTemplateTokens.length > 0 ? uncompiledTemplateTokens : undefined,
  };
})()"#;

pub fn artifacts_root_dir() -> PathBuf {
    data_dir().join("scenario-artifacts")
}

fn prune_old_artifact_dirs() {
    let root = artifacts_root_dir();
    let Ok(rd) = fs::read_dir(&root) else {
        return;
    };
    let mut dirs: Vec<(PathBuf, u64)> = Vec::new();
    for entry in rd.flatten() {
        let p = entry.path();
        if p.is_dir() {
            let mtime = fs::metadata(&p)
                .ok()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0);
            dirs.push((p, mtime));
        }
    }
    dirs.sort_by(|a, b| b.1.cmp(&a.1));
    for (old, _) in dirs.into_iter().skip(MAX_ARTIFACT_RUN_DIRS) {
        let _ = fs::remove_dir_all(old);
    }
}

fn is_safe_segment(s: &str) -> bool {
    !s.is_empty()
        && !s.contains("..")
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

pub fn resolve_artifact_file_path(run_id: &str, file_name: &str) -> Option<PathBuf> {
    if !is_safe_segment(run_id)
        || !is_safe_segment(file_name)
        || !file_name.to_ascii_lowercase().ends_with(".png")
    {
        return None;
    }
    let root = artifacts_root_dir();
    let target = root.join(run_id).join(file_name);
    let resolved = fs::canonicalize(&target).ok()?;
    let base_resolved = fs::canonicalize(&root).ok()?;
    if !resolved.starts_with(&base_resolved) {
        return None;
    }
    Some(resolved)
}

pub fn find_local_browser_executable() -> Option<String> {
    if let Ok(custom) = std::env::var("SERVICEDECK_BROWSER_PATH") {
        let t = custom.trim();
        if !t.is_empty() && Path::new(t).exists() {
            return Some(t.to_string());
        }
    }
    let pf = std::env::var("ProgramFiles").unwrap_or_else(|_| r"C:\Program Files".into());
    let pf86 =
        std::env::var("ProgramFiles(x86)").unwrap_or_else(|_| r"C:\Program Files (x86)".into());
    let local_app = std::env::var("LOCALAPPDATA").unwrap_or_default();

    let mut candidates = vec![
        PathBuf::from(&pf86).join(r"Microsoft\Edge\Application\msedge.exe"),
        PathBuf::from(&pf).join(r"Microsoft\Edge\Application\msedge.exe"),
        PathBuf::from(&pf).join(r"Google\Chrome\Application\chrome.exe"),
        PathBuf::from(&pf86).join(r"Google\Chrome\Application\chrome.exe"),
    ];
    if !local_app.is_empty() {
        candidates.push(PathBuf::from(&local_app).join(r"Google\Chrome\Application\chrome.exe"));
        candidates.push(PathBuf::from(&local_app).join(r"Chromium\Application\chrome.exe"));
    }

    for p in candidates {
        if p.exists() {
            return Some(p.to_string_lossy().to_string());
        }
    }
    None
}

pub(crate) fn get_free_port() -> Result<u16, String> {
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .map_err(|e| format!("无法分配浏览器调试端口: {}", e))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("获取调试端口失败: {}", e))?
        .port();
    drop(listener);
    Ok(port)
}

pub(crate) fn resolve_target_url(raw_url: Option<&str>, base_url: Option<&str>) -> Result<String, String> {
    let trimmed = raw_url.unwrap_or("").trim();
    let raw_base = base_url.unwrap_or("").trim();
    let base_no_slash = raw_base.trim_end_matches('/');
    if trimmed.is_empty() {
        if raw_base.is_empty() {
            return Err(
                "页面地址为空且未能自动推导出 SERVICEDECK_SERVICE_URL，请填写完整 URL".into(),
            );
        }
        return Ok(crate::frontend_analyzer::join_service_entry_url(
            raw_base,
            Some("/"),
        ));
    }
    let expanded = trimmed
        .replace("${SERVICEDECK_SERVICE_URL}", base_no_slash)
        .replace("$SERVICEDECK_SERVICE_URL", base_no_slash);
    let lower = expanded.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        return Ok(expanded);
    }
    if raw_base.is_empty() {
        return Err(format!(
            "相对路径「{}」需要服务已配置或探测到端口（SERVICEDECK_SERVICE_URL）",
            trimmed
        ));
    }
    Ok(crate::frontend_analyzer::join_service_entry_url(
        raw_base,
        Some(&expanded),
    ))
}

pub(crate) struct CdpSession {
    ws: CdpWs,
    next_id: u64,
    pub(crate) console_errors: Vec<String>,
    pub(crate) network_errors: Vec<String>,
    pub(crate) network_anomalies: Vec<BrowserNetworkAnomaly>,
    inflight_requests: HashMap<String, (String, String, Option<String>)>,
}

impl CdpSession {
    pub(crate) async fn connect(ws_url: &str) -> Result<Self, String> {
        let (ws, _) = tokio::time::timeout(
            std::time::Duration::from_secs(8),
            connect_async(ws_url),
        )
        .await
        .map_err(|_| "连接浏览器 CDP WebSocket 超时".to_string())?
        .map_err(|e| format!("连接浏览器 CDP WebSocket 失败: {}", e))?;
        Ok(Self {
            ws,
            next_id: 1,
            console_errors: Vec::new(),
            network_errors: Vec::new(),
            network_anomalies: Vec::new(),
            inflight_requests: HashMap::new(),
        })
    }

    fn handle_event(&mut self, method: &str, params: &Value) {
        if method == "Runtime.consoleAPICalled"
            && params.get("type").and_then(|v| v.as_str()) == Some("error")
        {
            let args = params
                .get("args")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            let text: String = args
                .iter()
                .filter_map(|a| {
                    if let Some(s) = a.get("value").and_then(|v| v.as_str()) {
                        Some(s.to_string())
                    } else if let Some(v) = a.get("value") {
                        Some(v.to_string())
                    } else {
                        a.get("description")
                            .and_then(|v| v.as_str())
                            .map(str::to_string)
                    }
                })
                .collect::<Vec<_>>()
                .join(" ");
            let trimmed = text.trim();
            if !trimmed.is_empty() && self.console_errors.len() < 50 {
                let sample: String = trimmed.chars().take(500).collect();
                self.console_errors.push(format!("console.error: {}", sample));
            }
        } else if method == "Runtime.exceptionThrown" {
            let desc = params
                .pointer("/exceptionDetails/exception/description")
                .or_else(|| params.pointer("/exceptionDetails/text"))
                .and_then(|v| v.as_str())
                .unwrap_or("Uncaught JS exception");
            if self.console_errors.len() < 50 {
                let sample: String = desc.chars().take(500).collect();
                self.console_errors.push(format!("Uncaught: {}", sample));
            }
        } else if method == "Log.entryAdded" {
            if params.pointer("/entry/level").and_then(|v| v.as_str()) == Some("error") {
                if let Some(txt) = params.pointer("/entry/text").and_then(|v| v.as_str()) {
                    if self.console_errors.len() < 50 {
                        let sample: String = txt.chars().take(500).collect();
                        self.console_errors.push(format!("browser.log: {}", sample));
                    }
                }
            }
        } else if method == "Network.requestWillBeSent" {
            let req_id = params
                .get("requestId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let url = params
                .pointer("/request/url")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let req_method = params
                .pointer("/request/method")
                .and_then(|v| v.as_str())
                .unwrap_or("GET")
                .to_ascii_uppercase();
            let res_type = params
                .get("type")
                .and_then(|v| v.as_str())
                .map(|s| s.to_ascii_lowercase());
            if !req_id.is_empty() && !url.is_empty() {
                if self.inflight_requests.len() > 500 {
                    if let Some(first_key) = self.inflight_requests.keys().next().cloned() {
                        self.inflight_requests.remove(&first_key);
                    }
                }
                self.inflight_requests
                    .insert(req_id.to_string(), (url.to_string(), req_method, res_type));
            }
        } else if method == "Network.responseReceived" {
            let req_id = params
                .get("requestId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let req_meta = self.inflight_requests.get(req_id);
            let status = params
                .pointer("/response/status")
                .and_then(|v| v.as_u64())
                .unwrap_or(0) as u16;
            let url = params
                .pointer("/response/url")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .or_else(|| req_meta.map(|m| m.0.as_str()))
                .unwrap_or("");
            let req_method = req_meta
                .map(|m| m.1.clone())
                .unwrap_or_else(|| "GET".into());
            let resource_type = params
                .get("type")
                .and_then(|v| v.as_str())
                .map(|s| s.to_ascii_lowercase())
                .or_else(|| req_meta.and_then(|m| m.2.clone()));

            let mut header_ct = String::new();
            if let Some(hdrs) = params
                .pointer("/response/headers")
                .and_then(|v| v.as_object())
            {
                for (hk, hv) in hdrs {
                    if hk.eq_ignore_ascii_case("content-type") {
                        if let Some(s) = hv.as_str() {
                            header_ct = s.to_string();
                            break;
                        }
                    }
                }
            }
            let mime_type = params
                .pointer("/response/mimeType")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let content_type_raw = if !header_ct.trim().is_empty() {
                header_ct.trim().to_string()
            } else {
                mime_type.trim().to_string()
            };
            let lower_ct = content_type_raw.to_ascii_lowercase();
            let content_type = if content_type_raw.is_empty() {
                None
            } else {
                Some(content_type_raw)
            };
            let url_no_q = url.split(['?', '#']).next().unwrap_or(url).to_ascii_lowercase();
            let is_static_asset = matches!(
                resource_type.as_deref(),
                Some("script") | Some("stylesheet")
            ) || url_no_q.ends_with(".js")
                || url_no_q.ends_with(".mjs")
                || url_no_q.ends_with(".css");

            if status >= 400 && !url.ends_with("/favicon.ico") {
                if self.network_errors.len() < 50 {
                    let sample: String = url.chars().take(300).collect();
                    self.network_errors.push(format!("HTTP {} {}", status, sample));
                }
                if self.network_anomalies.len() < 60 {
                    self.network_anomalies.push(BrowserNetworkAnomaly {
                        url: url.chars().take(400).collect(),
                        method: Some(req_method),
                        status: Some(status),
                        content_type,
                        resource_type,
                        error_text: None,
                        reason: "http_error".into(),
                    });
                }
            } else if (200..400).contains(&status) && is_static_asset && lower_ct.contains("text/html")
            {
                let ct_str = content_type.unwrap_or_else(|| "text/html".into());
                if self.network_errors.len() < 50 {
                    let sample: String = url.chars().take(260).collect();
                    self.network_errors.push(format!(
                        "AssetReturnedHtml: HTTP {} ({}) {}",
                        status, ct_str, sample
                    ));
                }
                if self.network_anomalies.len() < 60 {
                    self.network_anomalies.push(BrowserNetworkAnomaly {
                        url: url.chars().take(400).collect(),
                        method: Some(req_method),
                        status: Some(status),
                        content_type: Some(ct_str),
                        resource_type,
                        error_text: None,
                        reason: "html_returned_for_asset".into(),
                    });
                }
            }
        } else if method == "Network.loadingFailed" {
            let req_id = params
                .get("requestId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let req_meta = self.inflight_requests.get(req_id);
            let canceled = params
                .get("canceled")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let err_text = params
                .get("errorText")
                .and_then(|v| v.as_str())
                .unwrap_or("Failed");
            let resource_type = params
                .get("type")
                .and_then(|v| v.as_str())
                .map(|s| s.to_ascii_lowercase())
                .or_else(|| req_meta.and_then(|m| m.2.clone()));
            if !canceled && !err_text.contains("ERR_ABORTED") {
                let failed_url = req_meta.map(|m| m.0.as_str()).unwrap_or("");
                if self.network_errors.len() < 50 {
                    if !failed_url.is_empty() {
                        let sample_u: String = failed_url.chars().take(260).collect();
                        self.network_errors
                            .push(format!("NetworkFailed: {} {}", err_text, sample_u));
                    } else {
                        let sample: String = err_text.chars().take(300).collect();
                        self.network_errors
                            .push(format!("NetworkFailed: {}", sample));
                    }
                }
                if self.network_anomalies.len() < 60 {
                    let u = if failed_url.is_empty() {
                        "(unknown)"
                    } else {
                        failed_url
                    };
                    self.network_anomalies.push(BrowserNetworkAnomaly {
                        url: u.chars().take(400).collect(),
                        method: req_meta.map(|m| m.1.clone()),
                        status: None,
                        content_type: None,
                        resource_type,
                        error_text: Some(err_text.chars().take(200).collect()),
                        reason: "request_failed".into(),
                    });
                }
            }
        }
    }

    pub(crate) async fn send(
        &mut self,
        method: &str,
        params: Value,
        timeout_ms: u64,
    ) -> Result<Value, String> {
        let id = self.next_id;
        self.next_id += 1;
        let payload = json!({
            "id": id,
            "method": method,
            "params": params,
        })
        .to_string();
        self.ws
            .send(WsMessage::Text(payload.into()))
            .await
            .map_err(|e| format!("发送 CDP 命令 {} 失败: {}", method, e))?;

        let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(timeout_ms);
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return Err(format!("CDP 调用超时: {}", method));
            }
            let frame = tokio::time::timeout(remaining, self.ws.next())
                .await
                .map_err(|_| format!("CDP 调用超时: {}", method))?;
            let Some(msg_res) = frame else {
                return Err("浏览器调试连接已断开".into());
            };
            let msg = msg_res.map_err(|e| format!("读取 CDP 消息失败: {}", e))?;
            if let WsMessage::Text(txt) = msg {
                if let Ok(parsed) = serde_json::from_str::<Value>(txt.as_str()) {
                    if let Some(resp_id) = parsed.get("id").and_then(|v| v.as_u64()) {
                        if resp_id == id {
                            if let Some(err_obj) = parsed.get("error") {
                                let emsg = err_obj
                                    .get("message")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("CDP 命令执行失败");
                                return Err(emsg.to_string());
                            }
                            return Ok(parsed.get("result").cloned().unwrap_or(Value::Null));
                        }
                    } else if let Some(ev_method) = parsed.get("method").and_then(|v| v.as_str()) {
                        let ev_params = parsed.get("params").cloned().unwrap_or(Value::Null);
                        self.handle_event(ev_method, &ev_params);
                    }
                }
            }
        }
    }

    pub(crate) async fn drain_events(&mut self, duration_ms: u64) {
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(duration_ms);
        loop {
            let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
            if rem.is_zero() {
                break;
            }
            match tokio::time::timeout(rem, self.ws.next()).await {
                Ok(Some(Ok(WsMessage::Text(txt)))) => {
                    if let Ok(parsed) = serde_json::from_str::<Value>(txt.as_str()) {
                        if let Some(ev_method) = parsed.get("method").and_then(|v| v.as_str()) {
                            let ev_params = parsed.get("params").cloned().unwrap_or(Value::Null);
                            self.handle_event(ev_method, &ev_params);
                        }
                    }
                }
                _ => break,
            }
        }
    }

    pub(crate) async fn eval_value(&mut self, expression: &str, timeout_ms: u64) -> Result<Value, String> {
        let res = self
            .send(
                "Runtime.evaluate",
                json!({
                    "expression": expression,
                    "awaitPromise": true,
                    "returnByValue": true,
                }),
                timeout_ms,
            )
            .await?;
        if let Some(ex) = res.get("exceptionDetails") {
            let msg = ex
                .pointer("/exception/description")
                .or_else(|| ex.get("text"))
                .and_then(|v| v.as_str())
                .unwrap_or("页面脚本执行异常");
            return Err(msg.to_string());
        }
        Ok(res.pointer("/result/value").cloned().unwrap_or(Value::Null))
    }

    pub(crate) async fn capture_page_html_digest(&mut self, timeout_ms: u64) -> Option<PageHtmlDigest> {
        let val = self.eval_value(PAGE_HTML_DIGEST_SCRIPT, timeout_ms).await.ok()?;
        serde_json::from_value::<PageHtmlDigest>(val).ok()
    }

    pub(crate) async fn close(mut self) {
        let _ = self.ws.close(None).await;
    }
}

pub(crate) async fn wait_for_cdp_ws_url(debug_port: u16, cancel_flag: &AtomicBool) -> Result<String, String> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(std::time::Duration::from_secs(2))
        .build()
        .map_err(|e| format!("初始化 HTTP 客户端失败: {}", e))?;
    let url = format!("http://127.0.0.1:{}/json/list", debug_port);
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(12);
    while tokio::time::Instant::now() < deadline {
        if cancel_flag.load(Ordering::SeqCst) {
            return Err("已手动终止测试".into());
        }
        if let Ok(resp) = client.get(&url).send().await {
            if resp.status().is_success() {
                if let Ok(text) = resp.text().await {
                    if let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(&text) {
                        for item in arr {
                            if item.get("type").and_then(|v| v.as_str()) == Some("page") {
                                if let Some(ws_url) = item
                                    .get("webSocketDebuggerUrl")
                                    .and_then(|v| v.as_str())
                                {
                                    return Ok(ws_url.to_string());
                                }
                            }
                        }
                    }
                }
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    }
    Err("等待本地浏览器 CDP 调试端口就绪超时".into())
}

pub struct RunBrowserStepResult {
    pub ok: bool,
    pub cancelled: bool,
    pub output: String,
    pub screenshots: Vec<BrowserScreenshotArtifact>,
    pub browser_console_errors: Vec<String>,
    pub browser_network_errors: Vec<String>,
    pub error: Option<String>,
}

pub async fn run_browser_scenario_step(
    run_id: &str,
    step: &ScenarioStep,
    base_url: Option<&str>,
    cancel_flag: &AtomicBool,
    pid_slot: &AtomicU32,
) -> RunBrowserStepResult {
    let actions = step.browser_actions.clone().unwrap_or_default();
    if actions.is_empty() {
        return RunBrowserStepResult {
            ok: false,
            cancelled: false,
            output: String::new(),
            screenshots: Vec::new(),
            browser_console_errors: Vec::new(),
            browser_network_errors: Vec::new(),
            error: Some("页面自动化步骤未配置任何浏览器动作".into()),
        };
    }

    let Some(browser_exe) = find_local_browser_executable() else {
        return RunBrowserStepResult {
            ok: false,
            cancelled: false,
            output: String::new(),
            screenshots: Vec::new(),
            browser_console_errors: Vec::new(),
            browser_network_errors: Vec::new(),
            error: Some("未在本机找到 Microsoft Edge 或 Google Chrome，请安装 Edge/Chrome 或通过环境变量 SERVICEDECK_BROWSER_PATH 指定浏览器路径".into()),
        };
    };

    let debug_port = match get_free_port() {
        Ok(p) => p,
        Err(e) => {
            return RunBrowserStepResult {
                ok: false,
                cancelled: false,
                output: String::new(),
                screenshots: Vec::new(),
                browser_console_errors: Vec::new(),
                browser_network_errors: Vec::new(),
                error: Some(e),
            }
        }
    };

    let seq = TMP_PROFILE_SEQ.fetch_add(1, Ordering::Relaxed);
    let profile_dir =
        std::env::temp_dir().join(format!("servicedeck-browser-{}-{}", now_ms(), seq));
    let _ = fs::create_dir_all(&profile_dir);
    let headed = step.browser_headed == Some(true);

    let mut args = vec![
        format!("--remote-debugging-port={}", debug_port),
        format!("--user-data-dir={}", profile_dir.to_string_lossy()),
        "--no-first-run".into(),
        "--no-default-browser-check".into(),
        "--disable-popup-blocking".into(),
        "--disable-background-networking".into(),
        "--window-size=1280,800".into(),
    ];
    if !headed {
        args.push("--headless=new".into());
        args.push("--disable-gpu".into());
    }
    args.push("about:blank".into());

    let mut logs: Vec<String> = Vec::new();
    let mut screenshots: Vec<BrowserScreenshotArtifact> = Vec::new();
    let mut shot_seq: usize = 1;
    let safe_run_id: String = run_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect();

    let exe_name = Path::new(&browser_exe)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("browser");
    logs.push(format!(
        "[Browser] 启动浏览器: {} ({})",
        exe_name,
        if headed { "可视化窗口" } else { "无头模式" }
    ));

    let mut cmd = Command::new(&browser_exe);
    cmd.args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if !headed {
        hide_window(&mut cmd);
    }

    let child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            let _ = fs::remove_dir_all(&profile_dir);
            return RunBrowserStepResult {
                ok: false,
                cancelled: false,
                output: logs.join("\n"),
                screenshots,
                browser_console_errors: Vec::new(),
                browser_network_errors: Vec::new(),
                error: Some(format!("启动浏览器失败: {}", e)),
            };
        }
    };
    let pid = child.id().unwrap_or(0);
    pid_slot.store(pid, Ordering::SeqCst);

    let mut session: Option<CdpSession> = None;

    let run_result: Result<(), String> = async {
        let ws_url = wait_for_cdp_ws_url(debug_port, cancel_flag).await?;
        let mut cdp = CdpSession::connect(&ws_url).await?;
        cdp.send("Page.enable", json!({}), 10_000).await?;
        cdp.send("Runtime.enable", json!({}), 10_000).await?;
        cdp.send("Network.enable", json!({}), 10_000).await?;
        cdp.send("Log.enable", json!({}), 10_000).await?;
        cdp.send(
            "Emulation.setDeviceMetricsOverride",
            json!({
                "width": 1280,
                "height": 800,
                "deviceScaleFactor": 1,
                "mobile": false,
            }),
            10_000,
        )
        .await?;
        session = Some(cdp);

        for (i, act) in actions.iter().enumerate() {
            if cancel_flag.load(Ordering::SeqCst) {
                return Err("已手动终止浏览器测试".into());
            }
            let cdp = session.as_mut().unwrap();
            let timeout_ms = act.timeout_ms.filter(|t| *t > 0).unwrap_or(10_000);
            let kind_str = serde_json::to_value(&act.kind)
                .ok()
                .and_then(|v| v.as_str().map(str::to_string))
                .unwrap_or_else(|| "action".into());
            let prefix = format!("[#{} {}]", i + 1, kind_str);

            match act.kind {
                BrowserActionKind::Goto => {
                    let target_url = resolve_target_url(act.url.as_deref(), base_url)?;
                    logs.push(format!("{} 打开页面: {}", prefix, target_url));
                    let nav = cdp
                        .send(
                            "Page.navigate",
                            json!({ "url": target_url }),
                            timeout_ms.max(15_000),
                        )
                        .await?;
                    if let Some(et) = nav.get("errorText").and_then(|v| v.as_str()) {
                        return Err(format!("页面打开失败: {}", et));
                    }
                    let deadline = tokio::time::Instant::now()
                        + std::time::Duration::from_millis(timeout_ms.max(15_000));
                    while tokio::time::Instant::now() < deadline {
                        if cancel_flag.load(Ordering::SeqCst) {
                            return Err("已手动终止浏览器测试".into());
                        }
                        if let Ok(v) = cdp.eval_value("document.readyState", 3000).await {
                            if v.as_str() == Some("complete") {
                                break;
                            }
                        }
                        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(250)).await;
                }
                BrowserActionKind::WaitSelector => {
                    let sel = act.selector.as_deref().unwrap_or("").trim();
                    if sel.is_empty() {
                        return Err(format!("{} 请填写要等待的元素选择器", prefix));
                    }
                    logs.push(format!("{} 等待元素出现: {}", prefix, sel));
                    wait_for_element(cdp, sel, timeout_ms, cancel_flag).await?;
                }
                BrowserActionKind::Fill => {
                    let sel = act.selector.as_deref().unwrap_or("").trim();
                    if sel.is_empty() {
                        return Err(format!("{} 请填写输入框选择器", prefix));
                    }
                    let val = act.value.as_deref().unwrap_or("");
                    let sel_json = serde_json::to_string(sel).unwrap_or_else(|_| "\"\"".into());
                    let val_json = serde_json::to_string(val).unwrap_or_else(|_| "\"\"".into());
                    logs.push(format!("{} 填充输入框 {} = {}", prefix, sel, val_json));
                    wait_for_element(cdp, sel, timeout_ms, cancel_flag).await?;
                    let expr = format!(
                        r#"(() => {{
                            {finder}
                            const el = __sdFind({sel});
                            if (!el) return false;
                            el.scrollIntoView({{ block: 'center' }});
                            el.focus();
                            const val = {val};
                            const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
                            const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
                            if (setter) setter.call(el, val);
                            else el.value = val;
                            el.dispatchEvent(new Event('input', {{ bubbles: true }}));
                            el.dispatchEvent(new Event('change', {{ bubbles: true }}));
                            return true;
                        }})()"#,
                        finder = DOM_FINDER_SNIPPET,
                        sel = sel_json,
                        val = val_json
                    );
                    let res = cdp.eval_value(&expr, 10_000).await?;
                    if res.as_bool() != Some(true) {
                        return Err(format!("未能填充元素: {}", sel));
                    }
                }
                BrowserActionKind::Click => {
                    let sel = act.selector.as_deref().unwrap_or("").trim();
                    if sel.is_empty() {
                        return Err(format!("{} 请填写点击目标选择器或 text=文案", prefix));
                    }
                    let sel_json = serde_json::to_string(sel).unwrap_or_else(|_| "\"\"".into());
                    logs.push(format!("{} 点击元素: {}", prefix, sel));
                    wait_for_element(cdp, sel, timeout_ms, cancel_flag).await?;
                    let expr = format!(
                        r#"(() => {{
                            {finder}
                            const el = __sdFind({sel});
                            if (!el) return false;
                            el.scrollIntoView({{ block: 'center' }});
                            el.click();
                            return true;
                        }})()"#,
                        finder = DOM_FINDER_SNIPPET,
                        sel = sel_json
                    );
                    let res = cdp.eval_value(&expr, 10_000).await?;
                    if res.as_bool() != Some(true) {
                        return Err(format!("未能点击元素: {}", sel));
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                }
                BrowserActionKind::Press => {
                    let key = act.value.as_deref().unwrap_or("Enter").trim();
                    let vk = match key {
                        "Enter" => 13,
                        "Escape" => 27,
                        "Tab" => 9,
                        _ => 0,
                    };
                    logs.push(format!("{} 按键: {}", prefix, key));
                    cdp.send(
                        "Input.dispatchKeyEvent",
                        json!({
                            "type": "keyDown",
                            "key": key,
                            "code": key,
                            "windowsVirtualKeyCode": vk,
                        }),
                        5000,
                    )
                    .await?;
                    cdp.send(
                        "Input.dispatchKeyEvent",
                        json!({
                            "type": "keyUp",
                            "key": key,
                            "code": key,
                        }),
                        5000,
                    )
                    .await?;
                    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
                }
                BrowserActionKind::Wait => {
                    let ms = act.delay_ms.unwrap_or(1000);
                    logs.push(format!("{} 等待 {}ms", prefix, ms));
                    let end = tokio::time::Instant::now() + std::time::Duration::from_millis(ms);
                    while tokio::time::Instant::now() < end {
                        if cancel_flag.load(Ordering::SeqCst) {
                            return Err("已手动终止浏览器测试".into());
                        }
                        let rem = end.saturating_duration_since(tokio::time::Instant::now());
                        tokio::time::sleep(rem.min(std::time::Duration::from_millis(150))).await;
                    }
                }
                BrowserActionKind::AssertText => {
                    let expected = act.value.as_deref().unwrap_or("").trim();
                    if expected.is_empty() {
                        return Err(format!("{} 请填写期望的页面文本", prefix));
                    }
                    let sel = act.selector.as_deref().unwrap_or("").trim();
                    logs.push(format!(
                        "{} 断言页面{}包含文本: {}",
                        prefix,
                        if sel.is_empty() {
                            String::new()
                        } else {
                            format!(" ({})", sel)
                        },
                        expected
                    ));
                    let target_expr = if sel.is_empty() {
                        "document.body".to_string()
                    } else {
                        let sj = serde_json::to_string(sel).unwrap_or_else(|_| "\"\"".into());
                        format!("__sdFind({})", sj)
                    };
                    let expr = format!(
                        "(() => {{ {} const t = {}; return t ? String(t.innerText || t.textContent || '') : ''; }})()",
                        DOM_FINDER_SNIPPET, target_expr
                    );
                    let deadline = tokio::time::Instant::now()
                        + std::time::Duration::from_millis(timeout_ms);
                    let mut matched = false;
                    let mut last_sample = String::new();
                    while tokio::time::Instant::now() < deadline {
                        if cancel_flag.load(Ordering::SeqCst) {
                            return Err("已手动终止浏览器测试".into());
                        }
                        if let Ok(v) = cdp.eval_value(&expr, 5000).await {
                            last_sample = v.as_str().unwrap_or("").to_string();
                            if last_sample.contains(expected) {
                                matched = true;
                                break;
                            }
                        }
                        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                    }
                    if !matched {
                        let snippet: String = last_sample.trim().chars().take(160).collect();
                        return Err(format!(
                            "文本断言失败：未在页面中找到「{}」（当前页面文本片段：{}）",
                            expected, snippet
                        ));
                    }
                }
                BrowserActionKind::AssertUrl => {
                    let expected = act
                        .url
                        .as_deref()
                        .or(act.value.as_deref())
                        .unwrap_or("")
                        .trim();
                    if expected.is_empty() {
                        return Err(format!("{} 请填写期望的 URL 片段", prefix));
                    }
                    logs.push(format!("{} 断言 URL 包含: {}", prefix, expected));
                    let deadline = tokio::time::Instant::now()
                        + std::time::Duration::from_millis(timeout_ms);
                    let mut matched = false;
                    let mut cur_url = String::new();
                    while tokio::time::Instant::now() < deadline {
                        if cancel_flag.load(Ordering::SeqCst) {
                            return Err("已手动终止浏览器测试".into());
                        }
                        if let Ok(v) = cdp.eval_value("window.location.href", 5000).await {
                            cur_url = v.as_str().unwrap_or("").to_string();
                            if cur_url.contains(expected) {
                                matched = true;
                                break;
                            }
                        }
                        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
                    }
                    if !matched {
                        return Err(format!(
                            "URL 断言失败：期望包含「{}」，实际为「{}」",
                            expected, cur_url
                        ));
                    }
                }
                BrowserActionKind::Screenshot => {
                    let label = act
                        .label
                        .as_deref()
                        .or(act.value.as_deref())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .unwrap_or_else(|| format!("步骤 #{} 截图", i + 1));
                    capture_screenshot(
                        cdp,
                        &safe_run_id,
                        &label,
                        &mut shot_seq,
                        &mut screenshots,
                        &mut logs,
                    )
                    .await;
                }
            }
        }

        if let Some(cdp) = session.as_mut() {
            cdp.drain_events(150).await;
            if step.browser_fail_on_console_error == Some(true) && !cdp.console_errors.is_empty() {
                return Err(format!(
                    "检测到 {} 条浏览器控制台异常：{}",
                    cdp.console_errors.len(),
                    cdp.console_errors[0]
                ));
            }
            if step.browser_fail_on_network_error == Some(true) && !cdp.network_errors.is_empty() {
                return Err(format!(
                    "检测到 {} 条失败网络请求：{}",
                    cdp.network_errors.len(),
                    cdp.network_errors[0]
                ));
            }
        }
        Ok(())
    }
    .await;

    let cancelled = cancel_flag.load(Ordering::SeqCst);
    let mut console_errors = Vec::new();
    let mut network_errors = Vec::new();

    if let Some(mut cdp) = session.take() {
        if run_result.is_err() && !cancelled {
            capture_screenshot(
                &mut cdp,
                &safe_run_id,
                "失败现场截图",
                &mut shot_seq,
                &mut screenshots,
                &mut logs,
            )
            .await;
        }
        console_errors = std::mem::take(&mut cdp.console_errors);
        network_errors = std::mem::take(&mut cdp.network_errors);
        cdp.close().await;
    }

    pid_slot.store(0, Ordering::SeqCst);
    if pid > 0 {
        let _ = terminate_process_tree_verified(&[pid], 3000).await;
    }
    let _ = fs::remove_dir_all(&profile_dir);

    match run_result {
        Ok(()) => {
            logs.push(format!(
                "✓ 页面自动化执行完成（{} 个动作，截图 {} 张，Console 报错 {} 条，网络报错 {} 条）",
                actions.len(),
                screenshots.len(),
                console_errors.len(),
                network_errors.len()
            ));
            RunBrowserStepResult {
                ok: true,
                cancelled: false,
                output: logs.join("\n"),
                screenshots,
                browser_console_errors: console_errors,
                browser_network_errors: network_errors,
                error: None,
            }
        }
        Err(err) => {
            logs.push(format!("✖ {}", err));
            RunBrowserStepResult {
                ok: false,
                cancelled,
                output: logs.join("\n"),
                screenshots,
                browser_console_errors: console_errors,
                browser_network_errors: network_errors,
                error: Some(err),
            }
        }
    }
}

pub(crate) async fn wait_for_element(
    cdp: &mut CdpSession,
    selector: &str,
    timeout_ms: u64,
    cancel_flag: &AtomicBool,
) -> Result<(), String> {
    let sel_json = serde_json::to_string(selector).unwrap_or_else(|_| "\"\"".into());
    let expr = format!(
        "(() => {{ {} return Boolean(__sdFind({})); }})()",
        DOM_FINDER_SNIPPET, sel_json
    );
    let deadline =
        tokio::time::Instant::now() + std::time::Duration::from_millis(timeout_ms.max(500));
    while tokio::time::Instant::now() < deadline {
        if cancel_flag.load(Ordering::SeqCst) {
            return Err("已手动终止浏览器测试".into());
        }
        if let Ok(v) = cdp.eval_value(&expr, 5000).await {
            if v.as_bool() == Some(true) {
                return Ok(());
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    }
    Err(format!(
        "等待元素超时 ({}s): {}",
        (timeout_ms + 500) / 1000,
        selector
    ))
}

pub(crate) async fn capture_screenshot(
    cdp: &mut CdpSession,
    safe_run_id: &str,
    label: &str,
    shot_seq: &mut usize,
    screenshots: &mut Vec<BrowserScreenshotArtifact>,
    logs: &mut Vec<String>,
) {
    match cdp
        .send("Page.captureScreenshot", json!({ "format": "png" }), 15_000)
        .await
    {
        Ok(res) => {
            let b64 = res.get("data").and_then(|v| v.as_str()).unwrap_or("");
            if b64.is_empty() {
                return;
            }
            if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(b64) {
                let run_dir = artifacts_root_dir().join(safe_run_id);
                if fs::create_dir_all(&run_dir).is_ok() {
                    let file_name = format!("shot-{}-{}.png", *shot_seq, now_ms());
                    *shot_seq += 1;
                    if fs::write(run_dir.join(&file_name), &bytes).is_ok() {
                        prune_old_artifact_dirs();
                        let page_url = cdp
                            .eval_value("window.location.href", 3000)
                            .await
                            .ok()
                            .and_then(|v| v.as_str().map(str::to_string));
                        screenshots.push(BrowserScreenshotArtifact {
                            label: label.to_string(),
                            url: format!("/api/scenarios/artifacts/{}/{}", safe_run_id, file_name),
                            ts: now_ms(),
                            page_url,
                        });
                        logs.push(format!("  📸 已保存截图: {}", label));
                    }
                }
            }
        }
        Err(e) => {
            logs.push(format!("  ⚠ 截图失败: {}", e));
        }
    }
}

// --- Axum Handler ---

pub async fn get_scenario_artifact(
    AxumPath((run_id, file)): AxumPath<(String, String)>,
) -> Response {
    let Some(path) = resolve_artifact_file_path(&run_id, &file) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "未找到截图产物" }))).into_response();
    };
    match fs::read(&path) {
        Ok(bytes) => (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, HeaderValue::from_static("image/png")),
                (
                    header::CACHE_CONTROL,
                    HeaderValue::from_static("private, max-age=3600"),
                ),
            ],
            bytes,
        )
            .into_response(),
        Err(_) => (StatusCode::NOT_FOUND, Json(json!({ "error": "读取截图失败" }))).into_response(),
    }
}
