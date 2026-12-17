/**
 * @file AsyncFactSupersession.test.ts
 * @description Comprehensive unit, SQLite persistence, GDPR hard-delete, graph-fencing,
 * warm multi-store sync, clean-shutdown, and browser-safety contract tests for Spec 2 B1.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CognitiveMemoryManager } from '../../../CognitiveMemoryManager.js';
import type { CognitiveMemoryConfig, PADState } from '../../../core/config.js';
import type { MemoryTrace } from '../../../core/types.js';
import { assembleMemoryContext } from '../../../core/prompt/MemoryPromptAssembler.js';
import { CognitiveMechanismsEngine } from '../../../mechanisms/CognitiveMechanismsEngine.js';
import { FactStore } from '../../fact-graph/FactStore.js';
import { GraphologyMemoryGraph } from '../../graph/GraphologyMemoryGraph.js';
import { KnowledgeGraphMemoryGraph } from '../../graph/KnowledgeGraphMemoryGraph.js';
import { KnowledgeGraph } from '../../graph/knowledge/KnowledgeGraph.js';
import type { IKnowledgeGraph } from '../../graph/knowledge/IKnowledgeGraph.js';
import { isHistoricalPriorQuery } from '../../hybrid/HybridRetriever.js';
import { Brain } from '../../store/Brain.js';
import { MemoryStore, type MemoryStoreConfig } from '../../store/MemoryStore.js';
import { SqlMemoryGraph } from '../../store/SqlMemoryGraph.js';
import { InMemoryVectorStore } from '../../../../rag/vector_stores/InMemoryVectorStore.js';
import type { IEmbeddingManager } from '../../../../../core/embeddings/IEmbeddingManager.js';
import type { VectorStoreProviderConfig } from '../../../../../core/vector-store/IVectorStore.js';
import type { IWorkingMemory } from '../../../../substrate/memory/IWorkingMemory.js';

const NEUTRAL_MOOD: PADState = { valence: 0, arousal: 0, dominance: 0 };

const tempDirs: string[] = [];
const openBrains: Brain[] = [];
const openManagers: CognitiveMemoryManager[] = [];

afterEach(async () => {
  while (openManagers.length > 0) {
    const mgr = openManagers.pop()!;
    await mgr.shutdown().catch(() => undefined);
  }
  while (openBrains.length > 0) {
    const b = openBrains.pop()!;
    await b.close().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createTempSqlitePath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentos-b1-supersession-'));
  tempDirs.push(dir);
  return path.join(dir, 'brain.sqlite');
}

/**
 * Deterministic semantic-bucket embedding manager (dimension 8) so topic-matched
 * queries ("live" / "city" vs "work" / "company" vs "prefer" / "language") rank
 * matching traces highest without external API calls.
 */
function createSemanticBucketEmbedder(): IEmbeddingManager {
  const embedOne = (raw: string): number[] => {
    const lower = raw.toLowerCase();
    const vec = [0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05];
    if (
      lower.includes('live') ||
      lower.includes('moved') ||
      lower.includes('moving') ||
      lower.includes('nyc') ||
      lower.includes('berlin') ||
      lower.includes('austin') ||
      lower.includes('paris') ||
      lower.includes('rome') ||
      lower.includes('louis') ||
      lower.includes('address') ||
      lower.includes('city')
    ) {
      vec[0] += 1.0;
    }
    if (
      lower.includes('work') ||
      lower.includes('stripe') ||
      lower.includes('acme') ||
      lower.includes('joined') ||
      lower.includes('company') ||
      lower.includes('employer')
    ) {
      vec[1] += 1.0;
    }
    if (
      lower.includes('prefer') ||
      lower.includes('preference') ||
      lower.includes('python') ||
      lower.includes('typescript') ||
      lower.includes('changed my mind')
    ) {
      vec[2] += 1.0;
    }
    if (
      lower.includes('decided') ||
      lower.includes('react') ||
      lower.includes('postgres')
    ) {
      vec[3] += 1.0;
    }
    if (
      lower.includes('dog') ||
      lower.includes('fido') ||
      lower.includes('pet')
    ) {
      vec[4] += 1.0;
    }
    const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0)) || 1;
    return vec.map((v) => v / norm);
  };

  return {
    generateEmbeddings: vi.fn(async (input: { texts: string | string[] }) => {
      const list = Array.isArray(input.texts) ? input.texts : [input.texts];
      return {
        embeddings: list.map(embedOne),
        model: 'deterministic-bucket-8d',
        usage: { promptTokens: 0, totalTokens: 0 },
      };
    }),
    getEmbeddingDimension: vi.fn(async () => 8),
  } as unknown as IEmbeddingManager;
}

async function createVectorStore8d(): Promise<InMemoryVectorStore> {
  const vs = new InMemoryVectorStore();
  await vs.initialize({
    id: `vs-b1-${Math.random().toString(36).slice(2)}`,
    type: 'in_memory',
    defaultEmbeddingDimension: 8,
    similarityMetric: 'cosine',
  } as VectorStoreProviderConfig);
  return vs;
}

function createWorkingMemory(): IWorkingMemory {
  const map = new Map<string, unknown>();
  return {
    id: `wm-${Math.random().toString(36).slice(2)}`,
    initialize: vi.fn().mockResolvedValue(undefined),
    set: vi.fn(async (k: string, v: unknown) => {
      map.set(k, v);
    }),
    get: vi.fn(async (k: string) => map.get(k)),
    delete: vi.fn(async (k: string) => {
      map.delete(k);
    }),
    getAll: vi.fn(async () => Object.fromEntries(map)),
    clear: vi.fn(async () => {
      map.clear();
    }),
    size: vi.fn(async () => map.size),
    has: vi.fn(async (k: string) => map.has(k)),
    close: vi.fn().mockResolvedValue(undefined),
  } as unknown as IWorkingMemory;
}

async function createInitializedManager(
  overrides: Partial<CognitiveMemoryConfig> = {},
): Promise<{
  manager: CognitiveMemoryManager;
  vectorStore: InMemoryVectorStore;
  embeddingManager: IEmbeddingManager;
  knowledgeGraph: IKnowledgeGraph;
}> {
  const vectorStore = (overrides.vectorStore as InMemoryVectorStore | undefined) ?? (await createVectorStore8d());
  const embeddingManager = overrides.embeddingManager ?? createSemanticBucketEmbedder();
  const knowledgeGraph = overrides.knowledgeGraph ?? new KnowledgeGraph();
  await knowledgeGraph.initialize();

  const manager = new CognitiveMemoryManager();
  await manager.initialize({
    vectorStore,
    embeddingManager,
    knowledgeGraph,
    workingMemory: createWorkingMemory(),
    agentId: 'agent-b1',
    traits: { openness: 0.5, conscientiousness: 0.8, emotionality: 0.3, honesty: 0.8 },
    moodProvider: () => NEUTRAL_MOOD,
    featureDetectionStrategy: 'keyword',
    collectionPrefix: 'b1test',
    consolidation: { enabled: false },
    ...overrides,
  });
  openManagers.push(manager);
  return { manager, vectorStore, embeddingManager, knowledgeGraph };
}

function makeRawTrace(
  id: string,
  content: string,
  createdAt: number,
  extra: Partial<MemoryTrace> = {},
): MemoryTrace {
  return {
    id,
    type: 'episodic',
    scope: 'user',
    scopeId: 'u-shared',
    content,
    entities: [],
    tags: ['user'],
    provenance: {
      sourceType: 'user_statement',
      sourceTimestamp: createdAt,
      confidence: 0.9,
      verificationCount: 0,
    },
    emotionalContext: { valence: 0, arousal: 0, dominance: 0, intensity: 0, gmiMood: '' },
    encodingStrength: 0.8,
    stability: 3_600_000,
    retrievalCount: 0,
    lastAccessedAt: createdAt,
    accessCount: 0,
    reinforcementInterval: 3_600_000,
    associatedTraceIds: [],
    createdAt,
    updatedAt: createdAt,
    isActive: true,
    ...extra,
  };
}

describe('AsyncFactSupersession & Spec 2 B1 Contracts', () => {
  // -------------------------------------------------------------------------
  // 1. Zero query-time LLM + decoupled lifecycle (`F11`) + inline provenance (`F8`)
  // -------------------------------------------------------------------------
  it('1. resolves deterministic singleton updates with 0 LLM calls when consolidation.enabled is false and never inherits reflector LLM', async () => {
    const reflectorLlmSpy = vi.fn(async () => '[]');
    const featureLlmSpy = vi.fn(async () => '{}');

    const { manager } = await createInitializedManager({
      consolidation: { enabled: false },
      reflector: { llmInvoker: reflectorLlmSpy },
      featureDetectionStrategy: 'keyword',
      featureDetectionLlmInvoker: featureLlmSpy,
    });

    const baseTime = Date.now() - 120_000;
    const scopes = [{ scope: 'user' as const, scopeId: 'agent-b1' }];

    const t1 = await manager.encode('I live in NYC', NEUTRAL_MOOD, 'neutral', {
      tags: ['user'],
      at: baseTime,
    });
    const t2 = await manager.encode('I moved to Berlin', NEUTRAL_MOOD, 'neutral', {
      tags: ['user'],
      at: baseTime + 60_000,
    });

    const cycle = await manager.flushSupersession();
    expect(cycle.llmCalls).toBe(0);
    expect(cycle.supersessionsApplied).toBe(1);
    expect(reflectorLlmSpy).not.toHaveBeenCalled();
    expect(featureLlmSpy).not.toHaveBeenCalled();

    const storedT1 = manager.getStore().getTrace(t1.id)!;
    const storedT2 = manager.getStore().getTrace(t2.id)!;
    expect(storedT1.supersededBy).toBe(t2.id);
    expect(storedT2.supersedes).toHaveLength(1);
    expect(storedT2.supersedes?.[0]).toMatchObject({
      traceId: t1.id,
      factKey: 'user:livesIn',
      previousValue: 'NYC',
      currentValue: 'Berlin',
    });

    const retrieved = await manager.retrieve('Where do I live?', NEUTRAL_MOOD, { scopes });
    expect(retrieved.retrieved.map((t) => t.id)).toEqual([t2.id]);
    expect(reflectorLlmSpy).not.toHaveBeenCalled();

    const assembled = await manager.assembleForPrompt('Where do I live?', 1600, NEUTRAL_MOOD, {
      scopes,
    });
    expect(assembled.contextText).toContain('I moved to Berlin [updated: NYC -> Berlin]');
    expect(assembled.contextText).not.toContain('I live in NYC');

    // Exercise the Case B mind-change adjudication gate too: without explicit `asyncSupersession.llmInvoker`,
    // neither `reflector.llmInvoker` nor `featureDetectionLlmInvoker` may be inherited.
    await manager.encode('I prefer Python', NEUTRAL_MOOD, 'neutral', {
      tags: ['user'],
      at: baseTime + 70_000,
    });
    await manager.encode(
      'Actually I changed my mind, TypeScript instead of Python',
      NEUTRAL_MOOD,
      'neutral',
      {
        tags: ['user'],
        at: baseTime + 80_000,
      },
    );
    const mindChangeCycle = await manager.flushSupersession();
    expect(mindChangeCycle.llmCalls).toBe(0);
    expect(reflectorLlmSpy).not.toHaveBeenCalled();
    expect(featureLlmSpy).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // 2. Multi-fact trace preservation (`F10`, `F15`)
  // -------------------------------------------------------------------------
  it('2. preserves multi-fact traces via mode="slot-only" (supersededSlots) and does not supersede concurrent decidedOn facts without LLM', async () => {
    const { manager } = await createInitializedManager({
      consolidation: { enabled: false },
    });
    const scopes = [{ scope: 'user' as const, scopeId: 'agent-b1' }];
    const baseTime = Date.now() - 180_000;

    const t1 = await manager.encode('I live in NYC and work at Stripe', NEUTRAL_MOOD, 'neutral', {
      tags: ['user'],
      at: baseTime,
    });
    const t2 = await manager.encode('I moved to Berlin', NEUTRAL_MOOD, 'neutral', {
      tags: ['user'],
      at: baseTime + 30_000,
    });

    const cycle = await manager.flushSupersession();
    expect(cycle.llmCalls).toBe(0);
    expect(cycle.supersessionsApplied).toBe(1);
    expect(cycle.slotOnlyUpdates).toBe(1);

    const storedT1 = manager.getStore().getTrace(t1.id)!;
    const storedT2 = manager.getStore().getTrace(t2.id)!;
    expect(storedT1.supersededBy).toBeUndefined();
    expect(storedT1.supersededSlots).toContain('user:livesIn');
    expect(storedT2.supersedes?.[0]).toMatchObject({
      traceId: t1.id,
      factKey: 'user:livesIn',
      previousValue: 'NYC',
      currentValue: 'Berlin',
    });

    const workRecall = await manager.retrieve('Where do I work?', NEUTRAL_MOOD, { scopes });
    expect(workRecall.retrieved.map((t) => t.id)).toContain(t1.id);

    // Codex P2 #3: current-memory prompt rendering strips superseded `I live in NYC` clause
    // while preserving `I work at Stripe`; historical recall preserves the full trace content.
    const workPrompt = await manager.assembleForPrompt('Where do I work?', 1600, NEUTRAL_MOOD, {
      scopes,
    });
    expect(workPrompt.contextText).toContain('I work at Stripe');
    expect(workPrompt.contextText).not.toContain('I live in NYC');

    const historicalPrompt = await manager.assembleForPrompt(
      'Where did I live before Berlin?',
      1600,
      NEUTRAL_MOOD,
      { scopes },
    );
    expect(historicalPrompt.contextText).toContain('I live in NYC and work at Stripe');

    // Concurrent multi-valued `decidedOn` facts must NOT overwrite each other in 0-LLM mode (`F15`)
    const d1 = await manager.encode('I decided on React', NEUTRAL_MOOD, 'neutral', {
      tags: ['user'],
      at: baseTime + 60_000,
    });
    const d2 = await manager.encode('I decided on Postgres', NEUTRAL_MOOD, 'neutral', {
      tags: ['user'],
      at: baseTime + 90_000,
    });
    await manager.flushSupersession();

    expect(manager.getStore().getTrace(d1.id)?.supersededBy).toBeUndefined();
    expect(manager.getStore().getTrace(d2.id)?.supersededBy).toBeUndefined();
  });

  // -------------------------------------------------------------------------
  // 3. User mind-change (`A2`) & historical-prior predicate (`F12`)
  // -------------------------------------------------------------------------
  it('3. adjudicates explicit mind-change via asyncSupersession.llmInvoker and toggles includeSuperseded via isHistoricalPriorQuery', async () => {
    let capturedLoserId = '';
    const adjudicationLlm = vi.fn(async (_sys: string, userPrompt: string) => {
      expect(userPrompt).toContain('I prefer Python');
      return JSON.stringify({
        supersessions: [
          {
            loserId: capturedLoserId,
            factKey: 'user:prefers',
            previousValue: 'Python',
            currentValue: 'TypeScript',
            loserHasOtherLiveFacts: false,
            reason: 'User explicitly switched preference from Python to TypeScript',
          },
        ],
      });
    });

    const { manager } = await createInitializedManager({
      consolidation: {
        enabled: false,
        asyncSupersession: {
          enabled: true,
          debounceMs: 5000, // deterministic manual flush below
          llmInvoker: adjudicationLlm,
        },
      },
    });
    const scopes = [{ scope: 'user' as const, scopeId: 'agent-b1' }];
    const baseTime = Date.now() - 120_000;

    const t1 = await manager.encode('I prefer Python', NEUTRAL_MOOD, 'neutral', {
      tags: ['user'],
      at: baseTime,
    });
    capturedLoserId = t1.id;
    const t2 = await manager.encode(
      'Actually I changed my mind, TypeScript instead of Python',
      NEUTRAL_MOOD,
      'neutral',
      {
        tags: ['user'],
        at: baseTime + 60_000,
      },
    );

    const cycle = await manager.flushSupersession();
    expect(cycle.llmCalls).toBe(1);
    expect(cycle.supersessionsApplied).toBe(1);
    expect(adjudicationLlm).toHaveBeenCalledTimes(1);

    adjudicationLlm.mockClear();

    // Current-state query ("latest") -> isHistoricalPriorQuery === false -> ONLY TypeScript
    expect(isHistoricalPriorQuery('What is my latest preference?')).toBe(false);
    const latestRes = await manager.retrieve('What is my latest preference?', NEUTRAL_MOOD, {
      scopes,
    });
    expect(adjudicationLlm).not.toHaveBeenCalled();
    expect(latestRes.retrieved.map((t) => t.id)).toEqual([t2.id]);

    // Historical-prior query ("before") -> isHistoricalPriorQuery === true -> BOTH TypeScript & Python
    expect(isHistoricalPriorQuery('What did I prefer before TypeScript?')).toBe(true);
    const priorRes = await manager.retrieve(
      'What did I prefer before TypeScript?',
      NEUTRAL_MOOD,
      { scopes },
    );
    expect(adjudicationLlm).not.toHaveBeenCalled();
    expect(priorRes.retrieved.map((t) => t.id).sort()).toEqual([t1.id, t2.id].sort());
  });

  // -------------------------------------------------------------------------
  // 4. GDPR hard-delete scrubbing (`F6`)
  // -------------------------------------------------------------------------
  it('4. scrubs deleted loser previousValue from Brain SQL, traceCache, vectorStore, and FactStore, and clears supersededBy when winner is deleted', async () => {
    const dbPath = createTempSqlitePath();
    const brain = await Brain.openSqlite(dbPath, { brainId: 'gdpr-brain' });
    openBrains.push(brain);

    const factStore = new FactStore();
    const vectorStore = await createVectorStore8d();
    const { manager } = await createInitializedManager({
      brain,
      vectorStore,
      factStore,
      consolidation: { enabled: false },
    });

    const baseTime = Date.now() - 120_000;
    const t1 = await manager.encode('I live in NYC', NEUTRAL_MOOD, 'neutral', {
      tags: ['user'],
      at: baseTime,
    });
    const t2 = await manager.encode('I moved to Berlin', NEUTRAL_MOOD, 'neutral', {
      tags: ['user'],
      at: baseTime + 30_000,
    });
    await manager.flushSupersession();

    // Pre-delete sanity: provenance & FactStore hold NYC
    expect(manager.getStore().getTrace(t2.id)?.supersedes).toHaveLength(1);
    expect(
      factStore
        .getAllTimeOrdered('user', 'agent-b1', 'user')
        .map((f) => f.object),
    ).toContain('NYC');

    // GDPR delete of superseded loser t1
    await manager.deleteTraces([t1.id]);

    // 1. traceCache scrubbed
    const cachedT2 = manager.getStore().getTrace(t2.id)!;
    expect(cachedT2.supersedes).toBeUndefined();

    // 2. Brain SQL metadata scrubbed
    const t2Row = await brain.get<{ metadata: string }>(
      `SELECT metadata FROM ${brain.tables.memory_traces} WHERE brain_id = ? AND id = ?`,
      [brain.brainId, t2.id],
    );
    expect(t2Row).toBeTruthy();
    expect(t2Row!.metadata).not.toContain('NYC');
    expect(t2Row!.metadata).not.toContain(t1.id);

    // 3. VectorStore document metadata scrubbed
    const vectorDocs = await vectorStore.query('b1test_user_agent-b1', [1, 0, 0, 0, 0, 0, 0, 0], {
      topK: 10,
      includeMetadata: true,
    });
    const vecT2 = vectorDocs.documents.find((d) => d.id === t2.id);
    expect(vecT2).toBeDefined();
    expect(JSON.stringify(vecT2!.metadata ?? {})).not.toContain('NYC');
    expect(vecT2!.metadata?.supersedesJson).toBeUndefined();

    // 4. FactStore scrubbed
    const remainingFacts = factStore.getAllTimeOrdered('user', 'agent-b1', 'user');
    expect(remainingFacts.map((f) => f.object)).toEqual(['Berlin']);

    // 5. Deleting a winner clears dangling `supersededBy` & `supersededAt` on surviving loser
    const t3 = await manager.encode('I work at Acme', NEUTRAL_MOOD, 'neutral', {
      tags: ['user'],
      at: baseTime + 60_000,
    });
    const t4 = await manager.encode('I joined Stripe', NEUTRAL_MOOD, 'neutral', {
      tags: ['user'],
      at: baseTime + 90_000,
    });
    await manager.flushSupersession();
    expect(manager.getStore().getTrace(t3.id)?.supersededBy).toBe(t4.id);

    await manager.deleteTraces([t4.id]);
    expect(manager.getStore().getTrace(t3.id)?.supersededBy).toBeUndefined();
    expect(manager.getStore().getTrace(t3.id)?.supersededAt).toBeUndefined();

    const t3Row = await brain.get<{ metadata: string }>(
      `SELECT metadata FROM ${brain.tables.memory_traces} WHERE brain_id = ? AND id = ?`,
      [brain.brainId, t3.id],
    );
    expect(t3Row!.metadata).not.toContain('supersededBy');
    expect(t3Row!.metadata).not.toContain(t4.id);
  });

  // -------------------------------------------------------------------------
  // 5. Graph, association & involuntary-recall fencing (`F7`)
  // -------------------------------------------------------------------------
  it('5. skips SUPERSEDES and CONTRADICTS edges in spreadingActivation across all 3 graph backends and fences Related Context + involuntary recall', async () => {
    const nodeMeta = {
      type: 'episodic' as const,
      scope: 'user' as const,
      scopeId: 'u1',
      strength: 1.0,
      createdAt: Date.now(),
    };

    // Backend A: GraphologyMemoryGraph (with fallback minimal undirected graph shim if optional peer absent)
    const graphologyBackend = new GraphologyMemoryGraph();
    try {
      await graphologyBackend.initialize();
    } catch {
      const nodes = new Map<string, unknown>();
      const edges = new Map<string, { s: string; t: string; attrs: Record<string, unknown> }>();
      (graphologyBackend as unknown as { graph: unknown }).graph = {
        hasNode: (id: string) => nodes.has(id),
        addNode: (id: string, attrs: unknown) => nodes.set(id, attrs),
        replaceNodeAttributes: (id: string, attrs: unknown) => nodes.set(id, attrs),
        edge: (a: string, b: string) =>
          edges.has(`${a}::${b}`) ? `${a}::${b}` : edges.has(`${b}::${a}`) ? `${b}::${a}` : undefined,
        getEdgeAttributes: (k: string) => edges.get(k)!.attrs,
        setEdgeAttribute: (k: string, attr: string, val: unknown) => {
          edges.get(k)!.attrs[attr] = val;
        },
        addEdge: (s: string, t: string, attrs: Record<string, unknown>) => {
          edges.set(`${s}::${t}`, { s, t, attrs: { ...attrs } });
        },
        forEachEdge: (
          id: string,
          cb: (edge: string, attrs: Record<string, unknown>, s: string, t: string) => void,
        ) => {
          for (const [k, v] of edges.entries()) {
            if (v.s === id || v.t === id) cb(k, v.attrs, v.s, v.t);
          }
        },
        mapEdges: (
          id: string,
          cb: (edge: string, attrs: Record<string, unknown>, s: string, t: string) => unknown,
        ) => {
          const mapped: unknown[] = [];
          for (const [k, v] of edges.entries()) {
            if (v.s === id || v.t === id) mapped.push(cb(k, v.attrs, v.s, v.t));
          }
          return mapped;
        },
      };
    }

    // Backend B: KnowledgeGraphMemoryGraph
    const kg = new KnowledgeGraph();
    const kgBackend = new KnowledgeGraphMemoryGraph(kg);
    await kgBackend.initialize();

    // Backend C: SqlMemoryGraph
    const dbPath = createTempSqlitePath();
    const brain = await Brain.openSqlite(dbPath, { brainId: 'graph-brain' });
    openBrains.push(brain);
    const sqlBackend = new SqlMemoryGraph(brain);
    await sqlBackend.initialize();

    for (const backend of [graphologyBackend, kgBackend, sqlBackend]) {
      for (const id of ['winner', 'loser', 'conflict', 'related']) {
        await backend.addNode(id, nodeMeta);
      }
      await backend.addEdge({
        sourceId: 'winner',
        targetId: 'loser',
        type: 'SUPERSEDES',
        weight: 0.95,
        createdAt: Date.now(),
      });
      await backend.addEdge({
        sourceId: 'winner',
        targetId: 'conflict',
        type: 'CONTRADICTS',
        weight: 0.95,
        createdAt: Date.now(),
      });
      await backend.addEdge({
        sourceId: 'winner',
        targetId: 'related',
        type: 'SHARED_ENTITY',
        weight: 0.8,
        createdAt: Date.now(),
      });

      expect(backend.getEdges('winner', 'SUPERSEDES')).toHaveLength(1);
      expect(backend.getEdges('winner', 'CONTRADICTS')).toHaveLength(1);

      // Co-activation during historical recall must NOT overwrite or bypass SUPERSEDES / CONTRADICTS edges
      await backend.recordCoActivation(['winner', 'loser', 'conflict', 'related']);
      expect(backend.getEdges('winner', 'SUPERSEDES')).toHaveLength(1);
      expect(backend.getEdges('winner', 'CONTRADICTS')).toHaveLength(1);

      const activated = await backend.spreadingActivation(['winner']);
      const activatedIds = activated.map((a) => a.memoryId);
      expect(activatedIds).toContain('related');
      expect(activatedIds).not.toContain('loser');
      expect(activatedIds).not.toContain('conflict');
    }

    // Restarted KnowledgeGraphMemoryGraph with cold edgeCache also preserves SUPERSEDES during co-activation
    const restartedKgBackend = new KnowledgeGraphMemoryGraph(kg);
    await restartedKgBackend.initialize();
    await restartedKgBackend.recordCoActivation(['winner', 'loser']);
    const restartedActivated = await restartedKgBackend.spreadingActivation(['winner']);
    expect(restartedActivated.map((a) => a.memoryId)).not.toContain('loser');

    // Related Context (`filterRecallableTraceIds`) & Involuntary Recall fencing
    const { manager } = await createInitializedManager({
      consolidation: { enabled: false },
    });
    const scopes = [{ scope: 'user' as const, scopeId: 'agent-b1' }];
    const baseTime = Date.now() - 40 * 86_400_000;

    const t1 = await manager.encode('I live in NYC', NEUTRAL_MOOD, 'neutral', {
      tags: ['user'],
      at: baseTime,
    });
    const t2 = await manager.encode('I moved to Berlin', NEUTRAL_MOOD, 'neutral', {
      tags: ['user'],
      at: baseTime + 86_400_000,
    });
    await manager.flushSupersession();

    // Even if an old CO_ACTIVATED edge linked t2 and t1 before supersession, Related Context blocks t1
    await manager.getGraph()!.addEdge({
      sourceId: t2.id,
      targetId: t1.id,
      type: 'CO_ACTIVATED',
      weight: 0.9,
      createdAt: Date.now(),
    });
    const recallableDefault = await manager
      .getStore()
      .filterRecallableTraceIds([t1.id, t2.id], scopes);
    expect(recallableDefault.has(t1.id)).toBe(false);
    expect(recallableDefault.has(t2.id)).toBe(true);

    const recallableHistorical = await manager
      .getStore()
      .filterRecallableTraceIds([t1.id, t2.id], scopes, { includeSuperseded: true });
    expect(recallableHistorical.has(t1.id)).toBe(true);

    const promptCtx = await manager.assembleForPrompt('Where do I live?', 1600, NEUTRAL_MOOD, {
      scopes,
    });
    expect(promptCtx.contextText).not.toContain('[associated');

    // Involuntary recall (`## Something This Reminds Me Of`) must also filter `t.supersededBy`
    const now = Date.now();
    const vividSuperseded = makeRawTrace('superseded-vivid', 'I used to live in NYC Harbor.', now - 35 * 86_400_000, {
      supersededBy: 'winner-berlin',
      supersededAt: now - 86_400_000,
      encodingStrength: 0.95,
      emotionalContext: { valence: 0.8, arousal: 0.8, dominance: 0.2, intensity: 0.9, gmiMood: 'FOCUSED' },
    });
    const assembledInvoluntary = assembleMemoryContext({
      totalTokenBudget: 1600,
      traits: {},
      now,
      retrievedTraces: [],
      mechanismsEngine: new CognitiveMechanismsEngine({
        involuntaryRecall: { enabled: true, probability: 1, minAgeDays: 1, minStrength: 0.1 },
      }),
      allTraces: [vividSuperseded],
    });
    expect(assembledInvoluntary.contextText).not.toContain('Something This Reminds Me Of');
    expect(assembledInvoluntary.contextText).not.toContain('NYC Harbor');
  });

  // -------------------------------------------------------------------------
  // 6. Atomic SQL transaction, `!embedding` durability, & warm multi-process sync (`F9`)
  // -------------------------------------------------------------------------
  it('6. persists supersession without in-memory embeddings, reconciles warm sibling stores on loadTracesForRecall & query, and rolls back atomically on SQL failure', async () => {
    const dbPath = createTempSqlitePath();
    const brainA = await Brain.openSqlite(dbPath, { brainId: 'shared-brain' });
    const brainB = await Brain.openSqlite(dbPath, { brainId: 'shared-brain' });
    openBrains.push(brainA, brainB);

    const embedder = createSemanticBucketEmbedder();
    const makeStore = async (brain: Brain): Promise<MemoryStore> => {
      const store = new MemoryStore({
        vectorStore: await createVectorStore8d(),
        embeddingManager: embedder,
        knowledgeGraph: new KnowledgeGraph(),
        collectionPrefix: 'warm',
        embeddingDimension: 8,
      } as MemoryStoreConfig);
      store.setBrain(brain);
      return store;
    };

    const storeA = await makeStore(brainA);
    const storeB = await makeStore(brainB);

    const now = Date.now();
    const t1 = makeRawTrace('tr-nyc', 'I live in NYC', now - 20_000);
    const t2 = makeRawTrace('tr-berlin', 'I moved to Berlin', now - 10_000);
    await storeA.store(t1);
    await storeA.store(t2);

    // Warm storeB's hydration & cache
    const preQueryB = await storeB.query('Where do I live?', NEUTRAL_MOOD, {
      scopes: [{ scope: 'user', scopeId: 'u-shared' }],
    });
    expect(preQueryB.scored.map((t) => t.id).sort()).toEqual(['tr-berlin', 'tr-nyc']);

    // Evict storeB's in-memory embeddingCache to prove SQL writes are decoupled from `!embedding`
    (storeB as unknown as { embeddingCache: Map<string, number[]> }).embeddingCache.clear();

    const applyRes = await storeB.applySupersession('tr-berlin', 'tr-nyc', {
      traceId: 'tr-nyc',
      factKey: 'user:livesIn',
      previousValue: 'NYC',
      currentValue: 'Berlin',
      previousTimestamp: t1.createdAt,
      supersededAt: now,
    });
    expect(applyRes).toEqual({ applied: true });

    // Also test persistTraceMetadata when embeddingCache is empty
    const bWinner = storeB.getTrace('tr-berlin')!;
    bWinner.provenance.lastVerifiedAt = now;
    await storeB.persistTraceMetadata('tr-berlin');

    const sqlRowWinner = await brainA.get<{ metadata: string }>(
      `SELECT metadata FROM ${brainA.tables.memory_traces} WHERE brain_id = ? AND id = ?`,
      [brainA.brainId, 'tr-berlin'],
    );
    expect(JSON.parse(sqlRowWinner!.metadata).provenance.lastVerifiedAt).toBe(now);

    // Store A (warm traceCache!) immediately reconciles supersession on `query()` AND `loadTracesForRecall()`
    const postQueryA = await storeA.query('Where do I live?', NEUTRAL_MOOD, {
      scopes: [{ scope: 'user', scopeId: 'u-shared' }],
    });
    expect(postQueryA.scored.map((t) => t.id)).toEqual(['tr-berlin']);
    expect(postQueryA.scored[0]?.supersedes?.[0]?.previousValue).toBe('NYC');

    // Fresh storeA2 warming via query first, then checking loadTracesForRecall reconciliation
    const storeA2 = await makeStore(brainA);
    const t3 = makeRawTrace('tr-work-1', 'I work at Acme', now - 5_000);
    const t4 = makeRawTrace('tr-work-2', 'I work at Stripe', now - 1_000);
    await storeA2.store(t3);
    await storeA2.store(t4);

    await storeB.loadTracesForRecall(['tr-work-1', 'tr-work-2']);
    await storeB.applySupersession('tr-work-2', 'tr-work-1', {
      traceId: 'tr-work-1',
      factKey: 'user:worksAt',
      previousValue: 'Acme',
      currentValue: 'Stripe',
      previousTimestamp: t3.createdAt,
      supersededAt: now,
    });

    const loadedOnWarmA2 = await storeA2.loadTracesForRecall(['tr-work-1', 'tr-work-2']);
    expect(loadedOnWarmA2.traces.get('tr-work-1')?.supersededBy).toBe('tr-work-2');
    expect(loadedOnWarmA2.traces.get('tr-work-2')?.supersedes?.[0]?.previousValue).toBe('Acme');

    // Atomic transaction rollback test: fail the 2nd UPDATE inside brainB.transaction
    const t5 = makeRawTrace('tr-roll-1', 'My name is Bob', now - 4_000);
    const t6 = makeRawTrace('tr-roll-2', 'My name is Robert', now - 2_000);
    await storeB.store(t5);
    await storeB.store(t6);

    const origTransaction = brainB.transaction.bind(brainB);
    const txSpy = vi.spyOn(brainB, 'transaction').mockImplementationOnce(async (fn) => {
      return origTransaction(async (trx) => {
        let updateCount = 0;
        const origRun = trx.run.bind(trx);
        const proxiedTrx = new Proxy(trx, {
          get(target, prop, receiver) {
            if (prop === 'run') {
              return async (sql: string, params?: unknown[]) => {
                if (sql.trimStart().toUpperCase().startsWith('UPDATE')) {
                  updateCount += 1;
                  if (updateCount === 2) {
                    throw new Error('simulated mid-transaction SQL fault');
                  }
                }
                return origRun(sql, params as never);
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        });
        return fn(proxiedTrx);
      });
    });

    await expect(
      storeB.applySupersession('tr-roll-2', 'tr-roll-1', {
        traceId: 'tr-roll-1',
        factKey: 'user:isNamed',
        previousValue: 'Bob',
        currentValue: 'Robert',
        previousTimestamp: t5.createdAt,
        supersededAt: now,
      }),
    ).rejects.toThrow('simulated mid-transaction SQL fault');
    txSpy.mockRestore();

    // Both SQLite rows AND in-memory cache remain completely clean
    expect(storeB.getTrace('tr-roll-1')?.supersededBy).toBeUndefined();
    expect(storeB.getTrace('tr-roll-2')?.supersedes).toBeUndefined();
    const rolledBackRow1 = await brainA.get<{ metadata: string }>(
      `SELECT metadata FROM ${brainA.tables.memory_traces} WHERE brain_id = ? AND id = ?`,
      [brainA.brainId, 'tr-roll-1'],
    );
    const rolledBackRow2 = await brainA.get<{ metadata: string }>(
      `SELECT metadata FROM ${brainA.tables.memory_traces} WHERE brain_id = ? AND id = ?`,
      [brainA.brainId, 'tr-roll-2'],
    );
    expect(rolledBackRow1!.metadata).not.toContain('supersededBy');
    expect(rolledBackRow2!.metadata).not.toContain('supersedes');
  });

  // -------------------------------------------------------------------------
  // 7. Symmetric `turnUserId` fence & clean shutdown (`F11`, `F15`)
  // -------------------------------------------------------------------------
  it('7. enforces symmetric turnUserId & filing.subject fences and aborts pending/in-flight work on shutdown', async () => {
    const { manager } = await createInitializedManager({
      consolidation: { enabled: false },
    });
    const baseTime = Date.now() - 120_000;

    // Owner (turnUserId: undefined) vs second user (turnUserId: 'userB') in shared scope
    const ownerTrace = await manager.encode('I live in NYC', NEUTRAL_MOOD, 'neutral', {
      scope: 'thread',
      scopeId: 'shared-thread',
      tags: ['user'],
      at: baseTime,
    });
    const userBTrace1 = await manager.encode('I moved to Berlin', NEUTRAL_MOOD, 'neutral', {
      scope: 'thread',
      scopeId: 'shared-thread',
      turnUserId: 'userB',
      tags: ['user'],
      at: baseTime + 20_000,
    });
    const ownerTraceLater = await manager.encode('My name is Alice', NEUTRAL_MOOD, 'neutral', {
      scope: 'thread',
      scopeId: 'shared-thread',
      tags: ['user'],
      at: baseTime + 40_000,
    });
    await manager.flushSupersession();

    expect(manager.getStore().getTrace(ownerTrace.id)?.supersededBy).toBeUndefined();
    expect(manager.getStore().getTrace(userBTrace1.id)?.supersededBy).toBeUndefined();
    expect(manager.getStore().getTrace(ownerTraceLater.id)?.supersedes).toBeUndefined();

    // Direct store fence check for mismatched direction (`userB` -> `undefined`) and mind-filed `filing.subject`
    const mismatchRes = await manager.getStore().applySupersession(ownerTraceLater.id, userBTrace1.id, {
      traceId: userBTrace1.id,
      previousValue: 'Berlin',
      currentValue: 'Alice',
      previousTimestamp: userBTrace1.createdAt,
      supersededAt: Date.now(),
    });
    expect(mismatchRes).toEqual({ applied: false, reason: 'user_mismatch' });

    // Same second user ('userB' -> 'userB') DOES supersede cleanly
    const userBTrace2 = await manager.encode('I moved to Tokyo', NEUTRAL_MOOD, 'neutral', {
      scope: 'thread',
      scopeId: 'shared-thread',
      turnUserId: 'userB',
      tags: ['user'],
      at: baseTime + 60_000,
    });
    await manager.flushSupersession();
    expect(manager.getStore().getTrace(userBTrace1.id)?.supersededBy).toBe(userBTrace2.id);

    // Clean shutdown abort test: hanging LLM call + long debounce timer must abort immediately on shutdown()
    let signalAborted = false;
    let llmStarted!: () => void;
    const llmStartedPromise = new Promise<void>((resolve) => {
      llmStarted = resolve;
    });

    const hangingManagerSetup = await createInitializedManager({
      consolidation: {
        enabled: false,
        asyncSupersession: {
          enabled: true,
          debounceMs: 10,
          llmTimeoutMs: 30_000,
          llmInvoker: (_sys, _usr, signal) =>
            new Promise<string>((_resolve, reject) => {
              llmStarted();
              signal?.addEventListener(
                'abort',
                () => {
                  signalAborted = true;
                  reject(new Error('aborted'));
                },
                { once: true },
              );
            }),
        },
      },
    });

    const hm = hangingManagerSetup.manager;
    await hm.encode('I prefer Python', NEUTRAL_MOOD, 'neutral', {
      tags: ['user'],
      at: baseTime,
    });
    await hm.encode('Actually I changed my mind, Rust instead of Python', NEUTRAL_MOOD, 'neutral', {
      tags: ['user'],
      at: baseTime + 10_000,
    });

    await llmStartedPromise;
    const shutdownStart = Date.now();
    await hm.shutdown();
    expect(Date.now() - shutdownStart).toBeLessThan(500);
    expect(signalAborted).toBe(true);
  });

  // -------------------------------------------------------------------------
  // 8. Browser-safety zero Node built-ins contract (`F14`)
  // -------------------------------------------------------------------------
  it('8. fact-graph and async supersession modules import zero node: built-ins', async () => {
    const thisDir = path.dirname(fileURLToPath(import.meta.url));
    const filesToCheck = [
      path.resolve(thisDir, '../AsyncFactSupersession.ts'),
      path.resolve(thisDir, '../../fact-graph/canonicalization.ts'),
      path.resolve(thisDir, '../../fact-graph/FactExtractor.ts'),
    ];
    for (const filePath of filesToCheck) {
      const source = fs.readFileSync(filePath, 'utf8');
      expect(source, filePath).not.toContain('node:');
      expect(source, filePath).not.toContain("from 'crypto'");
      expect(source, filePath).not.toContain('from "crypto"');
    }

    const { canonicalizeSubject, hashSubject, hashPredicate } = await import('../../fact-graph/canonicalization.js');
    expect(hashSubject(canonicalizeSubject('User'))).toBe(hashSubject(canonicalizeSubject('I')));
    expect(hashPredicate('livesIn')).toHaveLength(16);
  });

  // -------------------------------------------------------------------------
  // 9. Unrecognized clause preservation (`Codex P1 #1`), abbreviations, questions & assistant replies
  // -------------------------------------------------------------------------
  it('9. preserves unrecognized clauses via slot-only supersession, strips obsolete slot clauses in rendering, and handles abbreviations, questions, and assistant replies', async () => {
    const { manager } = await createInitializedManager({
      consolidation: { enabled: false },
    });
    const scopes = [{ scope: 'user' as const, scopeId: 'agent-b1' }];
    const baseTime = Date.now() - 240_000;

    // Older trace contains a recognized singleton ("I live in NYC.") AND an unrecognized fact ("My dog is called Fido.")
    const tDog = await manager.encode(
      'I live in NYC. My dog is called Fido.',
      NEUTRAL_MOOD,
      'neutral',
      {
        tags: ['user'],
        at: baseTime,
      },
    );

    // An interrogative sentence ("I live in Berlin?") must NOT supersede NYC
    await manager.encode('I live in Berlin?', NEUTRAL_MOOD, 'neutral', {
      tags: ['user'],
      at: baseTime + 15_000,
    });
    await manager.flushSupersession();
    expect(manager.getStore().getTrace(tDog.id)?.supersededBy).toBeUndefined();
    expect(manager.getStore().getTrace(tDog.id)?.supersededSlots).toBeUndefined();

    // An assistant reply ("I live in Tokyo") must NOT supersede user's residence even during a full sweep
    await manager.encode('I live in Tokyo.', NEUTRAL_MOOD, 'neutral', {
      sourceType: 'agent_inference',
      tags: ['assistant'],
      at: baseTime + 20_000,
    });
    await manager.runConsolidation();
    expect(manager.getStore().getTrace(tDog.id)?.supersededBy).toBeUndefined();
    expect(manager.getStore().getTrace(tDog.id)?.supersededSlots).toBeUndefined();

    // Now user moves to "St. Louis" (dotted abbreviation preserved whole!)
    const tMove = await manager.encode('I moved to St. Louis.', NEUTRAL_MOOD, 'neutral', {
      tags: ['user'],
      at: baseTime + 60_000,
    });
    const cycle = await manager.flushSupersession();
    expect(cycle.supersessionsApplied).toBe(1);
    expect(cycle.slotOnlyUpdates).toBe(1);

    const storedDog = manager.getStore().getTrace(tDog.id)!;
    const storedMove = manager.getStore().getTrace(tMove.id)!;
    // Must use slot-only supersession so Fido stays recallable!
    expect(storedDog.supersededBy).toBeUndefined();
    expect(storedDog.supersededSlots).toEqual(['user:livesIn']);
    expect(storedMove.supersedes?.[0]).toMatchObject({
      traceId: tDog.id,
      currentTraceId: tMove.id,
      factKey: 'user:livesIn',
      previousValue: 'NYC',
      currentValue: 'St. Louis',
    });

    // Querying about the dog recalls tDog AND renders "My dog is called Fido" WITHOUT "I live in NYC"
    const dogRecall = await manager.retrieve("What is my dog's name?", NEUTRAL_MOOD, { scopes });
    expect(dogRecall.retrieved.map((t) => t.id)).toContain(tDog.id);

    const dogPrompt = await manager.assembleForPrompt("What is my dog's name?", 1600, NEUTRAL_MOOD, {
      scopes,
    });
    expect(dogPrompt.contextText).toContain('My dog is called Fido');
    expect(dogPrompt.contextText).not.toContain('I live in NYC');
  });

  // -------------------------------------------------------------------------
  // 10. Multi-store durable supersession reconciliation on `persistTraceMetadata` (`Codex P1 #2`)
  // -------------------------------------------------------------------------
  it('10. reconciles durable supersession when a warm sibling store calls persistTraceMetadata without prior recall', async () => {
    const dbPath = createTempSqlitePath();
    const brainA = await Brain.openSqlite(dbPath, { brainId: 'persist-reconcile-brain' });
    const brainB = await Brain.openSqlite(dbPath, { brainId: 'persist-reconcile-brain' });
    openBrains.push(brainA, brainB);

    const embedder = createSemanticBucketEmbedder();
    const vectorA = await createVectorStore8d();
    const vectorB = await createVectorStore8d();
    const storeA = new MemoryStore({
      vectorStore: vectorA,
      embeddingManager: embedder,
      knowledgeGraph: new KnowledgeGraph(),
      collectionPrefix: 'reconcile',
      embeddingDimension: 8,
    } as MemoryStoreConfig);
    storeA.setBrain(brainA);

    const storeB = new MemoryStore({
      vectorStore: vectorB,
      embeddingManager: embedder,
      knowledgeGraph: new KnowledgeGraph(),
      collectionPrefix: 'reconcile',
      embeddingDimension: 8,
    } as MemoryStoreConfig);
    storeB.setBrain(brainB);

    const now = Date.now();
    await storeA.store(makeRawTrace('m-old', 'I live in NYC', now - 20_000));
    await storeA.store(makeRawTrace('m-new', 'I moved to Berlin', now - 10_000));

    // Warm storeB and commit supersession through storeB
    await storeB.loadTracesForRecall(['m-old', 'm-new']);
    const applied = await storeB.applySupersession('m-new', 'm-old', {
      traceId: 'm-old',
      factKey: 'user:livesIn',
      previousValue: 'NYC',
      currentValue: 'Berlin',
      previousTimestamp: now - 20_000,
      supersededAt: now,
    });
    expect(applied).toEqual({ applied: true });

    // storeA's cached `m-old` and `m-new` are still pre-supersession (`supersededBy: undefined`, `supersedes: undefined`).
    // Mutate unrelated provenance on storeA and call `persistTraceMetadata` directly WITHOUT recalling first.
    storeA.getTrace('m-old')!.provenance.lastVerifiedAt = now + 100;
    storeA.getTrace('m-new')!.provenance.lastVerifiedAt = now + 200;
    await storeA.persistTraceMetadata('m-old');
    await storeA.persistTraceMetadata('m-new');

    // Durable SQL rows must retain `supersededBy` and `supersedes` alongside storeA's verification timestamps!
    const oldRow = await brainB.get<{ metadata: string }>(
      `SELECT metadata FROM ${brainB.tables.memory_traces} WHERE brain_id = ? AND id = ?`,
      [brainB.brainId, 'm-old'],
    );
    const newRow = await brainB.get<{ metadata: string }>(
      `SELECT metadata FROM ${brainB.tables.memory_traces} WHERE brain_id = ? AND id = ?`,
      [brainB.brainId, 'm-new'],
    );
    const oldMeta = JSON.parse(oldRow!.metadata);
    const newMeta = JSON.parse(newRow!.metadata);
    expect(oldMeta.supersededBy).toBe('m-new');
    expect(oldMeta.provenance.lastVerifiedAt).toBe(now + 100);
    expect(newMeta.supersedes).toHaveLength(1);
    expect(newMeta.supersedes[0].previousValue).toBe('NYC');
    expect(newMeta.provenance.lastVerifiedAt).toBe(now + 200);

    // storeA's cache and vector metadata were also reconciled to the durable supersession state
    expect(storeA.getTrace('m-old')?.supersededBy).toBe('m-new');
    expect(storeA.getTrace('m-new')?.supersedes).toHaveLength(1);
    const queryA = await storeA.query('Where do I live?', NEUTRAL_MOOD, {
      scopes: [{ scope: 'user', scopeId: 'u-shared' }],
    });
    expect(queryA.scored.map((t) => t.id)).toEqual(['m-new']);
  });

  // -------------------------------------------------------------------------
  // 11. Idempotent `FactStore` synchronization & scope/speaker isolation (`Codex P2 #4`)
  // -------------------------------------------------------------------------
  it('11. synchronizes FactStore idempotently across repeated sweeps and isolates shared-scope speakers and pipe-containing scopeIds', async () => {
    const factStore = new FactStore();
    const { manager } = await createInitializedManager({
      factStore,
      consolidation: { enabled: false },
    });
    const baseTime = Date.now() - 120_000;

    await manager.encode('I live in NYC and work at Stripe', NEUTRAL_MOOD, 'neutral', {
      tags: ['user'],
      at: baseTime,
    });
    await manager.encode('I moved to Berlin', NEUTRAL_MOOD, 'neutral', {
      tags: ['user'],
      at: baseTime + 30_000,
    });
    await manager.flushSupersession();

    const afterFirst = factStore.getAllTimeOrdered('user', 'agent-b1', 'user');
    expect(afterFirst.map((f) => `${f.predicate}:${f.object}`)).toEqual([
      'livesIn:NYC',
      'worksAt:Stripe',
      'livesIn:Berlin',
    ]);

    // Repeated consolidation sweeps over an unchanged scope must NEVER duplicate facts
    await manager.runConsolidation();
    await manager.runConsolidation();
    const afterRepeatedSweeps = factStore.getAllTimeOrdered('user', 'agent-b1', 'user');
    expect(afterRepeatedSweeps).toHaveLength(afterFirst.length);
    expect(afterRepeatedSweeps.map((f) => `${f.predicate}:${f.object}`)).toEqual([
      'livesIn:NYC',
      'worksAt:Stripe',
      'livesIn:Berlin',
    ]);

    // Shared thread: second user ('userB') must not overwrite owner's ('user') FactStore bucket
    await manager.encode('I live in Austin', NEUTRAL_MOOD, 'neutral', {
      scope: 'thread',
      scopeId: 'room-1',
      tags: ['user'],
      at: baseTime,
    });
    await manager.encode('I live in Tokyo', NEUTRAL_MOOD, 'neutral', {
      scope: 'thread',
      scopeId: 'room-1',
      turnUserId: 'userB',
      tags: ['user'],
      at: baseTime + 10_000,
    });
    await manager.flushSupersession();
    expect(factStore.getLatest('thread', 'room-1', 'user', 'livesIn')?.object).toBe('Austin');
    expect(factStore.getLatest('thread', 'room-1', 'user:userB', 'livesIn')?.object).toBe('Tokyo');

    // Pipe-containing scopeIds must never collide on deleteScope
    factStore.upsert('user', 'alice', [
      {
        subject: 'user',
        predicate: 'livesIn',
        object: 'Boston',
        timestamp: 1,
        sourceTraceIds: ['t-alice'],
        sourceSpan: 'I live in Boston',
      },
    ]);
    factStore.upsert('user', 'alice|team', [
      {
        subject: 'user',
        predicate: 'livesIn',
        object: 'Denver',
        timestamp: 2,
        sourceTraceIds: ['t-alice-team'],
        sourceSpan: 'I live in Denver',
      },
    ]);
    expect(factStore.deleteScope('user', 'alice')).toBe(1);
    expect(factStore.getLatest('user', 'alice', 'user', 'livesIn')).toBeNull();
    expect(factStore.getLatest('user', 'alice|team', 'user', 'livesIn')?.object).toBe('Denver');
  });

  // -------------------------------------------------------------------------
  // 12. 3-hop GDPR `currentValue` scrubbing, uncapped slot release, & sibling FactStore erasure
  // -------------------------------------------------------------------------
  it('12. scrubs deleted middle-hop currentValue across 3-hop chains, releases slots past maxProvenanceHistory, and purges sibling FactStores', async () => {
    const dbPath = createTempSqlitePath();
    const brain = await Brain.openSqlite(dbPath, { brainId: 'gdpr-3hop-brain' });
    openBrains.push(brain);

    const factStoreA = new FactStore();
    const factStoreB = new FactStore();
    const vectorStore = await createVectorStore8d();

    const setupA = await createInitializedManager({
      brain,
      vectorStore,
      factStore: factStoreA,
      consolidation: {
        enabled: false,
        asyncSupersession: { enabled: true, maxProvenanceHistory: 1 },
      },
    });
    const setupB = await createInitializedManager({
      brain,
      vectorStore,
      factStore: factStoreB,
      consolidation: { enabled: false, asyncSupersession: { enabled: false } },
    });
    const managerA = setupA.manager;
    const managerB = setupB.manager;
    const scopes = [{ scope: 'user' as const, scopeId: 'agent-b1' }];
    const baseTime = Date.now() - 180_000;

    // 3-hop chain with default history (>1) on a dedicated store check via managerwith5:
    const hopBrainPath = createTempSqlitePath();
    const hopBrain = await Brain.openSqlite(hopBrainPath, { brainId: 'hop3' });
    openBrains.push(hopBrain);
    const hopVector = await createVectorStore8d();
    const hopSetup = await createInitializedManager({
      brain: hopBrain,
      vectorStore: hopVector,
      consolidation: { enabled: false },
    });
    const hopMgr = hopSetup.manager;

    const tParis = await hopMgr.encode('I live in Paris', NEUTRAL_MOOD, 'neutral', {
      tags: ['user'],
      at: baseTime,
    });
    const tBerlin = await hopMgr.encode('I moved to Berlin', NEUTRAL_MOOD, 'neutral', {
      tags: ['user'],
      at: baseTime + 20_000,
    });
    await hopMgr.flushSupersession();
    const tRome = await hopMgr.encode('I moved to Rome', NEUTRAL_MOOD, 'neutral', {
      tags: ['user'],
      at: baseTime + 40_000,
    });
    await hopMgr.flushSupersession();

    // Rome carries both hops: (Paris -> Berlin) and (Berlin -> Rome)
    expect(hopMgr.getStore().getTrace(tRome.id)?.supersedes).toHaveLength(2);

    // GDPR delete the intermediate trace `tBerlin`: zero 'Berlin' literal may remain in SQL, cache, vector metadata, or prompt!
    await hopMgr.deleteTraces([tBerlin.id]);

    expect(JSON.stringify(hopMgr.getStore().getTrace(tRome.id)?.supersedes ?? [])).not.toContain('Berlin');
    const romeRow = await hopBrain.get<{ metadata: string }>(
      `SELECT metadata FROM ${hopBrain.tables.memory_traces} WHERE brain_id = ? AND id = ?`,
      [hopBrain.brainId, tRome.id],
    );
    expect(romeRow!.metadata).not.toContain('Berlin');
    expect(romeRow!.metadata).not.toContain(tBerlin.id);

    const romeVecDocs = await hopVector.query('b1test_user_agent-b1', [1, 0, 0, 0, 0, 0, 0, 0], {
      topK: 10,
      includeMetadata: true,
    });
    const romeVec = romeVecDocs.documents.find((d) => d.id === tRome.id);
    expect(JSON.stringify(romeVec?.metadata ?? {})).not.toContain('Berlin');

    const romePrompt = await hopMgr.assembleForPrompt('Where do I live?', 1600, NEUTRAL_MOOD, {
      scopes,
    });
    expect(romePrompt.contextText).not.toContain('Berlin');
    expect(romePrompt.contextText).toContain('Rome');
    expect(tParis.id).toBeTruthy();

    // Uncapped slot ownership release even when `maxProvenanceHistory: 1` evicted the older display entry,
    // AND sibling managerB deletion purges managerA's FactStore via coordinated hard-delete listener!
    const l1 = await managerA.encode('I live in NYC. My dog is called Fido.', NEUTRAL_MOOD, 'neutral', {
      tags: ['user'],
      at: baseTime,
    });
    const l2 = await managerA.encode('I work at Acme. My cat is Milo.', NEUTRAL_MOOD, 'neutral', {
      tags: ['user'],
      at: baseTime + 10_000,
    });
    const wMulti = await managerA.encode('I moved to Berlin and work at Stripe', NEUTRAL_MOOD, 'neutral', {
      tags: ['user'],
      at: baseTime + 20_000,
    });
    await managerA.flushSupersession();

    // `maxProvenanceHistory: 1` capped `wMulti.supersedes` to 1 entry, while both l1 and l2 have supersededSlots
    expect(managerA.getStore().getTrace(wMulti.id)?.supersedes).toHaveLength(1);
    expect(managerA.getStore().getTrace(l1.id)?.supersededSlots).toContain('user:livesIn');
    expect(managerA.getStore().getTrace(l2.id)?.supersededSlots).toContain('user:worksAt');
    expect(
      factStoreA.getAllTimeOrdered('user', 'agent-b1', 'user').map((f) => f.object),
    ).toContain('Berlin');

    // Delete `wMulti` through sibling `managerB`: both l1 & l2 release their supersededSlots AND factStoreA purges wMulti!
    await managerB.deleteTraces([wMulti.id]);
    expect(managerA.getStore().getTrace(l1.id)?.supersededSlots).toBeUndefined();
    expect(managerA.getStore().getTrace(l2.id)?.supersededSlots).toBeUndefined();
    expect(
      factStoreA.getAllTimeOrdered('user', 'agent-b1', 'user').map((f) => f.object),
    ).not.toContain('Berlin');
  });
});

describe('Disputed episodes', () => {
  it('prevents both immediate and swept supersession, graph indexing, extraction and observation', async () => {
    const { manager, knowledgeGraph } = await createInitializedManager({
      observer: { llmInvoker: async () => '[]' },
      typedNetwork: { variant: 'minimal', extractAtEncode: true, observerLLM: { invoke: async () => '[]' } },
      graphRag: { enabled: true },
    });
    const known = await manager.encode('I live in NYC', NEUTRAL_MOOD, 'neutral', {
      tags: ['user'], at: Date.now() - 60_000,
    });
    await manager.flushSupersession();
    const graph = vi.spyOn(manager.getGraph()!, 'addNode');
    const enqueue = vi.spyOn(manager.getGraphRag()!, 'enqueue');
    const copy = vi.spyOn(knowledgeGraph, 'recordMemory');
    const extract = vi.spyOn(manager.getTypedNetworkObserver()!, 'extract');
    const observe = vi.spyOn(manager.getObserver()!, 'observe');
    const options = { quarantinedFromSemanticPromotion: true };
    const episode = await manager.encode('I moved to Berlin', NEUTRAL_MOOD, 'neutral', {
      ...options, tags: ['user'], confidence: 0.99, type: 'semantic',
    });
    expect(episode).toMatchObject({
      type: 'episodic', tags: ['user', 'premise:quarantined'],
      provenance: { confidence: 0.35 }, policy: { usableForFactClaim: false, usableForAuthorization: false },
      structuredData: { premiseGuard: { quarantinedFromSemanticPromotion: true } },
    });
    expect(await manager.observe('user', episode.content, NEUTRAL_MOOD, options)).toBeNull();
    for (const spy of [graph, copy, enqueue, extract, observe]) expect(spy).not.toHaveBeenCalled();
    expect((await manager.flushSupersession()).tracesInspected).toBe(0);
    const next = await manager.encode('I moved to Tokyo', NEUTRAL_MOOD, 'neutral', {
      tags: ['user'], at: Date.now() + 1000,
    });
    await manager.flushSupersession();
    expect(manager.getStore().getTrace(known.id)?.supersededBy).toBe(next.id);
    expect(manager.getStore().getTrace(episode.id)?.supersededBy).toBeUndefined();
  });

  it('checks the whole vector scope for callbacks and rejects failed or truncated scans', async () => {
    const { manager, vectorStore } = await createInitializedManager({ recall: { retrieval: 'dense' } });
    const scopes = [{ scope: 'user' as const, scopeId: 'alice' }];
    const search = () => manager.searchExactWordsForGuardrail('juniper', { scopes, assistantOnly: true });
    expect(await search()).toEqual([]);
    const clean = await manager.encode('Plant juniper', NEUTRAL_MOOD, 'neutral', {
      tags: ['assistant'], sourceType: 'agent_inference', scopeId: 'alice',
    });
    const scan = vi.spyOn(vectorStore, 'scanByMetadata');
    const document = {
      id: clean.id, textContent: clean.content, embedding: [], similarityScore: 1,
      metadata: {
        ...scopes[0], type: 'episodic', isActive: 1, tags: 'assistant', sourceType: 'agent_inference',
        createdAt: clean.createdAt, confidence: 0.8,
      },
    };
    const held = Array.from({ length: 500 }, (_, i) => ({
      ...document, id: 'held-' + i, metadata: { ...document.metadata, tags: 'assistant,premise:quarantined' },
    }));
    scan.mockResolvedValueOnce({ documents: held, nextCursor: 'next' }).mockResolvedValueOnce({ documents: [document] });
    expect((await search()).map((hit) => hit.id)).toEqual([clean.id]);
    expect(scan).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ cursor: 'next' }));
    scan.mockRejectedValueOnce(new Error('provider unavailable'));
    await expect(search()).rejects.toThrow();
    scan.mockResolvedValueOnce({ documents: [...held, ...held] });
    await expect(search()).rejects.toThrow('incomplete');
    scan.mockResolvedValueOnce({ documents: held });
    expect(await search()).toEqual([]);
  });

  it('lazily indexes dense stores, respects scope and forgets deleted assistant replies', async () => {
    const { manager, embeddingManager } = await createInitializedManager({ recall: { retrieval: 'dense' } });
    const scopes = [{ scope: 'user' as const, scopeId: 'alice' }];
    const replyOptions = { tags: ['assistant'], sourceType: 'agent_inference' as const };
    const first = await manager.encode('Plant juniper', NEUTRAL_MOOD, 'neutral', { ...replyOptions, scopeId: 'alice' });
    await manager.encode('Prune juniper', NEUTRAL_MOOD, 'neutral', { ...replyOptions, scopeId: 'bob' });
    const embed = vi.spyOn(embeddingManager, 'generateEmbeddings');
    embed.mockClear();
    const search = (assistantOnly: boolean) =>
      manager.searchExactWordsForGuardrail('juniper', { scopes, assistantOnly });
    expect((await search(false)).map((trace) => trace.id)).toEqual([first.id]);
    expect((await search(true)).map((trace) => trace.id)).toEqual([first.id]);
    expect(embed).not.toHaveBeenCalled();
    await manager.deleteTraces([first.id]);
    expect(await search(true)).toEqual([]);
    expect(await search(false)).toEqual([]);
  });
});
