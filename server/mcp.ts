import toolDefinitions from '../shared/mcp-tools.json' with { type: 'json' };
import type { Request, Response } from 'express';
import type {
  AppConfig,
  LogEntry,
  McpCallRecord,
  McpConfig,
  ServiceConfig,
  ServiceGroup,
} from '../shared/types.js';
import type { ProcessManager } from './processManager.js';
import type { McpGatewayManager } from './mcpGateway.js';
import { resolveServiceExecution } from './envResolver.js';
import { discoverAllRuntimes } from './runtimeManager.js';
import { killProcessTree, listListeningPorts } from './portManager.js';
import { getAppVersion } from './updater.js';
import { diagnoseLatestFailure, type ErrorDiagnosis } from '../shared/errorDiagnosis.js';
import {
  buildEntryUrl,
  joinServiceEntryUrl,
  resolveEffectiveServiceBasePath,
} from './frontendProjectAnalyzer.js';

interface BuiltinToolCatalogEntry {
  name: string;
  access: 'read' | 'write';
  description: string;
  uiDesc?: string;
  inputSchema: Record<string, unknown>;
}

const TOOL_CATALOG = toolDefinitions as BuiltinToolCatalogEntry[];

const WRITE_TOOLS = new Set(
  TOOL_CATALOG.filter((tool) => tool.access === 'write').map((tool) => tool.name)
);

const SENSITIVE_KEY_PARTS = [
  'token',
  'secret',
  'password',
  'passwd',
  'auth',
  'apikey',
  'api_key',
  'cookie',
  'bearer',
  'private_key',
  'credential',
];

function isSensitiveKey(key: string): boolean {
  const lower = key.toLowerCase();
  return SENSITIVE_KEY_PARTS.some((part) => lower.includes(part));
}

function redactText(input: string, authToken: string): string {
  let out = authToken ? input.split(authToken).join('[REDACTED]') : input;
  out = out.replace(/bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]');
  out = out.replace(/sd_token=[^;\s]+/gi, 'sd_token=[REDACTED]');
  return out;
}

function summarizeArgs(args: Record<string, unknown>, authToken: string): string {
  return Object.entries(args)
    .slice(0, 4)
    .map(([k, v]) => {
      if (isSensitiveKey(k)) return `${k}=[REDACTED]`;
      const raw = typeof v === 'string' ? v : JSON.stringify(v);
      const cleaned = redactText(String(raw ?? ''), authToken);
      const clipped = cleaned.length > 80 ? `${cleaned.slice(0, 80)}...` : cleaned;
      return `${k}=${clipped}`;
    })
    .join(', ');
}

export function builtinTools(mode?: string) {
  return TOOL_CATALOG.filter((tool) => mode === 'full' || tool.access !== 'write').map(
    ({ name, description, inputSchema }) => ({ name, description, inputSchema })
  );
}

export interface LoopbackProbeResult {
  ok: boolean;
  url: string;
  method: string;
  status: number | null;
  expectedStatus: number | null;
  latencyMs: number;
  bodyMatch: boolean | null;
  bodyPreview: string;
  error: string | null;
}

function validateLoopbackUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`无效的探测 URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('probe_service_http 仅支持 http/https 协议。');
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  if (!isLoopback) {
    throw new Error('出于安全限制，probe_service_http 仅允许探测本机回环地址 (127.0.0.1 / localhost / [::1])。');
  }
  return parsed;
}

export async function runLoopbackHttpProbe(opts: {
  url: string;
  method?: string;
  expectedStatus?: number;
  expectBodyContains?: string;
  timeoutMs?: number;
  authToken: string;
}): Promise<LoopbackProbeResult> {
  const parsed = validateLoopbackUrl(opts.url);
  const method = ['GET', 'HEAD', 'POST'].includes((opts.method || 'GET').toUpperCase())
    ? (opts.method || 'GET').toUpperCase()
    : 'GET';
  const timeoutMs = Math.min(15000, Math.max(500, Number(opts.timeoutMs || 5000)));
  const expectedStatus =
    opts.expectedStatus !== undefined && Number.isFinite(Number(opts.expectedStatus))
      ? Number(opts.expectedStatus)
      : null;
  const expectBody = opts.expectBodyContains ? String(opts.expectBodyContains) : null;

  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(parsed.toString(), {
      method,
      redirect: 'manual',
      signal: controller.signal,
    });
    const text = method === 'HEAD' ? '' : await resp.text();
    const latencyMs = Date.now() - started;
    const statusOk =
      expectedStatus !== null
        ? resp.status === expectedStatus
        : resp.status >= 200 && resp.status < 400;
    const bodyMatch = expectBody !== null ? text.includes(expectBody) : null;
    const ok = statusOk && (bodyMatch === null || bodyMatch);
    const cleaned = redactText(text, opts.authToken);
    const bodyPreview = cleaned.length > 400 ? `${cleaned.slice(0, 400)}…` : cleaned;
    return {
      ok,
      url: parsed.toString(),
      method,
      status: resp.status,
      expectedStatus,
      latencyMs,
      bodyMatch,
      bodyPreview,
      error: ok
        ? null
        : !statusOk
          ? `HTTP 状态码不符合预期（实际 ${resp.status}，期望 ${expectedStatus ?? '2xx/3xx'}）`
          : `响应体未包含预期内容: ${expectBody}`,
    };
  } catch (err: unknown) {
    const latencyMs = Date.now() - started;
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      url: parsed.toString(),
      method,
      status: null,
      expectedStatus,
      latencyMs,
      bodyMatch: expectBody !== null ? false : null,
      bodyPreview: '',
      error: redactText(msg, opts.authToken),
    };
  } finally {
    clearTimeout(timer);
  }
}

export function resolveServiceProbeUrl(
  svc: ServiceConfig,
  rtPort: number | undefined,
  rawPath?: string,
  rtEntryUrl?: string
): string {
  const effectiveBasePath = resolveEffectiveServiceBasePath(svc);
  const port = rtPort ?? svc.port;
  if (rtEntryUrl && rtEntryUrl.trim()) {
    let normalizedEntry = rtEntryUrl.trim();
    try {
      const u = new URL(normalizedEntry);
      if (u.hostname === '0.0.0.0' || u.hostname === '::') {
        u.hostname = '127.0.0.1';
        normalizedEntry = u.toString();
      }
    } catch {
      // ignore invalid URL; joinServiceEntryUrl handles fallback
    }
    return joinServiceEntryUrl(normalizedEntry, rawPath);
  }
  if (port) {
    const baseEntry = buildEntryUrl(port, effectiveBasePath, '127.0.0.1');
    return joinServiceEntryUrl(baseEntry, rawPath);
  }
  throw new Error(`服务「${svc.name}」未配置端口且尚未探测到监听端口，请传入显式 \`url\` 或为服务配置端口。`);
}

function buildSuggestedNextSteps(
  status: string,
  diagnosis: ErrorDiagnosis | null,
  hasPort: boolean,
  useWsl: boolean,
): string[] {
  const steps: string[] = [];
  if (diagnosis) {
    if (diagnosis.category === 'port_conflict' && diagnosis.conflictPort) {
      steps.push(useWsl
        ? `在服务的 WSL 发行版内检查端口 ${diagnosis.conflictPort} 的占用，或切换端口。`
        : `调用 kill_port(port=${diagnosis.conflictPort}) 释放冲突端口，或修改服务端口后重试。`);
    } else if (diagnosis.category === 'jdk_mismatch') {
      steps.push(useWsl ? '在服务的 WSL 发行版内切换到匹配的 JDK。' : '调用 list_runtimes 查看可用 JDK，并为该服务切换匹配版本的 JDK。');
    } else if (diagnosis.suggestion) {
      steps.push(diagnosis.suggestion);
    }
    if (diagnosis.stackFrame) {
      steps.push(`重点排查栈帧: ${diagnosis.stackFrame}`);
    }
    steps.push('修复代码或配置后，调用 verify_service 进行端到端重启与验收。');
    return steps;
  }
  if (status === 'stopped') {
    steps.push('服务当前未运行，可调用 start_service 或 verify_service 启动并验证。');
  } else if (status === 'starting') {
    steps.push('服务正在启动中，可稍后调用 get_service_status 或 verify_service(action="check_only") 确认就绪状态。');
  } else if (status === 'running') {
    steps.push(
      hasPort
        ? '服务运行正常，可调用 probe_service_http 验证具体业务健康检查接口。'
        : '服务进程运行正常，可通过 get_logs 进一步确认业务日志。'
    );
  }
  return steps;
}

function findService(services: ServiceConfig[], query: string): ServiceConfig {
  const q = (query || '').trim();
  if (!q) throw new Error('请提供服务名称或 ID');
  const exactId = services.find((s) => s.id === q);
  if (exactId) return exactId;
  const ql = q.toLowerCase();
  const exactName = services.find((s) => s.name.toLowerCase() === ql);
  if (exactName) return exactName;
  const partial = services.filter(
    (s) => s.name.toLowerCase().includes(ql) || s.id.toLowerCase().includes(ql)
  );
  if (partial.length === 1) return partial[0];
  if (partial.length === 0) {
    throw new Error(`未找到匹配的服务「${q}」。可用服务: ${services.map((s) => s.name).join(', ')}`);
  }
  throw new Error(`服务名「${q}」匹配到多个服务: ${partial.map((s) => s.name).join(', ')}`);
}

function findGroup(groups: ServiceGroup[], query: unknown): ServiceGroup {
  const q = typeof query === 'string' ? query.trim() : '';
  if (!q) throw new Error('请提供编排组名称或 ID');
  const byId = groups.find((g) => g.id === q);
  if (byId) return byId;
  const lower = q.toLowerCase();
  const exact = groups.filter((g) => g.name.toLowerCase() === lower);
  const matches = exact.length ? exact : groups.filter((g) => g.name.toLowerCase().includes(lower));
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) throw new Error(`「${q}」匹配多个编排组，请指定编排组 ID`);
  throw new Error(`未找到匹配的编排组「${q}」`);
}

function formatTs(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}.${String(d.getMilliseconds()).padStart(3, '0')}`;
}

const DEFAULT_DIAG_EXCERPT_MAX_BYTES = 4096;
const MIN_DIAG_EXCERPT_MAX_BYTES = 256;
const MAX_DIAG_EXCERPT_MAX_BYTES = 16384;
const MAX_LAST_ERROR_BYTES = 512;
const MAX_DIAG_HEADLINE_BYTES = 256;
const MAX_DIAG_DETAIL_BYTES = 512;

function clipUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  if (maxBytes <= 3) return '…';
  const buf = Buffer.from(text, 'utf8');
  let end = maxBytes - 3;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.toString('utf8', 0, end) + '…';
}

function parseDiagExcerptOptions(args: Record<string, unknown>): {
  includeLogExcerpt: boolean;
  maxBytes: number;
} {
  const includeLogExcerpt = args.includeLogExcerpt === true;
  const rawMax = Number(args.maxBytes);
  const maxBytes = Number.isFinite(rawMax) && rawMax > 0
    ? Math.min(MAX_DIAG_EXCERPT_MAX_BYTES, Math.max(MIN_DIAG_EXCERPT_MAX_BYTES, Math.floor(rawMax)))
    : DEFAULT_DIAG_EXCERPT_MAX_BYTES;
  return { includeLogExcerpt, maxBytes };
}

function collectBoundedErrorLogs(errEntries: LogEntry[], maxBytes: number): string[] {
  if (errEntries.length === 0 || maxBytes <= 0) return [];
  const out: string[] = [];
  let used = 0;
  for (let i = errEntries.length - 1; i >= 0; i--) {
    const l = errEntries[i];
    let line = `[${formatTs(l.ts)}][${l.level}] ${l.plain}`;
    const sep = out.length ? 1 : 0;
    const bytes = Buffer.byteLength(line, 'utf8');
    if (used + sep + bytes > maxBytes) {
      if (out.length > 0) break;
      line = clipUtf8(line, maxBytes);
    }
    used += sep + Buffer.byteLength(line, 'utf8');
    out.push(line);
  }
  return out.reverse();
}

function buildMcpDiagnosisBundle(
  logs: LogEntry[],
  rawDiag: ErrorDiagnosis | null,
  includeLogExcerpt: boolean,
  maxBytes: number
) {
  const errEntries = logs
    .filter((l) => l.level === 'ERROR')
    .slice(-12);
  const recentErrorLogIds = errEntries.map((l) => l.id);

  if (!includeLogExcerpt) {
    const diagnosis = rawDiag
      ? (({ copyText: _copyText, ...rest }) => ({
          ...rest,
          headline: clipUtf8(rest.headline, MAX_DIAG_HEADLINE_BYTES),
          detail: clipUtf8(rest.detail, MAX_DIAG_DETAIL_BYTES),
        }))(rawDiag)
      : null;
    return {
      diagnosis,
      recentErrorLogIds,
      recentErrorLogs: undefined as string[] | undefined,
    };
  }

  let copyUsed = 0;
  let diagnosis: ErrorDiagnosis | null = null;
  if (rawDiag) {
    const copyBudget = Math.floor(maxBytes / 2);
    const clippedCopy = clipUtf8(rawDiag.copyText, copyBudget);
    copyUsed = Buffer.byteLength(clippedCopy, 'utf8');
    diagnosis = {
      ...rawDiag,
      headline: clipUtf8(rawDiag.headline, MAX_DIAG_HEADLINE_BYTES),
      detail: clipUtf8(rawDiag.detail, MAX_DIAG_DETAIL_BYTES),
      copyText: clippedCopy,
    };
  }
  const logsBudget = Math.max(0, maxBytes - copyUsed);
  const recentErrorLogs = collectBoundedErrorLogs(errEntries, logsBudget);
  return { diagnosis, recentErrorLogIds, recentErrorLogs };
}

function defaultMcpConfig(): McpConfig {
  return { enabled: true, mode: 'readonly', modeConfirmedByUser: false };
}

export function createMcpController(deps: {
  getConfig: () => AppConfig;
  commitConfig: <R>(mutate: (draft: AppConfig) => R) => Promise<R>;
  pm: ProcessManager;
  gateway?: McpGatewayManager;
  getPort: () => number;
  getAuthToken: () => string;
}) {
  const recentCalls: McpCallRecord[] = [];
  let nextCallId = 1;

  async function executeTool(name: string, args: Record<string, unknown>): Promise<string> {
    const cfg = deps.getConfig();
    const mcpCfg: McpConfig = cfg.mcp ?? defaultMcpConfig();
    if (mcpCfg.mode !== 'full' && WRITE_TOOLS.has(name)) {
      throw new Error(
        'ServiceDeck MCP 当前处于「只读模式」，不允许执行写操作。请在 ServiceDeck 顶部的 MCP 设置中显式切换为「完整控制模式」。'
      );
    }

    switch (name) {
      case 'list_services': {
        const rts = deps.pm.getAllRuntimes(cfg.services);
        return JSON.stringify(
          cfg.services.map((s) => {
            const rt = rts[s.id];
            return {
              id: s.id,
              name: s.name,
              type: s.type,
              cwd: s.cwd,
              command: s.command,
              status: rt?.status ?? 'stopped',
              readiness: rt?.readiness ?? null,
              pid: rt?.wslDistro ? undefined : rt?.pid,
              lastError: rt?.lastError,
              activePreset:
                rt?.activePresetName ||
                s.presets.find((p) => p.id === s.activePresetId)?.name,
              availablePresets: s.presets.map((p) => p.name),
              port: rt?.actualPort ?? rt?.detectedPort ?? s.port,
              configuredPort: rt?.configuredPort ?? s.port ?? null,
              actualPort: rt?.actualPort ?? null,
              basePath: s.basePath ?? null,
              entryUrl: rt?.entryUrl ?? null,
              urls: rt?.detectedUrls ?? [],
              startupDurationMs: rt?.startupDurationMs ?? null,
              prevStartupDurationMs: rt?.prevStartupDurationMs ?? null,
              errorCount: rt?.errorCount ?? 0,
              warnCount: rt?.warnCount ?? 0,
              logCount: rt?.logCount ?? 0,
              memoryMb: rt?.memoryMb,
            };
          })
        );
      }

      case 'list_groups': {
        const rts = deps.pm.getAllRuntimes(cfg.services);
        return JSON.stringify(
          cfg.groups.map((g) => ({
            id: g.id,
            name: g.name,
            launchMode: g.launchMode,
            defaultPresetName: g.defaultPresetName,
            dependencyEdges: g.items.flatMap((it) =>
              (it.dependsOn || []).map((dep) => ({ from: dep, to: it.serviceId }))
            ),
            members: g.items.map((it) => {
              const rt = rts[it.serviceId];
              return {
                serviceId: it.serviceId,
                name: cfg.services.find((s) => s.id === it.serviceId)?.name || it.serviceId,
                status: rt?.status ?? 'stopped',
                readiness: rt?.readiness ?? null,
                dependsOn: it.dependsOn || [],
                blockedReason:
                  rt?.status === 'stopped' && rt.lastError ? rt.lastError : null,
              };
            }),
          }))
        );
      }

      case 'get_service_status': {
        const svc = findService(cfg.services, String(args.service || ''));
        const rt = deps.pm.getRuntime(svc.id);
        if (args.detail !== 'full') {
          return JSON.stringify({
            service: { id: svc.id, name: svc.name },
            runtime: {
              status: rt.status,
              pid: rt.wslDistro ? null : rt.pid ?? null,
              port: rt.actualPort ?? rt.detectedPort ?? svc.port ?? null,
              configuredPort: rt.configuredPort ?? svc.port ?? null,
              actualPort: rt.actualPort ?? null,
              entryUrl: rt.entryUrl ?? null,
              lastError: rt.lastError ?? null,
              errorCount: rt.errorCount,
              warnCount: rt.warnCount,
            },
          });
        }
        const allRts = await discoverAllRuntimes(cfg);
        const preview = resolveServiceExecution(svc, cfg, undefined, undefined, allRts).preview;
        const recent = deps.pm
          .getLogs(svc.id, 15)
          .map((l) => `[${formatTs(l.ts)}][${l.level}] ${l.plain}`);
        return JSON.stringify(
          {
            service: {
              id: svc.id,
              name: svc.name,
              type: svc.type,
              cwd: svc.cwd,
              availablePresets: svc.presets.map((p) => p.name),
              requiredRuntime: svc.requiredRuntime,
            },
            runtime: rt,
            effectivePreview: preview,
            recentLogs: recent,
          }
        );
      }

      case 'get_logs': {
        const svcQ = String(args.service || '').trim();
        const grpQ = String(args.group || '').trim();
        const level = String(args.level || 'ALL').toUpperCase();
        const keyword = String(args.keyword || '').trim();
        const tail = Math.min(1000, Math.max(1, Number(args.tail || 40)));

        let entries = svcQ
          ? deps.pm.getLogs(findService(cfg.services, svcQ).id)
          : grpQ
            ? findGroup(cfg.groups, grpQ)
                .items.flatMap((it) => deps.pm.getLogs(it.serviceId))
                .sort((a, b) => a.id - b.id)
            : (() => {
                throw new Error('请至少指定 `service` 或 `group` 参数');
              })();

        if (level !== 'ALL') {
          entries = entries.filter((e) => e.level === level);
        }
        if (keyword) {
          let re: RegExp | null = null;
          try {
            re = new RegExp(keyword, 'i');
          } catch {
            re = null;
          }
          const kl = keyword.toLowerCase();
          entries = entries.filter((e) =>
            re ? re.test(e.plain) : e.plain.toLowerCase().includes(kl)
          );
        }

        const afterId = typeof args.afterId === 'number' ? args.afterId : undefined;
        if (afterId !== undefined) entries = entries.filter(e => e.id > afterId);
        const total = entries.length;
        if (!total) return `没有匹配的新日志（afterId=${afterId ?? 0}）`;

        const page = afterId === undefined ? entries.slice(-tail).reverse() : entries.slice(0, tail);
        const maxBytes = Math.min(65536, Math.max(256, Number(args.maxBytes) || 8192));
        const nameMap = new Map(cfg.services.map(s => [s.id, s.name]));
        const lines: string[] = [];
        let used = 0;
        let cursor = 0;
        for (const e of page) {
          const source = svcQ ? '' : `[${nameMap.get(e.serviceId) || e.serviceId}]`;
          let line = `[${formatTs(e.ts)}]${source}[${e.level}] ${e.plain}`;
          const bytes = Buffer.byteLength(line);
          if (used + bytes + (lines.length ? 1 : 0) > maxBytes) {
            if (lines.length) break;
            // A single oversized entry must still advance the cursor.
            const buf = Buffer.from(line);
            let end = maxBytes - 3;
            while ((buf[end] & 0xc0) === 0x80) end--;
            line = buf.toString('utf8', 0, end) + '…';
          }
          used += Buffer.byteLength(line) + (lines.length ? 1 : 0);
          lines.push(line);
          cursor = Math.max(cursor, e.id);
        }
        if (afterId === undefined) lines.reverse();
        return [`--- ${lines.length}/${total} 条 · afterId=${cursor} ---`, ...lines].join('\n');
      }

      case 'list_ports': {
        let ports = await listListeningPorts(cfg.services);
        if (args.port) ports = ports.filter((p) => p.port === Number(args.port));
        return JSON.stringify(ports);
      }

      case 'list_runtimes': {
        const installed = await discoverAllRuntimes(cfg);
        return JSON.stringify({ storageDir: cfg.runtimeStorageDir, installed });
      }

      case 'start_service':
      case 'restart_service': {
        const svc = findService(cfg.services, String(args.service || ''));
        const presetArg = String(args.preset || '').trim();
        const foundPreset = presetArg
          ? svc.presets.find(
              (p) => p.id === presetArg || p.name.toLowerCase() === presetArg.toLowerCase()
            )
          : undefined;
        if (foundPreset && svc.activePresetId !== foundPreset.id) {
          await deps.commitConfig((draft) => {
            const target = draft.services.find((s) => s.id === svc.id);
            if (target) target.activePresetId = foundPreset.id;
          });
        }
        if (name === 'restart_service') {
          await deps.pm.stopService(svc.id);
        }
        const latestCfg = deps.getConfig();
        const latestSvc = latestCfg.services.find((s) => s.id === svc.id) || svc;
        await deps.pm.startService(latestSvc, latestCfg, {
          presetId: foundPreset?.id,
          presetName: !foundPreset && presetArg ? presetArg : undefined,
          clearPreviousLogs: Boolean(args.clearPreviousLogs),
        });
        if (args.waitForReady !== false) {
          await deps.pm.waitForServiceReady(latestSvc.id, 25000);
        }
        return JSON.stringify(
          {
            service: latestSvc.name,
            runtime: deps.pm.getRuntime(latestSvc.id),
            startupLogs: deps.pm.getLogs(latestSvc.id, 25).map((l) => `[${l.level}] ${l.plain}`),
          }
        );
      }

      case 'stop_service': {
        const svc = findService(cfg.services, String(args.service || ''));
        const rt = await deps.pm.stopService(svc.id);
        return JSON.stringify({ service: svc.name, runtime: rt });
      }

      case 'start_group': {
        const grp = findGroup(cfg.groups, args.group);
        const preset = args.preset ? String(args.preset) : undefined;
        if (args.waitForReady === true) {
          const waitTimeoutMs =
            args.waitTimeoutMs !== undefined && Number.isFinite(Number(args.waitTimeoutMs))
              ? Math.min(120000, Math.max(2000, Math.floor(Number(args.waitTimeoutMs))))
              : 60000;
          const startResult = await deps.pm.startGroup(grp, cfg, {
            presetNameOverride: preset,
            waitForAllReady: true,
            waitTimeoutMs,
          });
          const latestCfg = deps.getConfig();
          const rts = deps.pm.getAllRuntimes(latestCfg.services);
          const members = grp.items.map((it) => {
            const svc = latestCfg.services.find((s) => s.id === it.serviceId);
            const rt = rts[it.serviceId];
            const outcome = startResult?.members?.[it.serviceId];
            const timedOut = outcome?.waitOutcome === 'timeout';
            const passed =
              outcome !== undefined
                ? outcome.ok && rt?.status === 'running'
                : rt?.status === 'running';
            const blockedReason = !passed
              ? outcome?.reason || rt?.readiness?.reason || rt?.lastError || null
              : null;
            return {
              serviceId: it.serviceId,
              name: svc?.name || it.serviceId,
              status: rt?.status ?? 'stopped',
              waitOutcome: outcome?.waitOutcome ?? (rt?.status === 'running' ? 'ready' : 'failed'),
              timedOut,
              readiness: rt?.readiness ?? null,
              port: rt?.actualPort ?? rt?.detectedPort ?? svc?.port ?? null,
              entryUrl: rt?.entryUrl ?? null,
              blockedReason,
            };
          });
          const allPassed =
            members.length > 0 &&
            members.every(
              (m) =>
                m.status === 'running' &&
                !m.timedOut &&
                (m.waitOutcome === 'ready' || m.waitOutcome === 'already_running')
            );
          const failedNames = members
            .filter(
              (m) =>
                !(
                  m.status === 'running' &&
                  !m.timedOut &&
                  (m.waitOutcome === 'ready' || m.waitOutcome === 'already_running')
                )
            )
            .map((m) => `${m.name}(${m.timedOut ? 'timeout' : m.status})`);
          return JSON.stringify({
            group: { id: grp.id, name: grp.name },
            verdict: allPassed ? 'pass' : 'fail',
            summary: allPassed
              ? `编排组「${grp.name}」全部 ${members.length} 个服务已按依赖就绪`
              : `编排组「${grp.name}」未全部就绪：${failedNames.join('、')}`,
            members,
          });
        }
        void deps.pm.startGroup(grp, cfg, preset);
        return `已触发编排组「${grp.name}」启动。`;
      }

      case 'stop_group': {
        const grp = findGroup(cfg.groups, args.group);
        await deps.pm.stopGroup(grp);
        return `已停止编排组「${grp.name}」内的全部服务。`;
      }

      case 'clear_logs': {
        const svc = findService(cfg.services, String(args.service || ''));
        deps.pm.clearLogs(svc.id);
        return `已清空服务「${svc.name}」的日志。`;
      }

      case 'kill_port': {
        const pid = args.pid ? Number(args.pid) : undefined;
        const port = args.port ? Number(args.port) : undefined;
        let pids: number[] = [];
        if (pid) pids = [pid];
        else if (port) {
          const ports = await listListeningPorts(cfg.services);
          pids = ports.filter((p) => p.port === port).map((p) => p.pid);
        } else {
          throw new Error('请提供 `port` 或 `pid` 参数');
        }
        if (pids.length === 0) return '未发现占用该端口的监听进程。';
        for (const p of pids) await killProcessTree(p);
        return `已终止进程树 PID: ${pids.join(', ')}`;
      }

      case 'diagnose_service': {
        const svc = findService(cfg.services, String(args.service || ''));
        const rt = deps.pm.getRuntime(svc.id);
        const allLogs = deps.pm.getLogs(svc.id);
        const afterId =
          args.afterId !== undefined && Number.isFinite(Number(args.afterId)) && Number(args.afterId) > 0
            ? Math.floor(Number(args.afterId))
            : undefined;
        const logs = afterId !== undefined ? allLogs.filter((l) => l.id > afterId) : allLogs;
        const latestLogId = allLogs.length > 0 ? allLogs[allLogs.length - 1].id : null;
        const { includeLogExcerpt, maxBytes } = parseDiagExcerptOptions(args);
        const rawDiag = diagnoseLatestFailure(logs, svc, rt, { allowNonErrorStatus: true });
        const { diagnosis, recentErrorLogIds, recentErrorLogs } = buildMcpDiagnosisBundle(
          logs,
          rawDiag,
          includeLogExcerpt,
          maxBytes
        );
        const port = rt.actualPort ?? rt.detectedPort ?? svc.port;
        const healthy = rt.status === 'running' && !rawDiag && rt.errorCount === 0;
        return JSON.stringify(
          {
            service: {
              id: svc.id,
              name: svc.name,
              type: svc.type,
              port,
              configuredPort: rt.configuredPort ?? svc.port ?? null,
              actualPort: rt.actualPort ?? null,
              basePath: svc.basePath ?? null,
              entryUrl: rt.entryUrl ?? null,
              urls: rt.detectedUrls,
            },
            status: rt.status,
            readiness: rt.readiness ?? null,
            healthy,
            exitCode: rt.exitCode ?? null,
            startupDurationMs: rt.startupDurationMs ?? null,
            latestLogId,
            startupTimeline: {
              startedAt: rt.startedAt ?? null,
              readyAt: rt.readyAt ?? null,
              stoppedAt: rt.stoppedAt ?? null,
              startupDurationMs: rt.startupDurationMs ?? null,
              prevStartupDurationMs: rt.prevStartupDurationMs ?? null,
              exitCode: rt.exitCode ?? null,
              readiness: rt.readiness ?? null,
            },
            errorCount: rt.errorCount,
            warnCount: rt.warnCount,
            lastError: rt.lastError ? clipUtf8(rt.lastError, MAX_LAST_ERROR_BYTES) : null,
            diagnosis,
            recentErrorLogIds,
            ...(recentErrorLogs !== undefined ? { recentErrorLogs } : {}),
            suggestedNextSteps: buildSuggestedNextSteps(rt.status, rawDiag, Boolean(port), Boolean(rt.wslDistro ?? svc.wslDistro)),
          }
        );
      }

      case 'probe_service_http': {
        const explicitUrl = String(args.url || '').trim();
        const svcQuery = String(args.service || '').trim();
        const pathArg = String(args.path || '/');
        let targetUrl: string;
        if (explicitUrl) {
          targetUrl = explicitUrl;
        } else if (svcQuery) {
          const svc = findService(cfg.services, svcQuery);
          const rt = deps.pm.getRuntime(svc.id);
          targetUrl = resolveServiceProbeUrl(svc, rt.actualPort ?? rt.detectedPort, pathArg, rt.entryUrl);
        } else {
          throw new Error('请提供 `service` 或 `url` 参数');
        }
        const probe = await runLoopbackHttpProbe({
          url: targetUrl,
          method: args.method ? String(args.method) : 'GET',
          expectedStatus: args.expectedStatus !== undefined ? Number(args.expectedStatus) : undefined,
          expectBodyContains:
            args.expectBodyContains !== undefined ? String(args.expectBodyContains) : undefined,
          timeoutMs: args.timeoutMs !== undefined ? Number(args.timeoutMs) : undefined,
          authToken: deps.getAuthToken(),
        });
        return JSON.stringify(probe);
      }

      case 'verify_service': {
        const svc = findService(cfg.services, String(args.service || ''));
        const action = args.action === undefined ? 'restart' : args.action;
        if (typeof action !== 'string' || !['restart', 'ensure_running', 'start', 'check_only'].includes(action)) {
          throw new Error('无效的 action，请指定 restart、ensure_running、start 或 check_only');
        }
        const presetArg = String(args.preset || '').trim();
        const waitTimeoutMs = Math.min(120000, Math.max(2000, Number(args.waitTimeoutMs || 25000)));
        const clearPrev =
          args.clearPreviousLogs !== undefined
            ? Boolean(args.clearPreviousLogs)
            : action === 'restart' || action === 'start';

        const foundPreset = presetArg
          ? svc.presets.find(
              (p) => p.id === presetArg || p.name.toLowerCase() === presetArg.toLowerCase()
            )
          : undefined;
        const currentRt = deps.pm.getRuntime(svc.id);
        const previousSnapshot = {
          previousStatus: currentRt.status,
          previousStartedAt: currentRt.startedAt ?? null,
          previousErrorCount: currentRt.errorCount,
          previousStartupDurationMs: currentRt.startupDurationMs ?? null,
          hadNonRunningFailure:
            currentRt.status === 'error' ||
            currentRt.readiness?.status === 'timeout' ||
            currentRt.readiness?.status === 'failed',
        };
        const shouldLaunch =
          action === 'restart' ||
          action === 'start' ||
          (action === 'ensure_running' && currentRt.status !== 'running' && currentRt.status !== 'starting');

        if (shouldLaunch && foundPreset && svc.activePresetId !== foundPreset.id) {
          await deps.commitConfig((draft) => {
            const target = draft.services.find((s) => s.id === svc.id);
            if (target) target.activePresetId = foundPreset.id;
          });
        }

        if (action === 'restart') {
          await deps.pm.stopService(svc.id);
        }
        if (shouldLaunch) {
          const latestCfg = deps.getConfig();
          const latestSvc = latestCfg.services.find((s) => s.id === svc.id) || svc;
          await deps.pm.startService(latestSvc, latestCfg, {
            presetId: foundPreset?.id,
            presetName: !foundPreset && presetArg ? presetArg : undefined,
            clearPreviousLogs: clearPrev,
            onlyIfStopped: action === 'ensure_running',
          });
        }
        if (shouldLaunch || (action === 'ensure_running' && currentRt.status === 'starting')) {
          await deps.pm.waitForServiceReady(svc.id, waitTimeoutMs);
        }

        const latestCfg = deps.getConfig();
        const latestSvc = latestCfg.services.find((s) => s.id === svc.id) || svc;
        let rt = deps.pm.getRuntime(latestSvc.id);
        const healthPath = String(args.healthPath || '').trim();

        let httpProbe: LoopbackProbeResult | null = null;
        if (healthPath && rt.status === 'running') {
          const probeUrl = resolveServiceProbeUrl(
            latestSvc,
            rt.actualPort ?? rt.detectedPort,
            healthPath,
            rt.entryUrl
          );
          for (let attempt = 0; attempt < 4; attempt++) {
            httpProbe = await runLoopbackHttpProbe({
              url: probeUrl,
              method: 'GET',
              expectedStatus:
                args.expectedStatus !== undefined ? Number(args.expectedStatus) : undefined,
              expectBodyContains:
                args.expectBodyContains !== undefined
                  ? String(args.expectBodyContains)
                  : undefined,
              timeoutMs: 5000,
              authToken: deps.getAuthToken(),
            });
            if (httpProbe.ok || attempt === 3) break;
            await new Promise((r) => setTimeout(r, 400));
          }
          // Let stdout/stderr pipes emitted while serving the HTTP probe settle before re-reading runtime & logs
          await new Promise((r) => setTimeout(r, 60));
          rt = deps.pm.getRuntime(latestSvc.id);
        }

        const logs = deps.pm.getLogs(latestSvc.id);

        const { includeLogExcerpt, maxBytes } = parseDiagExcerptOptions(args);
        const rawDiag = diagnoseLatestFailure(logs, latestSvc, rt, {
          allowNonErrorStatus: true,
        });
        const { diagnosis, recentErrorLogIds, recentErrorLogs } = buildMcpDiagnosisBundle(
          logs,
          rawDiag,
          includeLogExcerpt,
          maxBytes
        );

        const runtimePassed = rt.status === 'running';
        const probePassed = !healthPath || Boolean(httpProbe?.ok);
        const verdict = runtimePassed && probePassed ? 'pass' : 'fail';
        const readinessDetail =
          rt.readiness?.reason ? `, ${rt.readiness.reason}` : '';
        const summary =
          verdict === 'pass'
            ? `服务「${latestSvc.name}」验证通过（status=running${httpProbe ? `, HTTP ${httpProbe.status} ${httpProbe.latencyMs}ms` : ''}）`
            : !runtimePassed
              ? `服务「${latestSvc.name}」未能就绪（status=${rt.status}${rawDiag ? `, 根因: ${rawDiag.headline}` : readinessDetail}）`
              : `服务「${latestSvc.name}」进程运行中，但 HTTP 探活失败：${httpProbe?.error || 'unknown'}`;

        const currentHealthy = verdict === 'pass' && rt.errorCount === 0 && !rawDiag;
        const instanceChanged =
          shouldLaunch &&
          ((rt.startedAt ?? null) !== previousSnapshot.previousStartedAt ||
            previousSnapshot.previousStatus !== 'running');
        const resolvedPreviousFailure =
          currentHealthy &&
          (previousSnapshot.hadNonRunningFailure ||
            (previousSnapshot.previousErrorCount > 0 && instanceChanged));

        return JSON.stringify(
          {
            verdict,
            summary,
            service: { id: latestSvc.id, name: latestSvc.name, type: latestSvc.type },
            action,
            status: rt.status,
            readiness: rt.readiness ?? null,
            pid: rt.wslDistro ? null : rt.pid ?? null,
            port: rt.actualPort ?? rt.detectedPort ?? latestSvc.port ?? null,
            configuredPort: rt.configuredPort ?? latestSvc.port ?? null,
            actualPort: rt.actualPort ?? null,
            entryUrl: rt.entryUrl ?? null,
            urls: rt.detectedUrls,
            startupDurationMs: rt.startupDurationMs ?? null,
            errorCount: rt.errorCount,
            warnCount: rt.warnCount,
            comparison: {
              previousStatus: previousSnapshot.previousStatus,
              previousErrorCount: previousSnapshot.previousErrorCount,
              previousStartupDurationMs: previousSnapshot.previousStartupDurationMs,
              resolvedPreviousFailure,
            },
            httpProbe,
            diagnosis,
            recentErrorLogIds,
            ...(recentErrorLogs !== undefined ? { recentErrorLogs } : {}),
          }
        );
      }

      default:
        throw new Error(`未知的 MCP 工具: ${name}`);
    }
  }

  return {
    handlePost: async (req: Request, res: Response) => {
      const cfg = deps.getConfig();
      const mcpCfg: McpConfig = cfg.mcp ?? defaultMcpConfig();
      const body = (req.body || {}) as Record<string, unknown>;

      if (!mcpCfg.enabled) {
        res.status(403).json({
          jsonrpc: '2.0',
          id: body.id ?? null,
          error: {
            code: -32001,
            message: 'ServiceDeck MCP 服务当前已关闭，请在 ServiceDeck 顶部点击 MCP 按钮开启。',
          },
        });
        return;
      }

      const method = String(body.method || '');
      const id = body.id;
      if (id === undefined || method.startsWith('notifications/')) {
        res.status(202).end();
        return;
      }

      const sessionId = (req.headers['mcp-session-id'] as string) || `sd-${Date.now()}`;
      res.setHeader('Mcp-Session-Id', sessionId);

      if (method === 'initialize') {
        const params = (body.params || {}) as Record<string, unknown>;
        res.json({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: String(params.protocolVersion || '2025-03-26'),
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'servicedeck', version: getAppVersion() },
            instructions:
              'Discover local services with list_services. For failures, start with diagnose_service. Use get_logs for more evidence.',
          },
        });
        return;
      }

      if (method === 'ping') {
        res.json({ jsonrpc: '2.0', id, result: {} });
        return;
      }

      if (method === 'tools/list') {
        const cfg = deps.getConfig();
        const upstreamServers = cfg.mcpHub?.servers || [];
        const upstreamTools =
          deps.gateway && upstreamServers.length > 0
            ? await deps.gateway.listAggregatedToolDefs(upstreamServers)
            : [];
        res.json({
          jsonrpc: '2.0',
          id,
          result: { tools: [...builtinTools(mcpCfg.mode), ...upstreamTools] },
        });
        return;
      }

      if (method === 'tools/call') {
        const params = (body.params || {}) as Record<string, unknown>;
        const toolName = String(params.name || '');
        const toolArgs = (params.arguments || {}) as Record<string, unknown>;
        const started = Date.now();
        const authToken = deps.getAuthToken();
        const summary = summarizeArgs(toolArgs, authToken);
        const upstreamServers = deps.getConfig().mcpHub?.servers || [];
        const isUpstream = Boolean(
          deps.gateway && (await deps.gateway.resolveUpstreamTarget(upstreamServers, toolName))
        );

        try {
          if (isUpstream && deps.gateway) {
            const upstreamResult = await deps.gateway.callUpstreamTool(
              upstreamServers,
              toolName,
              toolArgs
            );
            const firstText =
              upstreamResult.isError && Array.isArray(upstreamResult.content)
                ? upstreamResult.content
                    .map((item) =>
                      item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string'
                        ? (item as { text: string }).text
                        : ''
                    )
                    .filter(Boolean)
                    .join('\n')
                : undefined;
            recentCalls.unshift({
              id: nextCallId++,
              ts: started,
              tool: toolName,
              summary,
              ok: !upstreamResult.isError,
              durationMs: Date.now() - started,
              error: firstText ? redactText(firstText, authToken) : undefined,
            });
            if (recentCalls.length > 30) recentCalls.pop();
            res.json({
              jsonrpc: '2.0',
              id,
              result: upstreamResult,
            });
            return;
          }

          const text = await executeTool(toolName, toolArgs);
          recentCalls.unshift({
            id: nextCallId++,
            ts: started,
            tool: toolName,
            summary,
            ok: true,
            durationMs: Date.now() - started,
          });
          if (recentCalls.length > 30) recentCalls.pop();
          res.json({
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text }], isError: false },
          });
        } catch (err: unknown) {
          const rawMsg = err instanceof Error ? err.message : String(err);
          const safeMsg = redactText(rawMsg, authToken);
          recentCalls.unshift({
            id: nextCallId++,
            ts: started,
            tool: toolName,
            summary,
            ok: false,
            durationMs: Date.now() - started,
            error: safeMsg,
          });
          if (recentCalls.length > 30) recentCalls.pop();
          res.json({
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: safeMsg }], isError: true },
          });
        }
        return;
      }

      res.json({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    },

    getStatus: (_req: Request, res: Response) => {
      const cfg = deps.getConfig();
      const mcpCfg: McpConfig = cfg.mcp ?? defaultMcpConfig();
      const port = deps.getPort();
      res.json({
        config: mcpCfg,
        port,
        endpoint: `http://127.0.0.1:${port}/mcp`,
        authToken: deps.getAuthToken(),
        toolCount: builtinTools(mcpCfg.mode).length,
        recentCalls,
      });
    },

    getCallStats: () => ({
      count: recentCalls.length,
      lastCallAt: recentCalls[0]?.ts,
    }),

    updateConfig: async (req: Request, res: Response) => {
      const body = (req.body || {}) as Partial<McpConfig>;
      try {
        const nextMcp = await deps.commitConfig((draft) => {
          const cur = draft.mcp ?? defaultMcpConfig();
          const updated: McpConfig = {
            enabled: body.enabled ?? cur.enabled,
            mode: (body.mode ?? cur.mode) === 'full' ? 'full' : 'readonly',
            modeConfirmedByUser: body.modeConfirmedByUser ?? true,
          };
          draft.mcp = updated;
          return updated;
        });
        res.json({ config: nextMcp });
      } catch (err: unknown) {
        const status = (err as { statusCode?: number })?.statusCode || 500;
        res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
      }
    },
  };
}
