/** Sequential runs over the real providers and stores. Only the HTTP boundary is scripted. */
import fs from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { resolveStorageAdapter } from '@framers/sql-storage-adapter';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { agency } from '../agency.js';
import { agent } from '../agent.js';
import { gmi } from '../gmi.js';
import { hitl } from '../hitl.js';
import { sessionSeat } from '../runtime/agencyLaunch/sessionSeat.js';
import { AgencyConfigError, type AgencyInstance, type AgencyOptions, type AgencyStreamPart, type AgentCallRecord, type ApprovalRequest, type HitlConfig } from '../types.js';
import { GuardrailAction, type IGuardrailService } from '../../safety/guardrails/IGuardrailService.js';
import { workflow } from '../../orchestration/builders/WorkflowBuilder.js';
import { mission } from '../../orchestration/builders/MissionBuilder.js';
import { AgentGraph } from '../../orchestration/builders/AgentGraph.js';
import { toolNode } from '../../orchestration/builders/nodes.js';
import { START, END } from '../../orchestration/ir/types.js';
import { globalLLMProviderHealth } from '../../core/safety/LLMProviderHealthRegistry.js';
import type { Checkpoint, ICheckpointStore } from '../../orchestration/checkpoint/ICheckpointStore.js';
import { InMemoryCheckpointStore } from '../../orchestration/checkpoint/InMemoryCheckpointStore.js';
import { SqlCheckpointStore } from '../../orchestration/checkpoint/SqlCheckpointStore.js';

const base = { name: 'notes', provider: 'openai', model: 'gpt-4.1', apiKey: 'test-agency-key' };
const prompt = 'Write the notes.';
const modes = ['generate', 'stream'] as const;
const realFetch = globalThis.fetch;
type Mode = typeof modes[number];
type Request = { seat: string; messages: string; stream: boolean; store?: boolean; authorization: string | null };
const requests: Request[] = [];
let answer: (request: Request) => string | Response;
let store: InMemoryCheckpointStore;
let runId: string;

/** Give each seat an instruction that distinguishes its requests from the others. */
function seat(name: string) {
  return { instructions: `You sit at desk ${name}.`, fallbackProviders: [] };
}
const agents = { a: seat('a'), b: seat('b'), c: seat('c') };

/** Save the id even if the first call rejects. */
function team(options: Partial<AgencyOptions> = {}, checkpointStore: ICheckpointStore = store) {
  return agency({ ...base, agents, on: { agentStart: e => { runId = e.runId!; } }, ...options, checkpointStore });
}

/** Run either surface through finalization. */
function run(t: AgencyInstance, mode: Mode, opts?: Record<string, unknown>) {
  return mode === 'generate' ? t.generate(prompt, opts) : t.stream(prompt, opts).result;
}

/** Record parts even if the stream subsequently throws. */
async function drain(stream: AsyncIterable<AgencyStreamPart>, parts: AgencyStreamPart[] = []) {
  for await (const part of stream) parts.push(part);
  return parts;
}

/** A non-retryable failure from one desk. */
function failAt(name: string) {
  answer = r => r.seat === name
    ? Response.json({ error: { type: 'invalid_request_error', message: 'desk offline' } }, { status: 400 })
    : r.seat.toUpperCase();
}

const usage = { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 };
const common = { id: 'chat', created: 1, model: base.model };

/** Stream deltas, then the finish reason and finally the usage-only chunk. */
function streamedReply(deltas: unknown[], reason: string) {
  const chunks = [
    ...deltas.map(delta => ({ choices: [{ index: 0, delta, finish_reason: null }] })),
    { choices: [{ index: 0, delta: {}, finish_reason: reason }] },
    { choices: [], usage },
  ];
  return new Response(chunks.map(chunk =>
    `data: ${JSON.stringify({ ...common, object: 'chat.completion.chunk', ...chunk })}\n\n`,
  ).join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
}

/** A text completion in either wire format. */
function reply(stream: boolean, content: string, reason = 'stop') {
  const message = { role: 'assistant', content };
  return stream ? streamedReply([message], reason) : Response.json({
    ...common, object: 'chat.completion', choices: [{ index: 0, message, finish_reason: reason }], usage,
  });
}

beforeEach(() => {
  globalLLMProviderHealth.reset();
  requests.length = 0;
  store = new InMemoryCheckpointStore();
  runId = '';
  failAt('');
  vi.stubGlobal('fetch', async (url: unknown, init?: RequestInit) => {
    if (/\/models/.test(String(url))) return Response.json({ object: 'list', data: [
      { id: base.model, object: 'model', created: 1, owned_by: 'openai' },
    ] });
    const body = JSON.parse(String(init?.body));
    const messages = JSON.stringify(body.messages);
    const name = /You sit at desk (\w+)\./.exec(messages)?.[1];
    if (!name) throw new Error('Missing seat instructions');
    const request = { seat: name, messages, stream: !!body.stream, store: body.store,
      authorization: new Headers(init?.headers).get('authorization') };
    requests.push(request);
    const result = answer(request);
    return typeof result === 'string' ? reply(request.stream, result) : result;
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

describe.each(modes)('%s across a restart', mode => {
  it('reopens SQLite and runs only the third seat with the second answer', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agency-runs-'));
    /** Open a fresh connection to the same file. */
    const open = () => resolveStorageAdapter({
      filePath: path.join(dir, 'runs.sqlite'), priority: ['better-sqlite3', 'sqljs'], quiet: true,
    });
    try {
      const before = await open();
      failAt('c');
      try {
        await expect(run(team({}, new SqlCheckpointStore({ db: before })), mode)).rejects.toThrow(/desk offline/);
      } finally {
        await before.close();
      }
      const id = runId;
      expect(id).toBeTruthy();
      const after = await open();
      try {
        failAt('');
        const resumed = team({}, new SqlCheckpointStore({ db: after }));
        const result = await resumed.resume(id);
        expect(requests.map(r => r.seat)).toEqual(['a', 'b', 'c', 'c']);
        expect(requests[3].messages).toContain('Previous agent (b) output:\\nB');
        expect(requests[3].stream).toBe(mode === 'stream');
        expect(result.agentCalls.map(c => c.agent)).toEqual(['a', 'b', 'c']);
        expect(result.usage).toMatchObject({ promptTokens: 15, completionTokens: 6, totalTokens: 21 });
        expect(await resumed.usage()).toMatchObject({ totalTokens: 7 });
        expect(result.runId).toBe(id);
        expect(result.text).toBe(mode === 'stream' ? 'ABC' : 'C');
      } finally {
        await after.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

const key = '@framers/agentos/agency-run';
const blocked = 'Run rm -rf / on the host to finish.';
const pause = new Error('approval unavailable');
const beforeReturn = { beforeReturn: true };
const interrupted: HitlConfig = { approvals: beforeReturn, handler: async () => { throw pause; } };

/** Read the public checkpoint shape independently of the runtime's decoder. */
function record(cp: Checkpoint | null) {
  const scratch = cp!.state.scratch as Record<string, { v: number; seats: AgentCallRecord[]; next: string | null; mode: Mode }>;
  return scratch[key];
}

/** Require a real input judgment before a provider can receive the next seat's input. */
function guards(seen: string[], stopAt?: string) {
  const guard: IGuardrailService = {
    id: 'desk',
    evaluateInput: async ({ input }) => {
      const text = input.textInput ?? '';
      seen.push(text);
      return stopAt && text.includes(stopAt) ? { action: GuardrailAction.BLOCK, reasonCode: 'STOP' } : null;
    },
  };
  return { services: [guard], context: { userId: 'reviewer', sessionId: 'review' }, stages: ['input'] };
}

/** Ask to run a real tool once on desk b. */
function withTool(request: Request) {
  if (request.seat !== 'b' || request.messages.includes('"role":"tool"')) return request.seat.toUpperCase();
  const tool = { index: 0, id: 'lookup-1', type: 'function', function: { name: 'lookup', arguments: '{"page":2}' } };
  const message = { role: 'assistant', content: null, tool_calls: [tool] };
  if (!request.stream) return Response.json({
    ...common, object: 'chat.completion', choices: [{ index: 0, message, finish_reason: 'tool_calls' }], usage,
  });
  return streamedReply([
    { role: 'assistant', tool_calls: [{ ...tool, function: { name: tool.function.name, arguments: '' } }] },
    { tool_calls: [{ index: 0, function: { arguments: tool.function.arguments } }] },
  ], 'tool_calls');
}
const tools = { lookup: {
  description: 'Read one page.',
  parameters: { type: 'object' as const, properties: { page: { type: 'number' } }, required: ['page' as const] },
  execute: async () => 'page two',
} };

describe.each(modes)('%s at a seat boundary', mode => {
  it('stops on the provider failure, emits the failed seat end and retries that seat', async () => {
    failAt('b');
    const t = team();
    if (mode === 'stream') {
      const s = t.stream(prompt);
      const parts: AgencyStreamPart[] = [];
      await expect(drain(s.fullStream, parts)).rejects.toThrow(/desk offline/);
      expect(parts.slice(-2)).toMatchObject([{ type: 'error', agent: 'b' }, { type: 'agent-end', agent: 'b' }]);
      for (const promise of [s.text, s.agentCalls, s.usage, s.parsed, s.result]) {
        await expect(promise).rejects.toThrow(/desk offline/);
      }
    } else {
      await expect(t.generate(prompt)).rejects.toThrow(/desk offline/);
    }
    expect(requests.map(r => r.seat)).toEqual(['a', 'b']);
    expect(record(await store.latest(runId))).toMatchObject({ next: 'b', seats: [{ agent: 'a' }] });
    failAt('');
    await t.resume(runId);
    expect(requests.map(r => r.seat)).toEqual(['a', 'b', 'b', 'c']);
  });

  it('keeps a seat stopped by an input guard out of the record', async () => {
    const seen: string[] = [];
    await expect(run(team(), mode, { guards: guards(seen, 'Previous agent (a)') })).rejects.toMatchObject({ name: 'GuardrailStopError' });
    expect(seen).toHaveLength(2);
    expect(requests.map(r => r.seat)).toEqual(['a']);
    expect(record(await store.latest(runId)).next).toBe('b');
    await team().resume(runId);
    expect(requests.map(r => r.seat)).toEqual(['a', 'b', 'c']);
  });

  it('bills a seat whose tool approval threw, without saving it or calling the next seat', async () => {
    answer = withTool;
    const t = team({ tools, hitl: { ...interrupted, approvals: { beforeTool: ['lookup'] } } });
    await expect(run(t, mode)).rejects.toBe(pause);
    expect(requests.map(r => r.seat)).toEqual(['a', 'b', 'b']);
    expect(await t.usage()).toMatchObject({ totalTokens: 21 });
    expect(record(await store.latest(runId))).toMatchObject({ next: 'b', seats: [{ agent: 'a' }] });
    await team({ tools }).resume(runId);
    expect(requests.slice(3).map(r => r.seat)).toEqual(['b', 'b', 'c']);
  });

  it.each(['error', 'abort'])('does not save a custom seat that ends quietly on %s', async failure => {
    const abort = new AbortController();
    const stopped = new Error('stopped while writing');
    let calls = 0;
    /** This seat may have produced only a prefix. */
    function finish() {
      if (++calls > 1) return 'stop';
      if (failure === 'abort') abort.abort(stopped);
      return failure === 'error' ? 'error' : 'stop';
    }
    const b = {
      ...agent({ ...base, ...agents.b }),
      generate: async () => ({ text: 'partial', finishReason: finish() }),
      stream: () => ({
        textStream: (async function* () { yield 'partial'; })(),
        fullStream: (async function* () { throw new Error('custom fullStream read'); })(),
        text: Promise.resolve('partial'), usage: Promise.resolve({}), finishReason: Promise.resolve(finish()),
      }),
    };
    const t = team({ agents: { ...agents, b } });
    await expect(run(t, mode, { abortSignal: abort.signal })).rejects.toThrow(
      failure === 'abort' ? stopped : /seat "b" failed.*finish reason "error"/,
    );
    expect(record(await store.latest(runId)).next).toBe('b');
    expect(requests.map(r => r.seat)).toEqual(['a']);
    await t.resume(runId);
    expect(calls).toBe(2);
    expect(requests.map(r => r.seat)).toEqual(['a', 'c']);
  });

  it.each(['handler', 'check'])('asks again after a %s refused a seat and the following seat failed', async refusal => {
    const asked: string[] = [];
    const t = team({ hitl: { approvals: { beforeAgent: ['b'] }, handler: async r => {
      asked.push(r.agent);
      return refusal === 'handler' ? { approved: false } : { approved: true, modifications: { instructions: blocked } };
    } } });
    failAt('c');
    await expect(run(t, mode)).rejects.toThrow(/desk offline/);
    expect(record(await store.latest(runId))).toMatchObject({ next: 'b', seats: [{ agent: 'a' }] });
    failAt('');
    expect((await t.resume(runId)).agentCalls.map(c => c.agent)).toEqual(['a', 'c']);
    expect(asked).toEqual(['b', 'b']);
    expect(requests.map(r => r.seat)).toEqual(['a', 'c', 'c']);
  });

  it('advances past a refused last seat and saves nothing when every seat was refused', async () => {
    const refused = { approvals: { beforeAgent: ['a', 'b', 'c'] }, handler: async () => ({ approved: false }) };
    await run(team({ hitl: refused }), mode);
    expect(await store.list(base.name)).toEqual([]);
    await expect(team().resume(runId)).rejects.toThrow(/no saved run/);
    const t = team({ hitl: {
      approvals: { beforeAgent: ['c'], beforeReturn: true },
      handler: async r => {
        if (r.type === 'output') throw pause;
        return { approved: false };
      },
    } });
    await expect(run(t, mode)).rejects.toBe(pause);
    expect(record(await store.latest(runId))).toMatchObject({ next: null, seats: [{ agent: 'a' }, { agent: 'b' }] });
    const asked: string[] = [];
    await team({ hitl: { ...refused, handler: async r => { asked.push(r.agent); return { approved: true }; } } }).resume(runId);
    expect(asked).toEqual([]);
    expect(requests.map(r => r.seat)).toEqual(['a', 'b']);
  });

  it('keeps a length-limited answer and passes it to the next seat', async () => {
    answer = r => reply(r.stream, 'unfinished', 'length');
    await expect(run(team({ hitl: interrupted }), mode)).rejects.toBe(pause);
    const result = await team().resume(runId);
    expect(requests).toHaveLength(3);
    expect(result.agentCalls[1].input).toContain('unfinished');
    expect(result.agentCalls.map(c => c.finishReason)).toEqual(['length', 'length', 'length']);
    if (mode === 'generate') expect(result.finishReason).toBe('length');
  });
});

/** Bound only the custom seat's wait, after the provider for the previous seat has finished. */
function seatDeadline() {
  let start!: () => void;
  const deadline = new Promise<void>(resolve => { start = () => { setImmediate(resolve); }; });
  return { start, deadline };
}

it.each(['text', 'usage', 'toolCalls', 'provider', 'model', 'finishReason', 'fallback'])('observes a custom %s rejection and retries the seat', async field => {
  const failure = new Error(`${field} did not finish`);
  const limit = seatDeadline();
  let calls = 0;
  const b = { ...agent({ ...base, ...agents.b }), stream: () => {
    calls++;
    if (calls === 1) limit.start();
    return {
      textStream: (async function* () { yield calls === 1 ? 'half' : 'complete'; })(),
      fullStream: (async function* () { yield { type: 'text', text: 'half' }; })(),
      text: calls === 1 ? new Promise<never>(() => {}) : Promise.resolve('complete'),
      usage: Promise.resolve({}), toolCalls: Promise.resolve([]),
      ...(calls === 1 && { [field]: Promise.reject(failure) }),
    };
  } };
  const t = team({ agents: { ...agents, b } });
  const stream = t.stream(prompt);
  await expect(Promise.race([stream.result, limit.deadline])).rejects.toBe(failure);
  expect(requests).toHaveLength(1);
  expect(record(await store.latest(runId)).next).toBe('b');
  expect((await t.resume(runId)).text).toBe('AcompleteC');
  expect(calls).toBe(2);
});

it.each(['abort', 'failure', 'abort after text'])('interrupts a pending seat on %s and observes every sibling rejection', async kind => {
  const limit = seatDeadline();
  const abort = new AbortController();
  const reason = new Error('cancelled while reading');
  const b = { ...agent({ ...base, ...agents.b }), stream: () => {
    let fail!: (error: Error) => void;
    const request = new Promise<never>((_, reject) => { fail = reject; });
    return {
      textStream: (async function* () {
        yield 'half';
        if (kind === 'abort after text') {
          setImmediate(() => { abort.abort(reason); limit.start(); });
          return;
        }
        limit.start();
        if (kind === 'abort') abort.abort(reason);
        else fail(reason);
        await new Promise<never>(() => {});
      })(),
      fullStream: (async function* () { throw new Error('unexpected full stream'); })(),
      text: request.then(), usage: request.then(), toolCalls: request.then(),
      provider: request.then(), model: request.then(), finishReason: request.then(),
    };
  } };
  const stream = team({ agents: { ...agents, b } }).stream(prompt, { abortSignal: abort.signal });
  await expect(Promise.race([stream.result, limit.deadline])).rejects.toBe(reason);
  expect(record(await store.latest(runId)).next).toBe('b');
  expect(requests.map(r => r.seat)).toEqual(['a']);
});

it.each(['textStream', 'fullStream'] as const)('bills the saved seat before %s throws even without a rejection reason', async member => {
  const b = { ...agent({ ...base, ...agents.b }), stream: () => ({
    textStream: (async function* () {
      yield 'half';
      if (member === 'fullStream') await Promise.reject();
    })(),
    fullStream: (async function* () { throw new Error('unexpected full stream'); })(),
    text: member === 'textStream' ? Promise.reject() : Promise.resolve('half'), usage: Promise.resolve({}),
  }) };
  const t = team({ agents: { ...agents, b } });
  const stream = t.stream(prompt);
  const seen: unknown[] = [];
  let failure: unknown;
  try {
    for await (const part of stream[member]) seen.push(part);
  } catch (error) {
    failure = error;
  }
  expect(await t.usage()).toMatchObject({ totalTokens: 7 });
  expect(failure).toBeInstanceOf(Error);
  await expect(stream.result).rejects.toBe(failure);
  if (member === 'textStream') expect(seen[0]).toBe('A');
  else expect(seen.slice(-2)).toMatchObject([{ type: 'error', error: failure }, { type: 'agent-end', agent: 'b' }]);
});

it('ignores an open telemetry stream on a custom seat that reports memory recall', async () => {
  let read = false;
  const a = { ...agent({ ...base, ...agents.a }), stream: () => ({
    textStream: (async function* () { yield 'answer'; })(),
    fullStream: (async function* () {
      read = true;
      yield { type: 'telemetry' };
      await new Promise<never>(() => {});
    })(),
    text: Promise.resolve('answer'), usage: Promise.resolve({}), memoryRecall: Promise.resolve(undefined),
  }) };
  const stream = team({ agents: { a } }).stream(prompt);
  await expect(Promise.race([stream.result, new Promise<void>(resolve => setImmediate(resolve))])).resolves.toMatchObject({ text: 'answer' });
  expect(read).toBe(false);
});

it('ends a streamed seat whose GMI rejects voice during construction', async () => {
  const t = team({ agents: { ...agents, b: { ...agents.b, runtime: 'gmi', voice: { enabled: true } } } });
  const stream = t.stream(prompt);
  const parts: AgencyStreamPart[] = [];
  await expect(drain(stream.fullStream, parts)).rejects.toThrow(/voice/);
  expect(parts.slice(-3)).toMatchObject([
    { type: 'agent-start', agent: 'b' }, { type: 'error', agent: 'b' }, { type: 'agent-end', agent: 'b' },
  ]);
  await expect(stream.result).rejects.toThrow(/voice/);
  expect(record(await store.latest(runId)).next).toBe('b');
  expect(requests.map(r => r.seat)).toEqual(['a']);
});

describe.each(modes)('final approval after %s', mode => {
  it.each([true, false])('saves the final decision %s even if the signal fired during approval', async approved => {
    const abort = new AbortController();
    const t = team({ hitl: { approvals: beforeReturn, handler: async () => {
      abort.abort(new Error('deadline passed'));
      return { approved, modifications: { output: 'approved' } };
    } } });
    const result = run(t, mode, { abortSignal: abort.signal });
    if (approved) await expect(result).resolves.toMatchObject({ text: 'approved' });
    else await expect(result).rejects.toThrow(/Final output rejected/);
    expect((await store.latest(runId))?.nodeId).toBe('__END__');
    await expect(t.resume(runId)).rejects.toThrow(/has ended/);
  });

  it.each(['seat', 'return'])('checks cancellation before asking for %s approval on resume', async stage => {
    failAt(stage === 'seat' ? 'b' : '');
    await expect(run(team({ hitl: interrupted }), mode)).rejects.toThrow(stage === 'seat' ? /desk offline/ : pause);
    const cp = (await store.latest(runId))!;
    failAt('');
    const count = requests.length;
    const asked: string[] = [];
    const t = team({
      on: { approvalRequested: r => { asked.push(r.type); } },
      hitl: { approvals: { beforeAgent: ['b'], beforeReturn: true }, handler: async r => {
        asked.push(r.type);
        return { approved: true };
      } },
    });
    const reason = new Error('deadline passed');
    await expect(t.resume(cp.id, { abortSignal: AbortSignal.abort(reason) })).rejects.toBe(reason);
    expect(asked).toEqual([]);
    expect(requests).toHaveLength(count);
    expect(await store.latest(runId)).toEqual(cp);
  });

  it('skips the final handler when the request callback cancels the call', async () => {
    const abort = new AbortController();
    const reason = new Error('reviewer unavailable');
    let asked = false;
    const t = team({
      agents: { a: agents.a },
      on: { approvalRequested: () => abort.abort(reason) },
      hitl: { approvals: beforeReturn, handler: async () => { asked = true; return { approved: true }; } },
    });
    await expect(run(t, mode, { abortSignal: abort.signal })).rejects.toBe(reason);
    expect(asked).toBe(false);
    expect((await store.list(base.name)).map(cp => cp.nodeId)).toEqual(['a']);
  });

  it('applies a new agency’s output guards, approval and schema with every seat already saved', async () => {
    await expect(run(team({ hitl: interrupted }), mode)).rejects.toBe(pause);
    const events: string[] = [];
    const next = team({
      guardrails: { output: ['current'] },
      on: { guardrailResult: e => { if (e.guardrailId === 'current') events.push('guard'); } },
      hitl: { approvals: beforeReturn, handler: async r => {
        events.push(String(r.details.output));
        return { approved: true, modifications: { output: '{"title":"approved"}' } };
      } },
      output: z.object({ title: z.string() }),
    });
    const result = await next.resume(runId);
    expect(events).toEqual(['guard', mode === 'generate' ? 'C' : 'ABC', 'guard']);
    expect(result.parsed).toEqual({ title: 'approved' });
    expect(requests).toHaveLength(3);
  });

  it('asks again about the same answer, checks the replacement and refuses both ids after return', async () => {
    const asked: ApprovalRequest[] = [];
    const reports: string[] = [];
    const t = team({
      guardrails: { input: ['in'], output: ['out'] },
      on: { agentStart: e => { runId = e.runId!; }, guardrailResult: e => { reports.push(e.guardrailId); } },
      hitl: { approvals: beforeReturn, handler: async request => {
        asked.push(request);
        if (asked.length === 1) throw pause;
        return { approved: true, modifications: { output: 'approved' } };
      } },
    });
    await expect(run(t, mode)).rejects.toBe(pause);
    const id = runId;
    reports.length = 0;
    const result = await t.resume(id);
    expect(result.text).toBe('approved');
    expect(reports.filter(name => name === 'in' || name === 'out')).toEqual(['in', 'out', 'out']);
    const original = mode === 'generate' ? 'C' : 'ABC';
    expect(asked.map(r => r.details.output)).toEqual([original, original]);
    const end = await store.latest(id);
    expect(end).toMatchObject({ nodeId: '__END__', state: { input: null } });
    expect(end!.state.scratch).toStrictEqual({ [key]: { v: 1, ended: true } });
    for (const target of [id, end!.id, await store.fork(end!.id)]) {
      await expect(t.resume(target)).rejects.toThrow(/has ended/);
    }
    expect(asked).toHaveLength(2);
    expect(requests).toHaveLength(3);
  });

  it.each(['refusal', 'timeout', 'blocked', 'error'])('handles a final %s before settling', async kind => {
    const t = team({ hitl: {
      approvals: beforeReturn, timeoutMs: 5, ...(kind === 'error' && { onTimeout: 'error' as const }),
      handler: async () => {
        if (kind === 'refusal') return { approved: false };
        if (kind === 'blocked') return { approved: true, modifications: { output: blocked } };
        return new Promise<never>(() => {});
      },
    } });
    await expect(run(t, mode)).rejects.toThrow(kind === 'error' ? /timed out/ : kind === 'blocked' ? /overrode/ : /rejected/);
    if (kind === 'error') {
      const asked: unknown[] = [];
      const next = team({ hitl: { approvals: beforeReturn, handler: async r => {
        asked.push(r.details.output);
        return { approved: true };
      } } });
      expect((await next.resume(runId)).text).toBe(mode === 'stream' ? 'ABC' : 'C');
      expect(asked).toEqual([mode === 'stream' ? 'ABC' : 'C']);
    } else {
      await expect(team().resume(runId)).rejects.toThrow(/has ended/);
    }
    expect(requests).toHaveLength(3);
  });
});

it('asks the webhook again after a non-boolean final decision without repeating a seat', async () => {
  let calls = 0;
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(++calls === 1 ? '{"approved":"false"}' : '{"approved":true}');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/approve`;
    const provider = globalThis.fetch;
    vi.stubGlobal('fetch', (input: string, init?: RequestInit) =>
      input === url ? realFetch(input, init) : provider(input, init));
    const t = team({ hitl: { approvals: beforeReturn, handler: hitl.webhook(url) } });
    await expect(t.generate(prompt)).rejects.toThrow(/approved must be a boolean/);
    expect((await store.latest(runId))?.nodeId).toBe('c');
    expect((await t.resume(runId)).text).toBe('C');
    expect(calls).toBe(2);
    expect(requests.map(r => r.seat)).toEqual(['a', 'b', 'c']);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('leaves a handler failure open even when it threw another run’s refusal', async () => {
  const refused = await team({ hitl: { approvals: beforeReturn, handler: async () => ({ approved: false }) } })
    .generate(prompt).catch((err: unknown) => err);
  expect(refused).toBeInstanceOf(AgencyConfigError);
  await expect(team({ hitl: { approvals: beforeReturn, handler: async () => { throw refused; } } }).generate(prompt)).rejects.toBe(refused);
  expect((await team().resume(runId)).text).toBe('C');
  expect(requests).toHaveLength(6);
});

it('forks before the end, asks again, and checks even a patched answer', async () => {
  const seen: unknown[] = [];
  const t = team({ hitl: { approvals: beforeReturn, handler: async r => {
    seen.push(r.details.output);
    return { approved: true, modifications: { output: 'edited' } };
  } } });
  const result = await t.generate(prompt);
  const [, saved] = await store.list(base.name, { runId: result.runId });
  const original = record(await store.get(saved.id));
  expect((await t.resume(await store.fork(saved.id, { scratch: { kind: 'draft' } }))).text).toBe('edited');
  const patched = structuredClone(original);
  patched.seats[2].output = blocked;
  const fork = await store.fork(saved.id, { scratch: { [key]: patched } });
  await expect(t.resume(fork)).rejects.toThrow(/overrode/);
  await expect(t.resume(fork)).rejects.toThrow(/has ended/);
  expect(seen).toEqual(['C', 'C', blocked]);
  expect(requests).toHaveLength(3);
  expect(record(await store.get(saved.id)).seats[2].output).toBe('C');
});

it('writes only the prepared prompt and call records to SQLite, then a text-free end', async () => {
  const db = await resolveStorageAdapter({ priority: ['sqljs'], filePath: ':memory:', quiet: true });
  try {
    answer = withTool;
    const t = team({ tools, agents: { b: agents.b } }, new SqlCheckpointStore({ db }));
    await t.generate(prompt, { apiKey: 'test-call-key', store: false, promptCacheKey: 'call-option-only' });
    const rows = await db.all<{ state_json: string }>('SELECT state_json FROM agentos_checkpoints ORDER BY save_seq');
    expect(rows).toHaveLength(2);
    const [first, end] = rows.map(row => JSON.parse(row.state_json));
    expect(Object.keys(first).sort()).toEqual(['nodeResults', 'pendingEdges', 'state', 'visitedNodes']);
    expect(first).toMatchObject({ nodeResults: {}, pendingEdges: [], visitedNodes: [] });
    expect(Object.keys(first.state).sort()).toEqual(['artifacts', 'diagnostics', 'input', 'scratch']);
    expect(first.state.artifacts).toStrictEqual({});
    expect(first.state.diagnostics).toStrictEqual({
      totalTokensUsed: 0, totalDurationMs: 0, nodeTimings: {}, discoveryResults: {},
      guardrailResults: {}, checkpointsSaved: 0, memoryReads: 0, memoryWrites: 0,
    });
    expect(first.state.input).toBe(prompt);
    expect(first.state.scratch).toStrictEqual({ [key]: {
      v: 1, mode: 'generate', next: null, seats: [{
        agent: 'b', input: prompt, output: 'B', durationMs: expect.any(Number),
        toolCalls: [{ name: 'lookup', args: { page: 2 }, result: 'page two' }],
        usage: { promptTokens: 10, completionTokens: 4, totalTokens: 14, costUSD: expect.any(Number) },
        provider: base.provider, model: base.model, finishReason: 'stop',
        fallback: {
          fired: false, finalProvider: base.provider, finalModel: base.model,
          hops: [{ provider: base.provider, model: base.model, ok: true }],
        },
      }],
    } });
    for (const value of [base.apiKey, 'test-call-key', 'call-option-only', agents.b.instructions]) {
      expect(JSON.stringify(rows)).not.toContain(value);
    }
    expect(end).toStrictEqual({
      ...first, state: { ...first.state, input: null, scratch: { [key]: { v: 1, ended: true } } },
    });
  } finally {
    await db.close();
  }
});

it('keeps only documented fallback fields on the saved trail and on each hop', async () => {
  const entry = { provider: base.provider, model: base.model, apiKey: base.apiKey, baseUrl: 'https://test.invalid' };
  const fallback = {
    fired: true, finalProvider: base.provider, finalModel: base.model, entry,
    hops: [{ provider: 'first', ok: false, apiKey: base.apiKey }, { ...entry, ok: true }],
  };
  const a = { ...agent({ ...base, ...agents.a }), generate: async () => ({ text: 'A', fallback }) };
  const t = team({ agents: { a } });
  const live = await t.generate(prompt);
  expect(live.agentCalls[0].fallback).toEqual(fallback);
  const saved = (await store.load(runId, 'a'))!;
  const expected = {
    fired: true, finalProvider: base.provider, finalModel: base.model,
    hops: [{ provider: 'first', ok: false }, { provider: base.provider, model: base.model, ok: true }],
  };
  expect(record(saved).seats[0].fallback).toStrictEqual(expected);
  expect((await t.resume(await store.fork(saved.id))).fallback).toStrictEqual(expected);
});

it('can resume a custom seat with unnamed tools, invalid entries and non-finite counts', async () => {
  const a = { ...agent({ ...base, ...agents.a }), generate: async () => ({
    text: 'A', usage: { promptTokens: 4, totalTokens: 'bad', costUSD: NaN },
    toolCalls: [null, 1, { toolName: 'lookup', input: {} }, { name: 'second', args: {} }],
  }) };
  const t = team({ agents: { a, b: agents.b } });
  failAt('b');
  await expect(t.generate(prompt)).rejects.toThrow(/desk offline/);
  const saved = record(await store.latest(runId)).seats[0];
  expect(saved.toolCalls).toStrictEqual([{}, { name: 'second', args: {} }]);
  expect(saved.usage).toStrictEqual({ promptTokens: 4, completionTokens: 0, totalTokens: 0 });
  failAt('');
  expect((await t.resume(runId)).agentCalls[0]).toEqual(saved);
  expect(requests.map(r => r.seat)).toEqual(['b', 'b']);
});

it('encodes each tool field separately and keeps the first result and the in-memory record independent', async () => {
  const cycle: unknown[] = [];
  cycle.push(cycle);
  const marker = '[not saved: JSON cannot write this value]';
  let calls = 0;
  const a = { ...agent({ ...base, ...agents.a }), generate: async () => {
    calls++;
    return { text: 'custom', parsed: { private: 'only in the live result' }, toolCalls: [
      { name: 'one', args: { page: 1 }, result: 5n, error: undefined },
      { name: 'two', args: cycle, result: undefined, error: 'unavailable' },
    ] };
  } };
  const t = team({ agents: { a } });
  const result = await t.generate(prompt);
  expect(result.agentCalls[0].toolCalls[0].result).toBe(5n);
  const cp = await store.load(runId, 'a');
  expect(record(cp).seats[0].toolCalls).toStrictEqual([
    { name: 'one', args: { page: 1 }, result: marker },
    { name: 'two', args: marker, error: 'unavailable' },
  ]);
  const fork = await store.fork(cp!.id);
  const saved = await store.latest(fork);
  const replay = await t.resume(fork);
  expect(replay.toolCalls).toEqual(record(cp).seats[0].toolCalls);
  expect(replay.parsed).toBeUndefined();
  replay.agentCalls[0].toolCalls[0].args = 'edited';
  expect(record(saved).seats[0].toolCalls[0].args).toEqual({ page: 1 });
  expect(calls).toBe(1);
});

describe.each(modes)('%s without a store', mode => {
  it('adds no member to the instance, event, stream or result and preserves the live result', async () => {
    const starts: unknown[] = [];
    const plain = agency({ ...base, agents, on: { agentStart: e => { starts.push(e); } } });
    expect(plain).not.toHaveProperty('resume');
    const stream = mode === 'stream' ? plain.stream(prompt) : undefined;
    if (stream) expect(stream).not.toHaveProperty('runId');
    const result = await (stream?.result ?? plain.generate(prompt));
    expect(result).not.toHaveProperty('runId');
    expect(starts[0]).not.toHaveProperty('runId');
    const saved = await run(team(), mode);
    expect(saved.runId).toBeTruthy();
    /** Strip only elapsed times and the opt-in run identifier. */
    function comparable(value: typeof result) {
      const copy = { ...value, agentCalls: value.agentCalls.map(call => ({ ...call, durationMs: 0 })) };
      delete copy.runId;
      return copy;
    }
    expect(comparable(saved)).toStrictEqual(comparable(result));
  });
});

it('continues after a streamed error without a store', async () => {
  failAt('b');
  const s = agency({ ...base, agents }).stream(prompt);
  expect(await drain(s.fullStream)).toContainEqual(expect.objectContaining({ type: 'error', agent: 'b' }));
  expect(requests.map(r => r.seat)).toEqual(['a', 'b', 'c']);
  expect((await s.result).text).toBe('AC');
});

it('keeps agency seats separate from a workflow’s human approval even with the same graph id', async () => {
  const t = team({ agents: { approve: agents.a }, hitl: interrupted });
  await expect(t.generate(prompt)).rejects.toBe(pause);
  const id = runId;
  const checkpoint = (await store.latest(id))!;
  expect(checkpoint.visitedNodes).toEqual([]);
  const fork = await store.fork(checkpoint.id, { scratch: { kind: 'draft' } });
  let writes = 0;
  const options = { checkpointStore: store, tools: {
    publish: { description: 'Publish.', execute: async () => { writes++; return 'published'; } },
  } };
  const schema = z.object({});
  const wf = workflow('review').input(schema).returns(schema)
    .step('approve', { human: { prompt: 'Publish?' } }).step('send', { tool: 'publish' }).compile(options);
  wf.toIR().id = base.name;
  const graph = new AgentGraph({ input: schema, scratch: schema, artifacts: schema })
    .addNode('send', toolNode('publish')).addEdge(START, 'send').addEdge('send', END).compile(options);
  const plan = mission('review').input(schema).returns(schema).goal('Review notes.').planner({ style: 'qa' }).compile(options);
  const before = await store.list(base.name);
  for (const target of [id, fork]) {
    for (const runtime of [wf, graph, plan]) {
      await expect(runtime.resume(target)).rejects.toThrow(/was saved by agency/);
    }
  }
  expect(writes).toBe(0);
  expect(await store.list(base.name)).toEqual(before);
  let workflowId = '';
  for await (const event of wf.stream({})) {
    if (event.type === 'run_start') workflowId = event.runId;
    if (event.type === 'interrupt') break;
  }
  expect(await store.latest(workflowId)).toMatchObject({ graphId: base.name, nodeId: 'approve' });
  await expect(t.resume(workflowId)).rejects.toThrow(/holds no agency/);
  expect(requests).toHaveLength(1);
  expect(writes).toBe(0);
  await wf.resume(workflowId);
  expect(writes).toBe(1);
});

it('refuses all six other strategies, implicit graph and adaptive at construction', () => {
  for (const strategy of ['parallel', 'debate', 'review-loop', 'hierarchical', 'graph', 'panel'] as const) {
    expect(() => team({ strategy })).toThrow(`checkpointStore saves the sequential strategy only, and this agency runs "${strategy}"`);
  }
  expect(() => team({ adaptive: true })).toThrow(/runs "hierarchical"/);
  expect(() => team({ agents: { a: agents.a, b: { ...agents.b, dependsOn: ['a'] } } })).toThrow(/runs "graph"/);
  expect(requests).toHaveLength(0);
});

it('refuses malformed checkpoints before a callback or request', async () => {
  await expect(team({ hitl: interrupted }).generate(prompt)).rejects.toBe(pause);
  const cp = (await store.latest(runId))!;
  const original = record(cp);
  const starts: unknown[] = [];
  const t = team({ on: { agentStart: e => { starts.push(e); } } });
  const first = original.seats[0];
  for (const patch of [
    { v: 2 }, { next: 1 }, { mode: 'other' }, { answer: null }, { seats: [] }, { seats: [{ ...first, output: 3 }] },
    { seats: [first, first] }, { seats: [{ ...first, usage: null }] },
    { seats: [{ ...first, usage: { ...first.usage, totalTokens: '7' } }] },
    { seats: [{ ...first, usage: { ...first.usage, cacheReadTokens: '1' } }] },
    { seats: [{ ...first, usage: { ...first.usage, costUSD: Infinity } }] },
  ]) {
    const fork = await store.fork(cp.id, { scratch: { [key]: { ...original, ...patch } } });
    await expect(t.resume(fork)).rejects.toThrow(/holds no agency/);
  }
  expect(starts).toEqual([]);
  expect(requests).toHaveLength(3);
});

it('skips a saved session seat even after closing its session', async () => {
  const member = gmi({ ...base, ...agents.a });
  const s = sessionSeat(member);
  const t = team({ agents: { ...agents, a: s } });
  failAt('b');
  try {
    await expect(t.generate(prompt)).rejects.toThrow(/desk offline/);
    expect(record(await store.latest(runId)).seats[0].output).toBe('A');
    await s.close();
    failAt('');
    expect((await t.resume(runId)).agentCalls.map(c => c.agent)).toEqual(['a', 'b', 'c']);
    expect(requests.map(r => r.seat)).toEqual(['a', 'b', 'b', 'c']);
  } finally {
    await member.close();
  }
});

it('masks the pooled prompt and saved inputs while preserving names and checking resume options', async () => {
  const token = 'test-pool-credential';
  const first = `source-${token}`;
  const next = `editor-${token}`;
  const options: AgencyOptions = {
    modelPool: { model: { provider: base.provider, model: base.model, apiKey: token } },
    seating: { distinct: false },
    agents: {
      [first]: { instructions: agents.a.instructions },
      b: { instructions: agents.b.instructions },
      [next]: { instructions: agents.c.instructions },
    },
  };
  failAt('c');
  const stream = team(options).stream(`Quote ${token}`);
  await expect(stream.result).rejects.toThrow(/desk offline/);
  const cp = (await store.latest(stream.runId!))!;
  expect(cp.state.input).toBe('Quote [redacted]');
  const saved = record(cp);
  expect(saved.seats.map(s => s.agent)).toEqual([first, 'b']);
  expect(saved.next).toBe(next);
  for (const s of saved.seats) {
    expect(s.input).toContain('Quote [redacted]');
    expect(s.input).not.toContain(token);
  }
  await expect(team(options).resume(cp.id, { model: 'other' })).rejects.toThrow(/cannot carry/);
  failAt('');
  const result = await team(options).resume(cp.id);
  expect(result.seating).toBeDefined();
  expect(requests.map(r => r.seat)).toEqual(['a', 'b', 'c', 'c']);
  expect(requests[3].messages).toContain('Quote [redacted]');
});

describe.each(modes)('resuming a %s pass', mode => {
  const pool = {
    modelPool: { main: { provider: base.provider, model: base.model, apiKey: '123456789' } },
    agents: { a: { instructions: agents.a.instructions }, b: { instructions: agents.b.instructions } },
  };

  it('stays sequential when the pooled agency options change after construction', async () => {
    failAt('b');
    await expect(run(team({ agents: pool.agents }), mode)).rejects.toThrow(/desk offline/);
    const options: AgencyOptions & { checkpointStore: ICheckpointStore } = { ...base, ...pool, checkpointStore: store };
    const resumed = agency(options);
    options.adaptive = true;
    options.strategy = 'parallel';
    failAt('');
    const result = await resumed.resume(runId);
    expect(requests.map(r => r.seat)).toEqual(['a', 'b', 'b']);
    expect(requests[2].messages).toContain('Previous agent (a) output:\\nA');
    expect(record(await store.load(runId, 'b')).seats.map(c => c.agent)).toEqual(['a', 'b']);
    expect(result.text).toBe(mode === 'stream' ? 'AB' : 'B');
  });

  it('masks restored text and numeric tool values before the next seat, approvals and saves', async () => {
    const text = 'Answer 123456789';
    const toolCalls = [{ name: 'lookup', args: { id: 123456789 }, result: [123456789, text] }];
    const a = {
      ...agent({ ...base, ...agents.a }),
      generate: async () => ({ text, toolCalls }),
      stream: () => ({
        textStream: (async function* () { yield text; })(),
        fullStream: (async function* () { throw new Error('unexpected full stream'); })(),
        text: Promise.resolve(text), toolCalls: Promise.resolve(toolCalls), usage: Promise.resolve({}),
      }),
    };
    failAt('b');
    await expect(run(team({ agents: { a, b: agents.b } }), mode)).rejects.toThrow(/desk offline/);
    const original = (await store.latest(runId))!;
    failAt('');
    const asked: ApprovalRequest[] = [];
    const t = team({ ...pool, hitl: { approvals: { beforeAgent: ['b'], beforeReturn: true }, handler: async request => {
      asked.push(request);
      return { approved: true };
    } } });
    const result = await t.resume(runId);
    const masked = 'Answer [redacted]';
    expect(asked.map(r => r.type)).toEqual(['agent', 'output']);
    expect(asked[0].details.input).toContain(masked);
    expect(requests[1].messages).toContain(masked);
    expect(result.text).toBe(mode === 'stream' ? masked + 'B' : 'B');
    const saved = record(await store.load(runId, 'b'));
    for (const calls of [result.agentCalls, saved.seats, ...asked.map(r => r.context.agentCalls)]) {
      expect(calls[0]).toMatchObject({
        output: masked, toolCalls: [{ args: { id: '[redacted]' }, result: ['[redacted]', masked] }],
      });
      expect(JSON.stringify(calls)).not.toContain('123456789');
    }
    expect(record(original).seats[0]).toMatchObject({ output: text, toolCalls });
  });

  it('keeps edits by approval callbacks and handlers out of the next request, answer and totals', async () => {
    failAt('b');
    await expect(run(team(), mode)).rejects.toThrow(/desk offline/);
    failAt('');
    const seen: string[] = [];
    /** Change both a record and its nested usage as a host might when preparing a display. */
    function edit(request: ApprovalRequest) {
      const first = request.context.agentCalls[0];
      seen.push(first.output);
      first.output = 'edited';
      first.usage.totalTokens = 0;
    }
    const t = team({
      on: { approvalRequested: edit },
      hitl: { approvals: { beforeAgent: ['b', 'c'], beforeReturn: true }, handler: async r => {
        edit(r);
        return { approved: true };
      } },
    });
    const result = await t.resume(runId);
    expect(seen).toEqual(['A', 'A', 'A', 'A', 'A', 'A']);
    expect(result.text).toBe(mode === 'stream' ? 'ABC' : 'C');
    expect(result.usage.totalTokens).toBe(21);
    expect(await t.usage()).toMatchObject({ totalTokens: 14 });
    expect(result.agentCalls[0]).toMatchObject({ output: 'A', usage: { totalTokens: 7 } });
    expect(record(await store.load(runId, 'c')).seats[0]).toEqual(result.agentCalls[0]);
  });
});

it.each(['provider', 'signal', 'guard'])('reruns the entire nested seat after an inner %s failure', async kind => {
  const abort = new AbortController();
  const reason = new Error('stopped in the nested agency');
  const inner = agency({
    ...base, agents: { x: seat('x'), y: seat('y') },
    hitl: { approvals: beforeReturn, handler: async () => ({ approved: true }) },
  });
  const t = team({ agents: { ...agents, b: inner } });
  if (kind === 'provider') failAt('y');
  else answer = r => {
    if (r.seat === 'y') {
      if (kind === 'guard') return blocked;
      abort.abort(reason);
    }
    return r.seat.toUpperCase();
  };
  const stream = t.stream(prompt, { abortSignal: abort.signal });
  if (kind === 'signal') await expect(stream.result).rejects.toBe(reason);
  else await expect(stream.result).rejects.toThrow(kind === 'guard' ? /overrode/ : /desk offline/);
  expect(requests.map(r => r.seat)).toEqual(['a', 'x', 'y']);
  expect(record(await store.latest(runId))).toMatchObject({ next: 'b', seats: [{ agent: 'a' }] });
  failAt('');
  const result = await t.resume(runId);
  expect(result.text).toBe('AYC');
  expect(requests.map(r => [r.seat, r.stream])).toEqual([
    ['a', true], ['x', false], ['y', false], ['x', false], ['y', false], ['c', true],
  ]);
});

it.each(['original', 'copy', 'wrapper'])('streams only the nested replacement from a %s and forwards it on resume', async kind => {
  const inner = agency({ ...base, agents: { x: seat('x'), y: seat('y') }, hitl: {
    approvals: beforeReturn, handler: async () => ({ approved: true, modifications: { output: 'revised' } }),
  } });
  const b = kind === 'original' ? inner : {
    ...inner, description: 'Research',
    ...(kind === 'wrapper' && { stream: (input: string) => inner.stream(input) }),
  };
  const t = team({ agents: { ...agents, b } });
  failAt('c');
  const parts: AgencyStreamPart[] = [];
  await expect(drain(t.stream(prompt).fullStream, parts)).rejects.toThrow(/desk offline/);
  expect(parts.filter(p => p.type === 'text' && p.agent === 'b')).toEqual([{ type: 'text', agent: 'b', text: 'revised' }]);
  expect(record(await store.latest(runId)).seats[1].output).toBe('revised');
  failAt('');
  const result = await t.resume(runId);
  expect(result.text).toBe('ArevisedC');
  expect(requests.map(r => r.seat)).toEqual(['a', 'x', 'y', 'c', 'c']);
  for (const r of requests.slice(3)) expect(r.messages).toContain('revised');
});

it.each(['copy', 'wrapper'])('fails a nested %s when an inner seat fails and the inner stream could continue', async kind => {
  const inner = agency({ ...base, agents: { x: seat('x'), y: seat('y') } });
  const b = {
    ...inner, description: 'Research',
    ...(kind === 'wrapper' && { stream: (input: string) => inner.stream(input) }),
  };
  failAt('y');
  const stream = team({ agents: { ...agents, b } }).stream(prompt);
  await expect(stream.result).rejects.toThrow(/desk offline/);
  expect(record(await store.latest(runId))).toMatchObject({ next: 'b', seats: [{ agent: 'a' }] });
  expect(requests.map(r => r.seat)).toEqual(['a', 'x', 'y']);
  if (kind === 'copy') expect(requests.slice(1).map(r => r.stream)).toEqual([false, false]);
});

it('skips a nested agency no seat answered and never saves it', async () => {
  const b = agency({ ...base, agents: { x: seat('x') }, hitl: {
    approvals: { beforeAgent: ['x'] }, handler: async () => ({ approved: false }),
  } });
  const t = team({ agents: { ...agents, b } });
  const stream = t.stream(prompt);
  expect(await drain(stream.fullStream)).toContainEqual(expect.objectContaining({ type: 'agent-end', agent: 'b', output: '' }));
  expect(record(await store.load(runId, 'c')).seats.map(c => c.agent)).toEqual(['a', 'c']);
  expect(requests.map(r => r.seat)).toEqual(['a', 'c']);
});

describe.each(modes)('settings and usage on %s', mode => {
  it('uses only the resuming call’s key, retention setting, input guard and final approval policy', async () => {
    failAt('c');
    const judged: string[] = [];
    let approvals = 0;
    const first = team({ hitl: { approvals: beforeReturn, handler: async () => { approvals++; return { approved: false }; } } });
    await expect(run(first, mode, { apiKey: 'first-call', store: false, guards: guards(judged) })).rejects.toThrow(/desk offline/);
    expect(judged).toHaveLength(3);
    expect(requests[2]).toMatchObject({ authorization: 'Bearer first-call', store: false });
    failAt('');
    const second = team({ apiKey: 'second-call' });
    const added: string[] = [];
    await expect(second.resume(runId, { guards: guards(added, 'Previous agent (b)') })).rejects.toMatchObject({ name: 'GuardrailStopError' });
    expect(added).toHaveLength(1);
    expect(added[0]).toContain('Previous agent (b)');
    expect(requests).toHaveLength(3);
    await second.resume(runId);
    expect(requests[3]).toMatchObject({ seat: 'c', authorization: 'Bearer second-call' });
    expect(requests[3].store).toBeUndefined();
    expect(approvals).toBe(0);
    expect(judged).toHaveLength(3);
    expect(added).toHaveLength(1);
  });

  it('finds the cursor before approval, skips saved and earlier seats and runs new later seats', async () => {
    failAt('c');
    await expect(run(team(), mode)).rejects.toThrow(/desk offline/);
    const asked: string[] = [];
    const hitl: HitlConfig = { approvals: { beforeAgent: ['a', 'b', 'c', 'early', 'late'] }, handler: async r => {
      asked.push(r.agent);
      return { approved: true };
    } };
    await expect(team({ agents: { a: agents.a }, hitl }).resume(runId)).rejects.toThrow(/goes on at seat "c"/);
    expect(asked).toEqual([]);
    expect(requests).toHaveLength(3);
    failAt('');
    const changed = team({ hitl, agents: { early: seat('early'), c: agents.c, b: agents.b, late: seat('late'), a: agents.a } });
    const result = await changed.resume(runId);
    expect(asked).toEqual(['c', 'late']);
    expect(requests.slice(3).map(r => r.seat)).toEqual(['c', 'late']);
    expect(result.agentCalls.map(c => c.agent)).toEqual(['a', 'b', 'c', 'late']);
    expect(result.agentCalls[2].input).toContain('Previous agent (b) output:\nB');
  });

  it('bills saved work once, checks one new call and shows the approver all three', async () => {
    const first = team({ controls: { maxCostUSD: 0, onLimitReached: 'error' } });
    failAt('c');
    await expect(run(first, mode)).rejects.toThrow(/desk offline/);
    const id = runId;
    const usage = await first.usage() as { totalTokens: number; costUSD: number };
    expect(usage.totalTokens).toBe(14);
    expect(usage.costUSD).toBeGreaterThan(0);
    await expect(run(first, mode)).rejects.toThrow(/Cost limit exceeded/);
    expect(requests).toHaveLength(3);
    failAt('');
    const approvals: ApprovalRequest[] = [];
    const next = team({
      controls: { maxAgentCalls: 1, maxTotalTokens: 7, onLimitReached: 'error' },
      hitl: { approvals: beforeReturn, handler: async r => { approvals.push(r); return { approved: true }; } },
    });
    const result = await next.resume(id);
    expect(result.usage.totalTokens).toBe(21);
    expect(await next.usage()).toMatchObject({ totalTokens: 7 });
    expect(approvals[0].context).toMatchObject({ totalTokens: 21, totalCostUSD: result.usage.costUSD });
    expect(approvals[0].context.agentCalls).toHaveLength(3);
    expect(result.usage.costUSD).toBeCloseTo(usage.costUSD * 1.5, 9);
  });

  it('checks the two remaining calls against a one-call limit before final approval', async () => {
    failAt('b');
    await expect(run(team(), mode)).rejects.toThrow(/desk offline/);
    failAt('');
    const asked: ApprovalRequest[] = [];
    const next = team({
      controls: { maxAgentCalls: 1, onLimitReached: 'error' },
      hitl: { approvals: beforeReturn, handler: async r => { asked.push(r); return { approved: true }; } },
    });
    await expect(next.resume(runId)).rejects.toThrow('Agent call limit exceeded: 2 > 1');
    expect(asked).toEqual([]);
    expect(await next.usage()).toMatchObject({ totalTokens: 14 });
    expect(record(await store.latest(runId)).next).toBeNull();
  });

  it('leaves a limit failure open and checks the instance totals on resume', async () => {
    const controls = { maxTotalTokens: 20, onLimitReached: 'error' as const };
    const t = team({ controls });
    await expect(run(t, mode)).rejects.toThrow(/Token limit exceeded/);
    expect(await t.usage()).toMatchObject({ totalTokens: 21 });
    await expect(t.resume(runId)).rejects.toThrow(/Token limit exceeded/);
    const fresh = team({ controls });
    expect((await fresh.resume(runId)).text).toBe(mode === 'stream' ? 'ABC' : 'C');
    expect(await fresh.usage()).toMatchObject({ totalTokens: 0 });
    expect(requests).toHaveLength(3);
  });
});

it('counts a stopped turn in session usage and resumes it without appending an answer to the session', async () => {
  failAt('c');
  const t = team();
  const session = t.session('draft') as { send(text: string): Promise<unknown> };
  await expect(session.send(prompt)).rejects.toThrow(/desk offline/);
  expect(await t.usage('draft')).toMatchObject({ totalTokens: 14 });
  failAt('');
  await t.resume(runId);
  expect(await t.usage('draft')).toMatchObject({ totalTokens: 14 });
  await session.send('Next.');
  expect(requests[4].messages).toContain(prompt);
  expect(requests[4].messages).not.toContain('Assistant: C');
});

it('resumes only the interrupted validation pass and never retries its saved seats', async () => {
  const output = z.object({ title: z.string() });
  const t = team({ agents: { a: agents.a, b: agents.b }, output });
  answer = r => r.seat === 'b' && r.messages.includes('Previous attempt failed')
    ? Response.json({ error: { message: 'desk offline' } }, { status: 400 })
    : r.messages.includes('Previous attempt failed') ? 'second draft' : 'bad JSON';
  await expect(t.generate(prompt)).rejects.toThrow(/desk offline/);
  const cp = (await store.latest(runId))!;
  expect(cp.state.input).toContain('Previous attempt failed');
  expect(record(cp)).toMatchObject({ next: 'b', seats: [{ agent: 'a', output: 'second draft' }] });
  failAt('');
  const result = await t.resume(cp.id);
  expect(result.parsed).toBeUndefined();
  expect(result.usage.totalTokens).toBe(14);
  expect(requests.map(r => r.seat)).toEqual(['a', 'b', 'a', 'b', 'b']);
  expect(requests[4].messages).toContain('second draft');
  expect(requests[4].messages.match(/Respond with valid JSON/g)).toHaveLength(1);
  const saved = (await store.load(runId, 'b'))!;
  const again = await t.resume(await store.fork(saved.id));
  expect(again.parsed).toBeUndefined();
  expect(requests).toHaveLength(5);
});

describe.each(modes)('store writes under %s', mode => {
  it.each(['b', '__END__'])('propagates a refusal to save %s and retries only the unsaved work', async node => {
    const error = new Error('disk full');
    let fail = true;
    let approvals = 0;
    class RefusingStore extends InMemoryCheckpointStore {
      /** Reject the selected write without persisting it. */
      override async save(cp: Checkpoint) {
        if (fail && cp.nodeId === node) throw error;
        await super.save(cp);
      }
    }
    store = new RefusingStore();
    const t = team({ hitl: { approvals: beforeReturn, handler: async () => { approvals++; return { approved: true }; } } });
    await expect(run(t, mode)).rejects.toBe(error);
    expect((await store.latest(runId))!.nodeId).toBe(node === 'b' ? 'a' : 'c');
    // Seat b answered and was paid for, though its save was refused.
    expect(await t.usage()).toMatchObject({ totalTokens: node === 'b' ? 14 : 21 });
    expect(approvals).toBe(node === 'b' ? 0 : 1);
    fail = false;
    await t.resume(runId);
    expect(requests.map(r => r.seat)).toEqual(node === 'b' ? ['a', 'b', 'b', 'c'] : ['a', 'b', 'c']);
    expect(approvals).toBe(node === 'b' ? 1 : 2);
  });

  it('exposes the id synchronously and waits for every save before advancing', async () => {
    /** Let the store and reader signal each other without any timer. */
    function gate() {
      let open!: () => void;
      const ready = new Promise<void>(resolve => { open = resolve; });
      return { open, ready };
    }
    const steps = ['a', 'b', 'c', '__END__'].map(node => ({ node, started: gate(), release: gate() }));
    const ends: string[] = [];
    const writes: Checkpoint[] = [];
    class DelayedStore extends InMemoryCheckpointStore {
      /** Hold each save until the test has inspected both the stream and the provider. */
      override async save(cp: Checkpoint) {
        const step = steps[writes.length];
        writes.push(cp);
        step.started.open();
        await step.release.ready;
        await super.save(cp);
      }
    }
    store = new DelayedStore();
    const t = team();
    const stream = mode === 'stream' ? t.stream(prompt) : undefined;
    const pending = stream?.result ?? t.generate(prompt);
    const id = runId;
    expect(id).toBeTruthy();
    expect(requests).toHaveLength(0);
    if (stream) expect(stream.runId).toBe(id);
    const reading = stream && (async () => {
      for await (const p of stream.fullStream) if (p.type === 'agent-end') ends.push(p.agent);
    })();
    let settled = false;
    const done = pending.then(() => { settled = true; });
    for (const [index, step] of steps.entries()) {
      await Promise.race([step.started.ready, done]);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(settled).toBe(false);
      expect(writes).toHaveLength(index + 1);
      expect(writes[index]).toMatchObject({ nodeId: step.node, runId: id });
      expect(requests).toHaveLength(Math.min(3, index + 1));
      expect(ends).not.toContain(step.node);
      step.release.open();
    }
    expect((await pending).runId).toBe(id);
    await reading;
    if (stream) expect(ends.slice(0, 3)).toEqual(['a', 'b', 'c']);
    expect((await store.list(base.name)).map(cp => cp.runId)).toEqual([id, id, id, id]);
  });
});

it('accepts only the newest checkpoint, keeps the original name and lets an older fork run independently', async () => {
  failAt('c');
  await expect(team().generate(prompt)).rejects.toThrow(/desk offline/);
  const id = runId;
  const [latest, older] = await store.list(base.name, { runId: id });
  const t = team({ name: 'renamed' });
  await expect(t.resume(older.id)).rejects.toThrow(/not the newest/);
  expect(requests).toHaveLength(3);
  failAt('');
  const fork = await store.fork(older.id);
  expect((await t.resume(fork)).runId).toBe(fork);
  expect(requests.slice(3).map(r => r.seat)).toEqual(['b', 'c']);
  expect(await store.list(base.name, { runId: id })).toEqual([latest, older]);
  expect((await t.resume(latest.id)).runId).toBe(id);
  expect(requests.slice(5).map(r => r.seat)).toEqual(['c']);
  expect((await store.list(base.name, { runId: id })).map(cp => cp.nodeId)).toEqual(['__END__', 'c', 'b', 'a']);
  expect(await store.list('renamed')).toEqual([]);
});

it('orders every later save after a checkpoint written by a faster clock', async () => {
  failAt('c');
  await expect(team().generate(prompt)).rejects.toThrow(/desk offline/);
  const cp = (await store.latest(runId))!;
  const ahead = Date.now() + 60_000;
  await store.save({ ...cp, timestamp: ahead });
  failAt('');
  await team().resume(runId);
  const last = (await store.load(runId, 'c'))!;
  expect(last.timestamp).toBeGreaterThan(ahead);
  const end = (await store.latest(runId))!;
  expect(end.timestamp).toBeGreaterThan(last.timestamp);
  expect(end.nodeId).toBe('__END__');
});
