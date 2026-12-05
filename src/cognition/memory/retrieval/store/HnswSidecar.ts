/**
 * @fileoverview Memory-specific HNSW sidecar adapter.
 * @module memory/store/HnswSidecar
 *
 * Thin compatibility wrapper around the canonical {@link HnswIndexSidecar}
 * from `rag/vector-search/`. Preserves the Memory subsystem's constructor-based
 * API (sqlitePath, autoThreshold, etc.) and delegates to the shared implementation.
 *
 * New code should use `HnswIndexSidecar` from `rag/vector-search/` directly.
 *
 * @see rag/vector-search/HnswIndexSidecar for the canonical implementation
 */

import { createHash } from 'node:crypto';
import { existsSync, rmSync, unlinkSync } from 'node:fs';
import { access, readFile } from 'node:fs/promises';
import { basename, join, dirname } from 'node:path';
import { HnswIndexSidecar } from '../../../rag/vector-search/HnswIndexSidecar.js';
import type { SqlHnswIndexStorage } from '../../../rag/vector-search/SqlHnswIndexStorage.js';

// ---------------------------------------------------------------------------
// Types (kept for backward compatibility)
// ---------------------------------------------------------------------------

/** Configuration for the memory-specific HNSW sidecar wrapper. */
export interface HnswSidecarConfig {
  /** Path to brain.sqlite — the HNSW files are written in the same directory. */
  sqlitePath: string;
  /**
   * The brain whose vectors the index holds. A database can hold several
   * brains and a directory several databases, so with a brain id the index is
   * `<database file name>.<digest>.hnsw`, the digest a SHA-256 of the
   * database file name and the brain id: no two brains or databases share an
   * index file. Without one the index is `brain.hnsw`, one per directory.
   */
  brainId?: string;
  /** Physical table prefix of the indexed Brain. */
  tablePrefix?: string;
  /** Embedding dimensions. */
  dimensions: number;
  /** Auto-build threshold. Below this count, brute-force is used. @default 1000 */
  autoThreshold?: number;
  /** HNSW M parameter (connections per node). @default 16 */
  m?: number;
  /** HNSW efConstruction (build quality). @default 200 */
  efConstruction?: number;
  /** HNSW efSearch (query quality). @default 50 */
  efSearch?: number;
}

type SqlSidecarConfig = Omit<HnswSidecarConfig, 'sqlitePath' | 'brainId' | 'tablePrefix'> & {
  snapshotStorage: SqlHnswIndexStorage;
};

/** Result from a KNN query. */
export interface HnswQueryResult {
  /** Trace ID. */
  id: string;
  /** Distance from query vector (lower = closer for cosine distance). */
  distance: number;
}

/**
 * The index file for `config`: per database file and brain when the config
 * names a brain, `brain.hnsw` in the database's directory otherwise.
 *
 * The digest keeps brain ids of any spelling apart, including ones that differ
 * only in case on a file system that ignores case, or that hold a path
 * separator; the database file name is repeated in front, with characters
 * outside `[A-Za-z0-9._-]` replaced, so a reader can tell which file an index
 * belongs to.
 *
 * @internal
 */
export function hnswIndexPath(config: Pick<HnswSidecarConfig, 'sqlitePath' | 'brainId' | 'tablePrefix'>): string {
  const directory = dirname(config.sqlitePath);
  if (config.brainId === undefined) return join(directory, 'brain.hnsw');
  const databaseFile = basename(config.sqlitePath);
  const digest = createHash('sha256')
    .update(config.tablePrefix
      ? JSON.stringify([databaseFile, config.brainId, config.tablePrefix])
      : `${databaseFile}\u0000${config.brainId}`, 'utf8')
    .digest('hex')
    .slice(0, 32);
  return join(directory, `${databaseFile.replace(/[^A-Za-z0-9._-]/g, '_')}.${digest}.hnsw`);
}

/**
 * Removes the index file and label map that {@link hnswIndexPath} names for `config`, when present.
 *
 * @returns Whether either file existed.
 * @throws When a file exists and cannot be removed.
 * @internal
 */
export function removeHnswFiles(config: Pick<HnswSidecarConfig, 'sqlitePath' | 'brainId' | 'tablePrefix'>): boolean {
  const indexPath = hnswIndexPath(config);
  const mapPath = `${indexPath}.map.json`;
  const existed = existsSync(indexPath) || existsSync(mapPath);
  rmSync(indexPath, { force: true });
  rmSync(mapPath, { force: true });
  return existed;
}

/** Reads the ids in an older directory-wide index, when both cache files exist. */
export async function legacyHnswIds(sqlitePath: string): Promise<string[]> {
  const index = hnswIndexPath({ sqlitePath });
  try {
    await access(index);
    const map = JSON.parse(await readFile(`${index}.map.json`, 'utf8')) as { entries?: unknown };
    if (!Array.isArray(map.entries)) return [];
    const ids: string[] = [];
    for (const entry of map.entries) {
      if (!Array.isArray(entry) || typeof entry[0] !== 'number' || typeof entry[1] !== 'string') return [];
      ids.push(entry[1]);
    }
    return ids;
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// HnswSidecar — thin adapter over HnswIndexSidecar
// ---------------------------------------------------------------------------

/**
 * Memory-specific HNSW sidecar that wraps the canonical {@link HnswIndexSidecar}.
 *
 * Maintains the original constructor-based API expected by `Memory` facade
 * and `Brain` consumers, while delegating all index operations to the
 * shared RAG implementation.
 */
export class HnswSidecar {
  private _delegate: HnswIndexSidecar;
  private readonly storage: { indexPath: string; mapPath: string } | { snapshotStorage: SqlHnswIndexStorage };
  private readonly _config: Required<Omit<SqlSidecarConfig, 'snapshotStorage'>>;

  constructor(config: HnswSidecarConfig | SqlSidecarConfig) {
    this._config = {
      autoThreshold: 1000,
      m: 16,
      efConstruction: 200,
      efSearch: 50,
      ...config,
    };
    if ('snapshotStorage' in config) {
      this.storage = { snapshotStorage: config.snapshotStorage };
    } else {
      const indexPath = hnswIndexPath(config);
      this.storage = { indexPath, mapPath: indexPath + '.map.json' };
    }
    this._delegate = new HnswIndexSidecar();
  }

  /** Whether the HNSW index is currently active and queryable. */
  get isActive(): boolean {
    return this._delegate.isActive();
  }

  /** Whether the native index codec is available to load or build the cache. */
  get isAvailable(): boolean {
    return this._delegate.isAvailable();
  }

  /** Whether an existing SQL snapshot needs repair from the live vectors. */
  get needsRebuild(): boolean {
    return this._delegate.needsRebuild();
  }

  /** Number of vectors currently indexed. */
  get size(): number {
    return this._delegate.getStats().vectorCount;
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  /**
   * Initialize the sidecar. Loads existing index from disk if present.
   * If hnswlib-node is not installed, silently stays inactive.
   */
  async init(): Promise<void> {
    await this._delegate.initialize({
      ...this.storage,
      dimensions: this._config.dimensions,
      metric: 'cosine',
      activationThreshold: this._config.autoThreshold,
      hnswM: this._config.m,
      hnswEfConstruction: this._config.efConstruction,
      hnswEfSearch: this._config.efSearch,
    });
  }

  /**
   * Add a vector to the index. If below threshold, does nothing.
   * If threshold is crossed, caller should call rebuildFromData().
   *
   * @param traceId    - The trace ID to associate with this vector.
   * @param embedding  - The embedding vector.
   * @param _totalCount - Current total trace count (unused, kept for API compat).
   */
  async add(traceId: string, embedding: number[], _totalCount: number): Promise<void> {
    await this._delegate.add(traceId, embedding);
  }

  /**
   * Query the HNSW index for top-K nearest neighbors.
   * Returns trace IDs sorted by distance (closest first).
   *
   * @param embedding - Query vector.
   * @param topK      - Number of results to return.
   * @returns Array of { id, distance } sorted by distance ascending.
   */
  query(embedding: number[], topK: number): HnswQueryResult[] {
    /* Synchronous wrapper — HnswIndexSidecar.search() is async but the
       underlying hnswlib-node searchKnn is synchronous, so we call it
       via a blocking pattern for backward compatibility. We convert the
       score-based results back to distance-based results. */

    // We need synchronous access, but the delegate is async. Since the
    // underlying hnswlib-node operations are synchronous, we access
    // the delegate's internal state directly for search. To maintain
    // the sync API, we perform the search synchronously by calling
    // the delegate's search and using a workaround.
    // Instead, we return empty if not active and do a direct sync call.
    if (!this._delegate.isActive()) return [];

    // Use a sync approach: we know the delegate wraps hnswlib-node which
    // is synchronous under the hood. We'll collect results asynchronously
    // but since this is called from sync code, we need a different approach.
    // The simplest backward-compatible fix is to cache results. However,
    // looking at usage in Memory.ts, query() is always called within an
    // async context. We'll return via a promise-like pattern.

    // Actually, re-examining: the delegate's search() returns a Promise,
    // but the original HnswSidecar.query() was synchronous. The underlying
    // hnswlib-node searchKnn IS synchronous. The delegate just wraps it
    // in async. We need to keep this sync for backward compatibility.
    // Solution: access the delegate's internal index directly since both
    // implementations use the same hnswlib-node API.
    const stats = this._delegate.getStats();
    if (stats.vectorCount === 0) return [];

    // For backward compat, perform the search via the async delegate
    // and return a placeholder. But this breaks the sync contract.
    // Better solution: keep the original sync search logic here.
    return this._syncQuery(embedding, topK);
  }

  /**
   * Remove a trace from the index by marking its label as deleted.
   * HNSW doesn't support true deletion — cleaned up on rebuild.
   *
   * @param traceId - The trace ID to remove.
   */
  remove(traceId: string): void {
    // Fire-and-forget since original was sync
    void this._delegate.remove(traceId);
  }

  /**
   * Rebuild the entire index from a set of id/embedding pairs.
   * Called on first threshold crossing or when the index file is missing/corrupt.
   * Filters out dimension-mismatched vectors before delegating.
   *
   * @param data - Array of { id, embedding } to index.
   */
  async rebuildFromData(data: { id: string; embedding: number[] }[]): Promise<void> {
    if (data.length === 0) return;
    // Filter out dimension-mismatched vectors (feature from original impl)
    const dim = this._config.dimensions;
    const filtered = data.filter(item => item.embedding.length === dim);
    await this._delegate.rebuildFromData(filtered);
  }

  /**
   * Writes the index again from the vectors given, and from nothing else: the index held in memory is dropped
   * unsaved and the index files are removed first, so a vector that is not in `data` is in no file afterwards. A
   * delete only marks a vector in the index, which keeps its numbers until the index is written again. With no
   * vector left the files stay removed.
   *
   * Pass a function that reads the vectors for a SQL snapshot: the snapshot's generation is read before it, and the
   * snapshot is cleared only while that generation holds, so an erasure another instance finishes between the read and
   * the clear sends the rewrite back to read the vectors again, and a vector it deleted is not written back. The
   * rebuilt index saves only under the generation that clear opened.
   *
   * Vectors of another dimension than the configured one are left out, as {@link rebuildFromData} leaves them out.
   *
   * @param data - Every vector the index is to hold, or a function that reads them.
   * @returns How many vectors the index holds: 0 where `hnswlib-node` is not installed, and then no file is written.
   * @throws When an index file cannot be removed, when the snapshot kept changing through five reads, or when the
   *   rebuilt index did not save.
   */
  async rewrite(
    data: { id: string; embedding: number[] }[] | (() => Promise<{ id: string; embedding: number[] }[]>),
  ): Promise<{ vectors: number }> {
    const dim = this._config.dimensions;
    const read = typeof data === 'function' ? data : async () => data;
    let vectors: { id: string; embedding: number[] }[] = [];
    let generation: string | undefined;
    // Keep the initialized delegate if removal fails, so later adds and threshold rebuilds still work. The caller
    // receives the failure and can retry erasure once the file is writable.
    if ('snapshotStorage' in this.storage) {
      const storage = this.storage.snapshotStorage;
      for (let attempt = 1; ; attempt++) {
        const observed = await storage.readGeneration();
        vectors = await read();
        const opened = await storage.clearFrom(observed);
        if (opened !== null) {
          generation = opened;
          break;
        }
        if (attempt === 5) throw new Error('HnswSidecar: the vector snapshot kept changing while it was rewritten');
      }
    } else {
      vectors = await read();
      rmSync(this.storage.indexPath, { force: true });
      rmSync(this.storage.mapPath, { force: true });
    }
    const filtered = vectors.filter((item) => item.embedding.length === dim);
    this._delegate.discard();
    this._delegate = new HnswIndexSidecar();
    await this.init();
    // What the open loaded is dropped: another instance may have saved since this rewrite's clear, and the index
    // holds only the vectors this rewrite read.
    this._delegate.discard();
    if (generation !== undefined) this._delegate.useSnapshotGeneration(generation);
    if (filtered.length === 0) return { vectors: 0 };
    await this._delegate.rebuildFromData(filtered);
    if (this._delegate.hasUnsavedChanges()) throw new Error('HnswSidecar: the rebuilt vector index did not save');
    return { vectors: this._delegate.getStats().vectorCount };
  }

  /** The ids of the traces the index holds. */
  ids(): string[] {
    return this._delegate.ids();
  }

  /**
   * Adds the vectors of traces the index lacks, as a store's open does for the traces stored after the last save, and
   * then saves the index once, so the next load holds them. A vector of another dimension is skipped, as a rewrite
   * skips it.
   *
   * @returns How many vectors it added.
   */
  async addMissing(items: { id: string; embedding: number[] }[]): Promise<number> {
    const dim = this._config.dimensions;
    let added = 0;
    for (const item of items) {
      if (item.embedding.length !== dim) continue;
      await this._delegate.add(item.id, item.embedding);
      added += 1;
    }
    if (added > 0) await this._delegate.save();
    return added;
  }

  /**
   * Persist index and label map to disk.
   * Called after rebuildFromData() and periodically after adds.
   */
  saveToDisk(): void {
    void this._delegate.save();
  }

  /** Deactivates the index and removes its files or returns the pending SQL erasure. */
  destroy(): void | Promise<void> {
    this._delegate.discard();
    if ('snapshotStorage' in this.storage) {
      return this.storage.snapshotStorage.clear();
    }
    try {
      if (existsSync(this.storage.indexPath)) unlinkSync(this.storage.indexPath);
      if (existsSync(this.storage.mapPath)) unlinkSync(this.storage.mapPath);
    } catch {
      // Best effort cleanup
    }
  }

  // ---------------------------------------------------------------------------
  // Internal — sync query for backward compatibility
  // ---------------------------------------------------------------------------

  /**
   * Synchronous query that accesses the delegate's internal index.
   * This is needed because the original HnswSidecar.query() was synchronous,
   * and Memory.ts calls it in a synchronous context within an async function.
   */
  private _syncQuery(embedding: number[], topK: number): HnswQueryResult[] {
    // Access the delegate's internals for sync search. The delegate stores
    // its state in private fields; we use a type assertion to reach them.
    const delegate = this._delegate as any;
    const index = delegate.index;
    const labelToId: Map<number, string> = delegate.labelToId;

    if (!index || labelToId.size === 0) return [];

    // A removal waiting for a save has left the maps but not yet the graph: ask for enough neighbours past it.
    const k = this._delegate.searchWidth(topK);
    try {
      const result = index.searchKnn(embedding, k);
      const hits: HnswQueryResult[] = [];

      for (let i = 0; i < result.neighbors.length; i++) {
        const label = result.neighbors[i];
        const id = labelToId.get(label);
        if (id) {
          hits.push({ id, distance: result.distances[i] });
        }
      }

      return hits.slice(0, topK);
    } catch {
      return [];
    }
  }
}
