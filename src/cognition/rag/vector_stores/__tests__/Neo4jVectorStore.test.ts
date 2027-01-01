import { describe, expect, it, vi } from 'vitest';

import { Neo4jVectorStore } from '../Neo4jVectorStore';

describe('Neo4jVectorStore.scanByMetadata', () => {
  it('returns filtered documents with metadata, text content, and embeddings', async () => {
    const store = new Neo4jVectorStore();
    const read = vi.fn().mockResolvedValue([
      {
        docId: 'doc-expired',
        embedding: [0.1, 0.2, 0.3],
        textContent: 'Expired memory',
        metadata_json: JSON.stringify({
          category: 'episodic',
          timestamp: '2024-01-01T00:00:00.000Z',
          gmiOwnerId: 'gmi-1',
        }),
      },
      {
        docId: 'doc-fresh',
        embedding: [0.4, 0.5, 0.6],
        textContent: 'Fresh memory',
        metadata_json: JSON.stringify({
          category: 'episodic',
          timestamp: '2026-04-20T00:00:00.000Z',
          gmiOwnerId: 'gmi-1',
        }),
      },
    ]);

    Object.assign(store as any, {
      cypher: {
        read,
        write: vi.fn(),
        writeVoid: vi.fn(),
      },
      connectionManager: {
        checkHealth: vi.fn().mockResolvedValue({ isHealthy: true }),
        shutdown: vi.fn(),
      },
      indexPrefix: 'agentos_vec',
      ownsConnectionManager: false,
    });

    expect(store.scanByMetadata).toBeTypeOf('function');

    const result = await store.scanByMetadata?.('memory', {
      filter: {
        category: 'episodic',
        timestamp: { $lt: '2025-01-01T00:00:00.000Z' },
      },
      includeEmbedding: true,
      includeMetadata: true,
      includeTextContent: true,
      limit: 10,
    });

    expect(read).toHaveBeenCalledTimes(1);
    expect(result?.documents).toHaveLength(1);
    expect(result?.documents[0]).toMatchObject({
      id: 'doc-expired',
      embedding: [0.1, 0.2, 0.3],
      textContent: 'Expired memory',
      metadata: {
        category: 'episodic',
        timestamp: '2024-01-01T00:00:00.000Z',
        gmiOwnerId: 'gmi-1',
      },
      similarityScore: 1,
    });
  });
});

describe('Neo4jVectorStore metadata filters', () => {
  it('checks list membership and searches text only in strings', async () => {
    const store = new Neo4jVectorStore();
    const read = vi.fn().mockResolvedValue([
      { docId: 'match', metadata_json: '{"groups":["legal"],"note":"Invoice"}' },
      { docId: 'list', metadata_json: '{"groups":["legal"],"note":["invoice"]}' },
      { docId: 'other', metadata_json: '{"groups":["sales"],"note":"Invoice"}' },
    ]);
    Object.assign(store, { cypher: { read } });
    const result = await store.scanByMetadata('docs', {
      filter: { groups: { $in: ['legal'] }, note: { $textSearch: 'invoice' }, hidden: { $ne: true } },
    });
    expect(result.documents.map((doc) => doc.id)).toEqual(['match']);
  });

  it('filters full-text hits before cutting and ranking them, even when metadata is omitted', async () => {
    const store = new Neo4jVectorStore();
    const read = vi.fn().mockResolvedValueOnce([
      { docId: 'other-dense', metadata_json: '{"tenantId":"b"}', score: 1 },
    ]).mockResolvedValueOnce([
      { docId: 'other', metadata_json: '{"tenantId":"b"}', score: 3 },
      { docId: 'best', metadata_json: '{"tenantId":"a"}', score: 2 },
      { docId: 'next', metadata_json: '{"tenantId":"a"}', score: 1 },
    ]);
    Object.assign(store, { cypher: { read } });

    const result = await store.hybridSearch('docs', [1, 0], 'invoice', {
      filter: Object.create({ tenantId: 'a' }), includeMetadata: false, lexicalTopK: 1, topK: 2,
    });

    expect(read).toHaveBeenLastCalledWith(
      expect.stringMatching(/ORDER BY score DESC\s+LIMIT toInteger\(\$lexicalTopK\)/),
      expect.objectContaining({ lexicalTopK: 3 }),
    );
    expect(result.documents.map((doc) => doc.id)).toEqual(['best']);
    expect(result.documents[0].similarityScore).toBeCloseTo(0.7 / 62 + 0.3 / 61);
  });

  it('does not select any extra nodes for an empty filter', async () => {
    const store = new Neo4jVectorStore();
    const read = vi.fn();
    const write = vi.fn().mockResolvedValue([{ deletedCount: 1 }]);
    Object.assign(store, { cypher: { read, write } });

    expect((await store.delete('docs', undefined, { filter: {} })).deletedCount).toBe(0);
    expect((await store.delete('docs', ['one'], { filter: {} })).deletedCount).toBe(1);
    expect(read).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith(expect.stringContaining('WHERE n.docId IN $ids'), {
      collectionName: 'docs', ids: ['one'],
    });
  });

  it.each([false, true])('deletes only unchanged matching chunks with deleteAll=%s', async (deleteAll) => {
    const store = new Neo4jVectorStore();
    const rows = Array.from({ length: 1001 }, (_, i) => ({
      docId: `chunk-${i}`, metadata_json: `{"originalDocumentId":"d1", "part":${i}}`,
    }));
    const read = vi.fn().mockResolvedValue([
      { docId: 'other', metadata_json: '{"originalDocumentId":"d2"}' },
      ...rows,
    ]);
    // One chunk changed between the read and the first write.
    const write = vi.fn().mockResolvedValueOnce([{ deletedCount: 999 }])
      .mockResolvedValueOnce([{ deletedCount: 1 }]);
    Object.assign(store, { cypher: { read, write } });

    const result = await store.delete('docs', undefined, {
      filter: { originalDocumentId: 'd1' }, deleteAll,
    });

    expect(write).toHaveBeenCalledTimes(2);
    for (const [index, [statement, params]] of write.mock.calls.entries()) {
      expect(statement).toMatch(/UNWIND \$rows AS row\s+MATCH \(n:VectorDocument \{ collectionName: \$collectionName, docId: row.docId \}\)/);
      expect(statement).toMatch(/WHERE n.metadata_json = row.metadata_json\s+OR \(n.metadata_json IS NULL AND row.metadata_json IS NULL\)/);
      expect(statement).toContain('RETURN size(nodes) AS deletedCount');
      expect(params).toEqual({ collectionName: 'docs', rows: rows.slice(index * 1000, (index + 1) * 1000) });
    }
    expect(result.deletedCount).toBe(1000);
  });

  it('passes the original null metadata to the conditional delete', async () => {
    const store = new Neo4jVectorStore();
    const row = { docId: 'empty', metadata_json: null };
    const read = vi.fn().mockResolvedValue([row, { docId: 'other', metadata_json: '{"tenantId":"b"}' }]);
    const write = vi.fn().mockResolvedValue([{ deletedCount: 0 }]);
    Object.assign(store, { cypher: { read, write } });

    const filter = { tenantId: { $exists: false } };
    expect((await store.delete('docs', undefined, { filter })).deletedCount).toBe(0);
    expect(write).toHaveBeenCalledWith(expect.any(String), { collectionName: 'docs', rows: [row] });
  });

  it('uses the count of the whole collection for deleteAll', async () => {
    const store = new Neo4jVectorStore();
    const write = vi.fn().mockResolvedValue([{ deletedCount: 7 }]);
    Object.assign(store, { cypher: { write } });

    expect(await store.delete('docs', undefined, { deleteAll: true })).toEqual({ deletedCount: 7 });
    expect(write).toHaveBeenCalledWith(expect.stringContaining('RETURN size(nodes) AS deletedCount'), {
      collectionName: 'docs',
    });
  });
});
