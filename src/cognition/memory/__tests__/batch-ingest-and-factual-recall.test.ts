/**
 * @file batch-ingest-and-factual-recall.test.ts
 * @description Unit and integration tests for:
 * - `MemoryStore.storeBatch` (batched embeddings, text deduplication, per-collection upserts,
 *   atomic SQLite Brain persistence, outer-transaction safety, single FTS5 rebuild, revived IDs,
 *   `skipGraphCopy`, and empty-embedding / mind-row fail-fast rejection)
 * - `CognitiveMemoryManager.encodeBatch` (single embedding batch call even with `mechanismsEngine`
 *   enabled, working-memory tail focus, `skipGraphCopy` + `skipAsyncSupersession`, `at` timestamp
 *   preservation, and up-front validation)
 * - `FACTUAL_SCORING_WEIGHTS` and `HybridRetriever` (`scoringWeights` + default `neutralMood`
 *   forwarding, and monotonic `[0, 1]` `retrievalScore` stamping on unreranked sparse-only BM25 hits)
 * - `chunkConversationExchanges` (2-3 turn exchanges with 1-turn sliding overlap and multi-speaker
 *   prefix preservation without double-prepending `user: `)
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  Brain,
  CognitiveMemoryManager,
  DEFAULT_SCORING_WEIGHTS,
  FACTUAL_SCORING_WEIGHTS,
  HybridRetriever,
  MemoryStore,
  SqlKnowledgeGraph,
  chunkConversationExchanges,
  scoreAndRankTraces,
  type CandidateTrace,
  type CognitiveRetrievalOptions,
  type MemoryScope,
  type MemoryTrace,
  type PADState,
  type ScoredMemoryTrace,
} from '../index.js';
import { KnowledgeGraph } from '../retrieval/graph/knowledge/KnowledgeGraph.js';
import type { IKnowledgeGraph } from '../retrieval/graph/knowledge/IKnowledgeGraph.js';
import type { IEmbeddingManager } from '../../../core/embeddings/IEmbeddingManager.js';
import type { VectorStoreProviderConfig } from '../../../core/vector-store/IVectorStore.js';
import { InMemoryVectorStore } from '../../rag/vector_stores/InMemoryVectorStore.js';
import { InMemoryWorkingMemory } from '../../substrate/memory/InMemoryWorkingMemory.js';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const NEUTRAL_MOOD: PADState = { valence: 0, arousal: 0, dominance: 0 };

function createTempSqlitePath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentos-batch-ingest-'));
  tempDirs.push(dir);
  return path.join(dir, 'brain.sqlite');
}

function deterministicEmbedding(text: string, dim = 16): number[] {
  const vec = new Array<number>(dim).fill(0);
  for (let i = 0; i < text.length; i++) {
    vec[i % dim] += (text.charCodeAt(i) * ((i % 7) + 1)) / 500;
  }
  const norm = Math.hypot(...vec) || 1;
  return vec.map((v) => (v + 0.01) / norm);
}

class CountingEmbedder {
  public calls: string[][] = [];
  public failEmptyOnSubstring?: string;

  async generateEmbeddings(input: { texts: string | string[] }) {
    const list = Array.isArray(input.texts) ? [...input.texts] : [input.texts];
    this.calls.push(list);
    const embeddings = list.map((text) => {
      if (this.failEmptyOnSubstring && text.includes(this.failEmptyOnSubstring)) {
        return [];
      }
      return deterministicEmbedding(text);
    });
    return {
      embeddings,
      model: 'counting-deterministic',
      usage: { promptTokens: 0, totalTokens: 0 },
    };
  }

  async generateEmbedding(text: string) {
    const res = await this.generateEmbeddings({ texts: text });
    return {
      embedding: res.embeddings[0],
      model: 'counting-deterministic',
      usage: { promptTokens: 0, totalTokens: 0 },
    };
  }

  getEmbeddingDimension(): number {
    return 16;
  }
}

async function createVectorStore(): Promise<InMemoryVectorStore> {
  const vs = new InMemoryVectorStore();
  await vs.initialize({
    id: `batch-vs-${Math.random()}`,
    type: 'in_memory',
    defaultEmbeddingDimension: 16,
    similarityMetric: 'cosine',
  } as VectorStoreProviderConfig);
  return vs;
}

function buildTrace(
  id: string,
  content: string,
  overrides: Partial<MemoryTrace> = {},
): MemoryTrace {
  const now = overrides.createdAt ?? 1_710_000_000_000;
  return {
    id,
    type: 'episodic',
    scope: 'user',
    scopeId: 'u-batch',
    content,
    entities: [],
    tags: ['user'],
    provenance: {
      sourceType: 'user_statement',
      sourceTimestamp: now,
      confidence: 0.9,
      verificationCount: 0,
    },
    emotionalContext: {
      valence: 0,
      arousal: 0,
      dominance: 0,
      intensity: 0,
      gmiMood: 'neutral',
    },
    encodingStrength: 0.6,
    stability: 3_600_000,
    retrievalCount: 0,
    lastAccessedAt: now,
    accessCount: 0,
    reinforcementInterval: 3_600_000,
    associatedTraceIds: [],
    createdAt: now,
    updatedAt: now,
    isActive: true,
    ...overrides,
  };
}

async function ftsAvailable(brain: Brain): Promise<boolean> {
  const row = await brain.get<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memory_traces_fts'",
  );
  return Boolean(row);
}

async function ftsMatchIds(brain: Brain, term: string): Promise<string[]> {
  const rows = await brain.all<{ id: string }>(
    `SELECT mt.id AS id
       FROM memory_traces_fts
       JOIN memory_traces mt ON mt.rowid = memory_traces_fts.rowid
      WHERE memory_traces_fts MATCH ? AND mt.deleted = 0`,
    [`"${term}"`],
  );
  return rows.map((r) => r.id);
}

describe('MemoryStore.storeBatch', () => {
  it('batches <=64 items into a single embedding call, deduplicates identical texts, and groups vector upserts by collection', async () => {
    const embedder = new CountingEmbedder();
    const vectorStore = await createVectorStore();
    const upsertSpy = vi.spyOn(vectorStore, 'upsert');
    const kg = new KnowledgeGraph();
    await kg.initialize();

    const store = new MemoryStore({
      vectorStore,
      embeddingManager: embedder as unknown as IEmbeddingManager,
      knowledgeGraph: kg as unknown as IKnowledgeGraph,
      collectionPrefix: 'cogmem',
    });

    const traces: MemoryTrace[] = [];
    for (let i = 0; i < 18; i++) {
      // Every 3rd trace repeats a shared text to verify within-batch deduplication.
      const text = i % 3 === 0 ? 'Shared factual anchor: Lisbon office' : `Unique turn number ${i}`;
      const scopeId = i < 10 ? 'user-a' : 'user-b';
      traces.push(buildTrace(`t-${i}`, text, { scopeId }));
    }

    await store.storeBatch(traces);

    // 18 traces with 6 sharing 1 string -> 13 unique strings -> 1 generateEmbeddings call.
    expect(embedder.calls).toHaveLength(1);
    expect(embedder.calls[0]).toHaveLength(13);
    // Only 2 collections ('cogmem_user_user-a' and 'cogmem_user_user-b') -> 2 vectorStore.upsert calls!
    expect(upsertSpy).toHaveBeenCalledTimes(2);
    expect(store.getTraceCount()).toBe(18);
  });

  it('persists atomically to SQLite Brain, builds FTS5 once, updates revived trace IDs cleanly, works inside outer brain.transaction, and honors skipGraphCopy', async (ctx) => {
    const dbPath = createTempSqlitePath();
    const brain = await Brain.openSqlite(dbPath, { brainId: 'batch-brain' });
    const sqlKg = new SqlKnowledgeGraph(brain);
    await sqlKg.initialize();
    const embedder = new CountingEmbedder();
    const vectorStore = await createVectorStore();

    const store = new MemoryStore({
      vectorStore,
      embeddingManager: embedder as unknown as IEmbeddingManager,
      knowledgeGraph: sqlKg,
      collectionPrefix: 'cogmem',
    });
    store.setBrain(brain);
    cleanups.push(async () => {
      store.dispose();
      await brain.close();
    });

    if (!(await ftsAvailable(brain))) ctx.skip();

    const initialBatch = [
      buildTrace('tr-1', 'My childhood dog was named Copperfield.'),
      buildTrace('tr-2', 'We rented a cabin near Silverthorne in January.'),
      buildTrace('tr-3', 'I switched my primary editor to Zed last Tuesday.'),
    ];

    await store.storeBatch(initialBatch, { skipGraphCopy: true });

    // skipGraphCopy: true leaves knowledge_nodes empty when enableGraphActivation is false.
    const kgNodeCount = await brain.get<{ n: number }>(
      `SELECT count(*) AS n FROM ${brain.tables.knowledge_nodes} WHERE brain_id = ?`,
      [brain.brainId],
    );
    expect(Number(kgNodeCount?.n ?? 0)).toBe(0);

    // Every batch-stored row is immediately searchable in FTS5.
    expect(await ftsMatchIds(brain, 'Copperfield')).toEqual(['tr-1']);
    expect(await ftsMatchIds(brain, 'Silverthorne')).toEqual(['tr-2']);
    expect(await ftsMatchIds(brain, 'Zed')).toEqual(['tr-3']);

    // Revive tr-1 inside an outer brain.transaction(...) to prove zero SQLite deadlock and clean FTS5 replacement.
    await brain.transaction(async () => {
      await store.storeBatch(
        [
          buildTrace('tr-1', 'My childhood parakeet was named Meadowlark.'),
          buildTrace('tr-4', 'Nested transaction batch trace at Windermere.'),
        ],
        { skipGraphCopy: true },
      );
    });

    expect(await ftsMatchIds(brain, 'Meadowlark')).toEqual(['tr-1']);
    expect(await ftsMatchIds(brain, 'Copperfield')).toEqual([]);
    expect(await ftsMatchIds(brain, 'Windermere')).toEqual(['tr-4']);
  });

  it('fails fast with descriptive error before persisting anything when an embedding vector is empty or rows:mind refuses', async () => {
    const dbPath = createTempSqlitePath();
    const brain = await Brain.openSqlite(dbPath, { brainId: 'failfast-brain' });
    const sqlKg = new SqlKnowledgeGraph(brain);
    await sqlKg.initialize();
    const embedder = new CountingEmbedder();
    embedder.failEmptyOnSubstring = 'POISON_EMPTY_EMBEDDING';
    const vectorStore = await createVectorStore();
    const upsertSpy = vi.spyOn(vectorStore, 'upsert');

    const store = new MemoryStore({
      vectorStore,
      embeddingManager: embedder as unknown as IEmbeddingManager,
      knowledgeGraph: sqlKg,
      collectionPrefix: 'cogmem',
    });
    store.setBrain(brain);
    cleanups.push(async () => {
      store.dispose();
      await brain.close();
    });

    await expect(
      store.storeBatch([
        buildTrace('ok-1', 'Valid sentence before failure.'),
        buildTrace('bad-2', 'Contains POISON_EMPTY_EMBEDDING trigger.'),
      ]),
    ).rejects.toThrow(/refusing to persist an empty embedding vector/);

    expect(upsertSpy).not.toHaveBeenCalled();
    const rowCount = await brain.get<{ n: number }>(
      `SELECT count(*) AS n FROM ${brain.tables.memory_traces} WHERE brain_id = ?`,
      [brain.brainId],
    );
    expect(Number(rowCount?.n ?? 0)).toBe(0);

    // rows: 'mind' rejects before calling embeddingManager at all.
    const mindEmbedder = new CountingEmbedder();
    const mindStore = new MemoryStore({
      vectorStore: await createVectorStore(),
      embeddingManager: mindEmbedder as unknown as IEmbeddingManager,
      knowledgeGraph: sqlKg,
      collectionPrefix: 'cogmem-mind',
      rows: 'mind',
    });
    cleanups.push(async () => {
      mindStore.dispose();
    });
    await expect(
      mindStore.storeBatch([buildTrace('unfiled-1', 'Plain user scope trace without mind filing')]),
    ).rejects.toThrow(/souled agent's mind/);
    expect(mindEmbedder.calls).toHaveLength(0);
  });

  it('uses targeted SQLite FTS inserts across repeated batches without invoking fullTextRebuild()', async (ctx) => {
    const dbPath = createTempSqlitePath();
    const brain = await Brain.openSqlite(dbPath, { brainId: 'targeted-fts-brain' });
    const sqlKg = new SqlKnowledgeGraph(brain);
    await sqlKg.initialize();
    const store = new MemoryStore({
      vectorStore: await createVectorStore(),
      embeddingManager: new CountingEmbedder() as unknown as IEmbeddingManager,
      knowledgeGraph: sqlKg,
      collectionPrefix: 'cogmem',
    });
    store.setBrain(brain);
    cleanups.push(async () => {
      store.dispose();
      await brain.close();
    });

    if (!(await ftsAvailable(brain))) ctx.skip();

    const rebuildSpy = vi.spyOn(brain, 'fullTextRebuild');

    await store.storeBatch([
      buildTrace('b1-1', 'First batch needle Alderwood.'),
      buildTrace('b1-2', 'First batch needle Birchcliff.'),
    ]);
    await store.storeBatch([
      buildTrace('b2-1', 'Second batch needle Cedarhurst.'),
      buildTrace('b1-2', 'Revived second batch needle Driftwood.'),
    ]);

    expect(rebuildSpy).not.toHaveBeenCalled();
    expect(await ftsMatchIds(brain, 'Alderwood')).toEqual(['b1-1']);
    expect(await ftsMatchIds(brain, 'Cedarhurst')).toEqual(['b2-1']);
    expect(await ftsMatchIds(brain, 'Driftwood')).toEqual(['b1-2']);
    expect(await ftsMatchIds(brain, 'Birchcliff')).toEqual([]);
  });

  it('keeps softDelete() winning when called while storeBatch() is awaiting slow embeddings', async () => {
    const dbPath = createTempSqlitePath();
    const brain = await Brain.openSqlite(dbPath, { brainId: 'race-delete-brain' });
    const sqlKg = new SqlKnowledgeGraph(brain);
    await sqlKg.initialize();

    let notifyEmbedStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      notifyEmbedStarted = resolve;
    });
    let releaseEmbed!: () => void;
    const gatePromise = new Promise<void>((resolve) => {
      releaseEmbed = resolve;
    });

    const slowEmbedder = {
      async generateEmbeddings(input: { texts: string | string[] }) {
        notifyEmbedStarted();
        await gatePromise;
        const list = Array.isArray(input.texts) ? input.texts : [input.texts];
        return {
          embeddings: list.map((t) => deterministicEmbedding(t)),
          model: 'slow',
          usage: { promptTokens: 0, totalTokens: 0 },
        };
      },
      getEmbeddingDimension() {
        return 16;
      },
    };

    const store = new MemoryStore({
      vectorStore: await createVectorStore(),
      embeddingManager: slowEmbedder as unknown as IEmbeddingManager,
      knowledgeGraph: sqlKg,
      collectionPrefix: 'cogmem',
    });
    store.setBrain(brain);
    cleanups.push(async () => {
      store.dispose();
      await brain.close();
    });

    const batchPromise = store.storeBatch([
      buildTrace('t-deleted-mid-embed', 'Secret token ORION-DELETE-ME', { scopeId: 'u-race' }),
      buildTrace('t-surviving', 'Keep token LYRA-SURVIVES', { scopeId: 'u-race' }),
    ]);

    await startedPromise;
    // Issue softDelete while storeBatch is paused inside generateEmbeddings.
    const deletePromise = store.softDelete('t-deleted-mid-embed');
    releaseEmbed();

    await Promise.all([batchPromise, deletePromise]);

    expect(store.isDeleted('t-deleted-mid-embed')).toBe(true);
    expect(store.getTrace('t-deleted-mid-embed')?.isActive).toBe(false);

    const recalled = await store.query('ORION-DELETE-ME LYRA-SURVIVES', NEUTRAL_MOOD, {
      scopes: [{ scope: 'user', scopeId: 'u-race' }],
      topK: 10,
    });
    expect(recalled.scored.map((t) => t.id)).toEqual(['t-surviving']);

    const row = await brain.get<{ deleted: number }>(
      `SELECT deleted FROM ${brain.tables.memory_traces} WHERE brain_id = ? AND id = ?`,
      [brain.brainId, 't-deleted-mid-embed'],
    );
    expect(Number(row?.deleted ?? 0)).toBe(1);
  });

  it('rolls back first-collection vector writes and restores pre-existing docs when a second collection upsert fails (with and without Brain)', async () => {
    for (const withBrain of [false, true]) {
      let brain: Brain | null = null;
      const vectorStore = await createVectorStore();
      const kg = new KnowledgeGraph();
      await kg.initialize();

      const store = new MemoryStore({
        vectorStore,
        embeddingManager: new CountingEmbedder() as unknown as IEmbeddingManager,
        knowledgeGraph: kg as unknown as IKnowledgeGraph,
        collectionPrefix: 'cogmem',
      });
      if (withBrain) {
        brain = await Brain.openSqlite(createTempSqlitePath(), { brainId: 'rollback-brain' });
        store.setBrain(brain);
      }
      cleanups.push(async () => {
        store.dispose();
        if (brain) await brain.close();
      });

      // Seed a pre-existing trace in scope 'col-a' that the failing batch will attempt to overwrite.
      await store.store(
        buildTrace('pre-a', 'Original preserved content in col-a.', { scopeId: 'col-a' }),
      );

      const realUpsert = vectorStore.upsert.bind(vectorStore);
      vi.spyOn(vectorStore, 'upsert').mockImplementation(async (collection, docs) => {
        if (collection.endsWith('_col-b')) {
          return { upsertedCount: 0, upsertedIds: [], failedCount: docs.length };
        }
        return realUpsert(collection, docs);
      });

      await expect(
        store.storeBatch([
          buildTrace('pre-a', 'Overwritten content from rejected batch.', { scopeId: 'col-a' }),
          buildTrace('new-a', 'Brand new trace in col-a from rejected batch.', { scopeId: 'col-a' }),
          buildTrace('new-b', 'Failing second collection trace in col-b.', { scopeId: 'col-b' }),
        ]),
      ).rejects.toThrow(/vector provider rejected batch/);

      vi.restoreAllMocks();

      const queryColA = await store.query('content trace col-a', NEUTRAL_MOOD, {
        scopes: [{ scope: 'user', scopeId: 'col-a' }],
        topK: 10,
      });
      expect(queryColA.scored.map((t) => t.id)).toEqual(['pre-a']);
      expect(queryColA.scored[0].content).toBe('Original preserved content in col-a.');
    }
  });
});

describe('CognitiveMemoryManager.encodeBatch', () => {
  it('embeds at most once even with mechanismsEngine active, focuses only tail workingMemory capacity, preserves `at`, and honors skipGraphCopy & skipAsyncSupersession', async () => {
    const dbPath = createTempSqlitePath();
    const brain = await Brain.openSqlite(dbPath, { brainId: 'cmm-batch-brain' });
    const sqlKg = new SqlKnowledgeGraph(brain);
    await sqlKg.initialize();
    const embedder = new CountingEmbedder();
    const vectorStore = await createVectorStore();

    const manager = new CognitiveMemoryManager();
    await manager.initialize({
      agentId: 'cmm-batch-agent',
      traits: {
        openness: 0.5,
        conscientiousness: 0.5,
        extraversion: 0.5,
        agreeableness: 0.5,
        emotionality: 0.5,
        honesty: 0.5,
      },
      moodProvider: () => NEUTRAL_MOOD,
      featureDetectionStrategy: 'keyword',
      workingMemory: new InMemoryWorkingMemory(),
      knowledgeGraph: sqlKg,
      vectorStore,
      embeddingManager: embedder as unknown as IEmbeddingManager,
      brain,
      // Enable cognitiveMechanisms so `this.mechanismsEngine` is active during encoding.
      cognitiveMechanisms: {},
      consolidation: { enabled: false },
    });
    cleanups.push(async () => {
      await manager.shutdown();
      await brain.close();
    });

    const focusSpy = vi.spyOn(manager.getWorkingMemory(), 'focus');
    const baseTimestamp = 1_700_000_000_000;

    // 15 items (including singleton `I live in ...` updates that would trigger async supersession if not skipped,
    // plus one duplicate text to verify single-pass deduplication).
    const items = Array.from({ length: 15 }, (_, i) => ({
      input:
        i === 0
          ? 'I live in Seattle.'
          : i === 1
            ? 'I moved to Austin.'
            : i === 2
              ? 'I moved to Austin.'
              : `Historical session exchange #${i} about quarterly roadmap.`,
      mood: NEUTRAL_MOOD,
      gmiMood: 'neutral',
      options: {
        scope: 'user' as const,
        scopeId: 'u-hist',
        at: baseTimestamp + i * 60_000,
      },
    }));

    const encoded = await manager.encodeBatch(items, {
      batchSize: 64,
      skipGraphCopy: true,
      skipAsyncSupersession: true,
    });

    expect(encoded).toHaveLength(15);
    // 15 items with 1 duplicate -> 14 unique strings -> 1 generateEmbeddings call total, even with mechanismsEngine!
    expect(embedder.calls).toHaveLength(1);
    expect(embedder.calls[0]).toHaveLength(14);

    // `at` timestamps preserved on createdAt, provenance.sourceTimestamp, and lastAccessedAt.
    expect(encoded[0].createdAt).toBe(baseTimestamp);
    expect(encoded[0].provenance.sourceTimestamp).toBe(baseTimestamp);
    expect(encoded[0].lastAccessedAt).toBe(baseTimestamp);
    expect(encoded[14].createdAt).toBe(baseTimestamp + 14 * 60_000);

    // Working memory focused ONLY the tail capacity (7) traces, avoiding 8 intermediate evictions.
    const capacity = manager.getWorkingMemory().getCapacity();
    expect(capacity).toBe(7);
    expect(focusSpy).toHaveBeenCalledTimes(7);
    const slotTraceIds = manager.getWorkingMemory().getSlots().map((s) => s.traceId);
    expect(slotTraceIds).toEqual(encoded.slice(-7).map((t) => t.id));

    // skipGraphCopy: true skipped both knowledgeGraph.recordMemory and IMemoryGraph.addNode on knowledge_nodes.
    const kgNodes = await brain.get<{ n: number }>(
      `SELECT count(*) AS n FROM ${brain.tables.knowledge_nodes} WHERE brain_id = ?`,
      [brain.brainId],
    );
    expect(Number(kgNodes?.n ?? 0)).toBe(0);

    // skipAsyncSupersession: true enqueued zero background supersession jobs.
    const cycle = await manager.flushSupersession();
    expect(cycle.scopesProcessed).toBe(0);
    expect(cycle.tracesInspected).toBe(0);

    // Up-front `at` validation rejects invalid timestamps before calling embeddingManager.
    embedder.calls = [];
    await expect(
      manager.encodeBatch([
        { input: 'Valid line', options: { at: baseTimestamp } },
        { input: 'Invalid timestamp line', options: { at: -50 } },
      ]),
    ).rejects.toThrow(/at/);
    expect(embedder.calls).toHaveLength(0);

    // Empty embedding failure in encodeBatch names CognitiveMemoryManager.encodeBatch.
    embedder.failEmptyOnSubstring = 'EMPTY_VEC_IN_MANAGER';
    await expect(
      manager.encodeBatch([{ input: 'Trigger EMPTY_VEC_IN_MANAGER here' }]),
    ).rejects.toThrow(/^CognitiveMemoryManager\.encodeBatch: refusing to persist an empty embedding vector/);
  });
});

describe('FACTUAL_SCORING_WEIGHTS and HybridRetriever factual scoring + monotonic unreranked RRF scores', () => {
  it('keeps DEFAULT_SCORING_WEIGHTS unchanged and lets calm high-cosine declarative facts outrank exclamation-heavy low-cosine turns under FACTUAL_SCORING_WEIGHTS', () => {
    expect(DEFAULT_SCORING_WEIGHTS).toEqual({
      strength: 0.25,
      similarity: 0.35,
      recency: 0.10,
      emotionalCongruence: 0.15,
      graphActivation: 0.10,
      importance: 0.05,
    });
    expect(FACTUAL_SCORING_WEIGHTS).toEqual({
      similarity: 0.78,
      strength: 0.08,
      recency: 0.04,
      emotionalCongruence: 0.0,
      graphActivation: 0.05,
      importance: 0.05,
    });

    const now = 1_710_000_000_000;
    const exclamationQuestion = buildTrace(
      't-exclaim',
      'OMG!! Wait seriously?! What airline flight was that again?! AMAZING!!',
      {
        encodingStrength: 0.98,
        createdAt: now,
        lastAccessedAt: now,
        emotionalContext: {
          valence: 0.9,
          arousal: 0.9,
          dominance: 0.5,
          intensity: 0.81,
          gmiMood: 'excited',
        },
      },
    );
    const calmFact = buildTrace(
      't-fact',
      'My flight to Copenhagen is SK944 departing Terminal 5 at 18:40.',
      {
        encodingStrength: 0.42,
        createdAt: now - 7 * 86_400_000,
        lastAccessedAt: now - 7 * 86_400_000,
      },
    );

    const candidates: CandidateTrace[] = [
      { trace: exclamationQuestion, vectorSimilarity: 0.40, graphActivation: 0 },
      { trace: calmFact, vectorSimilarity: 0.62, graphActivation: 0 },
    ];

    // Under default mood-congruent weights with positive mood, exclamation-boosted trace wins.
    const defaultRanked = scoreAndRankTraces(candidates, {
      currentMood: { valence: 0.8, arousal: 0.6, dominance: 0.2 },
      now,
      weights: DEFAULT_SCORING_WEIGHTS,
    });
    expect(defaultRanked[0].id).toBe('t-exclaim');

    // Under FACTUAL_SCORING_WEIGHTS + neutralMood, calm declarative higher-cosine fact wins cleanly.
    const factualRanked = scoreAndRankTraces(candidates, {
      currentMood: NEUTRAL_MOOD,
      now,
      neutralMood: true,
      weights: FACTUAL_SCORING_WEIGHTS,
    });
    expect(factualRanked[0].id).toBe('t-fact');
    expect(factualRanked[0].retrievalScore).toBeGreaterThan(factualRanked[1].retrievalScore);
  });

  it('forwards scoringWeights & resolved neutralMood, preserves cognitive retrievalScore by default with rrfScore metadata, and normalizes monotonic [0, 1] scores when normalizeUnrerankedScores is true (even if merged[0] fails hydration)', async () => {
    const scope: { scope: MemoryScope; scopeId: string } = { scope: 'user', scopeId: 'u-hybrid' };
    const denseTrace = {
      ...buildTrace('d-1', 'general conversation topic', { scopeId: 'u-hybrid' }),
      retrievalScore: 0.72,
      scoreBreakdown: {
        strengthScore: 0.5,
        similarityScore: 0.72,
        recencyScore: 0.5,
        emotionalCongruenceScore: 0,
        graphActivationScore: 0,
        importanceScore: 0.8,
      },
    } as ScoredMemoryTrace;
    const sparseTrace = buildTrace(
      's-bm25-1',
      'Exact serial identifier VANGUARD-8821-KILO on shelf B.',
      { scopeId: 'u-hybrid' },
    );

    const queryOptsSeen: CognitiveRetrievalOptions[] = [];
    const scoreForRecallOptsSeen: Array<Record<string, unknown> | undefined> = [];

    const spyStore = {
      async query(_q: string, _mood: PADState, opts: CognitiveRetrievalOptions) {
        queryOptsSeen.push(opts);
        return {
          scored: [denseTrace],
          partial: [],
          timings: { vectorSearchMs: 1, scoringMs: 1 },
        };
      },
      async loadTracesForRecall(ids: readonly string[]) {
        const map = new Map<string, MemoryTrace>();
        for (const id of ids) {
          // Simulate 's-unhydrated-head' missing in durable storage so merged[0] is absent from candidateById.
          if (id === sparseTrace.id) map.set(id, sparseTrace);
        }
        return { traces: map, unread: 0 };
      },
      scoreForRecall(
        traces: readonly MemoryTrace[],
        _mood: PADState,
        opts?: Record<string, unknown>,
      ): ScoredMemoryTrace[] {
        scoreForRecallOptsSeen.push(opts);
        // Simulate unreranked sparse-only scoreForRecall where vectorSimilarity = 0 gives ~0.14
        return traces.map((t) => ({
          ...t,
          retrievalScore: 0.14,
          scoreBreakdown: {
            strengthScore: 0.5,
            similarityScore: 0,
            recencyScore: 0.4,
            emotionalCongruenceScore: 0,
            graphActivationScore: 0,
            importanceScore: 0.9,
          },
        }));
      },
    };

    const hyde = {
      async generateHypothesis() {
        return { hypothesis: 'Hypothetical answer mentioning serial location', latencyMs: 1 };
      },
    };

    const retriever = new HybridRetriever({
      memoryStore: spyStore as unknown as MemoryStore,
      hydeRetriever: hyde as unknown as import('../../rag/HydeRetriever.js').HydeRetriever,
      escalation: { mode: 'always' },
      rerankBlendBase: 'rrf-normalized',
    });
    // Add an unhydrated higher-TF doc at BM25 rank #1 so merged[0] is absent from candidateById,
    // plus the valid hydrated sparse hit at BM25 rank #2.
    retriever.bm25.addDocument(
      's-unhydrated-head',
      'VANGUARD-8821-KILO VANGUARD-8821-KILO VANGUARD-8821-KILO',
    );
    retriever.bm25.addDocument(sparseTrace.id, sparseTrace.content);

    // 1. Default (`normalizeUnrerankedScores` omitted / false): preserves cognitive retrievalScore (0.14)
    // while keeping RRF rank order (`s-bm25-1` ranked #1) and stamping `rrfScore = 1.0`.
    const defaultRes = await retriever.retrieve('VANGUARD-8821-KILO', NEUTRAL_MOOD, scope, {
      recallTopK: 5,
      denseWeight: 0.35,
      sparseWeight: 0.65,
      scoringWeights: FACTUAL_SCORING_WEIGHTS,
    });

    // Both raw dense query and HyDE dense query received neutralMood: true + scoringWeights.
    expect(queryOptsSeen).toHaveLength(2);
    expect(queryOptsSeen[0].neutralMood).toBe(true);
    expect(queryOptsSeen[0].scoringWeights).toEqual(FACTUAL_SCORING_WEIGHTS);
    expect(queryOptsSeen[1].neutralMood).toBe(true);
    expect(queryOptsSeen[1].scoringWeights).toEqual(FACTUAL_SCORING_WEIGHTS);

    // Sparse hydration scoreForRecall also received neutralMood: true + scoringWeights.
    expect(scoreForRecallOptsSeen).toHaveLength(1);
    expect(scoreForRecallOptsSeen[0]?.neutralMood).toBe(true);
    expect(scoreForRecallOptsSeen[0]?.scoringWeights).toEqual(FACTUAL_SCORING_WEIGHTS);

    expect(defaultRes.retrieved.map((t) => t.id)).toEqual(['s-bm25-1', 'd-1']);
    expect(defaultRes.retrieved[0].retrievalScore).toBeCloseTo(0.14, 6);
    expect(defaultRes.retrieved[0].rrfScore).toBeCloseTo(1.0, 6);
    expect(defaultRes.retrieved[1].retrievalScore).toBeCloseTo(0.72, 6);
    expect(defaultRes.retrieved[1].rrfScore).toBeLessThan(1.0);

    // 2. Opt-in `normalizeUnrerankedScores: true`: normalizes against first returned candidate (1.0 even though merged[0] missed hydration)
    // and enforces monotonic non-increasing scores in [0, 1].
    const normalizedRes = await retriever.retrieve('VANGUARD-8821-KILO', NEUTRAL_MOOD, scope, {
      recallTopK: 5,
      denseWeight: 0.35,
      sparseWeight: 0.65,
      scoringWeights: FACTUAL_SCORING_WEIGHTS,
      normalizeUnrerankedScores: true,
    });
    expect(normalizedRes.retrieved.map((t) => t.id)).toEqual(['s-bm25-1', 'd-1']);
    expect(normalizedRes.retrieved[0].retrievalScore).toBeCloseTo(1.0, 6);
    expect(normalizedRes.retrieved[1].retrievalScore).toBeGreaterThan(0);
    expect(normalizedRes.retrieved[0].retrievalScore).toBeGreaterThanOrEqual(
      normalizedRes.retrieved[1].retrievalScore,
    );
  });
});

describe('chunkConversationExchanges', () => {
  it('pairs 3-turn exchanges with 1-turn sliding overlap and preserves multi-speaker prefixes without double-prepending user:', () => {
    const multiSpeakerTurns = [
      { role: 'user', content: 'Caroline: I started volunteering at the animal shelter on Sunday.', timestamp: 1000, id: 'm1' },
      { role: 'user', content: 'Melanie: That is awesome! Which shelter did you pick?', timestamp: 2000, id: 'm2' },
      { role: 'user', content: 'Caroline: Oakridge Humane Society on 4th Street.', timestamp: 3000, id: 'm3' },
      { role: 'user', content: 'Melanie: Do they need weekend dog walkers too?', timestamp: 4000, id: 'm4' },
      { role: 'user', content: 'Caroline: Yes, orientations run every Saturday at 9am.', timestamp: 5000, id: 'm5' },
    ];

    const chunks = chunkConversationExchanges(multiSpeakerTurns, {
      windowSize: 3,
      overlapTurns: 1,
      header: '[Session 1 — 2026-05-03]',
    });

    expect(chunks).toHaveLength(2);
    expect(chunks[0].turnRange).toEqual([0, 2]);
    expect(chunks[0].speakers).toEqual(['Caroline', 'Melanie']);
    expect(chunks[0].text).not.toContain('user: Caroline:');
    expect(chunks[0].text).toContain('[Session 1 — 2026-05-03]\nCaroline: I started volunteering');
    expect(chunks[0].startTimestamp).toBe(1000);
    expect(chunks[0].endTimestamp).toBe(3000);
    expect(chunks[0].timestamp).toBe(3000);

    // 1-turn sliding overlap carries turn index 2 ("Caroline: Oakridge Humane Society...") into chunk 1.
    expect(chunks[1].turnRange).toEqual([2, 4]);
    expect(chunks[1].turnIds).toEqual(['m3', 'm4', 'm5']);
    expect(chunks[1].text).toContain('Caroline: Oakridge Humane Society on 4th Street.');

    // Normal user/assistant turns that start with prose labels like "Note:" still receive `user: ` prefix.
    const dyadicChunks = chunkConversationExchanges([
      { role: 'user', content: 'Note: my flight leaves at 06:15 tomorrow.' },
      { role: 'assistant', content: 'I will set a reminder for 04:00.' },
    ]);
    expect(dyadicChunks).toHaveLength(1);
    expect(dyadicChunks[0].speakers).toEqual(['user', 'assistant']);
    expect(dyadicChunks[0].text).toBe(
      'user: Note: my flight leaves at 06:15 tomorrow.\nassistant: I will set a reminder for 04:00.',
    );
  });

  it('keeps user/assistant attribution on prose headings ("Dinner Plans:", "From:"), conflicting inline roles, negative overlapTurns, and pathological whitespace in O(n)', () => {
    // 1. Prose headings like "Dinner Plans: 7pm", "From: the airport", and one-off two-word headings stay `user`
    //    while conflicting inline role (`user: ...` inside `role: 'assistant'`) never overrides `assistant`.
    const headingChunks = chunkConversationExchanges([
      { role: 'user', content: 'Dinner Plans: 7pm at Trattoria.' },
      { role: 'user', content: 'From: the airport terminal.' },
      { role: 'assistant', content: 'user: asked me to confirm your 7pm reservation.' },
    ]);
    expect(headingChunks).toHaveLength(1);
    expect(headingChunks[0].speakers).toEqual(['user', 'assistant']);
    expect(headingChunks[0].text).toBe(
      [
        'user: Dinner Plans: 7pm at Trattoria.',
        'user: From: the airport terminal.',
        'assistant: user: asked me to confirm your 7pm reservation.',
      ].join('\n'),
    );

    // 2. Finite negative `overlapTurns: -1` clamps to 0 (non-overlapping windows) instead of falling back to 1.
    const nonOverlapping = chunkConversationExchanges(
      [
        { role: 'user', content: 'Turn zero' },
        { role: 'assistant', content: 'Turn one' },
        { role: 'user', content: 'Turn two' },
        { role: 'assistant', content: 'Turn three' },
      ],
      { windowSize: 2, overlapTurns: -1 },
    );
    expect(nonOverlapping).toHaveLength(2);
    expect(nonOverlapping[0].turnRange).toEqual([0, 1]);
    expect(nonOverlapping[1].turnRange).toEqual([2, 3]);

    // 3. Repeated two-word speaker names ("Dr. Patel") and explicit `knownSpeakers` infer cleanly.
    const multiWordSpeakerChunks = chunkConversationExchanges(
      [
        { role: 'user', content: 'Dr. Patel: How is your shoulder mobility this week?' },
        { role: 'user', content: 'Agent Smith: Range of motion improved by twenty degrees.' },
        { role: 'user', content: 'Dr. Patel: Great, continue the band exercises.' },
      ],
      { knownSpeakers: ['Agent Smith'] },
    );
    expect(multiWordSpeakerChunks[0].speakers).toEqual(['Dr. Patel', 'Agent Smith']);
    expect(multiWordSpeakerChunks[0].text).not.toContain('user: Dr. Patel:');
    expect(multiWordSpeakerChunks[0].text).not.toContain('user: Agent Smith:');

    // 4. Linear-time O(n) safety on pathological whitespace without regex backtracking.
    const startMs = Date.now();
    const pathological = `user: ${'  '.repeat(30_000)}tail token`;
    const fastChunks = chunkConversationExchanges([{ role: 'user', content: pathological }]);
    expect(Date.now() - startMs).toBeLessThan(150);
    expect(fastChunks[0].speakers).toEqual(['user']);
  });

  it('covers empty inputs, explicit turn.speaker, role-less turns, Speaker N labels, compound names, inferInlineSpeakers: false, and windowSize: 1', () => {
    expect(chunkConversationExchanges([])).toEqual([]);
    expect(chunkConversationExchanges([{ content: '   ' }])).toEqual([]);

    // Explicit `turn.speaker` both with and without duplicate inline speaker prefix.
    const explicitChunks = chunkConversationExchanges(
      [
        { speaker: 'Caroline', content: 'Caroline: Already prefixed line.' },
        { speaker: 'Melanie', content: 'Unprefixed line.' },
      ],
      { windowSize: 1 },
    );
    expect(explicitChunks).toHaveLength(2);
    expect(explicitChunks[0].text).toBe('Caroline: Already prefixed line.');
    expect(explicitChunks[1].text).toBe('Melanie: Unprefixed line.');

    // Omitted `role` and `speaker`: canonical role, knownSpeakers, compound/hyphenated names, Speaker N, and plain fallback.
    const rolelessChunks = chunkConversationExchanges(
      [
        { content: 'user: canonical role without turn.role' },
        { content: "O'Brien: compound apostrophe speaker" },
        { content: 'Mary-Jane: compound hyphenated speaker' },
        { content: 'Speaker 1: numbered speaker turn one' },
        { content: 'Speaker 1: numbered speaker turn two' },
        { content: 'Console Host: allowlisted speaker' },
        { content: 'plain unattributed observation' },
      ],
      { windowSize: 10, knownSpeakers: ['Console Host'] },
    );
    expect(rolelessChunks).toHaveLength(1);
    expect(rolelessChunks[0].speakers).toEqual([
      'user',
      "O'Brien",
      'Mary-Jane',
      'Speaker 1',
      'Console Host',
      'speaker',
    ]);

    // `inferInlineSpeakers: false` keeps `user` even on single-word person names unless listed in `knownSpeakers`.
    const noInfer = chunkConversationExchanges(
      [
        { role: 'user', content: 'Caroline: Should stay under user when inference is disabled.' },
        { role: 'user', content: 'Melanie: Listed in knownSpeakers so still attributed.' },
      ],
      { inferInlineSpeakers: false, knownSpeakers: ['Melanie'] },
    );
    expect(noInfer[0].speakers).toEqual(['user', 'Melanie']);
    expect(noInfer[0].text).toContain('user: Caroline: Should stay under user');
    expect(noInfer[0].text).toContain('\nMelanie: Listed in knownSpeakers');
  });
});

describe('Batch edge-case branch coverage: empty arrays, graph copies + enableGraphActivation, session handles, cold durable rollback, and FTS fallbacks', () => {
  it('handles storeBatch([]) and encodeBatch([]), default graph/supersession paths, enableGraphActivation, withPreparedEncoding, forSession().encodeBatch, and mind-row manager refusal', async () => {
    const dbPath = createTempSqlitePath();
    const brain = await Brain.openSqlite(dbPath, { brainId: 'full-branch-brain' });
    const sqlKg = new SqlKnowledgeGraph(brain);
    await sqlKg.initialize();
    const embedder = new CountingEmbedder();
    const vectorStore = await createVectorStore();

    const manager = new CognitiveMemoryManager();
    await manager.initialize({
      agentId: 'full-branch-agent',
      traits: {
        openness: 0.5,
        conscientiousness: 0.5,
        extraversion: 0.5,
        agreeableness: 0.5,
        emotionality: 0.5,
        honesty: 0.5,
      },
      moodProvider: () => NEUTRAL_MOOD,
      featureDetectionStrategy: 'keyword',
      workingMemory: new InMemoryWorkingMemory(),
      knowledgeGraph: sqlKg,
      vectorStore,
      embeddingManager: embedder as unknown as IEmbeddingManager,
      brain,
      enableGraphActivation: true,
      consolidation: { enabled: false },
    });
    cleanups.push(async () => {
      await manager.shutdown();
      await brain.close();
    });

    // Fast empty returns
    await expect(manager.getStore().storeBatch([])).resolves.toBeUndefined();
    await expect(manager.encodeBatch([])).resolves.toEqual([]);

    // Default options (`skipGraphCopy` false, `skipAsyncSupersession` false, `enableGraphActivation` true)
    // plus quarantined, speakerProvenance, turnUserId, and perspectiveSource metadata branches.
    const preparedText = 'Alice and Bob visited Kyoto Station together.';
    const batchOut = await manager.withPreparedEncoding!(preparedText, async () =>
      manager.encodeBatch(
        [
          {
            input: preparedText,
            options: {
              scope: 'user',
              scopeId: 'u-full',
              speakerProvenance: 'user_asserted',
              turnUserId: 'second-user',
              perspectiveSource: { eventId: 'ev-1', eventHash: 'hash-1' },
            },
          },
          {
            input: 'Unverified rumour quarantined from graph and supersession.',
            options: {
              scope: 'user',
              scopeId: 'u-full',
              quarantinedFromSemanticPromotion: true,
            },
          },
          {
            input: 'I live in Montreal.',
            options: { scope: 'user', scopeId: 'u-full' },
          },
        ],
        { batchSize: 2 },
      ),
    );

    expect(batchOut).toHaveLength(3);
    expect(batchOut[0].turnUserId).toBe('second-user');
    expect(batchOut[0].entities.length).toBeGreaterThan(0);
    expect(batchOut[1].tags).toContain('premise:quarantined');

    // Graph copies + IMemoryGraph nodes + entity graph nodes were written to knowledge_nodes for non-quarantined items.
    const kgNodes = await brain.get<{ n: number }>(
      `SELECT count(*) AS n FROM ${brain.tables.knowledge_nodes} WHERE brain_id = ?`,
      [brain.brainId],
    );
    expect(Number(kgNodes?.n ?? 0)).toBeGreaterThan(0);

    // Default `skipAsyncSupersession: false` enqueued non-quarantined user statements.
    const supCycle = await manager.flushSupersession();
    expect(supCycle.tracesInspected).toBeGreaterThanOrEqual(1);

    // `forSession().encodeBatch(...)` focuses into the session's own working memory without mutating root working memory.
    const rootIdsBefore = manager.getWorkingMemory().getSlots().map((s) => s.traceId);
    const sessionView = manager.forSession();
    const sessionEncoded = await sessionView.encodeBatch!([
      { input: 'Session-scoped batch memory trace.', options: { scope: 'user', scopeId: 'u-full' } },
    ]);
    expect(sessionEncoded).toHaveLength(1);
    expect(sessionView.getWorkingMemory().getSlots().map((s) => s.traceId)).toEqual([
      sessionEncoded[0].id,
    ]);
    expect(manager.getWorkingMemory().getSlots().map((s) => s.traceId)).toEqual(rootIdsBefore);

    // `rows: 'mind'` refusal on `CognitiveMemoryManager.encodeBatch`.
    const mindManager = new CognitiveMemoryManager();
    await mindManager.initialize({
      agentId: 'mind-agent',
      traits: {},
      moodProvider: () => NEUTRAL_MOOD,
      featureDetectionStrategy: 'keyword',
      workingMemory: new InMemoryWorkingMemory(),
      knowledgeGraph: new KnowledgeGraph() as unknown as IKnowledgeGraph,
      vectorStore: await createVectorStore(),
      embeddingManager: new CountingEmbedder() as unknown as IEmbeddingManager,
      rows: 'mind',
      consolidation: { enabled: false },
    });
    cleanups.push(async () => {
      await mindManager.shutdown();
    });
    await expect(
      mindManager.encodeBatch([{ input: 'Unfiled turn on mind manager' }]),
    ).rejects.toThrow(/CognitiveMemoryManager\.encodeBatch:.*souled agent's mind/);
  });

  it('rolls back vector writes when durable Brain transaction fails (preserving cold durable rows) and falls back to fullTextRebuild when rowid move fails', async () => {
    const dbPath = createTempSqlitePath();
    const brain = await Brain.openSqlite(dbPath, { brainId: 'durable-fail-brain' });
    const sqlKg = new SqlKnowledgeGraph(brain);
    await sqlKg.initialize();
    const embedder = new CountingEmbedder();

    // 1. Seed a durable row on store1, then open a cold store2 over the same Brain + fresh vectorStore
    //    so `coldLookupIds` snapshots the cold row from SQLite before a durable failure rolls back!
    const seedStore = new MemoryStore({
      vectorStore: await createVectorStore(),
      embeddingManager: embedder as unknown as IEmbeddingManager,
      knowledgeGraph: sqlKg,
      collectionPrefix: 'cogmem-seed',
    });
    seedStore.setBrain(brain);
    await seedStore.store(buildTrace('cold-prior', 'Cold durable prior sentence.', { scopeId: 'u-cold' }));

    const coldVectorStore = await createVectorStore();
    const coldDeleteSpy = vi.spyOn(coldVectorStore, 'delete');
    const coldStore = new MemoryStore({
      vectorStore: coldVectorStore,
      embeddingManager: embedder as unknown as IEmbeddingManager,
      knowledgeGraph: sqlKg,
      collectionPrefix: 'cogmem-cold',
      hydration: 'scopes',
    });
    coldStore.setBrain(brain);
    cleanups.push(async () => {
      seedStore.dispose();
      coldStore.dispose();
      await brain.close();
    });

    // Force `brain.transaction` to fail on the batch write -> triggers durable catch + vector rollback.
    const txSpy = vi.spyOn(brain, 'transaction').mockRejectedValueOnce(new Error('disk full'));
    const freshFailTrace = buildTrace('brand-new-fail', 'Should be deleted from vectorStore on SQL failure.', {
      scopeId: 'u-cold',
    });
    await expect(
      coldStore.storeBatch([
        buildTrace('cold-prior', 'Attempted overwrite that fails in SQL.', { scopeId: 'u-cold' }),
        freshFailTrace,
      ]),
    ).rejects.toThrow('MemoryStore.storeBatch: durable trace write failed');
    expect(freshFailTrace.isActive).toBe(false);
    expect(coldDeleteSpy).toHaveBeenCalledWith('cogmem-cold_user_u-cold', ['brand-new-fail']);
    txSpy.mockRestore();

    // 2. When SQLite rowid relocation fails on a revived row during storeBatch, falls back to `fullTextRebuild()`.
    if (await ftsAvailable(brain)) {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const origTransaction = brain.transaction.bind(brain);
      vi.spyOn(brain, 'transaction').mockImplementationOnce(async (fn) =>
        origTransaction(async (trx) => {
          const origRun = trx.run.bind(trx);
          const wrappedTrx = new Proxy(trx, {
            get(target, prop) {
              if (prop === 'run') {
                return async (sql: string, params?: unknown[]) => {
                  if (sql.includes('SET rowid =')) {
                    throw new Error('simulated rowid move lock');
                  }
                  return origRun(sql, params as never);
                };
              }
              const val = Reflect.get(target, prop, target);
              return typeof val === 'function' ? val.bind(target) : val;
            },
          });
          return fn(wrappedTrx);
        }),
      );

      await seedStore.storeBatch([
        buildTrace('cold-prior', 'Revived via fallback rebuild keyword Zephyrvale.', { scopeId: 'u-cold' }),
      ]);
      expect(await ftsMatchIds(brain, 'Zephyrvale')).toEqual(['cold-prior']);
      expect(warnSpy).toHaveBeenCalled();
    }
  });
});
