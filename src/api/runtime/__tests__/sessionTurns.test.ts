import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { asRequest, onBehalfOf, requestHere, SessionTurn, SessionTurns } from '../sessionTurns.js';

/** The turn of a request that is let in. */
async function entered(entry: Promise<SessionTurn | 'busy' | 'in_flight'>): Promise<SessionTurn> {
  const turn = await entry;
  if (!(turn instanceof SessionTurn)) throw new Error(`The request was refused: ${turn}.`);
  return turn;
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
afterEach(() => { vi.useRealTimers(); });

describe('the turns of a session', () => {
  it('wait 10 seconds for a caller that went away before the end of a guarded reply', async () => {
    const turns = new SessionTurns();
    const first = await entered(turns.enter('session'));
    first.follow(Promise.resolve(), true);
    first.handOver(false);
    let answer: unknown;
    void turns.enter('session').then((turn) => { answer = turn; });
    await vi.advanceTimersByTimeAsync(9_990);
    expect(answer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(20);
    expect(answer).toBeInstanceOf(SessionTurn);
  });

  it('wait as long as the caller does for a chunk that is still judged', async () => {
    const turns = new SessionTurns();
    const first = await entered(turns.enter('session'));
    let judge!: () => void;
    const judged = new Promise<void>((resolve) => { judge = resolve; });
    async function* guarded(): AsyncGenerator<string> { await judged; yield 'Guarded.'; }
    const reading = first.read(guarded()).next();
    first.follow(Promise.resolve(), true);
    let answer: unknown;
    void turns.enter('session').then((turn) => { answer = turn; });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(answer).toBeUndefined();
    judge();
    expect((await reading).value).toBe('Guarded.');
    await vi.advanceTimersByTimeAsync(9_990);
    expect(answer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(20);
    expect(answer).toBeInstanceOf(SessionTurn);
  });

  it('wait 10 seconds for a caller whose reply ended in an error it never read past', async () => {
    const turns = new SessionTurns();
    const first = await entered(turns.enter('session'));
    async function* failing(): AsyncGenerator<string> { throw new Error('The guard failed.'); }
    first.follow(Promise.resolve(), true);
    await vi.advanceTimersByTimeAsync(0);
    await expect(first.read(failing()).next()).rejects.toThrow('The guard failed.');
    let answer: unknown;
    void turns.enter('session').then((turn) => { answer = turn; });
    await vi.advanceTimersByTimeAsync(10_010);
    expect(answer).toBeInstanceOf(SessionTurn);
  });

  it('refuse at once a request that would wait for its own turn through another session', async () => {
    const turns = new SessionTurns();
    const one = await entered(turns.enter('one'));
    const other = await entered(turns.enter('other'));
    const asked = one.drive(() => turns.enter('other'));
    expect(await other.drive(() => turns.enter('one'))).toBe('busy');
    other.close();
    expect(await asked).toBeInstanceOf(SessionTurn);
  });

  it('let a request in once the wait that would have held its own turn was given up', async () => {
    const turns = new SessionTurns();
    const one = await entered(turns.enter('one'));
    const other = await entered(turns.enter('other'));
    const caller = new AbortController();
    const asked = one.drive(() => turns.enter('other', caller.signal));
    caller.abort();
    const answer = other.drive(() => turns.enter('one'));
    one.close();
    expect(await asked).toBe('busy');
    expect(await answer).toBeInstanceOf(SessionTurn);
  });

  it('know the request they answer, and a request that a function of its host makes as another one', async () => {
    const turns = new SessionTurns();
    const request = {};
    const own = await asRequest(request, () => entered(turns.enter('one')));
    expect(own.drive(requestHere)).toBe(request);
    expect(onBehalfOf(request, requestHere)).toBe(request);
    for (const made of [
      onBehalfOf(request, () => entered(turns.enter('two'))),
      own.drive(() => entered(turns.enter('three'))),
    ]) expect((await made).drive(requestHere)).toBeUndefined();
  });

  it('start again after a shutdown, which refuses the line, and the end of an old turn leaves them alone', async () => {
    const turns = new SessionTurns();
    const old = await entered(turns.enter('session'));
    const line = turns.enter('session');
    turns.reset();
    expect(await line).toBe('busy');

    const next = await entered(turns.enter('session'));
    old.close();
    let behind: unknown;
    void turns.enter('session').then((turn) => { behind = turn; });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(behind).toBeUndefined();
    next.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(behind).toBeInstanceOf(SessionTurn);
  });

  it('answer a repeated operation at once while it runs or waits, and let it in line once its work has ended', async () => {
    const turns = new SessionTurns();
    let finish!: () => void;
    const work = new Promise<void>((resolve) => { finish = resolve; });
    const first = await entered(turns.enter('session', undefined, 'op-1'));
    first.follow(work, true);
    const second = turns.enter('session', undefined, 'op-2');
    expect(await turns.enter('session', undefined, 'op-1')).toBe('in_flight');
    expect(await turns.enter('session', undefined, 'op-2')).toBe('in_flight');

    finish();
    await vi.advanceTimersByTimeAsync(0);
    const repeat = turns.enter('session', undefined, 'op-1');
    first.handOver(true);
    (await entered(second)).close();
    expect(await repeat).toBeInstanceOf(SessionTurn);
  });
});
