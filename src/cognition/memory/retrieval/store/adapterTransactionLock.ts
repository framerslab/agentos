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
import type { StorageAdapter, StorageParameters } from '@framers/sql-storage-adapter';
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
 * When `options.guard` is not `false`, passes a guarded view of `trx` to `work` whose direct
 * `run`/`get`/`all`/`exec`/`batch` calls share the same FIFO queue as {@link runWithSavepoint},
 * preventing concurrent direct writes on `trx` from overlapping with or being undone by a batch
 * savepoint rollback.
 *
 * @internal
 */
export function runWithActiveTransaction<T>(
  adapter: StorageAdapter,
  trx: StorageAdapter,
  work: (trx: StorageAdapter) => Promise<T>,
  options?: { guard?: boolean },
): Promise<T> {
  const physical = physicalAdapterOf(adapter);
  activeTransactions ??= new AsyncLocalStorage<readonly ActiveTransaction[]>();
  const store = activeTransactions;
  const current = store.getStore() ?? [];
  const entry: ActiveTransaction = { adapter: physical, trx, active: true };
  const handle = options?.guard === false ? trx : guardTransactionHandle(trx);
  return store.run([entry, ...current], async () => {
    try {
      return await work(handle);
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

/**
 * Per-transaction-handle FIFO promise tail shared by direct guarded handle operations and
 * {@link runWithSavepoint}. Serializing both on one tail guarantees that an in-flight direct write
 * completes before a subsequent savepoint opens, and a direct write issued while a savepoint is
 * open waits until the savepoint releases or rolls back — so a savepoint rollback never undoes
 * an unrelated direct write on the outer transaction handle.
 */
const transactionQueues = new WeakMap<StorageAdapter, Promise<void>>();

/** Cached guarded proxy per raw transaction handle. */
const guardedHandles = new WeakMap<StorageAdapter, StorageAdapter>();

/** Savepoints held by the current async context so nested savepoints and in-savepoint writes never deadlock. */
let heldSavepoints: AsyncLocalStorage<readonly HeldSavepoint[]> | undefined;

/** Monotonic sequence for savepoint names so nested or sequential savepoints never collide. */
let savepointSeq = 0;

/** Whether the current async context is executing inside an active savepoint on `rawTrx`. */
function isInsideSavepoint(rawTrx: StorageAdapter): boolean {
  return Boolean(heldSavepoints?.getStore()?.some((entry) => entry.trx === rawTrx && entry.held));
}

/** Enqueues `task` onto the FIFO queue for `rawTrx` so operations run one after another. */
function enqueueOnTransaction<T>(rawTrx: StorageAdapter, task: () => Promise<T>): Promise<T> {
  const run = (transactionQueues.get(rawTrx) ?? Promise.resolve()).then(task);
  transactionQueues.set(
    rawTrx,
    run.then(
      () => undefined,
      () => undefined,
    ),
  );
  return run;
}

/**
 * Returns a transparent proxy over `rawTrx` whose `run`/`get`/`all`/`exec`/`batch` methods
 * serialize with {@link runWithSavepoint} on the same handle when called outside an active
 * savepoint context.
 */
function guardTransactionHandle(rawTrx: StorageAdapter): StorageAdapter {
  const existing = guardedHandles.get(rawTrx);
  if (existing) return existing;
  const runSerialized = <R>(op: () => Promise<R>): Promise<R> =>
    isInsideSavepoint(rawTrx) ? op() : enqueueOnTransaction(rawTrx, op);
  const proxy: StorageAdapter = new Proxy(rawTrx, {
    get(target, property) {
      if (property === 'run' && typeof target.run === 'function') {
        return (sql: string, params?: StorageParameters) => runSerialized(() => target.run(sql, params));
      }
      if (property === 'get' && typeof target.get === 'function') {
        return <R = unknown>(sql: string, params?: StorageParameters) =>
          runSerialized(() => target.get<R>(sql, params));
      }
      if (property === 'all' && typeof target.all === 'function') {
        return <R = unknown>(sql: string, params?: StorageParameters) =>
          runSerialized(() => target.all<R>(sql, params));
      }
      if (property === 'exec' && typeof target.exec === 'function') {
        return (sql: string) => runSerialized(() => target.exec(sql));
      }
      if (property === 'batch') {
        const own = Reflect.get(target, property, target) as unknown;
        if (typeof own !== 'function') return own;
        return (operations: unknown) =>
          runSerialized(() => (own as (ops: unknown) => Promise<unknown>).call(target, operations));
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  guardedHandles.set(rawTrx, proxy);
  return proxy;
}

/**
 * Runs `work` inside a SQL `SAVEPOINT` on `trx`, sharing a FIFO queue with direct statements
 * on the guarded `Brain.transaction()` handle so concurrent writes never overlap with or get
 * undone by a savepoint rollback, and sibling savepoints never interleave LIFO lifecycles.
 * Nested calls from within `work` on the same handle execute immediately as inner savepoints
 * without deadlocking.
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
  return enqueueOnTransaction(trx, () => {
    entry.held = true;
    return store.run([...held, entry], async () => {
      try {
        return await execute();
      } finally {
        entry.held = false;
      }
    });
  });
}
