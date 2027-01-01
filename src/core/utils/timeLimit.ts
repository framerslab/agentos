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

/**
 * The delay of a timer for a limit a host may leave out, or undefined for no timer: unset, not above 0, or `Infinity`.
 * A longer limit is held to the longest delay a timer keeps, about 24.8 days.
 * @internal
 */
export function optionalTimeLimitMs(value: number | undefined): number | undefined {
  return value !== undefined && value > 0 && value !== Infinity ? timeLimitMs(value, 0) : undefined;
}
