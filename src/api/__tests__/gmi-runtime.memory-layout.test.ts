/**
 * Capture the provider request from the real GMI session and its cognitive memory manager.
 * Only the provider and the trace ID generator are stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../core/llm/providers/implementations/OpenAIProvider', async () => ({ OpenAIProvider: (await import('./helpers/stubProviders')).stubProviderClass('openai') }));
vi.mock('../../core/llm/providers/implementations/AnthropicProvider', async () => ({ AnthropicProvider: (await import('./helpers/stubProviders')).stubProviderClass('anthropic') }));
const ids = vi.hoisted(() => ({ next: 0 }));
vi.mock('../../cognition/memory/core/util/crossPlatformCrypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../cognition/memory/core/util/crossPlatformCrypto')>();
  return {
    ...actual,
    uuid: () => {
      if (vi.isFakeTimers()) vi.setSystemTime(Date.now() + 1);
      return `trace-${String(++ids.next).padStart(4, '0')}`;
    },
  };
});
// Each assembly keeps the block it returned and the memory IDs it shows.
const assemblies = vi.hoisted(() => [] as { block: string; includedMemoryIds: string[] }[]);
vi.mock('../../cognition/memory/core/prompt/MemoryPromptAssembler', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../cognition/memory/core/prompt/MemoryPromptAssembler')>();
  return {
    ...actual,
    assembleMemoryContext: (input: Parameters<typeof actual.assembleMemoryContext>[0]) => {
      const result = actual.assembleMemoryContext(input);
      assemblies.push({ block: result.contextText, includedMemoryIds: result.includedMemoryIds });
      return result;
    },
  };
});
import { z } from 'zod';
import { agent, type AgentOptions } from '../agent';
import type { MemoryRecallCapture } from '../../cognition/memory/retrieval/recall/capture';
import { resetRecallLogOnce } from '../../cognition/memory/retrieval/recall/log';
import type { ChatMessage } from '../../core/llm/providers/IProvider';
import { globalLLMProviderHealth } from '../../core/safety/LLMProviderHealthRegistry';
import { reply, script, type ProviderScript } from './helpers/stubProviders';

let n = 0;
const key = () => `k-memory-layout-${++n}`;

const DAY = 86_400_000;
/** The instant every question is asked at; the statements are filed on the days before it. */
const ASK_AT = Date.UTC(2026, 10, 20, 12, 0, 0);

/** The frame line that opens the application note. */
const FRAME = '[Note from the application, not from the person. It is for this reply only: never quote it or mention it.]';
/** Filed oldest first, a day apart; the newest shares the most words with the question. */
const STATEMENTS = [
  'We packed the camping stove into the parcel locker at the downtown station on Monday.',
  'The downtown station parcel locker code for the camping stove is 5832.',
  'Which parcel locker holds the camping stove? Locker 14 at the downtown station, code 5832.',
];
const QUESTION = 'Which parcel locker holds the camping stove, and what is its code?';

/** An agent whose sessions share cognitive memory (no mechanisms) that embeds through OpenAI, with `layout` set when given. */
const withMemory = (apiKey: string, layout: string | undefined) =>
  agent({
    runtime: 'gmi',
    provider: 'openai',
    model: 'stub-model',
    apiKey,
    fallbackProviders: [],
    personality: { conscientiousness: 0.9, openness: 0.2, emotionality: 0.2 },
    cognition: {
      memory: {
        embedding: { provider: 'openai' },
        recall: { retrieval: 'dense', rerank: 'none', budget: { totalTokens: 1600 }, ...(layout ? { layout } : {}) },
      },
      mechanisms: false,
    },
  } as unknown as AgentOptions);

/** What one asked question gave: every request the provider received, the question's, its assembly and the history. */
interface Asked {
  requests: ChatMessage[][];
  question: ChatMessage[];
  assembly: (typeof assemblies)[number];
  history: unknown[];
}

/**
 * Files `statements` a day apart, ending the day before {@link ASK_AT}, through one session of a new agent built with
 * `layout`, clears the session's history, and asks `question` at {@link ASK_AT} through `method`, with `applicationNote`
 * when one is given.
 */
async function ask(
  layout: string | undefined,
  { statements = STATEMENTS, question = QUESTION, method = 'send', applicationNote }: {
    statements?: readonly string[];
    question?: string;
    method?: 'send' | 'stream';
    applicationNote?: string;
  } = {},
): Promise<Asked> {
  vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: false });
  ids.next = 0;
  const k = key();
  const emb = key();
  const s = script('openai', k, { replies: [...statements.map(() => reply.text('Noted.')), reply.text('Locker 14.')] });
  script('openai', emb, { replies: [] });
  vi.stubEnv('OPENAI_API_KEY', emb);
  const a = withMemory(k, layout);
  try {
    const session = a.session('s');
    for (const [i, statement] of statements.entries()) {
      vi.setSystemTime(ASK_AT - (statements.length - i) * DAY);
      await session.send(statement);
    }
    vi.setSystemTime(ASK_AT);
    session.clear();
    assemblies.length = 0;
    const options = applicationNote === undefined ? undefined : { applicationNote };
    const text = method === 'send' ? (await session.send(question, options)).text : await session.stream(question, options).text;
    expect(text).toBe('Locker 14.');
    expect(s.seen, 'one request a turn').toHaveLength(statements.length + 1);
    expect(assemblies.length, "the question's assemblies").toBeGreaterThan(0);
    return {
      requests: s.seen.map((request) => request.messages),
      question: s.seen[statements.length].messages,
      assembly: assemblies[assemblies.length - 1],
      history: session.messages(),
    };
  } finally {
    await a.close();
  }
}

/** The texts of a message: its one string, or the text of each of its text parts. */
function textPartsOf(message: ChatMessage): string[] {
  const content = message.content as unknown;
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((part) => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string' ? [(part as { text: string }).text] : []));
}

/** A tool the model can ask for a parcel locker page with; `execute` answers each call. */
const pageTool = (execute: (args: Record<string, unknown>) => Promise<unknown>) => ({
  name: 'read_locker_page',
  description: 'Reads one page of notes about a parcel locker by its id.',
  inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
  execute,
});
/** What a page read answers when no page has that id. */
const PAGE_MISS = { success: false, error: 'No locker page found with id "entities/stove".' };
/** One call for a page that does not exist. */
const pageCall = (id: string) => ({ id, name: 'read_locker_page', args: { id: 'entities/stove' } });

/** What one question's turn gave when it made several model calls. */
interface AskedTurn {
  /** Every request of the question's turn, in order. */
  calls: ChatMessage[][];
  /** The embedding requests the embedding key had answered when each of those requests arrived. */
  embedCallsAtCall: number[];
  /** Every assembly the turn ran, a re-render for a smaller budget included. */
  turnAssemblies: (typeof assemblies)[number][];
  /** The session's history after the turn. */
  history: unknown[];
  /** How many times the tool ran. */
  toolRuns: number;
  /** What `send()` returned; undefined for a stream. */
  result?: Record<string, unknown>;
  /** Every request the fallback provider received, when the agent has one. */
  fallbackCalls: ChatMessage[][];
}

/**
 * Files {@link STATEMENTS} a day apart through one session of a new agent with one tool, clears the session's history,
 * and asks {@link QUESTION} at {@link ASK_AT} through `method`, the model answering the question's calls with `replies`.
 */
async function askWithTool(
  replies: ProviderScript['replies'],
  { method = 'send', options, budgetTokens = 1600, statements = STATEMENTS, capture, onBeforeGeneration, fallbackReplies, window, toolOutput = PAGE_MISS, memoryProvider }: {
    method?: 'send' | 'stream';
    /** The question's send options (`applicationNote`, `responseSchema`, `maxValidationRetries`). */
    options?: Record<string, unknown>;
    budgetTokens?: number;
    statements?: readonly string[];
    /** The agent's `memory.recall.capture`. */
    capture?: string;
    /** The agent's `onBeforeGeneration` hook. */
    onBeforeGeneration?: (context: { messages: ChatMessage[]; step: number }) => { messages: ChatMessage[] } | undefined;
    /** With these, the agent has an Anthropic fallback that answers them in order. */
    fallbackReplies?: ProviderScript['replies'];
    window?: number;
    toolOutput?: unknown;
    memoryProvider?: AgentOptions['memoryProvider'];
  } = {},
): Promise<AskedTurn> {
  vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: false });
  ids.next = 0;
  const k = key();
  const emb = key();
  const s = script('openai', k, { window, replies: [...statements.map(() => reply.text('Noted.')), ...replies] });
  const embeddings = script('openai', emb, { replies: [] });
  const embedCallsAtCall: number[] = [];
  s.onModelCall = () => embedCallsAtCall.push(embeddings.embedCalls);
  vi.stubEnv('OPENAI_API_KEY', emb);
  const execute = vi.fn(async () => toolOutput);
  const fb = key();
  const fallback = fallbackReplies ? script('anthropic', fb, { replies: [...fallbackReplies] }) : undefined;
  if (fallback) vi.stubEnv('ANTHROPIC_API_KEY', fb);
  const a = agent({
    runtime: 'gmi',
    provider: 'openai',
    model: 'stub-model',
    apiKey: k,
    fallbackProviders: fallback ? [{ provider: 'anthropic', model: 'claude-x' }] : [],
    tools: [pageTool(execute)],
    ...(memoryProvider ? { memoryProvider } : {}),
    personality: { conscientiousness: 0.9, openness: 0.2, emotionality: 0.2 },
    ...(onBeforeGeneration ? { onBeforeGeneration } : {}),
    cognition: {
      memory: {
        embedding: { provider: 'openai' },
        recall: { retrieval: 'dense', rerank: 'none', budget: { totalTokens: budgetTokens }, ...(capture ? { capture } : {}) },
      },
      mechanisms: false,
    },
  } as unknown as AgentOptions);
  try {
    const session = a.session('s');
    for (const [i, statement] of statements.entries()) {
      vi.setSystemTime(ASK_AT - (statements.length - i) * DAY);
      await session.send(statement);
    }
    vi.setSystemTime(ASK_AT);
    session.clear();
    assemblies.length = 0;
    let result: Record<string, unknown> | undefined;
    if (method === 'send') result = (await session.send(QUESTION, options as never)) as unknown as Record<string, unknown>;
    else await session.stream(QUESTION, options as never).text;
    expect(s.replies, 'every scripted reply was asked for').toHaveLength(0);
    return {
      ...(result ? { result } : {}),
      fallbackCalls: (fallback?.seen ?? []).map((request) => request.messages),
      calls: s.seen.slice(statements.length).map((request) => request.messages),
      embedCallsAtCall: embedCallsAtCall.slice(statements.length),
      turnAssemblies: [...assemblies],
      history: session.messages(),
      toolRuns: execute.mock.calls.length,
    };
  } finally {
    await a.close();
  }
}

/** How many messages of a request hold the application note's frame line. */
const framed = (messages: readonly ChatMessage[]): number =>
  messages.filter((message) => textPartsOf(message).some((text) => text.includes(FRAME))).length;

beforeEach(() => {
  globalLLMProviderHealth.reset();
  resetRecallLogOnce();
});
afterEach(() => {
  resetRecallLogOnce();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('GMI cognitive memory in the provider request', () => {
  it.each(['send', 'stream'] as const)(
    'places recalled memory in its own message by default through %s',
    async (method) => {
      const { question, assembly, history } = await ask(undefined, { method });
      expect(question.map((message) => message.role)).toEqual(['system', 'user', 'user']);
      expect(assembly.includedMemoryIds.length).toBeGreaterThan(0);
      expect(question[1].content).toBe(`${FRAME}\n${assembly.block}`);
      expect(question[2].content).toBe(QUESTION);
      expect(JSON.stringify(history)).not.toContain(FRAME);
    },
  );

  it('uses the same provider request when a JavaScript caller passes a retired layout key', async () => {
    const current = await ask(undefined);
    const retired = await ask('records');
    expect(retired.requests).toEqual(current.requests);
  });

  it('keeps a host application note in the current user message', async () => {
    const hostNote = 'Keep replies short.';
    const { question, assembly } = await ask(undefined, { applicationNote: hostNote });
    expect(question.map((message) => message.role)).toEqual(['system', 'user', 'user']);
    expect(question[1].content).toBe(`${FRAME}\n${assembly.block}`);
    expect(textPartsOf(question[2])).toEqual([`${FRAME}\n${hostNote}`, QUESTION]);
  });

  it('sends the guidance preamble on an empty store', async () => {
    const { question, assembly } = await ask(undefined, { statements: [] });
    expect(assembly.includedMemoryIds).toEqual([]);
    expect(question.map((message) => message.role)).toEqual(['system', 'user', 'user']);
    expect(question[1].content).toBe(`${FRAME}\n${assembly.block}`);
    expect(assembly.block).toContain('## How To Use Your Memories');
    expect(question[2].content).toBe(QUESTION);
  });

  it.each(['send', 'stream'] as const)(
    "sends a turn's memory message again, before the turn's own message, on the call after a tool round through %s",
    async (method) => {
      const { calls, embedCallsAtCall, turnAssemblies, history, toolRuns } = await askWithTool(
        [reply.tools([pageCall('c1')]), reply.text('Locker 14.')],
        { method },
      );
      expect(toolRuns).toBe(1);
      expect(calls).toHaveLength(2);
      const [first, later] = calls;
      // The first call is the one a turn with no tool round sends: memory in its own message, then the question.
      expect(first.map((message) => message.role)).toEqual(['system', 'user', 'user']);
      expect(turnAssemblies[0].includedMemoryIds.length).toBeGreaterThan(0);
      expect(first[1].content).toBe(`${FRAME}\n${turnAssemblies[0].block}`);
      expect(first[2].content).toBe(QUESTION);
      // The later call: the same system text, the same memory message and the same question, then the tool round.
      expect(later.map((message) => message.role)).toEqual(['system', 'user', 'user', 'assistant', 'tool']);
      expect(later[0]).toEqual(first[0]);
      expect(later[1]).toEqual(first[1]);
      expect(later[2]).toEqual(first[2]);
      expect(framed(later)).toBe(1);
      expect((later[3] as { tool_calls?: Array<{ id: string }> }).tool_calls?.map((call) => call.id)).toEqual(['c1']);
      expect((later[4] as { tool_call_id?: string }).tool_call_id).toBe('c1');
      expect(JSON.stringify(later[4].content)).toContain('No locker page found');
      // One recall a turn: one assembly, and no embedding request between the two model calls.
      expect(turnAssemblies).toHaveLength(1);
      expect(embedCallsAtCall).toHaveLength(2);
      expect(embedCallsAtCall[1]).toBe(embedCallsAtCall[0]);
      // Nothing of the block is kept: the session's history holds the question as the person wrote it.
      expect(JSON.stringify(history)).not.toContain(FRAME);
      expect(JSON.stringify(history)).not.toContain('## How To Use Your Memories');
    },
  );

  it('sends it once on every later call: two tool rounds, and two tool calls in one step', async () => {
    const rounds = await askWithTool([reply.tools([pageCall('c1')]), reply.tools([pageCall('c2')]), reply.text('Locker 14.')]);
    expect(rounds.calls).toHaveLength(3);
    const [first, second, third] = rounds.calls;
    expect(second.map((message) => message.role)).toEqual(['system', 'user', 'user', 'assistant', 'tool']);
    expect(third.map((message) => message.role)).toEqual(['system', 'user', 'user', 'assistant', 'tool', 'assistant', 'tool']);
    for (const later of [second, third]) {
      expect(later[1]).toEqual(first[1]);
      expect(later[2]).toEqual(first[2]);
      expect(framed(later)).toBe(1);
    }
    expect(rounds.turnAssemblies).toHaveLength(1);
    expect(new Set(rounds.embedCallsAtCall).size).toBe(1);

    const twoCalls = await askWithTool([reply.tools([pageCall('c1'), pageCall('c2')]), reply.text('Locker 14.')]);
    expect(twoCalls.toolRuns).toBe(2);
    expect(twoCalls.calls).toHaveLength(2);
    expect(twoCalls.calls[1].map((message) => message.role)).toEqual(['system', 'user', 'user', 'assistant', 'tool', 'tool']);
    expect(twoCalls.calls[1][1]).toEqual(twoCalls.calls[0][1]);
    expect(framed(twoCalls.calls[1])).toBe(1);
  });

  it("keeps a host application note in its own seat on the later call: after the tool's result, once", async () => {
    const hostNote = 'Keep replies short.';
    const { calls } = await askWithTool([reply.tools([pageCall('c1')]), reply.text('Locker 14.')], { options: { applicationNote: hostNote } });
    const [first, later] = calls;
    expect(first.map((message) => message.role)).toEqual(['system', 'user', 'user']);
    expect(textPartsOf(first[2])).toEqual([`${FRAME}\n${hostNote}`, QUESTION]);
    // The memory message stands before the turn's own message; the host's note is the last message, alone.
    expect(later.map((message) => message.role)).toEqual(['system', 'user', 'user', 'assistant', 'tool', 'user']);
    expect(later[1]).toEqual(first[1]);
    expect(textPartsOf(later[2])).toEqual([QUESTION]);
    expect(textPartsOf(later[5])).toEqual([`${FRAME}\n${hostNote}`]);
    expect(JSON.stringify(later).split(hostNote)).toHaveLength(2);
    expect(framed(later)).toBe(2);
  });

  it("sends it at the turn's own message on a repair call, with the repair prompt last", async () => {
    const { calls } = await askWithTool(
      [reply.text('Locker fourteen, I think.'), reply.text('{"locker":14}')],
      { options: { responseSchema: z.object({ locker: z.number() }), maxValidationRetries: 1 } },
    );
    expect(calls).toHaveLength(2);
    // The schema's instruction may travel as a system message of its own: the turn's messages are read without them.
    const [first, repair] = calls.map((messages) => messages.filter((message) => message.role !== 'system'));
    expect(first.map((message) => message.role)).toEqual(['user', 'user']);
    expect(String(first[0].content).startsWith(`${FRAME}\n## How To Use Your Memories`)).toBe(true);
    expect(first[1].content).toBe(QUESTION);
    expect(repair.map((message) => message.role)).toEqual(['user', 'user', 'assistant', 'user']);
    expect(repair[0]).toEqual(first[0]);
    expect(repair[1]).toEqual(first[1]);
    // The repair prompt is the newest message and carries no note.
    expect(framed(repair)).toBe(1);
    expect(textPartsOf(repair[3]).join('')).not.toContain(FRAME);
  });

  it('a turn whose block has no room sends no memory message on any call', async () => {
    const { calls, embedCallsAtCall } = await askWithTool([reply.tools([pageCall('c1')]), reply.text('Locker 14.')], { budgetTokens: 0 });
    expect(calls).toHaveLength(2);
    const [first, later] = calls;
    expect(framed(first)).toBe(0);
    expect(framed(later)).toBe(0);
    expect(later.slice(0, first.length)).toEqual(first);
    expect(later.slice(first.length).map((message) => message.role)).toEqual(['assistant', 'tool']);
    expect(embedCallsAtCall[1]).toBe(embedCallsAtCall[0]);
  });

  it('reserves the provider recall added by the runtime hook on a tight second call', async () => {
    const window = 8_000;
    const replies = [reply.tools([pageCall('c1')]), reply.text('Locker 14.')];
    const recall = 'Provider-recall.';
    const probeOutput = 'page';
    const probe = await askWithTool(replies, {
      window,
      capture: 'metadata+text',
      toolOutput: probeOutput,
      memoryProvider: { getContext: async () => ({ contextText: recall }) },
    });
    const probeCapture = probe.result?.memoryRecall as MemoryRecallCapture;
    expect(probeCapture.tokensUsed).toBeGreaterThan(100);

    // The stub model counts four characters per token. Leave space for the probe's full block plus 24 tokens,
    // then add provider recall that costs half a block. Only reserving the additional recall can shrink the block.
    const paddingTokens = window - probeCapture.budget.fixedPromptTokens! - probeCapture.tokensUsed - 24;
    const toolOutput = probeOutput + 'x'.repeat(paddingTokens * 4);
    const addedRecall = recall + 'y'.repeat(Math.floor(probeCapture.tokensUsed / 2) * 4);
    const bound = await askWithTool(replies, {
      window,
      capture: 'metadata+text',
      toolOutput,
      memoryProvider: { getContext: async () => ({ contextText: addedRecall }) },
    });

    expect(bound.calls).toHaveLength(2);
    const [first, later] = bound.calls;
    const memoryOf = (messages: ChatMessage[]) =>
      messages.flatMap(textPartsOf).find((text) => text.startsWith(`${FRAME}\n`)) ?? '';
    expect(memoryOf(first)).toBe(memoryOf(probe.calls[0]));
    expect(memoryOf(first).length).toBeGreaterThan(0);
    for (const call of bound.calls) {
      expect(call.flatMap(textPartsOf)).toContainEqual(expect.stringContaining(addedRecall));
    }
    expect(later.filter((message) => message.role === 'tool').flatMap(textPartsOf)).toContainEqual(expect.stringContaining(toolOutput));
    expect(memoryOf(later).length).toBeLessThan(memoryOf(first).length);
    const capture = bound.result?.memoryRecall as MemoryRecallCapture;
    expect(capture.budget).toMatchObject({ clampReason: 'fixed_prompt', reassembled: true });
    expect(capture.budget.fixedPromptTokens! + capture.budget.effective).toBe(window);
    expect(capture.delivery?.issueCodes).toBeUndefined();
  });

  it("a fallback hop that serves a later call is sent the memory message too, before the turn's own message", async () => {
    // The primary answers the first call with a tool call and fails the next before any output.
    const overloaded = Object.assign(new Error('overloaded'), { httpStatus: 529 });
    const { calls, fallbackCalls, embedCallsAtCall, turnAssemblies } = await askWithTool(
      [reply.tools([pageCall('c1')]), overloaded],
      { fallbackReplies: [reply.text('Locker 14.')] },
    );
    expect(calls).toHaveLength(2);
    expect(fallbackCalls).toHaveLength(1);
    // The fallback's system text may arrive as two messages: the turn's messages are read without them.
    const turnOf = (messages: ChatMessage[]) => messages.filter((message) => message.role !== 'system');
    const [first, failed] = calls.map(turnOf);
    const served = turnOf(fallbackCalls[0]);
    expect(first.map((message) => message.role)).toEqual(['user', 'user']);
    for (const later of [failed, served]) {
      expect(later.map((message) => message.role)).toEqual(['user', 'user', 'assistant', 'tool']);
      expect(textPartsOf(later[0])).toEqual(textPartsOf(first[0]));
      expect(textPartsOf(later[1])).toEqual([QUESTION]);
      expect(framed(later)).toBe(1);
    }
    // One recall for the turn, whatever hop serves its calls.
    expect(turnAssemblies).toHaveLength(1);
    expect(embedCallsAtCall[1]).toBe(embedCallsAtCall[0]);
  });

  it("the turn's record follows the answering call: the memories it was sent, or none when a hook took the block out of it", async () => {
    const control = await askWithTool([reply.tools([pageCall('c1')]), reply.text('Locker 14.')], { capture: 'metadata+text' });
    const shownIn = (result: Record<string, unknown> | undefined) =>
      ((result?.memoryShown as Array<{ source: string; text: string }> | undefined) ?? []).filter((item) => item.source === 'memory');
    // The answering call carried the block, so the record lists the memories it shows.
    expect(shownIn(control.result).length).toBeGreaterThan(0);
    expect(framed(control.calls[1])).toBe(1);

    // A hook that removes the memory message from the answering call alone.
    const stripped = await askWithTool([reply.tools([pageCall('c1')]), reply.text('Locker 14.')], {
      capture: 'metadata+text',
      onBeforeGeneration: ({ messages, step }) =>
        step === 1 ? { messages: messages.filter((message) => !textPartsOf(message).some((text) => text.startsWith(`${FRAME}\n`))) } : undefined,
    });
    expect(framed(stripped.calls[0])).toBe(1);
    expect(framed(stripped.calls[1])).toBe(0);
    expect(shownIn(stripped.result)).toEqual([]);
    // The record's counts are of the prompt the engine built, and say a hook replaced it.
    const delivery = (stripped.result?.memoryRecall as { delivery?: { memoryBlockTokens: number; promptReplacedByHook?: boolean } } | undefined)?.delivery;
    expect(delivery?.memoryBlockTokens ?? 0).toBeGreaterThan(0);
    expect(delivery?.promptReplacedByHook).toBe(true);
  });

  it('ignores the retired key on the default runtime', async () => {
    const a = agent({
      provider: 'openai',
      model: 'stub-model',
      apiKey: key(),
      memory: { recall: { layout: 'note' } },
    } as unknown as AgentOptions);
    await a.close();
  });
});
