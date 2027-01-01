/** The longest delay a timer keeps. Node fires a longer one after 1 ms. */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * A host's time limit as whole milliseconds. A value that is not above 0 counts as unset, and `Infinity` is held to
 * the longest delay a timer keeps.
 * @internal
 */
export function timeLimitMs(value: number | undefined, fallback: number): number {
  const limit = value !== undefined && value > 0 ? value : fallback;
  return Math.min(Math.ceil(limit), MAX_TIMER_MS);
}
