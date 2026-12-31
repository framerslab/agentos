// File: backend/agentos/core/llm/providers/implementations/LiteLLMProvider.ts

/**
 * @fileoverview Implements the IProvider interface for LiteLLM, a unified AI
 * gateway that provides access to 100+ LLM providers (Anthropic, OpenAI,
 * Google, Bedrock, Azure, Ollama, etc.) through an OpenAI-compatible proxy.
 *
 * Like {@link GroqProvider}, this is a thin wrapper around {@link OpenAIProvider}
 * since the LiteLLM proxy exposes a fully OpenAI-compatible API. The wrapper
 * exists so AIModelProviderManager can identify LiteLLM-specific configuration
 * (provider ID, dynamic model catalog via `/v1/models`, etc.).
 *
 * @module backend/agentos/core/llm/providers/implementations/LiteLLMProvider
 * @implements {IProvider}
 */

import { trimEnd } from '../../../utils/trimCharacters.js';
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
import { OPENAI_SMALL_TEXT_MODEL } from './openaiModelFamilies';
import { withoutOpenAiStore } from './openaiGatewayOptions';
import { keyPoolStrategyFromEnv } from '../../../providers/ApiKeyPool.js';
import { createContentSafeConsole } from '../../../logging/contentSafeConsole.js';

/** This module's fixed diagnostic origin; no runtime name enters telemetry. */
const console = createContentSafeConsole('litellm_provider');

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/**
 * Configuration for the LiteLLMProvider.
 *
 * @example
 * const config: LiteLLMProviderConfig = {
 *   apiKey: process.env.LITELLM_API_KEY!,
 *   baseURL: 'http://localhost:4000/v1',
 *   defaultModelId: 'anthropic/claude-sonnet-5-5',
 * };
 */
export interface LiteLLMProviderConfig {
  /** LiteLLM proxy master key or virtual key. */
  apiKey: string;
  /**
   * Base URL of the LiteLLM proxy.
   * @default "http://localhost:4000/v1"
   */
  baseURL?: string;
  /**
   * Default model to use when none is specified.
   * Uses LiteLLM's provider-prefixed format (e.g. "anthropic/claude-sonnet-5-5").
   * @default "gpt-6-luna"
   */
  defaultModelId?: string;
  /** Request timeout in milliseconds. @default 60000 */
  requestTimeout?: number;
  /**
   * Pool options for several keys in `apiKey`, passed to the `OpenAIProvider` this provider sends through:
   * the strategy (else `AGENTOS_KEY_POOL_STRATEGY_LITELLM`, else `AGENTOS_KEY_POOL_STRATEGY`, else round-robin;
   * never the OpenAI variable), the timings, and the `store` and `id` that persist the keys' standing.
   */
  keyPool?: OpenAIProviderConfig['keyPool'];
}

// ---------------------------------------------------------------------------
// Provider implementation
// ---------------------------------------------------------------------------

/**
 * @class LiteLLMProvider
 * @implements {IProvider}
 *
 * Thin wrapper around {@link OpenAIProvider} that targets a self-hosted
 * LiteLLM proxy. All request/response handling is delegated to the
 * underlying OpenAI provider since LiteLLM exposes a fully
 * OpenAI-compatible API.
 *
 * Models are dynamic and depend on the proxy configuration. Use
 * {@link listAvailableModels} to discover what the proxy serves.
 *
 * @example
 * const litellm = new LiteLLMProvider();
 * await litellm.initialize({
 *   apiKey: process.env.LITELLM_API_KEY!,
 *   baseURL: 'http://localhost:4000/v1',
 * });
 * const res = await litellm.generateCompletion(
 *   'anthropic/claude-sonnet-5-5',
 *   messages,
 *   {}
 * );
 */
export class LiteLLMProvider implements IProvider {
  /** @inheritdoc */
  public readonly providerId: string = 'litellm';
  /** @inheritdoc */
  public isInitialized: boolean = false;
  /** @inheritdoc */
  public defaultModelId?: string;

  private delegate = new OpenAIProvider();
  private proxyBaseURL: string = 'http://localhost:4000/v1';
  private proxyApiKey: string = '';
  /** How long one key's model listing waits, the answer's body included: the provider's `requestTimeout`. */
  private listTimeoutMs: number = 60000;

  constructor() {}

  /**
   * Initializes the provider by configuring the underlying OpenAI delegate
   * with the LiteLLM proxy URL and API key.
   */
  public async initialize(config: LiteLLMProviderConfig): Promise<void> {
    if (!config.apiKey) {
      throw new Error(
        'API key is required for LiteLLMProvider. Set LITELLM_API_KEY.',
      );
    }

    this.defaultModelId = config.defaultModelId ?? OPENAI_SMALL_TEXT_MODEL;
    this.proxyBaseURL = config.baseURL ?? 'http://localhost:4000/v1';
    this.proxyApiKey = config.apiKey;
    this.listTimeoutMs = config.requestTimeout ?? 60000;

    await this.delegate.initialize({
      apiKey: config.apiKey,
      baseURL: this.proxyBaseURL,
      defaultModelId: this.defaultModelId,
      requestTimeout: config.requestTimeout ?? 60000,
      // The host's pool options reach the delegate's pool, with this provider's own strategy variable: the strategy
      // is always given, so the delegate never reads AGENTOS_KEY_POOL_STRATEGY_OPENAI, which names OpenAI's keys.
      keyPool: { ...config.keyPool, strategy: config.keyPool?.strategy ?? keyPoolStrategyFromEnv('litellm').strategy ?? 'round-robin' },
      // The transport's log events and its error for a pool with no key left name this provider, not `openai`.
      servedAs: { providerId: 'litellm' },
    });

    this.isInitialized = true;
    console.log(
      `LiteLLMProvider initialized. Proxy: ${this.proxyBaseURL}, default model: ${this.defaultModelId}.`,
    );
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

  /** @inheritdoc */
  public async generateEmbeddings(
    modelId: string,
    texts: string[],
    options?: ProviderEmbeddingOptions,
  ): Promise<ProviderEmbeddingResponse> {
    return this.delegate.generateEmbeddings(modelId, texts, options);
  }

  /**
   * Queries the LiteLLM proxy's `/v1/models` endpoint to discover
   * available models dynamically. A comma-separated `apiKey` is a key pool,
   * never one bearer token: the listing sends one key at a time, in the
   * order given, and returns the first list a key is answered with. With no
   * key answered, or no answer, the list is empty. The listing is a catalog
   * read outside the key pool: it does not read a key's standing or the
   * pool's strategy, and records nothing in the pool. Each key's attempt,
   * reading the answer included, waits at most the provider's
   * `requestTimeout` (60 seconds by default) before the next key is tried.
   */
  public async listAvailableModels(
    filter?: { capability?: string },
  ): Promise<ModelInfo[]> {
    const url = trimEnd(this.proxyBaseURL, '/') + '/models';
    for (const key of this.proxyKeys()) {
      let models: ModelInfo[] | undefined;
      try {
        // One key's wait is bounded, its body read included, so a stalled answer moves the listing to the next key.
        const response = await fetch(url, {
          headers: { Authorization: `Bearer ${key}` },
          signal: AbortSignal.timeout(this.listTimeoutMs),
        });
        if (!response.ok) continue;
        const body = (await response.json()) as { data?: unknown };
        // An answer whose catalog is not a list of models (missing, null or another shape) counts as no answer, and
        // the next key is tried; an empty list is a catalog.
        const listed = body?.data;
        if (!Array.isArray(listed)) continue;
        models = listed
          .filter((m): m is { id: string } => typeof (m as { id?: unknown })?.id === 'string')
          .map((m) => ({
            modelId: m.id,
            providerId: 'litellm',
            displayName: m.id,
            capabilities: ['chat'] as string[],
            supportsStreaming: true,
            status: 'active' as const,
          }));
      } catch {
        continue;
      }
      if (!models) continue;
      if (filter?.capability) {
        return models.filter((m) => m.capabilities.includes(filter.capability!));
      }
      return models;
    }
    return [];
  }

  /** The keys of the configured `apiKey`, one per comma-separated entry, trimmed, empty entries left out. */
  private proxyKeys(): string[] {
    return this.proxyApiKey.split(',').map((key) => key.trim()).filter(Boolean);
  }

  /** @inheritdoc */
  public async getModelInfo(modelId: string): Promise<ModelInfo | undefined> {
    const models = await this.listAvailableModels();
    return models.find((m) => m.modelId === modelId);
  }

  /** @inheritdoc */
  public async checkHealth(): Promise<{ isHealthy: boolean; details?: unknown }> {
    return this.delegate.checkHealth();
  }

  /** @inheritdoc */
  public async shutdown(): Promise<void> {
    await this.delegate.shutdown();
    this.isInitialized = false;
    console.log('LiteLLMProvider shutdown complete.');
  }
}
