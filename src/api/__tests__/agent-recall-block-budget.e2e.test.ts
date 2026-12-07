/**
 * The memory provider's recall budget end to end: the `<memory_recall>` block a turn sends the model is held to
 * `memory.recall.budget.totalTokens` (else `memoryProviderOptions.tokenBudget`), counted on the exact text the model
 * receives, its tags, note, keys, `when` fields, escapes and data marks included. A provider that sizes its recall by
 * the items' text alone, as a host's store does, returns more than the wrapped block holds: the runtime leaves out the
 * items past the budget, from the last. `memory.recall.maxTraces` reaches the provider as `maxTraces` and caps the items
 * the block carries. The real provider manager, generateText and the GMI session run on the default runtime and on
 * `runtime: 'gmi'` with cognitive memory off; only the provider classes are stubbed (helpers/stubProviders.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import pino from 'pino';
vi.mock('../../core/llm/providers/implementations/OpenAIProvider', async () => ({ OpenAIProvider: (await import('./helpers/stubProviders')).stubProviderClass('openai') }));
import { agent, type AgentOptions } from '../agent';
import { reply, script, type ProviderScript } from './helpers/stubProviders';
import { globalLLMProviderHealth } from '../../core/safety/LLMProviderHealthRegistry';
import { resetLoggerFactory, setLogger } from '../../core/logging/loggerFactory';
import { estimateMemoryTokens } from '../../cognition/memory/retrieval/recall/budget';
import { memoryRecallBlockTokens } from '../runtime/memoryDataBlock';
import type { ChatMessage } from '../../core/llm/providers/IProvider';

let n = 0;
const key = () => `k-recall-block-${++n}`;

const logged: Record<string, unknown>[] = [];
const events = (name: string) => logged.filter((line) => line.event === name);

beforeEach(() => {
  globalLLMProviderHealth.reset();
  logged.length = 0;
  setLogger(pino({ level: 'debug', base: undefined }, { write(line: string) { logged.push(JSON.parse(line)); } }));
});
afterEach(() => {
  resetLoggerFactory();
  vi.restoreAllMocks();
});

/** Thirty recalled turns of about 140 characters each: 35 tokens of text apiece at four characters a token. */
const ITEMS = Array.from({ length: 30 }, (_, i) => ({
  speaker: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
  when: `2023/05/${String(10 + (i % 18)).padStart(2, '0')} (Sat) 0${i % 10}:21`,
  text: `Turn ${i}: we talked about the harbor ferry that leaves pier ${i + 3} at seven and the kiosk <beside> the tide table & the blue gate.`,
}));

/**
 * A provider that sizes its recall as a host's store does: whole items, by their text alone, while the text's tokens
 * (four characters each) fit `tokenBudget`. What it was asked is kept.
 */
function textCountingProvider(asked: Array<{ tokenBudget?: number; maxTraces?: number; returned?: number }>) {
  return {
    getContext: async (_text: string, o?: { tokenBudget?: number; maxTraces?: number }) => {
      const ask: { tokenBudget?: number; maxTraces?: number; returned?: number } = { tokenBudget: o?.tokenBudget, maxTraces: o?.maxTraces };
      asked.push(ask);
      const budget = o?.tokenBudget ?? 2000;
      const items: typeof ITEMS = [];
      let used = 0;
      for (const item of ITEMS) {
        const cost = estimateMemoryTokens(item.text);
        if (used + cost > budget) break;
        used += cost;
        items.push(item);
      }
      ask.returned = items.length;
      return { items };
    },
  };
}

/** The `<memory_recall>` blocks of a request, each exactly as the model received it. */
function recallBlocksOf(messages: readonly ChatMessage[]): string[] {
  return messages.flatMap((message) => {
    const content = message.content as unknown;
    const texts = typeof content === 'string'
      ? [content]
      : Array.isArray(content)
        ? content.flatMap((part) => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string' ? [(part as { text: string }).text] : []))
        : [];
    return texts.flatMap((text) => text.match(/<memory_recall>[\s\S]*?<\/memory_recall>/g) ?? []);
  });
}

/** The items a sent block carries, read back from its JSON. */
const itemsIn = (block: string): Array<{ text: string }> =>
  (JSON.parse(block.slice('<memory_recall>'.length, -'</memory_recall>'.length)) as { items: Array<{ text: string }> }).items;

/** Sends one turn through the agent and returns the one recall block the model received, and the provider's asks. */
async function sendOnce(options: Partial<AgentOptions>, gmiRuntime = false) {
  const k = key();
  const s: ProviderScript = script('openai', k, { whole: !gmiRuntime, replies: [reply.text('Pier 3.')] });
  const asked: Array<{ tokenBudget?: number; maxTraces?: number; returned?: number }> = [];
  const a = agent({
    provider: 'openai', model: 'stub-model', apiKey: k, fallbackProviders: [],
    memoryProvider: textCountingProvider(asked),
    ...(gmiRuntime ? { runtime: 'gmi', cognition: { memory: false } } : {}),
    ...options,
  } as unknown as AgentOptions);
  try {
    await a.session('s').send('Which pier does the ferry leave from?');
  } finally {
    await a.close();
  }
  expect(s.seen.length, 'the turn reached the model').toBeGreaterThan(0);
  const blocks = recallBlocksOf(s.seen[0].messages);
  expect(blocks, 'one recall block in the request').toHaveLength(1);
  return { block: blocks[0], asked };
}

describe.each([
  ['the default runtime', false],
  ["runtime: 'gmi' with cognitive memory off", true],
])('the recall block on %s', (_name, gmiRuntime) => {
  it('memory.recall.budget.totalTokens holds the whole block as sent, not only the items\' text', async () => {
    const budget = 600;
    const { block, asked } = await sendOnce({ memory: { recall: { budget: { totalTokens: budget } } } } as Partial<AgentOptions>, gmiRuntime);
    expect(asked[0]?.tokenBudget).toBe(budget);
    // Counted on the exact text the model received: the block's own count and four characters a token.
    expect(memoryRecallBlockTokens(block)).toBeLessThanOrEqual(budget);
    expect(estimateMemoryTokens(block)).toBeLessThanOrEqual(budget);
    // The provider returned 19 items by its text count; the block carries the ones that fit, in their order.
    const returned = asked[0]?.returned ?? 0;
    expect(returned).toBe(19);
    const sent = itemsIn(block);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.length).toBeLessThan(returned);
    expect(sent.map((item) => item.text)).toEqual(ITEMS.slice(0, sent.length).map((item) => item.text.replace(/\s+/g, '^')));
    expect(events('memory.recall.block_trimmed')).toEqual([
      expect.objectContaining({ budget, items_kept: sent.length, items_dropped: returned - sent.length, items_capped: 0, text_cut: 'no' }),
    ]);
  });

  it('memoryProviderOptions.tokenBudget holds the block the same way', async () => {
    const { block, asked } = await sendOnce({ memoryProviderOptions: { tokenBudget: 900 } }, gmiRuntime);
    expect(asked[0]?.tokenBudget).toBe(900);
    expect(memoryRecallBlockTokens(block)).toBeLessThanOrEqual(900);
    expect(itemsIn(block).length).toBeLessThan(asked[0]?.returned ?? 0);
  });

  it('a first item larger than the whole budget is sent cut to fit, never as an empty recall', async () => {
    const { block } = await sendOnce({ memory: { recall: { budget: { totalTokens: 70 } } } } as Partial<AgentOptions>, gmiRuntime);
    expect(memoryRecallBlockTokens(block)).toBeLessThanOrEqual(70);
    const sent = itemsIn(block);
    expect(sent).toHaveLength(1);
    expect(ITEMS[0].text.replace(/\s+/g, '^').startsWith(sent[0].text)).toBe(true);
    expect(sent[0].text.length).toBeLessThan(ITEMS[0].text.length);
    expect(events('memory.recall.block_trimmed')).toEqual([expect.objectContaining({ items_kept: 1, text_cut: 'yes' })]);
  });

  it('memory.recall.maxTraces reaches the provider and caps the items the block carries', async () => {
    const { block, asked } = await sendOnce({ memory: { recall: { budget: { totalTokens: 6400 }, maxTraces: 5 } } } as Partial<AgentOptions>, gmiRuntime);
    expect(asked[0]).toEqual({ tokenBudget: 6400, maxTraces: 5, returned: 30 });
    expect(itemsIn(block)).toHaveLength(5);
    expect(events('memory.recall.block_trimmed')).toEqual([expect.objectContaining({ items_kept: 5, items_capped: 25, items_dropped: 0 })]);
  });

  it('a recall that fits is sent whole, with no trim line', async () => {
    const { block } = await sendOnce({ memory: { recall: { budget: { totalTokens: 20_000 } } } } as Partial<AgentOptions>, gmiRuntime);
    expect(itemsIn(block)).toHaveLength(ITEMS.length);
    expect(events('memory.recall.block_trimmed')).toEqual([]);
  });
});

describe('memory.recall.maxTraces with no memory provider', () => {
  it('is applied nowhere: one option_ignored line', () => {
    agent({ provider: 'openai', model: 'stub-model', apiKey: key(), memory: { recall: { maxTraces: 40 } } } as unknown as AgentOptions);
    expect(events('memory.recall.option_ignored')).toEqual([expect.objectContaining({ option: 'recall_max_traces' })]);
  });
});
