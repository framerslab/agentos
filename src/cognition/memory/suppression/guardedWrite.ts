/**
 * @module memory/suppression/guardedWrite
 *
 * One write of a subject's memory, checked against the forgotten-user ledger so that a write of a forgotten subject
 * does not stay: under the store's write barrier on PostgreSQL, and before and after the write on any other store.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { heldBarrier, routedAdapter, withBarrier } from '../retrieval/store/barrierSpan.js';
import { ForgottenLedger, type SuppressionSubject } from './ForgottenLedger.js';

/** One guarded write: whose it is, the ledger it was checked against, and whether it still runs. */
interface Guard {
  /** The write's subject, as a key. */
  readonly key: string;
  /** The ledger the write was checked against: a check against another ledger is not made by this one. */
  readonly ledger: object;
  /** False once the write has settled: work it started and did not wait for is inside no guarded write any more. */
  active: boolean;
}

/** The guarded writes the running work is inside. Made by the first guarded write. */
let guarding: AsyncLocalStorage<readonly Guard[]> | undefined;

/** A subject as one string: no kind holds a NUL. */
const keyOf = (subject: SuppressionSubject): string => `${subject.kind}\u0000${subject.id}`;

/**
 * Runs `write` as the guarded write of `subject` checked against `ledger`: {@link insideGuardedWrite} answers true
 * inside it for that subject and that ledger, until `write` settles. Work that `write` started and did not wait for
 * keeps its async context and runs on after it; from the moment `write` settles that work is checked against the
 * ledger as any other caller is.
 */
async function asGuardOf<T>(subject: SuppressionSubject, ledger: object, write: () => Promise<T>): Promise<T> {
  guarding ??= new AsyncLocalStorage<readonly Guard[]>();
  const guard: Guard = { key: keyOf(subject), ledger, active: true };
  try {
    return await guarding.run([...(guarding.getStore() ?? []), guard], write);
  } finally {
    guard.active = false;
  }
}

/**
 * Whether the caller's work runs inside a {@link guardedWrite} of `subject` against `ledger` that has not settled: the
 * write was checked against that ledger already, so a check made by code it calls would only repeat it. A guarded
 * write of the same subject checked against another ledger (another agent's, or a reader with no ledger beside it)
 * does not count: its check says nothing of this ledger's tombstones.
 *
 * @param subject - Whose write the caller is about to check.
 * @param ledger - The ledger the caller would check it against: a {@link ForgottenLedger}, matched by identity.
 * @internal
 */
export function insideGuardedWrite(subject: SuppressionSubject, ledger: ForgottenLedger): boolean {
  const key = keyOf(subject);
  return guarding?.getStore()?.some((guard) => guard.active && guard.key === key && guard.ledger === ledger) ?? false;
}

/**
 * One write of a subject's memory.
 *
 * On a {@link ForgottenLedger} over a PostgreSQL store, the write holds the store's write barrier shared, in one
 * transaction on one connection: the tombstone is read after the lock is granted, and `write` runs in the same
 * transaction, so a deletion in any process either committed before the read (the write is refused, and `write` is not
 * called) or starts after the write's commit and erases it. A write that throws leaves nothing: its transaction rolls
 * back. A write made by work that already holds the barrier (a re-application that files a kept correction again)
 * joins that holder's transaction as a savepoint of it, so a write that throws still leaves nothing, and the holder
 * that catches the failure keeps what it did before. `takeBack` is never called there.
 *
 * On any other store the tombstone is read, the write is made, the tombstone is read again, and a write that landed
 * after a tombstone is taken back. A second read that fails takes the write back and rethrows.
 *
 * With a {@link ForgottenLedger}, a subject the ledger cannot answer for counts as forgotten: a side holds the marker
 * of a tombstone key the handle was not given, so a tombstone written with that key cannot be matched.
 *
 * @param ledger - Where the subject's tombstone is read: a {@link ForgottenLedger}, or a reader of one with the
 *   ledger beside it (`ledger`), whose barrier and keys are then the ones used.
 * @param subject - Whose memory the write is.
 * @param write - Makes the write; not called when the subject is already forgotten.
 * @param takeBack - Deletes what `write` made, for good. `forgotten` is false when the second read failed, so nobody
 *   knows whether the subject was forgotten meanwhile.
 * @returns `written` with the write's result, or `refused` when the subject was forgotten before the write or while
 *   it ran (then nothing of it is left).
 * @throws What the first read or the write throws (nothing is left to take back), or what the second read throws once
 *   the write is taken back.
 */
export async function guardedWrite<T>(
  ledger: Pick<ForgottenLedger, 'isForgotten'> & { ledger?: ForgottenLedger },
  subject: SuppressionSubject,
  write: () => Promise<T>,
  takeBack: (result: T, forgotten: boolean) => Promise<void>,
): Promise<{ status: 'written'; result: T } | { status: 'refused' }> {
  const full = ledger instanceof ForgottenLedger ? ledger : ledger.ledger;
  /** The ledger the write is checked against, as {@link insideGuardedWrite} matches it. */
  const owner: object = full ?? ledger;
  /** Whether the subject's memory is not to be written: a tombstone of theirs, or a key this handle cannot read. */
  const suppressed = async (): Promise<boolean> =>
    (await ledger.isForgotten(subject)) || (full !== undefined && (await full.holdsUnknownKey()));
  const store = full?.barrierStore;
  if (store !== undefined) {
    const checked = async (): Promise<{ status: 'written'; result: T } | { status: 'refused' }> => {
      if (await suppressed()) return { status: 'refused' };
      return { status: 'written', result: await asGuardOf(subject, owner, write) };
    };
    // A write that opens the holder is that holder's whole transaction. One that joins a holder runs in a savepoint
    // of its own on that transaction: the statements it made before it threw are rolled back with it.
    const joins = heldBarrier(store) !== undefined;
    return withBarrier(store, 'shared', () => (joins ? routedAdapter(store).transaction(checked) : checked()));
  }
  if (await suppressed()) return { status: 'refused' };
  const result = await asGuardOf(subject, owner, write);
  let forgotten: boolean;
  try {
    forgotten = await suppressed();
  } catch (error) {
    // Unknown whether the subject was forgotten meanwhile: the write does not stay.
    await takeBack(result, false);
    throw error;
  }
  if (!forgotten) return { status: 'written', result };
  await takeBack(result, true);
  return { status: 'refused' };
}
