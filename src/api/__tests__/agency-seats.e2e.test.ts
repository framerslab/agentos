/** Run the real strategies and provider with scripted HTTP replies. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agency } from '../agency.js';
import { agent } from '../agent.js';
import type { AgencySeatConfig, AgencyStreamPart, AgentCallRecord } from '../types.js';
import { globalLLMProviderHealth } from '../../core/safety/LLMProviderHealthRegistry.js';
import { InMemoryCheckpointStore } from '../../orchestration/checkpoint/InMemoryCheckpointStore.js';

const base = { name: 'notes', provider: 'openai', model: 'gpt-4.1', apiKey: 'test-agency-key' };
const prompt = 'Write the notes.';
const usage = { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 };
const common = { id: 'chat', created: 1, model: base.model };
type Request = { seat: string; messages: string; stream: boolean };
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

beforeEach(() => {
  globalLLMProviderHealth.reset();
  requests.length = 0;
  failAt('');
  vi.stubGlobal('fetch', async (url: unknown, init?: RequestInit) => {
    if (/\/models/.test(String(url))) return Response.json({ object: 'list', data: [
      { id: base.model, object: 'model', created: 1, owned_by: 'openai' },
    ] });
    const body = JSON.parse(String(init?.body)) as { messages: unknown[]; stream?: boolean };
    const messages = JSON.stringify(body.messages);
    const name = /You sit at desk (\w+)\./.exec(messages)?.[1];
    if (!name) throw new Error('Missing seat instructions');
    const request: Request = { seat: name, messages, stream: !!body.stream };
    requests.push(request);
    const result = answer(request);
    return typeof result === 'string' ? reply(request.stream, result) : result;
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

async function drain(stream: AsyncIterable<AgencyStreamPart>, parts: AgencyStreamPart[] = []) {
  for await (const part of stream) parts.push(part);
  return parts;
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
      usage: Promise.resolve({}),
    }) };
    const result = await agency({ ...base, strategy, agents: { ...agents, b } }).stream(prompt).result;
    expect(result.text).toBe('ABC');
    expect(result.agentCalls.map(call => call.output)).toEqual(['A', 'B', 'C']);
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
    const resumed = await team.resume(runId);
    expect(calls).toBe(2);
    expect(resumed.agentCalls.map(call => call.output)).toEqual(['A', 'B', 'C']);
    expect(requests.map(r => r.seat)).toEqual(['a', 'c']);
  });

  it('leaves a custom stream with a non-text answer at its saved cursor', async () => {
    const b = { ...agent(base), stream: () => ({
      textStream: (async function* () {})(),
      fullStream: (async function* () {})(),
      text: Promise.resolve(null as unknown as string),
      usage: Promise.resolve({}),
    }) };
    const stream = agency({ ...saved, agents: { ...agents, b } }).stream(prompt);
    await expect(stream.result).rejects.toThrow(/seat "b" returned a non-text answer/);
    expect(await checkpoint()).toMatchObject({ next: 'b', seats: [{ agent: 'a' }] });
    expect(requests.map(r => r.seat)).toEqual(['a']);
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
