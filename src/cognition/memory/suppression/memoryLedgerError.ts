/**
 * @module memory/suppression/memoryLedgerError
 *
 * Why a ledger-checked operation of memory was refused: a re-application of the tombstones that left rows of a
 * forgotten subject in the store. The message never holds an id, a key, a hash, an identity or a mark.
 */

/** The codes a {@link MemoryLedgerError} carries. */
export type MemoryLedgerErrorCode = 'LEDGER_REAPPLY_FAILED';

/** Why a ledger-checked operation of memory was refused. The message never holds an id, a key, a hash or a mark. */
export class MemoryLedgerError extends Error {
  override readonly name = 'MemoryLedgerError';
  constructor(
    readonly code: MemoryLedgerErrorCode,
    message: string,
  ) {
    super(message);
  }
}
