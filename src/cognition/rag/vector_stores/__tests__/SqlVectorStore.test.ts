import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createPostgresAdapter, createStorageFeatures, type StorageAdapter } from '@framers/sql-storage-adapter';

type SidecarItem = { id: string; embedding: number[] };

class MockHnswIndexSidecar {
  public ids: string[] = [];
  public available = true;

  initialize = vi.fn(async () => {});
  isAvailable = vi.fn(() => this.available);
  isActive = vi.fn(() => this.ids.length > 0);
  rebuildFromData = vi.fn(async (items: SidecarItem[]) => {
    this.ids = items.map(item => item.id);
  });
  upsertBatch = vi.fn(async (items: SidecarItem[]) => {
    for (const item of items) {
      if (!this.ids.includes(item.id)) {
        this.ids.push(item.id);
      }
    }
  });
  removeBatch = vi.fn(async (ids: string[]) => {
    this.ids = this.ids.filter(id => !ids.includes(id));
  });
  search = vi.fn(async () => this.ids.map(id => ({ id, score: 0.9 })));
  shutdown = vi.fn(async () => {});
}

import { SqlVectorStore, type SqlVectorStoreConfig } from '../SqlVectorStore';

const postgresUrl = process.env.AGENTOS_TEST_POSTGRES_URL;

describe('SqlVectorStore HNSW integration', () => {
  let store: SqlVectorStore;

  beforeEach(() => {
    vi.clearAllMocks();
    store = new SqlVectorStore();
  });

  afterEach(async () => {
    await store.shutdown();
  });

  it('uses database search without opening a disk sidecar for an in-memory store', async () => {
    const factory = vi.fn(() => new MockHnswIndexSidecar());

    const config: SqlVectorStoreConfig = {
      id: 'memory-test',
      type: 'sql',
      hnswThreshold: 1,
      hnswSidecarFactory: factory as unknown as SqlVectorStoreConfig['hnswSidecarFactory'],
    };
    await store.initialize(config);
    await store.createCollection('in-memory', 2);
    await store.upsert('in-memory', [{ id: 'doc', embedding: [1, 0], textContent: 'fixture' }]);

    expect((await store.query('in-memory', [1, 0], { topK: 1 })).documents[0]?.id).toBe('doc');
    expect(factory).not.toHaveBeenCalled();
  });

  it.skipIf(!postgresUrl).each(['fresh schema', 'legacy integer timestamps'] as const)('uses database search on PostgreSQL with %s', async (schema) => {
    const segment = `rag_sidecar_${randomUUID().replaceAll('-', '')}`;
    const adapter = createPostgresAdapter({ connectionString: postgresUrl!, segment });
    const admin = createPostgresAdapter({ connectionString: postgresUrl! });
    const factory = vi.fn(() => new MockHnswIndexSidecar());
    const config: SqlVectorStoreConfig = {
      id: 'postgres-test',
      type: 'sql',
      adapter,
      hnswThreshold: 1,
      hnswSidecarFactory: factory as unknown as SqlVectorStoreConfig['hnswSidecarFactory'],
    };
    await adapter.open();
    try {
      await store.initialize(config);
      if (schema === 'legacy integer timestamps') {
        await store.shutdown();
        for (const table of ['agentos_rag_collections', 'agentos_rag_documents']) {
          await adapter.exec(`ALTER TABLE ${table} ALTER COLUMN created_at TYPE INTEGER, ALTER COLUMN updated_at TYPE INTEGER`);
        }
        await adapter.run('INSERT INTO agentos_rag_collections (name, dimension, created_at, updated_at) VALUES (?, ?, ?, ?)', [
          'legacy', 2, 10, 11,
        ]);
        await store.initialize(config);
        expect(await store.getStats('legacy')).toMatchObject({ createdAt: 10, updatedAt: 11 });
      }
      await store.createCollection('without-file', 2);
      await store.upsert('without-file', [{ id: 'doc', embedding: [1, 0], textContent: 'fixture' }]);

      expect((await store.query('without-file', [1, 0], { topK: 1 })).documents[0]?.id).toBe('doc');
      expect((await store.getStats('without-file')).updatedAt).toBeGreaterThan(2_147_483_647);
      expect(factory).not.toHaveBeenCalled();
    } finally {
      await store.shutdown();
      await adapter.close();
      await admin.open();
      try {
        await admin.exec(`DROP SCHEMA IF EXISTS "${segment}" CASCADE`);
      } finally {
        await admin.close();
      }
    }
  });

  it('keeps separate HNSW sidecars per collection', async () => {
    const alphaSidecar = new MockHnswIndexSidecar();
    const betaSidecar = new MockHnswIndexSidecar();
    const hnswSidecarFactory = vi.fn()
      .mockImplementationOnce(() => alphaSidecar)
      .mockImplementationOnce(() => betaSidecar);

    const config: SqlVectorStoreConfig = {
      id: 'sql-vector-store-test',
      type: 'sql',
      hnswIndexPath: 'test-vectors',
      hnswThreshold: 1,
      hnswSidecarFactory: hnswSidecarFactory as unknown as SqlVectorStoreConfig['hnswSidecarFactory'],
    };

    await store.initialize(config);

    await store.createCollection('alpha', 2, { overwriteIfExists: true });
    await store.createCollection('beta', 2, { overwriteIfExists: true });

    await store.upsert('alpha', [
      { id: 'alpha-1', embedding: [1, 0], textContent: 'alpha document' },
    ]);
    await store.upsert('beta', [
      { id: 'beta-1', embedding: [0, 1], textContent: 'beta document' },
    ]);

    const alphaResult = await store.query('alpha', [1, 0], {
      topK: 1,
      includeTextContent: true,
    });
    const betaResult = await store.query('beta', [0, 1], {
      topK: 1,
      includeTextContent: true,
    });

    expect(hnswSidecarFactory).toHaveBeenCalledTimes(2);
    expect(alphaSidecar.initialize).toHaveBeenCalledWith(expect.objectContaining({
      indexPath: expect.stringMatching(/alpha\.hnsw$/),
      dimensions: 2,
      metric: 'cosine',
    }));
    expect(betaSidecar.initialize).toHaveBeenCalledWith(expect.objectContaining({
      indexPath: expect.stringMatching(/beta\.hnsw$/),
      dimensions: 2,
      metric: 'cosine',
    }));
    expect(alphaResult.documents[0]?.id).toBe('alpha-1');
    expect(alphaResult.documents[0]?.textContent).toBe('alpha document');
    expect(betaResult.documents[0]?.id).toBe('beta-1');
    expect(betaResult.documents[0]?.textContent).toBe('beta document');
  });

  it('shuts down every sidecar and keeps the one whose shutdown rejected for a retry', async () => {
    const alphaSidecar = new MockHnswIndexSidecar();
    const betaSidecar = new MockHnswIndexSidecar();
    const saveFailure = new Error('alpha snapshot write failed');
    alphaSidecar.shutdown.mockRejectedValueOnce(saveFailure);
    const hnswSidecarFactory = vi.fn()
      .mockImplementationOnce(() => alphaSidecar)
      .mockImplementationOnce(() => betaSidecar);

    const config: SqlVectorStoreConfig = {
      id: 'sql-vector-store-shutdown-test',
      type: 'sql',
      hnswIndexPath: 'test-vectors',
      hnswThreshold: 1,
      hnswSidecarFactory: hnswSidecarFactory as unknown as SqlVectorStoreConfig['hnswSidecarFactory'],
    };
    await store.initialize(config);
    await store.createCollection('alpha', 2, { overwriteIfExists: true });
    await store.createCollection('beta', 2, { overwriteIfExists: true });
    await store.upsert('alpha', [{ id: 'alpha-1', embedding: [1, 0], textContent: 'alpha document' }]);
    await store.upsert('beta', [{ id: 'beta-1', embedding: [0, 1], textContent: 'beta document' }]);

    // alpha's shutdown rejects first; beta, after it in the map, still shuts down.
    await expect(store.shutdown()).rejects.toBe(saveFailure);
    expect(alphaSidecar.shutdown).toHaveBeenCalledTimes(1);
    expect(betaSidecar.shutdown).toHaveBeenCalledTimes(1);

    // The store stays initialized with alpha's sidecar, so the retry shuts down alpha alone.
    await expect(store.getStats('alpha')).resolves.toMatchObject({ documentCount: 1 });
    await store.shutdown();
    expect(alphaSidecar.shutdown).toHaveBeenCalledTimes(2);
    expect(betaSidecar.shutdown).toHaveBeenCalledTimes(1);
    await expect(store.getStats('alpha')).rejects.toThrow();
  });

  it('refreshes the active sidecar on document updates and deletes', async () => {
    const gammaSidecar = new MockHnswIndexSidecar();
    const hnswSidecarFactory = vi.fn(() => gammaSidecar);

    const config: SqlVectorStoreConfig = {
      id: 'sql-vector-store-test',
      type: 'sql',
      hnswIndexPath: 'test-vectors',
      hnswThreshold: 1,
      hnswSidecarFactory: hnswSidecarFactory as unknown as SqlVectorStoreConfig['hnswSidecarFactory'],
    };

    await store.initialize(config);

    await store.createCollection('gamma', 2, { overwriteIfExists: true });
    await store.upsert('gamma', [
      { id: 'gamma-1', embedding: [1, 0], textContent: 'original document' },
    ]);

    expect(hnswSidecarFactory).toHaveBeenCalledTimes(1);
    expect(gammaSidecar.rebuildFromData).toHaveBeenCalledTimes(1);

    await store.upsert('gamma', [
      { id: 'gamma-1', embedding: [0, 1], textContent: 'updated document' },
    ]);

    expect(gammaSidecar.upsertBatch).toHaveBeenCalledWith([
      { id: 'gamma-1', embedding: [0, 1] },
    ]);

    await store.delete('gamma', ['gamma-1']);

    expect(gammaSidecar.removeBatch).toHaveBeenCalledWith(['gamma-1']);
  });

  it('keeps a replacement in SQL and the sidecar during a batched filtered delete', async () => {
    const sidecar = new MockHnswIndexSidecar();
    const config: SqlVectorStoreConfig = {
      id: 'filtered-delete', type: 'sql', hnswIndexPath: 'test-vectors', hnswThreshold: 1,
      hnswSidecarFactory: (() => sidecar) as unknown as SqlVectorStoreConfig['hnswSidecarFactory'],
    };
    await store.initialize(config);
    await store.createCollection('docs', 2);
    const embedding = [1, 0];
    const docs = Array.from({ length: 500 }, (_, i) => ({ id: String(i), embedding, metadata: { tenant: 'a' } }));
    await store.upsert('docs', [...docs, { id: 'no-metadata', embedding }]);

    // Replace one row after the candidates have been read, just before the first delete runs.
    const adapter: StorageAdapter = (store as any).adapter;
    const run = adapter.run.bind(adapter);
    const writes = vi.spyOn(adapter, 'run').mockImplementationOnce(async (statement, params) => {
      await store.upsert('docs', [{ id: '0', embedding, metadata: { tenant: 'b' } }]);
      return run(statement, params);
    });
    const result = await store.delete('docs', undefined, { filter: { archived: { $exists: false } } });
    const deletes = writes.mock.calls.filter(([sql]) => sql.startsWith('DELETE'));
    expect(deletes.length).toBeGreaterThan(1);
    for (const [, params] of deletes) expect((params as unknown[]).length).toBeLessThanOrEqual(999);
    expect(result.deletedCount).toBe(500);
    expect((await store.scanByMetadata('docs')).documents).toMatchObject([{ id: '0', metadata: { tenant: 'b' } }]);
    expect(sidecar.ids).toEqual(['0']);
  });

  it('stores embeddings as portable base64 text and decodes them on query', async () => {
    const config: SqlVectorStoreConfig = {
      id: 'sql-vector-store-test',
      type: 'sql',
      hnswThreshold: Infinity,
    };

    await store.initialize(config);
    await store.createCollection('portable', 2, { overwriteIfExists: true });
    await store.upsert('portable', [
      { id: 'portable-1', embedding: [0.25, -0.5], textContent: 'portable embedding' },
    ]);

    const row = await (store as any).adapter.get(
      `SELECT embedding_blob FROM ${(store as any).tablePrefix}documents WHERE collection_name = ? AND id = ?`,
      ['portable', 'portable-1'],
    );

    expect(typeof row?.embedding_blob).toBe('string');
    expect((row?.embedding_blob as string).startsWith('[')).toBe(false);

    const result = await store.query('portable', [0.25, -0.5], {
      topK: 1,
      includeEmbedding: true,
    });

    expect(result.documents[0]?.embedding).toEqual([0.25, -0.5]);
  });

  it('uses the dialect abstraction for metadata filter SQL', async () => {
    (store as any).features = createStorageFeatures({ kind: 'postgres' } as any);

    const sql = (store as any).buildMetadataFilterSQL({
      theme: 'dark',
      priority: { $gte: 2 },
    });

    expect(sql.clause).toContain('::jsonb');
    expect(sql.params).toEqual(['dark']);
  });

  it('applies exact metadata filter semantics after SQL prefiltering', async () => {
    const config: SqlVectorStoreConfig = {
      id: 'sql-vector-store-test',
      type: 'sql',
      hnswThreshold: Infinity,
    };

    await store.initialize(config);
    await store.createCollection('filters', 2, { overwriteIfExists: true });
    await store.upsert('filters', [
      {
        id: 'match',
        embedding: [1, 0],
        textContent: 'alpha beta',
        metadata: { tags: ['alpha', 'beta'], title: 'alpha beta doc' },
      },
      {
        id: 'partial',
        embedding: [0.9, 0.1],
        textContent: 'alpha only',
        metadata: { tags: ['alpha'], title: 'alpha doc' },
      },
    ]);

    const result = await store.query('filters', [1, 0], {
      topK: 5,
      filter: {
        tags: { $all: ['alpha', 'beta'] },
      },
      includeMetadata: true,
    });

    expect(result.documents.map((doc) => doc.id)).toEqual(['match']);
    expect(result.documents[0]?.metadata).toEqual({
      tags: ['alpha', 'beta'],
      title: 'alpha beta doc',
    });
  });

  it('scanByMetadata returns filtered documents with text content', async () => {
    const config: SqlVectorStoreConfig = {
      id: 'sql-vector-store-test',
      type: 'sql',
      hnswThreshold: Infinity,
    };

    await store.initialize(config);
    await store.createCollection('scan', 2, { overwriteIfExists: true });
    await store.upsert('scan', [
      {
        id: 'expired',
        embedding: [1, 0],
        textContent: 'old document',
        metadata: {
          status: 'expired',
          timestamp: '2026-01-01T00:00:00.000Z',
        },
      },
      {
        id: 'fresh',
        embedding: [0, 1],
        textContent: 'fresh document',
        metadata: {
          status: 'fresh',
          timestamp: '2026-04-21T00:00:00.000Z',
        },
      },
    ]);

    const result = await store.scanByMetadata?.('scan', {
      filter: { status: 'expired' },
      includeMetadata: true,
      includeTextContent: true,
      includeEmbedding: true,
    });

    expect(result?.documents.map((doc) => doc.id)).toEqual(['expired']);
    expect(result?.documents[0]?.textContent).toBe('old document');
    expect(result?.documents[0]?.metadata).toEqual({
      status: 'expired',
      timestamp: '2026-01-01T00:00:00.000Z',
    });
    expect(result?.documents[0]?.embedding).toEqual([1, 0]);
  });

  it('scanByMetadata supports ISO timestamp range filters', async () => {
    const config: SqlVectorStoreConfig = {
      id: 'sql-vector-store-test',
      type: 'sql',
      hnswThreshold: Infinity,
    };

    await store.initialize(config);
    await store.createCollection('scan-timestamps', 2, { overwriteIfExists: true });
    await store.upsert('scan-timestamps', [
      {
        id: 'expired',
        embedding: [1, 0],
        textContent: 'old document',
        metadata: {
          timestamp: '2024-01-01T00:00:00.000Z',
        },
      },
      {
        id: 'fresh',
        embedding: [0, 1],
        textContent: 'fresh document',
        metadata: {
          timestamp: '2026-04-21T00:00:00.000Z',
        },
      },
    ]);

    const result = await store.scanByMetadata?.('scan-timestamps', {
      filter: { timestamp: { $lt: '2025-01-01T00:00:00.000Z' } },
      includeMetadata: true,
    });

    expect(result?.documents.map((doc) => doc.id)).toEqual(['expired']);
  });
});
