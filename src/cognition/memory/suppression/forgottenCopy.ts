/**
 * @module memory/suppression/forgottenCopy
 *
 * Opens the database that holds the second copy of a store's forgotten-user ledger: a SQLite file of its own, kept
 * outside the store's database so that a restore of the store does not replace it, or an adapter the host holds.
 */
import { createStorageFeatures, resolveStorageAdapter, type StorageAdapter } from '@framers/sql-storage-adapter';
import { WikiMemoryError } from '../../../api/runtime/wikiMemoryError.js';
import { memoryLog } from '../log.js';
import { ensureSecureDelete, sqliteMainFileOf } from './backendAdmission.js';
import { assertSeparateSqlJsCopy } from './ForgottenLedger.js';

/** A tombstone copy the caller named by its file: opened here, so the caller closes it. */
export interface OwnedForgottenCopy {
  adapter: StorageAdapter;
  /** Whether the file was there before. */
  existed: boolean;
  owned: true;
}

/** A tombstone copy the caller passed as an adapter: never closed here. */
export interface BorrowedForgottenCopy {
  adapter: StorageAdapter;
  owned: false;
}

/**
 * What {@link openForgottenCopy} opens: a file by its path, or an adapter the caller holds. With `native`, a file is
 * opened with better-sqlite3 alone, as the copy of a PostgreSQL store under per-user wiki memory's own field must be.
 */
export type ForgottenCopyInput =
  | string
  | { path: string; native?: boolean }
  | { adapter: StorageAdapter; primary?: StorageAdapter };

/**
 * Opens the database that holds the tombstone copy.
 *
 * - A file path (a string or `{ path }`): the SQLite file is opened, made when missing, with `secure_delete` on. The
 *   file keeps SQLite's default rollback journal, so a closed copy is one file. `existed` tells whether the file was
 *   there before, and the caller closes the adapter.
 * - `{ path, native: true }`: the file is opened with better-sqlite3 alone, and must be a file on disk. Where that
 *   binding cannot be loaded, or the path names a database held in memory (`:memory:`), the copy is refused before any
 *   statement runs, never opened with sql.js.
 * - `{ adapter }`: an adapter the caller holds and closes (`owned: false`). On SQLite it gets `secure_delete`
 *   set and read back. A sql.js copy also needs `primary` so the files can be checked before its first statement.
 *
 * @throws When the file is there and is not a SQLite database; no handle is left open.
 * @throws {WikiMemoryError} `WIKI_BACKEND_UNPROVED` when a SQLite adapter passed in cannot keep `secure_delete` on, or
 *   when `native` is asked for and better-sqlite3 cannot open the file.
 * @throws {ForgottenLedgerError} `COPY_UNAVAILABLE` when a borrowed sql.js copy cannot be proved separate from its primary.
 *
 * @example
 * const { adapter: copy } = await openForgottenCopy('./memory/.store/forgotten.sqlite');
 * const ledger = await ForgottenLedger.open({ primary: storeAdapter, copy });
 */
export async function openForgottenCopy(input: string | { path: string; native?: boolean }): Promise<OwnedForgottenCopy>;
export async function openForgottenCopy(input: { adapter: StorageAdapter; primary?: StorageAdapter }): Promise<BorrowedForgottenCopy>;
export async function openForgottenCopy(input: ForgottenCopyInput): Promise<OwnedForgottenCopy | BorrowedForgottenCopy>;
export async function openForgottenCopy(input: ForgottenCopyInput): Promise<OwnedForgottenCopy | BorrowedForgottenCopy> {
  if (typeof input === 'object' && input !== null && 'adapter' in input) {
    if (input.adapter.kind === 'sqljs') await assertSeparateSqlJsCopy(input.primary, input.adapter);
    await ensureSecureDelete(input.adapter);
    return { adapter: input.adapter, owned: false };
  }
  const filePath = typeof input === 'string' ? input : input.path;
  const native = typeof input === 'object' && input.native === true;
  // A copy held in memory is gone when its adapter closes: a native copy is a file on disk.
  if (native && (filePath === '' || filePath === ':memory:' || filePath.startsWith('file::memory:'))) refuseNonNative(true);
  // The path form checks whether it needs to create the file.
  const fs = await import('node:fs');
  const existed = fs.existsSync(filePath);
  let adapter: StorageAdapter;
  try {
    adapter = await resolveStorageAdapter({ filePath, priority: native ? ['better-sqlite3'] : ['better-sqlite3', 'sqljs'], quiet: true });
  } catch (error) {
    if (native) refuseNonNative();
    throw error;
  }
  if (native && (adapter.kind !== 'better-sqlite3' || (await sqliteMainFileOf(adapter)) === '')) {
    const inMemory = adapter.kind === 'better-sqlite3';
    await adapter.close().catch(() => undefined);
    refuseNonNative(inMemory);
  }
  try {
    const secure = createStorageFeatures(adapter).dialect.pragma('secure_delete', 'ON');
    if (secure) await adapter.exec(secure);
  } catch (error) {
    // A file that is not a database fails at its first statement: the handle it opened is not left behind.
    await adapter.close().catch(() => undefined);
    throw error;
  }
  return { adapter, existed, owned: true };
}

/**
 * Refuses a copy that asked for a native file and could not have one, with one `memory.wiki_refused` line: better-sqlite3
 * cannot open the file here, or (`inMemory`) the database would be held in memory.
 */
function refuseNonNative(inMemory = false): never {
  memoryLog.warn('memory.wiki_refused', { code: 'WIKI_BACKEND_UNPROVED' });
  throw new WikiMemoryError(
    'WIKI_BACKEND_UNPROVED',
    inMemory
      ? 'the tombstone copy of a PostgreSQL store must be a file on disk; a database held in memory is refused'
      : 'the tombstone copy of a PostgreSQL store needs native better-sqlite3, which cannot open this file here; a sql.js copy is refused',
  );
}
