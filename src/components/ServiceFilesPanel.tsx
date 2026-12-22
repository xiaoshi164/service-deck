import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  ArrowLeftToLine,
  ArrowRightToLine,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  Eye,
  EyeOff,
  FileCode2,
  FileJson,
  FilePlus,
  FileText,
  Folder,
  FolderOpen,
  Loader2,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Undo2,
  WrapText,
  X,
  XCircle,
} from 'lucide-react';
import type {
  ServiceConfig,
  WorkspaceFileEntry,
  WorkspaceLineBlameResponse,
  WorkspaceSearchMatch,
} from '../../shared/types';
import { api } from '../lib/api';
import { useI18n } from '../lib/i18n';
import { detectSyntaxLanguage, highlightCodeToHtml } from '../lib/syntaxHighlight';
import { GitBlameInlineTag } from './GitBlameInline';

interface OpenFileTab {
  path: string;
  name: string;
  content: string;
  savedContent: string;
  eol?: '\r\n' | '\n';
  size: number;
  mtimeMs: number;
  isBinary: boolean;
  encoding?: 'utf-8' | 'gb18030';
  loading?: boolean;
  reloading?: boolean;
  error?: string;
}

const EDITOR_PAD_TOP = 10;
const EDITOR_PAD_X = 12;
const EDITOR_PAD_BOTTOM = 48;
const EDITOR_BACKDROP_EXTRA = 24;

function detectLineEnding(text: string): '\r\n' | '\n' {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

function normalizeLineEndings(text: string): string {
  return text.includes('\r') ? text.replace(/\r\n?/g, '\n') : text;
}

function restoreLineEndings(text: string, eol?: '\r\n' | '\n'): string {
  return eol === '\r\n' ? text.replace(/\n/g, '\r\n') : text;
}

interface ServiceEditorSession {
  tabs: OpenFileTab[];
  activePath: string | null;
  expandedDirs: string[];
}

interface PersistedServiceEditorSession {
  openPaths: string[];
  activePath: string | null;
}

const EDITOR_SESSION_STORAGE_KEY = 'servicedeck.editor.sessions.v1';
const memorySessions = new Map<string, ServiceEditorSession>();

function readPersistedSessions(): Record<string, PersistedServiceEditorSession> {
  try {
    const raw = window.localStorage.getItem(EDITOR_SESSION_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writePersistedSession(serviceId: string, openPaths: string[], activePath: string | null) {
  try {
    const all = readPersistedSessions();
    if (openPaths.length === 0) {
      delete all[serviceId];
    } else {
      all[serviceId] = { openPaths: openPaths.slice(0, 30), activePath };
    }
    window.localStorage.setItem(EDITOR_SESSION_STORAGE_KEY, JSON.stringify(all));
  } catch {
    // ignore storage quota errors
  }
}

export interface ServiceFileNavigationRequest {
  path: string;
  line?: number;
  column?: number;
  matchLength?: number;
  nonce: number;
}

interface ServiceFilesPanelProps {
  service: ServiceConfig;
  isRunning: boolean;
  fontSize?: number;
  navigationRequest?: ServiceFileNavigationRequest | null;
  onRestartService?: () => Promise<void> | void;
  onShowToast?: (msg: string) => void;
}

const QUICK_CONFIG_PRIORITY = [
  '.env',
  '.env.local',
  '.env.development',
  'package.json',
  'vite.config.ts',
  'vite.config.js',
  'tsconfig.json',
  'application.yml',
  'application.yaml',
  'application.properties',
  'application-dev.yml',
  'application-local.yml',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'docker-compose.yml',
  'README.md',
];

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function getLineFromOffset(text: string, offset: number): number {
  const clamped = Math.max(0, Math.min(text.length, offset));
  let line = 1;
  for (let i = 0; i < clamped; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

function getFileIconColor(name: string): string {
  const lower = name.toLowerCase();
  if (lower.startsWith('.env')) return '#e5c07b';
  if (lower.endsWith('.json') || lower.endsWith('.jsonc')) return '#f0c674';
  if (lower.endsWith('.yml') || lower.endsWith('.yaml') || lower.endsWith('.toml')) return '#c77dbb';
  if (lower.endsWith('.ts') || lower.endsWith('.tsx')) return '#56a8f5';
  if (lower.endsWith('.js') || lower.endsWith('.jsx') || lower.endsWith('.mjs')) return '#e5c07b';
  if (lower.endsWith('.java') || lower.endsWith('.kt')) return '#6aab73';
  if (lower.endsWith('.rs')) return '#f78c6c';
  if (lower.endsWith('.css') || lower.endsWith('.scss') || lower.endsWith('.html')) return '#2aacb8';
  if (lower.endsWith('.md')) return '#a5b4fc';
  if (lower.endsWith('.properties') || lower.endsWith('.xml')) return '#70b8ff';
  return 'var(--text-secondary)';
}

function renderFileIcon(name: string) {
  const lower = name.toLowerCase();
  const color = getFileIconColor(name);
  if (lower.endsWith('.json') || lower.endsWith('.jsonc')) {
    return <FileJson className="w-3.5 h-3.5 shrink-0" style={{ color }} />;
  }
  if (
    lower.endsWith('.ts') ||
    lower.endsWith('.tsx') ||
    lower.endsWith('.js') ||
    lower.endsWith('.jsx') ||
    lower.endsWith('.java') ||
    lower.endsWith('.rs') ||
    lower.endsWith('.py') ||
    lower.endsWith('.go') ||
    lower.endsWith('.yml') ||
    lower.endsWith('.yaml') ||
    lower.endsWith('.xml') ||
    lower.endsWith('.html') ||
    lower.endsWith('.css')
  ) {
    return <FileCode2 className="w-3.5 h-3.5 shrink-0" style={{ color }} />;
  }
  return <FileText className="w-3.5 h-3.5 shrink-0" style={{ color }} />;
}

function collectLoadedFiles(
  dirEntriesMap: Record<string, WorkspaceFileEntry[]>
): WorkspaceFileEntry[] {
  const out: WorkspaceFileEntry[] = [];
  const seen = new Set<string>();
  for (const entries of Object.values(dirEntriesMap)) {
    for (const e of entries) {
      if (!e.isDir && !seen.has(e.path)) {
        seen.add(e.path);
        out.push(e);
      }
    }
  }
  return out;
}

export const ServiceFilesPanel: React.FC<ServiceFilesPanelProps> = ({
  service,
  isRunning,
  fontSize = 13,
  navigationRequest = null,
  onRestartService,
  onShowToast,
}) => {
  const { tr } = useI18n();
  const [dirEntriesMap, setDirEntriesMap] = useState<Record<string, WorkspaceFileEntry[]>>({});
  const [loadingDirs, setLoadingDirs] = useState<Set<string>>(() => new Set());
  const [treeLoading, setTreeLoading] = useState(false);
  const [treeError, setTreeError] = useState<string | null>(null);
  const [includeIgnored, setIncludeIgnored] = useState(false);
  const [treeQuery, setTreeQuery] = useState('');
  const [filteredFiles, setFilteredFiles] = useState<WorkspaceSearchMatch[]>([]);
  const [filterLoading, setFilterLoading] = useState(false);
  const initialMemSession = memorySessions.get(service.id);
  const [ownerServiceId, setOwnerServiceId] = useState<string>(
    initialMemSession ? service.id : ''
  );
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(
    () => new Set(initialMemSession?.expandedDirs || [])
  );
  const expandedDirsRef = useRef<Set<string>>(expandedDirs);
  expandedDirsRef.current = expandedDirs;

  const [tabs, setTabs] = useState<OpenFileTab[]>(() => initialMemSession?.tabs || []);
  const [activePath, setActivePath] = useState<string | null>(
    () => initialMemSession?.activePath ?? null
  );
  const [saving, setSaving] = useState(false);
  const [justSavedPath, setJustSavedPath] = useState<string | null>(null);
  const [softWrap, setSoftWrap] = useState(false);

  // Create new file inline dialog
  const [creatingFile, setCreatingFile] = useState(false);
  const [newFilePath, setNewFilePath] = useState('');
  const [createErr, setCreateErr] = useState<string | null>(null);

  // In-editor Ctrl+F search bar
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findMatchIdx, setFindMatchIdx] = useState(0);

  // Open file tab right-click context menu
  const [tabMenu, setTabMenu] = useState<{ x: number; y: number; path: string } | null>(null);
  const tabMenuRef = useRef<HTMLDivElement>(null);

  // Active cursor line & silent inline Git Blame state for clicked / focused line
  const [cursorLine, setCursorLine] = useState<number>(1);
  const [blameVersion, setBlameVersion] = useState<number>(0);
  const blameCacheRef = useRef<Map<string, WorkspaceLineBlameResponse>>(new Map());
  const [lineBlame, setLineBlame] = useState<{
    line: number;
    data: WorkspaceLineBlameResponse | null;
  }>({ line: 1, data: null });

  const invalidateFileBlameCache = useCallback((serviceId: string, relPath: string) => {
    const prefix = `${serviceId}::${relPath}::`;
    for (const k of Array.from(blameCacheRef.current.keys())) {
      if (k.startsWith(prefix)) blameCacheRef.current.delete(k);
    }
    setBlameVersion((v) => v + 1);
  }, []);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const highlightRef = useRef<HTMLPreElement>(null);
  const gutterRef = useRef<HTMLDivElement>(null);
  const editorContainerRef = useRef<HTMLDivElement>(null);
  const measureSpanRef = useRef<HTMLSpanElement>(null);
  const blameOverlayRef = useRef<HTMLDivElement>(null);
  const blameDocPosRef = useRef<{ docLeft: number; docTop: number; visible: boolean }>({
    docLeft: 0,
    docTop: 0,
    visible: false,
  });
  const findInputRef = useRef<HTMLInputElement>(null);
  const pendingJumpRef = useRef<ServiceFileNavigationRequest | null>(null);
  const lastHandledNavNonceRef = useRef<number>(0);
  const lineHeightPx = Math.round(fontSize * 1.64);

  const loadDirectory = useCallback(
    async (dirPath: string, withIgnored: boolean): Promise<WorkspaceFileEntry[]> => {
      setLoadingDirs((prev) => {
        const next = new Set(prev);
        next.add(dirPath);
        return next;
      });
      try {
        const res = await api.getServiceFileTree(service.id, withIgnored, {
          lazy: true,
          dir: dirPath,
        });
        const entries = res.entries || [];
        setDirEntriesMap((prev) => ({ ...prev, [dirPath]: entries }));
        return entries;
      } finally {
        setLoadingDirs((prev) => {
          const next = new Set(prev);
          next.delete(dirPath);
          return next;
        });
      }
    },
    [service.id]
  );

  const loadTree = useCallback(
    async (withIgnored: boolean, extraExpandDirs: string[] = []) => {
      setTreeLoading(true);
      setTreeError(null);
      try {
        const rootRes = await api.getServiceFileTree(service.id, withIgnored, {
          lazy: true,
          dir: '',
        });
        const rootEntries = rootRes.entries || [];

        const existingExpanded = Array.from(expandedDirsRef.current);
        let dirsToLoad: string[] = [...existingExpanded, ...extraExpandDirs];
        if (dirsToLoad.length === 0) {
          for (const item of rootEntries) {
            if (
              item.isDir &&
              ['src', 'config', 'conf', 'resources', 'server', 'public'].includes(
                item.name.toLowerCase()
              )
            ) {
              dirsToLoad.push(item.path);
            }
          }
          if (dirsToLoad.length > 0) {
            setExpandedDirs(new Set(dirsToLoad));
          }
        } else if (extraExpandDirs.length > 0) {
          setExpandedDirs(new Set(dirsToLoad));
        }

        const uniqueDirs = Array.from(new Set(dirsToLoad.filter(Boolean)));
        const nextMap: Record<string, WorkspaceFileEntry[]> = { '': rootEntries };
        if (uniqueDirs.length > 0) {
          const results = await Promise.all(
            uniqueDirs.map(async (d) => {
              try {
                const sub = await api.getServiceFileTree(service.id, withIgnored, {
                  lazy: true,
                  dir: d,
                });
                return { dir: d, entries: sub.entries || [] };
              } catch {
                return null;
              }
            })
          );
          for (const item of results) {
            if (item) nextMap[item.dir] = item.entries;
          }
        }
        setDirEntriesMap(nextMap);
      } catch (err: unknown) {
        setTreeError(err instanceof Error ? err.message : String(err));
        setDirEntriesMap({});
      } finally {
        setTreeLoading(false);
      }
    },
    [service.id]
  );

  // Reload tree when switching service or toggling ignored directories (without clearing open tabs)
  useEffect(() => {
    void loadTree(includeIgnored);
  }, [service.id, includeIgnored, loadTree]);

  // Full-project sidebar file filter (searches entire workspace, not limited to expanded folders)
  useEffect(() => {
    const q = treeQuery.trim();
    if (!q) {
      setFilteredFiles([]);
      setFilterLoading(false);
      return;
    }
    const controller = new AbortController();
    setFilterLoading(true);
    const timer = setTimeout(() => {
      void api
        .searchWorkspace(
          {
            mode: 'files',
            query: q,
            serviceIds: [service.id],
            includeIgnored,
            maxResults: 300,
          },
          controller.signal
        )
        .then((res) => {
          if (!controller.signal.aborted) {
            setFilteredFiles(res.matches || []);
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setFilteredFiles([]);
          }
        })
        .finally(() => {
          if (!controller.signal.aborted) setFilterLoading(false);
        });
    }, 120);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [treeQuery, service.id, includeIgnored]);

  // Restore per-service open tabs & expanded directories when switching services (or after app restart)
  useEffect(() => {
    let cancelled = false;
    setTreeQuery('');
    setCreatingFile(false);
    setNewFilePath('');
    setCreateErr(null);
    setFindOpen(false);
    setFindQuery('');
    setTabMenu(null);

    const cached = memorySessions.get(service.id);
    if (cached) {
      setTabs(cached.tabs.map(t => t.reloading ? { ...t, reloading: false } : t));
      setActivePath(cached.activePath);
      setExpandedDirs(new Set(cached.expandedDirs));
      setOwnerServiceId(service.id);
      return;
    }

    const persisted = readPersistedSessions()[service.id];
    const savedPaths = Array.isArray(persisted?.openPaths)
      ? persisted.openPaths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
      : [];

    if (savedPaths.length === 0) {
      setTabs([]);
      setActivePath(null);
      setExpandedDirs(new Set());
      setOwnerServiceId(service.id);
      return;
    }

    const placeholders: OpenFileTab[] = savedPaths.map((p) => ({
      path: p,
      name: p.split('/').pop() || p,
      content: '',
      savedContent: '',
      size: 0,
      mtimeMs: 0,
      isBinary: false,
      loading: true,
    }));
    const restoredActive =
      persisted.activePath && savedPaths.includes(persisted.activePath)
        ? persisted.activePath
        : savedPaths[0];
    setTabs(placeholders);
    setActivePath(restoredActive);
    setExpandedDirs(new Set());
    setOwnerServiceId(service.id);

    void Promise.all(
      savedPaths.map(async (relPath) => {
        try {
          const res = await api.getServiceFileContent(service.id, relPath);
          const rawText = res.content ?? '';
          const eol = detectLineEnding(rawText);
          const text = normalizeLineEndings(rawText);
          return {
            ok: true as const,
            tab: {
              path: res.path,
              name: res.path.split('/').pop() || res.path,
              content: text,
              savedContent: text,
              eol,
              size: res.size,
              mtimeMs: res.mtimeMs,
              isBinary: res.isBinary,
              encoding: res.encoding,
              loading: false,
            } as OpenFileTab,
          };
        } catch {
          return { ok: false as const, path: relPath };
        }
      })
    ).then((results) => {
      if (cancelled) return;
      const loadedTabs = results
        .filter((r): r is { ok: true; tab: OpenFileTab } => r.ok)
        .map((r) => r.tab);
      setTabs(loadedTabs);
      setActivePath((cur) => {
        if (cur && loadedTabs.some((t) => t.path === cur)) return cur;
        return loadedTabs[0]?.path ?? null;
      });
    });

    return () => {
      cancelled = true;
    };
  }, [service.id]);

  // Persist current service's open tabs in memory (preserving unsaved edits) & localStorage
  useEffect(() => {
    if (ownerServiceId !== service.id) return;
    memorySessions.set(service.id, {
      tabs,
      activePath,
      expandedDirs: Array.from(expandedDirs),
    });
    writePersistedSession(
      service.id,
      tabs.map((t) => t.path),
      activePath
    );
  }, [ownerServiceId, service.id, tabs, activePath, expandedDirs]);

  // Dismiss tab context menu on outside click, Escape, resize, or blur
  useEffect(() => {
    if (!tabMenu) return;
    const onPointerDown = (e: PointerEvent) => {
      if (tabMenuRef.current && !tabMenuRef.current.contains(e.target as Node)) {
        setTabMenu(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setTabMenu(null);
    };
    const close = () => setTabMenu(null);
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', close);
    window.addEventListener('blur', close);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', close);
      window.removeEventListener('blur', close);
    };
  }, [tabMenu]);

  const activeTab = useMemo(
    () => tabs.find((t) => t.path === activePath) || null,
    [tabs, activePath]
  );

  const dirtyPaths = useMemo(() => {
    const s = new Set<string>();
    for (const t of tabs) {
      if (!t.isBinary && !t.loading && !t.error && t.content !== t.savedContent) {
        s.add(t.path);
      }
    }
    return s;
  }, [tabs]);

  const pendingView = useRef<{
    tab: OpenFileTab;
    scrollTop: number;
    scrollLeft: number;
    selStart: number;
    selEnd: number;
  } | null>(null);

  useLayoutEffect(() => {
    const view = pendingView.current;
    pendingView.current = null;
    const ta = textareaRef.current;
    if (!view || !ta || activeTab !== view.tab) return;
    ta.setSelectionRange(view.selStart, view.selEnd);
    ta.scrollTop = view.scrollTop;
    ta.scrollLeft = view.scrollLeft;
    if (gutterRef.current) gutterRef.current.scrollTop = ta.scrollTop;
    if (highlightRef.current) {
      highlightRef.current.scrollTop = ta.scrollTop;
      highlightRef.current.scrollLeft = ta.scrollLeft;
    }
    setCursorLine(getLineFromOffset(ta.value, ta.selectionStart));
  }, [tabs, activeTab]);

  const openFolder = async (file?: string) => {
    try {
      await api.openServiceFolder(service.id, file);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      onShowToast?.(tr(`打开文件夹失败：${message}`, `Could not open folder: ${message}`));
    }
  };

  const openFile = useCallback(
    async (relPath: string, forceReload = false) => {
      const existing = tabs.find((t) => t.path === relPath);
      if (existing && !forceReload) {
        setActivePath(relPath);
        return;
      }
      const name = relPath.split('/').pop() || relPath;
      const isSilentReload = Boolean(
        existing && forceReload && !existing.loading && !existing.error && !existing.isBinary
      );
      if (existing?.reloading) return;
      if (isSilentReload && existing && existing.content !== existing.savedContent &&
          !window.confirm(tr('重新加载将放弃未保存的修改，确定继续吗？', 'Discard unsaved changes and reload?'))) {
        return;
      }
      const savedView =
        isSilentReload && activePath === relPath && textareaRef.current
          ? {
              scrollTop: textareaRef.current.scrollTop,
              scrollLeft: textareaRef.current.scrollLeft,
              selStart: textareaRef.current.selectionStart,
              selEnd: textareaRef.current.selectionEnd,
            }
          : null;

      // Each read owns one immutable tab snapshot. Edits, closes and newer reads
      // replace it, so an older response can no longer overwrite the current buffer.
      const pending: OpenFileTab = existing
        ? { ...existing, loading: !isSilentReload, reloading: isSilentReload, error: undefined }
        : {
            path: relPath, name, content: '', savedContent: '',
            size: 0, mtimeMs: 0, isBinary: false, loading: true,
          };
      setActivePath(relPath);
      setTabs(prev => existing
        ? prev.map(t => t === existing ? pending : t)
        : prev.some(t => t.path === relPath) ? prev : [...prev, pending]
      );

      try {
        const res = await api.getServiceFileContent(service.id, relPath);
        if (forceReload) invalidateFileBlameCache(service.id, res.path);
        const rawText = res.content ?? '';
        const eol = detectLineEnding(rawText);
        const text = normalizeLineEndings(rawText);
        const loaded: OpenFileTab = {
          path: res.path,
          name: res.path.split('/').pop() || res.path,
          content: text,
          savedContent: text,
          eol,
          size: res.size,
          mtimeMs: res.mtimeMs,
          isBinary: res.isBinary,
          encoding: res.encoding,
        };
        if (savedView && !res.isBinary) pendingView.current = { ...savedView, tab: loaded };
        setTabs(prev => prev.map(t => t === pending ? loaded : t));
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        const failed = isSilentReload && existing ? existing : { ...pending, loading: false, error: msg };
        setTabs(prev => prev.map(t => t === pending ? failed : t));
        if (isSilentReload) {
          onShowToast?.(tr(`刷新文件失败: ${msg}`, `Failed to reload file: ${msg}`));
        }
      }
    },
    [activePath, invalidateFileBlameCache, onShowToast, service.id, tabs, tr]
  );

  const saveActiveTab = useCallback(
    async (restartAfter = false): Promise<boolean> => {
      if (!activeTab || activeTab.isBinary || activeTab.loading || activeTab.error) return false;
      setSaving(true);
      try {
        const res = await api.saveServiceFileContent(service.id, {
          path: activeTab.path,
          content: restoreLineEndings(activeTab.content, activeTab.eol),
        });
        setTabs((prev) =>
          prev.map((t) =>
            t.path === activeTab.path
              ? {
                  ...t,
                  savedContent: activeTab.content,
                  reloading: false,
                  size: res.size,
                  mtimeMs: res.mtimeMs,
                }
              : t
          )
        );
        setJustSavedPath(activeTab.path);
        invalidateFileBlameCache(service.id, activeTab.path);
        setTimeout(() => {
          setJustSavedPath((cur) => (cur === activeTab.path ? null : cur));
        }, 1600);
        if (restartAfter && onRestartService) {
          onShowToast?.(tr(`已保存 ${activeTab.name}，正在重启服务...`, `Saved ${activeTab.name}, restarting...`));
          await onRestartService();
        } else {
          onShowToast?.(tr(`已保存 ${activeTab.path}`, `Saved ${activeTab.path}`));
        }
        return true;
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        onShowToast?.(tr(`保存失败: ${msg}`, `Save failed: ${msg}`));
        return false;
      } finally {
        setSaving(false);
      }
    },
    [activeTab, onRestartService, onShowToast, service.id, tr]
  );

  const handleCreateFileSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = newFilePath.trim().replace(/\\/g, '/').replace(/^\/+/, '');
    if (!cleaned) {
      setCreateErr(tr('请输入相对路径，例如 .env.local 或 src/config.ts', 'Enter a relative path, e.g. .env.local'));
      return;
    }
    setCreateErr(null);
    try {
      const res = await api.saveServiceFileContent(service.id, {
        path: cleaned,
        content: '',
        createIfMissing: true,
      });
      setCreatingFile(false);
      setNewFilePath('');
      const segments = res.path.split('/');
      const parentDirs: string[] = [];
      for (let i = 1; i < segments.length; i++) {
        parentDirs.push(segments.slice(0, i).join('/'));
      }
      await loadTree(includeIgnored, parentDirs);
      await openFile(res.path, true);
      onShowToast?.(tr(`已新建文件 ${res.path}`, `Created ${res.path}`));
    } catch (err: unknown) {
      setCreateErr(err instanceof Error ? err.message : String(err));
    }
  };

  const closeTab = (relPath: string, e?: React.MouseEvent) => {
    e?.stopPropagation();
    const target = tabs.find((t) => t.path === relPath);
    if (target && dirtyPaths.has(relPath)) {
      const ok = window.confirm(
        tr(
          `「${target.path}」有未保存的修改，确定关闭并放弃修改吗？`,
          `"${target.path}" has unsaved changes. Discard and close?`
        )
      );
      if (!ok) return;
    }
    setTabs((prev) => {
      const idx = prev.findIndex((t) => t.path === relPath);
      const next = prev.filter((t) => t.path !== relPath);
      if (activePath === relPath) {
        const fallback = next[Math.min(idx, next.length - 1)] || null;
        setActivePath(fallback ? fallback.path : null);
      }
      return next;
    });
  };

  const closeTabsBulk = (mode: 'left' | 'right' | 'others' | 'all', anchorPath: string) => {
    const idx = tabs.findIndex((t) => t.path === anchorPath);
    if (mode !== 'all' && idx === -1) return;

    const toClose = tabs.filter((t, i) => {
      if (mode === 'all') return true;
      if (mode === 'others') return t.path !== anchorPath;
      if (mode === 'left') return i < idx;
      return i > idx;
    });
    if (toClose.length === 0) return;

    const dirtyToClose = toClose.filter((t) => dirtyPaths.has(t.path));
    if (dirtyToClose.length > 0) {
      const names = dirtyToClose
        .slice(0, 3)
        .map((t) => t.name)
        .join('、');
      const extra = dirtyToClose.length > 3 ? ` 等 ${dirtyToClose.length} 个文件` : '';
      const ok = window.confirm(
        tr(
          `待关闭标签中有 ${dirtyToClose.length} 个文件（${names}${extra}）存在未保存的修改，确定关闭并放弃修改吗？`,
          `${dirtyToClose.length} tab(s) (${names}) have unsaved changes. Discard and close?`
        )
      );
      if (!ok) return;
    }

    const closeSet = new Set(toClose.map((t) => t.path));
    const remaining = tabs.filter((t) => !closeSet.has(t.path));
    setTabs(remaining);
    if (remaining.length === 0) {
      setActivePath(null);
    } else if (!activePath || closeSet.has(activePath)) {
      setActivePath(remaining.some((t) => t.path === anchorPath) ? anchorPath : remaining[0].path);
    }
  };

  const handleTabContextMenu = (e: React.MouseEvent, relPath: string) => {
    e.preventDefault();
    e.stopPropagation();
    const menuWidth = 210;
    const menuHeight = 250;
    const x = Math.max(8, Math.min(e.clientX, window.innerWidth - menuWidth - 8));
    const y = Math.max(8, Math.min(e.clientY, window.innerHeight - menuHeight - 8));
    setTabMenu({ x, y, path: relPath });
  };

  // Clamp portaled tab context menu cleanly using its real rendered dimensions
  useLayoutEffect(() => {
    const el = tabMenuRef.current;
    if (!tabMenu || !el) return;
    const w = el.offsetWidth || 210;
    const h = el.offsetHeight || 250;
    const clampedX = Math.max(8, Math.min(tabMenu.x, window.innerWidth - w - 8));
    const clampedY = Math.max(8, Math.min(tabMenu.y, window.innerHeight - h - 8));
    el.style.left = `${clampedX}px`;
    el.style.top = `${clampedY}px`;
  }, [tabMenu]);

  // Global Ctrl+S and Ctrl+F when editor is active
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        if (activeTab && !activeTab.isBinary && !activeTab.loading && !activeTab.error) {
          e.preventDefault();
          void saveActiveTab(false);
        }
      } else if (
        (e.ctrlKey || e.metaKey) &&
        !e.shiftKey &&
        e.key.toLowerCase() === 'f' &&
        activeTab &&
        !activeTab.isBinary
      ) {
        e.preventDefault();
        setFindOpen(true);
        requestAnimationFrame(() => {
          findInputRef.current?.focus();
          findInputRef.current?.select();
        });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeTab, saveActiveTab]);

  // In-file search matches
  const findMatches = useMemo(() => {
    if (!findOpen || !findQuery || !activeTab?.content) return [];
    const haystack = activeTab.content.toLowerCase();
    const needle = findQuery.toLowerCase();
    const positions: number[] = [];
    let pos = 0;
    while (pos < haystack.length) {
      const hit = haystack.indexOf(needle, pos);
      if (hit === -1) break;
      positions.push(hit);
      pos = hit + Math.max(1, needle.length);
      if (positions.length >= 2000) break;
    }
    return positions;
  }, [findOpen, findQuery, activeTab?.content]);

  const jumpToFindMatch = useCallback(
    (nextIdx: number) => {
      if (findMatches.length === 0 || !textareaRef.current) return;
      const wrapped = ((nextIdx % findMatches.length) + findMatches.length) % findMatches.length;
      setFindMatchIdx(wrapped);
      const start = findMatches[wrapped];
      const end = start + findQuery.length;
      const ta = textareaRef.current;
      ta.focus();
      ta.setSelectionRange(start, end);
      // Scroll roughly to line of match
      const lineIdx = (activeTab?.content.slice(0, start).match(/\n/g) || []).length;
      setCursorLine(lineIdx + 1);
      const lineH = Math.round(fontSize * 1.64);
      ta.scrollTop = Math.max(0, lineIdx * lineH - ta.clientHeight / 3);
      if (gutterRef.current) gutterRef.current.scrollTop = ta.scrollTop;
      if (highlightRef.current) {
        highlightRef.current.scrollTop = ta.scrollTop;
        highlightRef.current.scrollLeft = ta.scrollLeft;
      }
    },
    [findMatches, findQuery.length, activeTab?.content, fontSize]
  );

  const rootEntries = useMemo(() => dirEntriesMap[''] || [], [dirEntriesMap]);

  const quickAccessFiles = useMemo(() => {
    const all = collectLoadedFiles(dirEntriesMap);
    const picked: WorkspaceFileEntry[] = [];
    const seen = new Set<string>();
    for (const targetName of QUICK_CONFIG_PRIORITY) {
      const hit = all.find(
        (f) => f.name.toLowerCase() === targetName.toLowerCase() && !seen.has(f.path)
      );
      if (hit) {
        picked.push(hit);
        seen.add(hit.path);
      }
      if (picked.length >= 8) break;
    }
    if (picked.length < 6) {
      for (const f of all) {
        if (!seen.has(f.path) && !f.path.includes('/')) {
          picked.push(f);
          seen.add(f.path);
        }
        if (picked.length >= 8) break;
      }
    }
    return picked;
  }, [dirEntriesMap]);

  const lineCount = useMemo(() => {
    if (!activeTab?.content) return 1;
    return activeTab.content.split('\n').length;
  }, [activeTab?.content]);

  const syntaxLang = useMemo(
    () => (activeTab ? detectSyntaxLanguage(activeTab.name) : { id: 'plain' as const, label: 'TEXT' }),
    [activeTab?.name]
  );

  const highlightedHtml = useMemo(() => {
    if (!activeTab || activeTab.isBinary || activeTab.loading || activeTab.error) return '';
    return highlightCodeToHtml(activeTab.content, syntaxLang.id);
  }, [activeTab?.content, activeTab?.isBinary, activeTab?.loading, activeTab?.error, syntaxLang.id]);

  // Reset scroll alignment & cursor line when switching tabs (unless a jump-to-line request is pending for this tab)
  useEffect(() => {
    if (pendingJumpRef.current && pendingJumpRef.current.path === activePath) {
      return;
    }
    setCursorLine(1);
    if (textareaRef.current) {
      textareaRef.current.scrollTop = 0;
      textareaRef.current.scrollLeft = 0;
    }
    if (highlightRef.current) {
      highlightRef.current.scrollTop = 0;
      highlightRef.current.scrollLeft = 0;
    }
    if (gutterRef.current) {
      gutterRef.current.scrollTop = 0;
    }
  }, [activePath]);

  // Trigger opening target file when external navigation request arrives (e.g. from Global Search)
  useEffect(() => {
    if (!navigationRequest || !navigationRequest.path) return;
    if (navigationRequest.nonce === lastHandledNavNonceRef.current) return;
    lastHandledNavNonceRef.current = navigationRequest.nonce;
    pendingJumpRef.current = navigationRequest;
    void openFile(navigationRequest.path);
  }, [navigationRequest, openFile]);

  // Apply jump-to-line & selection once target tab is active and loaded
  useEffect(() => {
    const req = pendingJumpRef.current;
    if (!req) return;
    if (!activeTab || activeTab.path !== req.path || activeTab.loading) return;
    pendingJumpRef.current = null;
    if (activeTab.isBinary || activeTab.error || !req.line || req.line < 1) return;

    const targetLine = req.line;
    const lines = activeTab.content.split('\n');
    const clampedLine = Math.min(targetLine, Math.max(1, lines.length));
    setCursorLine(clampedLine);
    let offset = 0;
    for (let i = 0; i < clampedLine - 1; i++) {
      offset += lines[i].length + 1;
    }
    const lineRaw = lines[clampedLine - 1] || '';
    const lineClean = lineRaw.endsWith('\r') ? lineRaw.slice(0, -1) : lineRaw;
    let selStart = offset;
    let selEnd = offset + lineClean.length;

    if (req.column && req.matchLength && req.column >= 1 && req.matchLength >= 1) {
      // Skip leading indent if column was computed from trimmed line preview
      let leading = 0;
      while (leading < lineClean.length && (lineClean[leading] === ' ' || lineClean[leading] === '\t')) {
        leading++;
      }
      const approxStart = offset + Math.min(lineClean.length, leading + req.column - 1);
      selStart = approxStart;
      selEnd = Math.min(offset + lineClean.length, approxStart + req.matchLength);
    } else {
      let leading = 0;
      while (leading < lineClean.length && (lineClean[leading] === ' ' || lineClean[leading] === '\t')) {
        leading++;
      }
      selStart = offset + leading;
      selEnd = offset + lineClean.length;
    }

    requestAnimationFrame(() => {
      const ta = textareaRef.current;
      if (!ta) return;
      ta.focus();
      ta.setSelectionRange(selStart, selEnd);
      const lineH = Math.round(fontSize * 1.64);
      const targetScroll = Math.max(0, (clampedLine - 1) * lineH - ta.clientHeight / 3);
      ta.scrollTop = targetScroll;
      if (gutterRef.current) gutterRef.current.scrollTop = targetScroll;
      if (highlightRef.current) {
        highlightRef.current.scrollTop = targetScroll;
        highlightRef.current.scrollLeft = ta.scrollLeft;
      }
    });
  }, [activeTab?.path, activeTab?.loading, activeTab?.isBinary, activeTab?.error, activeTab?.content, fontSize, navigationRequest?.nonce]);

  const isDirty = activeTab ? dirtyPaths.has(activeTab.path) : false;

  const syncCursorLineFromTextarea = useCallback(
    (ta: HTMLTextAreaElement | null) => {
      if (!ta || !activeTab) return;
      const nextLine = getLineFromOffset(ta.value, ta.selectionStart);
      setCursorLine((prev) => (prev === nextLine ? prev : nextLine));
    },
    [activeTab]
  );

  // Silently fetch Git Blame for the clicked / active cursor line in the editor (no layout shift)
  useEffect(() => {
    if (
      !activeTab ||
      activeTab.isBinary ||
      activeTab.loading ||
      activeTab.error ||
      cursorLine < 1
    ) {
      setLineBlame({ line: cursorLine, data: null });
      return;
    }
    const cacheKey = `${service.id}::${activeTab.path}::${cursorLine}`;
    const cached = blameCacheRef.current.get(cacheKey);
    if (cached) {
      setLineBlame({ line: cursorLine, data: cached });
      return;
    }

    const controller = new AbortController();
    // Clear stale previous-line blame immediately while silently querying the new line
    setLineBlame({ line: cursorLine, data: null });
    const timer = setTimeout(() => {
      void api
        .getServiceFileLineBlame(service.id, activeTab.path, cursorLine, controller.signal)
        .then((res) => {
          if (controller.signal.aborted) return;
          if (blameCacheRef.current.size > 300) {
            const firstKey = blameCacheRef.current.keys().next().value;
            if (firstKey) blameCacheRef.current.delete(firstKey);
          }
          blameCacheRef.current.set(cacheKey, res);
          setLineBlame({ line: cursorLine, data: res });
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setLineBlame({ line: cursorLine, data: null });
          }
        });
    }, 120);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [
    service.id,
    activeTab?.path,
    activeTab?.isBinary,
    activeTab?.loading,
    activeTab?.error,
    cursorLine,
    blameVersion,
  ]);

  const showInlineBlame = Boolean(
    activeTab &&
      !activeTab.isBinary &&
      !activeTab.loading &&
      !activeTab.error &&
      lineBlame.line === cursorLine &&
      lineBlame.data?.available
  );

  const syncBlameOverlayTransform = useCallback(() => {
    const overlay = blameOverlayRef.current;
    const ta = textareaRef.current;
    if (!overlay || !ta) return;
    const { docLeft, docTop, visible } = blameDocPosRef.current;
    if (!visible) {
      overlay.style.opacity = '0';
      overlay.style.visibility = 'hidden';
      return;
    }
    const visLeft = docLeft - ta.scrollLeft;
    const visTop = docTop - ta.scrollTop;
    const viewW = ta.clientWidth;
    const viewH = ta.clientHeight;
    const availW = viewW - visLeft - 14;
    const inView =
      visTop >= -2 &&
      visTop <= viewH - lineHeightPx + 4 &&
      visLeft >= 12 &&
      availW >= 48;
    if (!inView) {
      overlay.style.opacity = '0';
      overlay.style.visibility = 'hidden';
      return;
    }
    overlay.style.transform = `translate3d(${Math.round(visLeft)}px, ${Math.round(visTop)}px, 0)`;
    overlay.style.maxWidth = `${Math.floor(availW)}px`;
    overlay.style.opacity = '1';
    overlay.style.visibility = 'visible';
  }, [lineHeightPx]);

  const recomputeBlameDocPos = useCallback(() => {
    if (!showInlineBlame || !activeTab || !textareaRef.current) {
      blameDocPosRef.current = { docLeft: 0, docTop: 0, visible: false };
      syncBlameOverlayTransform();
      return;
    }
    const content = activeTab.content || '';
    const lines = content.split('\n');
    if (cursorLine < 1 || cursorLine > lines.length) {
      blameDocPosRef.current = { docLeft: 0, docTop: 0, visible: false };
      syncBlameOverlayTransform();
      return;
    }
    const rawLine = lines[cursorLine - 1] || '';
    const cleanLine = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const gap = cleanLine.length > 0 ? 28 : 20;

    if (!softWrap) {
      const span = measureSpanRef.current;
      let textW = 0;
      if (span) {
        span.textContent = cleanLine;
        textW = span.getBoundingClientRect().width;
      }
      blameDocPosRef.current = {
        docLeft: EDITOR_PAD_X + textW + gap,
        docTop: EDITOR_PAD_TOP + (cursorLine - 1) * lineHeightPx,
        visible: true,
      };
      syncBlameOverlayTransform();
      return;
    }

    // Soft-wrap mode: locate exact end of active line inside syntax-highlighted <pre> via Range
    const pre = highlightRef.current;
    if (!pre) {
      blameDocPosRef.current = { docLeft: 0, docTop: 0, visible: false };
      syncBlameOverlayTransform();
      return;
    }
    let lineStartOffset = 0;
    for (let i = 0; i < cursorLine - 1; i++) {
      lineStartOffset += lines[i].length + 1;
    }
    const lineEndOffset = lineStartOffset + cleanLine.length;

    const locateOffset = (targetOff: number): { node: Text; offset: number } | null => {
      const walker = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT);
      let acc = 0;
      let current = walker.nextNode() as Text | null;
      let lastText: Text | null = null;
      while (current) {
        const len = current.nodeValue?.length || 0;
        if (targetOff <= acc + len) {
          return { node: current, offset: Math.max(0, targetOff - acc) };
        }
        acc += len;
        lastText = current;
        current = walker.nextNode() as Text | null;
      }
      return lastText ? { node: lastText, offset: lastText.nodeValue?.length || 0 } : null;
    };

    try {
      const preRect = pre.getBoundingClientRect();
      const range = document.createRange();
      if (lineEndOffset > lineStartOffset) {
        const startPos = locateOffset(lineEndOffset - 1);
        const endPos = locateOffset(lineEndOffset);
        if (startPos && endPos) {
          range.setStart(startPos.node, startPos.offset);
          range.setEnd(endPos.node, endPos.offset);
          const rects = range.getClientRects();
          const lastRect = rects.length > 0 ? rects[rects.length - 1] : null;
          if (lastRect && lastRect.height > 0) {
            blameDocPosRef.current = {
              docLeft: lastRect.right - preRect.left + pre.scrollLeft + gap,
              docTop: lastRect.top - preRect.top + pre.scrollTop,
              visible: true,
            };
            syncBlameOverlayTransform();
            return;
          }
        }
      } else {
        const pos = locateOffset(lineStartOffset);
        const nextPos = locateOffset(lineStartOffset + 1);
        if (pos && nextPos) {
          range.setStart(pos.node, pos.offset);
          range.setEnd(nextPos.node, nextPos.offset);
          const rects = range.getClientRects();
          const r = rects.length > 0 ? rects[0] : null;
          if (r && r.height > 0) {
            blameDocPosRef.current = {
              docLeft: r.left - preRect.left + pre.scrollLeft + gap,
              docTop: r.top - preRect.top + pre.scrollTop,
              visible: true,
            };
            syncBlameOverlayTransform();
            return;
          }
        }
      }
    } catch {
      // fallback below
    }

    blameDocPosRef.current = {
      docLeft: EDITOR_PAD_X + gap,
      docTop: EDITOR_PAD_TOP + (cursorLine - 1) * lineHeightPx,
      visible: true,
    };
    syncBlameOverlayTransform();
  }, [activeTab, cursorLine, lineHeightPx, showInlineBlame, softWrap, syncBlameOverlayTransform]);

  const syncEditorScroll = useCallback(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    if (gutterRef.current) {
      gutterRef.current.scrollTop = ta.scrollTop;
    }
    if (highlightRef.current) {
      highlightRef.current.scrollTop = ta.scrollTop;
      highlightRef.current.scrollLeft = ta.scrollLeft;
    }
    syncBlameOverlayTransform();
  }, [syncBlameOverlayTransform]);

  useLayoutEffect(() => {
    syncEditorScroll();
    recomputeBlameDocPos();
  }, [syncEditorScroll, recomputeBlameDocPos, highlightedHtml, softWrap, fontSize, activePath]);

  useEffect(() => {
    const container = editorContainerRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      syncEditorScroll();
      recomputeBlameDocPos();
    });
    ro.observe(container);
    return () => ro.disconnect();
  }, [syncEditorScroll, recomputeBlameDocPos]);

  const toggleDir = (dirPath: string) => {
    const willExpand = !expandedDirs.has(dirPath);
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) next.delete(dirPath);
      else next.add(dirPath);
      return next;
    });
    if (willExpand && dirEntriesMap[dirPath] === undefined) {
      void loadDirectory(dirPath, includeIgnored).catch(() => {});
    }
  };

  const renderTreeNodes = (nodes: WorkspaceFileEntry[], depth: number): React.ReactNode => {
    return nodes.map((node) => {
      const padLeft = 10 + depth * 14;
      if (node.isDir) {
        const expanded = expandedDirs.has(node.path);
        const isLoadingDir = loadingDirs.has(node.path);
        const children = dirEntriesMap[node.path] ?? node.children;
        return (
          <div key={node.path}>
            <button
              type="button"
              onClick={() => toggleDir(node.path)}
              style={{ paddingLeft: `${padLeft}px` }}
              className="w-full pr-2 py-1 flex items-center gap-1.5 text-left text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer transition-colors"
            >
              {isLoadingDir ? (
                <Loader2 className="w-3.5 h-3.5 shrink-0 animate-spin opacity-70" />
              ) : (
                <ChevronRight
                  className={`w-3.5 h-3.5 shrink-0 opacity-70 transition-transform duration-150 ${
                    expanded ? 'rotate-90' : ''
                  }`}
                />
              )}
              {expanded ? (
                <FolderOpen className="w-3.5 h-3.5 shrink-0 text-[#e5c07b]" />
              ) : (
                <Folder className="w-3.5 h-3.5 shrink-0 text-[#e5c07b]" />
              )}
              <span className="truncate">{node.name}</span>
            </button>
            {expanded && children && children.length > 0 && (
              <div>{renderTreeNodes(children, depth + 1)}</div>
            )}
          </div>
        );
      }

      const selected = activePath === node.path;
      const dirty = dirtyPaths.has(node.path);
      return (
        <button
          key={node.path}
          type="button"
          onClick={() => void openFile(node.path)}
          title={node.path}
          style={{ paddingLeft: `${padLeft + 16}px` }}
          className={`w-full pr-2.5 py-1 flex items-center gap-1.5 text-left text-xs cursor-pointer transition-colors ${
            selected
              ? 'bg-[var(--accent-soft)] text-[var(--text-primary)] font-medium'
              : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
          }`}
        >
          {renderFileIcon(node.name)}
          <span className="truncate flex-1">{node.name}</span>
          {dirty && (
            <span
              title={tr('有未保存修改', 'Unsaved changes')}
              className="w-1.5 h-1.5 rounded-full bg-[#f0c674] shrink-0"
            />
          )}
        </button>
      );
    });
  };

  return (
    <div className="flex h-full min-h-0 bg-[var(--bg-deep)] text-[var(--text-primary)]">
      {/* Left File Explorer */}
      <div className="w-[260px] shrink-0 flex flex-col min-h-0 bg-[var(--bg-sidebar)] border-r border-[var(--border-subtle)]">
        {/* Explorer Header */}
        <div className="shrink-0 px-2.5 py-2 border-b border-[var(--border-subtle)] space-y-1.5">
          <div className="flex items-center justify-between gap-1">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)] truncate">
              {tr('项目文件', 'Project Files')}
            </span>
            <div className="flex items-center gap-0.5">
              <button
                type="button"
                onClick={() => {
                  setCreatingFile((v) => !v);
                  setCreateErr(null);
                }}
                title={tr('新建文件', 'New File')}
                className="p-1 rounded text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                <FilePlus className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setIncludeIgnored((v) => !v)}
                title={
                  includeIgnored
                    ? tr('隐藏 node_modules / dist 等目录', 'Hide ignored directories')
                    : tr('显示 node_modules / dist 等目录', 'Show ignored directories')
                }
                className={`p-1 rounded cursor-pointer ${
                  includeIgnored
                    ? 'bg-[var(--accent-soft)] text-[var(--accent-text)]'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                }`}
              >
                {includeIgnored ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
              </button>
              <button
                type="button"
                onClick={() => void loadTree(includeIgnored)}
                title={tr('刷新文件树', 'Refresh Tree')}
                className="p-1 rounded text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${treeLoading ? 'animate-spin' : ''}`} />
              </button>
              <button
                type="button"
                onClick={() => void openFolder()}
                title={tr(`打开文件夹：${service.cwd}`, `Open folder: ${service.cwd}`)}
                className="p-1 rounded text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                <FolderOpen className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          {/* Filter Input */}
          <div className="flex items-center gap-1.5 px-2 h-7 rounded-md bg-[var(--bg-input)] border border-[var(--border-subtle)] focus-within:border-[var(--accent)]">
            <Search className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
            <input
              value={treeQuery}
              onChange={(e) => setTreeQuery(e.target.value)}
              placeholder={tr('筛选文件名或路径...', 'Filter files...')}
              className="bg-transparent text-xs text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none flex-1 min-w-0"
            />
            {treeQuery && (
              <button
                type="button"
                onClick={() => setTreeQuery('')}
                className="text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>

          {/* Inline New File Form */}
          {creatingFile && (
            <form onSubmit={(e) => void handleCreateFileSubmit(e)} className="space-y-1 pt-0.5">
              <div className="flex items-center gap-1">
                <input
                  autoFocus
                  value={newFilePath}
                  onChange={(e) => setNewFilePath(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      setCreatingFile(false);
                      setCreateErr(null);
                    }
                  }}
                  placeholder={tr('如 .env.local 或 src/a.ts', 'e.g. .env.local')}
                  className="flex-1 min-w-0 px-2 h-6.5 rounded bg-[var(--bg-input)] border border-[var(--accent)] text-xs text-[var(--text-primary)] outline-none font-mono"
                />
                <button
                  type="submit"
                  className="px-2 h-6.5 rounded bg-[#3574f0] hover:bg-[#4582f7] text-white text-[11px] font-medium cursor-pointer"
                >
                  {tr('创建', 'Add')}
                </button>
              </div>
              {createErr && <div className="text-[11px] text-[#ff8b96]">{createErr}</div>}
            </form>
          )}
        </div>

        {/* File Tree Body */}
        <div className="flex-1 min-h-0 overflow-y-auto py-1">
          {treeQuery.trim() ? (
            filterLoading && filteredFiles.length === 0 ? (
              <div className="flex items-center justify-center gap-2 py-8 text-xs text-[var(--text-muted)]">
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>{tr('正在全项目检索文件...', 'Searching project files...')}</span>
              </div>
            ) : filteredFiles.length === 0 ? (
              <div className="px-3 py-8 text-center text-xs text-[var(--text-muted)]">
                {tr('没有匹配的文件', 'No matching files')}
              </div>
            ) : (
              <div>
                {filteredFiles.map((item) => {
                  const selected = activePath === item.path;
                  const dirty = dirtyPaths.has(item.path);
                  const dirPart = item.path.includes('/')
                    ? item.path.slice(0, item.path.lastIndexOf('/'))
                    : '';
                  return (
                    <button
                      key={item.path}
                      type="button"
                      onClick={() => void openFile(item.path)}
                      title={item.path}
                      className={`w-full px-2.5 py-1.5 flex items-start gap-1.5 text-left text-xs cursor-pointer transition-colors ${
                        selected
                          ? 'bg-[var(--accent-soft)] text-[var(--text-primary)] font-medium'
                          : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                      }`}
                    >
                      <span className="mt-0.5">{renderFileIcon(item.fileName)}</span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate flex-1">{item.fileName}</span>
                          {dirty && (
                            <span
                              title={tr('有未保存修改', 'Unsaved changes')}
                              className="w-1.5 h-1.5 rounded-full bg-[#f0c674] shrink-0"
                            />
                          )}
                        </div>
                        {dirPart && (
                          <div className="text-[10.5px] font-mono text-[var(--text-muted)] truncate">
                            {dirPart}
                          </div>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            )
          ) : treeLoading && rootEntries.length === 0 ? (
            <div className="flex items-center justify-center gap-2 py-8 text-xs text-[var(--text-muted)]">
              <Loader2 className="w-4 h-4 animate-spin" />
              <span>{tr('正在加载文件列表...', 'Loading files...')}</span>
            </div>
          ) : treeError ? (
            <div className="p-3 text-xs text-[#ff8b96] space-y-2">
              <div className="flex items-start gap-1.5">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span className="break-all">{treeError}</span>
              </div>
              <button
                type="button"
                onClick={() => void loadTree(includeIgnored)}
                className="px-2 py-1 rounded bg-[var(--bg-elevated)] hover:bg-[var(--bg-hover)] text-[var(--text-primary)] cursor-pointer"
              >
                {tr('重试', 'Retry')}
              </button>
            </div>
          ) : rootEntries.length === 0 ? (
            <div className="px-3 py-8 text-center text-xs text-[var(--text-muted)]">
              {tr('该目录为空', 'Directory is empty')}
            </div>
          ) : (
            renderTreeNodes(rootEntries, 0)
          )}
        </div>
      </div>

      {/* Right Editor Area */}
      <div className="flex-1 min-w-0 flex flex-col min-h-0">
        {/* Open File Tabs Bar */}
        {tabs.length > 0 && (
          <div className="shrink-0 flex items-center overflow-x-auto bg-[var(--bg-panel)] border-b border-[var(--border-subtle)]">
            {tabs.map((tab) => {
              const selected = tab.path === activePath;
              const dirty = dirtyPaths.has(tab.path);
              return (
                <div
                  key={tab.path}
                  onClick={() => setActivePath(tab.path)}
                  onContextMenu={(e) => handleTabContextMenu(e, tab.path)}
                  onMouseDown={(e) => {
                    if (e.button === 1) {
                      e.preventDefault();
                      closeTab(tab.path);
                    }
                  }}
                  title={tab.path}
                  className={`group flex items-center gap-1.5 px-3 h-8 text-xs border-r border-[var(--border-subtle)] border-t-2 cursor-pointer shrink-0 select-none transition-colors ${
                    selected
                      ? 'bg-[var(--bg-deep)] text-[var(--text-primary)] font-medium border-t-[var(--accent)]'
                      : 'border-t-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                  }`}
                >
                  {renderFileIcon(tab.name)}
                  <span className="max-w-[160px] truncate">{tab.name}</span>
                  {dirty && (
                    <span className="w-1.5 h-1.5 rounded-full bg-[#f0c674] shrink-0" />
                  )}
                  <button
                    type="button"
                    onClick={(e) => closeTab(tab.path, e)}
                    title={tr('关闭标签', 'Close')}
                    className="p-0.5 rounded opacity-60 hover:opacity-100 hover:bg-[var(--bg-hover)] cursor-pointer"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
              );
            })}
          </div>
        )}

        {!activeTab ? (
          /* Empty State with Quick Config Access */
          <div className="flex-1 flex flex-col items-center justify-center p-6 text-center gap-4 overflow-auto bg-[#181a1f]">
            <div className="w-12 h-12 rounded-2xl bg-[#21242c] border border-white/[0.08] flex items-center justify-center shadow-[var(--card-shadow)]">
              <FileCode2 className="w-6 h-6 text-[#70b8ff]" />
            </div>
            <div className="space-y-1 max-w-md">
              <div className="text-sm font-medium text-white">
                {tr('选择左侧文件直接编辑', 'Select a file to edit')}
              </div>
              <div className="text-xs text-[#9aa0ae]">
                {tr(
                  '支持直接修改配置文件或源码，按 Ctrl+S 立即保存，无需离开 ServiceDeck。',
                  'Edit configs or source files directly inside ServiceDeck and press Ctrl+S to save.'
                )}
              </div>
            </div>

            {quickAccessFiles.length > 0 && (
              <div className="w-full max-w-lg space-y-2 pt-2">
                <div className="text-[11px] font-medium text-[#7c8393] uppercase tracking-wider">
                  {tr('常用文件快速打开', 'Quick Open')}
                </div>
                <div className="grid grid-cols-2 gap-2">
                  {quickAccessFiles.map((f) => (
                    <button
                      key={f.path}
                      type="button"
                      onClick={() => void openFile(f.path)}
                      className="px-3 py-2 rounded-xl bg-[#21242c] hover:bg-[#2c303b] border border-white/[0.08] flex items-center gap-2 text-left cursor-pointer transition-colors"
                    >
                      {renderFileIcon(f.name)}
                      <div className="min-w-0 flex-1">
                        <div className="text-xs font-medium text-[#e6e8ee] truncate">
                          {f.name}
                        </div>
                        <div className="text-[10.5px] text-[#7c8393] truncate font-mono">
                          {f.path}
                        </div>
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        ) : (
          <>
            {/* Editor Action Toolbar */}
            <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 bg-[var(--bg-panel)] border-b border-[var(--border-subtle)]">
              <div className="flex items-center gap-2 min-w-0 text-xs">
                <span className="font-mono text-[var(--text-primary)] truncate" title={activeTab.path}>
                  {activeTab.path}
                </span>
                {!activeTab.loading && !activeTab.error && (
                  <span className="text-[11px] text-[var(--text-muted)] font-mono shrink-0">
                    {!activeTab.isBinary && (
                      <span className="px-1.5 py-[1px] mr-1.5 rounded bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-[10px] text-[var(--accent-text)]">
                        {syntaxLang.label}
                      </span>
                    )}
                    {formatFileSize(activeTab.size)}
                    {!activeTab.isBinary && ` · ${lineCount} ${tr('行', 'lines')}`}
                    {activeTab.encoding && ` · ${activeTab.encoding.toUpperCase()}`}
                  </span>
                )}
                {isDirty && (
                  <span className="px-1.5 py-0.2 rounded bg-[#f0c674]/18 text-[#f0c674] text-[10.5px] font-medium shrink-0">
                    {tr('未保存', 'Modified')}
                  </span>
                )}
                {justSavedPath === activeTab.path && !isDirty && (
                  <span className="inline-flex items-center gap-1 text-[11px] text-[#4ade80] shrink-0">
                    <Check className="w-3 h-3" />
                    {tr('已保存', 'Saved')}
                  </span>
                )}
              </div>

              <div className="flex items-center gap-1 shrink-0">
                {!activeTab.isBinary && !activeTab.error && (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        setFindOpen((v) => !v);
                        if (!findOpen) {
                          requestAnimationFrame(() => findInputRef.current?.focus());
                        }
                      }}
                      title={tr('文件内查找 (Ctrl+F)', 'Find in File (Ctrl+F)')}
                      className={`p-1.5 h-7 rounded cursor-pointer border ${
                        findOpen
                          ? 'bg-[var(--accent-soft)] border-[var(--accent)] text-[var(--accent-text)]'
                          : 'border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      <Search className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setSoftWrap((v) => !v)}
                      title={tr('自动换行', 'Toggle Soft-Wrap')}
                      className={`p-1.5 h-7 rounded cursor-pointer border ${
                        softWrap
                          ? 'bg-[var(--accent-soft)] border-[var(--accent)] text-[var(--accent-text)]'
                          : 'border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      <WrapText className="w-3.5 h-3.5" />
                    </button>
                    {isDirty && (
                      <button
                        type="button"
                        onClick={() =>
                          setTabs((prev) =>
                            prev.map((t) =>
                              t.path === activeTab.path ? { ...t, content: t.savedContent, reloading: false } : t
                            )
                          )
                        }
                        title={tr('还原未保存的修改', 'Revert Changes')}
                        className="px-2 h-7 rounded text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] inline-flex items-center gap-1 cursor-pointer"
                      >
                        <Undo2 className="w-3.5 h-3.5" />
                        <span>{tr('还原', 'Revert')}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={saving || activeTab.loading || activeTab.reloading}
                      onClick={() => void openFile(activeTab.path, true)}
                      title={tr('从磁盘重新加载', 'Reload from Disk')}
                      className="p-1.5 h-7 rounded text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                    >
                      <RefreshCw
                        className={`w-3.5 h-3.5 ${
                          activeTab.loading || activeTab.reloading ? 'animate-spin' : ''
                        }`}
                      />
                    </button>
                    <button
                      type="button"
                      disabled={saving || !isDirty}
                      onClick={() => void saveActiveTab(false)}
                      title={tr('保存文件 (Ctrl+S)', 'Save File (Ctrl+S)')}
                      className="px-2.5 h-7 rounded-md bg-[#3574f0] hover:bg-[#4582f7] disabled:opacity-40 disabled:cursor-not-allowed text-white text-xs font-medium inline-flex items-center gap-1 cursor-pointer transition-colors"
                    >
                      {saving ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Save className="w-3.5 h-3.5" />
                      )}
                      <span>{tr('保存', 'Save')}</span>
                    </button>
                    {isRunning && onRestartService && (
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => void saveActiveTab(true)}
                        title={tr('保存当前修改并立即重启该服务', 'Save and Restart Service')}
                        className="px-2.5 h-7 rounded-md bg-[#2a3f2d] hover:bg-[#35523a] border border-[#57965c]/45 disabled:opacity-40 text-[#86efac] text-xs font-medium inline-flex items-center gap-1 cursor-pointer transition-colors"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        <span>{tr('保存并重启', 'Save & Restart')}</span>
                      </button>
                    )}
                  </>
                )}
              </div>
            </div>

            {/* In-File Find Bar */}
            {findOpen && !activeTab.isBinary && !activeTab.error && (
              <div className="shrink-0 flex items-center gap-1.5 px-3 py-1.5 bg-[var(--bg-sidebar)] border-b border-[var(--border-subtle)] text-xs">
                <Search className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
                <input
                  ref={findInputRef}
                  value={findQuery}
                  onChange={(e) => {
                    setFindQuery(e.target.value);
                    setFindMatchIdx(0);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      jumpToFindMatch(e.shiftKey ? findMatchIdx - 1 : findMatchIdx + 1);
                    } else if (e.key === 'Escape') {
                      setFindOpen(false);
                      textareaRef.current?.focus();
                    }
                  }}
                  placeholder={tr('在当前文件中查找...', 'Find in file...')}
                  className="w-64 px-2 h-6.5 rounded bg-[var(--bg-input)] border border-[var(--border-subtle)] focus:border-[var(--accent)] text-xs text-[var(--text-primary)] outline-none"
                />
                <span className="text-[11px] text-[var(--text-muted)] tabular-nums min-w-[44px]">
                  {findQuery
                    ? findMatches.length > 0
                      ? `${Math.min(findMatchIdx + 1, findMatches.length)}/${findMatches.length}`
                      : '0/0'
                    : ''}
                </span>
                <button
                  type="button"
                  disabled={findMatches.length === 0}
                  onClick={() => jumpToFindMatch(findMatchIdx - 1)}
                  className="p-1 rounded hover:bg-[var(--bg-hover)] disabled:opacity-30 cursor-pointer"
                >
                  <ChevronUp className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  disabled={findMatches.length === 0}
                  onClick={() => jumpToFindMatch(findMatchIdx + 1)}
                  className="p-1 rounded hover:bg-[var(--bg-hover)] disabled:opacity-30 cursor-pointer"
                >
                  <ChevronDown className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setFindOpen(false);
                    textareaRef.current?.focus();
                  }}
                  className="p-1 rounded hover:bg-[var(--bg-hover)] text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {/* Editor Body */}
            <div className="flex-1 min-h-0 relative flex overflow-hidden bg-[var(--bg-deep)]">
              {activeTab.loading ? (
                <div className="flex-1 flex items-center justify-center gap-2 text-xs text-[var(--text-muted)]">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>{tr('正在读取文件...', 'Loading file...')}</span>
                </div>
              ) : activeTab.error ? (
                <div className="flex-1 flex flex-col items-center justify-center gap-2 p-6 text-center">
                  <AlertTriangle className="w-7 h-7 text-[#ff8b96]" />
                  <div className="text-xs text-[#ff8b96] max-w-md break-all">{activeTab.error}</div>
                </div>
              ) : activeTab.isBinary ? (
                <div className="flex-1 flex flex-col items-center justify-center gap-3 p-6 text-center">
                  <AlertTriangle className="w-7 h-7 text-[#f0c674]" />
                  <div className="text-sm font-medium text-[var(--text-primary)]">
                    {tr('二进制文件无法在文本编辑器中打开', 'Binary file cannot be edited as text')}
                  </div>
                  <div className="text-xs text-[var(--text-secondary)] font-mono">
                    {activeTab.path} ({formatFileSize(activeTab.size)})
                  </div>
                  <button
                    type="button"
                    onClick={() => void openFolder(activeTab.path)}
                    className="px-3 py-1.5 rounded-lg bg-[var(--bg-panel)] hover:bg-[var(--bg-hover)] border border-[var(--border-strong)] text-xs text-[var(--text-primary)] inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <FolderOpen className="w-3.5 h-3.5" />
                    {tr('打开所在文件夹', 'Open Containing Folder')}
                  </button>
                </div>
              ) : (
                <>
                  {/* Synchronized Line-Number Gutter (hidden in soft-wrap mode to stay aligned) */}
                  {!softWrap && (
                    <div
                      ref={gutterRef}
                      aria-hidden="true"
                      style={{
                        fontSize: `${fontSize}px`,
                        lineHeight: `${lineHeightPx}px`,
                        paddingTop: `${EDITOR_PAD_TOP}px`,
                        paddingBottom: `${EDITOR_PAD_BOTTOM + EDITOR_BACKDROP_EXTRA}px`,
                      }}
                      className="shrink-0 w-12 pr-2.5 pl-1 text-right font-mono-log text-[var(--text-muted)] bg-[var(--bg-sidebar)]/50 border-r border-[var(--border-subtle)] select-none overflow-hidden"
                    >
                      {Array.from({ length: lineCount }, (_, i) => {
                        const ln = i + 1;
                        const isCur = ln === cursorLine;
                        return (
                          <div
                            key={i}
                            onClick={() => setCursorLine(ln)}
                            className={`cursor-pointer ${
                              isCur ? 'text-[#70b8ff] font-semibold' : ''
                            }`}
                          >
                            {ln}
                          </div>
                        );
                      })}
                    </div>
                  )}
                  <div
                    ref={editorContainerRef}
                    className="relative flex-1 min-w-0 h-full overflow-hidden"
                  >
                    {/* Hidden single-line text width probe for pixel-accurate inline blame positioning */}
                    <span
                      ref={measureSpanRef}
                      aria-hidden="true"
                      style={{
                        fontSize: `${fontSize}px`,
                        lineHeight: `${lineHeightPx}px`,
                        tabSize: 2,
                      }}
                      className="code-editor-layer pointer-events-none invisible fixed -top-[9999px] -left-[9999px] whitespace-pre font-mono-log"
                    />
                    {/* Syntax Highlight Backdrop (pixel-aligned with textarea) */}
                    <pre
                      ref={highlightRef}
                      aria-hidden="true"
                      style={{
                        fontSize: `${fontSize}px`,
                        lineHeight: `${lineHeightPx}px`,
                        tabSize: 2,
                        paddingTop: `${EDITOR_PAD_TOP}px`,
                        paddingRight: `${softWrap ? EDITOR_PAD_X : EDITOR_PAD_X + EDITOR_BACKDROP_EXTRA}px`,
                        paddingBottom: `${EDITOR_PAD_BOTTOM + EDITOR_BACKDROP_EXTRA}px`,
                        paddingLeft: `${EDITOR_PAD_X}px`,
                      }}
                      className={`code-editor-layer pointer-events-none absolute inset-0 m-0 border-0 font-mono-log text-[var(--text-primary)] ${
                        softWrap
                          ? 'whitespace-pre-wrap break-words overflow-y-scroll overflow-x-hidden'
                          : 'whitespace-pre overflow-hidden'
                      }`}
                      dangerouslySetInnerHTML={{ __html: `${highlightedHtml}\n` }}
                    />
                    {/* IDEA / GitLens style inline Git Blame overlay (zero layout shift) */}
                    {showInlineBlame && lineBlame.data && (
                      <div
                        ref={blameOverlayRef}
                        style={{
                          height: `${lineHeightPx}px`,
                          lineHeight: `${lineHeightPx}px`,
                          fontSize: `${Math.max(11, fontSize - 1)}px`,
                          willChange: 'transform',
                        }}
                        className="pointer-events-none absolute top-0 left-0 z-20 flex items-center overflow-hidden"
                      >
                        <GitBlameInlineTag
                          blame={lineBlame.data}
                          line={cursorLine}
                          onShowToast={onShowToast}
                        />
                      </div>
                    )}
                    {/* Interactive Transparent Textarea Overlay */}
                    <textarea
                      ref={textareaRef}
                      value={activeTab.content}
                      spellCheck={false}
                      autoCorrect="off"
                      autoCapitalize="off"
                      wrap={softWrap ? 'soft' : 'off'}
                      onScroll={syncEditorScroll}
                      onClick={(e) => syncCursorLineFromTextarea(e.currentTarget)}
                      onKeyUp={(e) => syncCursorLineFromTextarea(e.currentTarget)}
                      onSelect={(e) => syncCursorLineFromTextarea(e.currentTarget)}
                      onChange={(e) => {
                        const nextVal = e.target.value;
                        const nextSel = e.target.selectionStart;
                        setTabs((prev) =>
                          prev.map((t) =>
                            t.path === activeTab.path ? { ...t, content: nextVal, reloading: false } : t
                          )
                        );
                        setCursorLine(getLineFromOffset(nextVal, nextSel));
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Tab') {
                          e.preventDefault();
                          const ta = e.currentTarget;
                          const start = ta.selectionStart;
                          const end = ta.selectionEnd;
                          const val = activeTab.content;
                          const nextVal = `${val.slice(0, start)}  ${val.slice(end)}`;
                          setTabs((prev) =>
                            prev.map((t) =>
                              t.path === activeTab.path ? { ...t, content: nextVal, reloading: false } : t
                            )
                          );
                          requestAnimationFrame(() => {
                            ta.selectionStart = ta.selectionEnd = start + 2;
                          });
                        }
                      }}
                      style={{
                        fontSize: `${fontSize}px`,
                        lineHeight: `${lineHeightPx}px`,
                        tabSize: 2,
                        paddingTop: `${EDITOR_PAD_TOP}px`,
                        paddingRight: `${EDITOR_PAD_X}px`,
                        paddingBottom: `${EDITOR_PAD_BOTTOM}px`,
                        paddingLeft: `${EDITOR_PAD_X}px`,
                      }}
                      className={`code-editor-layer code-editor-textarea relative z-10 w-full h-full resize-none border-0 bg-transparent font-mono-log text-transparent caret-[var(--text-primary)] selection:bg-[#3574f0]/35 outline-none ${
                        softWrap
                          ? 'whitespace-pre-wrap break-words overflow-y-scroll overflow-x-hidden'
                          : 'whitespace-pre overflow-auto'
                      }`}
                    />
                  </div>
                </>
              )}
            </div>
          </>
        )}
      </div>

      {/* Open File Tab Right-Click Context Menu (portaled to body so viewport coordinates are always exact) */}
      {tabMenu &&
        createPortal(
          (() => {
            const idx = tabs.findIndex((t) => t.path === tabMenu.path);
            const hasLeft = idx > 0;
            const hasRight = idx !== -1 && idx < tabs.length - 1;
            const hasOthers = tabs.length > 1;
            return (
              <div
                ref={tabMenuRef}
                role="menu"
                style={{ left: `${tabMenu.x}px`, top: `${tabMenu.y}px` }}
                onContextMenu={(e) => e.preventDefault()}
                className="sd-popover-enter fixed z-[9999] min-w-[196px] py-1 rounded-xl bg-[var(--bg-panel)] border border-[var(--border-strong)] shadow-xl shadow-black/40 text-xs text-[var(--text-primary)] select-none"
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const target = tabMenu.path;
                    setTabMenu(null);
                    closeTab(target);
                  }}
                  className="w-full px-3 py-1.5 flex items-center gap-2 text-left hover:bg-[var(--bg-hover)] cursor-pointer transition-colors"
                >
                  <X className="w-3.5 h-3.5 text-[var(--text-secondary)] shrink-0" />
                  <span>{tr('关闭当前', 'Close')}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  disabled={!hasOthers}
                  onClick={() => {
                    const target = tabMenu.path;
                    setTabMenu(null);
                    closeTabsBulk('others', target);
                  }}
                  className="w-full px-3 py-1.5 flex items-center gap-2 text-left hover:bg-[var(--bg-hover)] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer transition-colors"
                >
                  <Check className="w-3.5 h-3.5 text-[var(--text-secondary)] shrink-0" />
                  <span>{tr('保留当前（关闭其他）', 'Keep Current (Close Others)')}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  disabled={!hasLeft}
                  onClick={() => {
                    const target = tabMenu.path;
                    setTabMenu(null);
                    closeTabsBulk('left', target);
                  }}
                  className="w-full px-3 py-1.5 flex items-center gap-2 text-left hover:bg-[var(--bg-hover)] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer transition-colors"
                >
                  <ArrowLeftToLine className="w-3.5 h-3.5 text-[var(--text-secondary)] shrink-0" />
                  <span>{tr('关闭左边', 'Close to the Left')}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  disabled={!hasRight}
                  onClick={() => {
                    const target = tabMenu.path;
                    setTabMenu(null);
                    closeTabsBulk('right', target);
                  }}
                  className="w-full px-3 py-1.5 flex items-center gap-2 text-left hover:bg-[var(--bg-hover)] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer transition-colors"
                >
                  <ArrowRightToLine className="w-3.5 h-3.5 text-[var(--text-secondary)] shrink-0" />
                  <span>{tr('关闭右边', 'Close to the Right')}</span>
                </button>
                <div className="my-1 border-t border-[var(--border-subtle)]" />
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const target = tabMenu.path;
                    setTabMenu(null);
                    closeTabsBulk('all', target);
                  }}
                  className="w-full px-3 py-1.5 flex items-center gap-2 text-left text-[#f75464] hover:bg-[#f75464]/15 cursor-pointer transition-colors"
                >
                  <XCircle className="w-3.5 h-3.5 shrink-0" />
                  <span>{tr('全部关闭', 'Close All')}</span>
                </button>
                <div className="my-1 border-t border-[var(--border-subtle)]" />
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const target = tabMenu.path;
                    setTabMenu(null);
                    void navigator.clipboard.writeText(target);
                    onShowToast?.(tr(`已复制路径: ${target}`, `Copied path: ${target}`));
                  }}
                  className="w-full px-3 py-1.5 flex items-center gap-2 text-left hover:bg-[var(--bg-hover)] cursor-pointer transition-colors"
                >
                  <Copy className="w-3.5 h-3.5 text-[var(--text-secondary)] shrink-0" />
                  <span>{tr('复制相对路径', 'Copy Relative Path')}</span>
                </button>
              </div>
            );
          })(),
          document.body
        )}
    </div>
  );
};
