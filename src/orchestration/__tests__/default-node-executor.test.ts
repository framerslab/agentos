/**
 * @file default-node-executor.test.ts
 * The default node executor's fail-closed rules for guards and tools, and the
 * text a gmi node receives. Each case is a failing input the executor must
 * answer one way: a guard that throws, holds, judges replies only or has no
 * evaluate method; a tool that throws; a host dep set to undefined.
 */
import { describe, expect, it, vi } from 'vitest';
import type { GraphNode, GraphState } from '../ir/types';
import {
  createDefaultNodeExecutor,
  defaultNodeExecutorDeps,
  renderGraphPrompt,
  type GraphGuardrailResult,
} from '../runtime/DefaultNodeExecutor';
import { NodeExecutor } from '../runtime/NodeExecutor';
import { GuardrailAction, type IGuardrailService } from '../../safety/guardrails/IGuardrailService';
import type { ITool } from '../../core/tools/ITool';

const guardNode = (ids: string[]): GraphNode => ({
  id: 'check',
  type: 'guardrail',
  executorConfig: { type: 'guardrail', guardrailIds: ids, onViolation: 'block' },
  executionMode: 'single_turn',
  effectClass: 'pure',
  checkpoint: 'none',
});

const toolNodeOf = (toolName: string): GraphNode => ({
  id: 'run',
  type: 'tool',
  executorConfig: { type: 'tool', toolName },
  executionMode: 'single_turn',
  effectClass: 'external',
  checkpoint: 'none',
});

const gmiNodeOf = (): GraphNode => ({
  id: 'think',
  type: 'gmi',
  executorConfig: { type: 'gmi', instructions: 'Think.' },
  executionMode: 'react_bounded',
  effectClass: 'read',
  checkpoint: 'none',
});

const state: Partial<GraphState> = { input: { topic: 'billing' }, scratch: {}, artifacts: { draft: 'All systems normal.' } };

async function judgeWith(guard: IGuardrailService, ids = ['g']) {
  const executor = createDefaultNodeExecutor({ guardrails: [{ ...guard, id: 'g' }] });
  const result = await executor.execute(guardNode(ids), state);
  const output = result.output as { passed: boolean; results: GraphGuardrailResult[] };
  return { result, output };
}

describe('default executor: guardrail nodes fail closed', () => {
  it('a guard that throws fails the check', async () => {
    const { result, output } = await judgeWith({ evaluateInput: async () => { throw new Error('vendor down'); } });
    expect(result.success).toBe(false);
    expect(output.results[0]).toMatchObject({ guardrailId: 'g', action: GuardrailAction.BLOCK, reasonCode: 'GUARDRAIL_THREW' });
  });

  it('a hold fails the check', async () => {
    const { result, output } = await judgeWith({
      evaluateInput: async () => ({ action: GuardrailAction.FLAG, hold: { reviewCode: 'REVIEW' } as never }),
    });
    expect(result.success).toBe(false);
    expect(output.results[0]).toMatchObject({ held: true });
  });

  it('a guard with neither evaluate method fails the check', async () => {
    const { result, output } = await judgeWith({});
    expect(result.success).toBe(false);
    expect(output.results[0].reasonCode).toBe('GUARDRAIL_NOT_EVALUABLE');
  });

  it('a guard that judges replies only is called with the text as a final reply', async () => {
    const evaluateOutput = vi.fn(async () => ({ action: GuardrailAction.BLOCK, reasonCode: 'NO' }));
    const { result } = await judgeWith({ evaluateOutput });
    expect(result.success).toBe(false);
    const payload = evaluateOutput.mock.calls[0] as unknown as [{ chunk: { finalResponseText: string; isFinal: boolean } }];
    expect(payload[0].chunk.isFinal).toBe(true);
    expect(payload[0].chunk.finalResponseText).toContain('All systems normal.');
  });

  it("a guard whose stages name output only is judged on its evaluateOutput, not its evaluateInput", async () => {
    const evaluateInput = vi.fn(async () => ({ action: GuardrailAction.BLOCK }));
    const evaluateOutput = vi.fn(async () => ({ action: GuardrailAction.ALLOW }));
    const { result } = await judgeWith({ stages: ['output'], evaluateInput, evaluateOutput });
    expect(result.success).toBe(true);
    expect(evaluateInput).not.toHaveBeenCalled();
    expect(evaluateOutput).toHaveBeenCalledTimes(1);
  });

  it('flag, allow and empty verdicts pass, and the results keep each verdict in node order', async () => {
    const executor = createDefaultNodeExecutor({
      guardrails: {
        a: { evaluateInput: async () => ({ action: GuardrailAction.ALLOW }) },
        b: { evaluateInput: async () => ({ action: GuardrailAction.FLAG, reasonCode: 'TONE', reason: 'curt' }) },
        c: { evaluateInput: async () => null },
      },
    });
    const result = await executor.execute(guardNode(['b', 'a', 'c']), state);
    const output = result.output as { passed: boolean; results: GraphGuardrailResult[] };
    expect(result.success).toBe(true);
    expect(output.results.map((r) => [r.guardrailId, r.action])).toEqual([
      ['b', GuardrailAction.FLAG],
      ['a', GuardrailAction.ALLOW],
      ['c', GuardrailAction.ALLOW],
    ]);
    expect(output.results[0]).toMatchObject({ reasonCode: 'TONE', reason: 'curt' });
  });

  it('an answer with no known action fails the check', async () => {
    // An action that is not a string fails even when its text names a known action.
    for (const answer of [{ action: 'approve' }, {}, 'allow', { action: [GuardrailAction.BLOCK] }, { action: { toString: () => GuardrailAction.ALLOW } }]) {
      const { result, output } = await judgeWith({ evaluateInput: async () => answer as never });
      expect(result.success).toBe(false);
      expect(output.results[0]).toMatchObject({ action: GuardrailAction.BLOCK, reasonCode: 'GUARDRAIL_MALFORMED_RESULT' });
    }
  });

  it('a guard whose stages name input only, with only an evaluateOutput method, fails the check unjudged', async () => {
    const evaluateOutput = vi.fn(async () => ({ action: GuardrailAction.ALLOW }));
    const { result, output } = await judgeWith({ stages: ['input'], evaluateOutput });
    expect(result.success).toBe(false);
    expect(output.results[0].reasonCode).toBe('GUARDRAIL_NOT_EVALUABLE');
    expect(evaluateOutput).not.toHaveBeenCalled();
  });

  it('a sanitize verdict fails the check: the rewritten text has no single place in the graph state', async () => {
    const { result, output } = await judgeWith({
      evaluateInput: async () => ({ action: GuardrailAction.SANITIZE, modifiedText: '[redacted]', reasonCode: 'PII' }),
    });
    expect(result.success).toBe(false);
    expect(output.results[0]).toMatchObject({ action: GuardrailAction.SANITIZE, reasonCode: 'PII' });
  });

  it('a guard judges the whole text: a secret after a result longer than the prompt cap still blocks', async () => {
    const executor = createDefaultNodeExecutor({ guardrails: { g: { evaluateInput: async ({ input }) => (
      input.textInput?.includes('SECRET-123') ? { action: GuardrailAction.BLOCK } : { action: GuardrailAction.ALLOW }
    ) } } });
    const result = await executor.execute(guardNode(['g']), {
      input: {},
      artifacts: { notes: 'x'.repeat(20_000), draft: 'The key is SECRET-123.' },
    });
    expect(result.success).toBe(false);
  });

  it("the human node's approval check runs the registered guards it names and skips the rest", async () => {
    const humanNode: GraphNode = {
      id: 'approve',
      type: 'human',
      executorConfig: { type: 'human', prompt: 'Ship it?', autoAccept: true },
      executionMode: 'single_turn',
      effectClass: 'pure',
      checkpoint: 'none',
    };
    const unrelated = createDefaultNodeExecutor({ guardrails: { 'no-secrets': { evaluateInput: async () => ({ action: GuardrailAction.BLOCK }) } } });
    expect((await unrelated.execute(humanNode, state)).output).toMatchObject({ approved: true, decidedBy: 'auto-accept' });

    const pii = createDefaultNodeExecutor({ guardrails: { 'pii-redaction': { evaluateInput: async () => ({ action: GuardrailAction.BLOCK, reason: 'holds an email' }) } } });
    expect((await pii.execute(humanNode, state)).output).toMatchObject({ approved: false, decidedBy: 'guardrail-override' });
  });

  it('a guard in the array without an id is never matched', async () => {
    const evaluateInput = vi.fn(async () => ({ action: GuardrailAction.ALLOW }));
    const executor = createDefaultNodeExecutor({ guardrails: [{ evaluateInput }] });
    const result = await executor.execute(guardNode(['']), state);
    expect(result.success).toBe(false);
    expect(evaluateInput).not.toHaveBeenCalled();
  });
});

describe('default executor: tool nodes', () => {
  it('arguments the tool schema rejects fail the node, and the tool does not run', async () => {
    const execute = vi.fn(async () => ({ success: true, output: 'charged' }));
    const charge: ITool = {
      id: 'charge-v1',
      name: 'charge',
      displayName: 'Charge',
      description: 'Charges an amount.',
      inputSchema: { type: 'object', properties: { amount: { type: 'number' } }, required: ['amount'] },
      execute,
    };
    const executor = createDefaultNodeExecutor({ tools: { charge } });
    const result = await executor.execute(toolNodeOf('charge'), state);
    expect(result.success).toBe(false);
    expect(execute).not.toHaveBeenCalled();
  });

  it('a tool that throws fails the node with an error naming the tool', async () => {
    const explode: ITool = {
      id: 'explode-v1',
      name: 'explode',
      displayName: 'Explode',
      description: 'Throws.',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => { throw new Error('kaboom'); },
    };
    const executor = createDefaultNodeExecutor({ tools: { explode } });
    const result = await executor.execute(toolNodeOf('explode'), state);
    expect(result.success).toBe(false);
    expect(result.error).toContain('explode');
  });

  it('a tool that reports a failure fails the node with its error', async () => {
    const executor = createDefaultNodeExecutor({
      tools: { refuse: { description: 'Refuses.', execute: async () => ({ success: false, error: 'not allowed' }) } },
    });
    const result = await executor.execute(toolNodeOf('refuse'), state);
    expect(result).toMatchObject({ success: false, error: 'not allowed' });
  });
});

describe('default executor: host deps', () => {
  it('a host dep set to undefined keeps the default for its node type', async () => {
    const deps = defaultNodeExecutorDeps({}, { toolOrchestrator: undefined, guardrailEngine: undefined });
    expect(deps.toolOrchestrator).toBeDefined();
    expect(deps.gmiExecutor).toBeDefined();
  });

  it('a host providerCall alone turns the default gmi executor off', () => {
    const deps = defaultNodeExecutorDeps({}, { providerCall: (async function* () { return { responseText: '', toolCalls: [], finishReason: 'stop' }; }) as never });
    expect(deps.gmiExecutor).toBeUndefined();
  });

  it('host loopController and providerCall leave no default gmi executor', () => {
    const deps = defaultNodeExecutorDeps({}, { loopController: {} as never, providerCall: (async function* () { return { responseText: '', toolCalls: [], finishReason: 'stop' }; }) as never });
    expect(deps.gmiExecutor).toBeUndefined();
  });

  it('a gmi executor that throws fails the node rather than the run', async () => {
    const executor = new NodeExecutor({ gmiExecutor: async () => { throw new Error('provider exploded'); } });
    const result = await executor.execute(gmiNodeOf(), state);
    expect(result.success).toBe(false);
    expect(result.error).toContain('provider exploded');
  });
});

describe('renderGraphPrompt', () => {
  it('sends a string input as it is, and leaves out runtime keys', () => {
    const text = renderGraphPrompt({ input: 'Summarise the incident.', scratch: { _personaTraits: { openness: 0.9 }, note: 'paged' }, artifacts: {} });
    expect(text.startsWith('Summarise the incident.')).toBe(true);
    expect(text).toContain('"note": "paged"');
    expect(text).not.toContain('_personaTraits');
    expect(text).not.toContain('Results so far');
  });

  it('cuts a long section and marks the cut', () => {
    const text = renderGraphPrompt({ input: { body: 'x'.repeat(20_000) } });
    expect(text).toContain('[truncated]');
    expect(text.length).toBeLessThan(16_100);
  });

  it('cuts a long string input too', () => {
    const text = renderGraphPrompt({ input: 'y'.repeat(20_000) });
    expect(text).toContain('[truncated]');
    expect(text.length).toBeLessThan(16_100);
  });

  it('answers an empty state with a fixed opening', () => {
    expect(renderGraphPrompt({})).toBe('Begin.');
  });
});
