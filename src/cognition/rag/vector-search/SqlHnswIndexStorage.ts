import type { StorageAdapter } from '@framers/sql-storage-adapter';
import { initializeStorageTables } from '../../../core/storage/tableInitialization.js';
import { sha256Hex } from '../../../core/utils/sha256.js';
import { uuidv4 } from '../../../core/utils/uuid.js';
import { hasBrainMarker } from '../../memory/retrieval/store/brain-tables.js';
import { retryLostCreate } from '../../memory/retrieval/store/migrations/lost-create.js';

/** A binary index and its matching label map. The indexed vector rows remain authoritative. */
export interface HnswIndexSnapshot {
  bytes: Uint8Array;
  labelMap: string;
}

/** Store one derived HNSW index in the caller's SQLite database or PostgreSQL schema. */
export class SqlHnswIndexStorage {
  private readonly table: 'agentos_brain_hnsw' | 'agentos_rag_hnsw';
  private readonly key: string;
  private opening?: Promise<void>;

  constructor(
    private readonly adapter: StorageAdapter,
    family: 'brain' | 'rag',
    key: string,
  ) {
    this.table = family === 'brain' ? 'agentos_brain_hnsw' : 'agentos_rag_hnsw';
    this.key = sha256Hex(key);
  }

  private ensureTable(): Promise<void> {
    const bytesType = this.adapter.kind.includes('postgres') ? 'BYTEA' : 'BLOB';
    this.opening ??= initializeStorageTables(this.adapter, () => retryLostCreate(() => this.adapter.exec(`
      CREATE TABLE IF NOT EXISTS ${this.table} (
        index_key TEXT PRIMARY KEY,
        generation TEXT NOT NULL,
        index_bytes ${bytesType},
        label_map TEXT,
        CHECK ((index_bytes IS NULL) = (label_map IS NULL))
      )
    `))).catch((error: unknown) => {
      this.opening = undefined;
      throw error;
    });
    return this.opening;
  }

  /** Reads the generation and optional payload. An absent row has generation `initial`. */
  async read(): Promise<{ generation: string; snapshot: HnswIndexSnapshot | null }> {
    await this.ensureTable();
    const row = await this.adapter.get<{ generation: string; index_bytes: Uint8Array | null; label_map: string | null }>(
      `SELECT generation, index_bytes, label_map FROM ${this.table} WHERE index_key = ?`,
      [this.key],
    );
    return {
      generation: row?.generation ?? 'initial',
      snapshot: row?.index_bytes != null && row.label_map != null
        ? { bytes: row.index_bytes, labelMap: row.label_map }
        : null,
    };
  }

  /** Reads only the generation, returning `initial` for an absent row. */
  async readGeneration(): Promise<string> {
    await this.ensureTable();
    const row = await this.adapter.get<{ generation: string }>(
      `SELECT generation FROM ${this.table} WHERE index_key = ?`,
      [this.key],
    );
    return row?.generation ?? 'initial';
  }

  /** Returns whether the snapshot was written to the generation the writer opened. */
  async write(generation: string, snapshot: HnswIndexSnapshot): Promise<boolean> {
    await this.ensureTable();
    const result = await this.adapter.run(
      `INSERT INTO ${this.table} (index_key, generation, index_bytes, label_map) VALUES (?, ?, ?, ?)
       ON CONFLICT (index_key) DO UPDATE SET index_bytes = excluded.index_bytes, label_map = excluded.label_map
       WHERE ${this.table}.generation = excluded.generation`,
      [this.key, generation, snapshot.bytes, snapshot.labelMap],
    );
    return result.changes > 0;
  }

  /** Removes the payload and invalidates saves from sidecars opened before removal. */
  async clear(): Promise<void> {
    await this.ensureTable();
    await this.adapter.run(
      `INSERT INTO ${this.table} (index_key, generation) VALUES (?, ?)
       ON CONFLICT (index_key) DO UPDATE SET generation = excluded.generation, index_bytes = NULL, label_map = NULL`,
      [this.key, uuidv4()],
    );
  }

  /** Clears the key when the snapshot table exists, returning whether that table was found. */
  async clearIfPresent(): Promise<boolean> {
    if (!await hasBrainMarker(this.adapter, this.table)) return false;
    await this.clear();
    return true;
  }
}
