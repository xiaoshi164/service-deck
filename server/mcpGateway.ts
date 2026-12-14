import { spawn, execFileSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type {
  ManagedMcpServer,
  McpUpstreamServerStatus,
  McpUpstreamToolInfo,
} from '../shared/types.js';
import { validateAndSanitizeToolSchema } from './mcpSchema.js';
import { decodeTextBytes } from './textDecoder.js';

const QUERY_TOOL_GUIDANCE =
  'Use describe_table if column names are unknown.';

/**
 * Maximum length of a tool name exported by ServiceDeck MCP Hub.
 * Common AI clients prepend `mcp_servicedeck_` (16 chars) and enforce a 64-char hard limit.
 * Capping at 44 chars leaves 20 chars of safety margin (16 + 44 = 60 <= 64).
 */
export const MCP_EXPOSED_NAME_MAX_LEN = 44;
export const MCP_CLIENT_PREFIX_RESERVE = 16;
export const MCP_CLIENT_TOTAL_LIMIT = 64;

function isToolExecutionRpcError(code?: number): boolean {
  return code === -32602 || code === -32603;
}

export function formatExposedToolDescription(serverName: string, tool: McpUpstreamToolInfo, hasDescribeTable: boolean): string {
  const base = (tool.description?.trim() || tool.name).trim();
  const withOrigin =
    tool.nameShortened && !base.includes(tool.name)
      ? `${base} (original tool: ${tool.name})`
      : base;
  const withPrefix = `[${serverName}] ${withOrigin}`;
  if (
    tool.name.trim().toLowerCase() === 'query' &&
    hasDescribeTable && /\bsql\b/i.test(base) && !base.includes('describe_table')
  ) {
    return `${withPrefix} ${QUERY_TOOL_GUIDANCE}`;
  }
  return withPrefix;
}

export function sanitizeMcpPrefix(name: string): string {
  const cleaned = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '');
  if (!cleaned) return 'mcp';
  return /^[a-z_]/.test(cleaned) ? cleaned : `m_${cleaned}`;
}

function sanitizeToolSegment(name: string): string {
  const cleaned = name
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '');
  return cleaned || 'tool';
}

function trimSeps(s: string): string {
  return s.replace(/^[_-]+|[_-]+$/g, '');
}

function shortServerPrefix(prefix: string): string {
  if (prefix.length <= 8) return prefix;
  const cut = trimSeps(prefix.slice(0, 8));
  return cut.length >= 2 ? cut : prefix.slice(0, 4);
}

function fnv1a16Hex(input: string): string {
  const bytes = Buffer.from(input, 'utf8');
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  const folded = ((h ^ (h >>> 16)) & 0xffff) >>> 0;
  return folded.toString(16).padStart(4, '0');
}

function findKeySemanticToken(safeOrig: string): { start: number; end: number; text: string } | null {
  const re = /[A-Za-z][A-Za-z0-9-]*(?:\d+[A-Za-z0-9-]*)+/g;
  let best: { start: number; end: number; text: string } | null = null;
  let m: RegExpExecArray | null;
  while ((m = re.exec(safeOrig)) !== null) {
    const raw = m[0];
    const trimmed = raw.replace(/[-_]+$/, '');
    if (trimmed.length < 3) continue;
    const start = m.index;
    const end = start + trimmed.length;
    if (!best || trimmed.length > best.text.length) {
      best = { start, end, text: trimmed };
    }
  }
  return best;
}

function snapHead(source: string, maxLen: number, minProtectEnd = 0): string {
  if (maxLen <= 0 || !source) return '';
  if (source.length <= maxLen) return trimSeps(source);
  let cut = maxLen;
  const nextCh = source[cut];
  if (nextCh && nextCh !== '_' && nextCh !== '-') {
    const windowBack = Math.min(4, Math.floor(maxLen / 2));
    for (let i = cut - 1; i >= Math.max(minProtectEnd, cut - windowBack); i--) {
      if ((source[i] === '_' || source[i] === '-') && i >= Math.max(3, minProtectEnd)) {
        cut = i;
        break;
      }
    }
  }
  return trimSeps(source.slice(0, cut));
}

function snapTail(source: string, maxLen: number): string {
  if (maxLen <= 0 || !source) return '';
  if (source.length <= maxLen) return trimSeps(source);
  let start = source.length - maxLen;
  const prevCh = start > 0 ? source[start - 1] : '';
  if (prevCh && prevCh !== '_' && prevCh !== '-') {
    const windowFwd = Math.min(4, Math.floor(maxLen / 2));
    for (let i = start; i < Math.min(source.length - 2, start + windowFwd); i++) {
      if (source[i] === '_' || source[i] === '-') {
        start = i + 1;
        break;
      }
    }
  }
  return trimSeps(source.slice(start));
}

function shortenToolBody(safeOrig: string, budget: number): string {
  if (budget <= 0) return 't';
  if (safeOrig.length <= budget) return safeOrig;

  const key = findKeySemanticToken(safeOrig);
  if (key && key.text.length <= budget) {
    // Key token near start (e.g. OneTeamPortal-API0037_query_...)
    if (key.end <= budget - 4) {
      const headLimit = Math.max(key.end, Math.floor(budget * 0.65));
      const head = snapHead(safeOrig, headLimit, key.end) || key.text;
      const rem = budget - head.length - 1;
      if (rem >= 3) {
        const tail = snapTail(safeOrig.slice(head.length), rem);
        if (tail) return `${head}_${tail}`.slice(0, budget);
      }
      return head.slice(0, budget);
    }
    // Key token near end (e.g. query_user_detail_OneTeamPortal-API0037)
    if (safeOrig.length - key.start <= budget - 4) {
      const tail = trimSeps(safeOrig.slice(key.start));
      const rem = budget - tail.length - 1;
      if (rem >= 3) {
        const head = snapHead(safeOrig.slice(0, key.start), rem);
        if (head) return `${head}_${tail}`.slice(0, budget);
      }
      return tail.slice(0, budget);
    }
    // Key token in middle
    const rem = budget - key.text.length;
    if (rem >= 6) {
      const headBudget = Math.floor((rem - 2) / 2);
      const tailBudget = rem - 2 - headBudget;
      const head = headBudget >= 2 ? snapHead(safeOrig.slice(0, key.start), headBudget) : '';
      const tail = tailBudget >= 2 ? snapTail(safeOrig.slice(key.end), tailBudget) : '';
      const parts = [head, key.text, tail].filter(Boolean);
      return parts.join('_').slice(0, budget);
    }
    if (rem >= 4 && key.start > 0) {
      const head = snapHead(safeOrig.slice(0, key.start), rem - 1);
      if (head) return `${head}_${key.text}`.slice(0, budget);
    }
    return key.text.slice(0, budget);
  }

  // Generic head + tail preservation
  const headBudget = Math.ceil((budget - 1) * 0.6);
  const tailBudget = budget - 1 - headBudget;
  const head = snapHead(safeOrig, headBudget);
  const tail = snapTail(safeOrig.slice(head.length), tailBudget);
  if (head && tail) return `${head}_${tail}`.slice(0, budget);
  return trimSeps(safeOrig.slice(0, budget)) || 'tool';
}

export function buildExposedToolName(
  prefix: string,
  origName: string,
  usedNames?: Set<string>
): { exposedName: string; fullExposedName: string; nameShortened: boolean } {
  const safeOrig = sanitizeToolSegment(origName);
  const fullExposedName = `${prefix}__${safeOrig}`;
  let candidate = fullExposedName;
  let nameShortened = safeOrig !== origName.trim();

  if (candidate.length > MCP_EXPOSED_NAME_MAX_LEN) {
    nameShortened = true;
    const h4 = fnv1a16Hex(`${prefix}\0${origName}`);
    const sp = shortServerPrefix(prefix);
    const toolBudget = Math.max(4, MCP_EXPOSED_NAME_MAX_LEN - sp.length - 2 - 5);
    const body = shortenToolBody(safeOrig, toolBudget);
    candidate = `${sp}__${body}_${h4}`;
    if (candidate.length > MCP_EXPOSED_NAME_MAX_LEN) {
      const keep = Math.max(1, MCP_EXPOSED_NAME_MAX_LEN - sp.length - 7);
      candidate = `${sp}__${trimSeps(body.slice(0, keep)) || 't'}_${h4}`;
    }
  }

  if (usedNames) {
    if (!usedNames.has(candidate)) {
      usedNames.add(candidate);
    } else {
      nameShortened = true;
      for (let n = 2; n < 1000; n++) {
        const suffix = `_${n}`;
        const base = trimSeps(candidate.slice(0, MCP_EXPOSED_NAME_MAX_LEN - suffix.length)) || 't';
        const alt = `${base}${suffix}`;
        if (!usedNames.has(alt)) {
          candidate = alt;
          usedNames.add(alt);
          break;
        }
      }
    }
  }

  return { exposedName: candidate, fullExposedName, nameShortened };
}

function serverFingerprint(s: ManagedMcpServer): string {
  return JSON.stringify({
    name: s.name,
    transport: s.transport,
    command: s.command || '',
    args: s.args || [],
    env: s.env || {},
    url: s.url || '',
    headers: s.headers || {},
  });
}

function isSelfGatewayUrl(rawUrl: string | undefined, selfPort: number): boolean {
  if (!rawUrl) return false;
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    const port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
    return (
      (host === '127.0.0.1' || host === 'localhost' || host === '::1') &&
      port === selfPort &&
      u.pathname.replace(/\/+$/, '') === '/mcp'
    );
  } catch {
    return false;
  }
}

function killProcessTreeSync(pid: number | undefined): void {
  if (!pid || pid <= 0) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 4000,
      });
    } else {
      process.kill(pid, 'SIGTERM');
    }
  } catch {
    // ignore already exited
  }
}

export function suggestMcpFix(srv: ManagedMcpServer, combinedText: string): string | undefined {
  const lower = combinedText.toLowerCase();
  const cmdLower = (srv.command || '').trim().toLowerCase();

  if (
    (lower.includes('不是内部或外部命令') || lower.includes('is not recognized') || lower.includes('command not found') || lower.includes('enoent')) &&
    (lower.includes('uvx') || cmdLower === 'uvx')
  ) {
    return '本机未安装 uv / uvx：请先安装 Python uv（或在 PowerShell 执行 irm https://astral.sh/uv/install.ps1 | iex），或改用 npx 版本的 MCP。';
  }
  if (
    (lower.includes('不是内部或外部命令') || lower.includes('is not recognized') || lower.includes('command not found') || lower.includes('enoent')) &&
    (lower.includes('npx') || lower.includes('node') || cmdLower === 'npx')
  ) {
    return '系统 PATH 中未找到 Node.js / npx：请确认已安装 Node.js 并将目录加入系统 PATH，或把 command 改为 npx.cmd 的完整路径。';
  }
  if (
    (lower.includes('不是内部或外部命令') || lower.includes('is not recognized') || lower.includes('command not found') || lower.includes('enoent')) &&
    (lower.includes('docker') || cmdLower === 'docker')
  ) {
    return '未检测到 Docker 命令或 Docker Desktop 未启动，请先启动 Docker Desktop。';
  }
  if (lower.includes('e404') || lower.includes('404 not found - get https://registry')) {
    return 'npm 仓库中找不到该包名（404）：请点击「编辑」核对 args 中的 npm 包名是否拼写正确。';
  }
  if (
    lower.includes('access denied') ||
    lower.includes('authentication failed') ||
    lower.includes('password authentication') ||
    lower.includes('login failed for user') ||
    lower.includes('invalid dsn') ||
    lower.includes('unknown database')
  ) {
    return '数据库连接或鉴权失败：请点击「编辑」检查 DSN 连接串或数据库账号、密码、库名环境变量是否正确。';
  }
  if (lower.includes('econnrefused') || lower.includes('actively refused') || lower.includes('connection refused')) {
    return srv.transport === 'http'
      ? '目标 HTTP MCP 端口拒绝连接：请确认远程/本地 MCP 服务已启动且 URL 端口正确。'
      : '连接被拒绝（ECONNREFUSED）：请确认该 MCP 依赖的本地服务（如 MySQL / PostgreSQL / Redis / Docker）已经启动。';
  }
  if (lower.includes('http 401') || lower.includes('http 403') || lower.includes('unauthorized') || lower.includes('forbidden')) {
    return '远程 MCP 鉴权失败（HTTP 401/403）：请点击「编辑」检查 Authorization / API Key 请求头是否填写正确且未过期。';
  }
  if (lower.includes('http 404') || lower.includes('http 405')) {
    return '远程 MCP 接口返回 404/405：请核对 URL 路径是否正确（常见后缀为 /mcp 或 /sse）。';
  }
  if (lower.includes('missing required') || lower.includes('api_key') || lower.includes('token is required') || lower.includes('must be set')) {
    return '缺少必填的环境变量或启动参数：请点击「编辑」补全对应 API Key / Token 或 args 参数。';
  }
  if (lower.includes('超时') || lower.includes('timed out') || lower.includes('etimedout') || lower.includes('abort')) {
    return srv.transport === 'http'
      ? '请求远程 MCP 超时：请检查网络连通性、代理设置或目标服务响应状态。'
      : '启动或首次拉取依赖超时：npx / uvx 首次下载包可能较慢，请稍后重试「测试」，或先在命令行手动运行一次该命令查看下载/代理情况。';
  }
  if (lower.includes('enotfound') || lower.includes('getaddrinfo') || lower.includes('dns')) {
    return '域名解析失败（DNS）：请检查 URL 域名拼写以及本机网络 / 代理配置。';
  }
  if (lower.includes('certificate') || lower.includes('self-signed') || lower.includes('tls') || lower.includes('ssl')) {
    return 'HTTPS/TLS 证书校验失败：请检查目标地址证书是否有效或公司代理是否拦截了 HTTPS。';
  }
  return undefined;
}

class McpGatewayError extends Error {
  constructor(
    message: string,
    public readonly errorDetail?: string,
    public readonly suggestion?: string,
    public readonly rpcCode?: number
  ) {
    super(message);
    this.name = 'McpGatewayError';
  }
}

function pickKeyErrorLine(stderrLines: string[], stdoutNoise: string[]): string | undefined {
  const all = [...stderrLines, ...stdoutNoise];
  for (let i = all.length - 1; i >= 0; i--) {
    const line = all[i];
    if (/error|err!|exception|failed|denied|refused|not found|not recognized|不是内部或外部命令|unauthorized|invalid|missing/i.test(line)) {
      return line;
    }
  }
  return stderrLines[stderrLines.length - 1] || stdoutNoise[stdoutNoise.length - 1];
}

function formatStdioDiagnostics(
  srv: ManagedMcpServer,
  headline: string,
  stderrLines: string[],
  stdoutNoise: string[],
  exitInfo?: string
): McpGatewayError {
  const cmdDisplay = [srv.command || '', ...(srv.args || [])].join(' ').trim();
  const keyLine = pickKeyErrorLine(stderrLines, stdoutNoise);
  const fullHeadline =
    keyLine && !headline.includes(keyLine)
      ? `${headline}: ${keyLine.slice(0, 220)}`
      : headline;

  const sections: string[] = [`启动命令: ${cmdDisplay}`];
  if (exitInfo) sections.push(`进程状态: ${exitInfo}`);
  if (stderrLines.length > 0) {
    sections.push(`--- stderr 输出 (${stderrLines.length} 行) ---\n${stderrLines.join('\n')}`);
  }
  if (stdoutNoise.length > 0) {
    sections.push(`--- 非 JSON stdout 输出 (${stdoutNoise.length} 行) ---\n${stdoutNoise.join('\n')}`);
  }
  if (stderrLines.length === 0 && stdoutNoise.length === 0) {
    sections.push('（进程未输出任何 stderr / stdout 日志，可能是命令无响应或被安全软件/网络拦截）');
  }
  const detail = sections.join('\n');
  const suggestion = suggestMcpFix(srv, `${fullHeadline}\n${detail}`);
  return new McpGatewayError(fullHeadline, detail, suggestion);
}

interface PendingRpc {
  resolve: (val: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  method: string;
}

class StdioUpstreamSession {
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private stdoutChunks: Buffer[] = [];
  private stdoutLineBuf = '';
  private stderrTail: string[] = [];
  private stdoutNoise: string[] = [];
  private lastExitInfo: string | undefined;
  private pending = new Map<number, PendingRpc>();
  private initialized = false;
  private dead = false;

  constructor(private readonly server: ManagedMcpServer) {}

  private pushStderrText(text: string): void {
    for (const l of text.split(/\r?\n/)) {
      const t = l.trim();
      if (t) {
        this.stderrTail.push(t);
        if (this.stderrTail.length > 40) this.stderrTail.shift();
      }
    }
  }

  private pushStdoutNoise(line: string): void {
    const t = line.trim();
    if (!t) return;
    this.stdoutNoise.push(t);
    if (this.stdoutNoise.length > 20) this.stdoutNoise.shift();
  }

  private ensureSpawned(): void {
    if (this.child && !this.dead) return;
    const cmd = (this.server.command || '').trim();
    if (!cmd) {
      throw new McpGatewayError(
        'Stdio MCP 缺少 command 配置',
        '请填写启动命令（例如 npx、uvx、node 或可执行文件路径）',
        '请点击「编辑」填写启动命令 (command)。'
      );
    }
    const args = this.server.args || [];
    const env: NodeJS.ProcessEnv = { ...process.env, ...(this.server.env || {}) };

    const useWinCmd = process.platform === 'win32' && !cmd.toLowerCase().endsWith('.exe');
    const child = useWinCmd
      ? spawn('cmd.exe', ['/d', '/s', '/c', cmd, ...args], {
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        })
      : spawn(cmd, args, {
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });

    this.child = child;
    this.dead = false;
    this.initialized = false;
    this.stdoutChunks = [];
    this.stdoutLineBuf = '';
    this.stderrTail = [];
    this.stdoutNoise = [];
    this.lastExitInfo = undefined;

    child.stdout.on('data', (chunk: Buffer) => {
      const text = decodeTextBytes(chunk);
      this.stdoutLineBuf += text;
      let idx = this.stdoutLineBuf.indexOf('\n');
      while (idx !== -1) {
        const line = this.stdoutLineBuf.slice(0, idx).trim();
        this.stdoutLineBuf = this.stdoutLineBuf.slice(idx + 1);
        if (line.startsWith('{')) {
          try {
            const msg = JSON.parse(line) as Record<string, unknown>;
            if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
              const p = this.pending.get(msg.id)!;
              this.pending.delete(msg.id);
              clearTimeout(p.timer);
              if (msg.error && typeof msg.error === 'object') {
                const errObj = msg.error as Record<string, unknown>;
                const errCode = typeof errObj.code === 'number' ? errObj.code : undefined;
                const errMsg = String(errObj.message || JSON.stringify(errObj));
                if (p.method === 'tools/call' && isToolExecutionRpcError(errCode)) {
                  p.reject(new McpGatewayError(errMsg, undefined, undefined, errCode));
                } else {
                  p.reject(
                    formatStdioDiagnostics(
                      this.server,
                      `上游 MCP 返回协议错误: ${errMsg}`,
                      this.stderrTail,
                      this.stdoutNoise
                    )
                  );
                }
              } else {
                p.resolve(msg.result);
              }
            }
          } catch {
            this.pushStdoutNoise(line);
          }
        } else if (line) {
          this.pushStdoutNoise(line);
        }
        idx = this.stdoutLineBuf.indexOf('\n');
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      this.pushStderrText(decodeTextBytes(chunk));
    });

    const failAll = (reason: string, exitInfo?: string) => {
      this.dead = true;
      this.initialized = false;
      if (exitInfo) this.lastExitInfo = exitInfo;
      // Delay briefly so any trailing stderr chunk on Windows flushes into stderrTail
      setTimeout(() => {
        if (this.stdoutLineBuf.trim()) {
          this.pushStdoutNoise(this.stdoutLineBuf);
          this.stdoutLineBuf = '';
        }
        for (const [id, p] of this.pending.entries()) {
          clearTimeout(p.timer);
          p.reject(
            formatStdioDiagnostics(
              this.server,
              reason,
              this.stderrTail,
              this.stdoutNoise,
              this.lastExitInfo
            )
          );
          this.pending.delete(id);
        }
      }, 60);
    };

    child.on('error', (err) => failAll(`启动上游 MCP 进程失败 (${err.message})`, err.message));
    child.on('exit', (code, sig) =>
      failAll(
        `上游 MCP 进程已退出 (退出码 ${code ?? 'null'})`,
        `exitCode=${code ?? 'null'}, signal=${sig ?? 'none'}`
      )
    );
  }

  async rpc(method: string, params: Record<string, unknown> = {}, timeoutMs = 30000): Promise<unknown> {
    this.ensureSpawned();
    if (!this.child || this.dead) {
      throw formatStdioDiagnostics(
        this.server,
        '上游 MCP 进程未运行',
        this.stderrTail,
        this.stdoutNoise,
        this.lastExitInfo
      );
    }
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          formatStdioDiagnostics(
            this.server,
            `调用上游 MCP (${method}) 超时 (${Math.round(timeoutMs / 1000)}s)`,
            this.stderrTail,
            this.stdoutNoise,
            '超时无响应'
          )
        );
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this.child!.stdin.write(payload, 'utf-8');
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(
          formatStdioDiagnostics(
            this.server,
            `写入上游 MCP 失败: ${err instanceof Error ? err.message : String(err)}`,
            this.stderrTail,
            this.stdoutNoise,
            this.lastExitInfo
          )
        );
      }
    });
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    if (!this.child || this.dead) return;
    try {
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n', 'utf-8');
    } catch {
      // non-fatal
    }
  }

  async ensureInitialized(): Promise<void> {
    if (this.initialized && this.child && !this.dead) return;
    await this.rpc(
      'initialize',
      {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'ServiceDeck-Gateway', version: '1.0.0' },
      },
      45000
    );
    this.notify('notifications/initialized', {});
    this.initialized = true;
  }

  close(): void {
    this.dead = true;
    this.initialized = false;
    this.stdoutChunks = [];
    for (const [, p] of this.pending.entries()) {
      clearTimeout(p.timer);
      p.reject(new McpGatewayError('上游 MCP 连接已关闭'));
    }
    this.pending.clear();
    if (this.child) {
      const pid = this.child.pid;
      try {
        this.child.stdin.end();
      } catch {
        // ignore
      }
      killProcessTreeSync(pid);
      this.child = null;
    }
  }
}

function parseHttpMcpBody(contentType: string, rawText: string, expectedId?: number): Record<string, unknown> {
  const trimmed = rawText.trim();
  if (!trimmed) return {};
  if (contentType.toLowerCase().includes('text/event-stream') || trimmed.startsWith('event:') || trimmed.startsWith('data:')) {
    let lastObj: Record<string, unknown> | null = null;
    for (const line of trimmed.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      try {
        const obj = JSON.parse(data) as Record<string, unknown>;
        if (expectedId !== undefined && obj.id === expectedId) return obj;
        if ('result' in obj || 'error' in obj) lastObj = obj;
      } catch {
        // ignore malformed sse chunk
      }
    }
    if (lastObj) return lastObj;
    throw new Error(`上游 SSE 响应中未包含有效的 JSON-RPC 结果: ${trimmed.slice(0, 300)}`);
  }
  try {
    return JSON.parse(trimmed) as Record<string, unknown>;
  } catch (e) {
    throw new Error(
      `上游返回了非 JSON 内容 (${contentType || 'unknown'}): ${trimmed.slice(0, 300)}`
    );
  }
}

class HttpUpstreamSession {
  private sessionId: string | null = null;
  private initialized = false;
  private nextId = 1;

  constructor(private readonly server: ManagedMcpServer) {}

  private wrapHttpError(method: string, err: unknown): McpGatewayError {
    if (err instanceof McpGatewayError) return err;
    const url = (this.server.url || '').trim();
    const baseMsg = err instanceof Error ? err.message : String(err);
    const cause =
      err instanceof Error && err.cause && typeof err.cause === 'object'
        ? (err.cause as { code?: string; message?: string })
        : undefined;
    const causeStr = cause
      ? [cause.code, cause.message].filter(Boolean).join(' - ')
      : '';
    const headline = causeStr ? `${baseMsg} (${causeStr})` : baseMsg;
    const detail = [
      `请求地址: POST ${url}`,
      `RPC 方法: ${method}`,
      `错误信息: ${headline}`,
    ].join('\n');
    return new McpGatewayError(headline, detail, suggestMcpFix(this.server, `${headline}\n${detail}`));
  }

  private async postJsonRpc(
    body: Record<string, unknown>,
    timeoutMs = 25000
  ): Promise<{ status: number; json: Record<string, unknown> }> {
    const url = (this.server.url || '').trim();
    const method = String(body.method || 'unknown');
    if (!url) {
      throw new McpGatewayError(
        'HTTP MCP 缺少 url 配置',
        '请填写有效的 http:// 或 https:// MCP 服务端点地址',
        '请点击「编辑」填写远程 MCP URL。'
      );
    }
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(this.server.headers || {}),
    };
    if (this.sessionId) {
      headers['Mcp-Session-Id'] = this.sessionId;
    }

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: ac.signal,
      });
      const sid = resp.headers.get('mcp-session-id');
      if (sid) this.sessionId = sid;
      const text = await resp.text();
      if (!resp.ok) {
        const snippet = text.trim().slice(0, 600);
        const headline = `HTTP ${resp.status} ${resp.statusText || ''}`.trim();
        const detail = [
          `请求地址: POST ${url}`,
          `RPC 方法: ${method}`,
          `响应状态: ${headline}`,
          snippet ? `--- 响应内容 ---\n${snippet}` : '（无响应体）',
        ].join('\n');
        throw new McpGatewayError(
          snippet ? `${headline}: ${snippet.slice(0, 160)}` : headline,
          detail,
          suggestMcpFix(this.server, `${headline}\n${detail}`)
        );
      }
      if (!text.trim()) {
        return { status: resp.status, json: {} };
      }
      const ct = resp.headers.get('content-type') || '';
      const parsed = parseHttpMcpBody(ct, text, typeof body.id === 'number' ? body.id : undefined);
      return { status: resp.status, json: parsed };
    } catch (err) {
      throw this.wrapHttpError(method, err);
    } finally {
      clearTimeout(timer);
    }
  }

  async ensureInitialized(): Promise<void> {
    if (this.initialized) return;
    const id = this.nextId++;
    const { json } = await this.postJsonRpc(
      {
        jsonrpc: '2.0',
        id,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'ServiceDeck-Gateway', version: '1.0.0' },
        },
      },
      25000
    );
    if (json.error && typeof json.error === 'object') {
      const errObj = json.error as Record<string, unknown>;
      throw this.wrapHttpError('initialize', new Error(String(errObj.message || JSON.stringify(errObj))));
    }
    try {
      await this.postJsonRpc(
        { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
        8000
      );
    } catch {
      // Some HTTP servers don't accept notifications/initialized
    }
    this.initialized = true;
  }

  async rpc(method: string, params: Record<string, unknown> = {}, timeoutMs = 45000): Promise<unknown> {
    await this.ensureInitialized();
    const runOnce = async () => {
      const id = this.nextId++;
      const { json } = await this.postJsonRpc({ jsonrpc: '2.0', id, method, params }, timeoutMs);
      if (json.error && typeof json.error === 'object') {
        const errObj = json.error as Record<string, unknown>;
        const errCode = typeof errObj.code === 'number' ? errObj.code : undefined;
        const errMsg = String(errObj.message || JSON.stringify(errObj));
        if (method === 'tools/call' && isToolExecutionRpcError(errCode)) {
          throw new McpGatewayError(errMsg, undefined, undefined, errCode);
        }
        throw this.wrapHttpError(method, new Error(errMsg));
      }
      return json.result;
    };
    try {
      return await runOnce();
    } catch (err) {
      if (err instanceof McpGatewayError && isToolExecutionRpcError(err.rpcCode)) {
        throw err;
      }
      this.initialized = false;
      this.sessionId = null;
      try {
        await this.ensureInitialized();
        return await runOnce();
      } catch {
        throw err;
      }
    }
  }

  close(): void {
    this.initialized = false;
    this.sessionId = null;
  }
}

interface PoolEntry {
  fingerprint: string;
  stdio?: StdioUpstreamSession;
  http?: HttpUpstreamSession;
  status: McpUpstreamServerStatus;
  inFlight?: Promise<McpUpstreamServerStatus>;
}

export class McpGatewayManager {
  private pool = new Map<string, PoolEntry>();

  constructor(private readonly getSelfPort: () => number) {}

  reconcile(servers: ManagedMcpServer[]): void {
    const validIds = new Set(servers.map((s) => s.id));
    for (const [id, entry] of this.pool.entries()) {
      if (!validIds.has(id)) {
        entry.stdio?.close();
        entry.http?.close();
        this.pool.delete(id);
      }
    }
    for (const srv of servers) {
      const existing = this.pool.get(srv.id);
      const fp = serverFingerprint(srv);
      if (existing && (!srv.enabled || existing.fingerprint !== fp)) {
        existing.stdio?.close();
        existing.http?.close();
        this.pool.delete(srv.id);
      }
    }
  }

  getStatuses(servers: ManagedMcpServer[]): Record<string, McpUpstreamServerStatus> {
    this.reconcile(servers);
    const out: Record<string, McpUpstreamServerStatus> = {};
    for (const srv of servers) {
      const prefix = sanitizeMcpPrefix(srv.name);
      if (!srv.enabled) {
        out[srv.id] = {
          serverId: srv.id,
          serverName: srv.name,
          prefix,
          state: 'disabled',
          tools: [],
        };
        continue;
      }
      const entry = this.pool.get(srv.id);
      if (entry) {
        out[srv.id] = entry.status;
      } else {
        out[srv.id] = {
          serverId: srv.id,
          serverName: srv.name,
          prefix,
          state: 'idle',
          tools: [],
        };
      }
    }
    return out;
  }

  private getOrCreateEntry(srv: ManagedMcpServer): PoolEntry {
    const fp = serverFingerprint(srv);
    const existing = this.pool.get(srv.id);
    if (existing && existing.fingerprint === fp) {
      return existing;
    }
    if (existing) {
      existing.stdio?.close();
      existing.http?.close();
    }
    const prefix = sanitizeMcpPrefix(srv.name);
    const entry: PoolEntry = {
      fingerprint: fp,
      stdio: srv.transport === 'stdio' ? new StdioUpstreamSession(srv) : undefined,
      http: srv.transport === 'http' ? new HttpUpstreamSession(srv) : undefined,
      status: {
        serverId: srv.id,
        serverName: srv.name,
        prefix,
        state: 'idle',
        tools: [],
      },
    };
    this.pool.set(srv.id, entry);
    return entry;
  }

  async refreshServer(srv: ManagedMcpServer, forceReconnect = false): Promise<McpUpstreamServerStatus> {
    const prefix = sanitizeMcpPrefix(srv.name);
    if (!srv.enabled) {
      const old = this.pool.get(srv.id);
      if (old) {
        old.stdio?.close();
        old.http?.close();
        this.pool.delete(srv.id);
      }
      return {
        serverId: srv.id,
        serverName: srv.name,
        prefix,
        state: 'disabled',
        tools: [],
      };
    }

    if (srv.transport === 'http' && isSelfGatewayUrl(srv.url, this.getSelfPort())) {
      const errStatus: McpUpstreamServerStatus = {
        serverId: srv.id,
        serverName: srv.name,
        prefix,
        state: 'error',
        tools: [],
        lastCheckedAt: Date.now(),
        error: '检测到循环引用：不能把 ServiceDeck 自身网关地址添加为上游 MCP',
        errorDetail: `配置 URL (${srv.url}) 指向了当前 ServiceDeck 本机网关端口 ${this.getSelfPort()}，会导致无限递归调用。`,
        suggestion: '请删除该条目，或改为其他真实的外部/第三方 MCP 地址。',
      };
      const entry = this.getOrCreateEntry(srv);
      entry.status = errStatus;
      return errStatus;
    }

    if (forceReconnect) {
      const old = this.pool.get(srv.id);
      if (old) {
        old.stdio?.close();
        old.http?.close();
        this.pool.delete(srv.id);
      }
    }

    const entry = this.getOrCreateEntry(srv);
    if (entry.inFlight) return entry.inFlight;

    const run = (async (): Promise<McpUpstreamServerStatus> => {
      const started = Date.now();
      entry.status = {
        ...entry.status,
        state: 'connecting',
        error: undefined,
        errorDetail: undefined,
        suggestion: undefined,
      };
      try {
        let rawResult: unknown;
        if (entry.stdio) {
          await entry.stdio.ensureInitialized();
          rawResult = await entry.stdio.rpc('tools/list', {}, 30000);
        } else if (entry.http) {
          rawResult = await entry.http.rpc('tools/list', {}, 30000);
        } else {
          throw new McpGatewayError('未知的 MCP 传输类型');
        }
        const toolsArr = Array.isArray((rawResult as Record<string, unknown>)?.tools)
          ? ((rawResult as Record<string, unknown>).tools as Array<Record<string, unknown>>)
          : [];
        const usedNames = new Set<string>();
        const tools: McpUpstreamToolInfo[] = toolsArr
          .filter((t) => typeof t?.name === 'string' && t.name.trim().length > 0)
          .map((t) => {
            const origName = String(t.name).trim();
            const built = buildExposedToolName(prefix, origName, usedNames);
            const validation = validateAndSanitizeToolSchema(t.inputSchema);
            const firstErr = validation.issues.find((i) => i.severity === 'error');
            return {
              name: origName,
              exposedName: built.exposedName,
              fullExposedName: built.nameShortened ? built.fullExposedName : undefined,
              nameShortened: built.nameShortened ? true : undefined,
              description: typeof t.description === 'string' ? t.description : undefined,
              inputSchema: validation.schema,
              schemaValid: validation.valid,
              schemaIssues: validation.issues.length > 0 ? validation.issues : undefined,
              isolatedReason:
                !validation.valid && firstErr
                  ? `${firstErr.path}: ${firstErr.message}`
                  : undefined,
            };
          });
        const isolatedToolCount = tools.filter((t) => t.schemaValid === false).length;

        entry.status = {
          serverId: srv.id,
          serverName: srv.name,
          prefix,
          state: 'connected',
          tools,
          isolatedToolCount: isolatedToolCount > 0 ? isolatedToolCount : undefined,
          lastCheckedAt: Date.now(),
          latencyMs: Date.now() - started,
        };
        return entry.status;
      } catch (err) {
        entry.stdio?.close();
        entry.http?.close();
        const msg = err instanceof Error ? err.message : String(err);
        const detail = err instanceof McpGatewayError ? err.errorDetail : undefined;
        const suggestion =
          (err instanceof McpGatewayError ? err.suggestion : undefined) ||
          suggestMcpFix(srv, `${msg}\n${detail || ''}`);
        entry.status = {
          serverId: srv.id,
          serverName: srv.name,
          prefix,
          state: 'error',
          tools: [],
          lastCheckedAt: Date.now(),
          latencyMs: Date.now() - started,
          error: msg,
          errorDetail: detail,
          suggestion,
        };
        return entry.status;
      } finally {
        entry.inFlight = undefined;
      }
    })();

    entry.inFlight = run;
    return run;
  }

  async refreshAll(servers: ManagedMcpServer[], forceReconnect = true): Promise<Record<string, McpUpstreamServerStatus>> {
    this.reconcile(servers);
    const enabled = servers.filter((s) => s.enabled);
    await Promise.allSettled(enabled.map((s) => this.refreshServer(s, forceReconnect)));
    return this.getStatuses(servers);
  }

  async listAggregatedToolDefs(
    servers: ManagedMcpServer[]
  ): Promise<Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>> {
    this.reconcile(servers);
    const enabled = servers.filter((s) => s.enabled);
    const toProbe = enabled.filter((s) => {
      const st = this.pool.get(s.id)?.status.state;
      return !st || st === 'idle';
    });
    if (toProbe.length > 0) {
      // Wait up to 4s so fast/healthy upstreams appear immediately, while slow or broken
      // upstreams continue finishing in the background without timing out tools/list.
      const probes = Promise.allSettled(toProbe.map((s) => this.refreshServer(s, false)));
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        probes,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 4000);
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
    }

    const out: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> = [];
    const globalUsed = new Set<string>();
    for (const s of enabled) {
      const entry = this.pool.get(s.id);
      if (!entry || entry.status.state !== 'connected') continue;
      const prefix = sanitizeMcpPrefix(s.name);
      const tools = entry.status.tools.filter(
        (t) => t.schemaValid !== false && (!s.enabledTools || s.enabledTools.includes(t.name))
      );
      const hasDescribeTable = tools.some((t) => t.name === 'describe_table');
      for (const tool of tools) {
        if (globalUsed.has(tool.exposedName)) {
          const rebuilt = buildExposedToolName(prefix, tool.name, globalUsed);
          tool.exposedName = rebuilt.exposedName;
          tool.fullExposedName = rebuilt.nameShortened ? rebuilt.fullExposedName : undefined;
          tool.nameShortened = rebuilt.nameShortened ? true : undefined;
        } else {
          globalUsed.add(tool.exposedName);
        }
        out.push({
          name: tool.exposedName,
          description: formatExposedToolDescription(s.name, tool, hasDescribeTable),
          inputSchema: tool.inputSchema || { type: 'object', properties: {} },
        });
      }
    }
    return out;
  }

  findUpstreamTarget(
    servers: ManagedMcpServer[],
    exposedToolName: string
  ): { server: ManagedMcpServer; originalToolName: string } | null {
    // 1. Exact reverse lookup from connected pool entries (handles shortened & disambiguated names)
    for (const srv of servers) {
      if (!srv.enabled) continue;
      const entry = this.pool.get(srv.id);
      if (!entry || entry.status.state !== 'connected') continue;
      const prefix = sanitizeMcpPrefix(srv.name);
      const hit = entry.status.tools.find(
        (t) =>
          (t.exposedName === exposedToolName ||
            t.fullExposedName === exposedToolName ||
            `${prefix}__${t.name}` === exposedToolName) &&
          (!srv.enabledTools || srv.enabledTools.includes(t.name))
      );
      if (hit) {
        return { server: srv, originalToolName: hit.name };
      }
    }

    // 2. Direct legacy unshortened `${prefix}__${origName}` fallback (when upstream not yet probed)
    const sep = exposedToolName.indexOf('__');
    if (sep <= 0) return null;
    const prefix = exposedToolName.slice(0, sep);
    const originalToolName = exposedToolName.slice(sep + 2);
    if (!originalToolName) return null;

    for (const srv of servers) {
      if (!srv.enabled) continue;
      const entry = this.pool.get(srv.id);
      // Skip if already connected and didn't match in pass 1
      if (entry && entry.status.state === 'connected') continue;
      if (
        sanitizeMcpPrefix(srv.name) === prefix &&
        (!srv.enabledTools || srv.enabledTools.includes(originalToolName))
      ) {
        return { server: srv, originalToolName };
      }
    }
    return null;
  }

  async resolveUpstreamTarget(
    servers: ManagedMcpServer[],
    exposedToolName: string
  ): Promise<{ server: ManagedMcpServer; originalToolName: string } | null> {
    const direct = this.findUpstreamTarget(servers, exposedToolName);
    if (direct) return direct;

    // Cold-start recovery for shortened exposed names (e.g. client cached tool list before restart):
    // probe idle enabled servers whose full or short prefix matches the requested tool prefix.
    const sep = exposedToolName.indexOf('__');
    if (sep <= 0) return null;
    const reqPrefix = exposedToolName.slice(0, sep);
    const candidates = servers.filter((srv) => {
      if (!srv.enabled) return false;
      const st = this.pool.get(srv.id)?.status.state;
      if (st && st !== 'idle') return false;
      const fullPrefix = sanitizeMcpPrefix(srv.name);
      return fullPrefix === reqPrefix || shortServerPrefix(fullPrefix) === reqPrefix;
    });
    if (candidates.length === 0) return null;

    const probes = Promise.allSettled(candidates.map((s) => this.refreshServer(s, false)));
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      probes,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 5000);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);

    return this.findUpstreamTarget(servers, exposedToolName);
  }

  async callUpstreamTool(
    servers: ManagedMcpServer[],
    exposedToolName: string,
    args: Record<string, unknown>
  ): Promise<{ content: unknown[]; isError?: boolean }> {
    const target = await this.resolveUpstreamTarget(servers, exposedToolName);
    if (!target) {
      throw new Error(`未找到已启用的上游 MCP 工具: ${exposedToolName}`);
    }
    const { server, originalToolName } = target;
    const connectedEntry = this.pool.get(server.id);
    if (connectedEntry && connectedEntry.status.state === 'connected') {
      const matchedTool = connectedEntry.status.tools.find((t) => t.name === originalToolName);
      if (matchedTool && matchedTool.schemaValid === false) {
        throw new Error(
          `上游工具 "${originalToolName}" 因参数 Schema 不合法已被隔离，无法调用（${matchedTool.isolatedReason || 'Schema 校验失败'}）`
        );
      }
    }
    if (server.transport === 'http' && isSelfGatewayUrl(server.url, this.getSelfPort())) {
      throw new Error('检测到循环引用：不能把 ServiceDeck 自身网关地址添加为上游 MCP');
    }

    const entry = this.getOrCreateEntry(server);
    let rawResult: unknown;
    try {
      if (entry.stdio) {
        await entry.stdio.ensureInitialized();
        rawResult = await entry.stdio.rpc(
          'tools/call',
          { name: originalToolName, arguments: args },
          60000
        );
      } else if (entry.http) {
        rawResult = await entry.http.rpc(
          'tools/call',
          { name: originalToolName, arguments: args },
          60000
        );
      } else {
        throw new Error('未知的上游 MCP 传输类型');
      }
    } catch (err) {
      if (err instanceof McpGatewayError && isToolExecutionRpcError(err.rpcCode)) {
        return {
          content: [{ type: 'text', text: err.message }],
          isError: true,
        };
      }
      throw err;
    }

    if (rawResult && typeof rawResult === 'object') {
      const obj = rawResult as Record<string, unknown>;
      if (Array.isArray(obj.content)) {
        return {
          content: obj.content,
          isError: Boolean(obj.isError),
        };
      }
    }
    return {
      content: [{ type: 'text', text: typeof rawResult === 'string' ? rawResult : JSON.stringify(rawResult, null, 2) }],
    };
  }

  shutdownAll(): void {
    for (const entry of this.pool.values()) {
      entry.stdio?.close();
      entry.http?.close();
    }
    this.pool.clear();
  }
}
