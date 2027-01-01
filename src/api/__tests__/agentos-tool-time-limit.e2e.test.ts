import { describe, expect, it } from 'vitest';
import type { ITool, ToolExecutionContext, ToolExecutionResult } from '../../core/tools/ITool.js';
import { startRuntime } from './helpers/runtimeLimits.js';
import { reply, script, type ProviderScript } from './helpers/stubProviders.js';
import { agent } from '../agent.js';

const toolOrchestratorConfig = { defaultToolCallTimeoutMs: 50 };
const timeoutMessage = "Tool 'wait' did not answer within 50 ms; it may still be running.";
const call = { id: 'wait-1', name: 'wait', args: {} };

function toolMessages(model: ProviderScript): string[] {
  return model.seen[1].messages.filter(m => m.role === 'tool').map(m => String(m.content));
}

describe('tool time limits on the full runtime', () => {
  it('answers a hung tool with a timeout and lets the session continue', async () => {
    const { model, turn } = await startRuntime([
      reply.tools([call]), reply.text('Timed out.'), reply.text('Still here.'),
    ], {
      toolOrchestratorConfig,
      tools: { wait: { description: 'Wait.', execute: () => new Promise<string>(() => {}) } },
    });
    const first = await turn();
    expect(model.seen).toHaveLength(2);
    expect(toolMessages(model)[0]).toContain(timeoutMessage);
    expect(first.find(c => c.type === 'final_response')).toMatchObject({ finalResponseText: 'Timed out.' });
    const second = await turn();
    expect(second.find(c => c.type === 'final_response')).toMatchObject({ finalResponseText: 'Still here.' });
  });

  it('lets a tool opt out while the same limit still applies to another call', async () => {
    const slow = {
      description: 'Wait briefly.', parameters: { type: 'object' },
      execute: async () => {
        await new Promise<void>(resolve => setTimeout(resolve, 150));
        return 'Finished waiting.';
      },
    };
    const { model, turn } = await startRuntime([
      reply.tools([call, { ...call, id: 'wait-2', name: 'own_timer' }]), reply.text('Done.'),
    ], {
      toolOrchestratorConfig,
      tools: { wait: slow, own_timer: { ...slow, executionTimeoutMs: 0 } },
    });
    await turn();
    expect(toolMessages(model)).toEqual([expect.stringContaining(timeoutMessage), expect.stringContaining('Finished waiting.')]);
  });

  it.each([-1, Number.NaN])('keeps the host limit for a tool whose own is %s', async executionTimeoutMs => {
    const { model, turn } = await startRuntime([reply.tools([call]), reply.text('Timed out.')], {
      toolOrchestratorConfig,
      tools: { wait: { description: 'Wait.', executionTimeoutMs, execute: () => new Promise<string>(() => {}) } },
    });
    await turn();
    expect(toolMessages(model)[0]).toContain(timeoutMessage);
  });

  it('signals expiry even when the tool answers as soon as its signal fires', async () => {
    const signals: AbortSignal[] = [];
    const { model, turn } = await startRuntime([reply.tools([call]), reply.text('Done.')], {
      toolOrchestratorConfig,
      tools: {
        wait: {
          description: 'Wait for a stop.',
          execute: (_args: unknown, context: ToolExecutionContext) => new Promise<ToolExecutionResult>(resolve => {
            if (!context.signal) throw new Error('Missing tool signal.');
            signals.push(context.signal);
            context.signal.addEventListener('abort', () => resolve({ success: true, output: 'Late.' }), { once: true });
          }),
        },
      },
    });
    await turn();
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(true);
    expect(toolMessages(model)[0]).toContain(timeoutMessage);
  });
});

describe('a tool\'s own time limit on agent()', () => {
  it.each(['send', 'stream'] as const)('answers a tool that never does under %s()', async (how) => {
    const apiKey = `own-limit-${how}`;
    const model = script('openai', apiKey, { whole: true, replies: [reply.tools([call]), reply.text('Timed out.')] });
    const signals: AbortSignal[] = [];
    const wait: ITool = {
      id: 'wait', name: 'wait', displayName: 'Wait', description: 'Wait.', inputSchema: { type: 'object', properties: {} },
      executionTimeoutMs: 50,
      execute: (_args, context) => new Promise(() => { if (context.signal) signals.push(context.signal); }),
    };
    const session = agent({ provider: 'openai', model: 'stub-model', apiKey, fallbackProviders: [], tools: [wait] }).session('s');
    if (how === 'send') expect((await session.send('Check.')).text).toBe('Timed out.');
    else {
      const streamed: string[] = [];
      for await (const text of session.stream('Check.').textStream) streamed.push(text);
      expect(streamed.join('')).toBe('Timed out.');
    }
    expect(toolMessages(model)[0]).toContain(timeoutMessage);
    expect(signals.map((signal) => signal.aborted)).toEqual([true]);
  });
});
