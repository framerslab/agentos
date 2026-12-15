/**
 * @fileoverview Policy-aware model router that selects uncensored LLMs for
 * mature/private-adult content policy tiers.
 *
 * For safe/standard tiers (or when no policy tier is specified), the router
 * delegates to an optional base router or returns null, letting the caller
 * fall back to its own default model. For mature/private-adult tiers, it
 * consults the {@link UncensoredModelCatalog} and returns a catalog model
 * wrapped in a minimal {@link ModelRouteResult}.
 *
 * @module core/llm/routing/PolicyAwareRouter
 */

import type { IModelRouter, ModelRouteParams, ModelRouteResult } from './IModelRouter';
import type { ModelInfo } from '../providers/IProvider';
import type {
  UncensoredModelCatalog,
  PolicyTier,
} from './UncensoredModelCatalog';
import {
  canonicalCapability,
  catalogEntryHasCapability,
  findCatalogTextModel,
} from './UncensoredModelCatalog';

/**
 * Manual override map: policyTier -> fixed modelId.
 * When provided, bypasses catalog lookup for the specified tier.
 */
export type PolicyOverrides = Partial<Record<PolicyTier, string>>;

/**
 * Escalation strategy for mature and private-adult tiers:
 * - `'tier-default'` (default): every call on a mature or private-adult tier
 *   routes directly to the uncensored catalog.
 * - `'on-demand'`: calls with no `contentIntent` or `contentIntent: 'general'`
 *   delegate to the base router (or return `null` so the caller's mainstream
 *   model serves them); only `'romantic'`, `'erotic'`, `'violent'`, or
 *   `'horror'` intents escalate to the uncensored catalog.
 */
export type EscalationMode = 'tier-default' | 'on-demand';

/** Optional configuration passed as the 5th argument to {@link PolicyAwareRouter}. */
export interface PolicyAwareRouterOptions {
  /**
   * Escalation mode for mature and private-adult tiers.
   * @default 'tier-default'
   */
  escalationMode?: EscalationMode;
  /**
   * Optional explicit set or list of provider IDs with configured credentials
   * (e.g. `new Set(['openrouter', 'xai', 'venice'])`). Used when the caller
   * supplies neither `params.availableProviders` nor non-empty
   * `availableModels`.
   */
  availableProviders?: ReadonlySet<string> | readonly string[];
}

/** Legacy default when neither runtime providers nor catalog env keys are configured. */
const DEFAULT_OPENROUTER_PROVIDERS: ReadonlySet<string> = new Set(['openrouter']);

function toProviderSet(
  providers: ReadonlySet<string> | readonly string[] | undefined,
): ReadonlySet<string> | undefined {
  if (!providers) return undefined;
  return providers instanceof Set ? providers : new Set(providers);
}

function normalizeModelExclusion(id: string): string {
  return id.trim().toLowerCase();
}

function isModelExcluded(
  providerId: string,
  modelId: string,
  excluded: ReadonlySet<string>,
): boolean {
  if (excluded.size === 0) return false;
  const bare = normalizeModelExclusion(modelId);
  const prov = normalizeModelExclusion(providerId);
  if (excluded.has(bare) || excluded.has(`${prov}:${bare}`) || excluded.has(`${prov}/${bare}`)) {
    return true;
  }
  const colonPrefix = `${prov}:`;
  if (bare.startsWith(colonPrefix) && excluded.has(bare.slice(colonPrefix.length))) {
    return true;
  }
  return false;
}

/**
 * Policy-aware router that wraps an optional base router and injects
 * uncensored model selection for mature/private-adult policy tiers.
 */
export class PolicyAwareRouter implements IModelRouter {
  public readonly routerId = 'policy_aware_router_v1';

  private readonly catalog: UncensoredModelCatalog;
  private readonly baseRouter: IModelRouter | null;
  private readonly overrides: PolicyOverrides;
  private readonly defaultPolicyTier: PolicyTier | undefined;
  private readonly _escalationMode: EscalationMode;
  private readonly configuredAvailableProviders?: ReadonlySet<string>;

  /**
   * @param catalog - Uncensored model catalog for mature/private-adult lookup.
   * @param baseRouter - Optional delegate for safe/standard tiers and on-demand mainstream turns.
   * @param overrides - Per-tier model ID overrides that bypass catalog lookup.
   * @param defaultPolicyTier - Fallback tier when params.policyTier is absent.
   * @param options - Optional router settings such as `escalationMode` and `availableProviders`.
   */
  constructor(
    catalog: UncensoredModelCatalog,
    baseRouter?: IModelRouter | null,
    overrides?: PolicyOverrides,
    defaultPolicyTier?: PolicyTier,
    options?: PolicyAwareRouterOptions,
  ) {
    this.catalog = catalog;
    this.baseRouter = baseRouter ?? null;
    this.overrides = overrides ?? {};
    this.defaultPolicyTier = defaultPolicyTier;
    this._escalationMode = options?.escalationMode ?? this.baseRouter?.escalationMode ?? 'tier-default';
    this.configuredAvailableProviders = toProviderSet(options?.availableProviders);
  }

  /**
   * Escalation mode configured on this router (`'tier-default'` or `'on-demand'`).
   */
  get escalationMode(): EscalationMode {
    return this._escalationMode;
  }

  /**
   * The tier this router's selection applies when a request carries none. A
   * mature or private-adult default is routed here; a safe or standard
   * default hands the request to the base router unchanged, so the base's own
   * tier decides, and the wrapper's default stands only when the base has none.
   */
  get policyTier(): PolicyTier | undefined {
    const own = this.defaultPolicyTier;
    if (own === 'mature' || own === 'private-adult') return own;
    return this.baseRouter?.policyTier ?? own;
  }

  /**
   * No-op initialization. The PolicyAwareRouter is stateless beyond its
   * constructor arguments; it does not require async setup.
   */
  async initialize(
    _config: Record<string, any>,
    _providerManager: any,
    _promptEngine?: any,
  ): Promise<void> {
    // Intentionally empty: catalog is injected, no async work needed.
  }

  /**
   * Select a model based on the request's policy tier, escalation mode,
   * required capabilities, and available providers.
   *
   * - safe / standard / absent (no default): delegate to baseRouter or return null.
   * - mature / private-adult in `on-demand` mode (or `preferMainstream: true`) with
   *   absent or `'general'` `contentIntent`: delegate to baseRouter or return null.
   * - mature / private-adult otherwise: check overrides, then catalog filtered by
   *   available providers and capabilities, forwarding entry `requestParams` in metadata.
   */
  async selectModel(
    params: ModelRouteParams,
    availableModels?: ModelInfo[],
  ): Promise<ModelRouteResult | null> {
    const tier: PolicyTier | undefined =
      params.policyTier ?? this.defaultPolicyTier;

    // Safe / standard / absent tier: delegate or return null
    if (!tier || tier === 'safe' || tier === 'standard') {
      if (this.baseRouter) {
        return this.baseRouter.selectModel(params, availableModels);
      }
      return null;
    }

    // Mainstream-first escalation: keep general/untagged turns on the base
    // router (or caller default) unless the turn carries a non-general intent.
    const useOnDemand = params.preferMainstream ?? (this._escalationMode === 'on-demand');
    if (useOnDemand && (!params.contentIntent || params.contentIntent === 'general')) {
      if (this.baseRouter) {
        return this.baseRouter.selectModel(params, availableModels);
      }
      return null;
    }

    const excluded = new Set(
      (params.excludedModelIds ?? []).map(normalizeModelExclusion).filter(Boolean),
    );

    // Check per-tier override first (unless explicitly excluded by caller)
    const overrideModelId = this.overrides[tier];
    if (overrideModelId) {
      const catalogMatch = findCatalogTextModel(overrideModelId);
      const overrideProviderId = catalogMatch?.providerId ?? 'openrouter';
      if (!isModelExcluded(overrideProviderId, overrideModelId, excluded)) {
        return this.buildResult(
          overrideModelId,
          overrideProviderId,
          `Override for ${tier} tier`,
          catalogMatch?.requestParams ? { requestParams: catalogMatch.requestParams } : undefined,
        );
      }
    }

    const availableProviders = this.resolveAvailableProviders(params, availableModels);
    const intent = params.contentIntent;
    const rawLadder = this.catalog.getFallbackLadder(tier, {
      ...(tier === 'private-adult' ? { contentIntent: 'erotic' } : intent ? { contentIntent: intent } : {}),
      availableProviders,
    });
    const eligible = rawLadder.filter(
      (entry) =>
        availableProviders.has(entry.providerId) &&
        (!intent || entry.contentPermissions.includes(intent)) &&
        !isModelExcluded(entry.providerId, entry.modelId, excluded),
    );

    // Required capabilities filtering: when the caller needs specific
    // capabilities (e.g. `json_mode` for structured output), only return
    // uncensored models that explicitly support them. A capability matches
    // under either spelling, as in the fallback walk: a call with tools
    // requires `function_calling`, which the catalog lists as `tool_use`.
    const required = params.requiredCapabilities ?? [];
    if (required.length > 0) {
      const candidates = eligible.filter((entry) =>
        required.every((cap) => catalogEntryHasCapability(entry, cap)),
      );

      if (candidates.length > 0) {
        const pick = candidates[0];
        return this.buildResult(
          pick.modelId,
          pick.providerId,
          `Catalog selection for ${tier} tier with required capabilities [${required.join(', ')}] (${pick.displayName})`,
          pick.requestParams ? { requestParams: pick.requestParams } : undefined,
        );
      }

      // When only tool_use / function_calling prevented a match (and structured
      // json_mode was not requested), keep the turn on the tier's preferred
      // uncensored model instead of returning null and silently leaking a
      // private-adult / erotic turn to a censored provider. `omitTools` tells
      // generateText to strip tool definitions for this non-tool_use model.
      const onlyToolUseRequired = required.every((cap) => canonicalCapability(cap) === 'tool_use');
      if (onlyToolUseRequired) {
        const preferred = eligible[0];
        if (preferred) {
          return this.buildResult(
            preferred.modelId,
            preferred.providerId,
            `Catalog selection for ${tier} tier without tool_use-capable explicit model (${preferred.displayName})`,
            {
              omitTools: true,
              ...(preferred.requestParams ? { requestParams: preferred.requestParams } : {}),
            },
          );
        }
      }

      // No uncensored model supports the required capabilities. Fall through
      // to the base router so a JSON-capable censored model can handle this
      // call. Structured output is more important than uncensored routing
      // for world-building / schema-shaped responses; explicit prose routing
      // still kicks in downstream for narrator / companion turns.
      if (this.baseRouter) {
        return this.baseRouter.selectModel(params, availableModels);
      }
      return null;
    }

    // No required capabilities — use the highest-ranked available model for the tier
    const entry = eligible[0];
    if (entry) {
      return this.buildResult(
        entry.modelId,
        entry.providerId,
        `Catalog selection for ${tier} tier (${entry.displayName})`,
        entry.requestParams ? { requestParams: entry.requestParams } : undefined,
      );
    }

    if (this.baseRouter) {
      return this.baseRouter.selectModel(params, availableModels);
    }
    return null;
  }

  /**
   * Determine which catalog providers are currently eligible to serve requests.
   *
   * Precedence:
   * 1. Explicit `params.availableProviders` on the call.
   * 2. Providers named by non-empty `availableModels`.
   * 3. Explicit `options.availableProviders` passed to the router constructor.
   * 4. Providers with configured credentials in `process.env`
   *    (`OPENROUTER_API_KEY`, `XAI_API_KEY`, `VENICE_API_KEY`) or `params.userApiKeys`.
   * 5. Legacy fallback: `new Set(['openrouter'])` so inline-only OpenRouter
   *    callers are never unexpectedly routed to direct `xai` or `venice`
   *    without credentials.
   */
  private resolveAvailableProviders(
    params: ModelRouteParams,
    availableModels?: ModelInfo[],
  ): ReadonlySet<string> {
    const paramProviders = toProviderSet(params.availableProviders);
    if (paramProviders) {
      return paramProviders;
    }
    if (availableModels && availableModels.length > 0) {
      return new Set(availableModels.map((m) => m.providerId).filter(Boolean));
    }
    if (this.configuredAvailableProviders) {
      return this.configuredAvailableProviders;
    }
    const envProviders = new Set<string>();
    if (typeof process !== 'undefined' && process.env) {
      if (process.env.OPENROUTER_API_KEY) envProviders.add('openrouter');
      if (process.env.XAI_API_KEY) envProviders.add('xai');
      if (process.env.VENICE_API_KEY) envProviders.add('venice');
    }
    if (params.userApiKeys) {
      for (const [provider, key] of Object.entries(params.userApiKeys)) {
        if (key && key.trim().length > 0) {
          envProviders.add(provider.trim().toLowerCase());
        }
      }
    }
    return envProviders.size > 0 ? envProviders : DEFAULT_OPENROUTER_PROVIDERS;
  }

  /**
   * Build a minimal {@link ModelRouteResult} with a stub provider.
   * The provider stub satisfies the interface contract while signalling to
   * upstream consumers that the actual provider instance must be resolved
   * from the provider manager using the returned providerId.
   */
  private buildResult(
    modelId: string,
    providerId: string,
    reasoning: string,
    extraMetadata?: Record<string, unknown>,
  ): ModelRouteResult {
    return {
      provider: {
        providerId,
        isInitialized: false,
        async initialize() {},
        async generateCompletion() {
          throw new Error('Stub provider — resolve via AIModelProviderManager');
        },
        // eslint-disable-next-line require-yield
        async *generateCompletionStream() {
          throw new Error('Stub provider — resolve via AIModelProviderManager');
        },
        async generateEmbeddings() {
          throw new Error('Stub provider — resolve via AIModelProviderManager');
        },
        async listAvailableModels() {
          return [];
        },
        async getModelInfo() {
          return undefined;
        },
        async checkHealth() {
          return { isHealthy: false };
        },
        async shutdown() {},
      },
      modelId,
      modelInfo: {
        modelId,
        providerId,
        capabilities: ['chat'],
      },
      reasoning,
      confidence: 0.85,
      metadata: { source: this.routerId, policyRouted: true, ...extraMetadata },
    };
  }
}
