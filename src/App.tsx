import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Coffee,
  Copy,
  Cpu,
  Download,
  ExternalLink,
  FileCode2,
  FlaskConical,
  FolderOpen,
  HardDrive,
  Hexagon,
  Layers,
  Loader2,
  Network,
  Pencil,
  Play,
  Plug,
  Plus,
  RotateCw,
  Settings,
  SlidersHorizontal,
  Sparkles,
  Square,
  Terminal,
  Wifi,
  WifiOff,
  Zap,
} from 'lucide-react';
import type {
  AppConfig,
  ConfigLoadWarning,
  DetectedAiCli,
  GroupScenario,
  GroupScenarioParamItem,
  GroupScenarioRunRecord,
  LogEntry,
  PortInfo,
  RuntimeCatalogItem,
  RuntimeDownloadTask,
  RuntimeInstall,
  RuntimeKind,
  ServiceConfig,
  ServiceDependencyStatus,
  ServiceGroup,
  ServiceRuntime,
  UpdateCheckResult,
  UpdateDownloadTask,
  WsServerMessage,
} from '../shared/types';
import { api } from './lib/api';
import { diagnoseLatestFailure, formatStartupDuration } from './lib/errorDiagnosis';
import { useI18n } from './lib/i18n';
import {
  applyTheme,
  applyTypography,
  getSavedTheme,
  getSavedTypography,
  type AppTheme,
  type DisplayTypography,
} from './lib/theme';
import { TopRunBar, type ActiveTarget } from './components/TopRunBar';
import { ServicesSidebar } from './components/ServicesSidebar';
import { LogConsole } from './components/LogConsole';
import { ServiceFilesPanel } from './components/ServiceFilesPanel';
import { GroupScenariosPanel } from './components/GroupScenariosPanel';
import { McpHubPanel } from './components/McpHubPanel';
import { GroupConfigPanel } from './components/GroupConfigPanel';
import { AddServiceQuickModal, type AddServicePrefill } from './components/AddServiceQuickModal';
import { ServiceEditorModal } from './components/ServiceEditorModal';
import { GroupEditorModal } from './components/GroupEditorModal';
import { CommandPalette } from './components/CommandPalette';
import { SettingsModal, type SettingsTab } from './components/SettingsModal';

function formatUptime(startedAt?: number, nowMs = Date.now()): string {
  if (!startedAt) return '';
  const sec = Math.max(0, Math.floor((nowMs - startedAt) / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

export function App() {
  const { tr } = useI18n();
  const [config, setConfig] = useState<AppConfig>({
    version: 1,
    services: [],
    envGroups: [],
    groups: [],
    globalPresetNames: ['dev', 'test', 'prod'],
    recentScanPaths: [],
    customRuntimes: [],
  });
  const [runtimes, setRuntimes] = useState<Record<string, ServiceRuntime>>({});
  const [logsByService, setLogsByService] = useState<Record<string, LogEntry[]>>({});
  const [groupScenarioRunsByGroup, setGroupScenarioRunsByGroup] = useState<
    Record<string, GroupScenarioRunRecord[]>
  >({});
  const [ports, setPorts] = useState<PortInfo[]>([]);
  const [effectivePorts, setEffectivePorts] = useState<Record<string, number>>({});
  const refreshPorts = useCallback(() => {
    void api
      .listPorts()
      .then((r) => {
        setPorts(r.ports);
        if (r.effectivePorts) setEffectivePorts(r.effectivePorts);
      })
      .catch(() => {});
  }, []);
  const [installedRuntimes, setInstalledRuntimes] = useState<RuntimeInstall[]>([]);
  const [runtimeCatalog, setRuntimeCatalog] = useState<RuntimeCatalogItem[]>([]);
  const [runtimeStorageDir, setRuntimeStorageDir] = useState('');
  const [runtimeDownloads, setRuntimeDownloads] = useState<Record<string, RuntimeDownloadTask>>({});
  const [wsConnected, setWsConnected] = useState(false);

  const [target, setTarget] = useState<ActiveTarget>(null);
  const [activeTab, setActiveTab] = useState<'console' | 'scenarios' | 'mcp_hub'>('console');
  const [groupTab, setGroupTab] = useState<'console' | 'config'>('console');
  const [serviceTab, setServiceTab] = useState<'console' | 'files'>('console');
  const [selectedGroupPresetName, setSelectedGroupPresetName] = useState('');
  const [sidebarWidth, setSidebarWidth] = useState(282);
  const [nowTick, setNowTick] = useState(Date.now());
  const [toast, setToast] = useState<{ msg: string; isError?: boolean } | null>(null);
  const [detectedAiClis, setDetectedAiClis] = useState<DetectedAiCli[]>([]);
  const [configWarning, setConfigWarning] = useState<ConfigLoadWarning | null>(null);
  const [resettingConfig, setResettingConfig] = useState(false);
  const [theme, setTheme] = useState<AppTheme>(() => getSavedTheme());
  const [typography, setTypography] = useState<DisplayTypography>(() => getSavedTypography());
  const [isDesktop, setIsDesktop] = useState(false);
  const [isMaximized, setIsMaximized] = useState(false);

  // Modals & Drawers
  const [addQuickModal, setAddQuickModal] = useState<{
    open: boolean;
    defaultGroupId?: string | null;
  }>({ open: false });
  const [serviceModal, setServiceModal] = useState<{
    open: boolean;
    editing?: ServiceConfig | null;
    prefill?: AddServicePrefill | null;
    defaultGroupId?: string | null;
  }>({ open: false });
  const [groupModal, setGroupModal] = useState<{ open: boolean; editing?: ServiceGroup | null }>({ open: false });
  const [settingsModal, setSettingsModal] = useState<{
    open: boolean;
    tab: SettingsTab;
    runtimeTab?: 'installed' | 'download';
    runtimeKind?: RuntimeKind | 'all';
    runtimeServiceId?: string | null;
    filterPort?: number;
  }>({ open: false, tab: 'appearance' });
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [appVersion, setAppVersion] = useState('2.3.0');
  const [updateCheck, setUpdateCheck] = useState<UpdateCheckResult | null>(null);
  const [depStatusByService, setDepStatusByService] = useState<
    Record<string, ServiceDependencyStatus>
  >({});
  const [updateTask, setUpdateTask] = useState<UpdateDownloadTask>({
    status: 'idle',
    downloadedBytes: 0,
    totalBytes: 0,
    percent: 0,
    message: '',
  });

  const showToast = useCallback((msg: string, isError = false) => {
    setToast({ msg, isError });
    setTimeout(
      () => setToast((cur) => (cur?.msg === msg ? null : cur)),
      isError ? 5200 : 2800
    );
  }, []);

  // Global Ctrl+K Command Palette shortcut
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Load initial state
  const loadBootstrap = useCallback(async () => {
    try {
      const data = await api.bootstrap();
      setConfig(data.config);
      setRuntimes(data.runtimes);
      setConfigWarning(data.configWarning ?? null);
      setTarget((prev) => {
        if (prev) return prev;
        if (data.config.groups.length > 0) return { kind: 'group', id: data.config.groups[0].id };
        if (data.config.services.length > 0)
          return { kind: 'service', id: data.config.services[0].id };
        return null;
      });
    } catch (err: unknown) {
      showToast(`加载配置失败: ${err instanceof Error ? err.message : String(err)}`, true);
    }
  }, [showToast]);

  const handleResetCorruptedConfig = async () => {
    if (
      !window.confirm(
        '确定先备份损坏的 config.json，然后重置为全新的空白配置吗？（原损坏文件会被保留备份）'
      )
    ) {
      return;
    }
    setResettingConfig(true);
    try {
      const res = await api.resetCorruptedConfig();
      setConfig(res.config);
      setRuntimes(res.runtimes);
      setConfigWarning(null);
      setTarget(null);
      showToast(
        res.backupPath
          ? `已备份原文件至 ${res.backupPath} 并重置配置`
          : '已重置为空白配置'
      );
    } catch (err: unknown) {
      showToast(`重置失败: ${err instanceof Error ? err.message : String(err)}`, true);
    } finally {
      setResettingConfig(false);
    }
  };

  const loadRuntimes = useCallback(async () => {
    try {
      const res = await api.listRuntimes();
      setInstalledRuntimes(res.installed);
      setRuntimeCatalog(res.catalog);
      setRuntimeStorageDir(res.storageDir);
      const taskMap: Record<string, RuntimeDownloadTask> = {};
      for (const t of res.activeTasks) taskMap[t.taskId] = t;
      setRuntimeDownloads(taskMap);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  useEffect(() => {
    applyTypography(typography);
  }, [typography]);

  useEffect(() => {
    void loadBootstrap();
    void loadRuntimes();
    void api
      .getAiCliStatus()
      .then((res) => setDetectedAiClis(res.detected || []))
      .catch(() => {});
    refreshPorts();
    void api
      .getWindowState()
      .then((ws) => {
        setIsDesktop(ws.isDesktop);
        setIsMaximized(ws.isMaximized);
      })
      .catch(() => {});
    void api
      .getUpdateStatus()
      .then((s) => {
        setAppVersion(s.currentVersion);
        if (s.check) setUpdateCheck(s.check);
        if (s.task) setUpdateTask(s.task);
      })
      .catch(() => {});
    const updateTimer = setTimeout(() => {
      void api
        .checkForUpdates(false)
        .then((res) => {
          setAppVersion(res.currentVersion);
          setUpdateCheck(res);
        })
        .catch(() => {});
    }, 2000);
    return () => clearTimeout(updateTimer);
  }, [loadBootstrap, loadRuntimes]);

  // Live uptime tick every second when any service is running
  useEffect(() => {
    const anyRunning = Object.values(runtimes).some(
      (r) => r.status === 'running' || r.status === 'starting'
    );
    if (!anyRunning) return;
    const t = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(t);
  }, [runtimes]);

  // WebSocket live log & status subscription
  useEffect(() => {
    let ws: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;
    let hadDisconnect = false;

    const connect = () => {
      if (disposed) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(`${proto}//${window.location.host}/ws`);

      ws.onopen = () => {
        setWsConnected(true);
        if (hadDisconnect) {
          hadDisconnect = false;
          void loadBootstrap();
        }
      };
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data) as WsServerMessage;
          if (msg.type === 'snapshot') {
            setRuntimes(msg.runtimes);
          } else if (msg.type === 'status') {
            setRuntimes((prev) => {
              const prevStatus = prev[msg.runtime.serviceId]?.status;
              if (
                prevStatus !== msg.runtime.status &&
                (msg.runtime.status === 'running' ||
                  msg.runtime.status === 'stopped' ||
                  msg.runtime.status === 'error')
              ) {
                setTimeout(() => refreshPorts(), 500);
              }
              return { ...prev, [msg.runtime.serviceId]: msg.runtime };
            });
          } else if (msg.type === 'logs') {
            setLogsByService((prev) => {
              const cur = prev[msg.serviceId] || [];
              const merged = [...cur, ...msg.entries];
              return {
                ...prev,
                [msg.serviceId]: merged.length > 10000 ? merged.slice(-10000) : merged,
              };
            });
          } else if (msg.type === 'logs_cleared') {
            setLogsByService((prev) => ({ ...prev, [msg.serviceId]: [] }));
          } else if (msg.type === 'config_updated') {
            setConfig(msg.config);
            setTimeout(() => refreshPorts(), 250);
          } else if (msg.type === 'runtime_download') {
            setRuntimeDownloads((prev) => ({ ...prev, [msg.task.taskId]: msg.task }));
            if (msg.task.status === 'completed') {
              void loadRuntimes();
              showToast(msg.task.message);
            } else if (msg.task.status === 'error') {
              showToast(`环境下载失败: ${msg.task.message}`);
            }
          } else if (msg.type === 'app_update') {
            setUpdateTask(msg.task);
            if (msg.task.status === 'ready') {
              showToast(msg.task.message);
            } else if (msg.task.status === 'error') {
              showToast(msg.task.message, true);
            }
          } else if (msg.type === 'group_scenario_run') {
            const incoming = msg.run;
            setGroupScenarioRunsByGroup((prev) => {
              const cur = prev[incoming.groupId] || [];
              const exists = cur.some((r) => r.runId === incoming.runId);
              const next = exists
                ? cur.map((r) => (r.runId === incoming.runId ? incoming : r))
                : [incoming, ...cur].slice(0, 20);
              return { ...prev, [incoming.groupId]: next };
            });
          }
        } catch {
          // ignore malformed frames
        }
      };

      ws.onclose = () => {
        setWsConnected(false);
        hadDisconnect = true;
        if (!disposed) {
          reconnectTimer = setTimeout(connect, 1500);
        }
      };
    };

    connect();
    return () => {
      disposed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      ws?.close();
    };
  }, [loadBootstrap, loadRuntimes, showToast]);

  // Fetch initial scrollback when selecting a service or group
  const fetchedIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!target) return;
    if (target.kind === 'service') {
      if (!fetchedIdsRef.current.has(target.id)) {
        fetchedIdsRef.current.add(target.id);
        void api.getLogs(target.id).then((res) => {
          setLogsByService((prev) => ({ ...prev, [target.id]: res.entries }));
        });
      }
    } else if (target.kind === 'group') {
      const grp = config.groups.find((g) => g.id === target.id);
      if (grp) {
        setSelectedGroupPresetName(grp.defaultPresetName || '');
        void api
          .listGroupScenarioRuns(grp.id)
          .then((res) => {
            setGroupScenarioRunsByGroup((prev) => ({ ...prev, [grp.id]: res.runs }));
          })
          .catch(() => {});
        for (const it of grp.items) {
          if (!fetchedIdsRef.current.has(it.serviceId)) {
            fetchedIdsRef.current.add(it.serviceId);
            void api.getLogs(it.serviceId).then((res) => {
              setLogsByService((prev) => ({ ...prev, [it.serviceId]: res.entries }));
            });
          }
        }
      }
    }
  }, [target, config.groups]);

  // Resizable sidebar drag handler
  const startResizingSidebar = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = sidebarWidth;
    const onMove = (ev: MouseEvent) => {
      setSidebarWidth(Math.min(460, Math.max(210, startW + ev.clientX - startX)));
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const serviceNameMap = useMemo(
    () => new Map(config.services.map((s) => [s.id, s])),
    [config.services]
  );

  const activeService =
    target?.kind === 'service' ? serviceNameMap.get(target.id) : undefined;
  const activeGroup =
    target?.kind === 'group' ? config.groups.find((g) => g.id === target.id) : undefined;

  const activeScenarioGroup = useMemo(() => {
    if (target?.kind === 'group') {
      return config.groups.find((g) => g.id === target.id) || config.groups[0] || null;
    }
    if (target?.kind === 'service') {
      const owning = config.groups.find((g) =>
        g.items.some((it) => it.serviceId === target.id)
      );
      return owning || config.groups[0] || null;
    }
    return config.groups[0] || null;
  }, [target, config.groups]);

  useEffect(() => {
    if (!activeScenarioGroup) return;
    void api
      .listGroupScenarioRuns(activeScenarioGroup.id)
      .then((res) => {
        setGroupScenarioRunsByGroup((prev) => ({
          ...prev,
          [activeScenarioGroup.id]: res.runs,
        }));
      })
      .catch(() => {});
  }, [activeScenarioGroup?.id]);

  const conflictByServiceId = useMemo(() => {
    const map = new Map<string, PortInfo>();
    for (const s of config.services) {
      const rt = runtimes[s.id];
      if (rt?.status === 'running' || rt?.status === 'starting') continue;
      const hit = ports.find((p) => p.matchedServiceIds.includes(s.id));
      if (hit) map.set(s.id, hit);
    }
    return map;
  }, [config.services, runtimes, ports]);

  const globalSummary = useMemo(() => {
    let running = 0;
    let errors = 0;
    let warns = 0;
    for (const r of Object.values(runtimes)) {
      if (r.status === 'running' || r.status === 'starting') running++;
      errors += r.errorCount || 0;
      warns += r.warnCount || 0;
    }
    return { running, errors, warns };
  }, [runtimes]);

  // Actions
  const handleSelectServicePreset = async (serviceId: string, presetId: string) => {
    try {
      const updated = await api.updateService(serviceId, {
        activePresetId: (presetId || null) as unknown as string | undefined,
      });
      setConfig((prev) => ({
        ...prev,
        services: prev.services.map((s) => (s.id === updated.id ? updated : s)),
      }));
      refreshPorts();
    } catch (err: unknown) {
      showToast(`切换环境保存失败: ${err instanceof Error ? err.message : String(err)}`, true);
    }
  };

  const handleDeleteService = (svc: ServiceConfig) => {
    if (window.confirm(`确定删除服务「${svc.name}」吗？`)) {
      void api
        .deleteService(svc.id)
        .then(() => {
          setConfig((prev) => ({
            ...prev,
            services: prev.services.filter((s) => s.id !== svc.id),
            groups: prev.groups.map((g) => ({
              ...g,
              items: g.items.filter((it) => it.serviceId !== svc.id),
            })),
          }));
          if (target?.kind === 'service' && target.id === svc.id) setTarget(null);
        })
        .catch((err: unknown) =>
          showToast(`删除服务失败: ${err instanceof Error ? err.message : String(err)}`, true)
        );
    }
  };

  const configuredAiCliLabel = useMemo(() => {
    const provider = config.aiCli?.provider || 'claude';
    if (provider === 'custom') {
      const cmd = config.aiCli?.command?.trim();
      return cmd ? cmd : null;
    }
    const match = detectedAiClis.find((d) => d.id === provider);
    if (match?.installed) return provider;
    return null;
  }, [config.aiCli, detectedAiClis]);

  const handleStartService = async (serviceId: string, presetId?: string) => {
    try {
      const rt = await api.startService(serviceId, { presetId });
      setRuntimes((prev) => ({ ...prev, [rt.serviceId]: rt }));
      if (presetId) {
        setConfig((prev) => ({
          ...prev,
          services: prev.services.map((s) =>
            s.id === serviceId ? { ...s, activePresetId: presetId } : s
          ),
        }));
      }
      setTarget({ kind: 'service', id: serviceId });
      setActiveTab('console');
      refreshPorts();
    } catch (err: unknown) {
      showToast(`启动失败: ${err instanceof Error ? err.message : String(err)}`, true);
    }
  };

  const handleStopService = async (serviceId: string) => {
    try {
      const rt = await api.stopService(serviceId);
      setRuntimes((prev) => ({ ...prev, [rt.serviceId]: rt }));
      setTimeout(() => refreshPorts(), 500);
    } catch (err: unknown) {
      showToast(`停止失败（可重试）: ${err instanceof Error ? err.message : String(err)}`, true);
    }
  };

  const handleRestartService = async (serviceId: string, presetId?: string) => {
    try {
      const rt = await api.restartService(serviceId, { presetId });
      setRuntimes((prev) => ({ ...prev, [rt.serviceId]: rt }));
      if (presetId) {
        setConfig((prev) => ({
          ...prev,
          services: prev.services.map((s) =>
            s.id === serviceId ? { ...s, activePresetId: presetId } : s
          ),
        }));
      }
      setActiveTab('console');
    } catch (err: unknown) {
      showToast(`重启失败: ${err instanceof Error ? err.message : String(err)}`, true);
    }
  };

  const handleRunTarget = () => {
    if (!target) return;
    if (target.kind === 'service') {
      void handleStartService(target.id);
    } else if (activeGroup) {
      void api
        .startGroup(activeGroup.id, selectedGroupPresetName || undefined)
        .catch((err: unknown) =>
          showToast(`编排组启动失败: ${err instanceof Error ? err.message : String(err)}`, true)
        );
      setActiveTab('console');
    }
  };

  const handleRestartTarget = () => {
    if (!target) return;
    if (target.kind === 'service') {
      void handleRestartService(target.id);
    } else if (activeGroup) {
      void api
        .restartGroup(activeGroup.id, selectedGroupPresetName || undefined)
        .catch((err: unknown) =>
          showToast(`编排组重启失败: ${err instanceof Error ? err.message : String(err)}`, true)
        );
      setActiveTab('console');
    }
  };

  const handleStopTarget = () => {
    if (!target) return;
    if (target.kind === 'service') {
      void handleStopService(target.id);
    } else if (activeGroup) {
      void api
        .stopGroup(activeGroup.id)
        .catch((err: unknown) =>
          showToast(`编排组停止失败: ${err instanceof Error ? err.message : String(err)}`, true)
        );
    }
  };

  const handleInstallDemo = async () => {
    try {
      const res = await api.installDemo();
      setConfig(res.config);
      setRuntimes(res.runtimes);
      if (res.config.groups[0]) {
        setTarget({ kind: 'group', id: res.config.groups[0].id });
      } else if (res.config.services[0]) {
        setTarget({ kind: 'service', id: res.config.services[0].id });
      }
      showToast('已加载 3 个演示服务与 1 个全栈编排组，点击顶部 ▶ 即可体验实时彩色日志！');
    } catch (err: unknown) {
      showToast(`加载演示服务失败: ${err instanceof Error ? err.message : String(err)}`, true);
    }
  };

  const displayedLogs = useMemo(() => {
    if (target?.kind === 'service') {
      return logsByService[target.id] || [];
    }
    if (target?.kind === 'group' && activeGroup) {
      const merged = activeGroup.items.flatMap((it) => logsByService[it.serviceId] || []);
      merged.sort((a, b) => a.ts - b.ts || a.id - b.id);
      return merged.slice(-10000);
    }
    return [];
  }, [target, activeGroup, logsByService]);

  const activeRuntime = activeService ? runtimes[activeService.id] : undefined;
  const activeServiceRunning =
    activeRuntime?.status === 'running' || activeRuntime?.status === 'starting';
  const activeServiceConflict = activeService ? conflictByServiceId.get(activeService.id) : undefined;
  const activeDepStatus = activeService ? depStatusByService[activeService.id] : undefined;
  const activeDiagnosis = useMemo(
    () => diagnoseLatestFailure(displayedLogs, activeService, activeRuntime),
    [displayedLogs, activeService, activeRuntime]
  );

  const refreshServiceDeps = useCallback(async (serviceId: string) => {
    try {
      const st = await api.getServiceDeps(serviceId);
      setDepStatusByService((prev) => ({ ...prev, [serviceId]: st }));
    } catch {
      // ignore transient inspection error
    }
  }, []);

  useEffect(() => {
    if (!activeService) return;
    void refreshServiceDeps(activeService.id);
  }, [
    activeService?.id,
    activeService?.cwd,
    activeService?.setupCommand,
    activeRuntime?.preparing,
    activeRuntime?.status,
    refreshServiceDeps,
  ]);

  const handleRunServiceSetup = async (
    serviceId: string,
    opts?: { startAfter?: boolean; command?: string }
  ) => {
    try {
      const res = await api.runServiceSetup(serviceId, {
        startAfter: opts?.startAfter,
        command: opts?.command,
      });
      if (res.runtime) {
        setRuntimes((prev) => ({ ...prev, [serviceId]: res.runtime }));
      }
      setActiveTab('console');
      showToast(
        opts?.startAfter
          ? `正在执行「${res.command}」，完成后将自动启动服务`
          : `正在执行准备命令：${res.command}`
      );
    } catch (err: unknown) {
      showToast(
        `启动依赖准备失败: ${err instanceof Error ? err.message : String(err)}`,
        true
      );
    }
  };

  const downloadingRuntimeCount = useMemo(
    () =>
      Object.values(runtimeDownloads).filter(
        (t) => t.status === 'downloading' || t.status === 'extracting'
      ).length,
    [runtimeDownloads]
  );

  // Evaluate matched or missing runtime for the active service
  const activeServiceRuntimeState = useMemo(() => {
    if (!activeService) return null;
    const kind: RuntimeKind | null =
      activeService.type === 'spring'
        ? 'java'
        : activeService.type === 'node'
          ? 'node'
          : activeService.javaRuntimeId
            ? 'java'
            : activeService.nodeRuntimeId
              ? 'node'
              : activeService.requiredRuntime?.kind || null;
    if (!kind) return null;

    const boundId =
      kind === 'java' ? activeService.javaRuntimeId : activeService.nodeRuntimeId;
    const reqMajor =
      activeService.requiredRuntime?.kind === kind
        ? activeService.requiredRuntime.major
        : undefined;

    const list = installedRuntimes.filter((r) => r.kind === kind);
    let matched: RuntimeInstall | undefined;
    if (boundId && boundId !== 'auto' && boundId !== 'system') {
      matched = list.find((r) => r.id === boundId);
    } else if (boundId === 'system') {
      matched = list.find((r) => r.source === 'system') || list[0];
    } else if (reqMajor) {
      matched =
        list.find((r) => r.major === reqMajor) ||
        (kind === 'java' && reqMajor >= 17 ? list.find((r) => r.major >= reqMajor) : undefined);
    } else {
      matched = list.find((r) => r.source === 'system') || list[0];
    }

    return {
      kind,
      reqMajor,
      reqLabel: activeService.requiredRuntime?.rawVersion,
      reqSource: activeService.requiredRuntime?.sourceFile,
      matched,
      missing: !matched,
    };
  }, [activeService, installedRuntimes]);

  const handlePickRuntimeDirForService = async (serviceId: string, kind?: RuntimeKind) => {
    const picked = await api.pickFolder();
    if (!picked.path) return;
    try {
      const res = await api.addRuntimeDir({ path: picked.path, kind, bindServiceId: serviceId });
      setInstalledRuntimes(res.installed);
      showToast(`已识别并绑定 ${res.added.name}`);
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  const effectiveRailTab: 'console' | 'scenarios' | 'mcp_hub' = activeTab;
  const mcpHubServerCount = config.mcpHub?.servers?.length || 0;
  const hasSettingsNotice =
    Boolean(updateCheck?.hasUpdate) ||
    conflictByServiceId.size > 0 ||
    downloadingRuntimeCount > 0;

  return (
    <div className="h-screen w-screen flex flex-col bg-[#181a1f] text-[#e6e8ee] overflow-hidden">
      {/* Top IDEA Run Configuration Toolbar */}
      <TopRunBar
        config={config}
        runtimes={runtimes}
        effectivePorts={effectivePorts}
        target={target}
        selectedGroupPresetName={selectedGroupPresetName}
        isDesktop={isDesktop}
        isMaximized={isMaximized}
        onSelectTarget={(t) => {
          setTarget(t);
          if (t?.kind === 'group' || activeTab === 'mcp_hub') setActiveTab('console');
          setGroupTab('console');
        }}
        onSelectServicePreset={(sid, pid) => void handleSelectServicePreset(sid, pid)}
        onSelectGroupPresetName={setSelectedGroupPresetName}
        onRunTarget={handleRunTarget}
        onRestartTarget={handleRestartTarget}
        onStopTarget={handleStopTarget}
        onOpenNewService={() => setAddQuickModal({ open: true, defaultGroupId: null })}
        onOpenPalette={() => setPaletteOpen(true)}
        onInstallDemo={() => void handleInstallDemo()}
        onMinimizeWindow={() => void api.minimizeWindow()}
        onToggleMaximizeWindow={() =>
          void api
            .toggleMaximizeWindow()
            .then((r) => setIsMaximized(r.isMaximized))
            .catch(() => {})
        }
        onCloseWindow={() => void api.closeWindow()}
        onStartDragging={() => void api.startWindowDragging()}
      />

      {/* Corrupted / Unreadable Config Recovery Banner */}
      {configWarning && (
        <div className="shrink-0 px-4 py-2.5 bg-[#3a1f24] border-b border-[#f75464]/45 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex items-start gap-2.5 min-w-0 flex-1">
            <AlertTriangle className="w-4 h-4 text-[#ff8b96] shrink-0 mt-0.5" />
            <div className="min-w-0">
              <div className="font-semibold text-[#ffd6da]">
                配置文件加载异常（已禁止覆盖原文件）：{configWarning.message}
              </div>
              <div className="text-[11px] text-[#f5b4bc] mt-0.5 break-all">
                路径：<span className="font-mono">{configWarning.path}</span> ·{' '}
                {configWarning.recoveryHint}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void loadBootstrap()}
              className="px-2.5 h-7 rounded-md bg-white/10 hover:bg-white/15 border border-white/15 text-white text-[11px] cursor-pointer"
            >
              重新检查
            </button>
            <button
              type="button"
              disabled={resettingConfig}
              onClick={() => void handleResetCorruptedConfig()}
              className="px-3 h-7 rounded-md bg-[#d93f4c] hover:bg-[#eb4f5c] disabled:opacity-50 text-white text-[11px] font-medium cursor-pointer"
            >
              {resettingConfig ? '备份并重置中...' : '备份损坏文件并重置'}
            </button>
          </div>
        </div>
      )}

      {/* Main Split Workspace with Primary Left Activity Rail */}
      <div className="flex-1 flex min-h-0 overflow-hidden">
        <nav
          aria-label="主工作区导航"
          className="sd-activity-rail w-[58px] shrink-0 bg-[#12141a] border-r border-white/[0.07] py-2.5 px-1.5 flex flex-col items-center justify-between gap-2 select-none"
        >
          <div className="w-full flex flex-col items-center gap-1.5">
            <button
              type="button"
              onClick={() => setActiveTab('console')}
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
              onClick={() => {
                if (activeScenarioGroup && target?.kind !== 'group') {
                  setTarget({ kind: 'group', id: activeScenarioGroup.id });
                }
                setActiveTab('scenarios');
              }}
              title={tr('分组级 AI 需求驱动跨端场景测试', 'Group Scenario Testing')}
              className={`relative w-full py-2 px-1 rounded-lg border flex flex-col items-center gap-1 text-[10px] cursor-pointer transition-colors ${
                effectiveRailTab === 'scenarios'
                  ? 'bg-[#3574f0]/20 border-[#3574f0]/45 text-white font-semibold'
                  : 'border-transparent text-[#9aa0ae] hover:bg-white/[0.05] hover:text-white'
              }`}
            >
              <FlaskConical className="w-4 h-4" />
              <span>{tr('场景测试', 'Tests')}</span>
              {(activeScenarioGroup?.scenarios?.length || 0) > 0 && (
                <span className="absolute top-1 right-1 min-w-[15px] h-[15px] px-1 rounded-full bg-[#3574f0] text-white font-mono text-[9.5px] inline-flex items-center justify-center">
                  {activeScenarioGroup!.scenarios!.length}
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('mcp_hub')}
              title={tr('统一 MCP 管理中心（多 CLI / IDE 一键同步）', 'Unified MCP Hub (Sync to CLIs & IDEs)')}
              className={`relative w-full py-2 px-1 rounded-lg border flex flex-col items-center gap-1 text-[10px] cursor-pointer transition-colors ${
                effectiveRailTab === 'mcp_hub'
                  ? 'bg-[#3574f0]/20 border-[#3574f0]/45 text-white font-semibold'
                  : 'border-transparent text-[#9aa0ae] hover:bg-white/[0.05] hover:text-white'
              }`}
            >
              <Plug className="w-4 h-4" />
              <span>{tr('MCP 管理', 'MCP Hub')}</span>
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
              onClick={() =>
                setSettingsModal({
                  open: true,
                  tab: 'ports',
                  runtimeTab: 'installed',
                  runtimeKind: 'all',
                  runtimeServiceId: activeService?.id || null,
                })
              }
              title={
                conflictByServiceId.size > 0
                  ? `端口管理（发现 ${conflictByServiceId.size} 个冲突）`
                  : tr('本机端口监听与冲突释放', 'Port Manager')
              }
              className="relative w-full py-2 px-1 rounded-lg border border-transparent text-[#9aa0ae] hover:bg-white/[0.05] hover:text-white flex flex-col items-center gap-1 text-[10px] cursor-pointer transition-colors"
            >
              <Network className="w-4 h-4" />
              <span>{tr('端口', 'Ports')}</span>
              {conflictByServiceId.size > 0 && (
                <span className="absolute top-1 right-1 min-w-[15px] h-[15px] px-1 rounded-full bg-[#f0c674] text-[#141518] font-mono font-bold text-[9.5px] inline-flex items-center justify-center">
                  {conflictByServiceId.size}
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => {
                void loadRuntimes();
                setSettingsModal({
                  open: true,
                  tab: updateCheck?.hasUpdate
                    ? 'update'
                    : conflictByServiceId.size > 0
                      ? 'ports'
                      : 'appearance',
                  runtimeTab: 'installed',
                  runtimeKind: 'all',
                  runtimeServiceId: activeService?.id || null,
                });
              }}
              title={
                updateCheck?.hasUpdate
                  ? `设置中心（发现新版本 v${updateCheck.latestVersion}）`
                  : tr('设置中心', 'Settings')
              }
              className="relative w-full py-2 px-1 rounded-lg border border-transparent text-[#9aa0ae] hover:bg-white/[0.05] hover:text-white flex flex-col items-center gap-1 text-[10px] cursor-pointer transition-colors"
            >
              <Settings className="w-4 h-4" />
              <span>{tr('设置', 'Settings')}</span>
              {hasSettingsNotice && (
                <span
                  className={`absolute top-1.5 right-2 w-2 h-2 rounded-full ${
                    conflictByServiceId.size > 0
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

        <ServicesSidebar
          config={config}
          runtimes={runtimes}
          effectivePorts={effectivePorts}
          target={target}
          width={sidebarWidth}
          onSelectTarget={(t) => {
            setTarget(t);
            if (t?.kind === 'service' || activeTab === 'mcp_hub') setActiveTab('console');
            setGroupTab('console');
          }}
          onStartService={(id) => void handleStartService(id)}
          onStopService={(id) => void handleStopService(id)}
          onRestartService={(id) => void handleRestartService(id)}
          onEditService={(svc) =>
            setServiceModal({ open: true, editing: svc, prefill: null, defaultGroupId: null })
          }
          onDeleteService={handleDeleteService}
          onCreateGroup={() => setGroupModal({ open: true, editing: null })}
          onCreateServiceInGroup={(groupId) =>
            setAddQuickModal({ open: true, defaultGroupId: groupId })
          }
          onAddServiceToGroup={(grp, serviceId) => {
            if (grp.items.some((it) => it.serviceId === serviceId)) return;
            const nextItems = [...grp.items, { serviceId, waitForReady: true, delayMs: 300 }];
            void api
              .updateGroup(grp.id, { items: nextItems })
              .then((updated) => {
                setConfig((prev) => ({
                  ...prev,
                  groups: prev.groups.map((g) => (g.id === updated.id ? updated : g)),
                }));
                showToast(`已将服务加入分组「${grp.name}」`);
              })
              .catch((err: unknown) =>
                showToast(`加入分组失败: ${err instanceof Error ? err.message : String(err)}`, true)
              );
          }}
          onRemoveServiceFromGroup={(grp, serviceId) => {
            const nextItems = grp.items.filter((it) => it.serviceId !== serviceId);
            void api
              .updateGroup(grp.id, { items: nextItems })
              .then((updated) => {
                setConfig((prev) => ({
                  ...prev,
                  groups: prev.groups.map((g) => (g.id === updated.id ? updated : g)),
                }));
                showToast(`已从分组「${grp.name}」移出`);
              })
              .catch((err: unknown) =>
                showToast(`移出分组失败: ${err instanceof Error ? err.message : String(err)}`, true)
              );
          }}
          onStartGroup={(grp) => {
            setTarget({ kind: 'group', id: grp.id });
            setGroupTab('console');
            void api
              .startGroup(grp.id, grp.defaultPresetName || undefined)
              .catch((err: unknown) =>
                showToast(`启动分组失败: ${err instanceof Error ? err.message : String(err)}`, true)
              );
          }}
          onStopGroup={(grp) =>
            void api
              .stopGroup(grp.id)
              .catch((err: unknown) =>
                showToast(`停止分组失败: ${err instanceof Error ? err.message : String(err)}`, true)
              )
          }
          onOpenGroupScenarios={(grp) => {
            setTarget({ kind: 'group', id: grp.id });
            setActiveTab('scenarios');
          }}
          onEditGroup={(grp) => setGroupModal({ open: true, editing: grp })}
          onDeleteGroup={(grp) => {
            if (window.confirm(`确定删除分组「${grp.name}」吗？（不会删除里面的服务本身）`)) {
              void api
                .deleteGroup(grp.id)
                .then(() => {
                  setConfig((prev) => ({
                    ...prev,
                    groups: prev.groups.filter((g) => g.id !== grp.id),
                  }));
                  if (target?.kind === 'group' && target.id === grp.id) setTarget(null);
                })
                .catch((err: unknown) =>
                  showToast(`删除分组失败: ${err instanceof Error ? err.message : String(err)}`, true)
                );
            }
          }}
          onBatchAction={(action, ids) => {
            void api
              .batchAction(action, ids)
              .then(() => {
                showToast(
                  `已执行批量${action === 'start' ? '启动' : action === 'stop' ? '停止' : '重启'} (${ids.length} 个服务)`
                );
              })
              .catch((err: unknown) =>
                showToast(`批量操作失败: ${err instanceof Error ? err.message : String(err)}`, true)
              );
          }}
        />

        {/* Subtle Drag Resizer */}
        <div
          onMouseDown={startResizingSidebar}
          className="w-[3px] shrink-0 cursor-col-resize bg-transparent hover:bg-[#3574f0]/80 transition-colors"
        />

        {/* Right Detail & Log Console Area */}
        <main className="flex-1 flex flex-col min-w-0 min-h-0 bg-[#141518]">
          {activeTab === 'mcp_hub' ? (
            <McpHubPanel
              onOpenBuiltinMcpSettings={() => setSettingsModal({ open: true, tab: 'mcp' })}
              onShowToast={showToast}
            />
          ) : activeTab === 'scenarios' ? (
            <GroupScenariosPanel
              groups={config.groups}
              selectedGroup={activeScenarioGroup}
              services={config.services}
              runtimes={runtimes}
              effectivePorts={effectivePorts}
              logsByService={logsByService}
              runsByGroup={groupScenarioRunsByGroup}
              aiCliLabel={configuredAiCliLabel}
              onSelectGroup={(gid) => setTarget({ kind: 'group', id: gid })}
              onCreateGroup={() => setGroupModal({ open: true, editing: null })}
              onAddServiceToGroup={(gid) =>
                setAddQuickModal({ open: true, defaultGroupId: gid })
              }
              onOpenAiCliSettings={() => setSettingsModal({ open: true, tab: 'ai_cli' })}
              onSaveGroupScenarios={async (gid: string, nextScenarios: GroupScenario[]) => {
                const updated = await api.updateGroup(gid, { scenarios: nextScenarios });
                setConfig((prev) => ({
                  ...prev,
                  groups: prev.groups.map((g) => (g.id === updated.id ? updated : g)),
                }));
              }}
              onSaveGroupScenarioParams={async (gid: string, nextParams: GroupScenarioParamItem[]) => {
                const updated = await api.updateGroup(gid, { scenarioParams: nextParams });
                setConfig((prev) => ({
                  ...prev,
                  groups: prev.groups.map((g) => (g.id === updated.id ? updated : g)),
                }));
              }}
              onRunStarted={(run) => {
                setGroupScenarioRunsByGroup((prev) => {
                  const cur = prev[run.groupId] || [];
                  const exists = cur.some((r) => r.runId === run.runId);
                  const next = exists
                    ? cur.map((r) => (r.runId === run.runId ? run : r))
                    : [run, ...cur].slice(0, 20);
                  return { ...prev, [run.groupId]: next };
                });
              }}
              onJumpToConsole={(gid) => {
                setTarget({ kind: 'group', id: gid });
                setActiveTab('console');
              }}
              onShowToast={showToast}
            />
          ) : activeService ? (
            <>
              {/* Service Status & Tab Header */}
              <div className="shrink-0 bg-[#1f222a] border-b border-white/[0.07] px-4 py-2 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2.5 min-w-0">
                  {activeService.type === 'spring' ? (
                    <Coffee className="w-4 h-4 text-[#6aab73] shrink-0" />
                  ) : activeService.type === 'node' ? (
                    <Hexagon className="w-4 h-4 text-[#f0c674] shrink-0" />
                  ) : (
                    <Cpu className="w-4 h-4 text-[#56a8f5] shrink-0" />
                  )}
                  <h1 className="text-[13.5px] font-semibold text-white truncate">
                    {activeService.name}
                  </h1>

                  {/* Status Pill */}
                  <span
                    className={`px-2 py-0.5 rounded-full text-[11px] font-medium border ${
                      activeRuntime?.status === 'running'
                        ? 'bg-[#4ade80]/12 border-[#4ade80]/30 text-[#4ade80]'
                        : activeRuntime?.status === 'starting'
                          ? 'bg-[#3574f0]/15 border-[#3574f0]/35 text-[#70b8ff]'
                          : activeRuntime?.status === 'error'
                            ? 'bg-[#f75464]/15 border-[#f75464]/35 text-[#ff8b96]'
                            : 'bg-white/[0.05] border-white/[0.08] text-[#8d94a3]'
                    }`}
                  >
                    {activeRuntime?.status === 'running'
                      ? tr('运行中', 'Running')
                      : activeRuntime?.status === 'starting'
                        ? tr('启动中...', 'Starting...')
                        : activeRuntime?.status === 'stopping'
                          ? tr('停止中...', 'Stopping...')
                          : activeRuntime?.status === 'error'
                            ? tr(`异常退出 (${activeRuntime.exitCode ?? '?'})`, `Exited (${activeRuntime.exitCode ?? '?'})`)
                            : tr('已停止', 'Stopped')}
                  </span>

                  {/* Runtime Telemetry */}
                  {activeServiceRunning && activeRuntime && (
                    <div className="hidden md:flex items-center gap-2 text-[11px] text-[#8d94a3] font-mono">
                      {activeRuntime.pid && (
                        <span className="px-1.5 py-0.5 rounded bg-white/[0.04]">
                          PID {activeRuntime.pid}
                        </span>
                      )}
                      {activeRuntime.startedAt && (
                        <span className="px-1.5 py-0.5 rounded bg-white/[0.04]">
                          {formatUptime(activeRuntime.startedAt, nowTick)}
                        </span>
                      )}
                      {activeRuntime.startupDurationMs !== undefined &&
                        (() => {
                          const label = formatStartupDuration(activeRuntime.startupDurationMs);
                          if (!label) return null;
                          const prev = activeRuntime.prevStartupDurationMs;
                          const diffMs =
                            prev !== undefined ? activeRuntime.startupDurationMs - prev : null;
                          const diffSec =
                            diffMs !== null && Math.abs(diffMs) >= 100
                              ? `${diffMs < 0 ? '-' : '+'}${(Math.abs(diffMs) / 1000).toFixed(1)}s`
                              : null;
                          return (
                            <span
                              title={
                                prev !== undefined
                                  ? `本次启动耗时 ${label}（上次 ${formatStartupDuration(prev)}）`
                                  : `本次启动到就绪耗时 ${label}`
                              }
                              className="px-1.5 py-0.5 rounded bg-[#4ade80]/12 border border-[#4ade80]/28 text-[#4ade80] inline-flex items-center gap-1"
                            >
                              <Zap className="w-3 h-3" />
                              <span>{label}</span>
                              {diffSec && (
                                <span
                                  className={
                                    diffMs! < 0 ? 'text-[#4ade80]' : 'text-[#f0c674]'
                                  }
                                >
                                  ({diffSec})
                                </span>
                              )}
                            </span>
                          );
                        })()}
                      {activeRuntime.memoryMb !== undefined && (
                        <span className="px-1.5 py-0.5 rounded bg-white/[0.04]">
                          {activeRuntime.memoryMb} MB
                        </span>
                      )}
                    </div>
                  )}

                  {/* Always-Visible Live Listening Port Chip */}
                  {activeServiceRunning && activeRuntime?.detectedPort && (
                    <span
                      title={`当前监听端口 :${activeRuntime.detectedPort}`}
                      className="px-1.5 py-0.5 rounded bg-[#3574f0]/15 border border-[#3574f0]/30 text-[#70b8ff] text-[11px] font-mono shrink-0"
                    >
                      :{activeRuntime.detectedPort}
                    </span>
                  )}

                  {/* Clickable Detected URLs */}
                  {activeServiceRunning &&
                    activeRuntime?.detectedUrls?.slice(0, 2).map((url) => (
                      <a
                        key={url}
                        href={url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="px-2 py-0.5 rounded-md bg-[#3574f0]/15 hover:bg-[#3574f0]/28 border border-[#3574f0]/35 text-[#70b8ff] text-[11px] font-mono inline-flex items-center gap-1 transition-colors"
                      >
                        {url}
                        <ExternalLink className="w-3 h-3" />
                      </a>
                    ))}

                  {/* Runtime Environment Status Chip (Matched OR Missing Quick-Fix) */}
                  {activeServiceRuntimeState &&
                    (activeServiceRuntimeState.matched ? (
                      <button
                        type="button"
                        onClick={() => {
                          void loadRuntimes();
                          setSettingsModal({
                            open: true,
                            tab: 'runtimes',
                            runtimeTab: 'installed',
                            runtimeKind: activeServiceRuntimeState.kind,
                            runtimeServiceId: activeService.id,
                          });
                        }}
                        title={`当前运行环境：${activeServiceRuntimeState.matched.homeDir}（点击切换或下载其他版本）`}
                        className="px-2 py-0.5 rounded-md bg-white/[0.045] hover:bg-white/[0.09] border border-white/[0.08] text-[#c8cdd8] text-[11px] font-mono inline-flex items-center gap-1 cursor-pointer transition-colors"
                      >
                        <HardDrive className="w-3 h-3 text-[#4ade80]" />
                        <span>{activeServiceRuntimeState.matched.name}</span>
                      </button>
                    ) : (
                      <div className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#f0c674]/14 border border-[#f0c674]/40 text-[#f0c674] text-[11px]">
                        <AlertTriangle className="w-3 h-3 shrink-0" />
                        <span>
                          缺少 {activeServiceRuntimeState.kind.toUpperCase()}{' '}
                          {activeServiceRuntimeState.reqMajor || activeServiceRuntimeState.reqLabel || ''}
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            void handlePickRuntimeDirForService(
                              activeService.id,
                              activeServiceRuntimeState.kind
                            )
                          }
                          className="ml-1 px-1.5 py-[1px] rounded bg-white/10 hover:bg-white/20 text-white inline-flex items-center gap-0.5 cursor-pointer"
                        >
                          <FolderOpen className="w-3 h-3" />
                          选目录
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            void loadRuntimes();
                            setSettingsModal({
                              open: true,
                              tab: 'runtimes',
                              runtimeTab: 'download',
                              runtimeKind: activeServiceRuntimeState.kind,
                              runtimeServiceId: activeService.id,
                            });
                          }}
                          className="px-1.5 py-[1px] rounded bg-[#3574f0] hover:bg-[#4682f5] text-white inline-flex items-center gap-0.5 cursor-pointer"
                        >
                          <Download className="w-3 h-3" />
                          一键下载
                        </button>
                      </div>
                    ))}

                  {/* Port Conflict Inline Alert */}
                  {activeServiceConflict && (
                    <button
                      type="button"
                      onClick={() =>
                        setSettingsModal({
                          open: true,
                          tab: 'ports',
                          filterPort: activeServiceConflict.port,
                        })
                      }
                      className="px-2 py-0.5 rounded-md bg-[#f0c674]/15 hover:bg-[#f0c674]/25 border border-[#f0c674]/40 text-[#f0c674] text-[11px] inline-flex items-center gap-1 cursor-pointer"
                    >
                      <AlertTriangle className="w-3 h-3" />
                      端口 {activeServiceConflict.port} 被 {activeServiceConflict.processName} 占用
                    </button>
                  )}

                  {/* Active Setup Progress Indicator (only while actively preparing) */}
                  {activeRuntime?.preparing && (
                    <div className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-[#3574f0]/20 border border-[#3574f0]/45 text-[#70b8ff] text-[11px]">
                      <Loader2 className="w-3 h-3 animate-spin shrink-0" />
                      <span>{tr('正在安装依赖 / 准备环境...', 'Preparing dependencies...')}</span>
                      <button
                        type="button"
                        onClick={() => void handleStopService(activeService.id)}
                        className="ml-0.5 px-1.5 py-[1px] rounded bg-[#5e2a34] hover:bg-[#7a3340] text-[#ffd6da] text-[10.5px] cursor-pointer"
                      >
                        {tr('终止', 'Stop')}
                      </button>
                    </div>
                  )}

                  {/* Stop / Runtime Error Pill */}
                  {activeRuntime?.lastError && (
                    <span
                      title={activeRuntime.lastError}
                      className="px-2 py-0.5 rounded-md bg-[#f75464]/15 border border-[#f75464]/40 text-[#ff8b96] text-[11px] inline-flex items-center gap-1 max-w-[320px] truncate"
                    >
                      <AlertTriangle className="w-3 h-3 shrink-0" />
                      <span className="truncate">{activeRuntime.lastError}</span>
                    </span>
                  )}
                </div>

                {/* Single Service View Switcher: Console | File Editor */}
                <div className="flex items-center bg-[#141518] p-0.5 rounded-lg border border-white/[0.07] shrink-0">
                  <button
                    type="button"
                    onClick={() => setServiceTab('console')}
                    className={`px-2.5 py-1 rounded-md text-xs flex items-center gap-1.5 cursor-pointer transition-colors ${
                      serviceTab === 'console'
                        ? 'bg-[#3574f0]/28 text-white font-medium'
                        : 'text-[#8d94a3] hover:text-white'
                    }`}
                  >
                    <Terminal className="w-3.5 h-3.5" />
                    {tr('控制台', 'Console')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setServiceTab('files')}
                    className={`px-2.5 py-1 rounded-md text-xs flex items-center gap-1.5 cursor-pointer transition-colors ${
                      serviceTab === 'files'
                        ? 'bg-[#3574f0]/28 text-white font-medium'
                        : 'text-[#8d94a3] hover:text-white'
                    }`}
                  >
                    <FileCode2 className="w-3.5 h-3.5" />
                    {tr('文件编辑', 'Files')}
                  </button>
                </div>
              </div>

              {/* Body: Console OR Built-in Workspace File Editor */}
              <div className="flex-1 min-h-0">
                {serviceTab === 'files' ? (
                  <ServiceFilesPanel
                    service={activeService}
                    isRunning={activeServiceRunning}
                    fontSize={typography.logFontSize}
                    onRestartService={() => handleRestartService(activeService.id)}
                    onShowToast={showToast}
                  />
                ) : (
                  <LogConsole
                    entries={displayedLogs}
                    mode="single"
                    serviceNameMap={serviceNameMap}
                    activeServiceIds={[activeService.id]}
                    canSendStdin={activeServiceRunning}
                    onSendStdin={(txt) => void api.sendStdin(activeService.id, txt)}
                    onClear={() => void api.clearLogs(activeService.id)}
                    exportFileName={activeService.name}
                    fontSize={typography.logFontSize}
                    onChangeFontSize={(next) =>
                      setTypography((prev) => ({ ...prev, logFontSize: next }))
                    }
                    diagnosis={activeDiagnosis}
                    diagnosisKey={`${activeService.id}:${activeRuntime?.stoppedAt || 0}`}
                    aiCliLabel={configuredAiCliLabel}
                    onOpenAiCliSettings={() =>
                      setSettingsModal({
                        open: true,
                        tab: 'ai_cli',
                        runtimeTab: 'installed',
                        runtimeKind: 'all',
                        runtimeServiceId: activeService.id,
                      })
                    }
                    onAiDiagnose={(diagnosisText) =>
                      api.aiDiagnoseService(activeService.id, { diagnosisText })
                    }
                    onOpenPortConflict={(port) =>
                      setSettingsModal({
                        open: true,
                        tab: 'ports',
                        filterPort: port,
                      })
                    }
                  />
                )}
              </div>
            </>
          ) : activeGroup ? (
            <>
              {/* Group Combined Console Header */}
              <div className="shrink-0 bg-[#1f222a] border-b border-white/[0.07] px-4 py-2 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2.5 min-w-0">
                  <Layers className="w-4 h-4 text-[#c77dbb] shrink-0" />
                  <h1 className="text-[13.5px] font-semibold text-white truncate">
                    {activeGroup.name}
                  </h1>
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
                  {(() => {
                    const total = activeGroup.items.length;
                    const sts = activeGroup.items.map(
                      (it) => runtimes[it.serviceId]?.status || 'stopped'
                    );
                    const runningCount = sts.filter((s) => s === 'running').length;
                    const allRun = total > 0 && runningCount === total;
                    const anyStarting = sts.some((s) => s === 'starting');
                    const anyActive = sts.some((s) => s === 'running' || s === 'starting');
                    const remainingCount = total - runningCount;
                    return (
                      <>
                        <button
                          type="button"
                          disabled={total === 0 || allRun}
                          onClick={() =>
                            void api.startGroup(
                              activeGroup.id,
                              selectedGroupPresetName || undefined
                            )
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
                              .restartGroup(
                                activeGroup.id,
                                selectedGroupPresetName || undefined
                              )
                              .catch((err: unknown) =>
                                showToast(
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
                              showToast(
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
                      </>
                    );
                  })()}
                  <div className="flex items-center bg-[#141518] p-0.5 rounded-lg border border-white/[0.07] ml-1">
                    <button
                      type="button"
                      onClick={() => setGroupTab('console')}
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
                      onClick={() => setGroupTab('config')}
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
                      onClick={() => setActiveTab('scenarios')}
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
                    onClick={() => setGroupModal({ open: true, editing: activeGroup })}
                    title="编辑分组名称、颜色与启动策略"
                    className="p-1.5 rounded-lg bg-[#282c35] hover:bg-[#323744] border border-white/[0.08] text-[#9aa0ae] hover:text-white cursor-pointer"
                  >
                    <Pencil className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              {/* Group Combined Real-Time Log Console OR Per-Group Env Config */}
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
                    onJumpToService={(sid) => {
                      setTarget({ kind: 'service', id: sid });
                      setActiveTab('console');
                    }}
                    exportFileName={activeGroup.name}
                    fontSize={typography.logFontSize}
                    onChangeFontSize={(next) =>
                      setTypography((prev) => ({ ...prev, logFontSize: next }))
                    }
                  />
                ) : (
                  <GroupConfigPanel
                    group={activeGroup}
                    services={config.services}
                    runtimes={runtimes}
                    effectivePorts={effectivePorts}
                    onSaveGroup={async (gid, patch) => {
                      const updated = await api.updateGroup(gid, patch);
                      setConfig((prev) => ({
                        ...prev,
                        groups: prev.groups.map((g) => (g.id === updated.id ? updated : g)),
                      }));
                      showToast('分组配置已保存');
                    }}
                  />
                )}
              </div>
            </>
          ) : (
            /* Polished Welcome Dashboard */
            <div className="flex-1 flex flex-col items-center justify-center p-8 text-center bg-radial from-[#1e2436]/40 via-[#141518] to-[#141518]">
              <div className="w-20 h-20 rounded-2xl overflow-hidden mb-5 shadow-2xl shadow-[#3574f0]/25 ring-1 ring-white/15">
                <img src="/logo.png" alt="ServiceDeck" className="w-full h-full object-cover" />
              </div>
              <h2 className="text-xl font-semibold text-white mb-2 tracking-tight">
                欢迎使用 ServiceDeck
              </h2>
              <p className="text-xs text-[#9aa0ae] max-w-lg mb-7 leading-relaxed">
                本地服务统一启动与实时日志管理：选好启动项和环境（dev / test / prod / .env / Spring Profile）即可一键运行，实时查看彩色、可搜索、可按级别过滤、可聚合的多服务日志。
              </p>
              <div className="flex flex-wrap justify-center gap-3 mb-8">
                <button
                  type="button"
                  onClick={() => void handleInstallDemo()}
                  className="px-4 h-9 rounded-lg bg-gradient-to-b from-[#3c7df5] to-[#2e68d8] hover:from-[#4b89fa] hover:to-[#3574f0] text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer shadow-lg shadow-[#3574f0]/25"
                >
                  <Sparkles className="w-4 h-4" />
                  一键加载演示服务体验日志
                </button>
                <button
                  type="button"
                  onClick={() => setAddQuickModal({ open: true, defaultGroupId: null })}
                  className="px-4 h-9 rounded-lg bg-[#23262f] hover:bg-[#2c303b] border border-white/[0.1] text-[#e6e8ee] text-xs font-medium flex items-center gap-1.5 cursor-pointer"
                >
                  <Plus className="w-4 h-4 text-[#4ade80]" />
                  添加新服务
                </button>
              </div>
              <div className="flex items-center gap-5 text-[11px] text-[#666c7a]">
                <span>
                  <span className="kbd-cap">Ctrl+K</span> 快捷命令面板
                </span>
                <span>
                  <span className="kbd-cap">Ctrl+F</span> 日志实时搜索
                </span>
              </div>
            </div>
          )}
        </main>
      </div>

      {/* IntelliJ-style Bottom Status Bar */}
      <footer className="shrink-0 h-6 px-3 bg-[#1b1d23] border-t border-white/[0.07] flex items-center justify-between text-[11px] text-[#7c8393] select-none">
        <div className="flex items-center gap-3.5 min-w-0">
          <span className="inline-flex items-center gap-1.5">
            {wsConnected ? (
              <>
                <Wifi className="w-3 h-3 text-[#4ade80]" />
                <span className="text-[#9aa0ae]">实时日志通道已连接</span>
              </>
            ) : (
              <>
                <WifiOff className="w-3 h-3 text-[#f0c674]" />
                <span className="text-[#f0c674]">正在重连...</span>
              </>
            )}
          </span>
          <span className="text-white/10">|</span>
          <span>
            服务 <strong className="text-[#d5d8e0] font-medium">{globalSummary.running}</strong>/
            {config.services.length} 运行中
          </span>
          {globalSummary.errors > 0 && (
            <span className="text-[#ff8b96] font-medium">ERROR: {globalSummary.errors}</span>
          )}
          {globalSummary.warns > 0 && (
            <span className="text-[#f0c674]">WARN: {globalSummary.warns}</span>
          )}
        </div>

        <div className="flex items-center gap-3.5 min-w-0">
          {activeService && (
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard.writeText(activeService.cwd);
                showToast('已复制工作目录路径');
              }}
              title="点击复制工作目录路径"
              className="hidden md:inline-flex items-center gap-1 font-mono text-[10.5px] text-[#7c8393] hover:text-[#dfe1e5] truncate max-w-[340px] cursor-pointer"
            >
              <span className="truncate">{activeService.cwd}</span>
              <Copy className="w-2.5 h-2.5 shrink-0 opacity-60" />
            </button>
          )}
          <span className="hidden lg:inline">
            <span className="kbd-cap">Ctrl+K</span> 切换
          </span>
          <span className="hidden lg:inline">
            <span className="kbd-cap">Ctrl+F</span> 搜日志
          </span>
          <button
            type="button"
            onClick={() => setSettingsModal({ open: true, tab: 'update' })}
            title="点击检查或下载最新版本"
            className={`font-mono text-[10.5px] px-1.5 py-[1px] rounded cursor-pointer transition-colors ${
              updateCheck?.hasUpdate
                ? 'bg-[#3574f0]/25 text-[#70b8ff] hover:bg-[#3574f0]/35 font-medium'
                : 'text-[#8d94a3] hover:text-white hover:bg-white/[0.06]'
            }`}
          >
            {updateCheck?.hasUpdate
              ? `↑ v${updateCheck.latestVersion} 可更新`
              : `v${appVersion} · 检查更新`}
          </button>
        </div>
      </footer>

      {/* Command Palette */}
      {paletteOpen && (
        <CommandPalette
          config={config}
          runtimes={runtimes}
          onClose={() => setPaletteOpen(false)}
          onSelectTarget={(t) => {
            setTarget(t);
            setActiveTab('console');
          }}
          onStartService={(id) => void handleStartService(id)}
          onStopService={(id) => void handleStopService(id)}
          onStartGroup={(id) => {
            const grp = config.groups.find((g) => g.id === id);
            setTarget({ kind: 'group', id });
            setActiveTab('console');
            void api.startGroup(id, grp?.defaultPresetName || undefined);
          }}
          onEditService={(svc) =>
            setServiceModal({ open: true, editing: svc, prefill: null, defaultGroupId: null })
          }
          onOpenPortManager={() => setSettingsModal({ open: true, tab: 'ports' })}
          onOpenNewService={() => setAddQuickModal({ open: true, defaultGroupId: null })}
          onOpenNewGroup={() => setGroupModal({ open: true, editing: null })}
        />
      )}

      {/* Modals & Drawers */}
      {addQuickModal.open && (
        <AddServiceQuickModal
          groups={config.groups}
          services={config.services}
          defaultGroupId={addQuickModal.defaultGroupId}
          onGroupCreated={(created) => {
            setConfig((prev) => ({
              ...prev,
              groups: prev.groups.some((g) => g.id === created.id)
                ? prev.groups
                : [...prev.groups, created],
            }));
          }}
          onEditExistingService={(svc) => {
            setAddQuickModal({ open: false });
            setServiceModal({ open: true, editing: svc, prefill: null, defaultGroupId: null });
          }}
          onClose={() => setAddQuickModal({ open: false })}
          onProceed={(prefill) => {
            setAddQuickModal({ open: false });
            setServiceModal({
              open: true,
              editing: null,
              prefill,
              defaultGroupId: prefill.groupId,
            });
          }}
        />
      )}

      {serviceModal.open && (
        <ServiceEditorModal
          initial={serviceModal.editing}
          prefill={serviceModal.prefill}
          installedRuntimes={installedRuntimes}
          groups={config.groups}
          defaultGroupId={serviceModal.defaultGroupId}
          depStatus={
            serviceModal.editing ? depStatusByService[serviceModal.editing.id] || null : null
          }
          isPreparing={
            serviceModal.editing ? Boolean(runtimes[serviceModal.editing.id]?.preparing) : false
          }
          recentLogs={
            serviceModal.editing ? logsByService[serviceModal.editing.id] || [] : []
          }
          npmRegistry={config.npmRegistry}
          onRefreshRuntimes={loadRuntimes}
          onRunServiceSetup={async (sid, opts) => {
            await handleRunServiceSetup(sid, opts);
          }}
          onOpenRuntimeManager={(tab, kind) => {
            void loadRuntimes();
            setSettingsModal({
              open: true,
              tab: 'runtimes',
              runtimeTab: tab,
              runtimeKind: kind || 'all',
              runtimeServiceId: serviceModal.editing?.id || null,
            });
          }}
          onDeleteService={handleDeleteService}
          onClose={() => setServiceModal({ open: false })}
          onSave={async (payload, existingId, targetGroupId, opts) => {
            try {
              if (existingId) {
                const updated = await api.updateService(existingId, payload);
                setConfig((prev) => ({
                  ...prev,
                  services: prev.services.map((s) => (s.id === updated.id ? updated : s)),
                }));
                // Sync group membership if changed
                const currentGrp = config.groups.find((g) =>
                  g.items.some((it) => it.serviceId === existingId)
                );
                const nextGrpId = targetGroupId || null;
                if ((currentGrp?.id || null) !== nextGrpId) {
                  if (currentGrp) {
                    const removed = await api.updateGroup(currentGrp.id, {
                      items: currentGrp.items.filter((it) => it.serviceId !== existingId),
                    });
                    setConfig((prev) => ({
                      ...prev,
                      groups: prev.groups.map((g) => (g.id === removed.id ? removed : g)),
                    }));
                  }
                  if (nextGrpId) {
                    const targetGrp = config.groups.find((g) => g.id === nextGrpId);
                    if (targetGrp && !targetGrp.items.some((it) => it.serviceId === existingId)) {
                      const added = await api.updateGroup(targetGrp.id, {
                        items: [
                          ...targetGrp.items,
                          { serviceId: existingId, waitForReady: true, delayMs: 300 },
                        ],
                      });
                      setConfig((prev) => ({
                        ...prev,
                        groups: prev.groups.map((g) => (g.id === added.id ? added : g)),
                      }));
                    }
                  }
                }
                showToast('服务配置已更新');
              } else {
                const created = await api.createService(payload);
                setConfig((prev) => ({
                  ...prev,
                  services: prev.services.some((s) => s.id === created.id)
                    ? prev.services.map((s) => (s.id === created.id ? created : s))
                    : [...prev.services, created],
                }));
                if (targetGroupId) {
                  const grp = config.groups.find((g) => g.id === targetGroupId);
                  if (grp && !grp.items.some((it) => it.serviceId === created.id)) {
                    const updatedGrp = await api.updateGroup(grp.id, {
                      items: [
                        ...grp.items,
                        { serviceId: created.id, waitForReady: true, delayMs: 300 },
                      ],
                    });
                    setConfig((prev) => ({
                      ...prev,
                      groups: prev.groups.map((g) => (g.id === updatedGrp.id ? updatedGrp : g)),
                    }));
                  }
                }
                setTarget({ kind: 'service', id: created.id });
                if (opts?.runSetupAfterCreate) {
                  void handleRunServiceSetup(created.id);
                } else {
                  showToast(
                    targetGroupId
                      ? `已创建服务「${created.name}」并加入分组`
                      : `已创建服务：${created.name}`
                  );
                }
              }
            } catch (err: unknown) {
              showToast(`保存服务失败: ${err instanceof Error ? err.message : String(err)}`, true);
              throw err;
            }
          }}
        />
      )}

      {groupModal.open && (
        <GroupEditorModal
          initial={groupModal.editing}
          services={config.services}
          onClose={() => setGroupModal({ open: false })}
          onSave={async (payload, existingId) => {
            try {
              if (existingId) {
                const updated = await api.updateGroup(existingId, payload);
                setConfig((prev) => ({
                  ...prev,
                  groups: prev.groups.map((g) => (g.id === updated.id ? updated : g)),
                }));
                showToast('自定义分组已更新');
              } else {
                const created = await api.createGroup(payload);
                setConfig((prev) => ({
                  ...prev,
                  groups: prev.groups.some((g) => g.id === created.id)
                    ? prev.groups.map((g) => (g.id === created.id ? created : g))
                    : [...prev.groups, created],
                }));
                setTarget({ kind: 'group', id: created.id });
                showToast(`已创建自定义分组：${created.name}`);
              }
            } catch (err: unknown) {
              showToast(`保存分组失败: ${err instanceof Error ? err.message : String(err)}`, true);
              throw err;
            }
          }}
        />
      )}

      {settingsModal.open && (
        <SettingsModal
          initialTab={settingsModal.tab}
          theme={theme}
          onChangeTheme={setTheme}
          typography={typography}
          onChangeTypography={setTypography}
          installedRuntimes={installedRuntimes}
          runtimeCatalog={runtimeCatalog}
          runtimeStorageDir={runtimeStorageDir}
          runtimeDownloads={runtimeDownloads}
          services={config.services}
          runtimes={runtimes}
          initialRuntimeTab={settingsModal.runtimeTab}
          initialRuntimeKind={settingsModal.runtimeKind}
          initialRuntimeServiceId={settingsModal.runtimeServiceId}
          onRefreshRuntimes={loadRuntimes}
          onBindRuntimeToService={async (sid, rt) => {
            const patch: Partial<ServiceConfig> =
              rt.kind === 'java'
                ? { javaRuntimeId: rt.id }
                : rt.kind === 'node'
                  ? { nodeRuntimeId: rt.id }
                  : rt.kind === 'gradle'
                    ? { gradleRuntimeId: rt.id }
                    : { mavenRuntimeId: rt.id };
            const updated = await api.updateService(sid, patch);
            setConfig((prev) => ({
              ...prev,
              services: prev.services.map((s) => (s.id === updated.id ? updated : s)),
            }));
            showToast(`已将 ${rt.name} 绑定到「${updated.name}」`);
          }}
          onUnbindRuntimeFromService={async (sid, kind) => {
            const patch =
              kind === 'java'
                ? { javaRuntimeId: null }
                : kind === 'node'
                  ? { nodeRuntimeId: null }
                  : kind === 'gradle'
                    ? { gradleRuntimeId: null }
                    : { mavenRuntimeId: null };
            const updated = await api.updateService(sid, patch as unknown as Partial<ServiceConfig>);
            setConfig((prev) => ({
              ...prev,
              services: prev.services.map((s) => (s.id === updated.id ? updated : s)),
            }));
            showToast(`已恢复「${updated.name}」为自动匹配运行环境`);
          }}
          initialFilterPort={settingsModal.filterPort}
          conflictPortCount={conflictByServiceId.size}
          onPortsChanged={(nextPorts, nextEffectivePorts) => {
            setPorts(nextPorts);
            if (nextEffectivePorts) setEffectivePorts(nextEffectivePorts);
          }}
          mcpEnabled={config.mcp?.enabled !== false}
          onMcpConfigChanged={(mcp) => setConfig((prev) => ({ ...prev, mcp }))}
          aiCliConfig={config.aiCli}
          onAiCliConfigChanged={(aiCli) => {
            setConfig((prev) => ({ ...prev, aiCli }));
            void api
              .getAiCliStatus()
              .then((res) => setDetectedAiClis(res.detected || []))
              .catch(() => {});
          }}
          npmRegistry={config.npmRegistry}
          onNpmRegistryChanged={(npmRegistry) =>
            setConfig((prev) => ({ ...prev, npmRegistry }))
          }
          currentVersion={appVersion}
          updateCheck={updateCheck}
          updateTask={updateTask}
          onUpdateCheckResult={setUpdateCheck}
          onUpdateTaskChange={setUpdateTask}
          onClose={() => {
            setSettingsModal((prev) => ({ ...prev, open: false }));
            void api
              .getAiCliStatus()
              .then((res) => setDetectedAiClis(res.detected || []))
              .catch(() => {});
          }}
        />
      )}

      {/* Subtle Toast Notification */}
      {toast && (
        <div
          className={`fixed bottom-9 left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-lg popover-surface text-xs max-w-[90vw] ${
            toast.isError
              ? 'border-[#f75464]/70 text-[#ffd6da] bg-[#2f1a1f]'
              : 'border-[#3574f0]/60 text-white'
          }`}
        >
          {toast.msg}
        </div>
      )}
    </div>
  );
}
export default App;
