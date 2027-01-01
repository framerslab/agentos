import type { MetadataFilter, MetadataValue } from './IVectorStore.js';

/** The operators a field condition can name. */
export const METADATA_FILTER_OPERATORS: ReadonlySet<string> = new Set([
  '$eq', '$ne', '$gt', '$gte', '$lt', '$lte', '$in', '$nin', '$all', '$exists', '$contains', '$textSearch',
]);

/** Validate the filter and return its enumerable conditions, or undefined if it has none. */
export function checkMetadataFilter(filter: MetadataFilter | undefined, storeName: string): MetadataFilter | undefined {
  if (!filter) return undefined;
  let checked: MetadataFilter | undefined;
  // A caller can put a condition on the prototype, so both checks include inherited keys.
  for (const key in filter) {
    const condition = filter[key];
    checked ??= Object.create(null) as MetadataFilter;
    checked[key] = condition;
    if (typeof condition !== 'object' || condition === null) continue;
    let defined = false;
    for (const [operator, value] of Object.entries(condition)) {
      if (value === undefined) continue;
      if (!METADATA_FILTER_OPERATORS.has(operator)) {
        throw new Error(`${storeName}: '${operator}' on the metadata key '${key}' is not a filter operator.`);
      }
      if ((operator === '$in' || operator === '$nin' || operator === '$all') && !Array.isArray(value)) {
        throw new Error(`${storeName}: ${operator} on the metadata key '${key}' needs an array.`);
      }
      if (operator === '$exists' && typeof value !== 'boolean') {
        throw new Error(`${storeName}: $exists on the metadata key '${key}' needs true or false.`);
      }
      if (operator === '$textSearch' && typeof value !== 'string') {
        throw new Error(`${storeName}: $textSearch on the metadata key '${key}' needs a string.`);
      }
      defined = true;
    }
    if (!defined) throw new Error(`${storeName}: the filter on the metadata key '${key}' holds no condition.`);
  }
  return checked;
}

/**
 * Test every key and every defined operator of a checked filter.
 * @param options - Set absentPassesNegation where an absent field satisfies $ne and $nin.
 */
export function matchesMetadataFilter(
  metadata: Record<string, MetadataValue> | undefined,
  filter: MetadataFilter,
  { absentPassesNegation = false } = {},
): boolean {
  for (const key in filter) {
    const condition = filter[key];
    const value = metadata && Object.prototype.hasOwnProperty.call(metadata, key) ? metadata[key] : undefined;
    if (typeof condition !== 'object' || condition === null) {
      if (value == null || !(Array.isArray(value) ? value.includes(condition) : value === condition)) return false;
      continue;
    }

    if (condition.$exists !== undefined && condition.$exists !== (value != null)) return false;
    if (value == null) {
      for (const [op, operand] of Object.entries(condition)) {
        if (operand === undefined || op === '$exists') continue;
        if (!absentPassesNegation || (op !== '$ne' && op !== '$nin')) return false;
      }
      continue;
    }

    if (condition.$eq !== undefined && value !== condition.$eq) return false;
    if (condition.$ne !== undefined && value === condition.$ne) return false;
    if (condition.$in !== undefined || condition.$nin !== undefined) {
      const values = Array.isArray(value) ? value : [value];
      const { $in, $nin } = condition;
      if ($in && !values.some((item) => $in.includes(item))) return false;
      if ($nin && values.some((item) => $nin.includes(item))) return false;
    }
    for (const op of ['$gt', '$gte', '$lt', '$lte'] as const) {
      const bound = condition[op];
      if (bound === undefined) continue;
      if (typeof value !== 'string' && !(typeof value === 'number' && typeof bound === 'number')) return false;
      const limit = typeof value === 'string' ? String(bound) : bound;
      if (op === '$gt' && !(value > limit)) return false;
      if (op === '$gte' && !(value >= limit)) return false;
      if (op === '$lt' && !(value < limit)) return false;
      if (op === '$lte' && !(value <= limit)) return false;
    }
    if (condition.$contains !== undefined) {
      if (Array.isArray(value)) {
        if (!value.includes(condition.$contains)) return false;
      } else if (typeof value !== 'string' || !value.includes(String(condition.$contains))) {
        return false;
      }
    }
    if (condition.$all !== undefined && (!Array.isArray(value) || !condition.$all.every((item) => value.includes(item)))) {
      return false;
    }
    if (condition.$textSearch !== undefined &&
        (typeof value !== 'string' || !value.toLowerCase().includes(condition.$textSearch.toLowerCase()))) {
      return false;
    }
  }
  return true;
}
