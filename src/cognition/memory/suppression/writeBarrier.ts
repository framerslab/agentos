/**
 * @module memory/suppression/writeBarrier
 *
 * The barrier that orders guarded writes against deletions, imports, merges, reapplies and export snapshots on one
 * physical store. Shared holders run together; an exclusive holder runs alone.
 */
import type { StorageAdapter } from '@framers/sql-storage-adapter';
import { routedAdapter, withBarrier } from '../retrieval/store/barrierSpan.js';

/**
 * The barrier of one physical store.
 *
 * On SQLite (one process, one handle) it is an in-process read-write lock keyed by the adapter lease. It opens no
 * database transaction: a holder that awaits a ledger step runs that step on its own. A holder never asks for the same
 * barrier again inside its work; that waits on itself.
 *
 * On PostgreSQL it is a table lock on the one-row table `agentos_memory_barrier`, taken in the holder's own
 * transaction: `SHARE` for a shared holder and `EXCLUSIVE` for an exclusive one, so it orders the holders of every
 * process that opens the store. `work` receives the store's routing view, and every statement it sends through that
 * view, or through a Brain, ledger or learning store on the same adapter, runs in the holder's one transaction on one
 * connection and commits when `work` resolves. Work that already holds the barrier joins it; shared work that asks for
 * it exclusively is refused before anything runs.
 */
export interface WriteBarrier {
  /** Runs `work` beside other shared holders, after any exclusive holder that came first. */
  shared<T>(work: (db: StorageAdapter) => Promise<T>): Promise<T>;
  /** Runs `work` alone: after the holders that came first, and before the holders that come later. */
  exclusive<T>(work: (db: StorageAdapter) => Promise<T>): Promise<T>;
}

interface Waiter {
  exclusive: boolean;
  start: () => void;
}

/**
 * A first-come read-write lock. A waiting exclusive holder blocks the shared holders that come after it, so a deletion
 * is never starved by a stream of writes, and the shared holders at the head of the queue start together.
 */
class ReadWriteLock {
  private readers = 0;
  private writer = false;
  private readonly waiting: Waiter[] = [];

  /** Whether nobody holds the lock or waits for it. */
  get idle(): boolean {
    return this.readers === 0 && !this.writer && this.waiting.length === 0;
  }

  acquire(exclusive: boolean): Promise<void> {
    return new Promise<void>((resolve) => {
      this.waiting.push({ exclusive, start: resolve });
      this.grant();
    });
  }

  release(exclusive: boolean): void {
    if (exclusive) this.writer = false;
    else this.readers -= 1;
    this.grant();
  }

  private grant(): void {
    while (this.waiting.length > 0) {
      const next = this.waiting[0];
      if (next.exclusive) {
        if (this.writer || this.readers > 0) return;
        this.waiting.shift();
        this.writer = true;
        next.start();
        return;
      }
      if (this.writer) return;
      this.waiting.shift();
      this.readers += 1;
      next.start();
    }
  }
}

/** The lock of each lease key that has a holder or a waiter; an idle lock is dropped. */
const locks = new Map<string, ReadWriteLock>();

async function hold<T>(key: string, exclusive: boolean, work: () => Promise<T>): Promise<T> {
  let lock = locks.get(key);
  if (lock === undefined) {
    lock = new ReadWriteLock();
    locks.set(key, lock);
  }
  await lock.acquire(exclusive);
  try {
    return await work();
  } finally {
    lock.release(exclusive);
    if (lock.idle && locks.get(key) === lock) locks.delete(key);
  }
}

/**
 * The barrier of one physical store, by its lease key: two leases of one key share one barrier, and two keys never
 * share a lock. `work` receives the lease's adapter. A PostgreSQL adapter's barrier is the table lock of its database,
 * whatever the key: every lease of that store, in every process, shares it.
 */
export function writeBarrierFor(lease: { key: string; adapter: StorageAdapter }): WriteBarrier {
  const { key, adapter } = lease;
  if (typeof adapter.kind === 'string' && adapter.kind.includes('postgres')) {
    const store = routedAdapter(adapter);
    return {
      shared<T>(work: (db: StorageAdapter) => Promise<T>): Promise<T> {
        return withBarrier(store, 'shared', () => work(store));
      },
      exclusive<T>(work: (db: StorageAdapter) => Promise<T>): Promise<T> {
        return withBarrier(store, 'exclusive', () => work(store));
      },
    };
  }
  return {
    shared<T>(work: (db: StorageAdapter) => Promise<T>): Promise<T> {
      return hold(key, false, () => work(adapter));
    },
    exclusive<T>(work: (db: StorageAdapter) => Promise<T>): Promise<T> {
      return hold(key, true, () => work(adapter));
    },
  };
}
