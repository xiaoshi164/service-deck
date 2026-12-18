use crate::env_resolver::resolve_service_execution;
use crate::models::{
    now_ms, AiCliConfig, AiCliProviderId, AppConfig, BrowserAction, BrowserActionKind,
    DetectedAiCli, LogEntry, RuntimeKind, ScenarioCommandSuggestion, ScenarioStep,
    ScenarioStepKind, ServiceConfig, ServiceScenario,
};
use crate::port_manager::{hide_window, terminate_process_tree_verified};
use crate::process_manager::strip_ansi;
use crate::runtime_manager::discover_all_runtimes;
use crate::scenario_runner::suggest_scenario_commands;
use crate::server::AppState;
use axum::extract::{Path as AxumPath, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use regex::Regex;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::Mutex;

const MAX_OUTPUT_BYTES: usize = 64_000;
static TMP_SEQ: AtomicU64 = AtomicU64::new(1);

fn is_utf8_cjk_char(c: char) -> bool {
    matches!(
        c as u32,
        0x3000..=0x303F | 0x4E00..=0x9FFF | 0xFF00..=0xFFEF
    )
}

pub(crate) fn decode_bytes(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return String::new();
    }
    if let Ok(s) = std::str::from_utf8(bytes) {
        return s.to_string();
    }
    let lossy = String::from_utf8_lossy(bytes);
    let mut cjk_count = 0usize;
    let mut replacement_count = 0usize;
    for c in lossy.chars() {
        if c == '\u{FFFD}' {
            replacement_count += 1;
        } else if is_utf8_cjk_char(c) {
            cjk_count += 1;
        }
    }
    if cjk_count >= 2 && cjk_count > replacement_count.saturating_mul(2) {
        return lossy.into_owned();
    }
    let (cow, _, _) = encoding_rs::GB18030.decode(bytes);
    cow.into_owned()
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum LineEncodingMode {
    Undecided,
    Utf8,
    Gb18030,
}

fn decode_bytes_with_mode(bytes: &[u8], mode: LineEncodingMode) -> String {
    if bytes.is_empty() {
        return String::new();
    }
    match mode {
        LineEncodingMode::Gb18030 => {
            let (cow, _, _) = encoding_rs::GB18030.decode(bytes);
            cow.into_owned()
        }
        LineEncodingMode::Utf8 => match std::str::from_utf8(bytes) {
            Ok(s) => s.to_string(),
            Err(_) => String::from_utf8_lossy(bytes).into_owned(),
        },
        LineEncodingMode::Undecided => decode_bytes(bytes),
    }
}

fn trailing_incomplete_utf8_len(bytes: &[u8]) -> usize {
    let check_start = bytes.len().saturating_sub(4);
    let tail = &bytes[check_start..];
    for start in 0..tail.len() {
        match std::str::from_utf8(&tail[start..]) {
            Ok(_) => return 0,
            Err(err) if err.error_len().is_none() => {
                return tail.len() - (start + err.valid_up_to());
            }
            Err(_) => continue,
        }
    }
    0
}

fn trailing_incomplete_gb18030_len(bytes: &[u8]) -> usize {
    let mut i = 0usize;
    let len = bytes.len();
    while i < len {
        let b1 = bytes[i];
        if b1 <= 0x7F || b1 == 0x80 || b1 == 0xFF {
            i += 1;
            continue;
        }
        if i + 1 >= len {
            return 1;
        }
        let b2 = bytes[i + 1];
        if (0x30..=0x39).contains(&b2) {
            if i + 2 >= len {
                return 2;
            }
            let b3 = bytes[i + 2];
            if (0x81..=0xFE).contains(&b3) {
                if i + 3 >= len {
                    return 3;
                }
                let b4 = bytes[i + 3];
                if (0x30..=0x39).contains(&b4) {
                    i += 4;
                    continue;
                }
            }
            i += 1;
            continue;
        }
        if (0x40..=0x7E).contains(&b2) || (0x80..=0xFE).contains(&b2) {
            i += 2;
            continue;
        }
        i += 1;
    }
    0
}

fn decide_mid_line_flush(bytes: &[u8]) -> (LineEncodingMode, usize) {
    let utf8_keep = trailing_incomplete_utf8_len(bytes);
    let utf8_flush_len = bytes.len().saturating_sub(utf8_keep);
    let prefix = &bytes[..utf8_flush_len];

    if prefix.is_ascii() {
        return (LineEncodingMode::Undecided, utf8_flush_len);
    }

    if std::str::from_utf8(prefix).is_ok() {
        return (LineEncodingMode::Utf8, utf8_flush_len);
    }

    let lossy = String::from_utf8_lossy(prefix);
    let mut cjk_count = 0usize;
    let mut replacement_count = 0usize;
    for c in lossy.chars() {
        if c == '\u{FFFD}' {
            replacement_count += 1;
        } else if is_utf8_cjk_char(c) {
            cjk_count += 1;
        }
    }
    if cjk_count >= 2 && cjk_count > replacement_count.saturating_mul(2) {
        return (LineEncodingMode::Utf8, utf8_flush_len);
    }

    let gb_keep = trailing_incomplete_gb18030_len(bytes);
    (LineEncodingMode::Gb18030, bytes.len().saturating_sub(gb_keep))
}

pub(crate) struct StreamTextDecoder {
    pending: Vec<u8>,
    line_encoding: LineEncodingMode,
}

impl StreamTextDecoder {
    const MAX_PENDING_WITHOUT_NEWLINE: usize = 8192;

    pub(crate) fn new() -> Self {
        Self {
            pending: Vec::new(),
            line_encoding: LineEncodingMode::Undecided,
        }
    }

    pub(crate) fn push(&mut self, chunk: &[u8]) -> String {
        if chunk.is_empty() {
            return String::new();
        }
        self.pending.extend_from_slice(chunk);
        let mut out = String::new();

        let mut start = 0usize;
        for (i, &b) in self.pending.iter().enumerate() {
            if b == b'\n' {
                out.push_str(&decode_bytes_with_mode(
                    &self.pending[start..=i],
                    self.line_encoding,
                ));
                self.line_encoding = LineEncodingMode::Undecided;
                start = i + 1;
            }
        }
        if start > 0 {
            self.pending.drain(..start);
        }

        if self.pending.len() >= Self::MAX_PENDING_WITHOUT_NEWLINE {
            let (flush_mode, flush_len) = match self.line_encoding {
                LineEncodingMode::Undecided => {
                    let (mode, flen) = decide_mid_line_flush(&self.pending);
                    self.line_encoding = mode;
                    let eff = if mode == LineEncodingMode::Undecided {
                        LineEncodingMode::Utf8
                    } else {
                        mode
                    };
                    (eff, flen)
                }
                LineEncodingMode::Utf8 => {
                    let keep = trailing_incomplete_utf8_len(&self.pending);
                    (LineEncodingMode::Utf8, self.pending.len().saturating_sub(keep))
                }
                LineEncodingMode::Gb18030 => {
                    let keep = trailing_incomplete_gb18030_len(&self.pending);
                    (
                        LineEncodingMode::Gb18030,
                        self.pending.len().saturating_sub(keep),
                    )
                }
            };
            if flush_len > 0 {
                out.push_str(&decode_bytes_with_mode(
                    &self.pending[..flush_len],
                    flush_mode,
                ));
                self.pending.drain(..flush_len);
            }
        }
        out
    }

    pub(crate) fn finish(&mut self) -> String {
        if self.pending.is_empty() {
            self.line_encoding = LineEncodingMode::Undecided;
            return String::new();
        }
        let s = decode_bytes_with_mode(&self.pending, self.line_encoding);
        self.pending.clear();
        self.line_encoding = LineEncodingMode::Undecided;
        s
    }
}

fn set_env_if_missing(env: &mut HashMap<String, String>, key: &str, value: &str) {
    if !env.keys().any(|k| k.eq_ignore_ascii_case(key)) {
        env.insert(key.to_string(), value.to_string());
    }
}

fn trim_output_tail(text: &str) -> String {
    if text.len() <= MAX_OUTPUT_BYTES {
        return text.to_string();
    }
    let mut start = text.len().saturating_sub(MAX_OUTPUT_BYTES);
    while start < text.len() && !text.is_char_boundary(start) {
        start += 1;
    }
    format!("...(已截断更早输出)\n{}", &text[start..])
}

struct CliPresetMeta {
    id: AiCliProviderId,
    name: &'static str,
    binary: &'static str,
    alt_binaries: &'static [&'static str],
    description: &'static str,
    install_command: Option<&'static str>,
}

fn cli_presets() -> Vec<CliPresetMeta> {
    vec![
        CliPresetMeta {
            id: AiCliProviderId::Claude,
            name: "Claude Code CLI",
            binary: "claude",
            alt_binaries: &[],
            description: "Anthropic 官方 Claude Code CLI（通过 claude -p 读取 stdin 非交互执行）",
            install_command: Some("npm install -g @anthropic-ai/claude-code"),
        },
        CliPresetMeta {
            id: AiCliProviderId::Codex,
            name: "OpenAI Codex CLI",
            binary: "codex",
            alt_binaries: &[],
            description: "OpenAI Codex CLI（通过 codex exec - 读取 stdin 非交互执行）",
            install_command: Some("npm install -g @openai/codex"),
        },
        CliPresetMeta {
            id: AiCliProviderId::Gemini,
            name: "Gemini CLI",
            binary: "gemini",
            alt_binaries: &[],
            description: "Google Gemini CLI（通过标准输入非交互执行）",
            install_command: Some("npm install -g @google/gemini-cli"),
        },
        CliPresetMeta {
            id: AiCliProviderId::Opencode,
            name: "OpenCode CLI",
            binary: "opencode",
            alt_binaries: &[],
            description: "OpenCode CLI（通过 opencode run 非交互执行）",
            install_command: Some("npm install -g opencode-ai"),
        },
        CliPresetMeta {
            id: AiCliProviderId::Qoder,
            name: "Qoder CLI",
            binary: "qodercli",
            alt_binaries: &["qoder"],
            description: "Qoder CLI（自动识别 qodercli / qoder，通过 -p 读取 stdin 非交互执行）",
            install_command: Some("npm install -g @qoder-ai/qodercli"),
        },
        CliPresetMeta {
            id: AiCliProviderId::Custom,
            name: "自定义 CLI 命令",
            binary: "",
            alt_binaries: &[],
            description: "支持任意本地 CLI 或脚本，可使用 {prompt_file} 占位符或通过 stdin 接收提示词",
            install_command: None,
        },
    ]
}

pub fn get_effective_ai_cli_config(
    config: &AppConfig,
    override_provider: Option<&AiCliProviderId>,
) -> AiCliConfig {
    let mut cfg = config.ai_cli.clone().unwrap_or_default();
    if cfg.timeout_sec.unwrap_or(0) < 10 {
        cfg.timeout_sec = Some(180);
    }
    if let Some(ov) = override_provider {
        if *ov != cfg.provider {
            cfg.provider = ov.clone();
            cfg.command = None;
        }
    }
    cfg
}

async fn where_binary(bin: &str) -> Option<String> {
    if bin.is_empty() {
        return None;
    }
    let mut cmd = Command::new("where");
    cmd.arg(bin);
    cmd.kill_on_drop(true);
    hide_window(&mut cmd);
    let out = tokio::time::timeout(std::time::Duration::from_millis(3000), cmd.output())
        .await
        .ok()?
        .ok()?;
    decode_bytes(&out.stdout)
        .lines()
        .map(str::trim)
        .find(|s| !s.is_empty() && Path::new(s).exists())
        .map(str::to_string)
}

async fn probe_cli_version(bin_path: &str) -> Option<String> {
    let mut cmd = Command::new("cmd.exe");
    #[cfg(windows)]
    {
        cmd.raw_arg("/D")
            .raw_arg("/S")
            .raw_arg("/C")
            .raw_arg(format!("\"\"{}\" --version\"", bin_path));
    }
    #[cfg(not(windows))]
    {
        cmd.args(["/C", &format!("\"{}\" --version", bin_path)]);
    }
    cmd.kill_on_drop(true);
    hide_window(&mut cmd);
    let out = tokio::time::timeout(std::time::Duration::from_millis(3500), cmd.output())
        .await
        .ok()?
        .ok()?;
    let combined = format!("{}\n{}", decode_bytes(&out.stdout), decode_bytes(&out.stderr));
    combined
        .lines()
        .map(|l| strip_ansi(l).trim().to_string())
        .find(|l| !l.is_empty())
        .map(|l| l.chars().take(80).collect())
}

pub async fn detect_installed_ai_clis() -> Vec<DetectedAiCli> {
    let presets = cli_presets();
    let mut handles = Vec::new();
    for meta in presets {
        handles.push(tokio::spawn(async move {
            if meta.id == AiCliProviderId::Custom {
                return DetectedAiCli {
                    id: meta.id,
                    name: meta.name.into(),
                    binary: meta.binary.into(),
                    description: meta.description.into(),
                    installed: true,
                    resolved_path: None,
                    version: None,
                    install_command: None,
                };
            }
            let mut resolved_path = where_binary(meta.binary).await;
            let mut matched_bin = meta.binary;
            if resolved_path.is_none() {
                for alt in meta.alt_binaries {
                    if let Some(hit) = where_binary(alt).await {
                        resolved_path = Some(hit);
                        matched_bin = alt;
                        break;
                    }
                }
            }
            let version = match resolved_path.as_deref() {
                Some(p) => probe_cli_version(p).await,
                None => None,
            };
            DetectedAiCli {
                id: meta.id,
                name: meta.name.into(),
                binary: matched_bin.into(),
                description: meta.description.into(),
                installed: resolved_path.is_some(),
                resolved_path,
                version,
                install_command: meta.install_command.map(str::to_string),
            }
        }));
    }
    let mut results = Vec::new();
    for h in handles {
        if let Ok(item) = h.await {
            results.push(item);
        }
    }
    results
}

fn quote_if_needed(p: &str) -> String {
    if p.chars().any(char::is_whitespace) && !p.starts_with('"') {
        format!("\"{}\"", p)
    } else {
        p.to_string()
    }
}

fn build_ai_cli_invocation(ai_cfg: &AiCliConfig, prompt_file_path: &str) -> (String, String, bool) {
    let extra = ai_cfg.extra_args.as_deref().map(str::trim).unwrap_or("");
    let custom_bin = ai_cfg.command.as_deref().map(str::trim).unwrap_or("");
    let presets = cli_presets();
    let preset = presets.iter().find(|p| p.id == ai_cfg.provider);
    let bin = if !custom_bin.is_empty() {
        custom_bin
    } else {
        preset.map(|p| p.binary).unwrap_or("")
    };

    if ai_cfg.provider == AiCliProviderId::Custom {
        let tmpl = ai_cfg
            .custom_args_template
            .as_deref()
            .map(str::trim)
            .unwrap_or("");
        let mut parts = Vec::new();
        if !bin.is_empty() {
            parts.push(quote_if_needed(bin));
        }
        let mut use_stdin = true;
        if !tmpl.is_empty() {
            if tmpl.contains("{prompt_file}") {
                parts.push(tmpl.replace("{prompt_file}", prompt_file_path));
                use_stdin = false;
            } else {
                parts.push(tmpl.to_string());
            }
        }
        if !extra.is_empty() {
            parts.push(extra.to_string());
        }
        let label = if bin.is_empty() {
            "custom-cli".to_string()
        } else {
            bin.to_string()
        };
        return (parts.join(" ").trim().to_string(), label, use_stdin);
    }

    let q_bin = quote_if_needed(bin);
    let mut parts = vec![q_bin];
    match ai_cfg.provider {
        AiCliProviderId::Claude | AiCliProviderId::Qoder => {
            parts.push("-p".into());
            if !extra.is_empty() {
                parts.push(extra.to_string());
            }
        }
        AiCliProviderId::Codex => {
            parts.push("exec".into());
            if !extra.contains("--skip-git-repo-check") {
                parts.push("--skip-git-repo-check".into());
            }
            if !extra.is_empty() {
                parts.push(extra.to_string());
            }
            parts.push("-".into());
        }
        AiCliProviderId::Gemini => {
            parts.push("-p".into());
            parts.push("\"Follow the instructions provided via stdin.\"".into());
            if !extra.is_empty() {
                parts.push(extra.to_string());
            }
        }
        AiCliProviderId::Opencode => {
            parts.push("run".into());
            parts.push("\"Follow the instructions provided via stdin.\"".into());
            if !extra.is_empty() {
                parts.push(extra.to_string());
            }
        }
        AiCliProviderId::Custom => {
            if !extra.is_empty() {
                parts.push(extra.to_string());
            }
        }
    }
    let label = preset
        .map(|p| p.name.to_string())
        .unwrap_or_else(|| bin.to_string());
    (parts.join(" ").trim().to_string(), label, true)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InvokeAiCliResult {
    pub ok: bool,
    pub exit_code: Option<i32>,
    pub output: String,
    pub command: String,
    pub cli_used: String,
    pub duration_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timed_out: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cancelled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub async fn invoke_ai_cli(
    ai_cfg: &AiCliConfig,
    prompt: &str,
    cwd: &str,
    env: Option<&HashMap<String, String>>,
    timeout_ms_override: Option<u64>,
    cancel_flag: Option<&AtomicBool>,
    pid_slot: Option<&AtomicU32>,
) -> InvokeAiCliResult {
    invoke_ai_cli_monitored(ai_cfg, prompt, cwd, env, timeout_ms_override, cancel_flag, pid_slot, None).await
}

pub(crate) async fn invoke_ai_cli_monitored(
    ai_cfg: &AiCliConfig,
    prompt: &str,
    cwd: &str,
    env: Option<&HashMap<String, String>>,
    timeout_ms_override: Option<u64>,
    cancel_flag: Option<&AtomicBool>,
    pid_slot: Option<&AtomicU32>,
    bytes: Option<Arc<AtomicU64>>,
) -> InvokeAiCliResult {
    let started_at = now_ms();
    let timeout_ms = timeout_ms_override
        .unwrap_or_else(|| ai_cfg.timeout_sec.unwrap_or(180) * 1000)
        .max(5_000);

    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = std::env::temp_dir().join(format!("servicedeck-ai-prompt-{}-{}.txt", started_at, seq));
    let tmp_str = tmp_path.to_string_lossy().to_string();

    if let Err(e) = fs::write(&tmp_path, prompt.as_bytes()) {
        return InvokeAiCliResult {
            ok: false,
            exit_code: None,
            output: String::new(),
            command: String::new(),
            cli_used: format!("{:?}", ai_cfg.provider).to_lowercase(),
            duration_ms: now_ms().saturating_sub(started_at),
            timed_out: None,
            cancelled: None,
            error: Some(format!("写入临时提示词文件失败: {}", e)),
        };
    }

    let mut effective_cfg = ai_cfg.clone();
    if effective_cfg.provider == AiCliProviderId::Qoder
        && effective_cfg
            .command
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_none()
    {
        if where_binary("qodercli").await.is_none() && where_binary("qoder").await.is_some() {
            effective_cfg.command = Some("qoder".into());
        }
    }

    let (command_line, display_label, use_stdin) = build_ai_cli_invocation(&effective_cfg, &tmp_str);
    if command_line.is_empty() {
        let _ = fs::remove_file(&tmp_path);
        return InvokeAiCliResult {
            ok: false,
            exit_code: None,
            output: String::new(),
            command: String::new(),
            cli_used: display_label,
            duration_ms: now_ms().saturating_sub(started_at),
            timed_out: None,
            cancelled: None,
            error: Some("未配置有效的 AI CLI 命令，请在「设置 → AI CLI」中选择或填写命令".into()),
        };
    }

    let mut spawn_env: HashMap<String, String> = match env {
        Some(m) => m.clone(),
        None => std::env::vars().collect(),
    };
    spawn_env.insert("SERVICEDECK_PROMPT_FILE".into(), tmp_str.clone());
    set_env_if_missing(&mut spawn_env, "PYTHONUTF8", "1");
    set_env_if_missing(&mut spawn_env, "PYTHONIOENCODING", "utf-8");

    let work_dir = if !cwd.is_empty() && Path::new(cwd).exists() {
        cwd.to_string()
    } else {
        std::env::current_dir()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|_| ".".into())
    };

    let mut cmd = Command::new("cmd.exe");
    #[cfg(windows)]
    {
        cmd.raw_arg("/D")
            .raw_arg("/S")
            .raw_arg("/C")
            .raw_arg(format!("\"{}\"", command_line));
    }
    #[cfg(not(windows))]
    {
        cmd.args(["/C", &command_line]);
    }
    cmd.current_dir(&work_dir)
        .env_clear()
        .envs(&spawn_env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    hide_window(&mut cmd);

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            let _ = fs::remove_file(&tmp_path);
            return InvokeAiCliResult {
                ok: false,
                exit_code: None,
                output: String::new(),
                command: command_line.clone(),
                cli_used: display_label,
                duration_ms: now_ms().saturating_sub(started_at),
                timed_out: None,
                cancelled: None,
                error: Some(format!("无法启动 AI CLI ({}): {}", command_line, e)),
            };
        }
    };

    let pid = child.id().unwrap_or(0);
    if let Some(slot) = pid_slot {
        slot.store(pid, Ordering::SeqCst);
    }

    if let Some(mut stdin) = child.stdin.take() {
        if use_stdin {
            let bytes = prompt.as_bytes().to_vec();
            tokio::spawn(async move {
                let _ = stdin.write_all(&bytes).await;
                let _ = stdin.shutdown().await;
            });
        } else {
            drop(stdin);
        }
    }

    let stdout_output = Arc::new(Mutex::new(String::new()));
    let stderr_output = Arc::new(Mutex::new(String::new()));
    let mut readers = Vec::new();
    if let Some(mut stdout) = child.stdout.take() {
        let buf_ref = Arc::clone(&stdout_output);
        let output_bytes = bytes.clone();
        readers.push(tokio::spawn(async move {
            let mut chunk = [0u8; 4096];
            let mut decoder = StreamTextDecoder::new();
            loop {
                match stdout.read(&mut chunk).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if let Some(ref count) = output_bytes {
                            count.fetch_add(n as u64, Ordering::Relaxed);
                        }
                        let decoded = decoder.push(&chunk[..n]);
                        if !decoded.is_empty() {
                            let s = strip_ansi(&decoded)
                                .replace("\r\n", "\n")
                                .replace('\r', "\n");
                            let mut g = buf_ref.lock().await;
                            g.push_str(&s);
                            if g.len() > MAX_OUTPUT_BYTES * 2 {
                                *g = trim_output_tail(&g);
                            }
                        }
                    }
                }
            }
            let tail = decoder.finish();
            if !tail.is_empty() {
                let s = strip_ansi(&tail)
                    .replace("\r\n", "\n")
                    .replace('\r', "\n");
                let mut g = buf_ref.lock().await;
                g.push_str(&s);
                if g.len() > MAX_OUTPUT_BYTES * 2 {
                    *g = trim_output_tail(&g);
                }
            }
        }));
    }
    if let Some(mut stderr) = child.stderr.take() {
        let buf_ref = Arc::clone(&stderr_output);
        let output_bytes = bytes.clone();
        readers.push(tokio::spawn(async move {
            let mut chunk = [0u8; 4096];
            let mut decoder = StreamTextDecoder::new();
            loop {
                match stderr.read(&mut chunk).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if let Some(ref count) = output_bytes {
                            count.fetch_add(n as u64, Ordering::Relaxed);
                        }
                        let decoded = decoder.push(&chunk[..n]);
                        if !decoded.is_empty() {
                            let s = strip_ansi(&decoded)
                                .replace("\r\n", "\n")
                                .replace('\r', "\n");
                            let mut g = buf_ref.lock().await;
                            g.push_str(&s);
                            if g.len() > MAX_OUTPUT_BYTES * 2 {
                                *g = trim_output_tail(&g);
                            }
                        }
                    }
                }
            }
            let tail = decoder.finish();
            if !tail.is_empty() {
                let s = strip_ansi(&tail)
                    .replace("\r\n", "\n")
                    .replace('\r', "\n");
                let mut g = buf_ref.lock().await;
                g.push_str(&s);
                if g.len() > MAX_OUTPUT_BYTES * 2 {
                    *g = trim_output_tail(&g);
                }
            }
        }));
    }

    let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(timeout_ms);
    let mut timed_out = false;
    let mut cancelled = false;
    let mut exit_code: Option<i32> = None;

    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                exit_code = status.code();
                break;
            }
            Ok(None) => {}
            Err(_) => break,
        }

        if cancel_flag.map(|f| f.load(Ordering::SeqCst)).unwrap_or(false) {
            cancelled = true;
            if pid > 0 {
                let _ = terminate_process_tree_verified(&[pid], 3000).await;
            } else {
                let _ = child.kill().await;
            }
            break;
        }

        if tokio::time::Instant::now() >= deadline {
            timed_out = true;
            if pid > 0 {
                let _ = terminate_process_tree_verified(&[pid], 3000).await;
            } else {
                let _ = child.kill().await;
            }
            break;
        }

        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    }

    if let Some(slot) = pid_slot {
        slot.store(0, Ordering::SeqCst);
    }
    for h in readers {
        let _ = tokio::time::timeout(std::time::Duration::from_millis(800), h).await;
    }
    let _ = fs::remove_file(&tmp_path);

    let stdout_text = stdout_output.lock().await.clone();
    let stderr_text = stderr_output.lock().await.clone();
    let combined_raw = match (stderr_text.trim().is_empty(), stdout_text.trim().is_empty()) {
        (true, _) => stdout_text,
        (false, true) => stderr_text,
        (false, false) => format!("{}\n{}", stderr_text.trim_end(), stdout_text),
    };
    let output = trim_output_tail(&combined_raw);
    let duration_ms = now_ms().saturating_sub(started_at);

    if cancelled {
        return InvokeAiCliResult {
            ok: false,
            exit_code,
            output,
            command: command_line,
            cli_used: display_label,
            duration_ms,
            timed_out: None,
            cancelled: Some(true),
            error: Some("已手动终止 AI CLI 执行".into()),
        };
    }
    if timed_out {
        return InvokeAiCliResult {
            ok: false,
            exit_code,
            output,
            command: command_line,
            cli_used: display_label,
            duration_ms,
            timed_out: Some(true),
            cancelled: None,
            error: Some(format!("AI CLI 执行超时 ({}s)", (timeout_ms + 500) / 1000)),
        };
    }
    if exit_code != Some(0) {
        return InvokeAiCliResult {
            ok: false,
            exit_code,
            output,
            command: command_line,
            cli_used: display_label,
            duration_ms,
            timed_out: None,
            cancelled: None,
            error: Some(format!(
                "AI CLI 返回非零退出码 ({})",
                exit_code
                    .map(|c| c.to_string())
                    .unwrap_or_else(|| "null".into())
            )),
        };
    }

    InvokeAiCliResult {
        ok: true,
        exit_code: Some(0),
        output,
        command: command_line,
        cli_used: display_label,
        duration_ms,
        timed_out: None,
        cancelled: None,
        error: None,
    }
}

fn build_project_analysis_prompt(
    service: &ServiceConfig,
    suggestions: &[ScenarioCommandSuggestion],
    focus: Option<&str>,
) -> String {
    let preset_names: String = if service.presets.is_empty() {
        "默认".into()
    } else {
        service
            .presets
            .iter()
            .map(|p| p.name.as_str())
            .collect::<Vec<_>>()
            .join(", ")
    };
    let sug_lines: String = suggestions
        .iter()
        .map(|s| format!("- {}: `{}` ({})", s.label, s.command, s.description))
        .collect::<Vec<_>>()
        .join("\n");

    let mut lines = vec![
        "你正在作为 ServiceDeck 的「项目场景分析专家」，请分析当前工作目录中的项目并设计 1~3 个可直接执行的端到端业务场景测试。".to_string(),
        String::new(),
        "## 项目信息".into(),
        format!("- 项目名称: {}", service.name),
        format!("- 项目类型: {:?}", service.r#type).to_lowercase(),
        format!("- 工作目录: {}", service.cwd),
        format!("- 启动命令: {}", service.command),
        format!(
            "- 默认端口: {}",
            service
                .port
                .map(|p| p.to_string())
                .unwrap_or_else(|| "未指定".into())
        ),
        format!("- 已有环境预设: {}", preset_names),
    ];
    if !sug_lines.is_empty() {
        lines.push(format!("- 已探测到的项目测试命令:\n{}", sug_lines));
    }
    if let Some(f) = focus.map(str::trim).filter(|s| !s.is_empty()) {
        lines.push(format!("\n## 用户重点关注\n{}", f));
    }
    lines.push(String::new());
    lines.push("## 输出要求（务必严格遵守）".into());
    lines.push("请先快速阅读项目结构（如 pom.xml / build.gradle / package.json / 控制器或路由 / 测试目录），然后严格只输出一个 JSON 代码块（用 ```json 和 ``` 包裹），格式如下：".into());
    lines.push("```json".into());
    lines.push(r#"{
  "summary": "简明中文分析：项目核心业务模块、推荐造数方式、建议覆盖的测试场景",
  "scenarios": [
    {
      "name": "场景名称（中文，简短明确）",
      "description": "该场景验证的业务链路说明",
      "autoStartService": true,
      "stopAfterRun": false,
      "steps": [
        {
          "name": "准备测试数据（可选 ai_cli 步骤）",
          "kind": "ai_cli",
          "aiPrompt": "为当前项目准备本场景所需的测试数据或前置状态"
        },
        {
          "name": "运行项目测试命令",
          "kind": "command",
          "command": "实际可在当前目录运行的测试命令（可用 $SERVICEDECK_SERVICE_URL）",
          "expectOutputContains": ""
        },
        {
          "name": "验证服务端异步日志（如适用）",
          "kind": "log_assert",
          "pattern": "期望在服务日志中出现的关键字",
          "timeoutMs": 20000
        }
      ]
    }
  ]
}"#.into());
    lines.push("```".into());
    lines.push("步骤 kind 仅允许: \"command\" | \"log_assert\" | \"delay\" | \"ai_cli\" | \"browser\"。前端/Web 项目优先生成 \"browser\" 页面自动化步骤（含 browserActions，动作支持 goto/wait_selector/fill/click/press/wait/assert_text/assert_url/screenshot，goto 的 url 可用相对路径如 \"/\" 或 \"/login\"）。命令必须适配 Windows 环境。".into());
    lines.join("\n")
}

fn build_testdata_prompt(
    service: &ServiceConfig,
    user_prompt: &str,
    active_port: Option<u16>,
    preset_name: Option<&str>,
) -> String {
    let mut lines = vec![
        format!(
            "你正在作为 ServiceDeck 的「测试数据创建助手」，在项目目录 `{}` 中为项目「{}」创建测试数据。",
            service.cwd, service.name
        ),
        String::new(),
        "## 当前上下文".into(),
        format!("- 项目类型: {:?}", service.r#type).to_lowercase(),
        format!("- 当前环境预设: {}", preset_name.unwrap_or("默认")),
    ];
    if let Some(p) = active_port {
        lines.push(format!(
            "- 本地服务地址: http://127.0.0.1:{} (环境变量 SERVICEDECK_SERVICE_URL / SERVICEDECK_SERVICE_PORT 已注入)",
            p
        ));
    }
    lines.push(String::new());
    lines.push("## 用户的造数需求".into());
    lines.push(user_prompt.trim().to_string());
    lines.push(String::new());
    lines.push("## 执行要求".into());
    lines.push("- 请结合项目现有的数据模型/Schema/接口定义来创建真实可用的测试数据（如生成 SQL/JSON 测试数据文件、造数脚本或直接调用本地接口写入）。".into());
    lines.push("- 完成后请用简明中文总结：创建/修改了哪些文件或数据记录、关键 ID/账号信息，以及在场景测试中如何使用。".into());
    lines.join("\n")
}

fn normalize_step(raw: &Value, idx: usize, now: u64) -> Option<ScenarioStep> {
    let kind_str = raw.get("kind").and_then(|v| v.as_str()).unwrap_or("command");
    let kind = match kind_str {
        "log_assert" => ScenarioStepKind::LogAssert,
        "delay" => ScenarioStepKind::Delay,
        "ai_cli" => ScenarioStepKind::AiCli,
        "browser" => ScenarioStepKind::Browser,
        _ => ScenarioStepKind::Command,
    };
    let name = raw
        .get("name")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("步骤 {}", idx + 1));
    let enabled = raw.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true);
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let id = format!("step-{}-{}-{}", now, idx, seq);

    match kind {
        ScenarioStepKind::Command => {
            let command = raw
                .get("command")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())?
                .to_string();
            Some(ScenarioStep {
                id,
                name,
                kind: ScenarioStepKind::Command,
                enabled: Some(enabled),
                command: Some(command),
                cwd: raw
                    .get("cwd")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string),
                timeout_ms: Some(
                    raw.get("timeoutMs")
                        .and_then(|v| v.as_u64())
                        .filter(|t| *t > 0)
                        .unwrap_or(120_000),
                ),
                expect_output_contains: raw
                    .get("expectOutputContains")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string),
                pattern: None,
                use_regex: None,
                since_step_start: None,
                delay_ms: None,
                ai_prompt: None,
                ai_provider: None,
                browser_actions: None,
                browser_headed: None,
                browser_fail_on_console_error: None,
                browser_fail_on_network_error: None,
            })
        }
        ScenarioStepKind::LogAssert => {
            let pattern = raw
                .get("pattern")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())?
                .to_string();
            Some(ScenarioStep {
                id,
                name,
                kind: ScenarioStepKind::LogAssert,
                enabled: Some(enabled),
                command: None,
                cwd: None,
                timeout_ms: Some(
                    raw.get("timeoutMs")
                        .and_then(|v| v.as_u64())
                        .filter(|t| *t > 0)
                        .unwrap_or(30_000),
                ),
                expect_output_contains: None,
                pattern: Some(pattern),
                use_regex: Some(raw.get("useRegex").and_then(|v| v.as_bool()).unwrap_or(false)),
                since_step_start: Some(
                    raw.get("sinceStepStart")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(true),
                ),
                delay_ms: None,
                ai_prompt: None,
                ai_provider: None,
                browser_actions: None,
                browser_headed: None,
                browser_fail_on_console_error: None,
                browser_fail_on_network_error: None,
            })
        }
        ScenarioStepKind::AiCli => {
            let prompt = raw
                .get("aiPrompt")
                .or_else(|| raw.get("prompt"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())?
                .to_string();
            Some(ScenarioStep {
                id,
                name,
                kind: ScenarioStepKind::AiCli,
                enabled: Some(enabled),
                command: None,
                cwd: None,
                timeout_ms: Some(
                    raw.get("timeoutMs")
                        .and_then(|v| v.as_u64())
                        .filter(|t| *t > 0)
                        .unwrap_or(180_000),
                ),
                expect_output_contains: raw
                    .get("expectOutputContains")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string),
                pattern: None,
                use_regex: None,
                since_step_start: None,
                delay_ms: None,
                ai_prompt: Some(prompt),
                ai_provider: None,
                browser_actions: None,
                browser_headed: None,
                browser_fail_on_console_error: None,
                browser_fail_on_network_error: None,
            })
        }
        ScenarioStepKind::Browser => {
            let arr = raw.get("browserActions").and_then(|v| v.as_array())?;
            let mut actions = Vec::new();
            for (ai, item) in arr.iter().enumerate() {
                let Some(ak) = item
                    .get("kind")
                    .and_then(|v| serde_json::from_value::<BrowserActionKind>(v.clone()).ok())
                else {
                    continue;
                };
                let aseq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
                actions.push(BrowserAction {
                    id: format!("act-{}-{}-{}-{}", now, idx, ai, aseq),
                    kind: ak,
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
            if actions.is_empty() {
                return None;
            }
            Some(ScenarioStep {
                id,
                name,
                kind: ScenarioStepKind::Browser,
                enabled: Some(enabled),
                command: None,
                cwd: None,
                timeout_ms: None,
                expect_output_contains: None,
                pattern: None,
                use_regex: None,
                since_step_start: None,
                delay_ms: None,
                ai_prompt: None,
                ai_provider: None,
                browser_actions: Some(actions),
                browser_headed: Some(
                    raw.get("browserHeaded")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false),
                ),
                browser_fail_on_console_error: Some(
                    raw.get("browserFailOnConsoleError")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false),
                ),
                browser_fail_on_network_error: Some(
                    raw.get("browserFailOnNetworkError")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false),
                ),
            })
        }
        ScenarioStepKind::Delay => Some(ScenarioStep {
            id,
            name,
            kind: ScenarioStepKind::Delay,
            enabled: Some(enabled),
            command: None,
            cwd: None,
            timeout_ms: None,
            expect_output_contains: None,
            pattern: None,
            use_regex: None,
            since_step_start: None,
            delay_ms: Some(raw.get("delayMs").and_then(|v| v.as_u64()).unwrap_or(2000)),
            ai_prompt: None,
            ai_provider: None,
            browser_actions: None,
            browser_headed: None,
            browser_fail_on_console_error: None,
            browser_fail_on_network_error: None,
        }),
    }
}

fn parse_project_analysis_output(raw_output: &str) -> (String, Vec<ServiceScenario>) {
    let mut candidates: Vec<String> = Vec::new();
    if let Ok(re) = Regex::new(r"(?is)```(?:json)?\s*([\s\S]*?)```") {
        for caps in re.captures_iter(raw_output) {
            if let Some(m) = caps.get(1) {
                candidates.push(m.as_str().trim().to_string());
            }
        }
    }
    candidates.reverse();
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
            let mut scenarios = Vec::new();
            if let Some(arr) = parsed.get("scenarios").and_then(|v| v.as_array()) {
                for (i, item) in arr.iter().enumerate() {
                    let mut steps = Vec::new();
                    if let Some(st_arr) = item.get("steps").and_then(|v| v.as_array()) {
                        for (j, st) in st_arr.iter().enumerate() {
                            if let Some(norm) = normalize_step(st, j, now + (i as u64) * 10) {
                                steps.push(norm);
                            }
                        }
                    }
                    if steps.is_empty() {
                        continue;
                    }
                    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
                    scenarios.push(ServiceScenario {
                        id: format!("sc-ai-{}-{}-{}", now, i, seq),
                        name: item
                            .get("name")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                            .unwrap_or_else(|| format!("AI 生成场景 {}", i + 1)),
                        description: item
                            .get("description")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string),
                        preset_id: None,
                        auto_start_service: Some(
                            item.get("autoStartService")
                                .and_then(|v| v.as_bool())
                                .unwrap_or(true),
                        ),
                        stop_after_run: Some(
                            item.get("stopAfterRun")
                                .and_then(|v| v.as_bool())
                                .unwrap_or(false),
                        ),
                        ready_timeout_ms: Some(45_000),
                        steps,
                        created_at: now,
                        updated_at: now,
                    });
                }
            }
            let summary = parsed
                .get("summary")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| {
                    if !scenarios.is_empty() {
                        format!("已自动分析项目并生成 {} 个推荐测试场景。", scenarios.len())
                    } else {
                        raw_output.trim().chars().take(2000).collect()
                    }
                });
            return (summary, scenarios);
        }
    }

    let fallback: String = raw_output.trim().chars().take(3000).collect();
    (
        if fallback.is_empty() {
            "AI CLI 未返回可解析的场景结构，请查看原始输出。".into()
        } else {
            fallback
        },
        Vec::new(),
    )
}

fn parse_provider(val: Option<&Value>) -> Option<AiCliProviderId> {
    val.and_then(|v| serde_json::from_value::<AiCliProviderId>(v.clone()).ok())
}

// --- Axum HTTP Handlers ---

pub async fn get_ai_cli_status(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let cfg = {
        let c = state.config.read().await;
        get_effective_ai_cli_config(&c, None)
    };
    let detected = detect_installed_ai_clis().await;
    Json(json!({ "config": cfg, "detected": detected }))
}

pub async fn update_ai_cli_config(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Response {
    let provider = parse_provider(body.get("provider")).unwrap_or(AiCliProviderId::Claude);
    let command = body
        .get("command")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let extra_args = body
        .get("extraArgs")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let custom_args_template = body
        .get("customArgsTemplate")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let timeout_sec = body
        .get("timeoutSec")
        .and_then(|v| v.as_u64())
        .filter(|t| *t >= 10)
        .map(|t| t.min(900))
        .unwrap_or(180);

    let next_cfg = AiCliConfig {
        provider,
        command,
        extra_args,
        custom_args_template,
        timeout_sec: Some(timeout_sec),
    };
    let saved_clone = next_cfg.clone();

    match state
        .commit_config(|cfg| {
            cfg.ai_cli = Some(saved_clone);
            Ok(())
        })
        .await
    {
        Ok(_) => Json(json!({ "config": next_cfg })).into_response(),
        Err(e) => e.into_response(),
    }
}

pub async fn test_ai_cli(
    State(state): State<Arc<AppState>>,
    body: Option<Json<Value>>,
) -> Response {
    let base = {
        let c = state.config.read().await;
        get_effective_ai_cli_config(&c, None)
    };
    let val = body.map(|b| b.0).unwrap_or(Value::Null);
    let test_cfg = AiCliConfig {
        provider: parse_provider(val.get("provider")).unwrap_or(base.provider),
        command: if val.get("command").is_some() {
            val.get("command")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        } else {
            base.command
        },
        extra_args: if val.get("extraArgs").is_some() {
            val.get("extraArgs")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        } else {
            base.extra_args
        },
        custom_args_template: if val.get("customArgsTemplate").is_some() {
            val.get("customArgsTemplate")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        } else {
            base.custom_args_template
        },
        timeout_sec: Some(45),
    };

    let cwd = std::env::current_dir()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| ".".into());
    let res = invoke_ai_cli(
        &test_cfg,
        "Reply with OK only.",
        &cwd,
        None,
        Some(45_000),
        None,
        None,
    )
    .await;
    Json(res).into_response()
}

pub async fn ai_analyze_service_scenarios(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
    body: Option<Json<Value>>,
) -> Response {
    let cfg = state.config.read().await.clone();
    let Some(svc) = cfg.services.iter().find(|s| s.id == id).cloned() else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "未找到服务" }))).into_response();
    };

    let val = body.map(|b| b.0).unwrap_or(Value::Null);
    let focus = val.get("focus").and_then(|v| v.as_str()).map(str::to_string);
    let provider_override = parse_provider(val.get("provider"));
    let ai_cfg = get_effective_ai_cli_config(&cfg, provider_override.as_ref());

    let svc_for_sug = svc.clone();
    let suggestions = tokio::task::spawn_blocking(move || suggest_scenario_commands(&svc_for_sug))
        .await
        .unwrap_or_default();
    let prompt = build_project_analysis_prompt(&svc, &suggestions, focus.as_deref());

    let all_runtimes = discover_all_runtimes(&cfg).await;
    let resolved = resolve_service_execution(&svc, &cfg, None, None, &all_runtimes);
    let live_rt = state.pm.get_runtime(&svc.id).await;
    let active_port = live_rt
        .actual_port
        .or(live_rt.detected_port)
        .or(resolved.preview.port)
        .or(svc.port);
    let entry_url = live_rt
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
    let mut env = resolved.spawn_env;
    env.insert("SERVICEDECK_SERVICE_NAME".into(), svc.name.clone());
    env.insert(
        "SERVICEDECK_PRESET_NAME".into(),
        resolved.preview.preset_name.unwrap_or_default(),
    );
    if let Some(p) = active_port {
        env.insert("SERVICEDECK_SERVICE_PORT".into(), p.to_string());
        if let Some(ref eu) = entry_url {
            env.insert(
                "SERVICEDECK_SERVICE_URL".into(),
                eu.trim_end_matches('/').to_string(),
            );
            env.insert("SERVICEDECK_SERVICE_ENTRY_URL".into(), eu.clone());
        } else {
            env.insert(
                "SERVICEDECK_SERVICE_URL".into(),
                format!("http://127.0.0.1:{}", p),
            );
        }
    }

    let result = invoke_ai_cli(&ai_cfg, &prompt, &svc.cwd, Some(&env), None, None, None).await;
    if !result.ok {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({
                "error": result.error.unwrap_or_else(|| "AI CLI 分析失败".into()),
                "rawOutput": result.output,
                "cliUsed": result.cli_used,
                "command": result.command,
                "durationMs": result.duration_ms,
            })),
        )
            .into_response();
    }

    let (summary, scenarios) = parse_project_analysis_output(&result.output);
    Json(json!({
        "summary": summary,
        "scenarios": scenarios,
        "rawOutput": result.output,
        "cliUsed": result.cli_used,
        "command": result.command,
        "durationMs": result.duration_ms,
    }))
    .into_response()
}

pub async fn ai_generate_service_testdata(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    let cfg = state.config.read().await.clone();
    let Some(svc) = cfg.services.iter().find(|s| s.id == id).cloned() else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "未找到服务" }))).into_response();
    };
    let user_prompt = body
        .get("prompt")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("");
    if user_prompt.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "请输入要创建的测试数据说明" })),
        )
            .into_response();
    }

    let provider_override = parse_provider(body.get("provider"));
    let ai_cfg = get_effective_ai_cli_config(&cfg, provider_override.as_ref());

    let all_runtimes = discover_all_runtimes(&cfg).await;
    let resolved = resolve_service_execution(&svc, &cfg, None, None, &all_runtimes);
    let live_rt = state.pm.get_runtime(&svc.id).await;
    let active_port = live_rt
        .actual_port
        .or(live_rt.detected_port)
        .or(resolved.preview.port)
        .or(svc.port);
    let entry_url = live_rt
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
    let preset_name = resolved.preview.preset_name.clone();
    let mut env = resolved.spawn_env;
    env.insert("SERVICEDECK_SERVICE_NAME".into(), svc.name.clone());
    env.insert(
        "SERVICEDECK_PRESET_NAME".into(),
        preset_name.clone().unwrap_or_default(),
    );
    if let Some(p) = active_port {
        env.insert("SERVICEDECK_SERVICE_PORT".into(), p.to_string());
        if let Some(ref eu) = entry_url {
            env.insert(
                "SERVICEDECK_SERVICE_URL".into(),
                eu.trim_end_matches('/').to_string(),
            );
            env.insert("SERVICEDECK_SERVICE_ENTRY_URL".into(), eu.clone());
        } else {
            env.insert(
                "SERVICEDECK_SERVICE_URL".into(),
                format!("http://127.0.0.1:{}", p),
            );
        }
    }

    let prompt = build_testdata_prompt(&svc, user_prompt, active_port, preset_name.as_deref());
    let result = invoke_ai_cli(&ai_cfg, &prompt, &svc.cwd, Some(&env), None, None, None).await;
    Json(result).into_response()
}

fn build_error_diagnosis_prompt(
    service: &ServiceConfig,
    logs: &[LogEntry],
    diagnosis_text: Option<&str>,
    runtime: Option<&crate::models::ServiceRuntime>,
) -> String {
    let recent_lines: String = logs
        .iter()
        .map(|e| format!("[{}] {}", e.level, e.plain))
        .collect::<Vec<_>>()
        .join("\n");
    let trimmed_logs: String = if recent_lines.len() > 12_000 {
        let mut start = recent_lines.len() - 12_000;
        while start < recent_lines.len() && !recent_lines.is_char_boundary(start) {
            start += 1;
        }
        recent_lines[start..].to_string()
    } else {
        recent_lines
    };

    let mut lines = vec![
        "你正在作为 ServiceDeck 的「本地服务故障诊断专家」，请分析以下本地服务启动或运行失败的根本原因，并给出可直接执行的修复方案。".to_string(),
        String::new(),
        "## 服务信息".into(),
        format!("- 服务名称: {}", service.name),
        format!("- 服务类型: {:?}", service.r#type).to_lowercase(),
        format!("- 工作目录: {}", service.cwd),
        format!("- 启动命令: {}", service.command),
        format!(
            "- 配置端口: {}",
            runtime
                .and_then(|r| r.configured_port)
                .or(service.port)
                .map(|p| p.to_string())
                .unwrap_or_else(|| "未指定".into())
        ),
    ];
    if let Some(rt) = runtime {
        if let Some(ap) = rt.actual_port.or(rt.detected_port) {
            let pid_tag = match rt.port_pid_verified {
                Some(true) => " (PID 已核验)",
                _ => "",
            };
            lines.push(format!("- 实际监听端口: {}{}", ap, pid_tag));
        }
        if let Some(ref bp) = crate::frontend_analyzer::resolve_effective_service_base_path(service)
        {
            lines.push(format!("- 前端路径前缀(basePath): {}", bp));
        }
        if let Some(ref eu) = rt.entry_url {
            lines.push(format!("- 完整访问入口(entryUrl): {}", eu));
        }
        if !rt.startup_key_lines.is_empty() {
            lines.push(format!(
                "- 启动关键日志: {}",
                rt.startup_key_lines.join(" | ")
            ));
        }
    }
    if let Some(dt) = diagnosis_text.map(str::trim).filter(|s| !s.is_empty()) {
        lines.push(format!("\n## 结构化错误摘要\n{}", dt));
    }
    if !trimmed_logs.is_empty() {
        lines.push(format!("\n## 最近控制台日志\n```\n{}\n```", trimmed_logs));
    }
    lines.push(String::new());
    lines.push("## 输出要求".into());
    lines.push("- 请直接用简明中文分点输出（不要修改任何文件，仅做只读分析）：".into());
    lines.push("  1. **根本原因**：一两句话点出核心故障原因与关键报错位置。".into());
    lines.push("  2. **修复步骤**：给出具体、可直接照做的 1~3 步修复方法或命令。".into());
    lines.join("\n")
}

pub async fn install_ai_cli(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Response {
    let started_at = now_ms();
    let Some(provider) = parse_provider(body.get("provider")) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "不支持一键安装该 AI CLI" })),
        )
            .into_response();
    };
    let presets = cli_presets();
    let Some(install_cmd) = presets
        .iter()
        .find(|p| p.id == provider)
        .and_then(|p| p.install_command)
    else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "不支持一键安装该 AI CLI" })),
        )
            .into_response();
    };

    let cfg = state.config.read().await.clone();
    let mut spawn_env: HashMap<String, String> = std::env::vars().collect();
    if let Some(reg) = cfg
        .npm_registry
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        spawn_env.insert("npm_config_registry".into(), reg.to_string());
    }
    let mut has_npm = where_binary("npm").await.is_some();
    let all_runtimes = discover_all_runtimes(&cfg).await;
    if let Some(node_rt) = all_runtimes.iter().find(|r| r.kind == RuntimeKind::Node) {
        let bin_dir = Path::new(&node_rt.executable_path)
            .parent()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|| node_rt.home_dir.clone());
        if !bin_dir.is_empty() {
            if Path::new(&bin_dir).join("npm.cmd").exists()
                || Path::new(&bin_dir).join("npm").exists()
            {
                has_npm = true;
            }
            let path_key = spawn_env
                .keys()
                .find(|k| k.eq_ignore_ascii_case("PATH"))
                .cloned()
                .unwrap_or_else(|| "PATH".into());
            let cur_path = spawn_env.get(&path_key).cloned().unwrap_or_default();
            if !cur_path
                .to_ascii_lowercase()
                .contains(&bin_dir.to_ascii_lowercase())
            {
                spawn_env.insert(path_key, format!("{};{}", bin_dir, cur_path));
            }
        }
    }

    if !has_npm {
        let detected = detect_installed_ai_clis().await;
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "ok": false,
                "provider": provider,
                "command": install_cmd,
                "exitCode": Value::Null,
                "output": "",
                "durationMs": now_ms().saturating_sub(started_at),
                "detected": detected,
                "error": "未检测到 npm，请先在「设置 → 运行环境」一键下载 Node.js 后再试"
            })),
        )
            .into_response();
    }

    let mut cmd = Command::new("cmd.exe");
    #[cfg(windows)]
    {
        cmd.raw_arg("/D")
            .raw_arg("/S")
            .raw_arg("/C")
            .raw_arg(format!("\"{}\"", install_cmd));
    }
    #[cfg(not(windows))]
    {
        cmd.args(["/C", install_cmd]);
    }
    cmd.env_clear()
        .envs(&spawn_env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    hide_window(&mut cmd);

    let out_res = tokio::time::timeout(std::time::Duration::from_secs(240), cmd.output()).await;
    let detected = detect_installed_ai_clis().await;
    let duration_ms = now_ms().saturating_sub(started_at);

    match out_res {
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({
                "ok": false,
                "provider": provider,
                "command": install_cmd,
                "exitCode": Value::Null,
                "output": "",
                "durationMs": duration_ms,
                "detected": detected,
                "error": "安装超时（240s），请检查网络或 npm 镜像源配置"
            })),
        )
            .into_response(),
        Ok(Err(e)) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({
                "ok": false,
                "provider": provider,
                "command": install_cmd,
                "exitCode": Value::Null,
                "output": "",
                "durationMs": duration_ms,
                "detected": detected,
                "error": format!("无法启动安装命令: {}", e)
            })),
        )
            .into_response(),
        Ok(Ok(out)) => {
            let combined = format!(
                "{}\n{}",
                strip_ansi(&decode_bytes(&out.stdout)),
                strip_ansi(&decode_bytes(&out.stderr))
            );
            let output = trim_output_tail(combined.trim());
            let code = out.status.code();
            let ok = code == Some(0);
            let status = if ok {
                StatusCode::OK
            } else {
                StatusCode::INTERNAL_SERVER_ERROR
            };
            let err_msg = if ok {
                Value::Null
            } else {
                json!(format!(
                    "安装命令退出码异常 ({})",
                    code.map(|c| c.to_string()).unwrap_or_else(|| "null".into())
                ))
            };
            (
                status,
                Json(json!({
                    "ok": ok,
                    "provider": provider,
                    "command": install_cmd,
                    "exitCode": code,
                    "output": output,
                    "durationMs": duration_ms,
                    "detected": detected,
                    "error": err_msg
                })),
            )
                .into_response()
        }
    }
}

pub async fn ai_diagnose_service(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
    body: Option<Json<Value>>,
) -> Response {
    let cfg = state.config.read().await.clone();
    let Some(svc) = cfg.services.iter().find(|s| s.id == id).cloned() else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "未找到服务" }))).into_response();
    };
    let val = body.map(|b| b.0).unwrap_or(Value::Null);
    let provider_override = parse_provider(val.get("provider"));
    let diagnosis_text = val
        .get("diagnosisText")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    let ai_cfg = get_effective_ai_cli_config(&cfg, provider_override.as_ref());

    let logs = state.pm.get_logs(&svc.id, Some(60)).await;
    let live_rt = state.pm.get_runtime(&svc.id).await;
    let prompt =
        build_error_diagnosis_prompt(&svc, &logs, diagnosis_text.as_deref(), Some(&live_rt));

    let all_runtimes = discover_all_runtimes(&cfg).await;
    let resolved = resolve_service_execution(&svc, &cfg, None, None, &all_runtimes);
    let result = invoke_ai_cli(
        &ai_cfg,
        &prompt,
        &svc.cwd,
        Some(&resolved.spawn_env),
        Some(90_000),
        None,
        None,
    )
    .await;
    let status = if result.ok {
        StatusCode::OK
    } else {
        StatusCode::INTERNAL_SERVER_ERROR
    };
    (status, Json(result)).into_response()
}

#[cfg(test)]
mod tests {
    use super::{decode_bytes, StreamTextDecoder};

    #[test]
    fn stream_decoder_preserves_chinese_utf8_across_arbitrary_chunk_splits() {
        let mut items = Vec::new();
        for i in 0..40 {
            items.push(format!(
                r#"    {{"serviceId": "svc-{}", "reason": "负责买家和运营登录及令牌签发，验证库存预占、订单状态与站内通知流程 🚀 第{}项"}}"#,
                i, i
            ));
        }
        let sample = format!(
            "```json\n{{\n  \"summary\": \"买家完整下单流前置分析验证\",\n  \"services\": [\n{}\n  ]\n}}\n```",
            items.join(",\n")
        );
        let raw = sample.as_bytes();
        assert!(raw.len() > 4096);

        for chunk_size in [1usize, 2, 3, 5, 17, 1024, 4096] {
            let mut dec = StreamTextDecoder::new();
            let mut out = String::new();
            for chunk in raw.chunks(chunk_size) {
                out.push_str(&dec.push(chunk));
            }
            out.push_str(&dec.finish());
            assert_eq!(out, sample, "mismatch at chunk_size={}", chunk_size);
        }
    }

    #[test]
    fn stream_decoder_preserves_long_single_line_utf8_without_newline() {
        let single_line = "买家下单场景分析与中文断言验证😀".repeat(600);
        let raw = single_line.as_bytes();
        assert!(raw.len() > 16_384);

        let mut dec = StreamTextDecoder::new();
        let mut out = String::new();
        for chunk in raw.chunks(4096) {
            out.push_str(&dec.push(chunk));
        }
        out.push_str(&dec.finish());
        assert_eq!(out, single_line);
    }

    #[test]
    fn stream_decoder_decodes_gb18030_windows_error_lines() {
        let text = "'codex' 不是内部或外部命令，也不是可运行的程序\r\n";
        let (encoded, _, _) = encoding_rs::GB18030.encode(text);
        let mut dec = StreamTextDecoder::new();
        let mut out = String::new();
        for chunk in encoded.chunks(5) {
            out.push_str(&dec.push(chunk));
        }
        out.push_str(&dec.finish());
        assert_eq!(out, text);
    }

    #[test]
    fn decode_bytes_does_not_corrupt_utf8_line_with_single_invalid_byte() {
        let mut raw = "场景前置分析结果：验证买家登录下单与通知链路正常".as_bytes().to_vec();
        raw.push(0xFF);
        let decoded = decode_bytes(&raw);
        assert!(decoded.contains("场景前置分析结果：验证买家登录下单与通知链路正常"));
    }

    #[test]
    fn stream_decoder_preserves_gb18030_characters_across_8kib_flush_boundary() {
        // Exact boundary reproduction: 8191 ASCII 'A' + GB18030 "不\n" ([0xB2, 0xBB, 0x0A])
        let mut raw = vec![b'A'; 8191];
        raw.extend_from_slice(&[0xB2, 0xBB, 0x0A]);
        let expected = format!("{}不\n", "A".repeat(8191));

        for cut in [8190usize, 8191, 8192, 8193] {
            let mut dec = StreamTextDecoder::new();
            let mut out = String::new();
            out.push_str(&dec.push(&raw[..cut]));
            out.push_str(&dec.push(&raw[cut..]));
            out.push_str(&dec.finish());
            assert_eq!(out, expected, "GB18030 boundary corruption at cut={}", cut);
        }

        // Long GB18030 line ending with "毛\n" ([0xC3, 0xAB] which is also valid 2-byte UTF-8 "ë")
        let prefix_text = "测试编码".repeat(1024); // 8192 bytes in GB18030
        let full_text = format!("{}毛\n", prefix_text);
        let (encoded, _, _) = encoding_rs::GB18030.encode(&full_text);
        let split_at = encoded.len() - 2; // split right between 0xC3 and 0xAB!
        let mut dec = StreamTextDecoder::new();
        let mut out = String::new();
        out.push_str(&dec.push(&encoded[..split_at]));
        out.push_str(&dec.push(&encoded[split_at..]));
        out.push_str(&dec.finish());
        assert_eq!(out, full_text);

        // 4-byte GB18030 supplementary plane character ("😀") split across 8192 boundary
        let emoji_line = format!("{}😀\n", "B".repeat(8191));
        let (emoji_gb, _, _) = encoding_rs::GB18030.encode(&emoji_line);
        for cut in [8191usize, 8192, 8193, 8194] {
            let mut dec = StreamTextDecoder::new();
            let mut out = String::new();
            out.push_str(&dec.push(&emoji_gb[..cut]));
            out.push_str(&dec.push(&emoji_gb[cut..]));
            out.push_str(&dec.finish());
            assert_eq!(out, emoji_line, "4-byte GB18030 boundary mismatch at cut={}", cut);
        }
    }
}
