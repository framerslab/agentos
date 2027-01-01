import { afterEach, describe, expect, it, vi } from 'vitest';
import { GMIError, GMIErrorCode } from '../../core/utils/errors.js';
import type { IRetrievalAugmentor } from '../../cognition/rag/IRetrievalAugmentor.js';
import { assistant, startRuntime } from './helpers/runtimeLimits.js';
import { reply } from './helpers/stubProviders.js';

const orchestratorConfig = { defaultAgentTurnTimeoutMs: 50 };
const heldReply = () => reply.hold([], new Promise<void>(() => {}));

afterEach(() => { vi.useRealTimers(); });

describe('stopping a turn on the full runtime', () => {
  it('reports one timeout, aborts the provider and answers the next turn', async () => {
    const { model, turn } = await startRuntime([heldReply(), reply.text('Ready.')], { orchestratorConfig });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const started = new Promise<void>(resolve => { model.onModelCall = resolve; });
    const pending = turn();
    await started;
    await vi.advanceTimersByTimeAsync(50);
    const chunks = await pending;
    expect(chunks.filter(c => c.type === 'error')).toHaveLength(1);
    expect(chunks.at(-1)).toMatchObject({
      type: 'error', code: 'SYS_TIMEOUT', message: 'The turn did not finish within 50 ms.', details: { timeoutMs: 50 },
    });
    expect(model.aborts).toBe(1);
    expect(chunks.find(c => c.type === 'metadata_update' && c.updates.taskOutcome))
      .toMatchObject({ updates: { taskOutcomeKpi: { sampleCount: 1 } } });
    const next = await turn();
    expect(next.find(c => c.type === 'final_response')).toMatchObject({ finalResponseText: 'Ready.' });
  });

  it.each([
    { title: 'with no reason', reason: undefined, code: 'LLM_PROVIDER_ERROR' },
    { title: 'with a timeout of its own', reason: new GMIError('The page was closed.', GMIErrorCode.TIMEOUT), code: 'SYS_TIMEOUT' },
  ])('lets the host stop a provider request $title before the turn timer expires', async ({ reason, code }) => {
    const { model, turn } = await startRuntime([heldReply()], { orchestratorConfig });
    const caller = new AbortController();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const started = new Promise<void>(resolve => { model.onModelCall = resolve; });
    const pending = turn({ abortSignal: caller.signal });
    await started;
    caller.abort(reason);
    const chunks = await pending;
    expect(chunks.filter(c => c.type === 'error')).toHaveLength(1);
    expect(chunks.at(-1)).toMatchObject({ type: 'error', code });
    expect(model.aborts).toBe(1);
    // the host's own stop is no failure of the persona: the rolling window does not count it
    expect(chunks.find(c => c.type === 'metadata_update' && c.updates.taskOutcome))
      .toMatchObject({ updates: { taskOutcomeKpi: null } });
  });

  it('waits for the running tool and sends no further request after expiry', async () => {
    let finished = false;
    let startTool!: () => void;
    const started = new Promise<void>(resolve => { startTool = resolve; });
    const { model, turn } = await startRuntime([
      reply.tools([{ id: 'wait-1', name: 'wait', args: {} }]), reply.text('Late.'),
    ], {
      orchestratorConfig,
      tools: {
        wait: {
          description: 'Wait briefly.',
          execute: async () => {
            startTool();
            await new Promise<void>(resolve => setTimeout(resolve, 150));
            finished = true;
            return 'Done.';
          },
        },
      },
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pending = turn();
    await started;
    await vi.advanceTimersByTimeAsync(150);
    const chunks = await pending;
    expect(finished).toBe(true);
    // the step before the tool was billed
    expect(chunks.at(-1)).toMatchObject({
      type: 'error', code: 'SYS_TIMEOUT', details: { timeoutMs: 50, usage: { totalTokens: 14 } },
    });
    expect(model.seen).toHaveLength(1);
  });

  it('ends a turn whose retrieval never answers', async () => {
    let ask!: () => void;
    const asked = new Promise<void>(resolve => { ask = resolve; });
    const retrieveContext = () => { ask(); return new Promise<never>(() => {}); };
    const { model, turn } = await startRuntime([reply.text('Ready.')], {
      orchestratorConfig,
      retrievalAugmentor: { retrieveContext } as unknown as IRetrievalAugmentor,
      personas: [{
        ...assistant, memoryConfig: { enabled: true, ragConfig: { enabled: true, retrievalTriggers: { onUserQuery: true } } },
      }],
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pending = turn();
    await asked;
    await vi.advanceTimersByTimeAsync(50);
    expect((await pending).at(-1)).toMatchObject({ type: 'error', code: 'SYS_TIMEOUT' });
    expect(model.seen).toHaveLength(0);
  });

  it('takes a value that is no abort signal for none', async () => {
    const { turn } = await startRuntime([reply.text('Ready.')], { orchestratorConfig });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const abortSignal = {} as AbortSignal;
    expect((await turn({ abortSignal })).at(-1)).toMatchObject({ type: 'final_response', finalResponseText: 'Ready.' });
  });
});
