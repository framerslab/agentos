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
import type { MemoryTrace, TraceFactSlot } from '../../../core/types.js';
import { projectCurrentTraceContent } from '../../../core/prompt/MemoryFormatters.js';
import { assembleMemoryContext } from '../../../core/prompt/MemoryPromptAssembler.js';
import { CognitiveMechanismsEngine } from '../../../mechanisms/CognitiveMechanismsEngine.js';
import { FactStore } from '../../fact-graph/FactStore.js';
import { AsyncFactSupersession } from '../AsyncFactSupersession.js';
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
import { resetLoggerFactory, setLoggerFactory } from '../../../../../core/logging/loggerFactory.js';
import type { VectorStoreProviderConfig } from '../../../../../core/vector-store/IVectorStore.js';
import type { IWorkingMemory } from '../../../../substrate/memory/IWorkingMemory.js';

const NEUTRAL_MOOD: PADState = { valence: 0, arousal: 0, dominance: 0 };

const tempDirs: string[] = [];
const openBrains: Brain[] = [];
const openManagers: CognitiveMemoryManager[] = [];

afterEach(async () => {
  resetLoggerFactory();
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

describe('First-person fact replacement', () => {
  it('logs one line per applied change with only the predicate and trace ids', async () => {
    const info = vi.fn();
    setLoggerFactory(() => ({ info, warn: vi.fn(), error: vi.fn() }));
    const { manager } = await createInitializedManager();
    const old = await manager.encode('My name is Alice.', NEUTRAL_MOOD, 'neutral', { at: Date.now() - 1000 });
    const current = await manager.encode('Call me Alicia.', NEUTRAL_MOOD, 'neutral');
    await manager.flushSupersession();
    await new AsyncFactSupersession({ store: manager.getStore() }).sweepAllKnownScopes();
    expect(info.mock.calls.filter(([event]) => event === 'memory.fact_replaced')).toEqual([
      ['memory.fact_replaced', { predicate: 'isNamed', winnerId: current.id, loserId: old.id }],
    ]);
  });

  it.each([
    ['My name is Alice.', 'Call me tomorrow.'],
    ['My name is Alice.', 'Call me ASAP.'],
    ['My name is Alice.', 'Call me Monday.'],
    ['My name is Alice.', 'Call me April.'],
    ['My name is Alice.', 'Call me May.'],
    ['My name is Alice.', 'Actually, call me ali.'],
    ['My name is Alice.', 'Call me Friday.'],
    ['My name is Alice.', 'Call me Mondays.'],
    ['My name is Alice.', 'Call me Next Monday.'],
    ['My name is Alice.', 'Call me July 4.'],
    ['My name is Alice.', 'Call me Monday for lunch.'],
    ['My name is Alice.', 'Call me this Friday at 9 AM.'],
    ['My name is Alice.', 'Call me when you get home.'],
    ['My name is Alice.', 'I go by bus.'],
    ['My name is Alice.', 'I go by Bus.'],
    ['My name is Beth.', 'Call me tomorrow.'],
    ['My name is Alice.', 'My full name is hard to spell.'],
    ['My name is Alice.', 'my name is alicia.'],
    ['My name is Alice.', 'My name is 李明.'],
    ['My name is Alice.', 'MY NAME IS ALICIA.'],
    ['My name is Alice.', 'Alicia is my name.'],
    ['My name is Alice.', 'CALL ME BACK.'],
    ['I work at Acme.', 'I joined the gym.'],
    ['I work at Acme.', 'I joined Zoom for the call.'],
    ['I work at Acme.', 'I joined Zoom For The Call.'],
    ['I work at Acme.', "I'm working at Starbucks today."],
    ['I work at Acme.', 'I am working at Starbucks tomorrow.'],
    ['I work at Acme.', "I'm working at Starbucks ☕ today."],
    ['I work at Acme.', 'I joined Zoom with Sam for the call.'],
    ['I work at Acme.', 'I work at 9 AM.'],
    ['I work at Acme.', 'I work at Home.'],
    ['I work at Acme.', 'My company is hiring.'],
    ['I work at Acme.', 'My company is Hiring.'],
    ['My company is hiring.', 'I joined Initech.'],
    ['I work at Acme.', 'i work for free.'],
    ['I work at Acme.', 'I work at night.'],
    ['I work at Acme.', 'I work at Christmas.'],
    ['I work at Acme.', 'I work at Easter.'],
    ['I work at Acme.', 'I work at Thanksgiving.'],
    ['I work at Acme.', 'I joined 123.'],
    ['I work at Acme.', 'I joined the 123.'],
    ['I work at Acme.', 'My employer is very kind.'],
    ['I work at Acme.', 'I live in Rome and work for myself.'],
    ['I work at Acme.', 'I joined Initech for lunch.'],
    ['I live in Paris.', 'I moved to the couch.'],
    ['I live in Boston.', 'i moved to lisbon.'],
    ['i live in berlin.', 'I moved to Lisbon.'],
    ['I live in Paris.', 'i live in fear.'],
    ['I live in Paris.', 'I live in Hell right now.'],
    ['I live in Paris.', 'I moved from bed to the sofa.'],
    ['I live in Paris.', 'My current address is private.'],
    ['I live in Paris.', 'I am moving to a new apartment.'],
    ['I attend Stanford.', 'I attend church.'],
    ['I attend Stanford.', 'I attend Church.'],
    ['I attend Stanford.', 'I attend Mass.'],
    ['I attend Stanford.', 'I attend Sunday services.'],
    ['I attend Stanford.', 'I study at home.'],
    ['I attend Stanford.', 'I enrolled at the library.'],
    ['I married Grace.', 'My wife is pregnant.'],
    ['I married Grace.', 'My wife is Italian.'],
    ['I married Grace.', 'My spouse is away.'],
    ['I married Grace.', 'My spouse is Catholic.'],
    ['I married John.', 'My husband is Catholic.'],
    ['I married John.', 'My husband is working in London.'],
    ['I married John.', 'I married my best friend.'],
    ['I married Grace.', 'My wife is Alice.'],
    ['I married John.', 'My husband is Mark.'],
    ['I married Grace.', "My spouse is Anne-Marie O'Neil."],
    ['My name is Alice.', 'I go by She/Her.'],
    ['My name is Alice.', 'Call me EOD.'],
    ['My name is Alice.', 'Call me Christmas Eve.'],
    ['My name is Alice.', 'Call me Back in five minutes.'],
    ['My name is Alice.', 'I go by Uber to work.'],
    ['I work at Acme.', "I'm working at Starbucks today ☕"],
    ['I work at Acme.', "I'm working at Starbucks today with Sam."],
    ['I work at Acme.', "I'm working for Dave today."],
    ['I work at Acme.', "I'm working at Starbucks this morning."],
    ['I work at Acme.', 'I joined Zoom at 9.'],
    ['I work at Acme.', 'I joined Zoom in the morning.'],
    ['I work at Acme.', "I joined Sarah's team."],
    ['I work at Acme.', 'My wife is pregnant and working at Google.'],
    ['I live in Boston.', 'My husband is retired and living in Florida.'],
    ['I live in Boston.', "I live in Mom's basement."],
    ['I work at a bank.', 'I joined Google.'],
  ])('keeps "%s" after "%s"', async (before, after) => {
    const { manager } = await createInitializedManager();
    const earlier = await manager.encode(before, NEUTRAL_MOOD, 'neutral', { at: Date.now() - 1000 });
    const later = await manager.encode(after, NEUTRAL_MOOD, 'neutral');
    await manager.flushSupersession();
    const stored = manager.getStore().getTrace(earlier.id)!;
    expect(stored.supersededBy).toBeUndefined();
    expect(stored.supersededSlots).toBeUndefined();
    expect(manager.getStore().getTrace(later.id)!.supersedes).toBeUndefined();
  });

  it.each([
    ['My name is Alice.', 'My name is Alicia.', 'Alicia'],
    ['My name is Alice.', 'My name is Beth.', 'Beth'],
    ['My name is Alice.', 'Call me Élodie.', 'Élodie'],
    ['My name is Alice.', "My name is O'Brien.", "O'Brien"],
    ['My name is Alice.', 'Call me Mary-Jane.', 'Mary-Jane'],
    ['My name is Alice.', 'My name is April Smith.', 'April Smith'],
    ['My name is Alice.', 'My name is Ursula von der Leyen.', 'Ursula von der Leyen'],
    ['My name is Alice.', 'My name is Jan van den Berg.', 'Jan van den Berg'],
    ['My name is Alice.', 'My name is Ana dos Santos.', 'Ana dos Santos'],
    ['My name is Alice.', 'My name is Ana das Neves.', 'Ana das Neves'],
    ['My name is Alice.', 'My name is Jean du Pont.', 'Jean du Pont'],
    ['My name is Alice.', 'My name is Erik ten Hag.', 'Erik ten Hag'],
    ['My name is Alice.', 'My name is Ali bin Omar al Said.', 'Ali bin Omar al Said'],
    ['I work at Acme.', 'I joined Initech.', 'Initech'],
    ['I work at Acme.', 'I joined Initech as an engineer.', 'Initech'],
    ['I work at Acme.', 'I joined Initech 🎉', 'Initech'],
    ['I work at Acme.', 'I work at AT&T.', 'AT&T'],
    ['I work at Acme.', 'I work at A/B.', 'A/B'],
    ['I work at Acme.', 'I work at Home Depot.', 'Home Depot'],
    ['I work at Acme.', 'I work at Planet Fitness.', 'Planet Fitness'],
    ['I work at Acme.', 'I started working at Initech today.', 'Initech'],
    ['I work at Acme.', 'I work at Church & Dwight.', 'Church & Dwight'],
    ['I work at Acme.', 'I joined Initech, Inc.', 'Initech, Inc'],
    ['I work at Acme.', 'I work at Johnson and Johnson.', 'Johnson and Johnson'],
    ['I work at Acme.', 'I work at the University of Oslo.', 'the University of Oslo'],
    ['I work at Acme.', "I work at McDonald's.", "McDonald's"],
    ['I work at Acme.', "I work at Lowe's.", "Lowe's"],
    ['I work at Acme.', 'I work at eBay.', 'eBay'],
    ['I work at Acme.', 'I work at 3M.', '3M'],
    ['I work at Acme.', 'I work at Uber.', 'Uber'],
    ['I work at Acme.', 'I work at Studio 54.', 'Studio 54'],
    ['I work at Acme.', 'I live in fear and work at Initech.', 'Initech'],
    ['I live in Paris.', 'I moved to Lisbon.', 'Lisbon'],
    ['I live in Boston.', 'I moved to Lisbon from Boston.', 'Lisbon'],
    ['I live in Boston.', 'I moved to Lisbon with my family.', 'Lisbon'],
    ['I live in Boston.', 'I moved to Lisbon for a new job.', 'Lisbon'],
    ['I live in Boston.', 'I moved to Trinidad and Tobago.', 'Trinidad and Tobago'],
    ['I live in Boston.', 'I moved to Lisbon😊', 'Lisbon'],
    ['I live in Boston.', 'I moved to Austin, Texas.', 'Austin, Texas'],
    ['I live in Austin, Texas.', 'I moved to Paris, France.', 'Paris, France'],
    ['I live in Paris.', 'I moved to Oslo.', 'Oslo'],
    ['I live in Paris.', 'I moved to St. Louis.', 'St. Louis'],
    ['I live in Paris.', 'I live in the Netherlands.', 'the Netherlands'],
    ['I live in Paris.', 'I moved to New York City last week.', 'New York City'],
    ['I live in Paris.', 'I moved from Paris to New York last week.', 'New York'],
    ['I attend Stanford.', 'I enrolled at University of Toronto.', 'University of Toronto'],
    ['I attend Stanford.', 'I attend the University of Oslo.', 'the University of Oslo'],
    ['I married Grace.', 'I married Alice.', 'Alice'],
    ['I married Grace.', 'I am married to Alice.', 'Alice'],
    ['I married Grace.', "My wife's name is Alice.", 'Alice'],
    ['I married Grace.', 'My wife’s name is Alice.', 'Alice'],
    ['I married John.', "My husband's name is Mark.", 'Mark'],
    ['I married John.', 'My husband’s name is Mark.', 'Mark'],
    ['I married Grace.', "My spouse's name is Anne-Marie O'Neil.", "Anne-Marie O'Neil"],
    ['I married Grace.', 'My spouse’s name is Alice.', 'Alice'],
    ['My name is Alice.', 'My name is Alicia, nice to meet you.', 'Alicia'],
    ['My name is Alice.', 'Call me Alicia from now on.', 'Alicia'],
    ['I work at Acme.', 'I joined Google in March.', 'Google'],
    ['I work at Acme.', 'I joined Google three weeks ago.', 'Google'],
    ['I work at Acme.', 'I work at Google at the moment.', 'Google'],
    ['I work at Acme.', 'I work at Google in Dublin.', 'Google'],
    ['I live in Boston.', 'I moved to Lisbon in May.', 'Lisbon'],
    ['I live in Boston.', 'I moved to Lisbon at the end of 2024.', 'Lisbon'],
    ['I live in Boston.', 'I moved to Lisbon 2 years ago.', 'Lisbon'],
    ['I live in Boston.', 'I moved to Lisbon 🇵🇹', 'Lisbon'],
    ['I live in Boston.', 'I moved to Lisbon :)', 'Lisbon'],
    ['I live in Boston.', 'I moved to Lisbon to be near my sister.', 'Lisbon'],
    ['I live in Boston.', 'I moved to Lisbon and love it.', 'Lisbon'],
    ['I live in Boston.', 'I live in Frankfurt am Main.', 'Frankfurt am Main'],
    ['I live in Boston.', 'I moved to Stoke on Trent on Monday.', 'Stoke on Trent'],
    ['I live in Boston [neutral]', 'I moved to Lisbon.', 'Lisbon'],
  ])('updates "%s" after "%s"', async (before, after, value) => {
    const { manager } = await createInitializedManager();
    const earlier = await manager.encode(before, NEUTRAL_MOOD, 'neutral', { at: Date.now() - 1000 });
    const later = await manager.encode(after, NEUTRAL_MOOD, 'neutral');
    await manager.flushSupersession();
    expect(manager.getStore().getTrace(earlier.id)!.supersededBy).toBe(later.id);
    expect(manager.getStore().getTrace(later.id)!.supersedes?.[0]?.currentValue).toBe(value);
  });

  async function sweepSavedPair(
    before: string, oldSlots: TraceFactSlot[],
    after: string, newSlots: TraceFactSlot[],
  ) {
    const { manager } = await createInitializedManager();
    const store = manager.getStore();
    const factStore = new FactStore();
    const now = Date.now();
    await store.store(makeRawTrace('old', before, now - 1000, { factSlots: oldSlots }));
    await store.store(makeRawTrace('new', after, now, { factSlots: newSlots }));
    await new AsyncFactSupersession({ store, factStore }).sweepAllKnownScopes();
    return { old: store.getTrace('old')!, current: store.getTrace('new')!, factStore };
  }

  it.each([
    ['isNamed', 'My name is Alice.', 'Alice', 'Call me tomorrow.', 'tomorrow'],
    ['isNamed', 'My name is Alice.', 'Alice', 'Actually, call me ali.', 'ali'],
    ['isNamed', 'My name is Alice.', 'Alice', 'MY NAME IS ALICIA.', 'ALICIA'],
    ['isNamed', 'Call me tomorrow.', 'tomorrow', 'My name is Alicia.', 'Alicia'],
    ['marriedTo', 'I married Grace.', 'Grace', 'My wife is Italian.', 'Italian'],
    ['worksAt', 'My company is hiring.', 'hiring', 'I joined Initech.', 'Initech'],
    ['worksAt', 'I work at Acme.', 'Acme', "I'm working at Starbucks today.", 'Starbucks'],
    ['livesIn', 'I live in Boston.', 'Boston', 'i moved to lisbon.', 'lisbon'],
    ['studiesAt', 'I attend Stanford.', 'Stanford', 'I attend church.', 'church'],
  ])('rejects a stale %s value in "%s" (%s) or "%s" (%s)', async (predicate, before, from, after, to) => {
    const slot = (object: string) => [{ subject: 'user', predicate, object }];
    const { old, current } = await sweepSavedPair(before, slot(from), after, slot(to));
    expect(old.supersededBy).toBeUndefined();
    expect(old.supersededSlots).toBeUndefined();
    expect(current.supersedes).toBeUndefined();
  });

  it.each([
    ['My name is Alice.', 'The user is called Alicia'],
    ['The user is called Alice', 'My name is Alicia.'],
    ['My name is Alice.', 'Call me tomorrow.'],
  ])('uses an independently saved name in "%s" or "%s"', async (before, after) => {
    const name = (object: string) => [{ subject: 'user', predicate: 'isNamed', object }];
    const { old, current, factStore } = await sweepSavedPair(before, name('Alice'), after, name('Alicia'));
    expect(old.supersededSlots).toEqual(['user:isNamed']);
    expect(current.supersedes?.[0]).toMatchObject({ previousValue: 'Alice', currentValue: 'Alicia' });
    expect(factStore.getLatest('user', 'u-shared', 'user', 'isNamed')?.object).toBe('Alicia');
  });

  it.each([
    ['I live in Paris. Peanuts make me ill.', 'I moved to Oslo.'],
    ['I live in Paris.', 'I moved to Oslo.'],
  ])('keeps saved facts on both memories when "%s" changes', async (before, after) => {
    const allergy = { subject: 'user', predicate: 'allergicTo', object: 'peanuts' };
    const pet = { subject: 'user', predicate: 'ownsPet', object: 'Fido' };
    const factSlots = [{ subject: 'user', predicate: 'livesIn', object: 'Paris' }, allergy];
    const { old, current, factStore } = await sweepSavedPair(before, factSlots, after, [pet]);
    expect(old.supersededBy).toBeUndefined();
    expect(old.supersededSlots).toEqual(['user:livesIn']);
    expect(old.factSlots).toEqual(factSlots);
    expect(current.factSlots).toContainEqual(pet);
    expect(factStore.getLatest('user', 'u-shared', 'user', 'allergicTo')?.object).toBe('peanuts');
    expect(factStore.getLatest('user', 'u-shared', 'user', 'ownsPet')?.object).toBe('Fido');
  });

  it('keeps a stated fact alive that was not saved with the memory', async () => {
    const spouse = [{ subject: 'user', predicate: 'marriedTo', object: 'Grace' }];
    const { old } = await sweepSavedPair("My wife's name is Grace. I am allergic to peanuts.", spouse, 'I married Alice.', []);
    expect(old.supersededBy).toBeUndefined();
    expect(old.supersededSlots).toEqual(['user:marriedTo']);
    expect(old.factSlots).toEqual(spouse);
    expect(projectCurrentTraceContent(old)).toBe('I am allergic to peanuts');
  });

  it.each([
    ['I live in Lisbon with my daughter Ana.', 'I moved to Oslo.', 'user:livesIn', 'I live in Lisbon with my daughter Ana. [superseded slot: user:livesIn]'],
    ['I live in Boston. [My daughter is Ana]', 'I moved to Oslo.', 'user:livesIn', '[My daughter is Ana]'],
    ['I work at Google. I joined the gym.', 'I work at Microsoft.', 'user:worksAt', 'I joined the gym'],
    ['I work at Acme and my company is hiring.', 'I joined Initech.', 'user:worksAt', 'my company is hiring'],
    ['My name is Alice. Call me tomorrow.', 'My name is Alicia.', 'user:isNamed', 'Call me tomorrow'],
  ])('keeps what "%s" says beside the fact "%s" changes', async (before, after, slot, shown) => {
    const { old } = await sweepSavedPair(before, [], after, []);
    expect(old.supersededBy).toBeUndefined();
    expect(old.supersededSlots).toEqual([slot]);
    expect(projectCurrentTraceContent(old)).toBe(shown);
  });

  it('still refuses a mistaken saved name after consolidation has added a mood to the words', async () => {
    const name = (object: string) => [{ subject: 'user', predicate: 'isNamed', object }];
    const { old } = await sweepSavedPair('My name is Alice.', name('Alice'), 'Call me tomorrow [neutral]', name('tomorrow'));
    expect(old.supersededSlots).toBeUndefined();
  });

  it.each<[string, string[], string]>([
    ["My wife's name is on the lease. I married Grace. I like tea.", ['user:marriedTo'], "My wife's name is on the lease. I like tea"],
    ["My wife's name is Grace. Home is Boston. I like tea.", ['user:marriedTo', 'user:livesIn'], 'Home is Boston. I like tea [superseded slot: user:marriedTo, user:livesIn]'],
    ['I live in the Netherlands. I work at Acme. I like tea.', ['user:livesIn', 'user:worksAt'], 'I like tea'],
    ['I live in Austin, Texas. I work at Acme. My dog is called Fido.', ['user:livesIn', 'user:worksAt'], 'My dog is called Fido'],
    ['I live in Austin, Texas. I prefer Python.', ['user:prefers'], 'I live in Austin, Texas'],
    ['I live in paris. I work at Acme. I like tea.', ['user:livesIn', 'user:worksAt'], 'I like tea'],
    ['My wife is Grace. I like tea.', ['user:marriedTo'], 'I like tea'],
    ['My husband is John. I like tea.', ['user:marriedTo'], 'I like tea'],
    ['My spouse is Pat. I like tea.', ['user:marriedTo'], 'I like tea'],
    ['My spouse’s name is Pat. I like tea.', ['user:marriedTo'], 'I like tea'],
  ])('hides marked clauses of "%s" in ordinary recall', (content, supersededSlots, expected) => {
    const trace = makeRawTrace('marked', content, Date.now(), { supersededSlots });
    expect(projectCurrentTraceContent(trace)).toBe(expected);
    expect(projectCurrentTraceContent(trace, { includeSuperseded: true })).toBe(content);
  });

  it.each([
    'My name is Alice. I live in Rome.',
    'My name is Alice and I live in Rome.',
  ])('keeps the name in "%s" after a request and a move', async (content) => {
    const { manager } = await createInitializedManager();
    const now = Date.now();
    const old = await manager.encode(content, NEUTRAL_MOOD, 'neutral', { at: now - 2000 });
    await manager.encode('Call me tomorrow.', NEUTRAL_MOOD, 'neutral', { at: now - 1000 });
    await manager.encode('I moved to Lisbon.', NEUTRAL_MOOD, 'neutral', { at: now });
    await manager.flushSupersession();
    const stored = manager.getStore().getTrace(old.id)!;
    expect(stored.supersededBy).toBeUndefined();
    expect(stored.supersededSlots).toEqual(['user:livesIn']);
    expect(projectCurrentTraceContent(stored)).toBe('My name is Alice');
  });

  it('saves the facts of a memory whose words no longer state them', async () => {
    const brain = await Brain.openSqlite(createTempSqlitePath(), { brainId: 'gist-slots' });
    openBrains.push(brain);
    const { manager } = await createInitializedManager({ brain });
    const store = manager.getStore();
    const worker = new AsyncFactSupersession({ store });
    const now = Date.now();
    const tell = async (id: string, content: string, at: number) => {
      const trace = makeRawTrace(id, content, at);
      await store.store(trace);
      worker.enqueue(trace);
      await worker.flush();
    };
    await tell('old', 'I live in Boston and work at Acme.', now - 3000);
    store.getTrace('old')!.content = 'The user was at Acme, in Boston.';
    await tell('move', 'I moved to Lisbon.', now - 2000);
    await tell('job', 'I joined Google.', now - 1000);
    expect(store.getTrace('old')!.supersededSlots).toEqual(['user:livesIn', 'user:worksAt']);
  });

  it('updates a home after consolidation changed only the cached statement', async () => {
    const brain = await Brain.openSqlite(createTempSqlitePath(), { brainId: 'gist' });
    openBrains.push(brain);
    const { manager } = await createInitializedManager({ brain });
    const store = manager.getStore();
    await store.store(makeRawTrace('home', 'I live in Boston.', Date.now() - 70 * 86_400_000));
    const home = store.getTrace('home')!;
    const engine = new CognitiveMechanismsEngine({ temporalGist: { enabled: true } });
    await engine.onConsolidation([home], async () => 'I currently live in Boston.');
    expect(home.content).toBe('I currently live in Boston.');
    const move = makeRawTrace('move', 'I moved to Lisbon.', Date.now());
    await store.store(move);
    const worker = new AsyncFactSupersession({ store });
    worker.enqueue(move);
    await worker.flush();
    expect(store.getTrace('home')!.supersededBy).toBe(move.id);
  });
});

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
