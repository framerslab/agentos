/**
 * @module api/runtime/stepHooks
 *
 * The two hooks around a model step of `generateText()` and `streamText()`. Both loops run them here, so a hook is told
 * the same about a step, and what it returns is taken the same way, whichever function made the call.
 * `__tests__/call-loop-contract.test.ts` compares the two.
 */
import type { CacheDiagnostics } from '../../core/llm/providers/IProvider.js';
import type { ITool } from '../../core/tools/ITool.js';
import { createContentSafeConsole } from '../../core/logging/contentSafeConsole.js';
import type { GenerateTextOptions, GenerationHookContext, TokenUsage } from '../generateText.js';
import { markHookStop } from './callerStop.js';

const consoleOf = {
  generateText: createContentSafeConsole('generate_text'),
  streamText: createContentSafeConsole('stream_text'),
} as const;

/** The step a hook runs beside. */
interface HookedStep {
  /** The function whose step it is; a log line names it. */
  source: keyof typeof consoleOf;
  /** The options of the call: its hooks, and what a hook's error does. */
  opts: GenerateTextOptions;
  /** The step's index in the whole call. */
  step: number;
}

/** A hook that failed stops the call under `hookErrors: 'throw'`; otherwise the step goes on as if there were none. */
function hookFailed({ source, opts }: HookedStep, hook: string, error: unknown): void {
  if (opts.hookErrors === 'throw') throw markHookStop(error);
  consoleOf[source].warn(`[agentos] ${hook} hook error:`, error);
}

type Message = Record<string, unknown>;

/** The conversation a step's request carries, as `onBeforeGeneration` leaves it. The call's own is not changed. */
export async function beforeGeneration(
  run: HookedStep & { messages: Message[]; tools: ReadonlyMap<string, ITool>; route: { providerId: string; modelId: string } },
): Promise<Message[]> {
  const { opts, step, messages, tools, route } = run;
  if (!opts.onBeforeGeneration) return messages;
  try {
    const left = await opts.onBeforeGeneration({
      messages: [...messages] as unknown as GenerationHookContext['messages'],
      system: opts.system,
      tools: Array.from(tools.values()),
      model: route.modelId,
      provider: route.providerId,
      step,
      prompt: opts.prompt ?? opts._continuation?.prompt,
    });
    if (left) return left.messages as unknown as Message[];
  } catch (error) {
    hookFailed(run, 'onBeforeGeneration', error);
  }
  return messages;
}

/**
 * A step's text and tool calls, as `onAfterGeneration` leaves them. The hook replaces the text, and drops the calls by
 * returning none; it does not edit one.
 */
export async function afterGeneration<Call>(
  run: HookedStep & {
    text: string;
    toolCalls: Call[];
    /** What this step used, not the call so far. */
    usage: TokenUsage;
    /** The step's cache verdict, when its provider gave one. */
    cacheDiagnostics?: CacheDiagnostics | null;
  },
): Promise<{ text: string; toolCalls: Call[] }> {
  const { opts, step, text, toolCalls, usage, cacheDiagnostics } = run;
  if (!opts.onAfterGeneration) return { text, toolCalls };
  try {
    const left = await opts.onAfterGeneration({
      text,
      toolCalls: toolCalls.map((call) => {
        const { name, function: fn } = call as { name?: string; function?: { name?: string; arguments?: unknown } };
        return { name: fn?.name ?? name ?? '', args: fn?.arguments ?? '{}' };
      }),
      usage,
      step,
      ...(cacheDiagnostics !== undefined ? { cacheDiagnostics } : {}),
    });
    if (left) return { text: left.text, toolCalls: left.toolCalls?.length === 0 ? [] : toolCalls };
  } catch (error) {
    hookFailed(run, 'onAfterGeneration', error);
  }
  return { text, toolCalls };
}
