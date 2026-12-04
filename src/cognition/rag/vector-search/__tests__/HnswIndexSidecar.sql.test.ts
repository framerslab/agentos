import { randomUUID } from 'node:crypto';
import { createPostgresAdapter, resolveStorageAdapter, type StorageAdapter } from '@framers/sql-storage-adapter';
import { expect, it, vi } from 'vitest';
import { readFile, writeFile } from 'node:fs/promises';
import { HnswIndexSidecar } from '../HnswIndexSidecar.js';
import { SqlHnswIndexStorage } from '../SqlHnswIndexStorage.js';
import { Memory } from '../../../memory/io/facade/Memory.js';
import { SqlVectorStore, type SqlVectorStoreConfig } from '../../vector_stores/SqlVectorStore.js';

vi.mock('hnswlib-node', () => ({
  HierarchicalNSW: class {
    private labels: number[] = [];
    initIndex(): void {}
    setEf(): void {}
    addPoint(_vector: number[], label: number): void { this.labels.push(label); }
    markDelete(label: number): void { this.labels = this.labels.filter((held) => held !== label); }
    async writeIndex(file: string): Promise<void> { await writeFile(file, JSON.stringify(this.labels)); }
    async readIndex(file: string): Promise<void> { this.labels = JSON.parse(await readFile(file, 'utf8')); }
    searchKnn(): { neighbors: number[]; distances: number[] } {
      return { neighbors: this.labels.slice(0, 1), distances: [0] };
    }
  },
}));

const url = process.env.AGENTOS_TEST_POSTGRES_URL;

async function roundTrip(adapter: StorageAdapter): Promise<void> {
  const storage = new SqlHnswIndexStorage(adapter, 'rag', 'collection');
  const config = {
    snapshotStorage: storage,
    dimensions: 2,
    metric: 'cosine' as const,
    activationThreshold: 1,
  };
  const first = new HnswIndexSidecar();
  await first.initialize(config);
  await first.rebuildFromData([{ id: 'trace-1', embedding: [1, 0] }]);
  await first.shutdown();

  expect((await storage.read()).snapshot).toMatchObject({ labelMap: expect.stringContaining('trace-1') });
  const mismatched = new HnswIndexSidecar();
  await mismatched.initialize({ ...config, dimensions: 3 });
  expect(mismatched.isActive()).toBe(false);
  await mismatched.shutdown();

  const reopened = new HnswIndexSidecar();
  await reopened.initialize({ ...config, snapshotStorage: new SqlHnswIndexStorage(adapter, 'rag', 'collection') });
  expect(reopened.isActive()).toBe(true);
  expect(await reopened.search([1, 0], 1)).toMatchObject([{ id: 'trace-1' }]);
  await reopened.shutdown();
  await storage.clear();
}

async function exerciseStoreSnapshots(adapter: StorageAdapter): Promise<void> {
  const memoryOptions = {
    brainId: 'fixture-brain',
    selfImprove: false,
    leaveAdapterOpen: true,
    persistHnswInAdapter: true,
    embed: async () => [1, 0],
    embeddings: { provider: 'fixture', dimensions: 2 },
  } as const;
  const memory = await Memory.createWithAdapter(adapter, memoryOptions);
  try {
    const trace = await memory.remember('A fixture trace.', { scopeId: 'fixture' });
    expect(await memory.rebuildVectorIndex()).toEqual({ vectors: 1 });
    expect(await adapter.all('SELECT label_map FROM agentos_brain_hnsw')).toMatchObject([
      { label_map: expect.stringContaining(trace.id) },
    ]);
    await memory.deleteTraces([trace.id]);
    await memory.finishErasure();
    expect(await adapter.all('SELECT index_bytes, label_map FROM agentos_brain_hnsw')).toEqual([{ index_bytes: null, label_map: null }]);

    const later = await memory.remember('Another fixture trace.', { scopeId: 'fixture' });
    await memory.rebuildVectorIndex();
    const eraser = await Memory.createWithAdapter(adapter, { ...memoryOptions, persistHnswInAdapter: false });
    try {
      await eraser.deleteTraces([later.id]);
      await eraser.finishErasure();
      expect(await adapter.all('SELECT index_bytes, label_map FROM agentos_brain_hnsw')).toEqual([{ index_bytes: null, label_map: null }]);
    } finally {
      await eraser.close();
    }
  } finally {
    await memory.close();
  }

  const config: SqlVectorStoreConfig = {
    id: 'fixture-rag', type: 'sql', adapter, persistHnswInAdapter: true, hnswThreshold: 1,
  };
  const rag = new SqlVectorStore();
  await rag.initialize(config);
  try {
    await rag.createCollection('fixture', 2);
    await rag.upsert('fixture', [{ id: 'doc-fixture', embedding: [1, 0], textContent: 'Fixture' }]);
    expect(await adapter.all('SELECT label_map FROM agentos_rag_hnsw')).toMatchObject([
      { label_map: expect.stringContaining('doc-fixture') },
    ]);
  } finally {
    await rag.shutdown();
  }
  const reopened = new SqlVectorStore();
  await reopened.initialize(config);
  try {
    expect((await reopened.query('fixture', [1, 0], { topK: 1 })).documents[0]?.id).toBe('doc-fixture');
    const eraser = new SqlVectorStore();
    await eraser.initialize({ ...config, persistHnswInAdapter: false });
    try {
      await eraser.deleteCollection('fixture');
    } finally {
      await eraser.shutdown();
    }
    expect(await adapter.all('SELECT index_bytes FROM agentos_rag_hnsw WHERE label_map IS NOT NULL')).toEqual([]);
  } finally {
    await reopened.shutdown();
  }
}

it('reopens the HNSW index and label map on SQLite', async () => {
  const adapter = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3'] });
  try {
    await roundTrip(adapter);
    await exerciseStoreSnapshots(adapter);
  } finally {
    await adapter.close();
  }
});

it.skipIf(!url)('reopens the HNSW index and label map on Postgres', async () => {
  const segment = `agentos_hnsw_${randomUUID().replaceAll('-', '')}`;
  const adapter = createPostgresAdapter({ connectionString: url!, segment });
  const admin = createPostgresAdapter({ connectionString: url! });
  await adapter.open();
  try {
    await roundTrip(adapter);
    await exerciseStoreSnapshots(adapter);
  } finally {
    await adapter.close();
    await admin.open();
    try {
      await admin.exec(`DROP SCHEMA IF EXISTS "${segment}" CASCADE`);
    } finally {
      await admin.close();
    }
  }
});
