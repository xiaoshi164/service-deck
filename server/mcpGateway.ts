import { spawn, execFileSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type {
  ManagedMcpServer,
  McpUpstreamServerStatus,
  McpUpstreamToolInfo,
} from '../shared/types.js';

export function sanitizeMcpPrefix(name: string): string {
  const cleaned = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || 'mcp';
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

interface PendingRpc {
  resolve: (val: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

class StdioUpstreamSession {
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private buffer = '';
  private stderrTail: string[] = [];
  private pending = new Map<number, PendingRpc>();
  private initialized = false;
  private dead = false;

  constructor(private readonly server: ManagedMcpServer) {}

  private ensureSpawned(): void {
    if (this.child && !this.dead) return;
    const cmd = (this.server.command || '').trim();
    if (!cmd) throw new Error('Stdio MCP 缺少 command 配置');
    const args = this.server.args || [];
    const env: NodeJS.ProcessEnv = { ...process.env, ...(this.server.env || {}) };

    const useWinCmd =
      process.platform === 'win32' && !cmd.toLowerCase().endsWith('.exe');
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
    this.buffer = '';
    this.stderrTail = [];

    child.stdout.setEncoding('utf-8');
    child.stdout.on('data', (chunk: string) => {
      this.buffer += chunk;
      let idx = this.buffer.indexOf('\n');
      while (idx !== -1) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (line.startsWith('{')) {
          try {
            const msg = JSON.parse(line) as Record<string, unknown>;
            if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
              const p = this.pending.get(msg.id)!;
              this.pending.delete(msg.id);
              clearTimeout(p.timer);
              if (msg.error && typeof msg.error === 'object') {
                const errObj = msg.error as Record<string, unknown>;
                p.reject(new Error(String(errObj.message || JSON.stringify(errObj))));
              } else {
                p.resolve(msg.result);
              }
            }
          } catch {
            // ignore non-JSON stdout noise
          }
        }
        idx = this.buffer.indexOf('\n');
      }
    });

    child.stderr.setEncoding('utf-8');
    child.stderr.on('data', (chunk: string) => {
      for (const l of chunk.split(/\r?\n/)) {
        const t = l.trim();
        if (t) {
          this.stderrTail.push(t);
          if (this.stderrTail.length > 20) this.stderrTail.shift();
        }
      }
    });

    const failAll = (reason: string) => {
      this.dead = true;
      this.initialized = false;
      const tail = this.stderrTail.length > 0 ? ` | stderr: ${this.stderrTail.slice(-4).join(' ; ')}` : '';
      for (const [id, p] of this.pending.entries()) {
        clearTimeout(p.timer);
        p.reject(new Error(`${reason}${tail}`));
        this.pending.delete(id);
      }
    };

    child.on('error', (err) => failAll(`启动上游 MCP 进程失败: ${err.message}`));
    child.on('exit', (code, sig) =>
      failAll(`上游 MCP 进程已退出 (code=${code ?? 'null'}, sig=${sig ?? 'null'})`)
    );
  }

  async rpc(method: string, params: Record<string, unknown> = {}, timeoutMs = 25000): Promise<unknown> {
    this.ensureSpawned();
    if (!this.child || this.dead) throw new Error('上游 MCP 进程未运行');
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`调用上游 MCP "${this.server.name}" (${method}) 超时 (${timeoutMs}ms)`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.child!.stdin.write(payload, 'utf-8');
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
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
      25000
    );
    this.notify('notifications/initialized', {});
    this.initialized = true;
  }

  close(): void {
    this.dead = true;
    this.initialized = false;
    for (const [, p] of this.pending.entries()) {
      clearTimeout(p.timer);
      p.reject(new Error('上游 MCP 连接已关闭'));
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
    throw new Error('上游 SSE 响应中未包含有效的 JSON-RPC 结果');
  }
  return JSON.parse(trimmed) as Record<string, unknown>;
}

class HttpUpstreamSession {
  private sessionId: string | null = null;
  private initialized = false;
  private nextId = 1;

  constructor(private readonly server: ManagedMcpServer) {}

  private async postJsonRpc(
    body: Record<string, unknown>,
    timeoutMs = 25000
  ): Promise<{ status: number; json: Record<string, unknown> }> {
    const url = (this.server.url || '').trim();
    if (!url) throw new Error('HTTP MCP 缺少 url 配置');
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
        throw new Error(`HTTP ${resp.status}: ${text.slice(0, 240)}`);
      }
      if (!text.trim()) {
        return { status: resp.status, json: {} };
      }
      const ct = resp.headers.get('content-type') || '';
      const parsed = parseHttpMcpBody(ct, text, typeof body.id === 'number' ? body.id : undefined);
      return { status: resp.status, json: parsed };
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
      20000
    );
    if (json.error && typeof json.error === 'object') {
      const errObj = json.error as Record<string, unknown>;
      throw new Error(String(errObj.message || JSON.stringify(errObj)));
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
        throw new Error(String(errObj.message || JSON.stringify(errObj)));
      }
      return json.result;
    };
    try {
      return await runOnce();
    } catch (err) {
      // Retry once if remote session expired
      this.initialized = false;
      this.sessionId = null;
      await this.ensureInitialized();
      return await runOnce().catch(() => {
        throw err;
      });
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
      entry.status = { ...entry.status, state: 'connecting', error: undefined };
      try {
        let rawResult: unknown;
        if (entry.stdio) {
          await entry.stdio.ensureInitialized();
          rawResult = await entry.stdio.rpc('tools/list', {}, 25000);
        } else if (entry.http) {
          rawResult = await entry.http.rpc('tools/list', {}, 25000);
        } else {
          throw new Error('未知的 MCP 传输类型');
        }
        const toolsArr = Array.isArray((rawResult as Record<string, unknown>)?.tools)
          ? ((rawResult as Record<string, unknown>).tools as Array<Record<string, unknown>>)
          : [];
        const tools: McpUpstreamToolInfo[] = toolsArr
          .filter((t) => typeof t?.name === 'string' && t.name.trim().length > 0)
          .map((t) => {
            const origName = String(t.name).trim();
            return {
              name: origName,
              exposedName: `${prefix}__${origName}`,
              description: typeof t.description === 'string' ? t.description : undefined,
              inputSchema:
                t.inputSchema && typeof t.inputSchema === 'object'
                  ? (t.inputSchema as Record<string, unknown>)
                  : { type: 'object', properties: {} },
            };
          });

        entry.status = {
          serverId: srv.id,
          serverName: srv.name,
          prefix,
          state: 'connected',
          tools,
          lastCheckedAt: Date.now(),
          latencyMs: Date.now() - started,
        };
        return entry.status;
      } catch (err) {
        entry.stdio?.close();
        entry.http?.close();
        entry.status = {
          serverId: srv.id,
          serverName: srv.name,
          prefix,
          state: 'error',
          tools: [],
          lastCheckedAt: Date.now(),
          latencyMs: Date.now() - started,
          error: err instanceof Error ? err.message : String(err),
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
    // Lazily discover any enabled server that hasn't been probed yet
    const toProbe = enabled.filter((s) => {
      const st = this.pool.get(s.id)?.status.state;
      return !st || st === 'idle';
    });
    if (toProbe.length > 0) {
      await Promise.allSettled(toProbe.map((s) => this.refreshServer(s, false)));
    }

    const out: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> = [];
    for (const s of enabled) {
      const entry = this.pool.get(s.id);
      if (!entry || entry.status.state !== 'connected') continue;
      for (const tool of entry.status.tools) {
        out.push({
          name: tool.exposedName,
          description: `[${s.name}] ${tool.description || tool.name}`,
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
    const sep = exposedToolName.indexOf('__');
    if (sep <= 0) return null;
    const prefix = exposedToolName.slice(0, sep);
    const originalToolName = exposedToolName.slice(sep + 2);
    if (!originalToolName) return null;

    for (const srv of servers) {
      if (!srv.enabled) continue;
      if (sanitizeMcpPrefix(srv.name) === prefix) {
        return { server: srv, originalToolName };
      }
    }
    return null;
  }

  async callUpstreamTool(
    servers: ManagedMcpServer[],
    exposedToolName: string,
    args: Record<string, unknown>
  ): Promise<{ content: unknown[]; isError?: boolean }> {
    const target = this.findUpstreamTarget(servers, exposedToolName);
    if (!target) {
      throw new Error(`未找到已启用的上游 MCP 工具: ${exposedToolName}`);
    }
    const { server, originalToolName } = target;
    if (server.transport === 'http' && isSelfGatewayUrl(server.url, this.getSelfPort())) {
      throw new Error('检测到循环引用：不能把 ServiceDeck 自身网关地址添加为上游 MCP');
    }

    const entry = this.getOrCreateEntry(server);
    let rawResult: unknown;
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
