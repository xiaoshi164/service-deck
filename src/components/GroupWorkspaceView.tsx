import React, { useMemo } from 'react';
import {
  FlaskConical,
  GitBranch,
  Layers,
  Pencil,
  Play,
  RotateCw,
  SlidersHorizontal,
  Square,
  Terminal,
} from 'lucide-react';
import type {
  ServiceConfig,
  ServiceGroup,
  ServiceRuntime,
  WorkspaceSearchMode,
} from '../../shared/types';
import type { LogSourceRef } from '../../shared/logNavigation';
import { api } from '../lib/api';
import type { LiveLogStore } from '../lib/liveLogs';
import { LogConsole } from './LogConsole';
import { GroupConfigPanel } from './GroupConfigPanel';
import { GroupTopologyPanel } from './GroupTopologyPanel';
import { SlidingSegmentedControl } from './FluidControls';

interface GroupWorkspaceViewProps {
  activeGroup: ServiceGroup;
  services: ServiceConfig[];
  runtimes: Record<string, ServiceRuntime>;
  effectivePorts: Record<string, number>;
  logStore: LiveLogStore;
  serviceNameMap: Map<string, ServiceConfig>;
  selectedGroupPresetName: string;
  groupTab: 'console' | 'topology' | 'config';
  logFontSize: number;
  onChangeGroupTab: (tab: 'console' | 'topology' | 'config') => void;
  onOpenScenarios: () => void;
  onEditGroup: (grp: ServiceGroup) => void;
  onJumpToService: (serviceId: string) => void;
  onOpenSourceRef?: (serviceId: string, ref: LogSourceRef) => void;
  onSearchInCode?: (mode: WorkspaceSearchMode, query: string) => void;
  onSaveGroup: (gid: string, patch: Partial<ServiceGroup>) => Promise<void>;
  onChangeLogFontSize: (next: number) => void;
  onShowToast: (msg: string, isError?: boolean) => void;
}

export function GroupWorkspaceView({
  activeGroup,
  services,
  runtimes,
  effectivePorts,
  logStore,
  serviceNameMap,
  selectedGroupPresetName,
  groupTab,
  logFontSize,
  onChangeGroupTab,
  onOpenScenarios,
  onEditGroup,
  onJumpToService,
  onOpenSourceRef,
  onSearchInCode,
  onSaveGroup,
  onChangeLogFontSize,
  onShowToast,
}: GroupWorkspaceViewProps) {
  const serviceIds = useMemo(() => activeGroup.items.map((it) => it.serviceId), [activeGroup.items]);
  const total = activeGroup.items.length;
  const sts = activeGroup.items.map((it) => runtimes[it.serviceId]?.status || 'stopped');
  const runningCount = sts.filter((s) => s === 'running').length;
  const allRun = total > 0 && runningCount === total;
  const anyStarting = sts.some((s) => s === 'starting');
  const anyActive = sts.some((s) => s === 'running' || s === 'starting');
  const remainingCount = total - runningCount;

  return (
    <>
      <div
        className={`shrink-0 mx-2.5 mt-2.5 px-3.5 py-2.5 rounded-[16px] border border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-2.5 ${
          allRun
            ? 'sd-hero-running'
            : anyStarting
              ? 'sd-hero-starting'
              : 'sd-hero-neutral'
        }`}
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-xl bg-[var(--surface-3)] flex items-center justify-center shrink-0">
            <Layers className="w-4 h-4" style={{ color: activeGroup.color || '#c77dbb' }} />
          </div>
          <h1 className="text-[14px] font-semibold text-[var(--text-primary)] truncate">
            {activeGroup.name}
          </h1>
          <span className="px-2.5 py-0.5 rounded-full bg-[var(--surface-3)] text-[11px] text-[var(--text-secondary)] font-medium">
            {activeGroup.launchMode === 'sequential' ? '顺序编排' : '并行编排'} ·{' '}
            {activeGroup.items.length} 个服务
          </span>
          {activeGroup.description && (
            <span className="hidden xl:inline text-xs text-[var(--text-muted)] truncate">
              {activeGroup.description}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          <button
            type="button"
            disabled={total === 0 || allRun}
            onClick={() =>
              void api.startGroup(activeGroup.id, selectedGroupPresetName || undefined)
            }
            className={`sd-press h-7 px-3.5 rounded-full text-xs font-medium flex items-center gap-1.5 ${
              total === 0 || allRun
                ? 'bg-[var(--surface-3)] text-[var(--text-muted)] cursor-not-allowed'
                : 'sd-solid-cta bg-gradient-to-b from-[#2f7d4b] to-[#26673d] hover:from-[#379258] hover:to-[#2d7a49] text-white cursor-pointer shadow-sm'
            }`}
          >
            <Play className="w-3 h-3 fill-current" />
            {allRun
              ? '已全部启动'
              : runningCount > 0
                ? `启动剩余 (${remainingCount})`
                : anyStarting
                  ? '继续启动剩余'
                  : '一键启动组'}
          </button>

          <button
            type="button"
            onClick={() =>
              void api
                .restartGroup(activeGroup.id, selectedGroupPresetName || undefined)
                .catch((err: unknown) =>
                  onShowToast(
                    `编排组重启失败: ${err instanceof Error ? err.message : String(err)}`,
                    true
                  )
                )
            }
            className="sd-press h-7 px-3 rounded-full bg-[var(--surface-3)] hover:bg-[var(--surface-hover)] text-[var(--text-primary)] text-xs flex items-center gap-1 cursor-pointer"
          >
            <RotateCw className="w-3.5 h-3.5 text-[var(--accent-text)]" />
            全部重启
          </button>

          <button
            type="button"
            disabled={!anyActive}
            onClick={() =>
              void api.stopGroup(activeGroup.id).catch((err: unknown) =>
                onShowToast(
                  `编排组停止失败: ${err instanceof Error ? err.message : String(err)}`,
                  true
                )
              )
            }
            className="sd-press h-7 px-3 rounded-full bg-[var(--err-container)] hover:brightness-110 disabled:opacity-30 disabled:cursor-not-allowed text-[var(--err-text)] text-xs font-medium flex items-center gap-1 cursor-pointer"
          >
            <Square className="w-2.5 h-2.5 fill-current" />
            全部停止
          </button>

          <SlidingSegmentedControl
            value={groupTab}
            onChange={onChangeGroupTab}
            ariaLabel="分组工作区切换"
            className="ml-1"
            buttonClassName="px-3 py-1 text-xs"
            options={[
              {
                value: 'console',
                label: (
                  <>
                    <Terminal className="w-3.5 h-3.5" />
                    <span>聚合日志</span>
                  </>
                ),
              },
              {
                value: 'topology',
                label: (
                  <>
                    <GitBranch className="w-3.5 h-3.5" />
                    <span>依赖拓扑</span>
                  </>
                ),
              },
              {
                value: 'config',
                label: (
                  <>
                    <SlidersHorizontal className="w-3.5 h-3.5" />
                    <span>分组变量与成员</span>
                  </>
                ),
              },
            ]}
          />

          <button
            type="button"
            onClick={onOpenScenarios}
            className="sd-press h-7 px-3 rounded-full bg-[#c77dbb]/16 hover:bg-[#c77dbb]/26 text-[#e5a8db] text-xs font-medium flex items-center gap-1.5 cursor-pointer"
          >
            <FlaskConical className="w-3.5 h-3.5" />
            <span>场景测试</span>
            {(activeGroup.scenarios?.length || 0) > 0 && (
              <span className="px-1.5 rounded-full bg-[#c77dbb]/25 text-[10px] font-mono tabular-nums">
                {activeGroup.scenarios!.length}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => onEditGroup(activeGroup)}
            title="编辑分组名称、颜色与启动策略"
            className="sd-press w-7 h-7 rounded-full bg-[var(--surface-3)] hover:bg-[var(--surface-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] flex items-center justify-center cursor-pointer"
          >
            <Pencil className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      <div
        key={`grp-substage-${groupTab}`}
        className="sd-substage-enter flex-1 min-h-0 flex flex-col"
      >
        {groupTab === 'console' ? (
          <LogConsole
            logStore={logStore}
            mode="group"
            consoleId={activeGroup.id}
            serviceNameMap={serviceNameMap}
            activeServiceIds={serviceIds}
            onClear={() => {
              for (const it of activeGroup.items) {
                void api.clearLogs(it.serviceId);
              }
            }}
            onJumpToService={onJumpToService}
            onOpenSourceRef={onOpenSourceRef}
            onSearchInCode={onSearchInCode}
            exportFileName={activeGroup.name}
            fontSize={logFontSize}
            onChangeFontSize={onChangeLogFontSize}
          />
        ) : groupTab === 'topology' ? (
          <GroupTopologyPanel
            group={activeGroup}
            services={services}
            runtimes={runtimes}
            effectivePorts={effectivePorts}
            selectedGroupPresetName={selectedGroupPresetName}
            onJumpToService={onJumpToService}
            onOpenConfig={() => onChangeGroupTab('config')}
            onShowToast={onShowToast}
          />
        ) : (
          <GroupConfigPanel
            group={activeGroup}
            services={services}
            runtimes={runtimes}
            effectivePorts={effectivePorts}
            onSaveGroup={onSaveGroup}
          />
        )}
      </div>
    </>
  );
}
