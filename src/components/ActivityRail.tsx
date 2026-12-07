import React from 'react';
import { FlaskConical, Network, Plug, Settings, Terminal } from 'lucide-react';
import { useI18n } from '../lib/i18n';

export type RailTab = 'console' | 'scenarios' | 'mcp_hub';

interface ActivityRailProps {
  effectiveRailTab: RailTab;
  scenarioCount: number;
  mcpHubServerCount: number;
  conflictCount: number;
  downloadingRuntimeCount: number;
  hasSettingsNotice: boolean;
  latestUpdateVersion?: string;
  onSelectConsole: () => void;
  onSelectScenarios: () => void;
  onSelectMcpHub: () => void;
  onOpenPorts: () => void;
  onOpenSettings: () => void;
}

export function ActivityRail({
  effectiveRailTab,
  scenarioCount,
  mcpHubServerCount,
  conflictCount,
  downloadingRuntimeCount,
  hasSettingsNotice,
  latestUpdateVersion,
  onSelectConsole,
  onSelectScenarios,
  onSelectMcpHub,
  onOpenPorts,
  onOpenSettings,
}: ActivityRailProps) {
  const { tr } = useI18n();

  return (
    <nav
      aria-label="主工作区导航"
      className="sd-activity-rail w-[58px] shrink-0 bg-[#12141a] border-r border-white/[0.07] py-2.5 px-1.5 flex flex-col items-center justify-between gap-2 select-none"
    >
      <div className="w-full flex flex-col items-center gap-1.5">
        <button
          type="button"
          onClick={onSelectConsole}
          title={tr('服务列表与实时控制台日志', 'Console & Live Logs')}
          className={`w-full py-2 px-1 rounded-lg border flex flex-col items-center gap-1 text-[10px] cursor-pointer transition-colors ${
            effectiveRailTab === 'console'
              ? 'bg-[#3574f0]/20 border-[#3574f0]/45 text-white font-semibold'
              : 'border-transparent text-[#9aa0ae] hover:bg-white/[0.05] hover:text-white'
          }`}
        >
          <Terminal className="w-4 h-4" />
          <span>{tr('控制台', 'Console')}</span>
        </button>

        <button
          type="button"
          onClick={onSelectScenarios}
          title={tr('分组级 AI 需求驱动跨端场景测试', 'Group Scenario Testing')}
          className={`relative w-full py-2 px-1 rounded-lg border flex flex-col items-center gap-1 text-[10px] cursor-pointer transition-colors ${
            effectiveRailTab === 'scenarios'
              ? 'bg-[#3574f0]/20 border-[#3574f0]/45 text-white font-semibold'
              : 'border-transparent text-[#9aa0ae] hover:bg-white/[0.05] hover:text-white'
          }`}
        >
          <FlaskConical className="w-4 h-4" />
          <span>{tr('场景测试', 'Tests')}</span>
          {scenarioCount > 0 && (
            <span className="absolute top-1 right-1 min-w-[15px] h-[15px] px-1 rounded-full bg-[#3574f0] text-white font-mono text-[9.5px] inline-flex items-center justify-center">
              {scenarioCount}
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={onSelectMcpHub}
          title={tr('统一 MCP 管理中心（多 CLI / IDE 一键同步）', 'Unified MCP Hub (Sync to CLIs & IDEs)')}
          className={`relative w-full py-2 px-1 rounded-lg border flex flex-col items-center gap-1 text-[10px] cursor-pointer transition-colors ${
            effectiveRailTab === 'mcp_hub'
              ? 'bg-[#3574f0]/20 border-[#3574f0]/45 text-white font-semibold'
              : 'border-transparent text-[#9aa0ae] hover:bg-white/[0.05] hover:text-white'
          }`}
        >
          <Plug className="w-4 h-4" />
          <span className="whitespace-nowrap">{tr('MCP管理', 'MCP')}</span>
          {mcpHubServerCount > 0 && (
            <span className="absolute top-1 right-1 min-w-[15px] h-[15px] px-1 rounded-full bg-[#3574f0] text-white font-mono text-[9.5px] inline-flex items-center justify-center">
              {mcpHubServerCount}
            </span>
          )}
        </button>
      </div>

      <div className="w-full flex flex-col items-center gap-1.5">
        <button
          type="button"
          onClick={onOpenPorts}
          title={
            conflictCount > 0
              ? `端口管理（发现 ${conflictCount} 个冲突）`
              : tr('本机端口监听与冲突释放', 'Port Manager')
          }
          className="relative w-full py-2 px-1 rounded-lg border border-transparent text-[#9aa0ae] hover:bg-white/[0.05] hover:text-white flex flex-col items-center gap-1 text-[10px] cursor-pointer transition-colors"
        >
          <Network className="w-4 h-4" />
          <span>{tr('端口', 'Ports')}</span>
          {conflictCount > 0 && (
            <span className="absolute top-1 right-1 min-w-[15px] h-[15px] px-1 rounded-full bg-[#f0c674] text-[#141518] font-mono font-bold text-[9.5px] inline-flex items-center justify-center">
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
          className="relative w-full py-2 px-1 rounded-lg border border-transparent text-[#9aa0ae] hover:bg-white/[0.05] hover:text-white flex flex-col items-center gap-1 text-[10px] cursor-pointer transition-colors"
        >
          <Settings className="w-4 h-4" />
          <span>{tr('设置', 'Settings')}</span>
          {hasSettingsNotice && (
            <span
              className={`absolute top-1.5 right-2 w-2 h-2 rounded-full ${
                conflictCount > 0
                  ? 'bg-[#f0c674]'
                  : downloadingRuntimeCount > 0
                    ? 'bg-[#38bdf8] animate-pulse-dot'
                    : 'bg-[#3574f0]'
              }`}
            />
          )}
        </button>
      </div>
    </nav>
  );
}
