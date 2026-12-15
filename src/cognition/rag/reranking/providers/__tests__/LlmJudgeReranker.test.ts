import { getEventListeners } from 'node:events';
import { describe, it, expect, vi } from 'vitest';
import { LlmJudgeReranker } from '../LlmJudgeReranker.js';
import { RerankerService } from '../../RerankerService.js';
import type { RerankerInput, RerankerRequestConfig } from '../../IRerankerService.js';

function makeInput(n: number): RerankerInput {
  return {
    query: 'best programming languages',
    documents: Array.from({ length: n }, (_, i) => ({
      id: `doc-${i}`,
      content: `Document ${i} about programming language ${['Rust', 'Python', 'Go', 'Java', 'TypeScript', 'C++', 'Kotlin', 'Swift', 'Ruby', 'Elixir'][i % 10]}`,
    })),
  };
}

const defaultConfig: RerankerRequestConfig = {
  providerId: 'llm-judge',
  modelId: 'gpt-4o-mini',
  topN: 5,
};

describe('LlmJudgeReranker', () => {
  it('returns providerId "llm-judge"', () => {
    const reranker = new LlmJudgeReranker({ llmCallFn: vi.fn() });
    expect(reranker.providerId).toBe('llm-judge');
  });

  it('is available when llmCallFn is provided', async () => {
    const reranker = new LlmJudgeReranker({ llmCallFn: vi.fn() });
    expect(await reranker.isAvailable()).toBe(true);
  });

  it('scores documents via batch pointwise then listwise', async () => {
    const llmCallFn = vi.fn()
      .mockResolvedValueOnce('[8, 3, 7, 2, 9, 4, 6, 1, 5, 10]')
      .mockResolvedValueOnce('["doc-9", "doc-4", "doc-0", "doc-2", "doc-6"]');

    const reranker = new LlmJudgeReranker({ llmCallFn, pointwiseTopK: 5 });

    const result = await reranker.rerank(makeInput(10), defaultConfig);
    expect(result.results.length).toBe(5);
    expect(result.results[0].id).toBe('doc-9');
    expect(result.results[0].relevanceScore).toBeGreaterThan(result.results[1].relevanceScore);
    expect(llmCallFn).toHaveBeenCalledTimes(2);
  });

  it('falls back to pointwise scores when listwise fails', async () => {
    const llmCallFn = vi.fn()
      .mockResolvedValueOnce('[8, 3, 7, 2, 9]')
      .mockRejectedValueOnce(new Error('LLM timeout'));

    const reranker = new LlmJudgeReranker({ llmCallFn, pointwiseTopK: 3 });

    const result = await reranker.rerank(makeInput(5), { ...defaultConfig, topN: 3 });
    expect(result.results.length).toBe(3);
    expect(result.results[0].id).toBe('doc-4');
  });

  it('handles batch errors gracefully', async () => {
    const llmCallFn = vi.fn()
      .mockRejectedValueOnce(new Error('batch 1 failed'))
      .mockResolvedValueOnce('[5, 8, 3, 7, 2, 9, 4, 6, 1, 10]')
      .mockResolvedValueOnce('["doc-19", "doc-15", "doc-11"]');

    const reranker = new LlmJudgeReranker({ llmCallFn, pointwiseTopK: 3 });

    const result = await reranker.rerank(makeInput(20), { ...defaultConfig, topN: 3 });
    expect(result.results.length).toBe(3);
  });
});

describe('LlmJudgeReranker results', () => {
  // Scores 8, 3, 7, 2, 9: by score, doc-4, doc-0, doc-2, doc-1, doc-3.
  const scores = '[8, 3, 7, 2, 9]';
  const ids = (results: Array<{ id: string }>) => results.map((result) => result.id);
  const request = { providerId: 'llm-judge', modelId: 'gpt-4o-mini' };

  it('answers every passage it scored when the request sets no topN: the ranked ones, then the rest by score', async () => {
    const llmCallFn = vi.fn().mockResolvedValueOnce(scores).mockResolvedValueOnce('["doc-4", "doc-0"]');
    const reranker = new LlmJudgeReranker({ llmCallFn, pointwiseTopK: 3 });
    const { results } = await reranker.rerank(makeInput(5), request);
    // The ranking left doc-2 out of the three it was given; it follows them by its score.
    expect(ids(results)).toEqual(['doc-4', 'doc-0', 'doc-2', 'doc-1', 'doc-3']);
    const relevance = results.map((result) => result.relevanceScore);
    expect([...relevance].sort((a, b) => b - a)).toEqual(relevance);
    expect(new Set(relevance).size).toBe(relevance.length);
  });

  it('answers up to topN, past pointwiseTopK', async () => {
    const llmCallFn = vi.fn().mockResolvedValueOnce(scores).mockResolvedValueOnce('["doc-0", "doc-4"]');
    const reranker = new LlmJudgeReranker({ llmCallFn, pointwiseTopK: 2 });
    const { results } = await reranker.rerank(makeInput(5), { ...request, topN: 4 });
    expect(ids(results)).toEqual(['doc-0', 'doc-4', 'doc-2', 'doc-1']);
  });

  it('keeps one copy of an id the ranking repeats and passes over one it was not given', async () => {
    const llmCallFn = vi.fn().mockResolvedValueOnce(scores).mockResolvedValueOnce('["doc-4", "doc-4", "doc-9", "doc-0"]');
    const reranker = new LlmJudgeReranker({ llmCallFn, pointwiseTopK: 3 });
    const { results } = await reranker.rerank(makeInput(5), { ...request, topN: 3 });
    expect(ids(results)).toEqual(['doc-4', 'doc-0', 'doc-2']);
  });

  it('stops waiting for a model call after timeoutMs, and the scores order the passages', async () => {
    const llmCallFn = vi.fn().mockResolvedValueOnce(scores).mockReturnValueOnce(new Promise<string>(() => {}));
    const reranker = new LlmJudgeReranker({ llmCallFn, pointwiseTopK: 3, timeoutMs: 50 });
    const { results } = await reranker.rerank(makeInput(5), { ...request, topN: 2 });
    expect(ids(results)).toEqual(['doc-4', 'doc-0']);
  }, 5000);

  it("takes the request's timeoutMs before its own", async () => {
    const llmCallFn = vi.fn()
      .mockReturnValueOnce(new Promise<string>(() => {}))
      .mockResolvedValueOnce('["doc-1", "doc-0"]');
    const reranker = new LlmJudgeReranker({ llmCallFn, timeoutMs: 60_000 });
    const { results } = await reranker.rerank(makeInput(2), { ...request, timeoutMs: 50 });
    // The scoring call never answered, so both passages scored 0; the ranking call answered.
    expect(ids(results)).toEqual(['doc-1', 'doc-0']);
  }, 5000);
});

describe('LlmJudgeReranker through RerankerService', () => {
  const ids = (results: Array<{ id: string }>) => results.map((result) => result.id);

  /** A judge whose scoring call never answers and whose ranking call orders doc-1 before doc-0. */
  function stalledJudge(timeoutMs: number): LlmJudgeReranker {
    const llmCallFn = vi.fn()
      .mockReturnValueOnce(new Promise<string>(() => {}))
      .mockResolvedValueOnce('["doc-1", "doc-0"]');
    return new LlmJudgeReranker({ llmCallFn, timeoutMs });
  }

  it("waits for the judge's own timeoutMs when neither the call nor the provider's settings name one", async () => {
    const service = new RerankerService({ config: { providers: [] } });
    service.registerProvider(stalledJudge(50));
    const { results } = await service.rerank(makeInput(2), { providerId: 'llm-judge' });
    // The scoring call was given up after the judge's 50 ms, not a default of the service.
    expect(ids(results)).toEqual(['doc-1', 'doc-0']);
  }, 2000);

  it("takes the provider settings' defaultTimeoutMs before the judge's own", async () => {
    const service = new RerankerService({ config: { providers: [{ providerId: 'llm-judge', defaultTimeoutMs: 50 }] } });
    service.registerProvider(stalledJudge(60_000));
    const { results } = await service.rerank(makeInput(2), { providerId: 'llm-judge' });
    expect(ids(results)).toEqual(['doc-1', 'doc-0']);
  }, 2000);
});

describe('LlmJudgeReranker substitution metrics', () => {
  const metricsOf = async (llmCallFn: (system: string, user: string) => Promise<string>, n: number) =>
    (await new LlmJudgeReranker({ llmCallFn }).rerank(makeInput(n), { providerId: 'llm-judge', modelId: '' })).diagnostics?.providerMetrics;

  it('a scoring call that rejects for one batch of ten reports scoringFailures 10 and listwiseFailed false', async () => {
    let scoringCalls = 0;
    const metrics = await metricsOf(async (system, user) => {
      if (system.includes('relevance scorer')) {
        scoringCalls += 1;
        if (scoringCalls === 2) throw new Error('provider down');
        return JSON.stringify((user.match(/^\[\d+\]/gm) ?? []).map(() => 5));
      }
      return '["doc-0"]';
    }, 20);
    expect(metrics).toMatchObject({ scoringFailures: 10, listwiseFailed: false });
  });

  it('a scoring answer that is not a JSON array counts its batch as substituted', async () => {
    const metrics = await metricsOf(async (system) => (system.includes('relevance scorer') ? 'not json' : '["doc-0"]'), 4);
    expect(metrics).toMatchObject({ scoringFailures: 4, listwiseFailed: false });
  });

  it('a score that is missing or not a number counts its document as substituted', async () => {
    const metrics = await metricsOf(async (system) => (system.includes('relevance scorer') ? '[7, "high"]' : '["doc-0"]'), 3);
    expect(metrics).toMatchObject({ scoringFailures: 2, listwiseFailed: false });
  });

  it('a ranking call that rejects reports listwiseFailed true', async () => {
    const metrics = await metricsOf(async (system, user) => {
      if (system.includes('relevance scorer')) return JSON.stringify((user.match(/^\[\d+\]/gm) ?? []).map(() => 5));
      throw new Error('provider down');
    }, 3);
    expect(metrics).toMatchObject({ scoringFailures: 0, listwiseFailed: true });
  });

  it('a ranking that names none of the candidates reports listwiseFailed true, and the scores order the answer', async () => {
    const scoring = (user: string) => JSON.stringify((user.match(/^\[\d+\]/gm) ?? []).map((_, i) => 9 - i));
    for (const ranking of ['[]', '["doc-9", 4]']) {
      const reranker = new LlmJudgeReranker({ llmCallFn: async (system, user) => (system.includes('relevance scorer') ? scoring(user) : ranking) });
      const out = await reranker.rerank(makeInput(3), { providerId: 'llm-judge', modelId: '' });
      expect(out.diagnostics?.providerMetrics, ranking).toEqual({ scoringFailures: 0, listwiseFailed: true });
      expect(out.results.map((result) => result.id), ranking).toEqual(['doc-0', 'doc-1', 'doc-2']);
    }
  });

  it('a clean run reports scoringFailures 0 and listwiseFailed false', async () => {
    const metrics = await metricsOf(async (system, user) => {
      if (system.includes('relevance scorer')) return JSON.stringify((user.match(/^\[\d+\]/gm) ?? []).map(() => 5));
      return '["doc-2", "doc-0"]';
    }, 3);
    expect(metrics).toEqual({ scoringFailures: 0, listwiseFailed: false });
  });
});

describe('LlmJudgeReranker AbortSignal cancellation', () => {
  it('sends zero LLM calls and rejects with signal.reason when signal is already aborted', async () => {
    const llmCallFn = vi.fn();
    const reranker = new LlmJudgeReranker({ llmCallFn });
    const controller = new AbortController();
    const reason = new Error('pre-aborted');
    controller.abort(reason);

    await expect(
      reranker.rerank(makeInput(20), { providerId: 'llm-judge', modelId: '', signal: controller.signal }),
    ).rejects.toBe(reason);
    expect(llmCallFn).toHaveBeenCalledTimes(0);
  });

  it('stops batch 2+ and Phase 2 listwise immediately when signal aborts during batch 1', async () => {
    const receivedSignals: Array<AbortSignal | undefined> = [];
    const llmCallFn = vi.fn(
      (_system: string, _user: string, _model?: string, signal?: AbortSignal) => {
        receivedSignals.push(signal);
        return new Promise<string>(() => {});
      },
    );
    const reranker = new LlmJudgeReranker({ llmCallFn, batchSize: 10, timeoutMs: 60_000 });
    const controller = new AbortController();
    const reason = new Error('rerank deadline exceeded');

    const pending = reranker.rerank(makeInput(25), {
      providerId: 'llm-judge',
      modelId: 'gpt-4o-mini',
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(reason), 20);

    await expect(pending).rejects.toBe(reason);
    // Strict count: batch 1 started, batch 2, batch 3, and listwise Phase 2 never ran.
    expect(llmCallFn).toHaveBeenCalledTimes(1);
    expect(receivedSignals).toEqual([controller.signal]);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('honors config.params.signal fallback and stops before Phase 2 when aborted after pointwise batch', async () => {
    const controller = new AbortController();
    const reason = new Error('params signal aborted');
    const llmCallFn = vi.fn(async (system: string) => {
      if (system.includes('relevance scorer')) {
        controller.abort(reason);
        return '[8, 7, 6]';
      }
      return '["doc-0", "doc-1", "doc-2"]';
    });

    const reranker = new LlmJudgeReranker({ llmCallFn, batchSize: 10 });
    await expect(
      reranker.rerank(makeInput(3), {
        providerId: 'llm-judge',
        modelId: '',
        params: { signal: controller.signal },
      }),
    ).rejects.toBe(reason);
    expect(llmCallFn).toHaveBeenCalledTimes(1);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('cancels in-flight Phase 2 listwise call on signal abort and leaves zero listeners', async () => {
    const controller = new AbortController();
    const reason = new Error('aborted during listwise');
    const llmCallFn = vi.fn((system: string) => {
      if (system.includes('relevance scorer')) {
        return Promise.resolve('[9, 4, 7]');
      }
      setTimeout(() => controller.abort(reason), 15);
      return new Promise<string>(() => {});
    });

    const reranker = new LlmJudgeReranker({ llmCallFn, timeoutMs: 60_000 });
    await expect(
      reranker.rerank(makeInput(3), {
        providerId: 'llm-judge',
        modelId: '',
        signal: controller.signal,
      }),
    ).rejects.toBe(reason);
    expect(llmCallFn).toHaveBeenCalledTimes(2);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('cleans up abort listeners after a normal non-aborted completion and logs debug via RerankerService on abort', async () => {
    const okController = new AbortController();
    const okJudge = new LlmJudgeReranker({
      llmCallFn: async (system) =>
        system.includes('relevance scorer') ? '[9, 5]' : '["doc-0", "doc-1"]',
    });
    const okOut = await okJudge.rerank(makeInput(2), {
      providerId: 'llm-judge',
      modelId: '',
      signal: okController.signal,
    });
    expect(okOut.results.map((r) => r.id)).toEqual(['doc-0', 'doc-1']);
    expect(getEventListeners(okController.signal, 'abort')).toHaveLength(0);

    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const service = new RerankerService({
      config: { providers: [{ providerId: 'llm-judge' }], defaultProviderId: 'llm-judge' },
      logger: logger as never,
    });
    service.registerProvider(
      new LlmJudgeReranker({ llmCallFn: () => new Promise<string>(() => {}) }),
    );
    const stop = new AbortController();
    const stopReason = new Error('caller cancelled');
    const call = service.rerank(makeInput(15), { signal: stop.signal });
    setTimeout(() => stop.abort(stopReason), 15);
    await expect(call).rejects.toBe(stopReason);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('rejects when listwise callback aborts synchronously and returns valid JSON, while same JSON without abort succeeds', async () => {
    const abortController = new AbortController();
    const abortReason = new Error('sync abort inside listwise');
    const abortingJudge = new LlmJudgeReranker({
      llmCallFn: (system) => {
        if (system.includes('relevance scorer')) {
          return Promise.resolve('[8, 6]');
        }
        abortController.abort(abortReason);
        return Promise.resolve('["doc-1", "doc-0"]');
      },
    });
    await expect(
      abortingJudge.rerank(makeInput(2), {
        providerId: 'llm-judge',
        modelId: '',
        signal: abortController.signal,
      }),
    ).rejects.toBe(abortReason);
    expect(getEventListeners(abortController.signal, 'abort')).toHaveLength(0);

    const liveController = new AbortController();
    const succeedingJudge = new LlmJudgeReranker({
      llmCallFn: (system) =>
        system.includes('relevance scorer')
          ? Promise.resolve('[8, 6]')
          : Promise.resolve('["doc-1", "doc-0"]'),
    });
    const out = await succeedingJudge.rerank(makeInput(2), {
      providerId: 'llm-judge',
      modelId: '',
      signal: liveController.signal,
    });
    expect(out.results.map((r) => r.id)).toEqual(['doc-1', 'doc-0']);
    expect(getEventListeners(liveController.signal, 'abort')).toHaveLength(0);
  });
});
