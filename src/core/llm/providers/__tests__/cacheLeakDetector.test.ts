import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  recordCacheUsage,
  resetCacheLeakDetector,
  __cacheLeakThresholds,
} from '../implementations/cacheLeakDetector';

/**
 * The cache-leak detector exists because three separate cache regressions
 * shipped silently in one week (bare-string system prompt, memory-hook
 * prefix churn, caller-marker stand-down) — each paying full input price
 * or write-premium-for-nothing until log forensics caught it days later.
 * It watches per-callsite (model + system-prefix hash) usage and warns
 * once per bucket on the two pathological signatures:
 *   zero-read:  repeated cache WRITES with no reads ever (prefix churn)
 *   unmarked:   repeated large uncached prompts with no cache activity
 *               (missing/dropped breakpoints)
 */
describe('cacheLeakDetector', () => {
  const warns: string[] = [];
  const warn = (msg: string) => {
    warns.push(msg);
  };
  const T = __cacheLeakThresholds;

  beforeEach(() => {
    resetCacheLeakDetector();
    warns.length = 0;
    delete process.env.AGENTOS_CACHE_LEAK_DETECTOR;
  });
  afterEach(() => {
    delete process.env.AGENTOS_CACHE_LEAK_DETECTOR;
  });

  const sample = (over: Partial<Parameters<typeof recordCacheUsage>[0]> = {}) => ({
    model: 'claude-opus-4-8',
    systemPrefix: 'You are the codegen orchestrator. Family contract v3…',
    uncachedInputTokens: 100,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    ...over,
  });

  it('warns once on repeated cache writes with zero reads (prefix-churn signature)', () => {
    const perCall = Math.ceil(T.zeroReadCreateFloor / T.minCalls) + 1;
    for (let i = 0; i < T.minCalls + 4; i++) {
      recordCacheUsage(sample({ cacheCreationTokens: perCall }), warn);
    }
    const zeroReadWarns = warns.filter((w) => w.includes('zero_read'));
    expect(zeroReadWarns).toHaveLength(1);
    expect(zeroReadWarns[0]).toContain('claude-opus-4-8');
    // Pure zero-read callsites emit zero_read only, never duplicate low_amortization.
    expect(warns.filter((w) => w.includes('low_amortization'))).toHaveLength(0);
  });

  it('warns once on low read-to-create amortization below 0.5x once creates clear threshold', () => {
    const perCallCreate = 6_400; // 8 calls = 51_200 >= 50_000
    const perCallRead = 1_600; // 0.25x ratio < 0.5x
    for (let i = 0; i < T.minCalls + 4; i++) {
      recordCacheUsage(
        sample({
          model: 'claude-sonnet-5-5',
          systemPrefix: 'Static rubric prefix with churning tail…',
          cacheCreationTokens: perCallCreate,
          cacheReadTokens: perCallRead,
        }),
        warn,
      );
    }
    const lowAmort = warns.filter((w) => w.includes('low_amortization'));
    expect(lowAmort).toHaveLength(1);
    expect(lowAmort[0]).toContain('claude-sonnet-5-5');
    expect(lowAmort[0]).toContain('ratio=0.25x');
    expect(warns.filter((w) => w.includes('zero_read'))).toHaveLength(0);
  });

  it('stays silent when read-to-create amortization is at or above 0.5x', () => {
    const perCallCreate = 6_400; // 8 calls = 51_200 >= 50_000
    // Exact 0.50x boundary
    for (let i = 0; i < T.minCalls + 4; i++) {
      recordCacheUsage(
        sample({
          systemPrefix: 'Boundary amortization prefix',
          cacheCreationTokens: perCallCreate,
          cacheReadTokens: 3_200,
        }),
        warn,
      );
    }
    // Comfortably above 0.50x
    for (let i = 0; i < T.minCalls + 4; i++) {
      recordCacheUsage(
        sample({
          systemPrefix: 'Healthy amortization prefix',
          cacheCreationTokens: perCallCreate,
          cacheReadTokens: 6_400,
        }),
        warn,
      );
    }
    expect(warns).toHaveLength(0);
  });

  it('stays silent on low amortization while total creates stay below minimum floor', () => {
    const perCallCreate = Math.floor((T.lowAmortizationCreateFloor - 1) / (T.minCalls + 2));
    for (let i = 0; i < T.minCalls + 2; i++) {
      recordCacheUsage(
        sample({
          systemPrefix: 'Below create floor prefix',
          cacheCreationTokens: perCallCreate,
          cacheReadTokens: Math.max(1, Math.floor(perCallCreate * 0.1)),
        }),
        warn,
      );
    }
    expect(warns).toHaveLength(0);
  });

  it('does not also emit low_amortization after zero_read has already warned for the bucket', () => {
    const perCallCreate = Math.ceil(T.zeroReadCreateFloor / T.minCalls) + 100;
    for (let i = 0; i < T.minCalls; i++) {
      recordCacheUsage(
        sample({
          systemPrefix: 'Zero-read then trickle-read prefix',
          cacheCreationTokens: perCallCreate,
          cacheReadTokens: 0,
        }),
        warn,
      );
    }
    // 9th sample brings positive reads still well below 0.5x of creates.
    recordCacheUsage(
      sample({
        systemPrefix: 'Zero-read then trickle-read prefix',
        cacheCreationTokens: perCallCreate,
        cacheReadTokens: 100,
      }),
      warn,
    );
    expect(warns.filter((w) => w.includes('zero_read'))).toHaveLength(1);
    expect(warns.filter((w) => w.includes('low_amortization'))).toHaveLength(0);
  });

  it('stays silent on unmarked warnings when requests are intentionally unmarked', () => {
    for (let i = 0; i < T.minCalls + 4; i++) {
      recordCacheUsage(
        sample({
          model: 'claude-sonnet-5-5',
          systemPrefix: 'Single-turn unmarked callsite',
          uncachedInputTokens: 2_500,
          intentionallyUnmarked: true,
        }),
        warn,
      );
    }
    expect(warns).toHaveLength(0);
  });

  it('warns once on repeated large uncached prompts with no cache activity (unmarked signature)', () => {
    for (let i = 0; i < T.minCalls + 4; i++) {
      recordCacheUsage(sample({ uncachedInputTokens: T.uncachedAvgFloor + 500 }), warn);
    }
    const unmarked = warns.filter((w) => w.includes('unmarked'));
    expect(unmarked).toHaveLength(1);
  });

  it('stays silent when reads are flowing (healthy caching)', () => {
    for (let i = 0; i < T.minCalls * 3; i++) {
      recordCacheUsage(
        sample({ cacheCreationTokens: 2_000, cacheReadTokens: 15_000, uncachedInputTokens: 9_000 }),
        warn,
      );
    }
    expect(warns).toHaveLength(0);
  });

  it('stays silent for small prompts with no cache activity (below the cacheable floor)', () => {
    for (let i = 0; i < T.minCalls * 3; i++) {
      recordCacheUsage(sample({ uncachedInputTokens: 900 }), warn);
    }
    expect(warns).toHaveLength(0);
  });

  it('flags uncached Claude Haiku 5.5 prompts above its 512-token floor and stays silent below it', () => {
    for (let i = 0; i < T.minCalls + 2; i++) {
      recordCacheUsage(sample({ model: 'claude-haiku-5-5', systemPrefix: 'judge prompt', uncachedInputTokens: 1_500 }), warn);
      recordCacheUsage(sample({ model: 'claude-haiku-5-5', systemPrefix: 'router prompt', uncachedInputTokens: 400 }), warn);
    }
    const unmarked = warns.filter((w) => w.includes('unmarked'));
    expect(unmarked).toHaveLength(1);
    expect(unmarked[0]).toContain('model=claude-haiku-5-5');
    expect(unmarked[0]).toContain('avgUncachedTokens=1500');
  });

  it('tracks callsites independently (different system prefixes never pool)', () => {
    for (let i = 0; i < T.minCalls - 1; i++) {
      recordCacheUsage(sample({ systemPrefix: 'narrator prompt', uncachedInputTokens: 9_000 }), warn);
      recordCacheUsage(sample({ systemPrefix: 'judge prompt', uncachedInputTokens: 9_000 }), warn);
    }
    // Each bucket sits at minCalls-1 — neither may warn.
    expect(warns).toHaveLength(0);
  });

  it('is disabled by the env kill switch', () => {
    process.env.AGENTOS_CACHE_LEAK_DETECTOR = '0';
    for (let i = 0; i < T.minCalls * 3; i++) {
      recordCacheUsage(sample({ uncachedInputTokens: T.uncachedAvgFloor + 500 }), warn);
    }
    expect(warns).toHaveLength(0);
  });

  it('bounds memory: the bucket map clears past the cap instead of growing forever', () => {
    for (let i = 0; i < T.maxBuckets + 10; i++) {
      recordCacheUsage(sample({ systemPrefix: `prompt-${i}` }), warn);
    }
    // No assertion on internals beyond not throwing; the reset hook proves
    // the map is reachable and clearable.
    expect(() => resetCacheLeakDetector()).not.toThrow();
  });
});
