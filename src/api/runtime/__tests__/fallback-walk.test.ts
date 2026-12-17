import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  advanceFallbackWalk,
  buildPolicyAwareFallbackChain,
  gateFallbackEntry,
  INITIAL_FALLBACK_WALK,
  resolveFallbackChain,
  resolvePolicyTier,
  type ResolvedFallbackEntry,
} from '../../generateText.js';
import { PolicyAwareRouter } from '../../../core/llm/routing/PolicyAwareRouter.js';
import { createUncensoredModelCatalog } from '../../../core/llm/routing/UncensoredModelCatalog.js';
import { PROVIDER_DEFAULTS } from '../provider-defaults.js';

const MISTRAL = 'mistralai/mistral-large-2512';
const GROK_DIRECT = 'grok-4.20-0309-non-reasoning';
const GROK_OR = 'x-ai/grok-4.20';
const DEEPSEEK_V4 = 'deepseek/deepseek-v4-pro-0813';
const CYDONIA = 'thedrummer/cydonia-24b-v4.1';
const DOLPHIN = 'cognitivecomputations/dolphin-mistral-24b-venice-edition';
const DEEPSEEK_V32 = 'deepseek/deepseek-v3.2';
const LLAMA = 'meta-llama/llama-3.3-70b-instruct';
const ENV_KEYS = [
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENROUTER_API_KEY',
  'GEMINI_API_KEY',
  'XAI_API_KEY',
  'VENICE_API_KEY',
] as const;

function coded(code: string, message = 'failed') {
  const err = new Error(message) as Error & { code?: string };
  err.code = code;
  return err;
}
function status(httpStatus: number) {
  const err = new Error(`[${httpStatus}] failed`) as Error & { httpStatus?: number };
  err.httpStatus = httpStatus;
  return err;
}
const roles = (chain: ResolvedFallbackEntry[]) =>
  chain.map((e) => `${e.model}${e.walkRole ? `(${e.walkRole})` : ''}`);

describe('resolveFallbackChain', () => {
  let saved: Array<[string, string | undefined]>;
  beforeEach(() => {
    saved = ENV_KEYS.map((k) => [k, process.env[k]] as [string, string | undefined]);
    for (const k of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY', 'GEMINI_API_KEY'] as const) {
      process.env[k] = 'test';
    }
    delete process.env.XAI_API_KEY;
    delete process.env.VENICE_API_KEY;
  });
  afterEach(() => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('mature after a Claude first model: two standing legs, then refills, then the suffix', () => {
    const chain = resolveFallbackChain(buildPolicyAwareFallbackChain('mature', 'anthropic'), {
      primary: { provider: 'anthropic', model: 'claude-sonnet-5-5' },
    });
    expect(roles(chain)).toEqual([
      `${MISTRAL}(standing)`,
      `${GROK_OR}(standing)`,
      `${DEEPSEEK_V4}(refill)`,
      `${CYDONIA}(refill)`,
      `${DOLPHIN}(refill)`,
      `${DEEPSEEK_V32}(refill)`,
      `${LLAMA}(refill)`,
      'gpt-6.3-astra',
      'openai/gpt-6.3-astra',
      'gemini-3.1-pro-preview',
    ]);
  });

  it('mature after mistral-large-2512 failed: its leg dropped, grok and deepseek-v4 standing, rest refills', () => {
    const skipped: string[] = [];
    const chain = resolveFallbackChain(buildPolicyAwareFallbackChain('mature', 'openrouter'), {
      primary: { provider: 'openrouter', model: MISTRAL },
      onSkip: (entry, reason) => skipped.push(`${entry.model}:${reason}`),
    });
    expect(roles(chain).slice(0, 3)).toEqual([
      `${GROK_OR}(standing)`,
      `${DEEPSEEK_V4}(standing)`,
      `${CYDONIA}(refill)`,
    ]);
    expect(skipped).toEqual([`${MISTRAL}:failed_primary`]);
  });

  it('private-adult after x-ai/grok-4.20 failed: mistral and deepseek-v4 standing, rest refills', () => {
    const chain = resolveFallbackChain(buildPolicyAwareFallbackChain('private-adult', 'openrouter'), {
      primary: { provider: 'openrouter', model: GROK_OR },
    });
    expect(chain.filter((e) => e.group === 'uncensored').map((e) => `${e.model}(${e.walkRole})`)).toEqual([
      `${MISTRAL}(standing)`,
      `${DEEPSEEK_V4}(standing)`,
      `${CYDONIA}(refill)`,
      `${DOLPHIN}(refill)`,
      `${DEEPSEEK_V32}(refill)`,
    ]);
  });

  it('includes xai and venice legs when XAI_API_KEY and VENICE_API_KEY are set', () => {
    process.env.XAI_API_KEY = 'xai-test';
    process.env.VENICE_API_KEY = 'venice-test';
    const chain = buildPolicyAwareFallbackChain('private-adult', 'anthropic');
    const uncensored = chain.filter((e) => e.group === 'uncensored');
    expect(uncensored[0]).toMatchObject({ provider: 'xai', model: GROK_DIRECT });
    expect(uncensored[1]).toMatchObject({
      provider: 'openrouter',
      model: GROK_OR,
      requestParams: { provider: { zdr: true }, reasoning: { enabled: false } },
    });
    expect(uncensored.some((e) => e.provider === 'venice' && e.model === 'venice-uncensored-role-play')).toBe(true);
  });

  it('drops a policy-default suffix entry naming the failed first model, keeps a caller entry naming it', () => {
    const chain = resolveFallbackChain(
      [{ provider: 'openai', model: 'gpt-6.3-astra' }, ...buildPolicyAwareFallbackChain('mature')],
      { primary: { provider: 'openai', model: 'gpt-6.3-astra' } },
    );
    const openai = chain.filter((e) => e.provider === 'openai' && e.model === 'gpt-6.3-astra');
    expect(openai).toHaveLength(1);
    expect(openai[0]!.origin).toBeUndefined();
  });

  it('skips catalog models lacking an explicitly required capability, under either spelling', () => {
    for (const capability of ['function_calling', 'tool_use']) {
      const skipped: string[] = [];
      const chain = resolveFallbackChain(buildPolicyAwareFallbackChain('mature', 'anthropic'), {
        primary: { provider: 'anthropic', model: 'claude-sonnet-5-5' },
        requiredCapabilities: [capability],
        onSkip: (entry, reason) => skipped.push(`${entry.model}:${reason}`),
      });
      const models = chain.map((e) => e.model);
      expect(models).toContain(MISTRAL);
      expect(models).toContain(GROK_OR);
      expect(models).not.toContain(CYDONIA);
      expect(models).not.toContain(DOLPHIN);
      expect(models).toContain('gpt-6.3-astra');
      expect(skipped).toEqual([`${CYDONIA}:missing_capability`, `${DOLPHIN}:missing_capability`]);
    }
  });

  it('skips an excluded model', () => {
    const chain = resolveFallbackChain(buildPolicyAwareFallbackChain('mature', 'anthropic'), {
      primary: { provider: 'anthropic', model: 'claude-sonnet-5-5' },
      excludedModelIds: [GROK_OR],
    });
    expect(roles(chain).slice(0, 2)).toEqual([`${MISTRAL}(standing)`, `${DEEPSEEK_V4}(standing)`]);
  });

  it('checks a leg as it will be sent: a provider default model, a provider-qualified id', () => {
    const skipped: string[] = [];
    const chain = resolveFallbackChain(
      [{ provider: 'openai' }, { provider: 'openrouter', model: `openrouter:${DOLPHIN}` }, { provider: 'openrouter', model: MISTRAL }],
      {
        primary: { provider: 'anthropic', model: 'claude-sonnet-5-5' },
        excludedModelIds: [PROVIDER_DEFAULTS.openai!.text!],
        requiredCapabilities: ['function_calling'],
        onSkip: (entry, reason) => skipped.push(`${entry.model ?? `${entry.provider} default`}:${reason}`),
      },
    );
    expect(chain.map((e) => e.model)).toEqual([MISTRAL]);
    expect(skipped).toEqual(['openai default:excluded_model', `openrouter:${DOLPHIN}:missing_capability`]);
  });

  it('matches an exclusion by the model as written and as sent, with or without a provider prefix', () => {
    const skipped: string[] = [];
    const chain = resolveFallbackChain(
      [
        { provider: 'openrouter', model: `openrouter:${DOLPHIN}` },
        { provider: 'openrouter', model: DOLPHIN },
        { provider: 'openrouter', model: `openrouter:${CYDONIA}` },
        // Sent as `gpt-6.3-astra` (the prefix repeats the provider): the
        // exclusion matches it as written and after its known `openai/` prefix.
        { provider: 'openai', model: 'openai/gpt-6.3-astra' },
        { provider: 'openrouter', model: MISTRAL },
      ],
      {
        primary: { provider: 'anthropic', model: 'claude-sonnet-5-5' },
        excludedModelIds: [`openrouter:${DOLPHIN}`, CYDONIA, 'openai/gpt-6.3-astra'],
        onSkip: (entry, reason) => skipped.push(`${entry.model}:${reason}`),
      },
    );
    expect(chain.map((e) => e.model)).toEqual([MISTRAL]);
    expect(skipped).toEqual([
      `openrouter:${DOLPHIN}:excluded_model`,
      `${DOLPHIN}:excluded_model`,
      `openrouter:${CYDONIA}:excluded_model`,
      'openai/gpt-6.3-astra:excluded_model',
    ]);
  });

  it('walks a safe chain verbatim', () => {
    const chain = buildPolicyAwareFallbackChain('safe', 'openai');
    expect(resolveFallbackChain(chain, { primary: { provider: 'openai', model: 'gpt-5.5' } })).toEqual(chain);
  });
});

describe('gateFallbackEntry and advanceFallbackWalk', () => {
  const refill: ResolvedFallbackEntry = {
    provider: 'openrouter',
    model: DEEPSEEK_V4,
    origin: 'policy-default',
    group: 'uncensored',
    walkRole: 'refill',
  };
  const claudeDirect: ResolvedFallbackEntry = { provider: 'anthropic', model: 'claude-sonnet-5', origin: 'policy-default' };
  const claudeRouted: ResolvedFallbackEntry = {
    provider: 'openrouter',
    model: 'anthropic/claude-sonnet-5',
    origin: 'policy-default',
  };
  const claudeCaller: ResolvedFallbackEntry = { provider: 'anthropic', model: 'claude-opus-5-5' };

  it('runs a refill only while one is owed, and spends it', () => {
    expect(gateFallbackEntry(INITIAL_FALLBACK_WALK, refill)).toEqual({ run: false, reason: 'refill_not_owed' });
    expect(gateFallbackEntry({ refillsOwed: 1, refusalSeen: false }, refill)).toEqual({
      run: true,
      state: { refillsOwed: 0, refusalSeen: false },
    });
  });

  it('passes over the policy chain Claude legs after a refusal, never a caller Claude leg', () => {
    const afterRefusal = { refillsOwed: 0, refusalSeen: true };
    expect(gateFallbackEntry(afterRefusal, claudeDirect)).toEqual({ run: false, reason: 'claude_after_refusal' });
    expect(gateFallbackEntry(afterRefusal, claudeRouted)).toEqual({ run: false, reason: 'claude_after_refusal' });
    expect(gateFallbackEntry(afterRefusal, claudeCaller).run).toBe(true);
    expect(gateFallbackEntry(INITIAL_FALLBACK_WALK, claudeDirect).run).toBe(true);
  });

  it('owes a refill for a standing leg that failed on availability or did not fit', () => {
    expect(advanceFallbackWalk(INITIAL_FALLBACK_WALK, 'standing', status(429)).refillsOwed).toBe(1);
    expect(advanceFallbackWalk(INITIAL_FALLBACK_WALK, 'standing', coded('CONTEXT_WINDOW_EXCEEDED')).refillsOwed).toBe(1);
    expect(advanceFallbackWalk(INITIAL_FALLBACK_WALK, 'standing', coded('REQUEST_TIMEOUT')).refillsOwed).toBe(1);
    expect(advanceFallbackWalk(INITIAL_FALLBACK_WALK, 'standing', undefined).refillsOwed).toBe(1);
  });

  it('owes nothing after a content decline, and records only a refusal', () => {
    expect(advanceFallbackWalk(INITIAL_FALLBACK_WALK, 'standing', coded('content_filter'))).toEqual({
      refillsOwed: 0,
      refusalSeen: true,
    });
    expect(advanceFallbackWalk(INITIAL_FALLBACK_WALK, 'standing', coded('content_policy_violation'))).toEqual({
      refillsOwed: 0,
      refusalSeen: false,
    });
  });

  it('owes nothing for a refill or the first model, but records the first model refusal', () => {
    expect(advanceFallbackWalk(INITIAL_FALLBACK_WALK, 'refill', status(429)).refillsOwed).toBe(0);
    expect(advanceFallbackWalk(INITIAL_FALLBACK_WALK, undefined, status(429)).refillsOwed).toBe(0);
    expect(advanceFallbackWalk(INITIAL_FALLBACK_WALK, undefined, coded('content_filter')).refusalSeen).toBe(true);
  });
});

describe('resolvePolicyTier', () => {
  const catalog = createUncensoredModelCatalog();

  type TierCase = [opts: Parameters<typeof resolvePolicyTier>[0], expected: string | undefined];
  const TIER_CASES: TierCase[] = [
    [{ routerParams: { policyTier: 'standard' }, policyTier: 'mature' }, 'standard'],
    [{ policyTier: 'mature', router: { policyTier: 'private-adult' } }, 'mature'],
    [{ hostPolicy: {}, router: { policyTier: 'mature' } }, 'standard'],
    [{ hostPolicy: { policyTier: 'private-adult' } }, 'private-adult'],
    [{ router: { policyTier: 'mature' } }, 'mature'],
    [{}, undefined],
  ];
  it.each(TIER_CASES)('%j -> %s', (opts, expected) => {
    expect(resolvePolicyTier(opts)).toBe(expected);
  });

  it('reads a delegating router base default', () => {
    const base = new PolicyAwareRouter(catalog, null, {}, 'private-adult');
    expect(resolvePolicyTier({ router: new PolicyAwareRouter(catalog, base) })).toBe('private-adult');
  });
});
