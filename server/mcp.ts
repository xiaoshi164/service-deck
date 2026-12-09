import type { Request, Response } from 'express';
import type {
  AppConfig,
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

const WRITE_TOOLS = new Set([
  'start_service',
  'restart_service',
  'stop_service',
  'start_group',
  'stop_group',
  'clear_logs',
  'kill_port',
  'verify_service',
]);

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

export const MCP_TOOL_DEFINITIONS = [
  {
    name: 'list_services',
    description:
      'List all configured services in ServiceDeck with live status, PID, active environment preset, available presets, detected ports/URLs, and error/warn counts.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'list_groups',
    description: 'List all service orchestration groups and their member service statuses.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_service_status',
    description:
      'Get detailed runtime status, resolved startup command, effective environment preview, and recent log summary for a specific service.',
    inputSchema: {
      type: 'object',
      properties: { service: { type: 'string', description: 'Service name or ID.' } },
      required: ['service'],
    },
  },
  {
    name: 'get_logs',
    description:
      'Read recent real-time console logs from a service or orchestration group, with level and keyword/regex filtering.',
    inputSchema: {
      type: 'object',
      properties: {
        service: { type: 'string' },
        group: { type: 'string' },
        level: { type: 'string', enum: ['ALL', 'ERROR', 'WARN', 'INFO', 'DEBUG'] },
        keyword: { type: 'string' },
        tail: { type: 'integer' },
      },
    },
  },
  {
    name: 'list_ports',
    description: 'List listening TCP ports on this Windows machine along with PID and service conflicts.',
    inputSchema: {
      type: 'object',
      properties: { port: { type: 'integer' } },
    },
  },
  {
    name: 'list_runtimes',
    description: 'List detected, manually added, and downloaded JDK / Node.js / Maven runtimes.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'start_service',
    description: 'Start a service with optional environment preset and wait-for-ready.',
    inputSchema: {
      type: 'object',
      properties: {
        service: { type: 'string' },
        preset: { type: 'string' },
        clearPreviousLogs: { type: 'boolean' },
        waitForReady: { type: 'boolean' },
      },
      required: ['service'],
    },
  },
  {
    name: 'restart_service',
    description: 'Restart a service, optionally switching environment preset.',
    inputSchema: {
      type: 'object',
      properties: {
        service: { type: 'string' },
        preset: { type: 'string' },
        waitForReady: { type: 'boolean' },
      },
      required: ['service'],
    },
  },
  {
    name: 'stop_service',
    description: 'Stop a running service and terminate its entire child process tree.',
    inputSchema: {
      type: 'object',
      properties: { service: { type: 'string' } },
      required: ['service'],
    },
  },
  {
    name: 'start_group',
    description: 'Start an orchestration group with optional unified environment preset.',
    inputSchema: {
      type: 'object',
      properties: { group: { type: 'string' }, preset: { type: 'string' } },
      required: ['group'],
    },
  },
  {
    name: 'stop_group',
    description: 'Stop all services in an orchestration group.',
    inputSchema: {
      type: 'object',
      properties: { group: { type: 'string' } },
      required: ['group'],
    },
  },
  {
    name: 'clear_logs',
    description: 'Clear buffered console logs for a service.',
    inputSchema: {
      type: 'object',
      properties: { service: { type: 'string' } },
      required: ['service'],
    },
  },
  {
    name: 'kill_port',
    description: 'Terminate the process tree occupying a listening TCP port or PID.',
    inputSchema: {
      type: 'object',
      properties: { port: { type: 'integer' }, pid: { type: 'integer' } },
    },
  },
  {
    name: 'diagnose_service',
    description:
      'Analyze the latest launch logs and runtime state of a service to extract structured root-cause diagnosis (port conflict, JDK mismatch, Spring failure, DB connection, missing dependency, deepest Java Caused-by stack frame) without dumping raw logs.',
    inputSchema: {
      type: 'object',
      properties: {
        service: { type: 'string', description: 'Service name or ID.' },
        includeLogExcerpt: {
          type: 'boolean',
          description: 'Include markdown log excerpt in diagnosis.copyText (default: true).',
        },
      },
      required: ['service'],
    },
  },
  {
    name: 'probe_service_http',
    description:
      'Send a safe loopback-only HTTP smoke probe (127.0.0.1 / localhost / [::1]) to a managed service or local URL and verify status code, latency, and optional response body substring.',
    inputSchema: {
      type: 'object',
      properties: {
        service: {
          type: 'string',
          description: 'Service name or ID (auto-resolves http://127.0.0.1:<port><path>).',
        },
        path: {
          type: 'string',
          description: 'HTTP path appended to service port (default: "/").',
        },
        url: {
          type: 'string',
          description: 'Explicit loopback URL override (must target 127.0.0.1, localhost, or [::1]).',
        },
        method: {
          type: 'string',
          enum: ['GET', 'HEAD', 'POST'],
          description: 'HTTP method (default: GET).',
        },
        expectedStatus: {
          type: 'integer',
          description: 'Expected exact HTTP status code (default: any 2xx/3xx).',
        },
        expectBodyContains: {
          type: 'string',
          description: 'Optional substring that must appear in the response body.',
        },
        timeoutMs: {
          type: 'integer',
          description: 'Request timeout in milliseconds (500-15000, default: 5000).',
        },
      },
    },
  },
  {
    name: 'verify_service',
    description:
      'End-to-end Runtime Harness verification loop: restart/start/ensure a service is running, wait for real readiness, optionally run a loopback HTTP smoke probe, and return a deterministic pass/fail verdict with structured root-cause diagnosis on failure.',
    inputSchema: {
      type: 'object',
      properties: {
        service: { type: 'string', description: 'Service name or ID.' },
        action: {
          type: 'string',
          enum: ['restart', 'ensure_running', 'start', 'check_only'],
          description: 'Verification lifecycle action (default: restart).',
        },
        preset: { type: 'string', description: 'Optional environment preset name or ID.' },
        clearPreviousLogs: {
          type: 'boolean',
          description: 'Clear previous logs before launching (default: true for start/restart).',
        },
        waitTimeoutMs: {
          type: 'integer',
          description: 'Readiness wait timeout in milliseconds (2000-120000, default: 25000).',
        },
        healthPath: {
          type: 'string',
          description: 'Optional loopback HTTP path to probe after readiness (e.g. "/actuator/health").',
        },
        expectedStatus: {
          type: 'integer',
          description: 'Expected exact HTTP status code for healthPath probe.',
        },
        expectBodyContains: {
          type: 'string',
          description: 'Optional substring expected in healthPath response body.',
        },
      },
      required: ['service'],
    },
  },
];

interface LoopbackProbeResult {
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

async function runLoopbackHttpProbe(opts: {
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

function resolveServiceProbeUrl(
  svc: ServiceConfig,
  rtPort: number | undefined,
  rtUrls: string[],
  rawPath?: string
): string {
  const pathPart = rawPath && rawPath.trim() ? (rawPath.trim().startsWith('/') ? rawPath.trim() : `/${rawPath.trim()}`) : '/';
  const port = rtPort ?? svc.port;
  if (port) {
    return `http://127.0.0.1:${port}${pathPart}`;
  }
  const firstLocal = rtUrls.find((u) => /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/i.test(u));
  if (firstLocal) {
    const base = firstLocal.replace(/\/+$/, '');
    return `${base}${pathPart}`;
  }
  throw new Error(`服务「${svc.name}」未配置端口且尚未探测到监听端口，请传入显式 \`url\` 或为服务配置端口。`);
}

function buildSuggestedNextSteps(
  status: string,
  diagnosis: ErrorDiagnosis | null,
  hasPort: boolean
): string[] {
  const steps: string[] = [];
  if (diagnosis) {
    if (diagnosis.category === 'port_conflict' && diagnosis.conflictPort) {
      steps.push(`调用 kill_port(port=${diagnosis.conflictPort}) 释放冲突端口，或修改服务端口后重试。`);
    } else if (diagnosis.category === 'jdk_mismatch') {
      steps.push('调用 list_runtimes 查看可用 JDK，并为该服务切换匹配版本的 JDK。');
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

function findGroup(groups: ServiceGroup[], query: string): ServiceGroup {
  const q = (query || '').trim();
  const exact = groups.find((g) => g.id === q || g.name.toLowerCase() === q.toLowerCase());
  if (exact) return exact;
  const partial = groups.find((g) => g.name.toLowerCase().includes(q.toLowerCase()));
  if (partial) return partial;
  throw new Error(`未找到匹配的编排组「${q}」`);
}

function formatTs(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}.${String(d.getMilliseconds()).padStart(3, '0')}`;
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
              pid: rt?.pid,
              lastError: rt?.lastError,
              activePreset:
                rt?.activePresetName ||
                s.presets.find((p) => p.id === s.activePresetId)?.name,
              availablePresets: s.presets.map((p) => p.name),
              port: rt?.detectedPort ?? s.port,
              urls: rt?.detectedUrls ?? [],
              errorCount: rt?.errorCount ?? 0,
              warnCount: rt?.warnCount ?? 0,
              logCount: rt?.logCount ?? 0,
              memoryMb: rt?.memoryMb,
            };
          }),
          null,
          2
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
            members: g.items.map((it) => ({
              serviceId: it.serviceId,
              name: cfg.services.find((s) => s.id === it.serviceId)?.name || it.serviceId,
              status: rts[it.serviceId]?.status ?? 'stopped',
            })),
          })),
          null,
          2
        );
      }

      case 'get_service_status': {
        const svc = findService(cfg.services, String(args.service || ''));
        const rt = deps.pm.getRuntime(svc.id);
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
          },
          null,
          2
        );
      }

      case 'get_logs': {
        const svcQ = String(args.service || '').trim();
        const grpQ = String(args.group || '').trim();
        const level = String(args.level || 'ALL').toUpperCase();
        const keyword = String(args.keyword || '').trim();
        const tail = Math.min(1000, Math.max(1, Number(args.tail || 120)));

        let entries = svcQ
          ? deps.pm.getLogs(findService(cfg.services, svcQ).id)
          : grpQ
            ? findGroup(cfg.groups, grpQ)
                .items.flatMap((it) => deps.pm.getLogs(it.serviceId))
                .sort((a, b) => a.ts - b.ts || a.id - b.id)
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

        const totalMatched = entries.length;
        const sliced = entries.slice(-tail);
        if (sliced.length === 0) {
          return `未找到匹配的日志（level=${level}, keyword=${keyword || '无'}）。`;
        }
        const nameMap = new Map(cfg.services.map((s) => [s.id, s.name]));
        const header = `--- 显示最近 ${sliced.length} 条（共匹配 ${totalMatched} 条，level=${level}）---`;
        const lines = sliced.map((e) =>
          !svcQ
            ? `[${formatTs(e.ts)}][${nameMap.get(e.serviceId) || e.serviceId}][${e.level}] ${e.plain}`
            : `[${formatTs(e.ts)}][${e.level}] ${e.plain}`
        );
        return [header, ...lines].join('\n');
      }

      case 'list_ports': {
        let ports = await listListeningPorts(cfg.services);
        if (args.port) ports = ports.filter((p) => p.port === Number(args.port));
        return JSON.stringify(ports, null, 2);
      }

      case 'list_runtimes': {
        const installed = await discoverAllRuntimes(cfg);
        return JSON.stringify({ storageDir: cfg.runtimeStorageDir, installed }, null, 2);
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
          },
          null,
          2
        );
      }

      case 'stop_service': {
        const svc = findService(cfg.services, String(args.service || ''));
        const rt = await deps.pm.stopService(svc.id);
        return JSON.stringify({ service: svc.name, runtime: rt }, null, 2);
      }

      case 'start_group': {
        const grp = findGroup(cfg.groups, String(args.group || ''));
        void deps.pm.startGroup(grp, cfg, args.preset ? String(args.preset) : undefined);
        return `已触发编排组「${grp.name}」启动。`;
      }

      case 'stop_group': {
        const grp = findGroup(cfg.groups, String(args.group || ''));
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
        const logs = deps.pm.getLogs(svc.id);
        const includeLogExcerpt = args.includeLogExcerpt !== false;
        const rawDiag = diagnoseLatestFailure(logs, svc, rt, { allowNonErrorStatus: true });
        const diagnosis = rawDiag
          ? includeLogExcerpt
            ? rawDiag
            : { ...rawDiag, copyText: '' }
          : null;
        const recentErrorLogs = logs
          .filter((l) => l.level === 'ERROR' || l.stream === 'stderr')
          .slice(-12)
          .map((l) => `[${formatTs(l.ts)}][${l.level}] ${l.plain}`);
        const port = rt.detectedPort ?? svc.port;
        const healthy = rt.status === 'running' && !diagnosis && rt.errorCount === 0;
        return JSON.stringify(
          {
            service: {
              id: svc.id,
              name: svc.name,
              type: svc.type,
              port,
              urls: rt.detectedUrls,
            },
            status: rt.status,
            healthy,
            exitCode: rt.exitCode ?? null,
            startupDurationMs: rt.startupDurationMs ?? null,
            errorCount: rt.errorCount,
            warnCount: rt.warnCount,
            lastError: rt.lastError ?? null,
            diagnosis,
            recentErrorLogs,
            suggestedNextSteps: buildSuggestedNextSteps(rt.status, rawDiag, Boolean(port)),
          },
          null,
          2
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
          targetUrl = resolveServiceProbeUrl(svc, rt.detectedPort, rt.detectedUrls, pathArg);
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
        return JSON.stringify(probe, null, 2);
      }

      case 'verify_service': {
        const svc = findService(cfg.services, String(args.service || ''));
        const actionRaw = String(args.action || 'restart').toLowerCase();
        const action = ['restart', 'ensure_running', 'start', 'check_only'].includes(actionRaw)
          ? actionRaw
          : 'restart';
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
        if (foundPreset && svc.activePresetId !== foundPreset.id) {
          await deps.commitConfig((draft) => {
            const target = draft.services.find((s) => s.id === svc.id);
            if (target) target.activePresetId = foundPreset.id;
          });
        }

        const currentRt = deps.pm.getRuntime(svc.id);
        const shouldLaunch =
          action === 'restart' ||
          action === 'start' ||
          (action === 'ensure_running' && currentRt.status !== 'running');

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
          });
          await deps.pm.waitForServiceReady(latestSvc.id, waitTimeoutMs);
        }

        const latestCfg = deps.getConfig();
        const latestSvc = latestCfg.services.find((s) => s.id === svc.id) || svc;
        const rt = deps.pm.getRuntime(latestSvc.id);
        const logs = deps.pm.getLogs(latestSvc.id);
        const healthPath = String(args.healthPath || '').trim();

        let httpProbe: LoopbackProbeResult | null = null;
        if (healthPath && rt.status === 'running') {
          const probeUrl = resolveServiceProbeUrl(
            latestSvc,
            rt.detectedPort,
            rt.detectedUrls,
            healthPath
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
        }

        const diagnosis = diagnoseLatestFailure(logs, latestSvc, rt, {
          allowNonErrorStatus: true,
        });
        const recentErrorLogs = logs
          .filter((l) => l.level === 'ERROR' || l.stream === 'stderr')
          .slice(-12)
          .map((l) => `[${formatTs(l.ts)}][${l.level}] ${l.plain}`);

        const runtimePassed = rt.status === 'running';
        const probePassed = !healthPath || Boolean(httpProbe?.ok);
        const verdict = runtimePassed && probePassed ? 'pass' : 'fail';
        const summary =
          verdict === 'pass'
            ? `服务「${latestSvc.name}」验证通过（status=running${httpProbe ? `, HTTP ${httpProbe.status} ${httpProbe.latencyMs}ms` : ''}）`
            : !runtimePassed
              ? `服务「${latestSvc.name}」未能就绪（status=${rt.status}${diagnosis ? `, 根因: ${diagnosis.headline}` : ''}）`
              : `服务「${latestSvc.name}」进程运行中，但 HTTP 探活失败：${httpProbe?.error || 'unknown'}`;

        return JSON.stringify(
          {
            verdict,
            summary,
            service: { id: latestSvc.id, name: latestSvc.name, type: latestSvc.type },
            action,
            status: rt.status,
            pid: rt.pid ?? null,
            port: rt.detectedPort ?? latestSvc.port ?? null,
            urls: rt.detectedUrls,
            startupDurationMs: rt.startupDurationMs ?? null,
            errorCount: rt.errorCount,
            warnCount: rt.warnCount,
            httpProbe,
            diagnosis,
            recentErrorLogs,
          },
          null,
          2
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
              'ServiceDeck manages local microservices, Spring Boot/Node apps, environment presets, ports, runtimes, and real-time logs. Use `list_services` to discover services, `diagnose_service` for structured root-cause analysis, `probe_service_http` for safe loopback HTTP smoke checks, `get_logs` for live logs, and `verify_service` / `start_service` / `restart_service` when full-control mode is enabled.',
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
          result: { tools: [...MCP_TOOL_DEFINITIONS, ...upstreamTools] },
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
          deps.gateway && deps.gateway.findUpstreamTarget(upstreamServers, toolName)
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
        toolCount: MCP_TOOL_DEFINITIONS.length,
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
