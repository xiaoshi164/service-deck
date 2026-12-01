import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { TextDecoder } from 'node:util';
import type {
  AppConfig,
  LogEntry,
  LogLevel,
  ServiceConfig,
  ServiceGroup,
  ServiceRuntime,
} from '../shared/types.js';
import { resolveServiceExecution } from './envResolver.js';
import { getProcessMemoryMap, killProcessTree } from './portManager.js';
import { discoverAllRuntimes } from './runtimeManager.js';

const MAX_LOG_LINES = 10000;
const ANSI_REGEX = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g;

const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });
let gbDecoder: TextDecoder | null = null;
try {
  gbDecoder = new TextDecoder('gb18030');
} catch {
  gbDecoder = null;
}

function decodeBuffer(buf: Buffer): string {
  try {
    return utf8FatalDecoder.decode(buf);
  } catch {
    if (gbDecoder) {
      return gbDecoder.decode(buf);
    }
    return buf.toString('utf-8');
  }
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI_REGEX, '');
}

function detectLogLevel(plain: string, stream: 'stdout' | 'stderr' | 'system'): LogLevel {
  if (stream === 'system') return 'SYSTEM';
  // Explicit level markers (Spring Boot, Logback, Log4j, Vite, Node, Python)
  if (
    /\b(ERROR|FATAL|SEVERE|CRITICAL)\b/.test(plain) ||
    /Exception:|Error:|Caused by:|\tat [a-zA-Z0-9_.$]+\(/.test(plain) ||
    (stream === 'stderr' && !/\b(INFO|WARN|WARNING|DEBUG|TRACE)\b/.test(plain) && plain.trim().length > 0)
  ) {
    // Some tools like Vite/Maven write progress to stderr; only mark ERROR if it looks like error or stderr without benign keywords
    if (stream === 'stderr' && /Downloading|Downloaded|Progress|ExperimentalWarning|DeprecationWarning/i.test(plain)) {
      return /Warning/i.test(plain) ? 'WARN' : 'INFO';
    }
    return 'ERROR';
  }
  if (/\b(WARN|WARNING)\b/.test(plain)) return 'WARN';
  if (/\b(DEBUG|TRACE)\b/.test(plain)) return 'DEBUG';
  if (/\bINFO\b/.test(plain)) return 'INFO';
  return 'PLAIN';
}

function extractUrlsAndPort(plain: string): { urls: string[]; port?: number } {
  const urls: string[] = [];
  const urlMatches = plain.match(/https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|[\w.-]+)(?::\d{2,5})[^\s"'<>)]*/gi);
  if (urlMatches) {
    for (const u of urlMatches) {
      const cleaned = u.replace(/[.,;]+$/, '');
      urls.push(cleaned);
    }
  }

  let port: number | undefined;
  const strongPortPatterns = [
    /Tomcat started on port\(s\):\s*(\d{2,5})/i,
    /Netty started on port\s*(\d{2,5})/i,
    /Undertow started on port\(s\)\s*(\d{2,5})/i,
    /listening on (?:port\s*|.*:)(\d{2,5})/i,
    /Local:\s*https?:\/\/[^:\s]+:(\d{2,5})/i,
  ];
  for (const re of strongPortPatterns) {
    const m = plain.match(re);
    if (m) {
      port = Number(m[1]);
      break;
    }
  }
  return { urls, port };
}

interface ManagedProcess {
  child: ChildProcess;
  stdoutRemainder: string;
  stderrRemainder: string;
  readyResolvers: Array<() => void>;
}

export class ProcessManager {
  private processes = new Map<string, ManagedProcess>();
  private runtimes = new Map<string, ServiceRuntime>();
  private logs = new Map<string, LogEntry[]>();
  private pendingBroadcast = new Map<string, LogEntry[]>();
  private flushTimer: NodeJS.Timeout | null = null;
  private statsTimer: NodeJS.Timeout | null = null;
  private nextLogId = 1;

  private onStatusChange: (runtime: ServiceRuntime) => void;
  private onLogsBatch: (serviceId: string, entries: LogEntry[]) => void;
  private onLogsCleared: (serviceId: string) => void;

  constructor(callbacks: {
    onStatusChange: (runtime: ServiceRuntime) => void;
    onLogsBatch: (serviceId: string, entries: LogEntry[]) => void;
    onLogsCleared: (serviceId: string) => void;
  }) {
    this.onStatusChange = callbacks.onStatusChange;
    this.onLogsBatch = callbacks.onLogsBatch;
    this.onLogsCleared = callbacks.onLogsCleared;

    // Poll memory usage every 3.5s for running processes
    this.statsTimer = setInterval(() => {
      void this.pollMemoryStats();
    }, 3500);
  }

  private async pollMemoryStats(): Promise<void> {
    const runningEntries: Array<[string, number]> = [];
    for (const [serviceId, rt] of this.runtimes.entries()) {
      if ((rt.status === 'running' || rt.status === 'starting') && rt.pid) {
        runningEntries.push([serviceId, rt.pid]);
      }
    }
    if (runningEntries.length === 0) return;

    const memMap = await getProcessMemoryMap(runningEntries.map(([, pid]) => pid));
    for (const [serviceId, pid] of runningEntries) {
      const mb = memMap.get(pid);
      const rt = this.runtimes.get(serviceId);
      if (rt && mb !== undefined && rt.memoryMb !== mb) {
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

  public getLogs(serviceId: string, limit?: number): LogEntry[] {
    const list = this.logs.get(serviceId) || [];
    if (limit && list.length > limit) {
      return list.slice(list.length - limit);
    }
    return list;
  }

  public clearLogs(serviceId: string): void {
    this.logs.set(serviceId, []);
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

  private pushLog(
    serviceId: string,
    raw: string,
    stream: 'stdout' | 'stderr' | 'system',
    service?: ServiceConfig
  ): void {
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
      buf = [];
      this.logs.set(serviceId, buf);
    }
    buf.push(entry);
    if (buf.length > MAX_LOG_LINES) {
      buf.splice(0, buf.length - MAX_LOG_LINES);
    }

    const rt = this.runtimes.get(serviceId);
    let statusDirty = false;
    if (rt) {
      rt.logCount++;
      if (level === 'ERROR') {
        rt.errorCount++;
        statusDirty = true;
      } else if (level === 'WARN') {
        rt.warnCount++;
        statusDirty = true;
      }

      if (stream !== 'system') {
        const { urls, port } = extractUrlsAndPort(plain);
        if (port && rt.detectedPort !== port) {
          rt.detectedPort = port;
          statusDirty = true;
        }
        for (const u of urls) {
          if (!rt.detectedUrls.includes(u) && rt.detectedUrls.length < 6) {
            rt.detectedUrls.push(u);
            statusDirty = true;
          }
        }

        // Check ready pattern
        if (rt.status === 'starting') {
          const readyRe = service?.readyPattern
            ? safeRegExp(service.readyPattern)
            : /(Started .* in .* seconds|Tomcat started on port|ready in \d+|listening on|Local:\s*https?:\/\/)/i;
          if ((readyRe && readyRe.test(plain)) || port !== undefined) {
            rt.status = 'running';
            statusDirty = true;
            const managed = this.processes.get(serviceId);
            if (managed) {
              const resolvers = managed.readyResolvers.splice(0);
              resolvers.forEach((fn) => fn());
            }
          }
        }
      }

      if (statusDirty) {
        this.onStatusChange({ ...rt });
      }
    }

    // Queue batched WebSocket broadcast
    let q = this.pendingBroadcast.get(serviceId);
    if (!q) {
      q = [];
      this.pendingBroadcast.set(serviceId, q);
    }
    q.push(entry);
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
  }

  public async startService(
    service: ServiceConfig,
    config: AppConfig,
    options?: { presetId?: string; presetName?: string; clearPreviousLogs?: boolean }
  ): Promise<ServiceRuntime> {
    if (this.processes.has(service.id)) {
      await this.stopService(service.id);
    }

    if (options?.clearPreviousLogs) {
      this.clearLogs(service.id);
    }

    if (!fs.existsSync(service.cwd)) {
      throw new Error(`工作目录不存在: ${service.cwd}`);
    }

    const allRuntimes = await discoverAllRuntimes(config);
    const { preview, spawnEnv, preset } = resolveServiceExecution(
      service,
      config,
      options?.presetId,
      options?.presetName,
      allRuntimes
    );

    const rt: ServiceRuntime = {
      serviceId: service.id,
      status: 'starting',
      startedAt: Date.now(),
      stoppedAt: undefined,
      exitCode: undefined,
      activePresetId: preset?.id,
      activePresetName: preset?.name,
      detectedPort: preview.port,
      detectedUrls: [],
      errorCount: 0,
      warnCount: 0,
      logCount: this.logs.get(service.id)?.length || 0,
      memoryMb: undefined,
      resolvedCommand: preview.command,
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
    this.pushLog(
      service.id,
      `\x1b[2m  工作目录: ${service.cwd}\x1b[0m`,
      'system',
      service
    );
    this.pushLog(
      service.id,
      `\x1b[2m  执行命令: ${preview.command}\x1b[0m`,
      'system',
      service
    );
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
        preview.resolvedRuntimes.node
          ? `${preview.resolvedRuntimes.node.name} (${preview.resolvedRuntimes.node.homeDir})`
          : null,
      ].filter(Boolean);
      if (rtParts.length > 0) {
        this.pushLog(service.id, `\x1b[36m  运行环境: ${rtParts.join('  |  ')}\x1b[0m`, 'system', service);
      }
    }

    const child = spawn(preview.command, {
      cwd: service.cwd,
      env: spawnEnv,
      shell: true,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    rt.pid = child.pid;
    this.onStatusChange({ ...rt });

    const managed: ManagedProcess = {
      child,
      stdoutRemainder: '',
      stderrRemainder: '',
      readyResolvers: [],
    };
    this.processes.set(service.id, managed);

    // Fallback: mark running after 2.5s if process is still alive and didn't match readyPattern
    const readyFallbackTimer = setTimeout(() => {
      const currentRt = this.runtimes.get(service.id);
      if (this.processes.get(service.id) === managed && currentRt?.status === 'starting') {
        currentRt.status = 'running';
        this.onStatusChange({ ...currentRt });
        const resolvers = managed.readyResolvers.splice(0);
        resolvers.forEach((fn) => fn());
      }
    }, 2500);

    const handleChunk = (chunk: Buffer, stream: 'stdout' | 'stderr') => {
      const text = decodeBuffer(chunk).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      const key = stream === 'stdout' ? 'stdoutRemainder' : 'stderrRemainder';
      const combined = managed[key] + text;
      const lines = combined.split('\n');
      managed[key] = lines.pop() ?? '';
      for (const line of lines) {
        this.pushLog(service.id, line, stream, service);
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => handleChunk(chunk, 'stdout'));
    child.stderr?.on('data', (chunk: Buffer) => handleChunk(chunk, 'stderr'));

    child.on('error', (err) => {
      clearTimeout(readyFallbackTimer);
      this.pushLog(service.id, `\x1b[31m✖ 进程启动失败: ${err.message}\x1b[0m`, 'system', service);
      const currentRt = this.runtimes.get(service.id);
      if (currentRt) {
        currentRt.status = 'error';
        currentRt.stoppedAt = Date.now();
        this.onStatusChange({ ...currentRt });
      }
      this.processes.delete(service.id);
      managed.readyResolvers.splice(0).forEach((fn) => fn());
    });

    child.on('close', (code, signal) => {
      clearTimeout(readyFallbackTimer);
      if (managed.stdoutRemainder) {
        this.pushLog(service.id, managed.stdoutRemainder, 'stdout', service);
        managed.stdoutRemainder = '';
      }
      if (managed.stderrRemainder) {
        this.pushLog(service.id, managed.stderrRemainder, 'stderr', service);
        managed.stderrRemainder = '';
      }

      const wasManaged = this.processes.get(service.id) === managed;
      if (wasManaged) {
        this.processes.delete(service.id);
      }
      managed.readyResolvers.splice(0).forEach((fn) => fn());

      const currentRt = this.runtimes.get(service.id);
      if (currentRt && wasManaged) {
        const wasStopping = currentRt.status === 'stopping';
        currentRt.exitCode = code;
        currentRt.stoppedAt = Date.now();
        currentRt.memoryMb = undefined;
        currentRt.status = wasStopping || code === 0 || code === null ? 'stopped' : 'error';
        this.onStatusChange({ ...currentRt });
      }

      const exitText =
        code === 0
          ? `\x1b[32m■ 进程已正常退出 (exit code: 0)\x1b[0m`
          : `\x1b[33m■ 进程已终止 (exit code: ${code ?? 'null'}${signal ? `, signal: ${signal}` : ''})\x1b[0m`;
      this.pushLog(service.id, exitText, 'system', service);
    });

    return { ...rt };
  }

  public async stopService(serviceId: string): Promise<ServiceRuntime> {
    const managed = this.processes.get(serviceId);
    const rt = this.getRuntime(serviceId);
    if (!managed) {
      rt.status = 'stopped';
      this.runtimes.set(serviceId, rt);
      this.onStatusChange({ ...rt });
      return rt;
    }

    const liveRt = this.runtimes.get(serviceId)!;
    liveRt.status = 'stopping';
    this.onStatusChange({ ...liveRt });
    this.pushLog(serviceId, '\x1b[33m■ 正在停止服务及其子进程树...\x1b[0m', 'system');

    const pid = managed.child.pid;
    if (pid) {
      try {
        await killProcessTree(pid);
      } catch {
        managed.child.kill('SIGTERM');
      }
    } else {
      managed.child.kill('SIGTERM');
    }

    // Wait briefly for close event
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      managed.child.once('close', finish);
      setTimeout(finish, 1800);
    });

    if (this.processes.get(serviceId) === managed) {
      this.processes.delete(serviceId);
      liveRt.status = 'stopped';
      liveRt.stoppedAt = Date.now();
      liveRt.memoryMb = undefined;
      this.onStatusChange({ ...liveRt });
    }

    return this.getRuntime(serviceId);
  }

  public async restartService(
    service: ServiceConfig,
    config: AppConfig,
    options?: { presetId?: string; presetName?: string }
  ): Promise<ServiceRuntime> {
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

  private waitForServiceReady(serviceId: string, timeoutMs = 25000): Promise<void> {
    const rt = this.runtimes.get(serviceId);
    if (!rt || rt.status === 'running' || rt.status === 'stopped' || rt.status === 'error') {
      return Promise.resolve();
    }
    const managed = this.processes.get(serviceId);
    if (!managed) return Promise.resolve();

    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      managed.readyResolvers.push(done);
      setTimeout(done, timeoutMs);
    });
  }

  public async startGroup(
    group: ServiceGroup,
    config: AppConfig,
    presetNameOverride?: string
  ): Promise<void> {
    const targetPresetName = presetNameOverride || group.defaultPresetName;
    const serviceMap = new Map(config.services.map((s) => [s.id, s]));

    if (group.launchMode === 'parallel') {
      await Promise.all(
        group.items.map(async (item) => {
          const svc = serviceMap.get(item.serviceId);
          if (!svc) return;
          await this.startService(svc, config, {
            presetId: item.presetId,
            presetName: item.presetId ? undefined : targetPresetName,
          });
        })
      );
      return;
    }

    // Sequential orchestration
    for (const item of group.items) {
      const svc = serviceMap.get(item.serviceId);
      if (!svc) continue;
      await this.startService(svc, config, {
        presetId: item.presetId,
        presetName: item.presetId ? undefined : targetPresetName,
      });
      if (item.waitForReady) {
        await this.waitForServiceReady(svc.id, 30000);
      }
      if (item.delayMs && item.delayMs > 0) {
        await new Promise((r) => setTimeout(r, item.delayMs));
      }
    }
  }

  public async stopGroup(group: ServiceGroup): Promise<void> {
    const reversed = [...group.items].reverse();
    await Promise.all(reversed.map((item) => this.stopService(item.serviceId)));
  }

  public async stopAll(): Promise<void> {
    const ids = Array.from(this.processes.keys());
    await Promise.all(ids.map((id) => this.stopService(id)));
  }

  public dispose(): void {
    if (this.statsTimer) clearInterval(this.statsTimer);
    if (this.flushTimer) clearTimeout(this.flushTimer);
  }
}

function safeRegExp(pattern: string): RegExp | null {
  try {
    return new RegExp(pattern, 'i');
  } catch {
    return null;
  }
}
