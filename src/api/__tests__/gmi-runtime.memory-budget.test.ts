/**
 * The `memory.recall` option end to end: `budget.totalTokens` sizes the memory block a GMI turn sends the model, and
 * `capture` sets what the turn records of its recall, read from the request the provider received and from the turn's
 * result. The real provider manager, completion gateway, GMI, prompt engine, memory bridge and cognitive memory manager
 * run; only the provider classes are stubbed (helpers/stubProviders.ts), and the OpenAI stub embeds with a
 * deterministic word hash, so texts that share words recall each other. Trace ids, the clock and the persona id (a
 * named agent's) are fixed, so two agents fed the same statements send the same block. The construction rules are read from what `agent()` throws and
 * from the `memory.recall.*` lines it writes, on the GMI path and on the default runtime.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import { z } from 'zod';
vi.mock('../../core/llm/providers/implementations/OpenAIProvider', async () => ({ OpenAIProvider: (await import('./helpers/stubProviders')).stubProviderClass('openai') }));
vi.mock('../../core/llm/providers/implementations/AnthropicProvider', async () => ({ AnthropicProvider: (await import('./helpers/stubProviders')).stubProviderClass('anthropic') }));
// Trace ids from a counter that each agent starts again: the block lists the ids of the traces in focus.
const ids = vi.hoisted(() => ({ next: 0 }));
vi.mock('../../cognition/memory/core/util/crossPlatformCrypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../cognition/memory/core/util/crossPlatformCrypto')>();
  return { ...actual, uuid: () => `trace-${String(++ids.next).padStart(4, '0')}` };
});
import { agent, type AgentOptions } from '../agent';
import { reply, script, systemTextOf, type ProviderScript } from './helpers/stubProviders';
import { globalLLMProviderHealth } from '../../core/safety/LLMProviderHealthRegistry';
import { resetLoggerFactory, setLogger } from '../../core/logging/loggerFactory';
import type { ChatMessage } from '../../core/llm/providers/IProvider';
import type { MemoryRecallCapture } from '../../cognition/memory/retrieval/recall/capture';
import { DEFAULT_RECALL_BUDGET_TOKENS } from '../../cognition/memory/retrieval/recall/budget';

let n = 0;
const key = () => `k-memory-budget-${++n}`;

/** Starts every memory block (the assembler's preamble). */
const PREAMBLE_HEADING = '## How To Use Your Memories';
/** The line a response schema's instruction gives the schema under, when the request's system text carries it. */
const SCHEMA_LINE = 'The JSON MUST conform to this JSON Schema:';

function textOf(message: ChatMessage): string {
  const content = message.content as unknown;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text : ''))
      .join('\n');
  }
  return '';
}

/** The texts of a message: its one string, or the text of each of its text parts. */
function textPartsOf(message: ChatMessage): string[] {
  const content = message.content as unknown;
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((part) => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string' ? [(part as { text: string }).text] : []));
}

/** The memory block of the provider request `call`: the text from the preamble heading to the end of the text part that carries it. */
function memoryBlockOf(s: ProviderScript, call: number): string {
  const request = s.seen[call];
  expect(request, `model call ${call}`).toBeDefined();
  const holders = request.messages.map(textOf).filter((text) => text.includes(PREAMBLE_HEADING));
  expect(holders, 'messages that carry the memory block').toHaveLength(1);
  // The block travels in a text part of its own, before the person's words: it runs to the end of that part.
  const text = request.messages.flatMap(textPartsOf).find((part) => part.includes(PREAMBLE_HEADING)) ?? holders[0];
  return text.slice(text.indexOf(PREAMBLE_HEADING));
}

/** Tokens of a text by the assembler's estimate (about four characters a token). */
const tokensOf = (text: string) => Math.ceil(text.length / 4);

const logged: Record<string, unknown>[] = [];
/** The lines written with the event `name`. */
const events = (name: string) => logged.filter((line) => line.event === name);

beforeEach(() => {
  globalLLMProviderHealth.reset();
  logged.length = 0;
  setLogger(pino({ level: 'debug', base: undefined }, { write(line: string) { logged.push(JSON.parse(line)); } }));
});
afterEach(() => {
  resetLoggerFactory();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const STATEMENTS = Array.from(
  { length: 12 },
  (_, i) =>
    `Harbor ferry note ${i}: the island ferry leaves pier ${i + 3} at ${6 + i}:15 and the ticket desk for that pier opens forty minutes before, beside the blue kiosk with the tide table.`,
);
const QUESTION = 'Which pier does the island harbor ferry leave from?';

type Recall = { budget?: { totalTokens?: number }; capture?: 'off' | 'metadata' | 'metadata+stream'; retrieval?: 'dense' | 'hybrid'; rerank?: 'none' };
/** What a memory with no recall setting ran while the default budget was 1,600 tokens, written out as a setting. */
const EARLIER_DEFAULTS: Recall = { retrieval: 'dense', rerank: 'none', budget: { totalTokens: 1600 } };
/**
 * An agent whose sessions share cognitive memory (no mechanisms) that embeds through OpenAI, with the given recall
 * setting. Named, so its persona id is the same for every agent built here.
 */
const withRecall = (apiKey: string, recall?: Recall, extra: Partial<AgentOptions> = {}) =>
  agent({
    runtime: 'gmi',
    name: 'Harbor',
    provider: 'openai',
    model: 'stub-model',
    apiKey,
    fallbackProviders: [],
    cognition: { memory: { embedding: { provider: 'openai' }, ...(recall ? { recall } : {}) }, mechanisms: false },
    ...extra,
  } as unknown as AgentOptions);

/**
 * Files the statements through the session's own sends, clears the history, asks (through `send()`, or `stream()`),
 * and returns the last request's memory block ('' when it carries none), the turn's text and its recall record.
 * `answer` is what the model replies to the question: a reply, or an error the provider throws.
 */
async function ask(recall?: Recall, via: 'send' | 'stream' = 'send', answer: ProviderScript['replies'][number] = reply.text('Pier 3.')) {
  ids.next = 0;
  const k = key(); const emb = key();
  const s = script('openai', k, { replies: [...STATEMENTS.map(() => reply.text('Noted.')), answer] });
  script('openai', emb, { replies: [] });
  vi.stubEnv('OPENAI_API_KEY', emb);
  const a = withRecall(k, recall);
  try {
    const session = a.session('s');
    for (const statement of STATEMENTS) await session.send(statement);
    session.clear();
    let text: string;
    let memoryRecall: MemoryRecallCapture | undefined;
    if (via === 'send') {
      const result = await session.send(QUESTION);
      text = result.text;
      memoryRecall = result.memoryRecall;
    } else {
      const result = session.stream(QUESTION);
      text = await result.text;
      memoryRecall = await (result as { memoryRecall?: Promise<MemoryRecallCapture | undefined> }).memoryRecall;
    }
    const request = s.seen[STATEMENTS.length];
    expect(request, 'the question reached the model').toBeDefined();
    const hasBlock = request.messages.map(textOf).some((message) => message.includes(PREAMBLE_HEADING));
    return { block: hasBlock ? memoryBlockOf(s, STATEMENTS.length) : '', text, memoryRecall };
  } finally {
    await a.close();
  }
}

describe("agent({ runtime: 'gmi' }) memory.recall.budget and capture", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: false });
    vi.setSystemTime(Date.UTC(2026, 10, 10, 12, 0, 0));
  });

  it('with no recall setting the block is the one the default budget sends as a setting, byte for byte', async () => {
    const unset = await ask();
    const explicit = await ask({ budget: { totalTokens: DEFAULT_RECALL_BUDGET_TOKENS } });
    expect(unset.block.length).toBeGreaterThan(0);
    expect(explicit.block).toBe(unset.block);
    expect(unset.memoryRecall?.budget).toMatchObject({ requested: DEFAULT_RECALL_BUDGET_TOKENS });
    expect(explicit.memoryRecall?.budget).toMatchObject({ requested: DEFAULT_RECALL_BUDGET_TOKENS });
  });

  it('the earlier defaults as a setting send the block a budget of 1600 alone sends, byte for byte', async () => {
    const budgetAlone = await ask({ budget: { totalTokens: 1600 } });
    const explicit = await ask(EARLIER_DEFAULTS);
    expect(explicit.block.length).toBeGreaterThan(0);
    expect(explicit.block).toBe(budgetAlone.block);
    expect(tokensOf(explicit.block)).toBeLessThanOrEqual(1600);
    expect(budgetAlone.memoryRecall?.budget).toMatchObject({ requested: 1600 });
    expect(explicit.memoryRecall?.budget).toMatchObject({ requested: 1600 });
    expect(explicit.memoryRecall).toMatchObject({ retrieval: 'dense', reranker: { provider: 'none', reason: 'none_configured' } });
  });

  it('budget.totalTokens sizes the whole block, preamble included', async () => {
    const small = await ask({ budget: { totalTokens: 500 } });
    expect(small.block).toContain(PREAMBLE_HEADING);
    expect(tokensOf(small.block)).toBeLessThanOrEqual(500);
    expect(small.memoryRecall?.budget.requested).toBe(500);
    expect(small.memoryRecall?.tokensUsed).toBeLessThanOrEqual(500);
    expect(small.memoryRecall?.candidates.some((c) => c.outcome === 'left_out')).toBe(true);
    const large = await ask({ budget: { totalTokens: 3000 } });
    expect(large.memoryRecall?.budget.requested).toBe(3000);
    expect(tokensOf(large.block)).toBeGreaterThan(tokensOf(small.block));
    expect(small.block).not.toContain('…[cut]');
  });

  it('a budget of 0 sends no block, records every candidate left out for the budget, and the turn answers', async () => {
    const none = await ask({ budget: { totalTokens: 0 } });
    expect(none.block).toBe('');
    expect(none.text).toBe('Pier 3.');
    expect(none.memoryRecall?.budget.requested).toBe(0);
    expect(none.memoryRecall?.candidates.length).toBeGreaterThan(0);
    for (const c of none.memoryRecall!.candidates) expect(c).toMatchObject({ outcome: 'left_out', reason: 'budget' });
  });

  it("capture 'off' computes no record and sends the same block", async () => {
    const off = await ask({ capture: 'off' });
    const on = await ask({ capture: 'metadata' });
    expect(off.memoryRecall).toBeUndefined();
    expect(on.memoryRecall?.version).toBe('memory-recall-capture/1');
    expect(off.block.length).toBeGreaterThan(0);
    expect(off.block).toBe(on.block);
  });

  it("stream(): memoryRecall settles with the record under 'metadata' and undefined under 'off'", async () => {
    const on = await ask({ ...EARLIER_DEFAULTS, capture: 'metadata' }, 'stream');
    expect(on.text).toBe('Pier 3.');
    expect(on.memoryRecall?.version).toBe('memory-recall-capture/1');
    expect(on.memoryRecall?.budget.requested).toBe(1600);
    const off = await ask({ ...EARLIER_DEFAULTS, capture: 'off' }, 'stream');
    expect(off.text).toBe('Pier 3.');
    expect(off.memoryRecall).toBeUndefined();
    expect(off.block).toBe(on.block);
  });

  it('stream(): a turn whose model call fails after its memory assembly still settles memoryRecall with the record', async () => {
    const failed = await ask({ ...EARLIER_DEFAULTS, capture: 'metadata' }, 'stream', Object.assign(new Error('bad request'), { httpStatus: 400 }));
    expect(failed.block).toContain(PREAMBLE_HEADING);
    expect(failed.text).toBe('');
    expect(failed.memoryRecall?.version).toBe('memory-recall-capture/1');
    expect(failed.memoryRecall?.budget.requested).toBe(1600);
    expect(failed.memoryRecall?.candidates.length).toBeGreaterThan(0);
    const off = await ask({ capture: 'off' }, 'stream', Object.assign(new Error('bad request'), { httpStatus: 400 }));
    expect(off.memoryRecall).toBeUndefined();
  });

  it('the record names the embedding model the memory was built with', async () => {
    const turn = await ask();
    expect(turn.memoryRecall?.embedder).toEqual({ provider: 'openai', model: expect.any(String) });
    expect(turn.memoryRecall!.embedder!.model.length).toBeGreaterThan(0);
  });

  it.each([
    [{ budget: { totalTokens: -1 } }, 'memory.recall.budget.totalTokens'],
    [{ budget: { totalTokens: Number.NaN } }, 'memory.recall.budget.totalTokens'],
    [{ budget: { totalTokens: 12.5 } }, 'memory.recall.budget.totalTokens'],
    [{ budget: { totalTokens: Number.POSITIVE_INFINITY } }, 'memory.recall.budget.totalTokens'],
    [{ capture: 'everything' }, 'memory.recall.capture'],
    // A JavaScript caller's setting of the wrong shape: the setting itself, or its budget, not an object.
    ['off', 'memory.recall must be an object'],
    [{ budget: 2400 }, 'memory.recall.budget must be an object'],
  ])('rejects %j at construction, naming the field', (recall, field) => {
    expect(() => withRecall(key(), recall as unknown as Recall)).toThrow(field);
    expect(events('memory.recall.option_rejected')).toEqual([expect.objectContaining({ reason: 'invalid_value' })]);
  });

  it('with cognitive memory off and no memoryProvider.getContext, memory.recall.budget.totalTokens is applied nowhere: one option_ignored line', async () => {
    const k = key();
    script('openai', k, { replies: [] });
    const a = agent({
      runtime: 'gmi', provider: 'openai', model: 'stub-model', apiKey: k, fallbackProviders: [],
      memory: { recall: { budget: { totalTokens: 700 } } }, cognition: { memory: false },
    } as unknown as AgentOptions);
    expect(events('memory.recall.option_ignored')).toEqual([expect.objectContaining({ option: 'recall_budget' })]);
    await a.close();
  });

  it('memoryProviderOptions.tokenBudget is not applied when cognitive memory supplies the block: one option_ignored line', async () => {
    const k = key();
    script('openai', k, { replies: [] });
    const a = agent({
      runtime: 'gmi', provider: 'openai', model: 'stub-model', apiKey: k, fallbackProviders: [],
      memoryProviderOptions: { tokenBudget: 9000 },
      cognition: { memory: { embedding: { provider: 'openai' } }, mechanisms: false },
    } as unknown as AgentOptions);
    expect(events('memory.recall.option_ignored')).toEqual([expect.objectContaining({ option: 'token_budget' })]);
    await a.close();
  });

  it("with cognitive memory off, memory.recall.budget.totalTokens is the memory provider's tokenBudget, and capture is refused", async () => {
    const seen: number[] = [];
    const provider = { getContext: async (_text: string, o: { tokenBudget: number }) => { seen.push(o.tokenBudget); return { contextText: 'A remembered line.' }; } };
    const k = key();
    script('openai', k, { replies: [reply.text('ok')] });
    const a = agent({
      runtime: 'gmi', provider: 'openai', model: 'stub-model', apiKey: k, fallbackProviders: [],
      memoryProvider: provider, memory: { recall: { budget: { totalTokens: 700 } } }, cognition: { memory: false },
    } as unknown as AgentOptions);
    try {
      await a.session('s').send('hi');
    } finally {
      await a.close();
    }
    expect(seen).toEqual([700]);
    expect(() => agent({
      runtime: 'gmi', provider: 'openai', model: 'stub-model', apiKey: key(), fallbackProviders: [],
      memory: { recall: { capture: 'metadata' } }, cognition: { memory: false },
    } as unknown as AgentOptions)).toThrow(/memory\.recall\.capture.*runtime: 'gmi'/s);
    expect(events('memory.recall.option_rejected')).toEqual([expect.objectContaining({ option: 'capture', reason: 'unsupported_runtime' })]);
  });
});

describe('agent() on the default runtime', () => {
  const provider = (seen: number[]) => ({
    getContext: async (_text: string, o: { tokenBudget: number }) => {
      seen.push(o.tokenBudget);
      return { contextText: 'A remembered line.' };
    },
  });

  it("memory.recall.budget.totalTokens becomes the provider's tokenBudget when memoryProviderOptions.tokenBudget is unset, with no warning that memory settings are not applied", async () => {
    const k = key(); const seen: number[] = [];
    script('openai', k, { whole: true, replies: [reply.text('ok')] });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const a = agent({
      provider: 'openai', model: 'stub-model', apiKey: k, fallbackProviders: [],
      memoryProvider: provider(seen), memory: { recall: { budget: { totalTokens: 900 } } },
    } as unknown as AgentOptions);
    await a.session('s').send('hi');
    expect(seen).toEqual([900]);
    const warned = warn.mock.calls.map((args) => args.map(String).join(' '));
    expect(warned.filter((line) => line.includes('memory settings'))).toEqual([]);
    expect(events('memory.recall.option_ignored')).toEqual([]);
  });

  it('memory.recall.budget.totalTokens with no memoryProvider.getContext to read it is applied nowhere: one option_ignored line', () => {
    agent({ provider: 'openai', model: 'stub-model', apiKey: key(), memory: { recall: { budget: { totalTokens: 900 } } } } as unknown as AgentOptions);
    expect(events('memory.recall.option_ignored')).toEqual([expect.objectContaining({ option: 'recall_budget' })]);
  });

  it('two different budgets are rejected at construction, naming both', () => {
    expect(() => agent({
      provider: 'openai', model: 'stub-model', apiKey: key(),
      memoryProvider: provider([]), memoryProviderOptions: { tokenBudget: 2000 }, memory: { recall: { budget: { totalTokens: 900 } } },
    } as unknown as AgentOptions)).toThrow(/memory\.recall\.budget\.totalTokens.*memoryProviderOptions\.tokenBudget/s);
    expect(events('memory.recall.option_rejected')).toEqual([expect.objectContaining({ option: 'budget.totalTokens', reason: 'conflict' })]);
  });

  it('capture is rejected on the default runtime: the provider is not the cognitive assembler', () => {
    expect(() => agent({ provider: 'openai', model: 'stub-model', apiKey: key(), memory: { recall: { capture: 'metadata' } } } as unknown as AgentOptions))
      .toThrow(/memory\.recall\.capture.*runtime: 'gmi'/s);
    expect(events('memory.recall.option_rejected')).toEqual([expect.objectContaining({ option: 'capture', reason: 'unsupported_runtime' })]);
  });
});

describe("agent({ runtime: 'gmi' }) memory.recall beside the other memory options", () => {
  it("'metadata+stream' on a session records what 'metadata' records; the session's stream carries no memory part", async () => {
    const k = key(); const emb = key();
    script('openai', k, { replies: [reply.text('Noted.'), reply.text('Pier 3.')] });
    script('openai', emb, { replies: [] });
    vi.stubEnv('OPENAI_API_KEY', emb);
    const a = withRecall(k, { capture: 'metadata+stream' });
    try {
      const session = a.session('s');
      await session.send(STATEMENTS[0]);
      const result = session.stream(QUESTION);
      const types: string[] = [];
      for await (const part of result.fullStream) types.push(part.type);
      expect(new Set(types)).toEqual(new Set(['text']));
      const record = await (result as { memoryRecall?: Promise<MemoryRecallCapture | undefined> }).memoryRecall;
      expect(record?.version).toBe('memory-recall-capture/1');
      expect(record?.candidates.length).toBeGreaterThan(0);
    } finally {
      await a.close();
    }
  });

  it('memory.recall beside a cognition.memory of its own is not applied: one option_ignored line names it', async () => {
    const k = key();
    script('openai', k, { replies: [] });
    const a = agent({
      runtime: 'gmi', provider: 'openai', model: 'stub-model', apiKey: k, fallbackProviders: [],
      memory: { recall: { budget: { totalTokens: 500 } } },
      cognition: { memory: { embedding: { provider: 'openai' } }, mechanisms: false },
    } as unknown as AgentOptions);
    expect(events('memory.recall.option_ignored')).toEqual([expect.objectContaining({ option: 'memory_recall' })]);
    await a.close();
  });

  it("memory.recall inside the cognition's own memory is applied, and writes no option_ignored line", async () => {
    const k = key();
    script('openai', k, { replies: [] });
    const a = agent({
      runtime: 'gmi', provider: 'openai', model: 'stub-model', apiKey: k, fallbackProviders: [],
      cognition: { memory: { embedding: { provider: 'openai' }, recall: { budget: { totalTokens: 500 } } }, mechanisms: false },
    } as unknown as AgentOptions);
    expect(events('memory.recall.option_ignored')).toEqual([]);
    await a.close();
  });

  it('memory: null is memory off, as everywhere else in the agent: memoryProviderOptions.tokenBudget is not reported beside cognitive memory', async () => {
    const k = key();
    script('openai', k, { replies: [] });
    const a = agent({
      runtime: 'gmi', provider: 'openai', model: 'stub-model', apiKey: k, fallbackProviders: [],
      memory: null, memoryProviderOptions: { tokenBudget: 900 },
    } as unknown as AgentOptions);
    expect(events('memory.recall.option_ignored')).toEqual([]);
    await a.close();
  });
});

describe("agent({ runtime: 'gmi' }) memory budget across a fallback hop", () => {
  const overloaded = () => Object.assign(new Error('overloaded'), { httpStatus: 529 });

  /** The block in a provider request: from the preamble heading to the end of the text part that carries it; '' when none. */
  function blockIn(request: ProviderScript['seen'][number] | undefined): string {
    expect(request, 'the model call').toBeDefined();
    const holder = request!.messages.flatMap(textPartsOf).find((text) => text.includes(PREAMBLE_HEADING));
    if (!holder) return '';
    return holder.slice(holder.indexOf(PREAMBLE_HEADING));
  }

  /**
   * Files the statements through the primary, clears the history, and asks. With `fail`, the primary fails before
   * any output on the question and the Anthropic fallback serves it. Returns the question's result, the embedding
   * calls the question made, and both scripts.
   */
  async function turn(o: { primaryWindow: number; fallbackWindow: number; fail: boolean }) {
    ids.next = 0;
    const k = key(); const fb = key(); const emb = key();
    const primary = script('openai', k, { window: o.primaryWindow, replies: [...STATEMENTS.map(() => reply.text('Noted.')), o.fail ? overloaded() : reply.text('Pier 3.')] });
    const fallback = script('anthropic', fb, { window: o.fallbackWindow, replies: [reply.text('Pier 3.')] });
    const embedder = script('openai', emb, { replies: [] });
    vi.stubEnv('OPENAI_API_KEY', emb);
    vi.stubEnv('ANTHROPIC_API_KEY', fb);
    const a = agent({
      runtime: 'gmi', name: 'Harbor', provider: 'openai', model: 'stub-model', apiKey: k,
      fallbackProviders: [{ provider: 'anthropic', model: 'claude-x' }],
      // The 1,600-token selection: the 3,000-token model's share of 600 is under the block it fills.
      cognition: { memory: { embedding: { provider: 'openai' }, recall: EARLIER_DEFAULTS }, mechanisms: false },
    } as unknown as AgentOptions);
    try {
      const session = a.session('s');
      for (const statement of STATEMENTS) await session.send(statement);
      session.clear();
      logged.length = 0;
      const before = embedder.embedCalls;
      const result = await session.send(QUESTION);
      return { result, embedCalls: embedder.embedCalls - before, primary, fallback };
    } finally {
      await a.close();
    }
  }

  it("the fallback hop's block is re-rendered at that hop's share from the turn's one recall", async () => {
    const control = await turn({ primaryWindow: 128_000, fallbackWindow: 3_000, fail: false });
    expect(control.result.provider).toBe('openai');
    expect(control.result.memoryRecall!.budget).toMatchObject({ requested: 1600, effective: 1600, hop: 0 });
    expect(control.result.memoryRecall!.budget.reassembled).toBeUndefined();
    // What reached the serving model: PromptEngine's count of the block, and no other context on this agent.
    expect(control.result.memoryRecall!.delivery).toEqual({ memoryBlockTokens: expect.any(Number) });
    expect(control.result.memoryRecall!.delivery!.memoryBlockTokens).toBeGreaterThan(600);
    expect(events('memory.recall.budget_clamped')).toEqual([]);

    const fell = await turn({ primaryWindow: 128_000, fallbackWindow: 3_000, fail: true });
    expect(fell.result.provider).toBe('anthropic');
    // The re-render embeds nothing: the turn made the embedding calls a turn on one model makes.
    expect(fell.embedCalls).toBe(control.embedCalls);
    expect(fell.result.memoryRecall!.budget).toMatchObject({ requested: 1600, effective: 600, clampReason: 'prompt_share', promptShareTokens: 600, otherContextTokens: 0, hop: 1, reassembled: true });
    expect(fell.result.memoryRecall!.tokensUsed).toBeLessThanOrEqual(600);
    // The record's delivery is the fallback hop's: the re-rendered block as PromptEngine counted it for that model.
    expect(fell.result.memoryRecall!.delivery).toEqual({ memoryBlockTokens: expect.any(Number) });
    expect(fell.result.memoryRecall!.delivery!.memoryBlockTokens).toBeGreaterThan(0);
    expect(fell.result.memoryRecall!.delivery!.memoryBlockTokens).toBeLessThanOrEqual(600);
    // The failed primary hop was sent the first rendering; the fallback, the re-render.
    expect(tokensOf(blockIn(fell.primary.seen.at(-1)))).toBeGreaterThan(600);
    const block = blockIn(fell.fallback.seen[0]);
    expect(block).toContain(PREAMBLE_HEADING);
    expect(tokensOf(block)).toBeLessThanOrEqual(600);
    expect(block).not.toContain('…[cut]');
    expect(events('memory.recall.budget_clamped')).toEqual([expect.objectContaining({ requested: 1600, effective: 600, hop: 1, reason: 'prompt_share' })]);
  });

  it("a fallback whose share holds the block serves the turn's first rendering, and the record names it, not the failed hop's re-render", async () => {
    const fell = await turn({ primaryWindow: 3_000, fallbackWindow: 128_000, fail: true });
    expect(fell.result.provider).toBe('anthropic');
    const record = fell.result.memoryRecall!;
    expect(record.budget).toMatchObject({ requested: 1600, effective: 1600, promptShareTokens: 25_600, hop: 1 });
    expect(record.budget.reassembled).toBeUndefined();
    expect(record.budget.clampReason).toBeUndefined();
    // The primary hop, which failed, was sent the re-render at 600; the fallback that served, the first rendering.
    expect(tokensOf(blockIn(fell.primary.seen.at(-1)))).toBeLessThanOrEqual(600);
    const served = blockIn(fell.fallback.seen[0]);
    expect(tokensOf(served)).toBeGreaterThan(600);
    expect(record.tokensUsed).toBeGreaterThan(600);
    expect(record.delivery).toEqual({ memoryBlockTokens: expect.any(Number) });
    expect(record.delivery!.memoryBlockTokens).toBeGreaterThan(0);
    expect(events('memory.recall.budget_clamped')).toEqual([expect.objectContaining({ requested: 1600, effective: 600, hop: 0, reason: 'prompt_share' })]);
  });
});

describe("agent({ runtime: 'gmi' }) memory budget beside a response schema the prompt carries", () => {
  it("the schema's instruction is one of the prompt's fixed parts: the block is sized beside it, and the request fits the model's context", async () => {
    ids.next = 0;
    const WINDOW = 8_000;
    // PromptEngine's estimate on a Claude model id: 4.2 characters a token.
    const engineTokensOf = (text: string) => Math.ceil(text.length / 4.2);
    // Claude Sonnet 5.5 takes a schema with a record in no payload, so the request carries it in a system message of
    // its own, written after PromptEngine built the prompt. A hundred named fields make that message a long one.
    const logShape: Record<string, z.ZodOptional<z.ZodString>> = {};
    for (let i = 0; i < 100; i += 1) logShape[`harbor_log_entry_for_crossing_${i}`] = z.string().optional();
    const schema = z.object({ pier: z.string(), crossings: z.record(z.string(), z.number()) }).extend(logShape);
    const answer = '{"pier":"Pier 3","crossings":{"morning":2}}';
    const k = key(); const emb = key();
    const s = script('anthropic', k, { window: WINDOW, replies: [...STATEMENTS.map(() => reply.text('Noted.')), reply.text(answer), reply.text(answer)] });
    script('openai', emb, { replies: [] });
    vi.stubEnv('OPENAI_API_KEY', emb);
    const a = agent({
      runtime: 'gmi',
      name: 'Harbor',
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      apiKey: k,
      fallbackProviders: [],
      cognition: { memory: { embedding: { provider: 'openai' } }, mechanisms: false },
    } as unknown as AgentOptions);
    try {
      const session = a.session('s');
      for (const statement of STATEMENTS) await session.send(statement);
      // A short question first, to read how many tokens the system text takes with the schema's instruction in it.
      session.clear();
      await session.send(QUESTION, { responseSchema: schema, schemaName: 'crossing_report' });
      const systemText = systemTextOf(s.seen[STATEMENTS.length].messages);
      expect(systemText).toContain(SCHEMA_LINE);
      expect(systemText).toContain('harbor_log_entry_for_crossing_99');
      const systemTokens = engineTokensOf(systemText);
      expect(systemTokens, 'the system text with the schema instruction').toBeGreaterThan(1_000);
      expect(systemTokens).toBeLessThan(WINDOW - 2_000);

      // A question that, with that system text, leaves about 600 tokens of the model's context: less than the 1,600
      // its retrieved-context share holds, and less than the block the twelve notes fill.
      const filler = Array.from({ length: 400 }, (_, i) => `Background paragraph ${i}: the island ferry leaves its pier and the ticket desk opens before each crossing.`).join(' ');
      const question = `${QUESTION} ${filler}`.slice(0, Math.floor((WINDOW - systemTokens - 600) * 4.2));
      session.clear();
      logged.length = 0;
      const result = await session.send(question, { responseSchema: schema, schemaName: 'crossing_report' });
      expect(result.object).toEqual({ pier: 'Pier 3', crossings: { morning: 2 } });

      // The request the model received fits its context, by PromptEngine's estimate of each text it carries.
      const request = s.seen[STATEMENTS.length + 1];
      expect(request, 'the question reached the model').toBeDefined();
      expect(systemTextOf(request.messages)).toContain('harbor_log_entry_for_crossing_99');
      const block = memoryBlockOf(s, STATEMENTS.length + 1);
      const sent = request.messages.flatMap(textPartsOf).reduce((sum, text) => sum + engineTokensOf(text), 0);
      expect(sent, `the request, its memory block ${engineTokensOf(block)} tokens`).toBeLessThanOrEqual(WINDOW);

      // The record counts the instruction among the fixed parts, and the block's budget is what they leave.
      const budget = result.memoryRecall!.budget;
      expect(budget).toMatchObject({ requested: DEFAULT_RECALL_BUDGET_TOKENS, clampReason: 'fixed_prompt', promptShareTokens: 1600, otherContextTokens: 0, hop: 0, reassembled: true });
      expect(budget.fixedPromptTokens).toBeGreaterThanOrEqual(engineTokensOf(systemTextOf(request.messages)) + engineTokensOf(question));
      expect(budget.effective).toBe(WINDOW - budget.fixedPromptTokens!);
      // PromptEngine counts a Claude model id's tokens longer than the assembler's, so the bound is not divided.
      expect(budget.blockTokenRate).toBeUndefined();
      expect(budget.effective).toBeGreaterThan(300);
      expect(tokensOf(block)).toBeLessThanOrEqual(budget.effective);
      expect(events('memory.recall.budget_clamped')).toEqual([expect.objectContaining({ requested: DEFAULT_RECALL_BUDGET_TOKENS, hop: 0, reason: 'fixed_prompt' })]);
    } finally {
      await a.close();
    }
  });
});

describe("agent({ runtime: 'gmi' }) memory budget beside a response schema the request's payload carries", () => {
  it("the schema's payload is one of the request's fixed parts: the block is sized beside it, and the request fits the model's context", async () => {
    ids.next = 0;
    const WINDOW = 8_000;
    // On this model id PromptEngine counts four characters a token, as the assembler does.
    const engineTokensOf = (text: string) => Math.ceil(text.length / 4);
    // OpenAI takes this schema as a strict `json_schema` payload, so no message of the prompt carries it: it travels
    // beside the prompt, as tool schemas do. A hundred named fields make that payload a long one.
    const logShape: Record<string, z.ZodOptional<z.ZodString>> = {};
    for (let i = 0; i < 100; i += 1) logShape[`harbor_log_entry_for_crossing_${i}`] = z.string().optional();
    const schema = z.object({ pier: z.string() }).extend(logShape);
    const answer = '{"pier":"Pier 3"}';
    const k = key(); const emb = key();
    const s = script('openai', k, { window: WINDOW, replies: [...STATEMENTS.map(() => reply.text('Noted.')), reply.text(answer), reply.text(answer)] });
    script('openai', emb, { replies: [] });
    vi.stubEnv('OPENAI_API_KEY', emb);
    const a = withRecall(k);
    /** The schema payload of a request, as the provider received it, and PromptEngine's estimate of its JSON. */
    const payloadOf = (call: number) => {
      const format = s.seen[call]?.options.responseFormat as { type?: string } | undefined;
      return { format, tokens: format ? engineTokensOf(JSON.stringify(format)) : 0 };
    };
    try {
      const session = a.session('s');
      for (const statement of STATEMENTS) await session.send(statement);
      // A short question first, to read how many tokens the system text and the schema's payload take.
      session.clear();
      await session.send(QUESTION, { responseSchema: schema, schemaName: 'crossing_report' });
      const first = payloadOf(STATEMENTS.length);
      expect(first.format, 'the schema payload of the request').toMatchObject({ type: 'json_schema' });
      expect(JSON.stringify(first.format)).toContain('harbor_log_entry_for_crossing_99');
      expect(first.tokens, 'the schema payload').toBeGreaterThan(1_500);
      const systemTokens = engineTokensOf(systemTextOf(s.seen[STATEMENTS.length].messages));
      expect(systemTokens + first.tokens).toBeLessThan(WINDOW - 2_000);

      // A question that, with that system text and that payload, leaves about 700 tokens of the model's context: less
      // than the 1,600 its retrieved-context share holds, and less than the block the twelve notes fill.
      const filler = Array.from({ length: 400 }, (_, i) => `Background paragraph ${i}: the island ferry leaves its pier and the ticket desk opens before each crossing.`).join(' ');
      const question = `${QUESTION} ${filler}`.slice(0, (WINDOW - systemTokens - first.tokens - 700) * 4);
      session.clear();
      logged.length = 0;
      const result = await session.send(question, { responseSchema: schema, schemaName: 'crossing_report' });
      expect(result.object).toEqual({ pier: 'Pier 3' });

      // The request the model received fits its context: each text it carries and the schema's payload, by
      // PromptEngine's estimate.
      const request = s.seen[STATEMENTS.length + 1];
      expect(request, 'the question reached the model').toBeDefined();
      const payload = payloadOf(STATEMENTS.length + 1);
      expect(payload.format).toEqual(first.format);
      const block = memoryBlockOf(s, STATEMENTS.length + 1);
      const texts = request.messages.flatMap(textPartsOf).reduce((sum, text) => sum + engineTokensOf(text), 0);
      const budget = result.memoryRecall!.budget;
      expect(
        texts + payload.tokens,
        `the request: ${texts} tokens of text, its memory block ${engineTokensOf(block)} of them, and a schema payload of ${payload.tokens}; the fixed parts were counted as ${budget.fixedPromptTokens}`,
      ).toBeLessThanOrEqual(WINDOW);

      // The record counts the payload among the fixed parts, and the block's budget is what they leave.
      expect(budget).toMatchObject({ requested: DEFAULT_RECALL_BUDGET_TOKENS, clampReason: 'fixed_prompt', promptShareTokens: 1600, otherContextTokens: 0, hop: 0, reassembled: true });
      expect(budget.fixedPromptTokens).toBeGreaterThanOrEqual(engineTokensOf(systemTextOf(request.messages)) + engineTokensOf(question) + payload.tokens);
      expect(budget.effective).toBe(WINDOW - budget.fixedPromptTokens!);
      // PromptEngine counts this model id's tokens as the assembler does, so the bound is not divided.
      expect(budget.blockTokenRate).toBeUndefined();
      expect(budget.effective).toBeGreaterThan(0);
      expect(tokensOf(block)).toBeLessThanOrEqual(budget.effective);
      expect(events('memory.recall.budget_clamped')).toEqual([expect.objectContaining({ requested: DEFAULT_RECALL_BUDGET_TOKENS, hop: 0, reason: 'fixed_prompt' })]);
    } finally {
      await a.close();
    }
  });
});

/** A tool whose description is `rows` lines long: 60 rows make its schema about 1,400 tokens of JSON, 300 about 7,000. */
const timetableTool = (rows: number) => ({
  description: Array.from({ length: rows }, (_, i) => `Timetable row ${i}: looks up when the island ferry leaves one pier on one crossing of the day.`).join(' '),
  parameters: { type: 'object', properties: { pier: { type: 'string' } } },
  execute: async () => ({ ok: true }),
});
/**
 * The agent of `withRecall`, with no recall setting and one tool. The chain-of-thought instruction is off: the
 * runtime writes it into each call that offers tools in its model-call hook, after the prompt is built, and what a
 * hook adds is counted by neither the memory block's bound nor the prompt's reservation. With it off, a request
 * carries the prompt as it was built and what the GMI counted beside it.
 */
const withTool = (apiKey: string, timetable: ReturnType<typeof timetableTool>) =>
  agent({
    runtime: 'gmi',
    name: 'Harbor',
    provider: 'openai',
    model: 'stub-model',
    apiKey,
    fallbackProviders: [],
    tools: { timetable },
    chainOfThought: false,
    cognition: { memory: { embedding: { provider: 'openai' } }, mechanisms: false },
  } as unknown as AgentOptions);
/** A response schema of a hundred named fields: OpenAI takes it as a strict `json_schema` payload of about 2,500 tokens. */
function longSchema() {
  const logShape: Record<string, z.ZodOptional<z.ZodString>> = {};
  for (let i = 0; i < 100; i += 1) logShape[`harbor_log_entry_for_crossing_${i}`] = z.string().optional();
  return z.object({ pier: z.string() }).extend(logShape);
}
/** PromptEngine's estimate on the stub's model id: four characters a token, as the assembler counts. */
const engineTokensOf = (text: string) => Math.ceil(text.length / 4);
/**
 * What the request `call` carried beside its messages, as the provider received it: the tool schemas and the response
 * schema's payload, each by PromptEngine's estimate of its JSON, 0 for one the request did not carry.
 */
function besideOf(s: ProviderScript, call: number): { tools: number; payload: number } {
  const options = s.seen[call]?.options ?? {};
  const tools = options.tools as unknown[] | undefined;
  const format = options.responseFormat as Record<string, unknown> | undefined;
  return {
    tools: Array.isArray(tools) && tools.length > 0 ? engineTokensOf(JSON.stringify(tools)) : 0,
    payload: format ? engineTokensOf(JSON.stringify(format)) : 0,
  };
}

describe("agent({ runtime: 'gmi' }) earlier history beside what a request carries outside its prompt", () => {
  /**
   * Twelve earlier messages of 1,200 characters, 300 tokens each: 3,600 tokens, more than the 2,800 tokens an
   * 8,000-token model's history share holds.
   */
  const EARLIER = Array.from({ length: 12 }, (_, i) => {
    const head = `Earlier crossing log ${i}: `;
    return { role: i % 2 === 0 ? 'user' : 'assistant', content: head + 'x'.repeat(1_200 - head.length) };
  });

  it.each([
    { beside: 'tool schemas', withSchema: false },
    { beside: "tool schemas and a response schema's payload", withSchema: true },
  ])("an agent with $beside: the earlier history is kept only where they leave it room, and the request fits the model's context", async ({ withSchema }) => {
    ids.next = 0;
    const WINDOW = 8_000;
    const answer = '{"pier":"Pier 3"}';
    const schema = longSchema();
    const k = key(); const emb = key();
    const s = script('openai', k, { window: WINDOW, replies: [...STATEMENTS.map(() => reply.text('Noted.')), reply.text(answer), reply.text(answer)] });
    script('openai', emb, { replies: [] });
    vi.stubEnv('OPENAI_API_KEY', emb);
    const a = withTool(k, timetableTool(60));
    try {
      const session = a.session('s');
      /** Asks with the response schema, or without one. */
      const send = (text: string) => (withSchema ? session.send(text, { responseSchema: schema, schemaName: 'crossing_report' }) : session.send(text));
      for (const statement of STATEMENTS) await session.send(statement);
      // The tool's schema travels beside the prompt of a request with no response schema.
      expect(besideOf(s, 0).tools, 'the tool schemas of a request').toBeGreaterThan(1_200);
      // A short question first, to read what the request carries: its system text, and what travels beside its prompt.
      session.clear();
      await send(QUESTION);
      const first = besideOf(s, STATEMENTS.length);
      if (withSchema) expect(first.payload, 'the schema payload of the request').toBeGreaterThan(1_500);
      expect(first.tools + first.payload, 'what the request carries beside its prompt').toBeGreaterThan(1_200);
      const systemTokens = engineTokensOf(systemTextOf(s.seen[STATEMENTS.length].messages));

      // A question that brings what nothing reduces (the system text, the question and what travels beside the
      // prompt) to 4,600 tokens. With the memory block, about 2,000 tokens of the model's context are left for the
      // earlier history, less than the 2,800 its share would keep.
      const filler = Array.from({ length: 400 }, (_, i) => `Background paragraph ${i}: the island ferry leaves its pier and the ticket desk opens before each crossing.`).join(' ');
      const question = `${QUESTION} ${filler}`.slice(0, (4_600 - systemTokens - first.tools - first.payload) * 4);
      session.clear();
      session.reseed(EARLIER as never);
      logged.length = 0;
      // Both results carry the turn's recall record and what its request left out of the history.
      const result = (await send(question)) as { memoryRecall?: MemoryRecallCapture; historyOmitted?: { messages: number; tokens: number } };

      const call = STATEMENTS.length + 1;
      const request = s.seen[call];
      expect(request, 'the question reached the model').toBeDefined();
      const beside = besideOf(s, call);
      expect(beside).toEqual(first);
      const block = memoryBlockOf(s, call);
      // The block holds every memory the recall returned: about 1,000 tokens of lines that show an age, a date and a text.
      expect(tokensOf(block), 'the memory block').toBeGreaterThan(900);
      const kept = request.messages.map(textOf).filter((text) => text.startsWith('Earlier crossing log')).length;
      // The request the model received fits its context: each text it carries, and what travels beside them, by
      // PromptEngine's estimate.
      const texts = request.messages.flatMap(textPartsOf).reduce((sum, text) => sum + engineTokensOf(text), 0);
      expect(
        texts + beside.tools + beside.payload,
        `the request: ${texts} tokens of text (a memory block of ${engineTokensOf(block)}, ${kept} earlier messages of 300), tool schemas of ${beside.tools} and a schema payload of ${beside.payload}`,
      ).toBeLessThanOrEqual(WINDOW);
      // Earlier history still reached the model: the newest of it, with the oldest left out and reported.
      expect(kept).toBeGreaterThan(0);
      expect(kept).toBeLessThan(EARLIER.length);
      expect(request.messages.map(textOf).some((text) => text.startsWith('Earlier crossing log 11:'))).toBe(true);
      expect(result.historyOmitted).toMatchObject({ messages: EARLIER.length - kept });
      // The block kept its share: the reservation reduces the history, never the block.
      expect(result.memoryRecall!.budget).toMatchObject({ requested: DEFAULT_RECALL_BUDGET_TOKENS, effective: 1600, clampReason: 'prompt_share', promptShareTokens: 1600 });
    } finally {
      await a.close();
    }
  });
});

describe("agent({ runtime: 'gmi' }) memory budget on a response-schema turn of an agent with tools", () => {
  it("the tool schemas the gateway leaves out of a request with a response schema are not counted against the block: the block is sent, and the request fits the model's context", async () => {
    ids.next = 0;
    const WINDOW = 8_000;
    const schema = z.object({ pier: z.string() });
    const answer = '{"pier":"Pier 3"}';
    const k = key(); const emb = key();
    const s = script('openai', k, { window: WINDOW, replies: [...STATEMENTS.map(() => reply.text('Noted.')), reply.text(answer)] });
    script('openai', emb, { replies: [] });
    vi.stubEnv('OPENAI_API_KEY', emb);
    // About 7,000 tokens of tool schema on the 8,000-token model.
    const a = withTool(k, timetableTool(300));
    try {
      const session = a.session('s');
      for (const statement of STATEMENTS) await session.send(statement);
      const toolTokens = besideOf(s, 0).tools;
      expect(toolTokens, 'the tool schemas of a request with no response schema').toBeGreaterThan(6_800);
      expect(toolTokens).toBeLessThan(7_400);

      // A question of 1,000 tokens: with the tool schemas it would be over the model's context, and without them it
      // leaves the block its whole share.
      const filler = Array.from({ length: 60 }, (_, i) => `Background paragraph ${i}: the island ferry leaves its pier and the ticket desk opens before each crossing.`).join(' ');
      const question = `${QUESTION} ${filler}`.slice(0, 4_000);
      session.clear();
      logged.length = 0;
      const result = await session.send(question, { responseSchema: schema, schemaName: 'crossing_report' });
      expect(result.object).toEqual({ pier: 'Pier 3' });

      // The request carries the schema's payload and no tools: `createCompletionGateway` sends a response-schema
      // request without them.
      const call = STATEMENTS.length;
      const request = s.seen[call];
      expect(request, 'the question reached the model').toBeDefined();
      const beside = besideOf(s, call);
      expect(beside.tools, 'the tool schemas of the request with a response schema').toBe(0);
      expect(beside.payload, 'the schema payload of the request').toBeGreaterThan(0);

      // So the tool schemas are no fixed part of this request, and the block keeps the model's share.
      const budget = result.memoryRecall!.budget;
      expect(budget.clampReason, `the block's clamp, with ${budget.fixedPromptTokens} tokens of fixed parts counted beside ${toolTokens} of tool schemas the request does not carry`).toBe('prompt_share');
      expect(budget).toMatchObject({ requested: DEFAULT_RECALL_BUDGET_TOKENS, effective: 1600, promptShareTokens: 1600, otherContextTokens: 0, hop: 0 });
      expect(budget.fixedPromptTokens).toBeLessThan(toolTokens);
      expect(budget.fixedPromptTokens).toBeGreaterThanOrEqual(engineTokensOf(systemTextOf(request.messages)) + engineTokensOf(question) + beside.payload);
      const block = memoryBlockOf(s, call);
      // Every statement fits: the block is as long as its memories, far more than a block squeezed by 7,000 tokens of
      // tool schemas would hold (895 tokens since the block names no working-memory ids).
      expect(tokensOf(block)).toBeGreaterThan(800);
      expect(tokensOf(block)).toBeLessThanOrEqual(budget.effective);
      const texts = request.messages.flatMap(textPartsOf).reduce((sum, text) => sum + engineTokensOf(text), 0);
      expect(texts + beside.payload, `the request: ${texts} tokens of text and a schema payload of ${beside.payload}`).toBeLessThanOrEqual(WINDOW);
    } finally {
      await a.close();
    }
  });
});

describe("agent({ runtime: 'gmi' }) earlier history that holds tool rounds", () => {
  /**
   * Four earlier tool rounds, each a question, a tool call whose arguments are about 2,500 tokens of JSON, its result
   * and the answer: about 10,000 tokens, more than the 8,000-token model's context, and more than the 2,800 its
   * history share holds.
   */
  const ROUNDS = Array.from({ length: 4 }, (_, i) => [
    { role: 'user', content: `Earlier crossing question ${i}: log the crossing.` },
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: `call-${i}`, type: 'function', function: { name: 'log_crossing', arguments: JSON.stringify({ crossing: i, log: `Crossing log ${i}: ${'x'.repeat(10_000)}` }) } }],
    },
    { role: 'tool', tool_call_id: `call-${i}`, content: `Logged crossing ${i}.` },
    { role: 'assistant', content: `Crossing ${i} is logged.` },
  ]).flat();

  it("a tool call's arguments are counted with the history: the oldest rounds are left out, and the request fits the model's context", async () => {
    ids.next = 0;
    const WINDOW = 8_000;
    const k = key(); const emb = key();
    const s = script('openai', k, { window: WINDOW, replies: [reply.text('Pier 3.')] });
    script('openai', emb, { replies: [] });
    vi.stubEnv('OPENAI_API_KEY', emb);
    const a = withRecall(k);
    try {
      const session = a.session('s');
      session.reseed(ROUNDS as never);
      const result = (await session.send(QUESTION)) as { historyOmitted?: { messages: number; tokens: number } };

      const request = s.seen[0];
      expect(request, 'the question reached the model').toBeDefined();
      const calls = request.messages.filter((message) => Array.isArray(message.tool_calls) && message.tool_calls.length > 0);
      // Each text the request carries, each tool call's arguments as sent, and what travels beside the messages, by
      // PromptEngine's estimate.
      const texts = request.messages.flatMap(textPartsOf).reduce((sum, text) => sum + engineTokensOf(text), 0);
      const callTokens = calls.reduce((sum, message) => sum + engineTokensOf(JSON.stringify(message.tool_calls)), 0);
      const beside = besideOf(s, 0);
      expect(
        texts + callTokens + beside.tools + beside.payload,
        `the request: ${texts} tokens of text and ${callTokens} of tool calls (${calls.length} of ${ROUNDS.length / 4} rounds)`,
      ).toBeLessThanOrEqual(WINDOW);
      // The newest round still reached the model, whole; the oldest were left out and reported.
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.length).toBeLessThan(ROUNDS.length / 4);
      expect(JSON.stringify(calls[calls.length - 1].tool_calls)).toContain('call-3');
      expect(request.messages.some((message) => message.role === 'tool' && message.tool_call_id === 'call-3')).toBe(true);
      expect(result.historyOmitted?.messages).toBeGreaterThan(0);
    } finally {
      await a.close();
    }
  });

  // An agent with an `onFallback` listener wraps its gateway once more; both wrappers keep the gateway's answer that the
  // hop's provider writes the request.
  it.each([
    { listener: 'without', extra: {} },
    { listener: 'with', extra: { onFallback: () => undefined } },
  ])("a Gemini thought signature is not counted on an OpenAI hop, whose request leaves it out: earlier rounds that fit are kept ($listener an onFallback listener)", async ({ extra }) => {
    ids.next = 0;
    const WINDOW = 8_000;
    // History recorded on Gemini: each tool call carries the opaque signature Gemini returned with it, about 3,000
    // tokens here, which the history keeps for a later Gemini hop. OpenAI's request sends each call's id, type and
    // function alone, so each round is about 60 tokens on that hop's wire.
    const SIGNED = Array.from({ length: 2 }, (_, i) => [
      { role: 'user', content: `Earlier crossing question ${i}: log the crossing.` },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: `call-${i}`, type: 'function', function: { name: 'log_crossing', arguments: JSON.stringify({ crossing: i }) }, thoughtSignature: `sig-${i}-${'A'.repeat(12_000)}` }],
      },
      { role: 'tool', tool_call_id: `call-${i}`, content: `Logged crossing ${i}.` },
      { role: 'assistant', content: `Crossing ${i} is logged.` },
    ]).flat();
    const k = key(); const emb = key();
    const s = script('openai', k, { window: WINDOW, replies: [reply.text('Pier 3.')] });
    script('openai', emb, { replies: [] });
    vi.stubEnv('OPENAI_API_KEY', emb);
    const a = withRecall(k, undefined, extra as Partial<AgentOptions>);
    try {
      const session = a.session('s');
      session.reseed(SIGNED as never);
      const result = (await session.send(QUESTION)) as { historyOmitted?: { messages: number; tokens: number } };

      expect(result.historyOmitted, 'the earlier rounds, whose calls the OpenAI hop sends without their signatures').toBeUndefined();
      const request = s.seen[0];
      expect(request, 'the question reached the model').toBeDefined();
      for (const id of ['call-0', 'call-1']) {
        expect(request.messages.some((message) => message.role === 'tool' && message.tool_call_id === id), `the result of ${id}`).toBe(true);
      }
      // The request as OpenAI's builder writes it (each call's id, type and function) fits the model's context.
      const calls = request.messages.filter((message) => Array.isArray(message.tool_calls) && message.tool_calls.length > 0);
      const texts = request.messages.flatMap(textPartsOf).reduce((sum, text) => sum + engineTokensOf(text), 0);
      const callTokens = calls.reduce(
        (sum, message) => sum + engineTokensOf(JSON.stringify((message.tool_calls ?? []).map(({ id, type, function: fn }) => ({ id, type, function: fn })))),
        0,
      );
      const beside = besideOf(s, 0);
      expect(texts + callTokens + beside.tools + beside.payload).toBeLessThanOrEqual(WINDOW);
    } finally {
      await a.close();
    }
  });
});
