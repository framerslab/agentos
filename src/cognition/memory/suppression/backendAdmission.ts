/**
 * @module memory/suppression/backendAdmission
 *
 * The checks a database passes before per-user wiki memory writes to it: which backend an adapter is, whether that
 * backend is admitted, and SQLite's `secure_delete` set and read back on every connection wiki memory uses, a
 * connection the host passes and a {@link SqlLearningStore}'s included. A check that fails refuses with
 * `WikiMemoryError('WIKI_BACKEND_UNPROVED')` and one `memory.wiki_refused` line, before any write.
 */
import { createStorageFeatures, type StorageAdapter } from '@framers/sql-storage-adapter';
import { WikiMemoryError } from '../../../api/runtime/wikiMemoryError.js';
import { SqlLearningStore } from '../../learning/store/SqlLearningStore.js';
import type { LearningStore } from '../../learning/store/LearningStore.js';
import { memoryLog } from '../log.js';

/** The backends a full proof run can admit. */
export type WikiBackend = 'native-sqlite' | 'sqljs-node-single' | 'postgres';

/**
 * The backends admitted for per-user wiki memory. A backend is listed only once every proof of it passes in CI; none
 * is listed yet.
 */
export const ADMITTED_WIKI_BACKENDS: readonly WikiBackend[] = Object.freeze([]);

/** What an admitted adapter is, as {@link admitWikiBackend} found it. */
export interface BackendAdmission {
  backend: WikiBackend;
  ownership: 'owned' | 'borrowed';
  /** How a write is ordered against a deletion: an in-process lock on one handle, or a table lock in the write's transaction. */
  barrier: 'in-process' | 'table-lock';
}

/** Refuses with `WIKI_BACKEND_UNPROVED` and writes its one line. */
function unproved(message: string): never {
  memoryLog.warn('memory.wiki_refused', { code: 'WIKI_BACKEND_UNPROVED' });
  throw new WikiMemoryError('WIKI_BACKEND_UNPROVED', message);
}

/** Whether this code runs in Node, where a sql.js adapter can keep its image in a file. */
function runsInNode(): boolean {
  return typeof process !== 'undefined' && typeof process.versions?.node === 'string';
}

/** Whether a sql.js adapter saves its image to a file: the path its open was given, which `:memory:` leaves unset. */
function sqlJsFileOf(adapter: StorageAdapter): boolean {
  const descriptor = Object.getOwnPropertyDescriptor(adapter, 'filePath');
  return descriptor !== undefined && 'value' in descriptor && typeof descriptor.value === 'string' && descriptor.value !== '';
}

/**
 * Turns SQLite's `secure_delete` on for an adapter's connection and reads it back: a deleted row's bytes are then
 * overwritten in the page its delete writes. No-op on PostgreSQL, whose dialect has no such setting.
 *
 * @throws {WikiMemoryError} `WIKI_BACKEND_UNPROVED` when the pragma cannot be set or does not read back as on.
 * @internal
 */
export async function ensureSecureDelete(adapter: StorageAdapter): Promise<void> {
  const statement = createStorageFeatures(adapter).dialect.pragma('secure_delete', 'ON');
  if (statement === null) return;
  let value: unknown;
  try {
    await adapter.exec(statement);
    const row = await adapter.get<Record<string, unknown>>('PRAGMA secure_delete');
    value = row === null ? undefined : Object.values(row)[0];
  } catch {
    unproved('wiki memory could not turn on secure_delete for a SQLite connection; pass an adapter that accepts PRAGMA secure_delete = ON');
  }
  if (Number(value) !== 1) {
    unproved('wiki memory could not turn on secure_delete for a SQLite connection: it does not read back as on; pass an adapter that keeps PRAGMA secure_delete = ON');
  }
}

/**
 * The backend an adapter is, read from its kind and, for sql.js, the file it saves to: `better-sqlite3` is
 * `native-sqlite`, a sql.js adapter opened on a file in Node is `sqljs-node-single`, and an adapter whose kind names
 * PostgreSQL is `postgres`. Nothing else is guessed.
 *
 * @throws {WikiMemoryError} `WIKI_BACKEND_UNPROVED` for any other adapter: an IndexedDB adapter, a sql.js adapter
 *   outside Node or on `:memory:`, or a kind this check does not know.
 */
export async function classifyBackend(adapter: StorageAdapter): Promise<WikiBackend> {
  const kind = typeof adapter?.kind === 'string' ? adapter.kind : '';
  if (kind === 'better-sqlite3') return 'native-sqlite';
  if (kind === 'sqljs' && adapter.capabilities?.has('persistence') && runsInNode() && sqlJsFileOf(adapter)) {
    return 'sqljs-node-single';
  }
  if (kind.includes('postgres')) return 'postgres';
  return unproved('wiki memory cannot prove deletion on this storage adapter; use better-sqlite3, sql.js in Node or PostgreSQL');
}

/**
 * The system identifier of the PostgreSQL cluster an adapter reaches, read with `pg_control_system()` in a statement of
 * its own and as text, so every digit is kept; undefined when the role may not run the function or the read fails.
 */
async function clusterIdentifierOf(adapter: StorageAdapter): Promise<string | undefined> {
  try {
    const row = await adapter.get<{ id: string | null }>('SELECT system_identifier::text AS id FROM pg_control_system()');
    return typeof row?.id === 'string' && row.id !== '' ? row.id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The file a SQLite adapter's main database lives in (`PRAGMA database_list`), as SQLite names it; empty for a database
 * held in memory, or when the list cannot be read.
 *
 * @internal
 */
export async function sqliteMainFileOf(adapter: StorageAdapter): Promise<string> {
  try {
    const rows = await adapter.all<{ name?: unknown; file?: unknown }>('PRAGMA database_list');
    const main = rows.find((row) => row.name === 'main');
    return typeof main?.file === 'string' ? main.file : '';
  } catch {
    return '';
  }
}

/**
 * Checks where a store's tombstone copy lives, as per-user wiki memory's own field requires it to: out of what a
 * restore of the store replaces.
 *
 * - A PostgreSQL store's copy on PostgreSQL is on another cluster, proved by each side's cluster identifier
 *   (`pg_control_system()`), read in a statement of its own on each adapter, one after the other. Both must be readable
 *   and differ: a copy in another database or schema of the store's cluster goes back with a restore of that cluster,
 *   and a physical copy of the cluster shares its identifier.
 * - A PostgreSQL store's copy on SQLite is a native file (better-sqlite3) whose main database is a file on disk. A
 *   database held in memory (`:memory:`) is gone when its adapter closes, and a sql.js copy saves its whole image from a
 *   process's memory, so both are refused.
 * - A SQLite store's copy is checked when it is opened ({@link ensureSecureDelete}, and a sql.js copy against its
 *   primary); this check adds nothing for it.
 *
 * The legacy folder preset (`souledAgent()` with `soulStore` and `tombstoneCopy`) keeps its own check: a copy's ledger
 * tables differ from the store's, another database of the same cluster included.
 *
 * @throws {WikiMemoryError} `WIKI_BACKEND_UNPROVED`, with one `memory.wiki_refused` line, before any write.
 * @internal
 */
export async function checkWikiCopyPlacement(store: StorageAdapter, copy: StorageAdapter): Promise<void> {
  if ((await classifyBackend(store)) !== 'postgres') return;
  const copyBackend = await classifyBackend(copy);
  if (copyBackend === 'native-sqlite') {
    if ((await sqliteMainFileOf(copy)) === '') {
      unproved("a PostgreSQL store's tombstone copy on SQLite must be a file on disk; a database held in memory is refused");
    }
    return;
  }
  if (copyBackend !== 'postgres') {
    unproved("a PostgreSQL store's tombstone copy on SQLite needs native better-sqlite3; a sql.js copy is refused");
  }
  const storeCluster = await clusterIdentifierOf(store);
  const copyCluster = await clusterIdentifierOf(copy);
  if (storeCluster === undefined || copyCluster === undefined) {
    unproved(
      "the cluster of the store or of its tombstone copy cannot be read (pg_control_system()); the copy cannot be proved to be on another cluster",
    );
  }
  if (storeCluster === copyCluster) {
    unproved("the tombstone copy is on the store's own PostgreSQL cluster; put it on another cluster");
  }
}

/**
 * Admits an adapter for per-user wiki memory: its backend named and admitted, with transactions, and `secure_delete`
 * read back on SQLite. The copy's adapter is admitted as a pair with the store's, placed as
 * {@link checkWikiCopyPlacement} requires.
 *
 * @throws {WikiMemoryError} `WIKI_BACKEND_UNPROVED`, with one `memory.wiki_refused` line, before any write: no backend
 *   is admitted yet.
 */
export async function admitWikiBackend(
  adapter: StorageAdapter,
  ownership: 'owned' | 'borrowed',
  copy?: StorageAdapter,
): Promise<BackendAdmission> {
  const backend = await classifyBackend(adapter);
  const copyBackend = copy === undefined ? undefined : await classifyBackend(copy);
  if (copy !== undefined) await checkWikiCopyPlacement(adapter, copy);
  for (const each of copyBackend === undefined ? [backend] : [backend, copyBackend]) {
    if (!ADMITTED_WIKI_BACKENDS.includes(each)) {
      unproved(`per-user wiki memory is not admitted on the ${each} backend yet`);
    }
  }
  for (const each of copy === undefined ? [adapter] : [adapter, copy]) {
    if (!each.capabilities.has('transactions')) unproved('wiki memory needs a storage adapter with transactions');
    await ensureSecureDelete(each);
  }
  return { backend, ownership, barrier: backend === 'postgres' ? 'table-lock' : 'in-process' };
}

/**
 * The adapter of a host's learning store, checked: a {@link SqlLearningStore} gets `secure_delete` set and read back
 * on its adapter, so a forgotten learner's deleted rows leave no bytes behind.
 *
 * @returns The store's adapter; `undefined` when the host passed no store.
 * @throws {WikiMemoryError} `WIKI_BACKEND_UNPROVED` for any other store, whose deletes cannot be proved.
 */
export async function checkLearningStoreReachable(store: LearningStore | undefined): Promise<StorageAdapter | undefined> {
  if (store === undefined) return undefined;
  if (!(store instanceof SqlLearningStore)) {
    unproved('wiki memory can prove deletion only in a SqlLearningStore; pass learning.store as a SqlLearningStore');
  }
  const adapter = store.storageAdapter;
  await ensureSecureDelete(adapter);
  return adapter;
}
