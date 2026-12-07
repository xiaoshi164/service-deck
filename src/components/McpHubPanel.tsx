import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ClipboardPaste,
  Copy,
  Download,
  Eye,
  EyeOff,
  Globe,
  Loader2,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  Sparkles,
  Terminal,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type {
  ManagedMcpServer,
  McpHubClientInfo,
  McpHubConfig,
  McpHubSyncClientResult,
  McpServerTransport,
} from '../../shared/types';
import { api } from '../lib/api';
import { useI18n } from '../lib/i18n';

interface McpHubPanelProps {
  onHubCountChange?: (count: number) => void;
  onOpenBuiltinMcpSettings?: () => void;
  onShowToast?: (msg: string, isError?: boolean) => void;
}

interface KvRow {
  key: string;
  value: string;
}

const MCP_TEMPLATES: Array<{
  name: string;
  description: string;
  transport: McpServerTransport;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}> = [
  {
    name: 'context7',
    description: '实时拉取最新开源框架与库文档（Upstash Context7）',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@upstash/context7-mcp'],
  },
  {
    name: 'playwright',
    description: '官方 Playwright 浏览器自动化与页面检查 MCP',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@playwright/mcp@latest'],
  },
  {
    name: 'fetch',
    description: '抓取网页与接口文档内容（uvx mcp-server-fetch）',
    transport: 'stdio',
    command: 'uvx',
    args: ['mcp-server-fetch'],
  },
  {
    name: 'filesystem',
    description: '受控本地目录文件读写 MCP（请替换末尾路径）',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', 'D:\\Workspace'],
  },
  {
    name: 'postgres',
    description: 'PostgreSQL 只读/查询分析 MCP（请填写真实连接串）',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-postgres', 'postgresql://user:pass@127.0.0.1:5432/mydb'],
  },
  {
    name: 'github',
    description: 'GitHub 仓库 / PR / Issue 操作 MCP',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-github'],
    env: { GITHUB_PERSONAL_ACCESS_TOKEN: '' },
  },
];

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

function parsePastedMcpJson(raw: string): ManagedMcpServer[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const parsed = JSON.parse(trimmed);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('JSON 根节点必须是对象');
  }
  const root = parsed as Record<string, unknown>;
  const container =
    root.mcpServers && typeof root.mcpServers === 'object' && !Array.isArray(root.mcpServers)
      ? (root.mcpServers as Record<string, unknown>)
      : root.mcp && typeof root.mcp === 'object' && !Array.isArray(root.mcp)
        ? (root.mcp as Record<string, unknown>)
        : root;

  const out: ManagedMcpServer[] = [];
  const now = Date.now();
  let idx = 0;
  for (const [name, val] of Object.entries(container)) {
    if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
    const rec = val as Record<string, unknown>;
    const cleanName = name.trim();
    if (!cleanName) continue;
    const url =
      (typeof rec.url === 'string' ? rec.url.trim() : '') ||
      (typeof rec.httpUrl === 'string' ? rec.httpUrl.trim() : '') ||
      (typeof rec.serverUrl === 'string' ? rec.serverUrl.trim() : '');
    const cmdRaw = rec.command;
    let command = '';
    let args: string[] = [];
    if (typeof cmdRaw === 'string') {
      command = cmdRaw.trim();
      if (Array.isArray(rec.args)) {
        args = rec.args.filter((x): x is string => typeof x === 'string');
      }
    } else if (Array.isArray(cmdRaw) && cmdRaw.length > 0) {
      const strs = cmdRaw.filter((x): x is string => typeof x === 'string');
      command = strs[0] || '';
      args = strs.slice(1);
    }

    const toRec = (v: unknown): Record<string, string> | undefined => {
      if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
      const m: Record<string, string> = {};
      for (const [k, item] of Object.entries(v as Record<string, unknown>)) {
        if (item !== null && item !== undefined) m[k] = String(item);
      }
      return Object.keys(m).length > 0 ? m : undefined;
    };

    if (command) {
      out.push({
        id: `mcp-json-${now}-${idx++}`,
        name: cleanName,
        transport: 'stdio',
        enabled: rec.disabled !== true && rec.enabled !== false,
        command,
        args: args.length > 0 ? args : undefined,
        env: toRec(rec.env ?? rec.environment),
        updatedAt: now,
      });
    } else if (url) {
      out.push({
        id: `mcp-json-${now}-${idx++}`,
        name: cleanName,
        transport: 'http',
        enabled: rec.disabled !== true && rec.enabled !== false,
        url,
        headers: toRec(rec.headers ?? rec.http_headers),
        updatedAt: now,
      });
    }
  }
  return out;
}

export const McpHubPanel: React.FC<McpHubPanelProps> = ({
  onHubCountChange,
  onOpenBuiltinMcpSettings,
  onShowToast,
}) => {
  const { tr } = useI18n();
  const [hub, setHub] = useState<McpHubConfig>({ servers: [], enabledClientIds: [] });
  const [clients, setClients] = useState<McpHubClientInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [importing, setImporting] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [hasUnsyncedChanges, setHasUnsyncedChanges] = useState(false);
  const [pendingPruneNames, setPendingPruneNames] = useState<string[]>([]);
  const [syncResults, setSyncResults] = useState<Record<string, McpHubSyncClientResult>>({});

  const [searchQuery, setSearchQuery] = useState('');
  const [filterMode, setFilterMode] = useState<'all' | 'enabled' | 'stdio' | 'http'>('all');
  const [showTemplates, setShowTemplates] = useState(false);

  // Add / Edit server modal state
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState('');
  const [draftDesc, setDraftDesc] = useState('');
  const [draftTransport, setDraftTransport] = useState<McpServerTransport>('stdio');
  const [draftCommand, setDraftCommand] = useState('');
  const [draftArgsText, setDraftArgsText] = useState('');
  const [draftEnvRows, setDraftEnvRows] = useState<KvRow[]>([]);
  const [draftUrl, setDraftUrl] = useState('');
  const [draftHeaderRows, setDraftHeaderRows] = useState<KvRow[]>([]);
  const [draftAllTargets, setDraftAllTargets] = useState(true);
  const [draftTargetIds, setDraftTargetIds] = useState<string[]>([]);
  const [revealSecrets, setRevealSecrets] = useState(false);
  const [editorErr, setEditorErr] = useState<string | null>(null);

  // JSON paste import modal
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [pasteErr, setPasteErr] = useState<string | null>(null);

  const loadHub = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.getMcpHub();
      const loadedClients = res.clients || [];
      setClients(loadedClients);
      const loadedHub = res.hub || { servers: [] };
      // If user hasn't configured enabledClientIds yet, preselect detected CLI/IDE clients
      const defaultIds =
        loadedHub.enabledClientIds !== undefined
          ? loadedHub.enabledClientIds
          : loadedClients
              .filter((c) => c.fileExists || c.dirExists)
              .map((c) => c.id);
      const merged: McpHubConfig = {
        servers: loadedHub.servers || [],
        enabledClientIds: defaultIds.length > 0 ? defaultIds : ['claude', 'codex'],
      };
      setHub(merged);
      onHubCountChange?.(merged.servers.length);
    } catch (err: unknown) {
      onShowToast?.(
        tr(`加载 MCP 中心失败: ${err instanceof Error ? err.message : String(err)}`, 'Failed to load MCP Hub'),
        true
      );
    } finally {
      setLoading(false);
    }
  }, [onHubCountChange, onShowToast, tr]);

  useEffect(() => {
    void loadHub();
  }, [loadHub]);

  const persistHub = useCallback(
    async (next: McpHubConfig, markUnsynced = true) => {
      setSaving(true);
      try {
        const res = await api.updateMcpHub(next);
        setHub(res.hub);
        setClients(res.clients || []);
        onHubCountChange?.(res.hub.servers.length);
        if (markUnsynced) setHasUnsyncedChanges(true);
        return true;
      } catch (err: unknown) {
        onShowToast?.(
          tr(`保存 MCP 配置失败: ${err instanceof Error ? err.message : String(err)}`, 'Failed to save MCP config'),
          true
        );
        return false;
      } finally {
        setSaving(false);
      }
    },
    [onHubCountChange, onShowToast, tr]
  );

  const selectedClientIds = useMemo(() => hub.enabledClientIds || [], [hub.enabledClientIds]);

  const toggleClientSelection = (clientId: string) => {
    const exists = selectedClientIds.includes(clientId);
    const nextIds = exists
      ? selectedClientIds.filter((id) => id !== clientId)
      : [...selectedClientIds, clientId];
    void persistHub({ ...hub, enabledClientIds: nextIds }, false);
  };

  const handleImportFromClis = async () => {
    setImporting(true);
    try {
      const res = await api.importMcpHubFromClients();
      setHub((prev) => ({
        ...res.hub,
        enabledClientIds: res.hub.enabledClientIds ?? prev.enabledClientIds,
      }));
      setClients(res.clients || []);
      onHubCountChange?.(res.hub.servers.length);
      if (res.importedCount > 0) {
        onShowToast?.(
          tr(
            `已从本机 CLI 导入 ${res.importedCount} 个 MCP${res.skippedCount > 0 ? `（跳过 ${res.skippedCount} 个同名项）` : ''}`,
            `Imported ${res.importedCount} MCP server(s)`
          )
        );
      } else {
        onShowToast?.(
          tr(
            '扫描完成：未发现新的未导入 MCP 配置',
            'Scan complete: no new MCP servers found'
          )
        );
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

  const handleSync = async (onlyClientIds?: string[]) => {
    const targetIds = onlyClientIds && onlyClientIds.length > 0 ? onlyClientIds : selectedClientIds;
    if (targetIds.length === 0) {
      onShowToast?.(tr('请先勾选至少一个目标 CLI / IDE 客户端', 'Select at least one target CLI/IDE'), true);
      return;
    }
    setSyncing(true);
    try {
      const res = await api.syncMcpHubToClients({
        clientIds: targetIds,
        pruneNames: pendingPruneNames,
      });
      setClients(res.clients || []);
      setSyncResults((prev) => {
        const next = { ...prev };
        for (const r of res.results || []) {
          next[r.clientId] = r;
        }
        return next;
      });
      const okCount = (res.results || []).filter((r) => r.ok).length;
      const failCount = (res.results || []).length - okCount;
      if (!onlyClientIds && failCount === 0) {
        setHasUnsyncedChanges(false);
        setPendingPruneNames([]);
      }
      if (failCount === 0) {
        onShowToast?.(
          tr(
            `已成功同步到 ${okCount} 个 CLI / IDE 客户端！`,
            `Synced to ${okCount} CLI/IDE client(s)!`
          )
        );
      } else {
        onShowToast?.(
          tr(
            `同步完成：${okCount} 个成功，${failCount} 个失败（请查看客户端卡片错误详情）`,
            `Sync finished: ${okCount} succeeded, ${failCount} failed`
          ),
          true
        );
      }
    } catch (err: unknown) {
      onShowToast?.(
        tr(`同步失败: ${err instanceof Error ? err.message : String(err)}`, 'Sync failed'),
        true
      );
    } finally {
      setSyncing(false);
    }
  };

  const openAddModal = (template?: (typeof MCP_TEMPLATES)[number]) => {
    setEditingId(null);
    setDraftName(template?.name || '');
    setDraftDesc(template?.description || '');
    setDraftTransport(template?.transport || 'stdio');
    setDraftCommand(template?.command || 'npx');
    setDraftArgsText((template?.args || []).join('\n'));
    setDraftEnvRows(recordToKv(template?.env));
    setDraftUrl(template?.url || '');
    setDraftHeaderRows(recordToKv(template?.headers));
    setDraftAllTargets(true);
    setDraftTargetIds([]);
    setRevealSecrets(false);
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
    const customTargets = srv.targetClientIds && srv.targetClientIds.length > 0;
    setDraftAllTargets(!customTargets);
    setDraftTargetIds(srv.targetClientIds || []);
    setRevealSecrets(false);
    setEditorErr(null);
    setEditorOpen(true);
  };

  const handleSaveEditor = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = draftName.trim();
    if (!name) {
      setEditorErr(tr('请填写 MCP 名称（例如 context7、postgres）', 'MCP server name is required'));
      return;
    }
    if (/[\s/\\]/.test(name)) {
      setEditorErr(tr('MCP 名称不能包含空格或斜杠，建议使用英文、数字、下划线或连字符', 'Name cannot contain spaces or slashes'));
      return;
    }
    const duplicate = hub.servers.find(
      (s) => s.id !== editingId && s.name.toLowerCase() === name.toLowerCase()
    );
    if (duplicate) {
      setEditorErr(tr(`已存在名为「${name}」的 MCP 配置`, `Server "${name}" already exists`));
      return;
    }
    if (draftTransport === 'stdio' && !draftCommand.trim()) {
      setEditorErr(tr('Stdio 模式必须填写启动命令（如 npx / uvx / node）', 'Command is required for stdio transport'));
      return;
    }
    if (draftTransport === 'http' && !draftUrl.trim()) {
      setEditorErr(tr('HTTP 模式必须填写服务地址 URL', 'URL is required for HTTP transport'));
      return;
    }

    const args = draftArgsText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const now = Date.now();
    const oldItem = editingId ? hub.servers.find((s) => s.id === editingId) : null;
    const nextItem: ManagedMcpServer = {
      id: editingId || `mcp-${now}-${Math.random().toString(36).slice(2, 6)}`,
      name,
      description: draftDesc.trim() || undefined,
      transport: draftTransport,
      enabled: oldItem ? oldItem.enabled : true,
      command: draftTransport === 'stdio' ? draftCommand.trim() : undefined,
      args: draftTransport === 'stdio' && args.length > 0 ? args : undefined,
      env: draftTransport === 'stdio' ? kvToRecord(draftEnvRows) : undefined,
      url: draftTransport === 'http' ? draftUrl.trim() : undefined,
      headers: draftTransport === 'http' ? kvToRecord(draftHeaderRows) : undefined,
      targetClientIds: !draftAllTargets && draftTargetIds.length > 0 ? draftTargetIds : undefined,
      updatedAt: now,
    };

    if (oldItem && oldItem.name !== name) {
      setPendingPruneNames((prev) => Array.from(new Set([...prev, oldItem.name])));
    }

    const nextServers = editingId
      ? hub.servers.map((s) => (s.id === editingId ? nextItem : s))
      : [...hub.servers, nextItem];

    const ok = await persistHub({ ...hub, servers: nextServers }, true);
    if (ok) {
      setEditorOpen(false);
      onShowToast?.(
        tr(
          `已保存「${name}」，点击「一键同步」即可写入全部已选 CLI`,
          `Saved "${name}". Click Sync to apply to CLIs.`
        )
      );
    }
  };

  const handleToggleEnabled = async (srv: ManagedMcpServer) => {
    const nextServers = hub.servers.map((s) =>
      s.id === srv.id ? { ...s, enabled: !s.enabled, updatedAt: Date.now() } : s
    );
    await persistHub({ ...hub, servers: nextServers }, true);
  };

  const handleDeleteServer = async (srv: ManagedMcpServer) => {
    if (
      !window.confirm(
        tr(
          `确定删除「${srv.name}」吗？删除后点击「一键同步」将一并从目标 CLI 配置中移除该项。`,
          `Delete "${srv.name}"? Clicking Sync afterwards will also remove it from target CLIs.`
        )
      )
    ) {
      return;
    }
    setPendingPruneNames((prev) => Array.from(new Set([...prev, srv.name])));
    const nextServers = hub.servers.filter((s) => s.id !== srv.id);
    const ok = await persistHub({ ...hub, servers: nextServers }, true);
    if (ok) {
      onShowToast?.(tr(`已移除「${srv.name}」`, `Removed "${srv.name}"`));
    }
  };

  const handleDuplicateServer = async (srv: ManagedMcpServer) => {
    const baseName = `${srv.name}_copy`;
    let candidate = baseName;
    let n = 2;
    while (hub.servers.some((s) => s.name.toLowerCase() === candidate.toLowerCase())) {
      candidate = `${baseName}${n++}`;
    }
    const copy: ManagedMcpServer = {
      ...srv,
      id: `mcp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: candidate,
      updatedAt: Date.now(),
    };
    await persistHub({ ...hub, servers: [...hub.servers, copy] }, true);
  };

  const handlePasteImport = async () => {
    setPasteErr(null);
    try {
      const parsed = parsePastedMcpJson(pasteText);
      if (parsed.length === 0) {
        setPasteErr(tr('未解析到有效的 MCP 配置项（需包含 command 或 url）', 'No valid MCP servers found in JSON'));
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
        setPasteErr(tr(`解析到的 ${parsed.length} 项均已存在于列表中`, 'All parsed servers already exist'));
        return;
      }
      const ok = await persistHub({ ...hub, servers: [...hub.servers, ...additions] }, true);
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

  const filteredServers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return hub.servers.filter((s) => {
      if (filterMode === 'enabled' && !s.enabled) return false;
      if (filterMode === 'stdio' && s.transport !== 'stdio') return false;
      if (filterMode === 'http' && s.transport !== 'http') return false;
      if (!q) return true;
      return (
        s.name.toLowerCase().includes(q) ||
        (s.description || '').toLowerCase().includes(q) ||
        (s.command || '').toLowerCase().includes(q) ||
        (s.url || '').toLowerCase().includes(q) ||
        (s.args || []).join(' ').toLowerCase().includes(q)
      );
    });
  }, [hub.servers, searchQuery, filterMode]);

  const enabledCount = useMemo(() => hub.servers.filter((s) => s.enabled).length, [hub.servers]);

  return (
    <div className="flex flex-col h-full min-h-0 bg-[var(--bg-deep)] text-[var(--text-primary)]">
      {/* Top Header */}
      <div className="shrink-0 px-5 py-3.5 bg-[var(--bg-panel)] border-b border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-9 h-9 rounded-xl bg-[var(--accent-soft)] border border-[var(--accent-ring)] flex items-center justify-center shrink-0">
            <Plug className="w-4.5 h-4.5 text-[var(--accent-text)]" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h1 className="text-sm font-semibold text-[var(--text-primary)]">
                {tr('统一 MCP 管理中心', 'Unified MCP Hub')}
              </h1>
              <span className="px-2 py-0.5 rounded-full bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-[11px] font-mono text-[var(--text-secondary)]">
                {enabledCount} / {hub.servers.length} {tr('已启用', 'enabled')}
              </span>
              {hasUnsyncedChanges && (
                <span className="px-2 py-0.5 rounded-full bg-[#f0c674]/18 border border-[#f0c674]/40 text-[#f0c674] text-[10.5px] font-medium">
                  {tr('有未同步改动', 'Unsynced changes')}
                </span>
              )}
            </div>
            <p className="text-xs text-[var(--text-secondary)] mt-0.5 truncate">
              {tr(
                '一次维护全部 MCP Server，一键非破坏性同步到 Claude Code / Codex / Gemini / OpenCode / Qoder / Cursor / Windsurf 等 CLI 与 IDE',
                'Maintain all MCP servers in one place and sync non-destructively across all your CLIs & IDEs'
              )}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {onOpenBuiltinMcpSettings && (
            <button
              type="button"
              onClick={onOpenBuiltinMcpSettings}
              title={tr('配置 ServiceDeck 自身对外提供的 MCP Server', 'Configure ServiceDeck built-in MCP Server')}
              className="px-2.5 h-8 rounded-lg bg-[var(--bg-elevated)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)] inline-flex items-center gap-1.5 cursor-pointer transition-colors"
            >
              <Settings2 className="w-3.5 h-3.5" />
              <span>{tr('本机服务 MCP', 'Built-in MCP')}</span>
            </button>
          )}
          <button
            type="button"
            disabled={importing}
            onClick={() => void handleImportFromClis()}
            className="px-2.5 h-8 rounded-lg bg-[var(--bg-elevated)] hover:bg-[var(--bg-hover)] disabled:opacity-50 border border-[var(--border-subtle)] text-xs text-[var(--text-primary)] inline-flex items-center gap-1.5 cursor-pointer transition-colors"
          >
            {importing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5 text-[var(--accent-text)]" />}
            <span>{tr('扫描本机 CLI 导入', 'Import from CLIs')}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setPasteErr(null);
              setPasteOpen(true);
            }}
            className="px-2.5 h-8 rounded-lg bg-[var(--bg-elevated)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-xs text-[var(--text-primary)] inline-flex items-center gap-1.5 cursor-pointer transition-colors"
          >
            <ClipboardPaste className="w-3.5 h-3.5 text-[#c77dbb]" />
            <span>{tr('粘贴 JSON', 'Paste JSON')}</span>
          </button>
          <button
            type="button"
            onClick={() => openAddModal()}
            className="px-3 h-8 rounded-lg bg-[var(--bg-elevated)] hover:bg-[var(--bg-hover)] border border-[var(--border-strong)] text-xs font-medium text-[var(--text-primary)] inline-flex items-center gap-1.5 cursor-pointer transition-colors"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>{tr('新建 MCP', 'Add MCP')}</span>
          </button>
          <button
            type="button"
            disabled={syncing || saving || selectedClientIds.length === 0}
            onClick={() => void handleSync()}
            className="px-3.5 h-8 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] disabled:opacity-45 text-xs font-medium text-white inline-flex items-center gap-1.5 cursor-pointer shadow-sm transition-colors"
          >
            {syncing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Upload className="w-3.5 h-3.5" />}
            <span>
              {tr(
                `一键同步到已选 CLI (${selectedClientIds.length})`,
                `Sync to Selected (${selectedClientIds.length})`
              )}
            </span>
          </button>
        </div>
      </div>

      {/* Main Scrollable Body */}
      <div className="flex-1 min-h-0 overflow-y-auto p-5 space-y-5">
        {/* Section 1: Target CLIs & IDEs Matrix */}
        <section className="space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <h2 className="text-xs font-semibold text-[var(--text-primary)] uppercase tracking-wider">
                {tr('目标同步 CLI / IDE 客户端', 'Target CLIs & IDEs')}
              </h2>
              <span className="text-[11px] text-[var(--text-muted)]">
                {tr('勾选需要同步的客户端，同步时仅更新托管 MCP，保留各工具原有配置', 'Non-destructive merge preserves all other client settings')}
              </span>
            </div>
            <button
              type="button"
              onClick={() => void loadHub()}
              className="px-2 py-1 rounded text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] inline-flex items-center gap-1 cursor-pointer"
            >
              <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
              <span>{tr('刷新检测', 'Refresh')}</span>
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
            {clients.map((c) => {
              const checked = selectedClientIds.includes(c.id);
              const detected = c.fileExists || c.dirExists;
              const syncRes = syncResults[c.id];
              return (
                <div
                  key={c.id}
                  onClick={() => toggleClientSelection(c.id)}
                  title={c.configPath}
                  className={`p-3 rounded-xl border cursor-pointer transition-all space-y-1.5 ${
                    checked
                      ? 'bg-[var(--accent-soft)] border-[var(--accent)]'
                      : 'bg-[var(--bg-panel)] border-[var(--border-subtle)] hover:border-[var(--border-strong)]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => {}}
                        className="accent-[var(--accent)] cursor-pointer shrink-0"
                      />
                      <span className="text-xs font-semibold text-[var(--text-primary)] truncate">
                        {c.name}
                      </span>
                    </div>
                    <span className="px-1.5 py-[1px] rounded bg-[var(--bg-elevated)] text-[9.5px] font-mono uppercase text-[var(--text-muted)] shrink-0">
                      {c.category}
                    </span>
                  </div>

                  <div className="flex items-center justify-between gap-1 text-[11px]">
                    <span className="inline-flex items-center gap-1 text-[var(--text-secondary)]">
                      <span
                        className={`w-1.5 h-1.5 rounded-full ${
                          detected ? 'bg-[#4ade80]' : 'bg-[var(--text-muted)]/50'
                        }`}
                      />
                      {detected ? tr('已检测到配置目录', 'Detected') : tr('未初始化（同步时创建）', 'Will create')}
                    </span>
                    <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                      {c.existingServerNames.length} MCP
                    </span>
                  </div>

                  <div className="text-[10px] font-mono text-[var(--text-muted)] truncate">
                    {c.configPath}
                  </div>

                  {syncRes && (
                    <div
                      className={`pt-1 border-t border-[var(--border-subtle)] text-[10.5px] flex items-center gap-1 ${
                        syncRes.ok ? 'text-[#4ade80]' : 'text-[#ff8b96]'
                      }`}
                    >
                      {syncRes.ok ? (
                        <>
                          <CheckCircle2 className="w-3 h-3 shrink-0" />
                          <span>
                            {tr(
                              `已同步：写入 ${syncRes.writtenCount}${syncRes.removedCount > 0 ? ` · 移除 ${syncRes.removedCount}` : ''}`,
                              `Synced: ${syncRes.writtenCount} written`
                            )}
                          </span>
                        </>
                      ) : (
                        <>
                          <AlertTriangle className="w-3 h-3 shrink-0" />
                          <span className="truncate" title={syncRes.error}>
                            {syncRes.error}
                          </span>
                        </>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>

        {/* Section 2: Managed MCP Servers List */}
        <section className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 flex-wrap">
              <h2 className="text-xs font-semibold text-[var(--text-primary)] uppercase tracking-wider">
                {tr('统一维护的 MCP 清单', 'Managed MCP Servers')}
              </h2>
              <div className="flex items-center gap-1 bg-[var(--bg-panel)] p-0.5 rounded-lg border border-[var(--border-subtle)] text-[11px]">
                {(
                  [
                    ['all', tr('全部', 'All')],
                    ['enabled', tr('已启用', 'Enabled')],
                    ['stdio', 'Stdio'],
                    ['http', 'HTTP'],
                  ] as const
                ).map(([k, label]) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setFilterMode(k)}
                    className={`px-2 py-0.5 rounded-md cursor-pointer transition-colors ${
                      filterMode === k
                        ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] font-medium'
                        : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={() => setShowTemplates((v) => !v)}
                className={`px-2 py-1 rounded-lg border text-[11px] inline-flex items-center gap-1 cursor-pointer transition-colors ${
                  showTemplates
                    ? 'bg-[var(--accent-soft)] border-[var(--accent)] text-[var(--accent-text)]'
                    : 'bg-[var(--bg-panel)] border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                <Sparkles className="w-3 h-3" />
                <span>{tr('常用 MCP 模板', 'Templates')}</span>
              </button>
            </div>

            <div className="flex items-center gap-1.5 px-2.5 h-7 rounded-lg bg-[var(--bg-input)] border border-[var(--border-subtle)] focus-within:border-[var(--accent)] w-60">
              <Search className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
              <input
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={tr('搜索名称、命令或地址...', 'Search MCP servers...')}
                className="bg-transparent text-xs text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none flex-1 min-w-0"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  className="text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>
          </div>

          {/* Quick Templates Drawer */}
          {(showTemplates || hub.servers.length === 0) && (
            <div className="p-3.5 rounded-xl bg-[var(--bg-panel)] border border-[var(--border-subtle)] space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-[var(--text-primary)] inline-flex items-center gap-1.5">
                  <Sparkles className="w-3.5 h-3.5 text-[var(--accent-text)]" />
                  {tr('快捷模板（点击一键预填添加）', 'Quick Templates')}
                </span>
                {hub.servers.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setShowTemplates(false)}
                    className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    {tr('收起', 'Hide')}
                  </button>
                )}
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                {MCP_TEMPLATES.map((tpl) => {
                  const alreadyAdded = hub.servers.some(
                    (s) => s.name.toLowerCase() === tpl.name.toLowerCase()
                  );
                  return (
                    <button
                      key={tpl.name}
                      type="button"
                      onClick={() => openAddModal(tpl)}
                      className="p-2.5 rounded-lg bg-[var(--bg-deep)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-left cursor-pointer transition-colors space-y-1"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-mono font-semibold text-[var(--text-primary)]">
                          {tpl.name}
                        </span>
                        {alreadyAdded ? (
                          <span className="text-[10px] text-[#4ade80]">{tr('已添加', 'Added')}</span>
                        ) : (
                          <span className="text-[10px] text-[var(--accent-text)]">+ {tr('添加', 'Add')}</span>
                        )}
                      </div>
                      <div className="text-[11px] text-[var(--text-secondary)] line-clamp-1">
                        {tpl.description}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Server Cards */}
          {loading ? (
            <div className="py-12 flex items-center justify-center gap-2 text-xs text-[var(--text-muted)]">
              <Loader2 className="w-4 h-4 animate-spin" />
              <span>{tr('正在加载 MCP 配置...', 'Loading MCP servers...')}</span>
            </div>
          ) : filteredServers.length === 0 ? (
            <div className="py-10 px-4 rounded-xl bg-[var(--bg-panel)] border border-dashed border-[var(--border-strong)] text-center space-y-2">
              <Plug className="w-8 h-8 text-[var(--text-muted)] mx-auto opacity-50" />
              <div className="text-sm font-medium text-[var(--text-primary)]">
                {hub.servers.length === 0
                  ? tr('还没有统一托管的 MCP Server', 'No managed MCP servers yet')
                  : tr('没有符合筛选条件的 MCP Server', 'No matching MCP servers')}
              </div>
              <div className="text-xs text-[var(--text-secondary)] max-w-md mx-auto">
                {tr(
                  '点击右上角「扫描本机 CLI 导入」把已有的 MCP 汇总进来，或直接「新建 MCP」/「粘贴 JSON」统一维护。',
                  'Click "Import from CLIs" to collect your existing MCP servers, or add new ones here.'
                )}
              </div>
            </div>
          ) : (
            <div className="space-y-2">
              {filteredServers.map((srv) => {
                const envCount = Object.keys(srv.env || {}).length;
                const hdrCount = Object.keys(srv.headers || {}).length;
                const endpointPreview =
                  srv.transport === 'http'
                    ? srv.url || ''
                    : [srv.command || '', ...(srv.args || [])].join(' ').trim();
                const scopeLabel =
                  srv.targetClientIds && srv.targetClientIds.length > 0
                    ? srv.targetClientIds
                        .map((id) => clients.find((c) => c.id === id)?.name || id)
                        .join(', ')
                    : tr('全部已选 CLI', 'All selected CLIs');
                return (
                  <div
                    key={srv.id}
                    className={`p-3.5 rounded-xl border transition-colors flex flex-wrap items-center justify-between gap-3 ${
                      srv.enabled
                        ? 'bg-[var(--bg-panel)] border-[var(--border-subtle)] hover:border-[var(--border-strong)]'
                        : 'bg-[var(--bg-panel)]/50 border-[var(--border-subtle)] opacity-65'
                    }`}
                  >
                    <div className="flex items-start gap-3 min-w-0 flex-1">
                      {/* Enable Toggle */}
                      <button
                        type="button"
                        role="switch"
                        aria-checked={srv.enabled}
                        onClick={() => void handleToggleEnabled(srv)}
                        title={srv.enabled ? tr('点击禁用（同步时将从目标 CLI 移除）', 'Disable') : tr('点击启用', 'Enable')}
                        className={`mt-0.5 w-8 h-4.5 rounded-full transition-colors relative shrink-0 cursor-pointer ${
                          srv.enabled ? 'bg-[var(--accent)]' : 'bg-[var(--bg-hover)] border border-[var(--border-strong)]'
                        }`}
                      >
                        <span
                          className={`absolute top-0.5 w-3.5 h-3.5 rounded-full bg-white shadow transition-transform ${
                            srv.enabled ? 'left-4' : 'left-0.5'
                          }`}
                        />
                      </button>

                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-xs font-mono font-semibold text-[var(--text-primary)]">
                            {srv.name}
                          </span>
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
                          {envCount > 0 && (
                            <span className="px-1.5 py-[1px] rounded bg-[var(--bg-elevated)] text-[10px] font-mono text-[var(--text-muted)]">
                              {envCount} env
                            </span>
                          )}
                          {hdrCount > 0 && (
                            <span className="px-1.5 py-[1px] rounded bg-[var(--bg-elevated)] text-[10px] font-mono text-[var(--text-muted)]">
                              {hdrCount} headers
                            </span>
                          )}
                          <span className="text-[10.5px] text-[var(--text-muted)] truncate">
                            → {scopeLabel}
                          </span>
                        </div>

                        {srv.description && (
                          <div className="text-xs text-[var(--text-secondary)]">
                            {srv.description}
                          </div>
                        )}

                        <div
                          className="text-[11px] font-mono text-[var(--text-muted)] truncate bg-[var(--bg-deep)] px-2 py-1 rounded border border-[var(--border-subtle)]"
                          title={endpointPreview}
                        >
                          {endpointPreview}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => openEditModal(srv)}
                        title={tr('编辑', 'Edit')}
                        className="p-1.5 rounded-lg text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                      >
                        <Pencil className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDuplicateServer(srv)}
                        title={tr('复制一份', 'Duplicate')}
                        className="p-1.5 rounded-lg text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                      >
                        <Copy className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDeleteServer(srv)}
                        title={tr('删除', 'Delete')}
                        className="p-1.5 rounded-lg text-[var(--text-secondary)] hover:text-[#f75464] hover:bg-[#f75464]/15 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>

      {/* Add / Edit MCP Modal */}
      {editorOpen && (
        <div className="fixed inset-0 z-50 bg-black/55 backdrop-blur-[2px] flex items-center justify-center p-4">
          <form
            onSubmit={(e) => void handleSaveEditor(e)}
            className="w-full max-w-xl max-h-[88vh] rounded-xl bg-[var(--bg-panel)] border border-[var(--border-strong)] shadow-2xl flex flex-col overflow-hidden"
          >
            <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--border-subtle)]">
              <div className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
                <Plug className="w-4 h-4 text-[var(--accent-text)]" />
                <span>{editingId ? tr('编辑 MCP Server', 'Edit MCP Server') : tr('新建 MCP Server', 'Add MCP Server')}</span>
              </div>
              <button
                type="button"
                onClick={() => setEditorOpen(false)}
                className="p-1 rounded hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-4 space-y-3.5 text-xs">
              {editorErr && (
                <div className="px-3 py-2 rounded-lg bg-[#f75464]/15 border border-[#f75464]/40 text-[#ff8b96]">
                  {editorErr}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="space-y-1 block">
                  <span className="text-[var(--text-secondary)] font-medium">
                    {tr('MCP 名称 (Key) *', 'Server Name *')}
                  </span>
                  <input
                    autoFocus
                    value={draftName}
                    onChange={(e) => setDraftName(e.target.value)}
                    placeholder="context7 / postgres / github"
                    className="w-full px-2.5 h-8 rounded-lg bg-[var(--bg-input)] border border-[var(--border-subtle)] focus:border-[var(--accent)] font-mono text-xs text-[var(--text-primary)] outline-none"
                  />
                </label>

                <div className="space-y-1">
                  <span className="text-[var(--text-secondary)] font-medium block">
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
                            ? 'bg-[var(--accent-soft)] border-[var(--accent)] text-[var(--accent-text)] font-medium'
                            : 'bg-[var(--bg-input)] border-[var(--border-subtle)] text-[var(--text-secondary)]'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <label className="space-y-1 block">
                <span className="text-[var(--text-secondary)] font-medium">
                  {tr('用途说明（可选）', 'Description (optional)')}
                </span>
                <input
                  value={draftDesc}
                  onChange={(e) => setDraftDesc(e.target.value)}
                  placeholder={tr('例如：查询本地测试库 / 获取框架文档', 'e.g. Query test database')}
                  className="w-full px-2.5 h-8 rounded-lg bg-[var(--bg-input)] border border-[var(--border-subtle)] focus:border-[var(--accent)] text-xs text-[var(--text-primary)] outline-none"
                />
              </label>

              {draftTransport === 'stdio' ? (
                <>
                  <label className="space-y-1 block">
                    <span className="text-[var(--text-secondary)] font-medium">
                      {tr('启动命令 (command) *', 'Command *')}
                    </span>
                    <input
                      value={draftCommand}
                      onChange={(e) => setDraftCommand(e.target.value)}
                      placeholder="npx / uvx / node / python"
                      className="w-full px-2.5 h-8 rounded-lg bg-[var(--bg-input)] border border-[var(--border-subtle)] focus:border-[var(--accent)] font-mono text-xs text-[var(--text-primary)] outline-none"
                    />
                  </label>

                  <label className="space-y-1 block">
                    <span className="text-[var(--text-secondary)] font-medium">
                      {tr('命令参数 (args，每行一个参数)', 'Arguments (one per line)')}
                    </span>
                    <textarea
                      rows={3}
                      value={draftArgsText}
                      onChange={(e) => setDraftArgsText(e.target.value)}
                      placeholder={'-y\n@upstash/context7-mcp'}
                      className="w-full px-2.5 py-2 rounded-lg bg-[var(--bg-input)] border border-[var(--border-subtle)] focus:border-[var(--accent)] font-mono text-xs text-[var(--text-primary)] outline-none resize-y"
                    />
                  </label>

                  {/* Env KV editor */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="text-[var(--text-secondary)] font-medium">
                        {tr('环境变量 (env)', 'Environment Variables')}
                      </span>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setRevealSecrets((v) => !v)}
                          className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] inline-flex items-center gap-1 cursor-pointer"
                        >
                          {revealSecrets ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
                          {revealSecrets ? tr('隐藏值', 'Mask') : tr('明文查看', 'Reveal')}
                        </button>
                        <button
                          type="button"
                          onClick={() => setDraftEnvRows((r) => [...r, { key: '', value: '' }])}
                          className="text-[11px] text-[var(--accent-text)] hover:underline cursor-pointer"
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
                          className="w-44 px-2 h-7 rounded bg-[var(--bg-input)] border border-[var(--border-subtle)] font-mono text-xs outline-none"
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
                          className="flex-1 min-w-0 px-2 h-7 rounded bg-[var(--bg-input)] border border-[var(--border-subtle)] font-mono text-xs outline-none"
                        />
                        <button
                          type="button"
                          onClick={() => setDraftEnvRows((prev) => prev.filter((_, i) => i !== idx))}
                          className="p-1 text-[var(--text-muted)] hover:text-[#f75464] cursor-pointer"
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
                    <span className="text-[var(--text-secondary)] font-medium">
                      {tr('远程 MCP 地址 (url) *', 'Server URL *')}
                    </span>
                    <input
                      value={draftUrl}
                      onChange={(e) => setDraftUrl(e.target.value)}
                      placeholder="https://mcp.example.com/mcp"
                      className="w-full px-2.5 h-8 rounded-lg bg-[var(--bg-input)] border border-[var(--border-subtle)] focus:border-[var(--accent)] font-mono text-xs text-[var(--text-primary)] outline-none"
                    />
                  </label>

                  {/* HTTP Headers KV editor */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="text-[var(--text-secondary)] font-medium">
                        {tr('请求头 (headers)', 'HTTP Headers')}
                      </span>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setRevealSecrets((v) => !v)}
                          className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] inline-flex items-center gap-1 cursor-pointer"
                        >
                          {revealSecrets ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
                          {revealSecrets ? tr('隐藏值', 'Mask') : tr('明文查看', 'Reveal')}
                        </button>
                        <button
                          type="button"
                          onClick={() => setDraftHeaderRows((r) => [...r, { key: '', value: '' }])}
                          className="text-[11px] text-[var(--accent-text)] hover:underline cursor-pointer"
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
                          className="w-44 px-2 h-7 rounded bg-[var(--bg-input)] border border-[var(--border-subtle)] font-mono text-xs outline-none"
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
                          className="flex-1 min-w-0 px-2 h-7 rounded bg-[var(--bg-input)] border border-[var(--border-subtle)] font-mono text-xs outline-none"
                        />
                        <button
                          type="button"
                          onClick={() => setDraftHeaderRows((prev) => prev.filter((_, i) => i !== idx))}
                          className="p-1 text-[var(--text-muted)] hover:text-[#f75464] cursor-pointer"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                </>
              )}

              {/* Target CLI scope */}
              <div className="space-y-2 pt-1 border-t border-[var(--border-subtle)]">
                <div className="flex items-center justify-between">
                  <span className="text-[var(--text-secondary)] font-medium">
                    {tr('同步范围', 'Sync Target Scope')}
                  </span>
                  <label className="inline-flex items-center gap-1.5 cursor-pointer text-[11px]">
                    <input
                      type="checkbox"
                      checked={draftAllTargets}
                      onChange={(e) => setDraftAllTargets(e.target.checked)}
                      className="accent-[var(--accent)]"
                    />
                    <span>{tr('同步到全部已选 CLI（推荐）', 'Sync to all selected CLIs')}</span>
                  </label>
                </div>
                {!draftAllTargets && (
                  <div className="flex flex-wrap gap-1.5">
                    {clients.map((c) => {
                      const on = draftTargetIds.includes(c.id);
                      return (
                        <button
                          key={c.id}
                          type="button"
                          onClick={() =>
                            setDraftTargetIds((prev) =>
                              on ? prev.filter((id) => id !== c.id) : [...prev, c.id]
                            )
                          }
                          className={`px-2 py-1 rounded-md border text-[11px] cursor-pointer transition-colors ${
                            on
                              ? 'bg-[var(--accent-soft)] border-[var(--accent)] text-[var(--accent-text)] font-medium'
                              : 'bg-[var(--bg-deep)] border-[var(--border-subtle)] text-[var(--text-secondary)]'
                          }`}
                        >
                          {c.name}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>

            <div className="px-4 py-3 border-t border-[var(--border-subtle)] flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditorOpen(false)}
                className="px-3 h-8 rounded-lg bg-[var(--bg-elevated)] hover:bg-[var(--bg-hover)] text-xs text-[var(--text-secondary)] cursor-pointer"
              >
                {tr('取消', 'Cancel')}
              </button>
              <button
                type="submit"
                disabled={saving}
                className="px-3.5 h-8 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] disabled:opacity-50 text-xs font-medium text-white inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Check className="w-3.5 h-3.5" />
                <span>{tr('保存配置', 'Save')}</span>
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Paste JSON Import Modal */}
      {pasteOpen && (
        <div className="fixed inset-0 z-50 bg-black/55 backdrop-blur-[2px] flex items-center justify-center p-4">
          <div className="w-full max-w-lg rounded-xl bg-[var(--bg-panel)] border border-[var(--border-strong)] shadow-2xl overflow-hidden flex flex-col">
            <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--border-subtle)]">
              <span className="text-sm font-semibold text-[var(--text-primary)] inline-flex items-center gap-2">
                <ClipboardPaste className="w-4 h-4 text-[#c77dbb]" />
                {tr('粘贴 MCP JSON 快速导入', 'Import MCP Servers from JSON')}
              </span>
              <button
                type="button"
                onClick={() => setPasteOpen(false)}
                className="p-1 rounded hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-4 space-y-2.5 text-xs">
              <div className="text-[var(--text-secondary)]">
                {tr(
                  '支持直接粘贴 GitHub README 或其他客户端里的标准 mcpServers JSON 片段，自动识别 Stdio 与 HTTP 配置：',
                  'Paste standard mcpServers JSON snippet from any README or CLI config:'
                )}
              </div>
              <textarea
                autoFocus
                rows={9}
                value={pasteText}
                onChange={(e) => setPasteText(e.target.value)}
                placeholder={`{\n  "mcpServers": {\n    "context7": {\n      "command": "npx",\n      "args": ["-y", "@upstash/context7-mcp"]\n    }\n  }\n}`}
                className="w-full px-3 py-2 rounded-lg bg-[var(--bg-input)] border border-[var(--border-subtle)] focus:border-[var(--accent)] font-mono text-xs text-[var(--text-primary)] outline-none resize-y"
              />
              {pasteErr && (
                <div className="px-3 py-2 rounded-lg bg-[#f75464]/15 border border-[#f75464]/40 text-[#ff8b96]">
                  {pasteErr}
                </div>
              )}
            </div>
            <div className="px-4 py-3 border-t border-[var(--border-subtle)] flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setPasteOpen(false)}
                className="px-3 h-8 rounded-lg bg-[var(--bg-elevated)] hover:bg-[var(--bg-hover)] text-xs text-[var(--text-secondary)] cursor-pointer"
              >
                {tr('取消', 'Cancel')}
              </button>
              <button
                type="button"
                disabled={!pasteText.trim() || saving}
                onClick={() => void handlePasteImport()}
                className="px-3.5 h-8 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] disabled:opacity-45 text-xs font-medium text-white inline-flex items-center gap-1.5 cursor-pointer"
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
