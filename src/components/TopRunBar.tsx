import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  Coffee,
  Copy,
  Cpu,
  Hexagon,
  Layers,
  Loader2,
  Maximize2,
  Minus,
  Play,
  Plus,
  RotateCw,
  Route,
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
  WorkspaceSearchMode,
} from '../../shared/types';
import { useAnimatedPresence } from './FluidControls';
import { useI18n } from '../lib/i18n';

export type ActiveTarget =
  | { kind: 'service'; id: string }
  | { kind: 'group'; id: string }
  | null;

interface TopRunBarProps {
  config: AppConfig;
  runtimes: Record<string, ServiceRuntime>;
  effectivePorts?: Record<string, number>;
  target: ActiveTarget;
  selectedGroupPresetName: string;
  isDesktop?: boolean;
  isMaximized?: boolean;
  onSelectTarget: (t: ActiveTarget) => void;
  onSelectServicePreset: (serviceId: string, presetId: string) => void;
  onSelectGroupPresetName: (presetName: string) => void;
  onRunTarget: () => void;
  onRestartTarget: () => void;
  onStopTarget: () => void;
  onOpenNewService: () => void;
  onOpenPalette: () => void;
  onOpenCodeSearch: (mode?: WorkspaceSearchMode) => void;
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
  effectivePorts,
  target,
  selectedGroupPresetName,
  isDesktop = false,
  isMaximized = false,
  onSelectTarget,
  onSelectServicePreset,
  onSelectGroupPresetName,
  onRunTarget,
  onRestartTarget,
  onStopTarget,
  onOpenNewService,
  onOpenPalette,
  onOpenCodeSearch,
  onInstallDemo,
  onMinimizeWindow,
  onToggleMaximizeWindow,
  onCloseWindow,
  onStartDragging,
}) => {
  const { tr } = useI18n();
  const [targetMenuOpen, setTargetMenuOpen] = useState(false);
  const [envMenuOpen, setEnvMenuOpen] = useState(false);
  const [targetSearch, setTargetSearch] = useState('');
  const [targetCursor, setTargetCursor] = useState(0);
  const targetRef = useRef<HTMLDivElement>(null);
  const envRef = useRef<HTMLDivElement>(null);
  const targetPresence = useAnimatedPresence(targetMenuOpen, 115);
  const envPresence = useAnimatedPresence(envMenuOpen, 115);

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (targetRef.current && !targetRef.current.contains(e.target as Node)) {
        setTargetMenuOpen(false);
      }
      if (envRef.current && !envRef.current.contains(e.target as Node)) {
        setEnvMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setTargetMenuOpen(false);
        setEnvMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  const isInteractiveElement = (el: EventTarget | null) => {
    // Lucide icons dispatch events from SVG/path elements inside the button.
    if (!(el instanceof Element)) return false;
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
          ? tr('启动中...', 'Starting...')
          : isStopping
            ? tr('停止中...', 'Stopping...')
            : isRunning
              ? runningPresetName
                ? tr(`已启动 (${runningPresetName})`, `Running (${runningPresetName})`)
                : tr('已启动', 'Running')
              : tr('启动', 'Start'),
        restartLabel:
          envChangedWhileRunning && activePreset
            ? tr(`切到 ${activePreset.name} 重启`, `Restart (${activePreset.name})`)
            : tr('重启', 'Restart'),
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
            ? tr('启动中...', 'Starting...')
            : stoppingCount > 0
              ? tr('停止中...', 'Stopping...')
              : allRunning
                ? tr('已全部启动', 'All Running')
                : runningCountGrp > 0
                  ? tr(`启动剩余 (${total - runningCountGrp})`, `Start Rest (${total - runningCountGrp})`)
                  : tr('启动', 'Start'),
        restartLabel: tr('重启', 'Restart'),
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
    const names = new Set<string>();
    const targetServices = activeGroup
      ? config.services.filter((s) => activeGroup.items.some((it) => it.serviceId === s.id))
      : config.services;
    for (const s of targetServices) {
      for (const p of s.presets) names.add(p.name);
    }
    return Array.from(names);
  }, [config.services, activeGroup]);

  const showEnvSelector = Boolean(
    activeService || (activeGroup && availableGroupPresetNames.length > 0)
  );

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

  const flatTargets = useMemo<ActiveTarget[]>(
    () => [
      ...filteredGroups.map((g) => ({ kind: 'group' as const, id: g.id })),
      ...filteredServices.map((s) => ({ kind: 'service' as const, id: s.id })),
    ],
    [filteredGroups, filteredServices]
  );

  useEffect(() => {
    setTargetCursor(0);
  }, [targetSearch, targetMenuOpen]);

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
      className="shrink-0 h-[50px] pl-3.5 pr-2.5 rounded-[16px] bg-[var(--surface-1)] shadow-[var(--shadow-card)] flex items-center justify-between gap-2.5 select-none relative z-30"
    >
      {/* Left: Brand & Live Running Pill */}
      <div className="flex items-center gap-2.5 shrink-0">
        <div className="w-8 h-8 shrink-0 flex items-center justify-center rounded-xl bg-[var(--surface-2)] p-1">
          <img
            src="/logo.png"
            alt="ServiceDeck"
            className="w-full h-full object-contain drop-shadow-sm"
          />
        </div>
        <div className="flex items-center gap-2">
          <span className="text-[14px] font-semibold text-[var(--text-primary)] tracking-tight">
            ServiceDeck
          </span>
          {runningCount > 0 && (
            <span className="px-2.5 py-[2px] rounded-full bg-[var(--ok-container)] text-[var(--ok-text)] text-[10.5px] font-semibold inline-flex items-center gap-1.5 tabular-nums">
              <span className="w-1.5 h-1.5 rounded-full bg-[var(--ok-text)] animate-pulse-dot" />
              {runningCount} {tr('运行中', 'Running')}
            </span>
          )}
        </div>
      </div>

      {/* Center: Fluid Pill Run Bar with Custom Popover Dropdowns */}
      <div className="flex items-center gap-1.5 bg-[var(--surface-2)] px-1.5 py-1 rounded-full min-w-0">
        {/* Custom Target Selector */}
        <div ref={targetRef} className="relative">
          <button
            type="button"
            onClick={() => {
              setTargetMenuOpen((v) => !v);
              setEnvMenuOpen(false);
              setTargetSearch('');
            }}
            className="sd-press h-7 px-3 rounded-full bg-[var(--surface-3)] hover:bg-[var(--surface-hover)] text-xs text-[var(--text-primary)] flex items-center gap-2 min-w-[165px] max-w-[240px] cursor-pointer"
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
            <ChevronDown
              className={`w-3.5 h-3.5 text-[var(--text-muted)] shrink-0 transition-transform duration-200 ${
                targetMenuOpen ? 'rotate-180' : ''
              }`}
            />
          </button>

          {targetPresence.mounted && (
            <div
              className={`${
                targetPresence.exiting ? 'sd-popover-exit' : 'sd-popover-enter'
              } absolute left-0 top-9 w-72 rounded-2xl bg-[var(--surface-2)] border border-[var(--border-subtle)] overflow-hidden py-2 z-50`}
            >
              <div className="px-2.5 pb-2 border-b border-[var(--border-subtle)]">
                <div className="flex items-center gap-1.5 px-2.5 h-8 rounded-full bg-[var(--surface-3)] border border-transparent focus-within:border-[var(--accent)] transition-colors">
                  <Search className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                  <input
                    autoFocus
                    value={targetSearch}
                    onChange={(e) => setTargetSearch(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'ArrowDown') {
                        e.preventDefault();
                        setTargetCursor((c) => (flatTargets.length ? (c + 1) % flatTargets.length : 0));
                      } else if (e.key === 'ArrowUp') {
                        e.preventDefault();
                        setTargetCursor((c) =>
                          flatTargets.length ? (c - 1 + flatTargets.length) % flatTargets.length : 0
                        );
                      } else if (e.key === 'Enter' && flatTargets[targetCursor]) {
                        e.preventDefault();
                        onSelectTarget(flatTargets[targetCursor]);
                        setTargetMenuOpen(false);
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        setTargetMenuOpen(false);
                      }
                    }}
                    placeholder="过滤服务或编排组..."
                    className="bg-transparent text-xs text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none flex-1"
                  />
                </div>
              </div>
              <div className="max-h-72 overflow-y-auto py-1 px-1.5 space-y-0.5">
                {filteredGroups.length > 0 && (
                  <>
                    <div className="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                      服务编排组
                    </div>
                    {filteredGroups.map((g, gIdx) => {
                      const sel = target?.kind === 'group' && target.id === g.id;
                      const kbdActive = targetSearch.trim().length > 0 && targetCursor === gIdx;
                      return (
                        <button
                          key={g.id}
                          type="button"
                          onMouseEnter={() => setTargetCursor(gIdx)}
                          onClick={() => {
                            onSelectTarget({ kind: 'group', id: g.id });
                            setTargetMenuOpen(false);
                          }}
                          className={`sd-press w-full px-2.5 py-1.5 rounded-xl text-xs flex items-center gap-2 text-left cursor-pointer ${
                            sel
                              ? 'bg-[var(--primary-container)] text-[var(--on-primary-container)] font-semibold'
                              : kbdActive
                                ? 'bg-[var(--surface-hover)] text-[var(--text-primary)]'
                                : 'text-[var(--text-primary)] hover:bg-[var(--surface-hover)]'
                          }`}
                        >
                          <Layers className="w-3.5 h-3.5 text-[#c77dbb] shrink-0" />
                          <span className="truncate flex-1">{g.name}</span>
                          <span className="text-[10px] text-[var(--text-muted)]">{g.items.length}项</span>
                          {sel && <Check className="w-3.5 h-3.5 text-[var(--accent)]" />}
                        </button>
                      );
                    })}
                  </>
                )}
                {filteredServices.length > 0 && (
                  <>
                    <div className="px-2.5 pt-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                      单个服务
                    </div>
                    {filteredServices.map((s, sIdx) => {
                      const flatIdx = filteredGroups.length + sIdx;
                      const sel = target?.kind === 'service' && target.id === s.id;
                      const kbdActive = targetSearch.trim().length > 0 && targetCursor === flatIdx;
                      const rt = runtimes[s.id];
                      const livePort =
                        rt?.status === 'running' || rt?.status === 'starting'
                          ? rt.detectedPort
                          : undefined;
                      const shownPort = livePort ?? effectivePorts?.[s.id] ?? s.port;
                      return (
                        <button
                          key={s.id}
                          type="button"
                          onMouseEnter={() => setTargetCursor(flatIdx)}
                          onClick={() => {
                            onSelectTarget({ kind: 'service', id: s.id });
                            setTargetMenuOpen(false);
                          }}
                          className={`sd-press w-full px-2.5 py-1.5 rounded-xl text-xs flex items-center gap-2 text-left cursor-pointer ${
                            sel
                              ? 'bg-[var(--primary-container)] text-[var(--on-primary-container)] font-semibold'
                              : kbdActive
                                ? 'bg-[var(--surface-hover)] text-[var(--text-primary)]'
                                : 'text-[var(--text-primary)] hover:bg-[var(--surface-hover)]'
                          }`}
                        >
                          <SmallStatusDot status={rt?.status} />
                          <span className="truncate flex-1">{s.name}</span>
                          {shownPort && (
                            <span
                              className={`text-[10px] font-mono ${
                                livePort ? 'text-[var(--accent-text)]' : 'text-[var(--text-muted)]'
                              }`}
                            >
                              :{shownPort}
                            </span>
                          )}
                          {sel && <Check className="w-3.5 h-3.5 text-[var(--accent)]" />}
                        </button>
                      );
                    })}
                  </>
                )}
                {filteredGroups.length === 0 && filteredServices.length === 0 && (
                  <div className="py-6 text-center text-xs text-[var(--text-muted)]">暂无可选启动项</div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Custom Environment Preset Selector (only shown when real presets exist) */}
        {showEnvSelector && (
          <div ref={envRef} className="relative">
            <button
              type="button"
              onClick={() => {
                setEnvMenuOpen((v) => !v);
                setTargetMenuOpen(false);
              }}
              title="选择配置环境"
              className="sd-press h-7 px-3 rounded-full bg-[var(--surface-3)] hover:bg-[var(--surface-hover)] text-xs flex items-center gap-1.5 cursor-pointer"
            >
              <span
                className="w-2 h-2 rounded-full shrink-0"
                style={{
                  backgroundColor: activeService
                    ? activePreset?.color || '#4ade80'
                    : '#38bdf8',
                }}
              />
              <span className="text-[var(--text-muted)] text-[11px]">环境</span>
              <span className="font-semibold text-[var(--text-primary)]">
                {activeService
                  ? activePreset?.name || '默认'
                  : selectedGroupPresetName || '各自默认'}
              </span>
              {activeService &&
                (() => {
                  const livePort =
                    targetState.isRunning || targetState.isStarting
                      ? runtimes[activeService.id]?.detectedPort
                      : undefined;
                  const shownPresetPort =
                    livePort ?? effectivePorts?.[activeService.id] ?? activePreset?.port;
                  return shownPresetPort ? (
                    <span
                      className={`text-[10.5px] font-mono ${
                        livePort ? 'text-[var(--accent-text)]' : 'text-[var(--text-muted)]'
                      }`}
                    >
                      :{shownPresetPort}
                    </span>
                  ) : null;
                })()}
              <ChevronDown
                className={`w-3.5 h-3.5 text-[var(--text-muted)] transition-transform duration-200 ${
                  envMenuOpen ? 'rotate-180' : ''
                }`}
              />
            </button>

            {envPresence.mounted && (
              <div
                className={`${
                  envPresence.exiting ? 'sd-popover-exit' : 'sd-popover-enter'
                } absolute left-0 top-9 w-64 rounded-2xl bg-[var(--surface-2)] border border-[var(--border-subtle)] overflow-hidden py-2 px-1.5 space-y-0.5 z-50`}
              >
                <div className="px-2.5 py-1 flex items-center justify-between gap-2">
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                    {activeService ? '选择启动环境预设' : '统一覆盖编排组环境'}
                  </span>
                </div>
                {activeService ? (
                  activeService.presets.length === 0 ? (
                    <div className="px-2.5 py-2.5">
                      <div className="text-xs text-[var(--text-muted)]">
                        暂无预设，可在「编辑服务」中刷新或新增环境
                      </div>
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
                          className={`sd-press w-full px-2.5 py-1.5 rounded-xl text-xs flex items-center gap-2 text-left cursor-pointer ${
                            sel
                              ? 'bg-[var(--primary-container)] text-[var(--on-primary-container)] font-semibold'
                              : 'text-[var(--text-primary)] hover:bg-[var(--surface-hover)]'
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
                                <span className="px-1.5 py-[0.5px] rounded-full bg-[var(--ok-container)] text-[var(--ok-text)] text-[9.5px] font-semibold">
                                  运行中
                                </span>
                              )}
                            </div>
                            {(p.springProfile || (p.envFiles && p.envFiles.length > 0)) && (
                              <div className="text-[10px] text-[var(--text-muted)] font-mono truncate">
                                {p.springProfile
                                  ? `profile: ${p.springProfile}`
                                  : p.envFiles?.join(', ')}
                              </div>
                            )}
                          </div>
                          {(() => {
                            const livePort = isPresetLive
                              ? runtimes[activeService.id]?.detectedPort
                              : undefined;
                            const shownPPort =
                              livePort ??
                              (sel ? effectivePorts?.[activeService.id] : undefined) ??
                              p.port;
                            return shownPPort ? (
                              <span
                                className={`text-[10px] font-mono ${
                                  livePort ? 'text-[var(--accent-text)]' : 'text-[var(--text-muted)]'
                                }`}
                              >
                                :{shownPPort}
                              </span>
                            ) : null;
                          })()}
                          {sel && <Check className="w-3.5 h-3.5 text-[var(--ok-text)]" />}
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
                      className={`sd-press w-full px-2.5 py-1.5 rounded-xl text-xs flex items-center justify-between cursor-pointer ${
                        !selectedGroupPresetName
                          ? 'bg-[var(--primary-container)] text-[var(--on-primary-container)] font-semibold'
                          : 'text-[var(--text-primary)] hover:bg-[var(--surface-hover)]'
                      }`}
                    >
                      <span>按各服务当前默认环境</span>
                      {!selectedGroupPresetName && <Check className="w-3.5 h-3.5 text-[var(--ok-text)]" />}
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
                          className={`sd-press w-full px-2.5 py-1.5 rounded-xl text-xs flex items-center justify-between cursor-pointer ${
                            sel
                              ? 'bg-[var(--primary-container)] text-[var(--on-primary-container)] font-semibold'
                              : 'text-[var(--text-primary)] hover:bg-[var(--surface-hover)]'
                          }`}
                        >
                          <span>统一使用 {name}</span>
                          {sel && <Check className="w-3.5 h-3.5 text-[var(--ok-text)]" />}
                        </button>
                      );
                    })}
                  </>
                )}
              </div>
            )}
          </div>
        )}

        <div className="h-4 w-px bg-[var(--border-subtle)] mx-0.5" />

        {/* Tactile Run / Restart / Stop Pill Buttons */}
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
          className={`sd-press h-7 px-3.5 rounded-full text-xs font-medium flex items-center gap-1.5 ${
            !target || !targetState.canStart
              ? 'bg-[var(--surface-3)] text-[var(--text-muted)] cursor-not-allowed'
              : 'sd-solid-cta bg-gradient-to-b from-[#2f7d4b] to-[#26673d] hover:from-[#379258] hover:to-[#2d7a49] text-white cursor-pointer shadow-sm shadow-black/20'
          }`}
        >
          {targetState.isStarting ? (
            <Loader2 className="w-3 h-3 animate-spin text-[var(--accent-text)]" />
          ) : targetState.isRunning ? (
            <Check className="w-3.5 h-3.5 text-[var(--ok-text)]" />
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
          className={`sd-press h-7 px-3 rounded-full text-xs flex items-center gap-1 ${
            targetState.envChangedWhileRunning
              ? 'sd-solid-cta bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white font-medium cursor-pointer'
              : 'bg-[var(--surface-3)] hover:bg-[var(--surface-hover)] disabled:opacity-35 text-[var(--text-primary)] cursor-pointer'
          }`}
        >
          <RotateCw
            className={`w-3.5 h-3.5 ${
              targetState.envChangedWhileRunning ? 'text-white' : 'text-[var(--accent-text)]'
            }`}
          />
          <span className="hidden lg:inline">{targetState.restartLabel}</span>
        </button>
        <button
          type="button"
          disabled={!target || !targetState.canStop}
          onClick={onStopTarget}
          title="停止选中项"
          className="sd-press h-7 px-3 rounded-full bg-[var(--err-container)] hover:brightness-110 disabled:opacity-30 disabled:cursor-not-allowed text-[var(--err-text)] text-xs font-medium flex items-center gap-1 cursor-pointer"
        >
          <Square className="w-2.5 h-2.5 fill-current" />
          <span className="hidden lg:inline">{tr('停止', 'Stop')}</span>
        </button>
      </div>

      {/* Right: Global Code Search, Command Palette & Utility Actions */}
      <div className="flex items-center gap-1.5 shrink-0">
        {config.services.length > 0 && (
          <button
            type="button"
            onClick={() => onOpenCodeSearch('text')}
            title={tr(
              '全局搜索代码、接口路径与文件 (Ctrl+Shift+F / 接口 Ctrl+Shift+E / 文件 Ctrl+P)',
              'Global Search: Find in Files (Ctrl+Shift+F), Endpoints (Ctrl+Shift+E), Files (Ctrl+P)'
            )}
            className="sd-press flex items-center gap-1.5 h-7 px-2.5 rounded-full bg-[var(--surface-2)] hover:bg-[var(--surface-hover)] text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            <Route className="w-3.5 h-3.5 text-[var(--accent-text)]" />
            <span className="hidden xl:inline">{tr('搜代码/接口', 'Search Code')}</span>
            <span className="kbd-cap hidden 2xl:inline">Ctrl+Shift+F</span>
          </button>
        )}

        <button
          type="button"
          onClick={onOpenPalette}
          title={tr('快速切换服务与命令 (Ctrl+K)', 'Quick Switch Services & Commands (Ctrl+K)')}
          className="sd-press hidden 2xl:flex items-center gap-1.5 h-7 px-3 rounded-full bg-[var(--surface-2)] hover:bg-[var(--surface-hover)] text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
        >
          <Search className="w-3.5 h-3.5" />
          <span>{tr('快速切换', 'Quick Switch')}</span>
          <span className="kbd-cap">Ctrl+K</span>
        </button>

        {config.services.length === 0 && (
          <button
            type="button"
            onClick={onInstallDemo}
            className="sd-press sd-solid-cta h-7 px-3 rounded-full bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer shadow-sm"
          >
            <Sparkles className="w-3.5 h-3.5" />
            <span>{tr('演示示例', 'Load Demo')}</span>
          </button>
        )}

        <button
          type="button"
          onClick={onOpenNewService}
          title={tr('选择项目目录与分组后添加服务', 'Add new service')}
          className="sd-press sd-solid-cta h-7 px-3.5 rounded-full bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white text-xs font-medium flex items-center gap-1 cursor-pointer shadow-sm"
        >
          <Plus className="w-3.5 h-3.5" />
          <span>{tr('服务', 'Service')}</span>
        </button>

        {/* Integrated Frameless Desktop Window Controls */}
        {isDesktop && (
          <>
            <div className="h-4 w-px bg-[var(--border-subtle)] mx-1" />
            <div className="flex items-center gap-1" data-no-drag="true">
              <button
                type="button"
                onClick={onMinimizeWindow}
                title="最小化"
                className="sd-press w-7 h-7 rounded-full hover:bg-[var(--surface-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] flex items-center justify-center cursor-pointer"
              >
                <Minus className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={onToggleMaximizeWindow}
                title={isMaximized ? '向下还原' : '最大化'}
                className="sd-press w-7 h-7 rounded-full hover:bg-[var(--surface-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] flex items-center justify-center cursor-pointer"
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
                className="sd-press w-7 h-7 rounded-full hover:bg-[#d93f4c] text-[var(--text-secondary)] hover:text-white flex items-center justify-center cursor-pointer"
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
