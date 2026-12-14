import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  Copy,
  Eye,
  EyeOff,
  FileCode2,
  FileJson,
  FileSearch,
  FileText,
  Filter,
  GitCommitHorizontal,
  Loader2,
  Regex,
  Route,
  Search,
  User,
  WholeWord,
  X,
} from 'lucide-react';
import type {
  AppConfig,
  WorkspaceFileContentResponse,
  WorkspaceLineBlameResponse,
  WorkspaceSearchMatch,
  WorkspaceSearchMode,
} from '../../shared/types';
import { api } from '../lib/api';
import { useI18n } from '../lib/i18n';
import { detectSyntaxLanguage, highlightCodeToHtml } from '../lib/syntaxHighlight';
import type { ActiveTarget } from './TopRunBar';

export interface CodeNavigationTarget {
  serviceId: string;
  path: string;
  line?: number;
  column?: number;
  matchLength?: number;
}

type SearchScope = 'service' | 'group' | 'all';

interface GlobalCodeSearchModalProps {
  config: AppConfig;
  activeTarget: ActiveTarget;
  initialMode?: WorkspaceSearchMode;
  initialQuery?: string;
  fontSize?: number;
  onClose: () => void;
  onOpenLocation: (loc: CodeNavigationTarget) => void;
  onShowToast?: (msg: string) => void;
}

const HTTP_METHODS = ['ALL', 'GET', 'POST', 'PUT', 'DELETE', 'PATCH'] as const;

function methodBadgeStyle(method?: string): string {
  const m = (method || 'ANY').toUpperCase();
  if (m === 'GET') return 'bg-[#2a3f2d] text-[#86efac] border-[#57965c]/45';
  if (m === 'POST') return 'bg-[#1f3250] text-[#70b8ff] border-[#3574f0]/45';
  if (m === 'PUT') return 'bg-[#42341d] text-[#f0c674] border-[#e5c07b]/45';
  if (m === 'DELETE') return 'bg-[#472229] text-[#ff8b96] border-[#f75464]/45';
  if (m === 'PATCH') return 'bg-[#362547] text-[#d8b4fe] border-[#c084fc]/45';
  if (m === 'USE') return 'bg-[#253542] text-[#67e8f9] border-[#22d3ee]/40';
  return 'bg-[var(--surface-3)] text-[var(--text-secondary)] border-[var(--border-subtle)]';
}

function formatSize(bytes?: number): string {
  if (bytes == null) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatBlameDate(ms?: number): { relative: string; full: string } {
  if (!ms) return { relative: '', full: '' };
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  const full = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(
    d.getHours()
  )}:${pad(d.getMinutes())}`;
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  let relative = full.slice(0, 10);
  if (diffSec < 60) relative = '刚刚';
  else if (diffSec < 3600) relative = `${Math.floor(diffSec / 60)} 分钟前`;
  else if (diffSec < 86400) relative = `${Math.floor(diffSec / 3600)} 小时前`;
  else if (diffSec < 86400 * 30) relative = `${Math.floor(diffSec / 86400)} 天前`;
  else if (diffSec < 86400 * 365) relative = `${Math.floor(diffSec / (86400 * 30))} 个月前`;
  else relative = `${Math.floor(diffSec / (86400 * 365))} 年前`;
  return { relative, full };
}

function renderFileIcon(name: string) {
  const lower = name.toLowerCase();
  if (lower.endsWith('.json') || lower.endsWith('.jsonc')) {
    return <FileJson className="w-3.5 h-3.5 shrink-0 text-[#f0c674]" />;
  }
  if (
    /\.(ts|tsx|js|jsx|mjs|cjs|java|kt|rs|py|go|vue|yml|yaml|xml|html|css|scss|php|cs|rb)$/.test(
      lower
    )
  ) {
    return <FileCode2 className="w-3.5 h-3.5 shrink-0 text-[#56a8f5]" />;
  }
  return <FileText className="w-3.5 h-3.5 shrink-0 text-[var(--text-secondary)]" />;
}

function renderHighlightedSnippet(text: string, col?: number, len?: number): React.ReactNode {
  if (!text) return null;
  if (!col || !len || col < 1 || len < 1) {
    return <span>{text}</span>;
  }
  const start = Math.max(0, Math.min(text.length, col - 1));
  const end = Math.max(start, Math.min(text.length, start + len));
  if (start === end) return <span>{text}</span>;
  return (
    <>
      <span>{text.slice(0, start)}</span>
      <mark className="px-0.5 rounded bg-[#f0c674]/30 text-[#fde68a] font-semibold">
        {text.slice(start, end)}
      </mark>
      <span>{text.slice(end)}</span>
    </>
  );
}

export const GlobalCodeSearchModal: React.FC<GlobalCodeSearchModalProps> = ({
  config,
  activeTarget,
  initialMode = 'text',
  initialQuery = '',
  fontSize = 13,
  onClose,
  onOpenLocation,
  onShowToast,
}) => {
  const { tr } = useI18n();

  const currentService = useMemo(
    () =>
      activeTarget?.kind === 'service'
        ? config.services.find((s) => s.id === activeTarget.id) || null
        : null,
    [activeTarget, config.services]
  );

  const currentGroup = useMemo(() => {
    if (activeTarget?.kind === 'group') {
      return config.groups.find((g) => g.id === activeTarget.id) || null;
    }
    if (activeTarget?.kind === 'service') {
      return (
        config.groups.find((g) => g.items.some((it) => it.serviceId === activeTarget.id)) || null
      );
    }
    return null;
  }, [activeTarget, config.groups]);

  const [mode, setMode] = useState<WorkspaceSearchMode>(initialMode);
  const [scope, setScope] = useState<SearchScope>(() => {
    if (activeTarget?.kind === 'service') return 'service';
    if (activeTarget?.kind === 'group') return 'group';
    return 'all';
  });
  const [query, setQuery] = useState(initialQuery);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [useRegex, setUseRegex] = useState(false);
  const [fileMask, setFileMask] = useState('');
  const [includeIgnored, setIncludeIgnored] = useState(false);
  const [httpMethod, setHttpMethod] = useState<(typeof HTTP_METHODS)[number]>('ALL');

  const [matches, setMatches] = useState<WorkspaceSearchMatch[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [meta, setMeta] = useState<{
    truncated: boolean;
    scannedFiles: number;
    scannedServices: number;
    durationMs: number;
  } | null>(null);
  const [selectedIdx, setSelectedIdx] = useState(0);

  // Live preview state + simple in-modal file cache
  const previewCacheRef = useRef<Map<string, WorkspaceFileContentResponse>>(new Map());
  const [previewState, setPreviewState] = useState<{
    key: string;
    loading: boolean;
    data: WorkspaceFileContentResponse | null;
    error: string | null;
  }>({ key: '', loading: false, data: null, error: null });

  // Single-line Git Blame state + cache (for inspected line in preview)
  const [inspectedLine, setInspectedLine] = useState<number | null>(null);
  const blameCacheRef = useRef<Map<string, WorkspaceLineBlameResponse>>(new Map());
  const [blameState, setBlameState] = useState<{
    line: number | null;
    loading: boolean;
    data: WorkspaceLineBlameResponse | null;
  }>({ line: null, loading: false, data: null });

  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const previewLineRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    if (initialQuery) {
      inputRef.current?.select();
    }
  }, [initialQuery]);

  const scopedServiceIds = useMemo<string[] | undefined>(() => {
    if (scope === 'service' && currentService) return [currentService.id];
    if (scope === 'group' && currentGroup) {
      const ids = currentGroup.items.map((it) => it.serviceId);
      return ids.length > 0 ? ids : undefined;
    }
    return undefined;
  }, [scope, currentService, currentGroup]);

  const showServiceBadge = useMemo(() => {
    if (scope === 'all') return config.services.length > 1;
    if (scope === 'group') return (scopedServiceIds?.length || 0) > 1;
    return false;
  }, [scope, config.services.length, scopedServiceIds]);

  // Execute debounced backend search
  useEffect(() => {
    const trimmed = query.trim();
    if (mode === 'text' && !trimmed) {
      setMatches([]);
      setError(null);
      setMeta(null);
      setLoading(false);
      return;
    }
    if (config.services.length === 0) {
      setMatches([]);
      setMeta(null);
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    const delay = trimmed ? 140 : 40;
    setLoading(true);
    setError(null);

    const timer = setTimeout(() => {
      void api
        .searchWorkspace(
          {
            mode,
            query,
            serviceIds: scopedServiceIds,
            caseSensitive,
            wholeWord,
            regex: useRegex,
            fileMask: fileMask.trim() || undefined,
            includeIgnored,
            httpMethod: mode === 'endpoints' && httpMethod !== 'ALL' ? httpMethod : undefined,
            maxResults: 200,
          },
          controller.signal
        )
        .then((res) => {
          if (controller.signal.aborted) return;
          setMatches(res.matches || []);
          setSelectedIdx(0);
          setMeta({
            truncated: res.truncated,
            scannedFiles: res.scannedFiles,
            scannedServices: res.scannedServices,
            durationMs: res.durationMs,
          });
          setError(null);
        })
        .catch((err: unknown) => {
          if (controller.signal.aborted) return;
          if (err instanceof DOMException && err.name === 'AbortError') return;
          setError(err instanceof Error ? err.message : String(err));
          setMatches([]);
          setMeta(null);
        })
        .finally(() => {
          if (!controller.signal.aborted) setLoading(false);
        });
    }, delay);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [
    mode,
    query,
    scopedServiceIds,
    caseSensitive,
    wholeWord,
    useRegex,
    fileMask,
    includeIgnored,
    httpMethod,
    config.services.length,
  ]);

  const selectedMatch = matches[selectedIdx] || null;
  const activePreviewLine = inspectedLine ?? selectedMatch?.line ?? null;

  // Reset clicked preview line when changing search result
  useEffect(() => {
    setInspectedLine(null);
  }, [selectedIdx, selectedMatch?.serviceId, selectedMatch?.path, selectedMatch?.line]);

  // Fetch single-line Git Blame for active preview line
  useEffect(() => {
    if (!selectedMatch || !activePreviewLine || activePreviewLine < 1) {
      setBlameState({ line: null, loading: false, data: null });
      return;
    }
    const cacheKey = `${selectedMatch.serviceId}::${selectedMatch.path}::${activePreviewLine}`;
    const cached = blameCacheRef.current.get(cacheKey);
    if (cached) {
      setBlameState({ line: activePreviewLine, loading: false, data: cached });
      return;
    }
    const controller = new AbortController();
    setBlameState({ line: activePreviewLine, loading: true, data: null });
    void api
      .getServiceFileLineBlame(
        selectedMatch.serviceId,
        selectedMatch.path,
        activePreviewLine,
        controller.signal
      )
      .then((res) => {
        if (controller.signal.aborted) return;
        if (blameCacheRef.current.size > 120) {
          const firstKey = blameCacheRef.current.keys().next().value;
          if (firstKey) blameCacheRef.current.delete(firstKey);
        }
        blameCacheRef.current.set(cacheKey, res);
        setBlameState({ line: activePreviewLine, loading: false, data: res });
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setBlameState({ line: activePreviewLine, loading: false, data: null });
        }
      });

    return () => {
      controller.abort();
    };
  }, [selectedMatch?.serviceId, selectedMatch?.path, activePreviewLine]);

  // Keep selected result row visible in left list
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-idx="${selectedIdx}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [selectedIdx]);

  // Load live preview file content for selected match
  useEffect(() => {
    if (!selectedMatch) {
      setPreviewState({ key: '', loading: false, data: null, error: null });
      return;
    }
    const cacheKey = `${selectedMatch.serviceId}::${selectedMatch.path}`;
    const cached = previewCacheRef.current.get(cacheKey);
    if (cached) {
      setPreviewState({ key: cacheKey, loading: false, data: cached, error: null });
      return;
    }
    let cancelled = false;
    setPreviewState({ key: cacheKey, loading: true, data: null, error: null });
    void api
      .getServiceFileContent(selectedMatch.serviceId, selectedMatch.path)
      .then((res) => {
        if (cancelled) return;
        if (previewCacheRef.current.size > 40) {
          const firstKey = previewCacheRef.current.keys().next().value;
          if (firstKey) previewCacheRef.current.delete(firstKey);
        }
        previewCacheRef.current.set(cacheKey, res);
        setPreviewState({ key: cacheKey, loading: false, data: res, error: null });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setPreviewState({
          key: cacheKey,
          loading: false,
          data: null,
          error: err instanceof Error ? err.message : String(err),
        });
      });

    return () => {
      cancelled = true;
    };
  }, [selectedMatch?.serviceId, selectedMatch?.path]);

  // Compute bounded preview slice centered around target line for smooth rendering on large files
  const previewSlice = useMemo(() => {
    const data = previewState.data;
    if (!data || data.isBinary || data.content == null) return null;
    const allLines = data.content.split('\n');
    const targetLine = selectedMatch?.line || 1;
    const WINDOW = 140;
    const startLine = Math.max(1, targetLine - WINDOW);
    const endLine = Math.min(allLines.length, targetLine + WINDOW);
    const lang = detectSyntaxLanguage(selectedMatch?.fileName || data.path);
    const slicedLines = allLines.slice(startLine - 1, endLine);
    const htmlLines = slicedLines.map((ln) => {
      const clean = ln.endsWith('\r') ? ln.slice(0, -1) : ln;
      return clean ? highlightCodeToHtml(clean, lang.id) : ' ';
    });
    return {
      startLine,
      endLine,
      totalLines: allLines.length,
      targetLine: selectedMatch?.line,
      langLabel: lang.label,
      htmlLines,
    };
  }, [previewState.data, selectedMatch?.line, selectedMatch?.fileName]);

  // Scroll preview pane to highlighted line
  useEffect(() => {
    if (!previewSlice?.targetLine) return;
    const id = requestAnimationFrame(() => {
      previewLineRef.current?.scrollIntoView({ block: 'center' });
    });
    return () => cancelAnimationFrame(id);
  }, [previewState.key, previewSlice?.targetLine, selectedIdx]);

  const openSelected = useCallback(
    (item: WorkspaceSearchMatch | null) => {
      if (!item) return;
      onOpenLocation({
        serviceId: item.serviceId,
        path: item.path,
        line: item.line,
        column: item.column,
        matchLength: item.matchLength,
      });
      onClose();
    },
    [onClose, onOpenLocation]
  );

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIdx((i) => (matches.length ? (i + 1) % matches.length : 0));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIdx((i) => (matches.length ? (i - 1 + matches.length) % matches.length : 0));
    } else if (e.key === 'Enter' && !e.shiftKey) {
      if (selectedMatch) {
        e.preventDefault();
        openSelected(selectedMatch);
      }
    } else if (e.altKey && e.key === '1') {
      e.preventDefault();
      setMode('text');
      inputRef.current?.focus();
    } else if (e.altKey && e.key === '2') {
      e.preventDefault();
      setMode('endpoints');
      inputRef.current?.focus();
    } else if (e.altKey && e.key === '3') {
      e.preventDefault();
      setMode('files');
      inputRef.current?.focus();
    }
  };

  const placeholderText =
    mode === 'text'
      ? tr(
          '输入关键字或正则全文搜索项目代码（如 orderNo、createOrder）...',
          'Find in files by keyword or regex...'
        )
      : mode === 'endpoints'
        ? tr(
            '输入接口路径、完整 URL 或关键字（如 /api/v1/order/123、POST /users）...',
            'Search API path, full URL, or keyword (e.g. /api/v1/order/123, POST /users)...'
          )
        : tr(
            '输入文件名或驼峰缩写快速定位（如 OrderCtrl、application.yml）...',
            'Go to file by name or camelCase (e.g. OrderCtrl, app.yml)...'
          );

  return (
    <div
      className="sd-modal-backdrop fixed inset-0 z-50 flex items-start justify-center pt-[6vh] px-4"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
        className="sd-modal-sheet w-full max-w-[1120px] h-[82vh] max-h-[820px] rounded-[20px] bg-[var(--bg-panel)] border border-[var(--border-strong)] shadow-2xl shadow-black/60 flex flex-col overflow-hidden text-[var(--text-primary)]"
      >
        {/* Top Row: Mode Switcher + Scope Switcher + Close */}
        <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 bg-[var(--bg-sidebar)] border-b border-[var(--border-subtle)]">
          {/* Mode Tabs */}
          <div className="flex items-center gap-1 p-0.5 rounded-xl bg-[var(--bg-deep)] border border-[var(--border-subtle)]">
            {(
              [
                {
                  id: 'text' as const,
                  label: tr('全文搜索', 'Find in Files'),
                  icon: <Search className="w-3.5 h-3.5" />,
                  hint: 'Alt+1',
                },
                {
                  id: 'endpoints' as const,
                  label: tr('接口路径', 'Endpoints'),
                  icon: <Route className="w-3.5 h-3.5" />,
                  hint: 'Alt+2',
                },
                {
                  id: 'files' as const,
                  label: tr('文件定位', 'Go to File'),
                  icon: <FileSearch className="w-3.5 h-3.5" />,
                  hint: 'Alt+3',
                },
              ] as const
            ).map((t) => {
              const active = mode === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => {
                    setMode(t.id);
                    inputRef.current?.focus();
                  }}
                  title={`${t.label} (${t.hint})`}
                  className={`px-3 h-7 rounded-lg text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer transition-colors ${
                    active
                      ? 'bg-[var(--accent)] text-white shadow-sm'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                  }`}
                >
                  {t.icon}
                  <span>{t.label}</span>
                </button>
              );
            })}
          </div>

          {/* Scope Pills & Close */}
          <div className="flex items-center gap-2">
            <div className="flex items-center gap-1 text-xs">
              <span className="text-[11px] text-[var(--text-muted)] mr-0.5">
                {tr('范围:', 'Scope:')}
              </span>
              {currentService && (
                <button
                  type="button"
                  onClick={() => setScope('service')}
                  title={currentService.cwd}
                  className={`px-2.5 h-6.5 rounded-full text-[11px] font-medium cursor-pointer transition-colors max-w-[160px] truncate ${
                    scope === 'service'
                      ? 'bg-[var(--primary-container)] text-[var(--on-primary-container)] border border-[var(--accent)]/40'
                      : 'bg-[var(--bg-deep)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] border border-[var(--border-subtle)]'
                  }`}
                >
                  {tr('当前服务', 'Service')}: {currentService.name}
                </button>
              )}
              {currentGroup && (
                <button
                  type="button"
                  onClick={() => setScope('group')}
                  className={`px-2.5 h-6.5 rounded-full text-[11px] font-medium cursor-pointer transition-colors max-w-[160px] truncate ${
                    scope === 'group'
                      ? 'bg-[var(--primary-container)] text-[var(--on-primary-container)] border border-[var(--accent)]/40'
                      : 'bg-[var(--bg-deep)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] border border-[var(--border-subtle)]'
                  }`}
                >
                  {tr('当前分组', 'Group')}: {currentGroup.name}
                </button>
              )}
              <button
                type="button"
                onClick={() => setScope('all')}
                className={`px-2.5 h-6.5 rounded-full text-[11px] font-medium cursor-pointer transition-colors ${
                  scope === 'all'
                    ? 'bg-[var(--primary-container)] text-[var(--on-primary-container)] border border-[var(--accent)]/40'
                    : 'bg-[var(--bg-deep)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] border border-[var(--border-subtle)]'
                }`}
              >
                {tr(`全部服务 (${config.services.length})`, `All (${config.services.length})`)}
              </button>
            </div>

            <button
              type="button"
              onClick={onClose}
              title="Esc"
              className="p-1 rounded-lg text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Search Input + Options Bar */}
        <div className="shrink-0 px-4 py-2.5 bg-[var(--bg-panel)] border-b border-[var(--border-subtle)] space-y-2">
          <div className="flex items-center gap-2 px-3 h-10 rounded-xl bg-[var(--bg-input)] border border-[var(--border-strong)] focus-within:border-[var(--accent)]">
            {loading ? (
              <Loader2 className="w-4 h-4 text-[var(--accent-text)] animate-spin shrink-0" />
            ) : mode === 'endpoints' ? (
              <Route className="w-4 h-4 text-[#56a8f5] shrink-0" />
            ) : mode === 'files' ? (
              <FileSearch className="w-4 h-4 text-[#f0c674] shrink-0" />
            ) : (
              <Search className="w-4 h-4 text-[#56a8f5] shrink-0" />
            )}
            <input
              ref={inputRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={placeholderText}
              className="flex-1 min-w-0 bg-transparent text-[13.5px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none font-mono"
            />
            {query && (
              <button
                type="button"
                onClick={() => {
                  setQuery('');
                  inputRef.current?.focus();
                }}
                className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}

            {/* Text Mode Toggles (IDEA Style Aa / W / .*) */}
            {mode === 'text' && (
              <div className="flex items-center gap-1 pl-1.5 border-l border-[var(--border-subtle)]">
                <button
                  type="button"
                  onClick={() => setCaseSensitive((v) => !v)}
                  title={tr('区分大小写', 'Match Case')}
                  className={`px-1.5 h-6.5 rounded text-[11px] font-mono font-semibold cursor-pointer border ${
                    caseSensitive
                      ? 'bg-[var(--accent-soft)] border-[var(--accent)] text-[var(--accent-text)]'
                      : 'border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                  }`}
                >
                  Aa
                </button>
                <button
                  type="button"
                  onClick={() => setWholeWord((v) => !v)}
                  title={tr('全词匹配', 'Match Whole Word')}
                  className={`px-1.5 h-6.5 rounded cursor-pointer border ${
                    wholeWord
                      ? 'bg-[var(--accent-soft)] border-[var(--accent)] text-[var(--accent-text)]'
                      : 'border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                  }`}
                >
                  <WholeWord className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setUseRegex((v) => !v)}
                  title={tr('正则表达式', 'Regular Expression')}
                  className={`px-1.5 h-6.5 rounded cursor-pointer border ${
                    useRegex
                      ? 'bg-[var(--accent-soft)] border-[var(--accent)] text-[var(--accent-text)]'
                      : 'border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                  }`}
                >
                  <Regex className="w-3.5 h-3.5" />
                </button>
              </div>
            )}
          </div>

          {/* Secondary Filter Bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              {mode === 'endpoints' && (
                <div className="flex items-center gap-1">
                  {HTTP_METHODS.map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setHttpMethod(m)}
                      className={`px-2 h-6 rounded-md text-[11px] font-mono font-semibold cursor-pointer border transition-colors ${
                        httpMethod === m
                          ? m === 'ALL'
                            ? 'bg-[var(--accent-soft)] border-[var(--accent)] text-[var(--accent-text)]'
                            : methodBadgeStyle(m)
                          : 'border-[var(--border-subtle)] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                      }`}
                    >
                      {m === 'ALL' ? tr('全部方法', 'ALL') : m}
                    </button>
                  ))}
                </div>
              )}

              {/* File Mask Filter */}
              <div className="flex items-center gap-1.5 px-2 h-6.5 rounded-lg bg-[var(--bg-deep)] border border-[var(--border-subtle)] focus-within:border-[var(--accent)]">
                <Filter className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
                <input
                  value={fileMask}
                  onChange={(e) => setFileMask(e.target.value)}
                  placeholder={tr('文件过滤: *.java, *.ts, !*.test.ts', 'Mask: *.java, *.ts')}
                  className="w-48 bg-transparent text-[11.5px] font-mono text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none"
                />
                {fileMask && (
                  <button
                    type="button"
                    onClick={() => setFileMask('')}
                    className="text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    <X className="w-3 h-3" />
                  </button>
                )}
              </div>

              <button
                type="button"
                onClick={() => setIncludeIgnored((v) => !v)}
                title={tr(
                  '是否包含 node_modules / dist / target 等忽略目录',
                  'Include ignored directories'
                )}
                className={`px-2 h-6.5 rounded-lg text-[11px] inline-flex items-center gap-1 cursor-pointer border ${
                  includeIgnored
                    ? 'bg-[var(--accent-soft)] border-[var(--accent)] text-[var(--accent-text)]'
                    : 'bg-[var(--bg-deep)] border-[var(--border-subtle)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                }`}
              >
                {includeIgnored ? <Eye className="w-3 h-3" /> : <EyeOff className="w-3 h-3" />}
                <span>{tr('含忽略目录', 'Ignored dirs')}</span>
              </button>
            </div>

            {/* Stats Summary */}
            <div className="text-[11px] text-[var(--text-muted)] tabular-nums flex items-center gap-2">
              {meta && (
                <>
                  <span>
                    {tr(
                      `命中 ${matches.length}${meta.truncated ? '+' : ''} 条`,
                      `${matches.length}${meta.truncated ? '+' : ''} matches`
                    )}
                  </span>
                  <span>·</span>
                  <span>
                    {tr(
                      `扫描 ${meta.scannedFiles} 文件 (${meta.durationMs}ms)`,
                      `${meta.scannedFiles} files (${meta.durationMs}ms)`
                    )}
                  </span>
                </>
              )}
            </div>
          </div>
        </div>

        {/* Split Body: Left Results List | Right Live Code Preview */}
        <div className="flex-1 min-h-0 flex overflow-hidden">
          {/* Left Result List */}
          <div
            ref={listRef}
            className="w-[46%] min-w-[300px] border-r border-[var(--border-subtle)] overflow-y-auto bg-[var(--bg-sidebar)]"
          >
            {error ? (
              <div className="p-4 text-xs text-[#ff8b96] flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span className="break-all">{error}</span>
              </div>
            ) : config.services.length === 0 ? (
              <div className="p-8 text-center text-xs text-[var(--text-muted)]">
                {tr('尚未添加任何服务项目', 'No services configured yet')}
              </div>
            ) : mode === 'text' && !query.trim() ? (
              <div className="p-6 text-center space-y-2 text-xs text-[var(--text-muted)]">
                <Search className="w-7 h-7 mx-auto opacity-40" />
                <div className="text-[var(--text-secondary)] font-medium">
                  {tr('输入关键字开始全文搜索', 'Type a keyword to search across files')}
                </div>
                <div className="text-[11px] leading-relaxed">
                  {tr(
                    '小贴士：如果要按接口 URL（如 /api/v1/order/123）反查 Controller 或路由定义，点顶部「接口路径」或按 Alt+2 更精准！',
                    'Tip: Switch to "Endpoints" (Alt+2) to resolve split routes like @RequestMapping + @PostMapping.'
                  )}
                </div>
              </div>
            ) : matches.length === 0 && !loading ? (
              <div className="p-8 text-center space-y-1.5 text-xs text-[var(--text-muted)]">
                <div>{tr('没有找到匹配结果', 'No matches found')}</div>
                {mode === 'endpoints' && query.trim() && (
                  <button
                    type="button"
                    onClick={() => setMode('text')}
                    className="mt-2 px-3 py-1 rounded-lg bg-[var(--bg-panel)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[var(--accent-text)] cursor-pointer"
                  >
                    {tr('改用全文关键字搜索该路径 →', 'Try Find in Files instead →')}
                  </button>
                )}
              </div>
            ) : (
              <div className="py-1">
                {matches.map((item, idx) => {
                  const selected = idx === selectedIdx;
                  const rowKey = `${item.serviceId}:${item.path}:${item.line ?? 0}:${item.column ?? 0}:${item.endpointPath ?? ''}:${idx}`;
                  return (
                    <div
                      key={rowKey}
                      data-idx={idx}
                      onClick={() => setSelectedIdx(idx)}
                      onDoubleClick={() => openSelected(item)}
                      className={`px-3 py-2 border-b border-[var(--border-subtle)]/50 cursor-pointer transition-colors ${
                        selected
                          ? 'bg-[var(--accent-soft)] text-[var(--text-primary)]'
                          : 'hover:bg-[var(--bg-hover)] text-[var(--text-secondary)]'
                      }`}
                    >
                      {mode === 'endpoints' ? (
                        <div className="space-y-1">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span
                              className={`px-1.5 py-[1px] rounded text-[10px] font-mono font-bold border shrink-0 ${methodBadgeStyle(
                                item.httpMethod
                              )}`}
                            >
                              {item.httpMethod || 'ANY'}
                            </span>
                            <span className="font-mono text-xs font-semibold text-[var(--text-primary)] truncate flex-1">
                              {item.endpointPath}
                            </span>
                            {item.endpointKind === 'client' && (
                              <span className="px-1.5 py-[1px] rounded bg-cyan-500/15 text-cyan-300 text-[10px] shrink-0">
                                {tr('调用', 'Client')}
                              </span>
                            )}
                          </div>
                          <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--text-muted)]">
                            <div className="flex items-center gap-1.5 min-w-0">
                              {showServiceBadge && (
                                <span className="px-1.5 py-[0.5px] rounded bg-[var(--bg-deep)] border border-[var(--border-subtle)] text-[10px] text-[var(--text-secondary)] shrink-0">
                                  {item.serviceName}
                                </span>
                              )}
                              <span className="font-mono truncate" title={item.path}>
                                {item.path}:{item.line}
                              </span>
                            </div>
                            {item.framework && (
                              <span className="text-[10px] opacity-75 shrink-0">
                                {item.framework}
                              </span>
                            )}
                          </div>
                        </div>
                      ) : mode === 'files' ? (
                        <div className="flex items-center gap-2 min-w-0">
                          {renderFileIcon(item.fileName)}
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span className="text-xs font-medium text-[var(--text-primary)] truncate">
                                {item.fileName}
                              </span>
                              {showServiceBadge && (
                                <span className="px-1.5 py-[0.5px] rounded bg-[var(--bg-deep)] border border-[var(--border-subtle)] text-[10px] text-[var(--text-secondary)] shrink-0">
                                  {item.serviceName}
                                </span>
                              )}
                            </div>
                            <div className="text-[11px] font-mono text-[var(--text-muted)] truncate">
                              {item.path}
                            </div>
                          </div>
                          {item.size != null && (
                            <span className="text-[10.5px] font-mono text-[var(--text-muted)] shrink-0">
                              {formatSize(item.size)}
                            </span>
                          )}
                        </div>
                      ) : (
                        <div className="space-y-1">
                          <div className="flex items-center justify-between gap-2 min-w-0">
                            <div className="flex items-center gap-1.5 min-w-0">
                              {renderFileIcon(item.fileName)}
                              <span className="text-xs font-medium text-[var(--text-primary)] truncate">
                                {item.fileName}
                              </span>
                              {item.line != null && (
                                <span className="text-[11px] font-mono text-[var(--accent-text)] shrink-0">
                                  :{item.line}
                                </span>
                              )}
                            </div>
                            {showServiceBadge && (
                              <span className="px-1.5 py-[0.5px] rounded bg-[var(--bg-deep)] border border-[var(--border-subtle)] text-[10px] text-[var(--text-secondary)] shrink-0">
                                {item.serviceName}
                              </span>
                            )}
                          </div>
                          <div className="text-[10.5px] font-mono text-[var(--text-muted)] truncate">
                            {item.path}
                          </div>
                          {item.lineText && (
                            <div className="text-[11.5px] font-mono-log text-[var(--text-primary)]/90 truncate bg-[var(--bg-deep)]/65 px-2 py-1 rounded">
                              {renderHighlightedSnippet(
                                item.lineText,
                                item.column,
                                item.matchLength
                              )}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Right Live Code Preview */}
          <div className="flex-1 min-w-0 flex flex-col bg-[var(--bg-deep)] overflow-hidden">
            {selectedMatch ? (
              <>
                <div className="shrink-0 flex items-center justify-between gap-2 px-3 py-2 bg-[var(--bg-panel)] border-b border-[var(--border-subtle)] text-xs">
                  <div className="flex items-center gap-1.5 min-w-0">
                    {renderFileIcon(selectedMatch.fileName)}
                    <span className="px-1.5 py-[1px] rounded bg-[var(--bg-deep)] border border-[var(--border-subtle)] text-[10.5px] text-[var(--text-secondary)] shrink-0">
                      {selectedMatch.serviceName}
                    </span>
                    <span
                      className="font-mono text-[var(--text-primary)] truncate"
                      title={selectedMatch.path}
                    >
                      {selectedMatch.path}
                      {selectedMatch.line ? `:${selectedMatch.line}` : ''}
                    </span>
                    {previewSlice && (
                      <span className="px-1.5 py-[1px] rounded bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-[10px] font-mono text-[var(--accent-text)] shrink-0">
                        {previewSlice.langLabel}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    {selectedMatch.endpointPath && (
                      <button
                        type="button"
                        onClick={() => {
                          void navigator.clipboard.writeText(selectedMatch.endpointPath!);
                          onShowToast?.(
                            tr(
                              `已复制接口路径: ${selectedMatch.endpointPath}`,
                              `Copied endpoint: ${selectedMatch.endpointPath}`
                            )
                          );
                        }}
                        title={tr('复制接口路径', 'Copy Endpoint Path')}
                        className="px-2 h-6.5 rounded-md bg-[var(--bg-deep)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] inline-flex items-center gap-1 cursor-pointer"
                      >
                        <Copy className="w-3 h-3" />
                        <span>{tr('复制接口', 'Copy URL')}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        const copyText = selectedMatch.line
                          ? `${selectedMatch.path}:${selectedMatch.line}`
                          : selectedMatch.path;
                        void navigator.clipboard.writeText(copyText);
                        onShowToast?.(tr(`已复制: ${copyText}`, `Copied: ${copyText}`));
                      }}
                      title={tr('复制文件路径', 'Copy File Path')}
                      className="p-1.5 h-6.5 rounded-md bg-[var(--bg-deep)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                    >
                      <Copy className="w-3 h-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() => openSelected(selectedMatch)}
                      className="px-2.5 h-6.5 rounded-md bg-[#3574f0] hover:bg-[#4582f7] text-white text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer"
                    >
                      <ArrowUpRight className="w-3.5 h-3.5" />
                      <span>{tr('在编辑器中打开', 'Open in Editor')}</span>
                    </button>
                  </div>
                </div>

                {/* Git Blame Strip for Active Preview Line */}
                {activePreviewLine &&
                  (blameState.loading || blameState.data?.available) && (
                    <div className="shrink-0 flex items-center justify-between gap-2 px-3 py-1.5 bg-[var(--bg-sidebar)]/85 border-b border-[var(--border-subtle)] text-[11.5px]">
                      {blameState.loading ? (
                        <div className="flex items-center gap-1.5 text-[var(--text-muted)]">
                          <Loader2 className="w-3 h-3 animate-spin" />
                          <span>
                            {tr(
                              `正在查询第 ${activePreviewLine} 行 Git 作者...`,
                              `Loading Git blame for line ${activePreviewLine}...`
                            )}
                          </span>
                        </div>
                      ) : blameState.data?.uncommitted ? (
                        <div className="flex items-center gap-2 min-w-0">
                          <User className="w-3.5 h-3.5 text-[#f0c674] shrink-0" />
                          <span className="px-1.5 py-[0.5px] rounded bg-[#f0c674]/18 text-[#f0c674] font-medium shrink-0">
                            {tr('未提交修改', 'Uncommitted')}
                          </span>
                          <span className="text-[var(--text-muted)] truncate">
                            {tr(
                              `第 ${activePreviewLine} 行属于工作区本地修改，尚未 commit`,
                              `Line ${activePreviewLine} has local uncommitted changes`
                            )}
                          </span>
                        </div>
                      ) : blameState.data?.available ? (
                        (() => {
                          const { relative, full } = formatBlameDate(blameState.data.authorTimeMs);
                          return (
                            <>
                              <div className="flex items-center gap-2 min-w-0 flex-1">
                                <span
                                  title={
                                    blameState.data.authorMail
                                      ? `${blameState.data.author || ''} <${blameState.data.authorMail}>`
                                      : blameState.data.author
                                  }
                                  className="inline-flex items-center gap-1 font-medium text-[var(--text-primary)] shrink-0"
                                >
                                  <User className="w-3.5 h-3.5 text-[#70b8ff]" />
                                  <span>{blameState.data.author || tr('未知作者', 'Unknown')}</span>
                                </span>
                                {relative && (
                                  <span
                                    title={full}
                                    className="text-[var(--text-muted)] shrink-0 tabular-nums"
                                  >
                                    {relative}
                                  </span>
                                )}
                                {blameState.data.commit && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      void navigator.clipboard.writeText(blameState.data!.commit!);
                                      onShowToast?.(
                                        tr(
                                          `已复制 Commit: ${blameState.data!.commit}`,
                                          `Copied commit: ${blameState.data!.commit}`
                                        )
                                      );
                                    }}
                                    title={tr('点击复制 Commit Hash', 'Click to copy commit hash')}
                                    className="inline-flex items-center gap-1 px-1.5 py-[0.5px] rounded bg-[var(--bg-deep)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] font-mono text-[10.5px] text-[var(--accent-text)] shrink-0 cursor-pointer"
                                  >
                                    <GitCommitHorizontal className="w-3 h-3" />
                                    <span>{blameState.data.commit}</span>
                                  </button>
                                )}
                                {blameState.data.summary && (
                                  <span
                                    title={blameState.data.summary}
                                    className="text-[var(--text-secondary)] truncate"
                                  >
                                    {blameState.data.summary}
                                  </span>
                                )}
                              </div>
                              <span className="text-[10.5px] font-mono text-[var(--text-muted)] shrink-0">
                                L{activePreviewLine}
                              </span>
                            </>
                          );
                        })()
                      ) : null}
                    </div>
                  )}

                {/* Preview Body */}
                <div className="flex-1 min-h-0 overflow-auto">
                  {previewState.loading ? (
                    <div className="h-full flex items-center justify-center gap-2 text-xs text-[var(--text-muted)]">
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>{tr('加载代码预览...', 'Loading preview...')}</span>
                    </div>
                  ) : previewState.error ? (
                    <div className="p-6 text-xs text-[#ff8b96] flex items-center gap-2">
                      <AlertTriangle className="w-4 h-4 shrink-0" />
                      <span>{previewState.error}</span>
                    </div>
                  ) : previewState.data?.isBinary ? (
                    <div className="h-full flex flex-col items-center justify-center gap-2 text-xs text-[var(--text-muted)]">
                      <AlertTriangle className="w-6 h-6 text-[#f0c674]" />
                      <span>{tr('二进制文件，无法预览文本内容', 'Binary file preview unavailable')}</span>
                    </div>
                  ) : previewSlice ? (
                    <div
                      className="py-2 font-mono-log"
                      style={{
                        fontSize: `${Math.max(11, Math.min(15, fontSize))}px`,
                        lineHeight: '1.6',
                      }}
                    >
                      {previewSlice.startLine > 1 && (
                        <div className="px-3 py-1 text-[11px] text-[var(--text-muted)] italic">
                          … {tr(`省略前 ${previewSlice.startLine - 1} 行`, `${previewSlice.startLine - 1} earlier lines hidden`)} …
                        </div>
                      )}
                      {previewSlice.htmlLines.map((html, idx) => {
                        const lineNum = previewSlice.startLine + idx;
                        const isTarget = activePreviewLine === lineNum;
                        return (
                          <div
                            key={lineNum}
                            ref={previewSlice.targetLine === lineNum ? previewLineRef : undefined}
                            onClick={() => setInspectedLine(lineNum)}
                            onDoubleClick={() =>
                              openSelected({ ...selectedMatch, line: lineNum })
                            }
                            title={tr('单击查看该行 Git 作者，双击在编辑器打开', 'Click to inspect Git blame, double-click to open')}
                            className={`flex items-start px-2 cursor-pointer ${
                              isTarget
                                ? 'bg-[#3574f0]/24 border-l-2 border-l-[#56a8f5]'
                                : 'hover:bg-white/[0.03] border-l-2 border-l-transparent'
                            }`}
                          >
                            <span
                              className={`w-11 shrink-0 pr-3 text-right select-none tabular-nums ${
                                isTarget ? 'text-[#70b8ff] font-semibold' : 'text-[var(--text-muted)]/70'
                              }`}
                            >
                              {lineNum}
                            </span>
                            <pre
                              className="m-0 flex-1 min-w-0 whitespace-pre overflow-visible text-[var(--text-primary)]"
                              dangerouslySetInnerHTML={{ __html: html }}
                            />
                          </div>
                        );
                      })}
                      {previewSlice.endLine < previewSlice.totalLines && (
                        <div className="px-3 py-1 text-[11px] text-[var(--text-muted)] italic">
                          … {tr(`后续还有 ${previewSlice.totalLines - previewSlice.endLine} 行`, `${previewSlice.totalLines - previewSlice.endLine} more lines`)} …
                        </div>
                      )}
                    </div>
                  ) : null}
                </div>
              </>
            ) : (
              <div className="flex-1 flex flex-col items-center justify-center gap-2 text-xs text-[var(--text-muted)] p-6 text-center">
                <FileCode2 className="w-8 h-8 opacity-30" />
                <div>{tr('选择左侧命中项即可在此实时预览代码', 'Select a match to preview code here')}</div>
              </div>
            )}
          </div>
        </div>

        {/* Footer Shortcut Legend */}
        <div className="shrink-0 px-4 py-2 bg-[var(--bg-sidebar)] border-t border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--text-muted)]">
          <div className="flex flex-wrap items-center gap-3">
            <span>
              <span className="kbd-cap">↑↓</span> {tr('切换命中', 'Navigate')}
            </span>
            <span>
              <span className="kbd-cap">Enter</span> {tr('跳转编辑器定位行', 'Open at Line')}
            </span>
            <span>
              <span className="kbd-cap">Alt+1/2/3</span> {tr('切换 全文/接口/文件', 'Switch Mode')}
            </span>
            <span>
              <span className="kbd-cap">ESC</span> {tr('关闭', 'Close')}
            </span>
          </div>
          <span className="text-[10.5px]">
            {tr('支持 Spring / NestJS / Express / FastAPI / Gin / Axum 路由拼接', 'Auto-resolves Spring / NestJS / Express / FastAPI / Gin / Axum routes')}
          </span>
        </div>
      </div>
    </div>
  );
};
