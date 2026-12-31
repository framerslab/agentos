import { describe, it, expect } from 'vitest';
import {
  createEmptyUsageAggregate,
  accumulateUsage,
  mergeAggregates,
} from '../usageAccumulator.js';

describe('createEmptyUsageAggregate', () => {
  it('returns an all-zero aggregate', () => {
    const a = createEmptyUsageAggregate();
    expect(a).toEqual({
      sessionId: undefined,
      personaId: undefined,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      costUSD: 0,
      calls: 0,
    });
  });

  it('seeds the sessionId when provided', () => {
    expect(createEmptyUsageAggregate('s-42').sessionId).toBe('s-42');
  });
});

describe('accumulateUsage', () => {
  it('is a no-op when usage is undefined', () => {
    const target = createEmptyUsageAggregate();
    accumulateUsage(target, undefined);
    expect(target).toEqual(createEmptyUsageAggregate());
  });

  it('adds prompt + completion + total tokens and increments calls', () => {
    const target = createEmptyUsageAggregate();
    accumulateUsage(target, { promptTokens: 100, completionTokens: 50, totalTokens: 150 });
    expect(target.promptTokens).toBe(100);
    expect(target.completionTokens).toBe(50);
    expect(target.totalTokens).toBe(150);
    expect(target.calls).toBe(1);
  });

  it('synthesises totalTokens from prompt + completion when source omits it', () => {
    const target = createEmptyUsageAggregate();
    accumulateUsage(target, { promptTokens: 80, completionTokens: 20 });
    expect(target.totalTokens).toBe(100);
  });

  it('accumulates cost when present and ignores it when absent', () => {
    const target = createEmptyUsageAggregate();
    accumulateUsage(target, { promptTokens: 10, completionTokens: 5, totalTokens: 15, costUSD: 0.0012 });
    accumulateUsage(target, { promptTokens: 10, completionTokens: 5, totalTokens: 15 }); // no costUSD
    expect(target.costUSD).toBeCloseTo(0.0012);
    expect(target.calls).toBe(2);
  });

  it('folds many calls without losing precision', () => {
    const target = createEmptyUsageAggregate();
    for (let i = 0; i < 100; i++) {
      accumulateUsage(target, { promptTokens: 7, completionTokens: 3, totalTokens: 10 });
    }
    expect(target.totalTokens).toBe(1000);
    expect(target.calls).toBe(100);
  });
});

describe('mergeAggregates', () => {
  const tokens = { promptTokens: 1, completionTokens: 1, totalTokens: 2, costUSD: 0, calls: 1 };

  it('adds the media counts either side holds, and leaves media off when neither holds any', () => {
    const merged = mergeAggregates({ ...tokens, media: { images: 2 } }, { ...tokens, media: { images: 1, videos: 3 } });
    expect(merged).toMatchObject({ totalTokens: 4, calls: 2, media: { images: 3, videos: 3 } });
    expect(mergeAggregates(tokens, tokens)).not.toHaveProperty('media');
  });
});
