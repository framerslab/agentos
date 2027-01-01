/** Run the real strategies and provider with scripted HTTP replies. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { agency } from '../agency.js';
import { agent, type AgentOptions } from '../agent.js';
import type { AgencyCallbacks, AgencySeatConfig, AgencyStreamPart, AgentCallRecord } from '../types.js';
import { seatHealthId } from '../runtime/pool/resolve.js';
import { globalLLMProviderHealth } from '../../core/safety/LLMProviderHealthRegistry.js';
import { InMemoryCheckpointStore } from '../../orchestration/checkpoint/InMemoryCheckpointStore.js';
import { AgentOSResponseChunkType } from '../types/AgentOSResponse.js';
import { GuardrailAction, type IGuardrailService } from '../../safety/guardrails/IGuardrailService.js';

const base = { name: 'notes', provider: 'openai', model: 'gpt-4.1', apiKey: 'test-agency-key' };
const prompt = 'Write the notes.';
const usage = { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 };
const common = { id: 'chat', created: 1, model: base.model };
type ChatBody = {
  messages: Array<{ role: string; content: string | Array<{ text: string }> }>;
  tools?: Array<{ function: { name: string } }>;
  stream?: boolean;
};
type Request = { seat: string; messages: string; stream: boolean; tools: string[]; input: string };
const requests: Request[] = [];
let answer: (request: Request) => string | Response;

function seat(name: string): AgencySeatConfig {
  return { instructions: `You sit at desk ${name}.`, fallbackProviders: [] };
}

const agents = { a: seat('a'), b: { ...seat('b'), dependsOn: ['a'] }, c: { ...seat('c'), dependsOn: ['b'] } };

function failAt(name: string) {
  answer = r => r.seat === name
    ? Response.json({ error: { type: 'invalid_request_error', message: 'desk offline' } }, { status: 400 })
    : r.seat.toUpperCase();
}

function streamedReply(deltas: unknown[], reason: string): Response {
  const chunks: Array<{ choices: unknown[]; usage?: typeof usage }> = [
    ...deltas.map(delta => ({ choices: [{ index: 0, delta, finish_reason: null }] })),
    { choices: [{ index: 0, delta: {}, finish_reason: reason }] },
    { choices: [], usage },
  ];
  return new Response(chunks.map(chunk =>
    `data: ${JSON.stringify({ ...common, object: 'chat.completion.chunk', ...chunk })}\n\n`,
  ).join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
}

function reply(stream: boolean, content: string): Response {
  const message = { role: 'assistant', content };
  return stream ? streamedReply([message], 'stop') : Response.json({
    ...common, object: 'chat.completion', choices: [{ index: 0, message, finish_reason: 'stop' }], usage,
  });
}

const task = 'Check the notes.';
let delegateTask: string | { goal: string };

function delegation(): Response {
  const call = { id: 'call_1', type: 'function', function: { name: 'delegate_to_b', arguments: JSON.stringify({ task: delegateTask }) } };
  const message = { role: 'assistant', content: null, tool_calls: [call] };
  return Response.json({
    ...common, object: 'chat.completion', choices: [{ index: 0, message, finish_reason: 'tool_calls' }], usage,
  });
}

function requestOf(body: ChatBody): Request {
  const messages = JSON.stringify(body.messages);
  const tools = (body.tools ?? []).map(t => t.function.name);
  const users = body.messages.filter(m => m.role === 'user');
  const content = users[users.length - 1].content;
  const input = typeof content === 'string' ? content : content.map(p => p.text).join('');
  let name = /You sit at desk (\w+)\./.exec(messages)?.[1];
  if (tools.includes('delegate_to_b')) name = 'manager';
  else if (messages.includes('You are the chair of a panel')) name = 'chair';
  else if (messages.includes('Synthesize these into') || messages.includes('You are the JUDGE')) name = 'synthesis';
  if (!name) throw new Error('Missing seat instructions');
  return { seat: name, messages, stream: !!body.stream, tools, input };
}

beforeEach(() => {
  globalLLMProviderHealth.reset();
  requests.length = 0;
  delegateTask = task;
  failAt('');
  vi.stubGlobal('fetch', async (url: unknown, init?: RequestInit) => {
    if (/\/models/.test(String(url))) return Response.json({ object: 'list', data: [
      { id: base.model, object: 'model', created: 1, owned_by: 'openai' },
    ] });
    const request = requestOf(JSON.parse(String(init?.body)) as ChatBody);
    requests.push(request);
    if (request.seat === 'manager' && !request.messages.includes('"role":"tool"')) return delegation();
    const result = answer(request);
    return typeof result === 'string' ? reply(request.stream, result) : result;
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

async function drain(stream: AsyncIterable<AgencyStreamPart>, parts: AgencyStreamPart[] = []) {
  for await (const part of stream) parts.push(part);
  return parts;
}

function customSeat(read: () => Promise<string>, chunk = '') {
  return { ...agent(base), stream: () => ({
    textStream: (async function* () { if (chunk) yield chunk; })(),
    fullStream: (async function* () {})(),
    get text() { return read(); },
    usage: Promise.resolve({}),
  }) };
}

describe.each(['graph', 'sequential'] as const)('%s seat streams', strategy => {
  it('reports a failed call before ending the seat, records it and continues', async () => {
    failAt('b');
    const stream = agency({ ...base, strategy, agents }).stream(prompt);
    const parts = await drain(stream.fullStream);
    const failure = parts.findIndex(p => p.type === 'error');
    expect(parts.slice(failure, failure + 2)).toMatchObject([
      { type: 'error', agent: 'b', error: { message: expect.stringContaining('desk offline') } },
      { type: 'agent-end', agent: 'b' },
    ]);
    expect(requests.map(r => r.seat)).toEqual(['a', 'b', 'c']);
    expect(await stream.agentCalls).toMatchObject([
      { agent: 'a', output: 'A' }, { agent: 'b', output: '', finishReason: 'error' }, { agent: 'c', output: 'C' },
    ]);
  });

  it('ends a seat that throws and continues only under sequential', async () => {
    const error = new Error('stream unavailable');
    const b = { ...agent(base), dependsOn: ['a'], stream: () => { throw error; } };
    const stream = agency({ ...base, strategy, agents: { ...agents, b } }).stream(prompt);
    const parts: AgencyStreamPart[] = [];
    if (strategy === 'graph') {
      await expect(drain(stream.fullStream, parts)).rejects.toBe(error);
      expect(parts.slice(-2)).toMatchObject([{ type: 'error', agent: 'b', error }, { type: 'agent-end', agent: 'b' }]);
      expect(requests.map(r => r.seat)).toEqual(['a']);
    } else {
      await drain(stream.fullStream, parts);
      const failure = parts.findIndex(p => p.type === 'error');
      expect(parts.slice(failure, failure + 3)).toMatchObject([
        { type: 'error', agent: 'b', error }, { type: 'agent-end', agent: 'b' }, { type: 'agent-start', agent: 'c' },
      ]);
      expect((await stream.agentCalls).map(call => call.agent)).toEqual(['a', 'c']);
      expect(requests.map(r => r.seat)).toEqual(['a', 'c']);
    }
  });

  it('goes on from the text of a custom seat whose text promise never settles', async () => {
    const b = { ...agent(base), dependsOn: ['a'], stream: () => ({
      textStream: (async function* () { yield 'B'; })(),
      fullStream: (async function* () {})(),
      text: new Promise<string>(() => undefined),
      fallback: Promise.resolve(undefined),
      usage: Promise.resolve({}),
    }) };
    const result = await agency({ ...base, strategy, agents: { ...agents, b } }).stream(prompt).result;
    expect(result.text).toBe('ABC');
    expect(result.agentCalls.map(call => call.output)).toEqual(['A', 'B', 'C']);
  });

  it.each([false, true])('reports the failed call of a seat that returns a copy of its stream with a pool = %s', async pooled => {
    failAt('b');
    const member = agent({ ...base, instructions: 'You sit at desk b.', fallbackProviders: [] });
    const b = { ...member, dependsOn: ['a'], stream: (input: string) => ({ ...member.stream(input), trace: 'b-1' }) };
    // A pool gives its seats their model and their fallbacks, so its roster names none.
    const desk = (name: string, dependsOn: string[] = []) => ({ instructions: `You sit at desk ${name}.`, dependsOn });
    const options = pooled
      ? { ...base, strategy, agents: { a: desk('a'), b, c: desk('c', ['b']) }, modelPool: { main: base } }
      : { ...base, strategy, agents: { ...agents, b } };
    const parts = await drain(agency(options).stream(prompt).fullStream);
    expect(parts.filter(p => p.type === 'error')).toMatchObject([
      { agent: 'b', error: { message: expect.stringContaining('desk offline') } },
    ]);
  });

  it('reads a spread stream through the custom iterator and passes its text on', async () => {
    const member = agent({ ...base, instructions: 'You sit at desk b.', fallbackProviders: [] });
    const b = { ...member, dependsOn: ['a'], stream(input: string) {
      const source = member.stream(input);
      let finish!: (text: string) => void;
      const text = new Promise<string>(resolve => { finish = resolve; });
      return { ...source, text, textStream: (async function* () {
        for await (const chunk of source.textStream) yield chunk.toLowerCase();
        finish('b');
      })() };
    } };
    const stream = agency({ ...base, strategy, agents: { ...agents, b } }).stream(prompt);
    let heard = '';
    for await (const chunk of stream.textStream) heard += chunk;
    expect(heard).toBe('AbC');
    expect((await stream.result).agentCalls[1].output).toBe('b');
    expect(requests[2].input).toMatch(/\nb$/);
  });

  it.each([false, true])('skips the text getter after receiving text with a pool = %s', async pooled => {
    const read = vi.fn(() => Promise.reject<string>(new Error('unused text')));
    const b = customSeat(read, 'B');
    const team = agency({ ...base, strategy, agents: { b }, ...(pooled && { modelPool: { main: base } }) });
    const result = await team.stream(prompt).result;
    expect(result.text).toBe('B');
    expect(read).not.toHaveBeenCalled();
  });

  it('treats a null custom answer as empty and reads it once', async () => {
    const read = vi.fn(() => Promise.resolve(null as unknown as string));
    const b = customSeat(read);
    const stream = agency({ ...base, strategy, agents: { b }, output }).stream(prompt);
    expect(await stream.parsed).toBeUndefined();
    expect((await stream.agentCalls)[0].output).toBe('');
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('reports the seat and ends the stream when construction fails', async () => {
    const b: AgencySeatConfig = { ...agents.b, runtime: 'gmi', voice: { enabled: true } };
    const stream = agency({ ...base, strategy, agents: { ...agents, b } }).stream(prompt);
    const parts: AgencyStreamPart[] = [];
    await expect(drain(stream.fullStream, parts)).rejects.toThrow(/voice/);
    expect(parts.slice(-3)).toMatchObject([
      { type: 'agent-start', agent: 'b' }, { type: 'error', agent: 'b' }, { type: 'agent-end', agent: 'b' },
    ]);
  });

  it.each([true, false])('records the same inputs, answers and usage with b refused = %s', async refused => {
    const team = agency({
      ...base, strategy, agents,
      ...(refused && { hitl: { approvals: { beforeAgent: ['b'] }, handler: async () => ({ approved: false }) } }),
    });
    const whole = await team.generate(prompt);
    const streamed = await team.stream(prompt).result;
    const record = ({ agent, input, output, finishReason, usage }: AgentCallRecord) =>
      ({ agent, input, output, finishReason, usage });
    expect(streamed.agentCalls.map(record)).toEqual(whole.agentCalls.map(record));
    expect(streamed.usage).toEqual(whole.usage);
    expect(whole.usage.totalTokens).toBe(refused ? 14 : 21);
    expect(whole.text).toBe('C');
    expect(streamed.text).toBe(refused ? 'AC' : 'ABC');
    if (strategy === 'graph' && refused) expect(streamed.agentCalls[1].input).toContain('[skipped by HITL]');
  });
});

describe('saved sequential seats', () => {
  const checkpointStore = new InMemoryCheckpointStore();
  let runId: string;
  const saved = {
    ...base, strategy: 'sequential' as const, checkpointStore,
    on: { agentStart: (e: { runId?: string }) => { runId = e.runId!; } },
  };

  async function checkpoint() {
    const latest = await checkpointStore.latest(runId);
    return (latest!.state.scratch as Record<string, unknown>)['@framers/agentos/agency-run'];
  }

  it('retries a missing result on resume without saving an empty answer', async () => {
    let calls = 0;
    const b = { ...agent(base), generate: async (): Promise<unknown> => {
      calls++;
      if (calls === 1) return undefined;
      return { text: 'B' };
    } };
    const team = agency({ ...saved, agents: { ...agents, b } });
    await expect(team.generate(prompt)).rejects.toThrow(TypeError);
    expect(await checkpoint()).toMatchObject({ next: 'b', seats: [{ agent: 'a' }] });
    expect(await checkpoint()).not.toHaveProperty('answer');
    const resumed = await team.resume(runId);
    expect(calls).toBe(2);
    expect(resumed.agentCalls.map(call => call.output)).toEqual(['A', 'B', 'C']);
    expect(requests.map(r => r.seat)).toEqual(['a', 'c']);
  });

  it('saves a pooled session answer separately and masks it before resume', async () => {
    answer = () => first;
    const config: AgentOptions = {
      ...base, instructions: 'You sit at desk b.', fallbackProviders: [],
      onAfterGeneration: async step => ({ ...step, text: JSON.stringify({ note: base.apiKey }) }),
    };
    const member = agent(config);
    const session = member.session();
    const b = { ...member, stream: (input: string) => session.stream(input) };
    const options = { ...saved, agents: { b }, modelPool: { main: base }, output: z.object({ note: z.string() }) };
    const pause = new Error('approval unavailable');
    const stream = agency({
      ...options, hitl: { approvals: { beforeReturn: true }, handler: async () => { throw pause; } },
    }).stream(prompt);
    await expect(stream.result).rejects.toThrow(pause.message);
    expect(await checkpoint()).toMatchObject({ answer: '{"note":"[redacted]"}', seats: [{ output: first }] });
    expect((await agency(options).resume(runId)).parsed).toEqual({ note: '[redacted]' });
    expect(requests).toHaveLength(1);
  });

  it('reads a custom text getter once for a saved seat and saves an empty answer for null', async () => {
    const read = vi.fn(() => Promise.resolve(null as unknown as string));
    const b = customSeat(read);
    const stream = agency({ ...saved, agents: { ...agents, b } }).stream(prompt);
    expect((await stream.result).agentCalls[1].output).toBe('');
    expect(read).toHaveBeenCalledTimes(1);
    expect(requests.map(r => r.seat)).toEqual(['a', 'c']);
  });

  it('stops before saving a wrapped graph whose inner stream reported an error', async () => {
    const inner = agency({ ...base, strategy: 'graph', agents: { x: seat('x'), y: { ...seat('y'), dependsOn: ['x'] } } });
    const b = { ...inner, stream: (input: string) => inner.stream(input) };
    failAt('y');
    const stream = agency({ ...saved, agents: { ...agents, b } }).stream(prompt);
    await expect(stream.result).rejects.toThrow(/desk offline/);
    expect(await checkpoint()).toMatchObject({ next: 'b', seats: [{ agent: 'a' }] });
    expect(requests.map(r => [r.seat, r.stream])).toEqual([['a', true], ['x', true], ['y', true]]);
  });
});

const pair = { a: agents.a, b: agents.b };
const strategies = ['sequential', 'graph', 'parallel', 'debate', 'review-loop', 'hierarchical', 'panel'] as const;

it('passes an object task from the manager to the delegate', async () => {
  delegateTask = { goal: task };
  const generate = vi.fn(async (_input: unknown) => ({ text: 'Checked.' }));
  const b = { ...agent(base), generate };
  const result = await agency({ ...base, strategy: 'hierarchical', agents: { b } }).generate(prompt);
  expect(generate.mock.calls[0][0]).toEqual(delegateTask);
  expect(result.agentCalls).toMatchObject([{ agent: 'b', input: delegateTask, output: 'Checked.' }]);
  expect(requests[1].messages).toContain('Checked.');
});

it('stops a graph sibling whose approval finishes just after the first approval fails', async () => {
  const failure = new Error('approval failed');
  const generate = vi.fn(async () => ({ text: 'B' }));
  const b = { ...agent(base), generate };
  const asked: string[] = [];
  const team = agency({
    ...base, strategy: 'graph', agents: { a: agents.a, b },
    hitl: {
      approvals: { beforeAgent: ['a', 'b'] }, guardrailOverride: false,
      handler: async request => {
        asked.push(request.agent);
        if (request.agent === 'a') throw failure;
        await Promise.resolve();
        await Promise.resolve();
        return { approved: true };
      },
    },
  });
  await expect(team.generate(prompt)).rejects.toBe(failure);
  expect(asked).toEqual(['a', 'b']);
  expect(generate).not.toHaveBeenCalled();
});

it.each(['sequential', 'graph', 'debate', 'review-loop'] as const)('records a primitive result as empty under %s', async strategy => {
  const a = { ...agent(base), generate: async () => 'Done' };
  const result = await agency({ ...base, strategy, agents: { ...pair, a }, maxRounds: 1 }).generate(prompt);
  expect(result.agentCalls[0]).toMatchObject({ agent: 'a', output: '' });
});

function events() {
  const starts: string[] = [];
  const ends: string[] = [];
  const errors: string[] = [];
  const on: AgencyCallbacks = {
    agentStart: e => { starts.push(e.agent); },
    agentEnd: e => { ends.push(e.agent); },
    error: e => { errors.push(e.agent); },
  };
  return { starts, ends, errors, on };
}

describe.each(strategies)('%s accounting and callbacks', strategy => {
  it.each(['generate', 'stream'] as const)('records the roster and bills every call under %s', async mode => {
    const { starts, ends, errors, on } = events();
    const team = agency({
      ...base, strategy, agents: pair, maxRounds: 1, on,
      ...(strategy === 'panel' && { chair: seat('chair') }),
    });
    const result = mode === 'generate' ? await team.generate(prompt) : await team.stream(prompt).result;
    const names = strategy === 'hierarchical' ? ['b'] : ['a', 'b'];
    expect(result.agentCalls.map(c => c.agent)).toEqual(names);
    for (const call of result.agentCalls) {
      const sent = requests.filter(r => r.seat === call.agent);
      expect(sent.map(r => r.input)).toEqual([call.input]);
      expect(call.input).toContain(strategy === 'hierarchical' ? task : prompt);
      expect(call.output).toBe(call.agent.toUpperCase());
      expect(call.usage.totalTokens).toBe(7);
    }
    const tokens = ['parallel', 'debate', 'hierarchical', 'panel'].includes(strategy) ? 21 : 14;
    expect(result.usage.totalTokens).toBe(tokens);
    expect(await team.usage()).toMatchObject({ totalTokens: tokens });
    if (strategy === 'panel') expect(result.chair).toMatchObject({ seat: 'chair', text: 'CHAIR', status: 'ok' });
    const expected = strategy === 'panel' ? ['a', 'b', 'chair', base.name] : [base.name];
    expect(starts.sort()).toEqual(expected);
    expect(ends.sort()).toEqual(expected);
    expect(errors).toEqual([]);
  });
});

describe('a failed whole call', () => {
  beforeEach(() => failAt('b'));

  it.each(['debate', 'review-loop'] as const)('rejects %s without billing the first seat', async strategy => {
    const team = agency({ ...base, strategy, agents: pair, maxRounds: 1 });
    await expect(team.generate(prompt)).rejects.toThrow(/desk offline/);
    expect(await team.usage()).toMatchObject({ totalTokens: 0 });
  });

  it('reports one parallel failure and synthesizes the surviving answer', async () => {
    const { on, errors } = events();
    const result = await agency({ ...base, strategy: 'parallel', agents: pair, on }).generate(prompt);
    expect(errors).toEqual(['b']);
    expect(result.agentCalls).toMatchObject([{ agent: 'a', output: 'A' }]);
    expect(result.text).toBe('SYNTHESIS');
    expect(result.usage.totalTokens).toBe(14);
  });

  it('counts a parallel seat that returned nothing as failed and synthesizes the other answer', async () => {
    const { on, errors } = events();
    const b = { ...agent(base), generate: async (): Promise<unknown> => undefined };
    const result = await agency({ ...base, strategy: 'parallel', agents: { ...pair, b }, on }).generate(prompt);
    expect(errors).toEqual(['b']);
    expect(result.agentCalls).toMatchObject([{ agent: 'a', output: 'A' }]);
    expect(result.text).toBe('SYNTHESIS');
  });

  it('returns the failed delegation to the manager as a tool result', async () => {
    const result = await agency({ ...base, strategy: 'hierarchical', agents: pair }).generate(prompt);
    expect(requests.map(r => r.seat)).toEqual(['manager', 'b', 'manager']);
    expect(requests[2].messages).toContain('"role":"tool"');
    expect(requests[2].messages).toContain('desk offline');
    expect(result.agentCalls).toEqual([]);
    expect(result.text).toBe('MANAGER');
    expect(result.usage.totalTokens).toBe(14);
  });
});

describe('panel seats', () => {
  const panel = { ...base, strategy: 'panel' as const, agents: pair, chair: false as const, quorum: { minAgents: 1 } };

  it('ends a whitespace answer but reports a thrown call without ending it', async () => {
    const { on, starts, ends, errors } = events();
    failAt('b');
    const respond = answer;
    answer = r => r.seat === 'c' ? '   ' : respond(r);
    const result = await agency({ ...panel, agents, on }).generate(prompt);
    expect(result.seats.map(s => s.status)).toEqual(['ok', 'error', 'empty']);
    expect(starts.sort()).toEqual(['a', 'b', 'c', base.name]);
    expect(ends.sort()).toEqual(['a', 'c', base.name]);
    expect(errors).toEqual(['b']);
    expect(result.usage.totalTokens).toBe(14);
  });

  it('keeps the empty record of a nested team nobody answered', async () => {
    const b = agency({
      ...base, agents: { x: seat('x') },
      hitl: { approvals: { beforeAgent: ['x'] }, handler: async () => ({ approved: false }) },
    });
    const result = await agency({ ...panel, agents: { a: agents.a, b } }).generate(prompt);
    expect(result.seats[1]).toMatchObject({ seat: 'b', status: 'empty' });
    expect(result.agentCalls).toMatchObject([{ agent: 'a', output: 'A' }, { agent: 'b', output: '' }]);
  });

  it('reports a null result as a failed seat', async () => {
    const b = { ...agent(base), generate: async (): Promise<unknown> => null };
    const result = await agency({ ...panel, agents: { ...pair, b } }).generate(prompt);
    expect(result.seats[1]).toMatchObject({ status: 'error', error: expect.stringContaining('seat "b" returned no result object') });
  });

  it('checks the breaker before a build can consume the shared tools', async () => {
    function* tools() {
      yield { name: 'lookup', description: 'Read a page.', execute: async () => ({ success: true, output: 'page' }) };
    }
    const fixed = { provider: base.provider, model: base.model, apiKey: 'test-blocked-seat' };
    globalLLMProviderHealth.recordFailure(seatHealthId(fixed), { status: 401 });
    const result = await agency({
      ...panel, agents: { ...pair, a: { ...pair.a, ...fixed } }, tools: tools(), panel: { concurrency: 1 },
    }).generate(prompt);
    expect(result.seats[0]).toMatchObject({ status: 'error', error: 'circuit open' });
    expect(requests.map(r => r.seat)).toEqual(['b']);
    expect(requests[0].tools).toContain('lookup');
  });
});

const output = z.object({ draft: z.number() });
const first = '{"draft":1}';
const last = '{"draft":2}';

function toolSteps(): AgencySeatConfig {
  answer = r => {
    if (r.seat === 'a') return 'Notes';
    if (r.messages.includes('"role":"tool"')) return last;
    return streamedReply([
      { role: 'assistant', content: first },
      { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '' } }] },
      { tool_calls: [{ index: 0, function: { arguments: '{}' } }] },
    ], 'tool_calls');
  };
  return { ...pair.b, tools: { lookup: { description: 'Read a page.', execute: async () => 'page' } } };
}

function rewrittenSeat(dependsOn: string[] = ['a']) {
  answer = r => r.seat === 'a' ? 'Notes' : first;
  const options: AgentOptions = {
    ...base, instructions: 'You sit at desk b.', fallbackProviders: [],
    onAfterGeneration: async step => ({ ...step, text: last }),
  };
  return Object.assign(agent(options), { dependsOn });
}

describe.each(['sequential', 'graph'] as const)('%s structured output', strategy => {
  it('parses the last answer and keeps both seats in the stream', async () => {
    answer = r => r.seat === 'a' ? first : last;
    const team = agency({ ...base, strategy, agents: pair, output });
    const whole = await team.generate(prompt);
    expect(whole.parsed).toEqual({ draft: 2 });
    const stream = team.stream(prompt);
    const parts = await drain(stream.fullStream);
    expect(await stream.text).toBe(first + last);
    expect(await stream.parsed).toEqual(whole.parsed);
    expect((await stream.result).parsed).toEqual(whole.parsed);
    expect(parts.find(p => p.type === 'final-output')).toMatchObject({ text: first + last, parsed: { draft: 2 } });
  });

  it('parses a replacement from the final approval', async () => {
    answer = r => r.seat === 'a' ? first : last;
    const team = agency({
      ...base, strategy, agents: pair, output,
      hitl: { approvals: { beforeReturn: true }, handler: async () => ({
        approved: true, modifications: { output: '{"draft":9}' },
      }) },
    });
    expect(await team.stream(prompt).parsed).toEqual({ draft: 9 });
  });

  it('reads the last tool step even when an earlier step also wrote a draft', async () => {
    const b = toolSteps();
    const stream = agency({ ...base, strategy, agents: { ...pair, b }, output }).stream(prompt);
    expect(await stream.parsed).toEqual({ draft: 2 });
    expect((await stream.agentCalls)[1].output).toBe(first + last);
    expect(requests.map(r => r.seat)).toEqual(['a', 'b', 'b']);
  });

  it('parses the answer rewritten by a seat hook while keeping its original parts', async () => {
    const b = rewrittenSeat();
    const stream = agency({ ...base, strategy, agents: { ...pair, b }, output }).stream(prompt);
    expect(await stream.parsed).toEqual({ draft: 2 });
    expect(await stream.text).toBe('Notes' + first);
  });

  it('parses only what the final approver saw after a hook rewrote the answer', async () => {
    const seen: unknown[] = [];
    const stream = agency({
      ...base, strategy, agents: { ...pair, b: rewrittenSeat() }, output,
      hitl: { approvals: { beforeReturn: true }, handler: async request => {
        seen.push(request.details.output);
        return { approved: true };
      } },
    }).stream(prompt);
    const parts = await drain(stream.fullStream);
    expect(seen).toEqual(['Notes' + first]);
    expect(await stream.parsed).toEqual({ draft: 1 });
    expect(parts.find(p => p.type === 'final-output')).toMatchObject({ text: seen[0], parsed: { draft: 1 } });
  });

  it('uses the text sent to the agency output guard when it lacks the hook answer', async () => {
    const stream = agency({
      ...base, strategy, agents: { ...pair, b: rewrittenSeat() }, output, guardrails: { output: ['check'] },
    }).stream(prompt);
    expect(await stream.parsed).toEqual({ draft: 1 });
  });

  it('parses the text a seat output guard substituted', async () => {
    const guard: IGuardrailService = {
      id: 'edit',
      evaluateOutput: async ({ chunk }) => chunk.type === AgentOSResponseChunkType.FINAL_RESPONSE
        ? { action: GuardrailAction.BLOCK, reasonCode: 'EDIT', replacementText: '{"draft":3}' } : null,
    };
    const b = rewrittenSeat([]);
    const stream = agency({ ...base, strategy, agents: { b }, output }).stream(prompt, {
      guards: { services: [guard], context: { userId: 'reader', sessionId: 'notes' } },
    });
    expect(await stream.text).toBe('{"draft":3}');
    expect(await stream.parsed).toEqual({ draft: 3 });
  });

  it('parses nothing from a last seat whose call breaks off after a whole object', async () => {
    const chunk = { ...common, object: 'chat.completion.chunk', choices: [
      { index: 0, delta: { role: 'assistant', content: last }, finish_reason: null },
    ] };
    const failure = { error: { type: 'server_error', message: 'desk offline' } };
    answer = r => r.seat === 'a' ? first : new Response(
      `data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(failure)}\n\n`,
      { headers: { 'content-type': 'text/event-stream' } },
    );
    const stream = agency({ ...base, strategy, agents: pair, output }).stream(prompt);
    const parts = await drain(stream.fullStream);
    expect(parts.filter(p => p.type === 'error')).toMatchObject([{ agent: 'b' }]);
    expect(await stream.text).toBe(first + last);
    expect(await stream.parsed).toBeUndefined();
  });

  it('parses the last answer inside a nested sequential team', async () => {
    answer = r => r.seat === 'a' ? first : last;
    const nested = agency({ ...base, strategy: 'sequential', agents: pair });
    const team = agency({ ...base, strategy, agents: { nested }, output });
    const whole = await team.generate(prompt);
    expect(whole.parsed).toEqual({ draft: 2 });
    const stream = team.stream(prompt);
    expect(await stream.parsed).toEqual(whole.parsed);
    expect(await stream.text).toBe(first + last);
  });

  it('keeps an inner call error in the nested team and leaves the failed answer unparsed', async () => {
    failAt('b');
    const respond = answer;
    answer = r => r.seat === 'a' ? first : respond(r);
    const nested = agency({ ...base, strategy: 'sequential', agents: pair });
    const stream = agency({ ...base, strategy, agents: { nested }, output }).stream(prompt);
    expect((await drain(stream.fullStream)).filter(p => p.type === 'error')).toEqual([]);
    expect(await stream.text).toBe(first);
    expect(await stream.parsed).toBeUndefined();
  });

  it('leaves an invalid last answer unparsed without a retry or a return to the draft', async () => {
    answer = r => r.seat === 'a' ? first : 'No draft.';
    const stream = agency({ ...base, strategy, agents: pair, output }).stream(prompt);
    expect(await stream.parsed).toBeUndefined();
    expect(requests.map(r => r.seat)).toEqual(['a', 'b']);
  });
});

it('uses the last saved tool step when a streamed run resumes at final approval', async () => {
  const b = toolSteps();
  const checkpointStore = new InMemoryCheckpointStore();
  const options = { ...base, strategy: 'sequential' as const, agents: { ...pair, b }, output, checkpointStore };
  const pause = new Error('approval unavailable');
  const stream = agency({
    ...options, hitl: { approvals: { beforeReturn: true }, handler: async () => { throw pause; } },
  }).stream(prompt);
  await expect(stream.result).rejects.toBe(pause);
  const resumed = await agency({
    ...options, hitl: { approvals: { beforeReturn: true }, handler: async () => ({ approved: true }) },
  }).resume(stream.runId!);
  expect(resumed.text).toBe('Notes' + first + last);
  expect(resumed.parsed).toEqual({ draft: 2 });
  expect(resumed.agentCalls[1].output).toBe(first + last);
  expect(resumed.agentCalls[1]).not.toHaveProperty('answer');
  expect(requests.map(r => r.seat)).toEqual(['a', 'b', 'b']);
});
