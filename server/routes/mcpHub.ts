import { builtinTools } from '../mcp.js';
import {
  injectGatewayToClient,
  listGatewayClients,
  normalizeMcpHubConfig,
  removeGatewayFromClient,
  scanHubServersFromClients,
} from '../mcpHub.js';
import { searchOnlineMcpServers } from '../mcpRegistrySearch.js';
import { configOwnsSecretRef, getSecret } from '../secrets.js';
import { getAppVersion } from '../updater.js';
import type { ServerRouteContext } from './context.js';

export function registerMcpAndUpdateRoutes(ctx: ServerRouteContext): void {
  const {
    app,
    getConfig,
    commitConfig,
    sendCommitError,
    getListenPort,
    authToken,
    mcpGateway,
    mcpController,
    updater,
  } = ctx;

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

  // --- Built-in MCP ---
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

  // --- Secrets Reveal ---
  app.post('/api/secrets/reveal', (req, res) => {
    const secretRef = typeof req.body?.secretRef === 'string' ? req.body.secretRef.trim() : '';
    if (!secretRef || !secretRef.startsWith('sd-sec-')) {
      res.status(400).json({ error: '无效的密钥引用 ID' });
      return;
    }
    if (!configOwnsSecretRef(getConfig(), secretRef)) {
      res.status(404).json({ error: '未找到对应的密钥项' });
      return;
    }
    res.json({ value: getSecret(secretRef) ?? '' });
  });

  // --- Unified MCP Gateway Hub ---
  function buildMcpGatewaySummary() {
    const config = getConfig();
    const servers = config.mcpHub?.servers || [];
    const statuses = mcpGateway.getStatuses(servers);
    const connectedServerCount = Object.values(statuses).filter((s) => s.state === 'connected').length;
    const upstreamToolCount = servers.reduce((count, server) => {
      const status = statuses[server.id];
      if (!server.enabled || status?.state !== 'connected') return count;
      return (
        count +
        status.tools.filter(
          (tool) => !server.enabledTools || server.enabledTools.includes(tool.name)
        ).length
      );
    }, 0);
    const enabledServerCount = servers.filter((s) => s.enabled).length;
    const callStats = mcpController.getCallStats();
    return {
      statuses,
      gateway: {
        enabled: config.mcp?.enabled !== false,
        endpoint: `http://127.0.0.1:${getListenPort()}/mcp`,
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
    const hub = getConfig().mcpHub || { servers: [] };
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
    const hub = getConfig().mcpHub || { servers: [] };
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
    const hub = getConfig().mcpHub || { servers: [] };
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
}
