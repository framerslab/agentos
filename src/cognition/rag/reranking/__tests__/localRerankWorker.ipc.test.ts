import { EventEmitter, once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { loadModel, disposeModel, waitForBackend } = vi.hoisted(() => ({
  loadModel: vi.fn(),
  disposeModel: vi.fn(),
  waitForBackend: vi.fn(),
}));

vi.mock('../../../../core/utils/importOptional.js', () => ({
  importOptional: async () => {
    await waitForBackend();
    return {
      env: { version: '3.8.1', allowRemoteModels: false },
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
});
