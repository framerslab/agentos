// File: backend/agentos/core/llm/providers/implementations/VeniceProvider.ts

/**
 * @fileoverview Implements the IProvider interface for Venice AI's inference API.
 *
 * Venice AI exposes an OpenAI-compatible `/api/v1/chat/completions` endpoint at
 * `https://api.venice.ai/api/v1` with Venice-specific request parameters under
 * `venice_parameters`. This provider delegates to {@link OpenAIProvider} with
 * Venice's base URL, credentials, and `venice_parameters` passthrough.
 *
 * @module backend/agentos/core/llm/providers/implementations/VeniceProvider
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
import { VENICE_ONLY_PARAM_KEYS } from '../openrouter-only-params';
import { OpenAIProvider, type OpenAIProviderConfig } from './OpenAIProvider';
import { withoutOpenAiStore } from './openaiGatewayOptions';
import { keyPoolStrategyFromEnv } from '../../../providers/ApiKeyPool.js';
import { createContentSafeConsole } from '../../../logging/contentSafeConsole.js';

/** This module's fixed diagnostic origin; no runtime name enters telemetry. */
const console = createContentSafeConsole('venice_provider');

/**
 * Venice AI's default OpenAI-compatible API base URL.
 * @see https://docs.venice.ai/api-reference/endpoint/chat/completions
 */
export const VENICE_DEFAULT_BASE_URL = 'https://api.venice.ai/api/v1';

/** Default model used when a Venice call names none. */
export const VENICE_DEFAULT_MODEL = 'z-ai-glm-5-3-flash';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/**
 * Configuration for the VeniceProvider.
 *
 * @example
 * const config: VeniceProviderConfig = {
 *   apiKey: process.env.VENICE_API_KEY!,
 *   defaultModelId: 'z-ai-glm-5-3-flash',
 * };
 */
export interface VeniceProviderConfig {
  /** Venice API key. Sourced from `VENICE_API_KEY`. */
  apiKey: string;
  /**
   * Base URL override.
   * @default "https://api.venice.ai/api/v1"
   */
  baseURL?: string;
  /**
   * Default model to use when none is specified.
   * @default "z-ai-glm-5-3-flash"
   */
  defaultModelId?: string;
  /** Request timeout in milliseconds. @default 60000 */
  requestTimeout?: number;
  /**
   * Pool options for several keys in `apiKey`, passed to the `OpenAIProvider` this provider sends through:
   * the strategy (else `AGENTOS_KEY_POOL_STRATEGY_VENICE`, else `AGENTOS_KEY_POOL_STRATEGY`, else round-robin;
   * never the OpenAI variable), the timings, and the `store` and `id` that persist the keys' standing.
   */
  keyPool?: OpenAIProviderConfig['keyPool'];
  /**
   * Whether to include Venice's default system prompt via
   * `venice_parameters.include_venice_system_prompt`. Callers can override
   * this per request through `customModelParams.venice_parameters`.
   * @default false
   */
  includeVeniceSystemPrompt?: boolean;
}

// ---------------------------------------------------------------------------
// Known model catalog
// ---------------------------------------------------------------------------

/** Static catalog of well-known Venice AI chat models. */
const VENICE_MODELS: ModelInfo[] = [
  {
    modelId: 'venice-uncensored-1-2',
    providerId: 'venice',
    displayName: 'Venice Uncensored 1.2',
    description: 'Venice uncensored chat model for prose generation (prose-only; no structured tool calls).',
    // Prose-only: live verification on 2026-12-14 showed narration instead of tool_calls.
    capabilities: ['chat', 'json_mode'],
    contextWindowSize: 128000,
    supportsStreaming: true,
    status: 'active',
  },
  {
    modelId: 'venice-uncensored-role-play',
    providerId: 'venice',
    displayName: 'Venice Uncensored Role Play',
    description: 'Venice uncensored role-play model for character dialogue and narrative prose (prose-only).',
    capabilities: ['chat', 'json_mode'],
    contextWindowSize: 128000,
    supportsStreaming: true,
    status: 'active',
  },
  {
    modelId: 'olafangensan-glm-4.7-flash-heretic',
    providerId: 'venice',
    displayName: 'GLM 4.7 Flash Heretic',
    description: 'Fast uncensored GLM 4.7 Flash variant on Venice with native tool calling.',
    capabilities: ['chat', 'tool_use', 'json_mode'],
    contextWindowSize: 200000,
    supportsStreaming: true,
    status: 'active',
  },
  {
    modelId: 'z-ai-glm-5-3',
    providerId: 'venice',
    displayName: 'GLM 5.3 (Venice)',
    description: 'Z.ai GLM 5.3 on Venice with 1M context and native tool calling.',
    capabilities: ['chat', 'tool_use', 'json_mode'],
    contextWindowSize: 1000000,
    supportsStreaming: true,
    status: 'active',
  },
  {
    modelId: 'z-ai-glm-5-3-flash',
    providerId: 'venice',
    displayName: 'GLM 5.3 Flash (Venice)',
    description: 'Z.ai GLM 5.3 Flash on Venice with 1M+ context and native tool calling.',
    capabilities: ['chat', 'tool_use', 'json_mode'],
    contextWindowSize: 1048576,
    supportsStreaming: true,
    status: 'active',
  },
];

// ---------------------------------------------------------------------------
// Provider implementation
// ---------------------------------------------------------------------------

/**
 * @class VeniceProvider
 * @implements {IProvider}
 *
 * Thin wrapper around {@link OpenAIProvider} that targets Venice AI's
 * OpenAI-compatible inference API. Injects `venice_parameters` with
 * `include_venice_system_prompt` by default on every completion and stream
 * call while preserving caller-supplied `venice_parameters` overrides.
 *
 * @example
 * const venice = new VeniceProvider();
 * await venice.initialize({ apiKey: process.env.VENICE_API_KEY! });
 * const res = await venice.generateCompletion('z-ai-glm-5-3-flash', messages, {});
 */
export class VeniceProvider implements IProvider {
  /** @inheritdoc */
  public readonly providerId: string = 'venice';
  /** @inheritdoc */
  public isInitialized: boolean = false;
  /** @inheritdoc */
  public defaultModelId?: string;

  private includeVeniceSystemPrompt: boolean = false;

  /**
   * Internal OpenAI provider instance that handles the actual API communication.
   * Venice's API is OpenAI-compatible, so we reuse the OpenAI transport layer
   * with `venice_parameters` preserved via `servedAs.vendorParamKeys`.
   */
  private delegate = new OpenAIProvider();

  constructor() {}

  /**
   * Initializes the provider by configuring the underlying OpenAI delegate
   * with Venice's base URL and the caller's API key.
   *
   * @param {VeniceProviderConfig} config - Venice-specific configuration.
   * @returns {Promise<void>}
   * @throws {Error} If the API key is missing.
   */
  public async initialize(config: VeniceProviderConfig): Promise<void> {
    if (!config.apiKey) {
      throw new Error('API key is required for VeniceProvider. Set VENICE_API_KEY.');
    }

    this.defaultModelId = config.defaultModelId ?? VENICE_DEFAULT_MODEL;
    this.includeVeniceSystemPrompt = config.includeVeniceSystemPrompt ?? false;

    try {
      await this.delegate.initialize({
        apiKey: config.apiKey,
        baseURL: config.baseURL ?? VENICE_DEFAULT_BASE_URL,
        defaultModelId: this.defaultModelId,
        requestTimeout: config.requestTimeout ?? 60000,
        // The host's pool options reach the delegate's pool, with this provider's own strategy variable: the strategy
        // is always given, so the delegate never reads AGENTOS_KEY_POOL_STRATEGY_OPENAI, which names OpenAI's keys.
        keyPool: {
          ...config.keyPool,
          strategy: config.keyPool?.strategy ?? keyPoolStrategyFromEnv('venice').strategy ?? 'round-robin',
        },
        servedAs: {
          providerId: 'venice',
          vendorParamKeys: VENICE_ONLY_PARAM_KEYS,
        },
      });
    } finally {
      this.isInitialized = this.delegate.isInitialized;
    }

    console.log(`VeniceProvider initialized. Default model: ${this.defaultModelId}.`);
  }

  /**
   * Prepares completion options for Venice: drops OpenAI's `store` flag and
   * injects default `venice_parameters`, merging caller overrides on top.
   */
  private withVeniceParameters(options: ModelCompletionOptions): ModelCompletionOptions {
    const cleaned = withoutOpenAiStore(options);
    const existingCustom = cleaned.customModelParams;
    const callerVenice =
      existingCustom?.venice_parameters &&
      typeof existingCustom.venice_parameters === 'object' &&
      !Array.isArray(existingCustom.venice_parameters)
        ? (existingCustom.venice_parameters as Record<string, unknown>)
        : undefined;
    return {
      ...cleaned,
      customModelParams: {
        ...existingCustom,
        venice_parameters: {
          include_venice_system_prompt: this.includeVeniceSystemPrompt,
          ...callerVenice,
        },
      },
    };
  }

  /** @inheritdoc */
  public async generateCompletion(
    modelId: string,
    messages: ChatMessage[],
    options: ModelCompletionOptions,
  ): Promise<ModelCompletionResponse> {
    return this.delegate.generateCompletion(modelId, messages, this.withVeniceParameters(options));
  }

  /** @inheritdoc */
  public async *generateCompletionStream(
    modelId: string,
    messages: ChatMessage[],
    options: ModelCompletionOptions,
  ): AsyncGenerator<ModelCompletionResponse, void, undefined> {
    yield* this.delegate.generateCompletionStream(modelId, messages, this.withVeniceParameters(options));
  }

  /**
   * Venice AI does not support embeddings through this provider.
   *
   * @throws {Error} Always — embeddings are not supported on VeniceProvider.
   */
  public async generateEmbeddings(
    _modelId: string,
    _texts: string[],
    _options?: ProviderEmbeddingOptions,
  ): Promise<ProviderEmbeddingResponse> {
    throw new Error('Venice AI does not support embeddings through this provider. Use a dedicated embedding provider.');
  }

  /**
   * Returns a static catalog of known Venice AI chat models.
   *
   * @param {{ capability?: string }} [filter] - Optional capability filter.
   * @returns {Promise<ModelInfo[]>} Venice model catalog.
   */
  public async listAvailableModels(filter?: { capability?: string }): Promise<ModelInfo[]> {
    if (filter?.capability) {
      return VENICE_MODELS.filter((m) => m.capabilities.includes(filter.capability!));
    }
    return [...VENICE_MODELS];
  }

  /** @inheritdoc */
  public async getModelInfo(modelId: string): Promise<ModelInfo | undefined> {
    return VENICE_MODELS.find((m) => m.modelId === modelId);
  }

  /** @inheritdoc */
  public async checkHealth(): Promise<{ isHealthy: boolean; details?: unknown }> {
    return this.delegate.checkHealth();
  }

  /** @inheritdoc */
  public async shutdown(): Promise<void> {
    await this.delegate.shutdown();
    this.isInitialized = false;
    console.log('VeniceProvider shutdown complete.');
  }
}
