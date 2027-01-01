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

/** A request reached the limit set by {@link withLimit}. */
export class RequestLimitError extends Error {
  constructor(readonly limitMs: number) {
    super(`No answer within ${limitMs} ms.`);
    this.name = 'RequestLimitError';
  }
}

/** Runs a request and its body read under a time limit, preserving the caller's abort reason. */
export async function withLimit<T>(
  limitMs: number,
  signal: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  // Timers take whole milliseconds up to a signed 32-bit integer. Hosts can pass fractions or Infinity.
  const limit = AbortSignal.timeout(Math.min(Math.max(Math.ceil(limitMs), 1), 2_147_483_647));
  signal?.throwIfAborted();
  try {
    return await run(signal ? AbortSignal.any([signal, limit]) : limit);
  } catch (error) {
    signal?.throwIfAborted();
    if (limit.aborted) throw new RequestLimitError(limitMs);
    throw error;
  }
}

/** A vendor job to poll until it ends. */
export interface JobPoll<T> {
  /** Reads the job's state with its original key. */
  send: (signal: AbortSignal) => Promise<Response>;
  /** Whether the state is final, including a failed job. */
  ended: (state: T) => boolean;
  /** The provider's error for a refused read. */
  refused: (status: number, body: string) => Error;
  /** The provider's error when the job is still running at the deadline. */
  timedOut: () => Error;
  pollIntervalMs: number;
  /** Time allowed from the first poll. */
  timeoutMs: number;
  signal?: AbortSignal;
}

/** Returns the final state. A poll that gets no answer in 60 seconds can be retried until the deadline. */
export async function pollJob<T>(job: JobPoll<T>): Promise<T> {
  const deadline = Date.now() + job.timeoutMs;
  // If the wait ends late, report the last refusal with its original text.
  let throttledBy: Error | undefined;
  while (Date.now() < deadline) {
    let wait = job.pollIntervalMs;
    try {
      const state = await withLimit(Math.min(60_000, deadline - Date.now()), job.signal, async (signal) => {
        const response = await job.send(signal);
        const throttled = throttleWait(response, job.pollIntervalMs, deadline);
        if (throttled !== undefined) {
          wait = throttled;
          throttledBy = job.refused(429, await response.text().catch(() => ''));
          return undefined;
        }
        if (!response.ok) throw job.refused(response.status, await response.text().catch(() => ''));
        throttledBy = undefined;
        return (await response.json()) as T;
      });
      if (state !== undefined && job.ended(state)) return state;
    } catch (error) {
      if (!(error instanceof RequestLimitError)) throw error;
      if (Date.now() >= deadline) break;
    }
    await pause(wait, job.signal);
  }
  throw throttledBy ?? job.timedOut();
}
