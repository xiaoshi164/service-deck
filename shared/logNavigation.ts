import type { LogEntry, WorkspaceSearchMatch } from './types.js';

export interface LogSourceRef {
  /** Start character offset in plain text (inclusive) */
  start: number;
  /** End character offset in plain text (exclusive) */
  end: number;
  /** Exact clickable text slice in plain text */
  displayText: string;
  /** Raw file path or filename extracted from log */
  rawPath: string;
  /** File basename (e.g. OrderController.java, App.tsx) */
  fileName: string;
  /** Optional package/directory suffix hint (e.g. com/acme/order/OrderController.java) */
  pathHint?: string;
  /** 1-based line number */
  line: number;
  /** Optional 1-based column number */
  column?: number;
}

const KNOWN_CODE_EXTENSIONS = new Set([
  'java',
  'kt',
  'kts',
  'groovy',
  'scala',
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'vue',
  'svelte',
  'py',
  'pyw',
  'rs',
  'go',
  'rb',
  'php',
  'cs',
  'cpp',
  'cc',
  'cxx',
  'c',
  'h',
  'hpp',
  'yml',
  'yaml',
  'json',
  'toml',
  'xml',
  'properties',
  'sql',
  'css',
  'scss',
  'less',
  'html',
  'htm',
  'sh',
  'bash',
  'gradle',
  'md',
]);

// Bare filename (without directory prefix) only matches unambiguous source extensions
const BARE_FILENAME_EXTENSIONS = new Set([
  'java',
  'kt',
  'kts',
  'groovy',
  'scala',
  'ts',
  'tsx',
  'jsx',
  'mjs',
  'cjs',
  'vue',
  'svelte',
  'py',
  'rs',
  'go',
  'rb',
  'php',
  'cs',
  'cpp',
  'hpp',
]);

const SKIP_JAVA_PACKAGE_PREFIXES = [
  'java.',
  'javax.',
  'jakarta.',
  'sun.',
  'jdk.',
  'com.sun.',
  'org.springframework.',
  'org.apache.catalina.',
  'org.apache.coyote.',
  'org.apache.tomcat.',
  'org.gradle.',
  'io.netty.',
  'reactor.core.',
  'reactor.netty.',
  'org.junit.',
  'org.hibernate.',
  'com.mysql.',
  'org.postgresql.',
  'org.slf4j.',
  'ch.qos.logback.',
  'com.fasterxml.jackson.',
];

const IGNORED_PATH_SEGMENTS = [
  '/node_modules/',
  '/.gradle/',
  '/.m2/',
  '/site-packages/',
  '/dist-packages/',
  'node:internal/',
];

const URL_RANGE_RE = /(?:(?:https?|webpack(?:-internal)?):\/\/|node:)[^\s"'<>)\]]+/gi;

const JAVA_STACK_FRAME_RE =
  /\bat\s+(?:(?:[A-Za-z0-9_.$-]*\/)+)?([A-Za-z_$][\w.$]*)\(([A-Za-z0-9_$-]+\.(?:java|kt|kts|groovy|scala)):(\d+)\)/g;

const PYTHON_TRACE_RE = /File\s+"([^"\r\n]+\.(?:py|pyw))",\s*line\s+(\d+)/g;

const MAVEN_BRACKET_RE =
  /(?:file:\/\/\/)?(\/?[A-Za-z]:[\\/][^\s"'<>|*?[\]]+\.[A-Za-z0-9]+|(?:\.{1,2}[\\/]|[\\/])?(?:[A-Za-z0-9_.@-]+[\\/])+[A-Za-z0-9_.-]+\.[A-Za-z0-9]+):\[(\d+),(\d+)\]/g;

// Matches TypeScript (tsc) / MSBuild compiler format: src/App.tsx(42,15)
const TS_PAREN_LOC_RE =
  /(?:file:\/\/\/)?([A-Za-z]:[\\/][^\s"'<>|*?()]+\.[A-Za-z0-9]+|(?:\.{1,2}[\\/]|[\\/])?(?:[A-Za-z0-9_.@-]+[\\/])+[A-Za-z0-9_.-]+\.[A-Za-z0-9]+)\((\d{1,7}),(\d{1,6})\)/g;

// Matches:
// - file:///D:/path/file.ts:42:10
// - D:\path\file.ts:42:10 or C:/path/file.ts:42
// - /mnt/d/path/file.ts:42:10 or /home/user/src/app.py:18
// - ./src/foo.ts:12:4 or src/foo/bar.vue:88
// - bare File.java:84 or App.tsx:12 (only unambiguous extensions)
const GENERAL_FILE_LOC_RE =
  /(?:file:\/\/\/)?((?:[A-Za-z]:[\\/][^\s"'<>|*?():]+|(?:\.{1,2}[\\/]|[\\/])(?:[^\s"'<>|*?():]+[\\/])*[^\s"'<>|*?():]+|(?:[A-Za-z0-9_.@-]+[\\/])+[A-Za-z0-9_.-]+|[A-Za-z_][A-Za-z0-9_$-]*)\.[A-Za-z][A-Za-z0-9]{0,10}):(\d{1,7})(?::(\d{1,6}))?(?=$|[\s),\]}'"`;!?])/g;

function normalizeSlashes(input: string): string {
  let out = input.trim().replace(/^file:\/\/\//i, '');
  if (/^\/[A-Za-z]:[\\/]/.test(out)) {
    out = out.slice(1);
  }
  return out.replace(/\\/g, '/');
}

function getExtension(filePath: string): string {
  const clean = filePath.trim();
  const dot = clean.lastIndexOf('.');
  if (dot <= 0 || dot === clean.length - 1) return '';
  return clean.slice(dot + 1).toLowerCase();
}

function getBaseName(filePath: string): string {
  const norm = normalizeSlashes(filePath);
  const idx = norm.lastIndexOf('/');
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

function isIgnoredSourcePath(rawPath: string): boolean {
  const lower = normalizeSlashes(rawPath).toLowerCase();
  if (lower.startsWith('node:')) return true;
  const wrapped = lower.startsWith('/') ? lower : `/${lower}`;
  return IGNORED_PATH_SEGMENTS.some((seg) => wrapped.includes(seg));
}

function isValidLine(n: number): boolean {
  return Number.isInteger(n) && n >= 1 && n <= 1_000_000;
}

function overlapsAny(start: number, end: number, ranges: Array<[number, number]>): boolean {
  for (const [rs, re] of ranges) {
    if (start < re && end > rs) return true;
  }
  return false;
}

function isBoundaryBefore(text: string, index: number): boolean {
  if (index <= 0) return true;
  const ch = text[index - 1];
  return /[\s(\['"`,;=<>@:]/.test(ch);
}

/**
 * Extract clickable source file references from a plain (ANSI-stripped) log line
 * or root-cause diagnosis stackFrame. Returns spans sorted by start offset with no overlaps.
 */
export function extractLogSourceRefs(plain: string): LogSourceRef[] {
  if (!plain || plain.length > 4000 || !plain.includes(':')) {
    if (!plain || !plain.includes(', line ')) return [];
  }

  const blockedRanges: Array<[number, number]> = [];
  URL_RANGE_RE.lastIndex = 0;
  let um: RegExpExecArray | null;
  while ((um = URL_RANGE_RE.exec(plain)) !== null) {
    blockedRanges.push([um.index, um.index + um[0].length]);
  }

  const refs: LogSourceRef[] = [];
  const addRef = (ref: LogSourceRef) => {
    if (overlapsAny(ref.start, ref.end, blockedRanges)) return;
    blockedRanges.push([ref.start, ref.end]);
    refs.push(ref);
  };

  // 1. Java / Kotlin / Scala stack frames: at com.acme.Foo.bar(Foo.java:84)
  JAVA_STACK_FRAME_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = JAVA_STACK_FRAME_RE.exec(plain)) !== null) {
    const fqMethod = m[1];
    const fileName = m[2];
    const line = Number(m[3]);
    if (!isValidLine(line)) continue;
    if (SKIP_JAVA_PACKAGE_PREFIXES.some((prefix) => fqMethod.startsWith(prefix))) {
      // Reserve range so general matcher won't pick up JDK/Spring framework frames as bare filenames
      const parenStart = m.index + m[0].lastIndexOf('(') + 1;
      const parenEnd = m.index + m[0].length - 1;
      blockedRanges.push([parenStart, parenEnd]);
      continue;
    }

    const segments = fqMethod.split('.');
    const pkgParts = segments.length > 2 ? segments.slice(0, -2) : [];
    const pathHint = pkgParts.length > 0 ? `${pkgParts.join('/')}/${fileName}` : fileName;

    const parenStart = m.index + m[0].lastIndexOf('(') + 1;
    const parenEnd = m.index + m[0].length - 1;
    addRef({
      start: parenStart,
      end: parenEnd,
      displayText: plain.slice(parenStart, parenEnd),
      rawPath: fileName,
      fileName,
      pathHint,
      line,
    });
  }

  // 2. Python traceback: File "/app/src/main.py", line 42
  PYTHON_TRACE_RE.lastIndex = 0;
  while ((m = PYTHON_TRACE_RE.exec(plain)) !== null) {
    const rawPath = m[1];
    const line = Number(m[2]);
    if (!isValidLine(line) || isIgnoredSourcePath(rawPath)) continue;
    const fileName = getBaseName(rawPath);
    addRef({
      start: m.index,
      end: m.index + m[0].length,
      displayText: m[0],
      rawPath,
      fileName,
      pathHint: normalizeSlashes(rawPath),
      line,
    });
  }

  // 3. Maven / javac bracket format: /D:/proj/src/App.java:[42,15]
  MAVEN_BRACKET_RE.lastIndex = 0;
  while ((m = MAVEN_BRACKET_RE.exec(plain)) !== null) {
    if (!isBoundaryBefore(plain, m.index)) continue;
    const rawPath = m[1];
    const ext = getExtension(rawPath);
    if (!KNOWN_CODE_EXTENSIONS.has(ext) || isIgnoredSourcePath(rawPath)) continue;
    const line = Number(m[2]);
    const column = Number(m[3]);
    if (!isValidLine(line)) continue;
    const fileName = getBaseName(rawPath);
    addRef({
      start: m.index,
      end: m.index + m[0].length,
      displayText: m[0],
      rawPath,
      fileName,
      pathHint: normalizeSlashes(rawPath),
      line,
      column: Number.isInteger(column) && column > 0 ? column : undefined,
    });
  }

  // 3.5. TypeScript (tsc) / MSBuild format: src/lib/foo.ts(53,31)
  TS_PAREN_LOC_RE.lastIndex = 0;
  while ((m = TS_PAREN_LOC_RE.exec(plain)) !== null) {
    if (!isBoundaryBefore(plain, m.index)) continue;
    const rawPath = m[1];
    const ext = getExtension(rawPath);
    if (!KNOWN_CODE_EXTENSIONS.has(ext) || isIgnoredSourcePath(rawPath)) continue;
    const line = Number(m[2]);
    const column = Number(m[3]);
    if (!isValidLine(line)) continue;
    const fileName = getBaseName(rawPath);
    addRef({
      start: m.index,
      end: m.index + m[0].length,
      displayText: m[0],
      rawPath,
      fileName,
      pathHint: normalizeSlashes(rawPath),
      line,
      column: Number.isInteger(column) && column > 0 ? column : undefined,
    });
  }

  // 4. General file:line[:col] (TS, JS, Vue, Rust, Go, C++, Java compiler, config files)
  GENERAL_FILE_LOC_RE.lastIndex = 0;
  while ((m = GENERAL_FILE_LOC_RE.exec(plain)) !== null) {
    const matchStart = m.index;
    const matchEnd = m.index + m[0].length;
    if (!isBoundaryBefore(plain, matchStart)) continue;
    if (overlapsAny(matchStart, matchEnd, blockedRanges)) continue;

    const rawPath = m[1];
    const line = Number(m[2]);
    const column = m[3] ? Number(m[3]) : undefined;
    if (!isValidLine(line)) continue;
    if (isIgnoredSourcePath(rawPath)) continue;

    const ext = getExtension(rawPath);
    const hasDir = rawPath.includes('/') || rawPath.includes('\\');
    if (hasDir) {
      if (!KNOWN_CODE_EXTENSIONS.has(ext)) continue;
    } else {
      if (!BARE_FILENAME_EXTENSIONS.has(ext)) continue;
    }

    const fileName = getBaseName(rawPath);
    if (!fileName || fileName.length < 3) continue;

    addRef({
      start: matchStart,
      end: matchEnd,
      displayText: m[0],
      rawPath,
      fileName,
      pathHint: hasDir ? normalizeSlashes(rawPath) : undefined,
      line,
      column: column && Number.isInteger(column) && column > 0 ? column : undefined,
    });
  }

  refs.sort((a, b) => a.start - b.start);
  return refs;
}

function wslPathToDrivePath(p: string): string {
  const m = p.match(/^\/mnt\/([a-zA-Z])\/(.*)$/);
  if (!m) return p;
  return `${m[1].toUpperCase()}:/${m[2]}`;
}

/**
 * Derive a workspace-relative path (POSIX slashes) when rawPath is already relative
 * or resides inside serviceCwd (supports Windows paths, file:// URIs, and WSL /mnt/<drive> paths).
 */
export function deriveRelativePathFromCwd(
  rawPath: string,
  serviceCwd?: string
): string | null {
  let normPath = normalizeSlashes(rawPath);
  if (!normPath) return null;

  // Relative path with directory prefix
  if (!normPath.startsWith('/') && !/^[A-Za-z]:\//.test(normPath)) {
    const cleaned = normPath.replace(/^(?:\.\/)+/, '');
    if (!cleaned || cleaned.startsWith('../') || cleaned === '..') return null;
    return cleaned.includes('/') ? cleaned : null;
  }

  if (!serviceCwd) return null;
  let normCwd = normalizeSlashes(serviceCwd).replace(/\/+$/, '');
  if (!normCwd) return null;

  // Align WSL /mnt/<drive>/... with Windows <DRIVE>:/...
  const pathMapped = wslPathToDrivePath(normPath);
  const cwdMapped = wslPathToDrivePath(normCwd);

  const pathLower = pathMapped.toLowerCase();
  const cwdLower = cwdMapped.toLowerCase();
  const prefix = `${cwdLower}/`;
  if (pathLower.startsWith(prefix)) {
    const rel = pathMapped.slice(cwdMapped.length + 1);
    return rel && !rel.startsWith('..') ? rel : null;
  }
  return null;
}

/**
 * Score how well a workspace file candidate matches a LogSourceRef.
 * Higher score = better match; 0 = incompatible.
 */
export function scoreWorkspaceFileCandidate(
  candidatePath: string,
  ref: Pick<LogSourceRef, 'rawPath' | 'fileName' | 'pathHint'>,
  serviceCwd?: string
): number {
  const candNorm = normalizeSlashes(candidatePath).replace(/^\/+/, '');
  const candLower = candNorm.toLowerCase();
  const candBase = getBaseName(candNorm).toLowerCase();
  const targetBase = ref.fileName.toLowerCase();

  if (candBase !== targetBase) return 0;

  let score = 500;

  // 1. Exact relative path match against serviceCwd
  const directRel = deriveRelativePathFromCwd(ref.rawPath, serviceCwd);
  if (directRel) {
    const relLower = directRel.toLowerCase();
    if (candLower === relLower) return 1000;
    if (candLower.endsWith(`/${relLower}`)) score = Math.max(score, 940);
  }

  // 2. Package / directory path hint suffix match (e.g. com/acme/order/OrderController.java)
  if (ref.pathHint) {
    const hintNorm = normalizeSlashes(ref.pathHint)
      .replace(/^(?:\.\/)+/, '')
      .replace(/^\/+/, '')
      .toLowerCase();
    if (candLower === hintNorm) {
      score = Math.max(score, 960);
    } else if (hintNorm.includes('/') && candLower.endsWith(`/${hintNorm}`)) {
      score = Math.max(score, 910);
    } else if (hintNorm.includes('/')) {
      // Partial trailing directory segment match
      const hintParts = hintNorm.split('/');
      const candParts = candLower.split('/');
      let matchedSegs = 0;
      while (
        matchedSegs < hintParts.length &&
        matchedSegs < candParts.length &&
        hintParts[hintParts.length - 1 - matchedSegs] ===
          candParts[candParts.length - 1 - matchedSegs]
      ) {
        matchedSegs++;
      }
      if (matchedSegs >= 2) {
        score = Math.max(score, 620 + Math.min(240, matchedSegs * 50));
      }
    }
  }

  // Prefer main source directories over test/dist/build outputs
  if (
    candLower.startsWith('src/main/') ||
    candLower.includes('/src/main/') ||
    candLower.startsWith('src/')
  ) {
    score += 35;
  } else if (
    candLower.startsWith('test/') ||
    candLower.includes('/test/') ||
    candLower.includes('/tests/') ||
    candLower.startsWith('dist/') ||
    candLower.includes('/dist/')
  ) {
    score -= 40;
  }

  // Slight tie-breaker for shorter paths
  score -= Math.min(20, Math.floor(candNorm.length / 20));
  return score;
}

export function pickBestWorkspaceFileCandidate(
  candidates: ReadonlyArray<Pick<WorkspaceSearchMatch, 'serviceId' | 'path'>>,
  ref: Pick<LogSourceRef, 'rawPath' | 'fileName' | 'pathHint'>,
  preferredServiceId?: string,
  serviceCwdById?: ReadonlyMap<string, string>
): Pick<WorkspaceSearchMatch, 'serviceId' | 'path'> | null {
  let best: Pick<WorkspaceSearchMatch, 'serviceId' | 'path'> | null = null;
  let bestScore = 0;

  for (const cand of candidates) {
    const cwd = serviceCwdById?.get(cand.serviceId);
    let score = scoreWorkspaceFileCandidate(cand.path, ref, cwd);
    if (score <= 0) continue;
    if (preferredServiceId && cand.serviceId === preferredServiceId) {
      score += 60;
    }
    if (score > bestScore) {
      bestScore = score;
      best = cand;
    }
  }

  return best;
}

export function isLaunchRunMarker(entry: Pick<LogEntry, 'stream' | 'plain'>): boolean {
  return entry.stream === 'system' && entry.plain.includes('▶ 启动服务');
}

/**
 * Strip the redundant "▶ 启动服务 [serviceName] · " prefix from a launch marker
 * so the divider banner displays clean environment/port metadata without duplicating the service badge.
 */
export function formatLaunchMarkerSummary(plain: string): string {
  const withoutHeader = plain.replace(/^▶\s*启动服务\s*(?:\[[^\]]+\])?\s*(?:·\s*)?/, '').trim();
  return withoutHeader || plain.trim();
}

export interface LaunchRunSummary {
  /** 1-based launch counter for each launch marker entry id (scoped per serviceId in group mode) */
  runNumberByEntryId: Map<number, number>;
  /** Index in entries of the latest launch marker (0 if none) */
  latestRunStartIndex: number;
  /** Total launch markers found */
  totalRuns: number;
}

export function computeLaunchRunSummary(
  entries: ReadonlyArray<Pick<LogEntry, 'id' | 'serviceId' | 'stream' | 'plain'>>,
  perService = false
): LaunchRunSummary {
  const runNumberByEntryId = new Map<number, number>();
  const serviceCounters = new Map<string, number>();
  let totalRuns = 0;
  let latestRunStartIndex = 0;

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (!isLaunchRunMarker(e)) continue;
    totalRuns++;
    latestRunStartIndex = i;
    if (perService) {
      const next = (serviceCounters.get(e.serviceId) || 0) + 1;
      serviceCounters.set(e.serviceId, next);
      runNumberByEntryId.set(e.id, next);
    } else {
      runNumberByEntryId.set(e.id, totalRuns);
    }
  }

  return { runNumberByEntryId, latestRunStartIndex, totalRuns };
}

export function looksLikeApiPath(text: string): boolean {
  const t = text.trim();
  if (t.length < 2 || t.length > 160) return false;
  if (/[\s\r\n"'<>]/.test(t)) return false;
  if (!t.startsWith('/')) return false;
  if (t.startsWith('//')) return false;
  return /[A-Za-z]/.test(t);
}
