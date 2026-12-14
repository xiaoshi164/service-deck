import type {
  McpGatewayIsolatedToolDiag,
  McpGatewayProbeStep,
} from '../../shared/types.js';
import { builtinTools } from '../mcp.js';
import {
  checkClientConfigParseErrors,
  injectGatewayToClient,
  listGatewayClients,
  normalizeMcpHubConfig,
  probeGatewayEndpointReachable,
  removeGatewayFromClient,
  scanHubServersFromClients,
} from '../mcpHub.js';
import { searchOnlineMcpServers } from '../mcpRegistrySearch.js';
import { isValidExposedMcpToolName, validateAndSanitizeToolSchema } from '../mcpSchema.js';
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
          (tool) =>
            tool.schemaValid !== false &&
            (!server.enabledTools || server.enabledTools.includes(tool.name))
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

  app.get('/api/mcp-hub', async (_req, res) => {
    const hub = getConfig().mcpHub || { servers: [] };
    const { gateway, statuses } = buildMcpGatewaySummary();
    const reachable = gateway.enabled
      ? await probeGatewayEndpointReachable(gateway.endpoint)
      : false;
    const clients = listGatewayClients(
      gateway.endpoint,
      gateway.authToken,
      gateway.enabled,
      undefined,
      reachable
    );
    res.json({ hub, gateway, statuses, clients });
  });

  app.get('/api/mcp-hub/clients', async (_req, res) => {
    const { gateway } = buildMcpGatewaySummary();
    const reachable = gateway.enabled
      ? await probeGatewayEndpointReachable(gateway.endpoint)
      : false;
    const clients = listGatewayClients(
      gateway.endpoint,
      gateway.authToken,
      gateway.enabled,
      undefined,
      reachable
    );
    res.json({ clients, gateway });
  });

  app.post('/api/mcp-hub/clients/inject-all', async (req, res) => {
    const { gateway } = buildMcpGatewaySummary();
    const reachable = gateway.enabled
      ? await probeGatewayEndpointReachable(gateway.endpoint)
      : false;
    const onlyDetected = req.body?.onlyDetected !== false;
    const requestedIds: string[] = Array.isArray(req.body?.clientIds)
      ? req.body.clientIds.filter((x: unknown): x is string => typeof x === 'string')
      : [];
    const currentClients = listGatewayClients(
      gateway.endpoint,
      gateway.authToken,
      gateway.enabled,
      undefined,
      reachable
    );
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
      const out = injectGatewayToClient(
        cid,
        gateway.endpoint,
        gateway.authToken,
        gateway.enabled,
        undefined,
        reachable
      );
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

    const clients = listGatewayClients(
      gateway.endpoint,
      gateway.authToken,
      gateway.enabled,
      undefined,
      reachable
    );
    res.json({
      ok: failedCount === 0,
      injectedCount,
      failedCount,
      results,
      clients,
    });
  });

  app.post('/api/mcp-hub/clients/:id/inject', async (req, res) => {
    const clientId = String(req.params.id || '').trim();
    const { gateway } = buildMcpGatewaySummary();
    const reachable = gateway.enabled
      ? await probeGatewayEndpointReachable(gateway.endpoint)
      : false;
    const out = injectGatewayToClient(
      clientId,
      gateway.endpoint,
      gateway.authToken,
      gateway.enabled,
      undefined,
      reachable
    );
    if (!out.ok || !out.client) {
      res.status(400).json({ error: out.error || '注入失败' });
      return;
    }
    const clients = listGatewayClients(
      gateway.endpoint,
      gateway.authToken,
      gateway.enabled,
      undefined,
      reachable
    );
    res.json({
      ok: true,
      client: out.client,
      clients,
      message: out.message || `已注入 ${out.client.name}`,
    });
  });

  app.delete('/api/mcp-hub/clients/:id/inject', async (req, res) => {
    const clientId = String(req.params.id || '').trim();
    const { gateway } = buildMcpGatewaySummary();
    const reachable = gateway.enabled
      ? await probeGatewayEndpointReachable(gateway.endpoint)
      : false;
    const out = removeGatewayFromClient(
      clientId,
      gateway.endpoint,
      gateway.authToken,
      gateway.enabled,
      undefined,
      reachable
    );
    if (!out.ok || !out.client) {
      res.status(400).json({ error: out.error || '移除失败' });
      return;
    }
    const clients = listGatewayClients(
      gateway.endpoint,
      gateway.authToken,
      gateway.enabled,
      undefined,
      reachable
    );
    res.json({
      ok: true,
      client: out.client,
      clients,
      message: out.message || `已从 ${out.client.name} 移除`,
    });
  });

  app.post('/api/mcp-hub/gateway/ping', async (_req, res) => {
    const { gateway, statuses } = buildMcpGatewaySummary();
    const started = Date.now();
    const checkedAt = started;
    const steps: McpGatewayProbeStep[] = [];
    const isolatedTools: McpGatewayIsolatedToolDiag[] = [];

    const collectIsolated = () => {
      const latestStatuses = mcpGateway.getStatuses(getConfig().mcpHub?.servers || []);
      isolatedTools.length = 0;
      for (const st of Object.values(latestStatuses)) {
        if (st.state !== 'connected') continue;
        for (const tool of st.tools) {
          if (tool.schemaValid === false) {
            const firstErr = tool.schemaIssues?.find((i) => i.severity === 'error');
            isolatedTools.push({
              serverId: st.serverId,
              serverName: st.serverName,
              toolName: tool.name,
              exposedName: tool.exposedName,
              issuePath: firstErr?.path || 'inputSchema',
              reason: firstErr?.message || tool.isolatedReason || '参数 Schema 定义不合法',
            });
          }
        }
      }
    };

    const failAndRespond = (errorMsg: string, statusCode?: number, serverVersion?: string) => {
      collectIsolated();
      res.json({
        ok: false,
        endpoint: gateway.endpoint,
        statusCode,
        latencyMs: Date.now() - started,
        serverVersion,
        error: errorMsg,
        checkedAt,
        steps,
        isolatedTools: isolatedTools.length > 0 ? isolatedTools : undefined,
      });
    };

    // Stage 1: Local client configuration parsing
    const cfgStepStart = Date.now();
    const parseErrs = checkClientConfigParseErrors();
    if (parseErrs.length > 0) {
      steps.push({
        id: 'client_configs',
        label: '客户端配置文件解析',
        status: 'warn',
        detail: `${parseErrs.map((e) => `${e.clientName}: ${e.error}`).join('；')}`,
        durationMs: Date.now() - cfgStepStart,
      });
    } else {
      steps.push({
        id: 'client_configs',
        label: '客户端配置文件解析',
        status: 'pass',
        detail: '本机已检测客户端配置文件格式均有效',
        durationMs: Date.now() - cfgStepStart,
      });
    }

    // Stage 2: Gateway connectivity, Authorization auth, and initialize handshake
    const initStart = Date.now();
    let statusCode: number | undefined;
    let serverVersion: string | undefined;
    let sessionId: string | null = null;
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
      statusCode = initResp.status;
      sessionId = initResp.headers.get('mcp-session-id');
      const initText = await initResp.text();
      if (!initResp.ok) {
        let errMsg = `HTTP ${initResp.status}`;
        try {
          const parsed = JSON.parse(initText) as { error?: { message?: string } };
          if (parsed?.error?.message) errMsg = parsed.error.message;
        } catch {
          if (initText.trim()) errMsg = `HTTP ${initResp.status}: ${initText.slice(0, 180)}`;
        }
        steps.push({
          id: 'connectivity_auth',
          label: '网关连通性、鉴权与 initialize 握手',
          status: 'fail',
          detail: errMsg,
          durationMs: Date.now() - initStart,
        });
        failAndRespond(errMsg, statusCode);
        return;
      }

      let initJson: Record<string, unknown> | null = null;
      try {
        initJson = JSON.parse(initText) as Record<string, unknown>;
      } catch {
        const errMsg = 'initialize 返回非 JSON 响应';
        steps.push({
          id: 'connectivity_auth',
          label: '网关连通性、鉴权与 initialize 握手',
          status: 'fail',
          detail: errMsg,
          durationMs: Date.now() - initStart,
        });
        failAndRespond(errMsg, statusCode);
        return;
      }
      if (initJson?.error && typeof initJson.error === 'object') {
        const rpcErr = String((initJson.error as Record<string, unknown>).message || JSON.stringify(initJson.error));
        steps.push({
          id: 'connectivity_auth',
          label: '网关连通性、鉴权与 initialize 握手',
          status: 'fail',
          detail: `JSON-RPC 错误: ${rpcErr}`,
          durationMs: Date.now() - initStart,
        });
        failAndRespond(rpcErr, statusCode);
        return;
      }
      const resultObj = initJson?.result as { serverInfo?: { version?: string } } | undefined;
      serverVersion = resultObj?.serverInfo?.version;
      steps.push({
        id: 'connectivity_auth',
        label: '网关连通性、鉴权与 initialize 握手',
        status: 'pass',
        detail: `HTTP ${statusCode}${serverVersion ? ` · v${serverVersion}` : ''}`,
        durationMs: Date.now() - initStart,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      steps.push({
        id: 'connectivity_auth',
        label: '网关连通性、鉴权与 initialize 握手',
        status: 'fail',
        detail: msg,
        durationMs: Date.now() - initStart,
      });
      failAndRespond(msg);
      return;
    }

    const rpcHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${gateway.authToken}`,
    };
    if (sessionId) rpcHeaders['Mcp-Session-Id'] = sessionId;

    // Stage 3: notifications/initialized
    const notifStart = Date.now();
    try {
      const notifResp = await fetch(gateway.endpoint, {
        method: 'POST',
        headers: rpcHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/initialized',
          params: {},
        }),
        signal: AbortSignal.timeout(5000),
      });
      if (!notifResp.ok) {
        const errMsg = `notifications/initialized 返回 HTTP ${notifResp.status}`;
        steps.push({
          id: 'initialized_notify',
          label: 'notifications/initialized 握手通知',
          status: 'fail',
          detail: errMsg,
          durationMs: Date.now() - notifStart,
        });
        failAndRespond(errMsg, notifResp.status, serverVersion);
        return;
      }
      steps.push({
        id: 'initialized_notify',
        label: 'notifications/initialized 握手通知',
        status: 'pass',
        detail: `HTTP ${notifResp.status}`,
        durationMs: Date.now() - notifStart,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      steps.push({
        id: 'initialized_notify',
        label: 'notifications/initialized 握手通知',
        status: 'fail',
        detail: msg,
        durationMs: Date.now() - notifStart,
      });
      failAndRespond(msg, statusCode, serverVersion);
      return;
    }

    // Stage 4: tools/list discovery (strict JSON-RPC check)
    const listStart = Date.now();
    let exposedTools: Array<{ name?: unknown; inputSchema?: unknown }> = [];
    try {
      const listResp = await fetch(gateway.endpoint, {
        method: 'POST',
        headers: rpcHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/list',
          params: {},
        }),
        signal: AbortSignal.timeout(12000),
      });
      const listText = await listResp.text();
      if (!listResp.ok) {
        const errMsg = `tools/list 返回 HTTP ${listResp.status}`;
        steps.push({
          id: 'tools_list',
          label: 'tools/list 工具发现',
          status: 'fail',
          detail: errMsg,
          durationMs: Date.now() - listStart,
        });
        failAndRespond(errMsg, listResp.status, serverVersion);
        return;
      }
      let listJson: Record<string, unknown>;
      try {
        listJson = JSON.parse(listText) as Record<string, unknown>;
      } catch {
        const errMsg = 'tools/list 返回非 JSON 响应';
        steps.push({
          id: 'tools_list',
          label: 'tools/list 工具发现',
          status: 'fail',
          detail: errMsg,
          durationMs: Date.now() - listStart,
        });
        failAndRespond(errMsg, listResp.status, serverVersion);
        return;
      }
      if (listJson.error && typeof listJson.error === 'object') {
        const rpcErr = String((listJson.error as Record<string, unknown>).message || JSON.stringify(listJson.error));
        steps.push({
          id: 'tools_list',
          label: 'tools/list 工具发现',
          status: 'fail',
          detail: `JSON-RPC 错误: ${rpcErr}`,
          durationMs: Date.now() - listStart,
        });
        failAndRespond(`tools/list 失败: ${rpcErr}`, listResp.status, serverVersion);
        return;
      }
      const toolsArr = (listJson.result as { tools?: unknown } | undefined)?.tools;
      if (!Array.isArray(toolsArr)) {
        const errMsg = 'tools/list 响应缺少合法的 result.tools 数组';
        steps.push({
          id: 'tools_list',
          label: 'tools/list 工具发现',
          status: 'fail',
          detail: errMsg,
          durationMs: Date.now() - listStart,
        });
        failAndRespond(errMsg, listResp.status, serverVersion);
        return;
      }
      exposedTools = toolsArr as Array<{ name?: unknown; inputSchema?: unknown }>;
      steps.push({
        id: 'tools_list',
        label: 'tools/list 工具发现',
        status: 'pass',
        detail: `共发现 ${exposedTools.length} 个对外暴露工具`,
        durationMs: Date.now() - listStart,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      steps.push({
        id: 'tools_list',
        label: 'tools/list 工具发现',
        status: 'fail',
        detail: msg,
        durationMs: Date.now() - listStart,
      });
      failAndRespond(`tools/list 请求异常: ${msg}`, statusCode, serverVersion);
      return;
    }

    // Stage 5: Tool name compliance (<=44 chars, ^[A-Za-z_][A-Za-z0-9_-]{0,43}$, no duplicates)
    const nameStart = Date.now();
    const seenNames = new Set<string>();
    const badNames: string[] = [];
    for (const t of exposedTools) {
      const n = typeof t?.name === 'string' ? t.name : '';
      if (!isValidExposedMcpToolName(n)) {
        badNames.push(`${n || '<empty>'} (非法字符或超 44 字符)`);
      } else if (seenNames.has(n)) {
        badNames.push(`${n} (重复名称)`);
      } else {
        seenNames.add(n);
      }
    }
    if (badNames.length > 0) {
      steps.push({
        id: 'tool_names',
        label: '工具名称合法性校验',
        status: 'fail',
        detail: `发现 ${badNames.length} 个异常名称: ${badNames.slice(0, 3).join(', ')}`,
        durationMs: Date.now() - nameStart,
      });
    } else {
      steps.push({
        id: 'tool_names',
        label: '工具名称合法性校验',
        status: 'pass',
        detail: `全部 ${exposedTools.length} 个工具名称均满足 ≤44 字符且无冲突`,
        durationMs: Date.now() - nameStart,
      });
    }

    // Stage 6: Exposed tool inputSchema validation
    const schemaStart = Date.now();
    const invalidExposedSchemas: string[] = [];
    for (const t of exposedTools) {
      const n = typeof t?.name === 'string' ? t.name : '<unknown>';
      const check = validateAndSanitizeToolSchema(t?.inputSchema);
      if (!check.valid) {
        const firstErr = check.issues.find((i) => i.severity === 'error');
        invalidExposedSchemas.push(`${n} (${firstErr?.path || 'inputSchema'}: ${firstErr?.message || '非法'})`);
      }
    }
    if (invalidExposedSchemas.length > 0) {
      steps.push({
        id: 'tool_schemas',
        label: '工具参数 Schema 校验',
        status: 'fail',
        detail: `${invalidExposedSchemas.length} 个对外工具 Schema 不合规: ${invalidExposedSchemas.slice(0, 2).join('; ')}`,
        durationMs: Date.now() - schemaStart,
      });
    } else {
      steps.push({
        id: 'tool_schemas',
        label: '工具参数 Schema 校验',
        status: 'pass',
        detail: `全部 ${exposedTools.length} 个对外工具 Schema 均通过兼容校验`,
        durationMs: Date.now() - schemaStart,
      });
    }

    // Stage 7: Built-in readonly tool call (`list_services`)
    const callStart = Date.now();
    try {
      const callResp = await fetch(gateway.endpoint, {
        method: 'POST',
        headers: rpcHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'list_services', arguments: {} },
        }),
        signal: AbortSignal.timeout(8000),
      });
      const callText = await callResp.text();
      if (!callResp.ok) {
        steps.push({
          id: 'builtin_tool_call',
          label: '内置只读工具调用 (list_services)',
          status: 'fail',
          detail: `HTTP ${callResp.status}`,
          durationMs: Date.now() - callStart,
        });
      } else {
        const callJson = JSON.parse(callText) as {
          error?: { message?: string };
          result?: { isError?: boolean; content?: unknown[] };
        };
        if (callJson.error) {
          steps.push({
            id: 'builtin_tool_call',
            label: '内置只读工具调用 (list_services)',
            status: 'fail',
            detail: `JSON-RPC 错误: ${callJson.error.message || JSON.stringify(callJson.error)}`,
            durationMs: Date.now() - callStart,
          });
        } else if (callJson.result?.isError || !Array.isArray(callJson.result?.content)) {
          steps.push({
            id: 'builtin_tool_call',
            label: '内置只读工具调用 (list_services)',
            status: 'fail',
            detail: '内置工具调用返回异常或缺少 content 数组',
            durationMs: Date.now() - callStart,
          });
        } else {
          steps.push({
            id: 'builtin_tool_call',
            label: '内置只读工具调用 (list_services)',
            status: 'pass',
            detail: '真实调用成功，返回标准 MCP content',
            durationMs: Date.now() - callStart,
          });
        }
      }
    } catch (err: unknown) {
      steps.push({
        id: 'builtin_tool_call',
        label: '内置只读工具调用 (list_services)',
        status: 'fail',
        detail: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - callStart,
      });
    }

    // Stage 8: Upstream tool schema isolation summary
    collectIsolated();
    if (isolatedTools.length > 0) {
      steps.push({
        id: 'upstream_isolation',
        label: '上游工具兼容性检查',
        status: 'warn',
        detail: `发现 ${isolatedTools.length} 个上游工具参数 Schema 不兼容，已自动隔离（其余工具正常可用）`,
      });
    } else {
      const connectedCount = Object.values(statuses).filter((s) => s.state === 'connected').length;
      steps.push({
        id: 'upstream_isolation',
        label: '上游工具兼容性检查',
        status: 'pass',
        detail:
          connectedCount > 0
            ? `已连接 ${connectedCount} 个上游服务，无异常隔离工具`
            : '当前无异常隔离的上游工具',
      });
    }

    const failedStep = steps.find((s) => s.status === 'fail');
    res.json({
      ok: !failedStep,
      endpoint: gateway.endpoint,
      statusCode,
      latencyMs: Date.now() - started,
      serverVersion,
      totalTools: exposedTools.length,
      error: failedStep ? `${failedStep.label}: ${failedStep.detail || '校验失败'}` : undefined,
      checkedAt,
      steps,
      isolatedTools: isolatedTools.length > 0 ? isolatedTools : undefined,
    });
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
