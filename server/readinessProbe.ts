import type { LogLevel } from '../shared/types.js';
import { buildEntryUrl, normalizeBasePath } from './frontendProjectAnalyzer.js';

export const DEFAULT_READY_RE =
  /(Started .* in .* seconds|Tomcat started on port|ready in \d+|listening on|started on https?:\/\/|running (?:on|at) https?:\/\/|SERVICE_READY|Local:\s*https?:\/\/)/i;

export const UNCOMPILED_HTML_TEMPLATE_RE =
  /(?:<%=|&lt;%=)\s*(?:BASE_URL|htmlWebpackPlugin|webpackConfig|VUE_APP_[A-Z0-9_]+)\b|%PUBLIC_URL%/i;

const BENIGN_BUILD_INFO_RE =
  /webpack\.Progress|^\s*<s>\s*\[webpack\.Progress\]|^\s*\d{1,3}%\s+(?:building|sealing|optimizing|emitting|compile|compiling|modules|after|asset|chunk|entries|finish|setup|run)\b|\bDebugger (?:listening on|attached)\b|For help, see:\s+https?:\/\/nodejs\.org\/en\/docs\/inspector|\bWaiting for the debugger to disconnect\b/i;

const HARDSOURCE_TAG_RE = /\[hardsource:[^\]]*\]/i;

const BENIGN_STDERR_WARN_RE =
  /\bBrowserslist:\s|\bcaniuse-lite is (?:outdated|\d+)|\bnpx update-browserslist-db\b|\b(?:DeprecationWarning|ExperimentalWarning|SecurityWarning|MaxListenersExceededWarning)\b|\bDEPRECATION WARNING\b|\[Vue warn\]|\[vue-router\]|^\s*(?:npm|pnpm|yarn)\s+warn\b|\bCompiled with \d+ warnings?\b|^\s*WARNING\s+in\s+/i;

const GENUINE_ERROR_UPPER_RE = /\b(ERROR|FATAL|SEVERE|CRITICAL)\b/;
const GENUINE_ERROR_PREFIX_RE = /^\s*(?:\[error\]|error:|✖\s|×\s|error\s+in\s+)/i;
const GENUINE_EXCEPTION_COLON_RE =
  /(?:[A-Za-z0-9_.$]*(?:Exception|Error)|^Exception|^Error|\sException|\sError):/;
const STACK_OR_PANIC_RE =
  /\bCaused by:|^\s+at\s+(?:[A-Za-z0-9_.$<>[\]]+\s*\(|https?:\/\/|file:\/\/|[A-Za-z]:\\|\/)|^Traceback \(most recent call last\):|^panic:/;
const CLI_OR_SYSCALL_ERROR_RE =
  /\b(?:npm|pnpm|yarn)\s+ERR!(?:\s|$)|\bERR_[A-Z0-9_]+\b|\b(?:EADDRINUSE|EACCES|EPERM|ENOENT|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|ELIFECYCLE)\b/;
const BUILD_OR_SHELL_FAILURE_RE =
  /\b(?:Module not found:|Missing script:)|\b(?:Failed to compile|Compilation failed|Module build failed|Cannot find module|Cannot find package|APPLICATION FAILED TO START|BUILD FAILURE|BUILD FAILED|Web server failed to start|Port \d+ was already in use|Command failed with exit code [1-9]|is not recognized as an internal or external command|command not found|No such file or directory|Permission denied|Address already in use)\b|不是内部或外部命令|系统找不到指定的路径|拒绝访问/i;

export function detectLogLevel(
  plain: string,
  stream: 'stdout' | 'stderr' | 'system'
): LogLevel {
  if (stream === 'system') return 'SYSTEM';
  const trimmed = plain.trim();
  if (!trimmed) return 'PLAIN';

  // 1. Known benign build/cache/progress messages (often written to stderr by Webpack/HardSource/Node)
  if (HARDSOURCE_TAG_RE.test(trimmed)) {
    if (/\b(?:error|failed|corrupt|exception)\b/i.test(trimmed)) return 'ERROR';
    if (/\b(?:could not|unable to|warn|warning)\b/i.test(trimmed)) return 'WARN';
    return 'INFO';
  }
  if (BENIGN_BUILD_INFO_RE.test(trimmed)) {
    return 'INFO';
  }
  if (
    /\b(?:Downloading|Downloaded|Extracting|Unpacking)\b/i.test(trimmed) &&
    !/\b(?:error|failed|exception)\b/i.test(trimmed)
  ) {
    return 'INFO';
  }
  if (BENIGN_STDERR_WARN_RE.test(trimmed)) {
    return 'WARN';
  }

  // 2. Genuine error tokens, exceptions, stack frames, and CLI/syscall failures
  const isWarningColon = /\b[A-Za-z0-9_.$]*Warning:/i.test(trimmed);
  if (
    GENUINE_ERROR_UPPER_RE.test(trimmed) ||
    GENUINE_ERROR_PREFIX_RE.test(trimmed) ||
    (!isWarningColon && GENUINE_EXCEPTION_COLON_RE.test(trimmed)) ||
    STACK_OR_PANIC_RE.test(plain) ||
    CLI_OR_SYSCALL_ERROR_RE.test(trimmed) ||
    BUILD_OR_SHELL_FAILURE_RE.test(trimmed)
  ) {
    return 'ERROR';
  }

  // 3. Explicit non-error log levels
  if (/\b(WARN|WARNING)\b/i.test(trimmed)) return 'WARN';
  if (/\b(DEBUG|TRACE)\b/i.test(trimmed)) return 'DEBUG';
  if (/\bINFO\b/i.test(trimmed)) return 'INFO';

  // 4. Unclassified stderr lines default to INFO rather than polluting ERROR counts
  return stream === 'stderr' ? 'INFO' : 'PLAIN';
}

export interface StartupEndpointInfo {
  urls: string[];
  port?: number;
  isAuthoritativePort?: boolean;
  authoritativeUrl?: string;
  basePathHint?: string;
  isCompileReadySignal: boolean;
  isKeyStartupLine: boolean;
}

const COMPILE_READY_RE =
  /\bCompiled successfully\b|\bCompiled with \d+ warnings?\b|\bwebpack\b[^\r\n]*?\bcompiled\s+(?:successfully|with\s+\d+\s+warnings?)\b|\bApp running at:?|(?:^|\s|-|➜)\s*Local:\s*https?:\/\/|\b(?:ready|built) in \d+(?:\.\d+)?\s*(?:ms|s)\b/i;

export function extractStartupEndpointInfo(plain: string): StartupEndpointInfo {
  const urls: string[] = [];
  const urlMatches = plain.match(
    /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|[\w.-]+)(?::\d{2,5})[^\s"'<>)]*/gi
  );
  if (urlMatches) {
    for (const u of urlMatches) {
      const cleaned = u.replace(/[.,;]+$/, '');
      urls.push(cleaned);
    }
  }

  // Keep incidental URLs visible, but do not infer a listener from a dependency, metrics endpoint, or debugger address
  if (
    /(?:ECONNREFUSED|ECONNRESET|connect\s+to|upstream|proxy|_URL=|target=|\b(?:metrics|debugger|inspector|redis|mysql|postgres|postgresql|mongodb|mongo|kafka|rabbitmq|amqp|nacos|consul|zookeeper|elasticsearch)\b)/i.test(
      plain
    )
  ) {
    return {
      urls,
      isAuthoritativePort: false,
      isCompileReadySignal: false,
      isKeyStartupLine: false,
    };
  }

  let authoritativeUrl: string | undefined;
  const authPatterns = [
    /(?:^|\s|-|➜|ℹ|\[webpack-dev-server\])\s*(?:Local|Loopback):\s*(https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d{2,5})[^\s"'<>)]*)/i,
    /Project is running at:?\s*(https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d{2,5})[^\s"'<>)]*)/i,
  ];
  for (const re of authPatterns) {
    const m = plain.match(re);
    if (m && m[1]) {
      authoritativeUrl = m[1].replace(/[.,;]+$/, '');
      break;
    }
  }

  let basePathHint: string | undefined;
  if (authoritativeUrl) {
    try {
      const parsed = new URL(authoritativeUrl);
      if (parsed.pathname && parsed.pathname !== '/') {
        basePathHint = normalizeBasePath(parsed.pathname);
      }
    } catch {
      // ignore invalid URL
    }
  }
  if (!basePathHint) {
    const wpOut = plain.match(/webpack output is served from\s+([^\s"'<>)]+)/i);
    if (wpOut && wpOut[1] && (wpOut[1].startsWith('/') || /^https?:\/\//i.test(wpOut[1]))) {
      basePathHint = normalizeBasePath(wpOut[1]);
    }
  }
  if (!basePathHint) {
    const ctxOut = plain.match(/with context path\s+'([^']+)'/i);
    if (ctxOut && ctxOut[1]) {
      basePathHint = normalizeBasePath(ctxOut[1]);
    }
  }

  let port: number | undefined;
  let isAuthoritativePort = false;
  if (authoritativeUrl) {
    try {
      const parsed = new URL(authoritativeUrl);
      const p = Number(parsed.port);
      if (p > 0 && p <= 65535) {
        port = p;
        isAuthoritativePort = true;
      }
    } catch {
      // fallback to regex patterns below
    }
  }

  if (port === undefined) {
    const strongPortPatterns: Array<{ re: RegExp; authoritative: boolean }> = [
      { re: /Tomcat started on port\(s\):\s*(\d{2,5})/i, authoritative: true },
      { re: /Netty started on port\s*(\d{2,5})/i, authoritative: true },
      { re: /Undertow started on port\(s\)\s*(\d{2,5})/i, authoritative: true },
      { re: /(?:Local|Loopback):\s*https?:\/\/[^:\s]+:(\d{2,5})/i, authoritative: true },
      {
        re: /(?:listening|started|running|serving|ready)\s+(?:on|at)\s+(?:port\s*|https?:\/\/[^:\s]+:|.*:)(\d{2,5})/i,
        authoritative: false,
      },
    ];
    for (const item of strongPortPatterns) {
      const m = plain.match(item.re);
      if (m) {
        const p = Number(m[1]);
        if (p > 0 && p <= 65535) {
          port = p;
          isAuthoritativePort = item.authoritative;
          break;
        }
      }
    }
  }

  if (
    port === undefined &&
    urls.length > 0 &&
    (DEFAULT_READY_RE.test(plain) || plain.trim() === urls[0])
  ) {
    for (const u of urls) {
      const lm = u.match(/^https?:\/\/(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\]):(\d{2,5})/i);
      if (lm) {
        const p = Number(lm[1]);
        if (p > 0 && p <= 65535) {
          port = p;
          break;
        }
      }
    }
  }

  const isCompileReadySignal = COMPILE_READY_RE.test(plain);
  const isKeyStartupLine =
    isCompileReadySignal ||
    Boolean(authoritativeUrl) ||
    Boolean(basePathHint) ||
    port !== undefined ||
    /Project is running at|webpack output is served from|Tomcat started on port|Started .+ in [\d.]+ seconds/i.test(
      plain
    );

  return {
    urls,
    port,
    isAuthoritativePort,
    authoritativeUrl,
    basePathHint,
    isCompileReadySignal,
    isKeyStartupLine,
  };
}

export interface FrontendHttpReadyCheckResult {
  ready: boolean;
  url: string;
  status: number | null;
  reason?: string;
}

export function normalizeLoopbackEntryUrl(
  port: number,
  basePath?: string | null,
  rawUrl?: string | null
): string {
  if (rawUrl && rawUrl.trim()) {
    try {
      const parsed = new URL(rawUrl.trim());
      const host = parsed.hostname.toLowerCase();
      if (host === 'localhost' || host === '127.0.0.1' || host === '0.0.0.0' || host === '::1' || host === '[::1]') {
        const p = Number(parsed.port) || port;
        const pathNorm =
          parsed.pathname && parsed.pathname !== '/'
            ? normalizeBasePath(parsed.pathname)
            : normalizeBasePath(basePath) || '/';
        return buildEntryUrl(p, pathNorm, '127.0.0.1');
      }
    } catch {
      // ignore invalid URL
    }
  }
  return buildEntryUrl(port, basePath, '127.0.0.1');
}

/**
 * Loopback-only HTTP readiness probe for frontend dev servers (Webpack / Vue CLI / Vite / etc.).
 * Requires HTTP 2xx/3xx and verifies HTML body does not contain uncompiled template placeholders
 * such as `<%= BASE_URL %>` or `%PUBLIC_URL%`.
 */
export async function probeFrontendDevServerHttpReady(
  entryUrl: string,
  timeoutMs = 2500
): Promise<FrontendHttpReadyCheckResult> {
  let parsed: URL;
  try {
    parsed = new URL(entryUrl);
  } catch {
    return { ready: false, url: entryUrl, status: null, reason: `无效的探活 URL: ${entryUrl}` };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ready: false, url: entryUrl, status: null, reason: '仅支持 http/https 回环探活' };
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1' && host !== '[::1]') {
    return { ready: false, url: entryUrl, status: null, reason: '仅允许本机回环地址探活' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(parsed.toString(), {
      method: 'GET',
      redirect: 'manual',
      headers: {
        Accept: 'text/html,application/xhtml+xml,*/*',
      },
      signal: controller.signal,
    });

    if (resp.status < 200 || resp.status >= 400) {
      return {
        ready: false,
        url: parsed.toString(),
        status: resp.status,
        reason: `入口 HTTP 状态码为 ${resp.status}（期望 2xx/3xx）`,
      };
    }

    // Redirect (3xx) from dev server (e.g. /adsm_asp -> /adsm_asp/ or SSO redirect) proves compilation middleware responded
    if (resp.status >= 300 && resp.status < 400) {
      return { ready: true, url: parsed.toString(), status: resp.status };
    }

    const contentType = (resp.headers.get('content-type') || '').toLowerCase();
    const rawBody = await resp.text();
    const headSample = rawBody.slice(0, 32768);
    if (
      (contentType.includes('text/html') || headSample.includes('<html') || headSample.includes('<!DOCTYPE')) &&
      UNCOMPILED_HTML_TEMPLATE_RE.test(headSample)
    ) {
      return {
        ready: false,
        url: parsed.toString(),
        status: resp.status,
        reason: '返回了未编译的原始 HTML 模板（包含 <%= BASE_URL %> 等未替换占位符）',
      };
    }

    return { ready: true, url: parsed.toString(), status: resp.status };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ready: false,
      url: parsed.toString(),
      status: null,
      reason: `入口 HTTP 请求未就绪或挂起超时: ${msg}`,
    };
  } finally {
    clearTimeout(timer);
  }
}
