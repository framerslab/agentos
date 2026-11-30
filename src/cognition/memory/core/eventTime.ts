/**
 * @fileoverview The time a memory call files or recalls at: the `at` option of the cognitive memory manager's
 * `encode()` and of `CognitiveRetrievalOptions`.
 *
 * Two clocks run through the manager. The call's own time (`at`, else `Date.now()`) is when the words were said: it
 * stamps a new trace's `createdAt`, `provenance.sourceTimestamp` and first `lastAccessedAt`, and a recall scores,
 * checks trust policies, records its accesses and dates the block's lines from it. The wall clock (`Date.now()`) is
 * when the process wrote: `updatedAt`, timings, coordination fences and durability stamps read it alone.
 *
 * @module agentos/cognition/memory/core/eventTime
 */

/**
 * How far after the wall clock an `at` may lie, in milliseconds (a day): room for a host whose clock runs ahead of
 * this process's. Words are never said in the future, so no replay needs more, and a time past it (microseconds passed
 * for milliseconds, a date typed a year off) is refused: a recall at it would set its traces' last access there, and
 * the later-access rule would keep it, unaged, through every later access.
 */
export const EVENT_TIME_SKEW_MS = 86_400_000;

/**
 * The call's own time, checked.
 *
 * A time is accepted when it is a whole number of milliseconds after the epoch (a line reads a creation time at or
 * before 0 as no time) and no more than {@link EVENT_TIME_SKEW_MS} after the wall clock. A whole number is what the
 * Brain's integer time columns hold: Postgres refuses a fractional value there.
 *
 * @param at - The call's `at`, as it was passed.
 * @param where - The call that took it, named in the error (for example `CognitiveMemoryManager.encode`).
 * @returns The time in Unix milliseconds, or `undefined` when the call named none.
 * @throws {TypeError} For any value other than `undefined` that is not a finite number, naming `at`.
 * @throws {RangeError} For a finite number that is not a whole number, is at or before 0, or lies more than
 * {@link EVENT_TIME_SKEW_MS} after `Date.now()`, naming `at`.
 */
export function eventTimeOf(at: unknown, where: string): number | undefined {
  if (at === undefined) return undefined;
  if (typeof at !== 'number' || !Number.isFinite(at)) {
    const given = typeof at === 'number' ? String(at) : at === null ? 'null' : `a ${typeof at}`;
    throw new TypeError(`${where}: \`at\` must be a finite number of Unix milliseconds; got ${given}.`);
  }
  if (!Number.isInteger(at)) {
    throw new RangeError(`${where}: \`at\` must be a whole number of Unix milliseconds; got ${String(at)}.`);
  }
  if (at <= 0) {
    throw new RangeError(`${where}: \`at\` must be a time after 1970-01-01T00:00:00Z; got ${String(at)}.`);
  }
  const latest = Date.now() + EVENT_TIME_SKEW_MS;
  if (at > latest) {
    throw new RangeError(
      `${where}: \`at\` must be no more than a day after the wall clock (at most ${latest} Unix milliseconds); got ${String(at)}. A time in microseconds, passed as milliseconds, lies thousands of years ahead.`,
    );
  }
  return at;
}
