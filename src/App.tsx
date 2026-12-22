import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Coffee,
  Cpu,
  Download,
  FileCode2,
  FolderOpen,
  HardDrive,
  Hexagon,
  Loader2,
  Search,
  Smartphone,
  Terminal,
  Zap,
} from 'lucide-react';
import type {
  AppConfig,
  ConfigLoadWarning,
  DetectedAiCli,
  GroupScenario,
  GroupScenarioParamItem,
  GroupScenarioRunRecord,
  PortInfo,
  RuntimeCatalogItem,
  RuntimeDownloadTask,
  RuntimeInstall,
  RuntimeKind,
  ServiceConfig,
  ServiceDependencyStatus,
  ServiceGroup,
  ServiceRuntime,
  UniAppToolsStatus,
  UpdateCheckResult,
  UpdateDownloadTask,
  WorkspaceSearchMode,
  WsServerMessage,
} from '../shared/types';
import { api } from './lib/api';
import { formatStartupDuration } from './lib/errorDiagnosis';
import { useI18n } from './lib/i18n';
import { LiveLogStore } from './lib/liveLogs';
import { resolveLogSourceRef } from './lib/logSourceResolver';
import type { LogSourceRef } from '../shared/logNavigation';
import {
  applyAccentSeed,
  applyMotionPreference,
  applyTheme,
  applyTypography,
  getSavedAccentSeed,
  getSavedMotionPreference,
  getSavedTheme,
  getSavedTypography,
  type AccentSeed,
  type AppTheme,
  type DisplayTypography,
  type MotionPreference,
} from './lib/theme';
import { ActivityRail } from './components/ActivityRail';
import {
  ModalPresence,
  SlidingSegmentedControl,
  useAnimatedPresence,
} from './components/FluidControls';
import { GroupWorkspaceView } from './components/GroupWorkspaceView';
import { WelcomeDashboard } from './components/WelcomeDashboard';
import { StatusBarFooter } from './components/StatusBarFooter';
import { TopRunBar, type ActiveTarget } from './components/TopRunBar';
import { ServicesSidebar } from './components/ServicesSidebar';
import { LogConsole } from './components/LogConsole';
import type { AddServicePrefill } from './components/AddServiceQuickModal';
import type { CodeNavigationTarget } from './components/GlobalCodeSearchModal';
import type { ServiceFileNavigationRequest } from './components/ServiceFilesPanel';
import type { SettingsTab } from './components/SettingsModal';

const ServiceFilesPanel = lazy(() =>
  import('./components/ServiceFilesPanel').then((m) => ({ default: m.ServiceFilesPanel }))
);
const GroupScenariosPanel = lazy(() =>
  import('./components/GroupScenariosPanel').then((m) => ({ default: m.GroupScenariosPanel }))
);
const McpHubPanel = lazy(() =>
  import('./components/McpHubPanel').then((m) => ({ default: m.McpHubPanel }))
);
const ServiceHealthPanel = lazy(() =>
  import('./components/ServiceHealthPanel').then((m) => ({ default: m.ServiceHealthPanel }))
);
const AddServiceQuickModal = lazy(() =>
  import('./components/AddServiceQuickModal').then((m) => ({ default: m.AddServiceQuickModal }))
);
const ServiceEditorModal = lazy(() =>
  import('./components/ServiceEditorModal').then((m) => ({ default: m.ServiceEditorModal }))
);
const GroupEditorModal = lazy(() =>
  import('./components/GroupEditorModal').then((m) => ({ default: m.GroupEditorModal }))
);
const CommandPalette = lazy(() =>
  import('./components/CommandPalette').then((m) => ({ default: m.CommandPalette }))
);
const GlobalCodeSearchModal = lazy(() =>
  import('./components/GlobalCodeSearchModal').then((m) => ({ default: m.GlobalCodeSearchModal }))
);
const SettingsModal = lazy(() =>
  import('./components/SettingsModal').then((m) => ({ default: m.SettingsModal }))
);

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

function LiveUptime({ startedAt }: { startedAt: number }) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    setNowMs(Date.now());
    const t = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(t);
  }, [startedAt]);
  return <>{formatUptime(startedAt, nowMs)}</>;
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
  const [logStore] = useState(() => new LiveLogStore());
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
  const [scenarioGroupId, setScenarioGroupId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<'console' | 'health' | 'scenarios' | 'mcp_hub'>('console');
  const [groupTab, setGroupTab] = useState<'console' | 'topology' | 'config'>('console');
  const [serviceTab, setServiceTab] = useState<'console' | 'files'>('console');
  const [selectedGroupPresetName, setSelectedGroupPresetName] = useState('');
  const [sidebarWidth, setSidebarWidth] = useState(() => {
    try {
      const saved = Number(localStorage.getItem('servicedeck.sidebar.width'));
      if (Number.isFinite(saved) && saved >= 210 && saved <= 460) return saved;
    } catch {
      // ignore storage errors
    }
    return 282;
  });
  const [isResizingSidebar, setIsResizingSidebar] = useState(false);
  const [toast, setToast] = useState<{ msg: string; isError?: boolean } | null>(null);
  const lastToastRef = useRef<{ msg: string; isError?: boolean } | null>(null);
  if (toast) lastToastRef.current = toast;
  const toastPresence = useAnimatedPresence(Boolean(toast), 130);
  const [detectedAiClis, setDetectedAiClis] = useState<DetectedAiCli[]>([]);
  const [uniAppStatus, setUniAppStatus] = useState<UniAppToolsStatus | null>(null);
  const [openingWeChat, setOpeningWeChat] = useState(false);
  const [configWarning, setConfigWarning] = useState<ConfigLoadWarning | null>(null);
  const [resettingConfig, setResettingConfig] = useState(false);
  const [theme, setTheme] = useState<AppTheme>(() => getSavedTheme());
  const [typography, setTypography] = useState<DisplayTypography>(() => getSavedTypography());
  const [motionPreference, setMotionPreference] = useState<MotionPreference>(() =>
    getSavedMotionPreference()
  );
  const [accentSeed, setAccentSeed] = useState<AccentSeed>(() => getSavedAccentSeed());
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
  const [codeSearchModal, setCodeSearchModal] = useState<{
    open: boolean;
    mode: WorkspaceSearchMode;
    initialQuery: string;
  }>({ open: false, mode: 'text', initialQuery: '' });
  const [fileNavRequest, setFileNavRequest] = useState<
    (ServiceFileNavigationRequest & { serviceId: string }) | null
  >(null);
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

  const openCodeSearch = useCallback((mode: WorkspaceSearchMode = 'text', explicitQuery?: string) => {
    let initialQuery = explicitQuery ?? '';
    if (explicitQuery === undefined && mode !== 'files') {
      const sel = window.getSelection?.()?.toString().trim() || '';
      if (sel && sel.length <= 140 && !sel.includes('\n')) {
        initialQuery = sel;
      }
    }
    setPaletteOpen(false);
    setCodeSearchModal({ open: true, mode, initialQuery });
  }, []);

  const handleOpenCodeLocation = useCallback((loc: CodeNavigationTarget) => {
    setActiveTab('console');
    setTarget({ kind: 'service', id: loc.serviceId });
    setServiceTab('files');
    setFileNavRequest({
      serviceId: loc.serviceId,
      path: loc.path,
      line: loc.line,
      column: loc.column,
      matchLength: loc.matchLength,
      nonce: Date.now() + Math.random(),
    });
  }, []);

  const handleOpenLogSourceRef = useCallback(
    (originServiceId: string, ref: LogSourceRef) => {
      void resolveLogSourceRef(originServiceId, ref, config.services).then((resolved) => {
        if (resolved) {
          handleOpenCodeLocation({
            serviceId: resolved.serviceId,
            path: resolved.path,
            line: resolved.line,
            column: resolved.column,
          });
        } else {
          showToast(
            tr(
              `未在工作区找到 ${ref.fileName}，可按 Ctrl+P 全局定位`,
              `${ref.fileName} not found in workspace (try Ctrl+P)`
            ),
            true
          );
        }
      });
    },
    [config.services, handleOpenCodeLocation, showToast, tr]
  );

  // Global keyboard shortcuts: Ctrl+K (Palette), Ctrl+Shift+F (Find in Files), Ctrl+Shift+E (Endpoints), Ctrl+P (Go to File)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (!mod) return;
      const key = e.key.toLowerCase();
      if (key === 'k' && !e.shiftKey) {
        e.preventDefault();
        setCodeSearchModal((prev) => (prev.open ? { ...prev, open: false } : prev));
        setPaletteOpen((v) => !v);
      } else if (e.shiftKey && key === 'f') {
        e.preventDefault();
        openCodeSearch('text');
      } else if (e.shiftKey && key === 'e') {
        e.preventDefault();
        openCodeSearch('endpoints');
      } else if (!e.shiftKey && key === 'p') {
        e.preventDefault();
        openCodeSearch('files');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [openCodeSearch]);

  // Load initial state
  const loadBootstrap = useCallback(async () => {
    try {
      const data = await api.bootstrap();
      setConfig(data.config);
      setRuntimes(data.runtimes);
      setConfigWarning(data.configWarning ?? null);
      void api.getUniAppStatus().then(setUniAppStatus).catch(() => {});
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
    applyMotionPreference(motionPreference);
  }, [motionPreference]);

  useEffect(() => {
    applyAccentSeed(accentSeed);
  }, [accentSeed]);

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

  useEffect(() => logStore.attach(), [logStore]);

  // Log history tracking & incremental gap-fill after WebSocket reconnect
  const fetchedIdsRef = useRef<Set<string>>(new Set());
  const targetRef = useRef<ActiveTarget>(null);
  const groupsRef = useRef<ServiceGroup[]>([]);

  useEffect(() => {
    targetRef.current = target;
  }, [target]);

  useEffect(() => {
    groupsRef.current = config.groups;
  }, [config.groups]);

  const fetchServiceLogs = useCallback(
    async (serviceId: string, opts?: { incremental?: boolean }) => {
      if (!serviceId) return;
      const outcome = await logStore.syncHistory(
        serviceId,
        (afterId) => api.getLogs(serviceId, afterId ? { afterId } : undefined),
        opts
      );
      if (outcome === 'ok') {
        fetchedIdsRef.current.add(serviceId);
      } else if (outcome === 'error' && opts?.incremental) {
        // Leave out of fetchedIdsRef so re-selecting or reconnecting retries automatically
        fetchedIdsRef.current.delete(serviceId);
      }
    },
    [logStore]
  );

  // WebSocket live log & status subscription
  useEffect(() => {
    let ws: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let statusTimer: ReturnType<typeof setTimeout> | undefined;
    let portTimer: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;
    let hadDisconnect = false;
    const pendingStatuses = new Map<string, ServiceRuntime>();
    const lastStatuses = new Map<string, ServiceRuntime['status']>();

    const flushStatuses = () => {
      clearTimeout(statusTimer);
      statusTimer = undefined;
      if (pendingStatuses.size === 0) return;
      const updates = Object.fromEntries(pendingStatuses);
      pendingStatuses.clear();
      setRuntimes((prev) => ({ ...prev, ...updates }));
    };

    const schedulePorts = (delay: number) => {
      if (portTimer !== undefined) return;
      portTimer = setTimeout(() => {
        portTimer = undefined;
        refreshPorts();
      }, delay);
    };

    const syncLogsIncremental = () => {
      const syncIds = new Set<string>([
        ...fetchedIdsRef.current,
        ...logStore.activeSyncIds(),
      ]);
      const curTarget = targetRef.current;
      if (curTarget?.kind === 'service') {
        syncIds.add(curTarget.id);
      } else if (curTarget?.kind === 'group') {
        const grp = groupsRef.current.find((g) => g.id === curTarget.id);
        if (grp) {
          for (const it of grp.items) syncIds.add(it.serviceId);
        }
      }
      for (const sid of syncIds) {
        void fetchServiceLogs(sid, { incremental: true });
      }
    };

    const connect = () => {
      if (disposed) return;
      let receivedSnapshot = false;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(`${proto}//${window.location.host}/ws`);

      ws.onopen = () => {
        setWsConnected(true);
        if (hadDisconnect) {
          hadDisconnect = false;
          void loadBootstrap();
          syncLogsIncremental();
        }
      };
      ws.onmessage = (ev) => {
        if (disposed) return;
        try {
          const msg = JSON.parse(ev.data) as WsServerMessage;
          if (msg.type === 'snapshot') {
            clearTimeout(statusTimer);
            statusTimer = undefined;
            pendingStatuses.clear();
            lastStatuses.clear();
            for (const runtime of Object.values(msg.runtimes)) {
              lastStatuses.set(runtime.serviceId, runtime.status);
            }
            setRuntimes(msg.runtimes);
            if (receivedSnapshot) {
              // Server sent a mid-stream resync snapshot (e.g., broadcast lag): backfill any missed log lines.
              logStore.flush(true);
              syncLogsIncremental();
            }
            receivedSnapshot = true;
          } else if (msg.type === 'status') {
            const { serviceId, status } = msg.runtime;
            const changedStatus = lastStatuses.get(serviceId) !== status;
            lastStatuses.set(serviceId, status);
            pendingStatuses.set(serviceId, msg.runtime);
            if (changedStatus) {
              flushStatuses();
              if (status === 'running' || status === 'stopped' || status === 'error') {
                schedulePorts(500);
              }
            } else {
              statusTimer ??= setTimeout(flushStatuses, 250);
            }
          } else if (msg.type === 'logs') {
            logStore.receive(msg.serviceId, msg.entries);
          } else if (msg.type === 'logs_cleared') {
            logStore.clear(msg.serviceId);
          } else if (msg.type === 'config_updated') {
            setConfig(msg.config);
            schedulePorts(250);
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
        if (disposed) return;
        logStore.flush(true);
        flushStatuses();
        setWsConnected(false);
        hadDisconnect = true;
        reconnectTimer = setTimeout(connect, 1500);
      };
    };

    connect();
    return () => {
      disposed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      clearTimeout(statusTimer);
      clearTimeout(portTimer);
      ws?.close();
    };
  }, [fetchServiceLogs, loadBootstrap, loadRuntimes, logStore, refreshPorts, showToast]);

  // Fetch initial scrollback when selecting a service or group (retries automatically if a prior attempt failed)
  useEffect(() => {
    if (!target) return;
    if (target.kind === 'service') {
      if (!fetchedIdsRef.current.has(target.id)) {
        void fetchServiceLogs(target.id);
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
            void fetchServiceLogs(it.serviceId);
          }
        }
      }
    }
  }, [target, config.groups, fetchServiceLogs]);

  // Resizable sidebar drag handler
  const startResizingSidebar = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = sidebarWidth;
    let latestW = startW;
    setIsResizingSidebar(true);
    const prevCursor = document.body.style.cursor;
    const prevSelect = document.body.style.userSelect;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    const onMove = (ev: MouseEvent) => {
      latestW = Math.min(460, Math.max(210, startW + ev.clientX - startX));
      setSidebarWidth(latestW);
    };
    const onUp = () => {
      setIsResizingSidebar(false);
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevSelect;
      try {
        localStorage.setItem('servicedeck.sidebar.width', String(latestW));
      } catch {
        // ignore storage errors
      }
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const resetSidebarWidth = () => {
    setSidebarWidth(282);
    try {
      localStorage.setItem('servicedeck.sidebar.width', '282');
    } catch {
      // ignore storage errors
    }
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
    if (scenarioGroupId) {
      const explicit = config.groups.find((g) => g.id === scenarioGroupId);
      if (explicit) return explicit;
    }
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
  }, [scenarioGroupId, target, config.groups]);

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
          logStore.clear(svc.id);
          fetchedIdsRef.current.delete(svc.id);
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

  const activeRuntime = activeService ? runtimes[activeService.id] : undefined;
  const activeServiceRunning =
    activeRuntime?.status === 'running' || activeRuntime?.status === 'starting';
  const activePortUrl =
    activeRuntime?.entryUrl ||
    activeRuntime?.detectedUrls?.find(
      (url) => url.startsWith(`http://127.0.0.1:${activeRuntime.detectedPort}`) || url.startsWith(`http://localhost:${activeRuntime.detectedPort}`)
    ) ||
    activeRuntime?.detectedUrls?.[0];
  const activeServiceConflict = activeService ? conflictByServiceId.get(activeService.id) : undefined;
  const activeDepStatus = activeService ? depStatusByService[activeService.id] : undefined;
  const activeServiceIds = useMemo(
    () => activeService ? [activeService.id] : [],
    [activeService?.id]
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

  const effectiveRailTab: 'console' | 'health' | 'scenarios' | 'mcp_hub' = activeTab;
  const mcpHubServerCount = config.mcpHub?.servers?.length || 0;
  const conflictServiceIds = useMemo(
    () => new Set(conflictByServiceId.keys()),
    [conflictByServiceId]
  );
  const unhealthyServiceCount = useMemo(
    () =>
      config.services.filter((s) => {
        const rt = runtimes[s.id];
        return (
          rt?.status === 'error' ||
          rt?.readiness?.status === 'timeout' ||
          (rt?.status === 'running' && rt.errorCount > 0)
        );
      }).length,
    [config.services, runtimes]
  );
  // Services sidebar belongs strictly to Console; Health, Scenarios & MCP Hub are dedicated workspaces
  const showServicesSidebar = activeTab === 'console';
  const hasSettingsNotice =
    Boolean(updateCheck?.hasUpdate) ||
    conflictByServiceId.size > 0 ||
    downloadingRuntimeCount > 0;

  return (
    <div className="h-screen w-screen flex flex-col bg-[var(--surface-0)] text-[var(--text-primary)] p-2 gap-2 overflow-hidden">
      {/* Top Fluid Floating Run Configuration Bar */}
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
          if (activeTab === 'scenarios' && t?.kind === 'group') {
            setScenarioGroupId(t.id);
          }
          if (activeTab === 'console') {
            setGroupTab('console');
          }
        }}
        onSelectServicePreset={(sid, pid) => void handleSelectServicePreset(sid, pid)}
        onSelectGroupPresetName={setSelectedGroupPresetName}
        onRunTarget={handleRunTarget}
        onRestartTarget={handleRestartTarget}
        onStopTarget={handleStopTarget}
        onOpenNewService={() => setAddQuickModal({ open: true, defaultGroupId: null })}
        onOpenPalette={() => setPaletteOpen(true)}
        onOpenCodeSearch={(mode) => openCodeSearch(mode || 'text')}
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
        <div className="sd-panel-enter shrink-0 px-4 py-2.5 rounded-2xl bg-[var(--err-container)] border border-[#f75464]/35 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex items-start gap-2.5 min-w-0 flex-1">
            <AlertTriangle className="w-4 h-4 text-[var(--err-text)] shrink-0 mt-0.5" />
            <div className="min-w-0">
              <div className="font-semibold text-[var(--err-text)]">
                配置文件加载异常（已禁止覆盖原文件）：{configWarning.message}
              </div>
              <div className="text-[11px] text-[var(--text-secondary)] mt-0.5 break-all">
                路径：<span className="font-mono">{configWarning.path}</span> ·{' '}
                {configWarning.recoveryHint}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void loadBootstrap()}
              className="sd-press px-3 h-7 rounded-full bg-[var(--surface-2)] hover:bg-[var(--surface-hover)] text-[var(--text-primary)] text-[11px] font-medium cursor-pointer"
            >
              重新检查
            </button>
            <button
              type="button"
              disabled={resettingConfig}
              onClick={() => void handleResetCorruptedConfig()}
              className="sd-press sd-solid-cta px-3.5 h-7 rounded-full bg-[#d93f4c] hover:bg-[#eb4f5c] disabled:opacity-50 text-white text-[11px] font-medium cursor-pointer"
            >
              {resettingConfig ? '备份并重置中...' : '备份损坏文件并重置'}
            </button>
          </div>
        </div>
      )}

      {/* Main Split Floating Workspace with Primary Left Activity Rail */}
      <div className="flex-1 flex min-h-0 overflow-hidden">
        <div className="shrink-0 mr-2 flex">
          <ActivityRail
            effectiveRailTab={effectiveRailTab}
            unhealthyServiceCount={unhealthyServiceCount}
            scenarioCount={activeScenarioGroup?.scenarios?.length || 0}
            mcpHubServerCount={mcpHubServerCount}
            conflictCount={conflictByServiceId.size}
            downloadingRuntimeCount={downloadingRuntimeCount}
            hasSettingsNotice={hasSettingsNotice}
            latestUpdateVersion={updateCheck?.hasUpdate ? updateCheck.latestVersion : undefined}
            onSelectConsole={() => setActiveTab('console')}
            onSelectHealth={() => setActiveTab('health')}
            onSelectScenarios={() => {
              if (!scenarioGroupId && activeScenarioGroup) {
                setScenarioGroupId(activeScenarioGroup.id);
              }
              setActiveTab('scenarios');
            }}
            onSelectMcpHub={() => setActiveTab('mcp_hub')}
            onOpenPorts={() =>
              setSettingsModal({
                open: true,
                tab: 'ports',
                runtimeTab: 'installed',
                runtimeKind: 'all',
                runtimeServiceId: activeService?.id || null,
              })
            }
            onOpenSettings={() => {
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
          />
        </div>

        <div
          data-resizing={isResizingSidebar ? 'true' : 'false'}
          aria-hidden={!showServicesSidebar}
          style={{
            width: showServicesSidebar ? `${sidebarWidth + 8}px` : '0px',
            opacity: showServicesSidebar ? 1 : 0,
            transform: showServicesSidebar ? 'none' : 'translateX(-8px)',
            pointerEvents: showServicesSidebar ? undefined : 'none',
          }}
          className="sd-sidebar-dock shrink-0 h-full flex items-stretch overflow-hidden"
        >
          <ServicesSidebar
            config={config}
            runtimes={runtimes}
            effectivePorts={effectivePorts}
            target={target}
            width={sidebarWidth}
            onSelectTarget={(t) => {
              setTarget(t);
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
              setScenarioGroupId(grp.id);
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

          {/* Subtle Floating Pill Drag Resizer (8px gap slot) */}
          <div
            onMouseDown={startResizingSidebar}
            onDoubleClick={resetSidebarWidth}
            title="拖动调整侧栏宽度（双击恢复默认宽度）"
            className="group w-2 shrink-0 cursor-col-resize flex items-center justify-center z-10"
          >
            <div
              className={`w-[3px] rounded-full transition-all duration-150 ${
                isResizingSidebar
                  ? 'h-14 bg-[var(--accent)]'
                  : 'h-10 bg-transparent group-hover:bg-[var(--accent)]/80'
              }`}
            />
          </div>
        </div>

        {/* Right Floating Detail & Log Console Surface */}
        <main className="flex-1 flex flex-col min-w-0 min-h-0 rounded-[20px] bg-[var(--surface-1)] shadow-[var(--shadow-card)] overflow-hidden">
          {activeTab === 'health' ? (
            <div key="stage-health" className="sd-stage-enter flex-1 flex flex-col min-w-0 min-h-0">
              <Suspense
                fallback={
                  <div className="flex-1 flex items-center justify-center text-xs text-[#8d94a3]">
                    <Loader2 className="w-4 h-4 animate-spin mr-2 text-[#56a8f5]" />
                    正在加载服务健康度面板...
                  </div>
                }
              >
                <ServiceHealthPanel
                  services={config.services}
                  runtimes={runtimes}
                  effectivePorts={effectivePorts}
                  conflictServiceIds={conflictServiceIds}
                  onJumpToService={(sid) => {
                    setTarget({ kind: 'service', id: sid });
                    setActiveTab('console');
                  }}
                  onShowToast={showToast}
                />
              </Suspense>
            </div>
          ) : activeTab === 'mcp_hub' ? (
            <div key="stage-mcp-hub" className="sd-stage-enter flex-1 flex flex-col min-w-0 min-h-0">
              <Suspense
                fallback={
                  <div className="flex-1 flex items-center justify-center text-xs text-[#8d94a3]">
                    <Loader2 className="w-4 h-4 animate-spin mr-2 text-[#56a8f5]" />
                    正在加载 MCP Hub...
                  </div>
                }
              >
                <McpHubPanel
                  mcpEnabled={config.mcp?.enabled !== false}
                  mcpMode={config.mcp?.mode}
                  onMcpConfigChanged={(mcp) => setConfig((prev) => ({ ...prev, mcp }))}
                  onOpenBuiltinMcpSettings={() => setSettingsModal({ open: true, tab: 'mcp' })}
                  onShowToast={showToast}
                />
              </Suspense>
            </div>
          ) : activeTab === 'scenarios' ? (
            <div key="stage-scenarios" className="sd-stage-enter flex-1 flex flex-col min-w-0 min-h-0">
              <Suspense
                fallback={
                  <div className="flex-1 flex items-center justify-center text-xs text-[#8d94a3]">
                    <Loader2 className="w-4 h-4 animate-spin mr-2 text-[#56a8f5]" />
                    正在加载场景测试工作台...
                  </div>
                }
              >
                <GroupScenariosPanel
              groups={config.groups}
              selectedGroup={activeScenarioGroup}
              services={config.services}
              runtimes={runtimes}
              effectivePorts={effectivePorts}
              logStore={logStore}
              runsByGroup={groupScenarioRunsByGroup}
              aiCliLabel={configuredAiCliLabel}
              onSelectGroup={(gid) => setScenarioGroupId(gid)}
              onCreateGroup={() => setGroupModal({ open: true, editing: null })}
              onGroupCreated={(created) => {
                setConfig((prev) => ({
                  ...prev,
                  groups: prev.groups.some((g) => g.id === created.id)
                    ? prev.groups.map((g) => (g.id === created.id ? created : g))
                    : [...prev.groups, created],
                }));
                setScenarioGroupId(created.id);
              }}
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
            </Suspense>
            </div>
          ) : activeService ? (
            <>
              {/* Service Hero Status Card & Sliding View Switcher */}
              <div
                key={`hero-svc-${activeService.id}`}
                className={`sd-substage-enter shrink-0 mx-2.5 mt-2.5 px-3.5 py-2.5 rounded-[16px] border border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-2.5 ${
                  activeRuntime?.status === 'running'
                    ? 'sd-hero-running'
                    : activeRuntime?.status === 'error'
                      ? 'sd-hero-error'
                      : activeRuntime?.status === 'starting'
                        ? 'sd-hero-starting'
                        : 'sd-hero-neutral'
                }`}
              >
                <div className="flex items-center gap-2.5 min-w-0 flex-wrap">
                  <div className="w-8 h-8 rounded-xl bg-[var(--surface-3)] flex items-center justify-center shrink-0">
                    {activeService.type === 'spring' ? (
                      <Coffee className="w-4 h-4 text-[#6aab73]" />
                    ) : activeService.type === 'node' ? (
                      <Hexagon className="w-4 h-4 text-[#f0c674]" />
                    ) : (
                      <Cpu className="w-4 h-4 text-[#56a8f5]" />
                    )}
                  </div>
                  <h1 className="text-[14px] font-semibold text-[var(--text-primary)] truncate">
                    {activeService.name}
                  </h1>

                  {/* Status Pill */}
                  <span
                    className={`px-2.5 py-0.5 rounded-full text-[11px] font-semibold inline-flex items-center gap-1.5 ${
                      activeRuntime?.status === 'running'
                        ? 'bg-[var(--ok-container)] text-[var(--ok-text)]'
                        : activeRuntime?.status === 'starting'
                          ? 'bg-[var(--primary-container)] text-[var(--on-primary-container)]'
                          : activeRuntime?.status === 'error'
                            ? 'bg-[var(--err-container)] text-[var(--err-text)]'
                            : 'bg-[var(--surface-3)] text-[var(--text-secondary)]'
                    }`}
                  >
                    <span
                      className={`w-1.5 h-1.5 rounded-full ${
                        activeRuntime?.status === 'running'
                          ? 'bg-[var(--ok-text)] animate-pulse-dot'
                          : activeRuntime?.status === 'starting'
                            ? 'bg-[var(--accent)] animate-pulse-dot'
                            : activeRuntime?.status === 'error'
                              ? 'bg-[var(--err-text)]'
                              : 'bg-[var(--text-muted)]'
                      }`}
                    />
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
                    <div className="hidden md:flex items-center gap-1.5 text-[11px] text-[var(--text-secondary)] font-mono">
                      {activeRuntime.pid && (
                        <span className="px-2 py-0.5 rounded-full bg-[var(--surface-3)] tabular-nums">
                          {activeRuntime.wslDistro ? 'WSL PID' : 'PID'} {activeRuntime.pid}
                        </span>
                      )}
                      {activeRuntime.startedAt && (
                        <span className="px-2 py-0.5 rounded-full bg-[var(--surface-3)] tabular-nums">
                          <LiveUptime startedAt={activeRuntime.startedAt} />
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
                              className="px-2 py-0.5 rounded-full bg-[var(--ok-container)] text-[var(--ok-text)] inline-flex items-center gap-1 tabular-nums"
                            >
                              <Zap className="w-3 h-3" />
                              <span>{label}</span>
                              {diffSec && (
                                <span
                                  className={
                                    diffMs! < 0 ? 'text-[var(--ok-text)]' : 'text-[var(--warn-text)]'
                                  }
                                >
                                  ({diffSec})
                                </span>
                              )}
                            </span>
                          );
                        })()}
                      {activeRuntime.memoryMb !== undefined && (
                        <span className="px-2 py-0.5 rounded-full bg-[var(--surface-3)] tabular-nums">
                          {activeRuntime.memoryMb} MB
                        </span>
                      )}
                    </div>
                  )}

                  {/* Always-Visible Live Listening Port Chip */}
                  {activeServiceRunning && activeRuntime?.detectedPort && (
                    <a
                      href={activePortUrl}
                      target={activePortUrl ? '_blank' : undefined}
                      rel="noopener noreferrer"
                      title={activePortUrl
                        ? tr(`打开 ${activePortUrl}`, `Open ${activePortUrl}`)
                        : tr(`当前监听端口 :${activeRuntime.detectedPort}`, `Listening on :${activeRuntime.detectedPort}`)}
                      className="px-2 py-0.5 rounded-full bg-[var(--primary-container)] text-[var(--on-primary-container)] text-[11px] font-mono font-medium shrink-0 tabular-nums [&[href]]:hover:brightness-110"
                    >
                      :{activeRuntime.detectedPort}
                    </a>
                  )}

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
                        className="sd-press px-2.5 py-0.5 rounded-full bg-[var(--surface-3)] hover:bg-[var(--surface-hover)] text-[var(--text-primary)] text-[11px] font-mono inline-flex items-center gap-1 cursor-pointer"
                      >
                        <HardDrive className="w-3 h-3 text-[var(--ok-text)]" />
                        <span>{activeServiceRuntimeState.matched.name}</span>
                      </button>
                    ) : (
                      <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-[var(--warn-container)] text-[var(--warn-text)] text-[11px]">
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
                          className="sd-press ml-0.5 px-2 py-[1px] rounded-full bg-[var(--surface-2)] hover:bg-[var(--surface-hover)] text-[var(--text-primary)] inline-flex items-center gap-0.5 cursor-pointer"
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
                          className="sd-press sd-solid-cta px-2 py-[1px] rounded-full bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white inline-flex items-center gap-0.5 cursor-pointer"
                        >
                          <Download className="w-3 h-3" />
                          一键下载
                        </button>
                      </div>
                    ))}

                  {/* uni-app Missing Kernel Quick-Fix & WeChat DevTools Launch Pill */}
                  {activeService.uniapp && (
                    <>
                      {activeService.uniapp.projectKind === 'hbuilderx' &&
                        uniAppStatus &&
                        (() => {
                          const targetVer = activeService.uniapp!.vueVersion || '3';
                          const kernel = uniAppStatus.kernels.find(
                            (k) => k.vueVersion === targetVer
                          );
                          if (kernel?.installed) return null;
                          return (
                            <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-[var(--warn-container)] text-[var(--warn-text)] text-[11px]">
                              <AlertTriangle className="w-3 h-3 shrink-0" />
                              <span>缺少 uni-app Vue {targetVer} 内核</span>
                              <button
                                type="button"
                                onClick={() =>
                                  setSettingsModal({
                                    open: true,
                                    tab: 'uniapp',
                                  })
                                }
                                className="sd-press sd-solid-cta ml-0.5 px-2 py-[1px] rounded-full bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white inline-flex items-center gap-0.5 cursor-pointer"
                              >
                                <Download className="w-3 h-3" />
                                一键下载内核
                              </button>
                            </div>
                          );
                        })()}
                      {activeService.uniapp.platform === 'mp-weixin' && (
                        <button
                          type="button"
                          disabled={openingWeChat}
                          onClick={async () => {
                            setOpeningWeChat(true);
                            try {
                              const res = await api.openWeChatDevTools(activeService.id);
                              showToast(res.message);
                            } catch (err: unknown) {
                              showToast(
                                err instanceof Error ? err.message : String(err),
                                true
                              );
                            } finally {
                              setOpeningWeChat(false);
                            }
                          }}
                          title={tr(
                            '使用微信开发者工具打开当前小程序构建目录',
                            'Open compiled mini-program output in WeChat DevTools'
                          )}
                          className="sd-press px-2.5 py-0.5 rounded-full bg-[var(--ok-container)] hover:brightness-110 disabled:opacity-50 text-[var(--ok-text)] text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer shrink-0"
                        >
                          {openingWeChat ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : (
                            <Smartphone className="w-3 h-3" />
                          )}
                          <span>{tr('微信开发者工具', 'WeChat DevTools')}</span>
                        </button>
                      )}
                    </>
                  )}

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
                      className="sd-press px-2.5 py-0.5 rounded-full bg-[var(--warn-container)] hover:brightness-110 text-[var(--warn-text)] text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer"
                    >
                      <AlertTriangle className="w-3 h-3" />
                      端口 {activeServiceConflict.port} 被 {activeServiceConflict.processName} 占用
                    </button>
                  )}

                  {/* Active Setup Progress Indicator (only while actively preparing) */}
                  {activeRuntime?.preparing && (
                    <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-[var(--primary-container)] text-[var(--on-primary-container)] text-[11px]">
                      <Loader2 className="w-3 h-3 animate-spin shrink-0" />
                      <span>{tr('正在安装依赖 / 准备环境...', 'Preparing dependencies...')}</span>
                      <button
                        type="button"
                        onClick={() => void handleStopService(activeService.id)}
                        className="sd-press ml-0.5 px-2 py-[1px] rounded-full bg-[var(--err-container)] text-[var(--err-text)] text-[10.5px] font-medium cursor-pointer"
                      >
                        {tr('终止', 'Stop')}
                      </button>
                    </div>
                  )}

                  {/* Stop / Runtime Error Pill */}
                  {activeRuntime?.lastError && (
                    <span
                      title={activeRuntime.lastError}
                      className="px-2.5 py-0.5 rounded-full bg-[var(--err-container)] text-[var(--err-text)] text-[11px] inline-flex items-center gap-1 max-w-[320px] truncate"
                    >
                      <AlertTriangle className="w-3 h-3 shrink-0" />
                      <span className="truncate">{activeRuntime.lastError}</span>
                    </span>
                  )}
                </div>

                <div className="ml-auto flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => openCodeSearch('text')}
                    title={tr('搜索代码、接口和文件 (Ctrl+Shift+F)', 'Search code, endpoints and files (Ctrl+Shift+F)')}
                    className="sd-press inline-flex h-7 items-center gap-1.5 px-3 rounded-full bg-[var(--primary-container)] text-[var(--on-primary-container)] hover:brightness-110 text-xs font-medium cursor-pointer"
                  >
                    <Search className="w-3.5 h-3.5" />
                    {tr('搜索', 'Search')}
                  </button>
                  <SlidingSegmentedControl
                    value={serviceTab}
                    onChange={setServiceTab}
                    ariaLabel="单服务视图切换"
                    className="shrink-0"
                    buttonClassName="px-3 py-1 text-xs"
                    options={[
                      {
                        value: 'console',
                        label: (
                          <>
                            <Terminal className="w-3.5 h-3.5" />
                            <span>{tr('控制台', 'Console')}</span>
                          </>
                        ),
                      },
                      {
                        value: 'files',
                        label: (
                          <>
                            <FileCode2 className="w-3.5 h-3.5" />
                            <span>{tr('文件编辑', 'Files')}</span>
                          </>
                        ),
                      },
                    ]}
                  />
                </div>
              </div>

              {/* Body: Console OR Built-in Workspace File Editor */}
              <div
                key={`svc-body-${serviceTab}`}
                className="sd-substage-enter flex-1 min-h-0 flex flex-col"
              >
                {serviceTab === 'files' ? (
                  <Suspense
                    fallback={
                      <div className="h-full flex items-center justify-center text-xs text-[#8d94a3]">
                        <Loader2 className="w-4 h-4 animate-spin mr-2 text-[#56a8f5]" />
                        正在加载工作区文件编辑器...
                      </div>
                    }
                  >
                    <ServiceFilesPanel
                      service={activeService}
                      isRunning={activeServiceRunning}
                      fontSize={typography.logFontSize}
                      navigationRequest={
                        fileNavRequest && fileNavRequest.serviceId === activeService.id
                          ? fileNavRequest
                          : null
                      }
                      onRestartService={() => handleRestartService(activeService.id)}
                      onShowToast={showToast}
                    />
                  </Suspense>
                ) : (
                  <LogConsole
                    logStore={logStore}
                    mode="single"
                    consoleId={activeService.id}
                    serviceNameMap={serviceNameMap}
                    activeServiceIds={activeServiceIds}
                    canSendStdin={activeServiceRunning}
                    onSendStdin={(txt) => void api.sendStdin(activeService.id, txt)}
                    onClear={() => void api.clearLogs(activeService.id)}
                    onOpenSourceRef={handleOpenLogSourceRef}
                    onSearchInCode={(mode, query) => openCodeSearch(mode, query)}
                    exportFileName={activeService.name}
                    fontSize={typography.logFontSize}
                    onChangeFontSize={(next) =>
                      setTypography((prev) => ({ ...prev, logFontSize: next }))
                    }
                    diagnosisService={activeService}
                    diagnosisRuntime={activeRuntime}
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
            <div
              key={`stage-grp-${activeGroup.id}`}
              className="sd-stage-enter flex-1 flex flex-col min-w-0 min-h-0"
            >
              <GroupWorkspaceView
                activeGroup={activeGroup}
                services={config.services}
                runtimes={runtimes}
                effectivePorts={effectivePorts}
                logStore={logStore}
                serviceNameMap={serviceNameMap}
                selectedGroupPresetName={selectedGroupPresetName}
                groupTab={groupTab}
                logFontSize={typography.logFontSize}
                onChangeGroupTab={setGroupTab}
                onOpenScenarios={() => {
                  setScenarioGroupId(activeGroup.id);
                  setActiveTab('scenarios');
                }}
                onEditGroup={(grp) => setGroupModal({ open: true, editing: grp })}
                onJumpToService={(sid) => {
                  setTarget({ kind: 'service', id: sid });
                  setActiveTab('console');
                }}
                onOpenSourceRef={handleOpenLogSourceRef}
                onSearchInCode={(mode, query) => openCodeSearch(mode, query)}
                onSaveGroup={async (gid, patch) => {
                  const updated = await api.updateGroup(gid, patch);
                  setConfig((prev) => ({
                    ...prev,
                    groups: prev.groups.map((g) => (g.id === updated.id ? updated : g)),
                  }));
                  showToast('分组配置已保存');
                }}
                onChangeLogFontSize={(next) =>
                  setTypography((prev) => ({ ...prev, logFontSize: next }))
                }
                onShowToast={showToast}
              />
            </div>
          ) : (
            <div key="stage-welcome" className="sd-stage-enter flex-1 flex flex-col min-w-0 min-h-0">
              <WelcomeDashboard
                onInstallDemo={() => void handleInstallDemo()}
                onAddService={() => setAddQuickModal({ open: true, defaultGroupId: null })}
              />
            </div>
          )}
        </main>
      </div>

      {/* IntelliJ-style Bottom Status Bar */}
      <StatusBarFooter
        wsConnected={wsConnected}
        runningCount={globalSummary.running}
        totalServices={config.services.length}
        errorCount={globalSummary.errors}
        warnCount={globalSummary.warns}
        activeService={activeService}
        appVersion={appVersion}
        updateCheck={updateCheck}
        onCopyCwd={(cwd) => {
          void navigator.clipboard.writeText(cwd);
          showToast('已复制工作目录路径');
        }}
        onOpenUpdateModal={() => setSettingsModal({ open: true, tab: 'update' })}
      />

      <Suspense fallback={null}>
      {/* Command Palette */}
      <ModalPresence open={paletteOpen}>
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
            onOpenCodeSearch={(mode) => openCodeSearch(mode)}
          />
        )}
      </ModalPresence>

      {/* Global IDEA-Style Code / Endpoint / File Search Modal */}
      <ModalPresence open={codeSearchModal.open}>
        {codeSearchModal.open && (
          <GlobalCodeSearchModal
            config={config}
            activeTarget={target}
            initialMode={codeSearchModal.mode}
            initialQuery={codeSearchModal.initialQuery}
            fontSize={typography.logFontSize}
            onClose={() => setCodeSearchModal((prev) => ({ ...prev, open: false }))}
            onOpenLocation={handleOpenCodeLocation}
            onShowToast={showToast}
          />
        )}
      </ModalPresence>

      {/* Modals & Drawers */}
      <ModalPresence open={addQuickModal.open}>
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
      </ModalPresence>

      <ModalPresence open={serviceModal.open}>
        {serviceModal.open && (
          <ServiceEditorModal
          initial={serviceModal.editing}
          prefill={serviceModal.prefill}
          installedRuntimes={installedRuntimes}
          groups={config.groups}
          services={config.services}
          defaultGroupId={serviceModal.defaultGroupId}
          depStatus={
            serviceModal.editing ? depStatusByService[serviceModal.editing.id] || null : null
          }
          isPreparing={
            serviceModal.editing ? Boolean(runtimes[serviceModal.editing.id]?.preparing) : false
          }
          logStore={logStore}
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
      </ModalPresence>

      <ModalPresence open={groupModal.open}>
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
      </ModalPresence>

      <ModalPresence open={settingsModal.open}>
        {settingsModal.open && (
          <SettingsModal
          initialTab={settingsModal.tab}
          theme={theme}
          onChangeTheme={setTheme}
          typography={typography}
          onChangeTypography={setTypography}
          motionPreference={motionPreference}
          onChangeMotionPreference={setMotionPreference}
          accentSeed={accentSeed}
          onChangeAccentSeed={setAccentSeed}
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
          onUniAppStatusChanged={setUniAppStatus}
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
      </ModalPresence>
      </Suspense>

      {/* Floating Pill Toast Notification */}
      {toastPresence.mounted && lastToastRef.current && (
        <div className="fixed bottom-10 left-1/2 -translate-x-1/2 z-50 max-w-[90vw] pointer-events-none">
          <div
            className={`${
              toastPresence.exiting ? 'sd-toast-exit' : 'sd-panel-enter'
            } pointer-events-auto px-4 py-2 rounded-full shadow-[var(--shadow-pop)] border text-xs font-medium ${
              lastToastRef.current.isError
                ? 'border-[#f75464]/50 text-[var(--err-text)] bg-[var(--surface-2)]'
                : 'border-[var(--accent)]/40 text-[var(--text-primary)] bg-[var(--surface-2)]'
            }`}
          >
            {lastToastRef.current.msg}
          </div>
        </div>
      )}
    </div>
  );
}
export default App;
