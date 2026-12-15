import { describe, it, expect } from 'vitest';
import {
  HybridRetriever,
  DEFAULT_LOCAL_RERANK_SETTING,
  computeTop5RrfMargin,
  isHistoricalPriorQuery,
} from '../HybridRetriever.js';
import { RecallReranker, type RecallRerankProvider } from '../../recall/rerank.js';
import { RecallOptionError } from '../../recall/budget.js';
import { FactStore } from '../../fact-graph/FactStore.js';
import type {
  ScoredMemoryTrace,
  CognitiveRetrievalOptions,
  MemoryScope,
  MemoryTrace,
} from '../../../core/types.js';
import type { PADState } from '../../../core/config.js';
import type { MemoryStore } from '../../store/MemoryStore.js';
import { RerankerService } from '../../../../rag/reranking/RerankerService.js';
import { LlmJudgeReranker } from '../../../../rag/reranking/providers/LlmJudgeReranker.js';

function mkTrace(id: string, score: number, content = `content-${id}`): ScoredMemoryTrace {
  return {
    id,
    type: 'episodic',
    scope: 'user',
    scopeId: 'u1',
    content,
    entities: [],
    tags: [],
    provenance: { sourceType: 'user_statement', sourceTimestamp: 0, confidence: 1, verificationCount: 0 },
    emotionalContext: { valence: 0, arousal: 0, dominance: 0, intensity: 0, gmiMood: '' },
    encodingStrength: 0.5, stability: 0.5, retrievalCount: 0, lastAccessedAt: 0,
    accessCount: 0, reinforcementInterval: 0, associatedTraceIds: [],
    createdAt: 0, updatedAt: 0, isActive: true,
    retrievalScore: score,
    scoreBreakdown: {
      strengthScore: 0, similarityScore: score, recencyScore: 0,
      emotionalCongruenceScore: 0, graphActivationScore: 0, importanceScore: 0,
    },
  };
}

class FakeMemoryStore {
  constructor(private traces: ScoredMemoryTrace[] = []) {}
  async query(_q: string, _mood: PADState, opts: CognitiveRetrievalOptions) {
    return {
      scored: this.traces.slice(0, opts.topK ?? 10),
      partial: [],
      timings: { vectorSearchMs: 1, scoringMs: 1 },
    };
  }
}

class FakeReranker {
  public called = false;
  async rerank(input: { query: string; documents: Array<{ id: string; content: string; originalScore?: number }> }) {
    this.called = true;
    return {
      results: input.documents.slice().reverse().map((d, i) => ({
        id: d.id,
        relevanceScore: 1 - i * 0.1,
        originalScore: d.originalScore,
      })),
      model: 'fake-rerank',
      usage: { searchUnits: 1 },
    };
  }
}

const neutralMood: PADState = { valence: 0, arousal: 0, dominance: 0 };
const scope = { scope: 'user' as MemoryScope, scopeId: 'u1' };

describe('HybridRetriever', () => {
  it('happy path: RRF merges dense + sparse, returns results', async () => {
    const memoryStore = new FakeMemoryStore([
      mkTrace('t1', 0.9), mkTrace('t2', 0.8), mkTrace('t3', 0.7),
    ]);
    const r = new HybridRetriever({
      memoryStore: memoryStore as unknown as MemoryStore,
    });
    r.bm25.addDocument('t2', 'alpha beta gamma');
    r.bm25.addDocument('t4', 'alpha delta');
    const result = await r.retrieve('alpha', neutralMood, scope, { recallTopK: 10 });
    expect(result.retrieved.length).toBeGreaterThan(0);
    expect(result.retrieved.some((t) => t.id === 't2')).toBe(true);
  });

  it('sparse-only docs (not in dense pool) are skipped in MVP', async () => {
    const memoryStore = new FakeMemoryStore([mkTrace('t1', 0.9)]);
    const r = new HybridRetriever({
      memoryStore: memoryStore as unknown as MemoryStore,
    });
    r.bm25.addDocument('t99', 'alpha');
    const result = await r.retrieve('alpha', neutralMood, scope, { recallTopK: 10 });
    expect(result.retrieved.some((t) => t.id === 't99')).toBe(false);
  });

  it('empty BM25 index: degrades to dense-only with escalation diagnostic', async () => {
    const memoryStore = new FakeMemoryStore([mkTrace('t1', 0.9), mkTrace('t2', 0.8)]);
    const r = new HybridRetriever({
      memoryStore: memoryStore as unknown as MemoryStore,
    });
    const result = await r.retrieve('q', neutralMood, scope, { recallTopK: 10 });
    expect(result.retrieved.length).toBe(2);
    expect(result.diagnostics.escalations).toContain('hybrid-retriever:sparse-empty');
  });

  it('emits ranked candidate IDs per stage in diagnostics', async () => {
    const memoryStore = new FakeMemoryStore([mkTrace('a', 0.9), mkTrace('b', 0.8)]);
    const reranker = new FakeReranker();
    const r = new HybridRetriever({
      memoryStore: memoryStore as unknown as MemoryStore,
      rerankerService: reranker as unknown as RerankerService,
    });
    r.bm25.addDocument('a', 'alpha');
    r.bm25.addDocument('b', 'beta');

    const result = await r.retrieve('alpha', neutralMood, scope, { recallTopK: 2 });

    expect(result.diagnostics.stageIds).toBeDefined();
    expect(result.diagnostics.stageIds!.dense).toEqual(expect.arrayContaining(['a', 'b']));
    expect(result.diagnostics.stageIds!.sparse.length).toBeGreaterThan(0);
    expect(result.diagnostics.stageIds!.merged.length).toBeGreaterThan(0);
    expect(result.diagnostics.stageIds!.reranked.length).toBeGreaterThan(0);
    expect(result.diagnostics.stageIds!.final).toContain('a');
  });

  it('emits dense + final stage IDs even when BM25 sparse list is empty', async () => {
    const memoryStore = new FakeMemoryStore([mkTrace('a', 0.9)]);
    const r = new HybridRetriever({
      memoryStore: memoryStore as unknown as MemoryStore,
    });
    const result = await r.retrieve('q', neutralMood, scope, { recallTopK: 1 });
    expect(result.diagnostics.stageIds).toBeDefined();
    expect(result.diagnostics.stageIds!.dense).toContain('a');
    expect(result.diagnostics.stageIds!.sparse).toEqual([]);
    expect(result.diagnostics.stageIds!.final).toContain('a');
  });

  it('rerank applied when rerankerService present', async () => {
    const memoryStore = new FakeMemoryStore([mkTrace('t1', 0.9), mkTrace('t2', 0.8)]);
    const reranker = new FakeReranker();
    const r = new HybridRetriever({
      memoryStore: memoryStore as unknown as MemoryStore,
      rerankerService: reranker as unknown as RerankerService,
    });
    r.bm25.addDocument('t1', 'alpha');
    r.bm25.addDocument('t2', 'alpha beta');
    await r.retrieve('alpha', neutralMood, scope, { recallTopK: 10 });
    expect(reranker.called).toBe(true);
  });

  it('rerank skipped when no rerankerService', async () => {
    const memoryStore = new FakeMemoryStore([mkTrace('t1', 0.9)]);
    const r = new HybridRetriever({
      memoryStore: memoryStore as unknown as MemoryStore,
    });
    r.bm25.addDocument('t1', 'alpha');
    const result = await r.retrieve('alpha', neutralMood, scope, { recallTopK: 10 });
    expect(result.retrieved.length).toBeGreaterThan(0);
  });

  it('truncates to recallTopK after merge', async () => {
    const traces = Array.from({ length: 20 }, (_, i) => mkTrace(`t${i}`, 1 - i * 0.01));
    const memoryStore = new FakeMemoryStore(traces);
    const r = new HybridRetriever({
      memoryStore: memoryStore as unknown as MemoryStore,
    });
    for (const t of traces) r.bm25.addDocument(t.id, t.content);
    const result = await r.retrieve('content', neutralMood, scope, { recallTopK: 5 });
    expect(result.retrieved.length).toBe(5);
  });
});

class FakeHyde {
  public calls: string[] = [];
  constructor(private readonly hypothesis: string = 'HYPOTHETICAL ANSWER TEXT') {}
  async generateHypothesis(query: string): Promise<{ hypothesis: string; latencyMs: number }> {
    this.calls.push(query);
    return { hypothesis: this.hypothesis, latencyMs: 1 };
  }
}

class CapturingMemoryStore {
  public lastQuery: string | undefined;
  constructor(private traces: ScoredMemoryTrace[] = []) {}
  async query(q: string, _mood: PADState, opts: CognitiveRetrievalOptions) {
    this.lastQuery = q;
    return {
      scored: this.traces.slice(0, opts.topK ?? 10),
      partial: [],
      timings: { vectorSearchMs: 1, scoringMs: 1 },
    };
  }
}

class CapturingReranker {
  public lastQuery: string | undefined;
  async rerank(input: { query: string; documents: Array<{ id: string; content: string; originalScore?: number }> }) {
    this.lastQuery = input.query;
    return {
      results: input.documents.map((d, i) => ({
        id: d.id,
        relevanceScore: 1 - i * 0.1,
        originalScore: d.originalScore,
      })),
      model: 'fake-rerank',
      usage: { searchUnits: 1 },
    };
  }
}

describe('HybridRetriever + HyDE', () => {
  it('generates hypothesis and uses it for dense query when hydeRetriever is set', async () => {
    const memoryStore = new CapturingMemoryStore([mkTrace('t1', 0.9, 'relevant content')]);
    const hyde = new FakeHyde('User prefers hiking and cooking at home.');
    const r = new HybridRetriever({
      memoryStore: memoryStore as unknown as MemoryStore,
      hydeRetriever: hyde as unknown as import('../../../../rag/HydeRetriever.js').HydeRetriever,
    });
    r.bm25.addDocument('t1', 'hiking cooking');
    await r.retrieve('What does the user like?', neutralMood, scope, { recallTopK: 10 });
    expect(hyde.calls.length).toBe(1);
    expect(memoryStore.lastQuery).toBe('User prefers hiking and cooking at home.');
  });

  it('uses raw query (no hypothesis call) when hydeRetriever is undefined', async () => {
    const memoryStore = new CapturingMemoryStore([mkTrace('t1', 0.9)]);
    const r = new HybridRetriever({
      memoryStore: memoryStore as unknown as MemoryStore,
    });
    r.bm25.addDocument('t1', 'alpha');
    await r.retrieve('alpha', neutralMood, scope, { recallTopK: 10 });
    expect(memoryStore.lastQuery).toBe('alpha');
  });

  it('passes ORIGINAL query (not hypothesis) to reranker', async () => {
    const memoryStore = new CapturingMemoryStore([mkTrace('t1', 0.9), mkTrace('t2', 0.8)]);
    const hyde = new FakeHyde('hypothetical expanded answer');
    const reranker = new CapturingReranker();
    const r = new HybridRetriever({
      memoryStore: memoryStore as unknown as MemoryStore,
      hydeRetriever: hyde as unknown as import('../../../../rag/HydeRetriever.js').HydeRetriever,
      rerankerService: reranker as unknown as RerankerService,
    });
    // BM25 content includes tokens from the hypothesis so sparse
    // returns hits (otherwise the sparse-empty early-return skips
    // rerank and this test can't observe reranker.lastQuery).
    r.bm25.addDocument('t1', 'hypothetical expanded content');
    r.bm25.addDocument('t2', 'another expanded answer');
    await r.retrieve('what is the user up to?', neutralMood, scope, { recallTopK: 10 });
    expect(reranker.lastQuery).toBe('what is the user up to?');
  });
});

class TableDrivenReranker {
  public lastQuery: string | undefined;
  public callCount = 0;
  public calls: Array<{ query: string; docIds: string[] }> = [];
  constructor(private readonly scoreTable: Record<string, number>) {}
  async rerank(input: { query: string; documents: Array<{ id: string; content: string; originalScore?: number }> }) {
    this.lastQuery = input.query;
    this.callCount += 1;
    this.calls.push({ query: input.query, docIds: input.documents.map((d) => d.id) });
    return {
      results: input.documents.map((d) => ({
        id: d.id,
        relevanceScore: this.scoreTable[d.id] ?? 0,
        originalScore: d.originalScore,
      })),
      model: 'table-rerank',
      usage: { searchUnits: 1 },
    };
  }
}

describe('HybridRetriever + split-on-ambiguous', () => {
  it('identifies bottom-N% by rerank score at threshold=0.3', async () => {
    const traces = Array.from({ length: 10 }, (_, i) =>
      mkTrace(`t${i}`, 0.9 - i * 0.01, `probe sentence one. probe sentence two. probe sentence three ${'x'.repeat(40)}.`),
    );
    const memoryStore = new FakeMemoryStore(traces);
    const neural: Record<string, number> = {};
    traces.forEach((t, i) => { neural[t.id] = 1 - i * 0.1; });
    traces.forEach((t) => {
      neural[`${t.id}::a`] = -1;
      neural[`${t.id}::b`] = -1;
    });
    const reranker = new TableDrivenReranker(neural);
    const r = new HybridRetriever({
      memoryStore: memoryStore as unknown as MemoryStore,
      rerankerService: reranker as unknown as RerankerService,
      splitAmbiguousThreshold: 0.3,
    });
    for (const t of traces) r.bm25.addDocument(t.id, t.content);
    const result = await r.retrieve('probe', neutralMood, scope, { recallTopK: 10 });
    expect(reranker.callCount).toBe(2);
    expect(reranker.calls[1].docIds).toHaveLength(6);
    expect(result.diagnostics.splitOnAmbiguous?.candidateCount).toBe(3);
    expect(result.diagnostics.splitOnAmbiguous?.replacedIds).toEqual([]);
  });

  it('replaces content only when winning half outscores original', async () => {
    const longContent = 'probe first half sentence. probe second half sentence with lots of extra padding so splitting works right here.';
    const traces = [
      mkTrace('t0', 0.9, longContent),
      mkTrace('t1', 0.8, longContent),
      mkTrace('t2', 0.7, longContent),
    ];
    const memoryStore = new FakeMemoryStore(traces);
    const neural: Record<string, number> = { t0: 0.9, t1: 0.5, t2: 0.2 };
    neural['t2::a'] = 0.1;
    neural['t2::b'] = 0.7;
    neural['t1::a'] = 0.0;
    neural['t1::b'] = 0.0;
    const reranker = new TableDrivenReranker(neural);
    const r = new HybridRetriever({
      memoryStore: memoryStore as unknown as MemoryStore,
      rerankerService: reranker as unknown as RerankerService,
      splitAmbiguousThreshold: 0.34,
    });
    for (const t of traces) r.bm25.addDocument(t.id, t.content);
    const result = await r.retrieve('probe', neutralMood, scope, { recallTopK: 10 });
    const replaced = result.retrieved.find((t) => t.id === 't2');
    expect(replaced).toBeDefined();
    expect(replaced!.content).toBe('probe second half sentence with lots of extra padding so splitting works right here.');
    const unchanged = result.retrieved.find((t) => t.id === 't1');
    expect(unchanged).toBeDefined();
    expect(unchanged!.content).toBe(longContent);
    expect(result.diagnostics.splitOnAmbiguous?.replacedIds).toEqual(['t2']);
  });

  it('split disabled (threshold=0 or undefined) → no second rerank call', async () => {
    const traces = [mkTrace('t0', 0.9, 'probe some content'), mkTrace('t1', 0.8, 'probe other content')];
    const memoryStore = new FakeMemoryStore(traces);
    const neural: Record<string, number> = { t0: 0.9, t1: 0.8 };
    const reranker = new TableDrivenReranker(neural);
    const r = new HybridRetriever({
      memoryStore: memoryStore as unknown as MemoryStore,
      rerankerService: reranker as unknown as RerankerService,
    });
    for (const t of traces) r.bm25.addDocument(t.id, t.content);
    const result = await r.retrieve('probe', neutralMood, scope, { recallTopK: 10 });
    expect(reranker.callCount).toBe(1);
    expect(result.diagnostics.splitOnAmbiguous).toBeUndefined();
  });
});

class HydratingFakeMemoryStore {
  private readonly byId = new Map<string, ScoredMemoryTrace>();
  private readonly deletedIds = new Set<string>();
  public queryCalls: Array<{ query: string; opts: CognitiveRetrievalOptions }> = [];
  public hydratedRequests: string[][] = [];
  public scoreForRecallCalls = 0;

  constructor(
    private readonly denseOrder: ScoredMemoryTrace[],
    extraCatalog: ScoredMemoryTrace[] = [],
    private readonly mode: 'loadTracesForRecall' | 'getTraceOnly' = 'loadTracesForRecall',
  ) {
    for (const t of [...denseOrder, ...extraCatalog]) {
      this.byId.set(t.id, t);
    }
    if (this.mode === 'getTraceOnly') {
      (this as { loadTracesForRecall?: unknown }).loadTracesForRecall = undefined;
      (this as { scoreForRecall?: unknown }).scoreForRecall = undefined;
    }
  }

  markDeleted(id: string): void {
    this.deletedIds.add(id);
  }

  isDeleted(id: string): boolean {
    return this.deletedIds.has(id);
  }

  getTrace(id: string): MemoryTrace | undefined {
    return this.byId.get(id);
  }

  async loadTracesForRecall(ids: readonly string[]): Promise<{ traces: Map<string, MemoryTrace>; unread: number }> {
    this.hydratedRequests.push([...ids]);
    const traces = new Map<string, MemoryTrace>();
    for (const id of ids) {
      if (this.deletedIds.has(id)) continue;
      const t = this.byId.get(id);
      if (t && t.isActive) traces.set(id, t);
    }
    return { traces, unread: 0 };
  }

  scoreForRecall(traces: readonly MemoryTrace[], _mood: PADState, _opts?: { now?: number }): ScoredMemoryTrace[] {
    this.scoreForRecallCalls += 1;
    return traces.map((t) => ({
      ...t,
      retrievalScore: 0.28,
      scoreBreakdown: {
        strengthScore: 0.5,
        similarityScore: 0,
        recencyScore: 1,
        emotionalCongruenceScore: 0,
        graphActivationScore: 0,
        importanceScore: 1,
      },
    }));
  }

  async query(q: string, _mood: PADState, opts: CognitiveRetrievalOptions) {
    this.queryCalls.push({ query: q, opts });
    return {
      scored: this.denseOrder.slice(0, opts.topK ?? 10),
      partial: [],
      timings: { vectorSearchMs: 1, scoringMs: 1 },
    };
  }
}

function makeStubLocalProvider(
  scoreTable: Record<string, number>,
  opts: {
    defaultScore?: number;
    initGate?: Promise<void>;
    onDispose?: () => void;
    onRerank?: (docIds: string[], query: string) => void;
  } = {},
): RecallRerankProvider {
  return {
    providerId: 'local',
    isAvailable: async () => true,
    initialize: async () => {
      if (opts.initGate) await opts.initGate;
    },
    dispose: async () => {
      opts.onDispose?.();
    },
    rerank: async (input) => {
      opts.onRerank?.(
        input.documents.map((d) => d.id),
        input.query,
      );
      return {
        results: input.documents.map((d) => ({
          id: d.id,
          content: d.content,
          relevanceScore: scoreTable[d.id] ?? opts.defaultScore ?? 0.1,
          originalScore: d.originalScore,
        })),
      };
    },
  };
}

describe('A3 F1: Sparse-only BM25 survival + dedicated sparseReserve', () => {
  it('hydrates rank-1 sparse-only hit outside dense top-30 (corpus=45), reserves slot in top-20 window, and promotes to #1', async () => {
    const denseTraces = Array.from({ length: 44 }, (_, i) =>
      mkTrace(`d${i}`, 0.95 - i * 0.01, `general topic background filler note number ${i}`),
    );
    const sparseExact = mkTrace(
      's-exact',
      0.25,
      'Emergency serial key is ZX-9042-OMEGA stored in vault seven.',
    );

    const store = new HydratingFakeMemoryStore(denseTraces, [sparseExact]);
    let windowSentToLocal: string[] = [];
    const retriever = HybridRetriever.createTiered({
      memoryStore: store as unknown as MemoryStore,
      localRerankDeps: {
        createProvider: () =>
          makeStubLocalProvider(
            { 's-exact': 0.99 },
            {
              defaultScore: 0.08,
              onRerank: (docIds) => {
                windowSentToLocal = docIds;
              },
            },
          ),
      },
    });
    await retriever.ready();

    for (const t of denseTraces) retriever.bm25.addDocument(t.id, t.content);
    retriever.bm25.addDocument(sparseExact.id, sparseExact.content);

    const result = await retriever.retrieve('ZX-9042-OMEGA', neutralMood, scope, {
      recallTopK: 10,
    });

    // Dense returned 30 items (d0..d29), omitting s-exact completely.
    expect(result.diagnostics.stageIds?.dense).toHaveLength(30);
    expect(result.diagnostics.stageIds?.dense).not.toContain('s-exact');
    // s-exact was hydrated directly from sparseResults and reserved inside the 20-doc rerank window.
    expect(store.hydratedRequests).toEqual([['s-exact']]);
    expect(windowSentToLocal).toHaveLength(20);
    expect(windowSentToLocal).toContain('s-exact');
    // Cross-encoder promoted s-exact to rank #1!
    expect(result.retrieved[0].id).toBe('s-exact');
    expect(result.diagnostics.sparseHydration).toMatchObject({
      sparseOnlyCount: 1,
      hydratedCount: 1,
      skippedCount: 0,
      reservedInRerank: 1,
    });

    await retriever.dispose();
  });

  it('supports getTrace + isDeleted fallback and enforces scope, isActive, and supersededBy eligibility', async () => {
    const denseTraces = [mkTrace('d0', 0.9, 'alpha topic')];
    const wrongScope: ScoredMemoryTrace = {
      ...mkTrace('s-wrong-scope', 0.7, 'alpha needle'),
      scopeId: 'other-user',
    };
    const inactive: ScoredMemoryTrace = {
      ...mkTrace('s-inactive', 0.7, 'alpha needle'),
      isActive: false,
    };
    const deleted = mkTrace('s-deleted', 0.7, 'alpha needle');
    const superseded = {
      ...mkTrace('s-superseded', 0.7, 'alpha needle old city NYC'),
      supersededBy: 'd0',
    } as ScoredMemoryTrace;
    const validSparse = mkTrace('s-valid', 0.7, 'alpha needle live');

    const store = new HydratingFakeMemoryStore(
      denseTraces,
      [wrongScope, inactive, deleted, superseded, validSparse],
      'getTraceOnly',
    );
    store.markDeleted('s-deleted');

    const retriever = new HybridRetriever({
      memoryStore: store as unknown as MemoryStore,
    });
    for (const t of [denseTraces[0], wrongScope, inactive, deleted, superseded, validSparse]) {
      retriever.bm25.addDocument(t.id, t.content);
    }

    const currentResult = await retriever.retrieve('What is my latest alpha needle?', neutralMood, scope, {
      recallTopK: 10,
      at: 1_700_000_000_000,
    });
    const currentIds = currentResult.retrieved.map((t) => t.id);
    expect(currentIds).toContain('s-valid');
    expect(currentIds).not.toContain('s-wrong-scope');
    expect(currentIds).not.toContain('s-inactive');
    expect(currentIds).not.toContain('s-deleted');
    expect(currentIds).not.toContain('s-superseded');
    expect(store.queryCalls[0].opts.at).toBe(1_700_000_000_000);

    // Historical-prior phrasing auto-enables includeSuperseded via isHistoricalPriorQuery
    const historicalResult = await retriever.retrieve(
      'Where did I live before alpha needle?',
      neutralMood,
      scope,
      { recallTopK: 10 },
    );
    expect(historicalResult.retrieved.map((t) => t.id)).toContain('s-superseded');
  });

  it('isHistoricalPriorQuery distinguishes prior-state cues from current-state overrides', () => {
    expect(isHistoricalPriorQuery('Where did I live before Berlin?')).toBe(true);
    expect(isHistoricalPriorQuery('What did I previously prefer?')).toBe(true);
    expect(isHistoricalPriorQuery('What was my first job?')).toBe(true);
    expect(isHistoricalPriorQuery('What is my latest preference?')).toBe(false);
    expect(isHistoricalPriorQuery('Where do I currently live?')).toBe(false);
    expect(isHistoricalPriorQuery('What is my most recent address before taxes?')).toBe(false);
    expect(isHistoricalPriorQuery('What happened last week after lunch?')).toBe(false);
  });
});

describe('A3 F2: Opt-in localRerank, pinned SHA validation, and loading non-escalation', () => {
  it('defaults localRerank to false on new HybridRetriever() with zero local provider creation', async () => {
    const store = new FakeMemoryStore([mkTrace('t1', 0.9, 'alpha')]);
    const r = new HybridRetriever({ memoryStore: store as unknown as MemoryStore });
    r.bm25.addDocument('t1', 'alpha');
    const res = await r.retrieve('alpha', neutralMood, scope);
    expect(res.diagnostics.escalation?.localRerankStatus).toBe('none');
    expect(res.diagnostics.escalation?.mode).toBe('always');
  });

  it('exposes exact 40-char pinned HF commit SHA on DEFAULT_LOCAL_RERANK_SETTING and rejects unpinned revisions', () => {
    expect(DEFAULT_LOCAL_RERANK_SETTING).toEqual({
      kind: 'local',
      model: 'cross-encoder/ms-marco-MiniLM-L6-v2',
      revision: '233902d25c440f23af6f7d6e94d2946bac0bee0a',
      timeoutMs: 1500,
      maxCandidates: 20,
      maxSequenceLength: 256,
    });
    expect(DEFAULT_LOCAL_RERANK_SETTING.revision).toMatch(/^[0-9a-f]{40}$/);

    const store = new FakeMemoryStore([]) as unknown as MemoryStore;
    for (const badRevision of [
      'main',
      'v1.0.0',
      '233902d25c44',
      '233902D25C440F23AF6F7D6E94D2946BAC0BEE0A',
    ]) {
      expect(
        () =>
          new HybridRetriever({
            memoryStore: store,
            localRerank: {
              kind: 'local',
              model: 'cross-encoder/ms-marco-MiniLM-L6-v2',
              revision: badRevision,
            },
          }),
      ).toThrow(RecallOptionError);
    }
  });

  it('NEVER escalates reason === "loading" to LLM rerank even when gateFired and memoryQuestion are true', async () => {
    let finishLoad!: () => void;
    const initGate = new Promise<void>((resolve) => {
      finishLoad = resolve;
    });
    let disposedCount = 0;

    const traces = Array.from({ length: 6 }, (_, i) => mkTrace(`t${i}`, 0.8 - i * 0.01, `topic item ${i}`));
    const store = new FakeMemoryStore(traces);
    const llmReranker = new FakeReranker();

    const retriever = HybridRetriever.createTiered({
      memoryStore: store as unknown as MemoryStore,
      llmRerankerService: llmReranker as unknown as RerankerService,
      localRerankDeps: {
        createProvider: () =>
          makeStubLocalProvider(
            { t5: 0.99 },
            {
              defaultScore: 0.1,
              initGate,
              onDispose: () => {
                disposedCount += 1;
              },
            },
          ),
      },
    });
    for (const t of traces) retriever.bm25.addDocument(t.id, t.content);

    // Query during local cross-encoder load, using an explicit memory question:
    const coldResult = await retriever.retrieve(
      'Do you remember what I said about topic item?',
      neutralMood,
      scope,
    );
    expect(coldResult.diagnostics.escalation?.localRerankStatus).toBe('loading');
    expect(coldResult.diagnostics.escalation?.memoryQuestion).toBe(true);
    expect(coldResult.diagnostics.escalation?.llmRerankFired).toBe(false);
    expect(llmReranker.called).toBe(false);

    // Finish warm-up and verify ready() settles + subsequent query uses local cross-encoder:
    finishLoad();
    await retriever.ready();

    const warmResult = await retriever.retrieve('topic', neutralMood, scope);
    expect(warmResult.diagnostics.escalation?.localRerankStatus).toBe('applied');
    expect(warmResult.retrieved[0].id).toBe('t5');

    await retriever.dispose();
    expect(disposedCount).toBe(1);
  });

  it('does not dispose a caller-injected RecallReranker instance on HybridRetriever.dispose()', async () => {
    let externalDisposed = 0;
    const externalReranker = new RecallReranker(DEFAULT_LOCAL_RERANK_SETTING, {
      createProvider: () =>
        makeStubLocalProvider(
          {},
          {
            onDispose: () => {
              externalDisposed += 1;
            },
          },
        ),
    });
    externalReranker.start();
    await externalReranker.ready();

    const retriever = new HybridRetriever({
      memoryStore: new FakeMemoryStore([mkTrace('t1', 0.9)]) as unknown as MemoryStore,
      localRerank: externalReranker,
      escalation: { mode: 'gated' },
    });
    await retriever.dispose();
    expect(externalDisposed).toBe(0);

    await externalReranker.dispose();
    expect(externalDisposed).toBe(1);
  });
});

describe('A3 F3 + F4: Bounded AbortSignal LLM rerank, gated escalation, factGraph baseScore, and zero double-blending', () => {
  it('aborts LlmJudgeReranker at llmRerankTimeoutMs so batch 2 and Phase 2 never fire', async () => {
    const traces = Array.from({ length: 20 }, (_, i) =>
      mkTrace(`t${i}`, 0.9 - i * 0.01, `ambiguous memory trace ${i}`),
    );
    const store = new FakeMemoryStore(traces);
    let llmCallCount = 0;
    const judge = new LlmJudgeReranker({
      batchSize: 10,
      timeoutMs: 60_000,
      llmCallFn: async () => {
        llmCallCount += 1;
        return new Promise<string>(() => {});
      },
    });
    const service = new RerankerService({
      config: { providers: [{ providerId: 'llm-judge' }], defaultProviderId: 'llm-judge' },
    });
    service.registerProvider(judge);

    const retriever = new HybridRetriever({
      memoryStore: store as unknown as MemoryStore,
      llmRerankerService: service,
      escalation: {
        mode: 'gated',
        llmRerankTimeoutMs: 40,
      },
    });
    // Dense-only hits give flat RRF margin (~0.0615 < 0.15) -> triggers gated LLM rerank
    const result = await retriever.retrieve('ambiguous query', neutralMood, scope, {
      recallTopK: 5,
    });

    await new Promise((r) => setTimeout(r, 40));
    expect(result.diagnostics.escalation?.llmRerankFired).toBe(true);
    expect(llmCallCount).toBe(1);
    expect(result.retrieved.map((t) => t.id)).toEqual(['t0', 't1', 't2', 't3', 't4']);
  });

  it('skips HyDE, LLM rerank, and split on decisive dual-consensus queries under gated mode (0 LLM calls)', async () => {
    // d0 is rank 1 on BOTH dense and BM25; d1..d5 are dense-only -> top5RrfMargin = 0.343 >= 0.15
    const traces = [
      mkTrace('d0', 0.95, 'unique-anchor-token decisive result'),
      mkTrace('d1', 0.85, 'background alpha'),
      mkTrace('d2', 0.84, 'background beta'),
      mkTrace('d3', 0.83, 'background gamma'),
      mkTrace('d4', 0.82, 'background delta'),
    ];
    const store = new FakeMemoryStore(traces);
    const hyde = new FakeHyde('unused hypothesis');
    const llmReranker = new FakeReranker();

    const retriever = HybridRetriever.createTiered({
      memoryStore: store as unknown as MemoryStore,
      hydeRetriever: hyde as unknown as import('../../../../rag/HydeRetriever.js').HydeRetriever,
      llmRerankerService: llmReranker as unknown as RerankerService,
      splitAmbiguousThreshold: 0.3,
      localRerankDeps: {
        createProvider: () => makeStubLocalProvider({ d0: 0.92 }, { defaultScore: 0.2 }),
      },
    });
    await retriever.ready();
    retriever.bm25.addDocument('d0', 'unique-anchor-token decisive result');

    const result = await retriever.retrieve('unique-anchor-token', neutralMood, scope, {
      recallTopK: 5,
    });

    expect(result.diagnostics.escalation?.top5RrfMargin).toBeGreaterThan(0.3);
    expect(result.diagnostics.escalation?.hydeFired).toBe(false);
    expect(result.diagnostics.escalation?.localRerankStatus).toBe('applied');
    expect(result.diagnostics.escalation?.llmRerankFired).toBe(false);
    expect(result.diagnostics.escalation?.splitFired).toBe(false);
    expect(hyde.calls).toHaveLength(0);
    expect(llmReranker.called).toBe(false);
    expect(result.retrieved[0].id).toBe('d0');

    await retriever.dispose();
  });

  it('preserves baseScore = 1.0 for factGraphTraces, replaces local score on LLM escalation (zero double-blend), and isolates unrerankedTail', async () => {
    const factStore = new FactStore();
    factStore.upsert('user', 'u1', [
      {
        subject: 'user',
        predicate: 'livesIn',
        object: 'Zurich',
        timestamp: Date.parse('2026-04-01'),
        sourceTraceIds: ['src-1'],
        sourceSpan: 'I moved to Zurich',
      },
    ]);

    // 25 dense traces with high raw retrievalScore (0.99) in the tail (d20..d24)
    const denseTraces = Array.from({ length: 25 }, (_, i) =>
      mkTrace(`d${i}`, 0.99, `dense item ${i} content`),
    );
    const store = new FakeMemoryStore(denseTraces);

    // Local gives low confidence (max 0.20 < 0.35 floor) so gated mode escalates to LLM reranker.
    const llmTable: Record<string, number> = { d2: 0.9 };
    const llmReranker = new TableDrivenReranker(llmTable);

    const retriever = HybridRetriever.createTiered({
      memoryStore: store as unknown as MemoryStore,
      factStore,
      factGraphQueryClassifier: () => ({
        isTemporalQuestion: false,
        extractedSubjectPredicates: [{ subject: 'user', predicate: 'livesIn' }],
      }),
      llmRerankerService: llmReranker as unknown as RerankerService,
      escalation: {
        mode: 'gated',
        maxRerankCandidates: 20,
        localConfidenceFloor: 0.35,
      },
      localRerankDeps: {
        createProvider: () => makeStubLocalProvider({ d1: 0.2 }, { defaultScore: 0.1 }),
      },
    });
    await retriever.ready();
    retriever.bm25.addDocument('d0', 'zurich query anchor');

    const result = await retriever.retrieve('zurich query anchor', neutralMood, scope, {
      recallTopK: 25,
    });

    expect(result.diagnostics.escalation?.llmRerankFired).toBe(true);
    const fg = result.retrieved.find((t) => t.id.startsWith('fact-graph:'));
    expect(fg).toBeDefined();
    // factGraphTrace baseScore = 1.0, llm neural = 0 -> exact 0.7 * 1.0 + 0.3 * 0 = 0.7 (never zeroed by RRF absence and never double-blended with local 0.1!)
    expect(fg!.retrievalScore).toBeCloseTo(0.7, 6);

    // d1 had local=0.20, llm=0: exact 0.7 * baseScore(d1) + 0.3 * 0 (proves local 0.20 was replaced, not double-blended)
    const d0Rrf = 0.7 / 61 + 0.3 / 61;
    const d1Rrf = 0.7 / 62;
    const expectedD1Base = d1Rrf / d0Rrf;
    const d1 = result.retrieved.find((t) => t.id === 'd1')!;
    expect(d1.retrievalScore).toBeCloseTo(0.7 * expectedD1Base, 6);

    // Unreranked tail (d19..d24, since 1 fact-graph + 19 dense filled the 20-slot rerankWindow) MUST stay at indices 20..24
    // even though their raw retrievalScore was 0.99!
    const tailIds = result.retrieved.slice(20).map((t) => t.id);
    expect(tailIds).toEqual(['d19', 'd20', 'd21', 'd22', 'd23']);

    await retriever.dispose();
  });

  it('runs reranker even when BM25 sparse list is empty while preserving sparse-empty diagnostic', async () => {
    const store = new FakeMemoryStore([mkTrace('t1', 0.9, 'first'), mkTrace('t2', 0.8, 'second')]);
    const reranker = new TableDrivenReranker({ t1: 0.1, t2: 0.99 });
    const retriever = new HybridRetriever({
      memoryStore: store as unknown as MemoryStore,
      rerankerService: reranker as unknown as RerankerService,
    });

    const result = await retriever.retrieve('no-bm25-hits', neutralMood, scope, { recallTopK: 5 });
    expect(result.diagnostics.escalations).toContain('hybrid-retriever:sparse-empty');
    expect(reranker.callCount).toBe(1);
    expect(result.retrieved[0].id).toBe('t2');
  });

  it('computeTop5RrfMargin separates dual-leg consensus from flat single-leg rankings', () => {
    const dualConsensus = [
      { score: 0.7 / 61 + 0.3 / 61 },
      { score: 0.7 / 62 },
      { score: 0.7 / 63 },
      { score: 0.7 / 64 },
      { score: 0.7 / 65 },
    ];
    const flatSingleLeg = [
      { score: 0.7 / 61 },
      { score: 0.7 / 62 },
      { score: 0.7 / 63 },
      { score: 0.7 / 64 },
      { score: 0.7 / 65 },
    ];
    expect(computeTop5RrfMargin(dualConsensus)).toBeGreaterThan(0.3);
    expect(computeTop5RrfMargin(flatSingleLeg)).toBeLessThan(0.1);
    expect(computeTop5RrfMargin([{ score: 0.01 }])).toBe(0);
  });

  it('merges gated HyDE dense candidates into denseById via 3-way RRF BEFORE sparse hydration while keeping BM25 on raw query', async () => {
    const rawTraces = [mkTrace('r0', 0.85, 'raw query match alpha'), mkTrace('r1', 0.8, 'raw query match beta')];
    const hydeOnlyTrace = mkTrace('h-hyde', 0.92, 'expanded semantic concept mortgage refinance rate');
    const sparseOnlyTrace = mkTrace('s-only', 0.4, 'raw token exact match');

    const querySpecificStore = {
      hydratedIds: [] as string[],
      queries: [] as string[],
      async query(q: string) {
        this.queries.push(q);
        const scored = q.includes('HYPOTHESIS') ? [hydeOnlyTrace, rawTraces[0]] : rawTraces;
        return { scored, partial: [], timings: { vectorSearchMs: 1, scoringMs: 1 } };
      },
      async loadTracesForRecall(ids: readonly string[]) {
        this.hydratedIds.push(...ids);
        const traces = new Map<string, MemoryTrace>();
        for (const id of ids) {
          if (id === 's-only') traces.set(id, sparseOnlyTrace);
          if (id === 'h-hyde') traces.set(id, hydeOnlyTrace);
        }
        return { traces, unread: 0 };
      },
      scoreForRecall(traces: readonly MemoryTrace[]) {
        return traces.map((t) => ({ ...(t as ScoredMemoryTrace) }));
      },
    };

    const hyde = new FakeHyde('HYPOTHESIS mortgage refinance details');
    const retriever = new HybridRetriever({
      memoryStore: querySpecificStore as unknown as MemoryStore,
      hydeRetriever: hyde as unknown as import('../../../../rag/HydeRetriever.js').HydeRetriever,
      escalation: { mode: 'gated' },
    });

    // Put raw token on h-hyde AND s-only, and put HYPOTHESIS token on a trap doc that MUST NOT match raw BM25!
    retriever.bm25.addDocument('h-hyde', 'rawanchor expanded');
    retriever.bm25.addDocument('s-only', 'rawanchor exact');
    retriever.bm25.addDocument('trap-hyde-bm25', 'HYPOTHESIS only');

    const result = await retriever.retrieve('What did I say about rawanchor?', neutralMood, scope, {
      recallTopK: 10,
    });

    expect(result.diagnostics.escalation?.hydeFired).toBe(true);
    expect(querySpecificStore.queries).toEqual([
      'What did I say about rawanchor?',
      'HYPOTHESIS mortgage refinance details',
    ]);
    // BM25 stayed on raw query: trap-hyde-bm25 never appeared in sparse stage!
    expect(result.diagnostics.stageIds?.sparse).not.toContain('trap-hyde-bm25');
    // h-hyde was merged into denseById by Step 2 BEFORE Step 3 hydration, so only s-only needed hydration!
    expect(querySpecificStore.hydratedIds).toEqual(['s-only']);
    const retrievedIds = result.retrieved.map((t) => t.id);
    expect(retrievedIds).toContain('h-hyde');
    expect(retrievedIds).toContain('s-only');
  });
});

describe('A3 review regressions: linear-time predicate, lexical scope pre-filter, weights, deadlines, validation, and split policy', () => {
  it('runs isHistoricalPriorQuery in linear time O(n) on pathological multi-space inputs', () => {
    const start = Date.now();
    const nonHistorical = `where did i${' '.repeat(50_000)}live today?`;
    const historical = `where did i${' '.repeat(50_000)}live first?`;
    expect(isHistoricalPriorQuery(nonHistorical)).toBe(false);
    expect(isHistoricalPriorQuery(historical)).toBe(true);
    expect(Date.now() - start).toBeLessThan(200);
  });

  it('filters out 35 higher-BM25 other-scope hits BEFORE the overFetchTopK cutoff so rank-36 in-scope match survives', async () => {
    const denseTraces = [mkTrace('d0', 0.85, 'unrelated dense topic')];
    const otherScopeTraces: ScoredMemoryTrace[] = Array.from({ length: 35 }, (_, i) => ({
      ...mkTrace(
        `other-${i}`,
        0.9,
        'OMEGAKEY OMEGAKEY OMEGAKEY OMEGAKEY high frequency wrong scope',
      ),
      scopeId: 'other-user',
    }));
    const targetTrace = mkTrace('target-36', 0.4, 'Single mention of OMEGAKEY in target scope.');

    const store = new HydratingFakeMemoryStore(denseTraces, [...otherScopeTraces, targetTrace]);
    const retriever = HybridRetriever.createTiered({
      memoryStore: store as unknown as MemoryStore,
      localRerankDeps: {
        createProvider: () =>
          makeStubLocalProvider({ 'target-36': 0.98 }, { defaultScore: 0.1 }),
      },
    });
    await retriever.ready();

    retriever.bm25.addDocument(denseTraces[0].id, denseTraces[0].content);
    for (const o of otherScopeTraces) retriever.bm25.addDocument(o.id, o.content);
    retriever.bm25.addDocument(targetTrace.id, targetTrace.content);

    const result = await retriever.retrieve('OMEGAKEY', neutralMood, scope, { recallTopK: 10 });

    expect(result.diagnostics.stageIds?.sparse).toEqual(['target-36']);
    expect(result.retrieved[0].id).toBe('target-36');

    await retriever.dispose();
  });

  it('preserves caller sparseWeight: 0 when HyDE succeeds so lexical matches receive zero fusion boost', async () => {
    const d0 = mkTrace('d0', 0.9, 'dense top candidate');
    const d1 = mkTrace('d1', 0.85, 'dense second candidate lexicaltoken');
    const store = new FakeMemoryStore([d0, d1]);
    const hyde = new FakeHyde('expanded dense hypothesis');

    const retriever = new HybridRetriever({
      memoryStore: store as unknown as MemoryStore,
      hydeRetriever: hyde as unknown as import('../../../../rag/HydeRetriever.js').HydeRetriever,
      escalation: { mode: 'always' },
    });
    // Give d1 a strong BM25 rank-1 hit while d0 is absent from BM25.
    // With sparseWeight: 0 and denseWeight: 1, d0 (rank 1 in both raw & HyDE dense) MUST beat d1!
    retriever.bm25.addDocument('d1', 'lexicaltoken lexicaltoken');

    const result = await retriever.retrieve('lexicaltoken', neutralMood, scope, {
      recallTopK: 2,
      denseWeight: 1,
      sparseWeight: 0,
    });

    expect(result.diagnostics.escalation?.hydeFired).toBe(true);
    expect(result.retrieved.map((t) => t.id)).toEqual(['d0', 'd1']);
  });

  it('enforces localRerankTimeoutMs deadline on both main and split passes without mutating caller-injected RecallReranker', async () => {
    let callNum = 0;
    const injectedMainStall = new RecallReranker(
      { ...DEFAULT_LOCAL_RERANK_SETTING, timeoutMs: 5000 },
      {
        createProvider: () => ({
          providerId: 'local',
          isAvailable: async () => true,
          initialize: async () => undefined,
          rerank: () => new Promise(() => {}),
        }),
      },
    );
    injectedMainStall.start();
    await injectedMainStall.ready();

    const traces = [mkTrace('t0', 0.9, 'alpha first'), mkTrace('t1', 0.8, 'alpha second')];
    const rMain = new HybridRetriever({
      memoryStore: new FakeMemoryStore(traces) as unknown as MemoryStore,
      localRerank: injectedMainStall,
      escalation: { mode: 'never', localRerankTimeoutMs: 25 },
    });
    for (const t of traces) rMain.bm25.addDocument(t.id, t.content);

    const tStart = Date.now();
    const resMain = await rMain.retrieve('alpha', neutralMood, scope);
    expect(Date.now() - tStart).toBeLessThan(500);
    expect(resMain.diagnostics.escalation?.localRerankStatus).toBe('timeout');
    expect(resMain.retrieved.map((t) => t.id)).toEqual(['t0', 't1']);

    // Split pass local deadline: pass 1 succeeds quickly, pass 2 (split) stalls past localRerankTimeoutMs -> keeps original text!
    const longText =
      'alpha sentence one in full trace. alpha sentence two with extra padding characters to split cleanly.';
    const splitTraces = [mkTrace('s0', 0.9, longText), mkTrace('s1', 0.8, longText)];
    const injectedSplitStall = new RecallReranker(
      { ...DEFAULT_LOCAL_RERANK_SETTING, timeoutMs: 5000 },
      {
        createProvider: () => ({
          providerId: 'local',
          isAvailable: async () => true,
          initialize: async () => undefined,
          rerank: async (input) => {
            callNum += 1;
            if (callNum === 2) {
              return new Promise(() => {});
            }
            return {
              results: input.documents.map((d, idx) => ({
                id: d.id,
                content: d.content,
                relevanceScore: idx === 0 ? 0.8 : 0.3,
              })),
            };
          },
        }),
      },
    );
    injectedSplitStall.start();
    await injectedSplitStall.ready();

    const rSplit = new HybridRetriever({
      memoryStore: new FakeMemoryStore(splitTraces) as unknown as MemoryStore,
      localRerank: injectedSplitStall,
      splitAmbiguousThreshold: 0.5,
      escalation: { mode: 'always', localRerankTimeoutMs: 25 },
    });
    for (const t of splitTraces) rSplit.bm25.addDocument(t.id, t.content);

    const resSplit = await rSplit.retrieve('alpha', neutralMood, scope);
    expect(resSplit.retrieved.find((t) => t.id === 's1')?.content).toBe(longText);
    expect(resSplit.diagnostics.splitOnAmbiguous?.replacedIds).toEqual([]);

    await injectedMainStall.dispose();
    await injectedSplitStall.dispose();
  });

  it('honors escalateOnMemoryQuestion: false when local reranker is unavailable and RRF margin is decisive', async () => {
    const traces = [
      mkTrace('d0', 0.95, 'anchor decisive hit'),
      mkTrace('d1', 0.85, 'other 1'),
      mkTrace('d2', 0.84, 'other 2'),
      mkTrace('d3', 0.83, 'other 3'),
      mkTrace('d4', 0.82, 'other 4'),
    ];
    const llmReranker = new FakeReranker();
    const retriever = HybridRetriever.createTiered({
      memoryStore: new FakeMemoryStore(traces) as unknown as MemoryStore,
      llmRerankerService: llmReranker as unknown as RerankerService,
      escalation: {
        mode: 'gated',
        escalateOnMemoryQuestion: false,
      },
      localRerankDeps: {
        createProvider: () => ({
          providerId: 'local',
          isAvailable: async () => false,
          rerank: async () => ({ results: [] }),
        }),
      },
    });
    await retriever.ready();
    retriever.bm25.addDocument('d0', 'remember anchor decisive hit');

    const result = await retriever.retrieve(
      'Do you remember anchor decisive hit?',
      neutralMood,
      scope,
    );
    expect(result.diagnostics.escalation?.localRerankStatus).toBe('unavailable');
    expect(result.diagnostics.escalation?.memoryQuestion).toBe(true);
    expect(result.diagnostics.escalation?.llmRerankFired).toBe(false);
    expect(llmReranker.called).toBe(false);

    await retriever.dispose();
  });

  it('ignores unknown IDs and out-of-range scores from reranker, preserving preceding local scores', async () => {
    const traces = [mkTrace('t0', 0.9, 'alpha zero'), mkTrace('t1', 0.8, 'alpha one')];
    const badLlmService = {
      async rerank() {
        return {
          results: [
            { id: 'unknown-doc', relevanceScore: 0.95 },
            { id: 't0', relevanceScore: 2.5 },
            { id: 't1', relevanceScore: -0.4 },
          ],
        };
      },
    };

    const retriever = HybridRetriever.createTiered({
      memoryStore: new FakeMemoryStore(traces) as unknown as MemoryStore,
      llmRerankerService: badLlmService as unknown as RerankerService,
      escalation: { mode: 'gated', localConfidenceFloor: 0.35 },
      localRerankDeps: {
        // Local puts t1 (0.30) ahead of t0 (0.10), below 0.35 floor -> triggers LLM escalation
        createProvider: () => makeStubLocalProvider({ t0: 0.1, t1: 0.3 }),
      },
    });
    await retriever.ready();
    for (const t of traces) retriever.bm25.addDocument(t.id, t.content);

    const result = await retriever.retrieve('alpha', neutralMood, scope);
    expect(result.diagnostics.escalation?.llmRerankFired).toBe(true);
    // Invalid LLM output was rejected, so valid local scores (t1=0.30 > t0=0.10) remain intact and in [0, 1]!
    expect(result.retrieved[0].id).toBe('t1');
    for (const t of result.retrieved) {
      expect(t.retrievalScore).toBeGreaterThanOrEqual(0);
      expect(t.retrievalScore).toBeLessThanOrEqual(1);
    }

    await retriever.dispose();
  });

  it('excludes unscored traces from split refinement, caps split pairs to pass budget, and uses active LLM scorer after escalation', async () => {
    const longContent =
      'alpha opening sentence with context. alpha second sentence with plenty of extra words to allow midpoint splitting.';
    const tOmitted = mkTrace('t-omitted', 1.0, longContent);
    const tScored = mkTrace('t-scored', 0.8, longContent);

    // Partial LLM reranker omits t-omitted and scores t-scored=0.90, while rejecting t-scored halves (0.20)
    const partialLlm = {
      calls: [] as string[][],
      async rerank(input: { documents: Array<{ id: string }> }) {
        this.calls.push(input.documents.map((d) => d.id));
        const results: Array<{ id: string; relevanceScore: number }> = [];
        for (const d of input.documents) {
          if (d.id === 't-scored') results.push({ id: d.id, relevanceScore: 0.9 });
          if (d.id === 't-scored::a' || d.id === 't-scored::b') {
            results.push({ id: d.id, relevanceScore: 0.2 });
          }
        }
        return { results };
      },
    };

    // Local gives t-scored=0.20 (< 0.35 floor -> escalates to LLM) and would give t-scored::b=0.30 if mistakenly used!
    const retriever = HybridRetriever.createTiered({
      memoryStore: new FakeMemoryStore([tOmitted, tScored]) as unknown as MemoryStore,
      llmRerankerService: partialLlm as unknown as RerankerService,
      splitAmbiguousThreshold: 1.0,
      escalation: { mode: 'always', localConfidenceFloor: 0.35 },
      localRerankDeps: {
        createProvider: () =>
          makeStubLocalProvider(
            { 't-omitted': 0.2, 't-scored': 0.2, 't-scored::b': 0.3 },
            { defaultScore: 0.1 },
          ),
      },
    });
    await retriever.ready();
    retriever.bm25.addDocument('t-omitted', longContent);
    retriever.bm25.addDocument('t-scored', longContent);

    const res = await retriever.retrieve('alpha', neutralMood, scope);
    // 1) t-omitted had no LLM whole-trace score -> excluded from split call, keeps full text!
    expect(partialLlm.calls[1]).toEqual(['t-scored::a', 't-scored::b']);
    expect(res.retrieved.find((t) => t.id === 't-omitted')?.content).toBe(longContent);
    // 2) Active scorer is LLM (half 0.20 <= full 0.90), NOT local (half 0.30 > full 0.20) -> t-scored keeps full text!
    expect(res.retrieved.find((t) => t.id === 't-scored')?.content).toBe(longContent);
    expect(res.diagnostics.splitOnAmbiguous?.replacedIds).toEqual([]);
    await retriever.dispose();

    // 3) With maxRerankCandidates: 1, split pass budget is floor(1 / 2) = 0 -> never sends 2 docs!
    const singleBudgetLlm = new TableDrivenReranker({ 't-scored': 0.5 });
    const rSingle = new HybridRetriever({
      memoryStore: new FakeMemoryStore([tScored]) as unknown as MemoryStore,
      rerankerService: singleBudgetLlm as unknown as RerankerService,
      splitAmbiguousThreshold: 1.0,
      escalation: { mode: 'always', maxRerankCandidates: 1 },
    });
    rSingle.bm25.addDocument('t-scored', longContent);
    const resSingle = await rSingle.retrieve('alpha', neutralMood, scope);
    expect(singleBudgetLlm.callCount).toBe(1);
    expect(resSingle.diagnostics.splitOnAmbiguous?.candidateCount).toBe(0);

    // 4) Batch-relative LlmJudgeReranker compares [full, halfA, halfB] in the SAME pass!
    const judge = new LlmJudgeReranker({
      llmCallFn: async (system, user) => {
        if (system.includes('relevance scorer')) {
          return JSON.stringify((user.match(/^\[\d+\]/gm) ?? []).map(() => 7));
        }
        if (user.includes('t-scored::full')) {
          return JSON.stringify(['t-scored::b', 't-scored::full', 't-scored::a']);
        }
        return JSON.stringify(['t-top', 't-scored']);
      },
    });
    const judgeService = new RerankerService({
      config: { providers: [{ providerId: 'llm-judge' }], defaultProviderId: 'llm-judge' },
    });
    judgeService.registerProvider(judge);

    const rJudge = new HybridRetriever({
      memoryStore: new FakeMemoryStore([
        mkTrace('t-top', 0.9, 'alpha top short trace'),
        mkTrace('t-scored', 0.8, longContent),
      ]) as unknown as MemoryStore,
      rerankerService: judgeService,
      splitAmbiguousThreshold: 0.5,
      escalation: { mode: 'always', maxRerankCandidates: 6 },
    });
    rJudge.bm25.addDocument('t-top', 'alpha top short trace');
    rJudge.bm25.addDocument('t-scored', longContent);
    const resJudge = await rJudge.retrieve('alpha', neutralMood, scope);
    expect(resJudge.diagnostics.splitOnAmbiguous?.replacedIds).toEqual(['t-scored']);
    const refined = resJudge.retrieved.find((t) => t.id === 't-scored')!;
    expect(refined.content).toBe(
      'alpha second sentence with plenty of extra words to allow midpoint splitting.',
    );
    // Unsplit blended score was 0.7 * 0.8 + 0.3 * 0.5 = 0.71; winning half boosted it monotonically to 0.7 * 0.8 + 0.3 * 1.0 = 0.86
    expect(refined.retrievalScore).toBeGreaterThan(0.71);
  });
});

describe('A3 round-2 review regressions: trailing/non-temporal before, localRerank kind guard, deferMechanisms, empty HyDE, eligible hydration quota, and sparseWeight=0 floor', () => {
  it('recognizes trailing "before" on prior-state questions and rejects non-temporal "before <noun>"', () => {
    expect(isHistoricalPriorQuery('Where did I live before?')).toBe(true);
    expect(isHistoricalPriorQuery('Where had I worked before?')).toBe(true);
    expect(isHistoricalPriorQuery('Where did I live before Berlin?')).toBe(true);
    expect(isHistoricalPriorQuery('Who was my manager before Alice?')).toBe(true);
    expect(isHistoricalPriorQuery('What is my income before taxes?')).toBe(false);
    expect(isHistoricalPriorQuery('Check checklist before flight')).toBe(false);
    expect(isHistoricalPriorQuery('Where do I currently live?')).toBe(false);
  });

  it('rejects RecallReranker instances with kind !== "local" when passed to localRerank', () => {
    const llmRecallReranker = new RecallReranker({
      kind: 'llm',
      model: 'gpt-4o-mini',
      invoke: async () => '[]',
    });
    expect(llmRecallReranker.kind).toBe('llm');
    expect(
      () =>
        new HybridRetriever({
          memoryStore: new FakeMemoryStore([]) as unknown as MemoryStore,
          localRerank: llmRecallReranker,
        }),
    ).toThrow(RecallOptionError);
  });

  it('passes deferMechanisms: true on both raw and HyDE queries and calls raw completeRetrieval once with truncated traces', async () => {
    const t0 = mkTrace('t0', 0.9, 'alpha first');
    const t1 = mkTrace('t1', 0.85, 'alpha second');
    const t2 = mkTrace('t2', 0.8, 'alpha third');

    const internalCalls: Array<{ query: string; internal: unknown }> = [];
    const rawCompletedWith: ScoredMemoryTrace[][] = [];
    let hydeCompletedCount = 0;

    const deferringStore = {
      async query(
        q: string,
        _mood: PADState,
        _opts: CognitiveRetrievalOptions,
        internal?: { deferMechanisms?: boolean },
      ) {
        internalCalls.push({ query: q, internal });
        const isHyde = q.includes('HYPO');
        return {
          scored: [t0, t1, t2],
          partial: [],
          timings: { vectorSearchMs: 1, scoringMs: 1 },
          completeRetrieval: (selected: ScoredMemoryTrace[]) => {
            if (isHyde) {
              hydeCompletedCount += 1;
            } else {
              rawCompletedWith.push(selected);
            }
          },
        };
      },
    };

    const hyde = new FakeHyde('HYPO expanded');
    const retriever = new HybridRetriever({
      memoryStore: deferringStore as unknown as MemoryStore,
      hydeRetriever: hyde as unknown as import('../../../../rag/HydeRetriever.js').HydeRetriever,
      escalation: { mode: 'always' },
    });
    retriever.bm25.addDocument('t0', 'alpha first');

    const res = await retriever.retrieve('alpha', neutralMood, scope, { recallTopK: 2 });
    expect(internalCalls).toEqual([
      { query: 'alpha', internal: { deferMechanisms: true } },
      { query: 'HYPO expanded', internal: { deferMechanisms: true } },
    ]);
    expect(hydeCompletedCount).toBe(0);
    expect(rawCompletedWith).toHaveLength(1);
    expect(rawCompletedWith[0].map((t) => t.id)).toEqual(res.retrieved.map((t) => t.id));
    expect(rawCompletedWith[0]).toHaveLength(2);
  });

  it('preserves raw fusion ranking when hydeDenseScored is empty so raw dense weight is not diluted', async () => {
    // Under raw 0.7/0.3 RRF:
    // tA (dense=1, sparse=3): 0.7/61 + 0.3/63 = 0.016237
    // tB (dense=2, sparse=1): 0.7/62 + 0.3/61 = 0.016208 -> tA > tB!
    // If empty HyDE diluted raw dense weight to 0.4375, tB (0.011975) would wrongly beat tA (0.011934).
    const tA = mkTrace('tA', 0.9, 'token');
    const tB = mkTrace('tB', 0.85, 'token token token');
    const tC = mkTrace('tC', 0.5, 'token token');

    const emptyHydeStore = {
      async query(q: string) {
        return {
          scored: q.includes('EMPTY_HYPO') ? [] : [tA, tB],
          partial: [],
          timings: { vectorSearchMs: 1, scoringMs: 1 },
        };
      },
    };

    const retriever = new HybridRetriever({
      memoryStore: emptyHydeStore as unknown as MemoryStore,
      hydeRetriever: new FakeHyde('EMPTY_HYPO') as unknown as import('../../../../rag/HydeRetriever.js').HydeRetriever,
      escalation: { mode: 'always' },
    });
    retriever.bm25.addDocument('tB', 'token token token');
    retriever.bm25.addDocument('tC', 'token token');
    retriever.bm25.addDocument('tA', 'token');

    const result = await retriever.retrieve('token', neutralMood, scope, { recallTopK: 2 });
    expect(result.diagnostics.escalation?.hydeFired).toBe(true);
    expect(result.retrieved.map((t) => t.id)).toEqual(['tA', 'tB']);
  });

  it('applies sparseHydrateQuota to eligible sparse-only candidates so 20 cold ineligible IDs do not drop the 21st valid hit', async () => {
    const denseTop = mkTrace('d0', 0.9, 'unrelated dense');
    const coldIneligible: ScoredMemoryTrace[] = Array.from({ length: 20 }, (_, i) => ({
      ...mkTrace(`cold-bad-${i}`, 0.7, 'RARELEXEME RARELEXEME RARELEXEME wrong scope'),
      scopeId: 'other-user',
    }));
    const coldValid = mkTrace('cold-good-20', 0.6, 'RARELEXEME target scope hit');
    const allColdMap = new Map<string, ScoredMemoryTrace>(
      [...coldIneligible, coldValid].map((t) => [t.id, t]),
    );

    // Cold store: exposes loadTracesForRecall + scoreForRecall (no sync getTrace cache), 21 total BM25 matches <= overFetchTopK (30)
    const coldStore = {
      async query() {
        return {
          scored: [denseTop],
          partial: [],
          timings: { vectorSearchMs: 1, scoringMs: 1 },
        };
      },
      async loadTracesForRecall(ids: readonly string[]) {
        const traces = new Map<string, MemoryTrace>();
        for (const id of ids) {
          const found = allColdMap.get(id);
          if (found) traces.set(id, found);
        }
        return { traces, unread: 0 };
      },
      scoreForRecall(traces: readonly MemoryTrace[]) {
        return traces.map((t) => ({ ...(t as ScoredMemoryTrace) }));
      },
    };

    const retriever = HybridRetriever.createTiered({
      memoryStore: coldStore as unknown as MemoryStore,
      escalation: { mode: 'gated', maxRerankCandidates: 20 },
      localRerankDeps: {
        createProvider: () =>
          makeStubLocalProvider({ 'cold-good-20': 0.98 }, { defaultScore: 0.1 }),
      },
    });
    await retriever.ready();

    for (const bad of coldIneligible) retriever.bm25.addDocument(bad.id, bad.content);
    retriever.bm25.addDocument(coldValid.id, coldValid.content);

    const result = await retriever.retrieve('RARELEXEME', neutralMood, scope, {
      recallTopK: 10,
    });
    expect(result.diagnostics.sparseHydration?.hydratedCount).toBe(1);
    expect(result.retrieved[0].id).toBe('cold-good-20');

    await retriever.dispose();
  });

  it('skips sparseReserve and lexical-rank baseScore floor boost when sparseWeight is zero', async () => {
    const denseHit = mkTrace('d0', 0.95, 'dense candidate');
    const sparseOnlyHit = mkTrace('s-only', 0.4, 'SPARSEZEROONLY exact token');
    const store = new HydratingFakeMemoryStore([denseHit], [sparseOnlyHit]);

    // Reranker gives sparse-only hit 1.0 and dense hit 0.0.
    // With sparseWeight: 0 under rrf-normalized, d0 has base=1.0 (blended 0.70) and s-only has base=0.0 (blended 0.30).
    const retriever = HybridRetriever.createTiered({
      memoryStore: store as unknown as MemoryStore,
      localRerankDeps: {
        createProvider: () =>
          makeStubLocalProvider({ d0: 0.0, 's-only': 1.0 }, { defaultScore: 0.0 }),
      },
    });
    await retriever.ready();
    retriever.bm25.addDocument(sparseOnlyHit.id, sparseOnlyHit.content);

    const result = await retriever.retrieve('SPARSEZEROONLY', neutralMood, scope, {
      recallTopK: 5,
      denseWeight: 1,
      sparseWeight: 0,
    });

    expect(result.diagnostics.sparseHydration?.reservedInRerank).toBe(0);
    expect(result.retrieved[0].id).toBe('d0');
    const sOut = result.retrieved.find((t) => t.id === 's-only')!;
    expect(sOut.retrievalScore).toBeCloseTo(0.3, 6);

    await retriever.dispose();
  });
});
