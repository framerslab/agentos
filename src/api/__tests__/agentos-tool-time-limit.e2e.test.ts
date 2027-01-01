import { describe, expect, it } from 'vitest';
import type { ToolExecutionContext, ToolExecutionResult } from '../../core/tools/ITool.js';
import { startRuntime } from './helpers/runtimeLimits.js';
import { reply, type ProviderScript } from './helpers/stubProviders.js';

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
