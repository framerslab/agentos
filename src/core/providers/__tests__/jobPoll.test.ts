/** The shared reads of a vendor's job, on a fake clock. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pollJob, pollOnSameKey, RequestLimitError, withLimit, type JobPoll } from '../jobPoll.js';

interface State { status: string }

/** Waits as a request does: it ends with the signal's reason when the request is aborted. */
function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
  });
}

/** An answer whose body arrives after `ms`, or fails when the request is aborted first. */
function slowBody(status: number, body: string, ms: number, signal: AbortSignal): Response {
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      wait(ms, signal).then(() => {
        controller.enqueue(new TextEncoder().encode(body));
        controller.close();
      }, (reason: unknown) => controller.error(reason));
    },
  }), { status });
}

const state = (status: string) => Response.json({ status });
const busy = (retryAfter?: string) =>
  new Response('busy', { status: 429, headers: retryAfter === undefined ? {} : { 'Retry-After': retryAfter } });
const never = async (signal: AbortSignal): Promise<Response> => { await wait(1e9, signal); return state('done'); };

/** Runs a job over one reply for each poll, and records when each poll left and how the job ended. */
function run(replies: Array<JobPoll<State>['send']>, options: Partial<JobPoll<State>> = {}) {
  const start = Date.now();
  const sent: number[] = [];
  const ended: { at?: number; state?: State; error?: string } = {};
  void pollJob<State>({
    send: (signal) => {
      const reply = replies[Math.min(sent.length, replies.length - 1)];
      sent.push(Date.now() - start);
      return reply(signal);
    },
    ended: ({ status }) => status === 'done',
    refused: (status, body) => new Error(`refused ${status}: ${body}`),
    timedOut: () => new Error('timed out'),
    pollIntervalMs: 1_000,
    timeoutMs: 10_000,
    ...options,
  }).then((last) => { ended.state = last; }, (error: Error) => { ended.error = error.message; })
    .finally(() => { ended.at = Date.now() - start; });
  return { sent, ended };
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); });
afterEach(() => { vi.useRealTimers(); });

describe('pollJob', () => {
  it('takes the final answer of a poll that left before the deadline', async () => {
    const { sent, ended } = run([
      async () => state('running'),
      async (signal) => { await wait(20_000, signal); return state('done'); },
    ]);
    await vi.advanceTimersByTimeAsync(21_000);
    expect(ended).toEqual({ state: { status: 'done' }, at: 21_000 });
    expect(sent).toEqual([0, 1_000]);
  });

  it('asks again when a poll gets no answer in 60 seconds', async () => {
    const { sent, ended } = run([never, async () => state('done')], { timeoutMs: 120_000 });
    await vi.advanceTimersByTimeAsync(61_000);
    expect(sent).toEqual([0, 61_000]);
    expect(ended.state).toEqual({ status: 'done' });
  });

  it('ends with the provider’s timeout when the last poll gets no answer', async () => {
    const { sent, ended } = run([never]);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(ended).toEqual({});
    await vi.advanceTimersByTimeAsync(1);
    expect(ended).toEqual({ error: 'timed out', at: 60_000 });
    expect(sent).toEqual([0]);
  });

  it('gives a body that has begun 60 seconds of its own', async () => {
    const { ended } = run([
      async (signal) => { await wait(50_000, signal); return slowBody(200, '{"status":"done"}', 50_000, signal); },
    ]);
    await vi.advanceTimersByTimeAsync(100_000);
    expect(ended).toEqual({ state: { status: 'done' }, at: 100_000 });
  });

  it('reports the latest refusal although its body never arrives', async () => {
    const { ended } = run([async () => busy(), async (signal) => slowBody(403, 'no', 1e9, signal)]);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(ended).toEqual({ error: 'refused 403: ', at: 61_000 });
  });

  it('counts Retry-After from the arrival of the answer', async () => {
    const { sent, ended } = run([
      async (signal) => {
        const slow = slowBody(429, 'busy', 3_000, signal);
        slow.headers.set('Retry-After', '8');
        return slow;
      },
      async () => state('done'),
    ]);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(sent).toEqual([0, 8_000]);
    expect(ended.state).toEqual({ status: 'done' });
  });

  it('reports the refusal at once when Retry-After passes the deadline', async () => {
    const { sent, ended } = run([async () => busy('7200')], { timeoutMs: 90 * 60_000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(ended).toEqual({ error: 'refused 429: busy', at: 0 });
    expect(sent).toEqual([0]);
  });

  it('reports the refusal when the wait after it ends past the deadline', async () => {
    const start = Date.now();
    const { sent, ended } = run([async () => busy()]);
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(start + 20_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ended.error).toBe('refused 429: busy');
    expect(sent).toEqual([0]);
  });

  it('makes the first poll after the first pause, whatever the limit, and starts no pause past it', async () => {
    const { sent, ended } = run([async () => state('running')], { pauseFirst: true, pollIntervalMs: 5_000, timeoutMs: 1_000 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sent).toEqual([5_000]);
    expect(ended).toEqual({ error: 'timed out', at: 5_000 });
  });

  it('ends a pause as soon as the caller stops', async () => {
    const caller = new AbortController();
    const { sent, ended } = run([async () => state('running')], { signal: caller.signal });
    await vi.advanceTimersByTimeAsync(20);
    caller.abort(new Error('stopped'));
    await vi.advanceTimersByTimeAsync(0);
    expect(ended).toEqual({ error: 'stopped', at: 20 });
    expect(sent).toEqual([0]);
  });
});

describe('pollOnSameKey', () => {
  it('hands back a refusal that can still be read when its wait ends past the deadline', async () => {
    const start = Date.now();
    const answer = pollOnSameKey(async () => busy(), { deadline: start + 10_000, pauseMs: 1_000 });
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(start + 20_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await (await answer).text()).toBe('busy');
  });
});

describe('withLimit', () => {
  it('ends a request that never answers with the limit it reached', async () => {
    const ended = withLimit(500, undefined, never).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(500);
    expect(await ended).toEqual(new RequestLimitError(500));
  });

  it('waits out a limit longer than a timer holds', async () => {
    const ended = withLimit(Infinity, undefined, async (signal) => { await wait(60_000, signal); return 'late'; });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await ended).toBe('late');
  });
});
