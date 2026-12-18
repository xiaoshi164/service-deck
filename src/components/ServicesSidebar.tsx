import React, { useMemo, useState } from 'react';
import {
  CheckSquare,
  ChevronRight,
  Coffee,
  Cpu,
  FlaskConical,
  Folder,
  FolderOpen,
  FolderPlus,
  Hexagon,
  Loader2,
  Pencil,
  Play,
  Plus,
  RotateCw,
  Search,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import type {
  AppConfig,
  ServiceConfig,
  ServiceGroup,
  ServiceRuntime,
} from '../../shared/types';
import type { ActiveTarget } from './TopRunBar';
import { CollapsibleSection } from './FluidControls';
import { useI18n } from '../lib/i18n';

interface ServicesSidebarProps {
  config: AppConfig;
  runtimes: Record<string, ServiceRuntime>;
  effectivePorts?: Record<string, number>;
  target: ActiveTarget;
  width: number;
  onSelectTarget: (t: ActiveTarget) => void;
  onStartService: (id: string) => void;
  onStopService: (id: string) => void;
  onRestartService: (id: string) => void;
  onEditService: (svc: ServiceConfig) => void;
  onDeleteService: (svc: ServiceConfig) => void;
  onCreateGroup: () => void;
  onCreateServiceInGroup: (groupId: string) => void;
  onAddServiceToGroup: (group: ServiceGroup, serviceId: string) => void;
  onRemoveServiceFromGroup: (group: ServiceGroup, serviceId: string) => void;
  onStartGroup: (group: ServiceGroup) => void;
  onStopGroup: (group: ServiceGroup) => void;
  onOpenGroupScenarios: (group: ServiceGroup) => void;
  onEditGroup: (group: ServiceGroup) => void;
  onDeleteGroup: (group: ServiceGroup) => void;
  onBatchAction: (action: 'start' | 'stop' | 'restart', ids: string[]) => void;
}

function StatusDot({ status }: { status?: ServiceRuntime['status'] }) {
  if (status === 'running') {
    return (
      <span
        className="w-2 h-2 rounded-full bg-[#4ade80] status-glow-green shrink-0"
        title="运行中"
      />
    );
  }
  if (status === 'starting') {
    return (
      <span
        className="w-2 h-2 rounded-full bg-[#56a8f5] status-glow-blue animate-pulse-dot shrink-0"
        title="启动中..."
      />
    );
  }
  if (status === 'stopping') {
    return (
      <span
        className="w-2 h-2 rounded-full bg-[#f0c674] animate-pulse-dot shrink-0"
        title="停止中..."
      />
    );
  }
  if (status === 'error') {
    return (
      <span
        className="w-2 h-2 rounded-full bg-[#f75464] status-glow-red shrink-0"
        title="异常退出"
      />
    );
  }
  return <span className="w-2 h-2 rounded-full bg-[#4e5461] shrink-0" title="已停止" />;
}

function ServiceTypeIcon({ type }: { type: ServiceConfig['type'] }) {
  if (type === 'spring') return <Coffee className="w-3.5 h-3.5 text-[#6aab73] shrink-0" />;
  if (type === 'node') return <Hexagon className="w-3.5 h-3.5 text-[#f0c674] shrink-0" />;
  return <Cpu className="w-3.5 h-3.5 text-[#56a8f5] shrink-0" />;
}

export const ServicesSidebar: React.FC<ServicesSidebarProps> = ({
  config,
  runtimes,
  effectivePorts,
  target,
  width,
  onSelectTarget,
  onStartService,
  onStopService,
  onRestartService,
  onEditService,
  onDeleteService,
  onCreateGroup,
  onCreateServiceInGroup,
  onAddServiceToGroup,
  onRemoveServiceFromGroup,
  onStartGroup,
  onStopGroup,
  onOpenGroupScenarios,
  onEditGroup,
  onDeleteGroup,
  onBatchAction,
}) => {
  const { tr } = useI18n();
  const [filterText, setFilterText] = useState('');
  const [batchMode, setBatchMode] = useState(false);
  const [checkedIds, setCheckedIds] = useState<Set<string>>(new Set());
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [addingToGroupId, setAddingToGroupId] = useState<string | null>(null);
  const [assigningServiceId, setAssigningServiceId] = useState<string | null>(null);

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

  const serviceMap = useMemo(
    () => new Map(config.services.map((s) => [s.id, s])),
    [config.services]
  );

  const groupedServiceIds = useMemo(() => {
    const set = new Set<string>();
    for (const g of config.groups) {
      for (const it of g.items) set.add(it.serviceId);
    }
    return set;
  }, [config.groups]);

  // Ungrouped services (or all matching services if no custom groups exist yet)
  const ungroupedServices = useMemo(() => {
    if (config.groups.length === 0) return filteredServices;
    return filteredServices.filter((s) => !groupedServiceIds.has(s.id));
  }, [config.groups.length, filteredServices, groupedServiceIds]);

  const springUngrouped = ungroupedServices.filter((s) => s.type === 'spring');
  const nodeUngrouped = ungroupedServices.filter((s) => s.type === 'node');
  const customUngrouped = ungroupedServices.filter((s) => s.type === 'custom');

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

  const renderServiceRow = (svc: ServiceConfig, parentGroup?: ServiceGroup) => {
    const indented = Boolean(parentGroup);
    const rt = runtimes[svc.id];
    const isRunning = rt?.status === 'running' || rt?.status === 'starting';
    const isSelected = target?.kind === 'service' && target.id === svc.id;
    const activePreset = svc.presets.find((p) => p.id === svc.activePresetId);
    const presetLabel = rt?.activePresetName || activePreset?.name;

    return (
      <div key={`${parentGroup ? parentGroup.id + '-' : ''}${svc.id}`}>
        <div
          data-selected={isSelected ? 'true' : 'false'}
          onClick={() => onSelectTarget({ kind: 'service', id: svc.id })}
          onDoubleClick={() => onEditService(svc)}
          className={`sd-list-row group mx-2 my-1 rounded-[14px] flex items-center gap-2 pr-2 py-2 cursor-pointer select-none overflow-hidden ${
            indented ? 'pl-5' : 'pl-2.5'
          } ${
            isSelected
              ? 'bg-[var(--primary-container)] text-[var(--on-primary-container)] font-medium'
              : 'text-[var(--text-primary)] bg-[var(--surface-2)]/55 hover:bg-[var(--surface-2)]'
          }`}
        >
          {batchMode && !indented && (
            <input
              type="checkbox"
              checked={checkedIds.has(svc.id)}
              onClick={(e) => e.stopPropagation()}
              onChange={() => toggleChecked(svc.id)}
              className="accent-[var(--accent)] cursor-pointer shrink-0"
            />
          )}
          <div
            className={`relative w-7 h-7 rounded-xl flex items-center justify-center shrink-0 transition-colors ${
              isSelected ? 'bg-[var(--surface-2)]/80' : 'bg-[var(--surface-3)]'
            }`}
          >
            <ServiceTypeIcon type={svc.type} />
            <span className="absolute -bottom-0.5 -right-0.5 p-[2px] rounded-full bg-[var(--surface-1)]">
              <StatusDot status={rt?.status} />
            </span>
          </div>
          <span className="truncate flex-1 text-[12.5px]" title={`${svc.name}（双击可编辑服务）`}>
            {svc.name}
          </span>

          {rt?.preparing && (
            <span
              title="正在执行依赖安装 / 环境准备..."
              className="inline-flex items-center gap-1 px-2 py-[1px] rounded-full bg-[var(--primary-container)] text-[var(--on-primary-container)] text-[9.5px] font-medium shrink-0 transition-opacity duration-150 group-hover:opacity-0"
            >
              <Loader2 className="w-2.5 h-2.5 animate-spin" />
              安装中
            </span>
          )}

          {isRunning && (rt?.detectedPort || effectivePorts?.[svc.id]) && (
            <span
              title={`监听端口 :${rt?.detectedPort || effectivePorts?.[svc.id]}`}
              className="px-2 py-[1px] rounded-full bg-[var(--primary-container)] font-mono text-[10px] text-[var(--on-primary-container)] font-medium shrink-0 tabular-nums transition-opacity duration-150 group-hover:opacity-0"
            >
              :{rt?.detectedPort || effectivePorts?.[svc.id]}
            </span>
          )}

          {presetLabel && (
            <span className="px-2 py-[1px] rounded-full bg-[var(--surface-3)] text-[10px] text-[var(--text-secondary)] shrink-0 transition-opacity duration-150 group-hover:opacity-0">
              {presetLabel}
            </span>
          )}

          {isSelected && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onEditService(svc);
              }}
              title="编辑服务（启动方式、运行环境、依赖管理）"
              className="sd-press p-1 rounded-full hover:bg-[var(--surface-hover)] text-[var(--on-primary-container)] cursor-pointer shrink-0 transition-opacity duration-150 group-hover:opacity-0 group-hover:pointer-events-none"
            >
              <Pencil className="w-3 h-3" />
            </button>
          )}

          <div
            className={`absolute right-1.5 top-1/2 -translate-y-1/2 flex items-center gap-0.5 pl-4 pr-0.5 py-0.5 rounded-full opacity-0 translate-x-1 pointer-events-none group-hover:opacity-100 group-hover:translate-x-0 group-hover:pointer-events-auto transition-all duration-150 ${
              isSelected
                ? 'bg-gradient-to-r from-transparent via-[var(--primary-container)] to-[var(--primary-container)]'
                : 'bg-gradient-to-r from-transparent via-[var(--surface-2)] to-[var(--surface-2)]'
            }`}
            onClick={(e) => e.stopPropagation()}
          >
            {!isRunning ? (
              <button
                type="button"
                onClick={() => onStartService(svc.id)}
                title="启动"
                className="sd-press p-1.5 rounded-full hover:bg-[#2f7d4b] text-[var(--ok-text)] hover:text-white cursor-pointer"
              >
                <Play className="w-3 h-3 fill-current" />
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => onRestartService(svc.id)}
                  title="重启"
                  className="sd-press p-1.5 rounded-full hover:bg-[var(--surface-hover)] text-[var(--accent-text)] cursor-pointer"
                >
                  <RotateCw className="w-3 h-3" />
                </button>
                <button
                  type="button"
                  onClick={() => onStopService(svc.id)}
                  title="停止"
                  className="sd-press p-1.5 rounded-full hover:bg-[var(--err-container)] text-[var(--err-text)] cursor-pointer"
                >
                  <Square className="w-3 h-3 fill-current" />
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => onEditService(svc)}
              title="编辑服务（启动方式、运行环境、依赖管理）"
              className="sd-press p-1.5 rounded-full hover:bg-[var(--surface-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <Pencil className="w-3 h-3" />
            </button>
            {parentGroup ? (
              <button
                type="button"
                onClick={() => onRemoveServiceFromGroup(parentGroup, svc.id)}
                title={`从「${parentGroup.name}」移出（不删除服务本身）`}
                className="sd-press p-1.5 rounded-full hover:bg-[var(--err-container)] text-[var(--text-secondary)] hover:text-[var(--err-text)] cursor-pointer"
              >
                <X className="w-3 h-3" />
              </button>
            ) : (
              <>
                {config.groups.length > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      setAssigningServiceId((cur) => (cur === svc.id ? null : svc.id))
                    }
                    title="加入自定义分组"
                    className="sd-press p-1.5 rounded-full hover:bg-[var(--surface-hover)] text-[var(--text-secondary)] hover:text-[var(--accent-text)] cursor-pointer"
                  >
                    <FolderPlus className="w-3 h-3" />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onDeleteService(svc)}
                  title="删除服务"
                  className="sd-press p-1.5 rounded-full hover:bg-[var(--err-container)] text-[var(--text-secondary)] hover:text-[var(--err-text)] cursor-pointer"
                >
                  <Trash2 className="w-3 h-3" />
                </button>
              </>
            )}
          </div>
        </div>

        {/* Inline quick group-assign picker for ungrouped service */}
        {!parentGroup && config.groups.length > 0 && (
          <CollapsibleSection open={assigningServiceId === svc.id}>
            <div className="mx-2.5 mb-1.5 p-2.5 rounded-2xl bg-[var(--surface-2)] border border-[var(--accent)]/35 space-y-1.5">
              <div className="flex items-center justify-between text-[10.5px] text-[var(--text-secondary)]">
                <span>将「{svc.name}」加入分组：</span>
                <button
                  type="button"
                  onClick={() => setAssigningServiceId(null)}
                  className="p-0.5 rounded-full text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
              <div className="flex flex-wrap gap-1">
                {config.groups.map((grp) => (
                  <button
                    key={grp.id}
                    type="button"
                    onClick={() => {
                      onAddServiceToGroup(grp, svc.id);
                      setAssigningServiceId(null);
                    }}
                    className="sd-press px-2.5 py-0.5 rounded-full bg-[var(--surface-3)] hover:bg-[var(--accent)] text-[11px] text-[var(--text-primary)] hover:text-white flex items-center gap-1 cursor-pointer"
                  >
                    <span
                      className="w-2 h-2 rounded-full"
                      style={{ backgroundColor: grp.color || '#3574F0' }}
                    />
                    {grp.name}
                  </button>
                ))}
              </div>
            </div>
          </CollapsibleSection>
        )}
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
      <div className="mb-2">
        <button
          type="button"
          onClick={() => toggleSection(key)}
          className="w-full flex items-center gap-1 px-2.5 py-1 text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-colors cursor-pointer select-none"
        >
          <ChevronRight
            className={`w-3.5 h-3.5 shrink-0 transition-transform duration-200 ${
              isCollapsed ? '' : 'rotate-90'
            }`}
          />
          <span className="flex-1 text-left">{title}</span>
          <span className="text-[10px] font-normal tabular-nums px-1.5 rounded-full bg-[var(--surface-3)] text-[var(--text-secondary)]">
            {runningInSection > 0 ? `${runningInSection}/${items.length}` : items.length}
          </span>
        </button>
        <CollapsibleSection open={!isCollapsed}>
          {items.map((s) => renderServiceRow(s))}
        </CollapsibleSection>
      </div>
    );
  };

  return (
    <aside
      style={{ width: `${width}px` }}
      className="shrink-0 h-full rounded-[20px] bg-[var(--surface-1)] shadow-[var(--shadow-card)] flex flex-col min-h-0 overflow-hidden"
    >
      {/* Sidebar Header & Pill Filter */}
      <div className="shrink-0 px-3 pt-3 pb-2.5 space-y-2.5">
        <div className="flex items-center justify-between gap-1 px-0.5">
          <span className="text-[11px] font-semibold tracking-wider text-[var(--text-secondary)] uppercase truncate">
            {tr('Services 服务面板', 'Services')}
          </span>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={onCreateGroup}
              title={tr('新建自定义分组（支持分组内共享环境变量与一键启停）', 'Create custom group (shared env vars & dependency launch)')}
              className="sd-press px-2.5 py-1 rounded-full text-[11px] font-medium bg-[var(--primary-container)] hover:brightness-110 text-[var(--on-primary-container)] flex items-center gap-1 cursor-pointer"
            >
              <FolderPlus className="w-3 h-3" />
              <span>{tr('分组', 'Group')}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setBatchMode((v) => !v);
                setCheckedIds(new Set());
              }}
              className={`sd-press px-2 py-1 rounded-full text-[11px] flex items-center gap-1 cursor-pointer ${
                batchMode
                  ? 'bg-[var(--primary-container)] text-[var(--on-primary-container)] font-semibold'
                  : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
              }`}
            >
              <CheckSquare className="w-3 h-3" />
              {tr('批量', 'Batch')}
            </button>
          </div>
        </div>

        <div className="flex items-center gap-1.5 px-3 h-8 rounded-full bg-[var(--surface-2)] border border-[var(--border-subtle)] focus-within:border-[var(--accent)] focus-within:ring-2 focus-within:ring-[var(--accent-soft)] transition-all">
          <Search className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
          <input
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
            placeholder={tr('过滤服务或分组...', 'Filter services or groups...')}
            className="bg-transparent text-xs text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none flex-1 min-w-0"
          />
          {filterText && (
            <button
              type="button"
              onClick={() => setFilterText('')}
              className="p-0.5 rounded-full text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <X className="w-3 h-3" />
            </button>
          )}
        </div>

        {/* Batch Action Strip */}
        <CollapsibleSection open={batchMode}>
          <div className="flex items-center justify-between gap-1 pt-0.5">
            <button
              type="button"
              onClick={() =>
                setCheckedIds(
                  checkedIds.size === config.services.length
                    ? new Set()
                    : new Set(config.services.map((s) => s.id))
                )
              }
              className="text-[11px] text-[var(--accent-text)] hover:underline cursor-pointer"
            >
              {checkedIds.size === config.services.length ? '取消全选' : '全选'} ({checkedIds.size})
            </button>
            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={checkedIds.size === 0}
                onClick={() => onBatchAction('start', Array.from(checkedIds))}
                className="sd-press sd-solid-cta px-2.5 py-0.5 rounded-full bg-[#2a6e43] disabled:opacity-35 text-white text-[11px] cursor-pointer"
              >
                启动
              </button>
              <button
                type="button"
                disabled={checkedIds.size === 0}
                onClick={() => onBatchAction('restart', Array.from(checkedIds))}
                className="sd-press px-2.5 py-0.5 rounded-full bg-[var(--surface-3)] hover:bg-[var(--surface-hover)] disabled:opacity-35 text-[var(--text-primary)] text-[11px] cursor-pointer"
              >
                重启
              </button>
              <button
                type="button"
                disabled={checkedIds.size === 0}
                onClick={() => onBatchAction('stop', Array.from(checkedIds))}
                className="sd-press px-2.5 py-0.5 rounded-full bg-[var(--err-container)] disabled:opacity-35 text-[var(--err-text)] text-[11px] cursor-pointer"
              >
                停止
              </button>
            </div>
          </div>
        </CollapsibleSection>
      </div>

      {/* Tree Content */}
      <div className="flex-1 overflow-y-auto pb-3 min-h-0">
        {/* Custom Groups (always visible so user can organize freely) */}
        <div className="mb-2.5">
          <div className="flex items-center justify-between px-3 py-1">
            <button
              type="button"
              onClick={() => toggleSection('groups')}
              className="flex items-center gap-1 text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-colors cursor-pointer select-none"
            >
              <ChevronRight
                className={`w-3.5 h-3.5 shrink-0 transition-transform duration-200 ${
                  collapsed['groups'] ? '' : 'rotate-90'
                }`}
              />
              <span>自定义分组</span>
              <span className="text-[10px] font-normal px-1.5 rounded-full bg-[var(--surface-3)] text-[var(--text-secondary)]">
                {config.groups.length}
              </span>
            </button>
          </div>

          <CollapsibleSection open={!collapsed['groups']}>
            {config.groups.length === 0 ? (
              <button
                type="button"
                onClick={onCreateGroup}
                className="sd-press mx-2.5 my-1 w-[calc(100%-20px)] py-2.5 px-3 rounded-[14px] border border-dashed border-[var(--border-strong)] hover:border-[var(--accent)] text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <FolderPlus className="w-3.5 h-3.5 text-[var(--accent-text)]" />
                <span>新建自定义分组（归类服务 & 分组变量）</span>
              </button>
            ) : (
              config.groups.map((grp) => {
                const isSelected = target?.kind === 'group' && target.id === grp.id;
                const isExpanded = expandedGroups[grp.id] !== false;
                const grpServices = grp.items
                  .map((it) => serviceMap.get(it.serviceId))
                  .filter((s): s is ServiceConfig => Boolean(s));
                const matchedGrpServices = q
                  ? grpServices.filter(
                      (s) =>
                        s.name.toLowerCase().includes(q) ||
                        s.command.toLowerCase().includes(q) ||
                        grp.name.toLowerCase().includes(q)
                    )
                  : grpServices;
                if (q && !grp.name.toLowerCase().includes(q) && matchedGrpServices.length === 0) {
                  return null;
                }
                const runningInGrp = grpServices.filter((s) => {
                  const st = runtimes[s.id]?.status;
                  return st === 'running' || st === 'starting';
                }).length;
                const envCount = (grp.vars || []).filter((v) => v.enabled !== false && v.key.trim()).length;
                const unaddedForGroup = config.services.filter(
                  (s) => !grp.items.some((it) => it.serviceId === s.id)
                );
                const isAdding = addingToGroupId === grp.id;

                return (
                  <div key={grp.id}>
                    <div
                      data-selected={isSelected ? 'true' : 'false'}
                      onClick={() => onSelectTarget({ kind: 'group', id: grp.id })}
                      className={`sd-list-row group mx-2 my-1 rounded-[14px] flex items-center gap-1.5 pl-2 pr-2 py-2 cursor-pointer select-none overflow-hidden ${
                        isSelected
                          ? 'bg-[var(--primary-container)] text-[var(--on-primary-container)] font-semibold'
                          : 'text-[var(--text-primary)] hover:bg-[var(--surface-2)]'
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
                        className="p-0.5 rounded-full text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
                      >
                        <ChevronRight
                          className={`w-3 h-3 transition-transform duration-200 ${
                            isExpanded ? 'rotate-90' : ''
                          }`}
                        />
                      </button>
                      {isExpanded ? (
                        <FolderOpen
                          className="w-3.5 h-3.5 shrink-0"
                          style={{ color: grp.color || '#56a8f5' }}
                        />
                      ) : (
                        <Folder
                          className="w-3.5 h-3.5 shrink-0"
                          style={{ color: grp.color || '#56a8f5' }}
                        />
                      )}
                      <span className="truncate flex-1 text-[12.5px] font-medium">
                        {grp.name}
                      </span>
                      {envCount > 0 && (
                        <span
                          title={`分组共享环境变量 ${envCount} 项`}
                          className="px-1.5 py-[0.5px] rounded-full bg-[var(--warn-container)] text-[var(--warn-text)] text-[9.5px] font-mono transition-opacity duration-150 group-hover:opacity-0"
                        >
                          ENV:{envCount}
                        </span>
                      )}
                      {(grp.scenarios?.length || 0) > 0 && (
                        <span
                          title={`已配置 ${grp.scenarios!.length} 个跨服务测试场景`}
                          className="px-1.5 py-[0.5px] rounded-full bg-[#c77dbb]/18 text-[#e5a8db] text-[9.5px] font-mono transition-opacity duration-150 group-hover:opacity-0"
                        >
                          🧪{grp.scenarios!.length}
                        </span>
                      )}
                      <span className="text-[10px] tabular-nums px-2 py-[0.5px] rounded-full bg-[var(--surface-3)] text-[var(--text-secondary)] transition-opacity duration-150 group-hover:opacity-0">
                        {runningInGrp}/{grpServices.length}
                      </span>
                      <div
                        className={`absolute right-1.5 top-1/2 -translate-y-1/2 flex items-center gap-0.5 pl-4 pr-0.5 py-0.5 rounded-full opacity-0 translate-x-1 pointer-events-none group-hover:opacity-100 group-hover:translate-x-0 group-hover:pointer-events-auto transition-all duration-150 ${
                          isSelected
                            ? 'bg-gradient-to-r from-transparent via-[var(--primary-container)] to-[var(--primary-container)]'
                            : 'bg-gradient-to-r from-transparent via-[var(--surface-2)] to-[var(--surface-2)]'
                        }`}
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          onClick={() => onOpenGroupScenarios(grp)}
                          title="在此分组上创建 / 运行跨服务场景测试"
                          className="sd-press p-1 rounded-full hover:bg-[var(--primary-container)] text-[#e5a8db] hover:text-[var(--on-primary-container)] cursor-pointer"
                        >
                          <FlaskConical className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setExpandedGroups((prev) => ({ ...prev, [grp.id]: true }));
                            setAddingToGroupId((cur) => (cur === grp.id ? null : grp.id));
                          }}
                          title="添加服务到此分组"
                          className="sd-press p-1 rounded-full hover:bg-[var(--primary-container)] text-[var(--accent-text)] cursor-pointer"
                        >
                          <Plus className="w-3 h-3" />
                        </button>
                        {grpServices.length > 0 && (
                          <button
                            type="button"
                            onClick={() => onStartGroup(grp)}
                            title="一键启动组内服务"
                            className="sd-press p-1 rounded-full hover:bg-[#2f7d4b] text-[var(--ok-text)] hover:text-white cursor-pointer"
                          >
                            <Play className="w-3 h-3 fill-current" />
                          </button>
                        )}
                        {runningInGrp > 0 && (
                          <button
                            type="button"
                            onClick={() => onStopGroup(grp)}
                            title="停止组内全部服务"
                            className="sd-press p-1 rounded-full hover:bg-[var(--err-container)] text-[var(--err-text)] cursor-pointer"
                          >
                            <Square className="w-3 h-3 fill-current" />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => onEditGroup(grp)}
                          title="编辑分组名称、成员与分组环境变量"
                          className="sd-press p-1 rounded-full hover:bg-[var(--surface-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                        >
                          <Pencil className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => onDeleteGroup(grp)}
                          title="删除分组（不会删除里面的服务）"
                          className="sd-press p-1 rounded-full hover:bg-[var(--err-container)] text-[var(--text-secondary)] hover:text-[var(--err-text)] cursor-pointer"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    </div>

                    {/* Inline Quick Add Service Strip */}
                    <CollapsibleSection open={isAdding}>
                      <div className="mx-2.5 my-1 p-2.5 rounded-2xl bg-[var(--surface-2)] border border-[var(--accent)]/35 space-y-1.5">
                        <div className="flex items-center justify-between text-[10.5px] text-[var(--text-secondary)]">
                          <span>添加服务到「{grp.name}」：</span>
                          <button
                            type="button"
                            onClick={() => setAddingToGroupId(null)}
                            className="p-0.5 rounded-full text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </div>
                        {unaddedForGroup.length > 0 ? (
                          <div className="flex flex-wrap gap-1 max-h-28 overflow-y-auto">
                            {unaddedForGroup.map((s) => (
                              <button
                                key={s.id}
                                type="button"
                                onClick={() => onAddServiceToGroup(grp, s.id)}
                                className="sd-press px-2.5 py-0.5 rounded-full bg-[var(--surface-3)] hover:bg-[var(--accent)] text-[11px] text-[var(--text-primary)] hover:text-white flex items-center gap-1 cursor-pointer"
                              >
                                <Plus className="w-2.5 h-2.5" />
                                {s.name}
                              </button>
                            ))}
                          </div>
                        ) : (
                          <div className="text-[10.5px] text-[var(--text-muted)]">
                            现有服务均已在该分组中
                          </div>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            setAddingToGroupId(null);
                            onCreateServiceInGroup(grp.id);
                          }}
                          className="sd-press w-full py-1.5 rounded-full bg-[var(--primary-container)] hover:brightness-110 text-[11px] font-medium text-[var(--on-primary-container)] flex items-center justify-center gap-1 cursor-pointer"
                        >
                          <Plus className="w-3 h-3" />
                          新建服务并加入此分组
                        </button>
                      </div>
                    </CollapsibleSection>

                    <CollapsibleSection open={isExpanded}>
                      {matchedGrpServices.length > 0 ? (
                        matchedGrpServices.map((svc) => renderServiceRow(svc, grp))
                      ) : !q && !isAdding ? (
                        <button
                          type="button"
                          onClick={() => setAddingToGroupId(grp.id)}
                          className="sd-press ml-6 mr-2 my-0.5 w-[calc(100%-32px)] py-1.5 px-2.5 rounded-xl text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-2)] flex items-center gap-1 cursor-pointer"
                        >
                          <Plus className="w-3 h-3" />
                          <span>添加服务到此分组</span>
                        </button>
                      ) : null}
                    </CollapsibleSection>
                  </div>
                );
              })
            )}
          </CollapsibleSection>
        </div>

        {/* Ungrouped Services (grouped by type when no custom groups, or under 未分组服务) */}
        {config.groups.length === 0 ? (
          <>
            {renderSection('spring', 'Java / Spring Boot', springUngrouped)}
            {renderSection('node', 'Node.js / 前端', nodeUngrouped)}
            {renderSection('custom', '自定义 / 其他服务', customUngrouped)}
          </>
        ) : (
          renderSection('ungrouped', '未分组服务', ungroupedServices)
        )}

        {config.services.length === 0 && (
          <div className="px-4 py-10 text-center text-xs text-[var(--text-muted)] space-y-2">
            <div>还没有配置任何服务</div>
            <div className="text-[11px] leading-relaxed">
              点击顶部「+ 服务」或「演示示例」快速开始
            </div>
          </div>
        )}
      </div>
    </aside>
  );
};
