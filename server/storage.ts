import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AppConfig } from '../shared/types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Resolve project root whether running via tsx (server/) or compiled (dist-server/server/)
export const PROJECT_ROOT = path.basename(path.dirname(__dirname)) === 'dist-server'
  ? path.resolve(__dirname, '..', '..')
  : path.resolve(__dirname, '..');

export const DATA_DIR = process.env.SERVICEDECK_DATA_DIR
  ? path.resolve(process.env.SERVICEDECK_DATA_DIR)
  : path.join(PROJECT_ROOT, 'data');
export const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
export const DEMO_DIR = process.env.SERVICEDECK_DATA_DIR
  ? path.join(DATA_DIR, 'demo-services')
  : path.join(PROJECT_ROOT, 'demo-services');

function createEmptyConfig(): AppConfig {
  return {
    version: 1,
    services: [],
    envGroups: [
      {
        id: 'env-grp-local-db',
        name: '本地中间件 (MySQL / Redis)',
        description: '本地开发常用的数据库与缓存连接配置',
        color: '#3574F0',
        vars: [
          { key: 'MYSQL_HOST', value: '127.0.0.1', enabled: true },
          { key: 'MYSQL_PORT', value: '3306', enabled: true },
          { key: 'REDIS_HOST', value: '127.0.0.1', enabled: true },
          { key: 'REDIS_PORT', value: '6379', enabled: true },
        ],
      },
      {
        id: 'env-grp-test-gw',
        name: '测试环境网关与密钥',
        description: '联调测试环境公共地址配置',
        color: '#E5C07B',
        vars: [
          { key: 'GATEWAY_URL', value: 'https://test-api.internal.local', enabled: true },
          { key: 'LOG_LEVEL', value: 'DEBUG', enabled: true },
        ],
      },
    ],
    groups: [],
    globalPresetNames: ['dev', 'test', 'prod'],
    recentScanPaths: [],
    runtimeStorageDir: path.join(DATA_DIR, 'runtimes'),
    customRuntimes: [],
    mcp: { enabled: true, mode: 'full' },
  };
}

export function loadConfig(): AppConfig {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(CONFIG_FILE)) {
    const initial = createEmptyConfig();
    saveConfig(initial);
    return initial;
  }
  try {
    const raw = fs.readFileSync(CONFIG_FILE, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<AppConfig>;
    return {
      version: parsed.version ?? 1,
      services: parsed.services ?? [],
      envGroups: parsed.envGroups ?? [],
      groups: parsed.groups ?? [],
      globalPresetNames: parsed.globalPresetNames ?? ['dev', 'test', 'prod'],
      recentScanPaths: parsed.recentScanPaths ?? [],
      runtimeStorageDir: parsed.runtimeStorageDir || path.join(DATA_DIR, 'runtimes'),
      customRuntimes: parsed.customRuntimes ?? [],
      mcp: parsed.mcp ?? { enabled: true, mode: 'full' },
    };
  } catch {
    const fallback = createEmptyConfig();
    saveConfig(fallback);
    return fallback;
  }
}

export function saveConfig(config: AppConfig): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), 'utf-8');
}

export function ensureDemoServicesInstalled(config: AppConfig): AppConfig {
  fs.mkdirSync(DEMO_DIR, { recursive: true });

  // Write .env files for demo
  fs.writeFileSync(
    path.join(DEMO_DIR, '.env.development'),
    'VITE_API_BASE=http://127.0.0.1:18080\nVITE_APP_TITLE=ServiceDeck 演示前端 (DEV)\nMOCK_ENABLED=true\n',
    'utf-8'
  );
  fs.writeFileSync(
    path.join(DEMO_DIR, '.env.test'),
    'VITE_API_BASE=http://127.0.0.1:18081\nVITE_APP_TITLE=ServiceDeck 演示前端 (TEST)\nMOCK_ENABLED=false\n',
    'utf-8'
  );
  fs.writeFileSync(
    path.join(DEMO_DIR, '.env.production'),
    'VITE_API_BASE=https://api.example.com\nVITE_APP_TITLE=ServiceDeck 演示前端 (PROD)\nMOCK_ENABLED=false\n',
    'utf-8'
  );

  // Demo 1: Spring Boot style simulator
  const springScript = `
const http = require('node:http');
const profile = process.env.SPRING_PROFILES_ACTIVE || process.env.APP_ENV || 'dev';
const port = Number(process.env.SERVER_PORT || process.env.PORT || 18080);
const serviceName = process.env.SERVICE_LABEL || 'order-service';

const C = {
  reset: '\\x1b[0m',
  dim: '\\x1b[2m',
  cyan: '\\x1b[36m',
  green: '\\x1b[32m',
  yellow: '\\x1b[33m',
  red: '\\x1b[31m',
  magenta: '\\x1b[35m',
  bold: '\\x1b[1m',
};

function ts() {
  const d = new Date();
  return d.toISOString().replace('T', ' ').slice(0, 23);
}

function log(level, logger, msg) {
  const color = level === 'ERROR' ? C.red : level === 'WARN' ? C.yellow : level === 'DEBUG' ? C.dim : C.green;
  console.log(\`\${C.dim}\${ts()}\${C.reset} \${color}\${level.padEnd(5)}\${C.reset} \${C.magenta}\${process.pid}\${C.reset} --- [\${serviceName}] \${C.cyan}\${logger.padEnd(36)}\${C.reset} : \${msg}\`);
}

console.log(C.green + [
  "",
  "  .   ____          _            __ _ _",
  " /\\\\\\\\ / ___'_ __ _ _(_)_ __  __ _ \\\\\\\\ \\\\\\\\ \\\\\\\\ \\\\\\\\",
  "( ( )\\\\\\\\___ | '_ | '_| | '_ \\\\\\\\/ _' | \\\\\\\\ \\\\\\\\ \\\\\\\\ \\\\\\\\",
  " \\\\\\\\\\\\\\\\/  ___)| |_)| | | | | || (_| |  ) ) ) )",
  "  '  |____| .__|_| |_|_| |_\\\\\\\\__, | / / / /",
  " =========|_|==============|___/=/_/_/_/",
  " :: Spring Boot ::               (v3.3.4)",
  ""
].join("\\n") + C.reset);

log('INFO', 'c.demo.OrderApplication', \`Starting OrderApplication using Java 21 with PID \${process.pid}\`);
log('INFO', 'c.demo.OrderApplication', \`The following 1 profile is active: "\${C.bold}\${profile}\${C.reset}"\`);
log('INFO', 'o.s.b.w.e.tomcat.TomcatWebServer', \`Tomcat initialized with port \${port} (http)\`);
log('INFO', 'c.z.hikari.HikariDataSource', \`HikariPool-1 - Connected to MySQL \${process.env.MYSQL_HOST || '127.0.0.1'}:\${process.env.MYSQL_PORT || '3306'} (env=\${profile})\`);
if (process.env.REDIS_HOST) {
  log('INFO', 'o.s.d.redis.RedisConnection', \`Redis client ready at \${process.env.REDIS_HOST}:\${process.env.REDIS_PORT || 6379}\`);
}

const server = http.createServer((req, res) => {
  log('INFO', 'c.demo.web.OrderController', \`\${req.method} \${req.url} -> 200 OK (profile=\${profile})\`);
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ service: serviceName, profile, port, time: new Date().toISOString() }));
});

setTimeout(() => {
  server.listen(port, '127.0.0.1', () => {
    log('INFO', 'o.s.b.w.e.tomcat.TomcatWebServer', \`Tomcat started on port(s): \${port} (http) with context path ''\`);
    log('INFO', 'c.demo.OrderApplication', \`Started OrderApplication in 1.248 seconds — http://127.0.0.1:\${port}\`);
  });
}, 600);

let reqId = 1001;
const timer = setInterval(() => {
  const r = Math.random();
  reqId++;
  if (r < 0.14) {
    log('ERROR', 'c.demo.service.PaymentClient', \`支付网关调用超时 traceId=TR-\${reqId} (profile=\${profile})\`);
    console.error(\`\${C.red}java.net.SocketTimeoutException: Read timed out after 3000ms\\n    at com.demo.service.PaymentClient.charge(PaymentClient.java:89)\\n    at com.demo.web.OrderController.createOrder(OrderController.java:42)\${C.reset}\`);
  } else if (r < 0.34) {
    log('WARN', 'c.demo.cache.InventoryCache', \`库存缓存命中率偏低 (hitRate=72.4%), 触发异步预热 sku=SKU-\${reqId}\`);
  } else if (r < 0.52) {
    log('DEBUG', 'o.h.SQL', \`select o1_0.id,o1_0.amount,o1_0.status from t_order o1_0 where o1_0.id=\${reqId}\`);
  } else {
    log('INFO', 'c.demo.web.OrderController', \`POST /api/v1/orders/\${reqId} 处理完成，耗时 \${Math.floor(Math.random() * 45 + 8)}ms\`);
  }
}, 2400);

process.stdin.on('data', (chunk) => {
  const cmd = chunk.toString().trim();
  if (cmd) log('INFO', 'c.demo.ConsoleInput', \`收到控制台输入命令: "\${cmd}"\`);
});

process.on('SIGTERM', () => {
  clearInterval(timer);
  log('INFO', 'c.demo.OrderApplication', 'Graceful shutdown completed.');
  server.close(() => process.exit(0));
});
`.trim();

  // Demo 2: Vite / Node Frontend simulator
  const viteScript = `
const http = require('node:http');
const port = Number(process.env.PORT || 15173);
const appTitle = process.env.VITE_APP_TITLE || 'Demo Web Portal';
const apiBase = process.env.VITE_API_BASE || 'http://127.0.0.1:18080';
const envName = process.env.APP_ENV || 'dev';

const C = {
  reset: '\\x1b[0m',
  dim: '\\x1b[2m',
  cyan: '\\x1b[36m',
  green: '\\x1b[32m',
  yellow: '\\x1b[33m',
  bold: '\\x1b[1m',
};

const server = http.createServer((req, res) => {
  console.log(\`\${C.dim}[\${new Date().toLocaleTimeString()}]\${C.reset} \${C.cyan}[vite]\${C.reset} GET \${req.url} 200 OK\`);
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(\`<h1>\${appTitle}</h1><p>API: \${apiBase}</p><p>Env: \${envName}</p>\`);
});

setTimeout(() => {
  server.listen(port, '127.0.0.1', () => {
    console.log(\`\\n  \${C.green}\${C.bold}VITE v6.3.5\${C.reset}  \${C.dim}ready in\${C.reset} \${C.bold}312 ms\${C.reset}\\n\`);
    console.log(\`  \${C.green}➜\${C.reset}  \${C.bold}Local:\${C.reset}   \${C.cyan}http://localhost:\${port}/\${C.reset}\`);
    console.log(\`  \${C.green}➜\${C.reset}  \${C.bold}API Base:\${C.reset} \${apiBase}\`);
    console.log(\`  \${C.green}➜\${C.reset}  \${C.bold}Title:\${C.reset}    \${appTitle} (env=\${envName})\\n\`);
  });
}, 400);

const files = ['src/pages/Dashboard.tsx', 'src/components/OrderTable.tsx', 'src/hooks/useAuth.ts', 'src/styles/theme.css'];
let i = 0;
setInterval(() => {
  const f = files[i++ % files.length];
  if (i % 5 === 0) {
    console.log(\`\${C.yellow}[vite] WARN\${C.reset} proxy \${apiBase}/api/metrics took 842ms\`);
  } else {
    console.log(\`\${C.dim}\${new Date().toLocaleTimeString()}\${C.reset} \${C.cyan}[vite]\${C.reset} \${C.green}hmr update\${C.reset} /\${f}\`);
  }
}, 3600);
`.trim();

  fs.writeFileSync(path.join(DEMO_DIR, 'demo-spring.cjs'), springScript, 'utf-8');
  fs.writeFileSync(path.join(DEMO_DIR, 'demo-vite.cjs'), viteScript, 'utf-8');

  const now = Date.now();
  const hasDemoOrder = config.services.some((s) => s.id === 'demo-spring-order');
  if (!hasDemoOrder) {
    config.services.push({
      id: 'demo-spring-order',
      name: 'order-service (演示 Spring)',
      type: 'spring',
      category: '演示微服务',
      cwd: DEMO_DIR,
      command: 'node demo-spring.cjs',
      port: 18080,
      springBuildTool: 'custom',
      jvmArgs: '-Xms256m -Xmx512m',
      springConfigFiles: ['application.yml', 'application-dev.yml', 'application-test.yml', 'application-prod.yml'],
      discoveredEnvFiles: ['.env.development', '.env.test', '.env.production'],
      envGroupIds: ['env-grp-local-db'],
      vars: [{ key: 'SERVICE_LABEL', value: 'order-service', enabled: true }],
      presets: [
        {
          id: 'preset-order-dev',
          name: 'dev',
          color: '#57965C',
          springProfile: 'dev',
          port: 18080,
          vars: [{ key: 'LOG_LEVEL', value: 'DEBUG', enabled: true }],
        },
        {
          id: 'preset-order-test',
          name: 'test',
          color: '#E5C07B',
          springProfile: 'test',
          port: 18081,
          envGroupIds: ['env-grp-test-gw'],
          vars: [{ key: 'LOG_LEVEL', value: 'INFO', enabled: true }],
        },
        {
          id: 'preset-order-prod',
          name: 'prod',
          color: '#F75464',
          springProfile: 'prod',
          port: 18082,
          vars: [{ key: 'LOG_LEVEL', value: 'WARN', enabled: true }],
        },
      ],
      activePresetId: 'preset-order-dev',
      readyPattern: 'Started .*Application',
      createdAt: now,
      updatedAt: now,
    });
  }

  const hasDemoAuth = config.services.some((s) => s.id === 'demo-spring-auth');
  if (!hasDemoAuth) {
    config.services.push({
      id: 'demo-spring-auth',
      name: 'auth-center (演示 Spring)',
      type: 'spring',
      category: '演示微服务',
      cwd: DEMO_DIR,
      command: 'node demo-spring.cjs',
      port: 18090,
      springBuildTool: 'custom',
      jvmArgs: '-Xms256m -Xmx512m',
      springConfigFiles: ['application.yml', 'application-dev.yml', 'application-test.yml'],
      discoveredEnvFiles: [],
      envGroupIds: ['env-grp-local-db'],
      vars: [{ key: 'SERVICE_LABEL', value: 'auth-center', enabled: true }],
      presets: [
        {
          id: 'preset-auth-dev',
          name: 'dev',
          color: '#57965C',
          springProfile: 'dev',
          port: 18090,
          vars: [{ key: 'JWT_EXPIRE_HOURS', value: '72', enabled: true }],
        },
        {
          id: 'preset-auth-test',
          name: 'test',
          color: '#E5C07B',
          springProfile: 'test',
          port: 18091,
          envGroupIds: ['env-grp-test-gw'],
          vars: [{ key: 'JWT_EXPIRE_HOURS', value: '12', enabled: true }],
        },
      ],
      activePresetId: 'preset-auth-dev',
      readyPattern: 'Started .*Application',
      createdAt: now,
      updatedAt: now,
    });
  }

  const hasDemoVite = config.services.some((s) => s.id === 'demo-node-web');
  if (!hasDemoVite) {
    config.services.push({
      id: 'demo-node-web',
      name: 'admin-portal (演示前端)',
      type: 'node',
      category: '演示前端',
      cwd: DEMO_DIR,
      command: 'node demo-vite.cjs',
      port: 15173,
      discoveredEnvFiles: ['.env.development', '.env.test', '.env.production'],
      envGroupIds: [],
      vars: [],
      presets: [
        {
          id: 'preset-web-dev',
          name: 'dev',
          color: '#57965C',
          envFiles: ['.env.development'],
          port: 15173,
        },
        {
          id: 'preset-web-test',
          name: 'test',
          color: '#E5C07B',
          envFiles: ['.env.test'],
          port: 15174,
        },
        {
          id: 'preset-web-prod',
          name: 'prod',
          color: '#F75464',
          envFiles: ['.env.production'],
          port: 15175,
        },
      ],
      activePresetId: 'preset-web-dev',
      readyPattern: 'ready in',
      createdAt: now,
      updatedAt: now,
    });
  }

  const hasDemoGroup = config.groups.some((g) => g.id === 'demo-group-fullstack');
  if (!hasDemoGroup) {
    config.groups.push({
      id: 'demo-group-fullstack',
      name: '全栈开发环境 (演示编排组)',
      description: '依次启动认证中心、订单服务与前端管理后台，并支持聚合日志查看',
      color: '#3574F0',
      defaultPresetName: 'dev',
      launchMode: 'sequential',
      items: [
        { serviceId: 'demo-spring-auth', waitForReady: true, delayMs: 300 },
        { serviceId: 'demo-spring-order', waitForReady: true, delayMs: 300 },
        { serviceId: 'demo-node-web', waitForReady: false, delayMs: 200 },
      ],
    });
  }

  saveConfig(config);
  return config;
}
