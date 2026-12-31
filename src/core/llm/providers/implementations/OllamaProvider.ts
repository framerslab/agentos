// File: backend/agentos/core/llm/providers/implementations/OllamaProvider.ts

/**
 * @fileoverview Implements the IProvider interface for Ollama, enabling interaction
 * with locally hosted large language models. This provider supports chat completions,
 * streaming, embedding generation (if the Ollama model supports it), and model introspection.
 *
 * Key features:
 * - Connects to a specified Ollama instance.
 * - Standardized chat completion and streaming API.
 * - Embedding generation via Ollama's `/api/embeddings` endpoint.
 * - Listing of available local models.
 * - Health checks for the Ollama service.
 * - Adherence to AgentOS architectural principles, including custom error handling and comprehensive JSDoc.
 *
 * @module backend/agentos/core/llm/providers/implementations/OllamaProvider
 * @implements {IProvider}
 */

import axios, { AxiosInstance, AxiosError } from 'axios';
import {
  IProvider,
  ChatMessage,
  MessageContentPart,
  ModelCompletionOptions,
  ModelCompletionResponse,
  ModelInfo,
  ModelUsage,
  ProviderEmbeddingOptions,
  ProviderEmbeddingResponse,
  EmbeddingObject,
} from '../IProvider';
import { requestedModel, responseModel } from '../responseModel';
import { cutStreamError, untilReadFails } from '../stream-ending.js';
import { isReadableStream, maskCutSecretTail, parseErrorBody, readErrorStream } from '../stream-error-body.js';
import { baseUrlCredentials, maskStrings, redactUrlSecrets } from '../url-secrets.js';
import { stripForeignVendorParams } from '../openrouter-only-params';
import { OllamaProviderError } from '../errors/OllamaProviderError';
import { createContentSafeConsole } from '../../../logging/contentSafeConsole.js';

/** This module's fixed diagnostic origin; no runtime name enters telemetry. */
const console = createContentSafeConsole('ollama_provider');

/**
 * Configuration specific to the OllamaProvider.
 */
export interface OllamaProviderConfig {
  /**
   * The base URL of the Ollama API.
   * Accepts both `baseURL` and `baseUrl` for compatibility.
   * @example "http://localhost:11434" (Ollama's default)
   */
  baseURL?: string;
  /** Alias for baseURL (camelCase variant accepted by callers). */
  baseUrl?: string;
  /**
   * Default model ID to use if not specified in a request (e.g., "llama3:latest").
   * This model must be available in the connected Ollama instance.
   */
  defaultModelId?: string;
  /**
   * Timeout for API requests to Ollama in milliseconds.
   * @default 60000 (60 seconds)
   */
  requestTimeout?: number;
  /**
   * Optional API key if the Ollama instance is secured (not common for local instances).
   * Currently, Ollama itself does not use API keys for authentication.
   */
  apiKey?: string;
}

// --- Ollama Specific API Types ---

/**
 * Represents the structure of a chat message as expected by Ollama's /api/chat.
 * Ollama supports tool calling since v0.3 (mid-2024) for compatible models
 * (qwen2.5, qwen3, llama3.1+, mistral, command-r+, etc.).
 */
interface OllamaChatMessage {
  role: ChatMessage['role'];
  content: string;
  images?: string[]; // Base64 encoded images, if the model supports vision
  /** Tool calls requested by the assistant (present on assistant messages). */
  tool_calls?: Array<{
    id?: string;
    type?: 'function';
    function: {
      name: string;
      arguments: Record<string, unknown> | string;
    };
  }>;
}

/**
 * Represents the response structure from Ollama's /api/chat endpoint (non-streaming and streaming chunks).
 */
interface OllamaChatResponseChunk {
  model: string;
  /** Why the answer ended, on the line marked done: `stop`, or `length` at the output cap. */
  done_reason?: string;
  created_at: string;
  message?: {
    role: ChatMessage['role'];
    content: string;
    /** Tool calls returned by Ollama for tool-capable models. */
    tool_calls?: Array<{
      id?: string;
      type?: 'function';
      function: {
        name: string;
        /** Ollama returns arguments as an object (not a JSON string like OpenAI). */
        arguments: Record<string, unknown> | string;
      };
    }>;
  };
  done: boolean;
  total_duration?: number;
  load_duration?: number;
  prompt_eval_count?: number;
  prompt_eval_duration?: number;
  eval_count?: number;
  eval_duration?: number;
  error?: string;
}

const extractErrorMessage = (data: unknown): string | undefined => {
  if (!data || typeof data !== 'object') {
    return undefined;
  }
  const candidate = (data as { error?: unknown }).error;
  return typeof candidate === 'string' ? candidate : undefined;
};

/**
 * What a failed answer's body says. Ollama gives a string; a proxy in front of it can put the message inside an error
 * object, or answer with an HTML page, which says nothing the status does not.
 */
function errorMessageOf(data: unknown): string | undefined {
  if (typeof data === 'string') return /^\s*(<|$)/.test(data) ? undefined : data;
  const nested = (data as { error?: { message?: unknown } } | undefined)?.error?.message;
  return typeof nested === 'string' ? nested : extractErrorMessage(data);
}

/**
 * Represents the request structure for Ollama's /api/embeddings endpoint.
 */
interface OllamaEmbeddingRequest {
  model: string;
  prompt: string; // Ollama takes a single text prompt for embedding
  options?: Record<string, unknown>; // Model-specific options
}

/**
 * Represents the response structure from Ollama's /api/embeddings endpoint.
 */
interface OllamaEmbeddingResponse {
  embedding: number[];
  // Ollama currently does not provide usage tokens for embeddings.
}

type TextContentPart = Extract<MessageContentPart, { type: 'text' }>;
type ImageUrlContentPart = Extract<MessageContentPart, { type: 'image_url' }>;

const isTextContentPart = (part: MessageContentPart): part is TextContentPart =>
  part.type === 'text' && typeof (part as Record<string, unknown>).text === 'string';

const isImageUrlContentPart = (part: MessageContentPart): part is ImageUrlContentPart =>
  part.type === 'image_url'
  && typeof (part as Record<string, unknown>).image_url === 'object'
  && part.image_url !== null
  && typeof part.image_url.url === 'string';

/** The bytes of a percent-encoded payload: `%XX` is one byte, any other character its UTF-8 bytes. */
const percentDecodeBytes = (payload: string): Buffer => {
  const text = Buffer.from(payload, 'utf8');
  const out = Buffer.allocUnsafe(text.length);
  const hex = (byte: number): number =>
    byte >= 0x30 && byte <= 0x39 ? byte - 0x30
      : byte >= 0x41 && byte <= 0x46 ? byte - 0x37
        : byte >= 0x61 && byte <= 0x66 ? byte - 0x57
          : -1;
  let length = 0;
  for (let i = 0; i < text.length; i += 1) {
    const high = text[i] === 0x25 && i + 2 < text.length ? hex(text[i + 1]) : -1;
    const low = high >= 0 ? hex(text[i + 2]) : -1;
    if (low >= 0) {
      out[length] = high * 16 + low;
      i += 2;
    } else {
      out[length] = text[i];
    }
    length += 1;
  }
  return out.subarray(0, length);
};

/**
 * The base64 of a data URL's image, for Ollama's `images`, which takes
 * base64 only, or `null` for anything that is not a data URL holding data.
 * Read as WHATWG Fetch reads a data URL
 * (https://fetch.spec.whatwg.org/#data-url-processor): tabs and line breaks
 * are dropped, a `#` fragment is not part of the data, the text before the
 * first comma marks base64 when it ends in `;base64` (spaces allowed around
 * it), and the payload is percent-decoded first. A data URL that is not
 * base64 is percent-decoded and re-encoded. Each step is linear in the URL's
 * length.
 */
const extractBase64ImagePayload = (url: string): string | null => {
  const whole = url.trim().replace(/[\t\n\r]/g, '');
  // The URL parser takes everything from the first '#' as the fragment, which
  // the data URL processor leaves out.
  const hash = whole.indexOf('#');
  const text = hash === -1 ? whole : whole.slice(0, hash);
  const comma = text.indexOf(',');
  if (!/^data:/i.test(text) || comma === -1) return null;
  const payload = text.slice(comma + 1);
  const base64 = /; *base64 *$/i.test(text.slice(5, comma))
    ? (payload.includes('%') ? percentDecodeBytes(payload).toString('latin1') : payload).replace(/[\t\n\f\r ]+/g, '')
    : percentDecodeBytes(payload).toString('base64');
  return base64.length > 0 ? base64 : null;
};

/**
 * Represents a model listed by Ollama's /api/tags endpoint.
 */
interface OllamaModelTag {
  name: string; // Full model name including tag, e.g., "llama3:8b"
  model: string; // Base model name, e.g., "llama3"
  modified_at: string;
  size: number; // Size in bytes
  digest: string;
  _details?: {
    parent_model: string;
    format: string;
    family: string;
    families: string[] | null;
    parameter_size: string; // e.g., "8B"
    quantization_level: string; // e.g., "Q4_0"
  };
}

/**
 * Represents the response from Ollama's /api/tags endpoint.
 */
interface OllamaListTagsResponse {
  models: OllamaModelTag[];
}


/**
 * @class OllamaProvider
 * @implements {IProvider}
 * Provides an interface to locally hosted LLMs through an Ollama instance.
 * It handles API requests for chat completions, streaming, embeddings, and model listing.
 */
export class OllamaProvider implements IProvider {
  /** @inheritdoc */
  public readonly providerId: string = 'ollama';
  /** @inheritdoc */
  public isInitialized: boolean = false;
  /** @inheritdoc */
  public defaultModelId?: string;

  private config!: OllamaProviderConfig;
  private client!: AxiosInstance;

  /**
   * Creates an instance of OllamaProvider.
   * The provider must be initialized using `initialize()` before use.
   */
  constructor() {}

  /** @inheritdoc */
  public async initialize(config: OllamaProviderConfig): Promise<void> {
    // Normalize: accept both baseURL and baseUrl (camelCase variant from callers)
    const resolvedBaseURL = config.baseURL || config.baseUrl;
    if (!resolvedBaseURL) {
      throw new OllamaProviderError(
        'Ollama baseURL is required for initialization.',
        'INIT_FAILED_MISSING_BASEURL'
      );
    }
    // Strip /v1 suffix if present — callers may pass the OpenAI-compatible URL,
    // but OllamaProvider uses the native Ollama API (/api/tags, /api/generate).
    const normalizedBaseURL = resolvedBaseURL.replace(/\/v1\/?$/, '');
    this.config = {
      requestTimeout: 60000, // Default 60 seconds
      ...config,
      baseURL: normalizedBaseURL,
    };
    this.defaultModelId = config.defaultModelId;

    this.client = axios.create({
      baseURL: normalizedBaseURL.endsWith('/api') ? normalizedBaseURL : `${normalizedBaseURL}/api`,
      timeout: this.config.requestTimeout,
      headers: {
        'Content-Type': 'application/json',
        // Ollama typically does not require an API key for local instances.
        // If a proxy in front of Ollama needs one, it could be added here via config.apiKey.
        ...(this.config.apiKey ? { 'Authorization': `Bearer ${this.config.apiKey}` } : {}),
      },
    });

    try {
      // Verify connection — Ollama's root endpoint (/) returns "Ollama is running".
      // We use the raw baseURL (not /api) since /api/ returns 404.
      await axios.get(normalizedBaseURL);
      this.isInitialized = true;
      console.log('OllamaProvider initialized successfully.');
    } catch (error: unknown) {
      this.isInitialized = false;
      const axiosError = error as AxiosError;
      const _details = {
        baseURL: this.redact(this.client.defaults.baseURL ?? normalizedBaseURL),
        status: axiosError.response?.status,
        data: this.redactResponseData(axiosError.response?.data),
      };
      throw new OllamaProviderError(
        `OllamaProvider initialization failed: Could not connect to Ollama at ${_details.baseURL}. Ensure Ollama is running and accessible. Error: ${this.redact(axiosError.message)}`,
        'INITIALIZATION_FAILED',
        axiosError.response?.status,
        _details
      );
    }
  }

  /** A proxy can echo the credentials in its URL or its optional bearer token. */
  private redact(text: string): string {
    return redactUrlSecrets(text, this.config.baseURL, [this.config.apiKey]);
  }

  /** A failed answer's body as an error keeps it: masked. */
  private redactResponseData(data: unknown): unknown {
    return maskStrings(data, (text) => this.redact(text));
  }

  /**
   * Ensures the provider is initialized.
   * @private
   * @throws {OllamaProviderError} If not initialized.
   */
  private ensureInitialized(): void {
    if (!this.isInitialized) {
      throw new OllamaProviderError(
        'OllamaProvider is not initialized. Call initialize() first.',
        'PROVIDER_NOT_INITIALIZED'
      );
    }
  }

  /**
   * Transforms standard ChatMessage array to Ollama's expected format.
   * @private
   */
  private mapToOllamaMessages(messages: ChatMessage[]): OllamaChatMessage[] {
    return messages.map(msg => {
      // Handle tool role messages (tool execution results)
      if (msg.role === 'tool') {
        const content = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '');
        return { role: 'tool' as const, content };
      }

      // Handle assistant messages with tool_calls
      if (msg.role === 'assistant' && msg.tool_calls?.length) {
        const ollamaMsg: OllamaChatMessage = {
          role: 'assistant',
          content: typeof msg.content === 'string' ? msg.content : (msg.content ? JSON.stringify(msg.content) : ''),
          tool_calls: msg.tool_calls.map(tc => ({
            id: tc.id,
            type: tc.type,
            function: {
              name: tc.function.name,
              // Ollama expects arguments as an object; OpenAI sends them as a JSON string
              arguments: typeof tc.function.arguments === 'string'
                ? (() => { try { return JSON.parse(tc.function.arguments); } catch { return tc.function.arguments; } })()
                : tc.function.arguments,
            },
          })),
        };
        return ollamaMsg;
      }

      if (typeof msg.content !== 'string') {
        if (Array.isArray(msg.content)) {
          const textContent = msg.content
            .filter(isTextContentPart)
            .map((part) => part.text.trim())
            .filter(Boolean)
            .join('\n');
          // Ollama takes images as base64 and fetches nothing: an image it
          // cannot be sent is refused, not dropped, which would leave the
          // model answering about an image it never saw.
          const images = msg.content.filter(isImageUrlContentPart).map((part) => {
            const payload = extractBase64ImagePayload(part.image_url.url);
            if (payload === null) {
              throw new OllamaProviderError(
                'Ollama takes an image as base64 data and does not fetch URLs: pass this image as a data URL.',
                'IMAGE_URL_NOT_SUPPORTED',
                400,
              );
            }
            return payload;
          });

          // The text, or with none the parts that are neither text nor an
          // image (such as the tool_result blocks PromptEngine writes) as
          // JSON, as before; an image-only message has empty text, rather
          // than its data URLs as JSON text.
          const otherParts = msg.content.filter((part) => !isTextContentPart(part) && !isImageUrlContentPart(part));
          return {
            role: msg.role,
            content: textContent || (otherParts.length > 0 ? JSON.stringify(otherParts) : ''),
            ...(images.length > 0 ? { images } : {}),
          };
        }
        return { role: msg.role, content: JSON.stringify(msg.content) };
      }
      return {
        role: msg.role,
        content: msg.content,
      };
    });
  }

  /** @inheritdoc */
  public async generateCompletion(
    modelId: string,
    messages: ChatMessage[],
    options: ModelCompletionOptions
  ): Promise<ModelCompletionResponse> {
    this.ensureInitialized();
    const ollamaMessages = this.mapToOllamaMessages(messages);

    // Build tools array for Ollama (OpenAI-compatible format)
    const ollamaTools = this.mapToolsForOllama(options.tools);

    const payload: Record<string, unknown> = {
      model: modelId,
      messages: ollamaMessages,
      stream: false,
      options: {
        ...(options.temperature !== undefined && { temperature: options.temperature }),
        ...(options.topP !== undefined && { top_p: options.topP }),
        ...(options.maxTokens !== undefined && { num_predict: options.maxTokens }),
        ...(options.presencePenalty !== undefined && { presence_penalty: options.presencePenalty }),
        ...(options.frequencyPenalty !== undefined && { frequency_penalty: options.frequencyPenalty }),
        ...(options.stopSequences !== undefined && { stop: options.stopSequences }),
        // OpenRouter routing controls and Gemini request fields never reach Ollama's options bag.
        ...(stripForeignVendorParams(options.customModelParams) || {}),
      },
      format: options.responseFormat?.type === 'json_object' ? 'json' : undefined,
      ...(ollamaTools.length > 0 && { tools: ollamaTools }),
    };

    // A call whose signal has already aborted sends nothing.
    if (options.abortSignal?.aborted) {
      throw new OllamaProviderError('Request aborted by caller.', 'REQUEST_ABORTED');
    }
    try {
      // CR8: honor a per-call requestTimeout override over the client default. The caller's signal ends the
      // request in flight: axios rejects with a CanceledError at the abort.
      const response = await this.client.post('/chat', payload, {
        timeout: options.requestTimeout ?? this.config.requestTimeout,
        ...(options.abortSignal ? { signal: options.abortSignal } : {}),
      });
      const data = response.data as OllamaChatResponseChunk;

      if (data.error) {
        throw new OllamaProviderError(
            `Ollama API error for model ${modelId}: ${errorMessageOf(data) ?? 'no message'}`,
            'API_ERROR',
            response.status,
            data
        );
      }

      const promptTokens = data.prompt_eval_count || 0;
      const completionTokens = data.eval_count || 0;
      const usage: ModelUsage = {
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
        costUSD: 0,
      };

      // Normalize tool_calls: Ollama returns arguments as objects, IProvider expects JSON strings
      const normalizedToolCalls = this.normalizeToolCalls(data.message?.tool_calls);
      const hasToolCalls = normalizedToolCalls.length > 0;

      return {
        id: `ollama-${modelId}-${Date.now()}`,
        object: 'chat.completion',
        created: data.created_at ? new Date(data.created_at).getTime() / 1000 : Math.floor(Date.now() / 1000),
        ...responseModel(data.model, modelId),
        choices: data.message ? [{
          index: 0,
          message: {
            role: data.message.role,
            content: data.message.content,
            ...(hasToolCalls && { tool_calls: normalizedToolCalls }),
          },
          // `done_reason` is `length` when the output cap (`num_predict`) cut the answer.
          finishReason: hasToolCalls ? 'tool_calls' : (data.done && data.done_reason !== 'length' ? 'stop' : 'length'),
        }] : [],
        usage,
      };
    } catch (error: unknown) {
      if (options.abortSignal?.aborted) {
        throw new OllamaProviderError('Request aborted by caller.', 'REQUEST_ABORTED');
      }
      const axiosError = error as AxiosError;
      const status = axiosError.response?.status;
      const errorData = axiosError.response?.data;
      const message = errorMessageOf(errorData) || axiosError.message || 'Unknown Ollama API error';
      // The details name the request and never hold it: an error is logged and passed on, and the request is the
      // whole conversation.
      throw new OllamaProviderError(
        this.redact(message),
        'API_REQUEST_FAILED',
        status,
        { requestEndpoint: '/chat', modelId, responseData: this.redactResponseData(errorData) }
      );
    }
  }

  /** @inheritdoc */
  public async *generateCompletionStream(
    modelId: string,
    messages: ChatMessage[],
    options: ModelCompletionOptions
  ): AsyncGenerator<ModelCompletionResponse, void, undefined> {
    this.ensureInitialized();
    const ollamaMessages = this.mapToOllamaMessages(messages);
    const ollamaTools = this.mapToolsForOllama(options.tools);

    const payload: Record<string, unknown> = {
      model: modelId,
      messages: ollamaMessages,
      stream: true,
      options: {
        ...(options.temperature !== undefined && { temperature: options.temperature }),
        ...(options.topP !== undefined && { top_p: options.topP }),
        ...(options.maxTokens !== undefined && { num_predict: options.maxTokens }),
        ...(options.presencePenalty !== undefined && { presence_penalty: options.presencePenalty }),
        ...(options.frequencyPenalty !== undefined && { frequency_penalty: options.frequencyPenalty }),
        ...(options.stopSequences !== undefined && { stop: options.stopSequences }),
        // OpenRouter routing controls and Gemini request fields never reach Ollama's options bag.
        ...(stripForeignVendorParams(options.customModelParams) || {}),
      },
      format: options.responseFormat?.type === 'json_object' ? 'json' : undefined,
      ...(ollamaTools.length > 0 && { tools: ollamaTools }),
    };

    const abortSignal = options.abortSignal;
    if (abortSignal?.aborted) {
      // The caller aborted before the call: no request is sent.
      yield { id: `ollama-abort-${Date.now()}`, object: 'chat.completion.chunk', created: Math.floor(Date.now()/1000), modelId, choices: [], error: { message: 'Stream aborted prior to first chunk', type: 'abort' }, isFinal: true };
      return;
    }

    let responseStream;
    try {
      // CR8: honor a per-call requestTimeout override over the client default. The caller's signal ends the
      // request in flight while it waits for the headers, and errors the body once it is open.
      responseStream = await this.client.post('/chat', payload, {
        responseType: 'stream',
        timeout: options.requestTimeout ?? this.config.requestTimeout,
        ...(abortSignal ? { signal: abortSignal } : {}),
      });
    } catch (error: unknown) {
      const axiosError = error as AxiosError;
      let errorData = axiosError.response?.data;
      // Axios returns the live response here. Release it even when the caller stops the read.
      if (isReadableStream(errorData)) {
        const { text, complete } = await readErrorStream(errorData, abortSignal);
        const secrets = [this.config.apiKey ?? '', baseUrlCredentials(this.config.baseURL) ?? ''];
        errorData = parseErrorBody(complete ? text : maskCutSecretTail(this.redact(text), secrets));
      }
      if (abortSignal?.aborted) {
        yield { id: `ollama-abort-${Date.now()}`, object: 'chat.completion.chunk', created: Math.floor(Date.now()/1000), modelId, choices: [], error: { message: 'Stream aborted prior to first chunk', type: 'abort' }, isFinal: true };
        return;
      }
      const status = axiosError.response?.status;
      const message = errorMessageOf(errorData) || axiosError.message || 'Failed to connect to Ollama stream.';
      throw new OllamaProviderError(
        this.redact(message),
        'STREAM_CONNECTION_FAILED',
        status,
        { requestEndpoint: '/chat', modelId, responseData: this.redactResponseData(errorData) }
      );
    }

    const stream = responseStream.data as NodeJS.ReadableStream & { destroy?: () => void };
    let accumulatedContent = "";
    const accumulatedToolCalls: ChatMessage['tool_calls'] & Array<any> = [];
    let finalUsage: ModelUsage | undefined;
    let responseId = `ollama-stream-${modelId}-${Date.now()}`;

    if (abortSignal?.aborted) {
      // The response is already open and nothing below reads it, so it is closed here.
      stream?.destroy?.();
      yield { id: `ollama-abort-${Date.now()}`, object: 'chat.completion.chunk', created: Math.floor(Date.now()/1000), modelId, choices: [], error: { message: 'Stream aborted prior to first chunk', type: 'abort' }, isFinal: true };
      return;
    }
    const abortHandler = () => {
      // We rely on loop check to emit final chunk; no direct stream destroy to keep portability.
    };
    abortSignal?.addEventListener('abort', abortHandler, { once: true });

    // Network chunks can split both JSON lines and UTF-8 code points.
    async function* readJsonLines(): AsyncGenerator<string> {
      const decoder = new TextDecoder();
      let remainder = '';
      for await (const chunk of stream) {
        if (abortSignal?.aborted) {
          yield ''; // Let the consumer emit its terminal abort chunk.
          return;
        }
        remainder += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
        const lines = remainder.split('\n');
        remainder = lines.pop() ?? '';
        for (const line of lines) {
          if (line.trim()) yield line;
        }
      }
      remainder += decoder.decode();
      if (abortSignal?.aborted) yield '';
      else if (remainder.trim()) yield remainder;
    }

    // A read that failed mid-body (a dropped connection) ends the loop as a body that ends there does.
    const reading: { failure?: Error } = {};
    try {
      for await (const jsonObjStr of untilReadFails(readJsonLines(), reading)) {
        if (abortSignal?.aborted) {
          yield { id: `ollama-abort-${Date.now()}`, object: 'chat.completion.chunk', created: Math.floor(Date.now()/1000), modelId, choices: [], error: { message: 'Stream aborted by caller', type: 'abort' }, isFinal: true };
          return;
        }
        try {
          const parsedChunk = JSON.parse(jsonObjStr) as OllamaChatResponseChunk;
          responseId = `ollama-stream-${parsedChunk.model || modelId}-${new Date(parsedChunk.created_at).getTime()}`;

          if (parsedChunk.error) {
              yield {
                  id: responseId, object: 'chat.completion.chunk', created: new Date(parsedChunk.created_at).getTime()/1000,
                  ...responseModel(parsedChunk.model, modelId), choices: [], isFinal: true,
                  error: { message: this.redact(errorMessageOf(parsedChunk) || 'Unknown Ollama API error'), type: 'ollama_api_error' }
              };
              return; // Terminate stream on error
          }

          const deltaContent = parsedChunk.message?.content || "";
          if (deltaContent) accumulatedContent += deltaContent;

          // Handle tool_calls in stream chunks
          const chunkToolCalls = parsedChunk.message?.tool_calls;
          const normalizedChunkToolCalls = this.normalizeToolCalls(chunkToolCalls);
          const hasChunkToolCalls = normalizedChunkToolCalls.length > 0;
          if (hasChunkToolCalls) {
            accumulatedToolCalls.push(...normalizedChunkToolCalls);
          }

          const isFinalChunk = parsedChunk.done;
          if (isFinalChunk) {
            const promptTokens = parsedChunk.prompt_eval_count || 0;
            const completionTokens = parsedChunk.eval_count || 0;
            finalUsage = {
              promptTokens,
              completionTokens,
              totalTokens: promptTokens + completionTokens,
              costUSD: 0,
            };
          }

          const hasAnyToolCalls = accumulatedToolCalls.length > 0;

          yield {
            id: responseId,
            object: 'chat.completion.chunk',
            created: new Date(parsedChunk.created_at).getTime() / 1000,
            ...responseModel(parsedChunk.model, modelId),
            choices: parsedChunk.message ? [{
              index: 0,
              message: {
                role: parsedChunk.message.role || 'assistant',
                content: accumulatedContent,
                ...(isFinalChunk && hasAnyToolCalls && { tool_calls: accumulatedToolCalls }),
              },
              finishReason: isFinalChunk ? (hasAnyToolCalls ? 'tool_calls' : parsedChunk.done_reason === 'length' ? 'length' : 'stop') : null,
            }] : [],
            responseTextDelta: deltaContent,
            isFinal: isFinalChunk,
            usage: isFinalChunk ? finalUsage : undefined,
          };

          if (isFinalChunk) return;
        } catch {
          console.warn('OllamaProvider: Could not parse stream chunk JSON:', {
            eventBytes: new TextEncoder().encode(jsonObjStr).byteLength,
            error: 'Invalid stream JSON.',
          });
          // Optionally yield an error chunk or decide to continue
        }
      }
      // The request carries the caller's signal, so an abort errors the body's read: a body that stalled ends here
      // with the terminal abort chunk, not a stream error.
      if (abortSignal?.aborted) {
        yield { id: `ollama-abort-${Date.now()}`, object: 'chat.completion.chunk', created: Math.floor(Date.now()/1000), modelId, choices: [], error: { message: 'Stream aborted by caller', type: 'abort' }, isFinal: true };
        return;
      }
      // The line marked done ends an answer and returns above: this body stopped before it.
      yield {
        id: responseId, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000),
        ...requestedModel(modelId), choices: [], isFinal: true,
        error: cutStreamError('Ollama', reading.failure?.message),
      };
    } finally {
      stream?.destroy?.();
      abortSignal?.removeEventListener('abort', abortHandler);
    }
  }

  /** @inheritdoc */
  public async generateEmbeddings(
    modelId: string,
    texts: string[],
    options?: ProviderEmbeddingOptions
  ): Promise<ProviderEmbeddingResponse> {
    this.ensureInitialized();
    if (!texts || texts.length === 0) {
      throw new OllamaProviderError('Input texts array cannot be empty for embeddings.', 'EMBEDDING_NO_INPUT');
    }
    // Ollama's /api/embeddings endpoint currently takes one prompt (text) at a time.
    // We need to batch these requests if multiple texts are provided.
    const embeddingsData: EmbeddingObject[] = [];
    const totalPromptTokens = 0; // Ollama doesn't provide token counts for embeddings yet.

    for (let i = 0; i < texts.length; i++) {
      const text = texts[i];
      const payload: OllamaEmbeddingRequest = {
        model: modelId,
        prompt: text,
        // Pass through custom model options minus OpenRouter routing controls and Gemini request fields.
        options: stripForeignVendorParams(options?.customModelParams),
      };

      // The call's signal ends the request in flight, and no text is sent after it.
      if (options?.abortSignal?.aborted) {
        throw new OllamaProviderError('Request aborted by caller.', 'REQUEST_ABORTED');
      }
      try {
        const response = await this.client.post(
          '/embeddings',
          payload,
          options?.abortSignal ? { signal: options.abortSignal } : undefined,
        );
        const embeddingResponse = response.data as OllamaEmbeddingResponse;
        embeddingsData.push({
          object: 'embedding',
          embedding: embeddingResponse.embedding,
          index: i,
        });
        // totalPromptTokens += calculate_tokens_for(text); // Hypothetical token calculation
      } catch (error: unknown) {
        if (options?.abortSignal?.aborted) {
          throw new OllamaProviderError('Request aborted by caller.', 'REQUEST_ABORTED');
        }
        const axiosError = error as AxiosError;
        const status = axiosError.response?.status;
        const errorData = axiosError.response?.data;
        const message =
          errorMessageOf(errorData) || axiosError.message || `Failed to generate embedding for text index ${i}`;
        throw new OllamaProviderError(
          this.redact(message),
          'EMBEDDING_FAILED',
          status,
          { requestEndpoint: '/embeddings', modelId, textIndex: i, responseData: this.redactResponseData(errorData) }
        );
      }
    }

    return {
      object: 'list',
      data: embeddingsData,
      model: modelId,
      usage: {
        prompt_tokens: totalPromptTokens, // This will be 0 until Ollama provides this info or we add local tokenization
        total_tokens: totalPromptTokens,
        costUSD: 0, // Local embeddings
      },
    };
  }

  /** @inheritdoc */
  public async listAvailableModels(filter?: { capability?: string }): Promise<ModelInfo[]> {
    this.ensureInitialized();
    try {
      const response = await this.client.get('/tags');
      const apiModels = (response.data as OllamaListTagsResponse).models;

      const modelInfos: ModelInfo[] = apiModels.map((model: OllamaModelTag) => {
        const capabilities: ModelInfo['capabilities'] = ['chat', 'completion'];
        if (model._details?.families?.includes('clip') || model.name.includes('llava') || model.name.includes('bakllava')) {
            capabilities.push('vision_input');
        }

        // Tool calling support — Ollama supports tools for most modern chat models.
        // Models that support tool calling include qwen2.5+, qwen3, llama3.1+, mistral,
        // command-r+, phi3+, granite3, firefunction, hermes, etc.
        // We add tool_use for all chat models; Ollama gracefully ignores tools for
        // models that don't support them.
        capabilities.push('tool_use');

        let contextWindow: number | undefined = 4096;
        const family = model._details?.family?.toLowerCase();
        const paramSize = model._details?.parameter_size?.toLowerCase();

        if (family) {
            if (family.includes("qwen3") || family.includes("qwen2.5")) contextWindow = 32768;
            else if (family.includes("qwen2")) contextWindow = 32768;
            else if (family.includes("llama3") || family.includes("llama-3")) contextWindow = 8192;
            else if (family.includes("llama2") || family.includes("llama-2")) contextWindow = 4096;
            else if (family.includes("codellama")) contextWindow = 16000;
            else if (family.includes("mistral") && (paramSize?.includes("7b") || paramSize?.includes("8x7b"))) contextWindow = 32768;
            else if (family.includes("phi4") || family.includes("phi-4")) contextWindow = 16384;
            else if (family.includes("phi3") || family.includes("phi-3")) {
                if (paramSize?.includes("mini") && (paramSize?.includes("128k") || model.name.includes("128k"))) contextWindow = 131072;
                else if (paramSize?.includes("mini") && (paramSize?.includes("4k") || model.name.includes("4k"))) contextWindow = 4096;
                else if (paramSize?.includes("small")) contextWindow = 8192;
                else if (paramSize?.includes("medium")) contextWindow = 131072;
            }
            else if (family.includes("gemma2") || family.includes("gemma-2")) contextWindow = 8192;
            else if (family.includes("command-r")) contextWindow = 131072;
        }


        return {
          modelId: model.name, // e.g., "llama3:latest", "mistral:7b-instruct-q4_0"
          providerId: this.providerId,
          displayName: model.name,
          description: `Ollama model: ${model._details?.family || model.model} (${model._details?.parameter_size || 'size unknown'}), Format: ${model._details?.format || 'unknown'}`,
          capabilities,
          contextWindowSize: contextWindow,
          // Output/Input token limits are often the same as context window for Ollama models.
          // Pricing is not applicable for local Ollama models.
          pricePer1MTokensInput: 0,
          pricePer1MTokensOutput: 0,
          supportsStreaming: true, // Most Ollama chat models support streaming
          lastUpdated: model.modified_at,
          status: 'active',
        };
      });

      if (filter?.capability) {
        return modelInfos.filter(m => m.capabilities.includes(filter.capability!));
      }
      return modelInfos;

    } catch (error: unknown) {
      const axiosError = error as AxiosError;
      const status = axiosError.response?.status;
      throw new OllamaProviderError(
        `Failed to list available Ollama models: ${axiosError.message}`,
        'LIST_MODELS_FAILED',
        status,
        axiosError.response?.data
      );
    }
  }

  /** @inheritdoc */
  public async getModelInfo(modelId: string): Promise<ModelInfo | undefined> {
    this.ensureInitialized();
    // Ollama's /api/show endpoint provides detailed info for a specific model
    try {
      const response = await this.client.post('/show', { name: modelId });
      const detailedInfo = response.data as { modelfile?: string; parameters?: string; template?: string; _details?: any };
      // Note: detailedInfo._details is available but not currently used; future versions may enrich ModelInfo with it.

      // Attempt to map this to ModelInfo, might need more robust parsing
      const models = await this.listAvailableModels(); // Get the base info
      const baseInfo = models.find(m => m.modelId === modelId);
      if (!baseInfo) return undefined;

      // Enrich with _details from /show if possible
      // For example, extract more specific parameter_size, quantization etc. from _details if not already in baseInfo.description
      // This is highly dependent on the output of /api/show for the specific model.
      // As a simple step, we'll return the info from listAvailableModels as it's more standardized.
      // A more advanced version would merge data from /show into the ModelInfo.
      return {
          ...baseInfo,
          description: `${baseInfo.description}. Parameters: ${detailedInfo.parameters?.split('\n').filter(Boolean).join(', ') || 'N/A'}`
      };

    } catch (error: unknown) {
      const axiosError = error as AxiosError;
      if (axiosError.response?.status === 404) {
        return undefined; // Model not found
      }
      throw new OllamaProviderError(
        `Failed to get info for Ollama model '${modelId}': ${axiosError.message}`,
        'GET_MODEL_INFO_FAILED',
        axiosError.response?.status,
        axiosError.response?.data
      );
    }
  }

  /** @inheritdoc */
  public async checkHealth(): Promise<{ isHealthy: boolean; _details?: unknown }> {
    this.ensureInitialized(); // Ensures client is created
    try {
      const response = await this.client.get('/'); // Check base Ollama endpoint
      // Ollama returns "Ollama is running" with a 200 OK on its root path.
      if (response.status === 200 && typeof response.data === 'string' && response.data.includes("Ollama is running")) {
        return { isHealthy: true, _details: { message: response.data } };
      }
      return { isHealthy: false, _details: { status: response.status, data: response.data } };
    } catch (error: unknown) {
      const axiosError = error as AxiosError;
      return {
        isHealthy: false,
        _details: {
          message: `Ollama health check failed: ${axiosError.message}`,
          status: axiosError.response?.status,
          data: axiosError.response?.data,
        },
      };
    }
  }

  // --------------------------------------------------------------------------
  // Tool calling helpers
  // --------------------------------------------------------------------------

  /**
   * Convert AgentOS tool definitions to Ollama's expected format.
   * Ollama uses the same schema as OpenAI: { type: 'function', function: { name, description, parameters } }
   */
  private mapToolsForOllama(tools?: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
    if (!tools || tools.length === 0) return [];
    return tools.filter(t => {
      // Accept both { type: 'function', function: { name, ... } } and { name, description, inputSchema }
      const fn = (t as any)?.function;
      return fn?.name || (t as any)?.name;
    }).map(t => {
      const fn = (t as any)?.function;
      if (fn?.name) return t; // Already in OpenAI format
      // Convert from AgentOS ITool format
      return {
        type: 'function',
        function: {
          name: (t as any).name,
          description: (t as any).description ?? '',
          parameters: (t as any).inputSchema ?? (t as any).parameters ?? { type: 'object' },
        },
      };
    });
  }

  /**
   * Normalize Ollama tool_calls to IProvider ChatMessage format.
   * Ollama returns arguments as objects; IProvider expects JSON strings with stable IDs.
   */
  private normalizeToolCalls(
    toolCalls?: Array<{ id?: string; type?: string; function: { name: string; arguments: Record<string, unknown> | string } }>,
  ): NonNullable<ChatMessage['tool_calls']> {
    if (!toolCalls || !Array.isArray(toolCalls) || toolCalls.length === 0) return [];
    let callIndex = 0;
    return toolCalls.map(tc => {
      const args = tc.function?.arguments;
      return {
        id: tc.id || `call_ollama_${Date.now()}_${callIndex++}`,
        type: 'function' as const,
        function: {
          name: tc.function?.name || 'unknown',
          arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}),
        },
      };
    });
  }

  /** @inheritdoc */
  public async shutdown(): Promise<void> {
    this.isInitialized = false;
    console.log('OllamaProvider shutdown complete.');
  }
}
