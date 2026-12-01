import React from 'react';
import {
  FolderSearch,
  Layers,
  Network,
  Play,
  Plus,
  RotateCw,
  SlidersHorizontal,
  Sparkles,
  Square,
} from 'lucide-react';
import type {
  AppConfig,
  ServiceConfig,
  ServiceGroup,
  ServiceRuntime,
} from '../../shared/types';

export type ActiveTarget =
  | { kind: 'service'; id: string }
  | { kind: 'group'; id: string }
  | null;

interface TopRunBarProps {
  config: AppConfig;
  runtimes: Record<string, ServiceRuntime>;
  target: ActiveTarget;
  selectedGroupPresetName: string;
  conflictPortCount: number;
  onSelectTarget: (t: ActiveTarget) => void;
  onSelectServicePreset: (serviceId: string, presetId: string) => void;
  onSelectGroupPresetName: (presetName: string) => void;
  onRunTarget: () => void;
  onRestartTarget: () => void;
  onStopTarget: () => void;
  onOpenScanner: () => void;
  onOpenEnvGroups: () => void;
  onOpenPortManager: () => void;
  onOpenNewService: () => void;
  onOpenNewGroup: () => void;
  onInstallDemo: () => void;
}

export const TopRunBar: React.FC<TopRunBarProps> = ({
  config,
  runtimes,
  target,
  selectedGroupPresetName,
  conflictPortCount,
  onSelectTarget,
  onSelectServicePreset,
  onSelectGroupPresetName,
  onRunTarget,
  onRestartTarget,
  onStopTarget,
  onOpenScanner,
  onOpenEnvGroups,
  onOpenPortManager,
  onOpenNewService,
  onOpenNewGroup,
  onInstallDemo,
}) => {
  const runningCount = Object.values(runtimes).filter(
    (r) => r.status === 'running' || r.status === 'starting'
  ).length;

  const activeService: ServiceConfig | undefined =
    target?.kind === 'service'
      ? config.services.find((s) => s.id === target.id)
      : undefined;

  const activeGroup: ServiceGroup | undefined =
    target?.kind === 'group'
      ? config.groups.find((g) => g.id === target.id)
      : undefined;

  const isTargetRunning = (() => {
    if (activeService) {
      const st = runtimes[activeService.id]?.status;
      return st === 'running' || st === 'starting';
    }
    if (activeGroup) {
      return activeGroup.items.some((it) => {
        const st = runtimes[it.serviceId]?.status;
        return st === 'running' || st === 'starting';
      });
    }
    return false;
  })();

  const availableGroupPresetNames = React.useMemo(() => {
    const names = new Set<string>(config.globalPresetNames || ['dev', 'test', 'prod']);
    for (const s of config.services) {
      for (const p of s.presets) names.add(p.name);
    }
    return Array.from(names);
  }, [config]);

  const targetValue = target ? `${target.kind}:${target.id}` : '';

  return (
    <header className="shrink-0 h-12 px-3 bg-[#2b2d30] border-b border-[#1e1f22] flex items-center justify-between gap-3 select-none">
      {/* Left: Brand & Running Indicator */}
      <div className="flex items-center gap-2.5 shrink-0">
        <div className="w-7 h-7 rounded-md bg-gradient-to-br from-[#3574f0] to-[#2654b8] flex items-center justify-center shadow-inner">
          <Play className="w-3.5 h-3.5 text-white fill-white ml-0.5" />
        </div>
        <div className="leading-tight">
          <div className="text-[13px] font-semibold text-[#eef0f4] tracking-tight">
            ServiceDeck
          </div>
          <div className="text-[10px] text-[#8a8e98]">IDEA 风格服务启动器</div>
        </div>
        {runningCount > 0 && (
          <span className="ml-1 px-2 py-0.5 rounded-full bg-[#57965c]/20 border border-[#57965c]/50 text-[#7ec787] text-[11px] font-medium flex items-center gap-1.5">
            <span className="w-1.5 h-1.5 rounded-full bg-[#6aab73] animate-pulse-dot" />
            {runningCount} 运行中
          </span>
        )}
      </div>

      {/* Center: IDEA Classic Run Configuration Picker + Env Selector + Run/Restart/Stop */}
      <div className="flex items-center gap-1.5 bg-[#1e1f22] px-2 py-1 rounded-md border border-[#393b40] min-w-0">
        {/* Service / Group Selector */}
        <select
          value={targetValue}
          onChange={(e) => {
            const val = e.target.value;
            if (!val) return;
            const [kind, id] = val.split(':') as ['service' | 'group', string];
            onSelectTarget({ kind, id });
          }}
          title="选择要启动的服务或编排组"
          className="bg-[#2b2d30] hover:bg-[#34363c] text-[#dfe1e5] text-xs h-7 px-2 rounded border border-[#43454a] outline-none focus:border-[#3574f0] max-w-[240px] cursor-pointer"
        >
          {config.groups.length === 0 && config.services.length === 0 && (
            <option value="">暂无启动项（请扫描或新建）</option>
          )}
          {config.groups.length > 0 && (
            <optgroup label="── 服务编排组 ──">
              {config.groups.map((g) => (
                <option key={g.id} value={`group:${g.id}`}>
                  📦 {g.name} ({g.items.length})
                </option>
              ))}
            </optgroup>
          )}
          {config.services.length > 0 && (
            <optgroup label="── 单个服务 ──">
              {config.services.map((s) => {
                const st = runtimes[s.id]?.status;
                const dot = st === 'running' ? '🟢 ' : st === 'starting' ? '🔵 ' : st === 'error' ? '🔴 ' : '⚪ ';
                return (
                  <option key={s.id} value={`service:${s.id}`}>
                    {dot}
                    {s.name}
                  </option>
                );
              })}
            </optgroup>
          )}
        </select>

        {/* Environment Profile Quick Selector */}
        {activeService && (
          <div className="flex items-center gap-1">
            <span className="text-[11px] text-[#8a8e98] pl-1">环境:</span>
            <select
              value={activeService.activePresetId || ''}
              onChange={(e) => onSelectServicePreset(activeService.id, e.target.value)}
              title="选择启动环境配置"
              className="bg-[#2b2d30] hover:bg-[#34363c] text-[#7ec787] font-medium text-xs h-7 px-2 rounded border border-[#43454a] outline-none focus:border-[#3574f0] cursor-pointer"
            >
              {activeService.presets.length === 0 ? (
                <option value="">默认环境</option>
              ) : (
                activeService.presets.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                    {p.springProfile ? ` (${p.springProfile})` : ''}
                    {p.port ? ` :${p.port}` : ''}
                  </option>
                ))
              )}
            </select>
          </div>
        )}

        {activeGroup && (
          <div className="flex items-center gap-1">
            <span className="text-[11px] text-[#8a8e98] pl-1">编排环境:</span>
            <select
              value={selectedGroupPresetName}
              onChange={(e) => onSelectGroupPresetName(e.target.value)}
              title="统一切换该编排组内所有服务的目标环境"
              className="bg-[#2b2d30] hover:bg-[#34363c] text-[#7ec787] font-medium text-xs h-7 px-2 rounded border border-[#43454a] outline-none focus:border-[#3574f0] cursor-pointer"
            >
              <option value="">按各自默认环境</option>
              {availableGroupPresetNames.map((name) => (
                <option key={name} value={name}>
                  统一使用 {name}
                </option>
              ))}
            </select>
          </div>
        )}

        <div className="h-4 w-px bg-[#393b40] mx-0.5" />

        {/* Run / Restart / Stop Buttons */}
        <button
          type="button"
          disabled={!target}
          onClick={onRunTarget}
          title="启动选中项"
          className="h-7 px-2.5 rounded bg-[#365e3b] hover:bg-[#417347] disabled:opacity-40 text-[#c9f2ce] text-xs font-medium flex items-center gap-1 cursor-pointer transition-colors"
        >
          <Play className="w-3.5 h-3.5 fill-current" />
          <span>启动</span>
        </button>
        <button
          type="button"
          disabled={!target}
          onClick={onRestartTarget}
          title="重启选中项（应用最新选择的环境）"
          className="h-7 px-2 rounded bg-[#2b2d30] hover:bg-[#393b40] disabled:opacity-40 text-[#dfe1e5] text-xs flex items-center gap-1 border border-[#43454a] cursor-pointer"
        >
          <RotateCw className="w-3.5 h-3.5 text-[#56a8f5]" />
          <span className="hidden lg:inline">重启</span>
        </button>
        <button
          type="button"
          disabled={!target || !isTargetRunning}
          onClick={onStopTarget}
          title="停止选中项"
          className="h-7 px-2 rounded bg-[#4a2328] hover:bg-[#612c33] disabled:opacity-35 text-[#ff8b96] text-xs flex items-center gap-1 cursor-pointer"
        >
          <Square className="w-3 h-3 fill-current" />
          <span className="hidden lg:inline">停止</span>
        </button>
      </div>

      {/* Right: Utility Tools */}
      <div className="flex items-center gap-1.5 shrink-0">
        {config.services.length === 0 && (
          <button
            type="button"
            onClick={onInstallDemo}
            className="h-7 px-2.5 rounded bg-[#3574f0] hover:bg-[#4682f5] text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer"
          >
            <Sparkles className="w-3.5 h-3.5" />
            <span>加载演示服务</span>
          </button>
        )}

        <button
          type="button"
          onClick={onOpenScanner}
          title="扫描本地目录自动发现 Spring Boot / Node.js 启动项"
          className="h-7 px-2.5 rounded bg-[#313338] hover:bg-[#393b40] border border-[#43454a] text-[#dfe1e5] text-xs flex items-center gap-1.5 cursor-pointer"
        >
          <FolderSearch className="w-3.5 h-3.5 text-[#56a8f5]" />
          <span className="hidden xl:inline">扫描目录</span>
        </button>

        <button
          type="button"
          onClick={onOpenEnvGroups}
          title="管理全局可复用环境变量组"
          className="h-7 px-2.5 rounded bg-[#313338] hover:bg-[#393b40] border border-[#43454a] text-[#dfe1e5] text-xs flex items-center gap-1.5 cursor-pointer"
        >
          <SlidersHorizontal className="w-3.5 h-3.5 text-[#e5c07b]" />
          <span className="hidden xl:inline">环境变量组</span>
        </button>

        <button
          type="button"
          onClick={onOpenPortManager}
          title="查看本机端口占用并一键释放"
          className="relative h-7 px-2.5 rounded bg-[#313338] hover:bg-[#393b40] border border-[#43454a] text-[#dfe1e5] text-xs flex items-center gap-1.5 cursor-pointer"
        >
          <Network className="w-3.5 h-3.5 text-[#2aacb8]" />
          <span className="hidden xl:inline">端口</span>
          {conflictPortCount > 0 && (
            <span className="px-1.5 py-0 rounded-full bg-[#e5c07b] text-[#1e1f22] text-[10px] font-bold">
              {conflictPortCount}
            </span>
          )}
        </button>

        <div className="h-4 w-px bg-[#43454a] mx-0.5" />

        <button
          type="button"
          onClick={onOpenNewService}
          title="手动新建服务启动项"
          className="h-7 px-2 rounded bg-[#3574f0] hover:bg-[#4682f5] text-white text-xs font-medium flex items-center gap-1 cursor-pointer"
        >
          <Plus className="w-3.5 h-3.5" />
          <span>服务</span>
        </button>

        <button
          type="button"
          onClick={onOpenNewGroup}
          title="新建服务编排组"
          className="h-7 px-2 rounded bg-[#313338] hover:bg-[#393b40] border border-[#43454a] text-[#dfe1e5] text-xs flex items-center gap-1 cursor-pointer"
        >
          <Layers className="w-3.5 h-3.5 text-[#c77dbb]" />
          <span className="hidden 2xl:inline">编排组</span>
        </button>
      </div>
    </header>
  );
};
