import { randomUUID } from 'node:crypto';
import { createPostgresAdapter, resolveStorageAdapter, type StorageAdapter } from '@framers/sql-storage-adapter';
import { expect, it, vi } from 'vitest';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HnswIndexSidecar } from '../HnswIndexSidecar.js';
import { SqlHnswIndexStorage } from '../SqlHnswIndexStorage.js';
import { Memory } from '../../../memory/io/facade/Memory.js';
import { HnswSidecar } from '../../../memory/retrieval/store/HnswSidecar.js';
import { SqlVectorStore, type SqlVectorStoreConfig } from '../../vector_stores/SqlVectorStore.js';

vi.mock('hnswlib-node', () => ({
  HierarchicalNSW: class {
    private points = new Map<number, number[]>();
    initIndex(): void {}
    setEf(): void {}
    addPoint(vector: number[], label: number): void { this.points.set(label, vector); }
    markDelete(label: number): void { this.points.delete(label); }
    async writeIndex(file: string): Promise<void> { await writeFile(file, JSON.stringify([...this.points])); }
    async readIndex(file: string): Promise<void> { this.points = new Map(JSON.parse(await readFile(file, 'utf8'))); }
    searchKnn(query: number[], limit: number): { neighbors: number[]; distances: number[] } {
      const ranked = [...this.points].map(([label, vector]) => ({
        label,
        distance: 1 - vector.reduce((sum, value, i) => sum + value * query[i], 0),
      })).sort((a, b) => a.distance - b.distance).slice(0, limit);
      return { neighbors: ranked.map(({ label }) => label), distances: ranked.map(({ distance }) => distance) };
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
  await reopened.add('trace-2', [0, 1]);
  await storage.clear();
  await reopened.save();
  expect(reopened.hasUnsavedChanges()).toBe(true);
  expect((await storage.read()).snapshot).toBeNull();
  await reopened.shutdown();

  const wrappedStorage = new SqlHnswIndexStorage(adapter, 'brain', 'wrapped');
  const wrapped = new HnswSidecar({ snapshotStorage: wrappedStorage, dimensions: 2 });
  await wrapped.init();
  await wrapped.rebuildFromData([{ id: 'gone', embedding: [1, 0] }]);
  await wrapped.add('unsaved', [0, 1], 2);
  const writes = vi.spyOn(wrappedStorage, 'write');
  await wrapped.rewrite([]);
  expect(writes).not.toHaveBeenCalled();
  await wrapped.rebuildFromData([{ id: 'gone-again', embedding: [1, 0] }]);
  await wrapped.add('unsaved-again', [0, 1], 2);
  writes.mockClear();
  await wrapped.destroy();
  expect(writes).not.toHaveBeenCalled();
  expect(wrapped.isActive).toBe(false);
  expect((await wrappedStorage.read()).snapshot).toBeNull();
  writes.mockRestore();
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
  let memory = await Memory.createWithAdapter(adapter, memoryOptions);
  try {
    const trace = await memory.remember('A fixture trace.', { scopeId: 'fixture' });
    expect(await memory.rebuildVectorIndex()).toEqual({ vectors: 1 });
    expect(await adapter.all('SELECT label_map FROM agentos_brain_hnsw WHERE label_map IS NOT NULL')).toMatchObject([
      { label_map: expect.stringContaining(trace.id) },
    ]);
    await memory.close();
    await adapter.run('UPDATE agentos_brain_hnsw SET index_bytes = ? WHERE label_map IS NOT NULL', [Uint8Array.of(255)]);
    memory = await Memory.createWithAdapter(adapter, memoryOptions);
    await memory.waitForScopeChanges('fixture');
    const repaired = await adapter.all<{ index_bytes: Uint8Array }>('SELECT index_bytes FROM agentos_brain_hnsw WHERE label_map IS NOT NULL');
    expect(repaired).toHaveLength(1);
    expect(JSON.parse(Buffer.from(repaired[0].index_bytes).toString('utf8'))).toEqual([[0, [1, 0]]]);
    await memory.deleteTraces([trace.id]);
    await memory.finishErasure();
    expect(await adapter.all('SELECT index_bytes FROM agentos_brain_hnsw WHERE index_bytes IS NOT NULL')).toEqual([]);

    const later = await memory.remember('Another fixture trace.', { scopeId: 'fixture' });
    await memory.rebuildVectorIndex();
    const eraser = await Memory.createWithAdapter(adapter, { ...memoryOptions, persistHnswInAdapter: false });
    try {
      await eraser.deleteTraces([later.id]);
      await eraser.finishErasure();
      expect(await adapter.all('SELECT index_bytes FROM agentos_brain_hnsw WHERE index_bytes IS NOT NULL')).toEqual([]);
    } finally {
      await eraser.close();
    }
  } finally {
    await memory.close();
  }

  const sidecarFactory = vi.fn(() => new HnswIndexSidecar());
  const config: SqlVectorStoreConfig = {
    id: 'fixture-rag', type: 'sql', adapter, persistHnswInAdapter: true, hnswThreshold: 1,
    hnswSidecarFactory: sidecarFactory,
  };
  const rag = new SqlVectorStore();
  await rag.initialize(config);
  try {
    await rag.createCollection('fixture', 2);
    await Promise.all([
      rag.upsert('fixture', [{ id: 'doc-fixture', embedding: [1, 0], textContent: 'Fixture' }]),
      rag.upsert('fixture', [{ id: 'doc-other', embedding: [0, 1], textContent: 'Other' }]),
    ]);
    expect(sidecarFactory).toHaveBeenCalledTimes(1);
  } finally {
    await rag.shutdown();
  }
  const snapshots = await adapter.all<{ label_map: string }>('SELECT label_map FROM agentos_rag_hnsw WHERE label_map IS NOT NULL');
  expect(snapshots).toHaveLength(1);
  expect(snapshots[0].label_map).toContain('doc-fixture');
  expect(snapshots[0].label_map).toContain('doc-other');
  const reopened = new SqlVectorStore();
  await reopened.initialize(config);
  try {
    expect((await reopened.query('fixture', [1, 0], { topK: 1 })).documents[0]?.id).toBe('doc-fixture');
    const eraser = new SqlVectorStore();
    const eraserConfig: SqlVectorStoreConfig = { ...config, persistHnswInAdapter: false };
    await eraser.initialize(eraserConfig);
    try {
      await eraser.deleteCollection('fixture');
    } finally {
      await eraser.shutdown();
    }
    expect(await adapter.all('SELECT index_bytes FROM agentos_rag_hnsw WHERE label_map IS NOT NULL')).toEqual([]);
    const replacement = new SqlVectorStore();
    await replacement.initialize(config);
    try {
      await replacement.createCollection('fixture', 2);
      await replacement.upsert('fixture', [{ id: 'doc-fixture', embedding: [0, 1], textContent: 'Replacement' }]);
      expect((await reopened.query('fixture', [1, 0], { topK: 1 })).documents[0]).toMatchObject({
        id: 'doc-fixture',
        similarityScore: 0,
      });
    } finally {
      await replacement.shutdown();
    }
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

it('removes the index files an earlier file-mode open left when SQL snapshots erase on the same SQLite file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentos-hnsw-modes-'));
  const path = join(dir, 'brain.sqlite');
  const options = {
    brainId: 'fixture-brain',
    selfImprove: false,
    priority: ['better-sqlite3' as const],
    embed: async () => [1, 0],
    embeddings: { provider: 'fixture', dimensions: 2 },
  };
  const indexFiles = async (): Promise<string[]> => (await readdir(dir)).filter((name) => name.endsWith('.hnsw') || name.endsWith('.hnsw.map.json')).sort();
  /** Remembers one trace in file mode and writes this Brain's index files for it. */
  const fileModeTrace = async (text: string): Promise<string> => {
    const memory = await Memory.createSqlite(path, options);
    try {
      const trace = await memory.remember(text, { scopeId: 'fixture' });
      await memory.rebuildVectorIndex();
      return trace.id;
    } finally {
      await memory.close();
    }
  };
  try {
    const first = await fileModeTrace('A fixture trace.');
    expect(await indexFiles()).toHaveLength(2);
    let memory = await Memory.createSqlite(path, { ...options, persistHnswInAdapter: true });
    try {
      await memory.deleteTraces([first]);
      expect((await memory.finishErasure()).vectorIndex).toBe('rewritten');
      expect(await indexFiles()).toEqual([]);
    } finally {
      await memory.close();
    }

    // a person's deletion rewrites the index without finishErasure
    const second = await fileModeTrace('Another fixture trace.');
    expect(await indexFiles()).toHaveLength(2);
    memory = await Memory.createSqlite(path, { ...options, persistHnswInAdapter: true });
    try {
      await memory.deleteTraces([second]);
      await memory.rebuildVectorIndex();
      expect(await indexFiles()).toEqual([]);
    } finally {
      await memory.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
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
