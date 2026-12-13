import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  GitBranch,
  Loader2,
  Play,
  SlidersHorizontal,
  Terminal,
  XCircle,
} from 'lucide-react';
import {
  TOPOLOGY_NODE_HEIGHT,
  TOPOLOGY_NODE_WIDTH,
  collectUpstreamChain,
  computeGroupTopologyLayout,
} from '../../shared/dagLayout';
import type { ServiceConfig, ServiceGroup, ServiceRuntime } from '../../shared/types';
import { api } from '../lib/api';
import { formatStartupDuration } from '../lib/errorDiagnosis';
import { useI18n } from '../lib/i18n';

interface GroupTopologyPanelProps {
  group: ServiceGroup;
  services: ServiceConfig[];
  runtimes: Record<string, ServiceRuntime>;
  effectivePorts: Record<string, number>;
  selectedGroupPresetName: string;
  onJumpToService: (serviceId: string) => void;
  onOpenConfig: () => void;
  onShowToast: (msg: string, isError?: boolean) => void;
}

export function GroupTopologyPanel({
  group,
  services,
  runtimes,
  effectivePorts,
  selectedGroupPresetName,
  onJumpToService,
  onOpenConfig,
  onShowToast,
}: GroupTopologyPanelProps) {
  const { tr } = useI18n();
  const [startingNodeId, setStartingNodeId] = useState<string | null>(null);

  const serviceMap = useMemo(() => new Map(services.map((s) => [s.id, s])), [services]);
  const layout = useMemo(() => computeGroupTopologyLayout(group.items), [group.items]);

  const handleStartChainToNode = async (targetServiceId: string) => {
    const chain = collectUpstreamChain(group.items, targetServiceId);
    if (chain.length === 0) return;
    setStartingNodeId(targetServiceId);
    try {
      const toStart = chain.filter((sid) => {
        const st = runtimes[sid]?.status;
        return st !== 'running' && st !== 'starting';
      });
      if (toStart.length === 0) {
        onShowToast('该节点及其全部上游依赖已在运行中');
        return;
      }
      const presetName = selectedGroupPresetName || group.defaultPresetName || undefined;
      for (const sid of toStart) {
        const item = group.items.find((it) => it.serviceId === sid);
        await api.startService(sid, {
          presetId: item?.presetId,
          presetName: item?.presetId ? undefined : presetName,
        });
      }
      onShowToast(`已按依赖顺序触发启动 ${toStart.length} 个服务`);
    } catch (err: unknown) {
      onShowToast(
        `启动依赖链失败: ${err instanceof Error ? err.message : String(err)}`,
        true
      );
    } finally {
      setStartingNodeId(null);
    }
  };

  if (group.items.length === 0) {
    return (
      <div className="h-full flex flex-col items-center justify-center text-xs text-[var(--text-muted)] gap-2 p-8">
        <GitBranch className="w-8 h-8 opacity-30" />
        <span>{tr('当前编排组暂无成员服务', 'No services in this group yet')}</span>
        <button
          type="button"
          onClick={onOpenConfig}
          className="mt-1 px-3 py-1.5 rounded-full bg-[var(--accent)]/15 text-[var(--accent-text)] hover:bg-[var(--accent)]/25 cursor-pointer"
        >
          {tr('前往配置成员与依赖', 'Configure Members & Dependencies')}
        </button>
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col min-h-0 p-3 gap-2.5 overflow-hidden">
      {/* Legend & Quick Hint */}
      <div className="shrink-0 px-3.5 py-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-2)]/60 flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-3 flex-wrap">
          <span className="font-medium text-[var(--text-primary)] flex items-center gap-1.5">
            <GitBranch className="w-3.5 h-3.5 text-[var(--accent-text)]" />
            {tr('DAG 依赖拓扑', 'DAG Dependency Topology')}
          </span>
          <span className="text-[11px] text-[var(--text-muted)]">
            {layout.layerCount} {tr('层级', 'layers')} · {layout.nodes.length}{' '}
            {tr('节点', 'nodes')} · {layout.edges.length} {tr('条依赖边', 'edges')}
          </span>
          <div className="flex items-center gap-2.5 text-[11px] text-[var(--text-secondary)]">
            <span className="inline-flex items-center gap-1">
              <span className="w-2 h-2 rounded-full bg-[#4ade80]" />
              运行中
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="w-2 h-2 rounded-full bg-[#38bdf8]" />
              启动中
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="w-2 h-2 rounded-full bg-[#f87171]" />
              异常 / 阻塞
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="w-2 h-2 rounded-full bg-[var(--text-muted)]/60" />
              未启动
            </span>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {!layout.hasExplicitDeps && (
            <span className="text-[11px] text-[var(--text-muted)]">
              {tr('尚未声明 dependsOn 依赖关系，当前为并列展示', 'No explicit dependsOn edges yet')}
            </span>
          )}
          <button
            type="button"
            onClick={onOpenConfig}
            className="h-6 px-2.5 rounded-full bg-[var(--surface-3)] hover:bg-[var(--surface-hover)] text-[11px] text-[var(--text-secondary)] inline-flex items-center gap-1 cursor-pointer"
          >
            <SlidersHorizontal className="w-3 h-3" />
            <span>{tr('编辑依赖', 'Edit Deps')}</span>
          </button>
        </div>
      </div>

      {/* Scrollable Topology Canvas */}
      <div className="flex-1 min-h-0 overflow-auto rounded-[16px] border border-[var(--border-subtle)] bg-[var(--surface-2)]/35">
        <div
          className="relative"
          style={{
            width: `${Math.max(layout.width, 640)}px`,
            height: `${Math.max(layout.height, 300)}px`,
          }}
        >
          {/* SVG Directed Edges */}
          <svg
            width={Math.max(layout.width, 640)}
            height={Math.max(layout.height, 300)}
            className="absolute inset-0 pointer-events-none"
          >
            <defs>
              <marker id="sd-arrow-ok" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
                <path d="M0,1 L7,4 L0,7 z" fill="#4ade80" />
              </marker>
              <marker id="sd-arrow-starting" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
                <path d="M0,1 L7,4 L0,7 z" fill="#38bdf8" />
              </marker>
              <marker id="sd-arrow-err" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
                <path d="M0,1 L7,4 L0,7 z" fill="#f87171" />
              </marker>
              <marker id="sd-arrow-idle" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
                <path d="M0,1 L7,4 L0,7 z" fill="rgba(148,163,184,0.65)" />
              </marker>
            </defs>

            {layout.edges.map((edge) => {
              const fromStatus = runtimes[edge.from]?.status || 'stopped';
              const toErr = runtimes[edge.to]?.lastError || '';
              const isErr = fromStatus === 'error' || toErr.includes('上游依赖');
              const isOk = fromStatus === 'running';
              const isStarting = fromStatus === 'starting';

              const stroke = isErr
                ? '#f87171'
                : isOk
                  ? '#4ade80'
                  : isStarting
                    ? '#38bdf8'
                    : 'rgba(148,163,184,0.5)';
              const marker = isErr
                ? 'url(#sd-arrow-err)'
                : isOk
                  ? 'url(#sd-arrow-ok)'
                  : isStarting
                    ? 'url(#sd-arrow-starting)'
                    : 'url(#sd-arrow-idle)';
              const dx = Math.max(36, (edge.x2 - edge.x1) * 0.5);
              const d = `M ${edge.x1} ${edge.y1} C ${edge.x1 + dx} ${edge.y1}, ${edge.x2 - dx} ${edge.y2}, ${edge.x2} ${edge.y2}`;

              return (
                <path
                  key={`${edge.from}->${edge.to}`}
                  d={d}
                  fill="none"
                  stroke={stroke}
                  strokeWidth={isErr || isOk ? 2 : 1.5}
                  strokeDasharray={isStarting ? '5 4' : undefined}
                  markerEnd={marker}
                />
              );
            })}
          </svg>

          {/* Service Node Cards */}
          {layout.nodes.map((node) => {
            const svc = serviceMap.get(node.serviceId);
            const rt = runtimes[node.serviceId];
            const status = rt?.status || 'stopped';
            const port = rt?.detectedPort ?? effectivePorts[node.serviceId] ?? svc?.port;
            const isBlocked = status === 'stopped' && Boolean(rt?.lastError?.includes('上游依赖'));
            const isTimeout = status === 'starting' && rt?.readiness?.status === 'timeout';

            const borderClass =
              status === 'error' || isBlocked
                ? 'border-[#f87171]/60 bg-[#f87171]/8'
                : status === 'running'
                  ? 'border-[#4ade80]/50 bg-[#4ade80]/6'
                  : isTimeout
                    ? 'border-[#f59e0b]/60 bg-[#f59e0b]/8'
                    : status === 'starting'
                      ? 'border-[#38bdf8]/55 bg-[#38bdf8]/8'
                      : 'border-[var(--border-subtle)] bg-[var(--surface-1)]';

            return (
              <div
                key={node.serviceId}
                style={{
                  left: `${node.x}px`,
                  top: `${node.y}px`,
                  width: `${TOPOLOGY_NODE_WIDTH}px`,
                  height: `${TOPOLOGY_NODE_HEIGHT}px`,
                }}
                className={`absolute rounded-2xl border p-2.5 flex flex-col justify-between shadow-sm transition-colors ${borderClass}`}
              >
                <div className="flex items-start justify-between gap-1.5 min-w-0">
                  <button
                    type="button"
                    onClick={() => onJumpToService(node.serviceId)}
                    className="min-w-0 text-left group cursor-pointer"
                  >
                    <div className="text-[12.5px] font-semibold text-[var(--text-primary)] group-hover:text-[var(--accent-text)] truncate">
                      {svc?.name || node.serviceId}
                    </div>
                    <div className="mt-0.5 flex items-center gap-1.5 text-[10.5px] font-mono text-[var(--text-muted)]">
                      <span>L{node.layer + 1}</span>
                      {port && <span>:{port}</span>}
                      {rt?.startupDurationMs !== undefined && (
                        <span className="inline-flex items-center gap-0.5">
                          <Clock className="w-2.5 h-2.5" />
                          {formatStartupDuration(rt.startupDurationMs)}
                        </span>
                      )}
                    </div>
                  </button>

                  <span className="shrink-0">
                    {status === 'running' ? (
                      <CheckCircle2 className="w-4 h-4 text-[#4ade80]" />
                    ) : status === 'error' || isBlocked ? (
                      <XCircle className="w-4 h-4 text-[#f87171]" />
                    ) : isTimeout ? (
                      <AlertTriangle className="w-4 h-4 text-[#f59e0b]" />
                    ) : status === 'starting' ? (
                      <Loader2 className="w-4 h-4 text-[#38bdf8] animate-spin" />
                    ) : (
                      <span className="inline-block w-2.5 h-2.5 rounded-full bg-[var(--text-muted)]/50 mt-0.5" />
                    )}
                  </span>
                </div>

                <div className="text-[10.5px] truncate">
                  {isBlocked || status === 'error' ? (
                    <span className="text-[#f87171]" title={rt?.lastError || ''}>
                      {rt?.lastError || '启动异常退出'}
                    </span>
                  ) : isTimeout ? (
                    <span className="text-[#f59e0b]" title={rt?.readiness?.reason || ''}>
                      {rt?.readiness?.reason || '等待就绪超时'}
                    </span>
                  ) : status === 'running' ? (
                    <span className="text-[#4ade80]">
                      已就绪{rt?.memoryMb ? ` · ${Math.round(rt.memoryMb)} MB` : ''}
                      {rt?.errorCount ? ` · ${rt.errorCount} ERR` : ''}
                    </span>
                  ) : status === 'starting' ? (
                    <span className="text-[#38bdf8]">等待就绪中...</span>
                  ) : (
                    <span className="text-[var(--text-muted)]">
                      {node.dependsOn.length > 0
                        ? `依赖 ${node.dependsOn.length} 个上游服务`
                        : '根服务（无上游依赖）'}
                    </span>
                  )}
                </div>

                <div className="flex items-center justify-between gap-1 pt-1 border-t border-[var(--border-subtle)]/60">
                  <button
                    type="button"
                    disabled={startingNodeId === node.serviceId}
                    onClick={() => void handleStartChainToNode(node.serviceId)}
                    title="按依赖顺序启动当前节点及其全部上游"
                    className="px-2 py-0.5 rounded-full bg-[var(--surface-3)] hover:bg-[var(--surface-hover)] text-[10.5px] text-[var(--text-primary)] inline-flex items-center gap-1 cursor-pointer disabled:opacity-40"
                  >
                    {startingNodeId === node.serviceId ? (
                      <Loader2 className="w-2.5 h-2.5 animate-spin" />
                    ) : (
                      <Play className="w-2.5 h-2.5 fill-current text-[#4ade80]" />
                    )}
                    <span>{node.dependsOn.length > 0 ? '启动依赖链' : '启动节点'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => onJumpToService(node.serviceId)}
                    title="跳转到该服务控制台日志"
                    className="px-2 py-0.5 rounded-full bg-[var(--surface-3)] hover:bg-[var(--surface-hover)] text-[10.5px] text-[var(--text-secondary)] inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Terminal className="w-2.5 h-2.5" />
                    <span>日志</span>
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
