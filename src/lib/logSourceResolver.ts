import type { ServiceConfig } from '../../shared/types';
import {
  deriveRelativePathFromCwd,
  pickBestWorkspaceFileCandidate,
  type LogSourceRef,
} from '../../shared/logNavigation';
import { api } from './api';

export interface ResolvedLogSourceTarget {
  serviceId: string;
  path: string;
  line: number;
  column?: number;
}

const resolvedCache = new Map<string, ResolvedLogSourceTarget | null>();

function buildCacheKey(serviceId: string, cwd: string, ref: LogSourceRef): string {
  return `${serviceId}::${cwd}::${ref.rawPath}::${ref.pathHint || ''}`;
}

export function clearLogSourceResolveCache(): void {
  resolvedCache.clear();
}

/**
 * Resolve a clickable log source reference to an exact workspace file in ServiceDeck.
 * 1. Fast-path: check direct relative path against the service's cwd via readServiceFile or searchWorkspace.
 * 2. Primary search: search the originating service's workspace by basename & score against pathHint/cwd.
 * 3. Fallback search: if not found in the originating service, search across all services in the workspace.
 */
export async function resolveLogSourceRef(
  originServiceId: string,
  ref: LogSourceRef,
  services: ReadonlyArray<ServiceConfig>
): Promise<ResolvedLogSourceTarget | null> {
  const originService = services.find((s) => s.id === originServiceId);
  const cacheKey = buildCacheKey(originServiceId, originService?.cwd || '', ref);
  if (resolvedCache.has(cacheKey)) {
    const cached = resolvedCache.get(cacheKey);
    return cached ? { ...cached, line: ref.line, column: ref.column } : null;
  }

  const cwdById = new Map<string, string>();
  for (const s of services) {
    if (s.cwd) cwdById.set(s.id, s.cwd);
  }

  // Fast path: if rawPath resolves directly inside originService.cwd, verify existence via getServiceFileContent
  const directRel = deriveRelativePathFromCwd(ref.rawPath, originService?.cwd);
  if (directRel && originService) {
    try {
      const check = await api.getServiceFileContent(originService.id, directRel);
      if (check && check.path) {
        const target: ResolvedLogSourceTarget = {
          serviceId: originService.id,
          path: check.path,
          line: ref.line,
          column: ref.column,
        };
        resolvedCache.set(cacheKey, target);
        return target;
      }
    } catch {
      // Fall through to workspace file search
    }
  }

  // Primary search: originating service
  if (originService) {
    try {
      const res = await api.searchWorkspace({
        mode: 'files',
        query: ref.fileName,
        serviceIds: [originService.id],
        maxResults: 50,
      });
      const best = pickBestWorkspaceFileCandidate(
        res.matches || [],
        ref,
        originService.id,
        cwdById
      );
      if (best) {
        const target: ResolvedLogSourceTarget = {
          serviceId: best.serviceId,
          path: best.path,
          line: ref.line,
          column: ref.column,
        };
        resolvedCache.set(cacheKey, target);
        return target;
      }
    } catch {
      // Fall through to all-services search
    }
  }

  // Fallback search: other services (helpful for shared libs / monorepos / group logs)
  if (services.length > 1) {
    try {
      const otherIds = services
        .filter((s) => s.id !== originServiceId)
        .map((s) => s.id);
      if (otherIds.length > 0) {
        const res = await api.searchWorkspace({
          mode: 'files',
          query: ref.fileName,
          serviceIds: otherIds,
          maxResults: 50,
        });
        const best = pickBestWorkspaceFileCandidate(
          res.matches || [],
          ref,
          originServiceId,
          cwdById
        );
        if (best) {
          const target: ResolvedLogSourceTarget = {
            serviceId: best.serviceId,
            path: best.path,
            line: ref.line,
            column: ref.column,
          };
          resolvedCache.set(cacheKey, target);
          return target;
        }
      }
    } catch {
      // ignore
    }
  }

  if (resolvedCache.size > 200) {
    const firstKey = resolvedCache.keys().next().value;
    if (firstKey) resolvedCache.delete(firstKey);
  }
  resolvedCache.set(cacheKey, null);
  return null;
}
