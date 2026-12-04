import type { StorageAdapter } from '@framers/sql-storage-adapter';
import { sha256Hex } from '../../../../core/utils/sha256.js';
import { createContentSafeConsole } from '../../../../core/logging/contentSafeConsole.js';
import { CONVERSATION_SCOPE_TABLES, LEGACY_OWNER_TABLE, PORTABLE_TABLES } from './portable-tables.js';

const BRAIN_TABLES = [
  ...PORTABLE_TABLES,
  ...CONVERSATION_SCOPE_TABLES,
  LEGACY_OWNER_TABLE,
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

/** Catalog entries for Brain ownership checks, including explicitly named table families. */
export async function findBrainOwnershipTables(
  adapter: StorageAdapter,
  markers: readonly ('brain_meta' | 'memory_traces' | 'memory_scopes')[],
): Promise<{ prefix: string; qualifiedName: string }[]> {
  const postgres = adapter.kind.includes('postgres');
  const tables = await adapter.all<{ name: string; schema_name: string }>(
    postgres
      ? `SELECT t.table_name AS name, t.table_schema AS schema_name
         FROM information_schema.tables AS t
         JOIN information_schema.columns AS c USING (table_catalog, table_schema, table_name)
         WHERE t.table_schema = current_schema() AND t.table_type = 'BASE TABLE' AND c.column_name = 'brain_id'`
      : `SELECT t.name, 'main' AS schema_name FROM main.sqlite_master AS t
         JOIN pragma_table_info(t.name, 'main') AS c
         WHERE t.type = 'table' AND c.name = 'brain_id' COLLATE NOCASE`,
  );
  const found: { prefix: string; qualifiedName: string }[] = [];
  for (const { name, schema_name } of tables) {
    const normalized = name.toLowerCase();
    if (postgres && name !== normalized) continue;
    const marker = markers.find((suffix) => normalized.endsWith(suffix));
    if (!marker) continue;
    const prefix = normalized.slice(0, -marker.length);
    if (prefix !== '' && !BRAIN_PREFIX.test(prefix)) continue;
    const schema = schema_name.replaceAll('"', '""');
    found.push({ prefix, qualifiedName: `"${schema}"."${name}"` });
  }
  return found;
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
