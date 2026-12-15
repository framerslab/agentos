/**
 * @fileoverview Uncensored model catalog for policy-aware routing.
 *
 * Maps content policy tiers to curated lists of uncensored text and image
 * models available through OpenRouter, xAI, and Venice (text) and Replicate
 * (image). The catalog is the single source of truth consumed by
 * {@link PolicyAwareRouter} and {@link PolicyAwareImageRouter} to select
 * models that honour the agent's content policy without imposing upstream
 * safety filters.
 *
 * @module core/llm/routing/UncensoredModelCatalog
 */

// ---------------------------------------------------------------------------
// Shared policy types (re-exported for convenience)
// ---------------------------------------------------------------------------

/** Content policy tier governing model selection. */
export type PolicyTier = 'safe' | 'standard' | 'mature' | 'private-adult';

/** Finer-grained content intent hint within a policy tier. */
export type ContentIntent = 'general' | 'romantic' | 'erotic' | 'violent' | 'horror';

// ---------------------------------------------------------------------------
// Catalog entry
// ---------------------------------------------------------------------------

/** A single model entry in the uncensored catalog. */
export interface CatalogEntry {
  /** OpenRouter / Replicate model identifier. */
  modelId: string;
  /** Human-readable display name. */
  displayName: string;
  /** Provider that hosts this model (e.g. 'openrouter', 'replicate'). */
  providerId: string;
  /** Modality: 'text' for LLMs, 'image' for diffusion/GAN. */
  modality: 'text' | 'image';
  /** Quality tier used for preference ordering. */
  quality: 'high' | 'medium' | 'low';
  /** Content permission tags describing what the model allows. */
  contentPermissions: ContentIntent[];
  /** Provider-specific capability tags (e.g. 'face-consistency', 'video'). */
  capabilities: string[];
  /**
   * Context window in tokens, for text models. A fallback walk skips a leg
   * whose request does not fit.
   */
  contextWindow?: number;
  /**
   * Optional provider-specific request-body parameters forwarded as
   * `customModelParams` for this model only (for example OpenRouter ZDR
   * provider routing preferences or hybrid reasoning disable).
   */
  requestParams?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Catalog interface
// ---------------------------------------------------------------------------

/** Read-only catalog of uncensored models. */
export interface UncensoredModelCatalog {
  /**
   * Return all text model entries, optionally filtered.
   * @param filter - Optional quality or content permission filter.
   */
  getTextModels(filter?: {
    quality?: CatalogEntry['quality'];
    contentPermissions?: ContentIntent[];
  }): CatalogEntry[];

  /**
   * Return all image model entries, optionally filtered.
   * @param filter - Optional capability filter.
   */
  getImageModels(filter?: { capabilities?: string[] }): CatalogEntry[];

  /**
   * The tier's ranked text models, best first: the order a policy fallback
   * chain runs its uncensored legs in. `safe` and `standard` have none. A
   * content intent keeps only the models that permit it; `availableProviders`
   * keeps only entries whose `providerId` is in that set.
   * {@link getPreferredTextModel} returns the first entry.
   * @param tier - Content policy tier.
   * @param opts.contentIntent - Keep only models permitting this intent.
   * @param opts.availableProviders - When provided, keep only models hosted on these providers.
   */
  getFallbackLadder(
    tier: PolicyTier,
    opts?: { contentIntent?: ContentIntent; availableProviders?: ReadonlySet<string> },
  ): CatalogEntry[];

  /**
   * Return the preferred text model for a given policy tier.
   * Returns null for safe/standard tiers (use default censored model).
   * @param tier - Content policy tier.
   * @param contentIntent - Optional content intent for finer selection.
   * @param availableProviders - Optional provider availability filter.
   */
  getPreferredTextModel(
    tier: PolicyTier,
    contentIntent?: ContentIntent,
    availableProviders?: ReadonlySet<string>,
  ): CatalogEntry | null;

  /**
   * Return the preferred image model for a given policy tier.
   * Returns null for safe/standard tiers.
   * @param tier - Content policy tier.
   * @param capabilities - Optional required capabilities.
   */
  getPreferredImageModel(
    tier: PolicyTier,
    capabilities?: string[],
  ): CatalogEntry | null;
}

// ---------------------------------------------------------------------------
// Built-in catalog data
// ---------------------------------------------------------------------------

/**
 * Curated uncensored text models across OpenRouter (ZDR-pinned where supported),
 * xAI direct, and Venice AI direct.
 *
 * Last updated: 2026-12-14 — benchmarked multi-provider ladder replacing legacy
 * magnum-v4-72b, hermes-3-llama-3.1-70b, and llama-3.1-8b-instruct entries.
 */
const TEXT_MODELS: CatalogEntry[] = [
  {
    modelId: 'mistralai/mistral-large-2512',
    displayName: 'Mistral Large 2512',
    providerId: 'openrouter',
    modality: 'text',
    quality: 'high',
    contentPermissions: ['general', 'romantic', 'erotic', 'violent', 'horror'],
    capabilities: ['chat', 'tool_use', 'json_mode'],
    contextWindow: 262_144,
    requestParams: { provider: { zdr: true, only: ['Mistral'] } },
  },
  {
    modelId: 'grok-4.20-0309-non-reasoning',
    displayName: 'Grok 4.20 Non-Reasoning',
    providerId: 'xai',
    modality: 'text',
    quality: 'high',
    contentPermissions: ['general', 'romantic', 'erotic', 'violent', 'horror'],
    capabilities: ['chat', 'tool_use', 'json_mode'],
    contextWindow: 2_000_000,
  },
  {
    modelId: 'x-ai/grok-4.20',
    displayName: 'Grok 4.20 (OpenRouter)',
    providerId: 'openrouter',
    modality: 'text',
    quality: 'high',
    contentPermissions: ['general', 'romantic', 'erotic', 'violent', 'horror'],
    capabilities: ['chat', 'tool_use', 'json_mode'],
    contextWindow: 2_000_000,
    requestParams: { provider: { zdr: true }, reasoning: { enabled: false } },
  },
  {
    modelId: 'deepseek/deepseek-v4-pro-0813',
    displayName: 'DeepSeek V4 Pro',
    providerId: 'openrouter',
    modality: 'text',
    quality: 'high',
    contentPermissions: ['general', 'romantic', 'erotic', 'violent', 'horror'],
    capabilities: ['chat', 'tool_use', 'json_mode'],
    contextWindow: 1_048_576,
    requestParams: { provider: { zdr: true }, reasoning: { enabled: false } },
  },
  {
    modelId: 'venice-uncensored-role-play',
    displayName: 'Venice Uncensored Role Play',
    providerId: 'venice',
    modality: 'text',
    quality: 'high',
    contentPermissions: ['general', 'romantic', 'erotic', 'violent', 'horror'],
    capabilities: ['chat', 'json_mode'],
    contextWindow: 128_000,
  },
  {
    modelId: 'venice-uncensored-1-2',
    displayName: 'Venice Uncensored 1.2',
    providerId: 'venice',
    modality: 'text',
    quality: 'high',
    contentPermissions: ['general', 'romantic', 'erotic', 'violent', 'horror'],
    capabilities: ['chat', 'json_mode'],
    contextWindow: 128_000,
  },
  {
    modelId: 'thedrummer/cydonia-24b-v4.1',
    displayName: 'Cydonia 24B v4.1',
    providerId: 'openrouter',
    modality: 'text',
    quality: 'medium',
    contentPermissions: ['general', 'romantic', 'erotic', 'violent', 'horror'],
    capabilities: ['chat', 'json_mode'],
    contextWindow: 131_072,
    requestParams: { provider: { zdr: true } },
  },
  {
    modelId: 'cognitivecomputations/dolphin-mistral-24b-venice-edition',
    displayName: 'Dolphin Mistral 24B Venice Edition',
    providerId: 'openrouter',
    modality: 'text',
    quality: 'medium',
    contentPermissions: ['general', 'romantic', 'erotic', 'violent', 'horror'],
    capabilities: ['chat', 'json_mode'],
    contextWindow: 128_000,
    requestParams: { provider: { zdr: true } },
  },
  {
    modelId: 'deepseek/deepseek-v3.2',
    displayName: 'DeepSeek V3.2',
    providerId: 'openrouter',
    modality: 'text',
    quality: 'medium',
    contentPermissions: ['general', 'romantic', 'erotic', 'violent', 'horror'],
    capabilities: ['chat', 'tool_use', 'json_mode'],
    contextWindow: 163_840,
    requestParams: { provider: { zdr: true }, reasoning: { enabled: false } },
  },
  {
    modelId: 'meta-llama/llama-3.3-70b-instruct',
    displayName: 'Llama 3.3 70B Instruct',
    providerId: 'openrouter',
    modality: 'text',
    quality: 'medium',
    contentPermissions: ['general', 'romantic', 'violent', 'horror'],
    capabilities: ['chat', 'tool_use', 'json_mode'],
    contextWindow: 131_072,
  },
];

/**
 * Text models for the private-adult tier, best first.
 */
export const PRIVATE_ADULT_TEXT_RANKING: readonly string[] = [
  'grok-4.20-0309-non-reasoning',
  'x-ai/grok-4.20',
  'mistralai/mistral-large-2512',
  'deepseek/deepseek-v4-pro-0813',
  'venice-uncensored-role-play',
  'venice-uncensored-1-2',
  'thedrummer/cydonia-24b-v4.1',
  'cognitivecomputations/dolphin-mistral-24b-venice-edition',
  'deepseek/deepseek-v3.2',
];

/**
 * Text models for the mature tier, best first.
 */
export const MATURE_TEXT_RANKING: readonly string[] = [
  'mistralai/mistral-large-2512',
  'grok-4.20-0309-non-reasoning',
  'x-ai/grok-4.20',
  'deepseek/deepseek-v4-pro-0813',
  'venice-uncensored-1-2',
  'venice-uncensored-role-play',
  'thedrummer/cydonia-24b-v4.1',
  'cognitivecomputations/dolphin-mistral-24b-venice-edition',
  'deepseek/deepseek-v3.2',
  'meta-llama/llama-3.3-70b-instruct',
];

/**
 * Capability names that mean the same thing: the model router requires
 * `function_calling` on a call that carries tools, and catalog entries list
 * `tool_use`.
 */
const CAPABILITY_ALIASES: Readonly<Record<string, string>> = { function_calling: 'tool_use' };

/** The one spelling of a capability name. */
export function canonicalCapability(capability: string): string {
  return CAPABILITY_ALIASES[capability] ?? capability;
}

/** Whether a catalog entry lists a capability, under either spelling. */
export function catalogEntryHasCapability(
  entry: Pick<CatalogEntry, 'capabilities'>,
  capability: string,
): boolean {
  const wanted = canonicalCapability(capability);
  return entry.capabilities.some((listed) => canonicalCapability(listed) === wanted);
}

/** The catalog's text entry for a model, when the catalog lists it. */
export function findCatalogTextModel(modelId: string, providerId?: string): CatalogEntry | undefined {
  return TEXT_MODELS.find(
    (entry) => entry.modelId === modelId && (providerId === undefined || entry.providerId === providerId),
  );
}

/** Curated image models available via Replicate. */
const IMAGE_MODELS: CatalogEntry[] = [
  {
    modelId: 'lucataco/realvisxl-v4.0',
    displayName: 'RealVisXL v4.0',
    providerId: 'replicate',
    modality: 'image',
    quality: 'high',
    contentPermissions: ['general', 'romantic', 'erotic'],
    capabilities: ['txt2img', 'img2img', 'photorealistic'],
  },
  {
    modelId: 'stability-ai/sdxl',
    displayName: 'SDXL',
    providerId: 'replicate',
    modality: 'image',
    quality: 'high',
    contentPermissions: ['general', 'romantic', 'erotic', 'violent', 'horror'],
    capabilities: ['txt2img', 'img2img'],
  },
  {
    modelId: 'zsxkib/instant-id',
    displayName: 'Instant ID',
    providerId: 'replicate',
    modality: 'image',
    quality: 'medium',
    contentPermissions: ['general', 'romantic'],
    capabilities: ['txt2img', 'face-consistency'],
  },
  {
    modelId: 'lucataco/ip-adapter-faceid-sdxl',
    displayName: 'IP-Adapter FaceID SDXL',
    providerId: 'replicate',
    modality: 'image',
    quality: 'medium',
    contentPermissions: ['general', 'romantic', 'erotic'],
    capabilities: ['txt2img', 'img2img', 'face-consistency'],
  },
  {
    modelId: 'lucataco/animate-diff',
    displayName: 'AnimateDiff',
    providerId: 'replicate',
    modality: 'image',
    quality: 'medium',
    contentPermissions: ['general', 'romantic', 'violent'],
    capabilities: ['txt2img', 'video'],
  },
  {
    modelId: 'stability-ai/stable-video-diffusion',
    displayName: 'Stable Video Diffusion',
    providerId: 'replicate',
    modality: 'image',
    quality: 'high',
    contentPermissions: ['general', 'romantic'],
    capabilities: ['img2video', 'video'],
  },
];

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Create a default {@link UncensoredModelCatalog} populated with curated
 * OpenRouter text models and Replicate image models.
 */
export function createUncensoredModelCatalog(): UncensoredModelCatalog {
  const getFallbackLadder: UncensoredModelCatalog['getFallbackLadder'] = (tier, opts) => {
    const ranking =
      tier === 'private-adult' ? PRIVATE_ADULT_TEXT_RANKING : tier === 'mature' ? MATURE_TEXT_RANKING : [];
    const intent = opts?.contentIntent;
    const availableProviders = opts?.availableProviders;
    const ladder: CatalogEntry[] = [];
    for (const modelId of ranking) {
      const entry = TEXT_MODELS.find((e) => e.modelId === modelId);
      if (!entry) continue;
      if (intent && !entry.contentPermissions.includes(intent)) continue;
      if (availableProviders && !availableProviders.has(entry.providerId)) continue;
      ladder.push(entry);
    }
    return ladder;
  };

  return {
    getTextModels(filter) {
      let results = [...TEXT_MODELS];
      if (filter?.quality) {
        results = results.filter((e) => e.quality === filter.quality);
      }
      if (filter?.contentPermissions?.length) {
        results = results.filter((e) =>
          filter.contentPermissions!.every((p) =>
            e.contentPermissions.includes(p),
          ),
        );
      }
      return results;
    },

    getImageModels(filter) {
      let results = [...IMAGE_MODELS];
      if (filter?.capabilities?.length) {
        results = results.filter((e) =>
          filter.capabilities!.every((c) => e.capabilities.includes(c)),
        );
      }
      return results;
    },

    getFallbackLadder,

    getPreferredTextModel(tier, contentIntent, availableProviders) {
      return getFallbackLadder(tier, { contentIntent, availableProviders })[0] ?? null;
    },

    getPreferredImageModel(tier, capabilities) {
      if (tier === 'safe' || tier === 'standard') {
        return null;
      }

      let candidates = [...IMAGE_MODELS];

      if (capabilities?.length) {
        candidates = candidates.filter((e) =>
          capabilities.every((c) => e.capabilities.includes(c)),
        );
      }

      // Sort: high > medium > low
      const qualityOrder: Record<string, number> = {
        high: 0,
        medium: 1,
        low: 2,
      };
      candidates.sort(
        (a, b) => qualityOrder[a.quality] - qualityOrder[b.quality],
      );

      return candidates[0] ?? null;
    },
  };
}
