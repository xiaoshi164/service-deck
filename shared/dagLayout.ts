import type { ServiceGroupItem } from './types.js';

export const TOPOLOGY_NODE_WIDTH = 228;
export const TOPOLOGY_NODE_HEIGHT = 116;
export const TOPOLOGY_COL_GAP = 76;
export const TOPOLOGY_ROW_GAP = 22;
export const TOPOLOGY_PADDING = 28;

export interface TopologyNode {
  serviceId: string;
  layer: number;
  row: number;
  x: number;
  y: number;
  dependsOn: string[];
  dependents: string[];
}

export interface TopologyEdge {
  from: string;
  to: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface TopologyLayout {
  nodes: TopologyNode[];
  edges: TopologyEdge[];
  width: number;
  height: number;
  layerCount: number;
  hasExplicitDeps: boolean;
}

/**
 * Remove self-dependencies, unknown IDs, and cycles so UI topology rendering matches
 * backend DAG scheduling without deadlocks.
 */
export function sanitizeTopologyDependencies(items: ServiceGroupItem[]): {
  orderedIds: string[];
  depsMap: Map<string, string[]>;
} {
  const orderedIds: string[] = [];
  const seen = new Set<string>();
  const uniqueItems: ServiceGroupItem[] = [];
  for (const it of items) {
    if (!seen.has(it.serviceId)) {
      seen.add(it.serviceId);
      orderedIds.push(it.serviceId);
      uniqueItems.push(it);
    }
  }

  const depsMap = new Map<string, string[]>();
  for (const it of uniqueItems) {
    const clean: string[] = [];
    for (const dep of it.dependsOn || []) {
      if (dep !== it.serviceId && seen.has(dep) && !clean.includes(dep)) {
        clean.push(dep);
      }
    }
    depsMap.set(it.serviceId, clean);
  }

  const state = new Map<string, number>();
  const dfs = (node: string) => {
    state.set(node, 1);
    const neighbors = depsMap.get(node) || [];
    const kept: string[] = [];
    for (const nb of neighbors) {
      const st = state.get(nb) ?? 0;
      if (st === 1) continue;
      kept.push(nb);
      if (st === 0) dfs(nb);
    }
    depsMap.set(node, kept);
    state.set(node, 2);
  };

  for (const id of orderedIds) {
    if ((state.get(id) ?? 0) === 0) dfs(id);
  }

  return { orderedIds, depsMap };
}

/**
 * Compute layered left-to-right DAG coordinates for a ServiceGroup.
 */
export function computeGroupTopologyLayout(items: ServiceGroupItem[]): TopologyLayout {
  const { orderedIds, depsMap } = sanitizeTopologyDependencies(items);
  if (orderedIds.length === 0) {
    return {
      nodes: [],
      edges: [],
      width: TOPOLOGY_PADDING * 2,
      height: TOPOLOGY_PADDING * 2,
      layerCount: 0,
      hasExplicitDeps: false,
    };
  }

  const hasExplicitDeps = Array.from(depsMap.values()).some((d) => d.length > 0);
  const dependentsMap = new Map<string, string[]>(orderedIds.map((id) => [id, []]));
  for (const [sid, deps] of depsMap.entries()) {
    for (const dep of deps) {
      dependentsMap.get(dep)?.push(sid);
    }
  }

  const layerMemo = new Map<string, number>();
  const computeLayer = (id: string): number => {
    const cached = layerMemo.get(id);
    if (cached !== undefined) return cached;
    const deps = depsMap.get(id) || [];
    const depth = deps.length === 0 ? 0 : Math.max(...deps.map((d) => computeLayer(d) + 1));
    layerMemo.set(id, depth);
    return depth;
  };

  const columns = new Map<number, string[]>();
  let maxLayer = 0;
  for (const id of orderedIds) {
    const layer = computeLayer(id);
    if (layer > maxLayer) maxLayer = layer;
    const col = columns.get(layer) || [];
    col.push(id);
    columns.set(layer, col);
  }

  let maxRows = 1;
  for (const col of columns.values()) {
    if (col.length > maxRows) maxRows = col.length;
  }

  const totalHeight =
    TOPOLOGY_PADDING * 2 +
    maxRows * TOPOLOGY_NODE_HEIGHT +
    Math.max(0, maxRows - 1) * TOPOLOGY_ROW_GAP;
  const layerCount = maxLayer + 1;
  const totalWidth =
    TOPOLOGY_PADDING * 2 +
    layerCount * TOPOLOGY_NODE_WIDTH +
    Math.max(0, layerCount - 1) * TOPOLOGY_COL_GAP;

  const nodeById = new Map<string, TopologyNode>();
  const nodes: TopologyNode[] = [];

  for (let layer = 0; layer < layerCount; layer++) {
    const col = columns.get(layer) || [];
    const colHeight =
      col.length * TOPOLOGY_NODE_HEIGHT + Math.max(0, col.length - 1) * TOPOLOGY_ROW_GAP;
    const yOffset = Math.max(TOPOLOGY_PADDING, Math.round((totalHeight - colHeight) / 2));
    col.forEach((serviceId, row) => {
      const x = TOPOLOGY_PADDING + layer * (TOPOLOGY_NODE_WIDTH + TOPOLOGY_COL_GAP);
      const y = yOffset + row * (TOPOLOGY_NODE_HEIGHT + TOPOLOGY_ROW_GAP);
      const node: TopologyNode = {
        serviceId,
        layer,
        row,
        x,
        y,
        dependsOn: depsMap.get(serviceId) || [],
        dependents: dependentsMap.get(serviceId) || [],
      };
      nodeById.set(serviceId, node);
      nodes.push(node);
    });
  }

  const edges: TopologyEdge[] = [];
  for (const node of nodes) {
    for (const depId of node.dependsOn) {
      const fromNode = nodeById.get(depId);
      if (!fromNode) continue;
      edges.push({
        from: depId,
        to: node.serviceId,
        x1: fromNode.x + TOPOLOGY_NODE_WIDTH,
        y1: fromNode.y + TOPOLOGY_NODE_HEIGHT / 2,
        x2: node.x,
        y2: node.y + TOPOLOGY_NODE_HEIGHT / 2,
      });
    }
  }

  return {
    nodes,
    edges,
    width: totalWidth,
    height: totalHeight,
    layerCount,
    hasExplicitDeps,
  };
}

/**
 * Return upstream dependencies + target node in topological startup order (upstreams first).
 */
export function collectUpstreamChain(
  items: ServiceGroupItem[],
  targetServiceId: string
): string[] {
  const { orderedIds, depsMap } = sanitizeTopologyDependencies(items);
  if (!orderedIds.includes(targetServiceId)) return [];

  const visited = new Set<string>();
  const ordered: string[] = [];
  const visit = (id: string) => {
    if (visited.has(id)) return;
    visited.add(id);
    for (const dep of depsMap.get(id) || []) {
      visit(dep);
    }
    ordered.push(id);
  };
  visit(targetServiceId);
  return ordered;
}
