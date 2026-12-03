import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

test('a busy shared worker leaves timers and two recall deadlines free to settle and discards its late scores', async () => {
  const model = 'fixture/timing';
  const setting = { kind: 'local', model, revision: 'fixture' };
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
    assert.deepEqual((await fast).results.map(({ id }) => id), ['only-fast']);
    const loads = loadLog(model);
    assert.equal(loads.length, 1);
    assert.notEqual(loads[0].pid, process.pid, 'the packed worker must load and own the model');
  } finally {
    await Promise.all([recall.dispose(), second.dispose(), direct.dispose()]);
  }
});

test('a full queue rejects at once, and an expired waiting call frees its slot', async () => {
  const modelId = 'fixture/queue';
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
    assert.deepEqual((await replacement).results.map(({ id }) => id), ['second', 'first']);
    await active;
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
