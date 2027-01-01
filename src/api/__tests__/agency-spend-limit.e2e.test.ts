/** Real seats over the provider's chat and streaming paths. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { globalLLMProviderHealth } from '../../core/safety/LLMProviderHealthRegistry.js';
import { CostCapExceededError } from '../../safety/runtime/CostGuard.js';
import { InMemoryCheckpointStore } from '../../orchestration/checkpoint/InMemoryCheckpointStore.js';
import type { ToolExecutionContext } from '../../core/tools/ITool.js';
import { generateText, type GenerateTextOptions } from '../generateText.js';
import { streamText } from '../streamText.js';
import { agency } from '../agency.js';
import { hitl } from '../hitl.js';
import { agent } from '../agent.js';
import { runBudgetOf, SpendBudget } from '../runtime/spendBudget.js';
import { AgencyConfigError, type AgencyOptions, type AgencyStreamPart, type ApprovalDecision, type ApprovalRequest } from '../types.js';

const route = { provider: 'openai', model: 'gpt-4.1', apiKey: 'test-spend-limit' };
const agents = { a: { instructions: 'Draft.' }, b: { instructions: 'Edit.' }, c: { instructions: 'Check.' } };
const controls = { maxCostUSD: 0.005, onLimitReached: 'error' } as const;
let usage: { prompt_tokens: number; completion_tokens: number; total_tokens?: number };
let reply: (index: number) => string | Response;
const common = { id: 'chat', created: 1, model: route.model };
let requests: number;
let delegate: boolean;

beforeEach(() => {
  globalLLMProviderHealth.reset();
  requests = 0;
  usage = { prompt_tokens: 1000, completion_tokens: 1000, total_tokens: 2000 };
  reply = index => 'answer ' + index;
  delegate = false;
  vi.stubGlobal('fetch', async (url: unknown, init?: RequestInit) => {
    if (/\/models/.test(String(url))) return Response.json({ object: 'list', data: [
      { id: route.model, object: 'model', created: 1, owned_by: route.provider },
    ] });
    const body = JSON.parse(String(init?.body)) as { stream?: boolean; model: string };
    const content = reply(++requests);
    if (content instanceof Response) return content;
    const tool = delegate && requests === 1;
    const message = tool
      ? { role: 'assistant', content: null, tool_calls: [{ id: 'one', type: 'function',
          function: { name: 'delegate_to_a', arguments: '{"task":"Draft."}' } }] }
      : { role: 'assistant', content };
    if (!body.stream) return Response.json({
      ...common, model: body.model, object: 'chat.completion', usage,
      choices: [{ index: 0, message, finish_reason: tool ? 'tool_calls' : 'stop' }],
    });
    const chunks: Array<{ choices: unknown[]; usage?: typeof usage }> = [
      { choices: [{ index: 0, delta: message, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      { choices: [], usage },
    ];
    return new Response(chunks.map(chunk =>
      `data: ${JSON.stringify({ ...common, object: 'chat.completion.chunk', ...chunk })}\n\n`,
    ).join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

it('bills the first seat once and refuses the next seat and the next run', async () => {
  const team = agency({ ...route, agents, controls });
  const result = team.generate('draft');
  await expect(result).rejects.toBeInstanceOf(AgencyConfigError);
  await expect(result).rejects.toThrow('Cost limit exceeded: 0.01 > 0.005');
  expect(requests).toBe(1);
  expect(await team.usage()).toMatchObject({ promptTokens: 1000, completionTokens: 1000, totalTokens: 2000, costUSD: 0.01 });
  await expect(team.generate('again')).rejects.toThrow('Cost limit exceeded: 0.01 > 0.005');
  expect(requests).toBe(1);
});

it('charges a session for the invalid reply when the run stops before a seat can repair it', async () => {
  const seat = agent({ ...route, instructions: 'Draft.', responseSchema: z.object({ title: z.string() }) });
  const team = agency({ agents: { seat }, controls });
  const session = team.session('draft') as { send(text: string): Promise<unknown> };
  await expect(session.send('draft')).rejects.toThrow('Cost limit exceeded: 0.01 > 0.005');
  expect(requests).toBe(1);
  expect(await team.usage('draft')).toMatchObject({ totalTokens: 2000, costUSD: 0.01 });
  expect(await team.usage()).toEqual(await team.usage('draft'));
});

async function drain(stream: AsyncIterable<AgencyStreamPart | string>): Promise<void> {
  for await (const _part of stream) { /* Read through finalization. */ }
}

it('rejects the stream and its promises with the same limit error', async () => {
  const team = agency({ ...route, agents, controls: { maxTotalTokens: 1500, onLimitReached: 'error' } });
  const stream = team.stream('draft');
  const error: unknown = await stream.result.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(AgencyConfigError);
  expect(error).toMatchObject({ message: 'Token limit exceeded: 2000 > 1500' });
  await expect(stream.text).rejects.toBe(error);
  await expect(drain(stream.fullStream)).rejects.toBe(error);
  await expect(drain(stream.textStream)).rejects.toBe(error);
  expect(await team.usage()).toMatchObject({ totalTokens: 2000, costUSD: 0.01 });
  expect(requests).toBe(1);
});

it.each([6000, 6100])('compares actual usage with %i tokens even without an output cap', async maxTotalTokens => {
  const budget = new SpendBudget({ maxCostUSD: 1 });
  const team = agency({ ...route, agents, budget, controls: { maxTotalTokens, onLimitReached: 'error' } });
  await expect(team.generate('draft')).resolves.toMatchObject({ text: 'answer 3' });
  expect(budget.tokensUsed()).toBe(6000);
});

it.each(['warn', 'stop'] as const)('%s reports one event and returns the answer', async onLimitReached => {
  const budget = new SpendBudget({ maxCostUSD: 1 });
  const events: string[] = [];
  const team = agency({ ...route, agents, budget, controls: { ...controls, onLimitReached },
    on: { limitReached: event => { events.push(event.metric); } } });
  await expect(team.generate('draft')).resolves.toMatchObject({ text: 'answer 3' });
  expect(requests).toBe(3);
  expect(events).toEqual(['maxCostUSD']);
  expect(budget.tokensUsed()).toBe(6000);
});

it('lets both parallel seats finish and skips synthesis', async () => {
  const team = agency({ ...route, agents: { a: agents.a, b: agents.b }, strategy: 'parallel',
    controls: { ...controls, maxCostUSD: 0.015 } });
  await expect(team.generate('draft')).rejects.toThrow('Cost limit exceeded: 0.02 > 0.015');
  expect(requests).toBe(2);
  expect(await team.usage()).toMatchObject({ totalTokens: 4000 });
});

it('stops the manager after the delegate passes the limit', async () => {
  delegate = true;
  const team = agency({ ...route, agents, strategy: 'hierarchical', controls: { ...controls, maxCostUSD: 0.015 } });
  await expect(team.generate('draft')).rejects.toThrow('Cost limit exceeded: 0.02 > 0.015');
  expect(requests).toBe(2);
});

it.each(['legacy', 'gmi'] as const)('keeps a %s seat under its own cap beside a run limit and a call budget', async runtime => {
  const seat = agent({ ...route, runtime, instructions: 'Draft.', budget: { maxCostUSD: 0 } });
  const team = agency({ agents: { seat }, controls });
  await expect(team.generate('draft', { budget: { maxCostUSD: 1 } })).rejects.toThrow(/Cost cap/);
  expect(requests).toBe(0);
});

it.each(['agency', 'call'])('shares one budget from %s settings across all seats', async where => {
  const budget = { maxCostUSD: 0.015 };
  const options: AgencyOptions = { ...route, agents };
  if (where === 'agency') options.budget = budget;
  const team = agency(options);
  const call: Record<string, unknown> = { maxTokens: 1000 };
  if (where === 'call') call.budget = budget;
  await expect(team.generate('draft', call)).rejects.toBeInstanceOf(CostCapExceededError);
  expect(requests).toBe(1);
  if (where === 'agency') {
    await expect(team.generate('again', call)).rejects.toBeInstanceOf(CostCapExceededError);
    expect(requests).toBe(1);
    await expect(team.generate('override', { budget: { maxCostUSD: 1 } })).resolves.toMatchObject({ text: 'answer 4' });
  }
});

it('keeps a nested team under its own cap when the outer team passes a run budget', async () => {
  const inner = agency({ ...route, agents, budget: { maxCostUSD: 0 } });
  const outer = agency({ agents: { inner }, controls });
  await expect(outer.generate('draft')).rejects.toBeInstanceOf(CostCapExceededError);
  expect(requests).toBe(0);
  await expect(agency({ agents: { inner } }).generate('draft', { budget: { maxCostUSD: 1 } }))
    .resolves.toMatchObject({ text: 'answer 3' });
});

it('holds the first parallel request against the cap while three other seats ask', async () => {
  const budget = new SpendBudget({ maxCostUSD: 0.035 });
  const team = agency({ ...route, runtime: 'legacy', strategy: 'parallel',
    agents: { ...agents, d: agents.a }, budget });
  await expect(team.generate('draft')).rejects.toBeInstanceOf(CostCapExceededError);
  expect(requests).toBe(1);
  expect(budget.spentUSD()).toBeCloseTo(0.01);
  expect(await team.usage()).toMatchObject({ totalTokens: 2000, costUSD: 0.01 });
});

function denied() {
  return Response.json({ error: { type: 'invalid_request_error', message: 'offline' } }, { status: 400 });
}

it.each(['error', 'left', 'abort', 'end'])('releases the estimate after a provider call ends by %s', async end => {
  const host = new SpendBudget({ maxCostUSD: 0.04 });
  const budget = runBudgetOf(host);
  const call: GenerateTextOptions = { ...route, prompt: 'draft', budget, fallbackProviders: [] };
  const check = () => host.assertCanSpend(0.02, 0, 'other seat');
  let held = false;
  reply = () => {
    try { check(); } catch (error) { held = error instanceof CostCapExceededError; }
    return end === 'error' ? denied() : 'draft';
  };
  if (end === 'error') {
    await expect(generateText(call)).rejects.toThrow();
  } else {
    const stop = new AbortController();
    const stream = streamText({ ...call, abortSignal: stop.signal });
    for await (const part of stream.fullStream) {
      if (part.type !== 'text') continue;
      if (end === 'left') break;
      if (end === 'abort') stop.abort();
    }
    await stream.usage;
  }
  expect(held).toBe(true);
  expect(check).not.toThrow();
});

it('bills the first seat once when the shared budget refuses before the run limit', async () => {
  const team = agency({ ...route, agents, controls, budget: { maxCostUSD: 0.04 } });
  const session = team.session('s') as { send(text: string): Promise<unknown> };
  await expect(session.send('draft')).rejects.toThrow('Cost limit exceeded: 0.01 > 0.005');
  expect(await team.usage()).toMatchObject({ totalTokens: 2000, costUSD: 0.01 });
  expect(await team.usage('s')).toEqual(await team.usage());
  await expect(team.generate('again')).rejects.toBeInstanceOf(AgencyConfigError);
  expect(requests).toBe(1);
});

it('checks the whole bill after a successful repair on the last seat', async () => {
  reply = index => index === 1 ? 'invalid' : '{"title":"fixed"}';
  const seat = agent({ ...route, instructions: 'Draft.', responseSchema: z.object({ title: z.string() }) });
  const team = agency({ agents: { seat }, controls: { ...controls, maxCostUSD: 0.015 } });
  await expect(team.generate('draft')).rejects.toThrow('Cost limit exceeded: 0.02 > 0.015');
  expect(requests).toBe(2);
  expect(await team.usage()).toMatchObject({ totalTokens: 4000, costUSD: 0.02 });
});

it('checks a nested host seat’s report once before asking for approval or sending another request', async () => {
  const host = { ...agent(route), generate: async () => ({
    text: 'draft', usage: { totalTokens: 900, costUSD: 0.02 },
  }) };
  const inner = agency({ agents: { host } });
  const handler = vi.fn(async () => ({ approved: true }));
  const team = agency({ ...route, agents: { inner, b: agents.b }, controls,
    hitl: { approvals: { beforeAgent: ['b'] }, handler } });
  await expect(team.generate('draft')).rejects.toThrow('Cost limit exceeded: 0.02 > 0.005');
  expect(handler).not.toHaveBeenCalled();
  expect(requests).toBe(0);
  expect(await team.usage()).toMatchObject({ totalTokens: 900, costUSD: 0.02 });
});

it('refuses the next request inside a nested team once a host seat there has passed the outer limit', async () => {
  const host = { ...agent(route), generate: async () => ({
    text: 'draft', usage: { totalTokens: 900, costUSD: 0.02 },
  }) };
  const inner = agency({ ...route, agents: { host, b: agents.b } });
  const team = agency({ agents: { inner }, controls });
  await expect(team.generate('draft')).rejects.toThrow('Cost limit exceeded: 0.02 > 0.005');
  expect(requests).toBe(0);
  expect(await team.usage()).toMatchObject({ totalTokens: 900, costUSD: 0.02 });
});

it('adds what a host seat reports to what another seat records, its repaired answer included', async () => {
  reply = index => index === 1 ? 'invalid' : '{"title":"fixed"}';
  const host = { ...agent(route), generate: async () => ({ text: 'draft', usage: { totalTokens: 100 } }) };
  const seat = agent({ ...route, instructions: 'Draft.', responseSchema: z.object({ title: z.string() }) });
  const team = agency({ agents: { host, seat }, controls: { maxTotalTokens: 4050, onLimitReached: 'error' } });
  await expect(team.generate('draft')).rejects.toThrow('Token limit exceeded: 4100 > 4050');
  expect(requests).toBe(2);
  expect(await team.usage()).toMatchObject({ totalTokens: 4100 });
});

it('keeps the completed seat when the next request fails under an agency budget', async () => {
  reply = index => index === 2 ? denied() : 'draft';
  const team = agency({ ...route, agents, budget: { maxCostUSD: 1 } });
  await expect(team.generate('draft')).rejects.toThrow();
  expect(requests).toBe(2);
  expect(await team.usage()).toMatchObject({ totalTokens: 2000, costUSD: 0.01 });
});

it('leaves the cost unknown when a token limit stops an unpriced model', async () => {
  const team = agency({ ...route, model: 'unlisted-chat', agents,
    controls: { maxTotalTokens: 1500, onLimitReached: 'error' } });
  await expect(team.generate('draft')).rejects.toThrow('Token limit exceeded: 2000 > 1500');
  const bill = await team.usage() as { totalTokens: number; costUSD?: number };
  expect(bill.totalTokens).toBe(2000);
  expect(bill.costUSD).toBeUndefined();
});

it.each(['generate', 'stream'])('counts the two token counts without a reported total in %s', async mode => {
  usage = { prompt_tokens: 80, completion_tokens: 30 };
  const budget = new SpendBudget({ maxCostUSD: 1 });
  const team = agency({ ...route, agents, budget, controls: { maxTotalTokens: 100, onLimitReached: 'error' } });
  const result = mode === 'generate' ? team.generate('draft') : team.stream('draft').result;
  await expect(result).rejects.toThrow('Token limit exceeded: 110 > 100');
  expect(requests).toBe(1);
  expect(budget.tokensUsed()).toBe(110);
  expect(await team.usage()).toMatchObject({ totalTokens: 110 });
});

it.each(['sequential', 'saved', 'graph', 'parallel'] as const)('ends every %s stream reader on a budget refusal', async kind => {
  const team = agency({ ...route, agents, budget: { maxCostUSD: 0.04 },
    ...(kind === 'saved' ? { checkpointStore: new InMemoryCheckpointStore() } : { strategy: kind }) });
  const stream = team.stream('draft');
  const error: unknown = await stream.result.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(CostCapExceededError);
  const text: string[] = [];
  await expect((async () => {
    for await (const chunk of stream.textStream) text.push(chunk);
  })()).rejects.toBe(error);
  if (kind !== 'parallel') expect(text.join('')).toBe('answer 1');
  await expect(stream.text).rejects.toBe(error);
  await expect(drain(stream.fullStream)).rejects.toBe(error);
  expect(requests).toBe(1);
  expect(await team.usage()).toMatchObject({ totalTokens: 2000, costUSD: 0.01 });
});

it('passes a nested team’s limit error through every stream reader', async () => {
  const inner = agency({ ...route, agents: { a: agents.a }, controls });
  const outer = agency({ ...route, agents: { inner, b: agents.b }, budget: { maxCostUSD: 1 } });
  const stream = outer.stream('draft');
  const error: unknown = await stream.result.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(AgencyConfigError);
  await expect(stream.text).rejects.toBe(error);
  await expect(drain(stream.fullStream)).rejects.toBe(error);
  await expect(drain(stream.textStream)).rejects.toBe(error);
  expect(requests).toBe(1);
  expect(await outer.usage()).toMatchObject({ totalTokens: 2000, costUSD: 0.01 });
});

it('keeps the refusal when a budget handler throws a string during a stream', async () => {
  const team = agency({ ...route, agents, budget: { maxCostUSD: 0, onLimitReached: () => { throw 'over budget'; } } });
  const stream = team.stream('draft');
  await expect(drain(stream.textStream)).rejects.toThrow('over budget');
  await expect(stream.result).rejects.toThrow('over budget');
  expect(requests).toBe(0);
});

it('rejects a graph run at its first failure, starts no seat approved later and bills the one that still runs', async () => {
  const first = new Error('first failure');
  let finish!: () => void;
  const running = new Promise<void>(resolve => { finish = resolve; });
  let approve!: (decision: ApprovalDecision) => void;
  const asked = new Promise<ApprovalDecision>(resolve => { approve = resolve; });
  const a = { ...agent(route), generate: async () => {
    await running;
    throw new Error('later failure');
  } };
  const b = { ...agent(route), generate: async () => { throw first; } };
  const c = { ...agent(route), generate: async () => {
    await running;
    return { text: 'draft', usage: { promptTokens: 60, completionTokens: 40, totalTokens: 100, costUSD: 0.01, cacheReadTokens: 30 } };
  } };
  const approved = vi.fn(async () => ({ text: 'late' }));
  const d = { ...agent(route), generate: approved };
  const team = agency({ strategy: 'graph', agents: { a, b, c, d }, budget: { maxCostUSD: 1 },
    hitl: { approvals: { beforeAgent: ['d'] }, handler: () => asked } });
  await expect(team.generate('draft')).rejects.toBe(first);
  expect(await team.usage()).toMatchObject({ totalTokens: 0 });
  finish();
  approve({ approved: true });
  await vi.waitFor(async () => {
    expect(await team.usage()).toMatchObject({ promptTokens: 60, completionTokens: 40, totalTokens: 100, costUSD: 0.01, cacheReadTokens: 30 });
  });
  expect(approved).not.toHaveBeenCalled();
});

it('passes the run budget to a tool that makes another model call', async () => {
  delegate = true;
  let received: SpendBudget | undefined;
  const tools = { delegate_to_a: {
    description: 'Delegate.', inputSchema: { type: 'object' as const, properties: {} },
    execute: async (_args: unknown, ctx: ToolExecutionContext) => {
      received = ctx.callerTurn?.budget;
      return { success: true, output: (await generateText({ ...route, prompt: 'nested', budget: received })).text };
    },
  } };
  const team = agency({ ...route, agents: { a: { ...agents.a, tools } }, runtime: 'legacy', controls });
  await expect(team.generate('draft')).rejects.toThrow('Cost limit exceeded: 0.01 > 0.005');
  expect(received).toBeInstanceOf(SpendBudget);
  expect(requests).toBe(1);
});

it.each(['instance', 'settings'])('shares the judge budget from %s and falls back on refusal', async kind => {
  const budget = new SpendBudget({ maxCostUSD: 0.04 });
  const fallback = vi.fn(hitl.autoReject('unavailable'));
  const judge = hitl.llmJudge({ ...route, budget: kind === 'instance' ? budget : { maxCostUSD: 0.04 }, fallback });
  const request: ApprovalRequest = {
    id: 'check', type: 'agent', agent: 'a', action: 'execute', description: 'Check draft.', details: {},
    context: { agentCalls: [], totalTokens: 0, totalCostUSD: 0, elapsedMs: 0 },
  };
  reply = () => '{"approved":true,"confidence":1}';
  await expect(judge(request)).resolves.toMatchObject({ approved: true });
  await expect(judge(request)).resolves.toMatchObject({ approved: false, reason: 'unavailable' });
  expect(fallback).toHaveBeenCalledTimes(1);
  expect(requests).toBe(1);
  if (kind === 'instance') expect(budget.tokensUsed()).toBe(2000);
});

it('asks no approval judge about a seat after the first seat passes the limit', async () => {
  const handler = vi.fn(hitl.llmJudge(route));
  const team = agency({ ...route, agents, controls, hitl: { approvals: { beforeAgent: ['b'] }, handler } });
  await expect(team.generate('draft')).rejects.toBeInstanceOf(AgencyConfigError);
  expect(handler).not.toHaveBeenCalled();
  expect(requests).toBe(1);
});

it('does not bill the answer again when a later request is refused during final approval', async () => {
  let carried: SpendBudget | undefined;
  const seat = { ...agent(route), generate: async (prompt: string, opts?: Record<string, unknown>) => {
    carried = opts?.budget as SpendBudget;
    return generateText({ ...route, prompt, budget: carried });
  } };
  const team = agency({ agents: { seat }, controls: { ...controls, maxCostUSD: 0.015 },
    hitl: { approvals: { beforeReturn: true }, handler: async () => {
      await generateText({ ...route, prompt: 'upkeep', budget: carried });
      carried?.assertCanSpend(0, 0, 'next');
      return { approved: true };
    } } });
  await expect(team.generate('draft')).rejects.toBeInstanceOf(CostCapExceededError);
  expect(requests).toBe(2);
  expect(await team.usage()).toMatchObject({ totalTokens: 2000, costUSD: 0.01 });
});

it('rejects every stream reader when a GMI seat reports a wrapped budget refusal', async () => {
  const team = agency({ ...route, agents: { a: agents.a }, runtime: 'gmi', budget: { maxCostUSD: 0 } });
  const stream = team.stream('draft');
  const error: unknown = await stream.result.catch((e: unknown) => e);
  expect(error).toMatchObject({ message: expect.stringContaining('Cost cap') });
  await expect(stream.text).rejects.toBe(error);
  await expect(drain(stream.fullStream)).rejects.toBe(error);
  await expect(drain(stream.textStream)).rejects.toBe(error);
  expect(requests).toBe(0);
});

it('checks the outer limit before a nested team asks for approval', async () => {
  const handler = vi.fn(hitl.autoApprove());
  const inner = agency({ ...route, agents, hitl: { approvals: { beforeAgent: ['b'] }, handler } });
  const team = agency({ agents: { inner }, controls });
  await expect(team.generate('draft')).rejects.toBeInstanceOf(AgencyConfigError);
  expect(handler).not.toHaveBeenCalled();
  expect(requests).toBe(1);
  expect(await team.usage()).toMatchObject({ totalTokens: 2000, costUSD: 0.01 });
});
