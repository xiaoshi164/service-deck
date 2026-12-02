import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDownToLine,
  Check,
  ChevronDown,
  Coffee,
  Copy,
  Cpu,
  FolderSearch,
  HardDrive,
  Hexagon,
  Layers,
  Loader2,
  Maximize2,
  Minus,
  Network,
  Palette,
  Play,
  Plug,
  Plus,
  RotateCw,
  Search,
  Sparkles,
  Square,
  X,
} from 'lucide-react';
import type {
  AppConfig,
  ServiceConfig,
  ServiceGroup,
  ServiceRuntime,
} from '../../shared/types';
import { THEME_OPTIONS, type AppTheme } from '../lib/theme';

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
  downloadingRuntimeCount: number;
  updateAvailableVersion?: string | null;
  theme: AppTheme;
  isDesktop?: boolean;
  isMaximized?: boolean;
  onChangeTheme: (next: AppTheme) => void;
  onSelectTarget: (t: ActiveTarget) => void;
  onSelectServicePreset: (serviceId: string, presetId: string) => void;
  onSelectGroupPresetName: (presetName: string) => void;
  onRunTarget: () => void;
  onRestartTarget: () => void;
  onStopTarget: () => void;
  onOpenScanner: () => void;
  onOpenRuntimes: () => void;
  onOpenPortManager: () => void;
  onOpenMcp: () => void;
  onOpenUpdate: () => void;
  onOpenNewService: () => void;
  onOpenNewGroup: () => void;
  onOpenPalette: () => void;
  onInstallDemo: () => void;
  onMinimizeWindow?: () => void;
  onToggleMaximizeWindow?: () => void;
  onCloseWindow?: () => void;
  onStartDragging?: () => void;
}

function SmallStatusDot({ status }: { status?: ServiceRuntime['status'] }) {
  if (status === 'running') {
    return <span className="w-2 h-2 rounded-full bg-[#4ade80] status-glow-green shrink-0" />;
  }
  if (status === 'starting') {
    return (
      <span className="w-2 h-2 rounded-full bg-[#56a8f5] status-glow-blue animate-pulse-dot shrink-0" />
    );
  }
  if (status === 'error') {
    return <span className="w-2 h-2 rounded-full bg-[#f75464] status-glow-red shrink-0" />;
  }
  return <span className="w-2 h-2 rounded-full bg-[#555b68] shrink-0" />;
}

export const TopRunBar: React.FC<TopRunBarProps> = ({
  config,
  runtimes,
  target,
  selectedGroupPresetName,
  conflictPortCount,
  downloadingRuntimeCount,
  updateAvailableVersion,
  theme,
  isDesktop = false,
  isMaximized = false,
  onChangeTheme,
  onSelectTarget,
  onSelectServicePreset,
  onSelectGroupPresetName,
  onRunTarget,
  onRestartTarget,
  onStopTarget,
  onOpenScanner,
  onOpenRuntimes,
  onOpenPortManager,
  onOpenMcp,
  onOpenUpdate,
  onOpenNewService,
  onOpenNewGroup,
  onOpenPalette,
  onInstallDemo,
  onMinimizeWindow,
  onToggleMaximizeWindow,
  onCloseWindow,
  onStartDragging,
}) => {
  const [targetMenuOpen, setTargetMenuOpen] = useState(false);
  const [envMenuOpen, setEnvMenuOpen] = useState(false);
  const [themeMenuOpen, setThemeMenuOpen] = useState(false);
  const [targetSearch, setTargetSearch] = useState('');
  const targetRef = useRef<HTMLDivElement>(null);
  const envRef = useRef<HTMLDivElement>(null);
  const themeRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (targetRef.current && !targetRef.current.contains(e.target as Node)) {
        setTargetMenuOpen(false);
      }
      if (envRef.current && !envRef.current.contains(e.target as Node)) {
        setEnvMenuOpen(false);
      }
      if (themeRef.current && !themeRef.current.contains(e.target as Node)) {
        setThemeMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, []);

  const isInteractiveElement = (el: EventTarget | null) => {
    if (!(el instanceof HTMLElement)) return false;
    return Boolean(el.closest('button, input, select, a, [data-no-drag="true"]'));
  };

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

  const activePreset = activeService?.presets.find(
    (p) => p.id === activeService.activePresetId
  );

  const activeRuntime = activeService ? runtimes[activeService.id] : undefined;

  // Detailed start/running state so Start button disables & grays out cleanly when already running/starting
  const targetState = useMemo(() => {
    if (activeService) {
      const st = activeRuntime?.status || 'stopped';
      const isStarting = st === 'starting';
      const isStopping = st === 'stopping';
      const isRunning = st === 'running';
      const isActive = isRunning || isStarting;
      const runningPresetId = activeRuntime?.activePresetId;
      const runningPresetName = activeRuntime?.activePresetName;
      const envChangedWhileRunning =
        isActive &&
        !!activeService.activePresetId &&
        !!runningPresetId &&
        activeService.activePresetId !== runningPresetId;

      return {
        canStart: !isActive && !isStopping,
        canStop: isActive,
        canRestart: true,
        isStarting,
        isStopping,
        isRunning,
        envChangedWhileRunning,
        runningPresetId,
        runningPresetName,
        startLabel: isStarting
          ? '启动中...'
          : isStopping
            ? '停止中...'
            : isRunning
              ? runningPresetName
                ? `已启动 (${runningPresetName})`
                : '已启动'
              : '启动',
        restartLabel:
          envChangedWhileRunning && activePreset
            ? `切到 ${activePreset.name} 重启`
            : '重启',
      };
    }

    if (activeGroup) {
      const total = activeGroup.items.length;
      const statuses = activeGroup.items.map(
        (it) => runtimes[it.serviceId]?.status || 'stopped'
      );
      const startingCount = statuses.filter((s) => s === 'starting').length;
      const runningCountGrp = statuses.filter((s) => s === 'running').length;
      const stoppingCount = statuses.filter((s) => s === 'stopping').length;
      const allRunning = total > 0 && runningCountGrp === total;
      const anyActive = runningCountGrp > 0 || startingCount > 0;

      return {
        canStart: total > 0 && !allRunning && startingCount === 0 && stoppingCount === 0,
        canStop: anyActive,
        canRestart: total > 0,
        isStarting: startingCount > 0,
        isStopping: stoppingCount > 0,
        isRunning: allRunning,
        envChangedWhileRunning: false,
        runningPresetId: undefined,
        runningPresetName: undefined,
        startLabel:
          startingCount > 0
            ? '启动中...'
            : stoppingCount > 0
              ? '停止中...'
              : allRunning
                ? '已全部启动'
                : runningCountGrp > 0
                  ? `启动剩余 (${total - runningCountGrp})`
                  : '启动',
        restartLabel: '重启',
      };
    }

    return {
      canStart: false,
      canStop: false,
      canRestart: false,
      isStarting: false,
      isStopping: false,
      isRunning: false,
      envChangedWhileRunning: false,
      runningPresetId: undefined,
      runningPresetName: undefined,
      startLabel: '启动',
      restartLabel: '重启',
    };
  }, [activeService, activeRuntime, activePreset, activeGroup, runtimes]);

  const availableGroupPresetNames = useMemo(() => {
    const names = new Set<string>(config.globalPresetNames || ['dev', 'test', 'prod']);
    for (const s of config.services) {
      for (const p of s.presets) names.add(p.name);
    }
    return Array.from(names);
  }, [config]);

  const filteredGroups = useMemo(() => {
    const q = targetSearch.trim().toLowerCase();
    if (!q) return config.groups;
    return config.groups.filter((g) => g.name.toLowerCase().includes(q));
  }, [config.groups, targetSearch]);

  const filteredServices = useMemo(() => {
    const q = targetSearch.trim().toLowerCase();
    if (!q) return config.services;
    return config.services.filter((s) => s.name.toLowerCase().includes(q));
  }, [config.services, targetSearch]);

  return (
    <header
      onMouseDown={(e) => {
        if (!isDesktop || e.button !== 0 || e.detail >= 2) return;
        if (isInteractiveElement(e.target)) return;
        onStartDragging?.();
      }}
      onDoubleClick={(e) => {
        if (!isDesktop || isInteractiveElement(e.target)) return;
        onToggleMaximizeWindow?.();
      }}
      className="shrink-0 h-[50px] pl-3.5 pr-2 bg-gradient-to-b from-[#262932] to-[#21232a] border-b border-white/[0.07] flex items-center justify-between gap-2.5 select-none relative z-30"
    >
      {/* Left: Brand & Live Running Pill */}
      <div className="flex items-center gap-2.5 shrink-0">
        <div className="w-8 h-8 rounded-lg overflow-hidden ring-1 ring-white/15 shadow-md shadow-black/40 bg-[#1a1d26] flex items-center justify-center">
          <img
            src="/logo.png"
            alt="ServiceDeck"
            className="w-full h-full object-cover"
          />
        </div>
        <div className="flex items-center gap-2">
          <span className="text-[14px] font-semibold text-[#f1f3f8] tracking-tight">
            ServiceDeck
          </span>
          {runningCount > 0 && (
            <span className="px-2 py-[2px] rounded-full bg-[#4ade80]/15 border border-[#4ade80]/35 text-[#4ade80] text-[10.5px] font-medium inline-flex items-center gap-1">
              <span className="w-1.5 h-1.5 rounded-full bg-[#4ade80] animate-pulse-dot" />
              {runningCount} 运行中
            </span>
          )}
        </div>
      </div>

      {/* Center: Sleek IDEA Run Bar with Custom Popover Dropdowns */}
      <div className="flex items-center gap-1.5 bg-[#16181d] px-2 py-1.5 rounded-xl border border-white/[0.08] shadow-inner min-w-0">
        {/* Custom Target Selector */}
        <div ref={targetRef} className="relative">
          <button
            type="button"
            onClick={() => {
              setTargetMenuOpen((v) => !v);
              setEnvMenuOpen(false);
              setTargetSearch('');
            }}
            className="h-7 px-2.5 rounded-lg bg-[#23262f] hover:bg-[#2c303b] border border-white/[0.08] text-xs text-[#e6e8ee] flex items-center gap-2 min-w-[165px] max-w-[240px] cursor-pointer transition-colors"
          >
            {activeGroup ? (
              <Layers className="w-3.5 h-3.5 text-[#c77dbb] shrink-0" />
            ) : activeService ? (
              <>
                <SmallStatusDot status={runtimes[activeService.id]?.status} />
                {activeService.type === 'spring' ? (
                  <Coffee className="w-3.5 h-3.5 text-[#6aab73] shrink-0" />
                ) : activeService.type === 'node' ? (
                  <Hexagon className="w-3.5 h-3.5 text-[#f0c674] shrink-0" />
                ) : (
                  <Cpu className="w-3.5 h-3.5 text-[#56a8f5] shrink-0" />
                )}
              </>
            ) : null}
            <span className="truncate flex-1 text-left font-medium">
              {activeGroup?.name || activeService?.name || '选择启动项...'}
            </span>
            <ChevronDown className="w-3.5 h-3.5 text-[#7c8393] shrink-0" />
          </button>

          {targetMenuOpen && (
            <div className="absolute left-0 top-9 w-72 popover-surface rounded-xl overflow-hidden py-1.5 z-50">
              <div className="px-2 pb-1.5 border-b border-white/[0.06]">
                <div className="flex items-center gap-1.5 px-2 h-7 rounded-md bg-[#16181d] border border-white/[0.08]">
                  <Search className="w-3.5 h-3.5 text-[#666c7a]" />
                  <input
                    autoFocus
                    value={targetSearch}
                    onChange={(e) => setTargetSearch(e.target.value)}
                    placeholder="过滤服务或编排组..."
                    className="bg-transparent text-xs text-white placeholder-[#666c7a] outline-none flex-1"
                  />
                </div>
              </div>
              <div className="max-h-72 overflow-y-auto py-1">
                {filteredGroups.length > 0 && (
                  <>
                    <div className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-[#666c7a]">
                      服务编排组
                    </div>
                    {filteredGroups.map((g) => {
                      const sel = target?.kind === 'group' && target.id === g.id;
                      return (
                        <button
                          key={g.id}
                          type="button"
                          onClick={() => {
                            onSelectTarget({ kind: 'group', id: g.id });
                            setTargetMenuOpen(false);
                          }}
                          className={`w-full px-3 py-1.5 text-xs flex items-center gap-2 text-left cursor-pointer ${
                            sel ? 'bg-[#3574f0]/25 text-white' : 'text-[#d5d8e0] hover:bg-white/[0.05]'
                          }`}
                        >
                          <Layers className="w-3.5 h-3.5 text-[#c77dbb] shrink-0" />
                          <span className="truncate flex-1">{g.name}</span>
                          <span className="text-[10px] text-[#7c8393]">{g.items.length}项</span>
                          {sel && <Check className="w-3.5 h-3.5 text-[#56a8f5]" />}
                        </button>
                      );
                    })}
                  </>
                )}
                {filteredServices.length > 0 && (
                  <>
                    <div className="px-3 pt-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-[#666c7a]">
                      单个服务
                    </div>
                    {filteredServices.map((s) => {
                      const sel = target?.kind === 'service' && target.id === s.id;
                      const rt = runtimes[s.id];
                      return (
                        <button
                          key={s.id}
                          type="button"
                          onClick={() => {
                            onSelectTarget({ kind: 'service', id: s.id });
                            setTargetMenuOpen(false);
                          }}
                          className={`w-full px-3 py-1.5 text-xs flex items-center gap-2 text-left cursor-pointer ${
                            sel ? 'bg-[#3574f0]/25 text-white' : 'text-[#d5d8e0] hover:bg-white/[0.05]'
                          }`}
                        >
                          <SmallStatusDot status={rt?.status} />
                          <span className="truncate flex-1">{s.name}</span>
                          {s.port && (
                            <span className="text-[10px] font-mono text-[#7c8393]">:{s.port}</span>
                          )}
                          {sel && <Check className="w-3.5 h-3.5 text-[#56a8f5]" />}
                        </button>
                      );
                    })}
                  </>
                )}
                {filteredGroups.length === 0 && filteredServices.length === 0 && (
                  <div className="py-6 text-center text-xs text-[#666c7a]">暂无可选启动项</div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Custom Environment Preset Selector */}
        {(activeService || activeGroup) && (
          <div ref={envRef} className="relative">
            <button
              type="button"
              onClick={() => {
                setEnvMenuOpen((v) => !v);
                setTargetMenuOpen(false);
              }}
              title="选择配置环境"
              className="h-7 px-2.5 rounded-lg bg-[#23262f] hover:bg-[#2c303b] border border-white/[0.08] text-xs flex items-center gap-1.5 cursor-pointer transition-colors"
            >
              <span
                className="w-2 h-2 rounded-full shrink-0"
                style={{
                  backgroundColor: activeService
                    ? activePreset?.color || '#4ade80'
                    : '#38bdf8',
                }}
              />
              <span className="text-[#8d94a3] text-[11px]">环境</span>
              <span className="font-semibold text-[#e6e8ee]">
                {activeService
                  ? activePreset?.name || '默认'
                  : selectedGroupPresetName || '各自默认'}
              </span>
              {activeService && activePreset?.port && (
                <span className="text-[10.5px] font-mono text-[#7c8393]">
                  :{activePreset.port}
                </span>
              )}
              <ChevronDown className="w-3.5 h-3.5 text-[#7c8393]" />
            </button>

            {envMenuOpen && (
              <div className="absolute left-0 top-9 w-60 popover-surface rounded-xl overflow-hidden py-1.5 z-50">
                <div className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-[#666c7a]">
                  {activeService ? '选择启动环境预设' : '统一覆盖编排组环境'}
                </div>
                {activeService ? (
                  activeService.presets.length === 0 ? (
                    <div className="px-3 py-3 text-xs text-[#7c8393]">
                      暂无预设，可在「环境与配置」添加
                    </div>
                  ) : (
                    activeService.presets.map((p) => {
                      const sel = p.id === activeService.activePresetId;
                      const isPresetLive =
                        (targetState.isRunning || targetState.isStarting) &&
                        targetState.runningPresetId === p.id;
                      return (
                        <button
                          key={p.id}
                          type="button"
                          onClick={() => {
                            onSelectServicePreset(activeService.id, p.id);
                            setEnvMenuOpen(false);
                          }}
                          className={`w-full px-3 py-1.5 text-xs flex items-center gap-2 text-left cursor-pointer ${
                            sel ? 'bg-[#3574f0]/25 text-white' : 'text-[#d5d8e0] hover:bg-white/[0.05]'
                          }`}
                        >
                          <span
                            className="w-2.5 h-2.5 rounded-full shrink-0"
                            style={{ backgroundColor: p.color || '#4ade80' }}
                          />
                          <div className="flex-1 min-w-0">
                            <div className="font-medium truncate flex items-center gap-1.5">
                              <span>{p.name}</span>
                              {isPresetLive && (
                                <span className="px-1.5 py-[0.5px] rounded-full bg-[#4ade80]/18 text-[#4ade80] text-[9.5px] font-semibold">
                                  运行中
                                </span>
                              )}
                            </div>
                            {(p.springProfile || (p.envFiles && p.envFiles.length > 0)) && (
                              <div className="text-[10px] text-[#7c8393] font-mono truncate">
                                {p.springProfile
                                  ? `profile: ${p.springProfile}`
                                  : p.envFiles?.join(', ')}
                              </div>
                            )}
                          </div>
                          {p.port && (
                            <span className="text-[10px] font-mono text-[#7c8393]">:{p.port}</span>
                          )}
                          {sel && <Check className="w-3.5 h-3.5 text-[#4ade80]" />}
                        </button>
                      );
                    })
                  )
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        onSelectGroupPresetName('');
                        setEnvMenuOpen(false);
                      }}
                      className={`w-full px-3 py-1.5 text-xs flex items-center justify-between cursor-pointer ${
                        !selectedGroupPresetName
                          ? 'bg-[#3574f0]/25 text-white'
                          : 'text-[#d5d8e0] hover:bg-white/[0.05]'
                      }`}
                    >
                      <span>按各服务当前默认环境</span>
                      {!selectedGroupPresetName && <Check className="w-3.5 h-3.5 text-[#4ade80]" />}
                    </button>
                    {availableGroupPresetNames.map((name) => {
                      const sel = selectedGroupPresetName === name;
                      return (
                        <button
                          key={name}
                          type="button"
                          onClick={() => {
                            onSelectGroupPresetName(name);
                            setEnvMenuOpen(false);
                          }}
                          className={`w-full px-3 py-1.5 text-xs flex items-center justify-between cursor-pointer ${
                            sel ? 'bg-[#3574f0]/25 text-white' : 'text-[#d5d8e0] hover:bg-white/[0.05]'
                          }`}
                        >
                          <span>统一使用 {name}</span>
                          {sel && <Check className="w-3.5 h-3.5 text-[#4ade80]" />}
                        </button>
                      );
                    })}
                  </>
                )}
              </div>
            )}
          </div>
        )}

        <div className="h-4 w-px bg-white/[0.09] mx-0.5" />

        {/* Tactile Run / Restart / Stop */}
        <button
          type="button"
          disabled={!target || !targetState.canStart}
          onClick={onRunTarget}
          title={
            targetState.isRunning
              ? '当前服务已启动，如需重新启动或切换环境请点击「重启」'
              : targetState.isStarting
                ? '服务正在启动中...'
                : '启动选中项'
          }
          className={`h-7 px-3 rounded-lg text-xs font-medium flex items-center gap-1.5 transition-all ${
            !target || !targetState.canStart
              ? 'bg-[#252832] text-[#7c8393] border border-white/[0.06] cursor-not-allowed'
              : 'bg-gradient-to-b from-[#2f7d4b] to-[#26673d] hover:from-[#379258] hover:to-[#2d7a49] text-white cursor-pointer shadow-sm shadow-black/30 active:scale-[0.98]'
          }`}
        >
          {targetState.isStarting ? (
            <Loader2 className="w-3 h-3 animate-spin text-[#56a8f5]" />
          ) : targetState.isRunning ? (
            <Check className="w-3.5 h-3.5 text-[#4ade80]" />
          ) : (
            <Play className="w-3 h-3 fill-current" />
          )}
          <span>{targetState.startLabel}</span>
        </button>
        <button
          type="button"
          disabled={!target || !targetState.canRestart}
          onClick={onRestartTarget}
          title="重启并应用当前选择的环境"
          className={`h-7 px-2.5 rounded-lg text-xs flex items-center gap-1 border transition-colors ${
            targetState.envChangedWhileRunning
              ? 'bg-[#3574f0] hover:bg-[#4682f5] border-[#56a8f5]/50 text-white font-medium cursor-pointer'
              : 'bg-[#252832] hover:bg-[#303442] disabled:opacity-35 text-[#e6e8ee] border-white/[0.08] cursor-pointer'
          }`}
        >
          <RotateCw
            className={`w-3.5 h-3.5 ${
              targetState.envChangedWhileRunning ? 'text-white' : 'text-[#56a8f5]'
            }`}
          />
          <span className="hidden lg:inline">{targetState.restartLabel}</span>
        </button>
        <button
          type="button"
          disabled={!target || !targetState.canStop}
          onClick={onStopTarget}
          title="停止选中项"
          className="h-7 px-2.5 rounded-lg bg-[#472128] hover:bg-[#5e2a34] disabled:opacity-30 disabled:cursor-not-allowed text-[#ff8b96] text-xs flex items-center gap-1 border border-[#f75464]/20 cursor-pointer transition-colors"
        >
          <Square className="w-2.5 h-2.5 fill-current" />
          <span className="hidden lg:inline">停止</span>
        </button>
      </div>

      {/* Right: Command Palette & Utility Actions */}
      <div className="flex items-center gap-1.5 shrink-0">
        <button
          type="button"
          onClick={onOpenPalette}
          title="快速切换服务与命令 (Ctrl+K)"
          className="hidden 2xl:flex items-center gap-1.5 h-7 px-2.5 rounded-lg bg-[#16181d] hover:bg-[#1e2128] border border-white/[0.08] text-xs text-[#8d94a3] hover:text-white cursor-pointer transition-colors"
        >
          <Search className="w-3.5 h-3.5" />
          <span>快速切换</span>
          <span className="kbd-cap">Ctrl+K</span>
        </button>

        {config.services.length === 0 && (
          <button
            type="button"
            onClick={onInstallDemo}
            className="h-7 px-2.5 rounded-lg bg-[#3574f0] hover:bg-[#4682f5] text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer shadow-sm"
          >
            <Sparkles className="w-3.5 h-3.5" />
            <span>演示示例</span>
          </button>
        )}

        <button
          type="button"
          onClick={onOpenScanner}
          title="扫描本地目录自动发现 Spring Boot / Node.js 启动项"
          className="h-7 px-2.5 rounded-lg bg-[#282c35] hover:bg-[#323744] border border-white/[0.08] text-[#e6e8ee] text-xs flex items-center gap-1.5 cursor-pointer transition-colors"
        >
          <FolderSearch className="w-3.5 h-3.5 text-[#56a8f5]" />
          <span className="hidden xl:inline">扫描目录</span>
        </button>

        <button
          type="button"
          onClick={onOpenRuntimes}
          title="自动识别、选择目录或一键下载 JDK / Node.js / Maven / Gradle 运行环境"
          className="h-7 px-2.5 rounded-lg bg-[#282c35] hover:bg-[#323744] border border-white/[0.08] text-[#e6e8ee] text-xs flex items-center gap-1.5 cursor-pointer transition-colors"
        >
          <HardDrive className="w-3.5 h-3.5 text-[#4ade80]" />
          <span className="hidden xl:inline">运行环境</span>
          {downloadingRuntimeCount > 0 && (
            <span className="w-2 h-2 rounded-full bg-[#38bdf8] animate-pulse-dot" />
          )}
        </button>

        {/* Theme Switcher */}
        <div ref={themeRef} className="relative" data-no-drag="true">
          <button
            type="button"
            onClick={() => {
              setThemeMenuOpen((v) => !v);
              setTargetMenuOpen(false);
              setEnvMenuOpen(false);
            }}
            title="切换界面主题（暗夜 / 柔蓝 / 浅色 / 暖纸护眼）"
            className="h-7 px-2.5 rounded-lg bg-[#282c35] hover:bg-[#323744] border border-white/[0.08] text-[#e6e8ee] text-xs flex items-center gap-1.5 cursor-pointer transition-colors"
          >
            <Palette className="w-3.5 h-3.5 text-[#c77dbb]" />
            <span className="hidden xl:inline">主题</span>
          </button>

          {themeMenuOpen && (
            <div className="absolute right-0 top-9 w-60 popover-surface rounded-xl overflow-hidden py-1.5 z-50">
              <div className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-[#666c7a]">
                界面外观主题
              </div>
              {THEME_OPTIONS.map((opt) => {
                const active = theme === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => {
                      onChangeTheme(opt.id);
                      setThemeMenuOpen(false);
                    }}
                    className={`w-full px-3 py-2 text-left flex items-center gap-2.5 cursor-pointer transition-colors ${
                      active ? 'bg-[#3574f0]/20 text-white' : 'text-[#d5d8e0] hover:bg-white/[0.05]'
                    }`}
                  >
                    <span
                      className="w-6 h-5 rounded-md border border-white/20 overflow-hidden flex shrink-0 shadow-sm"
                      style={{ backgroundColor: opt.swatchBg }}
                    >
                      <span className="w-2 h-full" style={{ backgroundColor: opt.swatchSidebar }} />
                      <span className="flex-1 flex items-end justify-end p-0.5">
                        <span
                          className="w-1.5 h-1.5 rounded-full"
                          style={{ backgroundColor: opt.swatchAccent }}
                        />
                      </span>
                    </span>
                    <div className="flex-1 min-w-0">
                      <div className="text-xs font-medium">{opt.label}</div>
                      <div className="text-[10px] text-[#7c8393] truncate">{opt.description}</div>
                    </div>
                    {active && <Check className="w-3.5 h-3.5 text-[#4ade80] shrink-0" />}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <button
          type="button"
          onClick={onOpenPortManager}
          title="查看本机端口占用并一键释放"
          className="h-7 px-2.5 rounded-lg bg-[#282c35] hover:bg-[#323744] border border-white/[0.08] text-[#e6e8ee] text-xs flex items-center gap-1.5 cursor-pointer transition-colors"
        >
          <Network className="w-3.5 h-3.5 text-[#38bdf8]" />
          <span className="hidden xl:inline">端口</span>
          {conflictPortCount > 0 && (
            <span className="px-1.5 rounded-full bg-[#f0c674] text-[#141518] text-[10px] font-bold">
              {conflictPortCount}
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={onOpenMcp}
          title="MCP Server 设置与一键接入配置（供 AI 助手直连查日志与启停服务）"
          className="h-7 px-2.5 rounded-lg bg-[#282c35] hover:bg-[#323744] border border-white/[0.08] text-[#e6e8ee] text-xs flex items-center gap-1.5 cursor-pointer transition-colors"
        >
          <Plug className="w-3.5 h-3.5 text-[#38bdf8]" />
          <span>MCP</span>
          <span
            className={`w-1.5 h-1.5 rounded-full ${
              config.mcp?.enabled !== false ? 'bg-[#4ade80]' : 'bg-[#555b68]'
            }`}
          />
        </button>

        <button
          type="button"
          onClick={onOpenUpdate}
          title={
            updateAvailableVersion
              ? `发现新版本 v${updateAvailableVersion}，点击在线更新`
              : '检查在线更新'
          }
          className={`h-7 px-2 rounded-lg border text-xs flex items-center gap-1 cursor-pointer transition-colors ${
            updateAvailableVersion
              ? 'bg-[#3574f0]/20 hover:bg-[#3574f0]/30 border-[#3574f0]/50 text-[#70b8ff] font-medium'
              : 'bg-[#282c35] hover:bg-[#323744] border-white/[0.08] text-[#9aa0ae] hover:text-white'
          }`}
        >
          <ArrowDownToLine className="w-3.5 h-3.5" />
          {updateAvailableVersion && (
            <span className="text-[11px] font-mono">v{updateAvailableVersion}</span>
          )}
        </button>

        <button
          type="button"
          onClick={onOpenNewService}
          title="手动新建服务启动项"
          className="h-7 px-2.5 rounded-lg bg-gradient-to-b from-[#3c7df5] to-[#2e68d8] hover:from-[#4b89fa] hover:to-[#3574f0] text-white text-xs font-medium flex items-center gap-1 cursor-pointer shadow-sm shadow-[#3574f0]/25"
        >
          <Plus className="w-3.5 h-3.5" />
          <span>服务</span>
        </button>

        <button
          type="button"
          onClick={onOpenNewGroup}
          title="新建自定义分组"
          className="h-7 px-2 rounded-lg bg-[#282c35] hover:bg-[#323744] border border-white/[0.08] text-[#e6e8ee] text-xs flex items-center gap-1 cursor-pointer"
        >
          <Layers className="w-3.5 h-3.5 text-[#c77dbb]" />
        </button>

        {/* Integrated Frameless Desktop Window Controls */}
        {isDesktop && (
          <>
            <div className="h-4 w-px bg-white/[0.09] mx-1" />
            <div className="flex items-center gap-0.5" data-no-drag="true">
              <button
                type="button"
                onClick={onMinimizeWindow}
                title="最小化"
                className="w-7 h-7 rounded-md hover:bg-white/[0.08] text-[#9aa0ae] hover:text-white flex items-center justify-center cursor-pointer transition-colors"
              >
                <Minus className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={onToggleMaximizeWindow}
                title={isMaximized ? '向下还原' : '最大化'}
                className="w-7 h-7 rounded-md hover:bg-white/[0.08] text-[#9aa0ae] hover:text-white flex items-center justify-center cursor-pointer transition-colors"
              >
                {isMaximized ? (
                  <Copy className="w-3 h-3" />
                ) : (
                  <Maximize2 className="w-3 h-3" />
                )}
              </button>
              <button
                type="button"
                onClick={onCloseWindow}
                title="关闭应用"
                className="w-7 h-7 rounded-md hover:bg-[#d93f4c] text-[#9aa0ae] hover:text-white flex items-center justify-center cursor-pointer transition-colors"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </>
        )}
      </div>
    </header>
  );
};
