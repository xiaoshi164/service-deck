import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import net from 'node:net';
import type {
  AppConfig,
  LogEntry,
  LogLevel,
  ServiceConfig,
  ServiceGroup,
  ServiceGroupItem,
  ServiceReadinessMethod,
  ServiceRuntime,
} from '../shared/types.js';
import { resolveServiceExecution } from './envResolver.js';
import { DEFAULT_MAX_LOG_LINES, LogLineReader, LogRingBuffer } from './logRingBuffer.js';
import {
  getAlivePids,
  getProcessMemoryMap,
  listDescendantPids,
  terminateProcessTreeVerified,
  verifyServicePortOwnership,
  type PortOwnershipVerification,
  type TerminateTreeResult,
} from './portManager.js';
import {
  buildEntryUrl,
  isServiceFrontendDevServer,
  resolveEffectiveServiceBasePath,
} from './frontendProjectAnalyzer.js';
import {
  DEFAULT_READY_RE,
  detectLogLevel,
  extractStartupEndpointInfo,
  normalizeLoopbackEntryUrl,
  probeFrontendDevServerHttpReady,
} from './readinessProbe.js';
import { discoverAllRuntimes } from './runtimeManager.js';
import { StreamTextDecoder } from './textDecoder.js';
import {
  UNIAPP_MP_READY_PATTERN,
  openInWeChatDevTools,
  resolveUniAppOutputDir,
} from './uniapp.js';
import { WslService } from './wsl.js';

export { detectLogLevel, extractStartupEndpointInfo, probeFrontendDevServerHttpReady } from './readinessProbe.js';

const MAX_LOG_LINES = DEFAULT_MAX_LOG_LINES;
const ANSI_REGEX = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g;

function probeTcpHost(host: string, port: number, timeoutMs = 250): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

async function probeTcpPort(port: number): Promise<boolean> {
  if (await probeTcpHost('127.0.0.1', port)) return true;
  return probeTcpHost('::1', port);
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI_REGEX, '');
}

function pickShiftedPortCandidate(configuredPort: number, servicePorts: number[]): number | undefined {
  const candidates = servicePorts.filter(
    (p) => p !== configuredPort && p !== 9229 && p !== 9230 && p >= 1024 && p <= 65535
  );
  if (candidates.length === 0) return undefined;
  const nearby = candidates
    .filter((p) => p > configuredPort && p <= configuredPort + 50)
    .sort((a, b) => a - b);
  if (nearby.length > 0) return nearby[0];
  if (candidates.length === 1) return candidates[0];
  return undefined;
}

interface ManagedProcess {
  runToken: number;
  child: ChildProcess;
  rootExited: boolean;
  trackedPids: Set<number>;
  wsl?: WslService;
  readyResolvers: Array<() => void>;
  inFlightStop?: Promise<ServiceRuntime>;
  configuredPort?: number;
  targetPort?: number;
  effectiveBasePath?: string;
  isFrontendDevServer: boolean;
  compileReadyMatched: boolean;
  lastHttpProbeReason?: string;
  foreignPortOwnerPids?: number[];
  explicitReadyRe: RegExp | null;
  explicitReadyPattern?: string;
  wasPortOpenBeforeSpawn: boolean;
  patternMatched: boolean;
  portListening: boolean;
  defaultReadyMatched: boolean;
  readyMethod: ServiceReadinessMethod;
  onReadyHook?: () => void;
  probeWake?: () => void;
  probeWakePending?: boolean;
}

export interface ProcessManagerOptions {
  onStatusChange: (runtime: ServiceRuntime) => void;
  onLogsBatch: (serviceId: string, entries: LogEntry[]) => void;
  onLogsCleared: (serviceId: string) => void;
  terminator?: (seedPids: number[]) => Promise<TerminateTreeResult>;
  portOwnershipVerifier?: (targetPort: number, seedPids: number[]) => Promise<PortOwnershipVerification>;
}

export interface StartGroupOptions {
  presetNameOverride?: string;
  waitForAllReady?: boolean;
  waitTimeoutMs?: number;
  targetServiceId?: string;
}

export type GroupMemberWaitStatus =
  | 'ready'
  | 'already_running'
  | 'started'
  | 'timeout'
  | 'failed'
  | 'blocked'
  | 'missing';

export interface GroupMemberStartOutcome {
  serviceId: string;
  ok: boolean;
  waitOutcome: GroupMemberWaitStatus;
  reason?: string;
}

export interface StartGroupResult {
  members: Record<string, GroupMemberStartOutcome>;
}

export class ProcessManager {
  private activeGroups = new Map<string, Set<AbortController>>();
  private processes = new Map<string, ManagedProcess>();
  private lifecycle = new Map<string, Promise<unknown>>();
  private runtimes = new Map<string, ServiceRuntime>();
  private logs = new Map<string, LogRingBuffer>();
  private pendingBroadcast = new Map<string, LogEntry[]>();
  private dirtyStatusIds = new Set<string>();
  private flushTimer: NodeJS.Timeout | null = null;
  private statsTimer: NodeJS.Timeout | null = null;
  private nextLogId = 1;
  private nextRunToken = 1;

  private onStatusChange: (runtime: ServiceRuntime) => void;
  private onLogsBatch: (serviceId: string, entries: LogEntry[]) => void;
  private onLogsCleared: (serviceId: string) => void;
  private terminator: (seedPids: number[]) => Promise<TerminateTreeResult>;
  private portOwnershipVerifier: (
    targetPort: number,
    seedPids: number[]
  ) => Promise<PortOwnershipVerification>;

  constructor(callbacks: ProcessManagerOptions) {
    this.onStatusChange = callbacks.onStatusChange;
    this.onLogsBatch = callbacks.onLogsBatch;
    this.onLogsCleared = callbacks.onLogsCleared;
    this.terminator = callbacks.terminator || ((pids) => terminateProcessTreeVerified(pids));
    this.portOwnershipVerifier =
      callbacks.portOwnershipVerifier ||
      ((targetPort, pids) => verifyServicePortOwnership(targetPort, pids));

    this.statsTimer = setInterval(() => {
      void this.pollMemoryStats();
    }, 3500);
  }

  private async pollMemoryStats(): Promise<void> {
    const runningEntries: Array<[string, number]> = [];
    for (const [serviceId, rt] of this.runtimes.entries()) {
      if (this.processes.get(serviceId)?.wsl) continue;
      if ((rt.status === 'running' || rt.status === 'starting') && rt.pid) {
        runningEntries.push([serviceId, rt.pid]);
      }
    }
    if (runningEntries.length === 0) return;

    const memMap = await getProcessMemoryMap(runningEntries.map(([, pid]) => pid));
    for (const [serviceId, pid] of runningEntries) {
      const mb = memMap.get(pid);
      const rt = this.runtimes.get(serviceId);
      if (rt && !rt.wslDistro && rt.pid === pid && mb !== undefined && rt.memoryMb !== mb) {
        rt.memoryMb = mb;
        this.onStatusChange({ ...rt });
      }
    }
  }

  public getRuntime(serviceId: string): ServiceRuntime {
    let rt = this.runtimes.get(serviceId);
    if (!rt) {
      rt = {
        serviceId,
        status: 'stopped',
        detectedUrls: [],
        errorCount: 0,
        warnCount: 0,
        logCount: 0,
      };
      this.runtimes.set(serviceId, rt);
    }
    return { ...rt };
  }

  public getAllRuntimes(services: ServiceConfig[]): Record<string, ServiceRuntime> {
    const out: Record<string, ServiceRuntime> = {};
    for (const s of services) {
      out[s.id] = this.getRuntime(s.id);
    }
    for (const [id, rt] of this.runtimes.entries()) {
      if (!out[id]) out[id] = { ...rt };
    }
    return out;
  }

  public getTrackedPidsByService(): Map<string, Set<number>> {
    const out = new Map<string, Set<number>>();
    for (const [sid, managed] of this.processes.entries()) {
      const pids = new Set<number>(managed.trackedPids);
      if (managed.child.pid) pids.add(managed.child.pid);
      out.set(sid, pids);
    }
    return out;
  }

  public getLogs(serviceId: string, limit?: number): LogEntry[] {
    const buf = this.logs.get(serviceId);
    return buf ? buf.toArray(limit) : [];
  }

  public getLogsSince(
    serviceId: string,
    options?: { limit?: number; afterId?: number }
  ): { entries: LogEntry[]; reset: boolean } {
    const buf = this.logs.get(serviceId);
    if (!buf) {
      const afterId = options?.afterId && options.afterId > 0 ? options.afterId : undefined;
      return { entries: [], reset: Boolean(afterId) };
    }
    return buf.getSince(options);
  }

  public clearLogs(serviceId: string): void {
    const existing = this.logs.get(serviceId);
    if (existing) {
      existing.clear();
    } else {
      this.logs.set(serviceId, new LogRingBuffer(MAX_LOG_LINES));
    }
    this.pendingBroadcast.delete(serviceId);
    const rt = this.runtimes.get(serviceId);
    if (rt) {
      rt.errorCount = 0;
      rt.warnCount = 0;
      rt.logCount = 0;
      this.onStatusChange({ ...rt });
    }
    this.onLogsCleared(serviceId);
  }

  public appendExternalLog(
    serviceId: string,
    raw: string,
    stream: 'stdout' | 'stderr' | 'system' = 'system'
  ): void {
    this.pushLog(serviceId, raw, stream);
  }

  public setPreparing(serviceId: string, preparing: boolean, lastError?: string | null): ServiceRuntime {
    let rt = this.runtimes.get(serviceId);
    if (!rt) {
      rt = {
        serviceId,
        status: 'stopped',
        detectedUrls: [],
        errorCount: 0,
        warnCount: 0,
        logCount: this.logs.get(serviceId)?.length || 0,
      };
      this.runtimes.set(serviceId, rt);
    }
    rt.preparing = preparing ? true : undefined;
    if (lastError === null) {
      rt.lastError = undefined;
    } else if (typeof lastError === 'string') {
      rt.lastError = lastError;
    }
    this.dirtyStatusIds.delete(serviceId);
    const snapshot = { ...rt };
    this.onStatusChange(snapshot);
    return snapshot;
  }

  private pushLog(
    serviceId: string,
    raw: string,
    stream: 'stdout' | 'stderr' | 'system',
    service?: ServiceConfig,
    runToken?: number
  ): void {
    // Ignore stale output from an already replaced run
    if (runToken !== undefined) {
      const cur = this.processes.get(serviceId);
      if (!cur || cur.runToken !== runToken) return;
    }

    const plain = stripAnsi(raw);
    const level = detectLogLevel(plain, stream);
    const entry: LogEntry = {
      id: this.nextLogId++,
      serviceId,
      ts: Date.now(),
      stream,
      level,
      raw,
      plain,
    };

    let buf = this.logs.get(serviceId);
    if (!buf) {
      buf = new LogRingBuffer(MAX_LOG_LINES);
      this.logs.set(serviceId, buf);
    }
    const storedEntry = buf.push(entry);

    const rt = this.runtimes.get(serviceId);
    let immediateDirty = false;
    let counterDirty = false;
    if (rt) {
      rt.logCount++;
      if (level === 'ERROR') {
        rt.errorCount++;
        counterDirty = true;
      } else if (level === 'WARN') {
        rt.warnCount++;
        counterDirty = true;
      }

      if (stream !== 'system') {
        const ep = extractStartupEndpointInfo(plain);
        const {
          urls,
          port,
          isAuthoritativePort,
          authoritativeUrl,
          basePathHint,
          isCompileReadySignal,
          isKeyStartupLine,
        } = ep;
        const managed = this.processes.get(serviceId);
        const isCurrentRun =
          !managed || runToken === undefined || managed.runToken === runToken;
        const wslPort = managed?.wsl?.port;

        if (isKeyStartupLine && plain.trim()) {
          if (!rt.startupKeyLines) rt.startupKeyLines = [];
          const clippedLine = plain.trim().slice(0, 240);
          if (!rt.startupKeyLines.includes(clippedLine) && rt.startupKeyLines.length < 12) {
            rt.startupKeyLines.push(clippedLine);
            immediateDirty = true;
          }
        }

        if (basePathHint && managed && isCurrentRun) {
          if (
            !managed.effectiveBasePath ||
            managed.effectiveBasePath === '/' ||
            Boolean(authoritativeUrl)
          ) {
            managed.effectiveBasePath = basePathHint;
          }
        }

        // Capture first observed runtime listening port (or an authoritative Local:/Loopback: shifted port)
        // while keeping secondary metrics/admin/dependency logs from hijacking an explicit configuredPort.
        if (!wslPort && port && isCurrentRun) {
          const canUpdatePort =
            rt.configuredPort !== undefined
              ? port === rt.configuredPort
                ? rt.actualPort === undefined
                : Boolean(isAuthoritativePort) &&
                  (rt.actualPort === undefined || rt.actualPort === rt.configuredPort)
              : rt.actualPort === undefined;
          if (canUpdatePort) {
            rt.actualPort = port;
            rt.detectedPort = port;
            immediateDirty = true;
            if (managed && managed.targetPort !== undefined && managed.targetPort !== port) {
              managed.targetPort = port;
              managed.portListening = false;
              managed.foreignPortOwnerPids = undefined;
              this.wakeTcpProbe(managed);
            }
          } else if (!rt.detectedPort) {
            rt.detectedPort = port;
            immediateDirty = true;
          }
        }

        // Recompute canonical entryUrl whenever port, basePathHint, or authoritativeUrl is discovered
        const effectivePortForEntry = wslPort ?? rt.actualPort ?? rt.detectedPort;
        if (effectivePortForEntry && (port || basePathHint || authoritativeUrl)) {
          const basePathForEntry =
            basePathHint ||
            managed?.effectiveBasePath ||
            (service ? resolveEffectiveServiceBasePath(service) : undefined);
          const nextEntryUrl = normalizeLoopbackEntryUrl(
            effectivePortForEntry,
            basePathForEntry,
            authoritativeUrl
          );
          if (rt.entryUrl !== nextEntryUrl) {
            rt.entryUrl = nextEntryUrl;
            immediateDirty = true;
          }
        }

        for (const u of urls) {
          if (!rt.detectedUrls.includes(u) && rt.detectedUrls.length < 6) {
            rt.detectedUrls.push(u);
            immediateDirty = true;
          }
        }

        if (rt.status === 'starting' && managed && isCurrentRun) {
          if (isCompileReadySignal && !managed.compileReadyMatched) {
            managed.compileReadyMatched = true;
            this.wakeTcpProbe(managed);
          }
          if (managed.explicitReadyRe) {
            if (!managed.patternMatched && managed.explicitReadyRe.test(plain)) {
              managed.patternMatched = true;
              if (wslPort) {
                // WSL port listening is tracked in monitorWsl
              } else if (managed.targetPort) {
                // Always re-verify live TCP/HTTP connectivity before marking ready
                this.wakeTcpProbe(managed);
              } else {
                this.markServiceReady(serviceId, managed, 'regex');
                immediateDirty = false;
              }
            }
          } else if (!wslPort && managed.targetPort) {
            if (
              !managed.defaultReadyMatched &&
              (DEFAULT_READY_RE.test(plain) ||
                isCompileReadySignal ||
                (port !== undefined && port === managed.targetPort))
            ) {
              managed.defaultReadyMatched = true;
              this.wakeTcpProbe(managed);
            }
          } else if (!wslPort) {
            if (DEFAULT_READY_RE.test(plain) || port !== undefined) {
              managed.defaultReadyMatched = true;
              this.markServiceReady(serviceId, managed, 'regex');
              immediateDirty = false;
            }
          }
        }
      }

      if (immediateDirty) {
        this.dirtyStatusIds.delete(serviceId);
        this.onStatusChange({ ...rt });
      } else if (counterDirty) {
        this.dirtyStatusIds.add(serviceId);
      }
    }

    let q = this.pendingBroadcast.get(serviceId);
    if (!q) {
      q = [];
      this.pendingBroadcast.set(serviceId, q);
    }
    q.push(storedEntry);
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => this.flushPendingLogs(), 30);
    }
  }

  private flushPendingLogs(): void {
    this.flushTimer = null;
    for (const [serviceId, entries] of this.pendingBroadcast.entries()) {
      if (entries.length > 0) {
        this.onLogsBatch(serviceId, entries);
      }
    }
    this.pendingBroadcast.clear();
    if (this.dirtyStatusIds.size > 0) {
      const ids = Array.from(this.dirtyStatusIds);
      this.dirtyStatusIds.clear();
      for (const sid of ids) {
        const rt = this.runtimes.get(sid);
        if (rt) {
          this.onStatusChange({ ...rt });
        }
      }
    }
  }

  private async withLifecycle<T>(serviceId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.lifecycle.get(serviceId) ?? Promise.resolve();
    const current = previous.then(operation, operation);
    this.lifecycle.set(serviceId, current);
    try {
      return await current;
    } finally {
      if (this.lifecycle.get(serviceId) === current) this.lifecycle.delete(serviceId);
    }
  }

  public startService(
    service: ServiceConfig,
    config: AppConfig,
    options?: {
      presetId?: string;
      presetName?: string;
      clearPreviousLogs?: boolean;
      onlyIfStopped?: boolean;
      signal?: AbortSignal;
    }
  ): Promise<ServiceRuntime> {
    return this.withLifecycle(service.id, async () => {
      if (options?.signal?.aborted) throw new Error('编排启动已取消');
      if (options?.onlyIfStopped) {
        const current = this.getRuntime(service.id);
        if (current.status === 'running' || current.status === 'starting') return current;
      }
      return this.launchService(service, config, options);
    });
  }

  private async launchService(
    service: ServiceConfig,
    config: AppConfig,
    options?: { presetId?: string; presetName?: string; clearPreviousLogs?: boolean }
  ): Promise<ServiceRuntime> {
    if (this.processes.has(service.id)) {
      // Must confirm old instance stopped before launching a new one
      await this.stopCurrentService(service.id);
    }

    if (options?.clearPreviousLogs) {
      this.clearLogs(service.id);
    }

    if (!service.wslDistro && !fs.existsSync(service.cwd)) {
      throw new Error(`工作目录不存在: ${service.cwd}`);
    }

    const allRuntimes = service.wslDistro ? [] : await discoverAllRuntimes(config);
    const { preview, spawnEnv, preset } = resolveServiceExecution(
      service,
      config,
      options?.presetId,
      options?.presetName,
      allRuntimes
    );

    const isMpWeixin = !service.wslDistro && service.uniapp?.platform === 'mp-weixin';
    const rawExplicitReadyPattern = validateReadyPattern(service.readyPattern);
    const explicitReadyPattern = isMpWeixin
      ? rawExplicitReadyPattern
        ? `(?:${rawExplicitReadyPattern})|(?:${UNIAPP_MP_READY_PATTERN})`
        : UNIAPP_MP_READY_PATTERN
      : rawExplicitReadyPattern;
    const explicitReadyRe = explicitReadyPattern ? new RegExp(explicitReadyPattern, 'i') : null;
    const targetPort = isMpWeixin ? undefined : preview.port;
    const effectiveBasePath = preview.basePath ?? resolveEffectiveServiceBasePath(service);
    const isFrontendDevServer =
      !service.wslDistro && !isMpWeixin && isServiceFrontendDevServer(service);
    const readyMethod: ServiceReadinessMethod = targetPort
      ? isFrontendDevServer
        ? 'http'
        : 'tcp'
      : explicitReadyRe
        ? 'regex'
        : 'process';
    const mpOutputDir = isMpWeixin ? resolveUniAppOutputDir(service) : undefined;
    const preSpawnAppJsonMtimeMs = (() => {
      if (!mpOutputDir) return null;
      try {
        const st = fs.statSync(path.join(mpOutputDir, 'app.json'));
        return st.mtimeMs;
      } catch {
        return null;
      }
    })();
    const prevRt = this.runtimes.get(service.id);
    const prevStartupDurationMs = prevRt?.startupDurationMs ?? prevRt?.prevStartupDurationMs;

    const rt: ServiceRuntime = {
      wslDistro: service.wslDistro,
      serviceId: service.id,
      status: 'starting',
      readiness: {
        status: 'pending',
        method: readyMethod,
      },
      startedAt: Date.now(),
      readyAt: undefined,
      startupDurationMs: undefined,
      prevStartupDurationMs,
      stoppedAt: undefined,
      exitCode: undefined,
      activePresetId: preset?.id,
      activePresetName: preset?.name,
      configuredPort: preview.port,
      actualPort: undefined,
      portPidVerified: undefined,
      detectedPort: preview.port,
      entryUrl: preview.port ? buildEntryUrl(preview.port, effectiveBasePath, '127.0.0.1') : undefined,
      startupKeyLines: [],
      detectedUrls: [],
      errorCount: 0,
      warnCount: 0,
      logCount: this.logs.get(service.id)?.length || 0,
      memoryMb: undefined,
      resolvedCommand: preview.command,
      lastError: undefined,
    };
    this.runtimes.set(service.id, rt);
    this.onStatusChange({ ...rt });

    const envSummary = preview.presetName
      ? `环境: [${preview.presetName}]${preview.springProfile ? ` (Spring Profile: ${preview.springProfile})` : ''}`
      : '环境: 默认配置';
    this.pushLog(
      service.id,
      `\x1b[36m▶ 启动服务 [${service.name}] · ${envSummary}\x1b[0m`,
      'system',
      service
    );
    this.pushLog(service.id, `\x1b[2m  工作目录: ${service.wslDistro ? `WSL (${service.wslDistro}) · ` : ''}${service.cwd}\x1b[0m`, 'system', service);
    this.pushLog(service.id, `\x1b[2m  执行命令: ${preview.command}\x1b[0m`, 'system', service);
    if (preview.loadedFiles.length > 0) {
      const loadedDesc = preview.loadedFiles
        .map((f) => `${f.path}(${f.exists ? `${f.count}项` : '未找到'})`)
        .join(', ');
      this.pushLog(service.id, `\x1b[2m  加载文件: ${loadedDesc}\x1b[0m`, 'system', service);
    }
    if (preview.resolvedRuntimes) {
      const rtParts = [
        preview.resolvedRuntimes.java
          ? `${preview.resolvedRuntimes.java.name} (${preview.resolvedRuntimes.java.homeDir})`
          : null,
        preview.resolvedRuntimes.maven
          ? `${preview.resolvedRuntimes.maven.name} (${preview.resolvedRuntimes.maven.homeDir})`
          : null,
        preview.resolvedRuntimes.gradle
          ? `${preview.resolvedRuntimes.gradle.name} (${preview.resolvedRuntimes.gradle.homeDir})`
          : null,
        preview.resolvedRuntimes.node
          ? `${preview.resolvedRuntimes.node.name} (${preview.resolvedRuntimes.node.homeDir})`
          : null,
      ].filter(Boolean);
      if (rtParts.length > 0) {
        this.pushLog(service.id, `\x1b[36m  运行环境: ${rtParts.join('  |  ')}\x1b[0m`, 'system', service);
      }
    }

    const wasPortOpenBeforeSpawn =
      !service.wslDistro && targetPort ? await probeTcpPort(targetPort) : false;

    let wsl: WslService | undefined;
    let child: ChildProcess;
    try {
      if (service.wslDistro) {
        wsl = new WslService(service.wslDistro, service.cwd, preview.port);
        const input = wsl.launchInput(preview.command, spawnEnv);
        await wsl.prepare();
        child = wsl.launch(input);
      } else {
        child = spawn(preview.command, {
          cwd: service.cwd,
          env: spawnEnv,
          shell: true,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      }
    } catch (error) {
      if (wsl) void wsl.discard().catch(() => {});
      rt.status = 'error';
      rt.lastError = (error as Error).message;
      rt.stoppedAt = Date.now();
      rt.readiness = {
        status: 'failed',
        method: readyMethod,
        durationMs: Math.max(0, rt.stoppedAt - (rt.startedAt ?? rt.stoppedAt)),
        reason: rt.lastError,
      };
      this.onStatusChange({ ...rt });
      this.pushLog(service.id, `\x1b[31m✖ 进程启动失败: ${rt.lastError}\x1b[0m`, 'system');
      throw error;
    }

    const runToken = this.nextRunToken++;
    const trackedPids = new Set<number>();
    if (!wsl && child.pid) trackedPids.add(child.pid);

    rt.pid = wsl ? undefined : child.pid;
    this.onStatusChange({ ...rt });

    const managed: ManagedProcess = {
      runToken,
      child,
      rootExited: false,
      trackedPids,
      wsl,
      readyResolvers: [],
      configuredPort: targetPort,
      targetPort,
      effectiveBasePath,
      isFrontendDevServer,
      compileReadyMatched: false,
      explicitReadyRe,
      explicitReadyPattern,
      wasPortOpenBeforeSpawn,
      patternMatched: false,
      portListening: false,
      defaultReadyMatched: false,
      readyMethod,
      onReadyHook:
        isMpWeixin && service.uniapp?.autoOpenWeChatDevTools !== false
          ? () => {
              const outDir = mpOutputDir || resolveUniAppOutputDir(service);
              void (async () => {
                this.pushLog(
                  service.id,
                  `\x1b[36m▶ 编译已就绪，正在自动拉起微信开发者工具...\x1b[0m`,
                  'system',
                  undefined,
                  runToken
                );
                // Wait briefly for app.json to finish flushing on disk
                const appJson = path.join(outDir, 'app.json');
                for (let i = 0; i < 12; i++) {
                  if (fs.existsSync(appJson)) break;
                  await delay(250);
                }
                const res = await openInWeChatDevTools(outDir, config);
                if (this.processes.get(service.id)?.runToken !== runToken) return;
                if (res.ok) {
                  this.pushLog(
                    service.id,
                    `\x1b[32m✔ ${res.message}\x1b[0m`,
                    'system',
                    undefined,
                    runToken
                  );
                } else {
                  this.pushLog(
                    service.id,
                    `\x1b[33m⚠ 自动拉起微信开发者工具失败: ${res.error || res.message}\x1b[0m`,
                    'system',
                    undefined,
                    runToken
                  );
                }
              })();
            }
          : undefined,
    };
    this.processes.set(service.id, managed);

    // Proactively snapshot descendant PIDs shortly after launch so even if cmd.exe exits early, children stay tracked
    if (!wsl && child.pid) {
      const rootPid = child.pid;
      setTimeout(() => {
        if (this.processes.get(service.id)?.runToken !== runToken) return;
        void listDescendantPids([rootPid]).then((desc) => {
          const cur = this.processes.get(service.id);
          if (!cur || cur.runToken !== runToken) return;
          for (const p of desc) cur.trackedPids.add(p);
        });
      }, 600).unref?.();
    }

    let readyFallbackTimer: ReturnType<typeof setTimeout> | undefined;
    if (wsl) {
      void this.monitorWsl(service.id, managed, wsl);
    } else if (targetPort) {
      void this.monitorTcpReadiness(service.id, managed, targetPort);
    } else if (isMpWeixin && mpOutputDir) {
      // Fallback disk watcher for mini-program builds in case a custom compiler doesn't emit standard ready logs
      void (async () => {
        const appJsonPath = path.join(mpOutputDir, 'app.json');
        while (this.processes.get(service.id) === managed && !managed.inFlightStop) {
          const currentRt = this.runtimes.get(service.id);
          if (!currentRt || currentRt.status !== 'starting') break;
          try {
            const st = fs.statSync(appJsonPath);
            if (preSpawnAppJsonMtimeMs === null || st.mtimeMs > preSpawnAppJsonMtimeMs + 50) {
              await delay(500);
              if (this.processes.get(service.id) === managed && !managed.inFlightStop) {
                this.markServiceReady(
                  service.id,
                  managed,
                  'regex',
                  undefined,
                  `\x1b[32m✓ 检测到小程序产物 (${appJsonPath}) 已更新，编译就绪\x1b[0m`
                );
              }
              break;
            }
          } catch {
            // app.json not written yet
          }
          await delay(500);
        }
      })();
    } else if (!explicitReadyRe) {
      // Process-alive fallback ONLY when neither port nor readyPattern is configured
      readyFallbackTimer = setTimeout(() => {
        const currentRt = this.runtimes.get(service.id);
        if (
          this.processes.get(service.id) === managed &&
          !managed.inFlightStop &&
          currentRt?.status === 'starting'
        ) {
          this.markServiceReady(service.id, managed, 'process');
        }
      }, 2500);
      readyFallbackTimer.unref?.();
    }

    const stdoutDecoder = new StreamTextDecoder();
    const stderrDecoder = new StreamTextDecoder();
    const stdoutLines = new LogLineReader((line) => this.pushLog(service.id, line, 'stdout', service, runToken));
    const stderrLines = new LogLineReader((line) => this.pushLog(service.id, line, 'stderr', service, runToken));
    child.stdout?.on('data', (chunk: Buffer) => stdoutLines.push(stdoutDecoder.push(chunk)));
    child.stderr?.on('data', (chunk: Buffer) => stderrLines.push(stderrDecoder.push(chunk)));

    child.on('error', (err) => {
      clearTimeout(readyFallbackTimer);
      this.wakeTcpProbe(managed);
      if (this.processes.get(service.id)?.runToken !== runToken) return;
      managed.rootExited = true;
      if (wsl) void wsl.discard().catch(() => {});
      this.pushLog(service.id, `\x1b[31m✖ 进程启动失败: ${err.message}\x1b[0m`, 'system', service, runToken);
      const currentRt = this.runtimes.get(service.id);
      if (currentRt) {
        const stoppedAt = Date.now();
        if (currentRt.status === 'starting') {
          currentRt.readiness = {
            status: 'failed',
            method: managed.readyMethod,
            durationMs: Math.max(0, stoppedAt - (currentRt.startedAt ?? stoppedAt)),
            reason: err.message,
          };
        }
        currentRt.status = 'error';
        currentRt.lastError = err.message;
        currentRt.stoppedAt = stoppedAt;
        this.onStatusChange({ ...currentRt });
      }
      this.processes.delete(service.id);
      managed.readyResolvers.splice(0).forEach((fn) => fn());
    });

    child.on('close', (code, signal) => {
      clearTimeout(readyFallbackTimer);
      managed.rootExited = true;
      this.wakeTcpProbe(managed);
      if (this.processes.get(service.id)?.runToken !== runToken) {
        // Stale exit callback from an older instance; do NOT overwrite the newer instance!
        managed.readyResolvers.splice(0).forEach((fn) => fn());
        return;
      }

      stdoutLines.push(stdoutDecoder.finish());
      stderrLines.push(stderrDecoder.finish());
      stdoutLines.finish();
      stderrLines.finish();

      // If stopService() is actively managing termination, let stopService() verify descendants & finalize status!
      if (managed.inFlightStop) {
        managed.readyResolvers.splice(0).forEach((fn) => fn());
        return;
      }

      // Natural exit: only continue tracking surviving detached children when the outer launcher exited cleanly (code === 0).
      // On non-zero failure exits, do NOT mistake lingering build daemons (e.g. Gradle Daemon) for a running service.
      void (async () => {
        if (!wsl && code === 0) {
          const surviving = await getAlivePids(Array.from(managed.trackedPids));
          if (this.processes.get(service.id)?.runToken !== runToken) return;
          if (managed.inFlightStop) return;

          if (surviving.length > 0) {
            managed.trackedPids = new Set(surviving);
            const currentRt = this.runtimes.get(service.id);
            if (currentRt) {
              currentRt.pid = surviving[0];
              if (currentRt.status === 'starting' && !managed.targetPort && !managed.explicitReadyRe) {
                this.markServiceReady(service.id, managed, 'process');
              } else {
                this.onStatusChange({ ...currentRt });
              }
            }
            this.pushLog(
              service.id,
              `\x1b[33m⚠ 外层启动进程已退出，但托管子进程仍在运行 (PID: ${surviving.join(', ')})，继续跟踪中\x1b[0m`,
              'system',
              service,
              runToken
            );
            return;
          }
        }

        if (wsl && code !== 0) {
          try {
            await wsl.discard();
            await wsl.stop();
          } catch (error) {
            if (this.processes.get(service.id) !== managed || managed.inFlightStop) return;
            this.markWslStopFailure(service.id, managed, (error as Error).message);
            return;
          }
        }
        if (this.processes.get(service.id) !== managed || managed.inFlightStop) return;
        this.processes.delete(service.id);

        const currentRt = this.runtimes.get(service.id);
        if (currentRt) {
          const stoppedAt = Date.now();
          if (currentRt.status === 'starting') {
            currentRt.readiness = {
              status: 'failed',
              method: managed.readyMethod,
              durationMs: Math.max(0, stoppedAt - (currentRt.startedAt ?? stoppedAt)),
              reason: `进程在就绪前退出 (exit code: ${code ?? 'null'}${signal ? `, signal: ${signal}` : ''})`,
            };
          }
          currentRt.exitCode = code;
          currentRt.stoppedAt = stoppedAt;
          currentRt.memoryMb = undefined;
          if (wsl) currentRt.pid = undefined;
          currentRt.status = code === 0 || (!wsl && code === null) ? 'stopped' : 'error';
          this.onStatusChange({ ...currentRt });
        }
        managed.readyResolvers.splice(0).forEach((fn) => fn());

        const exitText =
          code === 0
            ? `\x1b[32m■ 进程已正常退出 (exit code: 0)\x1b[0m`
            : `\x1b[33m■ 进程已终止 (exit code: ${code ?? 'null'}${signal ? `, signal: ${signal}` : ''})\x1b[0m`;
        this.pushLog(service.id, exitText, 'system', service);
      })();
    });

    return { ...rt };
  }

  private markServiceReady(
    serviceId: string,
    managed: ManagedProcess,
    method: ServiceReadinessMethod,
    portForUrl?: number,
    logMsg?: string
  ): boolean {
    if (this.processes.get(serviceId) !== managed || managed.inFlightStop) return false;
    const rt = this.runtimes.get(serviceId);
    if (!rt || rt.status !== 'starting') return false;

    const readyNow = Date.now();
    const elapsed = Math.max(0, readyNow - (rt.startedAt ?? readyNow));
    rt.status = 'running';
    rt.readyAt = readyNow;
    rt.startupDurationMs = elapsed;
    rt.readiness = {
      status: 'ready',
      method,
      durationMs: elapsed,
    };
    if (portForUrl) {
      rt.actualPort = portForUrl;
      rt.detectedPort = portForUrl;
      const url = rt.entryUrl || buildEntryUrl(portForUrl, managed.effectiveBasePath, '127.0.0.1');
      rt.entryUrl = url;
      if (!rt.detectedUrls.includes(url)) {
        rt.detectedUrls.unshift(url);
      }
    }
    this.dirtyStatusIds.delete(serviceId);
    this.onStatusChange({ ...rt });
    managed.readyResolvers.splice(0).forEach((fn) => fn());
    this.wakeTcpProbe(managed);
    if (logMsg) {
      this.pushLog(serviceId, logMsg, 'system', undefined, managed.runToken);
    }
    if (managed.onReadyHook) {
      const hook = managed.onReadyHook;
      managed.onReadyHook = undefined;
      hook();
    }
    return true;
  }

  private wakeTcpProbe(managed: ManagedProcess): void {
    if (managed.probeWake) {
      managed.probeWake();
    } else {
      managed.probeWakePending = true;
    }
  }

  private async monitorTcpReadiness(
    serviceId: string,
    managed: ManagedProcess,
    initialTargetPort: number
  ): Promise<void> {
    const waitSlice = (ms: number) =>
      new Promise<void>((resolve) => {
        if (managed.probeWakePending) {
          managed.probeWakePending = false;
          resolve();
          return;
        }
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          if (managed.probeWake === finish) managed.probeWake = undefined;
          resolve();
        };
        managed.probeWake = finish;
        const timer = setTimeout(finish, ms);
        timer.unref?.();
      });

    const stillWaiting = () => {
      if (this.processes.get(serviceId) !== managed || managed.inFlightStop) return false;
      const rt = this.runtimes.get(serviceId);
      return Boolean(rt && rt.status === 'starting');
    };

    if (!managed.patternMatched && !managed.defaultReadyMatched && !managed.compileReadyMatched) {
      await waitSlice(250);
    }

    let emptyOwnerGraceChecks = 0;
    let loopCount = 0;

    while (stillWaiting()) {
      loopCount++;
      let activePort = managed.targetPort ?? initialTargetPort;
      let tcpOpen = await probeTcpPort(activePort);
      if (!stillWaiting()) break;

      const seedPids = Array.from(managed.trackedPids);
      if (managed.child.pid && !seedPids.includes(managed.child.pid)) {
        seedPids.push(managed.child.pid);
      }

      // Check PID-level port ownership whenever activePort is open or periodically to detect silent port shifts
      let portOwned = false;
      let pidVerified = false;
      if (tcpOpen || loopCount % 2 === 0) {
        const ownership = await this.portOwnershipVerifier(activePort, seedPids);
        if (!stillWaiting()) break;
        for (const p of ownership.expandedPids) {
          managed.trackedPids.add(p);
        }

        if (!ownership.available) {
          // OS tool unavailable: fall back to pre-spawn port check
          portOwned = tcpOpen && (!managed.wasPortOpenBeforeSpawn || managed.defaultReadyMatched);
          managed.foreignPortOwnerPids = undefined;
        } else if (ownership.ownedByService) {
          portOwned = tcpOpen;
          pidVerified = tcpOpen;
          managed.foreignPortOwnerPids = undefined;
        } else {
          if (ownership.ownerPids.length > 0) {
            // Definitively owned by another process tree! Do NOT treat as ready for this service.
            portOwned = false;
            managed.foreignPortOwnerPids = ownership.ownerPids;
          } else if (tcpOpen) {
            emptyOwnerGraceChecks++;
            if (!managed.wasPortOpenBeforeSpawn && emptyOwnerGraceChecks >= 2) {
              portOwned = true;
            }
          }

          // Only adopt an unlogged PID-owned shifted port when configuredPort is occupied by a foreign process on a frontend dev server
          if (managed.isFrontendDevServer && ownership.ownerPids.length > 0) {
            const baseForShift = managed.configuredPort ?? activePort;
            const shifted = pickShiftedPortCandidate(baseForShift, ownership.serviceListeningPorts);
            if (shifted && shifted !== activePort && (await probeTcpPort(shifted))) {
              if (!stillWaiting()) break;
              activePort = shifted;
              managed.targetPort = shifted;
              managed.foreignPortOwnerPids = undefined;
              tcpOpen = true;
              portOwned = true;
              pidVerified = true;
              const rt = this.runtimes.get(serviceId);
              if (rt) {
                rt.actualPort = shifted;
                rt.detectedPort = shifted;
                rt.portPidVerified = true;
                rt.entryUrl = buildEntryUrl(shifted, managed.effectiveBasePath, '127.0.0.1');
                this.onStatusChange({ ...rt });
              }
            }
          }
        }
      }

      managed.portListening = tcpOpen && portOwned;
      const rt = this.runtimes.get(serviceId);
      if (rt && pidVerified && (rt.portPidVerified !== true || rt.actualPort !== activePort)) {
        rt.actualPort = activePort;
        rt.detectedPort = activePort;
        rt.portPidVerified = true;
        if (!rt.entryUrl) {
          rt.entryUrl = buildEntryUrl(activePort, managed.effectiveBasePath, '127.0.0.1');
        }
        this.onStatusChange({ ...rt });
      }

      if (managed.portListening) {
        if (managed.isFrontendDevServer) {
          const logReady = managed.explicitReadyRe
            ? managed.patternMatched
            : managed.compileReadyMatched;
          if (logReady) {
            const curRt = this.runtimes.get(serviceId);
            const probeUrl =
              curRt?.entryUrl || buildEntryUrl(activePort, managed.effectiveBasePath, '127.0.0.1');
            const httpRes = await probeFrontendDevServerHttpReady(probeUrl, 2500);
            if (!stillWaiting()) break;
            if (httpRes.ready) {
              managed.lastHttpProbeReason = undefined;
              if (curRt) {
                curRt.entryUrl = probeUrl;
                curRt.portPidVerified = pidVerified || curRt.portPidVerified;
              }
              const durSec = ((Date.now() - (curRt?.startedAt ?? Date.now())) / 1000).toFixed(1);
              this.markServiceReady(
                serviceId,
                managed,
                'http',
                activePort,
                `\x1b[32m✓ 前端入口 ${probeUrl} 编译完成且 HTTP 探活通过 (HTTP ${httpRes.status})，服务就绪（启动耗时 ${durSec}s）\x1b[0m`
              );
              break;
            } else {
              managed.lastHttpProbeReason = httpRes.reason;
            }
          }
        } else {
          const canReady = managed.explicitReadyRe
            ? managed.patternMatched
            : pidVerified || !managed.wasPortOpenBeforeSpawn || managed.defaultReadyMatched;
          if (canReady) {
            if (managed.explicitReadyRe && !(await probeTcpPort(activePort))) {
              managed.portListening = false;
              await waitSlice(250);
              continue;
            }
            const curRt = this.runtimes.get(serviceId);
            if (curRt) {
              curRt.portPidVerified = pidVerified || curRt.portPidVerified;
            }
            const durSec = ((Date.now() - (curRt?.startedAt ?? Date.now())) / 1000).toFixed(1);
            this.markServiceReady(
              serviceId,
              managed,
              'tcp',
              activePort,
              `\x1b[32m✓ TCP 端口 :${activePort} 探活已连通${pidVerified ? ' (PID 已核验)' : ''}，服务就绪（启动耗时 ${durSec}s）\x1b[0m`
            );
            break;
          }
        }
      }
      await waitSlice(350);
    }
    managed.probeWake = undefined;
    managed.probeWakePending = false;
  }

  private async monitorWsl(serviceId: string, managed: ManagedProcess, wsl: WslService): Promise<void> {
    const current = () => this.processes.get(serviceId) === managed && !managed.rootExited;
    while (current()) {
      const rt = this.runtimes.get(serviceId);
      if (!rt) break;
      const status = managed.inFlightStop ? undefined : await wsl.status().catch(() => undefined);
      if (!current()) break;
      if (status && !managed.inFlightStop) {
        const elapsed = Date.now() - (rt.startedAt ?? Date.now());
        const ready =
          rt.status === 'starting' &&
          (wsl.port
            ? status.listening && (!managed.explicitReadyRe || managed.patternMatched)
            : managed.explicitReadyRe
              ? managed.patternMatched
              : elapsed >= 2500);
        const changed = rt.pid !== status.pid || rt.memoryMb !== status.memoryMb;
        rt.pid = status.pid;
        rt.memoryMb = status.memoryMb;
        if (ready) {
          const method: ServiceReadinessMethod = wsl.port
            ? 'tcp'
            : managed.explicitReadyRe
              ? 'regex'
              : 'process';
          rt.status = 'running';
          rt.readyAt = Date.now();
          rt.startupDurationMs = elapsed;
          rt.readiness = {
            status: 'ready',
            method,
            durationMs: elapsed,
          };
          if (wsl.port) {
            const url = `http://127.0.0.1:${wsl.port}`;
            if (!rt.detectedUrls.includes(url)) rt.detectedUrls.push(url);
            this.pushLog(serviceId, `\x1b[32m✓ WSL 服务正在监听端口 :${wsl.port}\x1b[0m`, 'system');
          }
          managed.readyResolvers.splice(0).forEach((fn) => fn());
        }
        if (ready || changed) this.onStatusChange({ ...rt });
      }
      const delay = rt.status === 'starting' ? 750 : 3500;
      await new Promise<void>((resolve) => setTimeout(resolve, delay).unref());
    }
  }

  public stopService(serviceId: string): Promise<ServiceRuntime> {
    return this.withLifecycle(serviceId, () => this.stopCurrentService(serviceId));
  }

  private async stopCurrentService(serviceId: string): Promise<ServiceRuntime> {
    const managed = this.processes.get(serviceId);
    if (!managed) {
      const rt = this.getRuntime(serviceId);
      rt.status = 'stopped';
      rt.lastError = undefined;
      this.runtimes.set(serviceId, rt);
      this.onStatusChange({ ...rt });
      return rt;
    }

    // Deduplicate concurrent stop calls on the same run
    if (managed.inFlightStop) {
      return managed.inFlightStop;
    }

    const stopPromise = this.performStop(serviceId, managed).finally(() => {
      if (managed.inFlightStop === stopPromise) {
        managed.inFlightStop = undefined;
      }
    });
    managed.inFlightStop = stopPromise;
    return stopPromise;
  }

  private async performStop(serviceId: string, managed: ManagedProcess): Promise<ServiceRuntime> {
    const runToken = managed.runToken;
    const liveRt = this.runtimes.get(serviceId) || this.getRuntime(serviceId);
    this.runtimes.set(serviceId, liveRt);
    liveRt.status = 'stopping';
    liveRt.lastError = undefined;
    this.onStatusChange({ ...liveRt });

    this.pushLog(serviceId, '\x1b[33m■ 正在停止服务及其全部子进程树...\x1b[0m', 'system');

    // Expand full descendant tree BEFORE killing so orphaned children cannot escape tracking
    const seedPids = Array.from(managed.trackedPids);
    if (managed.child.pid && !seedPids.includes(managed.child.pid)) {
      seedPids.push(managed.child.pid);
    }
    let termRes: TerminateTreeResult;
    if (managed.wsl) {
      try {
        await managed.wsl.stop();
        termRes = { ok: true, trackedPids: [], survivingPids: [] };
      } catch (error) {
        termRes = { ok: false, trackedPids: [], survivingPids: [], error: (error as Error).message };
      }
    } else {
      const expanded = await listDescendantPids(seedPids);
      for (const p of expanded) managed.trackedPids.add(p);
      termRes = await this.terminator(Array.from(managed.trackedPids));
    }

    // Also wait briefly for Node ChildProcess 'close' event if root hadn't closed yet
    if (termRes.ok && !managed.rootExited) {
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          resolve();
        };
        managed.child.once('close', finish);
        setTimeout(finish, 800);
      });
    }

    // Re-check whether this run is still current
    if (this.processes.get(serviceId)?.runToken !== runToken) {
      return this.getRuntime(serviceId);
    }

    if (!termRes.ok || termRes.survivingPids.length > 0) {
      if (managed.wsl) {
        const message = termRes.error || 'WSL 服务停止失败';
        this.markWslStopFailure(serviceId, managed, message);
        throw new Error(message);
      }
      // Keep tracking surviving PIDs so user can retry stop! Do NOT falsely report stopped!
      const surviving = termRes.survivingPids.length > 0
        ? termRes.survivingPids
        : Array.from(managed.trackedPids);
      managed.trackedPids = new Set(surviving);
      const errMsg =
        termRes.error || `停止超时：仍有进程存活 (PID: ${surviving.join(', ')})，请重试停止`;

      liveRt.status = 'running';
      liveRt.pid = surviving[0];
      liveRt.lastError = errMsg;
      this.onStatusChange({ ...liveRt });
      this.pushLog(serviceId, `\x1b[31m✖ 停止服务失败: ${errMsg}\x1b[0m`, 'system');
      throw new Error(errMsg);
    }

    // All tracked processes confirmed dead -> safely clear tracking & broadcast stopped
    this.wakeTcpProbe(managed);
    this.processes.delete(serviceId);
    managed.readyResolvers.splice(0).forEach((fn) => fn());
    liveRt.status = 'stopped';
    liveRt.readiness = undefined;
    liveRt.stoppedAt = Date.now();
    liveRt.memoryMb = undefined;
    if (managed.wsl) liveRt.pid = undefined;
    liveRt.lastError = undefined;
    this.onStatusChange({ ...liveRt });
    this.pushLog(serviceId, '\x1b[32m■ 服务及全部子进程已确认退出\x1b[0m', 'system');
    return { ...liveRt };
  }

  private markWslStopFailure(serviceId: string, managed: ManagedProcess, message: string): void {
    const rt = this.runtimes.get(serviceId);
    if (!rt) return;
    rt.status = managed.rootExited ? 'error' : 'running';
    rt.lastError = message;
    managed.readyResolvers.splice(0).forEach((fn) => fn());
    this.onStatusChange({ ...rt });
    this.pushLog(serviceId, `\x1b[31m✖ 停止服务失败: ${message}\x1b[0m`, 'system');
  }

  public async restartService(
    service: ServiceConfig,
    config: AppConfig,
    options?: { presetId?: string; presetName?: string }
  ): Promise<ServiceRuntime> {
    // Only start a new instance if old instance is confirmed stopped!
    await this.stopService(service.id);
    return this.startService(service, config, options);
  }

  public sendInput(serviceId: string, input: string): boolean {
    const managed = this.processes.get(serviceId);
    if (!managed || !managed.child.stdin || managed.child.stdin.destroyed) {
      return false;
    }
    managed.child.stdin.write(input.endsWith('\n') ? input : `${input}\n`);
    this.pushLog(serviceId, `\x1b[35m> ${input}\x1b[0m`, 'system');
    return true;
  }

  public waitForServiceReady(serviceId: string, timeoutMs = 25000): Promise<void> {
    const rt = this.runtimes.get(serviceId);
    if (!rt || rt.status === 'running' || rt.status === 'stopped' || rt.status === 'error') {
      return Promise.resolve();
    }
    const managed = this.processes.get(serviceId);
    if (!managed) return Promise.resolve();

    return new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const done = () => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        const idx = managed.readyResolvers.indexOf(done);
        if (idx !== -1) managed.readyResolvers.splice(idx, 1);
        resolve();
      };
      managed.readyResolvers.push(done);
      timer = setTimeout(() => {
        const curRt = this.runtimes.get(serviceId);
        if (
          this.processes.get(serviceId) === managed &&
          !managed.inFlightStop &&
          curRt?.status === 'starting'
        ) {
          const durationMs = Math.max(0, Date.now() - (curRt.startedAt ?? Date.now()));
          const missing: string[] = [];
          if (managed.targetPort && !managed.portListening) {
            if (managed.foreignPortOwnerPids && managed.foreignPortOwnerPids.length > 0) {
              missing.push(
                `端口 :${managed.targetPort} 已被其它进程 (PID: ${managed.foreignPortOwnerPids.join(', ')}) 占用，当前服务尚未绑定端口`
              );
            } else {
              missing.push(`TCP 端口 :${managed.targetPort} 尚未监听`);
            }
          }
          if (managed.explicitReadyPattern && !managed.patternMatched) {
            missing.push(`就绪日志正则 /${managed.explicitReadyPattern}/ 未匹配`);
          } else if (managed.isFrontendDevServer && !managed.compileReadyMatched) {
            missing.push('前端编译完成日志 (Compiled successfully / App running at / ready in) 尚未出现');
          } else if (managed.isFrontendDevServer && managed.lastHttpProbeReason) {
            missing.push(`前端入口 HTTP 探活未通过 (${managed.lastHttpProbeReason})`);
          }
          const detail = missing.length > 0 ? missing.join('，且') : '进程未在限定时间内就绪';
          curRt.readiness = {
            status: 'timeout',
            method: managed.readyMethod,
            durationMs,
            reason: `等待就绪超时 (${timeoutMs}ms)：${detail}`,
          };
          this.onStatusChange({ ...curRt });
        }
        done();
      }, timeoutMs);
      timer.unref?.();
    });
  }

  public async startGroup(
    group: ServiceGroup,
    config: AppConfig,
    presetOrOptions?: string | StartGroupOptions
  ): Promise<StartGroupResult> {
    const controller = new AbortController();
    const runs = this.activeGroups.get(group.id) ?? new Set<AbortController>();
    this.activeGroups.set(group.id, runs);
    runs.add(controller);
    try {
      const result = await ProcessManager.runGroup(this, group, config, controller.signal, presetOrOptions);
      if (controller.signal.aborted) {
        for (const item of group.items) {
          result.members[item.serviceId] = {
            serviceId: item.serviceId, ok: false, waitOutcome: 'blocked', reason: '编排启动已取消',
          };
        }
      }
      return result;
    } finally {
      runs.delete(controller);
      if (!runs.size && this.activeGroups.get(group.id) === runs) this.activeGroups.delete(group.id);
    }
  }

  private static async runGroup(
    pm: ProcessManager,
    group: ServiceGroup,
    config: AppConfig,
    signal: AbortSignal,
    presetOrOptions?: string | StartGroupOptions
  ): Promise<StartGroupResult> {
    const waitDelay = async (ms: number) => {
      try {
        await delay(ms, undefined, { signal });
      } catch (err) {
        if (!signal.aborted) throw err;
      }
    };
    const opts: StartGroupOptions =
      typeof presetOrOptions === 'string'
        ? { presetNameOverride: presetOrOptions }
        : presetOrOptions || {};
    const targetPresetName = opts.presetNameOverride || group.defaultPresetName;
    const waitForAllReady = Boolean(opts.waitForAllReady);
    const waitTimeoutMs = Math.min(
      120000,
      Math.max(2000, opts.waitTimeoutMs ?? 60000)
    );
    const serviceMap = new Map(config.services.map((s) => [s.id, s]));
    const memberOutcomes: Record<string, GroupMemberStartOutcome> = {};

    const evaluateAfterWait = (serviceId: string, timeoutBudgetMs: number): GroupMemberStartOutcome => {
      const afterRt = pm.getRuntime(serviceId);
      if (afterRt.status === 'running') {
        return { serviceId, ok: true, waitOutcome: 'ready' };
      }
      if (afterRt.status === 'starting' || afterRt.readiness?.status === 'timeout') {
        return {
          serviceId,
          ok: false,
          waitOutcome: 'timeout',
          reason: afterRt.readiness?.reason || `等待就绪超时 (${timeoutBudgetMs}ms)`,
        };
      }
      return {
        serviceId,
        ok: false,
        waitOutcome: 'failed',
        reason: afterRt.lastError || afterRt.readiness?.reason || '启动异常退出',
      };
    };

    // Deduplicate group items by serviceId while preserving declaration order
    const seenIds = new Set<string>();
    const allUniqueItems: ServiceGroupItem[] = [];
    for (const item of group.items) {
      if (!seenIds.has(item.serviceId)) {
        seenIds.add(item.serviceId);
        allUniqueItems.push(item);
      }
    }

    const fullDepsMap = sanitizeGroupDependencies(allUniqueItems);

    let uniqueItems = allUniqueItems;
    let depsMap = fullDepsMap;
    if (opts.targetServiceId) {
      const chainIds = collectUpstreamDependencyIds(fullDepsMap, allUniqueItems, opts.targetServiceId);
      if (chainIds.size === 0) return { members: memberOutcomes };
      uniqueItems = allUniqueItems.filter((it) => chainIds.has(it.serviceId));
      depsMap = new Map<string, string[]>();
      for (const it of uniqueItems) {
        depsMap.set(
          it.serviceId,
          (fullDepsMap.get(it.serviceId) || []).filter((d) => chainIds.has(d))
        );
      }
    }

    const hasExplicitDeps = Array.from(depsMap.values()).some((deps) => deps.length > 0);

    if (hasExplicitDeps) {
      type UpstreamOutcome = { ok: boolean; reason?: string };
      const dependedBySomeone = new Set<string>();
      for (const deps of depsMap.values()) {
        for (const d of deps) dependedBySomeone.add(d);
      }

      const resolvers = new Map<string, (res: UpstreamOutcome) => void>();
      const outcomes = new Map<string, Promise<UpstreamOutcome>>();
      for (const item of uniqueItems) {
        outcomes.set(
          item.serviceId,
          new Promise<UpstreamOutcome>((resolve) => {
            resolvers.set(item.serviceId, resolve);
          })
        );
      }

      const logSys = (sid: string, msg: string) => {
        if (typeof pm.pushLog === 'function') {
          pm.pushLog(sid, msg, 'system');
        }
      };

      const markBlockedRuntime = (sid: string, errMsg: string) => {
        if (pm.runtimes instanceof Map) {
          const cur = pm.getRuntime(sid);
          if (cur.status === 'stopped') {
            cur.lastError = errMsg;
            pm.runtimes.set(sid, cur);
            if (typeof pm.onStatusChange === 'function') {
              pm.onStatusChange({ ...cur });
            }
          }
        }
      };

      await Promise.all(
        uniqueItems.map(async (item) => {
          const finish = (
            res: UpstreamOutcome,
            waitOutcome: GroupMemberWaitStatus,
            detailReason?: string
          ) => {
            memberOutcomes[item.serviceId] = {
              serviceId: item.serviceId,
              ok: res.ok,
              waitOutcome,
              reason: detailReason ?? res.reason,
            };
            resolvers.get(item.serviceId)?.(res);
          };
          const svc = serviceMap.get(item.serviceId);
          if (!svc) {
            finish({ ok: false, reason: '服务配置不存在' }, 'missing');
            return;
          }

          const myDeps = depsMap.get(svc.id) || [];
          if (myDeps.length > 0) {
            const depInfos = myDeps.map((depId) => {
              const depSvc = serviceMap.get(depId);
              const label = depSvc
                ? depSvc.port
                  ? `${depSvc.name} (:${depSvc.port})`
                  : depSvc.name
                : depId;
              return { depId, label };
            });

            logSys(
              svc.id,
              `\x1b[36m⏳ 编排依赖：等待上游服务 [${depInfos.map((d) => d.label).join('、')}] 就绪...\x1b[0m`
            );

            const failedDeps: string[] = [];
            for (const { depId, label } of depInfos) {
              const outcome = (await outcomes.get(depId)) || { ok: false, reason: '未知状态' };
              if (!outcome.ok) {
                failedDeps.push(outcome.reason ? `${label}（${outcome.reason}）` : label);
              }
            }

            if (failedDeps.length > 0) {
              const reasonText = `上游依赖 [${failedDeps.join('、')}] 未就绪`;
              logSys(
                svc.id,
                `\x1b[31m⛔ 编排阻塞：${reasonText}，已跳过启动当前服务\x1b[0m`
              );
              markBlockedRuntime(svc.id, reasonText);
              finish({ ok: false, reason: '上游依赖未就绪' }, 'blocked', reasonText);
              return;
            }

            logSys(svc.id, '\x1b[32m✓ 上游依赖已满足，开始启动当前服务\x1b[0m');
          }

          if (signal.aborted) {
            finish({ ok: false, reason: '编排启动已取消' }, 'blocked');
            return;
          }
          const curStatus = pm.getRuntime(svc.id).status;
          const wasAlreadyRunning = curStatus === 'running';
          if (curStatus !== 'running' && curStatus !== 'starting') {
            try {
              await pm.startService(svc, config, {
                signal,
                onlyIfStopped: true,
                presetId: item.presetId,
                presetName: item.presetId ? undefined : targetPresetName,
              });
            } catch (err: unknown) {
              const msg = err instanceof Error ? err.message : String(err);
              finish({ ok: false, reason: `启动失败: ${msg}` }, 'failed');
              return;
            }
          }

          const mustWaitReady =
            dependedBySomeone.has(svc.id) || Boolean(item.waitForReady) || waitForAllReady;
          let waitOutcome: GroupMemberWaitStatus = wasAlreadyRunning ? 'already_running' : 'started';
          if (mustWaitReady) {
            if (!wasAlreadyRunning) {
              await pm.waitForServiceReady(svc.id, waitTimeoutMs);
              const evalRes = evaluateAfterWait(svc.id, waitTimeoutMs);
              if (!evalRes.ok) {
                finish(
                  {
                    ok: false,
                    reason: evalRes.waitOutcome === 'timeout' ? '等待就绪超时' : '启动异常退出',
                  },
                  evalRes.waitOutcome,
                  evalRes.reason
                );
                return;
              }
              waitOutcome = 'ready';
            }
          } else {
            const afterRt = pm.getRuntime(svc.id);
            if (afterRt.status === 'error') {
              finish(
                { ok: false, reason: '启动异常退出' },
                'failed',
                afterRt.lastError || '启动异常退出'
              );
              return;
            }
          }

          if (item.delayMs && item.delayMs > 0) {
            await waitDelay(item.delayMs);
          }
          finish({ ok: true }, waitOutcome);
        })
      );
      return { members: memberOutcomes };
    }

    if (group.launchMode === 'parallel') {
      await Promise.all(
        uniqueItems.map(async (item) => {
          const svc = serviceMap.get(item.serviceId);
          if (!svc) {
            memberOutcomes[item.serviceId] = {
              serviceId: item.serviceId,
              ok: false,
              waitOutcome: 'missing',
              reason: '服务配置不存在',
            };
            return;
          }
          const st = pm.getRuntime(svc.id).status;
          if (st === 'running') {
            memberOutcomes[svc.id] = {
              serviceId: svc.id,
              ok: true,
              waitOutcome: 'already_running',
            };
            return;
          }
          if (st !== 'starting') {
            try {
              await pm.startService(svc, config, {
                signal,
                onlyIfStopped: true,
                presetId: item.presetId,
                presetName: item.presetId ? undefined : targetPresetName,
              });
            } catch (err: unknown) {
              const msg = err instanceof Error ? err.message : String(err);
              memberOutcomes[svc.id] = {
                serviceId: svc.id,
                ok: false,
                waitOutcome: 'failed',
                reason: `启动失败: ${msg}`,
              };
              // Do not abort launching other services in the group
              return;
            }
          }
          if (waitForAllReady || item.waitForReady) {
            await pm.waitForServiceReady(svc.id, waitTimeoutMs);
            memberOutcomes[svc.id] = evaluateAfterWait(svc.id, waitTimeoutMs);
          } else {
            const afterRt = pm.getRuntime(svc.id);
            memberOutcomes[svc.id] =
              afterRt.status === 'error'
                ? {
                    serviceId: svc.id,
                    ok: false,
                    waitOutcome: 'failed',
                    reason: afterRt.lastError || '启动异常退出',
                  }
                : { serviceId: svc.id, ok: true, waitOutcome: 'started' };
          }
        })
      );
      return { members: memberOutcomes };
    }

    for (const item of uniqueItems) {
      if (signal.aborted) break;
      const svc = serviceMap.get(item.serviceId);
      if (!svc) {
        memberOutcomes[item.serviceId] = {
          serviceId: item.serviceId,
          ok: false,
          waitOutcome: 'missing',
          reason: '服务配置不存在',
        };
        continue;
      }
      const st = pm.getRuntime(svc.id).status;
      if (st === 'running') {
        memberOutcomes[svc.id] = {
          serviceId: svc.id,
          ok: true,
          waitOutcome: 'already_running',
        };
        continue;
      }
      if (st !== 'starting') {
        try {
          await pm.startService(svc, config, {
            signal,
            onlyIfStopped: true,
            presetId: item.presetId,
            presetName: item.presetId ? undefined : targetPresetName,
          });
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          memberOutcomes[svc.id] = {
            serviceId: svc.id,
            ok: false,
            waitOutcome: 'failed',
            reason: `启动失败: ${msg}`,
          };
          // Continue launching remaining services even if one fails
          continue;
        }
      }
      if (item.waitForReady || waitForAllReady) {
        const seqTimeout = waitForAllReady ? waitTimeoutMs : 15000;
        await pm.waitForServiceReady(svc.id, seqTimeout);
        memberOutcomes[svc.id] = evaluateAfterWait(svc.id, seqTimeout);
      } else {
        const afterRt = pm.getRuntime(svc.id);
        memberOutcomes[svc.id] =
          afterRt.status === 'error'
            ? {
                serviceId: svc.id,
                ok: false,
                waitOutcome: 'failed',
                reason: afterRt.lastError || '启动异常退出',
              }
            : { serviceId: svc.id, ok: true, waitOutcome: 'started' };
      }
      if (item.delayMs && item.delayMs > 0) {
        await waitDelay(item.delayMs);
      }
    }
    return { members: memberOutcomes };
  }

  public async stopGroup(group: ServiceGroup): Promise<void> {
    const runs = this.activeGroups.get(group.id);
    this.activeGroups.delete(group.id);
    runs?.forEach((run) => run.abort());
    const reversed = [...group.items].reverse();
    const failures: string[] = [];
    for (const item of reversed) {
      try {
        await this.stopService(item.serviceId);
      } catch (err: unknown) {
        failures.push(`${item.serviceId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (failures.length > 0) {
      throw new Error(`编排组停止部分失败: ${failures.join('; ')}`);
    }
  }

  public async stopAll(): Promise<void> {
    const ids = Array.from(new Set([...this.processes.keys(), ...this.lifecycle.keys()]));
    const results = await Promise.allSettled(ids.map((id) => this.stopService(id)));
    const errors = results
      .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
      .map((r) => (r.reason instanceof Error ? r.reason.message : String(r.reason)));
    if (errors.length > 0) {
      console.error('stopAll failures:', errors.join('; '));
    }
  }

  public dispose(): void {
    if (this.statsTimer) clearInterval(this.statsTimer);
    if (this.flushTimer) clearTimeout(this.flushTimer);
  }
}

export function sanitizeGroupDependencies(items: ServiceGroupItem[]): Map<string, string[]> {
  const memberIds = new Set(items.map((it) => it.serviceId));
  const depsMap = new Map<string, string[]>();

  for (const it of items) {
    const clean: string[] = [];
    for (const dep of it.dependsOn || []) {
      if (dep !== it.serviceId && memberIds.has(dep) && !clean.includes(dep)) {
        clean.push(dep);
      }
    }
    depsMap.set(it.serviceId, clean);
  }

  // Break cycles greedily using 3-color DFS marking (0=unvisited, 1=visiting, 2=done)
  const state = new Map<string, number>();
  const dfs = (node: string) => {
    state.set(node, 1);
    const neighbors = depsMap.get(node) || [];
    const kept: string[] = [];
    for (const nb of neighbors) {
      const st = state.get(nb) ?? 0;
      if (st === 1) {
        // Drop back-edge to prevent deadlock
        continue;
      }
      if (st === 0) {
        kept.push(nb);
        dfs(nb);
      } else {
        kept.push(nb);
      }
    }
    depsMap.set(node, kept);
    state.set(node, 2);
  };

  for (const it of items) {
    if ((state.get(it.serviceId) ?? 0) === 0) {
      dfs(it.serviceId);
    }
  }
  return depsMap;
}

function collectUpstreamDependencyIds(
  depsMap: Map<string, string[]>,
  items: ServiceGroupItem[],
  targetServiceId: string
): Set<string> {
  const result = new Set<string>();
  if (!items.some((it) => it.serviceId === targetServiceId)) {
    return result;
  }
  const visit = (id: string) => {
    if (result.has(id)) return;
    result.add(id);
    for (const dep of depsMap.get(id) || []) {
      visit(dep);
    }
  };
  visit(targetServiceId);
  return result;
}

const PORTABLE_REGEX_LETTER_ESCAPES = new Set([
  'd', 'D', 'w', 'W', 's', 'S', 'b', 'B', 'n', 'r', 't', 'f', 'v', 'x', 'u',
]);

function checkPortableReadyPatternSyntax(pattern: string): void {
  let inCharClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\') {
      if (i + 1 >= pattern.length) break;
      const next = pattern[i + 1];
      if (!inCharClass) {
        if (next >= '0' && next <= '9') {
          throw new Error(
            '就绪日志正则 (readyPattern) 不支持反向引用 (\\1-\\9)，请使用双端兼容的线性正则语法'
          );
        }
        if (next === 'k') {
          throw new Error(
            '就绪日志正则 (readyPattern) 不支持命名反向引用 (\\k<...>)，请使用双端兼容的线性正则语法'
          );
        }
        if (
          ((next >= 'a' && next <= 'z') || (next >= 'A' && next <= 'Z')) &&
          !PORTABLE_REGEX_LETTER_ESCAPES.has(next)
        ) {
          throw new Error(
            `就绪日志正则 (readyPattern) 包含不兼容的转义序列 (\\${next})，请使用双端兼容的正则语法`
          );
        }
      }
      i += 1;
      continue;
    }
    if (inCharClass) {
      if (ch === ']') {
        inCharClass = false;
      }
      continue;
    }
    if (ch === '[') {
      if (pattern[i + 1] === ']') {
        throw new Error('就绪日志正则 (readyPattern) 包含空字符类 []，请使用双端兼容的正则语法');
      }
      if (pattern[i + 1] === '^' && pattern[i + 2] === ']') {
        throw new Error('就绪日志正则 (readyPattern) 包含不兼容字符类 [^]，请使用 [\\s\\S] 或 .');
      }
      inCharClass = true;
      continue;
    }
    if (ch === '(' && pattern[i + 1] === '?') {
      const after = pattern[i + 2];
      if (after === ':') {
        i += 2;
        continue;
      }
      if (after === '=' || after === '!') {
        throw new Error(
          '就绪日志正则 (readyPattern) 不支持前后瞻断言 (?= / (?! / (?<= / (?<!)，请使用双端兼容的线性正则语法'
        );
      }
      if (after === '<') {
        const afterLt = pattern[i + 3];
        if (afterLt === '=' || afterLt === '!') {
          throw new Error(
            '就绪日志正则 (readyPattern) 不支持前后瞻断言 (?= / (?! / (?<= / (?<!)，请使用双端兼容的线性正则语法'
          );
        }
        i += 2;
        continue;
      }
      throw new Error(
        '就绪日志正则 (readyPattern) 不支持内联标志或引擎专用分组语法 (?...)，请使用双端兼容的正则语法（匹配默认忽略大小写）'
      );
    }
  }
}

export function validateReadyPattern(pattern?: string | null): string | undefined {
  if (pattern === undefined || pattern === null) return undefined;
  if (typeof pattern !== 'string') {
    throw new Error('就绪日志正则 (readyPattern) 必须是字符串');
  }
  const trimmed = pattern.trim();
  if (!trimmed) return undefined;
  checkPortableReadyPatternSyntax(trimmed);
  try {
    new RegExp(trimmed, 'i');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`就绪日志正则 (readyPattern) 无效: ${msg}`);
  }
  return trimmed;
}
