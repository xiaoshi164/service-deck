use crate::models::{LogEntry, ServiceConfig, ServiceRuntime, ServiceRuntimeStatus};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ErrorDiagnosis {
    pub category: String,
    pub badge: String,
    pub headline: String,
    pub detail: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub suggestion: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stack_frame: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conflict_port: Option<u16>,
    pub entry_id: u64,
    pub copy_text: String,
}

fn truncate_chars(input: &str, max_chars: usize) -> String {
    if input.chars().count() <= max_chars {
        input.to_string()
    } else {
        let prefix: String = input.chars().take(max_chars).collect();
        format!("{}…", prefix)
    }
}

fn is_boilerplate_line(text: &str) -> bool {
    let t = text.trim();
    if t.is_empty() {
        return true;
    }
    static NOISE_RE: OnceLock<Vec<Regex>> = OnceLock::new();
    let patterns = NOISE_RE.get_or_init(|| {
        [
            r"(?i)^> Task :",
            r"(?i)^FAILURE:\s*Build failed",
            r"(?i)^\* What went wrong:",
            r"(?i)^\* Try:",
            r"(?i)^> Run with --stacktrace",
            r"(?i)^> Run with --info",
            r"(?i)^> Get more help at",
            r"(?i)^BUILD FAILED in ",
            r"(?i)^Execution failed for task ",
            r"(?i)^Process 'command .*' finished with non-zero exit value",
            r"(?i)^npm ERR!\s*(A complete log|code |errno |syscall )",
            r"(?i)^Command failed with exit code",
        ]
        .iter()
        .map(|p| Regex::new(p).unwrap())
        .collect()
    });
    patterns.iter().any(|re| re.is_match(t))
}

fn is_outer_wrapper_exception(text: &str) -> bool {
    static WRAPPER_RE: OnceLock<Regex> = OnceLock::new();
    let re = WRAPPER_RE.get_or_init(|| {
        Regex::new(
            r"(?i)org\.gradle\.(api\.tasks\.TaskExecutionException|process\.internal\.ExecException|internal\.exceptions)|org\.springframework\.beans\.factory\.BeanCreationException:|org\.springframework\.context\.ApplicationContextException:",
        )
        .unwrap()
    });
    re.is_match(text)
}

fn find_first_useful_stack_frame(slice: &[LogEntry], start_idx: usize) -> Option<String> {
    static FRAMEWORK_RE: OnceLock<Regex> = OnceLock::new();
    let framework_re = FRAMEWORK_RE.get_or_init(|| {
        Regex::new(
            r"^at (java\.|javax\.|jakarta\.|sun\.|jdk\.|org\.springframework\.|org\.apache\.catalina|org\.gradle\.|io\.netty\.|reactor\.)",
        )
        .unwrap()
    });

    let mut fallback: Option<String> = None;
    let end = (start_idx + 28).min(slice.len());
    for entry in &slice[(start_idx + 1)..end] {
        let line = entry.plain.trim();
        if !line.starts_with("at ") {
            if line.starts_with("Caused by:") {
                break;
            }
            continue;
        }
        if fallback.is_none() {
            fallback = Some(line.to_string());
        }
        if !framework_re.is_match(line) {
            return Some(line.to_string());
        }
    }
    fallback
}

fn build_copy_text(
    service: Option<&ServiceConfig>,
    runtime: Option<&ServiceRuntime>,
    headline: &str,
    detail: &str,
    slice: &[LogEntry],
    anchor_idx: usize,
) -> String {
    let from = anchor_idx.saturating_sub(4);
    let to = (anchor_idx + 12).min(slice.len());
    let excerpt = slice[from..to]
        .iter()
        .map(|e| e.plain.as_str())
        .collect::<Vec<_>>()
        .join("\n");

    let svc_label = service
        .map(|s| s.name.as_str())
        .or_else(|| runtime.map(|r| r.service_id.as_str()))
        .unwrap_or("unknown");

    let mut lines = vec![
        "### ServiceDeck 启动报错诊断".to_string(),
        format!("- 服务: {}", svc_label),
    ];
    if let Some(cmd) = runtime.and_then(|r| r.resolved_command.as_deref()) {
        if !cmd.is_empty() {
            lines.push(format!("- 命令: `{}`", cmd));
        }
    }
    if let Some(code) = runtime.and_then(|r| r.exit_code) {
        lines.push(format!("- 退出码: {}", code));
    }
    lines.push(format!("- 根因摘要: {}", headline));
    if !detail.is_empty() && detail != headline {
        lines.push(format!("- 详细信息: {}", detail));
    }
    lines.push(String::new());
    lines.push("```text".to_string());
    lines.push(excerpt);
    lines.push("```".to_string());
    lines.join("\n")
}

/// Analyze logs of the most recent launch to extract the highest-signal root cause.
/// Mirrors `shared/errorDiagnosis.ts` so Node and Rust MCP backends emit identical diagnostics.
pub fn diagnose_latest_failure(
    entries: &[LogEntry],
    service: Option<&ServiceConfig>,
    runtime: Option<&ServiceRuntime>,
    allow_non_error_status: bool,
) -> Option<ErrorDiagnosis> {
    if !allow_non_error_status {
        let rt = runtime?;
        if rt.status != ServiceRuntimeStatus::Error {
            return None;
        }
    }

    if entries.is_empty() {
        let rt = runtime?;
        let err = rt.last_error.as_deref()?;
        if err.is_empty() {
            return None;
        }
        let svc_label = service
            .map(|s| s.name.as_str())
            .unwrap_or(rt.service_id.as_str());
        return Some(ErrorDiagnosis {
            category: "generic_error".into(),
            badge: "启动失败".into(),
            headline: err.to_string(),
            detail: err.to_string(),
            suggestion: None,
            stack_frame: None,
            conflict_port: None,
            entry_id: 0,
            copy_text: format!("服务 {} 启动失败: {}", svc_label, err),
        });
    }

    // Isolate ONLY the latest launch run (from the last "▶ 启动服务" system marker)
    let mut run_start = 0usize;
    for i in (0..entries.len()).rev() {
        if entries[i].stream == "system" && entries[i].plain.contains("▶ 启动服务") {
            run_start = i;
            break;
        }
    }
    let slice_start = run_start.max(entries.len().saturating_sub(600));
    let slice = &entries[slice_start..];

    // 1. Port Conflict
    static SPRING_PORT_RE: OnceLock<Regex> = OnceLock::new();
    static NODE_PORT_RE: OnceLock<Regex> = OnceLock::new();
    static BIND_PORT_RE: OnceLock<Regex> = OnceLock::new();
    let spring_port_re = SPRING_PORT_RE
        .get_or_init(|| Regex::new(r"(?i)Port\s+(\d{2,5})\s+(?:was\s+)?already\s+in\s+use").unwrap());
    let node_port_re = NODE_PORT_RE
        .get_or_init(|| Regex::new(r"(?i)EADDRINUSE[^0-9]*?(?::|port\s*)(\d{2,5})").unwrap());
    let bind_port_re = BIND_PORT_RE
        .get_or_init(|| Regex::new(r"(?i)Address already in use.*?(?::|port\s*)(\d{2,5})").unwrap());

    for i in (0..slice.len()).rev() {
        let p = &slice[i].plain;
        let cap = spring_port_re
            .captures(p)
            .or_else(|| node_port_re.captures(p))
            .or_else(|| bind_port_re.captures(p));
        if let Some(m) = cap {
            let port_opt = m.get(1).and_then(|g| g.as_str().parse::<u16>().ok());
            if let Some(port) = port_opt {
                let headline = format!("端口 :{} 已被其他进程占用", port);
                let detail = p.trim().to_string();
                let copy_text = build_copy_text(service, runtime, &headline, &detail, slice, i);
                return Some(ErrorDiagnosis {
                    category: "port_conflict".into(),
                    badge: "端口冲突".into(),
                    headline,
                    detail,
                    suggestion: Some(format!(
                        "可调用 `kill_port(port={})` 释放端口，或在服务设置中修改默认端口。",
                        port
                    )),
                    stack_frame: None,
                    conflict_port: Some(port),
                    entry_id: slice[i].id,
                    copy_text,
                });
            }
        }
    }

    // 2. JDK / Bytecode Version Mismatch
    static CLASS_VER_RE: OnceLock<Regex> = OnceLock::new();
    static UNSUPPORTED_VER_RE: OnceLock<Regex> = OnceLock::new();
    let class_ver_re = CLASS_VER_RE.get_or_init(|| {
        Regex::new(r"(?i)class file version\s+(\d+)\.\d+.*?(?:only recognizes|up to)\s+(\d+)\.\d+")
            .unwrap()
    });
    let unsupported_ver_re = UNSUPPORTED_VER_RE
        .get_or_init(|| Regex::new(r"(?i)UnsupportedClassVersionError").unwrap());

    for i in (0..slice.len()).rev() {
        let p = &slice[i].plain;
        let cv = class_ver_re.captures(p);
        if cv.is_some() || unsupported_ver_re.is_match(p) {
            let headline = if let Some(cap) = cv {
                let req = cap
                    .get(1)
                    .and_then(|g| g.as_str().parse::<i32>().ok())
                    .map(|v| (v - 44).max(8))
                    .unwrap_or(17);
                let cur = cap
                    .get(2)
                    .and_then(|g| g.as_str().parse::<i32>().ok())
                    .map(|v| (v - 44).max(8))
                    .unwrap_or(8);
                format!("需要 JDK {}+，当前运行环境仅支持到 JDK {}", req, cur)
            } else {
                "JDK 版本过低，与项目字节码不兼容".to_string()
            };
            let detail = p.trim().to_string();
            let copy_text = build_copy_text(service, runtime, &headline, &detail, slice, i);
            return Some(ErrorDiagnosis {
                category: "jdk_mismatch".into(),
                badge: "JDK 不兼容".into(),
                headline,
                detail,
                suggestion: Some("请在「环境与配置」或「编辑服务」中为该服务绑定更高版本的 JDK。".into()),
                stack_frame: None,
                conflict_port: None,
                entry_id: slice[i].id,
                copy_text,
            });
        }
    }

    // 3. Spring Boot "APPLICATION FAILED TO START"
    static SPRING_FAIL_RE: OnceLock<Regex> = OnceLock::new();
    static STARS_RE: OnceLock<Regex> = OnceLock::new();
    static GRADLE_END_RE: OnceLock<Regex> = OnceLock::new();
    let spring_fail_re =
        SPRING_FAIL_RE.get_or_init(|| Regex::new(r"(?i)APPLICATION FAILED TO START").unwrap());
    let stars_re = STARS_RE.get_or_init(|| Regex::new(r"^\*{5,}$").unwrap());
    let gradle_end_re =
        GRADLE_END_RE.get_or_init(|| Regex::new(r"(?i)^(> Task|FAILURE:|BUILD FAILED)").unwrap());

    for i in (0..slice.len()).rev() {
        if spring_fail_re.is_match(&slice[i].plain) {
            let mut desc = String::new();
            let mut action = String::new();
            let mut mode = 0u8; // 0 none, 1 desc, 2 action
            let end = (i + 35).min(slice.len());
            for entry in &slice[(i + 1)..end] {
                let line = entry.plain.trim();
                if line.is_empty() || stars_re.is_match(line) {
                    continue;
                }
                if line.eq_ignore_ascii_case("Description:") {
                    mode = 1;
                    continue;
                }
                if line.eq_ignore_ascii_case("Action:") {
                    mode = 2;
                    continue;
                }
                if gradle_end_re.is_match(line) {
                    break;
                }
                if mode == 1 {
                    if !desc.is_empty() {
                        desc.push(' ');
                    }
                    desc.push_str(line);
                } else if mode == 2 {
                    if !action.is_empty() {
                        action.push(' ');
                    }
                    action.push_str(line);
                }
            }
            if !desc.is_empty() {
                let headline = truncate_chars(&desc, 120);
                let combined_detail = if action.is_empty() {
                    desc.clone()
                } else {
                    format!("{}\n{}", desc, action)
                };
                let copy_text =
                    build_copy_text(service, runtime, &headline, &combined_detail, slice, i);
                return Some(ErrorDiagnosis {
                    category: "spring_failure".into(),
                    badge: "Spring 启动失败".into(),
                    headline,
                    detail: desc,
                    suggestion: if action.is_empty() {
                        None
                    } else {
                        Some(action)
                    },
                    stack_frame: None,
                    conflict_port: None,
                    entry_id: slice[i].id,
                    copy_text,
                });
            }
        }
    }

    // 4. Database / Redis / Middleware Connection Errors
    static DB_CONN_RE: OnceLock<Regex> = OnceLock::new();
    let db_conn_re = DB_CONN_RE.get_or_init(|| {
        Regex::new(
            r"(?i)Access denied for user|Communications link failure|Unknown database|CannotGetJdbcConnectionException|Unable to connect to Redis|ECONNREFUSED",
        )
        .unwrap()
    });
    for i in (0..slice.len()).rev() {
        let p = slice[i].plain.trim();
        if db_conn_re.is_match(p) {
            let lower = p.to_ascii_lowercase();
            let headline = if lower.contains("access denied for user") {
                "数据库账号或密码鉴权失败"
            } else if lower.contains("unknown database") {
                "目标数据库不存在"
            } else if lower.contains("redis") {
                "无法连接到 Redis 服务"
            } else {
                "数据库连接或网络服务拒绝连接"
            };
            let copy_text = build_copy_text(service, runtime, headline, p, slice, i);
            return Some(ErrorDiagnosis {
                category: "db_connection".into(),
                badge: "连接/鉴权失败".into(),
                headline: headline.into(),
                detail: p.to_string(),
                suggestion: Some(
                    "请确认对应中间件（MySQL / Redis / Nacos）已启动，并核对当前环境预设或分组变量中的连接信息。"
                        .into(),
                ),
                stack_frame: None,
                conflict_port: None,
                entry_id: slice[i].id,
                copy_text,
            });
        }
    }

    // 5. Missing Main Class / Gradle Task / Node Module
    static MAIN_CLS_RE: OnceLock<Regex> = OnceLock::new();
    static NODE_MOD_RE: OnceLock<Regex> = OnceLock::new();
    static GRADLE_TASK_RE: OnceLock<Regex> = OnceLock::new();
    let main_cls_re = MAIN_CLS_RE
        .get_or_init(|| Regex::new(r"(?i)Could not find or load main class\s+([^\s]+)").unwrap());
    let node_mod_re = NODE_MOD_RE
        .get_or_init(|| Regex::new(r#"(?i)Cannot find (?:module|package)\s+['"]([^'"]+)['"]"#).unwrap());
    let gradle_task_re =
        GRADLE_TASK_RE.get_or_init(|| Regex::new(r"(?i)Task\s+'([^']+)'\s+not found").unwrap());

    for i in (0..slice.len()).rev() {
        let p = slice[i].plain.trim();
        if let Some(cap) = main_cls_re.captures(p) {
            let cls = cap.get(1).map(|m| m.as_str()).unwrap_or("");
            let headline = format!("找不到启动主类：{}", cls);
            let copy_text = build_copy_text(service, runtime, &headline, p, slice, i);
            return Some(ErrorDiagnosis {
                category: "build_launch_error".into(),
                badge: "找不到主类".into(),
                headline,
                detail: p.to_string(),
                suggestion: Some(
                    "请检查项目是否已编译或子模块启动任务是否正确（可在「编辑服务」重新选择启动方式）。"
                        .into(),
                ),
                stack_frame: None,
                conflict_port: None,
                entry_id: slice[i].id,
                copy_text,
            });
        }
        if let Some(cap) = node_mod_re.captures(p) {
            let mod_name = cap.get(1).map(|m| m.as_str()).unwrap_or("");
            let headline = format!("缺少 Node 依赖模块：{}", mod_name);
            let copy_text = build_copy_text(service, runtime, &headline, p, slice, i);
            return Some(ErrorDiagnosis {
                category: "build_launch_error".into(),
                badge: "缺少依赖".into(),
                headline,
                detail: p.to_string(),
                suggestion: Some("请先在项目目录执行 npm install / pnpm install 安装依赖后再启动。".into()),
                stack_frame: None,
                conflict_port: None,
                entry_id: slice[i].id,
                copy_text,
            });
        }
        if let Some(cap) = gradle_task_re.captures(p) {
            let task = cap.get(1).map(|m| m.as_str()).unwrap_or("");
            let headline = format!("Gradle 任务不存在：{}", task);
            let copy_text = build_copy_text(service, runtime, &headline, p, slice, i);
            return Some(ErrorDiagnosis {
                category: "build_launch_error".into(),
                badge: "任务不存在".into(),
                headline,
                detail: p.to_string(),
                suggestion: Some("请在「编辑服务」中重新扫描并选择该项目实际存在的子模块启动任务。".into()),
                stack_frame: None,
                conflict_port: None,
                entry_id: slice[i].id,
                copy_text,
            });
        }
    }

    // 6. Deepest Java "Caused by:"
    static CAUSED_BY_RE: OnceLock<Regex> = OnceLock::new();
    let caused_by_re = CAUSED_BY_RE.get_or_init(|| Regex::new(r"(?i)^Caused by:\s*").unwrap());
    let mut best_caused_idx: Option<usize> = None;
    let mut fallback_caused_idx: Option<usize> = None;
    for i in (0..slice.len()).rev() {
        let p = slice[i].plain.trim();
        if caused_by_re.is_match(p) {
            if fallback_caused_idx.is_none() {
                fallback_caused_idx = Some(i);
            }
            if !is_outer_wrapper_exception(p) {
                best_caused_idx = Some(i);
                break;
            }
        }
    }
    if let Some(caused_idx) = best_caused_idx.or(fallback_caused_idx) {
        let raw_line = slice[caused_idx].plain.trim();
        let cleaned = caused_by_re.replace(raw_line, "").to_string();
        let stack_frame = find_first_useful_stack_frame(slice, caused_idx);
        let headline = truncate_chars(&cleaned, 130);
        let copy_text = build_copy_text(service, runtime, &headline, &cleaned, slice, caused_idx);
        return Some(ErrorDiagnosis {
            category: "java_caused_by".into(),
            badge: "根因 Caused by".into(),
            headline,
            detail: cleaned,
            suggestion: None,
            stack_frame,
            conflict_port: None,
            entry_id: slice[caused_idx].id,
            copy_text,
        });
    }

    // 7. Generic High-Signal ERROR / Exception / stderr Line
    static GENERIC_ERR_RE: OnceLock<Regex> = OnceLock::new();
    let generic_err_re = GENERIC_ERR_RE.get_or_init(|| {
        Regex::new(r"(?i)Exception:|Error:|SyntaxError:|TypeError:|ReferenceError:").unwrap()
    });
    for i in (0..slice.len()).rev() {
        let entry = &slice[i];
        if entry.stream == "system" {
            continue;
        }
        let p = entry.plain.trim();
        if is_boilerplate_line(p) {
            continue;
        }
        let is_unclassified_error_stderr = entry.stream == "stderr"
            && runtime.map_or(true, |r| r.status == ServiceRuntimeStatus::Error)
            && !matches!(entry.level.as_str(), "INFO" | "WARN" | "DEBUG");
        if entry.level == "ERROR" || is_unclassified_error_stderr || generic_err_re.is_match(p) {
            let headline = truncate_chars(p, 130);
            let copy_text = build_copy_text(service, runtime, &headline, p, slice, i);
            return Some(ErrorDiagnosis {
                category: "generic_error".into(),
                badge: "异常退出".into(),
                headline,
                detail: p.to_string(),
                suggestion: None,
                stack_frame: find_first_useful_stack_frame(slice, i),
                conflict_port: None,
                entry_id: entry.id,
                copy_text,
            });
        }
    }

    if let Some(err) = runtime.and_then(|r| r.last_error.as_deref()) {
        if !err.is_empty() {
            let svc_label = service
                .map(|s| s.name.as_str())
                .or_else(|| runtime.map(|r| r.service_id.as_str()))
                .unwrap_or("unknown");
            return Some(ErrorDiagnosis {
                category: "generic_error".into(),
                badge: "启动失败".into(),
                headline: err.to_string(),
                detail: err.to_string(),
                suggestion: None,
                stack_frame: None,
                conflict_port: None,
                entry_id: 0,
                copy_text: format!("服务 {} 启动失败: {}", svc_label, err),
            });
        }
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_entry(id: u64, stream: &str, level: &str, plain: &str) -> LogEntry {
        LogEntry {
            id,
            service_id: "svc-1".into(),
            ts: 1_700_000_000_000 + id,
            stream: stream.into(),
            level: level.into(),
            raw: plain.into(),
            plain: plain.into(),
        }
    }

    fn err_runtime() -> ServiceRuntime {
        let mut rt = ServiceRuntime::stopped("svc-1".into());
        rt.status = ServiceRuntimeStatus::Error;
        rt.exit_code = Some(1);
        rt
    }

    #[test]
    fn detects_port_conflict() {
        let logs = vec![
            mk_entry(1, "system", "INFO", "▶ 启动服务 demo"),
            mk_entry(
                2,
                "stderr",
                "ERROR",
                "Error: listen EADDRINUSE: address already in use :::18080",
            ),
        ];
        let diag = diagnose_latest_failure(&logs, None, Some(&err_runtime()), false).unwrap();
        assert_eq!(diag.category, "port_conflict");
        assert_eq!(diag.conflict_port, Some(18080));
    }

    #[test]
    fn detects_jdk_mismatch() {
        let logs = vec![mk_entry(
            1,
            "stderr",
            "ERROR",
            "java.lang.UnsupportedClassVersionError: App has been compiled by a more recent version of the Java Runtime (class file version 65.0), this version of the Java Runtime only recognizes class file versions up to 61.0",
        )];
        let diag = diagnose_latest_failure(&logs, None, Some(&err_runtime()), false).unwrap();
        assert_eq!(diag.category, "jdk_mismatch");
        assert!(diag.headline.contains("JDK 21+"));
        assert!(diag.headline.contains("JDK 17"));
    }

    #[test]
    fn detects_spring_application_failed_to_start() {
        let logs = vec![
            mk_entry(1, "stdout", "ERROR", "APPLICATION FAILED TO START"),
            mk_entry(2, "stdout", "ERROR", "***************************"),
            mk_entry(3, "stdout", "ERROR", "Description:"),
            mk_entry(4, "stdout", "ERROR", "Web server failed to start. Missing required bean."),
            mk_entry(5, "stdout", "ERROR", "Action:"),
            mk_entry(6, "stdout", "ERROR", "Define a bean of type UserRepo."),
        ];
        let diag = diagnose_latest_failure(&logs, None, Some(&err_runtime()), false).unwrap();
        assert_eq!(diag.category, "spring_failure");
        assert!(diag.detail.contains("Missing required bean"));
        assert_eq!(
            diag.suggestion.as_deref(),
            Some("Define a bean of type UserRepo.")
        );
    }

    #[test]
    fn detects_db_connection_error() {
        let logs = vec![mk_entry(
            1,
            "stderr",
            "ERROR",
            "java.sql.SQLException: Access denied for user 'root'@'localhost'",
        )];
        let diag = diagnose_latest_failure(&logs, None, Some(&err_runtime()), false).unwrap();
        assert_eq!(diag.category, "db_connection");
    }

    #[test]
    fn detects_missing_node_module() {
        let logs = vec![mk_entry(
            1,
            "stderr",
            "ERROR",
            "Error: Cannot find module 'express'",
        )];
        let diag = diagnose_latest_failure(&logs, None, Some(&err_runtime()), false).unwrap();
        assert_eq!(diag.category, "build_launch_error");
        assert!(diag.headline.contains("express"));
    }

    #[test]
    fn detects_deepest_java_caused_by_and_business_frame() {
        let logs = vec![
            mk_entry(
                1,
                "stderr",
                "ERROR",
                "Caused by: java.lang.IllegalStateException: Invalid tenant id",
            ),
            mk_entry(
                2,
                "stderr",
                "ERROR",
                "    at org.springframework.beans.Factory.getBean(Factory.java:10)",
            ),
            mk_entry(
                3,
                "stderr",
                "ERROR",
                "    at com.acme.order.OrderService.init(OrderService.java:42)",
            ),
            mk_entry(
                4,
                "stderr",
                "ERROR",
                "Caused by: org.springframework.beans.factory.BeanCreationException: wrapper",
            ),
        ];
        let diag = diagnose_latest_failure(&logs, None, Some(&err_runtime()), false).unwrap();
        assert_eq!(diag.category, "java_caused_by");
        assert!(diag.detail.contains("Invalid tenant id"));
        assert_eq!(
            diag.stack_frame.as_deref(),
            Some("at com.acme.order.OrderService.init(OrderService.java:42)")
        );
    }

    #[test]
    fn returns_none_for_healthy_running_service_when_strict() {
        let mut rt = ServiceRuntime::stopped("svc-1".into());
        rt.status = ServiceRuntimeStatus::Running;
        let logs = vec![mk_entry(1, "stdout", "INFO", "Started DemoApplication in 1.2s")];
        assert!(diagnose_latest_failure(&logs, None, Some(&rt), false).is_none());
        assert!(diagnose_latest_failure(&logs, None, Some(&rt), true).is_none());
    }
}
