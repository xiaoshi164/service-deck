import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowDownToLine,
  Bot,
  Check,
  Globe,
  HardDrive,
  Monitor,
  Network,
  Palette,
  Plug,
  RotateCcw,
  Settings,
  Smartphone,
  Sparkles,
  Type,
  X,
} from 'lucide-react';
import type {
  AiCliConfig,
  McpConfig,
  PortInfo,
  RuntimeCatalogItem,
  RuntimeDownloadTask,
  RuntimeInstall,
  RuntimeKind,
  ServiceConfig,
  ServiceRuntime,
  UniAppToolsStatus,
  UpdateCheckResult,
  UpdateDownloadTask,
} from '../../shared/types';
import {
  ACCENT_SEED_OPTIONS,
  DEFAULT_TYPOGRAPHY,
  THEME_OPTIONS,
  UI_SCALE_PRESETS,
  type AccentSeed,
  type AppTheme,
  type DisplayTypography,
  type MotionPreference,
} from '../lib/theme';
import { useI18n } from '../lib/i18n';
import { api } from '../lib/api';
import { M3Switch, SlidingSegmentedControl } from './FluidControls';
import { RuntimeManagerModal } from './RuntimeManagerModal';
import { PortManagerDrawer } from './PortManagerDrawer';
import { McpModal } from './McpModal';
import { AiCliSettingsPanel } from './AiCliSettingsPanel';
import { UniAppToolsSection } from './UniAppToolsSection';
import { UpdateModal } from './UpdateModal';

export type SettingsTab = 'appearance' | 'runtimes' | 'uniapp' | 'ports' | 'mcp' | 'ai_cli' | 'update';

interface SettingsModalProps {
  initialTab?: SettingsTab;
  theme: AppTheme;
  onChangeTheme: (next: AppTheme) => void;
  typography: DisplayTypography;
  onChangeTypography: (next: DisplayTypography) => void;
  motionPreference?: MotionPreference;
  onChangeMotionPreference?: (next: MotionPreference) => void;
  accentSeed?: AccentSeed;
  onChangeAccentSeed?: (next: AccentSeed) => void;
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
  runtimes?: Record<string, ServiceRuntime>;
  initialFilterPort?: number;
  conflictPortCount: number;
  onPortsChanged: (ports: PortInfo[], effectivePorts?: Record<string, number>) => void;
  // MCP
  mcpEnabled: boolean;
  onMcpConfigChanged: (cfg: McpConfig) => void;
  // AI CLI
  aiCliConfig?: AiCliConfig;
  onAiCliConfigChanged?: (cfg: AiCliConfig) => void;
  // npm Registry
  npmRegistry?: string;
  onNpmRegistryChanged?: (registry?: string) => void;
  // uni-app
  onUniAppStatusChanged?: (status: UniAppToolsStatus) => void;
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
  motionPreference = 'fluid',
  onChangeMotionPreference,
  accentSeed = 'theme',
  onChangeAccentSeed,
  installedRuntimes,
  runtimeCatalog,
  runtimeStorageDir,
  runtimeDownloads,
  services,
  runtimes,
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
  aiCliConfig,
  onAiCliConfigChanged,
  npmRegistry,
  onNpmRegistryChanged,
  onUniAppStatusChanged,
  currentVersion,
  updateCheck,
  updateTask,
  onUpdateCheckResult,
  onUpdateTaskChange,
  onClose,
}) => {
  const { locale, setLocale, isEn, tr } = useI18n();
  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab);
  const [registryDraft, setRegistryDraft] = useState(npmRegistry || '');
  const [savingRegistry, setSavingRegistry] = useState(false);
  const [registrySaved, setRegistrySaved] = useState(false);
  const navRef = useRef<HTMLElement | null>(null);
  const navBtnRefs = useRef<Partial<Record<SettingsTab, HTMLButtonElement | null>>>({});
  const [navPill, setNavPill] = useState<{ top: number; height: number; ready: boolean }>({
    top: 0,
    height: 44,
    ready: false,
  });

  const measureNavPill = useCallback(() => {
    const activeBtn = navBtnRefs.current[activeTab];
    if (!activeBtn) return;
    const top = activeBtn.offsetTop;
    const height = activeBtn.offsetHeight || 44;
    setNavPill((prev) =>
      prev.ready && prev.top === top && prev.height === height
        ? prev
        : { top, height, ready: true }
    );
  }, [activeTab]);

  useLayoutEffect(() => {
    measureNavPill();
    const navEl = navRef.current;
    if (!navEl || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => measureNavPill());
    ro.observe(navEl);
    return () => ro.disconnect();
  }, [measureNavPill]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const handleSaveNpmRegistry = async (nextVal: string) => {
    setSavingRegistry(true);
    try {
      const cleaned = nextVal.trim() || null;
      const res = await api.updateNpmRegistry(cleaned);
      setRegistryDraft(res.npmRegistry || '');
      onNpmRegistryChanged?.(res.npmRegistry || undefined);
      setRegistrySaved(true);
      setTimeout(() => setRegistrySaved(false), 1800);
    } finally {
      setSavingRegistry(false);
    }
  };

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
      label: tr('外观与语言', 'Appearance & Language'),
      desc: tr('语言 / 主题 / 字号 / 清晰度', 'Language / Themes / Fonts'),
      icon: <Palette className="w-4 h-4 text-[#c77dbb]" />,
    },
    {
      id: 'runtimes',
      label: tr('运行环境', 'Runtimes'),
      desc: 'JDK / Node / Maven / Gradle',
      icon: <HardDrive className="w-4 h-4 text-[#4ade80]" />,
      badge:
        downloadingCount > 0 ? (
          <span className="w-2 h-2 rounded-full bg-[#38bdf8] animate-pulse-dot" />
        ) : null,
    },
    {
      id: 'uniapp',
      label: tr('uni-app / 小程序', 'uni-app / MiniProgram'),
      desc: tr('独立编译内核 / 微信开发者工具', 'Standalone kernels & WeChat DevTools'),
      icon: <Smartphone className="w-4 h-4 text-[#4ade80]" />,
    },
    {
      id: 'ports',
      label: tr('端口占用', 'Ports'),
      desc: tr('端口监听与冲突释放', 'Listening ports & conflicts'),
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
      label: tr('MCP 接入', 'MCP Server'),
      desc: tr('AI 助手直连与一键配置', 'AI clients & one-click setup'),
      icon: <Plug className="w-4 h-4 text-[#56a8f5]" />,
      badge: (
        <span
          className={`w-2 h-2 rounded-full ${mcpEnabled ? 'bg-[#4ade80]' : 'bg-[#555b68]'}`}
        />
      ),
    },
    {
      id: 'ai_cli',
      label: tr('AI CLI 引擎', 'AI CLI'),
      desc: tr('场景分析与测试造数 CLI', 'CLI for scenarios & test data'),
      icon: <Bot className="w-4 h-4 text-[#a78bfa]" />,
      badge: (
        <span className="px-1.5 py-[1px] rounded bg-white/[0.07] text-[9.5px] font-mono text-[#c4b5fd]">
          {aiCliConfig?.provider || 'claude'}
        </span>
      ),
    },
    {
      id: 'update',
      label: tr('检查更新', 'Updates'),
      desc: tr(`当前 v${currentVersion}`, `Current v${currentVersion}`),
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
      data-top-modal="settings"
      className="sd-modal-backdrop fixed inset-0 z-[60] flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="sd-modal-sheet w-full max-w-5xl h-[85vh] rounded-[22px] bg-[var(--surface-1)] border border-[var(--border-subtle)] overflow-hidden flex flex-col"
      >
        {/* Top Header */}
        <div className="shrink-0 flex items-center justify-between px-5 py-3.5 border-b border-[var(--border-subtle)] bg-[var(--surface-2)]">
          <div className="flex items-center gap-2.5">
            <div className="w-7 h-7 rounded-xl bg-[var(--primary-container)] text-[var(--on-primary-container)] flex items-center justify-center">
              <Settings className="w-4 h-4" />
            </div>
            <h2 className="text-sm font-semibold text-[var(--text-primary)]">{tr('设置中心', 'Settings')}</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="sd-press w-7 h-7 rounded-full hover:bg-[var(--surface-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] flex items-center justify-center cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Left Nav + Right Content */}
        <div className="flex-1 flex min-h-0 overflow-hidden">
          <nav
            ref={navRef}
            className="relative w-54 shrink-0 bg-[var(--surface-1)] border-r border-[var(--border-subtle)] p-2.5 space-y-1 overflow-y-auto"
          >
            <div
              aria-hidden="true"
              className="sd-nav-pill-indicator"
              style={{
                height: `${navPill.height}px`,
                transform: `translateY(${navPill.top}px)`,
                opacity: navPill.ready ? 1 : 0,
              }}
            />
            {navItems.map((item) => {
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  ref={(el) => {
                    navBtnRefs.current[item.id] = el;
                  }}
                  type="button"
                  onClick={() => setActiveTab(item.id)}
                  className={`sd-press relative z-[1] w-full px-3 py-2.5 rounded-2xl text-left flex items-center gap-2.5 cursor-pointer ${
                    active
                      ? `${navPill.ready ? '' : 'bg-[var(--primary-container)] '}text-[var(--on-primary-container)] font-semibold`
                      : 'text-[var(--text-primary)] hover:bg-[var(--surface-2)]/75'
                  }`}
                >
                  <div className={`shrink-0 transition-transform duration-200 ${active ? 'scale-105' : ''}`}>
                    {item.icon}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="text-xs font-medium truncate">{item.label}</div>
                    <div className="text-[10px] text-[var(--text-muted)] truncate">{item.desc}</div>
                  </div>
                  {item.badge}
                </button>
              );
            })}
          </nav>

          <div className="flex-1 min-w-0 min-h-0 overflow-hidden bg-[var(--surface-0)]">
            <div key={activeTab} className="sd-substage-enter h-full min-h-0">
            {activeTab === 'appearance' && (
              <div className="h-full overflow-y-auto p-5 space-y-5">
                {/* Language Switcher Card */}
                <div className="p-4 rounded-[18px] bg-[var(--surface-2)] border border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5">
                    <Globe className="w-4 h-4 text-[var(--accent-text)] shrink-0" />
                    <div>
                      <div className="text-xs font-semibold text-[var(--text-primary)]">
                        {tr('界面语言 / Language', 'Language / 界面语言')}
                      </div>
                      <div className="text-[11px] text-[var(--text-secondary)]">
                        {tr(
                          '即时切换界面显示语言并自动保存，无需重启应用',
                          'Switch display language instantly with automatic persistence'
                        )}
                      </div>
                    </div>
                  </div>
                  <SlidingSegmentedControl
                    value={locale}
                    onChange={setLocale}
                    ariaLabel="界面语言"
                    buttonClassName="px-3.5 h-7 text-xs font-medium"
                    options={[
                      { value: 'zh', label: '简体中文' },
                      { value: 'en', label: 'English' },
                    ]}
                  />
                </div>

                {/* Motion Mode & Material 3 Accent Seed Row */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  {/* Motion Mode Card */}
                  <div className="p-4 rounded-[18px] bg-[var(--surface-2)] border border-[var(--border-subtle)] flex flex-col justify-between gap-3">
                    <div className="flex items-start gap-2.5">
                      <Sparkles className="w-4 h-4 text-[var(--accent-text)] shrink-0 mt-0.5" />
                      <div>
                        <div className="text-xs font-semibold text-[var(--text-primary)]">
                          {tr('灵动动效与性能模式', 'Fluid Motion & Performance')}
                        </div>
                        <div className="text-[11px] text-[var(--text-secondary)] mt-0.5 leading-relaxed">
                          {tr(
                            '默认采用轻量化 GPU 弹簧过渡；低配机或远程桌面可切至精简模式实现零耗时瞬切',
                            'GPU-friendly spring transitions by default; switch to Reduced for zero-latency low-spec rendering'
                          )}
                        </div>
                      </div>
                    </div>
                    <SlidingSegmentedControl
                      value={motionPreference}
                      onChange={(v) => onChangeMotionPreference?.(v)}
                      ariaLabel="动效模式"
                      className="self-start"
                      buttonClassName="px-3 h-7 text-xs"
                      options={[
                        { value: 'fluid', label: tr('灵动动效（默认）', 'Fluid (Default)') },
                        { value: 'reduced', label: tr('精简模式（低配推荐）', 'Reduced (Low-Spec)') },
                      ]}
                    />
                  </div>

                  {/* Material 3 Accent Seed Palette Card */}
                  <div className="p-4 rounded-[18px] bg-[var(--surface-2)] border border-[var(--border-subtle)] flex flex-col justify-between gap-3">
                    <div className="flex items-start gap-2.5">
                      <Palette className="w-4 h-4 text-[var(--accent-text)] shrink-0 mt-0.5" />
                      <div>
                        <div className="text-xs font-semibold text-[var(--text-primary)]">
                          {tr('主色调色板（Accent Seed）', 'Accent Seed Palette')}
                        </div>
                        <div className="text-[11px] text-[var(--text-secondary)] mt-0.5 leading-relaxed">
                          {tr(
                            '一键微调 6 套主题的高亮主色与导航胶囊色调，实时生效并自动保存',
                            'Tint primary highlights & active pills across all 6 themes instantly'
                          )}
                        </div>
                      </div>
                    </div>
                    <div className="flex items-center gap-2 flex-wrap">
                      {ACCENT_SEED_OPTIONS.map((opt) => {
                        const active = accentSeed === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() => onChangeAccentSeed?.(opt.id)}
                            title={isEn ? opt.labelEn : opt.label}
                            className={`sd-press px-2.5 h-7 rounded-full text-[11px] inline-flex items-center gap-1.5 cursor-pointer border ${
                              active
                                ? 'bg-[var(--primary-container)] border-[var(--accent)] text-[var(--on-primary-container)] font-semibold'
                                : 'bg-[var(--surface-3)] border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                            }`}
                          >
                            {opt.swatch ? (
                              <span
                                className="w-3 h-3 rounded-full shrink-0 ring-1 ring-black/15"
                                style={{ backgroundColor: opt.swatch }}
                              />
                            ) : (
                              <span className="w-3 h-3 rounded-full shrink-0 bg-gradient-to-tr from-[#5b7cfa] via-[#9b72f2] to-[#14b8a6]" />
                            )}
                            <span>{isEn ? opt.labelEn : opt.label}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>

                <div>
                  <h3 className="text-sm font-semibold text-white">
                    {tr('界面外观与终端配色', 'Themes & Terminal Palette')}
                  </h3>
                  <p className="text-xs text-[#8d94a3] mt-1">
                    {tr(
                      '精选 6 套深色与浅色主题，每套均独立调校主色调、层级阴影与日志终端 ANSI 配色，点击即时生效',
                      '6 curated dark and light themes with dedicated accent colors, surface elevation, and tailored ANSI log palettes'
                    )}
                  </p>
                </div>

                {(['dark', 'light'] as const).map((grp) => {
                  const groupItems = THEME_OPTIONS.filter((o) => o.group === grp);
                  return (
                    <div key={grp} className="space-y-2.5">
                      <div className="text-[11px] font-semibold uppercase tracking-wider text-[#8d94a3]">
                        {grp === 'dark'
                          ? tr('深色质感主题', 'Dark Themes')
                          : tr('浅色 / 护眼主题', 'Light & Eye-Care Themes')}
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                        {groupItems.map((opt) => {
                          const active = theme === opt.id;
                          return (
                            <button
                              key={opt.id}
                              type="button"
                              onClick={() => onChangeTheme(opt.id)}
                              className={`sd-card-fluid p-3 rounded-[18px] border text-left cursor-pointer space-y-2.5 ${
                                active
                                  ? 'bg-[var(--primary-container)] border-[var(--accent)] ring-1 ring-[var(--accent-ring)]'
                                  : 'bg-[var(--surface-2)] border-[var(--border-subtle)] hover:border-[var(--border-strong)]'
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
                                      {isEn ? opt.labelEn : opt.label}
                                    </span>
                                  </div>
                                  {active ? (
                                    <span className="px-1.5 py-[1px] rounded-full bg-[#3574f0] text-white text-[9.5px] font-medium inline-flex items-center gap-0.5 shrink-0">
                                      <Check className="w-2.5 h-2.5" /> {tr('使用中', 'Active')}
                                    </span>
                                  ) : (
                                    <span className="text-[10px] font-mono text-[#7c8393] shrink-0">
                                      {opt.subtitle}
                                    </span>
                                  )}
                                </div>
                                <div className="text-[10.5px] text-[#8d94a3] leading-relaxed">
                                  {isEn ? opt.descriptionEn : opt.description}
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
                        {tr('字体大小与屏幕清晰度', 'Font Scale & Screen Clarity')}
                      </h3>
                      <p className="text-xs text-[#8d94a3] mt-1">
                        {tr(
                          '针对 1080p / 低分辨率显示器放大界面与日志字体，调整后实时生效并自动保存',
                          'Scale UI & console fonts cleanly for 1080p / low-DPI displays with instant persistence'
                        )}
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
                        {tr('恢复默认', 'Reset')}
                      </button>
                    )}
                  </div>

                  {/* 1. Global UI Font Scale */}
                  <div className="p-3.5 rounded-xl bg-[#21242c] border border-white/[0.08] space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <div className="text-xs font-semibold text-white">
                          {tr('界面整体字号', 'Global UI Font Scale')}
                        </div>
                        <div className="text-[11px] text-[#8d94a3] mt-0.5">
                          {tr(
                            '同步缩放侧边栏、顶栏、按钮、标签与配置面板的全部文字',
                            'Scales sidebar, top bar, buttons, badges, and forms together'
                          )}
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
                              {isEn ? preset.labelEn : preset.label}{' '}
                              <span className="font-mono text-[10.5px] opacity-80">
                                {Math.round(preset.scale * 100)}%
                              </span>
                            </div>
                            <div className="text-[10px] text-[#8d94a3] mt-0.5 truncate">
                              {isEn ? preset.hintEn : preset.hint}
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
                          <div className="text-xs font-semibold text-white">
                            {tr('日志终端字号', 'Log Console Font Size')}
                          </div>
                          <div className="text-[11px] text-[#8d94a3] mt-0.5">
                            {tr('与控制台右上角 +/- 联动并永久记住', 'Synced with console +/- controls and saved')}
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
                            {tr('低分屏清晰增强（ClearType）', 'Low-DPI Clarity Boost (ClearType)')}
                          </div>
                          <div className="text-[11px] text-[#8d94a3] leading-relaxed">
                            {tr(
                              '启用原生次像素锐化、适度加粗小号文字并提高灰字对比度，解决 1080p / 普通显示器字体发虚或偏细问题。',
                              'Enables native subpixel ClearType rendering and boosts subtle text contrast for crisp reading on 1080p / low-DPI monitors.'
                            )}
                          </div>
                        </div>
                        <M3Switch
                          checked={typography.crispText}
                          onChange={(checked) =>
                            onChangeTypography({
                              ...typography,
                              crispText: checked,
                            })
                          }
                          ariaLabel={tr('低分屏清晰增强（ClearType）', 'Low-DPI Clarity Boost (ClearType)')}
                        />
                      </div>

                      {/* Quick One-Click Low-DPI Combo */}
                      <div className="flex items-center justify-between gap-2 pt-2 border-t border-white/[0.06]">
                        <span className="text-[11px] text-[#8d94a3]">
                          {tr(
                            '低分屏一键推荐（120% + 14.5px + 清晰增强）',
                            'One-click Low-DPI preset (120% + 14.5px + ClearType)'
                          )}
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
                          {tr('一键应用', 'Apply')}
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* 3. Live Typography Preview Box */}
                  <div className="p-3 rounded-xl bg-[#141518] border border-white/[0.08] space-y-2">
                    <div className="flex items-center justify-between text-[11px] text-[#8d94a3]">
                      <span>{tr('实时日志与字体清晰度预览', 'Live Log & Clarity Preview')}</span>
                      <span className="font-mono">
                        {tr('界面', 'UI')} {Math.round(typography.uiScale * 100)}% ·{' '}
                        {tr('日志', 'Log')} {typography.logFontSize}px
                        {typography.crispText ? tr(' · ClearType 增强已开', ' · ClearType On') : ''}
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
              <div className="h-full flex flex-col min-h-0">
                {/* Compact npm Registry Bar */}
                <div className="shrink-0 px-4 py-2.5 bg-[#21242c] border-b border-white/[0.08] flex flex-wrap items-center gap-2 text-xs">
                  <span className="text-[11px] font-semibold text-white shrink-0">
                    {tr('npm 镜像源:', 'npm Registry:')}
                  </span>
                  <div className="flex items-center gap-1 shrink-0">
                    {[
                      { label: tr('系统默认', 'Default'), url: '' },
                      { label: 'npmmirror (国内加速)', url: 'https://registry.npmmirror.com' },
                      { label: 'npmjs 官方', url: 'https://registry.npmjs.org' },
                    ].map((preset) => {
                      const active = (registryDraft.trim() || '') === preset.url;
                      return (
                        <button
                          key={preset.label}
                          type="button"
                          disabled={savingRegistry}
                          onClick={() => {
                            setRegistryDraft(preset.url);
                            void handleSaveNpmRegistry(preset.url);
                          }}
                          className={`px-2 h-6 rounded text-[11px] border cursor-pointer transition-colors ${
                            active
                              ? 'bg-[#3574f0]/25 border-[#3574f0] text-white'
                              : 'bg-[#16181d] border-white/[0.08] text-[#9aa0ae] hover:text-white'
                          }`}
                        >
                          {preset.label}
                        </button>
                      );
                    })}
                  </div>
                  <input
                    value={registryDraft}
                    onChange={(e) => setRegistryDraft(e.target.value)}
                    placeholder="自定义 Registry URL（安装依赖时通过 npm_config_registry 注入）"
                    className="flex-1 min-w-[180px] h-6 px-2 rounded bg-[#141518] border border-white/[0.09] focus:border-[#3574f0] text-[11px] font-mono text-white outline-none"
                  />
                  <button
                    type="button"
                    disabled={savingRegistry}
                    onClick={() => void handleSaveNpmRegistry(registryDraft)}
                    className="px-2.5 h-6 rounded bg-[#3574f0] hover:bg-[#4682f5] disabled:opacity-50 text-white text-[11px] font-medium cursor-pointer shrink-0"
                  >
                    {registrySaved ? tr('已保存', 'Saved') : tr('保存', 'Save')}
                  </button>
                </div>
                <div className="flex-1 min-h-0">
                  <RuntimeManagerModal
                    embedded
                    installed={installedRuntimes}
                    catalog={runtimeCatalog}
                    storageDir={runtimeStorageDir}
                    downloadTasks={runtimeDownloads}
                    initialTab={initialRuntimeTab}
                    initialFilterKind={initialRuntimeKind}
                    onClose={onClose}
                    onRefresh={onRefreshRuntimes}
                  />
                </div>
              </div>
            )}

            {activeTab === 'uniapp' && (
              <UniAppToolsSection onStatusChanged={onUniAppStatusChanged} />
            )}

            {activeTab === 'ports' && (
              <PortManagerDrawer
                embedded
                services={services}
                runtimes={runtimes}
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

            {activeTab === 'ai_cli' && (
              <AiCliSettingsPanel onConfigChanged={onAiCliConfigChanged} />
            )}

            {activeTab === 'update' && (
              <UpdateModal
                embedded
                currentVersion={currentVersion}
                checkResult={updateCheck}
                task={updateTask}
                runningServiceCount={
                  Object.values(runtimes || {}).filter(
                    (rt) => rt.status === 'running' || rt.status === 'starting'
                  ).length
                }
                onCheckResult={onUpdateCheckResult}
                onTaskUpdate={onUpdateTaskChange}
                onClose={onClose}
              />
            )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
