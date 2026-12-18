use crate::env_resolver::parse_dot_env;
use crate::models::{ScannedServiceCandidate, ServiceConfig, ServiceType};
use regex::Regex;
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::OnceLock;

#[derive(Debug, Clone)]
pub struct AnalyzedNodeProject {
    pub has_package_json: bool,
    pub package_name: Option<String>,
    pub package_manager: &'static str,
    pub framework: &'static str,
    pub is_frontend_dev_server: bool,
    pub scripts: Vec<String>,
    pub chosen_script: Option<String>,
    pub recommended_command: Option<String>,
    pub port: Option<u16>,
    pub port_explicit: bool,
    pub base_path: Option<String>,
    pub entry_url: Option<String>,
}

fn non_start_script_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"(?i)^(?:pre|post)?(?:build|test|unit|e2e|lint|eslint|stylelint|prettier|format|typecheck|tsc|check|clean|prepare|install|ci|release|publish|deploy|commit|husky|cz|changelog|gen|codegen)(?:[:_-]|$)",
        )
        .unwrap()
    })
}

fn is_dev_server_body(text: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    static VITE_RE: OnceLock<Regex> = OnceLock::new();
    static VITE_BUILD_RE: OnceLock<Regex> = OnceLock::new();

    let re = RE.get_or_init(|| {
        Regex::new(
            r"(?i)\b(?:vue-cli-service\s+serve|webpack-dev-server|webpack\s+serve|next\s+dev|nuxt\s+dev|nuxi\s+dev|react-scripts\s+start|craco\s+start|ng\s+serve|umi\s+dev|quasar\s+dev|rspack\s+(?:dev|serve)|rsbuild\s+dev)\b",
        )
        .unwrap()
    });
    if re.is_match(text) {
        return true;
    }
    let vite_re = VITE_RE.get_or_init(|| Regex::new(r"(?i)\bvite\b").unwrap());
    let vite_build_re = VITE_BUILD_RE.get_or_init(|| Regex::new(r"(?i)\bvite\s+build\b").unwrap());
    vite_re.is_match(text) && !vite_build_re.is_match(text)
}

pub fn normalize_base_path(raw: Option<&str>) -> Option<String> {
    let raw_str = raw?;
    let mut s = raw_str.trim().trim_matches(['\'', '"', '`']).trim().to_string();
    if s.is_empty() {
        return None;
    }
    if s.to_ascii_lowercase().starts_with("http://") || s.to_ascii_lowercase().starts_with("https://") {
        if let Ok(u) = reqwest::Url::parse(&s) {
            s = u.path().to_string();
        } else {
            return None;
        }
    }
    if let Some(idx) = s.find(['?', '#']) {
        s.truncate(idx);
    }
    let s_trim = s.trim();
    if s_trim.is_empty() || s_trim == "." || s_trim == "./" || s_trim == "/" {
        return Some("/".into());
    }
    let mut cleaned = s_trim.replace('\\', "/");
    if let Some(stripped) = cleaned.strip_prefix("./") {
        cleaned = stripped.to_string();
    }
    while cleaned.contains("//") {
        cleaned = cleaned.replace("//", "/");
    }
    if !cleaned.starts_with('/') {
        cleaned.insert(0, '/');
    }
    if cleaned.len() > 1 && !cleaned.ends_with('/') {
        cleaned.push('/');
    }
    Some(cleaned)
}

pub fn build_entry_url(port: u16, base_path: Option<&str>, host: &str) -> String {
    let norm = normalize_base_path(base_path).unwrap_or_else(|| "/".into());
    format!("http://{}:{}{}", host, port, norm)
}

pub fn join_service_entry_url(base_url: &str, raw_path: Option<&str>) -> String {
    let trimmed_path = raw_path.unwrap_or("").trim();
    let raw_base = base_url.trim();
    if raw_base.is_empty() {
        return trimmed_path.to_string();
    }
    let lower_path = trimmed_path.to_ascii_lowercase();
    if lower_path.starts_with("http://") || lower_path.starts_with("https://") {
        return trimmed_path.to_string();
    }

    let Ok(parsed_base) = reqwest::Url::parse(raw_base) else {
        let clean_base = raw_base.trim_end_matches('/');
        if trimmed_path.is_empty() || trimmed_path == "/" {
            return format!("{}/", clean_base);
        }
        return if trimmed_path.starts_with('/') {
            format!("{}{}", clean_base, trimmed_path)
        } else {
            format!("{}/{}", clean_base, trimmed_path)
        };
    };

    let host_part = match parsed_base.port() {
        Some(p) => format!("{}://{}:{}", parsed_base.scheme(), parsed_base.host_str().unwrap_or("127.0.0.1"), p),
        None => format!("{}://{}", parsed_base.scheme(), parsed_base.host_str().unwrap_or("127.0.0.1")),
    };
    let base_prefix = parsed_base.path().trim_end_matches('/');

    if trimmed_path.is_empty() || trimmed_path == "/" {
        return format!("{}{}/", host_part, base_prefix);
    }
    if trimmed_path.starts_with('#') || trimmed_path.starts_with('?') {
        return format!("{}{}/{}", host_part, base_prefix, trimmed_path);
    }
    if trimmed_path.starts_with("/#") || trimmed_path.starts_with("/?") {
        return format!("{}{}{}", host_part, base_prefix, trimmed_path);
    }
    let rel = if trimmed_path.starts_with('/') {
        trimmed_path.to_string()
    } else {
        format!("/{}", trimmed_path)
    };
    if !base_prefix.is_empty()
        && (rel == base_prefix || rel.starts_with(&format!("{}/", base_prefix)))
    {
        if rel == base_prefix {
            return format!("{}{}/", host_part, base_prefix);
        }
        return format!("{}{}", host_part, rel);
    }
    format!("{}{}{}", host_part, base_prefix, rel)
}

pub fn strip_js_comments_safe(code: &str) -> String {
    let bytes = code.as_bytes();
    let mut out = String::with_capacity(code.len());
    let mut chars = code.char_indices().peekable();
    let mut quote: Option<char> = None;

    while let Some((idx, ch)) = chars.next() {
        if let Some(q) = quote {
            out.push(ch);
            if ch == '\\' {
                if let Some((_, escaped)) = chars.next() {
                    out.push(escaped);
                }
                continue;
            }
            if ch == q {
                quote = None;
            }
            continue;
        }
        if ch == '\'' || ch == '"' || ch == '`' {
            quote = Some(ch);
            out.push(ch);
            continue;
        }
        if ch == '/' && idx + 1 < bytes.len() {
            let next = bytes[idx + 1] as char;
            if next == '/' {
                chars.next();
                while let Some((_, c)) = chars.peek().copied() {
                    if c == '\n' {
                        break;
                    }
                    chars.next();
                }
                continue;
            }
            if next == '*' {
                chars.next();
                while let Some((i2, c)) = chars.next() {
                    if c == '\n' {
                        out.push('\n');
                    } else if c == '*' && i2 + 1 < bytes.len() && bytes[i2 + 1] as char == '/' {
                        chars.next();
                        break;
                    }
                }
                continue;
            }
        }
        out.push(ch);
    }
    out
}

pub fn detect_node_package_manager(dir: &Path) -> &'static str {
    let mut cur = Some(dir);
    for _ in 0..4 {
        let Some(d) = cur else { break };
        if d.join("pnpm-lock.yaml").exists() {
            return "pnpm";
        }
        if d.join("yarn.lock").exists() {
            return "yarn";
        }
        if d.join("bun.lockb").exists() || d.join("bun.lock").exists() {
            return "bun";
        }
        if d.join("package-lock.json").exists() || d.join("npm-shrinkwrap.json").exists() {
            return "npm";
        }
        cur = d.parent();
    }
    "npm"
}

pub fn format_node_script_command(pm: &str, script_name: &str, linux: bool) -> String {
    let needs_quotes = script_name.chars().any(char::is_whitespace);
    let safe_script = if needs_quotes {
        if linux {
            crate::wsl::quote(script_name)
        } else {
            format!("\"{}\"", script_name.replace('"', ""))
        }
    } else {
        script_name.to_string()
    };
    match pm {
        "yarn" => format!("yarn {}", safe_script),
        "pnpm" => format!("pnpm {}", safe_script),
        "bun" => format!("bun run {}", safe_script),
        _ => format!("npm run {}", safe_script),
    }
}

fn load_project_env_vars(dir: &Path) -> HashMap<String, String> {
    let mut merged = HashMap::new();
    for f in [".env", ".env.local", ".env.development", ".env.development.local", ".env.dev"] {
        let full = dir.join(f);
        if let Ok(text) = fs::read_to_string(&full) {
            for (k, v) in parse_dot_env(&text) {
                merged.insert(k, v);
            }
        }
    }
    merged
}

fn detect_framework(
    dir: &Path,
    all_deps: &HashMap<String, String>,
    scripts: &HashMap<String, String>,
) -> &'static str {
    let bodies: String = scripts.values().cloned().collect::<Vec<_>>().join(" || ");
    let bodies_lower = bodies.to_ascii_lowercase();

    let has_vue_cfg = ["vue.config.js", "vue.config.cjs", "vue.config.mjs", "vue.config.ts"]
        .iter()
        .any(|f| dir.join(f).exists());
    let has_vite_cfg = ["vite.config.ts", "vite.config.js", "vite.config.mjs", "vite.config.mts"]
        .iter()
        .any(|f| dir.join(f).exists());

    if all_deps.contains_key("@vue/cli-service") || bodies_lower.contains("vue-cli-service") || has_vue_cfg {
        return "vue-cli";
    }
    if all_deps.contains_key("vite") || has_vite_cfg || (bodies_lower.contains("vite") && !bodies_lower.contains("vite build")) {
        return "vite";
    }
    if all_deps.contains_key("next") || bodies_lower.contains("next dev") {
        return "next";
    }
    if all_deps.contains_key("nuxt") || bodies_lower.contains("nuxt dev") || bodies_lower.contains("nuxi dev") {
        return "nuxt";
    }
    if all_deps.contains_key("react-scripts") || bodies_lower.contains("react-scripts start") || bodies_lower.contains("craco start") {
        return "cra";
    }
    if all_deps.contains_key("@angular/cli") || dir.join("angular.json").exists() || bodies_lower.contains("ng serve") {
        return "angular";
    }
    if all_deps.contains_key("umi") || all_deps.contains_key("@umijs/max") || bodies_lower.contains("umi dev") {
        return "umi";
    }
    if all_deps.contains_key("webpack-dev-server")
        || bodies_lower.contains("webpack-dev-server")
        || bodies_lower.contains("webpack serve")
        || dir.join("webpack.config.js").exists()
        || dir.join("build/webpack.dev.conf.js").exists()
    {
        return "webpack";
    }
    "node"
}

fn pick_start_script(
    framework: &str,
    scripts: &HashMap<String, String>,
    script_order: &[String],
    command_override: Option<&str>,
) -> Option<String> {
    if script_order.is_empty() {
        return None;
    }
    if let Some(cmd) = command_override {
        static CMD_RE: OnceLock<Regex> = OnceLock::new();
        let re = CMD_RE.get_or_init(|| {
            Regex::new(r#"(?i)(?:npm\s+run|pnpm(?:\s+run)?|yarn(?:\s+run)?|bun\s+run)\s+["']?([A-Za-z0-9:_-]+)["']?"#).unwrap()
        });
        if let Some(caps) = re.captures(cmd) {
            let name = caps[1].to_string();
            if scripts.contains_key(&name) {
                return Some(name);
            }
        }
        if cmd.to_ascii_lowercase().trim() == "npm start" && scripts.contains_key("start") {
            return Some("start".into());
        }
    }

    let priority: &[&str] = match framework {
        "vue-cli" => &["serve", "dev", "serve:dev", "dev:serve", "start"],
        "cra" => &["start", "dev", "serve"],
        "angular" => &["start", "serve", "dev"],
        _ => &["dev", "serve", "start", "dev:web", "dev:h5", "dev:admin", "dev:client", "dev:server", "preview"],
    };
    for cand in priority {
        if scripts.contains_key(*cand) {
            return Some((*cand).to_string());
        }
    }
    for name in script_order {
        if non_start_script_re().is_match(name) {
            continue;
        }
        if let Some(body) = scripts.get(name) {
            if is_dev_server_body(body) {
                return Some(name.clone());
            }
        }
    }
    for name in script_order {
        if non_start_script_re().is_match(name) {
            continue;
        }
        let lower = name.to_ascii_lowercase();
        if lower.starts_with("dev:")
            || lower.starts_with("serve:")
            || lower.starts_with("start:")
            || lower.ends_with(":dev")
            || lower.ends_with(":serve")
        {
            return Some(name.clone());
        }
    }
    for name in script_order {
        if !non_start_script_re().is_match(name) {
            return Some(name.clone());
        }
    }
    None
}

fn parse_port_val(raw: &str) -> Option<u16> {
    let p = raw.trim().parse::<u16>().ok()?;
    if p > 0 { Some(p) } else { None }
}

fn extract_port_from_script_body(body: &str, env_vars: &HashMap<String, String>) -> Option<u16> {
    static PATTERNS: OnceLock<Vec<Regex>> = OnceLock::new();
    let res = PATTERNS.get_or_init(|| {
        vec![
            Regex::new(r#"(?i)--port(?:=|\s+)['"]?(\d{2,5})['"]?"#).unwrap(),
            Regex::new(r#"(?:^|\s)-p(?:=|\s+)['"]?(\d{2,5})['"]?"#).unwrap(),
            Regex::new(r#"(?i)\b(?:PORT|VITE_PORT|SERVER_PORT|DEV_PORT)\s*=\s*['"]?(\d{2,5})['"]?"#).unwrap(),
        ]
    });
    for re in res {
        if let Some(caps) = re.captures(body) {
            if let Some(p) = parse_port_val(&caps[1]) {
                return Some(p);
            }
        }
    }
    static ENV_REF_RE: OnceLock<Regex> = OnceLock::new();
    let env_re = ENV_REF_RE
        .get_or_init(|| Regex::new(r"(?i)--port(?:=|\s+)\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?").unwrap());
    if let Some(caps) = env_re.captures(body) {
        if let Some(val) = env_vars.get(&caps[1]) {
            return parse_port_val(val);
        }
    }
    None
}

fn extract_named_object_block(clean_js: &str, prop_name: &str) -> Option<String> {
    let pat = format!(r"\b{}\s*:\s*\{{", regex::escape(prop_name));
    let re = Regex::new(&pat).ok()?;
    let m = re.find(clean_js)?;
    let brace_start = m.end() - 1;
    let bytes = clean_js.as_bytes();
    let mut depth = 0i32;
    let mut quote: Option<u8> = None;

    let mut i = brace_start;
    while i < bytes.len() {
        let b = bytes[i];
        if let Some(q) = quote {
            if b == b'\\' {
                i += 2;
                continue;
            }
            if b == q {
                quote = None;
            }
            i += 1;
            continue;
        }
        if b == b'\'' || b == b'"' || b == b'`' {
            quote = Some(b);
            i += 1;
            continue;
        }
        if b == b'{' {
            depth += 1;
        } else if b == b'}' {
            depth -= 1;
            if depth == 0 {
                return Some(clean_js[brace_start..=i].to_string());
            }
        }
        i += 1;
    }
    None
}

fn extract_port_from_js_server_block(block: &str, env_vars: &HashMap<String, String>) -> Option<u16> {
    let bytes = block.as_bytes();
    let mut top_level = String::with_capacity(block.len());
    let mut depth = 0i32;
    let mut quote: Option<u8> = None;
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if let Some(q) = quote {
            if depth == 1 {
                top_level.push(b as char);
            }
            if b == b'\\' {
                if depth == 1 && i + 1 < bytes.len() {
                    top_level.push(bytes[i + 1] as char);
                }
                i += 2;
                continue;
            }
            if b == q {
                quote = None;
            }
            i += 1;
            continue;
        }
        if b == b'\'' || b == b'"' || b == b'`' {
            quote = Some(b);
            if depth == 1 {
                top_level.push(b as char);
            }
            i += 1;
            continue;
        }
        if b == b'{' {
            depth += 1;
            if depth > 1 {
                top_level.push(' ');
            }
            i += 1;
            continue;
        }
        if b == b'}' {
            depth -= 1;
            i += 1;
            continue;
        }
        if depth == 1 {
            top_level.push(b as char);
        }
        i += 1;
    }

    static ENV_FALLBACK_RE: OnceLock<Regex> = OnceLock::new();
    let env_fb = ENV_FALLBACK_RE.get_or_init(|| {
        Regex::new(r#"\bport\s*:\s*(?:Number\s*\(\s*)?process\.env\.([A-Za-z_][A-Za-z0-9_]*)\s*\)?\s*(?:\|\||\?\?)\s*['"]?(\d{2,5})['"]?"#).unwrap()
    });
    if let Some(caps) = env_fb.captures(&top_level) {
        if let Some(v) = env_vars.get(&caps[1]).and_then(|s| parse_port_val(s)) {
            return Some(v);
        }
        return parse_port_val(&caps[2]);
    }

    static ENV_ONLY_RE: OnceLock<Regex> = OnceLock::new();
    let env_only = ENV_ONLY_RE.get_or_init(|| {
        Regex::new(r"\bport\s*:\s*(?:Number\s*\(\s*)?process\.env\.([A-Za-z_][A-Za-z0-9_]*)").unwrap()
    });
    if let Some(caps) = env_only.captures(&top_level) {
        if let Some(v) = env_vars.get(&caps[1]).and_then(|s| parse_port_val(s)) {
            return Some(v);
        }
    }

    static DIRECT_RE: OnceLock<Regex> = OnceLock::new();
    let direct = DIRECT_RE.get_or_init(|| Regex::new(r#"\bport\s*:\s*['"]?(\d{2,5})['"]?"#).unwrap());
    if let Some(caps) = direct.captures(&top_level) {
        return parse_port_val(&caps[1]);
    }
    None
}

fn eval_simple_string_expr(
    expr: &str,
    env_vars: &HashMap<String, String>,
    const_map: &HashMap<String, String>,
) -> Option<String> {
    let t = expr.trim().trim_end_matches([',', ';']).trim();
    if t.len() >= 2 {
        let bytes = t.as_bytes();
        let first = bytes[0];
        let last = bytes[bytes.len() - 1];
        if (first == b'\'' || first == b'"' || first == b'`') && first == last {
            let inner = &t[1..t.len() - 1];
            if !inner.contains("${") {
                return Some(inner.to_string());
            }
        }
    }

    static ENV_OR_RE: OnceLock<Regex> = OnceLock::new();
    let env_or = ENV_OR_RE.get_or_init(|| {
        Regex::new(r#"^(?:process\.env\.|import\.meta\.env\.)([A-Za-z_][A-Za-z0-9_]*)\s*(?:\|\||\?\?)\s*['"`]([^'"`]*)['"`]"#).unwrap()
    });
    if let Some(caps) = env_or.captures(t) {
        if let Some(v) = env_vars.get(&caps[1]) {
            if !v.is_empty() {
                return Some(v.clone());
            }
        }
        return Some(caps[2].to_string());
    }

    static ENV_DIR_RE: OnceLock<Regex> = OnceLock::new();
    let env_dir = ENV_DIR_RE.get_or_init(|| {
        Regex::new(r"^(?:process\.env\.|import\.meta\.env\.)([A-Za-z_][A-Za-z0-9_]*)$").unwrap()
    });
    if let Some(caps) = env_dir.captures(t) {
        return env_vars.get(&caps[1]).cloned();
    }

    if let Some(val) = const_map.get(t) {
        return Some(val.clone());
    }
    None
}

fn eval_dev_conditional_or_simple(
    raw_expr: &str,
    env_vars: &HashMap<String, String>,
    const_map: &HashMap<String, String>,
) -> Option<String> {
    let expr = raw_expr.trim();
    if let Some(q_idx) = expr.find('?') {
        if expr.as_bytes().get(q_idx + 1) != Some(&b'?') {
            let cond = expr[..q_idx].trim();
            let rest = &expr[q_idx + 1..];
            if let Some(colon_idx) = rest.find(':') {
                let truthy_expr = rest[..colon_idx].trim();
                let falsy_expr = rest[colon_idx + 1..].trim();
                static PROD_EQ_RE: OnceLock<Regex> = OnceLock::new();
                static PROD_NEQ_RE: OnceLock<Regex> = OnceLock::new();
                let prod_eq = PROD_EQ_RE.get_or_init(|| {
                    Regex::new(r#"(?:NODE_ENV|mode)\s*===?\s*['"]production['"]|['"]production['"]\s*===?\s*(?:process\.env\.)?(?:NODE_ENV|mode)|(?i)\bisProd(?:uction)?\b"#).unwrap()
                });
                let prod_neq = PROD_NEQ_RE.get_or_init(|| {
                    Regex::new(r#"(?:NODE_ENV|mode)\s*!==?\s*['"]production['"]|(?:NODE_ENV|mode)\s*===?\s*['"]development['"]|(?i)\bisDev(?:elopment)?\b"#).unwrap()
                });
                if prod_eq.is_match(cond) {
                    return eval_simple_string_expr(falsy_expr, env_vars, const_map);
                }
                if prod_neq.is_match(cond) {
                    return eval_simple_string_expr(truthy_expr, env_vars, const_map);
                }
            }
        }
    }
    eval_simple_string_expr(expr, env_vars, const_map)
}

fn extract_config_string_prop_in_dev_mode(
    clean_js: &str,
    prop_names: &[&str],
    env_vars: &HashMap<String, String>,
) -> Option<String> {
    static CONST_RE: OnceLock<Regex> = OnceLock::new();
    let const_re = CONST_RE.get_or_init(|| {
        Regex::new(r"\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*([^\r\n;]+)").unwrap()
    });
    let mut const_map = HashMap::new();
    for caps in const_re.captures_iter(clean_js) {
        if let Some(val) = eval_dev_conditional_or_simple(&caps[2], env_vars, &const_map) {
            const_map.insert(caps[1].to_string(), val);
        }
    }

    for prop in prop_names {
        let pat = format!(
            r"\b{}\s*:\s*([^,\r\n}}]+(?:\?[^,\r\n}}]+)?)",
            regex::escape(prop)
        );
        if let Ok(re) = Regex::new(&pat) {
            for caps in re.captures_iter(clean_js) {
                if let Some(resolved) = eval_dev_conditional_or_simple(&caps[1], env_vars, &const_map)
                {
                    return Some(resolved);
                }
            }
        }
        if let Some(val) = const_map.get(*prop) {
            let sh_pat = format!(r"[{{,]\s*{}\s*[,}}]", regex::escape(prop));
            if let Ok(sh_re) = Regex::new(&sh_pat) {
                if sh_re.is_match(clean_js) {
                    return Some(val.clone());
                }
            }
        }
    }
    None
}

fn read_first_existing(dir: &Path, names: &[&str]) -> Option<String> {
    for n in names {
        let full = dir.join(n);
        if full.is_file() {
            if let Ok(txt) = fs::read_to_string(&full) {
                return Some(txt);
            }
        }
    }
    None
}

fn inspect_config_files_for_port_and_base(
    dir: &Path,
    framework: &str,
    env_vars: &HashMap<String, String>,
) -> (Option<u16>, Option<String>) {
    let mut port: Option<u16> = None;
    let mut base_path: Option<String> = None;

    if let Some(vue_raw) = read_first_existing(
        dir,
        &["vue.config.js", "vue.config.cjs", "vue.config.mjs", "vue.config.ts"],
    ) {
        let clean = strip_js_comments_safe(&vue_raw);
        if let Some(ds_block) = extract_named_object_block(&clean, "devServer") {
            port = extract_port_from_js_server_block(&ds_block, env_vars);
        }
        if port.is_none() {
            if let Ok(re) = Regex::new(r#"\bdevServer\.port\s*=\s*['"]?(\d{2,5})['"]?"#) {
                if let Some(caps) = re.captures(&clean) {
                    port = parse_port_val(&caps[1]);
                }
            }
        }
        if let Some(raw_pub) =
            extract_config_string_prop_in_dev_mode(&clean, &["publicPath", "baseUrl"], env_vars)
        {
            base_path = normalize_base_path(Some(&raw_pub));
        }
    }

    if let Some(vite_raw) = read_first_existing(
        dir,
        &["vite.config.ts", "vite.config.js", "vite.config.mjs", "vite.config.mts"],
    ) {
        let clean = strip_js_comments_safe(&vite_raw);
        if port.is_none() {
            if let Some(srv_block) = extract_named_object_block(&clean, "server") {
                port = extract_port_from_js_server_block(&srv_block, env_vars);
            }
        }
        if base_path.is_none() {
            if let Some(raw_base) = extract_config_string_prop_in_dev_mode(&clean, &["base"], env_vars) {
                base_path = normalize_base_path(Some(&raw_base));
            }
        }
    }

    if let Some(wp_raw) = read_first_existing(
        dir,
        &[
            "webpack.dev.js",
            "webpack.config.dev.js",
            "webpack.config.js",
            "webpack.config.cjs",
            "webpack.config.ts",
            "build/webpack.dev.conf.js",
            "config/index.js",
        ],
    ) {
        let clean = strip_js_comments_safe(&wp_raw);
        if port.is_none() {
            if let Some(ds_block) = extract_named_object_block(&clean, "devServer")
                .or_else(|| extract_named_object_block(&clean, "dev"))
            {
                port = extract_port_from_js_server_block(&ds_block, env_vars);
            }
        }
        if base_path.is_none() {
            if let Some(dev_block) = extract_named_object_block(&clean, "dev") {
                if let Some(ap) = extract_config_string_prop_in_dev_mode(
                    &dev_block,
                    &["assetsPublicPath", "publicPath"],
                    env_vars,
                ) {
                    base_path = normalize_base_path(Some(&ap));
                }
            }
            if base_path.is_none() {
                if let Some(out_block) = extract_named_object_block(&clean, "output") {
                    if let Some(pub_p) =
                        extract_config_string_prop_in_dev_mode(&out_block, &["publicPath"], env_vars)
                    {
                        base_path = normalize_base_path(Some(&pub_p));
                    }
                }
            }
        }
    }

    if base_path.is_none() && framework == "next" {
        if let Some(next_raw) =
            read_first_existing(dir, &["next.config.js", "next.config.mjs", "next.config.ts"])
        {
            let clean = strip_js_comments_safe(&next_raw);
            if let Some(b) = extract_config_string_prop_in_dev_mode(&clean, &["basePath"], env_vars) {
                base_path = normalize_base_path(Some(&b));
            }
        }
    }
    if base_path.is_none() && framework == "nuxt" {
        if let Some(nuxt_raw) = read_first_existing(dir, &["nuxt.config.ts", "nuxt.config.js"]) {
            let clean = strip_js_comments_safe(&nuxt_raw);
            if let Some(b) = extract_config_string_prop_in_dev_mode(&clean, &["baseURL"], env_vars) {
                base_path = normalize_base_path(Some(&b));
            }
        }
    }
    if base_path.is_none() && framework == "umi" {
        if let Some(umi_raw) = read_first_existing(
            dir,
            &[".umirc.ts", ".umirc.js", "config/config.ts", "config/config.js"],
        ) {
            let clean = strip_js_comments_safe(&umi_raw);
            if let Some(b) =
                extract_config_string_prop_in_dev_mode(&clean, &["base", "publicPath"], env_vars)
            {
                base_path = normalize_base_path(Some(&b));
            }
        }
    }
    if port.is_none() && framework == "angular" {
        if let Some(ng_raw) = read_first_existing(dir, &["angular.json"]) {
            if let Ok(re) = Regex::new(r#""port"\s*:\s*(\d{2,5})"#) {
                if let Some(caps) = re.captures(&ng_raw) {
                    port = parse_port_val(&caps[1]);
                }
            }
        }
    }

    (port, base_path)
}

fn default_port_for_framework(framework: &str, script_body: &str) -> Option<u16> {
    match framework {
        "vue-cli" | "webpack" => Some(8080),
        "vite" => Some(5173),
        "next" | "nuxt" | "cra" => Some(3000),
        "angular" => Some(4200),
        "umi" => Some(8000),
        _ => {
            let lower = script_body.to_ascii_lowercase();
            if lower.contains("vue-cli-service serve")
                || lower.contains("webpack-dev-server")
                || lower.contains("webpack serve")
            {
                Some(8080)
            } else if lower.contains("vite") && !lower.contains("vite build") {
                Some(5173)
            } else if lower.contains("next") {
                Some(3000)
            } else {
                None
            }
        }
    }
}

pub fn analyze_frontend_project(
    dir: &Path,
    command_override: Option<&str>,
    linux: bool,
) -> AnalyzedNodeProject {
    let pm = detect_node_package_manager(dir);
    let pkg_path = dir.join("package.json");
    let empty = AnalyzedNodeProject {
        has_package_json: false,
        package_name: None,
        package_manager: pm,
        framework: "node",
        is_frontend_dev_server: false,
        scripts: Vec::new(),
        chosen_script: None,
        recommended_command: None,
        port: None,
        port_explicit: false,
        base_path: None,
        entry_url: None,
    };
    let Ok(raw) = fs::read_to_string(&pkg_path) else {
        return empty;
    };
    let Ok(pkg) = serde_json::from_str::<Value>(&raw) else {
        return empty;
    };

    let mut scripts_map = HashMap::new();
    let mut script_names = Vec::new();
    if let Some(obj) = pkg.get("scripts").and_then(|v| v.as_object()) {
        for (k, v) in obj {
            if let Some(s) = v.as_str() {
                script_names.push(k.clone());
                scripts_map.insert(k.clone(), s.to_string());
            }
        }
    }

    let mut all_deps = HashMap::new();
    for dep_field in ["dependencies", "devDependencies"] {
        if let Some(obj) = pkg.get(dep_field).and_then(|v| v.as_object()) {
            for (k, v) in obj {
                if let Some(s) = v.as_str() {
                    all_deps.insert(k.clone(), s.to_string());
                }
            }
        }
    }

    let env_vars = load_project_env_vars(dir);
    let framework = detect_framework(dir, &all_deps, &scripts_map);
    let chosen_script = pick_start_script(framework, &scripts_map, &script_names, command_override);
    let script_body = chosen_script
        .as_ref()
        .and_then(|s| scripts_map.get(s))
        .map(String::as_str)
        .unwrap_or("");
    let recommended_command = chosen_script
        .as_ref()
        .map(|sc| format_node_script_command(pm, sc, linux));

    let mut port = command_override
        .and_then(|cmd| extract_port_from_script_body(cmd, &env_vars))
        .or_else(|| extract_port_from_script_body(script_body, &env_vars));
    let mut port_explicit = port.is_some();

    if port.is_none() {
        for k in ["PORT", "VITE_PORT", "VUE_APP_PORT", "DEV_SERVER_PORT", "SERVER_PORT"] {
            if let Some(p) = env_vars.get(k).and_then(|v| parse_port_val(v)) {
                port = Some(p);
                port_explicit = true;
                break;
            }
        }
    }

    let (cfg_port, cfg_base) = inspect_config_files_for_port_and_base(dir, framework, &env_vars);
    if port.is_none() {
        if let Some(cp) = cfg_port {
            port = Some(cp);
            port_explicit = true;
        }
    }
    if port.is_none() {
        port = default_port_for_framework(framework, script_body);
        port_explicit = false;
    }

    let mut base_path = cfg_base;
    if base_path.is_none() {
        for k in ["PUBLIC_URL", "BASE_URL", "VITE_BASE_URL", "VUE_APP_PUBLIC_PATH"] {
            if let Some(v) = env_vars.get(k) {
                if !v.trim().is_empty() {
                    base_path = normalize_base_path(Some(v));
                    break;
                }
            }
        }
    }
    if base_path.is_none() {
        if let Some(hp) = pkg.get("homepage").and_then(|v| v.as_str()) {
            if !hp.trim().is_empty() {
                base_path = normalize_base_path(Some(hp));
            }
        }
    }

    let is_frontend_dev_server = framework != "node"
        || is_dev_server_body(script_body)
        || command_override.map(is_dev_server_body).unwrap_or(false);
    let entry_url = if is_frontend_dev_server {
        port.map(|p| build_entry_url(p, base_path.as_deref(), "127.0.0.1"))
    } else {
        None
    };

    let package_name = pkg
        .get("name")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    AnalyzedNodeProject {
        has_package_json: true,
        package_name,
        package_manager: pm,
        framework,
        is_frontend_dev_server,
        scripts: script_names,
        chosen_script,
        recommended_command,
        port,
        port_explicit,
        base_path,
        entry_url,
    }
}

pub fn is_service_frontend_dev_server(service: &ServiceConfig) -> bool {
    if is_dev_server_body(&service.command) {
        return true;
    }
    if service.r#type != ServiceType::Node {
        return false;
    }
    if let Some(ref bp) = service.base_path {
        if !bp.trim().is_empty() && bp.trim() != "/" {
            return true;
        }
    }
    let p = Path::new(&service.cwd);
    if service.cwd.trim().is_empty() || !p.exists() {
        return false;
    }
    analyze_frontend_project(p, Some(&service.command), service.wsl_distro.is_some())
        .is_frontend_dev_server
}

pub fn resolve_effective_service_base_path(service: &ServiceConfig) -> Option<String> {
    if let Some(ref bp) = service.base_path {
        if !bp.trim().is_empty() {
            return normalize_base_path(Some(bp));
        }
    }
    if service.r#type != ServiceType::Node || service.wsl_distro.is_some() {
        return None;
    }
    let p = Path::new(&service.cwd);
    if service.cwd.trim().is_empty() || !p.exists() {
        return None;
    }
    analyze_frontend_project(p, Some(&service.command), false).base_path
}

pub fn deduplicate_candidate_ports(
    candidates: Vec<ScannedServiceCandidate>,
    existing_services: &[ServiceConfig],
) -> Vec<ScannedServiceCandidate> {
    let mut occupied: HashMap<u16, String> = HashMap::new();
    for svc in existing_services {
        if let Some(p) = svc.port {
            occupied.entry(p).or_insert_with(|| svc.name.clone());
        }
    }

    let next_available_port = |start: u16, occ: &HashMap<u16, String>| -> u16 {
        let mut p = start.saturating_add(1).max(1024);
        while occ.contains_key(&p) && p < 65535 {
            p += 1;
        }
        p
    };

    candidates
        .into_iter()
        .map(|mut cand| {
            let Some(orig_port) = cand.port else {
                return cand;
            };
            if cand.already_exists == Some(true) {
                occupied.entry(orig_port).or_insert_with(|| cand.name.clone());
                return cand;
            }
            if let Some(holder) = occupied.get(&orig_port).cloned() {
                let allocated = next_available_port(orig_port, &occupied);
                occupied.insert(allocated, cand.name.clone());
                let warning = if cand.port_explicit == Some(true) {
                    format!(
                        "配置端口 :{} 与服务「{}」重复，已分配无冲突端口 :{}",
                        orig_port, holder, allocated
                    )
                } else {
                    format!(
                        "默认端口 :{} 与服务「{}」冲突，已自动顺延为 :{}",
                        orig_port, holder, allocated
                    )
                };
                cand.port = Some(allocated);
                if cand.base_path.is_some() || cand.entry_url.is_some() {
                    cand.entry_url = Some(build_entry_url(
                        allocated,
                        cand.base_path.as_deref(),
                        "127.0.0.1",
                    ));
                }
                cand.description = format!("{} · ⚠ {}", cand.description, warning);
                cand.port_conflict_warning = Some(warning);
                cand
            } else {
                occupied.insert(orig_port, cand.name.clone());
                cand
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base_path_and_entry_url_joining_preserve_public_path() {
        assert_eq!(normalize_base_path(Some("/adsm_asp")), Some("/adsm_asp/".into()));
        assert_eq!(normalize_base_path(Some("adsm_asp/")), Some("/adsm_asp/".into()));
        assert_eq!(normalize_base_path(Some("./")), Some("/".into()));
        let entry = build_entry_url(8090, Some("/adsm_asp"), "127.0.0.1");
        assert_eq!(entry, "http://127.0.0.1:8090/adsm_asp/");
        assert_eq!(
            join_service_entry_url(&entry, Some("/")),
            "http://127.0.0.1:8090/adsm_asp/"
        );
        assert_eq!(
            join_service_entry_url(&entry, Some("/#/login")),
            "http://127.0.0.1:8090/adsm_asp/#/login"
        );
        assert_eq!(
            join_service_entry_url(&entry, Some("/adsm_asp/dashboard")),
            "http://127.0.0.1:8090/adsm_asp/dashboard"
        );
    }
}
