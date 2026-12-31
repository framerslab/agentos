export type ToolMode = 'auto' | 'native' | 'prompt';

/** Decide whether the prompt-based shim handles tools for this call. */
export function resolveShimActive(mode: ToolMode | undefined, nativeToolSupport: boolean): boolean {
  const m = mode ?? 'auto';
  if (m === 'prompt') return true;
  if (m === 'native') return false;
  return !nativeToolSupport; // 'auto'
}
