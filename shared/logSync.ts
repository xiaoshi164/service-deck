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
      const appended = [...existing, ...incoming];
      return appended.length > maxLines ? appended.slice(appended.length - maxLines) : appended;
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
