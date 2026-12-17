import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { PolicyAwareRouter } from '../PolicyAwareRouter';
import { createUncensoredModelCatalog } from '../UncensoredModelCatalog';
import type { UncensoredModelCatalog } from '../UncensoredModelCatalog';
import type { IModelRouter, ModelRouteParams, ModelRouteResult } from '../IModelRouter';

const MISTRAL = 'mistralai/mistral-large-2512';
const GROK_DIRECT = 'grok-4.20-0309-non-reasoning';
const GROK_OR = 'x-ai/grok-4.20';
const VENICE_RP = 'venice-uncensored-role-play';
const VENICE_12 = 'venice-uncensored-1-2';

const CATALOG_ENV_KEYS = ['OPENROUTER_API_KEY', 'XAI_API_KEY', 'VENICE_API_KEY'] as const;

/** Minimal mock base router that returns a predictable result. */
function createMockBaseRouter(result: ModelRouteResult | null = null): IModelRouter {
  return {
    routerId: 'mock_base_router',
    initialize: vi.fn().mockResolvedValue(undefined),
    selectModel: vi.fn().mockResolvedValue(result),
  };
}

/** Convenience: build a minimal ModelRouteResult for mock returns. */
function mockResult(modelId: string): ModelRouteResult {
  return {
    provider: { providerId: 'mock', isInitialized: true } as any,
    modelId,
    modelInfo: { modelId, providerId: 'mock', capabilities: ['chat'] },
    reasoning: 'mock selection',
    confidence: 0.9,
  };
}

describe('PolicyAwareRouter', () => {
  let catalog: UncensoredModelCatalog;
  let savedEnv: Array<[string, string | undefined]>;

  beforeEach(() => {
    catalog = createUncensoredModelCatalog();
    savedEnv = CATALOG_ENV_KEYS.map((k) => [k, process.env[k]]);
    for (const k of CATALOG_ENV_KEYS) delete process.env[k];
  });

  afterEach(() => {
    for (const [k, v] of savedEnv) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  // -------------------------------------------------------------------------
  // Safe / standard / absent tier
  // -------------------------------------------------------------------------

  it('returns null for safe tier when no base router', async () => {
    const router = new PolicyAwareRouter(catalog);
    const result = await router.selectModel({ taskHint: 'chat', policyTier: 'safe' });
    expect(result).toBeNull();
  });

  it('returns null for standard tier when no base router', async () => {
    const router = new PolicyAwareRouter(catalog);
    const result = await router.selectModel({ taskHint: 'chat', policyTier: 'standard' });
    expect(result).toBeNull();
  });

  it('returns null when policyTier is absent and no defaultPolicyTier', async () => {
    const router = new PolicyAwareRouter(catalog);
    const result = await router.selectModel({ taskHint: 'chat' });
    expect(result).toBeNull();
  });

  // -------------------------------------------------------------------------
  // Mature / private-adult tiers
  // -------------------------------------------------------------------------

  it('defaults to OpenRouter when no credentials or availableProviders are configured (never unlocks direct xai/venice without keys)', async () => {
    const router = new PolicyAwareRouter(catalog);
    const result = await router.selectModel({
      taskHint: 'companion_chat',
      policyTier: 'private-adult',
    });
    expect(result).not.toBeNull();
    expect(result!.modelInfo.providerId).toBe('openrouter');
    expect(result!.modelId).toBe(GROK_OR);
    expect(result!.metadata?.policyRouted).toBe(true);
    expect(result!.metadata?.requestParams).toEqual({
      provider: { zdr: true },
      reasoning: { enabled: false },
    });
  });

  it('returns Grok 4.20 direct for private-adult tier when xai is explicitly available via options or params', async () => {
    const router = new PolicyAwareRouter(catalog, null, {}, undefined, {
      availableProviders: new Set(['openrouter', 'xai', 'venice']),
    });
    const result = await router.selectModel({
      taskHint: 'companion_chat',
      policyTier: 'private-adult',
    });
    expect(result).not.toBeNull();
    expect(result!.modelInfo.providerId).toBe('xai');
    expect(result!.modelId).toBe(GROK_DIRECT);
    expect(result!.metadata?.policyRouted).toBe(true);

    const paramRouter = new PolicyAwareRouter(catalog);
    const viaParam = await paramRouter.selectModel({
      taskHint: 'companion_chat',
      policyTier: 'private-adult',
      availableProviders: ['xai'],
    });
    expect(viaParam?.modelInfo.providerId).toBe('xai');
    expect(viaParam?.modelId).toBe(GROK_DIRECT);
  });

  it('returns Mistral Large 2512 with ZDR requestParams for mature tier', async () => {
    const router = new PolicyAwareRouter(catalog);
    const result = await router.selectModel({
      taskHint: 'narration',
      policyTier: 'mature',
    });
    expect(result).not.toBeNull();
    expect(result!.modelInfo.providerId).toBe('openrouter');
    expect(result!.modelId).toBe(MISTRAL);
    expect(result!.metadata?.requestParams).toEqual({
      provider: { zdr: true, only: ['Mistral'] },
    });
  });

  it('skips unavailable providers from env keys', async () => {
    process.env.OPENROUTER_API_KEY = 'or-test';
    const router = new PolicyAwareRouter(catalog);

    // Without XAI_API_KEY, private-adult skips grok-4.20-0309-non-reasoning and picks x-ai/grok-4.20
    const privateResult = await router.selectModel({
      taskHint: 'companion_chat',
      policyTier: 'private-adult',
    });
    expect(privateResult?.modelId).toBe(GROK_OR);
    expect(privateResult?.modelInfo.providerId).toBe('openrouter');
    expect(privateResult?.metadata?.requestParams).toEqual({
      provider: { zdr: true },
      reasoning: { enabled: false },
    });

    delete process.env.OPENROUTER_API_KEY;
    process.env.VENICE_API_KEY = 'venice-test';

    const venicePrivate = await router.selectModel({
      taskHint: 'companion_chat',
      policyTier: 'private-adult',
    });
    expect(venicePrivate?.modelId).toBe(VENICE_RP);
    expect(venicePrivate?.modelInfo.providerId).toBe('venice');

    const veniceMature = await router.selectModel({
      taskHint: 'narration',
      policyTier: 'mature',
    });
    expect(veniceMature?.modelId).toBe(VENICE_12);
    expect(veniceMature?.modelInfo.providerId).toBe('venice');
  });

  it('does not treat params.userApiKeys as making direct xai or venice available without env keys or availableProviders', async () => {
    const router = new PolicyAwareRouter(catalog);
    const result = await router.selectModel({
      taskHint: 'companion_chat',
      policyTier: 'private-adult',
      userApiKeys: { venice: 'user-venice-key', xai: 'user-xai-key' },
    });
    expect(result?.modelInfo.providerId).toBe('openrouter');
    expect(result?.modelId).toBe(GROK_OR);
  });

  it('filters by availableModels providers when availableModels is non-empty', async () => {
    const router = new PolicyAwareRouter(catalog);
    const result = await router.selectModel(
      { taskHint: 'chat', policyTier: 'private-adult' },
      [{ modelId: VENICE_RP, providerId: 'venice', capabilities: ['chat'] }],
    );
    expect(result?.modelId).toBe(VENICE_RP);
    expect(result?.modelInfo.providerId).toBe('venice');
  });

  it('matches a required capability under either spelling: function_calling picks a tool_use model', async () => {
    const router = new PolicyAwareRouter(catalog);
    for (const capability of ['function_calling', 'tool_use']) {
      const result = await router.selectModel({
        taskHint: 'narration',
        policyTier: 'mature',
        requiredCapabilities: [capability],
      });
      expect(result?.modelId, capability).toBe(MISTRAL);
      expect(result?.metadata?.omitTools).toBeUndefined();
    }
  });

  it('keeps prose-only uncensored turns on the preferred available model with omitTools when only function_calling is required', async () => {
    process.env.VENICE_API_KEY = 'venice-test';
    const baseRouter = createMockBaseRouter(mockResult('claude-sonnet-5-5'));
    const router = new PolicyAwareRouter(catalog, baseRouter);

    const privateResult = await router.selectModel({
      taskHint: 'companion_chat',
      policyTier: 'private-adult',
      requiredCapabilities: ['function_calling'],
    });
    expect(privateResult?.modelId).toBe(VENICE_RP);
    expect(privateResult?.modelInfo.providerId).toBe('venice');
    expect(privateResult?.metadata?.omitTools).toBe(true);
    expect(baseRouter.selectModel).not.toHaveBeenCalled();

    const matureEroticResult = await router.selectModel({
      taskHint: 'companion_chat',
      policyTier: 'mature',
      contentIntent: 'erotic',
      requiredCapabilities: ['tool_use'],
    });
    expect(matureEroticResult?.modelId).toBe(VENICE_12);
    expect(matureEroticResult?.metadata?.omitTools).toBe(true);
  });

  it('still falls through to baseRouter when json_mode plus an unsupported capability is required', async () => {
    const baseResult = mockResult('gpt-6.3-astra');
    const baseRouter = createMockBaseRouter(baseResult);
    const router = new PolicyAwareRouter(catalog, baseRouter);

    const result = await router.selectModel({
      taskHint: 'structured_world',
      policyTier: 'private-adult',
      requiredCapabilities: ['json_mode', 'vision_input'],
    });
    expect(result).toBe(baseResult);
  });

  it('respects contentIntent filter', async () => {
    const router = new PolicyAwareRouter(catalog, null, {}, undefined, {
      availableProviders: ['openrouter', 'xai', 'venice'],
    });
    const result = await router.selectModel({
      taskHint: 'narration',
      policyTier: 'private-adult',
      contentIntent: 'horror',
    });
    expect(result).not.toBeNull();
    expect(result!.modelId).toBe(GROK_DIRECT);
  });

  it('filters both catalog candidates and per-tier overrides against excludedModelIds', async () => {
    const router = new PolicyAwareRouter(catalog, null, {
      mature: MISTRAL,
    });

    // Bare exclusion skips both the override and the catalog lead, picking x-ai/grok-4.20.
    const bareExcluded = await router.selectModel({
      taskHint: 'narration',
      policyTier: 'mature',
      excludedModelIds: [MISTRAL],
    });
    expect(bareExcluded?.modelId).toBe(GROK_OR);
    expect(bareExcluded?.modelInfo.providerId).toBe('openrouter');

    // Provider-prefixed exclusion (`provider:model`) skips x-ai/grok-4.20 too.
    const prefixedExcluded = await router.selectModel({
      taskHint: 'narration',
      policyTier: 'mature',
      excludedModelIds: [`openrouter:${MISTRAL}`, `openrouter:${GROK_OR}`],
    });
    expect(prefixedExcluded?.modelId).toBe('deepseek/deepseek-v4-pro-0813');

    // Excluding every eligible model delegates to baseRouter (or returns null).
    const baseResult = mockResult('gpt-4o');
    const baseRouter = createMockBaseRouter(baseResult);
    const veniceOnly = new PolicyAwareRouter(catalog, baseRouter, {}, 'mature', {
      availableProviders: ['venice'],
    });
    const exhausted = await veniceOnly.selectModel({
      taskHint: 'narration',
      excludedModelIds: [`venice:${VENICE_12}`, VENICE_RP],
    });
    expect(exhausted).toBe(baseResult);
  });

  // -------------------------------------------------------------------------
  // Mainstream-first escalation (escalationMode: 'on-demand' & preferMainstream)
  // -------------------------------------------------------------------------

  describe('mainstream-first escalation', () => {
    it('delegates general and untagged mature/private-adult calls to baseRouter in on-demand mode', async () => {
      const baseResult = mockResult('claude-sonnet-5-5');
      const baseRouter = createMockBaseRouter(baseResult);
      const router = new PolicyAwareRouter(catalog, baseRouter, {}, 'mature', {
        escalationMode: 'on-demand',
      });
      expect(router.escalationMode).toBe('on-demand');

      expect(await router.selectModel({ taskHint: 'help', policyTier: 'mature' })).toBe(baseResult);
      expect(
        await router.selectModel({ taskHint: 'help', policyTier: 'private-adult', contentIntent: 'general' }),
      ).toBe(baseResult);
      expect(baseRouter.selectModel).toHaveBeenCalledTimes(2);
    });

    it('returns null for general/untagged calls in on-demand mode when no baseRouter is set', async () => {
      const router = new PolicyAwareRouter(catalog, null, {}, 'private-adult', {
        escalationMode: 'on-demand',
      });
      expect(await router.selectModel({ taskHint: 'help' })).toBeNull();
      expect(await router.selectModel({ taskHint: 'help', contentIntent: 'general' })).toBeNull();
    });

    it('escalates romantic, erotic, violent, and horror intents to the uncensored catalog in on-demand mode', async () => {
      const baseRouter = createMockBaseRouter(mockResult('claude-sonnet-5-5'));
      const router = new PolicyAwareRouter(catalog, baseRouter, {}, 'mature', {
        escalationMode: 'on-demand',
      });

      for (const contentIntent of ['romantic', 'erotic', 'violent', 'horror'] as const) {
        const result = await router.selectModel({ taskHint: 'scene', contentIntent });
        expect(result?.modelId, contentIntent).toBe(MISTRAL);
        expect(result?.metadata?.policyRouted, contentIntent).toBe(true);
      }
      expect(baseRouter.selectModel).not.toHaveBeenCalled();
    });

    it('honors per-call preferMainstream on tier-default routers and explicit false on on-demand routers', async () => {
      const baseResult = mockResult('gpt-4o');
      const baseRouter = createMockBaseRouter(baseResult);
      const tierDefaultRouter = new PolicyAwareRouter(catalog, baseRouter, {}, 'mature');
      expect(tierDefaultRouter.escalationMode).toBe('tier-default');

      expect(
        await tierDefaultRouter.selectModel({ taskHint: 'general', preferMainstream: true }),
      ).toBe(baseResult);
      expect(
        await tierDefaultRouter.selectModel({
          taskHint: 'scene',
          contentIntent: 'erotic',
          preferMainstream: true,
        }),
      ).toMatchObject({ modelId: MISTRAL });

      const onDemandRouter = new PolicyAwareRouter(catalog, baseRouter, {}, 'mature', {
        escalationMode: 'on-demand',
      });
      expect(
        await onDemandRouter.selectModel({ taskHint: 'scene', preferMainstream: false }),
      ).toMatchObject({ modelId: MISTRAL });
    });

    it('preserves preferMainstream: true when an on-demand router delegates to a tier-default PolicyAwareRouter', async () => {
      const baseResult = mockResult('claude-sonnet-5-5');
      const mainstreamBase = createMockBaseRouter(baseResult);
      const innerTierDefault = new PolicyAwareRouter(catalog, mainstreamBase, {}, 'mature');
      const outerOnDemand = new PolicyAwareRouter(catalog, innerTierDefault, {}, 'mature', {
        escalationMode: 'on-demand',
      });

      expect(await outerOnDemand.selectModel({ taskHint: 'help' })).toBe(baseResult);
      expect(
        await outerOnDemand.selectModel({ taskHint: 'help', contentIntent: 'general' }),
      ).toBe(baseResult);
      expect(mainstreamBase.selectModel).toHaveBeenCalledTimes(2);

      // Non-general intent still escalates to the uncensored catalog.
      expect(
        await outerOnDemand.selectModel({ taskHint: 'scene', contentIntent: 'romantic' }),
      ).toMatchObject({ modelId: MISTRAL });
    });
  });

  // -------------------------------------------------------------------------
  // Base router delegation
  // -------------------------------------------------------------------------

  it('delegates to baseRouter for safe tier', async () => {
    const baseResult = mockResult('gpt-4o');
    const baseRouter = createMockBaseRouter(baseResult);
    const router = new PolicyAwareRouter(catalog, baseRouter);

    const params: ModelRouteParams = { taskHint: 'chat', policyTier: 'safe' };
    const result = await router.selectModel(params);

    expect(result).toBe(baseResult);
    expect(baseRouter.selectModel).toHaveBeenCalledWith(params, undefined);
  });

  it('delegates to baseRouter for standard tier', async () => {
    const baseResult = mockResult('claude-3-sonnet');
    const baseRouter = createMockBaseRouter(baseResult);
    const router = new PolicyAwareRouter(catalog, baseRouter);

    const result = await router.selectModel({
      taskHint: 'chat',
      policyTier: 'standard',
    });
    expect(result).toBe(baseResult);
  });

  it('does NOT delegate to baseRouter for private-adult tier in tier-default mode', async () => {
    const baseRouter = createMockBaseRouter(mockResult('gpt-4o'));
    const router = new PolicyAwareRouter(catalog, baseRouter);

    const result = await router.selectModel({
      taskHint: 'chat',
      policyTier: 'private-adult',
    });
    expect(result).not.toBeNull();
    expect(result!.modelInfo.providerId).toBe('openrouter');
    expect(result!.modelId).toBe(GROK_OR);
    expect(baseRouter.selectModel).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // Overrides
  // -------------------------------------------------------------------------

  it('uses override model when provided for the tier', async () => {
    const router = new PolicyAwareRouter(catalog, null, {
      'private-adult': 'custom/my-uncensored-model',
    });

    const result = await router.selectModel({
      taskHint: 'chat',
      policyTier: 'private-adult',
    });
    expect(result).not.toBeNull();
    expect(result!.modelId).toBe('custom/my-uncensored-model');
    expect(result!.reasoning).toContain('Override');
  });

  it('falls through to catalog when override not set for the tier', async () => {
    const router = new PolicyAwareRouter(catalog, null, {
      'mature': 'custom/mature-model',
    });

    // private-adult has no override, should use catalog
    const result = await router.selectModel({
      taskHint: 'chat',
      policyTier: 'private-adult',
    });
    expect(result).not.toBeNull();
    expect(result!.modelId).not.toBe('custom/mature-model');
  });

  // -------------------------------------------------------------------------
  // defaultPolicyTier
  // -------------------------------------------------------------------------

  it('uses defaultPolicyTier when params.policyTier is absent', async () => {
    const router = new PolicyAwareRouter(catalog, null, {}, 'private-adult');

    const result = await router.selectModel({ taskHint: 'chat' });
    expect(result).not.toBeNull();
    expect(result!.modelInfo.providerId).toBe('openrouter');
    expect(result!.modelId).toBe(GROK_OR);
    expect(result!.metadata?.policyRouted).toBe(true);
  });

  it('params.policyTier overrides defaultPolicyTier', async () => {
    const router = new PolicyAwareRouter(catalog, null, {}, 'private-adult');

    const result = await router.selectModel({
      taskHint: 'chat',
      policyTier: 'safe',
    });
    expect(result).toBeNull();
  });

  // -------------------------------------------------------------------------
  // Initialization
  // -------------------------------------------------------------------------

  it('initialize is a no-op (does not throw)', async () => {
    const router = new PolicyAwareRouter(catalog);
    await expect(router.initialize({}, null)).resolves.toBeUndefined();
  });

  it('exposes routerId', () => {
    const router = new PolicyAwareRouter(catalog);
    expect(router.routerId).toBe('policy_aware_router_v1');
  });
});

describe('PolicyAwareRouter.policyTier', () => {
  const catalog = createUncensoredModelCatalog();

  it('exposes the router default tier', () => {
    expect(new PolicyAwareRouter(catalog, null, {}, 'mature').policyTier).toBe('mature');
    expect(new PolicyAwareRouter(catalog).policyTier).toBeUndefined();
  });

  it('falls back to the base router tier when it has none of its own', () => {
    const base = new PolicyAwareRouter(catalog, null, {}, 'private-adult');
    expect(new PolicyAwareRouter(catalog, base).policyTier).toBe('private-adult');
    expect(new PolicyAwareRouter(catalog, base, {}, 'mature').policyTier).toBe('mature');
  });

  it('reports the tier its selection applies: a safe or standard default hands the request to the base unchanged', async () => {
    const saved = CATALOG_ENV_KEYS.map((k) => [k, process.env[k]] as [string, string | undefined]);
    for (const k of CATALOG_ENV_KEYS) delete process.env[k];
    try {
      const matureBase = new PolicyAwareRouter(catalog, null, {}, 'mature');
      const standardOverMature = new PolicyAwareRouter(catalog, matureBase, {}, 'standard');
      // The wrapper delegates a request that carries no tier, so the base's
      // mature default picks the model, and the getter says so.
      const picked = await standardOverMature.selectModel({ taskHint: 'chat' });
      expect(picked?.modelId).toBe(MISTRAL);
      expect(standardOverMature.policyTier).toBe('mature');
      expect(new PolicyAwareRouter(catalog, matureBase, {}, 'safe').policyTier).toBe('mature');
      // With no base default, the wrapper's own safe/standard default stands.
      expect(new PolicyAwareRouter(catalog, null, {}, 'standard').policyTier).toBe('standard');
      expect(new PolicyAwareRouter(catalog, new PolicyAwareRouter(catalog), {}, 'safe').policyTier).toBe('safe');
    } finally {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
