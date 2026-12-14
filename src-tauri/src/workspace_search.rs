use crate::server::AppState;
use crate::wsl;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::{Instant, UNIX_EPOCH};

const MAX_TEXT_FILE_BYTES: u64 = 1024 * 1024;
const MAX_ENDPOINT_FILE_BYTES: u64 = 512 * 1024;
const MAX_WALK_DEPTH: usize = 24;
const MAX_SCANNED_FILES_CONTENT: usize = 30_000;
const MAX_SCANNED_FILES_NAMES: usize = 100_000;
const MAX_MATCHES_PER_FILE: usize = 40;
const DEFAULT_MAX_RESULTS: usize = 200;
const MAX_ALLOWED_RESULTS: usize = 500;
const MAX_LINE_PREVIEW_CHARS: usize = 240;

const IGNORED_DIRS: &[&str] = &[
    "node_modules",
    ".git",
    "target",
    "dist",
    "dist-server",
    "build",
    ".next",
    ".nuxt",
    ".gradle",
    ".idea",
    ".vscode",
    "__pycache__",
    ".venv",
    "venv",
    "release",
    "release-tauri",
    ".cache",
    "coverage",
    "out",
    ".mvn",
    "vendor",
    ".turbo",
];

const SKIP_BINARY_EXTS: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "icns",
    "zip", "gz", "tar", "tgz", "7z", "rar", "jar", "war", "ear", "class",
    "exe", "dll", "so", "dylib", "bin", "o", "a", "lib", "pdb",
    "woff", "woff2", "ttf", "otf", "eot",
    "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx",
    "mp4", "mp3", "wav", "avi", "mov", "mkv", "webm", "wasm", "pyc", "pyo",
    "db", "sqlite", "sqlite3", "map",
];

const ENDPOINT_SOURCE_EXTS: &[&str] = &[
    "java", "kt", "kts",
    "ts", "tsx", "js", "jsx", "mjs", "cjs", "vue",
    "py", "go", "rs", "php", "cs", "rb",
];

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSearchRequest {
    pub mode: Option<String>,
    pub query: Option<String>,
    pub service_ids: Option<Vec<String>>,
    pub case_sensitive: Option<bool>,
    pub whole_word: Option<bool>,
    pub regex: Option<bool>,
    pub file_mask: Option<String>,
    pub include_ignored: Option<bool>,
    pub http_method: Option<String>,
    pub max_results: Option<usize>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSearchMatch {
    pub service_id: String,
    pub service_name: String,
    pub path: String,
    pub file_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub column: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub match_length: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub http_method: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub endpoint_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub endpoint_kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub framework: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mtime_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub score: Option<i32>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSearchResponse {
    pub mode: String,
    pub query: String,
    pub matches: Vec<WorkspaceSearchMatch>,
    pub truncated: bool,
    pub scanned_files: usize,
    pub scanned_services: usize,
    pub duration_ms: u64,
}

#[derive(Debug, Clone)]
pub struct SearchTarget {
    pub service_id: String,
    pub service_name: String,
    pub root: PathBuf,
}

struct MaskEntry {
    regex: Regex,
    match_path: bool,
}

struct CompiledMask {
    include: Vec<MaskEntry>,
    exclude: Vec<MaskEntry>,
}

struct WalkState {
    scanned_files: usize,
    truncated: bool,
}

fn err_resp(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(json!({ "error": msg.into() }))).into_response()
}

fn mtime_to_ms(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn file_ext_lower(file_name: &str) -> String {
    Path::new(file_name)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default()
}

fn is_ignored_dir(name: &str) -> bool {
    IGNORED_DIRS.iter().any(|d| d.eq_ignore_ascii_case(name))
}

fn is_binary_ext(ext: &str) -> bool {
    !ext.is_empty() && SKIP_BINARY_EXTS.iter().any(|e| *e == ext)
}

fn is_endpoint_ext(ext: &str) -> bool {
    !ext.is_empty() && ENDPOINT_SOURCE_EXTS.iter().any(|e| *e == ext)
}

fn is_path_within(root: &Path, candidate: &Path) -> bool {
    #[cfg(windows)]
    {
        let r = root.to_string_lossy().to_ascii_lowercase();
        let c = candidate.to_string_lossy().to_ascii_lowercase();
        if c == r {
            return true;
        }
        let prefix = if r.ends_with('\\') {
            r
        } else {
            format!("{}\\", r)
        };
        c.starts_with(&prefix)
    }
    #[cfg(not(windows))]
    {
        candidate.starts_with(root)
    }
}

fn canonical_key(p: &Path) -> String {
    #[cfg(windows)]
    {
        p.to_string_lossy().to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        p.to_string_lossy().to_string()
    }
}

fn glob_to_regex(glob: &str) -> Option<Regex> {
    let chars: Vec<char> = glob.chars().collect();
    let mut out = String::from("(?i)^");
    let mut i = 0usize;
    while i < chars.len() {
        let ch = chars[i];
        if ch == '*' {
            if i + 1 < chars.len() && chars[i + 1] == '*' {
                out.push_str(".*");
                i += 2;
                continue;
            }
            out.push_str("[^/]*");
        } else if ch == '?' {
            out.push_str("[^/]");
        } else {
            let mut buf = [0u8; 4];
            let s = ch.encode_utf8(&mut buf);
            out.push_str(&regex::escape(s));
        }
        i += 1;
    }
    out.push('$');
    Regex::new(&out).ok()
}

fn compile_file_mask(raw_mask: Option<&str>) -> Option<CompiledMask> {
    let trimmed = raw_mask.unwrap_or("").trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut include = Vec::new();
    let mut exclude = Vec::new();
    for tok in trimmed.split(|c: char| c == ',' || c == ';' || c.is_whitespace()) {
        let tok = tok.trim();
        if tok.is_empty() {
            continue;
        }
        let (is_exclude, rest) = if let Some(stripped) = tok.strip_prefix('!') {
            (true, stripped)
        } else {
            (false, tok)
        };
        let pattern = rest.replace('\\', "/");
        let pattern = pattern.trim();
        if pattern.is_empty() {
            continue;
        }
        if let Some(re) = glob_to_regex(pattern) {
            let entry = MaskEntry {
                regex: re,
                match_path: pattern.contains('/'),
            };
            if is_exclude {
                exclude.push(entry);
            } else {
                include.push(entry);
            }
        }
    }
    if include.is_empty() && exclude.is_empty() {
        None
    } else {
        Some(CompiledMask { include, exclude })
    }
}

fn matches_file_mask(mask: Option<&CompiledMask>, file_name: &str, rel_path: &str) -> bool {
    let Some(m) = mask else {
        return true;
    };
    for ex in &m.exclude {
        let target = if ex.match_path { rel_path } else { file_name };
        if ex.regex.is_match(target) {
            return false;
        }
    }
    if m.include.is_empty() {
        return true;
    }
    for inc in &m.include {
        let target = if inc.match_path { rel_path } else { file_name };
        if inc.regex.is_match(target) {
            return true;
        }
    }
    false
}

fn read_text_file_safe(full_path: &Path, max_bytes: u64) -> Option<String> {
    let meta = fs::metadata(full_path).ok()?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > max_bytes {
        return None;
    }
    let bytes = fs::read(full_path).ok()?;
    let probe_len = bytes.len().min(4096);
    if bytes[..probe_len].contains(&0u8) {
        return None;
    }
    match std::str::from_utf8(&bytes) {
        Ok(s) => Some(s.to_string()),
        Err(_) => {
            let (cow, _, _) = encoding_rs::GB18030.decode(&bytes);
            Some(cow.into_owned())
        }
    }
}

fn is_word_char(ch: Option<char>) -> bool {
    matches!(ch, Some(c) if c.is_ascii_alphanumeric() || c == '_')
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    let mut out = String::new();
    for (idx, ch) in s.chars().enumerate() {
        if idx >= max_chars {
            break;
        }
        out.push(ch);
    }
    out
}

fn build_line_preview(raw_line: &str, match_start_byte: usize, match_end_byte: usize) -> (String, usize, usize) {
    let clean = raw_line.strip_suffix('\r').unwrap_or(raw_line);
    let safe_start = match_start_byte.min(clean.len());
    let safe_end = match_end_byte.min(clean.len()).max(safe_start);

    // Strip leading spaces/tabs up to safe_start
    let mut leading_bytes = 0usize;
    for (byte_idx, ch) in clean.char_indices() {
        if byte_idx >= safe_start {
            break;
        }
        if ch == ' ' || ch == '\t' {
            leading_bytes = byte_idx + ch.len_utf8();
        } else {
            break;
        }
    }
    let trimmed = &clean[leading_bytes..];
    let rel_start_byte = safe_start.saturating_sub(leading_bytes);
    let rel_end_byte = safe_end.saturating_sub(leading_bytes);
    let match_utf16_len = trimmed[rel_start_byte..rel_end_byte].encode_utf16().count();

    let total_chars = trimmed.chars().count();
    if total_chars <= MAX_LINE_PREVIEW_CHARS {
        let col_utf16 = trimmed[..rel_start_byte].encode_utf16().count() + 1;
        return (trimmed.to_string(), col_utf16, match_utf16_len);
    }

    let char_offsets: Vec<usize> = trimmed.char_indices().map(|(i, _)| i).collect();
    let rel_start_char = trimmed[..rel_start_byte].chars().count();
    let rel_match_chars = trimmed[rel_start_byte..rel_end_byte].chars().count();
    let half = (MAX_LINE_PREVIEW_CHARS.saturating_sub(rel_match_chars.min(80))) / 2;
    let mut win_start = rel_start_char.saturating_sub(half);
    let win_end = (win_start + MAX_LINE_PREVIEW_CHARS).min(total_chars);
    if win_end.saturating_sub(win_start) < MAX_LINE_PREVIEW_CHARS {
        win_start = win_end.saturating_sub(MAX_LINE_PREVIEW_CHARS);
    }

    let start_byte = char_offsets.get(win_start).copied().unwrap_or(0);
    let end_byte = if win_end < char_offsets.len() {
        char_offsets[win_end]
    } else {
        trimmed.len()
    };
    let slice = &trimmed[start_byte..end_byte];
    let has_prefix = win_start > 0;
    let has_suffix = win_end < total_chars;

    let mut preview = String::with_capacity(slice.len() + 6);
    if has_prefix {
        preview.push('…');
    }
    preview.push_str(slice);
    if has_suffix {
        preview.push('…');
    }

    let offset_in_slice = rel_start_byte.saturating_sub(start_byte).min(slice.len());
    let prefix_utf16 = if has_prefix { 1 } else { 0 };
    let col_utf16 = slice[..offset_in_slice].encode_utf16().count() + prefix_utf16 + 1;
    (preview, col_utf16, match_utf16_len)
}

fn walk_workspace_files<F>(
    root: &Path,
    include_ignored: bool,
    max_files: usize,
    state: &mut WalkState,
    mut on_file: F,
) where
    F: FnMut(&Path, &str, &str, &fs::Metadata) -> bool,
{
    if !root.exists() || !root.is_dir() {
        return;
    }
    let Ok(canonical_root) = fs::canonicalize(root) else {
        return;
    };
    let mut visited_dirs: HashSet<String> = HashSet::new();
    visited_dirs.insert(canonical_key(&canonical_root));

    let mut stack: Vec<(PathBuf, String, usize)> = vec![(canonical_root.clone(), String::new(), 0)];
    while let Some((dir, rel_prefix, depth)) = stack.pop() {
        if depth > MAX_WALK_DEPTH {
            continue;
        }
        let Ok(read_dir) = fs::read_dir(&dir) else {
            continue;
        };
        let mut entries: Vec<(String, PathBuf, fs::FileType)> = Vec::new();
        for entry in read_dir.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.is_empty() {
                continue;
            }
            if let Ok(ft) = entry.file_type() {
                entries.push((name, entry.path(), ft));
            }
        }
        entries.sort_by(|a, b| b.0.to_ascii_lowercase().cmp(&a.0.to_ascii_lowercase()));

        for (name, full_path, ft) in entries {
            if state.scanned_files >= max_files {
                state.truncated = true;
                return;
            }
            let resolved_path = if ft.is_symlink() {
                let Ok(real) = fs::canonicalize(&full_path) else {
                    continue;
                };
                if !is_path_within(&canonical_root, &real) {
                    continue;
                }
                real
            } else {
                full_path
            };
            let Ok(meta) = fs::metadata(&resolved_path) else {
                continue;
            };
            let rel_path = if rel_prefix.is_empty() {
                name.clone()
            } else {
                format!("{}/{}", rel_prefix, name)
            };
            if meta.is_dir() {
                if !include_ignored && is_ignored_dir(&name) {
                    continue;
                }
                let key = canonical_key(&resolved_path);
                if !visited_dirs.insert(key) {
                    continue;
                }
                stack.push((resolved_path, rel_path, depth + 1));
            } else if meta.is_file() {
                state.scanned_files += 1;
                if !on_file(&resolved_path, &rel_path, &name, &meta) {
                    return;
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Endpoint Extraction & Smart Matching
// ---------------------------------------------------------------------------

struct ExtractedEndpoint {
    http_method: String,
    endpoint_path: String,
    line: usize,
    line_text: String,
    endpoint_kind: &'static str,
    framework: &'static str,
}

fn re_scheme_host() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)^https?://[^/?#]+").unwrap())
}

fn re_template_param() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\$\{[^}]+\}").unwrap())
}

fn re_multi_slash() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"/{2,}").unwrap())
}

pub fn normalize_endpoint_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return "/".into();
    }
    let no_host = re_scheme_host().replace(trimmed, "");
    let before_q = no_host.split(['?', '#']).next().unwrap_or("");
    let no_tpl = re_template_param().replace_all(before_q, "{param}");
    let collapsed = re_multi_slash().replace_all(&no_tpl, "/");
    let mut out = if collapsed.starts_with('/') {
        collapsed.into_owned()
    } else {
        format!("/{}", collapsed)
    };
    if out.len() > 1 && out.ends_with('/') {
        out.pop();
    }
    out
}

pub fn join_route_paths(prefix: &str, sub: &str) -> String {
    let p = prefix.trim();
    let s = sub.trim();
    if p.is_empty() && s.is_empty() {
        return "/".into();
    }
    if p.is_empty() {
        return normalize_endpoint_path(s);
    }
    if s.is_empty() || s == "/" {
        return normalize_endpoint_path(p);
    }
    let p_clean = p.trim_end_matches('/');
    let s_clean = s.trim_start_matches('/');
    normalize_endpoint_path(&format!("{}/{}", p_clean, s_clean))
}

fn is_param_segment(seg: &str) -> bool {
    if seg.is_empty() {
        return false;
    }
    if (seg.starts_with('{') && seg.ends_with('}')) || (seg.starts_with('<') && seg.ends_with('>')) {
        return true;
    }
    if seg.starts_with(':') && seg.len() > 1 {
        return true;
    }
    seg == "*" || seg == "**"
}

fn segments_match(pattern_segs: &[&str], query_segs: &[&str]) -> bool {
    if pattern_segs.len() != query_segs.len() {
        return false;
    }
    for (p, q) in pattern_segs.iter().zip(query_segs.iter()) {
        if p.eq_ignore_ascii_case(q) {
            continue;
        }
        if is_param_segment(p) || is_param_segment(q) {
            continue;
        }
        return false;
    }
    true
}

fn collect_balanced_call(lines: &[&str], start_idx: usize, max_lines: usize) -> String {
    let mut buf = lines[start_idx].to_string();
    let mut depth: i32 = 0;
    let mut seen_open = false;
    let end = (start_idx + max_lines).min(lines.len());
    for i in start_idx..end {
        let chunk = lines[i];
        if i > start_idx {
            buf.push(' ');
            buf.push_str(chunk.trim());
        }
        for ch in chunk.chars() {
            if ch == '(' {
                depth += 1;
                seen_open = true;
            } else if ch == ')' {
                depth -= 1;
            }
        }
        if seen_open && depth <= 0 {
            break;
        }
    }
    buf
}

fn extract_quoted_strings(s: &str) -> Vec<String> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r#""([^"]*)""#).unwrap());
    re.captures_iter(s)
        .filter_map(|c| c.get(1).map(|m| m.as_str().to_string()))
        .collect()
}

fn extract_spring_paths_from_args(args_text: &str) -> Vec<String> {
    static RE_ATTR: OnceLock<Regex> = OnceLock::new();
    let re_attr = RE_ATTR.get_or_init(|| {
        Regex::new(r#"(?:value|path)\s*=\s*(\{[^}]*\}|"[^"]*")"#).unwrap()
    });
    let trimmed = args_text.trim();
    if trimmed.is_empty() {
        return vec![String::new()];
    }
    if let Some(cap) = re_attr.captures(trimmed) {
        let items = extract_quoted_strings(cap.get(1).map(|m| m.as_str()).unwrap_or(""));
        return if items.is_empty() { vec![String::new()] } else { items };
    }
    if trimmed.starts_with('"') || trimmed.starts_with('{') {
        let first_arg = if trimmed.starts_with('{') {
            match trimmed.find('}') {
                Some(idx) => &trimmed[..=idx],
                None => trimmed,
            }
        } else {
            static RE_FIRST: OnceLock<Regex> = OnceLock::new();
            let re_first = RE_FIRST.get_or_init(|| Regex::new(r#"^"[^"]*""#).unwrap());
            re_first.find(trimmed).map(|m| m.as_str()).unwrap_or("")
        };
        let items = extract_quoted_strings(first_arg);
        return if items.is_empty() { vec![String::new()] } else { items };
    }
    vec![String::new()]
}

fn extract_spring_request_method(args_text: &str) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r"RequestMethod\.(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)").unwrap()
    });
    let methods: Vec<String> = re
        .captures_iter(args_text)
        .filter_map(|c| c.get(1).map(|m| m.as_str().to_string()))
        .collect();
    if methods.is_empty() {
        "ANY".into()
    } else {
        methods.join("|")
    }
}

fn extract_java_kotlin_endpoints(content: &str) -> Vec<ExtractedEndpoint> {
    static RE_JAX: OnceLock<Regex> = OnceLock::new();
    static RE_ANNO: OnceLock<Regex> = OnceLock::new();
    static RE_FEIGN: OnceLock<Regex> = OnceLock::new();
    let re_jax = RE_JAX.get_or_init(|| Regex::new(r"^@(GET|POST|PUT|DELETE|PATCH)\b").unwrap());
    let re_anno = RE_ANNO.get_or_init(|| {
        Regex::new(
            r"^@(RequestMapping|GetMapping|PostMapping|PutMapping|DeleteMapping|PatchMapping|Path|FeignClient)\b",
        )
        .unwrap()
    });
    let re_feign = RE_FEIGN.get_or_init(|| Regex::new(r#"path\s*=\s*"([^"]*)""#).unwrap());

    let lines: Vec<&str> = content.split('\n').collect();
    let mut results = Vec::new();
    let mut brace_depth: usize = 0;
    let mut class_prefixes: Vec<String> = vec![String::new()];
    let mut pending_class_prefixes: Option<Vec<String>> = None;
    let mut pending_jax_method: Option<String> = None;

    for (i, raw_line) in lines.iter().enumerate() {
        let clean = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        let trimmed = clean.trim();
        if trimmed.is_empty()
            || trimmed.starts_with("//")
            || trimmed.starts_with('*')
            || trimmed.starts_with("/*")
        {
            continue;
        }

        if let Some(cap) = re_jax.captures(trimmed) {
            pending_jax_method = cap.get(1).map(|m| m.as_str().to_string());
        }

        if let Some(cap) = re_anno.captures(trimmed) {
            let anno = cap.get(1).map(|m| m.as_str()).unwrap_or("");
            let full_call = if trimmed.contains('(') {
                collect_balanced_call(&lines, i, 6)
            } else {
                trimmed.to_string()
            };
            let args = match (full_call.find('('), full_call.rfind(')')) {
                (Some(open), Some(close)) if close > open => &full_call[open + 1..close],
                _ => "",
            };

            if anno == "FeignClient" {
                if let Some(fc) = re_feign.captures(args) {
                    if let Some(p) = fc.get(1) {
                        pending_class_prefixes = Some(vec![p.as_str().to_string()]);
                    }
                }
            } else if brace_depth == 0 {
                if anno == "RequestMapping" || anno == "Path" {
                    pending_class_prefixes = Some(extract_spring_paths_from_args(args));
                }
            } else {
                let sub_paths = extract_spring_paths_from_args(args);
                let mut framework = "Spring";
                let http_method = match anno {
                    "GetMapping" => "GET".to_string(),
                    "PostMapping" => "POST".to_string(),
                    "PutMapping" => "PUT".to_string(),
                    "DeleteMapping" => "DELETE".to_string(),
                    "PatchMapping" => "PATCH".to_string(),
                    "RequestMapping" => extract_spring_request_method(args),
                    "Path" => {
                        framework = "JAX-RS";
                        pending_jax_method.take().unwrap_or_else(|| "ANY".to_string())
                    }
                    _ => "ANY".to_string(),
                };
                for pref in &class_prefixes {
                    for sub in &sub_paths {
                        results.push(ExtractedEndpoint {
                            http_method: http_method.clone(),
                            endpoint_path: join_route_paths(pref, sub),
                            line: i + 1,
                            line_text: truncate_chars(trimmed, MAX_LINE_PREVIEW_CHARS),
                            endpoint_kind: "definition",
                            framework,
                        });
                    }
                }
            }
        }

        let prev_depth = brace_depth;
        for ch in clean.chars() {
            if ch == '{' {
                brace_depth += 1;
            } else if ch == '}' {
                brace_depth = brace_depth.saturating_sub(1);
            }
        }
        if prev_depth == 0 && brace_depth > 0 {
            class_prefixes = pending_class_prefixes
                .take()
                .unwrap_or_else(|| vec![String::new()]);
        } else if brace_depth == 0 && prev_depth > 0 {
            class_prefixes = vec![String::new()];
        }
    }
    results
}

fn extract_js_ts_endpoints(content: &str) -> Vec<ExtractedEndpoint> {
    static RE_CTRL: OnceLock<Regex> = OnceLock::new();
    static RE_NEST_M: OnceLock<Regex> = OnceLock::new();
    static RE_CALL: OnceLock<Regex> = OnceLock::new();
    static RE_FETCH: OnceLock<Regex> = OnceLock::new();
    static RE_URL_PROP: OnceLock<Regex> = OnceLock::new();
    static RE_METHOD_HINT: OnceLock<Regex> = OnceLock::new();
    static RE_CLIENT_RCV: OnceLock<Regex> = OnceLock::new();
    static RE_SERVER_RCV: OnceLock<Regex> = OnceLock::new();

    let re_ctrl = RE_CTRL.get_or_init(|| {
        Regex::new(r#"^@Controller\s*\(\s*(?:['"`]([^'"`]*)['"`])?"#).unwrap()
    });
    let re_nest_m = RE_NEST_M.get_or_init(|| {
        Regex::new(r#"^@(Get|Post|Put|Delete|Patch|All)\s*\(\s*(?:['"`]([^'"`]*)['"`])?\s*\)"#)
            .unwrap()
    });
    let re_call = RE_CALL.get_or_init(|| {
        Regex::new(
            r#"(?i)\b([A-Za-z_$][\w$]*)\.(get|post|put|delete|patch|all|use|route|request)\s*(?:<[^>]*>)?\s*\(\s*['"`]((?:/|https?://)[^'"`\s]+)['"`]"#,
        )
        .unwrap()
    });
    let re_fetch = RE_FETCH.get_or_init(|| {
        Regex::new(r#"\bfetch\s*\(\s*['"`]((?:/|https?://)[^'"`\s]+)['"`]"#).unwrap()
    });
    let re_url_prop = RE_URL_PROP.get_or_init(|| {
        Regex::new(r#"\burl\s*:\s*['"`](/[^'"`\s]+)['"`]"#).unwrap()
    });
    let re_method_hint = RE_METHOD_HINT.get_or_init(|| {
        Regex::new(r#"(?i)\bmethod\s*:\s*['"`](GET|POST|PUT|DELETE|PATCH)['"`]"#).unwrap()
    });
    let re_client_rcv = RE_CLIENT_RCV.get_or_init(|| {
        Regex::new(r"(?i)^(axios|http|https|request|req|client|apiClient|httpClient|\$http|\$axios|ky|got|umi|fetchClient)$").unwrap()
    });
    let re_server_rcv = RE_SERVER_RCV.get_or_init(|| {
        Regex::new(r"(?i)^(app|router|server|fastify|koa|hono|express|r|api|routes|v1|v2|subRouter)$").unwrap()
    });

    let mut results = Vec::new();
    let mut brace_depth: usize = 0;
    let mut nest_prefix = String::new();
    let mut pending_nest_prefix: Option<String> = None;

    for (i, raw_line) in content.split('\n').enumerate() {
        let clean = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        let trimmed = clean.trim();
        if trimmed.is_empty()
            || trimmed.starts_with("//")
            || trimmed.starts_with('*')
            || trimmed.starts_with("/*")
        {
            continue;
        }

        if brace_depth == 0 {
            if let Some(cap) = re_ctrl.captures(trimmed) {
                pending_nest_prefix = Some(
                    cap.get(1)
                        .map(|m| m.as_str().to_string())
                        .unwrap_or_default(),
                );
            }
        } else if let Some(cap) = re_nest_m.captures(trimmed) {
            let m = cap.get(1).map(|m| m.as_str()).unwrap_or("").to_ascii_uppercase();
            let sub = cap.get(2).map(|m| m.as_str()).unwrap_or("");
            results.push(ExtractedEndpoint {
                http_method: if m == "ALL" { "ANY".into() } else { m },
                endpoint_path: join_route_paths(&nest_prefix, sub),
                line: i + 1,
                line_text: truncate_chars(trimmed, MAX_LINE_PREVIEW_CHARS),
                endpoint_kind: "definition",
                framework: "NestJS",
            });
        }

        for cap in re_call.captures_iter(clean) {
            let receiver = cap.get(1).map(|m| m.as_str()).unwrap_or("");
            let verb_raw = cap
                .get(2)
                .map(|m| m.as_str().to_ascii_lowercase())
                .unwrap_or_default();
            let raw_path = cap.get(3).map(|m| m.as_str()).unwrap_or("");
            let recv_lower = receiver.to_ascii_lowercase();
            let is_client = re_client_rcv.is_match(receiver)
                || ((recv_lower.contains("client")
                    || recv_lower.contains("http")
                    || recv_lower.contains("axios")
                    || recv_lower.contains("request"))
                    && !re_server_rcv.is_match(receiver));
            let method = match verb_raw.as_str() {
                "all" | "request" | "route" => "ANY".to_string(),
                "use" => {
                    if is_client {
                        continue;
                    }
                    "USE".to_string()
                }
                other => other.to_ascii_uppercase(),
            };
            results.push(ExtractedEndpoint {
                http_method: method,
                endpoint_path: normalize_endpoint_path(raw_path),
                line: i + 1,
                line_text: truncate_chars(trimmed, MAX_LINE_PREVIEW_CHARS),
                endpoint_kind: if is_client { "client" } else { "definition" },
                framework: if is_client { "HTTP Client" } else { "Express/Router" },
            });
        }

        if let Some(cap) = re_fetch.captures(clean) {
            let raw_path = cap.get(1).map(|m| m.as_str()).unwrap_or("");
            let method = re_method_hint
                .captures(clean)
                .and_then(|c| c.get(1))
                .map(|m| m.as_str().to_ascii_uppercase())
                .unwrap_or_else(|| "GET".into());
            results.push(ExtractedEndpoint {
                http_method: method,
                endpoint_path: normalize_endpoint_path(raw_path),
                line: i + 1,
                line_text: truncate_chars(trimmed, MAX_LINE_PREVIEW_CHARS),
                endpoint_kind: "client",
                framework: "Fetch",
            });
        }

        if let Some(cap) = re_url_prop.captures(clean) {
            let raw_path = cap.get(1).map(|m| m.as_str()).unwrap_or("");
            let method = re_method_hint
                .captures(clean)
                .and_then(|c| c.get(1))
                .map(|m| m.as_str().to_ascii_uppercase())
                .unwrap_or_else(|| "ANY".into());
            results.push(ExtractedEndpoint {
                http_method: method,
                endpoint_path: normalize_endpoint_path(raw_path),
                line: i + 1,
                line_text: truncate_chars(trimmed, MAX_LINE_PREVIEW_CHARS),
                endpoint_kind: "client",
                framework: "HTTP Client",
            });
        }

        let prev_depth = brace_depth;
        for ch in clean.chars() {
            if ch == '{' {
                brace_depth += 1;
            } else if ch == '}' {
                brace_depth = brace_depth.saturating_sub(1);
            }
        }
        if prev_depth == 0 && brace_depth > 0 {
            nest_prefix = pending_nest_prefix.take().unwrap_or_default();
        } else if brace_depth == 0 && prev_depth > 0 {
            nest_prefix.clear();
        }
    }
    results
}

fn extract_python_endpoints(content: &str) -> Vec<ExtractedEndpoint> {
    static RE_ROUTER: OnceLock<Regex> = OnceLock::new();
    static RE_DEC: OnceLock<Regex> = OnceLock::new();
    static RE_METHODS: OnceLock<Regex> = OnceLock::new();
    static RE_DJANGO: OnceLock<Regex> = OnceLock::new();

    let re_router = RE_ROUTER.get_or_init(|| {
        Regex::new(r#"(?:APIRouter|Blueprint)\s*\([^)]*(?:prefix|url_prefix)\s*=\s*['"]([^'"]+)['"]"#).unwrap()
    });
    let re_dec = RE_DEC.get_or_init(|| {
        Regex::new(r#"(?i)^@\w+\.(get|post|put|delete|patch|route)\s*\(\s*['"]([^'"]+)['"]"#).unwrap()
    });
    let re_methods = RE_METHODS.get_or_init(|| {
        Regex::new(r#"(?i)['"](GET|POST|PUT|DELETE|PATCH)['"]"#).unwrap()
    });
    let re_django = RE_DJANGO.get_or_init(|| {
        Regex::new(r#"\b(?:path|re_path)\s*\(\s*r?['"]([^'"]+)['"]"#).unwrap()
    });

    let mut results = Vec::new();
    let mut file_prefix = String::new();

    for (i, raw_line) in content.split('\n').enumerate() {
        let trimmed = raw_line.strip_suffix('\r').unwrap_or(raw_line).trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some(cap) = re_router.captures(trimmed) {
            if let Some(p) = cap.get(1) {
                file_prefix = p.as_str().to_string();
            }
        }
        if let Some(cap) = re_dec.captures(trimmed) {
            let verb = cap
                .get(1)
                .map(|m| m.as_str().to_ascii_lowercase())
                .unwrap_or_default();
            let sub = cap.get(2).map(|m| m.as_str()).unwrap_or("");
            let method = if verb == "route" {
                let ms: Vec<String> = re_methods
                    .captures_iter(trimmed)
                    .filter_map(|c| c.get(1).map(|m| m.as_str().to_ascii_uppercase()))
                    .collect();
                if ms.is_empty() {
                    "ANY".into()
                } else {
                    ms.join("|")
                }
            } else {
                verb.to_ascii_uppercase()
            };
            results.push(ExtractedEndpoint {
                http_method: method,
                endpoint_path: join_route_paths(&file_prefix, sub),
                line: i + 1,
                line_text: truncate_chars(trimmed, MAX_LINE_PREVIEW_CHARS),
                endpoint_kind: "definition",
                framework: "FastAPI/Flask",
            });
        }
        if let Some(cap) = re_django.captures(trimmed) {
            let raw_p = cap.get(1).map(|m| m.as_str()).unwrap_or("");
            if raw_p.contains('/') {
                results.push(ExtractedEndpoint {
                    http_method: "ANY".into(),
                    endpoint_path: normalize_endpoint_path(raw_p),
                    line: i + 1,
                    line_text: truncate_chars(trimmed, MAX_LINE_PREVIEW_CHARS),
                    endpoint_kind: "definition",
                    framework: "Django",
                });
            }
        }
    }
    results
}

fn extract_go_endpoints(content: &str) -> Vec<ExtractedEndpoint> {
    static RE_GRP: OnceLock<Regex> = OnceLock::new();
    static RE_ROUTE: OnceLock<Regex> = OnceLock::new();
    static RE_STD: OnceLock<Regex> = OnceLock::new();

    let re_grp = RE_GRP.get_or_init(|| {
        Regex::new(r#"^(\w+)\s*:?=\s*(\w+)\.Group\(\s*"([^"]+)""#).unwrap()
    });
    let re_route = RE_ROUTE.get_or_init(|| {
        Regex::new(r#"\b(\w+)\.(GET|POST|PUT|DELETE|PATCH|Any|Handle)\s*\(\s*"([^"]+)""#).unwrap()
    });
    let re_std = RE_STD.get_or_init(|| Regex::new(r#"\bHandleFunc\s*\(\s*"([^"]+)""#).unwrap());

    let mut results = Vec::new();
    let mut groups: HashMap<String, String> = HashMap::new();

    for (i, raw_line) in content.split('\n').enumerate() {
        let trimmed = raw_line.strip_suffix('\r').unwrap_or(raw_line).trim();
        if trimmed.is_empty() || trimmed.starts_with("//") {
            continue;
        }
        if let Some(cap) = re_grp.captures(trimmed) {
            let var = cap.get(1).map(|m| m.as_str()).unwrap_or("");
            let parent = cap.get(2).map(|m| m.as_str()).unwrap_or("");
            let pref = cap.get(3).map(|m| m.as_str()).unwrap_or("");
            let parent_prefix = groups.get(parent).cloned().unwrap_or_default();
            groups.insert(var.to_string(), join_route_paths(&parent_prefix, pref));
        }
        if let Some(cap) = re_route.captures(trimmed) {
            let var = cap.get(1).map(|m| m.as_str()).unwrap_or("");
            let verb = cap.get(2).map(|m| m.as_str()).unwrap_or("");
            let sub = cap.get(3).map(|m| m.as_str()).unwrap_or("");
            let pref = groups.get(var).map(|s| s.as_str()).unwrap_or("");
            let method = if verb == "Any" || verb == "Handle" {
                "ANY".into()
            } else {
                verb.to_ascii_uppercase()
            };
            results.push(ExtractedEndpoint {
                http_method: method,
                endpoint_path: join_route_paths(pref, sub),
                line: i + 1,
                line_text: truncate_chars(trimmed, MAX_LINE_PREVIEW_CHARS),
                endpoint_kind: "definition",
                framework: "Go/Gin",
            });
        }
        if let Some(cap) = re_std.captures(trimmed) {
            let raw_p = cap.get(1).map(|m| m.as_str()).unwrap_or("");
            results.push(ExtractedEndpoint {
                http_method: "ANY".into(),
                endpoint_path: normalize_endpoint_path(raw_p),
                line: i + 1,
                line_text: truncate_chars(trimmed, MAX_LINE_PREVIEW_CHARS),
                endpoint_kind: "definition",
                framework: "Go/net/http",
            });
        }
    }
    results
}

fn extract_rust_endpoints(content: &str) -> Vec<ExtractedEndpoint> {
    static RE_ATTR: OnceLock<Regex> = OnceLock::new();
    static RE_AXUM_PATH: OnceLock<Regex> = OnceLock::new();
    static RE_AXUM_M: OnceLock<Regex> = OnceLock::new();

    let re_attr = RE_ATTR.get_or_init(|| {
        Regex::new(r#"(?i)^#\[(get|post|put|delete|patch)\s*\(\s*"([^"]+)""#).unwrap()
    });
    let re_axum_path = RE_AXUM_PATH.get_or_init(|| Regex::new(r#"\.route\(\s*"([^"]+)""#).unwrap());
    let re_axum_m = RE_AXUM_M.get_or_init(|| Regex::new(r"\b(get|post|put|delete|patch)\s*\(").unwrap());

    let lines: Vec<&str> = content.split('\n').collect();
    let mut results = Vec::new();

    for (i, raw_line) in lines.iter().enumerate() {
        let trimmed = raw_line.strip_suffix('\r').unwrap_or(raw_line).trim();
        if trimmed.is_empty() || trimmed.starts_with("//") {
            continue;
        }
        if let Some(cap) = re_attr.captures(trimmed) {
            let method = cap
                .get(1)
                .map(|m| m.as_str().to_ascii_uppercase())
                .unwrap_or_else(|| "ANY".into());
            let raw_p = cap.get(2).map(|m| m.as_str()).unwrap_or("");
            results.push(ExtractedEndpoint {
                http_method: method,
                endpoint_path: normalize_endpoint_path(raw_p),
                line: i + 1,
                line_text: truncate_chars(trimmed, MAX_LINE_PREVIEW_CHARS),
                endpoint_kind: "definition",
                framework: "Actix/Rocket",
            });
            continue;
        }
        if trimmed.contains(".route(") {
            let call = collect_balanced_call(&lines, i, 5);
            if let Some(cap) = re_axum_path.captures(&call) {
                let ep_path = normalize_endpoint_path(cap.get(1).map(|m| m.as_str()).unwrap_or(""));
                let mut seen_methods = Vec::new();
                for mc in re_axum_m.captures_iter(&call) {
                    if let Some(m) = mc.get(1) {
                        let up = m.as_str().to_ascii_uppercase();
                        if !seen_methods.contains(&up) {
                            seen_methods.push(up);
                        }
                    }
                }
                if seen_methods.is_empty() {
                    results.push(ExtractedEndpoint {
                        http_method: "ANY".into(),
                        endpoint_path: ep_path,
                        line: i + 1,
                        line_text: truncate_chars(trimmed, MAX_LINE_PREVIEW_CHARS),
                        endpoint_kind: "definition",
                        framework: "Axum",
                    });
                } else {
                    for m in seen_methods {
                        results.push(ExtractedEndpoint {
                            http_method: m,
                            endpoint_path: ep_path.clone(),
                            line: i + 1,
                            line_text: truncate_chars(trimmed, MAX_LINE_PREVIEW_CHARS),
                            endpoint_kind: "definition",
                            framework: "Axum",
                        });
                    }
                }
            }
        }
    }
    results
}

fn extract_generic_endpoints(content: &str) -> Vec<ExtractedEndpoint> {
    static RE_GEN: OnceLock<Regex> = OnceLock::new();
    let re_gen = RE_GEN.get_or_init(|| {
        Regex::new(
            r#"(?i)(?:\[(?:Http(Get|Post|Put|Delete|Patch)|Route)\s*\(\s*"([^"]+)"|Route::(get|post|put|delete|patch)\s*\(\s*['"]([^'"]+)['"])"#,
        )
        .unwrap()
    });
    let mut results = Vec::new();
    for (i, raw_line) in content.split('\n').enumerate() {
        let trimmed = raw_line.strip_suffix('\r').unwrap_or(raw_line).trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(cap) = re_gen.captures(trimmed) {
            let method = cap
                .get(1)
                .or_else(|| cap.get(3))
                .map(|m| m.as_str().to_ascii_uppercase())
                .unwrap_or_else(|| "ANY".into());
            let raw_p = cap
                .get(2)
                .or_else(|| cap.get(4))
                .map(|m| m.as_str())
                .unwrap_or("");
            if !raw_p.is_empty() {
                results.push(ExtractedEndpoint {
                    http_method: method,
                    endpoint_path: normalize_endpoint_path(raw_p),
                    line: i + 1,
                    line_text: truncate_chars(trimmed, MAX_LINE_PREVIEW_CHARS),
                    endpoint_kind: "definition",
                    framework: "Web Route",
                });
            }
        }
    }
    results
}

fn extract_endpoints_from_source(file_name: &str, content: &str) -> Vec<ExtractedEndpoint> {
    match file_ext_lower(file_name).as_str() {
        "java" | "kt" | "kts" => extract_java_kotlin_endpoints(content),
        "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" | "vue" => extract_js_ts_endpoints(content),
        "py" => extract_python_endpoints(content),
        "go" => extract_go_endpoints(content),
        "rs" => extract_rust_endpoints(content),
        _ => extract_generic_endpoints(content),
    }
}

fn score_endpoint_match(
    ep: &ExtractedEndpoint,
    file_name: &str,
    rel_path: &str,
    query_raw: &str,
    method_filter: Option<&str>,
) -> Option<i32> {
    static RE_VERB_PREFIX: OnceLock<Regex> = OnceLock::new();
    let re_verb = RE_VERB_PREFIX
        .get_or_init(|| Regex::new(r"(?i)^(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\s+(.+)$").unwrap());

    let cleaned_filter = method_filter.unwrap_or("").trim().to_ascii_uppercase();
    let mut query = query_raw.trim().to_string();
    let mut inferred_method = String::new();

    if let Some(cap) = re_verb.captures(&query) {
        inferred_method = cap.get(1).map(|m| m.as_str().to_ascii_uppercase()).unwrap_or_default();
        query = cap.get(2).map(|m| m.as_str().trim().to_string()).unwrap_or_default();
    }

    let required_method = if !cleaned_filter.is_empty() && cleaned_filter != "ALL" {
        cleaned_filter
    } else {
        inferred_method
    };

    if !required_method.is_empty() {
        let has_method = ep
            .http_method
            .split('|')
            .any(|m| m.eq_ignore_ascii_case(&required_method));
        if !has_method && ep.http_method != "ANY" {
            return None;
        }
    }

    let kind_bonus = if ep.endpoint_kind == "definition" { 4 } else { 0 };
    let method_bonus = if !required_method.is_empty()
        && ep
            .http_method
            .split('|')
            .any(|m| m.eq_ignore_ascii_case(&required_method))
    {
        5
    } else {
        0
    };

    if query.is_empty() {
        return Some(50 + kind_bonus + method_bonus);
    }

    let norm_query = normalize_endpoint_path(&query).to_ascii_lowercase();
    let ep_lower = ep.endpoint_path.to_ascii_lowercase();

    if ep_lower == norm_query {
        return Some(100 + kind_bonus + method_bonus);
    }

    let query_segs: Vec<&str> = norm_query.split('/').filter(|s| !s.is_empty()).collect();
    let ep_segs: Vec<&str> = ep_lower.split('/').filter(|s| !s.is_empty()).collect();
    if !query_segs.is_empty() && !ep_segs.is_empty() {
        if segments_match(&ep_segs, &query_segs) {
            return Some(96 + kind_bonus + method_bonus);
        }
        if query_segs.len() > ep_segs.len() {
            let tail = &query_segs[query_segs.len() - ep_segs.len()..];
            if segments_match(&ep_segs, tail) {
                return Some(90 + kind_bonus + method_bonus);
            }
        }
        if ep_segs.len() > query_segs.len() {
            for start in (0..=ep_segs.len() - query_segs.len()).rev() {
                if segments_match(&ep_segs[start..start + query_segs.len()], &query_segs) {
                    let base = if start == ep_segs.len() - query_segs.len() { 88 } else { 84 };
                    return Some(base + kind_bonus + method_bonus);
                }
            }
        }
    }

    let raw_no_host = re_scheme_host().replace(&query, "");
    let raw_query_lower = raw_no_host
        .split(['?', '#'])
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    if !raw_query_lower.is_empty() && ep_lower.contains(&raw_query_lower) {
        let bonus = if ep_lower.ends_with(&raw_query_lower) {
            6
        } else if ep_lower.starts_with(&raw_query_lower) {
            4
        } else {
            0
        };
        return Some(76 + bonus + kind_bonus + method_bonus);
    }

    let tokens: Vec<String> = query
        .to_lowercase()
        .split(|c: char| c.is_whitespace() || c == '/')
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .collect();
    if !tokens.is_empty() {
        let haystack = format!(
            "{} {} {} {}",
            ep_lower,
            file_name.to_lowercase(),
            rel_path.to_lowercase(),
            ep.line_text.to_lowercase()
        );
        if tokens.iter().all(|t| haystack.contains(t.as_str())) {
            let all_in_path = tokens.iter().all(|t| ep_lower.contains(t.as_str()));
            return Some((if all_in_path { 70 } else { 58 }) + kind_bonus + method_bonus);
        }
    }

    None
}

// ---------------------------------------------------------------------------
// File Name Fuzzy / Quick Locate Scoring
// ---------------------------------------------------------------------------

fn fuzzy_subsequence_score(needle: &str, haystack: &str) -> Option<i32> {
    if needle.is_empty() {
        return Some(0);
    }
    let n_chars: Vec<char> = needle.to_lowercase().chars().collect();
    let h_chars: Vec<char> = haystack.chars().collect();
    let mut ni = 0usize;
    let mut consecutive = 0i32;
    let mut max_consecutive = 0i32;
    let mut boundary_hits = 0i32;

    for (hi, &hc) in h_chars.iter().enumerate() {
        if ni >= n_chars.len() {
            break;
        }
        let hc_low = hc.to_lowercase().next().unwrap_or(hc);
        if hc_low == n_chars[ni] {
            consecutive += 1;
            if consecutive > max_consecutive {
                max_consecutive = consecutive;
            }
            let prev = if hi > 0 { Some(h_chars[hi - 1]) } else { None };
            if hi == 0
                || matches!(prev, Some('/' | '-' | '_' | '.'))
                || hc.is_ascii_uppercase()
            {
                boundary_hits += 1;
            }
            ni += 1;
        } else {
            consecutive = 0;
        }
    }
    if ni < n_chars.len() {
        return None;
    }
    Some((max_consecutive * 2 + boundary_hits * 2).min(20))
}

fn score_file_match(file_name: &str, rel_path: &str, query_raw: &str) -> Option<i32> {
    let q = query_raw.trim().replace('\\', "/");
    if q.is_empty() {
        return Some(if rel_path.contains('/') { 50 } else { 60 });
    }
    let q_lower = q.to_lowercase();
    let name_lower = file_name.to_lowercase();
    let path_lower = rel_path.to_lowercase();

    if name_lower == q_lower {
        return Some(100);
    }
    if name_lower.starts_with(&q_lower) {
        return Some(92);
    }
    if name_lower.contains(&q_lower) {
        return Some(82);
    }
    if let Some(fuzzy_name) = fuzzy_subsequence_score(&q, file_name) {
        return Some(70 + (fuzzy_name / 2).min(10));
    }
    if path_lower.contains(&q_lower) {
        return Some(68);
    }
    let tokens: Vec<&str> = q_lower.split_whitespace().collect();
    if tokens.len() > 1 && tokens.iter().all(|t| path_lower.contains(t)) {
        return Some(62);
    }
    if let Some(fuzzy_path) = fuzzy_subsequence_score(&q, rel_path) {
        return Some(52 + (fuzzy_path / 3).min(8));
    }
    None
}

// ---------------------------------------------------------------------------
// Core Search Runner & Axum Handler
// ---------------------------------------------------------------------------

pub fn run_workspace_search(
    targets: &[SearchTarget],
    req: &WorkspaceSearchRequest,
) -> Result<WorkspaceSearchResponse, (StatusCode, String)> {
    let started = Instant::now();
    let mode = match req.mode.as_deref() {
        Some("endpoints") => "endpoints",
        Some("files") => "files",
        _ => "text",
    };
    let query = req.query.clone().unwrap_or_default();
    let case_sensitive = req.case_sensitive.unwrap_or(false);
    let whole_word = req.whole_word.unwrap_or(false);
    let use_regex = req.regex.unwrap_or(false);
    let include_ignored = req.include_ignored.unwrap_or(false);
    let max_results = req
        .max_results
        .unwrap_or(DEFAULT_MAX_RESULTS)
        .clamp(1, MAX_ALLOWED_RESULTS);
    let mask = compile_file_mask(req.file_mask.as_deref());

    let text_regex = if mode == "text" {
        if query.trim().is_empty() {
            return Ok(WorkspaceSearchResponse {
                mode: mode.into(),
                query,
                matches: Vec::new(),
                truncated: false,
                scanned_files: 0,
                scanned_services: targets.len(),
                duration_ms: started.elapsed().as_millis() as u64,
            });
        }
        let pattern = if use_regex {
            query.clone()
        } else {
            regex::escape(&query)
        };
        let compiled = RegexBuilder::new(&pattern)
            .case_insensitive(!case_sensitive)
            .build()
            .map_err(|e| (StatusCode::BAD_REQUEST, format!("正则表达式语法错误: {}", e)))?;
        Some(compiled)
    } else {
        None
    };

    let mut state = WalkState {
        scanned_files: 0,
        truncated: false,
    };
    let mut matches: Vec<WorkspaceSearchMatch> = Vec::new();
    let mut scanned_services = 0usize;

    if mode == "text" {
        let re = text_regex.as_ref().unwrap();
        for target in targets {
            if matches.len() >= max_results {
                state.truncated = true;
                break;
            }
            scanned_services += 1;
            walk_workspace_files(
                &target.root,
                include_ignored,
                MAX_SCANNED_FILES_CONTENT,
                &mut state,
                |full_path, rel_path, file_name, _meta| {
                    if matches.len() >= max_results {
                        return false;
                    }
                    let ext = file_ext_lower(file_name);
                    if is_binary_ext(&ext) {
                        return true;
                    }
                    if !matches_file_mask(mask.as_ref(), file_name, rel_path) {
                        return true;
                    }
                    let Some(content) = read_text_file_safe(full_path, MAX_TEXT_FILE_BYTES) else {
                        return true;
                    };
                    let mut file_hits = 0usize;
                    for (line_idx, raw_line) in content.split('\n').enumerate() {
                        for m in re.find_iter(raw_line) {
                            if m.start() == m.end() {
                                continue;
                            }
                            if whole_word {
                                let before = raw_line[..m.start()].chars().next_back();
                                let after = raw_line[m.end()..].chars().next();
                                if is_word_char(before) || is_word_char(after) {
                                    continue;
                                }
                            }
                            let (line_text, column, match_length) =
                                build_line_preview(raw_line, m.start(), m.end());
                            matches.push(WorkspaceSearchMatch {
                                service_id: target.service_id.clone(),
                                service_name: target.service_name.clone(),
                                path: rel_path.to_string(),
                                file_name: file_name.to_string(),
                                line: Some(line_idx + 1),
                                column: Some(column),
                                match_length: Some(match_length),
                                line_text: Some(line_text),
                                http_method: None,
                                endpoint_path: None,
                                endpoint_kind: None,
                                framework: None,
                                size: None,
                                mtime_ms: None,
                                score: None,
                            });
                            file_hits += 1;
                            if matches.len() >= max_results {
                                return false;
                            }
                            if file_hits >= MAX_MATCHES_PER_FILE {
                                break;
                            }
                        }
                        if file_hits >= MAX_MATCHES_PER_FILE {
                            break;
                        }
                    }
                    true
                },
            );
            if matches.len() >= max_results {
                state.truncated = true;
            }
        }
    } else if mode == "endpoints" {
        let mut seen: HashSet<String> = HashSet::new();
        let mut scored: Vec<WorkspaceSearchMatch> = Vec::new();
        for target in targets {
            scanned_services += 1;
            walk_workspace_files(
                &target.root,
                include_ignored,
                MAX_SCANNED_FILES_CONTENT,
                &mut state,
                |full_path, rel_path, file_name, _meta| {
                    let ext = file_ext_lower(file_name);
                    if !is_endpoint_ext(&ext) {
                        return true;
                    }
                    if !matches_file_mask(mask.as_ref(), file_name, rel_path) {
                        return true;
                    }
                    let Some(content) = read_text_file_safe(full_path, MAX_ENDPOINT_FILE_BYTES)
                    else {
                        return true;
                    };
                    let eps = extract_endpoints_from_source(file_name, &content);
                    for ep in eps {
                        let Some(score) = score_endpoint_match(
                            &ep,
                            file_name,
                            rel_path,
                            &query,
                            req.http_method.as_deref(),
                        ) else {
                            continue;
                        };
                        let dedup_key = format!(
                            "{}|{}|{}|{}|{}",
                            target.service_id, rel_path, ep.line, ep.http_method, ep.endpoint_path
                        );
                        if !seen.insert(dedup_key) {
                            continue;
                        }
                        scored.push(WorkspaceSearchMatch {
                            service_id: target.service_id.clone(),
                            service_name: target.service_name.clone(),
                            path: rel_path.to_string(),
                            file_name: file_name.to_string(),
                            line: Some(ep.line),
                            column: None,
                            match_length: None,
                            line_text: Some(ep.line_text),
                            http_method: Some(ep.http_method),
                            endpoint_path: Some(ep.endpoint_path),
                            endpoint_kind: Some(ep.endpoint_kind.to_string()),
                            framework: Some(ep.framework.to_string()),
                            size: None,
                            mtime_ms: None,
                            score: Some(score),
                        });
                    }
                    true
                },
            );
        }
        scored.sort_by(|a, b| {
            b.score
                .unwrap_or(0)
                .cmp(&a.score.unwrap_or(0))
                .then_with(|| a.endpoint_path.cmp(&b.endpoint_path))
        });
        if scored.len() > max_results {
            state.truncated = true;
            scored.truncate(max_results);
        }
        matches = scored;
    } else {
        let mut scored: Vec<WorkspaceSearchMatch> = Vec::new();
        for target in targets {
            scanned_services += 1;
            walk_workspace_files(
                &target.root,
                include_ignored,
                MAX_SCANNED_FILES_NAMES,
                &mut state,
                |_full_path, rel_path, file_name, meta| {
                    if !matches_file_mask(mask.as_ref(), file_name, rel_path) {
                        return true;
                    }
                    let Some(score) = score_file_match(file_name, rel_path, &query) else {
                        return true;
                    };
                    scored.push(WorkspaceSearchMatch {
                        service_id: target.service_id.clone(),
                        service_name: target.service_name.clone(),
                        path: rel_path.to_string(),
                        file_name: file_name.to_string(),
                        line: None,
                        column: None,
                        match_length: None,
                        line_text: None,
                        http_method: None,
                        endpoint_path: None,
                        endpoint_kind: None,
                        framework: None,
                        size: Some(meta.len()),
                        mtime_ms: Some(mtime_to_ms(meta)),
                        score: Some(score),
                    });
                    true
                },
            );
        }
        scored.sort_by(|a, b| {
            b.score
                .unwrap_or(0)
                .cmp(&a.score.unwrap_or(0))
                .then_with(|| a.path.len().cmp(&b.path.len()))
                .then_with(|| a.path.to_ascii_lowercase().cmp(&b.path.to_ascii_lowercase()))
        });
        if scored.len() > max_results {
            state.truncated = true;
            scored.truncate(max_results);
        }
        matches = scored;
    }

    Ok(WorkspaceSearchResponse {
        mode: mode.into(),
        query,
        matches,
        truncated: state.truncated,
        scanned_files: state.scanned_files,
        scanned_services,
        duration_ms: started.elapsed().as_millis() as u64,
    })
}

pub async fn search_workspace_handler(
    State(state): State<Arc<AppState>>,
    Json(body): Json<WorkspaceSearchRequest>,
) -> Response {
    let filter_set: Option<HashSet<String>> = body.service_ids.as_ref().and_then(|ids| {
        let non_empty: HashSet<String> = ids
            .iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        if non_empty.is_empty() {
            None
        } else {
            Some(non_empty)
        }
    });

    let services_snapshot: Vec<(String, String, String, Option<String>)> = {
        let cfg = state.config.read().await;
        cfg.services
            .iter()
            .filter(|s| match &filter_set {
                Some(set) => set.contains(&s.id),
                None => true,
            })
            .map(|s| (s.id.clone(), s.name.clone(), s.cwd.clone(), s.wsl_distro.clone()))
            .collect()
    };

    let res = tokio::task::spawn_blocking(move || {
        let mut targets = Vec::new();
        for (id, name, cwd, wsl_distro) in services_snapshot {
            let root = if let Some(distro) = wsl_distro {
                match wsl::project_path_candidates(&distro, &cwd) {
                    Ok([primary, legacy]) => {
                        let p = PathBuf::from(&primary);
                        if p.is_dir() {
                            p
                        } else {
                            let l = PathBuf::from(&legacy);
                            if l.is_dir() {
                                l
                            } else {
                                continue;
                            }
                        }
                    }
                    Err(_) => continue,
                }
            } else {
                PathBuf::from(cwd)
            };
            targets.push(SearchTarget {
                service_id: id,
                service_name: name,
                root,
            });
        }
        run_workspace_search(&targets, &body)
    })
    .await;

    match res {
        Ok(Ok(resp)) => Json(resp).into_response(),
        Ok(Err((st, msg))) => err_resp(st, msg),
        Err(e) => err_resp(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("工作区搜索失败: {}", e),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::{run_workspace_search, SearchTarget, WorkspaceSearchRequest};
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(label: &str) -> std::path::PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("sd-ws-search-{}-{}", label, nanos));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn searches_text_endpoints_and_files() {
        let root = make_temp_dir("all");
        fs::create_dir_all(root.join("src/main/java/com/demo")).unwrap();
        fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        fs::write(
            root.join("src/main/java/com/demo/OrderController.java"),
            "@RestController\n@RequestMapping(\"/api/v1/orders\")\npublic class OrderController {\n    @PostMapping(\"/create\")\n    public String createOrder() {\n        return \"ORDER_CREATED\";\n    }\n    @GetMapping(\"/{orderId}\")\n    public String detail() { return \"ok\"; }\n}\n",
        )
        .unwrap();
        fs::write(root.join("node_modules/pkg/index.js"), "ORDER_CREATED").unwrap();

        let targets = vec![SearchTarget {
            service_id: "svc-1".into(),
            service_name: "order-service".into(),
            root: root.clone(),
        }];

        // Text search
        let text_res = run_workspace_search(
            &targets,
            &WorkspaceSearchRequest {
                mode: Some("text".into()),
                query: Some("ORDER_CREATED".into()),
                service_ids: None,
                case_sensitive: Some(true),
                whole_word: Some(true),
                regex: Some(false),
                file_mask: Some("*.java".into()),
                include_ignored: Some(false),
                http_method: None,
                max_results: Some(50),
            },
        )
        .unwrap();
        assert_eq!(text_res.matches.len(), 1);
        assert_eq!(text_res.matches[0].line, Some(6));

        // Smart endpoint search with full URL + path param
        let ep_res = run_workspace_search(
            &targets,
            &WorkspaceSearchRequest {
                mode: Some("endpoints".into()),
                query: Some("http://localhost:8080/api/v1/orders/98765?debug=1".into()),
                service_ids: None,
                case_sensitive: None,
                whole_word: None,
                regex: None,
                file_mask: None,
                include_ignored: Some(false),
                http_method: Some("GET".into()),
                max_results: Some(50),
            },
        )
        .unwrap();
        assert_eq!(ep_res.matches.len(), 1);
        assert_eq!(
            ep_res.matches[0].endpoint_path.as_deref(),
            Some("/api/v1/orders/{orderId}")
        );

        // Fuzzy file search
        let file_res = run_workspace_search(
            &targets,
            &WorkspaceSearchRequest {
                mode: Some("files".into()),
                query: Some("OrdCtrl".into()),
                service_ids: None,
                case_sensitive: None,
                whole_word: None,
                regex: None,
                file_mask: None,
                include_ignored: Some(false),
                http_method: None,
                max_results: Some(50),
            },
        )
        .unwrap();
        assert_eq!(file_res.matches.len(), 1);
        assert_eq!(file_res.matches[0].file_name, "OrderController.java");

        let _ = fs::remove_dir_all(&root);
    }
}
