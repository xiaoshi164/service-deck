import { useMemo, useSyncExternalStore } from 'react';
import { LiveLogStore, MAX_CLIENT_LOG_LINES, mergeGroupLogTail } from '../../shared/logSync';
import type { LogEntry } from '../../shared/types';

export { LiveLogStore };
export type { HistoryFetchResult, HistoryRequest, HistorySyncOutcome } from '../../shared/logSync';

const EMPTY_LOGS: LogEntry[] = [];
type Listener = () => void;

/** Only the console or panel displaying these services rerenders when their logs change. */
export function useLiveLogs(store: LiveLogStore, serviceIds: string[], group = false, limit = MAX_CLIENT_LOG_LINES) {
  const view = useMemo(() => {
    let sources: LogEntry[][] = [];
    let snapshot = EMPTY_LOGS;
    return {
      subscribe: (listener: Listener) => store.subscribe(serviceIds, listener),
      getSnapshot: () => {
        const next = serviceIds.map((id) => store.get(id));
        if (next.length !== sources.length || next.some((list, i) => list !== sources[i])) {
          sources = next;
          if (group) snapshot = mergeGroupLogTail(next, limit);
          else {
            const entries = next[0] ?? EMPTY_LOGS;
            snapshot = entries.length > limit ? entries.slice(-limit) : entries;
          }
        }
        return snapshot;
      },
    };
  }, [store, serviceIds, group, limit]);
  return useSyncExternalStore(view.subscribe, view.getSnapshot);
}
