use crate::frontend_analyzer::{build_entry_url, normalize_base_path};
use regex::Regex;
use std::sync::OnceLock;
use std::time::Duration;

pub fn default_ready_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"(?i)Started .* in .* seconds|Tomcat started on port|ready in \d+|listening on|started on https?://|running (?:on|at) https?://|SERVICE_READY|Local:\s*https?://",
        )
        .unwrap()
    })
}

pub fn uncompiled_html_template_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)(?:<%=|&lt;%=)\s*(?:BASE_URL|htmlWebpackPlugin|webpackConfig|VUE_APP_[A-Z0-9_]+)\b|%PUBLIC_URL%")
            .unwrap()
    })
}

pub fn detect_log_level(plain: &str, stream: &str) -> &'static str {
    if stream == "system" {
        return "SYSTEM";
    }
    let trimmed = plain.trim();
    if trimmed.is_empty() {
        return "PLAIN";
    }

    static HARDSOURCE_RE: OnceLock<Regex> = OnceLock::new();
    static HS_ERR_RE: OnceLock<Regex> = OnceLock::new();
    static HS_WARN_RE: OnceLock<Regex> = OnceLock::new();
    static BENIGN_INFO_RE: OnceLock<Regex> = OnceLock::new();
    static DOWNLOAD_RE: OnceLock<Regex> = OnceLock::new();
    static BENIGN_WARN_RE: OnceLock<Regex> = OnceLock::new();
    static WARNING_COLON_RE: OnceLock<Regex> = OnceLock::new();
    static ERR_UPPER_RE: OnceLock<Regex> = OnceLock::new();
    static ERR_PREFIX_RE: OnceLock<Regex> = OnceLock::new();
    static EXC_COLON_RE: OnceLock<Regex> = OnceLock::new();
    static STACK_RE: OnceLock<Regex> = OnceLock::new();
    static CLI_ERR_RE: OnceLock<Regex> = OnceLock::new();
    static BUILD_FAIL_RE: OnceLock<Regex> = OnceLock::new();
    static WARN_TAG_RE: OnceLock<Regex> = OnceLock::new();
    static DEBUG_TAG_RE: OnceLock<Regex> = OnceLock::new();
    static INFO_TAG_RE: OnceLock<Regex> = OnceLock::new();

    let hardsource_re = HARDSOURCE_RE.get_or_init(|| Regex::new(r"(?i)\[hardsource:[^\]]*\]").unwrap());
    let hs_err_re = HS_ERR_RE.get_or_init(|| Regex::new(r"(?i)\b(?:error|failed|corrupt|exception)\b").unwrap());
    let hs_warn_re = HS_WARN_RE.get_or_init(|| Regex::new(r"(?i)\b(?:could not|unable to|warn|warning)\b").unwrap());

    if hardsource_re.is_match(trimmed) {
        if hs_err_re.is_match(trimmed) {
            return "ERROR";
        }
        if hs_warn_re.is_match(trimmed) {
            return "WARN";
        }
        return "INFO";
    }

    let benign_info_re = BENIGN_INFO_RE.get_or_init(|| {
        Regex::new(
            r"(?i)webpack\.Progress|^\s*<s>\s*\[webpack\.Progress\]|^\s*\d{1,3}%\s+(?:building|sealing|optimizing|emitting|compile|compiling|modules|after|asset|chunk|entries|finish|setup|run)\b|\bDebugger (?:listening on|attached)\b|For help, see:\s+https?://nodejs\.org/en/docs/inspector|\bWaiting for the debugger to disconnect\b",
        )
        .unwrap()
    });
    if benign_info_re.is_match(trimmed) {
        return "INFO";
    }

    let download_re = DOWNLOAD_RE
        .get_or_init(|| Regex::new(r"(?i)\b(?:Downloading|Downloaded|Extracting|Unpacking)\b").unwrap());
    if download_re.is_match(trimmed) && !hs_err_re.is_match(trimmed) {
        return "INFO";
    }

    let benign_warn_re = BENIGN_WARN_RE.get_or_init(|| {
        Regex::new(
            r"(?i)\bBrowserslist:\s|\bcaniuse-lite is (?:outdated|\d+)|\bnpx update-browserslist-db\b|\b(?:DeprecationWarning|ExperimentalWarning|SecurityWarning|MaxListenersExceededWarning)\b|\bDEPRECATION WARNING\b|\[Vue warn\]|\[vue-router\]|^\s*(?:npm|pnpm|yarn)\s+warn\b|\bCompiled with \d+ warnings?\b|^\s*WARNING\s+in\s+",
        )
        .unwrap()
    });
    if benign_warn_re.is_match(trimmed) {
        return "WARN";
    }

    let warning_colon_re =
        WARNING_COLON_RE.get_or_init(|| Regex::new(r"(?i)\b[A-Za-z0-9_.$]*Warning:").unwrap());
    let err_upper_re = ERR_UPPER_RE.get_or_init(|| Regex::new(r"\b(ERROR|FATAL|SEVERE|CRITICAL)\b").unwrap());
    let err_prefix_re = ERR_PREFIX_RE
        .get_or_init(|| Regex::new(r"(?i)^\s*(?:\[error\]|error:|✖\s|×\s|error\s+in\s+)").unwrap());
    let exc_colon_re = EXC_COLON_RE.get_or_init(|| {
        Regex::new(r"(?:[A-Za-z0-9_.$]*(?:Exception|Error)|^Exception|^Error|\sException|\sError):").unwrap()
    });
    let stack_re = STACK_RE.get_or_init(|| {
        Regex::new(
            r"\bCaused by:|^\s+at\s+(?:[A-Za-z0-9_.$<>\[\]]+\s*\(|https?://|file://|[A-Za-z]:\\|/)|^Traceback \(most recent call last\):|^panic:",
        )
        .unwrap()
    });
    let cli_err_re = CLI_ERR_RE.get_or_init(|| {
        Regex::new(
            r"\b(?:npm|pnpm|yarn)\s+ERR!(?:\s|$)|\bERR_[A-Z0-9_]+\b|\b(?:EADDRINUSE|EACCES|EPERM|ENOENT|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|ELIFECYCLE)\b",
        )
        .unwrap()
    });
    let build_fail_re = BUILD_FAIL_RE.get_or_init(|| {
        Regex::new(
            r"(?i)\b(?:Module not found:|Missing script:)|\b(?:Failed to compile|Compilation failed|Module build failed|Cannot find module|Cannot find package|APPLICATION FAILED TO START|BUILD FAILURE|BUILD FAILED|Web server failed to start|Port \d+ was already in use|Command failed with exit code [1-9]|is not recognized as an internal or external command|command not found|No such file or directory|Permission denied|Address already in use)\b|不是内部或外部命令|系统找不到指定的路径|拒绝访问",
        )
        .unwrap()
    });

    if err_upper_re.is_match(trimmed)
        || err_prefix_re.is_match(trimmed)
        || (!warning_colon_re.is_match(trimmed) && exc_colon_re.is_match(trimmed))
        || stack_re.is_match(plain)
        || cli_err_re.is_match(trimmed)
        || build_fail_re.is_match(trimmed)
    {
        return "ERROR";
    }

    let warn_tag = WARN_TAG_RE.get_or_init(|| Regex::new(r"(?i)\b(WARN|WARNING)\b").unwrap());
    let debug_tag = DEBUG_TAG_RE.get_or_init(|| Regex::new(r"(?i)\b(DEBUG|TRACE)\b").unwrap());
    let info_tag = INFO_TAG_RE.get_or_init(|| Regex::new(r"(?i)\bINFO\b").unwrap());

    if warn_tag.is_match(trimmed) {
        return "WARN";
    }
    if debug_tag.is_match(trimmed) {
        return "DEBUG";
    }
    if info_tag.is_match(trimmed) {
        return "INFO";
    }

    if stream == "stderr" {
        "INFO"
    } else {
        "PLAIN"
    }
}

#[derive(Debug, Clone)]
pub struct StartupEndpointInfo {
    pub urls: Vec<String>,
    pub port: Option<u16>,
    pub is_authoritative_port: bool,
    pub authoritative_url: Option<String>,
    pub base_path_hint: Option<String>,
    pub is_compile_ready_signal: bool,
    pub is_key_startup_line: bool,
}

pub fn extract_startup_endpoint_info(plain: &str) -> StartupEndpointInfo {
    static URL_RE: OnceLock<Regex> = OnceLock::new();
    static IGNORE_RE: OnceLock<Regex> = OnceLock::new();
    static AUTH_PATTERNS: OnceLock<Vec<Regex>> = OnceLock::new();
    static WP_OUT_RE: OnceLock<Regex> = OnceLock::new();
    static CTX_OUT_RE: OnceLock<Regex> = OnceLock::new();
    static PORT_PATTERNS: OnceLock<Vec<Regex>> = OnceLock::new();
    static LOOPBACK_PORT_RE: OnceLock<Regex> = OnceLock::new();
    static COMPILE_READY_RE: OnceLock<Regex> = OnceLock::new();
    static KEY_EXTRA_RE: OnceLock<Regex> = OnceLock::new();

    let url_re = URL_RE.get_or_init(|| {
        Regex::new(r#"(?i)https?://(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|[\w.-]+)(?::\d{2,5})[^\s"'<>)]*"#)
            .unwrap()
    });
    let urls: Vec<String> = url_re
        .find_iter(plain)
        .map(|m| m.as_str().trim_end_matches(['.', ',', ';']).to_string())
        .collect();

    let ignore_re = IGNORE_RE.get_or_init(|| {
        Regex::new(
            r"(?i)(?:ECONNREFUSED|ECONNRESET|connect\s+to|upstream|proxy|_URL=|target=|\b(?:metrics|debugger|inspector|redis|mysql|postgres|postgresql|mongodb|mongo|kafka|rabbitmq|amqp|nacos|consul|zookeeper|elasticsearch)\b)",
        )
        .unwrap()
    });
    if ignore_re.is_match(plain) {
        return StartupEndpointInfo {
            urls,
            port: None,
            is_authoritative_port: false,
            authoritative_url: None,
            base_path_hint: None,
            is_compile_ready_signal: false,
            is_key_startup_line: false,
        };
    }

    let auth_res = AUTH_PATTERNS.get_or_init(|| {
        vec![
            Regex::new(r#"(?i)(?:^|\s|-|➜|ℹ|\[webpack-dev-server\])\s*(?:Local|Loopback):\s*(https?://(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d{2,5})[^\s"'<>)]*)"#).unwrap(),
            Regex::new(r#"(?i)Project is running at:?\s*(https?://(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d{2,5})[^\s"'<>)]*)"#).unwrap(),
        ]
    });
    let mut authoritative_url: Option<String> = None;
    for re in auth_res {
        if let Some(caps) = re.captures(plain) {
            if let Some(m) = caps.get(1) {
                authoritative_url = Some(m.as_str().trim_end_matches(['.', ',', ';']).to_string());
                break;
            }
        }
    }

    let mut base_path_hint: Option<String> = None;
    if let Some(ref au) = authoritative_url {
        if let Ok(parsed) = reqwest::Url::parse(au) {
            let p = parsed.path();
            if !p.is_empty() && p != "/" {
                base_path_hint = normalize_base_path(Some(p));
            }
        }
    }
    if base_path_hint.is_none() {
        let wp_re = WP_OUT_RE
            .get_or_init(|| Regex::new(r#"(?i)webpack output is served from\s+([^\s"'<>)]+)"#).unwrap());
        if let Some(caps) = wp_re.captures(plain) {
            let raw = &caps[1];
            if raw.starts_with('/') || raw.to_ascii_lowercase().starts_with("http") {
                base_path_hint = normalize_base_path(Some(raw));
            }
        }
    }
    if base_path_hint.is_none() {
        let ctx_re = CTX_OUT_RE.get_or_init(|| Regex::new(r"(?i)with context path\s+'([^']+)'").unwrap());
        if let Some(caps) = ctx_re.captures(plain) {
            base_path_hint = normalize_base_path(Some(&caps[1]));
        }
    }

    let mut port: Option<u16> = None;
    let mut is_authoritative_port = false;
    if let Some(ref au) = authoritative_url {
        if let Ok(parsed) = reqwest::Url::parse(au) {
            if let Some(p) = parsed.port().filter(|p| *p > 0) {
                port = Some(p);
                is_authoritative_port = true;
            }
        }
    }
    if port.is_none() {
        let port_res = PORT_PATTERNS.get_or_init(|| {
            vec![
                Regex::new(r"(?i)Tomcat started on port\(s\):\s*(\d{2,5})").unwrap(),
                Regex::new(r"(?i)Netty started on port\s*(\d{2,5})").unwrap(),
                Regex::new(r"(?i)Undertow started on port\(s\)\s*(\d{2,5})").unwrap(),
                Regex::new(r"(?i)(?:Local|Loopback):\s*https?://[^:\s]+:(\d{2,5})").unwrap(),
                Regex::new(
                    r"(?i)(?:listening|started|running|serving|ready)\s+(?:on|at)\s+(?:port\s*|https?://[^:\s]+:|.*:)(\d{2,5})",
                )
                .unwrap(),
            ]
        });
        for (idx, re) in port_res.iter().enumerate() {
            if let Some(caps) = re.captures(plain) {
                if let Ok(p) = caps[1].parse::<u16>() {
                    if p > 0 {
                        port = Some(p);
                        is_authoritative_port = idx < 4;
                        break;
                    }
                }
            }
        }
    }
    if port.is_none()
        && !urls.is_empty()
        && (default_ready_re().is_match(plain) || plain.trim() == urls[0].as_str())
    {
        let lb_re = LOOPBACK_PORT_RE.get_or_init(|| {
            Regex::new(r"(?i)^https?://(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\]):(\d{2,5})").unwrap()
        });
        for u in &urls {
            if let Some(caps) = lb_re.captures(u) {
                if let Ok(p) = caps[1].parse::<u16>() {
                    if p > 0 {
                        port = Some(p);
                        break;
                    }
                }
            }
        }
    }

    let compile_re = COMPILE_READY_RE.get_or_init(|| {
        Regex::new(
            r"(?i)\bCompiled successfully\b|\bCompiled with \d+ warnings?\b|\bwebpack\b[^\r\n]*?\bcompiled\s+(?:successfully|with\s+\d+\s+warnings?)\b|\bApp running at:?|(?:^|\s|-|➜)\s*Local:\s*https?://|\b(?:ready|built) in \d+(?:\.\d+)?\s*(?:ms|s)\b",
        )
        .unwrap()
    });
    let key_extra_re = KEY_EXTRA_RE.get_or_init(|| {
        Regex::new(r"(?i)Project is running at|webpack output is served from|Tomcat started on port|Started .+ in [\d.]+ seconds").unwrap()
    });

    let is_compile_ready_signal = compile_re.is_match(plain);
    let is_key_startup_line = is_compile_ready_signal
        || authoritative_url.is_some()
        || base_path_hint.is_some()
        || port.is_some()
        || key_extra_re.is_match(plain);

    StartupEndpointInfo {
        urls,
        port,
        is_authoritative_port,
        authoritative_url,
        base_path_hint,
        is_compile_ready_signal,
        is_key_startup_line,
    }
}

pub fn normalize_loopback_entry_url(
    port: u16,
    base_path: Option<&str>,
    raw_url: Option<&str>,
) -> String {
    if let Some(ru) = raw_url.map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(parsed) = reqwest::Url::parse(ru) {
            let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
            if matches!(host.as_str(), "localhost" | "127.0.0.1" | "0.0.0.0" | "::1" | "[::1]") {
                let p = parsed.port().unwrap_or(port);
                let path_norm = if !parsed.path().is_empty() && parsed.path() != "/" {
                    normalize_base_path(Some(parsed.path()))
                } else {
                    normalize_base_path(base_path)
                };
                return build_entry_url(p, path_norm.as_deref(), "127.0.0.1");
            }
        }
    }
    build_entry_url(port, base_path, "127.0.0.1")
}

pub struct FrontendHttpReadyResult {
    pub ready: bool,
    pub status: Option<u16>,
    pub reason: Option<String>,
}

pub async fn probe_frontend_dev_server_http_ready(
    entry_url: &str,
    timeout_ms: u64,
) -> FrontendHttpReadyResult {
    let Ok(parsed) = reqwest::Url::parse(entry_url) else {
        return FrontendHttpReadyResult {
            ready: false,
            status: None,
            reason: Some(format!("无效的探活 URL: {}", entry_url)),
        };
    };
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return FrontendHttpReadyResult {
            ready: false,
            status: None,
            reason: Some("仅支持 http/https 回环探活".into()),
        };
    }
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    if !matches!(host.as_str(), "127.0.0.1" | "localhost" | "::1" | "[::1]") {
        return FrontendHttpReadyResult {
            ready: false,
            status: None,
            reason: Some("仅允许本机回环地址探活".into()),
        };
    }

    let Ok(client) = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_millis(timeout_ms.clamp(500, 10_000)))
        .build()
    else {
        return FrontendHttpReadyResult {
            ready: false,
            status: None,
            reason: Some("HTTP 客户端初始化失败".into()),
        };
    };

    match client
        .get(parsed)
        .header("Accept", "text/html,application/xhtml+xml,*/*")
        .send()
        .await
    {
        Ok(resp) => {
            let status = resp.status().as_u16();
            if !(200..400).contains(&status) {
                return FrontendHttpReadyResult {
                    ready: false,
                    status: Some(status),
                    reason: Some(format!("入口 HTTP 状态码为 {}（期望 2xx/3xx）", status)),
                };
            }
            if (300..400).contains(&status) {
                return FrontendHttpReadyResult {
                    ready: true,
                    status: Some(status),
                    reason: None,
                };
            }
            let ct = resp
                .headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_ascii_lowercase();
            let body = resp.text().await.unwrap_or_default();
            let sample: String = body.chars().take(32768).collect();
            if (ct.contains("text/html") || sample.contains("<html") || sample.contains("<!DOCTYPE"))
                && uncompiled_html_template_re().is_match(&sample)
            {
                return FrontendHttpReadyResult {
                    ready: false,
                    status: Some(status),
                    reason: Some(
                        "返回了未编译的原始 HTML 模板（包含 <%= BASE_URL %> 等未替换占位符）".into(),
                    ),
                };
            }
            FrontendHttpReadyResult {
                ready: true,
                status: Some(status),
                reason: None,
            }
        }
        Err(err) => FrontendHttpReadyResult {
            ready: false,
            status: None,
            reason: Some(format!("入口 HTTP 请求未就绪或挂起超时: {}", err)),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn benign_stderr_messages_are_not_classified_as_error() {
        assert_eq!(
            detect_log_level(
                "Browserslist: browsers data (caniuse-lite) is 10 months old. Please run:",
                "stderr"
            ),
            "WARN"
        );
        assert_eq!(
            detect_log_level(
                "[hardsource:1a2b3c4d] Using 124 MB of disk space.",
                "stderr"
            ),
            "INFO"
        );
        assert_eq!(
            detect_log_level("[hardsource:1a2b3c4d] Reading from cache 1a2b3c4d...", "stderr"),
            "INFO"
        );
        assert_eq!(
            detect_log_level("10% building 2/5 modules 3 active", "stderr"),
            "INFO"
        );
        assert_eq!(
            detect_log_level("npm ERR! Missing script: \"dev\"", "stderr"),
            "ERROR"
        );
    }

    #[test]
    fn extracts_shifted_port_and_public_path_from_vue_cli_logs() {
        let pre = extract_startup_endpoint_info("Project is running at http://localhost:5174/");
        assert_eq!(pre.port, Some(5174));
        assert!(!pre.is_compile_ready_signal);

        let local = extract_startup_endpoint_info("  - Local:   http://localhost:5174/adsm_asp/");
        assert_eq!(local.port, Some(5174));
        assert_eq!(local.base_path_hint.as_deref(), Some("/adsm_asp/"));
        assert!(local.is_compile_ready_signal);
        assert_eq!(
            normalize_loopback_entry_url(
                5174,
                local.base_path_hint.as_deref(),
                local.authoritative_url.as_deref()
            ),
            "http://127.0.0.1:5174/adsm_asp/"
        );
    }
}
