import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { InMemoryVectorStore } from '../../../../rag/vector_stores/InMemoryVectorStore.js';
import { InMemoryWorkingMemory } from '../../../../substrate/memory/InMemoryWorkingMemory.js';
import { CognitiveMemoryManager } from '../../../CognitiveMemoryManager.js';
import type { MemoryTrace } from '../../../core/types.js';
import { sha256 } from '../../../core/util/crossPlatformCrypto.js';
import { KnowledgeGraph } from '../../../retrieval/graph/knowledge/KnowledgeGraph.js';
import { KnowledgeGraphMemoryGraph } from '../../../retrieval/graph/KnowledgeGraphMemoryGraph.js';
import { Brain } from '../../../retrieval/store/Brain.js';
import { MemoryStore } from '../../../retrieval/store/MemoryStore.js';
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
  async function cluster(llmInvoker: (system: string, prompt: string) => Promise<string>, durable = true) {
    const brain = await Brain.openSqlite(':memory:', { brainId: 'agent' });
    const knowledgeGraph = new KnowledgeGraph();
    const graph = new KnowledgeGraphMemoryGraph(knowledgeGraph);
    await graph.initialize();
    const vectorStore = new InMemoryVectorStore();
    await vectorStore.initialize({ id: 'cycle', type: 'in_memory' });
    const openStore = () => {
      const store = new MemoryStore({
        vectorStore, knowledgeGraph, collectionPrefix: 'cycle',
        embeddingManager: {
          initialize: async () => {},
          getEmbeddingDimension: async () => 2,
          getEmbeddingModelInfo: async () => undefined,
          checkHealth: async () => ({ isHealthy: true }),
          generateEmbeddings: async ({ texts }) => ({
            embeddings: [texts].flat().map(() => [1, 0]),
            modelId: 'test', providerId: 'test', usage: { totalTokens: 0 },
          }),
        },
      });
      if (durable) store.setBrain(brain);
      return store;
    };
    let store = openStore();
    onTestFinished(async () => {
      store.dispose();
      await graph.shutdown();
      await vectorStore.shutdown();
      await brain.close();
    });
    const ids: string[] = [];
    const add = async (scopeId: string, fields: Partial<MemoryTrace> = {}, count = 5) => {
      const batch = Array.from({ length: count }, (_, i) => {
        const id = `${scopeId}-${ids.length + i}`;
        return makeTrace({ id, scopeId, content: id, createdAt: Date.now(), ...fields });
      });
      await store.storeBatch(batch);
      for (const trace of batch) {
        await graph.addNode(trace.id, {
          scope: trace.scope, scopeId, type: trace.type, strength: 1, createdAt: trace.createdAt,
        });
        ids.push(trace.id);
      }
      await graph.recordCoActivation(ids);
    };
    const run = () => new ConsolidationPipeline({
      agentId: 'agent', traits: {}, store, graph, llmInvoker, consolidation: { asyncSupersession: { enabled: false } },
    }).run();
    const summaries = () => store.listTraces({ activeOnly: true }).filter((trace) => trace.id.startsWith('schema_'));
    return {
      add, run, summaries, brain, get store() { return store; },
      reopen: async () => {
        store.dispose();
        store = openStore();
        if (durable) await store.hydrateScope('thread', 'room');
        else await store.getByScope('thread', 'room');
      },
    };
  }

  it.each(['delete', 'split', 'correct', 'encode'])('checks both groups after a pending call (%s)', async (change) => {
    let entered!: () => void;
    let resume!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const answer = new Promise<void>((resolve) => { resume = resolve; });
    const invoke = vi.fn(async (_system: string, _prompt: string) => {
      entered();
      await answer;
      return 'Summary';
    });
    const c = await cluster(invoke);
    await c.add('team/a');
    await c.add('b');
    const pending = c.run();
    await started;
    try {
      expect(invoke.mock.calls[0]![1]).toContain('team/a-0');
      await c.store.deleteScope('user', 'b');
      if (change === 'delete') await c.store.deleteScope('user', 'team/a');
      if (change === 'split') await c.store.store({ ...c.store.getTrace('team/a-0')!, turnUserId: 'other' });
      if (change === 'correct') await c.store.store({ ...c.store.getTrace('team/a-0')!, content: 'Corrected.' });
      if (change === 'encode') await c.store.ensureEncodedScopeIds();
    } finally {
      resume();
    }
    await pending;
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(c.summaries().map((trace) => trace.scopeId)).toEqual(change === 'encode' ? ['team%2Fa'] : []);
  });

  it('skips a covered group and replaces the summary only when the group grows', async () => {
    const invoke = vi.fn(async () => 'Summary');
    const c = await cluster(invoke);
    await c.add('a');
    await c.run();
    const first = c.summaries()[0]!;
    await c.run();
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(c.summaries()).toHaveLength(1);
    await c.add('a', {}, 1);
    await c.run();
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(c.summaries()).toHaveLength(1);
    expect(c.summaries()[0]!.associatedTraceIds).toHaveLength(6);
    expect(c.store.getTrace(first.id)?.isActive).toBe(false);
    expect(await c.brain.get('SELECT deleted FROM memory_traces WHERE id = ?', [first.id])).toMatchObject({ deleted: 1 });
    await c.store.store({ ...c.store.getTrace('a-1')!, content: 'Corrected.' });
    await c.run();
    await c.run();
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(c.summaries()).toHaveLength(1);
    // A note that fades leaves its part in the summary. A corrected one beside it does not.
    await c.store.softDelete('a-0');
    await c.run();
    expect(invoke).toHaveBeenCalledTimes(3);
    await c.store.store({ ...c.store.getTrace('a-2')!, content: 'Corrected too.' });
    await c.run();
    await c.run();
    expect(invoke).toHaveBeenCalledTimes(4);
    expect(c.summaries().map((trace) => trace.associatedTraceIds.length)).toEqual([5]);
    // A note that time has shortened still says the same, until somebody edits it.
    const gist = { gisted: true, originalContentHash: await sha256('a-3'), gistHash: await sha256('Short.') };
    const shortened = { ...c.store.getTrace('a-3')!, content: 'Short.', structuredData: { mechanismMetadata: gist } };
    await c.store.store(shortened);
    await c.run();
    expect(invoke).toHaveBeenCalledTimes(4);
    await c.store.store({ ...shortened, content: 'Edited.' });
    await c.run();
    expect(invoke).toHaveBeenCalledTimes(5);
  });

  it('never counts inactive notes or earlier summaries as sources', async () => {
    const invoke = vi.fn(async () => 'Summary');
    const c = await cluster(invoke);
    await c.add('a');
    await c.store.softDelete('a-0');
    await c.add('schema_agent', { tags: ['schema', 'consolidated'] });
    await c.run();
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each([true, false])('keeps contributors and thread filers through a cycle and deletion (durable %s)', async (durable) => {
    const c = await cluster(async () => 'Summary', durable);
    for (const [threadFiler, contributorIds] of [
      ['a', ['b', 'a', 'b']], ['a', ['c']], ['d', ['c']],
    ] as const) {
      await c.add('room', { scope: 'thread', threadFiler, contributorIds: [...contributorIds] });
    }
    await c.reopen();
    expect((await c.run()).schemasCreated).toBe(3);
    await c.reopen();
    expect((await c.run()).schemasCreated).toBe(0);
    const shared = c.summaries().find((trace) => trace.contributorIds?.includes('b'))!;
    expect(shared).toMatchObject({ threadFiler: 'a', contributorIds: ['a', 'b'] });
    expect(shared.associatedTraceIds).toHaveLength(5);
    if (durable) {
      const row = await c.brain.get<{ metadata: string }>('SELECT metadata FROM memory_traces WHERE id = ?', [shared.id]);
      expect(JSON.parse(row!.metadata)).toMatchObject({ threadFiler: 'a', contributorIds: ['a', 'b'] });
    }
    expect(await c.store.deleteScope('thread', 'room', { turnUserId: 'b' })).toBe(6);
    expect(c.summaries().map((trace) => trace.threadFiler).sort()).toEqual(['a', 'd']);
  });

  for (const scope of ['user', 'thread'] as const) {
    it(`keeps each speaker's summary and sources together in the ${scope} scope`, async () => {
      const brain = await Brain.openSqlite(':memory:', { brainId: 'agent' });
      const manager = new CognitiveMemoryManager();
      const knowledgeGraph = new KnowledgeGraph();
      const vectorStore = new InMemoryVectorStore();
      const mood = { valence: 0, arousal: 0, dominance: 0 };
      const prompts: string[][] = [];
      const owner = (user: string) => scope === 'user'
        ? { scope, scopeId: user }
        : { scope, scopeId: 'shared', turnUserId: user };
      try {
        await knowledgeGraph.initialize();
        await vectorStore.initialize({ id: 'schemas', type: 'in_memory' });
        await manager.initialize({
          agentId: 'agent', traits: {}, moodProvider: () => mood, featureDetectionStrategy: 'keyword',
          brain, knowledgeGraph, vectorStore, workingMemory: new InMemoryWorkingMemory(),
          embeddingManager: {
            initialize: async () => {},
            getEmbeddingDimension: async () => 2,
            getEmbeddingModelInfo: async () => undefined,
            checkHealth: async () => ({ isHealthy: true }),
            generateEmbeddings: async ({ texts }) => ({
              embeddings: (Array.isArray(texts) ? texts : [texts]).map(() => [1, 0]),
              modelId: 'test', providerId: 'test', usage: { totalTokens: 0 },
            }),
          },
          consolidation: { enabled: false, asyncSupersession: { enabled: false } },
          reflector: {
            llmInvoker: async (_system, prompt) => {
              prompts.push(prompt.split('\n---\n').sort());
              return prompt.includes('alice') ? 'alice summary' : 'bob summary';
            },
          },
        });
        const ids: string[] = [];
        const sources = new Map<string, string[]>();
        const expected: string[][] = [];
        for (const user of ['alice', 'bob', 'carol']) {
          const words: string[] = [];
          const members: string[] = [];
          for (let i = 0; i < (user === 'carol' ? 2 : 5); i++) {
            const text = `${user} note ${i}`;
            const trace = await manager.encode(text, mood, 'neutral', owner(user));
            words.push(text);
            members.push(trace.id);
          }
          ids.push(...members);
          sources.set(user, members);
          if (user !== 'carol') expected.push(words);
        }
        if (scope === 'thread') {
          for (let i = 0; i < 5; i++) {
            const trace = await manager.encode(`private note ${i}`, mood, 'neutral', { scope: 'conversation', scopeId: 'room' });
            ids.push(trace.id);
          }
        }
        const graph = manager.getGraph()!;
        await graph.recordCoActivation(ids);
        expect((await manager.runConsolidation()).schemasCreated).toBe(2);
        expect(prompts).toHaveLength(2);
        expect(prompts).toEqual(expect.arrayContaining(expected));
        const summaries = () => brain.all<{ id: string; scope_id: string; content: string }>(
          "SELECT id, scope_id, content FROM memory_traces WHERE deleted = 0 AND type = 'semantic' ORDER BY content",
        );
        const rows = await summaries();
        expect(rows.map((row) => row.content)).toEqual(['alice summary', 'bob summary']);
        for (const row of rows) {
          const user = row.content.split(' ')[0]!;
          const members = sources.get(user)!;
          expect(row.scope_id).toBe(owner(user).scopeId);
          const summary = manager.getStore().getTrace(row.id)!;
          expect(summary).toMatchObject({ ...owner(user), provenance: { verificationCount: 5 } });
          expect([...summary.associatedTraceIds].sort()).toEqual([...members].sort());
          expect((await knowledgeGraph.getEntity(row.id))!.properties).toMatchObject({ scope, scopeId: row.scope_id });
          expect(graph.getEdges(row.id, 'SCHEMA_INSTANCE').map((edge) => edge.sourceId).sort()).toEqual([...members].sort());
        }

        if (scope === 'user') await manager.deleteScope('user', 'alice');
        else await manager.deleteScope('thread', 'shared', { turnUserId: 'alice' });
        expect((await summaries()).map((row) => row.content)).toEqual(['bob summary']);
      } finally {
        await manager.shutdown();
        await vectorStore.shutdown();
        await brain.close();
      }
    });
  }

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
