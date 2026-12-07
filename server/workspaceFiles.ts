import fs from 'node:fs';
import path from 'node:path';
import { TextDecoder } from 'node:util';
import type {
  WorkspaceFileContentResponse,
  WorkspaceFileEntry,
  WorkspaceFileSaveResponse,
  WorkspaceFileTreeResponse,
} from '../shared/types.js';

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TREE_ENTRIES = 2000;
const MAX_TREE_DEPTH = 6;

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
