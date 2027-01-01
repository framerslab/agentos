/**
 * @file modelPricing.ts
 * @description The price of a model call before it is sent, from the built-in
 * catalogs and the host's registered tables in one shape, and
 * {@link estimateMaxCallCostUSD}, an upper bound on what a call can cost that a host can reserve before the call and
 * settle after it. The spend budget's typical estimate (`estimateCallCostUSD`) and its cost of a finished call
 * (`costOfUsageUSD`) read the same rows. This module imports no provider, so `@framers/agentos/safety/runtime`
 * carries it.
 */
import { geminiModelPricing } from '../../core/llm/providers/implementations/geminiCatalog.js';
import { anthropicModelPricing, type AnthropicModelPrice } from '../../core/llm/providers/implementations/anthropicCatalog.js';
import {
  OPENAI_CACHE_WRITE_MULTIPLIER,
  OPENAI_EXTENDED_CACHE_WRITE_MULTIPLIER,
  OPENAI_LONG_CONTEXT_INPUT_MULTIPLIER,
  OPENAI_LONG_CONTEXT_OUTPUT_MULTIPLIER,
  OPENAI_LONG_CONTEXT_THRESHOLD_TOKENS,
  openAIModelPricing,
  openAiBillsCacheWrites,
  openAiHasLongContextPricing,
} from '../../core/llm/providers/implementations/openaiPricing.js';

/** One rate card, in US dollars per million tokens. */
export interface ModelPriceTier {
  /** Prompt tokens. */
  inputPerMTokUSD: number;
  /** Completion tokens, reasoning tokens included. */
  outputPerMTokUSD: number;
  /**
   * The highest rate a prompt-cache write is billed at when the request asks for caching: Anthropic's 1-hour write
   * (2x input) on a request with `cache_control`, OpenAI's 12-hour write (2.5x input) on a model that bills writes.
   * A finished call's writes that its report names as made with that longer lifetime are priced at it. Unset where
   * the provider bills no write.
   */
  cacheWritePerMTokUSD?: number;
  /**
   * The rate of a prompt-cache write with the provider's default lifetime, the one a request that names none writes
   * with: Anthropic's 5-minute write and OpenAI's 30-minute write, both 1.25x input. A finished call's writes that its
   * report does not name as made with the longer lifetime are priced at it. Unset where the provider bills no write; a
   * card with `cacheWritePerMTokUSD` alone prices every write at that rate.
   */
  defaultCacheWritePerMTokUSD?: number;
  /**
   * The rate a prompt-cache write is billed at on a request that asks for no caching: OpenAI caches every prompt on
   * GPT-5.6 and later by default and bills the write at 1.25x input. Unset where a request without cache settings
   * writes nothing (Anthropic, OpenAI before GPT-5.6).
   */
  automaticCacheWritePerMTokUSD?: number;
  /** Prompt tokens read from the prompt cache, where the table knows the rate. */
  cacheReadPerMTokUSD?: number;
}

/** A model's rates: its standard card and, on a model priced by prompt length, the card above a prompt size. */
export interface ModelPrice extends ModelPriceTier {
  /** The card a call whose prompt is over `thresholdTokens` tokens pays for its whole usage. */
  longContext?: { thresholdTokens: number } & ModelPriceTier;
}

/** A host's price table for one provider: a model id's rates, or undefined for a model it does not price. */
export type ModelPriceTable = (modelId: string) => ModelPrice | undefined;

const hostTables = new Map<string, ModelPriceTable>();

/**
 * Registers the host's price table for `providerId`, replacing any table registered for it before. For `openai` and
 * `anthropic` the table fills gaps in the built-in prices. For `gemini` a host row takes precedence.
 * Other providers use the host's table alone. Register `() => undefined` to remove the host's prices.
 */
export function registerModelPricing(providerId: string, table: ModelPriceTable): void {
  hostTables.set(providerId, table);
}

/** US dollars per million tokens from per thousand, at twelve significant digits so a listed rate reads as listed. */
function perMillion(perThousand: number): number {
  return Number((perThousand * 1000).toPrecision(12));
}

/** USD per 1K tokens from per million, at twelve significant digits, so a table's per-1K rate reads back as listed. */
export function perThousand(perMillion: number): number {
  return Number((perMillion / 1000).toPrecision(12));
}

/** Whether `rate` is one a cost can be counted with: a finite number, zero or more. */
function countable(rate: unknown): rate is number {
  return typeof rate === 'number' && Number.isFinite(rate) && rate >= 0;
}

/** Whether every rate a card sets is countable, and the two it must set are set. */
function countableTier(tier: ModelPriceTier): boolean {
  return (
    countable(tier.inputPerMTokUSD) &&
    countable(tier.outputPerMTokUSD) &&
    (tier.cacheWritePerMTokUSD === undefined || countable(tier.cacheWritePerMTokUSD)) &&
    (tier.defaultCacheWritePerMTokUSD === undefined || countable(tier.defaultCacheWritePerMTokUSD)) &&
    (tier.automaticCacheWritePerMTokUSD === undefined || countable(tier.automaticCacheWritePerMTokUSD)) &&
    (tier.cacheReadPerMTokUSD === undefined || countable(tier.cacheReadPerMTokUSD))
  );
}

/**
 * A row a host's table gave, when every rate in it can be counted. A rate of NaN would price a call at NaN, which
 * every budget check lets through (every comparison with NaN is false), and a negative one would price it below
 * nothing; such a row is no price at all.
 */
function checkedHostRow(row: ModelPrice | undefined): ModelPrice | undefined {
  if (!row || typeof row !== 'object' || !countableTier(row)) return undefined;
  if (row.longContext !== undefined) {
    const long = row.longContext;
    if (!long || typeof long !== 'object' || !countable(long.thresholdTokens) || !countableTier(long)) return undefined;
  }
  return row;
}

/**
 * OpenAI's row in this shape: its per-1K rates, its cached-input rate where the pricing page lists one, its cache
 * writes on GPT-5.6 and later, its long-context card, on which the cached-input and write rates double with the input
 * rate.
 */
function openAIPrice(modelId: string): ModelPrice | undefined {
  const row = openAIModelPricing(modelId);
  if (!row) return undefined;
  const writes = openAiBillsCacheWrites(modelId);
  const scaled = (rate: number, factor: number): number => Number((rate * factor).toPrecision(12));
  const card = (input: number, output: number, cachedInput: number | undefined): ModelPriceTier => {
    const defaultWrite = scaled(input, OPENAI_CACHE_WRITE_MULTIPLIER);
    return {
      inputPerMTokUSD: input,
      outputPerMTokUSD: output,
      ...(cachedInput !== undefined ? { cacheReadPerMTokUSD: cachedInput } : {}),
      ...(writes
        ? {
            cacheWritePerMTokUSD: scaled(input, OPENAI_EXTENDED_CACHE_WRITE_MULTIPLIER),
            defaultCacheWritePerMTokUSD: defaultWrite,
            automaticCacheWritePerMTokUSD: defaultWrite,
          }
        : {}),
    };
  };
  const input = perMillion(row.input);
  const output = perMillion(row.output);
  const cachedInput = row.cachedInput !== undefined ? perMillion(row.cachedInput) : undefined;
  return Object.freeze({
    ...card(input, output, cachedInput),
    ...(openAiHasLongContextPricing(modelId)
      ? {
          longContext: Object.freeze({
            thresholdTokens: OPENAI_LONG_CONTEXT_THRESHOLD_TOKENS,
            ...card(
              scaled(input, OPENAI_LONG_CONTEXT_INPUT_MULTIPLIER),
              scaled(output, OPENAI_LONG_CONTEXT_OUTPUT_MULTIPLIER),
              cachedInput !== undefined ? scaled(cachedInput, OPENAI_LONG_CONTEXT_INPUT_MULTIPLIER) : undefined,
            ),
          }),
        }
      : {}),
  });
}

/**
 * Anthropic's card from its per-1K row: a request with `cache_control` can write at the 1-hour rate, and writes at the
 * 5-minute rate when it names no lifetime.
 */
function anthropicCard(rates: { input: number; output: number; cacheRead: number; cacheWrite: number; cacheWriteOneHour: number }): ModelPriceTier {
  return {
    inputPerMTokUSD: perMillion(rates.input),
    outputPerMTokUSD: perMillion(rates.output),
    cacheWritePerMTokUSD: perMillion(rates.cacheWriteOneHour),
    defaultCacheWritePerMTokUSD: perMillion(rates.cacheWrite),
    cacheReadPerMTokUSD: perMillion(rates.cacheRead),
  };
}

/** Anthropic's row in this shape. */
function anthropicPrice(modelId: string): ModelPrice | undefined {
  const row: AnthropicModelPrice | undefined = anthropicModelPricing(modelId);
  if (!row) return undefined;
  return Object.freeze({
    ...anthropicCard(row),
    ...(row.longContext
      ? { longContext: Object.freeze({ thresholdTokens: row.longContext.fromTokens, ...anthropicCard(row.longContext) }) }
      : {}),
  });
}

/**
 * The rates for a model, following the table order in {@link registerModelPricing}.
 * Returns undefined if no row exists or a host rate is NaN, infinite or negative.
 */
export function modelPricing(providerId: string, modelId: string): ModelPrice | undefined {
  return lookupPrice(providerId, modelId, false);
}

/** The rate to check before the provider selects a route. @internal */
export function estimatePricing(providerId: string, modelId: string): ModelPrice | undefined {
  return lookupPrice(providerId, modelId, true);
}

function lookupPrice(providerId: string, modelId: string, estimate: boolean): ModelPrice | undefined {
  const builtIn = providerId === 'openai' ? openAIPrice(modelId) : providerId === 'anthropic' ? anthropicPrice(modelId) : undefined;
  if (builtIn) return builtIn;
  const row = hostTables.get(providerId)?.(modelId);
  if (row !== undefined) return checkedHostRow(row);
  if (providerId !== 'gemini') return undefined;
  // A project with no prior 2.5 calls gets the more expensive 3.5 route.
  // The adapter still reports the requested model's catalog cost.
  return geminiModelPricing(estimate && modelId === 'gemini-2.5-flash-lite' ? 'gemini-3.5-flash-lite' : modelId);
}

/** What a request sends, for {@link estimateMaxCallCostUSD}. */
export interface MaxCostRequest {
  /**
   * The messages (or a Responses API `input`) as the provider is sent them. A string counts as one message. The bound
   * counts what the request carries: a request that draws in context stored with the provider (OpenAI's
   * `previous_response_id`, `conversation` or a stored `prompt`) is billed for tokens its text does not show, so a host
   * sends that context here or refuses the request.
   */
  messages: unknown;
  /**
   * The system prompt (or `instructions`), and anything else the request sends that the provider bills as input text,
   * such as a structured-output schema: its text is counted with the system prompt's.
   */
  system?: unknown;
  /** The tool definitions as the provider is sent them. */
  tools?: unknown;
  /**
   * The request's output cap: `max_tokens`, `max_completion_tokens` or `max_output_tokens`, as the request sends it. A
   * call with none has no bound. A host that cuts a cap above the model's ceiling passes the cut cap: the ceiling a
   * library table knows shapes a request, and is never taken as what the provider will bill.
   */
  maxOutputTokens?: number;
  /** Completions asked for (`n`, `best_of`): each is billed its own output, so a request for more than one has no bound. */
  n?: number;
  /**
   * The request asks for prompt caching: `cache_control` on the request or a block (Anthropic), cache settings or a
   * breakpoint (OpenAI's `prompt_cache_options`, `prompt_cache_breakpoint`, `prompt_cache_retention`). A
   * `cache_control` or `prompt_cache_breakpoint` key in the messages, the system prompt or the tools counts as well.
   */
  cacheMarkers?: boolean;
  /**
   * The request carries a content part that is not text (an image, audio, a file, a document), or asks for output that
   * is not text (OpenAI's `modalities` with `audio`): billed by its own measure.
   */
  nonTextParts?: boolean;
  /**
   * The request names a tool the provider runs or defines (Anthropic's server tools, the Responses API's built-in
   * tools), or tools the provider fetches itself (Anthropic's `mcp_servers`), whose definitions the request's text does
   * not hold.
   */
  providerSideTools?: boolean;
  /** The request asks for a faster tier at a higher price (OpenAI's `service_tier: 'priority'` or fast mode, Anthropic's `speed: 'fast'`). */
  priorityTier?: boolean;
  /** The request is processed in one region at an uplift (Anthropic's `inference_geo: 'us'`, OpenAI's regional endpoints). */
  regionalProcessing?: boolean;
}

/**
 * Prompt tokens allowed for each message of a request, and for its system prompt, beyond the bytes of its text: the
 * role and turn markers a provider renders around each one. The counts the providers' counting endpoints gave on
 * 2026-11-04 (`src/api/runtime/__tests__/fixtures/max-cost-token-counts.json`) never reached a message's JSON bytes,
 * which already carry its role and its punctuation.
 */
export const MAX_COST_TOKENS_PER_MESSAGE = 8;

/**
 * Prompt tokens allowed once for a request that sends any tool definition: the tool-use system prompt a provider adds.
 * Anthropic lists it per model, the largest being 804 tokens (Claude Opus 4.7 with `tool_choice` `any` or `tool`;
 * https://platform.claude.com/docs/en/about-claude/pricing, "Tool use pricing", read 2026-11-04), which this covers.
 */
export const MAX_COST_TOOL_USE_TOKENS = 1024;

/**
 * Content part types whose cost a request's text bounds. A part of any other type (an image, a document, audio, a
 * file, a server tool's call or result, whose content the request carries only encrypted or by reference) is billed by
 * a measure its text does not show. A thinking block is replayed with its signature, which holds the whole thinking:
 * on 2026-11-04 a Claude Haiku 5.5 turn's 122 thinking tokens came back with a 1,132-byte signature, and the counting
 * endpoint billed the replayed turn below the bytes of its text. A redacted thinking block's `data` and a Responses
 * API reasoning item's `encrypted_content` hold their thinking the same way.
 */
const TEXT_PART_TYPES = new Set([
  'text',
  'input_text',
  'output_text',
  'refusal',
  'message',
  'tool_use',
  'tool_result',
  'function_call',
  'function_call_output',
  'custom_tool_call',
  'custom_tool_call_output',
  'thinking',
  'redacted_thinking',
  'reasoning',
  'summary_text',
]);

/** Tool definition types the request's text describes in full: a function tool and a custom tool. */
const TEXT_TOOL_TYPES = new Set(['function', 'custom']);

/**
 * Keys of a part with no `type` (Gemini's `Part`) whose content is billed by a measure its text does not show: inline
 * media and a file by reference, and a built-in tool's call and response, whose work the provider ran
 * (https://ai.google.dev/api/caching, `Part`, read 2026-11-04).
 */
const UNBOUNDED_PART_KEYS = ['inlineData', 'inline_data', 'fileData', 'file_data', 'toolCall', 'tool_call', 'toolResponse', 'tool_response'];

/** The keys of a Gemini tool with no `type` that the request's text describes in full: its function declarations. */
const DECLARATION_KEYS = new Set(['functionDeclarations', 'function_declarations']);

/** Keys that mark a request as asking for prompt caching wherever they appear in its text. */
const CACHE_MARKER = /"(cache_control|prompt_cache_breakpoint)"/;

/**
 * The bytes `text` takes in UTF-8, counted without encoding it: a byte-level tokenizer's token covers at least one
 * byte, so this bounds the tokens the text can make. A lone surrogate counts as the three bytes of the replacement
 * character it is sent as.
 */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** The text a part of the request is sent as: a string as it is, anything else as JSON. */
function textOf(value: unknown): string {
  if (value === undefined) return '';
  return typeof value === 'string' ? value : (JSON.stringify(value) ?? '');
}

/**
 * Whether a list of content parts (a message's `content`, a tool result's `content`, a function call's `output`, a
 * Responses API `input`, a Gemini message's `parts`) holds a part whose cost its text does not bound. It reads the
 * `type`, the `audio` and the keys ({@link UNBOUNDED_PART_KEYS}) of each part, and the parts listed in that part's own
 * `content`, `output` or `parts` and in a Gemini function response's `parts`, never a tool call's arguments, which are
 * data.
 */
function hasUnboundedPart(parts: unknown): boolean {
  if (!Array.isArray(parts)) return false;
  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    const fields = part as Record<string, unknown>;
    const { type, content, output, audio } = fields;
    if (typeof type === 'string' && !TEXT_PART_TYPES.has(type)) return true;
    // A Chat Completions assistant message that replays an earlier audio answer by its id: the audio is billed as
    // audio input, which the few bytes of the reference do not show.
    if (audio !== undefined && audio !== null) return true;
    if (UNBOUNDED_PART_KEYS.some((key) => fields[key] !== undefined && fields[key] !== null)) return true;
    if (hasUnboundedPart(content) || hasUnboundedPart(output) || hasUnboundedPart(fields.parts)) return true;
    // A Gemini function response lists parts of its own beside its JSON `response`, each of them media or a file.
    const response = fields.functionResponse ?? fields.function_response;
    if (response && typeof response === 'object' && hasUnboundedPart((response as { parts?: unknown }).parts)) return true;
  }
  return false;
}

/**
 * Whether a tool list names a tool the provider defines or runs: any `type` but a function or a custom tool, and a tool
 * with no `type` that neither names itself (an Anthropic client tool's `name`) nor lists function declarations alone
 * (Gemini's `functionDeclarations`). Gemini's built-in tools carry no `type`: `googleSearch`, `codeExecution`,
 * `urlContext`, `fileSearch`, `mcpServers` and the rest (https://ai.google.dev/api/caching, `Tool`, read 2026-11-04).
 */
function hasProviderTool(tools: unknown): boolean {
  if (!Array.isArray(tools)) return false;
  return tools.some((tool) => {
    if (!tool || typeof tool !== 'object') return false;
    const { type, name } = tool as { type?: unknown; name?: unknown };
    if (typeof type === 'string') return !TEXT_TOOL_TYPES.has(type);
    if (typeof name === 'string') return false;
    return !Object.keys(tool).every((key) => DECLARATION_KEYS.has(key));
  });
}

/**
 * An upper bound on the prompt tokens a request can be billed: one token per UTF-8 byte of its messages (as JSON),
 * its system prompt and its tool definitions (as JSON), plus {@link MAX_COST_TOKENS_PER_MESSAGE} for each message and
 * for the system prompt, plus {@link MAX_COST_TOOL_USE_TOKENS} once when it sends a tool. Undefined when the request
 * holds a part or a tool its text does not bound (see {@link estimateMaxCallCostUSD}).
 */
export function maxInputTokens(req: Pick<MaxCostRequest, 'messages' | 'system' | 'tools'>): number | undefined {
  return measure(req)?.tokens;
}

/** A request's token bound and whether its text asks for caching, from one serialization of each of its parts. */
function measure(req: Pick<MaxCostRequest, 'messages' | 'system' | 'tools'>): { tokens: number; cacheMarked: boolean } | undefined {
  if (hasProviderTool(req.tools)) return undefined;
  const messages = req.messages;
  // A message is a part with no type of its own (or the Responses API's `message`), so its content is read with it.
  if (hasUnboundedPart(messages) || hasUnboundedPart(req.system)) return undefined;
  const messagesText = textOf(messages ?? []);
  const systemText = textOf(req.system);
  const toolsText = textOf(req.tools);
  const messageCount = Array.isArray(messages) ? messages.length : messages === undefined ? 0 : 1;
  const toolCount = Array.isArray(req.tools) ? req.tools.length : req.tools === undefined ? 0 : 1;
  const tokens =
    utf8ByteLength(messagesText) +
    utf8ByteLength(systemText) +
    utf8ByteLength(toolsText) +
    MAX_COST_TOKENS_PER_MESSAGE * (messageCount + (systemText !== '' ? 1 : 0)) +
    (toolCount > 0 ? MAX_COST_TOOL_USE_TOKENS : 0);
  return { tokens, cacheMarked: CACHE_MARKER.test(messagesText) || CACHE_MARKER.test(systemText) || CACHE_MARKER.test(toolsText) };
}

/** The larger of two optional rates, or the one that is set. */
function higher(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.max(a, b);
}

/**
 * An upper bound, in US dollars, on what a call to `modelId` on `providerId` can cost, or undefined where it cannot be
 * bounded; a host reserves it before the call and settles to the actual cost after.
 *
 * - Prompt tokens: {@link maxInputTokens}. The bound holds where the typical estimate does not: four characters a
 *   token undercounts CJK text, emoji and base64, which the providers' counting endpoints bill at up to 0.94 tokens a
 *   byte (the fixtures beside this module's tests).
 * - Input rate: the highest the request can reach. The long-context card's where the token bound passes its
 *   threshold, and the higher of that and the highest cache-write rate the card names where the request asks for caching
 *   (`cacheMarkers`, or a `cache_control` or `prompt_cache_breakpoint` key in its text) or the model writes the cache
 *   by default (OpenAI on GPT-5.6 and later).
 * - Output: the output cap as the request sends it, at the highest output rate the request can reach. A ceiling
 *   below the cap is not applied: a table's ceiling can trail the provider's (an OpenRouter variant of a model writes
 *   more than the model's own ceiling), and a request above the real one is refused unbilled.
 *
 * Undefined, so a host refuses the call, when the model has no price row ({@link modelPricing}), when the request
 * names no finite output cap or asks for more than one completion (`n`), carries a content part that is not text
 * or replays an earlier audio answer, names a tool the provider defines or runs, or asks for a priority or fast tier or for regional processing, each of
 * which bills by a measure or at a rate the text and the table do not show.
 */
export function estimateMaxCallCostUSD(providerId: string, modelId: string, req: MaxCostRequest): number | undefined {
  if ((req.n ?? 1) !== 1) return undefined;
  if (req.nonTextParts || req.providerSideTools || req.priorityTier || req.regionalProcessing) return undefined;
  const price = estimatePricing(providerId, modelId);
  if (!price) return undefined;
  const cap = req.maxOutputTokens;
  if (cap === undefined || !Number.isFinite(cap) || cap < 0) return undefined;
  const measured = measure(req);
  if (!measured) return undefined;
  const inputTokens = measured.tokens;
  const cached = req.cacheMarkers === true || measured.cacheMarked;
  const long = price.longContext && inputTokens > price.longContext.thresholdTokens ? price.longContext : undefined;
  const cards: ModelPriceTier[] = long ? [price, long] : [price];
  let inputRate = 0;
  let outputRate = 0;
  for (const card of cards) {
    // A request that asks for caching can write at any write rate the card names: the longer lifetime's, or the
    // default one's on a host row that names only that.
    const write = higher(
      card.automaticCacheWritePerMTokUSD,
      cached ? higher(card.cacheWritePerMTokUSD, card.defaultCacheWritePerMTokUSD) : undefined,
    );
    inputRate = Math.max(inputRate, card.inputPerMTokUSD, write ?? 0);
    outputRate = Math.max(outputRate, card.outputPerMTokUSD);
  }
  return (inputTokens * inputRate + Math.ceil(cap) * outputRate) / 1_000_000;
}

/**
 * The token counts of a finished call {@link costOfUsageUSD} prices: a provider's `ModelUsage` or a run's totals
 * (`TokenUsage`), which carry the cache counts as `cacheReadInputTokens`, `cacheCreationInputTokens` and
 * `cacheCreationExtendedInputTokens`, and as `cacheReadTokens`, `cacheCreationTokens` and
 * `cacheCreationExtendedTokens`, respectively.
 */
export interface UsageForCost {
  promptTokens?: number;
  completionTokens?: number;
  costUSD?: number;
  /** Every input token, cache reads and writes included: Anthropic's `input_tokens` leave them out, OpenAI's prompt tokens hold them. */
  inclusiveInputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  /**
   * Of the cache writes, those made with the provider's longer lifetime: Anthropic's 1-hour writes
   * (`usage.cache_creation.ephemeral_1h_input_tokens`), OpenAI's 12-hour writes
   * (`cache_write_tokens_details.ttl_12h_tokens`).
   */
  cacheCreationExtendedInputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  /** {@link UsageForCost.cacheCreationExtendedInputTokens} under the name a run's totals carry it. */
  cacheCreationExtendedTokens?: number;
  /** True when completion token counts (and any cost derived from them) were estimated after an aborted or dropped stream. */
  completionTokensEstimated?: boolean;
}

/** A token count a report gave, or 0 for none, a negative count or one that is not a finite number. */
function tokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Providers built on the OpenAI provider (Groq, LiteLLM, Mistral, Together and xAI send through it, MiniMax
 * extends it), which reports OpenAI's list price for a model id OpenAI's table holds (`openaiPricing.ts`): a cost the client
 * computed, not one the gateway or the vendor billed. Opper and Voight send through the OpenAI provider too and are not
 * among them: their calls carry the cost the gateway's API reported, or none.
 */
const OPENAI_CLIENT_PRICED = new Set(['groq', 'litellm', 'mistral', 'together', 'xai', 'venice', 'minimax']);

/**
 * A finished call's cost: the provider's own `costUSD` when it reported one, else its tokens at the table's rates
 * ({@link modelPricing} reads the built-in and host tables). The cost is undefined when neither is
 * known. A reported cost that is not a finite number, zero or more, is not used: a budget would record nothing for a
 * cost of NaN. For a provider built on the OpenAI provider (Groq, LiteLLM, Mistral, Together, xAI, MiniMax), a row
 * the host registered prices the call before the cost it reports, which is OpenAI's list price for the
 * model id: the call is charged at the rate it was estimated at. A bill the provider's API returned (OpenRouter's,
 * Requesty's and Voight's `usage.cost`, Opper's `X-Opper-Cost` header and `cost`) stands; an Opper call whose answer reports no
 * cost is priced at a row the host registered for `opper`, an estimate at the host's rate, and has no cost without
 * one, since Opper bills the rate of the route that served the call.
 *
 * The prompt is `inclusiveInputTokens` where the report gives it (never fewer than `promptTokens`; for Anthropic, whose
 * prompt tokens leave the cache out, the prompt tokens and the cache counts where it does not), so the cache reads and
 * writes an Anthropic report keeps out of its prompt tokens are priced, and they count toward the long-context
 * threshold; the long-context card prices the whole call where the prompt is over it. Of the prompt, the cache reads are
 * priced at the card's cache-read rate (the input rate where the card has none); the writes the report names as made
 * with the longer lifetime (`cacheCreationExtendedInputTokens`: Anthropic's `cache_creation.ephemeral_1h_input_tokens`,
 * OpenAI's `cache_write_tokens_details.ttl_12h_tokens`) at the card's highest write rate (`cacheWritePerMTokUSD`:
 * Anthropic's 1-hour write at 2x input, OpenAI's 12-hour write at 2.5x); every other write at the rate of a write with
 * the provider's default lifetime (`defaultCacheWritePerMTokUSD`: Anthropic's 5-minute write and OpenAI's 30-minute
 * write, both 1.25x input), the rate each provider bills a write at when the request names no lifetime. A report that
 * does not split its writes by lifetime is thus priced as if every write had the default lifetime; a host row that
 * names a single write rate (`cacheWritePerMTokUSD` alone) prices every write at that rate. No write is priced under
 * the input rate, since a token written to the cache is read as input first. The rest of the prompt is priced at the
 * input rate. An embedding prices its prompt tokens alone, at the standard card.
 */
export function costOfUsageUSD(
  providerId: string,
  modelId: string,
  usage: UsageForCost | undefined,
  isEmbedding = false,
): number | undefined {
  const hostRow = OPENAI_CLIENT_PRICED.has(providerId) ? modelPricing(providerId, modelId) : undefined;
  const reported = usage?.costUSD;
  if (!hostRow && typeof reported === 'number' && Number.isFinite(reported) && reported >= 0) return reported;
  const price = hostRow ?? modelPricing(providerId, modelId);
  if (!price || usage === undefined) return undefined;
  const prompt = usage.promptTokens ?? 0;
  if (isEmbedding) return (prompt / 1000) * perThousand(price.inputPerMTokUSD);
  const cacheRead = tokenCount(usage.cacheReadInputTokens ?? usage.cacheReadTokens);
  const cacheWrite = tokenCount(usage.cacheCreationInputTokens ?? usage.cacheCreationTokens);
  const cacheWriteExtended = tokenCount(usage.cacheCreationExtendedInputTokens ?? usage.cacheCreationExtendedTokens);
  // Anthropic's prompt tokens leave the cache out, so a report of its with no inclusive total is completed with them.
  const inclusive = Math.max(
    prompt,
    usage.inclusiveInputTokens === undefined && providerId === 'anthropic' ? prompt + cacheRead + cacheWrite : tokenCount(usage.inclusiveInputTokens),
  );
  const read = Math.min(cacheRead, inclusive);
  const write = Math.min(cacheWrite, inclusive - read);
  const writeExtended = Math.min(cacheWriteExtended, write);
  const writeDefault = write - writeExtended;
  const card: ModelPriceTier = price.longContext && inclusive > price.longContext.thresholdTokens ? price.longContext : price;
  const readRate = card.cacheReadPerMTokUSD ?? card.inputPerMTokUSD;
  const extendedWriteRate = Math.max(card.inputPerMTokUSD, card.cacheWritePerMTokUSD ?? 0, card.automaticCacheWritePerMTokUSD ?? 0);
  // A card that names no default-lifetime rate (a host row with one write rate) prices every write at the one it has.
  const defaultWriteRate = Math.max(
    card.inputPerMTokUSD,
    card.defaultCacheWritePerMTokUSD ?? card.automaticCacheWritePerMTokUSD ?? card.cacheWritePerMTokUSD ?? 0,
  );
  return (
    ((inclusive - read - write) / 1000) * perThousand(card.inputPerMTokUSD) +
    (read > 0 ? (read / 1000) * perThousand(readRate) : 0) +
    (writeDefault > 0 ? (writeDefault / 1000) * perThousand(defaultWriteRate) : 0) +
    (writeExtended > 0 ? (writeExtended / 1000) * perThousand(extendedWriteRate) : 0) +
    ((usage.completionTokens ?? 0) / 1000) * perThousand(card.outputPerMTokUSD)
  );
}

