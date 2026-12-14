use crate::port_manager::hide_window;
use crate::server::AppState;
use crate::wsl;
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, UNIX_EPOCH};
use tokio::process::Command;

const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_TREE_ENTRIES: usize = 20_000;
const MAX_TREE_DEPTH: usize = 16;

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
];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFileEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mtime_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub children: Option<Vec<WorkspaceFileEntry>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub has_children: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFileTreeResponse {
    pub root: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dir: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lazy: Option<bool>,
    pub truncated: bool,
    pub entries: Vec<WorkspaceFileEntry>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFileContentResponse {
    pub path: String,
    pub size: u64,
    pub mtime_ms: u64,
    pub is_binary: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub encoding: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFileSaveResponse {
    pub ok: bool,
    pub path: String,
    pub size: u64,
    pub mtime_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceLineBlameResponse {
    pub is_git_repo: bool,
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub author_mail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub author_time_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uncommitted: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileTreeQuery {
    pub include_ignored: Option<bool>,
    pub dir: Option<String>,
    pub lazy: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileBlameQuery {
    pub path: Option<String>,
    pub line: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileContentQuery {
    pub path: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveFileBody {
    pub path: String,
    pub content: String,
    pub create_if_missing: Option<bool>,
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

fn is_ignored_dir_name(name: &str) -> bool {
    IGNORED_DIRS.iter().any(|d| d.eq_ignore_ascii_case(name))
}

fn normalize_and_validate_rel_path(raw: &str) -> Result<Vec<String>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("文件路径不能为空".into());
    }
    if trimmed.contains('\0') {
        return Err("文件路径包含非法空字节".into());
    }
    if trimmed.starts_with('/') || trimmed.starts_with('\\') {
        return Err("仅允许访问服务工作目录内的相对路径".into());
    }
    if trimmed.len() >= 2 && trimmed.as_bytes()[1] == b':' {
        return Err("禁止使用绝对盘符路径".into());
    }
    let normalized = trimmed.replace('\\', "/");
    let p = Path::new(&normalized);
    let mut parts = Vec::new();
    for comp in p.components() {
        match comp {
            Component::Normal(seg) => {
                let s = seg.to_string_lossy().to_string();
                if s.is_empty() || s == "." || s == ".." {
                    return Err("非法路径段".into());
                }
                if s.chars()
                    .any(|c| matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*'))
                {
                    return Err(format!("文件名包含非法字符: {}", s));
                }
                parts.push(s);
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err("禁止访问服务工作目录之外的路径".into());
            }
        }
    }
    if parts.is_empty() {
        return Err("文件路径不能为空".into());
    }
    Ok(parts)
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

fn resolve_existing_file(root: &Path, raw_rel: &str) -> Result<(PathBuf, String), (StatusCode, String)> {
    let parts = normalize_and_validate_rel_path(raw_rel)
        .map_err(|e| (StatusCode::BAD_REQUEST, e))?;
    let canonical_root = fs::canonicalize(root)
        .map_err(|e| (StatusCode::BAD_REQUEST, format!("服务工作目录不可访问: {}", e)))?;
    let mut candidate = canonical_root.clone();
    for seg in &parts {
        candidate.push(seg);
    }
    if !candidate.exists() {
        return Err((StatusCode::NOT_FOUND, "文件不存在".into()));
    }
    let canonical_target = fs::canonicalize(&candidate)
        .map_err(|e| (StatusCode::BAD_REQUEST, format!("无法解析文件路径: {}", e)))?;
    if !is_path_within(&canonical_root, &canonical_target) {
        return Err((StatusCode::FORBIDDEN, "禁止访问服务工作目录之外的文件".into()));
    }
    Ok((canonical_target, parts.join("/")))
}

fn resolve_writable_file(
    root: &Path,
    raw_rel: &str,
    create_if_missing: bool,
) -> Result<(PathBuf, String), (StatusCode, String)> {
    let parts = normalize_and_validate_rel_path(raw_rel)
        .map_err(|e| (StatusCode::BAD_REQUEST, e))?;
    let canonical_root = fs::canonicalize(root)
        .map_err(|e| (StatusCode::BAD_REQUEST, format!("服务工作目录不可访问: {}", e)))?;
    let mut candidate = canonical_root.clone();
    for seg in &parts {
        candidate.push(seg);
    }

    if candidate.exists() {
        let canonical_target = fs::canonicalize(&candidate)
            .map_err(|e| (StatusCode::BAD_REQUEST, format!("无法解析文件路径: {}", e)))?;
        if !is_path_within(&canonical_root, &canonical_target) {
            return Err((StatusCode::FORBIDDEN, "禁止写入服务工作目录之外的文件".into()));
        }
        if canonical_target.is_dir() {
            return Err((StatusCode::BAD_REQUEST, "目标路径是目录，无法作为文件写入".into()));
        }
        return Ok((canonical_target, parts.join("/")));
    }

    if !create_if_missing {
        return Err((StatusCode::NOT_FOUND, "文件不存在".into()));
    }

    // Walk up to nearest existing ancestor and verify it is inside canonical_root
    let mut existing = candidate.parent().unwrap_or(&canonical_root).to_path_buf();
    let mut missing_dirs: Vec<String> = Vec::new();
    while !existing.exists() {
        if let Some(name) = existing.file_name() {
            missing_dirs.push(name.to_string_lossy().to_string());
        }
        match existing.parent() {
            Some(p) => existing = p.to_path_buf(),
            None => return Err((StatusCode::FORBIDDEN, "目标目录不在服务工作目录内".into())),
        }
    }
    let canonical_ancestor = fs::canonicalize(&existing)
        .map_err(|e| (StatusCode::BAD_REQUEST, format!("无法解析父目录: {}", e)))?;
    if !is_path_within(&canonical_root, &canonical_ancestor) {
        return Err((StatusCode::FORBIDDEN, "禁止在服务工作目录之外创建文件".into()));
    }

    let mut target_dir = canonical_ancestor;
    for dir_name in missing_dirs.into_iter().rev() {
        target_dir.push(dir_name);
    }
    if let Err(e) = fs::create_dir_all(&target_dir) {
        return Err((
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("创建父目录失败: {}", e),
        ));
    }
    let file_name = parts.last().cloned().unwrap_or_default();
    let final_target = target_dir.join(file_name);
    Ok((final_target, parts.join("/")))
}

fn scan_dir_recursive(
    root: &Path,
    dir: &Path,
    rel_prefix: &str,
    depth: usize,
    include_ignored: bool,
    count: &mut usize,
    truncated: &mut bool,
) -> Vec<WorkspaceFileEntry> {
    if depth > MAX_TREE_DEPTH || *count >= MAX_TREE_ENTRIES {
        if *count >= MAX_TREE_ENTRIES {
            *truncated = true;
        }
        return Vec::new();
    }

    let Ok(read_dir) = fs::read_dir(dir) else {
        return Vec::new();
    };

    let mut raw_items: Vec<(String, PathBuf, fs::Metadata)> = Vec::new();
    for entry in read_dir.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.is_empty() {
            continue;
        }
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() {
            // Only follow symlinks that stay inside root
            let Ok(canon) = fs::canonicalize(entry.path()) else {
                continue;
            };
            if !is_path_within(root, &canon) {
                continue;
            }
        }
        let Ok(meta) = fs::metadata(entry.path()) else {
            continue;
        };
        if meta.is_dir() && !include_ignored && is_ignored_dir_name(&name) {
            continue;
        }
        raw_items.push((name, entry.path(), meta));
    }

    raw_items.sort_by(|a, b| {
        let dir_ord = b.2.is_dir().cmp(&a.2.is_dir());
        if dir_ord != std::cmp::Ordering::Equal {
            dir_ord
        } else {
            a.0.to_ascii_lowercase().cmp(&b.0.to_ascii_lowercase())
        }
    });

    let mut out = Vec::new();
    for (name, full_path, meta) in raw_items {
        if *count >= MAX_TREE_ENTRIES {
            *truncated = true;
            break;
        }
        *count += 1;
        let rel_path = if rel_prefix.is_empty() {
            name.clone()
        } else {
            format!("{}/{}", rel_prefix, name)
        };
        if meta.is_dir() {
            let children = scan_dir_recursive(
                root,
                &full_path,
                &rel_path,
                depth + 1,
                include_ignored,
                count,
                truncated,
            );
            out.push(WorkspaceFileEntry {
                name,
                path: rel_path,
                is_dir: true,
                size: None,
                mtime_ms: None,
                children: Some(children),
                has_children: None,
            });
        } else {
            out.push(WorkspaceFileEntry {
                name,
                path: rel_path,
                is_dir: false,
                size: Some(meta.len()),
                mtime_ms: Some(mtime_to_ms(&meta)),
                children: None,
                has_children: None,
            });
        }
    }
    out
}

pub fn list_workspace_directory(
    root: &Path,
    raw_dir: &str,
    include_ignored: bool,
) -> Result<WorkspaceFileTreeResponse, (StatusCode, String)> {
    if !root.exists() || !root.is_dir() {
        return Err((StatusCode::BAD_REQUEST, "服务工作目录不存在或不是文件夹".into()));
    }
    let canonical_root = fs::canonicalize(root)
        .map_err(|e| (StatusCode::BAD_REQUEST, format!("无法访问服务工作目录: {}", e)))?;

    let (target_dir, rel_prefix) = if raw_dir.trim().is_empty() {
        (canonical_root.clone(), String::new())
    } else {
        let parts = normalize_and_validate_rel_path(raw_dir)
            .map_err(|e| (StatusCode::BAD_REQUEST, e))?;
        let mut candidate = canonical_root.clone();
        for seg in &parts {
            candidate.push(seg);
        }
        if !candidate.exists() {
            return Err((StatusCode::NOT_FOUND, "目录不存在".into()));
        }
        let canonical_target = fs::canonicalize(&candidate)
            .map_err(|e| (StatusCode::BAD_REQUEST, format!("无法解析目录路径: {}", e)))?;
        if !is_path_within(&canonical_root, &canonical_target) {
            return Err((StatusCode::FORBIDDEN, "禁止访问服务工作目录之外的目录".into()));
        }
        if !canonical_target.is_dir() {
            return Err((StatusCode::BAD_REQUEST, "目标路径不是目录".into()));
        }
        (canonical_target, parts.join("/"))
    };

    let read_dir = fs::read_dir(&target_dir)
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("读取目录失败: {}", e)))?;

    let mut raw_items: Vec<(String, fs::Metadata)> = Vec::new();
    for entry in read_dir.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.is_empty() {
            continue;
        }
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() {
            let Ok(canon) = fs::canonicalize(entry.path()) else {
                continue;
            };
            if !is_path_within(&canonical_root, &canon) {
                continue;
            }
        }
        let Ok(meta) = fs::metadata(entry.path()) else {
            continue;
        };
        if meta.is_dir() && !include_ignored && is_ignored_dir_name(&name) {
            continue;
        }
        raw_items.push((name, meta));
    }

    raw_items.sort_by(|a, b| {
        let dir_ord = b.1.is_dir().cmp(&a.1.is_dir());
        if dir_ord != std::cmp::Ordering::Equal {
            dir_ord
        } else {
            a.0.to_ascii_lowercase().cmp(&b.0.to_ascii_lowercase())
        }
    });

    let entries: Vec<WorkspaceFileEntry> = raw_items
        .into_iter()
        .map(|(name, meta)| {
            let rel_path = if rel_prefix.is_empty() {
                name.clone()
            } else {
                format!("{}/{}", rel_prefix, name)
            };
            if meta.is_dir() {
                WorkspaceFileEntry {
                    name,
                    path: rel_path,
                    is_dir: true,
                    size: None,
                    mtime_ms: None,
                    children: None,
                    has_children: Some(true),
                }
            } else {
                WorkspaceFileEntry {
                    name,
                    path: rel_path,
                    is_dir: false,
                    size: Some(meta.len()),
                    mtime_ms: Some(mtime_to_ms(&meta)),
                    children: None,
                    has_children: None,
                }
            }
        })
        .collect();

    Ok(WorkspaceFileTreeResponse {
        root: root.to_string_lossy().to_string(),
        dir: Some(rel_prefix),
        lazy: Some(true),
        truncated: false,
        entries,
    })
}

pub fn build_file_tree(
    root: &Path,
    include_ignored: bool,
) -> Result<WorkspaceFileTreeResponse, (StatusCode, String)> {
    if !root.exists() || !root.is_dir() {
        return Err((StatusCode::BAD_REQUEST, "服务工作目录不存在或不是文件夹".into()));
    }
    let canonical_root = fs::canonicalize(root)
        .map_err(|e| (StatusCode::BAD_REQUEST, format!("无法访问服务工作目录: {}", e)))?;
    let mut count = 0usize;
    let mut truncated = false;
    let entries = scan_dir_recursive(
        &canonical_root,
        &canonical_root,
        "",
        0,
        include_ignored,
        &mut count,
        &mut truncated,
    );
    Ok(WorkspaceFileTreeResponse {
        root: root.to_string_lossy().to_string(),
        dir: None,
        lazy: None,
        truncated,
        entries,
    })
}

pub fn read_workspace_file(
    root: &Path,
    raw_rel: &str,
) -> Result<WorkspaceFileContentResponse, (StatusCode, String)> {
    let (target, rel_path) = resolve_existing_file(root, raw_rel)?;
    let meta = fs::metadata(&target)
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("读取文件信息失败: {}", e)))?;
    if meta.is_dir() {
        return Err((StatusCode::BAD_REQUEST, "无法打开目录作为文本文件".into()));
    }
    let size = meta.len();
    let mtime_ms = mtime_to_ms(&meta);
    if size > MAX_FILE_BYTES {
        return Err((
            StatusCode::PAYLOAD_TOO_LARGE,
            format!(
                "文件大小超过 {:.1} MB 上限，暂不支持在内置编辑器中打开",
                MAX_FILE_BYTES as f64 / (1024.0 * 1024.0)
            ),
        ));
    }
    let bytes = fs::read(&target)
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("读取文件失败: {}", e)))?;
    let probe_len = bytes.len().min(8192);
    if bytes[..probe_len].contains(&0u8) {
        return Ok(WorkspaceFileContentResponse {
            path: rel_path,
            size,
            mtime_ms,
            is_binary: true,
            encoding: None,
            content: None,
        });
    }
    let (content, encoding) = match std::str::from_utf8(&bytes) {
        Ok(s) => (s.to_string(), "utf-8".to_string()),
        Err(_) => {
            let (cow, _, _) = encoding_rs::GB18030.decode(&bytes);
            (cow.into_owned(), "gb18030".to_string())
        }
    };
    Ok(WorkspaceFileContentResponse {
        path: rel_path,
        size,
        mtime_ms,
        is_binary: false,
        encoding: Some(encoding),
        content: Some(content),
    })
}

pub fn write_workspace_file(
    root: &Path,
    raw_rel: &str,
    content: &str,
    create_if_missing: bool,
) -> Result<WorkspaceFileSaveResponse, (StatusCode, String)> {
    let raw_bytes = content.as_bytes();
    if raw_bytes.len() as u64 > MAX_FILE_BYTES {
        return Err((
            StatusCode::PAYLOAD_TOO_LARGE,
            "保存内容超过 2 MB 上限".into(),
        ));
    }
    let (target, rel_path) = resolve_writable_file(root, raw_rel, create_if_missing)?;
    fs::write(&target, raw_bytes)
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("保存文件失败: {}", e)))?;
    let meta = fs::metadata(&target).ok();
    let size = meta.as_ref().map(|m| m.len()).unwrap_or(raw_bytes.len() as u64);
    let mtime_ms = meta.as_ref().map(mtime_to_ms).unwrap_or(0);
    Ok(WorkspaceFileSaveResponse {
        ok: true,
        path: rel_path,
        size,
        mtime_ms,
    })
}

fn path_for_external_tool(p: &Path) -> String {
    let s = p.to_string_lossy().to_string();
    #[cfg(windows)]
    {
        if let Some(unc) = s.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{}", unc);
        }
        if let Some(local) = s.strip_prefix(r"\\?\") {
            return local.to_string();
        }
    }
    s
}

fn parse_git_blame_porcelain(stdout: &str) -> WorkspaceLineBlameResponse {
    let mut lines = stdout.lines();
    let Some(first) = lines.next().map(str::trim) else {
        return WorkspaceLineBlameResponse {
            is_git_repo: true,
            available: false,
            commit: None,
            author: None,
            author_mail: None,
            author_time_ms: None,
            summary: None,
            uncommitted: None,
        };
    };
    let full_hash = first.split_whitespace().next().unwrap_or("");
    let is_hex = full_hash.len() >= 7
        && full_hash.len() <= 40
        && full_hash.chars().all(|c| c.is_ascii_hexdigit());
    if !is_hex {
        return WorkspaceLineBlameResponse {
            is_git_repo: true,
            available: false,
            commit: None,
            author: None,
            author_mail: None,
            author_time_ms: None,
            summary: None,
            uncommitted: None,
        };
    }

    let uncommitted = full_hash.chars().all(|c| c == '0');
    let mut author = String::new();
    let mut author_mail = String::new();
    let mut author_time_sec: u64 = 0;
    let mut summary = String::new();

    for ln in lines {
        if ln.starts_with('\t') {
            break;
        }
        if let Some(v) = ln.strip_prefix("author ") {
            author = v.trim().to_string();
        } else if let Some(v) = ln.strip_prefix("author-mail ") {
            author_mail = v.trim().trim_matches(|c| c == '<' || c == '>').to_string();
        } else if let Some(v) = ln.strip_prefix("author-time ") {
            if let Ok(parsed) = v.trim().parse::<u64>() {
                author_time_sec = parsed;
            }
        } else if let Some(v) = ln.strip_prefix("summary ") {
            summary = v.trim().to_string();
        }
    }

    WorkspaceLineBlameResponse {
        is_git_repo: true,
        available: true,
        commit: Some(if uncommitted {
            "00000000".into()
        } else {
            full_hash.chars().take(8).collect()
        }),
        author: if uncommitted {
            Some("Not Committed Yet".into())
        } else if author.is_empty() {
            None
        } else {
            Some(author)
        },
        author_mail: if uncommitted || author_mail.is_empty() {
            None
        } else {
            Some(author_mail)
        },
        author_time_ms: if author_time_sec > 0 {
            Some(author_time_sec.saturating_mul(1000))
        } else {
            None
        },
        summary: if uncommitted || summary.is_empty() {
            None
        } else {
            Some(summary)
        },
        uncommitted: Some(uncommitted),
    }
}

fn resolve_workspace_folder(root: &Path, file: Option<&str>) -> Result<PathBuf, (StatusCode, String)> {
    if !root.is_dir() {
        return Err((StatusCode::BAD_REQUEST, "服务工作目录不可访问".into()));
    }
    let Some(file) = file else {
        return fs::canonicalize(root)
            .map_err(|e| (StatusCode::BAD_REQUEST, format!("服务工作目录不可访问: {}", e)));
    };
    let (target, _) = resolve_existing_file(root, file)?;
    if !target.is_file() {
        return Err((StatusCode::BAD_REQUEST, "目标不是文件".into()));
    }
    target.parent().map(Path::to_path_buf)
        .ok_or_else(|| (StatusCode::BAD_REQUEST, "无法确定文件所在目录".into()))
}

fn open_workspace_folder(folder: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        let windows = std::env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into());
        std::process::Command::new(PathBuf::from(windows).join("explorer.exe"))
            .arg(path_for_external_tool(folder))
            .spawn()
            .map(|_| ())
    }
    #[cfg(not(windows))]
    {
        open::that(folder)
    }
}

// --- Axum HTTP Handlers ---

fn resolve_service_root(
    cwd: &str,
    wsl_distro: Option<&str>,
) -> Result<PathBuf, (StatusCode, String)> {
    if let Some(distro) = wsl_distro {
        wsl::resolve_existing_wsl_dir(distro, cwd)
            .map_err(|e| (StatusCode::BAD_REQUEST, e))?
            .ok_or_else(|| (StatusCode::BAD_REQUEST, "服务工作目录不可访问".into()))
    } else {
        Ok(PathBuf::from(cwd))
    }
}

pub async fn open_service_folder(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
    Query(q): Query<FileContentQuery>,
) -> Response {
    let service = {
        let cfg = state.config.read().await;
        cfg.services.iter().find(|s| s.id == id)
            .map(|s| (s.cwd.clone(), s.wsl_distro.clone()))
    };
    let Some((cwd, distro)) = service else {
        return err_resp(StatusCode::NOT_FOUND, "未找到服务");
    };
    let res = tokio::task::spawn_blocking(move || {
        let root = resolve_service_root(&cwd, distro.as_deref())?;
        let folder = resolve_workspace_folder(&root, q.path.as_deref())?;
        open_workspace_folder(&folder)
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))
    }).await;
    match res {
        Ok(Ok(())) => Json(json!({ "ok": true })).into_response(),
        Ok(Err((status, msg))) => err_resp(status, msg),
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

pub async fn get_service_file_tree(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
    Query(q): Query<FileTreeQuery>,
) -> Response {
    let service = {
        let cfg = state.config.read().await;
        cfg.services
            .iter()
            .find(|s| s.id == id)
            .map(|s| (s.cwd.clone(), s.wsl_distro.clone()))
    };
    let Some((cwd, wsl_distro)) = service else {
        return err_resp(StatusCode::NOT_FOUND, "未找到服务");
    };
    let include_ignored = q.include_ignored.unwrap_or(false);
    let lazy = q.lazy.unwrap_or(false);
    let dir = q.dir;
    let res = tokio::task::spawn_blocking(move || {
        let root = resolve_service_root(&cwd, wsl_distro.as_deref())?;
        if lazy || dir.is_some() {
            list_workspace_directory(&root, dir.as_deref().unwrap_or(""), include_ignored)
        } else {
            build_file_tree(&root, include_ignored)
        }
    })
    .await;
    match res {
        Ok(Ok(tree)) => Json(tree).into_response(),
        Ok(Err((st, msg))) => err_resp(st, msg),
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, format!("扫描文件失败: {}", e)),
    }
}

pub async fn get_service_file_blame(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
    Query(q): Query<FileBlameQuery>,
) -> Response {
    let svc_info = {
        let cfg = state.config.read().await;
        cfg.services
            .iter()
            .find(|s| s.id == id)
            .map(|s| (s.cwd.clone(), s.wsl_distro.clone()))
    };
    let Some((cwd, wsl_distro)) = svc_info else {
        return err_resp(StatusCode::NOT_FOUND, "未找到服务");
    };
    let line = q.line.unwrap_or(0);
    if line < 1 {
        return err_resp(StatusCode::BAD_REQUEST, "行号必须为正整数");
    }
    let rel_raw = q.path.unwrap_or_default();

    let resolved = tokio::task::spawn_blocking(move || {
        let root = resolve_service_root(&cwd, wsl_distro.as_deref())?;
        let (target, _rel_path) = resolve_existing_file(&root, &rel_raw)?;
        let parent_dir = target
            .parent()
            .ok_or_else(|| (StatusCode::BAD_REQUEST, "无法确定文件所在目录".into()))?;
        let file_name = target
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| (StatusCode::BAD_REQUEST, "无法确定文件名".into()))?;
        Ok::<(String, String), (StatusCode, String)>((path_for_external_tool(parent_dir), file_name))
    })
    .await;

    let (git_dir, file_name) = match resolved {
        Ok(Ok(pair)) => pair,
        Ok(Err((st, msg))) => return err_resp(st, msg),
        Err(e) => return err_resp(StatusCode::INTERNAL_SERVER_ERROR, format!("解析路径失败: {}", e)),
    };

    let range = format!("{},{}", line, line);
    let mut cmd = Command::new("git");
    hide_window(&mut cmd);
    cmd.args([
        "-C",
        &git_dir,
        "-c",
        "core.quotepath=false",
        "-c",
        "i18n.logOutputEncoding=utf-8",
        "blame",
        "-L",
        &range,
        "--porcelain",
        "--",
        &file_name,
    ]);

    let output = tokio::time::timeout(Duration::from_secs(4), cmd.output()).await;
    match output {
        Ok(Ok(out)) if out.status.success() => {
            let stdout = String::from_utf8_lossy(&out.stdout);
            Json(parse_git_blame_porcelain(&stdout)).into_response()
        }
        Ok(Ok(out)) => {
            let stderr = String::from_utf8_lossy(&out.stderr).to_ascii_lowercase();
            let is_git_repo = !stderr.contains("not a git repository");
            Json(WorkspaceLineBlameResponse {
                is_git_repo,
                available: false,
                commit: None,
                author: None,
                author_mail: None,
                author_time_ms: None,
                summary: None,
                uncommitted: None,
            })
            .into_response()
        }
        _ => Json(WorkspaceLineBlameResponse {
            is_git_repo: false,
            available: false,
            commit: None,
            author: None,
            author_mail: None,
            author_time_ms: None,
            summary: None,
            uncommitted: None,
        })
        .into_response(),
    }
}

pub async fn get_service_file_content(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
    Query(q): Query<FileContentQuery>,
) -> Response {
    let service = {
        let cfg = state.config.read().await;
        cfg.services
            .iter()
            .find(|s| s.id == id)
            .map(|s| (s.cwd.clone(), s.wsl_distro.clone()))
    };
    let Some((cwd, wsl_distro)) = service else {
        return err_resp(StatusCode::NOT_FOUND, "未找到服务");
    };
    let rel_path = q.path.unwrap_or_default();
    let res = tokio::task::spawn_blocking(move || {
        let root = resolve_service_root(&cwd, wsl_distro.as_deref())?;
        read_workspace_file(&root, &rel_path)
    })
    .await;
    match res {
        Ok(Ok(resp)) => Json(resp).into_response(),
        Ok(Err((st, msg))) => err_resp(st, msg),
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, format!("读取文件失败: {}", e)),
    }
}

pub async fn save_service_file_content(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<SaveFileBody>,
) -> Response {
    let service = {
        let cfg = state.config.read().await;
        cfg.services
            .iter()
            .find(|s| s.id == id)
            .map(|s| (s.cwd.clone(), s.wsl_distro.clone()))
    };
    let Some((cwd, wsl_distro)) = service else {
        return err_resp(StatusCode::NOT_FOUND, "未找到服务");
    };
    let create_if_missing = body.create_if_missing.unwrap_or(false);
    let res = tokio::task::spawn_blocking(move || {
        let root = resolve_service_root(&cwd, wsl_distro.as_deref())?;
        write_workspace_file(&root, &body.path, &body.content, create_if_missing)
    })
    .await;
    match res {
        Ok(Ok(resp)) => Json(resp).into_response(),
        Ok(Err((st, msg))) => err_resp(st, msg),
        Err(e) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, format!("保存文件失败: {}", e)),
    }
}

#[cfg(test)]
mod tests {
    use super::{build_file_tree, read_workspace_file, write_workspace_file};
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(label: &str) -> std::path::PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("sd-wf-test-{}-{}", label, nanos));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn folder_action_resolves_only_project_root_or_existing_file_parent() {
        let root = make_temp_dir("folder");
        let nested = root.join("子目录 with spaces");
        fs::create_dir(&nested).unwrap();
        fs::write(nested.join("icon.bin"), [0u8]).unwrap();
        assert_eq!(super::resolve_workspace_folder(&root, None).unwrap(), fs::canonicalize(&root).unwrap());
        assert_eq!(
            super::resolve_workspace_folder(&root, Some("子目录 with spaces/icon.bin")).unwrap(),
            fs::canonicalize(&nested).unwrap()
        );
        for invalid in ["../outside", "子目录 with spaces", "missing.bin"] {
            assert!(super::resolve_workspace_folder(&root, Some(invalid)).is_err());
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn file_tree_skips_ignored_dirs_and_keeps_dotfiles() {
        let root = make_temp_dir("tree");
        fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("node_modules/pkg/index.js"), "ignored").unwrap();
        fs::write(root.join(".env"), "PORT=3000\n").unwrap();
        fs::write(root.join("src/app.ts"), "export const x = 1;\n").unwrap();

        let tree = build_file_tree(&root, false).unwrap();
        let names: Vec<&str> = tree.entries.iter().map(|e| e.name.as_str()).collect();
        assert!(names.contains(&"src"));
        assert!(names.contains(&".env"));
        assert!(!names.contains(&"node_modules"));

        let tree_all = build_file_tree(&root, true).unwrap();
        let names_all: Vec<&str> = tree_all.entries.iter().map(|e| e.name.as_str()).collect();
        assert!(names_all.contains(&"node_modules"));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn read_write_and_path_traversal_protection() {
        let root = make_temp_dir("rw");
        let saved = write_workspace_file(&root, "config/app.yml", "title: 测试服务\nport: 8080\n", true)
            .unwrap();
        assert!(saved.ok);
        assert_eq!(saved.path, "config/app.yml");

        let read = read_workspace_file(&root, "config/app.yml").unwrap();
        assert!(!read.is_binary);
        assert_eq!(read.content.as_deref(), Some("title: 测试服务\nport: 8080\n"));

        // Binary detection
        fs::write(root.join("icon.bin"), &[0x89, 0x50, 0x4E, 0x47, 0x00, 0x01]).unwrap();
        let bin = read_workspace_file(&root, "icon.bin").unwrap();
        assert!(bin.is_binary);
        assert!(bin.content.is_none());

        // Path traversal must fail
        assert!(read_workspace_file(&root, "../secret.txt").is_err());
        assert!(read_workspace_file(&root, "config/../../secret.txt").is_err());
        assert!(write_workspace_file(&root, "../escape.txt", "boom", true).is_err());
        assert!(read_workspace_file(&root, "C:\\Windows\\win.ini").is_err());

        let _ = fs::remove_dir_all(&root);
    }
}
