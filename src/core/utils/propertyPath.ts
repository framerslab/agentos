/**
 * @module core/utils/propertyPath
 *
 * Fields under names and paths that come from a graph, a model or a host. Reading follows any field. Writing stays with
 * the object it is given: assigning to a name such as `__proto__`, or following it, would change what other objects
 * inherit.
 */

/** What a target holds under a key of its own, and undefined for one it only inherits, as every object does `constructor`. */
export function ownValue<T extends object, K extends keyof T>(target: T, key: K): T[K] | undefined {
  return Object.prototype.hasOwnProperty.call(target, key) ? target[key] : undefined;
}

/** Set a key of the target's own, whatever its name. A new one is defined, so no inherited setter runs. */
export function setOwn(target: object, key: PropertyKey, value: unknown): void {
  if (Object.prototype.hasOwnProperty.call(target, key)) {
    (target as Record<PropertyKey, unknown>)[key] = value;
  } else {
    Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
  }
}

/** The value at a path, or undefined when a field on the way is missing. */
export function resolvePathValue(root: unknown, parts: readonly PropertyKey[]): unknown {
  let current = root;
  for (const key of parts) current = (current as Record<PropertyKey, unknown> | null | undefined)?.[key];
  return current;
}

/** Write the value at a path of at least one part, making the objects missing on the way. */
export function setPathValue(root: object, parts: readonly PropertyKey[], value: unknown): void {
  let current = root;
  for (const key of parts.slice(0, -1)) {
    const next = ownValue(current as Record<PropertyKey, unknown>, key);
    if (next !== null && typeof next === 'object') {
      current = next;
    } else {
      const child = {};
      setOwn(current, key, child);
      current = child;
    }
  }
  setOwn(current, parts[parts.length - 1], value);
}
