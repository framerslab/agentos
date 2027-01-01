import { createPostgresAdapter, resolveStorageAdapter, type StorageAdapter } from '@framers/sql-storage-adapter';
import { brainTableNames, resolveBrainTablePrefix, type BrainTableNames } from '../../../memory/retrieval/store/brain-tables.js';
import { reminderTableSql } from '../../../memory/retrieval/store/brain-schema.js';
import { writeReminderRow } from '../../../memory/retrieval/prospective/reminderRows.js';
import { ensureReminderColumns } from '../../../memory/retrieval/store/migrations/v2-to-v3.js';
import { isMissingTableError } from '../../../memory/retrieval/store/missingTable.js';
import {
  readScopeIdForms,
  SCOPE_ID_FORM_KEY,
  scopeIdOfMetadata,
  type BrainScopeIdForm,
  type ScopeIdFormTables,
} from '../../../memory/retrieval/store/scopeIdForm.js';
import type { IMigrationSource, IMigrationTarget } from '../types.js';

/** Known memory tables in dependency order. */
const MIGRATION_TABLES = [
  'brain_meta',
  'memory_traces',
  'prospective_items',
  'knowledge_nodes',
  'knowledge_edges',
  'documents',
  'document_chunks',
  'document_images',
  'consolidation_log',
  'retrieval_feedback',
  'conversations',
  'messages',
] as const;

function identifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** Opens a local migration database with the shared SQLite adapter. */
export async function openSqliteMigrationStorage(filePath: string, readOnly: boolean): Promise<StorageAdapter> {
  // The native adapter preserves read-only opens and journaled batch commits.
  const db = await resolveStorageAdapter({
    filePath,
    priority: ['better-sqlite3'],
    openOptions: readOnly ? { readOnly: true } : { foreignKeys: true },
    quiet: true,
  });
  if (readOnly) return db;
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
  private postgresSchema?: string;
  private resolvedTables?: BrainTableNames;

  constructor(private readonly openStorage: () => Promise<StorageAdapter>, private readonly tablePrefix?: string) {}

  protected storage(): Promise<StorageAdapter> {
    this.connection ??= this.openStorage().catch((error: unknown) => {
      this.connection = undefined;
      throw error;
    });
    return this.connection;
  }

  private async schema(db: StorageAdapter): Promise<string> {
    if (this.postgresSchema === undefined) {
      const active = await db.get<{ schema: string | null }>('SELECT current_schema() AS schema');
      if (!active?.schema) throw new Error('The Postgres migration connection has no active schema.');
      this.postgresSchema = active.schema;
    }
    return this.postgresSchema;
  }

  protected async tables(db: StorageAdapter): Promise<BrainTableNames> {
    this.resolvedTables ??= brainTableNames(await resolveBrainTablePrefix(db, this.tablePrefix));
    return this.resolvedTables;
  }

  protected async physicalName(db: StorageAdapter, table: string): Promise<string> {
    const names = await this.tables(db);
    return Object.prototype.hasOwnProperty.call(names, table) ? names[table as keyof BrainTableNames] : table;
  }

  protected async tableName(db: StorageAdapter, table: string): Promise<string> {
    const name = identifier(await this.physicalName(db, table));
    return db.kind === 'postgres' ? `${identifier(await this.schema(db))}.${name}` : name;
  }

  protected async scopeTables(db: StorageAdapter): Promise<ScopeIdFormTables> {
    const names = await this.tables(db);
    if (db.kind !== 'postgres') return names;
    const schema = identifier(await this.schema(db));
    return {
      brain_meta: `${schema}.${identifier(names.brain_meta)}`,
      memory_traces: `${schema}.${identifier(names.memory_traces)}`,
      prospective_items: `${schema}.${identifier(names.prospective_items)}`,
      knowledge_nodes: `${schema}.${identifier(names.knowledge_nodes)}`,
    };
  }

  async close(): Promise<void> {
    if (!this.connection) return;
    const db = await this.connection;
    await db.close();
    this.connection = undefined;
    this.postgresSchema = undefined;
    this.resolvedTables = undefined;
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
    const names = await this.tables(db);
    return MIGRATION_TABLES.filter((table) => tables.has(names[table]));
  }

  async countRows(table: string): Promise<number> {
    const db = await this.storage();
    const row = await db.get<{ c: number | string }>(`SELECT COUNT(*) AS c FROM ${await this.tableName(db, table)}`);
    return Number(row?.c ?? 0);
  }

  async readBatch(table: string, offset: number, limit: number): Promise<Record<string, unknown>[]> {
    const db = await this.storage();
    const name = await this.tableName(db, table);
    return db.all<Record<string, unknown>>(`SELECT * FROM ${name} LIMIT ? OFFSET ?`, [limit, offset]);
  }

  async scopeIdForms(): Promise<Map<string, BrainScopeIdForm>> {
    const db = await this.storage();
    if (db.kind === 'postgres') {
      const names = await this.tables(db);
      const split = await db.get(`
        SELECT 1 FROM pg_catalog.pg_class AS marker
        JOIN pg_catalog.pg_class AS data
          ON data.oid IN (pg_catalog.to_regclass(?), pg_catalog.to_regclass(?), pg_catalog.to_regclass(?))
        JOIN pg_catalog.pg_namespace AS active ON active.nspname = current_schema()
        WHERE marker.oid = pg_catalog.to_regclass(?)
          AND marker.relnamespace <> data.relnamespace
          AND active.oid IN (marker.relnamespace, data.relnamespace)
        LIMIT 1
      `, [names.memory_traces, names.knowledge_nodes, names.prospective_items, names.brain_meta]);
      if (split) throw new Error('scope_id_form: brain_meta and its scope records resolve to different schemas.');
    }
    return readScopeIdForms(db, undefined, await this.scopeTables(db));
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
    if (table === 'prospective_items') {
      const ddl = reminderTableSql(await this.tableName(db, table));
      await db.exec(db.kind === 'postgres' ? ddl.replace(/INTEGER/g, 'BIGINT').replace(/BLOB/g, 'BYTEA') : ddl);
      await ensureReminderColumns(db, await this.tables(db));
      this.createdTables.add(table);
      return;
    }
    const columns = Object.entries(sampleRow).map(([name, value]) =>
      `${identifier(name)} ${targetColumnType(db.kind === 'postgres', name, value)}`,
    );
    await db.exec(`CREATE TABLE IF NOT EXISTS ${await this.tableName(db, table)} (${columns.join(', ')})`);
    this.createdTables.add(table);
  }

  async writeBatch(table: string, rows: Record<string, unknown>[], pointBrains?: ReadonlyMap<string, string>): Promise<number> {
    if (rows.length === 0) return 0;
    const db = await this.storage();
    const postgres = db.kind === 'postgres';
    if (table === 'prospective_items') {
      const name = await this.tableName(db, table);
      const traces = pointBrains ?? (await this.hasColumn(db, 'memory_traces', 'id')
        ? await this.tableName(db, 'memory_traces') : new Map<string, string>());
      return db.transaction(async (trx) => {
        let written = 0;
        for (const row of rows) {
          if (await writeReminderRow(trx, name, traces, postgres, row)) written++;
        }
        return written;
      });
    }
    const columns = Object.keys(rows[0]);
    const fillScopeId = table === 'memory_traces' && !columns.includes('scope_id')
      && await this.hasColumn(db, table, 'scope_id');
    if (fillScopeId) columns.push('scope_id');

    const verb = postgres ? 'INSERT' : 'INSERT OR REPLACE';
    const conflicts = postgres ? ' ON CONFLICT DO NOTHING' : '';
    const placeholders = columns.map(() => '?').join(', ');
    const name = await this.tableName(db, table);
    const sql = `${verb} INTO ${name} (${columns.map(identifier).join(', ')}) VALUES (${placeholders})${conflicts}`;
    return db.transaction(async (trx) => {
      let written = 0;
      for (const row of rows) {
        const values = columns.map((column) => {
          const value = fillScopeId && column === 'scope_id' ? scopeIdOfMetadata(row.metadata) : row[column];
          return targetValue(postgres, column, value);
        });
        written += (await trx.run(sql, values)).changes;
      }
      return postgres ? written : rows.length;
    });
  }

  async scopeIdForms(brainIds?: readonly string[]): Promise<Map<string, BrainScopeIdForm>> {
    const db = await this.storage();
    return readScopeIdForms(db, brainIds, await this.scopeTables(db));
  }

  async clearScopeIdForm(brainId: string): Promise<void> {
    const db = await this.storage();
    try {
      const name = await this.tableName(db, 'brain_meta');
      await db.run(`DELETE FROM ${name} WHERE brain_id = ? AND key = ?`, [brainId, SCOPE_ID_FORM_KEY]);
    } catch (error) {
      if (!isMissingTableError(error)) throw error;
    }
  }

  private async hasColumn(db: StorageAdapter, table: string, column: string): Promise<boolean> {
    let columns = this.columnsOf.get(table);
    if (!columns) {
      const name = await this.physicalName(db, table);
      const rows = db.kind === 'postgres'
        ? await db.all<{ name: string }>(
          'SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ?',
          [name],
        )
        : await db.all<{ name: string }>(`PRAGMA main.table_info(${identifier(name)})`);
      columns = new Set(rows.map((row) => row.name));
      this.columnsOf.set(table, columns);
    }
    return columns.has(column);
  }
}
