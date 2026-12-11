use crate::models::{LaunchOption, ScannedServiceCandidate, ServiceConfig, ServiceType};
use crate::runtime_manager::detect_project_runtime_requirement;
use regex::Regex;
use std::collections::HashSet;
use std::fs;
use std::path::Path;

const SKIP_DIRS: &[&str] = &[
    "node_modules",
    ".git",
    ".idea",
    ".vscode",
    "dist",
    "build",
    "target",
    "out",
    ".next",
    ".nuxt",
    ".turbo",
    "__pycache__",
    "venv",
    ".venv",
    "coverage",
    "src-tauri",
];

fn extract_port_from_config(content: &str) -> Option<u16> {
    if let Ok(re) = Regex::new(r"(?m)^\s*server\.port\s*[:=]\s*(\d{2,5})") {
        if let Some(caps) = re.captures(content) {
            if let Ok(p) = caps[1].parse::<u16>() {
                return Some(p);
            }
        }
    }
    if let Ok(re) = Regex::new(r"(?s)server\s*:.*?\n[ \t]+port\s*:\s*(\d{2,5})") {
        if let Some(caps) = re.captures(content) {
            if let Ok(p) = caps[1].parse::<u16>() {
                return Some(p);
            }
        }
    }
    None
}

fn scan_spring_resources(project_dir: &Path) -> (Vec<String>, Vec<String>, Option<u16>) {
    let resources_dir = project_dir.join("src").join("main").join("resources");
    let mut profiles = Vec::new();
    let mut seen_profiles = HashSet::new();
    let mut config_files = Vec::new();
    let mut port = None;

    let Ok(rd) = fs::read_dir(&resources_dir) else {
        return (profiles, config_files, port);
    };
    let re = Regex::new(r"^(application|bootstrap)(?:-([a-zA-Z0-9_.-]+))?\.(ya?ml|properties)$").unwrap();
    let on_profile_re = Regex::new(r"(?m)^\s*on-profile\s*:\s*([a-zA-Z0-9_., -]+)$").unwrap();

    for entry in rd.flatten() {
        let fname = entry.file_name().to_string_lossy().to_string();
        if let Some(caps) = re.captures(&fname) {
            config_files.push(format!("src/main/resources/{}", fname));
            if let Some(prof) = caps.get(2) {
                let p = prof.as_str().to_string();
                if seen_profiles.insert(p.clone()) {
                    profiles.push(p);
                }
            }
            if let Ok(text) = fs::read_to_string(entry.path()) {
                if port.is_none() {
                    port = extract_port_from_config(&text);
                }
                if fname.ends_with(".yml") || fname.ends_with(".yaml") {
                    for pc in on_profile_re.captures_iter(&text) {
                        for part in pc[1].split(',') {
                            let cleaned = part.trim().trim_matches(['"', '\'']);
                            if !cleaned.is_empty()
                                && !cleaned.contains('!')
                                && !cleaned.contains('&')
                                && !cleaned.contains('|')
                                && seen_profiles.insert(cleaned.to_string())
                            {
                                profiles.push(cleaned.to_string());
                            }
                        }
                    }
                }
            }
        }
    }
    profiles.sort();
    (profiles, config_files, port)
}

pub fn inspect_project_environments(
    dir_str: &str,
    command: Option<&str>,
) -> (Vec<String>, Vec<String>, Option<u16>) {
    let dir = Path::new(dir_str);
    if dir_str.trim().is_empty() || !dir.exists() || !dir.is_dir() {
        return (Vec::new(), Vec::new(), None);
    }

    // Check if command targets a specific Gradle (:submod:bootRun) or Maven (-pl submod) submodule
    let mut target_dir = dir.to_path_buf();
    if let Some(cmd) = command {
        let mut matched_sub = false;
        if let Ok(re) = Regex::new(r"(?:^|\s):([A-Za-z0-9_.:-]+):[A-Za-z0-9_-]+") {
            if let Some(caps) = re.captures(cmd) {
                let mod_rel = caps[1].replace(':', std::path::MAIN_SEPARATOR_STR);
                let cand = dir.join(&mod_rel);
                if cand.exists() && cand.is_dir() {
                    target_dir = cand;
                    matched_sub = true;
                }
            }
        }
        if !matched_sub {
            if let Ok(re) = Regex::new(r"(?:^|\s)-pl\s+([A-Za-z0-9_./\\-]+)") {
                if let Some(caps) = re.captures(cmd) {
                    let cand = dir.join(caps[1].trim());
                    if cand.exists() && cand.is_dir() {
                        target_dir = cand;
                    }
                }
            }
        }
    }

    let (mut spring_profiles, _, mut port) = scan_spring_resources(&target_dir);
    if spring_profiles.is_empty() && target_dir != dir {
        let (root_profiles, _, root_port) = scan_spring_resources(dir);
        spring_profiles = root_profiles;
        if port.is_none() {
            port = root_port;
        }
    }
    let env_files = scan_env_files(&target_dir);
    let env_files = if env_files.is_empty() && target_dir != dir {
        scan_env_files(dir)
    } else {
        env_files
    };
    if port.is_none() {
        port = detect_node_project_port(&target_dir, command);
        if port.is_none() && target_dir != dir {
            port = detect_node_project_port(dir, command);
        }
    }

    (spring_profiles, env_files, port)
}

fn detect_node_project_port(dir: &Path, command: Option<&str>) -> Option<u16> {
    let pkg_path = dir.join("package.json");
    if pkg_path.exists() {
        if let Ok(raw) = fs::read_to_string(&pkg_path) {
            if let Ok(pkg) = serde_json::from_str::<serde_json::Value>(&raw) {
                if let Some(scripts) = pkg.get("scripts").and_then(|s| s.as_object()) {
                    let mut chosen: Option<String> = None;
                    if let Some(cmd) = command {
                        if let Ok(re) = Regex::new(r"(?i)(?:npm\s+run|pnpm|yarn)\s+([A-Za-z0-9:_-]+)") {
                            if let Some(caps) = re.captures(cmd) {
                                let name = caps[1].to_string();
                                if scripts.contains_key(&name) {
                                    chosen = Some(name);
                                }
                            }
                        }
                    }
                    if chosen.is_none() {
                        let preferred = ["dev", "start", "serve", "dev:server", "dev:client", "preview"];
                        chosen = preferred
                            .iter()
                            .find(|p| scripts.contains_key(**p))
                            .map(|s| s.to_string())
                            .or_else(|| scripts.keys().next().cloned());
                    }
                    if let Some(sc_name) = chosen {
                        if let Some(body) = scripts.get(&sc_name).and_then(|v| v.as_str()) {
                            if let Ok(re) = Regex::new(r"(?i)(?:--port|-p|PORT=)\s*(\d{2,5})") {
                                if let Some(caps) = re.captures(body) {
                                    if let Ok(p) = caps[1].parse::<u16>() {
                                        if p > 0 {
                                            return Some(p);
                                        }
                                    }
                                }
                            }
                            if body.to_lowercase().contains("vite") {
                                return Some(5173);
                            }
                            if body.to_lowercase().contains("next") {
                                return Some(3000);
                            }
                        }
                    }
                }
            }
        }
    }
    for env_name in [".env.development", ".env.local", ".env"] {
        let ep = dir.join(env_name);
        if let Ok(text) = fs::read_to_string(&ep) {
            if let Ok(re) = Regex::new(r"(?m)^\s*(?:PORT|VITE_PORT)\s*=\s*(\d{2,5})\b") {
                if let Some(caps) = re.captures(&text) {
                    if let Ok(p) = caps[1].parse::<u16>() {
                        if p > 0 {
                            return Some(p);
                        }
                    }
                }
            }
        }
    }
    None
}

fn scan_env_files(dir: &Path) -> Vec<String> {
    let Ok(rd) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut files: Vec<String> = rd
        .flatten()
        .filter(|e| e.path().is_file())
        .map(|e| e.file_name().to_string_lossy().to_string())
        .filter(|f| {
            (f == ".env" || f.starts_with(".env."))
                && !f.ends_with(".example")
                && !f.ends_with(".sample")
        })
        .collect();
    files.sort();
    files
}

fn detect_node_pm(dir: &Path) -> &'static str {
    if dir.join("pnpm-lock.yaml").exists() {
        "pnpm"
    } else if dir.join("yarn.lock").exists() {
        "yarn"
    } else {
        "npm"
    }
}

fn strip_parent_xml(pom: &str) -> String {
    let re = Regex::new(r"(?s)<parent>.*?</parent>").unwrap();
    re.replace_all(pom, "").to_string()
}

pub fn scan_workspace_directory(
    root_dir: &str,
    existing_services: &[ServiceConfig],
) -> Result<Vec<ScannedServiceCandidate>, String> {
    let root = Path::new(root_dir);
    if !root.exists() || !root.is_dir() {
        return Err(format!("目录不存在或无法访问: {}", root_dir));
    }

    let existing_keys: HashSet<String> = existing_services
        .iter()
        .map(|s| format!("{}::{}", s.cwd.to_lowercase(), s.command.trim().to_lowercase()))
        .collect();

    let mut candidates = Vec::new();
    let mut counter: usize = 1;

    walk(root, 0, 4, &existing_keys, &mut candidates, &mut counter);
    Ok(candidates)
}

fn walk(
    dir: &Path,
    depth: usize,
    max_depth: usize,
    existing_keys: &HashSet<String>,
    candidates: &mut Vec<ScannedServiceCandidate>,
    counter: &mut usize,
) {
    if depth > max_depth {
        return;
    }
    let Ok(rd) = fs::read_dir(dir) else {
        return;
    };

    let mut files = HashSet::new();
    let mut subdirs = Vec::new();
    for entry in rd.flatten() {
        let p = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if p.is_dir() {
            if !SKIP_DIRS.contains(&name.as_str()) && !name.starts_with('.') {
                subdirs.push(p);
            }
        } else {
            files.insert(name);
        }
    }

    let dir_str = dir.to_string_lossy().to_string();
    let base_name = dir
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "service".into());
    let env_files = scan_env_files(dir);

    // 1. Maven pom.xml
    if files.contains("pom.xml") {
        if let Ok(pom_text) = fs::read_to_string(dir.join("pom.xml")) {
            let without_parent = strip_parent_xml(&pom_text);
            let is_pom_only = Regex::new(r"<packaging>\s*pom\s*</packaging>")
                .unwrap()
                .is_match(&without_parent);
            let is_spring = pom_text.contains("spring-boot")
                || pom_text.contains("org.springframework.boot")
                || dir.join("src").join("main").join("java").exists();
            if !is_pom_only && is_spring {
                let artifact = Regex::new(r"<artifactId>\s*([^<\s]+)\s*</artifactId>")
                    .unwrap()
                    .captures(&without_parent)
                    .map(|c| c[1].to_string())
                    .unwrap_or_else(|| base_name.clone());
                let (profiles, config_files, port) = scan_spring_resources(dir);
                let has_mvnw = files.contains("mvnw.cmd") || files.contains("mvnw");
                let command = if has_mvnw {
                    ".\\mvnw.cmd spring-boot:run".to_string()
                } else {
                    "mvn spring-boot:run".to_string()
                };
                let key = format!("{}::{}", dir_str.to_lowercase(), command.to_lowercase());
                let desc = if profiles.is_empty() {
                    "Maven Spring Boot".into()
                } else {
                    format!("Maven Spring Boot · Profiles: {}", profiles.join(", "))
                };
                candidates.push(ScannedServiceCandidate {
                    temp_id: format!("scan-{}", *counter),
                    name: artifact,
                    r#type: ServiceType::Spring,
                    cwd: dir_str.clone(),
                    command,
                    args: None,
                    port: Some(port.unwrap_or(8080)),
                    spring_build_tool: Some("maven".into()),
                    spring_profiles: profiles,
                    spring_config_files: config_files,
                    env_files: env_files.clone(),
                    scripts: None,
                    required_runtime: detect_project_runtime_requirement(&dir_str, Some(&ServiceType::Spring)),
                    description: desc,
                    already_exists: Some(existing_keys.contains(&key)),
                });
                *counter += 1;
            }
        }
    }

    // 2. Gradle
    if files.contains("build.gradle") || files.contains("build.gradle.kts") {
        let gf = if files.contains("build.gradle.kts") {
            "build.gradle.kts"
        } else {
            "build.gradle"
        };
        if let Ok(content) = fs::read_to_string(dir.join(gf)) {
            if content.contains("spring-boot") || content.contains("org.springframework.boot") {
                let (profiles, config_files, port) = scan_spring_resources(dir);
                let has_gradlew = files.contains("gradlew.bat") || files.contains("gradlew");
                let command = if has_gradlew {
                    ".\\gradlew.bat bootRun".to_string()
                } else {
                    "gradle bootRun".to_string()
                };
                let key = format!("{}::{}", dir_str.to_lowercase(), command.to_lowercase());
                let desc = if profiles.is_empty() {
                    "Gradle Spring Boot".into()
                } else {
                    format!("Gradle Spring Boot · Profiles: {}", profiles.join(", "))
                };
                candidates.push(ScannedServiceCandidate {
                    temp_id: format!("scan-{}", *counter),
                    name: base_name.clone(),
                    r#type: ServiceType::Spring,
                    cwd: dir_str.clone(),
                    command,
                    args: None,
                    port: Some(port.unwrap_or(8080)),
                    spring_build_tool: Some("gradle".into()),
                    spring_profiles: profiles,
                    spring_config_files: config_files,
                    env_files: env_files.clone(),
                    scripts: None,
                    required_runtime: detect_project_runtime_requirement(&dir_str, Some(&ServiceType::Spring)),
                    description: desc,
                    already_exists: Some(existing_keys.contains(&key)),
                });
                *counter += 1;
            }
        }
    }

    // 3. Node.js package.json
    if files.contains("package.json") {
        if let Ok(raw) = fs::read_to_string(dir.join("package.json")) {
            if let Ok(pkg) = serde_json::from_str::<serde_json::Value>(&raw) {
                if let Some(scripts_map) = pkg.get("scripts").and_then(|s| s.as_object()) {
                    let script_names: Vec<String> = scripts_map.keys().cloned().collect();
                    let preferred = ["dev", "start", "serve", "dev:server", "dev:client", "preview"];
                    let chosen = preferred
                        .iter()
                        .find(|p| script_names.iter().any(|s| s == *p))
                        .map(|s| s.to_string())
                        .or_else(|| script_names.first().cloned());

                    if let Some(chosen_script) = chosen {
                        let pm = detect_node_pm(dir);
                        let command = if pm == "npm" {
                            format!("npm run {}", chosen_script)
                        } else {
                            format!("{} {}", pm, chosen_script)
                        };
                        let body = scripts_map
                            .get(&chosen_script)
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        let port = Regex::new(r"(?i)(?:--port|-p|PORT=)\s*(\d{2,5})")
                            .unwrap()
                            .captures(body)
                            .and_then(|c| c[1].parse::<u16>().ok())
                            .or_else(|| {
                                if body.contains("vite") {
                                    Some(5173)
                                } else if body.contains("next") {
                                    Some(3000)
                                } else {
                                    None
                                }
                            });
                        let pkg_name = pkg
                            .get("name")
                            .and_then(|n| n.as_str())
                            .map(str::to_string)
                            .unwrap_or_else(|| base_name.clone());
                        let key = format!("{}::{}", dir_str.to_lowercase(), command.to_lowercase());
                        let preview_scripts: Vec<String> =
                            script_names.iter().take(5).cloned().collect();
                        candidates.push(ScannedServiceCandidate {
                            temp_id: format!("scan-{}", *counter),
                            name: pkg_name,
                            r#type: ServiceType::Node,
                            cwd: dir_str.clone(),
                            command,
                            args: None,
                            port,
                            spring_build_tool: None,
                            spring_profiles: vec![],
                            spring_config_files: vec![],
                            env_files,
                            scripts: Some(script_names),
                            required_runtime: detect_project_runtime_requirement(&dir_str, Some(&ServiceType::Node)),
                            description: format!("Node.js ({}) · scripts: {}", pm, preview_scripts.join(", ")),
                            already_exists: Some(existing_keys.contains(&key)),
                        });
                        *counter += 1;
                    }
                }
            }
        }
    }

    for sub in subdirs {
        walk(&sub, depth + 1, max_depth, existing_keys, candidates, counter);
    }
}

fn collect_spring_main_classes(base_dir: &Path, limit: usize) -> Vec<(String, String)> {
    let mut results: Vec<(String, String)> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut visited_files: usize = 0;

    fn walk_src(
        dir: &Path,
        visited: &mut usize,
        limit: usize,
        seen: &mut HashSet<String>,
        out: &mut Vec<(String, String)>,
        pkg_re: &Regex,
        class_re: &Regex,
    ) {
        if *visited >= 500 || out.len() >= limit {
            return;
        }
        let Ok(rd) = fs::read_dir(dir) else {
            return;
        };
        for entry in rd.flatten() {
            if *visited >= 500 || out.len() >= limit {
                break;
            }
            let p = entry.path();
            if p.is_dir() {
                let name = entry.file_name().to_string_lossy().to_string();
                if SKIP_DIRS.contains(&name.as_str()) {
                    continue;
                }
                walk_src(&p, visited, limit, seen, out, pkg_re, class_re);
            } else if p.is_file() {
                let ext = p.extension().and_then(|e| e.to_str()).unwrap_or("");
                if ext != "java" && ext != "kt" {
                    continue;
                }
                *visited += 1;
                let Ok(content) = fs::read_to_string(&p) else {
                    continue;
                };
                let is_spring_app = content.contains("@SpringBootApplication")
                    || content.contains("SpringApplication.run(")
                    || content.contains("runApplication<");
                if !is_spring_app {
                    continue;
                }
                let pkg = pkg_re
                    .captures(&content)
                    .and_then(|c| c.get(1))
                    .map(|m| m.as_str().trim().to_string())
                    .unwrap_or_default();
                let cls = class_re
                    .captures(&content)
                    .and_then(|c| c.get(1))
                    .map(|m| m.as_str().trim().to_string())
                    .or_else(|| p.file_stem().map(|s| s.to_string_lossy().to_string()))
                    .unwrap_or_default();
                if cls.is_empty() {
                    continue;
                }
                let fqn = if pkg.is_empty() {
                    cls.clone()
                } else {
                    format!("{}.{}", pkg, cls)
                };
                if seen.insert(fqn.clone()) {
                    out.push((cls, fqn));
                }
            }
        }
    }

    let pkg_re = Regex::new(r"(?m)^\s*package\s+([a-zA-Z0-9_.]+)\s*;?").unwrap();
    let class_re = Regex::new(r"(?m)\bclass\s+([A-Za-z0-9_]+)").unwrap();

    for sub in ["src/main/java", "src/main/kotlin"] {
        let src = base_dir.join(sub);
        if src.exists() {
            walk_src(&src, &mut visited_files, limit, &mut seen, &mut results, &pkg_re, &class_re);
        }
    }
    results
}

fn extract_gradle_custom_tasks(build_text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let ignore = [
        "clean", "test", "check", "build", "jar", "bootjar", "compilejava", "compilekotlin",
        "processresources", "javadoc", "wrapper", "assemble", "classes", "testclasses",
    ];
    let patterns = [
        r#"tasks\.register(?:<[^>]+>)?\(\s*['"]([A-Za-z0-9_.-]+)['"]"#,
        r#"(?m)^\s*task\s+([A-Za-z0-9_.-]+)\s*(?:\(|\{)"#,
        r#"val\s+([A-Za-z0-9_.-]+)\s+by\s+tasks\.registering"#,
    ];
    for pat in patterns {
        if let Ok(re) = Regex::new(pat) {
            for caps in re.captures_iter(build_text) {
                let name = caps[1].trim().to_string();
                let lower = name.to_lowercase();
                if ignore.contains(&lower.as_str()) {
                    continue;
                }
                if seen.insert(name.clone()) {
                    out.push(name);
                }
            }
        }
    }
    out
}

fn extract_gradle_submodules(settings_text: &str) -> Vec<String> {
    let mut mods = Vec::new();
    let mut seen = HashSet::new();
    // Match include(...) or include 'a', 'b' lines
    let line_re = Regex::new(r#"(?m)^\s*include\b([^\r\n]+)"#).unwrap();
    let str_re = Regex::new(r#"['"]([^'"]+)['"]"#).unwrap();
    for line_cap in line_re.captures_iter(settings_text) {
        let rest = &line_cap[1];
        for s_cap in str_re.captures_iter(rest) {
            let raw = s_cap[1].trim().trim_start_matches(':');
            if !raw.is_empty() && seen.insert(raw.to_string()) {
                mods.push(raw.to_string());
            }
        }
    }
    mods
}

fn collect_jars_in_dir(dir: &Path, rel_prefix: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let Ok(rd) = fs::read_dir(dir) else {
        return out;
    };
    for entry in rd.flatten() {
        let p = entry.path();
        if !p.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        let lower = name.to_lowercase();
        if !lower.ends_with(".jar")
            || lower.ends_with("-plain.jar")
            || lower.ends_with("-sources.jar")
            || lower.ends_with("-javadoc.jar")
            || lower.ends_with(".original")
        {
            continue;
        }
        out.push((name.clone(), format!("{}/{}", rel_prefix, name)));
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

pub fn inspect_project_launch_options(dir_str: &str, linux: bool) -> Vec<LaunchOption> {
    let dir = Path::new(dir_str);
    if dir_str.trim().is_empty() || !dir.exists() || !dir.is_dir() {
        return Vec::new();
    }

    let mut options: Vec<LaunchOption> = Vec::new();
    let mut seen_cmds: HashSet<String> = HashSet::new();
    let shell_arg = |value: &str| {
        if linux && (value.is_empty() || !value.bytes().all(|b| {
            b.is_ascii_alphanumeric() || b"_./:@+-".contains(&b)
        })) {
            crate::wsl::quote(value)
        } else {
            value.to_owned()
        }
    };
    let mut push_opt = |opt: LaunchOption| {
        let key = if linux { opt.command.clone() } else { opt.command.to_lowercase() };
        if seen_cmds.insert(key) {
            options.push(opt);
        }
    };

    // 1. Gradle inspection
    let gradle_groovy = dir.join("build.gradle");
    let gradle_kts = dir.join("build.gradle.kts");
    let settings_groovy = dir.join("settings.gradle");
    let settings_kts = dir.join("settings.gradle.kts");
    let has_gradle = gradle_groovy.exists()
        || gradle_kts.exists()
        || settings_groovy.exists()
        || settings_kts.exists();

    if has_gradle {
        let g_cmd = if linux && dir.join("gradlew").exists() {
            "./gradlew"
        } else if !linux && dir.join("gradlew.bat").exists() {
            ".\\gradlew.bat"
        } else {
            "gradle"
        };

        let root_build = fs::read_to_string(&gradle_kts)
            .or_else(|_| fs::read_to_string(&gradle_groovy))
            .unwrap_or_default();

        if root_build.contains("org.springframework.boot") || root_build.contains("spring-boot") {
            push_opt(LaunchOption {
                label: "bootRun (默认)".into(),
                command: format!("{} bootRun", g_cmd),
                category: "task".into(),
                build_tool: Some("gradle".into()),
                description: Some("Spring Boot 默认启动任务".into()),
            });
        }
        if root_build.contains("'application'") || root_build.contains("\"application\"") || root_build.contains("application {") {
            push_opt(LaunchOption {
                label: "run (Application 插件)".into(),
                command: format!("{} run", g_cmd),
                category: "task".into(),
                build_tool: Some("gradle".into()),
                description: Some("Gradle application 插件运行任务".into()),
            });
        }

        // Custom Gradle tasks in root build file
        for t in extract_gradle_custom_tasks(&root_build) {
            push_opt(LaunchOption {
                label: format!("Task · {}", t),
                command: format!("{} {}", g_cmd, shell_arg(&t)),
                category: "task".into(),
                build_tool: Some("gradle".into()),
                description: Some("来自 build.gradle 自定义任务".into()),
            });
        }

        // Submodules in settings.gradle(.kts)
        let settings_text = fs::read_to_string(&settings_kts)
            .or_else(|_| fs::read_to_string(&settings_groovy))
            .unwrap_or_default();
        for m in extract_gradle_submodules(&settings_text) {
            let gradle_path = format!(":{}", m.replace(['/', '\\'], ":"));
            let mod_dir = dir.join(m.replace(':', std::path::MAIN_SEPARATOR_STR));
            let mod_build = fs::read_to_string(mod_dir.join("build.gradle.kts"))
                .or_else(|_| fs::read_to_string(mod_dir.join("build.gradle")))
                .unwrap_or_default();

            let mod_has_boot = mod_build.contains("org.springframework.boot")
                || mod_build.contains("spring-boot")
                || mod_build.contains("bootRun");
            let mod_has_app = mod_build.contains("'application'")
                || mod_build.contains("\"application\"")
                || mod_build.contains("application {");

            if mod_has_boot || !collect_spring_main_classes(&mod_dir, 1).is_empty() {
                push_opt(LaunchOption {
                    label: format!("模块 · {}:bootRun", gradle_path),
                    command: format!("{} {}", g_cmd, shell_arg(&format!("{gradle_path}:bootRun"))),
                    category: "module".into(),
                    build_tool: Some("gradle".into()),
                    description: Some(format!("子模块 {} 的 Spring Boot 启动", m)),
                });
            } else if mod_has_app {
                push_opt(LaunchOption {
                    label: format!("模块 · {}:run", gradle_path),
                    command: format!("{} {}", g_cmd, shell_arg(&format!("{gradle_path}:run"))),
                    category: "module".into(),
                    build_tool: Some("gradle".into()),
                    description: Some(format!("子模块 {} 的 run 任务", m)),
                });
            }

            for t in extract_gradle_custom_tasks(&mod_build) {
                let tl = t.to_lowercase();
                if tl.contains("run") || tl.contains("start") || tl.contains("boot") || tl.contains("serve") {
                    push_opt(LaunchOption {
                        label: format!("模块任务 · {}:{}", gradle_path, t),
                        command: format!("{} {}", g_cmd, shell_arg(&format!("{gradle_path}:{t}"))),
                        category: "task".into(),
                        build_tool: Some("gradle".into()),
                        description: Some(format!("来自子模块 {}", m)),
                    });
                }
            }
        }

        // Multiple Spring Boot main classes in root module
        let main_classes = collect_spring_main_classes(dir, 12);
        for (simple, fqn) in main_classes {
            push_opt(LaunchOption {
                label: format!("启动类 · {}", simple),
                command: format!("{} bootRun -Pservicedeck.mainClass={}", g_cmd, fqn),
                category: "mainClass".into(),
                build_tool: Some("gradle".into()),
                description: Some(fqn),
            });
        }

        // Built JARs in build/libs
        for (name, rel) in collect_jars_in_dir(&dir.join("build").join("libs"), "build/libs") {
            push_opt(LaunchOption {
                label: format!("JAR · {}", name),
                command: format!("java -jar {}", shell_arg(&rel)),
                category: "jar".into(),
                build_tool: Some("jar".into()),
                description: Some("直接运行已打包的可执行 JAR".into()),
            });
        }
    }

    // 2. Maven inspection
    let pom_path = dir.join("pom.xml");
    if pom_path.exists() {
        let m_cmd = if linux && dir.join("mvnw").exists() {
            "./mvnw"
        } else if !linux && dir.join("mvnw.cmd").exists() {
            ".\\mvnw.cmd"
        } else {
            "mvn"
        };
        let pom = fs::read_to_string(&pom_path).unwrap_or_default();
        if pom.contains("spring-boot") || pom.contains("org.springframework.boot") {
            push_opt(LaunchOption {
                label: "spring-boot:run (默认)".into(),
                command: format!("{} spring-boot:run", m_cmd),
                category: "task".into(),
                build_tool: Some("maven".into()),
                description: Some("Maven Spring Boot 默认启动".into()),
            });
        }

        if let Ok(mod_re) = Regex::new(r"<module>\s*([^<\s]+)\s*</module>") {
            for caps in mod_re.captures_iter(&pom) {
                let m = caps[1].trim();
                if !m.is_empty() {
                    push_opt(LaunchOption {
                        label: format!("模块 · {} (spring-boot:run)", m),
                        command: format!("{} -pl {} spring-boot:run", m_cmd, shell_arg(m)),
                        category: "module".into(),
                        build_tool: Some("maven".into()),
                        description: Some("来自 pom.xml <modules>".into()),
                    });
                }
            }
        }

        for (simple, fqn) in collect_spring_main_classes(dir, 12) {
            push_opt(LaunchOption {
                label: format!("启动类 · {}", simple),
                command: format!("{} spring-boot:run -Dspring-boot.run.main-class={}", m_cmd, fqn),
                category: "mainClass".into(),
                build_tool: Some("maven".into()),
                description: Some(fqn),
            });
        }

        for (name, rel) in collect_jars_in_dir(&dir.join("target"), "target") {
            push_opt(LaunchOption {
                label: format!("JAR · {}", name),
                command: format!("java -jar {}", shell_arg(&rel)),
                category: "jar".into(),
                build_tool: Some("jar".into()),
                description: Some("直接运行 target 目录下的可执行 JAR".into()),
            });
        }
    }

    // 3. Node.js package.json scripts
    let pkg_path = dir.join("package.json");
    if pkg_path.exists() {
        if let Ok(raw) = fs::read_to_string(&pkg_path) {
            if let Ok(pkg) = serde_json::from_str::<serde_json::Value>(&raw) {
                if let Some(scripts) = pkg.get("scripts").and_then(|s| s.as_object()) {
                    let pm = detect_node_pm(dir);
                    for (k, v) in scripts {
                        let script = shell_arg(k);
                        let cmd = if pm == "yarn" {
                            format!("yarn {}", script)
                        } else if pm == "pnpm" {
                            format!("pnpm {}", script)
                        } else {
                            format!("npm run {}", script)
                        };
                        push_opt(LaunchOption {
                            label: format!("script · {}", k),
                            command: cmd,
                            category: "script".into(),
                            build_tool: None,
                            description: v.as_str().map(str::to_string),
                        });
                    }
                }
            }
        }
    }

    options
}
