/**
 * @fileoverview Anderson's spreading activation algorithm.
 *
 * Pure function implementation decoupled from graph backend.
 * Used by both GraphologyMemoryGraph and KnowledgeGraphMemoryGraph.
 *
 * Algorithm:
 * 1. Seed nodes start at activation = 1.0
 * 2. Each hop: neighbor_activation = current · edge_weight · decayPerHop
 * 3. Multi-path summation (capped at 1.0)
 * 4. BFS with maxDepth and activationThreshold cutoffs
 * 5. Hebbian rule: co-retrieved memories strengthen edges (caller's responsibility)
 *
 * The walk is bounded while it runs, so its cost does not grow with the graph:
 * - `maxNodes` caps the nodes the walk tries to expand across all hops;
 * - `maxNeighborsPerNode` caps the distinct neighbours one node spreads to;
 * - `maxNodeDegree` refuses to spread from hub nodes.
 * A graph inside all three bounds walks exactly as it did without them.
 *
 * @module agentos/memory/graph/SpreadingActivation
 */

import type { SpreadingActivationConfig, ActivatedNode } from './IMemoryGraph.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SpreadingActivationInput {
  seedIds: string[];
  /**
   * Get neighbors with edge weights. Can be sync or async. A neighbour may appear more than once (one entry per
   * edge); every entry counts on its own. Receives the expanding node's current activation as an optional second
   * argument so aggregated backends can apply per-edge activation thresholds before summing.
   */
  getNeighbors: (
    nodeId: string,
    nodeActivation?: number,
  ) => Array<{ id: string; weight: number }> | Promise<Array<{ id: string; weight: number }>>;
  /**
   * Optional cheap count of a node's distinct neighbours. When given, the walk asks it before reading a node's
   * neighbours and refuses a node above `maxNodeDegree` without calling `getNeighbors`. When absent, the walk counts
   * the distinct ids `getNeighbors` returns.
   */
  getDegree?: (nodeId: string, nodeActivation?: number) => number | Promise<number>;
  config?: SpreadingActivationConfig;
}

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

const DEFAULT_CONFIG: Required<SpreadingActivationConfig> = {
  maxDepth: 3,
  decayPerHop: 0.5,
  activationThreshold: 0.1,
  maxResults: 20,
  maxNodes: 64,
  maxNeighborsPerNode: 16,
  maxNodeDegree: 256,
};

/** The walk's defaults, for callers that report or pass them on. */
export const SPREADING_ACTIVATION_DEFAULTS: Readonly<Required<SpreadingActivationConfig>> = Object.freeze({
  ...DEFAULT_CONFIG,
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Compares two strings in Unicode code-point order, matching UTF-8 byte order
 * (SQLite `BINARY` and PostgreSQL `COLLATE "C"`) including astral characters above `U+FFFF`.
 *
 * @internal
 */
export function compareCodePoints(a: string, b: string): number {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const ca = a.codePointAt(i)!;
    const cb = b.codePointAt(j)!;
    if (ca !== cb) return ca - cb;
    i += ca > 0xffff ? 2 : 1;
    j += cb > 0xffff ? 2 : 1;
  }
  return a.length - b.length;
}

/**
 * Keeps the edges to a node's `cap` strongest distinct neighbours, ranked by summed edge weight, ties by id
 * in Unicode code-point order. Edge order is kept, and every edge to a kept neighbour is kept, so a node with no
 * more than `cap` distinct neighbours returns its edges unchanged.
 *
 * @internal
 */
export function capNeighbors(
  neighbors: ReadonlyArray<{ id: string; weight: number }>,
  cap: number,
): Array<{ id: string; weight: number }> {
  if (!Number.isFinite(cap)) return [...neighbors];
  const floored = Math.max(0, Math.floor(cap));
  if (floored === 0) return [];
  const totals = new Map<string, number>();
  for (const n of neighbors) totals.set(n.id, (totals.get(n.id) ?? 0) + n.weight);
  if (totals.size <= floored) return [...neighbors];
  const kept = new Set(
    [...totals.entries()]
      .sort((a, b) => b[1] - a[1] || compareCodePoints(a[0], b[0]))
      .slice(0, floored)
      .map(([id]) => id),
  );
  return neighbors.filter((n) => kept.has(n.id));
}

// ---------------------------------------------------------------------------
// Algorithm
// ---------------------------------------------------------------------------

/**
 * Run spreading activation from seed nodes.
 *
 * Returns activated nodes sorted by activation level (descending),
 * excluding seed nodes themselves.
 */
export async function spreadActivation(input: SpreadingActivationInput): Promise<ActivatedNode[]> {
  const cfg = { ...DEFAULT_CONFIG, ...input.config };
  // A bound passed as `undefined` keeps its default, so spreading a partial config never turns a bound off.
  cfg.maxNodes ??= DEFAULT_CONFIG.maxNodes;
  cfg.maxNeighborsPerNode ??= DEFAULT_CONFIG.maxNeighborsPerNode;
  cfg.maxNodeDegree ??= DEFAULT_CONFIG.maxNodeDegree;
  const { seedIds, getNeighbors, getDegree } = input;

  // Activation map: nodeId → { activation, depth, activatedBy }
  const activationMap = new Map<string, { activation: number; depth: number; activatedBy: Set<string> }>();

  // Initialize seeds at full activation
  const seedSet = new Set(seedIds);
  for (const seedId of seedIds) {
    activationMap.set(seedId, { activation: 1.0, depth: 0, activatedBy: new Set([seedId]) });
  }

  // BFS wavefront
  let currentWave = [...seedIds];
  // Nodes the walk has tried to expand (read or refused as a hub), across all hops.
  let attempted = 0;

  for (let depth = 1; depth <= cfg.maxDepth; depth++) {
    const nextWave: string[] = [];

    const budgetLeft = cfg.maxNodes - attempted;
    if (budgetLeft <= 0) break;
    // Order each hop frontier deterministically by activation descending, then Unicode code-point id ascending,
    // so backends that return neighbors in different orders (e.g. SQL ORDER BY vs getRelations) expand nodes in the
    // exact same order and spend remaining node budget on the strongest nodes first.
    if (currentWave.length > 1) {
      currentWave = currentWave
        .map((id) => ({ id, activation: activationMap.get(id)!.activation }))
        .sort((a, b) => b.activation - a.activation || compareCodePoints(a.id, b.id))
        .map((entry) => entry.id);
    }
    if (currentWave.length > budgetLeft) {
      currentWave = currentWave.slice(0, budgetLeft);
    }

    for (const nodeId of currentWave) {
      attempted++;

      const nodeActivation = activationMap.get(nodeId)!.activation;
      const nodeActivatedBy = activationMap.get(nodeId)!.activatedBy;

      if (getDegree && cfg.maxNodeDegree !== Infinity) {
        const degree = await getDegree(nodeId, nodeActivation);
        if (degree > cfg.maxNodeDegree) continue;
      }

      const allNeighbors = await getNeighbors(nodeId, nodeActivation);
      if (!getDegree && cfg.maxNodeDegree !== Infinity) {
        const distinct = new Set<string>();
        for (const n of allNeighbors) distinct.add(n.id);
        if (distinct.size > cfg.maxNodeDegree) continue;
      }
      const neighbors = capNeighbors(allNeighbors, cfg.maxNeighborsPerNode);

      for (const neighbor of neighbors) {
        // Compute activation contribution from this path
        const contribution = nodeActivation * neighbor.weight * cfg.decayPerHop;

        if (contribution < cfg.activationThreshold) continue;

        const existing = activationMap.get(neighbor.id);
        if (existing) {
          // Multi-path summation, capped at 1.0
          existing.activation = Math.min(1.0, existing.activation + contribution);
          for (const by of nodeActivatedBy) existing.activatedBy.add(by);
          // Keep the shallowest depth
          if (depth < existing.depth) existing.depth = depth;
        } else {
          activationMap.set(neighbor.id, {
            activation: Math.min(1.0, contribution),
            depth,
            activatedBy: new Set(nodeActivatedBy),
          });
          nextWave.push(neighbor.id);
        }
      }
    }

    currentWave = nextWave;
    if (currentWave.length === 0) break;
  }

  // Collect results (exclude seeds)
  const results: ActivatedNode[] = [];
  for (const [nodeId, data] of activationMap) {
    if (seedSet.has(nodeId)) continue;
    if (data.activation < cfg.activationThreshold) continue;

    results.push({
      memoryId: nodeId,
      activation: data.activation,
      depth: data.depth,
      activatedBy: Array.from(data.activatedBy),
    });
  }

  // Sort by activation descending, cap at maxResults
  results.sort((a, b) => b.activation - a.activation);
  return results.slice(0, cfg.maxResults);
}
