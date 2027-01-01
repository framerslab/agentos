/**
 * @file QdrantVectorStore.test.ts
 * @description Tests for the Qdrant-backed vector store implementation.
 */

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';

import { QdrantVectorStore } from '../vector_stores/QdrantVectorStore';
import type { MetadataFilter, VectorDocument } from '../IVectorStore';

type FetchCall = { url: string; init?: RequestInit };

const jsonResponse = (obj: unknown, status = 200): Response =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json' },
  });

describe('QdrantVectorStore', () => {
  let store: QdrantVectorStore;
  let calls: FetchCall[];
  // Explicitly type as `any` to avoid vitest Mock generic variance issues in `tsc --noEmit`.
  let fetchStub: any;

  const makeDoc = (
    id: string,
    embedding: number[],
    metadata?: Record<string, any>,
    textContent?: string,
  ): VectorDocument => ({
    id,
    embedding,
    metadata,
    textContent,
  });

  beforeEach(async () => {
    calls = [];
    fetchStub = vi.fn(async (url: any, init: any) => {
      calls.push({ url: String(url), init });

      // Health
      if (String(url).endsWith('/healthz')) {
        return new Response('ok', { status: 200 });
      }

      // Collection exists checks
      if (String(url).includes('/collections/test-col') && init?.method === 'GET') {
        return jsonResponse({ result: { collection: { status: 'green' } } }, 404);
      }

      // Create collection
      if (String(url).includes('/collections/test-col') && init?.method === 'PUT') {
        return jsonResponse({ result: true });
      }

      // Upsert points
      if (String(url).includes('/collections/test-col/points') && init?.method === 'PUT') {
        return jsonResponse({ result: { operation_id: 1 } });
      }

      // Query API
      if (String(url).includes('/collections/test-col/points/query') && init?.method === 'POST') {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        const using = body?.using;

        if (using === 'dense') {
          return jsonResponse({
            result: {
              points: [
                {
                  id: 'doc1',
                  score: 0.9,
                  payload: { __text: 'Hello world', tag: 'a' },
                  vector: { dense: [0.1, 0.2, 0.3] },
                },
              ],
            },
            time: 0.01,
          });
        }

        if (using === 'bm25') {
          return jsonResponse({
            result: {
              points: [
                {
                  id: 'doc2',
                  score: 0.8,
                  payload: { __text: 'Second doc', tag: 'b' },
                },
              ],
            },
          });
        }

        // Hybrid server-side fusion (rrf) uses `prefetch` + `query`
        if (Array.isArray(body?.prefetch)) {
          return jsonResponse({
            result: {
              points: [
                {
                  id: 'doc2',
                  score: 0.77,
                  payload: { __text: 'Second doc', tag: 'b' },
                },
                {
                  id: 'doc1',
                  score: 0.66,
                  payload: { __text: 'Hello world', tag: 'a' },
                },
              ],
            },
          });
        }
      }

      // Scroll API
      if (String(url).includes('/collections/test-col/points/scroll') && init?.method === 'POST') {
        return jsonResponse({
          result: {
            points: [
              {
                id: 'doc-expired',
                payload: {
                  __text: 'Expired memory',
                  tag: 'a',
                  category: 'episodic',
                  timestamp: '2024-01-01T00:00:00.000Z',
                },
                vector: { dense: [0.4, 0.5, 0.6] },
              },
              {
                id: 'doc-fresh',
                payload: {
                  __text: 'Fresh memory',
                  tag: 'b',
                  category: 'semantic',
                  timestamp: '2026-04-20T00:00:00.000Z',
                },
                vector: { dense: [0.7, 0.8, 0.9] },
              },
            ],
            next_page_offset: null,
          },
          time: 0.01,
        });
      }

      // Delete points
      if (String(url).includes('/points/delete') && init?.method === 'POST') {
        return jsonResponse({ result: { operation_id: 2 } });
      }

      return jsonResponse({ result: {} });
    });

    store = new QdrantVectorStore();
    await store.initialize({
      id: 'qdrant-test',
      type: 'qdrant',
      url: 'http://localhost:6333',
      fetch: fetchStub as any,
      enableBm25: true,
    } as any);
  });

  afterEach(async () => {
    await store.shutdown();
  });

  it('checkHealth uses /healthz', async () => {
    const health = await store.checkHealth();
    expect(health.isHealthy).toBe(true);
    expect(calls.some((c) => c.url.endsWith('/healthz'))).toBe(true);
  });

  it('createCollection creates dense + bm25 fields', async () => {
    await store.createCollection?.('test-col', 3, { similarityMetric: 'cosine' });
    const put = calls.find((c) => c.url.includes('/collections/test-col') && c.init?.method === 'PUT');
    expect(put).toBeTruthy();
    const body = put?.init?.body ? JSON.parse(String(put.init.body)) : {};
    expect(body?.vectors?.dense?.size).toBe(3);
    expect(body?.vectors?.dense?.distance).toBe('Cosine');
    expect(body?.sparse_vectors?.bm25).toBeTruthy();
  });

  it('upsert stores payload text and bm25 text vector', async () => {
    await store.createCollection?.('test-col', 3);
    await store.upsert('test-col', [makeDoc('doc1', [0.1, 0.2, 0.3], { tag: 'a' }, 'Hello world')]);

    const put = calls.find((c) => c.url.includes('/collections/test-col/points') && c.init?.method === 'PUT');
    expect(put).toBeTruthy();
    const body = put?.init?.body ? JSON.parse(String(put.init.body)) : {};
    const point = body?.points?.[0];
    expect(point?.id).toBe('doc1');
    expect(point?.payload?.__text).toBe('Hello world');
    expect(point?.payload?.tag).toBe('a');
    expect(point?.vector?.dense).toEqual([0.1, 0.2, 0.3]);
    expect(point?.vector?.bm25?.text).toBe('Hello world');
  });

  it('query maps payload to metadata/textContent', async () => {
    const result = await store.query('test-col', [0.1, 0.2, 0.3], {
      topK: 5,
      includeMetadata: true,
      includeTextContent: true,
      includeEmbedding: true,
    });

    expect(result.documents).toHaveLength(1);
    expect(result.documents[0].id).toBe('doc1');
    expect(result.documents[0].textContent).toBe('Hello world');
    expect(result.documents[0].metadata).toEqual({ tag: 'a' });
    expect(result.documents[0].embedding).toEqual([0.1, 0.2, 0.3]);
  });

  it('hybridSearch (weighted) performs dense + bm25 queries', async () => {
    const result = await store.hybridSearch?.('test-col', [0.1, 0.2, 0.3], 'hello', {
      topK: 2,
      includeMetadata: true,
      includeTextContent: true,
      fusion: 'weighted',
      alpha: 0.7,
    });

    expect(result?.documents).toBeTruthy();
    const queryCalls = calls.filter((c) => c.url.includes('/points/query') && c.init?.method === 'POST');
    // 1 dense + 1 bm25 call
    expect(queryCalls.length).toBeGreaterThanOrEqual(2);
    expect(result!.documents.length).toBeGreaterThanOrEqual(1);
  });

  it('delete calls points/delete', async () => {
    await store.delete('test-col', ['doc1']);
    const del = calls.find((c) => c.url.includes('/points/delete') && c.init?.method === 'POST');
    expect(del).toBeTruthy();
  });

  it('scanByMetadata scrolls filtered points with text, metadata, and embeddings', async () => {
    expect(store.scanByMetadata).toBeTypeOf('function');

    const result = await store.scanByMetadata?.('test-col', {
      filter: {
        category: 'episodic',
        timestamp: { $lt: '2025-01-01T00:00:00.000Z' },
      },
      includeMetadata: true,
      includeTextContent: true,
      includeEmbedding: true,
      limit: 10,
    });

    expect(result?.documents).toHaveLength(1);
    expect(result?.documents[0]).toMatchObject({
      id: 'doc-expired',
      textContent: 'Expired memory',
      metadata: {
        tag: 'a',
        category: 'episodic',
        timestamp: '2024-01-01T00:00:00.000Z',
      },
      embedding: [0.4, 0.5, 0.6],
      similarityScore: 1,
    });

    const scrollCall = calls.find((c) => c.url.includes('/points/scroll') && c.init?.method === 'POST');
    expect(scrollCall).toBeTruthy();
    const body = scrollCall?.init?.body ? JSON.parse(String(scrollCall.init.body)) : {};
    expect(body.limit).toBe(10);
    expect(body.with_payload).toBe(true);
    expect(body.with_vector).toBe(true);
  });

  it('getStats surfaces result.points_count (including 0) as top-level documentCount while preserving the response envelope', async () => {
    const serverEnvelope = {
      result: {
        status: 'green',
        points_count: 0,
        indexed_vectors_count: 0,
      },
      status: 'ok',
      time: 0.001,
    };
    fetchStub.mockImplementationOnce(async (url: any, init: any) => {
      calls.push({ url: String(url), init });
      return jsonResponse(serverEnvelope, 200);
    });

    const stats = await store.getStats('test-col');
    expect(stats.documentCount).toBe(0);
    expect(stats.status).toBe('ok');
    expect(stats.time).toBe(0.001);
    expect(stats.result).toEqual(serverEnvelope.result);
  });
});

describe('Qdrant metadata filters over HTTP', () => {
  const store = new QdrantVectorStore();
  const bodies: Array<{ filter?: unknown; prefetch?: { filter?: unknown }[] }> = [];
  const paths: string[] = [];
  const pages: Array<{ points: { id: string; payload: Record<string, unknown> }[]; next_page_offset?: string }> = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    paths.push(req.url ?? '');
    bodies.push(JSON.parse(body));
    res.setHeader('content-type', 'application/json');
    const page = req.url?.endsWith('/scroll') ? pages.shift() : undefined;
    res.end(JSON.stringify({ result: page ?? { points: [] } }));
  });

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const config = { id: 'local', type: 'qdrant', url };
    await store.initialize(config);
  });
  beforeEach(() => { bodies.length = paths.length = pages.length = 0; });
  afterAll(async () => {
    await store.shutdown();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('sends every tag, both existence checks and date bounds on every path', async () => {
    const filter = {
      sourceId: 's', tags: { $all: ['old', 'invoice'] },
      archived: { $exists: false }, owner: { $exists: true },
      date: { $gte: '2026-02-01', $lt: '2026-03-01T12:00:00.123456789+02:00' },
    };
    const sent = {
      must: [
        { key: 'sourceId', match: { value: 's' } },
        { key: 'tags', match: { value: 'old' } },
        { key: 'tags', match: { value: 'invoice' } },
        { is_empty: { key: 'archived' } },
        { key: 'date', range: { gte: filter.date.$gte, lt: filter.date.$lt } },
      ],
      must_not: [{ is_empty: { key: 'owner' } }],
    };
    await store.query('docs', [1, 0], { filter });
    await store.hybridSearch('docs', [1, 0], 'invoice', { filter });
    await store.scanByMetadata('docs', { filter });
    await store.delete('docs', undefined, { filter });
    expect(bodies.map((body) => body.filter)).toEqual([sent, sent, sent, sent]);
    expect(bodies[1].prefetch?.map((leg) => leg.filter)).toEqual([sent, sent]);
    expect(paths.slice(2)).toEqual(['/collections/docs/points/scroll', '/collections/docs/points/scroll']);
  });

  it('keeps empty lists when deleting rows with a missing field', async () => {
    pages.push({ points: [
      { id: 'empty', payload: { tags: [] } },
      { id: 'missing', payload: {} },
    ] });
    const filter = { tags: { $exists: false } };
    await store.delete('docs', undefined, { filter });
    expect(paths).toEqual(['/collections/docs/points/scroll', '/collections/docs/points/delete?wait=true']);
    expect(bodies[1]).toEqual({ points: ['missing'] });
  });

  it('limits a checked delete to the requested ids that match', async () => {
    pages.push({ points: [
      { id: 'match', payload: { tags: ['old'] } },
      { id: 'scalar', payload: { tags: 'old' } },
      { id: 'unrequested', payload: { tags: ['old'] } },
    ] });
    await store.delete('docs', ['match', 'scalar'], { filter: { tags: { $all: ['old'] } } });
    expect(bodies.slice(1)).toEqual([{ points: ['match'] }]);
  });

  it('keeps scalars and other tenants across pages of a delete with $all', async () => {
    const matches = Array.from({ length: 1000 }, (_, i) => ({
      id: `doc-${i}`, payload: { tenant: 'a', tags: ['old'] },
    }));
    pages.push(
      { points: matches, next_page_offset: 'scalar' },
      { points: [
        { id: 'scalar', payload: { tenant: 'a', tags: 'old' } },
        { id: 'other', payload: { tenant: 'b', tags: ['old'] } },
        { id: 'last', payload: { tenant: 'a', tags: ['old', 'filed'] } },
      ] },
    );
    const filter = Object.assign(Object.create({ tags: { $all: ['old'] } }), { tenant: 'a' });
    const result = await store.delete('docs', undefined, { filter });
    expect(paths).toEqual([
      '/collections/docs/points/scroll', '/collections/docs/points/scroll',
      '/collections/docs/points/delete?wait=true', '/collections/docs/points/delete?wait=true',
    ]);
    expect(bodies[1]).toMatchObject({ offset: 'scalar' });
    expect(bodies.slice(2)).toEqual([{ points: matches.map((point) => point.id) }, { points: ['last'] }]);
    expect(result.deletedCount).toBe(1001);
  });

  it('excludes missing fields from scans with negation, even for an empty exclusion list', async () => {
    const filters: MetadataFilter[] = [{ tags: { $ne: 'old' } }, { tags: { $nin: ['old'] } }, { tags: { $nin: [] } }];
    for (const filter of filters) {
      pages.push({ points: [
        { id: 'none', payload: {} },
        { id: 'missing', payload: { tenant: 'a' } },
        { id: 'empty', payload: { tags: [] } },
        { id: 'present', payload: { tags: 'new' } },
      ] });
      const result = await store.scanByMetadata('docs', { filter });
      expect(result.documents.map((doc) => doc.id)).toEqual(['empty', 'present']);
    }
  });

  it('sends ordinary filtered deletes directly and skips a filter with no keys', async () => {
    expect((await store.delete('docs', undefined, { filter: {} })).deletedCount).toBe(0);
    await store.delete('docs', undefined, { filter: { tenant: 'a' } });
    expect(paths).toEqual(['/collections/docs/points/delete?wait=true']);
    expect(bodies).toEqual([{ filter: { must: [{ key: 'tenant', match: { value: 'a' } }] } }]);
  });

  it('returns no matches and sends no request for an empty inclusion list', async () => {
    const filter = { sourceId: 's', tags: { $in: [] } };
    expect((await store.query('docs', [1, 0], { filter })).documents).toEqual([]);
    expect((await store.hybridSearch('docs', [1, 0], 'invoice', { filter })).documents).toEqual([]);
    expect((await store.scanByMetadata('docs', { filter })).documents).toEqual([]);
    expect((await store.delete('docs', undefined, { filter })).deletedCount).toBe(0);
    expect(bodies).toEqual([]);
  });

  it('adds nothing for an empty exclusion list or an empty list of required values', async () => {
    const filter = { sourceId: 's', tags: { $nin: [], $all: [] } };
    await store.query('docs', [1, 0], { filter });
    await store.delete('docs', undefined, { filter });
    const sent = { must: [{ key: 'sourceId', match: { value: 's' } }] };
    expect(bodies.map((body) => body.filter)).toEqual([sent, sent]);

    bodies.length = 0;
    expect((await store.delete('docs', undefined, { filter: { tags: { $nin: [] } } })).deletedCount).toBe(0);
    expect((await store.delete('docs', undefined, { filter: { tags: { $all: [] } } })).deletedCount).toBe(0);
    expect(bodies).toEqual([]);
  });

  it('rejects an unknown operator alongside a valid condition before any request', async () => {
    const filter = { sourceId: 's', tags: { $bad: 'old' } } as unknown as MetadataFilter;
    const error = "QdrantVectorStore: '$bad' on the metadata key 'tags' is not a filter operator.";
    await expect(store.query('docs', [1, 0], { filter })).rejects.toThrow(error);
    await expect(store.delete('docs', undefined, { filter })).rejects.toThrow(error);
    expect(bodies).toEqual([]);
  });

  it.each([
    { op: '$textSearch', value: 'old' },
    { op: '$gte', value: 'January' },
    { op: '$lt', value: '2026-02-30' },
    { op: '$eq', value: ['old'] },
    { op: '$ne', value: null },
    { op: '$in', value: ['old', {}] },
    { op: '$nin', value: [null] },
    { op: '$contains', value: {} },
    { op: '$all', value: ['old', {}] },
    { op: '$exists', value: 'yes' },
  ])('refuses an unsupported $op before sending a query or delete', async ({ op, value }) => {
    const filter = { sourceId: 's', tags: { [op]: value } } as unknown as MetadataFilter;
    const error = `QdrantVectorStore: '${op}' on the metadata key 'tags' cannot be sent to Qdrant`;
    await expect(store.query('docs', [1, 0], { filter })).rejects.toThrow(error);
    await expect(store.delete('docs', undefined, { filter })).rejects.toThrow(error);
    expect(bodies).toEqual([]);
  });
});
