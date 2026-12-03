import { createPostgresAdapter, resolveStorageAdapter, type StorageAdapter } from '@framers/sql-storage-adapter';
import { isMissingTableError } from '../../../memory/retrieval/store/missingTable.js';
import {
  readScopeIdForms,
  SCOPE_ID_FORM_KEY,
  scopeIdOfMetadata,
  type BrainScopeIdForm,
} from '../../../memory/retrieval/store/scopeIdForm.js';
import type { IMigrationSource, IMigrationTarget } from '../types.js';

/** Known memory tables in dependency order. */
const MIGRATION_TABLES = [
  'brain_meta',
  'memory_traces',
  'knowledge_nodes',
  'knowledge_edges',
  'documents',
  'document_chunks',
  'document_images',
  'consolidation_log',
  'retrieval_feedback',
  'conversations',
  'messages',
];

function identifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** Opens a local migration database with the shared SQLite adapter. */
export async function openSqliteMigrationStorage(filePath: string, readOnly: boolean): Promise<StorageAdapter> {
  if (readOnly) {
    // sql.js saves its database image on close, even after a read-only workload.
    return resolveStorageAdapter({
      filePath,
      priority: ['better-sqlite3'],
      openOptions: { readOnly: true },
      quiet: true,
    });
  }
  const db = await resolveStorageAdapter({
    filePath,
    priority: ['better-sqlite3', 'sqljs'],
    openOptions: { foreignKeys: true },
    quiet: true,
  });
  try {
    await db.exec('PRAGMA journal_mode = WAL');
    return db;
  } catch (error) {
    await db.close().catch(() => undefined);
    throw error;
  }
}

/** Opens the migration's Postgres adapter and enables vector columns for targets. */
export async function openPostgresMigrationStorage(connectionString: string, target: boolean): Promise<StorageAdapter> {
  const db = createPostgresAdapter({ connectionString, max: 5 });
  try {
    await db.open();
    if (target) await db.exec('CREATE EXTENSION IF NOT EXISTS vector');
    return db;
  } catch (error) {
    await db.close().catch(() => undefined);
    throw error;
  }
}

/** A connection belongs to one migration source or target and opens on first use. */
class MigrationConnection {
  private connection?: Promise<StorageAdapter>;

  constructor(private readonly openStorage: () => Promise<StorageAdapter>) {}

  protected storage(): Promise<StorageAdapter> {
    this.connection ??= this.openStorage().catch((error: unknown) => {
      this.connection = undefined;
      throw error;
    });
    return this.connection;
  }

  async close(): Promise<void> {
    if (!this.connection) return;
    const db = await this.connection;
    await db.close();
    this.connection = undefined;
  }
}

/** Streams known migration tables from a SQLite or Postgres adapter. */
export class AdapterMigrationSource extends MigrationConnection implements IMigrationSource {
  async listTables(): Promise<string[]> {
    const db = await this.storage();
    const sql = db.kind === 'postgres'
      ? `SELECT table_name FROM information_schema.tables
         WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'`
      : "SELECT name AS table_name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'";
    const tables = new Set((await db.all<{ table_name: string }>(sql)).map((row) => row.table_name));
    return MIGRATION_TABLES.filter((table) => tables.has(table));
  }

  async countRows(table: string): Promise<number> {
    const db = await this.storage();
    const row = await db.get<{ c: number | string }>(`SELECT COUNT(*) AS c FROM ${identifier(table)}`);
    return Number(row?.c ?? 0);
  }

  async readBatch(table: string, offset: number, limit: number): Promise<Record<string, unknown>[]> {
    const db = await this.storage();
    return db.all<Record<string, unknown>>(`SELECT * FROM ${identifier(table)} LIMIT ? OFFSET ?`, [limit, offset]);
  }

  async scopeIdForms(): Promise<Map<string, BrainScopeIdForm>> {
    return readScopeIdForms(await this.storage());
  }
}

function targetColumnType(postgres: boolean, column: string, value: unknown): string {
  if (postgres && column.includes('embedding')) {
    if (value instanceof Uint8Array) return `vector(${value.byteLength / 4})`;
    if (Array.isArray(value)) return `vector(${value.length})`;
  }
  if (value instanceof Uint8Array) return postgres ? 'BYTEA' : 'BLOB';
  if (typeof value === 'number') {
    if (Number.isInteger(value)) return postgres ? 'BIGINT' : 'INTEGER';
    return postgres ? 'DOUBLE PRECISION' : 'REAL';
  }
  if (typeof value === 'boolean') return postgres ? 'BOOLEAN' : 'INTEGER';
  return postgres && typeof value === 'object' && value !== null ? 'JSONB' : 'TEXT';
}

function targetValue(postgres: boolean, column: string, value: unknown): unknown {
  if (value instanceof Uint8Array) {
    if (!postgres) return value;
    if (!column.includes('embedding')) return Buffer.from(value);
    const bytes = value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
    return `[${new Float32Array(bytes).join(',')}]`;
  }
  if (typeof value === 'boolean' && !postgres) return Number(value);
  if (typeof value === 'object' && value !== null) return JSON.stringify(value);
  return value;
}

/** Creates target tables and writes each batch in one shared adapter transaction. */
export class AdapterMigrationTarget extends MigrationConnection implements IMigrationTarget {
  private readonly createdTables = new Set<string>();
  private readonly columnsOf = new Map<string, Set<string>>();

  async ensureTable(table: string, sampleRow: Record<string, unknown>): Promise<void> {
    if (this.createdTables.has(table)) return;
    const db = await this.storage();
    const columns = Object.entries(sampleRow).map(([name, value]) =>
      `${identifier(name)} ${targetColumnType(db.kind === 'postgres', name, value)}`,
    );
    await db.exec(`CREATE TABLE IF NOT EXISTS ${identifier(table)} (${columns.join(', ')})`);
    this.createdTables.add(table);
  }

  async writeBatch(table: string, rows: Record<string, unknown>[]): Promise<number> {
    if (rows.length === 0) return 0;
    const db = await this.storage();
    const postgres = db.kind === 'postgres';
    const columns = Object.keys(rows[0]);
    const fillScopeId = table === 'memory_traces' && !columns.includes('scope_id')
      && await this.hasColumn(db, table, 'scope_id');
    if (fillScopeId) columns.push('scope_id');

    const verb = postgres ? 'INSERT' : 'INSERT OR REPLACE';
    const conflicts = postgres ? ' ON CONFLICT DO NOTHING' : '';
    const placeholders = columns.map(() => '?').join(', ');
    const sql = `${verb} INTO ${identifier(table)} (${columns.map(identifier).join(', ')}) VALUES (${placeholders})${conflicts}`;
    return db.transaction(async (trx) => {
      for (const row of rows) {
        const values = columns.map((column) => {
          const value = fillScopeId && column === 'scope_id' ? scopeIdOfMetadata(row.metadata) : row[column];
          return targetValue(postgres, column, value);
        });
        await trx.run(sql, values);
      }
      return rows.length;
    });
  }

  async scopeIdForms(brainIds?: readonly string[]): Promise<Map<string, BrainScopeIdForm>> {
    return readScopeIdForms(await this.storage(), brainIds);
  }

  async clearScopeIdForm(brainId: string): Promise<void> {
    const db = await this.storage();
    try {
      await db.run('DELETE FROM brain_meta WHERE brain_id = ? AND key = ?', [brainId, SCOPE_ID_FORM_KEY]);
    } catch (error) {
      if (!isMissingTableError(error)) throw error;
    }
  }

  private async hasColumn(db: StorageAdapter, table: string, column: string): Promise<boolean> {
    let columns = this.columnsOf.get(table);
    if (!columns) {
      const rows = db.kind === 'postgres'
        ? await db.all<{ name: string }>(
          'SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ?',
          [table],
        )
        : await db.all<{ name: string }>(`PRAGMA table_info(${identifier(table)})`);
      columns = new Set(rows.map((row) => row.name));
      this.columnsOf.set(table, columns);
    }
    return columns.has(column);
  }
}
