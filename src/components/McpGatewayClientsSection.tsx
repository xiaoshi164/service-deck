import React, { useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Laptop,
  Loader2,
  PlugZap,
  RefreshCw,
  Terminal,
  Trash2,
  Unplug,
  Zap,
} from 'lucide-react';
import type {
  McpGatewayClientStatus,
  McpGatewayProbeResult,
  McpGatewaySummary,
} from '../../shared/types';
import { useI18n } from '../lib/i18n';

interface McpGatewayClientsSectionProps {
  clients: McpGatewayClientStatus[];
  gateway: McpGatewaySummary;
  probeResult: McpGatewayProbeResult | null;
  probing: boolean;
  refreshingClients: boolean;
  busyClientId: string | null;
  batchInjecting: boolean;
  onPingGateway: () => void;
  onRefreshClients: () => void;
  onInjectClient: (client: McpGatewayClientStatus) => void;
  onRemoveClient: (client: McpGatewayClientStatus) => void;
  onBatchInject: (clientIds?: string[], onlyDetected?: boolean) => void;
}

function shortenPath(fullPath: string): string {
  if (!fullPath) return '';
  const normalized = fullPath.replace(/\\/g, '/');
  const m = normalized.match(/\/Users\/[^/]+(\/.*)$/) || normalized.match(/\/home\/[^/]+(\/.*)$/);
  if (m) return `~${m[1]}`;
  return normalized;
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

export const McpGatewayClientsSection: React.FC<McpGatewayClientsSectionProps> = ({
  clients,
  gateway,
  probeResult,
  probing,
  refreshingClients,
  busyClientId,
  batchInjecting,
  onPingGateway,
  onRefreshClients,
  onInjectClient,
  onRemoveClient,
  onBatchInject,
}) => {
  const { tr } = useI18n();
  const [viewFilter, setViewFilter] = useState<'all' | 'detected' | 'installed'>('all');

  const stats = useMemo(() => {
    const detected = clients.filter((c) => c.detected);
    const installed = clients.filter((c) => c.installed);
    const ready = clients.filter((c) => c.connectionState === 'ready');
    const outdated = clients.filter((c) => c.connectionState === 'needs_update');
    const detectedPending = clients.filter(
      (c) => (c.detected || c.installed) && c.connectionState !== 'ready'
    );
    return { detected, installed, ready, outdated, detectedPending };
  }, [clients]);

  const visibleClients = useMemo(() => {
    if (viewFilter === 'detected') return clients.filter((c) => c.detected || c.installed);
    if (viewFilter === 'installed') return clients.filter((c) => c.installed);
    return clients;
  }, [clients, viewFilter]);

  return (
    <div className="pt-3 border-t border-white/[0.07] space-y-3">
      {/* Live Gateway Link Status & Batch Actions Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[11.5px] font-semibold text-[#e6e8ee] inline-flex items-center gap-1.5">
            <PlugZap className="w-3.5 h-3.5 text-[#70b8ff]" />
            {tr('一键注入到本机 CLI / IDE（仅写入 servicedeck 单网关）', 'One-Click Inject to Local CLIs / IDEs')}
          </span>

          <div className="flex items-center gap-0.5 bg-[#181a1f] p-0.5 rounded-lg border border-white/[0.07] text-[10.5px]">
            {(
              [
                ['all', `${tr('全部', 'All')} (${clients.length})`],
                ['detected', `${tr('本机已检测', 'Detected')} (${stats.detected.length})`],
                ['installed', `${tr('已接入', 'Installed')} (${stats.installed.length})`],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                onClick={() => setViewFilter(k)}
                className={`px-2 py-0.5 rounded-md cursor-pointer transition-colors ${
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
            disabled={probing}
            onClick={onPingGateway}
            title={tr('向本机 /mcp 端口发起真实 JSON-RPC 握手并获取工具数', 'Probe local /mcp endpoint via JSON-RPC')}
            className="px-2.5 h-7 rounded-lg bg-[#282c35] hover:bg-[#323744] disabled:opacity-50 border border-white/[0.08] text-[11px] text-[#e6e8ee] inline-flex items-center gap-1 cursor-pointer transition-colors"
          >
            {probing ? (
              <Loader2 className="w-3 h-3 animate-spin text-[#70b8ff]" />
            ) : (
              <Activity className="w-3 h-3 text-[#4ade80]" />
            )}
            <span>{tr('检测网关连通', 'Ping Gateway')}</span>
          </button>

          <button
            type="button"
            disabled={refreshingClients}
            onClick={onRefreshClients}
            title={tr('重新扫描本机各 CLI / IDE 配置文件', 'Rescan local CLI config files')}
            className="px-2.5 h-7 rounded-lg bg-[#282c35] hover:bg-[#323744] disabled:opacity-50 border border-white/[0.08] text-[11px] text-[#e6e8ee] inline-flex items-center gap-1 cursor-pointer transition-colors"
          >
            <RefreshCw className={`w-3 h-3 text-[#9aa0ae] ${refreshingClients ? 'animate-spin' : ''}`} />
            <span>{tr('重新检测', 'Rescan')}</span>
          </button>

          {stats.outdated.length > 0 && (
            <button
              type="button"
              disabled={batchInjecting || busyClientId !== null}
              onClick={() =>
                onBatchInject(
                  stats.outdated.map((c) => c.id),
                  false
                )
              }
              className="px-2.5 h-7 rounded-lg bg-[#d97706] hover:bg-[#f59e0b] disabled:opacity-50 text-white text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer transition-colors"
            >
              {batchInjecting ? (
                <Loader2 className="w-3 h-3 animate-spin" />
              ) : (
                <Zap className="w-3 h-3" />
              )}
              <span>
                {tr(
                  `一键更新 ${stats.outdated.length} 个过期配置`,
                  `Update ${stats.outdated.length} outdated`
                )}
              </span>
            </button>
          )}

          <button
            type="button"
            disabled={batchInjecting || busyClientId !== null || stats.detectedPending.length === 0}
            onClick={() =>
              onBatchInject(
                stats.detectedPending.map((c) => c.id),
                true
              )
            }
            title={
              stats.detectedPending.length === 0
                ? tr('所有已检测到的 CLI 均已就绪', 'All detected CLIs are already ready')
                : tr('一键将 ServiceDeck 网关写入所有已检测到的本机 CLI/IDE', 'Inject gateway into all detected local CLIs')
            }
            className="px-2.5 h-7 rounded-lg bg-[#3574f0] hover:bg-[#4582f7] disabled:opacity-45 text-white text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer shadow-sm transition-colors"
          >
            {batchInjecting ? (
              <Loader2 className="w-3 h-3 animate-spin" />
            ) : (
              <PlugZap className="w-3 h-3" />
            )}
            <span>
              {stats.detectedPending.length > 0
                ? tr(
                    `一键注入已检测 CLI (${stats.detectedPending.length})`,
                    `Inject Detected (${stats.detectedPending.length})`
                  )
                : tr('已检测 CLI 全部就绪', 'All Detected Ready')}
            </span>
          </button>
        </div>
      </div>

      {/* Real-time Gateway Probe / Activity Feedback Strip */}
      {(probeResult || gateway.lastCallAt) && (
        <div className="flex flex-wrap items-center gap-2 text-[11px]">
          {probeResult && (
            <div
              className={`px-2.5 py-1 rounded-lg border inline-flex items-center gap-1.5 ${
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
                      `网关实测连通：HTTP ${probeResult.statusCode ?? 200} · ${probeResult.latencyMs}ms${
                        probeResult.totalTools !== undefined
                          ? ` · 握手返回 ${probeResult.totalTools} 个工具`
                          : ''
                      }`,
                      `Gateway reachable: HTTP ${probeResult.statusCode ?? 200} (${probeResult.latencyMs}ms)`
                    )
                  : tr(
                      `网关连通测试失败：${probeResult.error || '未知错误'}`,
                      `Gateway probe failed: ${probeResult.error || 'Unknown error'}`
                    )}
              </span>
            </div>
          )}

          {gateway.lastCallAt && (
            <span className="px-2.5 py-1 rounded-lg bg-[#181a1f] border border-white/[0.07] text-[#9aa0ae] inline-flex items-center gap-1.5">
              <span className="w-1.5 h-1.5 rounded-full bg-[#4ade80]" />
              {tr(
                `最近收到外部 CLI 工具调用：${formatRelativeTime(gateway.lastCallAt)}（共 ${gateway.recentCallCount ?? 0} 次）`,
                `Last external call: ${formatRelativeTime(gateway.lastCallAt)}`
              )}
            </span>
          )}
        </div>
      )}

      {/* 8-Client Status Grid */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
        {visibleClients.map((client) => {
          const isBusy = busyClientId === client.id || batchInjecting;
          const isReady = client.connectionState === 'ready';
          const isOutdated = client.connectionState === 'needs_update';
          const isDisabled = client.connectionState === 'gateway_disabled';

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
                    label: tr('网关已关闭', 'Gateway Off'),
                    cls: 'bg-[#f87171]/15 border-[#f87171]/35 text-[#f87171]',
                    dot: 'bg-[#f87171]',
                  }
                : {
                    label: tr('未接入', 'Not Added'),
                    cls: 'bg-[#282c35] border-white/[0.08] text-[#9aa0ae]',
                    dot: 'bg-[#7c8393]',
                  };

          return (
            <div
              key={client.id}
              className={`rounded-lg bg-[#181a1f] border p-2.5 flex flex-col justify-between gap-2 transition-colors ${
                isReady
                  ? 'border-[#4ade80]/25'
                  : isOutdated
                    ? 'border-[#fbbf24]/35'
                    : client.detected
                      ? 'border-white/[0.10]'
                      : 'border-white/[0.06] opacity-85 hover:opacity-100'
              }`}
            >
              <div className="space-y-1.5 min-w-0">
                <div className="flex items-center justify-between gap-1.5">
                  <div className="flex items-center gap-1.5 min-w-0">
                    {client.category === 'cli' ? (
                      <Terminal className="w-3.5 h-3.5 text-[#70b8ff] shrink-0" />
                    ) : (
                      <Laptop className="w-3.5 h-3.5 text-[#c77dbb] shrink-0" />
                    )}
                    <span className="text-xs font-semibold text-white truncate" title={client.name}>
                      {client.name}
                    </span>
                  </div>
                  <span
                    className={`px-1.5 py-0.5 rounded-full border text-[10px] font-medium inline-flex items-center gap-1 shrink-0 ${statusBadge.cls}`}
                  >
                    <span className={`w-1.5 h-1.5 rounded-full ${statusBadge.dot}`} />
                    {statusBadge.label}
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-1 text-[10px]">
                  <span
                    className={`px-1.5 py-0.2 rounded border ${
                      client.detected
                        ? 'bg-[#3574f0]/12 border-[#3574f0]/30 text-[#70b8ff]'
                        : 'bg-[#21242c] border-white/[0.06] text-[#7c8393]'
                    }`}
                  >
                    {client.detected ? tr('本机已检测', 'Detected') : tr('未检测到目录', 'Not Detected')}
                  </span>
                  {client.otherServerCount > 0 && (
                    <span className="px-1.5 py-0.2 rounded bg-[#21242c] border border-white/[0.06] text-[#9aa0ae]">
                      {tr(`原有 ${client.otherServerCount} 个 MCP`, `${client.otherServerCount} other MCP`)}
                    </span>
                  )}
                </div>

                <p
                  className={`text-[10.5px] leading-snug ${
                    isOutdated
                      ? 'text-[#fbbf24]'
                      : isDisabled
                        ? 'text-[#fca5a5]'
                        : isReady
                          ? 'text-[#9aa0ae]'
                          : 'text-[#7c8393]'
                  }`}
                >
                  {client.statusNote}
                </p>

                <div
                  className="font-mono text-[10px] text-[#7c8393] truncate bg-[#12141a] px-1.5 py-0.5 rounded border border-white/[0.05]"
                  title={client.configPath}
                >
                  {shortenPath(client.configPath)}
                </div>
              </div>

              <div className="flex items-center gap-1.5 pt-1 border-t border-white/[0.05]">
                {!client.installed ? (
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => onInjectClient(client)}
                    className="flex-1 h-6.5 px-2 rounded-md bg-[#3574f0] hover:bg-[#4582f7] disabled:opacity-50 text-white text-[11px] font-medium inline-flex items-center justify-center gap-1 cursor-pointer transition-colors"
                  >
                    {busyClientId === client.id ? (
                      <Loader2 className="w-3 h-3 animate-spin" />
                    ) : (
                      <PlugZap className="w-3 h-3" />
                    )}
                    <span>{tr('一键注入', 'Inject')}</span>
                  </button>
                ) : isOutdated ? (
                  <>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => onInjectClient(client)}
                      className="flex-1 h-6.5 px-2 rounded-md bg-[#d97706] hover:bg-[#f59e0b] disabled:opacity-50 text-white text-[11px] font-medium inline-flex items-center justify-center gap-1 cursor-pointer transition-colors"
                    >
                      {busyClientId === client.id ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        <Zap className="w-3 h-3" />
                      )}
                      <span>{tr('更新注入', 'Update')}</span>
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => onRemoveClient(client)}
                      title={tr('从该 CLI 移除 servicedeck 入口', 'Remove servicedeck entry')}
                      className="h-6.5 px-2 rounded-md bg-[#282c35] hover:bg-[#472128] text-[#9aa0ae] hover:text-[#f87171] border border-white/[0.07] text-[11px] inline-flex items-center gap-1 cursor-pointer transition-colors"
                    >
                      <Unplug className="w-3 h-3" />
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => onInjectClient(client)}
                      title={tr('重新写入最新地址与鉴权 Token', 'Re-write latest URL & token')}
                      className="flex-1 h-6.5 px-2 rounded-md bg-[#282c35] hover:bg-[#323744] disabled:opacity-50 border border-white/[0.08] text-[11px] text-[#e6e8ee] inline-flex items-center justify-center gap-1 cursor-pointer transition-colors"
                    >
                      {busyClientId === client.id ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        <RefreshCw className="w-3 h-3 text-[#70b8ff]" />
                      )}
                      <span>{tr('重写入', 'Sync')}</span>
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => onRemoveClient(client)}
                      title={tr('仅移除 servicedeck 入口，保留其他 MCP', 'Remove only servicedeck entry')}
                      className="h-6.5 px-2 rounded-md bg-[#282c35] hover:bg-[#472128] text-[#9aa0ae] hover:text-[#f87171] border border-white/[0.07] text-[11px] inline-flex items-center gap-1 cursor-pointer transition-colors"
                    >
                      <Trash2 className="w-3 h-3" />
                      <span>{tr('移除', 'Remove')}</span>
                    </button>
                  </>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {visibleClients.length === 0 && (
        <div className="text-center py-4 text-xs text-[#7c8393]">
          {tr('当前筛选条件下暂无客户端，请切换回「全部」查看全部 8 个支持的 CLI / IDE。', 'No clients match this filter.')}
        </div>
      )}

      <div className="text-[11px] text-[#7c8393]">
        {tr(
          '说明：注入操作仅在该 CLI 配置文件中写入或更新单个 servicedeck 网关入口（无损保留其他配置与已有 MCP）；若目标 CLI 正在运行，注入后请重启会话或执行 /mcp reload 立即生效。',
          'Injection only writes/updates the single servicedeck gateway entry while preserving all other settings and MCPs. Reload or restart open CLI sessions to apply.'
        )}
      </div>
    </div>
  );
};
