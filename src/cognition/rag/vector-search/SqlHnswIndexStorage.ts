import type { StorageAdapter } from '@framers/sql-storage-adapter';
import { initializeStorageTables } from '../../../core/storage/tableInitialization.js';
import { retryLostCreate } from '../../memory/retrieval/store/migrations/lost-create.js';

/** A binary index and its matching label map. The indexed vector rows remain authoritative. */
export interface HnswIndexSnapshot {
  bytes: Uint8Array;
  labelMap: string;
}

/** Store one derived HNSW index in the caller's SQLite database or PostgreSQL schema. */
export class SqlHnswIndexStorage {
  private readonly table: 'agentos_brain_hnsw' | 'agentos_rag_hnsw';
  private opening?: Promise<void>;

  constructor(
    private readonly adapter: StorageAdapter,
    family: 'brain' | 'rag',
    private readonly key: string,
  ) {
    this.table = family === 'brain' ? 'agentos_brain_hnsw' : 'agentos_rag_hnsw';
  }

  private ensureTable(): Promise<void> {
    const bytesType = this.adapter.kind.includes('postgres') ? 'BYTEA' : 'BLOB';
    this.opening ??= initializeStorageTables(this.adapter, () => retryLostCreate(() => this.adapter.exec(`
      CREATE TABLE IF NOT EXISTS ${this.table} (
        index_key TEXT PRIMARY KEY,
        index_bytes ${bytesType} NOT NULL,
        label_map TEXT NOT NULL
      )
    `))).catch((error: unknown) => {
      this.opening = undefined;
      throw error;
    });
    return this.opening;
  }

  async read(): Promise<HnswIndexSnapshot | null> {
    await this.ensureTable();
    const row = await this.adapter.get<{ index_bytes: Uint8Array; label_map: string }>(
      `SELECT index_bytes, label_map FROM ${this.table} WHERE index_key = ?`,
      [this.key],
    );
    return row ? { bytes: row.index_bytes, labelMap: row.label_map } : null;
  }

  async write(snapshot: HnswIndexSnapshot): Promise<void> {
    await this.ensureTable();
    await this.adapter.run(
      `INSERT INTO ${this.table} (index_key, index_bytes, label_map) VALUES (?, ?, ?)
       ON CONFLICT (index_key) DO UPDATE SET index_bytes = excluded.index_bytes, label_map = excluded.label_map`,
      [this.key, snapshot.bytes, snapshot.labelMap],
    );
  }

  async clear(): Promise<void> {
    await this.ensureTable();
    await this.adapter.run(`DELETE FROM ${this.table} WHERE index_key = ?`, [this.key]);
  }
}
