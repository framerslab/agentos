/**
 * Built-in music providers that require an explicit provider choice.
 * @internal
 */
const namedOnly = new Set<string>(['suno', 'udio']);

/** Whether automatic selection may choose this provider. */
export function mayRunUnnamed(providerId: string): boolean {
  return !namedOnly.has(providerId.toLowerCase());
}

/** Allow automatic selection once a host replaces the built-in factory. */
export function allowUnnamed(providerId: string): void {
  namedOnly.delete(providerId.toLowerCase());
}
