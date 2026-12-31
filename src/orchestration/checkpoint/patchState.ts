import { setOwn } from '../../core/utils/propertyPath.js';
import type { GraphState } from '../ir/types.js';
import type { Checkpoint } from './ICheckpointStore.js';

const isObject = (value: unknown): value is Record<PropertyKey, unknown> => typeof value === 'object' && value !== null;

/**
 * Lay a fork's fields over the copy of each saved partition. Where one side is no object (a text input, a run started
 * with none), there is nothing to merge, and the patch is the new value.
 */
export function patchCheckpointState(state: Checkpoint['state'], patch: Partial<GraphState>): void {
  for (const partition of ['input', 'scratch', 'artifacts', 'diagnostics'] as const) {
    const given: unknown = patch[partition];
    if (given === undefined || given === null) continue;
    const saved: unknown = state[partition];
    if (isObject(saved) && isObject(given)) {
      // A spread copies what `Object.assign` would, with a key named `__proto__` kept as a key.
      const fields: Record<PropertyKey, unknown> = { ...given };
      for (const key of Reflect.ownKeys(fields)) setOwn(saved, key, fields[key]);
    } else {
      (state as Record<string, unknown>)[partition] = given;
    }
  }
}
