import type { ModelInfo } from '../IProvider.js';

/**
 * Long-context price tier: above `abovePromptTokens` prompt tokens the whole
 * request bills at these per-1M rates instead of the catalog's.
 */
const GEMINI_LONG_CONTEXT_PRICING: Readonly<
  Record<string, { abovePromptTokens: number; input: number; output: number }>
> = {
  'gemini-3.1-pro-preview': { abovePromptTokens: 200_000, input: 4.00, output: 18.00 },
  'gemini-pro-latest': { abovePromptTokens: 200_000, input: 4.00, output: 18.00 },
  'gemini-2.5-pro': { abovePromptTokens: 200_000, input: 2.50, output: 15.00 },
};

// ---------------------------------------------------------------------------
// Known model catalog
// ---------------------------------------------------------------------------

/**
 * Static catalog of well-known Gemini models and their metadata.
 *
 * Ids and token limits come from a live GET /v1beta/models probe and rates from
 * ai.google.dev/gemini-api/docs/pricing, both on 2026-09-29. `getModelInfo` is
 * an exact-id lookup over this array, so a model missing here resolves to
 * undefined and its calls carry no context limit and no price.
 *
 * Tiers advance independently. Flash has reached 3.8 while Pro is at
 * 3.1-preview, the only Pro id served. `gemini-3-pro-preview` appears in
 * Google's doc index and is absent from the live listing.
 *
 * Rates are the standard tier. Prompts over 200K tokens on 3.1 Pro and 2.5
 * Pro bill at the tier in GEMINI_LONG_CONTEXT_PRICING, and Gemini 3.6 / 3.7 /
 * 3.8 Flash list at promotional rates through 2026-12-31 and meter at the
 * post-promotion rate.
 */
export const GEMINI_MODELS: ModelInfo[] = [
  // --- Pro ---
  {
    modelId: 'gemini-3.1-pro-preview',
    providerId: 'gemini',
    displayName: 'Gemini 3.1 Pro Preview',
    description: 'Top pro-tier Gemini model. Always thinks; thinking tokens bill as output.',
    capabilities: ['chat', 'tool_use', 'vision_input', 'json_mode'],
    contextWindowSize: 1048576,
    outputTokenLimit: 65536,
    // Prompts up to 200k tokens; see GEMINI_LONG_CONTEXT_PRICING above that.
    pricePer1MTokensInput: 2.00,
    pricePer1MTokensOutput: 12.00,
    supportsStreaming: true,
    status: 'active',
  },

  // --- Flash. 3.6, 3.7 and 3.8 list at $0.75 / $3.75 through 2026-12-31 and
  // $1.50 / $7.50 from 2027-01-01. They meter at $1.50 / $7.50 because the
  // promotion has a published end date: cost rollups stay conservative until
  // then and stay right after it. ---
  {
    modelId: 'gemini-3.8-flash',
    providerId: 'gemini',
    displayName: 'Gemini 3.8 Flash',
    description: 'Newest Flash model. Fast and low-cost, with reasoning and multimodal input.',
    capabilities: ['chat', 'tool_use', 'vision_input', 'json_mode'],
    contextWindowSize: 1048576,
    outputTokenLimit: 65536,
    pricePer1MTokensInput: 1.50,
    pricePer1MTokensOutput: 7.50,
    supportsStreaming: true,
    status: 'active',
  },
  {
    modelId: 'gemini-3.7-flash',
    providerId: 'gemini',
    displayName: 'Gemini 3.7 Flash',
    description: 'Flash model with reasoning and multimodal input.',
    capabilities: ['chat', 'tool_use', 'vision_input', 'json_mode'],
    contextWindowSize: 1048576,
    outputTokenLimit: 65536,
    pricePer1MTokensInput: 1.50,
    pricePer1MTokensOutput: 7.50,
    supportsStreaming: true,
    status: 'active',
  },
  {
    modelId: 'gemini-3.6-flash',
    providerId: 'gemini',
    displayName: 'Gemini 3.6 Flash',
    description: 'Flash model with reasoning and multimodal input.',
    capabilities: ['chat', 'tool_use', 'vision_input', 'json_mode'],
    contextWindowSize: 1048576,
    outputTokenLimit: 65536,
    pricePer1MTokensInput: 1.50,
    pricePer1MTokensOutput: 7.50,
    supportsStreaming: true,
    status: 'active',
  },
  {
    modelId: 'gemini-3.5-flash',
    providerId: 'gemini',
    displayName: 'Gemini 3.5 Flash',
    description: 'Flash model with reasoning and multimodal input, at standard pricing.',
    capabilities: ['chat', 'tool_use', 'vision_input', 'json_mode'],
    contextWindowSize: 1048576,
    outputTokenLimit: 65536,
    pricePer1MTokensInput: 1.50,
    pricePer1MTokensOutput: 9.00,
    supportsStreaming: true,
    status: 'active',
  },
  {
    modelId: 'gemini-3-flash-preview',
    providerId: 'gemini',
    displayName: 'Gemini 3 Flash Preview',
    description: 'First Gemini 3 Flash preview.',
    capabilities: ['chat', 'tool_use', 'vision_input', 'json_mode'],
    contextWindowSize: 1048576,
    outputTokenLimit: 65536,
    pricePer1MTokensInput: 0.50,
    pricePer1MTokensOutput: 3.00,
    supportsStreaming: true,
    status: 'active',
  },

  // --- Flash-Lite ---
  {
    modelId: 'gemini-3.5-flash-lite',
    providerId: 'gemini',
    displayName: 'Gemini 3.5 Flash-Lite',
    description: 'Lowest-cost Gemini 3.5 tier, for high-volume and latency-sensitive work.',
    capabilities: ['chat', 'tool_use', 'vision_input', 'json_mode'],
    contextWindowSize: 1048576,
    outputTokenLimit: 65536,
    pricePer1MTokensInput: 0.30,
    pricePer1MTokensOutput: 2.50,
    supportsStreaming: true,
    status: 'active',
  },
  {
    modelId: 'gemini-3.1-flash-lite',
    providerId: 'gemini',
    displayName: 'Gemini 3.1 Flash-Lite',
    description: 'Lowest-cost Gemini 3.1 tier. Google lists a shutdown date of 2027-05-07.',
    capabilities: ['chat', 'tool_use', 'vision_input', 'json_mode'],
    contextWindowSize: 1048576,
    outputTokenLimit: 65536,
    pricePer1MTokensInput: 0.25,
    pricePer1MTokensOutput: 1.50,
    supportsStreaming: true,
    status: 'active',
  },

  // --- Floating aliases. Google can repoint these without changing the id, so
  // a price here can go stale unnoticed. They are listed because an unlisted id
  // resolves to undefined and meters at zero. generateContent reported these
  // targets on 2026-09-29 (response modelVersion): pro-latest to 3.1 Pro,
  // flash-latest to 3.8 Flash, flash-lite-latest to 3.5 Flash-Lite. ---
  {
    modelId: 'gemini-pro-latest',
    providerId: 'gemini',
    displayName: 'Gemini Pro (latest alias)',
    description: 'Alias of the current pro-tier model (gemini-3.1-pro-preview as of 2026-09-30).',
    capabilities: ['chat', 'tool_use', 'vision_input', 'json_mode'],
    contextWindowSize: 1048576,
    outputTokenLimit: 65536,
    // Priced as the model the alias resolves to today.
    pricePer1MTokensInput: 2.00,
    pricePer1MTokensOutput: 12.00,
    supportsStreaming: true,
    status: 'active',
  },
  {
    modelId: 'gemini-flash-latest',
    providerId: 'gemini',
    displayName: 'Gemini Flash (latest)',
    description: 'Floating alias for the current Gemini Flash tier.',
    capabilities: ['chat', 'tool_use', 'vision_input', 'json_mode'],
    contextWindowSize: 1048576,
    outputTokenLimit: 65536,
    pricePer1MTokensInput: 1.50,
    pricePer1MTokensOutput: 7.50,
    supportsStreaming: true,
    status: 'active',
  },
  {
    modelId: 'gemini-flash-lite-latest',
    providerId: 'gemini',
    displayName: 'Gemini Flash-Lite (latest)',
    description: 'Floating alias for the current Gemini Flash-Lite tier.',
    capabilities: ['chat', 'tool_use', 'vision_input', 'json_mode'],
    contextWindowSize: 1048576,
    outputTokenLimit: 65536,
    pricePer1MTokensInput: 0.30,
    pricePer1MTokensOutput: 2.50,
    supportsStreaming: true,
    status: 'active',
  },

  // --- Gemini 2.5 ---
  {
    modelId: 'gemini-2.5-pro',
    providerId: 'gemini',
    displayName: 'Gemini 2.5 Pro',
    description: 'Previous-generation Pro model.',
    capabilities: ['chat', 'tool_use', 'vision_input', 'json_mode'],
    contextWindowSize: 1048576,
    outputTokenLimit: 65536,
    pricePer1MTokensInput: 1.25,
    pricePer1MTokensOutput: 10.00,
    supportsStreaming: true,
    status: 'active',
  },
  {
    // Deprecated by Google: since 2026-12-01 the API answers a request for
    // this id with gemini-3.5-flash-lite, billed at Gemini 3.5 Flash-Lite
    // rates, the $0.30 / $2.50 below
    // (ai.google.dev/gemini-api/docs/deprecations, read 2026-12-02). The row
    // stays so a caller still holding the id gets limits and a price.
    modelId: 'gemini-2.5-flash',
    providerId: 'gemini',
    displayName: 'Gemini 2.5 Flash (deprecated)',
    description: 'Deprecated by Google: requests run on gemini-3.5-flash-lite. Use gemini-3.8-flash.',
    capabilities: ['chat', 'tool_use', 'vision_input', 'json_mode'],
    contextWindowSize: 1048576,
    outputTokenLimit: 65536,
    pricePer1MTokensInput: 0.30,
    pricePer1MTokensOutput: 2.50,
    supportsStreaming: true,
    status: 'deprecated',
  },
  {
    modelId: 'gemini-2.5-flash-lite',
    providerId: 'gemini',
    displayName: 'Gemini 2.5 Flash-Lite (legacy)',
    description: 'Cheapest Gemini model served, to a project that has used a Gemini 2.5 model before; gemini-3.5-flash-lite for any other.',
    capabilities: ['chat', 'tool_use', 'vision_input', 'json_mode'],
    contextWindowSize: 1048576,
    outputTokenLimit: 65536,
    pricePer1MTokensInput: 0.10,
    pricePer1MTokensOutput: 0.40,
    supportsStreaming: true,
    status: 'deprecated',
  },

  // --- Embeddings. Both ids accept embedContent and batchEmbedContents and
  // return 3072-dimension vectors (probed 2026-09-29). Google's pricing page
  // lists gemini-embedding-2 at $0.20 per 1M text tokens and carries no price
  // for gemini-embedding-001, so that row leaves its price unset: an unset
  // price reads as unknown to a caller, where 0 would read as free. ---
  {
    modelId: 'gemini-embedding-2',
    providerId: 'gemini',
    displayName: 'Gemini Embedding 2',
    description: 'Multimodal embedding model mapping text, images, video, audio and PDFs into one vector space.',
    capabilities: ['embeddings'],
    contextWindowSize: 8192,
    inputTokenLimit: 8192,
    embeddingDimension: 3072,
    pricePer1MTokensInput: 0.20,
    pricePer1MTokensTotal: 0.20,
    supportsStreaming: false,
    status: 'active',
  },
  {
    modelId: 'gemini-embedding-001',
    providerId: 'gemini',
    displayName: 'Gemini Embedding 001',
    description: 'Text embedding model. An index built with it needs it for queries too, since vectors from different embedding models are not comparable.',
    capabilities: ['embeddings'],
    contextWindowSize: 2048,
    inputTokenLimit: 2048,
    embeddingDimension: 3072,
    supportsStreaming: false,
    status: 'active',
  },

  // --- Retired by Google. generateContent returns HTTP 404 for both ids
  // ("This model models/gemini-2.0-flash is no longer available" for 2.0
  // Flash), probed 2026-09-29 with a gemini-2.5-flash-lite control returning
  // 200. The rows stay as `deprecated` so getModelInfo still answers for a
  // caller holding either id. ---
  {
    modelId: 'gemini-2.0-flash',
    providerId: 'gemini',
    displayName: 'Gemini 2.0 Flash (retired)',
    description: 'Retired by Google and no longer served. Google names gemini-3.8-flash as its replacement.',
    capabilities: ['chat', 'tool_use', 'vision_input', 'json_mode'],
    contextWindowSize: 1048576,
    outputTokenLimit: 8192,
    pricePer1MTokensInput: 0.10,
    pricePer1MTokensOutput: 0.40,
    supportsStreaming: true,
    status: 'deprecated',
  },
  {
    modelId: 'gemini-1.5-pro',
    providerId: 'gemini',
    displayName: 'Gemini 1.5 Pro (retired)',
    description: 'Retired by Google and no longer served. Use gemini-3.1-pro-preview.',
    capabilities: ['chat', 'tool_use', 'vision_input', 'json_mode'],
    contextWindowSize: 2097152,
    outputTokenLimit: 8192,
    pricePer1MTokensInput: 1.25,
    pricePer1MTokensOutput: 5.00,
    supportsStreaming: true,
    status: 'deprecated',
  },
];

/** Rates in dollars per million tokens. Cached input pays the full input rate. */
export function geminiModelPricing(modelId: string) {
  const model = GEMINI_MODELS.find(row => row.modelId === modelId);
  if (model?.pricePer1MTokensInput === undefined) return undefined;
  const long = GEMINI_LONG_CONTEXT_PRICING[modelId];
  return {
    inputPerMTokUSD: model.pricePer1MTokensInput,
    outputPerMTokUSD: model.pricePer1MTokensOutput ?? 0,
    ...(long ? {
      longContext: {
        thresholdTokens: long.abovePromptTokens,
        inputPerMTokUSD: long.input,
        outputPerMTokUSD: long.output,
      },
    } : {}),
  };
}
