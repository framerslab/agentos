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
import { types } from 'node:util';
import type { StorageAdapter, StorageParameters } from '@framers/sql-storage-adapter';
import { physicalAdapterOf, registerAdapterAlias } from './adapterAlias.js';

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

/** Error thrown when a queued or late statement tries to execute after its `Brain.transaction()` callback settled. */
const TRANSACTION_SETTLED_ERROR =
  'the Brain transaction this statement belonged to has settled: the statement was refused so it cannot run outside the transaction';

/** Per-invocation queue and lifecycle state for one `Brain.transaction()` call. */
interface TransactionSession {
  readonly rawTrx: StorageAdapter;
  tail: Promise<void>;
  closed: boolean;
}

/** An active `Brain.transaction()` handle for a physical adapter in the current async context. */
interface ActiveTransaction {
  readonly adapter: StorageAdapter;
  readonly session: TransactionSession;
  active: boolean;
}

/**
 * Active `Brain.transaction()` handles in the current async context, innermost first.
 * Made lazily on the first `Brain.transaction()` call.
 */
let activeTransactions: AsyncLocalStorage<readonly ActiveTransaction[]> | undefined;

/** A savepoint held by the running work on a transaction session. */
interface HeldSavepoint {
  readonly session: TransactionSession;
  held: boolean;
}

/** Fallback per-handle sessions for direct `runWithSavepoint` calls outside `runWithActiveTransaction`. */
const standaloneSessions = new WeakMap<StorageAdapter, TransactionSession>();

/** Savepoints held by the current async context so nested savepoints and in-savepoint writes never deadlock. */
let heldSavepoints: AsyncLocalStorage<readonly HeldSavepoint[]> | undefined;

/** Monotonic sequence for savepoint names so nested or sequential savepoints never collide. */
let savepointSeq = 0;

/** Whether the current async context is executing inside an active savepoint on `session`. */
function isInsideSavepoint(session: TransactionSession): boolean {
  return Boolean(heldSavepoints?.getStore()?.some((entry) => entry.session === session && entry.held));
}

/**
 * Enqueues `task` onto `session`'s FIFO queue. Refuses immediately if `session` is already closed,
 * and re-checks `session.closed` after waiting behind any prior in-flight operation so no queued
 * statement can reach the underlying connection after `COMMIT` or `ROLLBACK` begins.
 */
function enqueueOnSession<T>(session: TransactionSession, task: () => Promise<T>): Promise<T> {
  if (session.closed) {
    return Promise.reject(new Error(TRANSACTION_SETTLED_ERROR));
  }
  const run = session.tail.then(() => {
    if (session.closed) {
      throw new Error(TRANSACTION_SETTLED_ERROR);
    }
    return task();
  });
  session.tail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * Returns a transparent proxy over `session.rawTrx` whose `run`/`get`/`all`/`exec`/`batch` methods
 * serialize with {@link runWithSavepoint} on the same session when called outside an active
 * savepoint context, and reject once `session` has settled.
 */
function guardTransactionHandle(session: TransactionSession): StorageAdapter {
  const target = session.rawTrx;
  const runSerialized = <R>(op: () => Promise<R>): Promise<R> => {
    if (session.closed) {
      return Promise.reject(new Error(TRANSACTION_SETTLED_ERROR));
    }
    return isInsideSavepoint(session) ? op() : enqueueOnSession(session, op);
  };
  // Build the proxy over a fresh `{}` target so a frozen adapter that returns itself as `trx`
  // never triggers ECMAScript Proxy invariant TypeErrors on non-writable, non-configurable methods.
  return new Proxy({} as StorageAdapter, {
    get(_empty, property) {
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
    has(_empty, property) {
      return Reflect.has(target, property);
    },
  });
}

/**
 * Runs `work` while recording `trx` as the active transaction for `adapter` in this async context.
 * Uses a per-invocation session so closing one transaction never affects later transactions on an
 * adapter (such as SQLite) that reuses the same handle object.
 *
 * When `options.guard` is not `false`, passes a guarded view of `trx` to `work` whose direct
 * `run`/`get`/`all`/`exec`/`batch` calls share the same FIFO queue as {@link runWithSavepoint},
 * preventing concurrent direct writes on `trx` from overlapping with or being undone by a batch
 * savepoint rollback. Once `work` settles (resolves or rejects), the session closes immediately
 * so not-yet-started queued operations are refused and any already in-flight statement completes
 * before `adapter.transaction()` runs `COMMIT` or `ROLLBACK`.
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
  const session: TransactionSession = { rawTrx: trx, tail: Promise.resolve(), closed: false };
  const entry: ActiveTransaction = { adapter: physical, session, active: true };
  const guarded = options?.guard !== false;
  const handle = guarded ? guardTransactionHandle(session) : trx;
  return store.run([entry, ...current], async () => {
    try {
      return await work(handle);
    } finally {
      entry.active = false;
      session.closed = true;
      // Drain any already in-flight operation before returning so COMMIT/ROLLBACK never races it;
      // queued operations that have not started see `session.closed === true` and reject immediately.
      for (;;) {
        const tail = session.tail;
        await tail;
        if (tail === session.tail) break;
      }
    }
  });
}

type TransactionMethod = <T>(
  fn: (trx: StorageAdapter) => Promise<T>,
  options?: unknown,
) => Promise<T>;

/** Adapters whose `.transaction()` method already registers calls via {@link runWithActiveTransaction}. */
const trackedTransactionAdapters = new WeakSet<StorageAdapter>();

/** Original untracked `.transaction()` methods for adapters instrumented in place. */
const originalTransactions = new WeakMap<StorageAdapter, TransactionMethod>();

/**
 * In-flight tracked transactions per non-PostgreSQL physical adapter, resolving once the adapter's
 * `transaction()` call (including `COMMIT` or `ROLLBACK`) has settled. Used by {@link inTransactionTurn}
 * so independent `Brain.run/get/all/exec` calls from another async context wait for another caller's
 * open transaction to finish instead of landing inside it on single-connection adapters like `sql.js`.
 */
const activeAdapterTransactions = new WeakMap<StorageAdapter, Set<Promise<void>>>();

/**
 * Records `txPromise` as an in-flight transaction on a non-PostgreSQL physical adapter until it
 * settles (after `COMMIT` or `ROLLBACK`). No-op on PostgreSQL.
 *
 * @internal
 */
export function recordAdapterTransaction<T>(adapter: StorageAdapter, txPromise: Promise<T>): Promise<T> {
  const physical = physicalAdapterOf(adapter);
  if (isPostgres(physical)) return txPromise;
  let active = activeAdapterTransactions.get(physical);
  if (!active) {
    active = new Set();
    activeAdapterTransactions.set(physical, active);
  }
  const bucket = active;
  const settled = txPromise.then(
    () => undefined,
    () => undefined,
  );
  bucket.add(settled);
  void settled.then(() => {
    bucket.delete(settled);
  });
  return txPromise;
}

/**
 * Invokes `adapter`'s original untracked `.transaction()` method (bypassing in-place tracking).
 * Used by the PostgreSQL write-barrier holder (`withBarrier`), which manages its own transaction
 * lifecycle and savepoint frames.
 *
 * @internal
 */
export function openRawTransaction<T>(
  adapter: StorageAdapter,
  fn: (trx: StorageAdapter) => Promise<T>,
  options?: unknown,
): Promise<T> {
  const physical = physicalAdapterOf(adapter);
  const open =
    originalTransactions.get(physical) ??
    (physical.transaction as TransactionMethod);
  return (
    options === undefined ? open.call(physical, fn) : open.call(physical, fn, options)
  ) as Promise<T>;
}

/**
 * Instruments an adapter's `.transaction()` method (idempotently, once per adapter object)
 * so host-opened transactions (`adapter.transaction(...)` and `brain.adapter.transaction(...)`) register
 * their async context in `activeTransactions` via {@link runWithActiveTransaction}.
 *
 * On mutable non-Proxy adapters (both PostgreSQL and SQLite / sql.js / Capacitor / IndexedDB), the
 * `.transaction()` property on the physical adapter is wrapped in place so even direct calls on the
 * original adapter passed to `Brain.openWithAdapter()` are tracked.
 *
 * Frozen or externally proxied adapters are never mutated in place (mutating a frozen object throws
 * and mutating a `Proxy` without a `defineProperty` trap can overwrite its target and recurse):
 * - On PostgreSQL, `routedAdapter` already wraps `brain.adapter.transaction()`.
 * - On non-PostgreSQL adapters, Brain receives a lightweight proxy built over a fresh `{}` target
 *   (avoiding ECMAScript Proxy invariant errors on non-writable, non-configurable own properties)
 *   registered as an alias of `physical`.
 * Direct transactions opened on a frozen or externally proxied original adapter reference cannot be
 * intercepted; hosts using such adapters should open transactions through `brain.transaction()` or
 * `brain.adapter.transaction()`.
 *
 * @internal
 */
export function trackAdapterTransactions(adapter: StorageAdapter): StorageAdapter {
  const physical = physicalAdapterOf(adapter);
  if (trackedTransactionAdapters.has(adapter) || trackedTransactionAdapters.has(physical)) return adapter;
  if (typeof physical.transaction !== 'function') return adapter;

  const isPg = isPostgres(physical);
  const makeTracked = (original: TransactionMethod): TransactionMethod =>
    function trackedTransaction<T>(
      this: StorageAdapter,
      fn: (trx: StorageAdapter) => Promise<T>,
      options?: unknown,
    ): Promise<T> {
      const wrapped = (trx: StorageAdapter): Promise<T> => runWithActiveTransaction(physical, trx, fn);
      const txPromise = (
        options === undefined ? original.call(this, wrapped) : original.call(this, wrapped, options)
      ) as Promise<T>;
      return isPg ? txPromise : recordAdapterTransaction(physical, txPromise);
    };

  // Never mutate a frozen adapter or an external Proxy in place (defining on a Proxy with no
  // defineProperty trap writes through to its underlying target and can cause infinite recursion).
  if (!types.isProxy(physical) && !Object.isFrozen(physical)) {
    const original = physical.transaction as TransactionMethod;
    const tracked = makeTracked(original);
    try {
      Object.defineProperty(physical, 'transaction', {
        value: tracked,
        writable: true,
        configurable: true,
        enumerable: false,
      });
      if (physical.transaction === tracked) {
        originalTransactions.set(physical, original);
        trackedTransactionAdapters.add(physical);
        return adapter;
      }
    } catch {
      // Non-configurable or non-extensible adapter: fall through to proxy view below.
    }
  }

  // On PostgreSQL, `routedAdapter(physical)` already wraps `brain.adapter.transaction()`.
  // Direct transactions opened on the frozen/proxied original adapter reference are not tracked.
  if (isPg) return adapter;

  // Fallback view for frozen or externally proxied non-PostgreSQL adapters: use a fresh `{}` target
  // so ECMAScript Proxy invariants never reject returning bound functions or the tracked wrapper.
  // Direct transactions opened on the original frozen/proxied adapter reference are not tracked.
  const original = adapter.transaction as TransactionMethod;
  const tracked = makeTracked(original);
  const view = new Proxy({} as StorageAdapter, {
    get(_empty, property) {
      if (property === 'transaction') {
        return <T>(fn: (trx: StorageAdapter) => Promise<T>, options?: unknown): Promise<T> =>
          tracked.call(adapter, fn, options) as Promise<T>;
      }
      const value: unknown = Reflect.get(adapter, property, adapter);
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(adapter) : value;
    },
    has(_empty, property) {
      return Reflect.has(adapter, property);
    },
  });
  registerAdapterAlias(view, physical);
  trackedTransactionAdapters.add(view);
  return view;
}

/**
 * Whether `adapter`'s `.transaction()` method already registers calls via {@link runWithActiveTransaction}.
 *
 * @internal
 */
export function hasTrackedTransactions(adapter: StorageAdapter): boolean {
  return trackedTransactionAdapters.has(adapter) || trackedTransactionAdapters.has(physicalAdapterOf(adapter));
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
  return held.find((entry) => entry.adapter === physical && entry.active)?.session.rawTrx;
}

/**
 * Outcome reported to {@link runWithSavepoint}'s optional failure callback.
 *
 * @internal
 */
export interface SavepointFailureState {
  /** `true` only when `SAVEPOINT` succeeded and both `ROLLBACK TO SAVEPOINT` and `RELEASE SAVEPOINT` succeeded. */
  readonly recovered: boolean;
  /** The error from `SAVEPOINT`, `ROLLBACK TO SAVEPOINT`, or `RELEASE SAVEPOINT` when `recovered` is `false`. */
  readonly recoveryError?: unknown;
}

/**
 * Runs `statement`, which the Brain sends to `adapter` itself (`Brain.run`, `get`, `all`, `exec`) rather than to a
 * transaction handle, in turn with the work queued on the innermost active `Brain.transaction()` session for `adapter`
 * in the current async context.
 *
 * On a SQLite adapter the transaction holds the adapter's one connection, so such a statement sent from inside the
 * transaction's callback runs in the transaction. Sent while a sibling's savepoint ({@link runWithSavepoint}) is open,
 * it would run inside that savepoint, and a `ROLLBACK TO` of the sibling's failed batch would undo it after its caller
 * had seen it succeed. Here it waits on the session queue ({@link enqueueOnSession}) for that savepoint to end
 * instead. If the enclosing transaction settles while the statement is waiting in the queue, `enqueueOnSession`
 * refuses it before it executes so it cannot run right before `ROLLBACK` or `COMMIT`. A statement sent from inside
 * the savepoint itself runs at once, as does one sent outside any Brain transaction or after the transaction's
 * callback has already settled.
 *
 * On PostgreSQL the statement runs at once and as before: the adapter sends it to the pool, on another connection
 * than the transaction's, where no savepoint of the transaction can undo it.
 *
 * @internal
 */
/** Waits until no other async context holds an active transaction on `physical`, then runs `statement`. */
async function waitForOtherTransactions<T>(
  physical: StorageAdapter,
  statement: () => Promise<T>,
): Promise<T> {
  for (;;) {
    const active = activeAdapterTransactions.get(physical);
    if (!active || active.size === 0) break;
    await Promise.all([...active]);
  }
  return statement();
}

export function inTransactionTurn<T>(
  adapter: StorageAdapter,
  statement: () => Promise<T>,
  isWrite = true,
): Promise<T> {
  const physical = physicalAdapterOf(adapter);
  if (isPostgres(physical)) return statement();
  const held = activeTransactions?.getStore();
  const session = held?.find((entry) => entry.adapter === physical && entry.active)?.session;
  if (session) {
    if (session.closed || isInsideSavepoint(session)) return statement();
    return enqueueOnSession(session, statement);
  }
  // Outside any transaction in this async context, only writes wait for another caller's open
  // transaction on single-connection adapters (e.g. sql.js) so writes are never undone by that
  // caller's rollback. Read-only calls run immediately to avoid deadlocking callbacks that await
  // reads dispatched outside the transaction's async context.
  if (!isWrite) return statement();
  const active = activeAdapterTransactions.get(physical);
  if (!active || active.size === 0) return statement();
  return waitForOtherTransactions(physical, statement);
}

/**
 * Runs `work` inside a SQL `SAVEPOINT` on `trx`, sharing a FIFO queue with direct statements
 * on the guarded `Brain.transaction()` handle so concurrent writes never overlap with or get
 * undone by a savepoint rollback, and sibling savepoints never interleave LIFO lifecycles.
 * Nested calls from within `work` on the same session execute immediately as inner savepoints
 * without deadlocking.
 *
 * Works identically on SQLite (`better-sqlite3` / `sql.js`) and PostgreSQL. On failure, rolls back
 * to and releases the savepoint so partial writes are undone and the outer transaction remains usable.
 * When `onFailure` is supplied, reports whether savepoint creation + rollback/release succeeded.
 *
 * @internal
 */
export function runWithSavepoint<T>(
  trx: StorageAdapter,
  work: (trx: StorageAdapter) => Promise<T>,
  onFailure?: (state: SavepointFailureState) => void,
): Promise<T> {
  const activeSession = activeTransactions
    ?.getStore()
    ?.find((entry) => entry.session.rawTrx === trx && entry.active)?.session;

  let session = activeSession;
  if (!session) {
    session = standaloneSessions.get(trx);
    if (!session) {
      session = { rawTrx: trx, tail: Promise.resolve(), closed: false };
      standaloneSessions.set(trx, session);
    }
  }

  const execute = async (): Promise<T> => {
    const sp = `agentos_sp_${++savepointSeq}`;
    try {
      await trx.run(`SAVEPOINT ${sp}`);
    } catch (spError) {
      onFailure?.({ recovered: false, recoveryError: spError });
      throw spError;
    }
    try {
      const result = await work(trx);
      await trx.run(`RELEASE SAVEPOINT ${sp}`);
      return result;
    } catch (error) {
      try {
        await trx.run(`ROLLBACK TO SAVEPOINT ${sp}`);
        await trx.run(`RELEASE SAVEPOINT ${sp}`);
      } catch (cleanupError) {
        // Outer transaction already aborted or closed.
        onFailure?.({ recovered: false, recoveryError: cleanupError });
        throw error;
      }
      onFailure?.({ recovered: true });
      throw error;
    }
  };

  heldSavepoints ??= new AsyncLocalStorage<readonly HeldSavepoint[]>();
  const store = heldSavepoints;
  const held = store.getStore() ?? [];
  if (held.some((entry) => entry.session === session && entry.held)) {
    if (session.closed) {
      return Promise.reject(new Error(TRANSACTION_SETTLED_ERROR));
    }
    return execute();
  }

  const targetSession = session;
  const entry: HeldSavepoint = { session: targetSession, held: false };
  return enqueueOnSession(targetSession, () => {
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
