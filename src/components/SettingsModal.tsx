import React, { useState } from 'react';
import {
  ArrowDownToLine,
  Check,
  HardDrive,
  Monitor,
  Network,
  Palette,
  Plug,
  RotateCcw,
  Settings,
  Type,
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
import {
  DEFAULT_TYPOGRAPHY,
  THEME_OPTIONS,
  UI_SCALE_PRESETS,
  type AppTheme,
  type DisplayTypography,
} from '../lib/theme';
import { RuntimeManagerModal } from './RuntimeManagerModal';
import { PortManagerDrawer } from './PortManagerDrawer';
import { McpModal } from './McpModal';
import { UpdateModal } from './UpdateModal';

export type SettingsTab = 'appearance' | 'runtimes' | 'ports' | 'mcp' | 'update';

interface SettingsModalProps {
  initialTab?: SettingsTab;
  theme: AppTheme;
  onChangeTheme: (next: AppTheme) => void;
  typography: DisplayTypography;
  onChangeTypography: (next: DisplayTypography) => void;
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
  typography,
  onChangeTypography,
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
      desc: '配色 / 字号缩放 / 清晰度',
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

                {/* Typography & Low-DPI Screen Clarity Controls */}
                <div className="pt-2 border-t border-white/[0.08] space-y-4">
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <h3 className="text-sm font-semibold text-white flex items-center gap-1.5">
                        <Type className="w-4 h-4 text-[#56a8f5]" />
                        字体大小与屏幕清晰度
                      </h3>
                      <p className="text-xs text-[#8d94a3] mt-1">
                        针对 1080p / 低分辨率显示器放大界面与日志字体，调整后实时生效并自动保存
                      </p>
                    </div>
                    {(typography.uiScale !== DEFAULT_TYPOGRAPHY.uiScale ||
                      typography.logFontSize !== DEFAULT_TYPOGRAPHY.logFontSize ||
                      typography.crispText !== DEFAULT_TYPOGRAPHY.crispText) && (
                      <button
                        type="button"
                        onClick={() => onChangeTypography({ ...DEFAULT_TYPOGRAPHY })}
                        className="h-7 px-2.5 rounded-lg bg-[#21242c] hover:bg-[#2c303b] border border-white/[0.08] text-xs text-[#c8cdd8] flex items-center gap-1 cursor-pointer shrink-0"
                      >
                        <RotateCcw className="w-3 h-3" />
                        恢复默认
                      </button>
                    )}
                  </div>

                  {/* 1. Global UI Font Scale */}
                  <div className="p-3.5 rounded-xl bg-[#21242c] border border-white/[0.08] space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <div className="text-xs font-semibold text-white">界面整体字号</div>
                        <div className="text-[11px] text-[#8d94a3] mt-0.5">
                          同步缩放侧边栏、顶栏、按钮、标签与配置面板的全部文字
                        </div>
                      </div>
                      <span className="px-2 py-0.5 rounded-md bg-[#3574f0]/20 border border-[#3574f0]/40 text-[#70b8ff] text-xs font-mono font-semibold shrink-0">
                        {Math.round(typography.uiScale * 100)}%
                      </span>
                    </div>

                    <div className="grid grid-cols-5 gap-2">
                      {UI_SCALE_PRESETS.map((preset) => {
                        const active = Math.abs(typography.uiScale - preset.scale) < 0.025;
                        return (
                          <button
                            key={preset.scale}
                            type="button"
                            onClick={() =>
                              onChangeTypography({ ...typography, uiScale: preset.scale })
                            }
                            className={`px-2 py-2 rounded-lg border text-center cursor-pointer transition-all ${
                              active
                                ? 'bg-[#3574f0]/20 border-[#3574f0] ring-1 ring-[#3574f0]/40'
                                : 'bg-[#181a1f] border-white/[0.08] hover:border-white/[0.22]'
                            }`}
                          >
                            <div className="text-xs font-semibold text-white">
                              {preset.label}{' '}
                              <span className="font-mono text-[10.5px] opacity-80">
                                {Math.round(preset.scale * 100)}%
                              </span>
                            </div>
                            <div className="text-[10px] text-[#8d94a3] mt-0.5 truncate">
                              {preset.hint}
                            </div>
                          </button>
                        );
                      })}
                    </div>

                    <div className="flex items-center gap-3 pt-0.5">
                      <span className="text-[11px] font-mono text-[#7c8393] w-9">90%</span>
                      <input
                        type="range"
                        min={0.9}
                        max={1.5}
                        step={0.05}
                        value={typography.uiScale}
                        onChange={(e) =>
                          onChangeTypography({
                            ...typography,
                            uiScale: Number(e.target.value),
                          })
                        }
                        className="flex-1 accent-[#3574f0] cursor-pointer"
                      />
                      <span className="text-[11px] font-mono text-[#7c8393] w-10 text-right">
                        150%
                      </span>
                    </div>
                  </div>

                  {/* 2. Log Console Font Size + Low-DPI Crispness */}
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <div className="p-3.5 rounded-xl bg-[#21242c] border border-white/[0.08] space-y-3">
                      <div className="flex items-center justify-between gap-2">
                        <div>
                          <div className="text-xs font-semibold text-white">日志终端字号</div>
                          <div className="text-[11px] text-[#8d94a3] mt-0.5">
                            与控制台右上角 +/- 联动并永久记住
                          </div>
                        </div>
                        <span className="px-2 py-0.5 rounded-md bg-[#3574f0]/20 border border-[#3574f0]/40 text-[#70b8ff] text-xs font-mono font-semibold shrink-0">
                          {typography.logFontSize}px
                        </span>
                      </div>

                      <div className="flex items-center gap-1.5 flex-wrap">
                        {[12, 13, 14, 16, 18].map((sz) => {
                          const active = Math.abs(typography.logFontSize - sz) < 0.25;
                          return (
                            <button
                              key={sz}
                              type="button"
                              onClick={() =>
                                onChangeTypography({ ...typography, logFontSize: sz })
                              }
                              className={`h-7 px-2.5 rounded-md border text-xs font-mono cursor-pointer transition-colors ${
                                active
                                  ? 'bg-[#3574f0] border-[#3574f0] text-white font-semibold'
                                  : 'bg-[#181a1f] border-white/[0.08] text-[#c8cdd8] hover:border-white/[0.22]'
                              }`}
                            >
                              {sz}px
                            </button>
                          );
                        })}
                      </div>

                      <div className="flex items-center gap-2.5">
                        <span className="text-[11px] font-mono text-[#7c8393]">11px</span>
                        <input
                          type="range"
                          min={11}
                          max={20}
                          step={0.5}
                          value={typography.logFontSize}
                          onChange={(e) =>
                            onChangeTypography({
                              ...typography,
                              logFontSize: Number(e.target.value),
                            })
                          }
                          className="flex-1 accent-[#3574f0] cursor-pointer"
                        />
                        <span className="text-[11px] font-mono text-[#7c8393]">20px</span>
                      </div>
                    </div>

                    <div className="p-3.5 rounded-xl bg-[#21242c] border border-white/[0.08] flex flex-col justify-between gap-3">
                      <div className="flex items-start justify-between gap-3">
                        <div className="space-y-1">
                          <div className="text-xs font-semibold text-white flex items-center gap-1.5">
                            <Monitor className="w-3.5 h-3.5 text-[#4ade80]" />
                            低分屏清晰增强（ClearType）
                          </div>
                          <div className="text-[11px] text-[#8d94a3] leading-relaxed">
                            启用原生次像素锐化、适度加粗小号文字并提高灰字对比度，解决 1080p / 普通显示器字体发虚或偏细问题。
                          </div>
                        </div>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={typography.crispText}
                          onClick={() =>
                            onChangeTypography({
                              ...typography,
                              crispText: !typography.crispText,
                            })
                          }
                          className={`relative w-10 h-5.5 rounded-full transition-colors cursor-pointer shrink-0 border ${
                            typography.crispText
                              ? 'bg-[#3574f0] border-[#3574f0]'
                              : 'bg-[#16181d] border-white/[0.14]'
                          }`}
                        >
                          <span
                            className={`block w-4 h-4 rounded-full bg-white shadow transition-transform ${
                              typography.crispText ? 'translate-x-5' : 'translate-x-0.5'
                            }`}
                          />
                        </button>
                      </div>

                      {/* Quick One-Click Low-DPI Combo */}
                      <div className="flex items-center justify-between gap-2 pt-2 border-t border-white/[0.06]">
                        <span className="text-[11px] text-[#8d94a3]">
                          低分屏一键推荐（120% + 14.5px + 清晰增强）
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            onChangeTypography({
                              uiScale: 1.2,
                              logFontSize: 14.5,
                              crispText: true,
                            })
                          }
                          className="h-6 px-2.5 rounded-md bg-[#181a1f] hover:bg-[#2c303b] border border-white/[0.1] text-[11px] text-[#70b8ff] font-medium cursor-pointer shrink-0"
                        >
                          一键应用
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* 3. Live Typography Preview Box */}
                  <div className="p-3 rounded-xl bg-[#141518] border border-white/[0.08] space-y-2">
                    <div className="flex items-center justify-between text-[11px] text-[#8d94a3]">
                      <span>实时日志与字体清晰度预览</span>
                      <span className="font-mono">
                        界面 {Math.round(typography.uiScale * 100)}% · 日志 {typography.logFontSize}px
                        {typography.crispText ? ' · ClearType 增强已开' : ''}
                      </span>
                    </div>
                    <div
                      className="font-mono-log rounded-lg p-2.5 bg-[#101216] border border-white/[0.06] space-y-1 overflow-x-auto"
                      style={{
                        fontSize: `${typography.logFontSize}px`,
                        lineHeight: `${Math.round(typography.logFontSize * 1.6)}px`,
                      }}
                    >
                      <div className="whitespace-nowrap">
                        <span className="text-[#7c8393]">21:25:01.214</span>{' '}
                        <span className="text-[#4ade80] font-semibold">INFO</span>{' '}
                        <span className="text-[#c084fc]">24910</span> --- [order-service]{' '}
                        <span className="text-[#22d3ee]">OrderApplication</span> : Started on port{' '}
                        <span className="text-white font-semibold">18080</span> (profile: dev)
                      </div>
                      <div className="whitespace-nowrap">
                        <span className="text-[#7c8393]">21:25:02.088</span>{' '}
                        <span className="text-[#fbbf24] font-semibold">WARN</span>{' '}
                        <span className="text-[#c084fc]">24910</span> --- [order-service]{' '}
                        <span className="text-[#22d3ee]">HikariPool-1</span> : 连接池初始化完成，低分屏下中文与等宽字符均清晰锐利
                      </div>
                    </div>
                  </div>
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
