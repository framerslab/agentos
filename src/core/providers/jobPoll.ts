/** Waiting and retrying reads of vendor jobs. @internal */
import { retryAfterMs } from './quotaErrors.js';

/** Wait for the longer of Retry-After and the poll interval if a 429 can be retried before the deadline. */
export function throttleWait(response: Response, pauseMs: number, deadline: number): number | undefined {
  if (response.status !== 429) return undefined;
  const wait = Math.max(pauseMs, retryAfterMs(response.headers?.get('retry-after')) ?? 0);
  return Date.now() + wait < deadline ? wait : undefined;
}

/** Waits for the interval or rejects with the signal's reason when aborted. */
export function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    signal?.throwIfAborted();
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, ms);
    function abort() {
      clearTimeout(timer);
      reject(signal?.reason);
    }
    signal?.addEventListener('abort', abort, { once: true });
  });
}

/** Retries a throttled poll or result read with the same key until the deadline. */
export async function pollOnSameKey(
  send: () => Promise<Response>,
  options: { deadline: number; pauseMs: number; signal?: AbortSignal },
): Promise<Response> {
  for (;;) {
    const response = await send();
    const wait = throttleWait(response, options.pauseMs, options.deadline);
    if (wait === undefined) return response;
    await pause(wait, options.signal);
    // A timer can wake late. Keep the refusal readable until we know we can retry.
    if (Date.now() >= options.deadline) return response;
    await response.body?.cancel().catch(() => undefined);
  }
}
