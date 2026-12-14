import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type {
  ManagedMcpServer,
  McpGatewayClientConnectionState,
  McpGatewayClientStatus,
  McpHubClientInfo,
  McpHubConfig,
  McpHubSyncClientResult,
} from '../shared/types.js';
import { atomicWriteFileSync } from './storage.js';

export type HubClientFormat = 'json_mcpServers' | 'codex_toml' | 'opencode_json';

export interface HubClientSpec {
  id: string;
  name: string;
  category: 'cli' | 'ide';
  format: HubClientFormat;
  relPath: string[];
  detectRelDir?: string[];
}

export const HUB_CLIENT_SPECS: HubClientSpec[] = [
  {
    id: 'claude',
    name: 'Claude Code CLI',
    category: 'cli',
    format: 'json_mcpServers',
    relPath: ['.claude.json'],
    detectRelDir: ['.claude'],
  },
  {
    id: 'codex',
    name: 'Codex CLI',
    category: 'cli',
    format: 'codex_toml',
    relPath: ['.codex', 'config.toml'],
    detectRelDir: ['.codex'],
  },
  {
    id: 'gemini',
    name: 'Gemini CLI',
    category: 'cli',
    format: 'json_mcpServers',
    relPath: ['.gemini', 'settings.json'],
    detectRelDir: ['.gemini'],
  },
  {
    id: 'qoder',
    name: 'Qoder CLI',
    category: 'cli',
    format: 'json_mcpServers',
    relPath: ['.qoder', 'settings.json'],
    detectRelDir: ['.qoder'],
  },
  {
    id: 'opencode',
    name: 'OpenCode CLI',
    category: 'cli',
    format: 'opencode_json',
    relPath: ['.config', 'opencode', 'opencode.json'],
    detectRelDir: ['.config', 'opencode'],
  },
  {
    id: 'cursor',
    name: 'Cursor',
    category: 'ide',
    format: 'json_mcpServers',
    relPath: ['.cursor', 'mcp.json'],
    detectRelDir: ['.cursor'],
  },
  {
    id: 'windsurf',
    name: 'Windsurf',
    category: 'ide',
    format: 'json_mcpServers',
    relPath: ['.codeium', 'windsurf', 'mcp_config.json'],
    detectRelDir: ['.codeium', 'windsurf'],
  },
  {
    id: 'antigravity',
    name: 'Antigravity',
    category: 'ide',
    format: 'json_mcpServers',
    relPath: ['.gemini', 'config', 'mcp_config.json'],
    detectRelDir: ['.gemini', 'config'],
  },
];

function isValidServerName(name: string): boolean {
  const t = (name || '').trim();
  return t.length > 0 && t.length <= 80 && !t.includes('\n') && !t.includes('\r');
}

function escapeTomlStr(s: string): string {
  return s
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r');
}

function formatTomlKey(k: string): string {
  return /^[A-Za-z0-9_-]+$/.test(k) ? k : `"${escapeTomlStr(k)}"`;
}

function unquoteTomlStr(raw: string): string {
  const t = raw.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    const inner = t.slice(1, -1);
    let out = '';
    for (let i = 0; i < inner.length; i++) {
      if (inner[i] === '\\' && i + 1 < inner.length) {
        const next = inner[++i];
        if (next === 'n') out += '\n';
        else if (next === 'r') out += '\r';
        else if (next === 't') out += '\t';
        else if (next === '"') out += '"';
        else if (next === '\\') out += '\\';
        else out += '\\' + next;
      } else {
        out += inner[i];
      }
    }
    return out;
  }
  if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) {
    return t.slice(1, -1);
  }
  return t;
}

function parseTomlStringArray(raw: string): string[] {
  const t = raw.trim();
  const inner = t.startsWith('[') && t.endsWith(']') ? t.slice(1, -1) : t;
  const items: string[] = [];
  let cur = '';
  let inQuote: string | null = null;
  let escaped = false;
  for (const ch of inner) {
    if (inQuote) {
      cur += ch;
      if (escaped) escaped = false;
      else if (ch === '\\' && inQuote === '"') escaped = true;
      else if (ch === inQuote) inQuote = null;
    } else if (ch === '"' || ch === "'") {
      inQuote = ch;
      cur += ch;
    } else if (ch === ',') {
      if (cur.trim()) items.push(unquoteTomlStr(cur));
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) items.push(unquoteTomlStr(cur));
  return items;
}

function parseTomlInlineTable(raw: string): Record<string, string> {
  const map: Record<string, string> = {};
  const t = raw.trim();
  if (!t.startsWith('{') || !t.endsWith('}')) return map;
  const inner = t.slice(1, -1);
  const parts: string[] = [];
  let cur = '';
  let inQuote: string | null = null;
  let escaped = false;
  for (const ch of inner) {
    if (inQuote) {
      cur += ch;
      if (escaped) escaped = false;
      else if (ch === '\\' && inQuote === '"') escaped = true;
      else if (ch === inQuote) inQuote = null;
    } else if (ch === '"' || ch === "'") {
      inQuote = ch;
      cur += ch;
    } else if (ch === ',') {
      parts.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur);
  for (const pair of parts) {
    const eq = pair.indexOf('=');
    if (eq === -1) continue;
    const k = unquoteTomlStr(pair.slice(0, eq));
    const v = unquoteTomlStr(pair.slice(eq + 1));
    if (k) map[k] = v;
  }
  return map;
}

function parseCodexSectionHeader(trimmed: string): { name: string; sub?: string } | null {
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return null;
  const inner = trimmed.slice(1, -1).trim();
  if (!inner.startsWith('mcp_servers.')) return null;
  const rest = inner.slice('mcp_servers.'.length);
  if (!rest) return null;
  if (rest.startsWith('"')) {
    let name = '';
    let escaped = false;
    let endIdx = -1;
    for (let i = 1; i < rest.length; i++) {
      const ch = rest[i];
      if (escaped) {
        name += ch;
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        endIdx = i;
        break;
      } else {
        name += ch;
      }
    }
    if (endIdx === -1 || !name) return null;
    const tail = rest.slice(endIdx + 1).trim();
    const sub = tail.startsWith('.') ? tail.slice(1).trim() : undefined;
    return { name, sub };
  }
  const dot = rest.indexOf('.');
  if (dot === -1) return { name: rest.trim() };
  const name = rest.slice(0, dot).trim();
  const sub = rest.slice(dot + 1).trim();
  return name ? { name, sub } : null;
}

export function parseCodexTomlServers(content: string): ManagedMcpServer[] {
  const order: string[] = [];
  const map = new Map<string, ManagedMcpServer>();
  let active: { name: string; sub?: string } | null = null;

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      active = parseCodexSectionHeader(trimmed);
      if (active && !map.has(active.name)) {
        order.push(active.name);
        map.set(active.name, {
          id: `mcp-codex-${active.name}`,
          name: active.name,
          transport: 'stdio',
          enabled: true,
          updatedAt: Date.now(),
        });
      }
      continue;
    }
    if (!active) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = unquoteTomlStr(trimmed.slice(0, eq));
    const valRaw = trimmed.slice(eq + 1).trim();
    const entry = map.get(active.name);
    if (!entry) continue;

    if (active.sub === 'env') {
      entry.env = { ...(entry.env || {}), [key]: unquoteTomlStr(valRaw) };
    } else if (active.sub === 'http_headers' || active.sub === 'headers') {
      entry.headers = { ...(entry.headers || {}), [key]: unquoteTomlStr(valRaw) };
    } else if (!active.sub) {
      if (key === 'command') {
        entry.transport = 'stdio';
        entry.command = unquoteTomlStr(valRaw);
      } else if (key === 'args') {
        const parsed = parseTomlStringArray(valRaw);
        if (parsed.length > 0) entry.args = parsed;
      } else if (key === 'url') {
        entry.transport = 'http';
        entry.url = unquoteTomlStr(valRaw);
      } else if (key === 'env') {
        const parsed = parseTomlInlineTable(valRaw);
        if (Object.keys(parsed).length > 0) entry.env = parsed;
      } else if (key === 'http_headers' || key === 'headers') {
        const parsed = parseTomlInlineTable(valRaw);
        if (Object.keys(parsed).length > 0) entry.headers = parsed;
      } else if (key === 'enabled') {
        entry.enabled = valRaw !== 'false';
      }
    }
  }

  return order
    .map((n) => map.get(n)!)
    .filter((s) => Boolean(s.command || s.url));
}

function removeCodexTomlServers(content: string, namesToRemove: Set<string>): string {
  const out: string[] = [];
  let skipping = false;
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      const parsed = parseCodexSectionHeader(trimmed);
      if (parsed && namesToRemove.has(parsed.name)) {
        skipping = true;
        continue;
      }
      skipping = false;
    }
    if (!skipping) out.push(rawLine);
  }
  return out.join('\n').trimEnd();
}

function renderCodexTomlBlock(server: ManagedMcpServer): string {
  const key = formatTomlKey(server.name.trim());
  const lines = [`[mcp_servers.${key}]`];
  if (server.transport === 'http') {
    if (server.url?.trim()) {
      lines.push(`url = "${escapeTomlStr(server.url.trim())}"`);
    }
    if (server.headers && Object.keys(server.headers).length > 0) {
      const pairs = Object.keys(server.headers)
        .sort()
        .map((k) => `${formatTomlKey(k)} = "${escapeTomlStr(server.headers![k])}"`);
      lines.push(`http_headers = { ${pairs.join(', ')} }`);
    }
  } else {
    if (server.command?.trim()) {
      lines.push(`command = "${escapeTomlStr(server.command.trim())}"`);
    }
    if (server.args && server.args.length > 0) {
      const arr = server.args.map((a) => `"${escapeTomlStr(a)}"`);
      lines.push(`args = [${arr.join(', ')}]`);
    }
    if (server.env && Object.keys(server.env).length > 0) {
      lines.push(`[mcp_servers.${key}.env]`);
      for (const k of Object.keys(server.env).sort()) {
        lines.push(`${formatTomlKey(k)} = "${escapeTomlStr(server.env[k])}"`);
      }
    }
  }
  return lines.join('\n');
}

function toStringRecord(val: unknown): Record<string, string> | undefined {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    if (typeof v === 'string') out[k] = v;
    else if (v !== null && v !== undefined) out[k] = String(v);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function parseJsonMcpServers(
  content: string,
  format: HubClientFormat
): ManagedMcpServer[] {
  let root: Record<string, unknown>;
  try {
    const parsed = JSON.parse(content);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
    root = parsed as Record<string, unknown>;
  } catch {
    return [];
  }
  const sectionKey = format === 'opencode_json' ? 'mcp' : 'mcpServers';
  const section = root[sectionKey];
  if (!section || typeof section !== 'object' || Array.isArray(section)) return [];

  const out: ManagedMcpServer[] = [];
  for (const [name, rawVal] of Object.entries(section as Record<string, unknown>)) {
    if (!rawVal || typeof rawVal !== 'object' || Array.isArray(rawVal)) continue;
    const rec = rawVal as Record<string, unknown>;
    if (format === 'opencode_json') {
      const kind = typeof rec.type === 'string' ? rec.type : 'local';
      const enabled = rec.enabled !== false;
      if (kind === 'remote' || typeof rec.url === 'string') {
        const url = typeof rec.url === 'string' ? rec.url.trim() : '';
        if (!url) continue;
        out.push({
          id: `mcp-oc-${name}`,
          name,
          transport: 'http',
          enabled,
          url,
          headers: toStringRecord(rec.headers),
          updatedAt: Date.now(),
        });
      } else if (Array.isArray(rec.command) && rec.command.length > 0) {
        const arr = rec.command.filter((x): x is string => typeof x === 'string');
        if (arr.length === 0) continue;
        out.push({
          id: `mcp-oc-${name}`,
          name,
          transport: 'stdio',
          enabled,
          command: arr[0],
          args: arr.length > 1 ? arr.slice(1) : undefined,
          env: toStringRecord(rec.environment ?? rec.env),
          updatedAt: Date.now(),
        });
      }
      continue;
    }

    const command = typeof rec.command === 'string' ? rec.command.trim() : '';
    const url =
      (typeof rec.url === 'string' ? rec.url.trim() : '') ||
      (typeof rec.httpUrl === 'string' ? rec.httpUrl.trim() : '') ||
      (typeof rec.serverUrl === 'string' ? rec.serverUrl.trim() : '');
    const enabled = rec.disabled !== true;

    if (command) {
      const args = Array.isArray(rec.args)
        ? rec.args.filter((x): x is string => typeof x === 'string')
        : undefined;
      out.push({
        id: `mcp-imp-${name}`,
        name,
        transport: 'stdio',
        enabled,
        command,
        args: args && args.length > 0 ? args : undefined,
        env: toStringRecord(rec.env),
        updatedAt: Date.now(),
      });
    } else if (url) {
      out.push({
        id: `mcp-imp-${name}`,
        name,
        transport: 'http',
        enabled,
        url,
        headers: toStringRecord(rec.headers),
        updatedAt: Date.now(),
      });
    }
  }
  return out;
}

export function resolveHubClientPath(spec: HubClientSpec, homeDir = os.homedir()): string {
  return path.join(homeDir, ...spec.relPath);
}

function readClientServers(filePath: string, format: HubClientFormat): ManagedMcpServer[] {
  if (!fs.existsSync(filePath)) return [];
  try {
    const content = fs.readFileSync(filePath, 'utf-8');
    if (format === 'codex_toml') return parseCodexTomlServers(content);
    return parseJsonMcpServers(content, format);
  } catch {
    return [];
  }
}

export function listHubClients(homeDir = os.homedir()): McpHubClientInfo[] {
  return HUB_CLIENT_SPECS.map((spec) => {
    const configPath = resolveHubClientPath(spec, homeDir);
    const dirExists = fs.existsSync(path.dirname(configPath));
    const fileExists = fs.existsSync(configPath);
    const existingServerNames = readClientServers(configPath, spec.format)
      .map((s) => s.name)
      .sort();
    return {
      id: spec.id,
      name: spec.name,
      category: spec.category,
      format: spec.format,
      configPath,
      dirExists,
      fileExists,
      existingServerNames,
    };
  });
}

function serverAppliesToClient(server: ManagedMcpServer, clientId: string): boolean {
  if (!server.targetClientIds || server.targetClientIds.length === 0) return true;
  return server.targetClientIds.includes(clientId);
}

function buildJsonEntry(
  server: ManagedMcpServer,
  format: HubClientFormat,
  clientId?: string
): Record<string, unknown> {
  if (format === 'opencode_json') {
    if (server.transport === 'http') {
      const obj: Record<string, unknown> = {
        type: 'remote',
        url: (server.url || '').trim(),
        enabled: true,
      };
      if (server.headers && Object.keys(server.headers).length > 0) {
        obj.headers = server.headers;
      }
      return obj;
    }
    const cmdVec = [
      (server.command || '').trim(),
      ...(server.args || []),
    ].filter(Boolean);
    const obj: Record<string, unknown> = {
      type: 'local',
      command: cmdVec,
      enabled: true,
    };
    if (server.env && Object.keys(server.env).length > 0) {
      obj.environment = server.env;
    }
    return obj;
  }

  if (server.transport === 'http') {
    const trimmedUrl = (server.url || '').trim();
    if (clientId === 'antigravity') {
      const obj: Record<string, unknown> = {
        serverUrl: trimmedUrl,
      };
      if (server.headers && Object.keys(server.headers).length > 0) {
        obj.headers = server.headers;
      }
      return obj;
    }
    if (clientId === 'gemini') {
      const obj: Record<string, unknown> = {
        httpUrl: trimmedUrl,
      };
      if (server.headers && Object.keys(server.headers).length > 0) {
        obj.headers = server.headers;
      }
      return obj;
    }
    if (clientId === 'cursor') {
      const obj: Record<string, unknown> = {
        url: trimmedUrl,
      };
      if (server.headers && Object.keys(server.headers).length > 0) {
        obj.headers = server.headers;
      }
      return obj;
    }
    const obj: Record<string, unknown> = {
      type: 'http',
      url: trimmedUrl,
    };
    if (server.headers && Object.keys(server.headers).length > 0) {
      obj.headers = server.headers;
    }
    return obj;
  }
  const obj: Record<string, unknown> = {
    command: (server.command || '').trim(),
  };
  if (server.args && server.args.length > 0) obj.args = server.args;
  if (server.env && Object.keys(server.env).length > 0) obj.env = server.env;
  return obj;
}

export function syncToHubClientPath(
  filePath: string,
  spec: HubClientSpec,
  servers: ManagedMcpServer[],
  extraPruneNames: string[] = []
): McpHubSyncClientResult {
  const toWrite: ManagedMcpServer[] = [];
  const toRemove = new Set<string>(
    extraPruneNames.map((s) => s.trim()).filter(Boolean)
  );

  for (const srv of servers) {
    const name = (srv.name || '').trim();
    if (!isValidServerName(name)) continue;
    const hasPayload =
      srv.transport === 'http' ? Boolean(srv.url?.trim()) : Boolean(srv.command?.trim());
    if (srv.enabled && hasPayload && serverAppliesToClient(srv, spec.id)) {
      toRemove.delete(name);
      toWrite.push(srv);
    } else {
      toRemove.add(name);
    }
  }

  try {
    if (spec.format === 'codex_toml') {
      const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf-8') : '';
      const existingNames = new Set(parseCodexTomlServers(existing).map((s) => s.name));
      const removedCount = Array.from(toRemove).filter((n) => existingNames.has(n)).length;

      const replaceSet = new Set(toRemove);
      for (const s of toWrite) replaceSet.add(s.name.trim());
      let cleaned = removeCodexTomlServers(existing, replaceSet);

      for (const s of toWrite) {
        const block = renderCodexTomlBlock(s);
        cleaned = cleaned ? `${cleaned}\n\n${block}` : block;
      }
      atomicWriteFileSync(filePath, cleaned ? `${cleaned}\n` : '');
      return {
        clientId: spec.id,
        clientName: spec.name,
        configPath: filePath,
        ok: true,
        writtenCount: toWrite.length,
        removedCount,
      };
    }

    let root: Record<string, unknown> = {};
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, 'utf-8');
      if (raw.trim()) {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('原配置文件根节点不是 JSON 对象，已中止写入');
        }
        root = parsed as Record<string, unknown>;
      }
    }
    const sectionKey = spec.format === 'opencode_json' ? 'mcp' : 'mcpServers';
    if (!root[sectionKey] || typeof root[sectionKey] !== 'object' || Array.isArray(root[sectionKey])) {
      root[sectionKey] = {};
    }
    const section = root[sectionKey] as Record<string, unknown>;
    let removedCount = 0;
    for (const name of toRemove) {
      if (Object.prototype.hasOwnProperty.call(section, name)) {
        delete section[name];
        removedCount++;
      }
    }
    for (const srv of toWrite) {
      section[srv.name.trim()] = buildJsonEntry(srv, spec.format, spec.id);
    }
    atomicWriteFileSync(filePath, `${JSON.stringify(root, null, 2)}\n`);
    return {
      clientId: spec.id,
      clientName: spec.name,
      configPath: filePath,
      ok: true,
      writtenCount: toWrite.length,
      removedCount,
    };
  } catch (err: unknown) {
    return {
      clientId: spec.id,
      clientName: spec.name,
      configPath: filePath,
      ok: false,
      writtenCount: 0,
      removedCount: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function normalizeMcpHubConfig(raw?: Partial<McpHubConfig> | null): McpHubConfig {
  const seen = new Set<string>();
  const servers: ManagedMcpServer[] = [];
  const now = Date.now();
  const list = Array.isArray(raw?.servers) ? raw!.servers : [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (!item || typeof item !== 'object') continue;
    const name = String(item.name || '').trim();
    if (!isValidServerName(name)) continue;
    const lower = name.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    servers.push({
      ...item,
      id: item.id?.trim() || `mcp-${now}-${i}`,
      name,
      transport: item.transport === 'http' ? 'http' : 'stdio',
      enabled: item.enabled !== false,
      updatedAt: item.updatedAt ?? now,
    });
  }
  const enabledClientIds = Array.isArray(raw?.enabledClientIds)
    ? raw!.enabledClientIds.filter((x): x is string => typeof x === 'string')
    : undefined;
  return { servers, enabledClientIds };
}

export function scanHubServersFromClients(
  clientIds?: string[],
  homeDir = os.homedir()
): Array<{ sourceClient: string; server: ManagedMcpServer }> {
  const found: Array<{ sourceClient: string; server: ManagedMcpServer }> = [];
  for (const spec of HUB_CLIENT_SPECS) {
    if (clientIds && clientIds.length > 0 && !clientIds.includes(spec.id)) continue;
    const filePath = resolveHubClientPath(spec, homeDir);
    for (const server of readClientServers(filePath, spec.format)) {
      found.push({ sourceClient: spec.name, server });
    }
  }
  return found;
}

function normalizeEndpointForCompare(raw?: string): string {
  const s = (raw || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  try {
    const u = new URL(s);
    const host =
      u.hostname === 'localhost' || u.hostname === '[::1]' || u.hostname === '::1'
        ? '127.0.0.1'
        : u.hostname.toLowerCase();
    const portPart = u.port ? `:${u.port}` : '';
    const pathname = u.pathname.replace(/\/+$/, '');
    return `${u.protocol}//${host}${portPart}${pathname}`;
  } catch {
    return s.toLowerCase();
  }
}

function extractBearerFromHeaders(headers?: Record<string, string>): string | null {
  if (!headers) return null;
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === 'authorization') {
      const trimmed = String(v || '').trim();
      if (trimmed.toLowerCase().startsWith('bearer ')) {
        return trimmed.slice(7).trim();
      }
      return trimmed || null;
    }
  }
  return null;
}

function hasAntigravityLegacyFormat(filePath: string): boolean {
  if (!fs.existsSync(filePath)) return false;
  try {
    const raw = fs.readFileSync(filePath, 'utf-8').trim();
    if (!raw) return false;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const servers = parsed?.mcpServers;
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return false;
    const entry = (servers as Record<string, unknown>).servicedeck;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    const rec = entry as Record<string, unknown>;
    const hasServerUrl = typeof rec.serverUrl === 'string' && rec.serverUrl.trim().length > 0;
    const hasLegacyFields = typeof rec.url === 'string' || typeof rec.type === 'string';
    return !hasServerUrl || hasLegacyFields;
  } catch {
    return false;
  }
}

export function checkClientConfigParseErrors(homeDir = os.homedir()): Array<{
  clientId: string;
  clientName: string;
  configPath: string;
  error: string;
}> {
  const errs: Array<{ clientId: string; clientName: string; configPath: string; error: string }> = [];
  for (const spec of HUB_CLIENT_SPECS) {
    if (spec.format === 'codex_toml') continue;
    const filePath = resolveHubClientPath(spec, homeDir);
    if (!fs.existsSync(filePath)) continue;
    try {
      const raw = fs.readFileSync(filePath, 'utf-8').trim();
      if (!raw) continue;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        errs.push({
          clientId: spec.id,
          clientName: spec.name,
          configPath: filePath,
          error: '配置文件根节点不是 JSON 对象',
        });
      }
    } catch (err: unknown) {
      errs.push({
        clientId: spec.id,
        clientName: spec.name,
        configPath: filePath,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return errs;
}

export async function probeGatewayEndpointReachable(
  endpoint: string,
  timeoutMs = 1200
): Promise<boolean> {
  try {
    const u = new URL(endpoint);
    const host =
      u.hostname === 'localhost'
        ? '127.0.0.1'
        : u.hostname.replace(/^\[|\]$/g, '');
    const port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
    if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) return false;
    return await new Promise<boolean>((resolve) => {
      const sock = net.createConnection({ host, port });
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        sock.removeAllListeners();
        sock.destroy();
        resolve(ok);
      };
      sock.setTimeout(timeoutMs);
      sock.once('connect', () => finish(true));
      sock.once('timeout', () => finish(false));
      sock.once('error', () => finish(false));
    });
  } catch {
    return false;
  }
}

export function inspectGatewayClient(
  spec: HubClientSpec,
  endpoint: string,
  authToken: string,
  gatewayEnabled: boolean,
  homeDir = os.homedir(),
  gatewayReachable?: boolean
): McpGatewayClientStatus {
  const configPath = resolveHubClientPath(spec, homeDir);
  const fileExists = fs.existsSync(configPath);
  const detectDirPath = spec.detectRelDir
    ? path.join(homeDir, ...spec.detectRelDir)
    : path.dirname(configPath);
  const detected = fileExists || fs.existsSync(detectDirPath);

  const servers = readClientServers(configPath, spec.format);
  const entry = servers.find((s) => s.name.trim().toLowerCase() === 'servicedeck');
  const otherServerCount = servers.filter(
    (s) => s.name.trim().toLowerCase() !== 'servicedeck'
  ).length;

  if (!entry) {
    return {
      id: spec.id,
      name: spec.name,
      category: spec.category,
      format: spec.format,
      configPath,
      detected,
      fileExists,
      installed: false,
      enabledInClient: false,
      transport: null,
      urlMatches: false,
      tokenMatches: false,
      connectionState: 'not_installed',
      statusNote: detected
        ? '已检测到该 CLI，尚未注入 ServiceDeck 网关'
        : '未检测到配置目录（仍可一键预写入）',
      otherServerCount,
    };
  }

  const enabledInClient = entry.enabled !== false;
  const transport = entry.transport === 'http' ? 'http' : 'stdio';
  const configuredUrl = entry.url?.trim() || undefined;
  const urlMatches =
    transport === 'http' &&
    normalizeEndpointForCompare(configuredUrl) === normalizeEndpointForCompare(endpoint);
  const bearer = extractBearerFromHeaders(entry.headers);
  const tokenMatches = transport === 'http' && Boolean(authToken) && bearer === authToken;
  const antigravityNeedsSchemaUpgrade =
    spec.id === 'antigravity' && transport === 'http' && hasAntigravityLegacyFormat(configPath);

  let connectionState: McpGatewayClientConnectionState;
  let statusNote: string;

  if (transport !== 'http') {
    connectionState = 'needs_update';
    statusNote = '当前为旧版 Stdio 接入，建议更新为统一 HTTP 网关';
  } else if (!enabledInClient) {
    connectionState = 'needs_update';
    statusNote = '该 CLI 中 servicedeck 已被禁用，点击更新注入以重新启用';
  } else if (antigravityNeedsSchemaUpgrade) {
    connectionState = 'needs_update';
    statusNote = '当前 Antigravity 配置使用旧版 url/type 字段，建议更新为官方 serverUrl 格式';
  } else if (!urlMatches && !tokenMatches) {
    connectionState = 'needs_update';
    statusNote = '网关地址与鉴权 Token 均已变化，需点击更新注入';
  } else if (!urlMatches) {
    connectionState = 'needs_update';
    statusNote = `网关端口/地址已变化（当前: ${configuredUrl || '空'}），需更新注入`;
  } else if (!tokenMatches) {
    connectionState = 'needs_update';
    statusNote = '鉴权 Token 已变化或缺失，需点击更新注入';
  } else if (!gatewayEnabled) {
    connectionState = 'gateway_disabled';
    statusNote = '配置已一致，但 ServiceDeck MCP 网关总开关已关闭';
  } else if (gatewayReachable === false) {
    connectionState = 'gateway_unreachable';
    statusNote = '配置地址与 Token 一致，但当前 MCP 网关端口不可达（未监听或连接失败）';
  } else if (gatewayReachable === true) {
    connectionState = 'ready';
    statusNote = 'URL、Token 与实时网关连通性均已就绪';
  } else {
    connectionState = 'ready';
    statusNote = 'URL 与 Token 配置一致（尚未进行实时连通探测）';
  }

  return {
    id: spec.id,
    name: spec.name,
    category: spec.category,
    format: spec.format,
    configPath,
    detected,
    fileExists,
    installed: true,
    enabledInClient,
    transport,
    configuredUrl,
    urlMatches,
    tokenMatches,
    connectionState,
    statusNote,
    otherServerCount,
  };
}

export function listGatewayClients(
  endpoint: string,
  authToken: string,
  gatewayEnabled: boolean,
  homeDir = os.homedir(),
  gatewayReachable?: boolean
): McpGatewayClientStatus[] {
  return HUB_CLIENT_SPECS.map((spec) =>
    inspectGatewayClient(spec, endpoint, authToken, gatewayEnabled, homeDir, gatewayReachable)
  );
}

export function injectGatewayToClient(
  clientId: string,
  endpoint: string,
  authToken: string,
  gatewayEnabled: boolean,
  homeDir = os.homedir(),
  gatewayReachable?: boolean
): { ok: boolean; client?: McpGatewayClientStatus; message?: string; error?: string } {
  const spec = HUB_CLIENT_SPECS.find((s) => s.id === clientId);
  if (!spec) {
    return { ok: false, error: `不支持的 CLI/IDE 客户端: ${clientId}` };
  }
  const filePath = resolveHubClientPath(spec, homeDir);
  const gatewayServer: ManagedMcpServer = {
    id: 'servicedeck-gateway',
    name: 'servicedeck',
    transport: 'http',
    enabled: true,
    url: endpoint,
    headers: {
      Authorization: `Bearer ${authToken}`,
    },
    updatedAt: Date.now(),
  };
  const syncRes = syncToHubClientPath(filePath, spec, [gatewayServer], []);
  if (!syncRes.ok) {
    return { ok: false, error: syncRes.error || '写入配置文件失败' };
  }
  const client = inspectGatewayClient(
    spec,
    endpoint,
    authToken,
    gatewayEnabled,
    homeDir,
    gatewayReachable
  );
  return {
    ok: true,
    client,
    message: `已将 ServiceDeck 统一网关注入 ${spec.name}（${filePath}）`,
  };
}

export function removeGatewayFromClient(
  clientId: string,
  endpoint: string,
  authToken: string,
  gatewayEnabled: boolean,
  homeDir = os.homedir(),
  gatewayReachable?: boolean
): { ok: boolean; client?: McpGatewayClientStatus; message?: string; error?: string } {
  const spec = HUB_CLIENT_SPECS.find((s) => s.id === clientId);
  if (!spec) {
    return { ok: false, error: `不支持的 CLI/IDE 客户端: ${clientId}` };
  }
  const filePath = resolveHubClientPath(spec, homeDir);
  if (fs.existsSync(filePath)) {
    const syncRes = syncToHubClientPath(filePath, spec, [], ['servicedeck']);
    if (!syncRes.ok) {
      return { ok: false, error: syncRes.error || '移除配置失败' };
    }
  }
  const client = inspectGatewayClient(
    spec,
    endpoint,
    authToken,
    gatewayEnabled,
    homeDir,
    gatewayReachable
  );
  return {
    ok: true,
    client,
    message: `已从 ${spec.name} 移除 servicedeck 网关入口`,
  };
}
