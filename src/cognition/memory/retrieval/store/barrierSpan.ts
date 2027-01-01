/**
 * @fileoverview The write barrier of a souled agent's PostgreSQL store, held on one connection.
 *
 * The barrier is a one-row table, `agentos_memory_barrier`, in the schema of the store's forgotten-user ledger. A
 * holder opens one transaction on the store's adapter and locks the table in it: `SHARE` for a guarded write, which
 * runs beside other guarded writes, and `EXCLUSIVE` for a tombstone's publication and the ledger's reconciling, which
 * run alone. The lock is PostgreSQL's, so it orders holders in every process that opens the store.
 *
 * A holder runs all of its work on the store on that one transaction. The store's Brain, ledger and stores reach the
 * adapter through a routing view ({@link routedAdapter}); while a holder runs in the caller's async context, the view
 * sends each statement to the holder's transaction instead of the pool, and a transaction the library opens inside it
 * becomes a savepoint of it. A holder therefore needs one connection of the pool, never a second: a pool of one
 * connection serves it, and N holders on N connections each finish.
 *
 * A statement the view runs directly in the holder (outside a library transaction) runs under a savepoint of its own,
 * so a statement that fails, and whose failure its caller catches, leaves the holder's transaction usable as a
 * failed statement outside a transaction leaves the pool. Work that runs at one savepoint depth, a statement or a
 * transaction, runs one item at a time, in the order it was sent; a transaction opened inside another runs inside it,
 * at a depth of its own. So a statement sent while a transaction of the same depth is open waits for that transaction
 * to end, and is never rolled back with it. When the holder's work rejects, the statements it left queued are refused
 * and the one running ends before the transaction rolls back, so none of them runs after it. When the holder's work
 * resolves, the holder stops taking statements in the same step in which it finds nothing queued: a statement sent
 * after that runs on the adapter, never on a transaction that is ending.
 *
 * @module memory/retrieval/store/barrierSpan
 * @internal
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { StorageAdapter, StorageParameters, StorageRunResult } from '@framers/sql-storage-adapter';
import { physicalAdapterOf, registerAdapterAlias, isAdapterAlias } from './adapterAlias.js';
import {
  activeTransactionOf,
  runWithSavepoint,
  hasTrackedTransactions,
  openRawTransaction,
  runWithActiveTransaction,
  withAdapterTransactionLock,
  type SavepointFailureState,
} from './adapterTransactionLock.js';
import { retryLostCreate } from './migrations/lost-create.js';

/** How a holder holds the barrier: beside other shared holders, or alone. */
export type BarrierMode = 'shared' | 'exclusive';

/** The table's unqualified name. */
export const BARRIER_TABLE = 'agentos_memory_barrier';

/** The work queued at one savepoint depth of a holder's transaction: each item after the one before it. */
interface Frame {
  tail: Promise<unknown>;
  /**
   * True once the library transaction of this depth has stopped taking work, before its savepoint is released or
   * rolled back: a statement or a transaction sent at this depth after that is refused ({@link refuseOnceClosed}).
   */
  closed?: boolean;
  /**
   * Set when a savepoint inside this frame failed to open, roll back, or release cleanly, leaving partial writes
   * or an aborted transaction at this depth. Wrapped in `{ cause }` so even a rejection with `undefined` still
   * poisons the frame. Subsequent work in this frame is refused and the frame rejects on completion so an outer
   * savepoint or the root holder rolls back instead of committing partial state.
   */
  poisoned?: { readonly cause: unknown };
}

/** One holder of the barrier: its transaction, and whether it is still open. */
interface Span {
  /** The adapter object the transaction runs on. */
  readonly physical: StorageAdapter;
  /** The transaction's own handle, as the adapter gave it. */
  readonly handle: StorageAdapter;
  readonly mode: BarrierMode;
  /** The transaction's isolation level. */
  readonly isolation: 'read committed' | 'repeatable read';
  /** False once the holder's work has settled: a view call made after it goes to the pool. */
  active: boolean;
  /**
   * True once the holder's work has rejected: a statement still queued is refused instead of run, so nothing the
   * holder asked for runs once its transaction is rolling back.
   */
  failed: boolean;
  /** How many savepoints the transaction has named, for the next unique name. */
  savepoints: number;
  /** The work queued directly in the holder, outside any library transaction. */
  readonly root: Frame;
  /** What is called once the holder's transaction has ended, committed or rolled back ({@link onBarrierEnd}). */
  readonly ended: Array<() => void>;
}

/** A holder the caller's context runs in, at one savepoint depth. */
interface Held {
  readonly span: Span;
  readonly frame: Frame;
}

/**
 * The holders the running work is inside, one per adapter object, each at its current depth. Made by the first
 * holder: a module that only reads through a routing view never constructs it.
 */
let context: AsyncLocalStorage<readonly Held[]> | undefined;

/** The holders the caller's async context runs inside; none before the first holder of the process. */
function holders(): readonly Held[] {
  return context?.getStore() ?? [];
}

/** Runs `work` with `held` as the holders of its async context. */
function runWith<T>(held: readonly Held[], work: () => Promise<T>): Promise<T> {
  context ??= new AsyncLocalStorage<readonly Held[]>();
  return context.run(held, work);
}

/** The holder of `physical` the caller runs inside, if it is still open. */
function heldOn(physical: StorageAdapter): Held | undefined {
  return holders().find((held) => held.span.physical === physical && held.span.active);
}

/** The caller's holders with `held` moved to `frame`. */
function at(held: Held, frame: Frame): readonly Held[] {
  return holders().map((entry) => (entry.span === held.span ? { span: held.span, frame } : entry));
}

/** Runs `task` after the items queued at `frame` before it; a failed item does not stop the next. */
function enqueue<T>(frame: Frame, task: () => Promise<T>): Promise<T> {
  const run = frame.tail.then(task);
  frame.tail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** The error of a statement that was still queued when its holder's work rejected. */
const HOLDER_FAILED = 'the memory write barrier holder this statement was queued in has failed: its transaction is rolled back';

/** Refuses queued work of a holder whose work has rejected. */
function refuseOnceFailed(span: Span): void {
  if (span.failed) throw new Error(HOLDER_FAILED);
}

/** The error of a statement sent in a library transaction inside a holder once that transaction has ended. */
const TRANSACTION_ENDED =
  'the memory write barrier transaction this statement was sent in has ended: the statement is refused, not run in the transaction around it';

/**
 * Refuses work sent at a depth whose library transaction has ended: run in the transaction around it, outside the
 * savepoint that took the work, it would not be waited for before that transaction ends.
 */
function refuseOnceClosed(frame: Frame): Promise<never> | undefined {
  return frame.closed ? Promise.reject(new Error(TRANSACTION_ENDED)) : undefined;
}

/** Builds an Error describing an unrecovered savepoint failure that poisoned `frame`. */
function poisonedFrameError(poisoned: { readonly cause: unknown }): Error {
  const reason = poisoned.cause;
  const detail = reason instanceof Error ? reason.message : String(reason);
  const error = new Error(
    `the memory write barrier frame was poisoned by an unrecovered savepoint failure: ${detail}`,
  );
  (error as { cause?: unknown }).cause = reason;
  return error;
}

/** Refuses work sent to a frame poisoned by an unrecovered savepoint failure. */
function refuseOncePoisoned(frame: Frame): void {
  if (frame.poisoned !== undefined) throw poisonedFrameError(frame.poisoned);
}

/**
 * Waits until nothing is queued at `frame`, the work queued while it waited included, and closes the frame in the
 * same synchronous step as that last check, as {@link drained} closes a holder: work sent at the depth from then on is
 * refused, so none is queued behind a savepoint that is being released or rolled back.
 */
async function closeOnceSettled(frame: Frame): Promise<void> {
  for (;;) {
    const tail = frame.tail;
    await tail;
    if (tail !== frame.tail) continue;
    frame.closed = true;
    return;
  }
}

/**
 * Waits until nothing is queued directly in the holder, the work queued while it waited included. With `close`, the
 * holder stops taking statements in the same synchronous step as that last check: a statement that arrives later
 * finds no holder ({@link heldOn}) and runs on the adapter, so none is left queued on a transaction that then ends.
 * The check is made here rather than through {@link settled}: returning from another async function takes turns of
 * the microtask queue, in which a statement could be queued after the check and before the close.
 */
async function drained(span: Span, close = false): Promise<void> {
  for (;;) {
    const tail = span.root.tail;
    await tail;
    if (tail !== span.root.tail) continue;
    if (close) span.active = false;
    return;
  }
}

/** A savepoint name no other savepoint of the transaction has. */
function nextSavepoint(span: Span): string {
  span.savepoints += 1;
  return `agentos_barrier_${span.savepoints}`;
}

/**
 * Rolls a failed savepoint back and releases it. When that fails too, the connection or the transaction is broken
 * and the holder's transaction fails at its end; the original error is the one passed on.
 */
async function undo(span: Span, name: string): Promise<{ ok: true } | { ok: false; error: unknown }> {
  try {
    await span.handle.exec(`ROLLBACK TO SAVEPOINT ${name}`);
    await span.handle.exec(`RELEASE SAVEPOINT ${name}`);
    return { ok: true };
  } catch (error) {
    // The transaction cannot go on; its end reports it.
    return { ok: false, error };
  }
}

/**
 * Runs a statement in a holder, after the work queued at the same depth before it: under a savepoint of its own at
 * the holder's top level, so a failure its caller catches leaves the transaction usable, and as it is inside a library
 * transaction, which is a savepoint already. Queued behind a transaction of the same depth that is still open, it
 * runs once that one has ended, outside its savepoint.
 */
function statementIn<T>(held: Held, statement: (handle: StorageAdapter) => Promise<T>): Promise<T> {
  const { span, frame } = held;
  const ended = refuseOnceClosed(frame);
  if (ended) return ended;
  if (frame.poisoned !== undefined) return Promise.reject(poisonedFrameError(frame.poisoned));
  const store = holders();
  if (frame !== span.root) {
    return enqueue(frame, () =>
      runWith(store, async () => {
        refuseOnceFailed(span);
        refuseOncePoisoned(frame);
        return statement(span.handle);
      }),
    );
  }
  return enqueue(frame, () =>
    runWith(store, async () => {
      refuseOnceFailed(span);
      refuseOncePoisoned(frame);
      const name = nextSavepoint(span);
      try {
        await span.handle.exec(`SAVEPOINT ${name}`);
      } catch (spError) {
        frame.poisoned ??= { cause: spError };
        throw spError;
      }
      try {
        const result = await statement(span.handle);
        await span.handle.exec(`RELEASE SAVEPOINT ${name}`);
        return result;
      } catch (error) {
        const undone = await undo(span, name);
        if (!undone.ok) {
          frame.poisoned ??= { cause: undone.error };
        }
        throw error;
      }
    }),
  );
}

/**
 * Runs a library transaction inside a holder, as a savepoint of the holder's transaction: after the work queued at
 * the same depth, with the work inside it queued at its own depth. It commits with the holder, and a failure rolls
 * the savepoint back and passes on. Once its work has settled it takes no more: a statement its work started and did
 * not wait for that is sent after that is refused, never run in the holder's transaction outside the savepoint.
 * When `onFailure` is supplied, reports whether savepoint creation + rollback/release succeeded.
 */
function savepointIn<T>(
  held: Held,
  fn: (trx: StorageAdapter) => Promise<T>,
  view: StorageAdapter,
  onFailure?: (state: SavepointFailureState) => void,
): Promise<T> {
  const { span, frame } = held;
  const ended = refuseOnceClosed(frame);
  if (ended) {
    onFailure?.({ recovered: false, recoveryError: new Error(TRANSACTION_ENDED) });
    return ended;
  }
  if (frame.poisoned !== undefined) {
    const err = poisonedFrameError(frame.poisoned);
    onFailure?.({ recovered: false, recoveryError: err });
    return Promise.reject(err);
  }
  const child: Frame = { tail: Promise.resolve() };
  const inside = at(held, child);
  return enqueue(frame, () =>
    runWith(inside, async () => {
      try {
        refuseOnceFailed(span);
        refuseOncePoisoned(frame);
      } catch (failedError) {
        onFailure?.({ recovered: false, recoveryError: failedError });
        throw failedError;
      }
      const name = nextSavepoint(span);
      try {
        await span.handle.exec(`SAVEPOINT ${name}`);
      } catch (spError) {
        frame.poisoned ??= { cause: spError };
        onFailure?.({ recovered: false, recoveryError: spError });
        throw spError;
      }
      try {
        const result = await fn(view);
        // Work the transaction queued and did not wait for ends before its savepoint is released, and the transaction
        // takes no more from that moment.
        await closeOnceSettled(child);
        if (child.poisoned !== undefined) {
          throw poisonedFrameError(child.poisoned);
        }
        await span.handle.exec(`RELEASE SAVEPOINT ${name}`);
        return result;
      } catch (error) {
        await closeOnceSettled(child);
        const undone = await undo(span, name);
        if (undone.ok) {
          onFailure?.({ recovered: true });
        } else {
          frame.poisoned ??= { cause: undone.error };
          onFailure?.({ recovered: false, recoveryError: undone.error });
        }
        throw error;
      }
    }),
  );
}

/**
 * Runs `work` inside a frame-queued savepoint on `adapter`'s active write-barrier holder, reporting
 * savepoint recovery state to `onFailure` when `work` or savepoint management fails.
 *
 * @internal
 */
export function runInBarrierSavepoint<T>(
  adapter: StorageAdapter,
  work: (trx: StorageAdapter) => Promise<T>,
  onFailure?: (state: SavepointFailureState) => void,
): Promise<T> {
  const physical = physicalAdapterOf(adapter);
  const held = heldOn(physical);
  if (!held) {
    const err = new Error('no active memory write barrier holder for this adapter');
    onFailure?.({ recovered: false, recoveryError: err });
    return Promise.reject(err);
  }
  return savepointIn(held, work, routedAdapter(physical), onFailure);
}

/** Runs a write atomically, using a savepoint when the caller already holds a transaction. */
export function runBrainTransaction<T>(
  brain: import('./Brain.js').Brain,
  fn: (tx: StorageAdapter) => Promise<T>,
): Promise<T> {
  const adapter = brain.adapter;
  if (!adapter) return brain.transaction(fn);
  if (heldBarrier(adapter)) return runInBarrierSavepoint(adapter, fn);
  const activeTrx = activeTransactionOf(adapter);
  if (activeTrx) return runWithSavepoint(activeTrx, fn);
  return brain.transaction(fn);
}

/** Whether an adapter is a PostgreSQL adapter, read as the Brain reads it. */
function isPostgres(adapter: StorageAdapter): boolean {
  return String(adapter.kind).includes('postgres');
}

/** The routing view of each PostgreSQL adapter object, made once. */
const views = new WeakMap<StorageAdapter, StorageAdapter>();

/**
 * The routing view of a PostgreSQL adapter: the adapter, whose `run`, `get`, `all`, `exec`, `batch` and `transaction`
 * run on a barrier holder's transaction while one runs in the caller's async context, and on the adapter as before
 * otherwise. Every other member reads through to the adapter. One adapter object has one view, whoever asks for it.
 * An adapter of any other kind is returned as it is.
 *
 * @param adapter - The host's adapter, or a view of it.
 * @returns The view.
 * @internal
 */
export function routedAdapter(adapter: StorageAdapter): StorageAdapter {
  const physical = physicalAdapterOf(adapter);
  if (!isPostgres(physical)) return adapter;
  const existing = views.get(physical);
  if (existing) return existing;
  const routed = <T>(inHolder: (handle: StorageAdapter) => Promise<T>, outside: () => Promise<T>): Promise<T> => {
    const held = heldOn(physical);
    return held ? statementIn(held, inHolder) : outside();
  };
  const transaction = <T>(fn: (trx: StorageAdapter) => Promise<T>, options?: unknown): Promise<T> => {
    const held = heldOn(physical);
    if (held) return savepointIn(held, fn, view);
    const open = physical.transaction as (fn: (trx: StorageAdapter) => Promise<T>, options?: unknown) => Promise<T>;
    // When `physical.transaction` is already instrumented by `trackAdapterTransactions`, delegate
    // directly so calls are not double-wrapped in `runWithActiveTransaction`.
    if (hasTrackedTransactions(physical)) {
      return options === undefined ? open.call(physical, fn) : open.call(physical, fn, options);
    }
    // Register direct `brain.adapter.transaction()` calls in `activeTransactions` so nested
    // library operations (such as `SqlKnowledgeGraph.upsertEntityGraphBatch`) join the caller's
    // open PostgreSQL transaction via a savepoint instead of opening a second pooled connection.
    const wrapped = (trx: StorageAdapter): Promise<T> => runWithActiveTransaction(view, trx, fn);
    return options === undefined ? open.call(physical, wrapped) : open.call(physical, wrapped, options);
  };
  const view: StorageAdapter = new Proxy(physical, {
    get(target, property) {
      switch (property) {
        case 'run':
          return (sql: string, params?: StorageParameters): Promise<StorageRunResult> =>
            routed((handle) => handle.run(sql, params), () => target.run(sql, params));
        case 'get':
          return <T>(sql: string, params?: StorageParameters): Promise<T | null> =>
            routed((handle) => handle.get<T>(sql, params), () => target.get<T>(sql, params));
        case 'all':
          return <T>(sql: string, params?: StorageParameters): Promise<T[]> =>
            routed((handle) => handle.all<T>(sql, params), () => target.all<T>(sql, params));
        case 'exec':
          return (sql: string): Promise<void> => routed((handle) => handle.exec(sql), () => target.exec(sql));
        case 'transaction':
          return transaction;
        case 'batch': {
          const own = Reflect.get(target, property, target) as unknown;
          if (typeof own !== 'function') return own;
          return (operations: unknown) => {
            const held = heldOn(physical);
            if (!held) return (own as (operations: unknown) => Promise<unknown>).call(target, operations);
            return statementIn(held, (handle) =>
              (handle as unknown as { batch: (operations: unknown) => Promise<unknown> }).batch(operations),
            );
          };
        }
        default: {
          const value: unknown = Reflect.get(target, property, target);
          return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        }
      }
    },
  });
  registerAdapterAlias(view, physical);
  views.set(physical, view);
  return view;
}

/**
 * Whether `adapter` is the routing view of a PostgreSQL store, the one kind of adapter a barrier can be held on.
 *
 * @param adapter - Any adapter.
 * @internal
 */
export function isRoutedAdapter(adapter: StorageAdapter): boolean {
  return isAdapterAlias(adapter) && views.get(physicalAdapterOf(adapter)) === adapter;
}

/**
 * How the caller's async context holds the barrier of `adapter`'s store: `shared`, `exclusive`, or undefined when it
 * holds none (or the holder has ended).
 *
 * @param adapter - The store's adapter or its view.
 * @internal
 */
export function heldBarrier(adapter: StorageAdapter): BarrierMode | undefined {
  return heldOn(physicalAdapterOf(adapter))?.span.mode;
}

/**
 * Whether the caller's async context runs inside a holder that holds a barrier shared, of any store: work that would
 * then wait for a barrier held alone could wait on a holder of its own.
 *
 * @internal
 */
export function holdsSharedBarrier(): boolean {
  return holders().some((held) => held.span.active && held.span.mode === 'shared');
}

/**
 * The isolation level of the transaction of the holder of `adapter`'s store the caller's async context runs inside:
 * `read committed` or `repeatable read`, or undefined when it holds none (or the holder has ended).
 *
 * @param adapter - The store's adapter or its view.
 * @internal
 */
export function heldIsolation(adapter: StorageAdapter): 'read committed' | 'repeatable read' | undefined {
  return heldOn(physicalAdapterOf(adapter))?.span.isolation;
}

/**
 * Calls `end` once the transaction of the holder the caller's work runs inside has ended, committed or rolled back:
 * what the holder wrote is visible to other connections only from its commit on, so a caller that tells other work
 * "this row is stored" waits for that.
 *
 * @param adapter - The store's adapter or its view.
 * @param end - Called once, after the commit or the rollback. What it throws is dropped.
 * @returns False when the caller's work runs inside no holder of the store: nothing is kept, and `end` is the
 *   caller's to call.
 * @internal
 */
export function onBarrierEnd(adapter: StorageAdapter, end: () => void): boolean {
  const held = heldOn(physicalAdapterOf(adapter));
  if (!held) return false;
  held.span.ended.push(end);
  return true;
}

/** The schema the barrier goes in: the ledger table's, or the connection's current schema before the ledger exists. */
const BARRIER_SCHEMA = `SELECT COALESCE(
  (SELECT n.nspname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.oid = to_regclass('agentos_learning_forgotten')),
  current_schema()) AS schema`;

/** An identifier, quoted for PostgreSQL. */
const quoted = (name: string): string => `"${name.replace(/"/g, '""')}"`;

/** The qualified barrier table of each adapter object, made once; a failed attempt is made again by the next call. */
const prepared = new WeakMap<StorageAdapter, Promise<string>>();

/** The forgotten-user ledger's table, which the learning store and the memory store share. */
const LEDGER_TABLE = 'agentos_learning_forgotten';

/** Whether the barrier table is made in the schema {@link BARRIER_SCHEMA} names; false when the connection has none. */
const BARRIER_MADE = `SELECT CASE WHEN s.schema IS NULL THEN false
    ELSE to_regclass(format('%I.%I', s.schema, '${BARRIER_TABLE}')) IS NOT NULL END AS made
  FROM (SELECT COALESCE(
    (SELECT n.nspname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.oid = to_regclass('${LEDGER_TABLE}')),
    current_schema()) AS schema) s`;

/** The adapters whose database is known to hold the barrier table: once made, it is never dropped. */
const installed = new WeakSet<StorageAdapter>();

/**
 * The first key of the transaction advisory lock that orders the barrier's first making against learning writes made
 * while no barrier existed (`agos` in ASCII); the second is the hash of the barrier's schema. A learning write holds it
 * shared through its commit, and the first making takes it alone. An advisory lock needs no privilege on any table.
 */
const INSTALL_LOCK_CLASS = 1634168691;

/** Takes the advisory lock {@link INSTALL_LOCK_CLASS} names, shared, on the barrier's schema the connection resolves. */
const INSTALL_LOCK_SHARED = `SELECT pg_advisory_xact_lock_shared(${INSTALL_LOCK_CLASS}, hashtext(s.schema)) AS locked
  FROM (SELECT COALESCE(
    (SELECT n.nspname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.oid = to_regclass('${LEDGER_TABLE}')),
    current_schema()) AS schema) s`;

/**
 * Makes the barrier table and its one row where they are missing, in the ledger's schema, and returns the table's
 * qualified name. Runs outside any holder. Two processes that make it at once both finish: the one that loses the race
 * for the table runs the step again and finds it.
 *
 * The table is first made in a transaction that takes the advisory lock {@link INSTALL_LOCK_CLASS} names alone, before
 * it, and on the adapter's transaction lock. A learning store's own write that began while no barrier existed holds
 * that advisory lock shared through its commit ({@link beforeBarrierMade}): the barrier is made once each such write
 * has committed, and a learning write that starts after it finds the barrier and holds it.
 *
 * @param adapter - The store's adapter or its view.
 * @returns The quoted, qualified table name.
 * @throws What the database throws for anything but a lost race; the next call tries again.
 * @internal
 */
export function prepareBarrier(adapter: StorageAdapter): Promise<string> {
  const physical = physicalAdapterOf(adapter);
  const existing = prepared.get(physical);
  if (existing) return existing;
  const ready = retryLostCreate(async () => {
    const schema = (await physical.get<{ schema: string | null }>(BARRIER_SCHEMA))?.schema;
    if (typeof schema !== 'string' || schema === '') {
      throw new Error('the memory write barrier has no schema to go in: the connection has no current schema');
    }
    const table = `${quoted(schema)}.${BARRIER_TABLE}`;
    // A table and a row already there are left as they are: a role that may not create in the schema still opens.
    const made = await physical.get<{ made: boolean }>('SELECT to_regclass(?) IS NOT NULL AS made', [table]);
    if (made?.made !== true) {
      const open = physical.transaction as (fn: (trx: StorageAdapter) => Promise<void>) => Promise<void>;
      await withAdapterTransactionLock(physical, () =>
        open.call(physical, async (trx: StorageAdapter) => {
          await trx.get('SELECT pg_advisory_xact_lock(?, hashtext(?)) AS locked', [INSTALL_LOCK_CLASS, schema]);
          await trx.exec(`CREATE TABLE IF NOT EXISTS ${table} (id INTEGER PRIMARY KEY, held_at TEXT NOT NULL)`);
        }),
      );
    }
    if ((await physical.get(`SELECT id FROM ${table} WHERE id = 1`)) == null) {
      await physical.run(`INSERT INTO ${table} (id, held_at) VALUES (1, ?) ON CONFLICT (id) DO NOTHING`, [new Date().toISOString()]);
    }
    return table;
  });
  prepared.set(physical, ready);
  void ready.then(
    () => {
      installed.add(physical);
    },
    () => {
      if (prepared.get(physical) === ready) prepared.delete(physical);
    },
  );
  return ready;
}

/**
 * Whether the barrier table is made in the ledger's schema of `adapter`'s database, in one statement that makes
 * nothing. Uses `via`, a transaction's handle on that database, when given. False for an adapter that is not
 * PostgreSQL, and for a database no memory store's holder has used, such as one only a learning store uses. A table
 * found is remembered, since it is never dropped.
 *
 * @param adapter - The store's adapter or its view.
 * @param via - The handle to read through: a transaction of the caller's own.
 * @internal
 */
export async function barrierInstalled(adapter: StorageAdapter, via?: StorageAdapter): Promise<boolean> {
  const physical = physicalAdapterOf(adapter);
  if (!isPostgres(physical)) return false;
  if (installed.has(physical)) return true;
  const row = await (via ?? physical).get<{ made: boolean | null }>(BARRIER_MADE);
  if (row?.made !== true) return false;
  installed.add(physical);
  return true;
}


/**
 * Orders the caller's transaction against the barrier's first making on `adapter`'s PostgreSQL database: takes the
 * advisory lock {@link INSTALL_LOCK_CLASS} names, shared, on `via` (the transaction's handle) for the rest of the
 * transaction, then reads there whether the barrier is made. True when it is not, and the transaction goes on without
 * it: the barrier is then first made only once this transaction has ended. True at once for an adapter that is not
 * PostgreSQL.
 *
 * @param adapter - The store's adapter or its view.
 * @param via - The handle of the caller's transaction on that database.
 * @internal
 */
export async function beforeBarrierMade(adapter: StorageAdapter, via: StorageAdapter): Promise<boolean> {
  if (!isPostgres(physicalAdapterOf(adapter))) return true;
  await via.get(INSTALL_LOCK_SHARED);
  return !(await barrierInstalled(adapter, via));
}

/** The error of a shared holder that asks for the barrier alone: it would wait on itself. */
const UPGRADE_REFUSED =
  'the memory write barrier is held shared by this work, which asked for it exclusively: an exclusive holder starts outside shared work';

/** The ledger table's lock a holder that writes or reconciles the ledger takes before any content row lock. */
const LOCK_LEDGER = 'LOCK TABLE agentos_learning_forgotten IN SHARE ROW EXCLUSIVE MODE';

/** How a holder opens its transaction. */
export interface BarrierOptions {
  /**
   * Takes the forgotten-user ledger table's write lock right after the barrier, before any content row is locked: for a
   * holder that writes or reconciles the ledger. The table must exist.
   */
  ledger?: boolean;
  /**
   * The transaction's isolation: `read committed` (the default), where each statement reads what was committed before
   * it, so a suppression read after the lock sees every tombstone published before the grant; or `repeatable read`,
   * one snapshot taken at the holder's first query after its locks, for an export.
   */
  isolation?: 'read committed' | 'repeatable read';
}

/**
 * Runs `work` holding the barrier of `adapter`'s PostgreSQL store, in one transaction on one connection: `shared` beside
 * other shared holders, `exclusive` alone. Every statement `work` sends through the store's routing view runs on that
 * transaction, and commits when `work` resolves; when `work` rejects, nothing it wrote through the view stays.
 *
 * Work that already holds the barrier of the same store joins it: shared inside shared or exclusive, exclusive inside
 * exclusive; `options` then change nothing. The transaction is opened after the transactions the library opened
 * earlier on the same adapter object in this process ({@link withAdapterTransactionLock}) where the adapter's
 * transactions run one at a time, so the holders of one process then take one connection at a time.
 *
 * @param adapter - The store's adapter or its routing view.
 * @param mode - `shared` or `exclusive`.
 * @param work - The work, which reaches the store through its routing view.
 * @param options - The ledger table's lock and the isolation level.
 * @returns What `work` resolves with, once the transaction has committed.
 * @throws Error for an adapter that is not PostgreSQL, and when work holding the barrier shared asks for it
 *   exclusively, before anything runs; what preparing the table, taking the lock, `work` or the commit throws.
 * @internal
 */
export async function withBarrier<T>(
  adapter: StorageAdapter,
  mode: BarrierMode,
  work: () => Promise<T>,
  options: BarrierOptions = {},
): Promise<T> {
  const physical = physicalAdapterOf(adapter);
  if (!isPostgres(physical)) throw new Error('the memory write barrier of a table lock needs a PostgreSQL adapter');
  const held = heldOn(physical);
  if (held) {
    if (held.span.mode === 'shared' && mode === 'exclusive') throw new Error(UPGRADE_REFUSED);
    return work();
  }
  const table = await prepareBarrier(physical);
  const outer = holders().filter((entry) => entry.span.active);
  /** What the holder's work asked to be told once the transaction has ended. */
  const ended: Array<() => void> = [];
  return withAdapterTransactionLock(physical, async () => {
    try {
      return await begin();
    } finally {
      // The transaction has committed or rolled back.
      for (const end of ended) {
        try {
          end();
        } catch {
          // A callback's failure is its own: the holder's outcome stands.
        }
      }
    }
  });

  /** Opens the holder's transaction, takes its locks and runs `work` in it. */
  function begin(): Promise<T> {
    return openRawTransaction(
      physical,
      async (handle: StorageAdapter) => {
        // The locks come before the transaction's first query: under repeatable read its snapshot is taken after them.
        await handle.exec(`LOCK TABLE ${table} IN ${mode === 'shared' ? 'SHARE' : 'EXCLUSIVE'} MODE`);
        if (options.ledger) await handle.exec(LOCK_LEDGER);
        const span: Span = {
          physical,
          handle,
          mode,
          isolation: options.isolation ?? 'read committed',
          active: true,
          failed: false,
          savepoints: 0,
          root: { tail: Promise.resolve() },
          ended,
        };
        try {
          const result = await runWith([...outer, { span, frame: span.root }], work);
          // Work the holder queued and did not wait for ends before the commit, and the holder takes no statement
          // from the moment it finds none queued: one sent after that runs on the adapter.
          await drained(span, true);
          if (span.root.poisoned !== undefined) {
            throw poisonedFrameError(span.root.poisoned);
          }
          return result;
        } catch (error) {
          // Work still queued when the holder's work rejected (one statement of several sent together failed) is
          // refused, and what is running ends, before the transaction rolls back: once the transaction has ended its
          // handle sends statements to the pool, where a queued write would land outside any transaction.
          span.failed = true;
          await drained(span);
          throw error;
        } finally {
          span.active = false;
        }
      },
      { isolationLevel: options.isolation ?? 'read committed' },
    );
  }
}
