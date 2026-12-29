/**
 * @file buildLlmCaller.ts
 * @description Factory that creates an `llmCaller` function for any provider.
 *
 * Supports all 16+ AgentOS providers including CLI-based providers
 * (claude-code-cli, gemini-cli), which take no apiKey option (claude-code-cli
 * runs bare mode and reads ANTHROPIC_API_KEY itself). Uses the
 * existing `resolveModelOption → resolveProvider → createProviderManager`
 * chain so all provider-specific logic (auth, subprocess, fallback) is
 * handled transparently.
 *
 * Usage:
 * ```ts
 * const caller = await buildLlmCaller({ provider: 'claude-code-cli', model: 'claude-opus-5-5' });
 * const response = await caller('You are a planner.', 'Research AI papers');
 * ```
 */

import { openAIReasoningRoom } from '../../core/llm/providers/implementations/openaiModelFamilies.js';
import type { PlannerConfig } from './types.js';

/**
 * Options for building an LLM caller function.
 *
 * At minimum, provide `provider` OR `model` (or both).
 * If neither is provided, auto-detection from env vars kicks in; an `apiKey`
 * or `baseUrl` is then refused, since it would go to the provider detected.
 */
export interface BuildLlmCallerOptions {
  /** Provider ID: 'openai', 'anthropic', 'claude-code-cli', 'gemini-cli', etc. */
  provider?: string;
  /** Model ID: 'gpt-6.2-sol', 'claude-opus-5-5', 'gemini-3.8-flash', etc. */
  model?: string;
  /** API key override (not needed for CLI providers). */
  apiKey?: string;
  /** Base URL override (e.g. for OpenRouter, Ollama). */
  baseUrl?: string;
  /** Temperature for planning calls. Default: 0.3. */
  temperature?: number;
  /** Max tokens for planning calls. Default: 4096, and 8192 on a GPT-6 model, which reasons inside the cap. */
  maxTokens?: number;
}

/** What a caller's options resolve by: with their key and base URL, so neither goes to a provider they do not name. */
const targetOf = ({ provider, model, apiKey, baseUrl }: BuildLlmCallerOptions) => ({ provider, model, apiKey, baseUrl });

/** The shape of the llmCaller function used by MissionPlanner. */
export type LlmCallerFn = PlannerConfig['llmCaller'];

/**
 * Build an `llmCaller` function for any AgentOS-supported provider.
 *
 * This uses the full provider resolution chain:
 *   resolveModelOption → resolveProvider → createProviderManager → getProvider
 *
 * Works with all provider types:
 * - API providers (openai, anthropic, groq, together, mistral, xai, openrouter)
 * - CLI providers (claude-code-cli, gemini-cli) — take no apiKey option; claude-code-cli
 *   runs bare mode, which reads ANTHROPIC_API_KEY, an apiKeyHelper or cloud credentials
 * - Local providers (ollama) — requires OLLAMA_BASE_URL
 *
 * The returned function has the signature `(system: string, user: string) => Promise<string>`.
 *
 * @param options - Provider, model, and optional credential overrides.
 * @returns A caller function compatible with `PlannerConfig.llmCaller`.
 */
export async function buildLlmCaller(options: BuildLlmCallerOptions = {}): Promise<LlmCallerFn> {
  // Lazy imports to avoid loading heavy modules at module level
  const { resolveModelOption, resolveProvider, createProviderManager } = await import(
    /* webpackIgnore: true */
    '../../api/model.js'
  );

  const temperature = options.temperature ?? 0.3;

  // Resolve provider + model via the standard 3-tier chain
  const { providerId, modelId } = resolveModelOption(targetOf(options), 'text');

  const resolved = resolveProvider(providerId, modelId, {
    apiKey: options.apiKey,
    baseUrl: options.baseUrl,
  });

  // Create and initialize the provider manager
  const manager = await createProviderManager(resolved);
  const provider = manager.getProvider(resolved.providerId);
  if (!provider) {
    throw new Error(`Provider "${resolved.providerId}" could not be initialized.`);
  }

  // A plan needs 4,096 tokens; a GPT-6 model gets more for the reasoning that shares the cap.
  const maxTokens = options.maxTokens ?? openAIReasoningRoom(resolved.modelId, 4096).maxTokens;

  // Return a caller function that wraps generateCompletion
  return async (system: string, user: string): Promise<string> => {
    const response = await provider.generateCompletion(
      resolved.modelId,
      [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      {
        temperature,
        maxTokens,
        responseFormat: undefined, // Let the provider decide (some don't support JSON mode)
      },
    );

    const content = response.choices?.[0]?.message?.content;
    if (typeof content === 'string') {
      return content;
    }
    if (Array.isArray(content)) {
      return content
        .map((part) => (part?.type === 'text' && typeof part.text === 'string' ? part.text : ''))
        .join('');
    }
    return '';
  };
}

/**
 * Build separate planner and execution callers with potentially different providers.
 *
 * @param plannerOptions - Options for the ToT planning model (strong reasoning).
 * @param executionOptions - Options for agent node execution (can be different).
 * @returns Object with `plannerCaller` and `executionCaller`.
 *
 * @example
 * ```ts
 * const { plannerCaller, executionCaller } = await buildSplitCallers(
 *   { provider: 'claude-code-cli', model: 'claude-opus-5-5' },   // Strong for planning
 *   { provider: 'openai', model: 'gpt-6.2-sol' },                      // Fast for execution
 * );
 *
 * const planner = new MissionPlanner({
 *   llmCaller: executionCaller,
 *   plannerLlmCaller: plannerCaller,
 *   plannerModel: 'claude-opus-5-5',
 *   executionModel: 'gpt-6.2-sol',
 *   ...
 * });
 * ```
 */
export async function buildSplitCallers(
  plannerOptions: BuildLlmCallerOptions,
  executionOptions?: BuildLlmCallerOptions,
): Promise<{
  plannerCaller: LlmCallerFn;
  executionCaller: LlmCallerFn;
  plannerModel: string;
  executionModel: string;
}> {
  const { resolveModelOption } = await import(
    /* webpackIgnore: true */
    '../../api/model.js'
  );

  const plannerResolved = resolveModelOption(targetOf(plannerOptions), 'text');

  const execOpts = executionOptions ?? plannerOptions;
  const execResolved = resolveModelOption(targetOf(execOpts), 'text');

  const plannerCaller = await buildLlmCaller(plannerOptions);
  const executionCaller =
    executionOptions
      ? await buildLlmCaller(executionOptions)
      : plannerCaller;

  return {
    plannerCaller,
    executionCaller,
    plannerModel: `${plannerResolved.providerId}/${plannerResolved.modelId}`,
    executionModel: `${execResolved.providerId}/${execResolved.modelId}`,
  };
}
