/**
 * @module memory/suppression/deletionReceipt
 *
 * Proof, inside the library, that a deletion's tombstones are committed in one forgotten-user ledger. A part of the
 * deletion that is handed a receipt naming its subject deletes the subject's rows and writes no tombstone of its own
 * to that ledger: the deletion wrote the tombstone once, for every subject of the call together, and a second write
 * would advance the ledger's state mark again for a tombstone it already holds.
 *
 * Only the library makes a receipt, once the ledger holds every subject it names: after the deletion's one tombstone
 * write, or for a subject a re-application of the tombstones found forgotten. A receipt is never a way for a caller to
 * skip a tombstone: one the library did not make, or one of another ledger, covers nothing, and the part writes its
 * tombstone as it does without one.
 *
 * @internal
 */
import type { ForgetReport } from '../../learning/types.js';
import type { ForgottenLedger, SuppressionSubject } from './ForgottenLedger.js';

/** The subjects a deletion's tombstone write committed to one ledger. */
export interface DeletionReceipt {
  readonly subjects: readonly SuppressionSubject[];
}

/** Each receipt the library made, with the ledger whose tombstones it proves. */
const issued = new WeakMap<object, ForgottenLedger>();

/**
 * A receipt for subjects whose tombstones `ledger` holds: call it only once the ledger's write of them has resolved,
 * or once a read of the ledger under its barrier found each of them forgotten.
 *
 * @internal
 */
export function issueDeletionReceipt(ledger: ForgottenLedger, subjects: readonly SuppressionSubject[]): DeletionReceipt {
  const receipt: DeletionReceipt = Object.freeze({
    subjects: Object.freeze(subjects.map(({ kind, id }) => Object.freeze({ kind, id }))),
  });
  issued.set(receipt, ledger);
  return receipt;
}

/**
 * Whether `receipt` is one the library made for `ledger` and names `subject`. Anything else (no receipt, an object
 * the library did not make, a receipt of another ledger, one that names other subjects) covers nothing.
 *
 * @internal
 */
export function receiptCovers(receipt: unknown, ledger: ForgottenLedger, subject: SuppressionSubject): boolean {
  if (typeof receipt !== 'object' || receipt === null || issued.get(receipt) !== ledger) return false;
  return (receipt as DeletionReceipt).subjects.some((named) => named.kind === subject.kind && named.id === subject.id);
}

/**
 * A learning layer's deletion of one user under a receipt: the layer's `forgetUser`, writing no tombstone to the
 * ledger the receipt proves.
 */
export type ReceiptErase = (userId: string, receipt: DeletionReceipt) => Promise<ForgetReport>;

/** The session ids and conversation ids a user's learner session rows name, in the calls' namespace. */
export type LearnerSessionIds = (userId: string) => Promise<string[]>;

/** The learner session ids reader of each agent's learning calls, by the calls object `agent.learning` is. */
const sessionIdReaders = new WeakMap<object, LearnerSessionIds>();

/**
 * Records the reader of a user's learner session and conversation ids that goes with an agent's learning calls: a
 * deletion of the user tombstones those ids as sessions of theirs, in its one write.
 *
 * @internal
 */
export function setLearnerSessionIds(learning: object, read: LearnerSessionIds): void {
  sessionIdReaders.set(learning, read);
}

/**
 * The reader recorded for an agent's learning calls; undefined for calls the library did not build.
 *
 * @internal
 */
export function learnerSessionIdsOf(learning: object): LearnerSessionIds | undefined {
  return sessionIdReaders.get(learning);
}

/** The erase of each agent's learning calls, by the calls object `agent.learning` is. */
const erases = new WeakMap<object, ReceiptErase>();

/**
 * Records the erase that goes with an agent's learning calls, for a deletion that holds the calls object alone.
 *
 * @internal
 */
export function setReceiptErase(learning: object, erase: ReceiptErase): void {
  erases.set(learning, erase);
}

/**
 * The erase recorded for an agent's learning calls; undefined for calls the library did not build.
 *
 * @internal
 */
export function receiptEraseOf(learning: object): ReceiptErase | undefined {
  return erases.get(learning);
}
