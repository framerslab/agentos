/**
 * @file MemoryStore.delete-commit.postgres.test.ts
 * On a PostgreSQL store a person's deletion runs in one transaction, and until it commits every other connection reads
 * the deleted rows as live. A recall that reads them in that time, on the store the deletion runs on or on a store
 * opened meanwhile, leaves the deleted memory out of the store's cache and its vector index, whether the database's
 * answer reaches it before the commit or after it. A deletion that rolls back leaves the memory recallable.
 *
 * Runs where `AGENTOS_TEST_POSTGRES_URL` is set, as CI sets it, in a schema of its own.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createPostgresAdapter, type StorageAdapter, type StorageParameters } from '@framers/sql-storage-adapter';
import { InMemoryVectorStore } from '../../../../rag/vector_stores/InMemoryVectorStore.js';
import type { MemoryTrace } from '../../../core/types.js';
import { KnowledgeGraph } from '../../graph/knowledge/KnowledgeGraph.js';
import { withBarrier } from '../barrierSpan.js';
import { Brain } from '../Brain.js';
import { MemoryStore } from '../MemoryStore.js';

const POSTGRES_URL = process.env.AGENTOS_TEST_POSTGRES_URL;
const RUN = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const SCHEMA = `delete_commit_${RUN}`;
const WORDS = 'My canary is named LARK-7.';
const VECTOR = [1, 0, 0, 0];

/** Every text gets one vector, so what a store finds depends on what it holds alone. */
const embedder = {
  generateEmbeddings: async ({ texts }: { texts: string | string[] }) => ({
    embeddings: [texts].flat().map(() => [...VECTOR]),
    modelId: 'fixed',
    providerId: 'test',
    usage: { totalTokens: 0 },
  }),
  getEmbeddingDimension: async () => VECTOR.length,
};

interface Opened {
  brain: Brain;
  store: MemoryStore;
  vectors: InMemoryVectorStore;
}

let adapter: StorageAdapter;
let cases = 0;
const stores: MemoryStore[] = [];

async function openStore(brain: Brain): Promise<Opened> {
  const vectors = new InMemoryVectorStore();
  await vectors.initialize({
    id: `delete-commit-${stores.length}`,
    type: 'in_memory',
    defaultEmbeddingDimension: VECTOR.length,
    similarityMetric: 'cosine',
  } as never);
  const knowledgeGraph = new KnowledgeGraph();
  await knowledgeGraph.initialize();
  const store = new MemoryStore({
    vectorStore: vectors,
    embeddingManager: embedder as never,
    knowledgeGraph,
    collectionPrefix: 'cogmem',
  });
  store.setBrain(brain);
  stores.push(store);
  return { brain, store, vectors };
}

function traceOf(id: string, scopeId: string, content: string): MemoryTrace {
  const now = Date.now();
  return {
    id,
    type: 'episodic',
    scope: 'user',
    scopeId,
    content,
    entities: [],
    tags: [],
    provenance: { sourceType: 'user_statement', sourceTimestamp: now, confidence: 1, verificationCount: 0 },
    emotionalContext: { valence: 0, arousal: 0, dominance: 0, intensity: 0, gmiMood: '' },
    encodingStrength: 0.5,
    stability: 0.5,
    retrievalCount: 0,
    lastAccessedAt: now,
    accessCount: 0,
    reinforcementInterval: 0,
    associatedTraceIds: [],
    createdAt: now,
    updatedAt: now,
    isActive: true,
  } as MemoryTrace;
}

/** A store holding one memory of Alice's, which each case deletes, and one of Bob's. */
async function filed(): Promise<Opened & { hers: string }> {
  cases += 1;
  const opened = await openStore(await Brain.openWithAdapter(adapter, { brainId: `delete-commit-${RUN}-${cases}` }));
  const hers = `hers-${RUN}-${cases}`;
  await opened.store.store(traceOf(hers, 'alice', WORDS));
  await opened.store.store(traceOf(`his-${RUN}-${cases}`, 'bob', 'My finch is named WREN-2.'));
  expect((await opened.store.getByScope('user', 'alice')).map((trace) => trace.id)).toEqual([hers]);
  return { ...opened, hers };
}

/** What a store still holds of Alice's memory: its words in the cache, and its document in the vector index. */
async function heldOfHers({ store, vectors }: Opened): Promise<{ words: string[]; indexed: string[] }> {
  const found = await vectors.query('cogmem_user_alice', VECTOR, { topK: 10 }).catch(() => ({ documents: [] }));
  return {
    words: store.listTraces().filter((trace) => trace.content.includes('LARK-7')).map((trace) => trace.id),
    indexed: found.documents.map((document) => document.id),
  };
}

function gate(): { opened: Promise<void>; open: () => void } {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

/** Fails the case, and so ends the deletion's transaction, when what it waits for never comes. */
async function within(waited: Promise<void>, what: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not happen in 5 s`)), 5_000);
  });
  try {
    await Promise.race([waited, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Who reads Alice's row while its deletion is open, and which of their queries returns it. */
const READERS: Array<{
  name: string;
  read: (opened: Opened) => Promise<Opened>;
  readsHerRow: (sql: string, params: readonly unknown[], hers: string) => boolean;
}> = [
  {
    name: "a recall of another user's memories on the same store",
    read: async (opened) => {
      await opened.store.getByScope('user', 'bob');
      return opened;
    },
    // Her row, read alone, to see whether it was revived.
    readsHerRow: (_sql, params, hers) => params.length === 2 && params[1] === hers,
  },
  {
    name: 'a store opened meanwhile',
    read: async ({ brain }) => {
      const late = await openStore(brain);
      await late.store.getByScope('user', 'alice');
      return late;
    },
    // Its first load of every live row.
    readsHerRow: (sql) => sql.includes('deleted = 0') && sql.includes('LIMIT'),
  },
];

describe.runIf(POSTGRES_URL)('a memory whose deletion has not committed, read on another connection', () => {
  beforeAll(async () => {
    adapter = createPostgresAdapter({ connectionString: POSTGRES_URL!, segment: SCHEMA, max: 6, typeParsers: { int8: 'number' as const } });
    await adapter.open();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    while (stores.length > 0) stores.pop()!.dispose();
  });

  afterAll(async () => {
    await adapter.close();
    const admin = createPostgresAdapter({ connectionString: POSTGRES_URL! });
    await admin.open();
    try {
      await admin.exec(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    } finally {
      await admin.close();
    }
  });

  for (const { name, read, readsHerRow } of READERS) {
    it.each([
      ['before', false],
      ['after', true],
    ] as const)(`stays deleted for ${name}, answered %s the commit`, async (_when, late) => {
      const opened = await filed();
      const { brain, store, hers } = opened;
      const start = gate();
      const answered = gate();
      const deliver = gate();
      let started = false;
      let answer: Array<{ id?: unknown }> = [];
      const all = brain.all.bind(brain) as (sql: string, params?: StorageParameters) => Promise<Array<{ id?: unknown }>>;
      vi.spyOn(brain, 'all').mockImplementation((async (sql: string, params?: StorageParameters) => {
        const rows = await all(sql, params);
        if (started && answer.length === 0 && readsHerRow(sql, (params ?? []) as readonly unknown[], hers)) {
          answer = rows;
          answered.open();
          await deliver.opened;
        }
        return rows;
      }) as never);
      // Chained here, outside the deletion's transaction, so its reads go to a connection of their own.
      const reading = start.opened.then(() => read(opened));

      await withBarrier(brain.adapter, 'exclusive', async () => {
        expect(await store.deleteTraces([hers])).toBe(1);
        started = true;
        start.open();
        await within(answered.opened, "the other connection's read of her row");
        if (late) return;
        deliver.open();
        await Promise.race([reading, new Promise((resolve) => setTimeout(resolve, 2_000))]);
      });
      deliver.open();
      const reader = await reading;

      // The reader's connection did see her row as live, or the case proves nothing.
      expect(answer.map((row) => row.id)).toContain(hers);
      expect(await heldOfHers(opened)).toEqual({ words: [], indexed: [] });
      expect(await heldOfHers(reader)).toEqual({ words: [], indexed: [] });
      expect(await store.getByScope('user', 'alice')).toEqual([]);
    });
  }

  it('is recalled again once its deletion has rolled back', async () => {
    const { brain, store, hers } = await filed();

    await expect(
      withBarrier(brain.adapter, 'exclusive', async () => {
        await store.deleteTraces([hers]);
        throw new Error('the deletion stopped');
      }),
    ).rejects.toThrow('the deletion stopped');

    expect((await store.getByScope('user', 'alice')).map((trace) => trace.content)).toEqual([WORDS]);
  });
});
