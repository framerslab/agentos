/**
 * One gather over a fake session (fake timers): the end conditions of the keys (`numDigits`, `finishOnKey`, the
 * inter-digit time with and without `minDigits`), the first-input time that starts only once the prompt has played, a
 * key that cuts the prompt and counts, a spoken answer matched to a choice, keys said as words for a gather without
 * choices, the retry prompts and the `max-tries` exit, and a hangup or an abort that leaves no listener, timer or turn
 * capture behind.
 */
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runGather, type GatherIo, type GatherOptions } from '../runGather.js';

/** A session as a gather reads it: prompts that play for `promptMs` unless cut, keys, turns, speech starts and a hangup. */
function fakeSession(promptMs = 1000) {
  const events = new EventEmitter();
  const prompts: string[] = [];
  let endPrompt: (() => void) | undefined;
  let owner: ((turn: { transcript: string }) => void) | undefined;
  const release = vi.fn(() => {
    owner = undefined;
  });
  const io: GatherIo = {
    playPrompt: vi.fn((text: string) => {
      prompts.push(text);
      return new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, promptMs);
        endPrompt = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }),
    interruptOutput: vi.fn(() => endPrompt?.()),
    onKey(listener) {
      events.on('key', listener);
      return () => events.off('key', listener);
    },
    captureTurns: vi.fn((onTurn: (turn: { transcript: string }) => void) => {
      owner = onTurn;
      return { release };
    }),
    onSpeechStart(listener) {
      events.on('speech', listener);
      return () => events.off('speech', listener);
    },
    onSpeechEnd(listener) {
      events.on('speechEnd', listener);
      return () => events.off('speechEnd', listener);
    },
    onHangup(listener) {
      events.on('hangup', listener);
      return () => events.off('hangup', listener);
    },
  };
  return {
    io,
    prompts,
    release,
    press: (keys: string) => {
      for (const key of keys) events.emit('key', key);
    },
    say: (transcript: string) => owner?.({ transcript }),
    speechStart: () => events.emit('speech'),
    speechEnd: () => events.emit('speechEnd'),
    hangup: () => events.emit('hangup'),
    listeners: () => events.eventNames().reduce((sum, name) => sum + events.listenerCount(name), 0),
  };
}

const MENU: GatherOptions = {
  prompt: 'For sales, press 1. For support, press 2.',
  noInputPrompt: 'Sorry, I did not hear you.',
  invalidPrompt: 'Sorry, that is not an option.',
  choices: { sales: { digits: '1', keywords: ['sales'] }, support: { digits: '2', keywords: ['support', 'help'] } },
};

describe('runGather', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('ends on the fourth key with numDigits 4, and early on the finish key, leaving nothing behind', async () => {
    const pin = fakeSession();
    const four = runGather(pin.io, { prompt: 'Enter your PIN.', numDigits: 4 });
    await vi.advanceTimersByTimeAsync(1000);
    pin.press('4271');
    await expect(four).resolves.toEqual({ exit: 'digits', input: 'dtmf', digits: '4271', tries: 1 });
    expect(pin.release).toHaveBeenCalledOnce();
    expect(pin.listeners()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    const early = fakeSession();
    const finished = runGather(early.io, { prompt: 'Enter your PIN.', numDigits: 4 });
    await vi.advanceTimersByTimeAsync(1000);
    early.press('12#');
    await expect(finished).resolves.toEqual({ exit: 'digits', input: 'dtmf', digits: '12', tries: 1 });
  });

  it('takes the keys at the inter-digit time with minDigits met, and retries without', async () => {
    const met = fakeSession();
    const enough = runGather(met.io, { prompt: 'Enter the code.', minDigits: 2, interDigitTimeoutMs: 3000 });
    await vi.advanceTimersByTimeAsync(1000);
    met.press('12');
    await vi.advanceTimersByTimeAsync(3000);
    await expect(enough).resolves.toEqual({ exit: 'digits', input: 'dtmf', digits: '12', tries: 1 });

    const short = fakeSession();
    const retried = runGather(short.io, { prompt: 'Enter the code.', noInputPrompt: 'Enter the whole code.', minDigits: 3, interDigitTimeoutMs: 3000, maxTries: 2 });
    await vi.advanceTimersByTimeAsync(1000);
    short.press('12');
    await vi.advanceTimersByTimeAsync(3000);
    expect(short.prompts).toEqual(['Enter the code.', 'Enter the whole code.']);
    await vi.advanceTimersByTimeAsync(1000);
    short.press('123');
    await vi.advanceTimersByTimeAsync(3000);
    await expect(retried).resolves.toEqual({ exit: 'digits', input: 'dtmf', digits: '123', tries: 2 });
  });

  it('starts the first-input time once the prompt has played, and exits max-tries after three tries without input', async () => {
    const quiet = fakeSession(3000);
    let settled = false;
    const once = runGather(quiet.io, { prompt: 'Enter your PIN.', firstInputTimeoutMs: 5000, maxTries: 1 }).then((result) => {
      settled = true;
      return result;
    });
    // 3 s of prompt, then 5 s of first-input time.
    await vi.advanceTimersByTimeAsync(7999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(once).resolves.toEqual({ exit: 'no-input', input: 'none', tries: 1 });

    const silent = fakeSession();
    const thrice = runGather(silent.io, MENU);
    await vi.advanceTimersByTimeAsync(3 * 6000);
    await expect(thrice).resolves.toEqual({ exit: 'max-tries', input: 'none', tries: 3 });
    expect(silent.prompts).toEqual([MENU.prompt, MENU.noInputPrompt, MENU.noInputPrompt]);
    expect(silent.release).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cuts the prompt on a key that counts, routes keys and words to a choice, and retries an answer that matches nothing', async () => {
    const keyed = fakeSession(5000);
    const pressed = runGather(keyed.io, { ...MENU, numDigits: 1 });
    await vi.advanceTimersByTimeAsync(500);
    keyed.press('2');
    await expect(pressed).resolves.toEqual({ exit: 'choice:support', input: 'dtmf', digits: '2', choiceId: 'support', matchedBy: 'digits', tries: 1 });
    expect(keyed.io.interruptOutput).toHaveBeenCalledOnce();

    const spoken = fakeSession();
    const said = runGather(spoken.io, MENU);
    await vi.advanceTimersByTimeAsync(1000);
    spoken.say('I need help with my bill');
    await expect(said).resolves.toEqual({ exit: 'choice:support', input: 'speech', transcript: 'I need help with my bill', choiceId: 'support', matchedBy: 'keywords', tries: 1 });

    const wrong = fakeSession();
    const nines = runGather(wrong.io, { ...MENU, numDigits: 1 });
    for (let attempt = 0; attempt < 3; attempt++) {
      await vi.advanceTimersByTimeAsync(1000);
      wrong.press('9');
    }
    await expect(nines).resolves.toEqual({ exit: 'max-tries', input: 'none', tries: 3 });
    expect(wrong.prompts).toEqual([MENU.prompt, MENU.invalidPrompt, MENU.invalidPrompt]);
  });

  it('takes keys said as words in a gather without choices, and drops a key a prompt it may not be cut by is playing', async () => {
    const words = fakeSession();
    const pin = runGather(words.io, { prompt: 'Say or enter your PIN.', numDigits: 4 });
    await vi.advanceTimersByTimeAsync(1000);
    words.say('four two seven one');
    await expect(pin).resolves.toEqual({ exit: 'digits', input: 'speech', digits: '4271', transcript: 'four two seven one', tries: 1 });

    const held = fakeSession(2000);
    const uncut = runGather(held.io, { ...MENU, numDigits: 1, bargeIn: 'none' });
    await vi.advanceTimersByTimeAsync(500);
    held.press('1');
    expect(held.io.interruptOutput).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1500);
    held.press('2');
    await expect(uncut).resolves.toMatchObject({ exit: 'choice:support', digits: '2' });
  });

  it('holds keys said as words to the key rules, and cuts a prompt still playing when the try ends', async () => {
    const strict = fakeSession();
    const words = runGather(strict.io, { prompt: 'Say your choice.', validDigits: '123', maxTries: 2 });
    await vi.advanceTimersByTimeAsync(1000);
    // "four" is no key this gather accepts: the try matches nothing.
    strict.say('four');
    await vi.advanceTimersByTimeAsync(1000);
    strict.say('one two pound');
    await expect(words).resolves.toEqual({ exit: 'digits', input: 'speech', digits: '12', transcript: 'one two pound', tries: 2 });

    // An answer that comes while the prompt still plays ends the try, and the prompt is cut before the gather ends.
    const early = fakeSession(5000);
    const said = runGather(early.io, MENU);
    await vi.advanceTimersByTimeAsync(500);
    early.say('sales');
    await expect(said).resolves.toMatchObject({ exit: 'choice:sales', input: 'speech' });
    expect(early.io.interruptOutput).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('holds the first-input time while the caller speaks, and runs it again from the end of the speech', async () => {
    const long = fakeSession();
    let settled = false;
    const said = runGather(long.io, MENU).then((result) => {
      settled = true;
      return result;
    });
    await vi.advanceTimersByTimeAsync(1000);
    // The caller starts 2 s into the first-input time and speaks for 6 s, past its 5 s.
    await vi.advanceTimersByTimeAsync(2000);
    long.speechStart();
    await vi.advanceTimersByTimeAsync(6000);
    expect(settled).toBe(false);
    long.speechEnd();
    await vi.advanceTimersByTimeAsync(2000);
    expect(settled).toBe(false);
    long.say('I would like support please');
    await expect(said).resolves.toMatchObject({ exit: 'choice:support', input: 'speech', tries: 1 });
    expect(long.prompts).toEqual([MENU.prompt]);
  });

  it('listens to the speech edges as a pair: a speech start with no end does not hold the try', async () => {
    const f = fakeSession();
    const io: GatherIo = { ...f.io, onSpeechEnd: undefined };
    let outcome: unknown;
    void runGather(io, { prompt: 'Say or enter your account number.', maxTries: 1, firstInputTimeoutMs: 2000 }).then((result) => {
      outcome = result;
    });
    await vi.advanceTimersByTimeAsync(1000);
    f.speechStart();
    await vi.advanceTimersByTimeAsync(2000);
    expect(outcome).toEqual({ exit: 'no-input', input: 'none', tries: 1 });
    expect(f.listeners()).toBe(0);
  });

  it('drops a turn said over a prompt speech may not cut, and takes the answer said once it has played', async () => {
    const f = fakeSession();
    const result = runGather(f.io, { ...MENU, bargeIn: 'dtmf' });
    await vi.advanceTimersByTimeAsync(500);
    f.say('support');
    await vi.advanceTimersByTimeAsync(0);
    expect(f.io.interruptOutput).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    f.say('sales');
    await expect(result).resolves.toMatchObject({ exit: 'choice:sales', input: 'speech', choiceId: 'sales', tries: 1 });
    expect(f.io.interruptOutput).not.toHaveBeenCalled();
  });

  it('drops a turn whose speech began over a prompt speech may not cut, though it completes after the prompt, and takes speech begun after it', async () => {
    const f = fakeSession();
    const result = runGather(f.io, { ...MENU, bargeIn: 'dtmf' });
    await vi.advanceTimersByTimeAsync(300);
    f.speechStart();
    await vi.advanceTimersByTimeAsync(400);
    f.speechEnd();
    // The prompt ends; recognition completes the turn said over it only afterwards.
    await vi.advanceTimersByTimeAsync(400);
    f.say('support');
    await vi.advanceTimersByTimeAsync(0);
    // Speech begun once the prompt has played is the answer.
    f.speechStart();
    f.speechEnd();
    f.say('sales');
    await expect(result).resolves.toMatchObject({ exit: 'choice:sales', input: 'speech', choiceId: 'sales', tries: 1 });
    expect(f.io.interruptOutput).not.toHaveBeenCalled();
  });

  it('ends hangup when the call ends while a key cuts the prompt, though the key matched a choice', async () => {
    const f = fakeSession();
    let finishCut!: () => void;
    const io: GatherIo = { ...f.io, interruptOutput: vi.fn(() => new Promise<void>((resolve) => { finishCut = resolve; })) };
    const result = runGather(io, { ...MENU, numDigits: 1 });
    await vi.advanceTimersByTimeAsync(500);
    f.press('2');
    await vi.advanceTimersByTimeAsync(0);
    expect(io.interruptOutput).toHaveBeenCalledOnce();
    f.hangup();
    finishCut();
    await expect(result).resolves.toEqual({ exit: 'hangup', input: 'none', tries: 1 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.listeners()).toBe(0);
  });

  it('ends hangup on a hangup and interrupted on an abort, with no listener, timer or capture left', async () => {
    const call = fakeSession();
    const hungUp = runGather(call.io, MENU);
    await vi.advanceTimersByTimeAsync(1500);
    call.press('1');
    call.hangup();
    await expect(hungUp).resolves.toEqual({ exit: 'hangup', input: 'none', tries: 1 });
    expect(call.listeners()).toBe(0);
    expect(call.release).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);

    // An abort while the prompt plays starts the cut of the prompt as the gather ends.
    const stopped = fakeSession(5000);
    const controller = new AbortController();
    const aborted = runGather(stopped.io, { ...MENU, signal: controller.signal });
    await vi.advanceTimersByTimeAsync(500);
    controller.abort();
    await expect(aborted).resolves.toEqual({ exit: 'interrupted', input: 'none', tries: 1 });
    expect(stopped.io.interruptOutput).toHaveBeenCalledOnce();
    expect(stopped.listeners()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    await expect(runGather(fakeSession().io, { maxTries: 0 })).rejects.toThrow(RangeError);
  });

  it('ends hangup before it takes the turns of a call that has already ended', async () => {
    const gone = fakeSession();
    const io: GatherIo = {
      ...gone.io,
      ended: () => true,
      // A closed session refuses a capture.
      captureTurns: vi.fn(() => {
        throw new Error('Voice session is not started');
      }),
    };
    await expect(runGather(io, MENU)).resolves.toEqual({ exit: 'hangup', input: 'none', tries: 0 });
    expect(io.captureTurns).not.toHaveBeenCalled();
    expect(gone.io.playPrompt).not.toHaveBeenCalled();
    expect(gone.listeners()).toBe(0);
  });

  it('holds the first-input time of a retry that starts while the caller is still speaking', async () => {
    const f = fakeSession();
    const result = runGather(f.io, MENU);
    await vi.advanceTimersByTimeAsync(1000);
    // The caller starts to speak, and a key that is no option ends the first try while the speech goes on.
    f.speechStart();
    f.press('9#');
    await vi.advanceTimersByTimeAsync(1000 + 8000);
    expect(f.prompts).toEqual([MENU.prompt, MENU.invalidPrompt]);

    // Once the speech ends, its turn answers the retry.
    f.speechEnd();
    f.say('support');
    await expect(result).resolves.toMatchObject({ exit: 'choice:support', input: 'speech', tries: 2 });
  });

  it('lets a spoken answer that is being matched claim the try, so a key pressed meanwhile does not count', async () => {
    const f = fakeSession();
    let answer!: (choice: string | null) => void;
    const classifier = { classify: vi.fn(() => new Promise<string | null>((resolve) => { answer = resolve; })) };
    const result = runGather(f.io, { ...MENU, classifier, classifierTimeoutMs: 10_000 });
    await vi.advanceTimersByTimeAsync(1000);
    f.say('I would like to buy something');
    await vi.advanceTimersByTimeAsync(0);
    expect(classifier.classify).toHaveBeenCalledOnce();
    f.press('2#');
    answer('sales');
    await expect(result).resolves.toEqual({
      exit: 'choice:sales', input: 'speech', transcript: 'I would like to buy something', choiceId: 'sales', matchedBy: 'classifier', tries: 1,
    });
  });

  it('applies the key rules to a menu choice said as keys: the finish key ends them and a key outside validDigits is no choice', async () => {
    const billing = fakeSession();
    const twelve = runGather(billing.io, { prompt: 'For billing, press 1 2.', choices: { billing: { digits: '12' } } });
    await vi.advanceTimersByTimeAsync(1000);
    billing.say('one two pound');
    await expect(twelve).resolves.toEqual({ exit: 'choice:billing', input: 'speech', transcript: 'one two pound', choiceId: 'billing', matchedBy: 'number-words', tries: 1 });

    const narrow = fakeSession();
    const refused = runGather(narrow.io, { ...MENU, validDigits: '2', maxTries: 1 });
    await vi.advanceTimersByTimeAsync(1000);
    narrow.say('one');
    await expect(refused).resolves.toMatchObject({ exit: 'no-match', tries: 1 });
  });

  it('waits for a prompt it could not cut to play out before it ends', async () => {
    const f = fakeSession();
    const io: GatherIo = { ...f.io, interruptOutput: vi.fn(async () => { throw new Error('cut refused'); }) };
    let settled = false;
    const result = runGather(io, MENU).finally(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(200);
    f.press('1#');
    await vi.advanceTimersByTimeAsync(300);
    expect(io.interruptOutput).toHaveBeenCalledOnce();
    expect(settled).toBe(false);
    // The prompt plays out at 1000 ms: the answer goes on then.
    await vi.advanceTimersByTimeAsync(500);
    await expect(result).resolves.toMatchObject({ exit: 'choice:sales', input: 'dtmf', tries: 1 });
  });

  it('waits for the playout of a prompt whose start delivered a key it then could not cut', async () => {
    const f = fakeSession();
    const io: GatherIo = {
      ...f.io,
      // The key arrives as the prompt starts, before playPrompt() returns.
      playPrompt: vi.fn((text: string, options: { allowSpeech: boolean }) => {
        const played = f.io.playPrompt(text, options);
        f.press('1');
        return played;
      }),
      interruptOutput: vi.fn(async () => { throw new Error('cut refused'); }),
    };
    let settled = false;
    const result = runGather(io, MENU).finally(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(200);
    f.press('#');
    await vi.advanceTimersByTimeAsync(300);
    expect(io.interruptOutput).toHaveBeenCalledOnce();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(500);
    await expect(result).resolves.toMatchObject({ exit: 'choice:sales', input: 'dtmf', tries: 1 });
  });

  it('applies minDigits and numDigits to a menu choice said as keys', async () => {
    const short = fakeSession();
    const tooFew = runGather(short.io, { prompt: 'Enter the code.', choices: { billing: { digits: '12' } }, minDigits: 3, maxTries: 1 });
    await vi.advanceTimersByTimeAsync(1000);
    short.say('one two');
    await expect(tooFew).resolves.toMatchObject({ exit: 'no-match', tries: 1 });

    const long = fakeSession();
    const tooMany = runGather(long.io, { prompt: 'Enter the code.', choices: { billing: { digits: '12' } }, numDigits: 1, maxTries: 1 });
    await vi.advanceTimersByTimeAsync(1000);
    long.say('one two');
    await expect(tooMany).resolves.toMatchObject({ exit: 'no-match', tries: 1 });
  });

  it('ends hangup on a hangup while a cut that never settles is awaited, leaving no listener or capture', async () => {
    const f = fakeSession(5000);
    const io: GatherIo = { ...f.io, interruptOutput: vi.fn(() => new Promise<void>(() => {})) };
    const result = runGather(io, MENU);
    await vi.advanceTimersByTimeAsync(200);
    f.press('1#');
    await vi.advanceTimersByTimeAsync(100);
    f.hangup();
    await expect(result).resolves.toEqual({ exit: 'hangup', input: 'none', tries: 1 });
    expect(f.listeners()).toBe(0);
    expect(f.release).toHaveBeenCalledOnce();
  });
});
