import type { LogEntry } from '../shared/types.js';

export const DEFAULT_MAX_LOG_LINES = 10_000;
export const DEFAULT_MAX_LOG_BYTES = 32 * 1024 * 1024;

function estimateEntryBytes(entry: LogEntry): number {
  return (entry.raw.length + entry.plain.length) * 2 + 128;
}

/**
 * Fixed-capacity O(1) circular log buffer with dual line + byte bounds and
 * O(log N) binary-search cursor queries for strictly monotonic entry IDs.
 */
export class LogRingBuffer {
  private readonly maxLines: number;
  private readonly maxBytes: number;
  private slots: Array<LogEntry | undefined>;
  private head = 0;
  private count = 0;
  private totalBytes = 0;
  private evicted = false;

  constructor(maxLines = DEFAULT_MAX_LOG_LINES, maxBytes = DEFAULT_MAX_LOG_BYTES) {
    this.maxLines = Math.max(1, maxLines);
    this.maxBytes = Math.max(1024, maxBytes);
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

  push(entry: LogEntry): void {
    const entryBytes = estimateEntryBytes(entry);
    if (this.count === this.maxLines) {
      const oldest = this.slots[this.head];
      if (oldest) {
        this.totalBytes = Math.max(0, this.totalBytes - estimateEntryBytes(oldest));
      }
      this.slots[this.head] = entry;
      this.head = (this.head + 1) % this.maxLines;
      this.totalBytes += entryBytes;
      this.evicted = true;
    } else {
      const writeIdx = (this.head + this.count) % this.maxLines;
      this.slots[writeIdx] = entry;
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
