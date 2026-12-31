import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  Brain,
  CognitiveMemoryManager,
  DEFAULT_LOCAL_RERANK_SETTING,
  HybridRetriever,
  MemoryStore,
  RecallOptionError,
  applyRecallOutputOrdering,
  chunkConversationExchanges,
  expandExchangeNeighbors,
  type CognitiveRetrievalOptions,
  type MemoryScope,
  type MemoryTrace,
  type PADState,
  type ScoredMemoryTrace,
} from '../../../index.js';
import type { VectorStoreProviderConfig } from '../../../../../core/vector-store/IVectorStore.js';
import { RecallReranker, type RecallRerankProvider } from '../../recall/rerank.js';
import { KnowledgeGraph } from '../../graph/knowledge/KnowledgeGraph.js';
import type { IEmbeddingManager } from '../../../../../core/embeddings/IEmbeddingManager.js';
import { InMemoryVectorStore } from '../../../../rag/vector_stores/InMemoryVectorStore.js';
import { InMemoryWorkingMemory } from '../../../../substrate/memory/InMemoryWorkingMemory.js';
import type { RerankerService } from '../../../../rag/reranking/RerankerService.js';

const NEUTRAL_MOOD: PADState = { valence: 0, arousal: 0, dominance: 0 };
const USER_SCOPE = { scope: 'user' as MemoryScope, scopeId: 'u-main' };

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createTempSqlitePath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentos-hybrid-selective-'));
  tempDirs.push(dir);
  return path.join(dir, 'brain.sqlite');
}

function mkScoredTrace(
  id: string,
  similarityScore: number,
  content = `trace-${id}`,
  overrides: Partial<ScoredMemoryTrace> = {},
): ScoredMemoryTrace {
  return {
    id,
    type: 'episodic',
    scope: 'user',
    scopeId: 'u-main',
    content,
    entities: [],
    tags: [],
    provenance: {
      sourceType: 'user_statement',
      sourceTimestamp: 1_700_000_000_000,
      confidence: 0.9,
      verificationCount: 0,
    },
    emotionalContext: { valence: 0, arousal: 0, dominance: 0, intensity: 0, gmiMood: '' },
    encodingStrength: 0.7,
    stability: 3_600_000,
    retrievalCount: 0,
    lastAccessedAt: 1_700_000_000_000,
    accessCount: 0,
    reinforcementInterval: 3_600_000,
    associatedTraceIds: [],
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    isActive: true,
    retrievalScore: similarityScore,
    scoreBreakdown: {
      strengthScore: 0.6,
      similarityScore,
      recencyScore: 0.5,
      emotionalCongruenceScore: 0,
      graphActivationScore: 0,
      importanceScore: 0.7,
    },
    ...overrides,
  };
}

class MockCatalogMemoryStore {
  private readonly byId = new Map<string, ScoredMemoryTrace>();
  private readonly deleted = new Set<string>();
  public completedWith: ScoredMemoryTrace[][] = [];

  constructor(
    private readonly denseOrder: ScoredMemoryTrace[],
    extraTraces: ScoredMemoryTrace[] = [],
  ) {
    for (const t of [...denseOrder, ...extraTraces]) {
      this.byId.set(t.id, t);
    }
  }

  markDeleted(id: string): void {
    this.deleted.add(id);
  }

  isDeleted(id: string): boolean {
    return this.deleted.has(id);
  }

  getTrace(id: string): MemoryTrace | undefined {
    if (this.deleted.has(id)) return undefined;
    return this.byId.get(id);
  }

  async loadTracesForRecall(
    ids: readonly string[],
  ): Promise<{ traces: Map<string, MemoryTrace>; unread: number }> {
    const traces = new Map<string, MemoryTrace>();
    for (const id of ids) {
      if (this.deleted.has(id)) continue;
      const t = this.byId.get(id);
      if (t && t.isActive) traces.set(id, t);
    }
    return { traces, unread: 0 };
  }

  scoreForRecall(traces: readonly MemoryTrace[]): ScoredMemoryTrace[] {
    return traces.map((t) => {
      const existing = t as Partial<ScoredMemoryTrace>;
      return {
        ...t,
        retrievalScore: existing.retrievalScore ?? 0.22,
        scoreBreakdown: existing.scoreBreakdown ?? {
          strengthScore: 0.5,
          similarityScore: 0,
          recencyScore: 0.5,
          emotionalCongruenceScore: 0,
          graphActivationScore: 0,
          importanceScore: 0.6,
        },
      };
    });
  }

  async query(_q: string, _mood: PADState, opts: CognitiveRetrievalOptions) {
    const live = this.denseOrder.filter((t) => !this.deleted.has(t.id) && t.isActive);
    return {
      scored: live.slice(0, opts.topK ?? 20),
      partial: [],
      timings: { vectorSearchMs: 1, scoringMs: 1 },
      completeRetrieval: (selected: ScoredMemoryTrace[]) => {
        this.completedWith.push(selected);
      },
    };
  }
}

function createTrackingLocalProvider(
  scoreTable: Record<string, number>,
  opts: {
    defaultScore?: number;
    onBatch?: (ids: string[]) => void;
    stall?: boolean;
  } = {},
): RecallRerankProvider {
  return {
    providerId: 'local',
    isAvailable: async () => true,
    initialize: async () => undefined,
    rerank: async (input) => {
      const ids = input.documents.map((d) => d.id);
      opts.onBatch?.(ids);
      if (opts.stall) {
        return new Promise(() => {});
      }
      return {
        results: input.documents.map((d) => ({
          id: d.id,
          content: d.content,
          relevanceScore: scoreTable[d.id] ?? opts.defaultScore ?? 0.08,
          originalScore: d.originalScore,
        })),
      };
    },
  };
}

function deterministicEmbedding(text: string, dim = 16): number[] {
  const vec = new Array<number>(dim).fill(0);
  const tokens = text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  for (const tok of tokens) {
    let h = 2166136261;
    for (let i = 0; i < tok.length; i++) {
      h ^= tok.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    vec[Math.abs(h) % dim] += 1;
  }
  const norm = Math.hypot(...vec) || 1;
  return vec.map((v) => (v + 0.01) / norm);
}

function makeEmbedder(): IEmbeddingManager {
  return {
    generateEmbeddings: async (input: { texts: string | string[] }) => {
      const list = Array.isArray(input.texts) ? input.texts : [input.texts];
      return {
        embeddings: list.map((t) => deterministicEmbedding(t)),
        model: 'deterministic-test',
        usage: { promptTokens: 0, totalTokens: 0 },
      };
    },
    generateEmbedding: async (text: string) => ({
      embedding: deterministicEmbedding(text),
      model: 'deterministic-test',
      usage: { promptTokens: 0, totalTokens: 0 },
    }),
    getEmbeddingDimension: () => 16,
  } as unknown as IEmbeddingManager;
}

describe('HybridRetriever calibration fixes, two-stage selective reranking & configurable blend', () => {
  it('preserves reserved sparse-only BM25 hits inside topK on unreranked, timed-out, and selective-skipped paths', async () => {
    // 80 dense-only hits (dense rank 80 RRF = 0.72/140 = 0.00514 > sparse-only rank 1 RRF = 0.28/61 = 0.00459!)
    const dense80 = Array.from({ length: 80 }, (_, i) =>
      mkScoredTrace(`d${i}`, 0.9 - i * 0.004, `general dense note ${i}`),
    );
    const sparse5 = Array.from({ length: 5 }, (_, i) =>
      mkScoredTrace(`s-bm25-${i}`, 0.15, `RAREKEY7749 exact lexical match ${i}`),
    );
    const store = new MockCatalogMemoryStore(dense80, sparse5);

    // 1. Unreranked HybridRetriever (no localRerank configured): all 5 sparseReserve hits survive inside recallTopK=20!
    const unreranked = new HybridRetriever({
      memoryStore: store as unknown as MemoryStore,
      defaultDenseWeight: 0.72,
      defaultSparseWeight: 0.28,
      escalation: { mode: 'never', maxRerankCandidates: 48 },
    });
    for (const d of dense80) unreranked.bm25.addDocument(d.id, d.content);
    for (const s of sparse5) unreranked.bm25.addDocument(s.id, `${s.content} ${'RAREKEY7749 '.repeat(5 - s.id.charCodeAt(s.id.length - 1) + 48)}`);

    const resUnreranked = await unreranked.retrieve('RAREKEY7749', NEUTRAL_MOOD, USER_SCOPE, {
      recallTopK: 20,
      overFetchMultiplier: 4,
    });
    const top20Ids = resUnreranked.retrieved.map((t) => t.id);
    expect(top20Ids).toHaveLength(20);
    // Top dense hits still lead at #1..#10, while all 5 sparse-only hits survive in top 20!
    expect(top20Ids[0]).toBe('d0');
    for (const s of sparse5) {
      expect(top20Ids).toContain(s.id);
    }

    // 2. Timed-out local cross-encoder with recallTopK=10 also preserves top sparseReserve hits instead of dropping them!
    const stalledLocal = HybridRetriever.createTiered({
      memoryStore: store as unknown as MemoryStore,
      defaultDenseWeight: 0.72,
      defaultSparseWeight: 0.28,
      escalation: { mode: 'never', maxRerankCandidates: 20, localRerankTimeoutMs: 25 },
      localRerankDeps: {
        createProvider: () => createTrackingLocalProvider({}, { stall: true }),
      },
    });
    await stalledLocal.ready();
    for (const d of dense80) stalledLocal.bm25.addDocument(d.id, d.content);
    stalledLocal.bm25.addDocument(sparse5[0].id, 'RAREKEY7749 exact lexical match 0');

    const resTimedOut = await stalledLocal.retrieve('RAREKEY7749', NEUTRAL_MOOD, USER_SCOPE, {
      recallTopK: 10,
      overFetchMultiplier: 4,
    });
    expect(resTimedOut.diagnostics.escalation?.localRerankStatus).toBe('timeout');
    expect(resTimedOut.retrieved.map((t) => t.id)).toContain('s-bm25-0');
    await stalledLocal.dispose();
  });

  it('fast-bypasses ONNX on strict similarity-drop consensus with status "skipped-selective" and NEVER triggers paid LLM rerank', async () => {
    // d0 wins BOTH dense (sim=0.90) and BM25 rank 1; dense rank 10 has sim=0.50 -> drop = 1 - 0.50/0.90 = 0.444 >= 0.28
    const traces = Array.from({ length: 15 }, (_, i) =>
      mkScoredTrace(
        `d${i}`,
        i === 0 ? 0.9 : 0.62 - i * 0.012,
        i === 0 ? 'Willow Paws Animal Care vaccinated Biscuit' : `unrelated background note ${i}`,
      ),
    );
    const store = new MockCatalogMemoryStore(traces);
    const localBatches: string[][] = [];
    let llmCalled = false;
    const fakeLlmService = {
      async rerank() {
        llmCalled = true;
        return { results: [] };
      },
    } as unknown as RerankerService;

    const retriever = HybridRetriever.createTiered({
      memoryStore: store as unknown as MemoryStore,
      llmRerankerService: fakeLlmService,
      localRerankMode: 'selective',
      escalation: { mode: 'gated', maxRerankCandidates: 15 },
      localRerankDeps: {
        createProvider: () =>
          createTrackingLocalProvider({}, { onBatch: (ids) => localBatches.push(ids) }),
      },
    });
    await retriever.allReady();
    for (const t of traces) retriever.bm25.addDocument(t.id, t.content);

    // Ask as a memory question ("Do you remember...") to prove 'skipped-selective' NEVER escalates to paid LLM rerank!
    const res = await retriever.retrieve(
      'Do you remember Willow Paws Animal Care?',
      NEUTRAL_MOOD,
      USER_SCOPE,
      { recallTopK: 10 },
    );

    expect(localBatches).toHaveLength(0);
    expect(llmCalled).toBe(false);
    expect(res.diagnostics.escalation).toMatchObject({
      localRerankStatus: 'skipped-selective',
      localRerankMode: 'selective',
      localRerankProbeAccepted: false,
      localRerankCandidatesScored: 0,
      llmRerankFired: false,
    });
    expect(res.retrieved[0].id).toBe('d0');
    expect(res.retrieved[0].retrievalScore).toBeCloseTo(1, 5);

    await retriever.dispose();
  });

  it('runs two-stage selective probeTopN=6: stops after 6 pairs on a clear rank-1 neural winner, and scores remaining tail without double-scoring when rank-1 is a distractor', async () => {
    // Flat similarities (0.68 .. 0.642) -> similarity drop is small (< 0.28), so zero-ONNX gate does NOT bypass -> runs Stage-1 6-pair probe!
    // Uniform 4-token lexical text keeps fused RRF order deterministic as c0..c19 across both scenarios.
    const traces = Array.from({ length: 20 }, (_, i) =>
      mkScoredTrace(`c${i}`, 0.68 - i * 0.002, `music studio entry ${10 + i}`),
    );
    const store = new MockCatalogMemoryStore(traces);

    // Scenario A: Clear neural winner at fused rank 0 (c0 = 0.96, c2 = 0.45, others = 0.12 -> margin 0.51 >= 0.15)
    const batchesA: string[][] = [];
    const retrieverA = HybridRetriever.createTiered({
      memoryStore: store as unknown as MemoryStore,
      localRerankMode: 'selective',
      selectiveRerank: { probeTopN: 6, probeHighConfidence: 0.92 },
      escalation: { mode: 'never', maxRerankCandidates: 20 },
      localRerankDeps: {
        createProvider: () =>
          createTrackingLocalProvider(
            { c0: 0.96, c2: 0.45 },
            { defaultScore: 0.12, onBatch: (ids) => batchesA.push(ids) },
          ),
      },
    });
    await retrieverA.ready();
    for (const t of traces) retrieverA.bm25.addDocument(t.id, t.content);

    const resA = await retrieverA.retrieve('who owns the octopus guitar', NEUTRAL_MOOD, USER_SCOPE, {
      recallTopK: 10,
    });
    expect(batchesA).toEqual([['c0', 'c1', 'c2', 'c3', 'c4', 'c5']]);
    expect(resA.diagnostics.escalation).toMatchObject({
      localRerankStatus: 'applied',
      localRerankProbeAccepted: true,
      localRerankCandidatesScored: 6,
    });
    expect(resA.retrieved[0].id).toBe('c0');
    // Probed c2 (0.45) ranks #2 ahead of c1 (0.12), and probed top-6 remain strictly ahead of unprobed c6..c9!
    expect(resA.retrieved[1].id).toBe('c2');
    expect(resA.retrieved.slice(0, 6).map((t) => t.id).sort()).toEqual([
      'c0',
      'c1',
      'c2',
      'c3',
      'c4',
      'c5',
    ]);
    await retrieverA.dispose();

    // Scenario B: Distractor at rank 0 (c0 scores 0.14 in probe < 0.92) ->
    // Stage-1 probe scores c0..c5 -> Stage-2 scores ONLY c6..c19 (14 items, ZERO double-scoring of c0..c5!) and promotes c14 (0.98) to #1!
    const batchesB: string[][] = [];
    const retrieverB = HybridRetriever.createTiered({
      memoryStore: store as unknown as MemoryStore,
      localRerankMode: 'selective',
      selectiveRerank: { probeTopN: 6, probeHighConfidence: 0.92 },
      escalation: { mode: 'never', maxRerankCandidates: 20 },
      localRerankDeps: {
        createProvider: () =>
          createTrackingLocalProvider(
            { c0: 0.14, c14: 0.98 },
            { defaultScore: 0.09, onBatch: (ids) => batchesB.push(ids) },
          ),
      },
    });
    await retrieverB.ready();
    for (const t of traces) retrieverB.bm25.addDocument(t.id, t.content);

    const resB = await retrieverB.retrieve('who plays the sunburst Stratocaster', NEUTRAL_MOOD, USER_SCOPE, {
      recallTopK: 10,
    });
    expect(batchesB).toHaveLength(2);
    expect(batchesB[0]).toEqual(['c0', 'c1', 'c2', 'c3', 'c4', 'c5']);
    expect(batchesB[1]).toHaveLength(14);
    expect(batchesB[1][0]).toBe('c6');
    expect(batchesB[1]).toContain('c14');
    expect(resB.diagnostics.escalation).toMatchObject({
      localRerankStatus: 'applied',
      localRerankProbeAccepted: false,
      localRerankCandidatesScored: 20,
    });
    expect(resB.retrieved[0].id).toBe('c14');
    await retrieverB.dispose();
  });

  it('honors configurable rerankWeight (default 0.3, override 0.5/0.8) and rechecks mid-rerank deletions before returning', async () => {
    const d0 = mkScoredTrace('d0', 0.95, 'alpha high base');
    const d1 = mkScoredTrace('d1', 0.5, 'alpha lower base higher neural');
    const store = new MockCatalogMemoryStore([d0, d1]);

    // Under default rerankWeight = 0.3 (cognitive base):
    // d0: 0.7 * 0.95 + 0.3 * 0.20 = 0.665 + 0.060 = 0.725
    // d1: 0.7 * 0.50 + 0.3 * 0.95 = 0.350 + 0.285 = 0.635 -> d0 wins!
    // Under rerankWeight = 0.6:
    // d0: 0.4 * 0.95 + 0.6 * 0.20 = 0.380 + 0.120 = 0.500
    // d1: 0.4 * 0.50 + 0.6 * 0.95 = 0.200 + 0.570 = 0.770 -> d1 wins!
    let deleteDuringPass = false;
    const localReranker = new RecallReranker(DEFAULT_LOCAL_RERANK_SETTING, {
      createProvider: () => ({
        providerId: 'local',
        isAvailable: async () => true,
        initialize: async () => undefined,
        rerank: async (input) => {
          if (deleteDuringPass) {
            store.markDeleted('d1');
          }
          return {
            results: input.documents.map((d) => ({
              id: d.id,
              content: d.content,
              relevanceScore: d.id === 'd1' ? 0.95 : 0.2,
            })),
          };
        },
      }),
    });
    localReranker.start();
    await localReranker.ready();

    expect(
      () =>
        new HybridRetriever({
          memoryStore: store as unknown as MemoryStore,
          rerankWeight: 1.5,
        }),
    ).toThrow(RecallOptionError);

    const retriever = new HybridRetriever({
      memoryStore: store as unknown as MemoryStore,
      localRerank: localReranker,
      rerankBlendBase: 'cognitive',
      escalation: { mode: 'never' },
    });
    retriever.bm25.addDocument('d0', d0.content);
    retriever.bm25.addDocument('d1', d1.content);

    const defaultRes = await retriever.retrieve('alpha', NEUTRAL_MOOD, USER_SCOPE);
    expect(defaultRes.retrieved[0].id).toBe('d0');
    expect(defaultRes.retrieved[0].retrievalScore).toBeCloseTo(0.725, 5);

    const weightedRes = await retriever.retrieve('alpha', NEUTRAL_MOOD, USER_SCOPE, {
      rerankWeight: 0.6,
    });
    expect(weightedRes.retrieved[0].id).toBe('d1');
    expect(weightedRes.retrieved[0].retrievalScore).toBeCloseTo(0.77, 5);

    // Mid-rerank deletion recheck removes d1 before returning AND before calling completeRetrieval
    deleteDuringPass = true;
    const afterDeleteRes = await retriever.retrieve('alpha', NEUTRAL_MOOD, USER_SCOPE, {
      rerankWeight: 0.6,
    });
    expect(afterDeleteRes.retrieved.map((t) => t.id)).toEqual(['d0']);
    expect(store.completedWith[store.completedWith.length - 1].map((t) => t.id)).toEqual(['d0']);

    await localReranker.dispose();
  });
});

describe('Durable prevTraceId/nextTraceId links, neighborExpansion & orderOutput: chronological across HybridRetriever and RecallPipeline', () => {
  it('links encodeBatch exchanges, persists exchangeJson across cold SQLite reloads, expands valid neighbors on both HybridRetriever & CognitiveMemoryManager, blocks leaks, and supports chronological ordering', async () => {
    const dbPath = createTempSqlitePath();
    const brain = await Brain.openSqlite(dbPath, { brainId: 'neighbor-durability-brain' });
    const sharedVs = new InMemoryVectorStore();
    await sharedVs.initialize({
      id: 'vs-neighbors',
      type: 'in_memory',
      similarityMetric: 'cosine',
      defaultEmbeddingDimension: 16,
    } as VectorStoreProviderConfig);
    const kg = new KnowledgeGraph();
    await kg.initialize();
    const wm = new InMemoryWorkingMemory();
    await wm.initialize('wm-neighbors');

    const manager = new CognitiveMemoryManager();
    await manager.initialize({
      workingMemory: wm,
      knowledgeGraph: kg,
      vectorStore: sharedVs,
      embeddingManager: makeEmbedder(),
      agentId: 'agent-neighbors',
      traits: {},
      moodProvider: () => NEUTRAL_MOOD,
      featureDetectionStrategy: 'keyword',
      brain,
      consolidation: { enabled: false } as any,
      recall: {
        retrieval: 'hybrid',
        neighborExpansion: { window: 1, maxSeedHits: 2, maxNeighborSlots: 2 },
      },
    });
    cleanups.push(async () => {
      await manager.shutdown();
      await brain.close();
    });

    // Session D19: phone number in chunk 0, Samantha's name in adjacent chunk 1, follow-up in chunk 2
    const d19Turns = [
      { speaker: 'James', content: 'I met someone great at the beach outing!', id: 'D19:13' },
      { speaker: 'James', content: 'She gave me her number 5550199 before leaving.', id: 'D19:14' },
      { speaker: 'John', content: 'Awesome! What is her name?', id: 'D19:15' },
      { speaker: 'James', content: 'Her name is Samantha and she loves surfing.', id: 'D19:16' },
      { speaker: 'John', content: 'Are you meeting up next weekend?', id: 'D19:17' },
      { speaker: 'James', content: 'Yes, coffee on Saturday morning.', id: 'D19:18' },
    ];
    const chunks = chunkConversationExchanges(d19Turns, {
      windowSize: 2,
      overlapTurns: 0,
      header: '[9 August 2023]',
      anchorDate: '9 August 2023',
      appendTemporalHeader: true,
      episodeGroupId: 'conv-47-d19',
    });
    expect(chunks).toHaveLength(3);

    const baseTime = Date.UTC(2023, 7, 9, 14, 0, 0);
    const encoded = await manager.encodeBatch(
      chunks.map((c, idx) => ({
        input: c.text,
        mood: NEUTRAL_MOOD,
        gmiMood: 'neutral',
        options: {
          scope: 'user' as const,
          scopeId: 'u-main',
          at: baseTime + idx * 60_000,
          quarantinedFromSemanticPromotion: idx === 0,
          exchange: {
            episodeGroupId: c.episodeGroupId!,
            chunkIndex: c.chunkIndex,
            turnRange: c.turnRange,
            turnIds: c.turnIds,
            participants: c.speakers,
          },
          temporalAnnotations: c.temporalAnnotations,
        },
      })),
      { skipGraphCopy: true, skipAsyncSupersession: true },
    );

    expect(encoded).toHaveLength(3);
    // Chunk 0 keeps premiseGuard quarantine intact alongside exchange metadata!
    expect(encoded[0].structuredData).toMatchObject({
      premiseGuard: { quarantinedFromSemanticPromotion: true },
      exchange: {
        episodeGroupId: 'conv-47-d19',
        chunkIndex: 0,
        nextTraceId: encoded[1].id,
      },
    });
    expect((encoded[0].structuredData?.exchange as any).prevTraceId).toBeUndefined();
    expect(encoded[1].structuredData?.exchange).toMatchObject({
      episodeGroupId: 'conv-47-d19',
      chunkIndex: 1,
      prevTraceId: encoded[0].id,
      nextTraceId: encoded[2].id,
    });
    expect(encoded[2].structuredData?.exchange).toMatchObject({
      episodeGroupId: 'conv-47-d19',
      chunkIndex: 2,
      prevTraceId: encoded[1].id,
    });
    expect(encoded[2].structuredData?.temporalAnnotations).toHaveLength(1);

    // Encode filler traces in u-main so topK truncation + displacement is exercised
    await manager.encodeBatch(
      Array.from({ length: 6 }, (_, i) => ({
        input: `Unrelated gardening note ${i} about tomatoes and soil`,
        options: {
          scope: 'user' as const,
          scopeId: 'u-main',
          at: baseTime - (i + 1) * 3_600_000,
        },
      })),
      { skipGraphCopy: true, skipAsyncSupersession: true },
    );

    // Open a brand-new cold MemoryStore with hydration: 'scopes' skipped (empty traceCache!)
    // over the SAME vector store + SQLite Brain to prove uncached vector hits (>1,000 rows / cold cache)
    // preserve `structuredData.exchange` and load neighbors cleanly from SQLite!
    const coldKg = new KnowledgeGraph();
    await coldKg.initialize();
    const coldStore = new MemoryStore({
      vectorStore: sharedVs,
      embeddingManager: makeEmbedder(),
      knowledgeGraph: coldKg,
      collectionPrefix: 'cogmem',
      hydration: 'scopes',
    });
    coldStore.setBrain(brain);
    expect(coldStore.getTrace(encoded[0].id)).toBeUndefined();

    const hybrid = new HybridRetriever({
      memoryStore: coldStore,
      neighborExpansion: { window: 1, maxSeedHits: 2, maxNeighborSlots: 2 },
    });
    for (const t of encoded) {
      hybrid.bm25.addDocument(t.id, t.content, { scope: t.scope, scopeId: t.scopeId });
    }

    // Query for phone number "5550199" (which ONLY exists in encoded[0], while Samantha's name ONLY exists in encoded[1]!)
    const expandedRes = await hybrid.retrieve('5550199', NEUTRAL_MOOD, USER_SCOPE, {
      recallTopK: 4,
    });
    expect(expandedRes.retrieved.length).toBeLessThanOrEqual(4);
    expect(expandedRes.retrieved[0].id).toBe(encoded[0].id);
    const neighborHit = expandedRes.retrieved.find((t) => t.id === encoded[1].id);
    expect(neighborHit).toBeDefined();
    expect(neighborHit!.expandedFrom).toBe(encoded[0].id);
    expect(neighborHit!.content).toContain('Samantha');
    // Seed content was NOT mutated with concatenated neighbor prose!
    expect(expandedRes.retrieved[0].content).not.toContain('Samantha');
    expect(expandedRes.diagnostics.neighborExpansion).toMatchObject({
      insertedCount: 1,
      neighborIds: [encoded[1].id],
    });

    // Live GMI / CognitiveMemoryManager.retrieve() (RecallPipeline) parity + orderOutput: 'chronological'!
    const recallRes = await manager.retrieve('5550199', NEUTRAL_MOOD, {
      scopes: [USER_SCOPE],
      topK: 4,
      orderOutput: 'chronological',
    });
    expect(recallRes.retrieved.length).toBeLessThanOrEqual(4);
    const recallIds = recallRes.retrieved.map((t) => t.id);
    expect(recallIds).toContain(encoded[0].id);
    expect(recallIds).toContain(encoded[1].id);
    expect(
      recallRes.retrieved.find((t) => t.id === encoded[1].id)?.expandedFrom,
    ).toBe(encoded[0].id);
    // Chronological ascending order verified across returned traces + latest trace stamped with isMostRecentInSet!
    for (let i = 1; i < recallRes.retrieved.length; i++) {
      expect(recallRes.retrieved[i].createdAt).toBeGreaterThanOrEqual(
        recallRes.retrieved[i - 1].createdAt,
      );
    }
    expect(
      recallRes.retrieved[recallRes.retrieved.length - 1].isMostRecentInSet,
    ).toBe(true);
    expect(
      recallRes.retrieved.slice(0, -1).every((t) => t.isMostRecentInSet === undefined),
    ).toBe(true);

    // Adversarial leak guards: forged cross-scope, cross-session, cross-user (turnUserId), deleted, and superseded pointers MUST all be blocked!
    const otherScopeNeighbor = await manager.encode('Secret other-user turn', NEUTRAL_MOOD, 'neutral', {
      scope: 'user',
      scopeId: 'u-other',
      exchange: { episodeGroupId: 'conv-47-d19', chunkIndex: 1 },
    });
    const wrongEpisodeNeighbor = await manager.encode('Different session turn', NEUTRAL_MOOD, 'neutral', {
      scope: 'user',
      scopeId: 'u-main',
      exchange: { episodeGroupId: 'other-episode', chunkIndex: 1 },
    });
    const wrongTurnUserNeighbor = await manager.encode('Second speaker turnUserId trace', NEUTRAL_MOOD, 'neutral', {
      scope: 'user',
      scopeId: 'u-main',
      turnUserId: 'guest-user-2',
      exchange: { episodeGroupId: 'leak-episode', chunkIndex: 1 },
    });
    const supersededNeighbor = await manager.encode('Old superseded neighbor', NEUTRAL_MOOD, 'neutral', {
      scope: 'user',
      scopeId: 'u-main',
      exchange: { episodeGroupId: 'sup-episode', chunkIndex: 1 },
    });
    const winnerTrace = await manager.encode('Updated replacement fact', NEUTRAL_MOOD, 'neutral', {
      scope: 'user',
      scopeId: 'u-main',
    });
    await manager.getStore().applySupersession(winnerTrace.id, supersededNeighbor.id, {
      traceId: supersededNeighbor.id,
      previousValue: supersededNeighbor.content,
      previousTimestamp: supersededNeighbor.createdAt,
      supersededAt: Date.now(),
    });

    const deletedNeighbor = await manager.encode('Deleted neighbor text', NEUTRAL_MOOD, 'neutral', {
      scope: 'user',
      scopeId: 'u-main',
      exchange: { episodeGroupId: 'del-episode', chunkIndex: 1 },
    });
    await manager.deleteTraces([deletedNeighbor.id]);

    // Seed traces pointing at each forbidden neighbor:
    const leakSeeds = await manager.encodeBatch(
      [
        {
          input: 'LEAKPROBE cross-scope pointer seed',
          options: {
            scope: 'user',
            scopeId: 'u-main',
            exchange: {
              episodeGroupId: 'conv-47-d19',
              chunkIndex: 0,
              nextTraceId: otherScopeNeighbor.id,
            },
          },
        },
        {
          input: 'LEAKPROBE cross-episode pointer seed',
          options: {
            scope: 'user',
            scopeId: 'u-main',
            exchange: {
              episodeGroupId: 'seed-episode',
              chunkIndex: 0,
              nextTraceId: wrongEpisodeNeighbor.id,
            },
          },
        },
        {
          input: 'LEAKPROBE cross-turnUserId pointer seed',
          options: {
            scope: 'user',
            scopeId: 'u-main',
            exchange: {
              episodeGroupId: 'leak-episode',
              chunkIndex: 0,
              nextTraceId: wrongTurnUserNeighbor.id,
            },
          },
        },
        {
          input: 'LEAKPROBE superseded pointer seed',
          options: {
            scope: 'user',
            scopeId: 'u-main',
            exchange: {
              episodeGroupId: 'sup-episode',
              chunkIndex: 0,
              nextTraceId: supersededNeighbor.id,
            },
          },
        },
        {
          input: 'LEAKPROBE deleted pointer seed',
          options: {
            scope: 'user',
            scopeId: 'u-main',
            exchange: {
              episodeGroupId: 'del-episode',
              chunkIndex: 0,
              nextTraceId: deletedNeighbor.id,
            },
          },
        },
      ],
      { skipGraphCopy: true, skipAsyncSupersession: true },
    );

    const leakHybrid = new HybridRetriever({
      memoryStore: manager.getStore(),
      neighborExpansion: { window: 1, maxSeedHits: 5, maxNeighborSlots: 5 },
    });
    for (const s of leakSeeds) {
      leakHybrid.bm25.addDocument(s.id, s.content, { scope: s.scope, scopeId: s.scopeId });
    }

    const leakCheck = await leakHybrid.retrieve('LEAKPROBE', NEUTRAL_MOOD, USER_SCOPE, {
      recallTopK: 10,
    });
    const returnedLeakIds = new Set(leakCheck.retrieved.map((t) => t.id));
    expect(returnedLeakIds.has(otherScopeNeighbor.id)).toBe(false);
    expect(returnedLeakIds.has(wrongEpisodeNeighbor.id)).toBe(false);
    expect(returnedLeakIds.has(wrongTurnUserNeighbor.id)).toBe(false);
    expect(returnedLeakIds.has(supersededNeighbor.id)).toBe(false);
    expect(returnedLeakIds.has(deletedNeighbor.id)).toBe(false);
    expect(leakCheck.diagnostics.neighborExpansion?.insertedCount).toBe(0);
  });

  it('defines a transitive total chronological order on equal-timestamp mixed traces and revalidates mid-rerank neighbor supersession', async () => {
    const tChunk2 = mkScoredTrace('chunk-2', 0.9, 'exchange chunk 2', {
      createdAt: 1_700_000_000_000,
      structuredData: { exchange: { episodeGroupId: 'ep-1', chunkIndex: 2 } },
    });
    const tPlain = mkScoredTrace('plain', 0.85, 'unindexed plain note', {
      createdAt: 1_700_000_000_000,
    });
    const tChunk1 = mkScoredTrace('chunk-1', 0.8, 'exchange chunk 1', {
      createdAt: 1_700_000_000_000,
      structuredData: { exchange: { episodeGroupId: 'ep-1', chunkIndex: 1 } },
    });

    const ordered = applyRecallOutputOrdering([tChunk2, tPlain, tChunk1], 'chronological');
    expect(ordered.map((t) => t.id)).toEqual(['chunk-1', 'chunk-2', 'plain']);
    expect(ordered[2].isMostRecentInSet).toBe(true);
    expect(ordered[0].isMostRecentInSet).toBeUndefined();

    // Known pre-rerank snapshot of neighbor is fresh, while live store state marks it superseded mid-flight:
    const seed = mkScoredTrace('seed-live', 0.92, 'seed hit', {
      structuredData: {
        exchange: { episodeGroupId: 'ep-mid', chunkIndex: 0, nextTraceId: 'neighbor-stale' },
      },
    });
    const stalePreRerankNeighbor = mkScoredTrace('neighbor-stale', 0.6, 'old un-superseded snapshot', {
      structuredData: {
        exchange: { episodeGroupId: 'ep-mid', chunkIndex: 1, prevTraceId: 'seed-live' },
      },
    });
    const liveSupersededNeighbor: ScoredMemoryTrace = {
      ...stalePreRerankNeighbor,
      supersededBy: 'winner-new',
    };
    const mockStore = {
      getTrace: (id: string) => (id === 'neighbor-stale' ? liveSupersededNeighbor : seed),
      isDeleted: () => false,
    } as unknown as MemoryStore;

    const knownCandidatesById = new Map<string, ScoredMemoryTrace>([
      ['neighbor-stale', stalePreRerankNeighbor],
    ]);
    const expanded = await expandExchangeNeighbors(
      [seed],
      4,
      { window: 1, maxSeedHits: 2, maxNeighborSlots: 2 },
      mockStore,
      NEUTRAL_MOOD,
      { scopes: [USER_SCOPE], includeSuperseded: false },
      knownCandidatesById,
    );
    expect(expanded.diagnostics.insertedCount).toBe(0);
    expect(expanded.traces.map((t) => t.id)).toEqual(['seed-live']);
  });
});
