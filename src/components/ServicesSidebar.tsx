import React, { useMemo, useState } from 'react';
import {
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Coffee,
  Cpu,
  Hexagon,
  Layers,
  Pencil,
  Play,
  RotateCw,
  Search,
  Square,
  Trash2,
} from 'lucide-react';
import type {
  AppConfig,
  ServiceConfig,
  ServiceGroup,
  ServiceRuntime,
} from '../../shared/types';
import type { ActiveTarget } from './TopRunBar';

interface ServicesSidebarProps {
  config: AppConfig;
  runtimes: Record<string, ServiceRuntime>;
  target: ActiveTarget;
  width: number;
  onSelectTarget: (t: ActiveTarget) => void;
  onStartService: (id: string) => void;
  onStopService: (id: string) => void;
  onRestartService: (id: string) => void;
  onEditService: (svc: ServiceConfig) => void;
  onDeleteService: (svc: ServiceConfig) => void;
  onStartGroup: (group: ServiceGroup) => void;
  onStopGroup: (group: ServiceGroup) => void;
  onEditGroup: (group: ServiceGroup) => void;
  onDeleteGroup: (group: ServiceGroup) => void;
  onBatchAction: (action: 'start' | 'stop' | 'restart', ids: string[]) => void;
}

function StatusDot({ status }: { status?: ServiceRuntime['status'] }) {
  if (status === 'running') {
    return <span className="w-2 h-2 rounded-full bg-[#6aab73] shrink-0" title="运行中" />;
  }
  if (status === 'starting') {
    return (
      <span
        className="w-2 h-2 rounded-full bg-[#56a8f5] animate-pulse-dot shrink-0"
        title="启动中..."
      />
    );
  }
  if (status === 'stopping') {
    return (
      <span
        className="w-2 h-2 rounded-full bg-[#e5c07b] animate-pulse-dot shrink-0"
        title="停止中..."
      />
    );
  }
  if (status === 'error') {
    return <span className="w-2 h-2 rounded-full bg-[#f75464] shrink-0" title="异常退出" />;
  }
  return <span className="w-2 h-2 rounded-full bg-[#5a5d65] shrink-0" title="已停止" />;
}

function ServiceTypeIcon({ type }: { type: ServiceConfig['type'] }) {
  if (type === 'spring') return <Coffee className="w-3.5 h-3.5 text-[#6aab73] shrink-0" />;
  if (type === 'node') return <Hexagon className="w-3.5 h-3.5 text-[#e5c07b] shrink-0" />;
  return <Cpu className="w-3.5 h-3.5 text-[#56a8f5] shrink-0" />;
}

export const ServicesSidebar: React.FC<ServicesSidebarProps> = ({
  config,
  runtimes,
  target,
  width,
  onSelectTarget,
  onStartService,
  onStopService,
  onRestartService,
  onEditService,
  onDeleteService,
  onStartGroup,
  onStopGroup,
  onEditGroup,
  onDeleteGroup,
  onBatchAction,
}) => {
  const [filterText, setFilterText] = useState('');
  const [batchMode, setBatchMode] = useState(false);
  const [checkedIds, setCheckedIds] = useState<Set<string>>(new Set());
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});

  const q = filterText.trim().toLowerCase();

  const filteredServices = useMemo(() => {
    if (!q) return config.services;
    return config.services.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.command.toLowerCase().includes(q) ||
        (s.category || '').toLowerCase().includes(q)
    );
  }, [config.services, q]);

  const springServices = filteredServices.filter((s) => s.type === 'spring');
  const nodeServices = filteredServices.filter((s) => s.type === 'node');
  const customServices = filteredServices.filter((s) => s.type === 'custom');

  const serviceMap = useMemo(
    () => new Map(config.services.map((s) => [s.id, s])),
    [config.services]
  );

  const toggleSection = (key: string) =>
    setCollapsed((prev) => ({ ...prev, [key]: !prev[key] }));

  const toggleChecked = (id: string) => {
    setCheckedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const renderServiceRow = (svc: ServiceConfig, indented = false) => {
    const rt = runtimes[svc.id];
    const isRunning = rt?.status === 'running' || rt?.status === 'starting';
    const isSelected = target?.kind === 'service' && target.id === svc.id;
    const activePreset = svc.presets.find((p) => p.id === svc.activePresetId);
    const presetLabel = rt?.activePresetName || activePreset?.name;

    return (
      <div
        key={`${indented ? 'g-' : ''}${svc.id}`}
        onClick={() => onSelectTarget({ kind: 'service', id: svc.id })}
        className={`group flex items-center gap-1.5 pr-2 py-1.5 cursor-pointer select-none transition-colors ${
          indented ? 'pl-7' : 'pl-3'
        } ${
          isSelected
            ? 'bg-[#2e436e] text-white'
            : 'text-[#dfe1e5] hover:bg-[#313338]'
        }`}
      >
        {batchMode && !indented && (
          <input
            type="checkbox"
            checked={checkedIds.has(svc.id)}
            onClick={(e) => e.stopPropagation()}
            onChange={() => toggleChecked(svc.id)}
            className="accent-[#3574f0] cursor-pointer"
          />
        )}
        <StatusDot status={rt?.status} />
        <ServiceTypeIcon type={svc.type} />
        <span className="truncate flex-1 text-[12.5px]" title={svc.name}>
          {svc.name}
        </span>

        {/* Error / Warn Counter Badges */}
        {rt && rt.errorCount > 0 && (
          <span
            title={`${rt.errorCount} 条 ERROR 日志`}
            className="px-1 rounded bg-[#f75464]/25 text-[#ff8b96] text-[10px] font-semibold tabular-nums shrink-0"
          >
            E:{rt.errorCount}
          </span>
        )}
        {rt && rt.warnCount > 0 && rt.errorCount === 0 && (
          <span
            title={`${rt.warnCount} 条 WARN 日志`}
            className="px-1 rounded bg-[#e5c07b]/20 text-[#e5c07b] text-[10px] tabular-nums shrink-0"
          >
            W:{rt.warnCount}
          </span>
        )}

        {/* Active Preset Pill */}
        {presetLabel && (
          <span className="group-hover:hidden px-1.5 py-0 rounded bg-[#1e1f22]/70 border border-[#43454a] text-[10px] text-[#9da0a8] shrink-0">
            {presetLabel}
          </span>
        )}

        {/* Inline Hover Actions */}
        <div
          className="hidden group-hover:flex items-center gap-0.5 shrink-0"
          onClick={(e) => e.stopPropagation()}
        >
          {!isRunning ? (
            <button
              type="button"
              onClick={() => onStartService(svc.id)}
              title="启动"
              className="p-1 rounded hover:bg-[#365e3b] text-[#7ec787] cursor-pointer"
            >
              <Play className="w-3 h-3 fill-current" />
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={() => onRestartService(svc.id)}
                title="重启"
                className="p-1 rounded hover:bg-[#393b40] text-[#56a8f5] cursor-pointer"
              >
                <RotateCw className="w-3 h-3" />
              </button>
              <button
                type="button"
                onClick={() => onStopService(svc.id)}
                title="停止"
                className="p-1 rounded hover:bg-[#4a2328] text-[#ff8b96] cursor-pointer"
              >
                <Square className="w-3 h-3 fill-current" />
              </button>
            </>
          )}
          {!indented && (
            <>
              <button
                type="button"
                onClick={() => onEditService(svc)}
                title="编辑配置"
                className="p-1 rounded hover:bg-[#393b40] text-[#9da0a8] hover:text-white cursor-pointer"
              >
                <Pencil className="w-3 h-3" />
              </button>
              <button
                type="button"
                onClick={() => onDeleteService(svc)}
                title="删除服务"
                className="p-1 rounded hover:bg-[#4a2328] text-[#9da0a8] hover:text-[#ff8b96] cursor-pointer"
              >
                <Trash2 className="w-3 h-3" />
              </button>
            </>
          )}
        </div>
      </div>
    );
  };

  const renderSection = (key: string, title: string, items: ServiceConfig[]) => {
    if (items.length === 0) return null;
    const isCollapsed = !!collapsed[key];
    const runningInSection = items.filter((s) => {
      const st = runtimes[s.id]?.status;
      return st === 'running' || st === 'starting';
    }).length;

    return (
      <div className="mb-1">
        <button
          type="button"
          onClick={() => toggleSection(key)}
          className="w-full flex items-center gap-1 px-2 py-1 text-[11px] font-semibold uppercase tracking-wide text-[#8a8e98] hover:text-[#dfe1e5] cursor-pointer select-none"
        >
          {isCollapsed ? (
            <ChevronRight className="w-3.5 h-3.5" />
          ) : (
            <ChevronDown className="w-3.5 h-3.5" />
          )}
          <span className="flex-1 text-left">{title}</span>
          <span className="text-[10px] font-normal tabular-nums text-[#6f737a]">
            {runningInSection > 0 ? `${runningInSection}/${items.length}` : items.length}
          </span>
        </button>
        {!isCollapsed && <div>{items.map((s) => renderServiceRow(s, false))}</div>}
      </div>
    );
  };

  return (
    <aside
      style={{ width: `${width}px` }}
      className="shrink-0 h-full bg-[#242529] border-r border-[#34363b] flex flex-col min-h-0"
    >
      {/* Sidebar Header & Filter */}
      <div className="shrink-0 p-2 border-b border-[#34363b] space-y-1.5">
        <div className="flex items-center justify-between px-0.5">
          <span className="text-[11px] font-semibold tracking-wider text-[#9da0a8] uppercase">
            Services 服务列表
          </span>
          <button
            type="button"
            onClick={() => {
              setBatchMode((v) => !v);
              setCheckedIds(new Set());
            }}
            className={`px-1.5 py-0.5 rounded text-[11px] flex items-center gap-1 cursor-pointer ${
              batchMode
                ? 'bg-[#2e436e] text-white'
                : 'text-[#8a8e98] hover:bg-[#313338] hover:text-white'
            }`}
          >
            <CheckSquare className="w-3 h-3" />
            批量
          </button>
        </div>

        <div className="flex items-center gap-1.5 px-2 h-7 rounded bg-[#1e1f22] border border-[#393b40] focus-within:border-[#3574f0]">
          <Search className="w-3.5 h-3.5 text-[#6f737a]" />
          <input
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
            placeholder="过滤服务名称..."
            className="bg-transparent text-xs text-[#dfe1e5] placeholder-[#6f737a] outline-none flex-1 min-w-0"
          />
        </div>

        {/* Batch Action Strip */}
        {batchMode && (
          <div className="flex items-center justify-between gap-1 pt-1">
            <button
              type="button"
              onClick={() =>
                setCheckedIds(
                  checkedIds.size === config.services.length
                    ? new Set()
                    : new Set(config.services.map((s) => s.id))
                )
              }
              className="text-[11px] text-[#56a8f5] hover:underline cursor-pointer"
            >
              {checkedIds.size === config.services.length ? '取消全选' : '全选'} ({checkedIds.size})
            </button>
            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={checkedIds.size === 0}
                onClick={() => onBatchAction('start', Array.from(checkedIds))}
                className="px-1.5 py-0.5 rounded bg-[#365e3b] disabled:opacity-40 text-[#c9f2ce] text-[11px] cursor-pointer"
              >
                启动
              </button>
              <button
                type="button"
                disabled={checkedIds.size === 0}
                onClick={() => onBatchAction('restart', Array.from(checkedIds))}
                className="px-1.5 py-0.5 rounded bg-[#313338] disabled:opacity-40 text-[#dfe1e5] text-[11px] border border-[#43454a] cursor-pointer"
              >
                重启
              </button>
              <button
                type="button"
                disabled={checkedIds.size === 0}
                onClick={() => onBatchAction('stop', Array.from(checkedIds))}
                className="px-1.5 py-0.5 rounded bg-[#4a2328] disabled:opacity-40 text-[#ff8b96] text-[11px] cursor-pointer"
              >
                停止
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Tree Content */}
      <div className="flex-1 overflow-y-auto py-1.5 min-h-0">
        {/* Service Orchestration Groups */}
        {config.groups.length > 0 && (
          <div className="mb-2">
            <button
              type="button"
              onClick={() => toggleSection('groups')}
              className="w-full flex items-center gap-1 px-2 py-1 text-[11px] font-semibold uppercase tracking-wide text-[#8a8e98] hover:text-[#dfe1e5] cursor-pointer select-none"
            >
              {collapsed['groups'] ? (
                <ChevronRight className="w-3.5 h-3.5" />
              ) : (
                <ChevronDown className="w-3.5 h-3.5" />
              )}
              <span className="flex-1 text-left">服务编排组</span>
              <span className="text-[10px] font-normal text-[#6f737a]">{config.groups.length}</span>
            </button>
            {!collapsed['groups'] &&
              config.groups.map((grp) => {
                const isSelected = target?.kind === 'group' && target.id === grp.id;
                const isExpanded = expandedGroups[grp.id] !== false;
                const runningInGrp = grp.items.filter((it) => {
                  const st = runtimes[it.serviceId]?.status;
                  return st === 'running' || st === 'starting';
                }).length;

                return (
                  <div key={grp.id}>
                    <div
                      onClick={() => onSelectTarget({ kind: 'group', id: grp.id })}
                      className={`group flex items-center gap-1.5 pl-2 pr-2 py-1.5 cursor-pointer select-none ${
                        isSelected
                          ? 'bg-[#2e436e] text-white'
                          : 'text-[#dfe1e5] hover:bg-[#313338]'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setExpandedGroups((prev) => ({
                            ...prev,
                            [grp.id]: !isExpanded,
                          }));
                        }}
                        className="p-0.5 text-[#8a8e98] hover:text-white cursor-pointer"
                      >
                        {isExpanded ? (
                          <ChevronDown className="w-3 h-3" />
                        ) : (
                          <ChevronRight className="w-3 h-3" />
                        )}
                      </button>
                      <Layers
                        className="w-3.5 h-3.5 shrink-0"
                        style={{ color: grp.color || '#c77dbb' }}
                      />
                      <span className="truncate flex-1 text-[12.5px] font-medium">
                        {grp.name}
                      </span>
                      <span className="group-hover:hidden text-[10px] tabular-nums px-1.5 rounded bg-[#1e1f22]/70 text-[#9da0a8]">
                        {runningInGrp}/{grp.items.length}
                      </span>
                      <div
                        className="hidden group-hover:flex items-center gap-0.5 shrink-0"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          onClick={() => onStartGroup(grp)}
                          title="一键启动编排组"
                          className="p-1 rounded hover:bg-[#365e3b] text-[#7ec787] cursor-pointer"
                        >
                          <Play className="w-3 h-3 fill-current" />
                        </button>
                        {runningInGrp > 0 && (
                          <button
                            type="button"
                            onClick={() => onStopGroup(grp)}
                            title="全部停止"
                            className="p-1 rounded hover:bg-[#4a2328] text-[#ff8b96] cursor-pointer"
                          >
                            <Square className="w-3 h-3 fill-current" />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => onEditGroup(grp)}
                          title="编辑编排组"
                          className="p-1 rounded hover:bg-[#393b40] text-[#9da0a8] hover:text-white cursor-pointer"
                        >
                          <Pencil className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => onDeleteGroup(grp)}
                          title="删除编排组"
                          className="p-1 rounded hover:bg-[#4a2328] text-[#9da0a8] hover:text-[#ff8b96] cursor-pointer"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    </div>

                    {isExpanded &&
                      grp.items.map((it) => {
                        const svc = serviceMap.get(it.serviceId);
                        return svc ? renderServiceRow(svc, true) : null;
                      })}
                  </div>
                );
              })}
          </div>
        )}

        {renderSection('spring', 'Java / Spring Boot', springServices)}
        {renderSection('node', 'Node.js / 前端', nodeServices)}
        {renderSection('custom', '自定义 / 其他服务', customServices)}

        {config.services.length === 0 && (
          <div className="px-4 py-8 text-center text-xs text-[#6f737a] space-y-2">
            <div>还没有配置任何服务</div>
            <div>点击顶部「扫描目录」「+ 服务」或「加载演示服务」开始使用</div>
          </div>
        )}
      </div>
    </aside>
  );
};
