/**
 * @fileoverview QueryRouter through OpenAI and Requesty. With only
 * `OPENAI_API_KEY` set, a routed question goes through the real classifier,
 * the real generator, the real `generateText` and the real OpenAIProvider,
 * with only `fetch` stubbed, and the test reads each request body the provider
 * sent: the classifier and a plain-tier answer on gpt-6-luna, a deep-tier
 * answer on gpt-6.2-sol. Both count their reasoning against
 * `max_completion_tokens`, so an answer capped at 512 or 1024 tokens asks for
 * low effort and gets room for the reasoning on top, and both refuse
 * `max_tokens` and `temperature` with a 400, so no request carries either.
 * Through Requesty the same models take `max_tokens` on the chat route.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

vi.mock('node:fs', async () => {
  const actual = await vi.importActual('node:fs');
  return {
    ...actual,
    existsSync: vi.fn().mockReturnValue(true),
    readdirSync: vi.fn().mockReturnValue([
      { name: 'pricing.md', isDirectory: () => false, isFile: () => true },
    ]),
    readFileSync: vi.fn().mockReturnValue('# Pricing\n\nStarts at $19/month for the Starter plan.'),
  };
});

type Json = Record<string, any>;

const PROVIDER_VARIABLES = [
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GROQ_API_KEY',
  'TOGETHER_API_KEY',
  'MISTRAL_API_KEY',
  'XAI_API_KEY',
  'VENICE_API_KEY',
  'BF16_API_KEY',
  'OPENROUTER_API_KEY',
  'REQUESTY_API_KEY',
  'REQUESTY_BASE_URL',
  'MINIMAX_API_KEY',
  'OLLAMA_BASE_URL',
];

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

/** The classifier's answer with its retrieval plan, at `tier` with `strategy`. */
function classification(tier: number, strategy: string): string {
  return JSON.stringify({
    thinking: 'Pricing is in the corpus.',
    tier,
    strategy,
    confidence: 0.95,
    internal_knowledge_sufficient: tier === 0,
    suggested_sources: [],
    tools_needed: [],
    sources: { vector: tier > 0, bm25: tier > 0, graph: false, raptor: false, memory: false, multimodal: false },
    hyde: { enabled: false, hypothesisCount: 0 },
    memoryTypes: [],
    modalities: ['text'],
    temporal: { preferRecent: false, recencyBoost: 1.0, maxAgeMs: null },
    graphConfig: { maxDepth: 2, minEdgeWeight: 0.3 },
    raptorLayers: [0],
    deepResearch: false,
    skills: [],
    tools: [],
    extensions: [],
    requires_external_calls: false,
  });
}

/**
 * List one model and answer each Chat Completions request in order.
 * A request to any other endpoint fails.
 */
function answerInOrder(texts: string[], baseURL = 'https://api.openai.com/v1', model = 'gpt-6-luna'): void {
  const queue = [...texts];
  fetchMock.mockImplementation(async (url: unknown, init?: { method?: string; body?: unknown }) => {
    const target = String(url);
    if ((init?.method ?? 'GET') === 'GET' && target.startsWith(`${baseURL}/models`)) {
      return jsonResponse({ object: 'list', data: [{ id: model, object: 'model', created: 1, owned_by: 'openai' }] });
    }
    if (target !== `${baseURL}/chat/completions`) throw new Error(`unexpected request to ${target}`);
    const body = JSON.parse(String(init?.body)) as Json;
    const text = queue.shift();
    if (text === undefined) throw new Error(`unexpected request for model ${String(body.model)}`);
    return jsonResponse({
      id: 'chatcmpl-1', object: 'chat.completion', created: 1, model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 80, completion_tokens: 30, total_tokens: 110 },
    });
  });
}

/** The parsed body of every request sent with POST, in call order. */
function posted(): Json[] {
  return fetchMock.mock.calls
    .filter(([, init]) => (init as { method?: string } | undefined)?.method === 'POST')
    .map(([, init]) => JSON.parse(String((init as { body?: unknown }).body)) as Json);
}

/**
 * Loads the router afresh after the case has set its environment (its
 * defaults are read when its module loads) and routes one question.
 */
async function routeOnce(query: string) {
  vi.resetModules();
  const { QueryRouter } = await import('../QueryRouter.js');
  const router = new QueryRouter({
    knowledgeCorpus: ['/fake/docs'],
    graphEnabled: false,
    deepResearchEnabled: false,
    cacheResults: false,
    // Gemini embeddings with no Gemini key: no embedding step runs, and
    // retrieval stays on keywords, so every request here is the classifier's
    // or the generator's.
    embeddingProvider: 'gemini',
    embeddingModel: 'gemini-embedding-2',
  });
  await router.init();
  return router.route(query);
}

describe('QueryRouter through Chat Completions', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    for (const name of PROVIDER_VARIABLES) vi.stubEnv(name, '');
    vi.stubEnv('OPENAI_API_KEY', 'test-openai-key');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('classifies and answers through Requesty with a vendor pin and max_tokens', async () => {
    vi.stubEnv('OPENAI_API_KEY', '');
    vi.stubEnv('REQUESTY_API_KEY', 'test-requesty-key');
    const model = 'openai/gpt-6-luna';
    const text = 'The Starter plan costs $19/month.';
    answerInOrder([classification(0, 'none'), text], 'https://router.requesty.ai/v1', model);

    expect((await routeOnce('How much does it cost?')).answer).toBe(text);
    const bodies = posted();
    expect(bodies).toMatchObject([
      { model, reasoning_effort: 'low', max_tokens: 8192 },
      { model, reasoning_effort: 'low', max_tokens: 512 + 1024 },
    ]);
    for (const body of bodies) {
      expect(body).not.toHaveProperty('max_completion_tokens');
      expect(body).not.toHaveProperty('temperature');
    }
  });

  it('classifies and answers a plain question on gpt-6-luna, the 512-token answer at low effort with room to reason', async () => {
    answerInOrder([classification(0, 'none'), 'The Starter plan costs $19/month.']);

    const result = await routeOnce('How much does it cost?');

    expect(result.answer).toBe('The Starter plan costs $19/month.');
    const [classifier, answer, ...rest] = posted();
    expect(rest).toEqual([]);
    expect([classifier.model, answer.model]).toEqual(['gpt-6-luna', 'gpt-6-luna']);
    // The classifier sets no cap, so its JSON is not cut short.
    expect(classifier).not.toHaveProperty('max_completion_tokens');
    expect(classifier.reasoning_effort).toBe('low');
    expect(answer).toMatchObject({ reasoning_effort: 'low', max_completion_tokens: 512 + 1024 });
    for (const body of [classifier, answer]) {
      expect(body).not.toHaveProperty('max_tokens');
      expect(body).not.toHaveProperty('temperature');
    }
  });

  it('answers a deep-tier question on gpt-6.2-sol, the 1024-token answer at low effort with room to reason', async () => {
    answerInOrder([classification(2, 'moderate'), 'Plans start at $19/month; the Starter plan covers one seat.']);

    const result = await routeOnce('How much does it cost?');

    expect(result.answer).toBe('Plans start at $19/month; the Starter plan covers one seat.');
    const [classifier, answer, ...rest] = posted();
    expect(rest).toEqual([]);
    expect([classifier.model, answer.model]).toEqual(['gpt-6-luna', 'gpt-6.2-sol']);
    expect(answer).toMatchObject({ reasoning_effort: 'low', max_completion_tokens: 1024 + 1024 });
    expect(answer).not.toHaveProperty('max_tokens');
    expect(answer).not.toHaveProperty('temperature');
  });
});
