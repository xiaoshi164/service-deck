import React, { useState } from 'react';
import {
  ArrowDownToLine,
  Check,
  HardDrive,
  Network,
  Palette,
  Plug,
  Settings,
  X,
} from 'lucide-react';
import type {
  McpConfig,
  PortInfo,
  RuntimeCatalogItem,
  RuntimeDownloadTask,
  RuntimeInstall,
  RuntimeKind,
  ServiceConfig,
  UpdateCheckResult,
  UpdateDownloadTask,
} from '../../shared/types';
import { THEME_OPTIONS, type AppTheme } from '../lib/theme';
import { RuntimeManagerModal } from './RuntimeManagerModal';
import { PortManagerDrawer } from './PortManagerDrawer';
import { McpModal } from './McpModal';
import { UpdateModal } from './UpdateModal';

export type SettingsTab = 'appearance' | 'runtimes' | 'ports' | 'mcp' | 'update';

interface SettingsModalProps {
  initialTab?: SettingsTab;
  theme: AppTheme;
  onChangeTheme: (next: AppTheme) => void;
  // Runtimes
  installedRuntimes: RuntimeInstall[];
  runtimeCatalog: RuntimeCatalogItem[];
  runtimeStorageDir: string;
  runtimeDownloads: Record<string, RuntimeDownloadTask>;
  services: ServiceConfig[];
  initialRuntimeTab?: 'installed' | 'download';
  initialRuntimeKind?: RuntimeKind | 'all';
  initialRuntimeServiceId?: string | null;
  onRefreshRuntimes: () => Promise<void>;
  onBindRuntimeToService: (serviceId: string, runtime: RuntimeInstall) => Promise<void>;
  onUnbindRuntimeFromService: (serviceId: string, kind: RuntimeKind) => Promise<void>;
  // Ports
  initialFilterPort?: number;
  conflictPortCount: number;
  onPortsChanged: (ports: PortInfo[]) => void;
  // MCP
  mcpEnabled: boolean;
  onMcpConfigChanged: (cfg: McpConfig) => void;
  // Update
  currentVersion: string;
  updateCheck: UpdateCheckResult | null;
  updateTask: UpdateDownloadTask;
  onUpdateCheckResult: (res: UpdateCheckResult) => void;
  onUpdateTaskChange: (task: UpdateDownloadTask) => void;
  onClose: () => void;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  initialTab = 'appearance',
  theme,
  onChangeTheme,
  installedRuntimes,
  runtimeCatalog,
  runtimeStorageDir,
  runtimeDownloads,
  services,
  initialRuntimeTab = 'installed',
  initialRuntimeKind = 'all',
  initialRuntimeServiceId = null,
  onRefreshRuntimes,
  onBindRuntimeToService,
  onUnbindRuntimeFromService,
  initialFilterPort,
  conflictPortCount,
  onPortsChanged,
  mcpEnabled,
  onMcpConfigChanged,
  currentVersion,
  updateCheck,
  updateTask,
  onUpdateCheckResult,
  onUpdateTaskChange,
  onClose,
}) => {
  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab);

  const downloadingCount = Object.values(runtimeDownloads).filter(
    (t) => t.status === 'downloading' || t.status === 'extracting'
  ).length;

  const navItems: Array<{
    id: SettingsTab;
    label: string;
    desc: string;
    icon: React.ReactNode;
    badge?: React.ReactNode;
  }> = [
    {
      id: 'appearance',
      label: '界面主题',
      desc: '深色 / 浅色 / 护眼外观',
      icon: <Palette className="w-4 h-4 text-[#c77dbb]" />,
    },
    {
      id: 'runtimes',
      label: '运行环境',
      desc: 'JDK / Node / Maven / Gradle',
      icon: <HardDrive className="w-4 h-4 text-[#4ade80]" />,
      badge:
        downloadingCount > 0 ? (
          <span className="w-2 h-2 rounded-full bg-[#38bdf8] animate-pulse-dot" />
        ) : null,
    },
    {
      id: 'ports',
      label: '端口占用',
      desc: '端口监听与冲突释放',
      icon: <Network className="w-4 h-4 text-[#38bdf8]" />,
      badge:
        conflictPortCount > 0 ? (
          <span className="px-1.5 rounded-full bg-[#f0c674] text-[#141518] text-[10px] font-bold">
            {conflictPortCount}
          </span>
        ) : null,
    },
    {
      id: 'mcp',
      label: 'MCP 接入',
      desc: 'AI 助手直连与权限控制',
      icon: <Plug className="w-4 h-4 text-[#56a8f5]" />,
      badge: (
        <span
          className={`w-2 h-2 rounded-full ${mcpEnabled ? 'bg-[#4ade80]' : 'bg-[#555b68]'}`}
        />
      ),
    },
    {
      id: 'update',
      label: '检查更新',
      desc: `当前 v${currentVersion}`,
      icon: <ArrowDownToLine className="w-4 h-4 text-[#70b8ff]" />,
      badge: updateCheck?.hasUpdate ? (
        <span className="px-1.5 py-[1px] rounded-full bg-[#3574f0] text-white text-[9.5px] font-mono">
          NEW
        </span>
      ) : null,
    },
  ];

  return (
    <div
      className="fixed inset-0 z-50 bg-black/60 backdrop-blur-[2px] flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-5xl h-[85vh] popover-surface rounded-xl overflow-hidden flex flex-col"
      >
        {/* Top Header */}
        <div className="shrink-0 flex items-center justify-between px-4 py-3 border-b border-white/[0.08] bg-[#21242c]">
          <div className="flex items-center gap-2">
            <Settings className="w-4 h-4 text-[#56a8f5]" />
            <h2 className="text-sm font-semibold text-white">设置中心</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-md hover:bg-white/[0.08] text-[#9aa0ae] hover:text-white cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Left Nav + Right Content */}
        <div className="flex-1 flex min-h-0 overflow-hidden">
          <nav className="w-52 shrink-0 bg-[#1c1e24] border-r border-white/[0.07] p-2.5 space-y-1 overflow-y-auto">
            {navItems.map((item) => {
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveTab(item.id)}
                  className={`w-full px-2.5 py-2 rounded-lg text-left flex items-center gap-2.5 cursor-pointer transition-colors ${
                    active
                      ? 'bg-[#3574f0]/24 text-white ring-1 ring-[#3574f0]/40'
                      : 'text-[#c8cdd8] hover:bg-white/[0.05]'
                  }`}
                >
                  <div className="shrink-0">{item.icon}</div>
                  <div className="flex-1 min-w-0">
                    <div className="text-xs font-medium truncate">{item.label}</div>
                    <div className="text-[10px] text-[#7c8393] truncate">{item.desc}</div>
                  </div>
                  {item.badge}
                </button>
              );
            })}
          </nav>

          <div className="flex-1 min-w-0 min-h-0 overflow-hidden bg-[#181a1f]">
            {activeTab === 'appearance' && (
              <div className="h-full overflow-y-auto p-5 space-y-5">
                <div>
                  <h3 className="text-sm font-semibold text-white">界面外观与终端配色</h3>
                  <p className="text-xs text-[#8d94a3] mt-1">
                    精选 6 套深色与浅色主题，每套均独立调校主色调、层级阴影与日志终端 ANSI 配色，点击即时生效
                  </p>
                </div>

                {(['dark', 'light'] as const).map((grp) => {
                  const groupItems = THEME_OPTIONS.filter((o) => o.group === grp);
                  return (
                    <div key={grp} className="space-y-2.5">
                      <div className="text-[11px] font-semibold uppercase tracking-wider text-[#8d94a3]">
                        {grp === 'dark' ? '深色质感主题' : '浅色 / 护眼主题'}
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                        {groupItems.map((opt) => {
                          const active = theme === opt.id;
                          return (
                            <button
                              key={opt.id}
                              type="button"
                              onClick={() => onChangeTheme(opt.id)}
                              className={`p-3 rounded-xl border text-left transition-all cursor-pointer space-y-2.5 ${
                                active
                                  ? 'bg-[#3574f0]/15 border-[#3574f0] ring-1 ring-[#3574f0]/50'
                                  : 'bg-[#21242c] border-white/[0.08] hover:border-white/[0.22]'
                              }`}
                            >
                              {/* Realistic Mini Desktop Preview */}
                              <div
                                className="h-24 rounded-lg border border-black/15 overflow-hidden flex flex-col shadow-sm"
                                style={{ backgroundColor: opt.swatchBg }}
                              >
                                {/* Mini Titlebar */}
                                <div
                                  className="h-4 px-2 flex items-center justify-between border-b border-black/10"
                                  style={{ backgroundColor: opt.swatchSidebar }}
                                >
                                  <div className="flex items-center gap-1">
                                    <span
                                      className="w-1.5 h-1.5 rounded-full"
                                      style={{ backgroundColor: opt.swatchAccent }}
                                    />
                                    <span
                                      className="h-1 w-7 rounded-full opacity-55"
                                      style={{ backgroundColor: opt.swatchText }}
                                    />
                                  </div>
                                  <div className="flex items-center gap-1">
                                    <span
                                      className="h-1.5 w-4 rounded-full"
                                      style={{ backgroundColor: opt.swatchGreen }}
                                    />
                                    <span
                                      className="h-1.5 w-3 rounded-full"
                                      style={{ backgroundColor: opt.swatchAccent }}
                                    />
                                  </div>
                                </div>
                                {/* Mini Split Body */}
                                <div className="flex-1 flex min-h-0">
                                  <div
                                    className="w-12 p-1.5 space-y-1 border-r border-black/10"
                                    style={{ backgroundColor: opt.swatchSidebar }}
                                  >
                                    <div
                                      className="h-2 w-full rounded px-0.5 flex items-center"
                                      style={{ backgroundColor: `${opt.swatchAccent}33` }}
                                    >
                                      <span
                                        className="h-1 w-5 rounded-full"
                                        style={{ backgroundColor: opt.swatchAccent }}
                                      />
                                    </div>
                                    <div
                                      className="h-1 w-7 rounded-full opacity-30"
                                      style={{ backgroundColor: opt.swatchText }}
                                    />
                                    <div
                                      className="h-1 w-6 rounded-full opacity-20"
                                      style={{ backgroundColor: opt.swatchText }}
                                    />
                                  </div>
                                  <div className="flex-1 p-2 space-y-1.5">
                                    <div
                                      className="p-1.5 rounded border border-black/10 space-y-1"
                                      style={{ backgroundColor: opt.swatchCard }}
                                    >
                                      <div
                                        className="h-1.5 w-3/4 rounded-full opacity-80"
                                        style={{ backgroundColor: opt.swatchGreen }}
                                      />
                                      <div
                                        className="h-1.5 w-full rounded-full opacity-55"
                                        style={{ backgroundColor: opt.swatchAccent }}
                                      />
                                      <div
                                        className="h-1.5 w-2/3 rounded-full opacity-75"
                                        style={{ backgroundColor: opt.swatchYellow }}
                                      />
                                    </div>
                                  </div>
                                </div>
                              </div>

                              <div className="space-y-0.5">
                                <div className="flex items-center justify-between gap-1">
                                  <div className="flex items-center gap-1.5 min-w-0">
                                    <span
                                      className="w-2.5 h-2.5 rounded-full shrink-0"
                                      style={{ backgroundColor: opt.swatchAccent }}
                                    />
                                    <span className="text-xs font-semibold text-white truncate">
                                      {opt.label}
                                    </span>
                                  </div>
                                  {active ? (
                                    <span className="px-1.5 py-[1px] rounded-full bg-[#3574f0] text-white text-[9.5px] font-medium inline-flex items-center gap-0.5 shrink-0">
                                      <Check className="w-2.5 h-2.5" /> 使用中
                                    </span>
                                  ) : (
                                    <span className="text-[10px] font-mono text-[#7c8393] shrink-0">
                                      {opt.subtitle}
                                    </span>
                                  )}
                                </div>
                                <div className="text-[10.5px] text-[#8d94a3] leading-relaxed">
                                  {opt.description}
                                </div>
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {activeTab === 'runtimes' && (
              <RuntimeManagerModal
                embedded
                installed={installedRuntimes}
                catalog={runtimeCatalog}
                storageDir={runtimeStorageDir}
                downloadTasks={runtimeDownloads}
                services={services}
                initialTab={initialRuntimeTab}
                initialFilterKind={initialRuntimeKind}
                initialServiceId={initialRuntimeServiceId}
                onClose={onClose}
                onRefresh={onRefreshRuntimes}
                onBindToService={onBindRuntimeToService}
                onUnbindFromService={onUnbindRuntimeFromService}
              />
            )}

            {activeTab === 'ports' && (
              <PortManagerDrawer
                embedded
                services={services}
                initialFilterPort={initialFilterPort}
                onClose={onClose}
                onPortsChanged={onPortsChanged}
              />
            )}

            {activeTab === 'mcp' && (
              <McpModal
                embedded
                onClose={onClose}
                onConfigChanged={onMcpConfigChanged}
              />
            )}

            {activeTab === 'update' && (
              <UpdateModal
                embedded
                currentVersion={currentVersion}
                checkResult={updateCheck}
                task={updateTask}
                onCheckResult={onUpdateCheckResult}
                onTaskUpdate={onUpdateTaskChange}
                onClose={onClose}
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
