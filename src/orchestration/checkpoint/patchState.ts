import { setOwn } from '../../core/utils/propertyPath.js';
import type { GraphState } from '../ir/types.js';
import type { Checkpoint } from './ICheckpointStore.js';

const isObject = (value: unknown): value is Record<PropertyKey, unknown> => typeof value === 'object' && value !== null;

/**
 * A copy of plain data, the objects and arrays and what they hold. A live value in it (a function, a class instance
 * such as a voice transport) is kept as it is.
 */
function copyOfData(value: unknown, copies = new Map<object, unknown>()): unknown {
  if (!isObject(value)) return value;
  const made = copies.get(value);
  if (made !== undefined) return made;
  const prototype = Object.getPrototypeOf(value);
  const plain = prototype === null || Object.getPrototypeOf(prototype) === null;
  if (!Array.isArray(value) && !plain) return value;
  const copy: unknown[] | Record<PropertyKey, unknown> = Array.isArray(value) ? [] : {};
  copies.set(value, copy);
  for (const key of Object.keys(value)) setOwn(copy, key, copyOfData(value[key], copies));
  return copy;
}

/**
 * Lay a copy of a patch over each saved partition it names, in a copy of that partition: neither the store's own
 * object nor what the caller does with the patch afterwards is part of the other. Where one side is no object (a text
 * input, a run started with none), there is nothing to merge, and the patch is the new value.
 */
export function patchCheckpointState(state: Checkpoint['state'], patch: Partial<GraphState>): void {
  for (const partition of ['input', 'scratch', 'artifacts', 'diagnostics'] as const) {
    const given = copyOfData(patch[partition]);
    if (given === undefined || given === null) continue;
    const saved: unknown = state[partition];
    let next = given;
    if (isObject(saved) && isObject(given)) {
      // A spread copies what `Object.assign` would, with a key named `__proto__` kept as a key.
      const merged = (Array.isArray(saved) ? [...saved] : { ...saved }) as Record<PropertyKey, unknown>;
      for (const key of Object.keys(given)) setOwn(merged, key, given[key]);
      next = merged;
    }
    (state as Record<string, unknown>)[partition] = next;
  }
}
