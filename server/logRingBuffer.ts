import type { LogEntry } from '../shared/types.js';

export const DEFAULT_MAX_LOG_LINES = 10_000;
export const DEFAULT_MAX_LOG_BYTES = 32 * 1024 * 1024;
export const DEFAULT_MAX_LOG_ENTRY_BYTES = 256 * 1024;
const ENTRY_FIXED_OVERHEAD_BYTES = 128;

/** Bound a pipe before it reaches the ring, even if the producer never sends a newline. */
export class LogLineReader {
  private pending = '';
  private skipping = false;
  private previousCR = false;
  private readonly limit = Math.floor(DEFAULT_MAX_LOG_ENTRY_BYTES / 4);

  constructor(private readonly emit: (line: string) => void) {}

  push(chunk: string): void {
    if (!chunk) return;
    let start = this.previousCR && chunk.startsWith('\n') ? 1 : 0;
    this.previousCR = chunk.endsWith('\r');
    while (start < chunk.length) {
      const boundary = chunk.slice(start).search(/[\r\n]/);
      const end = boundary < 0 ? chunk.length : start + boundary;
      if (!this.skipping) {
        const room = this.limit - this.pending.length;
        this.pending += chunk.slice(start, Math.min(end, start + room));
        if (end - start > room) {
          if (/[\uD800-\uDBFF]$/.test(this.pending)) this.pending = this.pending.slice(0, -1);
          this.emit(this.pending + '... [truncated]');
          this.pending = '';
          this.skipping = true;
        }
      }
      if (boundary < 0) return;
      if (!this.skipping) this.emit(this.pending);
      this.pending = '';
      this.skipping = false;
      start = end + (chunk[end] === '\r' && chunk[end + 1] === '\n' ? 2 : 1);
    }
  }

  finish(): void {
    if (this.pending) this.emit(this.pending);
    this.pending = '';
    this.skipping = false;
    this.previousCR = false;
  }
}

function estimateEntryBytes(entry: LogEntry): number {
  return (entry.raw.length + entry.plain.length) * 2 + ENTRY_FIXED_OVERHEAD_BYTES;
}

function truncateTextForUnits(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) return text;
  if (maxUnits <= 0) return '';
  const approxSuffix = `... [truncated ${text.length} chars]`;
  if (approxSuffix.length >= maxUnits) {
    let end = maxUnits;
    if (end > 0 && end < text.length) {
      const code = text.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    return text.slice(0, end);
  }
  let keep = maxUnits - approxSuffix.length;
  if (keep > 0 && keep < text.length) {
    const code = text.charCodeAt(keep - 1);
    if (code >= 0xd800 && code <= 0xdbff) keep -= 1;
  }
  const omitted = text.length - keep;
  return `${text.slice(0, keep)}... [truncated ${omitted} chars]`;
}

function capEntryToBudget(entry: LogEntry, maxEntryBytes: number): LogEntry {
  if (estimateEntryBytes(entry) <= maxEntryBytes) {
    return entry;
  }
  const payloadBytes = Math.max(0, maxEntryBytes - ENTRY_FIXED_OVERHEAD_BYTES);
  const maxFieldUnits = Math.floor(payloadBytes / 4);
  const raw = truncateTextForUnits(entry.raw, maxFieldUnits);
  const plain = truncateTextForUnits(entry.plain, maxFieldUnits);
  return { ...entry, raw, plain };
}

/**
 * Fixed-capacity O(1) circular log buffer with dual line + byte bounds and
 * O(log N) binary-search cursor queries for strictly monotonic entry IDs.
 */
export class LogRingBuffer {
  private readonly maxLines: number;
  private readonly maxBytes: number;
  private readonly maxEntryBytes: number;
  private slots: Array<LogEntry | undefined>;
  private head = 0;
  private count = 0;
  private totalBytes = 0;
  private evicted = false;

  constructor(
    maxLines = DEFAULT_MAX_LOG_LINES,
    maxBytes = DEFAULT_MAX_LOG_BYTES,
    maxEntryBytes = DEFAULT_MAX_LOG_ENTRY_BYTES
  ) {
    this.maxLines = Math.max(1, maxLines);
    this.maxBytes = Math.max(1024, maxBytes);
    this.maxEntryBytes = Math.max(1024, Math.min(maxEntryBytes, this.maxBytes));
    this.slots = new Array<LogEntry | undefined>(this.maxLines);
  }

  get length(): number {
    return this.count;
  }

  get byteLength(): number {
    return this.totalBytes;
  }

  get hasEvicted(): boolean {
    return this.evicted;
  }

  get capacity(): number {
    return this.maxLines;
  }

  push(entry: LogEntry): LogEntry {
    const bounded = capEntryToBudget(entry, this.maxEntryBytes);
    const entryBytes = estimateEntryBytes(bounded);
    if (this.count === this.maxLines) {
      const oldest = this.slots[this.head];
      if (oldest) {
        this.totalBytes = Math.max(0, this.totalBytes - estimateEntryBytes(oldest));
      }
      this.slots[this.head] = bounded;
      this.head = (this.head + 1) % this.maxLines;
      this.totalBytes += entryBytes;
      this.evicted = true;
    } else {
      const writeIdx = (this.head + this.count) % this.maxLines;
      this.slots[writeIdx] = bounded;
      this.count += 1;
      this.totalBytes += entryBytes;
    }

    while (this.count > 1 && this.totalBytes > this.maxBytes) {
      const oldest = this.slots[this.head];
      if (oldest) {
        this.totalBytes = Math.max(0, this.totalBytes - estimateEntryBytes(oldest));
      }
      this.slots[this.head] = undefined;
      this.head = (this.head + 1) % this.maxLines;
      this.count -= 1;
      this.evicted = true;
    }
    return bounded;
  }

  at(logicalIndex: number): LogEntry | undefined {
    if (logicalIndex < 0 || logicalIndex >= this.count) return undefined;
    return this.slots[(this.head + logicalIndex) % this.maxLines];
  }

  last(): LogEntry | undefined {
    return this.count > 0 ? this.at(this.count - 1) : undefined;
  }

  clear(): void {
    this.slots = new Array<LogEntry | undefined>(this.maxLines);
    this.head = 0;
    this.count = 0;
    this.totalBytes = 0;
    this.evicted = false;
  }

  toArray(limit?: number): LogEntry[] {
    const take = limit && limit > 0 && limit < this.count ? limit : this.count;
    if (take === 0) return [];
    const startLogical = this.count - take;
    const out = new Array<LogEntry>(take);
    for (let i = 0; i < take; i++) {
      out[i] = this.slots[(this.head + startLogical + i) % this.maxLines]!;
    }
    return out;
  }

  getSince(options?: { limit?: number; afterId?: number }): { entries: LogEntry[]; reset: boolean } {
    const limit = options?.limit && options.limit > 0 ? options.limit : undefined;
    const afterId = options?.afterId && options.afterId > 0 ? options.afterId : undefined;

    if (!afterId) {
      return { entries: this.toArray(limit), reset: false };
    }
    if (this.count === 0) {
      return { entries: [], reset: true };
    }

    const lastServerId = this.at(this.count - 1)!.id;
    let lo = 0;
    let hi = this.count;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.at(mid)!.id < afterId) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }

    const anchorPresent = lo < this.count && this.at(lo)!.id === afterId;
    if (lastServerId < afterId || (this.count < this.maxLines && !this.evicted && !anchorPresent)) {
      return { entries: this.toArray(limit), reset: true };
    }

    const firstNew = anchorPresent ? lo + 1 : lo;
    const avail = this.count - firstNew;
    if (avail <= 0) {
      return { entries: [], reset: false };
    }
    const take = limit && limit < avail ? limit : avail;
    const startLogical = this.count - take;
    const out = new Array<LogEntry>(take);
    for (let i = 0; i < take; i++) {
      out[i] = this.slots[(this.head + startLogical + i) % this.maxLines]!;
    }
    return { entries: out, reset: false };
  }
}
