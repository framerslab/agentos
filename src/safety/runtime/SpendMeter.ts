/**
 * @fileoverview The spend meter contract: a persisted, per-account allowance of turns (or any unit a product
 * meters), reserved atomically before a turn reaches a model provider and settled when the turn ends.
 *
 * A reservation is keyed by the caller's durable `operationId`, so a request retried with the same id replays its
 * reservation instead of charging twice. A reservation that is never settled (the process died mid-turn) carries a
 * lease; {@link ISpendMeter.reconcile} settles the expired ones, asking the product what became of each.
 *
 * @module safety/runtime/SpendMeter
 */

/** How a reservation ends: the turn counted, it did not, or its reply was replaced after it counted (refunded). */
export type SpendOutcome = 'consumed' | 'released' | 'replaced';

/** The state of one reservation row. A replaced reservation ends `released`, with the outcome `replaced`. */
export type SpendReservationState = 'reserved' | 'consumed' | 'released';

/** Why a reservation was refused. */
export type SpendDenyReason =
  /** The period's allowance has no room for the units asked. */
  | 'allowance_exhausted'
  /** The operation already holds a live reservation (a concurrent duplicate of the same request). */
  | 'in_flight'
  /** The operation already counted: a retry of a request that finished. */
  | 'already_consumed'
  /** The operation was released and retried as many times as the meter allows. */
  | 'retries_exhausted';

/** Token usage a settle may record beside the outcome. */
export interface SpendUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  totalCostUSD?: number;
}

/** What a host knows of whether an expired reservation's work stopped. */
export interface SpendFenceEvidence {
  /** The call's media (its room or socket) is closed. */
  transportClosed: boolean;
  /** Its inference ended: a native abort acknowledged, or its process exited. */
  inferenceTerminated: boolean;
  /** When the evidence was observed, epoch milliseconds. */
  observedAt: number;
  /** A word on what showed it; no content. */
  note?: string;
}

/**
 * What a host decides for an expired reservation whose work may still run: consumed, released, or deferred until
 * `retryAt` with its evidence. A deferred reservation stays reserved and counted.
 */
export type SpendExpiryDecision =
  | {
      outcome: 'consumed';
      /**
       * The units the work used, when the host's evidence shows it (the usage a provider reported): the reservation
       * settles at that many, at most what it reserved, as {@link SpendSettleRequest.units} does. Left out, the whole
       * reservation is consumed.
       */
      units?: number;
    }
  | { outcome: 'released' }
  | { outcome: 'deferred'; retryAt: number; evidence?: SpendFenceEvidence };

/** An expired reservation, as a resolver is asked about it. */
export interface SpendExpiredReservation {
  operationId: string;
  accountId: string;
  period: string;
  units: number;
  /** Made with `requireFence`, or deferred before. */
  requireFence: boolean;
  /** How many times it was deferred already. */
  deferredCount: number;
  /** The evidence its last deferral recorded. */
  evidence?: SpendFenceEvidence;
}

export interface SpendReserveRequest {
  accountId: string;
  /** The product's durable id for the request; a retry with the same id replays the reservation. */
  operationId: string;
  /** Units to reserve. Default 1. */
  units?: number;
  /**
   * A reservation only an opted-in reconcile may settle once its lease runs out: a meter without `resolveExpired`
   * leaves it reserved and counted, so a legacy sweeper over the same tables cannot consume or release it. An explicit
   * `settle()` still settles it. Default false.
   */
  requireFence?: boolean;
  /** The clock, in epoch milliseconds; for tests. */
  now?: number;
}

export type SpendReserveResult =
  | {
      status: 'reserved';
      operationId: string;
      accountId: string;
      period: string;
      units: number;
      /** 1 for a first reservation, more for a retry of a released one. */
      attempt: number;
      /** Units left in the period after this reservation. */
      remaining: number;
      expiresAt: number;
    }
  | {
      status: 'denied';
      reason: SpendDenyReason;
      operationId: string;
      accountId: string;
      period: string;
      remaining: number;
    };

export interface SpendSettleRequest {
  operationId: string;
  outcome: SpendOutcome;
  /**
   * With `consumed`, the units the work used: that many move to the period's used units and the rest of the
   * reservation is released, so a meter that reserves a call's largest cost settles at what it cost. Held to the
   * reservation: more than it reserved counts as the reservation, a negative number as none, a fraction by its whole
   * part, and NaN as the whole reservation. Left out, the whole reservation is consumed. Ignored by the other outcomes:
   * `released` frees the whole reservation, and `replaced` gives back what the consumed settle took.
   */
  units?: number;
  /**
   * The `attempt` {@link ISpendMeter.reserve} answered for the reservation this settle ends. Given, the settle moves
   * the operation's reservation only while it is still that attempt: once the operation was released and reserved
   * again, a late settle of the earlier attempt answers `already_settled` in state `released` and leaves the newer
   * reservation to its own settle. Left out, the settle ends whatever reservation the operation holds. Given as
   * anything but a whole number of 1 or more (NaN, a fraction, a string), the settle is refused with a `TypeError` and
   * moves nothing: a mistaken value never ends a reservation it does not name.
   */
  attempt?: number;
  usage?: SpendUsage;
  /**
   * A continuation reports only its new usage in `usage`. Replace the recorded total for the
   * consumed attempt with this cumulative value, without changing the reservation or its units.
   */
  continuationTotal?: SpendUsage;
  now?: number;
}

export interface SpendSettleResult {
  /** `already_settled` when the reservation had already left the state this outcome moves it from. */
  status: 'settled' | 'already_settled' | 'not_found';
  state?: SpendReservationState;
}

export interface SpendMeterSnapshot {
  accountId: string;
  period: string;
  allowance: number;
  used: number;
  reserved: number;
  remaining: number;
}

export interface SpendReconcileResult {
  consumed: number;
  released: number;
  /** Expired reservations still reserved after the pass: deferred, fenced, a concurrent settle, or the page limit. */
  pending: number;
  /** Deferred by `resolveExpired` in the pass; present only on a meter with `resolveExpired`. */
  deferred?: number;
}

/**
 * A persisted per-account meter. Every method is safe to call from several processes at once against one store:
 * two reservations cannot both take the last unit, and a reservation settles exactly once.
 */
export interface ISpendMeter {
  /** Reserves units for an operation, or refuses. Rejects with {@link SpendMeterUnavailableError} when the store cannot answer. */
  reserve(req: SpendReserveRequest): Promise<SpendReserveResult>;
  /** Settles an operation's reservation. Idempotent per operation and outcome. */
  settle(req: SpendSettleRequest): Promise<SpendSettleResult>;
  /** Pushes a live reservation's lease forward while its turn runs. */
  heartbeat(operationId: string, now?: number): Promise<void>;
  /** Settles the reservations whose lease ran out. */
  reconcile(opts?: { now?: number; limit?: number }): Promise<SpendReconcileResult>;
  /** The account's current period: its allowance, the units used and reserved, and what remains. */
  snapshot(accountId: string, now?: number): Promise<SpendMeterSnapshot>;
  /**
   * Writes the current period's allowance at once after a plan change; the units used stay. A store that reads the
   * product's allowance at every reservation takes the product's answer again at the next one.
   */
  setAllowance(accountId: string, allowance: number, now?: number): Promise<void>;
}

/** Thrown when the meter's store cannot answer within its retry policy. A caller fails closed on it: no turn runs. */
export class SpendMeterUnavailableError extends Error {
  readonly code = 'SPEND_METER_UNAVAILABLE';
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = 'SpendMeterUnavailableError';
  }
}

export interface SpendRetryPolicy {
  /** Tries in all, the first included. */
  attempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /** No new try starts after this many milliseconds from the first. */
  deadlineMs: number;
}

export const DEFAULT_SPEND_RETRY_POLICY: SpendRetryPolicy = { attempts: 3, baseDelayMs: 50, maxDelayMs: 400, deadlineMs: 2_000 };

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Runs `fn`, trying again on an error `isTransient` accepts, with a doubling delay, until the tries or the deadline
 * run out. Any failure that ends the loop is thrown as a {@link SpendMeterUnavailableError} carrying the last error.
 */
export async function withBoundedRetry<T>(fn: () => Promise<T>, policy: SpendRetryPolicy, isTransient: (e: unknown) => boolean): Promise<T> {
  const started = Date.now();
  let last: unknown;
  for (let attempt = 1; attempt <= Math.max(1, policy.attempts); attempt += 1) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      if (!isTransient(e)) break;
      const delay = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (attempt - 1));
      if (attempt === policy.attempts || Date.now() - started + delay > policy.deadlineMs) break;
      await sleep(delay);
    }
  }
  const message = last instanceof Error ? last.message : String(last);
  throw new SpendMeterUnavailableError(`the spend meter's store did not answer: ${message}`, last);
}

/**
 * The store errors worth a second try: Postgres serialization failures and deadlocks (40001, 40P01), its connection
 * class (08xxx) and an administrator's shutdown (57P01); SQLite's busy and locked; and the network errors a pool
 * reports when a connection drops.
 */
export function isTransientStorageError(e: unknown): boolean {
  const err = e as { code?: unknown; message?: unknown } | null;
  const code = typeof err?.code === 'string' ? err.code : '';
  if (code === '40001' || code === '40P01' || code === '57P01' || code.startsWith('08')) return true;
  if (code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED' || code === 'ECONNRESET' || code === 'ECONNREFUSED' || code === 'ETIMEDOUT' || code === 'EPIPE') return true;
  const message = typeof err?.message === 'string' ? err.message : '';
  return /database is locked|SQLITE_BUSY|Connection terminated|connection timeout/i.test(message);
}
