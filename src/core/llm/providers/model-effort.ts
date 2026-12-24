/**
 * @fileoverview Effort-capability helper for the reasoning Claude models.
 *
 * `output_config.effort` (low|medium|high|xhigh|max) controls reasoning depth
 * and overall token spend. Supported on Fable 5 / Mythos 5, Opus 4.5/4.6/4.7/4.8,
 * Sonnet 5, Sonnet 4.6 (Sonnet 5 is the first Sonnet tier with `xhigh`) and
 * Haiku 5.5 (all five levels, default `medium`);
 * Sonnet 4.5, Haiku 4.5, and older models 400 on it. It is
 * INDEPENDENT of the extended-thinking block and of tool_choice; it rides on
 * `output_config` and is emitted whenever the caller passes an effort level and
 * the model supports it. Kept pure (no provider/SDK import) like
 * `model-thinking.ts` so the unit test imports no provider code.
 */

import { GPT_6_3_ASTRA_MODELS } from './implementations/openaiModelFamilies.js';

/** The effort levels Anthropic accepts (Claude Code default for coding is `xhigh`). */
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

/**
 * Whether the given Claude model id accepts `output_config.effort`.
 *
 * Allow-by-explicit-family: Opus 4.5/4.6/4.7/4.8, Opus 5, Sonnet 5, Sonnet 4.6,
 * Fable/Mythos 5, and Haiku 5.5 (Haiku 4.5 returns 400 on effort).
 * Matches both the bare (`claude-opus-4-8`) and provider-prefixed
 * (`anthropic/claude-opus-4-8`) forms, with no `^` anchor.
 *
 * @param modelId Anthropic-side model id.
 */
export function modelSupportsEffort(modelId: string): boolean {
  return /claude-(opus-4-(5|6|7|8)|opus-5|sonnet-(4-6|5)|fable-5|mythos-5|haiku-5-5)/i.test(modelId);
}

/** Whether a value is a valid effort level. */
export function isEffortLevel(v: unknown): v is EffortLevel {
  return typeof v === 'string' && (EFFORT_LEVELS as readonly string[]).includes(v);
}

/**
 * The `output_config.effort` to send to a Claude model, or undefined to omit
 * it. Each model accepts its own ladder (Anthropic's model docs): Opus 4.5
 * takes low, medium and high; Opus 4.6 and Sonnet 4.6 add max but not xhigh,
 * which arrived with Opus 4.7; Opus 4.7 and later, Sonnet 5 and later, Fable
 * and Mythos take all five. A level the model does not take is sent as
 * `high` instead of returning 400. Matches bare and provider-prefixed ids,
 * like {@link modelSupportsEffort}.
 *
 * @param modelId Anthropic-side model id.
 * @param effort Caller-supplied effort value.
 * @returns The level to send, or undefined for an unsupported model or value.
 */
export function resolveAnthropicEffort(modelId: string, effort: unknown): EffortLevel | undefined {
  if (!isEffortLevel(effort) || !modelSupportsEffort(modelId)) return undefined;
  if (/claude-opus-4-5/i.test(modelId) && (effort === 'xhigh' || effort === 'max')) return 'high';
  if (/claude-(opus|sonnet)-4-6/i.test(modelId) && effort === 'xhigh') return 'high';
  return effort;
}

/**
 * OpenAI reasoning models (o-series, GPT-5 and GPT-6 families) take
 * `reasoning_effort` (none|low|medium|high|xhigh) — the OpenAI analogue of
 * Anthropic's `output_config.effort`. This maps the agentos effort scale onto
 * it; `max` clamps to `xhigh`, the proven Chat Completions ceiling for both
 * families (a real `max` tier exists, but only on `/v1/responses` — see
 * {@link mapEffortToOpenAiResponsesEffort}).
 * Returns undefined for unknown / empty / non-string values so the request
 * payload omits `reasoning_effort` entirely (the model then runs at its default).
 */
const OPENAI_REASONING_EFFORT: Record<EffortLevel, string> = {
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'xhigh',
};
// OpenAI documents `reasoning_effort: 'none'` in Chat Completions:
// https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create
// Read 2026-10-12. Keep it out of this mapping until a fresh HTTP 200 chat
// probe establishes support for each allowed id, as the probe rule below requires.
export function mapEffortToOpenAiReasoningEffort(effort: unknown): string | undefined {
  return isEffortLevel(effort) ? OPENAI_REASONING_EFFORT[effort] : undefined;
}

/**
 * Whether an OpenAI model accepts `reasoning.effort: 'xhigh'` on the
 * `/v1/responses` endpoint. `minimal|low|medium|high` are universal across the
 * GPT-5 family but for its `-pro` models, which start at `medium` ({@link PRO_MODEL}). The two GPT-6.3 Astra ids inherit the GPT-6.2 Astra mapping.
 *
 * Live-probed 2026-07-08: `POST /v1/responses {model:'gpt-5.5', tools:[…],
 * reasoning:{effort:'xhigh'}}` → HTTP 200 (status: completed). gpt-5.5 (and its
 * point/`-pro` variants) accept it. Live-probed 2026-07-14: `gpt-5.6` and
 * `gpt-5.6-sol` with `reasoning:{effort:'xhigh'}` → HTTP 200 (status:
 * completed) — the 5.6 family joins the allow-list. Live-probed 2026-09-10:
 * `gpt-6-astra` with `reasoning:{effort:'xhigh'}` → HTTP 200 (status:
 * completed) — GPT-6 joins the allow-list. Widen further only after
 * probing the new id.
 *
 * Live-probed 2026-09-30: `POST /v1/responses` with function tools and
 * `reasoning: {effort: 'xhigh'}` returned HTTP 200 with a `function_call`
 * output on `gpt-6-sol`, `gpt-6-luna` and `gpt-6-astra`. OpenAI's 2026-09-29
 * changelog lists reasoning effort `low` through `max` for `gpt-6.1-sol` on
 * `/v1/responses` and says it rejects `none` and `minimal`, which the agentos
 * effort scale never produces.
 *
 * Live-probed 2026-11-17 (POST /v1/responses, `reasoning: {effort}`):
 * `gpt-6.2-sol` and `gpt-6.2-astra` answered HTTP 200 to `xhigh` and `max`
 * and 400 to `none` and `minimal` ("Supported values are: 'low', 'medium',
 * 'high', 'xhigh', and 'max'."), as their model pages say.
 *
 * OpenAI model docs read 2026-12-17
 * (`https://developers.openai.com/api/docs/models/gpt-6.3-astra`): lists fixed
 * reasoning efforts `low`, `medium`, `high`, `xhigh`, and `max` on
 * `/v1/responses` (covering dated snapshots via the prefix regex below).
 */
export function modelAcceptsXhighResponsesEffort(modelId: string): boolean {
  return /^(?:gpt-5\.[56]|gpt-6-(?:astra|sol|luna)|gpt-6\.1-sol|gpt-6\.2-(?:sol|astra))/i.test(modelId)
    || /^gpt-6\.3-astra(?:-healthcare)?(?:-\d{4}-\d{2}-\d{2})?$/i.test(modelId);
}

/**
 * Responses-API models whose `reasoning.effort` accepts `'max'` — the tier
 * ABOVE `xhigh`, and a Responses-API-only surface (Chat Completions rejects
 * `max` for the same family; see {@link CHAT_MAX_EFFORT_MODELS} below).
 * GPT-6.3 Astra and Astra Healthcare use the same mapping as GPT-6.2 Astra.
 * The probe results below apply to the earlier models named in each entry.
 *
 * 2026-08-06 probe (POST /v1/responses, `reasoning: {effort: 'max'}`,
 * max_output_tokens 2000): HTTP 200 `status: completed` on `gpt-5.6` (bare
 * alias), on `gpt-5.6-sol`, and on `gpt-5.6-sol` WITH function tools
 * attached (the agentic shape). Boundary probes the same day: `'ultra'` is
 * rejected on both aliases (`Invalid value: 'ultra'. Supported values are:
 * 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', and 'max'.`), and
 * chat.completions still 400s on `max` for the family. Widen only after a
 * fresh Responses probe returns HTTP 200 on the new id.
 *
 * 2026-09-10 probe (POST /v1/responses, `reasoning: {effort: 'max'}`,
 * max_output_tokens 16): HTTP 200 `status: completed` on `gpt-6-astra`, and
 * also on `gpt-5.6-terra` and `gpt-5.6-luna` — the two shipped 5.6 siblings
 * that the 2026-08-06 sweep never probed. All three join the list. Note the
 * asymmetry this preserves: the same ids reject `'max'` on chat.completions
 * (see {@link CHAT_MAX_EFFORT_MODELS}), so `max` stays a Responses-only tier.
 *
 * 2026-09-30 probe (POST /v1/responses with function tools,
 * `reasoning: {effort: 'max'}`): HTTP 200 with a `function_call` output on
 * `gpt-6-sol`, `gpt-6-luna` and `gpt-6-astra`, so Sol and Luna join Astra.
 * `gpt-6.1-sol` joins on OpenAI's 2026-09-29 changelog, which lists `max`
 * among its `/v1/responses` efforts.
 *
 * 2026-11-17 probe (POST /v1/responses, `reasoning: {effort: 'max'}`): HTTP
 * 200 on `gpt-6.2-sol` and `gpt-6.2-astra`, and on `gpt-6-luna` again. Chat
 * Completions refused `max` on all three ("Supported values are: 'low',
 * 'medium', 'high', and 'xhigh'." on the two 6.2 models).
 *
 * 2026-12-17 OpenAI model docs (`developers.openai.com/api/docs/models/gpt-6.3-astra`):
 * documents fixed `reasoning.effort` values `low`, `medium`, `high`, `xhigh`,
 * and `max` on `/v1/responses` for `gpt-6.3-astra` (same Responses-only `max`
 * tier as `gpt-6.2-astra` and `gpt-6.1-sol`).
 */
const RESPONSES_MAX_EFFORT_MODELS: ReadonlySet<string> = new Set([
  'gpt-5.6', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna',
  'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-6.1-sol',
  'gpt-6.2-sol', 'gpt-6.2-astra',
  ...GPT_6_3_ASTRA_MODELS,
]);

/**
 * Whether `modelId` is on the Responses `max` allow-list.
 * EXACT ids only — a prefix match would auto-admit unprobed siblings
 * (`gpt-5.6-luna`, `gpt-5.6-terra`, a future `gpt-5.6-mini`) and hand them a
 * `max` their surface may reject, recreating the 400 this mapper exists to
 * prevent. Probe the new id on /v1/responses first, then add it verbatim.
 */
export function modelAcceptsMaxResponsesEffort(modelId: string): boolean {
  return RESPONSES_MAX_EFFORT_MODELS.has(modelId.toLowerCase());
}

/**
 * OpenAI's `-pro` models, dated snapshots included. They are served on
 * `/v1/responses` only and take no effort under `medium`: on 2026-12-24
 * `gpt-5.2-pro`, `gpt-5.4-pro` and `gpt-5.5-pro` answered `low` with HTTP 400
 * ("Supported values are: 'medium', 'high', and 'xhigh'.").
 */
const PRO_MODEL = /-pro(?:-\d{4}-\d{2}-\d{2})?$/i;

/**
 * Map the agentos effort scale onto OpenAI's `/v1/responses` `reasoning.effort`
 * for `modelId`. Identical to {@link mapEffortToOpenAiReasoningEffort} EXCEPT:
 * `max` passes through as the real `'max'` tier on models selected by
 * {@link modelAcceptsMaxResponsesEffort} (elsewhere it clamps to `'xhigh'` as
 * before), and `xhigh` caps to `high` for any model NOT on
 * {@link modelAcceptsXhighResponsesEffort} — model-aware guards so a request
 * for maximum depth degrades one step instead of 400ing the whole Responses
 * call on a model that rejects the tier. For the same reason `low` goes to a
 * `-pro` model as `medium`, the lowest level it takes.
 */
export function mapEffortToOpenAiResponsesEffort(
  modelId: string,
  effort: unknown,
): string | undefined {
  if (effort === 'max' && modelAcceptsMaxResponsesEffort(modelId)) return 'max';
  const base = mapEffortToOpenAiReasoningEffort(effort);
  if (base === undefined) return undefined;
  if (base === 'low' && PRO_MODEL.test(modelId)) return 'medium';
  return base === 'xhigh' && !modelAcceptsXhighResponsesEffort(modelId) ? 'high' : base;
}

/**
 * Chat-completions models whose `reasoning_effort` accepts `'max'`.
 * Live-probed per entry — record request shape, status, response summary,
 * date, and the exact model alias in this comment when adding one.
 *
 * 2026-07-20 probe (chat.completions, top-level `reasoning_effort: 'max'`,
 * max_completion_tokens 16): DEFINITIVE REFUSAL on BOTH `gpt-5.6` and
 * `gpt-5.6-sol` — HTTP 400 `invalid_request_error`,
 * `code: 'unsupported_value'`, `param: 'reasoning_effort'`, message
 * enumerating the supported set: `'none', 'low', 'medium', 'high', 'xhigh'`.
 * `xhigh` is therefore the PROVEN hard ceiling for the gpt-5.6 family on
 * Chat Completions (matching the 2026-07-14 xhigh probe above; the model
 * catalog's `max` listing does not apply to this API surface). The list
 * stays empty until a future family probe returns HTTP 200.
 *
 * 2026-09-10 probe (chat.completions, `gpt-6-astra`, top-level
 * `reasoning_effort: 'max'`, max_completion_tokens 16): REFUSED — HTTP 400
 * `unsupported_value`, "Unsupported value: 'reasoning_effort' does not
 * support 'max' with this model. Supported values are: 'low', 'medium',
 * 'high', and 'xhigh'." GPT-6 does NOT join this list. This directly
 * contradicts the published model page and several third-party guides, which
 * list `max` among the model's effort levels without noting that it is
 * Responses-only — do not re-add `gpt-6-astra` here on the strength of a doc
 * page; only a fresh HTTP 200 chat probe justifies it. (`'none'` is likewise
 * unsupported on this family, per the same probe run.)
 */
const CHAT_MAX_EFFORT_MODELS: readonly string[] = [];

/**
 * Model-aware Chat `reasoning_effort` mapping (spec batch-1 C3): `max`
 * stays `'max'` on probe-verified models, else falls back to the standard
 * mapping (which clamps `max` → `'xhigh'`).
 */
export function mapEffortToOpenAiReasoningEffortForModel(
  effort: unknown,
  modelId: string,
): string | undefined {
  const base = mapEffortToOpenAiReasoningEffort(effort);
  if (
    effort === 'max'
    && base === 'xhigh'
    && CHAT_MAX_EFFORT_MODELS.some((f) => modelId.toLowerCase().startsWith(f))
  ) {
    return 'max';
  }
  return base;
}
