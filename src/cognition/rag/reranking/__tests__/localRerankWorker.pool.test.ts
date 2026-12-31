import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  stat,
  fork,
  availableParallelism,
  loadModel,
  env,
} = vi.hoisted(() => ({
  stat: vi.fn(),
  fork: vi.fn(),
  availableParallelism: vi.fn(() => 4),
  loadModel: vi.fn(),
  env: { version: '4.4.0', allowRemoteModels: false, useCustomCache: false },
}));

vi.mock('../../../../core/utils/importOptional.js', () => ({
  importOptional: async (specifier: string) => {
    if (specifier === 'node:fs/promises') return { stat };
    if (specifier === 'node:child_process') return { fork };
    if (specifier === 'node:os') {
      return {
        availableParallelism,
        cpus: () => Array.from({ length: availableParallelism() }, () => ({})),
      };
    }
    return {
      env,
      AutoTokenizer: {
        from_pretrained: async () => {
          const tok: any = vi.fn((_queries: string[], options: { text_pair: string[] }) => ({
            __docs: options.text_pair,
          }));
          tok.encode = (t: string) => t.split(/\s+/);
          return tok;
        },
      },
      AutoModelForSequenceClassification: { from_pretrained: loadModel },
    };
  },
}));

interface MockChild extends EventEmitter {
  pid: number;
  connected: boolean;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  stderr: EventEmitter & { unref: ReturnType<typeof vi.fn> };
  channel: { ref: ReturnType<typeof vi.fn>; unref: ReturnType<typeof vi.fn> };
  send: ReturnType<typeof vi.fn>;
  ref: ReturnType<typeof vi.fn>;
  unref: ReturnType<typeof vi.fn>;
  kill: ReturnType<typeof vi.fn>;
}

function makeMockChild(pid: number): MockChild {
  return Object.assign(new EventEmitter(), {
    pid,
    connected: true,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    stderr: Object.assign(new EventEmitter(), { unref: vi.fn() }),
    channel: { ref: vi.fn(), unref: vi.fn() },
    send: vi.fn((_msg: unknown, cb?: (err: Error | null) => void) => {
      cb?.(null);
      return true;
    }),
    ref: vi.fn(),
    unref: vi.fn(),
    kill: vi.fn(),
  });
}

describe('LocalCrossEncoderReranker multi-worker pool & core partitioning', () => {
  const input = {
    query: 'which clinic vaccinated my dog?',
    documents: [
      { id: 'd0', content: 'background river walk note' },
      { id: 'd1', content: 'Willow Paws Animal Care vaccine receipt' },
    ],
  };
  const reqConfig = { providerId: 'local' as const, modelId: '' };

  beforeEach(() => {
    vi.resetModules();
    env.useCustomCache = false;
    availableParallelism.mockReset().mockReturnValue(4);
    stat.mockReset().mockResolvedValue({ isFile: () => true });
    fork.mockReset();
    loadModel.mockReset().mockResolvedValue(async (inputs: { __docs: string[] }) => ({
      logits: {
        dims: [inputs.__docs.length, 1],
        data: Float32Array.from(inputs.__docs.map((_, idx) => (idx === 1 ? 3 : -2))),
      },
    }));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('partitions CPU core budgets accurately across 1, 2, 4, and 8 core hosts', async () => {
    const { resolveLocalRerankPoolBudget } = await import(
      '../providers/LocalCrossEncoderReranker.js'
    );

    // Omitted or 1 keeps single worker and leaves intraOpNumThreads undefined unless explicitly set
    expect(resolveLocalRerankPoolBudget(undefined, undefined, 4)).toEqual({
      effectiveWorkers: 1,
      effectiveIntraOpThreads: undefined,
    });
    expect(resolveLocalRerankPoolBudget(1, undefined, 8)).toEqual({
      effectiveWorkers: 1,
      effectiveIntraOpThreads: undefined,
    });
    expect(resolveLocalRerankPoolBudget(1, 3, 8)).toEqual({
      effectiveWorkers: 1,
      effectiveIntraOpThreads: 3,
    });

    // 4 CPUs, pool 2 -> budget 3, floor(3 / 2) = 1 thread per worker
    expect(resolveLocalRerankPoolBudget(2, undefined, 4)).toEqual({
      effectiveWorkers: 2,
      effectiveIntraOpThreads: 1,
    });
    // 8 CPUs, pool 2 -> budget 7, floor(7 / 2) = 3 threads per worker
    expect(resolveLocalRerankPoolBudget(2, undefined, 8)).toEqual({
      effectiveWorkers: 2,
      effectiveIntraOpThreads: 3,
    });
    // 8 CPUs, pool 3 -> budget 7, floor(7 / 3) = 2 threads per worker
    expect(resolveLocalRerankPoolBudget(3, undefined, 8)).toEqual({
      effectiveWorkers: 3,
      effectiveIntraOpThreads: 2,
    });
    // 2 CPUs, pool 2 -> 2 workers x 1 thread; pool 32 -> clamped to 2 workers x 1 thread
    expect(resolveLocalRerankPoolBudget(2, undefined, 2)).toEqual({
      effectiveWorkers: 2,
      effectiveIntraOpThreads: 1,
    });
    expect(resolveLocalRerankPoolBudget(32, undefined, 2)).toEqual({
      effectiveWorkers: 2,
      effectiveIntraOpThreads: 1,
    });
  });

  it('forks exactly 1 worker when workerPoolSize is omitted and canonicalizes the sharing key across explicit default weights', async () => {
    const child = makeMockChild(1001);
    fork.mockReturnValue(child);

    const { LocalCrossEncoderReranker } = await import(
      '../providers/LocalCrossEncoderReranker.js'
    );
    const defaultProvider = new LocalCrossEncoderReranker({
      providerId: 'local',
    });
    const explicitDefaultWeightsProvider = new LocalCrossEncoderReranker({
      providerId: 'local',
      defaultModelId: 'cross-encoder/ms-marco-MiniLM-L6-v2',
      modelFileName: 'onnx/model_quint8_avx2.onnx',
      dtype: 'fp32',
      workerPoolSize: 1,
    });

    try {
      const initBoth = Promise.all([
        defaultProvider.initialize(),
        explicitDefaultWeightsProvider.initialize(),
      ]);
      await vi.waitFor(() => expect(child.send).toHaveBeenCalledOnce());
      child.emit('message', { kind: 'ready' });
      await initBoth;

      expect(fork).toHaveBeenCalledOnce();
      expect(child.unref).toHaveBeenCalled();
      expect(child.channel.unref).toHaveBeenCalled();
      expect(child.stderr.unref).toHaveBeenCalled();
    } finally {
      child.exitCode = 0;
      child.emit('exit', 0, null);
      await Promise.all([
        defaultProvider.dispose(),
        explicitDefaultWeightsProvider.dispose(),
      ]);
    }
  });

  it('resolves ready() on first warm worker, allReady() on all workers, never strands behind a cold slot, and dispatches concurrently', async () => {
    const children: MockChild[] = [];
    fork.mockImplementation(() => {
      const c = makeMockChild(2000 + children.length);
      children.push(c);
      return c;
    });

    const { LocalCrossEncoderReranker } = await import(
      '../providers/LocalCrossEncoderReranker.js'
    );
    const { isLocalRerankQueueFullError } = await import(
      '../providers/localRerankWorkerClient.js'
    );

    const poolProvider = new LocalCrossEncoderReranker({
      providerId: 'local',
      defaultModelId: 'fixture/pool-2',
      workerPoolSize: 2,
      maxQueuedPasses: 1,
    });

    try {
      let readySettled = false;
      let allReadySettled = false;
      const readyPromise = poolProvider.ready().then(() => {
        readySettled = true;
      });

      await vi.waitFor(() => expect(children).toHaveLength(2));
      // Verify 4-CPU, pool-2 core budget set intraOpNumThreads: 1 on both worker options
      expect(children[0].send.mock.calls[0][0]).toMatchObject({
        modelId: 'fixture/pool-2',
        config: { intraOpNumThreads: 1, workerPoolSize: 2 },
      });

      const allReadyPromise = poolProvider.allReady().then(() => {
        allReadySettled = true;
      });

      // Only child 1 becomes warm first; child 0 is still cold-loading!
      children[1].emit('message', { kind: 'ready' });
      await readyPromise;
      expect(readySettled).toBe(true);
      expect(allReadySettled).toBe(false);

      // A request arriving while child 0 is still cold MUST route immediately to warm child 1 (never stranded on slot 0!)
      const warmFirstIds: number[] = [];
      children[1].send.mockImplementation((msg: unknown, cb?: (e: Error | null) => void) => {
        cb?.(null);
        if (typeof msg === 'object' && msg !== null && 'id' in msg) {
          const req = msg as { id: number };
          warmFirstIds.push(req.id);
          queueMicrotask(() =>
            children[1].emit('message', {
              kind: 'result',
              id: req.id,
              value: {
                scores: [
                  { index: 1, relevanceScore: 0.94 },
                  { index: 0, relevanceScore: 0.12 },
                ],
                workerElapsedMs: 4,
                diagnostics: {
                  modelId: 'fixture/pool-2',
                  providerId: 'local',
                  latencyMs: 4,
                  documentsProcessed: 2,
                  providerMetrics: {
                    forwardPasses: 1,
                    tokenizeMs: 0.5,
                    inferenceMs: 3.5,
                    workerRssBytes: 123_456_789,
                  },
                },
              },
            }),
          );
        }
        return true;
      });

      const singleOut = await poolProvider.rerank(input, reqConfig);
      expect(warmFirstIds).toHaveLength(1);
      expect(singleOut.results[0].id).toBe('d1');
      expect(singleOut.diagnostics?.providerMetrics).toMatchObject({
        forwardPasses: 1,
        tokenizeMs: 0.5,
        inferenceMs: 3.5,
        workerRssBytes: 123_456_789,
        queueMs: expect.any(Number),
        ipcMs: expect.any(Number),
      });

      // Now warm child 0 -> allReady() settles!
      children[0].emit('message', { kind: 'ready' });
      await allReadyPromise;
      expect(allReadySettled).toBe(true);
      for (const c of children) {
        c.unref.mockClear();
        c.channel.unref.mockClear();
        c.stderr.unref.mockClear();
      }

      // Hold both workers on in-flight requests to verify true parallel dispatch & admission capacity (2 active + 1 queued = 3 max)
      const pendingReplies: Array<{ childIdx: number; id: number }> = [];
      for (const idx of [0, 1] as const) {
        children[idx].send.mockImplementation((msg: unknown, cb?: (e: Error | null) => void) => {
          cb?.(null);
          if (typeof msg === 'object' && msg !== null && 'id' in msg) {
            pendingReplies.push({ childIdx: idx, id: (msg as { id: number }).id });
          }
          return true;
        });
      }

      const p1 = poolProvider.rerank(input, reqConfig);
      const p2 = poolProvider.rerank(input, reqConfig);
      const p3 = poolProvider.rerank(input, reqConfig); // occupies the 1 waiting slot
      await vi.waitFor(() => expect(pendingReplies).toHaveLength(2));
      expect(pendingReplies.map((r) => r.childIdx).sort()).toEqual([0, 1]);

      // 4th concurrent request exceeds capacity (2 active + 1 waiting) -> rejected with queue_full
      let overflowErr: unknown;
      try {
        await poolProvider.rerank(input, reqConfig);
      } catch (err) {
        overflowErr = err;
      }
      expect(isLocalRerankQueueFullError(overflowErr)).toBe(true);

      // Complete active requests on both workers; queued p3 immediately dispatches to the freed slot
      for (const item of pendingReplies.splice(0)) {
        children[item.childIdx].emit('message', {
          kind: 'result',
          id: item.id,
          value: { scores: [{ index: 1, relevanceScore: 0.9 }, { index: 0, relevanceScore: 0.1 }] },
        });
      }
      await vi.waitFor(() => expect(pendingReplies).toHaveLength(1));
      const thirdDispatch = pendingReplies.shift()!;
      children[thirdDispatch.childIdx].emit('message', {
        kind: 'result',
        id: thirdDispatch.id,
        value: { scores: [{ index: 1, relevanceScore: 0.88 }, { index: 0, relevanceScore: 0.11 }] },
      });

      const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
      expect([r1.results[0].id, r2.results[0].id, r3.results[0].id]).toEqual(['d1', 'd1', 'd1']);

      // Both idle slots must be unref'd so Node event loop can exit cleanly
      for (const c of children) {
        expect(c.unref).toHaveBeenCalled();
        expect(c.channel.unref).toHaveBeenCalled();
        expect(c.stderr.unref).toHaveBeenCalled();
      }
    } finally {
      for (const c of children) {
        c.exitCode = 0;
        c.emit('exit', 0, null);
      }
      await poolProvider.dispose();
    }
  });

  it('isolates a single-worker crash with per-slot exponential respawn without killing healthy siblings or queued jobs', async () => {
    vi.useFakeTimers();
    const children: MockChild[] = [];
    fork.mockImplementation(() => {
      const c = makeMockChild(3000 + children.length);
      children.push(c);
      return c;
    });

    const { LocalCrossEncoderReranker } = await import(
      '../providers/LocalCrossEncoderReranker.js'
    );
    const poolProvider = new LocalCrossEncoderReranker({
      providerId: 'local',
      defaultModelId: 'fixture/pool-crash',
      workerPoolSize: 2,
      maxQueuedPasses: 4,
    });

    try {
      const init = poolProvider.initialize();
      await vi.waitFor(() => expect(children).toHaveLength(2));
      children[0].emit('message', { kind: 'ready' });
      children[1].emit('message', { kind: 'ready' });
      await init;
      await poolProvider.allReady();

      const inFlightByChild = new Map<number, number>();
      for (const idx of [0, 1] as const) {
        children[idx].send.mockImplementation((msg: unknown, cb?: (e: Error | null) => void) => {
          cb?.(null);
          if (typeof msg === 'object' && msg !== null && 'id' in msg) {
            inFlightByChild.set(idx, (msg as { id: number }).id);
          }
          return true;
        });
      }

      const req0 = poolProvider.rerank(input, reqConfig);
      const req1 = poolProvider.rerank(input, reqConfig);
      const reqQueued = poolProvider.rerank(input, reqConfig);
      await vi.waitFor(() => expect(inFlightByChild.size).toBe(2));

      // Crash ONLY child 0: req0 fails with worker_exit, while child 1 and reqQueued survive!
      const req0Failure = expect(req0).rejects.toMatchObject({ reason: 'worker_exit' });
      children[0].exitCode = 1;
      children[0].emit('exit', 1, null);
      await req0Failure;
      expect(children[1].kill).not.toHaveBeenCalled();
      expect(fork).toHaveBeenCalledTimes(2); // No immediate reload storm during 1s slot backoff!

      // Child 1 finishes req1 and immediately picks up reqQueued
      const id1 = inFlightByChild.get(1)!;
      inFlightByChild.delete(1);
      children[1].emit('message', {
        kind: 'result',
        id: id1,
        value: { scores: [{ index: 1, relevanceScore: 0.91 }, { index: 0, relevanceScore: 0.1 }] },
      });
      expect((await req1).results[0].id).toBe('d1');

      await vi.waitFor(() => expect(inFlightByChild.has(1)).toBe(true));
      const queuedId = inFlightByChild.get(1)!;
      inFlightByChild.delete(1);
      children[1].emit('message', {
        kind: 'result',
        id: queuedId,
        value: { scores: [{ index: 1, relevanceScore: 0.89 }, { index: 0, relevanceScore: 0.1 }] },
      });
      expect((await reqQueued).results[0].id).toBe('d1');

      // Advance past 1,000ms slot backoff; send 2 concurrent requests so slot 0 respawns on demand
      await vi.advanceTimersByTimeAsync(1_050);
      const burstA = poolProvider.rerank(input, reqConfig);
      const burstB = poolProvider.rerank(input, reqConfig);
      await vi.waitFor(() => expect(children).toHaveLength(3));

      children[2].send.mockImplementation((msg: unknown, cb?: (e: Error | null) => void) => {
        cb?.(null);
        if (typeof msg === 'object' && msg !== null && 'id' in msg) {
          queueMicrotask(() =>
            children[2].emit('message', {
              kind: 'result',
              id: (msg as { id: number }).id,
              value: {
                scores: [{ index: 1, relevanceScore: 0.95 }, { index: 0, relevanceScore: 0.05 }],
              },
            }),
          );
        }
        return true;
      });
      children[2].emit('message', { kind: 'ready' });

      const activeOn1 = inFlightByChild.get(1)!;
      children[1].emit('message', {
        kind: 'result',
        id: activeOn1,
        value: { scores: [{ index: 1, relevanceScore: 0.92 }, { index: 0, relevanceScore: 0.08 }] },
      });

      const [resA, resB] = await Promise.all([burstA, burstB]);
      expect([resA.results[0].id, resB.results[0].id]).toEqual(['d1', 'd1']);
    } finally {
      for (const c of children) {
        c.exitCode = 0;
        c.emit('exit', 0, null);
      }
      await poolProvider.dispose();
    }
  });

  it('evicts and kills a wedged timed-out worker after the hard kill deadline without disturbing healthy siblings', async () => {
    vi.useFakeTimers();
    const children: MockChild[] = [];
    fork.mockImplementation(() => {
      const c = makeMockChild(4000 + children.length);
      children.push(c);
      return c;
    });

    const { LocalCrossEncoderReranker } = await import(
      '../providers/LocalCrossEncoderReranker.js'
    );
    const poolProvider = new LocalCrossEncoderReranker({
      providerId: 'local',
      defaultModelId: 'fixture/pool-wedged',
      workerPoolSize: 2,
    });

    try {
      const init = poolProvider.initialize();
      await vi.waitFor(() => expect(children).toHaveLength(2));
      children[0].emit('message', { kind: 'ready' });
      children[1].emit('message', { kind: 'ready' });
      await init;
      await poolProvider.allReady();

      // Child 0 stalls forever; child 1 answers immediately
      children[1].send.mockImplementation((msg: unknown, cb?: (e: Error | null) => void) => {
        cb?.(null);
        if (typeof msg === 'object' && msg !== null && 'id' in msg) {
          queueMicrotask(() =>
            children[1].emit('message', {
              kind: 'result',
              id: (msg as { id: number }).id,
              value: {
                scores: [{ index: 1, relevanceScore: 0.93 }, { index: 0, relevanceScore: 0.07 }],
              },
            }),
          );
        }
        return true;
      });

      const stalled = poolProvider.rerank(input, { ...reqConfig, timeoutMs: 100 });
      const stalledAssertion = expect(stalled).rejects.toHaveProperty('name', 'TimeoutError');
      await vi.advanceTimersByTimeAsync(100);
      await stalledAssertion;

      // Immediately after caller timeout (100ms < 5000ms hard kill limit), child 0 is not killed yet,
      // and child 1 serves subsequent traffic cleanly.
      expect(children[0].kill).not.toHaveBeenCalled();
      const healthyRes = await poolProvider.rerank(input, { ...reqConfig, timeoutMs: 1000 });
      expect(healthyRes.results[0].id).toBe('d1');

      // Advance past 5,000ms hard wedged-worker kill timer -> child 0 is killed with SIGKILL, child 1 untouched!
      await vi.advanceTimersByTimeAsync(5_000);
      expect(children[0].kill).toHaveBeenCalledWith('SIGKILL');
      expect(children[1].kill).not.toHaveBeenCalled();
    } finally {
      for (const c of children) {
        c.exitCode = 0;
        c.emit('exit', 0, null);
      }
      await poolProvider.dispose();
    }
  });

  it('skips redundant pre-tokenization on <= 8 uniform probe candidates in LocalCrossEncoderSession', async () => {
    const { LocalCrossEncoderSession } = await import(
      '../providers/LocalCrossEncoderReranker.js'
    );
    let tokenizerCallCount = 0;
    const customTokenizer: any = vi.fn(
      (_queries: string[], options: { text_pair: string[]; return_tensor?: boolean }) => {
        tokenizerCallCount += 1;
        if (options.return_tensor === false) {
          return { input_ids: options.text_pair.map((t) => t.split(/\s+/)) };
        }
        return { __docs: options.text_pair };
      },
    );
    customTokenizer.encode = (t: string) => t.split(/\s+/);

    const session = new LocalCrossEncoderSession({
      providerId: 'local',
      providerOptions: {
        transformers: {
          env: { version: '4.4.0' },
          AutoTokenizer: { from_pretrained: async () => customTokenizer },
          AutoModelForSequenceClassification: {
            from_pretrained: async () =>
              async (inputs: { __docs: string[] }) => ({
                logits: {
                  dims: [inputs.__docs.length, 1],
                  data: Float32Array.from(inputs.__docs.map((_, i) => (i === 2 ? 4 : -2))),
                },
              }),
          },
        },
      },
    });

    const probeDocs = Array.from({ length: 6 }, (_, i) => ({
      id: `p${i}`,
      content: `Conversational memory exchange chunk ${i} with balanced length for probing.`,
    }));
    const out = await session.rerank({ query: 'memory probe query', documents: probeDocs }, reqConfig);
    expect(out.results[0].id).toBe('p2');
    // Called once for the padded forward pass (no second return_tensor:false pre-tokenization call!)
    expect(tokenizerCallCount).toBe(1);
    expect(out.diagnostics?.providerMetrics).toMatchObject({
      forwardPasses: 1,
      pairsScored: 6,
      tokenizeMs: expect.any(Number),
      inferenceMs: expect.any(Number),
      workerRssBytes: expect.any(Number),
    });
    await session.dispose();
  });

  it('settles pending allReady() deterministically when the pool closes while a secondary worker is still starting, and preserves host custom models on ready()', async () => {
    vi.useFakeTimers();
    const children: MockChild[] = [];
    fork.mockImplementation(() => {
      const c = makeMockChild(5000 + children.length);
      children.push(c);
      return c;
    });

    const { LocalCrossEncoderReranker } = await import(
      '../providers/LocalCrossEncoderReranker.js'
    );
    const poolProvider = new LocalCrossEncoderReranker({
      providerId: 'local',
      defaultModelId: 'fixture/pool-close-during-startup',
      workerPoolSize: 2,
    });

    // Slot 0 becomes ready while Slot 1 stays cold/loading; while users > 0, Slot 1 must stay ref'd so allReady() keeps the event loop alive!
    const init = poolProvider.initialize();
    await vi.waitFor(() => expect(children).toHaveLength(2));
    children[0].emit('message', { kind: 'ready' });
    await init;
    expect(children[0].unref).toHaveBeenCalled();
    expect(children[1].unref).not.toHaveBeenCalled();

    const allReadyPromise = poolProvider.allReady();
    const allReadyOutcome = allReadyPromise.then(
      () => 'resolved',
      (err: { reason?: string }) => err?.reason ?? 'rejected',
    );

    const disposePromise = poolProvider.dispose();
    // dispose() schedules pool release on the change chain; wait for the idle-grace unref.
    await vi.waitFor(() => expect(children[1].unref).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(1_050);
    for (const c of children) {
      c.exitCode = 0;
      c.emit('exit', 0, null);
    }
    await disposePromise;
    expect(await allReadyOutcome).toBe('worker_exit');

    // Host-mode ready() / allReady() preserves an already-initialized custom model instead of loading defaultModelId:
    const loadedHostModels: string[] = [];
    const hostReranker = new LocalCrossEncoderReranker({
      providerId: 'local',
      defaultModelId: 'fixture/default-host-model',
      providerOptions: {
        transformers: {
          env: { version: '4.4.0' },
          AutoTokenizer: {
            from_pretrained: async () => {
              const fn: any = (_q: string[], o: { text_pair: string[] }) => o.text_pair;
              fn.encode = (t: string) => t.split(/\s+/);
              return fn;
            },
          },
          AutoModelForSequenceClassification: {
            from_pretrained: async (id: string) => {
              loadedHostModels.push(id);
              return async (docs: string[]) => ({
                logits: { dims: [docs.length, 1], data: Float32Array.from(docs.map(() => 1)) },
              });
            },
          },
        },
      },
    });
    await hostReranker.initialize('fixture/custom-host-model');
    await hostReranker.ready();
    await hostReranker.allReady();
    expect(loadedHostModels).toEqual(['fixture/custom-host-model']);
    await hostReranker.dispose();
  });

  it('terminates load_failed and startup-timed-out children without orphaning, forks on cold demand 1-by-1, and reaps wedged/cold pools on dispose()', async () => {
    vi.useFakeTimers();
    const children: MockChild[] = [];
    fork.mockImplementation(() => {
      const c = makeMockChild(6000 + children.length);
      children.push(c);
      return c;
    });

    const { LocalCrossEncoderReranker } = await import(
      '../providers/LocalCrossEncoderReranker.js'
    );

    // 1. Orphaned `load_failed` child that stays alive after reporting failure MUST receive 'dispose' + 1s SIGKILL
    const failedLoadProvider = new LocalCrossEncoderReranker({
      providerId: 'local',
      defaultModelId: 'fixture/load-failed-orphan',
      workerPoolSize: 1,
    });
    const initFail = expect(failedLoadProvider.initialize()).rejects.toMatchObject({
      reason: 'load_failed',
    });
    await vi.waitFor(() => expect(children).toHaveLength(1));
    const orphanCandidate = children[0];
    orphanCandidate.emit('message', { kind: 'load_failed' });
    await initFail;
    expect(orphanCandidate.send).toHaveBeenCalledWith('dispose', expect.any(Function));
    expect(orphanCandidate.unref).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_050);
    expect(orphanCandidate.kill).toHaveBeenCalledWith('SIGKILL');
    await failedLoadProvider.dispose();

    // 2. Bounded `startupTimeoutMs` rejects hung cold startups and kills the stalled child
    const hungStartupProvider = new LocalCrossEncoderReranker({
      providerId: 'local',
      defaultModelId: 'fixture/hung-startup-timeout',
      startupTimeoutMs: 250,
    });
    const hungInit = expect(hungStartupProvider.ready()).rejects.toMatchObject({
      reason: 'load_failed',
    });
    await vi.waitFor(() => expect(children).toHaveLength(2));
    const hungChild = children[1];
    await vi.advanceTimersByTimeAsync(260);
    await hungInit;
    expect(hungChild.send).toHaveBeenCalledWith('dispose', expect.any(Function));
    await vi.advanceTimersByTimeAsync(1_050);
    expect(hungChild.kill).toHaveBeenCalledWith('SIGKILL');
    await hungStartupProvider.dispose();

    // 3. Cold-demand dispatch forks 1 worker per queued request (not all `workerPoolSize` slots)
    // and disposing an all-cold starting pool reaps starting children after the idle grace
    const coldDemandProvider = new LocalCrossEncoderReranker({
      providerId: 'local',
      defaultModelId: 'fixture/cold-demand-3',
      workerPoolSize: 3,
    });
    const coldReq1 = coldDemandProvider.rerank(input, { ...reqConfig, timeoutMs: 80 });
    const coldReq1Timeout = expect(coldReq1).rejects.toHaveProperty('name', 'TimeoutError');
    await vi.waitFor(() => expect(children).toHaveLength(3)); // only 1 new child (children[2]) forked!
    await vi.advanceTimersByTimeAsync(90);
    await coldReq1Timeout;

    const coldDispose = coldDemandProvider.dispose();
    await vi.advanceTimersByTimeAsync(1_050); // idle grace triggers close() on all-cold starting slot
    expect(children[2].send).toHaveBeenCalledWith('dispose', expect.any(Function));
    await vi.advanceTimersByTimeAsync(1_050); // SIGKILL grace completes exitPromise
    expect(children[2].kill).toHaveBeenCalledWith('SIGKILL');
    await coldDispose;

    // 4. Abandoned timed-out active pass when `users === 0` immediately closes & kills wedged worker on dispose()
    const wedgedDisposeProvider = new LocalCrossEncoderReranker({
      providerId: 'local',
      defaultModelId: 'fixture/wedged-dispose',
      workerPoolSize: 2,
    });
    const warmUp = wedgedDisposeProvider.allReady();
    await vi.waitFor(() => expect(children).toHaveLength(5));
    children[3].emit('message', { kind: 'ready' });
    children[4].emit('message', { kind: 'ready' });
    await warmUp;

    const abandonedCall = wedgedDisposeProvider.rerank(input, { ...reqConfig, timeoutMs: 60 });
    const abandonedTimeout = expect(abandonedCall).rejects.toHaveProperty('name', 'TimeoutError');
    await vi.advanceTimersByTimeAsync(70);
    await abandonedTimeout;

    // Disposing now sets users = 0 while slot 0 holds only the settled abandoned pass -> immediate close()!
    const releasePromise = wedgedDisposeProvider.dispose();
    await vi.waitFor(() =>
      expect(children[3].send).toHaveBeenCalledWith('dispose', expect.any(Function)),
    );
    expect(children[4].send).toHaveBeenCalledWith('dispose', expect.any(Function));
    await vi.advanceTimersByTimeAsync(1_050);
    expect(children[3].kill).toHaveBeenCalledWith('SIGKILL');
    await releasePromise;
  });

  it('preserves queued requests across single-worker crash respawn backoff, serializes allReady() behind initialize("custom"), and awaits fallback host loading', async () => {
    vi.useFakeTimers();
    const children: MockChild[] = [];
    fork.mockImplementation(() => {
      const c = makeMockChild(7000 + children.length);
      children.push(c);
      return c;
    });

    const { LocalCrossEncoderReranker } = await import(
      '../providers/LocalCrossEncoderReranker.js'
    );

    // 1. Concurrent `initialize('fixture/custom-worker')` followed synchronously by `allReady()` must NOT overwrite custom with default!
    const customRaceProvider = new LocalCrossEncoderReranker({
      providerId: 'local',
      defaultModelId: 'fixture/default-should-not-load',
      workerPoolSize: 1,
    });
    const initCustom = customRaceProvider.initialize('fixture/custom-worker');
    const allReadyCustom = customRaceProvider.allReady();
    await vi.waitFor(() => expect(children).toHaveLength(1));
    expect(children[0].send.mock.calls[0][0]).toMatchObject({
      modelId: 'fixture/custom-worker',
    });
    children[0].emit('message', { kind: 'ready' });
    await Promise.all([initCustom, allReadyCustom]);
    expect(children).toHaveLength(1);

    // 2. Single-worker crash with Request A active and Request B queued (10s timeout):
    // Request A fails with `worker_exit`, while Request B survives the 1s respawn backoff and succeeds on replacement child!
    const dispatchedOnChild0: number[] = [];
    children[0].send.mockImplementation((msg: unknown, cb?: (e: Error | null) => void) => {
      cb?.(null);
      if (typeof msg === 'object' && msg !== null && 'id' in msg) {
        dispatchedOnChild0.push((msg as { id: number }).id);
      }
      return true;
    });

    const reqA = customRaceProvider.rerank(input, { ...reqConfig, timeoutMs: 10_000 });
    const reqB = customRaceProvider.rerank(input, { ...reqConfig, timeoutMs: 10_000 });
    await vi.waitFor(() => expect(dispatchedOnChild0).toHaveLength(1));

    const reqAFail = expect(reqA).rejects.toMatchObject({ reason: 'worker_exit' });
    children[0].exitCode = 1;
    children[0].emit('exit', 1, null);
    await reqAFail;

    // Advance past 1s respawn backoff -> replacement child[1] forks and serves queued reqB!
    await vi.advanceTimersByTimeAsync(1_050);
    await vi.waitFor(() => expect(children).toHaveLength(2));
    children[1].send.mockImplementation((msg: unknown, cb?: (e: Error | null) => void) => {
      cb?.(null);
      if (typeof msg === 'object' && msg !== null && 'id' in msg) {
        queueMicrotask(() =>
          children[1].emit('message', {
            kind: 'result',
            id: (msg as { id: number }).id,
            value: {
              scores: [
                { index: 1, relevanceScore: 0.96 },
                { index: 0, relevanceScore: 0.08 },
              ],
            },
          }),
        );
      }
      return true;
    });
    children[1].emit('message', { kind: 'ready' });
    const resB = await reqB;
    expect(resB.results[0].id).toBe('d1');

    children[1].exitCode = 0;
    children[1].emit('exit', 0, null);
    await customRaceProvider.dispose();

    // 3. Fallback host initialization (`env.useCustomCache = true`): `ready()` and `allReady()` wait until host model finishes loading!
    env.useCustomCache = true;
    let hostModelLoaded = false;
    let finishHostLoad!: () => void;
    loadModel.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishHostLoad = () => {
            hostModelLoaded = true;
            resolve(async (inputs: { __docs: string[] }) => ({
              logits: {
                dims: [inputs.__docs.length, 1],
                data: Float32Array.from(inputs.__docs.map((_, i) => (i === 1 ? 4 : -2))),
              },
            }));
          };
        }),
    );

    const customCacheProvider = new LocalCrossEncoderReranker({
      providerId: 'local',
      defaultModelId: 'fixture/custom-cache-host',
    });
    const lazyRerank = customCacheProvider.rerank(input, reqConfig);
    await vi.waitFor(() => expect(loadModel).toHaveBeenCalledOnce());

    let readyResolvedEarly = false;
    let allReadyResolvedEarly = false;
    const readyWait = customCacheProvider.ready().then(() => {
      readyResolvedEarly = !hostModelLoaded;
    });
    const allReadyWait = customCacheProvider.allReady().then(() => {
      allReadyResolvedEarly = !hostModelLoaded;
    });
    await vi.advanceTimersByTimeAsync(20);
    expect(hostModelLoaded).toBe(false);

    finishHostLoad();
    const [lazyOut] = await Promise.all([lazyRerank, readyWait, allReadyWait]);
    expect(readyResolvedEarly).toBe(false);
    expect(allReadyResolvedEarly).toBe(false);
    expect(lazyOut.results[0].id).toBe('d1');
    await customCacheProvider.dispose();
  });

  it('clears the crash-backoff recovery timer when the last surviving queued request cancels, and covers cold allReady() + secondary slot load failure', async () => {
    vi.useFakeTimers();
    const children: MockChild[] = [];
    fork.mockImplementation(() => {
      const c = makeMockChild(8000 + children.length);
      children.push(c);
      return c;
    });

    const { LocalCrossEncoderReranker } = await import(
      '../providers/LocalCrossEncoderReranker.js'
    );

    // 1. Cold allReady() starts all slots on demand, and a secondary slot load_failed backs off cleanly while slot 0 stays warm
    const coldPool = new LocalCrossEncoderReranker({
      providerId: 'local',
      defaultModelId: 'fixture/cold-all-ready-and-secondary-fail',
      workerPoolSize: 2,
    });
    const coldAllReady = coldPool.allReady();
    await vi.waitFor(() => expect(children).toHaveLength(2));
    children[0].emit('message', { kind: 'ready' });
    children[1].emit('message', { kind: 'load_failed' });
    children[1].exitCode = 0;
    children[1].emit('exit', 0, null);
    await coldAllReady;
    await coldPool.dispose();
    await vi.advanceTimersByTimeAsync(1_100);
    children[0].exitCode = 0;
    children[0].emit('exit', 0, null);

    // 2. Single-slot crash with a queued bystander request -> cancelling the bystander clears backoffTimer immediately
    children.length = 0;
    const singlePool = new LocalCrossEncoderReranker({
      providerId: 'local',
      defaultModelId: 'fixture/cancel-clears-backoff-timer',
      workerPoolSize: 1,
    });
    const initP = singlePool.initialize();
    await vi.waitFor(() => expect(children).toHaveLength(1));
    children[0].emit('message', { kind: 'ready' });
    await initP;

    const ac = new AbortController();
    const p1 = singlePool.rerank(input, reqConfig);
    const p2 = singlePool.rerank(input, { ...reqConfig, signal: ac.signal });
    await vi.waitFor(() => expect(children[0].send).toHaveBeenCalledTimes(2));

    // Crash active worker while p2 is waiting in queue (`p2` becomes a `surviveBackoff` survivor with `backoffTimer` armed)
    children[0].exitCode = 1;
    children[0].emit('exit', 1, null);
    await expect(p1).rejects.toMatchObject({ reason: 'worker_exit' });

    // Abort p2 before the 1s respawn backoff expires: cancel() must clear backoffTimer so no respawn fork runs after release!
    const abortReason = new DOMException('bystander cancelled', 'AbortError');
    ac.abort(abortReason);
    await expect(p2).rejects.toBe(abortReason);
    await singlePool.dispose();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(children).toHaveLength(1);
  });
});
