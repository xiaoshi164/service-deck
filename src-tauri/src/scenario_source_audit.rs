use crate::frontend_analyzer::{
    is_service_frontend_dev_server, resolve_effective_service_base_path,
};
use crate::models::{
    GroupScenarioSourceVerification, ServiceConfig, ServiceType, VerifiedBackendEndpoint,
    VerifiedFrontendApiCall, VerifiedFrontendRoute,
};
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

const SKIP_DIRS: &[&str] = &[
    "node_modules",
    ".git",
    "dist",
    "build",
    "target",
    ".next",
    ".nuxt",
    ".output",
    "coverage",
    ".cache",
    ".idea",
    ".vscode",
    "vendor",
    "__pycache__",
];

const GENERIC_GOAL_STOPWORDS: &[&str] = &[
    "测试", "验证", "场景", "跨端", "跨服务", "全链路", "业务", "流程", "功能", "页面",
    "界面", "前端", "后端", "服务端", "客户端", "移动端", "管理端", "管理后台", "后台",
    "门户", "小程序", "接口", "请求", "响应", "数据", "状态", "结果", "预期", "断言",
    "打开", "访问", "进入", "点击", "输入", "填写", "提交", "保存", "确认", "取消",
    "查询", "列表", "详情", "新增", "创建", "修改", "编辑", "删除", "登录", "登出",
    "账号", "密码", "用户", "管理员", "成功", "失败", "异常", "报错", "错误", "提示",
    "显示", "展示", "跳转", "返回", "确保", "没有", "正常", "完成", "进行", "通过",
    "系统", "模块", "服务",
];

fn walk_source_files(root_dir: &Path, allowed_exts: &[&str], max_files: usize) -> Vec<PathBuf> {
    let mut results = Vec::new();
    if !root_dir.exists() || !root_dir.is_dir() {
        return results;
    }

    let mut queue = std::collections::VecDeque::new();
    let src_dir = root_dir.join("src");
    let pub_dir = root_dir.join("public");
    if src_dir.exists() {
        queue.push_back(src_dir);
    }
    if pub_dir.exists() {
        queue.push_back(pub_dir);
    }
    if queue.is_empty() {
        queue.push_back(root_dir.to_path_buf());
    } else if let Ok(rd) = fs::read_dir(root_dir) {
        for entry in rd.flatten() {
            let p = entry.path();
            if p.is_file() {
                if let Some(ext) = p.extension().and_then(|e| e.to_str()) {
                    let ext_lower = ext.to_ascii_lowercase();
                    if allowed_exts.iter().any(|a| *a == ext_lower) {
                        results.push(p);
                    }
                }
            }
        }
    }

    while let Some(dir) = queue.pop_front() {
        if results.len() >= max_files {
            break;
        }
        let Ok(rd) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in rd.flatten() {
            if results.len() >= max_files {
                break;
            }
            let fname = entry.file_name().to_string_lossy().to_string();
            if fname.starts_with('.') {
                continue;
            }
            let p = entry.path();
            if p.is_dir() {
                let lower = fname.to_ascii_lowercase();
                if SKIP_DIRS.contains(&lower.as_str())
                    || lower == "test"
                    || lower == "tests"
                    || lower == "__tests__"
                {
                    continue;
                }
                queue.push_back(p);
            } else if p.is_file() {
                if let Some(ext) = p.extension().and_then(|e| e.to_str()) {
                    let ext_lower = ext.to_ascii_lowercase();
                    if allowed_exts.iter().any(|a| *a == ext_lower) {
                        results.push(p);
                    }
                }
            }
        }
    }
    results
}

fn join_api_paths(prefix: &str, sub: &str) -> String {
    let p = prefix.trim().trim_end_matches('/');
    let s = sub.trim();
    if p.is_empty() && s.is_empty() {
        return "/".into();
    }
    if p.is_empty() {
        return if s.starts_with('/') { s.into() } else { format!("/{}", s) };
    }
    if s.is_empty() || s == "/" {
        return if p.starts_with('/') { p.into() } else { format!("/{}", p) };
    }
    let full = format!("{}/{}", p, s.trim_start_matches('/'));
    if full.starts_with('/') { full } else { format!("/{}", full) }
}

fn normalize_endpoint_for_match(raw_path: &str) -> String {
    static INTERP_RE: OnceLock<Regex> = OnceLock::new();
    static BRACE_RE: OnceLock<Regex> = OnceLock::new();
    static COLON_RE: OnceLock<Regex> = OnceLock::new();

    let mut s = raw_path.trim().to_string();
    if s.to_ascii_lowercase().starts_with("http://") || s.to_ascii_lowercase().starts_with("https://") {
        if let Ok(u) = reqwest::Url::parse(&s) {
            s = u.path().to_string();
        }
    }
    if let Some(idx) = s.find(['?', '#']) {
        s.truncate(idx);
    }
    let interp_re = INTERP_RE.get_or_init(|| Regex::new(r"\$\{[^}]+\}").unwrap());
    let brace_re = BRACE_RE.get_or_init(|| Regex::new(r"\{[^}]+\}").unwrap());
    let colon_re = COLON_RE.get_or_init(|| Regex::new(r":[A-Za-z_][A-Za-z0-9_]*").unwrap());

    s = interp_re.replace_all(&s, "*").to_string();
    s = brace_re.replace_all(&s, "*").to_string();
    s = colon_re.replace_all(&s, "*").to_string();
    while s.contains("//") {
        s = s.replace("//", "/");
    }
    let trimmed = s.trim_end_matches('/');
    let out = if trimmed.is_empty() {
        "/".to_string()
    } else if trimmed.starts_with('/') {
        trimmed.to_string()
    } else {
        format!("/{}", trimmed)
    };
    out.to_ascii_lowercase()
}

fn extract_tail_segments(norm_path: &str) -> Vec<&str> {
    static VER_RE: OnceLock<Regex> = OnceLock::new();
    let ver_re = VER_RE.get_or_init(|| Regex::new(r"^v\d+$").unwrap());
    norm_path
        .split('/')
        .filter(|seg| !seg.is_empty() && *seg != "*" && *seg != "api" && !ver_re.is_match(seg))
        .collect()
}

fn endpoints_likely_match(backend_path: &str, frontend_path: &str) -> bool {
    let b_norm = normalize_endpoint_for_match(backend_path);
    let f_norm = normalize_endpoint_for_match(frontend_path);
    if b_norm == f_norm && b_norm != "/" {
        return true;
    }
    if b_norm.len() > 3 && f_norm.ends_with(&b_norm) {
        return true;
    }
    if f_norm.len() > 3 && b_norm.ends_with(&f_norm) {
        return true;
    }

    let b_segs = extract_tail_segments(&b_norm);
    let f_segs = extract_tail_segments(&f_norm);
    if b_segs.is_empty() || f_segs.is_empty() {
        return false;
    }
    if b_segs.len() >= 2 && f_segs.len() >= 2 {
        let bl2 = format!("{}/{}", b_segs[b_segs.len() - 2], b_segs[b_segs.len() - 1]);
        let fl2 = format!("{}/{}", f_segs[f_segs.len() - 2], f_segs[f_segs.len() - 1]);
        if bl2 == fl2 {
            return true;
        }
    }
    let b_last = b_segs[b_segs.len() - 1];
    let f_last = f_segs[f_segs.len() - 1];
    const GENERIC_TAILS: &[&str] = &[
        "list", "detail", "create", "update", "delete", "remove", "export", "import", "status", "config",
    ];
    b_last == f_last && b_last.len() >= 7 && !GENERIC_TAILS.contains(&b_last)
}

fn extract_spring_annotation_path(line: &str) -> Option<String> {
    static NAMED_RE: OnceLock<Regex> = OnceLock::new();
    static DIRECT_RE: OnceLock<Regex> = OnceLock::new();
    static EMPTY_PAREN_RE: OnceLock<Regex> = OnceLock::new();

    let named_re = NAMED_RE.get_or_init(|| Regex::new(r#"\b(?:value|path)\s*=\s*(?:\{\s*)?"([^"]*)""#).unwrap());
    if let Some(caps) = named_re.captures(line) {
        return Some(caps[1].to_string());
    }
    let direct_re = DIRECT_RE.get_or_init(|| Regex::new(r#"@\w+Mapping\s*\(\s*(?:\{\s*)?"([^"]*)""#).unwrap());
    if let Some(caps) = direct_re.captures(line) {
        return Some(caps[1].to_string());
    }
    let empty_re = EMPTY_PAREN_RE.get_or_init(|| Regex::new(r"@\w+Mapping\s*\(\s*\)").unwrap());
    if (line.contains("Mapping") && !line.contains('(')) || empty_re.is_match(line) {
        return Some(String::new());
    }
    None
}

pub fn scan_backend_service_endpoints(svc: &ServiceConfig) -> Vec<VerifiedBackendEndpoint> {
    let root = Path::new(&svc.cwd);
    if svc.cwd.trim().is_empty() || !root.exists() {
        return Vec::new();
    }
    let files = walk_source_files(root, &["java", "kt", "ts", "js", "mjs", "cjs", "py", "go"], 250);
    let mut endpoints = Vec::new();

    static SPRING_OP_RE: OnceLock<Regex> = OnceLock::new();
    static SPRING_OP2_RE: OnceLock<Regex> = OnceLock::new();
    static DOC_RE: OnceLock<Regex> = OnceLock::new();
    static CLASS_RE: OnceLock<Regex> = OnceLock::new();
    static MAP_RE: OnceLock<Regex> = OnceLock::new();
    static REQ_METHOD_RE: OnceLock<Regex> = OnceLock::new();
    static PY_RE: OnceLock<Regex> = OnceLock::new();
    static GO_RE: OnceLock<Regex> = OnceLock::new();
    static EXP_RE: OnceLock<Regex> = OnceLock::new();
    static NEST_CTRL_RE: OnceLock<Regex> = OnceLock::new();
    static NEST_METH_RE: OnceLock<Regex> = OnceLock::new();

    let op1_re = SPRING_OP_RE.get_or_init(|| Regex::new(r#"@ApiOperation\s*\(\s*(?:value\s*=\s*)?"([^"]+)""#).unwrap());
    let op2_re = SPRING_OP2_RE.get_or_init(|| Regex::new(r#"@Operation\s*\([^)]*summary\s*=\s*"([^"]+)""#).unwrap());
    let doc_re = DOC_RE.get_or_init(|| Regex::new(r"^(?://|\*+|/\*\*+)\s*([^@*/][^*\r\n]{1,60})").unwrap());
    let class_re = CLASS_RE.get_or_init(|| Regex::new(r"\bclass\s+\w+").unwrap());
    let map_re = MAP_RE.get_or_init(|| Regex::new(r"@(Get|Post|Put|Delete|Patch|Request)Mapping\b").unwrap());
    let rm_re = REQ_METHOD_RE.get_or_init(|| Regex::new(r"RequestMethod\.(GET|POST|PUT|DELETE|PATCH)").unwrap());
    let py_re = PY_RE.get_or_init(|| Regex::new(r#"(?i)@[\w.]+\.(get|post|put|delete|patch|route)\s*\(\s*['"](/[^'"]*)['"]"#).unwrap());
    let go_re = GO_RE.get_or_init(|| Regex::new(r#"\.(GET|POST|PUT|DELETE|PATCH)\s*\(\s*"(/[^"]*)""#).unwrap());
    let exp_re = EXP_RE.get_or_init(|| Regex::new(r#"(?i)\b(?:app|router|server|fastify)\s*\.\s*(get|post|put|delete|patch)\s*\(\s*['"`](/[^'"`]*)['"`]"#).unwrap());
    let nest_ctrl_re = NEST_CTRL_RE.get_or_init(|| Regex::new(r#"@Controller\s*\(\s*['"`]([^'"`]*)['"`]\s*\)"#).unwrap());
    let nest_meth_re = NEST_METH_RE.get_or_init(|| Regex::new(r#"@(Get|Post|Put|Delete|Patch)\s*\(\s*(?:['"`]([^'"`]*)['"`])?\s*\)"#).unwrap());

    for file in files {
        let Ok(meta) = fs::metadata(&file) else { continue };
        if meta.len() > 512_000 {
            continue;
        }
        let Ok(content) = fs::read_to_string(&file) else { continue };
        let rel_file = file
            .strip_prefix(root)
            .unwrap_or(&file)
            .to_string_lossy()
            .replace('\\', "/");
        let ext = file
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let lines: Vec<&str> = content.lines().collect();

        if ext == "java" || ext == "kt" {
            if !content.contains("Controller") && !content.contains("Mapping") {
                continue;
            }
            let mut class_prefix = String::new();
            let mut recent_summary: Option<String> = None;
            for (i, raw_line) in lines.iter().enumerate() {
                let line = raw_line.trim();
                if let Some(caps) = op1_re.captures(line).or_else(|| op2_re.captures(line)) {
                    recent_summary = Some(caps[1].trim().to_string());
                } else if let Some(caps) = doc_re.captures(line) {
                    let cand = caps[1].trim_end_matches(['*', '/']).trim();
                    if !cand.is_empty() && !cand.starts_with("author") && !cand.starts_with("date") {
                        recent_summary = Some(cand.to_string());
                    }
                }
                if class_re.is_match(line) {
                    let start = i.saturating_sub(6);
                    for item in lines.iter().take(i + 1).skip(start) {
                        if item.contains("@RequestMapping") {
                            if let Some(p) = extract_spring_annotation_path(item) {
                                class_prefix = p;
                            }
                        }
                    }
                    recent_summary = None;
                    continue;
                }
                if let Some(caps) = map_re.captures(line) {
                    let end = (i + 4).min(lines.len());
                    let next_joined = lines[i..end].join(" ");
                    if class_re.is_match(&next_joined) {
                        continue;
                    }
                    let mut sub_path = extract_spring_annotation_path(line);
                    if sub_path.is_none() && i + 1 < lines.len() {
                        sub_path = extract_spring_annotation_path(&format!("{} {}", line, lines[i + 1].trim()));
                    }
                    if let Some(sp) = sub_path {
                        let mut method = caps[1].to_ascii_uppercase();
                        if method == "REQUEST" {
                            method = rm_re
                                .captures(&next_joined)
                                .map(|c| c[1].to_string())
                                .unwrap_or_else(|| "ANY".into());
                        }
                        endpoints.push(VerifiedBackendEndpoint {
                            service_id: svc.id.clone(),
                            service_name: svc.name.clone(),
                            method,
                            path: join_api_paths(&class_prefix, &sp),
                            file: rel_file.clone(),
                            line: i + 1,
                            summary: recent_summary.take(),
                        });
                    }
                }
            }
        } else if ext == "py" {
            for (i, line) in lines.iter().enumerate() {
                if let Some(caps) = py_re.captures(line) {
                    let m_up = caps[1].to_ascii_uppercase();
                    endpoints.push(VerifiedBackendEndpoint {
                        service_id: svc.id.clone(),
                        service_name: svc.name.clone(),
                        method: if m_up == "ROUTE" { "ANY".into() } else { m_up },
                        path: caps[2].to_string(),
                        file: rel_file.clone(),
                        line: i + 1,
                        summary: None,
                    });
                }
            }
        } else if ext == "go" {
            for (i, line) in lines.iter().enumerate() {
                if let Some(caps) = go_re.captures(line) {
                    endpoints.push(VerifiedBackendEndpoint {
                        service_id: svc.id.clone(),
                        service_name: svc.name.clone(),
                        method: caps[1].to_ascii_uppercase(),
                        path: caps[2].to_string(),
                        file: rel_file.clone(),
                        line: i + 1,
                        summary: None,
                    });
                }
            }
        } else {
            let nest_prefix = nest_ctrl_re
                .captures(&content)
                .map(|c| c[1].to_string())
                .unwrap_or_default();
            for (i, line) in lines.iter().enumerate() {
                if let Some(caps) = exp_re.captures(line) {
                    endpoints.push(VerifiedBackendEndpoint {
                        service_id: svc.id.clone(),
                        service_name: svc.name.clone(),
                        method: caps[1].to_ascii_uppercase(),
                        path: caps[2].to_string(),
                        file: rel_file.clone(),
                        line: i + 1,
                        summary: None,
                    });
                    continue;
                }
                if let Some(caps) = nest_meth_re.captures(line) {
                    let sub = caps.get(2).map(|m| m.as_str()).unwrap_or("");
                    if !nest_prefix.is_empty() || !sub.is_empty() {
                        endpoints.push(VerifiedBackendEndpoint {
                            service_id: svc.id.clone(),
                            service_name: svc.name.clone(),
                            method: caps[1].to_ascii_uppercase(),
                            path: join_api_paths(&nest_prefix, sub),
                            file: rel_file.clone(),
                            line: i + 1,
                            summary: None,
                        });
                    }
                }
            }
        }
    }
    endpoints
}

#[derive(Debug, Clone)]
pub struct FrontendViewSummary {
    pub file: String,
    pub chinese_terms: Vec<String>,
    pub test_ids: Vec<String>,
    pub snippet: String,
}

#[derive(Debug, Clone, Default)]
pub struct FrontendSourceScanResult {
    pub files_scanned: usize,
    pub router_mode: Option<String>,
    pub base_path: Option<String>,
    pub routes: Vec<VerifiedFrontendRoute>,
    pub api_calls: Vec<VerifiedFrontendApiCall>,
    pub views: Vec<FrontendViewSummary>,
}

pub fn scan_frontend_service_sources(svc: &ServiceConfig) -> FrontendSourceScanResult {
    let root = Path::new(&svc.cwd);
    if svc.cwd.trim().is_empty() || !root.exists() {
        return FrontendSourceScanResult::default();
    }

    let base_path = resolve_effective_service_base_path(svc);
    let files = walk_source_files(root, &["vue", "tsx", "jsx", "ts", "js", "mjs", "html"], 300);

    static HASH_RE: OnceLock<Regex> = OnceLock::new();
    static HIST_RE: OnceLock<Regex> = OnceLock::new();
    static VUE_ROUTER_V3_RE: OnceLock<Regex> = OnceLock::new();
    static ROUTE_PATH_RE: OnceLock<Regex> = OnceLock::new();
    static JSX_ROUTE_RE: OnceLock<Regex> = OnceLock::new();
    static TITLE_RE: OnceLock<Regex> = OnceLock::new();
    static COMP_RE: OnceLock<Regex> = OnceLock::new();
    static URL_PROP_RE: OnceLock<Regex> = OnceLock::new();
    static METHOD_PROP_RE: OnceLock<Regex> = OnceLock::new();
    static AXIOS_CALL_RE: OnceLock<Regex> = OnceLock::new();
    static FETCH_CALL_RE: OnceLock<Regex> = OnceLock::new();
    static API_LIT_RE: OnceLock<Regex> = OnceLock::new();
    static CN_RE: OnceLock<Regex> = OnceLock::new();
    static TESTID_RE: OnceLock<Regex> = OnceLock::new();
    static TPL_RE: OnceLock<Regex> = OnceLock::new();
    static KEY_VIEW_LINE_RE: OnceLock<Regex> = OnceLock::new();

    let hash_re = HASH_RE.get_or_init(|| Regex::new(r#"createWebHashHistory\s*\(|mode\s*:\s*['"]hash['"]|<HashRouter\b|createHashRouter\s*\("#).unwrap());
    let hist_re = HIST_RE.get_or_init(|| Regex::new(r#"createWebHistory\s*\(|mode\s*:\s*['"]history['"]|<BrowserRouter\b|createBrowserRouter\s*\("#).unwrap());
    let vr3_re = VUE_ROUTER_V3_RE.get_or_init(|| Regex::new(r"\bnew\s+VueRouter\s*\(").unwrap());
    let rpath_re = ROUTE_PATH_RE.get_or_init(|| Regex::new(r#"\bpath\s*:\s*['"`]([^'"`]+)['"`]"#).unwrap());
    let jpath_re = JSX_ROUTE_RE.get_or_init(|| Regex::new(r#"<Route[^>]*\bpath=["']([^"']+)["']"#).unwrap());
    let title_re = TITLE_RE.get_or_init(|| Regex::new(r#"\b(?:title|label|name)\s*:\s*['"`]([^'"`]+)['"`]"#).unwrap());
    let comp_re = COMP_RE.get_or_init(|| Regex::new(r#"import\s*\(\s*['"`]([^'"`]+)['"`]\s*\)|\bcomponent\s*:\s*([A-Za-z0-9_$]+)"#).unwrap());
    let url_prop_re = URL_PROP_RE.get_or_init(|| Regex::new(r#"\burl\s*:\s*['"`](/[A-Za-z0-9_${}/.:-]+)['"`]"#).unwrap());
    let method_prop_re = METHOD_PROP_RE.get_or_init(|| Regex::new(r#"(?i)\bmethod\s*:\s*['"`](get|post|put|delete|patch)['"`]"#).unwrap());
    let axios_re = AXIOS_CALL_RE.get_or_init(|| Regex::new(r#"(?i)\b(?:axios|http|request|service|api|client|\$http)\s*\.\s*(get|post|put|delete|patch)\s*(?:<[^>]*>)?\s*\(\s*['"`](/[A-Za-z0-9_${}/.:-]+)['"`]"#).unwrap());
    let fetch_re = FETCH_CALL_RE.get_or_init(|| Regex::new(r#"(?i)\bfetch\s*\(\s*['"`](/[A-Za-z0-9_${}/.:-]+)['"`]"#).unwrap());
    let api_lit_re = API_LIT_RE.get_or_init(|| Regex::new(r#"['"`](/(?:api|v\d+)/[A-Za-z0-9_${}/.:-]+)['"`]"#).unwrap());
    let cn_re = CN_RE.get_or_init(|| Regex::new(r"[\u4e00-\u9fa5]{2,14}").unwrap());
    let testid_re = TESTID_RE.get_or_init(|| Regex::new(r#"data-testid=["'`]([^"'`]+)["'`]"#).unwrap());
    let tpl_re = TPL_RE.get_or_init(|| Regex::new(r"(?is)<template[^>]*>(.*?)</template>").unwrap());
    let key_view_re = KEY_VIEW_LINE_RE.get_or_init(|| Regex::new(r"(?i)data-testid|placeholder=|label=|<button|<el-button|<van-button|<a-button|@click|onClick|v-model|<input|<el-input|<van-field").unwrap());

    let mut router_mode: Option<String> = None;
    let mut routes = Vec::new();
    let mut api_calls = Vec::new();
    let mut views = Vec::new();
    let mut seen_routes = HashSet::new();
    let mut seen_apis = HashSet::new();

    for file in &files {
        let Ok(meta) = fs::metadata(file) else { continue };
        if meta.len() > 512_000 {
            continue;
        }
        let Ok(content) = fs::read_to_string(file) else { continue };
        let rel_file = file
            .strip_prefix(root)
            .unwrap_or(file)
            .to_string_lossy()
            .replace('\\', "/");
        let lower_rel = rel_file.to_ascii_lowercase();
        let ext = file
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();

        if hash_re.is_match(&content) {
            router_mode = Some("hash".into());
        } else if hist_re.is_match(&content) {
            if router_mode.is_none() {
                router_mode = Some("history".into());
            }
        } else if vr3_re.is_match(&content) && !hist_re.is_match(&content) {
            router_mode = Some("hash".into());
        }

        let lines: Vec<&str> = content.lines().collect();
        let is_router_file = lower_rel.contains("router")
            || lower_rel.contains("routes")
            || lower_rel.ends_with("app.tsx")
            || lower_rel.ends_with("app.jsx");

        if is_router_file {
            let mut parent_prefix = String::new();
            for (i, line) in lines.iter().enumerate() {
                let Some(caps) = rpath_re.captures(line).or_else(|| jpath_re.captures(line)) else {
                    continue;
                };
                let raw_route = caps[1].trim();
                if raw_route.is_empty() || raw_route == "*" || raw_route.starts_with(':') {
                    continue;
                }
                let route_path = if raw_route.starts_with('/') {
                    if !raw_route.contains(':') && raw_route != "/" {
                        parent_prefix = raw_route.trim_end_matches('/').to_string();
                    }
                    raw_route.to_string()
                } else if !parent_prefix.is_empty() {
                    format!("{}/{}", parent_prefix, raw_route)
                } else {
                    format!("/{}", raw_route)
                };

                let w_start = i.saturating_sub(2);
                let w_end = (i + 7).min(lines.len());
                let win = lines[w_start..w_end].join(" ");
                let title = title_re.captures(&win).map(|c| c[1].trim().to_string());
                let component = comp_re
                    .captures(&win)
                    .and_then(|c| c.get(1).or_else(|| c.get(2)))
                    .map(|m| m.as_str().trim().to_string());

                if seen_routes.insert(route_path.clone()) {
                    routes.push(VerifiedFrontendRoute {
                        service_id: svc.id.clone(),
                        service_name: svc.name.clone(),
                        route_path,
                        full_entry_path: None,
                        router_mode: None,
                        title,
                        component,
                        file: rel_file.clone(),
                    });
                }
            }
        }

        for (i, line) in lines.iter().enumerate() {
            if let Some(caps) = url_prop_re.captures(line) {
                let p = caps[1].to_string();
                let w_start = i.saturating_sub(2);
                let w_end = (i + 4).min(lines.len());
                let near = lines[w_start..w_end].join(" ");
                let method = method_prop_re.captures(&near).map(|c| c[1].to_ascii_uppercase());
                let key = format!("{} {}", method.as_deref().unwrap_or("ANY"), p);
                if seen_apis.insert(key) {
                    api_calls.push(VerifiedFrontendApiCall {
                        service_id: svc.id.clone(),
                        service_name: svc.name.clone(),
                        method,
                        path: p,
                        file: rel_file.clone(),
                        line: i + 1,
                    });
                }
            }
            if let Some(caps) = axios_re.captures(line) {
                let method = Some(caps[1].to_ascii_uppercase());
                let p = caps[2].to_string();
                let key = format!("{} {}", method.as_deref().unwrap_or("ANY"), p);
                if seen_apis.insert(key) {
                    api_calls.push(VerifiedFrontendApiCall {
                        service_id: svc.id.clone(),
                        service_name: svc.name.clone(),
                        method,
                        path: p,
                        file: rel_file.clone(),
                        line: i + 1,
                    });
                }
            } else if let Some(caps) = fetch_re.captures(line) {
                let p = caps[1].to_string();
                let key = format!("ANY {}", p);
                if seen_apis.insert(key) {
                    api_calls.push(VerifiedFrontendApiCall {
                        service_id: svc.id.clone(),
                        service_name: svc.name.clone(),
                        method: None,
                        path: p,
                        file: rel_file.clone(),
                        line: i + 1,
                    });
                }
            }
            for caps in api_lit_re.captures_iter(line) {
                let p = caps[1].to_string();
                let suffix = format!(" {}", p);
                if !seen_apis.iter().any(|k| k.ends_with(&suffix)) {
                    seen_apis.insert(format!("ANY {}", p));
                    api_calls.push(VerifiedFrontendApiCall {
                        service_id: svc.id.clone(),
                        service_name: svc.name.clone(),
                        method: None,
                        path: p,
                        file: rel_file.clone(),
                        line: i + 1,
                    });
                }
            }
        }

        if matches!(ext.as_str(), "vue" | "tsx" | "jsx" | "html") {
            let mut cn_set = HashSet::new();
            let mut chinese_terms = Vec::new();
            for m in cn_re.find_iter(&content) {
                let s = m.as_str().to_string();
                if cn_set.insert(s.clone()) {
                    chinese_terms.push(s);
                    if chinese_terms.len() >= 80 {
                        break;
                    }
                }
            }
            let mut tid_set = HashSet::new();
            let mut test_ids = Vec::new();
            for caps in testid_re.captures_iter(&content) {
                let t = caps[1].to_string();
                if tid_set.insert(t.clone()) {
                    test_ids.push(t);
                    if test_ids.len() >= 30 {
                        break;
                    }
                }
            }
            let tpl_part = if ext == "vue" {
                tpl_re
                    .captures(&content)
                    .and_then(|c| c.get(1))
                    .map(|m| m.as_str())
                    .unwrap_or(&content)
            } else {
                &content
            };
            let key_lines: String = tpl_part
                .lines()
                .map(str::trim)
                .filter(|l| !l.is_empty() && l.len() <= 180 && key_view_re.is_match(l))
                .take(22)
                .collect::<Vec<_>>()
                .join("\n");
            let snippet: String = key_lines.chars().take(1400).collect();
            views.push(FrontendViewSummary {
                file: rel_file,
                chinese_terms,
                test_ids,
                snippet,
            });
        }
    }

    let effective_mode = router_mode.or_else(|| {
        if !routes.is_empty() {
            Some("history".into())
        } else {
            None
        }
    });
    for r in &mut routes {
        r.router_mode = effective_mode.clone();
        r.full_entry_path = Some(if effective_mode.as_deref() == Some("hash") {
            if r.route_path == "/" {
                "/#/".into()
            } else {
                format!("/#{}", r.route_path)
            }
        } else {
            r.route_path.clone()
        });
    }

    FrontendSourceScanResult {
        files_scanned: files.len(),
        router_mode: effective_mode,
        base_path,
        routes,
        api_calls,
        views,
    }
}

struct GoalFeatures {
    explicit_paths: Vec<String>,
    english_tokens: Vec<String>,
    chinese_terms: Vec<String>,
}

fn extract_goal_features(goal: &str) -> GoalFeatures {
    static PATH_RE: OnceLock<Regex> = OnceLock::new();
    static ENG_RE: OnceLock<Regex> = OnceLock::new();
    static CAMEL_RE: OnceLock<Regex> = OnceLock::new();
    static CN_RE: OnceLock<Regex> = OnceLock::new();
    static TRIM_HEAD_RE: OnceLock<Regex> = OnceLock::new();
    static TRIM_TAIL_RE: OnceLock<Regex> = OnceLock::new();

    let path_re = PATH_RE.get_or_init(|| Regex::new(r#"(?:^|[\s'"`（(])(/[A-Za-z0-9_/-]{3,})"#).unwrap());
    let eng_re = ENG_RE.get_or_init(|| Regex::new(r"[A-Za-z][A-Za-z0-9_-]{3,}").unwrap());
    let camel_re = CAMEL_RE.get_or_init(|| Regex::new(r"([a-z0-9])([A-Z])").unwrap());
    let cn_re = CN_RE.get_or_init(|| Regex::new(r"[\u4e00-\u9fa5]{2,12}").unwrap());
    let head_re = TRIM_HEAD_RE.get_or_init(|| Regex::new(r"^(?:测试|验证|检查|打开|进入|访问|点击|提交|填写|创建|新增|查询|查看|在|从|并|且|或)+").unwrap());
    let tail_re = TRIM_TAIL_RE.get_or_init(|| Regex::new(r"(?:页面|界面|功能|接口|流程|场景|列表|按钮|表单|模块|服务|系统|成功|失败|正常)+$").unwrap());

    let mut explicit_paths = Vec::new();
    for caps in path_re.captures_iter(goal) {
        let p = caps[1].trim().to_string();
        if !explicit_paths.contains(&p) {
            explicit_paths.push(p);
        }
    }

    let mut english_tokens = Vec::new();
    const SKIP_ENG: &[&str] = &[
        "http", "https", "localhost", "true", "false", "json", "html", "post", "get", "put",
        "delete", "patch", "test", "spec", "page", "null", "code",
    ];
    for m in eng_re.find_iter(goal) {
        let w = m.as_str();
        let lower = w.to_ascii_lowercase();
        if SKIP_ENG.contains(&lower.as_str()) {
            continue;
        }
        if !english_tokens.contains(&lower) {
            english_tokens.push(lower);
        }
        let split_str = camel_re.replace_all(w, "$1 $2").to_ascii_lowercase();
        let parts: Vec<&str> = split_str
            .split([' ', '_', '-'])
            .filter(|p| p.len() >= 3)
            .collect();
        if parts.len() >= 2 {
            for idx in 0..(parts.len() - 1) {
                let pair = format!("{}{}", parts[idx], parts[idx + 1]);
                if !english_tokens.contains(&pair) {
                    english_tokens.push(pair);
                }
            }
        }
    }

    let mut chinese_terms = Vec::new();
    for m in cn_re.find_iter(goal) {
        let chunk = m.as_str();
        if GENERIC_GOAL_STOPWORDS.contains(&chunk) {
            continue;
        }
        let s1 = head_re.replace(chunk, "");
        let cleaned = tail_re.replace(&s1, "").to_string();
        let char_cnt = cleaned.chars().count();
        if char_cnt >= 2 && !GENERIC_GOAL_STOPWORDS.contains(&cleaned.as_str()) {
            if !chinese_terms.contains(&cleaned) {
                chinese_terms.push(cleaned.clone());
            }
            if char_cnt >= 6 {
                let head4: String = cleaned.chars().take(4).collect();
                let tail4: String = cleaned
                    .chars()
                    .rev()
                    .take(4)
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                    .collect();
                if !GENERIC_GOAL_STOPWORDS.contains(&head4.as_str()) && !chinese_terms.contains(&head4) {
                    chinese_terms.push(head4);
                }
                if !GENERIC_GOAL_STOPWORDS.contains(&tail4.as_str()) && !chinese_terms.contains(&tail4) {
                    chinese_terms.push(tail4);
                }
            }
        }
    }

    GoalFeatures {
        explicit_paths,
        english_tokens,
        chinese_terms,
    }
}

pub struct FullGroupSourceAudit {
    pub verification: GroupScenarioSourceVerification,
    pub frontend_scans: HashMap<String, FrontendSourceScanResult>,
    pub recommended_start_service_id: Option<String>,
    pub recommended_start_url: Option<String>,
    pub prompt_audit_section: String,
}

pub fn verify_group_scenario_sources(
    goal: &str,
    services: &[(&ServiceConfig, &str)],
) -> FullGroupSourceAudit {
    let mut backend_endpoints = Vec::new();
    let mut frontend_scans = HashMap::new();
    let mut all_frontend_routes = Vec::new();
    let mut all_frontend_apis = Vec::new();

    for (svc, role) in services {
        let is_front = matches!(*role, "frontend" | "admin" | "h5")
            || (svc.r#type == ServiceType::Node && is_service_frontend_dev_server(svc));
        if is_front {
            let scan = scan_frontend_service_sources(svc);
            all_frontend_routes.extend(scan.routes.clone());
            all_frontend_apis.extend(scan.api_calls.clone());
            frontend_scans.insert(svc.id.clone(), scan);
        } else {
            backend_endpoints.extend(scan_backend_service_endpoints(svc));
        }
    }

    let features = extract_goal_features(goal);
    let mut matched_backend_endpoints = Vec::new();

    for ep in &backend_endpoints {
        let ep_lower = ep.path.to_ascii_lowercase();
        let ep_compact: String = ep_lower.chars().filter(|c| c.is_ascii_alphanumeric()).collect();
        let sum = ep.summary.as_deref().unwrap_or("");

        let path_hit = features
            .explicit_paths
            .iter()
            .any(|p| endpoints_likely_match(&ep.path, p));
        let tok_hit = features
            .english_tokens
            .iter()
            .any(|t| t.len() >= 5 && (ep_lower.contains(t) || ep_compact.contains(t)));
        let cn_hit = !sum.is_empty()
            && features
                .chinese_terms
                .iter()
                .any(|term| term.chars().count() >= 2 && sum.contains(term));

        if path_hit || tok_hit || cn_hit {
            matched_backend_endpoints.push(ep.clone());
        }
    }

    let mut matched_frontend_apis: Vec<VerifiedFrontendApiCall> = Vec::new();
    let mut missing_in_frontend_endpoints: Vec<String> = Vec::new();

    for ep in &matched_backend_endpoints {
        let mut hit_any = false;
        for fa in &all_frontend_apis {
            if endpoints_likely_match(&ep.path, &fa.path) {
                hit_any = true;
                if !matched_frontend_apis
                    .iter()
                    .any(|x| x.service_id == fa.service_id && x.path == fa.path)
                {
                    matched_frontend_apis.push(fa.clone());
                }
            }
        }
        if !hit_any {
            missing_in_frontend_endpoints.push(format!("{} {} ({})", ep.method, ep.path, ep.service_name));
        }
    }

    for fa in &all_frontend_apis {
        if matched_frontend_apis
            .iter()
            .any(|x| x.service_id == fa.service_id && x.path == fa.path)
        {
            continue;
        }
        let p_lower = fa.path.to_ascii_lowercase();
        let p_compact: String = p_lower.chars().filter(|c| c.is_ascii_alphanumeric()).collect();
        if features
            .explicit_paths
            .iter()
            .any(|p| endpoints_likely_match(p, &fa.path))
            || features
                .english_tokens
                .iter()
                .any(|t| t.len() >= 5 && (p_lower.contains(t) || p_compact.contains(t)))
        {
            matched_frontend_apis.push(fa.clone());
        }
    }

    let mut matched_frontend_routes = Vec::new();
    for r in &all_frontend_routes {
        let r_lower = format!(
            "{} {} {}",
            r.route_path,
            r.title.as_deref().unwrap_or(""),
            r.component.as_deref().unwrap_or("")
        )
        .to_lowercase();
        let r_compact: String = r_lower
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || ('\u{4e00}'..='\u{9fa5}').contains(c))
            .collect();
        let hit = features
            .chinese_terms
            .iter()
            .any(|t| r.title.as_deref().unwrap_or("").contains(t) || r_lower.contains(t))
            || features
                .english_tokens
                .iter()
                .any(|t| t.len() >= 4 && (r_lower.contains(t) || r_compact.contains(t)));
        if hit {
            matched_frontend_routes.push(r.clone());
        }
    }

    let mut matched_view_count = 0usize;
    for scan in frontend_scans.values() {
        for v in &scan.views {
            let joined = v.chinese_terms.join(" ");
            let f_lower = v.file.to_ascii_lowercase();
            if features.chinese_terms.iter().any(|t| joined.contains(t))
                || features
                    .english_tokens
                    .iter()
                    .any(|t| t.len() >= 5 && f_lower.contains(t))
            {
                matched_view_count += 1;
            }
        }
    }

    let total_front_files: usize = frontend_scans.values().map(|s| s.files_scanned).sum();
    let has_frontend_services = !frontend_scans.is_empty() && total_front_files > 0;

    for exp_p in &features.explicit_paths {
        if has_frontend_services
            && !all_frontend_apis.iter().any(|fa| endpoints_likely_match(exp_p, &fa.path))
            && !all_frontend_routes
                .iter()
                .any(|r| r.route_path.eq_ignore_ascii_case(exp_p))
            && !missing_in_frontend_endpoints.iter().any(|x| x.contains(exp_p))
        {
            missing_in_frontend_endpoints.push(format!("接口 {}", exp_p));
        }
    }

    let mut status = "unmatched".to_string();
    let mut warning_message = None;
    let mut suggest_api_only_fallback = None;

    if has_frontend_services
        && (!matched_backend_endpoints.is_empty() || !features.explicit_paths.is_empty())
        && matched_frontend_apis.is_empty()
        && matched_frontend_routes.is_empty()
        && matched_view_count == 0
    {
        status = "frontend_missing_ui".into();
        suggest_api_only_fallback = Some(true);
        let ep_desc = if missing_in_frontend_endpoints.is_empty() {
            "目标业务接口".to_string()
        } else {
            missing_in_frontend_endpoints
                .iter()
                .take(3)
                .cloned()
                .collect::<Vec<_>>()
                .join("、")
        };
        warning_message = Some(format!(
            "前端未找到对应页面/接口调用（请确认分支或服务归属）：后端或需求包含 {}，但组内前端源码中未检索到对应的 API 请求、路由或页面文案。建议确认前端分支，或降级为「纯接口测试」模式。",
            ep_desc
        ));
    } else if !matched_frontend_apis.is_empty()
        || !matched_frontend_routes.is_empty()
        || matched_view_count > 0
        || (!has_frontend_services && !matched_backend_endpoints.is_empty())
    {
        status = "verified".into();
    }

    let best_route = matched_frontend_routes.first();
    let recommended_start_service_id = best_route
        .map(|r| r.service_id.clone())
        .or_else(|| matched_frontend_apis.first().map(|a| a.service_id.clone()));
    let recommended_start_url = best_route
        .and_then(|r| r.full_entry_path.clone().or_else(|| Some(r.route_path.clone())));

    let mut section_lines = vec![
        "## 前后端源码双向核验结果（真实代码扫描，严禁编造不存在的页面或路由）".to_string(),
    ];
    if let Some(ref wm) = warning_message {
        section_lines.push(format!("- ⚠ 核验告警: {}", wm));
    }
    for (sid, scan) in &frontend_scans {
        let svc_name = services
            .iter()
            .find(|(s, _)| &s.id == sid)
            .map(|(s, _)| s.name.as_str())
            .unwrap_or(sid.as_str());
        let route_sample = scan
            .routes
            .iter()
            .take(18)
            .map(|r| {
                let ep = r.full_entry_path.as_deref().unwrap_or(&r.route_path);
                match r.title.as_deref() {
                    Some(t) if !t.is_empty() => format!("{}({})", ep, t),
                    _ => ep.to_string(),
                }
            })
            .collect::<Vec<_>>()
            .join(", ");
        let api_sample = scan
            .api_calls
            .iter()
            .take(18)
            .map(|a| match a.method.as_deref() {
                Some(m) => format!("{} {}", m, a.path),
                None => a.path.clone(),
            })
            .collect::<Vec<_>>()
            .join(", ");
        let mut line = format!(
            "- 前端「{}」: 路由模式={}, basePath={}",
            svc_name,
            scan.router_mode.as_deref().unwrap_or("默认"),
            scan.base_path.as_deref().unwrap_or("/")
        );
        if !route_sample.is_empty() {
            line.push_str(&format!(" | 真实路由=[{}]", route_sample));
        }
        if !api_sample.is_empty() {
            line.push_str(&format!(" | 已实现API调用=[{}]", api_sample));
        }
        section_lines.push(line);
    }
    if !backend_endpoints.is_empty() {
        let list_src = if matched_backend_endpoints.is_empty() {
            &backend_endpoints
        } else {
            &matched_backend_endpoints
        };
        let ep_list = list_src
            .iter()
            .take(20)
            .map(|e| match e.summary.as_deref() {
                Some(s) if !s.is_empty() => format!("{} {}({}) [{}]", e.method, e.path, s, e.service_name),
                _ => format!("{} {} [{}]", e.method, e.path, e.service_name),
            })
            .collect::<Vec<_>>()
            .join(", ");
        section_lines.push(format!("- 后端真实接口: [{}]", ep_list));
    }

    matched_backend_endpoints.truncate(20);
    matched_frontend_apis.truncate(20);
    matched_frontend_routes.truncate(20);
    missing_in_frontend_endpoints.truncate(15);

    FullGroupSourceAudit {
        verification: GroupScenarioSourceVerification {
            status,
            matched_backend_endpoints,
            matched_frontend_apis,
            matched_frontend_routes,
            missing_in_frontend_endpoints,
            warning_message,
            suggest_api_only_fallback,
        },
        frontend_scans,
        recommended_start_service_id,
        recommended_start_url,
        prompt_audit_section: section_lines.join("\n"),
    }
}

pub fn resolve_verified_frontend_start_url(
    raw_suggested_url: Option<&str>,
    scan: Option<&FrontendSourceScanResult>,
    recommended_url: Option<&str>,
) -> String {
    let cand = raw_suggested_url.unwrap_or("").trim();
    let Some(scan) = scan.filter(|s| !s.routes.is_empty()) else {
        if !cand.is_empty()
            && ((cand.starts_with('/') && !cand.starts_with("//") && !cand.starts_with("/\\"))
                || cand.starts_with("/#"))
        {
            return cand.to_string();
        }
        return "/".into();
    };

    let clean = if let Some(rest) = cand.strip_prefix("/#") {
        if rest.is_empty() { "/" } else { rest }
    } else if let Some(rest) = cand.strip_prefix('#') {
        if rest.is_empty() { "/" } else { rest }
    } else if cand.is_empty() {
        "/"
    } else {
        cand
    };
    let norm = if clean.starts_with('/') {
        clean.to_string()
    } else {
        format!("/{}", clean)
    };

    if let Some(exact) = scan
        .routes
        .iter()
        .find(|r| r.route_path.eq_ignore_ascii_case(&norm))
    {
        return exact
            .full_entry_path
            .clone()
            .unwrap_or_else(|| exact.route_path.clone());
    }

    if let Some(rec) = recommended_url {
        return rec.to_string();
    }
    if scan.router_mode.as_deref() == Some("hash") {
        "/#/".into()
    } else {
        "/".into()
    }
}

pub fn collect_enhanced_frontend_ui_hints(
    svc: &ServiceConfig,
    is_primary: bool,
    goal: &str,
) -> String {
    let root = Path::new(&svc.cwd);
    if svc.cwd.trim().is_empty() || !root.exists() {
        return String::new();
    }
    let mut parts: Vec<String> = Vec::new();
    let mut primary_html = String::new();
    let mut primary_js = String::new();

    if let Some(bp) = resolve_effective_service_base_path(svc) {
        if bp != "/" {
            parts.push(format!("前端路径前缀(publicPath/base)=\"{}\"", bp));
        }
    }

    static TITLE_RE: OnceLock<Regex> = OnceLock::new();
    static TID_RE: OnceLock<Regex> = OnceLock::new();
    static BODY_RE: OnceLock<Regex> = OnceLock::new();
    static SCRIPT_TAG_RE: OnceLock<Regex> = OnceLock::new();
    static WS_RE: OnceLock<Regex> = OnceLock::new();
    static API_RE: OnceLock<Regex> = OnceLock::new();
    static JS_KEY_RE: OnceLock<Regex> = OnceLock::new();

    let title_re = TITLE_RE.get_or_init(|| Regex::new(r"(?is)<title[^>]*>(.*?)</title>").unwrap());
    let tid_re = TID_RE.get_or_init(|| Regex::new(r#"data-testid=["'`]([^"'`]+)["'`]"#).unwrap());
    let body_re = BODY_RE.get_or_init(|| Regex::new(r"(?is)<body[^>]*>(.*?)</body>").unwrap());
    let script_re = SCRIPT_TAG_RE.get_or_init(|| Regex::new(r"(?is)<script.*?</script>").unwrap());
    let ws_re = WS_RE.get_or_init(|| Regex::new(r"\s+").unwrap());
    let api_re = API_RE.get_or_init(|| Regex::new(r#"['"`](/api/[a-zA-Z0-9_/${}-]+)['"`]"#).unwrap());
    let js_key_re = JS_KEY_RE.get_or_init(|| {
        Regex::new(r"(?i)data-testid|addEventListener|api\(|fetch\(|quick-user|data-fill|checkout|order|login|APPROVED|PENDING|showToast").unwrap()
    });

    for html_cand in [root.join("public").join("index.html"), root.join("index.html")] {
        if !html_cand.is_file() {
            continue;
        }
        if let Ok(html) = fs::read_to_string(&html_cand) {
            if let Some(c) = title_re.captures(&html) {
                let t = c[1].trim();
                if !t.is_empty() {
                    parts.push(format!("页面标题=\"{}\"", t));
                }
            }
            let tids: Vec<String> = tid_re
                .captures_iter(&html)
                .map(|c| c[1].to_string())
                .take(45)
                .collect();
            if !tids.is_empty() {
                parts.push(format!("静态data-testid=[{}]", tids.join(", ")));
            }
            if is_primary {
                let raw_body = body_re
                    .captures(&html)
                    .and_then(|c| c.get(1))
                    .map(|m| m.as_str())
                    .unwrap_or(&html);
                let no_scripts = script_re.replace_all(raw_body, "");
                let compact = ws_re.replace_all(&no_scripts, " ").trim().to_string();
                if compact.len() > 120 || !tids.is_empty() {
                    primary_html = compact.chars().take(2200).collect();
                }
            }
            break;
        }
    }

    for js_cand in [
        root.join("public").join("app.js"),
        root.join("public").join("main.js"),
        root.join("src").join("App.tsx"),
        root.join("src").join("App.jsx"),
    ] {
        if !js_cand.is_file() {
            continue;
        }
        if let Ok(js) = fs::read_to_string(&js_cand) {
            let mut seen_t = HashSet::new();
            let dyn_tids: Vec<String> = tid_re
                .captures_iter(&js)
                .filter_map(|c| {
                    let s = c[1].to_string();
                    if seen_t.insert(s.clone()) { Some(s) } else { None }
                })
                .take(25)
                .collect();
            if !dyn_tids.is_empty() {
                parts.push(format!("动态data-testid=[{}]", dyn_tids.join(", ")));
            }
            let mut seen_a = HashSet::new();
            let apis: Vec<String> = api_re
                .captures_iter(&js)
                .filter_map(|c| {
                    let s = c[1].to_string();
                    if seen_a.insert(s.clone()) { Some(s) } else { None }
                })
                .take(20)
                .collect();
            if !apis.is_empty() {
                parts.push(format!("入口前端接口=[{}]", apis.join(", ")));
            }
            if is_primary {
                let kl = js
                    .lines()
                    .filter(|l| js_key_re.is_match(l))
                    .map(str::trim)
                    .take(60)
                    .collect::<Vec<_>>()
                    .join("\n");
                primary_js = kl.chars().take(2200).collect();
            }
            break;
        }
    }

    let scan = scan_frontend_service_sources(svc);
    if let Some(ref rm) = scan.router_mode {
        parts.push(format!("路由模式={}", rm));
    }
    if !scan.routes.is_empty() {
        let rl = scan
            .routes
            .iter()
            .take(22)
            .map(|r| {
                let ep = r.full_entry_path.as_deref().unwrap_or(&r.route_path);
                match r.title.as_deref() {
                    Some(t) if !t.is_empty() => format!("{}({})", ep, t),
                    _ => ep.to_string(),
                }
            })
            .collect::<Vec<_>>()
            .join(", ");
        parts.push(format!("前端真实路由=[{}]", rl));
    }
    if !scan.api_calls.is_empty() {
        let al = scan
            .api_calls
            .iter()
            .take(22)
            .map(|a| match a.method.as_deref() {
                Some(m) => format!("{} {}", m, a.path),
                None => a.path.clone(),
            })
            .collect::<Vec<_>>()
            .join(", ");
        parts.push(format!("源码API请求=[{}]", al));
    }
    let mut comp_tids = Vec::new();
    let mut comp_seen = HashSet::new();
    for v in &scan.views {
        for t in &v.test_ids {
            if comp_seen.insert(t.clone()) {
                comp_tids.push(t.clone());
                if comp_tids.len() >= 35 {
                    break;
                }
            }
        }
    }
    if !comp_tids.is_empty() {
        parts.push(format!("组件data-testid=[{}]", comp_tids.join(", ")));
    }

    let mut view_snippets = String::new();
    if is_primary && !scan.views.is_empty() {
        let features = extract_goal_features(goal);
        let mut scored: Vec<(&FrontendViewSummary, i32)> = scan
            .views
            .iter()
            .filter(|v| !v.snippet.is_empty())
            .map(|v| {
                let mut sc = 0i32;
                let joined = v.chinese_terms.join(" ");
                let fl = v.file.to_ascii_lowercase();
                if fl.contains("login") || fl.contains("signin") || fl.contains("auth") {
                    sc += 2;
                }
                for t in &features.chinese_terms {
                    if joined.contains(t) {
                        sc += 5;
                    }
                }
                for tok in &features.english_tokens {
                    if tok.len() >= 4 && fl.contains(tok) {
                        sc += 4;
                    }
                }
                (v, sc)
            })
            .collect();
        scored.sort_by(|a, b| b.1.cmp(&a.1));
        let top = scored
            .into_iter()
            .take(4)
            .map(|(v, _)| format!("[{}]\n{}", v.file, v.snippet))
            .collect::<Vec<_>>()
            .join("\n---\n");
        view_snippets = top.chars().take(2400).collect();
    }

    let mut out = parts.join(" | ");
    if !primary_html.is_empty() {
        out.push_str(&format!("\n  入口HTML结构节选: {}", primary_html));
    }
    if !primary_js.is_empty() {
        out.push_str(&format!("\n  入口JS关键交互逻辑:\n{}", primary_js));
    }
    if !view_snippets.is_empty() {
        out.push_str(&format!("\n  匹配前端组件模板节选:\n{}", view_snippets));
    }
    out
}
