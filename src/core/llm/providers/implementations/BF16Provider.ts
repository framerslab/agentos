// File: backend/agentos/core/llm/providers/implementations/BF16Provider.ts

/**
 * @fileoverview Implements the IProvider interface for bf16.ai's inference API.
 *
 * bf16.ai exposes an OpenAI-compatible `/v1/chat/completions` endpoint at
 * `https://api.bf16.ai/v1` serving uncensored open-weight models with 1M context,
 * 131K output, native tool calling, structured outputs, and zero prompt retention.
 * This provider delegates to {@link OpenAIProvider} with bf16.ai's base URL,
 * credentials, reasoning-effort forwarding, and reported USD cost tracking.
 *
 * @module backend/agentos/core/llm/providers/implementations/BF16Provider
 * @implements {IProvider}
 */

import {
  IProvider,
  ChatMessage,
  ModelCompletionOptions,
  ModelCompletionResponse,
  ModelInfo,
  ProviderEmbeddingOptions,
  ProviderEmbeddingResponse,
} from '../IProvider';
import { OpenAIProvider, type OpenAIProviderConfig } from './OpenAIProvider';
import { withoutOpenAiStore } from './openaiGatewayOptions';
import { keyPoolStrategyFromEnv } from '../../../providers/ApiKeyPool.js';
import { createContentSafeConsole } from '../../../logging/contentSafeConsole.js';

/** This module's fixed diagnostic origin; no runtime name enters telemetry. */
const console = createContentSafeConsole('bf16_provider');

/**
 * bf16.ai's default OpenAI-compatible API base URL.
 * @see https://bf16.ai/docs
 */
export const BF16_DEFAULT_BASE_URL = 'https://api.bf16.ai/v1';

/** Default model used when a bf16 call names none. */
export const BF16_DEFAULT_MODEL = 'deepseek/deepseek-v4.1-flash-uncensored';

/** Lowest-cost model used for lightweight or discovery tasks. */
export const BF16_CHEAP_MODEL = 'qwen/qwen4-35b-a3b-uncensored';

/**
 * Response header bf16.ai emits for per-request billed cost in USD.
 * Forwarded into `usage.costUSD` when present.
 */
export const BF16_COST_HEADER = 'X-BF16-Cost-USD';

/** Allowed 6-level `reasoning_effort` values accepted by bf16.ai. */
const BF16_REASONING_EFFORTS = new Set(['off', 'low', 'medium', 'high', 'xhigh', 'max']);

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/**
 * Configuration for the BF16Provider.
 *
 * @example
 * const config: BF16ProviderConfig = {
 *   apiKey: process.env.BF16_API_KEY!,
 *   defaultModelId: 'deepseek/deepseek-v4.1-flash-uncensored',
 * };
 */
export interface BF16ProviderConfig {
  /** bf16.ai API key. Sourced from `BF16_API_KEY`. */
  apiKey: string;
  /**
   * Base URL override.
   * @default "https://api.bf16.ai/v1"
   */
  baseURL?: string;
  /**
   * Default model to use when none is specified.
   * @default "deepseek/deepseek-v4.1-flash-uncensored"
   */
  defaultModelId?: string;
  /** Request timeout in milliseconds. @default 60000 */
  requestTimeout?: number;
  /**
   * Pool options for several keys in `apiKey`, passed to the `OpenAIProvider` this provider sends through:
   * the strategy (else `AGENTOS_KEY_POOL_STRATEGY_BF16`, else `AGENTOS_KEY_POOL_STRATEGY`, else round-robin;
   * never the OpenAI variable), the timings, and the `store` and `id` that persist the keys' standing.
   */
  keyPool?: OpenAIProviderConfig['keyPool'];
}

// ---------------------------------------------------------------------------
// Known model catalog
// ---------------------------------------------------------------------------

/**
 * Static catalog of active bf16.ai chat models and smart-router aliases
 * (verified against `GET https://api.bf16.ai/v1/models`).
 * @see https://bf16.ai/models
 */
const BF16_MODELS: ModelInfo[] = [
  {
    modelId: 'deepseek/deepseek-v4.1-flash-uncensored',
    providerId: 'bf16',
    displayName: 'DeepSeek V4.1 Flash 1214 (Uncensored)',
    description:
      'Uncensored DeepSeek V4.1 Flash 1214 with 1M context, 131K output, multimodal vision, native parallel tool calling, and zero prompt retention.',
    capabilities: ['chat', 'tool_use', 'json_mode', 'vision_input'],
    contextWindowSize: 1_048_576,
    outputTokenLimit: 131_072,
    pricePer1MTokensInput: 0.0765,
    pricePer1MTokensOutput: 0.342,
    pricePer1MTokensCacheRead: 0.03,
    supportsStreaming: true,
    isDefaultModel: true,
    status: 'active',
  },
  {
    modelId: 'deepseek/deepseek-v4.1-flash-uncensored-fast',
    providerId: 'bf16',
    displayName: 'DeepSeek V4.1 Flash 1214 Fast (Uncensored)',
    description:
      'High-speed uncensored DeepSeek V4.1 Flash 1214 Fast lane with 1M context, 131K output, multimodal vision, tool calling, and zero prompt retention.',
    capabilities: ['chat', 'tool_use', 'json_mode', 'vision_input'],
    contextWindowSize: 1_048_576,
    outputTokenLimit: 131_072,
    pricePer1MTokensInput: 0.108,
    pricePer1MTokensOutput: 0.405,
    pricePer1MTokensCacheRead: 0.05,
    supportsStreaming: true,
    status: 'active',
  },
  {
    modelId: 'qwen/qwen4-35b-a3b-uncensored',
    providerId: 'bf16',
    displayName: 'Qwen4 35B-A3B (Uncensored)',
    description:
      'Lightweight multimodal uncensored Qwen4 35B-A3B with 1M context, 131K output, vision, tool calling, and zero prompt retention.',
    capabilities: ['chat', 'tool_use', 'json_mode', 'vision_input'],
    contextWindowSize: 1_048_576,
    outputTokenLimit: 131_072,
    pricePer1MTokensInput: 0.058,
    pricePer1MTokensOutput: 0.34,
    pricePer1MTokensCacheRead: 0.02,
    supportsStreaming: true,
    status: 'active',
  },
  {
    modelId: 'zai-org/glm-5.3-flash-uncensored',
    providerId: 'bf16',
    displayName: 'GLM-5.3 Flash Vision (Uncensored)',
    description:
      'Uncensored GLM-5.3 Flash Vision with 1M context, 131K output, vision, native tool calling, and zero prompt retention.',
    capabilities: ['chat', 'tool_use', 'json_mode', 'vision_input'],
    contextWindowSize: 1_048_576,
    outputTokenLimit: 131_072,
    pricePer1MTokensInput: 0.3,
    pricePer1MTokensOutput: 1.12,
    pricePer1MTokensCacheRead: 0.065,
    supportsStreaming: true,
    status: 'active',
  },
  {
    modelId: 'zai-org/glm-5.3-uncensored',
    providerId: 'bf16',
    displayName: 'GLM-5.3 Flagship (Uncensored)',
    description:
      'Uncensored GLM-5.3 Flagship with 1M context, 131K output, native tool calling, and zero prompt retention.',
    capabilities: ['chat', 'tool_use', 'json_mode'],
    contextWindowSize: 1_048_576,
    outputTokenLimit: 131_072,
    pricePer1MTokensInput: 1.35,
    pricePer1MTokensOutput: 4.2,
    pricePer1MTokensCacheRead: 0.25,
    supportsStreaming: true,
    status: 'active',
  },
  {
    modelId: 'zai-org/glm-5.4-uncensored',
    providerId: 'bf16',
    displayName: 'GLM-5.4 (Uncensored)',
    description:
      'Uncensored multimodal GLM-5.4 with 1M context, 131K output, vision, native tool calling, and zero prompt retention. Output is slower than GLM-5.3.',
    capabilities: ['chat', 'tool_use', 'json_mode', 'vision_input'],
    contextWindowSize: 1_048_576,
    outputTokenLimit: 131_072,
    pricePer1MTokensInput: 2,
    pricePer1MTokensOutput: 4.4,
    pricePer1MTokensCacheRead: 0.28,
    supportsStreaming: true,
    status: 'active',
  },
  {
    modelId: 'moonshotai/kimi-k3.1-pro-uncensored',
    providerId: 'bf16',
    displayName: 'Kimi K3.1 Pro (Uncensored)',
    description:
      'Frontier multimodal uncensored Kimi K3.1 Pro with 1M context, 131K output, vision, tool calling, and zero prompt retention.',
    capabilities: ['chat', 'tool_use', 'json_mode', 'vision_input'],
    contextWindowSize: 1_048_576,
    outputTokenLimit: 131_072,
    pricePer1MTokensInput: 1.95,
    pricePer1MTokensOutput: 6.9,
    pricePer1MTokensCacheRead: 0.28,
    supportsStreaming: true,
    status: 'active',
  },
  {
    modelId: 'bf16/auto',
    providerId: 'bf16',
    displayName: 'BF16 Smart Router',
    description: 'Automatic router balancing quality and latency across active bf16.ai uncensored models.',
    capabilities: ['chat', 'tool_use', 'json_mode', 'vision_input'],
    contextWindowSize: 1_048_576,
    outputTokenLimit: 131_072,
    supportsStreaming: true,
    status: 'active',
  },
  {
    modelId: 'bf16/auto:fast',
    providerId: 'bf16',
    displayName: 'BF16 Smart Router (Fast)',
    description: 'Automatic router prioritizing lowest latency and output cost across general-purpose bf16.ai models.',
    capabilities: ['chat', 'tool_use', 'json_mode', 'vision_input'],
    contextWindowSize: 1_048_576,
    outputTokenLimit: 131_072,
    supportsStreaming: true,
    status: 'active',
  },
  {
    modelId: 'bf16/auto:coding',
    providerId: 'bf16',
    displayName: 'BF16 Smart Router (Coding)',
    description: 'Automatic router prioritizing tool and code adherence across active bf16.ai models.',
    capabilities: ['chat', 'tool_use', 'json_mode', 'vision_input'],
    contextWindowSize: 1_048_576,
    outputTokenLimit: 131_072,
    supportsStreaming: true,
    status: 'active',
  },
  {
    modelId: 'bf16/auto:reasoning',
    providerId: 'bf16',
    displayName: 'BF16 Smart Router (Reasoning)',
    description: 'Automatic router targeting reasoning-capable bf16.ai uncensored models.',
    capabilities: ['chat', 'tool_use', 'json_mode', 'vision_input'],
    contextWindowSize: 1_048_576,
    outputTokenLimit: 131_072,
    supportsStreaming: true,
    status: 'active',
  },
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Returns a defensive copy of a catalog entry so caller mutations never leak across calls. */
function cloneModelInfo(model: ModelInfo): ModelInfo {
  return {
    ...model,
    capabilities: [...model.capabilities],
  };
}

/**
 * Maps AgentOS's `effort` / `thinking` options onto bf16.ai's 6-level
 * `reasoning_effort` (`off | low | medium | high | xhigh | max`).
 *
 * Returns undefined when no mapping applies or when the value is unrecognized.
 */
function mapEffortToBF16ReasoningEffort(
  effort: string | undefined,
  thinking: ModelCompletionOptions['thinking'],
): string | undefined {
  if (effort !== undefined) {
    const normalized = effort.trim().toLowerCase();
    if (normalized === 'none' || normalized === 'off') return 'off';
    if (normalized === 'minimal') return 'low';
    if (BF16_REASONING_EFFORTS.has(normalized)) return normalized;
  }
  if (thinking === false) return 'off';
  return undefined;
}

// ---------------------------------------------------------------------------
// Provider implementation
// ---------------------------------------------------------------------------

/**
 * @class BF16Provider
 * @implements {IProvider}
 *
 * Thin wrapper around {@link OpenAIProvider} targeting bf16.ai's
 * OpenAI-compatible inference API at `https://api.bf16.ai/v1`.
 *
 * @example
 * const bf16 = new BF16Provider();
 * await bf16.initialize({ apiKey: process.env.BF16_API_KEY! });
 * const res = await bf16.generateCompletion('deepseek/deepseek-v4.1-flash-uncensored', messages, {});
 */
export class BF16Provider implements IProvider {
  /** @inheritdoc */
  public readonly providerId: string = 'bf16';
  /** @inheritdoc */
  public isInitialized: boolean = false;
  /** @inheritdoc */
  public defaultModelId?: string;

  /**
   * Internal OpenAI provider instance that handles the HTTP transport, SSE
   * streaming, retries, and API-key pooling against bf16.ai's endpoint.
   */
  private delegate = new OpenAIProvider();

  constructor() {}

  /**
   * Initializes the provider by configuring the underlying OpenAI delegate
   * with bf16.ai's base URL and the caller's API key.
   *
   * @param {BF16ProviderConfig} config - bf16.ai-specific configuration.
   * @returns {Promise<void>}
   * @throws {Error} If the API key is missing.
   */
  public async initialize(config: BF16ProviderConfig): Promise<void> {
    if (!config.apiKey) {
      throw new Error('API key is required for BF16Provider. Set BF16_API_KEY.');
    }

    const defaultModelId = config.defaultModelId ?? BF16_DEFAULT_MODEL;

    try {
      await this.delegate.initialize({
        apiKey: config.apiKey,
        baseURL: config.baseURL ?? BF16_DEFAULT_BASE_URL,
        defaultModelId,
        requestTimeout: config.requestTimeout ?? 60000,
        // The host's pool options reach the delegate's pool, with this provider's own strategy variable: the strategy
        // is always given, so the delegate never reads AGENTOS_KEY_POOL_STRATEGY_OPENAI, which names OpenAI's keys.
        keyPool: {
          ...config.keyPool,
          strategy: config.keyPool?.strategy ?? keyPoolStrategyFromEnv('bf16').strategy ?? 'round-robin',
        },
        servedAs: {
          providerId: 'bf16',
          reportedCostHeader: BF16_COST_HEADER,
          healthCheckListsModels: true,
        },
      });
      this.defaultModelId = defaultModelId;
    } finally {
      this.isInitialized = this.delegate.isInitialized;
    }

    console.log(`BF16Provider initialized. Default model: ${this.defaultModelId}.`);
  }

  /**
   * Prepares completion options for bf16.ai: strips OpenAI's `store` flag and
   * forwards `effort` / `thinking: false` as `reasoning_effort` unless the
   * caller already set `reasoning_effort` or `reasoning` in `customModelParams`.
   */
  private prepareOptions(options: ModelCompletionOptions): ModelCompletionOptions {
    const cleaned = withoutOpenAiStore(options);
    const existingCustom = cleaned.customModelParams;
    if (
      existingCustom?.reasoning_effort !== undefined ||
      existingCustom?.reasoning !== undefined
    ) {
      return cleaned;
    }
    const reasoningEffort = mapEffortToBF16ReasoningEffort(cleaned.effort, cleaned.thinking);
    if (!reasoningEffort) {
      return cleaned;
    }
    return {
      ...cleaned,
      customModelParams: {
        ...existingCustom,
        reasoning_effort: reasoningEffort,
      },
    };
  }

  /** @inheritdoc */
  public async generateCompletion(
    modelId: string,
    messages: ChatMessage[],
    options: ModelCompletionOptions,
  ): Promise<ModelCompletionResponse> {
    return this.delegate.generateCompletion(modelId, messages, this.prepareOptions(options));
  }

  /** @inheritdoc */
  public async *generateCompletionStream(
    modelId: string,
    messages: ChatMessage[],
    options: ModelCompletionOptions,
  ): AsyncGenerator<ModelCompletionResponse, void, undefined> {
    yield* this.delegate.generateCompletionStream(modelId, messages, this.prepareOptions(options));
  }

  /**
   * bf16.ai does not publish an embeddings endpoint.
   *
   * @throws {Error} Always — embeddings are not supported on BF16Provider.
   */
  public async generateEmbeddings(
    _modelId: string,
    _texts: string[],
    _options?: ProviderEmbeddingOptions,
  ): Promise<ProviderEmbeddingResponse> {
    throw new Error('bf16.ai does not support embeddings. Use a dedicated embedding provider.');
  }

  private ensureInitialized(): void {
    if (!this.isInitialized) {
      throw new Error('BF16Provider is not initialized. Call initialize() first.');
    }
  }

  /**
   * Returns a static catalog of active bf16.ai models and smart-router aliases.
   *
   * @param {{ capability?: string }} [filter] - Optional capability filter.
   * @returns {Promise<ModelInfo[]>} bf16.ai model catalog.
   */
  public async listAvailableModels(filter?: { capability?: string }): Promise<ModelInfo[]> {
    this.ensureInitialized();
    const models = filter?.capability
      ? BF16_MODELS.filter((m) => m.capabilities.includes(filter.capability!))
      : BF16_MODELS;
    return models.map(cloneModelInfo);
  }

  /** @inheritdoc */
  public async getModelInfo(modelId: string): Promise<ModelInfo | undefined> {
    this.ensureInitialized();
    const found = BF16_MODELS.find((m) => m.modelId === modelId);
    return found ? cloneModelInfo(found) : undefined;
  }

  /**
   * Checks API connectivity and key validity via `GET /v1/models`.
   * Returns unhealthy without making a network request when not initialized.
   *
   * @returns {Promise<{ isHealthy: boolean; details?: unknown }>} Health status.
   */
  public async checkHealth(): Promise<{ isHealthy: boolean; details?: unknown }> {
    if (!this.isInitialized) {
      return { isHealthy: false, details: { message: 'BF16Provider is not initialized.' } };
    }
    return this.delegate.checkHealth();
  }

  /** @inheritdoc */
  public async shutdown(): Promise<void> {
    await this.delegate.shutdown();
    this.isInitialized = false;
    console.log('BF16Provider shutdown complete.');
  }
}
