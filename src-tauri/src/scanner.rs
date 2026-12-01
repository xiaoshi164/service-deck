use crate::models::{ScannedServiceCandidate, ServiceConfig, ServiceType};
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
            if port.is_none() {
                if let Ok(text) = fs::read_to_string(entry.path()) {
                    port = extract_port_from_config(&text);
                }
            }
        }
    }
    (profiles, config_files, port)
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
