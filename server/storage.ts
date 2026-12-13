import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AppConfig, ConfigLoadWarning, McpConfig, McpHubConfig } from '../shared/types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const PROJECT_ROOT = path.basename(path.dirname(__dirname)) === 'dist-server'
  ? path.resolve(__dirname, '..', '..')
  : path.resolve(__dirname, '..');

export const DATA_DIR = process.env.SERVICEDECK_DATA_DIR
  ? path.resolve(process.env.SERVICEDECK_DATA_DIR)
  : path.join(PROJECT_ROOT, 'data');
export const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
export const AUTH_TOKEN_FILE = path.join(DATA_DIR, 'auth.token');
export const INSTANCE_FILE = path.join(DATA_DIR, 'instance.json');
export const DEMO_DIR = process.env.SERVICEDECK_DATA_DIR
  ? path.join(DATA_DIR, 'demo-services')
  : path.join(PROJECT_ROOT, 'demo-services');

export interface ConfigLoadResult {
  config: AppConfig;
  warning: ConfigLoadWarning | null;
}

export interface InstanceInfo {
  pid: number;
  port: number;
  endpoint: string;
  startedAt: number;
  engine: string;
  version: string;
}

export function normalizeMcpConfig(raw?: Partial<McpConfig> | null): McpConfig {
  if (!raw) {
    return { enabled: true, mode: 'readonly', modeConfirmedByUser: false };
  }
  const enabled = raw.enabled ?? true;
  const confirmed = raw.modeConfirmedByUser === true;
  // Legacy v2.1.0 configs defaulted to mode="full" without explicit confirmation;
  // downgrade unconfirmed "full" to "readonly" for safety while keeping explicit user opt-in.
  const mode: 'readonly' | 'full' =
    raw.mode === 'full' && confirmed ? 'full' : 'readonly';
  return {
    enabled,
    mode,
    modeConfirmedByUser: confirmed,
  };
}

export function createEmptyConfig(): AppConfig {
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
    mcp: { enabled: true, mode: 'readonly', modeConfirmedByUser: false },
  };
}

const SLEEP_VIEW = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_VIEW, 0, 0, ms);
}

function sleepAsync(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function atomicWriteFile(targetPath: string, content: string): Promise<void> {
  const dir = path.dirname(targetPath);
  await fs.promises.mkdir(dir, { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;

  let fh: fs.promises.FileHandle | null = null;
  try {
    fh = await fs.promises.open(tmpPath, 'wx', 0o600);
    await fh.writeFile(content, 'utf-8');
    await fh.sync();
    await fh.close();
    fh = null;

    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        await fs.promises.rename(tmpPath, targetPath);
        return;
      } catch (err: unknown) {
        lastErr = err;
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') {
          await sleepAsync(35);
          continue;
        }
        break;
      }
    }
    throw lastErr;
  } catch (err) {
    if (fh !== null) {
      try {
        await fh.close();
      } catch {
        // ignore
      }
    }
    try {
      await fs.promises.unlink(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

export function atomicWriteFileSync(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;

  let fd: number | null = null;
  try {
    fd = fs.openSync(tmpPath, 'wx', 0o600);
    fs.writeSync(fd, content, 0, 'utf-8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;

    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        fs.renameSync(tmpPath, targetPath);
        return;
      } catch (err: unknown) {
        lastErr = err;
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') {
          sleepSync(35);
          continue;
        }
        break;
      }
    }
    throw lastErr;
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

// Serialized write chain for config.json to prevent concurrent write races
let writeQueue: Promise<void> = Promise.resolve();

export function saveConfigSerialized(config: AppConfig, customDataDir?: string): Promise<void> {
  const targetFile = customDataDir
    ? path.join(path.resolve(customDataDir), 'config.json')
    : CONFIG_FILE;
  const serialized = JSON.stringify(config, null, 2);
  const task = writeQueue.then(() => atomicWriteFile(targetFile, serialized));
  // Keep queue alive even if one write fails
  writeQueue = task.catch(() => {});
  return task;
}

export function saveConfig(config: AppConfig, customDataDir?: string): void {
  const targetFile = customDataDir
    ? path.join(path.resolve(customDataDir), 'config.json')
    : CONFIG_FILE;
  atomicWriteFileSync(targetFile, JSON.stringify(config, null, 2));
}

function normalizeLoadedMcpHub(raw?: Partial<McpHubConfig> | null): McpHubConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  return {
    servers: Array.isArray(raw.servers) ? raw.servers : [],
    ...(Array.isArray(raw.enabledClientIds) ? { enabledClientIds: raw.enabledClientIds } : {}),
  };
}

export function loadConfigDetailed(customDataDir?: string): ConfigLoadResult {
  const targetDir = customDataDir ? path.resolve(customDataDir) : DATA_DIR;
  const targetFile = customDataDir ? path.join(targetDir, 'config.json') : CONFIG_FILE;
  fs.mkdirSync(targetDir, { recursive: true });
  if (!fs.existsSync(targetFile)) {
    const initial = createEmptyConfig();
    if (customDataDir) {
      initial.runtimeStorageDir = path.join(targetDir, 'runtimes');
    }
    saveConfig(initial, customDataDir);
    return { config: initial, warning: null };
  }

  let raw: string;
  try {
    raw = fs.readFileSync(targetFile, 'utf-8');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      config: createEmptyConfig(),
      warning: {
        kind: 'read_error',
        path: targetFile,
        message: `无法读取配置文件: ${msg}`,
        recoveryHint: '已保留原配置文件且未覆盖。请检查文件权限或磁盘状态，修复后重启，或点击「备份并重置」。',
      },
    };
  }

  try {
    const parsed = JSON.parse(raw) as Partial<AppConfig>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('配置根节点必须是 JSON 对象');
    }
    const mcpHub = normalizeLoadedMcpHub(parsed.mcpHub);
    const aiCli =
      parsed.aiCli && typeof parsed.aiCli === 'object' && !Array.isArray(parsed.aiCli)
        ? parsed.aiCli
        : undefined;
    const npmRegistry =
      typeof parsed.npmRegistry === 'string' && parsed.npmRegistry.trim().length > 0
        ? parsed.npmRegistry.trim()
        : undefined;

    const config: AppConfig = {
      version: parsed.version ?? 1,
      services: Array.isArray(parsed.services) ? parsed.services : [],
      envGroups: Array.isArray(parsed.envGroups) ? parsed.envGroups : [],
      groups: Array.isArray(parsed.groups) ? parsed.groups : [],
      globalPresetNames: Array.isArray(parsed.globalPresetNames)
        ? parsed.globalPresetNames
        : ['dev', 'test', 'prod'],
      recentScanPaths: Array.isArray(parsed.recentScanPaths) ? parsed.recentScanPaths : [],
      runtimeStorageDir: parsed.runtimeStorageDir || path.join(targetDir, 'runtimes'),
      customRuntimes: Array.isArray(parsed.customRuntimes) ? parsed.customRuntimes : [],
      mcp: normalizeMcpConfig(parsed.mcp),
      ...(mcpHub ? { mcpHub } : {}),
      ...(aiCli ? { aiCli } : {}),
      ...(npmRegistry ? { npmRegistry } : {}),
    };
    return { config, warning: null };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      config: createEmptyConfig(),
      warning: {
        kind: 'parse_error',
        path: targetFile,
        message: `配置文件 JSON 格式损坏: ${msg}`,
        recoveryHint: '已原样保留损坏的 config.json 且禁止覆盖写入。请手动修复该文件后重启，或点击「备份损坏文件并重置」。',
      },
    };
  }
}

export function backupCorruptedConfigAndReset(): { config: AppConfig; backupPath: string | null } {
  let backupPath: string | null = null;
  if (fs.existsSync(CONFIG_FILE)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    backupPath = path.join(DATA_DIR, `config.corrupted-${stamp}.json`);
    fs.copyFileSync(CONFIG_FILE, backupPath);
  }
  const fresh = createEmptyConfig();
  saveConfig(fresh);
  return { config: fresh, backupPath };
}

export function restrictFileToCurrentUser(filePath: string): void {
  try {
    if (process.platform === 'win32') {
      const user = (process.env.USERNAME || '').trim();
      if (!user) return;
      const dom = (process.env.USERDOMAIN || '').trim();
      const principal = dom ? `${dom}\\${user}` : user;
      execFileSync('icacls', [filePath, '/inheritance:r', '/grant:r', `${principal}:(F)`], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 5000,
      });
    } else {
      fs.chmodSync(filePath, 0o600);
    }
  } catch {
    // non-fatal on restricted/virtual filesystems
  }
}

export function loadOrCreateAuthToken(): string {
  const envToken = process.env.SERVICEDECK_TOKEN?.trim();
  if (envToken && envToken.length >= 16) {
    return envToken;
  }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (fs.existsSync(AUTH_TOKEN_FILE)) {
    try {
      const existing = fs.readFileSync(AUTH_TOKEN_FILE, 'utf-8').trim();
      if (existing.length >= 32) {
        restrictFileToCurrentUser(AUTH_TOKEN_FILE);
        return existing;
      }
    } catch {
      // regenerate below if unreadable
    }
  }
  const token = crypto.randomBytes(32).toString('hex');
  atomicWriteFileSync(AUTH_TOKEN_FILE, `${token}\n`);
  restrictFileToCurrentUser(AUTH_TOKEN_FILE);
  return token;
}

export function writeInstanceInfo(info: InstanceInfo): void {
  try {
    atomicWriteFileSync(INSTANCE_FILE, JSON.stringify(info, null, 2));
  } catch {
    // non-fatal
  }
}

export function clearInstanceInfoIfOwned(pid: number): void {
  try {
    if (!fs.existsSync(INSTANCE_FILE)) return;
    const raw = fs.readFileSync(INSTANCE_FILE, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<InstanceInfo>;
    if (parsed.pid === pid) {
      fs.unlinkSync(INSTANCE_FILE);
    }
  } catch {
    // ignore
  }
}

export function ensureDemoServicesInstalled(config: AppConfig): AppConfig {
  fs.mkdirSync(DEMO_DIR, { recursive: true });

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
  const cloned: AppConfig = structuredClone(config);

  if (!cloned.services.some((s) => s.id === 'demo-spring-order')) {
    cloned.services.push({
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

  if (!cloned.services.some((s) => s.id === 'demo-spring-auth')) {
    cloned.services.push({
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

  if (!cloned.services.some((s) => s.id === 'demo-node-web')) {
    cloned.services.push({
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

  if (!cloned.groups.some((g) => g.id === 'demo-group-fullstack')) {
    cloned.groups.push({
      id: 'demo-group-fullstack',
      name: '全栈开发环境 (演示编排组)',
      description: '依次启动认证中心、订单服务与前端管理后台，并支持聚合日志查看',
      color: '#3574F0',
      defaultPresetName: 'dev',
      launchMode: 'sequential',
      items: [
        { serviceId: 'demo-spring-auth', waitForReady: true, delayMs: 300 },
        {
          serviceId: 'demo-spring-order',
          waitForReady: true,
          delayMs: 300,
          dependsOn: ['demo-spring-auth'],
        },
        {
          serviceId: 'demo-node-web',
          waitForReady: false,
          delayMs: 200,
          dependsOn: ['demo-spring-order'],
        },
      ],
    });
  }

  return cloned;
}
