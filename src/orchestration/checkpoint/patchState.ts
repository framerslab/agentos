import { ownValue, setOwn } from '../../core/utils/propertyPath.js';
import type { GraphState } from '../ir/types.js';
import type { Checkpoint } from './ICheckpointStore.js';

/** Merge a fork's literal fields into the copy of each saved partition. */
export function patchCheckpointState(state: Checkpoint['state'], patch: Partial<GraphState>): void {
  for (const partition of ['input', 'scratch', 'artifacts', 'diagnostics'] as const) {
    const fields = ownValue(patch, partition);
    if (fields == null) continue;
    for (const [key, value] of Object.entries(fields)) {
      setOwn(state[partition] as object, key, value);
    }
  }
}
