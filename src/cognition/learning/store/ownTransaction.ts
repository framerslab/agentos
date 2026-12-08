/**
 * @module learning/store/ownTransaction
 *
 * Which transactions of a learning store are the library's own. The library opens each of its reads and each of its
 * writes of learning rows through the store's `transaction`, as the caller reaches it, so a wrapper of the store that
 * changes its transactions changes these too. A store whose transactions a memory store's write barrier orders (the
 * SQL store on PostgreSQL) runs these as before, and runs every other call of its `transaction`, a host's, with the
 * barrier held alone (`SqlLearningStore.transaction`): a host's function may write anything, a tombstone included, and
 * nothing about it tells the store what.
 *
 * The mark lives in the caller's async context, from the library's call up to the store's `transaction`, and is
 * cleared inside the function the transaction runs: a call that function makes on a store is not the library's own.
 *
 * @internal
 */
import { AsyncLocalStorage } from 'node:async_hooks';

/** True from the library's call up to the store's `transaction`; false inside the function it runs. Made at first use. */
let own: AsyncLocalStorage<boolean> | undefined;

/**
 * Runs `open`, which opens one transaction of a learning store through its `transaction`, as the library's own: a read,
 * or a write of learning rows the library checks itself.
 *
 * @internal
 */
export function asOwnTransaction<T>(open: () => Promise<T>): Promise<T> {
  own ??= new AsyncLocalStorage<boolean>();
  return own.run(true, open);
}

/** Whether the caller runs inside {@link asOwnTransaction} and outside the function of the transaction it opened. @internal */
export function isOwnTransaction(): boolean {
  return own?.getStore() === true;
}

/** Runs `work`, the function of a transaction, where a call it makes on a store is not the library's own. @internal */
export function outsideOwnTransaction<T>(work: () => Promise<T>): Promise<T> {
  return own === undefined ? work() : own.run(false, work);
}
