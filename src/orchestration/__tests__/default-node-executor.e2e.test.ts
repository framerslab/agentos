/**
 * @file default-node-executor.e2e.test.ts
 * Workflows, graphs and missions run on one graph runtime, whose nodes call
 * GMIs, tools and guardrails. These tests follow that line with what it names
 * and nothing else: a graph compiled without a host executor, a provider key in
 * the environment, tools and guards passed by name. They run over the real
 * builders, GraphRuntime, NodeExecutor, generateText, provider manager and tool
 * loop. Only the provider classes are stubbed (helpers/stubProviders.ts),
 * and a stub answers only the key it was scripted for.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../core/llm/providers/implementations/OpenAIProvider', async () => ({
  OpenAIProvider: (await import('../../api/__tests__/helpers/stubProviders')).stubProviderClass('openai'),
}));
vi.mock('../../core/llm/providers/implementations/AnthropicProvider', async () => ({
  AnthropicProvider: (await import('../../api/__tests__/helpers/stubProviders')).stubProviderClass('anthropic'),
}));
vi.mock('../../core/llm/providers/implementations/OllamaProvider', async () => ({
  OllamaProvider: (await import('../../api/__tests__/helpers/stubProviders')).stubProviderClass('ollama'),
}));
import { z } from 'zod';
import { reply, script, systemTextOf } from '../../api/__tests__/helpers/stubProviders';
import type { ChatMessage } from '../../core/llm/providers/IProvider';
import type { ITool, ToolExecutionContext } from '../../core/tools/ITool';
import { globalLLMProviderHealth } from '../../core/safety/LLMProviderHealthRegistry';
import { SpendBudget } from '../../api/runtime/spendBudget';
import { clearProviderPriority, setProviderPriority } from '../../api/runtime/provider-priority';
import { clearDefaultProvider, setDefaultProvider } from '../../api/runtime/global-default';
import {
  GuardrailAction,
  type GuardrailEvaluationResult,
  type GuardrailInputPayload,
  type IGuardrailService,
} from '../../safety/guardrails/IGuardrailService';
import { workflow } from '../builders/WorkflowBuilder';
import { AgentGraph } from '../builders/AgentGraph';
import { gmiNode, guardrailNode, humanNode, judgeNode, subgraphNode, toolNode } from '../builders/nodes';
import { START, END } from '../ir/index';
import { GraphRuntime } from '../runtime/GraphRuntime';
import { InMemoryCheckpointStore } from '../checkpoint/InMemoryCheckpointStore';
import type { GraphEvent } from '../events/GraphEvent';

let n = 0;
/** Each test starts the provider with its own key: the provider manager is cached per key. */
const providerKey = () => `k-graph-default-executor-${++n}`;

/** The environment of a quick start: one provider key, and OpenAI the provider detection reaches. */
function oneProviderKey(): string {
  const key = providerKey();
  vi.stubEnv('OPENAI_API_KEY', key);
  setProviderPriority(['openai']);
  return key;
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
      .join('\n');
  }
  return content == null ? '' : JSON.stringify(content);
}

function textOf(messages: readonly ChatMessage[], role: ChatMessage['role']): string {
  return messages
    .filter((m) => m.role === role)
    .map((m) => contentText(m.content))
    .join('\n');
}

const statusTool = (execute: (args: Record<string, unknown>) => Promise<unknown>) => ({
  get_status: {
    description: 'Reports whether the service is healthy.',
    parameters: { type: 'object', properties: {} },
    execute,
  },
});

/** A guard that blocks any text holding the word SECRET, and the mock it judges with. */
function secretGuard() {
  const evaluateInput = vi.fn(async ({ input }: GuardrailInputPayload): Promise<GuardrailEvaluationResult> =>
    input.textInput?.includes('SECRET')
      ? { action: GuardrailAction.BLOCK, reasonCode: 'SECRET_FOUND', reason: 'The text holds a secret.' }
      : { action: GuardrailAction.ALLOW },
  );
  const guard: IGuardrailService = { id: 'no-secrets', evaluateInput };
  return { guard, evaluateInput };
}

/**
 * A native tool whose metadata getters read private class fields, as a class-based
 * tool may: reading them through any receiver but the instance throws. It records
 * the session each call ran in.
 */
class PrivateStateStatusTool implements ITool {
  readonly #name = 'get_status';
  readonly #schema: ITool['inputSchema'] = { type: 'object', properties: {} };
  readonly sessions: unknown[] = [];
  get id(): string { return `${this.#name}-v1`; }
  get name(): string { return this.#name; }
  get displayName(): string { return 'Get status'; }
  get description(): string { return 'Reports whether the service is healthy.'; }
  get inputSchema(): ITool['inputSchema'] { return this.#schema; }
  async execute(_args: Record<string, unknown>, context: ToolExecutionContext) {
    this.sessions.push(context.sessionData?.sessionId);
    return { success: true, output: { healthy: true } };
  }
}

const singleGmiGraph = () =>
  new AgentGraph({ input: z.object({ service: z.string() }), scratch: z.object({}), artifacts: z.object({ draft: z.string().optional() }) })
    .addNode('draft', gmiNode({ instructions: 'Check the service, then write one status line.' }))
    .addEdge(START, 'draft')
    .addEdge('draft', END);

const scoringGraph = (model: string) =>
  new AgentGraph({ input: z.object({ draft: z.string() }), scratch: z.object({}), artifacts: z.object({}) })
    .addNode('score', judgeNode({
      rubric: 'Rate the draft.',
      schema: z.object({ factualAccuracy: z.number(), readingEase: z.number() }),
      model,
    }))
    .addEdge(START, 'score')
    .addEdge('score', END);

const statusGraph = () =>
  new AgentGraph({
    input: z.object({ service: z.string() }),
    scratch: z.object({}),
    artifacts: z.object({ draft: z.string().optional() }),
  })
    .addNode('draft', gmiNode({ instructions: 'Write one status line for the service.' }))
    .addNode('check', guardrailNode(['no-secrets'], { onViolation: 'block' }))
    .addEdge(START, 'draft')
    .addEdge('draft', 'check')
    .addEdge('check', END);

const draftThenReview = () =>
  new AgentGraph({ input: z.object({ topic: z.string() }), scratch: z.object({}), artifacts: z.object({}) })
    .addNode('draft', gmiNode({ instructions: 'Draft a 2-paragraph post on the topic.' }))
    .addNode('review', humanNode({
      prompt: 'Approve the draft (yes/no).',
      judge: {
        model: 'gpt-6-luna',
        criteria: 'Approve unless the draft contains unverified claims, PII, or marketing fluff.',
        confidenceThreshold: 0.8,
      },
    }))
    .addEdge(START, 'draft')
    .addEdge('draft', 'review')
    .addEdge('review', END)
    .compile();

async function collect(events: AsyncIterable<GraphEvent>): Promise<GraphEvent[]> {
  const out: GraphEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

beforeEach(() => globalLLMProviderHealth.reset());
afterEach(() => {
  vi.unstubAllEnvs();
  clearProviderPriority();
  clearDefaultProvider();
});

describe('a graph compiled without a host executor runs its GMI, tool and guardrail nodes', () => {
  it('adds the three model answers across sequential and parallel steps and leaves tool usage out', async () => {
    const first = { promptTokens: 10, completionTokens: 2, totalTokens: 12, costUSD: 0.01 };
    const second = { promptTokens: 20, completionTokens: 3, totalTokens: 23, costUSD: 0.02 };
    const third = { promptTokens: 30, completionTokens: 4, totalTokens: 34, costUSD: 0.03 };
    script('openai', oneProviderKey(), { whole: true, replies: [
      reply.text('Draft', 'stub-model', first),
      reply.text('Review', 'stub-model', second),
      reply.text('Summary', 'stub-model', third),
    ] });
    const flow = workflow('status')
      .input(z.object({})).returns(z.record(z.string(), z.unknown()))
      .step('draft', { gmi: { instructions: 'Draft.' } })
      .then('review', { gmi: { instructions: 'Review.' } })
      .parallel([
        { gmi: { instructions: 'Summarize.' } },
        { tool: 'get_status' },
      ], { strategy: 'all', merge: {} })
      .compile({ tools: statusTool(async () => ({ healthy: true })) });

    const events = await collect(flow.stream({}));
    const ends = events.filter(e => e.type === 'node_end');
    expect(ends).toHaveLength(4);
    expect(ends.find(e => e.output === 'Draft')).toMatchObject({ telemetry: first });
    expect(ends.find(e => e.output === 'Review')).toMatchObject({ telemetry: second });
    expect(ends.find(e => e.output === 'Summary')).toMatchObject({ telemetry: third });
    expect(ends.find(e => typeof e.output === 'object')?.telemetry).toBeUndefined();
    expect(events.at(-1)).toMatchObject({ type: 'run_end', usage: {
      promptTokens: 60, completionTokens: 9, totalTokens: 69, costUSD: 0.06,
    } });
  });

  it('adds what a child graph used to its parent, a failed child included', async () => {
    const usage = { promptTokens: 10, completionTokens: 2, totalTokens: 12, costUSD: 0.01 };
    const failed = Object.assign(new Error('Request rejected'), { status: 400, details: { usage } });
    script('openai', oneProviderKey(), { whole: true, replies: [reply.text('Draft', 'stub-model', usage), failed] });
    const child = singleGmiGraph().compile().toIR();
    const parent = new AgentGraph({ input: z.object({}), scratch: z.object({}), artifacts: z.object({}) })
      .addNode('child', subgraphNode(child)).addEdge(START, 'child').addEdge('child', END)
      .compile({ deps: {
        subgraphResolver: () => child,
        createSubgraphRuntime: () => new GraphRuntime({ checkpointStore: new InMemoryCheckpointStore() }),
      } });
    for (let run = 0; run < 2; run++) {
      const events = await collect(parent.stream({}));
      expect(events.at(-1)).toMatchObject({ type: 'run_end', usage });
    }
  });

  it('counts a billed failure once and reports only the remaining work on resume', async () => {
    const failed = Object.assign(new Error('Request rejected'), { status: 400, details: {
      usage: { promptTokens: 8, completionTokens: 1, totalTokens: 9, costUSD: 0.02 },
    } });
    const provider = script('openai', oneProviderKey(), { whole: true, replies: [
      reply.text('Draft'), failed, reply.text('Done'),
    ] });
    const checkpointStore = new InMemoryCheckpointStore();
    const flow = workflow('resume')
      .input(z.object({})).returns(z.record(z.string(), z.unknown()))
      .step('draft', { gmi: { instructions: 'Draft.' } })
      .then('edit', { gmi: { instructions: 'Edit.' } })
      .compile({ checkpointStore });
    const events = await collect(flow.stream({}));
    expect(events.find(e => e.type === 'error')).toMatchObject({ nodeId: 'edit' });
    expect(events.at(-1)).toMatchObject({ type: 'run_end', usage: {
      promptTokens: 20, completionTokens: 4, totalTokens: 24, costUSD: 0.02,
    } });
    const start = events.find(e => e.type === 'run_start');
    if (!start) throw new Error('Missing run id');
    const runtime = new GraphRuntime({ checkpointStore });
    const resumed = await collect(runtime.streamResume(flow.toIR(), start.runId));
    expect(resumed.at(-1)).toMatchObject({ type: 'run_end', finalOutput: { draft: 'Draft', edit: 'Done' },
      usage: { promptTokens: 12, completionTokens: 3, totalTokens: 15 } });
    expect(provider.seen).toHaveLength(3);
  });

  it('reports the paid tool round when the budget refuses the next round', async () => {
    const usage = { promptTokens: 1000, completionTokens: 1000, totalTokens: 2000, costUSD: 0.01 };
    const provider = script('openai', oneProviderKey(), { whole: true, replies: [
      [...reply.tools([{ id: 'one', name: 'get_status', args: {} }]), { usage }],
    ] });
    const graph = singleGmiGraph().compile({
      model: 'gpt-4.1', tools: statusTool(async () => 'healthy'), budget: { maxCostUSD: 0.04 },
    });
    const events = await collect(graph.stream({ service: 'billing' }));
    expect(provider.seen).toHaveLength(1);
    expect(events.find(e => e.type === 'error')).toMatchObject({
      nodeId: 'draft', error: { message: expect.stringContaining('Cost cap') },
    });
    expect(events.at(-1)).toMatchObject({ type: 'run_end', usage });
  });

  it('holds a pending request across two runs of a compiled graph', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const provider = script('openai', oneProviderKey(), { whole: true, replies: [
      reply.hold([], gate, reply.text('First')), reply.text('Second'),
    ] });
    const graph = singleGmiGraph().compile({ model: 'gpt-4.1', budget: { maxCostUSD: 0.04 } });
    const runs = ['one', 'two'].map(service => collect(graph.stream({ service })));
    try {
      const first = await Promise.race(runs);
      expect(first.find(e => e.type === 'error')).toMatchObject({ nodeId: 'draft' });
    } finally {
      release();
      await Promise.all(runs);
    }
    expect(provider.seen).toHaveLength(1);
  });

  it.each([true, false])('counts a judge even when its decision is inconclusive (confident %s)', async confident => {
    const usage = { promptTokens: 1000, completionTokens: 1000, totalTokens: 2000, costUSD: 0.01 };
    const provider = script('openai', oneProviderKey(), { whole: true, replies: [
      reply.text(JSON.stringify({ approved: true, confidence: confident ? 1 : 0 }), 'gpt-4.1', usage),
    ] });
    const budget = new SpendBudget({ maxCostUSD: 0.04 });
    const graph = new AgentGraph({ input: z.object({}), scratch: z.object({}), artifacts: z.object({}) })
      .addNode('review', humanNode({ prompt: 'Accept?', judge: { model: 'gpt-4.1' } }))
      .addEdge(START, 'review').addEdge('review', END)
      .compile({ budget });
    const events = await collect(graph.stream({}));
    expect(events.find(e => e.type === 'node_end')).toMatchObject({ nodeId: 'review', telemetry: usage });
    expect(events.at(-1)).toMatchObject({ type: 'run_end', usage });
    expect(events.some(e => e.type === 'interrupt')).toBe(!confident);
    expect(budget.tokensUsed()).toBe(2000);
    const again = await collect(graph.stream({}));
    expect(again).toContainEqual({ type: 'interrupt', nodeId: 'review', reason: 'human_approval' });
    expect(again.at(-1)).not.toHaveProperty('usage');
    expect(provider.seen).toHaveLength(1);
  });

  it('refuses the second step and the next run on one compiled budget', async () => {
    const usage = { promptTokens: 1000, completionTokens: 1000, totalTokens: 2000, costUSD: 0.01 };
    const provider = script('openai', oneProviderKey(), { whole: true, replies: [
      reply.text('Draft', 'gpt-4.1', usage), reply.text('Edited'),
    ] });
    const flow = workflow('spend')
      .input(z.object({})).returns(z.record(z.string(), z.unknown()))
      .step('draft', { gmi: { instructions: 'Draft.', maxTokens: 1000 } })
      .then('edit', { gmi: { instructions: 'Edit.', maxTokens: 1000 } })
      .compile({ model: 'gpt-4.1', budget: { maxCostUSD: 0.015 } });
    const events = await collect(flow.stream({}));
    expect(events.find(e => e.type === 'error')).toMatchObject({
      nodeId: 'edit', error: { message: expect.stringContaining('Cost cap') },
    });
    expect(events.at(-1)).toMatchObject({ type: 'run_end', usage });
    const again = await collect(flow.stream({}));
    expect(again.find(e => e.type === 'error')).toMatchObject({ nodeId: 'draft' });
    expect(again.at(-1)).not.toHaveProperty('usage');
    expect(provider.seen).toHaveLength(1);
  });

  it('workflow(): a tool step runs the tool passed in `tools`, and a gmi step calls the model with the results so far', async () => {
    const openai = script('openai', oneProviderKey(), { whole: true, replies: [reply.text('Ada has a pro account.')] });
    const lookupUser = vi.fn(async () => ({ plan: 'pro' }));

    const onboarding = workflow('onboarding')
      .input(z.object({ name: z.string() }))
      .returns(z.record(z.string(), z.unknown()))
      .step('lookup', { tool: 'lookup_user' })
      .then('summarize', { gmi: { instructions: 'Summarize the account in one sentence.' } })
      .compile({
        tools: {
          lookup_user: {
            description: 'Looks a user up.',
            parameters: { type: 'object', properties: {} },
            execute: lookupUser,
          },
        },
      });

    const result = (await onboarding.invoke({ name: 'Ada' })) as Record<string, unknown>;

    expect(lookupUser).toHaveBeenCalledTimes(1);
    expect(result.lookup).toEqual({ plan: 'pro' });
    expect(result.summarize).toBe('Ada has a pro account.');
    expect(openai.seen).toHaveLength(1);
    expect(systemTextOf(openai.seen[0].messages)).toContain('Summarize the account in one sentence.');
    const userText = textOf(openai.seen[0].messages, 'user');
    expect(userText).toContain('"name": "Ada"');
    expect(userText).toContain('"plan": "pro"');
  });

  it('AgentGraph: a gmi node calls a tool from `tools` in its tool loop, and a guardrail node passes text its guard allows', async () => {
    const openai = script('openai', oneProviderKey(), {
      whole: true,
      replies: [reply.tools([{ id: 'call_1', name: 'get_status', args: {} }]), reply.text('All systems normal.')],
    });
    const getStatus = vi.fn(async () => ({ healthy: true }));
    const { guard, evaluateInput } = secretGuard();

    const graph = statusGraph().compile({ tools: statusTool(getStatus), guardrails: [guard] });
    const events = await collect(graph.stream({ service: 'billing' }));

    expect(getStatus).toHaveBeenCalledTimes(1);
    expect(openai.seen).toHaveLength(2);
    expect(textOf(openai.seen[1].messages, 'tool')).toContain('healthy');
    const draftEnd = events.find((e) => e.type === 'node_end' && e.nodeId === 'draft');
    expect(draftEnd).toMatchObject({ output: 'All systems normal.', telemetry: { toolCalls: 1, toolErrors: 0 } });
    expect(evaluateInput).toHaveBeenCalledTimes(1);
    expect(evaluateInput.mock.calls[0][0].input.textInput).toContain('All systems normal.');
    expect(events.some((e) => e.type === 'interrupt')).toBe(false);
    const runEnd = events.find((e) => e.type === 'run_end') as Extract<GraphEvent, { type: 'run_end' }>;
    expect(runEnd.finalOutput).toMatchObject({ draft: 'All systems normal.' });
  });

  it('a gmi node whose tool rounds run out hands the next node its tool results, not an empty string', async () => {
    const openai = script('openai', oneProviderKey(), {
      whole: true,
      replies: [reply.tools([{ id: 'call_1', name: 'get_status', args: {} }])],
    });
    const getStatus = vi.fn(async () => ({ healthy: true }));

    const graph = new AgentGraph({ input: z.object({ service: z.string() }), scratch: z.object({}), artifacts: z.object({ draft: z.string().optional() }) })
      .addNode('draft', gmiNode({ instructions: 'Check the service, then write one status line.', maxInternalIterations: 1 }))
      .addEdge(START, 'draft')
      .addEdge('draft', END)
      .compile({ tools: statusTool(getStatus) });
    const events = await collect(graph.stream({ service: 'billing' }));

    expect(getStatus).toHaveBeenCalledTimes(1);
    expect(openai.seen).toHaveLength(1);
    const draftEnd = events.find((e) => e.type === 'node_end' && e.nodeId === 'draft') as Extract<GraphEvent, { type: 'node_end' }>;
    expect(draftEnd).toMatchObject({ telemetry: { toolCalls: 1, toolErrors: 0, iterationsExhausted: true } });
    expect(draftEnd.output).toEqual(expect.stringContaining('[max_iterations_reached before final summary; surfacing raw tool activity]'));
    expect(draftEnd.output).toEqual(expect.stringContaining('Tool: get_status'));
    expect(draftEnd.output).toEqual(expect.stringContaining('healthy'));
  });

  it("a gmi node's tool call with arguments the tool's schema rejects does not run the tool, and the model receives the error", async () => {
    const openai = script('openai', oneProviderKey(), {
      whole: true,
      replies: [reply.tools([{ id: 'call_1', name: 'charge', args: { amount: 'invalid' } }]), reply.text('The charge was refused.')],
    });
    const execute = vi.fn(async () => ({ success: true, output: 'charged' }));
    const charge: ITool = {
      id: 'charge-v1',
      name: 'charge',
      displayName: 'Charge',
      description: 'Charges an amount.',
      inputSchema: { type: 'object', properties: { amount: { type: 'number' } }, required: ['amount'] },
      execute,
    };

    const graph = new AgentGraph({ input: z.object({}), scratch: z.object({}), artifacts: z.object({ bill: z.string().optional() }) })
      .addNode('bill', gmiNode({ instructions: 'Charge the customer.' }))
      .addEdge(START, 'bill')
      .addEdge('bill', END)
      .compile({ tools: { charge } });
    const events = await collect(graph.stream({}));

    expect(execute).not.toHaveBeenCalled();
    expect(openai.seen).toHaveLength(2);
    expect(textOf(openai.seen[1].messages, 'tool')).toContain('Invalid arguments');
    const billEnd = events.find((e) => e.type === 'node_end' && e.nodeId === 'bill');
    expect(billEnd).toMatchObject({ output: 'The charge was refused.', telemetry: { toolCalls: 0, toolErrors: 1 } });
  });

  it('a native tool whose metadata getters read its private state runs from a gmi node', async () => {
    const openai = script('openai', oneProviderKey(), {
      whole: true,
      replies: [reply.tools([{ id: 'call_1', name: 'get_status', args: {} }]), reply.text('All systems normal.')],
    });
    const tool = new PrivateStateStatusTool();

    const events = await collect(singleGmiGraph().compile({ tools: { get_status: tool } }).stream({ service: 'billing' }));

    expect(tool.sessions).toHaveLength(1);
    expect(openai.seen).toHaveLength(2);
    expect(events.find((e) => e.type === 'node_end' && e.nodeId === 'draft')).toMatchObject({
      output: 'All systems normal.',
      telemetry: { toolCalls: 1, toolErrors: 0 },
    });
  });

  it("a gmi node's tool calls run in the session of their own generation, so two runs never share one", async () => {
    script('openai', oneProviderKey(), {
      whole: true,
      replies: [
        reply.tools([{ id: 'call_1', name: 'get_status', args: {} }]),
        reply.text('First run.'),
        reply.tools([{ id: 'call_2', name: 'get_status', args: {} }]),
        reply.text('Second run.'),
      ],
    });
    const tool = new PrivateStateStatusTool();
    const graph = singleGmiGraph().compile({ tools: { get_status: tool } });

    await graph.invoke({ service: 'billing' });
    await graph.invoke({ service: 'search' });

    expect(tool.sessions).toHaveLength(2);
    expect(tool.sessions[0]).toEqual(expect.any(String));
    expect(tool.sessions[0]).not.toBe(tool.sessions[1]);
  });

  it('judgeNode sends its model and the schema in the system prompt and returns the reply as text', async () => {
    const provider = script('openai', oneProviderKey(), { whole: true, replies: [reply.text('Unscored.')] });
    const graph = scoringGraph('judge-model').compile({ provider: 'openai', model: 'graph-model' });

    expect(await graph.invoke({ draft: 'Ready.' })).toEqual({ score: 'Unscored.' });
    expect(provider.seen.map(call => call.modelId)).toEqual(['judge-model']);
    const prompt = systemTextOf(provider.seen[0].messages);
    expect(prompt).toContain('## Schema');
    expect(prompt).toContain('"factualAccuracy"');
    expect(prompt).toContain('"readingEase"');
  });

  it("a judge model without a provider stays on the graph's own, with the graph's key", async () => {
    oneProviderKey();
    const graphKey = providerKey();
    const judge = script('anthropic', graphKey, { whole: true, replies: [reply.text('Scored.')] });
    const graph = scoringGraph('judge-model').compile({ model: 'anthropic:graph-model', apiKey: graphKey });

    expect(await graph.invoke({ draft: 'Ready.' })).toEqual({ score: 'Scored.' });
    expect(judge.seen.map(call => call.modelId)).toEqual(['judge-model']);
  });

  it.each(['judge-model', 'ollama:judge-model'])('a judge named %s stays on the graph\'s own local server', async (model) => {
    oneProviderKey();
    const judge = script('ollama', 'undefined', { whole: true, replies: [reply.text('Scored.')] });
    // a server of its own for each case: the provider manager is cached by it
    const graph = scoringGraph(model).compile({ model: 'ollama:graph-model', baseUrl: `http://localhost:${11434 + n}` });

    expect(await graph.invoke({ draft: 'Ready.' })).toEqual({ score: 'Scored.' });
    expect(judge.seen.map(call => call.modelId)).toEqual(['judge-model']);
  });

  it('a default key that names no provider does not follow a judge to another one', async () => {
    const sharedKey = providerKey();
    const judgeKey = providerKey();
    vi.stubEnv('ANTHROPIC_API_KEY', judgeKey);
    setDefaultProvider({ apiKey: sharedKey });
    const leaked = script('anthropic', sharedKey, { whole: true, replies: [reply.text('Wrong key.')] });
    const judge = script('anthropic', judgeKey, { whole: true, replies: [reply.text('Scored.')] });
    const graph = scoringGraph('anthropic:judge-model').compile({ provider: 'openai', model: 'graph-model' });

    expect(await graph.invoke({ draft: 'Ready.' })).toEqual({ score: 'Scored.' });
    expect(judge.seen).toHaveLength(1);
    expect(leaked.seen).toHaveLength(0);
  });

  it("a judge model with another provider's prefix uses that provider's key", async () => {
    const graphKey = providerKey();
    const judgeKey = providerKey();
    vi.stubEnv('ANTHROPIC_API_KEY', judgeKey);
    const original = script('openai', graphKey, { whole: true, replies: [reply.text('Wrong provider.')] });
    const wrongKey = script('anthropic', graphKey, { whole: true, replies: [reply.text('Wrong key.')] });
    const judge = script('anthropic', judgeKey, { whole: true, replies: [reply.text('Scored.')] });
    const graph = scoringGraph('anthropic:judge-model').compile({
      provider: 'openai', model: 'graph-model', apiKey: graphKey,
    });

    expect(await graph.invoke({ draft: 'Ready.' })).toEqual({ score: 'Scored.' });
    expect(judge.seen.map(call => call.modelId)).toEqual(['judge-model']);
    expect(original.seen).toHaveLength(0);
    expect(wrongKey.seen).toHaveLength(0);
  });

  it('sends the judge the whole draft and records its rejection under review', async () => {
    const marker = 'Contact the author at author@example.com.';
    const draft = 'A draft paragraph. '.repeat(1_000) + marker;
    const decision = { approved: false, confidence: 0.95, reasoning: 'The draft includes an email address.' };
    const openai = script('openai', oneProviderKey(), {
      whole: true,
      replies: [reply.text(draft), reply.text(JSON.stringify(decision))],
    });

    const artifacts = await draftThenReview().invoke({ topic: 'Service updates' });

    expect(openai.seen).toHaveLength(2);
    expect(openai.seen[1].modelId).toBe('gpt-6-luna');
    const prompt = textOf(openai.seen[1].messages, 'user');
    expect(prompt).toContain('Approve the draft (yes/no).\n\nWhat the run holds so far:');
    expect(prompt).toContain('"topic": "Service updates"');
    expect(JSON.parse(prompt.split('What the run holds so far:\n')[1]).input).toEqual({ topic: 'Service updates' });
    expect(prompt).toContain(marker);
    expect(artifacts).toMatchObject({ review: { ...decision, decidedBy: 'llm-judge' } });
  });

  it('interrupts for a person when the judge fails', async () => {
    // No other provider's key, so the call has nowhere else to go.
    for (const name of ['ANTHROPIC', 'OPENROUTER', 'GEMINI', 'GOOGLE', 'GROQ', 'MISTRAL', 'TOGETHER', 'XAI']) {
      vi.stubEnv(`${name}_API_KEY`, '');
    }
    const openai = script('openai', oneProviderKey(), {
      whole: true,
      replies: [reply.text('A draft.'), new Error('503 Service unavailable')],
    });

    const events = await collect(draftThenReview().stream({ topic: 'Service updates' }));

    expect(openai.seen).toHaveLength(2);
    expect(events).toContainEqual({ type: 'interrupt', nodeId: 'review', reason: 'human_approval' });
  });

  it('takes a decision the judge gave without its reasoning', async () => {
    script('openai', oneProviderKey(), {
      whole: true,
      replies: [reply.text('A draft.'), reply.text('{"approved":true,"confidence":0.9}')],
    });

    const artifacts = await draftThenReview().invoke({ topic: 'Service updates' });

    expect(artifacts).toMatchObject({ review: { approved: true, confidence: 0.9, decidedBy: 'llm-judge' } });
  });

  it('AgentGraph: a guardrail node stops the run when its guard blocks the model output', async () => {
    script('openai', oneProviderKey(), { whole: true, replies: [reply.text('The key is SECRET-123.')] });
    const { guard, evaluateInput } = secretGuard();

    const graph = statusGraph().compile({ guardrails: { 'no-secrets': guard } });
    const events = await collect(graph.stream({ service: 'billing' }));

    expect(evaluateInput).toHaveBeenCalledTimes(1);
    expect(events).toContainEqual(expect.objectContaining({ type: 'interrupt', nodeId: 'check', reason: 'guardrail_violation' }));
  });

  it('a guardrail node whose id has no registered guard fails closed', async () => {
    script('openai', oneProviderKey(), { whole: true, replies: [reply.text('Fine.')] });

    const graph = statusGraph().compile({ guardrails: [{ id: 'other-guard', evaluateInput: async () => ({ action: GuardrailAction.ALLOW }) }] });
    const events = await collect(graph.stream({ service: 'billing' }));

    expect(events).toContainEqual(expect.objectContaining({ type: 'interrupt', nodeId: 'check', reason: 'guardrail_violation' }));
  });

  it('a tool node naming a tool that is not in `tools` fails with an error naming the tool', async () => {
    const graph = new AgentGraph({ input: z.object({}), scratch: z.object({}), artifacts: z.object({}) })
      .addNode('fetch', toolNode('fetch_page'))
      .addEdge(START, 'fetch')
      .addEdge('fetch', END)
      .compile();

    const events = await collect(graph.stream({}));
    const error = events.find((e) => e.type === 'error') as Extract<GraphEvent, { type: 'error' }> | undefined;

    expect(error?.nodeId).toBe('fetch');
    expect(error?.error.message).toContain('fetch_page');
  });

  it('GraphRuntime: with no nodeExecutor, a gmi node calls the provider whose key is set', async () => {
    const openai = script('openai', oneProviderKey(), { whole: true, replies: [reply.text('Hello from the runtime.')] });
    const ir = workflow('greet')
      .input(z.object({ name: z.string() }))
      .returns(z.record(z.string(), z.unknown()))
      .step('greet', { gmi: { instructions: 'Greet the user by name.' } })
      .compile()
      .toIR();

    const runtime = new GraphRuntime({ checkpointStore: new InMemoryCheckpointStore() });
    const result = (await runtime.invoke(ir, { name: 'Lin' })) as Record<string, unknown>;

    expect(result.greet).toBe('Hello from the runtime.');
    expect(openai.seen).toHaveLength(1);
    expect(textOf(openai.seen[0].messages, 'user')).toContain('"name": "Lin"');
  });

  it("a gmi node's own llm assignment picks the model the call names", async () => {
    const openai = script('openai', oneProviderKey(), { whole: true, replies: [reply.text('Assigned.')] });
    const compiled = workflow('assigned')
      .input(z.object({}))
      .returns(z.record(z.string(), z.unknown()))
      .step('plan', { gmi: { instructions: 'Plan.' } })
      .compile()
      .toIR();
    const ir = {
      ...compiled,
      nodes: compiled.nodes.map((node) => (node.id === 'plan' ? { ...node, llm: { providerId: 'openai', model: 'node-assigned-model' } } : node)),
    };

    const result = (await new GraphRuntime({ checkpointStore: new InMemoryCheckpointStore(), model: 'runtime-model' }).invoke(ir, {})) as Record<string, unknown>;

    expect(result.plan).toBe('Assigned.');
    expect(openai.seen.map((s) => s.modelId)).toEqual(['node-assigned-model']);
  });

  it('a host nodeExecutor still runs every node, and the model is not called', async () => {
    const openai = script('openai', oneProviderKey(), { whole: true, replies: [reply.text('unused')] });
    const execute = vi.fn(async () => ({ success: true, output: 'from the host' }));
    const ir = workflow('greet')
      .input(z.object({ name: z.string() }))
      .returns(z.record(z.string(), z.unknown()))
      .step('greet', { gmi: { instructions: 'Greet the user by name.' } })
      .compile()
      .toIR();

    const runtime = new GraphRuntime({ checkpointStore: new InMemoryCheckpointStore(), nodeExecutor: { execute } });
    const result = (await runtime.invoke(ir, { name: 'Lin' })) as Record<string, unknown>;

    expect(execute).toHaveBeenCalledTimes(1);
    expect(result.greet).toBe('from the host');
    expect(openai.seen).toHaveLength(0);
  });

  it('host deps replace the default for their node type only', async () => {
    const openai = script('openai', oneProviderKey(), { whole: true, replies: [reply.text('Summary.')] });
    const processToolCall = vi.fn(async () => ({ success: true, output: 'host tool output' }));
    const unusedTool = vi.fn(async () => 'default tool output');

    const wf = workflow('mixed')
      .input(z.object({}))
      .returns(z.record(z.string(), z.unknown()))
      .step('lookup', { tool: 'lookup_user' })
      .then('summarize', { gmi: { instructions: 'Summarize.' } })
      .compile({
        deps: { toolOrchestrator: { processToolCall } },
        tools: { lookup_user: { description: 'Looks a user up.', execute: unusedTool } },
      });

    const result = (await wf.invoke({})) as Record<string, unknown>;

    expect(processToolCall).toHaveBeenCalledTimes(1);
    expect(unusedTool).not.toHaveBeenCalled();
    expect(result.lookup).toBe('host tool output');
    expect(result.summarize).toBe('Summary.');
    expect(openai.seen).toHaveLength(1);
  });

  it('a provider set with setDefaultProvider() and no key in the environment runs the gmi node', async () => {
    const key = providerKey();
    setProviderPriority([]);
    setDefaultProvider({ provider: 'openai', apiKey: key });
    const openai = script('openai', key, { whole: true, replies: [reply.text('From the global default.')] });
    const wf = workflow('global')
      .input(z.object({}))
      .returns(z.record(z.string(), z.unknown()))
      .step('think', { gmi: { instructions: 'Think.' } })
      .compile();

    const result = (await wf.invoke({})) as Record<string, unknown>;

    expect(result.think).toBe('From the global default.');
    expect(openai.seen).toHaveLength(1);
  });

  it('a host that passes only providerCall keeps the placeholder, and the graph state goes to no provider', async () => {
    const openai = script('openai', oneProviderKey(), { whole: true, replies: [reply.text('unused')] });
    const providerCall = vi.fn();
    const wf = workflow('half-wired')
      .input(z.object({}))
      .returns(z.record(z.string(), z.unknown()))
      .step('think', { gmi: { instructions: 'Think.' } })
      .compile({ deps: { providerCall } });

    const result = (await wf.invoke({})) as Record<string, unknown>;

    expect(result.think).toBe('gmi-placeholder');
    expect(openai.seen).toHaveLength(0);
    expect(providerCall).not.toHaveBeenCalled();
  });

  it('with no provider configured, a gmi node keeps the placeholder output and calls no model', async () => {
    setProviderPriority([]);
    const wf = workflow('offline')
      .input(z.object({}))
      .returns(z.record(z.string(), z.unknown()))
      .step('think', { gmi: { instructions: 'Think.' } })
      .compile();

    const result = (await wf.invoke({})) as Record<string, unknown>;

    expect(result.think).toBe('gmi-placeholder');
  });
});
