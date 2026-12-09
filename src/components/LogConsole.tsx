import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  Bot,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  Crosshair,
  Download,
  Filter,
  Hash,
  Loader2,
  Minus,
  Network,
  Plus,
  Regex,
  Search,
  Send,
  Sparkles,
  Trash2,
  WrapText,
  X,
  Check,
  Terminal,
} from 'lucide-react';
import type { LogEntry, LogLevel, ServiceConfig } from '../../shared/types';
import { AnsiLine } from '../lib/ansi';
import type { ErrorDiagnosis } from '../lib/errorDiagnosis';
import { useI18n } from '../lib/i18n';
import { SlidingSegmentedControl } from './FluidControls';

const SERVICE_TAG_COLORS = [
  '#56a8f5',
  '#6aab73',
  '#e5c07b',
  '#c77dbb',
  '#2aacb8',
  '#f78c6c',
  '#a5b4fc',
];

function formatLogTime(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

interface LogConsoleProps {
  entries: LogEntry[];
  mode: 'single' | 'group';
  serviceNameMap: Map<string, ServiceConfig>;
  activeServiceIds: string[];
  canSendStdin?: boolean;
  onSendStdin?: (text: string) => void;
  onClear?: () => void;
  onJumpToService?: (serviceId: string) => void;
  exportFileName: string;
  fontSize?: number;
  onChangeFontSize?: (next: number) => void;
  diagnosis?: ErrorDiagnosis | null;
  diagnosisKey?: string;
  onOpenPortConflict?: (port: number) => void;
  aiCliLabel?: string | null;
  onOpenAiCliSettings?: () => void;
  onAiDiagnose?: (diagnosisText: string) => Promise<{
    ok: boolean;
    cliUsed: string;
    output: string;
    durationMs: number;
    error?: string;
  }>;
}

export const LogConsole: React.FC<LogConsoleProps> = ({
  entries,
  mode,
  serviceNameMap,
  activeServiceIds,
  canSendStdin = false,
  onSendStdin,
  onClear,
  onJumpToService,
  exportFileName,
  fontSize: controlledFontSize,
  onChangeFontSize,
  diagnosis = null,
  diagnosisKey = '',
  onOpenPortConflict,
  aiCliLabel = null,
  onOpenAiCliSettings,
  onAiDiagnose,
}) => {
  const { tr } = useI18n();
  const [searchQuery, setSearchQuery] = useState('');
  const [useRegex, setUseRegex] = useState(false);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [filterOnlyMatches, setFilterOnlyMatches] = useState(false);
  const [levelFilter, setLevelFilter] = useState<'ALL' | 'ERROR' | 'WARN' | 'INFO' | 'DEBUG'>('ALL');
  const [hiddenServiceIds, setHiddenServiceIds] = useState<Set<string>>(new Set());

  const [autoScroll, setAutoScroll] = useState(true);
  const [softWrap, setSoftWrap] = useState(true);
  const [showTimestamp, setShowTimestamp] = useState(true);
  const [showLineNumbers, setShowLineNumbers] = useState(false);
  const [localFontSize, setLocalFontSize] = useState(13);
  const fontSize = controlledFontSize ?? localFontSize;
  const updateFontSize = useCallback(
    (updater: (prev: number) => number) => {
      const next = Math.min(22, Math.max(10.5, Math.round(updater(fontSize) * 2) / 2));
      if (onChangeFontSize) {
        onChangeFontSize(next);
      } else {
        setLocalFontSize(next);
      }
    },
    [fontSize, onChangeFontSize]
  );
  const [wrapVisibleLimit, setWrapVisibleLimit] = useState(1500);

  const [activeMatchCursor, setActiveMatchCursor] = useState(0);
  const [copiedAll, setCopiedAll] = useState(false);
  const [copiedRowId, setCopiedRowId] = useState<number | null>(null);
  const [copiedDiagnosis, setCopiedDiagnosis] = useState(false);
  const [dismissedDiagnosisKey, setDismissedDiagnosisKey] = useState<string>('');
  const [aiDiagLoading, setAiDiagLoading] = useState(false);
  const [aiDiagResult, setAiDiagResult] = useState<{
    key: string;
    ok: boolean;
    cliUsed: string;
    output: string;
    durationMs: number;
    error?: string;
  } | null>(null);
  const [copiedAiResult, setCopiedAiResult] = useState(false);

  useEffect(() => {
    setAiDiagResult(null);
    setAiDiagLoading(false);
  }, [diagnosisKey]);
  const [highlightedEntryId, setHighlightedEntryId] = useState<number | null>(null);
  const [stdinValue, setStdinValue] = useState('');
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    selectedText: string;
  } | null>(null);
  const contextMenuRef = useRef<HTMLDivElement>(null);

  // Virtual scroll & bulletproof auto-scroll state
  const containerRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(500);
  const [unseenCount, setUnseenCount] = useState(0);
  const prevLastEntryIdRef = useRef(entries.length > 0 ? entries[entries.length - 1].id : 0);
  const autoScrollRef = useRef(true);
  const isProgrammaticScrollRef = useRef(false);
  const lastScrollTopRef = useRef(0);
  const userDraggingRef = useRef(false);
  const scrollRafRef = useRef<number | null>(null);

  const setAutoScrollState = useCallback((next: boolean) => {
    autoScrollRef.current = next;
    setAutoScroll(next);
    if (next) {
      setUnseenCount(0);
    }
  }, []);

  const snapToBottom = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    isProgrammaticScrollRef.current = true;
    el.scrollTop = el.scrollHeight;
    lastScrollTopRef.current = el.scrollTop;
    setScrollTop(el.scrollTop);
    if (scrollRafRef.current !== null) {
      cancelAnimationFrame(scrollRafRef.current);
    }
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const cur = containerRef.current;
      if (cur && autoScrollRef.current) {
        cur.scrollTop = cur.scrollHeight;
        lastScrollTopRef.current = cur.scrollTop;
        setScrollTop(cur.scrollTop);
      }
      requestAnimationFrame(() => {
        isProgrammaticScrollRef.current = false;
      });
    });
  }, []);

  // Release scrollbar dragging state on pointerup anywhere in window
  useEffect(() => {
    const onPointerUp = () => {
      userDraggingRef.current = false;
    };
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
    return () => {
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current);
      }
    };
  }, []);

  // Assign deterministic colors for services in group mode
  const serviceColorMap = useMemo(() => {
    const map = new Map<string, string>();
    activeServiceIds.forEach((id, idx) => {
      map.set(id, SERVICE_TAG_COLORS[idx % SERVICE_TAG_COLORS.length]);
    });
    return map;
  }, [activeServiceIds]);

  // Reset view state when switching service or group
  useEffect(() => {
    setHiddenServiceIds(new Set());
    setWrapVisibleLimit(1500);
    setAutoScrollState(true);
    setContextMenu(null);
    prevLastEntryIdRef.current = entries.length > 0 ? entries[entries.length - 1].id : 0;
    snapToBottom();
  }, [exportFileName, setAutoScrollState, snapToBottom]);

  // Dismiss log viewport context menu on outside click, Escape, scroll, or window blur/resize
  useEffect(() => {
    if (!contextMenu) return;
    const onPointerDown = (e: PointerEvent) => {
      if (contextMenuRef.current && !contextMenuRef.current.contains(e.target as Node)) {
        setContextMenu(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setContextMenu(null);
      }
    };
    const close = () => setContextMenu(null);
    const scroller = containerRef.current;
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', close);
    window.addEventListener('blur', close);
    scroller?.addEventListener('scroll', close, { passive: true });
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', close);
      window.removeEventListener('blur', close);
      scroller?.removeEventListener('scroll', close);
    };
  }, [contextMenu]);

  const handleLogContextMenu = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const selectedText = window.getSelection()?.toString() || '';
    const menuWidth = 200;
    const menuHeight = 200;
    const x = Math.max(8, Math.min(e.clientX, window.innerWidth - menuWidth - 8));
    const y = Math.max(8, Math.min(e.clientY, window.innerHeight - menuHeight - 8));
    setContextMenu({ x, y, selectedText });
  }, []);

  // Ctrl+F focuses search bar
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Measure viewport height & keep pinned to bottom on resize when autoScroll is active
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      setViewportHeight(el.clientHeight || 500);
      if (autoScrollRef.current) {
        snapToBottom();
      }
    });
    ro.observe(el);
    setViewportHeight(el.clientHeight || 500);
    return () => ro.disconnect();
  }, [snapToBottom]);

  // Build search RegExp safely
  const { searchRe, regexError } = useMemo(() => {
    const q = searchQuery.trim();
    if (!q) return { searchRe: null, regexError: false };
    try {
      const pattern = useRegex ? q : escapeRegExp(q);
      const flags = caseSensitive ? 'g' : 'gi';
      return { searchRe: new RegExp(pattern, flags), regexError: false };
    } catch {
      return { searchRe: null, regexError: true };
    }
  }, [searchQuery, useRegex, caseSensitive]);

  // Level counts (within currently visible services)
  const levelCounts = useMemo(() => {
    let error = 0;
    let warn = 0;
    let info = 0;
    let debug = 0;
    for (const e of entries) {
      if (mode === 'group' && hiddenServiceIds.has(e.serviceId)) continue;
      if (e.level === 'ERROR') error++;
      else if (e.level === 'WARN') warn++;
      else if (e.level === 'INFO') info++;
      else if (e.level === 'DEBUG') debug++;
    }
    return { error, warn, info, debug };
  }, [entries, mode, hiddenServiceIds]);

  // Filtered entries
  const filteredEntries = useMemo(() => {
    return entries.filter((e) => {
      if (mode === 'group' && hiddenServiceIds.has(e.serviceId)) return false;
      if (levelFilter !== 'ALL' && e.level !== levelFilter) return false;
      if (filterOnlyMatches && searchRe) {
        searchRe.lastIndex = 0;
        if (!searchRe.test(e.plain)) return false;
      }
      return true;
    });
  }, [entries, mode, hiddenServiceIds, levelFilter, filterOnlyMatches, searchRe]);

  // Compute indices of rows matching searchRe
  const matchedRowIndices = useMemo(() => {
    if (!searchRe) return [];
    const list: number[] = [];
    for (let i = 0; i < filteredEntries.length; i++) {
      searchRe.lastIndex = 0;
      if (searchRe.test(filteredEntries[i].plain)) {
        list.push(i);
      }
    }
    return list;
  }, [filteredEntries, searchRe]);

  useEffect(() => {
    if (matchedRowIndices.length === 0) {
      setActiveMatchCursor(0);
    } else if (activeMatchCursor >= matchedRowIndices.length) {
      setActiveMatchCursor(0);
    }
  }, [matchedRowIndices.length, activeMatchCursor]);

  const activeMatchRowIndex =
    matchedRowIndices.length > 0 ? matchedRowIndices[activeMatchCursor] : -1;

  const lastFilteredEntryId =
    filteredEntries.length > 0 ? filteredEntries[filteredEntries.length - 1].id : 0;
  const lastEntryId = entries.length > 0 ? entries[entries.length - 1].id : 0;

  // Track unseen logs when autoScroll is paused (works even after buffer hits MAX_LOG_LINES)
  useEffect(() => {
    const prevId = prevLastEntryIdRef.current;
    prevLastEntryIdRef.current = lastEntryId;
    if (lastEntryId === 0) {
      setUnseenCount(0);
      return;
    }
    if (lastEntryId > prevId && !autoScrollRef.current) {
      let added = 0;
      for (let i = entries.length - 1; i >= 0; i--) {
        if (entries[i].id <= prevId) break;
        added++;
      }
      if (added > 0) {
        setUnseenCount((c) => c + added);
      }
    } else if (autoScrollRef.current) {
      setUnseenCount(0);
    }
  }, [entries, lastEntryId, autoScroll]);

  const scrollToBottom = useCallback(() => {
    setAutoScrollState(true);
    snapToBottom();
  }, [setAutoScrollState, snapToBottom]);

  // Auto-scroll immediately before paint whenever new logs arrive (even at MAX_LOG_LINES)
  useLayoutEffect(() => {
    if (!autoScrollRef.current) return;
    snapToBottom();
  }, [filteredEntries.length, lastFilteredEntryId, autoScroll, softWrap, fontSize, snapToBottom]);

  const handleWheel = useCallback(
    (e: React.WheelEvent<HTMLDivElement>) => {
      if (e.deltaY < 0 && autoScrollRef.current) {
        isProgrammaticScrollRef.current = false;
        if (scrollRafRef.current !== null) {
          cancelAnimationFrame(scrollRafRef.current);
          scrollRafRef.current = null;
        }
        setAutoScrollState(false);
      }
    },
    [setAutoScrollState]
  );

  const handlePointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const el = containerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    // User clicked/grabbed the vertical scrollbar on the right edge
    if (e.clientX >= rect.right - 20) {
      userDraggingRef.current = true;
      isProgrammaticScrollRef.current = false;
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
    }
  }, []);

  const handleScroll = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    const currentTop = el.scrollTop;
    const prevTop = lastScrollTopRef.current;
    lastScrollTopRef.current = currentTop;
    setScrollTop(currentTop);

    if (isProgrammaticScrollRef.current) {
      return;
    }

    const distanceFromBottom = el.scrollHeight - currentTop - el.clientHeight;
    if (distanceFromBottom <= 48) {
      if (!autoScrollRef.current) {
        setAutoScrollState(true);
      }
      return;
    }

    // Only pause auto-scroll when the user genuinely scrolled upward or dragged the scrollbar.
    // Streaming log growth increases scrollHeight without decreasing scrollTop, so it never breaks autoScroll.
    if (autoScrollRef.current && (currentTop < prevTop - 2 || userDraggingRef.current)) {
      setAutoScrollState(false);
    }
  }, [setAutoScrollState]);

  const rowHeight = Math.round(fontSize * 1.62);

  const jumpToMatch = useCallback(
    (nextCursor: number) => {
      if (matchedRowIndices.length === 0) return;
      const wrapped =
        ((nextCursor % matchedRowIndices.length) + matchedRowIndices.length) %
        matchedRowIndices.length;
      setActiveMatchCursor(wrapped);
      setAutoScrollState(false);
      const targetIdx = matchedRowIndices[wrapped];

      const el = containerRef.current;
      if (!el) return;
      if (!softWrap) {
        el.scrollTop = Math.max(0, targetIdx * rowHeight - viewportHeight / 2);
      } else {
        // Ensure target row is inside visible slice
        const hiddenHead = Math.max(0, filteredEntries.length - wrapVisibleLimit);
        if (targetIdx < hiddenHead) {
          setWrapVisibleLimit(filteredEntries.length - targetIdx + 100);
        }
        requestAnimationFrame(() => {
          const rowEl = el.querySelector(`[data-row-idx="${targetIdx}"]`);
          rowEl?.scrollIntoView({ block: 'center' });
        });
      }
    },
    [matchedRowIndices, softWrap, rowHeight, viewportHeight, filteredEntries.length, wrapVisibleLimit]
  );

  const handleCopyAll = async () => {
    const text = filteredEntries
      .map((e) => {
        const ts = showTimestamp ? `[${formatLogTime(e.ts)}] ` : '';
        const svc =
          mode === 'group' ? `[${serviceNameMap.get(e.serviceId)?.name || e.serviceId}] ` : '';
        return `${ts}${svc}${e.plain}`;
      })
      .join('\n');
    await navigator.clipboard.writeText(text);
    setCopiedAll(true);
    setTimeout(() => setCopiedAll(false), 1600);
  };

  const handleExport = () => {
    const text = filteredEntries
      .map((e) => {
        const ts = `[${formatLogTime(e.ts)}] `;
        const svc =
          mode === 'group' ? `[${serviceNameMap.get(e.serviceId)?.name || e.serviceId}] ` : '';
        return `${ts}${svc}${e.plain}`;
      })
      .join('\n');
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${exportFileName.replace(/[^a-zA-Z0-9_\u4e00-\u9fa5-]/g, '_')}-${new Date()
      .toISOString()
      .slice(0, 19)
      .replace(/:/g, '-')}.log`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleSendStdinSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!stdinValue.trim() || !onSendStdin) return;
    onSendStdin(stdinValue);
    setStdinValue('');
  };

  const toggleServiceChip = (id: string) => {
    setHiddenServiceIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const renderLogRow = (entry: LogEntry, rowIdx: number, fixedStyle?: React.CSSProperties) => {
    const isActiveMatch = rowIdx === activeMatchRowIndex;
    const svcConfig = serviceNameMap.get(entry.serviceId);
    const svcColor = serviceColorMap.get(entry.serviceId) || '#56a8f5';

    const isPinnedHighlight = highlightedEntryId === entry.id;
    let rowTint = 'border-l-2 border-l-transparent hover:bg-white/[0.03]';
    if (isPinnedHighlight) {
      rowTint =
        'border-l-2 border-l-[#f75464] bg-[#f75464]/24 ring-1 ring-inset ring-[#f75464]/55';
    } else if (isActiveMatch) {
      rowTint = 'border-l-2 border-l-[#e5a00d] bg-[#e5a00d]/[0.14]';
    } else if (entry.level === 'ERROR') {
      rowTint = 'border-l-2 border-l-[#f75464] bg-[#f75464]/[0.07] hover:bg-[#f75464]/[0.12]';
    } else if (entry.level === 'WARN') {
      rowTint = 'border-l-2 border-l-[#f0c674] bg-[#f0c674]/[0.05] hover:bg-[#f0c674]/[0.09]';
    } else if (entry.level === 'SYSTEM') {
      rowTint = 'border-l-2 border-l-[#3574f0] bg-[#3574f0]/[0.06]';
    }

    const levelTag =
      entry.level === 'ERROR' ? (
        <span className="shrink-0 w-9 text-center rounded bg-[#f75464]/20 text-[#ff8b96] text-[9.5px] font-semibold leading-[1.5] my-[1px] select-none">
          ERR
        </span>
      ) : entry.level === 'WARN' ? (
        <span className="shrink-0 w-9 text-center rounded bg-[#f0c674]/18 text-[#f0c674] text-[9.5px] font-semibold leading-[1.5] my-[1px] select-none">
          WRN
        </span>
      ) : entry.level === 'SYSTEM' ? (
        <span className="shrink-0 w-9 text-center rounded bg-[#3574f0]/20 text-[#70b8ff] text-[9.5px] font-semibold leading-[1.5] my-[1px] select-none">
          SYS
        </span>
      ) : null;

    return (
      <div
        key={entry.id}
        data-row-idx={rowIdx}
        data-entry-id={entry.id}
        style={{
          ...fixedStyle,
          fontSize: `${fontSize}px`,
          lineHeight: `${Math.round(fontSize * 1.64)}px`,
        }}
        className={`group/row flex items-start gap-2 px-3 font-mono-log select-text ${rowTint} ${
          softWrap ? 'whitespace-pre-wrap break-all' : 'whitespace-pre'
        }`}
      >
        {showLineNumbers && (
          <span className="shrink-0 w-10 text-right text-[#555b68] select-none text-[11px]">
            {rowIdx + 1}
          </span>
        )}
        {showTimestamp && (
          <span className="shrink-0 text-[#5f6675] select-none text-[11px]">
            {formatLogTime(entry.ts)}
          </span>
        )}
        {levelTag}
        {mode === 'group' && (
          <button
            type="button"
            onClick={() => onJumpToService?.(entry.serviceId)}
            title="点击切换到该服务的独立日志"
            style={{ color: svcColor, borderColor: `${svcColor}44`, backgroundColor: `${svcColor}15` }}
            className="shrink-0 max-w-[140px] truncate px-1.5 rounded border text-[11px] leading-[1.45] my-[1px] hover:brightness-125 cursor-pointer select-none"
          >
            {svcConfig?.name || entry.serviceId}
          </button>
        )}
        <span className="flex-1 min-w-0 text-[#e6e8ee]">
          <AnsiLine raw={entry.raw} highlightRe={searchRe} isActiveMatchRow={isActiveMatch} />
        </span>
        <button
          type="button"
          onClick={() => {
            void navigator.clipboard.writeText(entry.plain);
            setCopiedRowId(entry.id);
            setTimeout(() => setCopiedRowId(null), 1000);
          }}
          title="复制本行"
          className="opacity-0 group-hover/row:opacity-100 shrink-0 p-0.5 text-[#8a8e98] hover:text-white transition-opacity cursor-pointer"
        >
          {copiedRowId === entry.id ? <Check className="w-3.5 h-3.5 text-[#4ade80]" /> : <Copy className="w-3.5 h-3.5" />}
        </button>
      </div>
    );
  };

  // Virtual windowing calculation (when softWrap === false)
  const overscan = 25;
  const totalHeight = filteredEntries.length * rowHeight;
  const startIdx = Math.max(0, Math.floor(scrollTop / rowHeight) - overscan);
  const endIdx = Math.min(
    filteredEntries.length,
    Math.ceil((scrollTop + viewportHeight) / rowHeight) + overscan
  );

  // Soft-wrap sliced window
  const wrapHiddenCount = Math.max(0, filteredEntries.length - wrapVisibleLimit);
  const wrapSliceStart = wrapHiddenCount;

  const jumpToEntryId = useCallback(
    (entryId: number) => {
      if (!entryId) return;
      setAutoScrollState(false);
      setHighlightedEntryId(entryId);
      setTimeout(() => {
        setHighlightedEntryId((cur) => (cur === entryId ? null : cur));
      }, 4000);

      let targetIdx = filteredEntries.findIndex((e) => e.id === entryId);
      if (targetIdx === -1) {
        setLevelFilter('ALL');
        setSearchQuery('');
        setFilterOnlyMatches(false);
        setHiddenServiceIds(new Set());
        targetIdx = entries.findIndex((e) => e.id === entryId);
      }

      if (softWrap && targetIdx !== -1 && entries.length - targetIdx > wrapVisibleLimit) {
        setWrapVisibleLimit(entries.length - targetIdx + 50);
      }

      requestAnimationFrame(() => {
        setTimeout(() => {
          const el = containerRef.current;
          if (!el) return;
          if (!softWrap && targetIdx >= 0) {
            isProgrammaticScrollRef.current = true;
            el.scrollTop = Math.max(0, targetIdx * rowHeight - el.clientHeight / 3);
            lastScrollTopRef.current = el.scrollTop;
            setScrollTop(el.scrollTop);
            setTimeout(() => {
              isProgrammaticScrollRef.current = false;
            }, 60);
          } else {
            const rowEl = el.querySelector(`[data-entry-id="${entryId}"]`) as HTMLElement | null;
            rowEl?.scrollIntoView({ block: 'center', behavior: 'smooth' });
          }
        }, 40);
      });
    },
    [entries, filteredEntries, rowHeight, setAutoScrollState, softWrap, wrapVisibleLimit]
  );

  const showDiagnosis = Boolean(diagnosis && dismissedDiagnosisKey !== diagnosisKey);

  return (
    <div className="flex flex-col h-full min-h-0 bg-transparent">
      {/* Primary Fluid Log Toolbar */}
      <div className="shrink-0 flex flex-wrap items-center gap-1.5 px-3 py-2">
        {/* Search Pill Box */}
        <div
          className={`flex items-center gap-1.5 px-3 h-7 rounded-full bg-[var(--surface-2)] border transition-all ${
            regexError
              ? 'border-[#f75464]'
              : 'border-[var(--border-subtle)] focus-within:border-[var(--accent)] focus-within:ring-2 focus-within:ring-[var(--accent-soft)]'
          } min-w-[200px] max-w-[300px] flex-1`}
        >
          <Search className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
          <input
            ref={searchInputRef}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                jumpToMatch(e.shiftKey ? activeMatchCursor - 1 : activeMatchCursor + 1);
              } else if (e.key === 'Escape') {
                setSearchQuery('');
              }
            }}
            placeholder={tr('搜索日志 (Ctrl+F)...', 'Search logs (Ctrl+F)...')}
            className="bg-transparent text-xs text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none flex-1 min-w-0"
          />
          {searchQuery && (
            <>
              <span className="text-[11px] text-[var(--text-muted)] tabular-nums shrink-0">
                {matchedRowIndices.length > 0
                  ? `${activeMatchCursor + 1}/${matchedRowIndices.length}`
                  : '0/0'}
              </span>
              <button
                type="button"
                onClick={() => jumpToMatch(activeMatchCursor - 1)}
                title="上一个匹配 (Shift+Enter)"
                className="sd-press p-0.5 rounded-full hover:bg-[var(--surface-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                <ChevronUp className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => jumpToMatch(activeMatchCursor + 1)}
                title="下一个匹配 (Enter)"
                className="sd-press p-0.5 rounded-full hover:bg-[var(--surface-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                <ChevronDown className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="sd-press p-0.5 rounded-full hover:bg-[var(--surface-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                <X className="w-3 h-3" />
              </button>
            </>
          )}
        </div>

        {/* Search option toggles */}
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            onClick={() => setCaseSensitive((v) => !v)}
            title="区分大小写"
            className={`sd-press px-2 h-7 rounded-full text-[11px] font-mono cursor-pointer ${
              caseSensitive
                ? 'bg-[var(--primary-container)] text-[var(--on-primary-container)] font-semibold'
                : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
            }`}
          >
            Aa
          </button>
          <button
            type="button"
            onClick={() => setUseRegex((v) => !v)}
            title="正则表达式"
            className={`sd-press px-2 h-7 rounded-full cursor-pointer flex items-center ${
              useRegex
                ? 'bg-[var(--primary-container)] text-[var(--on-primary-container)]'
                : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Regex className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setFilterOnlyMatches((v) => !v)}
            title="仅显示匹配搜索关键字的行"
            className={`sd-press px-2.5 h-7 rounded-full text-xs cursor-pointer flex items-center gap-1 ${
              filterOnlyMatches
                ? 'bg-[var(--primary-container)] text-[var(--on-primary-container)] font-medium'
                : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Filter className="w-3.5 h-3.5" />
            <span className="hidden xl:inline">仅看匹配</span>
          </button>
        </div>

        <div className="h-4 w-px bg-[var(--border-subtle)] mx-0.5" />

        {/* Fluid Sliding Level Filter Segmented Control */}
        <SlidingSegmentedControl
          value={levelFilter}
          onChange={setLevelFilter}
          ariaLabel="日志级别筛选"
          buttonClassName="px-2.5 h-6 text-[11px] font-medium"
          options={(['ALL', 'ERROR', 'WARN', 'INFO', 'DEBUG'] as const).map((lv) => {
            const count =
              lv === 'ERROR'
                ? levelCounts.error
                : lv === 'WARN'
                  ? levelCounts.warn
                  : lv === 'INFO'
                    ? levelCounts.info
                    : lv === 'DEBUG'
                      ? levelCounts.debug
                      : entries.length;
            return {
              value: lv,
              activeClassName:
                lv === 'ERROR'
                  ? 'text-[var(--err-text)] font-semibold'
                  : lv === 'WARN'
                    ? 'text-[var(--warn-text)] font-semibold'
                    : 'text-[var(--text-primary)] font-semibold',
              inactiveClassName:
                lv === 'ERROR'
                  ? 'text-[var(--err-text)]/80 hover:text-[var(--err-text)]'
                  : lv === 'WARN'
                    ? 'text-[var(--warn-text)]/80 hover:text-[var(--warn-text)]'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
              label: (
                <>
                  <span>{lv === 'ALL' ? '全部' : lv}</span>
                  {count > 0 && (
                    <span className="text-[10px] opacity-80 tabular-nums">{count}</span>
                  )}
                </>
              ),
            };
          })}
        />

        <div className="flex-1" />

        {/* Display & Action Pill Buttons */}
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            onClick={() => (autoScroll ? setAutoScrollState(false) : scrollToBottom())}
            title="自动滚动到最新日志"
            className={`sd-press px-2.5 h-7 rounded-full text-xs cursor-pointer flex items-center gap-1 ${
              autoScroll
                ? 'bg-[var(--ok-container)] text-[var(--ok-text)] font-medium'
                : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
            }`}
          >
            <ArrowDown className="w-3.5 h-3.5" />
            <span className="hidden 2xl:inline">滚屏</span>
          </button>
          <button
            type="button"
            onClick={() => setSoftWrap((v) => !v)}
            title="自动换行 (Soft-Wrap)"
            className={`sd-press w-7 h-7 rounded-full cursor-pointer flex items-center justify-center ${
              softWrap
                ? 'bg-[var(--primary-container)] text-[var(--on-primary-container)]'
                : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
            }`}
          >
            <WrapText className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setShowTimestamp((v) => !v)}
            title="显示时间戳"
            className={`sd-press w-7 h-7 rounded-full cursor-pointer flex items-center justify-center ${
              showTimestamp
                ? 'bg-[var(--primary-container)] text-[var(--on-primary-container)]'
                : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Clock className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setShowLineNumbers((v) => !v)}
            title="显示行号"
            className={`sd-press w-7 h-7 rounded-full cursor-pointer flex items-center justify-center ${
              showLineNumbers
                ? 'bg-[var(--primary-container)] text-[var(--on-primary-container)]'
                : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Hash className="w-3.5 h-3.5" />
          </button>

          <div className="flex items-center bg-[var(--surface-2)] rounded-full p-0.5 mx-0.5">
            <button
              type="button"
              onClick={() => updateFontSize((s) => s - 1)}
              title={`缩小日志字体（当前 ${fontSize}px）`}
              className="sd-press w-6 h-6 rounded-full text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-hover)] flex items-center justify-center cursor-pointer"
            >
              <Minus className="w-3 h-3" />
            </button>
            <button
              type="button"
              onClick={() => updateFontSize((s) => s + 1)}
              title={`放大日志字体（当前 ${fontSize}px）`}
              className="sd-press w-6 h-6 rounded-full text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-hover)] flex items-center justify-center cursor-pointer"
            >
              <Plus className="w-3 h-3" />
            </button>
          </div>

          <button
            type="button"
            onClick={handleCopyAll}
            title="复制当前日志"
            className="sd-press w-7 h-7 rounded-full text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] flex items-center justify-center cursor-pointer"
          >
            {copiedAll ? <Check className="w-3.5 h-3.5 text-[var(--ok-text)]" /> : <Copy className="w-3.5 h-3.5" />}
          </button>
          <button
            type="button"
            onClick={handleExport}
            title="导出为 .log 文件"
            className="sd-press w-7 h-7 rounded-full text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] flex items-center justify-center cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
          </button>
          {onClear && (
            <button
              type="button"
              onClick={onClear}
              title="清空控制台日志"
              className="sd-press w-7 h-7 rounded-full text-[var(--text-secondary)] hover:bg-[var(--err-container)] hover:text-[var(--err-text)] flex items-center justify-center cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Group Mode Service Filter Strip */}
      {mode === 'group' && activeServiceIds.length > 0 && (
        <div className="shrink-0 flex flex-wrap items-center gap-1.5 px-3 pb-1.5">
          <span className="text-[11px] text-[var(--text-muted)] mr-1">聚合日志筛选:</span>
          {activeServiceIds.map((id) => {
            const svc = serviceNameMap.get(id);
            const color = serviceColorMap.get(id) || '#56a8f5';
            const hidden = hiddenServiceIds.has(id);
            return (
              <button
                key={id}
                type="button"
                onClick={() => toggleServiceChip(id)}
                className={`sd-press flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] cursor-pointer ${
                  hidden
                    ? 'opacity-40 bg-[var(--surface-2)] text-[var(--text-muted)]'
                    : 'bg-[var(--surface-3)] text-[var(--text-primary)] font-medium'
                }`}
              >
                <span className="w-2 h-2 rounded-full" style={{ backgroundColor: color }} />
                <span>{svc?.name || id}</span>
              </button>
            );
          })}
        </div>
      )}

      {/* Pinned Root-Cause Error Diagnosis Tonal Card */}
      {showDiagnosis && diagnosis && (
        <div className="sd-panel-enter shrink-0 mx-2.5 mb-2 px-3.5 py-2.5 rounded-[16px] bg-[var(--err-container)] border border-[#f75464]/30 flex flex-col gap-1.5">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="flex items-start gap-2.5 min-w-0 flex-1">
              <div className="w-7 h-7 rounded-xl bg-[#f75464]/20 flex items-center justify-center shrink-0 mt-0.5">
                <AlertTriangle className="w-4 h-4 text-[var(--err-text)]" />
              </div>
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="px-2 py-[1px] rounded-full bg-[#f75464]/25 text-[var(--err-text)] text-[10px] font-semibold shrink-0">
                    {diagnosis.badge}
                  </span>
                  <span className="text-xs font-semibold text-[var(--text-primary)] break-all">
                    {diagnosis.headline}
                  </span>
                </div>
                {diagnosis.detail && diagnosis.detail !== diagnosis.headline && (
                  <div className="text-[11px] font-mono text-[var(--err-text)] break-all line-clamp-2">
                    {diagnosis.detail}
                  </div>
                )}
                {diagnosis.stackFrame && (
                  <div className="text-[11px] font-mono text-[var(--text-secondary)] truncate">
                    {diagnosis.stackFrame}
                  </div>
                )}
                {diagnosis.suggestion && (
                  <div className="text-[11px] text-[var(--warn-text)]">{diagnosis.suggestion}</div>
                )}
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0 flex-wrap">
              {diagnosis.conflictPort && onOpenPortConflict && (
                <button
                  type="button"
                  onClick={() => onOpenPortConflict(diagnosis.conflictPort!)}
                  className="sd-press px-3 h-7 rounded-full bg-[var(--warn-container)] hover:brightness-110 text-[var(--warn-text)] text-[11px] font-medium flex items-center gap-1 cursor-pointer"
                >
                  <Network className="w-3 h-3" />
                  释放 :{diagnosis.conflictPort} 端口
                </button>
              )}
              {diagnosis.entryId > 0 && (
                <button
                  type="button"
                  onClick={() => jumpToEntryId(diagnosis.entryId)}
                  className="sd-press px-2.5 h-7 rounded-full bg-[var(--surface-2)] hover:bg-[var(--surface-hover)] text-[var(--text-primary)] text-[11px] flex items-center gap-1 cursor-pointer"
                >
                  <Crosshair className="w-3 h-3 text-[var(--accent-text)]" />
                  定位日志行
                </button>
              )}
              {aiCliLabel && onAiDiagnose && (
                <button
                  type="button"
                  disabled={aiDiagLoading}
                  onClick={async () => {
                    setAiDiagLoading(true);
                    try {
                      const res = await onAiDiagnose(diagnosis.copyText);
                      setAiDiagResult({ ...res, key: diagnosisKey });
                    } catch (err: unknown) {
                      setAiDiagResult({
                        key: diagnosisKey,
                        ok: false,
                        cliUsed: aiCliLabel,
                        output: '',
                        durationMs: 0,
                        error: err instanceof Error ? err.message : String(err),
                      });
                    } finally {
                      setAiDiagLoading(false);
                    }
                  }}
                  title={`调用已配置的 ${aiCliLabel} 一键分析根因与修复建议`}
                  className="sd-press sd-solid-cta px-3 h-7 rounded-full bg-gradient-to-r from-[#0ea5e9] to-[#6d4aff] hover:brightness-110 disabled:opacity-60 text-white text-[11px] font-medium flex items-center gap-1 cursor-pointer shadow-sm"
                >
                  {aiDiagLoading ? (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  ) : (
                    <Sparkles className="w-3 h-3" />
                  )}
                  {aiDiagLoading ? 'AI 分析中...' : `AI CLI 一键分析 (${aiCliLabel})`}
                </button>
              )}
              {!aiCliLabel && onOpenAiCliSettings && (
                <button
                  type="button"
                  onClick={onOpenAiCliSettings}
                  title="配置或一键安装 AI CLI 后可直接在报错处自动分析根因"
                  className="sd-press px-2.5 h-7 rounded-full bg-[var(--surface-2)] hover:bg-[var(--surface-hover)] text-[#c4b5fd] text-[11px] flex items-center gap-1 cursor-pointer"
                >
                  <Bot className="w-3 h-3" />
                  配置 AI CLI 分析
                </button>
              )}
              <button
                type="button"
                onClick={async () => {
                  await navigator.clipboard.writeText(diagnosis.copyText);
                  setCopiedDiagnosis(true);
                  setTimeout(() => setCopiedDiagnosis(false), 1600);
                }}
                className="sd-press px-2.5 h-7 rounded-full bg-[var(--surface-2)] hover:bg-[var(--surface-hover)] text-[var(--text-primary)] text-[11px] font-medium flex items-center gap-1 cursor-pointer"
              >
                {copiedDiagnosis ? (
                  <Check className="w-3 h-3 text-[var(--ok-text)]" />
                ) : (
                  <Copy className="w-3 h-3" />
                )}
                {copiedDiagnosis ? '已复制' : '复制诊断'}
              </button>
              <button
                type="button"
                onClick={() => setDismissedDiagnosisKey(diagnosisKey)}
                title="收起本次诊断"
                className="sd-press w-7 h-7 rounded-full hover:bg-[var(--surface-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] flex items-center justify-center cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          {aiDiagResult && aiDiagResult.key === diagnosisKey && (
            <div className="sd-panel-enter mt-1 p-3 rounded-2xl bg-[var(--surface-2)] border border-[#a78bfa]/35 space-y-1.5">
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="inline-flex items-center gap-1.5 font-semibold text-[#c4b5fd]">
                  <Bot className="w-3.5 h-3.5" />
                  {aiDiagResult.cliUsed} 诊断分析
                  {aiDiagResult.durationMs > 0 && (
                    <span className="font-mono font-normal text-[var(--text-muted)]">
                      ({(aiDiagResult.durationMs / 1000).toFixed(1)}s)
                    </span>
                  )}
                </span>
                <div className="flex items-center gap-1.5">
                  {aiDiagResult.output && (
                    <button
                      type="button"
                      onClick={async () => {
                        await navigator.clipboard.writeText(aiDiagResult.output);
                        setCopiedAiResult(true);
                        setTimeout(() => setCopiedAiResult(false), 1500);
                      }}
                      className="sd-press px-2 py-0.5 rounded-full bg-[var(--surface-3)] hover:bg-[var(--surface-hover)] text-[10.5px] text-[var(--text-primary)] cursor-pointer"
                    >
                      {copiedAiResult ? '已复制' : '复制结果'}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setAiDiagResult(null)}
                    className="sd-press p-1 rounded-full hover:bg-[var(--surface-hover)] text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
              </div>
              {aiDiagResult.error && (
                <div className="text-[11px] text-[var(--err-text)]">{aiDiagResult.error}</div>
              )}
              {aiDiagResult.output && (
                <pre className="text-[11.5px] text-[var(--text-primary)] whitespace-pre-wrap break-words max-h-48 overflow-y-auto leading-relaxed font-sans">
                  {aiDiagResult.output}
                </pre>
              )}
            </div>
          )}
        </div>
      )}

      {/* Main Inset Rounded Log Output Viewport (Zero per-row animation for 60fps virtual scroll) */}
      <div className="relative flex-1 min-h-0 mx-2.5 mb-2.5 rounded-[14px] bg-[var(--log-bg)] border border-[var(--border-subtle)] overflow-hidden">
        <div
          ref={containerRef}
          onScroll={handleScroll}
          onWheel={handleWheel}
          onPointerDown={handlePointerDown}
          onContextMenu={handleLogContextMenu}
          style={{ overflowAnchor: 'none' }}
          className="h-full w-full overflow-auto py-1.5"
        >
          {filteredEntries.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center text-[var(--text-muted)] gap-2 select-none px-4">
              <Terminal className="w-9 h-9 opacity-30" />
              <div className="text-sm text-[var(--text-secondary)]">
                {entries.length === 0
                  ? '暂无控制台日志 — 点击上方 ▶ 启动服务后将实时显示彩色日志'
                  : '当前筛选条件下没有匹配的日志行'}
              </div>
              {entries.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setLevelFilter('ALL');
                    setSearchQuery('');
                    setFilterOnlyMatches(false);
                    setHiddenServiceIds(new Set());
                  }}
                  className="sd-press mt-1 px-3.5 py-1.5 rounded-full bg-[var(--surface-2)] hover:bg-[var(--surface-hover)] text-xs text-[var(--text-primary)] border border-[var(--border-subtle)] cursor-pointer"
                >
                  重置筛选条件
                </button>
              )}
            </div>
          ) : !softWrap ? (
            /* Fixed-height virtualized rendering for 10,000+ lines at 60fps */
            <div style={{ height: `${totalHeight}px`, position: 'relative' }}>
              {filteredEntries.slice(startIdx, endIdx).map((entry, offset) => {
                const idx = startIdx + offset;
                return renderLogRow(entry, idx, {
                  position: 'absolute',
                  top: `${idx * rowHeight}px`,
                  left: 0,
                  right: 0,
                  height: `${rowHeight}px`,
                });
              })}
            </div>
          ) : (
            /* Soft-wrap rendering with expandable head */
            <div>
              {wrapHiddenCount > 0 && (
                <div className="flex justify-center py-2">
                  <button
                    type="button"
                    onClick={() => setWrapVisibleLimit((v) => v + 2000)}
                    className="sd-press px-3.5 py-1 rounded-full bg-[var(--surface-2)] hover:bg-[var(--surface-hover)] border border-[var(--border-subtle)] text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    加载更早日志（还有 {wrapHiddenCount} 行）
                  </button>
                </div>
              )}
              {filteredEntries.slice(wrapSliceStart).map((entry, i) =>
                renderLogRow(entry, wrapSliceStart + i)
              )}
            </div>
          )}
        </div>

        {/* Floating Jump-to-Bottom Pill Button */}
        {!autoScroll && filteredEntries.length > 0 && (
          <button
            type="button"
            onClick={scrollToBottom}
            className="sd-press sd-solid-cta sd-panel-enter absolute bottom-4 right-5 flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white text-xs font-medium shadow-[var(--shadow-pop)] cursor-pointer"
          >
            <ArrowDown className="w-3.5 h-3.5" />
            <span>回到底部</span>
            {unseenCount > 0 && (
              <span className="px-1.5 py-0.2 rounded-full bg-white/20 text-[11px] tabular-nums">
                +{unseenCount}
              </span>
            )}
          </button>
        )}

        {/* Log Viewport Right-Click Context Menu */}
        {contextMenu && (
          <div
            ref={contextMenuRef}
            role="menu"
            style={{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }}
            onContextMenu={(e) => e.preventDefault()}
            className="sd-popover-enter fixed z-50 min-w-[188px] p-1.5 rounded-2xl bg-[var(--surface-2)] border border-[var(--border-subtle)] text-xs text-[var(--text-primary)] select-none"
          >
            {contextMenu.selectedText.length > 0 && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  void navigator.clipboard.writeText(contextMenu.selectedText);
                  setContextMenu(null);
                }}
                className="sd-press w-full px-3 py-1.5 rounded-xl flex items-center gap-2 text-left hover:bg-[var(--surface-hover)] cursor-pointer"
              >
                <Copy className="w-3.5 h-3.5 text-[var(--text-secondary)] shrink-0" />
                <span>{tr('复制选中文本', 'Copy Selection')}</span>
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              disabled={filteredEntries.length === 0}
              onClick={() => {
                void handleCopyAll();
                setContextMenu(null);
              }}
              className="sd-press w-full px-3 py-1.5 rounded-xl flex items-center gap-2 text-left hover:bg-[var(--surface-hover)] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
            >
              <Copy className="w-3.5 h-3.5 text-[var(--text-secondary)] shrink-0" />
              <span>{tr('复制当前日志', 'Copy Logs')}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              disabled={filteredEntries.length === 0}
              onClick={() => {
                handleExport();
                setContextMenu(null);
              }}
              className="sd-press w-full px-3 py-1.5 rounded-xl flex items-center gap-2 text-left hover:bg-[var(--surface-hover)] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
            >
              <Download className="w-3.5 h-3.5 text-[var(--text-secondary)] shrink-0" />
              <span>{tr('导出为 .log 文件', 'Export .log File')}</span>
            </button>
            {!autoScroll && filteredEntries.length > 0 && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  scrollToBottom();
                  setContextMenu(null);
                }}
                className="sd-press w-full px-3 py-1.5 rounded-xl flex items-center gap-2 text-left hover:bg-[var(--surface-hover)] cursor-pointer"
              >
                <ArrowDown className="w-3.5 h-3.5 text-[var(--text-secondary)] shrink-0" />
                <span>{tr('滚动到底部', 'Scroll to Bottom')}</span>
              </button>
            )}
            {onClear && (
              <>
                <div className="my-1 border-t border-[var(--border-subtle)]" />
                <button
                  type="button"
                  role="menuitem"
                  disabled={entries.length === 0}
                  onClick={() => {
                    onClear();
                    setContextMenu(null);
                  }}
                  className="sd-press w-full px-3 py-1.5 rounded-xl flex items-center gap-2 text-left text-[var(--err-text)] hover:bg-[var(--err-container)] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5 shrink-0" />
                  <span>{tr('清空日志', 'Clear Logs')}</span>
                </button>
              </>
            )}
          </div>
        )}
      </div>

      {/* Optional Interactive Stdin Pill Input Bar */}
      {canSendStdin && onSendStdin && (
        <form
          onSubmit={handleSendStdinSubmit}
          className="shrink-0 mx-2.5 mb-2.5 flex items-center gap-2 px-3 py-1.5 rounded-full bg-[var(--surface-2)] border border-[var(--border-subtle)] focus-within:border-[var(--accent)]"
        >
          <span className="text-[var(--accent-text)] font-mono text-xs select-none pl-1">&gt;_</span>
          <input
            value={stdinValue}
            onChange={(e) => setStdinValue(e.target.value)}
            placeholder="向运行中的进程发送标准输入 (stdin)，按 Enter 发送..."
            className="flex-1 bg-transparent text-xs font-mono-log text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none"
          />
          <button
            type="submit"
            disabled={!stdinValue.trim()}
            className="sd-press sd-solid-cta px-3 py-1 rounded-full bg-[var(--accent)] disabled:opacity-40 hover:bg-[var(--accent-hover)] text-white text-xs font-medium flex items-center gap-1 cursor-pointer"
          >
            <Send className="w-3 h-3" />
            发送
          </button>
        </form>
      )}
    </div>
  );
};
