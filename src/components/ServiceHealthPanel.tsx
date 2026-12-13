import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Clock,
  HeartPulse,
  Loader2,
  Play,
  RotateCw,
  Search,
  Square,
  Terminal,
  XCircle,
} from 'lucide-react';
import type {
  ServiceConfig,
  ServiceHttpProbeResult,
  ServiceRuntime,
} from '../../shared/types';
import { api } from '../lib/api';
import { formatStartupDuration } from '../lib/errorDiagnosis';
import { useI18n } from '../lib/i18n';

interface ServiceHealthPanelProps {
  services: ServiceConfig[];
  runtimes: Record<string, ServiceRuntime>;
  effectivePorts: Record<string, number>;
  conflictServiceIds: Set<string>;
  onJumpToService: (serviceId: string) => void;
  onShowToast: (msg: string, isError?: boolean) => void;
}

type HealthBucket = 'healthy' | 'degraded' | 'starting' | 'error' | 'stopped';

interface ProbeState {
  loading: boolean;
  result?: ServiceHttpProbeResult;
  error?: string;
  checkedAt?: number;
}

function classifyHealth(rt?: ServiceRuntime): HealthBucket {
  if (!rt || rt.status === 'stopped') return 'stopped';
  if (rt.status === 'error') return 'error';
  if (rt.status === 'starting' || rt.status === 'stopping') {
    if (rt.readiness?.status === 'timeout') return 'degraded';
    return 'starting';
  }
  if (rt.errorCount > 0 || rt.warnCount >= 10) return 'degraded';
  return 'healthy';
}

function readinessLabel(rt?: ServiceRuntime): string {
  const r = rt?.readiness;
  if (!r) return '';
  const methodMap: Record<string, string> = {
    tcp: 'TCP',
    http: 'HTTP',
    regex: '正则',
    process: '进程',
  };
  const m = methodMap[r.method] || r.method;
  if (r.status === 'ready') return `${m} 就绪`;
  if (r.status === 'timeout') return `${m} 超时`;
  if (r.status === 'failed') return `${m} 失败`;
  return `等待 ${m}`;
}

function MemorySparkline({ samples }: { samples: number[] }) {
  if (samples.length < 2) {
    return <span className="text-[11px] text-[var(--text-muted)] font-mono">--</span>;
  }
  const min = Math.min(...samples);
  const max = Math.max(...samples);
  const span = Math.max(1, max - min);
  const w = 64;
  const h = 18;
  const pts = samples
    .map((v, i) => {
      const x = (i / (samples.length - 1)) * w;
      const y = h - 2 - ((v - min) / span) * (h - 4);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  return (
    <svg width={w} height={h} className="overflow-visible shrink-0" aria-hidden="true">
      <polyline
        fill="none"
        stroke="var(--accent-text)"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        points={pts}
      />
    </svg>
  );
}

export function ServiceHealthPanel({
  services,
  runtimes,
  effectivePorts,
  conflictServiceIds,
  onJumpToService,
  onShowToast,
}: ServiceHealthPanelProps) {
  const { tr } = useI18n();
  const [filter, setFilter] = useState<'all' | 'active' | 'unhealthy' | 'stopped'>('all');
  const [query, setQuery] = useState('');
  const [probePath, setProbePath] = useState('/');
  const [probes, setProbes] = useState<Record<string, ProbeState>>({});
  const [probingAll, setProbingAll] = useState(false);

  // Rolling in-session memory history (last 20 samples per service)
  const memHistoryRef = useRef<Record<string, number[]>>({});
  const [, setTick] = useState(0);

  useEffect(() => {
    let changed = false;
    for (const s of services) {
      const mb = runtimes[s.id]?.memoryMb;
      if (typeof mb === 'number' && Number.isFinite(mb)) {
        const arr = memHistoryRef.current[s.id] || [];
        if (arr[arr.length - 1] !== mb || arr.length === 0) {
          memHistoryRef.current[s.id] = [...arr.slice(-19), mb];
          changed = true;
        }
      }
    }
    if (changed) setTick((t) => t + 1);
  }, [services, runtimes]);

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return services
      .map((svc) => {
        const rt = runtimes[svc.id];
        const bucket = classifyHealth(rt);
        const port = rt?.detectedPort ?? effectivePorts[svc.id] ?? svc.port;
        return { svc, rt, bucket, port };
      })
      .filter(({ svc, bucket }) => {
        if (filter === 'active' && bucket !== 'healthy' && bucket !== 'degraded' && bucket !== 'starting') {
          return false;
        }
        if (filter === 'unhealthy' && bucket !== 'error' && bucket !== 'degraded') {
          return false;
        }
        if (filter === 'stopped' && bucket !== 'stopped') {
          return false;
        }
        if (q && !svc.name.toLowerCase().includes(q) && !(svc.category || '').toLowerCase().includes(q)) {
          return false;
        }
        return true;
      });
  }, [services, runtimes, effectivePorts, filter, query]);

  const stats = useMemo(() => {
    let healthy = 0;
    let degraded = 0;
    let starting = 0;
    let error = 0;
    let totalMemoryMb = 0;
    let totalErrors = 0;
    for (const s of services) {
      const rt = runtimes[s.id];
      const b = classifyHealth(rt);
      if (b === 'healthy') healthy++;
      else if (b === 'degraded') degraded++;
      else if (b === 'starting') starting++;
      else if (b === 'error') error++;
      if (rt?.memoryMb) totalMemoryMb += rt.memoryMb;
      if (rt?.errorCount) totalErrors += rt.errorCount;
    }
    return { total: services.length, healthy, degraded, starting, error, totalMemoryMb, totalErrors };
  }, [services, runtimes]);

  const runProbeForService = async (svcId: string) => {
    setProbes((prev) => ({ ...prev, [svcId]: { ...prev[svcId], loading: true, error: undefined } }));
    try {
      const result = await api.probeServiceHttp(svcId, { path: probePath || '/', timeoutMs: 4000 });
      setProbes((prev) => ({
        ...prev,
        [svcId]: { loading: false, result, checkedAt: Date.now() },
      }));
    } catch (err: unknown) {
      setProbes((prev) => ({
        ...prev,
        [svcId]: {
          loading: false,
          error: err instanceof Error ? err.message : String(err),
          checkedAt: Date.now(),
        },
      }));
    }
  };

  const runProbeAllRunning = async () => {
    const targets = services.filter((s) => {
      const rt = runtimes[s.id];
      const port = rt?.detectedPort ?? effectivePorts[s.id] ?? s.port;
      return rt?.status === 'running' && Boolean(port);
    });
    if (targets.length === 0) {
      onShowToast('当前没有配置端口的运行中服务可供 HTTP 探活');
      return;
    }
    setProbingAll(true);
    try {
      await Promise.all(targets.map((s) => runProbeForService(s.id)));
      onShowToast(`已完成 ${targets.length} 个运行中服务的按需 HTTP 探活`);
    } finally {
      setProbingAll(false);
    }
  };

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
      {/* Header */}
      <div className="shrink-0 mx-3 mt-3 px-4 py-3 rounded-[16px] border border-[var(--border-subtle)] bg-[var(--surface-2)]/70 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-xl bg-[var(--accent)]/15 text-[var(--accent-text)] flex items-center justify-center shrink-0">
            <HeartPulse className="w-4 h-4" />
          </div>
          <div>
            <h1 className="text-[14px] font-semibold text-[var(--text-primary)]">
              {tr('服务健康度总览', 'Service Health Overview')}
            </h1>
            <p className="text-[11.5px] text-[var(--text-muted)]">
              {tr(
                '实时汇聚就绪状态、内存占用、启动耗时与异常计数；HTTP 探活默认按需触发',
                'Live readiness, memory, startup duration, and error counts with on-demand loopback HTTP probes'
              )}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <label className="flex items-center gap-1.5 text-[11.5px] text-[var(--text-secondary)] bg-[var(--surface-3)] px-2.5 h-7 rounded-full border border-[var(--border-subtle)]">
            <span>{tr('探活路径', 'Probe Path')}</span>
            <input
              type="text"
              value={probePath}
              onChange={(e) => setProbePath(e.target.value)}
              placeholder="/"
              className="w-28 bg-transparent text-[var(--text-primary)] font-mono text-[11.5px] outline-none"
            />
          </label>
          <button
            type="button"
            disabled={probingAll}
            onClick={() => void runProbeAllRunning()}
            className="sd-press h-7 px-3 rounded-full bg-[var(--accent)]/15 hover:bg-[var(--accent)]/25 text-[var(--accent-text)] text-xs font-medium flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            {probingAll ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Activity className="w-3.5 h-3.5" />
            )}
            <span>{tr('按需探测运行中服务', 'Probe Running')}</span>
          </button>
        </div>
      </div>

      {/* Summary Metric Cards */}
      <div className="shrink-0 mx-3 mt-2.5 grid grid-cols-2 md:grid-cols-5 gap-2">
        <div className="px-3.5 py-2.5 rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-2)]/50">
          <div className="text-[11px] text-[var(--text-muted)]">{tr('服务总数', 'Total Services')}</div>
          <div className="mt-0.5 text-lg font-semibold font-mono tabular-nums text-[var(--text-primary)]">
            {stats.total}
          </div>
        </div>
        <div className="px-3.5 py-2.5 rounded-2xl border border-[#4ade80]/25 bg-[#4ade80]/8">
          <div className="text-[11px] text-[#4ade80]">{tr('健康运行', 'Healthy')}</div>
          <div className="mt-0.5 text-lg font-semibold font-mono tabular-nums text-[#4ade80]">
            {stats.healthy}
          </div>
        </div>
        <div className="px-3.5 py-2.5 rounded-2xl border border-[#f59e0b]/25 bg-[#f59e0b]/8">
          <div className="text-[11px] text-[#f59e0b]">{tr('启动中 / 降级', 'Starting / Degraded')}</div>
          <div className="mt-0.5 text-lg font-semibold font-mono tabular-nums text-[#f59e0b]">
            {stats.starting + stats.degraded}
          </div>
        </div>
        <div className="px-3.5 py-2.5 rounded-2xl border border-[#f87171]/25 bg-[#f87171]/8">
          <div className="text-[11px] text-[#f87171]">{tr('异常 / 报错日志', 'Errors / Err Logs')}</div>
          <div className="mt-0.5 text-lg font-semibold font-mono tabular-nums text-[#f87171]">
            {stats.error}
            <span className="ml-1.5 text-xs font-normal opacity-80">({stats.totalErrors})</span>
          </div>
        </div>
        <div className="px-3.5 py-2.5 rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-2)]/50">
          <div className="text-[11px] text-[var(--text-muted)]">{tr('总内存占用', 'Total Memory')}</div>
          <div className="mt-0.5 text-lg font-semibold font-mono tabular-nums text-[var(--text-primary)]">
            {stats.totalMemoryMb > 0 ? `${Math.round(stats.totalMemoryMb)} MB` : '--'}
          </div>
        </div>
      </div>

      {/* Filter Bar */}
      <div className="shrink-0 mx-3 mt-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          {(
            [
              ['all', tr('全部', 'All')],
              ['active', tr('运行与启动中', 'Active')],
              ['unhealthy', tr('异常与降级', 'Unhealthy')],
              ['stopped', tr('已停止', 'Stopped')],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setFilter(key)}
              className={`h-7 px-3 rounded-full text-xs cursor-pointer transition-colors ${
                filter === key
                  ? 'bg-[var(--accent)]/18 text-[var(--accent-text)] font-medium'
                  : 'bg-[var(--surface-2)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-1.5 px-2.5 h-7 rounded-full bg-[var(--surface-2)] border border-[var(--border-subtle)]">
          <Search className="w-3.5 h-3.5 text-[var(--text-muted)]" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={tr('搜索服务名称或分类...', 'Filter services...')}
            className="w-44 bg-transparent text-xs text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)]"
          />
        </div>
      </div>

      {/* Health Table */}
      <div className="flex-1 min-h-0 overflow-auto mx-3 mt-2.5 mb-3 rounded-[16px] border border-[var(--border-subtle)] bg-[var(--surface-2)]/40">
        {rows.length === 0 ? (
          <div className="h-full flex flex-col items-center justify-center text-xs text-[var(--text-muted)] py-12">
            <HeartPulse className="w-8 h-8 mb-2 opacity-30" />
            <span>{tr('当前筛选条件下暂无服务', 'No services match the current filter')}</span>
          </div>
        ) : (
          <table className="w-full text-left border-collapse">
            <thead className="sticky top-0 z-10 bg-[var(--surface-2)] border-b border-[var(--border-subtle)] text-[11px] font-medium text-[var(--text-muted)]">
              <tr>
                <th className="py-2.5 pl-4 pr-3">{tr('服务', 'Service')}</th>
                <th className="py-2.5 px-3">{tr('健康与就绪状态', 'Health & Readiness')}</th>
                <th className="py-2.5 px-3">{tr('端口', 'Port')}</th>
                <th className="py-2.5 px-3">{tr('内存与趋势', 'Memory')}</th>
                <th className="py-2.5 px-3">{tr('启动耗时', 'Startup')}</th>
                <th className="py-2.5 px-3">{tr('错误 / 警告', 'Err / Warn')}</th>
                <th className="py-2.5 px-3">{tr('按需 HTTP 探活', 'HTTP Probe')}</th>
                <th className="py-2.5 pl-3 pr-4 text-right">{tr('操作', 'Actions')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-subtle)]/60 text-xs">
              {rows.map(({ svc, rt, bucket, port }) => {
                const probe = probes[svc.id];
                const memSamples = memHistoryRef.current[svc.id] || [];
                const isRunning = rt?.status === 'running';
                const isStarting = rt?.status === 'starting';
                const hasConflict = conflictServiceIds.has(svc.id);
                const rLabel = readinessLabel(rt);

                return (
                  <tr
                    key={svc.id}
                    className="hover:bg-[var(--surface-hover)]/45 transition-colors"
                  >
                    <td className="py-2.5 pl-4 pr-3">
                      <button
                        type="button"
                        onClick={() => onJumpToService(svc.id)}
                        className="text-left group cursor-pointer"
                      >
                        <div className="font-medium text-[var(--text-primary)] group-hover:text-[var(--accent-text)] flex items-center gap-1.5">
                          <span>{svc.name}</span>
                          <span className="px-1.5 py-0.2 rounded bg-[var(--surface-3)] text-[10px] font-mono uppercase text-[var(--text-muted)]">
                            {svc.type}
                          </span>
                        </div>
                        {rt?.lastError && (
                          <div className="text-[11px] text-[#f87171] truncate max-w-[240px] mt-0.5" title={rt.lastError}>
                            {rt.lastError}
                          </div>
                        )}
                      </button>
                    </td>

                    <td className="py-2.5 px-3">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        {bucket === 'healthy' && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#4ade80]/15 text-[#4ade80] text-[11px] font-medium">
                            <CheckCircle2 className="w-3 h-3" />
                            健康
                          </span>
                        )}
                        {bucket === 'degraded' && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#f59e0b]/15 text-[#f59e0b] text-[11px] font-medium">
                            <AlertTriangle className="w-3 h-3" />
                            {rt?.readiness?.status === 'timeout' ? '就绪超时' : '降级'}
                          </span>
                        )}
                        {bucket === 'starting' && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#38bdf8]/15 text-[#38bdf8] text-[11px] font-medium">
                            <Loader2 className="w-3 h-3 animate-spin" />
                            启动中
                          </span>
                        )}
                        {bucket === 'error' && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#f87171]/15 text-[#f87171] text-[11px] font-medium">
                            <XCircle className="w-3 h-3" />
                            异常
                          </span>
                        )}
                        {bucket === 'stopped' && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[var(--surface-3)] text-[var(--text-muted)] text-[11px]">
                            已停止
                          </span>
                        )}
                        {rLabel && (
                          <span
                            className="px-1.5 py-0.5 rounded bg-[var(--surface-3)] text-[10.5px] font-mono text-[var(--text-secondary)]"
                            title={rt?.readiness?.reason || ''}
                          >
                            {rLabel}
                          </span>
                        )}
                      </div>
                    </td>

                    <td className="py-2.5 px-3 font-mono tabular-nums">
                      {port ? (
                        <span
                          className={
                            hasConflict ? 'text-[#f87171] font-semibold' : 'text-[var(--text-secondary)]'
                          }
                          title={hasConflict ? '检测到端口冲突' : undefined}
                        >
                          :{port}
                        </span>
                      ) : (
                        <span className="text-[var(--text-muted)]">--</span>
                      )}
                    </td>

                    <td className="py-2.5 px-3">
                      <div className="flex items-center gap-2">
                        <span className="font-mono tabular-nums text-[var(--text-primary)] min-w-[54px]">
                          {rt?.memoryMb !== undefined ? `${Math.round(rt.memoryMb)} MB` : '--'}
                        </span>
                        <MemorySparkline samples={memSamples} />
                      </div>
                    </td>

                    <td className="py-2.5 px-3 font-mono tabular-nums text-[var(--text-secondary)]">
                      {rt?.startupDurationMs !== undefined ? (
                        <span className="inline-flex items-center gap-1">
                          <Clock className="w-3 h-3 text-[var(--text-muted)]" />
                          {formatStartupDuration(rt.startupDurationMs)}
                        </span>
                      ) : (
                        <span className="text-[var(--text-muted)]">--</span>
                      )}
                    </td>

                    <td className="py-2.5 px-3 font-mono tabular-nums">
                      <span className={rt?.errorCount ? 'text-[#f87171] font-semibold' : 'text-[var(--text-muted)]'}>
                        {rt?.errorCount ?? 0}
                      </span>
                      <span className="text-[var(--text-muted)] mx-1">/</span>
                      <span className={rt?.warnCount ? 'text-[#f59e0b]' : 'text-[var(--text-muted)]'}>
                        {rt?.warnCount ?? 0}
                      </span>
                    </td>

                    <td className="py-2.5 px-3">
                      <div className="flex items-center gap-1.5">
                        {probe?.loading ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--accent-text)]" />
                        ) : probe?.result ? (
                          <span
                            className={`px-2 py-0.5 rounded-full text-[11px] font-mono tabular-nums ${
                              probe.result.ok
                                ? 'bg-[#4ade80]/15 text-[#4ade80]'
                                : 'bg-[#f87171]/15 text-[#f87171]'
                            }`}
                            title={probe.result.error || probe.result.url}
                          >
                            {probe.result.status ?? 'ERR'} · {probe.result.latencyMs}ms
                          </span>
                        ) : probe?.error ? (
                          <span className="text-[11px] text-[#f87171] truncate max-w-[120px]" title={probe.error}>
                            {probe.error}
                          </span>
                        ) : (
                          <span className="text-[11px] text-[var(--text-muted)]">未探测</span>
                        )}
                        {port && (
                          <button
                            type="button"
                            disabled={probe?.loading}
                            onClick={() => void runProbeForService(svc.id)}
                            title={`探活 http://127.0.0.1:${port}${probePath || '/'}`}
                            className="px-2 py-0.5 rounded-full bg-[var(--surface-3)] hover:bg-[var(--surface-hover)] text-[11px] text-[var(--text-secondary)] cursor-pointer disabled:opacity-40"
                          >
                            探活
                          </button>
                        )}
                      </div>
                    </td>

                    <td className="py-2.5 pl-3 pr-4">
                      <div className="flex items-center justify-end gap-1">
                        {!isRunning && !isStarting ? (
                          <button
                            type="button"
                            title="启动服务"
                            onClick={() =>
                              void api.startService(svc.id).catch((e: unknown) =>
                                onShowToast(
                                  `启动失败: ${e instanceof Error ? e.message : String(e)}`,
                                  true
                                )
                              )
                            }
                            className="w-6 h-6 rounded-full bg-[#4ade80]/15 hover:bg-[#4ade80]/25 text-[#4ade80] flex items-center justify-center cursor-pointer"
                          >
                            <Play className="w-3 h-3 fill-current" />
                          </button>
                        ) : (
                          <>
                            <button
                              type="button"
                              title="重启服务"
                              onClick={() =>
                                void api.restartService(svc.id).catch((e: unknown) =>
                                  onShowToast(
                                    `重启失败: ${e instanceof Error ? e.message : String(e)}`,
                                    true
                                  )
                                )
                              }
                              className="w-6 h-6 rounded-full bg-[var(--surface-3)] hover:bg-[var(--surface-hover)] text-[var(--accent-text)] flex items-center justify-center cursor-pointer"
                            >
                              <RotateCw className="w-3 h-3" />
                            </button>
                            <button
                              type="button"
                              title="停止服务"
                              onClick={() =>
                                void api.stopService(svc.id).catch((e: unknown) =>
                                  onShowToast(
                                    `停止失败: ${e instanceof Error ? e.message : String(e)}`,
                                    true
                                  )
                                )
                              }
                              className="w-6 h-6 rounded-full bg-[#f87171]/15 hover:bg-[#f87171]/25 text-[#f87171] flex items-center justify-center cursor-pointer"
                            >
                              <Square className="w-2.5 h-2.5 fill-current" />
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          title="查看实时日志"
                          onClick={() => onJumpToService(svc.id)}
                          className="w-6 h-6 rounded-full bg-[var(--surface-3)] hover:bg-[var(--surface-hover)] text-[var(--text-secondary)] flex items-center justify-center cursor-pointer"
                        >
                          <Terminal className="w-3 h-3" />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
