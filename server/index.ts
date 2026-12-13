import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import type {
  AppConfig,
  ConfigLoadWarning,
  WsServerMessage,
} from '../shared/types.js';
import { GroupScenarioRunner } from './groupScenarioRunner.js';
import { createMcpController } from './mcp.js';
import { McpGatewayManager } from './mcpGateway.js';
import { PlaywrightAuthVault } from './playwrightAuthVault.js';
import { ProcessManager } from './processManager.js';
import { registerAiCliRoutes } from './routes/aiCli.js';
import { HttpCommitError, type ServerRouteContext } from './routes/context.js';
import { registerGroupRoutes } from './routes/groups.js';
import { registerMcpAndUpdateRoutes } from './routes/mcpHub.js';
import { registerServiceRoutes } from './routes/services.js';
import { registerSystemRoutes } from './routes/system.js';
import { ScenarioRunner } from './scenarioRunner.js';
import { commitConfigSecretsWithSave } from './secrets.js';
import {
  DATA_DIR,
  PROJECT_ROOT,
  backupCorruptedConfigAndReset,
  clearInstanceInfoIfOwned,
  loadConfigDetailed,
  loadOrCreateAuthToken,
  saveConfigSerialized,
  writeInstanceInfo,
} from './storage.js';
import { createUpdaterController, getAppVersion } from './updater.js';

const PORT = Number(process.env.SERVICEDECK_PORT || process.env.LAUNCHER_PORT || 19527);
const app = express();

function constantTimeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf-8');
  const bb = Buffer.from(b, 'utf-8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function isAllowedHost(hostHeader?: string): boolean {
  if (!hostHeader) return true;
  const h = hostHeader.trim().toLowerCase();
  if (h.startsWith('[')) {
    return h === '[::1]' || h.startsWith('[::1]:');
  }
  const hostname = h.split(':')[0] || '';
  return hostname === '127.0.0.1' || hostname === 'localhost';
}

function isAllowedOrigin(origin: string, listenPort: number): boolean {
  const normalized = origin.trim().replace(/\/+$/, '').toLowerCase();
  const allowed = new Set([
    `http://127.0.0.1:${listenPort}`,
    `http://localhost:${listenPort}`,
    'http://127.0.0.1:5179',
    'http://localhost:5179',
    'tauri://localhost',
    'http://tauri.localhost',
  ]);
  return allowed.has(normalized);
}

function extractCookieToken(cookieHeader?: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim();
    if (trimmed.startsWith('sd_token=')) {
      const val = trimmed.slice('sd_token='.length).trim();
      if (val) return val;
    }
  }
  return null;
}

function hasValidAuth(headers: http.IncomingHttpHeaders, expectedToken: string): boolean {
  const auth = typeof headers.authorization === 'string' ? headers.authorization.trim() : '';
  if (auth.length > 7 && auth.slice(0, 7).toLowerCase() === 'bearer ') {
    const tok = auth.slice(7).trim();
    if (tok && constantTimeEqual(tok, expectedToken)) return true;
  }
  const customTok =
    typeof headers['x-servicedeck-token'] === 'string'
      ? headers['x-servicedeck-token'].trim()
      : '';
  if (customTok && constantTimeEqual(customTok, expectedToken)) return true;

  const cookieTok = extractCookieToken(
    typeof headers.cookie === 'string' ? headers.cookie : undefined
  );
  if (cookieTok && constantTimeEqual(cookieTok, expectedToken)) return true;

  return false;
}

function applyCorsHeaders(res: express.Response, origin: string) {
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, X-ServiceDeck-Token, Mcp-Session-Id'
  );
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
}

const initialLoad = loadConfigDetailed();
let config: AppConfig = initialLoad.config;
let configWarning: ConfigLoadWarning | null = initialLoad.warning;
const authToken: string = loadOrCreateAuthToken();
let activeListenPort = PORT;

const SECURITY_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' http://127.0.0.1:* ws://127.0.0.1:* http://localhost:* ws://localhost:*; object-src 'none'; base-uri 'self'; frame-ancestors 'none'";

// Security middleware: loopback Host + strict Origin + local token/cookie auth
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  if (!req.path.startsWith('/api/') && req.path !== '/mcp' && req.path !== '/ws') {
    res.setHeader('Content-Security-Policy', SECURITY_CSP);
  }
  if (!isAllowedHost(req.headers.host)) {
    res.status(403).json({ error: 'Forbidden: non-loopback Host header rejected' });
    return;
  }

  const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
  const secFetchSite =
    typeof req.headers['sec-fetch-site'] === 'string'
      ? req.headers['sec-fetch-site'].toLowerCase()
      : undefined;

  if (origin && !isAllowedOrigin(origin, activeListenPort)) {
    res.status(403).json({ error: 'Forbidden: cross-origin request rejected' });
    return;
  }

  if (origin) {
    applyCorsHeaders(res, origin);
  }

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  const reqPath = req.path;
  const isHealth = reqPath === '/api/health';
  const isProtected =
    (reqPath.startsWith('/api/') && !isHealth) || reqPath === '/mcp' || reqPath === '/ws';

  if (isProtected && secFetchSite === 'cross-site') {
    res.status(403).json({ error: 'Forbidden: cross-site request rejected' });
    return;
  }

  if (isProtected && !hasValidAuth(req.headers, authToken)) {
    if (reqPath === '/mcp') {
      res.status(401).json({
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32001,
          message: 'Unauthorized: missing or invalid ServiceDeck local auth token',
        },
      });
    } else {
      res.status(401).json({
        error: 'Unauthorized: missing or invalid ServiceDeck local auth token',
      });
    }
    return;
  }

  if (
    req.method === 'GET' &&
    (reqPath === '/' || reqPath === '/index.html') &&
    !origin &&
    secFetchSite !== 'cross-site'
  ) {
    res.setHeader(
      'Set-Cookie',
      `sd_token=${authToken}; HttpOnly; SameSite=Strict; Path=/`
    );
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
  }

  next();
});

app.use(express.json({ limit: '4mb' }));

const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const urlPath = (req.url || '').split('?')[0];
  if (urlPath !== '/ws') {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
    return;
  }

  if (!isAllowedHost(req.headers.host)) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
    return;
  }

  const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
  if (origin && !isAllowedOrigin(origin, activeListenPort)) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
    return;
  }

  const secFetchSite =
    typeof req.headers['sec-fetch-site'] === 'string'
      ? req.headers['sec-fetch-site'].toLowerCase()
      : undefined;
  if (secFetchSite === 'cross-site') {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
    return;
  }

  if (!hasValidAuth(req.headers, authToken)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req);
  });
});

function broadcast(msg: WsServerMessage) {
  const payload = JSON.stringify(msg);
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(payload);
    }
  }
}

const pm = new ProcessManager({
  onStatusChange: (runtime) => broadcast({ type: 'status', runtime }),
  onLogsBatch: (serviceId, entries) => broadcast({ type: 'logs', serviceId, entries }),
  onLogsCleared: (serviceId) => broadcast({ type: 'logs_cleared', serviceId }),
});

const scenarioRunner = new ScenarioRunner({
  pm,
  onRunUpdate: (run) => broadcast({ type: 'scenario_run', run }),
});

const groupScenarioRunner = new GroupScenarioRunner(pm, broadcast);
const authVault = new PlaywrightAuthVault();

wss.on('connection', (ws) => {
  const snapshot: WsServerMessage = {
    type: 'snapshot',
    runtimes: pm.getAllRuntimes(config.services),
  };
  ws.send(JSON.stringify(snapshot));
});

// Serialized commit-after-save transaction queue
let commitChain: Promise<unknown> = Promise.resolve();

function commitConfig<R>(mutate: (draft: AppConfig) => R): Promise<R> {
  const task = commitChain.then(async () => {
    if (configWarning !== null) {
      throw new HttpCommitError(
        409,
        '配置文件存在读取或解析异常，已禁止覆盖写入以防丢失原数据。请手动修复 config.json 后重启，或点击顶部「备份损坏文件并重置」。'
      );
    }
    const candidate = structuredClone(config);
    const result = mutate(candidate);
    try {
      await commitConfigSecretsWithSave(candidate, saveConfigSerialized, DATA_DIR, config);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new HttpCommitError(500, `保存配置失败: ${msg}`);
    }
    config = candidate;
    broadcast({ type: 'config_updated', config });
    return result;
  });
  commitChain = task.catch(() => {});
  return task;
}

function resetConfigAfterBackup(): Promise<{ fresh: AppConfig; backupPath: string | null }> {
  const task = commitChain.then(() => {
    const { config: fresh, backupPath } = backupCorruptedConfigAndReset();
    config = fresh;
    configWarning = null;
    broadcast({ type: 'config_updated', config });
    return { fresh, backupPath };
  });
  commitChain = task.catch(() => {});
  return task;
}

function sendCommitError(res: express.Response, err: unknown) {
  const status = err instanceof HttpCommitError ? err.statusCode : 500;
  res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
}

const mcpGateway = new McpGatewayManager(() => activeListenPort);

const mcpController = createMcpController({
  getConfig: () => config,
  commitConfig,
  pm,
  gateway: mcpGateway,
  getPort: () => activeListenPort,
  getAuthToken: () => authToken,
});

const updater = createUpdaterController({
  onTaskChange: (task) => broadcast({ type: 'app_update', task }),
});

// Register modular domain route handlers
const routeCtx: ServerRouteContext = {
  app,
  getConfig: () => config,
  getConfigWarning: () => configWarning,
  resetConfigAfterBackup,
  commitConfig,
  sendCommitError,
  broadcast,
  getListenPort: () => activeListenPort,
  authToken,
  pm,
  scenarioRunner,
  groupScenarioRunner,
  authVault,
  mcpGateway,
  mcpController,
  updater,
};

registerMcpAndUpdateRoutes(routeCtx);
registerServiceRoutes(routeCtx);
registerAiCliRoutes(routeCtx);
registerGroupRoutes(routeCtx);
registerSystemRoutes(routeCtx);

// --- Serve built frontend in production ---
const distDir = process.env.SERVICEDECK_DIST_DIR
  ? path.resolve(process.env.SERVICEDECK_DIST_DIR)
  : path.join(PROJECT_ROOT, 'dist');
if (fs.existsSync(distDir)) {
  app.use(express.static(distDir));
  app.get('/{*splat}', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/ws') || req.path === '/mcp') {
      next();
      return;
    }
    res.sendFile(path.join(distDir, 'index.html'));
  });
}

export interface StartedServer {
  port: number;
  authToken: string;
  shutdown: () => Promise<void>;
}

export function startServiceDeckServer(listenPort = PORT): Promise<StartedServer> {
  return new Promise((resolve, reject) => {
    const onListen = () => {
      server.removeListener('error', onError);
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : listenPort;
      activeListenPort = actualPort;
      writeInstanceInfo({
        pid: process.pid,
        port: actualPort,
        endpoint: `http://127.0.0.1:${actualPort}/mcp`,
        startedAt: Date.now(),
        engine: 'node',
        version: getAppVersion(),
      });
      console.log(`ServiceDeck server listening on http://127.0.0.1:${actualPort}`);
      resolve({
        port: actualPort,
        authToken,
        shutdown: async () => {
          mcpGateway.shutdownAll();
          await pm.stopAll();
          pm.dispose();
          clearInstanceInfoIfOwned(process.pid);
          await new Promise<void>((r) => server.close(() => r()));
        },
      });
    };

    const onError = (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE' && listenPort !== 0) {
        server.removeListener('error', onError);
        server.once('error', reject);
        server.listen(0, '127.0.0.1', onListen);
        return;
      }
      reject(err);
    };

    server.once('error', onError);
    server.listen(listenPort, '127.0.0.1', onListen);
  });
}

if (process.env.SERVICEDECK_EMBEDDED !== '1') {
  void startServiceDeckServer(PORT).then((started) => {
    const onExit = () => {
      console.log('\nStopping all managed services...');
      void started.shutdown().finally(() => process.exit(0));
    };
    process.on('SIGINT', onExit);
    process.on('SIGTERM', onExit);
  });
}
