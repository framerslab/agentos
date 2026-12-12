/**
 * @fileoverview Unit tests for Anderson's spreading activation algorithm.
 */

import { describe, it, expect } from 'vitest';
import { spreadActivation } from '../../src/cognition/memory/retrieval/graph/SpreadingActivation.js';

describe('SpreadingActivation', () => {
  // Simple graph: A -> B (0.8), A -> C (0.5), B -> D (0.6)
  const graph: Record<string, Array<{ id: string; weight: number }>> = {
    A: [{ id: 'B', weight: 0.8 }, { id: 'C', weight: 0.5 }],
    B: [{ id: 'A', weight: 0.8 }, { id: 'D', weight: 0.6 }],
    C: [{ id: 'A', weight: 0.5 }],
    D: [{ id: 'B', weight: 0.6 }],
  };

  const getNeighbors = (nodeId: string) => graph[nodeId] ?? [];

  it('activates direct neighbors of seed nodes', async () => {
    const result = await spreadActivation({
      seedIds: ['A'],
      getNeighbors,
    });

    const ids = result.map((n) => n.memoryId);
    expect(ids).toContain('B');
    expect(ids).toContain('C');
  });

  it('excludes seed nodes from results', async () => {
    const result = await spreadActivation({
      seedIds: ['A'],
      getNeighbors,
    });

    const ids = result.map((n) => n.memoryId);
    expect(ids).not.toContain('A');
  });

  it('higher weight edges produce higher activation', async () => {
    const result = await spreadActivation({
      seedIds: ['A'],
      getNeighbors,
    });

    const B = result.find((n) => n.memoryId === 'B');
    const C = result.find((n) => n.memoryId === 'C');
    expect(B!.activation).toBeGreaterThan(C!.activation);
  });

  it('reaches 2-hop neighbors (D from A via B)', async () => {
    const result = await spreadActivation({
      seedIds: ['A'],
      getNeighbors,
      config: { maxDepth: 3 },
    });

    const ids = result.map((n) => n.memoryId);
    expect(ids).toContain('D');
  });

  it('activation decays with each hop', async () => {
    const result = await spreadActivation({
      seedIds: ['A'],
      getNeighbors,
      config: { maxDepth: 3 },
    });

    const B = result.find((n) => n.memoryId === 'B');
    const D = result.find((n) => n.memoryId === 'D');
    if (B && D) {
      expect(B.activation).toBeGreaterThan(D.activation);
    }
  });

  it('respects maxDepth limit', async () => {
    const result = await spreadActivation({
      seedIds: ['A'],
      getNeighbors,
      config: { maxDepth: 1 },
    });

    const ids = result.map((n) => n.memoryId);
    expect(ids).not.toContain('D'); // D is 2 hops away
  });

  it('respects activationThreshold (filters weak activations)', async () => {
    const result = await spreadActivation({
      seedIds: ['A'],
      getNeighbors,
      config: { activationThreshold: 0.5, maxDepth: 3 },
    });

    // All results should have activation >= threshold
    for (const node of result) {
      expect(node.activation).toBeGreaterThanOrEqual(0.5);
    }
  });

  it('respects maxResults limit', async () => {
    const result = await spreadActivation({
      seedIds: ['A'],
      getNeighbors,
      config: { maxResults: 1, maxDepth: 3 },
    });

    expect(result.length).toBeLessThanOrEqual(1);
  });

  it('supports multi-path summation (capped at 1.0)', async () => {
    // Node X has two paths to it with high weights
    const multiPathGraph: Record<string, Array<{ id: string; weight: number }>> = {
      S1: [{ id: 'X', weight: 0.9 }],
      S2: [{ id: 'X', weight: 0.9 }],
      X: [{ id: 'S1', weight: 0.9 }, { id: 'S2', weight: 0.9 }],
    };

    const result = await spreadActivation({
      seedIds: ['S1', 'S2'],
      getNeighbors: (id) => multiPathGraph[id] ?? [],
      config: { maxDepth: 1 },
    });

    const X = result.find((n) => n.memoryId === 'X');
    expect(X).toBeDefined();
    expect(X!.activation).toBeLessThanOrEqual(1.0);
  });

  it('returns empty array for empty graph', async () => {
    const result = await spreadActivation({
      seedIds: ['nonexistent'],
      getNeighbors: () => [],
    });
    expect(result).toHaveLength(0);
  });

  it('sorts results by activation descending', async () => {
    const result = await spreadActivation({
      seedIds: ['A'],
      getNeighbors,
      config: { maxDepth: 3 },
    });

    for (let i = 1; i < result.length; i++) {
      expect(result[i - 1].activation).toBeGreaterThanOrEqual(result[i].activation);
    }
  });

  it('tracks activatedBy (which seeds contributed)', async () => {
    const result = await spreadActivation({
      seedIds: ['A'],
      getNeighbors,
    });

    for (const node of result) {
      expect(node.activatedBy).toContain('A');
    }
  });

  describe('walk bounds (maxNodes, maxNeighborsPerNode, maxNodeDegree)', () => {
    it('caps getNeighbors calls at maxNodes and limits per-node fanout to maxNeighborsPerNode on a dense graph', async () => {
      // Seed S connects to 8 hop-1 nodes (H0..H7) with descending weights; each H_i connects to 6 hop-2 nodes.
      const dense: Record<string, Array<{ id: string; weight: number }>> = { S: [] };
      for (let i = 0; i < 8; i++) {
        const hId = `H${i}`;
        // Give H0..H7 descending weights (0.95 down to 0.60)
        dense.S.push({ id: hId, weight: 0.95 - i * 0.05 });
        dense[hId] = [];
        for (let j = 0; j < 6; j++) {
          const lId = `L${i}_${j}`;
          dense[hId].push({ id: lId, weight: 0.9 - j * 0.1 });
          dense[lId] = [{ id: `D${i}_${j}`, weight: 0.9 }];
        }
      }

      const expanded: string[] = [];
      const result = await spreadActivation({
        seedIds: ['S'],
        getNeighbors: (id) => {
          expanded.push(id);
          return dense[id] ?? [];
        },
        config: {
          maxDepth: 3,
          maxNodes: 4,
          maxNeighborsPerNode: 3,
          maxResults: 100,
        },
      });

      // Seed S (1) + top 3 hop-1 neighbors (H0, H1, H2) = 4 expansions total; hop-2 nodes are not expanded.
      expect(expanded.length).toBeLessThanOrEqual(4);
      expect(expanded).toEqual(['S', 'H0', 'H1', 'H2']);

      const ids = new Set(result.map((r) => r.memoryId));
      // Only top 3 neighbors of S received activation (H0, H1, H2); H3..H7 were capped out.
      expect(ids.has('H0')).toBe(true);
      expect(ids.has('H1')).toBe(true);
      expect(ids.has('H2')).toBe(true);
      expect(ids.has('H3')).toBe(false);
      // Only top 3 neighbors of each expanded H_i received activation (j = 0, 1, 2); j = 3..5 were capped out.
      expect(ids.has('L0_0')).toBe(true);
      expect(ids.has('L0_2')).toBe(true);
      expect(ids.has('L0_3')).toBe(false);
      // Depth-3 nodes were never reached because budget ran out at 4 expansions.
      expect(ids.has('D0_0')).toBe(false);
    });

    it('ranks capped neighbors by summed edge weight with Unicode code-point ascending id tie-break', async () => {
      const multiEdge: Record<string, Array<{ id: string; weight: number }>> = {
        S: [
          { id: 'N_b', weight: 0.4 },
          { id: 'N_b', weight: 0.4 }, // summed 0.8
          { id: 'N_c', weight: 0.7 }, // summed 0.7
          { id: 'N_a', weight: 0.8 }, // summed 0.8 (ties with N_b, wins on id)
          { id: 'N_d', weight: 0.5 }, // summed 0.5
        ],
      };

      const result = await spreadActivation({
        seedIds: ['S'],
        getNeighbors: (id) => multiEdge[id] ?? [],
        config: { maxDepth: 1, maxNeighborsPerNode: 2, maxResults: 10 },
      });

      expect(result.map((r) => r.memoryId).sort()).toEqual(['N_a', 'N_b']);

      // Astral code point U+10000 vs BMP U+E000: UTF-8 / code-point order puts U+E000 before U+10000
      // (matching SQLite BINARY and PostgreSQL COLLATE "C"), unlike UTF-16 code-unit order.
      const bmp = '\uE000';
      const astral = '\u{10000}';
      const unicodeResult = await spreadActivation({
        seedIds: ['S'],
        getNeighbors: () => [
          { id: astral, weight: 0.8 },
          { id: bmp, weight: 0.8 },
        ],
        config: { maxDepth: 1, maxNeighborsPerNode: 1, maxResults: 10 },
      });
      expect(unicodeResult.map((r) => r.memoryId)).toEqual([bmp]);
    });

    it('activates a hub node above maxNodeDegree but refuses to expand it (with getDegree and without)', async () => {
      const hubGraph: Record<string, Array<{ id: string; weight: number }>> = {
        S: [
          { id: 'HUB', weight: 0.9 },
          { id: 'NORMAL', weight: 0.8 },
        ],
        HUB: [
          { id: 'HUB_ONLY_1', weight: 0.9 },
          { id: 'HUB_ONLY_2', weight: 0.9 },
          { id: 'HUB_ONLY_3', weight: 0.9 },
          { id: 'HUB_ONLY_4', weight: 0.9 },
        ],
        NORMAL: [{ id: 'NORMAL_CHILD', weight: 0.9 }],
      };

      // With getDegree: getNeighbors is never called on HUB.
      const readWithDegree: string[] = [];
      const withDegree = await spreadActivation({
        seedIds: ['S'],
        getDegree: (id) => (hubGraph[id] ?? []).length,
        getNeighbors: (id) => {
          readWithDegree.push(id);
          return hubGraph[id] ?? [];
        },
        config: { maxDepth: 2, maxNodeDegree: 3, maxResults: 20 },
      });

      expect(readWithDegree).not.toContain('HUB');
      expect(readWithDegree).toContain('NORMAL');
      const idsWithDegree = new Set(withDegree.map((r) => r.memoryId));
      expect(idsWithDegree.has('HUB')).toBe(true);
      expect(idsWithDegree.has('NORMAL_CHILD')).toBe(true);
      expect(idsWithDegree.has('HUB_ONLY_1')).toBe(false);

      // Without getDegree: fallback counts distinct neighbors and still refuses to spread from HUB.
      const withoutDegree = await spreadActivation({
        seedIds: ['S'],
        getNeighbors: (id) => hubGraph[id] ?? [],
        config: { maxDepth: 2, maxNodeDegree: 3, maxResults: 20 },
      });
      const idsWithoutDegree = new Set(withoutDegree.map((r) => r.memoryId));
      expect(idsWithoutDegree.has('HUB')).toBe(true);
      expect(idsWithoutDegree.has('NORMAL_CHILD')).toBe(true);
      expect(idsWithoutDegree.has('HUB_ONLY_1')).toBe(false);

      // maxNodeDegree: Infinity skips calling getDegree entirely.
      let degreeCalls = 0;
      const unbounded = await spreadActivation({
        seedIds: ['S'],
        getDegree: (id) => {
          degreeCalls++;
          return (hubGraph[id] ?? []).length;
        },
        getNeighbors: (id) => hubGraph[id] ?? [],
        config: { maxDepth: 2, maxNodeDegree: Infinity, maxResults: 20 },
      });
      expect(degreeCalls).toBe(0);
      expect(unbounded.map((r) => r.memoryId)).toContain('HUB_ONLY_1');
    });

    it('produces identical results to unbounded walk on a small graph within all three bounds', async () => {
      const bounded = await spreadActivation({ seedIds: ['A'], getNeighbors });
      const unbounded = await spreadActivation({
        seedIds: ['A'],
        getNeighbors,
        config: { maxNodes: Infinity, maxNeighborsPerNode: Infinity, maxNodeDegree: Infinity },
      });
      expect(bounded).toEqual(unbounded);
    });

    it('expands hop frontiers deterministically regardless of neighbor return order (triangle S-A, S-B, A-B)', async () => {
      const triangleAB: Record<string, Array<{ id: string; weight: number }>> = {
        S: [
          { id: 'A', weight: 0.8 },
          { id: 'B', weight: 0.8 },
        ],
        A: [
          { id: 'S', weight: 0.8 },
          { id: 'B', weight: 0.8 },
        ],
        B: [
          { id: 'S', weight: 0.8 },
          { id: 'A', weight: 0.8 },
        ],
      };
      const triangleBA: Record<string, Array<{ id: string; weight: number }>> = {
        ...triangleAB,
        S: [
          { id: 'B', weight: 0.8 },
          { id: 'A', weight: 0.8 },
        ],
      };

      const resAB = await spreadActivation({
        seedIds: ['S'],
        getNeighbors: (id) => triangleAB[id] ?? [],
        config: { maxDepth: 2 },
      });
      const resBA = await spreadActivation({
        seedIds: ['S'],
        getNeighbors: (id) => triangleBA[id] ?? [],
        config: { maxDepth: 2 },
      });
      expect(resAB).toEqual(resBA);
    });
  });
});
