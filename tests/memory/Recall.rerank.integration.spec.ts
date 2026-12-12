/**
 * @fileoverview `memory.recall.rerank`: the memory reranker's bounds and failures (a load in progress, an unavailable
 * model, a timeout, an error, a substituted score, a back-off), each leaving the order as it was with its reason; and
 * the rerank in a turn under `dense` and `hybrid`, on a real memory: a failed rerank leaves the block of no rerank,
 * byte for byte, and one that answers reorders the cut by the blend, a reserved line after it.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import { resetLoggerFactory, setLogger } from '../../src/core/logging/loggerFactory';
import type { PADState } from '../../src/cognition/memory/core/config';
import type { MemoryTrace, ScoredMemoryTrace } from '../../src/cognition/memory/core/types';
import { CognitiveMechanismsEngine } from '../../src/cognition/memory/mechanisms/CognitiveMechanismsEngine';
import { resetRecallLogOnce } from '../../src/cognition/memory/retrieval/recall/log';
import { localRerankTimeout } from '../../src/cognition/rag/reranking/providers/localRerankWorkerClient';
import { RecallReranker, RERANK_DEFAULTS, type RecallRerankProvider } from '../../src/cognition/memory/retrieval/recall/rerank';
import { Brain } from '../../src/cognition/memory/retrieval/store/Brain';
import { FixedVectorEmbedder, FlatEmbedder, QUESTION_VECTOR, U1, WordHashEmbedder, vectorAtCosine } from './helpers/recallFixtures';
import { memoryWith, plant, rerankWith } from './helpers/recallMemory';

const NEUTRAL: PADState = { valence: 0, arousal: 0, dominance: 0 };
const T0 = Date.UTC(2026, 10, 1);

const logged: Array<Record<string, unknown>> = [];
const events = (name: string) => logged.filter((line) => line.event === name);

/** The times of the `i`th planted trace, the same in every fixture, so two fixtures render the same lines. */
const at = (i: number): Partial<MemoryTrace> => {
  const t = T0 + i * 60_000;
  return { createdAt: t, updatedAt: t, lastAccessedAt: t, provenance: { sourceType: 'user_statement', sourceTimestamp: t, confidence: 1, verificationCount: 0 } };
};

const docs = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `m${i}`, content: `memory ${i}`, score: 1 - i / 100 }));
type Docs = { documents: Array<{ id: string; content: string }> };
/** A provider whose `rerank` is the given function; `initialize` and `isAvailable` as given. */
const provider = (rerank: (input: Docs) => Promise<unknown>, over: Record<string, unknown> = {}) => ({
  providerId: 'local',
  isAvailable: async () => true,
  initialize: async () => undefined,
  rerank,
  ...over,
});
/** Answers the documents in reverse order, each scored by its new place. */
const reversed = async (input: Docs) => ({
  results: [...input.documents].reverse().map((d, i) => ({ id: d.id, content: d.content, relevanceScore: 1 - i / input.documents.length })),
  diagnostics: { modelId: 'stub', providerId: 'local', latencyMs: 1, documentsProcessed: input.documents.length, providerMetrics: {} },
});
const LOCAL = { kind: 'local' as const, model: 'cross-encoder/ms-marco-MiniLM-L6-v2', revision: '233902d25c440f23af6f7d6e94d2946bac0bee0a' };
/** Lets the promise jobs queued so far run (a load's steps), with no timer moved. */
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

beforeEach(() => {
  logged.length = 0;
  resetRecallLogOnce();
  setLogger(pino({ level: 'debug', base: undefined }, { write(line: string) { logged.push(JSON.parse(line)); } }));
});
afterEach(() => {
  vi.useRealTimers();
  resetLoggerFactory();
  resetRecallLogOnce();
});

describe('RecallReranker', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it('scores at most maxCandidates and records provider, model, revision, candidates and time', async () => {
    const seen: number[] = [];
    const r = new RecallReranker(LOCAL, { createProvider: () => provider(async (input) => { seen.push(input.documents.length); return reversed(input); }) as never });
    r.start();
    await r.ready();
    const out = await r.rerank('q', docs(35));
    expect(seen).toEqual([20]);
    expect(out.record).toEqual({ provider: 'local', model: LOCAL.model, revision: LOCAL.revision, candidates: 20, ms: expect.any(Number) });
    expect(out.scores.size).toBe(20);
  });

  it('until the load settles turns run unreranked with reason loading; a load that fails marks local unavailable once and is never tried again', async () => {
    let fail: ((e: Error) => void) | undefined;
    let loads = 0;
    const r = new RecallReranker(LOCAL, {
      createProvider: () =>
        provider(reversed, {
          initialize: () => {
            loads += 1;
            return new Promise<void>((_, reject) => {
              fail = reject;
            });
          },
        }) as never,
    });
    r.start();
    expect((await r.rerank('q', docs(3))).record).toEqual({ provider: 'none', reason: 'loading' });
    await flush();
    expect(fail, 'the load started').toBeDefined();
    fail!(new Error('fetch failed: 503'));
    await r.ready();
    for (let i = 0; i < 3; i++) expect((await r.rerank('q', docs(3))).record).toEqual({ provider: 'none', reason: 'unavailable' });
    expect(loads).toBe(1);
    expect(events('memory.recall.rerank_unavailable')).toEqual([expect.objectContaining({ provider: 'local', reason: 'load_failed' })]);
    expect(events('memory.recall.rerank_skipped').map((e) => e.reason)).toEqual(['loading']);
  });

  it('a missing dependency marks local unavailable with missing_dependency and loads nothing', async () => {
    let loads = 0;
    const r = new RecallReranker(LOCAL, {
      createProvider: () => provider(reversed, { isAvailable: async () => false, initialize: async () => { loads += 1; } }) as never,
    });
    r.start();
    await r.ready();
    expect((await r.rerank('q', docs(3))).record).toEqual({ provider: 'none', reason: 'unavailable' });
    expect(loads).toBe(0);
    expect(events('memory.recall.rerank_unavailable')).toEqual([expect.objectContaining({ reason: 'missing_dependency' })]);
  });

  it('a call past the timeout is skipped; three failures in a row back off for 60 seconds with one line; a success in between resets the count', async () => {
    let mode: 'hang' | 'ok' | 'throw' = 'hang';
    let calls = 0;
    const r = new RecallReranker(LOCAL, {
      createProvider: () =>
        provider(async (input) => {
          calls += 1;
          if (mode === 'hang') return new Promise(() => undefined);
          if (mode === 'throw') throw new Error('inference failed');
          return reversed(input);
        }) as never,
    });
    r.start();
    await r.ready();
    const timedOut = r.rerank('q', docs(3));
    await vi.advanceTimersByTimeAsync(RERANK_DEFAULTS.localTimeoutMs);
    expect((await timedOut).record).toEqual({ provider: 'none', reason: 'timeout' });
    mode = 'ok';
    expect((await r.rerank('q', docs(3))).record.provider).toBe('local'); // resets the count
    mode = 'throw';
    for (let i = 0; i < 3; i++) expect((await r.rerank('q', docs(3))).record).toEqual({ provider: 'none', reason: 'error' });
    const before = calls;
    expect((await r.rerank('q', docs(3))).record).toEqual({ provider: 'none', reason: 'backoff' });
    expect(calls).toBe(before); // the provider is not called while backed off
    expect(events('memory.recall.rerank_skipped').filter((e) => e.reason === 'backoff')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(RERANK_DEFAULTS.backoffMs);
    mode = 'ok';
    expect((await r.rerank('q', docs(3))).record.provider).toBe('local');
  });

  it('a provider that substituted a score reports it, and the output is discarded as an error', async () => {
    const r = new RecallReranker(LOCAL, {
      createProvider: () =>
        provider(async (input) => {
          const out = await reversed(input);
          (out.diagnostics.providerMetrics as Record<string, unknown>).scoringFailures = 2;
          return out;
        }) as never,
    });
    r.start();
    await r.ready();
    const out = await r.rerank('q', docs(3));
    expect(out).toEqual({ record: { provider: 'none', reason: 'error' }, scores: new Map() });
    expect(events('memory.recall.rerank_failed_scoring')).toEqual([expect.objectContaining({ provider: 'local', failures: 2 })]);
  });

  it('sends as many candidates as maxCandidates says, past the hundred a reranker service sends when it is told no limit', async () => {
    const seen: number[] = [];
    const r = new RecallReranker(
      { ...LOCAL, maxCandidates: 130 },
      { createProvider: () => provider(async (input) => { seen.push(input.documents.length); return reversed(input); }) as never },
    );
    r.start();
    await r.ready();
    const out = await r.rerank('q', docs(150));
    expect(seen).toEqual([130]);
    expect(out.record).toMatchObject({ provider: 'local', candidates: 130 });
    expect(out.scores.size).toBe(130);

    // The judge scores every candidate it is sent, in batches of ten.
    let scoringCalls = 0;
    const invoke = async (system: string, user: string) => {
      if (!system.includes('relevance scorer')) return JSON.stringify([...user.matchAll(/^\[([^\]]+)\]/gm)].map((m) => m[1]));
      scoringCalls += 1;
      return JSON.stringify((user.match(/^\[\d+\]/gm) ?? []).map(() => 5));
    };
    const judge = new RecallReranker({ kind: 'llm', invoke, model: 'judge-model', maxCandidates: 130 });
    judge.start();
    await judge.ready();
    const judged = await judge.rerank('q', docs(150));
    expect(scoringCalls).toBe(13);
    expect(judged.record).toMatchObject({ provider: 'llm', candidates: 130 });
    expect(judged.scores.size).toBe(130);
  });

  it('a judge whose ranking names none of the candidates is an error: the scores alone order nothing', async () => {
    for (const ranking of ['[]', '["not-sent"]']) {
      const invoke = async (system: string, user: string) =>
        system.includes('relevance scorer') ? JSON.stringify((user.match(/^\[\d+\]/gm) ?? []).map((_, i) => i)) : ranking;
      const r = new RecallReranker({ kind: 'llm', invoke, model: 'judge-model' });
      r.start();
      await r.ready();
      expect(await r.rerank('q', docs(3)), ranking).toEqual({ record: { provider: 'none', reason: 'error' }, scores: new Map() });
      expect(events('memory.recall.rerank_failed_scoring').at(-1), ranking).toMatchObject({ provider: 'llm', failures: 1 });
    }
  });

  it('an answer that leaves out a candidate it was sent is an error: no part of it orders the recall', async () => {
    const r = new RecallReranker(LOCAL, {
      createProvider: () =>
        provider(async (input) => {
          const out = await reversed(input);
          out.results.pop();
          return out;
        }) as never,
    });
    r.start();
    await r.ready();
    expect(await r.rerank('q', docs(3))).toEqual({ record: { provider: 'none', reason: 'error' }, scores: new Map() });
    expect(events('memory.recall.rerank_skipped').map((e) => e.reason)).toEqual(['error']);
  });

  it('a rerank whose reranker was stopped while it ran is dropped: the order stands, and it counts as no failure', async () => {
    let answer: (() => void) | undefined;
    const r = new RecallReranker(LOCAL, {
      createProvider: () =>
        provider(
          (input) =>
            new Promise((resolve) => {
              answer = () => resolve(reversed(input));
            }),
        ) as never,
    });
    r.start();
    await r.ready();
    const pending = r.rerank('q', docs(3));
    await flush();
    expect(answer, 'the provider was called').toBeDefined();
    await r.dispose();
    answer!();
    expect(await pending).toEqual({ record: { provider: 'none', reason: 'unavailable' }, scores: new Map() });
    expect(events('memory.recall.rerank_skipped')).toEqual([]);
  });

  it('a rerank whose reranker is stopped while its provider has not answered settles at once, before its deadline', async () => {
    const r = new RecallReranker(LOCAL, { createProvider: () => provider(() => new Promise(() => undefined)) as never });
    r.start();
    await r.ready();
    let outcome: unknown;
    void r.rerank('q', docs(3)).then((value) => {
      outcome = value;
    });
    await flush();
    await r.dispose();
    await flush();
    // No timer has moved: the deadline is still ahead, and the rerank has settled.
    expect(outcome).toEqual({ record: { provider: 'none', reason: 'unavailable' }, scores: new Map() });
    expect(events('memory.recall.rerank_skipped')).toEqual([]);
  });

  it('a judge the turn stopped waiting for starts no further model call', async () => {
    // The first scoring call never answers. The rerank's deadline and the judge's own wait for that call end together.
    let calls = 0;
    const invoke = async (): Promise<string> => {
      calls += 1;
      return new Promise<string>(() => undefined);
    };
    const r = new RecallReranker({ kind: 'llm', invoke, model: 'judge-model' });
    r.start();
    await r.ready();
    const pending = r.rerank('q', docs(20));
    await vi.advanceTimersByTimeAsync(RERANK_DEFAULTS.llmTimeoutMs);
    expect((await pending).record).toEqual({ provider: 'none', reason: 'timeout' });
    expect(calls).toBe(1);
    // Neither the second scoring batch nor the ranking is asked for afterwards.
    await vi.advanceTimersByTimeAsync(3 * RERANK_DEFAULTS.llmTimeoutMs);
    expect(calls).toBe(1);
  });

  it("the judge calls the host's invoke with the named model, in two phases, and a rejected invoke keeps the order with reason error", async () => {
    const calls: Array<{ system: string; model?: string }> = [];
    const invoke = async (system: string, user: string, model?: string) => {
      calls.push({ system, model });
      return system.includes('relevance scorer')
        ? JSON.stringify(Array.from({ length: (user.match(/^\[\d+\]/gm) ?? []).length }, (_, i) => i))
        : JSON.stringify(['m2', 'm1', 'm0']);
    };
    const r = new RecallReranker({ kind: 'llm', invoke, model: 'judge-model' });
    r.start();
    await r.ready();
    const out = await r.rerank('q', docs(3));
    expect(out.record).toMatchObject({ provider: 'llm', model: 'judge-model', candidates: 3 });
    expect(new Set(calls.map((c) => c.model))).toEqual(new Set(['judge-model']));
    expect(calls).toHaveLength(2);
    expect(out.scores.get('m2')).toBeGreaterThan(out.scores.get('m0')!);

    const failing = new RecallReranker({ kind: 'llm', invoke: async () => { throw new Error('provider down'); }, model: 'judge-model' });
    failing.start();
    await failing.ready();
    expect((await failing.rerank('q', docs(3))).record).toEqual({ provider: 'none', reason: 'error' });
    expect(events('memory.recall.rerank_failed_scoring').at(-1)).toMatchObject({ provider: 'llm' });
  });

  it('bounds long queries and passes tokenizer-aware maxQueryTokens for local rerankers without touching short queries or LLM judges', async () => {
    const seen: Array<{ query: string; maxQueryTokens?: unknown }> = [];
    const localCapturing = (over: Partial<typeof LOCAL & { maxSequenceLength?: number }> = {}) =>
      new RecallReranker(
        { ...LOCAL, ...over },
        {
          createProvider: () =>
            ({
              providerId: 'local',
              isAvailable: async () => true,
              initialize: async () => undefined,
              rerank: async (input: Docs & { query: string }, config?: { params?: Record<string, unknown> }) => {
                seen.push({ query: input.query, maxQueryTokens: config?.params?.maxQueryTokens });
                return reversed(input);
              },
            }) as never,
        },
      );

    const shortQuery = 'What is the clinic name for my dog Biscuit?';
    const r = localCapturing();
    r.start();
    await r.ready();
    await r.rerank(shortQuery, docs(3));
    expect(seen[0]).toEqual({ query: shortQuery, maxQueryTokens: 126 });

    // Token-dense 300-char CJK query reaches the provider intact with maxQueryTokens: 126 so the tokenizer enforces the cap.
    const cjkQuery = '中'.repeat(300);
    await r.rerank(cjkQuery, docs(3));
    expect(seen[1]).toEqual({ query: cjkQuery, maxQueryTokens: 126 });

    // Very long query (>1024 chars at default 256 tokens): pre-IPC head+tail bound keeps both opening and closing questions.
    const opening = 'Reminder check: which veterinary clinic did my dog Biscuit visit last month?';
    const closing = 'Please answer with the exact clinic name from my earlier note.';
    const longQuery = `${opening}\n\n${'Background paragraph filler text '.repeat(90)}${closing}`;
    expect(longQuery.length).toBeGreaterThan(2500);
    await r.rerank(longQuery, docs(3));
    const bounded = seen[2].query;
    expect(bounded.length).toBeLessThanOrEqual(1024);
    expect(bounded).toContain(opening);
    expect(bounded).toContain(closing);
    expect(bounded).toContain(' ... ');
    expect(seen[2].maxQueryTokens).toBe(126);
    await r.dispose();

    // Non-BMP characters (surrogate pairs) must never be split at the cut points.
    const emojiQuery = '🧭'.repeat(700);
    const rEmoji = localCapturing();
    rEmoji.start();
    await rEmoji.ready();
    await rEmoji.rerank(emojiQuery, docs(2));
    const boundedEmoji = seen[3].query;
    expect(boundedEmoji.length).toBeLessThanOrEqual(1024);
    expect(boundedEmoji).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    await rEmoji.dispose();

    // Explicit maxSequenceLength < 256 scales both the pre-IPC character cap and maxQueryTokens down proportionally (with no 64-char floor).
    const rSmall = localCapturing({ maxSequenceLength: 12 });
    rSmall.start();
    await rSmall.ready();
    await rSmall.rerank(longQuery, docs(2));
    expect(seen[4].query.length).toBeLessThanOrEqual(48);
    expect(seen[4].maxQueryTokens).toBe(4);
    await rSmall.dispose();

    // Explicit maxSequenceLength < 6 skips reranking gracefully without failing or calling the provider.
    const rTiny = localCapturing({ maxSequenceLength: 4 });
    rTiny.start();
    await rTiny.ready();
    expect(rTiny.canAttemptRerank()).toBe(false);
    expect(await rTiny.rerank(shortQuery, docs(2))).toEqual({
      record: { provider: 'none', reason: 'unavailable' },
      scores: new Map(),
    });
    expect(seen).toHaveLength(5);
    await rTiny.dispose();

    // LLM judge rerankers keep the full query unaltered.
    const llmPrompts: string[] = [];
    const judge = new RecallReranker({
      kind: 'llm',
      model: 'judge-model',
      invoke: async (system, user) => {
        llmPrompts.push(user);
        return system.includes('relevance scorer')
          ? JSON.stringify((user.match(/^\[\d+\]/gm) ?? []).map(() => 5))
          : JSON.stringify(['m0', 'm1']);
      },
    });
    judge.start();
    await judge.ready();
    await judge.rerank(longQuery, docs(2));
    expect(llmPrompts[0]).toContain(longQuery);
    await judge.dispose();
  });

  it('shared worker queue-full admission rejections skip without tripping the 60s backoff while genuine timeouts still back off', async () => {
    let mode: 'queue_full' | 'ok' | 'timeout' = 'queue_full';
    let calls = 0;
    const r = new RecallReranker(LOCAL, {
      createProvider: () =>
        provider(async (input) => {
          calls += 1;
          if (mode === 'queue_full') throw localRerankTimeout('queue_full');
          if (mode === 'timeout') throw localRerankTimeout('timeout');
          return reversed(input);
        }) as never,
    });
    r.start();
    await r.ready();

    // Three consecutive queue-full rejections must keep recall order as 'timeout' without opening backoff.
    for (let i = 0; i < 3; i++) {
      expect(await r.rerank('q', docs(3))).toEqual({
        record: { provider: 'none', reason: 'timeout' },
        scores: new Map(),
      });
    }
    expect(r.canAttemptRerank()).toBe(true);
    expect(events('memory.recall.rerank_skipped').filter((e) => e.reason === 'backoff')).toHaveLength(0);

    // Once a queue slot frees up, the very next recall reranks normally.
    mode = 'ok';
    const recovered = await r.rerank('q', docs(3));
    expect(recovered.record.provider).toBe('local');
    expect(calls).toBe(4);

    // Genuine inference timeouts still count toward the 3-failure backoff.
    mode = 'timeout';
    for (let i = 0; i < 3; i++) {
      expect((await r.rerank('q', docs(3))).record).toEqual({ provider: 'none', reason: 'timeout' });
    }
    expect(r.canAttemptRerank()).toBe(false);
    expect((await r.rerank('q', docs(3))).record).toEqual({ provider: 'none', reason: 'backoff' });
    expect(calls).toBe(7);
    await r.dispose();
  });
});

/**
 * A judge whose scores and ranking put one trace first, the others in the order they were sent. `first` names it by its
 * id (`t7`, `n40`: the number in its text), read at each call, so a case can pick it after a run with no rerank.
 */
function judgeFirst(first: string | (() => string), seen: string[] = []) {
  const favourite = () => (typeof first === 'function' ? first() : first);
  return async (system: string, user: string): Promise<string> => {
    seen.push(user);
    if (system.includes('relevance scorer')) {
      const lines = user.split('\n').filter((line) => /^\[\d+\]/.test(line));
      return JSON.stringify(lines.map((line) => (line.includes(`note ${favourite().slice(1)}:`) ? 10 : 1)));
    }
    const ids = [...user.matchAll(/^\[([^\]]+)\]/gm)].map((m) => m[1]);
    return JSON.stringify([...ids.filter((id) => id === favourite()), ...ids.filter((id) => id !== favourite())]);
  };
}

describe('rerank in a turn', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.UTC(2026, 10, 10, 12));
  });

  const NOTE = (i: number) => `Trail note ${i}: the overlook above switchback ${i} had the best view.`;

  it.each(['dense', 'hybrid'] as const)('under %s a rerank that fails leaves the block of rerank none, byte for byte, and the capture says why', async (retrieval) => {
    const plain = await memoryWith({ retrieval }, new WordHashEmbedder());
    const judged = await memoryWith(
      { retrieval, rerank: { kind: 'llm', invoke: async () => { throw new Error('provider down'); }, model: 'judge-model' } },
      new WordHashEmbedder(),
    );
    for (const mem of [plain, judged]) for (let i = 0; i < 8; i++) await plant(mem, `t${i}`, NOTE(i), at(i));
    const a = await plain.manager.assembleForPrompt('which switchback had the best view', 1600, NEUTRAL, { scopes: U1 });
    const b = await judged.manager.assembleForPrompt('which switchback had the best view', 1600, NEUTRAL, { scopes: U1 });
    expect(a.contextText).toContain('switchback');
    expect(b.contextText).toBe(a.contextText);
    expect(a.capture!.reranker).toEqual({ provider: 'none', reason: 'none_configured' });
    expect(b.capture!.reranker).toEqual({ provider: 'none', reason: 'error' });
    await plain.close();
    await judged.close();
  });

  it.each(['dense', 'hybrid'] as const)(
    'under %s a rerank that answers after its deadline is a timeout though it held the thread so no timer could run: the block of rerank none, byte for byte, and three in a row back off',
    async (retrieval) => {
      // The local cross-encoder runs its pass on the calling thread inside one setImmediate, as onnxruntime-node does:
      // while it runs no timer can fire, and its answer settles before the timers phase that would have ended it.
      let calls = 0;
      const blocking: RecallRerankProvider = {
        providerId: 'local',
        isAvailable: async () => true,
        rerank: (input) => {
          calls += 1;
          return new Promise((resolve) => {
            setImmediate(() => {
              const until = performance.now() + 120;
              while (performance.now() < until) {
                // Holds the thread, as a forward pass does.
              }
              resolve(reversed(input as Docs) as never);
            });
          });
        },
      };
      const plain = await memoryWith({ retrieval }, new WordHashEmbedder());
      const slow = await memoryWith({ retrieval }, new WordHashEmbedder());
      for (const mem of [plain, slow]) for (let i = 0; i < 8; i++) await plant(mem, `t${i}`, NOTE(i), at(i));
      await rerankWith(slow.manager, blocking, { timeoutMs: 50 });
      const a = await plain.manager.assembleForPrompt('which switchback had the best view', 1600, NEUTRAL, { scopes: U1 });
      const b = await slow.manager.assembleForPrompt('which switchback had the best view', 1600, NEUTRAL, { scopes: U1 });
      expect(calls).toBe(1);
      expect(b.capture!.reranker).toEqual({ provider: 'none', reason: 'timeout' });
      expect(b.contextText).toBe(a.contextText);
      expect(events('memory.recall.rerank_skipped').map((e) => e.reason)).toEqual(['timeout']);
      // Two more late answers make three failures in a row: the reranker backs off, and the next turn does not call it.
      for (let i = 0; i < 2; i++) {
        const late = await slow.manager.retrieve('which switchback had the best view', NEUTRAL, { scopes: U1 });
        expect(late.diagnostics.reranker).toEqual({ provider: 'none', reason: 'timeout' });
      }
      expect(calls).toBe(3);
      expect(events('memory.recall.rerank_skipped').filter((e) => e.reason === 'backoff')).toHaveLength(1);
      const backedOff = await slow.manager.retrieve('which switchback had the best view', NEUTRAL, { scopes: U1 });
      expect(backedOff.diagnostics.reranker).toEqual({ provider: 'none', reason: 'backoff' });
      expect(calls).toBe(3);
      await plain.close();
      await slow.close();
    },
  );

  it.each(['dense', 'hybrid'] as const)(
    'under %s every recall of a reranker whose passes end late keeps the order of rerank none, the back-off skips the provider until backoffMs has passed, and then it is called again',
    async (retrieval) => {
      // A local provider whose every pass holds the thread past the deadline, as on a slow host; `holdMs` set to 0
      // makes it a fast host again. The deadline is wide enough that the fast pass answers inside it on a loaded
      // runner, and every slow pass ends 50 ms after it whatever the runner does.
      const timeoutMs = 250;
      let calls = 0;
      let holdMs = timeoutMs + 50;
      const local: RecallRerankProvider = {
        providerId: 'local',
        isAvailable: async () => true,
        rerank: (input) => {
          calls += 1;
          return new Promise((resolve) => {
            setImmediate(() => {
              const until = performance.now() + holdMs;
              while (performance.now() < until) {
                // Holds the thread, as a forward pass does.
              }
              resolve(reversed(input as Docs) as never);
            });
          });
        },
      };
      const query = 'which switchback had the best view';
      const order = (run: { retrieved: Array<{ id: string }> }) => run.retrieved.map((t) => t.id);
      const plain = await memoryWith({ retrieval }, new WordHashEmbedder());
      const slow = await memoryWith({ retrieval }, new WordHashEmbedder());
      for (const mem of [plain, slow]) for (let i = 0; i < 8; i++) await plant(mem, `t${i}`, NOTE(i), at(i));
      await rerankWith(slow.manager, local, { timeoutMs });
      // Each memory recalls as often as the other, so their stores stay alike.
      const both = async () => [await plain.manager.retrieve(query, NEUTRAL, { scopes: U1 }), await slow.manager.retrieve(query, NEUTRAL, { scopes: U1 })] as const;

      for (let i = 0; i < 3; i++) {
        const [a, b] = await both();
        expect(a.retrieved.length).toBeGreaterThan(2);
        expect(b.diagnostics.reranker).toEqual({ provider: 'none', reason: 'timeout' });
        expect(order(b)).toEqual(order(a));
      }
      expect(calls).toBe(3);
      expect(events('memory.recall.rerank_skipped').map((e) => e.reason)).toEqual(['timeout', 'timeout', 'timeout', 'backoff']);

      // The fourth recall is skipped for the back-off: the provider is not called and the order is that of rerank none.
      const backedOffAt = Date.now();
      const [a4, b4] = await both();
      expect(b4.diagnostics.reranker).toEqual({ provider: 'none', reason: 'backoff' });
      expect(order(b4)).toEqual(order(a4));
      expect(calls).toBe(3);

      // Still skipped a millisecond before backoffMs has passed.
      vi.setSystemTime(backedOffAt + RERANK_DEFAULTS.backoffMs - 1);
      const [, b5] = await both();
      expect(b5.diagnostics.reranker).toEqual({ provider: 'none', reason: 'backoff' });
      expect(calls).toBe(3);

      // Once backoffMs has passed the provider is called again, and an answer inside the deadline orders the recall.
      vi.setSystemTime(backedOffAt + RERANK_DEFAULTS.backoffMs);
      holdMs = 0;
      const [, b6] = await both();
      expect(calls).toBe(4);
      expect(b6.diagnostics.reranker).toMatchObject({ provider: 'local', model: 'stub-model', revision: 'r1', candidates: expect.any(Number) });
      expect(events('memory.recall.rerank_skipped')).toHaveLength(4);
      await plain.close();
      await slow.close();
    },
  );

  it('under dense a rerank that answers blends each recalled score with its rerank score at 0.7 and 0.3, and orders the recall by the blend', async () => {
    // The judge's favourite is the trace the plain recall ranks last, named once that recall has run.
    let favourite = '';
    const plain = await memoryWith({ retrieval: 'dense' }, new WordHashEmbedder());
    const judged = await memoryWith({ retrieval: 'dense', rerank: { kind: 'llm', invoke: judgeFirst(() => favourite), model: 'judge-model' } }, new WordHashEmbedder());
    for (const mem of [plain, judged]) for (let i = 0; i < 8; i++) await plant(mem, `t${i}`, NOTE(i), at(i));
    const a = await plain.manager.retrieve('which switchback had the best view', NEUTRAL, { scopes: U1 });
    expect(a.retrieved.length).toBeGreaterThan(2);
    favourite = a.retrieved.at(-1)!.id;
    const b = await judged.manager.retrieve('which switchback had the best view', NEUTRAL, { scopes: U1 });
    expect(b.diagnostics.reranker).toMatchObject({ provider: 'llm', model: 'judge-model', candidates: a.retrieved.length });
    const rerankScores = b.diagnostics.recall!.rerankScores!;
    const before = new Map(a.retrieved.map((t) => [t.id, t.retrievalScore]));
    expect(Object.keys(rerankScores).sort()).toEqual([...before.keys()].sort());
    expect(rerankScores[favourite]).toBe(1);
    for (const trace of b.retrieved) {
      expect(trace.retrievalScore).toBeCloseTo(0.7 * before.get(trace.id)! + 0.3 * rerankScores[trace.id], 9);
    }
    const scores = b.retrieved.map((t) => t.retrievalScore);
    expect(scores).toEqual([...scores].sort((x, y) => y - x));
    // The favourite, last without the rerank, moved up.
    const place = (list: ScoredMemoryTrace[]) => list.findIndex((t) => t.id === favourite);
    expect(place(b.retrieved)).toBeLessThan(place(a.retrieved));
    // The dense ranks are the dense leg's, as without the rerank.
    expect(b.diagnostics.recall!.denseRanks).toEqual(a.diagnostics.recall!.denseRanks);
    const context = await judged.manager.assembleForPrompt('which switchback had the best view', 1600, NEUTRAL, { scopes: U1 });
    expect(context.capture!.reranker).toMatchObject({ provider: 'llm', model: 'judge-model' });
    expect(context.capture!.candidates.filter((c) => c.ranks.dense !== undefined).every((c) => typeof c.rerankScore === 'number')).toBe(true);
    expect(context.capture!.timings.rerankMs).toBeGreaterThanOrEqual(0);
    await plain.close();
    await judged.close();
  });

  it('under hybrid a rerank that answers orders the cut by 0.7 x fused / best fused + 0.3 x rerank score, keeps each fused score and relevance, and puts a reserved line after it unscored', async () => {
    // A flat embedder: the dense leg cannot tell the notes apart, so the oldest, which holds the answer, is outside the
    // dense leg's sixty and only its words find it; on a memory question it is reserved past the cut.
    let favourite = '';
    const plain = await memoryWith({ retrieval: 'hybrid' }, new FlatEmbedder());
    const judged = await memoryWith({ retrieval: 'hybrid', rerank: { kind: 'llm', invoke: judgeFirst(() => favourite), model: 'judge-model' } }, new FlatEmbedder());
    for (const mem of [plain, judged]) {
      await plant(mem, 'gold', 'The bike shed code is XQ7Z, set in March.', at(0));
      for (let i = 0; i < 65; i++) await plant(mem, `n${i}`, `Garden note ${i}: the tomatoes on row ${i} were watered.`, at(i + 1));
    }

    const a = await plain.manager.retrieve('What is the bike shed code?', NEUTRAL, { scopes: U1 });
    const plainCut = a.retrieved.map((t: ScoredMemoryTrace) => t.id);
    expect(plainCut.length).toBe(20);
    // The judge's favourite is the last candidate of the cut.
    favourite = plainCut.at(-1)!;
    const run = await judged.manager.retrieve('What is the bike shed code?', NEUTRAL, { scopes: U1 });
    const ranked = run.diagnostics.recall!.ranked!;
    const rerankScores = run.diagnostics.recall!.rerankScores!;
    const cut = run.retrieved.map((t: ScoredMemoryTrace) => t.id);
    // The same candidates as without the rerank, in another order.
    expect([...cut].sort()).toEqual([...plainCut].sort());
    expect(cut).not.toEqual(plainCut);
    expect(Object.keys(rerankScores).sort()).toEqual([...cut].sort());
    expect(Object.keys(rerankScores).length).toBe(RERANK_DEFAULTS.maxCandidates);
    const fused = new Map(ranked.map((c) => [c.id, c.fusedScore]));
    const best = Math.max(...cut.map((id) => fused.get(id)!));
    const blend = (id: string) => 0.7 * (fused.get(id)! / best) + 0.3 * rerankScores[id];
    expect(cut).toEqual([...cut].sort((x, y) => blend(y) - blend(x)));
    expect(cut.indexOf(favourite)).toBeLessThan(plainCut.indexOf(favourite));
    // The fused scores stand: every candidate of the pool has the fused score of the recall with no rerank, each scored
    // candidate carries its rerank score, and each trace keeps the relevance its line shows.
    const byId = (list: Array<{ id: string; fusedScore: number }>) => [...list].map((c) => [c.id, c.fusedScore]).sort((x, y) => String(x[0]).localeCompare(String(y[0])));
    expect(byId(ranked)).toEqual(byId(a.diagnostics.recall!.ranked!));
    for (const id of cut) expect(ranked.find((c) => c.id === id)!.rerankScore).toBe(rerankScores[id]);
    // The record lists the cut in the order the rerank gave it, in the places the cut holds in the pool; the rest of
    // the pool keeps its fused order.
    const plainRanked = a.diagnostics.recall!.ranked!.map((c) => c.id);
    expect(ranked.filter((c) => cut.includes(c.id)).map((c) => c.id)).toEqual(cut);
    expect(ranked.map((c) => c.id).filter((id) => !cut.includes(id))).toEqual(plainRanked.filter((id) => !cut.includes(id)));
    expect(ranked.map((c) => cut.includes(c.id))).toEqual(plainRanked.map((id) => plainCut.includes(id)));
    const relevance = new Map(a.retrieved.map((t) => [t.id, t.retrievalScore]));
    for (const trace of run.retrieved) expect(trace.retrievalScore).toBe(relevance.get(trace.id));
    expect(run.diagnostics.reranker).toMatchObject({ provider: 'llm', model: 'judge-model', candidates: 20 });

    const asked = await judged.manager.retrieve('Do you remember the bike shed code?', NEUTRAL, { scopes: U1 });
    expect(asked.diagnostics.recall!.reserve).toEqual({ fired: true, ids: ['gold'] });
    expect(asked.retrieved.at(-1)!.id).toBe('gold');
    expect(asked.diagnostics.recall!.rerankScores!.gold).toBeUndefined();
    expect(asked.diagnostics.recall!.ranked!.find((c) => c.id === 'gold')!.rerankScore).toBeUndefined();
    await plain.close();
    await judged.close();
  });

  it("under hybrid a supplied candidate's score, on the caller's own scale, does not shrink the recalled candidates' share of the blend", async () => {
    // A supplied score of 0.5 is thirty times the best fused score. Read as the cut's best, it would leave each recalled
    // candidate about a fiftieth of the 0.7 term, and the reranker alone would order them.
    const supplied = [{ id: 'acct', text: 'The account is on the Team plan.', scope: { scope: 'user', scopeId: 'u1' }, score: 0.5 }];
    let favourite = '';
    const plain = await memoryWith({ retrieval: 'hybrid' }, new FlatEmbedder());
    const judged = await memoryWith({ retrieval: 'hybrid', rerank: { kind: 'llm', invoke: judgeFirst(() => favourite), model: 'judge-model' } }, new FlatEmbedder());
    for (const mem of [plain, judged]) for (let i = 0; i < 65; i++) await plant(mem, `n${i}`, `Garden note ${i}: the tomatoes on row ${i} were watered.`, at(i));

    const a = await plain.manager.retrieve('What is the bike shed code?', NEUTRAL, { scopes: U1, supplied } as never);
    const plainCut = a.retrieved.map((t: ScoredMemoryTrace) => t.id);
    expect(plainCut[0]).toBe('acct');
    expect(plainCut.length).toBe(20);
    // The judge's favourite is the last recalled candidate of the cut.
    favourite = plainCut.at(-1)!;
    const run = await judged.manager.retrieve('What is the bike shed code?', NEUTRAL, { scopes: U1, supplied } as never);
    const ranked = run.diagnostics.recall!.ranked!;
    const rerankScores = run.diagnostics.recall!.rerankScores!;
    const cut = run.retrieved.map((t: ScoredMemoryTrace) => t.id);
    expect([...cut].sort()).toEqual([...plainCut].sort());
    expect(Object.keys(rerankScores).sort()).toEqual([...cut].sort());

    // Each candidate's share is its fused score over the best fused score of the cut's recalled candidates, at most 1.
    const entry = new Map(ranked.map((c) => [c.id, c]));
    const best = Math.max(...cut.filter((id) => entry.get(id)!.ranks.supplied === undefined).map((id) => entry.get(id)!.fusedScore));
    expect(entry.get('acct')!.fusedScore).toBe(0.5);
    expect(best).toBeLessThan(0.02);
    const blend = (id: string) => 0.7 * Math.min(1, entry.get(id)!.fusedScore / best) + 0.3 * rerankScores[id];
    expect(cut).toEqual([...cut].sort((x, y) => blend(y) - blend(x)));
    // The favourite moved up, and not past the recalled candidate the fused order ranks first.
    expect(cut.indexOf(favourite)).toBeLessThan(plainCut.indexOf(favourite));
    expect(cut.indexOf(favourite)).toBeGreaterThan(cut.indexOf(plainCut[1]));
    await plain.close();
    await judged.close();
  });

  it('with the capture off a rerank still orders the recall, and the retrieval carries no rerank record', async () => {
    let favourite = '';
    const recorded = await memoryWith({ rerank: { kind: 'llm', invoke: judgeFirst(() => favourite), model: 'judge-model' } }, new WordHashEmbedder());
    const off = await memoryWith({ capture: 'off', rerank: { kind: 'llm', invoke: judgeFirst(() => favourite), model: 'judge-model' } }, new WordHashEmbedder());
    const plain = await memoryWith(undefined, new WordHashEmbedder());
    for (const mem of [recorded, off, plain]) for (let i = 0; i < 8; i++) await plant(mem, `t${i}`, NOTE(i), at(i));
    const p = await plain.manager.retrieve('which switchback had the best view', NEUTRAL, { scopes: U1 });
    favourite = p.retrieved.at(-1)!.id;
    const a = await recorded.manager.retrieve('which switchback had the best view', NEUTRAL, { scopes: U1 });
    const b = await off.manager.retrieve('which switchback had the best view', NEUTRAL, { scopes: U1 });
    expect(a.diagnostics.reranker).toBeDefined();
    expect(b.diagnostics.reranker).toBeUndefined();
    expect(b.diagnostics.recall).toBeUndefined();
    expect(b.retrieved.map((t) => t.id)).toEqual(a.retrieved.map((t) => t.id));
    expect(b.retrieved.map((t) => t.id)).not.toEqual(p.retrieved.map((t) => t.id));
    for (const mem of [recorded, off, plain]) await mem.close();
  });

  it('a rerank applied to a built manager reaches the next turn, and one taken away stops', async () => {
    const mem = await memoryWith(undefined, new WordHashEmbedder());
    for (let i = 0; i < 4; i++) await plant(mem, `t${i}`, NOTE(i), at(i));
    let calls = 0;
    const invoke = async (system: string, user: string) => {
      calls += 1;
      return judgeFirst('t3')(system, user);
    };
    await mem.manager.applyRecallConfig!({ rerank: { kind: 'llm', invoke, model: 'judge-model' } });
    const on = await mem.manager.assembleForPrompt('which switchback had the best view', 1600, NEUTRAL, { scopes: U1 });
    expect(on.capture!.reranker.provider).toBe('llm');
    expect(calls).toBeGreaterThan(0);
    // A call that names another setting leaves the reranker as it is.
    await mem.manager.applyRecallConfig!({ budget: { totalTokens: 1200 } });
    expect(mem.manager.getConfig().recall).toMatchObject({ budget: { totalTokens: 1200 }, rerank: { kind: 'llm', model: 'judge-model' } });
    const kept = calls;
    const still = await mem.manager.assembleForPrompt('which switchback had the best view', 1600, NEUTRAL, { scopes: U1 });
    expect(still.capture!.reranker.provider).toBe('llm');
    expect(calls).toBeGreaterThan(kept);
    const after = calls;
    await mem.manager.applyRecallConfig!({ rerank: 'none' });
    const off = await mem.manager.assembleForPrompt('which switchback had the best view', 1600, NEUTRAL, { scopes: U1 });
    expect(off.capture!.reranker).toEqual({ provider: 'none', reason: 'none_configured' });
    expect(calls).toBe(after);
    await expect(mem.manager.applyRecallConfig!({ rerank: { kind: 'cohere' } } as never)).rejects.toThrow('memory.recall.rerank');
    expect(mem.manager.getConfig().recall?.rerank).toBe('none');
    await mem.close();
  });

  it("a persona's recall.rerank reaches the manager, and the agent's own memory.recall.rerank replaces it", async () => {
    let personaCalls = 0;
    const personaRerank = {
      kind: 'llm' as const,
      model: 'persona-judge',
      invoke: async (system: string, user: string) => {
        personaCalls += 1;
        return judgeFirst('t0')(system, user);
      },
    };
    const fromPersona = await memoryWith(undefined, new WordHashEmbedder(), undefined, { recall: { rerank: personaRerank } });
    const replaced = await memoryWith({ rerank: 'none' }, new WordHashEmbedder(), undefined, { recall: { rerank: personaRerank } });
    for (const mem of [fromPersona, replaced]) for (let i = 0; i < 4; i++) await plant(mem, `t${i}`, NOTE(i), at(i));
    const a = await fromPersona.manager.assembleForPrompt('which switchback had the best view', 1600, NEUTRAL, { scopes: U1 });
    expect(a.capture!.reranker).toMatchObject({ provider: 'llm', model: 'persona-judge' });
    const seen = personaCalls;
    expect(seen).toBeGreaterThan(0);
    const b = await replaced.manager.assembleForPrompt('which switchback had the best view', 1600, NEUTRAL, { scopes: U1 });
    expect(b.capture!.reranker).toEqual({ provider: 'none', reason: 'none_configured' });
    expect(personaCalls).toBe(seen);
    await fromPersona.close();
    await replaced.close();
  });

  it("a session's view of the manager reranks as the manager does, and shutting the manager down stops the reranker", async () => {
    const seen: string[] = [];
    const mem = await memoryWith({ rerank: { kind: 'llm', invoke: judgeFirst('t0', seen), model: 'judge-model' } }, new WordHashEmbedder());
    for (let i = 0; i < 4; i++) await plant(mem, `t${i}`, NOTE(i), at(i));
    const session = mem.manager.forSession();
    const context = await session.assembleForPrompt('which switchback had the best view', 1600, NEUTRAL, { scopes: U1 });
    expect(context.capture!.reranker).toMatchObject({ provider: 'llm', model: 'judge-model' });
    expect(seen.length).toBeGreaterThan(0);
    await expect(session.recallReady!()).resolves.toBeUndefined();
    const pipeline = (mem.manager as unknown as { recall: { reranker: unknown } }).recall;
    expect(pipeline.reranker).not.toBeNull();
    await mem.close();
    expect(pipeline.reranker).toBeNull();
    await expect(mem.manager.retrieve('which switchback had the best view', NEUTRAL, { scopes: U1 })).rejects.toThrow('not initialized');
  });

  it.each(['dense', 'hybrid'] as const)('under %s a memory deleted while the rerank runs is not in the result or the ranking', async (retrieval) => {
    // The judge deletes the first candidate of its ranking call before it answers, then ranks them as it was sent them.
    let mem: Awaited<ReturnType<typeof memoryWith>> | undefined;
    let deleted: string | undefined;
    const invoke = async (system: string, user: string): Promise<string> => {
      if (system.includes('relevance scorer')) return JSON.stringify((user.match(/^\[\d+\]/gm) ?? []).map(() => 5));
      const ids = [...user.matchAll(/^\[([^\]]+)\]/gm)].map((m) => m[1]);
      if (deleted === undefined) {
        deleted = ids[0];
        await mem!.manager.getStore().softDelete(ids[0]);
      }
      return JSON.stringify(ids);
    };
    mem = await memoryWith({ retrieval, rerank: { kind: 'llm', invoke, model: 'judge-model' } }, new WordHashEmbedder());
    for (let i = 0; i < 8; i++) await plant(mem, `t${i}`, NOTE(i), at(i));
    const result = await mem.manager.retrieve('which switchback had the best view', NEUTRAL, { scopes: U1 });
    expect(deleted).toBeDefined();
    expect(result.diagnostics.reranker).toMatchObject({ provider: 'llm', model: 'judge-model' });
    expect(result.retrieved.length).toBeGreaterThan(0);
    expect(result.retrieved.map((t) => t.id)).not.toContain(deleted);
    if (retrieval === 'hybrid') {
      // The record lists every other candidate once, the reranked cut in the order the result shows it.
      const ranked = result.diagnostics.recall!.ranked!.map((c) => c.id);
      expect(ranked).not.toContain(deleted);
      expect(new Set(ranked).size).toBe(ranked.length);
      const shown = result.retrieved.map((t) => t.id);
      expect(ranked.filter((id) => shown.includes(id))).toEqual(shown);
    }
    await mem.close();
  });

  it('supplying an invoker for rerank attaches no HyDE retriever', async () => {
    const mem = await memoryWith({ rerank: { kind: 'llm', invoke: async () => '[]', model: 'judge-model' } }, new WordHashEmbedder());
    expect(mem.manager.getHydeRetriever()).toBeNull();
    await mem.close();
  });

  it('under hybrid maxCandidates > topK reranks the broader pool before slicing to topK, updates ranked cleanly, deduplicates promoted reserve hits, and falls back on error', async () => {
    // 95 garden notes + 1 older gold note outside dense's ordinary 60 (topK 20 x overFetch 3). Under RRF
    // (0.7 dense / 0.3 exact_words, k=60), dense ranks 1..60 score 0.7/61..0.7/120 while gold (exact_words: 1,
    // no dense) scores 0.3/61 = 0.004918, landing at fused rank #61. Keeping leg fetch at 60 and sizing the rerank
    // window inside `kept` (min(maxCandidates=90, kept.length=61) = 61) lets gold enter the rerank window, blend to
    // 0.7 * (0.3/0.7) + 0.3 * 1 = 0.6000 (beating dense rank #12's 0.5931), and climb into the top 20.
    const plain = await memoryWith({ retrieval: 'hybrid' }, new FlatEmbedder());
    const broad = await memoryWith({ retrieval: 'hybrid' }, new FlatEmbedder());
    const failing = await memoryWith({ retrieval: 'hybrid' }, new FlatEmbedder());
    for (const mem of [plain, broad, failing]) {
      await plant(mem, 'gold', 'The bike shed code is XQ7Z, set in March.', at(0));
      for (let i = 0; i < 95; i++) await plant(mem, `n${i}`, `Garden note ${i}: the tomatoes on row ${i} were watered.`, at(i + 1));
    }

    const seenIds: string[][] = [];
    await rerankWith(
      broad.manager,
      {
        providerId: 'local',
        isAvailable: async () => true,
        rerank: async ({ documents }) => {
          seenIds.push(documents.map((d) => d.id));
          return {
            results: documents.map((d) => ({
              id: d.id,
              content: d.content,
              relevanceScore: d.id === 'gold' ? 1 : 0,
            })),
            diagnostics: { providerId: 'local', modelId: 'stub-model', latencyMs: 1, documentsProcessed: documents.length },
          };
        },
      },
      { maxCandidates: 90 },
    );
    await rerankWith(
      failing.manager,
      {
        providerId: 'local',
        isAvailable: async () => true,
        rerank: async () => {
          throw new Error('provider down');
        },
      },
      { maxCandidates: 90 },
    );

    const plainRun = await plain.manager.retrieve('What is the bike shed code?', NEUTRAL, { scopes: U1, topK: 20 });
    const plainCut = plainRun.retrieved.map((t) => t.id);
    expect(plainCut).toHaveLength(20);
    expect(plainCut).not.toContain('gold');

    const broadRun = await broad.manager.retrieve('What is the bike shed code?', NEUTRAL, { scopes: U1, topK: 20 });
    const broadCut = broadRun.retrieved.map((t) => t.id);
    expect(seenIds[0]).toHaveLength(61);
    expect(seenIds[0]).toContain('gold');
    expect(broadRun.diagnostics.reranker).toMatchObject({ provider: 'local', model: 'stub-model', revision: 'r1', candidates: 61 });
    expect(broadCut).toHaveLength(20);
    expect(broadCut).toContain('gold');
    expect(broadCut.indexOf('gold')).toBe(11);
    const demotedId = plainCut[19];
    expect(broadCut).not.toContain(demotedId);

    const ranked = broadRun.diagnostics.recall!.ranked!;
    expect(new Set(ranked.map((c) => c.id)).size).toBe(ranked.length);
    expect(ranked.slice(0, 20).map((c) => c.id)).toEqual(broadCut);
    const rest = ranked.slice(20);
    expect(rest[0].id).toBe(demotedId);
    expect(rest.map((c) => c.fusedScore)).toEqual([...rest.map((c) => c.fusedScore)].sort((a, b) => b - a));
    expect(ranked.find((c) => c.id === 'gold')!.rerankScore).toBe(1);

    // Memory question: reserveFor selects gold (beyond fused topK: 20), but reranking promoted gold into shownCut,
    // so gold appears once in retrieved and is not marked reserve: true.
    const askedRun = await broad.manager.retrieve('Do you remember the bike shed code?', NEUTRAL, { scopes: U1, topK: 20 });
    const askedIds = askedRun.retrieved.map((t) => t.id);
    expect(askedIds).toHaveLength(20);
    expect(askedIds.filter((id) => id === 'gold')).toHaveLength(1);
    expect(askedRun.diagnostics.recall!.reserve).toEqual({ fired: true, ids: [] });
    expect(askedRun.diagnostics.recall!.ranked!.find((c) => c.id === 'gold')!.reserve).toBeUndefined();

    // Failing rerank falls back cleanly to kept.slice(0, topK), preserving reserve on memory questions.
    const failedRun = await failing.manager.retrieve('What is the bike shed code?', NEUTRAL, { scopes: U1, topK: 20 });
    expect(failedRun.diagnostics.reranker).toEqual({ provider: 'none', reason: 'error' });
    expect(failedRun.retrieved.map((t) => t.id)).toEqual(plainCut);

    const plainAsked = await plain.manager.retrieve('Do you remember the bike shed code?', NEUTRAL, { scopes: U1, topK: 20 });
    const failedAsked = await failing.manager.retrieve('Do you remember the bike shed code?', NEUTRAL, { scopes: U1, topK: 20 });
    expect(failedAsked.diagnostics.reranker).toEqual({ provider: 'none', reason: 'error' });
    expect(failedAsked.retrieved.map((t) => t.id)).toEqual(plainAsked.retrieved.map((t) => t.id));
    expect(failedAsked.diagnostics.recall!.reserve).toEqual({ fired: true, ids: ['gold'] });

    await plain.close();
    await broad.close();
    await failing.close();
  });

  it('under hybrid maxCandidates > topK * overFetch keeps supplied admission capped at topK * overFetch and preserves reserve eligibility on fallback', async () => {
    const plain = await memoryWith({ retrieval: 'hybrid' }, new FlatEmbedder());
    const broad = await memoryWith({ retrieval: 'hybrid' }, new FlatEmbedder());
    const failing = await memoryWith({ retrieval: 'hybrid' }, new FlatEmbedder());
    for (const mem of [plain, broad, failing]) {
      await plant(mem, 'gold', 'The bike shed code is XQ7Z, set in March.', at(0));
      for (let i = 0; i < 20; i++) await plant(mem, `n${i}`, `Garden note ${i}: the tomatoes on row ${i} were watered.`, at(i + 1));
    }

    await rerankWith(
      broad.manager,
      {
        providerId: 'local',
        isAvailable: async () => true,
        rerank: async ({ documents }) => ({
          results: documents.map((d) => ({ id: d.id, content: d.content, relevanceScore: 0.5 })),
          diagnostics: { providerId: 'local', modelId: 'stub-model', latencyMs: 1, documentsProcessed: documents.length },
        }),
      },
      { maxCandidates: 90 },
    );
    await rerankWith(
      failing.manager,
      {
        providerId: 'local',
        isAvailable: async () => true,
        rerank: async () => {
          throw new Error('provider down');
        },
      },
      { maxCandidates: 90 },
    );

    // At topK: 5, baseline fetch is 5 * 3 = 15. Twenty supplied entries must still reject 5 as ineligible.
    const supplied = Array.from({ length: 20 }, (_, i) => ({
      id: `sup-${i}`,
      text: `Supplied account record ${i}: entitlement tier ${i}.`,
      scope: U1[0],
      score: 0.5 - i * 0.01,
    }));
    const withSupplied = await broad.manager.retrieve('What is the bike shed code?', NEUTRAL, {
      scopes: U1,
      topK: 5,
      supplied,
    } as never);
    expect(withSupplied.diagnostics.recall!.suppliedRejected).toEqual({ outOfScope: 0, ineligible: 5 });
    const rankedIds = new Set(withSupplied.diagnostics.recall!.ranked!.map((c) => c.id));
    for (let i = 15; i < 20; i++) expect(rankedIds.has(`sup-${i}`)).toBe(false);

    // At topK: 5 with maxCandidates: 90 and a failing rerank, dense stays at fetch=15 so gold stays outside dense
    // and retains exact-words reserve eligibility on memory questions, matching ordinary recall.
    const plainAsked = await plain.manager.retrieve('Do you remember the bike shed code?', NEUTRAL, { scopes: U1, topK: 5 });
    const failedAsked = await failing.manager.retrieve('Do you remember the bike shed code?', NEUTRAL, { scopes: U1, topK: 5 });
    expect(failedAsked.diagnostics.reranker).toEqual({ provider: 'none', reason: 'error' });
    expect(plainAsked.diagnostics.recall!.reserve).toEqual({ fired: true, ids: ['gold'] });
    expect(failedAsked.diagnostics.recall!.reserve).toEqual({ fired: true, ids: ['gold'] });
    expect(failedAsked.retrieved.map((t) => t.id)).toEqual(plainAsked.retrieved.map((t) => t.id));

    await plain.close();
    await broad.close();
    await failing.close();
  });

  it('under hybrid maxCandidates > topK preserves duplicateOf slots in ranked while moving promoted candidates ahead of demoted ones', async () => {
    const mem = await memoryWith({ retrieval: 'hybrid' }, new FlatEmbedder());
    for (let i = 0; i < 5; i++) await plant(mem, `m${i}`, `Ledger entry ${i}: parcel ${i} cleared customs.`, at(i));
    await plant(mem, 'm5dup', 'Ledger entry 5: parcel 5 cleared customs!', at(5));
    await plant(mem, 'm5', 'Ledger entry 5: parcel 5 cleared customs.', at(6));

    await rerankWith(
      mem.manager,
      {
        providerId: 'local',
        isAvailable: async () => true,
        rerank: async ({ documents }) => ({
          results: documents.map((d) => ({ id: d.id, content: d.content, relevanceScore: d.id === 'm0' ? 1 : 0 })),
          diagnostics: { providerId: 'local', modelId: 'stub-model', latencyMs: 1, documentsProcessed: documents.length },
        }),
      },
      { maxCandidates: 6 },
    );

    const run = await mem.manager.retrieve('What about the harbor ferry?', NEUTRAL, { scopes: U1, topK: 3 });
    const cut = run.retrieved.map((t) => t.id);
    expect(cut).toEqual(['m0', 'm5', 'm4']);
    const ranked = run.diagnostics.recall!.ranked!;
    expect(new Set(ranked.map((c) => c.id)).size).toBe(ranked.length);
    expect(ranked.filter((c) => cut.includes(c.id)).map((c) => c.id)).toEqual(cut);
    expect(ranked[1]).toMatchObject({ id: 'm5dup', duplicateOf: 'm5' });
    expect(ranked.filter((c) => !cut.includes(c.id) && c.duplicateOf === undefined).map((c) => c.id)).toEqual(['m3', 'm2', 'm1']);
    await mem.close();
  });

  it('under dense maxCandidates > topK bounds over-fetch to topK * overFetch, skips widening while loading, promotes a lower-ranked dense hit, retains denseRanks, and falls back on error', async () => {
    const question = 'Which trail note mentions the overlook?';
    const vectors: Record<string, readonly number[]> = { [question]: QUESTION_VECTOR };
    for (let i = 0; i < 20; i++) {
      vectors[NOTE(i)] = vectorAtCosine(0.99 - i * 0.01, (i % 30) + 1);
    }

    const baseline = await memoryWith({ retrieval: 'dense' }, new FixedVectorEmbedder(vectors));
    const plain = await memoryWith({ retrieval: 'dense' }, new FixedVectorEmbedder(vectors));
    const broad = await memoryWith({ retrieval: 'dense' }, new FixedVectorEmbedder(vectors));
    const failing = await memoryWith({ retrieval: 'dense' }, new FixedVectorEmbedder(vectors));
    const loadingMem = await memoryWith({ retrieval: 'dense' }, new FixedVectorEmbedder(vectors));
    for (const mem of [baseline, plain, broad, failing, loadingMem]) {
      for (let i = 0; i < 20; i++) await plant(mem, `t${i}`, NOTE(i), at(19 - i));
    }

    const seenIds: string[][] = [];
    // Set an oversized maxCandidates (500) with topK: 5 to confirm widening is bounded to topK * overFetch (15).
    await rerankWith(
      broad.manager,
      {
        providerId: 'local',
        isAvailable: async () => true,
        rerank: async ({ documents }) => {
          seenIds.push(documents.map((d) => d.id));
          return {
            results: documents.map((d) => ({
              id: d.id,
              content: d.content,
              relevanceScore: d.id === 't14' ? 1 : 0,
            })),
            diagnostics: { providerId: 'local', modelId: 'stub-model', latencyMs: 1, documentsProcessed: documents.length },
          };
        },
      },
      { maxCandidates: 500 },
    );
    await rerankWith(
      failing.manager,
      {
        providerId: 'local',
        isAvailable: async () => true,
        rerank: async () => {
          throw new Error('provider down');
        },
      },
      { maxCandidates: 500 },
    );

    // A reranker still loading must not widen dense retrieval at all.
    let finishLoad: (() => void) | undefined;
    const loadingReranker = new RecallReranker(
      { ...LOCAL, maxCandidates: 500 },
      {
        createProvider: () =>
          provider(reversed, {
            initialize: () =>
              new Promise<void>((resolve) => {
                finishLoad = resolve;
              }),
          }) as never,
      },
    );
    loadingReranker.start();
    (loadingMem.manager as unknown as { recall: { reranker: RecallReranker | null } }).recall.reranker = loadingReranker;
    const querySpy = vi.spyOn(loadingMem.manager.getStore(), 'query');
    const whileLoading = await loadingMem.manager.retrieve(question, NEUTRAL, { scopes: U1, topK: 5 });
    expect(whileLoading.diagnostics.reranker).toEqual({ provider: 'none', reason: 'loading' });
    expect(querySpy.mock.calls[0][2]?.topK).toBe(5);
    expect(whileLoading.retrieved.map((t) => t.id)).toEqual(['t0', 't1', 't2', 't3', 't4']);
    finishLoad?.();
    await loadingReranker.ready();

    const plainFull = await baseline.manager.retrieve(question, NEUTRAL, { scopes: U1, topK: 15 });
    const scoreBefore = new Map(plainFull.retrieved.map((t) => [t.id, t.retrievalScore]));

    const plainTop5 = await plain.manager.retrieve(question, NEUTRAL, { scopes: U1, topK: 5 });
    expect(plainTop5.retrieved.map((t) => t.id)).toEqual(['t0', 't1', 't2', 't3', 't4']);

    const broadRun = await broad.manager.retrieve(question, NEUTRAL, { scopes: U1, topK: 5 });
    expect(seenIds[0]).toHaveLength(15);
    expect(seenIds[0]).toContain('t14');
    expect(broadRun.diagnostics.reranker).toMatchObject({ provider: 'local', model: 'stub-model', revision: 'r1', candidates: 15 });
    expect(broadRun.retrieved.map((t) => t.id)).toEqual(['t14', 't0', 't1', 't2', 't3']);
    expect(broadRun.diagnostics.recall!.denseRanks.t14).toBe(15);
    expect(broadRun.diagnostics.recall!.rerankScores!.t14).toBe(1);
    expect(broadRun.retrieved[0].retrievalScore).toBeCloseTo(0.7 * scoreBefore.get('t14')! + 0.3 * 1, 9);

    // Failing rerank falls back cleanly to exact baseline topK with untouched scores and byte-identical context.
    const failedRun = await failing.manager.retrieve(question, NEUTRAL, { scopes: U1, topK: 5 });
    expect(failedRun.diagnostics.reranker).toEqual({ provider: 'none', reason: 'error' });
    expect(failedRun.retrieved.map((t) => t.id)).toEqual(['t0', 't1', 't2', 't3', 't4']);
    expect(failedRun.retrieved.map((t) => t.retrievalScore)).toEqual(plainTop5.retrieved.map((t) => t.retrievalScore));
    expect(failedRun.diagnostics.recall!.denseRanks).toEqual(plainTop5.diagnostics.recall!.denseRanks);

    const plainBlock = await plain.manager.assembleForPrompt(question, 1600, NEUTRAL, { scopes: U1, topK: 5 });
    const failedBlock = await failing.manager.assembleForPrompt(question, 1600, NEUTRAL, { scopes: U1, topK: 5 });
    expect(failedBlock.capture!.reranker).toEqual({ provider: 'none', reason: 'error' });
    expect(failedBlock.contextText).toBe(plainBlock.contextText);

    await baseline.close();
    await plain.close();
    await broad.close();
    await failing.close();
    await loadingMem.close();
  });

  it('under dense a failed rerank preserves the exact baseline topK candidate set even when widened vector neighbors score higher cognitively or top-1 fails usableFor', async () => {
    const question = 'Which lighthouse note matters most?';
    const vectors: Record<string, readonly number[]> = {
      [question]: QUESTION_VECTOR,
      'Lighthouse note A: old direct match.': vectorAtCosine(0.99, 1),
      'Lighthouse note B: second direct match.': vectorAtCosine(0.95, 2),
      'Lighthouse note C: fresh high-strength neighbor.': vectorAtCosine(0.75, 3),
    };
    const now = Date.now();
    const plantCognitive = async (mem: Awaited<ReturnType<typeof memoryWith>>) => {
      await plant(mem, 'n0', 'Lighthouse note A: old direct match.', { ...at(0), encodingStrength: 0.1, stability: 0.1 });
      await plant(mem, 'n1', 'Lighthouse note B: second direct match.', { ...at(0), encodingStrength: 0.1, stability: 0.1 });
      await plant(mem, 'n2', 'Lighthouse note C: fresh high-strength neighbor.', {
        createdAt: now,
        updatedAt: now,
        lastAccessedAt: now,
        encodingStrength: 1.0,
        stability: 1e12,
        provenance: { sourceType: 'user_statement', sourceTimestamp: now, confidence: 1, verificationCount: 0 },
      });
    };

    const plain = await memoryWith({ retrieval: 'dense' }, new FixedVectorEmbedder(vectors));
    const failing = await memoryWith({ retrieval: 'dense' }, new FixedVectorEmbedder(vectors));
    const broad = await memoryWith({ retrieval: 'dense' }, new FixedVectorEmbedder(vectors));
    for (const mem of [plain, failing, broad]) await plantCognitive(mem);

    await rerankWith(
      failing.manager,
      {
        providerId: 'local',
        isAvailable: async () => true,
        rerank: async () => {
          throw new Error('provider down');
        },
      },
      { maxCandidates: 3 },
    );
    await rerankWith(
      broad.manager,
      {
        providerId: 'local',
        isAvailable: async () => true,
        rerank: async ({ documents }) => ({
          results: documents.map((d) => ({ id: d.id, content: d.content, relevanceScore: d.id === 'n2' ? 1 : 0 })),
          diagnostics: { providerId: 'local', modelId: 'stub-model', latencyMs: 1, documentsProcessed: documents.length },
        }),
      },
      { maxCandidates: 3 },
    );

    // At topK: 1, ordinary recall considers only topK * 2 = 2 vector neighbors (n0, n1), so n0 wins.
    // Widening for maxCandidates: 3 brings n2 into the shortlist where n2 outscores n0 cognitively, yet a failing
    // rerank must still return n0 identically to plain recall while a succeeding rerank can promote n2.
    const plainRes = await plain.manager.retrieve(question, NEUTRAL, { scopes: U1, topK: 1 });
    const failedRes = await failing.manager.retrieve(question, NEUTRAL, { scopes: U1, topK: 1 });
    const broadRes = await broad.manager.retrieve(question, NEUTRAL, { scopes: U1, topK: 1 });
    expect(plainRes.retrieved.map((t) => t.id)).toEqual(['n0']);
    expect(failedRes.diagnostics.reranker).toEqual({ provider: 'none', reason: 'error' });
    expect(failedRes.retrieved.map((t) => t.id)).toEqual(['n0']);
    expect(failedRes.retrieved[0].retrievalScore).toBe(plainRes.retrieved[0].retrievalScore);
    expect(broadRes.retrieved.map((t) => t.id)).toEqual(['n2']);

    await plain.close();
    await failing.close();
    await broad.close();

    // usableFor at topK: 1: when the baseline #1 hit is ineligible, a failed rerank must still return [] with
    // ineligible: 1 instead of backfilling from widened candidates.
    const authQuestion = 'Which harbor pass is authorized?';
    const authVectors: Record<string, readonly number[]> = {
      [authQuestion]: QUESTION_VECTOR,
      'Harbor pass restricted token 99.': vectorAtCosine(0.99, 1),
      'Harbor pass allowed token 42.': vectorAtCosine(0.80, 2),
    };
    const authPlain = await memoryWith({ retrieval: 'dense' }, new FixedVectorEmbedder(authVectors));
    const authFailing = await memoryWith({ retrieval: 'dense' }, new FixedVectorEmbedder(authVectors));
    for (const mem of [authPlain, authFailing]) {
      await plant(mem, 'blocked', 'Harbor pass restricted token 99.', {
        ...at(1),
        policy: { usableForAuthorization: false, usableForPersonalization: true, usableForFactClaim: true },
      });
      await plant(mem, 'allowed', 'Harbor pass allowed token 42.', {
        ...at(0),
        policy: { usableForAuthorization: true, usableForPersonalization: true, usableForFactClaim: true },
      });
    }
    await rerankWith(
      authFailing.manager,
      {
        providerId: 'local',
        isAvailable: async () => true,
        rerank: async () => {
          throw new Error('provider down');
        },
      },
      { maxCandidates: 3 },
    );

    const authPlainRes = await authPlain.manager.retrieve(authQuestion, NEUTRAL, { scopes: U1, topK: 1, usableFor: 'authorization' });
    const authFailedRes = await authFailing.manager.retrieve(authQuestion, NEUTRAL, { scopes: U1, topK: 1, usableFor: 'authorization' });
    expect(authPlainRes.retrieved).toEqual([]);
    expect(authFailedRes.retrieved).toEqual([]);
    expect(authFailedRes.diagnostics.recall!.legs).toEqual([
      expect.objectContaining({ leg: 'dense', ran: true, candidates: 0, ineligible: 1 }),
    ]);

    await authPlain.close();
    await authFailing.close();
  });

  it('under dense unshown widened candidates at topK: 1 neither form Hebbian CO_ACTIVATED links nor escape RIF forgetting', async () => {
    const question = 'Which mooring buoy holds the spar?';
    const texts = [
      'Mooring buoy alpha holds the cedar spar.',
      'Mooring buoy beta holds the pine spar.',
      'Mooring buoy gamma holds the oak spar.',
    ];
    const vectors: Record<string, readonly number[]> = {
      [question]: QUESTION_VECTOR,
      [texts[0]]: vectorAtCosine(0.99, 1),
      [texts[1]]: vectorAtCosine(0.90, 2),
      [texts[2]]: vectorAtCosine(0.80, 3),
    };

    const setup = async () => {
      const mem = await memoryWith({ retrieval: 'dense' }, new FixedVectorEmbedder(vectors));
      const store = mem.manager.getStore();
      (store as unknown as { mechanismsEngine: CognitiveMechanismsEngine }).mechanismsEngine = new CognitiveMechanismsEngine({
        retrievalInducedForgetting: { enabled: true, suppressionFactor: 0.25, maxSuppressionsPerQuery: 5 },
      });
      const encoded = [];
      for (const text of texts) {
        const t = await mem.manager.encode(text, NEUTRAL, 'neutral', { scope: 'user', scopeId: 'u1', type: 'semantic' });
        const cached = store.getTrace(t.id)!;
        cached.encodingStrength = 0.5;
        cached.stability = 1.0;
        encoded.push(t.id);
      }
      return { mem, ids: encoded };
    };

    const failingCtx = await setup();
    const failingGraph = failingCtx.mem.manager.getGraph()!;
    const failingCoActSpy = vi.spyOn(failingGraph, 'recordCoActivation');
    await rerankWith(
      failingCtx.mem.manager,
      {
        providerId: 'local',
        isAvailable: async () => true,
        rerank: async () => {
          throw new Error('provider down');
        },
      },
      { maxCandidates: 3 },
    );

    const failedRun = await failingCtx.mem.manager.retrieve(question, NEUTRAL, { scopes: U1, topK: 1 });
    expect(failedRun.retrieved.map((t) => t.id)).toEqual([failingCtx.ids[0]]);
    expect(failingCoActSpy).toHaveBeenCalledTimes(1);
    expect(failingCoActSpy.mock.calls[0][0]).toEqual([failingCtx.ids[0]]);
    for (const id of failingCtx.ids) {
      expect(failingGraph.getEdges(id, 'CO_ACTIVATED')).toEqual([]);
    }
    // Baseline competitor (index 1, inside topK * 2 = 2) experienced RIF suppression; index 2 stayed outside baseline.
    expect(failingCtx.mem.manager.getStore().getTrace(failingCtx.ids[1])!.stability).toBeCloseTo(0.75, 9);
    expect(failingCtx.mem.manager.getStore().getTrace(failingCtx.ids[2])!.stability).toBeCloseTo(1.0, 9);
    await failingCtx.mem.close();

    const broadCtx = await setup();
    const broadGraph = broadCtx.mem.manager.getGraph()!;
    const broadCoActSpy = vi.spyOn(broadGraph, 'recordCoActivation');
    await rerankWith(
      broadCtx.mem.manager,
      {
        providerId: 'local',
        isAvailable: async () => true,
        rerank: async ({ documents }) => ({
          results: documents.map((d) => ({
            id: d.id,
            content: d.content,
            relevanceScore: d.id === broadCtx.ids[2] ? 1 : 0,
          })),
          diagnostics: { providerId: 'local', modelId: 'stub-model', latencyMs: 1, documentsProcessed: documents.length },
        }),
      },
      { maxCandidates: 3 },
    );

    const broadRun = await broadCtx.mem.manager.retrieve(question, NEUTRAL, { scopes: U1, topK: 1 });
    expect(broadRun.retrieved.map((t) => t.id)).toEqual([broadCtx.ids[2]]);
    expect(broadCoActSpy).toHaveBeenCalledTimes(1);
    expect(broadCoActSpy.mock.calls[0][0]).toEqual([broadCtx.ids[2]]);
    for (const id of broadCtx.ids) {
      expect(broadGraph.getEdges(id, 'CO_ACTIVATED')).toEqual([]);
    }
    // Both unselected candidates from the widened rerank window were suppressed by RIF rather than exempted.
    expect(broadCtx.mem.manager.getStore().getTrace(broadCtx.ids[0])!.stability).toBeCloseTo(0.75, 9);
    expect(broadCtx.mem.manager.getStore().getTrace(broadCtx.ids[1])!.stability).toBeCloseTo(0.75, 9);
    await broadCtx.mem.close();
  });

  it('under dense Brain-backed scoped recall, a GraphRAG fallback extra that overlapped widened dense hits is still durably revalidated and dropped on refile or outage', async () => {
    const question = 'Which quay stores the brass lantern?';
    const vectors: Record<string, readonly number[]> = {
      [question]: QUESTION_VECTOR,
      'Quay note 0: brass lantern logbook.': vectorAtCosine(0.99, 1),
      'Quay note 1: iron anchor manifest.': vectorAtCosine(0.95, 2),
      'Quay note 2: hemp rope tally.': vectorAtCosine(0.90, 3),
      'Quay note 3: copper lantern ledger.': vectorAtCosine(0.85, 4),
    };

    // Case 1: cross-process durable refile of t3 while a failing rerank runs (with zero GraphRAG context items).
    const dir1 = mkdtempSync(path.join(os.tmpdir(), 'recall-rerank-refile-'));
    const brain1 = await Brain.openSqlite(path.join(dir1, 'brain.sqlite'), { brainId: 'rerank-refile' });
    const mem1 = await memoryWith({ retrieval: 'dense' }, new FixedVectorEmbedder(vectors), brain1);
    try {
      await plant(mem1, 't0', 'Quay note 0: brass lantern logbook.', at(3));
      await plant(mem1, 't1', 'Quay note 1: iron anchor manifest.', at(2));
      await plant(mem1, 't2', 'Quay note 2: hemp rope tally.', at(1));
      await plant(mem1, 't3', 'Quay note 3: copper lantern ledger.', at(0));

      const t3Trace = mem1.manager.getStore().getTrace('t3')!;
      (mem1.manager as unknown as { graphRag: unknown }).graphRag = {
        queryTimeoutMs: 5000,
        isDeleting: () => false,
        dispose: async () => undefined,
        query: async () => ({
          leg: 'graph_rag',
          ran: true,
          traces: [t3Trace],
          ineligible: 0,
          ms: 1,
          contextLines: [],
          contextItems: [],
        }),
      };

      await rerankWith(
        mem1.manager,
        {
          providerId: 'local',
          isAvailable: async () => true,
          rerank: async () => {
            // Simulate another process moving t3 out of u1 while traceCache still holds u1.
            await brain1.run('UPDATE memory_traces SET scope_id = ? WHERE brain_id = ? AND id = ?', ['other-user', brain1.brainId, 't3']);
            throw new Error('provider down');
          },
        },
        { maxCandidates: 4 },
      );

      const res1 = await mem1.manager.retrieve(question, NEUTRAL, { scopes: U1, topK: 2 });
      expect(res1.diagnostics.reranker).toEqual({ provider: 'none', reason: 'error' });
      expect(res1.retrieved.map((t) => t.id)).toEqual(['t0', 't1']);
    } finally {
      await mem1.close();
      await brain1.close();
      rmSync(dir1, { recursive: true, force: true });
    }

    // Case 2: durable verification outage drops the GraphRAG-only fallback addition while keeping baseline dense hits.
    const dir2 = mkdtempSync(path.join(os.tmpdir(), 'recall-rerank-outage-'));
    const brain2 = await Brain.openSqlite(path.join(dir2, 'brain.sqlite'), { brainId: 'rerank-outage' });
    const mem2 = await memoryWith({ retrieval: 'dense' }, new FixedVectorEmbedder(vectors), brain2);
    try {
      await plant(mem2, 't0', 'Quay note 0: brass lantern logbook.', at(3));
      await plant(mem2, 't1', 'Quay note 1: iron anchor manifest.', at(2));
      await plant(mem2, 't2', 'Quay note 2: hemp rope tally.', at(1));
      await plant(mem2, 't3', 'Quay note 3: copper lantern ledger.', at(0));

      const t3Trace = mem2.manager.getStore().getTrace('t3')!;
      (mem2.manager as unknown as { graphRag: unknown }).graphRag = {
        queryTimeoutMs: 5000,
        isDeleting: () => false,
        dispose: async () => undefined,
        query: async () => ({
          leg: 'graph_rag',
          ran: true,
          traces: [t3Trace],
          ineligible: 0,
          ms: 1,
          contextLines: [],
          contextItems: [],
        }),
      };

      const loadSpy = vi.spyOn(mem2.manager.getStore(), 'loadTracesForRecall').mockResolvedValue({
        traces: new Map(),
        unread: 3,
      });

      await rerankWith(
        mem2.manager,
        {
          providerId: 'local',
          isAvailable: async () => true,
          rerank: async () => {
            throw new Error('provider down');
          },
        },
        { maxCandidates: 4 },
      );

      const res2 = await mem2.manager.retrieve(question, NEUTRAL, { scopes: U1, topK: 2 });
      expect(loadSpy).toHaveBeenCalled();
      expect(res2.diagnostics.reranker).toEqual({ provider: 'none', reason: 'error' });
      expect(res2.retrieved.map((t) => t.id)).toEqual(['t0', 't1']);
    } finally {
      await mem2.close();
      await brain2.close();
      rmSync(dir2, { recursive: true, force: true });
    }
  });
});
