import { describe, it, expect, beforeEach } from 'vitest';
import {
  MATURE_TEXT_RANKING,
  PRIVATE_ADULT_TEXT_RANKING,
  canonicalCapability,
  catalogEntryHasCapability,
  createUncensoredModelCatalog,
  findCatalogTextModel,
  type UncensoredModelCatalog,
} from '../UncensoredModelCatalog';

const MISTRAL = 'mistralai/mistral-large-2512';
const GROK_DIRECT = 'grok-4.20-0309-non-reasoning';
const GROK_OR = 'x-ai/grok-4.20';
const DEEPSEEK_V4 = 'deepseek/deepseek-v4-pro-0813';
const VENICE_RP = 'venice-uncensored-role-play';
const VENICE_12 = 'venice-uncensored-1-2';
const CYDONIA = 'thedrummer/cydonia-24b-v4.1';
const DOLPHIN = 'cognitivecomputations/dolphin-mistral-24b-venice-edition';
const DEEPSEEK_V32 = 'deepseek/deepseek-v3.2';
const LLAMA = 'meta-llama/llama-3.3-70b-instruct';

const ids = (entries: Array<{ modelId: string }>) => entries.map((e) => e.modelId);

describe('UncensoredModelCatalog', () => {
  let catalog: UncensoredModelCatalog;

  beforeEach(() => {
    catalog = createUncensoredModelCatalog();
  });

  // -------------------------------------------------------------------------
  // getTextModels
  // -------------------------------------------------------------------------

  describe('getTextModels', () => {
    it('returns all 10 live text models across openrouter, xai, and venice', () => {
      const models = catalog.getTextModels();
      expect(models).toHaveLength(10);
      expect(models.every((m) => m.modality === 'text')).toBe(true);
      expect(new Set(models.map((m) => m.providerId))).toEqual(
        new Set(['openrouter', 'xai', 'venice']),
      );
      const modelIds = models.map((m) => m.modelId);
      expect(modelIds).toContain(MISTRAL);
      expect(modelIds).toContain(GROK_DIRECT);
      expect(modelIds).toContain(VENICE_12);
      expect(modelIds).not.toContain('anthracite-org/magnum-v4-72b');
      expect(modelIds).not.toContain('nousresearch/hermes-3-llama-3.1-70b');
      expect(modelIds).not.toContain('meta-llama/llama-3.1-8b-instruct');
      expect(modelIds).not.toContain('nousresearch/hermes-4-405b');
    });

    it('filters by quality', () => {
      const high = catalog.getTextModels({ quality: 'high' });
      expect(high).toHaveLength(6);
      expect(high.every((m) => m.quality === 'high')).toBe(true);

      const medium = catalog.getTextModels({ quality: 'medium' });
      expect(medium).toHaveLength(4);
      expect(medium.every((m) => m.quality === 'medium')).toBe(true);
    });

    it('filters by contentPermissions', () => {
      const erotic = catalog.getTextModels({
        contentPermissions: ['erotic'],
      });
      // Every entry except meta-llama/llama-3.3-70b-instruct carries erotic permission.
      expect(erotic).toHaveLength(9);
      expect(erotic.every((m) => m.contentPermissions.includes('erotic'))).toBe(true);
      expect(erotic.map((m) => m.modelId)).not.toContain(LLAMA);
    });

    it('filters by quality + contentPermissions together', () => {
      const highErotic = catalog.getTextModels({
        quality: 'high',
        contentPermissions: ['erotic'],
      });
      expect(highErotic).toHaveLength(6);
      expect(highErotic[0].modelId).toBe(MISTRAL);
    });

    it('carries ZDR and reasoning-disable requestParams on OpenRouter legs', () => {
      expect(findCatalogTextModel(MISTRAL, 'openrouter')?.requestParams).toEqual({
        provider: { zdr: true, only: ['Mistral'] },
      });
      expect(findCatalogTextModel(GROK_OR, 'openrouter')?.requestParams).toEqual({
        provider: { zdr: true },
        reasoning: { enabled: false },
      });
      expect(findCatalogTextModel(DEEPSEEK_V4, 'openrouter')?.requestParams).toEqual({
        provider: { zdr: true },
        reasoning: { enabled: false },
      });
      expect(findCatalogTextModel(CYDONIA, 'openrouter')?.requestParams).toEqual({
        provider: { zdr: true },
      });
      expect(findCatalogTextModel(DOLPHIN, 'openrouter')?.requestParams).toEqual({
        provider: { zdr: true },
      });
      expect(findCatalogTextModel(DEEPSEEK_V32, 'openrouter')?.requestParams).toEqual({
        provider: { zdr: true },
        reasoning: { enabled: false },
      });
      expect(findCatalogTextModel(GROK_DIRECT, 'xai')?.requestParams).toBeUndefined();
      expect(findCatalogTextModel(VENICE_12, 'venice')?.requestParams).toBeUndefined();
    });
  });

  // -------------------------------------------------------------------------
  // getImageModels
  // -------------------------------------------------------------------------

  describe('getImageModels', () => {
    it('returns all 6 image models with no filter', () => {
      const models = catalog.getImageModels();
      expect(models).toHaveLength(6);
      expect(models.every((m) => m.modality === 'image')).toBe(true);
      expect(models.every((m) => m.providerId === 'replicate')).toBe(true);
    });

    it('filters by face-consistency capability', () => {
      const faceModels = catalog.getImageModels({
        capabilities: ['face-consistency'],
      });
      expect(faceModels).toHaveLength(2);
      expect(
        faceModels.every((m) => m.capabilities.includes('face-consistency')),
      ).toBe(true);
    });

    it('filters by video capability', () => {
      const videoModels = catalog.getImageModels({
        capabilities: ['video'],
      });
      expect(videoModels).toHaveLength(2);
    });
  });

  // -------------------------------------------------------------------------
  // getPreferredTextModel
  // -------------------------------------------------------------------------

  describe('getPreferredTextModel', () => {
    it('returns null for safe tier', () => {
      expect(catalog.getPreferredTextModel('safe')).toBeNull();
    });

    it('returns null for standard tier', () => {
      expect(catalog.getPreferredTextModel('standard')).toBeNull();
    });

    it('returns Grok 4.20 direct primary for private-adult tier', () => {
      const model = catalog.getPreferredTextModel('private-adult');
      expect(model).not.toBeNull();
      expect(model!.modelId).toBe(GROK_DIRECT);
      expect(model!.quality).toBe('high');
      expect(model!.providerId).toBe('xai');
    });

    it('returns Mistral Large 2512 primary for mature tier', () => {
      const model = catalog.getPreferredTextModel('mature');
      expect(model).not.toBeNull();
      expect(model!.modelId).toBe(MISTRAL);
      expect(model!.providerId).toBe('openrouter');
      expect(model!.quality).toBe('high');
    });

    it('respects contentIntent — erotic narrows to models with erotic permission', () => {
      const model = catalog.getPreferredTextModel('private-adult', 'erotic');
      expect(model).not.toBeNull();
      expect(model!.modelId).toBe(GROK_DIRECT);
      expect(model!.contentPermissions).toContain('erotic');
      expect(model!.quality).toBe('high');
    });

    it('respects contentIntent — horror stays on a horror-permitted model', () => {
      const model = catalog.getPreferredTextModel('mature', 'horror');
      expect(model).not.toBeNull();
      expect(model!.contentPermissions).toContain('horror');
      expect(model!.modelId).toBe(MISTRAL);
    });

    it('erotic intent on mature tier excludes the non-erotic llama entry', () => {
      const ladder = catalog.getFallbackLadder('mature', { contentIntent: 'erotic' });
      expect(ladder[0]?.modelId).toBe(MISTRAL);
      expect(ids(ladder)).not.toContain(LLAMA);
    });
  });

  // -------------------------------------------------------------------------
  // getPreferredImageModel
  // -------------------------------------------------------------------------

  describe('getPreferredImageModel', () => {
    it('returns null for safe tier', () => {
      expect(catalog.getPreferredImageModel('safe')).toBeNull();
    });

    it('returns null for standard tier', () => {
      expect(catalog.getPreferredImageModel('standard')).toBeNull();
    });

    it('returns replicate model for private-adult tier', () => {
      const model = catalog.getPreferredImageModel('private-adult');
      expect(model).not.toBeNull();
      expect(model!.providerId).toBe('replicate');
      expect(model!.quality).toBe('high');
    });

    it('returns replicate model for mature tier', () => {
      const model = catalog.getPreferredImageModel('mature');
      expect(model).not.toBeNull();
      expect(model!.providerId).toBe('replicate');
    });

    it('filters by face-consistency capability', () => {
      const model = catalog.getPreferredImageModel('private-adult', [
        'face-consistency',
      ]);
      expect(model).not.toBeNull();
      expect(model!.capabilities).toContain('face-consistency');
    });

    it('returns null when no models match impossible capability filter', () => {
      const model = catalog.getPreferredImageModel('private-adult', [
        'teleportation',
      ]);
      expect(model).toBeNull();
    });
  });

  it('marks prose-only uncensored models without tool_use', () => {
    for (const modelId of [VENICE_RP, VENICE_12, CYDONIA, DOLPHIN]) {
      const entry = catalog.getTextModels().find((m) => m.modelId === modelId);
      expect(entry, modelId).toBeDefined();
      expect(entry!.capabilities, modelId).not.toContain('tool_use');
    }
  });
});

describe('getFallbackLadder', () => {
  const catalog = createUncensoredModelCatalog();

  it('ranks the mature tier in benchmarked order', () => {
    expect(ids(catalog.getFallbackLadder('mature'))).toEqual([
      MISTRAL,
      GROK_DIRECT,
      GROK_OR,
      DEEPSEEK_V4,
      VENICE_12,
      VENICE_RP,
      CYDONIA,
      DOLPHIN,
      DEEPSEEK_V32,
      LLAMA,
    ]);
  });

  it('ranks the private-adult tier in benchmarked order', () => {
    expect(ids(catalog.getFallbackLadder('private-adult'))).toEqual([
      GROK_DIRECT,
      GROK_OR,
      MISTRAL,
      DEEPSEEK_V4,
      VENICE_RP,
      VENICE_12,
      CYDONIA,
      DOLPHIN,
      DEEPSEEK_V32,
    ]);
  });

  it('filters by availableProviders when given and returns full catalog without it', () => {
    expect(
      ids(catalog.getFallbackLadder('mature', { availableProviders: new Set(['venice']) })),
    ).toEqual([VENICE_12, VENICE_RP]);
    expect(
      ids(catalog.getFallbackLadder('private-adult', { availableProviders: new Set(['venice']) })),
    ).toEqual([VENICE_RP, VENICE_12]);
    expect(
      ids(catalog.getFallbackLadder('private-adult', { availableProviders: new Set(['openrouter']) })),
    ).toEqual([GROK_OR, MISTRAL, DEEPSEEK_V4, CYDONIA, DOLPHIN, DEEPSEEK_V32]);
    expect(
      ids(catalog.getFallbackLadder('private-adult', { availableProviders: new Set(['xai']) })),
    ).toEqual([GROK_DIRECT]);
  });

  it('keeps only the models that permit a content intent', () => {
    expect(ids(catalog.getFallbackLadder('mature', { contentIntent: 'erotic' }))).not.toContain(LLAMA);
    expect(ids(catalog.getFallbackLadder('private-adult', { contentIntent: 'erotic' }))).toEqual(
      PRIVATE_ADULT_TEXT_RANKING,
    );
  });

  it('has no ladder for safe and standard', () => {
    expect(catalog.getFallbackLadder('safe')).toEqual([]);
    expect(catalog.getFallbackLadder('standard')).toEqual([]);
  });

  it('never lists removed models', () => {
    for (const tier of ['mature', 'private-adult'] as const) {
      const ladderIds = ids(catalog.getFallbackLadder(tier));
      expect(ladderIds).not.toContain('anthracite-org/magnum-v4-72b');
      expect(ladderIds).not.toContain('nousresearch/hermes-3-llama-3.1-70b');
      expect(ladderIds).not.toContain('meta-llama/llama-3.1-8b-instruct');
      expect(ladderIds).not.toContain('nousresearch/hermes-4-405b');
    }
  });

  it('ranks every catalog text model on mature and every erotic-permitted model on private-adult', () => {
    const textIds = ids(catalog.getTextModels()).sort();
    const eroticIds = ids(catalog.getTextModels({ contentPermissions: ['erotic'] })).sort();
    expect([...MATURE_TEXT_RANKING].sort()).toEqual(textIds);
    expect([...PRIVATE_ADULT_TEXT_RANKING].sort()).toEqual(eroticIds);
  });
});

describe('getPreferredTextModel is the first ladder entry', () => {
  const catalog = createUncensoredModelCatalog();

  it.each([
    ['mature', undefined, MISTRAL],
    ['private-adult', undefined, GROK_DIRECT],
    ['mature', 'erotic', MISTRAL],
    ['private-adult', 'erotic', GROK_DIRECT],
    ['mature', 'violent', MISTRAL],
  ] as const)('%s / %s -> %s', (tier, intent, expected) => {
    expect(catalog.getPreferredTextModel(tier, intent)?.modelId).toBe(expected);
    expect(catalog.getPreferredTextModel(tier, intent)).toBe(
      catalog.getFallbackLadder(tier, { contentIntent: intent })[0],
    );
  });
});

describe('context windows and capabilities', () => {
  const catalog = createUncensoredModelCatalog();

  it('lists the context window of every text model', () => {
    const windows = Object.fromEntries(catalog.getTextModels().map((e) => [e.modelId, e.contextWindow]));
    expect(windows).toEqual({
      [MISTRAL]: 262_144,
      [GROK_DIRECT]: 2_000_000,
      [GROK_OR]: 2_000_000,
      [DEEPSEEK_V4]: 1_048_576,
      [VENICE_RP]: 128_000,
      [VENICE_12]: 128_000,
      [CYDONIA]: 131_072,
      [DOLPHIN]: 128_000,
      [DEEPSEEK_V32]: 163_840,
      [LLAMA]: 131_072,
    });
  });

  it('reads function_calling and tool_use as one capability', () => {
    expect(canonicalCapability('function_calling')).toBe('tool_use');
    expect(canonicalCapability('json_mode')).toBe('json_mode');
    const mistral = findCatalogTextModel(MISTRAL, 'openrouter')!;
    const venice = findCatalogTextModel(VENICE_12, 'venice')!;
    expect(catalogEntryHasCapability(mistral, 'function_calling')).toBe(true);
    expect(catalogEntryHasCapability(mistral, 'tool_use')).toBe(true);
    expect(catalogEntryHasCapability(venice, 'function_calling')).toBe(false);
    expect(catalogEntryHasCapability(venice, 'json_mode')).toBe(true);
  });

  it('finds a text model by id and provider', () => {
    expect(findCatalogTextModel(MISTRAL, 'openrouter')?.contextWindow).toBe(262_144);
    expect(findCatalogTextModel(GROK_DIRECT, 'xai')?.contextWindow).toBe(2_000_000);
    expect(findCatalogTextModel(VENICE_12, 'venice')?.contextWindow).toBe(128_000);
    expect(findCatalogTextModel(MISTRAL)?.modelId).toBe(MISTRAL);
    expect(findCatalogTextModel(MISTRAL, 'openai')).toBeUndefined();
    expect(findCatalogTextModel('openai/gpt-5.6-sol', 'openrouter')).toBeUndefined();
  });
});
