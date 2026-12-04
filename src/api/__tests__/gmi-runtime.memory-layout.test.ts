/**
 * Capture the provider request from the real GMI session and its cognitive memory manager.
 * Only the provider and the trace ID generator are stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../core/llm/providers/implementations/OpenAIProvider', async () => ({ OpenAIProvider: (await import('./helpers/stubProviders')).stubProviderClass('openai') }));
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
import { agent, type AgentOptions } from '../agent';
import { resetRecallLogOnce } from '../../cognition/memory/retrieval/recall/log';
import type { ChatMessage } from '../../core/llm/providers/IProvider';
import { globalLLMProviderHealth } from '../../core/safety/LLMProviderHealthRegistry';
import { reply, script } from './helpers/stubProviders';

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
