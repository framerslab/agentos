import { describe, expect, it, vi } from 'vitest';

import type { MemoryTrace } from '../../../core/types.js';
import { ConsolidationPipeline } from '../ConsolidationPipeline.js';

function makeTrace(overrides: Partial<MemoryTrace> & Pick<MemoryTrace, 'id' | 'content'>): MemoryTrace {
  const now = overrides.createdAt ?? 1_700_000_000_000;
  return {
    type: 'semantic',
    scope: 'user',
    scopeId: 'agent',
    entities: [],
    tags: [],
    provenance: {
      sourceType: 'user_statement',
      sourceTimestamp: now,
      confidence: 0.85,
      verificationCount: 0,
    },
    emotionalContext: { valence: 0, arousal: 0, dominance: 0, intensity: 0, gmiMood: '' },
    encodingStrength: 0.8,
    stability: 86_400_000,
    retrievalCount: 1,
    lastAccessedAt: now,
    accessCount: 1,
    reinforcementInterval: 86_400_000,
    associatedTraceIds: [],
    createdAt: now,
    updatedAt: now,
    isActive: true,
    ...overrides,
  };
}

describe('ConsolidationPipeline', () => {
  it('excludes a disputed newer claim from schema sources and both directions of conflict resolution', async () => {
    const current = makeTrace({ id: 'known', content: 'I live in Kyoto', createdAt: Date.now() - 1000 });
    const disputed = makeTrace({
      id: 'held', content: 'I live in Berlin', type: 'episodic', createdAt: Date.now(),
      structuredData: { premiseGuard: { quarantinedFromSemanticPromotion: true } },
    });
    const traces = [current, disputed];
    const store = {
      getByScope: async () => traces,
      getTrace: (id: string) => traces.find((trace) => trace.id === id),
      store: vi.fn(), applySupersession: vi.fn(), softDelete: vi.fn(), recordAccess: vi.fn(),
    };
    const graph = {
      detectClusters: async () => [{ clusterId: 'homes', memberIds: ['known', 'held'], density: 1 }],
      getConflicts: () => [{ sourceId: 'known', targetId: 'held', type: 'CONTRADICTS' }],
      hasNode: () => true, addNode: vi.fn(), addEdge: vi.fn(),
    };
    const summarize = vi.fn(async () => 'Residence');
    const pipeline = new ConsolidationPipeline({
      store: store as never, graph: graph as never, traits: { honesty: 0.9 }, agentId: 'agent',
      consolidation: { minClusterSize: 1, asyncSupersession: { enabled: false } }, llmInvoker: summarize,
    });
    await pipeline.run();
    expect(summarize).toHaveBeenCalledWith(expect.any(String), current.content);
    expect(store.store).toHaveBeenCalledWith(expect.objectContaining({
      associatedTraceIds: ['known'], provenance: expect.objectContaining({ verificationCount: 1 }),
    }));
    expect(store.applySupersession).not.toHaveBeenCalled();
    expect(store.softDelete).not.toHaveBeenCalled();
  });

  it('uses unique schema IDs across overlapping cycles in the same millisecond', async () => {
    const storedIds: string[] = [];
    const store = {
      getTrace: vi.fn(() => ({ content: 'a durable memory' })),
      store: vi.fn(async (trace: { id: string }) => {
        storedIds.push(trace.id);
      }),
    };
    const graph = {
      detectClusters: vi.fn(async () => [{
        clusterId: 'cluster',
        memberIds: ['trace'],
        density: 1,
      }]),
      addNode: vi.fn(async () => undefined),
      hasNode: vi.fn(() => false),
      addEdge: vi.fn(async () => undefined),
    };
    const pipeline = new ConsolidationPipeline({
      store: store as never,
      graph: graph as never,
      traits: {} as never,
      agentId: 'agent',
      consolidation: { minClusterSize: 1 },
      llmInvoker: vi.fn(async () => 'a stable semantic schema'),
    });
    const integrate = (
      pipeline as unknown as { schemaIntegration(): Promise<number> }
    ).schemaIntegration.bind(pipeline);
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);

    try {
      await Promise.all([integrate(), integrate()]);
    } finally {
      nowSpy.mockRestore();
    }

    expect(storedIds).toHaveLength(2);
    expect(new Set(storedIds).size).toBe(2);
    expect(storedIds.every((id) => id.startsWith('schema_1700000000000_0_'))).toBe(true);
  });

  it('migrates CONTRADICTS conflict losers to store.applySupersession instead of softDelete and skips already-superseded traces', async () => {
    const base = Date.now();
    const older = makeTrace({
      id: 't-older',
      content: 'I live in NYC',
      createdAt: base - 60_000,
      nextReinforcementAt: base - 1_000,
    });
    const newer = makeTrace({
      id: 't-newer',
      content: 'I moved to Berlin',
      createdAt: base,
      nextReinforcementAt: base - 1_000,
    });
    const traceMap = new Map<string, MemoryTrace>([
      [older.id, older],
      [newer.id, newer],
    ]);

    const applySupersession = vi.fn(async (winnerId: string, loserId: string, record: { traceId: string; previousValue: string; currentValue: string }) => {
      const loser = traceMap.get(loserId)!;
      const winner = traceMap.get(winnerId)!;
      loser.supersededBy = winnerId;
      winner.supersedes = [...(winner.supersedes ?? []), record as never];
      return { applied: true };
    });
    const softDelete = vi.fn(async () => undefined);

    const store = {
      getByScope: vi.fn(async () => [older, newer]),
      getTrace: vi.fn((id: string) => traceMap.get(id)),
      persistTraceMetadata: vi.fn(async () => undefined),
      applySupersession,
      softDelete,
      recordAccess: vi.fn(async () => undefined),
    };
    const conflictEdge = {
      sourceId: older.id,
      targetId: newer.id,
      type: 'CONTRADICTS' as const,
      weight: 0.9,
      createdAt: base,
    };
    const graph = {
      hasNode: vi.fn(() => true),
      addEdge: vi.fn(async () => undefined),
      detectClusters: vi.fn(async () => []),
      getConflicts: vi.fn((id: string) => (id === older.id || id === newer.id ? [conflictEdge] : [])),
    };

    const pipeline = new ConsolidationPipeline({
      store: store as never,
      graph: graph as never,
      traits: { honesty: 0.8 },
      agentId: 'agent',
      consolidation: { asyncSupersession: { enabled: false } },
    });

    const first = await pipeline.run();
    expect(first.conflictsResolved).toBe(1);
    expect(applySupersession).toHaveBeenCalledTimes(1);
    expect(applySupersession).toHaveBeenCalledWith(
      newer.id,
      older.id,
      expect.objectContaining({
        traceId: older.id,
        currentTraceId: newer.id,
        previousValue: 'I live in NYC',
        currentValue: 'I moved to Berlin',
      }),
      expect.objectContaining({
        mode: 'whole-trace',
        allowOlderWinner: true,
        provenanceAudit: expect.objectContaining({
          contradictedByEachOther: true,
        }),
      }),
    );
    expect(softDelete).not.toHaveBeenCalled();
    expect(older.isActive).toBe(true);
    expect(older.supersededBy).toBe(newer.id);
    // Spaced repetition reinforces live winner `newer` and skips whole-trace superseded `older`.
    expect(store.recordAccess).toHaveBeenCalledTimes(1);
    expect(store.recordAccess).toHaveBeenCalledWith(newer.id);

    // Subsequent cycle skips already-superseded traces without re-applying
    const second = await pipeline.run();
    expect(second.conflictsResolved).toBe(0);
    expect(applySupersession).toHaveBeenCalledTimes(1);
  });

  it('sweeps store.listKnownScopes() via AsyncFactSupersession in Step 4b and stays restartable after stop()', async () => {
    const base = Date.now();
    const older = makeTrace({
      id: 'conv-1',
      scope: 'conversation',
      scopeId: 'conv-room-1',
      content: 'I live in Austin',
      createdAt: base - 60_000,
    });
    const newer = makeTrace({
      id: 'conv-2',
      scope: 'conversation',
      scopeId: 'conv-room-1',
      content: 'I moved to Seattle',
      createdAt: base,
    });
    const traceMap = new Map<string, MemoryTrace>([
      [older.id, older],
      [newer.id, newer],
    ]);

    const applySupersession = vi.fn(async (winnerId: string, loserId: string, record: unknown) => {
      const loser = traceMap.get(loserId)!;
      const winner = traceMap.get(winnerId)!;
      loser.supersededBy = winnerId;
      winner.supersedes = [...(winner.supersedes ?? []), record as never];
      return { applied: true };
    });

    const store = {
      getByScope: vi.fn(async (scope: string, scopeId: string) =>
        scope === 'conversation' && scopeId === 'conv-room-1' ? [older, newer] : [],
      ),
      listKnownScopes: vi.fn(async () => [{ scope: 'conversation' as const, scopeId: 'conv-room-1' }]),
      getTrace: vi.fn((id: string) => traceMap.get(id)),
      persistTraceMetadata: vi.fn(async () => undefined),
      applySupersession,
      softDelete: vi.fn(async () => undefined),
      recordAccess: vi.fn(async () => undefined),
    };

    const pipeline = new ConsolidationPipeline({
      store: store as never,
      traits: {},
      agentId: 'agent',
    });

    pipeline.start();
    pipeline.stop();
    pipeline.start();
    pipeline.stop();

    const result = await pipeline.run();
    expect(store.listKnownScopes).toHaveBeenCalledTimes(1);
    expect(result.supersessionsApplied).toBe(1);
    expect(applySupersession).toHaveBeenCalledWith(
      newer.id,
      older.id,
      expect.objectContaining({
        traceId: older.id,
        factKey: 'user:livesIn',
        previousValue: 'Austin',
        currentValue: 'Seattle',
      }),
      expect.objectContaining({ mode: 'whole-trace' }),
    );
  });
});
