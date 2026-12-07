/**
 * @fileoverview The adapter object behind each routing view of a souled agent's PostgreSQL store.
 *
 * A routing view ({@link import('./barrierSpan.js').routedAdapter}) is a second object over the host's adapter: the
 * store's Brain, ledger and stores send their statements to the view, which runs them on a barrier holder's own
 * transaction while one is open in the caller's async context. The in-process transaction lock and the barrier key on
 * the adapter object behind the view, so the view and the host's adapter are one store to both.
 *
 * @module memory/retrieval/store/adapterAlias
 * @internal
 */
import type { StorageAdapter } from '@framers/sql-storage-adapter';

/** The adapter object behind each routing view. */
const targets = new WeakMap<StorageAdapter, StorageAdapter>();

/**
 * Records `view` as a routing view of `target`.
 *
 * @param view - The routing view.
 * @param target - The adapter object it sends statements to outside a barrier holder.
 * @internal
 */
export function registerAdapterAlias(view: StorageAdapter, target: StorageAdapter): void {
  targets.set(view, target);
}

/**
 * The adapter object a call on `adapter` reaches outside a barrier holder: the host's adapter for a routing view, and
 * `adapter` itself for any other.
 *
 * @param adapter - An adapter or a routing view.
 * @returns The adapter object behind it.
 * @internal
 */
export function physicalAdapterOf(adapter: StorageAdapter): StorageAdapter {
  return targets.get(adapter) ?? adapter;
}

/**
 * Whether `adapter` is a routing view.
 *
 * @param adapter - Any adapter.
 * @internal
 */
export function isAdapterAlias(adapter: StorageAdapter): boolean {
  return targets.has(adapter);
}
