import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { TextDecoder } from 'node:util';
import type {
  WorkspaceFileContentResponse,
  WorkspaceFileEntry,
  WorkspaceFileSaveResponse,
  WorkspaceFileTreeResponse,
  WorkspaceLineBlameResponse,
} from '../shared/types.js';

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TREE_ENTRIES = 20000;
const MAX_TREE_DEPTH = 16;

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
]);

const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });
let gb18030Decoder: TextDecoder | null = null;
try {
  gb18030Decoder = new TextDecoder('gb18030');
} catch {
  gb18030Decoder = null;
}

export class WorkspaceFileError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

function isIgnoredDirName(name: string): boolean {
  return IGNORED_DIRS.has(name.toLowerCase());
}

function normalizeAndValidateRelPath(raw: string): string[] {
  const trimmed = (raw || '').trim();
  if (!trimmed) {
    throw new WorkspaceFileError(400, '文件路径不能为空');
  }
  if (trimmed.includes('\0')) {
    throw new WorkspaceFileError(400, '文件路径包含非法空字节');
  }
  if (trimmed.startsWith('/') || trimmed.startsWith('\\')) {
    throw new WorkspaceFileError(400, '仅允许访问服务工作目录内的相对路径');
  }
  if (/^[a-zA-Z]:/.test(trimmed)) {
    throw new WorkspaceFileError(400, '禁止使用绝对盘符路径');
  }
  const normalized = trimmed.replace(/\\/g, '/');
  const rawParts = normalized.split('/');
  const parts: string[] = [];
  for (const seg of rawParts) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      throw new WorkspaceFileError(400, '禁止访问服务工作目录之外的路径');
    }
    if (/[<>:"|?*]/.test(seg)) {
      throw new WorkspaceFileError(400, `文件名包含非法字符: ${seg}`);
    }
    parts.push(seg);
  }
  if (parts.length === 0) {
    throw new WorkspaceFileError(400, '文件路径不能为空');
  }
  return parts;
}

function isPathWithin(root: string, candidate: string): boolean {
  const isWin = process.platform === 'win32';
  const r = isWin ? root.toLowerCase() : root;
  const c = isWin ? candidate.toLowerCase() : candidate;
  if (c === r) return true;
  const prefix = r.endsWith(path.sep) ? r : r + path.sep;
  return c.startsWith(prefix);
}

function resolveExistingFile(root: string, rawRel: string): { target: string; relPath: string } {
  const parts = normalizeAndValidateRelPath(rawRel);
  let canonicalRoot: string;
  try {
    canonicalRoot = fs.realpathSync(root);
  } catch (err: unknown) {
    throw new WorkspaceFileError(
      400,
      `服务工作目录不可访问: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  const candidate = path.join(canonicalRoot, ...parts);
  if (!fs.existsSync(candidate)) {
    throw new WorkspaceFileError(404, '文件不存在');
  }
  let canonicalTarget: string;
  try {
    canonicalTarget = fs.realpathSync(candidate);
  } catch (err: unknown) {
    throw new WorkspaceFileError(
      400,
      `无法解析文件路径: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (!isPathWithin(canonicalRoot, canonicalTarget)) {
    throw new WorkspaceFileError(403, '禁止访问服务工作目录之外的文件');
  }
  return { target: canonicalTarget, relPath: parts.join('/') };
}

export function resolveWorkspaceFolder(root: string, file?: string): string {
  if (!root.trim() || !fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
    throw new WorkspaceFileError(400, '服务工作目录不可访问');
  }
  if (file === undefined) return fs.realpathSync(root);
  const { target } = resolveExistingFile(root, file);
  if (!fs.statSync(target).isFile()) throw new WorkspaceFileError(400, '目标不是文件');
  return path.dirname(target);
}

export async function openWorkspaceFolder(root: string, file?: string): Promise<void> {
  const folder = resolveWorkspaceFolder(root, file);
  await new Promise<void>((resolve, reject) => {
    if (process.platform === 'win32') {
      // Explorer hands off to the desktop shell and may exit non-zero even on success.
      const explorer = path.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe');
      const child = spawn(explorer, [folder], { stdio: 'ignore' });
      child.once('error', reject);
      child.once('spawn', () => {
        child.unref();
        resolve();
      });
    } else {
      execFile(process.platform === 'darwin' ? 'open' : 'xdg-open', [folder], (err) => {
        if (err) reject(err);
        else resolve();
      });
    }
  });
}

function resolveWritableFile(
  root: string,
  rawRel: string,
  createIfMissing: boolean
): { target: string; relPath: string } {
  const parts = normalizeAndValidateRelPath(rawRel);
  let canonicalRoot: string;
  try {
    canonicalRoot = fs.realpathSync(root);
  } catch (err: unknown) {
    throw new WorkspaceFileError(
      400,
      `服务工作目录不可访问: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  const candidate = path.join(canonicalRoot, ...parts);
  if (fs.existsSync(candidate)) {
    let canonicalTarget: string;
    try {
      canonicalTarget = fs.realpathSync(candidate);
    } catch (err: unknown) {
      throw new WorkspaceFileError(
        400,
        `无法解析文件路径: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (!isPathWithin(canonicalRoot, canonicalTarget)) {
      throw new WorkspaceFileError(403, '禁止写入服务工作目录之外的文件');
    }
    if (fs.statSync(canonicalTarget).isDirectory()) {
      throw new WorkspaceFileError(400, '目标路径是目录，无法作为文件写入');
    }
    return { target: canonicalTarget, relPath: parts.join('/') };
  }

  if (!createIfMissing) {
    throw new WorkspaceFileError(404, '文件不存在');
  }

  let existing = path.dirname(candidate);
  const missingDirs: string[] = [];
  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) {
      throw new WorkspaceFileError(403, '目标目录不在服务工作目录内');
    }
    missingDirs.push(path.basename(existing));
    existing = parent;
  }

  let canonicalAncestor: string;
  try {
    canonicalAncestor = fs.realpathSync(existing);
  } catch (err: unknown) {
    throw new WorkspaceFileError(
      400,
      `无法解析父目录: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (!isPathWithin(canonicalRoot, canonicalAncestor)) {
    throw new WorkspaceFileError(403, '禁止在服务工作目录之外创建文件');
  }

  const targetDir = path.join(canonicalAncestor, ...missingDirs.reverse());
  fs.mkdirSync(targetDir, { recursive: true });
  const finalTarget = path.join(targetDir, parts[parts.length - 1]);
  return { target: finalTarget, relPath: parts.join('/') };
}

function scanDirRecursive(
  canonicalRoot: string,
  dir: string,
  relPrefix: string,
  depth: number,
  includeIgnored: boolean,
  state: { count: number; truncated: boolean }
): WorkspaceFileEntry[] {
  if (depth > MAX_TREE_DEPTH || state.count >= MAX_TREE_ENTRIES) {
    if (state.count >= MAX_TREE_ENTRIES) state.truncated = true;
    return [];
  }

  let dirents: fs.Dirent[];
  try {
    dirents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const items: Array<{ name: string; fullPath: string; stat: fs.Stats }> = [];
  for (const d of dirents) {
    if (!d.name) continue;
    const fullPath = path.join(dir, d.name);
    if (d.isSymbolicLink()) {
      try {
        const real = fs.realpathSync(fullPath);
        if (!isPathWithin(canonicalRoot, real)) continue;
      } catch {
        continue;
      }
    }
    let stat: fs.Stats;
    try {
      stat = fs.statSync(fullPath);
    } catch {
      continue;
    }
    if (stat.isDirectory() && !includeIgnored && isIgnoredDirName(d.name)) {
      continue;
    }
    items.push({ name: d.name, fullPath, stat });
  }

  items.sort((a, b) => {
    const dirDiff = Number(b.stat.isDirectory()) - Number(a.stat.isDirectory());
    if (dirDiff !== 0) return dirDiff;
    return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
  });

  const out: WorkspaceFileEntry[] = [];
  for (const item of items) {
    if (state.count >= MAX_TREE_ENTRIES) {
      state.truncated = true;
      break;
    }
    state.count++;
    const relPath = relPrefix ? `${relPrefix}/${item.name}` : item.name;
    if (item.stat.isDirectory()) {
      const children = scanDirRecursive(
        canonicalRoot,
        item.fullPath,
        relPath,
        depth + 1,
        includeIgnored,
        state
      );
      out.push({
        name: item.name,
        path: relPath,
        isDir: true,
        children,
      });
    } else {
      out.push({
        name: item.name,
        path: relPath,
        isDir: false,
        size: item.stat.size,
        mtimeMs: Math.round(item.stat.mtimeMs),
      });
    }
  }
  return out;
}

export function listWorkspaceDirectory(
  root: string,
  rawDir = '',
  includeIgnored = false
): WorkspaceFileTreeResponse {
  if (!root || !fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new WorkspaceFileError(400, '服务工作目录不存在或不是文件夹');
  }
  const canonicalRoot = fs.realpathSync(root);
  let targetDir = canonicalRoot;
  let relPrefix = '';
  if (rawDir && rawDir.trim()) {
    const parts = normalizeAndValidateRelPath(rawDir);
    const candidate = path.join(canonicalRoot, ...parts);
    if (!fs.existsSync(candidate)) {
      throw new WorkspaceFileError(404, '目录不存在');
    }
    let canonicalTarget: string;
    try {
      canonicalTarget = fs.realpathSync(candidate);
    } catch (err: unknown) {
      throw new WorkspaceFileError(
        400,
        `无法解析目录路径: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (!isPathWithin(canonicalRoot, canonicalTarget)) {
      throw new WorkspaceFileError(403, '禁止访问服务工作目录之外的目录');
    }
    if (!fs.statSync(canonicalTarget).isDirectory()) {
      throw new WorkspaceFileError(400, '目标路径不是目录');
    }
    targetDir = canonicalTarget;
    relPrefix = parts.join('/');
  }

  let dirents: fs.Dirent[];
  try {
    dirents = fs.readdirSync(targetDir, { withFileTypes: true });
  } catch (err: unknown) {
    throw new WorkspaceFileError(
      500,
      `读取目录失败: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const items: Array<{ name: string; fullPath: string; stat: fs.Stats }> = [];
  for (const d of dirents) {
    if (!d.name) continue;
    const fullPath = path.join(targetDir, d.name);
    if (d.isSymbolicLink()) {
      try {
        const real = fs.realpathSync(fullPath);
        if (!isPathWithin(canonicalRoot, real)) continue;
      } catch {
        continue;
      }
    }
    let stat: fs.Stats;
    try {
      stat = fs.statSync(fullPath);
    } catch {
      continue;
    }
    if (stat.isDirectory() && !includeIgnored && isIgnoredDirName(d.name)) {
      continue;
    }
    items.push({ name: d.name, fullPath, stat });
  }

  items.sort((a, b) => {
    const dirDiff = Number(b.stat.isDirectory()) - Number(a.stat.isDirectory());
    if (dirDiff !== 0) return dirDiff;
    return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
  });

  const entries: WorkspaceFileEntry[] = items.map((item) => {
    const relPath = relPrefix ? `${relPrefix}/${item.name}` : item.name;
    if (item.stat.isDirectory()) {
      return {
        name: item.name,
        path: relPath,
        isDir: true,
        hasChildren: true,
      };
    }
    return {
      name: item.name,
      path: relPath,
      isDir: false,
      size: item.stat.size,
      mtimeMs: Math.round(item.stat.mtimeMs),
    };
  });

  return {
    root,
    dir: relPrefix,
    lazy: true,
    truncated: false,
    entries,
  };
}

export function buildWorkspaceFileTree(
  root: string,
  includeIgnored = false
): WorkspaceFileTreeResponse {
  if (!root || !fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new WorkspaceFileError(400, '服务工作目录不存在或不是文件夹');
  }
  const canonicalRoot = fs.realpathSync(root);
  const state = { count: 0, truncated: false };
  const entries = scanDirRecursive(canonicalRoot, canonicalRoot, '', 0, includeIgnored, state);
  return {
    root,
    truncated: state.truncated,
    entries,
  };
}

export function readWorkspaceFile(root: string, rawRel: string): WorkspaceFileContentResponse {
  const { target, relPath } = resolveExistingFile(root, rawRel);
  const stat = fs.statSync(target);
  if (stat.isDirectory()) {
    throw new WorkspaceFileError(400, '无法打开目录作为文本文件');
  }
  const size = stat.size;
  const mtimeMs = Math.round(stat.mtimeMs);
  if (size > MAX_FILE_BYTES) {
    throw new WorkspaceFileError(
      413,
      `文件大小超过 ${(MAX_FILE_BYTES / (1024 * 1024)).toFixed(1)} MB 上限，暂不支持在内置编辑器中打开`
    );
  }
  const buf = fs.readFileSync(target);
  const probeLen = Math.min(buf.length, 8192);
  for (let i = 0; i < probeLen; i++) {
    if (buf[i] === 0) {
      return { path: relPath, size, mtimeMs, isBinary: true };
    }
  }
  try {
    const content = utf8FatalDecoder.decode(buf);
    return { path: relPath, size, mtimeMs, isBinary: false, encoding: 'utf-8', content };
  } catch {
    const content = gb18030Decoder ? gb18030Decoder.decode(buf) : buf.toString('utf-8');
    return { path: relPath, size, mtimeMs, isBinary: false, encoding: 'gb18030', content };
  }
}

export function writeWorkspaceFile(
  root: string,
  rawRel: string,
  content: string,
  createIfMissing = false
): WorkspaceFileSaveResponse {
  const rawBytes = Buffer.from(content, 'utf-8');
  if (rawBytes.length > MAX_FILE_BYTES) {
    throw new WorkspaceFileError(413, '保存内容超过 2 MB 上限');
  }
  const { target, relPath } = resolveWritableFile(root, rawRel, createIfMissing);
  fs.writeFileSync(target, rawBytes);
  const stat = fs.statSync(target);
  return {
    ok: true,
    path: relPath,
    size: stat.size,
    mtimeMs: Math.round(stat.mtimeMs),
  };
}

function parseGitBlamePorcelain(stdout: string): WorkspaceLineBlameResponse {
  const lines = stdout.split(/\r?\n/);
  if (lines.length === 0 || !lines[0].trim()) {
    return { isGitRepo: true, available: false };
  }
  const firstTokens = lines[0].trim().split(/\s+/);
  const fullHash = firstTokens[0] || '';
  if (!/^[0-9a-f]{7,40}$/i.test(fullHash)) {
    return { isGitRepo: true, available: false };
  }
  const uncommitted = /^0+$/.test(fullHash);
  let author = '';
  let authorMail = '';
  let authorTimeSec = 0;
  let summary = '';

  for (let i = 1; i < lines.length; i++) {
    const ln = lines[i];
    if (ln.startsWith('\t')) break;
    if (ln.startsWith('author ')) author = ln.slice('author '.length).trim();
    else if (ln.startsWith('author-mail ')) {
      authorMail = ln.slice('author-mail '.length).trim().replace(/^<|>$/g, '');
    } else if (ln.startsWith('author-time ')) {
      const parsed = Number(ln.slice('author-time '.length).trim());
      if (Number.isFinite(parsed) && parsed > 0) authorTimeSec = parsed;
    } else if (ln.startsWith('summary ')) {
      summary = ln.slice('summary '.length).trim();
    }
  }

  return {
    isGitRepo: true,
    available: true,
    commit: uncommitted ? '00000000' : fullHash.slice(0, 8),
    author: uncommitted ? 'Not Committed Yet' : author || undefined,
    authorMail: uncommitted ? undefined : authorMail || undefined,
    authorTimeMs: authorTimeSec > 0 ? authorTimeSec * 1000 : undefined,
    summary: uncommitted ? undefined : summary || undefined,
    uncommitted,
  };
}

export async function getWorkspaceLineBlame(
  root: string,
  rawRel: string,
  line: number
): Promise<WorkspaceLineBlameResponse> {
  if (!Number.isInteger(line) || line < 1) {
    throw new WorkspaceFileError(400, '行号必须为正整数');
  }
  const { target } = resolveExistingFile(root, rawRel);
  const targetDir = path.dirname(target);
  const targetFileName = path.basename(target);

  return new Promise((resolve) => {
    execFile(
      'git',
      [
        '-C',
        targetDir,
        '-c',
        'core.quotepath=false',
        '-c',
        'i18n.logOutputEncoding=utf-8',
        'blame',
        '-L',
        `${line},${line}`,
        '--porcelain',
        '--',
        targetFileName,
      ],
      {
        windowsHide: true,
        timeout: 4000,
        maxBuffer: 256 * 1024,
        encoding: 'utf8',
      },
      (err, stdout, stderr) => {
        if (err) {
          const msg = `${stderr || ''} ${err.message || ''}`.toLowerCase();
          if (msg.includes('not a git repository') || msg.includes('enoent')) {
            resolve({ isGitRepo: false, available: false });
          } else {
            // Untracked file or line out of range in git repo
            resolve({ isGitRepo: true, available: false });
          }
          return;
        }
        resolve(parseGitBlamePorcelain(stdout || ''));
      }
    );
  });
}
