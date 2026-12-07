import type { McpOnlineSearchItem } from '../shared/types.js';

const ZH_QUERY_MAP: Array<[string, string]> = [
  ['数据库', 'sql database'],
  ['查表', 'sql mysql postgres'],
  ['缓存', 'redis'],
  ['浏览器', 'browser playwright'],
  ['抓包', 'chrome devtools'],
  ['文件', 'filesystem'],
  ['目录', 'filesystem'],
  ['容器', 'docker'],
  ['搜索', 'search'],
  ['联网', 'web search'],
  ['网页', 'fetch web'],
  ['文档', 'docs'],
  ['笔记', 'notion'],
  ['时间', 'time'],
  ['仓库', 'git github'],
  ['记忆', 'memory'],
];

export function normalizeOnlineMcpQuery(raw: string): string {
  let q = raw.trim();
  for (const [zh, en] of ZH_QUERY_MAP) {
    if (q.includes(zh)) {
      q = q.replaceAll(zh, ` ${en} `);
    }
  }
  return q.replace(/\s+/g, ' ').trim();
}

function shortServerKey(raw: string): string {
  const afterSlash = raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw;
  const cleaned = afterSlash
    .toLowerCase()
    .replace(/^mcp-server-/, '')
    .replace(/-mcp-server$/, '')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'mcp-server';
}

function parseOfficialRegistryItems(data: unknown): McpOnlineSearchItem[] {
  const root = data as { servers?: Array<{ server?: Record<string, unknown>; _meta?: Record<string, unknown> }> };
  if (!Array.isArray(root?.servers)) return [];

  const out: McpOnlineSearchItem[] = [];
  const seenKeys = new Set<string>();

  for (const entry of root.servers) {
    const srv = entry?.server;
    if (!srv || typeof srv !== 'object') continue;
    const rawName = typeof srv.name === 'string' ? srv.name.trim() : '';
    if (!rawName) continue;
    const description = typeof srv.description === 'string' ? srv.description.trim() : '';
    const version = typeof srv.version === 'string' ? srv.version.trim() : undefined;
    const repoUrl =
      srv.repository && typeof srv.repository === 'object'
        ? (srv.repository as Record<string, unknown>).url
        : undefined;
    const homepageUrl =
      (typeof srv.websiteUrl === 'string' && srv.websiteUrl.trim()) ||
      (typeof repoUrl === 'string' && repoUrl.trim()) ||
      undefined;

    const pubMeta =
      srv._meta && typeof srv._meta === 'object'
        ? ((srv._meta as Record<string, unknown>)['io.modelcontextprotocol.registry/publisher-provided'] as
            | Record<string, unknown>
            | undefined)
        : undefined;
    const title =
      (typeof srv.title === 'string' && srv.title.trim()) ||
      (typeof pubMeta?.title === 'string' && pubMeta.title.trim()) ||
      rawName;

    const packages = Array.isArray(srv.packages) ? (srv.packages as Array<Record<string, unknown>>) : [];
    const remotes = Array.isArray(srv.remotes) ? (srv.remotes as Array<Record<string, unknown>>) : [];

    // Prefer stdio package (npm / pypi / oci) when available; otherwise use streamable-http remote
    let built: McpOnlineSearchItem | null = null;
    const pkg =
      packages.find((p) => String(p.registryType || p.registry_type || '').toLowerCase() === 'npm') ||
      packages.find((p) => String(p.registryType || p.registry_type || '').toLowerCase() === 'pypi') ||
      packages.find((p) => String(p.registryType || p.registry_type || '').toLowerCase() === 'oci');

    if (pkg) {
      const regType = String(pkg.registryType || pkg.registry_type || '').toLowerCase();
      const ident = String(pkg.identifier || pkg.name || '').trim();
      if (ident) {
        let command = 'npx';
        let args: string[] = ['-y', ident];
        if (regType === 'pypi') {
          command = 'uvx';
          args = [ident];
        } else if (regType === 'oci') {
          command = 'docker';
          args = ['run', '-i', '--rm', ident];
        }
        const envVars = Array.isArray(pkg.environmentVariables)
          ? (pkg.environmentVariables as Array<Record<string, unknown>>)
          : [];
        const env: Record<string, string> = {};
        const requiredNames: string[] = [];
        for (const ev of envVars) {
          const evName = typeof ev?.name === 'string' ? ev.name.trim() : '';
          if (!evName) continue;
          env[evName] = typeof ev.default === 'string' ? ev.default : '';
          if (ev.isRequired) requiredNames.push(evName);
        }
        const hasEnv = Object.keys(env).length > 0;
        built = {
          id: `reg:${rawName}`,
          source: 'registry',
          name: shortServerKey(rawName),
          title,
          description: description || rawName,
          version,
          homepageUrl,
          transport: 'stdio',
          command,
          args,
          env: hasEnv ? env : undefined,
          requiresConfig: requiredNames.length > 0 || hasEnv,
          configHint:
            requiredNames.length > 0
              ? `需要配置环境变量: ${requiredNames.join(', ')}`
              : hasEnv
                ? '可按需填写下方环境变量后保存连接'
                : undefined,
        };
      }
    }

    if (!built && remotes.length > 0) {
      const rem =
        remotes.find((r) => String(r.type || '').includes('http')) ||
        remotes[0];
      const url = typeof rem?.url === 'string' ? rem.url.trim() : '';
      if (url && (url.startsWith('http://') || url.startsWith('https://'))) {
        const rawHeaders = Array.isArray(rem.headers)
          ? (rem.headers as Array<Record<string, unknown>>)
          : [];
        const headers: Record<string, string> = {};
        const reqHdrs: string[] = [];
        for (const h of rawHeaders) {
          const hn = typeof h?.name === 'string' ? h.name.trim() : '';
          if (!hn) continue;
          headers[hn] = typeof h.value === 'string' ? h.value : '';
          if (h.isRequired || hn.toLowerCase() === 'authorization') reqHdrs.push(hn);
        }
        const hasHeaders = Object.keys(headers).length > 0;
        built = {
          id: `reg:${rawName}`,
          source: 'registry',
          name: shortServerKey(rawName),
          title,
          description: description || rawName,
          version,
          homepageUrl,
          transport: 'http',
          url,
          headers: hasHeaders ? headers : undefined,
          requiresConfig: hasHeaders,
          configHint: hasHeaders
            ? `请填写远程 MCP 所需的请求头 (${reqHdrs.length > 0 ? reqHdrs.join(', ') : Object.keys(headers).join(', ')})`
            : undefined,
        };
      }
    }

    if (built) {
      const dedupKey = built.transport === 'http' ? `http:${built.url}` : `cmd:${built.command}:${(built.args || []).join(' ')}`;
      if (!seenKeys.has(dedupKey)) {
        seenKeys.add(dedupKey);
        out.push(built);
      }
    }
  }
  return out;
}

function parseNpmSearchItems(data: unknown): McpOnlineSearchItem[] {
  const root = data as { objects?: Array<{ package?: Record<string, unknown> }> };
  if (!Array.isArray(root?.objects)) return [];

  const out: McpOnlineSearchItem[] = [];
  for (const obj of root.objects) {
    const pkg = obj?.package;
    if (!pkg || typeof pkg !== 'object') continue;
    const pkgName = typeof pkg.name === 'string' ? pkg.name.trim() : '';
    if (!pkgName) continue;
    const desc = typeof pkg.description === 'string' ? pkg.description.trim() : '';
    const version = typeof pkg.version === 'string' ? pkg.version.trim() : undefined;
    const links =
      pkg.links && typeof pkg.links === 'object'
        ? (pkg.links as Record<string, unknown>)
        : {};
    const homepageUrl =
      (typeof links.repository === 'string' && links.repository) ||
      (typeof links.homepage === 'string' && links.homepage) ||
      (typeof links.npm === 'string' && links.npm) ||
      undefined;

    out.push({
      id: `npm:${pkgName}`,
      source: 'npm',
      name: shortServerKey(pkgName),
      title: pkgName,
      description: desc || pkgName,
      version,
      homepageUrl,
      transport: 'stdio',
      command: 'npx',
      args: ['-y', pkgName],
      requiresConfig: true,
      configHint: `来自 npm (${pkgName})：如该 MCP 需要数据库连接串或 API Key，请在保存前补充 args 或环境变量`,
    });
  }
  return out;
}

async function fetchJsonWithTimeout(url: string, timeoutMs = 8000): Promise<unknown> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      headers: {
        Accept: 'application/json',
        'User-Agent': 'ServiceDeck-MCP-Hub/1.0',
      },
      signal: ac.signal,
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    return await resp.json();
  } finally {
    clearTimeout(timer);
  }
}

export async function searchOnlineMcpServers(
  rawQuery: string,
  source: 'all' | 'registry' | 'npm' = 'all'
): Promise<{ query: string; items: McpOnlineSearchItem[]; warnings: string[] }> {
  const normalized = normalizeOnlineMcpQuery(rawQuery);
  if (!normalized) {
    return { query: '', items: [], warnings: [] };
  }

  const warnings: string[] = [];
  const tasks: Array<Promise<McpOnlineSearchItem[]>> = [];

  if (source === 'all' || source === 'registry') {
    const regUrl = `https://registry.modelcontextprotocol.io/v0.1/servers?search=${encodeURIComponent(
      normalized
    )}&limit=15&version=latest`;
    tasks.push(
      fetchJsonWithTimeout(regUrl, 8000)
        .then((data) => parseOfficialRegistryItems(data))
        .catch((err: unknown) => {
          warnings.push(`MCP 官方注册表查询失败: ${err instanceof Error ? err.message : String(err)}`);
          return [];
        })
    );
  }

  if (source === 'all' || source === 'npm') {
    const npmQuery = /\bmcp\b/i.test(normalized) ? normalized : `${normalized} mcp`;
    const npmUrl = `https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(
      npmQuery
    )}&size=15`;
    tasks.push(
      fetchJsonWithTimeout(npmUrl, 8000)
        .then((data) => parseNpmSearchItems(data))
        .catch((err: unknown) => {
          warnings.push(`npm 源查询失败: ${err instanceof Error ? err.message : String(err)}`);
          return [];
        })
    );
  }

  const batches = await Promise.all(tasks);
  const merged: McpOnlineSearchItem[] = [];
  const seen = new Set<string>();
  for (const batch of batches) {
    for (const item of batch) {
      const key =
        item.transport === 'http'
          ? `http:${item.url}`
          : `cmd:${item.command}:${(item.args || []).join(' ')}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(item);
    }
  }

  return {
    query: normalized,
    items: merged,
    warnings,
  };
}
