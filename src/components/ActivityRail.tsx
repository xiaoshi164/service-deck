import React, { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { Activity, FlaskConical, Network, Plug, Settings, Terminal } from 'lucide-react';
import { useI18n } from '../lib/i18n';

export type RailTab = 'console' | 'health' | 'scenarios' | 'mcp_hub';

interface ActivityRailProps {
  effectiveRailTab: RailTab;
  unhealthyServiceCount: number;
  scenarioCount: number;
  mcpHubServerCount: number;
  conflictCount: number;
  downloadingRuntimeCount: number;
  hasSettingsNotice: boolean;
  latestUpdateVersion?: string;
  onSelectConsole: () => void;
  onSelectHealth: () => void;
  onSelectScenarios: () => void;
  onSelectMcpHub: () => void;
  onOpenPorts: () => void;
  onOpenSettings: () => void;
}

export function ActivityRail({
  effectiveRailTab,
  unhealthyServiceCount,
  scenarioCount,
  mcpHubServerCount,
  conflictCount,
  downloadingRuntimeCount,
  hasSettingsNotice,
  latestUpdateVersion,
  onSelectConsole,
  onSelectHealth,
  onSelectScenarios,
  onSelectMcpHub,
  onOpenPorts,
  onOpenSettings,
}: ActivityRailProps) {
  const { tr } = useI18n();
  const groupRef = useRef<HTMLDivElement | null>(null);
  const iconRefs = useRef<Record<RailTab, HTMLSpanElement | null>>({
    console: null,
    health: null,
    scenarios: null,
    mcp_hub: null,
  });
  const [pillPos, setPillPos] = useState<{ top: number; height: number; ready: boolean }>({
    top: 0,
    height: 32,
    ready: false,
  });

  const measurePill = useCallback(() => {
    const groupEl = groupRef.current;
    const iconEl = iconRefs.current[effectiveRailTab];
    if (!groupEl || !iconEl) return;
    const groupRect = groupEl.getBoundingClientRect();
    const iconRect = iconEl.getBoundingClientRect();
    const top = iconRect.top - groupRect.top;
    const height = iconRect.height || 32;
    setPillPos((prev) =>
      prev.ready && Math.abs(prev.top - top) < 0.5 && Math.abs(prev.height - height) < 0.5
        ? prev
        : { top, height, ready: true }
    );
  }, [effectiveRailTab]);

  useLayoutEffect(() => {
    measurePill();
    const groupEl = groupRef.current;
    if (!groupEl || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => measurePill());
    ro.observe(groupEl);
    return () => ro.disconnect();
  }, [measurePill]);

  return (
    <nav
      aria-label="主工作区导航"
      className="sd-activity-rail w-[68px] shrink-0 rounded-[20px] bg-[var(--surface-1)] shadow-[var(--shadow-card)] py-3 px-1.5 flex flex-col items-center justify-between gap-2 select-none"
    >
      <div ref={groupRef} className="relative w-full flex flex-col items-center gap-2">
        <div
          aria-hidden="true"
          className="sd-rail-pill-indicator"
          style={{
            height: `${pillPos.height}px`,
            transform: `translate(-50%, ${pillPos.top}px)`,
            opacity: pillPos.ready ? 1 : 0,
          }}
        />

        <button
          type="button"
          onClick={onSelectConsole}
          title={tr('服务列表与实时控制台日志', 'Console & Live Logs')}
          className={`sd-press group relative z-[1] w-full py-1 px-0.5 rounded-2xl flex flex-col items-center gap-1 text-[10.5px] cursor-pointer ${
            effectiveRailTab === 'console'
              ? 'text-[var(--on-primary-container)] font-semibold'
              : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
          }`}
        >
          <span
            ref={(el) => {
              iconRefs.current.console = el;
            }}
            className={`w-12 h-8 rounded-full flex items-center justify-center transition-colors ${
              effectiveRailTab === 'console'
                ? ''
                : 'group-hover:bg-[var(--surface-hover)]/70'
            }`}
          >
            <Terminal
              className={`w-[18px] h-[18px] transition-transform duration-200 ${
                effectiveRailTab === 'console' ? 'scale-105 -translate-y-[0.5px]' : 'group-hover:scale-105'
              }`}
            />
          </span>
          <span>{tr('控制台', 'Console')}</span>
        </button>

        <button
          type="button"
          onClick={onSelectHealth}
          title={tr('服务健康度、就绪状态与按需 HTTP 探活', 'Service Health & Readiness')}
          className={`sd-press group relative z-[1] w-full py-1 px-0.5 rounded-2xl flex flex-col items-center gap-1 text-[10.5px] cursor-pointer ${
            effectiveRailTab === 'health'
              ? 'text-[var(--on-primary-container)] font-semibold'
              : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
          }`}
        >
          <span
            ref={(el) => {
              iconRefs.current.health = el;
            }}
            className={`w-12 h-8 rounded-full flex items-center justify-center transition-colors ${
              effectiveRailTab === 'health'
                ? ''
                : 'group-hover:bg-[var(--surface-hover)]/70'
            }`}
          >
            <Activity
              className={`w-[18px] h-[18px] transition-transform duration-200 ${
                effectiveRailTab === 'health' ? 'scale-105 -translate-y-[0.5px]' : 'group-hover:scale-105'
              }`}
            />
          </span>
          <span>{tr('健康度', 'Health')}</span>
          {unhealthyServiceCount > 0 && (
            <span className="sd-solid-cta absolute top-0.5 right-1 min-w-[16px] h-[16px] px-1 rounded-full bg-[#f87171] text-white font-mono text-[9.5px] font-semibold inline-flex items-center justify-center shadow-sm">
              {unhealthyServiceCount}
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={onSelectScenarios}
          title={tr('分组级 AI 需求驱动跨端场景测试', 'Group Scenario Testing')}
          className={`sd-press group relative z-[1] w-full py-1 px-0.5 rounded-2xl flex flex-col items-center gap-1 text-[10.5px] cursor-pointer ${
            effectiveRailTab === 'scenarios'
              ? 'text-[var(--on-primary-container)] font-semibold'
              : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
          }`}
        >
          <span
            ref={(el) => {
              iconRefs.current.scenarios = el;
            }}
            className={`w-12 h-8 rounded-full flex items-center justify-center transition-colors ${
              effectiveRailTab === 'scenarios'
                ? ''
                : 'group-hover:bg-[var(--surface-hover)]/70'
            }`}
          >
            <FlaskConical
              className={`w-[18px] h-[18px] transition-transform duration-200 ${
                effectiveRailTab === 'scenarios' ? 'scale-105 -translate-y-[0.5px]' : 'group-hover:scale-105'
              }`}
            />
          </span>
          <span>{tr('场景测试', 'Tests')}</span>
          {scenarioCount > 0 && (
            <span className="sd-solid-cta absolute top-0.5 right-1 min-w-[16px] h-[16px] px-1 rounded-full bg-[var(--accent)] text-white font-mono text-[9.5px] font-semibold inline-flex items-center justify-center shadow-sm">
              {scenarioCount}
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={onSelectMcpHub}
          title={tr('统一 MCP 管理中心（多 CLI / IDE 一键同步）', 'Unified MCP Hub (Sync to CLIs & IDEs)')}
          className={`sd-press group relative z-[1] w-full py-1 px-0.5 rounded-2xl flex flex-col items-center gap-1 text-[10.5px] cursor-pointer ${
            effectiveRailTab === 'mcp_hub'
              ? 'text-[var(--on-primary-container)] font-semibold'
              : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
          }`}
        >
          <span
            ref={(el) => {
              iconRefs.current.mcp_hub = el;
            }}
            className={`w-12 h-8 rounded-full flex items-center justify-center transition-colors ${
              effectiveRailTab === 'mcp_hub'
                ? ''
                : 'group-hover:bg-[var(--surface-hover)]/70'
            }`}
          >
            <Plug
              className={`w-[18px] h-[18px] transition-transform duration-200 ${
                effectiveRailTab === 'mcp_hub' ? 'scale-105 -translate-y-[0.5px]' : 'group-hover:scale-105'
              }`}
            />
          </span>
          <span className="whitespace-nowrap">{tr('MCP管理', 'MCP')}</span>
          {mcpHubServerCount > 0 && (
            <span className="sd-solid-cta absolute top-0.5 right-1 min-w-[16px] h-[16px] px-1 rounded-full bg-[var(--accent)] text-white font-mono text-[9.5px] font-semibold inline-flex items-center justify-center shadow-sm">
              {mcpHubServerCount}
            </span>
          )}
        </button>
      </div>

      <div className="w-full flex flex-col items-center gap-1.5 pt-2">
        <div className="w-7 h-px bg-[var(--border-subtle)] mb-1" />
        <button
          type="button"
          onClick={onOpenPorts}
          title={
            conflictCount > 0
              ? `端口管理（发现 ${conflictCount} 个冲突）`
              : tr('本机端口监听与冲突释放', 'Port Manager')
          }
          className="sd-press group relative w-full py-1 px-0.5 rounded-2xl text-[var(--text-secondary)] hover:text-[var(--text-primary)] flex flex-col items-center gap-1 text-[10.5px] cursor-pointer"
        >
          <span className="w-12 h-8 rounded-full flex items-center justify-center group-hover:bg-[var(--surface-hover)]/70 transition-colors">
            <Network className="w-[18px] h-[18px]" />
          </span>
          <span>{tr('端口', 'Ports')}</span>
          {conflictCount > 0 && (
            <span className="absolute top-0.5 right-1 min-w-[16px] h-[16px] px-1 rounded-full bg-[#f0c674] text-[#141518] font-mono font-bold text-[9.5px] inline-flex items-center justify-center shadow-sm">
              {conflictCount}
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={onOpenSettings}
          title={
            latestUpdateVersion
              ? `设置中心（发现新版本 v${latestUpdateVersion}）`
              : tr('设置中心', 'Settings')
          }
          className="sd-press group relative w-full py-1 px-0.5 rounded-2xl text-[var(--text-secondary)] hover:text-[var(--text-primary)] flex flex-col items-center gap-1 text-[10.5px] cursor-pointer"
        >
          <span className="w-12 h-8 rounded-full flex items-center justify-center group-hover:bg-[var(--surface-hover)]/70 transition-colors">
            <Settings className="w-[18px] h-[18px] transition-transform duration-300 group-hover:rotate-45" />
          </span>
          <span>{tr('设置', 'Settings')}</span>
          {hasSettingsNotice && (
            <span
              className={`absolute top-1.5 right-2.5 w-2 h-2 rounded-full ring-2 ring-[var(--surface-1)] ${
                conflictCount > 0
                  ? 'bg-[#f0c674]'
                  : downloadingRuntimeCount > 0
                    ? 'bg-[#38bdf8] animate-pulse-dot'
                    : 'bg-[var(--accent)]'
              }`}
            />
          )}
        </button>
      </div>
    </nav>
  );
}
