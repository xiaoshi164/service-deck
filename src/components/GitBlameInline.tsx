import React, { useEffect, useRef, useState } from 'react';
import { Check, Copy, GitCommitHorizontal, User } from 'lucide-react';
import type { WorkspaceLineBlameResponse } from '../../shared/types';
import { useI18n } from '../lib/i18n';

export function formatBlameDate(ms?: number): { relative: string; full: string } {
  if (!ms) return { relative: '', full: '' };
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  const full = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(
    d.getHours()
  )}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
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

interface GitBlameInlineTagProps {
  blame: WorkspaceLineBlameResponse;
  line: number;
  onShowToast?: (msg: string) => void;
  className?: string;
}

export const GitBlameInlineTag: React.FC<GitBlameInlineTagProps> = ({
  blame,
  line,
  onShowToast,
  className = '',
}) => {
  const { tr } = useI18n();
  const anchorRef = useRef<HTMLSpanElement>(null);
  const closeTimerRef = useRef<number | null>(null);
  const [popoverPos, setPopoverPos] = useState<{ left: number; top: number } | null>(null);
  const [copied, setCopied] = useState(false);

  const clearCloseTimer = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  useEffect(() => {
    return () => clearCloseTimer();
  }, []);

  // Dismiss popover when line or commit changes
  useEffect(() => {
    setPopoverPos(null);
    setCopied(false);
  }, [line, blame.commit, blame.uncommitted]);

  if (!blame.available) return null;

  const { relative, full } = formatBlameDate(blame.authorTimeMs);
  const inlineText = blame.uncommitted
    ? tr('你 · 尚未提交的修改', 'You · Uncommitted changes')
    : [
        [blame.author || tr('未知作者', 'Unknown'), relative].filter(Boolean).join('，'),
        blame.summary?.trim(),
      ]
        .filter(Boolean)
        .join(' · ');

  const openPopover = () => {
    clearCloseTimer();
    const el = anchorRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const cardW = 340;
    const cardH = 152;
    const left = Math.max(12, Math.min(rect.left, window.innerWidth - cardW - 12));
    const preferBelow = rect.bottom + 8 + cardH <= window.innerHeight - 12;
    const top = preferBelow
      ? rect.bottom + 6
      : Math.max(12, rect.top - cardH - 6);
    setPopoverPos({ left, top });
  };

  const scheduleClose = () => {
    clearCloseTimer();
    closeTimerRef.current = window.setTimeout(() => {
      setPopoverPos(null);
    }, 150);
  };

  const handleCopyCommit = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!blame.commit || blame.uncommitted) return;
    void navigator.clipboard.writeText(blame.commit);
    setCopied(true);
    onShowToast?.(tr(`已复制 Commit: ${blame.commit}`, `Copied commit: ${blame.commit}`));
    window.setTimeout(() => setCopied(false), 1400);
  };

  return (
    <>
      <span
        ref={anchorRef}
        onMouseEnter={openPopover}
        onMouseLeave={scheduleClose}
        onClick={(e) => {
          e.stopPropagation();
          if (popoverPos) setPopoverPos(null);
          else openPopover();
        }}
        onDoubleClick={(e) => e.stopPropagation()}
        className={`pointer-events-auto inline-flex items-center max-w-full truncate select-none cursor-default text-[var(--text-muted)]/70 hover:text-[var(--text-secondary)] transition-colors font-sans italic ${className}`}
      >
        <span className="truncate">{inlineText}</span>
      </span>

      {popoverPos && (
        <div
          onMouseEnter={clearCloseTimer}
          onMouseLeave={scheduleClose}
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          style={{ left: `${popoverPos.left}px`, top: `${popoverPos.top}px` }}
          className="fixed z-[80] w-[340px] max-w-[calc(100vw-24px)] rounded-xl bg-[#21242c] border border-white/[0.12] shadow-2xl shadow-black/55 p-3 text-[12px] text-[#e6e8ee] not-italic font-sans select-text space-y-2"
        >
          {blame.uncommitted ? (
            <>
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 font-medium text-[#f0c674]">
                  <User className="w-3.5 h-3.5 shrink-0" />
                  <span>{tr('你（未提交修改）', 'You (Uncommitted)')}</span>
                </div>
                <span className="text-[10.5px] font-mono text-[#7c8393]">L{line}</span>
              </div>
              <div className="text-[11.5px] text-[#9aa0ae] leading-relaxed">
                {tr('该行属于本地工作区修改，尚未提交到 Git 仓库。', 'This line has local uncommitted changes.')}
              </div>
            </>
          ) : (
            <>
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 font-medium text-white">
                    <User className="w-3.5 h-3.5 text-[#70b8ff] shrink-0" />
                    <span className="truncate">{blame.author || tr('未知作者', 'Unknown')}</span>
                  </div>
                  {blame.authorMail && (
                    <div className="text-[11px] text-[#7c8393] truncate pl-5">
                      &lt;{blame.authorMail}&gt;
                    </div>
                  )}
                </div>
                <span className="text-[10.5px] font-mono text-[#7c8393] shrink-0">L{line}</span>
              </div>

              {full && (
                <div className="text-[11px] text-[#9aa0ae] tabular-nums">
                  {full}
                  {relative ? ` (${relative})` : ''}
                </div>
              )}

              {blame.summary && (
                <div className="text-[12px] text-[#e6e8ee] leading-snug break-words bg-[#181a1f] px-2.5 py-1.5 rounded-lg border border-white/[0.06]">
                  {blame.summary}
                </div>
              )}

              {blame.commit && (
                <div className="flex items-center justify-between gap-2 pt-0.5">
                  <span className="inline-flex items-center gap-1 font-mono text-[11px] text-[#70b8ff]">
                    <GitCommitHorizontal className="w-3.5 h-3.5" />
                    <span>{blame.commit}</span>
                  </span>
                  <button
                    type="button"
                    onClick={handleCopyCommit}
                    className="px-2 py-1 rounded-md bg-[#282c35] hover:bg-[#323744] border border-white/[0.08] text-[11px] text-[#e6e8ee] inline-flex items-center gap-1 cursor-pointer transition-colors"
                  >
                    {copied ? (
                      <Check className="w-3 h-3 text-[#4ade80]" />
                    ) : (
                      <Copy className="w-3 h-3" />
                    )}
                    <span>{copied ? tr('已复制', 'Copied') : tr('复制 Commit', 'Copy Commit')}</span>
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </>
  );
};
