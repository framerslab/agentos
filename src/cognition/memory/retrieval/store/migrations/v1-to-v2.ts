/**
 * @file v1-to-v2.ts
 * @description Schema migration v1 -> v2: add `brain_id TEXT NOT NULL` column
 * to all 14 brain-owned tables and recreate composite primary keys / indexes.
 *
 * SQLite does not support `ALTER TABLE ADD PRIMARY KEY`, so the migration uses
 * the standard recreate-table dance: rename old to `<name>_v1`, create new
 * with target schema, copy rows with the brain_id default, drop the old.
 *
 * Postgres uses simple ALTER statements (ADD COLUMN with default, DROP CONSTRAINT,
 * ADD PRIMARY KEY) since it supports those operations natively.
 *
 * Idempotent: detects v2 schema and returns early without touching data.
 *
 * @module memory/retrieval/store/migrations/v1-to-v2
 */

import type { StorageAdapter, StorageFeatures } from '@framers/sql-storage-adapter';
import { PORTABLE_TABLES } from '../portable-tables.js';
import { brainIndexName, brainTableNames, type BrainTableNames } from '../brain-tables.js';
import type { Migration } from './types.js';

interface TableSpec {
  /** Table name. */
  name: string;
  /** Column definitions in v2 form, comma-separated, brain_id first. */
  columnsDdl: string;
  /** Composite PK columns (always starts with brain_id). Empty array for AUTOINCREMENT tables. */
  primaryKey: string[];
  /** Whether this table uses INTEGER PRIMARY KEY AUTOINCREMENT for id (no composite PK). */
  autoincrementId?: boolean;
  /** Foreign keys (compound where applicable). */
  foreignKeys?: string[];
  /** Index DDL statements for v2 schema. */
  indexes: string[];
  /**
   * For agent_id-style legacy tables, map source column to brain_id.
   * Example: archived_traces previously used `agent_id` as the discriminator;
   * during migration we copy `agent_id` into `brain_id` rather than defaulting.
   */
  brainIdSourceColumn?: string;
}

/**
 * The 14 tables that gain `brain_id` in v2. Order matters for FK resolution:
 * documents must exist before document_chunks; conversations before messages.
 */
function v2TableSpecs(tables: BrainTableNames = brainTableNames()): TableSpec[] {
  const prefix = tables.brain_meta.slice(0, -'brain_meta'.length);
  return [
  {
    name: tables.brain_meta,
    columnsDdl: 'brain_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL',
    primaryKey: ['brain_id', 'key'],
    indexes: [],
  },
  {
    name: tables.memory_traces,
    columnsDdl: `
      brain_id        TEXT    NOT NULL,
      id              TEXT    NOT NULL,
      type            TEXT    NOT NULL,
      scope           TEXT    NOT NULL,
      content         TEXT    NOT NULL,
      embedding       BLOB,
      strength        REAL    NOT NULL DEFAULT 1.0,
      created_at      INTEGER NOT NULL,
      last_accessed   INTEGER,
      retrieval_count INTEGER NOT NULL DEFAULT 0,
      tags            TEXT    NOT NULL DEFAULT '[]',
      emotions        TEXT    NOT NULL DEFAULT '{}',
      metadata        TEXT    NOT NULL DEFAULT '{}',
      deleted         INTEGER NOT NULL DEFAULT 0
    `,
    primaryKey: ['brain_id', 'id'],
    indexes: [
      `CREATE INDEX IF NOT EXISTS ${brainIndexName(prefix, 'memory_traces_brain_type')}
         ON ${tables.memory_traces} (brain_id, type, created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS ${brainIndexName(prefix, 'memory_traces_brain_scope')}
         ON ${tables.memory_traces} (brain_id, scope)`,
    ],
  },
  {
    name: tables.knowledge_nodes,
    columnsDdl: `
      brain_id   TEXT    NOT NULL,
      id         TEXT    NOT NULL,
      type       TEXT    NOT NULL,
      label      TEXT    NOT NULL,
      properties TEXT    NOT NULL DEFAULT '{}',
      embedding  BLOB,
      confidence REAL    NOT NULL DEFAULT 1.0,
      source     TEXT    NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL
    `,
    primaryKey: ['brain_id', 'id'],
    indexes: [
      `CREATE INDEX IF NOT EXISTS ${brainIndexName(prefix, 'knowledge_nodes_brain_type')}
         ON ${tables.knowledge_nodes} (brain_id, type)`,
    ],
  },
  {
    name: tables.knowledge_edges,
    columnsDdl: `
      brain_id      TEXT    NOT NULL,
      id            TEXT    NOT NULL,
      source_id     TEXT    NOT NULL,
      target_id     TEXT    NOT NULL,
      type          TEXT    NOT NULL,
      weight        REAL    NOT NULL DEFAULT 1.0,
      bidirectional INTEGER NOT NULL DEFAULT 0,
      metadata      TEXT    NOT NULL DEFAULT '{}',
      created_at    INTEGER NOT NULL
    `,
    primaryKey: ['brain_id', 'id'],
    foreignKeys: [
      `FOREIGN KEY (brain_id, source_id) REFERENCES ${tables.knowledge_nodes}(brain_id, id)`,
      `FOREIGN KEY (brain_id, target_id) REFERENCES ${tables.knowledge_nodes}(brain_id, id)`,
    ],
    indexes: [
      `CREATE INDEX IF NOT EXISTS ${brainIndexName(prefix, 'knowledge_edges_brain_source')}
         ON ${tables.knowledge_edges} (brain_id, source_id)`,
      `CREATE INDEX IF NOT EXISTS ${brainIndexName(prefix, 'knowledge_edges_brain_target')}
         ON ${tables.knowledge_edges} (brain_id, target_id)`,
    ],
  },
  {
    name: tables.documents,
    columnsDdl: `
      brain_id     TEXT    NOT NULL,
      id           TEXT    NOT NULL,
      path         TEXT    NOT NULL,
      format       TEXT    NOT NULL,
      title        TEXT,
      content_hash TEXT    NOT NULL,
      chunk_count  INTEGER NOT NULL DEFAULT 0,
      metadata     TEXT    NOT NULL DEFAULT '{}',
      ingested_at  INTEGER NOT NULL
    `,
    primaryKey: ['brain_id', 'id'],
    indexes: [],
  },
  {
    name: tables.document_chunks,
    columnsDdl: `
      brain_id     TEXT    NOT NULL,
      id           TEXT    NOT NULL,
      document_id  TEXT    NOT NULL,
      trace_id     TEXT,
      content      TEXT    NOT NULL,
      chunk_index  INTEGER NOT NULL,
      page_number  INTEGER,
      embedding    BLOB
    `,
    primaryKey: ['brain_id', 'id'],
    foreignKeys: [
      `FOREIGN KEY (brain_id, document_id) REFERENCES ${tables.documents}(brain_id, id)`,
      `FOREIGN KEY (brain_id, trace_id) REFERENCES ${tables.memory_traces}(brain_id, id)`,
    ],
    indexes: [
      `CREATE INDEX IF NOT EXISTS ${brainIndexName(prefix, 'document_chunks_brain_document')}
         ON ${tables.document_chunks} (brain_id, document_id, chunk_index)`,
    ],
  },
  {
    name: tables.document_images,
    columnsDdl: `
      brain_id    TEXT    NOT NULL,
      id          TEXT    NOT NULL,
      document_id TEXT    NOT NULL,
      chunk_id    TEXT,
      data        BLOB    NOT NULL,
      mime_type   TEXT    NOT NULL,
      caption     TEXT,
      page_number INTEGER,
      embedding   BLOB
    `,
    primaryKey: ['brain_id', 'id'],
    foreignKeys: [
      `FOREIGN KEY (brain_id, document_id) REFERENCES ${tables.documents}(brain_id, id)`,
      `FOREIGN KEY (brain_id, chunk_id) REFERENCES ${tables.document_chunks}(brain_id, id)`,
    ],
    indexes: [],
  },
  {
    name: tables.consolidation_log,
    columnsDdl: `
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      brain_id    TEXT    NOT NULL,
      ran_at      INTEGER NOT NULL,
      pruned      INTEGER NOT NULL DEFAULT 0,
      merged      INTEGER NOT NULL DEFAULT 0,
      derived     INTEGER NOT NULL DEFAULT 0,
      compacted   INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0
    `,
    primaryKey: [], // AUTOINCREMENT id is global; brain_id scopes via index
    autoincrementId: true,
    indexes: [
      `CREATE INDEX IF NOT EXISTS ${brainIndexName(prefix, 'consolidation_log_brain_time')}
         ON ${tables.consolidation_log} (brain_id, ran_at DESC)`,
    ],
  },
  {
    name: tables.retrieval_feedback,
    columnsDdl: `
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      brain_id   TEXT    NOT NULL,
      trace_id   TEXT    NOT NULL,
      signal     TEXT    NOT NULL,
      query      TEXT,
      created_at INTEGER NOT NULL
    `,
    primaryKey: [],
    autoincrementId: true,
    foreignKeys: [
      `FOREIGN KEY (brain_id, trace_id) REFERENCES ${tables.memory_traces}(brain_id, id)`,
    ],
    indexes: [
      `CREATE INDEX IF NOT EXISTS ${brainIndexName(prefix, 'retrieval_feedback_brain_trace')}
         ON ${tables.retrieval_feedback} (brain_id, trace_id, created_at DESC)`,
    ],
  },
  {
    name: tables.conversations,
    columnsDdl: `
      brain_id   TEXT    NOT NULL,
      id         TEXT    NOT NULL,
      title      TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      metadata   TEXT    NOT NULL DEFAULT '{}'
    `,
    primaryKey: ['brain_id', 'id'],
    indexes: [],
  },
  {
    name: tables.messages,
    columnsDdl: `
      brain_id        TEXT    NOT NULL,
      id              TEXT    NOT NULL,
      conversation_id TEXT    NOT NULL,
      role            TEXT    NOT NULL,
      content         TEXT    NOT NULL,
      created_at      INTEGER NOT NULL,
      metadata        TEXT    NOT NULL DEFAULT '{}'
    `,
    primaryKey: ['brain_id', 'id'],
    foreignKeys: [
      `FOREIGN KEY (brain_id, conversation_id) REFERENCES ${tables.conversations}(brain_id, id)`,
    ],
    indexes: [
      `CREATE INDEX IF NOT EXISTS ${brainIndexName(prefix, 'messages_brain_conversation')}
         ON ${tables.messages} (brain_id, conversation_id, created_at)`,
    ],
  },
  {
    name: tables.prospective_items,
    columnsDdl: `
      brain_id             TEXT    NOT NULL,
      id                   TEXT    NOT NULL,
      content              TEXT    NOT NULL,
      trigger_type         TEXT    NOT NULL,
      trigger_at           INTEGER,
      trigger_event        TEXT,
      cue_text             TEXT,
      cue_embedding        BLOB,
      similarity_threshold REAL    DEFAULT 0.7,
      importance           REAL    NOT NULL DEFAULT 0.5,
      triggered            INTEGER NOT NULL DEFAULT 0,
      recurring            INTEGER NOT NULL DEFAULT 0,
      source_trace_id      TEXT,
      created_at           INTEGER NOT NULL
    `,
    primaryKey: ['brain_id', 'id'],
    indexes: [],
  },
  {
    name: tables.archived_traces,
    columnsDdl: `
      brain_id         TEXT    NOT NULL,
      trace_id         TEXT    NOT NULL,
      agent_id         TEXT    NOT NULL,
      verbatim_content TEXT    NOT NULL,
      content_hash     TEXT    NOT NULL,
      trace_type       TEXT    NOT NULL,
      emotional_context TEXT   NOT NULL DEFAULT '{}',
      entities         TEXT    NOT NULL DEFAULT '[]',
      tags             TEXT    NOT NULL DEFAULT '[]',
      created_at       INTEGER NOT NULL,
      archived_at      INTEGER NOT NULL,
      archive_reason   TEXT    NOT NULL,
      byte_size        INTEGER NOT NULL DEFAULT 0
    `,
    primaryKey: ['brain_id', 'trace_id'],
    // Migration: copy existing agent_id column into brain_id (legacy archive
    // already discriminated by agent_id, which is semantically the same).
    //
    // CAVEAT: if the caller passes an explicit brainId override that differs
    // from the original agent_id, archived_traces row brain_ids stay at the
    // original agent_id values (not the override). Live tables receive the
    // override; only archived_traces inherits agent_id. To rebrand archives,
    // run a separate UPDATE statement after migration.
    brainIdSourceColumn: 'agent_id',
    indexes: [
      `CREATE INDEX IF NOT EXISTS ${brainIndexName(prefix, 'archived_traces_brain_time')}
         ON ${tables.archived_traces} (brain_id, archived_at)`,
      `CREATE INDEX IF NOT EXISTS ${brainIndexName(prefix, 'archived_traces_brain_reason')}
         ON ${tables.archived_traces} (brain_id, archive_reason)`,
    ],
  },
  {
    name: tables.archive_access_log,
    columnsDdl: `
      brain_id        TEXT    NOT NULL,
      trace_id        TEXT    NOT NULL,
      accessed_at     INTEGER NOT NULL,
      request_context TEXT
    `,
    primaryKey: ['brain_id', 'trace_id', 'accessed_at'],
    indexes: [
      `CREATE INDEX IF NOT EXISTS ${brainIndexName(prefix, 'archive_access_recency')}
         ON ${tables.archive_access_log} (brain_id, trace_id, accessed_at DESC)`,
    ],
  },
  ];
}

const V2_TABLES = v2TableSpecs();

// Sanity check: V2_TABLES names must exactly equal PORTABLE_TABLES order.
// Failing this assertion means the migration order would not match the
// portable-artifact order, breaking import/export.
const v2TableNames = V2_TABLES.map((t) => t.name);
const portableTableNames = [...PORTABLE_TABLES];
if (
  v2TableNames.length !== portableTableNames.length ||
  v2TableNames.some((n, i) => n !== portableTableNames[i])
) {
  throw new Error(
    `v1-to-v2.ts: V2_TABLES order (${v2TableNames.join(',')}) does not match ` +
      `PORTABLE_TABLES (${portableTableNames.join(',')}). Reconcile portable-tables.ts.`,
  );
}

/**
 * Run the v1 -> v2 migration on the given storage adapter.
 *
 * Idempotent: returns immediately when schema is already v2.
 *
 * @param adapter - The storage adapter to migrate.
 * @param features - Platform-aware feature bundle (used for dialect-specific paths).
 * @param brainId - The brain identifier to assign to all existing rows.
 * @returns `{ migrated: true }` if migration ran, `{ migrated: false }` if no-op.
 */
export async function migrateV1ToV2(
  adapter: StorageAdapter,
  features: StorageFeatures,
  brainId: string,
  tables: BrainTableNames = brainTableNames(),
): Promise<{ migrated: boolean }> {
  const isPostgres = adapter.kind.includes('postgres');

  // Detect v2 schema via brain_meta column existence.
  // If brain_meta does not exist yet, this is a fresh database; no migration needed.
  const brainMetaExists = isPostgres
    ? await postgresTableExists(adapter, tables.brain_meta)
    : await sqliteTableExists(adapter, tables.brain_meta);

  if (!brainMetaExists) {
    // Fresh database; the upcoming _initSchema() call creates v2 directly.
    return { migrated: false };
  }

  const hasBrainId = isPostgres
    ? await postgresHasColumn(adapter, tables.brain_meta, 'brain_id')
    : await sqliteHasColumn(adapter, tables.brain_meta, 'brain_id');

  if (hasBrainId) {
    return { migrated: false };
  }

  // Run migration. SQLite uses recreate-table dance; Postgres uses ALTER.
  for (const table of v2TableSpecs(tables)) {
    const exists = isPostgres
      ? await postgresTableExists(adapter, table.name)
      : await sqliteTableExists(adapter, table.name);
    if (!exists) continue;

    if (isPostgres) {
      await migratePostgresTable(adapter, table, brainId);
    } else {
      await migrateSqliteTable(adapter, table, brainId);
    }
  }

  return { migrated: true };
}

async function sqliteTableExists(adapter: StorageAdapter, table: string): Promise<boolean> {
  const row = await adapter.get<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE type='table' AND name=?`,
    [table],
  );
  return Boolean(row);
}

async function postgresTableExists(adapter: StorageAdapter, table: string): Promise<boolean> {
  const row = await adapter.get<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.tables
        WHERE table_schema = current_schema() AND table_name = $1
     ) AS exists`,
    [table],
  );
  return row?.exists ?? false;
}

async function sqliteHasColumn(
  adapter: StorageAdapter,
  table: string,
  column: string,
): Promise<boolean> {
  const rows = await adapter.all<{ name: string }>(`PRAGMA table_info(${table})`);
  return rows.some((r) => r.name === column);
}

async function postgresHasColumn(
  adapter: StorageAdapter,
  table: string,
  column: string,
): Promise<boolean> {
  const row = await adapter.get<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.columns
        WHERE table_name = $1 AND column_name = $2
     ) AS exists`,
    [table, column],
  );
  return row?.exists ?? false;
}

/**
 * SQLite recreate-table dance for a single table.
 *
 * 1. Read existing column names.
 * 2. Rename table to `<name>_v1`.
 * 3. Create new table with v2 schema.
 * 4. Copy rows: for tables with `brainIdSourceColumn`, use that column;
 *    otherwise default to the supplied brainId.
 * 5. Drop old table.
 * 6. Apply indexes.
 */
async function migrateSqliteTable(
  adapter: StorageAdapter,
  table: TableSpec,
  brainId: string,
): Promise<void> {
  const oldColumns = (await adapter.all<{ name: string }>(`PRAGMA table_info(${table.name})`)).map(
    (r) => r.name,
  );

  await adapter.exec(`ALTER TABLE ${table.name} RENAME TO ${table.name}_v1`);

  const pkClause = table.primaryKey.length > 0 ? `, PRIMARY KEY (${table.primaryKey.join(', ')})` : '';
  const fkClause = table.foreignKeys && table.foreignKeys.length > 0
    ? ',\n  ' + table.foreignKeys.join(',\n  ')
    : '';

  await adapter.exec(
    `CREATE TABLE ${table.name} (
       ${table.columnsDdl}${pkClause}${fkClause}
     )`,
  );

  const oldColList = oldColumns.join(', ');
  if (table.brainIdSourceColumn && oldColumns.includes(table.brainIdSourceColumn)) {
    // Copy rows using the existing column as brain_id source.
    await adapter.exec(
      `INSERT INTO ${table.name} (brain_id, ${oldColList})
         SELECT ${table.brainIdSourceColumn}, ${oldColList} FROM ${table.name}_v1`,
    );
  } else {
    await adapter.run(
      `INSERT INTO ${table.name} (brain_id, ${oldColList})
         SELECT ?, ${oldColList} FROM ${table.name}_v1`,
      [brainId],
    );
  }

  await adapter.exec(`DROP TABLE ${table.name}_v1`);

  for (const idx of table.indexes) {
    await adapter.exec(idx);
  }
}

/**
 * Postgres ALTER-based migration for a single table.
 *
 * 1. Add brain_id column with default = brainId (or copy from agent_id when present).
 * 2. Drop existing primary key constraint.
 * 3. Add composite primary key (or skip for AUTOINCREMENT tables).
 * 4. Drop the default on brain_id (future INSERTs supply it explicitly).
 * 5. Apply indexes.
 */
async function migratePostgresTable(
  adapter: StorageAdapter,
  table: TableSpec,
  brainId: string,
): Promise<void> {
  const escapedBrainId = brainId.replace(/'/g, "''");

  if (table.brainIdSourceColumn) {
    // Defensive: an old archived_traces table might exist without the
    // expected source column (e.g., schema drift from manual SQL or pre-
    // archive-feature deployments). Mirror the SQLite path's column-existence
    // check (see migrateSqliteTable) so a missing source column falls back
    // to the supplied brainId default rather than crashing the migration.
    const hasSourceColumn = await postgresHasColumn(
      adapter,
      table.name,
      table.brainIdSourceColumn,
    );
    if (hasSourceColumn) {
      await adapter.exec(`ALTER TABLE ${table.name} ADD COLUMN brain_id TEXT`);
      await adapter.exec(`UPDATE ${table.name} SET brain_id = ${table.brainIdSourceColumn}`);
      await adapter.exec(`ALTER TABLE ${table.name} ALTER COLUMN brain_id SET NOT NULL`);
    } else {
      // Source column missing: fall back to the supplied brainId default,
      // same as the no-source-column path.
      await adapter.exec(
        `ALTER TABLE ${table.name} ADD COLUMN brain_id TEXT NOT NULL DEFAULT '${escapedBrainId}'`,
      );
      await adapter.exec(`ALTER TABLE ${table.name} ALTER COLUMN brain_id DROP DEFAULT`);
    }
  } else {
    await adapter.exec(
      `ALTER TABLE ${table.name} ADD COLUMN brain_id TEXT NOT NULL DEFAULT '${escapedBrainId}'`,
    );
    await adapter.exec(`ALTER TABLE ${table.name} ALTER COLUMN brain_id DROP DEFAULT`);
  }

  if (table.primaryKey.length > 0) {
    // Drop existing PK (Postgres names it <table>_pkey by default).
    await adapter.exec(`ALTER TABLE ${table.name} DROP CONSTRAINT IF EXISTS ${table.name}_pkey`);
    await adapter.exec(
      `ALTER TABLE ${table.name} ADD PRIMARY KEY (${table.primaryKey.join(', ')})`,
    );
  }

  for (const idx of table.indexes) {
    await adapter.exec(idx);
  }
}

/**
 * The v1 -> v2 schema migration as a Migration object for MigrationRunner.
 *
 * The runner handles transaction wrapping, advisory locking, and the
 * schema_version bump. This Migration's `up` function only runs the schema
 * diff (the 14-table walk).
 */
export const v1ToV2: Migration = {
  version: 2,
  up: async (adapter, _features, brainId, tables = brainTableNames()) => {
    // The runner already detected that schema_version < 2 (or null=fresh; in
    // the fresh case the runner would have skipped this migration entirely).
    // We still defensively check brain_meta column existence so a partial v1
    // schema doesn't blow up the migration.
    const isPostgres = adapter.kind.includes('postgres');
    const hasBrainId = isPostgres
      ? await postgresHasColumn(adapter, tables.brain_meta, 'brain_id')
      : await sqliteHasColumn(adapter, tables.brain_meta, 'brain_id');

    if (hasBrainId) {
      // Schema is already at v2 column shape; runner's version filter caught
      // this case. Defensive no-op.
      return;
    }

    for (const table of v2TableSpecs(tables)) {
      const exists = isPostgres
        ? await postgresTableExists(adapter, table.name)
        : await sqliteTableExists(adapter, table.name);
      if (!exists) continue;

      if (isPostgres) {
        await migratePostgresTable(adapter, table, brainId);
      } else {
        await migrateSqliteTable(adapter, table, brainId);
      }
    }
  },
};
