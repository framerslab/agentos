// File: backend/agentos/core/llm/providers/implementations/OpenRouterProvider.ts
/**
 * @fileoverview Implements the IProvider interface for OpenRouter, a service that
 * provides access to a wide variety of LLMs from different providers through a unified API.
 * This provider handles routing requests to the specified models via OpenRouter.
 * @module backend/agentos/core/llm/providers/implementations/OpenRouterProvider
 * @implements {IProvider}
 */

import { createHash } from 'node:crypto';
import axios, { AxiosInstance, AxiosError, ResponseType } from 'axios';
import {
  IProvider,
  ChatMessage,
  ModelCompletionOptions,
  ModelCompletionResponse,
  ModelInfo,
  ModelUsage,
  ProviderEmbeddingOptions,
  ProviderEmbeddingResponse,
  ModelCompletionChoice,
} from '../IProvider';
import { responseModel } from '../responseModel';
import { cutStreamError, doneChoice } from '../stream-ending.js';
import { OpenRouterProviderError } from '../errors/OpenRouterProviderError';
import { ApiKeyPool, keyPoolStrategyFromEnv, type ApiKeyPoolConfig, type ProbeResult } from '../../../providers/ApiKeyPool.js';
import { classifyKeyFailure, retryAfterMs, statusOfKinds, type KeyFailureKind } from '../../../providers/quotaErrors.js';
import {
  failedKeyProbeAnswer,
  noModelKeyProbeAnswer,
  readKeyProbeAnswer,
  startKeyProbeDeadline,
  type KeyProbeAnswer,
  type KeyProbeOptions,
} from '../../../providers/keyProbe.js';
import { createGMIErrorFromError, GMIErrorCode } from '../../../utils/errors.js'; // Corrected import path
import { clampMaxOutputTokens } from '../model-output-limits.js';
import { isEffortLevel, type EffortLevel } from '../model-effort.js';
import { GPT_6_3_ASTRA_MODELS, isOpenAIReasoningModel, openAIReasoningRoom, openAiReasoningContextWindow } from './openaiModelFamilies.js';
import { CONTEXT_WINDOW_EXCEEDED_CODE } from '../errors/errorCodes.js';
import { stripGeminiOnlyParams } from '../openrouter-only-params';
import { baseUrlCredentials, redactUrlSecrets } from '../url-secrets.js';
import { buildSchemaInstructionText, SCHEMA_INSTRUCTION_LEAD } from '../../../../api/runtime/structuredReply.js';
import { moduleLogger } from '../../../logging/loggerFactory.js';
import { listedErrorFields, safePath, safeWord } from '../../../logging/events.js';
import { isSchemaGrammarTooLarge, rememberSchemaFormatRefusal, schemaFormatRefused } from '../schema-format-refusals.js';
import { cheapestPricedChatModel } from './billing-probe-model.js';
import { resolveAttemptCount, waitForRetry, type AttemptTally } from './retry-backoff.js';
import { operationIdHeaderNamed, operationIdHeaders, resolveOperationIdHeader } from './operation-id.js';
import { isReadableStream, maskCutSecretTail, parseErrorBody, readErrorStream, STREAM_ERROR_BODY_TIMEOUT_MS } from '../stream-error-body.js';
/** This module's events, under its fixed diagnostic origin; no runtime name enters telemetry. */
const log = moduleLogger('llm', 'openrouter_provider');

/**
 * OpenRouter's API base URL, which requests go to when the config names no `baseURL`. `embedText` posts OpenRouter
 * embeddings under it too: OpenRouter serves `POST https://openrouter.ai/api/v1/embeddings`
 * (https://openrouter.ai/docs/api/api-reference/embeddings/submit-an-embedding-request, read 2026-10-25).
 */
export const OPENROUTER_DEFAULT_BASE_URL = 'https://openrouter.ai/api/v1';

/**
 * Configuration specific to the OpenRouterProvider.
 */
export interface OpenRouterProviderConfig {
  apiKey: string;
  baseURL?: string;
  defaultModelId?: string;
  siteUrl?: string;
  appName?: string;
  requestTimeout?: number;
  streamRequestTimeout?: number;
  /**
   * The key pool behind a comma-separated `apiKey`: `ordered` prefers the
   * earliest usable key (a cost order), `round-robin` spreads load (the
   * default; `AGENTOS_KEY_POOL_STRATEGY=ordered` changes it when this is
   * absent); `store` and `id` persist the keys' standing across restarts.
   */
  keyPool?: Pick<ApiKeyPoolConfig, 'strategy' | 'cooldownMs' | 'recheckMs' | 'maxRecheckMs' | 'maxRetryAfterMs' | 'loadTimeoutMs' | 'storeTimeoutMs' | 'store' | 'id'>;
  /**
   * The header each request carries its call's operation id in, a UUID made
   * once before the call's first attempt and sent on every retry of the call;
   * the next call, and a request sent again with a changed body (the schema
   * request's retry without its schema), gets a new one. When this is unset
   * the provider reads `AGENTOS_OPERATION_ID_HEADER`; with neither, no header
   * is sent. A name that is not an HTTP header name, or one the provider sets
   * itself (`Authorization`, `HTTP-Referer`, `X-Title`, ...), is refused with a
   * `RangeError` by `initialize()`, by each call and by `probeApiKey()`, before
   * anything is sent.
   */
  operationIdHeader?: string;
}

/**
 * OpenRouter's error envelope. It arrives as an HTTP error body, as the
 * body of a 200 whose provider failed after accepting the request, on a
 * choice (`finish_reason: 'error'`), or as a mid-stream SSE event. `code`
 * is the HTTP status the failure maps to; `metadata.error_type` is
 * OpenRouter's stable typed code (the OpenRouter error reference).
 */
export interface OpenRouterErrorEnvelope {
  code?: number | string;
  message?: string;
  metadata?: Record<string, unknown>;
}

interface OpenRouterChatChoice {
  index: number;
  message?: {
    role: ChatMessage['role'];
    content: string | null;
    tool_calls?: ChatMessage['tool_calls'];
    /** Set when the model declined as output (`finish_reason: 'content_filter'`). */
    refusal?: string | null;
  };
  delta?: {
    role?: ChatMessage['role'];
    content?: string | null;
    refusal?: string | null;
    tool_calls?: Array<{
      index: number;
      id?: string;
      type?: 'function';
      function?: { name?: string; arguments?: string; };
    }>;
  };
  finish_reason: string | null;
  logprobs?: unknown;
  /** Present with `finish_reason: 'error'`: the provider failed mid-generation. */
  error?: OpenRouterErrorEnvelope;
}

interface OpenRouterChatCompletionAPIResponse {
  id: string;
  object: string;
  created: number;
  model: string;
  /**
   * Upstream host that served this completion (e.g. 'Groq', 'DeepInfra').
   * OpenRouter includes it on both non-stream responses and stream chunks.
   */
  provider?: string;
  choices: OpenRouterChatChoice[];
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    cost?: number;
    /**
     * Present when the request sets `usage: { include: true }` — prompt
     * tokens served from the upstream host's prompt cache. 0 or absent on
     * hosts without prompt-caching support.
     */
    prompt_tokens_details?: { cached_tokens?: number };
  };
  /** A 200 whose body reports a failure instead of choices, or a mid-stream error event. */
  error?: OpenRouterErrorEnvelope;
}

/**
 * Default OpenRouter provider-routing preferences from the environment.
 *
 * `OPENROUTER_PROVIDER_ORDER` (comma-separated upstream host names, e.g.
 * `Groq,DeepInfra`) pins an explicit host preference — tried in order with
 * `allow_fallbacks: true` so an unavailable pin falls through to the rest of
 * the pool. `OPENROUTER_PROVIDER_SORT` (`price` | `throughput` | `latency`)
 * sets the routing sort, and acts as the tiebreak when both are set; a value
 * outside that set is ignored with a one-time warning rather than sent to the
 * API, where an unknown sort fails every request routed through the default.
 * Returns `undefined` when neither env yields a usable value so default
 * routing stays byte-identical.
 *
 * Why this lives in the provider: routing consistency is a prerequisite for
 * upstream prompt-cache hits (caches are per-host, so price-variance routing
 * cold-misses even cache-capable hosts), and callers that resolve their
 * provider through a router cannot gate `customModelParams` on "openrouter"
 * themselves — every provider spreads those params onto its own payload, and
 * non-OpenRouter APIs reject the unknown `provider` key. Caller-supplied
 * `provider` preferences (via `customModelParams`) win field-by-field over
 * these defaults.
 */
const OPENROUTER_PROVIDER_SORTS = new Set(['price', 'throughput', 'latency']);

let warnedInvalidProviderSort = false;

export function defaultOpenRouterProviderPrefs(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, unknown> | undefined {
  const sortRaw = env.OPENROUTER_PROVIDER_SORT?.trim();
  let sort: string | undefined;
  if (sortRaw) {
    if (OPENROUTER_PROVIDER_SORTS.has(sortRaw)) {
      sort = sortRaw;
    } else if (!warnedInvalidProviderSort) {
      // Warn once per process: this helper runs on every request payload.
      warnedInvalidProviderSort = true;
      log.warn('llm.option_ignored', { provider: 'openrouter', reason: 'provider_sort' });
    }
  }
  const orderRaw = env.OPENROUTER_PROVIDER_ORDER?.trim();
  const order = orderRaw
    ? orderRaw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
  if (order.length > 0) {
    return { order, allow_fallbacks: true, ...(sort ? { sort } : {}) };
  }
  if (sort) return { sort };
  return undefined;
}

/** The OpenAI id behind an OpenRouter slug, including a ~ alias or a routing suffix. */
function openRouterOpenAIModelId(slug: string): string | undefined {
  return /^~?openai\/([^:]+)/i.exec(slug)?.[1]?.toLowerCase();
}

/**
 * Leaves out what no host of a GPT-6 model takes, after custom parameters have selected the final model. Beside a strict
 * schema, which is routed only to hosts that support every parameter sent, one of these is answered with HTTP 404 "No
 * endpoints found that can handle the requested parameters" (`openai/gpt-6-luna` with a temperature, a stop sequence or
 * `top_p`, called on 2026-12-24).
 */
function omitUnsupportedOpenAIControls(payload: Record<string, unknown>): void {
  if (typeof payload.model !== 'string') return;
  if (!openRouterOpenAIModelId(payload.model)?.startsWith('gpt-6')) return;
  for (const key of ['temperature', 'top_p', 'stop', 'n', 'presence_penalty', 'frequency_penalty']) {
    delete payload[key];
  }
}

/**
 * The `reasoning.effort` to send to OpenRouter for `options.effort`, or
 * undefined to leave the field out.
 *
 * OpenRouter takes reasoning depth in a unified `reasoning` object on Chat
 * Completions, `reasoning: { effort }`, whose values (`max`, `xhigh`,
 * `high`, `medium`, `low`, `minimal`, `none`) include every agentos level,
 * and maps a level the model does not support to the nearest one it does
 * (https://openrouter.ai/docs/guides/best-practices/reasoning-tokens), so the
 * level passes through unchanged. It is sent for the OpenAI reasoning slugs
 * (`openai/o*`, `openai/gpt-5*`, `openai/gpt-6*`, and their `~openai/`
 * aliases), the family OpenRouter documents for effort and the one
 * `OpenAIProvider` sends `reasoning_effort` for. Other slugs keep
 * their request unchanged: on Anthropic slugs OpenRouter turns
 * `reasoning.effort` into a thinking budget derived from `max_tokens`, which
 * a short call cannot hold. A caller's own `customModelParams.reasoning`
 * replaces this value.
 *
 * @param modelId OpenRouter model slug (e.g. `'openai/gpt-6.3-astra'`).
 * @param effort Caller-supplied `options.effort`.
 */
export function openRouterReasoningEffort(modelId: string, effort: unknown): EffortLevel | undefined {
  if (!isEffortLevel(effort)) return undefined;
  const id = openRouterOpenAIModelId(modelId);
  return id && isOpenAIReasoningModel(id) ? effort : undefined;
}

/**
 * Whether an OpenRouter model slug is a hybrid reasoning model that accepts
 * `reasoning: { enabled: false }` when the caller passes `thinking: false`.
 *
 * Supported model families (optional `~` alias prefix):
 * - `deepseek/deepseek-v4` (including dated variants such as `deepseek/deepseek-v4-pro-0813`)
 * - `deepseek/deepseek-v3.2`
 * - `x-ai/grok-4.20`
 *
 * Models that do not accept reasoning disable (such as `x-ai/grok-4.7` and
 * `z-ai/glm-5.4`) return `false`.
 *
 * @param modelId OpenRouter model slug.
 */
export function openRouterSupportsReasoningDisable(modelId: string): boolean {
  const normalized = modelId.replace(/^~/, '').toLowerCase();
  return (
    normalized === 'deepseek/deepseek-v4' ||
    normalized.startsWith('deepseek/deepseek-v4-') ||
    normalized.startsWith('deepseek/deepseek-v4:') ||
    normalized === 'deepseek/deepseek-v3.2' ||
    normalized.startsWith('deepseek/deepseek-v3.2-') ||
    normalized.startsWith('deepseek/deepseek-v3.2:') ||
    normalized === 'x-ai/grok-4.20' ||
    normalized.startsWith('x-ai/grok-4.20-') ||
    normalized.startsWith('x-ai/grok-4.20:')
  );
}

/**
 * The `reasoning` request field for {@link openRouterReasoningEffort} and
 * {@link openRouterSupportsReasoningDisable}, or an empty object. Decided on
 * the model the request carries: a string `customModelParams.model` replaces
 * `modelId` on the wire, so it decides. Nothing is added when the caller
 * passes `customModelParams.reasoning` (which replaces it anyway) or
 * `customModelParams.reasoning_effort`: OpenRouter's chat reference says that
 * shorthand "Cannot be used simultaneously with reasoning.effort if they
 * differ"
 * (https://openrouter.ai/docs/api/api-reference/chat/create-a-chat-completion).
 */
function reasoningField(
  modelId: string,
  effort: unknown,
  thinking: ModelCompletionOptions['thinking'],
  customModelParams: Record<string, unknown> | undefined,
): { reasoning?: { effort: EffortLevel } | { enabled: false } } {
  if (customModelParams?.reasoning !== undefined || customModelParams?.reasoning_effort !== undefined) return {};
  const wireModel = typeof customModelParams?.model === 'string' ? customModelParams.model : modelId;
  if (thinking === false && openRouterSupportsReasoningDisable(wireModel)) {
    return { reasoning: { enabled: false } };
  }
  const level = openRouterReasoningEffort(wireModel, effort);
  return level ? { reasoning: { effort: level } } : {};
}

/**
 * Map OpenRouter usage accounting onto the normalized {@link ModelUsage}
 * shape. With `usage: { include: true }` on the request, OpenRouter reports
 * `cost` and `prompt_tokens_details.cached_tokens` (prompt tokens served
 * from the upstream host's prompt cache). The cached count is surfaced as
 * `cacheReadInputTokens` — the same normalized field AnthropicProvider
 * populates — so the api layer's `cacheReadTokens` accounting and every
 * downstream cache log light up for OpenRouter turns without caller changes.
 */
export function mapOpenRouterUsage(
  apiUsage: OpenRouterChatCompletionAPIResponse['usage'],
): ModelUsage | undefined {
  if (!apiUsage) return undefined;
  const cachedTokens = apiUsage.prompt_tokens_details?.cached_tokens;
  return {
    promptTokens: apiUsage.prompt_tokens,
    completionTokens: apiUsage.completion_tokens,
    totalTokens: apiUsage.total_tokens,
    costUSD: apiUsage.cost,
    // OpenRouter's prompt_tokens (like OpenAI's) already INCLUDES cached
    // tokens, so the provider-independent inclusive input total is the
    // prompt count as-is (Anthropic computes input + cache_read + cache_creation).
    ...(typeof apiUsage.prompt_tokens === 'number'
      ? { inclusiveInputTokens: apiUsage.prompt_tokens }
      : {}),
    ...(typeof cachedTokens === 'number' && cachedTokens >= 0
      ? { cacheReadInputTokens: cachedTokens }
      : {}),
  };
}

interface OpenRouterEmbeddingAPIResponse {
  object: 'list';
  data: Array<{
    object: 'embedding';
    embedding: number[];
    index: number;
  }>;
  model: string;
  usage: {
    prompt_tokens: number;
    total_tokens: number;
  };
}

interface OpenRouterModelAPIObject {
  id: string;
  name: string;
  description: string;
  pricing: {
    prompt: string;
    completion: string;
    request?: string;
    image?: string;
  };
  context_length: number | null;
  architecture?: {
    modality: string;
    tokenizer: string;
    instruct_type: string | null;
  };
  top_provider: {
    max_retries: number | null;
    is_fallback: boolean | null;
  };
}

interface OpenRouterListModelsAPIResponse {
  data: OpenRouterModelAPIObject[];
}

/** How many characters of the text delivered before a decline go into its details. */
const DECLINE_PARTIAL_TEXT_CHARS = 2000;

/**
 * Whether an OpenRouter error is a request larger than the model's context
 * window. Once a provider took the request, OpenRouter types it
 * `context_length_exceeded`. Its own check before routing answers HTTP 400
 * with no type, only the message: "This endpoint's maximum context length is
 * 16384 tokens. However, you requested about 33760 tokens ..." (observed
 * 2026-10-05, for streamed and plain requests alike).
 *
 * @param errorType - The typed code, when the error carries one.
 * @param code - The HTTP status, or the numeric code inside a 200 body or event.
 * @param message - The error's message as OpenRouter sent it.
 */
function isContextWindowRejection(errorType: string | undefined, code: number | undefined, message: string): boolean {
  if (errorType === 'context_length_exceeded') return true;
  return code === 400 && /maximum context length is \d+ tokens/i.test(message);
}

/**
 * A string error code that names a class (`server_error`), kept as the error's
 * code. A number in a string (`'502'`) is not one: it is neither a status the
 * registry should read nor a class the retry classifier knows.
 */
function namedErrorCode(code: unknown): string | undefined {
  return typeof code === 'string' && /^[a-z][a-z0-9_]*$/i.test(code) ? code : undefined;
}

/**
 * The error a stream chunk reports: the event's own `error`, else the error
 * on a choice that `finish_reason: 'error'` ended, as the non-stream path
 * reads a body. A choice ended by `'error'` with no error object is not a
 * documented shape and is mapped as a finish.
 */
function streamChunkError(apiChunk: OpenRouterChatCompletionAPIResponse): OpenRouterErrorEnvelope | undefined {
  if (apiChunk.error && typeof apiChunk.error === 'object') return apiChunk.error;
  // The message alone, as some upstreams send it.
  const bare: unknown = apiChunk.error;
  if (typeof bare === 'string' && bare !== '') return { message: bare } as OpenRouterErrorEnvelope;
  const choice = Array.isArray(apiChunk.choices) ? apiChunk.choices[0] : undefined;
  if (choice && choice.finish_reason === 'error' && choice.error && typeof choice.error === 'object') {
    return choice.error;
  }
  return undefined;
}

/** How OpenRouter declined a request, read from its error envelope. */
export interface OpenRouterDecline {
  /**
   * AgentOS's content-policy codes: `content_filter` for a model's own
   * refusal, `content_policy_violation` for a filter around the model. Both
   * are in `isContentPolicyRefusal`'s and the health registry's sets.
   */
  code: 'content_filter' | 'content_policy_violation';
  /** What OpenRouter reported, kept for diagnostics. */
  nativeType: 'refusal' | 'content_policy_violation' | 'moderation' | 'in_body_403' | 'content_filter_finish';
}

/**
 * Classify an OpenRouter error envelope as a content decline, or not.
 *
 * - `metadata.error_type` `refusal`: the model refused (code `content_filter`).
 * - `metadata.error_type` `content_policy_violation`: a filter flagged the
 *   input or output.
 * - The documented moderation metadata (`reasons` + `flagged_input`) with no
 *   `error_type`.
 * - With `inBody`, a numeric code 403 and no `error_type`: the error reference
 *   gives every in-body policy decline the code 403 once the HTTP line was
 *   already committed. Never applied to an HTTP 403 response, which without a
 *   decline type is a guardrail or permission block (`permission_denied`).
 *
 * @param error - The `error` object from an OpenRouter body, choice or event.
 * @param opts.inBody - True when the error sits inside an HTTP 200 body.
 * @returns The decline, or `undefined` when the error is not one.
 */
export function classifyOpenRouterDecline(
  error: unknown,
  opts: { inBody?: boolean } = {},
): OpenRouterDecline | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const env = error as OpenRouterErrorEnvelope;
  const meta = env.metadata && typeof env.metadata === 'object' ? env.metadata : undefined;
  const errorType = typeof meta?.error_type === 'string' ? meta.error_type : undefined;
  if (errorType === 'refusal') return { code: 'content_filter', nativeType: 'refusal' };
  if (errorType === 'content_policy_violation') {
    return { code: 'content_policy_violation', nativeType: 'content_policy_violation' };
  }
  if (errorType !== undefined) return undefined;
  if (Array.isArray(meta?.reasons) && typeof meta?.flagged_input === 'string') {
    return { code: 'content_policy_violation', nativeType: 'moderation' };
  }
  if (opts.inBody && env.code === 403) return { code: 'content_policy_violation', nativeType: 'in_body_403' };
  return undefined;
}

/** A message content's text: the string itself, or its text parts joined. */
function textOfContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (part && typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text : ''))
    .join('\n');
}

export class OpenRouterProvider implements IProvider {
  public readonly providerId: string = 'openrouter';
  public isInitialized: boolean = false;
  public defaultModelId?: string;

  // Corrected: Changed type of this.config to satisfy the Readonly<Required<...>> assignment by providing defaults
  private config!: Readonly<Required<Omit<OpenRouterProviderConfig, 'defaultModelId' | 'siteUrl' | 'appName' | 'baseURL' | 'requestTimeout' | 'streamRequestTimeout' | 'keyPool' | 'operationIdHeader'>> & OpenRouterProviderConfig>;
  private keyPool: ApiKeyPool | null = null;
  private client!: AxiosInstance;
  private readonly availableModelsCache: Map<string, ModelInfo> = new Map();

  constructor() {}

  public async initialize(config: OpenRouterProviderConfig): Promise<void> {
    if (!config.apiKey) {
      throw new OpenRouterProviderError(
        'OpenRouter API key (apiKey) is required for initialization.',
        'INIT_FAILED_MISSING_API_KEY'
      );
    }
    // A header name every call would refuse is refused here, before anything is sent or replaced.
    resolveOperationIdHeader(config.operationIdHeader);
    // The new pool is built before anything of the old state is touched: its construction makes no request, so a
    // timing it refuses (a RangeError) leaves this provider as it was, its pool and its recheck timer included.
    const keyPool = new ApiKeyPool(config.apiKey, {
      ...(config.keyPool ?? {}),
      ...(config.keyPool?.strategy ? {} : keyPoolStrategyFromEnv('openrouter')),
      probe: (key, kind) => this.probeKey(key, kind),
    });
    // A re-initialize replaces the configuration and the pool: the old pool first stops its timer, finishes its
    // probes (which read this provider's configuration) and writes their results, so a late probe can neither use
    // the new configuration nor overwrite what the new pool loads from the store.
    await this.keyPool?.close();
    // Corrected: Ensure all properties of Required<OpenRouterProviderConfig> are present
    // by providing defaults for optional fields before freezing.
    this.config = Object.freeze({
      apiKey: config.apiKey,
      baseURL: config.baseURL || OPENROUTER_DEFAULT_BASE_URL,
      defaultModelId: config.defaultModelId, // Can be undefined, but this.defaultModelId will store it
      siteUrl: config.siteUrl, // Can be undefined
      appName: config.appName, // Can be undefined
      requestTimeout: config.requestTimeout || 60000,
      streamRequestTimeout: config.streamRequestTimeout || 180000,
      operationIdHeader: config.operationIdHeader,
    });
    this.keyPool = keyPool;
    await this.keyPool.ready();
    this.defaultModelId = this.config.defaultModelId; // Store the potentially undefined value

    // NOTE: no Authorization header here — the key is drawn from the pool
    // PER ATTEMPT inside makeApiRequest, so a 429/402 on one key fails over
    // to the next instead of reusing a throttled key baked at init.
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'User-Agent': `AgentOS/1.0 (OpenRouterProvider; ${this.config.appName || 'UnknownApp'})`,
    };
    if (this.config.siteUrl) {
      headers['HTTP-Referer'] = this.config.siteUrl;
    }
    if (this.config.appName) {
      headers['X-Title'] = this.config.appName;
    }

    this.client = axios.create({
      baseURL: this.config.baseURL,
      headers,
    });

    // Every key of a pool of several is out (the store held them failed): the model listing would draw no key and
    // fail the initialize, and a provider that never initializes runs no recheck timer, so nothing would probe the
    // keys back until a fresh process forgot them. It initializes without the listing instead and its timer probes
    // the keys at their recheck; the model cache fills on the first lookup that misses it.
    if (keyPool.size > 1 && keyPool.usable() === 0) {
      this.isInitialized = true;
      keyPool.startRechecks();
      log.warn('llm.key_pool_out', { provider: 'openrouter', count: keyPool.size });
      return;
    }

    try {
      await this.refreshAvailableModels();
      this.isInitialized = true;
      // Failed keys are probed on the pool's own clock once the provider is up, so a provider the health
      // breaker holds still gets its keys back; the timer never keeps the process alive.
      if ((this.keyPool?.size ?? 0) > 1) this.keyPool?.startRechecks();
      log.info('llm.provider_ready', { provider: 'openrouter', count: this.availableModelsCache.size });
    } catch (error: unknown) {
      this.isInitialized = false;
      const initError = error instanceof OpenRouterProviderError ? error :
        createGMIErrorFromError( // Corrected: use imported createGMIErrorFromError
          error instanceof Error ? error : new Error(String(error)),
          GMIErrorCode.LLM_PROVIDER_ERROR, // Corrected: use imported GMIErrorCode
          { providerId: this.providerId },
          `OpenRouterProvider failed to initialize: ${error instanceof Error ? error.message : String(error)}`
        );
      log.error('llm.provider_start_failed', { provider: 'openrouter', ...listedErrorFields(initError) });
      throw initError;
    }
  }

  /** Reads `/models` into the cache. `signal`, when given, ends the read in flight and throws `REQUEST_ABORTED`. */
  private async refreshAvailableModels(signal?: AbortSignal): Promise<void> {
    const responseData = await this.makeApiRequest<OpenRouterListModelsAPIResponse>(
      '/models',
      'GET',
      this.config.requestTimeout,
      undefined,
      false,
      signal,
    );

    this.availableModelsCache.clear();
    if (responseData && Array.isArray(responseData.data)) {
      responseData.data.forEach((apiModel: OpenRouterModelAPIObject) => {
        const modelInfo = this.mapApiToModelInfo(apiModel);
        this.availableModelsCache.set(modelInfo.modelId, modelInfo);
      });
    } else {
      log.warn('llm.models_empty', { provider: 'openrouter' });
    }
  }

  private mapApiToModelInfo(apiModel: OpenRouterModelAPIObject): ModelInfo {
    const openAIId = openRouterOpenAIModelId(apiModel.id);
    const capabilities: ModelInfo['capabilities'] = ['chat', 'completion'];
    if (apiModel.architecture?.modality === 'multimodal') {
      capabilities.push('vision_input');
    }
    const knownAdvancedModelPatterns = ['gpt-3.5', 'gpt-4', 'gpt-6', 'claude-', 'gemini', 'mistral', 'llama'];
    if (knownAdvancedModelPatterns.some(pattern => apiModel.id.toLowerCase().includes(pattern))) {
      capabilities.push('tool_use', 'json_mode');
    }
    if (apiModel.id.includes('embedding') || apiModel.id.includes('embed')) {
      capabilities.push('embeddings');
    }

    const parsePrice = (priceStr: string | undefined, tokensFactor: number = 1000000): number | undefined => {
      if (typeof priceStr !== 'string') return undefined;
      const price = parseFloat(priceStr);
      return isNaN(price) ? undefined : price * tokensFactor;
    };

    return {
      modelId: apiModel.id,
      providerId: this.providerId,
      displayName: apiModel.name,
      description: apiModel.description,
      capabilities: Array.from(new Set(capabilities)),
      contextWindowSize: apiModel.context_length || (
        openAIId && GPT_6_3_ASTRA_MODELS.includes(openAIId) ? openAiReasoningContextWindow(openAIId) : undefined
      ),
      pricePer1MTokensInput: parsePrice(apiModel.pricing.prompt),
      pricePer1MTokensOutput: parsePrice(apiModel.pricing.completion),
      supportsStreaming: true,
      status: 'active',
    };
  }

  private ensureInitialized(): void {
    if (!this.isInitialized) {
      throw new OpenRouterProviderError(
        'OpenRouterProvider is not initialized. Please call the initialize() method first.',
        'PROVIDER_NOT_INITIALIZED'
      );
    }
  }

  /**
   * Zero-config prompt caching for Anthropic models routed through
   * OpenRouter. OpenRouter forwards Anthropic `cache_control` blocks
   * unchanged, and Anthropic caches ONLY when a request carries them — an
   * `anthropic/*` slug without markers can never hit cache. Direct
   * Anthropic traffic gets markers from AnthropicProvider's auto path;
   * this applies the same default to the OpenRouter leg.
   *
   * Marks two breakpoints, mirroring the direct auto path:
   * - the first system message (stable prefix — later system messages can
   *   be volatile per-turn recall appended by memory hooks), and
   * - the last text block of the final message (moving tail, so multi-turn
   *   history is read back on the next turn). `options.cache.tail === false`
   *   leaves this one out, as the direct path does: a call that re-sends a
   *   stable prefix and never the same tail twice would pay to write a tail
   *   nothing reads back.
   *
   * Stands down entirely when the caller already placed any cache_control
   * marker on messages, tool definitions or the request root (caller
   * placement wins, as on the direct path), or on
   * the `AGENTOS_ANTHROPIC_AUTO_CACHE=0`/`false` kill switch (same syntax
   * as the direct path). `options.cache === false` goes further, mirroring
   * the direct provider's per-call hard-off: caller markers already in the
   * message content are stripped as well (tool-definition markers are
   * stripped by {@link applyAnthropicSlugCacheToPayload}, on the final
   * `tools`). Sub-floor prefixes are safe to
   * mark: Anthropic silently ignores markers below the model's minimum
   * cacheable length. `options.cache.ttl` rides onto the injected markers.
   */
  private applyAnthropicSlugCacheControl(
    modelId: string,
    orMessages: Array<Partial<ChatMessage>>,
    options: ModelCompletionOptions,
    wireTools: unknown,
    rootMarker?: unknown,
  ): void {
    if (!modelId.toLowerCase().startsWith('anthropic/')) return;

    type WirePart = {
      type?: string;
      text?: string;
      cache_control?: { type: 'ephemeral'; ttl?: '1h' };
    } & Record<string, unknown>;

    if (options.cache === false) {
      // Per-call hard-off, mirroring AnthropicProvider's cache:false region
      // strip: caller-provided markers are removed too, so the opt-out
      // holds regardless of how a marker arrived. Copies, never in-place
      // edits — content arrays are shared with caller state.
      for (const message of orMessages) {
        if (!Array.isArray(message.content)) continue;
        const parts = message.content as WirePart[];
        if (!parts.some((p) => p && p.cache_control !== undefined)) continue;
        (message as { content: unknown }).content = parts.map((part) => {
          if (!part || part.cache_control === undefined) return part;
          const { cache_control: _stripped, ...rest } = part;
          return rest;
        });
      }
      return;
    }

    // Same kill-switch syntax as the direct Anthropic auto path.
    const autoCacheEnv = process.env.AGENTOS_ANTHROPIC_AUTO_CACHE;
    if (autoCacheEnv === '0' || autoCacheEnv === 'false') return;

    // Caller placement wins: a marker already present in the messages, in
    // the tool definitions being sent (a customModelParams.tools override
    // included, in place of the call's tools) or on the request root (a
    // customModelParams.cache_control) means the caller owns breakpoint
    // placement — injecting two more could exceed
    // Anthropic's 4-breakpoint cap or order a longer TTL after a shorter
    // one (both reject with 400).
    const holdsMarker = (value: unknown): boolean =>
      Array.isArray(value) &&
      value.some(
        (entry) =>
          entry !== null &&
          typeof entry === 'object' &&
          (entry as Record<string, unknown>).cache_control !== undefined,
      );
    if (rootMarker !== undefined || holdsMarker(wireTools)) return;
    const hasMessageMarker = orMessages.some((message) => holdsMarker(message.content));
    if (hasMessageMarker && !options.strictPrefixCache) return;

    const marker: { type: 'ephemeral'; ttl?: '1h' } =
      options.cache && options.cache.ttl === '1h'
        ? { type: 'ephemeral', ttl: '1h' }
        : { type: 'ephemeral' };

    const markMessage = (msg: Partial<ChatMessage>): boolean => {
      if (typeof msg.content === 'string') {
        if (!msg.content) return false;
        (msg as { content: unknown }).content = [
          { type: 'text', text: msg.content, cache_control: { ...marker } },
        ];
        return true;
      }
      if (Array.isArray(msg.content)) {
        // Copy-on-write: mapToOpenRouterMessages shares content references
        // with the caller's messages, so mutating a part in place would
        // leak the injected marker back into caller state (and a retry or
        // fallback leg would then mistake it for a caller marker).
        const parts = msg.content as WirePart[];
        for (let i = parts.length - 1; i >= 0; i--) {
          const part = parts[i];
          if (part && part.type === 'text' && typeof part.text === 'string' && part.text) {
            const copy = parts.slice();
            copy[i] = { ...part, cache_control: { ...marker } };
            (msg as { content: unknown }).content = copy;
            return true;
          }
        }
      }
      return false;
    };

    // Stable prefix: the FIRST system message. Memory hooks append volatile
    // per-turn recall as LATER system messages; a breakpoint there would sit
    // on bytes that change every turn and cold-miss (write premium, no
    // reads) forever.
    let systemIdx = -1;
    for (let i = 0; i < orMessages.length; i++) {
      if (orMessages[i].role === 'system') {
        systemIdx = i;
        break;
      }
    }
    // A strict prompt already owns the end of history. Add only the
    // leading system marker, and only when the host left room and TTL order.
    if (hasMessageMarker) {
      if (systemIdx !== 0 || holdsMarker(orMessages[systemIdx].content)) return;
      const existing = orMessages.flatMap((message) => Array.isArray(message.content)
        ? (message.content as WirePart[]).flatMap((part) => part?.cache_control ? [part.cache_control] : [])
        : []);
      if (existing.length >= 4 || (!marker.ttl && existing.some((item) => item.ttl === '1h'))) return;
    }
    if (systemIdx >= 0) markMessage(orMessages[systemIdx]);
    if (options.strictPrefixCache) return;

    // Moving tail: the final message, unless it IS the system message we
    // just marked (single-message requests keep one breakpoint), or the
    // call asked for no tail (`cache: { tail: false }`).
    if (options.cache && options.cache.tail === false) return;
    const lastIdx = orMessages.length - 1;
    if (lastIdx >= 0 && lastIdx !== systemIdx) markMessage(orMessages[lastIdx]);
  }

  /**
   * Runs {@link applyAnthropicSlugCacheControl} on the request as it will be
   * sent. A `customModelParams.messages` or `customModelParams.tools`
   * override replaces the arrays built from the call's own messages and
   * options, so markers placed before that spread would never reach the
   * wire. The message objects are copied first, because an override array
   * belongs to the caller. Whether the caller placed a tool marker is read
   * from the final `tools` too, and a request-level `cache_control` from
   * `customModelParams` counts as caller placement. Under `cache: false`, `cache_control` is
   * also removed from the request root and from each tool definition in
   * the final `tools` (copies, never in-place edits), as the direct
   * provider does.
   */
  private applyAnthropicSlugCacheToPayload(
    modelId: string,
    payload: Record<string, unknown>,
    options: ModelCompletionOptions,
  ): void {
    if (!modelId.toLowerCase().startsWith('anthropic/')) return;
    const isRecord = (value: unknown): value is Record<string, unknown> =>
      value !== null && typeof value === 'object';

    if (Array.isArray(payload.messages) && payload.messages.every(isRecord)) {
      const wireMessages = (payload.messages as Array<Record<string, unknown>>).map(
        (message) => ({ ...message }),
      ) as Array<Partial<ChatMessage>>;
      payload.messages = wireMessages;
      this.applyAnthropicSlugCacheControl(
        modelId,
        wireMessages,
        options,
        payload.tools,
        payload.cache_control,
      );
    }

    // A request-level marker (passed through customModelParams) would let
    // the API place a breakpoint on the last cacheable block.
    if (options.cache === false) delete payload.cache_control;

    if (options.cache === false && Array.isArray(payload.tools)) {
      payload.tools = (payload.tools as unknown[]).map((tool) => {
        if (!isRecord(tool) || tool.cache_control === undefined) return tool;
        const { cache_control: _stripped, ...rest } = tool;
        return rest;
      });
    }
  }

  private mapToOpenRouterMessages(messages: ChatMessage[]): Array<Partial<ChatMessage>> {
    return messages.map(msg => {
      const mappedMsg: Partial<ChatMessage> = { role: msg.role, content: msg.content };
      if (msg.name) mappedMsg.name = msg.name;
      // Only the standard tool-call fields go on the wire. A tool call can
      // carry provider-specific extras, such as Gemini's thoughtSignature,
      // that the upstream Chat Completions schema does not define.
      if (msg.tool_calls) {
        mappedMsg.tool_calls = msg.tool_calls.map(({ id, type, function: fn }) => ({ id, type, function: fn }));
      }
      if (msg.tool_call_id) mappedMsg.tool_call_id = msg.tool_call_id;
      return mappedMsg;
    });
  }

  public async generateCompletion(
    modelId: string,
    messages: ChatMessage[],
    options: ModelCompletionOptions
  ): Promise<ModelCompletionResponse> {
    this.ensureInitialized();
    const openRouterMessages = this.mapToOpenRouterMessages(messages);

    const payload: Record<string, unknown> = {
      model: modelId,
      messages: openRouterMessages,
      stream: false,
      ...(options.temperature !== undefined && { temperature: options.temperature }),
      ...(options.topP !== undefined && { top_p: options.topP }),
      // OpenRouter reserves credits up to max_tokens at request time. When the
      // caller doesn't specify a limit, OR falls back to the model's full output
      // capacity (e.g. 64000 for claude-haiku-4-5), which causes 402 credit-required
      // errors on accounts without enough buffer. Default to 4096 — the same value
      // AnthropicProvider uses — so short prompts succeed without explicit tuning.
      // Then clamp to the model's output ceiling so a request sized for a
      // flagship model is not rejected when routed to a lower-ceiling OpenAI
      // model (e.g. openai/gpt-4o caps at 16384, not 32000).
      max_tokens: clampMaxOutputTokens(modelId, options.maxTokens) ?? openAIReasoningRoom(modelId, 4096).maxTokens,
      ...(options.presencePenalty !== undefined && { presence_penalty: options.presencePenalty }),
      ...(options.frequencyPenalty !== undefined && { frequency_penalty: options.frequencyPenalty }),
      ...(options.stopSequences !== undefined && { stop: options.stopSequences }),
      ...(options.userId !== undefined && { user: options.userId }),
      // Provider sticky routing: pins the conversation to one upstream host
      // so its prompt cache (host-scoped) actually gets re-read; without it
      // load balancing cold-misses upstream caches turn over turn.
      ...(options.sessionId !== undefined && { session_id: options.sessionId }),
      ...(options.tools !== undefined && { tools: options.tools }),
      ...(options.toolChoice !== undefined && { tool_choice: options.toolChoice }),
      ...(options.responseFormat?.type === 'json_object' && { response_format: { type: 'json_object' } }),
      ...(options.responseFormat?.type === 'json_schema' && { response_format: options.responseFormat }),
      // OpenRouter unified usage accounting: reports `cost` and
      // `prompt_tokens_details.cached_tokens` on the response (trailing
      // usage chunk on streams). Placed before the customModelParams spread
      // so callers can override it.
      usage: { include: true },
      // Reasoning depth for OpenAI reasoning slugs and reasoning-disable for
      // hybrid slugs (see openRouterReasoningEffort / openRouterSupportsReasoningDisable).
      // Before the customModelParams spread so a caller's own `reasoning` object replaces it.
      ...reasoningField(modelId, options.effort, options.thinking, options.customModelParams),
      // Gemini's request fields never apply here (a Gemini call that fell
      // over to OpenRouter still carries them); routing controls stay.
      ...(stripGeminiOnlyParams(options.customModelParams) || {}),
    };
    omitUnsupportedOpenAIControls(payload);
    this.applyDefaultProviderPrefs(payload);
    this.applySchemaRoutingPrefs(payload, options);
    this.applyRememberedSchemaRefusal(payload);
    this.applyAnthropicSlugCacheToPayload(modelId, payload, options);

    // The call's count bounds the schema request and its json_object retry together.
    const attempts = resolveAttemptCount(options.maxAttempts, OpenRouterProvider.MAX_REQUEST_ATTEMPTS);
    const tally: AttemptTally = { sent: 0 };
    let apiResponseData: OpenRouterChatCompletionAPIResponse;
    try {
      apiResponseData = await this.makeApiRequest<OpenRouterChatCompletionAPIResponse>(
        '/chat/completions',
        'POST',
        // CR8: honor a per-call requestTimeout override over the provider default.
        options.requestTimeout ?? this.config.requestTimeout,
        payload,
        false,
        options.abortSignal,
        options.maxAttempts,
        tally,
        options.operationId,
      );
    } catch (error: unknown) {
      const remaining = attempts - tally.sent;
      const degraded = this.degradeSchemaPayloadOnRefusal(payload, error, remaining > 0);
      if (!degraded) throw error;
      apiResponseData = await this.makeApiRequest<OpenRouterChatCompletionAPIResponse>(
        '/chat/completions',
        'POST',
        options.requestTimeout ?? this.config.requestTimeout,
        payload,
        false,
        options.abortSignal,
        remaining,
        undefined,
        options.operationId,
      );
    }
    this.throwOnInBodyError(apiResponseData, modelId);
    return this.mapApiToCompletionResponse(apiResponseData, modelId);
  }

  /**
   * Seed env-default provider-routing preferences (see
   * {@link defaultOpenRouterProviderPrefs}) under any caller-supplied
   * `provider` object — caller keys win field-by-field. Runs before
   * {@link applySchemaRoutingPrefs} so `require_parameters` merges on top.
   */
  private applyDefaultProviderPrefs(payload: Record<string, unknown>): void {
    const defaults = defaultOpenRouterProviderPrefs();
    if (!defaults) return;
    const existing =
      payload.provider && typeof payload.provider === 'object'
        ? (payload.provider as Record<string, unknown>)
        : {};
    payload.provider = { ...defaults, ...existing };
  }

  /**
   * When the request carries a schema-enforced `response_format`
   * (`json_schema`), restrict OpenRouter's routing to upstream hosts that
   * actually support the requested parameters — otherwise a host that
   * ignores `response_format` serves the call, returns prose, and the
   * caller's Zod validation fails with nothing to retry on. Merges over any
   * caller-supplied `provider` prefs (e.g. `provider.sort` latency routing
   * via customModelParams) instead of clobbering them.
   */
  private applySchemaRoutingPrefs(
    payload: Record<string, unknown>,
    options: ModelCompletionOptions,
  ): void {
    if (options.responseFormat?.type !== 'json_schema') return;
    const existing =
      payload.provider && typeof payload.provider === 'object'
        ? (payload.provider as Record<string, unknown>)
        : {};
    payload.provider = { ...existing, require_parameters: true };
  }

  /**
   * One-shot degrade for schema-enforced calls, on either of two refusals of
   * the strict `json_schema`:
   *
   * - OpenRouter reports that no endpoint can serve the request (404 "No
   *   endpoints found …", typically because no host for the model supports
   *   `response_format` with `require_parameters` routing).
   * - A Claude model's endpoint, which forwards the strict schema to
   *   Anthropic's JSON output format, refuses it as too large for its
   *   grammar (400 "The compiled grammar is too large …", in the message or
   *   in the upstream body OpenRouter wraps as `metadata.raw`). That refusal
   *   is remembered for the process by the model and the schema
   *   (schema-format-refusals), so later requests go in JSON-object mode at
   *   once ({@link applyRememberedSchemaRefusal}), and it writes one
   *   `llm.schema_format_refused` line in place of `llm.format_fallback`.
   *
   * The payload is swapped down to loose `json_object` mode and the routing
   * restriction dropped so the call still completes
   * ({@link sendSchemaInJsonObjectMode}). Caller-side Zod validation remains
   * the correctness backstop, exactly as before schema enforcement existed.
   *
   * @param resend Whether the call has an attempt left for the re-send. A
   *   grammar refusal is remembered and logged either way.
   * @returns true when the payload was degraded and the caller should
   *          retry once; false when the error is unrelated or no attempt is
   *          left.
   */
  private degradeSchemaPayloadOnRefusal(
    payload: Record<string, unknown>,
    error: unknown,
    resend: boolean,
  ): boolean {
    const rf = payload.response_format as { type?: string; json_schema?: { name?: unknown; schema?: unknown } } | undefined;
    if (rf?.type !== 'json_schema') return false;
    if (!(error instanceof OpenRouterProviderError)) return false;
    const noEndpoints =
      error.httpStatus === 404 && /no endpoints/i.test(error.message);
    const upstream = (error.details as { responseData?: unknown } | undefined)?.responseData;
    const grammarTooLarge = isSchemaGrammarTooLarge(
      error.httpStatus,
      error.message,
      typeof upstream === 'string' ? upstream : JSON.stringify(upstream ?? ''),
    );
    if (!noEndpoints && !grammarTooLarge) return false;

    if (grammarTooLarge) {
      const model = typeof payload.model === 'string' ? payload.model : '';
      if (model) rememberSchemaFormatRefusal('openrouter', model, rf.json_schema?.schema);
      log.warn('llm.schema_format_refused', {
        provider: 'openrouter',
        model: safePath(model),
        schema: safeWord(rf.json_schema?.name),
        reason: 'grammar_too_large',
      });
    }
    if (!resend) return false;
    if (!grammarTooLarge) log.warn('llm.format_fallback', { provider: 'openrouter', reason: 'json_schema' });
    this.sendSchemaInJsonObjectMode(payload);
    return true;
  }

  /**
   * Sends a request whose strict `json_schema` a Claude model refused earlier
   * in the process as too large for Anthropic's grammar in JSON-object mode
   * from the start ({@link degradeSchemaPayloadOnRefusal}).
   *
   * @returns true when the payload was moved to JSON-object mode.
   */
  private applyRememberedSchemaRefusal(payload: Record<string, unknown>): boolean {
    const rf = payload.response_format as { type?: string; json_schema?: { schema?: unknown } } | undefined;
    if (rf?.type !== 'json_schema' || typeof payload.model !== 'string') return false;
    if (!schemaFormatRefused('openrouter', payload.model, rf.json_schema?.schema)) return false;
    this.sendSchemaInJsonObjectMode(payload);
    return true;
  }

  /**
   * Moves a strict `json_schema` payload to loose `json_object` mode. The
   * schema leaves the payload, so the request states it in its system prompt,
   * in generateObject's words (`buildSchemaInstructionText` over the
   * payload's schema and name), after the leading system messages; a request
   * whose system prompt states a schema already (generateObject's, a
   * structured reply's) gets no second copy. The `require_parameters`
   * routing restriction goes with the schema.
   */
  private sendSchemaInJsonObjectMode(payload: Record<string, unknown>): void {
    const rf = payload.response_format as { type?: string; json_schema?: { name?: unknown; schema?: unknown } } | undefined;
    payload.response_format = { type: 'json_object' };
    const schema = rf?.json_schema?.schema;
    const messages = payload.messages as Array<Partial<ChatMessage>> | undefined;
    if (schema && typeof schema === 'object' && Array.isArray(messages)) {
      const statesSchema = messages.some(
        (message) => message.role === 'system' && textOfContent(message.content).includes(SCHEMA_INSTRUCTION_LEAD),
      );
      if (!statesSchema) {
        const name = typeof rf?.json_schema?.name === 'string' ? rf.json_schema.name : undefined;
        let at = 0;
        while (at < messages.length && messages[at].role === 'system') at += 1;
        payload.messages = [
          ...messages.slice(0, at),
          { role: 'system', content: buildSchemaInstructionText(schema as Record<string, unknown>, name) },
          ...messages.slice(at),
        ];
      }
    }
    const provider = payload.provider as Record<string, unknown> | undefined;
    if (provider && typeof provider === 'object') {
      delete provider.require_parameters;
      if (Object.keys(provider).length === 0) delete payload.provider;
    }
  }

  public async *generateCompletionStream(
    modelId: string,
    messages: ChatMessage[],
    options: ModelCompletionOptions
  ): AsyncGenerator<ModelCompletionResponse, void, undefined> {
    this.ensureInitialized();
    const openRouterMessages = this.mapToOpenRouterMessages(messages);

    const payload: Record<string, unknown> = {
      model: modelId,
      messages: openRouterMessages,
      stream: true,
      // OpenRouter follows the OpenAI streaming convention: usage is omitted
      // unless stream_options.include_usage is set, in which case a trailing
      // usage-only chunk arrives before [DONE]. Without this flag,
      // streamText({...}).usage resolves to all zeros even on success.
      stream_options: { include_usage: true },
      ...(options.temperature !== undefined && { temperature: options.temperature }),
      ...(options.topP !== undefined && { top_p: options.topP }),
      // OpenRouter reserves credits up to max_tokens at request time. When the
      // caller doesn't specify a limit, OR falls back to the model's full output
      // capacity (e.g. 64000 for claude-haiku-4-5), which causes 402 credit-required
      // errors on accounts without enough buffer. Default to 4096 — the same value
      // AnthropicProvider uses — so short prompts succeed without explicit tuning.
      // Then clamp to the model's output ceiling so a request sized for a
      // flagship model is not rejected when routed to a lower-ceiling OpenAI
      // model (e.g. openai/gpt-4o caps at 16384, not 32000).
      max_tokens: clampMaxOutputTokens(modelId, options.maxTokens) ?? openAIReasoningRoom(modelId, 4096).maxTokens,
      ...(options.presencePenalty !== undefined && { presence_penalty: options.presencePenalty }),
      ...(options.frequencyPenalty !== undefined && { frequency_penalty: options.frequencyPenalty }),
      ...(options.stopSequences !== undefined && { stop: options.stopSequences }),
      ...(options.userId !== undefined && { user: options.userId }),
      // Provider sticky routing: pins the conversation to one upstream host
      // so its prompt cache (host-scoped) actually gets re-read; without it
      // load balancing cold-misses upstream caches turn over turn.
      ...(options.sessionId !== undefined && { session_id: options.sessionId }),
      ...(options.tools !== undefined && { tools: options.tools }),
      ...(options.toolChoice !== undefined && { tool_choice: options.toolChoice }),
      ...(options.responseFormat?.type === 'json_object' && { response_format: { type: 'json_object' } }),
      ...(options.responseFormat?.type === 'json_schema' && { response_format: options.responseFormat }),
      // OpenRouter unified usage accounting: reports `cost` and
      // `prompt_tokens_details.cached_tokens` on the response (trailing
      // usage chunk on streams). Placed before the customModelParams spread
      // so callers can override it.
      usage: { include: true },
      // Reasoning depth for OpenAI reasoning slugs and reasoning-disable for
      // hybrid slugs (see openRouterReasoningEffort / openRouterSupportsReasoningDisable).
      // Before the customModelParams spread so a caller's own `reasoning` object replaces it.
      ...reasoningField(modelId, options.effort, options.thinking, options.customModelParams),
      // Gemini's request fields never apply here (a Gemini call that fell
      // over to OpenRouter still carries them); routing controls stay.
      ...(stripGeminiOnlyParams(options.customModelParams) || {}),
    };
    omitUnsupportedOpenAIControls(payload);
    this.applyDefaultProviderPrefs(payload);
    this.applySchemaRoutingPrefs(payload, options);
    // A schema a Claude model refused earlier in the process goes in JSON-object mode at once; the chunks say so.
    const rememberedRefusal = this.applyRememberedSchemaRefusal(payload);
    this.applyAnthropicSlugCacheToPayload(modelId, payload, options);

    const abortSignal = options.abortSignal;
    // `usage` is what a refused turn billed before the abort; a consumer
    // metering final chunks would otherwise lose it.
    const abortChunk = (message: string, usage?: ModelUsage): ModelCompletionResponse => ({
      id: `openrouter-abort-${Date.now()}`,
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      modelId,
      choices: [],
      error: { message, type: 'abort' },
      isFinal: true,
      ...(usage ? { usage } : {}),
    });
    if (abortSignal?.aborted) {
      // The caller aborted before the call: no request is sent.
      yield abortChunk('Stream aborted prior to first chunk');
      return;
    }

    let stream: NodeJS.ReadableStream;
    // True once the request goes again without its schema payload (the
    // json_object retry below); the answer's chunks then say so.
    let schemaLeftPayload = rememberedRefusal;
    try {
      // The call's count bounds the schema request and its json_object retry together.
      const attempts = resolveAttemptCount(options.maxAttempts, OpenRouterProvider.MAX_REQUEST_ATTEMPTS);
      const tally: AttemptTally = { sent: 0 };
      try {
        stream = await this.makeApiRequest<NodeJS.ReadableStream>(
          '/chat/completions',
          'POST',
          // CR8: honor a per-call requestTimeout override over the stream default.
          options.requestTimeout ?? this.config.streamRequestTimeout,
          payload,
          true,
          abortSignal,
          options.maxAttempts,
          tally,
          options.operationId,
        );
      } catch (error: unknown) {
        const remaining = attempts - tally.sent;
        const degraded = !abortSignal?.aborted && this.degradeSchemaPayloadOnRefusal(payload, error, remaining > 0);
        if (!degraded) throw error;
        schemaLeftPayload = true;
        stream = await this.makeApiRequest<NodeJS.ReadableStream>(
          '/chat/completions',
          'POST',
          options.requestTimeout ?? this.config.streamRequestTimeout,
          payload,
          true,
          abortSignal,
          remaining,
          undefined,
          options.operationId,
        );
      }
    } catch (error: unknown) {
      // An abort while the draw waits on the pool's probes (or between attempts) ends the stream with the abort
      // chunk, as an abort before the first chunk does; nothing was sent after it.
      if (abortSignal?.aborted) {
        yield abortChunk('Stream aborted prior to first chunk');
        return;
      }
      throw error;
    }

    const accumulatedToolCalls: Map<number, { id?: string; type?: 'function'; function?: { name?: string; arguments?: string; } }> = new Map();

    if (abortSignal?.aborted) {
      // The response is already open, and parseSseStream, which closes it,
      // never runs on this path.
      (stream as NodeJS.ReadableStream & { destroy?: () => void }).destroy?.();
      yield abortChunk('Stream aborted prior to first chunk');
      return;
    }
    const abortHandler = () => { /* passive; loop logic handles emission */ };
    abortSignal?.addEventListener('abort', abortHandler, { once: true });

    // Text yielded so far (for the decline's partialText); the
    // decline held back when a content_filter finish arrives, while the
    // trailing usage chunk is read; a read error seen during that wait.
    // Only the first DECLINE_PARTIAL_TEXT_CHARS of the text reach a decline,
    // so no more is kept. The margin keeps a configured secret that crosses
    // that mark whole, so the redaction that runs before the cut masks it.
    const yieldedTextCap =
      DECLINE_PARTIAL_TEXT_CHARS + Math.max(0, ...this.configuredSecrets().map((secret) => secret.length));
    let yieldedText = '';
    let held: { decline: OpenRouterDecline; refusal: string | null; usage?: ModelUsage } | null = null;
    let readError: unknown;
    // Whether the stream said it was done, whether a chunk gave the finish reason, and whether one held a choice.
    let done = false;
    let finished = false;
    let answering = false;
    // An error on a choice (not the documented event, which ends the
    // stream) is held while the usage-only line that may follow is read,
    // so the failed attempt's tokens are not lost. Initialised through the
    // assertion: tsc otherwise narrows the variable to its initial null at
    // the loop's first read and does not carry the later assignment back.
    let pendingError = null as ModelCompletionResponse | null;
    // Both waits are bounded: a timer ends the read when the stream stays
    // open past STREAM_ERROR_BODY_TIMEOUT_MS, so an upstream that never
    // closes after a content_filter finish or an error holds neither the
    // walk nor a caller's abort longer.
    let pendingWaitTimer: ReturnType<typeof setTimeout> | undefined;
    let pendingWaitEnded = false;
    const endPendingWait = () => {
      pendingWaitEnded = true;
      (stream as NodeJS.ReadableStream & { destroy?: () => void }).destroy?.();
    };
    const isDecline = (e: unknown): boolean =>
      e instanceof OpenRouterProviderError && (e.code === 'content_filter' || e.code === 'content_policy_violation');

    // Set when the body's read ended because the caller aborted: the request carries the signal, so axios errors
    // the body at the abort, and a body that stalled ends there with the abort chunk instead of a read error.
    let readCutByAbort = false as boolean;
    const quietClose = (): boolean => {
      if (pendingWaitEnded) return true;
      if (abortSignal?.aborted) {
        readCutByAbort = true;
        return true;
      }
      return false;
    };

    try {
      try {
        for await (const rawChunk of this.parseSseStream(stream, quietClose)) {
          if (abortSignal?.aborted) {
            // The line that shows the abort is usually the trailing usage line:
            // the one a held decline or a held error was waiting for, or the one
            // that follows a normal finish. Read what it reports before leaving,
            // so the request's bill rides the abort chunk.
            const lineUsage = this.usageOfSseLine(rawChunk);
            if (held) held.usage = lineUsage ?? held.usage;
            const pendingAtAbort: ModelCompletionResponse | null = pendingError;
            if (pendingAtAbort) pendingError = { ...pendingAtAbort, usage: lineUsage ?? pendingAtAbort.usage };
            yield abortChunk('Stream aborted by caller', held?.usage ?? (pendingError as ModelCompletionResponse | null)?.usage ?? lineUsage);
            return;
          }
          if (!rawChunk.startsWith('data: ')) continue;
          const jsonData = rawChunk.substring('data: '.length);
          if (jsonData.trim() === '[DONE]') {
            done = true;
            break;
          }

          // The parse has its own catch, so a decline thrown while HANDLING
          // a chunk is never swallowed as a parse failure. A line that is not
          // JSON, or is JSON but not an object, is skipped as before.
          let apiChunk: OpenRouterChatCompletionAPIResponse;
          try {
            apiChunk = JSON.parse(jsonData) as OpenRouterChatCompletionAPIResponse;
          } catch {
            log.warn('llm.stream_invalid', { provider: 'openrouter', bytes: new TextEncoder().encode(jsonData).byteLength, reason: 'json' });
            continue;
          }
          if (!apiChunk || typeof apiChunk !== 'object') {
            log.warn('llm.stream_invalid', { provider: 'openrouter', bytes: new TextEncoder().encode(jsonData).byteLength, reason: 'shape' });
            continue;
          }

          const heldError: ModelCompletionResponse | null = pendingError;
          if (heldError) {
            // After a choice-level error only the usage-only line is wanted;
            // the chunk is yielded when the stream ends. The documented error
            // event ends the stream, so the read ends with it: the first
            // error stands, the event's usage is kept.
            if (apiChunk.usage) pendingError = { ...heldError, usage: mapOpenRouterUsage(apiChunk.usage) };
            if (apiChunk.error && typeof apiChunk.error === 'object') break;
            continue;
          }

          // OpenRouter reports upstream failures MID-STREAM as an SSE data
          // event carrying an `error` object, on the event or on the choice
          // it ends. A content decline throws typed (the walkers move on
          // before any output; after output the stream ends with an error
          // part). Any other error still surfaces as an upstream_error chunk
          // and ends the stream.
          const streamError = streamChunkError(apiChunk);
          // An answer that had finished keeps its ending, and the usage the event reports is still read.
          if (streamError && finished) {
            const billed = mapOpenRouterUsage(apiChunk.usage);
            if (billed) {
              yield {
                id: apiChunk.id ?? `openrouter-usage-${Date.now()}`,
                object: 'chat.completion.chunk',
                created: apiChunk.created ?? Math.floor(Date.now() / 1000),
                ...responseModel(apiChunk.model, modelId),
                choices: [],
                isFinal: true,
                usage: billed,
              };
            }
            break;
          }
          if (streamError) {
            // The stream is an HTTP 200, so the in-body 403 row applies here too.
            const decline = classifyOpenRouterDecline(streamError, { inBody: true });
            if (decline) {
              throw this.declineError(modelId, decline, {
                httpStatus: typeof streamError.code === 'number' ? streamError.code : undefined,
                error: streamError,
                partialText: yieldedText,
                // The event's own usage when it reports one, else what the
                // held finish or the usage chunk reported.
                usage: mapOpenRouterUsage(apiChunk.usage) ?? held?.usage,
              });
            }
            const errMessage = streamError.message || 'OpenRouter mid-stream error';
            const errCode = streamError.code;
            // The typed code: metadata.error_type, else the envelope's own
            // `type`, in the order the HTTP error path reads them.
            const envelopeType = (streamError as { type?: unknown }).type;
            const errType =
              typeof streamError.metadata?.error_type === 'string'
                ? streamError.metadata.error_type
                : typeof envelopeType === 'string'
                  ? envelopeType
                  : undefined;
            // A 401 or 403 inside a 200 stream describes an upstream attempt,
            // not this key: without the `[NNN]` prefix the health registry
            // counts a transient failure, not its auth policy (as inBodyError
            // does for a 200 body).
            const decorated =
              errCode === 401 || errCode === 403
                ? `OpenRouter in-body error ${errCode}: ${errMessage}`
                : errCode !== undefined
                  ? `[${errCode}] ${errMessage}`
                  : errMessage;
            // A context-window rejection, or a string code such as
            // `server_error`, rides the chunk's `code` for the walkers.
            const chunkCode =
              isContextWindowRejection(errType, typeof errCode === 'number' ? errCode : undefined, errMessage)
                ? CONTEXT_WINDOW_EXCEEDED_CODE
                : namedErrorCode(errCode);
            // The documented event ends the stream. An error on the choice is
            // not documented to, so the usage-only line that may follow it is
            // still read.
            const fromChoice = !(apiChunk.error && typeof apiChunk.error === 'object');
            if (held) {
              // The answer already ended on a content_filter finish. A later
              // upstream failure is the end of the read: it neither replaces
              // the held decline nor loses the usage read so far.
              if (apiChunk.usage) held.usage = mapOpenRouterUsage(apiChunk.usage);
              readError = new Error(decorated);
              if (fromChoice) continue;
              break;
            }
            // What the failed attempt billed, when the chunk reports it.
            const errUsage = mapOpenRouterUsage(apiChunk.usage);
            const errorChunk: ModelCompletionResponse = {
              id: apiChunk.id ?? `openrouter-error-${Date.now()}`,
              object: 'chat.completion.chunk',
              created: apiChunk.created ?? Math.floor(Date.now() / 1000),
              ...responseModel(apiChunk.model, modelId),
              choices: [],
              isFinal: true,
              ...(errUsage ? { usage: errUsage } : {}),
              error: {
                message: decorated,
                type: 'upstream_error',
                ...(chunkCode !== undefined ? { code: chunkCode } : {}),
              },
            };
            if (fromChoice) {
              pendingError = errorChunk;
              pendingWaitTimer = setTimeout(endPendingWait, STREAM_ERROR_BODY_TIMEOUT_MS);
              continue;
            }
            yield errorChunk;
            return;
          }

          if (held) {
            // After a content_filter finish only the trailing usage-only
            // chunk is wanted; nothing more is yielded.
            if (apiChunk.usage) held.usage = mapOpenRouterUsage(apiChunk.usage);
            continue;
          }
          const choice = apiChunk.choices?.[0];
          if (choice && choice.finish_reason === 'content_filter') {
            held = {
              decline: { code: 'content_filter', nativeType: 'content_filter_finish' },
              refusal: choice.delta?.refusal ?? choice.message?.refusal ?? null,
              usage: mapOpenRouterUsage(apiChunk.usage),
            };
            pendingWaitTimer = setTimeout(endPendingWait, STREAM_ERROR_BODY_TIMEOUT_MS);
            continue;
          }

          // A chunk of an unexpected shape (no choices array, a malformed
          // tool call) is logged and skipped, as it was when the parse and
          // the mapping shared one catch.
          let mapped: ModelCompletionResponse | undefined;
          try {
            // An event that names no choices at all, and no usage, is no chunk of a completion.
            if (Array.isArray(apiChunk.choices) || apiChunk.usage) mapped = this.mapApiToStreamChunkResponse(apiChunk, modelId, accumulatedToolCalls);
          } catch {
            mapped = undefined;
          }
          if (!mapped) {
            log.warn('llm.stream_invalid', { provider: 'openrouter', bytes: new TextEncoder().encode(jsonData).byteLength, reason: 'mapping' });
            continue;
          }
          // An event with an empty list of choices and no usage (Azure's verdict on the prompt) holds nothing of the answer.
          if (!mapped.isFinal && mapped.choices.length === 0) continue;
          if (mapped.responseTextDelta && yieldedText.length < yieldedTextCap) {
            yieldedText = (yieldedText + mapped.responseTextDelta).slice(0, yieldedTextCap);
          }
          if (mapped.choices.length > 0) answering = true;
          if (mapped.choices[0]?.finishReason) finished = true;
          // The finish chunk goes out at once, with the usage its line reports, so a caller that stops the call
          // before the usage-only line still meters what the finish billed; an abort after it ends the stream with
          // the abort chunk, which carries the usage line when that line is what shows the abort.
          yield schemaLeftPayload ? { ...mapped, schemaInPayload: false } : mapped;
          // Don't break on finish_reason: with stream_options.include_usage,
          // OpenRouter (like OpenAI) emits a trailing usage-only chunk AFTER
          // the finish_reason chunk and BEFORE [DONE]. The [DONE] marker
          // check above is the right termination signal.
        }
      } catch (error: unknown) {
        if (isDecline(error)) throw error;
        // A read error after a content_filter finish does not lose the
        // decline: it is thrown below with the usage held so far.
        if (held) readError = error;
        // A read error during the wait for a held error's usage line does
        // not replace the failure already read. Any other read error ends the
        // stream below, as a body that ends before the answer does.
        else if (!pendingError) {
          if (!(error instanceof OpenRouterProviderError) || error.code !== 'STREAM_PARSING_ERROR') throw error;
          readError = error;
        }
      }
      const heldErrorChunk: ModelCompletionResponse | null = pendingError;
      if (heldErrorChunk) {
        // An abort during the wait wins, as it does over a held decline.
        if (abortSignal?.aborted) {
          yield abortChunk('Stream aborted by caller', heldErrorChunk.usage);
          return;
        }
        yield heldErrorChunk;
        return;
      }
      if (held) {
        // An abort during the wait wins over the decline. The loop only
        // checks the signal when a line arrives, so a read that ended
        // without one is checked here.
        if (abortSignal?.aborted) {
          yield abortChunk('Stream aborted by caller', held.usage);
          return;
        }
        throw this.declineError(modelId, held.decline, {
          httpStatus: 200,
          refusal: held.refusal,
          partialText: yieldedText,
          usage: held.usage,
          readError,
        });
      }
      if (readCutByAbort || (abortSignal?.aborted && !finished)) {
        yield abortChunk('Stream aborted by caller');
        return;
      }
      if (!finished) {
        // No finish reason came. At [DONE] the answer is whole and this is the
        // final chunk it lacks; without it the body was cut. A usage report
        // ends no answer: it can come while one is written.
        yield {
          id: `openrouter-final-${Date.now()}`,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          ...responseModel(undefined, modelId),
          choices: done && answering ? [doneChoice(accumulatedToolCalls.values())] : [],
          ...(done ? {} : { error: cutStreamError('OpenRouter', readError instanceof Error ? readError.message : undefined) }),
          // As on every chunk of a stream whose request left the schema out of its payload.
          ...(schemaLeftPayload ? { schemaInPayload: false as const } : {}),
          isFinal: true,
        };
      }
    } finally {
      if (pendingWaitTimer !== undefined) clearTimeout(pendingWaitTimer);
      abortSignal?.removeEventListener('abort', abortHandler);
    }
  }

  public async generateEmbeddings(
    modelId: string,
    texts: string[],
    options?: ProviderEmbeddingOptions
  ): Promise<ProviderEmbeddingResponse> {
    this.ensureInitialized();
    if (!texts || texts.length === 0) {
      throw new OpenRouterProviderError('Input texts array cannot be empty for generating embeddings.', 'EMBEDDING_NO_INPUT');
    }

    // The lookup carries the call's signal: an aborted call sends nothing, and an abort ends a refresh in flight.
    const modelInfo = await this.modelInfoForCall(modelId, options?.abortSignal);
    if (modelInfo && !modelInfo.capabilities.includes('embeddings')) {
      log.warn('llm.option_ignored', { provider: 'openrouter', reason: 'embedding_capability' });
    }

    const payload: Record<string, unknown> = {
      model: modelId,
      input: texts,
      ...(options?.encodingFormat && { encoding_format: options.encodingFormat }),
      ...(options?.dimensions && { dimensions: options.dimensions }),
      ...(stripGeminiOnlyParams(options?.customModelParams) || {}),
    };
    if (options?.inputType && payload.customModelParams && typeof payload.customModelParams === 'object') {
      (payload.customModelParams as Record<string, unknown>).input_type = options.inputType;
    } else if (options?.inputType) {
      payload.customModelParams = { input_type: options.inputType };
    }

    // The call's signal ends the request in flight (REQUEST_ABORTED).
    const apiResponseData = await this.makeApiRequest<OpenRouterEmbeddingAPIResponse>(
      '/embeddings',
      'POST',
      this.config.requestTimeout,
      payload,
      false,
      options?.abortSignal,
      undefined,
      undefined,
      // The call's own operation id, when it names one, in place of the id this request makes.
      options?.operationId,
    );

    return {
      object: 'list',
      data: apiResponseData.data.map(d => ({
        object: 'embedding',
        embedding: d.embedding,
        index: d.index,
      })),
      model: apiResponseData.model,
      usage: {
        prompt_tokens: apiResponseData.usage.prompt_tokens,
        total_tokens: apiResponseData.usage.total_tokens,
      },
    };
  }

  public async listAvailableModels(filter?: { capability?: string }): Promise<ModelInfo[]> {
    this.ensureInitialized();
    if (this.availableModelsCache.size === 0) {
      try {
        await this.refreshAvailableModels();
      } catch (refreshError) {
        log.warn('llm.models_failed', { provider: 'openrouter', ...listedErrorFields(refreshError) });
      }
    }
    const models = Array.from(this.availableModelsCache.values());
    if (filter?.capability) {
      return models.filter(m => m.capabilities.includes(filter.capability!));
    }
    return models;
  }

  public async getModelInfo(modelId: string): Promise<ModelInfo | undefined> {
    return this.modelInfoForCall(modelId);
  }

  /**
   * The model lookup behind {@link getModelInfo}: a model missing from the cache refreshes the `/models` list first,
   * and a refresh that fails is logged and the lookup answers from the cache. A call that carries the caller's
   * signal passes it here: a call whose signal has aborted throws
   * `REQUEST_ABORTED` before any request, and the `/models` refresh a model missing from the cache starts carries
   * the signal, so an abort ends it at once with `REQUEST_ABORTED` instead of waiting for its timeout or retries.
   * Any other refresh failure is logged and the lookup answers from the cache, as {@link getModelInfo} does.
   */
  private async modelInfoForCall(modelId: string, signal?: AbortSignal): Promise<ModelInfo | undefined> {
    this.ensureInitialized();
    const aborted = () => new OpenRouterProviderError('Request aborted by caller.', 'REQUEST_ABORTED');
    if (signal?.aborted) throw aborted();
    if (!this.availableModelsCache.has(modelId)) {
      try {
        log.debug('llm.models_refresh', { provider: 'openrouter' });
        await this.refreshAvailableModels(signal);
      } catch (error) {
        if (signal?.aborted) throw aborted();
        log.warn('llm.models_failed', { provider: 'openrouter', ...listedErrorFields(error) });
      }
    }
    return this.availableModelsCache.get(modelId);
  }

  public async checkHealth(): Promise<{ isHealthy: boolean; details?: unknown }> {
    if (!this.client) {
      return { isHealthy: false, details: { message: "OpenRouterProvider not initialized (HTTP client missing)."}};
    }
    // The key a request would send, drawn as a request draws it. With every key of the pool out there is no
    // credential to send: the provider is unhealthy, and an empty bearer would only earn a 401.
    const apiKey = this.keyPool?.hasKeys ? await this.keyPool.nextAfterProbes() : this.config.apiKey;
    if (apiKey === '') {
      return { isHealthy: false, details: { message: 'Every OpenRouter API key is out of rotation', error: this.allKeysFailedError() } };
    }
    try {
      // Auth rides per-request since the key moved off the axios instance
      // (per-attempt pool rotation) — /models is public today, but keep the
      // health probe representative of real authenticated traffic.
      await this.client.get('/models', {
        timeout: Math.min(this.config.requestTimeout || 10000, 10000),
        headers: {
          Authorization: `Bearer ${apiKey}`,
          ...operationIdHeaders(this.config.operationIdHeader),
        },
      });
      return { isHealthy: true, details: { message: "Successfully connected to OpenRouter /models endpoint." } };
    } catch (error: unknown) {
      const err = error as AxiosError;
      return {
        isHealthy: false,
        details: {
          message: this.redactSecrets(`OpenRouter health check failed: ${err.message}`),
          status: err.response?.status,
          responseData: this.redactResponseData(err.response?.data),
        },
      };
    }
  }

  public async shutdown(): Promise<void> {
    // Stops the recheck timer, waits for the probes in flight (each under the probe timeout), then writes the keys' standing.
    await this.keyPool?.close();
    this.isInitialized = false;
    this.availableModelsCache.clear();
    log.info('llm.provider_stopped', { provider: 'openrouter' });
  }

  private mapApiToCompletionResponse(
    apiResponse: OpenRouterChatCompletionAPIResponse,
    requestedModelId: string
  ): ModelCompletionResponse {
    const choice = apiResponse.choices?.[0];
    if (!choice) {
      // An unusable answer from upstream: another provider can serve the call.
      throw new OpenRouterProviderError("Received empty choices array from OpenRouter.", "API_RESPONSE_MALFORMED", 502, undefined, { responseId: apiResponse.id });
    }

    const usage: ModelUsage | undefined = mapOpenRouterUsage(apiResponse.usage);

    return {
      id: apiResponse.id,
      object: apiResponse.object,
      created: apiResponse.created,
      ...responseModel(apiResponse.model, requestedModelId),
      // Serving-host attribution (Groq vs DeepInfra etc.) — load-bearing for
      // latency telemetry since provider routing prefs (customModelParams
      // `provider.sort`) change which host serves the same model.
      ...(apiResponse.provider ? { servingProvider: apiResponse.provider } : {}),
      choices: apiResponse.choices.map(c => ({
        index: c.index,
        message: {
          role: c.message!.role,
          content: c.message!.content,
          tool_calls: c.message!.tool_calls,
        },
        finishReason: c.finish_reason,
        logprobs: c.logprobs,
      })),
      usage,
    };
  }

  private mapApiToStreamChunkResponse(
      apiChunk: OpenRouterChatCompletionAPIResponse,
      requestedModelId: string,
      accumulatedToolCalls: Map<number, { id?: string; type?: 'function'; function?: { name?: string; arguments?: string; } }>
  ): ModelCompletionResponse {
      const choice = apiChunk.choices?.[0];

      // With stream_options.include_usage, OpenRouter (like OpenAI) emits a
      // trailing chunk with an empty choices array and a populated usage
      // object. Recognize it as a final usage-only chunk so callers see real
      // token totals after the stream resolves. Without this, the empty-choices
      // path below would mark it as a malformed-response error.
      if ((!apiChunk.choices || apiChunk.choices.length === 0) && apiChunk.usage) {
        return {
          id: apiChunk.id,
          object: apiChunk.object,
          created: apiChunk.created,
          ...responseModel(apiChunk.model, requestedModelId),
          ...(apiChunk.provider ? { servingProvider: apiChunk.provider } : {}),
          choices: [],
          isFinal: true,
          usage: mapOpenRouterUsage(apiChunk.usage),
        };
      }

      if (!choice) {
        return {
          id: apiChunk.id, object: apiChunk.object, created: apiChunk.created,
          ...responseModel(apiChunk.model, requestedModelId), choices: [],
        };
      }

      let responseTextDelta: string | undefined;
      let toolCallsDeltas: ModelCompletionResponse['toolCallsDeltas'];
      
      if (choice.delta?.content) {
        responseTextDelta = choice.delta.content;
      }

      if (choice.delta?.tool_calls) {
        toolCallsDeltas = [];
        choice.delta.tool_calls.forEach(tcDelta => {
          let currentToolCallState = accumulatedToolCalls.get(tcDelta.index);
          if (!currentToolCallState) {
            currentToolCallState = { function: { name: '', arguments: ''} };
          }

          if (tcDelta.id) currentToolCallState.id = tcDelta.id;
          if (tcDelta.type) currentToolCallState.type = tcDelta.type as 'function';
          if (tcDelta.function?.name) currentToolCallState.function!.name = (currentToolCallState.function!.name || '') + tcDelta.function.name;
          if (tcDelta.function?.arguments) currentToolCallState.function!.arguments = (currentToolCallState.function!.arguments || '') + tcDelta.function.arguments;
           
          accumulatedToolCalls.set(tcDelta.index, currentToolCallState);

          toolCallsDeltas!.push({
            index: tcDelta.index,
            id: tcDelta.id,
            type: tcDelta.type as 'function',
            function: tcDelta.function ? {
              name: tcDelta.function.name,
              arguments_delta: tcDelta.function.arguments
            } : undefined,
          });
        });
      }

      const isFinal = !!choice.finish_reason;
      let finalUsage: ModelUsage | undefined;
      const finalChoices: ModelCompletionChoice[] = [];

      if (isFinal) {
        if (apiChunk.usage) {
          finalUsage = {
            promptTokens: apiChunk.usage.prompt_tokens,
            completionTokens: apiChunk.usage.completion_tokens,
            totalTokens: apiChunk.usage.total_tokens,
            costUSD: apiChunk.usage.cost,
          };
        }
        const finalMessage: ChatMessage = {
          role: choice.delta?.role || (accumulatedToolCalls.size > 0 ? 'assistant' : (choice.message?.role || 'assistant')),
          content: responseTextDelta || (choice.message?.content || null),
          tool_calls: Array.from(accumulatedToolCalls.values())
            .filter(tc => tc.id && tc.function?.name)
            .map(accTc => ({
              id: accTc.id!,
              type: accTc.type!,
              function: { name: accTc.function!.name!, arguments: accTc.function!.arguments! }
            })),
        };
        if (!finalMessage.tool_calls || finalMessage.tool_calls.length === 0) {
          delete finalMessage.tool_calls;
        }
        if (responseTextDelta && !choice.message?.content && accumulatedToolCalls.size === 0) {
          finalMessage.content = responseTextDelta;
        } else if (accumulatedToolCalls.size > 0 && !responseTextDelta && !choice.message?.content) {
          finalMessage.content = null;
        }

        finalChoices.push({
          index: choice.index,
          message: finalMessage,
          finishReason: choice.finish_reason,
          logprobs: choice.logprobs,
        });
      } else {
        finalChoices.push({
          index: choice.index,
          message: {
            role: choice.delta?.role || 'assistant',
            content: responseTextDelta || null,
          },
          finishReason: null,
        });
      }
      
      return {
        id: apiChunk.id,
        object: apiChunk.object,
        created: apiChunk.created,
        ...responseModel(apiChunk.model, requestedModelId),
        ...(apiChunk.provider ? { servingProvider: apiChunk.provider } : {}),
        choices: finalChoices,
        // The finish chunk can carry the last text or tool-argument fragment,
        // and deltas are append-only (StreamingReconstructor), so it keeps them.
        responseTextDelta,
        toolCallsDeltas,
        isFinal,
        usage: finalUsage,
      };
  }

  /** Attempts per request when the call names none: 1 initial + 2 retries on retryable failures. */
  private static readonly MAX_REQUEST_ATTEMPTS = 3;
  /** Ceiling for a single retry sleep (Retry-After or backoff), ms. */
  private static readonly MAX_RETRY_SLEEP_MS = 15_000;

  /**
   * Executes one OpenRouter API request with per-attempt key rotation and
   * bounded retry. Previously this was a single attempt with the API key
   * baked into the axios instance at initialize() — a throttled or
   * credit-exhausted key was reused forever and every transient 429/5xx/
   * network blip surfaced straight to the caller as a final failure.
   *
   * Per attempt:
   *  - the Authorization key is drawn fresh from the {@link ApiKeyPool}
   *    (weighted round-robin, skips keys in cooldown);
   *  - a 402/429 marks the CURRENT key exhausted so the next attempt (and
   *    the next request) fails over to a different key;
   *  - 408/429/5xx and transport-level failures (no HTTP response) retry
   *    with the response's Retry-After when present (capped), else
   *    jittered exponential backoff; 4xx request errors throw immediately.
   *
   * The caller's `signal` rides on each attempt (axios's `signal` option), so
   * an abort ends the request in flight at once, whether it waits for its
   * answer or its headers; it also ends a draw that waits on the pool's probes
   * and a wait between attempts, and no attempt is sent once it has fired: the
   * request throws `REQUEST_ABORTED` without a retry and without marking the
   * key. A streamed body already returned errors at the abort, which the
   * stream turns into its terminal abort chunk.
   *
   * `maxAttempts` is the call's count of attempts, a first and its retries
   * together, over the provider's own 3; key hops are not counted.
   * A count that is not a whole number of 1 or more throws a `RangeError`
   * before anything is sent, as does an operation id header name the provider
   * refuses (`operationIdHeader`). Every attempt and key hop of the request
   * sends the same operation id. `tally` is filled with the attempts this
   * request sent, so a caller that sends it again without its schema spends
   * only what is left of the call's count. `operationId`, the call's own id,
   * goes in the operation id header in place of one this request makes; the
   * request sent again without its schema keeps it.
   */
  private async makeApiRequest<T = unknown>(
    endpoint: string,
    method: 'GET' | 'POST',
    timeout?: number,
    body?: Record<string, unknown>,
    expectStream: boolean = false,
    signal?: AbortSignal,
    maxAttempts?: number,
    tally?: AttemptTally,
    operationId?: string,
  ): Promise<T> {
    let lastError: OpenRouterProviderError | null = null;
    const attempts = resolveAttemptCount(maxAttempts, OpenRouterProvider.MAX_REQUEST_ATTEMPTS);
    // One operation id for the whole call, the call's own when it names one: every attempt and key hop below sends
    // this same value.
    const operationHeaders = operationIdHeaders(this.config.operationIdHeader, operationId);

    // Key hops this request has made: a key-scoped failure moves to the next
    // usable key at once (at most one hop per key) without spending a
    // transient attempt.
    let keyHops = 0;
    for (let attempt = 0; attempt < attempts; attempt++) {
      // With no usable key while a probe of a failed key is in flight (its recheck came due), the draw waits for that
      // probe, bounded by the pool's probe timeout, so the first request after a recheck is served by a key that came
      // back; the caller's signal ends that wait at once, and nothing is sent after it.
      const apiKey = this.keyPool?.hasKeys ? await this.keyPool.nextAfterProbes(signal) : this.config.apiKey;
      if (signal?.aborted) {
        throw new OpenRouterProviderError('Request aborted by caller.', 'REQUEST_ABORTED');
      }
      if (apiKey === '') throw this.allKeysFailedError();
      const attemptStartedAt = Date.now();
      // A key hop re-sends within the same attempt, so the count stays.
      if (tally) tally.sent = attempt + 1;
      try {
        const response = await this.client.request<T>({
          url: endpoint,
          method,
          data: body,
          timeout: timeout,
          headers: { Authorization: `Bearer ${apiKey}`, ...operationHeaders },
          // The caller's signal ends this request in flight: axios rejects with a CanceledError while it waits for
          // the answer or the headers, and errors a streamed body it has already returned.
          ...(signal ? { signal } : {}),
          responseType: expectStream ? 'stream' as ResponseType : 'json' as ResponseType,
        });
        if (this.keyPool?.has(apiKey)) this.keyPool.markSuccess(apiKey, attemptStartedAt);
        return response.data;
      } catch (error: unknown) {
        // An abort is the caller's verdict, not the provider's or the key's: no retry, no key marked.
        if (signal?.aborted) {
          throw new OpenRouterProviderError('Request aborted by caller.', 'REQUEST_ABORTED');
        }
        let statusCode: number | undefined;
        let errorData: any;
        let errorMessage = 'Unknown OpenRouter API error';
        let errorType = 'UNKNOWN_API_ERROR';
        // The server's Retry-After (delay-seconds or an HTTP-date), bounded as the pool bounds a key's rest.
        let serverRetryAfterMs: number | null = null;
        let transportFailure = false;

        if (axios.isAxiosError(error)) {
          statusCode = error.response?.status;
          errorData = error.response?.data;
          // A streamed request's error body is the live response stream,
          // whose `req` holds the request head with the Authorization
          // header. Read a bounded prefix and drop the stream, so the
          // message can use the body and nothing keeps the request.
          if (isReadableStream(errorData)) {
            const { text, complete } = await readErrorStream(errorData, signal);
            // An abort during the read is the caller's verdict, as above: the answer is not classified, no key is marked.
            if (signal?.aborted) {
              throw new OpenRouterProviderError('Request aborted by caller.', 'REQUEST_ABORTED');
            }
            // A body cut short can end inside a key, which whole-secret
            // masking would not match. Whole keys are masked first, so a key
            // whose last characters also start a key is not split in two.
            errorData = parseErrorBody(complete ? text : this.maskCutSecretTail(this.redactSecrets(text)));
          }
          transportFailure = error.response === undefined;
          const retryAfterRaw = error.response?.headers?.['retry-after'];
          serverRetryAfterMs = retryAfterMs(typeof retryAfterRaw === 'string' ? retryAfterRaw : null, undefined, this.config.keyPool?.maxRetryAfterMs);
          if (errorData?.error && typeof errorData.error === 'object') {
            errorMessage = errorData.error.message || errorMessage;
            const metaType = errorData.error.metadata?.error_type;
            errorType = (typeof metaType === 'string' ? metaType : undefined) || errorData.error.type || errorType;
          } else if (typeof errorData === 'string' && errorData.trim()) {
            errorMessage = errorData;
          } else if ((error as Error).message) {
            errorMessage = (error as Error).message;
          }
        } else if (error instanceof Error) {
          errorMessage = error.message;
        }

        // A content decline is a verdict on the request, not provider
        // health: throw it typed at once (no in-provider retry, no key
        // cooldown) so the walkers move on and the breaker stays closed.
        const decline = classifyOpenRouterDecline(errorData?.error);
        if (decline) {
          throw this.declineError(String(body?.model ?? ''), decline, {
            httpStatus: statusCode,
            error: errorData.error as OpenRouterErrorEnvelope,
          });
        }

        // A key-scoped failure (a bad or revoked key, an unpaid account, a
        // throttle) takes this key out of rotation; with another usable key
        // the request moves to it at once, outside the attempt count.
        const keyFailure = typeof statusCode === 'number' ? classifyKeyFailure(statusCode, typeof errorData === 'string' ? errorData : JSON.stringify(errorData ?? {})) : null;
        if (keyFailure && this.keyPool?.has(apiKey)) {
          this.keyPool.markFailed(apiKey, keyFailure, {
            status: statusCode,
            at: attemptStartedAt,
            ...(serverRetryAfterMs !== null ? { retryAfterMs: serverRetryAfterMs } : {}),
          });
          if (this.keyPool.size > 1) {
            if (this.keyPool.usable() > 0 && ++keyHops < this.keyPool.size) {
              attempt -= 1;
              continue;
            }
            if (this.keyPool.usable() === 0 && keyFailure !== 'quota') {
              throw this.allKeysFailedError(this.redactSecrets(statusCode ? `[${statusCode}] ${errorMessage}` : errorMessage), statusCode, errorType);
            }
          }
        }

        // Prefix the status code into the message so downstream retry/fallback
        // logic (e.g. isRetryableError, which greps for \b402\b) can route on it
        // even when the OR API body provides a friendlier description.
        const decoratedMessage = this.redactSecrets(statusCode ? `[${statusCode}] ${errorMessage}` : errorMessage);
        const requestBody = body ? JSON.stringify(body) : undefined;
        lastError = new OpenRouterProviderError(
          decoratedMessage,
          isContextWindowRejection(errorType, statusCode, errorMessage) ? CONTEXT_WINDOW_EXCEEDED_CODE : 'API_REQUEST_FAILED',
          statusCode,
          errorType,
          {
            requestEndpoint: endpoint,
            modelId: body?.model,
            requestBodyBytes: requestBody === undefined ? undefined : new TextEncoder().encode(requestBody).byteLength,
            requestBodySha256: requestBody === undefined ? undefined : createHash('sha256').update(requestBody).digest('hex'),
            responseData: this.redactResponseData(errorData),
            // Not the AxiosError itself: its config and request carry the
            // Authorization header, so logging or serializing the details
            // would print the API key.
            underlyingError: this.describeError(error),
          }
        );

        const retryable =
          transportFailure ||
          statusCode === 408 ||
          statusCode === 429 ||
          (typeof statusCode === 'number' && statusCode >= 500 && statusCode < 600);
        if (!retryable || attempt === attempts - 1) {
          throw lastError;
        }

        const sleepMs = Math.min(
          serverRetryAfterMs !== null && serverRetryAfterMs > 0
            ? serverRetryAfterMs
            : 300 * 2 ** attempt + Math.floor(Math.random() * 200),
          OpenRouterProvider.MAX_RETRY_SLEEP_MS,
        );
        log.warn('llm.retry', { provider: 'openrouter', status: statusCode ?? 0, attempt: attempt + 1, waitMs: sleepMs });
        // The caller's abort ends the wait, and the next attempt's check then reports it.
        await waitForRetry(sleepMs, signal);
      }
    }

    // Unreachable in practice (the loop either returns or throws), but keeps
    // the compiler + any future refactor honest.
    throw lastError ?? new OpenRouterProviderError('OpenRouter request failed.', 'API_REQUEST_FAILED');
  }

  /**
   * Probes one API key and reports what its answer showed: the verdict (`ok`, the failure kind it still shows, or
   * `unknown`), the HTTP status, the vendor's message, the model and the Retry-After. Any kind but `billing` sends
   * `GET /key`, the documented read of the calling key (https://openrouter.ai/docs/api-reference/limits). `kind:
   * 'billing'` sends the smallest billable completion, since that read reports the credit left rather than refusing
   * for its lack: on `options.model`, else the default model, else the cheapest chat model the catalog lists with a
   * price, never a free one, which need not refuse an account without credit (the same page names a negative
   * balance, not an empty one, as what refuses free models). A provider without its catalog (one not initialized,
   * or one that started with every key out) lists it with the probing key first and keeps it, when the probe goes to
   * the provider's own endpoint (a probe of another base URL lists that one's catalog and keeps it to itself); with
   * no priced model to send, the probe has no verdict (`failure: 'no_model'`). Every answer goes through the same classifier as a
   * request's. It works before `initialize()`: the base URL is `options.baseURL`, else the configured one, else
   * OpenRouter's own. The key pool's probe of a failed key is this method's verdict.
   *
   * @throws {RangeError} When the operation id header's name is refused (`operationIdHeader`, else
   *   `AGENTOS_OPERATION_ID_HEADER`), before anything is sent: the name is the host's error, not the key's.
   */
  public async probeApiKey(apiKey: string, options: KeyProbeOptions = {}): Promise<KeyProbeAnswer> {
    // Resolved before the deadline starts and outside the catch below, which turns a failed request into an answer.
    const operationHeader = resolveOperationIdHeader(this.config?.operationIdHeader);
    const deadline = startKeyProbeDeadline(options);
    const baseURL = options.baseURL || this.config?.baseURL || OPENROUTER_DEFAULT_BASE_URL;
    // Each request of the probe is a call of its own, with its own operation id when the host names a header.
    const headers = (): Record<string, string> => ({
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      ...operationIdHeaderNamed(operationHeader),
    });
    try {
      if (options.kind !== 'billing') {
        return await readKeyProbeAnswer(await fetch(`${baseURL}/key`, { method: 'GET', headers: headers(), signal: deadline.signal }), { apiKey, signal: deadline.signal });
      }
      // The provider's catalog is its own endpoint's: a probe of another endpoint lists that one's and keeps it to itself.
      const catalog = baseURL === (this.config?.baseURL || OPENROUTER_DEFAULT_BASE_URL) ? this.availableModelsCache : new Map<string, ModelInfo>();
      let model = options.model || this.defaultModelId || cheapestPricedChatModel(catalog.values());
      if (!model && catalog.size === 0) {
        const listed = await fetch(`${baseURL}/models`, { method: 'GET', headers: headers(), signal: deadline.signal });
        if (!listed.ok) return await readKeyProbeAnswer(listed, { apiKey, signal: deadline.signal });
        const body = (await listed.json().catch((error: unknown) => {
          // A read the deadline or the caller's abort ended is the probe's failure, not an empty catalog.
          if (deadline.signal.aborted) throw error;
          return {};
        })) as Partial<OpenRouterListModelsAPIResponse>;
        if (Array.isArray(body.data) && catalog.size === 0) {
          for (const apiModel of body.data) {
            const modelInfo = this.mapApiToModelInfo(apiModel);
            catalog.set(modelInfo.modelId, modelInfo);
          }
        }
        model = cheapestPricedChatModel(catalog.values());
      }
      if (!model) return noModelKeyProbeAnswer();
      return await readKeyProbeAnswer(
        await fetch(`${baseURL}/chat/completions`, {
          method: 'POST',
          headers: headers(),
          // 16: OpenRouter's chat reference notes that some providers enforce a minimum of 16 for max_tokens
          // (https://openrouter.ai/docs/api/api-reference/chat/create-a-chat-completion.md, read 19 October 2026).
          body: JSON.stringify({ model, max_tokens: 16, messages: [{ role: 'user', content: 'ping' }] }),
          signal: deadline.signal,
        }),
        { model, apiKey, signal: deadline.signal },
      );
    } catch (error) {
      return failedKeyProbeAnswer(error, deadline, { apiKey, baseURL });
    } finally {
      deadline.dispose();
    }
  }

  /** Probes a key the pool took out of rotation, off the request path: the verdict of `probeApiKey()`. */
  private async probeKey(apiKey: string, kind: KeyFailureKind | undefined): Promise<ProbeResult> {
    return (await this.probeApiKey(apiKey, { kind })).verdict;
  }

  /** The error thrown when every key of the pool is out: no credential is sent again until one returns. */
  private allKeysFailedError(message?: string, status?: number, errorType?: string): OpenRouterProviderError {
    const kinds = Array.from(
      new Set((this.keyPool?.snapshot() ?? []).map((state) => state.kind).filter((kind): kind is KeyFailureKind => kind !== undefined)),
    );
    const retryAfter = this.keyPool?.soonestReturnMs();
    return new OpenRouterProviderError(
      message ?? `Every OpenRouter API key is out of rotation (${kinds.join(', ') || 'unknown'}).`,
      'ALL_KEYS_FAILED',
      status ?? statusOfKinds(kinds),
      errorType,
      { kinds, ...(retryAfter !== undefined ? { retryAfterMs: retryAfter } : {}) },
    );
  }

  /**
   * The error a declined request raises. Code `content_filter` or
   * `content_policy_violation` is what `isContentPolicyRefusal` and the
   * health registry's exemption read, so the walkers move on and no breaker
   * opens. The message is fixed: no HTTP status digits and no upstream text,
   * which retry classifiers grep for. The response status, the upstream
   * message (redacted, 300 chars), the provider, the refusal text (300), the
   * partial text (2,000) and the billed usage ride `details`.
   */
  private declineError(
    modelId: string,
    decline: OpenRouterDecline,
    details: {
      httpStatus?: number;
      error?: OpenRouterErrorEnvelope;
      refusal?: string | null;
      partialText?: string | null;
      usage?: ModelUsage;
      readError?: unknown;
    },
  ): OpenRouterProviderError {
    const meta = details.error?.metadata;
    const bounded = (value: unknown, max: number): string | undefined =>
      typeof value === 'string' && value.length > 0 ? this.redactSecrets(value).slice(0, max) : undefined;
    return new OpenRouterProviderError(
      `OpenRouter declined the request on ${modelId || 'the requested model'} (${decline.nativeType}).`,
      decline.code,
      undefined,
      decline.nativeType,
      {
        httpStatus: details.httpStatus,
        upstreamMessage: bounded(details.error?.message, 300),
        providerName: typeof meta?.provider_name === 'string' ? meta.provider_name : undefined,
        providerCode: typeof meta?.provider_code === 'string' ? meta.provider_code : undefined,
        refusal: bounded(details.refusal, 300),
        partialText: bounded(details.partialText, DECLINE_PARTIAL_TEXT_CHARS),
        usage: details.usage,
        ...(details.readError !== undefined ? { readError: this.describeError(details.readError) } : {}),
      },
    );
  }

  /**
   * A 200 body that reports a failure instead of an answer throws before
   * mapping, in this order: a body holding only `error` and no
   * choice; a choice ended by `finish_reason: 'error'` with its own error
   * object; a choice ended by `finish_reason: 'content_filter'` (the model
   * declined as output). A choice with `finish_reason: 'error'` and no error
   * object is not a documented shape and is mapped as before.
   */
  private throwOnInBodyError(body: OpenRouterChatCompletionAPIResponse, modelId: string): void {
    const choices = Array.isArray(body.choices) ? body.choices : [];
    const first = choices[0];
    const usage = mapOpenRouterUsage(body.usage);
    if (body.error && typeof body.error === 'object' && choices.length === 0) {
      throw this.inBodyError(body.error, modelId, { responseId: body.id, usage });
    }
    if (first && first.finish_reason === 'error' && first.error && typeof first.error === 'object') {
      throw this.inBodyError(first.error, modelId, {
        responseId: body.id,
        usage,
        partialText: first.message?.content ?? null,
      });
    }
    if (first && first.finish_reason === 'content_filter') {
      throw this.declineError(modelId, { code: 'content_filter', nativeType: 'content_filter_finish' }, {
        httpStatus: 200,
        refusal: first.message?.refusal ?? null,
        partialText: first.message?.content ?? null,
        usage,
      });
    }
  }

  /**
   * An error reported inside an HTTP 200 body: a decline becomes
   * the decline error; anything else becomes the error an HTTP response with
   * that code produces today, so `isRetryableError` and the breaker treat it
   * by its code. The exception is a 401 or 403 that is not a decline: it is
   * still retryable, but it carries no status, so it counts as a transient
   * failure and not as a rejected key.
   */
  private inBodyError(
    error: OpenRouterErrorEnvelope,
    modelId: string,
    extra: { responseId?: string; usage?: ModelUsage; partialText?: string | null },
  ): OpenRouterProviderError {
    const code = typeof error.code === 'number' ? error.code : undefined;
    // A named string code (`server_error`) is kept as the error's code, as a
    // stream error event's is, so the retry classifier reads it.
    const stringCode = namedErrorCode(error.code);
    const decline = classifyOpenRouterDecline(error, { inBody: true });
    if (decline) {
      return this.declineError(modelId, decline, {
        httpStatus: code,
        error,
        partialText: extra.partialText,
        usage: extra.usage,
      });
    }
    // The body is untyped network input: a message that is not a string
    // must not reach the redaction's string calls.
    const message = this.redactSecrets(
      typeof error.message === 'string' && error.message ? error.message : 'OpenRouter reported an error in a 200 response',
    );
    // The typed code: metadata.error_type, else the envelope's own `type`, in
    // the order the HTTP error path reads them.
    const envelopeType = (error as { type?: unknown }).type;
    const errorType =
      typeof error.metadata?.error_type === 'string'
        ? error.metadata.error_type
        : typeof envelopeType === 'string'
          ? envelopeType
          : undefined;
    // The 200 means the configured key was accepted, so a 401 or 403 inside
    // the body describes an upstream attempt (a BYOK key, a failover leg),
    // not this account. Its code stays in the message, where the retry
    // classifiers read it, and in details; the error carries no status and
    // no `[NNN]` prefix, so the breaker counts one transient failure instead
    // of opening its auth policy (one failure, 30 minutes) on one response.
    const inBodyAuth = code === 401 || code === 403;
    return new OpenRouterProviderError(
      code === undefined ? message : inBodyAuth ? `OpenRouter in-body error ${code}: ${message}` : `[${code}] ${message}`,
      isContextWindowRejection(errorType, code, message)
        ? CONTEXT_WINDOW_EXCEEDED_CODE
        : (stringCode ?? 'API_REQUEST_FAILED'),
      inBodyAuth ? undefined : code,
      errorType ?? 'UNKNOWN_API_ERROR',
      {
        responseId: extra.responseId,
        ...(inBodyAuth ? { httpStatus: code } : {}),
        responseData: this.redactResponseData(error),
        partialText: typeof extra.partialText === 'string' ? this.redactSecrets(extra.partialText).slice(0, DECLINE_PARTIAL_TEXT_CHARS) : undefined,
        usage: extra.usage,
      },
    );
  }

  /**
   * Masks the configured API keys (the raw config value and each key in a
   * comma-separated pool) and any base-URL credentials out of text bound
   * for an error, a log line or a health report.
   *
   * @param text - Text that may quote a request header or URL.
   * @returns The text with those secrets replaced by `[redacted]`.
   */
  private redactSecrets(text: string): string {
    const rawKeys = this.config?.apiKey ?? '';
    const keys = [rawKeys, ...rawKeys.split(',').map((key) => key.trim())];
    return redactUrlSecrets(text, this.config?.baseURL, keys);
  }

  /** Every configured secret: the raw key setting, each pooled key, and base-URL credentials. */
  private configuredSecrets(): string[] {
    const rawKeys = this.config?.apiKey ?? '';
    return [rawKeys, ...rawKeys.split(',').map((key) => key.trim()), baseUrlCredentials(this.config?.baseURL) ?? ''].filter(
      (secret) => secret.length > 0,
    );
  }

  /**
   * Masks the end of a text that was cut short when that end is the start
   * of a configured secret. {@link redactSecrets} matches whole secrets
   * only, so a key split by the cut would otherwise show all but its last
   * characters.
   *
   * @param text - Text cut at a size limit or a timeout.
   * @returns The text with any such tail replaced by `[redacted]`.
   */
  private maskCutSecretTail(text: string): string {
    return maskCutSecretTail(text, this.configuredSecrets());
  }

  /**
   * A response body as kept in error details, with the configured keys
   * masked: text directly, JSON values through their serialized form.
   * Anything that does not serialize, such as a live stream whose `req`
   * holds the Authorization header, is replaced by a placeholder.
   *
   * @param data - The response body as axios returned it.
   * @returns A plain value that is safe to log or serialize.
   */
  private redactResponseData(data: unknown): unknown {
    if (data === undefined || data === null) return data;
    if (typeof data === 'string') return this.redactSecrets(data);
    if (isReadableStream(data)) return '[stream body not read]';
    try {
      const json = JSON.stringify(data);
      return json === undefined ? undefined : JSON.parse(this.redactSecrets(json));
    } catch {
      return '[unserializable response body]';
    }
  }

  /**
   * The parts of a caught error worth keeping in details: its name, string
   * `code` and masked message. An AxiosError's config and request carry the
   * Authorization header, so they are left out.
   *
   * @param error - The caught error.
   * @returns A plain description that is safe to log or serialize.
   */
  private describeError(error: unknown): { name?: string; code?: string; message: string } {
    if (error instanceof Error) {
      const code = (error as { code?: unknown }).code;
      return {
        name: error.name,
        ...(typeof code === 'string' ? { code } : {}),
        message: this.redactSecrets(error.message),
      };
    }
    return { message: this.redactSecrets(String(error)) };
  }

  /** The usage a raw SSE line reports, when it is a data line that carries one. */
  private usageOfSseLine(rawChunk: string): ModelUsage | undefined {
    if (!rawChunk.startsWith('data: ')) return undefined;
    try {
      const parsed: unknown = JSON.parse(rawChunk.substring('data: '.length));
      return parsed && typeof parsed === 'object'
        ? mapOpenRouterUsage((parsed as OpenRouterChatCompletionAPIResponse).usage)
        : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * The stream's SSE lines. `quietClose` answers true when the caller ended
   * the stream itself (a bounded wait ran out, or the caller's signal aborted
   * the request): the read then ends as a normal end of stream instead of a
   * logged read error.
   */
  private async *parseSseStream(
    stream: NodeJS.ReadableStream,
    quietClose?: () => boolean,
  ): AsyncGenerator<string, void, undefined> {
    let buffer = '';
    const readableStream = stream as NodeJS.ReadableStream & { destroy?: () => void };

    try {
      for await (const chunk of readableStream) {
        buffer += chunk.toString();
        let eolIndex;
        while ((eolIndex = buffer.indexOf('\n')) >= 0) {
          const line = buffer.substring(0, eolIndex).trim();
          buffer = buffer.substring(eolIndex + 1);
          if (line) {
            yield line;
          }
        }
      }
      if (buffer.trim()) {
        yield buffer.trim();
      }
    } catch (error: unknown) {
      if (quietClose?.()) return;
      const message = this.redactSecrets(
        error instanceof Error ? error.message : "OpenRouter stream parsing/reading error",
      );
      // A stream error can be an AxiosError holding the request config, so
      // only its description is logged and kept.
      const description = this.describeError(error);
      log.error('llm.stream_failed', { provider: 'openrouter', ...listedErrorFields(error) });
      if (error instanceof OpenRouterProviderError) throw error;
      throw new OpenRouterProviderError(message, 'STREAM_PARSING_ERROR', undefined, undefined, description);
    } finally {
      if (typeof readableStream.destroy === 'function') {
        readableStream.destroy();
      } else if (typeof (readableStream as any).close === 'function') {
        (readableStream as any).close();
      }
    }
  }
}

