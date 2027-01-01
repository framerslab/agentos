/** `value` when it is an abort signal: an object that takes abort listeners. A request read from JSON holds none. @internal */
export function asAbortSignal(value: unknown): AbortSignal | undefined {
  return value && typeof value === 'object' && typeof (value as AbortSignal).addEventListener === 'function'
    ? (value as AbortSignal)
    : undefined;
}

/**
 * Settles as `work` does, or rejects with the signal's reason once the signal aborts, whichever comes first. A
 * rejection of `work` after the abort is handled here, so it never surfaces as unhandled.
 * @internal
 */
export function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    Promise.resolve(work).then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}
