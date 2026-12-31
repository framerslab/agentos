import { describe, expect, it } from 'vitest';

import { CostCapExceededError } from '../../../src/safety/runtime/CostGuard.js';
import { costOfUsageUSD, maxCallMicro, settledCallMicro, type UsageForCost } from '../../../src/safety/runtime/index.js';
import {
  InMemorySpendDayStore,
  minutesMicro,
  releaseExpiredSpend,
  releaseSpend,
  reserveSpend,
  settledTokensMicro,
  toMicro,
  tokensMicro,
  utcDay,
} from '../../../src/safety/runtime/SpendReservations.js';
import {
  OPENAI_MODEL_PRICING,
  OPENAI_TRANSCRIPTION_PRICING,
  openAIModelPricing,
  openAITranscriptionPricing,
} from '../../../src/core/llm/providers/implementations/openaiPricing.js';

const AT = new Date('2026-10-12T10:00:00Z');
const LATER = new Date('2026-10-12T11:00:00Z');
const LIMIT = 60_000_000;
/** gpt-6-luna's row, per 1K: $0.10 input, $0.50 output and $0.01 cached input per MTok (https://developers.openai.com/api/docs/pricing, read 2026-11-04). */
const LUNA = { input: 0.0001, output: 0.0005, cachedInput: 0.00001 };

describe('the arithmetic', () => {
  it('prices seconds by the minute, a part rounded up to the micro-dollar', () => {
    expect(minutesMicro(3600, 3000)).toBe(180_000);
    expect(minutesMicro(1, 17_000)).toBe(284);
    expect(minutesMicro(3600, 17_000)).toBe(1_020_000);
    expect(toMicro(0.017)).toBe(17_000);
  });

  it('refuses a price per minute that is not whole micro-dollars, as a price in US dollars passed in its place is', () => {
    // 0.003 US dollars a minute read as micro-dollars would price an hour at one micro-dollar instead of 180,000.
    expect(() => minutesMicro(3600, 0.003)).toThrow(RangeError);
    expect(() => minutesMicro(3600, Number.NaN)).toThrow(RangeError);
    expect(minutesMicro(3600, toMicro(0.003))).toBe(180_000);
  });

  it('prices tokens at a row with each part rounded up, and settles never above the reservation', () => {
    expect(tokensMicro(1000, 160, LUNA)).toBe(180);
    expect(settledTokensMicro(1000, 160, 150, LUNA)).toBe(150);
    expect(settledTokensMicro(10, 10, 150, LUNA)).toBe(tokensMicro(10, 10, LUNA));
    expect(settledTokensMicro(undefined, 10, 150, LUNA)).toBe(150);
    expect(settledTokensMicro(1.5, 10, 150, LUNA)).toBe(150);
  });

  it("knows OpenAI's transcription prices by the minute, and none for a model without a row", () => {
    expect(openAITranscriptionPricing('gpt-4o-mini-transcribe')).toBe(0.003);
    expect(openAITranscriptionPricing('gpt-realtime-whisper')).toBe(0.017);
    expect(openAITranscriptionPricing('no-such-model')).toBeUndefined();
    expect(openAIModelPricing('gpt-6-luna')).toEqual(LUNA);
  });

  it('keeps every price row as it is listed: a caller can change neither a row nor a table', () => {
    // The provider, every budget and every caller read the same rows. Reflect.set answers false for a frozen object,
    // where an assignment would throw in strict code.
    expect(Reflect.set(OPENAI_MODEL_PRICING['gpt-6-luna'], 'input', 0)).toBe(false);
    expect(Reflect.set(OPENAI_MODEL_PRICING, 'gpt-6-luna', { input: 0, output: 0 })).toBe(false);
    expect(Reflect.set(OPENAI_MODEL_PRICING, 'my-model', { input: 0, output: 0 })).toBe(false);
    expect(Reflect.set(OPENAI_TRANSCRIPTION_PRICING, 'gpt-4o-mini-transcribe', 0)).toBe(false);
    expect(openAIModelPricing('gpt-6-luna')).toEqual(LUNA);
    expect(openAIModelPricing('my-model')).toBeUndefined();
    expect(openAITranscriptionPricing('gpt-4o-mini-transcribe')).toBe(0.003);
  });

  it('has no price for a model named after a member every object inherits', () => {
    for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'constructor-2026-01-01']) {
      expect(openAITranscriptionPricing(name)).toBeUndefined();
      expect(openAIModelPricing(name)).toBeUndefined();
    }
  });
});

describe('the price of a reserved call', () => {
  const astra = 'gpt-6.3-astra';
  const haiku = 'claude-haiku-5-5';
  const plain = { promptTokens: 100_000, completionTokens: 2_000 };
  const prices: [string, string, string, UsageForCost, number][] = [
    ['openai', astra, 'plain input', plain, 880_000],
    ['openai', astra, 'a cache read', { ...plain, cacheReadInputTokens: 100_000 }, 120_000],
    ['openai', astra, 'a cache write', { ...plain, cacheCreationInputTokens: 100_000 }, 1_080_000],
    ['openai', astra, 'a long prompt', { ...plain, promptTokens: 300_000 }, 4_920_000],
    ['anthropic', haiku, 'plain input', { promptTokens: 1_001, completionTokens: 1_000 }, 601],
    ['anthropic', haiku, 'a long cached prompt', { promptTokens: 0, completionTokens: 1_000, cacheReadInputTokens: 100_001 }, 7_501],
    ['anthropic', haiku, 'both cache lifetimes', { promptTokens: 0, completionTokens: 1_000, cacheCreationTokens: 2_001, cacheCreationExtendedTokens: 1_000 }, 826],
    ['anthropic', haiku, 'a long prompt', { promptTokens: 300_001, completionTokens: 1_000 }, 152_501],
  ];

  it.each(prices)('settles %s calls to %s with %s at the budget price rounded up', (provider, model, _kind, usage, expected) => {
    const settled = settledCallMicro(provider, model, usage, LIMIT);
    expect(settled).toBe(Math.ceil(costOfUsageUSD(provider, model, usage)! * 1_000_000));
    expect(settled).toBe(expected);
  });

  it('keeps the whole reservation when the model has no price or the usage is incomplete', () => {
    expect(settledCallMicro('openai', 'no-such-model', plain, LIMIT)).toBe(LIMIT);
    for (const usage of [
      undefined,
      { promptTokens: 1 },
      { completionTokens: 1 },
      { ...plain, promptTokens: 1.5 },
      { ...plain, completionTokens: -1 },
      { ...plain, completionTokensEstimated: true },
      { ...plain, costUSD: 0.25, completionTokensEstimated: true },
      { costUSD: 0.25, completionTokensEstimated: true },
      { costUSD: Number.NaN },
      { costUSD: -1 },
    ]) {
      expect(settledCallMicro('openai', astra, usage, LIMIT)).toBe(LIMIT);
    }
  });

  it('uses a reported cost without token counts and never settles above the reservation', () => {
    expect(settledCallMicro('openai', 'no-such-model', { costUSD: 0.0000012 }, LIMIT)).toBe(2);
    expect(settledCallMicro('openai', astra, { costUSD: 0 }, LIMIT)).toBe(0);
    expect(settledCallMicro('openai', astra, { ...plain, costUSD: 0.25 }, LIMIT)).toBe(250_000);
    expect(settledCallMicro('openai', astra, plain, 100_000)).toBe(100_000);
  });

  it("reserves the call's bound and leaves only its cost in the day's total", async () => {
    const store = new InMemorySpendDayStore();
    const messages = 'x'.repeat(1_024);
    expect(maxCallMicro('anthropic', haiku, { messages })).toBeUndefined();
    const micro = maxCallMicro('anthropic', haiku, { messages, maxOutputTokens: 20 })!;
    expect(micro).toBe(114);
    const id = await reserveSpend(store, { kind: 'call', micro, at: AT, expires: LATER, capMicro: LIMIT });
    expect(await store.lockDay(utcDay(AT))).toBe(micro);
    const usage = { promptTokens: 6, cacheReadInputTokens: 1_000, completionTokens: 3 };
    await releaseSpend(store, id, settledCallMicro('anthropic', haiku, usage, micro), AT);
    expect(await store.lockDay(utcDay(AT))).toBe(13);
  });
});

describe("a day's reservations", () => {
  it('refuses an admission past its cap with the daily cap, reserving nothing', async () => {
    const store = new InMemorySpendDayStore();
    await reserveSpend(store, { kind: 'session', micro: LIMIT - 100, at: AT, expires: LATER, capMicro: LIMIT });
    await expect(reserveSpend(store, { kind: 'call', micro: 101, at: AT, expires: LATER, capMicro: LIMIT })).rejects.toMatchObject({
      name: 'CostCapExceededError',
      capType: 'daily',
    });
    expect(await store.lockDay(utcDay(AT))).toBe(LIMIT - 100);
  });

  it('holds a lower cap for one class of admission while the whole cap still admits the others', async () => {
    const store = new InMemorySpendDayStore();
    const share = (LIMIT * 600) / 1000;
    await reserveSpend(store, { kind: 'session', micro: share, at: AT, expires: LATER, capMicro: LIMIT });
    await expect(reserveSpend(store, { kind: 'session', micro: 1, at: AT, expires: LATER, capMicro: share })).rejects.toBeInstanceOf(CostCapExceededError);
    await expect(reserveSpend(store, { kind: 'session', micro: 1, at: AT, expires: LATER, capMicro: LIMIT })).resolves.toEqual(expect.any(String));
  });

  it('settles a reservation once, held to its amount', async () => {
    const store = new InMemorySpendDayStore();
    const id = await reserveSpend(store, { kind: 'call', micro: 500, at: AT, expires: LATER, capMicro: LIMIT });
    expect(await releaseSpend(store, id, 900, AT)).toBe(true);
    expect(await releaseSpend(store, id, 100, AT)).toBe(false);
    expect(await store.lockDay(utcDay(AT))).toBe(500);
  });

  it('settles a cost below zero at the whole reservation, and rounds a cost with a fraction down', async () => {
    // A cost below zero is not a cost: settled at nothing, it would take the reservation out of the day's total.
    const store = new InMemorySpendDayStore();
    const wrong = await reserveSpend(store, { kind: 'call', micro: 500, at: AT, expires: LATER, capMicro: LIMIT });
    expect(await releaseSpend(store, wrong, -1, AT)).toBe(true);
    expect(await store.lockDay(utcDay(AT))).toBe(500);
    const known = await reserveSpend(store, { kind: 'call', micro: 500, at: AT, expires: LATER, capMicro: LIMIT });
    expect(await releaseSpend(store, known, 37.9, AT)).toBe(true);
    expect(await store.lockDay(utcDay(AT))).toBe(537);
  });

  it('settles each expired reservation at its whole amount, and counts each UTC day apart', async () => {
    const store = new InMemorySpendDayStore();
    const expired = await reserveSpend(store, { kind: 'session', micro: 1_020_000, at: AT, expires: LATER, capMicro: LIMIT });
    const next = new Date('2026-10-13T00:00:01Z');
    await reserveSpend(store, { kind: 'session', micro: 1_020_000, at: next, expires: new Date('2026-10-13T01:00:01Z'), capMicro: LIMIT });
    expect(await releaseExpiredSpend(store, new Date('2026-10-12T12:00:00Z'))).toBe(1);
    expect(await store.lockDay('2026-10-12')).toBe(1_020_000);
    expect(await store.lockDay('2026-10-13')).toBe(1_020_000);
    // An open reservation and one settled whole leave the same total, so the release that follows tells them apart:
    // it finds nothing open to settle and changes nothing.
    expect(await releaseSpend(store, expired, 0, new Date('2026-10-12T12:00:01Z'))).toBe(false);
    expect(await store.lockDay('2026-10-12')).toBe(1_020_000);
  });

  it('refuses an amount that is not whole micro-dollars, and settles a cost that is not a number at the whole reservation', async () => {
    const store = new InMemorySpendDayStore();
    for (const micro of [Number.NaN, 1.5, -1]) {
      await expect(reserveSpend(store, { kind: 'call', micro, at: AT, expires: LATER, capMicro: LIMIT })).rejects.toBeInstanceOf(RangeError);
    }
    const id = await reserveSpend(store, { kind: 'call', micro: 500, at: AT, expires: LATER, capMicro: LIMIT });
    expect(await releaseSpend(store, id, Number.NaN, AT)).toBe(true);
    expect(await store.lockDay(utcDay(AT))).toBe(500);
    await expect(reserveSpend(store, { kind: 'call', micro: LIMIT - 500, at: AT, expires: LATER, capMicro: LIMIT })).resolves.toEqual(expect.any(String));
    await expect(reserveSpend(store, { kind: 'call', micro: 1, at: AT, expires: LATER, capMicro: LIMIT })).rejects.toBeInstanceOf(CostCapExceededError);
  });

  it('refuses a start or an expiry that is not a valid date, reserving nothing', async () => {
    // An expiry that is not a date is never at or before any time, so no release of expired reservations would settle it.
    const store = new InMemorySpendDayStore();
    const noDate = new Date(Number.NaN);
    await expect(reserveSpend(store, { kind: 'call', micro: 500, at: AT, expires: noDate, capMicro: LIMIT })).rejects.toBeInstanceOf(RangeError);
    await expect(reserveSpend(store, { kind: 'call', micro: 500, at: noDate, expires: LATER, capMicro: LIMIT })).rejects.toBeInstanceOf(RangeError);
    expect(await store.lockDay(utcDay(AT))).toBe(0);
    expect(await releaseExpiredSpend(store, new Date('2026-10-13T00:00:00Z'))).toBe(0);
  });

  it('refuses every admission while its store answers a total that is not a number', async () => {
    const store = new InMemorySpendDayStore();
    store.lockDay = () => Promise.resolve(Number.NaN);
    await expect(reserveSpend(store, { kind: 'call', micro: 1, at: AT, expires: LATER, capMicro: LIMIT })).rejects.toBeInstanceOf(CostCapExceededError);
  });

  it('refuses every admission whose cap is not whole micro-dollars, reserving nothing', async () => {
    // A cap of infinity, or one with a fraction, would admit the amount; NaN and a cap below zero never do.
    const store = new InMemorySpendDayStore();
    for (const capMicro of [Number.POSITIVE_INFINITY, LIMIT + 0.5, Number.NaN, -1]) {
      await expect(
        reserveSpend(store, { kind: 'call', micro: 1, at: AT, expires: LATER, capMicro }),
        `a cap of ${capMicro}`,
      ).rejects.toBeInstanceOf(CostCapExceededError);
    }
    expect(await store.lockDay(utcDay(AT))).toBe(0);
  });

  it('refuses every admission while its store answers a total that is not whole micro-dollars, which the cap alone would admit', async () => {
    // Each passes the cap check alone: added to the admission, minus infinity, a total below zero and a fraction all fit.
    for (const total of [Number.NEGATIVE_INFINITY, -1_000_000, 2.5]) {
      const store = new InMemorySpendDayStore();
      store.lockDay = () => Promise.resolve(total);
      await expect(
        reserveSpend(store, { kind: 'call', micro: 1, at: AT, expires: LATER, capMicro: LIMIT }),
        `a total of ${total}`,
      ).rejects.toBeInstanceOf(CostCapExceededError);
    }
  });
});
