/**
 * @module api/runtime/stepRequest
 *
 * The options a provider gets with one model request of `generateText()` or `streamText()`, on the native loop and in
 * prompt tool mode. The four requests are built here and nowhere else, so an option the caller sets reaches the
 * provider on each of them. `__tests__/call-loop-contract.test.ts` compares what they send.
 */
import type { ModelCompletionOptions } from '../../core/llm/providers/IProvider.js';
import type { GenerateTextOptions } from '../generateText.js';
import type { HeldCallOptions } from './spendBudget.js';

/** What a request carries beside the options of the call. */
export interface StepRequest {
  /** What the call's hold in its budget adds: the attempt report and the operation id. */
  held: HeldCallOptions;
  /** The call's `customModelParams`, as the provider and the route it goes to take them. */
  customModelParams?: Record<string, unknown>;
  /** The system blocks this library marked for caching itself; Anthropic's adapter checks each against the shortest prefix its model caches. */
  autoCacheFloorSystemBlockIndices: number[];
  /**
   * What the native loop adds. Prompt tool mode leaves it out: its tools are text in the messages, so there is no tool
   * to force and no cached tool prefix to diagnose.
   */
  native?: {
    /** The tools of the step, as the provider takes them. */
    tools: Array<Record<string, unknown>> | undefined;
    /** True when the router took the tools off the call: a forced choice among no tools is refused by the provider. */
    toolsTakenOff: boolean;
    /** The provider's id of the request before this one, which cache diagnostics compare with. */
    previousMessageId: string | null;
    /** The structured-output format of the call, as the provider it goes to takes it. */
    responseFormat?: unknown;
  };
}

/** The options of a call that go to the provider as they are, when the caller set them. */
const FORWARDED = [
  'topP',
  // Anthropic ignores the two penalties; OpenAI and OpenRouter honor them.
  'frequencyPenalty',
  'presencePenalty',
  // Left out, a thinking model answers without thinking. The provider decides whether and how each applies.
  'thinking',
  'effort',
  // `false` puts no cache mark on the wire; `{ ttl: '1h' }` asks for the long lifetime.
  'cache',
  // The key a conversation is routed by (OpenRouter's `session_id`); other providers ignore it.
  'sessionId',
  'promptCacheKey',
  'promptCacheRetention',
  'serviceTier',
  // A large output needs a longer limit than the provider's default, and an agent's time budget a shorter one.
  'requestTimeout',
  // The most requests the call sends, retries included, so a caller can settle the attempts it paid for.
  'maxAttempts',
] as const satisfies ReadonlyArray<keyof GenerateTextOptions & keyof ModelCompletionOptions>;

/**
 * The provider options of one model request.
 *
 * @param opts - The options of the call.
 * @param request - What this request carries beside them.
 */
export function stepProviderOptions(opts: GenerateTextOptions, request: StepRequest): ModelCompletionOptions {
  const { native } = request;
  const forwarded: Record<string, unknown> = {};
  for (const name of FORWARDED) {
    if (opts[name] !== undefined) forwarded[name] = opts[name];
  }
  // `promptCacheKey: 'auto'` derives the key from the conversation, by its session or its ledger's.
  const cacheSessionId = opts.promptCacheKey === 'auto' ? (opts.sessionId ?? opts.usageLedger?.sessionId) : undefined;
  const options: Record<string, unknown> = {
    ...(native ? { tools: native.tools } : {}),
    temperature: opts.temperature,
    maxTokens: opts.maxTokens,
    ...forwarded,
    ...(cacheSessionId !== undefined ? { promptCacheSessionId: cacheSessionId } : {}),
    ...(request.autoCacheFloorSystemBlockIndices.length > 0
      ? { autoCacheFloorSystemBlockIndices: request.autoCacheFloorSystemBlockIndices }
      : {}),
    // OpenAI's `store`; other providers ignore it.
    ...(typeof opts.store === 'boolean' ? { store: opts.store } : {}),
    // Fields of one vendor's API (OpenRouter's routing preferences, say), which the provider spreads over its body.
    ...(request.customModelParams !== undefined ? { customModelParams: request.customModelParams } : {}),
    // The caller's signal ends the request in flight.
    ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
    ...(native && opts.cacheDiagnostics ? { cacheDiagnostics: { previousMessageId: native.previousMessageId } } : {}),
    // Forced on every step, as the option says: a caller that forces a tool ends the loop with `maxSteps`.
    ...(native && !native.toolsTakenOff && opts.toolChoice !== undefined ? { toolChoice: opts.toolChoice } : {}),
    ...request.held,
    ...(native?.responseFormat ? { responseFormat: native.responseFormat } : {}),
  };
  return options as ModelCompletionOptions;
}
