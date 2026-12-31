const forbidden = new Set<PropertyKey>(['__proto__', 'prototype', 'constructor']);

/** Read a literal key only when it belongs to the target. */
export function ownValue<T extends object, K extends keyof T>(target: T, key: K): T[K] | undefined {
  return Object.prototype.hasOwnProperty.call(target, key) ? target[key] : undefined;
}

/** Store a literal data key without invoking an inherited setter. */
export function setOwn(target: object, key: PropertyKey, value: unknown): void {
  // Existing data properties such as an array's length keep their attributes.
  const existing = Object.getOwnPropertyDescriptor(target, key);
  if (existing && 'value' in existing) {
    Object.defineProperty(target, key, { value });
    return;
  }
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

/** Follow own properties only. A reserved segment reads like a missing field. */
export function resolvePathValue(root: unknown, parts: readonly PropertyKey[]): unknown {
  let current = root;
  for (const key of parts) {
    if (current == null || forbidden.has(key)) return undefined;
    current = ownValue(current as Record<PropertyKey, unknown>, key);
  }
  return current;
}

/** Check the entire path before creating intermediate objects or writing the final field. */
export function setPathValue(
  root: object,
  parts: readonly PropertyKey[],
  value: unknown,
  label = 'Invalid state path',
): void {
  if (parts.length === 0) throw new Error('Cannot set the document root');
  for (const key of parts) {
    if (forbidden.has(key)) throw new Error(`${label}: the segment "${String(key)}" is not allowed`);
  }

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
