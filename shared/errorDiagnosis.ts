import type { LogEntry, ServiceConfig, ServiceRuntime } from './types.js';

export type ErrorDiagnosisCategory =
  | 'port_conflict'
  | 'spring_failure'
  | 'jdk_mismatch'
  | 'db_connection'
  | 'build_launch_error'
  | 'java_caused_by'
  | 'generic_error';

export interface ErrorDiagnosis {
  category: ErrorDiagnosisCategory;
  badge: string;
  headline: string;
  detail: string;
  suggestion?: string;
  stackFrame?: string;
  conflictPort?: number;
  entryId: number;
  copyText: string;
}

export interface DiagnoseOptions {
  /**
   * When true, inspect the latest launch logs for high-signal errors even if
   * runtime.status is not currently 'error' (useful for MCP runtime diagnostics).
   */
  allowNonErrorStatus?: boolean;
}

const NOISE_PATTERNS = [
  /^> Task :/i,
  /^FAILURE:\s*Build failed/i,
  /^\* What went wrong:/i,
  /^\* Try:/i,
  /^> Run with --stacktrace/i,
  /^> Run with --info/i,
  /^> Get more help at/i,
  /^BUILD FAILED in /i,
  /^Execution failed for task /i,
  /^Process 'command .*' finished with non-zero exit value/i,
  /^npm ERR!\s*(A complete log|code |errno |syscall )/i,
  /^Command failed with exit code/i,
];

function isBoilerplateLine(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  return NOISE_PATTERNS.some((re) => re.test(t));
}

function isOuterWrapperException(text: string): boolean {
  return (
    /org\.gradle\.(api\.tasks\.TaskExecutionException|process\.internal\.ExecException|internal\.exceptions)/i.test(
      text
    ) ||
    /org\.springframework\.beans\.factory\.BeanCreationException:/i.test(text) ||
    /org\.springframework\.context\.ApplicationContextException:/i.test(text)
  );
}

function findFirstUsefulStackFrame(slice: LogEntry[], startIdx: number): string | undefined {
  let fallback: string | undefined;
  for (let i = startIdx + 1; i < Math.min(slice.length, startIdx + 28); i++) {
    const line = slice[i].plain.trim();
    if (!line.startsWith('at ')) {
      if (line.startsWith('Caused by:')) break;
      continue;
    }
    if (!fallback) fallback = line;
    const isFrameworkNoise =
      /^at (java\.|javax\.|jakarta\.|sun\.|jdk\.|org\.springframework\.|org\.apache\.catalina|org\.gradle\.|io\.netty\.|reactor\.)/.test(
        line
      );
    if (!isFrameworkNoise) {
      return line;
    }
  }
  return fallback;
}

function buildCopyText(
  service: ServiceConfig | undefined,
  runtime: ServiceRuntime | undefined,
  headline: string,
  detail: string,
  slice: LogEntry[],
  anchorIdx: number
): string {
  const from = Math.max(0, anchorIdx - 4);
  const to = Math.min(slice.length, anchorIdx + 12);
  const excerpt = slice
    .slice(from, to)
    .map((e) => e.plain)
    .join('\n');

  const lines = [
    `### ServiceDeck 启动报错诊断`,
    `- 服务: ${service?.name || runtime?.serviceId || 'unknown'}`,
    runtime?.resolvedCommand ? `- 命令: \`${runtime.resolvedCommand}\`` : '',
    runtime?.exitCode !== undefined && runtime?.exitCode !== null
      ? `- 退出码: ${runtime.exitCode}`
      : '',
    `- 根因摘要: ${headline}`,
    detail && detail !== headline ? `- 详细信息: ${detail}` : '',
    '',
    '```text',
    excerpt,
    '```',
  ].filter(Boolean);
  return lines.join('\n');
}

/**
 * Analyze logs of the most recent launch to extract the highest-signal root cause
 * when a service exits abnormally or emits errors. Purely local, fast, zero side effects.
 */
export function diagnoseLatestFailure(
  entries: LogEntry[],
  service?: ServiceConfig,
  runtime?: ServiceRuntime,
  options?: DiagnoseOptions
): ErrorDiagnosis | null {
  const allowNonError = options?.allowNonErrorStatus === true;
  if (!allowNonError && (!runtime || runtime.status !== 'error')) return null;

  if (entries.length === 0) {
    if (!runtime?.lastError) return null;
    return {
      category: 'generic_error',
      badge: '启动失败',
      headline: runtime.lastError,
      detail: runtime.lastError,
      entryId: 0,
      copyText: `服务 ${service?.name || runtime.serviceId} 启动失败: ${runtime.lastError}`,
    };
  }

  // Isolate ONLY the latest launch run (from the last "▶ 启动服务" system marker)
  let runStart = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].stream === 'system' && entries[i].plain.includes('▶ 启动服务')) {
      runStart = i;
      break;
    }
  }
  const slice = entries.slice(Math.max(runStart, entries.length - 600));

  // 1. Port Conflict (Spring Boot / Node / Net)
  for (let i = slice.length - 1; i >= 0; i--) {
    const p = slice[i].plain;
    const springPort = p.match(/Port\s+(\d{2,5})\s+(?:was\s+)?already\s+in\s+use/i);
    const nodePort = p.match(/EADDRINUSE[^0-9]*?(?::|port\s*)(\d{2,5})/i);
    const bindPort = p.match(/Address already in use.*?(?::|port\s*)(\d{2,5})/i);
    const m = springPort || nodePort || bindPort;
    if (m) {
      const port = Number(m[1]);
      const headline = `端口 :${port} 已被其他进程占用`;
      const detail = p.trim();
      return {
        category: 'port_conflict',
        badge: '端口冲突',
        headline,
        detail,
        suggestion: `点击右侧「释放 :${port} 端口」查看并结束占用进程，或修改该服务的默认端口。`,
        conflictPort: Number.isFinite(port) ? port : undefined,
        entryId: slice[i].id,
        copyText: buildCopyText(service, runtime, headline, detail, slice, i),
      };
    }
  }

  // 2. JDK / Bytecode Version Mismatch
  for (let i = slice.length - 1; i >= 0; i--) {
    const p = slice[i].plain;
    const cv = p.match(
      /class file version\s+(\d+)\.\d+.*?(?:only recognizes|up to)\s+(\d+)\.\d+/i
    );
    if (cv || /UnsupportedClassVersionError/i.test(p)) {
      let headline = 'JDK 版本过低，与项目字节码不兼容';
      if (cv) {
        const reqJava = Math.max(8, Number(cv[1]) - 44);
        const curJava = Math.max(8, Number(cv[2]) - 44);
        headline = `需要 JDK ${reqJava}+，当前运行环境仅支持到 JDK ${curJava}`;
      }
      const detail = p.trim();
      return {
        category: 'jdk_mismatch',
        badge: 'JDK 不兼容',
        headline,
        detail,
        suggestion: '请在「环境与配置」或「编辑服务」中为该服务绑定更高版本的 JDK。',
        entryId: slice[i].id,
        copyText: buildCopyText(service, runtime, headline, detail, slice, i),
      };
    }
  }

  // 3. Spring Boot "APPLICATION FAILED TO START" Structured Block
  for (let i = slice.length - 1; i >= 0; i--) {
    if (/APPLICATION FAILED TO START/i.test(slice[i].plain)) {
      let desc = '';
      let action = '';
      let mode: 'none' | 'desc' | 'action' = 'none';
      for (let j = i + 1; j < Math.min(slice.length, i + 35); j++) {
        const line = slice[j].plain.trim();
        if (!line || /^\*{5,}$/.test(line)) continue;
        if (/^Description:$/i.test(line)) {
          mode = 'desc';
          continue;
        }
        if (/^Action:$/i.test(line)) {
          mode = 'action';
          continue;
        }
        if (/^(> Task|FAILURE:|BUILD FAILED)/i.test(line)) break;
        if (mode === 'desc') desc = desc ? `${desc} ${line}` : line;
        else if (mode === 'action') action = action ? `${action} ${line}` : line;
      }
      if (desc) {
        const headline = desc.length > 120 ? `${desc.slice(0, 120)}…` : desc;
        return {
          category: 'spring_failure',
          badge: 'Spring 启动失败',
          headline,
          detail: desc,
          suggestion: action || undefined,
          entryId: slice[i].id,
          copyText: buildCopyText(service, runtime, headline, `${desc}\n${action}`, slice, i),
        };
      }
    }
  }

  // 4. Database / Redis / Middleware Connection Errors
  for (let i = slice.length - 1; i >= 0; i--) {
    const p = slice[i].plain.trim();
    if (
      /Access denied for user|Communications link failure|Unknown database|CannotGetJdbcConnectionException|Unable to connect to Redis|ECONNREFUSED/i.test(
        p
      )
    ) {
      const headline = /Access denied for user/i.test(p)
        ? '数据库账号或密码鉴权失败'
        : /Unknown database/i.test(p)
          ? '目标数据库不存在'
          : /Redis/i.test(p)
            ? '无法连接到 Redis 服务'
            : '数据库连接或网络服务拒绝连接';
      return {
        category: 'db_connection',
        badge: '连接/鉴权失败',
        headline,
        detail: p,
        suggestion:
          '请确认对应中间件（MySQL / Redis / Nacos）已启动，并核对当前环境预设或分组变量中的连接信息。',
        entryId: slice[i].id,
        copyText: buildCopyText(service, runtime, headline, p, slice, i),
      };
    }
  }

  // 5. Missing Main Class / Gradle Task / Node Module
  for (let i = slice.length - 1; i >= 0; i--) {
    const p = slice[i].plain.trim();
    const mainCls = p.match(/Could not find or load main class\s+([^\s]+)/i);
    if (mainCls) {
      const headline = `找不到启动主类：${mainCls[1]}`;
      return {
        category: 'build_launch_error',
        badge: '找不到主类',
        headline,
        detail: p,
        suggestion: '请检查项目是否已编译或子模块启动任务是否正确（可在「编辑服务」重新选择启动方式）。',
        entryId: slice[i].id,
        copyText: buildCopyText(service, runtime, headline, p, slice, i),
      };
    }
    const modMissing = p.match(/Cannot find (?:module|package)\s+['"]([^'"]+)['"]/i);
    if (modMissing) {
      const headline = `缺少 Node 依赖模块：${modMissing[1]}`;
      return {
        category: 'build_launch_error',
        badge: '缺少依赖',
        headline,
        detail: p,
        suggestion: '请先在项目目录执行 npm install / pnpm install 安装依赖后再启动。',
        entryId: slice[i].id,
        copyText: buildCopyText(service, runtime, headline, p, slice, i),
      };
    }
    const taskMissing = p.match(/Task\s+'([^']+)'\s+not found/i);
    if (taskMissing) {
      const headline = `Gradle 任务不存在：${taskMissing[1]}`;
      return {
        category: 'build_launch_error',
        badge: '任务不存在',
        headline,
        detail: p,
        suggestion: '请在「编辑服务」中重新扫描并选择该项目实际存在的子模块启动任务。',
        entryId: slice[i].id,
        copyText: buildCopyText(service, runtime, headline, p, slice, i),
      };
    }
  }

  // 6. Deepest Java "Caused by:" Root Cause (skipping outer Gradle/Spring wrapper exceptions)
  let bestCausedIdx = -1;
  let fallbackCausedIdx = -1;
  for (let i = slice.length - 1; i >= 0; i--) {
    const p = slice[i].plain.trim();
    if (/^Caused by:\s*/i.test(p)) {
      if (fallbackCausedIdx === -1) fallbackCausedIdx = i;
      if (!isOuterWrapperException(p)) {
        bestCausedIdx = i;
        break;
      }
    }
  }
  const causedIdx = bestCausedIdx !== -1 ? bestCausedIdx : fallbackCausedIdx;
  if (causedIdx !== -1) {
    const rawLine = slice[causedIdx].plain.trim();
    const cleaned = rawLine.replace(/^Caused by:\s*/i, '');
    const stackFrame = findFirstUsefulStackFrame(slice, causedIdx);
    const headline = cleaned.length > 130 ? `${cleaned.slice(0, 130)}…` : cleaned;
    return {
      category: 'java_caused_by',
      badge: '根因 Caused by',
      headline,
      detail: cleaned,
      stackFrame,
      entryId: slice[causedIdx].id,
      copyText: buildCopyText(service, runtime, headline, cleaned, slice, causedIdx),
    };
  }

  // 7. Generic High-Signal ERROR / Exception / stderr Line (skipping Gradle footer noise & benign INFO/WARN stderr)
  for (let i = slice.length - 1; i >= 0; i--) {
    const entry = slice[i];
    if (entry.stream === 'system') continue;
    const p = entry.plain.trim();
    if (isBoilerplateLine(p)) continue;
    const isProcessCrashed = runtime?.status === 'error';
    const isStderrFailure =
      isProcessCrashed &&
      entry.stream === 'stderr' &&
      entry.level !== 'INFO' &&
      entry.level !== 'WARN' &&
      entry.level !== 'DEBUG';
    if (
      entry.level === 'ERROR' ||
      isStderrFailure ||
      /Exception:|Error:|SyntaxError:|TypeError:|ReferenceError:/i.test(p)
    ) {
      const headline = p.length > 130 ? `${p.slice(0, 130)}…` : p;
      return {
        category: 'generic_error',
        badge: '异常退出',
        headline,
        detail: p,
        stackFrame: findFirstUsefulStackFrame(slice, i),
        entryId: entry.id,
        copyText: buildCopyText(service, runtime, headline, p, slice, i),
      };
    }
  }

  if (runtime?.lastError) {
    return {
      category: 'generic_error',
      badge: '启动失败',
      headline: runtime.lastError,
      detail: runtime.lastError,
      entryId: 0,
      copyText: `服务 ${service?.name || runtime.serviceId} 启动失败: ${runtime.lastError}`,
    };
  }

  return null;
}

export function formatStartupDuration(ms?: number): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return null;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}
