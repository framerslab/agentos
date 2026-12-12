/**
 * @fileoverview One lock per PostgreSQL adapter a souled agent keeps its store on, for the transactions the memory
 * store opens on it.
 *
 * A souled agent runs each person's writes, compiles and deletions on a chain of their own, so a retention sweep of
 * one person, a deletion of another and a third's write can each open a transaction on the store's adapter at the
 * same moment. The agent's store may be on an adapter object whose transactions share one client
 * (`Brain.openWithAdapter`'s docs describe the hazard), so on the adapter a souled agent marks
 * ({@link serializeTransactionsOn}) the transactions this library opens run one after another. Reads and writes
 * outside a transaction stay concurrent, and a transaction the host runs on the adapter itself sits outside the lock.
 * An adapter no souled agent marked is not locked: its transactions run as the adapter runs them.
 *
 * @module memory/retrieval/store/adapterTransactionLock
 * @internal
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { StorageAdapter } from '@framers/sql-storage-adapter';
import { physicalAdapterOf } from './adapterAlias.js';

/** A lock held by the work it runs; `held` turns false once that work has settled. */
interface HeldLock {
  readonly adapter: StorageAdapter;
  held: boolean;
}

/** The adapters whose transactions run one at a time: each a PostgreSQL adapter a souled agent keeps its store on. */
const serialized = new WeakSet<StorageAdapter>();

/** The end of the chain of transactions each adapter runs through the lock. */
const tails = new WeakMap<StorageAdapter, Promise<void>>();

/**
 * The locks the running work holds. A transaction opened inside one, on the same adapter, runs at once: waiting for
 * the lock its own caller holds would never end. Made on the first locked transaction.
 */
let holding: AsyncLocalStorage<readonly HeldLock[]> | undefined;

/** Whether `adapter` is a PostgreSQL adapter, read as the Brain reads it. */
function isPostgres(adapter: StorageAdapter): boolean {
  return String(adapter.kind).includes('postgres');
}

/**
 * Marks `adapter` as one whose transactions run one at a time through {@link withAdapterTransactionLock}, for as long
 * as the adapter object lives. A souled agent marks the PostgreSQL adapter it keeps its store on, before the store
 * opens. An adapter of any other kind is left unmarked: SQLite adapters order their own transactions. A routing view
 * and the adapter behind it share one mark and one lock.
 *
 * @param adapter - The adapter the store is about to open on.
 * @internal
 */
export function serializeTransactionsOn(adapter: StorageAdapter): void {
  if (isPostgres(adapter)) serialized.add(physicalAdapterOf(adapter));
}

/**
 * Runs `work`, which opens a transaction on `adapter`. On an adapter {@link serializeTransactionsOn} marked, it runs
 * once every transaction this lock started earlier on the same adapter has ended; on any other adapter it runs at
 * once. Work that already holds the adapter's lock (a transaction opened inside another) runs at once too. The lock
 * is released when `work` settles, whether it resolves or rejects.
 *
 * @param adapter - The adapter the transaction is opened on.
 * @param work - Opens the transaction and resolves with its result.
 * @returns What `work` resolves with.
 * @internal
 */
export function withAdapterTransactionLock<T>(adapter: StorageAdapter, work: () => Promise<T>): Promise<T> {
  // A routing view and the adapter behind it are one store: one lock.
  const physical = physicalAdapterOf(adapter);
  if (!serialized.has(physical)) return work();
  holding ??= new AsyncLocalStorage<readonly HeldLock[]>();
  const store = holding;
  const held = store.getStore() ?? [];
  if (held.some((lock) => lock.adapter === physical && lock.held)) return work();
  const lock: HeldLock = { adapter: physical, held: false };
  const run = (tails.get(physical) ?? Promise.resolve()).then(() => {
    lock.held = true;
    return store.run([...held, lock], work);
  });
  const release = (): void => {
    lock.held = false;
  };
  tails.set(physical, run.then(release, release));
  return run;
}

/** An active `Brain.transaction()` handle for a physical adapter in the current async context. */
interface ActiveTransaction {
  readonly adapter: StorageAdapter;
  readonly trx: StorageAdapter;
  active: boolean;
}

/**
 * Active `Brain.transaction()` handles in the current async context, innermost first.
 * Made lazily on the first `Brain.transaction()` call.
 */
let activeTransactions: AsyncLocalStorage<readonly ActiveTransaction[]> | undefined;

/**
 * Runs `work` while recording `trx` as the active transaction for `adapter` in this async context.
 * Marks the entry inactive as soon as `work` settles so detached continuations never reuse an ended transaction.
 *
 * @internal
 */
export function runWithActiveTransaction<T>(
  adapter: StorageAdapter,
  trx: StorageAdapter,
  work: () => Promise<T>,
): Promise<T> {
  const physical = physicalAdapterOf(adapter);
  activeTransactions ??= new AsyncLocalStorage<readonly ActiveTransaction[]>();
  const store = activeTransactions;
  const current = store.getStore() ?? [];
  const entry: ActiveTransaction = { adapter: physical, trx, active: true };
  return store.run([entry, ...current], async () => {
    try {
      return await work();
    } finally {
      entry.active = false;
    }
  });
}

/**
 * Returns the active `Brain.transaction()` handle for `adapter` in the current async context,
 * or `undefined` when outside a `Brain.transaction()` callback.
 *
 * @internal
 */
export function activeTransactionOf(adapter: StorageAdapter): StorageAdapter | undefined {
  const held = activeTransactions?.getStore();
  if (!held || held.length === 0) return undefined;
  const physical = physicalAdapterOf(adapter);
  return held.find((entry) => entry.adapter === physical && entry.active)?.trx;
}

/** A savepoint held by the running work on a transaction handle. */
interface HeldSavepoint {
  readonly trx: StorageAdapter;
  held: boolean;
}

/** Per-transaction-handle promise tail serializing sibling savepoint lifecycles. */
const savepointTails = new WeakMap<StorageAdapter, Promise<void>>();

/** Savepoints held by the current async context so nested savepoints run without waiting on themselves. */
let heldSavepoints: AsyncLocalStorage<readonly HeldSavepoint[]> | undefined;

/** Monotonic sequence for savepoint names so nested or sequential savepoints never collide. */
let savepointSeq = 0;

/**
 * Runs `work` inside a SQL `SAVEPOINT` on `trx`, serializing sibling savepoints on the same
 * transaction handle so concurrent calls inside one outer `Brain.transaction()` never interleave
 * LIFO `SAVEPOINT` / `RELEASE SAVEPOINT` lifecycles. Nested calls from within `work` on the same
 * handle execute immediately as inner savepoints without deadlocking.
 *
 * Works identically on SQLite (`better-sqlite3` / `sql.js`) and PostgreSQL. On failure, rolls back
 * to and releases the savepoint so partial writes are undone and the outer transaction remains usable.
 *
 * @internal
 */
export function runWithSavepoint<T>(
  trx: StorageAdapter,
  work: (trx: StorageAdapter) => Promise<T>,
): Promise<T> {
  const execute = async (): Promise<T> => {
    const sp = `agentos_sp_${++savepointSeq}`;
    await trx.run(`SAVEPOINT ${sp}`);
    try {
      const result = await work(trx);
      await trx.run(`RELEASE SAVEPOINT ${sp}`);
      return result;
    } catch (error) {
      try {
        await trx.run(`ROLLBACK TO SAVEPOINT ${sp}`);
        await trx.run(`RELEASE SAVEPOINT ${sp}`);
      } catch {
        // Outer transaction already aborted or closed.
      }
      throw error;
    }
  };

  heldSavepoints ??= new AsyncLocalStorage<readonly HeldSavepoint[]>();
  const store = heldSavepoints;
  const held = store.getStore() ?? [];
  if (held.some((entry) => entry.trx === trx && entry.held)) {
    return execute();
  }

  const entry: HeldSavepoint = { trx, held: false };
  const run = (savepointTails.get(trx) ?? Promise.resolve()).then(() => {
    entry.held = true;
    return store.run([...held, entry], async () => {
      try {
        return await execute();
      } finally {
        entry.held = false;
      }
    });
  });
  savepointTails.set(
    trx,
    run.then(
      () => undefined,
      () => undefined,
    ),
  );
  return run;
}
