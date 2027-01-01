import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPostgresAdapter, type StorageAdapter } from '@framers/sql-storage-adapter';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { IVectorStore, MetadataFilter, VectorDocument } from '../../src/core/vector-store/IVectorStore.js';
import type { IEmbeddingManager } from '../../src/cognition/rag/IEmbeddingManager.js';
import type { IVectorStoreManager } from '../../src/cognition/rag/IVectorStoreManager.js';
import { RetrievalAugmentor } from '../../src/cognition/rag/RetrievalAugmentor.js';
import { HnswlibVectorStore } from '../../src/cognition/rag/vector_stores/HnswlibVectorStore.js';
import { InMemoryVectorStore } from '../../src/cognition/rag/vector_stores/InMemoryVectorStore.js';
import { PostgresVectorStore } from '../../src/cognition/rag/vector_stores/PostgresVectorStore.js';
import { SqlVectorStore, type SqlVectorStoreConfig } from '../../src/cognition/rag/vector_stores/SqlVectorStore.js';

vi.mock('hnswlib-node', () => ({
  HierarchicalNSW: vi.fn().mockImplementation(function () {
    return { initIndex: vi.fn(), setEf: vi.fn(), addPoint: vi.fn(), markDelete: vi.fn() };
  }),
}));

const url = process.env.AGENTOS_TEST_POSTGRES_URL;
const embedding = [1, 0];
const cases: {
  name: string;
  metadata: VectorDocument['metadata'];
  filter: MetadataFilter;
  expected: boolean | RegExp;
  hnsw?: boolean;
  postgresSQL?: boolean;
}[] = [
  { name: 'one group in common', metadata: { groups: ['a', 'b'] }, filter: { groups: { $in: ['b', 'c'] } }, expected: true },
  { name: 'no group in common', metadata: { groups: ['a'] }, filter: { groups: { $in: ['b'] } }, expected: false },
  { name: 'empty inclusion', metadata: { groups: ['a'] }, filter: { groups: { $in: [] } }, expected: false },
  { name: 'empty exclusion', metadata: { groups: [] }, filter: { groups: { $nin: [] } }, expected: true },
  { name: 'excluded group', metadata: { groups: ['a', 'b'] }, filter: { groups: { $nin: ['b'] } }, expected: false },
  // Native SQL compares a plain value with the entire field as text. Its scan checks membership.
  { name: 'plain value on a list', metadata: { groups: ['a'] }, filter: { groups: 'a' }, expected: true, postgresSQL: false },
  { name: 'strict equality on a list', metadata: { groups: ['a'] }, filter: { groups: { $eq: 'a' } }, expected: false },
  { name: 'exists and equality', metadata: { tag: 'a' }, filter: { tag: { $exists: true, $eq: 'b' } }, expected: false },
  { name: 'all on a scalar', metadata: { tag: 'a' }, filter: { tag: { $all: ['a'] } }, expected: false },
  { name: 'range on a list', metadata: { tags: ['a'] }, filter: { tags: { $gt: 'z' } }, expected: false },
  { name: 'date range', metadata: { date: '2026-01-02' }, filter: { date: { $gte: '2026-01-01', $lt: '2026-01-03' } }, expected: true },
  { name: 'ten exceeds two', metadata: { rank: 10 }, filter: { rank: { $gt: 2 } }, expected: true },
  { name: 'two precedes ten', metadata: { rank: 2 }, filter: { rank: { $lte: 10 } }, expected: true },
  { name: 'absent field', metadata: {}, filter: { tag: { $exists: false } }, expected: true },
  { name: 'negated absent field', metadata: {}, filter: { tag: { $ne: 'a' } }, expected: false, hnsw: true },
  { name: 'negation without metadata', metadata: undefined, filter: { tag: { $nin: ['a'] } }, expected: false },
  { name: 'percent in text', metadata: { note: '50% off' }, filter: { note: { $contains: '50%' } }, expected: true },
  // Native SQL uses LIKE for a string field. The scan looks for a literal percent sign.
  { name: 'missing percent', metadata: { note: '50 off' }, filter: { note: { $contains: '50%' } }, expected: false, postgresSQL: true },
  { name: 'mixed case', metadata: { note: 'Invoice' }, filter: { note: { $textSearch: 'VOICE' } }, expected: true },
  { name: 'literal dot', metadata: { 'a.b': 'c' }, filter: { 'a.b': 'c' }, expected: true },
  { name: 'unknown operator', metadata: { tag: 'a' }, filter: { tag: { $bad: 'a' } } as unknown as MetadataFilter, expected: /is not a filter operator/ },
  { name: 'missing array', metadata: {}, filter: { tag: { $in: 'a' } } as unknown as MetadataFilter, expected: /needs an array/ },
  { name: 'no defined operator', metadata: {}, filter: { tag: { $eq: undefined } }, expected: /holds no condition/ },
];

for (const kind of ['memory', 'sqlite', 'sql-postgres', 'postgres', 'hnsw'] as const) {
  describe.skipIf(kind.includes('postgres') && !url)(kind, () => {
    const prefix = `mf_${randomUUID().replaceAll('-', '').slice(0, 12)}_`;
    let store: IVectorStore;
    let db: StorageAdapter | undefined;
    let dir: string | undefined;

    beforeAll(async () => {
      if (kind.includes('postgres')) {
        db = createPostgresAdapter({ connectionString: url! });
        await db.open();
      }
      if (kind === 'postgres') {
        const postgres = new PostgresVectorStore({ type: 'postgres', id: kind, adapter: db, tablePrefix: prefix });
        store = postgres;
        await postgres.initialize();
      } else if (kind === 'sqlite' || kind === 'sql-postgres') {
        const config: SqlVectorStoreConfig = {
          type: 'sql', id: kind, adapter: db, tablePrefix: prefix, enableFullTextSearch: false, hnswThreshold: Infinity,
        };
        if (kind === 'sqlite') {
          dir = await mkdtemp(join(tmpdir(), 'metadata-'));
          config.storage = { filePath: join(dir, 'docs.sqlite'), priority: ['better-sqlite3'] };
        }
        store = new SqlVectorStore();
        await store.initialize(config);
      } else {
        store = kind === 'memory' ? new InMemoryVectorStore() : new HnswlibVectorStore();
        await store.initialize({ id: kind, type: kind === 'memory' ? 'in_memory' : 'hnswlib' });
      }
      await store.createCollection!('docs', 2);
    });

    afterAll(async () => {
      await store?.shutdown();
      if (dir) await rm(dir, { recursive: true, force: true });
      if (db) {
        try {
          const tables = kind === 'postgres' ? ['docs', '_collections'] : ['documents', 'collections'];
          for (const table of tables) await db.exec(`DROP TABLE IF EXISTS "${prefix}${table}"`);
        } finally {
          await db.close();
        }
      }
    });

    it.each(cases)('$name', async ({ metadata, filter, expected, hnsw, postgresSQL }) => {
      const saved = await store.upsert('docs', [{ id: 'one', embedding, metadata }]);
      expect(saved.upsertedCount).toBe(1);
      const scan = () => store.scanByMetadata!('docs', { filter });
      const query = () => store.query('docs', embedding, { filter });
      const remove = () => store.delete('docs', undefined, { filter });
      if (expected instanceof RegExp) {
        await expect(scan()).rejects.toThrow(expected);
        if (kind !== 'hnsw') await expect(query()).rejects.toThrow(expected);
        await expect(remove()).rejects.toThrow(expected);
        return;
      }

      const matches = kind === 'hnsw' ? hnsw ?? expected : expected;
      const inSearch = kind === 'postgres' ? postgresSQL ?? matches : matches;
      expect((await scan()).documents.map((doc) => doc.id)).toEqual(matches ? ['one'] : []);
      if (kind !== 'hnsw') {
        expect((await query()).documents.map((doc) => doc.id)).toEqual(inSearch ? ['one'] : []);
      }
      expect((await remove()).deletedCount).toBe(Number(inSearch));
      expect((await store.scanByMetadata!('docs')).documents).toHaveLength(inSearch ? 0 : 1);
    });

    if (kind === 'sqlite') {
      it('retrieves the passage only for a scope with a matching group', async () => {
        await store.upsert('docs', [{
          id: 'one', embedding, textContent: 'Invoice terms', metadata: { aclGroups: ['legal'], status: 'active' },
        }]);
        const rag = new RetrievalAugmentor();
        await rag.initialize(
          { defaultQueryEmbeddingModelId: 'stub', categoryBehaviors: [] },
          {
            generateEmbeddings: async () => ({ embeddings: [embedding], modelId: 'stub', providerId: 'stub' }),
            getEmbeddingModelInfo: async () => ({ modelId: 'stub', providerId: 'stub', dimension: 2 }),
            getEmbeddingDimension: async () => 2,
          } as unknown as IEmbeddingManager,
          {
            getStoreForDataSource: async () => ({ store, collectionName: 'docs', dimension: 2 }),
            listDataSourceIds: () => ['docs'],
          } as unknown as IVectorStoreManager,
        );
        const read = async (group: string) => {
          const result = await rag.retrieveContext('invoice', { scope: { aclGroups: [group] } });
          return result.retrievedChunks.map((chunk) => chunk.id);
        };
        expect(await read('legal')).toEqual(['one']);
        expect(await read('sales')).toEqual([]);
      });
    }
  });
}
