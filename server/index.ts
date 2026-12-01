import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import cors from 'cors';
import { WebSocketServer, WebSocket } from 'ws';
import type {
  AppConfig,
  EnvGroup,
  ServiceConfig,
  ServiceGroup,
  WsServerMessage,
} from '../shared/types.js';
import {
  PROJECT_ROOT,
  ensureDemoServicesInstalled,
  loadConfig,
  saveConfig,
} from './storage.js';
import { ProcessManager } from './processManager.js';
import { resolveServiceExecution } from './envResolver.js';
import { openNativeFolderDialog, scanWorkspaceDirectory } from './scanner.js';
import { killProcessTree, listListeningPorts } from './portManager.js';
import { createMcpController } from './mcp.js';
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

const PORT = Number(process.env.LAUNCHER_PORT || 19527);
const app = express();

app.use(cors());
app.use(express.json({ limit: '4mb' }));

let config: AppConfig = loadConfig();

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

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

wss.on('connection', (ws) => {
  const snapshot: WsServerMessage = {
    type: 'snapshot',
    runtimes: pm.getAllRuntimes(config.services),
  };
  ws.send(JSON.stringify(snapshot));
});

function persistAndBroadcastConfig() {
  saveConfig(config);
  broadcast({ type: 'config_updated', config });
}

let activeListenPort = PORT;
const mcpController = createMcpController({
  getConfig: () => config,
  persistConfig: persistAndBroadcastConfig,
  pm,
  getPort: () => activeListenPort,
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
app.put('/api/mcp/config', (req, res) => mcpController.updateConfig(req, res));

// --- Health & Bootstrap ---
app.get('/api/health', (_req, res) => {
  res.json({ ok: true, port: PORT, version: '1.0.0' });
});

app.get('/api/bootstrap', (_req, res) => {
  res.json({
    config,
    runtimes: pm.getAllRuntimes(config.services),
  });
});

// --- Demo Setup ---
app.post('/api/demo/install', (_req, res) => {
  config = ensureDemoServicesInstalled(config);
  broadcast({ type: 'config_updated', config });
  res.json({ config, runtimes: pm.getAllRuntimes(config.services) });
});

// --- Services CRUD ---
app.post('/api/services', (req, res) => {
  const body = req.body as Partial<ServiceConfig>;
  if (!body.name || !body.cwd || !body.command) {
    res.status(400).json({ error: '服务名称、工作目录和启动命令不能为空' });
    return;
  }
  const now = Date.now();
  const svc: ServiceConfig = {
    id: body.id || `svc-${now}-${Math.random().toString(36).slice(2, 7)}`,
    name: body.name.trim(),
    type: body.type || 'custom',
    category: body.category?.trim() || undefined,
    cwd: body.cwd.trim(),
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
      body.requiredRuntime || detectProjectRuntimeRequirement(body.cwd.trim(), body.type || 'custom'),
    javaRuntimeId: body.javaRuntimeId,
    nodeRuntimeId: body.nodeRuntimeId,
    mavenRuntimeId: body.mavenRuntimeId,
    createdAt: now,
    updatedAt: now,
  };
  config.services.push(svc);
  persistAndBroadcastConfig();
  res.json(svc);
});

app.post('/api/services/batch-import', (req, res) => {
  const items = (req.body?.services || []) as Partial<ServiceConfig>[];
  const now = Date.now();
  const created: ServiceConfig[] = [];
  for (const body of items) {
    if (!body.name || !body.cwd || !body.command) continue;
    const svc: ServiceConfig = {
      id: `svc-${now}-${Math.random().toString(36).slice(2, 8)}`,
      name: body.name.trim(),
      type: body.type || 'custom',
      category: body.category?.trim() || undefined,
      cwd: body.cwd.trim(),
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
        body.requiredRuntime || detectProjectRuntimeRequirement(body.cwd.trim(), body.type || 'custom'),
      javaRuntimeId: body.javaRuntimeId,
      nodeRuntimeId: body.nodeRuntimeId,
      mavenRuntimeId: body.mavenRuntimeId,
      createdAt: now,
      updatedAt: now,
    };
    config.services.push(svc);
    created.push(svc);
  }
  persistAndBroadcastConfig();
  res.json({ created, config });
});

app.put('/api/services/:id', (req, res) => {
  const idx = config.services.findIndex((s) => s.id === req.params.id);
  if (idx === -1) {
    res.status(404).json({ error: '未找到对应服务' });
    return;
  }
  const existing = config.services[idx];
  const patch = req.body as Partial<ServiceConfig>;
  const updated: ServiceConfig = {
    ...existing,
    ...patch,
    id: existing.id,
    updatedAt: Date.now(),
  };
  config.services[idx] = updated;
  persistAndBroadcastConfig();
  res.json(updated);
});

app.delete('/api/services/:id', async (req, res) => {
  const id = req.params.id;
  await pm.stopService(id);
  config.services = config.services.filter((s) => s.id !== id);
  // Also remove from groups
  for (const g of config.groups) {
    g.items = g.items.filter((it) => it.serviceId !== id);
  }
  persistAndBroadcastConfig();
  res.json({ ok: true });
});

// --- Env Preview ---
app.post('/api/services/:id/preview-env', async (req, res) => {
  const svc = config.services.find((s) => s.id === req.params.id);
  if (!svc) {
    res.status(404).json({ error: '未找到服务' });
    return;
  }
  const { presetId, presetName } = req.body || {};
  const allRuntimes = await discoverAllRuntimes(config);
  const { preview } = resolveServiceExecution(svc, config, presetId, presetName, allRuntimes);
  res.json(preview);
});

app.post('/api/services/:id/detect-runtime', async (req, res) => {
  const idx = config.services.findIndex((s) => s.id === req.params.id);
  if (idx === -1) {
    res.status(404).json({ error: '未找到服务' });
    return;
  }
  const svc = config.services[idx];
  const reqInfo = detectProjectRuntimeRequirement(svc.cwd, svc.type);
  config.services[idx] = { ...svc, requiredRuntime: reqInfo, updatedAt: Date.now() };
  persistAndBroadcastConfig();
  res.json({ service: config.services[idx], requiredRuntime: reqInfo });
});

// --- Service Runtime Actions ---
app.post('/api/services/:id/start', async (req, res) => {
  const svc = config.services.find((s) => s.id === req.params.id);
  if (!svc) {
    res.status(404).json({ error: '未找到服务' });
    return;
  }
  try {
    const { presetId, presetName, clearPreviousLogs } = req.body || {};
    if (presetId && svc.presets.some((p) => p.id === presetId)) {
      svc.activePresetId = presetId;
      persistAndBroadcastConfig();
    }
    const rt = await pm.startService(svc, config, {
      presetId,
      presetName,
      clearPreviousLogs,
    });
    res.json(rt);
  } catch (err: unknown) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/services/:id/stop', async (req, res) => {
  try {
    const rt = await pm.stopService(req.params.id);
    res.json(rt);
  } catch (err: unknown) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/services/:id/restart', async (req, res) => {
  const svc = config.services.find((s) => s.id === req.params.id);
  if (!svc) {
    res.status(404).json({ error: '未找到服务' });
    return;
  }
  try {
    const { presetId, presetName } = req.body || {};
    if (presetId && svc.presets.some((p) => p.id === presetId)) {
      svc.activePresetId = presetId;
      persistAndBroadcastConfig();
    }
    const rt = await pm.restartService(svc, config, { presetId, presetName });
    res.json(rt);
  } catch (err: unknown) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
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
  res.json({ entries: pm.getLogs(req.params.id, limit) });
});

app.post('/api/services/:id/logs/clear', (req, res) => {
  pm.clearLogs(req.params.id);
  res.json({ ok: true });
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
  try {
    if (action === 'stop') {
      await Promise.all(serviceIds.map((id) => pm.stopService(id)));
    } else if (action === 'start') {
      await Promise.all(
        serviceIds.map(async (id) => {
          const svc = serviceMap.get(id);
          if (svc) await pm.startService(svc, config, { presetName });
        })
      );
    } else if (action === 'restart') {
      await Promise.all(
        serviceIds.map(async (id) => {
          const svc = serviceMap.get(id);
          if (svc) await pm.restartService(svc, config, { presetName });
        })
      );
    }
    res.json({ ok: true });
  } catch (err: unknown) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// --- Env Groups CRUD ---
app.post('/api/env-groups', (req, res) => {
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
  config.envGroups.push(group);
  persistAndBroadcastConfig();
  res.json(group);
});

app.put('/api/env-groups/:id', (req, res) => {
  const idx = config.envGroups.findIndex((g) => g.id === req.params.id);
  if (idx === -1) {
    res.status(404).json({ error: '未找到环境变量组' });
    return;
  }
  config.envGroups[idx] = { ...config.envGroups[idx], ...req.body, id: req.params.id };
  persistAndBroadcastConfig();
  res.json(config.envGroups[idx]);
});

app.delete('/api/env-groups/:id', (req, res) => {
  const id = req.params.id;
  config.envGroups = config.envGroups.filter((g) => g.id !== id);
  for (const s of config.services) {
    s.envGroupIds = s.envGroupIds.filter((gid) => gid !== id);
    for (const p of s.presets) {
      if (p.envGroupIds) p.envGroupIds = p.envGroupIds.filter((gid) => gid !== id);
    }
  }
  persistAndBroadcastConfig();
  res.json({ ok: true });
});

// --- Service Orchestration Groups CRUD & Run ---
app.post('/api/groups', (req, res) => {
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
  };
  config.groups.push(group);
  persistAndBroadcastConfig();
  res.json(group);
});

app.put('/api/groups/:id', (req, res) => {
  const idx = config.groups.findIndex((g) => g.id === req.params.id);
  if (idx === -1) {
    res.status(404).json({ error: '未找到编排组' });
    return;
  }
  config.groups[idx] = { ...config.groups[idx], ...req.body, id: req.params.id };
  persistAndBroadcastConfig();
  res.json(config.groups[idx]);
});

app.delete('/api/groups/:id', (req, res) => {
  config.groups = config.groups.filter((g) => g.id !== req.params.id);
  persistAndBroadcastConfig();
  res.json({ ok: true });
});

app.post('/api/groups/:id/start', (req, res) => {
  const group = config.groups.find((g) => g.id === req.params.id);
  if (!group) {
    res.status(404).json({ error: '未找到编排组' });
    return;
  }
  const presetName = req.body?.presetName as string | undefined;
  // Fire asynchronously so UI sees sequential progress live via WebSocket!
  void pm.startGroup(group, config, presetName);
  res.json({ ok: true });
});

app.post('/api/groups/:id/stop', async (req, res) => {
  const group = config.groups.find((g) => g.id === req.params.id);
  if (!group) {
    res.status(404).json({ error: '未找到编排组' });
    return;
  }
  await pm.stopGroup(group);
  res.json({ ok: true });
});

app.post('/api/groups/:id/restart', async (req, res) => {
  const group = config.groups.find((g) => g.id === req.params.id);
  if (!group) {
    res.status(404).json({ error: '未找到编排组' });
    return;
  }
  const presetName = req.body?.presetName as string | undefined;
  await pm.stopGroup(group);
  void pm.startGroup(group, config, presetName);
  res.json({ ok: true });
});

// --- Workspace Auto-Scanner & Folder Picker ---
app.post('/api/scan', (req, res) => {
  const dir = String(req.body?.path || '').trim();
  if (!dir) {
    res.status(400).json({ error: '请输入要扫描的目录路径' });
    return;
  }
  try {
    const candidates = scanWorkspaceDirectory(dir, config.services);
    if (!config.recentScanPaths.includes(dir)) {
      config.recentScanPaths = [dir, ...config.recentScanPaths].slice(0, 8);
      persistAndBroadcastConfig();
    }
    res.json({ candidates });
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/system/pick-folder', async (_req, res) => {
  const selected = await openNativeFolderDialog();
  res.json({ path: selected });
});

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
  fs.mkdirSync(resolved, { recursive: true });
  config.runtimeStorageDir = resolved;
  invalidateRuntimeCache();
  persistAndBroadcastConfig();
  const installed = await discoverAllRuntimes(config, true);
  res.json({ storageDir: resolved, installed });
});

app.post('/api/runtimes/add-dir', async (req, res) => {
  const dir = String(req.body?.path || '').trim();
  const preferredKind = req.body?.kind as 'java' | 'node' | 'maven' | undefined;
  const bindServiceId = req.body?.bindServiceId as string | undefined;
  if (!dir) {
    res.status(400).json({ error: '请选择或输入运行环境目录' });
    return;
  }
  const found = await inspectRuntimeDirectory(dir, preferredKind, 'manual');
  if (!found) {
    res.status(400).json({
      error: '该目录下未检测到有效的 java.exe (bin/java.exe)、node.exe 或 mvn.cmd (bin/mvn.cmd)',
    });
    return;
  }
  config.customRuntimes = [
    ...(config.customRuntimes || []).filter(
      (r) => !(r.kind === found.kind && r.homeDir.toLowerCase() === found.homeDir.toLowerCase())
    ),
    found,
  ];
  if (bindServiceId) {
    const sIdx = config.services.findIndex((s) => s.id === bindServiceId);
    if (sIdx !== -1) {
      if (found.kind === 'java') config.services[sIdx].javaRuntimeId = found.id;
      else if (found.kind === 'node') config.services[sIdx].nodeRuntimeId = found.id;
      else if (found.kind === 'maven') config.services[sIdx].mavenRuntimeId = found.id;
      config.services[sIdx].updatedAt = Date.now();
    }
  }
  invalidateRuntimeCache();
  persistAndBroadcastConfig();
  const installed = await discoverAllRuntimes(config, true);
  res.json({ added: found, installed });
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
      const parentInside = Boolean(parentRel && !parentRel.startsWith('..') && !path.isAbsolute(parentRel));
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

  config.customRuntimes = (config.customRuntimes || []).filter((r) => r.id !== id);
  for (const s of config.services) {
    if (s.javaRuntimeId === id) s.javaRuntimeId = undefined;
    if (s.nodeRuntimeId === id) s.nodeRuntimeId = undefined;
    if (s.mavenRuntimeId === id) s.mavenRuntimeId = undefined;
  }
  invalidateRuntimeCache();
  persistAndBroadcastConfig();
  const installed = await discoverAllRuntimes(config, true);
  res.json({ installed });
});

app.post('/api/runtimes/download', (req, res) => {
  const catalogId = String(req.body?.catalogId || '').trim();
  const targetDir = String(
    req.body?.targetDir || config.runtimeStorageDir || DEFAULT_RUNTIME_STORAGE_DIR
  ).trim();
  const bindServiceId = req.body?.bindServiceId as string | undefined;

  if (!catalogId) {
    res.status(400).json({ error: '请指定要下载的运行环境版本' });
    return;
  }

  // Remember user's chosen storage folder
  if (targetDir && targetDir !== config.runtimeStorageDir) {
    config.runtimeStorageDir = path.resolve(targetDir);
    persistAndBroadcastConfig();
  }

  void downloadAndInstallRuntime({
    catalogId,
    targetDir,
    bindServiceId,
    onProgress: (task) => {
      broadcast({ type: 'runtime_download', task });
    },
    onInstalled: (runtime, sid) => {
      config.customRuntimes = [
        ...(config.customRuntimes || []).filter(
          (r) => !(r.kind === runtime.kind && r.homeDir.toLowerCase() === runtime.homeDir.toLowerCase())
        ),
        runtime,
      ];
      if (sid) {
        const sIdx = config.services.findIndex((s) => s.id === sid);
        if (sIdx !== -1) {
          if (runtime.kind === 'java') config.services[sIdx].javaRuntimeId = runtime.id;
          else if (runtime.kind === 'node') config.services[sIdx].nodeRuntimeId = runtime.id;
          else if (runtime.kind === 'maven') config.services[sIdx].mavenRuntimeId = runtime.id;
          config.services[sIdx].updatedAt = Date.now();
        }
      }
      persistAndBroadcastConfig();
    },
  });

  res.json({ ok: true, targetDir });
});

// --- Port Manager ---
app.get('/api/ports', async (_req, res) => {
  try {
    const ports = await listListeningPorts(config.services);
    res.json({ ports });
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
    if (req.path.startsWith('/api') || req.path.startsWith('/ws')) {
      next();
      return;
    }
    res.sendFile(path.join(distDir, 'index.html'));
  });
}

export interface StartedServer {
  port: number;
  shutdown: () => Promise<void>;
}

export function startServiceDeckServer(listenPort = PORT): Promise<StartedServer> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, '127.0.0.1', () => {
      server.removeListener('error', reject);
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : listenPort;
      activeListenPort = actualPort;
      console.log(`ServiceDeck server listening on http://127.0.0.1:${actualPort}`);
      resolve({
        port: actualPort,
        shutdown: async () => {
          await pm.stopAll();
          pm.dispose();
          await new Promise<void>((r) => server.close(() => r()));
        },
      });
    });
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
