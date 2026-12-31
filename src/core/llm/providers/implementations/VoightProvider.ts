/**
 * @fileoverview Implements the IProvider interface for Voight, a gateway that
 * serves models from several makers behind one OpenAI-compatible API.
 *
 * Like {@link OpperProvider}, this is a thin wrapper around
 * {@link OpenAIProvider}: the transport (key pool, retries, streaming, abort,
 * tool calls, structured output) is reused as it is. Three things of Voight's
 * API differ from what the transport assumes, and the wrapper states each in
 * {@link OpenAITransportIdentity}: `GET /models` is public, so a key is checked
 * at `GET /key`; a call's cost comes in the answer's body, with no header; and
 * a Gemini model's thought signature travels on its tool calls.
 *
 * @module backend/agentos/core/llm/providers/implementations/VoightProvider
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

/** Where a Voight request goes when the config names no base URL (https://docs.voight.xyz/gateway/quickstart). */
export const VOIGHT_DEFAULT_BASE_URL = 'https://gateway.voight.xyz/v1';

/** The model a Voight call uses when it names none. */
export const VOIGHT_DEFAULT_MODEL = 'z-ai/glm-5.4';

/** The low-cost model for lightweight or discovery tasks. */
export const VOIGHT_CHEAP_MODEL = 'qwen/qwen4-35b-a3b';

/**
 * Answers 200 with the key's own record for a working key and 401 for any
 * other. `GET /models` answers 200 to any key, so it cannot tell the two apart.
 */
export const VOIGHT_KEY_CHECK_PATH = '/key';

/** The hosts a Voight base URL may name over plain http: the machine itself, as a local proxy or test server is. */
const VOIGHT_PLAIN_HTTP_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1']);

/**
 * Refuses a Voight base URL the key would cross the network in the clear to: one that is not https, unless its host is
 * this machine (`localhost` or `127.0.0.1`), and one that is not a URL. Every Voight request carries the key as a
 * bearer token, so this runs before anything is sent: in {@link VoightProvider.initialize}, for the config's `baseURL`
 * (which `VOIGHT_BASE_URL` fills), and in the key probe for the base URL its caller names.
 *
 * @param baseUrl The base URL a Voight request would go to.
 * @throws {Error} Naming the URL's scheme, when it is not https and the host is not local, or when it does not parse.
 */
export function refuseInsecureVoightBaseUrl(baseUrl: string): void {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error("The Voight base URL (VOIGHT_BASE_URL, or the config's baseURL) is not a valid URL.");
  }
  if (url.protocol === 'https:') return;
  if (url.protocol === 'http:' && VOIGHT_PLAIN_HTTP_HOSTS.has(url.hostname.toLowerCase())) return;
  throw new Error(
    `The Voight base URL (VOIGHT_BASE_URL, or the config's baseURL) must use https; ${url.protocol}// is allowed only ` +
      'for localhost or 127.0.0.1, since every request carries the Voight key.',
  );
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/**
 * Configuration for the VoightProvider.
 *
 * @example
 * const config: VoightProviderConfig = {
 *   apiKey: process.env.VOIGHT_API_KEY!,
 *   defaultModelId: 'z-ai/glm-5.4',
 * };
 */
export interface VoightProviderConfig {
  /** Voight API key. Sourced from `VOIGHT_API_KEY`. */
  apiKey: string;
  /**
   * Base URL override.
   * @default "https://gateway.voight.xyz/v1"
   */
  baseURL?: string;
  /**
   * Default model to use when none is specified, as `maker/model`.
   * @default "z-ai/glm-5.4"
   */
  defaultModelId?: string;
  /** Request timeout in milliseconds. @default 60000 */
  requestTimeout?: number;
  /**
   * Pool options for several keys in `apiKey`, passed to the `OpenAIProvider` this provider sends through:
   * the strategy (else `AGENTOS_KEY_POOL_STRATEGY_VOIGHT`, else `AGENTOS_KEY_POOL_STRATEGY`, else round-robin;
   * never the OpenAI variable), the timings, and the `store` and `id` that persist the keys' standing.
   */
  keyPool?: OpenAIProviderConfig['keyPool'];
}

// ---------------------------------------------------------------------------
// Known model catalog
// ---------------------------------------------------------------------------

/**
 * A few of the models Voight serves (checked against its public catalog,
 * `GET https://gateway.voight.xyz/v1/models`, on 2026-12-31). The full list is
 * at https://voight.xyz/models; any id there can be passed as the model. No
 * price is listed: a call's `costUSD` is the cost Voight reported for it.
 */
const VOIGHT_MODELS: ModelInfo[] = [
  {
    modelId: VOIGHT_DEFAULT_MODEL,
    providerId: 'voight',
    displayName: 'GLM-5.4',
    description: 'Z.ai GLM-5.4 through Voight.',
    capabilities: ['chat', 'tool_use', 'json_mode', 'vision_input'],
    contextWindowSize: 1_000_000,
    outputTokenLimit: 32_768,
    supportsStreaming: true,
    isDefaultModel: true,
    status: 'active',
  },
  {
    modelId: 'z-ai/glm-5.3-flash',
    providerId: 'voight',
    displayName: 'GLM-5.3 Flash',
    description: 'Z.ai GLM-5.3 Flash through Voight.',
    capabilities: ['chat', 'tool_use', 'json_mode', 'vision_input'],
    contextWindowSize: 1_000_000,
    outputTokenLimit: 32_768,
    supportsStreaming: true,
    status: 'active',
  },
  {
    modelId: VOIGHT_CHEAP_MODEL,
    providerId: 'voight',
    displayName: 'Qwen4 35B-A3B',
    description: 'Qwen4 35B-A3B through Voight.',
    capabilities: ['chat', 'tool_use', 'json_mode', 'vision_input'],
    contextWindowSize: 131_072,
    outputTokenLimit: 8_192,
    supportsStreaming: true,
    status: 'active',
  },
  {
    modelId: 'qwen/qwen3.8-27b',
    providerId: 'voight',
    displayName: 'Qwen 3.8 27B',
    description: 'Qwen 3.8 27B through Voight.',
    capabilities: ['chat', 'tool_use', 'json_mode', 'vision_input'],
    contextWindowSize: 131_072,
    outputTokenLimit: 16_384,
    supportsStreaming: true,
    status: 'active',
  },
  {
    modelId: 'mistralai/mistral-5-nano',
    providerId: 'voight',
    displayName: 'Mistral 5 Nano',
    description: 'Mistral 5 Nano through Voight.',
    capabilities: ['chat', 'tool_use', 'json_mode'],
    contextWindowSize: 200_000,
    outputTokenLimit: 16_384,
    supportsStreaming: true,
    status: 'active',
  },
  {
    modelId: 'google/gemini-4-carbon',
    providerId: 'voight',
    displayName: 'Gemini 4 Carbon',
    description: 'Google Gemini 4 Carbon through Voight.',
    capabilities: ['chat', 'tool_use', 'json_mode', 'vision_input'],
    contextWindowSize: 1_048_576,
    outputTokenLimit: 32_768,
    supportsStreaming: true,
    status: 'active',
  },
];

// ---------------------------------------------------------------------------
// Provider implementation
// ---------------------------------------------------------------------------

/**
 * @class VoightProvider
 * @implements {IProvider}
 *
 * Thin wrapper around {@link OpenAIProvider} that targets Voight's
 * OpenAI-compatible API. The transport is served as `voight`: its log events
 * name `voight`, and a call's `costUSD` is the cost Voight reported, absent
 * when an answer reports none.
 *
 * @example
 * const voight = new VoightProvider();
 * await voight.initialize({ apiKey: process.env.VOIGHT_API_KEY! });
 * const res = await voight.generateCompletion('z-ai/glm-5.4', messages, {});
 */
export class VoightProvider implements IProvider {
  /** @inheritdoc */
  public readonly providerId: string = 'voight';
  /** @inheritdoc */
  public isInitialized: boolean = false;
  /** @inheritdoc */
  public defaultModelId?: string;

  /** The OpenAI transport, which handles the HTTP calls, SSE streaming, retries and the key pool. */
  private delegate = new OpenAIProvider();

  constructor() {}

  /**
   * Initializes the transport with Voight's base URL and the caller's key,
   * which is checked at `GET /key`. This provider is ready exactly when its
   * transport is: an initialize that fails after an earlier one succeeded
   * leaves it not ready.
   *
   * @param {VoightProviderConfig} config - Voight-specific configuration.
   * @returns {Promise<void>}
   * @throws {Error} If Voight refuses the key. Also if the key is missing, or the base URL is not https and names a
   *   host other than this machine ({@link refuseInsecureVoightBaseUrl}); nothing is sent then, and the provider's
   *   state is unchanged.
   */
  public async initialize(config: VoightProviderConfig): Promise<void> {
    if (!config.apiKey) {
      throw new Error('API key is required for VoightProvider. Set VOIGHT_API_KEY.');
    }
    // An empty or whitespace-only base URL is unset.
    const baseURL = config.baseURL?.trim() ? config.baseURL : VOIGHT_DEFAULT_BASE_URL;
    refuseInsecureVoightBaseUrl(baseURL);
    const defaultModelId = config.defaultModelId ?? VOIGHT_DEFAULT_MODEL;

    try {
      await this.delegate.initialize({
        apiKey: config.apiKey,
        baseURL,
        defaultModelId,
        requestTimeout: config.requestTimeout ?? 60000,
        // The strategy is always given, so the transport never reads AGENTOS_KEY_POOL_STRATEGY_OPENAI, which names
        // OpenAI's keys.
        keyPool: {
          ...config.keyPool,
          strategy: config.keyPool?.strategy ?? keyPoolStrategyFromEnv('voight').strategy ?? 'round-robin',
        },
        servedAs: {
          providerId: 'voight',
          reportsCostInBody: true,
          toolCallSignatures: true,
          keyCheckPath: VOIGHT_KEY_CHECK_PATH,
        },
      });
      this.defaultModelId = defaultModelId;
    } finally {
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
   * Voight publishes no embeddings endpoint.
   *
   * @throws {Error} Always: embeddings are not supported on VoightProvider.
   */
  public async generateEmbeddings(
    _modelId: string,
    _texts: string[],
    _options?: ProviderEmbeddingOptions,
  ): Promise<ProviderEmbeddingResponse> {
    throw new Error('Voight does not support embeddings. Use a dedicated embedding provider.');
  }

  /**
   * Returns a static catalog of well-known models Voight serves.
   *
   * @param {{ capability?: string }} [filter] - Optional capability filter.
   * @returns {Promise<ModelInfo[]>} Voight model catalog.
   */
  public async listAvailableModels(filter?: { capability?: string }): Promise<ModelInfo[]> {
    const models = filter?.capability
      ? VOIGHT_MODELS.filter((m) => m.capabilities.includes(filter.capability!))
      : VOIGHT_MODELS;
    return models.map((m) => ({ ...m, capabilities: [...m.capabilities] }));
  }

  /** @inheritdoc */
  public async getModelInfo(modelId: string): Promise<ModelInfo | undefined> {
    return (await this.listAvailableModels()).find((m) => m.modelId === modelId);
  }

  /**
   * Checks the key at `GET /key`. A provider that is not ready is unhealthy, and no request is sent.
   *
   * @returns {Promise<{ isHealthy: boolean; details?: unknown }>} The transport's verdict, or unhealthy when not ready.
   */
  public async checkHealth(): Promise<{ isHealthy: boolean; details?: unknown }> {
    if (!this.isInitialized) {
      return { isHealthy: false, details: { message: 'VoightProvider is not initialized.' } };
    }
    return this.delegate.checkHealth();
  }

  /** @inheritdoc */
  public async shutdown(): Promise<void> {
    await this.delegate.shutdown();
    this.isInitialized = false;
  }
}
