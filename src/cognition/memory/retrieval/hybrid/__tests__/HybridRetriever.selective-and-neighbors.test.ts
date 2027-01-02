import { afterEach, describe, expect, it, vi } from 'vitest';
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
import { RecallPipeline } from '../../recall/pipeline.js';
import { isEligibleForRecall } from '../../recall/eligibility.js';
import { scopeAndFilterSql } from '../../recall/legs/exactWords.js';
import { admitSupplied } from '../../recall/supplied.js';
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
    expect(batchesB[1]).toEqual(Array.from({ length: 14 }, (_, i) => `c${i + 6}`));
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
      at: baseTime - 24 * 3_600_000,
      exchange: { episodeGroupId: 'other-episode', chunkIndex: 1 },
    });
    const wrongTurnUserNeighbor = await manager.encode('Second speaker turnUserId trace', NEUTRAL_MOOD, 'neutral', {
      scope: 'user',
      scopeId: 'u-main',
      at: baseTime - 24 * 3_600_000,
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

    // Higher-ranked seed's eligible neighbor already sitting at the tail of `working` MUST NOT be evicted by a lower-ranked seed,
    // and progressive seed protection lets Seed #1 displace an unexpanded lower-ranked tail seed when `maxTotalTraces <= maxSeedHits`.
    const s1 = mkScoredTrace('mt-0001', 0.95, 'Can you check who holds harbor locker tag HX9941?', {
      structuredData: {
        exchange: { episodeGroupId: 'ep-tail', chunkIndex: 0, nextTraceId: 'mt-0002' },
      },
    });
    const s1NeighborAtTail = mkScoredTrace('mt-0002', 0.62, 'Locker tag belong-record: Samantha Chen on Pier 7.', {
      structuredData: {
        exchange: { episodeGroupId: 'ep-tail', chunkIndex: 1, prevTraceId: 'mt-0001', nextTraceId: 'mt-0003' },
      },
    });
    const s2NeighborOutside = mkScoredTrace('mt-0003', 0.58, 'Garden note 0: row 0 was weeded.', {
      structuredData: {
        exchange: { episodeGroupId: 'ep-tail', chunkIndex: 2, prevTraceId: 'mt-0002', nextTraceId: 'mt-0004' },
      },
    });
    const s2 = mkScoredTrace('mt-0004', 0.81, 'Noted.', {
      structuredData: {
        exchange: { episodeGroupId: 'ep-tail', chunkIndex: 3, prevTraceId: 'mt-0003', nextTraceId: 'mt-0005' },
      },
    });
    const fillerTail = mkScoredTrace('mt-0005', 0.72, 'Garden note 1: row 1 was weeded.', {
      structuredData: {
        exchange: { episodeGroupId: 'ep-tail', chunkIndex: 4, prevTraceId: 'mt-0004', nextTraceId: 'mt-0006' },
      },
    });
    const extraOutside = mkScoredTrace('mt-0006', 0.4, 'Noted again.', {
      structuredData: {
        exchange: { episodeGroupId: 'ep-tail', chunkIndex: 5, prevTraceId: 'mt-0005' },
      },
    });
    const byId = new Map<string, ScoredMemoryTrace>([
      ['mt-0001', s1],
      ['mt-0002', s1NeighborAtTail],
      ['mt-0003', s2NeighborOutside],
      ['mt-0004', s2],
      ['mt-0005', fillerTail],
      ['mt-0006', extraOutside],
    ]);
    const tailProtectStore = {
      getTrace: (id: string) => byId.get(id),
      isDeleted: () => false,
    } as unknown as MemoryStore;

    const tailProtected = await expandExchangeNeighbors(
      [s1, s2, fillerTail, s1NeighborAtTail],
      4,
      { window: 1, maxSeedHits: 2, maxNeighborSlots: 2 },
      tailProtectStore,
      NEUTRAL_MOOD,
      { scopes: [USER_SCOPE], includeSuperseded: false },
      byId,
    );
    expect(tailProtected.traces.map((t) => t.id)).toEqual([
      'mt-0001',
      'mt-0004',
      'mt-0005',
      'mt-0002',
    ]);

    const tailProtectedEvictsUnlinkedMiddle = await expandExchangeNeighbors(
      [s1, s2, extraOutside, s1NeighborAtTail],
      4,
      { window: 1, maxSeedHits: 2, maxNeighborSlots: 2 },
      tailProtectStore,
      NEUTRAL_MOOD,
      { scopes: [USER_SCOPE], includeSuperseded: false },
      byId,
    );
    expect(tailProtectedEvictsUnlinkedMiddle.traces.map((t) => t.id)).toEqual([
      'mt-0001',
      'mt-0004',
      'mt-0003',
      'mt-0002',
    ]);

    // When all 4 items are candidate seeds and `maxSeedHits: 4` === `maxTotalTraces: 4`, Seed #1 still displaces the rank-4 tail seed:
    const s1OutsideOnly = await expandExchangeNeighbors(
      [s1, s2, fillerTail, extraOutside],
      4,
      { window: 1, maxSeedHits: 4, maxNeighborSlots: 2 },
      tailProtectStore,
      NEUTRAL_MOOD,
      { scopes: [USER_SCOPE], includeSuperseded: false },
      byId,
    );
    expect(s1OutsideOnly.traces.map((t) => t.id)).toContain('mt-0001');
    expect(s1OutsideOnly.traces.map((t) => t.id)).toContain('mt-0002');
    expect(s1OutsideOnly.traces).toHaveLength(4);

    // When a seed's `prevTraceId` is missing (`mt-0001`) while its `nextTraceId` (`mt-0003`) is already at the tail,
    // inserting `prevTraceId` evicts middle filler (`mt-0005`) rather than the seed's in-window `nextTraceId`:
    const prevMissingNextAtTail = await expandExchangeNeighbors(
      [s1NeighborAtTail, fillerTail, s2NeighborOutside],
      3,
      { window: 1, maxSeedHits: 3, maxNeighborSlots: 1 },
      tailProtectStore,
      NEUTRAL_MOOD,
      { scopes: [USER_SCOPE], includeSuperseded: false },
      byId,
    );
    expect(prevMissingNextAtTail.traces.map((t) => t.id)).toEqual([
      'mt-0002',
      'mt-0001',
      'mt-0003',
    ]);
  });

  it('calibrates single-slot and top-10 sparse reserves, probes reservedSparseIds in selective mode, forwards shortened tail budgets, runs split refinement on accepted probes, honors normalizeUnrerankedScores:false, and surfaces localRerank telemetry', async () => {
    // 1. Single-slot (recallTopK: 1): dual-leg rank-1 winner MUST NOT be displaced by a BM25-only reserve hit
    const dualWinner = mkScoredTrace('dual-1', 0.91, 'harbor beacon calibration code');
    const bm25Only2 = mkScoredTrace('bm25-only-2', 0.35, 'calibration code backup note');
    const singleSlotStore = new MockCatalogMemoryStore([dualWinner], [bm25Only2]);
    const singleSlotRetriever = new HybridRetriever({
      memoryStore: singleSlotStore as unknown as MemoryStore,
    });
    singleSlotRetriever.bm25.addDocument(dualWinner.id, dualWinner.content);
    singleSlotRetriever.bm25.addDocument(bm25Only2.id, bm25Only2.content);

    const k1Res = await singleSlotRetriever.retrieve('calibration code', NEUTRAL_MOOD, USER_SCOPE, {
      recallTopK: 1,
      normalizeUnrerankedScores: true,
    });
    expect(k1Res.retrieved.map((t) => t.id)).toEqual(['dual-1']);

    // 2. recallTopK: 10 on timed-out / unreranked path retains all 5 reserved sparse-only hits behind top-5 dense winners,
    // and normalizes bestRrf against the highest retained candidate when merged[0] is an unhydrated cold BM25 hit!
    const dense15 = Array.from({ length: 15 }, (_, i) =>
      mkScoredTrace(`d-top10-${i}`, 0.88 - i * 0.01, `semantic memory item ${i}`),
    );
    const sparse5 = Array.from({ length: 5 }, (_, i) =>
      mkScoredTrace(`s-res-${i}`, 0.2, `exacttoken7788 match record ${i}`),
    );
    const top10Store = new MockCatalogMemoryStore(dense15, sparse5);
    const timeoutRetriever = HybridRetriever.createTiered({
      memoryStore: top10Store as unknown as MemoryStore,
      escalation: { mode: 'never', localRerankTimeoutMs: 25, maxRerankCandidates: 20 },
      localRerankDeps: {
        createProvider: () => createTrackingLocalProvider({}, { stall: true }),
      },
    });
    await timeoutRetriever.ready();
    // Unhydrated cold BM25 rank-1 hit that misses `loadTracesForRecall`: must not deflate `bestRrf`!
    timeoutRetriever.bm25.addDocument(
      'cold-rejected-bm25-head',
      'exacttoken7788 exacttoken7788 exacttoken7788 exacttoken7788',
    );
    for (const s of sparse5) timeoutRetriever.bm25.addDocument(s.id, s.content);

    const top10TimeoutRes = await timeoutRetriever.retrieve('exacttoken7788', NEUTRAL_MOOD, USER_SCOPE, {
      recallTopK: 10,
      denseWeight: 0.25,
      sparseWeight: 0.75,
      normalizeUnrerankedScores: true,
    });
    expect(top10TimeoutRes.diagnostics.escalation?.localRerankStatus).toBe('timeout');
    expect(top10TimeoutRes.retrieved).toHaveLength(10);
    expect(top10TimeoutRes.retrieved[0].retrievalScore).toBeCloseTo(1.0, 6);
    for (const s of sparse5) {
      expect(top10TimeoutRes.retrieved.map((t) => t.id)).toContain(s.id);
    }
    await timeoutRetriever.dispose();

    // 3. Stage-1 selective probe includes `reservedSparseIds` alongside `probeTopN` before early stop!
    const probeBatches: string[][] = [];
    const selectiveSparseRetriever = HybridRetriever.createTiered({
      memoryStore: top10Store as unknown as MemoryStore,
      localRerankMode: 'selective',
      selectiveRerank: { probeTopN: 6, probeHighConfidence: 0.92, probeMinMargin: 0.1 },
      escalation: { mode: 'never', maxRerankCandidates: 20 },
      rerankWeight: 0.7,
      localRerankDeps: {
        createProvider: () => ({
          providerId: 'local',
          isAvailable: async () => true,
          initialize: async () => undefined,
          rerank: async (input) => {
            probeBatches.push(input.documents.map((d) => d.id));
            return {
              results: input.documents.map((d) => ({
                id: d.id,
                content: d.content,
                relevanceScore:
                  d.id === 's-res-2' ? 0.99 : d.id === 'd-top10-0' ? 0.35 : 0.1,
              })),
              diagnostics: {
                modelId: 'mock-local',
                providerId: 'local',
                latencyMs: 5,
                documentsProcessed: input.documents.length,
                providerMetrics: {
                  forwardPasses: 1,
                  pairsScored: input.documents.length,
                  queueMs: 0.5,
                  tokenizeMs: 1.2,
                  inferenceMs: 3.1,
                  ipcMs: 0.2,
                  workerRssBytes: 98_765_432,
                },
              },
            };
          },
        }),
      },
    });
    await selectiveSparseRetriever.ready();
    for (const s of sparse5) selectiveSparseRetriever.bm25.addDocument(s.id, s.content);

    const selectiveSparseRes = await selectiveSparseRetriever.retrieve(
      'exacttoken7788 record',
      NEUTRAL_MOOD,
      USER_SCOPE,
      { recallTopK: 10 },
    );
    // Stage-1 probe batch included top-6 dense PLUS all 5 reserved sparse hits (11 total) and accepted early!
    expect(probeBatches).toHaveLength(1);
    expect(probeBatches[0]).toContain('s-res-2');
    expect(selectiveSparseRes.retrieved[0].id).toBe('s-res-2');
    expect(selectiveSparseRes.diagnostics.localRerank).toMatchObject({
      status: 'applied',
      mode: 'selective',
      candidatesScored: 11,
      probeScored: 11,
      forwardPasses: 1,
      tokenizeMs: 1.2,
      inferenceMs: 3.1,
      workerRssBytes: 98_765_432,
    });
    await selectiveSparseRetriever.dispose();

    // 4. Shortened tail budget is forwarded into `RecallReranker.rerank()` (aborting abandoned tail pass on time)
    const seenTimeouts: Array<number | undefined> = [];
    const seenSignals: Array<AbortSignal | undefined> = [];
    const tailBudgetRetriever = HybridRetriever.createTiered({
      memoryStore: new MockCatalogMemoryStore(dense15) as unknown as MemoryStore,
      localRerankMode: 'selective',
      selectiveRerank: { probeTopN: 4, probeHighConfidence: 0.95 },
      escalation: { mode: 'never', localRerankTimeoutMs: 120, maxRerankCandidates: 12 },
      localRerankDeps: {
        createProvider: () => ({
          providerId: 'local',
          isAvailable: async () => true,
          initialize: async () => undefined,
          rerank: async (input, cfg) => {
            seenTimeouts.push(cfg.timeoutMs);
            const sig = (cfg.params?.signal as AbortSignal | undefined) ?? cfg.signal;
            seenSignals.push(sig);
            if (seenTimeouts.length === 1) {
              await new Promise((r) => setTimeout(r, 65));
              return {
                results: input.documents.map((d) => ({
                  id: d.id,
                  content: d.content,
                  relevanceScore: 0.4,
                })),
              };
            }
            // Stage-2 tail stalls until inner RecallReranker deadline aborts its signal
            return new Promise((_resolve, reject) => {
              sig?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
                once: true,
              });
            });
          },
        }),
      },
    });
    await tailBudgetRetriever.ready();
    const tailBudgetOut = await tailBudgetRetriever.retrieve('query', NEUTRAL_MOOD, USER_SCOPE, {
      recallTopK: 6,
    });
    expect(tailBudgetOut.diagnostics.escalation?.localRerankStatus).toBe('timeout');
    expect(seenTimeouts).toHaveLength(2);
    expect(seenTimeouts[0]).toBe(120);
    expect(seenTimeouts[1]!).toBeLessThan(80);
    await new Promise((r) => setTimeout(r, 30));
    expect(seenSignals[1]?.aborted).toBe(true);
    await tailBudgetRetriever.dispose();

    // 5. Split refinement runs on accepted selective probe under `escalation.mode: 'always'` when no LLM replaces local scores
    const splitTraces = Array.from({ length: 10 }, (_, i) =>
      mkScoredTrace(
        `sp-${i}`,
        0.66 - i * 0.005,
        i === 3
          ? 'Irrelevant opening sentence about weather and clouds. Exact answer sentence naming Orion Studio!'
          : `Filler entry ${i} about general schedules.`,
      ),
    );
    const splitRetriever = new HybridRetriever({
      memoryStore: new MockCatalogMemoryStore(splitTraces) as unknown as MemoryStore,
      localRerank: DEFAULT_LOCAL_RERANK_SETTING,
      localRerankMode: 'selective',
      selectiveRerank: { probeTopN: 4, probeHighConfidence: 0.9 },
      splitAmbiguousThreshold: 0.5,
      escalation: { mode: 'always', maxRerankCandidates: 10 },
      localRerankDeps: {
        createProvider: () => ({
          providerId: 'local',
          isAvailable: async () => true,
          initialize: async () => undefined,
          rerank: async (input) => ({
            results: input.documents.map((d) => ({
              id: d.id,
              content: d.content,
              relevanceScore: d.content.includes('Orion Studio!')
                ? d.content.includes('Irrelevant opening')
                  ? 0.25
                  : 0.92
                : d.id === 'sp-0'
                  ? 0.96
                  : 0.3,
            })),
          }),
        }),
      },
    });
    splitRetriever.start();
    await splitRetriever.ready();
    const splitRes = await splitRetriever.retrieve('Orion Studio', NEUTRAL_MOOD, USER_SCOPE, {
      recallTopK: 6,
    });
    expect(splitRes.diagnostics.escalation).toMatchObject({
      localRerankStatus: 'applied',
      localRerankProbeAccepted: true,
      splitFired: true,
    });
    await splitRetriever.dispose();

    // 6. `normalizeUnrerankedScores: false` explicitly preserves raw retrievalScore on selective bypass,
    // and invalid `localRerankMode` values are rejected with RecallOptionError
    const singleRaw = mkScoredTrace('raw-only', 0.23, 'single trace score check');
    const rawBypassRetriever = HybridRetriever.createTiered({
      memoryStore: new MockCatalogMemoryStore([singleRaw]) as unknown as MemoryStore,
      localRerankMode: 'selective',
      localRerankDeps: {
        createProvider: () => createTrackingLocalProvider({}),
      },
    });
    await rawBypassRetriever.ready();
    const rawPreserved = await rawBypassRetriever.retrieve('single trace', NEUTRAL_MOOD, USER_SCOPE, {
      recallTopK: 5,
      normalizeUnrerankedScores: false,
    });
    expect(rawPreserved.diagnostics.escalation?.localRerankStatus).toBe('skipped-selective');
    expect(rawPreserved.retrieved[0].retrievalScore).toBeCloseTo(0.23, 6);

    await expect(
      rawBypassRetriever.retrieve('single trace', NEUTRAL_MOOD, USER_SCOPE, {
        localRerankMode: 'off' as 'always',
      }),
    ).rejects.toBeInstanceOf(RecallOptionError);
    await rawBypassRetriever.dispose();
  });

  it('reconciles warm cached neighbors against durable Brain supersession, hydrates cold vector-only neighbors by ID without a Brain, and preserves row/vector version consistency', async () => {
    // 1. Warm cached neighbor superseded by another process/store sharing the same SQLite Brain
    const sqlitePath = createTempSqlitePath();
    const brainA = await Brain.openSqlite(sqlitePath);
    const brainB = await Brain.openSqlite(sqlitePath);
    cleanups.push(async () => {
      await brainB.close();
      await brainA.close();
    });

    const vsA = new InMemoryVectorStore();
    await vsA.initialize({ id: 'vs-a', type: 'in_memory' } as VectorStoreProviderConfig);
    const kgA = new KnowledgeGraph();
    await kgA.initialize();
    const storeA = new MemoryStore({
      vectorStore: vsA,
      embeddingManager: makeEmbedder(),
      knowledgeGraph: kgA,
      collectionPrefix: 'cogmem',
    });
    storeA.setBrain(brainA);

    const vsB = new InMemoryVectorStore();
    await vsB.initialize({ id: 'vs-b', type: 'in_memory' } as VectorStoreProviderConfig);
    const kgB = new KnowledgeGraph();
    await kgB.initialize();
    const storeB = new MemoryStore({
      vectorStore: vsB,
      embeddingManager: makeEmbedder(),
      knowledgeGraph: kgB,
      collectionPrefix: 'cogmem',
    });
    storeB.setBrain(brainB);

    const t1 = mkScoredTrace('warm-seed-1', 0.9, 'Ticket ALPHA9910 opened on Tuesday.', {
      structuredData: {
        exchange: { episodeGroupId: 'ep-shared', chunkIndex: 0, nextTraceId: 'warm-neighbor-2' },
      },
    });
    const t2 = mkScoredTrace('warm-neighbor-2', 0.6, 'Old assigned owner was Bob.', {
      structuredData: {
        exchange: { episodeGroupId: 'ep-shared', chunkIndex: 1, prevTraceId: 'warm-seed-1' },
      },
    });
    const tReplacement = mkScoredTrace('warm-winner-3', 0.85, 'Assigned owner updated to Clara.');
    await storeA.store(t1);
    await storeA.store(t2);
    await storeB.store(t2);
    await storeB.store(tReplacement);

    // Confirm T2 is warm and unsuperseded in storeA's local cache before storeB supersedes it in SQLite
    expect(storeA.getTrace('warm-neighbor-2')?.supersededBy).toBeUndefined();
    await storeB.applySupersession('warm-winner-3', 'warm-neighbor-2', {
      traceId: 'warm-neighbor-2',
      previousValue: t2.content,
      previousTimestamp: t2.createdAt,
      supersededAt: Date.now(),
    });

    const warmCheckRetriever = new HybridRetriever({
      memoryStore: storeA,
      neighborExpansion: { window: 1, maxSeedHits: 2, maxNeighborSlots: 2 },
    });
    warmCheckRetriever.bm25.addDocument(t1.id, t1.content, { scope: t1.scope, scopeId: t1.scopeId });
    const warmRes = await warmCheckRetriever.retrieve('ALPHA9910', NEUTRAL_MOOD, USER_SCOPE, {
      recallTopK: 4,
    });
    expect(warmRes.retrieved.map((t) => t.id)).not.toContain('warm-neighbor-2');

    // 2. Row/vector version consistency: if a vector document holds newer text from a failed write while
    // the durable row holds older text + exchange links, uncached `query` and `getByScope` keep the consistent row version!
    await vsA.upsert('cogmem_user_u-main', [
      {
        id: 'warm-seed-1',
        textContent: 'Mismatched newer dialogue from partial vector write',
        embedding: deterministicEmbedding('ALPHA9910'),
        metadata: {
          type: 'episodic',
          scope: 'user',
          scopeId: 'u-main',
          createdAt: t1.createdAt + 99_000,
          isActive: 1,
          encodingStrength: 0.7,
          stability: 3_600_000,
          retrievalCount: 0,
          lastAccessedAt: t1.createdAt,
          accessCount: 0,
          emotionalValence: 0,
          emotionalArousal: 0,
          emotionalIntensity: 0,
          confidence: 0.9,
          sourceType: 'user_statement',
          tags: '',
          entities: '',
        },
      },
    ]);
    const coldConsistentKg = new KnowledgeGraph();
    await coldConsistentKg.initialize();
    const coldConsistentStore = new MemoryStore({
      vectorStore: vsA,
      embeddingManager: makeEmbedder(),
      knowledgeGraph: coldConsistentKg,
      collectionPrefix: 'cogmem',
      hydration: 'scopes',
    });
    coldConsistentStore.setBrain(brainA);
    const consistentQuery = await coldConsistentStore.query('ALPHA9910', NEUTRAL_MOOD, {
      scopes: [USER_SCOPE],
      topK: 4,
    });
    const hydratedSeed = consistentQuery.scored.find((t) => t.id === 'warm-seed-1');
    expect(hydratedSeed?.content).toBe('Ticket ALPHA9910 opened on Tuesday.');
    expect(hydratedSeed?.createdAt).toBe(t1.createdAt);

    // 3. Cold vector-only neighbor hydration WITHOUT a Brain when neighbor lies outside `topK * 2`!
    const sharedVecOnly = new InMemoryVectorStore();
    await sharedVecOnly.initialize({ id: 'vec-only', type: 'in_memory' } as VectorStoreProviderConfig);
    const writerKg = new KnowledgeGraph();
    await writerKg.initialize();
    const vecWriter = new MemoryStore({
      vectorStore: sharedVecOnly,
      embeddingManager: makeEmbedder(),
      knowledgeGraph: writerKg,
      collectionPrefix: 'veconly',
    });
    const vSeed = mkScoredTrace('vo-seed', 0.9, 'locker badge ZETA4412 found near dock', {
      structuredData: {
        exchange: { episodeGroupId: 'ep-veconly', chunkIndex: 0, nextTraceId: 'vo-neighbor' },
      },
    });
    const vNeighbor = mkScoredTrace('vo-neighbor', 0.4, 'Badge belongs to Dr. Evelyn Park.', {
      structuredData: {
        exchange: { episodeGroupId: 'ep-veconly', chunkIndex: 1, prevTraceId: 'vo-seed' },
      },
    });
    await vecWriter.store(vSeed);
    await vecWriter.store(vNeighbor);
    for (let i = 0; i < 12; i++) {
      await vecWriter.store(
        mkScoredTrace(`vo-filler-${i}`, 0.8, `locker badge ZETA4412 duplicate report ${i}`),
      );
    }

    const coldVecKg = new KnowledgeGraph();
    await coldVecKg.initialize();
    const coldVecReader = new MemoryStore({
      vectorStore: sharedVecOnly,
      embeddingManager: makeEmbedder(),
      knowledgeGraph: coldVecKg,
      collectionPrefix: 'veconly',
    });
    expect(coldVecReader.getTrace('vo-neighbor')).toBeUndefined();
    const vecOnlyHybrid = new HybridRetriever({
      memoryStore: coldVecReader,
      neighborExpansion: { window: 1, maxSeedHits: 2, maxNeighborSlots: 2 },
    });
    vecOnlyHybrid.bm25.addDocument(vSeed.id, vSeed.content, { scope: 'user', scopeId: 'u-main' });
    const vecOnlyOut = await vecOnlyHybrid.retrieve('ZETA4412 dock', NEUTRAL_MOOD, USER_SCOPE, {
      recallTopK: 2,
      overFetchMultiplier: 1,
    });
    const loadedVecNeighbor = vecOnlyOut.retrieved.find((t) => t.id === 'vo-neighbor');
    expect(loadedVecNeighbor).toBeDefined();
    expect(loadedVecNeighbor?.content).toContain('Dr. Evelyn Park');
    expect(loadedVecNeighbor?.expandedFrom).toBe('vo-seed');
  });

  it('packs chronological prompts in relevance order first, keeps top-5 reinforcement & graph seeds on unexpanded winners, excludes near-duplicate neighbors, defers dense co-activation, and validates per-call neighborExpansion', async () => {
    const sqlitePath = createTempSqlitePath();
    const brain = await Brain.openSqlite(sqlitePath);
    const vs = new InMemoryVectorStore();
    await vs.initialize({ id: 'vs-mgr-chron', type: 'in_memory' } as VectorStoreProviderConfig);
    const kg = new KnowledgeGraph();
    await kg.initialize();
    const wm = new InMemoryWorkingMemory();
    await wm.initialize('wm-chron', { maxSlots: 12 });

    const manager = new CognitiveMemoryManager();
    await manager.initialize({
      vectorStore: vs,
      workingMemory: wm,
      knowledgeGraph: kg,
      embeddingManager: makeEmbedder(),
      agentId: 'agent-chron',
      traits: {},
      moodProvider: () => NEUTRAL_MOOD,
      featureDetectionStrategy: 'keyword',
      collectionPrefix: 'cogmem',
      brain,
      graph: { disabled: false },
      recall: {
        retrieval: 'hybrid',
        neighborExpansion: { window: 1, maxSeedHits: 2, maxNeighborSlots: 2 },
      },
    });
    cleanups.push(async () => {
      await manager.shutdown();
      await brain.close();
    });

    // Per-call invalid neighborExpansion `{ window: 2 }` must throw RecallOptionError on manager.retrieve()
    await expect(
      manager.retrieve('anything', NEUTRAL_MOOD, {
        scopes: [USER_SCOPE],
        neighborExpansion: { window: 2 as 1 },
      }),
    ).rejects.toBeInstanceOf(RecallOptionError);

    const base = Date.UTC(2026, 5, 1, 12, 0, 0);
    // Encode 8 older low-relevance filler notes (long enough that 10 traces exceed a tight 420-token budget)
    for (let i = 0; i < 8; i++) {
      await manager.encode(
        `Historical archive entry ${i}: general harbor maintenance notes on ropes, buoys, and routine dock painting across pier sections.`,
        NEUTRAL_MOOD,
        'neutral',
        {
          scope: 'user',
          scopeId: 'u-main',
          at: base + i * 60_000,
        },
      );
    }
    // Encode newest high-relevance target exchange + near-duplicate neighbor test
    const newestSeed = await manager.encode(
      'CRITICAL KEYWORD9988: Emergency vault combination updated to 7319-DELTA at Sunset Harbor.',
      NEUTRAL_MOOD,
      'neutral',
      {
        scope: 'user',
        scopeId: 'u-main',
        at: base + 50 * 60_000,
        exchange: { episodeGroupId: 'ep-chron', chunkIndex: 0 },
      },
    );
    const newestFollowup = await manager.encode(
      'Authorized vault custodian is Captain Miriam Vale.',
      NEUTRAL_MOOD,
      'neutral',
      {
        scope: 'user',
        scopeId: 'u-main',
        at: base + 51 * 60_000,
        exchange: { episodeGroupId: 'ep-chron', chunkIndex: 1, prevTraceId: newestSeed.id },
      },
    );

    // Tight prompt budget (~380 tokens): chronological mode MUST pack relevance winners first (keeping newestSeed + newestFollowup!)
    // rather than filling the budget with the 2026-06-01 oldest archive entries and truncating the newest answer!
    const assembled = await manager.assembleForPrompt(
      'What is the KEYWORD9988 vault combination?',
      380,
      NEUTRAL_MOOD,
      {
        scopes: [USER_SCOPE],
        topK: 10,
        orderOutput: 'chronological',
        at: base + 60 * 60_000,
      },
    );
    expect(assembled.contextText).toContain('7319-DELTA');
    expect(assembled.contextText).toContain('Captain Miriam Vale');
    expect(assembled.contextText).toContain('chronological order');
    expect(assembled.contextText).not.toContain('most relevant first');
    // Verify chronological render order inside contextText: seed (50m) appears before follow-up (51m)
    expect(assembled.contextText.indexOf('7319-DELTA')).toBeLessThan(
      assembled.contextText.indexOf('Captain Miriam Vale'),
    );

    // Shrinking budget via reassembleForBudget preserves relevance-first packing + chronological order
    const tighter = await manager.reassembleForBudget(assembled, 320);
    expect(tighter.contextText).toContain('7319-DELTA');
    expect(tighter.contextText).not.toContain('most relevant first');

    // Near-duplicate neighbor exclusion: if an adjacent turn repeats the seed's exact words, expansion must NOT
    // re-admit the duplicate or evict an unrelated valid result!
    const dupSeed = await manager.encode(
      'DUPCHECK4411 quarterly budget approved for marine sensor array.',
      NEUTRAL_MOOD,
      'neutral',
      {
        scope: 'user',
        scopeId: 'u-dup',
        at: base + 70 * 60_000,
        exchange: { episodeGroupId: 'ep-dup', chunkIndex: 0 },
      },
    );
    const dupClone = await manager.encode(
      'DUPCHECK4411 quarterly budget approved for marine sensor array.',
      NEUTRAL_MOOD,
      'neutral',
      {
        scope: 'user',
        scopeId: 'u-dup',
        at: base + 71 * 60_000,
        exchange: { episodeGroupId: 'ep-dup', chunkIndex: 1, prevTraceId: dupSeed.id },
      },
    );
    const unrelatedSecond = await manager.encode(
      'DUPCHECK4411 secondary calibration schedule confirmed for autumn.',
      NEUTRAL_MOOD,
      'neutral',
      {
        scope: 'user',
        scopeId: 'u-dup',
        at: base + 72 * 60_000,
      },
    );

    const dupOut = await manager.retrieve('DUPCHECK4411', NEUTRAL_MOOD, {
      scopes: [{ scope: 'user', scopeId: 'u-dup' }],
      topK: 2,
      neighborExpansion: { window: 1, maxSeedHits: 1, maxNeighborSlots: 1 },
    });
    expect(dupOut.retrieved.map((t) => t.id)).toContain(unrelatedSecond.id);
    // Only ONE of dupSeed/dupClone may appear (never both!)
    const dupCount = dupOut.retrieved.filter(
      (t) => t.id === dupSeed.id || t.id === dupClone.id,
    ).length;
    expect(dupCount).toBe(1);
  });

  it('normalizes fallback RRF against surviving live candidates after mid-rerank deletion, merges cold selective Stage-1/Stage-2 RecallReranker metrics, checks neighbor eligibility filters, and reconciles gisted/superseded structuredData', async () => {
    const sqlitePath = createTempSqlitePath();
    const brain = await Brain.openSqlite(sqlitePath);
    const vs = new InMemoryVectorStore();
    await vs.initialize({ id: 'vs-live-norm', type: 'in_memory' } as VectorStoreProviderConfig);
    const kg = new KnowledgeGraph();
    await kg.initialize();
    const store = new MemoryStore({
      vectorStore: vs,
      knowledgeGraph: kg,
      embeddingManager: makeEmbedder(),
      collectionPrefix: 'lnorm',
    });
    store.setBrain(brain);
    cleanups.push(async () => {
      await brain.close();
    });

    const t1 = mkScoredTrace('lnorm-t1', 0.9, 'ALPHA7711 primary dock manifest entry one.', {
      createdAt: 1_000,
      updatedAt: 1_000,
    });
    const t2 = mkScoredTrace('lnorm-t2', 0.85, 'ALPHA7711 secondary dock manifest entry two.', {
      createdAt: 2_000,
      updatedAt: 2_000,
    });
    await store.store(t1);
    await store.store(t2);

    // 1. Mid-rerank deletion during failed rerank: surviving candidate t2 MUST normalize to 1.0 (not 61/62)!
    const failingDeleteReranker = {
      rerank: async () => {
        await store.softDelete(t1.id);
        throw new Error('simulated reranker outage after concurrent delete');
      },
    } as unknown as RerankerService;
    const normHybrid = new HybridRetriever({
      memoryStore: store,
      rerankerService: failingDeleteReranker,
      rerankBlendBase: 'rrf-normalized',
    });
    normHybrid.bm25.addDocument(t1.id, t1.content, { scope: 'user', scopeId: 'u-main' });
    normHybrid.bm25.addDocument(t2.id, t2.content, { scope: 'user', scopeId: 'u-main' });

    const normOut = await normHybrid.retrieve('ALPHA7711 dock manifest', NEUTRAL_MOOD, USER_SCOPE, {
      recallTopK: 2,
      normalizeUnrerankedScores: true,
    });
    expect(normOut.retrieved.map((r) => r.id)).toEqual([t2.id]);
    expect(normOut.retrieved[0].retrievalScore).toBe(1);

    // 2. Cold/loading selective RecallReranker (`!canAttemptRerank()` initially) running 2-stage state probe + rest pass and merging `providerMetrics` (including `workerRssBytes`)
    const t3 = mkScoredTrace(
      'lnorm-t3',
      0.8,
      'ALPHA7711 tertiary dock manifest entry three with winning answer.',
      {
        createdAt: 3_000,
        updatedAt: 3_000,
      },
    );
    await store.store(t3);

    let probeCalls = 0;
    const coldProvider: RecallRerankProvider = {
      providerId: 'local',
      isAvailable: async () => true,
      initialize: async () => {
        await new Promise((r) => setTimeout(r, 10));
      },
      rerank: async (input) => {
        probeCalls += 1;
        return {
          results: input.documents.map((d) => ({
            id: d.id,
            content: d.content,
            relevanceScore: d.id === t3.id ? 0.97 : 0.25,
          })),
          diagnostics: {
            providerId: 'local',
            modelId: 'mock-minilm',
            latencyMs: 3,
            documentsProcessed: input.documents.length,
            providerMetrics: {
              forwardPasses: 1,
              pairsScored: input.documents.length,
              tokenizeMs: 1.2,
              inferenceMs: 2.4,
              workerRssBytes: probeCalls === 1 ? 40_000_000 : 52_000_000,
            },
          },
        };
      },
    };
    const coldRecallReranker = new RecallReranker(
      { ...DEFAULT_LOCAL_RERANK_SETTING, maxCandidates: 10, timeoutMs: 5_000 },
      { createProvider: () => coldProvider },
    );
    coldRecallReranker.start();
    cleanups.push(async () => {
      await coldRecallReranker.dispose();
    });

    const tieredCold = HybridRetriever.createTiered({
      memoryStore: store,
      localRerank: coldRecallReranker,
      localRerankMode: 'selective',
      escalation: { mode: 'never', maxRerankCandidates: 10, localRerankTimeoutMs: 5_000 },
      rerankBlendBase: 'rrf-normalized',
    });
    tieredCold.bm25.addDocument(t2.id, t2.content, { scope: 'user', scopeId: 'u-main' });
    tieredCold.bm25.addDocument(t3.id, t3.content, { scope: 'user', scopeId: 'u-main' });

    await coldRecallReranker.ready();
    const origCanAttempt = coldRecallReranker.canAttemptRerank.bind(coldRecallReranker);
    let firstCheck = true;
    coldRecallReranker.canAttemptRerank = () => {
      if (firstCheck) {
        firstCheck = false;
        return false;
      }
      return origCanAttempt();
    };
    const coldTieredOut = await tieredCold.retrieve(
      'ALPHA7711 dock manifest',
      NEUTRAL_MOOD,
      USER_SCOPE,
      { recallTopK: 2 },
    );
    expect(coldTieredOut.retrieved[0].id).toBe(t3.id);
    expect(coldTieredOut.diagnostics.localRerank?.providerMetrics).toMatchObject({
      forwardPasses: 2,
      pairsScored: 2,
      workerRssBytes: 52_000_000,
    });

    // 3. Direct `expandExchangeNeighbors` eligibility guards (minConfidence, after, types, and loadTracesForRecall throw fallback)
    const seedTrace = mkScoredTrace(
      'seed-elig',
      0.9,
      'Primary seed turn asking about warehouse cold room.',
      {
        createdAt: 4_000,
        updatedAt: 4_000,
        structuredData: {
          exchange: { episodeGroupId: 'ep-elig', chunkIndex: 0, nextTraceId: 'nb-low-conf' },
        },
        provenance: {
          sourceType: 'user_statement',
          sourceTimestamp: 4_000,
          confidence: 0.95,
          verificationCount: 0,
        },
      },
    );
    const lowConfNeighbor: MemoryTrace = mkScoredTrace(
      'nb-low-conf',
      0.3,
      'Distinct neighbor exchange body for nb-low-conf',
      {
        createdAt: 5_000,
        updatedAt: 5_000,
        structuredData: { exchange: { episodeGroupId: 'ep-elig', chunkIndex: 1 } },
        provenance: {
          sourceType: 'user_statement',
          sourceTimestamp: 5_000,
          confidence: 0.4,
          verificationCount: 0,
        },
      },
    );
    const throwingInMemStore = {
      loadTracesForRecall: async () => {
        throw new Error('simulated transient load error');
      },
      getTrace: (id: string) => (id === 'nb-low-conf' ? lowConfNeighbor : undefined),
      isDeleted: () => false,
    };

    const rejConf = await expandExchangeNeighbors(
      [seedTrace],
      2,
      { window: 1 },
      throwingInMemStore,
      NEUTRAL_MOOD,
      {
        scopes: [USER_SCOPE],
        includeSuperseded: false,
        minConfidence: 0.8,
      },
    );
    expect(rejConf.traces).toHaveLength(1);

    const accFallback = await expandExchangeNeighbors(
      [seedTrace],
      2,
      { window: 1 },
      throwingInMemStore,
      NEUTRAL_MOOD,
      {
        scopes: [USER_SCOPE],
        includeSuperseded: false,
        minConfidence: 0.3,
        after: 4_500,
        types: ['episodic'],
      },
    );
    expect(accFallback.traces.map((t) => t.id)).toEqual(['seed-elig', 'nb-low-conf']);

    // 4. Gisted cached trace still reconciles durable `exchange.nextTraceId`, and `applySupersession` preserves unpersisted `structuredData` baseline for `persistTraceMetadata()`
    const gistTrace = mkScoredTrace(
      'lnorm-gist',
      0.8,
      'Original verbatim harbour crane inspection transcript before gisting.',
      {
        scope: 'user',
        scopeId: 'u-gist',
        createdAt: 6_000,
        updatedAt: 6_000,
        structuredData: { exchange: { episodeGroupId: 'ep-gist', chunkIndex: 0 } },
      },
    );
    await store.store(gistTrace);
    const cachedGist = store.getTrace(gistTrace.id)!;
    cachedGist.content = '[Gist] Harbour crane inspection summary.';

    const secondStore = new MemoryStore({
      vectorStore: vs,
      knowledgeGraph: kg,
      embeddingManager: makeEmbedder(),
      collectionPrefix: 'lnorm',
      hydration: 'scopes',
    });
    secondStore.setBrain(brain);
    await secondStore.hydrateScope('user', 'u-gist');
    const remoteCopy = secondStore.getTrace(gistTrace.id)!;
    remoteCopy.structuredData = {
      exchange: { episodeGroupId: 'ep-gist', chunkIndex: 0, nextTraceId: 'mt_next_99' },
    };
    await secondStore.persistTraceMetadata(remoteCopy.id);

    const reconciledResult = await store.loadTracesForRecall([gistTrace.id]);
    const reconciledGist = reconciledResult.traces.get(gistTrace.id);
    expect(
      (reconciledGist?.structuredData as { exchange?: { nextTraceId?: string } })?.exchange
        ?.nextTraceId,
    ).toBe('mt_next_99');

    const loser = mkScoredTrace('lnorm-loser', 0.7, 'Old webhook limit is 100 rpm.', {
      type: 'semantic',
      scope: 'user',
      scopeId: 'u-sup',
      createdAt: 7_000,
      updatedAt: 7_000,
    });
    const winner = mkScoredTrace('lnorm-winner', 0.85, 'New webhook limit is 250 rpm.', {
      type: 'semantic',
      scope: 'user',
      scopeId: 'u-sup',
      createdAt: 8_000,
      updatedAt: 8_000,
      structuredData: { exchange: { episodeGroupId: 'ep-sup', chunkIndex: 1 } },
    });
    await store.store(loser);
    await store.store(winner);
    const cachedWinner = store.getTrace(winner.id)!;
    cachedWinner.structuredData = {
      exchange: { episodeGroupId: 'ep-sup', chunkIndex: 1, nextTraceId: 'mt_after_sup' },
    };
    const supRes = await store.applySupersession(winner.id, loser.id, {
      traceId: loser.id,
      factKey: 'workspace:webhook_limit',
      previousValue: '100 rpm',
      currentValue: '250 rpm',
      previousTimestamp: loser.createdAt,
      supersededAt: 8_500,
    });
    expect(supRes.applied).toBe(true);
    await store.persistTraceMetadata(winner.id);

    const thirdStore = new MemoryStore({
      vectorStore: vs,
      knowledgeGraph: kg,
      embeddingManager: makeEmbedder(),
      collectionPrefix: 'lnorm',
      hydration: 'scopes',
    });
    thirdStore.setBrain(brain);
    await thirdStore.hydrateScope('user', 'u-sup');
    const reloadedWinner = thirdStore.getTrace(winner.id);
    expect(
      (reloadedWinner?.structuredData as { exchange?: { nextTraceId?: string } })?.exchange
        ?.nextTraceId,
    ).toBe('mt_after_sup');

    // 5. Three-way structuredData reconciliation preserves pending local edits while adopting concurrent durable keys, and recall enforces `timeRange.before` across seeds and neighbor expansion
    const mergeTrace = mkScoredTrace('lnorm-3way', 0.82, 'Harbour crane maintenance schedule.', {
      scope: 'user',
      scopeId: 'u-3way',
      createdAt: 9_000,
      updatedAt: 9_000,
      structuredData: { exchange: { episodeGroupId: 'ep-3way', chunkIndex: 0 } },
    });
    await store.store(mergeTrace);
    const localCopy = store.getTrace(mergeTrace.id)!;
    localCopy.structuredData = {
      exchange: { episodeGroupId: 'ep-3way', chunkIndex: 0, nextTraceId: 'mt_pending_local' },
    };

    await secondStore.hydrateScope('user', 'u-3way');
    const siblingCopy = secondStore.getTrace(mergeTrace.id)!;
    siblingCopy.structuredData = {
      exchange: { episodeGroupId: 'ep-3way', chunkIndex: 0 },
      temporalAnnotations: [
        {
          phrase: 'yesterday',
          startOffset: 0,
          endOffset: 9,
          startIso: '2026-12-29',
          endIso: '2026-12-29',
          resolvedText: '29 December 2026',
        },
      ],
    };
    await secondStore.persistTraceMetadata(siblingCopy.id);

    // Reconcile via both query() and loadTracesForRecall() BEFORE local store persists its edit
    await store.query('harbour crane', NEUTRAL_MOOD, {
      scopes: [{ scope: 'user', scopeId: 'u-3way' }],
      topK: 5,
    });
    await store.loadTracesForRecall([mergeTrace.id]);

    expect(
      (localCopy.structuredData as { exchange?: { nextTraceId?: string } })?.exchange?.nextTraceId,
    ).toBe('mt_pending_local');
    expect(
      (localCopy.structuredData as { temporalAnnotations?: unknown[] })?.temporalAnnotations,
    ).toHaveLength(1);

    await store.persistTraceMetadata(mergeTrace.id);
    const verifyStore = new MemoryStore({
      vectorStore: vs,
      knowledgeGraph: kg,
      embeddingManager: makeEmbedder(),
      collectionPrefix: 'lnorm',
      hydration: 'scopes',
    });
    verifyStore.setBrain(brain);
    await verifyStore.hydrateScope('user', 'u-3way');
    const persistedBoth = verifyStore.getTrace(mergeTrace.id);
    expect(
      (persistedBoth?.structuredData as { exchange?: { nextTraceId?: string } })?.exchange
        ?.nextTraceId,
    ).toBe('mt_pending_local');
    expect(
      (persistedBoth?.structuredData as { temporalAnnotations?: unknown[] })?.temporalAnnotations,
    ).toHaveLength(1);

    // `timeRange.before` bounds both store query results and `expandExchangeNeighbors` admission
    const earlySeed = mkScoredTrace('lnorm-before-0', 0.9, 'Harbour crane log entry early.', {
      scope: 'user',
      scopeId: 'u-before',
      createdAt: 10_000,
      updatedAt: 10_000,
      structuredData: {
        exchange: {
          episodeGroupId: 'ep-before',
          chunkIndex: 0,
          nextTraceId: 'lnorm-before-1',
        },
      },
    });
    const lateNeighbor = mkScoredTrace('lnorm-before-1', 0.7, 'Harbour crane log entry late.', {
      scope: 'user',
      scopeId: 'u-before',
      createdAt: 20_000,
      updatedAt: 20_000,
      structuredData: {
        exchange: {
          episodeGroupId: 'ep-before',
          chunkIndex: 1,
          prevTraceId: 'lnorm-before-0',
        },
      },
    });
    await store.store(earlySeed);
    await store.store(lateNeighbor);

    const boundedQuery = await store.query('harbour crane log', NEUTRAL_MOOD, {
      scopes: [{ scope: 'user', scopeId: 'u-before' }],
      timeRange: { after: 9_500, before: 15_000 },
      topK: 5,
    });
    expect(boundedQuery.scored.map((t) => t.id)).toEqual(['lnorm-before-0']);

    const boundedExpand = await expandExchangeNeighbors(
      boundedQuery.scored,
      4,
      { window: 1 },
      store,
      NEUTRAL_MOOD,
      {
        scopes: [{ scope: 'user', scopeId: 'u-before' }],
        includeSuperseded: false,
        after: 9_500,
        before: 15_000,
      },
    );
    expect(boundedExpand.traces.map((t) => t.id)).toEqual(['lnorm-before-0']);

    // Sub-key 3-way merge when both local and durable edit distinct sub-keys of `exchange`
    const localSubCopy = store.getTrace(mergeTrace.id)!;
    localSubCopy.structuredData = {
      ...(localSubCopy.structuredData ?? {}),
      exchange: {
        episodeGroupId: 'ep-3way',
        chunkIndex: 0,
        prevTraceId: 'mt_prev_local',
        nextTraceId: 'mt_pending_local',
      },
    };
    const siblingSubCopy = verifyStore.getTrace(mergeTrace.id)!;
    siblingSubCopy.structuredData = {
      ...(siblingSubCopy.structuredData ?? {}),
      exchange: {
        episodeGroupId: 'ep-3way',
        chunkIndex: 0,
        nextTraceId: 'mt_next_durable',
      },
    };
    await verifyStore.persistTraceMetadata(mergeTrace.id);
    await store.loadTracesForRecall([mergeTrace.id]);
    expect(
      (localSubCopy.structuredData as { exchange?: Record<string, unknown> })?.exchange,
    ).toMatchObject({
      prevTraceId: 'mt_prev_local',
      nextTraceId: 'mt_next_durable',
    });

    // Direct eligibility, SQL filter, supplied admission, and RecallPipeline dense/hybrid `timeRange.before` + post-side-effect deletion
    expect(
      scopeAndFilterSql({
        scopes: [{ scope: 'user', scopeId: 'u-before' }],
        after: 9_500,
        before: 15_000,
      }),
    ).toMatchObject({
      sql: expect.stringContaining('mt.created_at <= ?'),
      params: ['user', 'u-before', 9_500, 15_000],
    });
    expect(
      isEligibleForRecall(lateNeighbor, {
        scopes: [{ scope: 'user', scopeId: 'u-before' }],
        after: 9_500,
        before: 15_000,
        now: 25_000,
        includeSuperseded: false,
      }),
    ).toBe(false);
    const suppliedBefore = admitSupplied(
      {
        scopes: [{ scope: 'user', scopeId: 'u-before' }],
        timeRange: { before: 15_000 },
        supplied: [
          {
            id: 'sup-ok',
            text: 'Early supplied fact.',
            scope: { scope: 'user', scopeId: 'u-before' },
            createdAt: 12_000,
          },
          {
            id: 'sup-late',
            text: 'Late supplied fact.',
            scope: { scope: 'user', scopeId: 'u-before' },
            createdAt: 18_000,
          },
        ],
      },
      25_000,
    );
    expect(suppliedBefore.kept.map((k) => k.trace.id)).toEqual(['sup-ok']);
    expect(suppliedBefore.ineligible).toBe(1);

    let deleteDuringCoActivation = false;
    const mockGraph = {
      recordCoActivation: async () => {
        if (deleteDuringCoActivation) {
          await store.softDelete(earlySeed.id);
        }
      },
      spreadingActivation: async () => [],
    };
    let recallMode: 'dense' | 'hybrid' = 'dense';
    const pipeline = new RecallPipeline({
      store: () => store,
      graph: () => mockGraph as never,
      graphConfig: () => undefined,
      recall: () => ({
        retrieval: recallMode,
        neighborExpansion: { window: 1 },
      }),
    });
    const denseBounded = await pipeline.run({
      denseQuery: 'harbour crane log',
      mood: NEUTRAL_MOOD,
      options: {
        scopes: [{ scope: 'user', scopeId: 'u-before' }],
        timeRange: { after: 9_500, before: 15_000 },
        topK: 4,
      },
    });
    expect(denseBounded.scored.map((t) => t.id)).toEqual(['lnorm-before-0']);

    recallMode = 'hybrid';
    const hybridBounded = await pipeline.run({
      denseQuery: 'harbour crane log',
      mood: NEUTRAL_MOOD,
      options: {
        scopes: [{ scope: 'user', scopeId: 'u-before' }],
        timeRange: { after: 9_500, before: 15_000 },
        topK: 4,
      },
    });
    expect(hybridBounded.scored.map((t) => t.id)).toEqual(['lnorm-before-0']);

    // Sub-key 3-way merge inside `persistTraceMetadata` preserves concurrent durable `nextTraceId` when updating another `exchange` field
    const persistSubTrace = mkScoredTrace('lnorm-persist-sub', 0.81, 'Harbour crane berth check.', {
      scope: 'user',
      scopeId: 'u-3way',
      createdAt: 11_000,
      updatedAt: 11_000,
      structuredData: { exchange: { episodeGroupId: 'ep-psub', chunkIndex: 0 } },
    });
    await store.store(persistSubTrace);
    await secondStore.hydrateScope('user', 'u-3way');
    const remotePsub = secondStore.getTrace(persistSubTrace.id)!;
    remotePsub.structuredData = {
      exchange: {
        episodeGroupId: 'ep-psub',
        chunkIndex: 0,
        nextTraceId: 'mt_concurrent_next',
      },
    };
    await secondStore.persistTraceMetadata(persistSubTrace.id);

    const localPsub = store.getTrace(persistSubTrace.id)!;
    localPsub.structuredData = {
      exchange: {
        episodeGroupId: 'ep-psub',
        chunkIndex: 0,
        prevTraceId: 'mt_local_prev',
      },
    };
    await store.persistTraceMetadata(persistSubTrace.id);
    expect(
      (localPsub.structuredData as { exchange?: Record<string, unknown> })?.exchange,
    ).toMatchObject({
      prevTraceId: 'mt_local_prev',
      nextTraceId: 'mt_concurrent_next',
    });

    // `linkNextExchangeTrace` preserves unpersisted local structuredData edits, skips mixing rewritten episodes, and persists cold vector-only links across restarts
    const linkPreserveTrace = mkScoredTrace('lnorm-link-preserve', 0.84, 'Pier 9 fueling window.', {
      scope: 'user',
      scopeId: 'u-3way',
      createdAt: 12_000,
      updatedAt: 12_000,
      structuredData: { exchange: { episodeGroupId: 'ep-link-preserve', chunkIndex: 0 } },
    });
    await store.store(linkPreserveTrace);
    const localLinkCopy = store.getTrace(linkPreserveTrace.id)!;
    localLinkCopy.structuredData = {
      exchange: {
        episodeGroupId: 'ep-link-preserve',
        chunkIndex: 0,
        participants: ['captain-mira'],
      },
      temporalAnnotations: [
        {
          phrase: 'tomorrow',
          startOffset: 0,
          endOffset: 8,
          startIso: '2026-12-31',
          endIso: '2026-12-31',
          resolvedText: '31 December 2026',
        },
      ],
    };
    const linkedOk = await store.linkNextExchangeTrace(
      linkPreserveTrace.id,
      'lnorm-link-preserve-next',
      {
        scope: 'user',
        scopeId: 'u-3way',
        turnUserId: null,
        episodeGroupId: 'ep-link-preserve',
        filingSubject: null,
      },
    );
    expect(linkedOk).toBe(true);
    expect(localLinkCopy.structuredData).toMatchObject({
      exchange: {
        episodeGroupId: 'ep-link-preserve',
        chunkIndex: 0,
        participants: ['captain-mira'],
        nextTraceId: 'lnorm-link-preserve-next',
      },
    });
    expect(
      (localLinkCopy.structuredData as { temporalAnnotations?: unknown[] })?.temporalAnnotations,
    ).toHaveLength(1);
    await store.persistTraceMetadata(linkPreserveTrace.id);
    const reloadAfterLinkStore = new MemoryStore({
      vectorStore: vs,
      knowledgeGraph: kg,
      embeddingManager: makeEmbedder(),
      collectionPrefix: 'lnorm',
      hydration: 'scopes',
    });
    reloadAfterLinkStore.setBrain(brain);
    await reloadAfterLinkStore.hydrateScope('user', 'u-3way');
    expect(reloadAfterLinkStore.getTrace(linkPreserveTrace.id)?.structuredData).toMatchObject({
      exchange: {
        episodeGroupId: 'ep-link-preserve',
        participants: ['captain-mira'],
        nextTraceId: 'lnorm-link-preserve-next',
      },
    });

    // Rewritten episode row does not mix episode B's exchange onto cached episode A content
    const episodeRewriteTrace = mkScoredTrace('lnorm-ep-rewrite', 0.8, 'Episode A original words.', {
      scope: 'user',
      scopeId: 'u-3way',
      createdAt: 13_000,
      updatedAt: 13_000,
      structuredData: { exchange: { episodeGroupId: 'ep-A', chunkIndex: 0 } },
    });
    await store.store(episodeRewriteTrace);
    const rewrittenInSecond: MemoryTrace = {
      ...episodeRewriteTrace,
      content: 'Episode B replacement words.',
      createdAt: 13_500,
      updatedAt: 13_500,
      structuredData: { exchange: { episodeGroupId: 'ep-B', chunkIndex: 0 } },
    };
    await secondStore.store(rewrittenInSecond);
    const linkedRewritten = await store.linkNextExchangeTrace(
      episodeRewriteTrace.id,
      'lnorm-ep-B-next',
      {
        scope: 'user',
        scopeId: 'u-3way',
        turnUserId: null,
        episodeGroupId: 'ep-B',
        filingSubject: null,
      },
    );
    expect(linkedRewritten).toBe(true);
    const cachedEpA = store.getTrace(episodeRewriteTrace.id)!;
    expect(cachedEpA.content).toBe('Episode A original words.');
    expect(
      (cachedEpA.structuredData as { exchange?: { episodeGroupId?: string; nextTraceId?: string } })
        ?.exchange?.episodeGroupId,
    ).toBe('ep-A');
    expect(
      (cachedEpA.structuredData as { exchange?: { nextTraceId?: string } })?.exchange?.nextTraceId,
    ).toBeUndefined();

    // Cold vector-only (no Brain) hydration retains vector / patches metadata so `nextTraceId` survives a second cold restart
    const coldVecVs = new InMemoryVectorStore();
    await coldVecVs.initialize({ id: 'cold-vec-link', type: 'in_memory' });
    const coldWriter = new MemoryStore({
      vectorStore: coldVecVs,
      knowledgeGraph: kg,
      embeddingManager: makeEmbedder(),
      collectionPrefix: 'coldlink',
    });
    await coldWriter.store(
      mkScoredTrace('cold-prev-1', 0.85, 'Cold vector turn 1.', {
        scope: 'user',
        scopeId: 'u-cold',
        createdAt: 14_000,
        updatedAt: 14_000,
        structuredData: { exchange: { episodeGroupId: 'ep-cold', chunkIndex: 0 } },
      }),
    );
    const coldReader1 = new MemoryStore({
      vectorStore: coldVecVs,
      knowledgeGraph: kg,
      embeddingManager: makeEmbedder(),
      collectionPrefix: 'coldlink',
    });
    const coldLoaded1 = await coldReader1.loadTracesForRecall(['cold-prev-1'], {
      scopes: [{ scope: 'user', scopeId: 'u-cold' }],
    });
    expect(coldLoaded1.traces.has('cold-prev-1')).toBe(true);
    const coldLinked = await coldReader1.linkNextExchangeTrace('cold-prev-1', 'cold-next-2', {
      scope: 'user',
      scopeId: 'u-cold',
      turnUserId: null,
      episodeGroupId: 'ep-cold',
      filingSubject: null,
    });
    expect(coldLinked).toBe(true);
    const coldReader2 = new MemoryStore({
      vectorStore: coldVecVs,
      knowledgeGraph: kg,
      embeddingManager: makeEmbedder(),
      collectionPrefix: 'coldlink',
    });
    const coldLoaded2 = await coldReader2.loadTracesForRecall(['cold-prev-1'], {
      scopes: [{ scope: 'user', scopeId: 'u-cold' }],
    });
    expect(
      (
        coldLoaded2.traces.get('cold-prev-1')?.structuredData as {
          exchange?: { nextTraceId?: string };
        }
      )?.exchange?.nextTraceId,
    ).toBe('cold-next-2');

    // Cold `loadTracesForRecall` via `fetchByIds` never calls `fetchVectors` unlocked, and `refreshVectorMetadataBestEffort` re-embeds when stored vector text diverged
    await coldWriter.store(
      mkScoredTrace('cold-prev-fresh', 0.85, 'Cold vector fresh turn.', {
        scope: 'user',
        scopeId: 'u-cold',
        createdAt: 14_500,
        updatedAt: 14_500,
        structuredData: { exchange: { episodeGroupId: 'ep-cold-fresh', chunkIndex: 0 } },
      }),
    );
    const fetchVectorsSpy = vi.spyOn(coldVecVs, 'fetchVectors');
    const coldReader3 = new MemoryStore({
      vectorStore: coldVecVs,
      knowledgeGraph: kg,
      embeddingManager: makeEmbedder(),
      collectionPrefix: 'coldlink',
    });
    await coldReader3.loadTracesForRecall(['cold-prev-fresh'], {
      scopes: [{ scope: 'user', scopeId: 'u-cold' }],
    });
    expect(fetchVectorsSpy).not.toHaveBeenCalled();

    // Simulate an uncached direct vector replacement with new text + new vector, then link on coldReader3's cached trace:
    const divergedSeed = await coldVecVs.upsert('coldlink_user_u-cold', [
      {
        id: 'cold-prev-fresh',
        textContent: 'Diverged replacement words from partial write.',
        embedding: deterministicEmbedding('Diverged replacement words from partial write.'),
        metadata: { type: 'episodic', scope: 'user', scopeId: 'u-cold', createdAt: 14_500, isActive: 1 },
      },
    ]);
    expect(divergedSeed.failedCount).toBe(0);
    const divergedLinked = await coldReader3.linkNextExchangeTrace('cold-prev-fresh', 'cold-next-3', {
      scope: 'user',
      scopeId: 'u-cold',
      turnUserId: null,
      episodeGroupId: 'ep-cold-fresh',
      filingSubject: null,
    });
    expect(divergedLinked).toBe(true);
    expect(fetchVectorsSpy).not.toHaveBeenCalled();
    const afterDivergedDocs = await coldVecVs.fetchByIds('coldlink_user_u-cold', ['cold-prev-fresh'], {
      includeMetadata: true,
      includeTextContent: true,
    });
    expect(afterDivergedDocs[0]?.textContent).toBe('Cold vector fresh turn.');
    fetchVectorsSpy.mockRestore();

    // `scrubDeletedSupersessionLocally` reconciles both SQL-scrubbed cached survivors (written via sibling store) and uncached cold Brain survivors
    const scrubLoser = mkScoredTrace('lnorm-scrub-loser', 0.7, 'Deprecated secret token alpha.', {
      type: 'semantic',
      scope: 'user',
      scopeId: 'u-scrub',
      createdAt: 15_000,
      updatedAt: 15_000,
    });
    const scrubCachedWinner = mkScoredTrace('lnorm-scrub-cached-win', 0.86, 'Active rotated token beta.', {
      type: 'semantic',
      scope: 'user',
      scopeId: 'u-scrub',
      createdAt: 15_100,
      updatedAt: 15_100,
    });
    const scrubColdWinner = mkScoredTrace('lnorm-scrub-cold-win', 0.88, 'Active backup token gamma.', {
      type: 'semantic',
      scope: 'user',
      scopeId: 'u-scrub',
      createdAt: 15_200,
      updatedAt: 15_200,
    });
    await store.store(scrubLoser);
    await store.store(scrubCachedWinner);
    // `isolatedStore` (sharing SQL `brain`, isolated vector namespace) writes `scrubColdWinner` and applies supersession on both winners in SQL:
    const isolatedVs = new InMemoryVectorStore();
    await isolatedVs.initialize({ id: 'vs-scrub-iso', type: 'in_memory' } as VectorStoreProviderConfig);
    const isolatedStore = new MemoryStore({
      vectorStore: isolatedVs,
      knowledgeGraph: kg,
      embeddingManager: makeEmbedder(),
      collectionPrefix: 'lnorm',
      hydration: 'scopes',
    });
    isolatedStore.setBrain(brain);
    await isolatedStore.hydrateScope('user', 'u-scrub');
    await isolatedStore.store(scrubColdWinner);
    await isolatedStore.applySupersession(scrubCachedWinner.id, scrubLoser.id, {
      traceId: scrubLoser.id,
      factKey: 'auth:primary_token',
      previousValue: 'Deprecated secret token alpha.',
      currentValue: 'Active rotated token beta.',
      previousTimestamp: scrubLoser.createdAt,
      supersededAt: 15_300,
    });
    await isolatedStore.applySupersession(scrubColdWinner.id, scrubLoser.id, {
      traceId: scrubLoser.id,
      factKey: 'auth:backup_token',
      previousValue: 'Deprecated secret token alpha.',
      currentValue: 'Active backup token gamma.',
      previousTimestamp: scrubLoser.createdAt,
      supersededAt: 15_350,
    });
    // Seed stale pre-delete supersession metadata on `scrubCachedWinner` in `vs` to prove `store.deleteTraces` overwrites it:
    const staleSeed = await vs.upsert('lnorm_user_u-scrub', [
      {
        id: scrubCachedWinner.id,
        textContent: scrubCachedWinner.content,
        embedding: deterministicEmbedding(scrubCachedWinner.content),
        metadata: {
          type: 'semantic',
          scope: 'user',
          scopeId: 'u-scrub',
          createdAt: 15_100,
          isActive: 1,
          supersedesJson: JSON.stringify([{ traceId: scrubLoser.id, previousValue: 'Deprecated secret token alpha.' }]),
        },
      },
    ]);
    expect(staleSeed.failedCount).toBe(0);
    expect(store.getTrace(scrubColdWinner.id)).toBeUndefined();
    await store.deleteTraces([scrubLoser.id]);
    const scrubbedDocs = await vs.fetchByIds(
      'lnorm_user_u-scrub',
      [scrubCachedWinner.id, scrubColdWinner.id],
      { includeMetadata: true, includeTextContent: true },
    );
    expect(scrubbedDocs).toHaveLength(2);
    for (const doc of scrubbedDocs) {
      expect(JSON.stringify(doc.metadata ?? {})).not.toContain('Deprecated secret token alpha.');
    }

    // Post-`completeSideEffects` liveness recheck drops trace soft-deleted while `recordCoActivation` awaited
    recallMode = 'dense';
    deleteDuringCoActivation = true;
    const denseDeletedMidAwait = await pipeline.run({
      denseQuery: 'harbour crane log',
      mood: NEUTRAL_MOOD,
      options: {
        scopes: [{ scope: 'user', scopeId: 'u-before' }],
        timeRange: { after: 9_500, before: 15_000 },
        topK: 4,
      },
    });
    expect(denseDeletedMidAwait.scored).toEqual([]);
  });
});
