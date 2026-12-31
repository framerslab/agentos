/**
 * @file generateObject.ts
 * Schema-validated structured output extraction for the AgentOS high-level API.
 *
 * Forces the LLM to produce JSON matching a Zod schema or JSON Schema.  When
 * the provider supports native JSON mode (`response_format: { type: 'json_object' }`),
 * it is enabled automatically.  On parse or validation failure, the call is
 * retried with error feedback appended to the conversation so the model can
 * self-correct.
 *
 * @see {@link generateText} for the underlying text generation primitive.
 * @see {@link streamObject} for the streaming counterpart.
 */
import { z, type ZodType, type ZodError } from 'zod';

import { generateText, sumTokenUsage } from './generateText.js';
import type { GenerateTextOptions, Message, SystemContentBlock, TokenUsage } from './generateText.js';
import type { AttemptOutcome } from '../core/llm/providers/IProvider.js';
import { resolveModelOption } from './model.js';
import { lowerZodToJsonSchema } from '../orchestration/compiler/SchemaLowering.js';
import { buildSchemaSystemPrompt, storedSchemaOf } from './runtime/objectSchema.js';
import { estimateMaxTokensForJsonSchema, estimateMaxTokensForZodSchema } from './runtime/schemaTokenEstimate.js';
import { buildResponseFormatForProvider, jsonModeForProvider } from './runtime/responseFormatForProvider.js';
import { buildResponseFormat } from '../core/llm/providers/structuredOutputFormat.js';
import {
  buildSchemaInstructionText,
  dropNullsForOptionalFields,
  extractJson,
  notJsonIssue,
  structuredRepairMessage,
  type JsonSchemaObject,
  repairEnumCasing,
  repairStringEncodedContainers,
  summarizeBadResponse,
  summarizeZodErrors,
} from './runtime/structuredReply.js';
import { asSpendBudget, type SpendBudget, type SpendBudgetOptions } from './runtime/spendBudget.js';
import { openAIReasoningRoom } from '../core/llm/providers/implementations/openaiModelFamilies.js';
import type { AgentOSUsageLedgerOptions } from './runtime/usageLedger.js';

/**
 * Detect a Zod 4 array through its wrappers. Leave Zod 3 schemas
 * unwrapped so the shared schema converter reports the version mismatch.
 */
function isTopLevelArraySchema(schema: ZodType): boolean {
  let current: unknown = schema;
  for (let depth = 0; depth < 8; depth++) {
    if (!current || typeof current !== 'object') return false;
    const def = (current as { _def?: { type?: string; schema?: unknown; innerType?: unknown } })._def;
    if (!def) return false;
    if (def.type === 'array') return true;
    // Unwrap one level of ZodEffects (refinements / transforms) or
    // ZodPipeline so a `z.array(...).refine(...)` still matches.
    if (def.schema) {
      current = def.schema;
      continue;
    }
    if (def.innerType) {
      current = def.innerType;
      continue;
    }
    return false;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Error type
// ---------------------------------------------------------------------------

/**
 * Thrown when structured output generation exhausts its retries or the model refuses.
 *
 * Captures the raw LLM output and any schema validation issues. Errors from
 * {@link generateObject} also carry the usage accumulated across attempts.
 *
 * @example
 * ```ts
 * try {
 *   await generateObject({ schema: mySchema, prompt: '...' });
 * } catch (err) {
 *   if (err instanceof ObjectGenerationError) {
 *     console.error('Raw text:', err.rawText);
 *     console.error('Validation:', err.validationErrors);
 *   }
 * }
 * ```
 */
export class ObjectGenerationError extends Error {
  /** The name of this error class, useful for `instanceof` checks across realms. */
  override readonly name = 'ObjectGenerationError';

  /**
   * @param message - Human-readable summary of the failure.
   * @param rawText - The last raw text the LLM produced before we gave up.
   * @param validationErrors - Zod validation issues from the final attempt.
   * @param refusal - The model's refusal message, when the model refused the request.
   * @param usage - Usage summed across the model replies received before the error.
   * @param issues - What a stored JSON Schema refused in the final reply, one line a problem.
   */
  constructor(
    message: string,
    /** The raw text returned by the LLM on the final attempt. */
    public readonly rawText: string,
    /** Zod validation error details from the last parse attempt, if available. */
    public readonly validationErrors?: ZodError,
    /**
     * The model's refusal message, when the model declined the request with
     * one (OpenAI's refusal) instead of writing the object. The call ends on
     * it without asking for a repair. When the output cap cut the message off,
     * this holds the piece that came.
     */
    public readonly refusal?: string,
    /** The combined token usage and any reported cost across attempts. */
    public readonly usage?: TokenUsage,
    /** What a stored JSON Schema refused in the final reply, one line a problem with its path. */
    public readonly issues?: string[],
  ) {
    super(message);
    Object.setPrototypeOf(this, ObjectGenerationError.prototype);
  }
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * Options for a {@link generateObject} call.
 *
 * At minimum, `schema` and either `prompt` or `messages` must be supplied.
 * Provider/model resolution follows the same rules as {@link generateText}.
 *
 * @typeParam T - The Zod schema type that defines the expected output shape.
 *
 * @example
 * ```ts
 * const opts: GenerateObjectOptions<typeof mySchema> = {
 *   schema: z.object({ name: z.string(), age: z.number() }),
 *   prompt: 'Extract: "John is 30 years old"',
 * };
 * ```
 */
export interface GenerateObjectOptions<T extends ZodType> {
  /**
   * Provider name. When supplied without `model`, the default text model for
   * the provider is resolved automatically.
   *
   * @example `"openai"`, `"anthropic"`, `"ollama"`
   */
  provider?: string;

  /**
   * Model identifier. Prefer the plain model name with `provider` set;
   * the combined `"provider:model"` string is also accepted.
   *
   * @example `"gpt-6.2-sol"` (with `provider: 'openai'`), `"gpt-6-luna"`
   */
  model?: string;

  /** Zod 4 schema defining the expected output shape, including all nested fields. */
  schema: T;

  /**
   * Human-readable name for the schema, injected into the system prompt to
   * give the model context about what it is generating.
   *
   * @example `"PersonInfo"`
   */
  schemaName?: string;

  /**
   * Description of the schema, injected into the system prompt alongside
   * the JSON Schema definition.
   *
   * @example `"Information about a person extracted from unstructured text."`
   */
  schemaDescription?: string;

  /** User prompt. Convenience alternative to building a `messages` array. */
  prompt?: string;

  /**
   * System prompt. The schema extraction instructions are appended to this,
   * so any custom system context is preserved.
   *
   * Accepts a plain string (single system message) or an ordered array of
   * {@link SystemContentBlock} entries. When an array is supplied, caller
   * `cacheBreakpoint` flags are preserved on each block and a final
   * non-cached block is appended with the JSON schema + formatting rules.
   * This enables Anthropic prompt caching on the stable prefix while letting
   * the per-call schema vary freely.
   */
  system?: string | SystemContentBlock[];

  /** Full conversation history. */
  messages?: Message[];

  /** Sampling temperature forwarded to the provider (0-2 for most providers). */
  temperature?: number;

  /** Hard cap on output tokens. */
  maxTokens?: number;

  /**
   * Number of times to retry when JSON parsing or Zod validation fails.
   * Each retry appends the error details to the conversation so the model
   * can self-correct.
   *
   * @default 2
   */
  maxRetries?: number;

  /**
   * The API key to send instead of the environment's, for the provider the call names. With no `provider`, no
   * `provider:` prefix on `model` and no global default that names one, the call is refused: the key is never sent to
   * a provider detected from the environment.
   */
  apiKey?: string;

  /** Override the provider base URL (useful for local proxies or Ollama). */
  baseUrl?: string;

  /**
   * Ordered fallback providers tried when the primary fails with a retryable
   * error. When undefined, auto-built from env keys. Pass `[]` to disable.
   * @see {@link GenerateTextOptions.fallbackProviders}
   */
  fallbackProviders?: import('./generateText.js').FallbackProviderEntry[];

  /**
   * Called when a fallback provider is about to be tried.
   */
  onFallback?: (error: Error, fallbackProvider: string) => void;

  /**
   * Caller's intended content policy tier. Forwarded to
   * {@link GenerateTextOptions.policyTier}
   * so structured-output callers get the same policy-aware fallback
   * behavior as plain text callers — mature/private-adult requests
   * auto-route refusals to an uncensored OpenRouter model instead of
   * hard-failing on a content_policy_violation.
   *
   * Particularly relevant here because OpenAI's strict structured-
   * output mode (`response_format: json_schema`) is the most
   * aggressively-moderated path on the platform; a mature story
   * extraction tagged with `policyTier: 'mature'` that the primary
   * refuses walks on to the tier's uncensored OpenRouter models, which
   * take the looser `json_object` mode that {@link generateObject}
   * uses for non-OpenAI providers.
   */
  policyTier?: 'safe' | 'standard' | 'mature' | 'private-adult';
  /**
   * Per-call request timeout in milliseconds, forwarded to
   * {@link GenerateTextOptions.requestTimeout}.
   * Structured-output callers that emit long strings (e.g. codegen TSX) raise
   * the abort window for this call without slowing the provider's default
   * failover for chat / narration traffic.
   */
  requestTimeout?: number;

  /**
   * The most attempts each generation's call makes, a first and its retries together; the provider's configured
   * count when left out. A validation retry (`maxRetries`) is a generation of its own, with its own count. Within one
   * attempt, a key-scoped failure on a pool of several keys re-sends the same request with the next usable key, at
   * most once per key, and those sends are not counted.
   */
  maxAttempts?: number;

  /**
   * Called once per attempt a generation's call made, with the answer of the attempt's last send (a key hop's
   * earlier answers are not reported), so a caller can settle the attempts it paid for.
   */
  onAttempt?: (outcome: AttemptOutcome) => void;

  /**
   * Ends the call when it aborts: no further attempt or fallback hop starts, and the call rejects with the signal's
   * reason. Forwarded to every attempt's {@link GenerateTextOptions.abortSignal}, which
   * hands it to the provider request.
   */
  abortSignal?: AbortSignal;

  /**
   * Reasoning-depth / token-spend control, forwarded to
   * {@link GenerateTextOptions.effort}. On
   * effort-capable models the provider emits it as `output_config.effort`
   * (Anthropic) or `reasoning_effort` (OpenAI o-series / GPT-5). Dropped on
   * models that don't support it.
   */
  effort?: string;

  /**
   * Extended-thinking switch, forwarded to
   * {@link GenerateTextOptions.thinking}.
   * `false` turns thinking off with the model's own off shape (Sonnet 5.5
   * takes `between_tools`, at effort `high` or below); Opus 5.5, Fable and
   * Mythos always think. Omitted keeps the model's default, which is thinking
   * on for Opus 5 and later, Sonnet 5 and later, Fable and Mythos. Thinking
   * tokens count toward `maxTokens`, so a structured call on a thinking model
   * needs room for both.
   */
  thinking?: { budgetTokens: number } | false;

  /**
   * Per-call prompt-cache control, forwarded to
   * {@link GenerateTextOptions.cache}.
   * `false` opts this call out of ALL cache marking (the schema block's
   * marker included — right for one-shot extractions); `{ ttl: '1h' }` puts
   * a 1-hour TTL on the provider's auto markers (the moving message-tail);
   * `{ tail: false }` keeps the caller's system markers and the schema
   * block's marker and places no breakpoint on the messages — right for an
   * extraction that re-sends the same instructions with new input each call.
   */
  cache?: { ttl?: '5m' | '1h'; tail?: boolean } | false;

  /**
   * TTL for the schema block's own cache marker (the block this call appends
   * after the caller's system). The schema bytes are stable per call SITE, so
   * sites whose calls gap more than 5 minutes (human-paced pipelines, slow
   * loops) should set `'1h'` — otherwise the entry expires between calls and
   * every call re-writes the prefix at the write premium. Defaults to the
   * 5-minute marker (previous behavior). Ignored when `cache` is `false`.
   */
  schemaCacheTtl?: '5m' | '1h';

  /**
   * Per-conversation affinity key, forwarded to
   * {@link GenerateTextOptions.sessionId}.
   * OpenRouter emits it as `session_id` for provider sticky routing —
   * upstream prompt caches are host-scoped, so a load-balanced multi-call
   * pipeline otherwise cold-misses the cache a prior call wrote on a
   * different host. Pass a stable id per logical session (blueprint/build
   * id for codegen loops, conversation id for chat extraction). Providers
   * without an affinity concept ignore the field.
   */
  sessionId?: string;

  /**
   * OpenAI service tier, forwarded to {@link GenerateTextOptions.serviceTier} and sent as `service_tier`
   * verbatim on every attempt, a validation retry included. No default: OpenAI then serves the request at the
   * project's configured tier. `'flex'` bills at about batch rates but can answer 429 under load; `'priority'` is a
   * paid tier. Other providers ignore it.
   */
  serviceTier?: GenerateTextOptions['serviceTier'];

  /**
   * Sent to OpenAI as `store` on the request, on `/v1/chat/completions` and `/v1/responses` alike, forwarded to
   * {@link GenerateTextOptions.store} on every attempt, a validation retry included. Left out, a chat completion
   * sends no `store` key and a Responses request sends `store: false`, as before. Other providers ignore it, those
   * built on the OpenAI provider included, which leave it out of the request to their own endpoint. "Chat completions are stored by default
   * for new accounts" (https://developers.openai.com/api/docs/guides/migrate-to-responses), so a call whose output
   * OpenAI must not keep sets `store: false`.
   */
  store?: boolean;

  /**
   * Provider-specific top-level request fields, forwarded to {@link GenerateTextOptions.customModelParams} and
   * spread onto every attempt's request body, a validation retry included, with the same rules as there: a fallback
   * leg gets them minus the fields only another vendor accepts (OpenRouter's routing controls, Gemini's request
   * fields, OpenAI's `response_format`, Anthropic's `output_config`), and keys collide last-wins with the typed fields at the provider layer. A passthrough `tool_choice`, `tools` or `response_format` here can change the
   * structured-output route this call takes ({@link generateObject}).
   */
  customModelParams?: Record<string, unknown>;

  /**
   * Opt-in source label forwarded to
   * {@link GenerateTextOptions.source} and
   * surfaced on the global LLM usage observer event. Hosts tag their
   * cost/telemetry rows with it (e.g. 'codegen_tool',
   * 'narrator_state_extractor') — without it every structured-output
   * call rolls up under the generic surface bucket.
   */
  source?: string;

  /**
   * Names the account of a call whose `budget` names none, forwarded to {@link GenerateTextOptions.accountIdOf} and
   * surfaced on the global LLM usage observer event as `accountId`.
   */
  accountIdOf?: GenerateTextOptions['accountIdOf'];

  /**
   * Optional durable usage ledger options forwarded to {@link GenerateTextOptions.usageLedger}
   * on every attempt (including validation retries).
   */
  usageLedger?: AgentOSUsageLedgerOptions;

  /**
   * A spend budget for this call and, when the same {@link SpendBudget} instance is passed to several calls, for all of
   * them: each attempt's provider call is checked against what is left before it is made and recorded after it, so a
   * refused attempt ends the call with no further attempt.
   */
  budget?: SpendBudget | SpendBudgetOptions;
}

/**
 * The completed result returned by {@link generateObject}.
 *
 * @typeParam T - The type inferred from the Zod schema, or `unknown` for a stored JSON Schema.
 */
export interface GenerateObjectResult<T> {
  /** The parsed value checked against the provided schema. */
  object: T;

  /** The raw LLM output text before parsing. */
  text: string;

  /**
   * Aggregated token usage across all attempts (including retries), summed as
   * {@link generateText} sums its steps: every counter it reports, the cache
   * reads and writes and `inclusiveInputTokens` among them.
   */
  usage: TokenUsage;

  /**
   * Reason the model stopped generating on the final successful attempt.
   * Mirrors the finish reasons from {@link generateText}.
   */
  finishReason: string;

  /** Provider identifier used for the run. */
  provider: string;

  /** Resolved model identifier used for the run. */
  model: string;

  /**
   * Provider-fallback trail aggregated across all attempts. `fired` is true
   * when any attempt used or tried a non-primary provider — including a
   * fallback on a failed attempt that a later attempt recovered from on the
   * primary. Callers use this to flag a degraded run.
   */
  fallback?: import('./generateText.js').FallbackSignal;
}

// ---------------------------------------------------------------------------
// Retry feedback truncation
// ---------------------------------------------------------------------------


/**
 * Ceiling for the truncation-aware budget escalation (see the retry loop).
 * When an attempt stops with `finishReason: 'length'` the output was cut off
 * by the token limit, so the next attempt is retried with `maxTokens` grown by
 * {@link TRUNCATION_ESCALATION_FACTOR} up to this ceiling. The provider layer
 * (`clampMaxOutputTokens`) reshapes it down to each model's real ceiling, so
 * this is a safe upper bound across providers (Sonnet ~64K, Opus 128K).
 */
const TRUNCATION_RETRY_MAX_TOKENS = 64000;
const TRUNCATION_ESCALATION_FACTOR = 1.5;
const TRUNCATION_RETRY_FEEDBACK =
  'Your previous response was cut off before the JSON was complete (the output hit the token limit). ' +
  'The token budget has been increased — respond again with ONLY the complete JSON object, ' +
  'keeping any long string fields as concise as the schema allows.';



/**
 * Grows the output-token budget after a truncated attempt, capped at
 * {@link TRUNCATION_RETRY_MAX_TOKENS}, or at the attempt's own budget where that was larger: a retry never gets less
 * room than the attempt it repeats. The provider layer clamps the result to
 * the target model's real ceiling, so this can never produce a request the
 * model rejects.
 * @internal
 */
function escalateForTruncation(current: number): number {
  return Math.max(current, Math.min(TRUNCATION_RETRY_MAX_TOKENS, Math.ceil(current * TRUNCATION_ESCALATION_FACTOR)));
}

// ---------------------------------------------------------------------------
// Main function
// ---------------------------------------------------------------------------

/** The options with a stored JSON Schema, or with a schema of either kind. */
type AnySchemaOptions = Omit<GenerateObjectOptions<ZodType>, 'schema'> & { schema: ZodType | JsonSchemaObject };

/**
 * Generates a structured object by forcing the LLM to produce JSON matching
 * a Zod schema or a JSON Schema.
 *
 * Combines schema-aware prompt engineering with optional provider-native JSON
 * mode and automatic retry-with-feedback to reliably extract typed data from
 * unstructured text.
 *
 * @typeParam T - The Zod schema type. The returned `object` field is inferred
 *   as `z.infer<T>`.
 *
 * @param opts - Generation options including the schema, prompt/messages,
 *   and optional provider/model overrides.
 * @returns A promise resolving to the validated object, raw text, usage, and metadata.
 *
 * @throws {TypeError} Before a provider request if the schema is missing, is neither
 *   a Zod 4 schema nor a JSON Schema that compiles, or uses Zod 3.
 * @throws {ObjectGenerationError} When the model refuses or all attempts fail
 *   to produce valid JSON that passes the schema.
 * @throws {Error} When provider resolution fails (missing API key, unknown provider, etc.).
 *
 * @example
 * ```ts
 * import { z } from 'zod';
 * import { generateObject } from '@framers/agentos';
 *
 * const { object } = await generateObject({
 *   provider: 'openai',
 *   model: 'gpt-6.2-sol',
 *   schema: z.object({ name: z.string(), age: z.number() }),
 *   prompt: 'Extract: "John is 30 years old"',
 * });
 *
 * console.log(object.name); // "John"
 * console.log(object.age);  // 30
 * ```
 *
 * @see {@link streamObject} for streaming partial objects as they build up.
 * @see {@link generateText} for plain text generation without schema constraints.
 */
export async function generateObject<T extends ZodType>(
  opts: GenerateObjectOptions<T>,
): Promise<GenerateObjectResult<z.infer<T>>>;
/** With a stored JSON Schema, `object` has passed it and is typed `unknown`: narrow it before reading a field. */
export async function generateObject(opts: AnySchemaOptions): Promise<GenerateObjectResult<unknown>>;
export async function generateObject(opts: AnySchemaOptions): Promise<GenerateObjectResult<unknown>> {
  const stored = storedSchemaOf(opts, 'generateObject');
  const zod = stored ? undefined : (opts.schema as ZodType);
  const maxRetries = opts.maxRetries ?? 2;

  // JSON mode and OpenAI's strict format answer with an object, so an array is asked for as `{ "items": [...] }` and
  // unwrapped before it is returned. A stored schema does the same in `storedSchemaOf()`.
  const wrapArrayEnvelope = zod !== undefined && isTopLevelArraySchema(zod);
  const effectiveSchema = wrapArrayEnvelope ? z.object({ items: zod }) : zod;
  const effectiveSchemaName = wrapArrayEnvelope ? `${opts.schemaName ?? 'response'}Envelope` : opts.schemaName;

  // Two lowerings of a Zod schema. The payload's keeps the keywords every provider's format accepts. The prompt's also
  // carries the size checks (`maxLength`, `maxItems`, `maximum`): on a call with no format it is the only place the
  // model can learn a limit from.
  const jsonSchema = effectiveSchema && lowerZodToJsonSchema(effectiveSchema);
  const systemPrompt = stored?.system ?? buildSchemaSystemPrompt(
    opts.system,
    buildSchemaInstructionText(
      lowerZodToJsonSchema(effectiveSchema!, { sizeConstraints: true }),
      effectiveSchemaName,
      opts.schemaDescription,
    ),
    opts.schemaCacheTtl,
  );

  const { providerId, modelId } = resolveModelOption(opts, 'text');
  // The format of each provider a call goes to, the primary and every fallback. A stored schema may hold keywords a
  // strict format refuses, so it travels in the prompt alone.
  const responseFormatBuilder = (providerId: string, modelId: string) =>
    effectiveSchema && jsonSchema
      ? buildResponseFormatForProvider({ providerId, modelId, jsonSchema, effectiveSchema, schemaName: effectiveSchemaName })
      : jsonModeForProvider(providerId);
  let responseFormat = responseFormatBuilder(providerId, modelId);
  if (providerId === 'gemini-cli' && effectiveSchema) {
    // Preserve the legacy marker on a Zod primary. The CLI does not consume it.
    responseFormat = buildResponseFormat({
      provider: providerId,
      schema: effectiveSchema,
      schemaName: effectiveSchemaName ?? 'response',
    });
  }

  // Build the messages array, accumulating retry feedback as needed.
  const messages: Message[] = [];
  if (opts.messages) {
    messages.push(...opts.messages);
  }
  if (opts.prompt) {
    messages.push({ role: 'user', content: opts.prompt });
  }

  // Aggregate usage across all attempts (including retries)
  let totalUsage: TokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  let lastRawText = '';
  let lastValidationError: ZodError | undefined;
  let lastIssues: string[] | undefined;

  // Auto-size the output budget when the caller didn't specify one. Without
  // this, complex nested schemas reliably truncate at the provider default
  // (256-512 tokens) and JSON.parse fails on the unfinished output. The
  // estimate scales with field count and array nesting depth so simple
  // schemas don't pay for tokens they won't use.
  //
  // `let`, not `const`: a truncated attempt (finishReason 'length') escalates
  // this for the next attempt so a cut-off structured-output call self-heals
  // instead of re-truncating with the same budget (see the retry loop below).
  //
  // A GPT-6 model reasons inside the same budget, so the estimate gets room
  // for that on top.
  let currentMaxTokens = opts.maxTokens ?? openAIReasoningRoom(
    modelId,
    stored ? estimateMaxTokensForJsonSchema(stored.jsonSchema) : estimateMaxTokensForZodSchema(zod),
  ).maxTokens;

  // Accumulate the provider-fallback signal across every attempt so a fallback
  // that fired on a failed attempt is still reported even when a later attempt
  // recovers on the primary.
  let anyFallbackFired = false;
  const accumulatedFallbackHops: import('./generateText.js').FallbackSignal['hops'] = [];

  // One budget instance for every attempt. A refusal is thrown by the
  // attempt's generateText and ends the loop at once.
  const budget = asSpendBudget(opts.budget);

  // Attempt generation up to 1 + maxRetries times (initial + retries)
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    // No attempt starts once the caller's signal has aborted.
    opts.abortSignal?.throwIfAborted();
    const result = await generateText({
      provider: opts.provider,
      model: opts.model,
      system: systemPrompt,
      messages,
      temperature: opts.temperature,
      maxTokens: currentMaxTokens,
      apiKey: opts.apiKey,
      baseUrl: opts.baseUrl,
      fallbackProviders: opts.fallbackProviders,
      onFallback: opts.onFallback,
      // Forward the caller's tier so generateText auto-builds a
      // policy-aware fallback chain on a content_policy_violation
      // from the primary (gpt-4o on the strict-JSON path is the
      // most-moderated route on the platform — single most common
      // structured-output failure mode for mature callers).
      policyTier: opts.policyTier,
      // Forward per-call requestTimeout to the underlying generateText so
      // large-output structured-output callers (codegen TSX) get a longer
      // abort window than the provider default.
      requestTimeout: opts.requestTimeout,
      // The call's attempt count and its report go with the timeout.
      maxAttempts: opts.maxAttempts,
      onAttempt: opts.onAttempt,
      // The caller's signal reaches this attempt's provider request.
      abortSignal: opts.abortSignal,
      // Forward reasoning effort so reasoning-capable models (gpt-5.x ->
      // reasoning_effort, effort-capable Claude -> output_config.effort) run at
      // the requested depth instead of their default.
      effort: opts.effort,
      // Forward the thinking switch so a structured call on a model that
      // thinks by default (Sonnet 5.5) can turn it off and keep its whole
      // output budget for the JSON.
      thinking: opts.thinking,
      // Forward per-call cache control: `false` = zero cache_control on the
      // wire (one-shot extractions, schema block included); `{ ttl: '1h' }`
      // = 1h TTL on the provider's auto markers (moving message-tail).
      ...(opts.cache !== undefined ? { cache: opts.cache } : {}),
      // Per-conversation affinity key (OpenRouter session_id sticky
      // routing; other providers ignore it).
      ...(opts.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
      // The OpenAI service tier and the provider passthrough fields, sent as
      // generateText sends them.
      ...(opts.serviceTier !== undefined ? { serviceTier: opts.serviceTier } : {}),
      // OpenAI's `store`, on every attempt.
      ...(typeof opts.store === 'boolean' ? { store: opts.store } : {}),
      ...(opts.customModelParams !== undefined ? { customModelParams: opts.customModelParams } : {}),
      // Observer source label (see GenerateObjectOptions.source).
      ...(opts.source !== undefined ? { source: opts.source } : {}),
      ...(opts.accountIdOf !== undefined ? { accountIdOf: opts.accountIdOf } : {}),
      ...(opts.usageLedger !== undefined ? { usageLedger: opts.usageLedger } : {}),
      _responseFormat: responseFormat,
      // Fallback legs rebuild the payload for THEIR provider via this
      // callback (see generateText's fallback loop) instead of inheriting
      // the primary-shaped payload verbatim.
      _responseFormatBuilder: responseFormatBuilder,
      ...(budget ? { budget } : {}),
    });

    // Accumulate token usage across attempts with generateText's own sum, so
    // every counter it reports is carried: the cost, the prompt-cache reads
    // and writes, and the inclusive input total (Anthropic's promptTokens
    // leaves the cached prompt out). An optional counter stays undefined
    // when no attempt reported it, so callers can tell "not reported" from
    // a reported zero.
    totalUsage = sumTokenUsage(totalUsage, result.usage);

    // Accumulate the fallback trail across attempts (see anyFallbackFired above).
    if (result.fallback?.fired) anyFallbackFired = true;
    if (result.fallback?.hops?.length) accumulatedFallbackHops.push(...result.fallback.hops);

    lastRawText = result.text;

    // A refusal from the model is its answer to the request, not JSON to repair: the call ends on it, its message kept.
    if (result.refusal !== undefined) {
      throw new ObjectGenerationError(
        'The model refused the request instead of writing the object',
        result.text,
        undefined,
        result.refusal,
        totalUsage,
      );
    }

    // Step 1: Try to extract JSON from the raw text
    let parsed: unknown;
    try {
      parsed = extractJson(result.text);
    } catch (parseErr) {
      // JSON extraction failed — retry. A truncated attempt (finishReason
      // 'length') is a BUDGET problem, not malformed content: grow the budget
      // instead of telling the model its JSON was invalid (which would mislead
      // it into "fixing" correct-but-cut-off output).
      if (attempt < maxRetries) {
        messages.push({ role: 'assistant', content: summarizeBadResponse(result.text) });
        if (result.finishReason === 'length') {
          currentMaxTokens = escalateForTruncation(currentMaxTokens);
          messages.push({ role: 'user', content: TRUNCATION_RETRY_FEEDBACK });
        } else if (stored) {
          messages.push({ role: 'user', content: structuredRepairMessage([notJsonIssue(parseErr)], stored, result.text) });
        } else {
          messages.push({
            role: 'user',
            content: `Your response was not valid JSON. Error: ${(parseErr as Error).message}\n\nPlease respond with ONLY a valid JSON object matching the schema. No markdown, no code fences.`,
          });
        }
        continue;
      }
      throw new ObjectGenerationError(
        `Failed to extract valid JSON after ${maxRetries + 1} attempts${
          result.finishReason === 'length'
            ? ' (output was truncated at the token limit — the schema may need a smaller output or an explicit maxTokens)'
            : ''
        }: ${(parseErr as Error).message}`,
        result.text,
        undefined,
        undefined,
        totalUsage,
        stored ? [notJsonIssue(parseErr)] : undefined,
      );
    }

    const validation = stored ? stored.check(parsed) : validateZodReply(parsed, effectiveSchema!);
    if (validation.ok) {
      const object = wrapArrayEnvelope ? (validation.value as { items: unknown }).items : validation.value;
      return {
        object,
        text: result.text,
        usage: totalUsage,
        finishReason: result.finishReason,
        provider: result.provider,
        model: result.model,
        fallback: {
          fired: anyFallbackFired,
          finalProvider: result.provider,
          finalModel: result.model,
          hops: accumulatedFallbackHops.length
            ? accumulatedFallbackHops
            : [{ provider: result.provider, model: result.model, ok: true }],
        },
      };
    }

    // Validation failed — record the error and maybe retry
    lastValidationError = 'error' in validation ? validation.error : undefined;
    lastIssues = 'issues' in validation ? validation.issues : undefined;

    if (attempt < maxRetries) {
      // Append truncated feedback to avoid prompt-token bloat on retries
      messages.push({ role: 'assistant', content: summarizeBadResponse(result.text) });
      if (result.finishReason === 'length') {
        // Parsed but incomplete because the output was cut off mid-object
        // (e.g. a required field never emitted) — grow the budget rather than
        // ask the model to "fix" a schema mismatch it didn't cause.
        currentMaxTokens = escalateForTruncation(currentMaxTokens);
        messages.push({ role: 'user', content: TRUNCATION_RETRY_FEEDBACK });
      } else if (stored && lastIssues) {
        messages.push({ role: 'user', content: structuredRepairMessage(lastIssues, stored, result.text) });
      } else if (lastValidationError) {
        // When a container came back as a quoted string whose CONTENTS did
        // not parse (the repair above declines those), the generic schema
        // feedback tends to re-roll the exact same shape — name the mistake
        // so the retry emits the container inline (observed: the visual
        // judge's residual ~1-in-5 failed rounds after the repair shipped).
        const stringContainerPaths = lastValidationError.issues
          .filter(issue => {
            if (issue.code !== 'invalid_type') return false;
            const expected = (issue as { expected?: string }).expected;
            return expected === 'array' || expected === 'object';
          })
          .map(issue => issue.path.join('.') || '<root>');
        const stringContainerNote = stringContainerPaths.length
          ? `\nIMPORTANT: ${stringContainerPaths.join(', ')} must be raw inline JSON (an actual array/object in the output), NEVER a quoted or stringified JSON value.`
          : '';
        messages.push({
          role: 'user',
          content: `The JSON you produced does not match the required schema. Validation errors:\n${summarizeZodErrors(lastValidationError)}${stringContainerNote}\n\nPlease fix the JSON and respond with ONLY a valid JSON object.`,
        });
      }
      continue;
    }
  }

  // All retries exhausted
  throw new ObjectGenerationError(
    `Failed to generate valid structured output after ${maxRetries + 1} attempts.`,
    lastRawText,
    lastValidationError,
    undefined,
    totalUsage,
    lastIssues,
  );
}

/**
 * Validates a reply against a Zod schema, after the repairs that need no second call. The error is the one of the
 * repaired value also when that still fails, so the retry's feedback names what is left to fix.
 */
function validateZodReply(value: unknown, schema: ZodType): { ok: true; value: unknown } | { ok: false; error: ZodError } {
  // A strict format makes every optional property nullable, and the model writes `null` for one it leaves out.
  let candidate = dropNullsForOptionalFields(value, schema);
  let parsed = schema.safeParse(candidate);
  if (!parsed.success) {
    // Models write a nested list as a string now and then: `{"verdicts": "[{...}]"}`.
    const repair = repairStringEncodedContainers(candidate, parsed.error);
    if (repair.repaired) {
      candidate = dropNullsForOptionalFields(repair.value, schema);
      parsed = schema.safeParse(candidate);
    }
  }
  if (!parsed.success) {
    // Anthropic's JSON output format does not hold a model to the capitalization of an enum.
    const casing = repairEnumCasing(candidate, parsed.error);
    if (casing.repaired) parsed = schema.safeParse(casing.value);
  }
  return parsed.success ? { ok: true, value: parsed.data } : { ok: false, error: parsed.error };
}
