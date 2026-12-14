import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  FilePlus2,
  Laptop,
  Loader2,
  PlugZap,
  Power,
  RefreshCw,
  Terminal,
  Trash2,
  Unplug,
  Zap,
} from 'lucide-react';
import type { McpGatewayClientStatus, McpGatewaySummary } from '../../shared/types';
import { useI18n } from '../lib/i18n';

interface McpGatewayClientsSectionProps {
  clients: McpGatewayClientStatus[];
  gateway: McpGatewaySummary;
  loading?: boolean;
  refreshingClients: boolean;
  busyClientId: string | null;
  batchInjecting: boolean;
  onRefreshClients: () => void;
  onInjectClient: (client: McpGatewayClientStatus) => void;
  onRemoveClient: (client: McpGatewayClientStatus) => void;
  onBatchInject: (clientIds?: string[], onlyDetected?: boolean) => void;
  togglingGateway?: boolean;
  onToggleGateway?: (enabled: boolean) => void;
  onOpenGatewaySettings?: () => void;
  onOpenManualGuide?: () => void;
  onCopyPath?: (path: string) => void;
}

function shortenPath(fullPath: string): string {
  if (!fullPath) return '';
  const normalized = fullPath.replace(/\\/g, '/');
  const m = normalized.match(/\/Users\/[^/]+(\/.*)$/) || normalized.match(/\/home\/[^/]+(\/.*)$/);
  if (m) return `~${m[1]}`;
  return normalized;
}

export const McpGatewayClientsSection: React.FC<McpGatewayClientsSectionProps> = ({
  clients,
  gateway,
  loading = false,
  refreshingClients,
  busyClientId,
  batchInjecting,
  onRefreshClients,
  onInjectClient,
  onRemoveClient,
  onBatchInject,
  togglingGateway = false,
  onToggleGateway,
  onOpenGatewaySettings,
  onOpenManualGuide,
  onCopyPath,
}) => {
  const { tr } = useI18n();
  const [viewFilter, setViewFilter] = useState<'detected' | 'installed' | 'all'>('detected');
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());

  const stats = useMemo(() => {
    const detected = clients.filter((c) => c.detected);
    const detectedOrInstalled = clients.filter((c) => c.detected || c.installed);
    const installed = clients.filter((c) => c.installed);
    const ready = clients.filter((c) => c.connectionState === 'ready');
    const outdated = clients.filter((c) => c.connectionState === 'needs_update');
    const detectedReady = clients.filter((c) => c.detected && c.connectionState === 'ready');
    const detectedPending = clients.filter(
      (c) => (c.detected || c.installed) && c.connectionState !== 'ready'
    );
    return {
      detected,
      detectedOrInstalled,
      installed,
      ready,
      outdated,
      detectedReady,
      detectedPending,
    };
  }, [clients]);

  const visibleClients = useMemo(() => {
    if (viewFilter === 'detected') return stats.detectedOrInstalled;
    if (viewFilter === 'installed') return stats.installed;
    return clients;
  }, [clients, stats.detectedOrInstalled, stats.installed, viewFilter]);

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const batchDisabled =
    !gateway.enabled ||
    batchInjecting ||
    busyClientId !== null ||
    stats.detected.length === 0 ||
    stats.detectedPending.length === 0;

  const batchLabel = !gateway.enabled
    ? tr('请先启用网关', 'Enable Gateway First')
    : stats.detected.length === 0
      ? tr('未发现本机客户端', 'No Local Clients Found')
      : stats.detectedPending.length > 0
        ? tr(
            `一键注入已检测 (${stats.detectedPending.length})`,
            `Inject Detected (${stats.detectedPending.length})`
          )
        : tr(
            `已检测客户端全部就绪 (${stats.detectedReady.length}/${stats.detected.length})`,
            `All Detected Ready (${stats.detectedReady.length}/${stats.detected.length})`
          );

  const batchTitle = !gateway.enabled
    ? tr('MCP 网关已关闭，请先在网关设置中启用后再批量接入', 'Enable the MCP gateway before batch injecting')
    : stats.detected.length === 0
      ? tr('未检测到本机 CLI / IDE 配置目录，可切换「全部支持」预创建配置', 'No local CLI/IDE detected; switch to All Supported to pre-create configs')
      : stats.detectedPending.length === 0
        ? tr('所有已检测到的客户端配置均与当前网关一致', 'All detected clients match the current gateway')
        : tr('一键将 ServiceDeck 网关写入所有待接入或待更新的已检测客户端', 'Inject ServiceDeck gateway into all pending detected clients');

  return (
    <div className="space-y-3">
      {/* Gateway Disabled Alert Strip */}
      {!gateway.enabled && (
        <div className="rounded-xl bg-[#472128] border border-[#f87171]/35 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex items-center gap-2 text-[12.5px] text-[#fca5a5] min-w-0">
            <AlertTriangle className="w-4 h-4 text-[#f87171] shrink-0" />
            <span>
              {tr(
                'MCP 网关当前已关闭，已写入的客户端配置暂无法连接。请先启用网关后再进行批量接入与连通测试。',
                'MCP Gateway is currently disabled. Enable it before batch injecting or probing.'
              )}
            </span>
          </div>
          {(onToggleGateway || onOpenGatewaySettings) && (
            <button
              type="button"
              disabled={togglingGateway}
              onClick={() => {
                if (onToggleGateway) onToggleGateway(true);
                else onOpenGatewaySettings?.();
              }}
              className="sd-press sd-solid-cta px-3.5 h-[30px] rounded-full bg-[var(--accent)] hover:bg-[var(--accent-hover)] disabled:opacity-50 text-white text-[12px] font-medium inline-flex items-center gap-1.5 cursor-pointer shrink-0 shadow-sm"
            >
              {togglingGateway ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Power className="w-3.5 h-3.5" />
              )}
              <span>{tr('启用网关', 'Enable Gateway')}</span>
            </button>
          )}
        </div>
      )}

      {/* Filter Tabs & Batch Actions Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-0.5 bg-[#21242c] p-0.5 rounded-lg border border-white/[0.07] text-[12px]">
            {(
              [
                [
                  'detected',
                  `${tr('本机已检测', 'Detected')} (${stats.detectedOrInstalled.length})`,
                ],
                [
                  'installed',
                  `${tr('已接入', 'Configured')} (${stats.installed.length})`,
                ],
                [
                  'all',
                  `${tr('全部支持', 'All Supported')} (${clients.length})`,
                ],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                onClick={() => setViewFilter(k)}
                className={`px-2.5 h-[28px] rounded-md cursor-pointer transition-colors ${
                  viewFilter === k
                    ? 'bg-[#3574f0]/22 text-[#70b8ff] font-medium'
                    : 'text-[#9aa0ae] hover:text-white'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={refreshingClients}
            onClick={onRefreshClients}
            title={tr('重新扫描本机各 CLI / IDE 配置文件', 'Rescan local CLI config files')}
            className="px-2.5 h-[30px] rounded-lg bg-[#282c35] hover:bg-[#323744] disabled:opacity-50 border border-white/[0.08] text-[12px] text-[#e6e8ee] inline-flex items-center gap-1.5 cursor-pointer transition-colors"
          >
            <RefreshCw className={`w-3.5 h-3.5 text-[#9aa0ae] ${refreshingClients ? 'animate-spin' : ''}`} />
            <span>{tr('重新检测', 'Rescan')}</span>
          </button>

          {gateway.enabled && stats.outdated.length > 0 && (
            <button
              type="button"
              disabled={batchInjecting || busyClientId !== null}
              onClick={() =>
                onBatchInject(
                  stats.outdated.map((c) => c.id),
                  false
                )
              }
              className="px-3 h-[30px] rounded-lg bg-[#d97706] hover:bg-[#f59e0b] disabled:opacity-50 text-white text-[12px] font-medium inline-flex items-center gap-1.5 cursor-pointer transition-colors"
            >
              {batchInjecting ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Zap className="w-3.5 h-3.5" />
              )}
              <span>
                {tr(
                  `一键更新过期 (${stats.outdated.length})`,
                  `Update Outdated (${stats.outdated.length})`
                )}
              </span>
            </button>
          )}

          <button
            type="button"
            disabled={batchDisabled}
            onClick={() =>
              onBatchInject(
                stats.detectedPending.map((c) => c.id),
                true
              )
            }
            title={batchTitle}
            className={`px-3 h-[30px] rounded-lg text-[12px] font-medium inline-flex items-center gap-1.5 transition-colors ${
              batchDisabled
                ? 'bg-[#282c35] border border-white/[0.08] text-[#9aa0ae] opacity-65 cursor-not-allowed'
                : 'bg-[#3574f0] hover:bg-[#4582f7] text-white cursor-pointer shadow-sm'
            }`}
          >
            {batchInjecting ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : !gateway.enabled ? (
              <AlertTriangle className="w-3.5 h-3.5 text-[#f87171]" />
            ) : (
              <PlugZap className="w-3.5 h-3.5" />
            )}
            <span>{batchLabel}</span>
          </button>
        </div>
      </div>

      {/* Loading State */}
      {loading && clients.length === 0 ? (
        <div className="py-10 flex items-center justify-center gap-2 text-[12.5px] text-[#7c8393]">
          <Loader2 className="w-4 h-4 animate-spin" />
          <span>{tr('正在检测本机 CLI / IDE 配置...', 'Scanning local CLI / IDE configs...')}</span>
        </div>
      ) : visibleClients.length === 0 ? (
        /* Empty State — Clear Distinction Between Zero Local Clients vs Empty Installed Filter */
        <div className="rounded-xl bg-[#21242c] border border-dashed border-white/[0.12] px-5 py-7 text-center space-y-3">
          <div className="text-[13.5px] font-semibold text-white">
            {viewFilter === 'detected'
              ? tr('未发现本机客户端', 'No Local Clients Detected')
              : viewFilter === 'installed'
                ? tr('暂未接入任何客户端', 'No Configured Clients Yet')
                : tr('暂无支持的客户端', 'No Supported Clients')}
          </div>
          <p className="text-[12px] text-[#9aa0ae] max-w-lg mx-auto leading-relaxed">
            {viewFilter === 'detected'
              ? tr(
                  `未在当前用户目录检测到已安装的 CLI / IDE 配置目录。你可以切换到「全部支持 (${clients.length})」为 Qoder、Claude Code、Codex 等预创建接入配置，或查看手动配置示例。`,
                  `No local CLI/IDE config directories were detected. Switch to All Supported (${clients.length}) to create configs in advance, or view manual snippets.`
                )
              : tr(
                  '可切换到「本机已检测」或「全部支持」一键写入 servicedeck 统一网关入口，或查看手动配置示例。',
                  'Switch to Detected or All Supported to inject the servicedeck gateway entry, or view manual snippets.'
                )}
          </p>
          <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
            {viewFilter !== 'all' && (
              <button
                type="button"
                onClick={() => setViewFilter('all')}
                className="px-3.5 h-[32px] rounded-lg bg-[#3574f0] hover:bg-[#4582f7] text-white text-[12px] font-medium inline-flex items-center gap-1.5 cursor-pointer transition-colors"
              >
                <PlugZap className="w-3.5 h-3.5" />
                <span>{tr(`查看全部支持 (${clients.length})`, `View All Supported (${clients.length})`)}</span>
              </button>
            )}
            {onOpenManualGuide && (
              <button
                type="button"
                onClick={onOpenManualGuide}
                className="px-3.5 h-[32px] rounded-lg bg-[#282c35] hover:bg-[#323744] border border-white/[0.08] text-[12px] text-[#e6e8ee] inline-flex items-center gap-1.5 cursor-pointer transition-colors"
              >
                <Code2 className="w-3.5 h-3.5 text-[#70b8ff]" />
                <span>{tr('手动配置示例', 'Manual Config Snippet')}</span>
              </button>
            )}
          </div>
        </div>
      ) : (
        /* Compact Client List (Name + Status + Actions Visible Immediately; Path & Diagnostics On Demand) */
        <div className="rounded-xl bg-[#21242c] border border-white/[0.08] divide-y divide-white/[0.06] overflow-hidden">
          {visibleClients.map((client) => {
            const isBusy = busyClientId === client.id || batchInjecting;
            const isReady = client.connectionState === 'ready';
            const isOutdated = client.connectionState === 'needs_update';
            const isDisabled = client.connectionState === 'gateway_disabled';
            const isUnreachable = client.connectionState === 'gateway_unreachable';
            const isExpanded = expandedIds.has(client.id);
            const willCreateFile = !client.installed && !client.detected;

            const statusBadge = isReady
              ? {
                  label: tr('已接入 · 就绪', 'Ready'),
                  cls: 'bg-[#4ade80]/12 border-[#4ade80]/30 text-[#4ade80]',
                  dot: 'bg-[#4ade80]',
                }
              : isOutdated
                ? {
                    label: tr('已接入 · 需更新', 'Needs Update'),
                    cls: 'bg-[#fbbf24]/15 border-[#fbbf24]/35 text-[#fbbf24]',
                    dot: 'bg-[#fbbf24]',
                  }
                : isDisabled
                  ? {
                      label: tr('已写入 · 网关已关闭', 'Configured · Gateway Off'),
                      cls: 'bg-[#f87171]/15 border-[#f87171]/35 text-[#f87171]',
                      dot: 'bg-[#f87171]',
                    }
                  : isUnreachable
                    ? {
                        label: tr('配置一致 · 网关不可达', 'Configured · Unreachable'),
                        cls: 'bg-[#f87171]/15 border-[#f87171]/35 text-[#f87171]',
                        dot: 'bg-[#f87171]',
                      }
                    : {
                        label: tr('未接入', 'Not Configured'),
                        cls: 'bg-[#282c35] border-white/[0.08] text-[#9aa0ae]',
                        dot: 'bg-[#7c8393]',
                      };

            return (
              <div
                key={client.id}
                className={`transition-colors ${
                  isExpanded ? 'bg-[#181a1f]' : 'hover:bg-white/[0.02]'
                }`}
              >
                {/* Primary Compact Row */}
                <div className="px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2.5">
                  <div className="flex flex-wrap items-center gap-2 min-w-0 flex-1">
                    <button
                      type="button"
                      onClick={() => toggleExpand(client.id)}
                      aria-expanded={isExpanded}
                      title={
                        isExpanded
                          ? tr('收起路径与诊断详情', 'Hide path & diagnostics')
                          : tr('展开配置路径与诊断原因', 'Show config path & diagnostics')
                      }
                      className="w-6 h-6 rounded-md hover:bg-[#323744] text-[#9aa0ae] hover:text-white inline-flex items-center justify-center shrink-0 cursor-pointer transition-colors"
                    >
                      {isExpanded ? (
                        <ChevronDown className="w-4 h-4" />
                      ) : (
                        <ChevronRight className="w-4 h-4" />
                      )}
                    </button>

                    {client.category === 'cli' ? (
                      <Terminal className="w-4 h-4 text-[#70b8ff] shrink-0" />
                    ) : (
                      <Laptop className="w-4 h-4 text-[#c77dbb] shrink-0" />
                    )}

                    <span
                      className="text-[13px] font-semibold text-white truncate"
                      title={client.name}
                    >
                      {client.name}
                    </span>

                    <span
                      className={`px-2 py-0.5 rounded-full border text-[12px] font-medium inline-flex items-center gap-1.5 shrink-0 ${statusBadge.cls}`}
                    >
                      <span className={`w-1.5 h-1.5 rounded-full ${statusBadge.dot}`} />
                      {statusBadge.label}
                    </span>

                    {willCreateFile ? (
                      <span className="text-[12px] text-[#9aa0ae] truncate">
                        {tr('未发现目录 · 将创建配置文件', 'Dir not found · creates config file')}
                      </span>
                    ) : client.otherServerCount > 0 ? (
                      <span className="text-[12px] text-[#9aa0ae] truncate">
                        {tr(`原有 ${client.otherServerCount} 个 MCP`, `${client.otherServerCount} other MCPs`)}
                      </span>
                    ) : null}
                  </div>

                  {/* Direct Row Actions (Height 30px, Clear Labels) */}
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => toggleExpand(client.id)}
                      className="px-2.5 h-[30px] rounded-lg bg-transparent hover:bg-[#323744] text-[12px] text-[#9aa0ae] hover:text-white cursor-pointer transition-colors"
                    >
                      {isExpanded ? tr('收起', 'Hide') : tr('详情', 'Details')}
                    </button>

                    {!client.installed ? (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => onInjectClient(client)}
                        title={
                          willCreateFile
                            ? tr(
                                `当前未检测到配置目录，点击将自动创建 ${shortenPath(client.configPath)} 并写入 servicedeck 入口`,
                                `Will create ${shortenPath(client.configPath)} and write servicedeck entry`
                              )
                            : tr('仅写入单个 servicedeck 网关入口，保留其他配置', 'Write servicedeck gateway entry')
                        }
                        className="px-3 h-[30px] rounded-lg bg-[#3574f0] hover:bg-[#4582f7] disabled:opacity-50 text-white text-[12px] font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer transition-colors whitespace-nowrap"
                      >
                        {busyClientId === client.id ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : willCreateFile ? (
                          <FilePlus2 className="w-3.5 h-3.5" />
                        ) : (
                          <PlugZap className="w-3.5 h-3.5" />
                        )}
                        <span>
                          {willCreateFile
                            ? tr('创建接入配置', 'Create Config')
                            : tr('一键注入', 'Inject')}
                        </span>
                      </button>
                    ) : isOutdated ? (
                      <>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => onInjectClient(client)}
                          className="px-3 h-[30px] rounded-lg bg-[#d97706] hover:bg-[#f59e0b] disabled:opacity-50 text-white text-[12px] font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer transition-colors whitespace-nowrap"
                        >
                          {busyClientId === client.id ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Zap className="w-3.5 h-3.5" />
                          )}
                          <span>{tr('更新配置', 'Update')}</span>
                        </button>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => onRemoveClient(client)}
                          title={tr('从该客户端移除 servicedeck 入口', 'Remove servicedeck entry')}
                          className="px-2.5 h-[30px] rounded-lg bg-[#282c35] hover:bg-[#472128] text-[#9aa0ae] hover:text-[#f87171] border border-white/[0.07] text-[12px] inline-flex items-center gap-1 cursor-pointer transition-colors"
                        >
                          <Unplug className="w-3.5 h-3.5" />
                          <span>{tr('移除', 'Remove')}</span>
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => onInjectClient(client)}
                          title={tr('重新写入最新网关地址与鉴权 Token', 'Re-write latest URL & token')}
                          className="px-3 h-[30px] rounded-lg bg-[#282c35] hover:bg-[#323744] disabled:opacity-50 border border-white/[0.08] text-[12px] text-[#e6e8ee] inline-flex items-center justify-center gap-1.5 cursor-pointer transition-colors whitespace-nowrap"
                        >
                          {busyClientId === client.id ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <RefreshCw className="w-3.5 h-3.5 text-[#70b8ff]" />
                          )}
                          <span>{tr('重写入', 'Sync')}</span>
                        </button>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => onRemoveClient(client)}
                          title={tr('仅移除 servicedeck 入口，保留其他 MCP', 'Remove only servicedeck entry')}
                          className="px-2.5 h-[30px] rounded-lg bg-[#282c35] hover:bg-[#472128] text-[#9aa0ae] hover:text-[#f87171] border border-white/[0.07] text-[12px] inline-flex items-center gap-1 cursor-pointer transition-colors"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          <span>{tr('移除', 'Remove')}</span>
                        </button>
                      </>
                    )}
                  </div>
                </div>

                {/* On-Demand Expandable Diagnostics & Config Path Drawer */}
                {isExpanded && (
                  <div className="px-4 pb-3 pt-2 border-t border-white/[0.05] bg-[#181a1f] space-y-2 text-[12px]">
                    <div className="flex flex-wrap items-start gap-2">
                      <span className="text-[#7c8393] shrink-0">
                        {tr('状态说明：', 'Status: ')}
                      </span>
                      <span
                        className={
                          isOutdated
                            ? 'text-[#fbbf24]'
                            : isDisabled || isUnreachable
                              ? 'text-[#fca5a5]'
                              : 'text-[#e6e8ee]'
                        }
                      >
                        {willCreateFile
                          ? tr(
                              '本机未检测到配置目录；点击「创建接入配置」将自动创建配置文件并写入 servicedeck 入口。',
                              'Config directory not found locally; clicking Create Config will create the file and write the servicedeck entry.'
                            )
                          : client.statusNote}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[#7c8393] shrink-0">
                        {tr('配置路径：', 'Config Path: ')}
                      </span>
                      <code
                        className="font-mono text-[12px] text-[#70b8ff] bg-[#12141a] px-2 py-0.5 rounded border border-white/[0.06] break-all select-all"
                        title={client.configPath}
                      >
                        {client.configPath}
                      </code>
                      {onCopyPath && (
                        <button
                          type="button"
                          onClick={() => onCopyPath(client.configPath)}
                          className="px-2 h-[26px] rounded bg-[#282c35] hover:bg-[#323744] border border-white/[0.08] text-[11px] text-[#e6e8ee] inline-flex items-center gap-1 cursor-pointer"
                        >
                          <Copy className="w-3 h-3" />
                          <span>{tr('复制路径', 'Copy Path')}</span>
                        </button>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11.5px] text-[#9aa0ae]">
                      <span>
                        {tr('本机检测：', 'Local Detection: ')}
                        {client.detected ? tr('已检测到目录/文件', 'Detected') : tr('未检测到目录', 'Not detected')}
                      </span>
                      {client.installed && (
                        <>
                          <span>
                            {tr('协议：', 'Transport: ')}
                            {client.transport?.toUpperCase() || '—'}
                          </span>
                          <span>
                            {tr('地址匹配：', 'URL Match: ')}
                            {client.urlMatches ? tr('一致', 'Yes') : tr('不一致', 'Mismatch')}
                          </span>
                          <span>
                            {tr('Token 匹配：', 'Token Match: ')}
                            {client.tokenMatches ? tr('一致', 'Yes') : tr('不一致', 'Mismatch')}
                          </span>
                        </>
                      )}
                      <span>
                        {tr('其他 MCP：', 'Other MCPs: ')}
                        {client.otherServerCount}
                      </span>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      <div className="text-[12px] text-[#7c8393] leading-relaxed">
        {tr(
          '说明：注入仅写入或更新单个 servicedeck 网关入口（无损保留其他配置与已有 MCP）；若目标客户端已打开，请重启会话或重载 MCP 配置生效。',
          'Injection writes/updates only the single servicedeck gateway entry while preserving all other settings and MCPs.'
        )}
      </div>
    </div>
  );
};
