use axum::extract::Query;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::time::Duration;

const ZH_QUERY_MAP: &[(&str, &str)] = &[
    ("数据库", "sql database"),
    ("查表", "sql mysql postgres"),
    ("缓存", "redis"),
    ("浏览器", "browser playwright"),
    ("抓包", "chrome devtools"),
    ("文件", "filesystem"),
    ("目录", "filesystem"),
    ("容器", "docker"),
    ("搜索", "search"),
    ("联网", "web search"),
    ("网页", "fetch web"),
    ("文档", "docs"),
    ("笔记", "notion"),
    ("时间", "time"),
    ("仓库", "git github"),
    ("记忆", "memory"),
];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpOnlineSearchItem {
    pub id: String,
    pub source: String,
    pub name: String,
    pub title: String,
    pub description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub homepage_url: Option<String>,
    pub transport: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub args: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub env: Option<HashMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub headers: Option<HashMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requires_config: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub config_hint: Option<String>,
}

#[derive(Debug, Deserialize, Default)]
pub struct OnlineSearchQuery {
    pub q: Option<String>,
    pub source: Option<String>,
}

pub fn normalize_online_mcp_query(raw: &str) -> String {
    let mut q = raw.trim().to_string();
    for (zh, en) in ZH_QUERY_MAP {
        if q.contains(zh) {
            q = q.replace(zh, &format!(" {} ", en));
        }
    }
    q.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn short_server_key(raw: &str) -> String {
    let after_slash = raw.rsplit('/').next().unwrap_or(raw);
    let lower = after_slash.to_ascii_lowercase();
    let stripped = lower
        .strip_prefix("mcp-server-")
        .unwrap_or(&lower);
    let stripped = stripped
        .strip_suffix("-mcp-server")
        .unwrap_or(stripped);
    let mut out = String::new();
    let mut prev_dash = false;
    for c in stripped.chars() {
        if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
            out.push(c);
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "mcp-server".into()
    } else {
        trimmed
    }
}

fn parse_official_registry_items(root: &Value) -> Vec<McpOnlineSearchItem> {
    let Some(servers) = root.get("servers").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    let mut seen = HashSet::new();

    for entry in servers {
        let Some(srv) = entry.get("server").and_then(|v| v.as_object()) else {
            continue;
        };
        let raw_name = srv
            .get("name")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");
        if raw_name.is_empty() {
            continue;
        }
        let description = srv
            .get("description")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("")
            .to_string();
        let version = srv
            .get("version")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let homepage_url = srv
            .get("websiteUrl")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                srv.get("repository")
                    .and_then(|r| r.get("url"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
            .map(str::to_string);
        let title = srv
            .get("title")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                srv.get("_meta")
                    .and_then(|m| m.get("io.modelcontextprotocol.registry/publisher-provided"))
                    .and_then(|p| p.get("title"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
            .unwrap_or(raw_name)
            .to_string();

        let packages = srv
            .get("packages")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let remotes = srv
            .get("remotes")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();

        let mut built: Option<McpOnlineSearchItem> = None;

        let pick_pkg = |target: &str| {
            packages.iter().find(|p| {
                let rt = p
                    .get("registryType")
                    .or_else(|| p.get("registry_type"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                rt.eq_ignore_ascii_case(target)
            })
        };

        if let Some(pkg) = pick_pkg("npm").or_else(|| pick_pkg("pypi")).or_else(|| pick_pkg("oci")) {
            let reg_type = pkg
                .get("registryType")
                .or_else(|| pkg.get("registry_type"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            let ident = pkg
                .get("identifier")
                .or_else(|| pkg.get("name"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            if !ident.is_empty() {
                let (command, args) = if reg_type == "pypi" {
                    ("uvx".to_string(), vec![ident.to_string()])
                } else if reg_type == "oci" {
                    (
                        "docker".to_string(),
                        vec!["run".into(), "-i".into(), "--rm".into(), ident.to_string()],
                    )
                } else {
                    ("npx".to_string(), vec!["-y".into(), ident.to_string()])
                };

                let mut env_map = HashMap::new();
                let mut required_names = Vec::new();
                if let Some(evs) = pkg.get("environmentVariables").and_then(|v| v.as_array()) {
                    for ev in evs {
                        if let Some(ev_name) = ev.get("name").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
                            let def_val = ev.get("default").and_then(|v| v.as_str()).unwrap_or("").to_string();
                            env_map.insert(ev_name.to_string(), def_val);
                            if ev.get("isRequired").and_then(|v| v.as_bool()).unwrap_or(false) {
                                required_names.push(ev_name.to_string());
                            }
                        }
                    }
                }
                let has_env = !env_map.is_empty();
                let hint = if !required_names.is_empty() {
                    Some(format!("需要配置环境变量: {}", required_names.join(", ")))
                } else if has_env {
                    Some("可按需填写下方环境变量后保存连接".to_string())
                } else {
                    None
                };

                built = Some(McpOnlineSearchItem {
                    id: format!("reg:{}", raw_name),
                    source: "registry".into(),
                    name: short_server_key(raw_name),
                    title: title.clone(),
                    description: if description.is_empty() { raw_name.to_string() } else { description.clone() },
                    version: version.clone(),
                    homepage_url: homepage_url.clone(),
                    transport: "stdio".into(),
                    command: Some(command),
                    args: Some(args),
                    env: if has_env { Some(env_map) } else { None },
                    url: None,
                    headers: None,
                    requires_config: Some(!required_names.is_empty() || has_env),
                    config_hint: hint,
                });
            }
        }

        if built.is_none() && !remotes.is_empty() {
            let rem = remotes
                .iter()
                .find(|r| {
                    r.get("type")
                        .and_then(|v| v.as_str())
                        .map(|t| t.contains("http"))
                        .unwrap_or(false)
                })
                .or_else(|| remotes.first());
            if let Some(rem) = rem {
                let url = rem.get("url").and_then(|v| v.as_str()).map(str::trim).unwrap_or("");
                if url.starts_with("http://") || url.starts_with("https://") {
                    let mut hdr_map = HashMap::new();
                    let mut req_hdrs = Vec::new();
                    if let Some(hdrs) = rem.get("headers").and_then(|v| v.as_array()) {
                        for h in hdrs {
                            if let Some(hn) = h.get("name").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
                                let hv = h.get("value").and_then(|v| v.as_str()).unwrap_or("").to_string();
                                hdr_map.insert(hn.to_string(), hv);
                                if h.get("isRequired").and_then(|v| v.as_bool()).unwrap_or(false)
                                    || hn.eq_ignore_ascii_case("authorization")
                                {
                                    req_hdrs.push(hn.to_string());
                                }
                            }
                        }
                    }
                    let has_hdrs = !hdr_map.is_empty();
                    let hint = if has_hdrs {
                        let list = if req_hdrs.is_empty() {
                            hdr_map.keys().cloned().collect::<Vec<_>>().join(", ")
                        } else {
                            req_hdrs.join(", ")
                        };
                        Some(format!("请填写远程 MCP 所需的请求头 ({})", list))
                    } else {
                        None
                    };
                    built = Some(McpOnlineSearchItem {
                        id: format!("reg:{}", raw_name),
                        source: "registry".into(),
                        name: short_server_key(raw_name),
                        title,
                        description: if description.is_empty() { raw_name.to_string() } else { description },
                        version,
                        homepage_url,
                        transport: "http".into(),
                        command: None,
                        args: None,
                        env: None,
                        url: Some(url.to_string()),
                        headers: if has_hdrs { Some(hdr_map) } else { None },
                        requires_config: Some(has_hdrs),
                        config_hint: hint,
                    });
                }
            }
        }

        if let Some(item) = built {
            let dedup = if item.transport == "http" {
                format!("http:{}", item.url.as_deref().unwrap_or(""))
            } else {
                format!(
                    "cmd:{}:{}",
                    item.command.as_deref().unwrap_or(""),
                    item.args.as_deref().unwrap_or(&[]).join(" ")
                )
            };
            if seen.insert(dedup) {
                out.push(item);
            }
        }
    }
    out
}

fn parse_npm_search_items(root: &Value) -> Vec<McpOnlineSearchItem> {
    let Some(objects) = root.get("objects").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for obj in objects {
        let Some(pkg) = obj.get("package").and_then(|v| v.as_object()) else {
            continue;
        };
        let pkg_name = pkg
            .get("name")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");
        if pkg_name.is_empty() {
            continue;
        }
        let desc = pkg
            .get("description")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");
        let version = pkg
            .get("version")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let homepage_url = pkg
            .get("links")
            .and_then(|l| {
                l.get("repository")
                    .or_else(|| l.get("homepage"))
                    .or_else(|| l.get("npm"))
            })
            .and_then(|v| v.as_str())
            .map(str::to_string);

        out.push(McpOnlineSearchItem {
            id: format!("npm:{}", pkg_name),
            source: "npm".into(),
            name: short_server_key(pkg_name),
            title: pkg_name.to_string(),
            description: if desc.is_empty() { pkg_name.to_string() } else { desc.to_string() },
            version,
            homepage_url,
            transport: "stdio".into(),
            command: Some("npx".into()),
            args: Some(vec!["-y".into(), pkg_name.to_string()]),
            env: None,
            url: None,
            headers: None,
            requires_config: Some(true),
            config_hint: Some(format!(
                "来自 npm ({})：如该 MCP 需要数据库连接串或 API Key，请在保存前补充 args 或环境变量",
                pkg_name
            )),
        });
    }
    out
}

async fn fetch_json_url(client: &reqwest::Client, url: reqwest::Url) -> Result<Value, String> {
    let resp = client
        .get(url)
        .header("Accept", "application/json")
        .header("User-Agent", "ServiceDeck-MCP-Hub/1.0")
        .timeout(Duration::from_secs(8))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("HTTP {}", status.as_u16()));
    }
    let text = resp.text().await.map_err(|e| e.to_string())?;
    serde_json::from_str::<Value>(&text).map_err(|e| format!("JSON 解析失败: {}", e))
}

pub async fn search_online_mcp_hub(Query(q): Query<OnlineSearchQuery>) -> Response {
    let raw = q.q.unwrap_or_default();
    let normalized = normalize_online_mcp_query(&raw);
    if normalized.is_empty() {
        return Json(json!({ "query": "", "items": [], "warnings": [] })).into_response();
    }
    let source = q.source.unwrap_or_else(|| "all".into());
    let want_reg = source == "all" || source == "registry";
    let want_npm = source == "all" || source == "npm";

    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(6))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new());

    let reg_fut = {
        let client = client.clone();
        let norm = normalized.clone();
        async move {
            if !want_reg {
                return (Vec::new(), None);
            }
            let Ok(url) = reqwest::Url::parse_with_params(
                "https://registry.modelcontextprotocol.io/v0.1/servers",
                &[
                    ("search", norm.as_str()),
                    ("limit", "15"),
                    ("version", "latest"),
                ],
            ) else {
                return (Vec::new(), Some("构造官方注册表 URL 失败".to_string()));
            };
            match fetch_json_url(&client, url).await {
                Ok(val) => (parse_official_registry_items(&val), None),
                Err(e) => (Vec::new(), Some(format!("MCP 官方注册表查询失败: {}", e))),
            }
        }
    };

    let npm_fut = {
        let client = client.clone();
        let norm = normalized.clone();
        async move {
            if !want_npm {
                return (Vec::new(), None);
            }
            let npm_q = if norm.to_ascii_lowercase().contains("mcp") {
                norm
            } else {
                format!("{} mcp", norm)
            };
            let Ok(url) = reqwest::Url::parse_with_params(
                "https://registry.npmjs.org/-/v1/search",
                &[("text", npm_q.as_str()), ("size", "15")],
            ) else {
                return (Vec::new(), Some("构造 npm 查询 URL 失败".to_string()));
            };
            match fetch_json_url(&client, url).await {
                Ok(val) => (parse_npm_search_items(&val), None),
                Err(e) => (Vec::new(), Some(format!("npm 源查询失败: {}", e))),
            }
        }
    };

    let ((reg_items, reg_warn), (npm_items, npm_warn)) = tokio::join!(reg_fut, npm_fut);
    let mut warnings = Vec::new();
    if let Some(w) = reg_warn {
        warnings.push(w);
    }
    if let Some(w) = npm_warn {
        warnings.push(w);
    }

    let mut merged = Vec::new();
    let mut seen = HashSet::new();
    for item in reg_items.into_iter().chain(npm_items.into_iter()) {
        let dedup = if item.transport == "http" {
            format!("http:{}", item.url.as_deref().unwrap_or(""))
        } else {
            format!(
                "cmd:{}:{}",
                item.command.as_deref().unwrap_or(""),
                item.args.as_deref().unwrap_or(&[]).join(" ")
            )
        };
        if seen.insert(dedup) {
            merged.push(item);
        }
    }

    Json(json!({
        "query": normalized,
        "items": merged,
        "warnings": warnings,
    }))
    .into_response()
}
