import { describe, expect, it } from 'vitest';
import type { AgentOSConfig } from '../AgentOS.js';
import type { AgentOSResponse } from '../types/AgentOSResponse.js';
import { startRuntime } from './helpers/runtimeLimits.js';
import { reply } from './helpers/stubProviders.js';

function start(maxToolCallIterations: number, rounds: number, config: Partial<AgentOSConfig> = {}) {
  const calls = Array.from({ length: rounds }, (_, index) =>
    reply.tools([{ id: `check-${index}`, name: 'check', args: {} }]));
  return startRuntime([...calls, reply.text('Done.')], {
    orchestratorConfig: { maxToolCallIterations },
    tools: { check: { description: 'Check once.', execute: async () => 'Checked.' } },
    ...config,
  });
}

describe('model steps on the full runtime', () => {
  it('completes after two tool rounds and says why there is no reply', async () => {
    const { model, turn } = await start(2, 5);
    const chunks = await turn();
    expect(model.seen).toHaveLength(2);
    expect(chunks.filter(c => c.type === 'error')).toHaveLength(0);
    expect(chunks).toContainEqual(expect.objectContaining({
      type: 'final_response', finalResponseText: null, finishReason: 'tool-calls',
    }));
    expect(chunks.find(c => c.type === 'metadata_update' && c.updates.executionLifecycle?.phase === 'completed'))
      .toMatchObject({ updates: { executionLifecycle: { details: { toolIterations: 2 } } } });
  });

  it('can answer on step eight after seven tool rounds', async () => {
    const { model, turn } = await start(8, 7);
    const chunks = await turn();
    expect(model.seen).toHaveLength(8);
    expect(chunks.find(c => c.type === 'final_response')).toMatchObject({
      finalResponseText: 'Done.', finishReason: 'stop',
    });
  });

  it('takes the manager limit where the orchestrator one is no number of steps', async () => {
    const { model, turn } = await start(0, 5, { gmiManagerConfig: { maxToolLoopIterations: 2 } as AgentOSConfig['gmiManagerConfig'] });
    await turn();
    expect(model.seen).toHaveLength(2);
  });

  it('lets the request lower the limit but never raise it', async () => {
    const { model, turn } = await start(3, 8);
    const limitOf = (chunks: AgentOSResponse[]): unknown => {
      const executing = chunks.find(c => c.type === 'metadata_update' && c.updates.executionLifecycle?.phase === 'executing');
      return executing?.type === 'metadata_update' ? executing.updates.executionLifecycle.details : undefined;
    };
    expect(limitOf(await turn({ maxToolCallIterations: 1 }))).toEqual({ maxToolCallIterations: 1 });
    expect(model.seen).toHaveLength(1);
    expect(limitOf(await turn({ maxToolCallIterations: 50 }))).toEqual({ maxToolCallIterations: 3 });
    expect(model.seen).toHaveLength(4);
  });
});
