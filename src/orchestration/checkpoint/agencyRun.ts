import type { Checkpoint } from './ICheckpointStore.js';

/** Reserved scratch key, preserved when a fork patches other keys. @internal */
export const AGENCY_RUN = '@framers/agentos/agency-run';

/** Return the reserved value even for an unknown version, so graphs refuse it too. @internal */
export function agencyRunOf(checkpoint: Checkpoint): unknown {
  const scratch = checkpoint.state.scratch;
  if (scratch && Object.prototype.hasOwnProperty.call(scratch, AGENCY_RUN)) {
    return (scratch as Record<string, unknown>)[AGENCY_RUN] ?? null;
  }
  return undefined;
}
