use crate::ai_cli::{get_effective_ai_cli_config, invoke_ai_cli};
use crate::browser_runner::{
    capture_screenshot, find_local_browser_executable, get_free_port, resolve_target_url,
    wait_for_cdp_ws_url, wait_for_element, CdpSession, DOM_FINDER_SNIPPET, DOM_SNAPSHOT_SCRIPT,
    TMP_PROFILE_SEQ,
};
use crate::env_resolver::resolve_service_execution;
use crate::models::{
    now_ms, AiCliProviderId, BrowserAction, BrowserActionKind, BrowserNetworkAnomaly,
    BrowserScreenshotArtifact, PageHtmlDigest, ServiceConfig, ServiceRuntimeStatus,
};
use crate::port_manager::{hide_window, terminate_process_tree_verified};
use crate::runtime_manager::discover_all_runtimes;
use crate::server::AppState;
use axum::extract::{Path as AxumPath, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use regex::Regex;
use serde::Serialize;
use serde_json::{json, Value};
use std::fs;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tokio::process::Command;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiBrowserExploreResult {
    pub ok: bool,
    pub passed: bool,
    pub summary: String,
    pub recorded_actions: Vec<BrowserAction>,
    pub screenshots: Vec<BrowserScreenshotArtifact>,
    pub browser_console_errors: Vec<String>,
    pub browser_network_errors: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub network_anomalies: Option<Vec<BrowserNetworkAnomaly>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page_html_digest: Option<PageHtmlDigest>,
    pub rounds: usize,
    pub log: String,
    pub cli_used: String,
    pub duration_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

struct AiRoundPlan {
    done: bool,
    passed: bool,
    thought: String,
    summary: String,
    actions: Vec<BrowserAction>,
}

fn build_explore_prompt(
    service: &ServiceConfig,
    goal: &str,
    round: usize,
    max_rounds: usize,
    snapshot: &Value,
    recorded_actions: &[BrowserAction],
    console_errors: &[String],
    network_errors: &[String],
    last_error: Option<&str>,
    diagnosis_prompt_section: Option<&str>,
) -> String {
    let url = snapshot.get("url").and_then(|v| v.as_str()).unwrap_or("");
    let title = snapshot.get("title").and_then(|v| v.as_str()).unwrap_or("");
    let body_text = snapshot
        .get("bodyText")
        .and_then(|v| v.as_str())
        .unwrap_or("");

    let mut elem_lines = Vec::new();
    if let Some(arr) = snapshot.get("elements").and_then(|v| v.as_array()) {
        for (i, el) in arr.iter().enumerate() {
            let tag = el.get("tag").and_then(|v| v.as_str()).unwrap_or("el");
            let sel = el.get("selector").and_then(|v| v.as_str()).unwrap_or("");
            let mut attrs = Vec::new();
            if let Some(t) = el.get("type").and_then(|v| v.as_str()) {
                attrs.push(format!("type={}", t));
            }
            if let Some(ph) = el.get("placeholder").and_then(|v| v.as_str()) {
                attrs.push(format!("placeholder=\"{}\"", ph));
            }
            if let Some(tx) = el.get("text").and_then(|v| v.as_str()) {
                attrs.push(format!("text=\"{}\"", tx));
            }
            if let Some(val) = el.get("value").and_then(|v| v.as_str()) {
                attrs.push(format!("value=\"{}\"", val));
            }
            if let Some(href) = el.get("href").and_then(|v| v.as_str()) {
                attrs.push(format!("href=\"{}\"", href));
            }
            let attr_str = if attrs.is_empty() {
                String::new()
            } else {
                format!(" {}", attrs.join(" "))
            };
            let sel_json = serde_json::to_string(sel).unwrap_or_else(|_| "\"\"".into());
            elem_lines.push(format!(
                "[{}] <{}{}> selector: {}",
                i + 1,
                tag,
                attr_str,
                sel_json
            ));
        }
    }

    let hist_lines: Vec<String> = recorded_actions
        .iter()
        .enumerate()
        .map(|(i, a)| {
            let kind_str = serde_json::to_value(&a.kind)
                .ok()
                .and_then(|v| v.as_str().map(str::to_string))
                .unwrap_or_else(|| "action".into());
            let detail = match a.kind {
                BrowserActionKind::Goto => a.url.clone().unwrap_or_else(|| "/".into()),
                BrowserActionKind::Fill => format!(
                    "{} = {:?}",
                    a.selector.as_deref().unwrap_or(""),
                    a.value.as_deref().unwrap_or("")
                ),
                BrowserActionKind::Click | BrowserActionKind::WaitSelector => {
                    a.selector.clone().unwrap_or_default()
                }
                BrowserActionKind::AssertText => a.value.clone().unwrap_or_default(),
                BrowserActionKind::AssertUrl => a
                    .url
                    .clone()
                    .or_else(|| a.value.clone())
                    .unwrap_or_default(),
                BrowserActionKind::Screenshot => a.label.clone().unwrap_or_else(|| "截图".into()),
                BrowserActionKind::Press => a.value.clone().unwrap_or_else(|| "Enter".into()),
                BrowserActionKind::Wait => format!("{}ms", a.delay_ms.unwrap_or(800)),
            };
            format!("{}. {}: {}", i + 1, kind_str, detail)
        })
        .collect();

    let mut lines = vec![
        "你正在作为 ServiceDeck 的「AI 浏览器页面探索测试专家」，通过控制真实浏览器完成用户的页面测试目标，并沉淀可确定性回放的操作步骤。".to_string(),
        String::new(),
        "## 目标项目与任务".into(),
        format!("- 项目名称: {}", service.name),
        format!("- 测试目标: {}", goal),
        format!("- 当前轮次: 第 {} / {} 轮", round, max_rounds),
        String::new(),
        "## 当前页面实时状态".into(),
        format!("- URL: {}", url),
        format!("- 标题: {}", if title.is_empty() { "(无标题)" } else { title }),
        format!("- 可交互元素 ({} 个):", elem_lines.len()),
        if elem_lines.is_empty() {
            "(未检测到可见交互元素)".into()
        } else {
            elem_lines.join("\n")
        },
        String::new(),
        "- 页面可见文本摘要:".into(),
        if body_text.is_empty() {
            "(空白页)".into()
        } else {
            body_text.to_string()
        },
    ];

    if !console_errors.is_empty() {
        let tail: Vec<String> = console_errors.iter().rev().take(5).rev().cloned().collect();
        lines.push(format!("\n- 浏览器 Console 报错:\n{}", tail.join("\n")));
    }
    if !network_errors.is_empty() {
        let tail: Vec<String> = network_errors.iter().rev().take(5).rev().cloned().collect();
        lines.push(format!("\n- 失败网络请求:\n{}", tail.join("\n")));
    }
    if let Some(diag_sec) = diagnosis_prompt_section.filter(|s| !s.is_empty()) {
        lines.push(format!("\n{}", diag_sec));
    }

    lines.push(String::new());
    lines.push("## 已执行动作历史".into());
    lines.push(if hist_lines.is_empty() {
        "(尚未执行动作)".into()
    } else {
        hist_lines.join("\n")
    });
    if let Some(le) = last_error {
        lines.push(format!(
            "\n- 上一步执行报错（请换一种方式或选择器重试）: {}",
            le
        ));
    }

    lines.push(String::new());
    lines.push("## 输出格式（严格只输出一个 JSON 代码块）".into());
    lines.push("```json".into());
    lines.push(
        r##"{
  "done": false,
  "passed": true,
  "thought": "简短中文说明本轮判断与操作意图",
  "summary": "当 done=true 时填写最终中文验证结论，说明观察到了什么结果",
  "actions": [
    { "kind": "fill", "selector": "#id或placeholder=...", "value": "输入内容" },
    { "kind": "click", "selector": "#btn或text=按钮文案" }
  ]
}"##
        .into(),
    );
    lines.push("```".into());
    lines.push("规则：".into());
    lines.push("1. action.kind 仅允许: \"goto\" | \"wait_selector\" | \"fill\" | \"click\" | \"press\" | \"wait\" | \"assert_text\" | \"assert_url\" | \"screenshot\"。".into());
    lines.push("2. 优先直接使用上面元素列表提供的 selector；同一页上的连续表单填报+点击请合并在本轮 actions 里一次返回。".into());
    lines.push("3. 如果当前页面已经满足目标（或确认失败），请设 done=true，并在 actions 中附上最终校验的 assert_text / assert_url 和一个 screenshot 动作以便后续回放固化！".into());
    lines.join("\n")
}

fn parse_ai_round_plan(raw_output: &str, round: usize) -> Result<AiRoundPlan, String> {
    let mut candidates: Vec<String> = Vec::new();
    if let Ok(re) = Regex::new(r"(?is)```(?:json)?\s*([\s\S]*?)```") {
        for caps in re.captures_iter(raw_output) {
            if let Some(m) = caps.get(1) {
                candidates.push(m.as_str().trim().to_string());
            }
        }
    }
    if let (Some(first), Some(last)) = (raw_output.find('{'), raw_output.rfind('}')) {
        if last > first {
            candidates.push(raw_output[first..=last].to_string());
        }
    }

    for cand in candidates {
        if let Ok(parsed) = serde_json::from_str::<Value>(&cand) {
            if !parsed.is_object() {
                continue;
            }
            let now = now_ms();
            let mut actions = Vec::new();
            if let Some(arr) = parsed.get("actions").and_then(|v| v.as_array()) {
                for (idx, item) in arr.iter().enumerate() {
                    let Some(kind) = item
                        .get("kind")
                        .and_then(|v| serde_json::from_value::<BrowserActionKind>(v.clone()).ok())
                    else {
                        continue;
                    };
                    let seq = TMP_PROFILE_SEQ.fetch_add(1, Ordering::Relaxed);
                    actions.push(BrowserAction {
                        id: format!("act-ai-{}-{}-{}-{}", round, idx, now, seq),
                        kind,
                        label: item
                            .get("label")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string),
                        url: item
                            .get("url")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string),
                        selector: item
                            .get("selector")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string),
                        value: item
                            .get("value")
                            .and_then(|v| v.as_str())
                            .map(str::to_string),
                        timeout_ms: item.get("timeoutMs").and_then(|v| v.as_u64()).filter(|t| *t > 0),
                        delay_ms: item.get("delayMs").and_then(|v| v.as_u64()),
                    });
                }
            }
            return Ok(AiRoundPlan {
                done: parsed.get("done").and_then(|v| v.as_bool()).unwrap_or(false),
                passed: parsed
                    .get("passed")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(true),
                thought: parsed
                    .get("thought")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .unwrap_or("")
                    .to_string(),
                summary: parsed
                    .get("summary")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .unwrap_or("")
                    .to_string(),
                actions,
            });
        }
    }

    let sample: String = raw_output.trim().chars().take(300).collect();
    Err(format!(
        "无法解析 AI CLI 返回的探索计划 JSON，原始输出：{}",
        sample
    ))
}

pub(crate) async fn exec_single_action(
    cdp: &mut CdpSession,
    act: &BrowserAction,
    base_url: Option<&str>,
    safe_run_id: &str,
    shot_seq: &mut usize,
    screenshots: &mut Vec<BrowserScreenshotArtifact>,
    logs: &mut Vec<String>,
    cancel_flag: &AtomicBool,
) -> Result<(), String> {
    let timeout_ms = act.timeout_ms.filter(|t| *t > 0).unwrap_or(8_000);
    match act.kind {
        BrowserActionKind::Goto => {
            let target_url = resolve_target_url(act.url.as_deref(), base_url)?;
            let nav = cdp
                .send(
                    "Page.navigate",
                    json!({ "url": target_url }),
                    timeout_ms.max(15_000),
                )
                .await?;
            if let Some(et) = nav.get("errorText").and_then(|v| v.as_str()) {
                return Err(format!("打开页面失败: {}", et));
            }
            let end =
                tokio::time::Instant::now() + std::time::Duration::from_millis(timeout_ms.max(15_000));
            while tokio::time::Instant::now() < end {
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
                return Err("wait_selector 缺少 selector".into());
            }
            wait_for_element(cdp, sel, timeout_ms, cancel_flag).await?;
        }
        BrowserActionKind::Fill => {
            let sel = act.selector.as_deref().unwrap_or("").trim();
            if sel.is_empty() {
                return Err("fill 缺少 selector".into());
            }
            wait_for_element(cdp, sel, timeout_ms, cancel_flag).await?;
            let val = act.value.as_deref().unwrap_or("");
            let sel_json = serde_json::to_string(sel).unwrap_or_else(|_| "\"\"".into());
            let val_json = serde_json::to_string(val).unwrap_or_else(|_| "\"\"".into());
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
                return Err(format!("填充元素失败: {}", sel));
            }
        }
        BrowserActionKind::Click => {
            let sel = act.selector.as_deref().unwrap_or("").trim();
            if sel.is_empty() {
                return Err("click 缺少 selector".into());
            }
            wait_for_element(cdp, sel, timeout_ms, cancel_flag).await?;
            let sel_json = serde_json::to_string(sel).unwrap_or_else(|_| "\"\"".into());
            let expr = format!(
                r#"(() => {{
                    {finder}
                    const el = __sdFind({sel});
                    if (!el) return false;
                    el.scrollIntoView({{ block: 'center' }});
                    if (el.tagName === 'A' && el.getAttribute('target') === '_blank') {{
                      el.setAttribute('target', '_self');
                    }}
                    el.click();
                    return true;
                }})()"#,
                finder = DOM_FINDER_SNIPPET,
                sel = sel_json
            );
            let res = cdp.eval_value(&expr, 10_000).await?;
            if res.as_bool() != Some(true) {
                return Err(format!("点击元素失败: {}", sel));
            }
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        }
        BrowserActionKind::Press => {
            let key = act.value.as_deref().unwrap_or("Enter").trim();
            let vk = match key {
                "Enter" => 13,
                "Escape" => 27,
                "Tab" => 9,
                _ => 0,
            };
            cdp.send(
                "Input.dispatchKeyEvent",
                json!({ "type": "keyDown", "key": key, "code": key, "windowsVirtualKeyCode": vk }),
                5000,
            )
            .await?;
            cdp.send(
                "Input.dispatchKeyEvent",
                json!({ "type": "keyUp", "key": key, "code": key }),
                5000,
            )
            .await?;
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        }
        BrowserActionKind::Wait => {
            let ms = act.delay_ms.unwrap_or(800).min(15_000);
            tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
        }
        BrowserActionKind::AssertText => {
            let expected = act.value.as_deref().unwrap_or("").trim();
            if expected.is_empty() {
                return Err("assert_text 缺少期望文本".into());
            }
            let sel = act.selector.as_deref().unwrap_or("").trim();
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
            let end = tokio::time::Instant::now() + std::time::Duration::from_millis(timeout_ms);
            while tokio::time::Instant::now() < end {
                if let Ok(v) = cdp.eval_value(&expr, 5000).await {
                    if v.as_str().unwrap_or("").contains(expected) {
                        return Ok(());
                    }
                }
                tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            }
            return Err(format!("文本断言失败：未找到「{}」", expected));
        }
        BrowserActionKind::AssertUrl => {
            let expected = act
                .url
                .as_deref()
                .or(act.value.as_deref())
                .unwrap_or("")
                .trim();
            if expected.is_empty() {
                return Err("assert_url 缺少期望 URL".into());
            }
            let end = tokio::time::Instant::now() + std::time::Duration::from_millis(timeout_ms);
            let mut cur = String::new();
            while tokio::time::Instant::now() < end {
                if let Ok(v) = cdp.eval_value("window.location.href", 5000).await {
                    cur = v.as_str().unwrap_or("").to_string();
                    if cur.contains(expected) {
                        return Ok(());
                    }
                }
                tokio::time::sleep(std::time::Duration::from_millis(150)).await;
            }
            return Err(format!("URL 断言失败：期望包含「{}」，实际为「{}」", expected, cur));
        }
        BrowserActionKind::Screenshot => {
            let label = act
                .label
                .as_deref()
                .or(act.value.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("探索截图");
            capture_screenshot(cdp, safe_run_id, label, shot_seq, screenshots, logs).await;
        }
    }
    Ok(())
}

// --- Axum Handler ---

pub async fn ai_explore_service_browser(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    let started_at = now_ms();
    let cfg = state.config.read().await.clone();
    let Some(svc) = cfg.services.iter().find(|s| s.id == id).cloned() else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "未找到服务" }))).into_response();
    };
    let goal = body
        .get("goal")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    if goal.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "请输入自然语言页面测试目标" })),
        )
            .into_response();
    }

    let raw_start_url = body
        .get("startUrl")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("/")
        .to_string();
    let provider_override = body
        .get("provider")
        .and_then(|v| serde_json::from_value::<AiCliProviderId>(v.clone()).ok());
    let headed = body
        .get("headed")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let max_rounds = body
        .get("maxRounds")
        .and_then(|v| v.as_u64())
        .map(|n| (n as usize).clamp(1, 10))
        .unwrap_or(6);
    let auto_start = body
        .get("autoStartService")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);

    let ai_cfg = get_effective_ai_cli_config(&cfg, provider_override.as_ref());
    let mut cli_used = format!("{:?}", ai_cfg.provider).to_lowercase();
    let mut logs: Vec<String> = Vec::new();
    let mut recorded_actions: Vec<BrowserAction> = Vec::new();
    let mut screenshots: Vec<BrowserScreenshotArtifact> = Vec::new();
    let mut shot_seq: usize = 1;
    let seq = TMP_PROFILE_SEQ.fetch_add(1, Ordering::Relaxed);
    let explore_run_id = format!("explore-{}-{}", started_at, seq);

    let Some(browser_exe) = find_local_browser_executable() else {
        return Json(AiBrowserExploreResult {
            ok: false,
            passed: false,
            summary: String::new(),
            recorded_actions,
            screenshots,
            browser_console_errors: Vec::new(),
            browser_network_errors: Vec::new(),
            network_anomalies: None,
            page_html_digest: None,
            rounds: 0,
            log: String::new(),
            cli_used,
            duration_ms: now_ms().saturating_sub(started_at),
            error: Some("未在本机找到 Microsoft Edge 或 Google Chrome".into()),
        })
        .into_response();
    };

    if auto_start {
        let rt = state.pm.get_runtime(&svc.id).await;
        if rt.status != ServiceRuntimeStatus::Running {
            if rt.status != ServiceRuntimeStatus::Starting {
                logs.push(format!(
                    "[Service] 服务尚未运行，自动启动「{}」并等待就绪...",
                    svc.name
                ));
                if let Err(e) = state
                    .pm
                    .start_service(svc.clone(), cfg.clone(), None, None, false)
                    .await
                {
                    return Json(AiBrowserExploreResult {
                        ok: false,
                        passed: false,
                        summary: String::new(),
                        recorded_actions,
                        screenshots,
                        browser_console_errors: Vec::new(),
                        browser_network_errors: Vec::new(),
                        network_anomalies: None,
                        page_html_digest: None,
                        rounds: 0,
                        log: logs.join("\n"),
                        cli_used,
                        duration_ms: now_ms().saturating_sub(started_at),
                        error: Some(format!("自动启动服务失败: {}", e)),
                    })
                    .into_response();
                }
            }
            state.pm.wait_for_ready(&svc.id, 40_000).await;
            let after_rt = state.pm.get_runtime(&svc.id).await;
            if after_rt.status != ServiceRuntimeStatus::Running {
                return Json(AiBrowserExploreResult {
                    ok: false,
                    passed: false,
                    summary: String::new(),
                    recorded_actions,
                    screenshots,
                    browser_console_errors: Vec::new(),
                    browser_network_errors: Vec::new(),
                    network_anomalies: None,
                    page_html_digest: None,
                    rounds: 0,
                    log: logs.join("\n"),
                    cli_used,
                    duration_ms: now_ms().saturating_sub(started_at),
                    error: Some(
                        after_rt
                            .last_error
                            .unwrap_or_else(|| format!("自动启动服务失败（状态: {:?}）", after_rt.status)),
                    ),
                })
                .into_response();
            }
        }
    }

    let all_runtimes = discover_all_runtimes(&cfg).await;
    let resolved = resolve_service_execution(&svc, &cfg, None, None, &all_runtimes);
    let live_rt = state.pm.get_runtime(&svc.id).await;
    let active_port = live_rt
        .actual_port
        .or(live_rt.detected_port)
        .or(resolved.preview.port)
        .or(svc.port);
    let base_url = live_rt
        .entry_url
        .clone()
        .or_else(|| resolved.preview.entry_url.clone())
        .or_else(|| {
            active_port.map(|p| {
                crate::frontend_analyzer::build_entry_url(
                    p,
                    resolved
                        .preview
                        .base_path
                        .as_deref()
                        .or(svc.base_path.as_deref()),
                    "127.0.0.1",
                )
            })
        });
    let mut cli_env = resolved.spawn_env;
    cli_env.insert("SERVICEDECK_SERVICE_NAME".into(), svc.name.clone());
    if let (Some(p), Some(ref u)) = (active_port, &base_url) {
        cli_env.insert("SERVICEDECK_SERVICE_PORT".into(), p.to_string());
        cli_env.insert(
            "SERVICEDECK_SERVICE_URL".into(),
            u.trim_end_matches('/').to_string(),
        );
        cli_env.insert("SERVICEDECK_SERVICE_ENTRY_URL".into(), u.clone());
    }

    let debug_port = match get_free_port() {
        Ok(p) => p,
        Err(e) => {
            return Json(AiBrowserExploreResult {
                ok: false,
                passed: false,
                summary: String::new(),
                recorded_actions,
                screenshots,
                browser_console_errors: Vec::new(),
                browser_network_errors: Vec::new(),
                network_anomalies: None,
                page_html_digest: None,
                rounds: 0,
                log: logs.join("\n"),
                cli_used,
                duration_ms: now_ms().saturating_sub(started_at),
                error: Some(e),
            })
            .into_response();
        }
    };

    let profile_dir =
        std::env::temp_dir().join(format!("servicedeck-ai-explore-{}-{}", started_at, seq));
    let _ = fs::create_dir_all(&profile_dir);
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
            return Json(AiBrowserExploreResult {
                ok: false,
                passed: false,
                summary: String::new(),
                recorded_actions,
                screenshots,
                browser_console_errors: Vec::new(),
                browser_network_errors: Vec::new(),
                network_anomalies: None,
                page_html_digest: None,
                rounds: 0,
                log: logs.join("\n"),
                cli_used,
                duration_ms: now_ms().saturating_sub(started_at),
                error: Some(format!("启动浏览器失败: {}", e)),
            })
            .into_response();
        }
    };
    let pid = child.id().unwrap_or(0);
    let cancel_flag = AtomicBool::new(false);
    let mut session: Option<CdpSession> = None;
    let mut rounds_executed: usize = 0;

    let explore_outcome: Result<(bool, String), String> = async {
        let ws_url = wait_for_cdp_ws_url(debug_port, &cancel_flag).await?;
        let mut cdp = CdpSession::connect(&ws_url).await?;
        cdp.send("Page.enable", json!({}), 10_000).await?;
        cdp.send("Runtime.enable", json!({}), 10_000).await?;
        cdp.send("Network.enable", json!({}), 10_000).await?;
        cdp.send("Log.enable", json!({}), 10_000).await?;
        cdp.send(
            "Emulation.setDeviceMetricsOverride",
            json!({ "width": 1280, "height": 800, "deviceScaleFactor": 1, "mobile": false }),
            10_000,
        )
        .await?;
        session = Some(cdp);

        let initial_action = BrowserAction {
            id: format!("act-init-{}", started_at),
            kind: BrowserActionKind::Goto,
            label: None,
            url: Some(raw_start_url.clone()),
            selector: None,
            value: None,
            timeout_ms: None,
            delay_ms: None,
        };
        let resolved_start = resolve_target_url(Some(&raw_start_url), base_url.as_deref())?;
        logs.push(format!("[Init] 打开起始页面: {}", resolved_start));
        exec_single_action(
            session.as_mut().unwrap(),
            &initial_action,
            base_url.as_deref(),
            &explore_run_id,
            &mut shot_seq,
            &mut screenshots,
            &mut logs,
            &cancel_flag,
        )
        .await?;
        recorded_actions.push(initial_action);

        let mut last_action_error: Option<String> = None;

        for round in 1..=max_rounds {
            rounds_executed = round;
            let cdp = session.as_mut().unwrap();
            let snapshot = cdp.eval_value(DOM_SNAPSHOT_SCRIPT, 10_000).await?;
            let elem_count = snapshot
                .get("elements")
                .and_then(|v| v.as_array())
                .map(|a| a.len())
                .unwrap_or(0);
            let snap_url = snapshot.get("url").and_then(|v| v.as_str()).unwrap_or("");
            logs.push(format!(
                "[Round {}/{}] 观察页面 {}（可交互元素 {} 个）",
                round, max_rounds, snap_url, elem_count
            ));

            let diag_sec = if elem_count == 0
                || !cdp.network_anomalies.is_empty()
                || !cdp.console_errors.is_empty()
            {
                let html_dig = cdp.capture_page_html_digest(4_000).await;
                let cur_rt = state.pm.get_runtime(&svc.id).await;
                let cur_logs = state.pm.get_logs(&svc.id, Some(40)).await;
                let rt_truth = crate::cross_end_diagnosis::build_service_runtime_truth(
                    &svc,
                    &cur_rt,
                    &cur_logs,
                    Some("frontend".into()),
                );
                let bundle = crate::cross_end_diagnosis::build_cross_end_diagnosis_bundle(
                    cdp.network_anomalies.clone(),
                    html_dig,
                    vec![rt_truth],
                    cdp.console_errors.clone(),
                    Vec::new(),
                );
                Some(crate::cross_end_diagnosis::format_cross_end_diagnosis_for_prompt(&bundle))
            } else {
                None
            };

            let prompt = build_explore_prompt(
                &svc,
                &goal,
                round,
                max_rounds,
                &snapshot,
                &recorded_actions,
                &cdp.console_errors,
                &cdp.network_errors,
                last_action_error.as_deref(),
                diag_sec.as_deref(),
            );
            last_action_error = None;

            let ai_res = invoke_ai_cli(
                &ai_cfg,
                &prompt,
                &svc.cwd,
                Some(&cli_env),
                Some(90_000),
                None,
                None,
            )
            .await;
            cli_used = ai_res.cli_used;
            if !ai_res.ok {
                return Err(ai_res.error.unwrap_or_else(|| "AI CLI 调用失败".into()));
            }

            let plan = parse_ai_round_plan(&ai_res.output, round)?;
            if !plan.thought.is_empty() {
                logs.push(format!("  🤖 AI 思考: {}", plan.thought));
            }

            let mut round_failed = false;
            for act in plan.actions {
                let kind_s = serde_json::to_value(&act.kind)
                    .ok()
                    .and_then(|v| v.as_str().map(str::to_string))
                    .unwrap_or_else(|| "action".into());
                let detail = act
                    .selector
                    .as_deref()
                    .or(act.url.as_deref())
                    .or(act.label.as_deref())
                    .or(act.value.as_deref())
                    .unwrap_or("");
                logs.push(format!("  ▶ 执行动作 {} {}", kind_s, detail).trim_end().to_string());
                match exec_single_action(
                    session.as_mut().unwrap(),
                    &act,
                    base_url.as_deref(),
                    &explore_run_id,
                    &mut shot_seq,
                    &mut screenshots,
                    &mut logs,
                    &cancel_flag,
                )
                .await
                {
                    Ok(()) => recorded_actions.push(act),
                    Err(e) => {
                        logs.push(format!("  ⚠ 动作失败: {}", e));
                        last_action_error = Some(e);
                        round_failed = true;
                        break;
                    }
                }
            }

            if plan.done && !round_failed {
                if screenshots.is_empty() {
                    capture_screenshot(
                        session.as_mut().unwrap(),
                        &explore_run_id,
                        "AI 探索完成截图",
                        &mut shot_seq,
                        &mut screenshots,
                        &mut logs,
                    )
                    .await;
                    recorded_actions.push(BrowserAction {
                        id: format!("act-final-shot-{}", now_ms()),
                        kind: BrowserActionKind::Screenshot,
                        label: Some("AI 探索完成截图".into()),
                        url: None,
                        selector: None,
                        value: None,
                        timeout_ms: None,
                        delay_ms: None,
                    });
                }
                let summary = if !plan.summary.is_empty() {
                    plan.summary
                } else if !plan.thought.is_empty() {
                    plan.thought
                } else {
                    "AI 页面探索已完成".into()
                };
                logs.push(format!("✓ 探索结束（passed={}）：{}", plan.passed, summary));
                return Ok((plan.passed, summary));
            }
        }

        if screenshots.is_empty() {
            if let Some(cdp) = session.as_mut() {
                capture_screenshot(
                    cdp,
                    &explore_run_id,
                    "达到最大轮次截图",
                    &mut shot_seq,
                    &mut screenshots,
                    &mut logs,
                )
                .await;
            }
        }
        Ok((
            false,
            format!(
                "已达到最大探索轮次 ({})，共录制 {} 个动作，可先固化后手动微调。",
                max_rounds,
                recorded_actions.len()
            ),
        ))
    }
    .await;

    let mut console_errors = Vec::new();
    let mut network_errors = Vec::new();
    let mut network_anomalies = Vec::new();
    let mut page_html_digest: Option<PageHtmlDigest> = None;
    if let Some(mut cdp) = session.take() {
        cdp.drain_events(120).await;
        if explore_outcome.is_err()
            || !cdp.network_anomalies.is_empty()
            || !cdp.console_errors.is_empty()
        {
            page_html_digest = cdp.capture_page_html_digest(4_000).await;
        }
        if explore_outcome.is_err() {
            capture_screenshot(
                &mut cdp,
                &explore_run_id,
                "探索异常现场截图",
                &mut shot_seq,
                &mut screenshots,
                &mut logs,
            )
            .await;
        }
        console_errors = std::mem::take(&mut cdp.console_errors);
        network_errors = std::mem::take(&mut cdp.network_errors);
        network_anomalies = std::mem::take(&mut cdp.network_anomalies);
        cdp.close().await;
    }

    if pid > 0 {
        let _ = terminate_process_tree_verified(&[pid], 3000).await;
    }
    let _ = fs::remove_dir_all(&profile_dir);

    let anomalies_opt = if network_anomalies.is_empty() {
        None
    } else {
        Some(network_anomalies)
    };
    let duration_ms = now_ms().saturating_sub(started_at);
    match explore_outcome {
        Ok((passed, summary)) => Json(AiBrowserExploreResult {
            ok: true,
            passed,
            summary,
            recorded_actions,
            screenshots,
            browser_console_errors: console_errors,
            browser_network_errors: network_errors,
            network_anomalies: anomalies_opt,
            page_html_digest,
            rounds: rounds_executed,
            log: logs.join("\n"),
            cli_used,
            duration_ms,
            error: None,
        })
        .into_response(),
        Err(msg) => {
            logs.push(format!("✖ 探索中断: {}", msg));
            Json(AiBrowserExploreResult {
                ok: false,
                passed: false,
                summary: String::new(),
                recorded_actions,
                screenshots,
                browser_console_errors: console_errors,
                browser_network_errors: network_errors,
                network_anomalies: anomalies_opt,
                page_html_digest,
                rounds: rounds_executed,
                log: logs.join("\n"),
                cli_used,
                duration_ms,
                error: Some(msg),
            })
            .into_response()
        }
    }
}
