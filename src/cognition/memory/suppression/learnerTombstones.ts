/**
 * @module memory/suppression/learnerTombstones
 *
 * The learning layer's route to the forgotten-user ledger.
 *
 * The layer keeps a tombstone row of its own in its learning store, in the form it has always written: SHA-256 over
 * the canonical JSON `[namespace, userId]`. Its store transactions read that row. Every tombstone read the layer makes
 * outside a transaction, and its one tombstone write, go through the route here, which also asks and writes a shared
 * {@link ForgottenLedger} when the agent has one. So a user the memory store forgot is refused by the learning layer,
 * and a user the learning layer forgot is forgotten for the memory store.
 *
 * With no shared ledger the route makes exactly the store calls the layer made without it.
 */
import { canonicalJson, sha256Hex } from '../../learning/ledger/canonical.js';
import type { ForgottenLedger } from './ForgottenLedger.js';
import { receiptCovers, type DeletionReceipt } from './deletionReceipt.js';

/** A user in one namespace of a learning store. */
export interface NamespacedUser {
  namespace: string;
  userId: string;
}

/** The learning layer's route to the forgotten-user ledger. */
export interface LearnerTombstones {
  /** The hash of the layer's own row: SHA-256 over the canonical JSON `[namespace, userId]`. */
  hashOf(user: NamespacedUser): Promise<string>;
  /**
   * The layer's own row first, then the shared ledger where one is attached and reads the user's namespace. A shared
   * ledger that holds the marker of a tombstone key it was not given answers true for every user: see `sharedHas`.
   */
  has(rows: { isForgotten(hash: string): Promise<boolean> }, user: NamespacedUser): Promise<boolean>;
  /**
   * The shared ledger alone; false with none attached. For a read made beside a store transaction that reads the
   * layer's own row itself. True for a forgotten user, and for every user while the ledger holds the marker of a
   * tombstone key this handle was not given: a tombstone written with that key cannot be matched, so nobody's rows are
   * read or written until the handle is opened again with the key.
   */
  sharedHas(user: NamespacedUser): Promise<boolean>;
  /**
   * The shared ledger first (its copy, then its primary), then the layer's own row; with a keyed shared ledger the
   * layer's own unkeyed row is not written. Rejects when the shared ledger's write fails, with nothing written to the
   * layer's own store.
   *
   * With a deletion receipt the library made for the shared ledger and the user (`deletionReceipt.ts`), the shared
   * ledger already holds the tombstone and is not written again; the layer's own row is written as without one.
   */
  mark(
    rows: { insertForgotten(hash: string, forgottenAt: string): Promise<void> },
    user: NamespacedUser,
    forgottenAt: string,
    receipt?: DeletionReceipt,
  ): Promise<void>;
}

/**
 * The route for one learning layer.
 *
 * @param shared - The ledger the agent's memory store uses, when the agent has one. It is asked and written for a
 *   user only when it reads the user's namespace (`shared.namespaces`).
 */
export function learnerTombstones(shared?: ForgottenLedger): LearnerTombstones {
  /** The shared ledger, when it reads the user's namespace. */
  const sharedFor = (user: NamespacedUser): ForgottenLedger | undefined =>
    shared !== undefined && shared.namespaces.includes(user.namespace) ? shared : undefined;
  const hashOf = (user: NamespacedUser): Promise<string> => sha256Hex(canonicalJson([user.namespace, user.userId]));
  /**
   * Whether the shared ledger keeps the user's rows from being read or written: it holds a tombstone of theirs, or the
   * marker of a tombstone key this handle was not given, so a tombstone written with that key cannot be matched.
   */
  const sharedHas = async (user: NamespacedUser): Promise<boolean> => {
    const ledger = sharedFor(user);
    return ledger === undefined ? false : (await ledger.suppressionOf({ kind: 'user', id: user.userId })) !== 'clear';
  };
  return {
    hashOf,
    async has(rows, user) {
      if (await rows.isForgotten(await hashOf(user))) return true;
      return sharedHas(user);
    },
    sharedHas,
    async mark(rows, user, forgottenAt, receipt) {
      const ledger = sharedFor(user);
      const subject = { kind: 'user', id: user.userId } as const;
      // A throw here stops the caller before it deletes anything. A deletion that wrote the tombstone to this ledger
      // already, with its other subjects in one write, is not written again: a second write advances the state mark.
      if (ledger !== undefined && !receiptCovers(receipt, ledger, subject)) await ledger.markForgotten(subject);
      // A keyed store holds keyed tombstones alone: the layer's own row is an unkeyed hash of the id.
      if (ledger?.keyed) return;
      await rows.insertForgotten(await hashOf(user), forgottenAt);
    },
  };
}

/** The ledgers handed over by options object, each held for as long as its options object is. */
const sharedLedgers = new WeakMap<object, ForgottenLedger>();

/**
 * Hands a souled agent's ledger to the learning layer `gmi()` builds from the same options object. Held weakly.
 *
 * @internal
 */
export function shareForgottenLedger(agentOptions: object, ledger: ForgottenLedger): void {
  sharedLedgers.set(agentOptions, ledger);
}

/**
 * The ledger shared for these options, if any.
 *
 * @internal
 */
export function sharedForgottenLedgerOf(agentOptions: object): ForgottenLedger | undefined {
  return sharedLedgers.get(agentOptions);
}
