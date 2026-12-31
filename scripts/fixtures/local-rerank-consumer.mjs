import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { LocalCrossEncoderReranker } from '@framers/agentos/cognition/rag/reranking';
import { RecallReranker, RERANK_DEFAULTS } from '@framers/agentos/cognition/memory/retrieval/recall/rerank';

assert.equal(
  import.meta.resolve('@framers/agentos/cognition/rag/reranking'),
  new URL('./node_modules/@framers/agentos/dist/cognition/rag/reranking/index.js', import.meta.url).href,
);

const documents = (first) => [
  { id: 'first', content: first, score: 0.8 },
  { id: 'second', content: 'best', score: 0.1 },
];
const loadLog = (modelId) => readFileSync(process.env.RERANK_LOADS, 'utf8').trim().split('\n')
  .map((line) => JSON.parse(line)).filter((entry) => entry.modelId === modelId);
const kept = (reason) => ({ record: { provider: 'none', reason }, scores: new Map() });
const hold = (stage) => {
  const gate = `${process.env.RERANK_LOADS}.${stage}`;
  writeFileSync(gate, '');
  return () => rmSync(gate, { force: true });
};

test('a request times out during the cold backend import without starting a pass', async () => {
  const modelId = 'fixture/cold';
  const provider = new LocalCrossEncoderReranker({ providerId: 'local', defaultModelId: modelId });
  const release = hold('import');
  const run = (timeoutMs) => provider.rerank(
    { query: 'query', documents: documents('short') },
    { providerId: 'local', modelId, timeoutMs },
  );
  const deadline = run(25).then(() => 'scored', (error) => error.name);
  try {
    assert.equal(await Promise.race([deadline, delay(400, 'still waiting')]), 'TimeoutError');
    assert.equal(existsSync(process.env.RERANK_LOADS), false, 'an expired call must not warm the model');
    release();
    assert.deepEqual((await run(2500)).results.map(({ id }) => id), ['second', 'first']);
  } finally {
    release();
    await deadline;
    await provider.dispose();
  }
});

test('a busy shared worker leaves timers and two recall deadlines free to settle and discards its late scores', async () => {
  const model = 'fixture/timing';
  const setting = { kind: 'local', model, revision: 'fixture' };
  const release = hold('inference');
  const recall = new RecallReranker({ ...setting, timeoutMs: 180 });
  const second = new RecallReranker({ ...setting, timeoutMs: 60 });
  const direct = new LocalCrossEncoderReranker({ providerId: 'local', defaultModelId: model, revision: 'fixture' });
  try {
    recall.start();
    second.start();
    await Promise.all([recall.ready(), second.ready(), direct.initialize()]);
    const started = performance.now();
    const tick = delay(20).then(() => performance.now() - started);
    const first = recall.rerank('query', documents('slow'));
    await delay(5);
    const other = second.rerank('query', documents('short'));
    // A slow result has different ids from the next caller's, even though both use the same model.
    const fast = direct.rerank(
      { query: 'query', documents: [{ id: 'only-fast', content: 'best' }] },
      { providerId: 'local', modelId: model, timeoutMs: 2500 },
    );
    assert.ok(await tick < 120, 'a 20 ms timer must fire within 100 ms of its due time during inference');
    assert.deepEqual(await other, kept('timeout'));
    assert.ok(performance.now() - started < 160, 'the second recall must settle while the first pass is busy');
    assert.deepEqual(await first, kept('timeout'));
    assert.ok(performance.now() - started < 330, 'the first recall must settle at its deadline');
    assert.deepEqual(await recall.rerank('query', documents('short')), kept('timeout'));
    assert.deepEqual(await recall.rerank('query', documents('short')), kept('timeout'));
    assert.deepEqual(await recall.rerank('query', documents('short')), kept('backoff'));
    release();
    assert.deepEqual((await fast).results.map(({ id }) => id), ['only-fast']);
    const loads = loadLog(model);
    assert.equal(loads.length, 1);
    assert.notEqual(loads[0].pid, process.pid, 'the packed worker must load and own the model');
  } finally {
    release();
    await Promise.all([recall.dispose(), second.dispose(), direct.dispose()]);
  }
});

test('a full queue rejects at once, and an expired waiting call frees its slot', async () => {
  const modelId = 'fixture/queue';
  const release = hold('inference');
  const provider = new LocalCrossEncoderReranker({ providerId: 'local', defaultModelId: modelId, maxQueuedPasses: 1 });
  const run = (text, timeoutMs) => provider.rerank(
    { query: 'query', documents: documents(text) },
    { providerId: 'local', modelId, timeoutMs },
  );
  try {
    await provider.initialize();
    const active = run('slow', 2500);
    const queued = run('short', 100);
    void queued.catch(() => undefined);
    const started = performance.now();
    await assert.rejects(run('short', 2500), { name: 'TimeoutError' });
    assert.ok(performance.now() - started < 90, 'overflow must settle without waiting for a slot');
    await assert.rejects(queued, { name: 'TimeoutError' });
    const replacement = run('short', 2500);
    await delay(120);
    release();
    const output = await replacement;
    assert.deepEqual(output.results.map(({ id }) => id), ['second', 'first']);
    assert.ok(output.diagnostics.latencyMs >= 100, 'provider latency must include time waiting in the queue');
    await active;
  } finally {
    release();
    await provider.dispose();
  }
});

test('an exhausted deadline never starts a pass on a warm worker', async () => {
  const modelId = 'fixture/expired';
  const provider = new LocalCrossEncoderReranker({ providerId: 'local', defaultModelId: modelId });
  const run = (text, timeoutMs) => provider.rerank(
    { query: 'query', documents: documents(text) },
    { providerId: 'local', modelId, timeoutMs },
  );
  try {
    await provider.initialize();
    const outcome = await run('expired', 0).then(() => 'scored', (error) => error.name);
    await run('short', 2500);
    assert.equal(existsSync(`${process.env.RERANK_LOADS}.expired`), false, 'an expired request must not run');
    assert.equal(outcome, 'TimeoutError');
  } finally {
    await provider.dispose();
  }
});

test('a worker exit reports an error, backs off and retries on a later recall', async () => {
  const model = 'fixture/crash';
  const recall = new RecallReranker({ kind: 'local', model, revision: 'fixture', timeoutMs: 2500 });
  const now = Date.now;
  try {
    recall.start();
    await recall.ready();
    assert.deepEqual(await recall.rerank('query', documents('crash')), kept('error'));
    assert.deepEqual(await recall.rerank('query', documents('short')), kept('error'));
    assert.deepEqual(await recall.rerank('query', documents('short')), kept('error'));
    assert.deepEqual(await recall.rerank('query', documents('short')), kept('backoff'));
    assert.equal(loadLog(model).length, 1, 'the worker must not restart during back-off');
    const resumedAt = now() + RERANK_DEFAULTS.backoffMs + 1;
    Date.now = () => resumedAt;
    assert.equal((await recall.rerank('query', documents('short'))).record.provider, 'local');
    assert.equal(loadLog(model).length, 2);
  } finally {
    Date.now = now;
    await recall.dispose();
  }
});

test('a tokenizer failure cannot leave a stuck model load blocking worker replacement', async () => {
  const modelId = 'fixture/load-fails';
  const provider = new LocalCrossEncoderReranker({ providerId: 'local', defaultModelId: modelId });
  const clearFailure = hold('fail-once');
  const release = hold('load');
  const now = Date.now;
  try {
    await assert.rejects(provider.initialize(), { name: 'LocalRerankWorkerError', reason: 'load_failed' });
    const resumedAt = now() + RERANK_DEFAULTS.backoffMs + 1;
    Date.now = () => resumedAt;
    const replacement = provider.rerank(
      { query: 'query', documents: documents('short') },
      { providerId: 'local', modelId, timeoutMs: 3500 },
    );
    assert.deepEqual((await replacement).results.map(({ id }) => id), ['second', 'first']);
    assert.notEqual(loadLog(modelId)[0].pid, loadLog(modelId)[1].pid);
  } finally {
    Date.now = now;
    release();
    clearFailure();
    await provider.dispose();
  }
});

test('the packed worker limits padding for one long candidate and preserves the single-pair ranking', async () => {
  const modelId = 'fixture/length-aware';
  const batched = new LocalCrossEncoderReranker({ providerId: 'local', defaultModelId: modelId, maxSequenceLength: 64 });
  const single = new LocalCrossEncoderReranker({
    providerId: 'local', defaultModelId: modelId, maxSequenceLength: 64, batchSize: 1,
  });
  const input = {
    query: 'query',
    documents: [
      { id: 'long', content: 'word '.repeat(100).trim() },
      ...Array.from({ length: 17 }, (_, index) => ({
        id: `short-${index}`,
        content: index === 8 ? 'best' : 'short note',
      })),
    ],
  };
  const request = { providerId: 'local', modelId, timeoutMs: 2500 };
  const recordedShapes = () => readFileSync(`${process.env.RERANK_LOADS}.shapes`, 'utf8').trim().split('\n')
    .map((line) => JSON.parse(line));
  try {
    const result = await batched.rerank(input, request);
    const shapes = recordedShapes();
    const baseline = await single.rerank(input, request);
    assert.deepEqual(result.results, baseline.results);
    assert.equal(shapes.reduce((sum, { rows }) => sum + rows, 0), input.documents.length);
    assert.equal(Math.max(...shapes.map(({ width }) => width)), 64);
    const paddedTokens = shapes.reduce((sum, { rows, width }) => sum + rows * width, 0);
    assert.ok(paddedTokens < 64 * input.documents.length / 2, `scored ${paddedTokens} padded tokens`);
    assert.ok(shapes.some(({ rows }) => rows > 1), 'short pairs must still batch together');
  } finally {
    await Promise.all([batched.dispose(), single.dispose()]);
  }
});

test('recall forwards local inference options to the packed worker', async () => {
  const model = 'fixture/recall-options';
  const reranker = new RecallReranker({
    kind: 'local', model, revision: 'a'.repeat(40), timeoutMs: 2500,
    maxSequenceLength: 12, batchSize: 1, intraOpNumThreads: 2, interOpNumThreads: 3, dtype: 'fp16',
  });
  const candidates = [
    { id: 'long', content: 'long '.repeat(20), score: 1 },
    { id: 'short', content: 'best', score: 0.5 },
  ];
  try {
    reranker.start();
    await reranker.ready();
    const output = await reranker.rerank('query', candidates);
    assert.equal(output.record.provider, 'local');
    assert.equal(output.scores.size, candidates.length);
    const [load] = loadLog(model);
    assert.equal(load.dtype, 'fp16');
    assert.deepEqual(load.sessionOptions, { intraOpNumThreads: 2, interOpNumThreads: 3 });
    const shapes = readFileSync(`${process.env.RERANK_LOADS}.options-shapes`, 'utf8').trim().split('\n')
      .map((line) => JSON.parse(line));
    assert.deepEqual(shapes, [{ rows: 1, width: 12 }, { rows: 1, width: 5 }]);
  } finally {
    await reranker.dispose();
  }
});

for (const model of ['cross-encoder/ms-marco-MiniLM-L12-v2', 'cross-encoder/ms-marco-MiniLM-L-12-v2']) {
  test(`recall loads the named 8-bit file for ${model} with an unset dtype`, async () => {
    const reranker = new RecallReranker({ kind: 'local', model, revision: 'a'.repeat(40) });
    try {
      reranker.start();
      await reranker.ready();
      const output = await reranker.rerank('query', documents('short'));
      assert.equal(output.record.provider, 'local');
      const [load] = loadLog(model);
      assert.equal(load.modelFileName, 'model_quint8_avx2');
      assert.equal(load.dtype, 'fp32');
    } finally {
      await reranker.dispose();
    }
  });
}


test('a recall replacement with the same model reuses the loaded worker', async () => {
  const model = 'fixture/replacement';
  const settings = { kind: 'local', model, revision: 'fixture' };
  const first = new RecallReranker(settings);
  const replacement = new RecallReranker({ ...settings, timeoutMs: 2500 });
  try {
    first.start();
    await first.ready();
    replacement.start();
    const disposed = first.dispose();
    await replacement.ready();
    assert.equal((await replacement.rerank('query', documents('short'))).record.provider, 'local');
    await disposed;
    assert.equal(loadLog(model).length, 1, 'the replacement must keep the loaded model');
  } finally {
    await Promise.all([first.dispose(), replacement.dispose()]);
  }
});

test('local recall uses the host custom cache when remote models are disabled', async () => {
  const model = 'fixture/custom-cache';
  const { env } = await import('./node_modules/@framers/agentos/node_modules/@huggingface/transformers/index.mjs');
  const saved = { allowRemoteModels: env.allowRemoteModels, useCustomCache: env.useCustomCache, customCache: env.customCache };
  let cacheReads = 0;
  Object.assign(env, {
    allowRemoteModels: false,
    useCustomCache: true,
    customCache: { async match() { cacheReads += 1; return new Response('fixture'); } },
  });
  const recall = new RecallReranker({ kind: 'local', model, revision: 'fixture' });
  try {
    recall.start();
    await recall.ready();
    assert.equal((await recall.rerank('query', documents('short'))).record.provider, 'local');
    assert.equal(cacheReads, 1);
    assert.equal(loadLog(model)[0].pid, process.pid);
  } finally {
    await recall.dispose();
    Object.assign(env, saved);
  }
});

test('a cold rerank finishes before disposal and keeps its worker shared', async () => {
  const modelId = 'fixture/dispose-race';
  const create = () => new LocalCrossEncoderReranker({ providerId: 'local', defaultModelId: modelId });
  const first = create();
  const second = create();
  const third = create();
  const events = [];
  const scored = first.rerank(
    { query: 'query', documents: documents('short') },
    { providerId: 'local', modelId, timeoutMs: 3500 },
  ).then((output) => {
    events.push('scored');
    return output;
  });
  const disposed = first.dispose().then(() => events.push('disposed'));
  try {
    await Promise.all([scored, disposed, second.initialize()]);
    await third.initialize();
    assert.deepEqual((await scored).results.map(({ id }) => id), ['second', 'first']);
    assert.deepEqual(events, ['scored', 'disposed']);
    assert.equal(loadLog(modelId).length, 1, 'all three providers must reuse one model load');
  } finally {
    await Promise.all([first.dispose(), second.dispose(), third.dispose()]);
  }
});

test('a multi-worker pool dispatches concurrent passes across distinct forked PIDs and isolates a worker exit', async () => {
  const modelId = 'fixture/multi-worker-pool';
  const release = hold('inference');
  const pool = new LocalCrossEncoderReranker({
    providerId: 'local',
    defaultModelId: modelId,
    workerPoolSize: 2,
    intraOpNumThreads: 1,
  });
  const run = (text, timeoutMs = 3500) => pool.rerank(
    { query: 'query', documents: documents(text) },
    { providerId: 'local', modelId, timeoutMs },
  );
  try {
    await pool.initialize();
    await pool.allReady();
    const loads = loadLog(modelId);
    assert.equal(loads.length, 2, 'workerPoolSize: 2 must warm two worker processes');
    assert.notEqual(loads[0].pid, process.pid);
    assert.notEqual(loads[1].pid, process.pid);
    assert.notEqual(loads[0].pid, loads[1].pid, 'each worker slot must run in its own child process');

    // Hold Worker 0 inside a blocking pass while Request 2 finishes immediately on Worker 1!
    const slowPass = run('slow', 4500);
    await delay(25);
    const fastStarted = performance.now();
    const fastOutput = await run('short', 2500);
    assert.ok(performance.now() - fastStarted < 800, 'concurrent pass must complete on the idle sibling worker');
    assert.deepEqual(fastOutput.results.map(({ id }) => id), ['second', 'first']);
    assert.equal(typeof fastOutput.diagnostics.providerMetrics.queueMs, 'number');
    assert.equal(typeof fastOutput.diagnostics.providerMetrics.ipcMs, 'number');
    assert.equal(typeof fastOutput.diagnostics.providerMetrics.workerRssBytes, 'number');
    release();
    await slowPass;

    // Crashing one worker fails only that request while the surviving sibling continues serving immediately!
    await assert.rejects(run('crash', 2500), { name: 'LocalRerankWorkerError', reason: 'worker_exit' });
    const survivorOutput = await run('short', 2500);
    assert.deepEqual(survivorOutput.results.map(({ id }) => id), ['second', 'first']);
  } finally {
    release();
    await pool.dispose();
  }
});

test('the unpacked package scores in process when the worker entry is missing', async () => {
  const modelId = 'fixture/missing-worker';
  const loadedId = 'fixture/retained-worker';
  const worker = new URL('./node_modules/@framers/agentos/dist/cognition/rag/reranking/providers/localRerankWorker.js', import.meta.url);
  const loaded = new LocalCrossEncoderReranker({ providerId: 'local', defaultModelId: loadedId });
  const provider = new LocalCrossEncoderReranker({ providerId: 'local', defaultModelId: modelId });
  const run = (content) => provider.rerank(
    { query: 'query', documents: documents(content) },
    { providerId: 'local', modelId, timeoutMs: 2500 },
  );
  try {
    await loaded.initialize();
    rmSync(worker);
    const result = await run('short');
    assert.deepEqual(result.results.map(({ id }) => id), ['second', 'first']);
    assert.equal(loadLog(modelId)[0].pid, process.pid);

    const release = hold('host-inference');
    const scored = run('hold-host');
    const disposed = provider.dispose();
    try {
      assert.equal(await Promise.race([disposed.then(() => 'disposed'), delay(50, 'pending')]), 'pending');
    } finally {
      release();
      await Promise.all([scored, disposed]);
    }

    await assert.rejects(loaded.initialize('fixture/replacement-refused'), /fixture host replacement failed/);
    const retained = await loaded.rerank(
      { query: 'query', documents: documents('short') },
      { providerId: 'local', modelId: loadedId, timeoutMs: 2500 },
    );
    assert.deepEqual(retained.results.map(({ id }) => id), ['second', 'first']);
    const loads = loadLog(loadedId);
    assert.equal(loads.length, 1, 'a failed host replacement must keep the worker model');
    assert.notEqual(loads[0].pid, process.pid);

    const blockedId = 'fixture/blocked-host-load';
    const blocked = new LocalCrossEncoderReranker({ providerId: 'local', defaultModelId: blockedId });
    const releaseLoad = hold('host-load');
    const outcome = blocked.rerank(
      { query: 'query', documents: documents('expired') },
      { providerId: 'local', modelId: blockedId, timeoutMs: 100 },
    ).then(() => 'scored', (error) => error.name);
    try {
      assert.equal(await Promise.race([outcome, delay(500, 'pending')]), 'TimeoutError');
    } finally {
      releaseLoad();
      await outcome;
      await blocked.dispose();
    }
    assert.equal(existsSync(`${process.env.RERANK_LOADS}.expired`), false, 'an expired host request must not score after loading');
  } finally {
    await Promise.all([provider.dispose(), loaded.dispose()]);
  }
});
