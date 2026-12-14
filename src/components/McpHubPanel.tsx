import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ClipboardPaste,
  Code2,
  Copy,
  Download,
  Eye,
  EyeOff,
  Globe,
  Loader2,
  Pencil,
  Plug,
  PlugZap,
  Plus,
  Power,
  PowerOff,
  Radio,
  RefreshCw,
  Search,
  Server,
  Settings2,
  Sparkles,
  Terminal,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import type {
  ManagedMcpServer,
  McpConfig,
  McpGatewayClientStatus,
  McpGatewayProbeResult,
  McpGatewaySummary,
  McpHubConfig,
  McpServerTransport,
  McpUpstreamServerStatus,
} from '../../shared/types';
import { api } from '../lib/api';
import { useI18n } from '../lib/i18n';
import { M3Switch } from './FluidControls';
import { McpGatewayClientsSection } from './McpGatewayClientsSection';
import { McpGatewayProbeCard } from './McpGatewayProbeCard';
import { McpTemplatesGallery, type McpTemplateItem } from './McpTemplatesGallery';

interface McpHubPanelProps {
  mcpEnabled?: boolean;
  mcpMode?: 'readonly' | 'full';
  onMcpConfigChanged?: (cfg: McpConfig) => void;
  onOpenBuiltinMcpSettings?: () => void;
  onShowToast?: (msg: string, isError?: boolean) => void;
}

interface KvRow {
  key: string;
  value: string;
}

function recordToKv(rec?: Record<string, string>): KvRow[] {
  if (!rec) return [];
  return Object.entries(rec).map(([key, value]) => ({ key, value }));
}

function kvToRecord(rows: KvRow[]): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const r of rows) {
    const k = r.key.trim();
    if (!k) continue;
    out[k] = r.value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const MCP_EXPOSED_NAME_MAX_LEN = 44;
const MCP_CLIENT_PREFIX_RESERVE = 16;
const MCP_CLIENT_TOTAL_LIMIT = 64;
const MCP_PREFIX_WARN_LEN = 12;

function sanitizePrefix(name: string): string {
  const cleaned = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || 'mcp';
}

function parsePastedMcpJson(raw: string): ManagedMcpServer[] {
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('请输入有效的 JSON 对象');
  }
  let entriesObj: Record<string, unknown> = parsed;
  if (parsed.mcpServers && typeof parsed.mcpServers === 'object' && !Array.isArray(parsed.mcpServers)) {
    entriesObj = parsed.mcpServers as Record<string, unknown>;
  } else if (parsed.mcp && typeof parsed.mcp === 'object' && !Array.isArray(parsed.mcp)) {
    entriesObj = parsed.mcp as Record<string, unknown>;
  }

  const out: ManagedMcpServer[] = [];
  const now = Date.now();
  let idx = 0;

  for (const [name, val] of Object.entries(entriesObj)) {
    if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
    const rec = val as Record<string, unknown>;
    const cleanName = name.trim();
    if (!cleanName || cleanName.toLowerCase() === 'servicedeck') continue;

    const url =
      (typeof rec.url === 'string' && rec.url.trim()) ||
      (typeof rec.httpUrl === 'string' && rec.httpUrl.trim()) ||
      (typeof rec.serverUrl === 'string' && rec.serverUrl.trim()) ||
      '';

    let command = '';
    let args: string[] = [];
    if (Array.isArray(rec.command)) {
      const strs = rec.command.filter((x): x is string => typeof x === 'string');
      if (strs.length > 0) {
        command = strs[0];
        args = strs.slice(1);
      }
    } else if (typeof rec.command === 'string') {
      command = rec.command.trim();
      if (Array.isArray(rec.args)) {
        args = rec.args.filter((x): x is string => typeof x === 'string');
      }
    }

    const toStringMap = (src: unknown): Record<string, string> | undefined => {
      if (!src || typeof src !== 'object' || Array.isArray(src)) return undefined;
      const m: Record<string, string> = {};
      for (const [k, v] of Object.entries(src as Record<string, unknown>)) {
        if (v !== undefined && v !== null) m[k] = String(v);
      }
      return Object.keys(m).length > 0 ? m : undefined;
    };

    if (command) {
      out.push({
        id: `mcp-paste-${now}-${idx++}`,
        name: cleanName,
        transport: 'stdio',
        enabled: rec.disabled !== true && rec.enabled !== false,
        command,
        args: args.length > 0 ? args : undefined,
        env: toStringMap(rec.env ?? rec.environment),
        updatedAt: now,
      });
    } else if (url) {
      out.push({
        id: `mcp-paste-${now}-${idx++}`,
        name: cleanName,
        transport: 'http',
        enabled: rec.disabled !== true && rec.enabled !== false,
        url,
        headers: toStringMap(rec.headers),
        updatedAt: now,
      });
    }
  }
  return out;
}

function formatRelativeTime(ts?: number): string {
  if (!ts) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return `${diffSec} 秒前`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} 小时前`;
  return `${Math.floor(diffHr / 24)} 天前`;
}

export const McpHubPanel: React.FC<McpHubPanelProps> = ({
  mcpEnabled,
  mcpMode,
  onMcpConfigChanged,
  onOpenBuiltinMcpSettings,
  onShowToast,
}) => {
  const { tr } = useI18n();
  const [hub, setHub] = useState<McpHubConfig>({ servers: [] });
  const [gateway, setGateway] = useState<McpGatewaySummary>({
    enabled: true,
    endpoint: 'http://127.0.0.1:19527/mcp',
    authToken: '',
    builtinToolCount: mcpMode === 'full' ? 16 : 8,
    upstreamToolCount: 0,
    connectedServerCount: 0,
    enabledServerCount: 0,
  });
  const [statuses, setStatuses] = useState<Record<string, McpUpstreamServerStatus>>({});
  const [clients, setClients] = useState<McpGatewayClientStatus[]>([]);
  const [activeSubTab, setActiveSubTab] = useState<'clients' | 'upstreams'>('clients');
  const [refreshingClients, setRefreshingClients] = useState(false);
  const [busyClientId, setBusyClientId] = useState<string | null>(null);
  const [batchInjecting, setBatchInjecting] = useState(false);
  const [probeResult, setProbeResult] = useState<McpGatewayProbeResult | null>(null);
  const [probingGateway, setProbingGateway] = useState(false);
  const [togglingGateway, setTogglingGateway] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [importing, setImporting] = useState(false);
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [filterMode, setFilterMode] = useState<'all' | 'enabled' | 'disabled' | 'stdio' | 'http'>('all');
  const [showTemplates, setShowTemplates] = useState(false);
  const [installingTemplateName, setInstallingTemplateName] = useState<string | null>(null);
  const [showGatewayGuide, setShowGatewayGuide] = useState(false);
  const [snippetTab, setSnippetTab] = useState<'antigravity' | 'json' | 'claude' | 'qoder' | 'codex'>('antigravity');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [expandedServerIds, setExpandedServerIds] = useState<Set<string>>(new Set());
  const [expandedErrorIds, setExpandedErrorIds] = useState<Set<string>>(new Set());
  const hasMountedRef = useRef(false);

  // Add/Edit Modal state
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState('');
  const [draftDesc, setDraftDesc] = useState('');
  const [draftTransport, setDraftTransport] = useState<McpServerTransport>('stdio');
  const [draftCommand, setDraftCommand] = useState('npx');
  const [draftArgsText, setDraftArgsText] = useState('');
  const [draftEnvRows, setDraftEnvRows] = useState<KvRow[]>([]);
  const [draftUrl, setDraftUrl] = useState('');
  const [draftHeaderRows, setDraftHeaderRows] = useState<KvRow[]>([]);
  const [revealSecrets, setRevealSecrets] = useState(false);
  const [draftConfigHint, setDraftConfigHint] = useState<string | null>(null);
  const [editorErr, setEditorErr] = useState<string | null>(null);

  // Paste JSON modal
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [pasteErr, setPasteErr] = useState<string | null>(null);

  const loadHub = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.getMcpHub();
      setHub(res.hub || { servers: [] });
      setGateway(res.gateway);
      setStatuses(res.statuses || {});
      setClients(res.clients || []);
    } catch (err: unknown) {
      onShowToast?.(
        tr(`加载 MCP 网关失败: ${err instanceof Error ? err.message : String(err)}`, 'Failed to load MCP Gateway'),
        true
      );
    } finally {
      setLoading(false);
    }
  }, [onShowToast, tr]);

  const handleToggleGateway = useCallback(
    async (nextEnabled: boolean) => {
      if (togglingGateway) return;
      setTogglingGateway(true);
      try {
        const res = await api.updateMcpConfig({
          enabled: nextEnabled,
          mode: mcpMode || 'readonly',
          modeConfirmedByUser: true,
        });
        onMcpConfigChanged?.(res.config);
        setGateway((prev) => ({ ...prev, enabled: res.config.enabled }));
        if (!res.config.enabled) {
          setProbeResult(null);
        }
        await loadHub();
        onShowToast?.(
          res.config.enabled
            ? tr('MCP 统一网关已启用', 'MCP Gateway enabled')
            : tr('MCP 统一网关已关闭', 'MCP Gateway disabled')
        );
      } catch (err: unknown) {
        onShowToast?.(
          tr(
            `${nextEnabled ? '启用' : '关闭'} MCP 网关失败: ${err instanceof Error ? err.message : String(err)}`,
            `Failed to ${nextEnabled ? 'enable' : 'disable'} MCP Gateway`
          ),
          true
        );
      } finally {
        setTogglingGateway(false);
      }
    },
    [loadHub, mcpMode, onMcpConfigChanged, onShowToast, togglingGateway, tr]
  );

  const handleRefreshClients = useCallback(async () => {
    setRefreshingClients(true);
    try {
      const res = await api.getMcpHubClients();
      setClients(res.clients || []);
      if (res.gateway) setGateway(res.gateway);
    } catch (err: unknown) {
      onShowToast?.(
        tr(`检测 CLI 状态失败: ${err instanceof Error ? err.message : String(err)}`, 'Failed to scan CLI status'),
        true
      );
    } finally {
      setRefreshingClients(false);
    }
  }, [onShowToast, tr]);

  const handlePingGateway = useCallback(async () => {
    setProbingGateway(true);
    try {
      const res = await api.pingMcpHubGateway();
      setProbeResult(res);
      if (res.ok) {
        onShowToast?.(
          tr(
            `网关连通正常 (${res.latencyMs}ms${res.totalTools !== undefined ? ` · ${res.totalTools} 个工具` : ''})`,
            `Gateway reachable (${res.latencyMs}ms)`
          )
        );
      } else {
        onShowToast?.(
          tr(`网关探测失败: ${res.error || '未知错误'}`, `Gateway probe failed: ${res.error}`),
          true
        );
      }
    } catch (err: unknown) {
      onShowToast?.(
        tr(`网关探测异常: ${err instanceof Error ? err.message : String(err)}`, 'Gateway probe error'),
        true
      );
    } finally {
      setProbingGateway(false);
    }
  }, [onShowToast, tr]);

  const handleInjectClient = useCallback(
    async (client: McpGatewayClientStatus) => {
      setBusyClientId(client.id);
      try {
        const res = await api.injectMcpGatewayToClient(client.id);
        setClients(res.clients || []);
        onShowToast?.(res.message || tr(`已注入 ${client.name}`, `Injected into ${client.name}`));
      } catch (err: unknown) {
        onShowToast?.(
          tr(`注入 ${client.name} 失败: ${err instanceof Error ? err.message : String(err)}`, 'Inject failed'),
          true
        );
      } finally {
        setBusyClientId(null);
      }
    },
    [onShowToast, tr]
  );

  const handleRemoveClient = useCallback(
    async (client: McpGatewayClientStatus) => {
      setBusyClientId(client.id);
      try {
        const res = await api.removeMcpGatewayFromClient(client.id);
        setClients(res.clients || []);
        onShowToast?.(res.message || tr(`已从 ${client.name} 移除`, `Removed from ${client.name}`));
      } catch (err: unknown) {
        onShowToast?.(
          tr(`移除失败: ${err instanceof Error ? err.message : String(err)}`, 'Remove failed'),
          true
        );
      } finally {
        setBusyClientId(null);
      }
    },
    [onShowToast, tr]
  );

  const handleBatchInjectClients = useCallback(
    async (clientIds?: string[], onlyDetected = true) => {
      setBatchInjecting(true);
      try {
        const res = await api.injectMcpGatewayToClientsBatch({ clientIds, onlyDetected });
        setClients(res.clients || []);
        if (res.failedCount === 0) {
          onShowToast?.(
            tr(
              `已一键将 ServiceDeck 网关写入 ${res.injectedCount} 个 CLI / IDE`,
              `Injected gateway into ${res.injectedCount} client(s)`
            )
          );
        } else {
          const failedNames = res.results
            .filter((r) => !r.ok)
            .map((r) => `${r.clientName}: ${r.error || '失败'}`)
            .join('; ');
          onShowToast?.(
            tr(
              `注入完成：成功 ${res.injectedCount} 个，失败 ${res.failedCount} 个（${failedNames}）`,
              `Injected ${res.injectedCount}, failed ${res.failedCount}`
            ),
            true
          );
        }
      } catch (err: unknown) {
        onShowToast?.(
          tr(`批量注入失败: ${err instanceof Error ? err.message : String(err)}`, 'Batch inject failed'),
          true
        );
      } finally {
        setBatchInjecting(false);
      }
    },
    [onShowToast, tr]
  );

  useEffect(() => {
    void loadHub();
  }, [loadHub]);

  // Reload gateway & client link states immediately if MCP settings change in SettingsModal
  useEffect(() => {
    if (!hasMountedRef.current) {
      hasMountedRef.current = true;
      return;
    }
    void loadHub();
  }, [mcpEnabled, mcpMode, loadHub]);

  // Invalidate cached probe result whenever gateway enabled state, endpoint, or auth token changes
  const gatewayFingerprint = `${gateway.enabled ? '1' : '0'}|${gateway.endpoint}|${gateway.authToken}|${mcpMode}|${gateway.upstreamToolCount}`;
  useEffect(() => {
    setProbeResult(null);
  }, [gatewayFingerprint]);

  const persistHub = useCallback(
    async (nextHub: McpHubConfig): Promise<boolean> => {
      setSaving(true);
      try {
        const res = await api.updateMcpHub(nextHub);
        setHub(res.hub || { servers: [] });
        setProbeResult(null);
        setGateway(res.gateway);
        setStatuses(res.statuses || {});
        return true;
      } catch (err: unknown) {
        onShowToast?.(
          tr(`保存失败: ${err instanceof Error ? err.message : String(err)}`, 'Save failed'),
          true
        );
        return false;
      } finally {
        setSaving(false);
      }
    },
    [onShowToast, tr]
  );

  const handleCopy = (key: string, text: string, label: string) => {
    void navigator.clipboard.writeText(text);
    setCopiedKey(key);
    onShowToast?.(tr(`已复制${label}`, `Copied ${label}`));
    setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1800);
  };

  const handleTestServer = async (srv: ManagedMcpServer) => {
    setTestingId(srv.id);
    try {
      const res = await api.testMcpHubServer(srv.id);
      setStatuses((prev) => ({ ...prev, [srv.id]: res.status }));
      setGateway(res.gateway);
      if (res.ok) {
        onShowToast?.(
          tr(
            `「${srv.name}」连接成功，已聚合 ${res.status.tools.length} 个工具 (${res.status.latencyMs ?? 0}ms)`,
            `"${srv.name}" connected (${res.status.tools.length} tools)`
          )
        );
        if (res.status.tools.length > 0) {
          setExpandedServerIds((prev) => new Set(prev).add(srv.id));
        }
      } else {
        setExpandedErrorIds((prev) => new Set(prev).add(srv.id));
        onShowToast?.(
          tr(`「${srv.name}」连接失败: ${res.status.error || '未知错误'}`, `Failed: ${res.status.error}`),
          true
        );
      }
    } catch (err: unknown) {
      onShowToast?.(
        tr(`测试连接失败: ${err instanceof Error ? err.message : String(err)}`, 'Test failed'),
        true
      );
    } finally {
      setTestingId(null);
    }
  };

  const handleRefreshAll = async () => {
    setRefreshingAll(true);
    try {
      const res = await api.refreshMcpHubGateway();
      const nextStatuses = res.statuses || {};
      setStatuses(nextStatuses);
      setGateway(res.gateway);
      const errIds = Object.values(nextStatuses)
        .filter((s) => s.state === 'error')
        .map((s) => s.serverId);
      if (errIds.length > 0) {
        setExpandedErrorIds((prev) => {
          const next = new Set(prev);
          for (const id of errIds) next.add(id);
          return next;
        });
      }
      onShowToast?.(
        tr(
          `刷新完成：${res.gateway.connectedServerCount}/${res.gateway.enabledServerCount} 个上游已连接，共聚合 ${res.gateway.upstreamToolCount} 个工具`,
          `Refreshed: ${res.gateway.connectedServerCount}/${res.gateway.enabledServerCount} connected (${res.gateway.upstreamToolCount} tools)`
        )
      );
    } catch (err: unknown) {
      onShowToast?.(
        tr(`刷新失败: ${err instanceof Error ? err.message : String(err)}`, 'Refresh failed'),
        true
      );
    } finally {
      setRefreshingAll(false);
    }
  };

  const handleToggleEnabled = async (srv: ManagedMcpServer) => {
    const enabling = !srv.enabled;
    const updatedSrv: ManagedMcpServer = { ...srv, enabled: enabling, updatedAt: Date.now() };
    const nextServers = hub.servers.map((s) => (s.id === srv.id ? updatedSrv : s));
    const ok = await persistHub({ ...hub, servers: nextServers });
    if (ok) {
      if (enabling) {
        onShowToast?.(tr(`已启用「${srv.name}」，正在探测工具...`, `Enabled "${srv.name}", connecting...`));
        void handleTestServer(updatedSrv);
      } else {
        onShowToast?.(tr(`已停用「${srv.name}」（本机网关已实时下线该 MCP）`, `Disabled "${srv.name}"`));
      }
    }
  };

  const handleDeleteServer = async (srv: ManagedMcpServer) => {
    if (!window.confirm(tr(`确定从网关移除「${srv.name}」吗？`, `Remove "${srv.name}" from gateway?`))) {
      return;
    }
    const nextServers = hub.servers.filter((s) => s.id !== srv.id);
    const ok = await persistHub({ ...hub, servers: nextServers });
    if (ok) {
      onShowToast?.(tr(`已移除「${srv.name}」`, `Removed "${srv.name}"`));
    }
  };

  const handleDuplicateServer = async (srv: ManagedMcpServer) => {
    let suffix = 2;
    let candidate = `${srv.name}-${suffix}`;
    const names = new Set(hub.servers.map((s) => s.name.toLowerCase()));
    while (names.has(candidate.toLowerCase())) {
      suffix++;
      candidate = `${srv.name}-${suffix}`;
    }
    const copy: ManagedMcpServer = {
      ...srv,
      id: `mcp-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
      name: candidate,
      updatedAt: Date.now(),
    };
    const ok = await persistHub({ ...hub, servers: [...hub.servers, copy] });
    if (ok) {
      onShowToast?.(tr(`已复制为「${candidate}」`, `Duplicated as "${candidate}"`));
    }
  };

  const handleImportFromClis = async () => {
    setImporting(true);
    try {
      const res = await api.importMcpHubFromClients();
      setHub(res.hub || { servers: [] });
      setGateway(res.gateway);
      setStatuses(res.statuses || {});
      if (res.importedCount > 0) {
        onShowToast?.(
          tr(
            `已从本机已有 CLI 汇总导入 ${res.importedCount} 个 MCP${res.skippedCount > 0 ? `（跳过 ${res.skippedCount} 个重复/自身项）` : ''}`,
            `Imported ${res.importedCount} MCP server(s)`
          )
        );
      } else {
        onShowToast?.(tr('扫描完成：未发现新的可导入 MCP 配置', 'No new MCP servers found'));
      }
    } catch (err: unknown) {
      onShowToast?.(
        tr(`扫描导入失败: ${err instanceof Error ? err.message : String(err)}`, 'Import failed'),
        true
      );
    } finally {
      setImporting(false);
    }
  };

  const makeUniqueName = useCallback(
    (base: string) => {
      const clean = base.trim() || 'custom-mcp';
      const existing = new Set(hub.servers.map((s) => s.name.toLowerCase()));
      if (!existing.has(clean.toLowerCase())) return clean;
      let idx = 2;
      while (existing.has(`${clean}-${idx}`.toLowerCase())) idx++;
      return `${clean}-${idx}`;
    },
    [hub.servers]
  );

  const handleQuickInstallTemplate = async (tpl: McpTemplateItem) => {
    setInstallingTemplateName(tpl.name);
    try {
      const uniqueName = makeUniqueName(tpl.name);
      const item: ManagedMcpServer = {
        id: `mcp-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
        name: uniqueName,
        description: tpl.description,
        transport: tpl.transport,
        enabled: true,
        command: tpl.transport === 'stdio' ? tpl.command : undefined,
        args: tpl.transport === 'stdio' && tpl.args?.length ? [...tpl.args] : undefined,
        env: tpl.transport === 'stdio' && tpl.env ? { ...tpl.env } : undefined,
        url: tpl.transport === 'http' ? tpl.url : undefined,
        headers: tpl.transport === 'http' && tpl.headers ? { ...tpl.headers } : undefined,
        updatedAt: Date.now(),
      };
      const ok = await persistHub({ ...hub, servers: [...hub.servers, item] });
      if (ok) {
        onShowToast?.(
          tr(
            `已一键装载「${uniqueName}」并正在探测工具...`,
            `Installed "${uniqueName}", discovering tools...`
          )
        );
        void handleTestServer(item);
      }
    } finally {
      setInstallingTemplateName(null);
    }
  };

  const openAddModal = (template?: McpTemplateItem, customName?: string) => {
    setEditingId(null);
    setDraftName(template ? makeUniqueName(template.name) : customName || '');
    setDraftDesc(template?.description || '');
    setDraftTransport(template?.transport || 'stdio');
    setDraftCommand(template?.command || 'npx');
    setDraftArgsText((template?.args || []).join('\n'));
    setDraftEnvRows(recordToKv(template?.env));
    setDraftUrl(template?.url || '');
    setDraftHeaderRows(recordToKv(template?.headers));
    setDraftConfigHint(template?.configHint || null);
    setRevealSecrets(Boolean(template?.requiresConfig));
    setEditorErr(null);
    setEditorOpen(true);
  };

  const openEditModal = (srv: ManagedMcpServer) => {
    setEditingId(srv.id);
    setDraftName(srv.name);
    setDraftDesc(srv.description || '');
    setDraftTransport(srv.transport);
    setDraftCommand(srv.command || '');
    setDraftArgsText((srv.args || []).join('\n'));
    setDraftEnvRows(recordToKv(srv.env));
    setDraftUrl(srv.url || '');
    setDraftHeaderRows(recordToKv(srv.headers));
    setDraftConfigHint(null);
    setRevealSecrets(false);
    setEditorErr(null);
    setEditorOpen(true);
  };

  const handleSaveEditor = async (e: React.FormEvent) => {
    e.preventDefault();
    setEditorErr(null);
    const name = draftName.trim();
    if (!name) {
      setEditorErr(tr('MCP 名称不能为空', 'Server name is required'));
      return;
    }
    if (name.toLowerCase() === 'servicedeck') {
      setEditorErr(tr('不能使用保留名称 servicedeck', 'Cannot use reserved name "servicedeck"'));
      return;
    }
    const duplicate = hub.servers.find(
      (s) => s.id !== editingId && s.name.toLowerCase() === name.toLowerCase()
    );
    if (duplicate) {
      setEditorErr(tr(`已存在名为「${name}」的 MCP`, `Server "${name}" already exists`));
      return;
    }

    if (draftTransport === 'stdio' && !draftCommand.trim()) {
      setEditorErr(tr('Stdio 模式必须填写启动命令 (command)', 'Command is required for Stdio transport'));
      return;
    }
    if (draftTransport === 'http' && !draftUrl.trim()) {
      setEditorErr(tr('HTTP 模式必须填写远程 URL', 'URL is required for HTTP transport'));
      return;
    }

    const args = draftArgsText
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);

    const existing = editingId ? hub.servers.find((s) => s.id === editingId) : undefined;
    const item: ManagedMcpServer = {
      id: editingId || `mcp-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
      name,
      description: draftDesc.trim() || undefined,
      transport: draftTransport,
      enabled: existing ? existing.enabled : true,
      enabledTools: existing?.enabledTools,
      command: draftTransport === 'stdio' ? draftCommand.trim() : undefined,
      args: draftTransport === 'stdio' && args.length > 0 ? args : undefined,
      env: draftTransport === 'stdio' ? kvToRecord(draftEnvRows) : undefined,
      url: draftTransport === 'http' ? draftUrl.trim() : undefined,
      headers: draftTransport === 'http' ? kvToRecord(draftHeaderRows) : undefined,
      updatedAt: Date.now(),
    };

    const nextServers = editingId
      ? hub.servers.map((s) => (s.id === editingId ? item : s))
      : [...hub.servers, item];

    const ok = await persistHub({ ...hub, servers: nextServers });
    if (ok) {
      setEditorOpen(false);
      onShowToast?.(
        editingId
          ? tr(`已更新「${name}」，网关将自动使用新配置`, `Updated "${name}"`)
          : tr(`已添加「${name}」到本机 MCP 网关`, `Added "${name}" to gateway`)
      );
      if (item.enabled) {
        void handleTestServer(item);
      }
    }
  };

  const handlePasteImport = async () => {
    setPasteErr(null);
    try {
      const parsed = parsePastedMcpJson(pasteText);
      if (parsed.length === 0) {
        setPasteErr(tr('未识别到有效的 MCP 配置项（需包含 command 或 url）', 'No valid MCP entries found'));
        return;
      }
      const existingLower = new Set(hub.servers.map((s) => s.name.toLowerCase()));
      const additions: ManagedMcpServer[] = [];
      let skipped = 0;
      for (const item of parsed) {
        if (existingLower.has(item.name.toLowerCase())) {
          skipped++;
          continue;
        }
        existingLower.add(item.name.toLowerCase());
        additions.push(item);
      }
      if (additions.length === 0) {
        setPasteErr(tr(`解析到的 ${parsed.length} 项均已存在`, 'All parsed servers already exist'));
        return;
      }
      const ok = await persistHub({ ...hub, servers: [...hub.servers, ...additions] });
      if (ok) {
        setPasteOpen(false);
        setPasteText('');
        onShowToast?.(
          tr(
            `已导入 ${additions.length} 个 MCP${skipped > 0 ? `（跳过 ${skipped} 个重复项）` : ''}`,
            `Imported ${additions.length} MCP server(s)`
          )
        );
      }
    } catch (err: unknown) {
      setPasteErr(
        tr(`JSON 解析失败: ${err instanceof Error ? err.message : String(err)}`, 'Invalid JSON')
      );
    }
  };

  const gatewaySnippets = useMemo(() => {
    const tok = gateway.authToken || '<YOUR_SERVICEDECK_TOKEN>';
    return {
      antigravity: JSON.stringify(
        {
          mcpServers: {
            servicedeck: {
              serverUrl: gateway.endpoint,
              headers: {
                Authorization: `Bearer ${tok}`,
              },
            },
          },
        },
        null,
        2
      ),
      json: JSON.stringify(
        {
          mcpServers: {
            servicedeck: {
              type: 'http',
              url: gateway.endpoint,
              headers: {
                Authorization: `Bearer ${tok}`,
              },
            },
          },
        },
        null,
        2
      ),
      claude: `claude mcp add --transport http servicedeck ${gateway.endpoint} --header "Authorization: Bearer ${tok}"`,
      qoder: `qodercli mcp add -s user -t http servicedeck ${gateway.endpoint} -H "Authorization: Bearer ${tok}"`,
      codex: `[mcp_servers.servicedeck]\nurl = "${gateway.endpoint}"\nhttp_headers = { Authorization = "Bearer ${tok}" }`,
    };
  }, [gateway.endpoint, gateway.authToken]);

  const existingServerNames = useMemo(
    () => new Set(hub.servers.map((s) => s.name.toLowerCase())),
    [hub.servers]
  );

  const filteredServers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return hub.servers.filter((s) => {
      if (filterMode === 'enabled' && !s.enabled) return false;
      if (filterMode === 'disabled' && s.enabled) return false;
      if (filterMode === 'stdio' && s.transport !== 'stdio') return false;
      if (filterMode === 'http' && s.transport !== 'http') return false;
      if (!q) return true;
      const st = statuses[s.id];
      return (
        s.name.toLowerCase().includes(q) ||
        (s.description || '').toLowerCase().includes(q) ||
        (s.command || '').toLowerCase().includes(q) ||
        (s.url || '').toLowerCase().includes(q) ||
        (s.args || []).join(' ').toLowerCase().includes(q) ||
        (st?.tools || []).some((t) => t.name.toLowerCase().includes(q))
      );
    });
  }, [hub.servers, searchQuery, filterMode, statuses]);

  const totalExposedTools = gateway.builtinToolCount + gateway.upstreamToolCount;
  const clientSummary = useMemo(() => {
    const total = clients.length;
    const detected = clients.filter((c) => c.detected).length;
    const installed = clients.filter((c) => c.installed).length;
    const aligned = clients.filter(
      (c) =>
        c.installed &&
        c.enabledInClient &&
        c.transport === 'http' &&
        c.urlMatches &&
        c.tokenMatches
    ).length;
    const outdated = clients.filter((c) => c.connectionState === 'needs_update').length;
    return { total, detected, installed, aligned, outdated };
  }, [clients]);

  const toggleExpandTools = (id: string) => {
    setExpandedServerIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <div className="flex flex-col h-full min-h-0 bg-[#181a1f] text-[#e6e8ee]">
      {/* Compact Gateway Header + Endpoint + Live Status Strip */}
      <div className="shrink-0 bg-[#1f222a] border-b border-white/[0.07]">
        {/* Row 1: Title, Gateway State, Endpoint & Core Gateway Controls */}
        <div className="px-4 pt-2.5 pb-2 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <div className="w-7 h-7 rounded-lg bg-[#3574f0]/20 border border-[#3574f0]/40 flex items-center justify-center shrink-0">
              <Plug className="w-4 h-4 text-[#70b8ff]" />
            </div>
            <h1 className="text-[14px] font-semibold text-white whitespace-nowrap">
              {tr('MCP 统一网关管理', 'Unified MCP Gateway')}
            </h1>

            {gateway.enabled ? (
              <span className="px-2 py-0.5 rounded-full bg-[#4ade80]/12 border border-[#4ade80]/30 text-[12px] font-medium text-[#4ade80] inline-flex items-center gap-1.5 whitespace-nowrap">
                <span className="w-1.5 h-1.5 rounded-full bg-[#4ade80] status-glow-green" />
                {tr('网关运行中', 'Gateway Active')}
              </span>
            ) : (
              <span className="px-2 py-0.5 rounded-full bg-[#f87171]/15 border border-[#f87171]/35 text-[12px] font-medium text-[#f87171] inline-flex items-center gap-1.5 whitespace-nowrap">
                <span className="w-1.5 h-1.5 rounded-full bg-[#f87171]" />
                {tr('网关已关闭', 'Gateway Off')}
              </span>
            )}

            <div className="inline-flex items-center gap-1 bg-[#12141a] border border-white/[0.08] rounded-lg pl-2 pr-1 h-[30px] max-w-full">
              <Radio className="w-3.5 h-3.5 text-[#70b8ff] shrink-0" />
              <code
                className="font-mono text-[12px] text-[#70b8ff] truncate max-w-[22rem]"
                title={gateway.endpoint}
              >
                {gateway.endpoint}
              </code>
              <button
                type="button"
                onClick={() => handleCopy('url', gateway.endpoint, tr('网关地址', 'Endpoint URL'))}
                title={tr('复制网关地址', 'Copy Gateway URL')}
                className="px-1.5 h-[24px] rounded hover:bg-[#323744] text-[#9aa0ae] hover:text-white inline-flex items-center gap-1 text-[11px] cursor-pointer transition-colors shrink-0"
              >
                {copiedKey === 'url' ? (
                  <Check className="w-3 h-3 text-[#4ade80]" />
                ) : (
                  <Copy className="w-3 h-3" />
                )}
                <span className="hidden sm:inline">{tr('复制', 'Copy')}</span>
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
            {gateway.enabled ? (
              <button
                type="button"
                disabled={togglingGateway}
                onClick={() => void handleToggleGateway(false)}
                title={tr('直接关闭本机 MCP 统一网关', 'Disable local MCP Gateway')}
                className="sd-press px-3 h-[30px] rounded-full bg-[var(--err-container)] hover:brightness-110 disabled:opacity-50 text-[var(--err-text)] text-[12px] font-medium inline-flex items-center gap-1.5 cursor-pointer"
              >
                {togglingGateway ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <PowerOff className="w-3.5 h-3.5" />
                )}
                <span>{tr('关闭网关', 'Disable Gateway')}</span>
              </button>
            ) : (
              <button
                type="button"
                disabled={togglingGateway}
                onClick={() => void handleToggleGateway(true)}
                title={tr('直接启用本机 MCP 统一网关', 'Enable local MCP Gateway')}
                className="sd-press sd-solid-cta px-3.5 h-[30px] rounded-full bg-[var(--accent)] hover:bg-[var(--accent-hover)] disabled:opacity-50 text-white text-[12px] font-medium inline-flex items-center gap-1.5 cursor-pointer shadow-sm"
              >
                {togglingGateway ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Power className="w-3.5 h-3.5" />
                )}
                <span>{tr('启用网关', 'Enable Gateway')}</span>
              </button>
            )}
            <button
              type="button"
              disabled={!gateway.enabled || probingGateway}
              onClick={() => void handlePingGateway()}
              title={
                gateway.enabled
                  ? tr('向本机 /mcp 端口发起真实 JSON-RPC 握手并获取工具数', 'Probe local /mcp endpoint via JSON-RPC')
                  : tr('网关已关闭，请先启用网关后再检测连通', 'Enable gateway before probing')
              }
              className="sd-press px-3 h-[30px] rounded-full bg-[var(--surface-3)] hover:bg-[var(--surface-hover)] disabled:opacity-45 disabled:cursor-not-allowed text-[12px] text-[var(--text-primary)] inline-flex items-center gap-1.5 cursor-pointer"
            >
              {probingGateway ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--accent-text)]" />
              ) : (
                <Activity className="w-3.5 h-3.5 text-[var(--ok-text)]" />
              )}
              <span>{tr('检测网关连通', 'Ping Gateway')}</span>
            </button>
            <button
              type="button"
              onClick={() => setShowGatewayGuide(true)}
              className="sd-press px-3 h-[30px] rounded-full bg-[var(--surface-3)] hover:bg-[var(--surface-hover)] text-[12px] text-[var(--text-primary)] inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Code2 className="w-3.5 h-3.5 text-[var(--accent-text)]" />
              <span>{tr('手动配置', 'Manual Config')}</span>
            </button>
            {onOpenBuiltinMcpSettings && (
              <button
                type="button"
                onClick={onOpenBuiltinMcpSettings}
                className="sd-press px-3 h-[30px] rounded-full bg-[var(--surface-3)] hover:bg-[var(--surface-hover)] text-[12px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Settings2 className="w-3.5 h-3.5" />
                <span>{tr('网关设置', 'Settings')}</span>
              </button>
            )}
          </div>
        </div>

        {/* Row 2: Three Distinct Status Metrics (Configured / Config Alignment / Live Reachability) */}
        <div className="px-4 pb-2.5 flex flex-wrap items-center gap-2 text-[12px]">
          {/* 1. Written Client Configs ("已接入" — exact same count & explicit denominator as client list) */}
          <span className="px-2.5 py-0.5 rounded-md bg-[#21242c] border border-white/[0.07] text-[#e6e8ee] inline-flex items-center gap-1.5">
            <span className="text-[#9aa0ae]">{tr('已写入配置', 'Configured')}</span>
            <span className="font-mono font-medium">
              {clientSummary.installed}/{clientSummary.total} {tr('支持', 'supported')}
            </span>
            <span className="text-[#9aa0ae]">
              {clientSummary.detected > 0
                ? tr(`（已检测 ${clientSummary.detected}）`, `(${clientSummary.detected} detected)`)
                : tr('（未发现本机客户端）', '(none detected)')}
            </span>
          </span>

          {/* 2. Config Alignment with Current Gateway */}
          <span
            className={`px-2.5 py-0.5 rounded-md border inline-flex items-center gap-1.5 ${
              clientSummary.outdated > 0
                ? 'bg-[#fbbf24]/12 border-[#fbbf24]/35 text-[#fbbf24]'
                : clientSummary.installed > 0
                  ? 'bg-[#4ade80]/10 border-[#4ade80]/28 text-[#4ade80]'
                  : 'bg-[#21242c] border-white/[0.07] text-[#9aa0ae]'
            }`}
          >
            <span>{tr('配置一致', 'Config Match')}</span>
            <span className="font-mono font-medium">
              {clientSummary.installed === 0
                ? '—'
                : `${clientSummary.aligned}/${clientSummary.installed}`}
            </span>
            {clientSummary.outdated > 0 && (
              <span>{tr(`· ${clientSummary.outdated} 需更新`, `· ${clientSummary.outdated} outdated`)}</span>
            )}
          </span>

          {/* 3. Live Gateway Reachability (and tool exposure ONLY when gateway is enabled) */}
          {!gateway.enabled ? (
            <span className="px-2.5 py-0.5 rounded-md bg-[#472128] border border-[#f87171]/35 text-[#fca5a5] inline-flex items-center gap-1.5">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-[#f87171]" />
              <span>{tr('网关已关闭 · 工具未对外暴露', 'Gateway off · tools not exposed')}</span>
            </span>
          ) : probeResult ? (
            <span
              className={`px-2.5 py-0.5 rounded-md border inline-flex items-center gap-1.5 ${
                probeResult.ok
                  ? 'bg-[#4ade80]/10 border-[#4ade80]/30 text-[#4ade80]'
                  : 'bg-[#472128] border-[#f87171]/35 text-[#fca5a5]'
              }`}
            >
              {probeResult.ok ? (
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
              ) : (
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-[#f87171]" />
              )}
              <span>
                {probeResult.ok
                  ? tr(
                      `实测连通 ${probeResult.latencyMs}ms${
                        probeResult.totalTools !== undefined
                          ? ` · 实测 ${probeResult.totalTools} 工具`
                          : ''
                      }`,
                      `Reachable ${probeResult.latencyMs}ms${
                        probeResult.totalTools !== undefined
                          ? ` · ${probeResult.totalTools} tools`
                          : ''
                      }`
                    )
                  : tr(
                      `连通失败：${probeResult.error || '未知错误'}`,
                      `Probe failed: ${probeResult.error || 'Unknown'}`
                    )}
              </span>
            </span>
          ) : (
            <span className="px-2.5 py-0.5 rounded-md bg-[#21242c] border border-white/[0.07] text-[#9aa0ae] inline-flex items-center gap-1.5">
              <Wrench className="w-3.5 h-3.5 text-[#70b8ff]" />
              <span>
                {tr(
                  `实测连通：未检测 · 预计 ${totalExposedTools} 工具（内置 ${gateway.builtinToolCount} + 上游 ${gateway.upstreamToolCount}）`,
                  `Reachability: untested · ${totalExposedTools} tools (${gateway.builtinToolCount} built-in + ${gateway.upstreamToolCount} upstream)`
                )}
              </span>
            </span>
          )}

          {gateway.enabled && gateway.lastCallAt && (
            <span className="px-2 py-0.5 rounded-md bg-[#21242c] border border-white/[0.07] text-[#9aa0ae] inline-flex items-center gap-1.5">
              <span className="w-1.5 h-1.5 rounded-full bg-[#4ade80]" />
              {tr(
                `最近调用 ${formatRelativeTime(gateway.lastCallAt)}（${gateway.recentCallCount ?? 0} 次）`,
                `Last call ${formatRelativeTime(gateway.lastCallAt)} (${gateway.recentCallCount ?? 0})`
              )}
            </span>
          )}
        </div>

        {/* Row 3: Primary Task Switcher Tabs — Always Visible Without Scrolling */}
        <div className="px-4 flex items-center gap-1 border-t border-white/[0.06] bg-[#21242c]">
          <button
            type="button"
            role="tab"
            aria-selected={activeSubTab === 'clients'}
            onClick={() => setActiveSubTab('clients')}
            className={`px-3.5 h-[36px] text-[13px] font-medium inline-flex items-center gap-2 border-b-2 cursor-pointer transition-colors ${
              activeSubTab === 'clients'
                ? 'border-[#3574f0] text-white'
                : 'border-transparent text-[#9aa0ae] hover:text-white'
            }`}
          >
            <PlugZap className="w-4 h-4 text-[#70b8ff]" />
            <span>{tr('客户端接入', 'Client Connections')}</span>
            <span
              className={`px-1.5 py-0.5 rounded-full text-[11px] font-mono ${
                clientSummary.outdated > 0
                  ? 'bg-[#fbbf24]/15 text-[#fbbf24]'
                  : 'bg-white/[0.07] text-[#9aa0ae]'
              }`}
            >
              {clientSummary.installed}/{clientSummary.total}
            </span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeSubTab === 'upstreams'}
            onClick={() => setActiveSubTab('upstreams')}
            className={`px-3.5 h-[36px] text-[13px] font-medium inline-flex items-center gap-2 border-b-2 cursor-pointer transition-colors ${
              activeSubTab === 'upstreams'
                ? 'border-[#3574f0] text-white'
                : 'border-transparent text-[#9aa0ae] hover:text-white'
            }`}
          >
            <Server className="w-4 h-4 text-[#c77dbb]" />
            <span>{tr('上游 MCP', 'Upstream MCPs')}</span>
            <span className="px-1.5 py-0.5 rounded-full text-[11px] font-mono bg-white/[0.07] text-[#9aa0ae]">
              {gateway.enabledServerCount}/{hub.servers.length}
            </span>
          </button>
        </div>
      </div>

      {/* Scrollable Active Tab Workspace */}
      <div className="flex-1 min-h-0 overflow-y-auto p-4">
        {probeResult && (
          <McpGatewayProbeCard
            probeResult={probeResult}
            probing={probingGateway}
            onRerun={() => void handlePingGateway()}
            onDismiss={() => setProbeResult(null)}
          />
        )}
        {activeSubTab === 'clients' ? (
          <McpGatewayClientsSection
            clients={clients}
            gateway={gateway}
            loading={loading}
            refreshingClients={refreshingClients}
            busyClientId={busyClientId}
            batchInjecting={batchInjecting}
            onRefreshClients={() => void handleRefreshClients()}
            onInjectClient={(c) => void handleInjectClient(c)}
            onRemoveClient={(c) => void handleRemoveClient(c)}
            onBatchInject={(ids, onlyDetected) => void handleBatchInjectClients(ids, onlyDetected)}
            togglingGateway={togglingGateway}
            onToggleGateway={(nextEnabled) => void handleToggleGateway(nextEnabled)}
            onOpenGatewaySettings={onOpenBuiltinMcpSettings}
            onOpenManualGuide={() => setShowGatewayGuide(true)}
            onCopyPath={(p) => handleCopy(`path-${p}`, p, tr('配置文件路径', 'config path'))}
          />
        ) : (
          /* Managed Upstream MCP Servers Tab */
          <section className="space-y-3">
            {/* Contextual Upstream Actions Bar */}
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <div className="flex items-center gap-0.5 bg-[#21242c] p-0.5 rounded-lg border border-white/[0.07] text-[12px]">
                  {(
                    [
                      ['all', tr('全部', 'All')],
                      ['enabled', tr('已启用', 'Enabled')],
                      ['disabled', tr('已停用', 'Disabled')],
                      ['stdio', 'Stdio'],
                      ['http', 'HTTP'],
                    ] as const
                  ).map(([k, label]) => (
                    <button
                      key={k}
                      type="button"
                      onClick={() => setFilterMode(k)}
                      className={`px-2.5 h-[28px] rounded-md cursor-pointer transition-colors ${
                        filterMode === k
                          ? 'bg-[#3574f0]/22 text-[#70b8ff] font-medium'
                          : 'text-[#9aa0ae] hover:text-white'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                <div className="flex items-center gap-1.5 px-2.5 h-[30px] rounded-lg bg-[#12141a] border border-white/[0.08] focus-within:border-[#3574f0] w-56">
                  <Search className="w-3.5 h-3.5 text-[#7c8393] shrink-0" />
                  <input
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder={tr('搜索 MCP 名称、命令或工具...', 'Search MCP servers or tools...')}
                    className="bg-transparent text-[12px] text-[#e6e8ee] placeholder-[#666c7a] outline-none flex-1 min-w-0"
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      onClick={() => setSearchQuery('')}
                      className="text-[#7c8393] hover:text-white cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setShowTemplates((v) => !v)}
                  className={`px-2.5 h-[30px] rounded-lg border text-[12px] inline-flex items-center gap-1.5 cursor-pointer transition-colors ${
                    showTemplates
                      ? 'bg-[#3574f0]/20 border-[#3574f0] text-[#70b8ff] font-medium'
                      : 'bg-[#282c35] hover:bg-[#323744] border-white/[0.08] text-[#e6e8ee]'
                  }`}
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  <span>{tr('模板市场', 'Templates')}</span>
                </button>
                <button
                  type="button"
                  disabled={importing}
                  onClick={() => void handleImportFromClis()}
                  title={tr('从本机已有 CLI 配置一次性导入上游 MCP', 'Import existing MCPs from local CLIs')}
                  className="px-2.5 h-[30px] rounded-lg bg-[#282c35] hover:bg-[#323744] disabled:opacity-50 border border-white/[0.08] text-[12px] text-[#e6e8ee] inline-flex items-center gap-1.5 cursor-pointer transition-colors"
                >
                  {importing ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Download className="w-3.5 h-3.5 text-[#70b8ff]" />
                  )}
                  <span>{tr('扫描导入', 'Import')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setPasteErr(null);
                    setPasteOpen(true);
                  }}
                  className="px-2.5 h-[30px] rounded-lg bg-[#282c35] hover:bg-[#323744] border border-white/[0.08] text-[12px] text-[#e6e8ee] inline-flex items-center gap-1.5 cursor-pointer transition-colors"
                >
                  <ClipboardPaste className="w-3.5 h-3.5 text-[#c77dbb]" />
                  <span>{tr('粘贴 JSON', 'Paste JSON')}</span>
                </button>
                <button
                  type="button"
                  disabled={refreshingAll || hub.servers.length === 0}
                  onClick={() => void handleRefreshAll()}
                  className="px-2.5 h-[30px] rounded-lg bg-[#282c35] hover:bg-[#323744] disabled:opacity-40 border border-white/[0.08] text-[12px] text-[#e6e8ee] inline-flex items-center gap-1.5 cursor-pointer transition-colors"
                >
                  <RefreshCw className={`w-3.5 h-3.5 text-[#4ade80] ${refreshingAll ? 'animate-spin' : ''}`} />
                  <span>{tr('刷新连接', 'Refresh All')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => openAddModal()}
                  className="px-3 h-[30px] rounded-lg bg-[#3574f0] hover:bg-[#4582f7] text-white text-[12px] font-medium inline-flex items-center gap-1.5 cursor-pointer shadow-sm transition-colors"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>{tr('添加 MCP', 'Add MCP')}</span>
                </button>
              </div>
            </div>

            {/* Searchable MCP Template Gallery */}
            {(showTemplates || hub.servers.length === 0) && (
              <McpTemplatesGallery
                existingNames={existingServerNames}
                installingTemplateName={installingTemplateName}
                onQuickInstall={(tpl) => void handleQuickInstallTemplate(tpl)}
                onCustomizeInstall={(tpl) => openAddModal(tpl)}
                onCreateCustom={(prefillName) => openAddModal(undefined, prefillName)}
                onClose={hub.servers.length > 0 ? () => setShowTemplates(false) : undefined}
              />
            )}

            {/* Server Cards */}
            {loading ? (
              <div className="py-12 flex items-center justify-center gap-2 text-[12px] text-[#7c8393]">
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>{tr('正在加载 MCP 网关...', 'Loading MCP gateway...')}</span>
              </div>
            ) : filteredServers.length === 0 ? (
              <div className="py-10 px-4 rounded-xl bg-[#21242c] border border-dashed border-white/[0.12] text-center space-y-2">
                <Plug className="w-8 h-8 text-[#7c8393] mx-auto opacity-50" />
                <div className="text-[13.5px] font-medium text-white">
                  {hub.servers.length === 0
                    ? tr('还没有接入上游 MCP Server', 'No upstream MCP servers yet')
                    : tr('没有符合筛选条件的 MCP Server', 'No matching MCP servers')}
                </div>
                <div className="text-[12px] text-[#9aa0ae] max-w-md mx-auto">
                  {tr(
                    '点击上方「添加 MCP」、「粘贴 JSON」、「扫描导入」或从模板市场选择，将常用 MCP 托管到本机统一网关。',
                    'Add or import your MCP servers here. ServiceDeck will aggregate their tools through one local gateway.'
                  )}
                </div>
              </div>
            ) : (
            <div className="space-y-2.5">
              {filteredServers.map((srv) => {
                const st = statuses[srv.id];
                const state = !srv.enabled ? 'disabled' : st?.state || 'idle';
                const tools = st?.tools || [];
                const isolatedCount = tools.filter(t => t.schemaValid === false).length;
                const exposedCount = tools.filter(
                  t => t.schemaValid !== false && (!srv.enabledTools || srv.enabledTools.includes(t.name))
                ).length;
                const shortenedToolsCount = tools.filter(t => t.nameShortened).length;
                const isExpanded = expandedServerIds.has(srv.id);
                const isTesting = testingId === srv.id;
                const prefix = st?.prefix || sanitizePrefix(srv.name);
                const envCount = Object.keys(srv.env || {}).length;
                const hdrCount = Object.keys(srv.headers || {}).length;
                const endpointPreview =
                  srv.transport === 'http'
                    ? srv.url || ''
                    : [srv.command || '', ...(srv.args || [])].join(' ').trim();

                return (
                  <div
                    key={srv.id}
                    className={`sd-card-fluid rounded-[18px] bg-[var(--surface-2)] border border-[var(--border-subtle)] overflow-hidden ${
                      srv.enabled ? 'hover:border-[var(--border-strong)]' : 'opacity-65'
                    }`}
                  >
                    <div className="p-3.5 flex flex-wrap items-start justify-between gap-3">
                      <div className="flex items-start gap-3 min-w-0 flex-1">
                        {/* Material 3 Elastic Enable Toggle Switch */}
                        <M3Switch
                          checked={srv.enabled}
                          disabled={saving}
                          onChange={() => void handleToggleEnabled(srv)}
                          title={
                            srv.enabled
                              ? tr('点击停用（网关将实时下线该 MCP 的工具）', 'Disable')
                              : tr('点击启用（网关将实时暴露该 MCP 的工具）', 'Enable')
                          }
                          className="mt-0.5"
                        />

                        <div className="min-w-0 flex-1 space-y-1.5">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-[13px] font-mono font-semibold text-white">
                              {srv.name}
                            </span>

                            {/* Transport Pill */}
                            <span
                              className={`px-1.5 py-[1px] rounded text-[10px] font-mono uppercase inline-flex items-center gap-1 ${
                                srv.transport === 'http'
                                  ? 'bg-[#3574f0]/15 text-[#70b8ff] border border-[#3574f0]/30'
                                  : 'bg-[#4ade80]/12 text-[#4ade80] border border-[#4ade80]/28'
                              }`}
                            >
                              {srv.transport === 'http' ? (
                                <Globe className="w-2.5 h-2.5" />
                              ) : (
                                <Terminal className="w-2.5 h-2.5" />
                              )}
                              {srv.transport}
                            </span>

                            {/* Live Gateway Connection State */}
                            {state === 'connected' && (
                              <span className="px-1.5 py-[1px] rounded bg-[#4ade80]/12 border border-[#4ade80]/30 text-[10.5px] text-[#4ade80] inline-flex items-center gap-1">
                                <CheckCircle2 className="w-3 h-3" />
                                {tr(`已连接 · 已公开 ${exposedCount}/${tools.length} 个工具`, `Connected · ${exposedCount}/${tools.length} tools exposed`)}
                                {st?.latencyMs !== undefined && ` (${st.latencyMs}ms)`}
                              </span>
                            )}
                            {state === 'connecting' && (
                              <span className="px-1.5 py-[1px] rounded bg-[#3574f0]/15 border border-[#3574f0]/30 text-[10.5px] text-[#70b8ff] inline-flex items-center gap-1">
                                <Loader2 className="w-3 h-3 animate-spin" />
                                {tr('正在探测工具...', 'Connecting...')}
                              </span>
                            )}
                            {state === 'error' && (
                              <span className="px-1.5 py-[1px] rounded bg-[#472128] border border-[#f75464]/35 text-[10.5px] text-[#ff8b96] inline-flex items-center gap-1">
                                <AlertTriangle className="w-3 h-3" />
                                {tr('连接失败', 'Error')}
                              </span>
                            )}
                            {state === 'idle' && (
                              <span className="px-1.5 py-[1px] rounded bg-[#282c35] border border-white/[0.08] text-[10.5px] text-[#9aa0ae]">
                                {tr('待连接（调用时自动拉起）', 'Idle (lazy start)')}
                              </span>
                            )}
                            {state === 'disabled' && (
                              <span className="px-1.5 py-[1px] rounded bg-[#282c35] border border-white/[0.08] text-[10.5px] text-[#7c8393]">
                                {tr('已停用', 'Disabled')}
                              </span>
                            )}

                            <span
                              title={
                                prefix.length > MCP_PREFIX_WARN_LEN
                                  ? tr(
                                      `前缀长度 ${prefix.length} 字符（建议 ≤${MCP_PREFIX_WARN_LEN} 字符），若叠加工具名超过 ${MCP_EXPOSED_NAME_MAX_LEN} 字符，网关将自动缩略以防止客户端 64 字符超限`,
                                      `Prefix is ${prefix.length} chars (recommended <= ${MCP_PREFIX_WARN_LEN}). Long combined names > ${MCP_EXPOSED_NAME_MAX_LEN} chars are auto-shortened to stay within the 64-char client limit.`
                                    )
                                  : undefined
                              }
                              className={`px-1.5 py-[1px] rounded text-[10px] font-mono inline-flex items-center gap-1 ${
                                prefix.length > MCP_PREFIX_WARN_LEN
                                  ? 'bg-[#e5c07b]/12 border border-[#e5c07b]/35 text-[#f0c674]'
                                  : 'bg-[#181a1f] border border-white/[0.06] text-[#7c8393]'
                              }`}
                            >
                              {prefix}__*
                              {prefix.length > MCP_PREFIX_WARN_LEN && (
                                <AlertTriangle className="w-2.5 h-2.5 shrink-0" />
                              )}
                            </span>
                            {shortenedToolsCount > 0 && (
                              <span
                                title={tr(
                                  `该上游有 ${shortenedToolsCount} 个工具拼接前缀后超过 ${MCP_EXPOSED_NAME_MAX_LEN} 字符（叠加如 mcp_servicedeck_ 等 ${MCP_CLIENT_PREFIX_RESERVE} 字符客户端前缀会超 ${MCP_CLIENT_TOTAL_LIMIT} 字符上限）。已自动保留关键编号与语义并缩略至 ≤${MCP_EXPOSED_NAME_MAX_LEN} 字符，调用时无损转发至原工具名。`,
                                  `${shortenedToolsCount} tool(s) exceeded ${MCP_EXPOSED_NAME_MAX_LEN} chars and were auto-shortened (keeping key IDs/semantics) so client-prefixed names stay <= ${MCP_CLIENT_TOTAL_LIMIT} chars. tools/call transparently maps back to the original upstream tool.`
                                )}
                                className="px-1.5 py-[1px] rounded bg-[#e5c07b]/14 border border-[#e5c07b]/35 text-[10.5px] text-[#f0c674] inline-flex items-center gap-1"
                              >
                                <AlertTriangle className="w-3 h-3 shrink-0" />
                                {tr(
                                  `已缩略 ${shortenedToolsCount} 个超长工具名 (≤${MCP_EXPOSED_NAME_MAX_LEN})`,
                                  `${shortenedToolsCount} shortened (≤${MCP_EXPOSED_NAME_MAX_LEN})`
                                )}
                              </span>
                            )}
                            {isolatedCount > 0 && (
                              <span
                                title={tr(
                                  `有 ${isolatedCount} 个工具因 inputSchema 不符合 MCP/Antigravity 规范已被安全隔离，不影响其余 ${exposedCount} 个正常工具使用`,
                                  `${isolatedCount} tool(s) isolated due to invalid inputSchema; remaining ${exposedCount} tool(s) are unaffected`
                                )}
                                className="px-1.5 py-[1px] rounded bg-[#472128] border border-[#f87171]/40 text-[10.5px] text-[#fca5a5] inline-flex items-center gap-1"
                              >
                                <AlertTriangle className="w-3 h-3 shrink-0 text-[#f87171]" />
                                {tr(`已隔离 ${isolatedCount} 个异常工具`, `${isolatedCount} isolated`)}
                              </span>
                            )}
                            {envCount > 0 && (
                              <span className="px-1.5 py-[1px] rounded bg-[#282c35] text-[10px] font-mono text-[#9aa0ae]">
                                {envCount} env
                              </span>
                            )}
                            {hdrCount > 0 && (
                              <span className="px-1.5 py-[1px] rounded bg-[#282c35] text-[10px] font-mono text-[#9aa0ae]">
                                {hdrCount} headers
                              </span>
                            )}
                          </div>

                          {srv.description && (
                            <div className="text-[12px] text-[#9aa0ae]">{srv.description}</div>
                          )}

                          <div
                            className="text-[11px] font-mono text-[#9aa0ae] truncate bg-[#181a1f] px-2.5 py-1 rounded-md border border-white/[0.07]"
                            title={endpointPreview}
                          >
                            {endpointPreview}
                          </div>

                          {state === 'error' && st?.error && (
                            <div className="rounded-lg bg-[#472128] border border-[#f75464]/35 p-2.5 space-y-2 text-[11px]">
                              <div className="flex items-start justify-between gap-2">
                                <div className="flex items-start gap-1.5 min-w-0 text-[#ff8b96] font-medium break-all">
                                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                                  <span>{st.error}</span>
                                </div>
                                <div className="flex items-center gap-1 shrink-0">
                                  {st.errorDetail && (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setExpandedErrorIds((prev) => {
                                          const next = new Set(prev);
                                          if (next.has(srv.id)) next.delete(srv.id);
                                          else next.add(srv.id);
                                          return next;
                                        })
                                      }
                                      className="px-2 py-0.5 rounded bg-[#282c35] hover:bg-[#323744] border border-white/[0.08] text-[#e6e8ee] inline-flex items-center gap-0.5 cursor-pointer"
                                    >
                                      {expandedErrorIds.has(srv.id) ? (
                                        <ChevronDown className="w-3 h-3" />
                                      ) : (
                                        <ChevronRight className="w-3 h-3" />
                                      )}
                                      <span>
                                        {expandedErrorIds.has(srv.id)
                                          ? tr('收起日志', 'Hide Log')
                                          : tr('详细日志', 'Details')}
                                      </span>
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    onClick={() => {
                                      const dump = [
                                        `MCP: ${srv.name} (${srv.transport})`,
                                        `错误: ${st.error}`,
                                        st.suggestion ? `建议: ${st.suggestion}` : '',
                                        st.errorDetail || '',
                                      ]
                                        .filter(Boolean)
                                        .join('\n');
                                      handleCopy(`err-${srv.id}`, dump, tr('排错日志', 'diagnostics'));
                                    }}
                                    className="px-2 py-0.5 rounded bg-[#282c35] hover:bg-[#323744] border border-white/[0.08] text-[#e6e8ee] inline-flex items-center gap-1 cursor-pointer"
                                  >
                                    {copiedKey === `err-${srv.id}` ? (
                                      <Check className="w-3 h-3 text-[#4ade80]" />
                                    ) : (
                                      <Copy className="w-3 h-3" />
                                    )}
                                    <span>{tr('复制', 'Copy')}</span>
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => openEditModal(srv)}
                                    className="px-2 py-0.5 rounded bg-[#282c35] hover:bg-[#323744] border border-white/[0.08] text-[#e6e8ee] cursor-pointer"
                                  >
                                    {tr('编辑配置', 'Edit')}
                                  </button>
                                </div>
                              </div>

                              {st.suggestion && (
                                <div className="px-2 py-1.5 rounded bg-[#f0c674]/12 border border-[#f0c674]/30 text-[#f0c674] leading-relaxed">
                                  💡 {tr('排查建议：', 'Suggestion: ')}
                                  {st.suggestion}
                                </div>
                              )}

                              {st.errorDetail && expandedErrorIds.has(srv.id) && (
                                <pre className="p-2.5 rounded-md bg-[#181a1f] border border-white/[0.08] font-mono text-[10.5px] text-[#e6e8ee] whitespace-pre-wrap break-all max-h-56 overflow-y-auto select-text leading-relaxed">
                                  {st.errorDetail}
                                </pre>
                              )}
                            </div>
                          )}

                          {tools.length > 0 && (
                            <button
                              type="button"
                              onClick={() => toggleExpandTools(srv.id)}
                              className="text-[11px] text-[#70b8ff] hover:underline inline-flex items-center gap-1 cursor-pointer pt-0.5"
                            >
                              {isExpanded ? (
                                <ChevronDown className="w-3.5 h-3.5" />
                              ) : (
                                <ChevronRight className="w-3.5 h-3.5" />
                              )}
                              <span>
                                {isExpanded
                                  ? tr(`收起已聚合工具 (${tools.length})`, `Hide tools (${tools.length})`)
                                  : tr(`查看已聚合工具 (${tools.length})`, `Inspect tools (${tools.length})`)}
                              </span>
                            </button>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => void handleToggleEnabled(srv)}
                          title={
                            srv.enabled
                              ? tr('停用该 MCP（本机网关将实时下线其工具）', 'Disable MCP')
                              : tr('启用该 MCP（本机网关将实时暴露其工具）', 'Enable MCP')
                          }
                          className={`px-2.5 h-[30px] rounded-lg border text-[12px] font-medium inline-flex items-center gap-1 cursor-pointer transition-colors disabled:opacity-50 ${
                            srv.enabled
                              ? 'bg-[#282c35] hover:bg-[#472128] border-white/[0.08] hover:border-[#f75464]/35 text-[#9aa0ae] hover:text-[#ff8b96]'
                              : 'bg-[#2f7d4b] hover:bg-[#379258] border-[#4ade80]/30 text-white'
                          }`}
                        >
                          {srv.enabled ? (
                            <>
                              <PowerOff className="w-3 h-3" />
                              <span>{tr('停用', 'Disable')}</span>
                            </>
                          ) : (
                            <>
                              <Power className="w-3 h-3" />
                              <span>{tr('启用', 'Enable')}</span>
                            </>
                          )}
                        </button>
                        {srv.enabled && (
                          <button
                            type="button"
                            disabled={isTesting}
                            onClick={() => void handleTestServer(srv)}
                            title={tr('测试连接并拉取该 MCP 提供的工具列表', 'Test & Discover Tools')}
                            className="px-2.5 h-[30px] rounded-lg bg-[#282c35] hover:bg-[#323744] disabled:opacity-50 border border-white/[0.08] text-[12px] text-[#e6e8ee] inline-flex items-center gap-1 cursor-pointer transition-colors"
                          >
                            {isTesting ? (
                              <Loader2 className="w-3 h-3 animate-spin text-[#70b8ff]" />
                            ) : (
                              <RefreshCw className="w-3 h-3 text-[#70b8ff]" />
                            )}
                            <span>{tr('测试', 'Test')}</span>
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => openEditModal(srv)}
                          title={tr('编辑', 'Edit')}
                          className="p-1.5 rounded-lg text-[#9aa0ae] hover:text-white hover:bg-[#323744] cursor-pointer transition-colors"
                        >
                          <Pencil className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDuplicateServer(srv)}
                          title={tr('复制一份', 'Duplicate')}
                          className="p-1.5 rounded-lg text-[#9aa0ae] hover:text-white hover:bg-[#323744] cursor-pointer transition-colors"
                        >
                          <Copy className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDeleteServer(srv)}
                          title={tr('删除', 'Delete')}
                          className="p-1.5 rounded-lg text-[#9aa0ae] hover:text-[#f75464] hover:bg-[#472128] cursor-pointer transition-colors"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>

                    {/* Expanded Aggregated Tools List */}
                    {isExpanded && tools.length > 0 && (
                      <div className="px-4 py-3 bg-[#181a1f] border-t border-white/[0.07] space-y-2">
                        <div className="text-[10.5px] font-medium text-[#7c8393] uppercase tracking-wider">
                          {tr('勾选要公开的工具，更改后请刷新客户端工具列表或重连', 'Select tools to expose, then refresh tools or reconnect the client')}
                        </div>
                        {shortenedToolsCount > 0 && (
                          <div className="px-2.5 py-1.5 rounded-lg bg-[#e5c07b]/10 border border-[#e5c07b]/30 text-[11px] text-[#f0c674] flex items-start gap-2">
                            <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                            <span>
                              {tr(
                                `已自动缩略 ${shortenedToolsCount} 个超长工具名至 ≤${MCP_EXPOSED_NAME_MAX_LEN} 字符（为 mcp_servicedeck_ 等 ${MCP_CLIENT_PREFIX_RESERVE} 字符客户端前缀预留余量，总长稳定 ≤${MCP_CLIENT_TOTAL_LIMIT} 字符），并保留核心编号/语义；调用时网关自动无损还原为原始上游工具名。`,
                                `Auto-shortened ${shortenedToolsCount} long tool name(s) to ≤${MCP_EXPOSED_NAME_MAX_LEN} chars (reserving headroom for client prefixes like mcp_servicedeck_ so total stays ≤${MCP_CLIENT_TOTAL_LIMIT} chars). Gateway transparently restores original tool names on tools/call.`
                              )}
                            </span>
                          </div>
                        )}
                        {isolatedCount > 0 && (
                          <div className="px-2.5 py-1.5 rounded-lg bg-[#472128]/80 border border-[#f87171]/35 text-[11px] text-[#fca5a5] flex items-start gap-2">
                            <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-[#f87171]" />
                            <span>
                              {tr(
                                `检测到 ${isolatedCount} 个工具的 inputSchema 定义存在客户端不兼容异常，网关已将其单独隔离（不对外暴露），避免拖垮 Antigravity 等客户端的整组工具加载。`,
                                `Isolated ${isolatedCount} tool(s) with invalid inputSchema so Antigravity and other clients can still load all healthy tools.`
                              )}
                            </span>
                          </div>
                        )}
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-1.5">
                          {tools.map((tool) => {
                            const expLen = tool.exposedName.length;
                            const isIsolated = tool.schemaValid === false;
                            const fixedIssues = (tool.schemaIssues || []).filter(i => i.severity === 'fixed');
                            const nearLimit = !tool.nameShortened && expLen >= MCP_EXPOSED_NAME_MAX_LEN - 4;
                            return (
                              <div
                                key={tool.exposedName}
                                className={`px-2.5 py-1.5 rounded-lg bg-[#21242c] border space-y-0.5 ${
                                  isIsolated
                                    ? 'border-[#f87171]/45 bg-[#2a1b20]/70'
                                    : tool.nameShortened
                                      ? 'border-[#e5c07b]/35'
                                      : 'border-white/[0.07]'
                                }`}
                              >
                                <label
                                  className={`flex items-center gap-2 ${isIsolated ? 'cursor-not-allowed opacity-85' : 'cursor-pointer'}`}
                                  title={tool.exposedName}
                                >
                                  <input type="checkbox" disabled={saving || isIsolated}
                                    checked={!isIsolated && (!srv.enabledTools || srv.enabledTools.includes(tool.name))}
                                    onChange={e => {
                                      const selected = new Set(srv.enabledTools ?? tools.map(t => t.name));
                                      if (e.target.checked) selected.add(tool.name);
                                      else selected.delete(tool.name);
                                      const enabledTools = [...selected];
                                      void persistHub({ ...hub, servers: hub.servers.map(s =>
                                        s.id === srv.id ? { ...s, enabledTools } : s) });
                                    }}
                                  />
                                  <span className={`font-mono text-[11px] font-medium truncate flex-1 min-w-0 ${isIsolated ? 'text-[#fca5a5] line-through' : 'text-[#70b8ff]'}`}>
                                    {tool.exposedName}
                                  </span>
                                  {isIsolated && (
                                    <span
                                      title={tool.isolatedReason || tr('参数 Schema 校验未通过', 'Invalid inputSchema')}
                                      className="px-1.5 py-[0.5px] rounded bg-[#f87171]/18 border border-[#f87171]/40 text-[9.5px] font-medium text-[#fca5a5] shrink-0"
                                    >
                                      {tr('已隔离', 'Isolated')}
                                    </span>
                                  )}
                                  {!isIsolated && fixedIssues.length > 0 && (
                                    <span
                                      title={fixedIssues.map(i => `${i.path}: ${i.message}`).join('\n')}
                                      className="px-1.5 py-[0.5px] rounded bg-[#3574f0]/15 border border-[#3574f0]/35 text-[9.5px] font-medium text-[#70b8ff] shrink-0"
                                    >
                                      {tr('Schema 已兼容', 'Normalized')}
                                    </span>
                                  )}
                                  {tool.nameShortened && (
                                    <span
                                      title={tr(
                                        `原导出全名 ${tool.fullExposedName || `${prefix}__${tool.name}`}（${(tool.fullExposedName || `${prefix}__${tool.name}`).length} 字符）已自动缩略为 ${expLen} 字符，调用时无损映射`,
                                        `Original ${tool.fullExposedName || `${prefix}__${tool.name}`} (${(tool.fullExposedName || `${prefix}__${tool.name}`).length} chars) shortened to ${expLen} chars; transparently mapped on call`
                                      )}
                                      className="px-1.5 py-[0.5px] rounded bg-[#e5c07b]/15 border border-[#e5c07b]/35 text-[9.5px] font-medium text-[#f0c674] shrink-0"
                                    >
                                      {tr('已缩略', 'Shortened')}
                                    </span>
                                  )}
                                  <span
                                    title={tr(
                                      `导出长度 ${expLen}/${MCP_EXPOSED_NAME_MAX_LEN} 字符（叠加 16 字符客户端前缀后共 ${expLen + MCP_CLIENT_PREFIX_RESERVE}/${MCP_CLIENT_TOTAL_LIMIT} 字符）`,
                                      `Exported length ${expLen}/${MCP_EXPOSED_NAME_MAX_LEN} (${expLen + MCP_CLIENT_PREFIX_RESERVE}/${MCP_CLIENT_TOTAL_LIMIT} with 16-char client prefix)`
                                    )}
                                    className={`font-mono text-[9.5px] px-1 py-[0.5px] rounded shrink-0 tabular-nums ${
                                      tool.nameShortened || nearLimit
                                        ? 'bg-[#e5c07b]/12 text-[#f0c674]'
                                        : 'bg-[#181a1f] text-[#7c8393]'
                                    }`}
                                  >
                                    {expLen}/{MCP_EXPOSED_NAME_MAX_LEN}
                                  </span>
                                </label>
                                {tool.nameShortened && (
                                  <div
                                    className="text-[10.5px] font-mono text-[#c8a96e] truncate pl-5"
                                    title={tool.name}
                                  >
                                    {tr('原名:', 'Original:')} {tool.name}
                                  </div>
                                )}
                                {isIsolated && tool.isolatedReason && (
                                  <div
                                    className="text-[10.5px] text-[#fca5a5] pl-5 break-words leading-snug"
                                    title={tool.isolatedReason}
                                  >
                                    {tr('隔离原因:', 'Isolated:')} {tool.isolatedReason}
                                  </div>
                                )}
                                {tool.description && (
                                  <div className="text-[11px] text-[#9aa0ae] line-clamp-2">
                                    {tool.description}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            )}
          </section>
        )}
      </div>

      {/* Manual Gateway Config Snippet Modal */}
      {showGatewayGuide && (
        <div
          className="sd-modal-backdrop fixed inset-0 z-50 flex items-center justify-center p-4"
          onClick={() => setShowGatewayGuide(false)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="sd-modal-sheet w-full max-w-2xl max-h-[85vh] rounded-[22px] modal-surface bg-[#21242c] border border-white/[0.1] overflow-hidden flex flex-col"
          >
            <div className="flex items-center justify-between px-4 py-3 bg-[#1f222a] border-b border-white/[0.07]">
              <span className="text-[13.5px] font-semibold text-white inline-flex items-center gap-2">
                <Code2 className="w-4 h-4 text-[#70b8ff]" />
                {tr('手动配置 ServiceDeck MCP 网关示例', 'Manual ServiceDeck MCP Gateway Configuration')}
              </span>
              <button
                type="button"
                onClick={() => setShowGatewayGuide(false)}
                className="p-1 rounded-lg hover:bg-[#323744] text-[#9aa0ae] hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-4 space-y-3 overflow-y-auto">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1 bg-[#181a1f] p-0.5 rounded-lg border border-white/[0.07] text-[12px]">
                  {(
                    [
                      ['antigravity', 'Antigravity (serverUrl)'],
                      ['json', tr('通用 JSON (Qoder/Cursor/Windsurf/Claude)', 'Standard JSON')],
                      ['claude', 'Claude CLI'],
                      ['qoder', 'Qoder CLI'],
                      ['codex', 'Codex TOML'],
                    ] as const
                  ).map(([k, label]) => (
                    <button
                      key={k}
                      type="button"
                      onClick={() => setSnippetTab(k)}
                      className={`px-2.5 h-[28px] rounded-md cursor-pointer transition-colors ${
                        snippetTab === k
                          ? 'bg-[#3574f0]/22 text-[#70b8ff] font-medium'
                          : 'text-[#9aa0ae] hover:text-white'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() =>
                    handleCopy('snippet', gatewaySnippets[snippetTab], tr('接入配置', 'snippet'))
                  }
                  className="px-3 h-[30px] rounded-lg bg-[#3574f0] hover:bg-[#4582f7] text-white text-[12px] font-medium inline-flex items-center gap-1.5 cursor-pointer"
                >
                  {copiedKey === 'snippet' ? (
                    <Check className="w-3.5 h-3.5" />
                  ) : (
                    <Copy className="w-3.5 h-3.5" />
                  )}
                  <span>{tr('复制配置', 'Copy Snippet')}</span>
                </button>
              </div>
              <pre className="p-3 rounded-lg bg-[#181a1f] border border-white/[0.07] font-mono text-[12px] text-[#e6e8ee] overflow-x-auto leading-relaxed select-all">
                {gatewaySnippets[snippetTab]}
              </pre>
              <div className="text-[12px] text-[#9aa0ae]">
                {tr(
                  '每个 CLI 只需配置一次网关。更改上游工具后，在客户端刷新工具列表或重连即可生效。',
                  'Configure the gateway once per CLI. After changing upstream tools, refresh the tool list or reconnect the client.'
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Add / Edit Upstream MCP Modal */}
      {editorOpen && (
        <div className="sd-modal-backdrop fixed inset-0 z-50 flex items-center justify-center p-4">
          <form
            onSubmit={(e) => void handleSaveEditor(e)}
            className="sd-modal-sheet w-full max-w-xl max-h-[88vh] rounded-[22px] modal-surface bg-[#21242c] border border-white/[0.1] flex flex-col overflow-hidden"
          >
            <div className="flex items-center justify-between px-4 py-3 bg-[#1f222a] border-b border-white/[0.07]">
              <div className="flex items-center gap-2 text-sm font-semibold text-white">
                <Plug className="w-4 h-4 text-[#70b8ff]" />
                <span>
                  {editingId
                    ? tr('编辑上游 MCP Server', 'Edit Upstream MCP Server')
                    : tr('添加上游 MCP Server', 'Add Upstream MCP Server')}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setEditorOpen(false)}
                className="p-1 rounded-lg hover:bg-[#323744] text-[#9aa0ae] hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-4 space-y-3.5 text-xs">
              {draftConfigHint && (
                <div className="px-3 py-2 rounded-lg bg-[#3574f0]/15 border border-[#3574f0]/35 text-[#70b8ff]">
                  💡 {draftConfigHint}
                </div>
              )}
              {editorErr && (
                <div className="px-3 py-2 rounded-lg bg-[#472128] border border-[#f75464]/40 text-[#ff8b96]">
                  {editorErr}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="space-y-1 block">
                  <span className="text-[#9aa0ae] font-medium">
                    {tr('MCP 名称 (工具前缀) *', 'Server Name (Prefix) *')}
                  </span>
                  <input
                    autoFocus
                    value={draftName}
                    onChange={(e) => setDraftName(e.target.value)}
                    placeholder="context7 / postgres / github"
                    className="w-full px-2.5 h-8 rounded-lg bg-[#12141a] border border-white/[0.08] focus:border-[#3574f0] font-mono text-xs text-[#e6e8ee] placeholder-[#666c7a] outline-none"
                  />
                  {draftName.trim() && (() => {
                    const dp = sanitizePrefix(draftName);
                    const tooLong = dp.length > MCP_PREFIX_WARN_LEN;
                    return (
                      <div className={`text-[10.5px] leading-snug ${tooLong ? 'text-[#f0c674]' : 'text-[#7c8393]'}`}>
                        {tr(`前缀预览: ${dp}__*（${dp.length} 字符）`, `Prefix preview: ${dp}__* (${dp.length} chars)`)}
                        {tooLong &&
                          tr(
                            ` · 较长，工具全名超过 ${MCP_EXPOSED_NAME_MAX_LEN} 字符时将自动缩略（叠加客户端前缀后稳定 ≤${MCP_CLIENT_TOTAL_LIMIT} 字符）`,
                            ` · Long prefix: combined names > ${MCP_EXPOSED_NAME_MAX_LEN} chars will auto-shorten to stay ≤${MCP_CLIENT_TOTAL_LIMIT} chars in clients`
                          )}
                      </div>
                    );
                  })()}
                </label>

                <div className="space-y-1">
                  <span className="text-[#9aa0ae] font-medium block">
                    {tr('传输方式', 'Transport')}
                  </span>
                  <div className="grid grid-cols-2 gap-1.5">
                    {(
                      [
                        ['stdio', 'Stdio (本地命令)'],
                        ['http', 'HTTP (远程 URL)'],
                      ] as const
                    ).map(([t, label]) => (
                      <button
                        key={t}
                        type="button"
                        onClick={() => setDraftTransport(t)}
                        className={`h-8 rounded-lg border text-xs cursor-pointer transition-colors ${
                          draftTransport === t
                            ? 'bg-[#3574f0]/20 border-[#3574f0] text-[#70b8ff] font-medium'
                            : 'bg-[#181a1f] border-white/[0.08] text-[#9aa0ae] hover:text-white'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <label className="space-y-1 block">
                <span className="text-[#9aa0ae] font-medium">
                  {tr('用途说明（可选）', 'Description (optional)')}
                </span>
                <input
                  value={draftDesc}
                  onChange={(e) => setDraftDesc(e.target.value)}
                  placeholder={tr('例如：查询本地测试库 / 获取框架文档', 'e.g. Query test database')}
                  className="w-full px-2.5 h-8 rounded-lg bg-[#12141a] border border-white/[0.08] focus:border-[#3574f0] text-xs text-[#e6e8ee] placeholder-[#666c7a] outline-none"
                />
              </label>

              {draftTransport === 'stdio' ? (
                <>
                  <label className="space-y-1 block">
                    <span className="text-[#9aa0ae] font-medium">
                      {tr('启动命令 (command) *', 'Command *')}
                    </span>
                    <input
                      value={draftCommand}
                      onChange={(e) => setDraftCommand(e.target.value)}
                      placeholder="npx / uvx / node / python"
                      className="w-full px-2.5 h-8 rounded-lg bg-[#12141a] border border-white/[0.08] focus:border-[#3574f0] font-mono text-xs text-[#e6e8ee] placeholder-[#666c7a] outline-none"
                    />
                  </label>

                  <label className="space-y-1 block">
                    <span className="text-[#9aa0ae] font-medium">
                      {tr('命令参数 (args，每行一个参数)', 'Arguments (one per line)')}
                    </span>
                    <textarea
                      rows={3}
                      value={draftArgsText}
                      onChange={(e) => setDraftArgsText(e.target.value)}
                      placeholder={'-y\n@upstash/context7-mcp'}
                      className="w-full px-2.5 py-2 rounded-lg bg-[#12141a] border border-white/[0.08] focus:border-[#3574f0] font-mono text-xs text-[#e6e8ee] placeholder-[#666c7a] outline-none resize-y"
                    />
                  </label>

                  {/* Env KV editor */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="text-[#9aa0ae] font-medium">
                        {tr('环境变量 (env)', 'Environment Variables')}
                      </span>
                      <div className="flex items-center gap-2.5">
                        <button
                          type="button"
                          onClick={() => setRevealSecrets((v) => !v)}
                          className="text-[11px] text-[#7c8393] hover:text-white inline-flex items-center gap-1 cursor-pointer"
                        >
                          {revealSecrets ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
                          {revealSecrets ? tr('隐藏值', 'Mask') : tr('明文查看', 'Reveal')}
                        </button>
                        <button
                          type="button"
                          onClick={() => setDraftEnvRows((r) => [...r, { key: '', value: '' }])}
                          className="text-[11px] text-[#70b8ff] hover:underline cursor-pointer"
                        >
                          + {tr('添加变量', 'Add Env')}
                        </button>
                      </div>
                    </div>
                    {draftEnvRows.map((row, idx) => (
                      <div key={idx} className="flex items-center gap-1.5">
                        <input
                          value={row.key}
                          onChange={(e) =>
                            setDraftEnvRows((prev) =>
                              prev.map((it, i) => (i === idx ? { ...it, key: e.target.value } : it))
                            )
                          }
                          placeholder="KEY"
                          className="w-44 px-2 h-7 rounded-md bg-[#12141a] border border-white/[0.08] focus:border-[#3574f0] font-mono text-xs text-[#e6e8ee] placeholder-[#666c7a] outline-none"
                        />
                        <input
                          type={revealSecrets ? 'text' : 'password'}
                          value={row.value}
                          onChange={(e) =>
                            setDraftEnvRows((prev) =>
                              prev.map((it, i) => (i === idx ? { ...it, value: e.target.value } : it))
                            )
                          }
                          placeholder="VALUE"
                          className="flex-1 min-w-0 px-2 h-7 rounded-md bg-[#12141a] border border-white/[0.08] focus:border-[#3574f0] font-mono text-xs text-[#e6e8ee] placeholder-[#666c7a] outline-none"
                        />
                        <button
                          type="button"
                          onClick={() => setDraftEnvRows((prev) => prev.filter((_, i) => i !== idx))}
                          className="p-1 text-[#7c8393] hover:text-[#f75464] cursor-pointer"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                </>
              ) : (
                <>
                  <label className="space-y-1 block">
                    <span className="text-[#9aa0ae] font-medium">
                      {tr('远程 MCP 地址 (url) *', 'Server URL *')}
                    </span>
                    <input
                      value={draftUrl}
                      onChange={(e) => setDraftUrl(e.target.value)}
                      placeholder="https://mcp.example.com/mcp"
                      className="w-full px-2.5 h-8 rounded-lg bg-[#12141a] border border-white/[0.08] focus:border-[#3574f0] font-mono text-xs text-[#e6e8ee] placeholder-[#666c7a] outline-none"
                    />
                  </label>

                  {/* HTTP Headers KV editor */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="text-[#9aa0ae] font-medium">
                        {tr('请求头 (headers)', 'HTTP Headers')}
                      </span>
                      <div className="flex items-center gap-2.5">
                        <button
                          type="button"
                          onClick={() => setRevealSecrets((v) => !v)}
                          className="text-[11px] text-[#7c8393] hover:text-white inline-flex items-center gap-1 cursor-pointer"
                        >
                          {revealSecrets ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
                          {revealSecrets ? tr('隐藏值', 'Mask') : tr('明文查看', 'Reveal')}
                        </button>
                        <button
                          type="button"
                          onClick={() => setDraftHeaderRows((r) => [...r, { key: '', value: '' }])}
                          className="text-[11px] text-[#70b8ff] hover:underline cursor-pointer"
                        >
                          + {tr('添加请求头', 'Add Header')}
                        </button>
                      </div>
                    </div>
                    {draftHeaderRows.map((row, idx) => (
                      <div key={idx} className="flex items-center gap-1.5">
                        <input
                          value={row.key}
                          onChange={(e) =>
                            setDraftHeaderRows((prev) =>
                              prev.map((it, i) => (i === idx ? { ...it, key: e.target.value } : it))
                            )
                          }
                          placeholder="Authorization"
                          className="w-44 px-2 h-7 rounded-md bg-[#12141a] border border-white/[0.08] focus:border-[#3574f0] font-mono text-xs text-[#e6e8ee] placeholder-[#666c7a] outline-none"
                        />
                        <input
                          type={revealSecrets ? 'text' : 'password'}
                          value={row.value}
                          onChange={(e) =>
                            setDraftHeaderRows((prev) =>
                              prev.map((it, i) => (i === idx ? { ...it, value: e.target.value } : it))
                            )
                          }
                          placeholder="Bearer ..."
                          className="flex-1 min-w-0 px-2 h-7 rounded-md bg-[#12141a] border border-white/[0.08] focus:border-[#3574f0] font-mono text-xs text-[#e6e8ee] placeholder-[#666c7a] outline-none"
                        />
                        <button
                          type="button"
                          onClick={() => setDraftHeaderRows((prev) => prev.filter((_, i) => i !== idx))}
                          className="p-1 text-[#7c8393] hover:text-[#f75464] cursor-pointer"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </div>

            <div className="px-4 py-3 bg-[#1f222a] border-t border-white/[0.07] flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditorOpen(false)}
                className="px-3 h-8 rounded-lg bg-[#282c35] hover:bg-[#323744] border border-white/[0.08] text-xs text-[#9aa0ae] hover:text-white cursor-pointer"
              >
                {tr('取消', 'Cancel')}
              </button>
              <button
                type="submit"
                disabled={saving}
                className="px-3.5 h-8 rounded-lg bg-[#3574f0] hover:bg-[#4582f7] disabled:opacity-50 text-xs font-medium text-white inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Check className="w-3.5 h-3.5" />
                <span>{tr('保存并自动探测', 'Save & Connect')}</span>
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Paste JSON Import Modal */}
      {pasteOpen && (
        <div className="sd-modal-backdrop fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="sd-modal-sheet w-full max-w-lg rounded-[22px] modal-surface bg-[#21242c] border border-white/[0.1] overflow-hidden flex flex-col">
            <div className="flex items-center justify-between px-4 py-3 bg-[#1f222a] border-b border-white/[0.07]">
              <span className="text-sm font-semibold text-white inline-flex items-center gap-2">
                <ClipboardPaste className="w-4 h-4 text-[#c77dbb]" />
                {tr('粘贴 MCP JSON 快速导入', 'Import MCP Servers from JSON')}
              </span>
              <button
                type="button"
                onClick={() => setPasteOpen(false)}
                className="p-1 rounded-lg hover:bg-[#323744] text-[#9aa0ae] hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-4 space-y-2.5 text-xs">
              <div className="text-[#9aa0ae]">
                {tr(
                  '支持直接粘贴标准 mcpServers JSON 片段，导入后自动通过本机 ServiceDeck 网关暴露：',
                  'Paste standard mcpServers JSON snippet to import into ServiceDeck Gateway:'
                )}
              </div>
              <textarea
                autoFocus
                rows={9}
                value={pasteText}
                onChange={(e) => setPasteText(e.target.value)}
                placeholder={`{\n  "mcpServers": {\n    "context7": {\n      "command": "npx",\n      "args": ["-y", "@upstash/context7-mcp"]\n    }\n  }\n}`}
                className="w-full px-3 py-2 rounded-lg bg-[#12141a] border border-white/[0.08] focus:border-[#3574f0] font-mono text-xs text-[#e6e8ee] placeholder-[#666c7a] outline-none resize-y"
              />
              {pasteErr && (
                <div className="px-3 py-2 rounded-lg bg-[#472128] border border-[#f75464]/40 text-[#ff8b96]">
                  {pasteErr}
                </div>
              )}
            </div>
            <div className="px-4 py-3 bg-[#1f222a] border-t border-white/[0.07] flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setPasteOpen(false)}
                className="px-3 h-8 rounded-lg bg-[#282c35] hover:bg-[#323744] border border-white/[0.08] text-xs text-[#9aa0ae] hover:text-white cursor-pointer"
              >
                {tr('取消', 'Cancel')}
              </button>
              <button
                type="button"
                disabled={!pasteText.trim() || saving}
                onClick={() => void handlePasteImport()}
                className="px-3.5 h-8 rounded-lg bg-[#3574f0] hover:bg-[#4582f7] disabled:opacity-45 text-xs font-medium text-white inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>{tr('解析并导入', 'Parse & Import')}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
