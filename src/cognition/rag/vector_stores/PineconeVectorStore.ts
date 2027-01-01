/**
 * @fileoverview Pinecone Vector Store Implementation.
 * @module rag/vector_stores/PineconeVectorStore
 *
 * Implements `IVectorStore` using Pinecone's REST API via native `fetch`.
 * No SDK dependency — works in any runtime that supports fetch (Node 18+,
 * Deno, Bun, edge runtimes).
 *
 * Features:
 * - Dense vector upsert/query via Pinecone Data Plane API
 * - Metadata filtering via Pinecone's filter syntax
 * - Namespace-based collection isolation
 * - Serverless and pod-based index support
 *
 * Pinecone API docs: https://docs.pinecone.io/reference/api
 *
 * @see ../../IVectorStore.ts for the interface definition.
 */

import { trimEnd } from '../../../core/utils/trimCharacters.js';
import { checkMetadataFilter } from '../../../core/vector-store/metadataFilter.js';
import type {
  IVectorStore,
  VectorStoreProviderConfig,
  VectorDocument,
  RetrievedVectorDocument,
  QueryOptions,
  QueryResult,
  MetadataScanOptions,
  MetadataScanResult,
  UpsertOptions,
  UpsertResult,
  DeleteOptions,
  DeleteResult,
  CreateCollectionOptions,
  MetadataFilter,
  MetadataValue,
} from '../IVectorStore.js';

const DEFAULT_PINECONE_API_VERSION = '2026-04';
const DEFAULT_PINECONE_MAX_RETRIES = 3;
const DEFAULT_PINECONE_RETRY_DELAY_MS = 500;
const DEFAULT_PINECONE_MAX_RETRY_DELAY_MS = 4000;
const RETRYABLE_PINECONE_STATUSES = new Set([429, 500, 502, 503, 504]);
const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/** Configuration specific to Pinecone. */
export interface PineconeVectorStoreConfig extends VectorStoreProviderConfig {
  type: 'pinecone';
  /** Pinecone API key. Required. */
  apiKey: string;
  /** Explicit Pinecone API version header. Defaults to the current stable version used by this adapter. */
  apiVersion?: string;
  /**
   * Pinecone index host URL (e.g. 'https://my-index-abc123.svc.aped-1234.pinecone.io').
   * This is the Data Plane endpoint for a specific index — NOT the control plane URL.
   * Find it in the Pinecone console under your index details.
   */
  indexHost: string;
  /** Default namespace for operations. @default '' (default namespace) */
  namespace?: string;
  /** Default embedding dimensions. @default 1536 */
  defaultDimension?: number;
}

// ---------------------------------------------------------------------------
// PineconeVectorStore
// ---------------------------------------------------------------------------

export class PineconeVectorStore implements IVectorStore {
  private config: PineconeVectorStoreConfig;
  private isInitialized = false;

  constructor(config: PineconeVectorStoreConfig) {
    this.config = config;
  }

  // =========================================================================
  // Lifecycle
  // =========================================================================

  /** Verify connectivity by calling the describe index stats endpoint. */
  async initialize(): Promise<void> {
    if (this.isInitialized) return;

    // Ping the index to verify API key and host are correct.
    const res = await this._fetchWithRetry('/describe_index_stats', { method: 'POST', body: '{}' });
    if (!res.ok) {
      const body = await res.text().catch(() => 'unknown error');
      throw new Error(`Pinecone initialization failed (${res.status}): ${body}`);
    }

    this.isInitialized = true;
  }

  /** No-op — Pinecone is cloud-managed. */
  async close(): Promise<void> {
    this.isInitialized = false;
  }

  /** Gracefully shut down the store (alias for close). */
  async shutdown(): Promise<void> {
    await this.close();
  }

  /** Health check — verify index is reachable (legacy). */
  async healthCheck(): Promise<boolean> {
    try {
      const res = await this._fetchWithRetry('/describe_index_stats', { method: 'POST', body: '{}' });
      return res.ok;
    } catch {
      return false;
    }
  }

  /** IVectorStore-compliant health check. */
  async checkHealth(): Promise<{ isHealthy: boolean; details?: any }> {
    const isHealthy = await this.healthCheck();
    return { isHealthy };
  }

  // =========================================================================
  // Collection Management (mapped to Pinecone namespaces)
  // =========================================================================

  /**
   * Create a "collection" — in Pinecone this maps to a namespace.
   * Namespaces are created implicitly on first upsert, so this is a no-op.
   */
  async createCollection(
    _name: string,
    _dimension: number,
    _options?: CreateCollectionOptions,
  ): Promise<void> {
    await this._ensureInit();
    // Pinecone namespaces are created implicitly. Nothing to do.
  }

  /**
   * Drop a "collection" — deletes all vectors in the namespace.
   */
  async dropCollection(name: string): Promise<void> {
    await this._ensureInit();
    await this.delete(name, undefined, { deleteAll: true });
  }

  // =========================================================================
  // Upsert
  // =========================================================================

  /**
   * Upsert vectors into Pinecone.
   * Batches automatically in chunks of 100 (Pinecone's max batch size).
   */
  async upsert(
    collectionName: string,
    documents: VectorDocument[],
    options?: UpsertOptions,
  ): Promise<UpsertResult> {
    await this._ensureInit();
    const ns = collectionName || this.config.namespace || '';
    const batchSize = 100; // Pinecone max vectors per upsert request.
    let successCount = 0;
    const successfulIds: string[] = [];
    const failedIds: string[] = [];
    const sparseVectorsById = this._readSparseVectorsById(options?.customParams);

    for (let i = 0; i < documents.length; i += batchSize) {
      const batch = documents.slice(i, i + batchSize);
      const vectors = batch.map(doc => {
        const sparseValues = sparseVectorsById?.[doc.id];
        return {
          id: doc.id,
          values: doc.embedding,
          sparse_values: sparseValues,
          metadata: doc.metadata
            ? this._flattenMetadata(doc.metadata)
            : undefined,
        };
      });

      try {
        const res = await this._fetchWithRetry('/vectors/upsert', {
          method: 'POST',
          body: JSON.stringify({ vectors, namespace: ns }),
        });

        if (res.ok) {
          const data = await res.json() as { upsertedCount?: number };
          successCount += data.upsertedCount ?? batch.length;
          successfulIds.push(...batch.map(d => d.id));
        } else {
          failedIds.push(...batch.map(d => d.id));
        }
      } catch {
        failedIds.push(...batch.map(d => d.id));
      }
    }

    return {
      upsertedCount: successCount,
      upsertedIds: successfulIds,
      failedCount: failedIds.length,
    };
  }

  // =========================================================================
  // Query
  // =========================================================================

  /**
   * Query for top-K nearest neighbors via Pinecone's query endpoint.
   * Supports metadata filtering via Pinecone's native filter syntax.
   */
  async query(
    collectionName: string,
    queryEmbedding: number[],
    options?: QueryOptions,
  ): Promise<QueryResult> {
    const ns = collectionName || this.config.namespace || '';
    const topK = options?.topK ?? 10;

    const body: Record<string, unknown> = {
      vector: queryEmbedding,
      topK,
      namespace: ns,
      includeMetadata: options?.includeMetadata !== false,
      includeValues: options?.includeEmbedding ?? false,
    };

    if (options?.filter) {
      body.filter = this._buildPineconeFilter(checkMetadataFilter(options.filter, 'PineconeVectorStore'));
      if (body.filter === null) return { documents: [] };
    }

    await this._ensureInit();
    const res = await this._fetchWithRetry('/query', {
      method: 'POST',
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Pinecone query failed (${res.status}): ${text}`);
    }

    const data = await res.json() as {
      matches?: Array<{
        id: string;
        score?: number;
        values?: number[];
        metadata?: Record<string, unknown>;
      }>;
    };

    const documents: RetrievedVectorDocument[] = (data.matches ?? []).map(m => {
      const doc: RetrievedVectorDocument = {
        id: m.id,
        similarityScore: m.score ?? 0,
        embedding: m.values ?? [],
      };
      if (m.metadata && options?.includeMetadata !== false) {
        doc.metadata = m.metadata as Record<string, MetadataValue>;
      }
      return doc;
    });

    return {
      documents,
      queryId: `pinecone-${Date.now()}`,
      stats: {
        totalCandidates: documents.length,
        filteredCandidates: documents.length,
        returnedCount: documents.length,
      },
    };
  }

  /**
   * Enumerate vectors by metadata filter using Pinecone's fetch_by_metadata endpoint.
   */
  async scanByMetadata(
    collectionName: string,
    options?: MetadataScanOptions,
  ): Promise<MetadataScanResult> {
    const ns = collectionName || this.config.namespace || '';

    const body: Record<string, unknown> = {
      namespace: ns,
      limit: Math.max(1, options?.limit ?? 100),
    };

    if (options?.filter) {
      body.filter = this._buildPineconeFilter(checkMetadataFilter(options.filter, 'PineconeVectorStore'));
      if (body.filter === null) return { documents: [] };
    }

    if (options?.cursor) {
      body.paginationToken = options.cursor;
    }

    await this._ensureInit();
    const res = await this._fetchWithRetry('/vectors/fetch_by_metadata', {
      method: 'POST',
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Pinecone metadata scan failed (${res.status}): ${text}`);
    }

    const data = await res.json() as {
      vectors?: Record<string, {
        id?: string;
        values?: number[];
        metadata?: Record<string, unknown>;
      }>;
      namespace?: string;
      pagination?: {
        next?: string;
      };
      usage?: Record<string, unknown>;
    };

    const vectorEntries = Object.entries(data.vectors ?? {});
    const documents: RetrievedVectorDocument[] = vectorEntries.map(([fallbackId, vector], index) => {
      const id = vector.id ?? fallbackId ?? `pinecone-scan-${index}`;
      const doc: RetrievedVectorDocument = {
        id,
        similarityScore: 1,
        embedding: options?.includeEmbedding ? (vector.values ?? []) : [],
      };

      if (options?.includeMetadata !== false && vector.metadata) {
        doc.metadata = vector.metadata as Record<string, MetadataValue>;
      }

      return doc;
    });

    return {
      documents,
      nextCursor: data.pagination?.next,
      stats: {
        returnedCount: documents.length,
        namespace: data.namespace ?? ns,
        usage: data.usage,
      },
    };
  }

  /**
   * Hybrid search is not natively supported by Pinecone in a single call.
   * Falls back to dense-only query. For true hybrid search, use Postgres
   * or Qdrant backends which support server-side RRF fusion.
   */
  async hybridSearch(
    collectionName: string,
    queryEmbedding: number[],
    _queryText: string,
    options?: QueryOptions & { alpha?: number },
  ): Promise<QueryResult> {
    const sparseVector = this._normalizeSparseVector(
      options?.customParams?.sparseVector ?? options?.customParams?.sparseValues,
    );
    if (!sparseVector) {
      return this.query(collectionName, queryEmbedding, options);
    }

    const ns = collectionName || this.config.namespace || '';
    const topK = options?.topK ?? 10;
    const alphaRaw = typeof options?.alpha === 'number' ? options.alpha : 0.7;
    const alpha = Number.isFinite(alphaRaw) ? Math.max(0, Math.min(1, alphaRaw)) : 0.7;

    const body: Record<string, unknown> = {
      vector: queryEmbedding.map((value) => value * alpha),
      sparseVector: {
        indices: sparseVector.indices,
        values: sparseVector.values.map((value) => value * (1 - alpha)),
      },
      topK,
      namespace: ns,
      includeMetadata: options?.includeMetadata !== false,
      includeValues: options?.includeEmbedding ?? false,
    };

    if (options?.filter) {
      body.filter = this._buildPineconeFilter(checkMetadataFilter(options.filter, 'PineconeVectorStore'));
      if (body.filter === null) return { documents: [] };
    }

    await this._ensureInit();
    const res = await this._fetchWithRetry('/query', {
      method: 'POST',
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Pinecone query failed (${res.status}): ${text}`);
    }

    const data = await res.json() as {
      matches?: Array<{
        id: string;
        score?: number;
        values?: number[];
        metadata?: Record<string, unknown>;
      }>;
    };

    const documents: RetrievedVectorDocument[] = (data.matches ?? []).map(m => {
      const doc: RetrievedVectorDocument = {
        id: m.id,
        similarityScore: m.score ?? 0,
        embedding: m.values ?? [],
      };
      if (m.metadata && options?.includeMetadata !== false) {
        doc.metadata = m.metadata as Record<string, MetadataValue>;
      }
      return doc;
    });

    return {
      documents,
      queryId: `pinecone-hybrid-${Date.now()}`,
      stats: {
        totalCandidates: documents.length,
        filteredCandidates: documents.length,
        returnedCount: documents.length,
        alpha,
      },
    };
  }

  // =========================================================================
  // Delete
  // =========================================================================

  /** Delete by id, by filter or by namespace. */
  async delete(
    collectionName: string,
    ids?: string[],
    options?: DeleteOptions,
  ): Promise<DeleteResult> {
    const ns = collectionName || this.config.namespace || '';
    const hasIds = Boolean(ids && ids.length > 0);
    const supplied = checkMetadataFilter(options?.filter, 'PineconeVectorStore');
    const hasDeleteAll = options?.deleteAll === true;

    if ((hasIds && supplied) || (hasDeleteAll && hasIds) || (hasDeleteAll && supplied)) {
      throw new Error(
        'Pinecone delete options are mutually exclusive: use exactly one of ids, filter, or deleteAll.',
      );
    }

    const filter = this._buildPineconeFilter(supplied);
    if (!hasIds && !hasDeleteAll && !filter) return { deletedCount: 0 };

    await this._ensureInit();
    if (hasDeleteAll) {
      await this._fetchWithRetry('/vectors/delete', {
        method: 'POST',
        body: JSON.stringify({ deleteAll: true, namespace: ns }),
      });
      return { deletedCount: -1 }; // Pinecone doesn't return count on deleteAll.
    }

    if (hasIds && ids) {
      // Pinecone supports up to 1000 IDs per delete.
      const batchSize = 1000;
      let deleted = 0;
      for (let i = 0; i < ids.length; i += batchSize) {
        const batch = ids.slice(i, i + batchSize);
        const res = await this._fetchWithRetry('/vectors/delete', {
          method: 'POST',
          body: JSON.stringify({ ids: batch, namespace: ns }),
        });
        if (res.ok) deleted += batch.length;
      }
      return { deletedCount: deleted };
    }

    if (filter) {
      const res = await this._fetchWithRetry('/vectors/delete', {
        method: 'POST',
        body: JSON.stringify({
          namespace: ns,
          filter,
        }),
      });

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Pinecone delete failed (${res.status}): ${text}`);
      }

      return { deletedCount: -1 };
    }

    return { deletedCount: 0 };
  }

  // =========================================================================
  // Internals
  // =========================================================================

  /** Ensure initialization before operations. */
  private async _ensureInit(): Promise<void> {
    if (!this.isInitialized) await this.initialize();
  }

  /**
   * Make a fetch request to the Pinecone Data Plane API.
   * Automatically sets API version, API key, and Content-Type headers.
   */
  private async _fetch(
    path: string,
    init: { method: string; body?: string },
  ): Promise<Response> {
    const url = `${trimEnd(this.config.indexHost, '/')}${path}`;
    return fetch(url, {
      method: init.method,
      headers: {
        'Api-Key': this.config.apiKey,
        'Content-Type': 'application/json',
        'X-Pinecone-Api-Version': this.config.apiVersion ?? DEFAULT_PINECONE_API_VERSION,
      },
      body: init.body,
    });
  }

  /**
   * Retry transient Pinecone failures with exponential backoff.
   */
  private async _fetchWithRetry(
    path: string,
    init: { method: string; body?: string },
  ): Promise<Response> {
    for (let attempt = 0; attempt <= DEFAULT_PINECONE_MAX_RETRIES; attempt += 1) {
      try {
        const response = await this._fetch(path, init);
        if (response.ok) {
          return response;
        }

        if (attempt < DEFAULT_PINECONE_MAX_RETRIES && this._isRetryableStatus(response.status)) {
          await wait(this._computeRetryDelayMs(attempt, response));
          continue;
        }

        return response;
      } catch (error) {
        if (attempt >= DEFAULT_PINECONE_MAX_RETRIES) {
          throw error;
        }

        await wait(this._computeRetryDelayMs(attempt));
      }
    }

    throw new Error('Pinecone request failed after retry attempts were exhausted.');
  }

  private _isRetryableStatus(status: number): boolean {
    return RETRYABLE_PINECONE_STATUSES.has(status);
  }

  private _computeRetryDelayMs(attempt: number, response?: { headers?: unknown }): number {
    const retryAfterMs = this._readRetryAfterMs(response);
    if (retryAfterMs !== undefined) {
      return Math.min(DEFAULT_PINECONE_MAX_RETRY_DELAY_MS, Math.max(1, retryAfterMs));
    }

    const rawDelay = DEFAULT_PINECONE_RETRY_DELAY_MS * 2 ** attempt;
    return Math.min(DEFAULT_PINECONE_MAX_RETRY_DELAY_MS, rawDelay);
  }

  private _readRetryAfterMs(response?: { headers?: unknown }): number | undefined {
    const headers = response?.headers as { get?: (name: string) => string | null } | undefined;
    if (!headers || typeof headers.get !== 'function') {
      return undefined;
    }

    const raw = headers.get('Retry-After') ?? headers.get('retry-after');
    if (!raw) {
      return undefined;
    }

    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return seconds * 1000;
    }

    const dateMs = Date.parse(raw);
    if (Number.isFinite(dateMs)) {
      return Math.max(0, dateMs - Date.now());
    }

    return undefined;
  }

  /**
   * Flatten metadata to Pinecone-compatible format.
   * Pinecone metadata values must be string, number, boolean, or string[].
   * Complex objects are JSON-stringified.
   */
  private _flattenMetadata(
    metadata: Record<string, MetadataValue>,
  ): Record<string, string | number | boolean | string[]> {
    const flat: Record<string, string | number | boolean | string[]> = {};
    for (const [key, val] of Object.entries(metadata)) {
      if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
        flat[key] = val;
      } else if (Array.isArray(val)) {
        flat[key] = val.map(String);
      } else {
        flat[key] = JSON.stringify(val);
      }
    }
    return flat;
  }

  private _normalizeSparseVector(
    input: unknown,
  ): { indices: number[]; values: number[] } | undefined {
    if (!input || typeof input !== 'object') {
      return undefined;
    }

    const candidate = input as { indices?: unknown; values?: unknown };
    const indices = Array.isArray(candidate.indices)
      ? candidate.indices.filter((value): value is number => typeof value === 'number' && Number.isInteger(value))
      : [];
    const values = Array.isArray(candidate.values)
      ? candidate.values.filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
      : [];

    if (indices.length === 0 || indices.length !== values.length) {
      return undefined;
    }

    return { indices, values };
  }

  private _readSparseVectorsById(
    customParams?: Record<string, unknown>,
  ): Record<string, { indices: number[]; values: number[] }> | undefined {
    if (!customParams || typeof customParams !== 'object') {
      return undefined;
    }

    const source = customParams.sparseVectorsById;
    if (!source || typeof source !== 'object') {
      return undefined;
    }

    const parsedEntries = Object.entries(source as Record<string, unknown>)
      .map(([id, sparseVector]) => [id, this._normalizeSparseVector(sparseVector)] as const)
      .filter(
        (entry): entry is readonly [string, { indices: number[]; values: number[] }] =>
          Boolean(entry[1]),
      );

    return parsedEntries.length > 0 ? Object.fromEntries(parsedEntries) : undefined;
  }

  /**
   * Equality matches any element in a list. Each required element needs its own equality.
   * Return null when no document can match and undefined when there is no condition to send.
   * @see https://docs.pinecone.io/guides/search/filter-by-metadata
   */
  private _buildPineconeFilter(
    filter: MetadataFilter | undefined,
  ): Record<string, unknown> | null | undefined {
    if (!filter) return undefined;
    const conditions: Record<string, unknown>[] = [];
    const presence: Record<string, unknown>[] = [];
    let emptyIn = false;

    for (const [field, condition] of Object.entries(filter)) {
      const unsupported = (op: string) =>
        new Error(`PineconeVectorStore: '${op}' on the metadata key '${field}' cannot be sent to Pinecone`);
      const scalar = (op: string, value: unknown) => {
        if (typeof value !== 'string' && typeof value !== 'boolean' && !Number.isFinite(value)) throw unsupported(op);
        return value;
      };
      // Direct scalar match (implicit $eq).
      if (typeof condition !== 'object' || condition === null) {
        conditions.push({ [field]: { $eq: scalar('$eq', condition) } });
        continue;
      }

      if (condition.$textSearch !== undefined) throw unsupported('$textSearch');
      const fieldConditions: Record<string, unknown> = {};
      for (const op of ['$eq', '$ne', '$gt', '$gte', '$lt', '$lte'] as const) {
        if (condition[op] !== undefined) fieldConditions[op] = scalar(op, condition[op]);
      }
      for (const op of ['$in', '$nin'] as const) {
        const values = condition[op];
        if (values === undefined) continue;
        if (values.length === 0) {
          if (op === '$in') emptyIn = true;
          continue;
        }
        fieldConditions[op] = Array.from(values, (value) => {
          if (typeof value !== 'string' && !Number.isFinite(value)) throw unsupported(op);
          return value;
        });
      }
      if (condition.$exists !== undefined) {
        if (typeof condition.$exists !== 'boolean') throw unsupported('$exists');
        fieldConditions.$exists = condition.$exists;
      }
      if (Object.keys(fieldConditions).length > 0) {
        conditions.push({ [field]: fieldConditions });
      }
      // Upsert stores every list element as text.
      if (condition.$contains !== undefined) {
        conditions.push({ [field]: { $eq: String(scalar('$contains', condition.$contains)) } });
      }
      for (const value of condition.$all ?? []) conditions.push({ [field]: { $eq: String(scalar('$all', value)) } });
      // With no values, $all and $nin ask only that the field is there.
      if ((condition.$all?.length === 0 || condition.$nin?.length === 0) && condition.$exists !== true) {
        presence.push({ [field]: { $exists: true } });
      }
    }

    if (emptyIn) return null;
    // Alone they are left out, so a delete by an empty list removes nothing.
    if (conditions.length > 0) conditions.push(...presence);
    // Pinecone joins several conditions under $and.
    return conditions.length > 1 ? { $and: conditions } : conditions[0];
  }
}
