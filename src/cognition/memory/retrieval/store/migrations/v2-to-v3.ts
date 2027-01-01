/**
 * @file v2-to-v3.ts
 * Schema migration v2 -> v3: `memory_traces.scope_id`, each trace's scope id as a column of its own (until v3 it
 * lived only in the metadata JSON, so a read of one scope scanned every row of the brain), filled from that JSON,
 * with an index on (brain_id, scope, scope_id, created_at).
 *
 * Idempotent. The column is added once per table: when this step adds it, every row of the table is filled, whatever
 * brain it belongs to. When the column is already there, a brain's migration changes nothing: the open that runs it
 * builds the column's indexes and files the brain's traces that hold `''` while their metadata names a scope id once
 * the migration has committed, as every open does. An index build or a read of the brain's rows inside the migration
 * would hold up the table's writers until it committed. `Brain` runs {@link ensureScopeIdColumn} on every open as
 * well, for a table another path created without the column (a migration engine's copy, a file an import reads).
 *
 * An older release goes on writing `''` to a brain that is already at version 3, where its migration never runs
 * again, and to a brain at version 2 after another brain's migration added the column. `Brain` runs
 * {@link fillScopeIds} for the brain it opens, at every open, and each importer runs it before it looks for
 * duplicates, so such a row is filed under the scope id its metadata names before an import reads the column.
 * Its read goes through `idx_memory_traces_unfiled_scope_id`, a partial index of the rows that hold `''` (on SQLite,
 * only those whose metadata text can name a scope id), and returns the rows whose metadata text can name one. The fill
 * files each such row whose JSON names one. A row whose JSON names none other than `''` (JSON that cannot be read, a
 * `null` scope id, a nested `scopeId` key) keeps `''` and is read again by the next fill.
 *
 * A row's JSON is read in code, not with a SQL JSON function: `json_extract` (SQLite) and the `::jsonb` cast
 * (Postgres) raise on a malformed row, which would stop the migration for the whole Brain. A row whose JSON cannot be
 * read, or holds no string `scopeId`, keeps `''`.
 *
 * @module memory/retrieval/store/migrations/v2-to-v3
 */
import type { StorageAdapter, StorageFeatures } from '@framers/sql-storage-adapter';
import { brainIndexName, brainTableNames, type BrainTableNames } from '../brain-tables.js';
import { scopeIdOfMetadata } from '../tracePersistence.js';
import type { Migration } from './types.js';

/** The index a per-scope read uses. */
export const SCOPE_ID_INDEX_DDL =
  'CREATE INDEX IF NOT EXISTS idx_memory_traces_brain_scope_id ON memory_traces (brain_id, scope, scope_id, created_at)';

/**
 * Rows read per page while the column is filled. A page's update binds two values per row it fills and one per row
 * it names, plus the brain id: 901 at most, under the 999 bound values of SQLite's oldest default limit.
 */
const PAGE = 300;

const isPostgres = (adapter: StorageAdapter): boolean => adapter.kind.includes('postgres');

/**
 * Whether Postgres has an index named `index` in the schema of `table`, the table the connection's search path
 * resolves: the schema where `CREATE INDEX IF NOT EXISTS index ON table` makes it, and where its IF NOT EXISTS
 * looks. An unqualified `to_regclass(index)` would also find a same-named index in a later schema on the search
 * path (a fresh schema ahead of an initialized `public`) and skip the index the table needs. Ask once `table`
 * exists: before, its name can resolve to a same-named table in a later schema, not the one `CREATE TABLE IF NOT
 * EXISTS` is about to make in the first. Reads the catalog without taking a lock on the table.
 */
export async function postgresIndexExists(adapter: StorageAdapter, index: string, table: string): Promise<boolean> {
  const row = await adapter.get<{ found: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM pg_class i
        WHERE i.relname = ? AND i.relkind IN ('i', 'I')
          AND i.relnamespace = (SELECT t.relnamespace FROM pg_class t WHERE t.oid = to_regclass(?))
     ) AS found`,
    [index.toLowerCase(), table],
  );
  return row?.found === true;
}

async function tableExists(adapter: StorageAdapter, table: string): Promise<boolean> {
  if (isPostgres(adapter)) {
    const row = await adapter.get<{ exists: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = $1) AS exists`,
      [table.toLowerCase()],
    );
    return row?.exists === true;
  }
  return Boolean(await adapter.get<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ? COLLATE NOCASE`, [table]));
}

/** Whether an existing table has this column, including on a store opened only for erasure. */
export async function hasColumn(adapter: StorageAdapter, table: string, column: string): Promise<boolean> {
  if (isPostgres(adapter)) {
    const row = await adapter.get<{ exists: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 AND column_name = $2) AS exists`,
      [table.toLowerCase(), column],
    );
    return row?.exists === true;
  }
  const rows = await adapter.all<{ name: string }>(`PRAGMA table_info(${table})`);
  return rows.some((row) => row.name === column);
}

/**
 * Matches a row whose metadata text can name a scope id other than `''`. Either it holds `"scopeId"`, and not only once
 * with the value `""`, as `JSON.stringify` writes the metadata of a trace `remember()` files under no scope id; or it
 * holds a `\u` escape, with which a writer can spell any letter of the key (`JSON.parse` reads `"\u0073copeId"` as
 * `scopeId`). A fill gives a scope id to no other row, so the fill that runs at every open reads only these, and the
 * traces a brain holds under no scope id are not read back each time. A row whose text holds `"scopeId"` once, and no
 * `\u`, is excluded only when that one `"scopeId"` reads `""`: whether it is the top-level key or a nested one, the
 * top-level scope id is then `''` or missing. SQLite's `LIKE` ignores ASCII case, which counts more occurrences and so
 * excludes no further row. `ESCAPE '!'` makes the backslash a plain character for Postgres, whose `LIKE` otherwise
 * reads it as the escape character; SQLite's `LIKE` has none unless one is named.
 *
 * @param column - The metadata column, as the query names it (`metadata`, or `mt.metadata` in a join).
 * @returns The predicate's SQL, binding no values. A search on a turn's scope ids leaves out the rows that hold `''`
 *   and match it: until a fill files them, they are some scope's, not traces filed under no scope id.
 */
export function namesScopeId(column: string): string {
  return (
    `(${column} LIKE '%"scopeId"%' AND NOT (${column} LIKE '%"scopeId":""%' AND ${column} NOT LIKE '%"scopeId"%"scopeId"%'))` +
    ` OR ${column} LIKE '%\\u%' ESCAPE '!'`
  );
}

/** {@link namesScopeId} over the table's own `metadata` column, as the fill and its partial index read it. */
const NAMES_SCOPE_ID = namesScopeId('metadata');

/**
 * The partial index the fill that runs at every open and before every import reads through, so it walks none of a
 * brain's rows that hold a scope id: a brain whose traces all hold their scope id has no entry here.
 *
 * On SQLite it holds the rows that hold `scope_id` `''` while their metadata text can name a scope id
 * ({@link NAMES_SCOPE_ID}), so the traces a brain holds under no scope id have no entry either. SQLite uses a partial
 * index only for a query whose `WHERE` holds each of the index's terms, so the fill's read holds `scope_id = ''` and
 * `(NAMES_SCOPE_ID)` as written here.
 *
 * On Postgres it holds every row that holds `scope_id` `''`, and the fill's read tests each one's metadata on the
 * server. Postgres can update a row without writing any of the table's indexes (a heap-only update) only when the
 * update changes no column that an index reads, in its key, an expression or its predicate. A recall writes the
 * metadata of each trace it returns, so a predicate that read `metadata` would make each of those writes add an entry
 * to every index of `memory_traces`, the full-text GIN index among them.
 *
 * @param postgres - Whether the index is made on Postgres.
 */
function unfiledScopeIdIndexDdl(postgres: boolean, name: string, table: string): string {
  const rows = postgres ? `scope_id = ''` : `scope_id = '' AND (${NAMES_SCOPE_ID})`;
  return `CREATE INDEX IF NOT EXISTS ${name} ON ${table} (brain_id, id) WHERE ${rows}`;
}

/** The indexes {@link ensureScopeIdColumn} gives `memory_traces` on `adapter`, each with its name. */
function scopeIdIndexes(adapter: StorageAdapter, table: string): ReadonlyArray<{ name: string; ddl: string }> {
  const prefix = table.slice(0, -'memory_traces'.length);
  const scopeIndex = brainIndexName(prefix, 'memory_traces_brain_scope_id');
  const unfiledIndex = brainIndexName(prefix, 'memory_traces_unfiled_scope_id');
  return [
    { name: scopeIndex, ddl: `CREATE INDEX IF NOT EXISTS ${scopeIndex} ON ${table} (brain_id, scope, scope_id, created_at)` },
    { name: unfiledIndex, ddl: unfiledScopeIdIndexDdl(isPostgres(adapter), unfiledIndex, table) },
  ];
}

/**
 * Fills one brain's `scope_id` from the metadata JSON for its rows that hold `''`. Pages by `id` inside the brain, so
 * each page is a range read of the primary key, and writes each page's values in one statement, to the rows that
 * still hold `''`.
 *
 * @param named - Read only the rows whose metadata text can name a scope id other than `''`, through the partial index
 *   of the rows that hold `''` ({@link unfiledScopeIdIndexDdl}) where the table has it.
 */
async function backfill(
  adapter: Pick<StorageAdapter, 'all' | 'run'>,
  brainId: string,
  table: string,
  named = false,
): Promise<void> {
  const filter = named ? ` AND (${NAMES_SCOPE_ID})` : '';
  // The first page starts at '' itself: an id can be the empty string (the JSON importer keeps a record's id "").
  let afterId: string | null = null;
  for (;;) {
    // Typed here: the cursor below is read in this statement and set from these rows.
    const rows: Array<{ id: string; metadata: string | null }> = await adapter.all<{ id: string; metadata: string | null }>(
      `SELECT id, metadata FROM ${table}
        WHERE brain_id = ? AND scope_id = '' AND id ${afterId === null ? '>=' : '>'} ?${filter}
        ORDER BY id LIMIT ${PAGE}`,
      [brainId, afterId ?? ''],
    );
    const filled: Array<[string, string]> = [];
    for (const row of rows) {
      const scopeId = scopeIdOfMetadata(row.metadata);
      if (scopeId !== '') filled.push([row.id, scopeId]);
    }
    if (filled.length > 0) {
      await adapter.run(
        `UPDATE ${table} SET scope_id = CASE id ${filled.map(() => 'WHEN ? THEN ?').join(' ')} END
          WHERE brain_id = ? AND scope_id = '' AND id IN (${filled.map(() => '?').join(', ')})`,
        [...filled.flat(), brainId, ...filled.map(([id]) => id)],
      );
    }
    if (rows.length < PAGE) return;
    afterId = rows[rows.length - 1]!.id;
  }
}

/**
 * Files the traces of one brain that hold `scope_id` `''` while their metadata names a scope id: the rows a release
 * older than the column writes, with the column's default, to a brain that is already at schema version 3. Only the
 * rows whose metadata text can name a scope id other than `''` are read back, through the partial index of the rows
 * that hold `''` ({@link unfiledScopeIdIndexDdl}): on SQLite it holds those rows alone, so a brain with none costs one
 * probe of it; on Postgres it holds every row that holds `''`, whose metadata the read tests on the server. A row
 * whose JSON gives no scope id other than `''` (JSON that cannot be read, a `scopeId` that is not a string, a nested
 * `scopeId` key) keeps `''` and is read again by the next fill. A row that holds a scope id is never written.
 *
 * `Brain` runs it for the brain it opens, at every open. Each importer runs it before its first duplicate check,
 * inside the import's transaction where it has one: an older release can write to a brain while this process holds
 * it open.
 *
 * @param adapter - The store, or the transaction an import runs in.
 * @param brainId - The brain whose traces are filed.
 */
export async function fillScopeIds(
  adapter: Pick<StorageAdapter, 'all' | 'run'>,
  brainId: string,
  tables: BrainTableNames = brainTableNames(),
): Promise<void> {
  await backfill(adapter, brainId, tables.memory_traces, true);
}

/**
 * Fills `scope_id` for every brain the table holds, one brain at a time: a brain with rows and no `brain_meta` row
 * runs no migration of its own, so the step that adds the column fills it.
 */
async function backfillEveryBrain(adapter: StorageAdapter, table: string): Promise<void> {
  const brains = await adapter.all<{ brain_id: string }>(`SELECT DISTINCT brain_id FROM ${table}`);
  for (const { brain_id: brainId } of brains) await backfill(adapter, brainId, table);
}

/**
 * Adds a column, or finds that another connection has. Two connections can both find the column
 * missing. On Postgres the second ALTER waits for the first's lock and then finds the column, which `IF NOT EXISTS`
 * passes. SQLite has no such clause: the second ALTER fails ("duplicate column name") and finds the column when it looks
 * again. A SQLite migration runs under `BEGIN IMMEDIATE`, where no other connection can add the column between its look
 * and its ALTER; an open's schema step runs outside it.
 */
async function addColumn(adapter: StorageAdapter, table: string, column: string, definition: string): Promise<void> {
  const ifNotExists = isPostgres(adapter) ? 'IF NOT EXISTS ' : '';
  try {
    await adapter.exec(`ALTER TABLE ${table} ADD COLUMN ${ifNotExists}${column} ${definition}`);
  } catch (error) {
    // A failed statement aborts a Postgres transaction, so only SQLite looks again.
    if (isPostgres(adapter) || !(await hasColumn(adapter, table, column))) throw error;
  }
}

/** Adds the registering agent, owner, origin, visibility rank and active index when a Brain opens. */
export async function ensureReminderColumns(adapter: StorageAdapter, tables: BrainTableNames): Promise<void> {
  const table = tables.prospective_items;
  for (const [column, definition] of [
    ['agent_id', "TEXT NOT NULL DEFAULT ''"],
    ['scope', "TEXT NOT NULL DEFAULT 'user'"],
    ['scope_id', 'TEXT'],
    ['tier_rank', 'REAL'],
    ['heard', 'BIGINT NOT NULL DEFAULT 0'],
  ] as const) {
    if (!(await hasColumn(adapter, table, column))) await addColumn(adapter, table, column, definition);
  }
  const name = brainIndexName(table.slice(0, -'prospective_items'.length), 'prospective_items_active');
  if (isPostgres(adapter) && (await postgresIndexExists(adapter, name, table))) return;
  await adapter.exec(`CREATE INDEX IF NOT EXISTS ${name} ON ${table} (brain_id, agent_id, scope_id, scope)
    WHERE triggered = 0 OR recurring = 1`);
}

/**
 * Gives `memory_traces` its `scope_id` column and the column's two indexes: the one a per-scope read uses and the one
 * of the rows a fill can give a scope id. Adding the column fills it for every row of the table, before either index
 * is built. A store without the table is left alone: the schema step that follows creates it with the column.
 *
 * A call that finds the column missing fills the table even when another connection adds the column first: that
 * connection may stop after its ALTER, before its own fill, and the fill writes only the rows that still hold `''`.
 *
 * @param adapter - The store, or a migration's transaction.
 * @returns Whether this call found the column missing, and so filled every row of the table. The schema-3 migration
 *   looks for the column under the table's lock (Postgres) or `BEGIN IMMEDIATE` (SQLite) before it calls this, so
 *   another connection never adds the column first there.
 */
export async function ensureScopeIdColumn(
  adapter: StorageAdapter,
  tables: BrainTableNames = brainTableNames(),
): Promise<boolean> {
  const table = tables.memory_traces;
  if (!(await tableExists(adapter, table))) return false;
  let added = false;
  if (!(await hasColumn(adapter, table, 'scope_id'))) {
    await addColumn(adapter, table, 'scope_id', "TEXT NOT NULL DEFAULT ''");
    await backfillEveryBrain(adapter, table);
    added = true;
  }
  // Postgres takes the table's SHARE lock before it checks IF NOT EXISTS, so an existing index is skipped by name:
  // otherwise every open would wait for a long write transaction on memory_traces and hold up the writers behind it.
  for (const { name, ddl } of scopeIdIndexes(adapter, table)) {
    if (isPostgres(adapter) && (await postgresIndexExists(adapter, name, table))) continue;
    await adapter.exec(ddl);
  }
  return added;
}

/**
 * Schema version 3: `memory_traces.scope_id`, each trace's scope id as a column of its own, and the index
 * `idx_memory_traces_brain_scope_id` a per-scope read uses. `MigrationRunner` runs it for a brain whose
 * `schema_version` is below 3, inside the migration's transaction (`BEGIN IMMEDIATE` on SQLite, a transaction that
 * holds the brain's advisory lock on Postgres), and then records version 3 for that brain.
 *
 * The first brain of a table to migrate adds the column ({@link ensureScopeIdColumn}): it fills the column for every
 * brain the table holds from each row's metadata JSON, then builds the column's indexes. A brain that migrates after
 * that changes nothing. The open that runs its migration builds any index the table lacks and files the traces a
 * release older than the column wrote since, after the migration commits. Inside the migration's transaction, an index
 * build would hold Postgres's SHARE lock on the table until the transaction ended, and the fill's update would then
 * ask for ROW EXCLUSIVE: an open that builds the same index in the meantime holds SHARE while it waits for this
 * transaction, and one of the two fails on the deadlock. When the migrations of two brains both find the column
 * missing on Postgres, they take the table's ACCESS EXCLUSIVE lock in turn; the second looks again once it holds the
 * lock, finds the column the first committed, and reads no row. A store with no `memory_traces` is left to the schema
 * step that follows, which creates the table with the column.
 */
export const v2ToV3: Migration = {
  version: 3,
  async up(adapter: StorageAdapter, _features: StorageFeatures, _brainId: string, tables = brainTableNames()): Promise<void> {
    const table = tables.memory_traces;
    // A file with no `memory_traces` gets the table, with the column, from the schema step that follows.
    if (!(await tableExists(adapter, table))) return;
    if (await hasColumn(adapter, table, 'scope_id')) return;
    if (isPostgres(adapter)) {
      // The lock the ALTER would take, taken before the look that decides whether this migration adds the column.
      await adapter.exec(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
      if (await hasColumn(adapter, table, 'scope_id')) return;
    }
    // Adding the column fills every brain's rows, this brain's among them.
    await ensureScopeIdColumn(adapter, tables);
  },
};
