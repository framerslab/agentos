/**
 * @file probeProviderKey.ts
 * Whether one API key works: the billing probe its provider's key pool sends,
 * read as a state a health check can act on.
 *
 * The key pool takes a key out when an answer says it is unpaid, revoked or
 * throttled, and brings it back once a probe passes. `probeProviderKey()`
 * sends that same probe with a key of the caller's, the smallest billable
 * request of the provider (a models list can answer 200 with no credit left),
 * and reads the answer through `classifyKeyFailure()`:
 *
 * | State | The answer |
 * |---|---|
 * | `ok` | 2xx |
 * | `exhausted` | `billing`: no credit left, or a spend limit reached |
 * | `invalid` | `auth`: a bad, revoked or expired key |
 * | `throttled` | `quota`: a rate limit |
 * | `unknown` | anything else, or no answer |
 *
 * @example
 * ```ts
 * import { probeProviderKey } from '@framers/agentos';
 *
 * const { state, detail } = await probeProviderKey({ provider: 'anthropic', apiKey: process.env.ANTHROPIC_KEY_2! });
 * if (state === 'exhausted') console.warn(`key 2 is out of credit: ${detail}`);
 * ```
 */
import { trimEnd } from '../core/utils/trimCharacters.js';
import { AnthropicProvider } from '../core/llm/providers/implementations/AnthropicProvider.js';
import { GeminiProvider } from '../core/llm/providers/implementations/GeminiProvider.js';
import { OpenAIProvider } from '../core/llm/providers/implementations/OpenAIProvider.js';
import { OpenRouterProvider } from '../core/llm/providers/implementations/OpenRouterProvider.js';
import { RequestyProvider } from '../core/llm/providers/implementations/RequestyProvider.js';
import { MISTRAL_DEFAULT_BASE_URL } from '../core/llm/providers/implementations/MistralProvider.js';
import { VENICE_DEFAULT_BASE_URL } from '../core/llm/providers/implementations/VeniceProvider.js';
import { BF16_DEFAULT_BASE_URL } from '../core/llm/providers/implementations/BF16Provider.js';
import { OPPER_DEFAULT_BASE_URL, refuseInsecureOpperBaseUrl } from '../core/llm/providers/implementations/OpperProvider.js';
import { VOIGHT_DEFAULT_BASE_URL, refuseInsecureVoightBaseUrl } from '../core/llm/providers/implementations/VoightProvider.js';
import { operationIdHeaderNamed, resolveOperationIdHeader } from '../core/llm/providers/implementations/operation-id.js';
import { PROVIDER_DEFAULTS } from './runtime/provider-defaults.js';
import { keyFingerprint } from '../core/providers/ApiKeyPool.js';
import { DEFAULT_KEY_PROBE_TIMEOUT_MS, MAX_KEY_PROBE_TIMEOUT_MS, type KeyProbeAnswer, type KeyProbeOptions } from '../core/providers/keyProbe.js';

/** What a probe found a key to be. */
export type ProviderKeyState = 'ok' | 'exhausted' | 'invalid' | 'throttled' | 'unknown';

/**
 * The providers `probeProviderKey()` has a probe for: every LLM provider that takes an API key, the ones whose key
 * pools probe their failed keys. Groq, Together, Mistral, xAI, Venice, bf16, MiniMax, Opper, Voight and LiteLLM send through an OpenAI-compatible
 * client, and their probe is that client's, sent to their own endpoint.
 */
export const PROBEABLE_KEY_PROVIDERS = [
  'anthropic', 'openai', 'gemini', 'openrouter', 'requesty', 'groq', 'together', 'mistral', 'xai', 'venice', 'bf16', 'minimax', 'opper', 'voight', 'litellm',
] as const;

/** A provider `probeProviderKey()` has a probe for. */
export type ProbeableKeyProvider = (typeof PROBEABLE_KEY_PROVIDERS)[number];

/** Options for {@link probeProviderKey}. */
export interface ProbeProviderKeyOptions {
  /** The provider the key belongs to, one of {@link PROBEABLE_KEY_PROVIDERS}. */
  provider: ProbeableKeyProvider;
  /** One API key, sent as given once trimmed. A comma-separated list is refused: probe each key on its own. */
  apiKey: string;
  /**
   * The model the billable request goes to. Default: Anthropic `claude-haiku-5-5`, Gemini
   * `gemini-3.5-flash-lite`, OpenAI the first GPT chat model `GET /models` lists, else its first o-series model with a
   * price (never a Responses-only one), OpenRouter and Requesty the cheapest chat model their catalog lists with a price
   * above zero, Groq, Together, Mistral, xAI, Venice, bf16, MiniMax, Opper and Voight their default text model (`llama-3.3-70b-versatile`,
   * `meta-llama/Llama-3.3-70B-Instruct-Turbo`, `mistral-large-latest`, `grok-4.20-0309-non-reasoning`, `z-ai-glm-5-3-flash`, `deepseek/deepseek-v4.1-flash-uncensored`, `MiniMax-M3.1-Flash`,
   * `gpt-6.2-sol`, `z-ai/glm-5.4`), LiteLLM the
   * first GPT model the proxy's `GET /models` lists, by the id's last segment (`openai/gpt-4o-mini` counts), else its
   * first model that is not an embedding, speech, image, moderation or rerank model. A model the key may not use
   * answers 403 or 404, which reads as `unknown`, so name one the account can call.
   */
  model?: string;
  /**
   * The provider's API base, as its `baseURL` takes it (`https://api.anthropic.com`, `https://api.openai.com/v1`,
   * `https://generativelanguage.googleapis.com/v1beta`, `https://openrouter.ai/api/v1`, `https://router.requesty.ai/v1`,
   * `https://api.groq.com/openai/v1`, `https://api.together.xyz/v1`, `https://api.mistral.ai/v1`, `https://api.x.ai/v1`,
   * `https://api.venice.ai/api/v1`, `https://api.bf16.ai/v1`, `https://api.minimax.io/v1`, `https://api.opper.ai/v3/compat`,
   * `https://gateway.voight.xyz/v1` are the defaults; LiteLLM's is `http://localhost:4000/v1`, the proxy's own default address, so name the proxy you run). An empty or
   * whitespace-only string is unset. Opper's and Voight's have to be https, or name this machine, as on their providers.
   */
  baseUrl?: string;
  /** How long the probe waits for its answers, in milliseconds, a positive finite number. Default: 10 seconds. */
  timeoutMs?: number;
  /** Ends the probe when it fires; the probe then reports `unknown`. */
  signal?: AbortSignal;
}

/** What {@link probeProviderKey} found. */
export interface ProbeProviderKeyResult {
  /** What the answer says of the key. */
  state: ProviderKeyState;
  /**
   * One line for a person: the state, the HTTP status and the vendor's message (`key rejected (HTTP 401): invalid
   * x-api-key`), or why there was no answer. The key never appears in it; the vendor's text has it replaced with
   * `[key]`, and a failed connection's error has the key and the base URL's credentials replaced with `[redacted]`.
   */
  detail: string;
  /** The provider probed. */
  provider: ProbeableKeyProvider;
  /** The key's fingerprint ({@link keyFingerprint}): which key this was, without the key. */
  fingerprint: string;
  /** The HTTP status of the answer that decided the state; absent when no answer came. */
  httpStatus?: number;
  /** The model the billable request went to; absent when no billable request was sent. */
  model?: string;
  /** The Retry-After the answer sent, in milliseconds (bounded to one hour). */
  retryAfterMs?: number;
}

/**
 * A probe through a fresh OpenAI-compatible client, sent to `defaultBaseURL` unless the caller names a base, with the
 * provider's default text model unless the caller names a model (none for LiteLLM, whose models are the proxy's).
 * With `vendorPinnedModelIds`, a model such as `openai/gpt-5-mini` is probed as `gpt-5-mini` is.
 */
function openAICompatibleProbe(providerId: string, defaultBaseURL: string, vendorPinnedModelIds?: boolean) {
  return (apiKey: string, options: KeyProbeOptions): Promise<KeyProbeAnswer> => {
    const model = options.model ?? PROVIDER_DEFAULTS[providerId]?.text;
    return new OpenAIProvider().probeApiKey(apiKey, {
      ...options,
      baseURL: options.baseURL ?? defaultBaseURL,
      ...(model ? { model } : {}),
    }, vendorPinnedModelIds);
  };
}

/** A LiteLLM proxy's default address, which its probe goes to when the caller names no base. */
const LITELLM_DEFAULT_BASE_URL = 'http://localhost:4000/v1';

/** Model ids a LiteLLM proxy may list that no chat completion can be sent to. */
const NOT_A_CHAT_MODEL = /embed|whisper|tts|dall-e|image|moderation|rerank|audio|transcri/i;

/**
 * The chat model a LiteLLM probe sends its billable request to when the caller names none: from the proxy's
 * `GET /models`, the ids that do not name an embedding, speech, image, moderation or rerank model, and of those the
 * first whose last path segment starts with `gpt-` (a proxy lists `openai/gpt-4o-mini` as often as `gpt-4o-mini`),
 * else the first. Undefined when the list cannot be read or holds no such id; the OpenAI-compatible probe then lists
 * the proxy itself and reports what it was answered. The request carries an operation id under the header
 * `AGENTOS_OPERATION_ID_HEADER` names, as the probe's other requests do.
 *
 * @throws {RangeError} When `AGENTOS_OPERATION_ID_HEADER` names a header the providers refuse, before any request.
 */
async function liteLLMChatModel(apiKey: string, baseURL: string, timeoutMs: number, signal: AbortSignal | undefined): Promise<string | undefined> {
  // Resolved before the request and outside the catch below: a refused name is the host's error, not the key's.
  const operationHeader = resolveOperationIdHeader(undefined);
  const deadline = AbortSignal.timeout(timeoutMs);
  try {
    const response = await fetch(`${baseURL}/models`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}`, ...operationIdHeaderNamed(operationHeader) },
      signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return undefined;
    }
    const listed = ((await response.json()) as { data?: unknown } | null)?.data;
    const ids = Array.isArray(listed)
      ? listed.map((entry: unknown) => (entry as { id?: unknown } | null)?.id).filter((id): id is string => typeof id === 'string' && id !== '')
      : [];
    const chat = ids.filter((id) => !NOT_A_CHAT_MODEL.test(id));
    return chat.find((id) => /^gpt-/i.test(id.slice(id.lastIndexOf('/') + 1))) ?? chat[0];
  } catch {
    return undefined;
  }
}

/**
 * LiteLLM's probe: the OpenAI-compatible probe at the proxy, on the caller's model or the chat model the proxy lists.
 * Reading the catalog and the probe share one timeout: the probe waits only for what the catalog read left of it.
 */
async function liteLLMProbe(apiKey: string, options: KeyProbeOptions): Promise<KeyProbeAnswer> {
  const baseURL = options.baseURL ?? LITELLM_DEFAULT_BASE_URL;
  const timeoutMs = Math.min(Math.ceil(options.timeoutMs ?? DEFAULT_KEY_PROBE_TIMEOUT_MS), MAX_KEY_PROBE_TIMEOUT_MS);
  if (options.model) return new OpenAIProvider().probeApiKey(apiKey, { ...options, baseURL, timeoutMs });
  const startedAt = Date.now();
  const model = await liteLLMChatModel(apiKey, baseURL, timeoutMs, options.signal);
  const remaining = Math.max(1, timeoutMs - (Date.now() - startedAt));
  return new OpenAIProvider().probeApiKey(apiKey, { ...options, baseURL, timeoutMs: remaining, ...(model ? { model } : {}) });
}

/** Opper's probe: the OpenAI-compatible one, once the base URL is one an Opper key may be sent to. */
async function opperProbe(apiKey: string, options: KeyProbeOptions): Promise<KeyProbeAnswer> {
  if (options.baseURL) refuseInsecureOpperBaseUrl(options.baseURL);
  return openAICompatibleProbe('opper', OPPER_DEFAULT_BASE_URL, true)(apiKey, options);
}

/** Voight's probe: the OpenAI-compatible one, once the base URL is one a Voight key may be sent to. */
async function voightProbe(apiKey: string, options: KeyProbeOptions): Promise<KeyProbeAnswer> {
  if (options.baseURL) refuseInsecureVoightBaseUrl(options.baseURL);
  return openAICompatibleProbe('voight', VOIGHT_DEFAULT_BASE_URL)(apiKey, options);
}

/** One probe, by provider: a fresh provider instance, so no pool, configuration or environment key takes part. */
const PROBES: Record<ProbeableKeyProvider, (apiKey: string, options: KeyProbeOptions) => Promise<KeyProbeAnswer>> = {
  anthropic: (apiKey, options) => new AnthropicProvider().probeApiKey(apiKey, options),
  openai: (apiKey, options) => new OpenAIProvider().probeApiKey(apiKey, options),
  gemini: (apiKey, options) => new GeminiProvider().probeApiKey(apiKey, options),
  openrouter: (apiKey, options) => new OpenRouterProvider().probeApiKey(apiKey, options),
  requesty: (apiKey, options) => new RequestyProvider().probeApiKey(apiKey, options),
  groq: openAICompatibleProbe('groq', 'https://api.groq.com/openai/v1'),
  together: openAICompatibleProbe('together', 'https://api.together.xyz/v1'),
  mistral: openAICompatibleProbe('mistral', MISTRAL_DEFAULT_BASE_URL),
  xai: openAICompatibleProbe('xai', 'https://api.x.ai/v1'),
  venice: openAICompatibleProbe('venice', VENICE_DEFAULT_BASE_URL),
  bf16: openAICompatibleProbe('bf16', BF16_DEFAULT_BASE_URL),
  minimax: openAICompatibleProbe('minimax', 'https://api.minimax.io/v1'),
  opper: opperProbe,
  voight: voightProbe,
  litellm: liteLLMProbe,
};

/** The state a probe verdict reads as. */
const STATE_OF_VERDICT: Record<KeyProbeAnswer['verdict'], ProviderKeyState> = {
  ok: 'ok',
  billing: 'exhausted',
  auth: 'invalid',
  quota: 'throttled',
  unknown: 'unknown',
};

/** How a detail line names each state. */
const LABEL_OF_STATE: Record<Exclude<ProviderKeyState, 'ok'>, string> = {
  exhausted: 'no credit or a spend limit reached',
  invalid: 'key rejected',
  throttled: 'rate limited',
  unknown: 'no verdict',
};

/** Every occurrence of the key in a text, replaced with `[key]`. */
function withoutKey(text: string, apiKey: string): string {
  return text.split(apiKey).join('[key]');
}

/** The detail line of a probe's answer. */
function detailOf(state: ProviderKeyState, answer: KeyProbeAnswer, timeoutMs: number): string {
  switch (answer.failure) {
    case 'timeout':
      return `no answer within ${timeoutMs} ms`;
    case 'aborted':
      return 'aborted by the caller';
    case 'network':
      return `request failed: ${answer.error ?? 'no answer'}`;
    case 'no_model':
      return 'no model to send the billable request to; pass `model`';
    default:
      break;
  }
  const status = answer.status !== undefined ? `HTTP ${answer.status}` : 'no status';
  if (state === 'ok') return `key accepted: ${status}${answer.model ? ` on ${answer.model}` : ''}`;
  const retry = answer.retryAfterMs !== undefined ? `; retry after ${Math.ceil(answer.retryAfterMs / 1000)} s` : '';
  return `${LABEL_OF_STATE[state]} (${status})${answer.message ? `: ${answer.message}` : ''}${retry}`;
}

/**
 * Probes one API key with its provider's billing probe, the smallest billable request, and says what the answer
 * shows: `ok`, `exhausted` (no credit, or a spend limit reached), `invalid` (a bad, revoked or expired key),
 * `throttled` (a rate limit) or `unknown` (any other answer, or none). The answer is read by
 * `classifyKeyFailure()`, as a request's is in the key pool. A probe costs one request of one or a few output
 * tokens on a passing key.
 *
 * No key is read from the environment and no pool takes part: the probe sends the key it is given to the provider's
 * own endpoint, or to `baseUrl`. The one variable that changes what it sends is `AGENTOS_OPERATION_ID_HEADER`: on
 * Anthropic, OpenRouter, OpenAI and the providers probed through the OpenAI-compatible client (Groq, Together,
 * Mistral, xAI, Venice, bf16, MiniMax, Opper, Voight, LiteLLM) it names the header each of the probe's requests carries an operation id in. It
 * never throws for an answer; it throws before any request for a provider it has no probe for (`RangeError`), a
 * missing key or a comma-separated list (`TypeError`), a `timeoutMs` that is not a positive finite number
 * (`RangeError`), an `AGENTOS_OPERATION_ID_HEADER` those providers refuse as a header name (`RangeError`), and an Opper
 * or Voight `baseUrl` that is neither https nor on this machine (`Error`).
 *
 * @param options The provider, the key, and optionally the model, the base URL, the timeout and an abort signal.
 * @returns The state, a detail line without the key, the key's fingerprint, and the status, model and Retry-After
 *   when the answer had them.
 *
 * @example
 * ```ts
 * const keys = process.env.ANTHROPIC_API_KEY!.split(',').map((key) => key.trim()).filter(Boolean);
 * const states = await Promise.all(keys.map((apiKey) => probeProviderKey({ provider: 'anthropic', apiKey })));
 * // [{ state: 'exhausted', detail: 'no credit or a spend limit reached (HTTP 400): Your credit balance is too low ...', ... },
 * //  { state: 'ok', detail: 'key accepted: HTTP 200 on claude-haiku-5-5', ... }]
 * ```
 */
export async function probeProviderKey(options: ProbeProviderKeyOptions): Promise<ProbeProviderKeyResult> {
  const provider = options.provider;
  if (!Object.prototype.hasOwnProperty.call(PROBES, provider)) {
    throw new RangeError(`probeProviderKey: no key probe for provider "${String(provider)}"; it probes ${PROBEABLE_KEY_PROVIDERS.join(', ')}.`);
  }
  const apiKey = typeof options.apiKey === 'string' ? options.apiKey.trim() : '';
  if (!apiKey) throw new TypeError('probeProviderKey: apiKey must be a non-empty string.');
  if (apiKey.includes(',')) throw new TypeError('probeProviderKey: apiKey holds a comma-separated list; probe each key on its own.');
  const timeoutMs = options.timeoutMs ?? DEFAULT_KEY_PROBE_TIMEOUT_MS;
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError(`probeProviderKey: timeoutMs must be a positive finite number of milliseconds (got ${String(options.timeoutMs)}).`);
  }
  const fingerprint = keyFingerprint(apiKey);
  if (options.signal?.aborted) {
    return { state: 'unknown', detail: 'aborted by the caller', provider, fingerprint };
  }
  const baseURL = typeof options.baseUrl === 'string' && options.baseUrl.trim() ? trimEnd(options.baseUrl.trim(), '/') : undefined;
  const answer = await PROBES[provider](apiKey, {
    kind: 'billing',
    ...(baseURL ? { baseURL } : {}),
    ...(options.model ? { model: options.model } : {}),
    timeoutMs: Math.min(Math.ceil(timeoutMs), MAX_KEY_PROBE_TIMEOUT_MS),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const state = STATE_OF_VERDICT[answer.verdict];
  return {
    state,
    detail: withoutKey(detailOf(state, answer, timeoutMs), apiKey),
    provider,
    fingerprint,
    ...(answer.status !== undefined ? { httpStatus: answer.status } : {}),
    ...(answer.model ? { model: answer.model } : {}),
    ...(answer.retryAfterMs !== undefined ? { retryAfterMs: answer.retryAfterMs } : {}),
  };
}
