import React, { useEffect, useState } from 'react';
import {
  Activity,
  Check,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Plug,
  RefreshCw,
  Shield,
  ShieldCheck,
  Sparkles,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import type { McpCallRecord, McpClientStatus, McpConfig } from '../../shared/types';
import { api } from '../lib/api';

interface McpModalProps {
  embedded?: boolean;
  onClose: () => void;
  onConfigChanged?: (cfg: McpConfig) => void;
}

const TOOL_GROUPS = [
  {
    title: '只读查询工具（默认只读模式可用）',
    badge: 'READ',
    color: 'text-[#4ade80] bg-[#4ade80]/12 border-[#4ade80]/30',
    tools: [
      { name: 'list_services', desc: '获取全部服务状态、环境、PID、端口、错误数' },
      { name: 'list_groups', desc: '获取全部编排组及成员运行状态' },
      { name: 'get_service_status', desc: '默认返回状态摘要，传 detail=full 可查看生效命令、环境和最近日志' },
      { name: 'get_logs', desc: '按服务/编排组、日志级别 (ERROR/WARN)、关键字检索实时日志' },
      { name: 'list_ports', desc: '查看本机监听端口及服务冲突情况' },
      { name: 'list_runtimes', desc: '查看已发现和下载的 JDK / Node / Maven 运行环境' },
      { name: 'diagnose_service', desc: '结构化提取最近一次启动报错根因与业务栈帧（低噪直给 AI）' },
      { name: 'probe_service_http', desc: '对本机回环服务发起安全 HTTP 健康探活并校验状态码/响应体' },
    ],
  },
  {
    title: '控制与写操作工具（需显式开启「完整控制模式」）',
    badge: 'WRITE',
    color: 'text-[#56a8f5] bg-[#3574f0]/15 border-[#3574f0]/35',
    tools: [
      { name: 'verify_service', desc: 'Runtime Harness 一站式验证：重启 → 等待真就绪 → HTTP 探活 → 失败自动诊断' },
      { name: 'start_service', desc: '按指定环境 (dev/test/prod) 启动服务并等待就绪' },
      { name: 'restart_service', desc: '重启服务（支持切换环境后生效）' },
      { name: 'stop_service', desc: '停止服务并清理全部子进程树' },
      { name: 'start_group', desc: '按 DAG 依赖一键启动整个编排组' },
      { name: 'stop_group', desc: '一键停止整个编排组内的全部服务' },
      { name: 'clear_logs', desc: '清空指定服务的控制台日志' },
      { name: 'kill_port', desc: '一键释放指定端口或 PID 的占用进程树' },
    ],
  },
];

function fmtTime(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

function maskToken(token: string): string {
  if (!token) return '（未加载）';
  if (token.length <= 12) return '••••••••';
  return `${token.slice(0, 6)}••••••••••••••••${token.slice(-6)}`;
}

export const McpModal: React.FC<McpModalProps> = ({
  embedded = false,
  onClose,
  onConfigChanged,
}) => {
  const [mcpConfig, setMcpConfig] = useState<McpConfig>({
    enabled: true,
    mode: 'readonly',
    modeConfirmedByUser: false,
  });
  const [endpoint, setEndpoint] = useState('http://127.0.0.1:19527/mcp');
  const [authToken, setAuthToken] = useState('');
  const [revealToken, setRevealToken] = useState(false);
  const [recentCalls, setRecentCalls] = useState<McpCallRecord[]>([]);
  const [snippetTab, setSnippetTab] = useState<'http' | 'claude' | 'codex' | 'stdio'>('http');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [clients, setClients] = useState<McpClientStatus[]>([]);
  const [exePath, setExePath] = useState<string | null>(null);
  const [installTransport, setInstallTransport] = useState<'http' | 'stdio'>('http');
  const [busyClientId, setBusyClientId] = useState<string | null>(null);
  const [clientMsg, setClientMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const loadClients = async () => {
    try {
      const res = await api.listMcpClients();
      setClients(res.clients || []);
      if (res.exePath) setExePath(res.exePath);
    } catch {
      // ignore
    }
  };

  const loadStatus = async () => {
    try {
      const res = await api.getMcpStatus();
      setMcpConfig(res.config);
      setEndpoint(res.endpoint);
      if (res.authToken) setAuthToken(res.authToken);
      setRecentCalls(res.recentCalls);
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    void loadStatus();
    void loadClients();
    const timer = setInterval(() => void loadStatus(), 3000);
    return () => clearInterval(timer);
  }, []);

  const handleInstallClient = async (clientId: McpClientStatus['id']) => {
    setBusyClientId(clientId);
    setClientMsg(null);
    try {
      const res = await api.installMcpClient(clientId, installTransport);
      setClients((prev) => prev.map((c) => (c.id === clientId ? res.client : c)));
      setClientMsg({ ok: true, text: res.message });
    } catch (err: unknown) {
      setClientMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyClientId(null);
    }
  };

  const handleUninstallClient = async (clientId: McpClientStatus['id']) => {
    setBusyClientId(clientId);
    setClientMsg(null);
    try {
      const res = await api.uninstallMcpClient(clientId);
      setClients((prev) => prev.map((c) => (c.id === clientId ? res.client : c)));
      setClientMsg({ ok: true, text: res.message || '已移除配置' });
    } catch (err: unknown) {
      setClientMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyClientId(null);
    }
  };

  const saveConfig = async (next: McpConfig) => {
    setSaveError(null);
    const payload: McpConfig = { ...next, modeConfirmedByUser: true };
    try {
      const res = await api.updateMcpConfig(payload);
      setMcpConfig(res.config);
      onConfigChanged?.(res.config);
    } catch (err: unknown) {
      setSaveError(err instanceof Error ? err.message : String(err));
    }
  };

  const copyText = async (key: string, text: string) => {
    await navigator.clipboard.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1500);
  };

  const handleTestPing = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (authToken) headers.Authorization = `Bearer ${authToken}`;

      const initRes = await fetch('/mcp', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'servicedeck-self-test', version: '1.0' },
          },
        }),
      });
      const initData = await initRes.json();
      if (!initRes.ok || initData.error) {
        setTestResult({ ok: false, text: initData?.error?.message || `HTTP ${initRes.status}` });
        return;
      }
      const listRes = await fetch('/mcp', {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });
      const listData = await listRes.json();
      const count = listData?.result?.tools?.length ?? 0;
      setTestResult({
        ok: true,
        text: `MCP 鉴权与握手成功 (${initData.result?.serverInfo?.name} v${initData.result?.serverInfo?.version})，已注册 ${count} 个工具！`,
      });
    } catch (err: unknown) {
      setTestResult({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setTesting(false);
    }
  };

  const tokenForDisplay = revealToken && authToken ? authToken : '<YOUR_LOCAL_AUTH_TOKEN>';
  const tokenForCopy = authToken || '<YOUR_LOCAL_AUTH_TOKEN>';

  const buildSnippets = (
    tok: string
  ): Record<'http' | 'claude' | 'codex' | 'stdio', { label: string; code: string; note?: string }> => ({
    http: {
      label: 'Cursor / Antigravity / 通用 HTTP',
      code: JSON.stringify(
        {
          mcpServers: {
            servicedeck: {
              url: endpoint,
              headers: {
                Authorization: `Bearer ${tok}`,
              },
            },
          },
        },
        null,
        2
      ),
    },
    claude: {
      label: 'Claude Code CLI',
      code: `claude mcp add --transport http servicedeck ${endpoint} --header "Authorization: Bearer ${tok}"`,
    },
    codex: {
      label: 'Codex CLI (config.toml)',
      code: `[mcp_servers.servicedeck]\nurl = "${endpoint}"\nhttp_headers = { Authorization = "Bearer ${tok}" }`,
    },
    stdio: {
      label: 'Stdio 桥接模式 (推荐 · 自动发现端口与令牌)',
      note: 'Stdio 桥接会自动读取本机 instance.json 与 auth.token，即使默认端口 19527 被占用或重启换端口也可自动发现重连。',
      code: JSON.stringify(
        {
          mcpServers: {
            servicedeck: {
              command: exePath || 'C:\\Users\\<用户名>\\AppData\\Local\\ServiceDeck\\service-deck.exe',
              args: ['--mcp'],
            },
          },
        },
        null,
        2
      ),
    },
  });

  const displaySnippets = buildSnippets(tokenForDisplay);
  const copySnippets = buildSnippets(tokenForCopy);

  const inner = (
    <div
      className={
        embedded
          ? 'w-full h-full flex flex-col overflow-hidden bg-[#181a1f]'
          : 'w-full max-w-3xl max-h-[88vh] popover-surface rounded-xl overflow-hidden flex flex-col'
      }
    >
      {/* Header */}
      {!embedded && (
        <div className="flex items-center justify-between px-4 py-3 border-b border-white/[0.08] bg-[#21242c]">
          <div className="flex items-center gap-2.5">
            <Plug className="w-4 h-4 text-[#38bdf8]" />
            <div>
              <h2 className="text-sm font-semibold text-white flex items-center gap-2">
                <span>MCP Server（供 AI 编程助手直连控服务与读日志）</span>
                <span
                  className={`px-2 py-[1px] rounded-full text-[10px] font-semibold border ${
                    mcpConfig.enabled
                      ? 'bg-[#4ade80]/15 border-[#4ade80]/35 text-[#4ade80]'
                      : 'bg-white/[0.06] border-white/[0.1] text-[#8d94a3]'
                  }`}
                >
                  {mcpConfig.enabled ? '已开启' : '已关闭'}
                </span>
              </h2>
              <p className="text-[11px] text-[#8d94a3]">
                仅监听本机回环 127.0.0.1 · 已启用同源校验与本地 Bearer Token 鉴权 · 默认只读
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-md hover:bg-white/[0.08] text-[#9aa0ae] hover:text-white cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

        <div className="flex-1 overflow-y-auto p-4 space-y-4 min-h-0">
          {saveError && (
            <div className="px-3 py-2 rounded-lg bg-[#f75464]/15 border border-[#f75464]/40 text-xs text-[#ff8b96]">
              保存 MCP 设置失败：{saveError}
            </div>
          )}

          {/* Enable + Permission Mode Controls */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
            <div className="p-3 rounded-xl bg-[#21242c] border border-white/[0.08] flex items-center justify-between">
              <div>
                <div className="text-[12.5px] font-semibold text-white">MCP 服务开关</div>
                <div className="text-[11.5px] text-[#7c8393] mt-0.5">
                  {mcpConfig.enabled ? '允许本机授权 AI 工具接入' : '已拒绝外部 MCP 请求'}
                </div>
              </div>
              <button
                type="button"
                onClick={() => void saveConfig({ ...mcpConfig, enabled: !mcpConfig.enabled })}
                className={`w-11 h-6 rounded-full transition-colors p-0.5 cursor-pointer ${
                  mcpConfig.enabled ? 'bg-[#2f7d4b]' : 'bg-[#363a45]'
                }`}
              >
                <div
                  className={`w-5 h-5 rounded-full bg-white transition-transform ${
                    mcpConfig.enabled ? 'translate-x-5' : 'translate-x-0'
                  }`}
                />
              </button>
            </div>

            <button
              type="button"
              onClick={() => void saveConfig({ ...mcpConfig, mode: 'readonly' })}
              className={`p-3 rounded-xl border text-left cursor-pointer transition-colors ${
                mcpConfig.mode === 'readonly'
                  ? 'bg-[#3574f0]/18 border-[#3574f0]/60'
                  : 'bg-[#21242c] border-white/[0.08] hover:border-white/[0.18]'
              }`}
            >
              <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-white">
                <Eye className="w-3.5 h-3.5 text-[#4ade80]" />
                只读模式（默认安全）
              </div>
              <div className="text-[11.5px] text-[#8d94a3] mt-0.5">
                AI 只能查服务状态、读日志和端口，不能启停服务或清端口
              </div>
            </button>

            <button
              type="button"
              onClick={() => void saveConfig({ ...mcpConfig, mode: 'full' })}
              className={`p-3 rounded-xl border text-left cursor-pointer transition-colors ${
                mcpConfig.mode === 'full'
                  ? 'bg-[#3574f0]/18 border-[#3574f0]/60'
                  : 'bg-[#21242c] border-white/[0.08] hover:border-white/[0.18]'
              }`}
            >
              <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-white">
                <ShieldCheck className="w-3.5 h-3.5 text-[#56a8f5]" />
                完整控制模式 (Full)
              </div>
              <div className="text-[11.5px] text-[#8d94a3] mt-0.5">
                显式授权后，允许 AI 自动启停/重启服务、清日志与释放端口
              </div>
            </button>
          </div>

          <p className="text-[11.5px] text-[#8d94a3]">切换权限后，请在 MCP 客户端刷新工具列表或重新连接。</p>

          {/* Endpoint + Auth Token + Test */}
          <div className="p-3 rounded-xl bg-[#21242c] border border-white/[0.08] space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[12.5px] font-semibold text-white">MCP 接入地址 (Streamable HTTP)</span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void copyText('endpoint', endpoint)}
                  className="px-2.5 h-[30px] rounded-lg bg-[#282c35] hover:bg-[#323744] border border-white/[0.08] text-[12px] text-white flex items-center gap-1 cursor-pointer"
                >
                  {copiedKey === 'endpoint' ? (
                    <Check className="w-3.5 h-3.5 text-[#4ade80]" />
                  ) : (
                    <Copy className="w-3.5 h-3.5" />
                  )}
                  复制地址
                </button>
                <button
                  type="button"
                  disabled={testing}
                  onClick={() => void handleTestPing()}
                  className="px-2.5 h-[30px] rounded-lg bg-[#3574f0] hover:bg-[#4682f5] disabled:opacity-45 text-[12px] text-white flex items-center gap-1 cursor-pointer"
                >
                  <Activity className="w-3.5 h-3.5" />
                  {testing ? '检测中...' : '自检握手'}
                </button>
              </div>
            </div>
            <div className="px-3 py-2 rounded-lg bg-[#181a1f] border border-white/[0.07] font-mono text-[12px] text-[#70b8ff]">
              {endpoint}
            </div>

            {/* Local Bearer Token Row */}
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-white/[0.06]">
              <div className="flex items-center gap-2 min-w-0">
                <KeyRound className="w-3.5 h-3.5 text-[#f0c674] shrink-0" />
                <span className="text-[11px] text-[#9aa0ae] shrink-0">本机鉴权 Token：</span>
                <span className="font-mono text-[11px] text-[#e6e8ee] truncate">
                  {revealToken ? authToken || '（未加载）' : maskToken(authToken)}
                </span>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => setRevealToken((v) => !v)}
                  className="px-2 h-6 rounded-md bg-[#282c35] hover:bg-[#323744] border border-white/[0.08] text-[11px] text-[#d5d8e0] flex items-center gap-1 cursor-pointer"
                >
                  {revealToken ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
                  {revealToken ? '隐藏' : '显示'}
                </button>
                <button
                  type="button"
                  disabled={!authToken}
                  onClick={() => void copyText('token', authToken)}
                  className="px-2 h-6 rounded-md bg-[#282c35] hover:bg-[#323744] disabled:opacity-40 border border-white/[0.08] text-[11px] text-[#d5d8e0] flex items-center gap-1 cursor-pointer"
                >
                  {copiedKey === 'token' ? (
                    <Check className="w-3 h-3 text-[#4ade80]" />
                  ) : (
                    <Copy className="w-3 h-3" />
                  )}
                  复制 Token
                </button>
              </div>
            </div>

            {testResult && (
              <div
                className={`px-2.5 py-1.5 rounded-lg text-xs border ${
                  testResult.ok
                    ? 'bg-[#4ade80]/12 border-[#4ade80]/35 text-[#4ade80]'
                    : 'bg-[#f75464]/15 border-[#f75464]/40 text-[#ff8b96]'
                }`}
              >
                {testResult.text}
              </div>
            )}
          </div>

          {/* One-Click AI Client Auto-Install */}
          <div className="p-3 rounded-xl bg-[#21242c] border border-white/[0.08] space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <Sparkles className="w-3.5 h-3.5 text-[#56a8f5]" />
                <span className="text-[12.5px] font-semibold text-white">
                  一键写入 AI 编程助手配置
                </span>
              </div>
              <div className="flex items-center gap-1 bg-[#181a1f] p-0.5 rounded-lg border border-white/[0.07]">
                <button
                  type="button"
                  onClick={() => setInstallTransport('http')}
                  className={`px-2 py-0.5 rounded text-[11px] cursor-pointer ${
                    installTransport === 'http'
                      ? 'bg-[#3574f0]/30 text-white font-medium'
                      : 'text-[#8d94a3] hover:text-white'
                  }`}
                >
                  HTTP 直连
                </button>
                <button
                  type="button"
                  onClick={() => setInstallTransport('stdio')}
                  className={`px-2 py-0.5 rounded text-[11px] cursor-pointer ${
                    installTransport === 'stdio'
                      ? 'bg-[#3574f0]/30 text-white font-medium'
                      : 'text-[#8d94a3] hover:text-white'
                  }`}
                >
                  Stdio 桥接 (自动寻址)
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {clients.map((c) => {
                const isBusy = busyClientId === c.id;
                return (
                  <div
                    key={c.id}
                    className={`p-2.5 rounded-lg border flex items-center justify-between gap-2 ${
                      c.installed
                        ? 'bg-[#4ade80]/8 border-[#4ade80]/30'
                        : 'bg-[#181a1f] border-white/[0.07]'
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="text-[12.5px] font-semibold text-white">{c.name}</span>
                        {c.installed ? (
                          <span className="px-1.5 py-[0.5px] rounded-full bg-[#4ade80]/18 text-[#4ade80] text-[10px] font-medium">
                            已配置{c.transport ? ` · ${c.transport.toUpperCase()}` : ''}
                          </span>
                        ) : (
                          <span className="text-[10px] text-[#7c8393]">未配置</span>
                        )}
                      </div>
                      <div
                        className="text-[10px] font-mono text-[#7c8393] truncate mt-0.5"
                        title={c.configPath}
                      >
                        {c.configPath || c.description}
                      </div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleInstallClient(c.id)}
                        className="px-2.5 h-6 rounded-md bg-[#3574f0] hover:bg-[#4682f5] disabled:opacity-45 text-white text-[11px] font-medium cursor-pointer"
                      >
                        {isBusy ? '写入中...' : c.installed ? '更新' : '一键写入'}
                      </button>
                      {c.installed && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handleUninstallClient(c.id)}
                          title="从该客户端移除 ServiceDeck MCP"
                          className="p-1 h-6 rounded-md bg-[#472128]/70 hover:bg-[#5e2a34] text-[#ff8b96] cursor-pointer"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            {clientMsg && (
              <div
                className={`px-2.5 py-1.5 rounded-lg text-[11.5px] border ${
                  clientMsg.ok
                    ? 'bg-[#4ade80]/12 border-[#4ade80]/35 text-[#4ade80]'
                    : 'bg-[#f75464]/15 border-[#f75464]/40 text-[#ff8b96]'
                }`}
              >
                {clientMsg.text}
              </div>
            )}
          </div>

          {/* Client Config Snippets */}
          <div className="p-3 rounded-xl bg-[#21242c] border border-white/[0.08] space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1 flex-wrap">
                {(['http', 'claude', 'codex', 'stdio'] as const).map((k) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setSnippetTab(k)}
                    className={`px-2.5 py-1 rounded-md text-[11px] cursor-pointer transition-colors ${
                      snippetTab === k
                        ? 'bg-[#3574f0]/28 text-white font-medium'
                        : 'text-[#8d94a3] hover:bg-white/[0.05] hover:text-white'
                    }`}
                  >
                    {displaySnippets[k].label}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={() => void copyText('snippet', copySnippets[snippetTab].code)}
                className="px-2.5 h-7 rounded-lg bg-[#282c35] hover:bg-[#323744] border border-white/[0.08] text-xs text-[#e6e8ee] flex items-center gap-1 cursor-pointer"
              >
                {copiedKey === 'snippet' ? (
                  <Check className="w-3.5 h-3.5 text-[#4ade80]" />
                ) : (
                  <Copy className="w-3.5 h-3.5" />
                )}
                复制配置（含真实 Token）
              </button>
            </div>
            {displaySnippets[snippetTab].note && (
              <div className="text-[11px] text-[#9aa0ae]">{displaySnippets[snippetTab].note}</div>
            )}
            <pre className="p-3 rounded-lg bg-[#181a1f] border border-white/[0.07] font-mono text-[11.5px] text-[#d5d8e0] overflow-x-auto m-0">
              {displaySnippets[snippetTab].code}
            </pre>
          </div>

          {/* Available MCP Tools */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {TOOL_GROUPS.map((grp) => (
              <div
                key={grp.title}
                className="p-3 rounded-xl bg-[#21242c] border border-white/[0.08] space-y-2"
              >
                <div className="flex items-center gap-2">
                  <span className={`px-1.5 py-[1px] rounded text-[9.5px] font-bold border ${grp.color}`}>
                    {grp.badge}
                  </span>
                  <span className="text-[12.5px] font-semibold text-white">{grp.title}</span>
                </div>
                <div className="space-y-1.5">
                  {grp.tools.map((t) => (
                    <div key={t.name} className="text-[11.5px] leading-snug">
                      <span className="font-mono text-[#70b8ff]">{t.name}</span>
                      <span className="text-[#8d94a3]"> — {t.desc}</span>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>

          {/* Live Recent AI Tool Call Audit Log */}
          <div className="p-3 rounded-xl bg-[#21242c] border border-white/[0.08] space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-[12.5px] font-semibold text-white flex items-center gap-1.5">
                <Terminal className="w-3.5 h-3.5 text-[#f0c674]" />
                最近 AI 工具调用记录 ({recentCalls.length})
              </span>
              <button
                type="button"
                onClick={() => void loadStatus()}
                className="text-[11px] text-[#56a8f5] hover:underline flex items-center gap-1 cursor-pointer"
              >
                <RefreshCw className="w-3 h-3" /> 刷新
              </button>
            </div>
            {recentCalls.length === 0 ? (
              <div className="py-4 text-center text-xs text-[#666c7a]">
                暂无 AI 调用记录 — 连接客户端后，每次工具调用都会实时显示在这里（敏感字段已自动脱敏）
              </div>
            ) : (
              <div className="max-h-40 overflow-y-auto divide-y divide-white/[0.05] rounded-lg border border-white/[0.07]">
                {recentCalls.map((c) => (
                  <div
                    key={c.id}
                    className="px-2.5 py-1.5 bg-[#181a1f] flex items-center gap-2 text-[11px] font-mono"
                  >
                    <span className="text-[#666c7a] shrink-0">{fmtTime(c.ts)}</span>
                    <span className={c.ok ? 'text-[#4ade80]' : 'text-[#ff8b96]'}>
                      {c.ok ? '✓' : '✖'}
                    </span>
                    <span className="text-[#70b8ff] shrink-0">{c.tool}</span>
                    <span className="text-[#9aa0ae] truncate flex-1">{c.summary || '()'}</span>
                    <span className="text-[#666c7a] shrink-0">{c.durationMs}ms</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        <div className="px-4 py-2.5 border-t border-white/[0.07] bg-[#1e2027] flex items-center justify-between text-[11px] text-[#8d94a3]">
          <span className="inline-flex items-center gap-1.5">
            <Shield className="w-3.5 h-3.5 text-[#4ade80]" />
            凭据仅保存在本机数据目录 auth.token 中，请勿泄露给不可信网页或外部脚本
          </span>
          {!embedded && (
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 h-7 rounded-lg bg-[#282c35] hover:bg-[#323744] text-xs text-white cursor-pointer"
            >
              关闭
            </button>
          )}
        </div>
      </div>
  );

  if (embedded) return inner;
  return (
    <div className="sd-modal-backdrop fixed inset-0 z-50 flex items-center justify-center p-4">
      {inner}
    </div>
  );
};
