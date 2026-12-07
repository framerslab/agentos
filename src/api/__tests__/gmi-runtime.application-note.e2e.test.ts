/**
 * @file gmi-runtime.application-note.e2e.test.ts
 * A host's note for one reply on a GMI session: `applicationNote` on `session.send()` and `session.stream()` of
 * `agent({ runtime: 'gmi' })` and of a souled agent on that runtime. Runs over the real agent, GMI, completion gateway,
 * prompt engine, tool orchestrator and cognitive memory; only the provider classes are stubbed
 * (helpers/stubProviders.ts), at their module boundary, and what reached the model is read from the requests the stub
 * received. The full runtime's cases (`AgentOSInput.applicationNote` through `processRequest()`) are in
 * agentos-application-note.e2e.test.ts.
 *
 * The note rides the newest user message of each request of the turn, after the application note's frame line and
 * before the person's words, and before the memory block when the turn recalled one. It never enters the system text,
 * the session's history or the traces the turn files, and it is never cut. `runtime: 'legacy'` refuses it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../core/llm/providers/implementations/OpenAIProvider', async () => ({ OpenAIProvider: (await import('./helpers/stubProviders')).stubProviderClass('openai') }));
vi.mock('../../core/llm/providers/implementations/AnthropicProvider', async () => ({ AnthropicProvider: (await import('./helpers/stubProviders')).stubProviderClass('anthropic') }));
import { agent, type AgentOptions, type AgentSession, type SessionSendOptions } from '../agent';
import { souledAgent } from '../souledAgent';
import { APPLICATION_NOTE_FRAME } from '../../core/llm/PromptEngine';
import type { ChatMessage } from '../../core/llm/providers/IProvider';
import { globalLLMProviderHealth } from '../../core/safety/LLMProviderHealthRegistry';
import { reply, script, systemTextOf } from './helpers/stubProviders';

/** A session send's options. */
type SendOptions = SessionSendOptions;
/** A session stream's options. */
type StreamOptions = NonNullable<Parameters<AgentSession['stream']>[1]>;

/** The frame line the prompt engine opens the note with. */
const FRAME = APPLICATION_NOTE_FRAME;
/** Starts every memory block (the assembler's preamble). */
const PREAMBLE_HEADING = '## How To Use Your Memories';
/** A statement a later turn recalls: it shares most of its words with WORDS_ONE, so the word-hash embedding finds it. */
const EARLIER = 'Work at the hotel front desk is slow in the afternoon, so I end up chatting with Tess when I am bored at the desk.';
/** Words of the earlier statement that only its trace holds. */
const EARLIER_MARK = 'bored at the desk';
const WORDS_ONE = 'Hey Tess! Another slow afternoon at the hotel front desk.';
const WORDS_TWO = "Still slow at the hotel front desk this afternoon, so I'm chatting with you again.";
/** The host's notes: words no person's message and no reply holds. */
const NOTE_ONE = 'The person is on a ten-minute break; keep the reply short.';
const NOTE_TWO = 'A guest is waiting at the counter; answer in one line.';

let n = 0;
const key = () => `k-gmi-application-note-${++n}`;
const base = (apiKey: string, extra: Record<string, unknown> = {}) =>
  ({ runtime: 'gmi', provider: 'openai', model: 'stub-model', apiKey, fallbackProviders: [], ...extra }) as unknown as AgentOptions;
/** An agent whose sessions share cognitive memory (no mechanisms) that embeds through OpenAI. */
const withMemory = (apiKey: string) =>
  agent(base(apiKey, { cognition: { memory: { embedding: { provider: 'openai' } }, mechanisms: false } }));
const overloaded = () => Object.assign(new Error('overloaded'), { httpStatus: 529 });
const lookupTool = (execute: (args: Record<string, unknown>) => Promise<unknown>) => ({
  name: 'lookup_desk',
  description: 'Reads how busy the hotel front desk is.',
  inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
  execute,
});

/** The options of a send with `note` as its applicationNote; none when no note is given. */
const sendOptions = (note: string | undefined): SendOptions | undefined => (note === undefined ? undefined : { applicationNote: note });
/** The options of a stream with `note` as its applicationNote; none when no note is given. */
const streamOptions = (note: string | undefined): StreamOptions | undefined => (note === undefined ? undefined : { applicationNote: note });

const METHODS = ['send', 'stream'] as const;
type Method = (typeof METHODS)[number];

/** One turn of `session` through `method`, with `note` as its applicationNote when one is given: the reply's text. */
async function turnOf(session: AgentSession, method: Method, words: string, note?: string): Promise<string> {
  if (method === 'send') return (await session.send(words, sendOptions(note))).text;
  return session.stream(words, streamOptions(note)).text;
}

/** The newest user message of a request. */
function newestUser(messages: readonly ChatMessage[]): ChatMessage {
  const users = messages.filter((message) => message.role === 'user');
  expect(users.length, 'user messages in the request').toBeGreaterThan(0);
  return users[users.length - 1];
}

/** The texts of a message: its one string, or the text of each of its text parts, in order. */
function textPartsOf(message: ChatMessage): string[] {
  const content = message.content as unknown;
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((part) =>
    part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string' ? [(part as { text: string }).text] : [],
  );
}

/** The memory block of a request: the text from the preamble heading to the end of the text part that carries it. */
function memoryBlockOf(messages: readonly ChatMessage[]): string {
  const holder = messages.flatMap(textPartsOf).find((text) => text.includes(PREAMBLE_HEADING));
  expect(holder, 'a memory block in the request').toBeDefined();
  return holder!.slice(holder!.indexOf(PREAMBLE_HEADING));
}

/** How many times `text` occurs in `within`. */
const occurrences = (within: string, text: string) => within.split(text).length - 1;
/** Tokens of a text by the prompt engine's estimate (about four characters a token). */
const tokensOf = (text: string) => Math.ceil(text.length / 4);

beforeEach(() => globalLLMProviderHealth.reset());
afterEach(() => {
  globalLLMProviderHealth.reset();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe.each(METHODS)("a host's note on a GMI session's %s()", (method) => {
  it('the newest user message holds the frame line and the note, then the words; the system text holds none of it', async () => {
    const k = key();
    const s = script('openai', k, { replies: [reply.text('Bother away.')] });
    const a = agent(base(k, { instructions: 'You are Tess, a dry-witted friend.' }));
    try {
      expect(await turnOf(a.session('s'), method, WORDS_ONE, NOTE_ONE)).toBe('Bother away.');
    } finally {
      await a.close();
    }
    expect(s.seen).toHaveLength(1);
    const request = s.seen[0].messages;
    expect(textPartsOf(newestUser(request))).toEqual([`${FRAME}\n${NOTE_ONE}`, WORDS_ONE]);
    expect(systemTextOf(request)).toContain('dry-witted');
    expect(systemTextOf(request)).not.toContain(NOTE_ONE);
    expect(occurrences(JSON.stringify(request), NOTE_ONE)).toBe(1);
  });

  it('with cognitive memory and a memory recalled: the host note and words share a message after the cognitive memory block', async () => {
    const k = key(); const emb = key();
    const s = script('openai', k, { replies: [reply.text('Noted.'), reply.text('Bother away.')] });
    script('openai', emb, { replies: [] });
    vi.stubEnv('OPENAI_API_KEY', emb);
    const a = withMemory(k);
    try {
      const session = a.session('s');
      await session.send(EARLIER);
      // What the second turn's block holds reached it through recall, not through the history.
      session.clear();
      expect(await turnOf(session, method, WORDS_ONE, NOTE_ONE)).toBe('Bother away.');
    } finally {
      await a.close();
    }
    const parts = textPartsOf(newestUser(s.seen[1].messages));
    expect(parts).toEqual([`${FRAME}\n${NOTE_ONE}`, WORDS_ONE]);
    const users = s.seen[1].messages.filter((message) => message.role === 'user');
    expect(users.at(-2)?.content).toEqual(expect.stringContaining(`${FRAME}\n${PREAMBLE_HEADING}`));
    expect(users.at(-2)?.content).toEqual(expect.stringContaining(EARLIER_MARK));
    expect(systemTextOf(s.seen[1].messages)).not.toContain(NOTE_ONE);
  });

  it("the session's messages() hold none of the note, and the next turn's request holds the first turn's words without it", async () => {
    const k = key();
    const s = script('openai', k, { replies: [reply.text('Bother away.'), reply.text('Still here.')] });
    const a = agent(base(k));
    try {
      const session = a.session('s');
      await turnOf(session, method, WORDS_ONE, NOTE_ONE);
      expect(session.messages()).toEqual([
        { role: 'user', content: WORDS_ONE },
        { role: 'assistant', content: 'Bother away.' },
      ]);
      await turnOf(session, method, WORDS_TWO, NOTE_TWO);
      expect(JSON.stringify(session.messages())).not.toContain(NOTE_ONE);
      expect(JSON.stringify(session.messages())).not.toContain(NOTE_TWO);
    } finally {
      await a.close();
    }
    const second = s.seen[1].messages;
    const earlier = second.filter((message) => message.role !== 'system').slice(0, -1);
    expect(earlier.map((message) => [message.role, message.content])).toEqual([
      ['user', WORDS_ONE],
      ['assistant', 'Bother away.'],
    ]);
    expect(JSON.stringify(second)).not.toContain(NOTE_ONE);
    expect(textPartsOf(newestUser(second))).toEqual([`${FRAME}\n${NOTE_TWO}`, WORDS_TWO]);
  });

  it('with cognitive memory on, the trace filed for the person holds their words and not the note', async () => {
    const k = key(); const emb = key();
    const s = script('openai', k, { replies: [reply.text('Bother away.'), reply.text('Still here.')] });
    script('openai', emb, { replies: [] });
    vi.stubEnv('OPENAI_API_KEY', emb);
    const a = withMemory(k);
    try {
      const session = a.session('s');
      await turnOf(session, method, WORDS_ONE, NOTE_ONE);
      // The next turn reads the filed trace through recall alone.
      session.clear();
      await session.send(WORDS_TWO);
    } finally {
      await a.close();
    }
    const block = memoryBlockOf(s.seen[1].messages);
    expect(block).toContain(WORDS_ONE);
    expect(block).not.toContain(NOTE_ONE);
    expect(JSON.stringify(s.seen[1].messages)).not.toContain(NOTE_ONE);
  });

  it('a note of "" or of whitespace alone sends the request that a turn with no option sends, byte for byte', async () => {
    const requests: string[] = [];
    for (const note of [undefined, '', '  \n ']) {
      const k = key();
      const s = script('openai', k, { replies: [reply.text('Bother away.')] });
      const a = agent(base(k));
      try {
        await turnOf(a.session('s'), method, WORDS_ONE, note);
      } finally {
        await a.close();
      }
      expect(s.seen).toHaveLength(1);
      requests.push(JSON.stringify(s.seen[0].messages));
    }
    const [none, empty, blank] = requests;
    expect(none).not.toContain(FRAME);
    expect(empty).toBe(none);
    expect(blank).toBe(none);
  });

  it('a note of about 12,000 tokens goes out whole to a model of 32,000, and whole again on the hop to a fallback of 16,000', async () => {
    const note = Array.from(
      { length: 600 },
      (_, i) => `Shift log ${String(i).padStart(3, '0')}: the night porter left the lobby lights on; the desk bell rang twice.`,
    ).join('\n');
    expect(tokensOf(note)).toBeGreaterThan(11_000);
    expect(tokensOf(note)).toBeLessThan(13_500);
    const k = key(); const fb = key();
    const first = script('openai', k, { window: 32_000, replies: [overloaded()] });
    const second = script('anthropic', fb, { window: 16_000, replies: [reply.text('Short.')] });
    vi.stubEnv('ANTHROPIC_API_KEY', fb);
    const a = agent(base(k, { fallbackProviders: [{ provider: 'anthropic', model: 'claude-x' }] }));
    try {
      expect(await turnOf(a.session('s'), method, WORDS_ONE, note)).toBe('Short.');
    } finally {
      await a.close();
    }
    expect(first.seen).toHaveLength(1);
    expect(second.seen).toHaveLength(1);
    for (const { messages } of [first.seen[0], second.seen[0]]) {
      // Whole: no line cut, no summary in its place.
      expect(textPartsOf(newestUser(messages))).toEqual([`${FRAME}\n${note}`, WORDS_ONE]);
    }
  });

  it("a turn with a tool round: the request after the tool's result carries the note too", async () => {
    const k = key();
    const s = script('openai', k, {
      replies: [reply.tools([{ id: 'c1', name: 'lookup_desk', args: { q: 'desk' } }]), reply.text('Quiet day.')],
    });
    const execute = vi.fn(async () => ({ success: true, output: { desk: 'quiet' } }));
    const a = agent(base(k, { tools: [lookupTool(execute)] }));
    try {
      expect(await turnOf(a.session('s'), method, WORDS_ONE, NOTE_ONE)).toBe('Quiet day.');
    } finally {
      await a.close();
    }
    expect(execute).toHaveBeenCalledTimes(1);
    expect(s.seen).toHaveLength(2);
    const [before, after] = s.seen.map((seen) => seen.messages);
    expect(textPartsOf(newestUser(before))).toEqual([`${FRAME}\n${NOTE_ONE}`, WORDS_ONE]);
    // After the tool's result no user message is the newest: the note is a user message of its own, at the end.
    expect(after.some((message) => message.role === 'tool')).toBe(true);
    const last = after[after.length - 1];
    expect(last.role).toBe('user');
    expect(textPartsOf(last)).toEqual([`${FRAME}\n${NOTE_ONE}`]);
    expect(occurrences(JSON.stringify(after), NOTE_ONE)).toBe(1);
  });

  it("with a memoryProvider and a tool round: the <memory_recall> message stays right before the turn's own message on both requests, and the note's own message after the tool's result comes last", async () => {
    const k = key();
    const s = script('openai', k, {
      replies: [reply.tools([{ id: 'c1', name: 'lookup_desk', args: { q: 'desk' } }]), reply.text('Quiet day.')],
    });
    const execute = vi.fn(async () => ({ success: true, output: { desk: 'quiet' } }));
    const getContext = vi.fn(async () => ({ contextText: 'likes green tea' }));
    const a = agent(base(k, { tools: [lookupTool(execute)], memoryProvider: { getContext } }));
    try {
      expect(await turnOf(a.session('s'), method, WORDS_ONE, NOTE_ONE)).toBe('Quiet day.');
    } finally {
      await a.close();
    }
    expect(getContext).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(s.seen).toHaveLength(2);
    const [before, after] = s.seen.map((seen) => seen.messages);
    const isRecall = (message: ChatMessage) =>
      message.role === 'user' && typeof message.content === 'string' && message.content.startsWith('<memory_recall>');
    // The first request: the recall is a user message of its own, right before the one that holds the note and the words.
    expect(before.filter(isRecall)).toHaveLength(1);
    const recallBefore = before.findIndex(isRecall);
    expect(recallBefore).toBe(before.length - 2);
    expect(textPartsOf(before[before.length - 1])).toEqual([`${FRAME}\n${NOTE_ONE}`, WORDS_ONE]);
    // The request after the tool's result: the recall stays before the person's words, as on a turn with no note, and
    // the note's own message follows the tool's result.
    expect(after.filter(isRecall)).toHaveLength(1);
    const recallAfter = after.findIndex(isRecall);
    expect(after.slice(recallAfter).map((message) => message.role)).toEqual(['user', 'user', 'assistant', 'tool', 'user']);
    expect(textPartsOf(after[recallAfter + 1])).toEqual([WORDS_ONE]);
    expect(textPartsOf(after[after.length - 1])).toEqual([`${FRAME}\n${NOTE_ONE}`]);
    expect(occurrences(JSON.stringify(after), NOTE_ONE)).toBe(1);
  });

  it('through a session of souledAgent() with an inline soul on the GMI runtime', async () => {
    const k = key();
    const s = script('openai', k, { replies: [reply.text('Bother away.')] });
    const a = await souledAgent({
      ...base(k),
      soul: { content: 'You are Tess, a dry-witted friend who works the hotel front desk. Talk in short lines.' },
    } as never);
    try {
      expect(await turnOf(a.session('s'), method, WORDS_ONE, NOTE_ONE)).toBe('Bother away.');
    } finally {
      await a.close();
    }
    const request = s.seen[0].messages;
    expect(textPartsOf(newestUser(request))).toEqual([`${FRAME}\n${NOTE_ONE}`, WORDS_ONE]);
    expect(systemTextOf(request)).toContain('dry-witted');
    expect(systemTextOf(request)).not.toContain(NOTE_ONE);
  });
});

describe("runtime: 'legacy' refuses a host's note on a session turn", () => {
  it.each([NOTE_ONE, '', '  \n '])(
    'a note of %j: send() rejects and stream() throws when called, naming the option and the GMI runtime, before any memory hook or model call',
    async (note) => {
      const k = key();
      const s = script('openai', k, { whole: true, replies: [reply.text('Unused.')] });
      const getContext = vi.fn(async () => null);
      const observe = vi.fn(async () => undefined);
      const a = agent({ provider: 'openai', model: 'stub-model', apiKey: k, fallbackProviders: [], memoryProvider: { getContext, observe } } as unknown as AgentOptions);
      try {
        const session = a.session('s');
        await expect(session.send(WORDS_ONE, sendOptions(note))).rejects.toThrow(/applicationNote[\s\S]*runtime: 'gmi'/);
        expect(() => session.stream(WORDS_ONE, streamOptions(note))).toThrow(/applicationNote[\s\S]*runtime: 'gmi'/);
        expect(s.seen).toEqual([]);
        expect(getContext).not.toHaveBeenCalled();
        expect(observe).not.toHaveBeenCalled();
        expect(session.messages()).toEqual([]);
      } finally {
        await a.close();
      }
    },
  );
});
