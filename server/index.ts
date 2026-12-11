import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import type {
  AiCliConfig,
  AiCliProviderId,
  AppConfig,
  ConfigLoadWarning,
  EnvGroup,
  ServiceConfig,
  ServiceGroup,
  WsServerMessage,
} from '../shared/types.js';
import {
  DATA_DIR,
  PROJECT_ROOT,
  backupCorruptedConfigAndReset,
  clearInstanceInfoIfOwned,
  ensureDemoServicesInstalled,
  loadConfigDetailed,
  loadOrCreateAuthToken,
  saveConfigSerialized,
  writeInstanceInfo,
} from './storage.js';
import { ProcessManager } from './processManager.js';
import {
  cancelServiceSetup,
  inspectServiceDependencies,
  startServiceSetup,
} from './dependencyManager.js';
import { ScenarioRunner, suggestScenarioCommands } from './scenarioRunner.js';
import { GroupScenarioRunner, preflightGroupScenario } from './groupScenarioRunner.js';
import {
  PlaywrightAuthVault,
  deleteGroupAuthRole,
  listGroupAuthRoles,
} from './playwrightAuthVault.js';
import { resolveArtifactFilePath } from './browserRunner.js';
import { aiExploreBrowserPage } from './aiBrowserExplorer.js';
import {
  buildProjectScenarioAnalysisPrompt,
  buildServiceErrorDiagnosisPrompt,
  buildTestDataGenerationPrompt,
  detectInstalledAiClis,
  getEffectiveAiCliConfig,
  installAiCliProvider,
  invokeAiCli,
  parseProjectAnalysisOutput,
} from './aiCli.js';
import { resolveServiceEffectivePort, resolveServiceExecution } from './envResolver.js';
import { listWslDistros, resolveExistingWslDir, validateWslTarget, wslProjectPath } from './wsl.js';
import { commitConfigSecretsWithSave, configOwnsSecretRef, getSecret } from './secrets.js';
import {
  inspectProjectAsync,
  openNativeFolderDialog,
  scanWorkspaceDirectory,
} from './scanner.js';
import { killProcessTree, listListeningPorts } from './portManager.js';
import { createMcpController, builtinTools } from './mcp.js';
import { McpGatewayManager } from './mcpGateway.js';
import {
  injectGatewayToClient,
  listGatewayClients,
  normalizeMcpHubConfig,
  removeGatewayFromClient,
  scanHubServersFromClients,
} from './mcpHub.js';
import { searchOnlineMcpServers } from './mcpRegistrySearch.js';
import { createUpdaterController, getAppVersion } from './updater.js';
import {
  WorkspaceFileError,
  buildWorkspaceFileTree,
  readWorkspaceFile,
  writeWorkspaceFile,
} from './workspaceFiles.js';
import {
  DEFAULT_RUNTIME_STORAGE_DIR,
  RUNTIME_CATALOG,
  detectProjectRuntimeRequirement,
  discoverAllRuntimes,
  downloadAndInstallRuntime,
  getActiveDownloadTasks,
  inspectRuntimeDirectory,
  invalidateRuntimeCache,
} from './runtimeManager.js';

const PORT = Number(process.env.SERVICEDECK_PORT || process.env.LAUNCHER_PORT || 19527);
const app = express();

class HttpCommitError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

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

// --- Online Updater ---
app.get('/api/update/status', (_req, res) => {
  res.json(updater.getStatus());
});

app.get('/api/update/check', async (req, res) => {
  try {
    const force = req.query.force === 'true' || req.query.force === '1';
    const result = await updater.checkForUpdates(force);
    res.json(result);
  } catch (err: unknown) {
    res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/update/download', async (req, res) => {
  const useMirror = req.body?.useMirror === true;
  try {
    const task = await updater.startDownload(useMirror);
    res.json(task);
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/update/apply', (_req, res) => {
  try {
    const out = updater.applyUpdate();
    res.json(out);
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/update/open-folder', (_req, res) => {
  try {
    updater.openUpdatesFolder();
    res.json({ ok: true });
  } catch (err: unknown) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/mcp', (req, res) => void mcpController.handlePost(req, res));
app.get('/mcp', (_req, res) => {
  res.setHeader('Allow', 'POST, DELETE');
  res.status(405).send('Use POST /mcp for MCP Streamable HTTP JSON-RPC requests.');
});
app.delete('/mcp', (_req, res) => {
  res.status(200).end();
});
app.get('/api/mcp/status', (req, res) => mcpController.getStatus(req, res));
app.put('/api/mcp/config', (req, res) => void mcpController.updateConfig(req, res));

app.post('/api/secrets/reveal', (req, res) => {
  const secretRef = typeof req.body?.secretRef === 'string' ? req.body.secretRef.trim() : '';
  if (!secretRef || !secretRef.startsWith('sd-sec-')) {
    res.status(400).json({ error: '无效的密钥引用 ID' });
    return;
  }
  if (!configOwnsSecretRef(config, secretRef)) {
    res.status(404).json({ error: '未找到对应的密钥项' });
    return;
  }
  res.json({ value: getSecret(secretRef) ?? '' });
});

// --- Unified MCP Gateway Hub ---
function buildMcpGatewaySummary() {
  const servers = config.mcpHub?.servers || [];
  const statuses = mcpGateway.getStatuses(servers);
  const connectedServerCount = Object.values(statuses).filter((s) => s.state === 'connected').length;
  const upstreamToolCount = servers.reduce((count, server) => {
    const status = statuses[server.id];
    if (!server.enabled || status?.state !== 'connected') return count;
    return count + status.tools.filter(tool => !server.enabledTools || server.enabledTools.includes(tool.name)).length;
  }, 0);
  const enabledServerCount = servers.filter((s) => s.enabled).length;
  const callStats = mcpController.getCallStats();
  return {
    statuses,
    gateway: {
      enabled: config.mcp?.enabled !== false,
      endpoint: `http://127.0.0.1:${activeListenPort}/mcp`,
      authToken,
      builtinToolCount: builtinTools(config.mcp?.mode).length,
      upstreamToolCount,
      connectedServerCount,
      enabledServerCount,
      recentCallCount: callStats.count,
      lastCallAt: callStats.lastCallAt,
    },
  };
}

app.get('/api/mcp-hub', (_req, res) => {
  const hub = config.mcpHub || { servers: [] };
  const { gateway, statuses } = buildMcpGatewaySummary();
  const clients = listGatewayClients(gateway.endpoint, gateway.authToken, gateway.enabled);
  res.json({ hub, gateway, statuses, clients });
});

app.get('/api/mcp-hub/clients', (_req, res) => {
  const { gateway } = buildMcpGatewaySummary();
  const clients = listGatewayClients(gateway.endpoint, gateway.authToken, gateway.enabled);
  res.json({ clients, gateway });
});

app.post('/api/mcp-hub/clients/inject-all', (req, res) => {
  const { gateway } = buildMcpGatewaySummary();
  const onlyDetected = req.body?.onlyDetected !== false;
  const requestedIds: string[] = Array.isArray(req.body?.clientIds)
    ? req.body.clientIds.filter((x: unknown): x is string => typeof x === 'string')
    : [];
  const currentClients = listGatewayClients(gateway.endpoint, gateway.authToken, gateway.enabled);
  const targetIds =
    requestedIds.length > 0
      ? requestedIds
      : currentClients
          .filter((c) => (onlyDetected ? c.detected || c.installed : true))
          .map((c) => c.id);

  const results: Array<{
    clientId: string;
    clientName: string;
    ok: boolean;
    message?: string;
    error?: string;
  }> = [];
  let injectedCount = 0;
  let failedCount = 0;

  for (const cid of targetIds) {
    const out = injectGatewayToClient(cid, gateway.endpoint, gateway.authToken, gateway.enabled);
    if (out.ok) {
      injectedCount++;
      results.push({
        clientId: cid,
        clientName: out.client?.name || cid,
        ok: true,
        message: out.message,
      });
    } else {
      failedCount++;
      results.push({
        clientId: cid,
        clientName: cid,
        ok: false,
        error: out.error,
      });
    }
  }

  const clients = listGatewayClients(gateway.endpoint, gateway.authToken, gateway.enabled);
  res.json({
    ok: failedCount === 0,
    injectedCount,
    failedCount,
    results,
    clients,
  });
});

app.post('/api/mcp-hub/clients/:id/inject', (req, res) => {
  const clientId = String(req.params.id || '').trim();
  const { gateway } = buildMcpGatewaySummary();
  const out = injectGatewayToClient(clientId, gateway.endpoint, gateway.authToken, gateway.enabled);
  if (!out.ok || !out.client) {
    res.status(400).json({ error: out.error || '注入失败' });
    return;
  }
  const clients = listGatewayClients(gateway.endpoint, gateway.authToken, gateway.enabled);
  res.json({
    ok: true,
    client: out.client,
    clients,
    message: out.message || `已注入 ${out.client.name}`,
  });
});

app.delete('/api/mcp-hub/clients/:id/inject', (req, res) => {
  const clientId = String(req.params.id || '').trim();
  const { gateway } = buildMcpGatewaySummary();
  const out = removeGatewayFromClient(clientId, gateway.endpoint, gateway.authToken, gateway.enabled);
  if (!out.ok || !out.client) {
    res.status(400).json({ error: out.error || '移除失败' });
    return;
  }
  const clients = listGatewayClients(gateway.endpoint, gateway.authToken, gateway.enabled);
  res.json({
    ok: true,
    client: out.client,
    clients,
    message: out.message || `已从 ${out.client.name} 移除`,
  });
});

app.post('/api/mcp-hub/gateway/ping', async (_req, res) => {
  const { gateway } = buildMcpGatewaySummary();
  const started = Date.now();
  const checkedAt = started;
  try {
    const initResp = await fetch(gateway.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${gateway.authToken}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'servicedeck-self-probe', version: getAppVersion() },
        },
      }),
      signal: AbortSignal.timeout(8000),
    });
    const initText = await initResp.text();
    if (!initResp.ok) {
      let errMsg = `HTTP ${initResp.status}`;
      try {
        const parsed = JSON.parse(initText) as { error?: { message?: string } };
        if (parsed?.error?.message) errMsg = parsed.error.message;
      } catch {
        if (initText.trim()) errMsg = `HTTP ${initResp.status}: ${initText.slice(0, 180)}`;
      }
      res.json({
        ok: false,
        endpoint: gateway.endpoint,
        statusCode: initResp.status,
        latencyMs: Date.now() - started,
        error: errMsg,
        checkedAt,
      });
      return;
    }

    let serverVersion: string | undefined;
    try {
      const parsed = JSON.parse(initText) as {
        result?: { serverInfo?: { version?: string } };
      };
      serverVersion = parsed?.result?.serverInfo?.version;
    } catch {
      // ignore
    }

    const sessionId = initResp.headers.get('mcp-session-id');
    const listHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${gateway.authToken}`,
    };
    if (sessionId) listHeaders['Mcp-Session-Id'] = sessionId;

    let totalTools: number | undefined;
    try {
      const listResp = await fetch(gateway.endpoint, {
        method: 'POST',
        headers: listHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/list',
          params: {},
        }),
        signal: AbortSignal.timeout(12000),
      });
      if (listResp.ok) {
        const listJson = (await listResp.json().catch(() => null)) as {
          result?: { tools?: unknown[] };
        } | null;
        if (Array.isArray(listJson?.result?.tools)) {
          totalTools = listJson.result.tools.length;
        }
      }
    } catch {
      // Non-fatal: initialize already succeeded
    }

    res.json({
      ok: true,
      endpoint: gateway.endpoint,
      statusCode: initResp.status,
      latencyMs: Date.now() - started,
      serverVersion,
      totalTools,
      checkedAt,
    });
  } catch (err: unknown) {
    res.json({
      ok: false,
      endpoint: gateway.endpoint,
      latencyMs: Date.now() - started,
      error: err instanceof Error ? err.message : String(err),
      checkedAt,
    });
  }
});

app.put('/api/mcp-hub', async (req, res) => {
  try {
    const normalized = normalizeMcpHubConfig(req.body || {});
    const savedHub = await commitConfig((draft) => {
      draft.mcpHub = normalized;
      return normalized;
    });
    const { gateway, statuses } = buildMcpGatewaySummary();
    res.json({ hub: savedHub, gateway, statuses });
  } catch (err) {
    sendCommitError(res, err);
  }
});

app.post('/api/mcp-hub/import', async (req, res) => {
  try {
    const clientIds = Array.isArray(req.body?.clientIds)
      ? req.body.clientIds.filter((x: unknown): x is string => typeof x === 'string')
      : undefined;
    const discovered = scanHubServersFromClients(clientIds);
    const result = await commitConfig((draft) => {
      const hub = normalizeMcpHubConfig(draft.mcpHub || { servers: [] });
      const existingLower = new Set(hub.servers.map((s) => s.name.trim().toLowerCase()));
      let importedCount = 0;
      let skippedCount = 0;
      const now = Date.now();
      for (const { sourceClient, server } of discovered) {
        const lower = server.name.trim().toLowerCase();
        if (!lower || lower === 'servicedeck' || existingLower.has(lower)) {
          skippedCount++;
          continue;
        }
        existingLower.add(lower);
        hub.servers.push({
          ...server,
          id: `mcp-imp-${now}-${importedCount}`,
          description: server.description || `从 ${sourceClient} 导入`,
          updatedAt: now,
        });
        importedCount++;
      }
      draft.mcpHub = hub;
      return { importedCount, skippedCount, hub };
    });
    const { gateway, statuses } = buildMcpGatewaySummary();
    res.json({
      ok: true,
      importedCount: result.importedCount,
      skippedCount: result.skippedCount,
      hub: result.hub,
      gateway,
      statuses,
    });
  } catch (err) {
    sendCommitError(res, err);
  }
});

app.post('/api/mcp-hub/servers/:id/test', async (req, res) => {
  const id = String(req.params.id || '');
  const hub = config.mcpHub || { servers: [] };
  const srv = hub.servers.find((s) => s.id === id);
  if (!srv) {
    res.status(404).json({ error: '未找到对应的 MCP Server' });
    return;
  }
  const status = await mcpGateway.refreshServer(srv, true);
  const { gateway } = buildMcpGatewaySummary();
  res.json({
    ok: status.state === 'connected',
    status,
    gateway,
  });
});

app.post('/api/mcp-hub/refresh', async (_req, res) => {
  const hub = config.mcpHub || { servers: [] };
  await mcpGateway.refreshAll(hub.servers, true);
  const { gateway, statuses } = buildMcpGatewaySummary();
  res.json({
    ok: true,
    gateway,
    statuses,
  });
});

app.get('/api/mcp-hub/search', async (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q : '';
  const rawSource = typeof req.query.source === 'string' ? req.query.source : 'all';
  const source: 'all' | 'registry' | 'npm' =
    rawSource === 'registry' || rawSource === 'npm' ? rawSource : 'all';
  const out = await searchOnlineMcpServers(q, source);
  res.json(out);
});

// --- Health & Bootstrap ---
app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    app: 'servicedeck',
    pid: process.pid,
    port: activeListenPort,
    engine: 'node',
    version: getAppVersion(),
  });
});

app.get('/api/bootstrap', (_req, res) => {
  res.json({
    config,
    runtimes: pm.getAllRuntimes(config.services),
    configWarning,
  });
});

app.post('/api/config/reset-after-backup', async (_req, res) => {
  const task = commitChain.then(() => {
    const { config: fresh, backupPath } = backupCorruptedConfigAndReset();
    config = fresh;
    configWarning = null;
    broadcast({ type: 'config_updated', config });
    return { fresh, backupPath };
  });
  commitChain = task.catch(() => {});
  try {
    const { fresh, backupPath } = await task;
    res.json({
      config: fresh,
      runtimes: pm.getAllRuntimes(fresh.services),
      backupPath,
      configWarning: null,
    });
  } catch (err: unknown) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// --- Demo Setup ---
app.post('/api/demo/install', async (_req, res) => {
  try {
    await commitConfig((draft) => {
      const updated = ensureDemoServicesInstalled(draft);
      Object.assign(draft, updated);
    });
    res.json({ config, runtimes: pm.getAllRuntimes(config.services) });
  } catch (err) {
    sendCommitError(res, err);
  }
});

// --- Services CRUD ---
app.get('/api/wsl/distributions', async (_req, res) => {
  try {
    res.json({ distros: await listWslDistros() });
  } catch (err) {
    res.status(503).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/services', async (req, res) => {
  const body = req.body as Partial<ServiceConfig>;
  if (!body.name || !body.cwd || !body.command) {
    res.status(400).json({ error: '服务名称、工作目录和启动命令不能为空' });
    return;
  }
  const now = Date.now();
  if (body.wslDistro != null) {
    try {
      validateWslTarget(body.wslDistro, body.cwd.trim());
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
      return;
    }
  }
  const svc: ServiceConfig = {
    id: body.id || `svc-${now}-${Math.random().toString(36).slice(2, 7)}`,
    name: body.name.trim(),
    type: body.type || 'custom',
    category: body.category?.trim() || undefined,
    cwd: body.cwd.trim(),
    wslDistro: body.wslDistro ?? undefined,
    command: body.command.trim(),
    args: body.args?.trim() || undefined,
    port: body.port ? Number(body.port) : undefined,
    springBuildTool: body.springBuildTool,
    jvmArgs: body.jvmArgs?.trim() || undefined,
    springConfigFiles: body.springConfigFiles || [],
    discoveredEnvFiles: body.discoveredEnvFiles || [],
    envGroupIds: body.envGroupIds || [],
    vars: body.vars || [],
    presets: body.presets || [],
    activePresetId: body.activePresetId || body.presets?.[0]?.id,
    readyPattern: body.readyPattern?.trim() || undefined,
    requiredRuntime:
      body.requiredRuntime ||
      (body.wslDistro ? undefined : detectProjectRuntimeRequirement(body.cwd.trim(), body.type || 'custom')),
    javaRuntimeId: body.javaRuntimeId,
    nodeRuntimeId: body.nodeRuntimeId,
    mavenRuntimeId: body.mavenRuntimeId,
    gradleRuntimeId: body.gradleRuntimeId,
    setupCommand: body.setupCommand?.trim() || undefined,
    autoSetupOnMissing: body.autoSetupOnMissing === true ? true : undefined,
    scenarios: body.scenarios || [],
    createdAt: now,
    updatedAt: now,
  };
  try {
    await commitConfig((draft) => {
      draft.services.push(svc);
    });
    res.json(svc);
  } catch (err) {
    sendCommitError(res, err);
  }
});

app.post('/api/services/batch-import', async (req, res) => {
  const items = (req.body?.services || []) as Partial<ServiceConfig>[];
  const now = Date.now();
  try {
    const created = await commitConfig((draft) => {
      const list: ServiceConfig[] = [];
      for (const body of items) {
        if (!body.name || !body.cwd || !body.command) continue;
        if (body.wslDistro != null) {
          try {
            validateWslTarget(body.wslDistro, body.cwd.trim());
          } catch {
            continue;
          }
        }
        const svc: ServiceConfig = {
          id: `svc-${now}-${Math.random().toString(36).slice(2, 8)}`,
          name: body.name.trim(),
          type: body.type || 'custom',
          category: body.category?.trim() || undefined,
          cwd: body.cwd.trim(),
          wslDistro: body.wslDistro ?? undefined,
          command: body.command.trim(),
          args: body.args?.trim() || undefined,
          port: body.port ? Number(body.port) : undefined,
          springBuildTool: body.springBuildTool,
          jvmArgs: body.jvmArgs?.trim() || undefined,
          springConfigFiles: body.springConfigFiles || [],
          discoveredEnvFiles: body.discoveredEnvFiles || [],
          envGroupIds: body.envGroupIds || [],
          vars: body.vars || [],
          presets: body.presets || [],
          activePresetId: body.activePresetId || body.presets?.[0]?.id,
          readyPattern: body.readyPattern?.trim() || undefined,
          requiredRuntime:
            body.requiredRuntime ||
            (body.wslDistro ? undefined : detectProjectRuntimeRequirement(body.cwd.trim(), body.type || 'custom')),
          javaRuntimeId: body.javaRuntimeId,
          nodeRuntimeId: body.nodeRuntimeId,
          mavenRuntimeId: body.mavenRuntimeId,
          gradleRuntimeId: body.gradleRuntimeId,
          setupCommand: body.setupCommand?.trim() || undefined,
          autoSetupOnMissing: body.autoSetupOnMissing === true ? true : undefined,
          scenarios: body.scenarios || [],
          createdAt: now,
          updatedAt: now,
        };
        draft.services.push(svc);
        list.push(svc);
      }
      return list;
    });
    res.json({ created, config });
  } catch (err) {
    sendCommitError(res, err);
  }
});

app.put('/api/services/:id', async (req, res) => {
  const id = req.params.id;
  const patch = req.body as Partial<ServiceConfig>;
  try {
    const updated = await commitConfig((draft) => {
      const idx = draft.services.findIndex((s) => s.id === id);
      if (idx === -1) throw new HttpCommitError(404, '未找到对应服务');
      const existing = draft.services[idx];
      const next: ServiceConfig = {
        ...existing,
        ...patch,
        id: existing.id,
        updatedAt: Date.now(),
      };
      // Normalize explicit null clears (e.g. switching runtime back to "auto") to undefined
      const nullableKeys: Array<keyof ServiceConfig> = [
        'javaRuntimeId',
        'nodeRuntimeId',
        'mavenRuntimeId',
        'gradleRuntimeId',
        'activePresetId',
        'args',
        'jvmArgs',
        'readyPattern',
        'category',
        'setupCommand',
        'wslDistro',
      ];
      for (const k of nullableKeys) {
        if ((next as unknown as Record<string, unknown>)[k] === null) {
          delete (next as unknown as Record<string, unknown>)[k];
        }
      }
      if (next.wslDistro !== undefined) {
        try {
          validateWslTarget(next.wslDistro, next.cwd);
        } catch (err) {
          throw new HttpCommitError(400, (err as Error).message);
        }
      }
      draft.services[idx] = next;
      return next;
    });
    res.json(updated);
  } catch (err) {
    sendCommitError(res, err);
  }
});

app.delete('/api/services/:id', async (req, res) => {
  const id = req.params.id;
  try {
    await pm.stopService(id);
  } catch (err: unknown) {
    res.status(500).json({
      error: `停止服务失败，已取消删除: ${err instanceof Error ? err.message : String(err)}`,
    });
    return;
  }
  try {
    await commitConfig((draft) => {
      draft.services = draft.services.filter((s) => s.id !== id);
      for (const g of draft.groups) {
        g.items = g.items.filter((it) => it.serviceId !== id);
      }
    });
    res.json({ ok: true });
  } catch (err) {
    sendCommitError(res, err);
  }
});

// --- Env Preview ---
app.post('/api/services/:id/preview-env', async (req, res) => {
  const svc = config.services.find((s) => s.id === req.params.id);
  if (!svc) {
    res.status(404).json({ error: '未找到服务' });
    return;
  }
  const { presetId, presetName } = req.body || {};
  const allRuntimes = svc.wslDistro ? [] : await discoverAllRuntimes(config);
  const { preview } = resolveServiceExecution(svc, config, presetId, presetName, allRuntimes);
  res.json(preview);
});

app.post('/api/services/:id/detect-runtime', async (req, res) => {
  const id = req.params.id;
  try {
    const out = await commitConfig((draft) => {
      const idx = draft.services.findIndex((s) => s.id === id);
      if (idx === -1) throw new HttpCommitError(404, '未找到服务');
      const svc = draft.services[idx];
      const reqInfo = svc.wslDistro ? undefined : detectProjectRuntimeRequirement(svc.cwd, svc.type);
      draft.services[idx] = { ...svc, requiredRuntime: reqInfo, updatedAt: Date.now() };
      return { service: draft.services[idx], requiredRuntime: reqInfo };
    });
    res.json(out);
  } catch (err) {
    sendCommitError(res, err);
  }
});

app.post('/api/services/:id/refresh-envs', async (req, res) => {
  const id = req.params.id;
  const currentSvc = config.services.find((s) => s.id === id);
  if (!currentSvc) {
    res.status(404).json({ error: '未找到服务' });
    return;
  }
  const presetColors = ['#57965C', '#E5C07B', '#F75464', '#3574F0', '#C77DBB', '#2AACB8'];
  try {
    let dir = currentSvc.cwd;
    if (currentSvc.wslDistro) {
      const resolved = await resolveExistingWslDir(currentSvc.wslDistro, currentSvc.cwd);
      if (!resolved) throw new HttpCommitError(400, '无法读取 WSL 项目目录，请确认发行版和路径');
      dir = resolved;
    }
    const { springProfiles, envFiles, port } = await inspectProjectAsync(
      dir,
      currentSvc.command,
      Boolean(currentSvc.wslDistro),
      false,
    );
    const out = await commitConfig((draft) => {
      const idx = draft.services.findIndex((s) => s.id === id);
      if (idx === -1) throw new HttpCommitError(404, '未找到服务');
      const svc = draft.services[idx];
      if (svc.cwd !== currentSvc.cwd || svc.wslDistro !== currentSvc.wslDistro) {
        throw new HttpCommitError(400, '项目目录已更改，请重新扫描');
      }
      const existingNames = new Set(svc.presets.map((p) => p.name.toLowerCase()));
      const existingProfiles = new Set(
        svc.presets
          .map((p) => p.springProfile?.trim().toLowerCase())
          .filter((x): x is string => Boolean(x))
      );
      const addedNames: string[] = [];
      const now = Date.now();
      const nextPresets = [...svc.presets];

      const addEnvFilePresets = () => {
        for (const ef of envFiles) {
          const cleanName = ef === '.env' ? 'default' : ef.replace(/^\.env\./, '');
          if (!cleanName || existingNames.has(cleanName.toLowerCase())) continue;
          existingNames.add(cleanName.toLowerCase());
          const files =
            ef === '.env'
              ? ['.env']
              : envFiles.includes('.env')
                ? ['.env', ef]
                : [ef];
          nextPresets.push({
            id: `preset-${now}-${addedNames.length}-${Math.random().toString(36).slice(2, 6)}`,
            name: cleanName,
            color: presetColors[nextPresets.length % presetColors.length],
            envFiles: files,
            vars: [],
          });
          addedNames.push(cleanName);
        }
      };

      if (svc.type === 'spring') {
        for (const prof of springProfiles) {
          const key = prof.toLowerCase();
          if (existingNames.has(key) || existingProfiles.has(key)) continue;
          existingNames.add(key);
          existingProfiles.add(key);
          nextPresets.push({
            id: `preset-${now}-${addedNames.length}-${Math.random().toString(36).slice(2, 6)}`,
            name: prof,
            color: presetColors[nextPresets.length % presetColors.length],
            springProfile: prof,
            envFiles: [],
            vars: [],
          });
          addedNames.push(prof);
        }
        if (springProfiles.length === 0 && envFiles.length > 0) {
          addEnvFilePresets();
        }
      } else {
        addEnvFilePresets();
      }

      const validActive =
        svc.activePresetId && nextPresets.some((p) => p.id === svc.activePresetId)
          ? svc.activePresetId
          : nextPresets[0]?.id;

      const updated: ServiceConfig = {
        ...svc,
        discoveredEnvFiles: envFiles,
        presets: nextPresets,
        activePresetId: validActive,
        port: svc.port ?? port,
        updatedAt: now,
      };
      draft.services[idx] = updated;
      return {
        service: updated,
        addedNames,
        totalPresets: nextPresets.length,
        springProfiles,
        envFiles,
      };
    });
    res.json(out);
  } catch (err) {
    sendCommitError(res, err);
  }
});

// --- Service Runtime Actions ---
app.post('/api/services/:id/start', async (req, res) => {
  const id = req.params.id;
  const svc = config.services.find((s) => s.id === id);
  if (!svc) {
    res.status(404).json({ error: '未找到服务' });
    return;
  }
  try {
    const { presetId, presetName, clearPreviousLogs } = req.body || {};
    if (
      presetId &&
      svc.presets.some((p) => p.id === presetId) &&
      svc.activePresetId !== presetId
    ) {
      await commitConfig((draft) => {
        const s = draft.services.find((item) => item.id === id);
        if (s) s.activePresetId = presetId;
      });
    }
    const freshSvc = config.services.find((s) => s.id === id) || svc;
    if (freshSvc.autoSetupOnMissing) {
      const dep = inspectServiceDependencies(freshSvc);
      if (dep.status === 'missing' && dep.effectiveCommand) {
        await startServiceSetup(pm, freshSvc, config, {
          startAfter: true,
          presetId,
          presetName,
          clearPreviousLogs: Boolean(clearPreviousLogs),
          reasonLabel: '检测到缺少依赖，启动前自动准备环境',
        });
        res.json(pm.getRuntime(freshSvc.id));
        return;
      }
    }
    const rt = await pm.startService(freshSvc, config, {
      presetId,
      presetName,
      clearPreviousLogs,
    });
    res.json(rt);
  } catch (err: unknown) {
    sendCommitError(res, err);
  }
});

app.get('/api/services/:id/deps', (req, res) => {
  const svc = config.services.find((s) => s.id === req.params.id);
  if (!svc) {
    res.status(404).json({ error: '未找到服务' });
    return;
  }
  res.json(inspectServiceDependencies(svc));
});

app.post('/api/services/:id/setup', async (req, res) => {
  const svc = config.services.find((s) => s.id === req.params.id);
  if (!svc) {
    res.status(404).json({ error: '未找到服务' });
    return;
  }
  try {
    const { command, startAfter, presetId, presetName, clearPreviousLogs } = req.body || {};
    const out = await startServiceSetup(pm, svc, config, {
      command: typeof command === 'string' ? command : undefined,
      startAfter: Boolean(startAfter),
      presetId: typeof presetId === 'string' ? presetId : undefined,
      presetName: typeof presetName === 'string' ? presetName : undefined,
      clearPreviousLogs: Boolean(clearPreviousLogs),
    });
    res.json({ ...out, runtime: pm.getRuntime(svc.id) });
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.put('/api/settings/npm-registry', async (req, res) => {
  const raw = req.body?.npmRegistry;
  const cleaned = typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
  try {
    await commitConfig((draft) => {
      draft.npmRegistry = cleaned;
    });
    res.json({ npmRegistry: cleaned ?? null });
  } catch (err) {
    sendCommitError(res, err);
  }
});

app.post('/api/services/:id/stop', async (req, res) => {
  try {
    await cancelServiceSetup(req.params.id);
    const rt = await pm.stopService(req.params.id);
    res.json(rt);
  } catch (err: unknown) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/services/:id/restart', async (req, res) => {
  const id = req.params.id;
  const svc = config.services.find((s) => s.id === id);
  if (!svc) {
    res.status(404).json({ error: '未找到服务' });
    return;
  }
  try {
    const { presetId, presetName } = req.body || {};
    if (
      presetId &&
      svc.presets.some((p) => p.id === presetId) &&
      svc.activePresetId !== presetId
    ) {
      await commitConfig((draft) => {
        const s = draft.services.find((item) => item.id === id);
        if (s) s.activePresetId = presetId;
      });
    }
    const freshSvc = config.services.find((s) => s.id === id) || svc;
    const rt = await pm.restartService(freshSvc, config, { presetId, presetName });
    res.json(rt);
  } catch (err: unknown) {
    sendCommitError(res, err);
  }
});

app.post('/api/services/:id/stdin', (req, res) => {
  const text = String(req.body?.input ?? '');
  const ok = pm.sendInput(req.params.id, text);
  if (!ok) {
    res.status(400).json({ error: '服务未运行或不支持标准输入' });
    return;
  }
  res.json({ ok: true });
});

// --- Logs ---
app.get('/api/services/:id/logs', (req, res) => {
  const limit = req.query.limit ? Number(req.query.limit) : undefined;
  const afterId = req.query.afterId ? Number(req.query.afterId) : undefined;
  if (afterId && Number.isFinite(afterId) && afterId > 0) {
    res.json(pm.getLogsSince(req.params.id, { limit, afterId }));
    return;
  }
  res.json({ entries: pm.getLogs(req.params.id, limit), reset: false });
});

app.post('/api/services/:id/logs/clear', (req, res) => {
  pm.clearLogs(req.params.id);
  res.json({ ok: true });
});

// --- Service Workspace File Explorer & Editor ---
app.get('/api/services/:id/files/tree', (req, res) => {
  const svc = config.services.find((s) => s.id === req.params.id);
  if (!svc) {
    res.status(404).json({ error: '未找到服务' });
    return;
  }
  try {
    const includeIgnored = req.query.includeIgnored === 'true' || req.query.includeIgnored === '1';
    res.json(buildWorkspaceFileTree(svc.cwd, includeIgnored));
  } catch (err: unknown) {
    if (err instanceof WorkspaceFileError) {
      res.status(err.statusCode).json({ error: err.message });
      return;
    }
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/services/:id/files/content', (req, res) => {
  const svc = config.services.find((s) => s.id === req.params.id);
  if (!svc) {
    res.status(404).json({ error: '未找到服务' });
    return;
  }
  try {
    const relPath = typeof req.query.path === 'string' ? req.query.path : '';
    res.json(readWorkspaceFile(svc.cwd, relPath));
  } catch (err: unknown) {
    if (err instanceof WorkspaceFileError) {
      res.status(err.statusCode).json({ error: err.message });
      return;
    }
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.put('/api/services/:id/files/content', (req, res) => {
  const svc = config.services.find((s) => s.id === req.params.id);
  if (!svc) {
    res.status(404).json({ error: '未找到服务' });
    return;
  }
  try {
    const relPath = typeof req.body?.path === 'string' ? req.body.path : '';
    const content = typeof req.body?.content === 'string' ? req.body.content : '';
    const createIfMissing = req.body?.createIfMissing === true;
    res.json(writeWorkspaceFile(svc.cwd, relPath, content, createIfMissing));
  } catch (err: unknown) {
    if (err instanceof WorkspaceFileError) {
      res.status(err.statusCode).json({ error: err.message });
      return;
    }
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// --- Service Scenario Testing ---
app.get('/api/services/:id/scenarios/runs', (req, res) => {
  const svc = config.services.find((s) => s.id === req.params.id);
  if (!svc) {
    res.status(404).json({ error: '未找到服务' });
    return;
  }
  res.json({ runs: scenarioRunner.getRuns(svc.id) });
});

app.get('/api/services/:id/scenarios/suggestions', (req, res) => {
  const svc = config.services.find((s) => s.id === req.params.id);
  if (!svc) {
    res.status(404).json({ error: '未找到服务' });
    return;
  }
  res.json({ commands: suggestScenarioCommands(svc) });
});

app.post('/api/services/:id/scenarios/:scenarioId/run', (req, res) => {
  const svc = config.services.find((s) => s.id === req.params.id);
  if (!svc) {
    res.status(404).json({ error: '未找到服务' });
    return;
  }
  const scenario = (svc.scenarios || []).find((sc) => sc.id === req.params.scenarioId);
  if (!scenario) {
    res.status(404).json({ error: '未找到对应测试场景' });
    return;
  }
  const presetId = typeof req.body?.presetId === 'string' ? req.body.presetId.trim() || undefined : undefined;
  const run = scenarioRunner.startRun(svc, config, scenario, presetId);
  res.json({ run });
});

app.post('/api/services/:id/scenarios/runs/:runId/cancel', (req, res) => {
  const ok = scenarioRunner.cancelRun(req.params.runId);
  res.json({ ok });
});

app.get('/api/scenarios/artifacts/:runId/:file', (req, res) => {
  const fullPath = resolveArtifactFilePath(req.params.runId, req.params.file);
  if (!fullPath) {
    res.status(404).json({ error: '未找到截图产物' });
    return;
  }
  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.sendFile(fullPath);
});

// --- AI CLI Settings & Scenario Assistant ---
app.get('/api/ai-cli/status', async (_req, res) => {
  const detected = await detectInstalledAiClis();
  res.json({
    config: getEffectiveAiCliConfig(config),
    detected,
  });
});

app.put('/api/ai-cli/config', async (req, res) => {
  const body = (req.body || {}) as Partial<AiCliConfig>;
  const validProviders: AiCliProviderId[] = ['claude', 'codex', 'gemini', 'opencode', 'qoder', 'custom'];
  const provider: AiCliProviderId = validProviders.includes(body.provider as AiCliProviderId)
    ? (body.provider as AiCliProviderId)
    : 'claude';
  const nextCfg: AiCliConfig = {
    provider,
    command: typeof body.command === 'string' && body.command.trim() ? body.command.trim() : undefined,
    extraArgs:
      typeof body.extraArgs === 'string' && body.extraArgs.trim() ? body.extraArgs.trim() : undefined,
    customArgsTemplate:
      typeof body.customArgsTemplate === 'string' && body.customArgsTemplate.trim()
        ? body.customArgsTemplate.trim()
        : undefined,
    timeoutSec:
      typeof body.timeoutSec === 'number' && Number.isFinite(body.timeoutSec) && body.timeoutSec >= 10
        ? Math.min(900, Math.round(body.timeoutSec))
        : 180,
  };
  try {
    await commitConfig((draft) => {
      draft.aiCli = nextCfg;
    });
    res.json({ config: nextCfg });
  } catch (err) {
    sendCommitError(res, err);
  }
});

app.post('/api/ai-cli/test', async (req, res) => {
  const body = (req.body || {}) as Partial<AiCliConfig>;
  const base = getEffectiveAiCliConfig(config);
  const testCfg: AiCliConfig = {
    provider: body.provider || base.provider,
    command: body.command !== undefined ? body.command || undefined : base.command,
    extraArgs: body.extraArgs !== undefined ? body.extraArgs || undefined : base.extraArgs,
    customArgsTemplate:
      body.customArgsTemplate !== undefined
        ? body.customArgsTemplate || undefined
        : base.customArgsTemplate,
    timeoutSec: 45,
  };
  const result = await invokeAiCli({
    aiCfg: testCfg,
    prompt: 'Reply with OK only.',
    cwd: PROJECT_ROOT,
    timeoutMs: 45_000,
  });
  res.json(result);
});

app.post('/api/ai-cli/install', async (req, res) => {
  const validProviders: AiCliProviderId[] = ['claude', 'codex', 'gemini', 'opencode', 'qoder'];
  const provider = String(req.body?.provider || '').trim() as AiCliProviderId;
  if (!validProviders.includes(provider)) {
    res.status(400).json({ error: '不支持一键安装该 AI CLI' });
    return;
  }
  const result = await installAiCliProvider(provider, config);
  res.status(result.ok ? 200 : 500).json(result);
});

app.post('/api/services/:id/diagnose-ai', async (req, res) => {
  const svc = config.services.find((s) => s.id === req.params.id);
  if (!svc) {
    res.status(404).json({ error: '未找到服务' });
    return;
  }
  const providerOverride = req.body?.provider as AiCliProviderId | undefined;
  const diagnosisText =
    typeof req.body?.diagnosisText === 'string' ? req.body.diagnosisText : undefined;
  const aiCfg = getEffectiveAiCliConfig(config, providerOverride);
  const logs = pm.getLogs(svc.id, 60);
  const prompt = buildServiceErrorDiagnosisPrompt(svc, logs, diagnosisText);

  const allRuntimes = await discoverAllRuntimes(config);
  const { spawnEnv } = resolveServiceExecution(svc, config, undefined, undefined, allRuntimes);
  const result = await invokeAiCli({
    aiCfg,
    prompt,
    cwd: svc.cwd,
    env: spawnEnv,
    timeoutMs: 90_000,
  });
  res.status(result.ok ? 200 : 500).json(result);
});

app.post('/api/services/:id/scenarios/ai-analyze', async (req, res) => {
  const svc = config.services.find((s) => s.id === req.params.id);
  if (!svc) {
    res.status(404).json({ error: '未找到服务' });
    return;
  }
  const focus = typeof req.body?.focus === 'string' ? req.body.focus : undefined;
  const providerOverride = req.body?.provider as AiCliProviderId | undefined;
  const aiCfg = getEffectiveAiCliConfig(config, providerOverride);
  const suggestions = suggestScenarioCommands(svc);
  const prompt = buildProjectScenarioAnalysisPrompt(svc, suggestions, focus);

  const allRuntimes = await discoverAllRuntimes(config);
  const { preview, spawnEnv } = resolveServiceExecution(svc, config, undefined, undefined, allRuntimes);
  const liveRt = pm.getRuntime(svc.id);
  const activePort = liveRt.detectedPort ?? preview.port ?? svc.port;
  const env: NodeJS.ProcessEnv = {
    ...spawnEnv,
    SERVICEDECK_SERVICE_NAME: svc.name,
    SERVICEDECK_PRESET_NAME: preview.presetName || '',
    ...(activePort
      ? {
          SERVICEDECK_SERVICE_PORT: String(activePort),
          SERVICEDECK_SERVICE_URL: `http://127.0.0.1:${activePort}`,
        }
      : {}),
  };

  const result = await invokeAiCli({
    aiCfg,
    prompt,
    cwd: svc.cwd,
    env,
  });
  if (!result.ok) {
    res.status(500).json({
      error: result.error || 'AI CLI 分析失败',
      rawOutput: result.output,
      cliUsed: result.cliUsed,
      command: result.command,
      durationMs: result.durationMs,
    });
    return;
  }

  const parsed = parseProjectAnalysisOutput(result.output);
  res.json({
    summary: parsed.summary,
    scenarios: parsed.scenarios,
    rawOutput: result.output,
    cliUsed: result.cliUsed,
    command: result.command,
    durationMs: result.durationMs,
  });
});

app.post('/api/services/:id/scenarios/ai-testdata', async (req, res) => {
  const svc = config.services.find((s) => s.id === req.params.id);
  if (!svc) {
    res.status(404).json({ error: '未找到服务' });
    return;
  }
  const userPrompt = String(req.body?.prompt || '').trim();
  if (!userPrompt) {
    res.status(400).json({ error: '请输入要创建的测试数据说明' });
    return;
  }
  const providerOverride = req.body?.provider as AiCliProviderId | undefined;
  const aiCfg = getEffectiveAiCliConfig(config, providerOverride);

  const allRuntimes = await discoverAllRuntimes(config);
  const { preview, spawnEnv } = resolveServiceExecution(svc, config, undefined, undefined, allRuntimes);
  const liveRt = pm.getRuntime(svc.id);
  const activePort = liveRt.detectedPort ?? preview.port ?? svc.port;
  const env: NodeJS.ProcessEnv = {
    ...spawnEnv,
    SERVICEDECK_SERVICE_NAME: svc.name,
    SERVICEDECK_PRESET_NAME: preview.presetName || '',
    ...(activePort
      ? {
          SERVICEDECK_SERVICE_PORT: String(activePort),
          SERVICEDECK_SERVICE_URL: `http://127.0.0.1:${activePort}`,
        }
      : {}),
  };

  const prompt = buildTestDataGenerationPrompt(svc, userPrompt, activePort, preview.presetName);
  const result = await invokeAiCli({
    aiCfg,
    prompt,
    cwd: svc.cwd,
    env,
  });
  res.json(result);
});

app.post('/api/services/:id/scenarios/ai-explore', async (req, res) => {
  const svc = config.services.find((s) => s.id === req.params.id);
  if (!svc) {
    res.status(404).json({ error: '未找到服务' });
    return;
  }
  const goal = String(req.body?.goal || '').trim();
  if (!goal) {
    res.status(400).json({ error: '请输入自然语言页面测试目标' });
    return;
  }
  const result = await aiExploreBrowserPage(pm, svc, config, {
    goal,
    startUrl: typeof req.body?.startUrl === 'string' ? req.body.startUrl : undefined,
    provider: req.body?.provider as AiCliProviderId | undefined,
    headed: Boolean(req.body?.headed),
    maxRounds: typeof req.body?.maxRounds === 'number' ? req.body.maxRounds : undefined,
    autoStartService: req.body?.autoStartService !== false,
  });
  res.json(result);
});

app.post('/api/logs/multi', (req, res) => {
  const serviceIds = (req.body?.serviceIds || []) as string[];
  const merged = serviceIds
    .flatMap((id) => pm.getLogs(id))
    .sort((a, b) => a.ts - b.ts || a.id - b.id);
  res.json({ entries: merged.slice(-10000) });
});

// --- Batch Actions ---
app.post('/api/services/batch-action', async (req, res) => {
  const { action, serviceIds, presetName } = req.body as {
    action: 'start' | 'stop' | 'restart';
    serviceIds: string[];
    presetName?: string;
  };
  const serviceMap = new Map(config.services.map((s) => [s.id, s]));
  const errors: string[] = [];
  for (const id of serviceIds || []) {
    try {
      if (action === 'stop') {
        await pm.stopService(id);
      } else if (action === 'start') {
        const svc = serviceMap.get(id);
        if (svc) await pm.startService(svc, config, { presetName });
      } else if (action === 'restart') {
        const svc = serviceMap.get(id);
        if (svc) await pm.restartService(svc, config, { presetName });
      }
    } catch (err: unknown) {
      errors.push(`${id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (errors.length > 0) {
    res.status(500).json({ error: errors.join('; ') });
    return;
  }
  res.json({ ok: true });
});

// --- Env Groups CRUD ---
app.post('/api/env-groups', async (req, res) => {
  const body = req.body as Partial<EnvGroup>;
  if (!body.name?.trim()) {
    res.status(400).json({ error: '环境变量组名称不能为空' });
    return;
  }
  const group: EnvGroup = {
    id: body.id || `env-grp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    name: body.name.trim(),
    description: body.description?.trim(),
    color: body.color || '#3574F0',
    vars: body.vars || [],
  };
  try {
    await commitConfig((draft) => {
      draft.envGroups.push(group);
    });
    res.json(group);
  } catch (err) {
    sendCommitError(res, err);
  }
});

app.put('/api/env-groups/:id', async (req, res) => {
  const id = req.params.id;
  try {
    const updated = await commitConfig((draft) => {
      const idx = draft.envGroups.findIndex((g) => g.id === id);
      if (idx === -1) throw new HttpCommitError(404, '未找到环境变量组');
      draft.envGroups[idx] = { ...draft.envGroups[idx], ...req.body, id };
      return draft.envGroups[idx];
    });
    res.json(updated);
  } catch (err) {
    sendCommitError(res, err);
  }
});

app.delete('/api/env-groups/:id', async (req, res) => {
  const id = req.params.id;
  try {
    await commitConfig((draft) => {
      draft.envGroups = draft.envGroups.filter((g) => g.id !== id);
      for (const s of draft.services) {
        s.envGroupIds = s.envGroupIds.filter((gid) => gid !== id);
        for (const p of s.presets) {
          if (p.envGroupIds) p.envGroupIds = p.envGroupIds.filter((gid) => gid !== id);
        }
      }
    });
    res.json({ ok: true });
  } catch (err) {
    sendCommitError(res, err);
  }
});

// --- Service Orchestration Groups CRUD & Run ---
app.post('/api/groups', async (req, res) => {
  const body = req.body as Partial<ServiceGroup>;
  if (!body.name?.trim()) {
    res.status(400).json({ error: '编排组名称不能为空' });
    return;
  }
  const group: ServiceGroup = {
    id: body.id || `grp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    name: body.name.trim(),
    description: body.description?.trim(),
    color: body.color || '#3574F0',
    defaultPresetName: body.defaultPresetName?.trim() || undefined,
    launchMode: body.launchMode || 'sequential',
    items: body.items || [],
    vars: body.vars || [],
    scenarios: Array.isArray(body.scenarios) ? body.scenarios : undefined,
    scenarioParams: Array.isArray(body.scenarioParams) ? body.scenarioParams : undefined,
  };
  try {
    await commitConfig((draft) => {
      draft.groups.push(group);
    });
    res.json(group);
  } catch (err) {
    sendCommitError(res, err);
  }
});

app.put('/api/groups/:id', async (req, res) => {
  const id = req.params.id;
  try {
    const updated = await commitConfig((draft) => {
      const idx = draft.groups.findIndex((g) => g.id === id);
      if (idx === -1) throw new HttpCommitError(404, '未找到编排组');
      draft.groups[idx] = { ...draft.groups[idx], ...req.body, id };
      return draft.groups[idx];
    });
    res.json(updated);
  } catch (err) {
    sendCommitError(res, err);
  }
});

app.delete('/api/groups/:id', async (req, res) => {
  const id = req.params.id;
  try {
    await commitConfig((draft) => {
      draft.groups = draft.groups.filter((g) => g.id !== id);
    });
    res.json({ ok: true });
  } catch (err) {
    sendCommitError(res, err);
  }
});

app.post('/api/groups/:id/start', (req, res) => {
  const group = config.groups.find((g) => g.id === req.params.id);
  if (!group) {
    res.status(404).json({ error: '未找到编排组' });
    return;
  }
  const presetName = req.body?.presetName as string | undefined;
  void pm.startGroup(group, config, presetName);
  res.json({ ok: true });
});

app.post('/api/groups/:id/stop', async (req, res) => {
  const group = config.groups.find((g) => g.id === req.params.id);
  if (!group) {
    res.status(404).json({ error: '未找到编排组' });
    return;
  }
  try {
    await pm.stopGroup(group);
    res.json({ ok: true });
  } catch (err: unknown) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/groups/:id/restart', async (req, res) => {
  const group = config.groups.find((g) => g.id === req.params.id);
  if (!group) {
    res.status(404).json({ error: '未找到编排组' });
    return;
  }
  const presetName = req.body?.presetName as string | undefined;
  try {
    await pm.stopGroup(group);
  } catch (err: unknown) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    return;
  }
  void pm.startGroup(group, config, presetName);
  res.json({ ok: true });
});

app.post('/api/groups/:id/scenarios/preflight', async (req, res) => {
  const group = config.groups.find((g) => g.id === req.params.id);
  if (!group) {
    res.status(404).json({ error: '未找到编排组' });
    return;
  }
  try {
    const result = await preflightGroupScenario(pm, group, config, {
      goal: String(req.body?.goal || ''),
      name: typeof req.body?.name === 'string' ? req.body.name : undefined,
      presetName: typeof req.body?.presetName === 'string' ? req.body.presetName : undefined,
      provider: req.body?.provider as AiCliProviderId | undefined,
    });
    res.json(result);
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/groups/:id/scenarios/runs', (req, res) => {
  const group = config.groups.find((g) => g.id === req.params.id);
  if (!group) {
    res.status(404).json({ error: '未找到编排组' });
    return;
  }
  res.json({ runs: groupScenarioRunner.getRuns(group.id) });
});

app.post('/api/groups/:id/scenarios/:scenarioId/run', (req, res) => {
  const group = config.groups.find((g) => g.id === req.params.id);
  if (!group) {
    res.status(404).json({ error: '未找到编排组' });
    return;
  }
  const scenario = (group.scenarios || []).find((s) => s.id === req.params.scenarioId);
  if (!scenario) {
    res.status(404).json({ error: '未找到该分组测试场景，请先保存场景配置' });
    return;
  }
  const rawMode = String(req.body?.mode || 'playwright_ai');
  const runMode =
    rawMode === 'playwright_ai' ||
    rawMode === 'playwright_replay' ||
    rawMode === 'frozen_replay' ||
    rawMode === 'ai'
      ? rawMode
      : 'playwright_ai';
  const specOverride =
    typeof req.body?.playwrightSpecOverride === 'string'
      ? req.body.playwrightSpecOverride
      : undefined;
  if (runMode === 'playwright_replay') {
    const hasPwSpec = Boolean(
      (specOverride && specOverride.trim()) ||
        (scenario.playwrightSpec && scenario.playwrightSpec.trim())
    );
    if (!hasPwSpec) {
      res.status(400).json({
        error: '当前场景尚未保存 Playwright 确定性脚本，无法执行 0-Token 脚本回归',
      });
      return;
    }
  }
  if (runMode === 'frozen_replay' && !(scenario.frozenActions && scenario.frozenActions.length > 0)) {
    res.status(400).json({
      error: '当前场景尚未保存 CDP 固化浏览器动作，无法执行固化回放',
    });
    return;
  }
  const run = groupScenarioRunner.startRun(group, config, scenario, {
    mode: runMode,
    presetName: typeof req.body?.presetName === 'string' ? req.body.presetName : undefined,
    headed: req.body?.headed === true,
    inputValues:
      req.body?.inputValues && typeof req.body.inputValues === 'object'
        ? (req.body.inputValues as Record<string, string>)
        : undefined,
    requiredServiceIds: Array.isArray(req.body?.requiredServiceIds)
      ? (req.body.requiredServiceIds as string[])
      : undefined,
    envOverrides: Array.isArray(req.body?.envOverrides)
      ? (req.body.envOverrides as Array<{ serviceId: string; key: string; value: string }>)
      : undefined,
    stopStartedServicesAfterRun: req.body?.stopStartedServicesAfterRun === true,
    provider: req.body?.provider as AiCliProviderId | undefined,
    playwrightSpecOverride: specOverride,
  });
  res.json({ run });
});

app.post('/api/groups/:id/scenarios/runs/:runId/cancel', (req, res) => {
  res.json({ ok: groupScenarioRunner.cancelRun(req.params.runId) });
});

app.get('/api/groups/:id/scenarios/auth-states', (req, res) => {
  const group = config.groups.find((g) => g.id === req.params.id);
  if (!group) {
    res.status(404).json({ error: '未找到编排组' });
    return;
  }
  res.json({
    roles: listGroupAuthRoles(group.id),
    activeCapture: authVault.getActiveCapture(group.id),
  });
});

app.delete('/api/groups/:id/scenarios/auth-states/:role', (req, res) => {
  const group = config.groups.find((g) => g.id === req.params.id);
  if (!group) {
    res.status(404).json({ error: '未找到编排组' });
    return;
  }
  const ok = deleteGroupAuthRole(group.id, req.params.role);
  res.json({ ok });
});

app.post('/api/groups/:id/scenarios/auth-states/capture/start', async (req, res) => {
  const group = config.groups.find((g) => g.id === req.params.id);
  if (!group) {
    res.status(404).json({ error: '未找到编排组' });
    return;
  }
  try {
    const session = await authVault.startCapture({
      group,
      config,
      pm,
      role: String(req.body?.role || ''),
      serviceId: typeof req.body?.serviceId === 'string' ? req.body.serviceId : undefined,
      startUrl: typeof req.body?.startUrl === 'string' ? req.body.startUrl : undefined,
      presetName: typeof req.body?.presetName === 'string' ? req.body.presetName : undefined,
    });
    res.json({ session });
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/groups/:id/scenarios/auth-states/capture/finish', async (req, res) => {
  const group = config.groups.find((g) => g.id === req.params.id);
  if (!group) {
    res.status(404).json({ error: '未找到编排组' });
    return;
  }
  const action = req.body?.action === 'cancel' ? 'cancel' : 'save';
  try {
    const result = await authVault.finishCapture(
      group.id,
      String(req.body?.sessionId || ''),
      action
    );
    res.json(result);
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// --- Workspace Auto-Scanner & Folder Picker ---
app.post('/api/scan', async (req, res) => {
  const dir = String(req.body?.path || '').trim();
  if (!dir) {
    res.status(400).json({ error: '请输入要扫描的目录路径' });
    return;
  }
  try {
    const candidates = scanWorkspaceDirectory(dir, config.services);
    if (!config.recentScanPaths.includes(dir)) {
      await commitConfig((draft) => {
        if (!draft.recentScanPaths.includes(dir)) {
          draft.recentScanPaths = [dir, ...draft.recentScanPaths].slice(0, 8);
        }
      });
    }
    res.json({ candidates });
  } catch (err: unknown) {
    const status = err instanceof HttpCommitError ? err.statusCode : 400;
    res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/system/pick-folder', async (req, res) => {
  try {
    const distro = req.body?.wslDistro;
    const initialPath = distro == null
      ? undefined
      : (await resolveExistingWslDir(distro, '/')) ?? wslProjectPath(distro, '/');
    const selected = await openNativeFolderDialog(initialPath);
    res.json({ path: selected });
  } catch (error) {
    res.status(400).json({ error: (error as Error).message });
  }
});

app.post('/api/system/inspect-launch-options', async (req, res) => {
  let dir = String(req.body?.path || '').trim();
  const distro = req.body?.wslDistro;
  const linux = distro != null;
  if (linux) {
    try {
      const resolved = await resolveExistingWslDir(distro, dir);
      if (!resolved) throw new Error('无法读取 WSL 项目目录，请确认发行版和路径');
      dir = resolved;
    } catch (error) {
      res.status(400).json({ error: (error as Error).message });
      return;
    }
  }
  const command = typeof req.body?.command === 'string' ? req.body.command.trim() : undefined;
  const { options, springProfiles, envFiles, port } = await inspectProjectAsync(dir, command, linux, true);
  res.json({ options, springProfiles, envFiles, port });
});

app.get('/api/window/state', (_req, res) => {
  res.json({ isDesktop: false, isMaximized: false });
});

app.post('/api/window/minimize', (_req, res) => res.json({ ok: true }));
app.post('/api/window/toggle-maximize', (_req, res) => res.json({ ok: true, isMaximized: false }));
app.post('/api/window/close', (_req, res) => res.json({ ok: true }));
app.post('/api/window/start-dragging', (_req, res) => res.json({ ok: true }));

// --- Runtime Manager (JDK / Node / Maven) ---
app.get('/api/runtimes', async (_req, res) => {
  const installed = await discoverAllRuntimes(config, false);
  res.json({
    installed,
    catalog: RUNTIME_CATALOG,
    storageDir: config.runtimeStorageDir || DEFAULT_RUNTIME_STORAGE_DIR,
    activeTasks: getActiveDownloadTasks(),
  });
});

app.post('/api/runtimes/rescan', async (_req, res) => {
  const installed = await discoverAllRuntimes(config, true);
  res.json({
    installed,
    storageDir: config.runtimeStorageDir || DEFAULT_RUNTIME_STORAGE_DIR,
  });
});

app.put('/api/runtimes/storage-dir', async (req, res) => {
  const dir = String(req.body?.path || '').trim();
  if (!dir) {
    res.status(400).json({ error: '请指定有效的环境存放目录' });
    return;
  }
  const resolved = path.resolve(dir);
  try {
    fs.mkdirSync(resolved, { recursive: true });
    await commitConfig((draft) => {
      draft.runtimeStorageDir = resolved;
    });
    invalidateRuntimeCache();
    const installed = await discoverAllRuntimes(config, true);
    res.json({ storageDir: resolved, installed });
  } catch (err) {
    sendCommitError(res, err);
  }
});

app.post('/api/runtimes/add-dir', async (req, res) => {
  const dir = String(req.body?.path || '').trim();
  const preferredKind = req.body?.kind as 'java' | 'node' | 'maven' | 'gradle' | undefined;
  const bindServiceId = req.body?.bindServiceId as string | undefined;
  if (!dir) {
    res.status(400).json({ error: '请选择或输入运行环境目录' });
    return;
  }
  const found = await inspectRuntimeDirectory(dir, preferredKind, 'manual');
  if (!found) {
    res.status(400).json({
      error:
        '该目录下未检测到有效的 java.exe (bin/java.exe)、node.exe、mvn.cmd (bin/mvn.cmd) 或 gradle.bat (bin/gradle.bat)',
    });
    return;
  }
  try {
    await commitConfig((draft) => {
      draft.customRuntimes = [
        ...(draft.customRuntimes || []).filter(
          (r) => !(r.kind === found.kind && r.homeDir.toLowerCase() === found.homeDir.toLowerCase())
        ),
        found,
      ];
      if (bindServiceId) {
        const sIdx = draft.services.findIndex((s) => s.id === bindServiceId);
        if (sIdx !== -1) {
          if (found.kind === 'java') draft.services[sIdx].javaRuntimeId = found.id;
          else if (found.kind === 'node') draft.services[sIdx].nodeRuntimeId = found.id;
          else if (found.kind === 'maven') draft.services[sIdx].mavenRuntimeId = found.id;
          else if (found.kind === 'gradle') draft.services[sIdx].gradleRuntimeId = found.id;
          draft.services[sIdx].updatedAt = Date.now();
        }
      }
    });
    invalidateRuntimeCache();
    const installed = await discoverAllRuntimes(config, true);
    res.json({ added: found, installed });
  } catch (err) {
    sendCommitError(res, err);
  }
});

app.delete('/api/runtimes/:id', async (req, res) => {
  const id = req.params.id;
  const deleteFiles = req.query.deleteFiles === 'true';

  if (deleteFiles) {
    const all = await discoverAllRuntimes(config, false);
    const target = all.find((r) => r.id === id);
    if (target) {
      const storageDir = path.resolve(config.runtimeStorageDir || DEFAULT_RUNTIME_STORAGE_DIR);
      const rtHome = path.resolve(target.homeDir);
      const rel = path.relative(storageDir, rtHome);
      const isInside = Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));

      if (!isInside) {
        res.status(400).json({
          error: '出于安全保护，仅支持从磁盘删除下载到「环境下载存放目录」内的托管环境',
        });
        return;
      }

      const parent = path.dirname(rtHome);
      const parentRel = path.relative(storageDir, parent);
      const parentInside = Boolean(
        parentRel && !parentRel.startsWith('..') && !path.isAbsolute(parentRel)
      );
      const dirToRemove = parentInside ? parent : rtHome;

      try {
        fs.rmSync(dirToRemove, { recursive: true, force: true });
      } catch (err: unknown) {
        res.status(500).json({
          error: `删除目录失败（请先停止正在使用该环境的服务）: ${err instanceof Error ? err.message : String(err)}`,
        });
        return;
      }
    }
  }

  try {
    await commitConfig((draft) => {
      draft.customRuntimes = (draft.customRuntimes || []).filter((r) => r.id !== id);
      for (const s of draft.services) {
        if (s.javaRuntimeId === id) s.javaRuntimeId = undefined;
        if (s.nodeRuntimeId === id) s.nodeRuntimeId = undefined;
        if (s.mavenRuntimeId === id) s.mavenRuntimeId = undefined;
        if (s.gradleRuntimeId === id) s.gradleRuntimeId = undefined;
      }
    });
    invalidateRuntimeCache();
    const installed = await discoverAllRuntimes(config, true);
    res.json({ installed });
  } catch (err) {
    sendCommitError(res, err);
  }
});

app.post('/api/runtimes/download', async (req, res) => {
  const catalogId = String(req.body?.catalogId || '').trim();
  const targetDir = String(
    req.body?.targetDir || config.runtimeStorageDir || DEFAULT_RUNTIME_STORAGE_DIR
  ).trim();
  const bindServiceId = req.body?.bindServiceId as string | undefined;

  if (!catalogId) {
    res.status(400).json({ error: '请指定要下载的运行环境版本' });
    return;
  }

  if (targetDir && path.resolve(targetDir) !== config.runtimeStorageDir) {
    try {
      await commitConfig((draft) => {
        draft.runtimeStorageDir = path.resolve(targetDir);
      });
    } catch (err) {
      sendCommitError(res, err);
      return;
    }
  }

  void downloadAndInstallRuntime({
    catalogId,
    targetDir,
    bindServiceId,
    onProgress: (task) => {
      broadcast({ type: 'runtime_download', task });
    },
    onInstalled: (runtime, sid) => {
      void commitConfig((draft) => {
        draft.customRuntimes = [
          ...(draft.customRuntimes || []).filter(
            (r) =>
              !(r.kind === runtime.kind && r.homeDir.toLowerCase() === runtime.homeDir.toLowerCase())
          ),
          runtime,
        ];
        if (sid) {
          const sIdx = draft.services.findIndex((s) => s.id === sid);
          if (sIdx !== -1) {
            if (runtime.kind === 'java') draft.services[sIdx].javaRuntimeId = runtime.id;
            else if (runtime.kind === 'node') draft.services[sIdx].nodeRuntimeId = runtime.id;
            else if (runtime.kind === 'maven') draft.services[sIdx].mavenRuntimeId = runtime.id;
            else if (runtime.kind === 'gradle') draft.services[sIdx].gradleRuntimeId = runtime.id;
            draft.services[sIdx].updatedAt = Date.now();
          }
        }
      }).catch((err) => {
        console.error('[ServiceDeck] failed to persist installed runtime:', err);
      });
    },
  });

  res.json({ ok: true, targetDir });
});

// --- Port Manager ---
app.get('/api/ports', async (_req, res) => {
  try {
    const runtimes = pm.getAllRuntimes(config.services);
    const effectivePorts: Record<string, number> = {};
    for (const s of config.services) {
      const p = resolveServiceEffectivePort(s, config);
      if (p) effectivePorts[s.id] = p;
    }
    const ports = await listListeningPorts(
      config.services,
      runtimes,
      pm.getTrackedPidsByService(),
      effectivePorts
    );
    res.json({ ports, effectivePorts });
  } catch (err: unknown) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/ports/kill', async (req, res) => {
  const pid = Number(req.body?.pid);
  if (!Number.isFinite(pid) || pid <= 0) {
    res.status(400).json({ error: '无效的 PID' });
    return;
  }
  try {
    await killProcessTree(pid);
    res.json({ ok: true });
  } catch (err: unknown) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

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
