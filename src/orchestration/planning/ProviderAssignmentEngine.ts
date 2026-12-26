/**
 * @file ProviderAssignmentEngine.ts
 * @description Assigns LLM providers and models to graph nodes.
 *
 * Five strategies:
 *   best     — top model from each provider
 *   cheapest — cheapest model from each provider
 *   balanced — complexity-based tier selection
 *   explicit — user-specified per-node assignments
 *   mixed    — explicit overrides with a fallback strategy
 */

import type { GraphNode } from '../ir/types.js';
import {
  OPENAI_DEFAULT_TEXT_MODEL,
  OPENAI_GENERAL_TEXT_MODEL,
  OPENAI_SMALL_TEXT_MODEL,
} from '../../core/llm/providers/implementations/openaiModelFamilies.js';
import type { ProviderStrategyConfig, NodeProviderAssignment, ExplicitAssignment } from './types.js';

/**
 * Each provider's strong (`text`) and cheap model: the models of PROVIDER_DEFAULTS
 * in api/runtime/provider-defaults.ts, inlined to avoid a circular dependency
 * across package boundaries, except OpenRouter's and Venice's strong models.
 * PROVIDER_DEFAULTS gives a model-less OpenRouter call `openai/gpt-6-luna`
 * and a model-less Venice call `z-ai-glm-5-3-flash`; the `best` strategy and
 * strong tier use `openai/gpt-6.2-sol` and `z-ai-glm-5-3`.
 */
const DEFAULTS: Record<string, { text: string; cheap: string }> = {
  openai: { text: OPENAI_DEFAULT_TEXT_MODEL, cheap: OPENAI_SMALL_TEXT_MODEL },
  anthropic: { text: 'claude-sonnet-5-5', cheap: 'claude-haiku-5-5' },
  // gemini-2.0-flash is retired (HTTP 404, probed 2026-09-29).
  gemini: { text: 'gemini-3.8-flash', cheap: 'gemini-3.5-flash-lite' },
  ollama: { text: 'llama3.2', cheap: 'llama3.2' },
  openrouter: { text: `openai/${OPENAI_GENERAL_TEXT_MODEL}`, cheap: `openai/${OPENAI_SMALL_TEXT_MODEL}` },
  groq: { text: 'llama-3.3-70b-versatile', cheap: 'gemma2-9b-it' },
  together: {
    text: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
    cheap: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
  },
  mistral: { text: 'mistral-large-latest', cheap: 'mistral-small-latest' },
  xai: { text: 'grok-4.20-0309-non-reasoning', cheap: 'grok-4.3' },
  venice: { text: 'z-ai-glm-5-3', cheap: 'z-ai-glm-5-3-flash' },
  bf16: { text: 'deepseek/deepseek-v4.1-flash-uncensored', cheap: 'qwen/qwen4-35b-a3b-uncensored' },
  minimax: { text: 'MiniMax-M3.1-Flash', cheap: 'MiniMax-M3.1-Flash' },
};

/*
 * Provider preference per tier, first choice first; pickProvider() rotates
 * over the ones that are available. Every provider in DEFAULTS is listed in
 * each order, or a strategy never assigns it beside another provider. MiniMax
 * comes after the hosted providers listed before it and ahead of local Ollama,
 * as auto-detection ranks a MiniMax key after the other API keys; its place
 * ranks neither price nor quality.
 */

/** The `best` strategy and the balanced strategy's strong tier. */
const STRONG_ORDER = ['anthropic', 'openai', 'openrouter', 'gemini', 'groq', 'xai', 'venice', 'bf16', 'mistral', 'together', 'minimax', 'ollama'];

/** The `cheapest` strategy and the balanced strategy's cheap tier. */
const CHEAP_ORDER = ['groq', 'gemini', 'openai', 'openrouter', 'together', 'mistral', 'xai', 'venice', 'bf16', 'anthropic', 'minimax', 'ollama'];

/** The balanced strategy's standard tier. */
const STANDARD_ORDER = ['openai', 'openrouter', 'anthropic', 'gemini', 'groq', 'mistral', 'xai', 'venice', 'bf16', 'together', 'minimax', 'ollama'];

/** Node with an optional complexity annotation from the planner. */
type AnnotatedNode = GraphNode & { complexity?: number };

/**
 * Assigns LLM providers and models to graph nodes based on strategy.
 */
export class ProviderAssignmentEngine {
  private readonly availableProviders: string[];
  private readonly rotation = new Map<string, number>();

  constructor(availableProviders: string[]) {
    // Prefer providers we have defaults for, fall back to raw list
    const known = availableProviders.filter((p) => p in DEFAULTS);
    this.availableProviders = known.length > 0 ? known : availableProviders;
  }

  /**
   * Assign providers/models to all nodes in a graph.
   *
   * @param nodes - Graph nodes, optionally annotated with `complexity` (0-1).
   * @param config - Strategy configuration.
   */
  assign(nodes: AnnotatedNode[], config: ProviderStrategyConfig): NodeProviderAssignment[] {
    switch (config.strategy) {
      case 'best':
        return nodes.map((n) => this.assignBest(n));
      case 'cheapest':
        return nodes.map((n) => this.assignCheapest(n));
      case 'balanced':
        return nodes.map((n) => this.assignBalanced(n));
      case 'explicit':
        return nodes.map((n) => this.assignExplicit(n, config.assignments ?? {}));
      case 'mixed':
        return nodes.map((n) =>
          this.assignMixed(n, config.assignments ?? {}, config.fallback ?? 'balanced'),
        );
      default:
        return nodes.map((n) => this.assignBalanced(n));
    }
  }

  /** Check whether all required providers are available (have API keys). */
  checkAvailability(assignments: NodeProviderAssignment[]): {
    available: boolean;
    missing: string[];
  } {
    const requiredProviders = new Set(assignments.map((a) => a.provider));
    const missing = [...requiredProviders].filter((p) => !this.availableProviders.includes(p));
    return { available: missing.length === 0, missing };
  }

  // ---------------------------------------------------------------------------
  // Strategy implementations
  // ---------------------------------------------------------------------------

  private assignBest(node: AnnotatedNode): NodeProviderAssignment {
    const provider = this.pickProvider('best', STRONG_ORDER);
    const defaults = DEFAULTS[provider];
    return {
      nodeId: node.id,
      provider,
      model: defaults?.text ?? OPENAI_GENERAL_TEXT_MODEL,
      complexity: node.complexity ?? 0.5,
      reason: 'best strategy: top model',
    };
  }

  private assignCheapest(node: AnnotatedNode): NodeProviderAssignment {
    const provider = this.pickProvider('cheapest', CHEAP_ORDER);
    const defaults = DEFAULTS[provider];
    return {
      nodeId: node.id,
      provider,
      model: defaults?.cheap ?? defaults?.text ?? OPENAI_SMALL_TEXT_MODEL,
      complexity: node.complexity ?? 0.5,
      reason: 'cheapest strategy: cheapest model',
    };
  }

  private assignBalanced(node: AnnotatedNode): NodeProviderAssignment {
    const complexity = node.complexity ?? 0.5;
    const tier =
      complexity < 0.3
        ? 'cheap'
        : complexity >= 0.7
          ? 'strong'
          : 'standard';
    const provider =
      tier === 'cheap'
        ? this.pickProvider('balanced:cheap', CHEAP_ORDER)
        : tier === 'strong'
          ? this.pickProvider('balanced:strong', STRONG_ORDER)
          : this.pickProvider('balanced:standard', STANDARD_ORDER);
    const defaults = DEFAULTS[provider];

    const model =
      tier === 'cheap'
        ? (defaults?.cheap ?? OPENAI_SMALL_TEXT_MODEL)
        : (defaults?.text ?? OPENAI_GENERAL_TEXT_MODEL);

    return {
      nodeId: node.id,
      provider,
      model,
      complexity,
      reason: `balanced strategy: complexity ${complexity.toFixed(2)} → ${tier} model`,
    };
  }

  private assignExplicit(
    node: AnnotatedNode,
    assignments: Record<string, ExplicitAssignment>,
  ): NodeProviderAssignment {
    const explicit = assignments[node.id] ?? assignments._default;
    if (explicit) {
      const defaults = DEFAULTS[explicit.provider];
      return {
        nodeId: node.id,
        provider: explicit.provider,
        model: explicit.model ?? defaults?.text ?? OPENAI_GENERAL_TEXT_MODEL,
        complexity: node.complexity ?? 0.5,
        reason: 'explicit assignment',
      };
    }
    // No explicit assignment — fall back to balanced
    return this.assignBalanced(node);
  }

  private assignMixed(
    node: AnnotatedNode,
    assignments: Record<string, ExplicitAssignment>,
    fallback: string,
  ): NodeProviderAssignment {
    // Check for explicit assignment first
    if (assignments[node.id] || assignments._default) {
      return this.assignExplicit(node, assignments);
    }

    // Fall back to named strategy
    switch (fallback) {
      case 'best':
        return this.assignBest(node);
      case 'cheapest':
        return this.assignCheapest(node);
      default:
        return this.assignBalanced(node);
    }
  }

  /** Pick a provider from the preferred list, rotating to avoid pinning all nodes to one provider. */
  private pickProvider(bucket: string, preferred?: string[]): string {
    const candidates =
      preferred?.filter((provider) => this.availableProviders.includes(provider))
        ?? this.availableProviders;

    const pool = candidates.length > 0 ? candidates : this.availableProviders;
    if (pool.length === 0) return 'openai';

    const cursor = this.rotation.get(bucket) ?? 0;
    const provider = pool[cursor % pool.length] ?? pool[0] ?? 'openai';
    this.rotation.set(bucket, cursor + 1);
    return provider;
  }
}
