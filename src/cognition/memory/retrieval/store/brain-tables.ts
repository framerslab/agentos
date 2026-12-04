import type { StorageAdapter } from '@framers/sql-storage-adapter';
import { sha256Hex } from '../../../../core/utils/sha256.js';
import { createLogger } from '../../../../core/logging/loggerFactory.js';
import { CONVERSATION_SCOPE_TABLES, LEGACY_OWNER_TABLE, PORTABLE_TABLES } from './portable-tables.js';

const BRAIN_TABLES = [
  ...PORTABLE_TABLES,
  ...CONVERSATION_SCOPE_TABLES,
  LEGACY_OWNER_TABLE,
  'memory_traces_fts',
] as const;

/** Physical table names for the Brain schema. Portable names are the map keys. */
export type BrainTableNames = Readonly<Record<(typeof BRAIN_TABLES)[number], string>>;

/** Builds the names shared by the Brain, migrations and store consumers. */
export function brainTableNames(prefix = ''): BrainTableNames {
  if (typeof prefix !== 'string' || (prefix !== '' && !/^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(prefix))) {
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
    createLogger('Brain').info('Using existing unprefixed Brain tables.');
  }
  return '';
}

async function hasBrainTableFamily(adapter: StorageAdapter, prefix: string): Promise<boolean> {
  const tables = brainTableNames(prefix);
  return (await hasBrainMarker(adapter, tables.brain_meta))
    || (await hasBrainMarker(adapter, tables.archived_traces))
    || (await hasBrainMarker(adapter, tables.archive_access_log));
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
