use crate::frontend_analyzer::{build_entry_url, resolve_effective_service_base_path};
use crate::models::{
    now_ms, BrowserNetworkAnomaly, CorrelatedServiceError, CrossEndDiagnosisBundle, LogEntry,
    PageHtmlDigest, ServiceConfig, ServiceRuntime, ServiceRuntimeTruth,
};
use crate::readiness_probe::{extract_startup_endpoint_info, uncompiled_html_template_re};
use regex::Regex;
use std::collections::HashSet;
use std::sync::OnceLock;

pub fn collect_startup_key_lines_from_logs(logs: &[LogEntry], max_lines: usize) -> Vec<String> {
    let mut out = Vec::new();
    for entry in logs {
        if entry.stream == "system" {
            continue;
        }
        let ep = extract_startup_endpoint_info(&entry.plain);
        if ep.is_key_startup_line {
            let trimmed: String = entry.plain.trim().chars().take(240).collect();
            if !trimmed.is_empty() && !out.contains(&trimmed) {
                out.push(trimmed);
                if out.len() >= max_lines {
                    break;
                }
            }
        }
    }
    out
}

pub fn build_service_runtime_truth(
    service: &ServiceConfig,
    runtime: &ServiceRuntime,
    logs: &[LogEntry],
    role: Option<String>,
) -> ServiceRuntimeTruth {
    let base_path = resolve_effective_service_base_path(service);
    let configured_port = runtime.configured_port.or(service.port);
    let actual_port = runtime.actual_port.or(runtime.detected_port);
    let effective_port = actual_port.or(configured_port);
    let entry_url = runtime.entry_url.clone().or_else(|| {
        effective_port.map(|p| build_entry_url(p, base_path.as_deref(), "127.0.0.1"))
    });
    let startup_key_lines = if !runtime.startup_key_lines.is_empty() {
        runtime.startup_key_lines.clone()
    } else {
        collect_startup_key_lines_from_logs(logs, 8)
    };

    ServiceRuntimeTruth {
        service_id: service.id.clone(),
        service_name: service.name.clone(),
        role,
        configured_port,
        actual_port,
        pid: if runtime.wsl_distro.is_some() {
            None
        } else {
            runtime.pid
        },
        port_pid_verified: runtime.port_pid_verified,
        base_path,
        entry_url,
        startup_key_lines,
    }
}

pub fn analyze_deterministic_cross_end_hints(
    network_anomalies: &[BrowserNetworkAnomaly],
    page_html_digest: Option<&PageHtmlDigest>,
    service_runtime_truth: &[ServiceRuntimeTruth],
    console_errors: &[String],
) -> Vec<String> {
    let mut hints = Vec::new();
    let head_and_body = match page_html_digest {
        Some(d) => format!("{}\n{}", d.head_html, d.body_html),
        None => String::new(),
    };

    static TPL_TOKEN_RE: OnceLock<Regex> = OnceLock::new();
    let tpl_re = TPL_TOKEN_RE
        .get_or_init(|| Regex::new(r"(?is)(?:<%=|&lt;%=).*?(?:%>|%&gt;)|%PUBLIC_URL%").unwrap());

    let mut detected_tokens: Vec<String> = Vec::new();
    let mut seen_tok = HashSet::new();
    if let Some(d) = page_html_digest {
        if let Some(ref toks) = d.uncompiled_template_tokens {
            for t in toks {
                if seen_tok.insert(t.clone()) {
                    detected_tokens.push(t.clone());
                }
            }
        }
    }
    for m in tpl_re.find_iter(&head_and_body) {
        let t = m
            .as_str()
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&LT;", "<")
            .replace("&GT;", ">")
            .trim()
            .to_string();
        if seen_tok.insert(t.clone()) {
            detected_tokens.push(t);
        }
    }

    let has_uncompiled_template =
        !detected_tokens.is_empty() || uncompiled_html_template_re().is_match(&head_and_body);

    let has_encoded_tpl_404 = network_anomalies.iter().any(|a| {
        let ul = a.url.to_ascii_lowercase();
        ul.contains("%3c%25") || ul.contains("<%=") || ul.contains("base_url") || ul.contains("public_url")
    });
    let html_for_assets: Vec<&BrowserNetworkAnomaly> = network_anomalies
        .iter()
        .filter(|a| a.reason == "html_returned_for_asset")
        .collect();
    let asset_404s: Vec<&BrowserNetworkAnomaly> = network_anomalies
        .iter()
        .filter(|a| {
            a.reason == "http_error"
                && a.status == Some(404)
                && (matches!(a.resource_type.as_deref(), Some("script") | Some("stylesheet"))
                    || a.url.contains(".js")
                    || a.url.contains(".css"))
        })
        .collect();
    let has_unexpected_lt = console_errors.iter().any(|e| {
        e.contains("Unexpected token '<'") || e.contains("Unexpected token <")
    });

    let mut matched_missing_bp_svc: Option<&ServiceRuntimeTruth> = None;
    let parsed_page = page_html_digest
        .and_then(|d| if d.url.is_empty() { None } else { reqwest::Url::parse(&d.url).ok() });

    if let Some(ref pu) = parsed_page {
        let page_port = pu.port().unwrap_or(if pu.scheme() == "https" { 443 } else { 80 });
        for st in service_runtime_truth {
            if let (Some(cfg_p), Some(act_p)) = (st.configured_port, st.actual_port) {
                if cfg_p != act_p && page_port == cfg_p {
                    hints.push(format!(
                        "端口顺延未同步：当前浏览器访问端口 :{} 是服务「{}」的旧配置端口，但该服务实际已顺延监听 :{}（真实入口 {}），可能误命中其它占用 :{} 的进程。",
                        page_port,
                        st.service_name,
                        act_p,
                        st.entry_url.as_deref().unwrap_or(""),
                        page_port
                    ));
                }
            }
            let norm_base = st
                .base_path
                .as_deref()
                .filter(|b| *b != "/")
                .map(|b| b.trim_end_matches('/'))
                .unwrap_or("");
            let svc_port = st.actual_port.or(st.configured_port);
            if !norm_base.is_empty() && svc_port == Some(page_port) {
                let pathname = pu.path();
                if pathname != norm_base && !pathname.starts_with(&format!("{}/", norm_base)) {
                    matched_missing_bp_svc = Some(st);
                }
            }
        }
    }

    if matched_missing_bp_svc.is_none()
        && (has_uncompiled_template || has_encoded_tpl_404 || !html_for_assets.is_empty())
    {
        matched_missing_bp_svc = service_runtime_truth
            .iter()
            .find(|st| st.base_path.as_deref().is_some_and(|b| !b.is_empty() && b != "/"));
    }

    if let Some(st) = matched_missing_bp_svc.filter(|_| {
        has_uncompiled_template
            || has_encoded_tpl_404
            || !html_for_assets.is_empty()
            || !asset_404s.is_empty()
            || has_unexpected_lt
            || parsed_page.is_some()
    }) {
        let bp = st.base_path.as_deref().unwrap_or("/");
        let entry = st.entry_url.as_deref().unwrap_or("");
        let tok_note = if !detected_tokens.is_empty() {
            format!(
                "，页面 HTML <head>/<body> 暴露未编译模板语法 ({})",
                detected_tokens.iter().take(3).cloned().collect::<Vec<_>>().join(", ")
            )
        } else {
            String::new()
        };
        let page_u = page_html_digest
            .map(|d| d.url.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("(裸根路径)");
        hints.push(format!(
            "缺少前端 publicPath 路径前缀「{}」：服务「{}」配置了路径前缀 {}（真实启动入口为 {}），但当前访问了缺少该前缀的地址 {}，导致命中了 Dev Server 未编译的原始 public/index.html 静态回退{}。请改为访问包含 publicPath 的完整入口 {}。",
            bp, st.service_name, bp, entry, page_u, tok_note, entry
        ));
    } else if has_uncompiled_template || has_encoded_tpl_404 {
        let tok_str = if detected_tokens.is_empty() {
            "<%= BASE_URL %>".to_string()
        } else {
            detected_tokens.iter().take(3).cloned().collect::<Vec<_>>().join(", ")
        };
        hints.push(format!(
            "命中未编译的原始 public/index.html 模板（检测到 {} 未被构建器替换）：通常是因为前端服务配置了非根 publicPath / base 路径前缀，而浏览器访问了缺少 publicPath 前缀的裸根路径，导致静态脚本 URL 变成 404 或返回 text/html（引发 SyntaxError: Unexpected token '<' 与白屏）。请检查服务启动日志中的 Local 完整入口地址（含 publicPath）。",
            tok_str
        ));
    } else if !html_for_assets.is_empty() || has_unexpected_lt {
        let sample_u = html_for_assets
            .first()
            .or_else(|| asset_404s.first())
            .map(|a| format!(" ({})", a.url))
            .unwrap_or_default();
        hints.push(format!(
            "静态脚本/样式资源返回了 text/html 而非 JS/CSS{}：浏览器将回退 HTML 当作脚本解析从而触发 SyntaxError: Unexpected token '<'。请检查前端 publicPath / base 路径前缀是否缺失，或静态资源路径是否被路由回退拦截。",
            sample_u
        ));
    }

    hints
}

pub fn build_cross_end_diagnosis_bundle(
    mut network_anomalies: Vec<BrowserNetworkAnomaly>,
    page_html_digest: Option<PageHtmlDigest>,
    service_runtime_truth: Vec<ServiceRuntimeTruth>,
    mut console_errors: Vec<String>,
    mut correlated_backend_errors: Vec<CorrelatedServiceError>,
) -> CrossEndDiagnosisBundle {
    network_anomalies.truncate(40);
    console_errors.truncate(30);
    correlated_backend_errors.truncate(20);
    let bounded_digest = page_html_digest.map(|mut d| {
        d.head_html = d.head_html.chars().take(2048).collect();
        d.body_html = d.body_html.chars().take(2048).collect();
        d
    });
    let hints = analyze_deterministic_cross_end_hints(
        &network_anomalies,
        bounded_digest.as_ref(),
        &service_runtime_truth,
        &console_errors,
    );
    CrossEndDiagnosisBundle {
        captured_at: now_ms(),
        network_anomalies,
        page_html_digest: bounded_digest,
        service_runtime_truth,
        console_errors,
        correlated_backend_errors,
        deterministic_hints: if hints.is_empty() { None } else { Some(hints) },
    }
}

pub fn format_cross_end_diagnosis_for_prompt(bundle: &CrossEndDiagnosisBundle) -> String {
    let mut lines = vec!["## 跨端故障一手证据诊断包 (Cross-End Diagnosis Bundle)".to_string()];

    if let Some(ref hints) = bundle.deterministic_hints {
        if !hints.is_empty() {
            lines.push("### 确定性特征命中提示（高置信度一手证据）".into());
            for h in hints {
                lines.push(format!("- ⚡ {}", h));
            }
        }
    }

    if !bundle.service_runtime_truth.is_empty() {
        lines.push("### 服务运行时真相 (Runtime Truth · PID 核验与完整入口)".into());
        for st in &bundle.service_runtime_truth {
            let cfg_p = st.configured_port.map(|p| p.to_string()).unwrap_or_else(|| "未设".into());
            let act_p = st.actual_port.map(|p| p.to_string()).unwrap_or_else(|| "未知".into());
            let pid_v = match st.port_pid_verified {
                Some(true) => "true",
                Some(false) => "false",
                None => "n/a",
            };
            let key_log = if st.startup_key_lines.is_empty() {
                String::new()
            } else {
                let tail: Vec<String> = st.startup_key_lines.iter().rev().take(4).rev().cloned().collect();
                format!("\n  启动关键日志: {}", tail.join(" | "))
            };
            lines.push(format!(
                "- [{}] ({}) configuredPort={}, actualPort={}, pidVerified={} | basePath={}, entryUrl={}{}",
                st.service_name,
                st.role.as_deref().unwrap_or("service"),
                cfg_p,
                act_p,
                pid_v,
                st.base_path.as_deref().unwrap_or("/"),
                st.entry_url.as_deref().unwrap_or("未知"),
                key_log
            ));
        }
    }

    if !bundle.network_anomalies.is_empty() {
        lines.push("### 浏览器 Network 异常清单 (>=400 / 请求失败 / 静态资源返回 text/html)".into());
        for a in bundle.network_anomalies.iter().rev().take(15).rev() {
            let tag = if a.reason == "html_returned_for_asset" {
                "[ASSET_RETURNED_HTML]".to_string()
            } else if a.reason == "request_failed" {
                format!("[FAILED:{}]", a.error_text.as_deref().unwrap_or("ERR"))
            } else {
                format!("[HTTP_{}]", a.status.map(|s| s.to_string()).unwrap_or_else(|| "?".into()))
            };
            lines.push(format!(
                "- {} {} {} (resource={}, content-type={})",
                tag,
                a.method.as_deref().unwrap_or("GET"),
                a.url,
                a.resource_type.as_deref().unwrap_or("?"),
                a.content_type.as_deref().unwrap_or("n/a")
            ));
        }
    }

    if let Some(ref d) = bundle.page_html_digest {
        lines.push("### 当前页面 HTML 摘要 (<head> 与 <body> 前 2KB)".into());
        lines.push(format!("- 当前页面 URL: {}", if d.url.is_empty() { "(空)" } else { &d.url }));
        lines.push(format!("- document.title: {}", if d.title.is_empty() { "(空)" } else { &d.title }));
        if let Some(ref toks) = d.uncompiled_template_tokens {
            if !toks.is_empty() {
                lines.push(format!("- 发现未编译模板占位符: {}", toks.join(", ")));
            }
        }
        if !d.head_html.is_empty() {
            lines.push(format!("- <head> 前 2KB:\n```html\n{}\n```", d.head_html));
        }
        if !d.body_html.is_empty() {
            lines.push(format!("- <body> 前 2KB:\n```html\n{}\n```", d.body_html));
        }
    }

    if !bundle.console_errors.is_empty() {
        lines.push("### 浏览器 Console 报错".into());
        for c in bundle.console_errors.iter().rev().take(10).rev() {
            lines.push(format!("- {}", c));
        }
    }

    if !bundle.correlated_backend_errors.is_empty() {
        lines.push("### 同一时段服务端真实 ERROR 日志".into());
        for b in bundle.correlated_backend_errors.iter().rev().take(8).rev() {
            lines.push(format!("- [{}] {}", b.service_name, b.line));
        }
    }

    lines.join("\n")
}

pub fn synthesize_root_cause_from_bundle(
    failure_reason: &str,
    bundle: Option<&CrossEndDiagnosisBundle>,
) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(b) = bundle {
        if let Some(ref hints) = b.deterministic_hints {
            parts.extend(hints.clone());
        }
    }
    if !failure_reason.is_empty() && !parts.iter().any(|p| p.contains(failure_reason)) {
        parts.push(failure_reason.to_string());
    }
    if let Some(b) = bundle {
        if !b.network_anomalies.is_empty() && parts.len() < 3 {
            let sample: String = b
                .network_anomalies
                .iter()
                .take(4)
                .map(|a| {
                    let prefix = if a.reason == "html_returned_for_asset" {
                        "HTML回退污染资源".to_string()
                    } else {
                        format!(
                            "HTTP {}",
                            a.status
                                .map(|s| s.to_string())
                                .or_else(|| a.error_text.clone())
                                .unwrap_or_else(|| "?".into())
                        )
                    };
                    match a.content_type.as_deref() {
                        Some(ct) if !ct.is_empty() => format!("{} {} ({})", prefix, a.url, ct),
                        _ => format!("{} {}", prefix, a.url),
                    }
                })
                .collect::<Vec<_>>()
                .join("；");
            parts.push(format!("Network 异常证据：{}", sample));
        }
        if !b.correlated_backend_errors.is_empty() {
            let back_lines: Vec<String> = b
                .correlated_backend_errors
                .iter()
                .rev()
                .take(3)
                .rev()
                .map(|e| format!("[{}] {}", e.service_name, e.line))
                .collect();
            parts.push(format!("关联后端异常日志：\n{}", back_lines.join("\n")));
        }
    }
    parts.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pinpoints_missing_public_path_when_raw_template_and_404_detected() {
        let anomalies = vec![BrowserNetworkAnomaly {
            url: "http://127.0.0.1:5174/%3C%=%20BASE_URL%20%%3Efavicon.ico".into(),
            method: Some("GET".into()),
            status: Some(404),
            content_type: Some("text/html".into()),
            resource_type: Some("other".into()),
            error_text: None,
            reason: "http_error".into(),
        }];
        let digest = PageHtmlDigest {
            url: "http://127.0.0.1:5174/".into(),
            title: "adsm".into(),
            head_html: "<head><link rel=\"icon\" href=\"<%= BASE_URL %>favicon.ico\"></head>"
                .into(),
            body_html: "<body><div id=\"app\"></div></body>".into(),
            uncompiled_template_tokens: Some(vec!["<%= BASE_URL %>".into()]),
        };
        let truth = vec![ServiceRuntimeTruth {
            service_id: "svc-fe".into(),
            service_name: "adsm-web".into(),
            role: Some("frontend".into()),
            configured_port: Some(5173),
            actual_port: Some(5174),
            pid: Some(12345),
            port_pid_verified: Some(true),
            base_path: Some("/adsm_asp/".into()),
            entry_url: Some("http://127.0.0.1:5174/adsm_asp/".into()),
            startup_key_lines: vec!["- Local: http://localhost:5174/adsm_asp/".into()],
        }];
        let bundle = build_cross_end_diagnosis_bundle(
            anomalies,
            Some(digest),
            truth,
            vec!["Uncaught: SyntaxError: Unexpected token '<'".into()],
            Vec::new(),
        );
        let root = synthesize_root_cause_from_bundle("页面白屏", Some(&bundle));
        assert!(root.contains("/adsm_asp/"));
        assert!(root.contains("publicPath"));
    }
}
