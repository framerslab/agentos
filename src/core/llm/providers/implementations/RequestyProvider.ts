import type {
  ChatMessage,
  ModelCompletionOptions,
  ModelCompletionResponse,
  ModelInfo,
  ModelUsage,
  ProviderEmbeddingOptions,
  ProviderEmbeddingResponse,
} from '../IProvider';
import { OpenAIProvider, openAiRejectsStop } from './OpenAIProvider';
import { OpenAIProviderError } from '../errors/OpenAIProviderError';
import { responseModel } from '../responseModel';
import { failedAnswerOf } from '../in-body-error.js';
import { keyPoolStrategyFromEnv, type ApiKeyPoolConfig } from '../../../providers/ApiKeyPool.js';
import {
  failedKeyProbeAnswer,
  noModelKeyProbeAnswer,
  readKeyProbeAnswer,
  startKeyProbeDeadline,
  type KeyProbeAnswer,
  type KeyProbeOptions,
} from '../../../providers/keyProbe.js';
import { clampMaxOutputTokens } from '../model-output-limits.js';
import { isEffortLevel } from '../model-effort.js';
import { customModelParamsAsSent } from '../openrouter-only-params.js';
import { isOpenAIReasoningModel, openAIReasoningRoom, requestHasFunctionTools } from './openaiModelFamilies.js';
import { operationIdHeaderNamed, resolveOperationIdHeader } from './operation-id.js';
import { cheapestPricedChatModel } from './billing-probe-model.js';
import { maskCutSecretTail, parseErrorBody, readErrorStream } from '../stream-error-body.js';
import { maskStrings } from '../url-secrets.js';

/** Requesty's default endpoint for Chat Completions, models and embeddings. */
export const REQUESTY_DEFAULT_BASE_URL = 'https://router.requesty.ai/v1';

/** Configuration for Requesty's Chat Completions and embeddings endpoints. */
export interface RequestyProviderConfig {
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
}

/**
 * One pricing band of a model: its prices apply once the prompt exceeds
 * `prompt_tokens_threshold` tokens. Prices are USD per token.
 */
interface RequestyPricingBand {
  prompt_tokens_threshold?: number;
  input_price?: number;
  output_price?: number;
}

/**
 * One entry of Requesty's `GET /v1/models` response, as far as it is read here.
 * The endpoint is an alias of `/v1/models/chat`, whose page holds the schema:
 * https://docs.requesty.ai/api-reference/endpoint/models-list
 * https://docs.requesty.ai/api-reference/endpoint/models-chat-list
 *
 * Prices are USD per token. The top-level prices are those of the first band
 * in `pricing`; the example response on the page lists them only there. The
 * endpoint returns `max_output_tokens: 0` for some models, read here as no
 * listed limit.
 */
interface RequestyModelAPIObject {
  id: string;
  description?: string;
  input_price?: number;
  output_price?: number;
  pricing?: RequestyPricingBand[];
  context_window?: number;
  max_output_tokens?: number;
  supports_vision?: boolean;
  supports_tool_calling?: boolean;
  supports_output_json_object?: boolean;
}

/** Model-id patterns taken for tool calling and JSON mode when an entry carries no flag. */
const TOOL_AND_JSON_MODEL_ID_PATTERNS = ['gpt-3.5', 'gpt-4', 'gpt-6', 'claude-', 'gemini', 'mistral', 'llama'];

/**
 * A price in USD per token as USD per million tokens, rounded to a millionth
 * of a dollar so binary float noise does not reach the price. Anything but a
 * finite number of at least 0 has no price.
 */
function pricePerMillionTokens(pricePerToken: unknown): number | undefined {
  if (typeof pricePerToken !== 'number' || !Number.isFinite(pricePerToken) || pricePerToken < 0) {
    return undefined;
  }
  return Math.round(pricePerToken * 1e12) / 1e6;
}

/** A count of tokens when it is a finite number above 0, else undefined. */
function positiveTokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** The band that prices the smallest prompts: the lowest `prompt_tokens_threshold`. */
function basePricingBand(pricing: unknown): RequestyPricingBand | undefined {
  if (!Array.isArray(pricing)) return undefined;
  let base: RequestyPricingBand | undefined;
  for (const band of pricing as unknown[]) {
    if (band === null || typeof band !== 'object') continue;
    const candidate = band as RequestyPricingBand;
    if (!base || (candidate.prompt_tokens_threshold ?? 0) < (base.prompt_tokens_threshold ?? 0)) {
      base = candidate;
    }
  }
  return base;
}

interface RequestyListModelsAPIResponse {
  data: RequestyModelAPIObject[];
}

/** Requesty reserves credit against the cap. Size it for the requested model before applying a routing override. */
function withOutputCap(modelId: string, options: ModelCompletionOptions): ModelCompletionOptions {
  const maxTokens = clampMaxOutputTokens(modelId, options.maxTokens) ?? openAIReasoningRoom(modelId, 4096).maxTokens;
  return { ...options, maxTokens };
}

/** `url` without the slashes at its end, read character by character: a base URL comes from the host's configuration. */
function withoutTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === '/') end -= 1;
  return url.slice(0, end);
}

/**
 * Requesty serves Chat Completions and embeddings through the OpenAI transport.
 * Its catalog supplies the model limits, capabilities and prices used by billing probes.
 */
export class RequestyProvider extends OpenAIProvider {
  /** @inheritdoc */
  public override readonly providerId = 'requesty';
  protected override readonly chatCompletionsOnly = true;
  protected override readonly costInUsage = true;
  protected override readonly trackConfiguredKeys = true;
  // The first catalog request already needs the separate whole-body deadline.
  protected override streamRequestTimeout = 180_000;

  /** Use Requesty's endpoint, application headers and pool strategy. */
  public override async initialize(config: RequestyProviderConfig): Promise<void> {
    await super.initialize({
      apiKey: config.apiKey,
      baseURL: withoutTrailingSlashes(config.baseURL || REQUESTY_DEFAULT_BASE_URL),
      defaultModelId: config.defaultModelId,
      requestTimeout: config.requestTimeout || 60_000,
      keyPool: {
        ...config.keyPool,
        strategy: config.keyPool?.strategy ?? keyPoolStrategyFromEnv('requesty').strategy ?? 'round-robin',
      },
      customHeaders: {
        'Content-Type': 'application/json',
        'User-Agent': `AgentOS/1.0 (RequestyProvider; ${config.appName || 'UnknownApp'})`,
        ...(config.siteUrl ? { 'HTTP-Referer': config.siteUrl } : {}),
        ...(config.appName ? { 'X-Title': config.appName } : {}),
      },
      servedAs: { providerId: 'requesty', vendorPinnedModelIds: true, healthCheckListsModels: true },
    });
    this.streamRequestTimeout = config.streamRequestTimeout || 180_000;
  }

  /** Keep every vendor's models and Requesty's own price bands. */
  protected override async refreshAvailableModels(signal?: AbortSignal): Promise<void> {
    const response = await this.fetchModelList<RequestyListModelsAPIResponse>(signal);
    this.availableModelsCache.clear();
    if (!Array.isArray(response?.data)) return;
    for (const entry of response.data) {
      this.availableModelsCache.set(entry.id, this.mapRequestyModel(entry));
    }
  }

  /**
   * Maps one `GET /v1/models` entry to a {@link ModelInfo}.
   *
   * Prices come from the entry's top-level `input_price` / `output_price`, or
   * from its base pricing band when it lists them only under `pricing`. Vision,
   * tool calling and JSON mode come from the `supports_*` flags; an entry with
   * no flag falls back to the model-id patterns.
   */
  private mapRequestyModel(apiModel: RequestyModelAPIObject): ModelInfo {
    const idMatchesPattern = TOOL_AND_JSON_MODEL_ID_PATTERNS.some(pattern =>
      apiModel.id.toLowerCase().includes(pattern)
    );
    const supports = (flag: unknown, fallback: boolean): boolean =>
      typeof flag === 'boolean' ? flag : fallback;

    const capabilities: ModelInfo['capabilities'] = ['chat', 'completion'];
    if (supports(apiModel.supports_vision, false)) {
      capabilities.push('vision_input');
    }
    if (supports(apiModel.supports_tool_calling, idMatchesPattern)) {
      capabilities.push('tool_use');
    }
    if (supports(apiModel.supports_output_json_object, idMatchesPattern)) {
      capabilities.push('json_mode');
    }
    if (apiModel.id.includes('embedding') || apiModel.id.includes('embed')) {
      capabilities.push('embeddings');
    }

    const baseBand = basePricingBand(apiModel.pricing);

    return {
      modelId: apiModel.id,
      providerId: this.providerId,
      description: typeof apiModel.description === 'string' ? apiModel.description : undefined,
      capabilities: Array.from(new Set(capabilities)),
      contextWindowSize: positiveTokenCount(apiModel.context_window),
      outputTokenLimit: positiveTokenCount(apiModel.max_output_tokens),
      pricePer1MTokensInput: pricePerMillionTokens(apiModel.input_price ?? baseBand?.input_price),
      pricePer1MTokensOutput: pricePerMillionTokens(apiModel.output_price ?? baseBand?.output_price),
      supportsStreaming: true,
      status: 'active',
    };
  }

  /** The typed options send max_tokens and JSON object mode. A host can supply a model's own format. */
  protected override buildChatCompletionPayload(
    modelId: string,
    messages: ChatMessage[],
    options: ModelCompletionOptions,
    stream: boolean,
  ): Record<string, unknown> {
    const { tools, toolChoice, userId, stopSequences, effort, responseFormat, customModelParams } = options;
    const payload = super.buildChatCompletionPayload(modelId, messages, {
      tools, toolChoice, userId, stopSequences, cache: false,
      responseFormat: responseFormat?.type === 'json_object' ? { type: 'json_object' } : undefined,
    }, stream);
    if (options.temperature !== undefined) payload.temperature = options.temperature;
    if (options.topP !== undefined) payload.top_p = options.topP;
    if (options.presencePenalty !== undefined) payload.presence_penalty = options.presencePenalty;
    if (options.frequencyPenalty !== undefined) payload.frequency_penalty = options.frequencyPenalty;
    const family = this.modelFamilyId(modelId);
    const reasoning = isOpenAIReasoningModel(family);
    if (reasoning && isEffortLevel(effort) && !requestHasFunctionTools(tools)) payload.reasoning_effort = effort;
    Object.assign(payload, customModelParamsAsSent(this.providerId, customModelParams).params);
    if (typeof payload.max_tokens !== 'number') payload.max_tokens = options.maxTokens;

    // The model's sampling limits depend on the effort that will actually be sent.
    if (openAiRejectsStop(family)) {
      for (const key of ['temperature', 'top_p', 'stop', 'presence_penalty', 'frequency_penalty']) delete payload[key];
    } else if (reasoning && payload.reasoning_effort !== undefined && payload.reasoning_effort !== 'none') {
      delete payload.temperature;
      delete payload.top_p;
    }
    return payload;
  }

  /** Keep malformed gateway answers out of the mappers and mask credentials echoed in an HTTP error. */
  protected override async readJsonResponse(response: Response, endpoint: string, apiKey: string, streamed = false): Promise<unknown> {
    if (!response.ok) {
      const { keys, mask } = this.errorMask(apiKey);
      const { text, complete } = streamed && response.body
        ? await readErrorStream(response.body)
        : { text: await response.text(), complete: true };
      const data = parseErrorBody(complete ? text : maskCutSecretTail(mask(text), keys));
      return typeof data === 'string' ? { error: { message: mask(data) } } : maskStrings(data, mask);
    }
    const answer = (await response.json().catch((error: unknown) => {
      if ((error as Error)?.name === 'SyntaxError') return undefined;
      throw error;
    })) as Record<string, unknown> | undefined;
    if (endpoint === '/embeddings' && (
      !Array.isArray(answer?.data) || !answer.usage || typeof answer.usage !== 'object' ||
      answer.data.some(row => !Array.isArray(row?.embedding) && typeof row?.embedding !== 'string')
    )) {
      throw new OpenAIProviderError(
        'Malformed embeddings response from Requesty: invalid data or usage.',
        'API_RESPONSE_MALFORMED', undefined, undefined, undefined,
        { hasData: Array.isArray(answer?.data), hasUsage: !!answer?.usage },
      );
    }
    if (endpoint === '/chat/completions' && !failedAnswerOf(answer)) {
      if (!answer || !Array.isArray(answer.choices) || !answer.choices[0]) {
        throw new OpenAIProviderError(
          'Received empty choices array from Requesty.', 'API_RESPONSE_MALFORMED', undefined, undefined, 502,
          { responseId: answer?.id },
        );
      }
      for (const choice of answer.choices) {
        if (!choice?.message || typeof choice.message !== 'object') {
          throw new OpenAIProviderError(
            `Choice ${choice?.index} in Requesty response has no message object.`, 'API_RESPONSE_MALFORMED',
            undefined, undefined, undefined, { responseId: answer.id, choiceIndex: choice?.index },
          );
        }
      }
    }
    return answer;
  }

  /** Keep the requested model marked when the gateway omits the model that answered. */
  public override async generateCompletion(
    modelId: string,
    messages: ChatMessage[],
    options: ModelCompletionOptions,
  ): Promise<ModelCompletionResponse> {
    const answer = await super.generateCompletion(modelId, messages, withOutputCap(modelId, options));
    return { ...answer, ...responseModel(answer.modelId, modelId) };
  }

  /** Join the finish and usage events into one final chunk, whichever comes first. */
  public override async *generateCompletionStream(
    modelId: string,
    messages: ChatMessage[],
    options: ModelCompletionOptions,
  ): AsyncGenerator<ModelCompletionResponse, void, undefined> {
    const stream = super.generateCompletionStream(modelId, messages, withOutputCap(modelId, options));
    let started = false;
    let final: ModelCompletionResponse | undefined;
    let usage: ModelUsage | undefined;
    try {
      for await (const chunk of stream) {
        if (!chunk.modelId) Object.assign(chunk, responseModel(undefined, modelId));
        if (!chunk.isFinal) {
          started = true;
          yield chunk;
          continue;
        }
        // A late bill can correct just the cost without repeating the token counts.
        if (chunk.usage) {
          const costUSD: number | undefined = chunk.usage.costUSD ?? usage?.costUSD;
          const counts: ModelUsage = usage && chunk.usage.totalTokens === undefined ? usage : chunk.usage;
          usage = costUSD === undefined ? counts : { ...counts, costUSD };
        }
        if (chunk.error || chunk.choices.length || !final) final = chunk;
        if (chunk.error) break;
      }
    } catch (error) {
      // Before the first chunk streamText can fall back on a thrown error. Once a chunk has gone out,
      // even a partial tool call or an assistant role, the caller gets a terminal error chunk.
      if (!started && !usage) throw error;
      const failure = error instanceof OpenAIProviderError ? error : undefined;
      usage = (failure?.details as { usage?: ModelUsage } | undefined)?.usage ?? usage;
      final = {
        id: `requesty-error-${Date.now()}`, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000),
        ...responseModel(undefined, modelId), choices: [], isFinal: true,
        error: {
          message: error instanceof Error ? error.message : 'Requesty stream failed',
          type: failure?.openaiErrorType ?? 'api_error',
          code: failure?.httpStatus ?? failure?.code,
        },
      };
    }
    if (final) yield { ...final, ...(usage ? { usage } : {}) };
  }

  /** The catalog lookup and the embedding request both carry the caller's signal. */
  public override async generateEmbeddings(
    modelId: string,
    texts: string[],
    options?: ProviderEmbeddingOptions,
  ): Promise<ProviderEmbeddingResponse> {
    if (texts?.length) await this.modelInfoForCall(modelId, options?.abortSignal);
    return super.generateEmbeddings(modelId, texts, {
      ...options,
      userId: undefined,
      customModelParams: {
        ...(options?.inputType ? { input_type: options.inputType } : {}),
        ...options?.customModelParams,
      },
    });
  }

  /** @inheritdoc */
  public override async shutdown(): Promise<void> {
    await super.shutdown();
    this.availableModelsCache.clear();
  }

  /**
   * Check authorization with the models list. A billing probe needs a paid completion, so it uses the named
   * model, the default, or the cheapest priced chat model. A probe can run before initialization or while every
   * pool key is out. In either case it can read the catalog with the key it is checking.
   */
  public override async probeApiKey(apiKey: string, options: KeyProbeOptions = {}): Promise<KeyProbeAnswer> {
    const operationHeader = resolveOperationIdHeader(undefined);
    const deadline = startKeyProbeDeadline(options);
    const baseURL = options.baseURL || this.config?.baseURL || REQUESTY_DEFAULT_BASE_URL;
    const headers = () => ({
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      ...operationIdHeaderNamed(operationHeader),
    });
    try {
      const listModels = () => fetch(`${baseURL}/models`, { method: 'GET', headers: headers(), signal: deadline.signal });
      if (options.kind !== 'billing') return await readKeyProbeAnswer(await listModels(), { apiKey, signal: deadline.signal });
      // The provider's catalog is its own endpoint's: a probe of another endpoint lists that one's and keeps it to itself.
      const catalog = baseURL === (this.config?.baseURL || REQUESTY_DEFAULT_BASE_URL) ? this.availableModelsCache : new Map<string, ModelInfo>();
      let model = options.model || this.defaultModelId || cheapestPricedChatModel(catalog.values());
      if (!model && catalog.size === 0) {
        const listed = await listModels();
        if (!listed.ok) return await readKeyProbeAnswer(listed, { apiKey, signal: deadline.signal });
        const body = (await listed.json().catch((error: unknown) => {
          // A read the deadline or the caller's abort ended is the probe's failure, not an empty catalog.
          if (deadline.signal.aborted) throw error;
          return {};
        })) as Partial<RequestyListModelsAPIResponse>;
        if (Array.isArray(body.data) && catalog.size === 0) {
          for (const apiModel of body.data) {
            const modelInfo = this.mapRequestyModel(apiModel);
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
          // Some upstream providers require a minimum of 16 tokens.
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
}
