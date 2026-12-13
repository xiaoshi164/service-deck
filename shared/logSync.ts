import type { LogEntry } from './types.js';

export const MAX_CLIENT_LOG_LINES = 10_000;

/**
 * Merge historical/incremental log batches with live WebSocket log entries,
 * deduplicating by monotonic `entry.id` and preserving chronological order.
 */
export function mergeLogEntries(
  existing: LogEntry[],
  incoming: LogEntry[],
  reset = false,
  maxLines = MAX_CLIENT_LOG_LINES
): LogEntry[] {
  if (reset) {
    if (incoming.length === 0) return [];
    const byId = new Map<number, LogEntry>();
    for (const entry of incoming) {
      byId.set(entry.id, entry);
    }
    const sorted = Array.from(byId.values()).sort((a, b) => a.id - b.id);
    return sorted.length > maxLines ? sorted.slice(sorted.length - maxLines) : sorted;
  }

  if (incoming.length === 0) return existing;

  // Fast path: strictly newer live batch with no overlap
  if (existing.length === 0 || incoming[0].id > existing[existing.length - 1].id) {
    let strictlyOrdered = true;
    for (let i = 1; i < incoming.length; i++) {
      if (incoming[i].id <= incoming[i - 1].id) {
        strictlyOrdered = false;
        break;
      }
    }
    if (strictlyOrdered) {
      if (incoming.length >= maxLines) return incoming.slice(incoming.length - maxLines);
      const keepFrom = Math.max(0, existing.length + incoming.length - maxLines);
      return (keepFrom > 0 ? existing.slice(keepFrom) : existing).concat(incoming);
    }
  }

  const byId = new Map<number, LogEntry>();
  for (const entry of existing) {
    byId.set(entry.id, entry);
  }
  for (const entry of incoming) {
    byId.set(entry.id, entry);
  }
  const merged = Array.from(byId.values()).sort((a, b) => a.id - b.id);
  return merged.length > maxLines ? merged.slice(merged.length - maxLines) : merged;
}

const compareLogs = (a: LogEntry, b: LogEntry) => a.ts - b.ts || a.id - b.id;
const chronologicalCache = new WeakMap<LogEntry[], LogEntry[]>();

/** Merge only the requested tail. Service logs are usually chronological, but timestamps can jump. */
export function mergeGroupLogTail(sources: LogEntry[][], limit: number): LogEntry[] {
  const heap: Array<{ rows: LogEntry[]; index: number }> = [];
  for (const source of sources) {
    if (source.length === 0) continue;
    let rows = chronologicalCache.get(source);
    if (!rows) {
      const ordered = source.every((row, index) => index === 0 || compareLogs(source[index - 1], row) <= 0);
      rows = ordered ? source : source.slice().sort(compareLogs);
      chronologicalCache.set(source, rows);
    }
    heap.push({ rows, index: rows.length - 1 });
  }
  const isLater = (a: number, b: number) =>
    compareLogs(heap[a].rows[heap[a].index], heap[b].rows[heap[b].index]) > 0;
  const siftDown = (start: number) => {
    let parent = start;
    while (parent * 2 + 1 < heap.length) {
      const left = parent * 2 + 1;
      const right = left + 1;
      const child = right < heap.length && isLater(right, left) ? right : left;
      if (!isLater(child, parent)) break;
      [heap[parent], heap[child]] = [heap[child], heap[parent]];
      parent = child;
    }
  };
  for (let i = Math.floor(heap.length / 2) - 1; i >= 0; i--) siftDown(i);

  const tail: LogEntry[] = [];
  while (heap.length > 0 && tail.length < limit) {
    const newest = heap[0];
    tail.push(newest.rows[newest.index--]);
    if (newest.index < 0) {
      const last = heap.pop()!;
      if (heap.length > 0) heap[0] = last;
    }
    siftDown(0);
  }
  return tail.reverse();
}

const FLUSH_INTERVAL_MS = 100;
const EMPTY_LOGS: LogEntry[] = [];
type Listener = () => void;

export interface HistoryRequest {
  serviceId: string;
  afterId?: number;
  live: LogEntry[];
}

export interface HistoryFetchResult {
  entries: LogEntry[];
  reset?: boolean;
}

export type HistorySyncOutcome = 'ok' | 'error' | 'queued' | 'stale';

interface PendingSync {
  full: boolean;
  afterId?: number;
  fetcher: (afterId?: number) => Promise<HistoryFetchResult>;
}

function appendPending(queue: LogEntry[], batch: LogEntry[]): LogEntry[] {
  for (const entry of batch) queue.push(entry);
  return queue.length > MAX_CLIENT_LOG_LINES * 2 ? mergeLogEntries([], queue, true) : queue;
}

function maxEntryId(entries: LogEntry[] | undefined): number | undefined {
  if (!entries || entries.length === 0) return undefined;
  let maxId = entries[0].id;
  for (let i = 1; i < entries.length; i++) {
    if (entries[i].id > maxId) maxId = entries[i].id;
  }
  return maxId;
}

export class LiveLogStore {
  private readonly entries = new Map<string, LogEntry[]>();
  private readonly pending = new Map<string, LogEntry[]>();
  private readonly requests = new Map<string, HistoryRequest>();
  private readonly pendingSync = new Map<string, PendingSync>();
  private readonly changed = new Set<string>();
  private readonly subscribers = new Map<string, Set<Listener>>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private activeAttachments = 0;
  private disposed = false;

  get(serviceId: string): LogEntry[] {
    if (this.flushService(serviceId) && this.subscribers.has(serviceId)) {
      this.changed.add(serviceId);
      this.schedule();
    }
    return this.entries.get(serviceId) ?? EMPTY_LOGS;
  }

  getLastId(serviceId: string): number | undefined {
    const committed = this.entries.get(serviceId)?.at(-1)?.id;
    const pendingMax = maxEntryId(this.pending.get(serviceId));
    if (committed === undefined) return pendingMax;
    if (pendingMax === undefined) return committed;
    return Math.max(committed, pendingMax);
  }

  activeSyncIds(): string[] {
    return [...this.requests.keys()];
  }

  receive(serviceId: string, batch: LogEntry[]) {
    if (batch.length === 0) return;
    this.pending.set(serviceId, appendPending(this.pending.get(serviceId) ?? [], batch));
    const request = this.requests.get(serviceId);
    if (request?.afterId !== undefined) {
      request.live = appendPending(request.live, batch);
    }
    if (this.subscribers.has(serviceId)) {
      this.schedule();
    }
  }

  beginHistory(serviceId: string, incremental = false, afterIdOverride?: number): HistoryRequest {
    const afterId = incremental
      ? (afterIdOverride ?? (this.entries.get(serviceId) ?? EMPTY_LOGS).at(-1)?.id)
      : undefined;
    const live = afterId === undefined ? [] : this.pending.get(serviceId)?.slice() ?? [];
    const request = { serviceId, afterId, live };
    this.requests.set(serviceId, request);
    return request;
  }

  mergeHistory(request: HistoryRequest, entries: LogEntry[], reset: boolean): boolean {
    const { serviceId } = request;
    if (this.requests.get(serviceId) !== request) return false;
    const previous = this.entries.get(serviceId) ?? EMPTY_LOGS;
    const next = reset
      ? mergeLogEntries(mergeLogEntries([], entries, true), request.live)
      : mergeLogEntries(previous, entries);
    if (reset) {
      this.pending.delete(serviceId);
    }
    if (next !== previous) {
      this.entries.set(serviceId, next);
      if (this.subscribers.has(serviceId)) {
        this.changed.add(serviceId);
        this.schedule();
      }
    }
    return true;
  }

  endHistory(request: HistoryRequest) {
    if (this.requests.get(request.serviceId) === request) this.requests.delete(request.serviceId);
  }

  async syncHistory(
    serviceId: string,
    fetchPage: (afterId?: number) => Promise<HistoryFetchResult>,
    opts?: { incremental?: boolean; afterId?: number }
  ): Promise<HistorySyncOutcome> {
    if (!serviceId || this.disposed) return 'stale';
    const incremental = Boolean(opts?.incremental);
    const active = this.requests.get(serviceId);
    if (active) {
      if (!incremental && active.afterId === undefined) {
        return 'queued';
      }
      const recordedAfterId = incremental
        ? (opts?.afterId ?? this.getLastId(serviceId))
        : undefined;
      const existing = this.pendingSync.get(serviceId);
      if (!existing) {
        this.pendingSync.set(serviceId, {
          full: !incremental,
          afterId: recordedAfterId,
          fetcher: fetchPage,
        });
      } else if (!incremental || existing.full) {
        this.pendingSync.set(serviceId, {
          full: true,
          afterId: undefined,
          fetcher: fetchPage,
        });
      } else {
        const mergedAfterId =
          existing.afterId === undefined || recordedAfterId === undefined
            ? undefined
            : Math.min(existing.afterId, recordedAfterId);
        this.pendingSync.set(serviceId, {
          full: false,
          afterId: mergedAfterId,
          fetcher: fetchPage,
        });
      }
      return 'queued';
    }

    let curIncremental = incremental;
    let curAfterId = opts?.afterId;
    let curFetcher = fetchPage;

    while (!this.disposed) {
      const request = this.beginHistory(serviceId, curIncremental, curAfterId);
      let reqContiguous: number | undefined = request.afterId;
      let outcome: HistorySyncOutcome = 'error';
      try {
        const res = await curFetcher(request.afterId);
        const batch = res.entries || [];
        const reset = Boolean(request.afterId !== undefined && res.reset);
        const applied = this.mergeHistory(request, batch, reset);
        if (!applied) {
          outcome = 'stale';
          reqContiguous = undefined;
        } else {
          outcome = 'ok';
          const maxReturned = maxEntryId(batch);
          reqContiguous = reset ? maxReturned : (maxReturned ?? request.afterId);
        }
      } catch {
        outcome = 'error';
        reqContiguous = request.afterId;
      } finally {
        this.endHistory(request);
      }

      const queued = this.pendingSync.get(serviceId);
      if (!queued || this.disposed) {
        return outcome;
      }
      this.pendingSync.delete(serviceId);
      curFetcher = queued.fetcher;
      if (queued.full || outcome === 'stale') {
        curIncremental = false;
        curAfterId = undefined;
      } else {
        const nextAfterId =
          reqContiguous !== undefined && queued.afterId !== undefined
            ? Math.min(reqContiguous, queued.afterId)
            : reqContiguous;
        curIncremental = nextAfterId !== undefined;
        curAfterId = nextAfterId;
      }
    }
    return 'stale';
  }

  clear(serviceId: string) {
    this.pending.delete(serviceId);
    this.requests.delete(serviceId);
    this.pendingSync.delete(serviceId);
    this.changed.delete(serviceId);
    if (this.entries.delete(serviceId)) this.notify([serviceId]);
  }

  private flushService(serviceId: string): boolean {
    const batch = this.pending.get(serviceId);
    if (!batch) return false;
    this.pending.delete(serviceId);
    const previous = this.entries.get(serviceId) ?? EMPTY_LOGS;
    const next = mergeLogEntries(previous, batch);
    if (next !== previous) {
      this.entries.set(serviceId, next);
      return true;
    }
    return false;
  }

  private schedule() {
    if (this.disposed) return;
    this.timer ??= setTimeout(() => this.flush(), FLUSH_INTERVAL_MS);
  }

  flush(all = false) {
    clearTimeout(this.timer);
    this.timer = undefined;
    for (const serviceId of [...this.pending.keys()]) {
      if (!all && !this.subscribers.has(serviceId)) continue;
      if (this.flushService(serviceId) && this.subscribers.has(serviceId)) {
        this.changed.add(serviceId);
      }
    }
    const changed = [...this.changed];
    this.changed.clear();
    if (changed.length > 0) this.notify(changed);
  }

  attach(): () => void {
    this.activeAttachments += 1;
    this.disposed = false;
    for (const id of this.subscribers.keys()) {
      if (this.pending.has(id) || this.changed.has(id)) {
        this.schedule();
        break;
      }
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.detach();
    };
  }

  detach() {
    if (this.activeAttachments > 0) {
      this.activeAttachments -= 1;
    }
    if (this.activeAttachments === 0) {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.requests.clear();
      this.pendingSync.clear();
    }
  }

  dispose() {
    this.disposed = true;
    this.activeAttachments = 0;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.requests.clear();
    this.pendingSync.clear();
  }

  private notify(serviceIds: string[]) {
    const listeners = new Set<Listener>();
    for (const id of serviceIds) {
      for (const listener of this.subscribers.get(id) ?? []) listeners.add(listener);
    }
    for (const listener of listeners) listener();
  }

  subscribe(serviceIds: string[], listener: Listener) {
    for (const id of serviceIds) {
      let listeners = this.subscribers.get(id);
      if (!listeners) {
        listeners = new Set();
        this.subscribers.set(id, listeners);
      }
      listeners.add(listener);
      if (this.pending.has(id)) {
        this.schedule();
      }
    }
    return () => {
      for (const id of serviceIds) {
        const listeners = this.subscribers.get(id);
        listeners?.delete(listener);
        if (listeners?.size === 0) this.subscribers.delete(id);
      }
    };
  }
}
