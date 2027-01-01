import { setOwn } from '../../core/utils/propertyPath.js';
import type { GraphState } from '../ir/types.js';
import type { Checkpoint } from './ICheckpointStore.js';

const isObject = (value: unknown): value is Record<PropertyKey, unknown> => typeof value === 'object' && value !== null;

/**
 * Lay a copy of a patch over each saved partition it names, in a copy of that partition: neither the store's own
 * object nor what the caller does with the patch afterwards is part of the other. Where one side is no object (a text
 * input, a run started with none), there is nothing to merge, and the patch is the new value.
 */
export function patchCheckpointState(state: Checkpoint['state'], patch: Partial<GraphState>): void {
  for (const partition of ['input', 'scratch', 'artifacts', 'diagnostics'] as const) {
    const given: unknown = structuredClone(patch[partition]);
    if (given === undefined || given === null) continue;
    const saved: unknown = state[partition];
    let next = given;
    if (isObject(saved) && isObject(given)) {
      // A spread copies what `Object.assign` would, with a key named `__proto__` kept as a key.
      const merged = (Array.isArray(saved) ? [...saved] : { ...saved }) as Record<PropertyKey, unknown>;
      for (const key of Reflect.ownKeys(given)) setOwn(merged, key, given[key]);
      next = merged;
    }
    (state as Record<string, unknown>)[partition] = next;
  }
}
