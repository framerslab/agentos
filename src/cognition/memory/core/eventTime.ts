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

/** The last instant a `Date` holds, in Unix milliseconds (`8.64e15`, +275760-09-13). */
export const LATEST_EVENT_TIME = 8.64e15;

/**
 * The call's own time, checked.
 *
 * A time is accepted when a memory line can date it: after the epoch (a line reads a creation time at or before 0 as
 * no time) and no later than the last instant a `Date` holds, which the memory graph's copy and the line's date need.
 *
 * @param at - The call's `at`, as it was passed.
 * @param where - The call that took it, named in the error (for example `CognitiveMemoryManager.encode`).
 * @returns The time in Unix milliseconds, or `undefined` when the call named none.
 * @throws {TypeError} For any value other than `undefined` that is not a finite number, naming `at`.
 * @throws {RangeError} For a finite number at or before 0 or after {@link LATEST_EVENT_TIME}, naming `at`.
 */
export function eventTimeOf(at: unknown, where: string): number | undefined {
  if (at === undefined) return undefined;
  if (typeof at !== 'number' || !Number.isFinite(at)) {
    const given = typeof at === 'number' ? String(at) : at === null ? 'null' : `a ${typeof at}`;
    throw new TypeError(`${where}: \`at\` must be a finite number of Unix milliseconds; got ${given}.`);
  }
  if (at <= 0 || at > LATEST_EVENT_TIME) {
    throw new RangeError(
      `${where}: \`at\` must be a time after 1970-01-01T00:00:00Z and no later than +275760-09-13T00:00:00Z (1 to ${LATEST_EVENT_TIME} Unix milliseconds); got ${String(at)}.`,
    );
  }
  return at;
}
