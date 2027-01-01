/** A supplied tool list must contain a string at every index, including in arrays built by a host. */
export function isToolIdList(value: unknown): value is readonly string[] {
  if (!Array.isArray(value)) return false;
  for (const entry of value) {
    if (typeof entry !== 'string') return false;
  }
  return true;
}
