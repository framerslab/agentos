import { EventEmitter, once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { loadModel, disposeModel, waitForBackend, stat, fork, env } = vi.hoisted(() => ({
  loadModel: vi.fn(),
  disposeModel: vi.fn(),
  waitForBackend: vi.fn(),
  stat: vi.fn(),
  fork: vi.fn(),
  env: { version: '3.8.1', allowRemoteModels: false, useCustomCache: false },
}));

vi.mock('../../../../core/utils/importOptional.js', () => ({
  importOptional: async (specifier: string) => {
    if (specifier === 'node:fs/promises') return { stat };
    if (specifier === 'node:child_process') return { fork };
    await waitForBackend();
    return {
      env,
      AutoTokenizer: {
        from_pretrained: async () => (_query: string[], options: { text_pair: string[] }) => options.text_pair,
      },
      AutoModelForSequenceClassification: { from_pretrained: loadModel },
    };
  },
}));

const options = { modelId: 'fixture/model', config: { providerId: 'local' }, cacheSettings: {} };

/** Exercise the source entry through the same messages the packaged worker receives over Node IPC. */
async function openWorker() {
  const incoming = new EventEmitter();
  const outgoing = new EventEmitter();
  const nodeProcess = process;
  const exit = vi.fn();
  let connected = true;
  let sendError: Error | undefined;
  const receive = (event: string, handler: (...args: any[]) => void, onceOnly: boolean) => {
    const target = event === 'message' || event === 'disconnect' ? incoming : nodeProcess;
    return onceOnly ? target.once(event, handler) : target.on(event, handler);
  };

  vi.stubGlobal('process', Object.create(nodeProcess, {
    connected: { get: () => connected },
    once: { value: (event: string, handler: (...args: any[]) => void) => receive(event, handler, true) },
    on: { value: (event: string, handler: (...args: any[]) => void) => receive(event, handler, false) },
    send: {
      value: (message: unknown, callback: (error: Error | null) => void) => {
        if (!sendError) outgoing.emit('message', message);
        callback(sendError ?? null);
        return !sendError;
      },
    },
    disconnect: {
      value: () => {
        connected = false;
        incoming.emit('disconnect');
        outgoing.emit('closed');
      },
    },
    exit: { value: exit },
  }));

  await import('../providers/localRerankWorker.js');
  return {
    async request(message: unknown): Promise<unknown> {
      const reply = once(outgoing, 'message');
      incoming.emit('message', message);
      return (await reply)[0];
    },
    send(message: unknown): void {
      incoming.emit('message', message);
    },
    closed: () => once(outgoing, 'closed'),
    failSending: () => { sendError = new Error('fixture IPC disconnected'); },
    exit,
  };
}

describe('local rerank worker IPC entry', () => {
  beforeEach(() => {
    vi.resetModules();
    disposeModel.mockReset();
    waitForBackend.mockReset();
    loadModel.mockReset().mockResolvedValue(Object.assign((texts: string[]) => {
      if (texts.includes('error')) throw new Error('fixture inference error');
      return { logits: { dims: [texts.length, 1], data: texts.map((text) => text === 'best' ? 4 : -4) } };
    }, { dispose: disposeModel }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('ignores a load of the entry without a parent IPC channel', async () => {
    const onceEvent = vi.fn();
    vi.stubGlobal('process', Object.create(process, {
      send: { value: undefined },
      once: { value: onceEvent },
    }));
    await import('../providers/localRerankWorker.js');
    expect(onceEvent).not.toHaveBeenCalledWith('disconnect', expect.any(Function));
    expect(loadModel).not.toHaveBeenCalled();
  });

  it('settles a deadline and a caller abort while a shared backend import is pending', async () => {
    let releaseBackend!: () => void;
    waitForBackend.mockReturnValue(new Promise<void>((resolve) => { releaseBackend = resolve; }));
    const { LocalCrossEncoderReranker } = await import('../providers/LocalCrossEncoderReranker.js');
    const provider = new LocalCrossEncoderReranker({ providerId: 'local', maxQueuedPasses: 1 });
    const input = { query: 'query', documents: [{ id: 'one', content: 'best' }] };
    const request = { providerId: 'local', modelId: '' };
    const stop = new AbortController();
    const reason = new DOMException('fixture caller aborted', 'AbortError');
    try {
      await expect(provider.rerank(input, { ...request, timeoutMs: 0 })).rejects.toHaveProperty('name', 'TimeoutError');
      const timedOut = expect(provider.rerank(input, { ...request, timeoutMs: 25 }))
        .rejects.toHaveProperty('name', 'TimeoutError');
      const aborted = expect(provider.rerank(input, { ...request, signal: stop.signal })).rejects.toBe(reason);
      stop.abort(reason);
      await Promise.all([timedOut, aborted]);
      expect(loadModel).not.toHaveBeenCalled();
    } finally {
      releaseBackend();
      await provider.dispose();
    }
  });

  it('loads, scores by input index, reports inference failure, and releases the model', async () => {
    const worker = await openWorker();
    expect(await worker.request(options)).toEqual({ kind: 'ready' });
    expect(await worker.request({ id: 2, query: 'query', texts: ['other', 'best'], topN: 1 })).toMatchObject({
      kind: 'result',
      id: 2,
      value: { scores: [{ index: 1, relevanceScore: expect.any(Number) }] },
    });
    expect(
      await worker.request({ id: 5, query: 'query', texts: ['other', 'best'], maxSequenceLength: 64, batchSize: 1 }),
    ).toMatchObject({
      kind: 'result',
      id: 5,
      value: {
        diagnostics: { providerMetrics: { batchSize: 1, forwardPasses: 2 } },
      },
    });
    expect(await worker.request({ id: 3, query: 'query', texts: ['error'] })).toEqual({ kind: 'error', id: 3 });

    disposeModel.mockRejectedValueOnce(new Error('fixture model cleanup error'));
    const closed = worker.closed();
    worker.send('dispose');
    await closed;
    expect(disposeModel).toHaveBeenCalledOnce();
    expect(worker.exit).toHaveBeenCalledOnce();
  });

  it('reports a load failure and exits without accepting scoring requests', async () => {
    loadModel.mockRejectedValueOnce(new Error('fixture model load error'));
    const worker = await openWorker();
    const closed = worker.closed();
    expect(await worker.request(options)).toEqual({ kind: 'load_failed' });
    await closed;
    expect(disposeModel).not.toHaveBeenCalled();
    expect(worker.exit).toHaveBeenCalledOnce();
  });

  it('exits when the parent can no longer receive replies', async () => {
    const worker = await openWorker();
    expect(await worker.request(options)).toEqual({ kind: 'ready' });
    const closed = worker.closed();
    worker.failSending();
    worker.send({ id: 4, query: 'query', texts: ['best'] });
    await closed;
    expect(worker.exit).toHaveBeenCalledOnce();
  });

  it('honors a dispose message received while model initialization is still in progress', async () => {
    let releaseInit!: () => void;
    loadModel.mockReturnValueOnce(
      new Promise((resolve) => {
        releaseInit = () => resolve(Object.assign(() => ({ logits: { dims: [1, 1], data: [1] } }), { dispose: disposeModel }));
      }),
    );
    const worker = await openWorker();
    const closed = worker.closed();
    worker.send(options);
    await vi.waitFor(() => expect(loadModel).toHaveBeenCalledOnce());

    // Send 'dispose' BEFORE loadModel resolves: child must disconnect & exit immediately without waiting!
    worker.send('dispose');
    await closed;
    expect(worker.exit).toHaveBeenCalledOnce();
    releaseInit();
    // Flush microtasks so serve()'s post-initialize cleanup finishes while the stubbed process is still active.
    await Promise.resolve();
    await Promise.resolve();
  });
});

describe('local rerank parent transport', () => {
  const input = { query: 'query', documents: [{ id: 'one', content: 'best' }] };
  const request = { providerId: 'local' as const, modelId: options.modelId };

  function childProcess() {
    const child = Object.assign(new EventEmitter(), {
      pid: 123 as number | undefined,
      connected: true,
      exitCode: null as number | null,
      signalCode: null,
      stderr: Object.assign(new EventEmitter(), { unref: vi.fn() }),
      channel: { ref: vi.fn(), unref: vi.fn() },
      send: vi.fn(),
      ref: vi.fn(),
      unref: vi.fn(),
      kill: vi.fn(),
    });
    fork.mockReturnValue(child);
    return child;
  }

  async function provider() {
    const { LocalCrossEncoderReranker } = await import('../providers/LocalCrossEncoderReranker.js');
    return new LocalCrossEncoderReranker({ providerId: 'local', defaultModelId: options.modelId });
  }

  beforeEach(() => {
    vi.resetModules();
    env.useCustomCache = false;
    waitForBackend.mockReset();
    fork.mockReset();
    stat.mockReset().mockResolvedValue({ isFile: () => true });
    loadModel.mockReset().mockResolvedValue(() => ({ logits: { dims: [1, 1], data: [4] } }));
  });

  it.each(['entry unavailable', 'fork refused'] as const)('scores on the host when the %s', async (failure) => {
    const { resetLoggerFactory, setLoggerFactory } = await import('../../../../core/logging/loggerFactory.js');
    const warn = vi.fn();
    setLoggerFactory(() => ({ info: vi.fn(), warn, error: vi.fn() }));
    if (failure === 'entry unavailable') stat.mockResolvedValue({ isFile: () => false });
    else fork.mockImplementation(() => { throw new Error('fixture fork refusal'); });
    const first = await provider();
    const second = await provider();
    try {
      // Warm-up and lazy scoring both recover from the same unavailable transport.
      await first.initialize();
      expect((await second.rerank(input, request)).results[0].id).toBe('one');
      expect((await first.rerank(input, request)).results[0].id).toBe('one');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(stat).toHaveBeenCalledOnce();
      expect(fork).toHaveBeenCalledTimes(failure === 'fork refused' ? 1 : 0);
    } finally {
      resetLoggerFactory();
      await Promise.all([first.dispose(), second.dispose()]);
    }
  });

  it('keeps a lazy local load in the host when its custom cache is enabled', async () => {
    env.useCustomCache = true;
    const reranker = await provider();
    try {
      expect((await reranker.rerank(input, request)).results[0].id).toBe('one');
      expect(loadModel).toHaveBeenCalledOnce();
      expect(fork).not.toHaveBeenCalled();
    } finally {
      await reranker.dispose();
    }
  });

  it('reports startup exit codes without passing raw child output to the logger', async () => {
    const { resetLoggerFactory, setLoggerFactory } = await import('../../../../core/logging/loggerFactory.js');
    const warn = vi.fn();
    setLoggerFactory(() => ({ info: vi.fn(), warn, error: vi.fn() }));
    const child = childProcess();
    const reranker = await provider();
    const loading = expect(reranker.initialize()).rejects.toMatchObject({ reason: 'load_failed' });
    try {
      await vi.waitFor(() => expect(child.send).toHaveBeenCalledOnce());
      child.stderr.emit('data', Buffer.from('private fixture words ERR_MODULE_'));
      child.stderr.emit('data', Buffer.from('NOT_FOUND other fixture words'));
      child.exitCode = 1;
      child.emit('exit', 1, null);
      child.emit('close', 1, null);
      await loading;
      expect(warn.mock.calls).toEqual([
        ['Local reranker worker exited during startup', { code: 1, signal: null, diagnostic: 'ERR_MODULE_NOT_FOUND' }],
      ]);
    } finally {
      resetLoggerFactory();
      await reranker.dispose();
    }
  });

  it('keeps a newer worker selected when a superseded worker cannot start', async () => {
    const superseded = childProcess();
    superseded.pid = undefined;
    const selected = childProcess();
    fork.mockReturnValueOnce(superseded);
    const reranker = await provider();
    const old = reranker.rerank(input, request);
    void old.catch(() => undefined);
    try {
      await vi.waitFor(() => expect(superseded.send).toHaveBeenCalledOnce());
      const updating = reranker.initialize('fixture/new-model');
      await vi.waitFor(() => expect(selected.send).toHaveBeenCalledOnce());
      selected.emit('message', { kind: 'ready' });
      await updating;

      superseded.emit('error', new Error('fixture spawn failure'));
      await expect(old).rejects.toMatchObject({ reason: 'worker_unavailable' });
      selected.send.mockImplementation(({ id }: { id: number }) => {
        queueMicrotask(() => selected.emit('message', {
          kind: 'result', id, value: { scores: [{ index: 0, relevanceScore: 0.4 }] },
        }));
      });
      expect((await reranker.rerank(input, request)).results[0].relevanceScore).toBe(0.4);
      expect(loadModel).not.toHaveBeenCalled();
    } finally {
      selected.exitCode = 0;
      selected.emit('exit', 0, null);
      await reranker.dispose();
    }
  });

  it.each(['deadline', 'abort'] as const)('honors a caller %s during host model loading', async (stop) => {
    stat.mockResolvedValue({ isFile: () => false });
    vi.useFakeTimers();
    const reranker = await provider();
    const controller = new AbortController();
    const inference = vi.fn(() => ({ logits: { dims: [1, 1], data: [4] } }));
    let releaseLoad!: (model: typeof inference) => void;
    loadModel.mockReturnValueOnce(new Promise((resolve) => { releaseLoad = resolve; }));
    const finished = vi.fn();
    const call = reranker.rerank(input, { ...request, signal: controller.signal, timeoutMs: 2000 })
      .then(() => finished('scored'), (error: Error) => finished(error.name));
    const disposed = vi.fn();
    let close: Promise<unknown> | undefined;
    try {
      await vi.waitFor(() => expect(loadModel).toHaveBeenCalledOnce());
      if (stop === 'abort') controller.abort();
      else await vi.advanceTimersByTimeAsync(2000);
      await vi.waitFor(() => expect(finished).toHaveBeenCalledWith(stop === 'abort' ? 'AbortError' : 'TimeoutError'));
      close = reranker.dispose().then(disposed);
      await vi.advanceTimersByTimeAsync(0);
      expect(disposed).not.toHaveBeenCalled();
    } finally {
      releaseLoad(inference);
      await call;
      await (close ?? reranker.dispose());
      vi.useRealTimers();
    }
    expect(inference).not.toHaveBeenCalled();
  });

  it('closes a warm worker after its last owner stays away for the idle grace', async () => {
    const child = childProcess();
    const first = await provider();
    const replacement = await provider();
    try {
      const loading = first.initialize();
      await vi.waitFor(() => expect(child.send).toHaveBeenCalledOnce());
      child.emit('message', { kind: 'ready' });
      await loading;

      vi.useFakeTimers();
      await first.dispose();
      await replacement.initialize();
      await vi.advanceTimersByTimeAsync(1000);
      expect(fork).toHaveBeenCalledOnce();
      expect(child.send).toHaveBeenCalledOnce();
      await replacement.dispose();
      await vi.advanceTimersByTimeAsync(1000);
      expect(child.send).toHaveBeenLastCalledWith('dispose', expect.any(Function));
      child.exitCode = 0;
      child.emit('exit', 0, null);
    } finally {
      vi.useRealTimers();
      await Promise.all([first.dispose(), replacement.dispose()]);
    }
  });

  it('shares one worker across providers with different maxSequenceLength and forwards each request length', async () => {
    const child = childProcess();
    const { LocalCrossEncoderReranker } = await import('../providers/LocalCrossEncoderReranker.js');
    const recallProvider = new LocalCrossEncoderReranker({
      providerId: 'local',
      defaultModelId: options.modelId,
      maxSequenceLength: 256,
      batchSize: 16,
    });
    const directProvider = new LocalCrossEncoderReranker({
      providerId: 'local',
      defaultModelId: options.modelId,
      maxSequenceLength: 512,
      batchSize: 32,
    });
    const sentRequests: Array<Record<string, unknown>> = [];
    child.send.mockImplementation((message: unknown) => {
      if (typeof message === 'object' && message !== null && 'id' in message) {
        const req = message as Record<string, unknown>;
        sentRequests.push({ ...req });
        queueMicrotask(() => child.emit('message', {
          kind: 'result',
          id: req.id,
          value: { scores: [{ index: 0, relevanceScore: 0.7 }] },
        }));
      }
    });
    try {
      const loading = Promise.all([recallProvider.initialize(), directProvider.initialize()]);
      await vi.waitFor(() => expect(child.send).toHaveBeenCalledOnce());
      child.emit('message', { kind: 'ready' });
      await loading;

      await recallProvider.rerank(input, { ...request, params: { maxQueryTokens: 126 } });
      await directProvider.rerank(input, request);

      expect(fork).toHaveBeenCalledOnce();
      expect(sentRequests).toEqual([
        expect.objectContaining({ maxSequenceLength: 256, batchSize: 16, maxQueryTokens: 126 }),
        expect.objectContaining({ maxSequenceLength: 512, batchSize: 32 }),
      ]);
    } finally {
      child.exitCode = 0;
      child.emit('exit', 0, null);
      await Promise.all([recallProvider.dispose(), directProvider.dispose()]);
    }
  });
});
