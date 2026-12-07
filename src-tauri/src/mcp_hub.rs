#![allow(dead_code)]

use crate::mcp::tool_definitions;
use crate::mcp_gateway::McpUpstreamServerStatus;
use crate::models::{now_ms, ManagedMcpServer, McpHubConfig};
use crate::server::{err_json, AppState};
use crate::storage::atomic_write_file;
use axum::extract::{Path as AxumPath, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Arc;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClientFormat {
    JsonMcpServers,
    CodexToml,
    OpencodeJson,
}

impl ClientFormat {
    fn as_str(&self) -> &'static str {
        match self {
            ClientFormat::JsonMcpServers => "json_mcpServers",
            ClientFormat::CodexToml => "codex_toml",
            ClientFormat::OpencodeJson => "opencode_json",
        }
    }
}

pub struct HubClientSpec {
    pub id: &'static str,
    pub name: &'static str,
    pub category: &'static str,
    pub format: ClientFormat,
    pub rel_path: &'static [&'static str],
}

pub const HUB_CLIENT_SPECS: &[HubClientSpec] = &[
    HubClientSpec {
        id: "claude",
        name: "Claude Code CLI",
        category: "cli",
        format: ClientFormat::JsonMcpServers,
        rel_path: &[".claude.json"],
    },
    HubClientSpec {
        id: "codex",
        name: "Codex CLI",
        category: "cli",
        format: ClientFormat::CodexToml,
        rel_path: &[".codex", "config.toml"],
    },
    HubClientSpec {
        id: "gemini",
        name: "Gemini CLI",
        category: "cli",
        format: ClientFormat::JsonMcpServers,
        rel_path: &[".gemini", "settings.json"],
    },
    HubClientSpec {
        id: "opencode",
        name: "OpenCode CLI",
        category: "cli",
        format: ClientFormat::OpencodeJson,
        rel_path: &[".config", "opencode", "opencode.json"],
    },
    HubClientSpec {
        id: "qoder",
        name: "Qoder CLI",
        category: "cli",
        format: ClientFormat::JsonMcpServers,
        rel_path: &[".qoder", "mcp.json"],
    },
    HubClientSpec {
        id: "cursor",
        name: "Cursor",
        category: "ide",
        format: ClientFormat::JsonMcpServers,
        rel_path: &[".cursor", "mcp.json"],
    },
    HubClientSpec {
        id: "windsurf",
        name: "Windsurf",
        category: "ide",
        format: ClientFormat::JsonMcpServers,
        rel_path: &[".codeium", "windsurf", "mcp_config.json"],
    },
    HubClientSpec {
        id: "antigravity",
        name: "Antigravity",
        category: "ide",
        format: ClientFormat::JsonMcpServers,
        rel_path: &[".gemini", "antigravity", "mcp_config.json"],
    },
];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpHubClientInfo {
    pub id: String,
    pub name: String,
    pub category: String,
    pub format: String,
    pub config_path: String,
    pub dir_exists: bool,
    pub file_exists: bool,
    pub existing_server_names: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpHubSyncClientResult {
    pub client_id: String,
    pub client_name: String,
    pub config_path: String,
    pub ok: bool,
    pub written_count: usize,
    pub removed_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ImportHubReq {
    pub client_ids: Option<Vec<String>>,
}

fn resolve_client_path_in(home: &Path, spec: &HubClientSpec) -> PathBuf {
    let mut p = home.to_path_buf();
    for seg in spec.rel_path {
        p.push(seg);
    }
    p
}

fn home_dir_path() -> Option<PathBuf> {
    dirs::home_dir()
}

fn is_valid_server_name(name: &str) -> bool {
    let t = name.trim();
    !t.is_empty() && t.len() <= 80 && !t.contains('\n') && !t.contains('\r')
}

fn escape_toml_str(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\n', "\\n")
        .replace('\r', "\\r")
}

fn format_toml_key(k: &str) -> String {
    if !k.is_empty()
        && k.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        k.to_string()
    } else {
        format!("\"{}\"", escape_toml_str(k))
    }
}

fn unquote_toml_str(raw: &str) -> String {
    let t = raw.trim();
    if t.len() >= 2 && t.starts_with('"') && t.ends_with('"') {
        let inner = &t[1..t.len() - 1];
        let mut out = String::new();
        let mut chars = inner.chars();
        while let Some(c) = chars.next() {
            if c == '\\' {
                match chars.next() {
                    Some('n') => out.push('\n'),
                    Some('r') => out.push('\r'),
                    Some('t') => out.push('\t'),
                    Some('"') => out.push('"'),
                    Some('\\') => out.push('\\'),
                    Some(other) => {
                        out.push('\\');
                        out.push(other);
                    }
                    None => out.push('\\'),
                }
            } else {
                out.push(c);
            }
        }
        return out;
    }
    if t.len() >= 2 && t.starts_with('\'') && t.ends_with('\'') {
        return t[1..t.len() - 1].to_string();
    }
    t.to_string()
}

fn parse_toml_string_array(raw: &str) -> Vec<String> {
    let t = raw.trim();
    let inner = t.strip_prefix('[').and_then(|s| s.strip_suffix(']')).unwrap_or(t);
    let mut items = Vec::new();
    let mut cur = String::new();
    let mut in_quote: Option<char> = None;
    let mut escaped = false;
    for c in inner.chars() {
        if let Some(q) = in_quote {
            cur.push(c);
            if escaped {
                escaped = false;
            } else if c == '\\' && q == '"' {
                escaped = true;
            } else if c == q {
                in_quote = None;
            }
        } else if c == '"' || c == '\'' {
            in_quote = Some(c);
            cur.push(c);
        } else if c == ',' {
            let trimmed = cur.trim();
            if !trimmed.is_empty() {
                items.push(unquote_toml_str(trimmed));
            }
            cur.clear();
        } else {
            cur.push(c);
        }
    }
    let trimmed = cur.trim();
    if !trimmed.is_empty() {
        items.push(unquote_toml_str(trimmed));
    }
    items
}

fn parse_toml_inline_table(raw: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let t = raw.trim();
    let Some(inner) = t.strip_prefix('{').and_then(|s| s.strip_suffix('}')) else {
        return map;
    };
    let mut cur = String::new();
    let mut in_quote: Option<char> = None;
    let mut escaped = false;
    let mut parts = Vec::new();
    for c in inner.chars() {
        if let Some(q) = in_quote {
            cur.push(c);
            if escaped {
                escaped = false;
            } else if c == '\\' && q == '"' {
                escaped = true;
            } else if c == q {
                in_quote = None;
            }
        } else if c == '"' || c == '\'' {
            in_quote = Some(c);
            cur.push(c);
        } else if c == ',' {
            parts.push(cur.clone());
            cur.clear();
        } else {
            cur.push(c);
        }
    }
    if !cur.trim().is_empty() {
        parts.push(cur);
    }
    for pair in parts {
        if let Some((k, v)) = pair.split_once('=') {
            let key = unquote_toml_str(k.trim());
            let val = unquote_toml_str(v.trim());
            if !key.is_empty() {
                map.insert(key, val);
            }
        }
    }
    map
}

fn parse_codex_section_header(trimmed: &str) -> Option<(String, Option<String>)> {
    let inner = trimmed.strip_prefix('[')?.strip_suffix(']')?.trim();
    let rest = inner.strip_prefix("mcp_servers.")?;
    if rest.is_empty() {
        return None;
    }
    if let Some(quoted_rest) = rest.strip_prefix('"') {
        let mut name = String::new();
        let mut chars = quoted_rest.chars();
        let mut escaped = false;
        let mut closed = false;
        while let Some(c) = chars.next() {
            if escaped {
                name.push(c);
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if c == '"' {
                closed = true;
                break;
            } else {
                name.push(c);
            }
        }
        if !closed || name.is_empty() {
            return None;
        }
        let tail: String = chars.collect();
        let sub = tail.trim().strip_prefix('.').map(|s| s.trim().to_string());
        return Some((name, sub));
    }
    match rest.split_once('.') {
        Some((name, sub)) if !name.is_empty() => Some((name.trim().to_string(), Some(sub.trim().to_string()))),
        None => Some((rest.trim().to_string(), None)),
        _ => None,
    }
}

pub fn parse_codex_toml_servers(content: &str) -> Vec<ManagedMcpServer> {
    let mut order: Vec<String> = Vec::new();
    let mut map: HashMap<String, ManagedMcpServer> = HashMap::new();
    let mut active: Option<(String, Option<String>)> = None;

    for raw_line in content.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            active = parse_codex_section_header(trimmed);
            if let Some((ref name, _)) = active {
                if !map.contains_key(name) {
                    order.push(name.clone());
                    map.insert(
                        name.clone(),
                        ManagedMcpServer {
                            id: format!("mcp-codex-{}", name),
                            name: name.clone(),
                            description: None,
                            transport: "stdio".into(),
                            enabled: true,
                            command: None,
                            args: None,
                            env: None,
                            url: None,
                            headers: None,
                            target_client_ids: None,
                            updated_at: Some(now_ms()),
                        },
                    );
                }
            }
            continue;
        }
        let Some((ref name, ref sub)) = active else {
            continue;
        };
        let Some((k_raw, v_raw)) = trimmed.split_once('=') else {
            continue;
        };
        let key = unquote_toml_str(k_raw.trim());
        let val_raw = v_raw.trim();
        let Some(entry) = map.get_mut(name) else {
            continue;
        };

        match sub.as_deref() {
            Some("env") => {
                entry
                    .env
                    .get_or_insert_with(HashMap::new)
                    .insert(key, unquote_toml_str(val_raw));
            }
            Some("http_headers") | Some("headers") => {
                entry
                    .headers
                    .get_or_insert_with(HashMap::new)
                    .insert(key, unquote_toml_str(val_raw));
            }
            None => match key.as_str() {
                "command" => {
                    entry.transport = "stdio".into();
                    entry.command = Some(unquote_toml_str(val_raw));
                }
                "args" => {
                    let parsed = parse_toml_string_array(val_raw);
                    if !parsed.is_empty() {
                        entry.args = Some(parsed);
                    }
                }
                "url" => {
                    entry.transport = "http".into();
                    entry.url = Some(unquote_toml_str(val_raw));
                }
                "env" => {
                    let parsed = parse_toml_inline_table(val_raw);
                    if !parsed.is_empty() {
                        entry.env = Some(parsed);
                    }
                }
                "http_headers" | "headers" => {
                    let parsed = parse_toml_inline_table(val_raw);
                    if !parsed.is_empty() {
                        entry.headers = Some(parsed);
                    }
                }
                "enabled" => {
                    entry.enabled = val_raw != "false";
                }
                _ => {}
            },
            _ => {}
        }
    }

    order
        .into_iter()
        .filter_map(|name| map.remove(&name))
        .filter(|s| s.command.is_some() || s.url.is_some())
        .collect()
}

fn remove_codex_toml_servers(content: &str, names_to_remove: &HashSet<String>) -> (String, usize) {
    let mut out: Vec<&str> = Vec::new();
    let mut skipping = false;
    let mut removed_names: HashSet<String> = HashSet::new();

    for raw_line in content.lines() {
        let trimmed = raw_line.trim();
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            if let Some((name, _)) = parse_codex_section_header(trimmed) {
                if names_to_remove.contains(&name) {
                    skipping = true;
                    removed_names.insert(name);
                    continue;
                }
            }
            skipping = false;
        }
        if !skipping {
            out.push(raw_line);
        }
    }
    let joined = out.join("\n").trim_end().to_string();
    (joined, removed_names.len())
}

fn render_codex_toml_block(server: &ManagedMcpServer) -> String {
    let key = format_toml_key(&server.name);
    let mut lines = vec![format!("[mcp_servers.{}]", key)];
    if server.transport == "http" {
        if let Some(url) = server.url.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            lines.push(format!("url = \"{}\"", escape_toml_str(url)));
        }
        if let Some(headers) = server.headers.as_ref().filter(|m| !m.is_empty()) {
            let mut keys: Vec<&String> = headers.keys().collect();
            keys.sort();
            let pairs: Vec<String> = keys
                .into_iter()
                .map(|k| {
                    format!(
                        "{} = \"{}\"",
                        format_toml_key(k),
                        escape_toml_str(&headers[k])
                    )
                })
                .collect();
            lines.push(format!("http_headers = {{ {} }}", pairs.join(", ")));
        }
    } else {
        if let Some(cmd) = server.command.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            lines.push(format!("command = \"{}\"", escape_toml_str(cmd)));
        }
        if let Some(args) = server.args.as_ref().filter(|a| !a.is_empty()) {
            let arr: Vec<String> = args
                .iter()
                .map(|a| format!("\"{}\"", escape_toml_str(a)))
                .collect();
            lines.push(format!("args = [{}]", arr.join(", ")));
        }
        if let Some(env) = server.env.as_ref().filter(|m| !m.is_empty()) {
            lines.push(format!("[mcp_servers.{}.env]", key));
            let mut keys: Vec<&String> = env.keys().collect();
            keys.sort();
            for k in keys {
                lines.push(format!(
                    "{} = \"{}\"",
                    format_toml_key(k),
                    escape_toml_str(&env[k])
                ));
            }
        }
    }
    lines.join("\n")
}

fn json_obj_to_string_map(val: Option<&Value>) -> Option<HashMap<String, String>> {
    let obj = val?.as_object()?;
    let mut out = HashMap::new();
    for (k, v) in obj {
        if let Some(s) = v.as_str() {
            out.insert(k.clone(), s.to_string());
        } else if !v.is_null() {
            out.insert(k.clone(), v.to_string());
        }
    }
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

pub fn parse_json_mcp_servers(content: &str, format: ClientFormat) -> Vec<ManagedMcpServer> {
    let Ok(root) = serde_json::from_str::<Value>(content) else {
        return Vec::new();
    };
    let section_key = match format {
        ClientFormat::OpencodeJson => "mcp",
        _ => "mcpServers",
    };
    let Some(obj) = root.get(section_key).and_then(|v| v.as_object()) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for (name, val) in obj {
        let Some(rec) = val.as_object() else {
            continue;
        };
        if format == ClientFormat::OpencodeJson {
            let kind = rec.get("type").and_then(|v| v.as_str()).unwrap_or("local");
            let enabled = rec.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true);
            if kind == "remote" || rec.get("url").is_some() {
                let url = rec
                    .get("url")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                if url.is_none() {
                    continue;
                }
                out.push(ManagedMcpServer {
                    id: format!("mcp-oc-{}", name),
                    name: name.clone(),
                    description: None,
                    transport: "http".into(),
                    enabled,
                    command: None,
                    args: None,
                    env: None,
                    url,
                    headers: json_obj_to_string_map(rec.get("headers")),
                    target_client_ids: None,
                    updated_at: Some(now_ms()),
                });
            } else {
                let cmd_arr: Vec<String> = rec
                    .get("command")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|x| x.as_str().map(str::to_string))
                            .collect()
                    })
                    .unwrap_or_default();
                let Some(command) = cmd_arr.first().cloned() else {
                    continue;
                };
                let args = if cmd_arr.len() > 1 {
                    Some(cmd_arr[1..].to_vec())
                } else {
                    None
                };
                out.push(ManagedMcpServer {
                    id: format!("mcp-oc-{}", name),
                    name: name.clone(),
                    description: None,
                    transport: "stdio".into(),
                    enabled,
                    command: Some(command),
                    args,
                    env: json_obj_to_string_map(rec.get("environment").or_else(|| rec.get("env"))),
                    url: None,
                    headers: None,
                    target_client_ids: None,
                    updated_at: Some(now_ms()),
                });
            }
            continue;
        }

        // Standard mcpServers JSON
        let url = rec
            .get("url")
            .or_else(|| rec.get("httpUrl"))
            .or_else(|| rec.get("serverUrl"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let command = rec
            .get("command")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let enabled = rec.get("disabled").and_then(|v| v.as_bool()).map(|d| !d).unwrap_or(true);

        if let Some(cmd) = command {
            let args: Option<Vec<String>> = rec
                .get("args")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(str::to_string))
                        .collect::<Vec<_>>()
                })
                .filter(|v| !v.is_empty());
            out.push(ManagedMcpServer {
                id: format!("mcp-imp-{}", name),
                name: name.clone(),
                description: None,
                transport: "stdio".into(),
                enabled,
                command: Some(cmd),
                args,
                env: json_obj_to_string_map(rec.get("env")),
                url: None,
                headers: None,
                target_client_ids: None,
                updated_at: Some(now_ms()),
            });
        } else if let Some(u) = url {
            out.push(ManagedMcpServer {
                id: format!("mcp-imp-{}", name),
                name: name.clone(),
                description: None,
                transport: "http".into(),
                enabled,
                command: None,
                args: None,
                env: None,
                url: Some(u),
                headers: json_obj_to_string_map(rec.get("headers")),
                target_client_ids: None,
                updated_at: Some(now_ms()),
            });
        }
    }
    out
}

fn read_client_servers(path: &Path, format: ClientFormat) -> Vec<ManagedMcpServer> {
    if !path.exists() {
        return Vec::new();
    }
    let Ok(content) = fs::read_to_string(path) else {
        return Vec::new();
    };
    match format {
        ClientFormat::CodexToml => parse_codex_toml_servers(&content),
        ClientFormat::JsonMcpServers | ClientFormat::OpencodeJson => {
            parse_json_mcp_servers(&content, format)
        }
    }
}

pub fn inspect_hub_client_in(home: &Path, spec: &HubClientSpec) -> McpHubClientInfo {
    let path = resolve_client_path_in(home, spec);
    let dir_exists = path.parent().map(|d| d.exists()).unwrap_or(false);
    let file_exists = path.exists();
    let mut names: Vec<String> = read_client_servers(&path, spec.format)
        .into_iter()
        .map(|s| s.name)
        .collect();
    names.sort();
    McpHubClientInfo {
        id: spec.id.into(),
        name: spec.name.into(),
        category: spec.category.into(),
        format: spec.format.as_str().into(),
        config_path: path.to_string_lossy().to_string(),
        dir_exists,
        file_exists,
        existing_server_names: names,
    }
}

pub fn list_hub_clients_in(home: &Path) -> Vec<McpHubClientInfo> {
    HUB_CLIENT_SPECS
        .iter()
        .map(|s| inspect_hub_client_in(home, s))
        .collect()
}

fn server_applies_to_client(server: &ManagedMcpServer, client_id: &str) -> bool {
    match server.target_client_ids.as_ref() {
        Some(list) if !list.is_empty() => list.iter().any(|id| id == client_id),
        _ => true,
    }
}

fn build_json_entry(server: &ManagedMcpServer, format: ClientFormat) -> Value {
    if format == ClientFormat::OpencodeJson {
        if server.transport == "http" {
            let mut m = Map::new();
            m.insert("type".into(), json!("remote"));
            m.insert("url".into(), json!(server.url.as_deref().unwrap_or("")));
            if let Some(headers) = server.headers.as_ref().filter(|h| !h.is_empty()) {
                m.insert("headers".into(), json!(headers));
            }
            m.insert("enabled".into(), json!(true));
            return Value::Object(m);
        }
        let mut cmd_vec = Vec::new();
        if let Some(cmd) = server.command.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            cmd_vec.push(cmd.to_string());
        }
        if let Some(args) = server.args.as_ref() {
            cmd_vec.extend(args.iter().cloned());
        }
        let mut m = Map::new();
        m.insert("type".into(), json!("local"));
        m.insert("command".into(), json!(cmd_vec));
        if let Some(env) = server.env.as_ref().filter(|e| !e.is_empty()) {
            m.insert("environment".into(), json!(env));
        }
        m.insert("enabled".into(), json!(true));
        return Value::Object(m);
    }

    // Standard mcpServers JSON (Claude / Gemini / Cursor / Windsurf / Qoder / Antigravity)
    if server.transport == "http" {
        let mut m = Map::new();
        m.insert("type".into(), json!("http"));
        m.insert("url".into(), json!(server.url.as_deref().unwrap_or("")));
        if let Some(headers) = server.headers.as_ref().filter(|h| !h.is_empty()) {
            m.insert("headers".into(), json!(headers));
        }
        return Value::Object(m);
    }
    let mut m = Map::new();
    m.insert("command".into(), json!(server.command.as_deref().unwrap_or("")));
    if let Some(args) = server.args.as_ref().filter(|a| !a.is_empty()) {
        m.insert("args".into(), json!(args));
    }
    if let Some(env) = server.env.as_ref().filter(|e| !e.is_empty()) {
        m.insert("env".into(), json!(env));
    }
    Value::Object(m)
}

pub fn sync_to_client_path(
    path: &Path,
    spec: &HubClientSpec,
    servers: &[ManagedMcpServer],
    extra_prune_names: &[String],
) -> McpHubSyncClientResult {
    let mut to_write: Vec<&ManagedMcpServer> = Vec::new();
    let mut to_remove: HashSet<String> = extra_prune_names
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();

    for srv in servers {
        let name = srv.name.trim();
        if !is_valid_server_name(name) {
            continue;
        }
        let has_target_payload = if srv.transport == "http" {
            srv.url.as_deref().map(|s| !s.trim().is_empty()).unwrap_or(false)
        } else {
            srv.command.as_deref().map(|s| !s.trim().is_empty()).unwrap_or(false)
        };
        if srv.enabled && has_target_payload && server_applies_to_client(srv, spec.id) {
            to_remove.remove(name);
            to_write.push(srv);
        } else {
            to_remove.insert(name.to_string());
        }
    }

    let op_res: Result<(usize, usize), String> = (|| {
        match spec.format {
            ClientFormat::CodexToml => {
                let existing = if path.exists() {
                    fs::read_to_string(path).map_err(|e| format!("读取配置失败: {}", e))?
                } else {
                    String::new()
                };
                let mut replace_set = to_remove.clone();
                for s in &to_write {
                    replace_set.insert(s.name.trim().to_string());
                }
                let (mut cleaned, _) = remove_codex_toml_servers(&existing, &replace_set);
                let existing_names: HashSet<String> = parse_codex_toml_servers(&existing)
                    .into_iter()
                    .map(|s| s.name)
                    .collect();
                let removed_count = to_remove
                    .iter()
                    .filter(|n| existing_names.contains(*n))
                    .count();

                for s in &to_write {
                    let block = render_codex_toml_block(s);
                    if cleaned.is_empty() {
                        cleaned = block;
                    } else {
                        cleaned.push_str("\n\n");
                        cleaned.push_str(&block);
                    }
                }
                let final_text = if cleaned.is_empty() {
                    String::new()
                } else {
                    format!("{}\n", cleaned)
                };
                atomic_write_file(path, &final_text)?;
                Ok((to_write.len(), removed_count))
            }
            ClientFormat::JsonMcpServers | ClientFormat::OpencodeJson => {
                let mut root: Value = if path.exists() {
                    let raw = fs::read_to_string(path).map_err(|e| format!("读取配置失败: {}", e))?;
                    if raw.trim().is_empty() {
                        json!({})
                    } else {
                        serde_json::from_str(&raw)
                            .map_err(|e| format!("原配置文件 JSON 格式有误，已中止写入以防损坏: {}", e))?
                    }
                } else {
                    json!({})
                };
                if !root.is_object() {
                    return Err("原配置文件根节点不是 JSON 对象，已中止写入".into());
                }
                let section_key = if spec.format == ClientFormat::OpencodeJson {
                    "mcp"
                } else {
                    "mcpServers"
                };
                let obj = root.as_object_mut().unwrap();
                if !obj.get(section_key).map(|v| v.is_object()).unwrap_or(false) {
                    obj.insert(section_key.into(), json!({}));
                }
                let map = obj.get_mut(section_key).unwrap().as_object_mut().unwrap();
                let mut removed_count = 0usize;
                for name in &to_remove {
                    if map.remove(name).is_some() {
                        removed_count += 1;
                    }
                }
                for srv in &to_write {
                    map.insert(srv.name.trim().to_string(), build_json_entry(srv, spec.format));
                }
                let pretty = serde_json::to_string_pretty(&root)
                    .map_err(|e| format!("序列化 JSON 失败: {}", e))?;
                atomic_write_file(path, &format!("{}\n", pretty))?;
                Ok((to_write.len(), removed_count))
            }
        }
    })();

    match op_res {
        Ok((written_count, removed_count)) => McpHubSyncClientResult {
            client_id: spec.id.into(),
            client_name: spec.name.into(),
            config_path: path.to_string_lossy().to_string(),
            ok: true,
            written_count,
            removed_count,
            error: None,
        },
        Err(err) => McpHubSyncClientResult {
            client_id: spec.id.into(),
            client_name: spec.name.into(),
            config_path: path.to_string_lossy().to_string(),
            ok: false,
            written_count: 0,
            removed_count: 0,
            error: Some(err),
        },
    }
}

fn normalize_hub_config(mut hub: McpHubConfig) -> McpHubConfig {
    let mut seen_names: HashSet<String> = HashSet::new();
    let mut cleaned = Vec::new();
    let now = now_ms();
    for (idx, mut s) in hub.servers.into_iter().enumerate() {
        s.name = s.name.trim().to_string();
        if !is_valid_server_name(&s.name) {
            continue;
        }
        let lower = s.name.to_ascii_lowercase();
        if !seen_names.insert(lower) {
            continue;
        }
        if s.id.trim().is_empty() {
            s.id = format!("mcp-{}-{}", now, idx);
        }
        s.transport = if s.transport == "http" {
            "http".into()
        } else {
            "stdio".into()
        };
        if s.updated_at.is_none() {
            s.updated_at = Some(now);
        }
        cleaned.push(s);
    }
    hub.servers = cleaned;
    hub
}

// --- Axum HTTP Handlers ---

async fn build_gateway_summary(
    state: &Arc<AppState>,
    servers: &[ManagedMcpServer],
    statuses: &HashMap<String, McpUpstreamServerStatus>,
) -> Value {
    let (mcp_enabled, port) = {
        let cfg = state.config.read().await;
        let enabled = cfg.mcp.as_ref().map(|m| m.enabled).unwrap_or(true);
        let p = state.server_port.load(Ordering::Relaxed);
        (enabled, if p > 0 { p } else { 19527 })
    };
    let builtin_count = tool_definitions()
        .as_array()
        .map(|a| a.len())
        .unwrap_or(16);
    let enabled_server_count = servers.iter().filter(|s| s.enabled).count();
    let connected_server_count = statuses
        .values()
        .filter(|s| s.state == "connected")
        .count();
    let upstream_tool_count: usize = statuses
        .values()
        .filter(|s| s.state == "connected")
        .map(|s| s.tools.len())
        .sum();
    json!({
        "enabled": mcp_enabled,
        "endpoint": format!("http://127.0.0.1:{}/mcp", port),
        "authToken": state.auth_token,
        "builtinToolCount": builtin_count,
        "upstreamToolCount": upstream_tool_count,
        "connectedServerCount": connected_server_count,
        "enabledServerCount": enabled_server_count,
    })
}

pub async fn get_mcp_hub(State(state): State<Arc<AppState>>) -> Response {
    let hub = {
        let cfg = state.config.read().await;
        cfg.mcp_hub.clone().unwrap_or_default()
    };
    let statuses = state.mcp_gateway.get_statuses(&hub.servers).await;
    let gateway = build_gateway_summary(&state, &hub.servers, &statuses).await;

    Json(json!({
        "hub": hub,
        "gateway": gateway,
        "statuses": statuses,
    }))
    .into_response()
}

pub async fn update_mcp_hub(
    State(state): State<Arc<AppState>>,
    Json(body): Json<McpHubConfig>,
) -> Response {
    let normalized = normalize_hub_config(body);
    match state
        .commit_config(|cfg| {
            cfg.mcp_hub = Some(normalized);
            Ok(())
        })
        .await
    {
        Ok((cfg, ())) => {
            let hub = cfg.mcp_hub.unwrap_or_default();
            let statuses = state.mcp_gateway.get_statuses(&hub.servers).await;
            let gateway = build_gateway_summary(&state, &hub.servers, &statuses).await;
            Json(json!({
                "hub": hub,
                "gateway": gateway,
                "statuses": statuses,
            }))
            .into_response()
        }
        Err(e) => e.into_response(),
    }
}

pub async fn import_mcp_hub_from_clients(
    State(state): State<Arc<AppState>>,
    body: Option<Json<ImportHubReq>>,
) -> Response {
    let req = body.map(|b| b.0).unwrap_or_default();
    let Some(home) = home_dir_path() else {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "无法定位用户主目录" })),
        )
            .into_response();
    };
    let filter_ids = req.client_ids;
    let discovered: Vec<(String, ManagedMcpServer)> = tokio::task::spawn_blocking(move || {
        let mut found = Vec::new();
        for spec in HUB_CLIENT_SPECS {
            if let Some(ref ids) = filter_ids {
                if !ids.is_empty() && !ids.iter().any(|x| x == spec.id) {
                    continue;
                }
            }
            let path = resolve_client_path_in(&home, spec);
            for srv in read_client_servers(&path, spec.format) {
                found.push((spec.name.to_string(), srv));
            }
        }
        found
    })
    .await
    .unwrap_or_default();

    let commit_res = state
        .commit_config(|cfg| {
            let mut hub = cfg.mcp_hub.clone().unwrap_or_default();
            let mut existing_lower: HashSet<String> = hub
                .servers
                .iter()
                .map(|s| s.name.trim().to_ascii_lowercase())
                .collect();
            let mut imported = 0usize;
            let mut skipped = 0usize;
            let now = now_ms();

            for (source_client, mut srv) in discovered {
                let lower = srv.name.trim().to_ascii_lowercase();
                if lower.is_empty() || lower == "servicedeck" || existing_lower.contains(&lower) {
                    skipped += 1;
                    continue;
                }
                existing_lower.insert(lower);
                srv.id = format!("mcp-imp-{}-{}", now, imported);
                if srv.description.is_none() {
                    srv.description = Some(format!("从 {} 导入", source_client));
                }
                srv.updated_at = Some(now);
                hub.servers.push(srv);
                imported += 1;
            }
            cfg.mcp_hub = Some(hub);
            Ok((imported, skipped))
        })
        .await;

    match commit_res {
        Ok((cfg, (imported_count, skipped_count))) => {
            let hub = cfg.mcp_hub.unwrap_or_default();
            let statuses = state.mcp_gateway.get_statuses(&hub.servers).await;
            let gateway = build_gateway_summary(&state, &hub.servers, &statuses).await;
            Json(json!({
                "ok": true,
                "importedCount": imported_count,
                "skippedCount": skipped_count,
                "hub": hub,
                "gateway": gateway,
                "statuses": statuses,
            }))
            .into_response()
        }
        Err(e) => e.into_response(),
    }
}

pub async fn test_mcp_hub_server(
    State(state): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
) -> Response {
    let hub = {
        let cfg = state.config.read().await;
        cfg.mcp_hub.clone().unwrap_or_default()
    };
    let Some(srv) = hub.servers.iter().find(|s| s.id == id).cloned() else {
        return err_json(StatusCode::NOT_FOUND, "未找到对应的 MCP Server");
    };
    let port = state.server_port.load(Ordering::Relaxed);
    let status = state.mcp_gateway.refresh_server(&srv, port, true).await;
    let statuses = state.mcp_gateway.get_statuses(&hub.servers).await;
    let gateway = build_gateway_summary(&state, &hub.servers, &statuses).await;
    let ok = status.state == "connected";
    Json(json!({
        "ok": ok,
        "status": status,
        "gateway": gateway,
    }))
    .into_response()
}

pub async fn refresh_mcp_hub_gateway(State(state): State<Arc<AppState>>) -> Response {
    let hub = {
        let cfg = state.config.read().await;
        cfg.mcp_hub.clone().unwrap_or_default()
    };
    let port = state.server_port.load(Ordering::Relaxed);
    let statuses = state.mcp_gateway.refresh_all(&hub.servers, port, true).await;
    let gateway = build_gateway_summary(&state, &hub.servers, &statuses).await;
    Json(json!({
        "ok": true,
        "gateway": gateway,
        "statuses": statuses,
    }))
    .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_tmp_home(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("sd-mcphub-{}-{}", label, nanos));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn sync_and_import_preserve_unrelated_settings_across_json_toml_and_opencode() {
        let home = make_tmp_home("all");
        let claude_spec = HUB_CLIENT_SPECS.iter().find(|s| s.id == "claude").unwrap();
        let codex_spec = HUB_CLIENT_SPECS.iter().find(|s| s.id == "codex").unwrap();
        let oc_spec = HUB_CLIENT_SPECS.iter().find(|s| s.id == "opencode").unwrap();

        let claude_path = resolve_client_path_in(&home, claude_spec);
        fs::write(
            &claude_path,
            r#"{"numStartups": 42, "mcpServers": {"manual_keep": {"command": "echo"}}}"#,
        )
        .unwrap();

        let codex_path = resolve_client_path_in(&home, codex_spec);
        fs::create_dir_all(codex_path.parent().unwrap()).unwrap();
        fs::write(
            &codex_path,
            "model = \"gpt-5\"\n\n[mcp_servers.manual_keep]\ncommand = \"echo\"\n",
        )
        .unwrap();

        let oc_path = resolve_client_path_in(&home, oc_spec);
        fs::create_dir_all(oc_path.parent().unwrap()).unwrap();
        fs::write(&oc_path, r#"{"theme": "dark"}"#).unwrap();

        let mut env_map = HashMap::new();
        env_map.insert("API_KEY".into(), "secret123".into());
        let mut hdr_map = HashMap::new();
        hdr_map.insert("Authorization".into(), "Bearer tok".into());

        let servers = vec![
            ManagedMcpServer {
                id: "1".into(),
                name: "context7".into(),
                description: None,
                transport: "stdio".into(),
                enabled: true,
                command: Some("npx".into()),
                args: Some(vec!["-y".into(), "@upstash/context7-mcp".into()]),
                env: Some(env_map),
                url: None,
                headers: None,
                target_client_ids: None,
                updated_at: None,
            },
            ManagedMcpServer {
                id: "2".into(),
                name: "remote_api".into(),
                description: None,
                transport: "http".into(),
                enabled: true,
                command: None,
                args: None,
                env: None,
                url: Some("http://127.0.0.1:19527/mcp".into()),
                headers: Some(hdr_map),
                target_client_ids: None,
                updated_at: None,
            },
        ];

        let r1 = sync_to_client_path(&claude_path, claude_spec, &servers, &[]);
        assert!(r1.ok && r1.written_count == 2);
        let claude_json: Value = serde_json::from_str(&fs::read_to_string(&claude_path).unwrap()).unwrap();
        assert_eq!(claude_json["numStartups"], 42);
        assert!(claude_json["mcpServers"]["manual_keep"].is_object());
        assert_eq!(claude_json["mcpServers"]["context7"]["command"], "npx");
        assert_eq!(claude_json["mcpServers"]["remote_api"]["url"], "http://127.0.0.1:19527/mcp");

        let r2 = sync_to_client_path(&codex_path, codex_spec, &servers, &[]);
        assert!(r2.ok && r2.written_count == 2);
        let codex_raw = fs::read_to_string(&codex_path).unwrap();
        assert!(codex_raw.contains("model = \"gpt-5\""));
        let parsed_codex = parse_codex_toml_servers(&codex_raw);
        assert_eq!(parsed_codex.len(), 3);
        assert!(parsed_codex.iter().any(|s| s.name == "manual_keep"));
        assert!(parsed_codex.iter().any(|s| s.name == "context7" && s.command.as_deref() == Some("npx")));
        assert!(parsed_codex.iter().any(|s| s.name == "remote_api" && s.url.as_deref() == Some("http://127.0.0.1:19527/mcp")));

        let r3 = sync_to_client_path(&oc_path, oc_spec, &servers, &[]);
        assert!(r3.ok && r3.written_count == 2);
        let oc_raw = fs::read_to_string(&oc_path).unwrap();
        let oc_json: Value = serde_json::from_str(&oc_raw).unwrap();
        assert_eq!(oc_json["theme"], "dark");
        let parsed_oc = parse_json_mcp_servers(&oc_raw, ClientFormat::OpencodeJson);
        assert_eq!(parsed_oc.len(), 2);

        // Disabling context7 removes ONLY context7 while preserving manual_keep & remote_api
        let mut servers_disabled = servers.clone();
        servers_disabled[0].enabled = false;
        let r2_prune = sync_to_client_path(&codex_path, codex_spec, &servers_disabled, &[]);
        assert!(r2_prune.ok && r2_prune.removed_count == 1);
        let parsed_after = parse_codex_toml_servers(&fs::read_to_string(&codex_path).unwrap());
        assert!(!parsed_after.iter().any(|s| s.name == "context7"));
        assert!(parsed_after.iter().any(|s| s.name == "manual_keep"));
        assert!(parsed_after.iter().any(|s| s.name == "remote_api"));

        let _ = fs::remove_dir_all(&home);
    }
}
