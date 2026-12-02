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
              <div className="h-full overflow-y-auto p-5 space-y-4">
                <div>
                  <h3 className="text-sm font-semibold text-white">界面外观与终端配色</h3>
                  <p className="text-xs text-[#8d94a3] mt-1">
                    选择适合当前光线环境的主题，日志终端 ANSI 彩色输出会自动适配文字对比度并持久化保存
                  </p>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {THEME_OPTIONS.map((opt) => {
                    const active = theme === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => onChangeTheme(opt.id)}
                        className={`p-3.5 rounded-xl border text-left transition-all cursor-pointer space-y-3 ${
                          active
                            ? 'bg-[#3574f0]/15 border-[#3574f0] ring-1 ring-[#3574f0]/50'
                            : 'bg-[#21242c] border-white/[0.08] hover:border-white/[0.2]'
                        }`}
                      >
                        {/* Mini UI Preview */}
                        <div
                          className="h-20 rounded-lg border border-black/15 overflow-hidden flex shadow-inner"
                          style={{ backgroundColor: opt.swatchBg }}
                        >
                          <div
                            className="w-14 h-full p-2 space-y-1.5 border-r border-black/10"
                            style={{ backgroundColor: opt.swatchSidebar }}
                          >
                            <div
                              className="h-2 w-8 rounded-full opacity-80"
                              style={{ backgroundColor: opt.swatchAccent }}
                            />
                            <div className="h-1.5 w-9 rounded-full bg-current opacity-20" />
                            <div className="h-1.5 w-7 rounded-full bg-current opacity-20" />
                            <div className="h-1.5 w-8 rounded-full bg-current opacity-15" />
                          </div>
                          <div className="flex-1 p-2.5 space-y-1.5">
                            <div className="flex items-center gap-1.5">
                              <span
                                className="w-2 h-2 rounded-full"
                                style={{ backgroundColor: opt.isLight ? '#15803d' : '#4ade80' }}
                              />
                              <span
                                className="h-2 w-16 rounded-full opacity-75"
                                style={{ backgroundColor: opt.isLight ? '#1a202c' : '#e6e8ee' }}
                              />
                            </div>
                            <div
                              className="h-1.5 w-4/5 rounded-full opacity-35"
                              style={{ backgroundColor: opt.isLight ? '#1d4ed8' : '#56a8f5' }}
                            />
                            <div
                              className="h-1.5 w-3/5 rounded-full opacity-30"
                              style={{ backgroundColor: opt.isLight ? '#15803d' : '#6aab73' }}
                            />
                            <div
                              className="h-1.5 w-2/3 rounded-full opacity-25"
                              style={{ backgroundColor: opt.isLight ? '#b45309' : '#e5c07b' }}
                            />
                          </div>
                        </div>

                        <div className="flex items-center justify-between gap-2">
                          <div>
                            <div className="text-xs font-semibold text-white">{opt.label}</div>
                            <div className="text-[11px] text-[#8d94a3] mt-0.5">
                              {opt.description}
                            </div>
                          </div>
                          {active && (
                            <span className="px-2 py-0.5 rounded-full bg-[#3574f0] text-white text-[10px] font-medium inline-flex items-center gap-1 shrink-0">
                              <Check className="w-3 h-3" /> 使用中
                            </span>
                          )}
                        </div>
                      </button>
                    );
                  })}
                </div>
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
