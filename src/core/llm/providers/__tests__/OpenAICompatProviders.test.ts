/**
 * @fileoverview Unit tests for the OpenAI-compatible provider wrappers.
 *
 * Validates that Groq, Together, Mistral, xAI, and Venice providers:
 * - Initialize correctly with proper base URLs
 * - Delegate to the underlying OpenAI provider
 * - Have correct model defaults in their catalogs
 * - Are properly registered in PROVIDER_DEFAULTS and auto-detection
 */

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

// ---------------------------------------------------------------------------
// Mock the OpenAI provider's initialize method so we can capture config
// without making real network calls. The OpenAI provider's init validates
// the API key and calls /models which would fail in a test environment.
// ---------------------------------------------------------------------------

const initializeMock = vi.fn().mockResolvedValue(undefined);
const generateCompletionMock = vi.fn();
const generateCompletionStreamMock = vi.fn();
const shutdownMock = vi.fn().mockResolvedValue(undefined);
const checkHealthMock = vi.fn().mockResolvedValue({ isHealthy: true });

vi.mock('../implementations/OpenAIProvider', () => ({
  OpenAIProvider: vi.fn().mockImplementation(function () {
    return {
      providerId: 'openai',
      isInitialized: true,
      initialize: initializeMock,
      generateCompletion: generateCompletionMock,
      generateCompletionStream: generateCompletionStreamMock,
      shutdown: shutdownMock,
      checkHealth: checkHealthMock,
      listAvailableModels: vi.fn().mockResolvedValue([]),
      getModelInfo: vi.fn().mockResolvedValue(undefined),
      generateEmbeddings: vi.fn(),
    };
  }),
}));

import { GroqProvider } from '../implementations/GroqProvider';
import { TogetherProvider } from '../implementations/TogetherProvider';
import { MistralProvider } from '../implementations/MistralProvider';
import { XAIProvider } from '../implementations/XAIProvider';
import { VeniceProvider } from '../implementations/VeniceProvider';
import { BF16Provider } from '../implementations/BF16Provider';
import { PROVIDER_DEFAULTS, autoDetectProvider } from '../../../../api/runtime/provider-defaults';

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('OpenAI-compatible provider wrappers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // =========================================================================
  // GroqProvider
  // =========================================================================

  describe('GroqProvider', () => {
    it('has providerId "groq"', () => {
      const provider = new GroqProvider();
      expect(provider.providerId).toBe('groq');
    });

    it('initializes with Groq base URL', async () => {
      const provider = new GroqProvider();
      await provider.initialize({ apiKey: 'gsk-test-key' });

      expect(initializeMock).toHaveBeenCalledTimes(1);
      const config = initializeMock.mock.calls[0][0];
      expect(config.apiKey).toBe('gsk-test-key');
      expect(config.baseURL).toBe('https://api.groq.com/openai/v1');
    });

    it('throws when API key is missing', async () => {
      const provider = new GroqProvider();
      await expect(provider.initialize({ apiKey: '' })).rejects.toThrow('API key is required');
    });

    it('defaults to llama-3.3-70b-versatile model', async () => {
      const provider = new GroqProvider();
      await provider.initialize({ apiKey: 'gsk-test' });
      expect(provider.defaultModelId).toBe('llama-3.3-70b-versatile');
    });

    it('lists known Groq models', async () => {
      const provider = new GroqProvider();
      await provider.initialize({ apiKey: 'gsk-test' });
      const models = await provider.listAvailableModels();
      expect(models.length).toBeGreaterThanOrEqual(3);
      const ids = models.map(m => m.modelId);
      expect(ids).toContain('llama-3.3-70b-versatile');
      expect(ids).toContain('mixtral-8x7b-32768');
      expect(ids).toContain('gemma2-9b-it');
      // All models should have providerId "groq"
      for (const m of models) {
        expect(m.providerId).toBe('groq');
      }
    });

    it('delegates generateCompletion to OpenAI provider', async () => {
      const provider = new GroqProvider();
      await provider.initialize({ apiKey: 'gsk-test' });
      await provider.generateCompletion('test-model', [], {});
      expect(generateCompletionMock).toHaveBeenCalledTimes(1);
    });

    it('rejects embeddings (not supported)', async () => {
      const provider = new GroqProvider();
      await provider.initialize({ apiKey: 'gsk-test' });
      await expect(provider.generateEmbeddings('model', ['text'])).rejects.toThrow('embeddings');
    });
  });

  // =========================================================================
  // TogetherProvider
  // =========================================================================

  describe('TogetherProvider', () => {
    it('has providerId "together"', () => {
      const provider = new TogetherProvider();
      expect(provider.providerId).toBe('together');
    });

    it('initializes with Together base URL', async () => {
      const provider = new TogetherProvider();
      await provider.initialize({ apiKey: 'tog-test-key' });

      expect(initializeMock).toHaveBeenCalledTimes(1);
      const config = initializeMock.mock.calls[0][0];
      expect(config.apiKey).toBe('tog-test-key');
      expect(config.baseURL).toBe('https://api.together.xyz/v1');
    });

    it('throws when API key is missing', async () => {
      const provider = new TogetherProvider();
      await expect(provider.initialize({ apiKey: '' })).rejects.toThrow('API key is required');
    });

    it('defaults to Llama 3.3 70B Instruct Turbo', async () => {
      const provider = new TogetherProvider();
      await provider.initialize({ apiKey: 'tog-test' });
      expect(provider.defaultModelId).toBe('meta-llama/Llama-3.3-70B-Instruct-Turbo');
    });

    it('lists only models Together serverless serves', async () => {
      const provider = new TogetherProvider();
      await provider.initialize({ apiKey: 'tog-test' });
      const ids = (await provider.listAvailableModels()).map(m => m.modelId);
      expect(ids).toEqual([
        'meta-llama/Llama-3.3-70B-Instruct-Turbo',
        'openai/gpt-oss-120b',
        'zai-org/GLM-5.3-Flash',
      ]);
      // Removed from serverless 2026-02-25, 2026-03-06 and 2026-04-16.
      for (const removed of [
        'meta-llama/Meta-Llama-3.1-70B-Instruct-Turbo',
        'meta-llama/Meta-Llama-3.1-8B-Instruct-Turbo',
        'mistralai/Mixtral-8x7B-Instruct-v0.1',
      ]) {
        expect(ids).not.toContain(removed);
      }
    });
  });

  // =========================================================================
  // MistralProvider
  // =========================================================================

  describe('MistralProvider', () => {
    it('has providerId "mistral"', () => {
      const provider = new MistralProvider();
      expect(provider.providerId).toBe('mistral');
    });

    it('initializes with Mistral base URL', async () => {
      const provider = new MistralProvider();
      await provider.initialize({ apiKey: 'mistral-test-key' });

      expect(initializeMock).toHaveBeenCalledTimes(1);
      const config = initializeMock.mock.calls[0][0];
      expect(config.apiKey).toBe('mistral-test-key');
      expect(config.baseURL).toBe('https://api.mistral.ai/v1');
    });

    it('throws when API key is missing', async () => {
      const provider = new MistralProvider();
      await expect(provider.initialize({ apiKey: '' })).rejects.toThrow('API key is required');
    });

    it('defaults to mistral-large-latest model', async () => {
      const provider = new MistralProvider();
      await provider.initialize({ apiKey: 'mistral-test' });
      expect(provider.defaultModelId).toBe('mistral-large-latest');
    });

    it('lists known Mistral models including Codestral', async () => {
      const provider = new MistralProvider();
      await provider.initialize({ apiKey: 'mistral-test' });
      const models = await provider.listAvailableModels();
      expect(models.length).toBeGreaterThanOrEqual(4);
      const ids = models.map(m => m.modelId);
      expect(ids).toContain('mistral-large-latest');
      expect(ids).toContain('mistral-medium-latest');
      expect(ids).toContain('mistral-small-latest');
      expect(ids).toContain('codestral-latest');
    });
  });

  // =========================================================================
  // XAIProvider
  // =========================================================================

  describe('XAIProvider', () => {
    it('has providerId "xai"', () => {
      const provider = new XAIProvider();
      expect(provider.providerId).toBe('xai');
    });

    it('initializes with xAI base URL and servedAs transport identity', async () => {
      const provider = new XAIProvider();
      await provider.initialize({ apiKey: 'xai-test-key' });

      expect(initializeMock).toHaveBeenCalledTimes(1);
      const config = initializeMock.mock.calls[0][0];
      expect(config.apiKey).toBe('xai-test-key');
      expect(config.baseURL).toBe('https://api.x.ai/v1');
      expect(config.servedAs).toEqual({ providerId: 'xai' });
    });

    it('throws when API key is missing', async () => {
      const provider = new XAIProvider();
      await expect(provider.initialize({ apiKey: '' })).rejects.toThrow('API key is required');
    });

    it('defaults to grok-4.20-0309-non-reasoning model', async () => {
      const provider = new XAIProvider();
      await provider.initialize({ apiKey: 'xai-test' });
      expect(provider.defaultModelId).toBe('grok-4.20-0309-non-reasoning');
    });

    it('lists active Grok 4.x models and marks legacy grok-2 models deprecated', async () => {
      const provider = new XAIProvider();
      await provider.initialize({ apiKey: 'xai-test' });
      const models = await provider.listAvailableModels();
      const byId = new Map(models.map((m) => [m.modelId, m]));
      for (const activeId of [
        'grok-4.20-0309-non-reasoning',
        'grok-4.20-0309-reasoning',
        'grok-4.3',
        'grok-4.6',
        'grok-4.7',
      ]) {
        expect(byId.get(activeId)?.status).toBe('active');
        expect(byId.get(activeId)?.capabilities).toEqual(['chat', 'tool_use', 'json_mode']);
      }
      expect(byId.get('grok-4.20-0309-non-reasoning')?.contextWindowSize).toBe(2_000_000);
      expect(byId.get('grok-4.3')?.contextWindowSize).toBe(1_000_000);
      expect(byId.get('grok-4.6')?.contextWindowSize).toBe(500_000);
      expect(byId.get('grok-4.7')?.contextWindowSize).toBe(500_000);
      expect(byId.get('grok-2')?.status).toBe('deprecated');
      expect(byId.get('grok-2-mini')?.status).toBe('deprecated');
    });

    it('rejects embeddings (not supported)', async () => {
      const provider = new XAIProvider();
      await provider.initialize({ apiKey: 'xai-test' });
      await expect(provider.generateEmbeddings('model', ['text'])).rejects.toThrow('embeddings');
    });
  });

  // =========================================================================
  // VeniceProvider
  // =========================================================================

  describe('VeniceProvider', () => {
    it('has providerId "venice"', () => {
      const provider = new VeniceProvider();
      expect(provider.providerId).toBe('venice');
    });

    it('initializes with Venice base URL and servedAs vendorParamKeys', async () => {
      const provider = new VeniceProvider();
      await provider.initialize({ apiKey: 'venice-test-key' });

      expect(initializeMock).toHaveBeenCalledTimes(1);
      const config = initializeMock.mock.calls[0][0];
      expect(config.apiKey).toBe('venice-test-key');
      expect(config.baseURL).toBe('https://api.venice.ai/api/v1');
      expect(config.defaultModelId).toBe('z-ai-glm-5-3-flash');
      expect(config.servedAs).toEqual({
        providerId: 'venice',
        vendorParamKeys: ['venice_parameters'],
      });
    });

    it('throws when API key is missing', async () => {
      const provider = new VeniceProvider();
      await expect(provider.initialize({ apiKey: '' })).rejects.toThrow('API key is required');
    });

    it('defaults to z-ai-glm-5-3-flash model', async () => {
      const provider = new VeniceProvider();
      await provider.initialize({ apiKey: 'venice-test' });
      expect(provider.defaultModelId).toBe('z-ai-glm-5-3-flash');
    });

    it('syncs isInitialized with delegate when reinitialization fails', async () => {
      const provider = new VeniceProvider();
      await provider.initialize({ apiKey: 'good-key' });
      expect(provider.isInitialized).toBe(true);

      const delegate = (provider as any).delegate as { isInitialized: boolean };
      initializeMock.mockImplementationOnce(async () => {
        delegate.isInitialized = false;
        throw new Error('401 Unauthorized');
      });
      await expect(provider.initialize({ apiKey: 'bad-key' })).rejects.toThrow('401 Unauthorized');
      expect(provider.isInitialized).toBe(false);

      initializeMock.mockImplementationOnce(async () => {
        delegate.isInitialized = true;
      });
      await provider.initialize({ apiKey: 'good-key' });
      expect(provider.isInitialized).toBe(true);

      initializeMock.mockImplementationOnce(async () => {
        throw new Error('Invalid config');
      });
      await expect(provider.initialize({ apiKey: 'good-key' })).rejects.toThrow('Invalid config');
      expect(provider.isInitialized).toBe(true);
    });

    it('lists active Venice models with prose-only vs tool-capable capabilities', async () => {
      const provider = new VeniceProvider();
      await provider.initialize({ apiKey: 'venice-test' });
      const models = await provider.listAvailableModels();
      const byId = new Map(models.map((m) => [m.modelId, m]));

      expect(byId.get('venice-uncensored-1-2')).toMatchObject({
        providerId: 'venice',
        capabilities: ['chat', 'json_mode'],
        contextWindowSize: 128_000,
        status: 'active',
      });
      expect(byId.get('venice-uncensored-role-play')).toMatchObject({
        providerId: 'venice',
        capabilities: ['chat', 'json_mode'],
        contextWindowSize: 128_000,
        status: 'active',
      });
      expect(byId.get('olafangensan-glm-4.7-flash-heretic')).toMatchObject({
        providerId: 'venice',
        capabilities: ['chat', 'tool_use', 'json_mode'],
        contextWindowSize: 200_000,
        status: 'active',
      });
      expect(byId.get('z-ai-glm-5-3')).toMatchObject({
        providerId: 'venice',
        capabilities: ['chat', 'tool_use', 'json_mode'],
        contextWindowSize: 1_000_000,
        status: 'active',
      });
      expect(byId.get('z-ai-glm-5-3-flash')).toMatchObject({
        providerId: 'venice',
        capabilities: ['chat', 'tool_use', 'json_mode'],
        contextWindowSize: 1_048_576,
        status: 'active',
      });
    });

    it('injects venice_parameters with include_venice_system_prompt: false by default on completion and stream', async () => {
      generateCompletionMock.mockResolvedValue({ choices: [], modelId: 'venice-uncensored-1-2' });
      generateCompletionStreamMock.mockImplementation(async function* () {
        yield { isFinal: true, choices: [] };
      });
      const provider = new VeniceProvider();
      await provider.initialize({ apiKey: 'venice-test' });

      await provider.generateCompletion('venice-uncensored-1-2', [], { temperature: 0.7 });
      expect(generateCompletionMock).toHaveBeenCalledWith(
        'venice-uncensored-1-2',
        [],
        expect.objectContaining({
          temperature: 0.7,
          customModelParams: {
            venice_parameters: { include_venice_system_prompt: false },
          },
        }),
      );

      for await (const _chunk of provider.generateCompletionStream('venice-uncensored-1-2', [], {
        customModelParams: {
          top_k: 40,
          venice_parameters: { strip_thinking_response: true },
        },
      })) {
        // drain
      }
      expect(generateCompletionStreamMock).toHaveBeenCalledWith(
        'venice-uncensored-1-2',
        [],
        expect.objectContaining({
          customModelParams: {
            top_k: 40,
            venice_parameters: {
              include_venice_system_prompt: false,
              strip_thinking_response: true,
            },
          },
        }),
      );
    });

    it('respects includeVeniceSystemPrompt config and allows per-call override', async () => {
      generateCompletionMock.mockResolvedValue({ choices: [], modelId: 'venice-uncensored-1-2' });
      const provider = new VeniceProvider();
      await provider.initialize({ apiKey: 'venice-test', includeVeniceSystemPrompt: true });

      await provider.generateCompletion('venice-uncensored-1-2', [], {});
      expect(generateCompletionMock.mock.calls[0][2].customModelParams).toEqual({
        venice_parameters: { include_venice_system_prompt: true },
      });

      await provider.generateCompletion('venice-uncensored-1-2', [], {
        customModelParams: {
          venice_parameters: { include_venice_system_prompt: false },
        },
      });
      expect(generateCompletionMock.mock.calls[1][2].customModelParams).toEqual({
        venice_parameters: { include_venice_system_prompt: false },
      });
    });

    it('strips OpenAI store parameter via withoutOpenAiStore', async () => {
      generateCompletionMock.mockResolvedValue({ choices: [], modelId: 'venice-uncensored-1-2' });
      const provider = new VeniceProvider();
      await provider.initialize({ apiKey: 'venice-test' });
      await provider.generateCompletion('venice-uncensored-1-2', [], { store: true });
      expect(generateCompletionMock.mock.calls[0][2].store).toBeUndefined();
    });

    it('rejects embeddings (not supported)', async () => {
      const provider = new VeniceProvider();
      await provider.initialize({ apiKey: 'venice-test' });
      await expect(provider.generateEmbeddings('model', ['text'])).rejects.toThrow('embeddings');
    });
  });

  // =========================================================================
  // BF16Provider
  // =========================================================================

  describe('BF16Provider', () => {
    it('has providerId "bf16"', () => {
      const provider = new BF16Provider();
      expect(provider.providerId).toBe('bf16');
    });

    it('initializes with bf16.ai base URL and servedAs transport identity', async () => {
      const provider = new BF16Provider();
      await provider.initialize({ apiKey: 'sk-bf16-v1-test' });

      expect(initializeMock).toHaveBeenCalledTimes(1);
      const config = initializeMock.mock.calls[0][0];
      expect(config.apiKey).toBe('sk-bf16-v1-test');
      expect(config.baseURL).toBe('https://api.bf16.ai/v1');
      expect(config.defaultModelId).toBe('deepseek/deepseek-v4.1-flash-uncensored');
      expect(config.servedAs).toEqual({
        providerId: 'bf16',
        reportedCostHeader: 'X-BF16-Cost-USD',
        healthCheckListsModels: true,
      });
    });

    it('throws when API key is missing', async () => {
      const provider = new BF16Provider();
      await expect(provider.initialize({ apiKey: '' })).rejects.toThrow('API key is required');
    });

    it('defaults to deepseek/deepseek-v4.1-flash-uncensored model', async () => {
      const provider = new BF16Provider();
      await provider.initialize({ apiKey: 'sk-bf16-v1-test' });
      expect(provider.defaultModelId).toBe('deepseek/deepseek-v4.1-flash-uncensored');
    });

    it('strips OpenAI store parameter via withoutOpenAiStore', async () => {
      generateCompletionMock.mockResolvedValue({ choices: [], modelId: 'deepseek/deepseek-v4.1-flash-uncensored' });
      const provider = new BF16Provider();
      await provider.initialize({ apiKey: 'sk-bf16-v1-test' });
      await provider.generateCompletion('deepseek/deepseek-v4.1-flash-uncensored', [], { store: true });
      expect(generateCompletionMock.mock.calls[0][2].store).toBeUndefined();
    });

    it('rejects embeddings (not supported)', async () => {
      const provider = new BF16Provider();
      await provider.initialize({ apiKey: 'sk-bf16-v1-test' });
      await expect(provider.generateEmbeddings('model', ['text'])).rejects.toThrow('embeddings');
    });
  });

  // =========================================================================
  // PROVIDER_DEFAULTS registration
  // =========================================================================

  describe('PROVIDER_DEFAULTS registration', () => {
    it('includes groq with correct defaults', () => {
      expect(PROVIDER_DEFAULTS.groq).toBeDefined();
      expect(PROVIDER_DEFAULTS.groq.text).toBe('llama-3.3-70b-versatile');
      expect(PROVIDER_DEFAULTS.groq.cheap).toBe('gemma2-9b-it');
    });

    it('includes together with correct defaults', () => {
      expect(PROVIDER_DEFAULTS.together).toBeDefined();
      expect(PROVIDER_DEFAULTS.together.text).toBe('meta-llama/Llama-3.3-70B-Instruct-Turbo');
      expect(PROVIDER_DEFAULTS.together.cheap).toBe('meta-llama/Llama-3.3-70B-Instruct-Turbo');
    });

    it('includes mistral with correct defaults', () => {
      expect(PROVIDER_DEFAULTS.mistral).toBeDefined();
      expect(PROVIDER_DEFAULTS.mistral.text).toBe('mistral-large-latest');
      expect(PROVIDER_DEFAULTS.mistral.cheap).toBe('mistral-small-latest');
    });

    it('includes xai with correct defaults', () => {
      expect(PROVIDER_DEFAULTS.xai).toBeDefined();
      expect(PROVIDER_DEFAULTS.xai.text).toBe('grok-4.20-0309-non-reasoning');
      expect(PROVIDER_DEFAULTS.xai.cheap).toBe('grok-4.3');
    });

    it('includes venice with correct defaults', () => {
      expect(PROVIDER_DEFAULTS.venice).toBeDefined();
      expect(PROVIDER_DEFAULTS.venice.text).toBe('z-ai-glm-5-3-flash');
      expect(PROVIDER_DEFAULTS.venice.cheap).toBe('z-ai-glm-5-3-flash');
    });

    it('includes bf16 with correct defaults', () => {
      expect(PROVIDER_DEFAULTS.bf16).toBeDefined();
      expect(PROVIDER_DEFAULTS.bf16.text).toBe('deepseek/deepseek-v4.1-flash-uncensored');
      expect(PROVIDER_DEFAULTS.bf16.cheap).toBe('qwen/qwen4-35b-a3b-uncensored');
    });

    it('still has anthropic defaults', () => {
      expect(PROVIDER_DEFAULTS.anthropic).toBeDefined();
      expect(PROVIDER_DEFAULTS.anthropic.text).toBe('claude-sonnet-5-5');
      expect(PROVIDER_DEFAULTS.anthropic.cheap).toBe('claude-haiku-5-5');
    });
  });

  // =========================================================================
  // Auto-detection order
  // =========================================================================

  describe('autoDetectProvider includes new providers', () => {
    const originalEnv = process.env;

    beforeEach(() => {
      // Clear all provider env vars so auto-detect starts clean
      process.env = { ...originalEnv };
      delete process.env.OPENAI_API_KEY;
      delete process.env.ANTHROPIC_API_KEY;
      delete process.env.OPENROUTER_API_KEY;
      delete process.env.GEMINI_API_KEY;
      delete process.env.GROQ_API_KEY;
      delete process.env.TOGETHER_API_KEY;
      delete process.env.MISTRAL_API_KEY;
      delete process.env.XAI_API_KEY;
      delete process.env.VENICE_API_KEY;
      delete process.env.BF16_API_KEY;
      delete process.env.OLLAMA_BASE_URL;
      delete process.env.STABILITY_API_KEY;
      delete process.env.REPLICATE_API_TOKEN;
      delete process.env.STABLE_DIFFUSION_LOCAL_BASE_URL;
    });

    afterEach(() => {
      process.env = originalEnv;
    });

    it('detects groq when GROQ_API_KEY is set', () => {
      process.env.GROQ_API_KEY = 'gsk-test';
      expect(autoDetectProvider()).toBe('groq');
    });

    it('detects together when TOGETHER_API_KEY is set', () => {
      process.env.TOGETHER_API_KEY = 'tog-test';
      expect(autoDetectProvider()).toBe('together');
    });

    it('detects mistral when MISTRAL_API_KEY is set', () => {
      process.env.MISTRAL_API_KEY = 'mis-test';
      expect(autoDetectProvider()).toBe('mistral');
    });

    it('detects xai when XAI_API_KEY is set', () => {
      process.env.XAI_API_KEY = 'xai-test';
      expect(autoDetectProvider()).toBe('xai');
    });

    it('detects venice when VENICE_API_KEY is set', () => {
      process.env.VENICE_API_KEY = 'venice-test';
      expect(autoDetectProvider()).toBe('venice');
    });

    it('detects bf16 when BF16_API_KEY is set', () => {
      process.env.BF16_API_KEY = 'sk-bf16-v1-test';
      expect(autoDetectProvider()).toBe('bf16');
    });

    it('prefers venice over bf16 when both are set', () => {
      process.env.VENICE_API_KEY = 'venice-test';
      process.env.BF16_API_KEY = 'sk-bf16-v1-test';
      expect(autoDetectProvider()).toBe('venice');
    });

    it('prefers xai over venice when both are set', () => {
      process.env.XAI_API_KEY = 'xai-test';
      process.env.VENICE_API_KEY = 'venice-test';
      expect(autoDetectProvider()).toBe('xai');
    });

    it('prefers openai over groq when both are set', () => {
      process.env.OPENAI_API_KEY = 'sk-test';
      process.env.GROQ_API_KEY = 'gsk-test';
      expect(autoDetectProvider()).toBe('openai');
    });
  });
});
