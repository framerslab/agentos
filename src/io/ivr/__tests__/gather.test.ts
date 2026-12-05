/**
 * @fileoverview The keys of one gather attempt under fake timers: each end condition, the timers, and the first-input
 * timer that waits for the prompt.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createDigitGather } from '../gather.js';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

/** Whether the outcome has settled, without waiting for it. */
async function settled<T>(promise: Promise<T>): Promise<boolean> {
  let done = false;
  void promise.then(() => { done = true; });
  await Promise.resolve();
  return done;
}

describe('createDigitGather', () => {
  it('ends on the fourth key with numDigits 4', async () => {
    const gather = createDigitGather({ numDigits: 4 });
    gather.start();
    for (const key of '1234') gather.press(key);
    gather.press('5');
    expect(await gather.outcome).toEqual({ reason: 'complete', digits: '1234' });
  });

  it('ends early on finishOnKey, which it does not keep, and can turn it off', async () => {
    const gather = createDigitGather({ numDigits: 6 });
    for (const key of '42#') gather.press(key);
    expect(await gather.outcome).toEqual({ reason: 'finish-key', digits: '42' });

    const noFinish = createDigitGather({ numDigits: 3, finishOnKey: '' });
    for (const key of '4#2') noFinish.press(key);
    expect(await noFinish.outcome).toEqual({ reason: 'complete', digits: '4#2' });
  });

  it('ends on the inter-digit timeout with minDigits met, and as no-input without', async () => {
    const met = createDigitGather({ minDigits: 2, interDigitTimeoutMs: 3000 });
    met.press('1');
    await vi.advanceTimersByTimeAsync(2999);
    met.press('2');
    await vi.advanceTimersByTimeAsync(2999);
    expect(await settled(met.outcome)).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await met.outcome).toEqual({ reason: 'timeout', digits: '12' });

    const short = createDigitGather({ minDigits: 2, interDigitTimeoutMs: 3000 });
    short.press('1');
    await vi.advanceTimersByTimeAsync(3000);
    expect(await short.outcome).toEqual({ reason: 'no-input', digits: '1' });
  });

  it('does not start the first-input timer until start, and starts none after a key pressed during the prompt', async () => {
    const gather = createDigitGather({ firstInputTimeoutMs: 1000, interDigitTimeoutMs: 4000 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await settled(gather.outcome)).toBe(false);
    gather.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await gather.outcome).toEqual({ reason: 'no-input', digits: '' });

    const early = createDigitGather({ firstInputTimeoutMs: 1000, interDigitTimeoutMs: 4000 });
    early.press('7');
    expect(early.started).toBe(true);
    early.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await settled(early.outcome)).toBe(false);
    await vi.advanceTimersByTimeAsync(3000);
    expect(await early.outcome).toEqual({ reason: 'timeout', digits: '7' });
  });

  it('ends as invalid on a key outside validDigits, and as cancelled on cancel', async () => {
    const gather = createDigitGather({ validDigits: '123' });
    gather.press('1');
    gather.press('9');
    expect(await gather.outcome).toEqual({ reason: 'invalid', digits: '1' });

    const cancelled = createDigitGather();
    cancelled.start();
    cancelled.press('5');
    cancelled.cancel();
    cancelled.press('6');
    expect(await cancelled.outcome).toEqual({ reason: 'cancelled', digits: '5' });
  });

  it('ends on finishOnKey even when validDigits leaves it out', async () => {
    const gather = createDigitGather({ validDigits: '123' });
    gather.press('1');
    gather.press('#');
    expect(await gather.outcome).toEqual({ reason: 'finish-key', digits: '1' });
  });

  it('refuses options it cannot honour', () => {
    expect(() => createDigitGather({ numDigits: 0 })).toThrow(RangeError);
    expect(() => createDigitGather({ interDigitTimeoutMs: -1 })).toThrow(RangeError);
    // A Node timer cannot wait longer than 2147483647 ms; a longer delay fires after 1 ms.
    expect(() => createDigitGather({ firstInputTimeoutMs: 2147483648 })).toThrow(RangeError);
    expect(() => createDigitGather({ interDigitTimeoutMs: 2147483648 })).toThrow(RangeError);
    expect(() => createDigitGather({ firstInputTimeoutMs: 2147483647, interDigitTimeoutMs: 2147483647 })).not.toThrow();
    expect(() => createDigitGather({ finishOnKey: '##' })).toThrow(RangeError);
    expect(() => createDigitGather({ minDigits: 0 })).toThrow(RangeError);
    expect(() => createDigitGather({ minDigits: 1.5 })).toThrow(RangeError);
    expect(() => createDigitGather({ numDigits: 2, minDigits: 3 })).toThrow(RangeError);
  });
});
