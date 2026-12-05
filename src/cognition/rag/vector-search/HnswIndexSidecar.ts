/**
 * @fileoverview Shared HNSW index sidecar that sits alongside a SQLite database.
 * Provides O(log n) approximate nearest neighbor search via hnswlib-node,
 * with automatic activation at a configurable document count threshold
 * and graceful fallback when the native addon is unavailable.
 *
 * Used by both the RAG system (SqlVectorStore) and the Memory system (Brain).
 *
 * @module agentos/rag/vector-search/HnswIndexSidecar
 */

import * as fs from 'fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { errorFields } from '../../../core/logging/events.js';
import { createLogger } from '../../../core/logging/loggerFactory.js';
import type { SqlHnswIndexStorage } from './SqlHnswIndexStorage.js';
import type {
  HnswSidecarConfig,
  HnswSidecarStats,
  HnswSearchResult,
} from './types';

/** Selects SQL snapshot storage while keeping the file-based configuration usable. */
export type HnswSqlSidecarConfig = Omit<HnswSidecarConfig, 'indexPath'> & {
  snapshotStorage: SqlHnswIndexStorage;
  indexPath?: never;
};

type SidecarConfig = (HnswSidecarConfig & { snapshotStorage?: never }) | HnswSqlSidecarConfig;

async function withTemporaryIndex<T>(work: (file: string) => Promise<T>): Promise<T> {
  const directory = await fs.mkdtemp(join(tmpdir(), 'agentos-hnsw-'));
  try {
    return await work(join(directory, 'snapshot.hnsw'));
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

/** Default HNSW parameters matching the literature recommendations. */
const DEFAULTS = {
  activationThreshold: 1000,
  hnswM: 16,
  hnswEfConstruction: 200,
  hnswEfSearch: 50,
  capacityIncrement: 1000,
} as const;

/** hnswlib-node space type mapping. */
const METRIC_TO_SPACE: Record<string, string> = {
  cosine: 'cosine',
  euclidean: 'l2',
  dotproduct: 'ip',
};

/**
 * HNSW index sidecar — manages an hnswlib-node index file alongside
 * a primary data store (SQLite, etc.).
 *
 * The primary store remains the source of truth. The HNSW index is
 * rebuildable from it at any time. This sidecar handles:
 * - Dynamic import of hnswlib-node (graceful if missing)
 * - Auto-activation at document count threshold
 * - Auto-resize when capacity is reached
 * - Persistence to disk (.hnsw + .hnsw.map.json)
 * - Dirty tracking with explicit save()
 */
export class HnswIndexSidecar {
  private config!: SidecarConfig;
  private index: any = null;
  private hnswlib: any = null;

  /** Maps HNSW integer labels → document string IDs. */
  private labelToId: Map<number, string> = new Map();
  /** Maps document string IDs → HNSW integer labels. */
  private idToLabel: Map<string, number> = new Map();
  /** Next label to assign. */
  private nextLabel: number = 0;
  /** Current index capacity. */
  private capacity: number = 0;
  /** Whether index has unsaved changes. */
  private dirty: boolean = false;
  private revision = 0;
  private saving?: Promise<void>;
  /** Whether the last save's SQL snapshot write threw; {@link shutdown} then keeps the index for a retry. */
  private snapshotWriteFailed = false;
  private snapshotGeneration?: string;
  private unreadableSnapshot = false;
  /** Labels a removal took out of the maps whose mark in the graph waits for a save in progress. */
  private pendingDeletes = new Set<number>();
  /** Whether hnswlib-node was successfully imported. */
  private hnswAvailable: boolean = false;

  /* ---- Lifecycle ------------------------------------------------- */

  /**
   * Initialize the sidecar. Attempts to dynamically import hnswlib-node.
   * If the import fails, the sidecar stays inactive (brute-force fallback).
   * If an existing index file is found, it's loaded from disk.
   */
  async initialize(config: SidecarConfig): Promise<void> {
    this.snapshotGeneration = undefined;
    this.unreadableSnapshot = false;
    this.config = {
      ...config,
      activationThreshold: config.activationThreshold ?? DEFAULTS.activationThreshold,
      hnswM: config.hnswM ?? DEFAULTS.hnswM,
      hnswEfConstruction: config.hnswEfConstruction ?? DEFAULTS.hnswEfConstruction,
      hnswEfSearch: config.hnswEfSearch ?? DEFAULTS.hnswEfSearch,
    };

    try {
      this.hnswlib = await import('hnswlib-node');
      this.hnswAvailable = true;
    } catch {
      this.hnswAvailable = false;
      return;
    }

    /* Try loading the configured file or database snapshot. */
    await this.load();
  }

  /**
   * Persist and release the index.
   *
   * @throws When the SQL snapshot write threw: the index keeps its vectors and stays unsaved, so calling `shutdown()`
   *   again retries the save. A save the snapshot's generation refused, and a failed write of index files, are logged
   *   and the index is released.
   */
  async shutdown(): Promise<void> {
    if (this.dirty) {
      await this.save();
      if (this.snapshotWriteFailed) {
        throw new Error('HnswIndexSidecar: the index snapshot could not be written; the index stays for the next shutdown');
      }
    }
    this.discard();
  }

  /** Releases the index without persisting its vectors. */
  discard(): void {
    this.revision++;
    this.dirty = false;
    this.snapshotWriteFailed = false;
    this.index = null;
    this.pendingDeletes.clear();
    this.labelToId.clear();
    this.idToLabel.clear();
    this.nextLabel = 0;
    this.capacity = 0;
  }

  /* ---- State ----------------------------------------------------- */

  /** True when the index is loaded AND has vectors (above threshold or loaded from disk). */
  isActive(): boolean {
    return this.index !== null && this.labelToId.size > 0;
  }

  /** True when hnswlib-node was successfully imported. */
  isAvailable(): boolean {
    return this.hnswAvailable;
  }

  /** Whether the index holds changes its last save did not write. */
  hasUnsavedChanges(): boolean {
    return this.dirty;
  }

  /**
   * Whether the index is to be rebuilt from the authoritative rows: a stored snapshot could not be read, or its
   * generation could not be read, so no save can be accepted until a rebuild opens one.
   */
  needsRebuild(): boolean {
    return this.unreadableSnapshot;
  }

  /**
   * Checks for erasure by another instance without reading the binary payload: `stale` when the stored generation
   * differs from the one this index was opened under, `unknown` when the generation could not be read. An index whose
   * check is `unknown` keeps its vectors, unsaved ones included, for the next check.
   */
  async checkCurrent(): Promise<'current' | 'stale' | 'unknown'> {
    const storage = this.config.snapshotStorage;
    if (!storage) return 'current';
    let stored: string;
    try {
      stored = await storage.readGeneration();
    } catch (error) {
      createLogger('HnswIndexSidecar').warn('Could not check the derived HNSW index generation.', errorFields(error));
      return 'unknown';
    }
    return this.snapshotGeneration === stored ? 'current' : 'stale';
  }

  /** Whether {@link checkCurrent} confirms the generation; an unreadable generation is not current. */
  async isCurrent(): Promise<boolean> {
    return (await this.checkCurrent()) === 'current';
  }

  /**
   * Saves under `generation` from now on, as the writer that opened it by clearing the snapshot
   * ({@link SqlHnswIndexStorage.clearFrom}) after reading the generation and then its vectors. A clear by another
   * instance after that one makes the save fail.
   *
   * @internal
   */
  useSnapshotGeneration(generation: string): void {
    this.snapshotGeneration = generation;
    this.unreadableSnapshot = false;
  }

  /** The ids of the vectors the index holds, a removed one left out. */
  ids(): string[] {
    return [...this.idToLabel.keys()];
  }

  /** Get statistics about the sidecar. */
  getStats(): HnswSidecarStats {
    return {
      active: this.isActive(),
      available: this.hnswAvailable,
      vectorCount: this.labelToId.size,
      capacity: this.capacity,
      indexPath: this.config?.indexPath ?? '',
    };
  }

  /* ---- Operations ------------------------------------------------ */

  /**
   * Add a single vector. Auto-resizes if capacity is reached.
   * Does nothing if hnswlib is unavailable or the item is already indexed.
   */
  async add(id: string, embedding: number[]): Promise<void> {
    if (this.saving) await this.saving;
    if (!this.hnswAvailable) return;
    if (this.idToLabel.has(id)) return;

    if (!this.index) {
      /* Don't create index until threshold is crossed via rebuildFromData */
      return;
    }

    /* Auto-resize */
    if (this.nextLabel >= this.capacity) {
      this.capacity += DEFAULTS.capacityIncrement;
      this.index.resizeIndex(this.capacity);
    }

    const label = this.nextLabel++;
    this.index.addPoint(embedding, label);
    this.labelToId.set(label, id);
    this.idToLabel.set(id, label);
    this.markDirty();
  }

  /**
   * Add multiple vectors at once. More efficient than calling add() in a loop.
   */
  async addBatch(items: Array<{ id: string; embedding: number[] }>): Promise<void> {
    for (const item of items) {
      await this.add(item.id, item.embedding);
    }
  }

  /**
   * Upsert a single vector into an active index.
   * Replaces the previous vector when the ID already exists.
   */
  async upsert(id: string, embedding: number[]): Promise<void> {
    if (!this.hnswAvailable) return;

    if (this.idToLabel.has(id)) {
      await this.remove(id);
    }

    await this.add(id, embedding);
  }

  /**
   * Upsert multiple vectors, replacing existing IDs in place.
   */
  async upsertBatch(items: Array<{ id: string; embedding: number[] }>): Promise<void> {
    for (const item of items) {
      await this.upsert(item.id, item.embedding);
    }
  }

  /**
   * Soft-delete a vector by marking its label as deleted in the HNSW graph.
   */
  async remove(id: string): Promise<void> {
    const index = this.index;
    if (!index) return;
    const label = this.idToLabel.get(id);
    if (label === undefined) return;

    // The maps drop the id at once, so a search started after this call leaves it out, and a save in progress, whose
    // revision this changes, keeps the index dirty. The mark in the graph waits for that save, which reads the graph.
    this.labelToId.delete(label);
    this.idToLabel.delete(id);
    this.markDirty();
    if (!this.saving) {
      index.markDelete(label);
      return;
    }
    this.pendingDeletes.add(label);
    try {
      for (let saving = this.saveInProgress(); saving && this.index === index; saving = this.saveInProgress()) {
        await saving;
      }
    } finally {
      if (this.index === index && this.pendingDeletes.delete(label)) index.markDelete(label);
    }
  }

  /** The save running now, read afresh after each wait. */
  private saveInProgress(): Promise<void> | undefined {
    return this.saving;
  }

  /** How many neighbours to ask the graph for so that `topK` live ones can come back past pending removals. */
  searchWidth(topK: number): number {
    return Math.min(topK + this.pendingDeletes.size, this.labelToId.size + this.pendingDeletes.size);
  }

  /**
   * Soft-delete multiple vectors in one pass.
   */
  async removeBatch(ids: string[]): Promise<void> {
    for (const id of ids) {
      await this.remove(id);
    }
  }

  /**
   * Search for the top-K nearest neighbors.
   * Returns empty if the sidecar is inactive.
   */
  async search(query: number[], topK: number): Promise<HnswSearchResult[]> {
    if (!this.index || this.labelToId.size === 0) return [];

    const { neighbors, distances } = this.index.searchKnn(query, this.searchWidth(topK));

    const results: HnswSearchResult[] = [];
    for (let i = 0; i < neighbors.length; i++) {
      const label = neighbors[i];
      const id = this.labelToId.get(label);
      if (!id) continue;

      /* Convert distance to similarity score */
      let score: number;
      switch (this.config.metric) {
        case 'cosine':
          score = 1 - distances[i];
          break;
        case 'euclidean':
          score = -distances[i];
          break;
        case 'dotproduct':
          score = -distances[i];
          break;
        default:
          score = 1 - distances[i];
      }

      results.push({ id, score });
    }

    return results.sort((a, b) => b.score - a.score).slice(0, topK);
  }

  /**
   * Full rebuild of the HNSW index from source-of-truth data.
   * Called when the activation threshold is crossed or on manual rebuild.
   */
  async rebuildFromData(items: Array<{ id: string; embedding: number[] }>): Promise<void> {
    if (this.saving) await this.saving;
    if (!this.hnswAvailable || items.length === 0) return;

    const space = METRIC_TO_SPACE[this.config.metric] ?? 'cosine';
    this.capacity = items.length + DEFAULTS.capacityIncrement;

    const HierarchicalNSW = this.hnswlib.HierarchicalNSW ?? this.hnswlib.default?.HierarchicalNSW;
    this.index = new HierarchicalNSW(space, this.config.dimensions);
    this.index.initIndex(this.capacity, this.config.hnswM, this.config.hnswEfConstruction);
    this.index.setEf(this.config.hnswEfSearch!);

    this.labelToId.clear();
    this.idToLabel.clear();
    this.pendingDeletes.clear();
    this.nextLabel = 0;

    for (const item of items) {
      const label = this.nextLabel++;
      this.index.addPoint(item.embedding, label);
      this.labelToId.set(label, item.id);
      this.idToLabel.set(item.id, label);
    }

    this.markDirty();
    await this.save();
  }

  /* ---- Persistence ----------------------------------------------- */

  private markDirty(): void {
    this.revision++;
    this.dirty = true;
  }

  /** Saves a consistent binary and label map. A failed or superseded save keeps the index dirty. */
  async save(): Promise<void> {
    const save = (this.saving ?? Promise.resolve()).then(() => this.saveCurrent());
    this.saving = save;
    try {
      await save;
    } finally {
      if (this.saving === save) this.saving = undefined;
    }
  }

  private async saveCurrent(): Promise<void> {
    this.snapshotWriteFailed = false;
    const index = this.index;
    if (!index || !this.dirty) return;
    // No other graph operation runs here, so the removals that waited for an earlier save are marked before this
    // one writes the graph, and the written graph holds no point its label map leaves out.
    for (const label of this.pendingDeletes) index.markDelete(label);
    this.pendingDeletes.clear();
    const revision = this.revision;
    const { snapshotStorage, indexPath } = this.config;
    const labelMap = JSON.stringify({
      nextLabel: this.nextLabel,
      capacity: this.capacity,
      ...(snapshotStorage ? { dimensions: this.config.dimensions } : {}),
      entries: Array.from(this.labelToId.entries()),
    });

    try {
      if (snapshotStorage) {
        const generation = this.snapshotGeneration;
        if (generation === undefined) return;
        const written = await withTemporaryIndex(async (file) => {
          await index.writeIndex(file);
          const bytes = await fs.readFile(file);
          if (revision !== this.revision) return false;
          return snapshotStorage.write(generation, { bytes, labelMap });
        });
        if (!written) return;
      } else if (indexPath) {
        await index.writeIndex(indexPath);
        await fs.writeFile(`${indexPath}.map.json`, labelMap, 'utf8');
      }
      if (revision === this.revision) this.dirty = false;
    } catch (error) {
      if (snapshotStorage) this.snapshotWriteFailed = true;
      createLogger('HnswIndexSidecar').warn('Could not save the derived HNSW index.', errorFields(error));
    }
  }

  /** Loads the configured index snapshot. A missing or unreadable snapshot can be rebuilt from vector rows. */
  async load(): Promise<boolean> {
    if (!this.hnswAvailable) return false;
    const { snapshotStorage, indexPath } = this.config;
    const readIndex = async (file: string, labelMap: string): Promise<void> => {
      const { nextLabel, capacity, entries } = JSON.parse(labelMap) as {
        nextLabel: number;
        capacity: number;
        entries: Array<[number, string]>;
      };
      if (!Number.isSafeInteger(nextLabel) || !Number.isSafeInteger(capacity) || !Array.isArray(entries)) {
        throw new Error('Invalid HNSW label map.');
      }
      const space = METRIC_TO_SPACE[this.config.metric] ?? 'cosine';
      const HierarchicalNSW = this.hnswlib.HierarchicalNSW ?? this.hnswlib.default?.HierarchicalNSW;
      const index = new HierarchicalNSW(space, this.config.dimensions);
      if (await index.readIndex(file) === false) throw new Error('The HNSW snapshot could not be read.');
      index.setEf(this.config.hnswEfSearch!);
      this.labelToId = new Map(entries);
      this.idToLabel = new Map(entries.map(([label, id]) => [id, label]));
      this.pendingDeletes.clear();
      this.nextLabel = nextLabel;
      this.capacity = capacity;
      this.index = index;
      this.dirty = false;
    };

    try {
      if (snapshotStorage) {
        const { generation, snapshot } = await snapshotStorage.read();
        this.snapshotGeneration = generation;
        if (!snapshot) return false;
        this.unreadableSnapshot = true;
        if (JSON.parse(snapshot.labelMap).dimensions !== this.config.dimensions) return false;
        await withTemporaryIndex(async (file) => {
          await fs.writeFile(file, snapshot.bytes);
          await readIndex(file, snapshot.labelMap);
        });
        this.unreadableSnapshot = false;
      } else if (indexPath) {
        await fs.access(indexPath);
        const labelMap = await fs.readFile(`${indexPath}.map.json`, 'utf8');
        await readIndex(indexPath, labelMap);
      } else {
        return false;
      }
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        createLogger('HnswIndexSidecar').warn('Could not load the derived HNSW index.', errorFields(error));
      }
      // No generation was read, so no save can be accepted: a rebuild opens one.
      if (snapshotStorage && this.snapshotGeneration === undefined) this.unreadableSnapshot = true;
      return false;
    }
  }
}
