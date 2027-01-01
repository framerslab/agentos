/**
 * @fileoverview Integration tests for Layer 1 (`enableGraphActivation`) and Layer 2
 * (`graphRag` per-scope GraphRAGEngine) stacked cleanly inside CognitiveMemoryManager
 * and `createAgentCognitiveMemory`, with zero external `graphology` dependency required.
 */
import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAgentCognitiveMemory } from '../../src/api/runtime/agentCognitiveMemory';
import { AgentMemory } from '../../src/cognition/memory/AgentMemory';
import { CognitiveMemoryManager } from '../../src/cognition/memory/CognitiveMemoryManager';
import {
  GraphRAGEngine,
  InMemoryUndirectedGraph,
  fallbackDetectCommunities,
  resolveLouvain,
} from '../../src/cognition/memory/retrieval/graph/graphrag/GraphRAGEngine';
import { Brain } from '../../src/cognition/memory/retrieval/store/Brain';
import { MemoryStore } from '../../src/cognition/memory/retrieval/store/MemoryStore';
import { SqlKnowledgeGraph } from '../../src/cognition/memory/retrieval/store/SqlKnowledgeGraph';
import type { MemoryTrace } from '../../src/cognition/memory/core/types';
import type { VectorStoreProviderConfig } from '../../src/core/vector-store/IVectorStore';
import { KnowledgeGraph } from '../../src/cognition/memory/retrieval/graph/knowledge/KnowledgeGraph';
import type { IKnowledgeGraph } from '../../src/cognition/memory/retrieval/graph/knowledge/IKnowledgeGraph';
import { EntityGraphBatchInTransactionError } from '../../src/cognition/memory/retrieval/graph/knowledge/EntityGraphBatchInTransactionError';
import { InMemoryVectorStore } from '../../src/cognition/rag/vector_stores/InMemoryVectorStore';
import { InMemoryWorkingMemory } from '../../src/cognition/substrate/memory/InMemoryWorkingMemory';
import type { IPersonaDefinition } from '../../src/cognition/substrate/personas/IPersonaDefinition';
import type { PADState } from '../../src/cognition/memory/core/config';
import type { IEmbeddingManager } from '../../src/core/embeddings/IEmbeddingManager';

const NEUTRAL: PADState = { valence: 0, arousal: 0, dominance: 0 };

const PERSONA = {
  id: 'graph-test-persona',
  name: 'GraphTest',
  description: 'Test persona for stacked GraphRAG',
  version: '1.0.0',
  baseSystemPrompt: 'You are a test persona.',
} as unknown as IPersonaDefinition;

/**
 * Deterministic bag-of-keywords embedder (dimension 8) that puts distinct concepts
 * into orthogonal subspaces so we can prove multi-hop graph traversal recovers traces
 * whose direct vector similarity to the query is near zero.
 */
function makeKeywordEmbedder(): IEmbeddingManager {
  const buckets: RegExp[] = [
    /\balice\b|\baurora\b/i,
    /\bbob\b|\bvulcan\b/i,
    /\bzephyr\b/i,
    /\bcobalt\b|\bvault\b/i,
    /\bpython\b|\brust\b/i,
    /\bseattle\b|\bportland\b/i,
    /\bdeploy\b|\brelease\b/i,
    /\bsecret\b|\bcode\b/i,
  ];
  const embed = (text: string): number[] => {
    const vec = buckets.map((re) => (re.test(text) ? 1 : 0));
    const norm = Math.hypot(...vec);
    if (norm === 0) return [0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1];
    return vec.map((v) => v / norm);
  };
  return {
    initialize: async () => {},
    generateEmbeddings: async (req: { texts: string | string[] }) => {
      const list = Array.isArray(req.texts) ? req.texts : [req.texts];
      return {
        embeddings: list.map(embed),
        modelId: 'mock-keyword-8d',
        providerId: 'mock',
        usage: { inputTokens: list.length, totalTokens: list.length },
      };
    },
    getEmbeddingDimension: async () => buckets.length,
    getEmbeddingModelInfo: async () => ({ modelId: 'mock-keyword-8d', providerId: 'mock', dimension: buckets.length }),
    checkHealth: async () => ({ isHealthy: true }),
    shutdown: async () => {},
  } as unknown as IEmbeddingManager;
}

type GraphPersistence = NonNullable<NonNullable<ConstructorParameters<typeof GraphRAGEngine>[0]>['persistenceAdapter']>;

function watchGraphPersistence(brain: Brain, before: (sql: string) => void | Promise<void>, transactional = true) {
  const wrap = (db: GraphPersistence): GraphPersistence => ({
    async exec(sql) {
      await before(sql);
      return db.exec(sql);
    },
    async run(sql, params) {
      await before(sql);
      return db.run(sql, params);
    },
    async get<T>(sql: string, params?: unknown[]) {
      await before(sql);
      return db.get<T>(sql, params);
    },
    async all<T>(sql: string, params?: unknown[]) {
      await before(sql);
      return db.all<T>(sql, params);
    },
  });
  const adapter = wrap(brain);
  if (transactional) {
    adapter.adapter = brain.adapter;
    adapter.transaction = fn => brain.transaction(trx => fn(wrap(trx)));
  }
  return adapter;
}

describe('Stacked GraphRAG + Layer 1 Entity Graph Activation', () => {
  it('lists each link once from its source in snapshots and conflicts', async () => {
    const mem = await createAgentCognitiveMemory({
      persona: PERSONA, memory: { consolidation: { enabled: false } }, embeddingManager: makeKeywordEmbedder(),
    });
    try {
      const memory = AgentMemory.wrap(mem.manager);
      const a = await mem.manager.encode('Aurora Project uses Cobalt Vault.', NEUTRAL, 'neutral');
      const b = await mem.manager.encode('Zephyr Relay uses Vulcan Engine.', NEUTRAL, 'neutral');
      const [low, high] = [a.id, b.id].sort();
      const graph = mem.manager.getGraph()!;
      await graph.addEdge({ sourceId: low, targetId: high, type: 'SAME_TOPIC', weight: 0.5, createdAt: Date.now() });
      await graph.addEdge({ sourceId: high, targetId: low, type: 'CAUSED_BY', weight: 0.7, createdAt: Date.now() });
      for (const edges of [(await memory.getGraph()).edges, (await memory.exportSnapshot()).graphEdges]) {
        expect(edges).toHaveLength(2);
        expect(edges).toContainEqual(expect.objectContaining({ sourceId: low, targetId: high, type: 'SAME_TOPIC' }));
        expect(edges).toContainEqual(expect.objectContaining({ sourceId: high, targetId: low, type: 'CAUSED_BY' }));
      }
      await graph.addEdge({ sourceId: high, targetId: low, type: 'CONTRADICTS', weight: 1, createdAt: Date.now() });
      expect(await memory.getConflicts()).toEqual([{ traceA: high, traceB: low, type: 'CONTRADICTS' }]);
    } finally {
      await mem.close();
    }
  });

  it('Layer 1 (graphActivation: true) auto-extracts trace entities, computes non-zero graphActivation scores, and isolates co-occurrence edges by scope', async () => {
    const mem = await createAgentCognitiveMemory({
      persona: PERSONA,
      memory: { graphActivation: true },
      embeddingManager: makeKeywordEmbedder(),
    });
    try {
      const t1 = await mem.manager.encode(
        'Aurora Project uses Zephyr Engine for batch indexing.',
        NEUTRAL,
        'neutral',
        { scope: 'user', scopeId: 'u1', type: 'semantic' },
      );
      const t2 = await mem.manager.encode(
        'Zephyr Engine stores encrypted snapshots inside Cobalt Vault.',
        NEUTRAL,
        'neutral',
        { scope: 'user', scopeId: 'u1', type: 'semantic' },
      );
      // Separate user u2 mentions Aurora Project with another unrelated entity.
      await mem.manager.encode(
        'Aurora Project belongs to Seattle Office.',
        NEUTRAL,
        'neutral',
        { scope: 'user', scopeId: 'u2', type: 'semantic' },
      );

      expect(t1.entities).toContain('Aurora Project');
      expect(t1.entities).toContain('Zephyr Engine');
      expect(t2.entities).toContain('Cobalt Vault');

      const res = await mem.manager.retrieve('What does Aurora Project use?', NEUTRAL, {
        scopes: [{ scope: 'user', scopeId: 'u1' }],
        topK: 5,
      });

      const hit1 = res.retrieved.find((t) => t.id === t1.id);
      const hit2 = res.retrieved.find((t) => t.id === t2.id);
      expect(hit1).toBeDefined();
      expect(hit1!.scoreBreakdown.graphActivationScore).toBeGreaterThan(0);
      // t2 shares Zephyr Engine via 1-hop co_occurs from Aurora Project in u1's scope.
      expect(hit2).toBeDefined();
      expect(hit2!.scoreBreakdown.graphActivationScore).toBeGreaterThan(0);
      // Strict multi-tenant isolation: u2's trace never leaks into u1's retrieval.
      expect(res.retrieved.some((t) => t.scopeId === 'u2')).toBe(false);
    } finally {
      await mem.close();
    }
  });

  it('Layer 2 (graphRag: true) works without external graphology install, stacks with Layer 1 + hybrid recall, retrieves 1-hop traces, isolates scopes, and purges on deletion', async () => {
    const mem = await createAgentCognitiveMemory({
      persona: PERSONA,
      memory: {
        graphActivation: true,
        graphRag: { enabled: true, minRelevance: 0.1 },
        recall: { retrieval: 'hybrid', capture: 'metadata' },
      },
      embeddingManager: makeKeywordEmbedder(),
    });
    try {
      expect(mem.manager.getGraphRag()).not.toBeNull();

      // Bridge trace links Aurora Project <-> Zephyr Engine.
      const bridge = await mem.manager.encode(
        'Aurora Project connects directly to Zephyr Engine.',
        NEUTRAL,
        'neutral',
        { scope: 'user', scopeId: 'bob', type: 'semantic' },
      );
      // Target trace mentions Zephyr Engine + Cobalt Vault, ZERO overlap with "Aurora" or "Alice".
      const hopTarget = await mem.manager.encode(
        'Zephyr Engine backs up secrets to Cobalt Vault.',
        NEUTRAL,
        'neutral',
        { scope: 'user', scopeId: 'bob', type: 'semantic' },
      );
      // Alice's private trace in another scope must NEVER leak into Bob's GraphRAG recall or Related Context.
      await mem.manager.encode(
        'Aurora Project secret door code is 4471 for Alice.',
        NEUTRAL,
        'neutral',
        { scope: 'user', scopeId: 'alice', type: 'semantic' },
      );

      const assembled = await mem.manager.assembleForPrompt(
        'Tell me about Aurora Project',
        2400,
        NEUTRAL,
        { scopes: [{ scope: 'user', scopeId: 'bob' }], topK: 5 },
      );

      // Verify graph_rag leg ran alongside dense, exact_words, and recency.
      const graphRagLeg = assembled.capture?.legs.find((l) => l.leg === 'graph_rag');
      expect(graphRagLeg).toBeDefined();
      expect(graphRagLeg?.ran).toBe(true);
      expect(graphRagLeg?.candidates).toBeGreaterThanOrEqual(2);

      // Verify both bridge and 1-hop trace are surfaced for Bob, and Alice NEVER leaks.
      expect(assembled.contextText).toContain('Aurora Project');
      expect(assembled.contextText).toContain('Cobalt Vault');
      expect(assembled.contextText).not.toContain('4471');
      expect(assembled.contextText).not.toContain('Alice');

      // Verify GDPR/forgetting: deleting hopTarget removes it from subsequent GraphRAG recalls.
      await mem.manager.deleteTraces([hopTarget.id]);
      const afterDelete = await mem.manager.assembleForPrompt(
        'Tell me about Aurora Project',
        2400,
        NEUTRAL,
        { scopes: [{ scope: 'user', scopeId: 'bob' }], topK: 5 },
      );
      expect(afterDelete.contextText).toContain(bridge.content);
      expect(afterDelete.contextText).not.toContain('Cobalt Vault');

      // Deleting Bob's whole scope tears down Bob's GraphRAG engine cleanly.
      await mem.manager.deleteScope('user', 'bob');
      const afterScopeDelete = await mem.manager.retrieve('Aurora Project', NEUTRAL, {
        scopes: [{ scope: 'user', scopeId: 'bob' }],
        topK: 5,
      });
      expect(afterScopeDelete.retrieved).toHaveLength(0);
    } finally {
      await mem.close();
    }
  });

  it('rejects invalid memory.graphActivation and memory.graphRag option types at construction', async () => {
    await expect(
      createAgentCognitiveMemory({
        persona: PERSONA,
        memory: { graphActivation: 'yes' as unknown as boolean },
        embeddingManager: makeKeywordEmbedder(),
      }),
    ).rejects.toThrow(TypeError);

    await expect(
      createAgentCognitiveMemory({
        persona: PERSONA,
        memory: { graphRag: { enabled: true, topK: 0 } },
        embeddingManager: makeKeywordEmbedder(),
      }),
    ).rejects.toThrow(TypeError);

    await expect(
      createAgentCognitiveMemory({
        persona: PERSONA,
        memory: { graphRag: { enabled: true, minRelevance: 2 } },
        embeddingManager: makeKeywordEmbedder(),
      }),
    ).rejects.toThrow(TypeError);

    await expect(
      createAgentCognitiveMemory({
        persona: PERSONA,
        memory: { graphRag: { enabled: true, queryTimeoutMs: 2_147_483_648 } },
        embeddingManager: makeKeywordEmbedder(),
      }),
    ).rejects.toThrow(TypeError);
  });

  it('survives durable Brain restart (hydrating Layer 1 entity graph and Layer 2 GraphRAG) while preserving explicit empty entities: [] and filtering ineligible Related Context', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'stacked-graphrag-brain-'));
    const dbPath = path.join(dir, 'brain.sqlite');
    try {
      const brain1 = await Brain.openSqlite(dbPath, { brainId: 'stacked-restart' });
      const mem1 = await createAgentCognitiveMemory({
        persona: PERSONA,
        brain: brain1,
        memory: {
          graphActivation: true,
          graphRag: { enabled: true, minRelevance: 0.1 },
          recall: { retrieval: 'hybrid', capture: 'metadata' },
        },
        embeddingManager: makeKeywordEmbedder(),
      });
      await mem1.manager.encode(
        'Aurora Project connects directly to Zephyr Engine.',
        NEUTRAL,
        'neutral',
        { scope: 'user', scopeId: 'restart-u1', type: 'semantic' },
      );
      await mem1.manager.encode(
        'Zephyr Engine backs up secrets to Cobalt Vault.',
        NEUTRAL,
        'neutral',
        { scope: 'user', scopeId: 'restart-u1', type: 'semantic' },
      );
      // Explicit empty entities: [] opt-out must stay empty after restart.
      const optedOut = await mem1.manager.encode(
        'Aurora Project opted out of entity extraction.',
        NEUTRAL,
        'neutral',
        { scope: 'user', scopeId: 'restart-u1', type: 'episodic', entities: [] },
      );
      await mem1.close();
      await brain1.close();

      // Reopen durable Brain on a brand-new manager instance.
      const brain2 = await Brain.openSqlite(dbPath, { brainId: 'stacked-restart' });
      const mem2 = await createAgentCognitiveMemory({
        persona: PERSONA,
        brain: brain2,
        memory: {
          graphActivation: true,
          graphRag: { enabled: true, minRelevance: 0.1 },
          recall: { retrieval: 'hybrid', capture: 'metadata' },
        },
        embeddingManager: makeKeywordEmbedder(),
      });
      try {
        await mem2.manager.getStore().hydrateScope('user', 'restart-u1');
        expect(mem2.manager.getStore().getTrace(optedOut.id)?.entities).toEqual([]);

        // Filter to types: ['semantic'] only — episodic optedOut must not appear in Related Context or recall.
        const assembled = await mem2.manager.assembleForPrompt(
          'Tell me about Aurora Project',
          2400,
          NEUTRAL,
          { scopes: [{ scope: 'user', scopeId: 'restart-u1' }], types: ['semantic'], topK: 5 },
        );
        expect(assembled.capture?.legs.find((l) => l.leg === 'graph_rag')?.ran).toBe(true);
        expect(assembled.contextText).toContain('Cobalt Vault');
        expect(assembled.contextText).not.toContain('opted out of entity extraction');
      } finally {
        await mem2.close();
        await brain2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('pairs the built-in InMemoryUndirectedGraph with the built-in community detector', async () => {
    const graph = new InMemoryUndirectedGraph();
    graph.addNode('a');
    graph.addNode('b');
    graph.addNode('c');
    graph.addNode('d');
    graph.addEdgeWithKey('e1', 'a', 'b', { weight: 3 });
    graph.addEdgeWithKey('e2', 'c', 'd', { weight: 3 });

    const detector = await resolveLouvain(graph);
    expect(detector).toBe(fallbackDetectCommunities);
    const communities = detector(graph, { getEdgeWeight: 'weight' });
    expect(communities.a).toBe(communities.b);
    expect(communities.c).toBe(communities.d);
    expect(communities.a).not.toBe(communities.c);
  });

  it('bounds entity/pair extraction per document and removes exact whitespace-padded document IDs', async () => {
    const vectorStore = new InMemoryVectorStore();
    await vectorStore.initialize({
      id: 'bounded-graphrag-test',
      type: 'in_memory',
      similarityMetric: 'cosine',
      defaultEmbeddingDimension: 8,
    });
    const engine = new GraphRAGEngine({
      vectorStore,
      embeddingManager: makeKeywordEmbedder(),
    });
    try {
      await engine.initialize({
        engineId: 'bounded-graphrag-test',
        embeddingDimension: 8,
        generateEntityEmbeddings: true,
        minCommunitySize: 2,
      });

      const letters = 'abcdefghijklmnopqrstuvwxyz';
      const names = Array.from({ length: 65 }, (_, i) =>
        `Alpha${letters[Math.floor(i / 26)]}${letters[i % 26]}`,
      );
      const hugeSentence = `${names.join(' and ')} collaborate together.`;
      await engine.ingestDocuments([{ id: 'doc-huge', content: hugeSentence }]);
      const hugeStats = await engine.getStats();
      expect(hugeStats.totalEntities).toBe(40);
      expect(hugeStats.totalRelationships).toBe(150);

      await engine.clear();
      const paddedId = ' trace-padded-1 ';
      await engine.ingestDocuments([
        { id: paddedId, content: 'Aurora Project connects to Zephyr Engine.' },
      ]);
      expect((await engine.getStats()).documentsIngested).toBe(1);
      const removed = await engine.removeDocuments([paddedId]);
      expect(removed.documentsRemoved).toBe(1);
      expect((await engine.getStats()).documentsIngested).toBe(0);
    } finally {
      await engine.shutdown();
      await vectorStore.shutdown();
    }
  });

  it('caps dense-mode results at topK, places GraphRAG hits inside rerank maxCandidates, and drops Related Context for traces deleted during reranking', async () => {
    const seenByReranker: string[] = [];
    let deleteDuringRerank: (() => Promise<void>) | null = null;

    const mem = await createAgentCognitiveMemory({
      persona: PERSONA,
      memory: {
        graphRag: { enabled: true, minRelevance: 0.1 },
        recall: {
          retrieval: 'dense',
          rerank: {
            kind: 'llm',
            model: 'mock-judge',
            maxCandidates: 4,
            invoke: async (_system, user) => {
              // Phase 1 pointwise prompt lists [1] ..., [2] ...
              const pointwise = [...user.matchAll(/^\[(\d+)\] (.+)$/gm)];
              if (pointwise.length > 0 && pointwise.every((m, idx) => Number(m[1]) === idx + 1)) {
                for (const m of pointwise) seenByReranker.push(m[2]);
                if (deleteDuringRerank) {
                  const fn = deleteDuringRerank;
                  deleteDuringRerank = null;
                  await fn();
                }
                return JSON.stringify(pointwise.map(() => 0.9));
              }
              // Phase 2 listwise prompt lists [<traceId>] ...
              const listwise = [...user.matchAll(/^\[([^\]]+)\] /gm)].map((m) => m[1]);
              return JSON.stringify(listwise);
            },
          },
        },
      },
      embeddingManager: makeKeywordEmbedder(),
    });
    try {
      // Seed 5 direct Aurora Project traces + 1 bridge (= 6 direct Aurora hits, matching topK: 6 and exceeding maxCandidates: 4)
      // plus 1 graph-only Cobalt Vault trace that denseLeg excludes at topK: 6.
      for (let i = 0; i < 5; i++) {
        await mem.manager.encode(`Aurora Project milestone note ${i}.`, NEUTRAL, 'neutral', {
          scope: 'user',
          scopeId: 'dense-u1',
          type: 'semantic',
        });
      }
      await mem.manager.encode('Aurora Project links to Zephyr Engine.', NEUTRAL, 'neutral', {
        scope: 'user',
        scopeId: 'dense-u1',
        type: 'semantic',
      });
      const graphOnly = await mem.manager.encode('Zephyr Engine mirrors keys into Cobalt Vault.', NEUTRAL, 'neutral', {
        scope: 'user',
        scopeId: 'dense-u1',
        type: 'semantic',
      });

      // With topK: 1, dense mode MUST return at most 1 result even when GraphRAG finds distinct hits.
      const single = await mem.manager.retrieve('Aurora Project', NEUTRAL, {
        scopes: [{ scope: 'user', scopeId: 'dense-u1' }],
        topK: 1,
      });
      expect(single.retrieved.length).toBeLessThanOrEqual(1);

      // With topK: 6 and maxCandidates: 4, the graph-only hit MUST enter the 4-candidate reranker window.
      const graphRagLinesOf = (text: string): string[] =>
        text.split('\n').filter((line) => line.includes('[graphrag '));
      seenByReranker.length = 0;
      const beforeDelete = await mem.manager.assembleForPrompt('Aurora Project', 2400, NEUTRAL, {
        scopes: [{ scope: 'user', scopeId: 'dense-u1' }],
        topK: 6,
      });
      expect(seenByReranker.some((text) => text.includes('Cobalt Vault'))).toBe(true);
      expect(beforeDelete.includedMemoryIds).toContain(graphOnly.id);
      const liveControlId = beforeDelete.includedMemoryIds.find((id) => id !== graphOnly.id);
      expect(liveControlId).toBeDefined();
      expect(beforeDelete.contextText).toContain('Cobalt Vault');
      expect(graphRagLinesOf(beforeDelete.contextText).some((line) => line.includes('Cobalt Vault'))).toBe(true);

      // Soft-deleting a trace while reranking is awaiting must exclude BOTH the trace and its GraphRAG Related Context.
      deleteDuringRerank = () => mem.manager.getStore().softDelete(graphOnly.id);
      const assembled = await mem.manager.assembleForPrompt('Aurora Project', 2400, NEUTRAL, {
        scopes: [{ scope: 'user', scopeId: 'dense-u1' }],
        topK: 6,
      });
      expect(assembled.includedMemoryIds).not.toContain(graphOnly.id);
      expect(assembled.contextText).not.toContain('Cobalt Vault');

      // Re-rendering the earlier context for a smaller budget after deletion must drop BOTH the deleted trace ID
      // (as a regular memory line) AND its GraphRAG summary while keeping the live control trace rendered.
      const rerendered = await mem.manager.reassembleForBudget(beforeDelete, 1600);
      expect(rerendered.includedMemoryIds).not.toContain(graphOnly.id);
      expect(rerendered.includedMemoryIds).toContain(liveControlId!);
      expect(rerendered.contextText).not.toContain('Cobalt Vault');
      expect(graphRagLinesOf(rerendered.contextText).some((line) => line.includes('Cobalt Vault'))).toBe(false);
    } finally {
      await mem.close();
    }
  });

  it('rebuilds Layer 1 entity co_occurs edges on refileScope() and invalidates them in the source scope', async () => {
    const mem = await createAgentCognitiveMemory({
      persona: PERSONA,
      memory: { graphActivation: true },
      embeddingManager: makeKeywordEmbedder(),
    });
    try {
      await mem.manager.encode('Aurora Project connects to Zephyr Engine.', NEUTRAL, 'neutral', {
        scope: 'user',
        scopeId: 'scope-a',
        type: 'semantic',
      });
      const targetInB = await mem.manager.encode('Zephyr Engine stores snapshots inside Cobalt Vault.', NEUTRAL, 'neutral', {
        scope: 'user',
        scopeId: 'scope-b',
        type: 'semantic',
      });

      await mem.manager.getStore().refileScope('user', 'scope-a', 'scope-b');
      const postMoveInA = await mem.manager.encode('Zephyr Engine monitors alerts in Seattle Office.', NEUTRAL, 'neutral', {
        scope: 'user',
        scopeId: 'scope-a',
        type: 'semantic',
      });

      const resB = await mem.manager.retrieve('Aurora Project', NEUTRAL, {
        scopes: [{ scope: 'user', scopeId: 'scope-b' }],
        topK: 5,
      });
      const hitB = resB.retrieved.find((t) => t.id === targetInB.id);
      expect(hitB).toBeDefined();
      expect(hitB!.scoreBreakdown.graphActivationScore).toBeGreaterThan(0);

      const resA = await mem.manager.retrieve('Aurora Project', NEUTRAL, {
        scopes: [{ scope: 'user', scopeId: 'scope-a' }],
        topK: 5,
      });
      const hitA = resA.retrieved.find((t) => t.id === postMoveInA.id);
      expect(hitA).toBeDefined();
      expect(hitA!.scoreBreakdown.graphActivationScore).toBe(0);
    } finally {
      await mem.close();
    }
  });

  it('removes durable co_occurs edges on deletion and validates persisted edges after restart', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'stacked-sqlkg-restart-'));
    const dbPath = path.join(dir, 'brain.sqlite');
    try {
      const brain1 = await Brain.openSqlite(dbPath, { brainId: 'sqlkg-restart' });
      const kg1 = new SqlKnowledgeGraph(brain1);
      await kg1.initialize();
      const vs1 = new InMemoryVectorStore();
      await vs1.initialize({ id: 'sqlkg-vs1', type: 'in_memory', similarityMetric: 'cosine', defaultEmbeddingDimension: 8 });
      const wm1 = new InMemoryWorkingMemory();
      await wm1.initialize('sqlkg-wm1');
      const mgr1 = new CognitiveMemoryManager();
      await mgr1.initialize({
        workingMemory: wm1,
        knowledgeGraph: kg1,
        vectorStore: vs1,
        embeddingManager: makeKeywordEmbedder(),
        agentId: PERSONA.id,
        traits: {},
        moodProvider: () => ({ ...NEUTRAL }),
        featureDetectionStrategy: 'keyword',
        brain: brain1,
        enableGraphActivation: true,
        consolidation: { enabled: false },
      });

      const bridge = await mgr1.encode('Aurora Project links directly to Zephyr Engine.', NEUTRAL, 'neutral', {
        scope: 'user',
        scopeId: 'sql-u1',
        type: 'semantic',
      });
      const liveTarget = await mgr1.encode('Zephyr Engine archives snapshots in Cobalt Vault.', NEUTRAL, 'neutral', {
        scope: 'user',
        scopeId: 'sql-u1',
        type: 'semantic',
      });

      const expectedEdgeId = `co:user:sql-u1:${bridge.id}:aurora-project:zephyr-engine`;

      // Verify the exact persisted SQL co_occurs edge exists BEFORE deleting the bridge trace.
      const beforeDelete = await kg1.getRelations('aurora-project', { direction: 'both', types: ['related_to'] });
      expect(
        beforeDelete.some(
          (r) => r.id === expectedEdgeId && r.label === 'co_occurs' && r.properties?.traceId === bridge.id,
        ),
      ).toBe(true);

      // Soft-delete the bridge trace and verify its persisted co_occurs edge is removed.
      await mgr1.getStore().softDelete(bridge.id);
      const remainingAfterDelete = await kg1.getRelations('aurora-project', { direction: 'both', types: ['related_to'] });
      expect(remainingAfterDelete.some((r) => r.label === 'co_occurs' && r.properties?.traceId === bridge.id)).toBe(false);

      // Also inject a simulated orphaned durable co_occurs edge pointing to the deleted trace
      // to verify post-restart durable source validation blocks stale edges even if cleanup was skipped.
      await kg1.upsertRelation({
        id: expectedEdgeId,
        sourceId: 'aurora-project',
        targetId: 'zephyr-engine',
        type: 'related_to',
        label: 'co_occurs',
        weight: 1,
        bidirectional: true,
        confidence: 1,
        source: { type: 'conversation', timestamp: new Date().toISOString() },
        properties: { traceId: bridge.id, scopeKey: 'user:sql-u1' },
      });
      await mgr1.shutdown();
      await vs1.shutdown();
      await brain1.close();

      // Restart with a fresh manager over the same durable Brain and SqlKnowledgeGraph.
      const brain2 = await Brain.openSqlite(dbPath, { brainId: 'sqlkg-restart' });
      const kg2 = new SqlKnowledgeGraph(brain2);
      await kg2.initialize();
      const vs2 = new InMemoryVectorStore();
      await vs2.initialize({ id: 'sqlkg-vs2', type: 'in_memory', similarityMetric: 'cosine', defaultEmbeddingDimension: 8 });
      const wm2 = new InMemoryWorkingMemory();
      await wm2.initialize('sqlkg-wm2');
      const mgr2 = new CognitiveMemoryManager();
      await mgr2.initialize({
        workingMemory: wm2,
        knowledgeGraph: kg2,
        vectorStore: vs2,
        embeddingManager: makeKeywordEmbedder(),
        agentId: PERSONA.id,
        traits: {},
        moodProvider: () => ({ ...NEUTRAL }),
        featureDetectionStrategy: 'keyword',
        brain: brain2,
        enableGraphActivation: true,
        consolidation: { enabled: false },
      });
      try {
        // Confirm the injected orphan edge survived persistence across restart before testing recall filtering.
        const persistedOrphan = await kg2.getRelations('aurora-project', { direction: 'both', types: ['related_to'] });
        expect(
          persistedOrphan.some(
            (r) => r.id === expectedEdgeId && r.label === 'co_occurs' && r.properties?.traceId === bridge.id,
          ),
        ).toBe(true);

        await mgr2.getStore().hydrateScope('user', 'sql-u1');
        const res = await mgr2.retrieve('Aurora Project', NEUTRAL, {
          scopes: [{ scope: 'user', scopeId: 'sql-u1' }],
          topK: 5,
        });
        const targetHit = res.retrieved.find((t) => t.id === liveTarget.id);
        expect(targetHit).toBeDefined();
        expect(targetHit!.scoreBreakdown.graphActivationScore).toBe(0);
      } finally {
        await mgr2.shutdown();
        await vs2.shutdown();
        await brain2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('bounds a hung GraphRAG llmInvoker with queryTimeoutMs and detaches the scope queue so deletion and close complete', async () => {
    const mem = await createAgentCognitiveMemory({
      persona: PERSONA,
      memory: {
        graphRag: {
          enabled: true,
          queryTimeoutMs: 40,
          llmInvoker: () => new Promise<string>(() => {
            // Deliberately never settles to verify deadline detachment.
          }),
        },
        recall: { retrieval: 'hybrid', capture: 'metadata' },
      },
      embeddingManager: makeKeywordEmbedder(),
    });
    try {
      const trace = await mem.manager.encode('Aurora Project uses Zephyr Engine.', NEUTRAL, 'neutral', {
        scope: 'user',
        scopeId: 'hung-u1',
        type: 'semantic',
      });

      const res = await mem.manager.retrieve('Aurora Project', NEUTRAL, {
        scopes: [{ scope: 'user', scopeId: 'hung-u1' }],
        topK: 5,
      });
      // Dense + lexical legs still return the trace while GraphRAG degrades cleanly on timeout.
      expect(res.retrieved.some((t) => t.id === trace.id)).toBe(true);
      const leg = res.diagnostics.recall?.legs.find((l) => l.leg === 'graph_rag');
      expect(leg?.ran).toBe(false);
      expect(leg?.reason).toBe('query_error');

      // Deletion and shutdown must complete promptly without hanging on the detached scope queue.
      await mem.manager.deleteTraces([trace.id]);
      await mem.manager.deleteScope('user', 'hung-u1');
    } finally {
      await mem.close();
    }
  });

  it('retries failed entity embeddings on the next recall without double-counting document ingestion', async () => {
    const base = makeKeywordEmbedder();
    let remainingBatchFailures = 2;
    const flakyEmbedder: IEmbeddingManager = {
      ...base,
      generateEmbeddings: async (req) => {
        // Fail both the initial entity batch during ingest and the immediate retry inside the first turn's localSearch.
        if (remainingBatchFailures > 0 && Array.isArray(req.texts)) {
          remainingBatchFailures -= 1;
          throw new Error('transient embedder error');
        }
        return base.generateEmbeddings(req);
      },
    } as IEmbeddingManager;

    const mem = await createAgentCognitiveMemory({
      persona: PERSONA,
      memory: {
        graphRag: { enabled: true, minRelevance: 0.1 },
        recall: { retrieval: 'hybrid', capture: 'metadata' },
      },
      embeddingManager: flakyEmbedder,
    });
    try {
      await mem.manager.encode('Aurora Project connects directly to Zephyr Engine.', NEUTRAL, 'neutral', {
        scope: 'user',
        scopeId: 'retry-u1',
        type: 'semantic',
      });
      await mem.manager.encode('Zephyr Engine backs up secrets to Cobalt Vault.', NEUTRAL, 'neutral', {
        scope: 'user',
        scopeId: 'retry-u1',
        type: 'semantic',
      });

      // First recall hits the transient entity embedding batch failures; GraphRAG finds 0 entity hits.
      const first = await mem.manager.retrieve('Aurora Project', NEUTRAL, {
        scopes: [{ scope: 'user', scopeId: 'retry-u1' }],
        topK: 5,
      });
      expect(first.diagnostics.recall?.legs.find((l) => l.leg === 'graph_rag')?.candidates).toBe(0);

      // Second recall (no new mutations) automatically retries pending entity embeddings and finds 1-hop Cobalt Vault.
      const second = await mem.manager.assembleForPrompt('Aurora Project', 2400, NEUTRAL, {
        scopes: [{ scope: 'user', scopeId: 'retry-u1' }],
        topK: 5,
      });
      expect(second.capture?.legs.find((l) => l.leg === 'graph_rag')?.ran).toBe(true);
      expect(second.contextText).toContain('Cobalt Vault');
    } finally {
      await mem.close();
    }
  });

  it('purges persisted SQL co_occurs edges on bulk deleteTraces even after reopening with graphActivation disabled', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cogmem-sqlkg-off-'));
    const dbPath = path.join(dir, 'brain.sqlite');
    try {
      const brain1 = await Brain.openSqlite(dbPath, { brainId: 'sqlkg-off' });
      const kg1 = new SqlKnowledgeGraph(brain1);
      await kg1.initialize();
      const vs1 = new InMemoryVectorStore();
      await vs1.initialize({ id: 'sqlkg-off-vs1', type: 'in_memory', similarityMetric: 'cosine', defaultEmbeddingDimension: 8 });
      const wm1 = new InMemoryWorkingMemory();
      await wm1.initialize('sqlkg-off-wm1');
      const mgr1 = new CognitiveMemoryManager();
      await mgr1.initialize({
        workingMemory: wm1,
        knowledgeGraph: kg1,
        vectorStore: vs1,
        embeddingManager: makeKeywordEmbedder(),
        agentId: PERSONA.id,
        traits: {},
        moodProvider: () => ({ ...NEUTRAL }),
        featureDetectionStrategy: 'keyword',
        brain: brain1,
        enableGraphActivation: true,
        consolidation: { enabled: false },
      });

      const t1 = await mgr1.encode('Aurora Project links directly to Zephyr Engine.', NEUTRAL, 'neutral', {
        scope: 'user',
        scopeId: 'off-u1',
        type: 'semantic',
      });
      const t2 = await mgr1.encode('Zephyr Engine mirrors keys into Cobalt Vault.', NEUTRAL, 'neutral', {
        scope: 'user',
        scopeId: 'off-u1',
        type: 'semantic',
      });
      await mgr1.shutdown();
      await vs1.shutdown();
      await brain1.close();

      // Reopen with enableGraphActivation: false and verify bulk deleteTraces still purges durable SQL co_occurs rows.
      const brain2 = await Brain.openSqlite(dbPath, { brainId: 'sqlkg-off' });
      const kg2 = new SqlKnowledgeGraph(brain2);
      await kg2.initialize();
      const vs2 = new InMemoryVectorStore();
      await vs2.initialize({ id: 'sqlkg-off-vs2', type: 'in_memory', similarityMetric: 'cosine', defaultEmbeddingDimension: 8 });
      const wm2 = new InMemoryWorkingMemory();
      await wm2.initialize('sqlkg-off-wm2');
      const mgr2 = new CognitiveMemoryManager();
      await mgr2.initialize({
        workingMemory: wm2,
        knowledgeGraph: kg2,
        vectorStore: vs2,
        embeddingManager: makeKeywordEmbedder(),
        agentId: PERSONA.id,
        traits: {},
        moodProvider: () => ({ ...NEUTRAL }),
        featureDetectionStrategy: 'keyword',
        brain: brain2,
        enableGraphActivation: false,
        consolidation: { enabled: false },
      });
      try {
        const beforeRows = await brain2.all<{ id: string }>(
          `SELECT id FROM ${brain2.tables.knowledge_edges} WHERE brain_id = ? AND type = 'related_to'`,
          [brain2.brainId],
        );
        expect(beforeRows.length).toBeGreaterThanOrEqual(2);

        await mgr2.deleteTraces([t1.id, t2.id]);

        const afterRows = await brain2.all<{ id: string }>(
          `SELECT id FROM ${brain2.tables.knowledge_edges} WHERE brain_id = ? AND type = 'related_to'`,
          [brain2.brainId],
        );
        expect(afterRows).toEqual([]);
      } finally {
        await mgr2.shutdown();
        await vs2.shutdown();
        await brain2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('detects 80+ communities and builds hierarchy over 2,000+ relationships in linear time', async () => {
    const engine = new GraphRAGEngine();
    await engine.initialize({
      engineId: 'scale-community-test',
      generateEntityEmbeddings: false,
      minCommunitySize: 2,
      maxCommunityLevels: 3,
      communityResolution: 1.0,
    });
    try {
      const letters = 'abcdefghijklmnopqrstuvwxyz';
      const numCliques = 90;
      const cliqueSize = 8;
      const memberName = (cliqueIdx: number, memberIdx: number): string => {
        const c1 = letters[Math.floor(cliqueIdx / 26)];
        const c2 = letters[cliqueIdx % 26];
        const m = letters[memberIdx];
        return `Node${c1}${c2}${m}`;
      };

      const docs: Array<{ id: string; content: string }> = [];
      // 90 tight 8-node cliques (weight 5 on each of 28 internal pairs => 2,520 internal edges).
      for (let c = 0; c < numCliques; c++) {
        const members = Array.from({ length: cliqueSize }, (_, m) => memberName(c, m));
        const sentence = `${members.join(', ')} collaborate closely.`;
        docs.push({
          id: `clique-${c}`,
          content: Array.from({ length: 5 }, () => sentence).join(' '),
        });
      }
      // 45 weak cross-clique bridges linking clique 2k <-> clique 2k+1 (weight 1 => 2,565 total edges).
      for (let k = 0; k < numCliques / 2; k++) {
        docs.push({
          id: `bridge-${k}`,
          content: `${memberName(2 * k, 0)} bridges with ${memberName(2 * k + 1, 0)}.`,
        });
      }

      const result = await engine.ingestDocuments(docs);

      const stats = await engine.getStats();
      expect(stats.totalEntities).toBe(numCliques * cliqueSize);
      expect(stats.totalRelationships).toBeGreaterThanOrEqual(2000);

      const level0 = await engine.getCommunities(0);
      const level1 = await engine.getCommunities(1);
      expect(level0.length).toBeGreaterThanOrEqual(80);
      expect(level1.length).toBeGreaterThanOrEqual(40);
      expect(result.communitiesDetected).toBe(stats.totalCommunities);

      // Verify parent/child hierarchy links and entity coverage are consistent.
      const level0ById = new Map(level0.map((c) => [c.id, c]));
      for (const parent of level1) {
        expect(parent.childCommunityIds.length).toBeGreaterThanOrEqual(2);
        for (const childId of parent.childCommunityIds) {
          const child = level0ById.get(childId);
          expect(child).toBeDefined();
          expect(child!.parentCommunityId).toBe(parent.id);
        }
      }

      // Verify an isolated community detection + hierarchy rebuild over all 90+ communities
      // and 2,566 relationships avoids quadratic Array.prototype.includes() scans
      // (deterministic work-count check independent of CI worker scheduling).
      const includesSpy = vi.spyOn(Array.prototype, 'includes');
      let rebuildIncludesCalls = 0;
      let rebuildResult!: Awaited<ReturnType<typeof engine.ingestDocuments>>;
      try {
        rebuildResult = await engine.ingestDocuments([
          { id: 'bridge-extra', content: `${memberName(0, 1)} bridges with ${memberName(1, 1)}.` },
        ]);
        rebuildIncludesCalls = includesSpy.mock.calls.length;
      } finally {
        includesSpy.mockRestore();
      }
      expect(rebuildResult.communitiesDetected).toBeGreaterThanOrEqual(120);
      expect(rebuildIncludesCalls).toBeLessThan(100);
    } finally {
      await engine.shutdown();
    }
  });

  it('skips redundant entity embeddings and community rebuilds when entity text and topology are unchanged, and re-embeds on description changes', async () => {
    const base = makeKeywordEmbedder();
    const entityBatchCalls: string[][] = [];
    const countingEmbedder: IEmbeddingManager = {
      ...base,
      generateEmbeddings: async (req) => {
        if (Array.isArray(req.texts)) {
          entityBatchCalls.push([...req.texts]);
        }
        return base.generateEmbeddings(req);
      },
    } as IEmbeddingManager;

    const vectorStore = new InMemoryVectorStore();
    await vectorStore.initialize({
      id: 'embed-cache-test',
      type: 'in_memory',
      similarityMetric: 'cosine',
      defaultEmbeddingDimension: 8,
    });
    const engine = new GraphRAGEngine({
      vectorStore,
      embeddingManager: countingEmbedder,
    });
    try {
      await engine.initialize({
        engineId: 'embed-cache-test',
        embeddingDimension: 8,
        generateEntityEmbeddings: true,
        minCommunitySize: 2,
      });

      // Turn 1: initial mention embeds Aurora Project and Zephyr Engine.
      await engine.ingestDocuments([
        { id: 'turn-1', content: 'Aurora Project connects to Zephyr Engine.' },
      ]);
      expect(entityBatchCalls).toHaveLength(1);
      expect(entityBatchCalls[0].length).toBe(2);

      // Turn 2: new document ID mentioning the exact same unchanged descriptions -> ZERO embedding calls.
      await engine.ingestDocuments([
        { id: 'turn-2', content: 'Aurora Project connects to Zephyr Engine.' },
      ]);
      expect(entityBatchCalls).toHaveLength(1);

      // Turn 3: description of Aurora Project changes + Cobalt Vault is introduced -> re-embeds Aurora Project and Cobalt Vault, not Zephyr Engine.
      await engine.ingestDocuments([
        { id: 'turn-3', content: 'Aurora Project deploys to Cobalt Vault.' },
      ]);
      expect(entityBatchCalls).toHaveLength(2);
      const turn3Texts = entityBatchCalls[1];
      expect(turn3Texts.some((t) => t.startsWith('Aurora Project:'))).toBe(true);
      expect(turn3Texts.some((t) => t.startsWith('Cobalt Vault:'))).toBe(true);
      expect(turn3Texts.some((t) => t.startsWith('Zephyr Engine:'))).toBe(false);

      // Updated Aurora Project vector remains searchable via localSearch (entityVersion in sync).
      const searchAfterUpdate = await engine.localSearch('Cobalt Vault', { minRelevance: 0.1, topK: 5 });
      expect(searchAfterUpdate.entities.some((e) => e.name === 'Aurora Project')).toBe(true);
      expect(searchAfterUpdate.entities.some((e) => e.name === 'Cobalt Vault')).toBe(true);

      // Turns 4-6: fill Aurora Project up to its 5-description aggregate cap (no new nodes or edges).
      await engine.ingestDocuments([{ id: 'turn-4', content: 'Aurora Project handles analytics.' }]);
      await engine.ingestDocuments([{ id: 'turn-5', content: 'Aurora Project tracks telemetry.' }]);
      await engine.ingestDocuments([{ id: 'turn-6', content: 'Aurora Project audits logs.' }]);
      const callsAfterCap = entityBatchCalls.length;
      const communityIdsBeforeTurn7 = (await engine.getCommunities()).map((c) => c.id);
      expect(communityIdsBeforeTurn7.length).toBeGreaterThanOrEqual(1);

      // Turn 7: 6th distinct sentence leaves aggregated description and graph topology unchanged ->
      // ZERO embedding calls AND communitiesDirty skips community rebuild (same community IDs preserved).
      await engine.ingestDocuments([{ id: 'turn-7', content: 'Aurora Project reviews metrics.' }]);
      expect(entityBatchCalls.length).toBe(callsAfterCap);
      const communityIdsAfterTurn7 = (await engine.getCommunities()).map((c) => c.id);
      expect(communityIdsAfterTurn7).toEqual(communityIdsBeforeTurn7);
    } finally {
      await engine.shutdown();
      await vectorStore.shutdown();
    }
  });

  it('halts in-flight embedding batches cleanly on GraphRAGEngine.shutdown() and timed-out ScopedGraphRagManager flushes with zero not-initialized errors', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const letters = 'abcdefghijklmnopqrstuvwxyz';
    const makeEntityDoc = (prefix: string, count: number): string => {
      const names = Array.from({ length: count }, (_, i) =>
        `${prefix}${letters[Math.floor(i / 26)]}${letters[i % 26]}`,
      );
      return `${names.join(', ')} collaborate.`;
    };

    try {
      // Part 1: Direct GraphRAGEngine.shutdown() mid-multi-batch embedding.
      const base = makeKeywordEmbedder();
      let directBatchCalls = 0;
      let directEmbedderDown = false;
      let resolveDirectStarted!: () => void;
      const directStarted = new Promise<void>((r) => { resolveDirectStarted = r; });
      let releaseDirectBatch1!: () => void;
      const directBatch1Gate = new Promise<void>((r) => { releaseDirectBatch1 = r; });

      const directEmbedder: IEmbeddingManager = {
        ...base,
        generateEmbeddings: async (req) => {
          if (Array.isArray(req.texts)) {
            directBatchCalls += 1;
          }
          if (directEmbedderDown) {
            throw new Error('EmbeddingManager is not initialized.');
          }
          if (Array.isArray(req.texts) && directBatchCalls === 1) {
            resolveDirectStarted();
            await directBatch1Gate;
          }
          return base.generateEmbeddings(req);
        },
      } as IEmbeddingManager;

      const vectorStore = new InMemoryVectorStore();
      await vectorStore.initialize({
        id: 'abort-direct-test',
        type: 'in_memory',
        similarityMetric: 'cosine',
        defaultEmbeddingDimension: 8,
      });
      const engine = new GraphRAGEngine({ vectorStore, embeddingManager: directEmbedder });
      await engine.initialize({
        engineId: 'abort-direct-test',
        embeddingDimension: 8,
        generateEntityEmbeddings: true,
      });

      // 3 docs x 35 entities = 105 entities (> 3 batches of 32).
      const ingestPromise = engine.ingestDocuments([
        { id: 'd1', content: makeEntityDoc('Directa', 35) },
        { id: 'd2', content: makeEntityDoc('Directb', 35) },
        { id: 'd3', content: makeEntityDoc('Directc', 35) },
      ]);
      await directStarted;
      await engine.shutdown();
      await vectorStore.shutdown();
      directEmbedderDown = true;
      releaseDirectBatch1();
      await ingestPromise;
      expect(directBatchCalls).toBe(1);

      // Part 2: ScopedGraphRagManager timeout detach mid-multi-batch embedding + mem.close().
      let scopedBatchCalls = 0;
      let blockNextScopedBatch = false;
      let scopedEmbedderDown = false;
      let resolveScopedStarted!: () => void;
      const scopedStarted = new Promise<void>((r) => { resolveScopedStarted = r; });
      let releaseScopedBatch1!: () => void;
      const scopedBatch1Gate = new Promise<void>((r) => { releaseScopedBatch1 = r; });

      const scopedEmbedder: IEmbeddingManager = {
        ...base,
        generateEmbeddings: async (req) => {
          if (Array.isArray(req.texts) && blockNextScopedBatch) {
            scopedBatchCalls += 1;
          }
          if (scopedEmbedderDown) {
            throw new Error('EmbeddingManager is not initialized.');
          }
          if (Array.isArray(req.texts) && blockNextScopedBatch && scopedBatchCalls === 1) {
            resolveScopedStarted();
            await scopedBatch1Gate;
          }
          return base.generateEmbeddings(req);
        },
        shutdown: async () => {
          scopedEmbedderDown = true;
        },
      } as IEmbeddingManager;

      const mem = await createAgentCognitiveMemory({
        persona: PERSONA,
        memory: {
          graphRag: { enabled: true, queryTimeoutMs: 200 },
          recall: { retrieval: 'hybrid', capture: 'metadata' },
        },
        embeddingManager: scopedEmbedder,
      });
      try {
        // Warm up the scope engine so initialization completes before the timed-out batch starts.
        await mem.manager.encode('Warmup Anchor links to Warmup Target.', NEUTRAL, 'neutral', {
          scope: 'user',
          scopeId: 'abort-scope-u1',
          type: 'semantic',
        });
        await mem.manager.retrieve('Warmup Anchor', NEUTRAL, {
          scopes: [{ scope: 'user', scopeId: 'abort-scope-u1' }],
          topK: 2,
        });

        blockNextScopedBatch = true;
        await mem.manager.encode(makeEntityDoc('Scopeda', 35), NEUTRAL, 'neutral', {
          scope: 'user',
          scopeId: 'abort-scope-u1',
          type: 'semantic',
        });
        await mem.manager.encode(makeEntityDoc('Scopedb', 35), NEUTRAL, 'neutral', {
          scope: 'user',
          scopeId: 'abort-scope-u1',
          type: 'semantic',
        });
        await mem.manager.encode(makeEntityDoc('Scopedc', 35), NEUTRAL, 'neutral', {
          scope: 'user',
          scopeId: 'abort-scope-u1',
          type: 'semantic',
        });

        const retrievePromise = mem.manager.retrieve('Scopeda', NEUTRAL, {
          scopes: [{ scope: 'user', scopeId: 'abort-scope-u1' }],
          topK: 5,
        });
        await scopedStarted;
        expect(scopedBatchCalls).toBe(1);
        const res = await retrievePromise;
        const leg = res.diagnostics.recall?.legs.find((l) => l.leg === 'graph_rag');
        expect(leg?.ran).toBe(false);
        expect(leg?.reason).toBe('query_error');
      } finally {
        await mem.close();
        scopedEmbedderDown = true;
        releaseScopedBatch1();
      }

      // Let detached microtasks/timers settle and verify zero subsequent batches or not-initialized errors.
      await new Promise((r) => setTimeout(r, 40));
      expect(scopedBatchCalls).toBe(1);

      const allLogged = [
        ...warnSpy.mock.calls.flatMap((args) => args.map(String)),
        ...errorSpy.mock.calls.flatMap((args) => args.map(String)),
      ];
      expect(allLogged.filter((msg) => /not initialized|SYS_NOT_INITIALIZED/i.test(msg))).toEqual([]);
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it('reconciles durable Brain scopes incrementally without reloading unchanged traces via loadTracesForRecall', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'stacked-graphrag-delta-'));
    const dbPath = path.join(dir, 'brain.sqlite');
    try {
      const brain = await Brain.openSqlite(dbPath, { brainId: 'graphrag-delta' });
      const mem = await createAgentCognitiveMemory({
        persona: PERSONA,
        brain,
        memory: {
          graphRag: { enabled: true, minRelevance: 0.1 },
          recall: { retrieval: 'hybrid', capture: 'metadata' },
        },
        embeddingManager: makeKeywordEmbedder(),
      });
      try {
        for (let i = 0; i < 12; i++) {
          await mem.manager.encode(
            `Seattle Office note ${i} about Aurora Project.`,
            NEUTRAL,
            'neutral',
            { scope: 'user', scopeId: 'delta-u1', type: 'semantic' },
          );
        }

        const graphRag = mem.manager.getGraphRag()!;
        const store = mem.manager.getStore();
        // Initial query indexes all 12 traces.
        const first = await graphRag.query(store, {
          query: 'Aurora Project',
          scopes: [{ scope: 'user', scopeId: 'delta-u1' }],
          limit: 2,
          now: Date.now(),
        });
        expect(first.ran).toBe(true);

        const loadSpy = vi.spyOn(store, 'loadTracesForRecall');

        // Encode 1 new trace; durable reconciliation should load ONLY the 1 delta ID (never all 13).
        // Querying orthogonal keyword 'Python' yields 0 localSearch hits so loadSpy reflects syncScope alone.
        const added = await mem.manager.encode(
          'Portland Office tracks Vulcan Release.',
          NEUTRAL,
          'neutral',
          { scope: 'user', scopeId: 'delta-u1', type: 'semantic' },
        );
        const second = await graphRag.query(store, {
          query: 'Python',
          scopes: [{ scope: 'user', scopeId: 'delta-u1' }],
          limit: 2,
          now: Date.now(),
        });
        expect(second.ran).toBe(true);
        expect(loadSpy.mock.calls).toEqual([[[added.id]]]);

        // Unchanged read-only query with no matching entities makes ZERO loadTracesForRecall calls.
        loadSpy.mockClear();
        const third = await graphRag.query(store, {
          query: 'Python',
          scopes: [{ scope: 'user', scopeId: 'delta-u1' }],
          limit: 2,
          now: Date.now(),
        });
        expect(third.ran).toBe(true);
        expect(loadSpy).not.toHaveBeenCalled();

        // Confirm the delta-synced trace is searchable via GraphRAG.
        const fourth = await graphRag.query(store, {
          query: 'Vulcan Release',
          scopes: [{ scope: 'user', scopeId: 'delta-u1' }],
          limit: 2,
          now: Date.now(),
        });
        expect(fourth.ran).toBe(true);
        expect(fourth.traces.some((t) => t.id === added.id)).toBe(true);

        // Another writer quarantines the durable row. Its stale cache entry must stay out of the delta load.
        await brain.run('UPDATE memory_traces SET tags = ? WHERE id = ?', [
          JSON.stringify(['premise:quarantined']), added.id,
        ]);
        expect(store.getTrace(added.id)?.tags).not.toContain('premise:quarantined');
        loadSpy.mockClear();
        const afterHold = await graphRag.query(store, {
          query: 'Vulcan Release',
          scopes: [{ scope: 'user', scopeId: 'delta-u1' }],
          limit: 2,
          now: Date.now(),
        });
        expect(afterHold.ran).toBe(true);
        expect(afterHold.traces.some((t) => t.id === added.id)).toBe(false);
        expect(loadSpy.mock.calls.flatMap(([ids]) => ids)).not.toContain(added.id);
        loadSpy.mockRestore();
      } finally {
        await mem.close();
        await brain.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('invalidates and regenerates community summaries when a description-only document is removed without changing graph topology', async () => {
    const vectorStore = new InMemoryVectorStore();
    await vectorStore.initialize({
      id: 'summary-invalidation-test',
      type: 'in_memory',
      similarityMetric: 'cosine',
      defaultEmbeddingDimension: 8,
    });
    const llmProvider = {
      generateText: async (prompt: string) => {
        if (prompt.startsWith('Extract all entities')) {
          if (prompt.includes('SECRET4471')) {
            return JSON.stringify({
              entities: [{ name: 'Aurora Project', type: 'concept', description: 'Holds SECRET4471 key' }],
              relationships: [],
            });
          }
          return JSON.stringify({
            entities: [
              { name: 'Aurora Project', type: 'concept', description: 'Public indexing service' },
              { name: 'Zephyr Engine', type: 'concept', description: 'Batch worker runtime' },
            ],
            relationships: [
              { source: 'Aurora Project', target: 'Zephyr Engine', type: 'uses', description: 'Uses batch worker' },
            ],
          });
        }
        // Summary prompt echoes the entity descriptions supplied in the prompt.
        const entitiesSection = prompt.split('Entities:')[1]?.split('Relationships:')[0] ?? '';
        return `Summary: ${entitiesSection.replace(/\s+/g, ' ').trim()}`;
      },
    };
    const engine = new GraphRAGEngine({
      vectorStore,
      embeddingManager: makeKeywordEmbedder(),
      llmProvider,
    });
    try {
      await engine.initialize({
        engineId: 'summary-invalidation-test',
        embeddingDimension: 8,
        generateEntityEmbeddings: true,
        minCommunitySize: 2,
      });

      await engine.ingestDocuments([
        { id: 'doc-secret', content: 'Aurora Project holds SECRET4471.' },
        { id: 'doc-public', content: 'Aurora Project uses Zephyr Engine.' },
      ]);
      const beforeComms = await engine.getCommunities();
      expect(beforeComms.length).toBeGreaterThanOrEqual(1);
      expect(beforeComms.some((c) => c.summary.includes('SECRET4471'))).toBe(true);
      const beforeIds = beforeComms.map((c) => c.id);

      // Remove doc-secret: Aurora Project and its edge to Zephyr Engine survive (topology unchanged).
      await engine.removeDocuments(['doc-secret']);
      const afterComms = await engine.getCommunities();
      expect(afterComms.map((c) => c.id)).toEqual(beforeIds);
      expect(afterComms.some((c) => c.summary.includes('SECRET4471'))).toBe(false);
      expect(afterComms.some((c) => c.summary.includes('Public indexing service'))).toBe(true);
    } finally {
      await engine.shutdown();
      await vectorStore.shutdown();
    }
  });

  it('preserves prior document on cancelled replacement and keeps committed entities pending across cancelled multi-doc ingest', async () => {
    const vectorStore = new InMemoryVectorStore();
    await vectorStore.initialize({
      id: 'cancel-recovery-test',
      type: 'in_memory',
      similarityMetric: 'cosine',
      defaultEmbeddingDimension: 8,
    });
    let abortOnPromptSubstring: string | null = null;
    let activeAbortController: AbortController | null = null;
    const llmProvider = {
      generateText: async (prompt: string) => {
        if (abortOnPromptSubstring && prompt.includes(abortOnPromptSubstring)) {
          activeAbortController?.abort();
        }
        if (prompt.includes('Replacement text')) {
          return JSON.stringify({
            entities: [{ name: 'Vulcan System', type: 'concept', description: 'Replacement service' }],
            relationships: [],
          });
        }
        if (prompt.includes('Aurora original')) {
          return JSON.stringify({
            entities: [{ name: 'Aurora Project', type: 'concept', description: 'Original Aurora service' }],
            relationships: [],
          });
        }
        if (prompt.includes('Cobalt second')) {
          return JSON.stringify({
            entities: [{ name: 'Cobalt Vault', type: 'concept', description: 'Second doc vault' }],
            relationships: [],
          });
        }
        return 'Community summary.';
      },
    };
    const engine = new GraphRAGEngine({
      vectorStore,
      embeddingManager: makeKeywordEmbedder(),
      llmProvider,
    });
    try {
      await engine.initialize({
        engineId: 'cancel-recovery-test',
        embeddingDimension: 8,
        generateEntityEmbeddings: true,
      });

      // Part 1: Abort during extraction of doc-2 after doc-1 committed.
      const c1 = new AbortController();
      activeAbortController = c1;
      abortOnPromptSubstring = 'Cobalt second';
      await engine.ingestDocuments(
        [
          { id: 'doc-1', content: 'Aurora original.' },
          { id: 'doc-2', content: 'Cobalt second.' },
        ],
        { signal: c1.signal },
      );

      // doc-1's committed entity must be pending and immediately repaired on localSearch.
      abortOnPromptSubstring = null;
      const searchAfterCancel = await engine.localSearch('Aurora Project', { minRelevance: 0.1, topK: 5 });
      expect(searchAfterCancel.entities.some((e) => e.name === 'Aurora Project')).toBe(true);

      // Part 2: Abort during replacement extraction of doc-1; original Aurora Project must remain intact.
      const c2 = new AbortController();
      activeAbortController = c2;
      abortOnPromptSubstring = 'Replacement text';
      await engine.ingestDocuments([{ id: 'doc-1', content: 'Replacement text.' }], { signal: c2.signal });

      abortOnPromptSubstring = null;
      const entitiesAfterAbortedReplace = await engine.getEntities();
      expect(entitiesAfterAbortedReplace.some((e) => e.name === 'Aurora Project')).toBe(true);
      expect(entitiesAfterAbortedReplace.some((e) => e.name === 'Vulcan System')).toBe(false);
    } finally {
      await engine.shutdown();
      await vectorStore.shutdown();
    }
  });

  it('restores SQL-persisted entity vectors into a fresh empty vector store on restart without re-embedding', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'graphrag-sql-restore-'));
    const dbPath = path.join(dir, 'brain.sqlite');
    try {
      const brain1 = await Brain.openSqlite(dbPath, { brainId: 'graphrag-restore' });
      const vs1 = new InMemoryVectorStore();
      await vs1.initialize({
        id: 'restore-vs1',
        type: 'in_memory',
        similarityMetric: 'cosine',
        defaultEmbeddingDimension: 8,
      });
      const engine1 = new GraphRAGEngine({
        vectorStore: vs1,
        embeddingManager: makeKeywordEmbedder(),
        persistenceAdapter: brain1,
      });
      await engine1.initialize({
        engineId: 'restore-test',
        tablePrefix: 'restore_gr_',
        embeddingDimension: 8,
        generateEntityEmbeddings: true,
      });
      await engine1.ingestDocuments([
        { id: 'doc-1', content: 'Aurora Project stores snapshots inside Cobalt Vault.' },
      ]);
      await engine1.shutdown();
      await vs1.shutdown();
      await brain1.close();

      // Reopen against the same SQLite database with a brand-new empty InMemoryVectorStore.
      const brain2 = await Brain.openSqlite(dbPath, { brainId: 'graphrag-restore' });
      const vs2 = new InMemoryVectorStore();
      await vs2.initialize({
        id: 'restore-vs2',
        type: 'in_memory',
        similarityMetric: 'cosine',
        defaultEmbeddingDimension: 8,
      });
      const base = makeKeywordEmbedder();
      let batchEmbedCalls = 0;
      const countingEmbedder: IEmbeddingManager = {
        ...base,
        generateEmbeddings: async (req) => {
          if (Array.isArray(req.texts)) batchEmbedCalls += 1;
          return base.generateEmbeddings(req);
        },
      } as IEmbeddingManager;
      const engine2 = new GraphRAGEngine({
        vectorStore: vs2,
        embeddingManager: countingEmbedder,
        persistenceAdapter: brain2,
      });
      try {
        await engine2.initialize({
          engineId: 'restore-test',
          tablePrefix: 'restore_gr_',
          embeddingDimension: 8,
          generateEntityEmbeddings: true,
        });

        // Restored entities are immediately searchable on the fresh vector store with 0 entity re-embeddings.
        const search = await engine2.localSearch('Cobalt Vault', { minRelevance: 0.1, topK: 5 });
        expect(search.entities.some((e) => e.name === 'Cobalt Vault')).toBe(true);
        expect(batchEmbedCalls).toBe(0);
      } finally {
        await engine2.shutdown();
        await vs2.shutdown();
        await brain2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('re-detects communities after restart when shutdown interrupts a pending community rebuild', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'graphrag-interrupted-detect-'));
    const dbPath = path.join(dir, 'brain.sqlite');
    const engineConfig = {
      engineId: 'interrupted-detect-test',
      tablePrefix: 'interrupted_gr_',
      embeddingDimension: 8,
      generateEntityEmbeddings: true,
    };
    try {
      const brain1 = await Brain.openSqlite(dbPath, { brainId: 'graphrag-interrupted-detect' });
      const vs1 = new InMemoryVectorStore();
      let engine1: GraphRAGEngine | undefined;
      try {
        await vs1.initialize({
          id: 'interrupted-detect-vs1',
          type: 'in_memory',
          similarityMetric: 'cosine',
          defaultEmbeddingDimension: 8,
        });
        const llmProvider = {
          generateText: async (prompt: string) => {
            if (prompt.startsWith('Extract all entities') && prompt.includes('First topology document')) {
              return JSON.stringify({
                entities: [
                  { name: 'Aurora Project', type: 'concept', description: 'Snapshot service' },
                  { name: 'Cobalt Vault', type: 'concept', description: 'Snapshot storage' },
                ],
                relationships: [
                  { source: 'Aurora Project', target: 'Cobalt Vault', type: 'uses', description: 'stores snapshots' },
                ],
              });
            }
            if (prompt.startsWith('Extract all entities') && prompt.includes('Second topology document')) {
              return JSON.stringify({
                entities: [
                  { name: 'Zephyr Relay', type: 'concept', description: 'Message relay' },
                  { name: 'Vulcan Engine', type: 'concept', description: 'Job runner' },
                ],
                relationships: [
                  { source: 'Zephyr Relay', target: 'Vulcan Engine', type: 'uses', description: 'dispatches jobs' },
                ],
              });
            }
            return 'Community summary.';
          },
        };
        const base = makeKeywordEmbedder();
        let abortOnText: string | null = null;
        let activeAbortController: AbortController | null = null;
        const abortingEmbedder: IEmbeddingManager = {
          ...base,
          generateEmbeddings: async (req) => {
            const texts = Array.isArray(req.texts) ? req.texts : [req.texts];
            const needle = abortOnText;
            if (needle && texts.some((t) => t.includes(needle))) {
              activeAbortController?.abort();
            }
            return base.generateEmbeddings(req);
          },
        } as IEmbeddingManager;
        engine1 = new GraphRAGEngine({
          vectorStore: vs1,
          embeddingManager: abortingEmbedder,
          llmProvider,
          persistenceAdapter: brain1,
        });
        await engine1.initialize(engineConfig);

        // Completed first ingest: communities exist and are persisted.
        await engine1.ingestDocuments([{ id: 'doc-1', content: 'First topology document.' }]);
        const initialCommunityIds = (await engine1.getCommunities()).map((c) => c.id).sort();
        expect(initialCommunityIds.length).toBeGreaterThan(0);

        // Second ingest commits new topology, then aborts before community detection runs.
        const controller = new AbortController();
        activeAbortController = controller;
        abortOnText = 'Zephyr Relay';
        await engine1.ingestDocuments(
          [{ id: 'doc-2', content: 'Second topology document.' }],
          { signal: controller.signal },
        );
        abortOnText = null;

        // Start the pending rebuild and shut down while it waits on its first await. The
        // interrupted rebuild must not publish: the read still sees the initial communities.
        const pendingRead = engine1.getCommunities();
        await engine1.shutdown();
        const readDuringShutdown = await pendingRead;
        expect(readDuringShutdown.map((c) => c.id).sort()).toEqual(initialCommunityIds);
      } finally {
        try {
          await engine1?.shutdown();
          await vs1.shutdown();
        } finally {
          await brain1.close();
        }
      }

      // Restart from the same SQLite state: the unfinished rebuild must run again.
      const brain2 = await Brain.openSqlite(dbPath, { brainId: 'graphrag-interrupted-detect' });
      const engine2 = new GraphRAGEngine({ persistenceAdapter: brain2 });
      let restoredCommunityIds: string[] = [];
      try {
        await engine2.initialize(engineConfig);
        const zephyr = (await engine2.getEntities()).find((e) => e.name === 'Zephyr Relay');
        expect(zephyr).toBeDefined();
        const restored = await engine2.getCommunities();
        expect(restored.length).toBeGreaterThan(0);
        expect(restored.some((c) => c.entityIds.includes(zephyr!.id))).toBe(true);
        restoredCommunityIds = restored.map((c) => c.id).sort();
      } finally {
        await engine2.shutdown();
        await brain2.close();
      }

      // A completed snapshot keeps its communities on the next restart without re-detection.
      const brain3 = await Brain.openSqlite(dbPath, { brainId: 'graphrag-interrupted-detect' });
      const engine3 = new GraphRAGEngine({ persistenceAdapter: brain3 });
      try {
        await engine3.initialize(engineConfig);
        const reloaded = await engine3.getCommunities();
        expect(reloaded.map((c) => c.id).sort()).toEqual(restoredCommunityIds);
      } finally {
        await engine3.shutdown();
        await brain3.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('recomputes surviving entities and invalidates summaries synchronously before removeDocuments yields', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'graphrag-sync-remove-'));
    const dbPath = path.join(dir, 'brain.sqlite');
    const engineConfig = {
      engineId: 'graphrag-sync-remove',
      tablePrefix: 'sync_remove_gr_',
      embeddingDimension: 8,
      generateEntityEmbeddings: true,
      maxCommunityLevels: 2,
      minCommunitySize: 1,
    };

    try {
      const brain1 = await Brain.openSqlite(dbPath, { brainId: 'graphrag-sync-remove' });
      const vs1 = new InMemoryVectorStore();
      await vs1.initialize({
        id: 'sync-remove-vs',
        type: 'in_memory',
        similarityMetric: 'cosine',
        defaultEmbeddingDimension: 8,
      });
      let engine1: GraphRAGEngine | undefined;
      try {
        const llmProvider = {
          generateText: async (prompt: string) => {
            if (prompt.startsWith('Extract all entities') && prompt.includes('Secret alpha')) {
              return JSON.stringify({
                entities: [
                  { name: 'Shared Core', type: 'concept', description: 'Secret alpha detail' },
                  { name: 'Partner Node', type: 'concept', description: 'Connected partner' },
                ],
                relationships: [
                  { source: 'Shared Core', target: 'Partner Node', type: 'uses', description: 'links to' },
                ],
              });
            }
            if (prompt.startsWith('Extract all entities') && prompt.includes('Public beta')) {
              return JSON.stringify({
                entities: [
                  { name: 'Shared Core', type: 'concept', description: 'Public beta detail' },
                  { name: 'Partner Node', type: 'concept', description: 'Connected partner' },
                ],
                relationships: [
                  { source: 'Shared Core', target: 'Partner Node', type: 'uses', description: 'links to' },
                ],
              });
            }
            if (prompt.startsWith('Extract all entities') && prompt.includes('Third gamma')) {
              return JSON.stringify({
                entities: [
                  { name: 'Third Node', type: 'concept', description: 'Standalone third node' },
                ],
                relationships: [],
              });
            }
            return prompt.includes('Secret alpha detail')
              ? 'Summary mentioning Secret alpha detail.'
              : 'Summary without removed detail.';
          },
        };
        engine1 = new GraphRAGEngine({
          vectorStore: vs1,
          embeddingManager: makeKeywordEmbedder(),
          llmProvider,
          persistenceAdapter: brain1,
        });
        await engine1.initialize(engineConfig);
        await engine1.ingestDocuments([
          { id: 'doc-a', content: 'Secret alpha document.' },
          { id: 'doc-b', content: 'Public beta document.' },
          { id: 'doc-c', content: 'Third gamma document.' },
        ]);

        // Clear doc-c's in-memory contributions so removeDocuments(['doc-a', 'doc-c']) awaits SQL hydration for doc-c.
        (engine1 as any).documentEntityContributions.delete('doc-c');
        (engine1 as any).documentRelationshipContributions.delete('doc-c');

        const origAll = brain1.all.bind(brain1);
        let releaseHydrate!: () => void;
        const hydrateBlocked = new Promise<void>((resolve) => {
          releaseHydrate = resolve;
        });
        let hitDocCHydrate!: () => void;
        const docCHydrating = new Promise<void>((resolve) => {
          hitDocCHydrate = resolve;
        });
        brain1.all = (async (sql: string, params?: any[]) => {
          if (sql.includes('document_entities') && params?.[0] === 'doc-c') {
            hitDocCHydrate();
            await hydrateBlocked;
          }
          return origAll(sql, params);
        }) as typeof brain1.all;

        const removalPromise = engine1.removeDocuments(['doc-a', 'doc-c']);
        await docCHydrating;

        // Shut down while doc-c is awaiting hydration; doc-a was already committed synchronously.
        const shutdownPromise = engine1.shutdown();
        releaseHydrate();
        await Promise.all([removalPromise, shutdownPromise]);
      } finally {
        await vs1.shutdown();
        await brain1.close();
      }

      // Reload from SQLite: Shared Core must have dropped doc-a's description and embedding,
      // and the saved community summary must not retain doc-a's text.
      const brain2 = await Brain.openSqlite(dbPath, { brainId: 'graphrag-sync-remove' });
      const engine2 = new GraphRAGEngine({ persistenceAdapter: brain2 });
      try {
        await engine2.initialize(engineConfig);
        const shared = (await engine2.getEntities()).find((e) => e.name === 'Shared Core');
        expect(shared).toBeDefined();
        expect(shared!.sourceDocumentIds).toEqual(['doc-b']);
        expect(shared!.description).not.toContain('Secret alpha');
        expect(shared!.description).toContain('Public beta');
        expect(shared!.embedding).toBeUndefined();
        const communities = await engine2.getCommunities();
        for (const c of communities) {
          expect(c.summary).not.toContain('Secret alpha');
        }
      } finally {
        await engine2.shutdown();
        await brain2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('globalSearch omits retained community summaries when a concurrent removal marks communitiesDirty', async () => {
    const vs = new InMemoryVectorStore();
    await vs.initialize({
      id: 'global-dirty-vs',
      type: 'in_memory',
      similarityMetric: 'cosine',
      defaultEmbeddingDimension: 8,
    });
    const baseEmbedder = makeKeywordEmbedder();
    let pauseQueryEmbed = false;
    let releaseQueryEmbed!: () => void;
    const queryEmbedBlocked = new Promise<void>((resolve) => {
      releaseQueryEmbed = resolve;
    });
    let hitQueryEmbed!: () => void;
    const queryEmbedReached = new Promise<void>((resolve) => {
      hitQueryEmbed = resolve;
    });
    const gatingEmbedder: IEmbeddingManager = {
      ...baseEmbedder,
      generateEmbeddings: async (req) => {
        if (pauseQueryEmbed) {
          pauseQueryEmbed = false;
          hitQueryEmbed();
          await queryEmbedBlocked;
        }
        return baseEmbedder.generateEmbeddings(req);
      },
    } as IEmbeddingManager;

    const llmProvider = {
      generateText: async (prompt: string) => {
        if (prompt.startsWith('Extract all entities') && prompt.includes('Alpha')) {
          return JSON.stringify({
            entities: [
              { name: 'Alpha Vault', type: 'concept', description: 'Secret vault' },
              { name: 'Beta Key', type: 'concept', description: 'Vault key' },
            ],
            relationships: [
              { source: 'Alpha Vault', target: 'Beta Key', type: 'uses', description: 'unlocks' },
            ],
          });
        }
        if (prompt.startsWith('Extract all entities') && prompt.includes('Gamma')) {
          return JSON.stringify({
            entities: [{ name: 'Gamma Note', type: 'concept', description: 'Independent note' }],
            relationships: [],
          });
        }
        return 'Community summary containing Alpha Vault secret.';
      },
    };

    const engine = new GraphRAGEngine({
      vectorStore: vs,
      embeddingManager: gatingEmbedder,
      llmProvider,
    });
    try {
      await engine.initialize({
        engineId: 'global-dirty',
        embeddingDimension: 8,
        generateEntityEmbeddings: true,
        maxCommunityLevels: 2,
        minCommunitySize: 1,
      });
      await engine.ingestDocuments([
        { id: 'doc-1', content: 'Alpha vault with beta key.' },
        { id: 'doc-2', content: 'Gamma note.' },
      ]);

      pauseQueryEmbed = true;
      const searchPromise = engine.globalSearch('Alpha Vault secret');
      await queryEmbedReached;

      // Remove doc-1 concurrently (changing topology -> sets communitiesDirty = true), aborting
      // during vector cleanup so communitiesDirty stays true when globalSearch resumes.
      const abortRemoval = new AbortController();
      const origDelete = vs.delete.bind(vs);
      vs.delete = (async (...args: Parameters<typeof vs.delete>) => {
        abortRemoval.abort();
        return origDelete(...args);
      }) as typeof vs.delete;
      await engine.removeDocuments(['doc-1'], { signal: abortRemoval.signal });
      vs.delete = origDelete;
      expect((engine as any).communitiesDirty).toBe(true);

      releaseQueryEmbed();
      const result = await searchPromise;
      expect(result.communitySummaries).toEqual([]);
    } finally {
      await engine.shutdown();
      await vs.shutdown();
    }
  });

  it.each(['better-sqlite3', 'sqljs'] as const)('saves inside an open %s transaction', async kind => {
    const brain = await Brain.openSqlite(':memory:', { priority: [kind] });
    const engine = new GraphRAGEngine({ persistenceAdapter: brain });
    const transaction = vi.spyOn(brain, 'transaction');
    try {
      expect(brain.adapter.kind).toBe(kind);
      await engine.initialize({ engineId: 'nested', tablePrefix: 'nested_gr_', generateEntityEmbeddings: false });
      // Make a second document with the same entities fail partway through the rewrite.
      await brain.run('CREATE UNIQUE INDEX nested_name ON nested_gr_document_entities (entity_name)');
      const doc = { id: 'first', content: 'Aurora Project uses Cobalt Vault.' };
      await brain.transaction(async () => {
        await engine.ingestDocuments([doc]);
        await expect(engine.ingestDocuments([{ ...doc, id: 'second' }])).rejects.toThrow(/unique/i);
      });
      expect(transaction).toHaveBeenCalledTimes(1);
      expect(await brain.all('SELECT document_id FROM nested_gr_ingested_documents')).toEqual([{ document_id: 'first' }]);
      expect(await brain.all('SELECT * FROM nested_gr_document_entities')).toHaveLength(2);
      expect(await brain.all('SELECT * FROM nested_gr_document_relationships')).toHaveLength(1);
      await engine.clear();
      expect(transaction).toHaveBeenCalledTimes(kind === 'sqljs' ? 1 : 2);
    } finally {
      transaction.mockRestore();
      await engine.shutdown();
      await brain.close();
    }
  });

  it.each(['better-sqlite3', 'sqljs'] as const)('saves inside a %s transaction while an older save waits for it', async kind => {
    const dir = mkdtempSync(path.join(tmpdir(), 'graphrag-wait-'));
    const dbPath = path.join(dir, 'brain.sqlite');
    const first = { id: 'first', content: 'Aurora Project uses Cobalt Vault.' };
    const second = { id: 'second', content: 'Zephyr Relay uses Vulcan Engine.' };
    const listed = 'SELECT document_id FROM wait_gr_ingested_documents ORDER BY document_id';
    const both = [{ document_id: first.id }, { document_id: second.id }];
    try {
      const brain = await Brain.openSqlite(dbPath, { priority: [kind] });
      const engine = new GraphRAGEngine({ persistenceAdapter: brain });
      try {
        expect(brain.adapter.kind).toBe(kind);
        await engine.initialize({ engineId: 'wait', tablePrefix: 'wait_gr_', generateEntityEmbeddings: false });
        let startOutside!: () => void;
        const opened = new Promise<void>(resolve => { startOutside = resolve; });
        const outside = opened.then(() => engine.ingestDocuments([first]));
        const inside = brain.transaction(async trx => {
          const attempt = kind === 'sqljs' ? vi.spyOn(brain, 'exec') : vi.spyOn(brain, 'transaction');
          try {
            startOutside();
            await vi.waitFor(() => expect(attempt).toHaveBeenCalledOnce());
            await engine.ingestDocuments([second]);
            expect(await trx.all(listed)).toEqual(both);
          } finally {
            attempt.mockRestore();
          }
        });
        await Promise.all([inside, outside]);
        expect(await brain.all(listed)).toEqual([{ document_id: first.id }]);
        // An identical ingest must save the newer graph without another change or a forced shutdown.
        await engine.ingestDocuments([second]);
      } finally {
        await brain.close();
      }
      const reopened = await Brain.openSqlite(dbPath, { priority: [kind] });
      try {
        expect(await reopened.all(listed)).toEqual(both);
        expect(await reopened.all('SELECT * FROM wait_gr_relationships')).toHaveLength(2);
      } finally {
        await reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(['better-sqlite3', 'sqljs'] as const)('saves identical text again after the caller rolls back on %s', async kind => {
    const brain = await Brain.openSqlite(':memory:', { priority: [kind] });
    const engine = new GraphRAGEngine({ persistenceAdapter: brain });
    const doc = { id: 'first', content: 'Aurora Project uses Cobalt Vault.' };
    const listed = 'SELECT document_id FROM rollback_gr_ingested_documents';
    try {
      await engine.initialize({ engineId: 'rollback', tablePrefix: 'rollback_gr_', generateEntityEmbeddings: false });
      await expect(brain.transaction(async trx => {
        await engine.ingestDocuments([doc]);
        expect(await trx.all(listed)).toEqual([{ document_id: doc.id }]);
        throw new Error('roll back the caller');
      })).rejects.toThrow('roll back the caller');
      expect(await brain.all(listed)).toEqual([]);
      expect((await engine.ingestDocuments([doc])).entitiesExtracted).toBe(0);
      expect(await brain.all(listed)).toEqual([{ document_id: doc.id }]);
      expect(await brain.all('SELECT * FROM rollback_gr_document_relationships')).toHaveLength(1);

      await expect(brain.transaction(async trx => {
        await engine.clear();
        expect(await trx.all(listed)).toEqual([]);
        throw new Error('roll back the clear');
      })).rejects.toThrow('roll back the clear');
      expect(await brain.all(listed)).toEqual([{ document_id: doc.id }]);
      await engine.ingestDocuments([]);
      expect(await brain.all(listed)).toEqual([]);
    } finally {
      await engine.shutdown();
      await brain.close();
    }
  });

  it('saves the listed document with its rows when removal starts during the first delete', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'graphrag-overlap-'));
    const dbPath = path.join(dir, 'brain.sqlite');
    const config = { engineId: 'overlap', tablePrefix: 'overlap_gr_', generateEntityEmbeddings: false };
    const doc = { id: 'first', content: 'Aurora Project uses Cobalt Vault.' };
    try {
      const brain = await Brain.openSqlite(dbPath);
      try {
        let startRemoval!: () => void;
        const deleting = new Promise<void>(resolve => { startRemoval = resolve; });
        let saving = false;
        const persistenceAdapter = watchGraphPersistence(brain, async sql => {
          if (!sql.includes('DELETE FROM overlap_gr_ingested_documents')) return;
          if (saving) throw new Error('stopped after first save');
          saving = true;
          startRemoval();
          // Removal changes the graph before queuing its own save behind this one.
          await vi.waitFor(async () => expect((await engine.getStats()).documentsIngested).toBe(0));
        });
        const engine = new GraphRAGEngine({ persistenceAdapter });
        await engine.initialize(config);
        // Start the other caller outside the transaction that signals the first delete.
        const removal = deleting.then(() => engine.removeDocuments([doc.id]));
        await engine.ingestDocuments([doc]);
        await expect(removal).rejects.toThrow('stopped after first save');
        await expect(engine.shutdown()).rejects.toThrow('stopped after first save');
      } finally {
        await brain.close();
      }

      const reopened = await Brain.openSqlite(dbPath);
      const restored = new GraphRAGEngine({ persistenceAdapter: reopened });
      try {
        await restored.initialize(config);
        expect(await reopened.all('SELECT document_id FROM overlap_gr_ingested_documents')).toEqual([{ document_id: doc.id }]);
        expect(await restored.getStats()).toMatchObject({ totalEntities: 2, totalRelationships: 1 });
        expect((await restored.removeDocuments([doc.id])).documentsRemoved).toBe(1);
        expect(await restored.getStats()).toMatchObject({ totalEntities: 0, totalRelationships: 0 });
      } finally {
        await restored.shutdown();
        await reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('replaces or removes unlisted contributions after a stop just before the document list', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'graphrag-unlisted-'));
    const dbPath = path.join(dir, 'brain.sqlite');
    const config = { engineId: 'unlisted', tablePrefix: 'unlisted_gr_', generateEntityEmbeddings: false };
    const doc = { id: 'first', content: 'Aurora Project uses Cobalt Vault.' };
    try {
      const brain = await Brain.openSqlite(dbPath);
      try {
        const persistenceAdapter = watchGraphPersistence(brain, sql => {
          if (sql.includes('INSERT INTO unlisted_gr_ingested_documents')) throw new Error('stopped before list');
        }, false);
        const engine = new GraphRAGEngine({ persistenceAdapter });
        await engine.initialize(config);
        await expect(engine.ingestDocuments([doc, { ...doc, id: 'second' }])).rejects.toThrow('stopped before list');
      } finally {
        await brain.close();
      }

      const reopened = await Brain.openSqlite(dbPath);
      const restored = new GraphRAGEngine({ persistenceAdapter: reopened });
      try {
        await restored.initialize(config);
        expect(await reopened.all('SELECT * FROM unlisted_gr_ingested_documents')).toHaveLength(0);
        expect((await restored.getStats()).documentsIngested).toBe(2);
        expect((await restored.removeDocuments(['second'])).documentsRemoved).toBe(1);
        expect((await restored.ingestDocuments([doc])).entitiesExtracted).toBe(2);
        const entities = await restored.getEntities();
        expect(entities.map(entity => entity.frequency)).toEqual([1, 1]);
        expect(await restored.getRelationships(entities[0].id)).toMatchObject([{ weight: 1 }]);
        expect((await restored.removeDocuments([doc.id])).documentsRemoved).toBe(1);
        expect(await restored.getStats()).toMatchObject({ totalEntities: 0, totalRelationships: 0, documentsIngested: 0 });
      } finally {
        await restored.shutdown();
        await reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('warns once when a save stops between two documents in the contribution tables', async () => {
    const brain = await Brain.openSqlite(':memory:');
    const config = { engineId: 'partial', tablePrefix: 'partial_gr_', generateEntityEmbeddings: false };
    let rows = 0;
    const persistenceAdapter = watchGraphPersistence(brain, sql => {
      if (sql.includes('INSERT INTO partial_gr_document_entities') && ++rows === 3) {
        throw new Error('stopped after first document');
      }
    }, false);
    const engine = new GraphRAGEngine({ persistenceAdapter });
    const restored = new GraphRAGEngine({ persistenceAdapter: brain });
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await engine.initialize(config);
      await expect(engine.ingestDocuments([
        { id: 'first', content: 'Aurora Project uses Cobalt Vault.' },
        { id: 'second', content: 'Zephyr Relay uses Vulcan Engine.' },
      ])).rejects.toThrow('stopped after first document');
      expect(await brain.all('SELECT DISTINCT document_id FROM partial_gr_document_entities')).toEqual([{ document_id: 'first' }]);
      await restored.initialize(config);
      expect(await restored.getStats()).toMatchObject({ documentsIngested: 1, totalRelationships: 2 });
      expect(warning.mock.calls.filter(([message]) => String(message).includes('graph is partial'))).toEqual([
        ['The saved graph is partial. Call clear() and send the documents again to rebuild it.'],
      ]);
    } finally {
      warning.mockRestore();
      await brain.close();
    }
  });

  it.each([true, false])('recovers after an interrupted save with transactions %s', async transactional => {
    const dir = mkdtempSync(path.join(tmpdir(), 'graphrag-stop-'));
    const dbPath = path.join(dir, 'brain.sqlite');
    const config = { engineId: 'stop', tablePrefix: 'stop_gr_', generateEntityEmbeddings: false };
    const first = { id: 'first', content: 'Aurora Project uses Cobalt Vault.' };
    const second = { id: 'second', content: 'Zephyr Relay uses Vulcan Engine.' };
    try {
      const brain = await Brain.openSqlite(dbPath);
      try {
        let inserts = 0;
        let interrupt = false;
        const persistenceAdapter = watchGraphPersistence(brain, sql => {
          if (!interrupt) return;
          if (/^\s*INSERT INTO/i.test(sql)) inserts++;
          if (inserts >= 3) throw new Error('write interrupted');
        }, transactional);
        const engine = new GraphRAGEngine({ persistenceAdapter });
        await engine.initialize(config);
        await engine.ingestDocuments([first]);
        interrupt = true;
        await expect(engine.ingestDocuments([second])).rejects.toThrow('write interrupted');
        await expect(engine.shutdown()).rejects.toThrow('write interrupted');
      } finally {
        await brain.close();
      }

      const reopened = await Brain.openSqlite(dbPath);
      const restored = new GraphRAGEngine({ persistenceAdapter: reopened });
      const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        await restored.initialize(config);
        const partial = warning.mock.calls.filter(([message]) => /graph is partial.*clear\(\).*again/.test(String(message)));
        expect(partial).toHaveLength(transactional ? 0 : 1);
        const listed = await reopened.all<{ document_id: string }>('SELECT document_id FROM stop_gr_ingested_documents');
        expect(listed).toEqual(transactional ? [{ document_id: first.id }] : []);
        if (transactional) {
          expect((await restored.getEntities()).map(e => e.name).sort()).toEqual(['Aurora Project', 'Cobalt Vault']);
          expect((await restored.getStats()).totalRelationships).toBe(1);
        }
        const result = await restored.ingestDocuments([second]);
        expect(result.entitiesExtracted).toBe(2);
        expect((await restored.getEntities()).map(e => e.name)).toEqual(
          expect.arrayContaining(['Zephyr Relay', 'Vulcan Engine']),
        );
      } finally {
        warning.mockRestore();
        await restored.shutdown();
        await reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps persistenceDirty set when a save fails mid-rewrite and skips redundant queued incremental saves', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'graphrag-persist-retry-'));
    const dbPath = path.join(dir, 'brain.sqlite');
    const engineConfig = {
      engineId: 'graphrag-persist-retry',
      tablePrefix: 'persist_retry_gr_',
      generateEntityEmbeddings: false,
      maxCommunityLevels: 2,
      minCommunitySize: 1,
    };

    try {
      const brain1 = await Brain.openSqlite(dbPath, { brainId: 'graphrag-persist-retry' });
      let beforeWrite: ((sql: string) => void) | undefined;
      const engine1 = new GraphRAGEngine({
        persistenceAdapter: watchGraphPersistence(brain1, sql => beforeWrite?.(sql)),
      });
      try {
        await engine1.initialize(engineConfig);
        await engine1.ingestDocuments([
          { id: 'doc-1', content: 'Ada Lovelace designed the Analytical Engine.' },
        ]);

        // Inject a failure on the first INSERT during a forced save after DELETE runs.
        let failNextInsert = true;
        beforeWrite = sql => {
          if (failNextInsert && sql.includes('INSERT INTO') && sql.includes('entities')) {
            failNextInsert = false;
            throw new Error('simulated mid-rewrite insert failure');
          }
        };

        await expect((engine1 as any).persistAll({ force: true })).rejects.toThrow(
          'simulated mid-rewrite insert failure',
        );
        expect((engine1 as any).persistenceDirty).toBe(true);

        // Next identical ingest must retry persistence (because persistenceDirty stayed true),
        // and an incremental save queued while that save is in flight must skip a redundant rewrite.
        let deleteCount = 0;
        let queueSave!: () => void;
        const deleting = new Promise<void>(resolve => { queueSave = resolve; });
        const queuedSave = deleting.then(() => (engine1 as any).persistAll());
        beforeWrite = sql => {
          if (sql.includes('DELETE FROM persist_retry_gr_ingested_documents')) {
            deleteCount += 1;
            if (deleteCount === 1) queueSave();
          }
        };

        await engine1.ingestDocuments([
          { id: 'doc-1', content: 'Ada Lovelace designed the Analytical Engine.' },
        ]);
        await queuedSave;
        expect(deleteCount).toBe(1);
        expect((engine1 as any).persistenceDirty).toBe(false);
      } finally {
        await engine1.shutdown();
        await brain1.close();
      }

      // Restart and verify the repaired snapshot contains the persisted entity.
      const brain2 = await Brain.openSqlite(dbPath, { brainId: 'graphrag-persist-retry' });
      const engine2 = new GraphRAGEngine({ persistenceAdapter: brain2 });
      try {
        await engine2.initialize(engineConfig);
        const entities = await engine2.getEntities();
        expect(entities.length).toBeGreaterThan(0);
      } finally {
        await engine2.shutdown();
        await brain2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('deduplicates repeated/variant entity labels and batches Layer 1 ingest into one upsertEntityGraphBatch call', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'stacked-layer1-batch-'));
    const dbPath = path.join(dir, 'brain.sqlite');
    try {
      const brain = await Brain.openSqlite(dbPath, { brainId: 'layer1-batch' });
      const kg = new SqlKnowledgeGraph(brain);
      await kg.initialize();
      const vs = new InMemoryVectorStore();
      await vs.initialize({ id: 'batch-vs', type: 'in_memory', similarityMetric: 'cosine', defaultEmbeddingDimension: 8 });
      const wm = new InMemoryWorkingMemory();
      await wm.initialize('batch-wm');
      const mgr = new CognitiveMemoryManager();
      await mgr.initialize({
        workingMemory: wm,
        knowledgeGraph: kg,
        vectorStore: vs,
        embeddingManager: makeKeywordEmbedder(),
        agentId: PERSONA.id,
        traits: {},
        moodProvider: () => ({ ...NEUTRAL }),
        featureDetectionStrategy: 'keyword',
        brain,
        enableGraphActivation: true,
        consolidation: { enabled: false },
      });

      const batchSpy = vi.spyOn(kg, 'upsertEntityGraphBatch');
      const entitySpy = vi.spyOn(kg, 'upsertEntity');
      const relationSpy = vi.spyOn(kg, 'upsertRelation');
      const txSpy = vi.spyOn(brain, 'transaction');

      try {
        const trace = await mgr.encode(
          'Aurora Project links to Zephyr Engine and Cobalt Vault.',
          NEUTRAL,
          'neutral',
          {
            scope: 'user',
            scopeId: 'batch-u1',
            type: 'semantic',
            // 7 raw labels collapsing to 3 unique non-empty slugs:
            // aurora-project, zephyr-engine, cobalt-vault.
            entities: [
              'Aurora Project',
              'aurora project',
              'Aurora, Project!',
              'Zephyr Engine',
              'Zephyr  Engine',
              'Cobalt Vault',
              '!!!',
            ],
          },
        );

        expect(batchSpy).toHaveBeenCalledTimes(1);
        // Concept entities must be routed exclusively through upsertEntityGraphBatch
        // (KnowledgeGraphMemoryGraph.addNode still upserts one type:'memory' trace node).
        const conceptEntityCalls = entitySpy.mock.calls.filter(([e]) => e.type !== 'memory');
        expect(conceptEntityCalls).toHaveLength(0);
        expect(relationSpy).not.toHaveBeenCalled();
        expect(txSpy).toHaveBeenCalledTimes(1);

        const [batchedEntities, batchedRelations] = batchSpy.mock.calls[0];
        expect(batchedEntities.map((e) => ({ id: e.id, label: e.label }))).toEqual([
          { id: 'aurora-project', label: 'Aurora Project' },
          { id: 'zephyr-engine', label: 'Zephyr Engine' },
          { id: 'cobalt-vault', label: 'Cobalt Vault' },
        ]);
        expect(batchedRelations).toHaveLength(3);
        expect(batchedRelations.every((r) => r.sourceId !== r.targetId)).toBe(true);
        expect(new Set(batchedRelations.map((r) => r.id)).size).toBe(3);

        const auroraRels = await kg.getRelations('aurora-project', { direction: 'both', types: ['related_to'] });
        expect(auroraRels).toHaveLength(2);
        expect(auroraRels.every((r) => r.sourceId !== r.targetId)).toBe(true);
        expect(auroraRels.every((r) => r.properties?.traceId === trace.id)).toBe(true);
      } finally {
        batchSpy.mockRestore();
        entitySpy.mockRestore();
        relationSpy.mockRestore();
        txSpy.mockRestore();
        await mgr.shutdown();
        await vs.shutdown();
        await brain.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('falls back to deduplicated per-item upserts when a custom IKnowledgeGraph omits upsertEntityGraphBatch', async () => {
    const backing = new KnowledgeGraph();
    await backing.initialize();
    const upsertEntity = vi.fn(backing.upsertEntity.bind(backing));
    const upsertRelation = vi.fn(backing.upsertRelation.bind(backing));

    const legacyKg: IKnowledgeGraph = {
      initialize: backing.initialize.bind(backing),
      upsertEntity,
      getEntity: backing.getEntity.bind(backing),
      queryEntities: backing.queryEntities.bind(backing),
      deleteEntity: backing.deleteEntity.bind(backing),
      upsertRelation,
      getRelations: backing.getRelations.bind(backing),
      deleteRelation: backing.deleteRelation.bind(backing),
      recordMemory: backing.recordMemory.bind(backing),
      getMemory: backing.getMemory.bind(backing),
      queryMemories: backing.queryMemories.bind(backing),
      recallMemories: backing.recallMemories.bind(backing),
      deleteMemories: backing.deleteMemories.bind(backing),
      traverse: backing.traverse.bind(backing),
      findPath: backing.findPath.bind(backing),
      getNeighborhood: backing.getNeighborhood.bind(backing),
      semanticSearch: backing.semanticSearch.bind(backing),
      extractFromText: backing.extractFromText.bind(backing),
      mergeEntities: backing.mergeEntities.bind(backing),
      decayMemories: backing.decayMemories.bind(backing),
      getStats: backing.getStats.bind(backing),
      clear: backing.clear.bind(backing),
    };

    const vs = new InMemoryVectorStore();
    await vs.initialize({ id: 'fallback-vs', type: 'in_memory', similarityMetric: 'cosine', defaultEmbeddingDimension: 8 });
    const wm = new InMemoryWorkingMemory();
    await wm.initialize('fallback-wm');
    const mgr = new CognitiveMemoryManager();
    await mgr.initialize({
      workingMemory: wm,
      knowledgeGraph: legacyKg,
      vectorStore: vs,
      embeddingManager: makeKeywordEmbedder(),
      agentId: PERSONA.id,
      traits: {},
      moodProvider: () => ({ ...NEUTRAL }),
      featureDetectionStrategy: 'keyword',
      enableGraphActivation: true,
      consolidation: { enabled: false },
    });

    try {
      await mgr.encode('Aurora Project connects to Zephyr Engine.', NEUTRAL, 'neutral', {
        scope: 'user',
        scopeId: 'fb-u1',
        type: 'semantic',
        entities: ['Aurora Project', 'aurora project', 'Zephyr Engine', 'Cobalt Vault'],
      });

      // Deduplicated: 3 unique concept entities, 3 unique co_occurs pairs, zero self-loops
      // (excluding KnowledgeGraphMemoryGraph's type:'memory' trace node).
      const conceptEntityCalls = upsertEntity.mock.calls.filter(([e]) => e.type !== 'memory');
      const coOccursCalls = upsertRelation.mock.calls.filter(([r]) => r.label === 'co_occurs');
      expect(conceptEntityCalls).toHaveLength(3);
      expect(coOccursCalls).toHaveLength(3);
      for (const [rel] of coOccursCalls) {
        expect(rel.sourceId).not.toBe(rel.targetId);
      }

      const target = await mgr.encode('Zephyr Engine archives snapshots.', NEUTRAL, 'neutral', {
        scope: 'user',
        scopeId: 'fb-u1',
        type: 'semantic',
        entities: ['Zephyr Engine', 'Archive Node'],
      });

      const res = await mgr.retrieve('Aurora Project', NEUTRAL, {
        scopes: [{ scope: 'user', scopeId: 'fb-u1' }],
        topK: 5,
      });
      const hit = res.retrieved.find((t) => t.id === target.id);
      expect(hit).toBeDefined();
      expect(hit!.scoreBreakdown.graphActivationScore).toBeGreaterThan(0);
    } finally {
      await mgr.shutdown();
      await vs.shutdown();
    }
  });

  it('keeps batch-written edges idempotent across restart re-hydration and cleans them up on softDelete', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'stacked-layer1-rehydrate-'));
    const dbPath = path.join(dir, 'brain.sqlite');
    try {
      const brain1 = await Brain.openSqlite(dbPath, { brainId: 'layer1-rehydrate' });
      const kg1 = new SqlKnowledgeGraph(brain1);
      await kg1.initialize();
      const vs1 = new InMemoryVectorStore();
      await vs1.initialize({ id: 'rehyd-vs1', type: 'in_memory', similarityMetric: 'cosine', defaultEmbeddingDimension: 8 });
      const wm1 = new InMemoryWorkingMemory();
      await wm1.initialize('rehyd-wm1');
      const mgr1 = new CognitiveMemoryManager();
      await mgr1.initialize({
        workingMemory: wm1,
        knowledgeGraph: kg1,
        vectorStore: vs1,
        embeddingManager: makeKeywordEmbedder(),
        agentId: PERSONA.id,
        traits: {},
        moodProvider: () => ({ ...NEUTRAL }),
        featureDetectionStrategy: 'keyword',
        brain: brain1,
        enableGraphActivation: true,
        consolidation: { enabled: false },
      });

      const denseEntities = Array.from({ length: 12 }, (_, i) =>
        i === 0 ? 'Aurora Project' : i === 1 ? 'Zephyr Engine' : `Node ${i}`,
      );
      const t1 = await mgr1.encode('Aurora Project links Zephyr Engine with many concepts.', NEUTRAL, 'neutral', {
        scope: 'user',
        scopeId: 'rehyd-u1',
        type: 'semantic',
        entities: denseEntities,
      });
      const t2 = await mgr1.encode('Zephyr Engine archives snapshots in Cobalt Vault.', NEUTRAL, 'neutral', {
        scope: 'user',
        scopeId: 'rehyd-u1',
        type: 'semantic',
        entities: ['Zephyr Engine', 'Cobalt Vault'],
      });

      const statsBefore = await kg1.getStats();
      // 12 entities from t1 + 1 new entity (Cobalt Vault) from t2 = 13 entities;
      // 12*11/2 = 66 edges from t1 + 1 edge from t2 = 67 edges.
      expect(statsBefore.totalEntities).toBe(13);
      expect(statsBefore.totalRelations).toBe(67);

      const originalEntity = await kg1.getEntity('aurora-project');
      const [originalEdge] = (await kg1.getRelations('aurora-project', { direction: 'both', types: ['related_to'] })).filter(
        (r) => r.targetId === 'zephyr-engine' || r.sourceId === 'zephyr-engine',
      );
      expect(originalEntity).toBeDefined();
      expect(originalEdge).toBeDefined();

      await mgr1.shutdown();
      await vs1.shutdown();
      await brain1.close();

      await new Promise((resolve) => setTimeout(resolve, 15));

      // Restart and re-hydrate (re-runs batch ingestEntityGraph on both traces).
      const brain2 = await Brain.openSqlite(dbPath, { brainId: 'layer1-rehydrate' });
      const kg2 = new SqlKnowledgeGraph(brain2);
      await kg2.initialize();
      const vs2 = new InMemoryVectorStore();
      await vs2.initialize({ id: 'rehyd-vs2', type: 'in_memory', similarityMetric: 'cosine', defaultEmbeddingDimension: 8 });
      const wm2 = new InMemoryWorkingMemory();
      await wm2.initialize('rehyd-wm2');
      const mgr2 = new CognitiveMemoryManager();
      await mgr2.initialize({
        workingMemory: wm2,
        knowledgeGraph: kg2,
        vectorStore: vs2,
        embeddingManager: makeKeywordEmbedder(),
        agentId: PERSONA.id,
        traits: {},
        moodProvider: () => ({ ...NEUTRAL }),
        featureDetectionStrategy: 'keyword',
        brain: brain2,
        enableGraphActivation: true,
        consolidation: { enabled: false },
      });

      try {
        await mgr2.getStore().hydrateScope('user', 'rehyd-u1');

        const statsAfter = await kg2.getStats();
        expect(statsAfter.totalEntities).toBe(13);
        expect(statsAfter.totalRelations).toBe(67);

        const rehydratedEntity = await kg2.getEntity('aurora-project');
        const [rehydratedEdge] = (await kg2.getRelations('aurora-project', { direction: 'both', types: ['related_to'] })).filter(
          (r) => r.id === originalEdge.id,
        );
        expect(rehydratedEntity!.createdAt).toBe(originalEntity!.createdAt);
        expect(rehydratedEdge.createdAt).toBe(originalEdge.createdAt);

        const res = await mgr2.retrieve('Aurora Project', NEUTRAL, {
          scopes: [{ scope: 'user', scopeId: 'rehyd-u1' }],
          topK: 5,
        });
        const targetHit = res.retrieved.find((t) => t.id === t2.id);
        expect(targetHit).toBeDefined();
        expect(targetHit!.scoreBreakdown.graphActivationScore).toBeGreaterThan(0);

        // Soft-deleting t1 removes all 66 batch-written co_occurs edges for t1 while leaving t2's edge intact.
        // Note: retrieve() above may also record a Hebbian memory-graph edge between t1 and t2, so assert
        // specifically on `co:` co_occurs rows rather than total relations across all edge families.
        await mgr2.getStore().softDelete(t1.id);
        const remainingCoOccurs = await brain2.all<{ id: string }>(
          `SELECT id FROM ${brain2.tables.knowledge_edges} WHERE brain_id = ? AND id LIKE 'co:%'`,
          [brain2.brainId],
        );
        expect(remainingCoOccurs.map((r) => r.id)).toEqual([
          `co:user:rehyd-u1:${t2.id}:cobalt-vault:zephyr-engine`,
        ]);
        expect(await kg2.getRelations('aurora-project', { direction: 'both', types: ['related_to'] })).toHaveLength(0);
        const remaining = await kg2.getRelations('zephyr-engine', { direction: 'both', types: ['related_to'] });
        expect(remaining).toHaveLength(1);
        expect(remaining[0].properties?.traceId).toBe(t2.id);
      } finally {
        await mgr2.shutdown();
        await vs2.shutdown();
        await brain2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('completes encode() with enableGraphActivation inside an outer Brain.transaction() without deadlocking', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'stacked-layer1-nested-tx-'));
    const dbPath = path.join(dir, 'brain.sqlite');
    try {
      const brain = await Brain.openSqlite(dbPath, { brainId: 'layer1-nested-tx' });
      const kg = new SqlKnowledgeGraph(brain);
      await kg.initialize();
      const vs = new InMemoryVectorStore();
      await vs.initialize({ id: 'nested-vs', type: 'in_memory', similarityMetric: 'cosine', defaultEmbeddingDimension: 8 });
      const wm = new InMemoryWorkingMemory();
      await wm.initialize('nested-wm');
      const mgr = new CognitiveMemoryManager();
      await mgr.initialize({
        workingMemory: wm,
        knowledgeGraph: kg,
        vectorStore: vs,
        embeddingManager: makeKeywordEmbedder(),
        agentId: PERSONA.id,
        traits: {},
        moodProvider: () => ({ ...NEUTRAL }),
        featureDetectionStrategy: 'keyword',
        brain,
        enableGraphActivation: true,
        consolidation: { enabled: false },
      });

      try {
        await brain.transaction(async () => {
          await mgr.encode('Aurora Project connects with Zephyr Engine.', NEUTRAL, 'neutral', {
            scope: 'user',
            scopeId: 'tx-u1',
            type: 'semantic',
          });
        });

        const rels = await kg.getRelations('aurora-project', { direction: 'both', types: ['related_to'] });
        expect(rels).toHaveLength(1);
        expect(rels[0].label).toBe('co_occurs');
      } finally {
        await mgr.shutdown();
        await vs.shutdown();
        await brain.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('maintains secondary indexes and preserves createdAt in KnowledgeGraph.upsertEntityGraphBatch', async () => {
    const kg = new KnowledgeGraph();
    await kg.initialize();
    const now = new Date().toISOString();

    await kg.upsertEntityGraphBatch(
      [
        { id: 'e1', type: 'concept', label: 'Alpha', properties: {}, confidence: 1, source: { type: 'conversation', timestamp: now } },
        { id: 'e2', type: 'concept', label: 'Beta', properties: {}, confidence: 1, source: { type: 'conversation', timestamp: now } },
      ],
      [
        {
          id: 'co:user:u1:t1:e1:e2',
          sourceId: 'e1',
          targetId: 'e2',
          type: 'related_to',
          label: 'co_occurs',
          weight: 1,
          bidirectional: true,
          confidence: 1,
          source: { type: 'conversation', timestamp: now },
          properties: { traceId: 't1', scopeKey: 'user:u1' },
        },
      ],
    );

    const e1Before = await kg.getEntity('e1');
    const [rBefore] = await kg.getRelations('e1', { direction: 'both', types: ['related_to'] });
    expect(e1Before?.label).toBe('Alpha');
    expect(rBefore.id).toBe('co:user:u1:t1:e1:e2');

    await new Promise((resolve) => setTimeout(resolve, 15));

    await kg.upsertEntityGraphBatch(
      [{ id: 'e1', type: 'person', label: 'Alpha Renamed', properties: { v: 2 }, confidence: 0.9, source: { type: 'conversation', timestamp: new Date().toISOString() } }],
      [
        {
          id: 'co:user:u1:t1:e1:e2',
          sourceId: 'e1',
          targetId: 'e2',
          type: 'related_to',
          label: 'co_occurs',
          weight: 0.8,
          bidirectional: true,
          confidence: 0.9,
          source: { type: 'conversation', timestamp: new Date().toISOString() },
          properties: { traceId: 't1', scopeKey: 'user:u1' },
        },
      ],
    );

    const e1After = await kg.getEntity('e1');
    const [rAfter] = await kg.getRelations('e1', { direction: 'both', types: ['related_to'] });
    expect(e1After!.createdAt).toBe(e1Before!.createdAt);
    expect(e1After!.label).toBe('Alpha Renamed');
    expect(rAfter.createdAt).toBe(rBefore.createdAt);
    expect(rAfter.weight).toBe(0.8);

    // Type index moved cleanly from 'concept' to 'person'.
    expect((await kg.queryEntities({ entityTypes: ['concept'] })).map((e) => e.id)).toEqual(['e2']);
    expect((await kg.queryEntities({ entityTypes: ['person'] })).map((e) => e.id)).toEqual(['e1']);

    expect(await kg.deleteRelation('co:user:u1:t1:e1:e2')).toBe(true);
    expect(await kg.getRelations('e1')).toHaveLength(0);
  });

  it('commits KnowledgeGraph entity index updates atomically after async embedding generation', async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const slowEmbedder = {
      initialize: async () => {},
      generateEmbeddings: async (req: { texts: string | string[] }) => {
        await firstGate;
        const texts = Array.isArray(req.texts) ? req.texts : [req.texts];
        return {
          embeddings: texts.map(() => [0.5, 0.5, 0, 0]),
          modelId: 'slow-test',
          providerId: 'test',
          usage: { inputTokens: 0, totalTokens: 0 },
        };
      },
      getEmbeddingModelInfo: async () => undefined,
      getEmbeddingDimension: async () => 4,
      checkHealth: async () => ({ isHealthy: true }),
      shutdown: async () => {},
    } as unknown as IEmbeddingManager;

    const kg = new KnowledgeGraph({ embeddingManager: slowEmbedder });
    await kg.initialize();
    const now = new Date().toISOString();

    // Seed e1 under concept / owner-a (precomputed embedding avoids hitting slowEmbedder).
    await kg.upsertEntityGraphBatch(
      [
        {
          id: 'e1',
          type: 'concept',
          label: 'Alpha',
          properties: {},
          embedding: [1, 0, 0, 0],
          ownerId: 'owner-a',
          confidence: 1,
          source: { type: 'conversation', timestamp: now },
        },
      ],
      [],
    );

    // Start batch 1 changing e1 to person / owner-b without an embedding (pauses on slowEmbedder).
    const batch1 = kg.upsertEntityGraphBatch(
      [
        {
          id: 'e1',
          type: 'person',
          label: 'Alpha Person',
          properties: {},
          ownerId: 'owner-b',
          confidence: 1,
          source: { type: 'conversation', timestamp: now },
        },
      ],
      [],
    );

    // Interleave batch 2 storing e1 under location / owner-c while batch 1 awaits embedding generation.
    await kg.upsertEntityGraphBatch(
      [
        {
          id: 'e1',
          type: 'location',
          label: 'Alpha Place',
          properties: {},
          embedding: [0, 1, 0, 0],
          ownerId: 'owner-c',
          confidence: 1,
          source: { type: 'conversation', timestamp: now },
        },
      ],
      [],
    );

    releaseFirst();
    await batch1;

    const finalEntity = await kg.getEntity('e1');
    expect(finalEntity?.type).toBe('person');
    expect(finalEntity?.ownerId).toBe('owner-b');
    expect(finalEntity?.embedding).toEqual([0.5, 0.5, 0, 0]);

    // Internal type and owner secondary indexes must hold e1 ONLY under person / owner-b (zero stale C/A entries).
    const entityByType = (kg as any).entityByType as Map<string, Set<string>>;
    const entitiesByOwner = (kg as any).entitiesByOwner as Map<string, Set<string>>;
    expect(entityByType.get('person')?.has('e1')).toBe(true);
    expect(entityByType.get('location')?.has('e1')).toBe(false);
    expect(entityByType.get('concept')?.has('e1')).toBe(false);
    expect(entitiesByOwner.get('owner-b')?.has('e1')).toBe(true);
    expect(entitiesByOwner.get('owner-c')?.has('e1')).toBe(false);
    expect(entitiesByOwner.get('owner-a')?.has('e1')).toBe(false);
  });

  it('streams explicit caller-supplied entity lists above the extractor cap in bounded relation chunks', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'stacked-layer1-large-entities-'));
    const dbPath = path.join(dir, 'brain.sqlite');
    try {
      const brain = await Brain.openSqlite(dbPath, { brainId: 'layer1-large-entities' });
      const kg = new SqlKnowledgeGraph(brain);
      await kg.initialize();
      const vs = new InMemoryVectorStore();
      await vs.initialize({ id: 'large-vs', type: 'in_memory', similarityMetric: 'cosine', defaultEmbeddingDimension: 8 });
      const wm = new InMemoryWorkingMemory();
      await wm.initialize('large-wm');
      const mgr = new CognitiveMemoryManager();
      await mgr.initialize({
        workingMemory: wm,
        knowledgeGraph: kg,
        vectorStore: vs,
        embeddingManager: makeKeywordEmbedder(),
        agentId: PERSONA.id,
        traits: {},
        moodProvider: () => ({ ...NEUTRAL }),
        featureDetectionStrategy: 'keyword',
        brain,
        enableGraphActivation: true,
        consolidation: { enabled: false },
      });

      const batchSpy = vi.spyOn(kg, 'upsertEntityGraphBatch');
      try {
        // 70 explicit entities bypass HeuristicEntityExtractor's 50-entity cap and produce
        // 70 * 69 / 2 = 2,415 pairs (> 2,000 relation batch budget).
        const largeEntities = Array.from({ length: 70 }, (_, idx) => `Large Entity ${String(idx).padStart(2, '0')}`);
        await mgr.encode('Caller supplied an explicit high-fanout entity list.', NEUTRAL, 'neutral', {
          scope: 'user',
          scopeId: 'large-u1',
          type: 'semantic',
          entities: largeEntities,
        });

        // 1 entity-only flush (70 entities) + 2 bounded relation flushes (2,000 + 415).
        expect(batchSpy).toHaveBeenCalledTimes(3);
        expect(batchSpy.mock.calls[0][0]).toHaveLength(70);
        expect(batchSpy.mock.calls[0][1]).toHaveLength(0);
        expect(batchSpy.mock.calls[1][0]).toHaveLength(0);
        expect(batchSpy.mock.calls[1][1]).toHaveLength(2_000);
        expect(batchSpy.mock.calls[2][0]).toHaveLength(0);
        expect(batchSpy.mock.calls[2][1]).toHaveLength(415);

        const stats = await kg.getStats();
        expect(stats.totalEntities).toBe(70);
        expect(stats.totalRelations).toBe(2_415);
      } finally {
        batchSpy.mockRestore();
        await mgr.shutdown();
        await vs.shutdown();
        await brain.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('retries a transient relation-chunk failure and continues flushing later chunks after a persistent chunk error', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'stacked-layer1-chunk-recovery-'));
    const dbPath = path.join(dir, 'brain.sqlite');
    try {
      const brain = await Brain.openSqlite(dbPath, { brainId: 'layer1-chunk-recovery' });
      const kg = new SqlKnowledgeGraph(brain);
      await kg.initialize();
      const vs = new InMemoryVectorStore();
      await vs.initialize({ id: 'rec-vs', type: 'in_memory', similarityMetric: 'cosine', defaultEmbeddingDimension: 8 });
      const wm = new InMemoryWorkingMemory();
      await wm.initialize('rec-wm');
      const mgr = new CognitiveMemoryManager();
      await mgr.initialize({
        workingMemory: wm,
        knowledgeGraph: kg,
        vectorStore: vs,
        embeddingManager: makeKeywordEmbedder(),
        agentId: PERSONA.id,
        traits: {},
        moodProvider: () => ({ ...NEUTRAL }),
        featureDetectionStrategy: 'keyword',
        brain,
        enableGraphActivation: true,
        consolidation: { enabled: false },
      });

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const origBatch = kg.upsertEntityGraphBatch.bind(kg);
      const largeEntities = Array.from({ length: 70 }, (_, idx) => `Recover Entity ${String(idx).padStart(2, '0')}`);

      try {
        // Case 1: transient failure on first attempt of relation chunk 0 succeeds on bounded retry.
        let failOnce = true;
        const retrySpy = vi.spyOn(kg, 'upsertEntityGraphBatch').mockImplementation(async (entities, relations) => {
          if (entities.length === 0 && relations.length === 2_000 && failOnce) {
            failOnce = false;
            throw new Error('transient chunk 0 lock');
          }
          return origBatch(entities, relations);
        });

        await mgr.encode('Transient failure on streamed chunk 0 recovers on retry.', NEUTRAL, 'neutral', {
          scope: 'user',
          scopeId: 'rec-u1',
          type: 'semantic',
          entities: largeEntities,
        });
        // 1 entity flush + 2 attempts for chunk 0 + 1 attempt for chunk 1 = 4 calls, all 2,415 edges persisted.
        expect(retrySpy).toHaveBeenCalledTimes(4);
        expect((await kg.getStats()).totalRelations).toBe(2_415);
        retrySpy.mockRestore();

        // Case 2: persistent batch failure on chunk 0 falls back to per-edge upsertRelation so
        // healthy edges still persist, warns with the failed edge count, and still flushes chunk 1.
        const persistEntities = Array.from({ length: 70 }, (_, idx) => `Persist Entity ${String(idx).padStart(2, '0')}`);
        const origUpsertRelation = kg.upsertRelation.bind(kg);
        let fallbackCalls = 0;
        const persistSpy = vi.spyOn(kg, 'upsertEntityGraphBatch').mockImplementation(async (entities, relations) => {
          if (entities.length === 0 && relations.length === 2_000) {
            throw new Error('persistent chunk 0 failure');
          }
          return origBatch(entities, relations);
        });
        const relFallbackSpy = vi.spyOn(kg, 'upsertRelation').mockImplementation(async (relation) => {
          fallbackCalls += 1;
          if (fallbackCalls <= 5) {
            return origUpsertRelation(relation);
          }
          throw new Error('edge write rejected');
        });

        try {
          await mgr.encode('Persistent chunk 0 failure falls back per edge and still writes chunk 1.', NEUTRAL, 'neutral', {
            scope: 'user',
            scopeId: 'rec-u2',
            type: 'semantic',
            entities: persistEntities,
          });
          // 1 entity flush + 2 batch attempts for chunk 0 + 1 batch attempt for chunk 1 = 4 calls.
          expect(persistSpy).toHaveBeenCalledTimes(4);
          expect(relFallbackSpy).toHaveBeenCalledTimes(2_000);
          // 5 recovered edges from chunk 0 + 415 edges from chunk 1 persisted on top of Case 1's 2,415 edges.
          expect((await kg.getStats()).totalRelations).toBe(2_415 + 5 + 415);
          expect(warnSpy).toHaveBeenCalledWith(
            expect.stringContaining('entity-graph relation chunk 0 (1995 of 2000 edges)'),
          );
        } finally {
          persistSpy.mockRestore();
          relFallbackSpy.mockRestore();
        }
      } finally {
        warnSpy.mockRestore();
        await mgr.shutdown();
        await vs.shutdown();
        await brain.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('falls back to per-entity upserts on batch failure so healthy entities and their co_occurs edge still persist', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'stacked-layer1-entity-fallback-'));
    const dbPath = path.join(dir, 'brain.sqlite');
    try {
      const brain = await Brain.openSqlite(dbPath, { brainId: 'layer1-entity-fallback' });
      const kg = new SqlKnowledgeGraph(brain);
      await kg.initialize();
      const vs = new InMemoryVectorStore();
      await vs.initialize({ id: 'ef-vs', type: 'in_memory', similarityMetric: 'cosine', defaultEmbeddingDimension: 8 });
      const wm = new InMemoryWorkingMemory();
      await wm.initialize('ef-wm');
      const mgr = new CognitiveMemoryManager();
      await mgr.initialize({
        workingMemory: wm,
        knowledgeGraph: kg,
        vectorStore: vs,
        embeddingManager: makeKeywordEmbedder(),
        agentId: PERSONA.id,
        traits: {},
        moodProvider: () => ({ ...NEUTRAL }),
        featureDetectionStrategy: 'keyword',
        brain,
        enableGraphActivation: true,
        consolidation: { enabled: false },
      });

      const origBatch = kg.upsertEntityGraphBatch.bind(kg);
      const origUpsertEntity = kg.upsertEntity.bind(kg);
      const batchSpy = vi.spyOn(kg, 'upsertEntityGraphBatch').mockImplementation(async (entities, relations) => {
        if (entities.some((e) => e.id === 'entity-broken')) {
          throw new Error('simulated batch entity failure');
        }
        return origBatch(entities, relations);
      });
      const entitySpy = vi.spyOn(kg, 'upsertEntity').mockImplementation(async (entity) => {
        if (entity.id === 'entity-broken') {
          throw new Error('simulated single entity failure');
        }
        return origUpsertEntity(entity);
      });

      try {
        const trace = await mgr.encode('Entity Alpha links to Entity Broken and Entity Gamma.', NEUTRAL, 'neutral', {
          scope: 'user',
          scopeId: 'err-u1',
          type: 'semantic',
          entities: ['Entity Alpha', 'Entity Broken', 'Entity Gamma'],
        });

        expect((await kg.getEntity('entity-alpha'))?.label).toBe('Entity Alpha');
        expect((await kg.getEntity('entity-gamma'))?.label).toBe('Entity Gamma');
        expect(await kg.getEntity('entity-broken')).toBeUndefined();

        const survivingEdges = await brain.all<{ id: string }>(
          `SELECT id FROM ${brain.tables.knowledge_edges} WHERE brain_id = ? AND id LIKE 'co:%'`,
          [brain.brainId],
        );
        expect(survivingEdges.map((r) => r.id)).toEqual([
          `co:user:err-u1:${trace.id}:entity-alpha:entity-gamma`,
        ]);
      } finally {
        batchSpy.mockRestore();
        entitySpy.mockRestore();
        await mgr.shutdown();
        await vs.shutdown();
        await brain.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips per-item graph fallbacks when the batch failed inside the caller transaction', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'stacked-layer1-in-tx-failure-'));
    const dbPath = path.join(dir, 'brain.sqlite');
    try {
      const brain = await Brain.openSqlite(dbPath, { brainId: 'layer1-in-tx-failure' });
      const kg = new SqlKnowledgeGraph(brain);
      await kg.initialize();
      const vs = new InMemoryVectorStore();
      await vs.initialize({ id: 'itx-vs', type: 'in_memory', similarityMetric: 'cosine', defaultEmbeddingDimension: 8 });
      const wm = new InMemoryWorkingMemory();
      await wm.initialize('itx-wm');
      const mgr = new CognitiveMemoryManager();
      await mgr.initialize({
        workingMemory: wm,
        knowledgeGraph: kg,
        vectorStore: vs,
        embeddingManager: makeKeywordEmbedder(),
        agentId: PERSONA.id,
        traits: {},
        moodProvider: () => ({ ...NEUTRAL }),
        featureDetectionStrategy: 'keyword',
        brain,
        enableGraphActivation: true,
        consolidation: { enabled: false },
      });

      // A PostgreSQL batch that ran on the caller's transaction and failed: per-item writes would go through the pool
      // on another connection, which can wait forever on rows the caller's transaction holds.
      const origBatch = kg.upsertEntityGraphBatch.bind(kg);
      let failEntities = false;
      let failRelations = false;
      let failRelationsUnrecovered = false;
      const batchSpy = vi.spyOn(kg, 'upsertEntityGraphBatch').mockImplementation(async (entities, relations) => {
        if (failRelationsUnrecovered && relations.length === 2_000) {
          throw new EntityGraphBatchInTransactionError(
            new Error('current transaction is aborted, commands ignored until end of transaction block'),
            { recovered: false, recoveryError: new Error('savepoint rollback failed') },
          );
        }
        if ((failEntities && entities.length > 0) || (failRelations && relations.length === 2_000)) {
          throw new EntityGraphBatchInTransactionError(new Error('canceling statement due to lock timeout'));
        }
        return origBatch(entities, relations);
      });
      const entitySpy = vi.spyOn(kg, 'upsertEntity');
      const relationSpy = vi.spyOn(kg, 'upsertRelation');
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const storedTraceIds = async (): Promise<string[]> =>
        (
          await brain.all<{ id: string }>(
            `SELECT id FROM ${brain.tables.memory_traces} WHERE brain_id = ? AND deleted = 0`,
            [brain.brainId],
          )
        ).map((row) => row.id);

      try {
        // Case 1: the one-batch path (3 entities) fails as a whole.
        failEntities = true;
        const small = await mgr.encode('In-transaction Alpha meets In-transaction Beta and Gamma.', NEUTRAL, 'neutral', {
          scope: 'user',
          scopeId: 'itx-u1',
          type: 'semantic',
          entities: ['Itx Alpha', 'Itx Beta', 'Itx Gamma'],
        });
        expect(await storedTraceIds()).toContain(small.id);
        expect(batchSpy).toHaveBeenCalledTimes(1);

        // Case 2: the streamed path's entity flush (70 entities) fails.
        batchSpy.mockClear();
        const largeFlush = await mgr.encode('Streamed entity flush fails inside the caller transaction.', NEUTRAL, 'neutral', {
          scope: 'user',
          scopeId: 'itx-u2',
          type: 'semantic',
          entities: Array.from({ length: 70 }, (_, idx) => `Itx Flush ${String(idx).padStart(2, '0')}`),
        });
        expect(await storedTraceIds()).toContain(largeFlush.id);
        expect(batchSpy).toHaveBeenCalledTimes(1);

        // Case 3: the streamed path's first relation chunk fails on both attempts; the next chunk still flushes.
        batchSpy.mockClear();
        failEntities = false;
        failRelations = true;
        const largeChunk = await mgr.encode('Streamed relation chunk fails inside the caller transaction.', NEUTRAL, 'neutral', {
          scope: 'user',
          scopeId: 'itx-u3',
          type: 'semantic',
          entities: Array.from({ length: 70 }, (_, idx) => `Itx Chunk ${String(idx).padStart(2, '0')}`),
        });
        expect(await storedTraceIds()).toContain(largeChunk.id);
        // 1 entity flush + 2 attempts for chunk 0 + 1 attempt for chunk 1.
        expect(batchSpy).toHaveBeenCalledTimes(4);
        expect((await kg.getStats()).totalRelations).toBe(415);
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining('entity-graph relation chunk 0 (2000 edges) failed inside the caller transaction'),
        );

        // Case 4: unrecovered savepoint failure (recovered: false) stops immediately with zero retry,
        // zero subsequent relation chunks, and zero per-item pool fallbacks.
        batchSpy.mockClear();
        failEntities = false;
        failRelations = false;
        failRelationsUnrecovered = true;
        const unrecoveredChunk = await mgr.encode('Unrecovered savepoint failure stops relation chunks.', NEUTRAL, 'neutral', {
          scope: 'user',
          scopeId: 'itx-u4',
          type: 'semantic',
          entities: Array.from({ length: 70 }, (_, idx) => `Itx Unrec ${String(idx).padStart(2, '0')}`),
        });
        expect(await storedTraceIds()).toContain(unrecoveredChunk.id);
        // 1 entity flush + 1 failed chunk 0 attempt (no retry on chunk 0, no chunk 1).
        expect(batchSpy).toHaveBeenCalledTimes(2);
        expect((await kg.getStats()).totalRelations).toBe(415);

        // No per-item concept-entity or co_occurs writes (KnowledgeGraphMemoryGraph.addNode still upserts one
        // type:'memory' trace node per encode).
        expect(entitySpy.mock.calls.filter(([entity]) => entity.type !== 'memory')).toHaveLength(0);
        expect(relationSpy.mock.calls.filter(([relation]) => relation.label === 'co_occurs')).toHaveLength(0);
      } finally {
        batchSpy.mockRestore();
        entitySpy.mockRestore();
        relationSpy.mockRestore();
        warnSpy.mockRestore();
        await mgr.shutdown();
        await vs.shutdown();
        await brain.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps KnowledgeGraph.upsertEntity synchronous without embedding wait, snapshots inputs, and stamps commit-time updatedAt', async () => {
    let releaseEmbed!: () => void;
    const embedGate = new Promise<void>((resolve) => {
      releaseEmbed = resolve;
    });
    const embeddedTexts: string[] = [];
    const slowEmbedder = {
      initialize: async () => {},
      generateEmbeddings: async (req: { texts: string | string[] }) => {
        const texts = Array.isArray(req.texts) ? req.texts : [req.texts];
        embeddedTexts.push(...texts);
        await embedGate;
        return {
          embeddings: texts.map(() => [0.25, 0.75, 0, 0]),
          modelId: 'slow-test',
          providerId: 'test',
          usage: { inputTokens: 0, totalTokens: 0 },
        };
      },
      getEmbeddingModelInfo: async () => undefined,
      getEmbeddingDimension: async () => 4,
      checkHealth: async () => ({ isHealthy: true }),
      shutdown: async () => {},
    } as unknown as IEmbeddingManager;

    const kg = new KnowledgeGraph({ embeddingManager: slowEmbedder });
    await kg.initialize();
    const now = new Date().toISOString();

    // 1. Supplied embedding commits synchronously before yielding, so an immediate clear() empties it.
    const syncUpsert = kg.upsertEntity({
      id: 'sync-e1',
      type: 'concept',
      label: 'Sync Entity',
      properties: {},
      embedding: [1, 0, 0, 0],
      confidence: 1,
      source: { type: 'conversation', timestamp: now },
    });
    await kg.clear();
    await syncUpsert;
    expect(await kg.getEntity('sync-e1')).toBeUndefined();

    // 2. Deep-snapshot ALL batch entity + relation inputs upfront before the first async wait,
    // and stamp commit-time updatedAt (>= createdAt) for both awaited and later sync entities.
    const mutableInput = {
      id: 'snap-e1',
      type: 'concept' as const,
      label: 'Original Label',
      properties: { tag: 'v1', topic: { name: 'Original Topic' } },
      confidence: 1,
      source: { type: 'conversation' as const, timestamp: now },
    };
    const laterSyncEntity = {
      id: 'snap-e2',
      type: 'concept' as const,
      label: 'Original E2',
      properties: { phase: 'initial' },
      embedding: [0, 0, 1, 0],
      confidence: 1,
      source: { type: 'conversation' as const, timestamp: now },
    };
    const mutableRelation = {
      id: 'rel-snap-1-2',
      sourceId: 'snap-e1',
      targetId: 'snap-e2',
      type: 'related_to' as const,
      label: 'co_occurs',
      weight: 1,
      bidirectional: true,
      confidence: 1,
      source: { type: 'conversation' as const, timestamp: now },
      properties: { nested: { flag: 'original' } },
    };
    const waitingBatch = kg.upsertEntityGraphBatch([mutableInput, laterSyncEntity], [mutableRelation]);

    // Mutate nested entity properties, later sync entity, and relation target/properties mid-wait.
    mutableInput.label = 'Mutated Label';
    mutableInput.properties.tag = 'v2';
    mutableInput.properties.topic.name = 'Mutated Topic';
    laterSyncEntity.label = 'Mutated E2';
    mutableRelation.targetId = 'snap-e3';
    mutableRelation.properties.nested.flag = 'mutated';

    // Another writer creates BOTH snap-e1 and snap-e2 AFTER waitingBatch started, giving them later createdAt values.
    await new Promise((resolve) => setTimeout(resolve, 15));
    await kg.upsertEntity({
      id: 'snap-e1',
      type: 'concept',
      label: 'Interleaved Creator 1',
      properties: {},
      embedding: [0, 1, 0, 0],
      confidence: 1,
      source: { type: 'conversation', timestamp: new Date().toISOString() },
    });
    await kg.upsertEntity({
      id: 'snap-e2',
      type: 'concept',
      label: 'Interleaved Creator 2',
      properties: {},
      embedding: [0, 1, 0, 0],
      confidence: 1,
      source: { type: 'conversation', timestamp: new Date().toISOString() },
    });
    const createdByInterleaved1 = (await kg.getEntity('snap-e1'))!.createdAt;
    const createdByInterleaved2 = (await kg.getEntity('snap-e2'))!.createdAt;

    await new Promise((resolve) => setTimeout(resolve, 15));
    releaseEmbed();
    await waitingBatch;

    const stored1 = await kg.getEntity('snap-e1');
    expect(stored1).toBeDefined();
    expect(embeddedTexts[0]).toContain('Original Label');
    expect(embeddedTexts[0]).toContain('Original Topic');
    expect(stored1!.label).toBe('Original Label');
    expect(stored1!.properties).toEqual({ tag: 'v1', topic: { name: 'Original Topic' } });
    expect(stored1!.embedding).toEqual([0.25, 0.75, 0, 0]);
    expect(stored1!.createdAt).toBe(createdByInterleaved1);
    expect(new Date(stored1!.updatedAt).getTime()).toBeGreaterThanOrEqual(new Date(stored1!.createdAt).getTime());

    const stored2 = await kg.getEntity('snap-e2');
    expect(stored2).toBeDefined();
    expect(stored2!.label).toBe('Original E2');
    expect(stored2!.createdAt).toBe(createdByInterleaved2);
    expect(new Date(stored2!.updatedAt).getTime()).toBeGreaterThanOrEqual(new Date(stored2!.createdAt).getTime());

    const storedRels = await kg.getRelations('snap-e1', { direction: 'both', types: ['related_to'] });
    expect(storedRels).toHaveLength(1);
    expect(storedRels[0].targetId).toBe('snap-e2');
    expect(storedRels[0].properties).toEqual({ nested: { flag: 'original' } });
  });

  it('fences deleted and out-of-scope traces through SQL live-join and lean fallback validation', async () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'agentos-graph-walk-fence-'));
    const brain = await Brain.openSqlite(path.join(tmpDir, 'brain.sqlite'));
    try {
      const kg = new SqlKnowledgeGraph(brain);
      await kg.initialize();
      const vectorStore = new InMemoryVectorStore();
      await vectorStore.initialize({
        id: 'graph-walk-fence-vs',
        type: 'in_memory',
        defaultEmbeddingDimension: 8,
        similarityMetric: 'cosine',
      } as VectorStoreProviderConfig);

      const store = new MemoryStore({
        vectorStore,
        embeddingManager: makeKeywordEmbedder(),
        knowledgeGraph: kg,
        collectionPrefix: 'cogmem',
        embeddingDimension: 8,
        enableGraphActivation: true,
      });
      store.setBrain(brain);

      const now = Date.now();
      const makeTrace = (
        id: string,
        scopeId: string,
        content: string,
        entities: string[],
      ): MemoryTrace =>
        ({
          id,
          type: 'semantic',
          scope: 'user',
          scopeId,
          content,
          entities,
          tags: [],
          provenance: { sourceType: 'user_statement', sourceTimestamp: now, confidence: 0.9, verificationCount: 1 },
          emotionalContext: { valence: 0, arousal: 0, dominance: 0, intensity: 0, gmiMood: 'neutral' },
          encodingStrength: 0.8,
          stability: 3_600_000,
          retrievalCount: 0,
          lastAccessedAt: now,
          accessCount: 0,
          reinforcementInterval: 3_600_000,
          associatedTraceIds: [],
          createdAt: now,
          updatedAt: now,
          isActive: true,
        }) as MemoryTrace;

      await store.store(
        makeTrace('t-bridge', 'u1', 'Aurora Project links to Zephyr Engine.', ['Aurora Project', 'Zephyr Engine']),
      );
      await store.store(
        makeTrace('t-downstream', 'u1', 'Zephyr Engine writes to Cobalt Vault.', ['Zephyr Engine', 'Cobalt Vault']),
      );
      await store.store(
        makeTrace('t-other-user', 'u2', 'Aurora Project links to Seattle Office.', ['Aurora Project', 'Seattle Office']),
      );

      // Soft-delete t-bridge directly on the Brain (leaving co_occurs edges intact) so SQL live-join must filter it.
      await brain.run(
        `UPDATE ${brain.tables.memory_traces} SET deleted = 1 WHERE brain_id = ? AND id = ?`,
        [brain.brainId, 't-bridge'],
      );

      const getRelSpy = vi.spyOn(kg, 'getRelations');
      const liveSpy = vi.spyOn(kg, 'queryLiveCoOccursNeighbors');

      const { scored } = await store.query('Aurora Project', NEUTRAL, {
        scopes: [{ scope: 'user', scopeId: 'u1' }],
        topK: 10,
      });

      expect(getRelSpy).toHaveBeenCalledTimes(0);
      expect(liveSpy.mock.calls.length).toBeGreaterThan(0);

      // t-downstream was only reachable via t-bridge's edge, so deleted t-bridge must not leak activation.
      const downstream = scored.find((r) => r.id === 't-downstream');
      if (downstream) {
        expect(downstream.scoreBreakdown.graphActivationScore).toBe(0);
      }
      // Out-of-scope user u2 trace must never appear in u1 recall.
      expect(scored.some((r) => r.id === 't-other-user')).toBe(false);

      // Also verify lean column projection (`SELECT id, scope, scope_id, metadata, deleted`) on the non-SQL KG fallback.
      const memKg = new KnowledgeGraph();
      await memKg.initialize();
      const vsFallback = new InMemoryVectorStore();
      await vsFallback.initialize({
        id: 'graph-walk-fence-fallback-vs',
        type: 'in_memory',
        defaultEmbeddingDimension: 8,
        similarityMetric: 'cosine',
      } as VectorStoreProviderConfig);
      const fallbackStore = new MemoryStore({
        vectorStore: vsFallback,
        embeddingManager: makeKeywordEmbedder(),
        knowledgeGraph: memKg,
        collectionPrefix: 'cogmem_fb',
        embeddingDimension: 8,
        enableGraphActivation: true,
      });
      fallbackStore.setBrain(brain);
      await fallbackStore.store(
        makeTrace('t-fb-live', 'u1', 'Aurora Project links to Cobalt Vault.', ['Aurora Project', 'Cobalt Vault']),
      );

      const leanSqls: string[] = [];
      const origAll = brain.all.bind(brain);
      const allSpy = vi.spyOn(brain, 'all').mockImplementation(async (sql: string, params?: unknown[]) => {
        if (sql.trim().startsWith('SELECT id, scope, scope_id, metadata, deleted')) {
          leanSqls.push(sql);
        }
        return origAll(sql, params);
      });
      try {
        await fallbackStore.query('Aurora Project', NEUTRAL, {
          scopes: [{ scope: 'user', scopeId: 'u1' }],
          topK: 10,
        });
      } finally {
        allSpy.mockRestore();
      }
      expect(leanSqls.length).toBeGreaterThan(0);
      for (const sql of leanSqls) {
        expect(sql).not.toContain('content');
        expect(sql).not.toContain('embedding');
      }
    } finally {
      await brain.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('keeps knowledge-graph reads per recall bounded as the stored graph grows and refuses hubs (call counts, no timing)', async () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'agentos-graph-walk-scale-'));
    const brain = await Brain.openSqlite(path.join(tmpDir, 'brain.sqlite'));
    try {
      const kg = new SqlKnowledgeGraph(brain);
      await kg.initialize();
      const vectorStore = new InMemoryVectorStore();
      await vectorStore.initialize({
        id: 'graph-walk-scale-vs',
        type: 'in_memory',
        defaultEmbeddingDimension: 8,
        similarityMetric: 'cosine',
      } as VectorStoreProviderConfig);

      const walkBounds = { maxNodes: 6, maxNeighborsPerNode: 3, maxNodeDegree: 10 };
      const store = new MemoryStore({
        vectorStore,
        embeddingManager: makeKeywordEmbedder(),
        knowledgeGraph: kg,
        collectionPrefix: 'cogmem',
        embeddingDimension: 8,
        enableGraphActivation: true,
        graphActivationWalk: walkBounds,
      });
      store.setBrain(brain);

      const now = Date.now();
      const storeEdgeTrace = async (id: string, e1: string, e2: string): Promise<void> => {
        await store.store({
          id,
          type: 'semantic',
          scope: 'user',
          scopeId: 'u1',
          content: `${e1} connects with ${e2}.`,
          entities: [e1, e2],
          tags: [],
          provenance: { sourceType: 'user_statement', sourceTimestamp: now, confidence: 0.9, verificationCount: 1 },
          emotionalContext: { valence: 0, arousal: 0, dominance: 0, intensity: 0, gmiMood: 'neutral' },
          encodingStrength: 0.8,
          stability: 3_600_000,
          retrievalCount: 0,
          lastAccessedAt: now,
          accessCount: 0,
          reinforcementInterval: 3_600_000,
          associatedTraceIds: [],
          createdAt: now,
          updatedAt: now,
          isActive: true,
        } as MemoryTrace);
      };

      // Build initial graph: Aurora Project -> 8 hop-1 entities -> 3 hop-2 entities each,
      // plus hub entity "However" connected to 12 entities (> maxNodeDegree 10).
      for (let i = 0; i < 8; i++) {
        await storeEdgeTrace(`t-a-${i}`, 'Aurora Project', `NodeAlpha${i}`);
        for (let j = 0; j < 3; j++) {
          await storeEdgeTrace(`t-b-${i}-${j}`, `NodeAlpha${i}`, `LeafAlpha${i}_${j}`);
        }
      }
      for (let h = 0; h < 12; h++) {
        await storeEdgeTrace(`t-hub-${h}`, 'However', `HubLeaf${h}`);
      }

      const getRelSpy = vi.spyOn(kg, 'getRelations');
      const liveSpy = vi.spyOn(kg, 'queryLiveCoOccursNeighbors');

      // Use lowercase separator "and" so extractEntities emits two separate seeds: "aurora-project" and "however".
      await store.query('Aurora Project and However', NEUTRAL, {
        scopes: [{ scope: 'user', scopeId: 'u1' }],
        topK: 10,
      });

      expect(getRelSpy).toHaveBeenCalledTimes(0);
      expect(liveSpy.mock.calls.length).toBeGreaterThan(0);
      expect(liveSpy.mock.calls.length).toBeLessThanOrEqual(walkBounds.maxNodes);
      // Both seeds were inspected, and hub "however" (degree 12 > 10) did not expand into any HubLeaf* node.
      const queriedIds = liveSpy.mock.calls.map(([entityId]) => entityId);
      expect(queriedIds).toContain('aurora-project');
      expect(queriedIds).toContain('however');
      expect(queriedIds.some((id) => id.startsWith('hubleaf'))).toBe(false);

      // Grow the graph substantially and re-query: read counts stay under the exact same bound.
      for (let i = 8; i < 20; i++) {
        await storeEdgeTrace(`t-a-${i}`, 'Aurora Project', `NodeAlpha${i}`);
        for (let j = 0; j < 3; j++) {
          await storeEdgeTrace(`t-b-${i}-${j}`, `NodeAlpha${i}`, `LeafAlpha${i}_${j}`);
        }
      }

      getRelSpy.mockClear();
      liveSpy.mockClear();

      await store.query('Aurora Project and However', NEUTRAL, {
        scopes: [{ scope: 'user', scopeId: 'u1' }],
        topK: 10,
      });

      expect(getRelSpy).toHaveBeenCalledTimes(0);
      expect(liveSpy.mock.calls.length).toBeGreaterThan(0);
      expect(liveSpy.mock.calls.length).toBeLessThanOrEqual(walkBounds.maxNodes);
      expect(liveSpy.mock.calls.some(([id]) => id.startsWith('hubleaf'))).toBe(false);
    } finally {
      await brain.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('collapses 100+ recurring traces on the same entity pair into one aggregated SQL row per recall', async () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'agentos-graph-walk-recurring-'));
    const brain = await Brain.openSqlite(path.join(tmpDir, 'brain.sqlite'));
    try {
      const kg = new SqlKnowledgeGraph(brain);
      await kg.initialize();
      const vectorStore = new InMemoryVectorStore();
      await vectorStore.initialize({
        id: 'graph-walk-recurring-vs',
        type: 'in_memory',
        defaultEmbeddingDimension: 8,
        similarityMetric: 'cosine',
      } as VectorStoreProviderConfig);

      const store = new MemoryStore({
        vectorStore,
        embeddingManager: makeKeywordEmbedder(),
        knowledgeGraph: kg,
        collectionPrefix: 'cogmem',
        embeddingDimension: 8,
        enableGraphActivation: true,
      });
      store.setBrain(brain);

      // Insert 100 live traces + 100 co_occurs edges between the exact same pair (aurora-project, zephyr-engine).
      const now = Date.now();
      const src = { type: 'conversation' as const, timestamp: new Date(now).toISOString() };
      await kg.upsertEntity({ id: 'aurora-project', type: 'concept', label: 'Aurora Project', properties: {}, confidence: 1, source: src });
      await kg.upsertEntity({ id: 'zephyr-engine', type: 'concept', label: 'Zephyr Engine', properties: {}, confidence: 1, source: src });
      const relations = [];
      for (let i = 0; i < 100; i++) {
        const traceId = `t-rec-${i}`;
        await brain.run(
          `INSERT INTO ${brain.tables.memory_traces}
            (brain_id, id, type, scope, scope_id, content, strength, created_at, last_accessed, deleted, metadata)
           VALUES (?, ?, 'semantic', 'user', 'u1', ?, 1, ?, ?, 0, '{}')`,
          [brain.brainId, traceId, `Aurora Project uses Zephyr Engine (${i}).`, now, now],
        );
        relations.push({
          id: `co:user:u1:${traceId}:aurora-project:zephyr-engine`,
          sourceId: 'aurora-project',
          targetId: 'zephyr-engine',
          type: 'related_to' as const,
          label: 'co_occurs',
          weight: 1,
          bidirectional: true,
          confidence: 1,
          source: src,
          properties: { scopeKey: 'user:u1', traceId },
        });
      }
      await kg.upsertEntityGraphBatch([], relations);

      const liveResult = await kg.queryLiveCoOccursNeighbors('aurora-project', {
        scopeKeys: ['user:u1'],
        includeUnattributedLegacy: false,
        limitPerScope: 16,
        maxNodeDegree: 256,
      });
      const u1 = liveResult.get('user:u1');
      expect(u1).toBeDefined();
      // 100 recurring edges collapsed into 1 single neighbor row with summed weight 100 and degree 1.
      expect(u1!.degree).toBe(1);
      expect(u1!.neighbors).toEqual([{ id: 'zephyr-engine', weight: 100 }]);
    } finally {
      await brain.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('does not refuse an entity as a hub when 260+ legacy unscoped or other-scope edges accompany 1 live edge in the queried scope', async () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'agentos-graph-walk-legacy-hub-'));
    const brain = await Brain.openSqlite(path.join(tmpDir, 'brain.sqlite'));
    try {
      const kg = new SqlKnowledgeGraph(brain);
      await kg.initialize();
      const vectorStore = new InMemoryVectorStore();
      await vectorStore.initialize({
        id: 'graph-walk-legacy-hub-vs',
        type: 'in_memory',
        defaultEmbeddingDimension: 8,
        similarityMetric: 'cosine',
      } as VectorStoreProviderConfig);

      const store = new MemoryStore({
        vectorStore,
        embeddingManager: makeKeywordEmbedder(),
        knowledgeGraph: kg,
        collectionPrefix: 'cogmem',
        embeddingDimension: 8,
        enableGraphActivation: true,
      });
      store.setBrain(brain);

      const now = Date.now();
      const makeTrace = (id: string, scopeId: string, content: string, entities: string[]): MemoryTrace =>
        ({
          id,
          type: 'semantic',
          scope: 'user',
          scopeId,
          content,
          entities,
          tags: [],
          provenance: { sourceType: 'user_statement', sourceTimestamp: now, confidence: 0.9, verificationCount: 1 },
          emotionalContext: { valence: 0, arousal: 0, dominance: 0, intensity: 0, gmiMood: 'neutral' },
          encodingStrength: 0.8,
          stability: 3_600_000,
          retrievalCount: 0,
          lastAccessedAt: now,
          accessCount: 0,
          reinforcementInterval: 3_600_000,
          associatedTraceIds: [],
          createdAt: now,
          updatedAt: now,
          isActive: true,
        }) as MemoryTrace;

      // 1 valid u1 bridge + 1 downstream u1 trace.
      await store.store(
        makeTrace('t-u1-valid', 'u1', 'Aurora Project links to Zephyr Engine.', ['Aurora Project', 'Zephyr Engine']),
      );
      await store.store(
        makeTrace('t-u1-target', 'u1', 'Zephyr Engine stores Cobalt Vault.', ['Zephyr Engine', 'Cobalt Vault']),
      );

      // Add 260 edges on aurora-project (> default maxNodeDegree 256):
      // - 130 legacy unscoped edges whose trace belongs to user u2
      // - 130 unattributed legacy edges (no scopeKey, no traceId)
      const src = { type: 'conversation' as const, timestamp: new Date(now).toISOString() };
      await brain.run(
        `INSERT INTO ${brain.tables.memory_traces}
          (brain_id, id, type, scope, scope_id, content, strength, created_at, last_accessed, deleted, metadata)
         VALUES (?, 't-u2-legacy', 'semantic', 'user', 'u2', 'u2 legacy', 1, ?, ?, 0, '{}')`,
        [brain.brainId, now, now],
      );
      const noiseEntities = [];
      const noiseRelations = [];
      for (let i = 0; i < 260; i++) {
        const otherId = `noise-entity-${i}`;
        noiseEntities.push({ id: otherId, type: 'concept' as const, label: otherId, properties: {}, confidence: 1, source: src });
        noiseRelations.push({
          id: `legacy-noise-${i}`,
          sourceId: 'aurora-project',
          targetId: otherId,
          type: 'related_to' as const,
          label: 'co_occurs',
          weight: 5,
          bidirectional: true,
          confidence: 1,
          source: src,
          properties: i < 130 ? { traceId: 't-u2-legacy' } : {},
        });
      }
      await kg.upsertEntityGraphBatch(noiseEntities, noiseRelations);

      // Querying user:u1 must see live degree 1 (NOT 261), so aurora-project is NOT refused as a hub
      // and t-u1-target receives non-zero graphActivationScore through zephyr-engine.
      const { scored } = await store.query('Aurora Project', NEUTRAL, {
        scopes: [{ scope: 'user', scopeId: 'u1' }],
        topK: 10,
      });
      const targetHit = scored.find((r) => r.id === 't-u1-target');
      expect(targetHit).toBeDefined();
      expect(targetHit!.scoreBreakdown.graphActivationScore).toBeGreaterThan(0);
    } finally {
      await brain.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
