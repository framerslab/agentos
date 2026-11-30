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
 * The call's own time, checked.
 *
 * @param at - The call's `at`, as it was passed.
 * @param where - The call that took it, named in the error (for example `CognitiveMemoryManager.encode`).
 * @returns The time in Unix milliseconds, or `undefined` when the call named none.
 * @throws {TypeError} For any value other than `undefined` that is not a finite number, naming `at`.
 */
export function eventTimeOf(at: unknown, where: string): number | undefined {
  if (at === undefined) return undefined;
  if (typeof at === 'number' && Number.isFinite(at)) return at;
  const given = typeof at === 'number' ? String(at) : at === null ? 'null' : `a ${typeof at}`;
  throw new TypeError(`${where}: \`at\` must be a finite number of Unix milliseconds; got ${given}.`);
}
