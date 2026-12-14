import fs from 'node:fs';
import path from 'node:path';
import { TextDecoder } from 'node:util';
import type {
  ServiceConfig,
  WorkspaceSearchMatch,
  WorkspaceSearchMode,
  WorkspaceSearchRequest,
  WorkspaceSearchResponse,
} from '../shared/types.js';
import { WorkspaceFileError } from './workspaceFiles.js';
import { resolveExistingWslDir } from './wsl.js';

const MAX_TEXT_FILE_BYTES = 1024 * 1024;
const MAX_ENDPOINT_FILE_BYTES = 512 * 1024;
const MAX_WALK_DEPTH = 24;
const MAX_SCANNED_FILES_CONTENT = 30000;
const MAX_SCANNED_FILES_NAMES = 100000;
const MAX_MATCHES_PER_FILE = 40;
const DEFAULT_MAX_RESULTS = 200;
const MAX_ALLOWED_RESULTS = 500;
const MAX_LINE_PREVIEW = 240;

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'target',
  'dist',
  'dist-server',
  'build',
  '.next',
  '.nuxt',
  '.gradle',
  '.idea',
  '.vscode',
  '__pycache__',
  '.venv',
  'venv',
  'release',
  'release-tauri',
  '.cache',
  'coverage',
  'out',
  '.mvn',
  'vendor',
  '.turbo',
]);

const SKIP_BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.icns',
  '.zip', '.gz', '.tar', '.tgz', '.7z', '.rar', '.jar', '.war', '.ear', '.class',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.o', '.a', '.lib', '.pdb',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.mp4', '.mp3', '.wav', '.avi', '.mov', '.mkv', '.webm', '.wasm', '.pyc', '.pyo',
  '.db', '.sqlite', '.sqlite3', '.map',
]);

const ENDPOINT_SOURCE_EXTS = new Set([
  '.java', '.kt', '.kts',
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.vue',
  '.py', '.go', '.rs', '.php', '.cs', '.rb',
]);

const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });
let gb18030Decoder: TextDecoder | null = null;
try {
  gb18030Decoder = new TextDecoder('gb18030');
} catch {
  gb18030Decoder = null;
}

interface CompiledMask {
  include: Array<{ regex: RegExp; matchPath: boolean }>;
  exclude: Array<{ regex: RegExp; matchPath: boolean }>;
}

interface SearchTarget {
  serviceId: string;
  serviceName: string;
  root: string;
}

function isPathWithin(root: string, candidate: string): boolean {
  const isWin = process.platform === 'win32';
  const r = isWin ? root.toLowerCase() : root;
  const c = isWin ? candidate.toLowerCase() : candidate;
  if (c === r) return true;
  const prefix = r.endsWith(path.sep) ? r : r + path.sep;
  return c.startsWith(prefix);
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function globToRegex(glob: string): RegExp {
  let out = '^';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        out += '.*';
        i++;
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else {
      out += escapeRegex(ch);
    }
  }
  out += '$';
  return new RegExp(out, 'i');
}

export function compileFileMask(rawMask?: string): CompiledMask | null {
  const trimmed = (rawMask || '').trim();
  if (!trimmed) return null;
  const tokens = trimmed
    .split(/[,;\s]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  if (tokens.length === 0) return null;
  const include: Array<{ regex: RegExp; matchPath: boolean }> = [];
  const exclude: Array<{ regex: RegExp; matchPath: boolean }> = [];
  for (const tok of tokens) {
    const isExclude = tok.startsWith('!');
    const pattern = (isExclude ? tok.slice(1) : tok).replace(/\\/g, '/').trim();
    if (!pattern) continue;
    const item = { regex: globToRegex(pattern), matchPath: pattern.includes('/') };
    if (isExclude) exclude.push(item);
    else include.push(item);
  }
  if (include.length === 0 && exclude.length === 0) return null;
  return { include, exclude };
}

function matchesFileMask(mask: CompiledMask | null, fileName: string, relPath: string): boolean {
  if (!mask) return true;
  for (const ex of mask.exclude) {
    if (ex.regex.test(ex.matchPath ? relPath : fileName)) return false;
  }
  if (mask.include.length === 0) return true;
  for (const inc of mask.include) {
    if (inc.regex.test(inc.matchPath ? relPath : fileName)) return true;
  }
  return false;
}

function readTextFileSafe(fullPath: string, maxBytes: number): string | null {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(fullPath);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size === 0 || stat.size > maxBytes) return null;
  let buf: Buffer;
  try {
    buf = fs.readFileSync(fullPath);
  } catch {
    return null;
  }
  const probeLen = Math.min(buf.length, 4096);
  for (let i = 0; i < probeLen; i++) {
    if (buf[i] === 0) return null;
  }
  try {
    return utf8FatalDecoder.decode(buf);
  } catch {
    return gb18030Decoder ? gb18030Decoder.decode(buf) : buf.toString('utf-8');
  }
}

function isWordChar(ch: string | undefined): boolean {
  if (!ch) return false;
  return /[A-Za-z0-9_]/.test(ch);
}

function buildLinePreview(
  rawLine: string,
  matchStart: number,
  matchLen: number
): { lineText: string; column: number } {
  const clean = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
  let leading = 0;
  while (leading < matchStart && leading < clean.length && (clean[leading] === ' ' || clean[leading] === '\t')) {
    leading++;
  }
  const trimmed = clean.slice(leading);
  const relStart = Math.max(0, matchStart - leading);
  if (trimmed.length <= MAX_LINE_PREVIEW) {
    return { lineText: trimmed, column: relStart + 1 };
  }
  const half = Math.floor((MAX_LINE_PREVIEW - Math.min(matchLen, 80)) / 2);
  let winStart = Math.max(0, relStart - half);
  let winEnd = Math.min(trimmed.length, winStart + MAX_LINE_PREVIEW);
  if (winEnd - winStart < MAX_LINE_PREVIEW) {
    winStart = Math.max(0, winEnd - MAX_LINE_PREVIEW);
  }
  const prefix = winStart > 0 ? '…' : '';
  const suffix = winEnd < trimmed.length ? '…' : '';
  const slice = trimmed.slice(winStart, winEnd);
  return {
    lineText: `${prefix}${slice}${suffix}`,
    column: relStart - winStart + prefix.length + 1,
  };
}

function walkWorkspaceFiles(
  root: string,
  includeIgnored: boolean,
  maxFiles: number,
  state: { scannedFiles: number; truncated: boolean },
  onFile: (fullPath: string, relPath: string, fileName: string, stat: fs.Stats) => boolean | void
): void {
  let canonicalRoot: string;
  try {
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) return;
    canonicalRoot = fs.realpathSync(root);
  } catch {
    return;
  }
  const visitedDirs = new Set<string>([
    process.platform === 'win32' ? canonicalRoot.toLowerCase() : canonicalRoot,
  ]);

  const stack: Array<{ dir: string; relPrefix: string; depth: number }> = [
    { dir: canonicalRoot, relPrefix: '', depth: 0 },
  ];

  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.depth > MAX_WALK_DEPTH) continue;
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    // Sort reverse so popping from stack visits alphabetically
    dirents.sort((a, b) => b.name.toLowerCase().localeCompare(a.name.toLowerCase()));

    for (const d of dirents) {
      if (!d.name) continue;
      if (state.scannedFiles >= maxFiles) {
        state.truncated = true;
        return;
      }
      const fullPath = path.join(current.dir, d.name);
      const isSym = d.isSymbolicLink();
      let resolvedPath = fullPath;
      if (isSym) {
        try {
          const real = fs.realpathSync(fullPath);
          if (!isPathWithin(canonicalRoot, real)) continue;
          resolvedPath = real;
        } catch {
          continue;
        }
      }
      let stat: fs.Stats;
      try {
        stat = fs.statSync(resolvedPath);
      } catch {
        continue;
      }
      const relPath = current.relPrefix ? `${current.relPrefix}/${d.name}` : d.name;
      if (stat.isDirectory()) {
        if (!includeIgnored && IGNORED_DIRS.has(d.name.toLowerCase())) continue;
        const key = process.platform === 'win32' ? resolvedPath.toLowerCase() : resolvedPath;
        if (visitedDirs.has(key)) continue;
        visitedDirs.add(key);
        stack.push({ dir: resolvedPath, relPrefix: relPath, depth: current.depth + 1 });
      } else if (stat.isFile()) {
        state.scannedFiles++;
        const keepGoing = onFile(resolvedPath, relPath, d.name, stat);
        if (keepGoing === false) return;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Endpoint Extraction & Smart Matching
// ---------------------------------------------------------------------------

interface ExtractedEndpoint {
  httpMethod: string;
  endpointPath: string;
  line: number;
  lineText: string;
  endpointKind: 'definition' | 'client';
  framework: string;
}

export function normalizeEndpointPath(raw: string): string {
  let s = raw.trim();
  if (!s) return '/';
  // Strip scheme + host
  s = s.replace(/^https?:\/\/[^/?#]+/i, '');
  // Strip query string and hash
  s = s.split(/[?#]/, 1)[0];
  // Convert JS template placeholders ${...} into {param}
  s = s.replace(/\$\{[^}]+\}/g, '{param}');
  // Collapse slashes
  s = s.replace(/\/{2,}/g, '/');
  if (!s.startsWith('/')) s = `/${s}`;
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s;
}

export function joinRoutePaths(prefix: string, sub: string): string {
  const p = prefix.trim();
  const s = sub.trim();
  if (!p && !s) return '/';
  if (!p) return normalizeEndpointPath(s);
  if (!s || s === '/') return normalizeEndpointPath(p);
  const pClean = p.replace(/\/+$/, '');
  const sClean = s.replace(/^\/+/, '');
  return normalizeEndpointPath(`${pClean}/${sClean}`);
}

function isParamSegment(seg: string): boolean {
  if (!seg) return false;
  if ((seg.startsWith('{') && seg.endsWith('}')) || (seg.startsWith('<') && seg.endsWith('>'))) {
    return true;
  }
  if (seg.startsWith(':') && seg.length > 1) return true;
  if (seg === '*' || seg === '**') return true;
  return false;
}

function segmentsMatch(patternSegs: string[], querySegs: string[]): boolean {
  if (patternSegs.length !== querySegs.length) return false;
  for (let i = 0; i < patternSegs.length; i++) {
    const p = patternSegs[i].toLowerCase();
    const q = querySegs[i].toLowerCase();
    if (p === q) continue;
    if (isParamSegment(patternSegs[i]) || isParamSegment(querySegs[i])) continue;
    return false;
  }
  return true;
}

function extractSpringPathsFromArgs(argsText: string): string[] {
  const trimmed = argsText.trim();
  if (!trimmed) return [''];
  // Check explicit value = / path = attributes first
  const attrMatch = trimmed.match(/(?:value|path)\s*=\s*(\{[^}]*\}|"[^"]*")/);
  if (attrMatch) {
    const raw = attrMatch[1];
    const items = [...raw.matchAll(/"([^"]*)"/g)].map((m) => m[1]);
    return items.length > 0 ? items : [''];
  }
  // If args start directly with string or array of strings (not another named attr like produces = ...)
  if (trimmed.startsWith('"') || trimmed.startsWith('{')) {
    const firstArg = trimmed.startsWith('{')
      ? trimmed.slice(0, Math.max(trimmed.indexOf('}') + 1, 1))
      : trimmed.match(/^"[^"]*"/)?.[0] || '';
    const items = [...firstArg.matchAll(/"([^"]*)"/g)].map((m) => m[1]);
    return items.length > 0 ? items : [''];
  }
  return [''];
}

function extractSpringRequestMethod(argsText: string): string {
  const methods = [...argsText.matchAll(/RequestMethod\.(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)/g)].map(
    (m) => m[1]
  );
  if (methods.length === 1) return methods[0];
  if (methods.length > 1) return methods.join('|');
  return 'ANY';
}

function collectBalancedCall(lines: string[], startIdx: number, maxLines = 6): string {
  let buf = lines[startIdx];
  let depth = 0;
  let seenOpen = false;
  for (let i = startIdx; i < Math.min(lines.length, startIdx + maxLines); i++) {
    const chunk = i === startIdx ? buf : lines[i];
    if (i > startIdx) buf += ' ' + chunk.trim();
    for (const ch of chunk) {
      if (ch === '(') {
        depth++;
        seenOpen = true;
      } else if (ch === ')') {
        depth--;
      }
    }
    if (seenOpen && depth <= 0) break;
  }
  return buf;
}

function extractJavaKotlinEndpoints(content: string): ExtractedEndpoint[] {
  const lines = content.split('\n');
  const results: ExtractedEndpoint[] = [];
  let braceDepth = 0;
  let classPrefixes: string[] = [''];
  let pendingClassPrefixes: string[] | null = null;
  let pendingJaxRsMethod: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i].replace(/\r$/, '');
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) {
      continue;
    }

    // Track JAX-RS HTTP method annotations
    const jaxMethod = trimmed.match(/^@(GET|POST|PUT|DELETE|PATCH)\b/);
    if (jaxMethod) {
      pendingJaxRsMethod = jaxMethod[1];
    }

    // Spring Mapping annotations & FeignClient & JAX-RS @Path
    const mapMatch = trimmed.match(
      /^@(RequestMapping|GetMapping|PostMapping|PutMapping|DeleteMapping|PatchMapping|Path|FeignClient)\b/
    );
    if (mapMatch) {
      const anno = mapMatch[1];
      const fullCall = trimmed.includes('(') ? collectBalancedCall(lines, i, 6) : trimmed;
      const openIdx = fullCall.indexOf('(');
      const closeIdx = fullCall.lastIndexOf(')');
      const args = openIdx !== -1 && closeIdx > openIdx ? fullCall.slice(openIdx + 1, closeIdx) : '';

      if (anno === 'FeignClient') {
        const pathAttr = args.match(/path\s*=\s*"([^"]*)"/);
        if (pathAttr) {
          pendingClassPrefixes = [pathAttr[1]];
        }
      } else if (braceDepth === 0) {
        if (anno === 'RequestMapping' || anno === 'Path') {
          pendingClassPrefixes = extractSpringPathsFromArgs(args);
        }
      } else {
        const subPaths = extractSpringPathsFromArgs(args);
        let httpMethod = 'ANY';
        let framework = 'Spring';
        if (anno === 'GetMapping') httpMethod = 'GET';
        else if (anno === 'PostMapping') httpMethod = 'POST';
        else if (anno === 'PutMapping') httpMethod = 'PUT';
        else if (anno === 'DeleteMapping') httpMethod = 'DELETE';
        else if (anno === 'PatchMapping') httpMethod = 'PATCH';
        else if (anno === 'RequestMapping') httpMethod = extractSpringRequestMethod(args);
        else if (anno === 'Path') {
          httpMethod = pendingJaxRsMethod || 'ANY';
          framework = 'JAX-RS';
          pendingJaxRsMethod = null;
        }
        const prefixes = classPrefixes.length > 0 ? classPrefixes : [''];
        for (const pref of prefixes) {
          for (const sub of subPaths) {
            results.push({
              httpMethod,
              endpointPath: joinRoutePaths(pref, sub),
              line: i + 1,
              lineText: trimmed.slice(0, MAX_LINE_PREVIEW),
              endpointKind: 'definition',
              framework,
            });
          }
        }
      }
    }

    // Update brace depth and bind classPrefixes when class opens
    const prevDepth = braceDepth;
    for (const ch of rawLine) {
      if (ch === '{') braceDepth++;
      else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    }
    if (prevDepth === 0 && braceDepth > 0) {
      if (pendingClassPrefixes) {
        classPrefixes = pendingClassPrefixes;
        pendingClassPrefixes = null;
      } else {
        classPrefixes = [''];
      }
    } else if (braceDepth === 0 && prevDepth > 0) {
      classPrefixes = [''];
    }
  }
  return results;
}

function extractJsTsEndpoints(content: string): ExtractedEndpoint[] {
  const lines = content.split('\n');
  const results: ExtractedEndpoint[] = [];
  let braceDepth = 0;
  let nestPrefix = '';
  let pendingNestPrefix: string | null = null;

  const clientReceivers = /^(axios|http|https|request|req|client|apiClient|httpClient|\$http|\$axios|ky|got|umi|fetchClient)$/i;
  const serverReceivers = /^(app|router|server|fastify|koa|hono|express|r|api|routes|v1|v2|subRouter)$/i;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i].replace(/\r$/, '');
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) {
      continue;
    }

    // NestJS @Controller('prefix')
    const ctrlMatch = trimmed.match(/^@Controller\s*\(\s*(?:['"`]([^'"`]*)['"`])?/);
    if (ctrlMatch && braceDepth === 0) {
      pendingNestPrefix = ctrlMatch[1] || '';
    }

    // NestJS @Get / @Post / @Put / @Delete / @Patch / @All
    const nestMethodMatch = trimmed.match(
      /^@(Get|Post|Put|Delete|Patch|All)\s*\(\s*(?:['"`]([^'"`]*)['"`])?\s*\)/
    );
    if (nestMethodMatch && braceDepth > 0) {
      const m = nestMethodMatch[1].toUpperCase();
      const sub = nestMethodMatch[2] || '';
      results.push({
        httpMethod: m === 'ALL' ? 'ANY' : m,
        endpointPath: joinRoutePaths(nestPrefix, sub),
        line: i + 1,
        lineText: trimmed.slice(0, MAX_LINE_PREVIEW),
        endpointKind: 'definition',
        framework: 'NestJS',
      });
    }

    // Express / Router / Fastify / Hono / Axios calls: obj.get('/path', ...)
    const callRegex =
      /\b([A-Za-z_$][\w$]*)\.(get|post|put|delete|patch|all|use|route|request)\s*(?:<[^>]*>)?\s*\(\s*(['"`])((?:\/|https?:\/\/)[^'"`\s]+)\3/gi;
    let cm: RegExpExecArray | null;
    while ((cm = callRegex.exec(rawLine)) !== null) {
      const receiver = cm[1];
      const verbRaw = cm[2].toLowerCase();
      const rawPath = cm[4];
      const isClient =
        clientReceivers.test(receiver) ||
        (/client|http|axios|request/i.test(receiver) && !serverReceivers.test(receiver));
      let method = verbRaw.toUpperCase();
      if (verbRaw === 'all') method = 'ANY';
      else if (verbRaw === 'request') method = 'ANY';
      else if (verbRaw === 'route') method = 'ANY';
      else if (verbRaw === 'use') {
        if (isClient) continue;
        method = 'USE';
      }
      results.push({
        httpMethod: method,
        endpointPath: normalizeEndpointPath(rawPath),
        line: i + 1,
        lineText: trimmed.slice(0, MAX_LINE_PREVIEW),
        endpointKind: isClient ? 'client' : 'definition',
        framework: isClient ? 'HTTP Client' : 'Express/Router',
      });
    }

    // fetch('/api/...')
    const fetchMatch = rawLine.match(/\bfetch\s*\(\s*(['"`])((?:\/|https?:\/\/)[^'"`\s]+)\1/);
    if (fetchMatch) {
      const methodHint = rawLine.match(/method\s*:\s*['"`](GET|POST|PUT|DELETE|PATCH)['"`]/i);
      results.push({
        httpMethod: methodHint ? methodHint[1].toUpperCase() : 'GET',
        endpointPath: normalizeEndpointPath(fetchMatch[2]),
        line: i + 1,
        lineText: trimmed.slice(0, MAX_LINE_PREVIEW),
        endpointKind: 'client',
        framework: 'Fetch',
      });
    }

    // Object literal config: url: '/api/...' (common in axios/request wrappers)
    const urlProp = rawLine.match(/\burl\s*:\s*(['"`])(\/[^'"`\s]+)\1/);
    if (urlProp) {
      const methodHint = rawLine.match(/\bmethod\s*:\s*['"`](GET|POST|PUT|DELETE|PATCH)['"`]/i);
      results.push({
        httpMethod: methodHint ? methodHint[1].toUpperCase() : 'ANY',
        endpointPath: normalizeEndpointPath(urlProp[2]),
        line: i + 1,
        lineText: trimmed.slice(0, MAX_LINE_PREVIEW),
        endpointKind: 'client',
        framework: 'HTTP Client',
      });
    }

    const prevDepth = braceDepth;
    for (const ch of rawLine) {
      if (ch === '{') braceDepth++;
      else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    }
    if (prevDepth === 0 && braceDepth > 0) {
      if (pendingNestPrefix !== null) {
        nestPrefix = pendingNestPrefix;
        pendingNestPrefix = null;
      } else {
        nestPrefix = '';
      }
    } else if (braceDepth === 0 && prevDepth > 0) {
      nestPrefix = '';
    }
  }
  return results;
}

function extractPythonEndpoints(content: string): ExtractedEndpoint[] {
  const lines = content.split('\n');
  const results: ExtractedEndpoint[] = [];
  let filePrefix = '';

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].replace(/\r$/, '').trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const routerDef = trimmed.match(/(?:APIRouter|Blueprint)\s*\([^)]*(?:prefix|url_prefix)\s*=\s*['"]([^'"]+)['"]/);
    if (routerDef) {
      filePrefix = routerDef[1];
    }

    const dec = trimmed.match(/^@\w+\.(get|post|put|delete|patch|route)\s*\(\s*['"]([^'"]+)['"]/i);
    if (dec) {
      const verb = dec[1].toLowerCase();
      let method = verb === 'route' ? 'ANY' : verb.toUpperCase();
      if (verb === 'route') {
        const ms = [...trimmed.matchAll(/['"](GET|POST|PUT|DELETE|PATCH)['"]/gi)].map((m) =>
          m[1].toUpperCase()
        );
        if (ms.length > 0) method = ms.join('|');
      }
      results.push({
        httpMethod: method,
        endpointPath: joinRoutePaths(filePrefix, dec[2]),
        line: i + 1,
        lineText: trimmed.slice(0, MAX_LINE_PREVIEW),
        endpointKind: 'definition',
        framework: 'FastAPI/Flask',
      });
    }

    const djangoPath = trimmed.match(/\b(?:path|re_path)\s*\(\s*r?['"]([^'"]+)['"]/);
    if (djangoPath && djangoPath[1].includes('/')) {
      results.push({
        httpMethod: 'ANY',
        endpointPath: normalizeEndpointPath(djangoPath[1]),
        line: i + 1,
        lineText: trimmed.slice(0, MAX_LINE_PREVIEW),
        endpointKind: 'definition',
        framework: 'Django',
      });
    }
  }
  return results;
}

function extractGoEndpoints(content: string): ExtractedEndpoint[] {
  const lines = content.split('\n');
  const results: ExtractedEndpoint[] = [];
  const groups = new Map<string, string>();

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].replace(/\r$/, '').trim();
    if (!trimmed || trimmed.startsWith('//')) continue;

    const grp = trimmed.match(/^(\w+)\s*:?=\s*(\w+)\.Group\(\s*"([^"]+)"/);
    if (grp) {
      const parentPrefix = groups.get(grp[2]) || '';
      groups.set(grp[1], joinRoutePaths(parentPrefix, grp[3]));
    }

    const route = trimmed.match(/\b(\w+)\.(GET|POST|PUT|DELETE|PATCH|Any|Handle)\s*\(\s*"([^"]+)"/);
    if (route) {
      const pref = groups.get(route[1]) || '';
      const method = route[2] === 'Any' || route[2] === 'Handle' ? 'ANY' : route[2].toUpperCase();
      results.push({
        httpMethod: method,
        endpointPath: joinRoutePaths(pref, route[3]),
        line: i + 1,
        lineText: trimmed.slice(0, MAX_LINE_PREVIEW),
        endpointKind: 'definition',
        framework: 'Go/Gin',
      });
    }

    const stdHttp = trimmed.match(/\bHandleFunc\s*\(\s*"([^"]+)"/);
    if (stdHttp) {
      results.push({
        httpMethod: 'ANY',
        endpointPath: normalizeEndpointPath(stdHttp[1]),
        line: i + 1,
        lineText: trimmed.slice(0, MAX_LINE_PREVIEW),
        endpointKind: 'definition',
        framework: 'Go/net/http',
      });
    }
  }
  return results;
}

function extractRustEndpoints(content: string): ExtractedEndpoint[] {
  const lines = content.split('\n');
  const results: ExtractedEndpoint[] = [];

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].replace(/\r$/, '').trim();
    if (!trimmed || trimmed.startsWith('//')) continue;

    // Actix / Rocket attribute macros
    const attr = trimmed.match(/^#\[(get|post|put|delete|patch)\s*\(\s*"([^"]+)"/i);
    if (attr) {
      results.push({
        httpMethod: attr[1].toUpperCase(),
        endpointPath: normalizeEndpointPath(attr[2]),
        line: i + 1,
        lineText: trimmed.slice(0, MAX_LINE_PREVIEW),
        endpointKind: 'definition',
        framework: 'Actix/Rocket',
      });
      continue;
    }

    // Axum .route("/api/...", get(...).post(...)) (single or multi-line)
    if (trimmed.includes('.route(')) {
      const call = collectBalancedCall(lines, i, 5);
      const pathMatch = call.match(/\.route\(\s*"([^"]+)"/);
      if (pathMatch) {
        const methods = [...call.matchAll(/\b(get|post|put|delete|patch)\s*\(/g)].map((m) =>
          m[1].toUpperCase()
        );
        const uniqueMethods = [...new Set(methods)];
        const epPath = normalizeEndpointPath(pathMatch[1]);
        if (uniqueMethods.length === 0) {
          results.push({
            httpMethod: 'ANY',
            endpointPath: epPath,
            line: i + 1,
            lineText: trimmed.slice(0, MAX_LINE_PREVIEW),
            endpointKind: 'definition',
            framework: 'Axum',
          });
        } else {
          for (const m of uniqueMethods) {
            results.push({
              httpMethod: m,
              endpointPath: epPath,
              line: i + 1,
              lineText: trimmed.slice(0, MAX_LINE_PREVIEW),
              endpointKind: 'definition',
              framework: 'Axum',
            });
          }
        }
      }
    }
  }
  return results;
}

function extractGenericEndpoints(content: string): ExtractedEndpoint[] {
  const lines = content.split('\n');
  const results: ExtractedEndpoint[] = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].replace(/\r$/, '').trim();
    if (!trimmed) continue;
    // ASP.NET / PHP / Ruby route attributes
    const m = trimmed.match(
      /(?:\[(?:Http(Get|Post|Put|Delete|Patch)|Route)\s*\(\s*"([^"]+)"|Route::(get|post|put|delete|patch)\s*\(\s*['"]([^'"]+)['"])/i
    );
    if (m) {
      const method = (m[1] || m[3] || 'ANY').toUpperCase();
      const rawPath = m[2] || m[4] || '';
      if (rawPath) {
        results.push({
          httpMethod: method,
          endpointPath: normalizeEndpointPath(rawPath),
          line: i + 1,
          lineText: trimmed.slice(0, MAX_LINE_PREVIEW),
          endpointKind: 'definition',
          framework: 'Web Route',
        });
      }
    }
  }
  return results;
}

export function extractEndpointsFromSource(fileName: string, content: string): ExtractedEndpoint[] {
  const ext = path.extname(fileName).toLowerCase();
  if (ext === '.java' || ext === '.kt' || ext === '.kts') {
    return extractJavaKotlinEndpoints(content);
  }
  if (['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.vue'].includes(ext)) {
    return extractJsTsEndpoints(content);
  }
  if (ext === '.py') return extractPythonEndpoints(content);
  if (ext === '.go') return extractGoEndpoints(content);
  if (ext === '.rs') return extractRustEndpoints(content);
  return extractGenericEndpoints(content);
}

function scoreEndpointMatch(
  ep: ExtractedEndpoint,
  fileName: string,
  relPath: string,
  queryRaw: string,
  methodFilter?: string
): number | null {
  const cleanedFilter = (methodFilter || '').trim().toUpperCase();
  let query = queryRaw.trim();
  let inferredMethod = '';

  const verbPrefix = query.match(/^(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\s+(.+)$/i);
  if (verbPrefix) {
    inferredMethod = verbPrefix[1].toUpperCase();
    query = verbPrefix[2].trim();
  }

  const requiredMethod = cleanedFilter && cleanedFilter !== 'ALL' ? cleanedFilter : inferredMethod;
  if (requiredMethod) {
    const epMethods = ep.httpMethod.split('|');
    if (!epMethods.includes(requiredMethod) && ep.httpMethod !== 'ANY') {
      return null;
    }
  }

  const kindBonus = ep.endpointKind === 'definition' ? 4 : 0;
  const methodBonus =
    requiredMethod && ep.httpMethod.split('|').includes(requiredMethod) ? 5 : 0;

  if (!query) {
    return 50 + kindBonus + methodBonus;
  }

  const normQuery = normalizeEndpointPath(query).toLowerCase();
  const epLower = ep.endpointPath.toLowerCase();

  // 1. Exact path match
  if (epLower === normQuery) {
    return 100 + kindBonus + methodBonus;
  }

  // 2. Parameterized segment matching (e.g. /api/orders/12345 matches /api/orders/{id})
  const querySegs = normQuery.split('/').filter(Boolean);
  const epSegs = epLower.split('/').filter(Boolean);
  if (querySegs.length > 0 && epSegs.length > 0) {
    if (segmentsMatch(epSegs, querySegs)) {
      return 96 + kindBonus + methodBonus;
    }
    // Candidate is suffix of query (query includes gateway/context prefix)
    if (querySegs.length > epSegs.length) {
      const tail = querySegs.slice(querySegs.length - epSegs.length);
      if (segmentsMatch(epSegs, tail)) {
        return 90 + kindBonus + methodBonus;
      }
    }
    // Query is contiguous sub-sequence / suffix of candidate
    if (epSegs.length > querySegs.length) {
      for (let start = epSegs.length - querySegs.length; start >= 0; start--) {
        if (segmentsMatch(epSegs.slice(start, start + querySegs.length), querySegs)) {
          return (start === epSegs.length - querySegs.length ? 88 : 84) + kindBonus + methodBonus;
        }
      }
    }
  }

  // 3. Direct substring match on endpointPath
  const rawQueryLower = query.replace(/^https?:\/\/[^/?#]+/i, '').split(/[?#]/, 1)[0].toLowerCase();
  if (rawQueryLower && epLower.includes(rawQueryLower)) {
    const bonus = epLower.endsWith(rawQueryLower) ? 6 : epLower.startsWith(rawQueryLower) ? 4 : 0;
    return 76 + bonus + kindBonus + methodBonus;
  }

  // 4. Multi-token keyword match across path + filename + lineText
  const tokens = query
    .toLowerCase()
    .split(/[\s/]+/)
    .filter(Boolean);
  if (tokens.length > 0) {
    const haystack = `${epLower} ${fileName.toLowerCase()} ${relPath.toLowerCase()} ${ep.lineText.toLowerCase()}`;
    if (tokens.every((t) => haystack.includes(t))) {
      const allInPath = tokens.every((t) => epLower.includes(t));
      return (allInPath ? 70 : 58) + kindBonus + methodBonus;
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// File Name Fuzzy / Quick Locate Scoring
// ---------------------------------------------------------------------------

function fuzzySubsequenceScore(needle: string, haystack: string): number | null {
  if (!needle) return 0;
  let ni = 0;
  let consecutive = 0;
  let maxConsecutive = 0;
  let boundaryHits = 0;
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi++) {
    if (haystack[hi].toLowerCase() === needle[ni].toLowerCase()) {
      consecutive++;
      if (consecutive > maxConsecutive) maxConsecutive = consecutive;
      if (
        hi === 0 ||
        haystack[hi - 1] === '/' ||
        haystack[hi - 1] === '-' ||
        haystack[hi - 1] === '_' ||
        haystack[hi - 1] === '.' ||
        (haystack[hi] >= 'A' && haystack[hi] <= 'Z')
      ) {
        boundaryHits++;
      }
      ni++;
    } else {
      consecutive = 0;
    }
  }
  if (ni < needle.length) return null;
  return Math.min(20, maxConsecutive * 2 + boundaryHits * 2);
}

export function scoreFileMatch(fileName: string, relPath: string, queryRaw: string): number | null {
  const q = queryRaw.trim().replace(/\\/g, '/');
  if (!q) {
    const isRoot = !relPath.includes('/');
    return isRoot ? 60 : 50;
  }
  const qLower = q.toLowerCase();
  const nameLower = fileName.toLowerCase();
  const pathLower = relPath.toLowerCase();

  if (nameLower === qLower) return 100;
  if (nameLower.startsWith(qLower)) return 92;
  if (nameLower.includes(qLower)) return 82;

  const fuzzyName = fuzzySubsequenceScore(q, fileName);
  if (fuzzyName !== null) return 70 + Math.min(10, Math.floor(fuzzyName / 2));

  if (pathLower.includes(qLower)) return 68;

  const tokens = qLower.split(/\s+/).filter(Boolean);
  if (tokens.length > 1 && tokens.every((t) => pathLower.includes(t))) {
    return 62;
  }

  const fuzzyPath = fuzzySubsequenceScore(q, relPath);
  if (fuzzyPath !== null) return 52 + Math.min(8, Math.floor(fuzzyPath / 3));

  return null;
}

// ---------------------------------------------------------------------------
// Public Search Execution
// ---------------------------------------------------------------------------

export function searchWorkspaceTargets(
  targets: SearchTarget[],
  req: WorkspaceSearchRequest
): WorkspaceSearchResponse {
  const startedAt = Date.now();
  const mode: WorkspaceSearchMode =
    req.mode === 'endpoints' || req.mode === 'files' ? req.mode : 'text';
  const query = typeof req.query === 'string' ? req.query : '';
  const caseSensitive = Boolean(req.caseSensitive);
  const wholeWord = Boolean(req.wholeWord);
  const useRegex = Boolean(req.regex);
  const includeIgnored = Boolean(req.includeIgnored);
  const maxResults = Math.max(
    1,
    Math.min(MAX_ALLOWED_RESULTS, Number(req.maxResults) || DEFAULT_MAX_RESULTS)
  );
  const mask = compileFileMask(req.fileMask);

  // Compile text regex upfront to fail fast on invalid regex
  let textRegex: RegExp | null = null;
  if (mode === 'text') {
    if (!query.trim()) {
      return {
        mode,
        query,
        matches: [],
        truncated: false,
        scannedFiles: 0,
        scannedServices: targets.length,
        durationMs: Date.now() - startedAt,
      };
    }
    try {
      const source = useRegex ? query : escapeRegex(query);
      textRegex = new RegExp(source, caseSensitive ? 'g' : 'gi');
    } catch (err: unknown) {
      throw new WorkspaceFileError(
        400,
        `正则表达式语法错误: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  const state = { scannedFiles: 0, truncated: false };
  const matches: WorkspaceSearchMatch[] = [];
  let scannedServices = 0;

  if (mode === 'text' && textRegex) {
    for (const target of targets) {
      if (matches.length >= maxResults) {
        state.truncated = true;
        break;
      }
      scannedServices++;
      walkWorkspaceFiles(
        target.root,
        includeIgnored,
        MAX_SCANNED_FILES_CONTENT,
        state,
        (fullPath, relPath, fileName) => {
          if (matches.length >= maxResults) {
            state.truncated = true;
            return false;
          }
          const ext = path.extname(fileName).toLowerCase();
          if (SKIP_BINARY_EXTS.has(ext)) return true;
          if (!matchesFileMask(mask, fileName, relPath)) return true;

          const content = readTextFileSafe(fullPath, MAX_TEXT_FILE_BYTES);
          if (!content) return true;

          const lines = content.split('\n');
          let fileHits = 0;
          for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
            const rawLine = lines[lineIdx];
            textRegex!.lastIndex = 0;
            let m: RegExpExecArray | null;
            while ((m = textRegex!.exec(rawLine)) !== null) {
              const matchedText = m[0];
              if (matchedText.length === 0) {
                textRegex!.lastIndex++;
                if (textRegex!.lastIndex > rawLine.length) break;
                continue;
              }
              const start = m.index;
              const end = start + matchedText.length;
              if (wholeWord) {
                const before = start > 0 ? rawLine[start - 1] : undefined;
                const after = end < rawLine.length ? rawLine[end] : undefined;
                if (isWordChar(before) || isWordChar(after)) continue;
              }
              const preview = buildLinePreview(rawLine, start, matchedText.length);
              matches.push({
                serviceId: target.serviceId,
                serviceName: target.serviceName,
                path: relPath,
                fileName,
                line: lineIdx + 1,
                column: preview.column,
                matchLength: matchedText.length,
                lineText: preview.lineText,
              });
              fileHits++;
              if (matches.length >= maxResults) {
                state.truncated = true;
                return false;
              }
              if (fileHits >= MAX_MATCHES_PER_FILE) break;
            }
            if (fileHits >= MAX_MATCHES_PER_FILE) break;
          }
          return true;
        }
      );
    }
  } else if (mode === 'endpoints') {
    const seen = new Set<string>();
    const scored: WorkspaceSearchMatch[] = [];
    for (const target of targets) {
      scannedServices++;
      walkWorkspaceFiles(
        target.root,
        includeIgnored,
        MAX_SCANNED_FILES_CONTENT,
        state,
        (fullPath, relPath, fileName) => {
          const ext = path.extname(fileName).toLowerCase();
          if (!ENDPOINT_SOURCE_EXTS.has(ext)) return true;
          if (!matchesFileMask(mask, fileName, relPath)) return true;

          const content = readTextFileSafe(fullPath, MAX_ENDPOINT_FILE_BYTES);
          if (!content) return true;

          const eps = extractEndpointsFromSource(fileName, content);
          for (const ep of eps) {
            const score = scoreEndpointMatch(ep, fileName, relPath, query, req.httpMethod);
            if (score === null) continue;
            const dedupKey = `${target.serviceId}|${relPath}|${ep.line}|${ep.httpMethod}|${ep.endpointPath}`;
            if (seen.has(dedupKey)) continue;
            seen.add(dedupKey);
            scored.push({
              serviceId: target.serviceId,
              serviceName: target.serviceName,
              path: relPath,
              fileName,
              line: ep.line,
              lineText: ep.lineText,
              httpMethod: ep.httpMethod,
              endpointPath: ep.endpointPath,
              endpointKind: ep.endpointKind,
              framework: ep.framework,
              score,
            });
          }
          return true;
        }
      );
    }
    scored.sort((a, b) => {
      const sDiff = (b.score || 0) - (a.score || 0);
      if (sDiff !== 0) return sDiff;
      return (a.endpointPath || '').localeCompare(b.endpointPath || '');
    });
    if (scored.length > maxResults) {
      state.truncated = true;
      matches.push(...scored.slice(0, maxResults));
    } else {
      matches.push(...scored);
    }
  } else {
    // mode === 'files'
    const scored: WorkspaceSearchMatch[] = [];
    for (const target of targets) {
      scannedServices++;
      walkWorkspaceFiles(
        target.root,
        includeIgnored,
        MAX_SCANNED_FILES_NAMES,
        state,
        (_fullPath, relPath, fileName, stat) => {
          if (!matchesFileMask(mask, fileName, relPath)) return true;
          const score = scoreFileMatch(fileName, relPath, query);
          if (score === null) return true;
          scored.push({
            serviceId: target.serviceId,
            serviceName: target.serviceName,
            path: relPath,
            fileName,
            size: stat.size,
            mtimeMs: Math.round(stat.mtimeMs),
            score,
          });
          return true;
        }
      );
    }
    scored.sort((a, b) => {
      const sDiff = (b.score || 0) - (a.score || 0);
      if (sDiff !== 0) return sDiff;
      const lenDiff = a.path.length - b.path.length;
      if (lenDiff !== 0) return lenDiff;
      return a.path.toLowerCase().localeCompare(b.path.toLowerCase());
    });
    if (scored.length > maxResults) {
      state.truncated = true;
      matches.push(...scored.slice(0, maxResults));
    } else {
      matches.push(...scored);
    }
  }

  return {
    mode,
    query,
    matches,
    truncated: state.truncated,
    scannedFiles: state.scannedFiles,
    scannedServices,
    durationMs: Date.now() - startedAt,
  };
}

export async function searchConfiguredServices(
  services: ServiceConfig[],
  req: WorkspaceSearchRequest
): Promise<WorkspaceSearchResponse> {
  const filterSet =
    Array.isArray(req.serviceIds) && req.serviceIds.length > 0 ? new Set(req.serviceIds) : null;
  const selected = filterSet ? services.filter((s) => filterSet.has(s.id)) : services;
  const targets: SearchTarget[] = [];
  for (const svc of selected) {
    let root = svc.cwd;
    if (svc.wslDistro) {
      const resolved = await resolveExistingWslDir(svc.wslDistro, svc.cwd);
      if (!resolved) continue;
      root = resolved;
    }
    targets.push({
      serviceId: svc.id,
      serviceName: svc.name,
      root,
    });
  }
  return searchWorkspaceTargets(targets, req);
}
