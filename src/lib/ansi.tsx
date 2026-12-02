import React from 'react';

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

function renderTextWithUrlsAndHighlight(
  text: string,
  highlightRe: RegExp | null,
  isActiveRow: boolean,
  keyPrefix: string
): React.ReactNode {
  if (!highlightRe) {
    // Linkify URLs only
    const parts = text.split(URL_SPLIT_RE);
    if (parts.length === 1) return text;
    return parts.map((part, i) =>
      i % 2 === 1 ? (
        <a
          key={`${keyPrefix}-u-${i}`}
          href={part}
          target="_blank"
          rel="noopener noreferrer"
          className="underline decoration-[#56a8f5]/60 text-[#56a8f5] hover:text-[#82c0ff]"
          onClick={(e) => e.stopPropagation()}
        >
          {part}
        </a>
      ) : (
        part
      )
    );
  }

  // Apply search highlight
  const nodes: React.ReactNode[] = [];
  const re = new RegExp(highlightRe.source, highlightRe.flags.includes('g') ? highlightRe.flags : `${highlightRe.flags}g`);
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
  return nodes;
}

export const AnsiLine: React.FC<{
  raw: string;
  highlightRe: RegExp | null;
  isActiveMatchRow?: boolean;
}> = React.memo(({ raw, highlightRe, isActiveMatchRow = false }) => {
  const segments = React.useMemo(() => parseAnsi(raw), [raw]);

  return (
    <>
      {segments.map((seg, i) => {
        const s = seg.style;
        const inlineStyle: React.CSSProperties = {};
        if (s.color) inlineStyle.color = s.color;
        if (s.bg) inlineStyle.backgroundColor = s.bg;
        if (s.bold) inlineStyle.fontWeight = 600;
        if (s.dim) inlineStyle.opacity = 0.62;
        if (s.italic) inlineStyle.fontStyle = 'italic';
        if (s.underline) inlineStyle.textDecoration = 'underline';

        const content = renderTextWithUrlsAndHighlight(
          seg.text,
          highlightRe,
          isActiveMatchRow,
          String(i)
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
