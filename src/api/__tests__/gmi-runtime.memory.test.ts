/**
 * agent({ runtime: 'gmi' }) end to end: cognitive memory built from the agent's
 * options, over the real provider manager, completion gateway, GMI, embedding
 * manager and cognitive memory manager. Only the provider classes are stubbed
 * (helpers/stubProviders.ts), at their module boundary; the OpenAI stub embeds
 * with a deterministic word hash.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../core/llm/providers/implementations/OpenAIProvider', async () => ({ OpenAIProvider: (await import('./helpers/stubProviders')).stubProviderClass('openai') }));
vi.mock('../../core/llm/providers/implementations/AnthropicProvider', async () => ({ AnthropicProvider: (await import('./helpers/stubProviders')).stubProviderClass('anthropic') }));
import { agent, type AgentOptions } from '../agent';
import { reply, script } from './helpers/stubProviders';
import { globalLLMProviderHealth } from '../../core/safety/LLMProviderHealthRegistry';
import { CognitiveMemoryManager } from '../../cognition/memory/CognitiveMemoryManager';
import pino from 'pino';
import { resetLoggerFactory, setLogger } from '../../core/logging/loggerFactory';

let n = 0;
const key = () => `k-memory-${++n}`;
/** An agent whose sessions share cognitive memory (no mechanisms) that embeds through OpenAI. */
const withMemory = (apiKey: string) =>
  ({ runtime: 'gmi', provider: 'openai', model: 'stub-model', apiKey, fallbackProviders: [], cognition: { memory: { embedding: { provider: 'openai' } }, mechanisms: false } }) as unknown as AgentOptions;

beforeEach(() => globalLLMProviderHealth.reset());
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetLoggerFactory();
});

describe("agent({ runtime: 'gmi' }) cognitive memory", () => {
  it("cognition: 'full' encodes the exchange; the second send's prompt carries the recalled fact", async () => {
    const k = key(); const emb = key();
    const s = script('openai', k, { replies: [reply.text('Noted.'), reply.text('It is in the vault.')] });
    const e = script('openai', emb, { replies: [] });
    const session = agent({ runtime: 'gmi', provider: 'openai', model: 'stub-model', apiKey: k, fallbackProviders: [], cognition: 'full', memory: { embedding: { provider: 'openai', model: 'text-embedding-3-small' } } as never }).session('s');
    // Read on the first send, not when the agent was made.
    vi.stubEnv('OPENAI_API_KEY', emb);
    await session.send('The deploy key lives in the vault under ops/deploy.');
    session.clear();
    await session.send('Where does the deploy key live?');
    // The cleared history cannot carry it: the fact reaches the prompt through recall.
    expect(JSON.stringify(s.seen[1].messages)).toContain('vault');
    // The memory build's test text reaches this provider too; the fact's own words show memory embeds here.
    expect(e.embedded.some((text) => text.includes('vault'))).toBe(true);
  });

  it('cognitive memory and memoryProvider together: the bridge supplies context, getContext is skipped, observe still runs', async () => {
    const k = key(); const emb = key();
    const s = script('openai', k, { replies: [reply.text('Done.')] });
    script('openai', emb, { replies: [] });
    vi.stubEnv('OPENAI_API_KEY', emb);
    const events: Array<Record<string, unknown>> = [];
    setLogger(pino({ level: 'debug', base: undefined }, { write: (line: string) => void events.push(JSON.parse(line)) }));
    const getContext = vi.fn(async () => ({ contextText: 'FROM PROVIDER' }));
    const observe = vi.fn(async () => undefined);
    await agent({ runtime: 'gmi', provider: 'openai', model: 'stub-model', apiKey: k, fallbackProviders: [], cognition: 'full', memoryProvider: { getContext, observe } }).session('s').send('hi');
    expect(getContext).not.toHaveBeenCalled();
    expect(JSON.stringify(s.seen[0].messages)).not.toContain('FROM PROVIDER');
    // One line through the logger, when the agent is built.
    expect(events.filter((line) => line.event === 'memory.provider_context_skipped')).toHaveLength(1);
    await vi.waitFor(() => expect(observe).toHaveBeenCalledTimes(2));
  });

  it('an Anthropic chat model with full cognition embeds through the configured embedding provider', async () => {
    const k = key(); const emb = key();
    script('anthropic', k, { replies: [reply.text('Hi.')] });
    const e = script('openai', emb, { replies: [] });
    vi.stubEnv('OPENAI_API_KEY', emb);
    const r = await agent({ runtime: 'gmi', provider: 'anthropic', model: 'claude-x', apiKey: k, fallbackProviders: [], cognition: 'full', memory: { embedding: { provider: 'openai' } } as never }).session('s').send('remember tea');
    expect(r).toMatchObject({ text: 'Hi.', provider: 'anthropic' });
    // Not only the memory build's test text: the turn's own words were embedded through OpenAI.
    expect(e.embedded.some((text) => /\btea\b/.test(text))).toBe(true);
  });

  it('memory with no embedding source: the agent is made, and its first call fails naming memory.embedding before any model call', async () => {
    vi.stubEnv('OPENAI_API_KEY', '');
    vi.stubEnv('GEMINI_API_KEY', '');
    vi.stubEnv('OLLAMA_BASE_URL', '');
    const k = key(); const s = script('anthropic', k, { replies: [reply.text('Hi.')] });
    const a = agent({ runtime: 'gmi', provider: 'anthropic', model: 'claude-x', apiKey: k, fallbackProviders: [], cognition: 'full' });
    await expect(a.session('s').send('hi')).rejects.toThrow(/memory\.embedding/);
    expect(s.seen).toHaveLength(0);
  });

  it('agent.close() while a first turn is still setting up closes the memory that turn builds', async () => {
    const k = key(); const emb = key();
    script('openai', k, { replies: [reply.text('Hi.')] });
    script('openai', emb);
    vi.stubEnv('OPENAI_API_KEY', emb);
    const built = vi.spyOn(CognitiveMemoryManager.prototype, 'initialize');
    const shutDown = vi.spyOn(CognitiveMemoryManager.prototype, 'shutdown');
    // Disable auto-attached premiseGuard so send() enters gmiFor() before close() aborts the turn's input guard stage.
    const a = agent({ ...withMemory(k), premiseGuard: false });
    // close() runs before the send's turn has built anything: the turn builds the memory after it.
    const sent = a.session('s').send('hi').catch(() => undefined);
    await a.close();
    await sent;
    expect(built.mock.contexts).toHaveLength(1);
    expect(shutDown.mock.contexts).toHaveLength(1);
    expect(shutDown.mock.contexts[0]).toBe(built.mock.contexts[0]);
  });

  it('a session closed without waiting, then agent.close(): no memory its turn builds is left open', async () => {
    const k = key(); const emb = key();
    script('openai', k, { replies: [reply.text('Hi.')] });
    script('openai', emb);
    vi.stubEnv('OPENAI_API_KEY', emb);
    const built = vi.spyOn(CognitiveMemoryManager.prototype, 'initialize');
    const shutDown = vi.spyOn(CognitiveMemoryManager.prototype, 'shutdown');
    // Disable auto-attached premiseGuard so send() enters gmiFor() before close() aborts the turn's input guard stage.
    const a = agent({ ...withMemory(k), premiseGuard: false });
    const session = a.session('s');
    const sent = session.send('hi').catch(() => undefined);
    // The session leaves the agent's list at once; its turn has not set up yet.
    const sessionClosed = session.close();
    await a.close();
    await sent;
    await sessionClosed;
    for (const manager of built.mock.contexts) expect(shutDown.mock.contexts).toContain(manager);
    expect(shutDown.mock.contexts).toHaveLength(built.mock.contexts.length);
  });
});
