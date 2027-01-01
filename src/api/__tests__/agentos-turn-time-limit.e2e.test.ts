import { afterEach, describe, expect, it, vi } from 'vitest';
import { startRuntime } from './helpers/runtimeLimits.js';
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

  it('lets the host stop a provider request before the turn timer expires', async () => {
    const { model, turn } = await startRuntime([heldReply()], { orchestratorConfig });
    const caller = new AbortController();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const started = new Promise<void>(resolve => { model.onModelCall = resolve; });
    const pending = turn({ abortSignal: caller.signal });
    await started;
    caller.abort();
    const chunks = await pending;
    expect(chunks.filter(c => c.type === 'error')).toHaveLength(1);
    expect(chunks.at(-1)).toMatchObject({ type: 'error', code: 'LLM_PROVIDER_ERROR' });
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
    expect(chunks.at(-1)).toMatchObject({ type: 'error', code: 'SYS_TIMEOUT' });
    expect(model.seen).toHaveLength(1);
  });
});
