/**
 * @fileoverview Parameterized feature parity test suite for vector stores.
 * @module tests/rag/vector-store-parity
 *
 * Runs the same test battery against every IVectorStore backend.
 * SQLite always runs. A configured Postgres must open. Qdrant needs a reachable server.
 *
 * This ensures migration between any pair of backends preserves behavior.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import type { IVectorStore } from '../../src/cognition/rag/IVectorStore.js';

// ---------------------------------------------------------------------------
// Test embedding helpers
// ---------------------------------------------------------------------------

/** Generate a simple test embedding of given dimension. */
function testEmbedding(seed: number, dim = 4): number[] {
  return Array.from({ length: dim }, (_, i) => Math.sin(seed * (i + 1)));
}

// ---------------------------------------------------------------------------
// Factory functions
// ---------------------------------------------------------------------------

async function createSqliteStore(): Promise<IVectorStore> {
  const tmpDir = mkdtempSync(join(tmpdir(), 'parity-sqlite-'));
  const { SqlVectorStore } = await import(
    '../../src/cognition/rag/vector_stores/SqlVectorStore.js'
  );
  const store = new SqlVectorStore();
  await store.initialize({
    id: 'test-sqlite',
    type: 'sql',
    storage: {
      filePath: join(tmpDir, 'test.sqlite'),
      priority: ['sqljs'],
    },
    hnswThreshold: Infinity,
  });
  // Attach cleanup metadata.
  (store as any).__tmpDir = tmpDir;
  return store;
}

const postgresUrl = process.env.AGENTOS_TEST_POSTGRES_URL;

async function createPostgresStore(): Promise<IVectorStore> {
  const { PostgresVectorStore } = await import(
    '../../src/cognition/rag/vector_stores/PostgresVectorStore.js'
  );
  const store = new PostgresVectorStore({
    id: 'test-postgres',
    type: 'postgres',
    connectionString: postgresUrl,
    tablePrefix: 'parity_test_',
  });
  await store.initialize();
  return store;
}

async function createQdrantStore(): Promise<IVectorStore | null> {
  // Qdrant parity tests are implemented but conditional on Qdrant availability.
  // The QdrantVectorStore uses fetch against the HTTP API.
  try {
    const url = process.env.TEST_QDRANT_URL ?? 'http://localhost:6333';
    const res = await fetch(`${url}/healthz`);
    if (!res.ok) return null;

    const { QdrantVectorStore } = await import(
      '../../src/cognition/rag/vector_stores/QdrantVectorStore.js'
    );
    const store = new QdrantVectorStore();
    await store.initialize({
      id: 'test-qdrant',
      type: 'qdrant',
      url,
    });
    return store;
  } catch {
    return null;
  }
}

async function isQdrantAvailable(): Promise<boolean> {
  try {
    const url = process.env.TEST_QDRANT_URL ?? 'http://localhost:6333';
    const res = await fetch(`${url}/healthz`);
    return res.ok;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Parameterized parity tests
// ---------------------------------------------------------------------------

const COLLECTION = 'parity-test';
const QDRANT_AVAILABLE = await isQdrantAvailable();

describe.each([
  { name: 'sqlite', available: true, factory: createSqliteStore },
  { name: 'postgres', available: Boolean(postgresUrl), factory: createPostgresStore },
  { name: 'qdrant', available: QDRANT_AVAILABLE, factory: createQdrantStore },
] as const)('IVectorStore parity: $name', ({ available, factory }) => {
  let store: IVectorStore | null = null;

  beforeAll(async () => {
    if (!available) {
      return;
    }

    store = await factory();
    await store?.createCollection?.(COLLECTION, 4, { similarityMetric: 'cosine' });
  }, 120000);

  afterAll(async () => {
    if (store) {
      const backendStore = store as IVectorStore & { dropCollection?: (name: string) => Promise<void> };
      try { await store.deleteCollection?.(COLLECTION); } catch { /* ignore */ }
      try { await backendStore.dropCollection?.(COLLECTION); } catch { /* ignore */ }
      if ((store as any).__tmpDir) {
        rmSync((store as any).__tmpDir, { recursive: true, force: true });
      }
      await store.shutdown();
    }
  }, 120000);

  // --- Vector operations ---

  it.skipIf(!available)('upserts documents', async () => {
    const result = await store!.upsert(COLLECTION, [
      { id: 'v1', embedding: testEmbedding(1), metadata: { tag: 'alpha' } },
      { id: 'v2', embedding: testEmbedding(2), metadata: { tag: 'beta' } },
      { id: 'v3', embedding: testEmbedding(3), metadata: { tag: 'alpha', score: 90 } },
    ]);
    expect(result.upsertedCount).toBe(3);
  });

  it.skipIf(!available)('queries top-K by cosine similarity', async () => {
    const result = await store!.query(COLLECTION, testEmbedding(1), { topK: 2 });
    expect(result.documents.length).toBe(2);
    // First result should be 'v1' (identical embedding).
    expect(result.documents[0].id).toBe('v1');
    expect(result.documents[0].similarityScore).toBeGreaterThan(0.9);
  });

  it.skipIf(!available)('respects topK limit', async () => {
    const result = await store!.query(COLLECTION, testEmbedding(1), { topK: 1 });
    expect(result.documents.length).toBe(1);
  });

  it.skipIf(!available)('filters by metadata equality', async () => {
    const result = await store!.query(COLLECTION, testEmbedding(1), {
      topK: 10,
      filter: { tag: { $eq: 'beta' } },
      includeMetadata: true,
    });
    expect(result.documents.length).toBe(1);
    expect(result.documents[0].id).toBe('v2');
  });

  it.skipIf(!available)('includes embeddings when requested', async () => {
    const result = await store!.query(COLLECTION, testEmbedding(1), {
      topK: 1,
      includeEmbedding: true,
    });
    expect(result.documents[0].embedding.length).toBe(4);
  });

  // --- CRUD ---

  it.skipIf(!available)('handles duplicate upserts (idempotent)', async () => {
    await store!.upsert(COLLECTION, [
      { id: 'v1', embedding: testEmbedding(1), metadata: { tag: 'updated' } },
    ]);
    const result = await store!.query(COLLECTION, testEmbedding(1), {
      topK: 1,
      includeMetadata: true,
    });
    expect(result.documents[0].id).toBe('v1');
  });

  it.skipIf(!available)('deletes documents by ID', async () => {
    await store!.upsert(COLLECTION, [
      { id: 'del-1', embedding: testEmbedding(99) },
    ]);
    const delResult = await store!.delete(COLLECTION, ['del-1']);
    expect(delResult.deletedCount).toBeGreaterThanOrEqual(1);

    // Verify it's gone.
    const queryResult = await store!.query(COLLECTION, testEmbedding(99), { topK: 10 });
    expect(queryResult.documents.find(d => d.id === 'del-1')).toBeUndefined();
  });
});
