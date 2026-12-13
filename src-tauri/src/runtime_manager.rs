use crate::models::{
    now_ms, AppConfig, RuntimeCatalogItem, RuntimeDownloadTask, RuntimeInstall, RuntimeKind,
    RuntimeRequirement, RuntimeSource, ServiceType,
};
use crate::port_manager::hide_window;
use crate::storage::default_runtime_storage_dir;
use futures_util::StreamExt;
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use tokio::process::Command;
use tokio::sync::{watch, Semaphore};

const RUNTIME_CACHE_TTL_MS: u64 = 15_000;
const MAX_RUNTIME_PROBE_CONCURRENCY: usize = 6;

struct RuntimeDiscoveryState {
    generation: u64,
    cache: HashMap<String, (u64, Vec<RuntimeInstall>)>,
    in_flight: HashMap<String, (u64, watch::Receiver<Option<Vec<RuntimeInstall>>>)>,
}

fn runtime_state() -> &'static StdMutex<RuntimeDiscoveryState> {
    static STATE: OnceLock<StdMutex<RuntimeDiscoveryState>> = OnceLock::new();
    STATE.get_or_init(|| {
        StdMutex::new(RuntimeDiscoveryState {
            generation: 0,
            cache: HashMap::new(),
            in_flight: HashMap::new(),
        })
    })
}

pub fn invalidate_runtime_cache() {
    if let Ok(mut g) = runtime_state().lock() {
        g.generation = g.generation.wrapping_add(1);
        g.cache.clear();
        g.in_flight.clear();
    }
}

async fn run_cmd_output_timeout(mut cmd: Command, timeout_ms: u64) -> Option<std::process::Output> {
    cmd.kill_on_drop(true);
    tokio::time::timeout(std::time::Duration::from_millis(timeout_ms), cmd.output())
        .await
        .ok()?
        .ok()
}

pub fn runtime_catalog() -> Vec<RuntimeCatalogItem> {
    vec![
        RuntimeCatalogItem {
            id: "jdk-8".into(),
            kind: RuntimeKind::Java,
            label: "Eclipse Temurin JDK 8 (LTS)".into(),
            version: "8".into(),
            major: 8,
            description: "经典 Java 8 LTS，兼容 Spring Boot 2.x 与传统企业项目".into(),
            urls: vec![
                "tuna-adoptium://8".into(),
                "https://api.adoptium.net/v3/binary/latest/8/ga/windows/x64/jdk/hotspot/normal/eclipse".into(),
            ],
        },
        RuntimeCatalogItem {
            id: "jdk-11".into(),
            kind: RuntimeKind::Java,
            label: "Eclipse Temurin JDK 11 (LTS)".into(),
            version: "11".into(),
            major: 11,
            description: "Java 11 LTS，适合 Spring Boot 2.x 过渡项目".into(),
            urls: vec![
                "tuna-adoptium://11".into(),
                "https://api.adoptium.net/v3/binary/latest/11/ga/windows/x64/jdk/hotspot/normal/eclipse".into(),
            ],
        },
        RuntimeCatalogItem {
            id: "jdk-17".into(),
            kind: RuntimeKind::Java,
            label: "Eclipse Temurin JDK 17 (LTS)".into(),
            version: "17".into(),
            major: 17,
            description: "Java 17 LTS，Spring Boot 3.x 官方最低要求版本".into(),
            urls: vec![
                "tuna-adoptium://17".into(),
                "https://api.adoptium.net/v3/binary/latest/17/ga/windows/x64/jdk/hotspot/normal/eclipse".into(),
            ],
        },
        RuntimeCatalogItem {
            id: "jdk-21".into(),
            kind: RuntimeKind::Java,
            label: "Eclipse Temurin JDK 21 (LTS)".into(),
            version: "21".into(),
            major: 21,
            description: "Java 21 最新长期支持版，支持虚拟线程与现代 Spring Boot 3.x / 4.x".into(),
            urls: vec![
                "tuna-adoptium://21".into(),
                "https://api.adoptium.net/v3/binary/latest/21/ga/windows/x64/jdk/hotspot/normal/eclipse".into(),
            ],
        },
        RuntimeCatalogItem {
            id: "node-18".into(),
            kind: RuntimeKind::Node,
            label: "Node.js v18.20.8 (LTS)".into(),
            version: "18.20.8".into(),
            major: 18,
            description: "Node 18 稳定版，适合旧版 Vue2 / Webpack / Nuxt 项目".into(),
            urls: vec![
                "https://npmmirror.com/mirrors/node/v18.20.8/node-v18.20.8-win-x64.zip".into(),
                "https://nodejs.org/dist/v18.20.8/node-v18.20.8-win-x64.zip".into(),
            ],
        },
        RuntimeCatalogItem {
            id: "node-20".into(),
            kind: RuntimeKind::Node,
            label: "Node.js v20.19.0 (LTS)".into(),
            version: "20.19.0".into(),
            major: 20,
            description: "Node 20 LTS，主流前端框架与后端服务通用推荐版".into(),
            urls: vec![
                "https://npmmirror.com/mirrors/node/v20.19.0/node-v20.19.0-win-x64.zip".into(),
                "https://nodejs.org/dist/v20.19.0/node-v20.19.0-win-x64.zip".into(),
            ],
        },
        RuntimeCatalogItem {
            id: "node-22".into(),
            kind: RuntimeKind::Node,
            label: "Node.js v22.14.0 (LTS)".into(),
            version: "22.14.0".into(),
            major: 22,
            description: "Node 22 LTS，支持 Vite 6 / React 19 / Next.js 15".into(),
            urls: vec![
                "https://npmmirror.com/mirrors/node/v22.14.0/node-v22.14.0-win-x64.zip".into(),
                "https://nodejs.org/dist/v22.14.0/node-v22.14.0-win-x64.zip".into(),
            ],
        },
        RuntimeCatalogItem {
            id: "maven-3.9".into(),
            kind: RuntimeKind::Maven,
            label: "Apache Maven 3.9.9".into(),
            version: "3.9.9".into(),
            major: 3,
            description: "最新稳定版 Maven 3.9.x，适合现代 Spring Boot 3.x / JDK 17–21 项目".into(),
            urls: vec![
                "https://mirrors.aliyun.com/apache/maven/maven-3/3.9.9/binaries/apache-maven-3.9.9-bin.zip".into(),
                "https://mirrors.tuna.tsinghua.edu.cn/apache/maven/maven-3/3.9.9/binaries/apache-maven-3.9.9-bin.zip".into(),
                "https://archive.apache.org/dist/maven/maven-3/3.9.9/binaries/apache-maven-3.9.9-bin.zip".into(),
            ],
        },
        RuntimeCatalogItem {
            id: "maven-3.8.8".into(),
            kind: RuntimeKind::Maven,
            label: "Apache Maven 3.8.8".into(),
            version: "3.8.8".into(),
            major: 3,
            description: "经典 Maven 3.8.x 稳定版，兼容 JDK 8 / 11 / 17 企业项目".into(),
            urls: vec![
                "https://mirrors.aliyun.com/apache/maven/maven-3/3.8.8/binaries/apache-maven-3.8.8-bin.zip".into(),
                "https://mirrors.tuna.tsinghua.edu.cn/apache/maven/maven-3/3.8.8/binaries/apache-maven-3.8.8-bin.zip".into(),
                "https://archive.apache.org/dist/maven/maven-3/3.8.8/binaries/apache-maven-3.8.8-bin.zip".into(),
            ],
        },
        RuntimeCatalogItem {
            id: "maven-3.6.3".into(),
            kind: RuntimeKind::Maven,
            label: "Apache Maven 3.6.3".into(),
            version: "3.6.3".into(),
            major: 3,
            description: "经典 Maven 3.6.3，适合维护传统 JDK 8 / Spring Boot 2.x 老项目".into(),
            urls: vec![
                "https://mirrors.aliyun.com/apache/maven/maven-3/3.6.3/binaries/apache-maven-3.6.3-bin.zip".into(),
                "https://mirrors.tuna.tsinghua.edu.cn/apache/maven/maven-3/3.6.3/binaries/apache-maven-3.6.3-bin.zip".into(),
                "https://archive.apache.org/dist/maven/maven-3/3.6.3/binaries/apache-maven-3.6.3-bin.zip".into(),
            ],
        },
        RuntimeCatalogItem {
            id: "gradle-9.9.3".into(),
            kind: RuntimeKind::Gradle,
            label: "Gradle 9.9.3".into(),
            version: "9.9.3".into(),
            major: 9,
            description: "最新 Gradle 9.x，支持 JDK 17–25 与最新 Spring Boot 项目".into(),
            urls: vec![
                "https://mirrors.cloud.tencent.com/gradle/gradle-9.9.3-bin.zip".into(),
                "https://services.gradle.org/distributions/gradle-9.9.3-bin.zip".into(),
            ],
        },
        RuntimeCatalogItem {
            id: "gradle-9.0.0".into(),
            kind: RuntimeKind::Gradle,
            label: "Gradle 9.0.0".into(),
            version: "9.0.0".into(),
            major: 9,
            description: "Gradle 9.0 正式版，需 JDK 17+，适合从 8.14 迁移的新项目".into(),
            urls: vec![
                "https://mirrors.cloud.tencent.com/gradle/gradle-9.0.0-bin.zip".into(),
                "https://services.gradle.org/distributions/gradle-9.0.0-bin.zip".into(),
            ],
        },
        RuntimeCatalogItem {
            id: "gradle-8.14.8".into(),
            kind: RuntimeKind::Gradle,
            label: "Gradle 8.14.8".into(),
            version: "8.14.8".into(),
            major: 8,
            description: "Gradle 8.x 最终稳定维护版，支持 JDK 8–24 与 Spring Boot 3.x / 4.x".into(),
            urls: vec![
                "https://mirrors.cloud.tencent.com/gradle/gradle-8.14.8-bin.zip".into(),
                "https://services.gradle.org/distributions/gradle-8.14.8-bin.zip".into(),
            ],
        },
        RuntimeCatalogItem {
            id: "gradle-8.13".into(),
            kind: RuntimeKind::Gradle,
            label: "Gradle 8.13".into(),
            version: "8.13".into(),
            major: 8,
            description: "Gradle 8.13，支持 JDK 23/24 工具链与现代 Spring Boot 3.x".into(),
            urls: vec![
                "https://mirrors.cloud.tencent.com/gradle/gradle-8.13-bin.zip".into(),
                "https://services.gradle.org/distributions/gradle-8.13-bin.zip".into(),
            ],
        },
        RuntimeCatalogItem {
            id: "gradle-8.12.1".into(),
            kind: RuntimeKind::Gradle,
            label: "Gradle 8.12.1".into(),
            version: "8.12.1".into(),
            major: 8,
            description: "Gradle 8.12.1，支持 JDK 17 / 21 / 23 与 Spring Boot 3.4+".into(),
            urls: vec![
                "https://mirrors.cloud.tencent.com/gradle/gradle-8.12.1-bin.zip".into(),
                "https://services.gradle.org/distributions/gradle-8.12.1-bin.zip".into(),
            ],
        },
        RuntimeCatalogItem {
            id: "gradle-8.11.1".into(),
            kind: RuntimeKind::Gradle,
            label: "Gradle 8.11.1".into(),
            version: "8.11.1".into(),
            major: 8,
            description: "Gradle 8.11.1，兼容 Spring Boot 3.3 / 3.4 与 Kotlin 2.0".into(),
            urls: vec![
                "https://mirrors.cloud.tencent.com/gradle/gradle-8.11.1-bin.zip".into(),
                "https://services.gradle.org/distributions/gradle-8.11.1-bin.zip".into(),
            ],
        },
        RuntimeCatalogItem {
            id: "gradle-8.10.2".into(),
            kind: RuntimeKind::Gradle,
            label: "Gradle 8.10.2".into(),
            version: "8.10.2".into(),
            major: 8,
            description: "Gradle 8.10.2，支持 JDK 23，Spring Boot 3.3 / Android 常用稳定版".into(),
            urls: vec![
                "https://mirrors.cloud.tencent.com/gradle/gradle-8.10.2-bin.zip".into(),
                "https://services.gradle.org/distributions/gradle-8.10.2-bin.zip".into(),
            ],
        },
        RuntimeCatalogItem {
            id: "gradle-8.8".into(),
            kind: RuntimeKind::Gradle,
            label: "Gradle 8.8".into(),
            version: "8.8".into(),
            major: 8,
            description: "Gradle 8.8，支持 JDK 22，兼容 Spring Boot 3.2 / 3.3 项目".into(),
            urls: vec![
                "https://mirrors.cloud.tencent.com/gradle/gradle-8.8-bin.zip".into(),
                "https://services.gradle.org/distributions/gradle-8.8-bin.zip".into(),
            ],
        },
        RuntimeCatalogItem {
            id: "gradle-8.5".into(),
            kind: RuntimeKind::Gradle,
            label: "Gradle 8.5".into(),
            version: "8.5".into(),
            major: 8,
            description: "Gradle 8.5，首个完整支持 JDK 21 的经典 8.x 版本".into(),
            urls: vec![
                "https://mirrors.cloud.tencent.com/gradle/gradle-8.5-bin.zip".into(),
                "https://services.gradle.org/distributions/gradle-8.5-bin.zip".into(),
            ],
        },
        RuntimeCatalogItem {
            id: "gradle-7.6.6".into(),
            kind: RuntimeKind::Gradle,
            label: "Gradle 7.6.6".into(),
            version: "7.6.6".into(),
            major: 7,
            description: "Gradle 7.x 最终稳定版，支持 JDK 8–19 与 Spring Boot 2.7 / 3.0".into(),
            urls: vec![
                "https://mirrors.cloud.tencent.com/gradle/gradle-7.6.6-bin.zip".into(),
                "https://services.gradle.org/distributions/gradle-7.6.6-bin.zip".into(),
            ],
        },
        RuntimeCatalogItem {
            id: "gradle-7.4.2".into(),
            kind: RuntimeKind::Gradle,
            label: "Gradle 7.4.2".into(),
            version: "7.4.2".into(),
            major: 7,
            description: "经典 Gradle 7.4，兼容 JDK 8 / 11 / 17 与传统 Spring Boot 2.x 项目".into(),
            urls: vec![
                "https://mirrors.cloud.tencent.com/gradle/gradle-7.4.2-bin.zip".into(),
                "https://services.gradle.org/distributions/gradle-7.4.2-bin.zip".into(),
            ],
        },
        RuntimeCatalogItem {
            id: "gradle-6.9.4".into(),
            kind: RuntimeKind::Gradle,
            label: "Gradle 6.9.4".into(),
            version: "6.9.4".into(),
            major: 6,
            description: "Gradle 6.x 最终版，适合 JDK 8 / 11 传统老项目维护".into(),
            urls: vec![
                "https://mirrors.cloud.tencent.com/gradle/gradle-6.9.4-bin.zip".into(),
                "https://services.gradle.org/distributions/gradle-6.9.4-bin.zip".into(),
            ],
        },
    ]
}

fn parse_major(raw: &str) -> Option<u32> {
    let cleaned = raw.trim().trim_start_matches(['v', 'V']);
    if cleaned.starts_with("1.8") {
        return Some(8);
    }
    if cleaned.starts_with("1.7") {
        return Some(7);
    }
    let re = Regex::new(r"(\d{1,2})").ok()?;
    re.captures(cleaned)?.get(1)?.as_str().parse::<u32>().ok()
}

pub fn detect_project_runtime_requirement(
    dir_str: &str,
    svc_type: Option<&ServiceType>,
) -> Option<RuntimeRequirement> {
    let dir = Path::new(dir_str);
    if dir_str.trim().is_empty() || !dir.exists() {
        return None;
    }

    let pom_path = dir.join("pom.xml");
    let gradle_kts = dir.join("build.gradle.kts");
    let gradle_groovy = dir.join("build.gradle");
    let java_ver_file = dir.join(".java-version");

    if matches!(svc_type, Some(ServiceType::Spring))
        || pom_path.exists()
        || gradle_kts.exists()
        || gradle_groovy.exists()
    {
        let has_mvnw = dir.join("mvnw.cmd").exists() || dir.join("mvnw").exists();
        let has_gradlew = dir.join("gradlew.bat").exists() || dir.join("gradlew").exists();
        let has_gradle_file = gradle_kts.exists() || gradle_groovy.exists();
        let needs_maven = Some(pom_path.exists() && !has_mvnw);
        let needs_gradle = Some(has_gradle_file && !has_gradlew);

        if java_ver_file.exists() {
            if let Ok(raw) = fs::read_to_string(&java_ver_file) {
                let t = raw.trim();
                if let Some(major) = parse_major(t) {
                    return Some(RuntimeRequirement {
                        kind: RuntimeKind::Java,
                        major: Some(major),
                        raw_version: t.to_string(),
                        source_file: ".java-version".into(),
                        needs_maven,
                        needs_gradle,
                    });
                }
            }
        }

        if pom_path.exists() {
            if let Ok(pom) = fs::read_to_string(&pom_path) {
                let patterns = [
                    r"<java\.version>\s*([^<\s]+)\s*</java\.version>",
                    r"<maven\.compiler\.release>\s*([^<\s]+)\s*</maven\.compiler\.release>",
                    r"<maven\.compiler\.source>\s*([^<\s]+)\s*</maven\.compiler\.source>",
                    r"<maven\.compiler\.target>\s*([^<\s]+)\s*</maven\.compiler\.target>",
                ];
                for pat in patterns {
                    if let Ok(re) = Regex::new(pat) {
                        if let Some(caps) = re.captures(&pom) {
                            let val = caps[1].trim();
                            if !val.starts_with('$') {
                                if let Some(major) = parse_major(val) {
                                    return Some(RuntimeRequirement {
                                        kind: RuntimeKind::Java,
                                        major: Some(major),
                                        raw_version: val.to_string(),
                                        source_file: "pom.xml".into(),
                                        needs_maven,
                                        needs_gradle: Some(false),
                                    });
                                }
                            }
                        }
                    }
                }
                if let Ok(re) = Regex::new(r"(?s)spring-boot-starter-parent.*?<version>\s*(\d+)\.\d+") {
                    if let Some(caps) = re.captures(&pom) {
                        if let Ok(sb_major) = caps[1].parse::<u32>() {
                            let inferred = if sb_major >= 3 { 17 } else { 8 };
                            return Some(RuntimeRequirement {
                                kind: RuntimeKind::Java,
                                major: Some(inferred),
                                raw_version: format!("{}+ (Spring Boot {}.x)", inferred, sb_major),
                                source_file: "pom.xml".into(),
                                needs_maven,
                                needs_gradle: Some(false),
                            });
                        }
                    }
                }
            }
        }

        let gradle_path = if gradle_kts.exists() {
            Some(gradle_kts)
        } else if gradle_groovy.exists() {
            Some(gradle_groovy)
        } else {
            None
        };
        if let Some(gp) = gradle_path {
            if let Ok(text) = fs::read_to_string(&gp) {
                let patterns = [
                    r"JavaLanguageVersion\.of\(\s*(\d+)\s*\)",
                    r"jvmToolchain\(\s*(\d+)\s*\)",
                    r#"sourceCompatibility\s*=\s*['"]?([0-9._]+)['"]?"#,
                ];
                for pat in patterns {
                    if let Ok(re) = Regex::new(pat) {
                        if let Some(caps) = re.captures(&text) {
                            let val = caps[1].trim();
                            if let Some(major) = parse_major(val) {
                                return Some(RuntimeRequirement {
                                    kind: RuntimeKind::Java,
                                    major: Some(major),
                                    raw_version: val.to_string(),
                                    source_file: gp.file_name().unwrap().to_string_lossy().to_string(),
                                    needs_maven: Some(false),
                                    needs_gradle,
                                });
                            }
                        }
                    }
                }
            }
        }

        if matches!(svc_type, Some(ServiceType::Spring)) {
            return Some(RuntimeRequirement {
                kind: RuntimeKind::Java,
                major: None,
                raw_version: "任意 JDK".into(),
                source_file: "项目类型".into(),
                needs_maven,
                needs_gradle,
            });
        }
    }

    let nvmrc = dir.join(".nvmrc");
    let node_ver_file = dir.join(".node-version");
    let pkg_path = dir.join("package.json");

    if matches!(svc_type, Some(ServiceType::Node)) || pkg_path.exists() || nvmrc.exists() {
        for vf in [&nvmrc, &node_ver_file] {
            if vf.exists() {
                if let Ok(raw) = fs::read_to_string(vf) {
                    let t = raw.trim();
                    if let Some(major) = parse_major(t) {
                        return Some(RuntimeRequirement {
                            kind: RuntimeKind::Node,
                            major: Some(major),
                            raw_version: t.to_string(),
                            source_file: vf.file_name().unwrap().to_string_lossy().to_string(),
                            needs_maven: None,
                            needs_gradle: None,
                        });
                    }
                }
            }
        }
        if pkg_path.exists() {
            if let Ok(raw) = fs::read_to_string(&pkg_path) {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
                    if let Some(eng) = v.pointer("/engines/node").and_then(|x| x.as_str()) {
                        let t = eng.trim();
                        if !t.is_empty() {
                            return Some(RuntimeRequirement {
                                kind: RuntimeKind::Node,
                                major: parse_major(t),
                                raw_version: t.to_string(),
                                source_file: "package.json (engines.node)".into(),
                                needs_maven: None,
                                needs_gradle: None,
                            });
                        }
                    }
                }
            }
        }
        if matches!(svc_type, Some(ServiceType::Node)) {
            return Some(RuntimeRequirement {
                kind: RuntimeKind::Node,
                major: None,
                raw_version: "任意 Node.js".into(),
                source_file: "package.json".into(),
                needs_maven: None,
                needs_gradle: None,
            });
        }
    }

    None
}

async fn probe_java(exe: &Path) -> Option<(String, u32)> {
    let mut cmd = Command::new(exe);
    cmd.arg("-version");
    hide_window(&mut cmd);
    let out = run_cmd_output_timeout(cmd, 5000).await?;
    let combined = format!(
        "{}\n{}",
        String::from_utf8_lossy(&out.stderr),
        String::from_utf8_lossy(&out.stdout)
    );
    let re = Regex::new(r#"(?i)version\s+"([^"]+)""#).ok()?;
    let ver = re.captures(&combined)?.get(1)?.as_str().to_string();
    let major = parse_major(&ver).unwrap_or(0);
    Some((ver, major))
}

async fn probe_node(exe: &Path) -> Option<(String, u32)> {
    let mut cmd = Command::new(exe);
    cmd.arg("-v");
    hide_window(&mut cmd);
    let out = run_cmd_output_timeout(cmd, 5000).await?;
    let ver = String::from_utf8_lossy(&out.stdout)
        .trim()
        .trim_start_matches(['v', 'V'])
        .to_string();
    if ver.is_empty() {
        return None;
    }
    let major = parse_major(&ver).unwrap_or(0);
    Some((ver, major))
}

async fn probe_maven(exe: &Path) -> Option<(String, u32)> {
    let mut cmd = Command::new("cmd.exe");
    #[cfg(windows)]
    {
        cmd.raw_arg("/C")
            .raw_arg(format!("\"{}\" -v", exe.to_string_lossy()));
    }
    #[cfg(not(windows))]
    {
        cmd.args(["/C", &format!("\"{}\" -v", exe.to_string_lossy())]);
    }
    hide_window(&mut cmd);
    let out = run_cmd_output_timeout(cmd, 6000).await?;
    let combined = format!(
        "{}\n{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    let re = Regex::new(r"(?i)Apache Maven\s+([0-9.]+)").ok()?;
    let ver = re.captures(&combined)?.get(1)?.as_str().to_string();
    let major = parse_major(&ver).unwrap_or(3);
    Some((ver, major))
}

async fn probe_gradle(exe: &Path) -> Option<(String, u32)> {
    let mut cmd = Command::new("cmd.exe");
    #[cfg(windows)]
    {
        cmd.raw_arg("/C")
            .raw_arg(format!("\"{}\" -v", exe.to_string_lossy()));
    }
    #[cfg(not(windows))]
    {
        cmd.args(["/C", &format!("\"{}\" -v", exe.to_string_lossy())]);
    }
    hide_window(&mut cmd);
    let out = run_cmd_output_timeout(cmd, 8000).await?;
    let combined = format!(
        "{}\n{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    let re = Regex::new(r"(?i)Gradle\s+([0-9.]+)").ok()?;
    let ver = re.captures(&combined)?.get(1)?.as_str().to_string();
    let major = parse_major(&ver).unwrap_or(8);
    Some((ver, major))
}

fn normalize_dir_for_id(dir: &Path) -> String {
    let raw = dir.to_string_lossy().replace('/', "\\").to_lowercase();
    let trimmed = raw.trim_end_matches('\\');
    if trimmed.ends_with(':') {
        format!("{}\\", trimmed)
    } else {
        trimmed.to_string()
    }
}

fn fnv1a64(bytes: &[u8], offset: u64) -> u64 {
    let mut h = offset;
    for &b in bytes {
        h ^= b as u64;
        h = h.wrapping_mul(0x00000100000001b3);
    }
    h
}

fn make_runtime_id(kind: RuntimeKind, dir: &Path) -> String {
    let norm = normalize_dir_for_id(dir);
    let bytes = norm.as_bytes();
    let h1 = fnv1a64(bytes, 0xcbf29ce484222325);
    let rev: Vec<u8> = bytes.iter().rev().copied().collect();
    let h2 = fnv1a64(&rev, 0x84222325cbf29ce4);
    format!("rt-{}-{:016x}{:08x}", kind.as_str(), h1, (h2 >> 32) as u32)
}

pub async fn inspect_runtime_directory(
    input_dir: &str,
    preferred_kind: Option<RuntimeKind>,
    source: RuntimeSource,
) -> Option<RuntimeInstall> {
    if input_dir.trim().is_empty() {
        return None;
    }
    let mut dir = PathBuf::from(input_dir);
    if !dir.exists() || !dir.is_dir() {
        return None;
    }
    if dir
        .file_name()
        .map(|n| n.to_string_lossy().eq_ignore_ascii_case("bin"))
        .unwrap_or(false)
    {
        if let Some(parent) = dir.parent() {
            dir = parent.to_path_buf();
        }
    }

    let mut kinds = Vec::new();
    if let Some(pk) = preferred_kind {
        kinds.push(pk);
    }
    for k in [
        RuntimeKind::Java,
        RuntimeKind::Node,
        RuntimeKind::Maven,
        RuntimeKind::Gradle,
    ] {
        if !kinds.contains(&k) {
            kinds.push(k);
        }
    }

    for kind in kinds {
        match kind {
            RuntimeKind::Java => {
                let exe = dir.join("bin").join("java.exe");
                if exe.exists() {
                    if let Some((version, major)) = probe_java(&exe).await {
                        return Some(RuntimeInstall {
                            id: make_runtime_id(RuntimeKind::Java, &dir),
                            kind: RuntimeKind::Java,
                            name: format!("JDK {} ({})", major, version),
                            version,
                            major,
                            home_dir: dir.to_string_lossy().to_string(),
                            executable_path: exe.to_string_lossy().to_string(),
                            source,
                        });
                    }
                }
            }
            RuntimeKind::Node => {
                let exe = if dir.join("node.exe").exists() {
                    Some(dir.join("node.exe"))
                } else if dir.join("bin").join("node.exe").exists() {
                    Some(dir.join("bin").join("node.exe"))
                } else {
                    None
                };
                if let Some(exe) = exe {
                    if let Some((version, major)) = probe_node(&exe).await {
                        let home = exe.parent().unwrap_or(&dir);
                        return Some(RuntimeInstall {
                            id: make_runtime_id(RuntimeKind::Node, home),
                            kind: RuntimeKind::Node,
                            name: format!("Node.js v{}", version),
                            version,
                            major,
                            home_dir: home.to_string_lossy().to_string(),
                            executable_path: exe.to_string_lossy().to_string(),
                            source,
                        });
                    }
                }
            }
            RuntimeKind::Maven => {
                let exe = dir.join("bin").join("mvn.cmd");
                if exe.exists() {
                    let (version, major) = probe_maven(&exe)
                        .await
                        .unwrap_or_else(|| ("3.x".into(), 3));
                    return Some(RuntimeInstall {
                        id: make_runtime_id(RuntimeKind::Maven, &dir),
                        kind: RuntimeKind::Maven,
                        name: format!("Maven {}", version),
                        version,
                        major,
                        home_dir: dir.to_string_lossy().to_string(),
                        executable_path: exe.to_string_lossy().to_string(),
                        source,
                    });
                }
            }
            RuntimeKind::Gradle => {
                let exe = dir.join("bin").join("gradle.bat");
                if exe.exists() {
                    let (version, major) = probe_gradle(&exe)
                        .await
                        .unwrap_or_else(|| ("8.x".into(), 8));
                    return Some(RuntimeInstall {
                        id: make_runtime_id(RuntimeKind::Gradle, &dir),
                        kind: RuntimeKind::Gradle,
                        name: format!("Gradle {}", version),
                        version,
                        major,
                        home_dir: dir.to_string_lossy().to_string(),
                        executable_path: exe.to_string_lossy().to_string(),
                        source,
                    });
                }
            }
        }
    }
    None
}

fn list_subdirs(parent: &Path) -> Vec<PathBuf> {
    let Ok(rd) = fs::read_dir(parent) else {
        return Vec::new();
    };
    rd.filter_map(|e| e.ok())
        .map(|e| e.path())
        .filter(|p| p.is_dir())
        .collect()
}

async fn where_exec(bin: &str) -> Vec<PathBuf> {
    let mut cmd = Command::new("where");
    cmd.arg(bin);
    hide_window(&mut cmd);
    let Some(out) = run_cmd_output_timeout(cmd, 4000).await else {
        return Vec::new();
    };
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(|l| PathBuf::from(l.trim()))
        .filter(|p| !p.as_os_str().is_empty() && p.exists())
        .collect()
}

fn merge_custom_and_detected(
    custom: &[RuntimeInstall],
    detected: &[RuntimeInstall],
) -> Vec<RuntimeInstall> {
    let mut by_key: HashMap<(RuntimeKind, String), RuntimeInstall> = HashMap::new();
    for rt in detected {
        by_key.insert((rt.kind, normalize_dir_for_id(Path::new(&rt.home_dir))), rt.clone());
    }
    for c in custom {
        let p = Path::new(&c.home_dir);
        if p.exists() {
            let mut normalized = c.clone();
            normalized.id = make_runtime_id(c.kind, p);
            by_key.insert((c.kind, normalize_dir_for_id(p)), normalized);
        }
    }
    let mut list: Vec<RuntimeInstall> = by_key.into_values().collect();
    list.sort_by(|a, b| {
        a.kind
            .as_str()
            .cmp(b.kind.as_str())
            .then(b.major.cmp(&a.major))
            .then(b.version.cmp(&a.version))
    });
    list
}

pub async fn discover_all_runtimes(config: &AppConfig) -> Vec<RuntimeInstall> {
    let storage_dir = config
        .runtime_storage_dir
        .as_deref()
        .map(PathBuf::from)
        .unwrap_or_else(default_runtime_storage_dir);
    let storage_key = normalize_dir_for_id(&storage_dir);

    enum ScanRole {
        Cached(Vec<RuntimeInstall>),
        Follower(watch::Receiver<Option<Vec<RuntimeInstall>>>),
        Leader(u64, watch::Sender<Option<Vec<RuntimeInstall>>>),
    }

    let role = {
        let mut guard = runtime_state().lock().unwrap_or_else(|e| e.into_inner());
        let cached_hit = guard
            .cache
            .get(&storage_key)
            .filter(|(scanned_at_ms, _)| now_ms().saturating_sub(*scanned_at_ms) < RUNTIME_CACHE_TTL_MS)
            .map(|(_, entries)| entries.clone());
        if let Some(entries) = cached_hit {
            ScanRole::Cached(entries)
        } else if let Some((_, rx)) = guard
            .in_flight
            .get(&storage_key)
            .filter(|(in_flight_gen, _)| *in_flight_gen == guard.generation)
        {
            ScanRole::Follower(rx.clone())
        } else {
            let my_gen = guard.generation;
            let (tx, rx) = watch::channel(None);
            guard.in_flight.insert(storage_key.clone(), (my_gen, rx));
            ScanRole::Leader(my_gen, tx)
        }
    };

    let (my_gen, leader_tx) = match role {
        ScanRole::Cached(entries) => {
            return merge_custom_and_detected(&config.custom_runtimes, &entries);
        }
        ScanRole::Follower(mut rx) => {
            loop {
                if let Some(entries) = rx.borrow_and_update().clone() {
                    return merge_custom_and_detected(&config.custom_runtimes, &entries);
                }
                if rx.changed().await.is_err() {
                    break;
                }
            }
            // Leader exited without publishing; fall through to perform a direct scan
            let guard = runtime_state().lock().unwrap_or_else(|e| e.into_inner());
            (guard.generation, None)
        }
        ScanRole::Leader(leader_gen, tx) => (leader_gen, Some(tx)),
    };

    let mut jobs: Vec<(PathBuf, RuntimeKind, RuntimeSource)> = Vec::new();
    let mut seen: HashSet<(RuntimeKind, String)> = HashSet::new();

    let mut push_job = |dir: PathBuf, kind: RuntimeKind, source: RuntimeSource| {
        if !dir.exists() {
            return;
        }
        let key = (kind, dir.to_string_lossy().to_lowercase());
        if seen.insert(key) {
            jobs.push((dir, kind, source));
        }
    };

    let (java_bins, node_bins, mvn_bins, gradle_bins) = tokio::join!(
        where_exec("java.exe"),
        where_exec("node.exe"),
        where_exec("mvn.cmd"),
        where_exec("gradle.bat")
    );

    for jb in java_bins {
        if let Some(home) = jb.parent().and_then(|p| p.parent()) {
            push_job(home.to_path_buf(), RuntimeKind::Java, RuntimeSource::System);
        }
    }
    for nb in node_bins {
        if let Some(home) = nb.parent() {
            push_job(home.to_path_buf(), RuntimeKind::Node, RuntimeSource::System);
        }
    }
    for mb in mvn_bins {
        if let Some(home) = mb.parent().and_then(|p| p.parent()) {
            push_job(home.to_path_buf(), RuntimeKind::Maven, RuntimeSource::System);
        }
    }
    for gb in gradle_bins {
        if let Some(home) = gb.parent().and_then(|p| p.parent()) {
            push_job(home.to_path_buf(), RuntimeKind::Gradle, RuntimeSource::System);
        }
    }

    if let Ok(jh) = std::env::var("JAVA_HOME") {
        push_job(PathBuf::from(jh), RuntimeKind::Java, RuntimeSource::System);
    }
    if let Ok(mh) = std::env::var("MAVEN_HOME") {
        push_job(PathBuf::from(mh), RuntimeKind::Maven, RuntimeSource::System);
    }
    if let Ok(gh) = std::env::var("GRADLE_HOME") {
        push_job(PathBuf::from(gh), RuntimeKind::Gradle, RuntimeSource::System);
    }

    let user_home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
    let program_files =
        PathBuf::from(std::env::var("ProgramFiles").unwrap_or_else(|_| "C:\\Program Files".into()));

    let jdk_parents = [
        user_home.join(".jdks"),
        program_files.join("Java"),
        program_files.join("Eclipse Adoptium"),
        program_files.join("Zulu"),
        program_files.join("BellSoft"),
        program_files.join("Amazon Corretto"),
        program_files.join("Microsoft"),
    ];
    for p in jdk_parents {
        for sub in list_subdirs(&p) {
            push_job(sub, RuntimeKind::Java, RuntimeSource::Detected);
        }
    }

    push_job(program_files.join("nodejs"), RuntimeKind::Node, RuntimeSource::Detected);
    for env_key in ["NVM_HOME", "APPDATA", "LOCALAPPDATA"] {
        if let Ok(val) = std::env::var(env_key) {
            let base = if env_key == "NVM_HOME" {
                PathBuf::from(val)
            } else {
                PathBuf::from(val).join("nvm")
            };
            for sub in list_subdirs(&base) {
                push_job(sub, RuntimeKind::Node, RuntimeSource::Detected);
            }
        }
    }

    // Common local Gradle install paths
    for gp in [
        PathBuf::from("C:\\Gradle"),
        program_files.join("Gradle"),
        user_home.join("scoop").join("apps").join("gradle"),
    ] {
        for sub in list_subdirs(&gp) {
            push_job(sub, RuntimeKind::Gradle, RuntimeSource::Detected);
        }
    }

    if storage_dir.exists() {
        for sub in list_subdirs(&storage_dir) {
            let lname = sub
                .file_name()
                .map(|n| n.to_string_lossy().to_lowercase())
                .unwrap_or_default();
            let guessed = if lname.contains("node") {
                RuntimeKind::Node
            } else if lname.contains("maven") || lname.contains("mvn") {
                RuntimeKind::Maven
            } else if lname.contains("gradle") {
                RuntimeKind::Gradle
            } else {
                RuntimeKind::Java
            };
            push_job(sub.clone(), guessed, RuntimeSource::Managed);
            for nested in list_subdirs(&sub) {
                push_job(nested, guessed, RuntimeSource::Managed);
            }
        }
    }

    let sem = Arc::new(Semaphore::new(MAX_RUNTIME_PROBE_CONCURRENCY));
    let mut handles = Vec::with_capacity(jobs.len());
    for (dir, kind, source) in jobs {
        let sem_clone = Arc::clone(&sem);
        handles.push(tokio::spawn(async move {
            let _permit = sem_clone.acquire_owned().await.ok()?;
            inspect_runtime_directory(&dir.to_string_lossy(), Some(kind), source).await
        }));
    }

    let mut detected: Vec<RuntimeInstall> = Vec::new();
    for h in handles {
        if let Ok(Some(rt)) = h.await {
            detected.push(rt);
        }
    }

    if let Ok(mut guard) = runtime_state().lock() {
        if guard.generation == my_gen {
            guard
                .cache
                .insert(storage_key.clone(), (now_ms(), detected.clone()));
        }
        if guard
            .in_flight
            .get(&storage_key)
            .map(|(g, _)| *g == my_gen)
            .unwrap_or(false)
        {
            guard.in_flight.remove(&storage_key);
        }
    }
    if let Some(tx) = leader_tx {
        let _ = tx.send(Some(detected.clone()));
    }

    merge_custom_and_detected(&config.custom_runtimes, &detected)
}

pub fn match_best_runtime(
    all: &[RuntimeInstall],
    kind: RuntimeKind,
    preferred_id: Option<&str>,
    required_major: Option<u32>,
) -> Option<RuntimeInstall> {
    let candidates: Vec<&RuntimeInstall> = all.iter().filter(|r| r.kind == kind).collect();
    if candidates.is_empty() {
        return None;
    }
    if let Some(pid) = preferred_id {
        if pid != "auto" && pid != "system" {
            if let Some(exact) = candidates.iter().find(|r| r.id == pid) {
                return Some((*exact).clone());
            }
        }
        if pid == "system" {
            return candidates
                .iter()
                .find(|r| r.source == RuntimeSource::System)
                .map(|r| (*r).clone());
        }
    }
    if let Some(req) = required_major {
        if let Some(same) = candidates.iter().find(|r| r.major == req) {
            return Some((*same).clone());
        }
        if kind == RuntimeKind::Java && req >= 17 {
            if let Some(newer) = candidates.iter().find(|r| r.major >= req) {
                return Some((*newer).clone());
            }
        }
        return None;
    }
    candidates
        .iter()
        .find(|r| r.source == RuntimeSource::System)
        .or_else(|| candidates.first())
        .map(|r| (*r).clone())
}

async fn resolve_tuna_adoptium_url(client: &reqwest::Client, major: &str) -> Option<String> {
    let index_url = format!(
        "https://mirrors.tuna.tsinghua.edu.cn/Adoptium/{}/jdk/x64/windows/",
        major
    );
    let res = client
        .get(&index_url)
        .timeout(std::time::Duration::from_secs(8))
        .send()
        .await
        .ok()?;
    if !res.status().is_success() {
        return None;
    }
    let html = res.text().await.ok()?;
    let re = Regex::new(r#"(?i)href="(OpenJDK[^"]*_jdk_x64_windows_hotspot_[^"]+\.zip)""#).ok()?;
    let latest = re.captures_iter(&html).last()?.get(1)?.as_str();
    Some(format!("{}{}", index_url, latest))
}

fn extract_zip_sync(zip_path: &Path, dest_dir: &Path) -> Result<(), String> {
    let file = fs::File::open(zip_path).map_err(|e| e.to_string())?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| e.to_string())?;
    fs::create_dir_all(dest_dir).map_err(|e| e.to_string())?;

    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(|e| e.to_string())?;
        let Some(rel) = entry.enclosed_name().map(|p| p.to_path_buf()) else {
            continue;
        };
        let out_path = dest_dir.join(rel);
        if entry.is_dir() {
            fs::create_dir_all(&out_path).map_err(|e| e.to_string())?;
        } else {
            if let Some(parent) = out_path.parent() {
                fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            let mut outfile = fs::File::create(&out_path).map_err(|e| e.to_string())?;
            std::io::copy(&mut entry, &mut outfile).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

pub fn resolve_catalog_item(catalog_id: &str) -> Option<RuntimeCatalogItem> {
    if let Some(found) = runtime_catalog().into_iter().find(|c| c.id == catalog_id) {
        return Some(found);
    }

    // Dynamic JDK (e.g. jdk-25, jdk-24, jdk-23, java-19)
    if let Some(raw_ver) = catalog_id
        .strip_prefix("jdk-")
        .or_else(|| catalog_id.strip_prefix("java-"))
    {
        let cleaned = raw_ver.trim().trim_start_matches(['v', 'V']);
        let major_str = if cleaned.starts_with("1.8") {
            "8"
        } else {
            cleaned.split('.').next().unwrap_or("")
        };
        if let Ok(major) = major_str.parse::<u32>() {
            if (8..=35).contains(&major) {
                return Some(RuntimeCatalogItem {
                    id: format!("jdk-{}", major),
                    kind: RuntimeKind::Java,
                    label: format!("Eclipse Temurin JDK {}", major),
                    version: major.to_string(),
                    major,
                    description: format!("自定义指定 Eclipse Temurin JDK {} 绿色发行版", major),
                    urls: vec![
                        format!("tuna-adoptium://{}", major),
                        format!(
                            "https://api.adoptium.net/v3/binary/latest/{}/ga/windows/x64/jdk/hotspot/normal/eclipse",
                            major
                        ),
                    ],
                });
            }
        }
    }

    // Dynamic Node.js (e.g. node-22.14.0, node-16.20.2, node-23.11.0)
    if let Some(raw_ver) = catalog_id.strip_prefix("node-") {
        let ver = raw_ver.trim().trim_start_matches(['v', 'V']);
        let re = Regex::new(r"^\d+\.\d+\.\d+$").ok()?;
        if re.is_match(ver) {
            let major = ver.split('.').next()?.parse::<u32>().ok()?;
            return Some(RuntimeCatalogItem {
                id: format!("node-{}", ver),
                kind: RuntimeKind::Node,
                label: format!("Node.js v{}", ver),
                version: ver.to_string(),
                major,
                description: format!("自定义指定 Node.js v{} Windows x64 绿色发行版", ver),
                urls: vec![
                    format!("https://npmmirror.com/mirrors/node/v{}/node-v{}-win-x64.zip", ver, ver),
                    format!("https://nodejs.org/dist/v{}/node-v{}-win-x64.zip", ver, ver),
                ],
            });
        }
    }

    // Dynamic Apache Maven (e.g. maven-3.8.8, maven-3.6.3, maven-3.9.9)
    if let Some(raw_ver) = catalog_id.strip_prefix("maven-") {
        let ver = raw_ver.trim().trim_start_matches(['v', 'V']);
        let re = Regex::new(r"^\d+\.\d+\.\d+$").ok()?;
        if re.is_match(ver) {
            let major = ver.split('.').next()?.parse::<u32>().ok()?;
            return Some(RuntimeCatalogItem {
                id: format!("maven-{}", ver),
                kind: RuntimeKind::Maven,
                label: format!("Apache Maven {}", ver),
                version: ver.to_string(),
                major,
                description: format!("自定义指定 Apache Maven {} 绿色发行版", ver),
                urls: vec![
                    format!(
                        "https://mirrors.aliyun.com/apache/maven/maven-{}/{}/binaries/apache-maven-{}-bin.zip",
                        major, ver, ver
                    ),
                    format!(
                        "https://mirrors.tuna.tsinghua.edu.cn/apache/maven/maven-{}/{}/binaries/apache-maven-{}-bin.zip",
                        major, ver, ver
                    ),
                    format!(
                        "https://archive.apache.org/dist/maven/maven-{}/{}/binaries/apache-maven-{}-bin.zip",
                        major, ver, ver
                    ),
                ],
            });
        }
    }

    // Dynamic Gradle (e.g. gradle-8.7, gradle-7.5.1, gradle-9.4.1)
    if let Some(raw_ver) = catalog_id.strip_prefix("gradle-") {
        let ver = raw_ver.trim().trim_start_matches(['v', 'V']);
        let re = Regex::new(r"^\d+\.\d+(?:\.\d+)?$").ok()?;
        if re.is_match(ver) {
            let major = ver.split('.').next()?.parse::<u32>().ok()?;
            return Some(RuntimeCatalogItem {
                id: format!("gradle-{}", ver),
                kind: RuntimeKind::Gradle,
                label: format!("Gradle {}", ver),
                version: ver.to_string(),
                major,
                description: format!("自定义指定 Gradle {} 绿色发行版", ver),
                urls: vec![
                    format!("https://mirrors.cloud.tencent.com/gradle/gradle-{}-bin.zip", ver),
                    format!("https://services.gradle.org/distributions/gradle-{}-bin.zip", ver),
                ],
            });
        }
    }
    None
}

pub async fn download_and_install_runtime<F>(
    catalog_id: String,
    target_dir_str: String,
    bind_service_id: Option<String>,
    on_progress: F,
) -> Result<RuntimeInstall, String>
where
    F: Fn(RuntimeDownloadTask) + Send + Sync + 'static,
{
    let item = resolve_catalog_item(&catalog_id)
        .ok_or_else(|| format!("未找到下载项: {}", catalog_id))?;

    let target_dir = PathBuf::from(&target_dir_str);
    fs::create_dir_all(&target_dir).map_err(|e| e.to_string())?;

    let task_id = format!("dl-{}", now_ms());
    let mut task = RuntimeDownloadTask {
        task_id,
        catalog_id: item.id.clone(),
        kind: item.kind,
        label: item.label.clone(),
        target_dir: target_dir.to_string_lossy().to_string(),
        status: "downloading".into(),
        percent: 0,
        downloaded_bytes: 0,
        total_bytes: 0,
        message: format!("正在连接镜像源下载 {}...", item.label),
        result: None,
        bind_service_id: bind_service_id.clone(),
    };
    on_progress(task.clone());

    let client = reqwest::Client::builder()
        .user_agent("ServiceDeck/2.0")
        .build()
        .map_err(|e| e.to_string())?;

    let mut urls = Vec::new();
    for u in &item.urls {
        if let Some(major) = u.strip_prefix("tuna-adoptium://") {
            if let Some(resolved) = resolve_tuna_adoptium_url(&client, major).await {
                urls.push(resolved);
            }
        } else {
            urls.push(u.clone());
        }
    }

    let tmp_zip = target_dir.join(format!(".{}-{}.zip", item.id, now_ms()));
    let mut downloaded = false;
    let mut last_err = "无法连接任何下载源".to_string();

    for url in urls {
        task.message = format!("正在下载 {}...", item.label);
        task.percent = 0;
        task.downloaded_bytes = 0;
        on_progress(task.clone());

        match client.get(&url).send().await {
            Ok(res) if res.status().is_success() => {
                let total = res.content_length().unwrap_or(0);
                task.total_bytes = total;
                let mut file = match fs::File::create(&tmp_zip) {
                    Ok(f) => f,
                    Err(e) => {
                        last_err = e.to_string();
                        continue;
                    }
                };
                let mut stream = res.bytes_stream();
                let mut received: u64 = 0;
                let mut last_emit = now_ms();
                let mut stream_ok = true;

                while let Some(chunk_res) = stream.next().await {
                    match chunk_res {
                        Ok(bytes) => {
                            if let Err(e) = file.write_all(&bytes) {
                                last_err = e.to_string();
                                stream_ok = false;
                                break;
                            }
                            received += bytes.len() as u64;
                            task.downloaded_bytes = received;
                            if total > 0 {
                                task.percent = ((received * 100) / total).min(99) as u32;
                            }
                            let now = now_ms();
                            if now.saturating_sub(last_emit) > 250 {
                                last_emit = now;
                                let mb = received as f64 / 1024.0 / 1024.0;
                                if total > 0 {
                                    let tmb = total as f64 / 1024.0 / 1024.0;
                                    task.message = format!(
                                        "正在下载 {} ({:.1} / {:.1} MB)",
                                        item.label, mb, tmb
                                    );
                                } else {
                                    task.message = format!("正在下载 {} ({:.1} MB)", item.label, mb);
                                }
                                on_progress(task.clone());
                            }
                        }
                        Err(e) => {
                            last_err = e.to_string();
                            stream_ok = false;
                            break;
                        }
                    }
                }
                if stream_ok {
                    downloaded = true;
                    break;
                } else {
                    let _ = fs::remove_file(&tmp_zip);
                }
            }
            Ok(res) => {
                last_err = format!("HTTP {}", res.status());
            }
            Err(e) => {
                last_err = e.to_string();
            }
        }
    }

    if !downloaded {
        let _ = fs::remove_file(&tmp_zip);
        task.status = "error".into();
        task.message = format!("下载失败: {}", last_err);
        on_progress(task);
        return Err(last_err);
    }

    task.status = "extracting".into();
    task.percent = 99;
    task.message = format!("下载完成，正在解压到 {}...", target_dir.to_string_lossy());
    on_progress(task.clone());

    let extract_slot = target_dir.join(&item.id);
    if extract_slot.exists() {
        let _ = fs::remove_dir_all(&extract_slot);
    }

    let zip_clone = tmp_zip.clone();
    let slot_clone = extract_slot.clone();
    let extract_res = tokio::task::spawn_blocking(move || extract_zip_sync(&zip_clone, &slot_clone))
        .await
        .map_err(|e| e.to_string())?;
    let _ = fs::remove_file(&tmp_zip);

    if let Err(e) = extract_res {
        task.status = "error".into();
        task.message = format!("解压失败: {}", e);
        on_progress(task);
        return Err(e);
    }

    let mut installed = inspect_runtime_directory(
        &extract_slot.to_string_lossy(),
        Some(item.kind),
        RuntimeSource::Managed,
    )
    .await;
    if installed.is_none() {
        for sub in list_subdirs(&extract_slot) {
            installed = inspect_runtime_directory(
                &sub.to_string_lossy(),
                Some(item.kind),
                RuntimeSource::Managed,
            )
            .await;
            if installed.is_some() {
                break;
            }
        }
    }

    match installed {
        Some(rt) => {
            task.status = "completed".into();
            task.percent = 100;
            task.message = format!("已安装 {}，可直接使用！", rt.name);
            task.result = Some(rt.clone());
            on_progress(task);
            Ok(rt)
        }
        None => {
            let msg = format!(
                "解压完成但未在 {} 中检测到有效的 {} 可执行文件",
                extract_slot.to_string_lossy(),
                item.kind.as_str()
            );
            task.status = "error".into();
            task.message = msg.clone();
            on_progress(task);
            Err(msg)
        }
    }
}
