import { setOwn } from '../../core/utils/propertyPath.js';
import type { GraphState } from '../ir/types.js';
import type { Checkpoint } from './ICheckpointStore.js';

/** Lay a fork's fields over the copy of each saved partition. A partition that is no object keeps its value. */
export function patchCheckpointState(state: Checkpoint['state'], patch: Partial<GraphState>): void {
  for (const partition of ['input', 'scratch', 'artifacts', 'diagnostics'] as const) {
    const target: unknown = state[partition];
    if (target === null || typeof target !== 'object') continue;
    // A spread copies what `Object.assign` would, with a key named `__proto__` kept as a key.
    const fields: Record<PropertyKey, unknown> = { ...(patch[partition] as object | undefined) };
    for (const key of Reflect.ownKeys(fields)) setOwn(target, key, fields[key]);
  }
}
