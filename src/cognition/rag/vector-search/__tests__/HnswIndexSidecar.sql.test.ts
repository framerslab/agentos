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

/** A store opened on `adapter` whose `get` rejects once for the first statement `fails` selects. */
function failingOnce(adapter: StorageAdapter, fails: (sql: string) => boolean): { adapter: StorageAdapter; armed: () => boolean; arm: () => void } {
  let pending = false;
  const wrapped = new Proxy(adapter, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      if (key !== 'get') return value.bind(target);
      return (sql: string, params?: unknown[]) => {
        if (pending && fails(sql)) {
          pending = false;
          return Promise.reject(new Error('Fixture outage.'));
        }
        return Reflect.apply(value, target, [sql, params]);
      };
    },
  });
  return { adapter: wrapped, armed: () => pending, arm: () => { pending = true; } };
}

/** A store opened on `adapter` whose `method` rejects every statement `fails` selects between `start()` and `stop()`. */
function outageOn(adapter: StorageAdapter, method: 'get' | 'all' | 'run', fails: (sql: string) => boolean) {
  let down = false;
  const wrapped = new Proxy(adapter, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      if (key !== method) return value.bind(target);
      return (sql: string, params?: unknown[]) => (down && fails(sql)
        ? Promise.reject(new Error('Fixture outage.'))
        : Reflect.apply(value, target, [sql, params]));
    },
  });
  return { adapter: wrapped, start: () => { down = true; }, stop: () => { down = false; } };
}

/** A rewrite whose first vector read overlaps another instance's erasure reads the vectors again. */
async function rewriteAfterAnotherErasure(adapter: StorageAdapter): Promise<void> {
  const storage = new SqlHnswIndexStorage(adapter, 'brain', 'rewrite-race');
  const wrapped = new HnswSidecar({ snapshotStorage: storage, dimensions: 2 });
  await wrapped.init();
  const other = new SqlHnswIndexStorage(adapter, 'brain', 'rewrite-race');
  let reads = 0;
  const written = await wrapped.rewrite(async () => {
    reads += 1;
    if (reads > 1) return [{ id: 'kept', embedding: [0, 1] }];
    // Another facade erases `erased` and clears the snapshot after this read and before the rewrite's clear.
    await other.clear();
    return [{ id: 'erased', embedding: [1, 0] }, { id: 'kept', embedding: [0, 1] }];
  });
  expect(reads).toBe(2);
  expect(written).toEqual({ vectors: 1 });
  const { snapshot } = await storage.read();
  expect(snapshot?.labelMap).toContain('kept');
  expect(snapshot?.labelMap).not.toContain('erased');
  await wrapped.destroy();
}

it('reopens the HNSW index and label map on SQLite', async () => {
  const adapter = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3'] });
  try {
    await roundTrip(adapter);
    await exerciseStoreSnapshots(adapter);
    await rewriteAfterAnotherErasure(adapter);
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

it('drops a removed trace from the next search while a save is in progress', async () => {
  const adapter = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3'] });
  try {
    const removal = new HnswSidecar({ snapshotStorage: new SqlHnswIndexStorage(adapter, 'brain', 'removal-order'), dimensions: 2 });
    await removal.init();
    await removal.rebuildFromData([
      { id: 'near', embedding: [1, 0] },
      { id: 'middle', embedding: [0.8, 0.6] },
      { id: 'far', embedding: [0, 1] },
    ]);
    await removal.add('later', [0.6, 0.8], 4);
    removal.saveToDisk();
    removal.remove('near');
    // The graph still holds `near` until the save finishes; the search reaches past it for two live neighbours.
    expect(removal.query([1, 0], 2).map(({ id }) => id)).toEqual(['middle', 'later']);
    await (removal as unknown as { _delegate: HnswIndexSidecar })._delegate.save();
    expect(removal.query([1, 0], 4).map(({ id }) => id)).toEqual(['middle', 'later', 'far']);
    await removal.destroy();
  } finally {
    await adapter.close();
  }
});

it('clears the SQL snapshot an adapter-mode open left when a file-mode open rewrites after a delete', async () => {
  const adapter = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3'] });
  const options = {
    brainId: 'snapshot-left',
    selfImprove: false,
    leaveAdapterOpen: true,
    embed: async () => [1, 0],
    embeddings: { provider: 'fixture', dimensions: 2 },
  } as const;
  try {
    const sqlMode = await Memory.createWithAdapter(adapter, { ...options, persistHnswInAdapter: true });
    let traceId = '';
    try {
      traceId = (await sqlMode.remember('A trace the snapshot holds.', { scopeId: 'fixture' })).id;
      expect(await sqlMode.rebuildVectorIndex()).toEqual({ vectors: 1 });
    } finally {
      await sqlMode.close();
    }
    expect(await adapter.all('SELECT label_map FROM agentos_brain_hnsw WHERE label_map IS NOT NULL')).toHaveLength(1);
    const fileMode = await Memory.createWithAdapter(adapter, options);
    try {
      await fileMode.deleteTraces([traceId]);
      await fileMode.rebuildVectorIndex();
      expect(await adapter.all('SELECT index_bytes FROM agentos_brain_hnsw WHERE index_bytes IS NOT NULL')).toEqual([]);
    } finally {
      await fileMode.close();
    }
  } finally {
    await adapter.close();
  }
});

it('rebuilds a Brain snapshot whose generation could not be read when the store opened', async () => {
  const adapter = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3'] });
  const options = {
    brainId: 'generation-repair',
    selfImprove: false,
    leaveAdapterOpen: true,
    persistHnswInAdapter: true,
    embed: async () => [1, 0],
    embeddings: { provider: 'fixture', dimensions: 2 },
  } as const;
  try {
    let memory = await Memory.createWithAdapter(adapter, options);
    let traceId = '';
    try {
      traceId = (await memory.remember('A trace to index.', { scopeId: 'fixture' })).id;
      await memory.rebuildVectorIndex();
    } finally {
      await memory.close();
    }
    const [{ generation: before }] = await adapter.all<{ generation: string }>('SELECT generation FROM agentos_brain_hnsw');
    const outage = failingOnce(adapter, (sql) => sql.includes('agentos_brain_hnsw') && sql.includes('index_bytes'));
    outage.arm();
    memory = await Memory.createWithAdapter(outage.adapter, options);
    try {
      await memory.waitForScopeChanges('fixture');
      expect(outage.armed()).toBe(false);
      const rows = await adapter.all<{ generation: string; label_map: string | null }>('SELECT generation, label_map FROM agentos_brain_hnsw');
      expect(rows).toHaveLength(1);
      expect(rows[0].generation).not.toBe(before);
      expect(rows[0].label_map).toContain(traceId);
    } finally {
      await memory.close();
    }
  } finally {
    await adapter.close();
  }
});

it('removes the index files a file-mode open left when a store opened on an adapter erases with SQL snapshots', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentos-hnsw-adapter-'));
  const path = join(dir, 'brain.sqlite');
  const options = {
    brainId: 'fixture-brain',
    selfImprove: false,
    embed: async () => [1, 0],
    embeddings: { provider: 'fixture', dimensions: 2 },
  };
  const indexFiles = async (): Promise<string[]> => (await readdir(dir)).filter((name) => name.endsWith('.hnsw') || name.endsWith('.hnsw.map.json'));
  try {
    const fileMode = await Memory.createSqlite(path, { ...options, priority: ['better-sqlite3' as const] });
    let traceId = '';
    try {
      traceId = (await fileMode.remember('A fixture trace.', { scopeId: 'fixture' })).id;
      await fileMode.rebuildVectorIndex();
    } finally {
      await fileMode.close();
    }
    expect(await indexFiles()).toHaveLength(2);
    const adapter = await resolveStorageAdapter({ filePath: path, priority: ['better-sqlite3'] });
    try {
      const onAdapter = await Memory.createWithAdapter(adapter, { ...options, leaveAdapterOpen: true, persistHnswInAdapter: true });
      try {
        await onAdapter.deleteTraces([traceId]);
        expect((await onAdapter.finishErasure()).vectorIndex).toBe('rewritten');
        expect(await indexFiles()).toEqual([]);
      } finally {
        await onAdapter.close();
      }
    } finally {
      await adapter.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('keeps a RAG index with unsaved vectors when its generation cannot be read, and searches it once it can', async () => {
  const base = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3'] });
  const outage = failingOnce(base, (sql) => sql.startsWith('SELECT generation FROM agentos_rag_hnsw'));
  const rag = new SqlVectorStore();
  const config: SqlVectorStoreConfig = {
    id: 'unreadable-generation', type: 'sql', adapter: outage.adapter, persistHnswInAdapter: true, hnswThreshold: 1,
    hnswSidecarFactory: () => new HnswIndexSidecar(),
  };
  await rag.initialize(config);
  try {
    await rag.createCollection('fixture', 2);
    await rag.upsert('fixture', [{ id: 'saved', embedding: [1, 0], textContent: 'Saved' }]);
    await rag.upsert('fixture', [{ id: 'unsaved', embedding: [0, 1], textContent: 'Unsaved' }]);
    outage.arm();
    expect((await rag.query('fixture', [0, 1], { topK: 1 })).documents[0]?.id).toBe('unsaved');
    expect(outage.armed()).toBe(false);
    expect((await rag.query('fixture', [0, 1], { topK: 1 })).documents[0]).toMatchObject({ id: 'unsaved', similarityScore: 1 });
  } finally {
    await rag.shutdown();
    await base.close();
  }
});

it('keeps a RAG index whose snapshot write failed at shutdown, and saves it when shutdown runs again', async () => {
  const base = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3'] });
  const writes = outageOn(base, 'run', (sql) => sql.includes('agentos_rag_hnsw') && sql.includes('excluded.index_bytes'));
  const rag = new SqlVectorStore();
  const config: SqlVectorStoreConfig = {
    id: 'shutdown-write-outage', type: 'sql', adapter: writes.adapter, persistHnswInAdapter: true, hnswThreshold: 1,
    hnswSidecarFactory: () => new HnswIndexSidecar(),
  };
  await rag.initialize(config);
  try {
    await rag.createCollection('fixture', 2);
    // The first upsert crosses the threshold and saves; the second leaves its vector unsaved until shutdown.
    await rag.upsert('fixture', [{ id: 'saved', embedding: [1, 0], textContent: 'Saved' }]);
    await rag.upsert('fixture', [{ id: 'unsaved', embedding: [0, 1], textContent: 'Unsaved' }]);
    writes.start();
    await expect(rag.shutdown()).rejects.toThrow('the index snapshot could not be written');
    writes.stop();
    // The store kept the index: it still answers, and the next shutdown saves both vectors.
    expect((await rag.query('fixture', [0, 1], { topK: 1 })).documents[0]?.id).toBe('unsaved');
    await rag.shutdown();
    const rows = await base.all<{ label_map: string | null }>('SELECT label_map FROM agentos_rag_hnsw');
    expect(rows).toHaveLength(1);
    expect(rows[0].label_map).toContain('"saved"');
    expect(rows[0].label_map).toContain('"unsaved"');
  } finally {
    writes.stop();
    await rag.shutdown();
    await base.close();
  }
});

it('keys a RAG snapshot by its table, however the prefix is spelled', async () => {
  const adapter = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3'] });
  const config: SqlVectorStoreConfig = {
    id: 'prefix-case', type: 'sql', adapter, persistHnswInAdapter: true, hnswThreshold: 1,
    hnswSidecarFactory: () => new HnswIndexSidecar(),
  };
  try {
    const rag = new SqlVectorStore();
    await rag.initialize(config);
    try {
      await rag.createCollection('cased', 2);
      await rag.upsert('cased', [{ id: 'doc', embedding: [1, 0], textContent: 'Doc' }]);
    } finally {
      await rag.shutdown();
    }
    expect(await adapter.all('SELECT label_map FROM agentos_rag_hnsw WHERE label_map IS NOT NULL')).toHaveLength(1);
    const eraser = new SqlVectorStore();
    const eraserConfig: SqlVectorStoreConfig = { ...config, tablePrefix: 'AGENTOS_RAG_', persistHnswInAdapter: false };
    await eraser.initialize(eraserConfig);
    try {
      await eraser.deleteCollection('cased');
    } finally {
      await eraser.shutdown();
    }
    expect(await adapter.all('SELECT label_map FROM agentos_rag_hnsw WHERE label_map IS NOT NULL')).toEqual([]);

    // SQLite folds only ASCII letters, so prefixes that differ in another letter name other tables and keep their keys.
    const lower = new SqlVectorStore();
    const lowerConfig: SqlVectorStoreConfig = { ...config, id: 'prefix-lower', tablePrefix: '\u00e4_' };
    await lower.initialize(lowerConfig);
    try {
      await lower.createCollection('shared', 2);
      await lower.upsert('shared', [{ id: 'doc', embedding: [1, 0], textContent: 'Doc' }]);
    } finally {
      await lower.shutdown();
    }
    const upper = new SqlVectorStore();
    const upperConfig: SqlVectorStoreConfig = { ...config, id: 'prefix-upper', tablePrefix: '\u00c4_', persistHnswInAdapter: false };
    await upper.initialize(upperConfig);
    try {
      await upper.createCollection('shared', 2);
      await upper.deleteCollection('shared');
    } finally {
      await upper.shutdown();
    }
    expect(await adapter.all('SELECT label_map FROM agentos_rag_hnsw WHERE label_map IS NOT NULL')).toHaveLength(1);
  } finally {
    await adapter.close();
  }
});

it('runs one upsert at a time through a collection index, so a slower rebuild cannot drop a newer document', async () => {
  const adapter = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3'] });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const firstRebuild = new Promise<void>((resolve) => { started = resolve; });
  class GatedSidecar extends HnswIndexSidecar {
    private rebuilds = 0;
    override async rebuildFromData(items: Array<{ id: string; embedding: number[] }>): Promise<void> {
      this.rebuilds += 1;
      if (this.rebuilds === 1) {
        started();
        await gate;
      }
      await super.rebuildFromData(items);
    }
  }
  const rag = new SqlVectorStore();
  const config: SqlVectorStoreConfig = {
    id: 'one-at-a-time', type: 'sql', adapter, persistHnswInAdapter: true, hnswThreshold: 1,
    hnswSidecarFactory: () => new GatedSidecar(),
  };
  await rag.initialize(config);
  try {
    await rag.createCollection('fixture', 2);
    const first = rag.upsert('fixture', [{ id: 'first', embedding: [1, 0], textContent: 'First' }]);
    // The first upsert has read its rows and holds its rebuild when the second begins.
    await firstRebuild;
    const second = rag.upsert('fixture', [{ id: 'second', embedding: [0, 1], textContent: 'Second' }]);
    const waited = await Promise.race([
      second.then(() => 'second finished first'),
      new Promise<string>((resolve) => setTimeout(() => resolve('second waited'), 200)),
    ]);
    release();
    await Promise.all([first, second]);
    expect(waited).toBe('second waited');
    expect((await rag.query('fixture', [0, 1], { topK: 1 })).documents[0]?.id).toBe('second');
  } finally {
    await rag.shutdown();
    await adapter.close();
  }
});

it('publishes no sidecar from an opening that a shutdown overtook', async () => {
  const earlier = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3'] });
  const current = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3'] });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let opening!: () => void;
  const firstOpening = new Promise<void>((resolve) => { opening = resolve; });
  let opened = 0;
  class SlowSidecar extends HnswIndexSidecar {
    override async initialize(config: Parameters<HnswIndexSidecar['initialize']>[0]): Promise<void> {
      opened += 1;
      if (opened === 1) {
        opening();
        await gate;
      }
      await super.initialize(config);
    }
  }
  const config = (adapter: StorageAdapter): SqlVectorStoreConfig => ({
    id: 'lifetimes', type: 'sql', adapter, persistHnswInAdapter: true, hnswThreshold: 1,
    hnswSidecarFactory: () => new SlowSidecar(),
  });
  const rag = new SqlVectorStore();
  try {
    await rag.initialize(config(earlier));
    await rag.createCollection('fixture', 2);
    const overtaken = rag.query('fixture', [1, 0], { topK: 1 }).catch(() => undefined);
    await firstOpening;
    await rag.shutdown();
    await rag.initialize(config(current));
    await rag.createCollection('fixture', 2);
    const upserted = rag.upsert('fixture', [{ id: 'current', embedding: [1, 0], textContent: 'Current' }]);
    release();
    await Promise.all([overtaken, upserted]);
    await rag.shutdown();
    // The index built after the reinitialization is the current adapter's, and nothing reached the earlier one.
    expect(await current.all('SELECT label_map FROM agentos_rag_hnsw WHERE label_map IS NOT NULL')).toMatchObject([
      { label_map: expect.stringContaining('current') },
    ]);
    const earlierTable = await earlier.all("SELECT name FROM sqlite_master WHERE name = 'agentos_rag_hnsw'");
    const earlierSnapshots = earlierTable.length === 0
      ? []
      : await earlier.all('SELECT label_map FROM agentos_rag_hnsw WHERE label_map IS NOT NULL');
    expect(earlierSnapshots).toEqual([]);
  } finally {
    await rag.shutdown();
    await earlier.close();
    await current.close();
  }
});

it('clears an adapter-mode snapshot on a rebuild retried after a reopen', async () => {
  const adapter = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3'] });
  const options = {
    brainId: 'cleanup-retry',
    selfImprove: false,
    leaveAdapterOpen: true,
    embed: async () => [1, 0],
    embeddings: { provider: 'fixture', dimensions: 2 },
  } as const;
  try {
    const sqlMode = await Memory.createWithAdapter(adapter, { ...options, persistHnswInAdapter: true });
    let traceId = '';
    try {
      traceId = (await sqlMode.remember('A trace the snapshot holds.', { scopeId: 'fixture' })).id;
      await sqlMode.rebuildVectorIndex();
    } finally {
      await sqlMode.close();
    }
    const outage = outageOn(adapter, 'run', (sql) => sql.includes('agentos_brain_hnsw'));
    let fileMode = await Memory.createWithAdapter(outage.adapter, options);
    try {
      await fileMode.deleteTraces([traceId]);
      outage.start();
      await expect(fileMode.rebuildVectorIndex()).rejects.toThrow('Fixture outage.');
      outage.stop();
    } finally {
      await fileMode.close();
    }
    expect(await adapter.all('SELECT label_map FROM agentos_brain_hnsw WHERE label_map IS NOT NULL')).toHaveLength(1);
    // The reopened store has no delete of its own to count; its rebuild clears the snapshot all the same.
    fileMode = await Memory.createWithAdapter(adapter, options);
    try {
      await fileMode.rebuildVectorIndex();
      expect(await adapter.all('SELECT index_bytes FROM agentos_brain_hnsw WHERE index_bytes IS NOT NULL')).toEqual([]);
    } finally {
      await fileMode.close();
    }
  } finally {
    await adapter.close();
  }
});

it('keeps the index file cleanup owed while the SQLite file cannot be looked up', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentos-hnsw-lookup-'));
  const path = join(dir, 'brain.sqlite');
  const options = {
    brainId: 'fixture-brain',
    selfImprove: false,
    embed: async () => [1, 0],
    embeddings: { provider: 'fixture', dimensions: 2 },
  };
  const indexFiles = async (): Promise<string[]> => (await readdir(dir)).filter((name) => name.endsWith('.hnsw') || name.endsWith('.hnsw.map.json'));
  try {
    const fileMode = await Memory.createSqlite(path, { ...options, priority: ['better-sqlite3' as const] });
    let traceId = '';
    try {
      traceId = (await fileMode.remember('A fixture trace.', { scopeId: 'fixture' })).id;
      await fileMode.rebuildVectorIndex();
    } finally {
      await fileMode.close();
    }
    const adapter = await resolveStorageAdapter({ filePath: path, priority: ['better-sqlite3'] });
    const outage = outageOn(adapter, 'all', (sql) => sql.includes('database_list'));
    try {
      const onAdapter = await Memory.createWithAdapter(outage.adapter, { ...options, leaveAdapterOpen: true, persistHnswInAdapter: true });
      try {
        await onAdapter.deleteTraces([traceId]);
        outage.start();
        await expect(onAdapter.finishErasure()).rejects.toThrow('Fixture outage.');
        expect(await indexFiles()).toHaveLength(2);
        outage.stop();
        expect((await onAdapter.finishErasure()).vectorIndex).toBe('rewritten');
        expect(await indexFiles()).toEqual([]);
      } finally {
        await onAdapter.close();
      }
    } finally {
      await adapter.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('rewrites an index from the vectors it read alone, whatever another instance saved after its clear', async () => {
  const adapter = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3'] });
  try {
    const storage = new SqlHnswIndexStorage(adapter, 'brain', 'empty-rewrite');
    const wrapped = new HnswSidecar({ snapshotStorage: storage, dimensions: 2 });
    await wrapped.init();
    const clearFrom = storage.clearFrom.bind(storage);
    vi.spyOn(storage, 'clearFrom').mockImplementation(async (expected) => {
      const opened = await clearFrom(expected);
      // Another instance saves its own vectors under the generation this clear opened.
      if (opened !== null) {
        await storage.write(opened, {
          bytes: Buffer.from(JSON.stringify([[0, [1, 0]]])),
          labelMap: JSON.stringify({ nextLabel: 1, capacity: 1001, dimensions: 2, entries: [[0, 'other']] }),
        });
      }
      return opened;
    });
    expect(await wrapped.rewrite([])).toEqual({ vectors: 0 });
    expect(wrapped.size).toBe(0);
    expect(wrapped.query([1, 0], 1)).toEqual([]);
    await wrapped.destroy();
  } finally {
    await adapter.close();
  }
});

it('saves a Brain index once a trace is remembered after an outage that outlasted the open', async () => {
  const adapter = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3'] });
  const options = {
    brainId: 'long-outage',
    selfImprove: false,
    leaveAdapterOpen: true,
    persistHnswInAdapter: true,
    embed: async () => [1, 0],
    embeddings: { provider: 'fixture', dimensions: 2 },
  } as const;
  try {
    let memory = await Memory.createWithAdapter(adapter, options);
    let traceId = '';
    try {
      traceId = (await memory.remember('A trace to index.', { scopeId: 'fixture' })).id;
      await memory.rebuildVectorIndex();
    } finally {
      await memory.close();
    }
    const [{ generation: before }] = await adapter.all<{ generation: string }>('SELECT generation FROM agentos_brain_hnsw');
    // Both the snapshot read and the repair's generation read fail while the store opens.
    const outage = outageOn(adapter, 'get', (sql) => sql.includes('agentos_brain_hnsw'));
    outage.start();
    memory = await Memory.createWithAdapter(outage.adapter, options);
    try {
      await memory.waitForScopeChanges('fixture');
      outage.stop();
      const later = await memory.remember('A trace after the outage.', { scopeId: 'fixture' });
      const rows = await adapter.all<{ generation: string; label_map: string | null }>('SELECT generation, label_map FROM agentos_brain_hnsw');
      expect(rows).toHaveLength(1);
      expect(rows[0].generation).not.toBe(before);
      expect(rows[0].label_map).toContain(traceId);
      expect(rows[0].label_map).toContain(later.id);
    } finally {
      await memory.close();
    }
  } finally {
    await adapter.close();
  }
});

it('retries a Brain index repair whose save failed after it cleared the snapshot', async () => {
  const adapter = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3'] });
  const options = {
    brainId: 'repair-save-outage',
    selfImprove: false,
    leaveAdapterOpen: true,
    persistHnswInAdapter: true,
    embed: async () => [1, 0],
    embeddings: { provider: 'fixture', dimensions: 2 },
  } as const;
  try {
    let memory = await Memory.createWithAdapter(adapter, options);
    let first = '';
    try {
      first = (await memory.remember('A trace to index.', { scopeId: 'fixture' })).id;
      await memory.rebuildVectorIndex();
    } finally {
      await memory.close();
    }
    // The snapshot read and the repair's generation read fail while the store opens, so the repair stays owed.
    const reads = outageOn(adapter, 'get', (sql) => sql.includes('agentos_brain_hnsw'));
    // The snapshot write alone fails: the repair's clear succeeds, and the rebuilt index it made does not save.
    const saves = outageOn(reads.adapter, 'run', (sql) => sql.includes('agentos_brain_hnsw') && sql.includes('excluded.index_bytes'));
    reads.start();
    memory = await Memory.createWithAdapter(saves.adapter, options);
    try {
      await memory.waitForScopeChanges('fixture');
      reads.stop();
      saves.start();
      const second = await memory.remember('A trace while saves fail.', { scopeId: 'fixture' });
      const [cleared] = await adapter.all<{ label_map: string | null }>('SELECT label_map FROM agentos_brain_hnsw');
      expect(cleared.label_map).toBeNull();
      saves.stop();
      const third = await memory.remember('A trace once saves succeed.', { scopeId: 'fixture' });
      const rows = await adapter.all<{ label_map: string | null }>('SELECT label_map FROM agentos_brain_hnsw');
      expect(rows).toHaveLength(1);
      expect(rows[0].label_map).toContain(first);
      expect(rows[0].label_map).toContain(second.id);
      expect(rows[0].label_map).toContain(third.id);
    } finally {
      await memory.close();
    }
  } finally {
    await adapter.close();
  }
});

it('starts no upsert step that was queued before a shutdown', async () => {
  const earlier = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3'] });
  const current = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3'] });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const firstRebuild = new Promise<void>((resolve) => { started = resolve; });
  let created = 0;
  class GatedSidecar extends HnswIndexSidecar {
    private rebuilds = 0;
    constructor() {
      super();
      created += 1;
    }
    override async rebuildFromData(items: Array<{ id: string; embedding: number[] }>): Promise<void> {
      this.rebuilds += 1;
      if (created === 1 && this.rebuilds === 1) {
        started();
        await gate;
      }
      await super.rebuildFromData(items);
    }
  }
  const config = (adapter: StorageAdapter): SqlVectorStoreConfig => ({
    id: 'queued-steps', type: 'sql', adapter, persistHnswInAdapter: true, hnswThreshold: 1,
    hnswSidecarFactory: () => new GatedSidecar(),
  });
  const rag = new SqlVectorStore();
  const steps = vi.spyOn(rag as unknown as { onSidecarStep: (...args: unknown[]) => Promise<void> }, 'onSidecarStep');
  try {
    await rag.initialize(config(earlier));
    await rag.createCollection('fixture', 2);
    const first = rag.upsert('fixture', [{ id: 'first', embedding: [1, 0], textContent: 'First' }]);
    await firstRebuild;
    const queued = rag.upsert('fixture', [{ id: 'queued', embedding: [0, 1], textContent: 'Queued' }]);
    await vi.waitFor(() => expect(steps).toHaveBeenCalledTimes(2));
    await rag.shutdown();
    await rag.initialize(config(current));
    release();
    await Promise.allSettled([first, queued]);
    expect(created).toBe(1);
  } finally {
    await rag.shutdown();
    await earlier.close();
    await current.close();
  }
});

it('opens no sidecar while the store shuts down', async () => {
  const adapter = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3'] });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let closing!: () => void;
  const shutdownReached = new Promise<void>((resolve) => { closing = resolve; });
  let created = 0;
  class HeldSidecar extends HnswIndexSidecar {
    constructor() {
      super();
      created += 1;
    }
    override async shutdown(): Promise<void> {
      closing();
      await gate;
      await super.shutdown();
    }
  }
  const config: SqlVectorStoreConfig = {
    id: 'closing', type: 'sql', adapter, persistHnswInAdapter: true, hnswThreshold: 1,
    hnswSidecarFactory: () => new HeldSidecar(),
  };
  const rag = new SqlVectorStore();
  try {
    await rag.initialize(config);
    await rag.createCollection('held', 2);
    await rag.createCollection('other', 2);
    await rag.upsert('held', [{ id: 'held', embedding: [1, 0], textContent: 'Held' }]);
    expect(created).toBe(1);
    const shutdown = rag.shutdown();
    await shutdownReached;
    await rag.query('other', [1, 0], { topK: 1 }).catch(() => undefined);
    release();
    await shutdown;
    expect(created).toBe(1);
  } finally {
    await rag.shutdown();
    await adapter.close();
  }
});

it('opens no sidecar while the store closes the adapter it owns', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let reached!: () => void;
  const closeReached = new Promise<void>((resolve) => { reached = resolve; });
  let created = 0;
  const config: SqlVectorStoreConfig = {
    id: 'closing-owned', type: 'sql', storage: { filePath: ':memory:', priority: ['better-sqlite3'] },
    persistHnswInAdapter: true, hnswThreshold: 1,
    hnswSidecarFactory: () => {
      created += 1;
      return new HnswIndexSidecar();
    },
  };
  const rag = new SqlVectorStore();
  await rag.initialize(config);
  // The store opened this adapter itself; its close is held until the query below has run.
  const owned = (rag as unknown as { adapter: StorageAdapter }).adapter;
  const closeOwned = owned.close.bind(owned);
  owned.close = async () => {
    reached();
    await gate;
    await closeOwned();
  };
  try {
    await rag.createCollection('held', 2);
    await rag.createCollection('other', 2);
    await rag.upsert('held', [{ id: 'held', embedding: [1, 0], textContent: 'Held' }]);
    expect(created).toBe(1);
    const shutdown = rag.shutdown();
    await closeReached;
    await rag.query('other', [1, 0], { topK: 1 }).catch(() => undefined);
    release();
    await shutdown;
    expect(created).toBe(1);
  } finally {
    release();
    await rag.shutdown();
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
    await rewriteAfterAnotherErasure(adapter);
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
