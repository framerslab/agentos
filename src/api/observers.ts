/**
 * @file observers.ts
 * @description Global observer registration for AgentOS LLM usage events.
 *
 * Hosts (Next.js apps, CLI tools, long-running services) register a
 * single callback at boot time. Every {@link generateText} /
 * {@link generateObject} / streamText / streamObject completion fires
 * the callback with the resolved provider, model, usage metrics, and
 * caller-supplied source label.
 *
 * Rationale: pre-2026-05-29, every host that wanted per-call cost
 * telemetry had to wrap each LLM callsite in its own emitter. wilds-ai
 * (50+ callsites across narrator / companion / world-compile / asset
 * judge / etc.) was the canonical example of this duplication. The
 * global observer pattern lets the host register once:
 *
 *   import { setGlobalLlmObserver } from '@framers/agentos';
 *   setGlobalLlmObserver((event) => {
 *     recordFoundationUsageEvent({
 *       meterKey: event.source ?? 'llm.call',
 *       providerKey: event.provider,
 *       modelKey: event.model,
 *       quantity: event.usage.costUSD ?? 0,
 *       unit: 'usd',
 *       ...
 *     });
 *   });
 *
 * And every downstream agentos call automatically flows through. No
 * per-callsite wrappers required.
 *
 * Observer call is fire-and-forget: errors thrown by the host callback
 * are swallowed so telemetry never crashes the LLM call path.
 *
 * @module agentos/api/observers
 */
import type { FinishReason, TokenUsage } from './generateText.js';
import type { SpendBudget } from './runtime/spendBudget.js';
import { createContentSafeConsole } from '../core/logging/contentSafeConsole.js';
import { isContentSafeTelemetryEnabled } from '../core/logging/contentSafeTelemetry.js';

/** This module's fixed diagnostic origin; no runtime name enters telemetry. */
const console = createContentSafeConsole('observers');

/**
 * Payload delivered to a registered usage observer once an LLM call
 * resolves. Mirrors the agentos-side fields that downstream cost /
 * billing systems care about.
 */
export interface LlmUsageEvent {
  /** Resolved provider id (e.g. 'openai', 'anthropic', 'openrouter'). */
  provider: string;
  /** Resolved model id (e.g. 'gpt-6.2-sol', 'claude-sonnet-5-5'). */
  model: string;
  /**
   * Aggregated token usage for the call — promptTokens, completionTokens,
   * totalTokens, costUSD, cacheReadTokens, cacheCreationTokens.
   * Mirrors the `usage` field on the GenerateText/Object result.
   */
  usage: TokenUsage;
  /**
   * Opt-in source label set by the caller via the `source` option
   * (e.g. 'narrator_turn', 'companion_reply', 'world_compile_job').
   * Hosts use this to tag emitted rows with their own meter_key.
   */
  source?: string;
  /**
   * Depth of this fallback attempt, starting at 1. Absent on the primary.
   * Two attempts at the same depth can have separate usage events.
   */
  fallbackDepth?: number;
  /**
   * The text result's reason. A filter gives `content_filter` even when
   * the model sent no refusal message. A billed failure gives `error`.
   */
  finishReason?: FinishReason;
  /**
   * True when the model sent a refusal message. A whole message gives
   * `stop`. A cap or filter can cut it short (`length` or `content_filter`).
   * If output guards block the message, the event keeps `refused` and
   * reports `error` (a session's event is written before its guards judge,
   * and keeps the reason). The root span sets `agentos.api.guard_blocked`.
   * A stream failure or an abort while guards judge the message omits
   * `refused`. A caller abort also sets `aborted` on a stream.
   */
  refused?: true;
  /**
   * True when the caller's `abortSignal` ended a `streamText` call (`finishReason` is then `'error'`). An aborted call fires an
   * event when it used anything: a stream aborted after the provider read the request reports the input it billed and
   * the output streamed before the abort. Absent on a call that was not aborted.
   */
  aborted?: true;
  /**
   * True when `usage.completionTokens` holds an estimate rather than the provider's count
   * (`usage.completionTokensEstimated`): a stream that was cut or stopped before the provider sent its output count
   * reports the characters it had streamed at four characters a token. Anthropic sends the output count only on its
   * final `message_delta`, so an Anthropic answer that ends after `message_start` and before that reports its input and
   * cache counts exactly and its output this way. Absent when every count in `usage` is the provider's own.
   */
  usageEstimated?: true;
  /**
   * Which agentos surface fired the event. Lets a single observer
   * route generateText, generateObject, generateImage, embedText, etc.
   * into different meters when needed.
   */
  surface:
    | 'generateText'
    | 'generateObject'
    | 'streamText'
    | 'streamObject'
    | 'embedText'
    | 'generateImage';
  /**
   * Milliseconds from the start of the call to this event. For `generateText`
   * and `streamText`, the serving attempt includes time spent on earlier
   * attempts. A billed failure can have its own event with the same start.
   * Use the serving event for latency. Adding durations counts time twice.
   * Input guards and the check of a finished reply run around the call and
   * are not in it. The check of a refusal message is.
   * A GMI session times each model call separately.
   */
  durationMs?: number;
  /**
   * Milliseconds from the same start as `durationMs` to the first part
   * `streamText` yields, including a tool call. This includes the wait for
   * failed providers. Absent for calls or attempts that yield no part.
   */
  ttfbMs?: number;
  /**
   * Upstream host that actually served the call when the provider is an
   * aggregator (OpenRouter: Groq, DeepInfra, ...). Mirrors the
   * `servingProvider` response telemetry; absent for direct providers
   * and surfaces that don't track it.
   */
  servingProvider?: string;
  /**
   * The account the call ran for: the account its spend budget names
   * (`SpendBudgetOptions.accountId`, the nearest one up the `parent` chain), or
   * else what the call's `accountIdOf` option answers. Absent when neither names one,
   * so a host can tag its rows without inferring the account.
   */
  accountId?: string;
}

/** What a call's `accountIdOf` option is told about the usage event it names an account for. */
export interface LlmUsageAccountContext {
  /** The event's provider id. */
  provider: string;
  /** The event's model id. */
  model: string;
  /** The event's source label, when the call set one. */
  source?: string;
  /** The surface firing the event. */
  surface: LlmUsageEvent['surface'];
}

/**
 * Names the account of a call whose spend budget names none. Asked for each usage event that is about to reach an
 * observer, so it runs on the LLM call path and returns at once. Returning `undefined` or an empty string leaves
 * {@link LlmUsageEvent.accountId} absent, and so does throwing: the throw is logged by its built-in error type alone
 * and the call goes on. A promise is no account either; one that rejects is handled and logged the same way.
 */
export type LlmUsageAccountResolver = (context: LlmUsageAccountContext) => string | undefined;

/**
 * Where a call's usage events read their account.
 *
 * @internal
 */
export interface LlmUsageAccountSource {
  /** The call's spend budget. */
  budget?: SpendBudget;
  /** The call's `accountIdOf` option. */
  accountIdOf?: LlmUsageAccountResolver;
}

/**
 * Observer callback signature. May return a promise; agentos waits on
 * it only with `void` (no backpressure on the LLM call path).
 */
export type LlmUsageObserver = (event: LlmUsageEvent) => void | Promise<void>;

let globalObserver: LlmUsageObserver | null = null;

/**
 * Register (or clear) the process-wide LLM usage observer.
 *
 * Hosts typically call this once at app boot:
 *
 *   ```ts
 *   setGlobalLlmObserver((event) => {
 *     recordFoundationUsageEvent({
 *       meterKey: event.source ?? 'llm.call',
 *       providerKey: event.provider,
 *       modelKey: event.model,
 *       quantity: event.usage.costUSD ?? 0,
 *       unit: 'usd',
 *     });
 *   });
 *   ```
 *
 * Passing `null` clears the observer (useful in tests).
 *
 * While content-safe telemetry is on (`enableContentSafeTelemetry`), the observer is not called;
 * read usage from the call's result instead.
 *
 * @param observer - The observer callback, or null to clear.
 */
export function setGlobalLlmObserver(observer: LlmUsageObserver | null): void {
  globalObserver = observer;
}

/**
 * Returns the currently-registered global observer, or null when
 * unregistered. Exposed so internal agentos code can short-circuit
 * the dispatcher when nothing is wired (saves the allocation +
 * try/catch on every LLM call).
 *
 * @internal
 */
export function getGlobalLlmObserver(): LlmUsageObserver | null {
  return globalObserver;
}

/** The account an event's call names: its budget's, or else its resolver's, whose failure leaves the event without one. */
function accountIdOfEvent(event: LlmUsageEvent, account: LlmUsageAccountSource): string | undefined {
  const fromBudget = account.budget?.accountIdForUsage();
  if (fromBudget !== undefined || !account.accountIdOf) return fromBudget;
  try {
    const named: unknown = account.accountIdOf({
      provider: event.provider,
      model: event.model,
      ...(event.source !== undefined ? { source: event.source } : {}),
      surface: event.surface,
    });
    if (named !== null && (typeof named === 'object' || typeof named === 'function') && typeof (named as { then?: unknown }).then === 'function') {
      // A promise is no account, and a rejected one must not become an unhandled rejection.
      void Promise.resolve(named).catch((err: unknown) => warnResolverFailed('rejected', err));
      return undefined;
    }
    return typeof named === 'string' && named !== '' ? named : undefined;
  } catch (err) {
    warnResolverFailed('threw', err);
    return undefined;
  }
}

/**
 * Logs one line for a failed `accountIdOf`, naming a fixed error type alone: the message, and the `name` a host can
 * set on its error, can hold the account or a person's details.
 */
function warnResolverFailed(how: 'threw' | 'rejected', err: unknown): void {
  let kind: string;
  try {
    kind =
      err instanceof TypeError ? 'TypeError'
      : err instanceof RangeError ? 'RangeError'
      : err instanceof SyntaxError ? 'SyntaxError'
      : err instanceof ReferenceError ? 'ReferenceError'
      : err instanceof URIError ? 'URIError'
      : err instanceof EvalError ? 'EvalError'
      : err instanceof Error ? 'Error'
      : typeof err;
  } catch {
    // `instanceof` throws for a revoked proxy; `typeof` never throws.
    kind = typeof err;
  }
  // eslint-disable-next-line no-console
  console.warn(`[agentos.onUsage] accountIdOf ${how} ${kind}; the event carries no accountId`);
}

/**
 * Internal dispatcher called by every agentos LLM-resolving surface
 * (generateText/generateObject/etc.) immediately before returning to
 * the caller. Fire-and-forget — errors thrown by the host observer
 * are caught + logged to stderr so a misbehaving observer can never
 * crash the LLM call path.
 *
 * No-op when no observer is registered, and while content-safe telemetry is on.
 *
 * @param event - The event. An `accountId` set on it stays.
 * @param account - Where the event reads its account when it carries none: read only here, past the no-op checks, so a
 *   host's `accountIdOf` is not asked for an event nothing will hear.
 *
 * @internal
 */
export function fireLlmUsageObserver(event: LlmUsageEvent, account?: LlmUsageAccountSource): void {
  if (isContentSafeTelemetryEnabled()) return;
  const cb = globalObserver;
  if (!cb) return;
  try {
    const accountId = event.accountId === undefined && account ? accountIdOfEvent(event, account) : undefined;
    // Whoever fires it, an event says when a count in it is an estimate.
    const estimated = event.usageEstimated === undefined && event.usage?.completionTokensEstimated === true;
    const result = cb(accountId === undefined && !estimated ? event : {
      ...event,
      ...(accountId !== undefined ? { accountId } : {}),
      ...(estimated ? { usageEstimated: true as const } : {}),
    });
    if (result && typeof (result as Promise<void>).then === 'function') {
      void (result as Promise<void>).catch((err) => {
        // eslint-disable-next-line no-console
        console.warn('[agentos.onUsage] observer promise rejected:', err);
      });
    }
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn('[agentos.onUsage] observer threw synchronously:', err);
  }
}
