/**
 * @module memory/suppression/writeBarrier
 *
 * The barrier that orders guarded writes against deletions, imports, merges, reapplies and export snapshots on one
 * physical store. Shared holders run together; an exclusive holder runs alone.
 */
import type { StorageAdapter } from '@framers/sql-storage-adapter';
import { WikiMemoryError } from '../../../api/runtime/wikiMemoryError.js';
import { memoryLog } from '../log.js';

/**
 * The barrier of one physical store. On SQLite (one process, one handle) it is an in-process read-write lock keyed by
 * the adapter lease. It opens no database transaction: a holder that awaits a ledger step runs that step on its own.
 * A holder never asks for the same barrier again inside its work; that waits on itself.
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
 * share a lock. `work` receives the lease's adapter.
 *
 * @throws {WikiMemoryError} `WIKI_BACKEND_UNPROVED` for a PostgreSQL adapter: its barrier is a table lock in the
 *   writer's own transaction, which this in-process lock cannot give across processes.
 */
export function writeBarrierFor(lease: { key: string; adapter: StorageAdapter }): WriteBarrier {
  const { key, adapter } = lease;
  if (typeof adapter.kind === 'string' && adapter.kind.includes('postgres')) {
    memoryLog.warn('memory.wiki_refused', { code: 'WIKI_BACKEND_UNPROVED' });
    throw new WikiMemoryError('WIKI_BACKEND_UNPROVED', 'the write barrier of a PostgreSQL store is not available; use a SQLite store');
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
