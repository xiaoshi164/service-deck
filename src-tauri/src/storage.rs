use crate::models::{
    now_ms, AppConfig, EnvGroup, EnvPreset, EnvVarItem, ServiceConfig, ServiceGroup,
    ServiceGroupItem, ServiceType,
};
use std::fs;
use std::path::PathBuf;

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

pub fn demo_dir() -> PathBuf {
    data_dir().join("demo-services")
}

pub fn default_runtime_storage_dir() -> PathBuf {
    data_dir().join("runtimes")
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
                    EnvVarItem { key: "MYSQL_HOST".into(), value: "127.0.0.1".into(), enabled: Some(true), comment: None },
                    EnvVarItem { key: "MYSQL_PORT".into(), value: "3306".into(), enabled: Some(true), comment: None },
                    EnvVarItem { key: "REDIS_HOST".into(), value: "127.0.0.1".into(), enabled: Some(true), comment: None },
                    EnvVarItem { key: "REDIS_PORT".into(), value: "6379".into(), enabled: Some(true), comment: None },
                ],
            },
            EnvGroup {
                id: "env-grp-test-gw".into(),
                name: "测试环境网关与密钥".into(),
                description: Some("联调测试环境公共地址配置".into()),
                color: Some("#E5C07B".into()),
                vars: vec![
                    EnvVarItem { key: "GATEWAY_URL".into(), value: "https://test-api.internal.local".into(), enabled: Some(true), comment: None },
                    EnvVarItem { key: "LOG_LEVEL".into(), value: "DEBUG".into(), enabled: Some(true), comment: None },
                ],
            },
        ],
        groups: Vec::new(),
        global_preset_names: vec!["dev".into(), "test".into(), "prod".into()],
        recent_scan_paths: Vec::new(),
        runtime_storage_dir: Some(default_runtime_storage_dir().to_string_lossy().to_string()),
        custom_runtimes: Vec::new(),
        mcp: Some(crate::models::McpConfig::default()),
    }
}

pub fn load_config() -> AppConfig {
    let dir = data_dir();
    let _ = fs::create_dir_all(&dir);
    let file = config_file();
    if !file.exists() {
        let initial = create_empty_config();
        save_config(&initial);
        return initial;
    }
    match fs::read_to_string(&file) {
        Ok(raw) => match serde_json::from_str::<AppConfig>(&raw) {
            Ok(mut parsed) => {
                if parsed.runtime_storage_dir.is_none() {
                    parsed.runtime_storage_dir =
                        Some(default_runtime_storage_dir().to_string_lossy().to_string());
                }
                parsed
            }
            Err(_) => {
                let fallback = create_empty_config();
                save_config(&fallback);
                fallback
            }
        },
        Err(_) => {
            let fallback = create_empty_config();
            save_config(&fallback);
            fallback
        }
    }
}

pub fn save_config(config: &AppConfig) {
    let dir = data_dir();
    let _ = fs::create_dir_all(&dir);
    if let Ok(json) = serde_json::to_string_pretty(config) {
        let _ = fs::write(config_file(), json);
    }
}

pub fn ensure_demo_services_installed(config: &mut AppConfig) {
    let ddir = demo_dir();
    let _ = fs::create_dir_all(&ddir);
    let ddir_str = ddir.to_string_lossy().to_string();

    let _ = fs::write(
        ddir.join(".env.development"),
        "VITE_API_BASE=http://127.0.0.1:18080\nVITE_APP_TITLE=ServiceDeck 演示前端 (DEV)\nMOCK_ENABLED=true\n",
    );
    let _ = fs::write(
        ddir.join(".env.test"),
        "VITE_API_BASE=http://127.0.0.1:18081\nVITE_APP_TITLE=ServiceDeck 演示前端 (TEST)\nMOCK_ENABLED=false\n",
    );
    let _ = fs::write(
        ddir.join(".env.production"),
        "VITE_API_BASE=https://api.example.com\nVITE_APP_TITLE=ServiceDeck 演示前端 (PROD)\nMOCK_ENABLED=false\n",
    );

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

    let _ = fs::write(ddir.join("demo-spring.cjs"), spring_script);
    let _ = fs::write(ddir.join("demo-vite.cjs"), vite_script);

    let now = now_ms();
    if !config.services.iter().any(|s| s.id == "demo-spring-order") {
        config.services.push(ServiceConfig {
            id: "demo-spring-order".into(),
            name: "order-service (演示 Spring)".into(),
            r#type: ServiceType::Spring,
            category: Some("演示微服务".into()),
            cwd: ddir_str.clone(),
            command: "node demo-spring.cjs".into(),
            args: None,
            port: Some(18080),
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
            vars: vec![EnvVarItem {
                key: "SERVICE_LABEL".into(),
                value: "order-service".into(),
                enabled: Some(true),
                comment: None,
            }],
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
                    vars: Some(vec![EnvVarItem { key: "LOG_LEVEL".into(), value: "DEBUG".into(), enabled: Some(true), comment: None }]),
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
                    vars: Some(vec![EnvVarItem { key: "LOG_LEVEL".into(), value: "INFO".into(), enabled: Some(true), comment: None }]),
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
                    vars: Some(vec![EnvVarItem { key: "LOG_LEVEL".into(), value: "WARN".into(), enabled: Some(true), comment: None }]),
                },
            ],
            active_preset_id: Some("preset-order-dev".into()),
            ready_pattern: Some("Started .*Application".into()),
            required_runtime: None,
            java_runtime_id: None,
            node_runtime_id: None,
            maven_runtime_id: None,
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
            command: "node demo-spring.cjs".into(),
            args: None,
            port: Some(18090),
            spring_build_tool: Some("custom".into()),
            jvm_args: Some("-Xms256m -Xmx512m".into()),
            spring_config_files: vec!["application.yml".into(), "application-dev.yml".into(), "application-test.yml".into()],
            discovered_env_files: vec![],
            env_group_ids: vec!["env-grp-local-db".into()],
            vars: vec![EnvVarItem {
                key: "SERVICE_LABEL".into(),
                value: "auth-center".into(),
                enabled: Some(true),
                comment: None,
            }],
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
                    vars: Some(vec![EnvVarItem { key: "JWT_EXPIRE_HOURS".into(), value: "72".into(), enabled: Some(true), comment: None }]),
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
                    vars: Some(vec![EnvVarItem { key: "JWT_EXPIRE_HOURS".into(), value: "12".into(), enabled: Some(true), comment: None }]),
                },
            ],
            active_preset_id: Some("preset-auth-dev".into()),
            ready_pattern: Some("Started .*Application".into()),
            required_runtime: None,
            java_runtime_id: None,
            node_runtime_id: None,
            maven_runtime_id: None,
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
            command: "node demo-vite.cjs".into(),
            args: None,
            port: Some(15173),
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
                ServiceGroupItem { service_id: "demo-spring-auth".into(), preset_id: None, delay_ms: Some(300), wait_for_ready: Some(true) },
                ServiceGroupItem { service_id: "demo-spring-order".into(), preset_id: None, delay_ms: Some(300), wait_for_ready: Some(true) },
                ServiceGroupItem { service_id: "demo-node-web".into(), preset_id: None, delay_ms: Some(200), wait_for_ready: Some(false) },
            ],
        });
    }

    save_config(config);
}
