use crate::models::{
    AppConfig, EnvPreset, LoadedEnvFileInfo, ResolvedEnvEntry, ResolvedEnvPreview,
    ResolvedRuntimes, RuntimeInstall, RuntimeKind, ServiceConfig, ServiceType,
};
use crate::runtime_manager::match_best_runtime;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

pub fn parse_dot_env(content: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let cleaned = line.strip_prefix("export ").map(str::trim).unwrap_or(line);
        let Some(eq_idx) = cleaned.find('=') else {
            continue;
        };
        if eq_idx == 0 {
            continue;
        }
        let key = cleaned[..eq_idx].trim().to_string();
        let mut val = cleaned[eq_idx + 1..].trim().to_string();
        if ((val.starts_with('"') && val.ends_with('"'))
            || (val.starts_with('\'') && val.ends_with('\'')))
            && val.len() >= 2
        {
            val = val[1..val.len() - 1]
                .replace("\\n", "\n")
                .replace("\\r", "\r")
                .replace("\\t", "\t");
        } else if let Some(comment_idx) = val.find(" #") {
            val = val[..comment_idx].trim().to_string();
        }
        if !key.is_empty() {
            out.push((key, val));
        }
    }
    out
}

fn read_env_file_safe(cwd: &str, file_path: &str) -> (LoadedEnvFileInfo, Vec<(String, String)>) {
    let p = Path::new(file_path);
    let resolved = if p.is_absolute() {
        p.to_path_buf()
    } else {
        Path::new(cwd).join(file_path)
    };
    if resolved.exists() && resolved.is_file() {
        if let Ok(content) = fs::read_to_string(&resolved) {
            let vars = parse_dot_env(&content);
            return (
                LoadedEnvFileInfo {
                    path: file_path.to_string(),
                    resolved_path: resolved.to_string_lossy().to_string(),
                    exists: true,
                    count: vars.len(),
                },
                vars,
            );
        }
    }
    (
        LoadedEnvFileInfo {
            path: file_path.to_string(),
            resolved_path: resolved.to_string_lossy().to_string(),
            exists: false,
            count: 0,
        },
        Vec::new(),
    )
}

fn detect_spring_tool(command: &str) -> &'static str {
    let c = command.to_lowercase();
    if c.contains("mvn") || c.contains("mvnw") {
        "maven"
    } else if c.contains("gradle") || c.contains("gradlew") {
        "gradle"
    } else if c.contains("-jar") {
        "jar"
    } else {
        "custom"
    }
}

fn resolve_effective_spring_tool<'a>(command: &str, configured: Option<&'a str>) -> &'a str {
    let from_cmd = detect_spring_tool(command);
    if from_cmd != "custom" {
        return from_cmd;
    }
    configured.unwrap_or("custom")
}

fn replace_leading_wrapper(command: &str, prefixes: &[&str], replacement_exe: &str) -> String {
    let trimmed = command.trim();
    let lower = trimmed.to_ascii_lowercase();
    for p in prefixes {
        if lower == *p {
            return format!("\"{}\"", replacement_exe);
        }
        if lower.starts_with(p) {
            let rest = &trimmed[p.len()..];
            if rest.starts_with(char::is_whitespace) {
                return format!("\"{}\"{}", replacement_exe, rest);
            }
        }
    }
    trimmed.to_string()
}

pub struct ExecutionResolution {
    pub preview: ResolvedEnvPreview,
    pub spawn_env: HashMap<String, String>,
    pub preset: Option<EnvPreset>,
}

pub fn resolve_service_execution(
    service: &ServiceConfig,
    config: &AppConfig,
    preset_id_override: Option<&str>,
    preset_name_override: Option<&str>,
    all_runtimes: &[RuntimeInstall],
) -> ExecutionResolution {
    let preset: Option<EnvPreset> = if let Some(pid) = preset_id_override {
        service.presets.iter().find(|p| p.id == pid).cloned()
    } else if let Some(pname) = preset_name_override {
        service
            .presets
            .iter()
            .find(|p| p.name.eq_ignore_ascii_case(pname))
            .cloned()
    } else {
        None
    }
    .or_else(|| {
        service
            .active_preset_id
            .as_deref()
            .and_then(|aid| service.presets.iter().find(|p| p.id == aid).cloned())
    });

    let group_map: HashMap<&str, &crate::models::EnvGroup> = config
        .env_groups
        .iter()
        .map(|g| (g.id.as_str(), g))
        .collect();

    let mut order: Vec<String> = Vec::new();
    let mut merged: HashMap<String, ResolvedEnvEntry> = HashMap::new();
    let mut loaded_files: Vec<LoadedEnvFileInfo> = Vec::new();

    fn insert_var(
        order: &mut Vec<String>,
        merged: &mut HashMap<String, ResolvedEnvEntry>,
        key: &str,
        value: String,
        source: String,
    ) {
        let trimmed = key.trim();
        if trimmed.is_empty() {
            return;
        }
        if !merged.contains_key(trimmed) {
            order.push(trimmed.to_string());
        }
        merged.insert(
            trimmed.to_string(),
            ResolvedEnvEntry {
                key: trimmed.to_string(),
                value,
                source,
            },
        );
    }

    // 1. Service base global env groups
    for gid in &service.env_group_ids {
        if let Some(group) = group_map.get(gid.as_str()) {
            for v in &group.vars {
                if v.enabled == Some(false) {
                    continue;
                }
                insert_var(
                    &mut order,
                    &mut merged,
                    &v.key,
                    v.value.clone(),
                    format!("全局组: {}", group.name),
                );
            }
        }
    }

    // 2. Service base vars
    for v in &service.vars {
        if v.enabled == Some(false) {
            continue;
        }
        insert_var(
            &mut order,
            &mut merged,
            &v.key,
            v.value.clone(),
            "服务基础配置".into(),
        );
    }

    // 3. Preset env groups
    if let Some(ref p) = preset {
        if let Some(ref gids) = p.env_group_ids {
            for gid in gids {
                if let Some(group) = group_map.get(gid.as_str()) {
                    for v in &group.vars {
                        if v.enabled == Some(false) {
                            continue;
                        }
                        insert_var(
                            &mut order,
                            &mut merged,
                            &v.key,
                            v.value.clone(),
                            format!("环境[{}] · 全局组: {}", p.name, group.name),
                        );
                    }
                }
            }
        }
        // 4. Preset .env files
        if let Some(ref files) = p.env_files {
            for ef in files {
                let ef_t = ef.trim();
                if ef_t.is_empty() {
                    continue;
                }
                let (info, vars) = read_env_file_safe(&service.cwd, ef_t);
                loaded_files.push(info);
                for (k, val) in vars {
                    insert_var(&mut order, &mut merged, &k, val, format!("文件: {}", ef_t));
                }
            }
        }
        // 5. Preset override vars
        if let Some(ref pvars) = p.vars {
            for v in pvars {
                if v.enabled == Some(false) {
                    continue;
                }
                insert_var(
                    &mut order,
                    &mut merged,
                    &v.key,
                    v.value.clone(),
                    format!("环境覆盖: {}", p.name),
                );
            }
        }
    }

    let effective_port = preset.as_ref().and_then(|p| p.port).or(service.port);
    let spring_profile = preset
        .as_ref()
        .and_then(|p| p.spring_profile.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    if let Some(port) = effective_port {
        if service.r#type == ServiceType::Node && !merged.contains_key("PORT") {
            insert_var(&mut order, &mut merged, "PORT", port.to_string(), "端口配置".into());
        }
    }

    if service.r#type == ServiceType::Spring {
        insert_var(
            &mut order,
            &mut merged,
            "SPRING_OUTPUT_ANSI_ENABLED",
            "ALWAYS".into(),
            "内置日志彩色支持".into(),
        );
        if let Some(ref sp) = spring_profile {
            insert_var(
                &mut order,
                &mut merged,
                "SPRING_PROFILES_ACTIVE",
                sp.clone(),
                format!("Spring Profile ({})", sp),
            );
        }
        if let Some(port) = effective_port {
            insert_var(
                &mut order,
                &mut merged,
                "SERVER_PORT",
                port.to_string(),
                "端口配置".into(),
            );
        }
    } else if !merged.contains_key("FORCE_COLOR") {
        insert_var(
            &mut order,
            &mut merged,
            "FORCE_COLOR",
            "1".into(),
            "内置日志彩色支持".into(),
        );
    }

    if let Some(ref p) = preset {
        if !merged.contains_key("APP_ENV") {
            insert_var(
                &mut order,
                &mut merged,
                "APP_ENV",
                p.name.clone(),
                format!("预设环境: {}", p.name),
            );
        }
    }

    // Runtime resolution & PATH/JAVA_HOME injection (resolved before command build so Gradle/Java can use it)
    let mut resolved_runtimes = ResolvedRuntimes::default();
    let mut path_prefixes: Vec<String> = Vec::new();
    let effective_spring_tool =
        resolve_effective_spring_tool(&service.command, service.spring_build_tool.as_deref());
    let cmd_lower = service.command.to_lowercase();

    if service.r#type == ServiceType::Spring
        || service.java_runtime_id.is_some()
        || service.maven_runtime_id.is_some()
        || service.gradle_runtime_id.is_some()
    {
        if service.r#type == ServiceType::Spring || service.java_runtime_id.is_some() {
            let req_major = service
                .required_runtime
                .as_ref()
                .filter(|r| r.kind == RuntimeKind::Java)
                .and_then(|r| r.major);
            if let Some(java_rt) = match_best_runtime(
                all_runtimes,
                RuntimeKind::Java,
                service.java_runtime_id.as_deref(),
                req_major,
            ) {
                insert_var(
                    &mut order,
                    &mut merged,
                    "JAVA_HOME",
                    java_rt.home_dir.clone(),
                    format!("运行环境: {}", java_rt.name),
                );
                path_prefixes.push(
                    PathBuf::from(&java_rt.home_dir)
                        .join("bin")
                        .to_string_lossy()
                        .to_string(),
                );
                resolved_runtimes.java = Some(java_rt);
            }
        }

        let needs_maven = (effective_spring_tool == "maven" && !cmd_lower.contains("mvnw"))
            || service.maven_runtime_id.is_some();
        if needs_maven {
            if let Some(mvn_rt) = match_best_runtime(
                all_runtimes,
                RuntimeKind::Maven,
                service.maven_runtime_id.as_deref(),
                None,
            ) {
                insert_var(
                    &mut order,
                    &mut merged,
                    "MAVEN_HOME",
                    mvn_rt.home_dir.clone(),
                    format!("运行环境: {}", mvn_rt.name),
                );
                path_prefixes.push(
                    PathBuf::from(&mvn_rt.home_dir)
                        .join("bin")
                        .to_string_lossy()
                        .to_string(),
                );
                resolved_runtimes.maven = Some(mvn_rt);
            }
        }

        let needs_gradle = (effective_spring_tool == "gradle" && !cmd_lower.contains("gradlew"))
            || service.gradle_runtime_id.is_some();
        if needs_gradle {
            if let Some(gradle_rt) = match_best_runtime(
                all_runtimes,
                RuntimeKind::Gradle,
                service.gradle_runtime_id.as_deref(),
                None,
            ) {
                insert_var(
                    &mut order,
                    &mut merged,
                    "GRADLE_HOME",
                    gradle_rt.home_dir.clone(),
                    format!("运行环境: {}", gradle_rt.name),
                );
                path_prefixes.push(
                    PathBuf::from(&gradle_rt.home_dir)
                        .join("bin")
                        .to_string_lossy()
                        .to_string(),
                );
                resolved_runtimes.gradle = Some(gradle_rt);
            }
        }
    }

    if service.r#type == ServiceType::Node || service.node_runtime_id.is_some() {
        let req_major = service
            .required_runtime
            .as_ref()
            .filter(|r| r.kind == RuntimeKind::Node)
            .and_then(|r| r.major);
        if let Some(node_rt) = match_best_runtime(
            all_runtimes,
            RuntimeKind::Node,
            service.node_runtime_id.as_deref(),
            req_major,
        ) {
            path_prefixes.push(node_rt.home_dir.clone());
            resolved_runtimes.node = Some(node_rt);
        }
    }

    // Build command
    let explicit_maven = service
        .maven_runtime_id
        .as_deref()
        .map(|id| !id.is_empty() && id != "auto" && id != "system")
        .unwrap_or(false);
    let explicit_gradle = service
        .gradle_runtime_id
        .as_deref()
        .map(|id| !id.is_empty() && id != "auto" && id != "system")
        .unwrap_or(false);

    let mut base_command = service.command.trim().to_string();
    if explicit_maven {
        if let Some(ref mvn_rt) = resolved_runtimes.maven {
            base_command = replace_leading_wrapper(
                &base_command,
                &[".\\mvnw.cmd", "./mvnw.cmd", "mvnw.cmd", ".\\mvnw", "./mvnw", "mvnw"],
                &mvn_rt.executable_path,
            );
        }
    }
    if explicit_gradle {
        if let Some(ref gradle_rt) = resolved_runtimes.gradle {
            base_command = replace_leading_wrapper(
                &base_command,
                &[
                    ".\\gradlew.bat",
                    "./gradlew.bat",
                    "gradlew.bat",
                    ".\\gradlew",
                    "./gradlew",
                    "gradlew",
                ],
                &gradle_rt.executable_path,
            );
        }
    }

    let mut parts: Vec<String> = vec![base_command];
    if let Some(ref a) = service.args {
        if !a.trim().is_empty() {
            parts.push(a.trim().to_string());
        }
    }

    let combined_jvm = [
        service.jvm_args.as_deref().map(str::trim).unwrap_or(""),
        preset
            .as_ref()
            .and_then(|p| p.jvm_args.as_deref())
            .map(str::trim)
            .unwrap_or(""),
    ]
    .into_iter()
    .filter(|s| !s.is_empty())
    .collect::<Vec<_>>()
    .join(" ");

    let extra_args = preset
        .as_ref()
        .and_then(|p| p.extra_args.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if service.r#type == ServiceType::Spring {
        // Always prioritize actual command syntax to avoid mismatched Maven/Gradle flags
        let tool = resolve_effective_spring_tool(&service.command, service.spring_build_tool.as_deref());
        match tool {
            "jar" => {
                let full_cmd = parts.join(" ");
                let jvm_enc = format!("-Dfile.encoding=UTF-8 {}", combined_jvm).trim().to_string();
                let rebuilt = if let Some(idx) = full_cmd.find(" -jar ") {
                    format!("{} {}{}", &full_cmd[..idx], jvm_enc, &full_cmd[idx..])
                } else {
                    full_cmd
                };
                let mut sargs = vec![rebuilt.clone()];
                if let Some(ref sp) = spring_profile {
                    if !rebuilt.contains("spring.profiles.active") {
                        sargs.push(format!("--spring.profiles.active={}", sp));
                    }
                }
                if let Some(port) = effective_port {
                    if !rebuilt.contains("server.port") {
                        sargs.push(format!("--server.port={}", port));
                    }
                }
                if let Some(ea) = extra_args {
                    sargs.push(ea.to_string());
                }
                parts = vec![sargs.join(" ")];
            }
            "maven" => {
                let jvm_enc = format!("-Dfile.encoding=UTF-8 {}", combined_jvm).trim().to_string();
                let joined = parts.join(" ");
                if !jvm_enc.is_empty() && !joined.contains("spring-boot.run.jvmArguments") {
                    parts.push(format!("\"-Dspring-boot.run.jvmArguments={}\"", jvm_enc));
                }
                if let Some(ref sp) = spring_profile {
                    if !joined.contains("spring-boot.run.profiles") {
                        parts.push(format!("-Dspring-boot.run.profiles={}", sp));
                    }
                }
                if let Some(port) = effective_port {
                    if !joined.contains("spring-boot.run.arguments") && !joined.contains("server.port") {
                        parts.push(format!("\"-Dspring-boot.run.arguments=--server.port={}\"", port));
                    }
                }
                if let Some(ea) = extra_args {
                    parts.push(ea.to_string());
                }
            }
            "gradle" => {
                let joined = parts.join(" ");
                let explicit_java = service
                    .java_runtime_id
                    .as_deref()
                    .map(|id| !id.is_empty() && id != "auto" && id != "system")
                    .unwrap_or(false);
                if let Some(ref java_rt) = resolved_runtimes.java {
                    if !joined.contains("org.gradle.java.home") {
                        parts.push(format!("\"-Dorg.gradle.java.home={}\"", java_rt.home_dir));
                    }
                    if !joined.contains("org.gradle.java.installations.paths") {
                        parts.push(format!(
                            "\"-Porg.gradle.java.installations.paths={}\"",
                            java_rt.home_dir
                        ));
                    }
                    if explicit_java && !joined.contains("org.gradle.java.installations.auto-detect")
                    {
                        parts.push("-Porg.gradle.java.installations.auto-detect=false".into());
                    }
                }
                let mut boot_args = Vec::new();
                if let Some(ref sp) = spring_profile {
                    if !joined.contains("spring.profiles.active") {
                        boot_args.push(format!("--spring.profiles.active={}", sp));
                    }
                }
                if let Some(port) = effective_port {
                    if !joined.contains("server.port") {
                        boot_args.push(format!("--server.port={}", port));
                    }
                }
                if !boot_args.is_empty() && !joined.contains("--args=") {
                    parts.push(format!("--args=\"{}\"", boot_args.join(" ")));
                }
                if let Some(ea) = extra_args {
                    parts.push(ea.to_string());
                }
            }
            _ => {
                if let Some(ea) = extra_args {
                    parts.push(ea.to_string());
                }
            }
        }
    } else if let Some(ea) = extra_args {
        parts.push(ea.to_string());
    }

    let final_command = parts.join(" ").trim().to_string();

    let env_entries: Vec<ResolvedEnvEntry> = order
        .into_iter()
        .filter_map(|k| merged.remove(&k))
        .collect();

    fn set_env_ci(map: &mut HashMap<String, String>, key: &str, value: String) {
        let stale_keys: Vec<String> = map
            .keys()
            .filter(|k| k.eq_ignore_ascii_case(key))
            .cloned()
            .collect();
        for sk in stale_keys {
            map.remove(&sk);
        }
        map.insert(key.to_string(), value);
    }

    let mut spawn_env: HashMap<String, String> = std::env::vars().collect();
    for entry in &env_entries {
        set_env_ci(&mut spawn_env, &entry.key, entry.value.clone());
    }

    if !path_prefixes.is_empty() {
        let current_path = spawn_env
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("PATH"))
            .map(|(_, v)| v.clone())
            .unwrap_or_default();
        let mut combined = path_prefixes;
        if !current_path.is_empty() {
            combined.push(current_path);
        }
        let new_path = combined.join(";");
        set_env_ci(&mut spawn_env, "PATH", new_path);
    }

    ExecutionResolution {
        preview: ResolvedEnvPreview {
            command: final_command,
            cwd: service.cwd.clone(),
            port: effective_port,
            spring_profile,
            preset_name: preset.as_ref().map(|p| p.name.clone()),
            resolved_runtimes: Some(resolved_runtimes),
            env_entries,
            loaded_files,
        },
        spawn_env,
        preset,
    }
}
