import React from 'react';
import { extractLogSourceRefs, type LogSourceRef } from '../../shared/logNavigation';

interface AnsiStyle {
  color?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
}

export interface AnsiSegment {
  text: string;
  style: AnsiStyle;
}

// Theme-aware ANSI terminal palette driven by CSS variables (auto-adapts to Dark / Light / Slate / Warm)
const STANDARD_COLORS: Record<number, string> = {
  30: 'var(--ansi-black, #6f737a)',
  31: 'var(--ansi-red, #f75464)',
  32: 'var(--ansi-green, #6aab73)',
  33: 'var(--ansi-yellow, #e5c07b)',
  34: 'var(--ansi-blue, #56a8f5)',
  35: 'var(--ansi-magenta, #c77dbb)',
  36: 'var(--ansi-cyan, #2aacb8)',
  37: 'var(--ansi-white, #dfe1e5)',
  90: 'var(--ansi-bright-black, #7a7e85)',
  91: 'var(--ansi-bright-red, #ff6b7a)',
  92: 'var(--ansi-bright-green, #7ec787)',
  93: 'var(--ansi-bright-yellow, #f2d08a)',
  94: 'var(--ansi-bright-blue, #70b8ff)',
  95: 'var(--ansi-bright-magenta, #de92d3)',
  96: 'var(--ansi-bright-cyan, #47c5d1)',
  97: 'var(--ansi-bright-white, #ffffff)',
};

const BG_COLORS: Record<number, string> = {
  40: '#2b2d30',
  41: '#5e2329',
  42: '#234a2b',
  43: '#54431e',
  44: '#1f3b66',
  45: '#4d2849',
  46: '#1c4a52',
  47: '#4e5157',
  100: '#393b40',
  101: '#7a2b34',
  102: '#2f633a',
  103: '#6e5826',
  104: '#294f87',
  105: '#663460',
  106: '#245e69',
  107: '#6f737a',
};

function xterm256ToHex(n: number): string {
  if (n < 16) {
    const base = [
      '#1e1f22', '#f75464', '#6aab73', '#e5c07b', '#56a8f5', '#c77dbb', '#2aacb8', '#dfe1e5',
      '#7a7e85', '#ff6b7a', '#7ec787', '#f2d08a', '#70b8ff', '#de92d3', '#47c5d1', '#ffffff',
    ];
    return base[n] || '#dfe1e5';
  }
  if (n >= 16 && n <= 231) {
    const idx = n - 16;
    const r = Math.floor(idx / 36);
    const g = Math.floor((idx % 36) / 6);
    const b = idx % 6;
    const map = [0, 95, 135, 175, 215, 255];
    return `rgb(${map[r]}, ${map[g]}, ${map[b]})`;
  }
  const gray = 8 + (n - 232) * 10;
  return `rgb(${gray}, ${gray}, ${gray})`;
}

const ANSI_TOKEN_RE = /\x1b\[([0-9;]*)m|\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g;

export function parseAnsi(raw: string): AnsiSegment[] {
  const segments: AnsiSegment[] = [];
  let current: AnsiStyle = {};
  let lastIndex = 0;

  ANSI_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ANSI_TOKEN_RE.exec(raw)) !== null) {
    if (match.index > lastIndex) {
      segments.push({
        text: raw.slice(lastIndex, match.index),
        style: { ...current },
      });
    }
    lastIndex = ANSI_TOKEN_RE.lastIndex;

    // Only SGR codes (ending in m) update styling
    if (match[1] !== undefined) {
      const codes = match[1] === '' ? [0] : match[1].split(';').map((s) => Number(s));
      for (let i = 0; i < codes.length; i++) {
        const c = codes[i];
        if (c === 0) {
          current = {};
        } else if (c === 1) {
          current.bold = true;
        } else if (c === 2) {
          current.dim = true;
        } else if (c === 3) {
          current.italic = true;
        } else if (c === 4) {
          current.underline = true;
        } else if (c === 22) {
          current.bold = false;
          current.dim = false;
        } else if (c === 23) {
          current.italic = false;
        } else if (c === 24) {
          current.underline = false;
        } else if (c === 39) {
          current.color = undefined;
        } else if (c === 49) {
          current.bg = undefined;
        } else if (STANDARD_COLORS[c]) {
          current.color = STANDARD_COLORS[c];
        } else if (BG_COLORS[c]) {
          current.bg = BG_COLORS[c];
        } else if (c === 38 && codes[i + 1] === 5 && codes[i + 2] !== undefined) {
          current.color = xterm256ToHex(codes[i + 2]);
          i += 2;
        } else if (c === 48 && codes[i + 1] === 5 && codes[i + 2] !== undefined) {
          current.bg = xterm256ToHex(codes[i + 2]);
          i += 2;
        } else if (c === 38 && codes[i + 1] === 2 && codes[i + 4] !== undefined) {
          current.color = `rgb(${codes[i + 2]}, ${codes[i + 3]}, ${codes[i + 4]})`;
          i += 4;
        } else if (c === 48 && codes[i + 1] === 2 && codes[i + 4] !== undefined) {
          current.bg = `rgb(${codes[i + 2]}, ${codes[i + 3]}, ${codes[i + 4]})`;
          i += 4;
        }
      }
    }
  }

  if (lastIndex < raw.length) {
    segments.push({
      text: raw.slice(lastIndex),
      style: { ...current },
    });
  }

  return segments;
}

const URL_SPLIT_RE = /(https?:\/\/[^\s"'<>)\]]+)/gi;

function renderHighlightOnly(
  text: string,
  highlightRe: RegExp | null,
  isActiveRow: boolean,
  keyPrefix: string
): React.ReactNode {
  if (!highlightRe) return text;
  const nodes: React.ReactNode[] = [];
  const re = new RegExp(
    highlightRe.source,
    highlightRe.flags.includes('g') ? highlightRe.flags : `${highlightRe.flags}g`
  );
  let last = 0;
  let m: RegExpExecArray | null;
  let idx = 0;

  while ((m = re.exec(text)) !== null) {
    if (m[0].length === 0) {
      re.lastIndex++;
      continue;
    }
    if (m.index > last) {
      nodes.push(text.slice(last, m.index));
    }
    nodes.push(
      <mark
        key={`${keyPrefix}-m-${idx++}`}
        className={
          isActiveRow
            ? 'bg-[#e5a00d] text-[#111] font-semibold rounded-[2px] px-[1px]'
            : 'bg-[#665018] text-[#fff2cc] rounded-[2px] px-[1px]'
        }
      >
        {m[0]}
      </mark>
    );
    last = m.index + m[0].length;
  }

  if (last < text.length) {
    nodes.push(text.slice(last));
  }
  return nodes.length > 0 ? nodes : text;
}

function renderTextWithUrlsAndHighlight(
  text: string,
  highlightRe: RegExp | null,
  isActiveRow: boolean,
  keyPrefix: string
): React.ReactNode {
  const parts = text.split(URL_SPLIT_RE);
  if (parts.length === 1) {
    return renderHighlightOnly(text, highlightRe, isActiveRow, keyPrefix);
  }
  return parts.map((part, i) =>
    i % 2 === 1 ? (
      <a
        key={`${keyPrefix}-u-${i}`}
        href={part}
        target="_blank"
        rel="noopener noreferrer"
        className="underline decoration-[var(--accent-text)]/60 text-[var(--accent-text)] hover:brightness-110"
        onClick={(e) => e.stopPropagation()}
      >
        {renderHighlightOnly(part, highlightRe, isActiveRow, `${keyPrefix}-u-${i}`)}
      </a>
    ) : (
      <React.Fragment key={`${keyPrefix}-t-${i}`}>
        {renderHighlightOnly(part, highlightRe, isActiveRow, `${keyPrefix}-t-${i}`)}
      </React.Fragment>
    )
  );
}

function renderSegmentWithSourceRefs(
  text: string,
  segStart: number,
  sourceRefs: LogSourceRef[],
  highlightRe: RegExp | null,
  isActiveRow: boolean,
  keyPrefix: string,
  serviceId?: string,
  onClickSourceRef?: (serviceId: string, ref: LogSourceRef) => void
): React.ReactNode {
  if (!onClickSourceRef || !serviceId || sourceRefs.length === 0) {
    return renderTextWithUrlsAndHighlight(text, highlightRe, isActiveRow, keyPrefix);
  }

  const segEnd = segStart + text.length;
  const overlapping = sourceRefs.filter((r) => r.start < segEnd && r.end > segStart);
  if (overlapping.length === 0) {
    return renderTextWithUrlsAndHighlight(text, highlightRe, isActiveRow, keyPrefix);
  }

  const nodes: React.ReactNode[] = [];
  let cursor = 0;

  for (let idx = 0; idx < overlapping.length; idx++) {
    const ref = overlapping[idx];
    const localStart = Math.max(0, ref.start - segStart);
    const localEnd = Math.min(text.length, ref.end - segStart);
    if (localStart > cursor) {
      nodes.push(
        <React.Fragment key={`${keyPrefix}-p-${idx}`}>
          {renderTextWithUrlsAndHighlight(
            text.slice(cursor, localStart),
            highlightRe,
            isActiveRow,
            `${keyPrefix}-p-${idx}`
          )}
        </React.Fragment>
      );
    }
    const slice = text.slice(localStart, localEnd);
    const locLabel = ref.column
      ? `${ref.fileName}:${ref.line}:${ref.column}`
      : `${ref.fileName}:${ref.line}`;
    nodes.push(
      <span
        key={`${keyPrefix}-src-${idx}`}
        role="link"
        tabIndex={0}
        title={`点击跳转到源码 ${locLabel}`}
        onClick={(e) => {
          const sel = window.getSelection?.()?.toString();
          if (sel && sel.length > 0) return;
          e.stopPropagation();
          onClickSourceRef(serviceId, ref);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            e.stopPropagation();
            onClickSourceRef(serviceId, ref);
          }
        }}
        className="underline decoration-dotted decoration-[var(--accent-text)]/75 hover:decoration-solid text-[var(--accent-text)] hover:brightness-115 cursor-pointer rounded-[2px] hover:bg-[var(--accent-soft)] transition-colors"
      >
        {renderHighlightOnly(slice, highlightRe, isActiveRow, `${keyPrefix}-src-${idx}`)}
      </span>
    );
    cursor = localEnd;
  }

  if (cursor < text.length) {
    nodes.push(
      <React.Fragment key={`${keyPrefix}-tail`}>
        {renderTextWithUrlsAndHighlight(
          text.slice(cursor),
          highlightRe,
          isActiveRow,
          `${keyPrefix}-tail`
        )}
      </React.Fragment>
    );
  }

  return nodes;
}

export const AnsiLine: React.FC<{
  raw: string;
  highlightRe: RegExp | null;
  isActiveMatchRow?: boolean;
  serviceId?: string;
  onClickSourceRef?: (serviceId: string, ref: LogSourceRef) => void;
}> = React.memo(({ raw, highlightRe, isActiveMatchRow = false, serviceId, onClickSourceRef }) => {
  const { segments, sourceRefs } = React.useMemo(() => {
    const segs = parseAnsi(raw);
    if (!onClickSourceRef || !serviceId) {
      return { segments: segs, sourceRefs: [] as LogSourceRef[] };
    }
    const plain = segs.map((s) => s.text).join('');
    return { segments: segs, sourceRefs: extractLogSourceRefs(plain) };
  }, [raw, serviceId, Boolean(onClickSourceRef)]);

  let offset = 0;

  return (
    <>
      {segments.map((seg, i) => {
        const segStart = offset;
        offset += seg.text.length;
        const s = seg.style;
        const inlineStyle: React.CSSProperties = {};
        if (s.color) inlineStyle.color = s.color;
        if (s.bg) inlineStyle.backgroundColor = s.bg;
        if (s.bold) inlineStyle.fontWeight = 600;
        if (s.dim) inlineStyle.opacity = 0.62;
        if (s.italic) inlineStyle.fontStyle = 'italic';
        if (s.underline) inlineStyle.textDecoration = 'underline';

        const content = renderSegmentWithSourceRefs(
          seg.text,
          segStart,
          sourceRefs,
          highlightRe,
          isActiveMatchRow,
          String(i),
          serviceId,
          onClickSourceRef
        );

        if (Object.keys(inlineStyle).length === 0) {
          return <React.Fragment key={i}>{content}</React.Fragment>;
        }
        return (
          <span key={i} style={inlineStyle}>
            {content}
          </span>
        );
      })}
    </>
  );
});
