import type { TranscriptInput } from '../../../voice-pipeline/types.js';
import type { MeetingEvent, MeetingEventType, MeetingFundingPhase, MeetingPlatform, MeetingRunRecord, MeetingRunState, SupplierUsage, TranscriptTurn } from '../types.js';

/** Thrown by a store that refuses content for a run behind the fence. */
export class FencedError extends Error {
  /** @param runId - The run whose content was refused. */
  constructor(readonly runId: string) {
    super(`run ${runId} is being purged; no content is accepted`);
    this.name = 'FencedError';
  }
}

/** Thrown by {@link IRunStore.insert} when the owner already has a run with the idempotency key: a send that loses that race answers the run the key has ({@link IRunStore.findByIdempotencyKey}). */
export class DuplicateIdempotencyKeyError extends Error {
  /**
   * @param ownerRef - The owner the key belongs to.
   * @param idempotencyKey - The key the owner already has a run with.
   */
  constructor(readonly ownerRef: string, readonly idempotencyKey: string) {
    super(`the owner already has a run with idempotency key ${idempotencyKey}`);
    this.name = 'DuplicateIdempotencyKeyError';
  }
}

/** Which runs {@link IRunStore.list} returns: every condition given holds. */
export interface RunFilter {
  /** Only this owner's runs. */
  ownerRef?: string;
  /** Only runs in one of these states; an empty array applies no state filter. */
  states?: readonly MeetingRunState[];
  /** Only runs requested at or after this time, in milliseconds. */
  since?: number;
  /** At most this many runs; default 500, zero returns no rows. */
  limit?: number;
}

/**
 * The run's row. An implementation keeps every field of it, the manager's timers (`leaveCommandedAt`,
 * `captureSuspendedAt`, `aloneSince`) among them: the manager keeps nothing about a run in process. An implementation
 * seals `meetingUrl` and `creationContext` at rest.
 */
export interface IRunStore {
  /** Optional whole-run eviction for in-memory hosts after terminal cleanup and the retention grace. Durable stores omit it to retain their records. Call only after producers have stopped; forgetting removes fences too. */
  forget?(runId: string): Promise<void>;
  /**
   * Adds a new run. A run id that exists is an error, and so is an idempotency key the owner already used: that insert
   * stores nothing and rejects with {@link DuplicateIdempotencyKeyError}, so of two sends racing with one key only one run
   * is made, and the other finds it with `findByIdempotencyKey`.
   */
  insert(run: MeetingRunRecord): Promise<void>;
  /** The run, or undefined when there is none. */
  get(runId: string): Promise<MeetingRunRecord | undefined>;
  /** Atomically re-reads the row, checks `expectState` and applies the patch; undefined on a mismatch. Postgres holds the shared run anchor and sets the content fence for a purge in the same transaction. In-memory comparison and update have no await between them. */
  update(runId: string, patch: Partial<MeetingRunRecord>, expectState?: MeetingRunState | readonly MeetingRunState[]): Promise<MeetingRunRecord | undefined>;
  /**
   * Optional. Re-reads the row and applies the patch `patchFor` makes of it, atomically as `update` is: the patch is
   * decided on the row as the store holds it when it writes, so a write another caller made since an earlier read is
   * never overwritten by a patch decided on that read. Nothing is written when `patchFor` answers undefined, and then
   * undefined is answered, as it is for a run that does not exist. `patchFor` runs while the row is held, so it is
   * synchronous and does no I/O. The manager decides with it a usage report's time and total against the last ones
   * taken, and a silent run's end against the run's last usage, so a manager given `usageSilenceMs` refuses a run store
   * without it: a read and a later `update` would let another write slip between them.
   */
  updateWith?(runId: string, patchFor: (current: MeetingRunRecord) => Partial<MeetingRunRecord> | undefined): Promise<MeetingRunRecord | undefined>;
  /** Rewrites the whole row (the content-free form at the end of a purge). */
  replace(run: MeetingRunRecord): Promise<void>;
  /** The runs the filter selects, requestedAt descending, then runId ascending. Default limit 500; states: [] applies no state filter. */
  list(filter: RunFilter): Promise<MeetingRunRecord[]>;
  /** The run an owner sent with this idempotency key, if there is one (there is at most one: see `insert`). */
  findByIdempotencyKey(ownerRef: string, key: string): Promise<MeetingRunRecord | undefined>;
  /** Bounded keyset scan of unfinished funding cleanup, ordered by run id. */
  listFundingPending?(limit: number, afterRunId?: string): Promise<MeetingRunRecord[]>;
}

/**
 * A run's dispatch job: when it is due, who holds its lease, and whether it was dispatched or cancelled. A run that was
 * purged has one again while its purge hooks are owed once more (a `beforeComplete` step that outlived its claim): it
 * dispatches nothing, and the manager that leases it runs the hooks.
 */
export interface MeetingJob {
  /** The run the job dispatches. */
  runId: string;
  /** When the job is due, in milliseconds. */
  dispatchAt: number;
  /** The manager instance holding the dispatch lease. */
  leaseHolder?: string;
  /** When the lease runs out, in milliseconds. */
  leaseExpiresAt?: number;
  /** The worker the provider dispatched to. */
  workerId?: string;
  /** Set when the dispatch was recorded. */
  dispatched: boolean;
  /** Set by a cancel. A cancelled job is never leased. */
  cancelled: boolean;
}

/** Delayed dispatch with leases. `lease` is atomic: two takers never hold one job. */
export interface IJobStore {
  /** Optional whole-run eviction for in-memory hosts after terminal cleanup and the retention grace. Durable stores omit it to retain their records. Call only after producers have stopped; forgetting removes fences too. */
  forget?(runId: string): Promise<void>;
  /** Adds the run's job, due at `dispatchAt`; for an existing job moves only dispatchAt, preserving the lease, worker, dispatched and cancelled fields. */
  schedule(job: { runId: string; dispatchAt: number }): Promise<void>;
  /** The next due, uncancelled, undispatched job whose lease is absent or expired, leased to `holder` until `now + ttlMs`. */
  lease(holder: string, now: number, ttlMs: number): Promise<MeetingJob | undefined>;
  /** Extends a lease the holder still holds; false when it expired or another holder took it, and then the holder must stop. */
  renew(runId: string, holder: string, now: number, ttlMs: number): Promise<boolean>;
  /**
   * Records the dispatch for the lease's holder and answers whether a cancel arrived meanwhile (then the dispatcher tells
   * the bot to leave at once). A dispatch can outlive its lease and another holder can take the job: when `holder` no
   * longer holds the lease, or the job is gone, nothing is recorded and `recorded` is false.
   */
  markDispatched(runId: string, holder: string, workerId: string | undefined): Promise<{ recorded: boolean; cancelled: boolean }>;
  /**
   * Releases the holder's lease without dispatching (the dispatch failed and will be retried), moving the job's due time
   * to `retryAt`. False, and nothing changes, when `holder` no longer holds the lease or the job is gone.
   */
  release(runId: string, holder: string, retryAt: number): Promise<boolean>;
  /** Marks the job cancelled. `already_dispatched` when the bot is out: the caller tells it to leave instead. A job under a live lease is cancelled too, and its dispatcher learns it from `markDispatched`. */
  cancel(runId: string): Promise<'cancelled' | 'already_dispatched' | 'missing'>;
  /** The run's job, or undefined when there is none. */
  get(runId: string): Promise<MeetingJob | undefined>;
  /** Every dispatched job: what reconciliation compares with the providers' usage. */
  listDispatched(): Promise<MeetingJob[]>;
  /** Deletes the run's job. */
  remove(runId: string): Promise<void>;
}

/** A run's transcript turns. Behind the fence it refuses new turns; a purge removes the turns and keeps the fence. */
export interface ITranscriptStore {
  /** Optional whole-run eviction for in-memory hosts after terminal cleanup and the retention grace. Durable stores omit it to retain their records. Call only after producers have stopped; forgetting removes fences too. */
  forget?(runId: string): Promise<void>;
  /** Adds an already numbered turn; a repeated (runId, seq) keeps the first copy. Rejects with {@link FencedError} once fenced. */
  append(turn: TranscriptTurn): Promise<void>;
  /** Assigns the next seq and turnId for this run and stores the turn atomically, under the same anchor as the fence. Continues after the largest stored or allocated seq across sink instances. Optional for existing store implementers; required by MeetingTranscriptSink, which checks it at construction. */
  appendNext?(turn: TranscriptInput): Promise<TranscriptTurn>;
  /** The run's turns after `fromSeq`, in order, at most `limit` of them. */
  read(runId: string, fromSeq: number, limit?: number): Promise<TranscriptTurn[]>;
  /** The fence: from now on the run takes no new turn. */
  fence(runId: string): Promise<void>;
  /** Whether the run is fenced. */
  isFenced(runId: string): Promise<boolean>;
  /** Removes the run's turns; the fence stays. */
  purge(runId: string): Promise<void>;
}

/** A run's events: stable ids, a sequence number per run, and payloads a purge removes. */
export interface IEventStore {
  /** Optional whole-run eviction for in-memory hosts after terminal cleanup and the retention grace. Durable stores omit it to retain their records. Call only after producers have stopped; forgetting removes fences too. */
  forget?(runId: string): Promise<void>;
  /** Inserts with the next sequence number of the run; a repeated `eventId` is not inserted and answers the existing sequence. Behind the fence a content event is stored without its payload, marked `purged`. */
  append(event: Omit<MeetingEvent, 'seq'>): Promise<{ inserted: boolean; seq: number }>;
  /** The run's events after `fromSeq`, in sequence order, at most `limit` of them. */
  read(runId: string, fromSeq: number, limit?: number): Promise<MeetingEvent[]>;
  /** The fence: from now on no payload of a content event is stored for the run. */
  fence(runId: string): Promise<void>;
  /** Removes the payload of every content event of the run; type, time and sequence stay. */
  purgePayloads(runId: string): Promise<void>;
}

/** One event's delivery to one destination. */
export interface OutboxDelivery {
  /** The delivery's id. */
  id: string;
  /** The run the event belongs to. */
  runId: string;
  /** The product's reference for where it goes (a webhook registration). */
  destinationRef: string;
  /** The event the delivery carries. */
  eventId: string;
  /** The event's type; `bot:purged` once a purge emptied the delivery. */
  type: MeetingEventType;
  /** The body to send; empty once a purge emptied the delivery, and empty once a mail delivery ended (delivered, dead, cancelled or expired), so a mail's body outlives no pending delivery. */
  payload: string;
  /** The failed attempts so far. */
  attempts: number;
  /** When the first failed attempt was recorded; a delivery still failing a day later is given up. */
  firstAttemptAt?: number;
  /** When the next attempt is due. */
  nextAt: number;
  /** `pending` until the destination takes it, or until it is given up as `dead`. */
  state: 'pending' | 'delivered' | 'dead';
  /** Set when a purge emptied the delivery. */
  purged: boolean;
  /** What the delivery is: a run event to a webhook registration (`event`, the default), or a mail the host renders and sends (`mail`). */
  kind: 'event' | 'mail';
  /** A mail delivery's expiry: it is not due after it, and `markFailed` ends it `dead` at it. Absent on an event delivery. */
  expiresAt?: number;
}

/** What `enqueue` takes: the delivery's fields, the kind and the expiry optional (an event with no expiry when absent). */
export type OutboxEnqueue = Pick<OutboxDelivery, 'id' | 'runId' | 'destinationRef' | 'eventId' | 'type' | 'payload'> & Partial<Pick<OutboxDelivery, 'kind' | 'expiresAt'>>;

/** Outbound deliveries: retried with backoff for a day, replayable, content-free after a purge; mail deliveries delivered at most once within their expiry. */
export interface IOutbox {
  /** Optional whole-run eviction for in-memory hosts after terminal cleanup and the retention grace. Durable stores omit it to retain their records. Call only after producers have stopped; forgetting removes fences too. */
  forget?(runId: string): Promise<void>;
  /**
   * Adds a pending delivery, due at `now`; a repeated id preserves the first delivery and its retry state. After `purgeContent` for the run, a delivery of a content event (a type in
   * `CONTENT_EVENT_TYPES`) is not stored: the purge is the outbox's fence. A delivery of any other type (`bot:left`,
   * `bot:purged`, `bot:done` and the rest) is stored. A mail delivery (`kind: 'mail'`) is content: behind the fence it is
   * stored empty and dead, and `purgeContent` empties it with the content events.
   */
  enqueue(delivery: OutboxEnqueue, now: number): Promise<void>;
  /** Pending deliveries due at now, ordered by nextAt then id ascending, a mail delivery past its expiry left out; default limit 100. */
  due(now: number, limit?: number): Promise<OutboxDelivery[]>;
  /** Records that the destination took the delivery; a mail delivery's body is emptied with it. */
  markDelivered(id: string): Promise<void>;
  /** Records a failed attempt: due again after the backoff of {@link nextAttemptAt}, or `dead` a day after the first failed attempt, or at a mail delivery's expiry (its body emptied). A delivery that is no longer pending, delivered or dead, is left as it is. */
  markFailed(id: string, now: number): Promise<void>;
  /** Makes a delivery pending again, due at `now`, with its attempts counted afresh (a manual replay); a mail delivery is never replayed, and the call changes nothing. */
  replay(id: string, now: number): Promise<void>;
  /** Optional (the library's stores have it). Ends a pending delivery at once (a destination's permanent refusal, or an outcome the destination never answered), a mail's body emptied; one no longer pending is left as it is. True when the outbox recorded it; false from a wrapper whose outbox cannot, whose caller records a failed attempt instead. */
  markDead?(id: string): Promise<boolean>;
  /** Optional (the library's stores have it). Moves a pending delivery's next attempt to `notBefore` without counting an attempt (a cap that holds it). True when recorded; false from a wrapper whose outbox cannot. */
  holdUntil?(id: string, notBefore: number): Promise<boolean>;
  /** Optional (the library's stores have it). Ends every pending delivery of the run to the destination (an address that declined), their bodies emptied. True when recorded; false from a wrapper whose outbox cannot. */
  cancel?(runId: string, destinationRef: string): Promise<boolean>;
  /** Optional (the library's stores have it). Ends every pending mail delivery whose expiry has passed at `now`, dead with its body emptied, so an expired body waits for no attempt; the count ended. `OutboxDispatcher` calls it at the start of each pass. */
  endExpired?(now: number): Promise<number>;
  /**
   * Empties every content delivery of the run (a type in `CONTENT_EVENT_TYPES`), delivered ones included, so a replay
   * after a purge sends the content-free `bot:purged` in its place. A delivery of any other type (`bot:done`,
   * `bot:left` and the rest) carries no content and keeps its type and payload. From then on the run takes no content
   * delivery (see `enqueue`).
   */
  purgeContent(runId: string): Promise<void>;
  /** Every delivery of the run, whatever its state, ordered by nextAt then id ascending. */
  listByRun(runId: string): Promise<OutboxDelivery[]>;
  /**
   * Optional. Sends one delivery under the outbox's own guard: re-reads `candidate` (a row `due` returned, which a purge
   * may have emptied since) and, when it is still pending, calls `send` with the fresh row and a signal that a purge of
   * its run aborts. Answers true when `send` resolved, false when the delivery was skipped (gone, no longer pending, being
   * sent already, or cancelled by a purge), and rejects with `send`'s error otherwise. `OutboxDispatcher` sends through
   * it when an outbox has it (`InMemoryOutbox`, `SqlOutbox` and `FencedOutbox` do), and sends the row `due` returned when
   * it has not.
   */
  sendClaimed?(candidate: OutboxDelivery, send: (fresh: OutboxDelivery, signal: AbortSignal) => Promise<void>): Promise<boolean>;
}

/** A reservation's answer: its id and the seconds it covers, or why it was refused. */
export type ReserveResult =
  | { ok: true; reservationId: string; maxSeconds: number }
  | { ok: false; reason: 'allowance' | 'permission_denied'; message: string };

/** What {@link IEntitlementHook.revalidateAllowance} answers at dispatch: the seconds the run's reservation covers now, or a refusal. */
export type DispatchAllowance = { ok: true; maxSeconds: number } | { ok: false };

/**
 * The product's billing. The library reserves before a run exists (`reserve`), or for a run written pending
 * (`reserveOnce`), meters every minute, settles at the end, releases an unbilled run. `settle` and `release` are
 * idempotent per reservation: the manager retries them until they resolve, and a repeated call after a success changes
 * nothing.
 *
 * `checkRun`, `recover` and `finalize` are an optional lifecycle extension for hosts opting into persisted funding.
 */
export interface IEntitlementHook {
  /** Optional whole-run eviction for in-memory hosts after terminal cleanup and the retention grace. Durable stores omit it to retain their records. Call only after producers have stopped; forgetting removes fences too. */
  forget?(runId: string): Promise<void>;
  /** Reserves at most `maxSeconds` for a run about to be made; the answer's `maxSeconds` is what it covers, and the run's limit is cut to it. A refusal sends no bot. */
  reserve(input: { ownerRef: string; runId: string; platform: MeetingPlatform; maxSeconds: number }): Promise<ReserveResult>;
  /**
   * Optional; `MeetingManager.sendBotPrepared` requires it. Reserves at most `maxSeconds` for a run already written
   * pending, idempotently by its run id: it must return the same committed reservation for a run id even after the
   * caller loses its response, so a creation an interruption cut short and finished later holds one reservation.
   */
  reserveOnce?(input: { ownerRef: string; runId: string; platform: MeetingPlatform; maxSeconds: number }): Promise<ReserveResult>;
  /** A scheduled run, at dispatch: still paid, still has the hours. Not asked when the hook has `revalidateAllowance`. */
  revalidate(reservationId: string): Promise<boolean>;
  /**
   * Optional. The grant at dispatch, asked before a worker is sent for a run that holds a reservation: a run sent now, a
   * scheduled one, and one whose dispatch is tried again after its bot was found not running. The manager cuts the run's
   * `limits.totalMs` to the answer's `maxSeconds` and writes it on the run before the provider sees the run; a refusal,
   * or a grant under the manager's `minReservationSeconds`, ends the run `allowance` before any dispatch. When present,
   * `revalidate` is not asked.
   */
  revalidateAllowance?(reservationId: string): Promise<DispatchAllowance>;
  /** The seconds the run has used so far, every minute: a running total, not an increment. */
  meter(reservationId: string, seconds: number): Promise<void>;
  /** Settles the run at the seconds it is billed. */
  settle(reservationId: string, billedSeconds: number): Promise<void>;
  /** Frees a reservation nothing is billed against: a run that ends unbilled, or a send refused after its reservation. */
  release(reservationId: string): Promise<void>;
  /**
   * Optional. Records what the run's supplier measured ({@link SupplierUsage}), apart from the seconds the owner is
   * billed: the cost the run incurred, settled whatever the owner's bill, an unbilled end included. The manager calls it
   * for every report that carries totals, before its terminal and fence checks, and for the totals a provider's usage
   * answers at reconciliation, so it may be called again with the same or older totals: keep the largest of each. A
   * rejection holds back no run (the report that carried the totals is applied, and a run whose worker is gone still
   * ends): the manager keeps the totals in its stores' `supplierUsageInbox`, when it has one, and calls again with them
   * at the next reconcile. Absent, nothing is recorded, and `meter`, `settle` and `release` behave as they do without it.
   */
  recordSupplierUsage?(reservationId: string, usage: SupplierUsage): Promise<void>;
  /** Checks original funding and current authority without selecting a new source. */
  checkRun?(runId: string, phase: MeetingFundingPhase): Promise<DispatchAllowance>;
  /** Resumes a durable terminal settlement intent; never derives a new source from current plans. */
  recover?(runId: string): Promise<void>;
  /** Optional authoritative finalization; billing policy is distinct from measured duration. */
  finalize?(reference: string, decision: { unbilled: boolean }): Promise<void>;
}

/** The manager's clock; a test passes a fake. */
export interface IClock {
  /** The current time, in milliseconds. */
  now(): number;
}

/**
 * Backoff: 5 s, 10 s, 20 s ... up to an hour between attempts, dead a day after the first attempt.
 *
 * @param attempts - The failed attempts so far, the one just recorded included.
 * @param now - When that failure was recorded, in milliseconds.
 * @returns When the next attempt is due.
 */
export function nextAttemptAt(attempts: number, now: number): number {
  return now + Math.min(5_000 * 2 ** Math.max(0, attempts - 1), 3_600_000);
}
/** How long after its first failed attempt a delivery is given up as `dead`: a day. */
export const OUTBOX_GIVE_UP_MS = 86_400_000;
