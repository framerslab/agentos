/**
 * @module memory/suppression/forgottenCopy
 *
 * Opens the database that holds the second copy of a store's forgotten-user ledger: a SQLite file of its own, kept
 * outside the store's database so that a restore of the store does not replace it, or an adapter the host holds.
 */
import { createStorageFeatures, resolveStorageAdapter, type StorageAdapter } from '@framers/sql-storage-adapter';
import { ensureSecureDelete } from './backendAdmission.js';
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

/** What {@link openForgottenCopy} opens: a file by its path, or an adapter the caller holds. */
export type ForgottenCopyInput = string | { path: string } | { adapter: StorageAdapter; primary?: StorageAdapter };

/**
 * Opens the database that holds the tombstone copy.
 *
 * - A file path (a string or `{ path }`): the SQLite file is opened, made when missing, with `secure_delete` on. The
 *   file keeps SQLite's default rollback journal, so a closed copy is one file. `existed` tells whether the file was
 *   there before, and the caller closes the adapter.
 * - `{ adapter }`: an adapter the caller holds and closes (`owned: false`). On SQLite it gets `secure_delete`
 *   set and read back. A sql.js copy also needs `primary` so the files can be checked before its first statement.
 *
 * @throws When the file is there and is not a SQLite database; no handle is left open.
 * @throws {WikiMemoryError} `WIKI_BACKEND_UNPROVED` when a SQLite adapter passed in cannot keep `secure_delete` on.
 * @throws {ForgottenLedgerError} `COPY_UNAVAILABLE` when a borrowed sql.js copy cannot be proved separate from its primary.
 *
 * @example
 * const { adapter: copy } = await openForgottenCopy('./memory/.store/forgotten.sqlite');
 * const ledger = await ForgottenLedger.open({ primary: storeAdapter, copy });
 */
export async function openForgottenCopy(input: string | { path: string }): Promise<OwnedForgottenCopy>;
export async function openForgottenCopy(input: { adapter: StorageAdapter; primary?: StorageAdapter }): Promise<BorrowedForgottenCopy>;
export async function openForgottenCopy(input: ForgottenCopyInput): Promise<OwnedForgottenCopy | BorrowedForgottenCopy>;
export async function openForgottenCopy(input: ForgottenCopyInput): Promise<OwnedForgottenCopy | BorrowedForgottenCopy> {
  if (typeof input === 'object' && input !== null && 'adapter' in input) {
    if (input.adapter.kind === 'sqljs') await assertSeparateSqlJsCopy(input.primary, input.adapter);
    await ensureSecureDelete(input.adapter);
    return { adapter: input.adapter, owned: false };
  }
  const filePath = typeof input === 'string' ? input : input.path;
  // The path form checks whether it needs to create the file.
  const fs = await import('node:fs');
  const existed = fs.existsSync(filePath);
  const adapter = await resolveStorageAdapter({ filePath, priority: ['better-sqlite3', 'sqljs'], quiet: true });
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
