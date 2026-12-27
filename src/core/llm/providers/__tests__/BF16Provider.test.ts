/**
 * @fileoverview Unit and mocked-HTTP integration tests for {@link BF16Provider}.
 *
 * Runs the real `OpenAIProvider` delegate against a stubbed `fetch` (zero live
 * network calls) and verifies:
 * - Static model catalog (all 11 active models, 1M context, 131K output, pricing, capabilities)
 * - Initialization, re-initialization failure sync, and key-pool strategy isolation
 * - Request building: base URL, auth header, `store` stripping, foreign-vendor param stripping,
 *   `effort` / `thinking: false` mapping to 6-level `reasoning_effort`, structured outputs, tools
 * - Response parsing: text, tool calls, cache-read usage, `X-BF16-Cost-USD` reported cost header
 * - Streaming: incremental text deltas, tool-call deltas, SSE keepalives, final usage & cost,
 *   mid-stream error handling, and AbortSignal cancellation
 * - Error mapping: 401 auth failure, 429 rate limit, 500 server error, malformed JSON, embeddings refusal
 * - Health checks via `GET /v1/models` (not `/v1/models/:id`)
 * - Registration in `AIModelProviderManager`, `PROVIDER_DEFAULTS`, `resolveModelOption`
 *   (including `bf16/auto*` smart router aliases), and `autoDetectProvider`
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

import {
  BF16Provider,
  BF16_CHEAP_MODEL,
  BF16_COST_HEADER,
  BF16_DEFAULT_BASE_URL,
  BF16_DEFAULT_MODEL,
} from '../implementations/BF16Provider';
import { AIModelProviderManager } from '../AIModelProviderManager';
import { PROVIDER_DEFAULTS, autoDetectProvider } from '../../../../api/runtime/provider-defaults.js';
import { resolveModelOption, routedProviderOf } from '../../../../api/model.js';
import { resolveFallbackChain } from '../../../../api/generateText.js';
import { reconstructStream } from '../../streaming/StreamingReconstructor';
import type { ModelCompletionResponse } from '../IProvider';

const ALL_EXPECTED_MODEL_IDS = [
  'deepseek/deepseek-v4.1-flash-uncensored',
  'deepseek/deepseek-v4.1-flash-uncensored-fast',
  'qwen/qwen4-35b-a3b-uncensored',
  'zai-org/glm-5.3-flash-uncensored',
  'zai-org/glm-5.3-uncensored',
  'zai-org/glm-5.4-uncensored',
  'moonshotai/kimi-k3.1-pro-uncensored',
  'bf16/auto',
  'bf16/auto:fast',
  'bf16/auto:coding',
  'bf16/auto:reasoning',
] as const;

function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...extraHeaders },
  });
}

function modelsListResponse(): Response {
  return jsonResponse({
    object: 'list',
    data: ALL_EXPECTED_MODEL_IDS.map((id) => ({
      id,
      object: 'model',
      created: 1794506642,
      owned_by: id.split('/')[0],
    })),
  });
}

function sseResponse(
  frames: string[],
  extraHeaders: Record<string, string> = {},
): Response {
  const payload = frames.join('');
  return new Response(payload, {
    status: 200,
    headers: { 'content-type': 'text/event-stream', ...extraHeaders },
  });
}

function postCalls(): Array<{ url: string; headers: Record<string, string>; body: Record<string, any> }> {
  return fetchMock.mock.calls
    .filter(([, init]) => (init as { method?: string } | undefined)?.method === 'POST')
    .map(([url, init]) => {
      const req = init as { headers?: Record<string, string>; body?: unknown };
      return {
        url: String(url),
        headers: (req.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(req.body ?? '{}')) as Record<string, any>,
      };
    });
}

function getCalls(): string[] {
  return fetchMock.mock.calls
    .filter(([, init]) => ((init as { method?: string } | undefined)?.method ?? 'GET') === 'GET')
    .map(([url]) => String(url));
}

describe('BF16Provider', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (_url: unknown, init?: { method?: string }) => {
      if (((init?.method ?? 'GET').toUpperCase()) === 'GET') {
        return modelsListResponse();
      }
      return jsonResponse({
        id: 'chatcmpl-bf16-1',
        object: 'chat.completion',
        created: 1794506642,
        model: BF16_DEFAULT_MODEL,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'Hello from bf16.' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
      });
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  // =========================================================================
  // Identity & Model Catalog
  // =========================================================================

  describe('identity and model catalog', () => {
    it('exposes stable providerId and default constants', () => {
      const provider = new BF16Provider();
      expect(provider.providerId).toBe('bf16');
      expect(provider.isInitialized).toBe(false);
      expect(BF16_DEFAULT_BASE_URL).toBe('https://api.bf16.ai/v1');
      expect(BF16_DEFAULT_MODEL).toBe('deepseek/deepseek-v4.1-flash-uncensored');
      expect(BF16_CHEAP_MODEL).toBe('qwen/qwen4-35b-a3b-uncensored');
    });

    it('lists all 11 live bf16.ai models with 1M context, 131K output, and accurate capabilities', async () => {
      const provider = new BF16Provider();
      await provider.initialize({ apiKey: 'sk-bf16-v1-catalog' });
      const models = await provider.listAvailableModels();
      expect(models.map((m) => m.modelId)).toEqual([...ALL_EXPECTED_MODEL_IDS]);

      for (const m of models) {
        expect(m.providerId).toBe('bf16');
        expect(m.contextWindowSize).toBe(1_048_576);
        expect(m.outputTokenLimit).toBe(131_072);
        expect(m.supportsStreaming).toBe(true);
        expect(m.status).toBe('active');
        expect(m.capabilities).toEqual(expect.arrayContaining(['chat', 'tool_use', 'json_mode']));
      }

      const byId = new Map(models.map((m) => [m.modelId, m]));
      expect(byId.get('deepseek/deepseek-v4.1-flash-uncensored')).toMatchObject({
        isDefaultModel: true,
        pricePer1MTokensInput: 0.0765,
        pricePer1MTokensOutput: 0.342,
        pricePer1MTokensCacheRead: 0.03,
        capabilities: ['chat', 'tool_use', 'json_mode', 'vision_input'],
      });
      expect(byId.get('deepseek/deepseek-v4.1-flash-uncensored-fast')).toMatchObject({
        pricePer1MTokensInput: 0.108,
        pricePer1MTokensOutput: 0.405,
        pricePer1MTokensCacheRead: 0.05,
      });
      expect(byId.get('qwen/qwen4-35b-a3b-uncensored')).toMatchObject({
        pricePer1MTokensInput: 0.058,
        pricePer1MTokensOutput: 0.34,
        capabilities: ['chat', 'tool_use', 'json_mode', 'vision_input'],
      });
      expect(byId.get('zai-org/glm-5.3-flash-uncensored')).toMatchObject({
        pricePer1MTokensInput: 0.3,
        pricePer1MTokensOutput: 1.12,
        capabilities: ['chat', 'tool_use', 'json_mode', 'vision_input'],
      });
      // GLM-5.3 Flagship is text-only (supports_vision: false on live /v1/models).
      expect(byId.get('zai-org/glm-5.3-uncensored')).toMatchObject({
        pricePer1MTokensInput: 1.35,
        pricePer1MTokensOutput: 4.2,
        capabilities: ['chat', 'tool_use', 'json_mode'],
      });
      expect(byId.get('zai-org/glm-5.3-uncensored')?.capabilities).not.toContain('vision_input');
      expect(byId.get('zai-org/glm-5.4-uncensored')).toMatchObject({
        pricePer1MTokensInput: 2,
        pricePer1MTokensOutput: 4.4,
        pricePer1MTokensCacheRead: 0.28,
        capabilities: ['chat', 'tool_use', 'json_mode', 'vision_input'],
      });
      expect(byId.get('zai-org/glm-5.4-uncensored')?.description).toMatch(/slower than GLM-5\.3/i);
      expect(byId.get('moonshotai/kimi-k3.1-pro-uncensored')).toMatchObject({
        pricePer1MTokensInput: 1.95,
        pricePer1MTokensOutput: 6.9,
        capabilities: ['chat', 'tool_use', 'json_mode', 'vision_input'],
      });
      await provider.shutdown();
    });

    it('filters models by capability and looks up individual entries via getModelInfo', async () => {
      const provider = new BF16Provider();
      await provider.initialize({ apiKey: 'sk-bf16-v1-filter' });
      const visionModels = await provider.listAvailableModels({ capability: 'vision_input' });
      expect(visionModels).toHaveLength(10);
      expect(visionModels.map((m) => m.modelId)).not.toContain('zai-org/glm-5.3-uncensored');

      const embeddingModels = await provider.listAvailableModels({ capability: 'embeddings' });
      expect(embeddingModels).toEqual([]);

      const info = await provider.getModelInfo('bf16/auto:coding');
      expect(info?.modelId).toBe('bf16/auto:coding');
      expect(await provider.getModelInfo('nonexistent/model')).toBeUndefined();
      await provider.shutdown();
    });

    it('returns defensive copies from listAvailableModels and getModelInfo so caller mutations cannot leak', async () => {
      const providerA = new BF16Provider();
      await providerA.initialize({ apiKey: 'sk-bf16-v1-copy-a' });
      const listed = await providerA.listAvailableModels();
      listed[0].displayName = 'mutated-display';
      listed[0].capabilities.push('mutated_cap');

      const info = await providerA.getModelInfo(BF16_DEFAULT_MODEL);
      expect(info?.displayName).toBe('DeepSeek V4.1 Flash 1214 (Uncensored)');
      expect(info?.capabilities).not.toContain('mutated_cap');

      info!.displayName = 'mutated-info';
      info!.capabilities.pop();

      const providerB = new BF16Provider();
      await providerB.initialize({ apiKey: 'sk-bf16-v1-copy-b' });
      const fresh = await providerB.getModelInfo(BF16_DEFAULT_MODEL);
      expect(fresh?.displayName).toBe('DeepSeek V4.1 Flash 1214 (Uncensored)');
      expect(fresh?.capabilities).toEqual(['chat', 'tool_use', 'json_mode', 'vision_input']);

      await providerA.shutdown();
      await providerB.shutdown();
    });

    it('guards listAvailableModels and getModelInfo before initialization, after failed initialization, and after shutdown', async () => {
      const provider = new BF16Provider();
      await expect(provider.listAvailableModels()).rejects.toThrow(/not initialized/i);
      await expect(provider.getModelInfo(BF16_DEFAULT_MODEL)).rejects.toThrow(/not initialized/i);

      await provider.initialize({ apiKey: 'sk-bf16-v1-ok' });
      expect((await provider.listAvailableModels()).length).toBe(11);
      expect((await provider.getModelInfo(BF16_DEFAULT_MODEL))?.modelId).toBe(BF16_DEFAULT_MODEL);

      // Failed re-initialization resets isInitialized to false and re-engages the guard.
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ error: { message: 'Invalid API key', type: 'authentication_error' } }, 401),
      );
      await expect(provider.initialize({ apiKey: 'sk-bf16-v1-bad' })).rejects.toThrow(/401|Invalid API key/i);
      await expect(provider.listAvailableModels()).rejects.toThrow(/not initialized/i);
      await expect(provider.getModelInfo(BF16_DEFAULT_MODEL)).rejects.toThrow(/not initialized/i);

      // Re-initialize cleanly, then verify shutdown re-engages the guard.
      await provider.initialize({ apiKey: 'sk-bf16-v1-ok2' });
      expect((await provider.getModelInfo(BF16_DEFAULT_MODEL))?.modelId).toBe(BF16_DEFAULT_MODEL);
      await provider.shutdown();
      await expect(provider.listAvailableModels()).rejects.toThrow(/not initialized/i);
      await expect(provider.getModelInfo(BF16_DEFAULT_MODEL)).rejects.toThrow(/not initialized/i);
    });
  });

  // =========================================================================
  // Initialization, Health Checks & Shutdown
  // =========================================================================

  describe('lifecycle and health checks', () => {
    it('throws when API key is missing and stays uninitialized', async () => {
      const provider = new BF16Provider();
      await expect(provider.initialize({ apiKey: '' })).rejects.toThrow('BF16_API_KEY');
      expect(provider.isInitialized).toBe(false);
    });

    it('initializes against https://api.bf16.ai/v1 and defaults to deepseek/deepseek-v4.1-flash-uncensored', async () => {
      const provider = new BF16Provider();
      await provider.initialize({ apiKey: 'sk-bf16-v1-test' });
      expect(provider.isInitialized).toBe(true);
      expect(provider.defaultModelId).toBe(BF16_DEFAULT_MODEL);
      expect(getCalls()).toContain('https://api.bf16.ai/v1/models');
      await provider.shutdown();
      expect(provider.isInitialized).toBe(false);
    });

    it('syncs isInitialized to false when re-initialization fails with 401', async () => {
      const provider = new BF16Provider();
      await provider.initialize({ apiKey: 'sk-bf16-v1-good' });
      expect(provider.isInitialized).toBe(true);

      fetchMock.mockResolvedValueOnce(
        jsonResponse({ error: { message: 'Invalid API key', type: 'authentication_error' } }, 401),
      );
      await expect(provider.initialize({ apiKey: 'sk-bf16-v1-bad' })).rejects.toThrow(/401|Invalid API key/i);
      expect(provider.isInitialized).toBe(false);
      expect(await provider.checkHealth()).toMatchObject({ isHealthy: false });
    });

    it('checkHealth returns unhealthy without network before initialize, and queries GET /v1/models once initialized', async () => {
      const provider = new BF16Provider();
      const before = await provider.checkHealth();
      expect(before.isHealthy).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();

      await provider.initialize({ apiKey: 'sk-bf16-v1-health' });
      fetchMock.mockClear();

      const healthy = await provider.checkHealth();
      expect(healthy).toEqual({ isHealthy: true });
      // Must query /models (not /models/{encodedId}, which returns 404 on api.bf16.ai).
      expect(getCalls()).toEqual(['https://api.bf16.ai/v1/models']);

      fetchMock.mockResolvedValueOnce(
        jsonResponse({ error: { message: 'Unauthorized' } }, 401),
      );
      const unhealthy = await provider.checkHealth();
      expect(unhealthy.isHealthy).toBe(false);

      await provider.shutdown();
    });

    it('reads non-default key-pool strategy from AGENTOS_KEY_POOL_STRATEGY_BF16 and ignores OPENAI', async () => {
      vi.stubEnv('AGENTOS_KEY_POOL_STRATEGY_OPENAI', 'round-robin');
      vi.stubEnv('AGENTOS_KEY_POOL_STRATEGY_BF16', 'ordered');

      const orderedProvider = new BF16Provider();
      await orderedProvider.initialize({ apiKey: 'sk-bf16-v1-a,sk-bf16-v1-b' });
      const orderedDelegate = (orderedProvider as any).delegate as { config?: { keyPool?: { strategy?: string } } };
      expect(orderedDelegate.config?.keyPool?.strategy).toBe('ordered');
      await orderedProvider.shutdown();

      vi.stubEnv('AGENTOS_KEY_POOL_STRATEGY_OPENAI', 'ordered');
      vi.stubEnv('AGENTOS_KEY_POOL_STRATEGY_BF16', '');
      vi.stubEnv('AGENTOS_KEY_POOL_STRATEGY', '');

      const defaultProvider = new BF16Provider();
      await defaultProvider.initialize({ apiKey: 'sk-bf16-v1-c,sk-bf16-v1-d' });
      const defaultDelegate = (defaultProvider as any).delegate as { config?: { keyPool?: { strategy?: string } } };
      expect(defaultDelegate.config?.keyPool?.strategy).toBe('round-robin');
      await defaultProvider.shutdown();
    });
  });

  // =========================================================================
  // Request Building & Response Parsing
  // =========================================================================

  describe('request building and response parsing', () => {
    it('sends completion requests to https://api.bf16.ai/v1/chat/completions with exact model id and strips store', async () => {
      const provider = new BF16Provider();
      await provider.initialize({ apiKey: 'sk-bf16-v1-req' });

      const res = await provider.generateCompletion(
        'bf16/auto:coding',
        [{ role: 'user', content: 'Write a quicksort.' }],
        { temperature: 0.2, maxTokens: 512, store: true },
      );

      const [post] = postCalls();
      expect(post.url).toBe('https://api.bf16.ai/v1/chat/completions');
      expect(post.headers.Authorization).toBe('Bearer sk-bf16-v1-req');
      expect(post.body.model).toBe('bf16/auto:coding');
      expect(post.body.temperature).toBe(0.2);
      expect(post.body.max_tokens).toBe(512);
      expect(post.body).not.toHaveProperty('store');
      expect(res.choices[0]?.message.content).toBe('Hello from bf16.');
      expect(res.usage?.totalTokens).toBe(16);

      await provider.shutdown();
    });

    it('maps AgentOS effort and thinking: false to bf16 6-level reasoning_effort while respecting explicit overrides', async () => {
      const provider = new BF16Provider();
      await provider.initialize({ apiKey: 'sk-bf16-v1-effort' });

      await provider.generateCompletion(BF16_DEFAULT_MODEL, [{ role: 'user', content: 'a' }], { effort: 'none' });
      await provider.generateCompletion(BF16_DEFAULT_MODEL, [{ role: 'user', content: 'b' }], { effort: 'xhigh' });
      await provider.generateCompletion(BF16_DEFAULT_MODEL, [{ role: 'user', content: 'c' }], { effort: 'max' });
      await provider.generateCompletion(BF16_DEFAULT_MODEL, [{ role: 'user', content: 'd' }], { thinking: false });
      await provider.generateCompletion(BF16_DEFAULT_MODEL, [{ role: 'user', content: 'e' }], {
        effort: 'low',
        customModelParams: { reasoning_effort: 'high' },
      });

      const bodies = postCalls().map((c) => c.body);
      expect(bodies[0].reasoning_effort).toBe('off');
      expect(bodies[1].reasoning_effort).toBe('xhigh');
      expect(bodies[2].reasoning_effort).toBe('max');
      expect(bodies[3].reasoning_effort).toBe('off');
      expect(bodies[4].reasoning_effort).toBe('high');

      // Unrecognized effort falls through to `thinking: false` -> reasoning_effort: 'off'.
      await provider.generateCompletion(BF16_DEFAULT_MODEL, [{ role: 'user', content: 'hi' }], {
        effort: 'invalid' as never,
        thinking: false,
      });
      await provider.generateCompletion(BF16_DEFAULT_MODEL, [{ role: 'user', content: 'hi' }], {
        effort: 'invalid' as never,
      });
      // Explicit customModelParams.reasoning_effort still takes precedence, and `minimal` maps to `low`.
      await provider.generateCompletion(BF16_DEFAULT_MODEL, [{ role: 'user', content: 'hi' }], {
        effort: 'invalid' as never,
        thinking: false,
        customModelParams: { reasoning_effort: 'high' },
      });
      await provider.generateCompletion(BF16_DEFAULT_MODEL, [{ role: 'user', content: 'hi' }], {
        effort: 'minimal' as never,
      });

      const updatedBodies = postCalls().map((c) => c.body);
      expect(updatedBodies[5].reasoning_effort).toBe('off');
      expect(updatedBodies[6].reasoning_effort).toBeUndefined();
      expect(updatedBodies[7].reasoning_effort).toBe('high');
      expect(updatedBodies[8].reasoning_effort).toBe('low');

      await provider.shutdown();
    });

    it('strips foreign vendor params (OpenRouter, Venice, Gemini, Anthropic) on failover legs', async () => {
      const provider = new BF16Provider();
      await provider.initialize({ apiKey: 'sk-bf16-v1-strip' });

      await provider.generateCompletion(BF16_DEFAULT_MODEL, [{ role: 'user', content: 'hi' }], {
        customModelParams: {
          provider: { zdr: true },
          models: ['other/model'],
          venice_parameters: { include_venice_system_prompt: false },
          thinkingConfig: { thinkingBudget: 1024 },
          output_config: { effort: 'high' },
          seed: 42,
        },
      });

      const [post] = postCalls();
      expect(post.body.provider).toBeUndefined();
      expect(post.body.models).toBeUndefined();
      expect(post.body.venice_parameters).toBeUndefined();
      expect(post.body.thinkingConfig).toBeUndefined();
      expect(post.body.output_config).toBeUndefined();
      expect(post.body.seed).toBe(42);

      await provider.shutdown();
    });

    it('forwards structured output responseFormat and tool definitions', async () => {
      const provider = new BF16Provider();
      await provider.initialize({ apiKey: 'sk-bf16-v1-tools' });

      fetchMock.mockResolvedValueOnce(
        jsonResponse(
          {
            id: 'chatcmpl-tools',
            object: 'chat.completion',
            created: 1794506642,
            model: BF16_DEFAULT_MODEL,
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'call_1',
                      type: 'function',
                      function: { name: 'get_weather', arguments: '{"city":"Singapore"}' },
                    },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
            usage: {
              prompt_tokens: 100,
              completion_tokens: 20,
              total_tokens: 120,
              prompt_tokens_details: { cached_tokens: 40 },
            },
          },
          200,
          { [BF16_COST_HEADER]: '0.000038' },
        ),
      );

      const res = await provider.generateCompletion(
        BF16_DEFAULT_MODEL,
        [{ role: 'user', content: 'Weather in Singapore?' }],
        {
          tools: [
            {
              type: 'function',
              function: {
                name: 'get_weather',
                parameters: { type: 'object', properties: { city: { type: 'string' } } },
              },
            },
          ],
          toolChoice: 'auto',
          responseFormat: {
            type: 'json_schema',
            json_schema: {
              name: 'Weather',
              strict: true,
              schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'], additionalProperties: false },
            },
          },
        },
      );

      const [post] = postCalls();
      expect(post.body.tools).toHaveLength(1);
      expect(post.body.tool_choice).toBe('auto');
      expect(post.body.response_format?.type).toBe('json_schema');
      expect(res.choices[0]?.message.tool_calls?.[0]?.function.name).toBe('get_weather');
      expect(res.usage?.cacheReadInputTokens).toBe(40);
      expect(res.usage?.costUSD).toBeCloseTo(0.000038, 9);

      await provider.shutdown();
    });

    it('leaves usage.costUSD undefined when X-BF16-Cost-USD is absent rather than inventing OpenAI list prices', async () => {
      const provider = new BF16Provider();
      await provider.initialize({ apiKey: 'sk-bf16-v1-nocost' });

      const res = await provider.generateCompletion(
        BF16_DEFAULT_MODEL,
        [{ role: 'user', content: 'hi' }],
        {},
      );
      expect(res.usage?.costUSD).toBeUndefined();

      await provider.shutdown();
    });
  });

  // =========================================================================
  // Streaming
  // =========================================================================

  describe('streaming completions', () => {
    it('streams incremental text deltas, ignores SSE keepalives, and emits terminal usage with cost', async () => {
      const provider = new BF16Provider();
      await provider.initialize({ apiKey: 'sk-bf16-v1-stream' });

      fetchMock.mockResolvedValueOnce(
        sseResponse([
          ': keepalive\n\n',
          `data: ${JSON.stringify({
            id: 'chatcmpl-s1',
            object: 'chat.completion.chunk',
            created: 1794506642,
            model: BF16_DEFAULT_MODEL,
            choices: [{ index: 0, delta: { role: 'assistant', content: 'Hello ' }, finish_reason: null }],
          })}\n\n`,
          `data: ${JSON.stringify({
            id: 'chatcmpl-s1',
            object: 'chat.completion.chunk',
            created: 1794506642,
            model: BF16_DEFAULT_MODEL,
            choices: [{ index: 0, delta: { content: 'world!' }, finish_reason: 'stop' }],
          })}\n\n`,
          `data: ${JSON.stringify({
            id: 'chatcmpl-s1',
            object: 'chat.completion.chunk',
            created: 1794506642,
            model: BF16_DEFAULT_MODEL,
            choices: [],
            usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12, cost: 0.0000042 },
          })}\n\n`,
          'data: [DONE]\n\n',
        ]),
      );

      const chunks: ModelCompletionResponse[] = [];
      for await (const chunk of provider.generateCompletionStream(
        BF16_DEFAULT_MODEL,
        [{ role: 'user', content: 'Say hello' }],
        { effort: 'medium', store: false },
      )) {
        chunks.push(chunk);
      }

      const [post] = postCalls();
      expect(post.body.stream).toBe(true);
      expect(post.body.reasoning_effort).toBe('medium');
      expect(post.body).not.toHaveProperty('store');

      const text = chunks.map((c) => c.responseTextDelta ?? '').join('');
      expect(text).toBe('Hello world!');
      const last = chunks.at(-1);
      expect(last?.isFinal).toBe(true);
      expect(last?.usage?.totalTokens).toBe(12);
      expect(last?.usage?.costUSD).toBeCloseTo(0.0000042, 9);

      await provider.shutdown();
    });

    it('carries streaming X-BF16-Cost-USD response header onto terminal usage when SSE omits inline cost', async () => {
      const provider = new BF16Provider();
      await provider.initialize({ apiKey: 'sk-bf16-v1-stream-hdr' });

      // Case 1: trailing SSE usage chunk without inline `cost` inherits X-BF16-Cost-USD header.
      fetchMock.mockResolvedValueOnce(
        sseResponse(
          [
            `data: ${JSON.stringify({
              id: 'chatcmpl-hdr1',
              object: 'chat.completion.chunk',
              created: 1794506642,
              model: BF16_DEFAULT_MODEL,
              choices: [{ index: 0, delta: { role: 'assistant', content: 'Hi' }, finish_reason: 'stop' }],
            })}\n\n`,
            `data: ${JSON.stringify({
              id: 'chatcmpl-hdr1',
              object: 'chat.completion.chunk',
              created: 1794506642,
              model: BF16_DEFAULT_MODEL,
              choices: [],
              usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
            })}\n\n`,
            'data: [DONE]\n\n',
          ],
          { [BF16_COST_HEADER]: '0.000071' },
        ),
      );

      const chunksWithUsage: ModelCompletionResponse[] = [];
      for await (const chunk of provider.generateCompletionStream(
        BF16_DEFAULT_MODEL,
        [{ role: 'user', content: 'Hi' }],
        {},
      )) {
        chunksWithUsage.push(chunk);
      }
      expect(chunksWithUsage.filter((c) => c.isFinal)).toHaveLength(1);
      expect(chunksWithUsage.at(-1)?.isFinal).toBe(true);
      expect(chunksWithUsage.at(-1)?.choices[0]?.finishReason).toBe('stop');
      expect(chunksWithUsage.map((c) => c.responseTextDelta ?? '').join('')).toBe('Hi');
      expect(chunksWithUsage.at(-1)?.usage?.totalTokens).toBe(12);
      expect(chunksWithUsage.at(-1)?.usage?.costUSD).toBeCloseTo(0.000071, 9);

      // Case 2: inline SSE `usage.cost` takes precedence over header fallback.
      fetchMock.mockResolvedValueOnce(
        sseResponse(
          [
            `data: ${JSON.stringify({
              id: 'chatcmpl-hdr2',
              object: 'chat.completion.chunk',
              created: 1794506642,
              model: BF16_DEFAULT_MODEL,
              choices: [{ index: 0, delta: { role: 'assistant', content: 'Hi' }, finish_reason: 'stop' }],
            })}\n\n`,
            `data: ${JSON.stringify({
              id: 'chatcmpl-hdr2',
              object: 'chat.completion.chunk',
              created: 1794506642,
              model: BF16_DEFAULT_MODEL,
              choices: [],
              usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12, cost: 0.000099 },
            })}\n\n`,
            'data: [DONE]\n\n',
          ],
          { [BF16_COST_HEADER]: '0.000071' },
        ),
      );

      const chunksInlineWins: ModelCompletionResponse[] = [];
      for await (const chunk of provider.generateCompletionStream(
        BF16_DEFAULT_MODEL,
        [{ role: 'user', content: 'Hi' }],
        {},
      )) {
        chunksInlineWins.push(chunk);
      }
      expect(chunksInlineWins.filter((c) => c.isFinal)).toHaveLength(1);
      expect(chunksInlineWins.at(-1)?.usage?.costUSD).toBeCloseTo(0.000099, 9);

      // Case 3: header-only cost when SSE emits no usage chunk at all attaches to the retained
      // finish-bearing chunk so exactly one `isFinal: true` chunk is emitted while preserving
      // finishReason (e.g. `length`) without repeating text or tool-call deltas.
      fetchMock.mockResolvedValueOnce(
        sseResponse(
          [
            `data: ${JSON.stringify({
              id: 'chatcmpl-hdr3',
              object: 'chat.completion.chunk',
              created: 1794506642,
              model: BF16_DEFAULT_MODEL,
              choices: [{ index: 0, delta: { role: 'assistant', content: 'Hi' }, finish_reason: null }],
            })}\n\n`,
            `data: ${JSON.stringify({
              id: 'chatcmpl-hdr3',
              object: 'chat.completion.chunk',
              created: 1794506642,
              model: BF16_DEFAULT_MODEL,
              choices: [{ index: 0, delta: {}, finish_reason: 'length' }],
            })}\n\n`,
            'data: [DONE]\n\n',
          ],
          { [BF16_COST_HEADER]: '0.000055' },
        ),
      );

      const chunksHeaderOnly: ModelCompletionResponse[] = [];
      for await (const chunk of provider.generateCompletionStream(
        BF16_DEFAULT_MODEL,
        [{ role: 'user', content: 'Hi' }],
        {},
      )) {
        chunksHeaderOnly.push(chunk);
      }
      expect(chunksHeaderOnly.filter((c) => c.isFinal)).toHaveLength(1);
      expect(chunksHeaderOnly.map((c) => c.responseTextDelta ?? '').join('')).toBe('Hi');
      const terminalHeaderChunk = chunksHeaderOnly.at(-1);
      expect(terminalHeaderChunk?.isFinal).toBe(true);
      expect(terminalHeaderChunk?.usage?.costUSD).toBeCloseTo(0.000055, 9);
      expect(terminalHeaderChunk?.choices[0]?.finishReason).toBe('length');
      expect(terminalHeaderChunk?.choices[0]?.message?.content).toBeNull();
      expect(terminalHeaderChunk?.responseTextDelta).toBeUndefined();
      expect(terminalHeaderChunk?.toolCallsDeltas).toBeUndefined();

      // Verify single-chunk finish-bearing stream with text delta + header-only cost emits
      // exactly one `isFinal: true` chunk and StreamingReconstructor keeps fullText + finishReason === 'length'.
      fetchMock.mockResolvedValueOnce(
        sseResponse(
          [
            `data: ${JSON.stringify({
              id: 'chatcmpl-hdr4',
              object: 'chat.completion.chunk',
              created: 1794506642,
              model: BF16_DEFAULT_MODEL,
              choices: [{ index: 0, delta: { role: 'assistant', content: 'Cut off' }, finish_reason: 'length' }],
            })}\n\n`,
            'data: [DONE]\n\n',
          ],
          { [BF16_COST_HEADER]: '0.000055' },
        ),
      );
      const singleChunkFrames: ModelCompletionResponse[] = [];
      const singleChunkStream = (async function* () {
        for await (const chunk of provider.generateCompletionStream(
          BF16_DEFAULT_MODEL,
          [{ role: 'user', content: 'Hi' }],
          {},
        )) {
          singleChunkFrames.push(chunk);
          yield chunk;
        }
      })();
      const reconstructed = await reconstructStream(singleChunkStream);
      expect(singleChunkFrames.filter((c) => c.isFinal)).toHaveLength(1);
      expect(reconstructed.fullText).toBe('Cut off');
      expect(reconstructed.finalChunk?.choices[0]?.finishReason).toBe('length');
      expect(reconstructed.usage?.costUSD).toBeCloseTo(0.000055, 9);

      await provider.shutdown();
    });

    it('streams incremental tool-call argument deltas and emits terminal chunk', async () => {
      const provider = new BF16Provider();
      await provider.initialize({ apiKey: 'sk-bf16-v1-stream-tools' });

      fetchMock.mockResolvedValueOnce(
        sseResponse([
          `data: ${JSON.stringify({
            id: 'chatcmpl-st1',
            object: 'chat.completion.chunk',
            created: 1794506642,
            model: BF16_DEFAULT_MODEL,
            choices: [
              {
                index: 0,
                delta: {
                  role: 'assistant',
                  tool_calls: [{ index: 0, id: 'call_s1', type: 'function', function: { name: 'lookup', arguments: '{"q":' } }],
                },
                finish_reason: null,
              },
            ],
          })}\n\n`,
          `data: ${JSON.stringify({
            id: 'chatcmpl-st1',
            object: 'chat.completion.chunk',
            created: 1794506642,
            model: BF16_DEFAULT_MODEL,
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [{ index: 0, function: { arguments: '"bf16"}' } }],
                },
                finish_reason: 'tool_calls',
              },
            ],
          })}\n\n`,
          'data: [DONE]\n\n',
        ]),
      );

      const chunks: ModelCompletionResponse[] = [];
      for await (const chunk of provider.generateCompletionStream(
        BF16_DEFAULT_MODEL,
        [{ role: 'user', content: 'Look up bf16' }],
        {},
      )) {
        chunks.push(chunk);
      }

      const assembledArgs = chunks
        .flatMap((c) => c.toolCallsDeltas ?? [])
        .map((d) => d.function?.arguments_delta ?? '')
        .join('');
      expect(assembledArgs).toBe('{"q":"bf16"}');
      expect(chunks.at(-1)?.isFinal).toBe(true);

      await provider.shutdown();
    });

    it('emits terminal abort chunk without throwing when AbortSignal is already aborted', async () => {
      const provider = new BF16Provider();
      await provider.initialize({ apiKey: 'sk-bf16-v1-abort' });

      const controller = new AbortController();
      controller.abort();

      const chunks: ModelCompletionResponse[] = [];
      for await (const chunk of provider.generateCompletionStream(
        BF16_DEFAULT_MODEL,
        [{ role: 'user', content: 'hi' }],
        { abortSignal: controller.signal },
      )) {
        chunks.push(chunk);
      }

      expect(postCalls()).toHaveLength(0);
      expect(chunks.at(-1)?.isFinal).toBe(true);
      expect(chunks.at(-1)?.error?.type).toBe('abort');

      await provider.shutdown();
    });
  });

  // =========================================================================
  // Error Handling & Embeddings Boundary
  // =========================================================================

  describe('error handling', () => {
    it('surfaces 401 auth failure clearly', async () => {
      const provider = new BF16Provider();
      await provider.initialize({ apiKey: 'sk-bf16-v1-err' });

      fetchMock.mockResolvedValueOnce(
        jsonResponse({ error: { message: 'Invalid bf16 API key', type: 'authentication_error' } }, 401),
      );

      await expect(
        provider.generateCompletion(BF16_DEFAULT_MODEL, [{ role: 'user', content: 'hi' }], { maxAttempts: 1 }),
      ).rejects.toThrow(/401|Invalid bf16 API key/i);

      await provider.shutdown();
    });

    it('surfaces 429 rate limit error cleanly when attempts are exhausted', async () => {
      const provider = new BF16Provider();
      await provider.initialize({ apiKey: 'sk-bf16-v1-rl' });

      fetchMock.mockResolvedValueOnce(
        jsonResponse(
          { error: { message: 'Rate limit exceeded', type: 'rate_limit_error' } },
          429,
          { 'retry-after': '1' },
        ),
      );

      await expect(
        provider.generateCompletion(BF16_DEFAULT_MODEL, [{ role: 'user', content: 'hi' }], { maxAttempts: 1 }),
      ).rejects.toThrow(/429|Rate limit/i);

      await provider.shutdown();
    });

    it('handles malformed JSON response without crashing silently', async () => {
      const provider = new BF16Provider();
      await provider.initialize({ apiKey: 'sk-bf16-v1-malformed' });

      fetchMock.mockResolvedValueOnce(
        new Response('not-valid-json{{{', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );

      await expect(
        provider.generateCompletion(BF16_DEFAULT_MODEL, [{ role: 'user', content: 'hi' }], { maxAttempts: 1 }),
      ).rejects.toThrow();

      await provider.shutdown();
    });

    it('rejects embeddings clearly before making any HTTP call', async () => {
      const provider = new BF16Provider();
      await provider.initialize({ apiKey: 'sk-bf16-v1-embed' });
      fetchMock.mockClear();

      await expect(provider.generateEmbeddings('any-model', ['hello'])).rejects.toThrow(/embeddings/i);
      expect(fetchMock).not.toHaveBeenCalled();

      await provider.shutdown();
    });
  });

  // =========================================================================
  // Manager, Defaults & Model Resolution Integration
  // =========================================================================

  describe('AgentOS registration and model resolution', () => {
    it('registers and initializes under AIModelProviderManager as providerId "bf16"', async () => {
      const manager = new AIModelProviderManager();
      await manager.initialize({
        providers: [
          {
            providerId: 'bf16',
            enabled: true,
            isDefault: true,
            config: { apiKey: 'sk-bf16-v1-mgr' },
          },
        ],
      });

      const provider = manager.getProvider('bf16');
      expect(provider).toBeInstanceOf(BF16Provider);
      expect(manager.getDefaultProvider()).toBe(provider);
      expect(manager.getProviderForModel('deepseek/deepseek-v4.1-flash-uncensored')).toBe(provider);
      expect(manager.getProviderForModel('bf16/auto:fast')).toBe(provider);

      await manager.shutdown();
    });

    it('keeps PROVIDER_DEFAULTS in step with the catalog and auto-detects BF16_API_KEY', async () => {
      const provider = new BF16Provider();
      await provider.initialize({ apiKey: 'sk-bf16-v1-defaults' });
      const ids = (await provider.listAvailableModels()).map((m) => m.modelId);
      await provider.shutdown();
      expect(PROVIDER_DEFAULTS.bf16).toEqual({
        text: BF16_DEFAULT_MODEL,
        cheap: BF16_CHEAP_MODEL,
      });
      expect(ids).toContain(PROVIDER_DEFAULTS.bf16.text);
      expect(ids).toContain(PROVIDER_DEFAULTS.bf16.cheap);

      for (const envVar of [
        'OPENROUTER_API_KEY',
        'OPENAI_API_KEY',
        'ANTHROPIC_API_KEY',
        'GEMINI_API_KEY',
        'GROQ_API_KEY',
        'TOGETHER_API_KEY',
        'MISTRAL_API_KEY',
        'XAI_API_KEY',
        'VENICE_API_KEY',
        'REQUESTY_API_KEY',
        'MINIMAX_API_KEY',
        'OPPER_API_KEY',
        'OLLAMA_BASE_URL',
      ]) {
        vi.stubEnv(envVar, '');
      }
      vi.stubEnv('BF16_API_KEY', 'sk-bf16-v1-auto');
      expect(autoDetectProvider('text')).toBe('bf16');
    });

    it('preserves bf16 smart-router aliases through resolveModelOption', () => {
      expect(resolveModelOption({ provider: 'bf16' }, 'text')).toEqual({
        providerId: 'bf16',
        modelId: 'deepseek/deepseek-v4.1-flash-uncensored',
      });
      expect(resolveModelOption({ provider: 'bf16', model: 'bf16/auto' }, 'text')).toEqual({
        providerId: 'bf16',
        modelId: 'bf16/auto',
      });
      expect(resolveModelOption({ provider: 'bf16', model: 'bf16/auto:fast' }, 'text')).toEqual({
        providerId: 'bf16',
        modelId: 'bf16/auto:fast',
      });
      expect(resolveModelOption({ model: 'bf16:bf16/auto:coding' }, 'text')).toEqual({
        providerId: 'bf16',
        modelId: 'bf16/auto:coding',
      });
      expect(resolveModelOption({ model: 'bf16/auto' }, 'text')).toEqual({
        providerId: 'bf16',
        modelId: 'bf16/auto',
      });
      expect(resolveModelOption({ model: 'bf16/auto:fast' }, 'text')).toEqual({
        providerId: 'bf16',
        modelId: 'bf16/auto:fast',
      });
      expect(resolveModelOption({ model: 'bf16/auto:coding' }, 'text')).toEqual({
        providerId: 'bf16',
        modelId: 'bf16/auto:coding',
      });
      expect(resolveModelOption({ model: 'bf16/auto:reasoning' }, 'text')).toEqual({
        providerId: 'bf16',
        modelId: 'bf16/auto:reasoning',
      });
      expect(routedProviderOf({ model: 'bf16/auto:fast' })).toBe('bf16');
      expect(routedProviderOf({ model: 'bf16/auto:coding' })).toBe('bf16');
      expect(() => resolveModelOption({ model: 'openai/gpt-4o:free' }, 'text')).toThrow(/not a provider/i);
      expect(
        resolveModelOption({ model: 'bf16:deepseek/deepseek-v4.1-flash-uncensored' }, 'text'),
      ).toEqual({
        providerId: 'bf16',
        modelId: 'deepseek/deepseek-v4.1-flash-uncensored',
      });
    });

    it('honors bare-model excludedModelIds on BF16 vendor-slug legs without collapsing bf16/auto across providers', () => {
      const skipped: Array<{ provider: string; model?: string; reason: string }> = [];
      const kept = resolveFallbackChain(
        [
          { provider: 'bf16', model: 'deepseek/deepseek-v4.1-flash-uncensored' },
          { provider: 'bf16', model: 'qwen/qwen4-35b-a3b-uncensored' },
        ],
        {
          primary: { provider: 'openai', model: 'gpt-4o' },
          excludedModelIds: ['deepseek-v4.1-flash-uncensored'],
          onSkip: (entry, reason) => skipped.push({ provider: entry.provider, model: entry.model, reason }),
        },
      );
      expect(skipped).toEqual([
        { provider: 'bf16', model: 'deepseek/deepseek-v4.1-flash-uncensored', reason: 'excluded_model' },
      ]);
      expect(kept.map((e) => e.model)).toEqual(['qwen/qwen4-35b-a3b-uncensored']);

      // Excluding `bf16/auto` skips bf16's smart router without excluding OpenRouter's `openrouter/auto`.
      const routerKept = resolveFallbackChain(
        [
          { provider: 'bf16', model: 'bf16/auto' },
          { provider: 'openrouter', model: 'openrouter/auto' },
        ],
        {
          primary: { provider: 'openai', model: 'gpt-4o' },
          excludedModelIds: ['bf16/auto'],
        },
      );
      expect(routerKept.map((e) => `${e.provider}:${e.model}`)).toEqual(['openrouter:openrouter/auto']);
    });
  });
});
