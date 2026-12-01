import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Coffee,
  Cpu,
  ExternalLink,
  FolderSearch,
  Hexagon,
  Layers,
  Pencil,
  Play,
  Plus,
  RotateCw,
  SlidersHorizontal,
  Sparkles,
  Square,
  Terminal,
} from 'lucide-react';
import type {
  AppConfig,
  EnvGroup,
  LogEntry,
  PortInfo,
  ServiceConfig,
  ServiceGroup,
  ServiceRuntime,
  WsServerMessage,
} from '../shared/types';
import { api } from './lib/api';
import { TopRunBar, type ActiveTarget } from './components/TopRunBar';
import { ServicesSidebar } from './components/ServicesSidebar';
import { LogConsole } from './components/LogConsole';
import { EnvConfigPanel } from './components/EnvConfigPanel';
import { ServiceEditorModal } from './components/ServiceEditorModal';
import { GroupEditorModal } from './components/GroupEditorModal';
import { WorkspaceScannerModal } from './components/WorkspaceScannerModal';
import { EnvGroupsModal } from './components/EnvGroupsModal';
import { PortManagerDrawer } from './components/PortManagerDrawer';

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
  const [config, setConfig] = useState<AppConfig>({
    version: 1,
    services: [],
    envGroups: [],
    groups: [],
    globalPresetNames: ['dev', 'test', 'prod'],
    recentScanPaths: [],
  });
  const [runtimes, setRuntimes] = useState<Record<string, ServiceRuntime>>({});
  const [logsByService, setLogsByService] = useState<Record<string, LogEntry[]>>({});
  const [ports, setPorts] = useState<PortInfo[]>([]);

  const [target, setTarget] = useState<ActiveTarget>(null);
  const [activeTab, setActiveTab] = useState<'console' | 'env'>('console');
  const [selectedGroupPresetName, setSelectedGroupPresetName] = useState('');
  const [sidebarWidth, setSidebarWidth] = useState(278);
  const [nowTick, setNowTick] = useState(Date.now());
  const [toast, setToast] = useState<string | null>(null);

  // Modals & Drawers
  const [serviceModal, setServiceModal] = useState<{ open: boolean; editing?: ServiceConfig | null }>({ open: false });
  const [groupModal, setGroupModal] = useState<{ open: boolean; editing?: ServiceGroup | null }>({ open: false });
  const [scannerOpen, setScannerOpen] = useState(false);
  const [envGroupsOpen, setEnvGroupsOpen] = useState(false);
  const [portDrawer, setPortDrawer] = useState<{ open: boolean; filterPort?: number }>({ open: false });

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 2800);
  }, []);

  // Load initial state
  const loadBootstrap = useCallback(async () => {
    const data = await api.bootstrap();
    setConfig(data.config);
    setRuntimes(data.runtimes);
    setTarget((prev) => {
      if (prev) return prev;
      if (data.config.groups.length > 0) return { kind: 'group', id: data.config.groups[0].id };
      if (data.config.services.length > 0) return { kind: 'service', id: data.config.services[0].id };
      return null;
    });
  }, []);

  useEffect(() => {
    void loadBootstrap();
    void api.listPorts().then((r) => setPorts(r.ports)).catch(() => {});
  }, [loadBootstrap]);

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

    const connect = () => {
      if (disposed) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(`${proto}//${window.location.host}/ws`);

      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data) as WsServerMessage;
          if (msg.type === 'snapshot') {
            setRuntimes(msg.runtimes);
          } else if (msg.type === 'status') {
            setRuntimes((prev) => ({ ...prev, [msg.runtime.serviceId]: msg.runtime }));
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
          }
        } catch {
          // ignore malformed frames
        }
      };

      ws.onclose = () => {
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
  }, []);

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
      setSidebarWidth(Math.min(460, Math.max(200, startW + ev.clientX - startX)));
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

  // Detect external port conflicts (port listening by a PID not managed by our running service)
  const conflictByServiceId = useMemo(() => {
    const map = new Map<string, PortInfo>();
    for (const s of config.services) {
      const rt = runtimes[s.id];
      if (rt?.status === 'running' || rt?.status === 'starting') continue;
      const preset = s.presets.find((p) => p.id === s.activePresetId);
      const wantedPort = preset?.port ?? s.port;
      if (!wantedPort) continue;
      const hit = ports.find((p) => p.port === wantedPort);
      if (hit) map.set(s.id, hit);
    }
    return map;
  }, [config.services, runtimes, ports]);

  // Actions
  const handleSelectServicePreset = async (serviceId: string, presetId: string) => {
    await api.updateService(serviceId, { activePresetId: presetId || undefined });
  };

  const handleStartService = async (serviceId: string, presetId?: string) => {
    try {
      await api.startService(serviceId, { presetId });
      setTarget({ kind: 'service', id: serviceId });
      setActiveTab('console');
      void api.listPorts().then((r) => setPorts(r.ports)).catch(() => {});
    } catch (err: unknown) {
      showToast(`启动失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleStopService = async (serviceId: string) => {
    await api.stopService(serviceId);
    setTimeout(() => void api.listPorts().then((r) => setPorts(r.ports)).catch(() => {}), 500);
  };

  const handleRestartService = async (serviceId: string, presetId?: string) => {
    try {
      await api.restartService(serviceId, { presetId });
      setActiveTab('console');
    } catch (err: unknown) {
      showToast(`重启失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleRunTarget = () => {
    if (!target) return;
    if (target.kind === 'service') {
      void handleStartService(target.id);
    } else if (activeGroup) {
      void api.startGroup(activeGroup.id, selectedGroupPresetName || undefined);
      setActiveTab('console');
    }
  };

  const handleRestartTarget = () => {
    if (!target) return;
    if (target.kind === 'service') {
      void handleRestartService(target.id);
    } else if (activeGroup) {
      void api.restartGroup(activeGroup.id, selectedGroupPresetName || undefined);
      setActiveTab('console');
    }
  };

  const handleStopTarget = () => {
    if (!target) return;
    if (target.kind === 'service') {
      void handleStopService(target.id);
    } else if (activeGroup) {
      void api.stopGroup(activeGroup.id);
    }
  };

  const handleInstallDemo = async () => {
    const res = await api.installDemo();
    setConfig(res.config);
    setRuntimes(res.runtimes);
    if (res.config.groups[0]) {
      setTarget({ kind: 'group', id: res.config.groups[0].id });
    } else if (res.config.services[0]) {
      setTarget({ kind: 'service', id: res.config.services[0].id });
    }
    showToast('已加载 3 个演示服务与 1 个全栈编排组，点击顶部 ▶ 即可体验实时彩色日志！');
  };

  // Build logs for current view (Single service OR Group combined interleaved logs!)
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

  return (
    <div className="h-screen w-screen flex flex-col bg-[#1e1f22] text-[#dfe1e5] overflow-hidden">
      {/* Top IDEA Run Configuration Toolbar */}
      <TopRunBar
        config={config}
        runtimes={runtimes}
        target={target}
        selectedGroupPresetName={selectedGroupPresetName}
        conflictPortCount={conflictByServiceId.size}
        onSelectTarget={(t) => {
          setTarget(t);
          setActiveTab('console');
        }}
        onSelectServicePreset={(sid, pid) => void handleSelectServicePreset(sid, pid)}
        onSelectGroupPresetName={setSelectedGroupPresetName}
        onRunTarget={handleRunTarget}
        onRestartTarget={handleRestartTarget}
        onStopTarget={handleStopTarget}
        onOpenScanner={() => setScannerOpen(true)}
        onOpenEnvGroups={() => setEnvGroupsOpen(true)}
        onOpenPortManager={() => setPortDrawer({ open: true })}
        onOpenNewService={() => setServiceModal({ open: true, editing: null })}
        onOpenNewGroup={() => setGroupModal({ open: true, editing: null })}
        onInstallDemo={() => void handleInstallDemo()}
      />

      {/* Main Split Workspace */}
      <div className="flex-1 flex min-h-0 overflow-hidden">
        <ServicesSidebar
          config={config}
          runtimes={runtimes}
          target={target}
          width={sidebarWidth}
          onSelectTarget={(t) => {
            setTarget(t);
            setActiveTab('console');
          }}
          onStartService={(id) => void handleStartService(id)}
          onStopService={(id) => void handleStopService(id)}
          onRestartService={(id) => void handleRestartService(id)}
          onEditService={(svc) => setServiceModal({ open: true, editing: svc })}
          onDeleteService={(svc) => {
            if (window.confirm(`确定删除服务「${svc.name}」吗？`)) {
              void api.deleteService(svc.id).then(() => {
                if (target?.kind === 'service' && target.id === svc.id) setTarget(null);
              });
            }
          }}
          onStartGroup={(grp) => {
            setTarget({ kind: 'group', id: grp.id });
            void api.startGroup(grp.id, grp.defaultPresetName || undefined);
          }}
          onStopGroup={(grp) => void api.stopGroup(grp.id)}
          onEditGroup={(grp) => setGroupModal({ open: true, editing: grp })}
          onDeleteGroup={(grp) => {
            if (window.confirm(`确定删除编排组「${grp.name}」吗？`)) {
              void api.deleteGroup(grp.id).then(() => {
                if (target?.kind === 'group' && target.id === grp.id) setTarget(null);
              });
            }
          }}
          onBatchAction={(action, ids) => {
            void api.batchAction(action, ids).then(() => {
              showToast(`已执行批量${action === 'start' ? '启动' : action === 'stop' ? '停止' : '重启'} (${ids.length} 个服务)`);
            });
          }}
        />

        {/* Drag Resizer */}
        <div
          onMouseDown={startResizingSidebar}
          className="w-1 shrink-0 cursor-col-resize bg-transparent hover:bg-[#3574f0] transition-colors"
        />

        {/* Right Detail & Log Console Area */}
        <main className="flex-1 flex flex-col min-w-0 min-h-0 bg-[#1b1c1f]">
          {activeService ? (
            <>
              {/* Service Status & Tab Header */}
              <div className="shrink-0 bg-[#26282c] border-b border-[#34363b] px-3.5 py-2 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2.5 min-w-0">
                  {activeService.type === 'spring' ? (
                    <Coffee className="w-4 h-4 text-[#6aab73] shrink-0" />
                  ) : activeService.type === 'node' ? (
                    <Hexagon className="w-4 h-4 text-[#e5c07b] shrink-0" />
                  ) : (
                    <Cpu className="w-4 h-4 text-[#56a8f5] shrink-0" />
                  )}
                  <h1 className="text-sm font-semibold text-white truncate">
                    {activeService.name}
                  </h1>

                  {/* Status Pill */}
                  <span
                    className={`px-2 py-0.5 rounded-full text-[11px] font-medium ${
                      activeRuntime?.status === 'running'
                        ? 'bg-[#57965c]/20 text-[#7ec787]'
                        : activeRuntime?.status === 'starting'
                          ? 'bg-[#3574f0]/20 text-[#70b8ff]'
                          : activeRuntime?.status === 'error'
                            ? 'bg-[#f75464]/20 text-[#ff8b96]'
                            : 'bg-[#393b40] text-[#9da0a8]'
                    }`}
                  >
                    {activeRuntime?.status === 'running'
                      ? '运行中'
                      : activeRuntime?.status === 'starting'
                        ? '启动中...'
                        : activeRuntime?.status === 'stopping'
                          ? '停止中...'
                          : activeRuntime?.status === 'error'
                            ? `异常退出 (${activeRuntime.exitCode ?? '?'})`
                            : '已停止'}
                  </span>

                  {/* Runtime Telemetry */}
                  {activeServiceRunning && activeRuntime && (
                    <div className="hidden md:flex items-center gap-2.5 text-[11px] text-[#9da0a8] font-mono">
                      {activeRuntime.pid && <span>PID:{activeRuntime.pid}</span>}
                      {activeRuntime.startedAt && (
                        <span>耗时:{formatUptime(activeRuntime.startedAt, nowTick)}</span>
                      )}
                      {activeRuntime.memoryMb !== undefined && (
                        <span>内存:{activeRuntime.memoryMb}MB</span>
                      )}
                      {activeRuntime.detectedPort && (
                        <span className="text-[#56a8f5]">:{activeRuntime.detectedPort}</span>
                      )}
                    </div>
                  )}

                  {/* Clickable Detected URLs */}
                  {activeServiceRunning && activeRuntime?.detectedUrls?.slice(0, 2).map((url) => (
                    <a
                      key={url}
                      href={url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="px-2 py-0.5 rounded bg-[#3574f0]/15 hover:bg-[#3574f0]/30 border border-[#3574f0]/40 text-[#70b8ff] text-[11px] font-mono inline-flex items-center gap-1"
                    >
                      {url}
                      <ExternalLink className="w-3 h-3" />
                    </a>
                  ))}

                  {/* Port Conflict Inline Alert */}
                  {activeServiceConflict && (
                    <button
                      type="button"
                      onClick={() =>
                        setPortDrawer({ open: true, filterPort: activeServiceConflict.port })
                      }
                      className="px-2 py-0.5 rounded bg-[#e5c07b]/20 hover:bg-[#e5c07b]/30 border border-[#e5c07b]/50 text-[#e5c07b] text-[11px] inline-flex items-center gap-1 cursor-pointer"
                    >
                      <AlertTriangle className="w-3 h-3" />
                      端口 {activeServiceConflict.port} 被 {activeServiceConflict.processName} 占用
                    </button>
                  )}
                </div>

                {/* Right: Sub-Tabs & Edit */}
                <div className="flex items-center gap-1.5">
                  <div className="flex items-center bg-[#1e1f22] p-0.5 rounded border border-[#393b40]">
                    <button
                      type="button"
                      onClick={() => setActiveTab('console')}
                      className={`px-2.5 py-1 rounded text-xs flex items-center gap-1.5 cursor-pointer ${
                        activeTab === 'console'
                          ? 'bg-[#2e436e] text-white font-medium'
                          : 'text-[#9da0a8] hover:text-white'
                      }`}
                    >
                      <Terminal className="w-3.5 h-3.5" />
                      控制台日志
                    </button>
                    <button
                      type="button"
                      onClick={() => setActiveTab('env')}
                      className={`px-2.5 py-1 rounded text-xs flex items-center gap-1.5 cursor-pointer ${
                        activeTab === 'env'
                          ? 'bg-[#2e436e] text-white font-medium'
                          : 'text-[#9da0a8] hover:text-white'
                      }`}
                    >
                      <SlidersHorizontal className="w-3.5 h-3.5" />
                      环境与配置
                    </button>
                  </div>

                  <button
                    type="button"
                    onClick={() => setServiceModal({ open: true, editing: activeService })}
                    title="编辑服务基础命令与目录"
                    className="p-1.5 rounded bg-[#313338] hover:bg-[#393b40] border border-[#43454a] text-[#9da0a8] hover:text-white cursor-pointer"
                  >
                    <Pencil className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              {/* Body: Console OR EnvConfig */}
              <div className="flex-1 min-h-0">
                {activeTab === 'console' ? (
                  <LogConsole
                    entries={displayedLogs}
                    mode="single"
                    serviceNameMap={serviceNameMap}
                    activeServiceIds={[activeService.id]}
                    canSendStdin={activeServiceRunning}
                    onSendStdin={(txt) => void api.sendStdin(activeService.id, txt)}
                    onClear={() => void api.clearLogs(activeService.id)}
                    exportFileName={activeService.name}
                  />
                ) : (
                  <EnvConfigPanel
                    service={activeService}
                    envGroups={config.envGroups}
                    isRunning={activeServiceRunning}
                    onUpdateService={async (id, patch) => {
                      await api.updateService(id, patch);
                      showToast('环境配置已保存');
                    }}
                    onStartWithPreset={(sid, pid) => void handleStartService(sid, pid)}
                    onRestartWithPreset={(sid, pid) => void handleRestartService(sid, pid)}
                  />
                )}
              </div>
            </>
          ) : activeGroup ? (
            <>
              {/* Group Combined Console Header */}
              <div className="shrink-0 bg-[#26282c] border-b border-[#34363b] px-3.5 py-2 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2.5 min-w-0">
                  <Layers className="w-4 h-4 text-[#c77dbb] shrink-0" />
                  <h1 className="text-sm font-semibold text-white truncate">
                    {activeGroup.name}
                  </h1>
                  <span className="px-2 py-0.5 rounded bg-[#1e1f22] border border-[#393b40] text-[11px] text-[#9da0a8]">
                    {activeGroup.launchMode === 'sequential' ? '顺序编排' : '并行编排'} ·{' '}
                    {activeGroup.items.length} 个服务
                  </span>
                  {activeGroup.description && (
                    <span className="hidden xl:inline text-xs text-[#8a8e98] truncate">
                      {activeGroup.description}
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() =>
                      void api.startGroup(activeGroup.id, selectedGroupPresetName || undefined)
                    }
                    className="h-7 px-2.5 rounded bg-[#365e3b] hover:bg-[#417347] text-[#c9f2ce] text-xs font-medium flex items-center gap-1 cursor-pointer"
                  >
                    <Play className="w-3.5 h-3.5 fill-current" />
                    一键启动组
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void api.restartGroup(activeGroup.id, selectedGroupPresetName || undefined)
                    }
                    className="h-7 px-2 rounded bg-[#313338] hover:bg-[#393b40] border border-[#43454a] text-[#dfe1e5] text-xs flex items-center gap-1 cursor-pointer"
                  >
                    <RotateCw className="w-3.5 h-3.5 text-[#56a8f5]" />
                    全部重启
                  </button>
                  <button
                    type="button"
                    onClick={() => void api.stopGroup(activeGroup.id)}
                    className="h-7 px-2 rounded bg-[#4a2328] hover:bg-[#612c33] text-[#ff8b96] text-xs flex items-center gap-1 cursor-pointer"
                  >
                    <Square className="w-3 h-3 fill-current" />
                    全部停止
                  </button>
                  <button
                    type="button"
                    onClick={() => setGroupModal({ open: true, editing: activeGroup })}
                    className="p-1.5 rounded bg-[#313338] hover:bg-[#393b40] border border-[#43454a] text-[#9da0a8] hover:text-white cursor-pointer"
                  >
                    <Pencil className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              {/* Group Combined Real-Time Log Console */}
              <div className="flex-1 min-h-0">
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
                />
              </div>
            </>
          ) : (
            /* Welcome Empty State */
            <div className="flex-1 flex flex-col items-center justify-center p-8 text-center">
              <div className="w-14 h-14 rounded-2xl bg-gradient-to-br from-[#3574f0] to-[#2654b8] flex items-center justify-center mb-4 shadow-lg shadow-[#3574f0]/20">
                <Play className="w-7 h-7 text-white fill-white ml-1" />
              </div>
              <h2 className="text-lg font-semibold text-white mb-1.5">
                欢迎使用 ServiceDeck — IDEA 风格服务启动器
              </h2>
              <p className="text-xs text-[#9da0a8] max-w-md mb-6 leading-relaxed">
                像 IntelliJ IDEA 的 Services 面板一样，选择启动项与配置环境（dev / test / prod / .env / Spring Profile）即可一键运行，并实时查看彩色、可搜索、可按级别过滤的高性能日志控制台。
              </p>
              <div className="flex flex-wrap justify-center gap-2.5">
                <button
                  type="button"
                  onClick={() => void handleInstallDemo()}
                  className="px-4 h-9 rounded-md bg-[#3574f0] hover:bg-[#4682f5] text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer"
                >
                  <Sparkles className="w-4 h-4" />
                  一键加载演示服务体验日志
                </button>
                <button
                  type="button"
                  onClick={() => setScannerOpen(true)}
                  className="px-4 h-9 rounded-md bg-[#2b2d30] hover:bg-[#393b40] border border-[#43454a] text-[#dfe1e5] text-xs font-medium flex items-center gap-1.5 cursor-pointer"
                >
                  <FolderSearch className="w-4 h-4 text-[#56a8f5]" />
                  自动扫描本地项目目录
                </button>
                <button
                  type="button"
                  onClick={() => setServiceModal({ open: true, editing: null })}
                  className="px-4 h-9 rounded-md bg-[#2b2d30] hover:bg-[#393b40] border border-[#43454a] text-[#dfe1e5] text-xs font-medium flex items-center gap-1.5 cursor-pointer"
                >
                  <Plus className="w-4 h-4 text-[#6aab73]" />
                  手动新建服务
                </button>
              </div>
            </div>
          )}
        </main>
      </div>

      {/* Modals & Drawers */}
      {serviceModal.open && (
        <ServiceEditorModal
          initial={serviceModal.editing}
          onClose={() => setServiceModal({ open: false })}
          onSave={async (payload, existingId) => {
            if (existingId) {
              await api.updateService(existingId, payload);
              showToast('服务配置已更新');
            } else {
              const created = await api.createService(payload);
              setTarget({ kind: 'service', id: created.id });
              showToast(`已创建服务：${created.name}`);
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
            if (existingId) {
              await api.updateGroup(existingId, payload);
              showToast('编排组已更新');
            } else {
              const created = await api.createGroup(payload);
              setTarget({ kind: 'group', id: created.id });
              showToast(`已创建编排组：${created.name}`);
            }
          }}
        />
      )}

      {scannerOpen && (
        <WorkspaceScannerModal
          recentPaths={config.recentScanPaths}
          onClose={() => setScannerOpen(false)}
          onImported={async () => {
            await loadBootstrap();
            showToast('服务导入成功！');
          }}
        />
      )}

      {envGroupsOpen && (
        <EnvGroupsModal
          groups={config.envGroups}
          onClose={() => setEnvGroupsOpen(false)}
          onCreate={(payload) => api.createEnvGroup(payload)}
          onUpdate={async (id, patch) => {
            await api.updateEnvGroup(id, patch);
            showToast('环境变量组已保存');
          }}
          onDelete={(id) => api.deleteEnvGroup(id).then(() => {})}
        />
      )}

      {portDrawer.open && (
        <PortManagerDrawer
          services={config.services}
          initialFilterPort={portDrawer.filterPort}
          onClose={() => setPortDrawer({ open: false })}
          onPortsChanged={setPorts}
        />
      )}

      {/* Subtle Toast Notification */}
      {toast && (
        <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-md bg-[#2e436e] border border-[#3574f0] text-white text-xs shadow-xl">
          {toast}
        </div>
      )}
    </div>
  );
}
export default App;
