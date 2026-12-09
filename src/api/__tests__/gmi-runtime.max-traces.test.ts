/**
 * `memory.recall.maxTraces` end to end on a GMI's cognitive memory: the most memories one recall returns for the
 * block. Unset, the dense leg stops at 20; set to 40, a recall returns up to 40 and the budget decides how many the
 * block shows. A value that is not an integer from 1 to 1,000 is refused when the agent is built. The real provider
 * manager, GMI, prompt engine, memory bridge and cognitive memory manager run; only the provider classes are stubbed
 * (helpers/stubProviders.ts), and the OpenAI stub embeds with a deterministic word hash, so texts that share words
 * recall each other. The counts are read from the turn's recall record (`memoryRecall`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import pino from 'pino';
vi.mock('../../core/llm/providers/implementations/OpenAIProvider', async () => ({ OpenAIProvider: (await import('./helpers/stubProviders')).stubProviderClass('openai') }));
vi.mock('../../core/llm/providers/implementations/AnthropicProvider', async () => ({ AnthropicProvider: (await import('./helpers/stubProviders')).stubProviderClass('anthropic') }));
import { agent, type AgentOptions } from '../agent';
import { reply, script } from './helpers/stubProviders';
import { globalLLMProviderHealth } from '../../core/safety/LLMProviderHealthRegistry';
import { resetLoggerFactory, setLogger } from '../../core/logging/loggerFactory';
import type { MemoryRecallCapture } from '../../cognition/memory/retrieval/recall/capture';

let n = 0;
const key = () => `k-max-traces-${++n}`;

const logged: Record<string, unknown>[] = [];
const events = (name: string) => logged.filter((line) => line.event === name);

beforeEach(() => {
  globalLLMProviderHealth.reset();
  logged.length = 0;
  setLogger(pino({ level: 'debug', base: undefined }, { write(line: string) { logged.push(JSON.parse(line)); } }));
  vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: false });
  vi.setSystemTime(Date.UTC(2026, 10, 10, 12, 0, 0));
});
afterEach(() => {
  resetLoggerFactory();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** Forty-five short statements that share the question's words, so every one of them is a candidate. */
const STATEMENTS = Array.from({ length: 45 }, (_, i) => `Ferry note ${i}: the island ferry leaves pier ${i + 3} at ${6 + (i % 12)}:15.`);
const QUESTION = 'Which pier does the island ferry leave from?';

type Recall = { budget?: { totalTokens?: number }; maxTraces?: number };

const withRecall = (apiKey: string, recall?: Recall) =>
  agent({
    runtime: 'gmi',
    name: 'Harbor',
    provider: 'openai',
    model: 'stub-model',
    apiKey,
    fallbackProviders: [],
    cognition: { memory: { embedding: { provider: 'openai' }, ...(recall ? { recall } : {}) }, mechanisms: false },
  } as unknown as AgentOptions);

/** Files the statements through the session's own sends, clears the history, asks, and returns the turn's recall record. */
async function ask(recall?: Recall): Promise<MemoryRecallCapture> {
  const k = key(); const emb = key();
  script('openai', k, { replies: [...STATEMENTS.map(() => reply.text('Noted.')), reply.text('Pier 3.')] });
  script('openai', emb, { replies: [] });
  vi.stubEnv('OPENAI_API_KEY', emb);
  const a = withRecall(k, recall);
  try {
    const session = a.session('s');
    for (const statement of STATEMENTS) await session.send(statement);
    session.clear();
    const result = await session.send(QUESTION);
    expect(result.text).toBe('Pier 3.');
    expect(result.memoryRecall, 'the turn recorded its recall').toBeDefined();
    return result.memoryRecall!;
  } finally {
    await a.close();
  }
}

const denseCandidates = (record: MemoryRecallCapture) => record.legs.find((leg) => leg.leg === 'dense')?.candidates;
const included = (record: MemoryRecallCapture) => record.candidates.filter((c) => c.outcome === 'included').length;

describe("agent({ runtime: 'gmi' }) memory.recall.maxTraces", () => {
  it('unset, a recall stops at 20 memories however much budget is left', async () => {
    const record = await ask({ budget: { totalTokens: 6400 } });
    expect(denseCandidates(record)).toBe(20);
    expect(record.tokensUsed).toBeLessThan(6400);
  }, 120_000);

  it('set to 40, a recall returns more than 20 memories and the budget, not the limit, sizes the block', async () => {
    const record = await ask({ budget: { totalTokens: 6400 }, maxTraces: 40 });
    expect(denseCandidates(record)).toBe(40);
    expect(included(record)).toBeGreaterThan(20);
    expect(record.tokensUsed).toBeLessThanOrEqual(6400);
    // A small budget still holds the block: the limit only lets more memories compete for it.
    const small = await ask({ budget: { totalTokens: 400 }, maxTraces: 40 });
    expect(denseCandidates(small)).toBe(40);
    expect(small.tokensUsed).toBeLessThanOrEqual(400);
    expect(included(small)).toBeLessThan(40);
  }, 120_000);

  it.each([0, -1, 2.5, 1001, Number.NaN, '40'])('rejects maxTraces %j at construction, naming the option', (value) => {
    expect(() => withRecall(key(), { maxTraces: value as unknown as number })).toThrow('memory.recall.maxTraces');
    expect(events('memory.recall.option_rejected')).toEqual([expect.objectContaining({ option: 'maxTraces', reason: 'invalid_value' })]);
  });
});
