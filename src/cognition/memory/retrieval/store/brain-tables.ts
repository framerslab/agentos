import type { StorageAdapter } from '@framers/sql-storage-adapter';
import { sha256Hex } from '../../../../core/utils/sha256.js';
import { createContentSafeConsole } from '../../../../core/logging/contentSafeConsole.js';
import {
  CONVERSATION_SCOPE_TABLES,
  LEGACY_OWNER_TABLE,
  PORTABLE_TABLES,
  RELATIONSHIP_TABLES,
} from './portable-tables.js';

const BRAIN_TABLES = [
  ...PORTABLE_TABLES,
  ...CONVERSATION_SCOPE_TABLES,
  LEGACY_OWNER_TABLE,
  ...RELATIONSHIP_TABLES,
  'memory_traces_fts',
] as const;

const brainLog = createContentSafeConsole('cognitive_memory');
const BRAIN_PREFIX = /^[a-z_][a-z0-9_]{0,31}$/i;

/** Physical table names for the Brain schema. Portable names are the map keys. */
export type BrainTableNames = Readonly<Record<(typeof BRAIN_TABLES)[number], string>>;

/** Builds the names shared by the Brain, migrations and store consumers. */
export function brainTableNames(prefix = ''): BrainTableNames {
  if (typeof prefix !== 'string' || (prefix !== '' && !BRAIN_PREFIX.test(prefix))) {
    throw new Error('Brain tablePrefix must be an identifier prefix of at most 32 characters.');
  }
  const normalized = prefix.toLowerCase();
  return Object.freeze(Object.fromEntries(BRAIN_TABLES.map((table) => [table, `${normalized}${table}`]))) as BrainTableNames;
}

/** Selects a prefix for an already-open adapter. Explicit prefixes take precedence. */
export async function resolveBrainTablePrefix(adapter: StorageAdapter, configured?: string): Promise<string> {
  if (configured != null) {
    brainTableNames(configured);
    return configured.toLowerCase();
  }
  const [prefixed, legacy] = await Promise.all([
    hasBrainTableFamily(adapter, 'agentos_brain_'),
    hasBrainTableFamily(adapter, ''),
  ]);
  if (prefixed && legacy) throw new Error('Both prefixed and unprefixed Brain tables exist. Set tablePrefix explicitly.');
  if (prefixed) return 'agentos_brain_';
  if (legacy) {
    brainLog.info('Using existing unprefixed Brain tables.');
  }
  return '';
}

async function hasBrainTableFamily(adapter: StorageAdapter, prefix: string): Promise<boolean> {
  const tables = brainTableNames(prefix);
  return (await hasBrainMarker(adapter, tables.brain_meta))
    || (await hasBrainMarker(adapter, tables.archived_traces))
    || (await hasBrainMarker(adapter, tables.archive_access_log));
}

// Use columns present in both old and new schemas. A name and brain_id alone can belong to a host's table.
const OWNERSHIP_COLUMNS = {
  brain_meta: ['brain_id', 'key', 'value'],
  memory_traces: ['brain_id', 'id', 'type', 'scope', 'content', 'created_at'],
  memory_scopes: ['brain_id', 'scope', 'scope_id', 'kind', 'agent_id', 'created_at'],
} as const;

/** Catalog entries for Brain ownership checks, including explicitly named table families. */
export async function findBrainOwnershipTables(
  adapter: StorageAdapter,
  markers: readonly (keyof typeof OWNERSHIP_COLUMNS)[],
): Promise<{ prefix: string; qualifiedName: string }[]> {
  const postgres = adapter.kind.includes('postgres');
  const columns = await adapter.all<{ name: string; schema_name: string; column_name: string }>(
    postgres
      ? `SELECT t.table_name AS name, t.table_schema AS schema_name, c.column_name
         FROM information_schema.tables AS t
         JOIN information_schema.columns AS c USING (table_catalog, table_schema, table_name)
         WHERE t.table_schema = current_schema() AND t.table_type = 'BASE TABLE'
           AND (t.table_name LIKE '%brain_meta' OR t.table_name LIKE '%memory_traces' OR t.table_name LIKE '%memory_scopes')`
      : `SELECT t.name, 'main' AS schema_name, lower(c.name) AS column_name FROM main.sqlite_master AS t
         JOIN pragma_table_info(t.name, 'main') AS c
         WHERE t.type = 'table'
           AND (t.name LIKE '%brain_meta' OR t.name LIKE '%memory_traces' OR t.name LIKE '%memory_scopes')`,
  );
  const tables = new Map<string, { schema: string; columns: Set<string> }>();
  for (const { name, schema_name, column_name } of columns) {
    let table = tables.get(name);
    if (!table) {
      table = { schema: schema_name, columns: new Set() };
      tables.set(name, table);
    }
    table.columns.add(column_name);
  }
  const found: { prefix: string; qualifiedName: string }[] = [];
  for (const [name, table] of tables) {
    const normalized = name.toLowerCase();
    if (postgres && name !== normalized) continue;
    const marker = markers.find((suffix) => normalized.endsWith(suffix));
    if (!marker) continue;
    const prefix = normalized.slice(0, -marker.length);
    if (prefix !== '' && !BRAIN_PREFIX.test(prefix)) continue;
    if (!OWNERSHIP_COLUMNS[marker].every((column) => table.columns.has(column))) continue;
    const schema = table.schema.replaceAll('"', '""');
    found.push({ prefix, qualifiedName: `"${schema}"."${name}"` });
  }
  return found;
}

/** A Brain table family of a PostgreSQL schema: its prefix, and whether the role may read every table of it. */
export interface PostgresBrainFamily {
  prefix: string;
  readable: boolean;
}

/**
 * Every Brain table family in `schema` of a PostgreSQL database but the one `except` names, read from `pg_catalog`,
 * which lists every relation whatever the role may read (`information_schema` lists only those it holds a privilege
 * on). A family is a prefix with a marker table (`brain_meta`, `memory_traces` or `memory_scopes`) whose live columns
 * hold the marker's ownership signature; a table that only shares a suffix, or whose name is not lower case, is no
 * family. A family is `readable` when the role holds `SELECT` on every Brain table of it that exists, read with
 * `has_table_privilege` for those tables alone, so a table the role may not read fails no statement. Sorted by prefix.
 *
 * @param adapter - A PostgreSQL adapter, or the routing view of one, whose statements run on a holder's transaction.
 * @param schema - The schema to read.
 * @param except - A prefix whose family is left out (the caller's own), lower case.
 * @internal
 */
export async function findPostgresBrainFamilies(
  adapter: StorageAdapter,
  schema: string,
  except?: string,
): Promise<PostgresBrainFamily[]> {
  const columns = await adapter.all<{ name: string; column_name: string }>(
    `SELECT c.relname AS name, a.attname AS column_name
       FROM pg_catalog.pg_class AS c
       JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
       JOIN pg_catalog.pg_attribute AS a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
      WHERE n.nspname = ? AND c.relkind IN ('r', 'p')
        AND (c.relname LIKE '%brain_meta' OR c.relname LIKE '%memory_traces' OR c.relname LIKE '%memory_scopes')`,
    [schema],
  );
  const tables = new Map<string, Set<string>>();
  for (const { name, column_name } of columns) {
    let held = tables.get(name);
    if (!held) {
      held = new Set();
      tables.set(name, held);
    }
    held.add(column_name);
  }
  const markers = Object.keys(OWNERSHIP_COLUMNS) as (keyof typeof OWNERSHIP_COLUMNS)[];
  const prefixes = new Set<string>();
  for (const [name, held] of tables) {
    if (name !== name.toLowerCase()) continue;
    const marker = markers.find((suffix) => name.endsWith(suffix));
    if (!marker) continue;
    const prefix = name.slice(0, -marker.length);
    if (prefix !== '' && !BRAIN_PREFIX.test(prefix)) continue;
    if (prefix === except) continue;
    if (OWNERSHIP_COLUMNS[marker].every((column) => held.has(column))) prefixes.add(prefix);
  }
  if (prefixes.size === 0) return [];
  const names = [...prefixes].flatMap((prefix) => BRAIN_TABLES.map((table) => `${prefix}${table}`));
  const relations = await adapter.all<{ name: string; readable: boolean }>(
    `SELECT c.relname AS name, has_table_privilege(c.oid, 'SELECT') AS readable
       FROM pg_catalog.pg_class AS c
       JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
      WHERE n.nspname = ? AND c.relkind IN ('r', 'p') AND c.relname IN (${names.map(() => '?').join(', ')})`,
    [schema, ...names],
  );
  const readable = new Map(relations.map(({ name, readable: may }) => [name, may === true]));
  return [...prefixes]
    .sort()
    .map((prefix) => ({ prefix, readable: BRAIN_TABLES.every((table) => readable.get(`${prefix}${table}`) !== false) }));
}

/** Checks a table in the database scope in which Brain creates its tables. */
export async function hasBrainMarker(adapter: StorageAdapter, table: string): Promise<boolean> {
  if (adapter.kind.includes('postgres')) {
    return Boolean(await adapter.get(
      "SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = ? AND table_type = 'BASE TABLE'",
      [table],
    ));
  }
  return Boolean(await adapter.get("SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = ? COLLATE NOCASE", [table]));
}

/** The fixed index name for a Brain table, within PostgreSQL's 63-byte identifier limit. */
export function brainIndexName(prefix: string, name: string): string {
  const full = `idx_${prefix}${name}`;
  return full.length <= 63 ? full : `${full.slice(0, 54)}_${sha256Hex(full).slice(0, 8)}`;
}
