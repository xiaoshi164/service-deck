use crate::models::{
    now_ms, AppConfig, ConfigLoadWarning, EnvGroup, EnvPreset, EnvVarItem, McpConfig,
    ServiceConfig, ServiceGroup, ServiceGroupItem, ServiceType,
};
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstanceInfo {
    pub pid: u32,
    pub port: u16,
    pub endpoint: String,
    pub started_at: u64,
    pub engine: String,
    pub version: String,
}

pub struct ConfigLoadResult {
    pub config: AppConfig,
    pub warning: Option<ConfigLoadWarning>,
}

pub fn data_dir() -> PathBuf {
    if let Ok(custom) = std::env::var("SERVICEDECK_DATA_DIR") {
        if !custom.trim().is_empty() {
            return PathBuf::from(custom);
        }
    }
    let base = dirs::config_dir().unwrap_or_else(|| PathBuf::from("."));
    base.join("ServiceDeck")
}

pub fn config_file() -> PathBuf {
    data_dir().join("config.json")
}

pub fn auth_token_file() -> PathBuf {
    data_dir().join("auth.token")
}

pub fn instance_file() -> PathBuf {
    data_dir().join("instance.json")
}

pub fn demo_dir() -> PathBuf {
    data_dir().join("demo-services")
}

pub fn default_runtime_storage_dir() -> PathBuf {
    data_dir().join("runtimes")
}

pub fn normalize_mcp_config(raw: Option<McpConfig>) -> McpConfig {
    let Some(cfg) = raw else {
        return McpConfig::default();
    };
    let mode = if cfg.mode == "full" && cfg.mode_confirmed_by_user {
        "full".to_string()
    } else {
        "readonly".to_string()
    };
    McpConfig {
        enabled: cfg.enabled,
        mode,
        mode_confirmed_by_user: cfg.mode_confirmed_by_user,
    }
}

pub fn create_empty_config() -> AppConfig {
    AppConfig {
        version: 1,
        services: Vec::new(),
        env_groups: vec![
            EnvGroup {
                id: "env-grp-local-db".into(),
                name: "本地中间件 (MySQL / Redis)".into(),
                description: Some("本地开发常用的数据库与缓存连接配置".into()),
                color: Some("#3574F0".into()),
                vars: vec![
                    EnvVarItem::plain("MYSQL_HOST", "127.0.0.1"),
                    EnvVarItem::plain("MYSQL_PORT", "3306"),
                    EnvVarItem::plain("REDIS_HOST", "127.0.0.1"),
                    EnvVarItem::plain("REDIS_PORT", "6379"),
                ],
            },
            EnvGroup {
                id: "env-grp-test-gw".into(),
                name: "测试环境网关与密钥".into(),
                description: Some("联调测试环境公共地址配置".into()),
                color: Some("#E5C07B".into()),
                vars: vec![
                    EnvVarItem::plain("GATEWAY_URL", "https://test-api.internal.local"),
                    EnvVarItem::plain("LOG_LEVEL", "DEBUG"),
                ],
            },
        ],
        groups: Vec::new(),
        global_preset_names: vec!["dev".into(), "test".into(), "prod".into()],
        recent_scan_paths: Vec::new(),
        runtime_storage_dir: Some(default_runtime_storage_dir().to_string_lossy().to_string()),
        custom_runtimes: Vec::new(),
        mcp: Some(McpConfig::default()),
        mcp_hub: None,
        ai_cli: None,
        npm_registry: None,
        uniapp: None,
    }
}

fn random_hex(byte_len: usize) -> Result<String, String> {
    let mut buf = vec![0u8; byte_len];
    getrandom::getrandom(&mut buf).map_err(|e| format!("生成安全随机令牌失败: {}", e))?;
    Ok(buf.iter().map(|b| format!("{:02x}", b)).collect())
}

pub fn atomic_write_file(target: &Path, content: &str) -> Result<(), String> {
    let parent = target
        .parent()
        .ok_or_else(|| format!("无效的目标文件路径: {}", target.display()))?;
    fs::create_dir_all(parent).map_err(|e| format!("创建配置目录失败 ({}): {}", parent.display(), e))?;

    let rand_tag = random_hex(4).unwrap_or_else(|_| format!("{}", now_ms()));
    let tmp_name = format!(
        "{}.{}.{}.{}.tmp",
        target
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("config.json"),
        std::process::id(),
        now_ms(),
        rand_tag
    );
    let tmp_path = parent.join(tmp_name);

    let write_res: Result<(), String> = (|| {
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
            .map_err(|e| format!("创建临时文件失败: {}", e))?;
        f.write_all(content.as_bytes())
            .map_err(|e| format!("写入临时文件失败: {}", e))?;
        f.sync_all()
            .map_err(|e| format!("刷新临时文件到磁盘失败: {}", e))?;
        drop(f);

        let mut last_err = String::new();
        for _ in 0..6 {
            match fs::rename(&tmp_path, target) {
                Ok(()) => return Ok(()),
                Err(e) => {
                    last_err = e.to_string();
                    std::thread::sleep(std::time::Duration::from_millis(35));
                }
            }
        }
        Err(format!("原子替换文件失败 ({}): {}", target.display(), last_err))
    })();

    if write_res.is_err() {
        let _ = fs::remove_file(&tmp_path);
    }
    write_res
}

pub fn save_config(config: &AppConfig) -> Result<(), String> {
    let json = serde_json::to_string_pretty(config)
        .map_err(|e| format!("序列化配置失败: {}", e))?;
    atomic_write_file(&config_file(), &json)
}

pub fn load_config_detailed() -> ConfigLoadResult {
    let dir = data_dir();
    if let Err(e) = fs::create_dir_all(&dir) {
        return ConfigLoadResult {
            config: create_empty_config(),
            warning: Some(ConfigLoadWarning {
                kind: "read_error".into(),
                path: config_file().to_string_lossy().to_string(),
                message: format!("无法创建或访问数据目录: {}", e),
                recovery_hint: "请检查目录权限或环境变量 SERVICEDECK_DATA_DIR。".into(),
            }),
        };
    }

    let file = config_file();
    if !file.exists() {
        let initial = create_empty_config();
        let warning = save_config(&initial).err().map(|e| ConfigLoadWarning {
            kind: "read_error".into(),
            path: file.to_string_lossy().to_string(),
            message: format!("首次初始化配置文件失败: {}", e),
            recovery_hint: "请检查数据目录写入权限。".into(),
        });
        return ConfigLoadResult {
            config: initial,
            warning,
        };
    }

    let raw = match fs::read_to_string(&file) {
        Ok(s) => s,
        Err(e) => {
            return ConfigLoadResult {
                config: create_empty_config(),
                warning: Some(ConfigLoadWarning {
                    kind: "read_error".into(),
                    path: file.to_string_lossy().to_string(),
                    message: format!("无法读取配置文件: {}", e),
                    recovery_hint:
                        "已保留原配置文件且禁止覆盖。请检查文件权限后重启，或点击「备份并重置」。"
                            .into(),
                }),
            };
        }
    };

    match serde_json::from_str::<AppConfig>(&raw) {
        Ok(mut parsed) => {
            if parsed.runtime_storage_dir.is_none() {
                parsed.runtime_storage_dir =
                    Some(default_runtime_storage_dir().to_string_lossy().to_string());
            }
            parsed.mcp = Some(normalize_mcp_config(parsed.mcp));
            ConfigLoadResult {
                config: parsed,
                warning: None,
            }
        }
        Err(e) => ConfigLoadResult {
            config: create_empty_config(),
            warning: Some(ConfigLoadWarning {
                kind: "parse_error".into(),
                path: file.to_string_lossy().to_string(),
                message: format!("配置文件 JSON 格式损坏: {}", e),
                recovery_hint:
                    "已原样保留损坏的 config.json 且禁止覆盖写入。请手动修复后重启，或点击「备份损坏文件并重置」。"
                        .into(),
            }),
        },
    }
}

pub fn backup_corrupted_config_and_reset() -> Result<(AppConfig, Option<String>), String> {
    let file = config_file();
    let mut backup_path = None;
    if file.exists() {
        let bp = data_dir().join(format!("config.corrupted-{}.json", now_ms()));
        fs::copy(&file, &bp).map_err(|e| format!("备份损坏配置文件失败: {}", e))?;
        backup_path = Some(bp.to_string_lossy().to_string());
    }
    let fresh = create_empty_config();
    save_config(&fresh)?;
    Ok((fresh, backup_path))
}

const AUTH_TOKEN_SECRET_KEY: &str = "sd-auth-token";

fn uses_custom_data_dir() -> bool {
    std::env::var("SERVICEDECK_DATA_DIR")
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false)
}

pub fn restrict_file_to_current_user(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        if let Ok(user) = std::env::var("USERNAME") {
            let user = user.trim();
            if !user.is_empty() {
                let principal = match std::env::var("USERDOMAIN") {
                    Ok(dom) if !dom.trim().is_empty() => format!("{}\\{}", dom.trim(), user),
                    _ => user.to_string(),
                };
                let grant = format!("{}:(F)", principal);
                let _ = std::process::Command::new("icacls")
                    .arg(path)
                    .arg("/inheritance:r")
                    .arg("/grant:r")
                    .arg(grant)
                    .creation_flags(0x08000000)
                    .output();
            }
        }
    }
}

pub fn load_or_create_auth_token() -> Result<String, String> {
    if let Ok(env_tok) = std::env::var("SERVICEDECK_TOKEN") {
        let t = env_tok.trim().to_string();
        if t.len() >= 16 {
            return Ok(t);
        }
    }

    let file = auth_token_file();
    let custom_dir = uses_custom_data_dir();

    // Production mode: store auth token inside Windows Credential Manager / OS keyring
    // and migrate + remove any legacy plaintext auth.token file.
    if !custom_dir {
        if let Some(existing) = crate::secrets::get_secret(AUTH_TOKEN_SECRET_KEY) {
            let trimmed = existing.trim().to_string();
            if trimmed.len() >= 32 {
                if file.exists() {
                    let _ = fs::remove_file(&file);
                }
                return Ok(trimmed);
            }
        }
        if file.exists() {
            if let Ok(raw) = fs::read_to_string(&file) {
                let trimmed = raw.trim().to_string();
                if trimmed.len() >= 32 {
                    if crate::secrets::set_secret(AUTH_TOKEN_SECRET_KEY, &trimmed).is_ok() {
                        let _ = fs::remove_file(&file);
                    } else {
                        restrict_file_to_current_user(&file);
                    }
                    return Ok(trimmed);
                }
            }
        }
        let token = random_hex(32)?;
        if crate::secrets::set_secret(AUTH_TOKEN_SECRET_KEY, &token).is_ok() {
            return Ok(token);
        }
        atomic_write_file(&file, &format!("{}\n", token))?;
        restrict_file_to_current_user(&file);
        return Ok(token);
    }

    // Isolated custom SERVICEDECK_DATA_DIR mode: persist owner-only auth.token file
    if file.exists() {
        if let Ok(raw) = fs::read_to_string(&file) {
            let trimmed = raw.trim().to_string();
            if trimmed.len() >= 32 {
                restrict_file_to_current_user(&file);
                return Ok(trimmed);
            }
        }
    }
    let token = random_hex(32)?;
    atomic_write_file(&file, &format!("{}\n", token))?;
    restrict_file_to_current_user(&file);
    Ok(token)
}

pub fn read_auth_token_if_exists() -> Option<String> {
    if let Ok(env_tok) = std::env::var("SERVICEDECK_TOKEN") {
        let t = env_tok.trim().to_string();
        if t.len() >= 16 {
            return Some(t);
        }
    }
    if !uses_custom_data_dir() {
        if let Some(tok) = crate::secrets::get_secret(AUTH_TOKEN_SECRET_KEY) {
            let trimmed = tok.trim().to_string();
            if trimmed.len() >= 16 {
                return Some(trimmed);
            }
        }
    }
    fs::read_to_string(auth_token_file())
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| s.len() >= 16)
}

pub fn write_instance_info(info: &InstanceInfo) -> Result<(), String> {
    let json = serde_json::to_string_pretty(info).map_err(|e| e.to_string())?;
    atomic_write_file(&instance_file(), &json)
}

pub fn read_instance_info() -> Option<InstanceInfo> {
    let raw = fs::read_to_string(instance_file()).ok()?;
    serde_json::from_str::<InstanceInfo>(&raw).ok()
}

pub fn clear_instance_info_if_owned(pid: u32) {
    if let Some(info) = read_instance_info() {
        if info.pid == pid {
            let _ = fs::remove_file(instance_file());
        }
    }
}

pub fn ensure_demo_services_installed(config: &mut AppConfig) -> Result<(), String> {
    let ddir = demo_dir();
    fs::create_dir_all(&ddir).map_err(|e| format!("创建演示目录失败: {}", e))?;
    let ddir_str = ddir.to_string_lossy().to_string();

    fs::write(
        ddir.join(".env.development"),
        "VITE_API_BASE=http://127.0.0.1:18080\nVITE_APP_TITLE=ServiceDeck 演示前端 (DEV)\nMOCK_ENABLED=true\n",
    )
    .map_err(|e| e.to_string())?;
    fs::write(
        ddir.join(".env.test"),
        "VITE_API_BASE=http://127.0.0.1:18081\nVITE_APP_TITLE=ServiceDeck 演示前端 (TEST)\nMOCK_ENABLED=false\n",
    )
    .map_err(|e| e.to_string())?;
    fs::write(
        ddir.join(".env.production"),
        "VITE_API_BASE=https://api.example.com\nVITE_APP_TITLE=ServiceDeck 演示前端 (PROD)\nMOCK_ENABLED=false\n",
    )
    .map_err(|e| e.to_string())?;

    let spring_script = r#"const http = require('node:http');
const profile = process.env.SPRING_PROFILES_ACTIVE || process.env.APP_ENV || 'dev';
const port = Number(process.env.SERVER_PORT || process.env.PORT || 18080);
const serviceName = process.env.SERVICE_LABEL || 'order-service';

const C = { reset: '\x1b[0m', dim: '\x1b[2m', cyan: '\x1b[36m', green: '\x1b[32m', yellow: '\x1b[33m', red: '\x1b[31m', magenta: '\x1b[35m', bold: '\x1b[1m' };
function ts() { return new Date().toISOString().replace('T', ' ').slice(0, 23); }
function log(level, logger, msg) {
  const color = level === 'ERROR' ? C.red : level === 'WARN' ? C.yellow : level === 'DEBUG' ? C.dim : C.green;
  console.log(`${C.dim}${ts()}${C.reset} ${color}${level.padEnd(5)}${C.reset} ${C.magenta}${process.pid}${C.reset} --- [${serviceName}] ${C.cyan}${logger.padEnd(36)}${C.reset} : ${msg}`);
}

console.log(C.green + [
  '',
  '  .   ____          _            __ _ _',
  ' /\\\\ / ___\'_ __ _ _(_)_ __  __ _ \\\\ \\\\ \\\\ \\\\',
  '( ( )\\\\___ | \'_ | \'_| | \'_ \\\\/ _\' | \\\\ \\\\ \\\\ \\\\',
  ' \\\\\\\\/  ___)| |_)| | | | | || (_| |  ) ) ) )',
  '  \'  |____| .__|_| |_|_| |_\\\\__, | / / / /',
  ' =========|_|==============|___/=/_/_/_/',
  ' :: Spring Boot ::               (v3.3.4)',
  ''
].join('\n') + C.reset);

log('INFO', 'c.demo.OrderApplication', `Starting OrderApplication with PID ${process.pid}`);
log('INFO', 'c.demo.OrderApplication', `The following 1 profile is active: "${C.bold}${profile}${C.reset}"`);
log('INFO', 'o.s.b.w.e.tomcat.TomcatWebServer', `Tomcat initialized with port ${port} (http)`);
log('INFO', 'c.z.hikari.HikariDataSource', `HikariPool-1 - Connected to MySQL ${process.env.MYSQL_HOST || '127.0.0.1'}:${process.env.MYSQL_PORT || '3306'} (env=${profile})`);

const server = http.createServer((req, res) => {
  log('INFO', 'c.demo.web.OrderController', `${req.method} ${req.url} -> 200 OK (profile=${profile})`);
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ service: serviceName, profile, port, time: new Date().toISOString() }));
});

setTimeout(() => {
  server.listen(port, '127.0.0.1', () => {
    log('INFO', 'o.s.b.w.e.tomcat.TomcatWebServer', `Tomcat started on port(s): ${port} (http) with context path ''`);
    log('INFO', 'c.demo.OrderApplication', `Started OrderApplication in 1.148 seconds — http://127.0.0.1:${port}`);
  });
}, 500);

let reqId = 1001;
const timer = setInterval(() => {
  const r = Math.random();
  reqId++;
  if (r < 0.14) {
    log('ERROR', 'c.demo.service.PaymentClient', `支付网关调用超时 traceId=TR-${reqId} (profile=${profile})`);
    console.error(`${C.red}java.net.SocketTimeoutException: Read timed out after 3000ms\n    at com.demo.service.PaymentClient.charge(PaymentClient.java:89)\n    at com.demo.web.OrderController.createOrder(OrderController.java:42)${C.reset}`);
  } else if (r < 0.34) {
    log('WARN', 'c.demo.cache.InventoryCache', `库存缓存命中率偏低 (hitRate=72.4%), 触发异步预热 sku=SKU-${reqId}`);
  } else if (r < 0.52) {
    log('DEBUG', 'o.h.SQL', `select o1_0.id,o1_0.amount,o1_0.status from t_order o1_0 where o1_0.id=${reqId}`);
  } else {
    log('INFO', 'c.demo.web.OrderController', `POST /api/v1/orders/${reqId} 处理完成，耗时 ${Math.floor(Math.random() * 45 + 8)}ms`);
  }
}, 2400);

process.stdin.on('data', (chunk) => {
  const cmd = chunk.toString().trim();
  if (cmd) log('INFO', 'c.demo.ConsoleInput', `收到控制台输入命令: "${cmd}"`);
});
process.on('SIGTERM', () => { clearInterval(timer); server.close(() => process.exit(0)); });
"#;

    let vite_script = r#"const http = require('node:http');
const port = Number(process.env.PORT || 15173);
const appTitle = process.env.VITE_APP_TITLE || 'Demo Web Portal';
const apiBase = process.env.VITE_API_BASE || 'http://127.0.0.1:18080';
const envName = process.env.APP_ENV || 'dev';
const C = { reset: '\x1b[0m', dim: '\x1b[2m', cyan: '\x1b[36m', green: '\x1b[32m', yellow: '\x1b[33m', bold: '\x1b[1m' };

const server = http.createServer((req, res) => {
  console.log(`${C.dim}[${new Date().toLocaleTimeString()}]${C.reset} ${C.cyan}[vite]${C.reset} GET ${req.url} 200 OK`);
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<h1>${appTitle}</h1><p>API: ${apiBase}</p><p>Env: ${envName}</p>`);
});

setTimeout(() => {
  server.listen(port, '127.0.0.1', () => {
    console.log(`\n  ${C.green}${C.bold}VITE v6.3.5${C.reset}  ${C.dim}ready in${C.reset} ${C.bold}298 ms${C.reset}\n`);
    console.log(`  ${C.green}➜${C.reset}  ${C.bold}Local:${C.reset}   ${C.cyan}http://localhost:${port}/${C.reset}`);
    console.log(`  ${C.green}➜${C.reset}  ${C.bold}API Base:${C.reset} ${apiBase}`);
    console.log(`  ${C.green}➜${C.reset}  ${C.bold}Title:${C.reset}    ${appTitle} (env=${envName})\n`);
  });
}, 350);

const files = ['src/pages/Dashboard.tsx', 'src/components/OrderTable.tsx', 'src/hooks/useAuth.ts', 'src/styles/theme.css'];
let i = 0;
setInterval(() => {
  const f = files[i++ % files.length];
  if (i % 5 === 0) {
    console.log(`${C.yellow}[vite] WARN${C.reset} proxy ${apiBase}/api/metrics took 842ms`);
  } else {
    console.log(`${C.dim}${new Date().toLocaleTimeString()}${C.reset} ${C.cyan}[vite]${C.reset} ${C.green}hmr update${C.reset} /${f}`);
  }
}, 3600);
"#;

    fs::write(ddir.join("demo-spring.cjs"), spring_script).map_err(|e| e.to_string())?;
    fs::write(ddir.join("demo-vite.cjs"), vite_script).map_err(|e| e.to_string())?;

    let now = now_ms();
    if !config.services.iter().any(|s| s.id == "demo-spring-order") {
        config.services.push(ServiceConfig {
            id: "demo-spring-order".into(),
            name: "order-service (演示 Spring)".into(),
            r#type: ServiceType::Spring,
            category: Some("演示微服务".into()),
            cwd: ddir_str.clone(),
            wsl_distro: None,
            command: "node demo-spring.cjs".into(),
            args: None,
            port: Some(18080),
            base_path: None,
            spring_build_tool: Some("custom".into()),
            jvm_args: Some("-Xms256m -Xmx512m".into()),
            spring_config_files: vec![
                "application.yml".into(),
                "application-dev.yml".into(),
                "application-test.yml".into(),
                "application-prod.yml".into(),
            ],
            discovered_env_files: vec![
                ".env.development".into(),
                ".env.test".into(),
                ".env.production".into(),
            ],
            env_group_ids: vec!["env-grp-local-db".into()],
            vars: vec![EnvVarItem::plain("SERVICE_LABEL", "order-service")],
            presets: vec![
                EnvPreset {
                    id: "preset-order-dev".into(),
                    name: "dev".into(),
                    color: Some("#57965C".into()),
                    spring_profile: Some("dev".into()),
                    env_files: None,
                    env_group_ids: None,
                    jvm_args: None,
                    extra_args: None,
                    port: Some(18080),
                    vars: Some(vec![EnvVarItem::plain("LOG_LEVEL", "DEBUG")]),
                },
                EnvPreset {
                    id: "preset-order-test".into(),
                    name: "test".into(),
                    color: Some("#E5C07B".into()),
                    spring_profile: Some("test".into()),
                    env_files: None,
                    env_group_ids: Some(vec!["env-grp-test-gw".into()]),
                    jvm_args: None,
                    extra_args: None,
                    port: Some(18081),
                    vars: Some(vec![EnvVarItem::plain("LOG_LEVEL", "INFO")]),
                },
                EnvPreset {
                    id: "preset-order-prod".into(),
                    name: "prod".into(),
                    color: Some("#F75464".into()),
                    spring_profile: Some("prod".into()),
                    env_files: None,
                    env_group_ids: None,
                    jvm_args: None,
                    extra_args: None,
                    port: Some(18082),
                    vars: Some(vec![EnvVarItem::plain("LOG_LEVEL", "WARN")]),
                },
            ],
            active_preset_id: Some("preset-order-dev".into()),
            ready_pattern: Some("Started .*Application".into()),
            required_runtime: None,
            java_runtime_id: None,
            node_runtime_id: None,
            maven_runtime_id: None,
            gradle_runtime_id: None,
            setup_command: None,
            auto_setup_on_missing: None,
            uniapp: None,
            scenarios: Vec::new(),
            created_at: now,
            updated_at: now,
        });
    }

    if !config.services.iter().any(|s| s.id == "demo-spring-auth") {
        config.services.push(ServiceConfig {
            id: "demo-spring-auth".into(),
            name: "auth-center (演示 Spring)".into(),
            r#type: ServiceType::Spring,
            category: Some("演示微服务".into()),
            cwd: ddir_str.clone(),
            wsl_distro: None,
            command: "node demo-spring.cjs".into(),
            args: None,
            port: Some(18090),
            base_path: None,
            spring_build_tool: Some("custom".into()),
            jvm_args: Some("-Xms256m -Xmx512m".into()),
            spring_config_files: vec!["application.yml".into(), "application-dev.yml".into(), "application-test.yml".into()],
            discovered_env_files: vec![],
            env_group_ids: vec!["env-grp-local-db".into()],
            vars: vec![EnvVarItem::plain("SERVICE_LABEL", "auth-center")],
            presets: vec![
                EnvPreset {
                    id: "preset-auth-dev".into(),
                    name: "dev".into(),
                    color: Some("#57965C".into()),
                    spring_profile: Some("dev".into()),
                    env_files: None,
                    env_group_ids: None,
                    jvm_args: None,
                    extra_args: None,
                    port: Some(18090),
                    vars: Some(vec![EnvVarItem::plain("JWT_EXPIRE_HOURS", "72")]),
                },
                EnvPreset {
                    id: "preset-auth-test".into(),
                    name: "test".into(),
                    color: Some("#E5C07B".into()),
                    spring_profile: Some("test".into()),
                    env_files: None,
                    env_group_ids: Some(vec!["env-grp-test-gw".into()]),
                    jvm_args: None,
                    extra_args: None,
                    port: Some(18091),
                    vars: Some(vec![EnvVarItem::plain("JWT_EXPIRE_HOURS", "12")]),
                },
            ],
            active_preset_id: Some("preset-auth-dev".into()),
            ready_pattern: Some("Started .*Application".into()),
            required_runtime: None,
            java_runtime_id: None,
            node_runtime_id: None,
            maven_runtime_id: None,
            gradle_runtime_id: None,
            setup_command: None,
            auto_setup_on_missing: None,
            uniapp: None,
            scenarios: Vec::new(),
            created_at: now,
            updated_at: now,
        });
    }

    if !config.services.iter().any(|s| s.id == "demo-node-web") {
        config.services.push(ServiceConfig {
            id: "demo-node-web".into(),
            name: "admin-portal (演示前端)".into(),
            r#type: ServiceType::Node,
            category: Some("演示前端".into()),
            cwd: ddir_str,
            wsl_distro: None,
            command: "node demo-vite.cjs".into(),
            args: None,
            port: Some(15173),
            base_path: None,
            spring_build_tool: None,
            jvm_args: None,
            spring_config_files: vec![],
            discovered_env_files: vec![
                ".env.development".into(),
                ".env.test".into(),
                ".env.production".into(),
            ],
            env_group_ids: vec![],
            vars: vec![],
            presets: vec![
                EnvPreset {
                    id: "preset-web-dev".into(),
                    name: "dev".into(),
                    color: Some("#57965C".into()),
                    spring_profile: None,
                    env_files: Some(vec![".env.development".into()]),
                    env_group_ids: None,
                    jvm_args: None,
                    extra_args: None,
                    port: Some(15173),
                    vars: None,
                },
                EnvPreset {
                    id: "preset-web-test".into(),
                    name: "test".into(),
                    color: Some("#E5C07B".into()),
                    spring_profile: None,
                    env_files: Some(vec![".env.test".into()]),
                    env_group_ids: None,
                    jvm_args: None,
                    extra_args: None,
                    port: Some(15174),
                    vars: None,
                },
                EnvPreset {
                    id: "preset-web-prod".into(),
                    name: "prod".into(),
                    color: Some("#F75464".into()),
                    spring_profile: None,
                    env_files: Some(vec![".env.production".into()]),
                    env_group_ids: None,
                    jvm_args: None,
                    extra_args: None,
                    port: Some(15175),
                    vars: None,
                },
            ],
            active_preset_id: Some("preset-web-dev".into()),
            ready_pattern: Some("ready in".into()),
            required_runtime: None,
            java_runtime_id: None,
            node_runtime_id: None,
            maven_runtime_id: None,
            gradle_runtime_id: None,
            setup_command: None,
            auto_setup_on_missing: None,
            uniapp: None,
            scenarios: Vec::new(),
            created_at: now,
            updated_at: now,
        });
    }

    if !config.groups.iter().any(|g| g.id == "demo-group-fullstack") {
        config.groups.push(ServiceGroup {
            id: "demo-group-fullstack".into(),
            name: "全栈开发环境 (演示编排组)".into(),
            description: Some("依次启动认证中心、订单服务与前端管理后台，并支持聚合日志查看".into()),
            color: Some("#3574F0".into()),
            default_preset_name: Some("dev".into()),
            launch_mode: "sequential".into(),
            items: vec![
                ServiceGroupItem { service_id: "demo-spring-auth".into(), preset_id: None, delay_ms: Some(300), wait_for_ready: Some(true), depends_on: Vec::new() },
                ServiceGroupItem { service_id: "demo-spring-order".into(), preset_id: None, delay_ms: Some(300), wait_for_ready: Some(true), depends_on: vec!["demo-spring-auth".into()] },
                ServiceGroupItem { service_id: "demo-node-web".into(), preset_id: None, delay_ms: Some(200), wait_for_ready: Some(false), depends_on: vec!["demo-spring-order".into()] },
            ],
            vars: Vec::new(),
            scenarios: None,
            scenario_params: None,
        });
    }

    Ok(())
}
