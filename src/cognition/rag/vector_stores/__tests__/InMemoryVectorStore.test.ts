import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { InMemoryVectorStoreConfig } from '../../../../core/config/VectorStoreConfiguration.js';

import { InMemoryVectorStore } from '../InMemoryVectorStore.js';

describe('InMemoryVectorStore.scanByMetadata', () => {
  let store: InMemoryVectorStore;

  beforeEach(async () => {
    store = new InMemoryVectorStore();
    await store.initialize({ id: 'in-memory-test', type: 'in_memory' });
    await store.createCollection?.('scan', 2, { overwriteIfExists: true });
  });

  it('returns filtered documents with metadata, text content, and embeddings', async () => {
    await store.upsert('scan', [
      {
        id: 'expired',
        embedding: [1, 0],
        metadata: { status: 'expired', timestamp: '2026-01-01T00:00:00.000Z' },
        textContent: 'old document',
      },
      {
        id: 'fresh',
        embedding: [0, 1],
        metadata: { status: 'fresh', timestamp: '2026-04-21T00:00:00.000Z' },
        textContent: 'fresh document',
      },
    ]);

    const result = await store.scanByMetadata?.('scan', {
      filter: { status: 'expired' },
      includeMetadata: true,
      includeTextContent: true,
      includeEmbedding: true,
    });

    expect(result?.documents.map((doc) => doc.id)).toEqual(['expired']);
    expect(result?.documents[0]?.metadata).toEqual({
      status: 'expired',
      timestamp: '2026-01-01T00:00:00.000Z',
    });
    expect(result?.documents[0]?.textContent).toBe('old document');
    expect(result?.documents[0]?.embedding).toEqual([1, 0]);
  });

  it('supports ISO timestamp range filters during metadata scan', async () => {
    await store.upsert('scan', [
      {
        id: 'expired',
        embedding: [1, 0],
        metadata: { timestamp: '2024-01-01T00:00:00.000Z' },
        textContent: 'old document',
      },
      {
        id: 'fresh',
        embedding: [0, 1],
        metadata: { timestamp: '2026-04-21T00:00:00.000Z' },
        textContent: 'fresh document',
      },
    ]);

    const result = await store.scanByMetadata?.('scan', {
      filter: { timestamp: { $lt: '2025-01-01T00:00:00.000Z' } },
      includeMetadata: true,
    });

    expect(result?.documents.map((doc) => doc.id)).toEqual(['expired']);
  });
});


describe('InMemoryVectorStore file persistence', () => {
  it('reports a filesystem failure without logging the persistence path', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vector-save-failure-'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const store = new InMemoryVectorStore();
      const config: InMemoryVectorStoreConfig = {
        id: 'failed-file', type: 'in_memory', persistPath: dir,
      };
      await store.initialize(config);
      await store.createCollection('docs', 2);
      await store.shutdown();

      expect(warn).toHaveBeenCalledWith(
        'Could not load persisted vectors. Starting with an empty store.', { type: 'Error', code: 'EISDIR' },
      );
      expect(error).toHaveBeenCalledWith(
        'Could not save in-memory vectors on shutdown.', { type: 'Error', code: 'EISDIR' },
      );
      expect(JSON.stringify([...warn.mock.calls, ...error.mock.calls])).not.toContain(dir);
    } finally {
      error.mockRestore();
      warn.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('persists and reloads a collection while warning once for the configured instance', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vector-store-'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const store = new InMemoryVectorStore();
    const config: InMemoryVectorStoreConfig = {
      id: 'persisted-vectors', type: 'in_memory', persistPath: join(dir, 'vectors.json'),
    };
    try {
      await store.initialize({ id: 'ephemeral-vectors', type: 'in_memory' });
      const deprecations = () => warn.mock.calls.filter(([message]) => String(message).includes('persistPath'));
      expect(deprecations()).toEqual([]);
      await store.shutdown();
      await store.initialize(config);
      await store.createCollection('docs', 2);
      await store.upsert('docs', [{ id: 'doc', embedding: [0, 1], metadata: {} }]);
      await store.shutdown();
      await store.initialize(config);
      expect((await store.scanByMetadata('docs', {})).documents.map(({ id }) => id)).toEqual(['doc']);
      await store.shutdown();
      expect(deprecations()).toHaveLength(1);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(dir);
    } finally {
      warn.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
