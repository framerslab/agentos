/**
 * @fileoverview Implements the IProvider interface for Opper, an AI gateway
 * that serves models from many vendors behind one OpenAI-compatible API.
 *
 * Like {@link TogetherProvider}, this is a thin wrapper around
 * {@link OpenAIProvider}: Opper's `/v3/compat` endpoint speaks the OpenAI
 * Chat Completions, Responses and Embeddings APIs, so the OpenAI transport
 * (key pool, retries, streaming, abort, tool calls) is reused as it is. The
 * wrapper gives Opper its provider id, base URL, default model and catalog.
 *
 * @module backend/agentos/core/llm/providers/implementations/OpperProvider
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

/**
 * Where an Opper request goes when the config names no base URL: the
 * OpenAI-compatible root of Opper's API (https://docs.opper.ai).
 */
export const OPPER_DEFAULT_BASE_URL = 'https://api.opper.ai/v3/compat';

/**
 * The response header Opper reports a call's cost in, in USD, on chat completions, responses and embeddings that
 * are read whole (`X-Opper-Cost`; a streamed answer carries the same figure as `cost` on its last chunk):
 * https://api.opper.ai/v3/openapi.yaml, read 2026-12-06.
 */
export const OPPER_COST_HEADER = 'X-Opper-Cost';

/** The model an Opper call uses when it names none. */
const OPPER_DEFAULT_MODEL = 'gpt-4o';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/**
 * Configuration for the OpperProvider.
 *
 * @example
 * const config: OpperProviderConfig = {
 *   apiKey: process.env.OPPER_API_KEY!,
 *   defaultModelId: 'claude-sonnet-4-6',
 * };
 */
export interface OpperProviderConfig {
  /** Opper API key. Sourced from `OPPER_API_KEY`. */
  apiKey: string;
  /**
   * Base URL override.
   * @default "https://api.opper.ai/v3/compat"
   */
  baseURL?: string;
  /**
   * Default model to use when none is specified. Opper names a model by its
   * bare name (`claude-sonnet-4-6`), which Opper routes to any provider that
   * serves it, or as `provider/model` (`anthropic/claude-sonnet-4-6`) to pin
   * one route.
   * @default "gpt-4o"
   */
  defaultModelId?: string;
  /** Request timeout in milliseconds. @default 60000 */
  requestTimeout?: number;
  /**
   * Pool options for several keys in `apiKey`, passed to the `OpenAIProvider` this provider sends through:
   * the strategy (else `AGENTOS_KEY_POOL_STRATEGY_OPPER`, else `AGENTOS_KEY_POOL_STRATEGY`, else round-robin;
   * never the OpenAI variable), the timings, and the `store` and `id` that persist the keys' standing.
   */
  keyPool?: OpenAIProviderConfig['keyPool'];
}

// ---------------------------------------------------------------------------
// Known model catalog
// ---------------------------------------------------------------------------

/**
 * A few of the models Opper serves, each by its bare name (checked against
 * Opper's public catalog, `GET https://api.opper.ai/v3/models`, on
 * 2026-11-05). The full list is at https://opper.ai/models; any id there can
 * be passed as the model. No price is listed: Opper bills the rate of the
 * route that served the call, and a call's `costUSD` is the cost Opper
 * reported for it ({@link OPPER_COST_HEADER}).
 */
const OPPER_MODELS: ModelInfo[] = [
  {
    modelId: 'gpt-4o',
    providerId: 'opper',
    displayName: 'GPT-4o',
    description: 'OpenAI GPT-4o through Opper.',
    capabilities: ['chat', 'tool_use', 'vision_input', 'json_mode'],
    contextWindowSize: 128000,
    supportsStreaming: true,
    status: 'active',
  },
  {
    modelId: 'gpt-4o-mini',
    providerId: 'opper',
    displayName: 'GPT-4o mini',
    description: 'OpenAI GPT-4o mini through Opper.',
    capabilities: ['chat', 'tool_use', 'vision_input', 'json_mode'],
    contextWindowSize: 128000,
    supportsStreaming: true,
    status: 'active',
  },
  {
    modelId: 'claude-sonnet-4-6',
    providerId: 'opper',
    displayName: 'Claude Sonnet 4.6',
    description: 'Anthropic Claude Sonnet 4.6 through Opper.',
    capabilities: ['chat', 'tool_use', 'vision_input', 'json_mode'],
    contextWindowSize: 1000000,
    supportsStreaming: true,
    status: 'active',
  },
];

// ---------------------------------------------------------------------------
// Provider implementation
// ---------------------------------------------------------------------------

/**
 * @class OpperProvider
 * @implements {IProvider}
 *
 * Thin wrapper around {@link OpenAIProvider} that targets Opper's
 * OpenAI-compatible API. Chat, streaming, tool calls and embeddings go to
 * `/chat/completions`, `/responses` and `/embeddings` under the base URL.
 * The transport is served as `opper`: its log events (retries, a key pool
 * with every key out, malformed streams) name `opper`, a call's `costUSD` is
 * the cost Opper reported and is absent when Opper reported none.
 *
 * @example
 * const opper = new OpperProvider();
 * await opper.initialize({ apiKey: process.env.OPPER_API_KEY! });
 * const res = await opper.generateCompletion('claude-sonnet-4-6', messages, {});
 */
export class OpperProvider implements IProvider {
  /** @inheritdoc */
  public readonly providerId: string = 'opper';
  /** @inheritdoc */
  public isInitialized: boolean = false;
  /** @inheritdoc */
  public defaultModelId?: string;

  /**
   * Internal OpenAI provider instance that handles the actual API communication.
   * Opper's API is OpenAI-compatible, so we reuse the OpenAI transport layer.
   */
  private delegate = new OpenAIProvider();

  constructor() {}

  /**
   * Initializes the provider by configuring the underlying OpenAI delegate
   * with Opper's base URL and the caller's API key. The delegate lists the
   * models at `GET /models` to check the key, as it does for OpenAI. This
   * provider is ready exactly when its delegate is: an initialize that fails
   * after an earlier one succeeded leaves it not ready, as it leaves the
   * delegate.
   *
   * @param {OpperProviderConfig} config - Opper-specific configuration.
   * @returns {Promise<void>}
   * @throws {Error} If the API key is missing.
   */
  public async initialize(config: OpperProviderConfig): Promise<void> {
    if (!config.apiKey) {
      throw new Error('API key is required for OpperProvider. Set OPPER_API_KEY.');
    }

    this.defaultModelId = config.defaultModelId ?? OPPER_DEFAULT_MODEL;

    try {
      await this.delegate.initialize({
        apiKey: config.apiKey,
        baseURL: config.baseURL ?? OPPER_DEFAULT_BASE_URL,
        // The default model stays on this wrapper and is not passed on. With a
        // default, OpenAIProvider's health check asks for `GET /models/{id}`,
        // a route Opper's API does not have (it answers 404); without one, the
        // check lists the models at `GET /models`, which it serves.
        requestTimeout: config.requestTimeout ?? 60000,
        // The host's pool options reach the delegate's pool, with this provider's own strategy variable: the strategy
        // is always given, so the delegate never reads AGENTOS_KEY_POOL_STRATEGY_OPENAI, which names OpenAI's keys.
        keyPool: { ...config.keyPool, strategy: config.keyPool?.strategy ?? keyPoolStrategyFromEnv('opper').strategy ?? 'round-robin' },
        // The transport runs under Opper's name: its events name `opper`, and a call is costed from what Opper
        // reports, never from OpenAI's price table.
        servedAs: { providerId: 'opper', reportedCostHeader: OPPER_COST_HEADER },
      });
    } finally {
      // The delegate clears its own flag when its model listing fails and keeps it when it refuses the config before
      // touching its state, so following it reports what the delegate will serve.
      this.isInitialized = this.delegate.isInitialized;
    }
  }

  /** @inheritdoc */
  public async generateCompletion(
    modelId: string,
    messages: ChatMessage[],
    options: ModelCompletionOptions,
  ): Promise<ModelCompletionResponse> {
    return this.delegate.generateCompletion(modelId, messages, withoutOpenAiStore(options));
  }

  /** @inheritdoc */
  public async *generateCompletionStream(
    modelId: string,
    messages: ChatMessage[],
    options: ModelCompletionOptions,
  ): AsyncGenerator<ModelCompletionResponse, void, undefined> {
    yield* this.delegate.generateCompletionStream(modelId, messages, withoutOpenAiStore(options));
  }

  /**
   * Embeddings go to Opper's OpenAI-compatible `/embeddings` endpoint.
   *
   * @param {string} modelId - Embedding model ID, such as `text-embedding-3-small`.
   * @param {string[]} texts - Texts to embed.
   * @param {ProviderEmbeddingOptions} [options] - Embedding options.
   * @returns {Promise<ProviderEmbeddingResponse>} Embedding response.
   */
  public async generateEmbeddings(
    modelId: string,
    texts: string[],
    options?: ProviderEmbeddingOptions,
  ): Promise<ProviderEmbeddingResponse> {
    return this.delegate.generateEmbeddings(modelId, texts, options);
  }

  /**
   * Returns a static catalog of well-known models Opper serves.
   *
   * @param {{ capability?: string }} [filter] - Optional capability filter.
   * @returns {Promise<ModelInfo[]>} Opper model catalog.
   */
  public async listAvailableModels(filter?: { capability?: string }): Promise<ModelInfo[]> {
    if (filter?.capability) {
      return OPPER_MODELS.filter(m => m.capabilities.includes(filter.capability!));
    }
    return [...OPPER_MODELS];
  }

  /** @inheritdoc */
  public async getModelInfo(modelId: string): Promise<ModelInfo | undefined> {
    return OPPER_MODELS.find(m => m.modelId === modelId);
  }

  /** @inheritdoc */
  public async checkHealth(): Promise<{ isHealthy: boolean; details?: unknown }> {
    return this.delegate.checkHealth();
  }

  /** @inheritdoc */
  public async shutdown(): Promise<void> {
    await this.delegate.shutdown();
    this.isInitialized = false;
  }
}
