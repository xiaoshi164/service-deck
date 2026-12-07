import React from 'react';
import {
  FlaskConical,
  Layers,
  Pencil,
  Play,
  RotateCw,
  SlidersHorizontal,
  Square,
  Terminal,
} from 'lucide-react';
import type { LogEntry, ServiceConfig, ServiceGroup, ServiceRuntime } from '../../shared/types';
import { api } from '../lib/api';
import { LogConsole } from './LogConsole';
import { GroupConfigPanel } from './GroupConfigPanel';

interface GroupWorkspaceViewProps {
  activeGroup: ServiceGroup;
  services: ServiceConfig[];
  runtimes: Record<string, ServiceRuntime>;
  effectivePorts: Record<string, number>;
  displayedLogs: LogEntry[];
  serviceNameMap: Map<string, ServiceConfig>;
  selectedGroupPresetName: string;
  groupTab: 'console' | 'config';
  logFontSize: number;
  onChangeGroupTab: (tab: 'console' | 'config') => void;
  onOpenScenarios: () => void;
  onEditGroup: (grp: ServiceGroup) => void;
  onJumpToService: (serviceId: string) => void;
  onSaveGroup: (gid: string, patch: Partial<ServiceGroup>) => Promise<void>;
  onChangeLogFontSize: (next: number) => void;
  onShowToast: (msg: string, isError?: boolean) => void;
}

export function GroupWorkspaceView({
  activeGroup,
  services,
  runtimes,
  effectivePorts,
  displayedLogs,
  serviceNameMap,
  selectedGroupPresetName,
  groupTab,
  logFontSize,
  onChangeGroupTab,
  onOpenScenarios,
  onEditGroup,
  onJumpToService,
  onSaveGroup,
  onChangeLogFontSize,
  onShowToast,
}: GroupWorkspaceViewProps) {
  const total = activeGroup.items.length;
  const sts = activeGroup.items.map((it) => runtimes[it.serviceId]?.status || 'stopped');
  const runningCount = sts.filter((s) => s === 'running').length;
  const allRun = total > 0 && runningCount === total;
  const anyStarting = sts.some((s) => s === 'starting');
  const anyActive = sts.some((s) => s === 'running' || s === 'starting');
  const remainingCount = total - runningCount;

  return (
    <>
      <div className="shrink-0 bg-[#1f222a] border-b border-white/[0.07] px-4 py-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5 min-w-0">
          <Layers className="w-4 h-4 text-[#c77dbb] shrink-0" />
          <h1 className="text-[13.5px] font-semibold text-white truncate">{activeGroup.name}</h1>
          <span className="px-2 py-0.5 rounded-full bg-white/[0.05] border border-white/[0.08] text-[11px] text-[#9aa0ae]">
            {activeGroup.launchMode === 'sequential' ? '顺序编排' : '并行编排'} ·{' '}
            {activeGroup.items.length} 个服务
          </span>
          {activeGroup.description && (
            <span className="hidden xl:inline text-xs text-[#7c8393] truncate">
              {activeGroup.description}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={total === 0 || allRun}
            onClick={() =>
              void api.startGroup(activeGroup.id, selectedGroupPresetName || undefined)
            }
            className={`h-7 px-3 rounded-lg text-xs font-medium flex items-center gap-1 ${
              total === 0 || allRun
                ? 'bg-[#252832] border border-white/[0.06] text-[#7c8393] cursor-not-allowed'
                : 'bg-gradient-to-b from-[#2f7d4b] to-[#26673d] hover:from-[#379258] hover:to-[#2d7a49] text-white cursor-pointer'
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
            className="h-7 px-2.5 rounded-lg bg-[#282c35] hover:bg-[#323744] border border-white/[0.08] text-[#e6e8ee] text-xs flex items-center gap-1 cursor-pointer"
          >
            <RotateCw className="w-3.5 h-3.5 text-[#56a8f5]" />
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
            className="h-7 px-2.5 rounded-lg bg-[#472128] hover:bg-[#5e2a34] disabled:opacity-30 disabled:cursor-not-allowed border border-[#f75464]/20 text-[#ff8b96] text-xs flex items-center gap-1 cursor-pointer"
          >
            <Square className="w-2.5 h-2.5 fill-current" />
            全部停止
          </button>

          <div className="flex items-center bg-[#141518] p-0.5 rounded-lg border border-white/[0.07] ml-1">
            <button
              type="button"
              onClick={() => onChangeGroupTab('console')}
              className={`px-2.5 py-1 rounded-md text-xs flex items-center gap-1.5 cursor-pointer transition-colors ${
                groupTab === 'console'
                  ? 'bg-[#3574f0]/28 text-white font-medium'
                  : 'text-[#8d94a3] hover:text-white'
              }`}
            >
              <Terminal className="w-3.5 h-3.5" />
              聚合日志
            </button>
            <button
              type="button"
              onClick={() => onChangeGroupTab('config')}
              className={`px-2.5 py-1 rounded-md text-xs flex items-center gap-1.5 cursor-pointer transition-colors ${
                groupTab === 'config'
                  ? 'bg-[#3574f0]/28 text-white font-medium'
                  : 'text-[#8d94a3] hover:text-white'
              }`}
            >
              <SlidersHorizontal className="w-3.5 h-3.5" />
              分组变量与成员
            </button>
            <button
              type="button"
              onClick={onOpenScenarios}
              className="px-2.5 py-1 rounded-md text-xs flex items-center gap-1.5 cursor-pointer transition-colors text-[#e5a8db] hover:text-white hover:bg-[#c77dbb]/18"
            >
              <FlaskConical className="w-3.5 h-3.5" />
              <span>场景测试</span>
              {(activeGroup.scenarios?.length || 0) > 0 && (
                <span className="px-1 rounded bg-[#c77dbb]/25 text-[10px] font-mono">
                  {activeGroup.scenarios!.length}
                </span>
              )}
            </button>
          </div>

          <button
            type="button"
            onClick={() => onEditGroup(activeGroup)}
            title="编辑分组名称、颜色与启动策略"
            className="p-1.5 rounded-lg bg-[#282c35] hover:bg-[#323744] border border-white/[0.08] text-[#9aa0ae] hover:text-white cursor-pointer"
          >
            <Pencil className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      <div className="flex-1 min-h-0">
        {groupTab === 'console' ? (
          <LogConsole
            entries={displayedLogs}
            mode="group"
            serviceNameMap={serviceNameMap}
            activeServiceIds={activeGroup.items.map((it) => it.serviceId)}
            onClear={() => {
              for (const it of activeGroup.items) {
                void api.clearLogs(it.serviceId);
              }
            }}
            onJumpToService={onJumpToService}
            exportFileName={activeGroup.name}
            fontSize={logFontSize}
            onChangeFontSize={onChangeLogFontSize}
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
