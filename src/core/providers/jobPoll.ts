/** Waiting and retrying reads of vendor jobs. @internal */
import { timeLimitMs } from '../utils/timeLimit.js';
import { retryAfterMs } from './quotaErrors.js';

/** How long a poll waits for its answer to begin, and again for the body. */
const POLL_LIMIT_MS = 60_000;

/**
 * When to ask again after a 429, in milliseconds since the epoch: the longer of Retry-After and the poll interval
 * from now. Undefined for any other answer, and when the deadline comes first.
 */
export function retryTime(response: Response, pauseMs: number, deadline: number): number | undefined {
  if (response.status !== 429) return undefined;
  const now = Date.now();
  const time = now + Math.max(pauseMs, retryAfterMs(response.headers?.get('retry-after'), now, Infinity) ?? 0);
  return time < deadline ? time : undefined;
}

/** Waits until the given time, or rejects with the signal's reason when aborted. */
export function pauseUntil(time: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    signal?.throwIfAborted();
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, timeLimitMs(time - Date.now(), 1));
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
    const again = retryTime(response, options.pauseMs, options.deadline);
    if (again === undefined) return response;
    await pauseUntil(again, options.signal);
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

/**
 * Runs a request under a time limit, preserving the caller's abort reason. `run` calls `answered` when the answer has
 * begun, which starts the limit again for the body. It returns the error of a refused request: a refusal stays what it
 * is although its body could not be read in time.
 */
export async function withLimit<T>(
  limitMs: number,
  signal: AbortSignal | undefined,
  run: (signal: AbortSignal, answered: () => void) => Promise<T | Error>,
): Promise<T> {
  signal?.throwIfAborted();
  const limit = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const start = () => {
    clearTimeout(timer);
    timer = setTimeout(() => limit.abort(new RequestLimitError(limitMs)), timeLimitMs(limitMs, 1));
  };
  start();
  let answer: T | Error;
  try {
    answer = await run(signal ? AbortSignal.any([signal, limit.signal]) : limit.signal, start);
  } catch (error) {
    signal?.throwIfAborted();
    limit.signal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timer);
  }
  if (answer instanceof Error) {
    signal?.throwIfAborted();
    throw answer;
  }
  return answer;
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
  /** Wait one interval before the first poll. */
  pauseFirst?: boolean;
  /** No poll starts after this time, counted from the call. The first one is always made. */
  timeoutMs: number;
  signal?: AbortSignal;
}

/**
 * Returns the final state. A poll that gets no answer is made again until the deadline. One that left in time keeps its
 * own limit past the deadline, since the answer under way may be the result of a job that is paid for.
 */
export async function pollJob<T>(job: JobPoll<T>): Promise<T> {
  const deadline = Date.now() + job.timeoutMs;
  if (job.pauseFirst) await pauseUntil(Date.now() + job.pollIntervalMs, job.signal);
  for (;;) {
    let again: number | undefined;
    let throttled: Error | undefined;
    try {
      const state = await withLimit<T | undefined>(POLL_LIMIT_MS, job.signal, async (signal, answered) => {
        const response = await job.send(signal);
        answered();
        if (response.ok) return (await response.json()) as T;
        again = retryTime(response, job.pollIntervalMs, deadline);
        const refusal = job.refused(response.status, await response.text().catch(() => ''));
        if (again === undefined) return refusal;
        throttled = refusal;
        return undefined;
      });
      if (state !== undefined && job.ended(state)) return state;
    } catch (error) {
      if (!(error instanceof RequestLimitError)) throw error;
    }
    again ??= Date.now() + job.pollIntervalMs;
    if (again < deadline) await pauseUntil(again, job.signal);
    // Read the clock after the pause too: a timer can wake late.
    if (again >= deadline || Date.now() >= deadline) throw throttled ?? job.timedOut();
  }
}
