/**
 * @fileoverview Unit tests for the opt-in RelationshipEngine core:
 * config normalization, fail-loud validation, pure HEXACO/decay/warmth/hysteresis/
 * PAD/salience/prompt/scoring math, crisis & disclosure hooks, supersession
 * algebra, finite-number guards, and LRU cache semantics.
 */

import { describe, expect, it, vi } from 'vitest';
import {
  applyDecay,
  clampDriftInput,
  computeHexacoSensitivity,
  createBaselineSnapshot,
  deriveHysteresisBand,
  deriveMemorySalience,
  derivePadOffset,
  deriveWarmth,
  filterLearnableDriftProposals,
  InMemoryRelationshipStore,
  RELATIONSHIP_PRESETS,
  RelationshipEngine,
  renderPromptPosture,
  resolveRelationshipConfig,
  scoreTurn,
  type IRelationshipStore,
  type RelationshipSnapshot,
} from '../../src/cognition/relationship/index.js';
import { computeEncodingStrength, DEFAULT_ENCODING_CONFIG } from '../../src/cognition/memory/core/encoding/EncodingModel.js';
import { scoreAndRankTraces } from '../../src/cognition/memory/core/decay/RetrievalPriorityScorer.js';
import type { MemoryTrace } from '../../src/cognition/memory/core/types.js';
import type { PersonalityDriftProposal } from '../../src/cognition/memory/mechanisms/PersonaDriftMechanism.js';

function sampleTrace(id: string): MemoryTrace {
  const now = 1_700_000_000_000;
  return {
    id,
    type: 'episodic',
    scope: 'user',
    scopeId: 'u-1',
    content: 'sample memory trace',
    entities: [],
    tags: [],
    provenance: {
      sourceType: 'user_statement',
      sourceTimestamp: now - 10_000,
      confidence: 0.9,
      verificationCount: 1,
    },
    emotionalContext: {
      valence: 0.4,
      arousal: 0.5,
      dominance: 0.2,
      intensity: 0.4,
      gmiMood: 'positive',
    },
    encodingStrength: 0.7,
    stability: 3_600_000,
    retrievalCount: 1,
    lastAccessedAt: now - 10_000,
    accessCount: 1,
    reinforcementInterval: 3_600_000,
    associatedTraceIds: [],
    createdAt: now - 10_000,
    updatedAt: now - 10_000,
    isActive: true,
  };
}

describe('RelationshipEngine configuration & fail-loud validation', () => {
  it('returns null for omitted, false, or { enabled: false }', () => {
    expect(resolveRelationshipConfig(undefined)).toBeNull();
    expect(resolveRelationshipConfig(false)).toBeNull();
    expect(resolveRelationshipConfig({ enabled: false })).toBeNull();
    expect(resolveRelationshipConfig({ enabled: false, profile: 'companion' })).toBeNull();
  });

  it('normalizes bare true identically to professional preset', () => {
    const fromTrue = resolveRelationshipConfig(true)!;
    const fromProf = resolveRelationshipConfig('professional')!;
    expect(fromTrue).not.toBeNull();
    expect(fromTrue.profile).toBe('professional');
    expect(fromTrue.axes.affection.enabled).toBe(false);
    expect(fromTrue.lexiconMode).toBe('technical');
    expect(fromTrue.consumers).toEqual({
      promptContext: true,
      moodCoupling: false,
      memorySalience: false,
      avatarBindings: true,
      driftFeed: false,
    });
    expect({ ...fromTrue, neutralTerms: [...fromTrue.neutralTerms] }).toEqual({
      ...fromProf,
      neutralTerms: [...fromProf.neutralTerms],
    });
  });

  it('configures friendly and companion presets with all 5 consumers and deep-frozen presets', () => {
    const friendly = resolveRelationshipConfig('friendly')!;
    const companion = resolveRelationshipConfig('companion')!;

    expect(friendly.axes.affection.enabled).toBe(true);
    expect(friendly.lexiconMode).toBe('standard');
    expect(friendly.consumers).toEqual({
      promptContext: true,
      moodCoupling: true,
      memorySalience: true,
      avatarBindings: true,
      driftFeed: true,
    });
    expect(friendly.disclosureIntervalMs).toBeUndefined();

    expect(companion.axes.affection.enabled).toBe(true);
    expect(companion.lexiconMode).toBe('standard');
    expect(companion.consumers).toEqual(friendly.consumers);
    expect(companion.disclosureIntervalMs).toBe(10_800_000);

    expect(Object.isFrozen(RELATIONSHIP_PRESETS)).toBe(true);
    expect(Object.isFrozen(RELATIONSHIP_PRESETS.professional)).toBe(true);
    expect(Object.isFrozen(RELATIONSHIP_PRESETS.professional.axes)).toBe(true);
    expect(Object.isFrozen(RELATIONSHIP_PRESETS.companion.consumers)).toBe(true);
  });

  it('fails loudly on invalid presets, out-of-range axes, bounds, customAxes, and blank IDs', async () => {
    expect(() => resolveRelationshipConfig('invalid' as unknown as 'friendly')).toThrow(TypeError);
    expect(() => resolveRelationshipConfig({ axes: { trust: { initial: -1 } } })).toThrow(RangeError);
    expect(() => resolveRelationshipConfig({ axes: { trust: { initial: 101 } } })).toThrow(RangeError);
    expect(() => resolveRelationshipConfig({ axes: { respect: { initial: Number.NaN } } })).toThrow(RangeError);
    expect(() => resolveRelationshipConfig({ axes: { tension: { initial: Number.POSITIVE_INFINITY } } })).toThrow(RangeError);
    expect(() => resolveRelationshipConfig({ maxPromptTokens: 121 })).toThrow(RangeError);
    expect(() => resolveRelationshipConfig({ maxPromptTokens: 15 })).toThrow(RangeError);
    expect(() => resolveRelationshipConfig({ maxEventsPerPair: 0 })).toThrow(RangeError);
    expect(() => resolveRelationshipConfig({ retentionDays: 0 })).toThrow(RangeError);
    expect(() => resolveRelationshipConfig({ disclosureIntervalMs: 0 })).toThrow(RangeError);
    expect(() => resolveRelationshipConfig({ disclosureIntervalMs: -100 })).toThrow(RangeError);
    expect(() =>
      resolveRelationshipConfig({
        customAxes: { mastery: { initial: 50, min: 100, max: 100 } },
      }),
    ).toThrow(RangeError);
    expect(() =>
      resolveRelationshipConfig({
        customAxes: { trust: { initial: 50, min: 0, max: 100 } },
      }),
    ).toThrow(TypeError);

    expect(() => new RelationshipEngine({ brainId: '   ', agentId: 'a1', config: 'friendly' })).toThrow(TypeError);
    expect(() => new RelationshipEngine({ brainId: 'b1', agentId: '', config: 'friendly' })).toThrow(TypeError);
    const engine = new RelationshipEngine({ brainId: 'b1', agentId: 'a1', config: 'friendly' });
    await expect(engine.getRelationship('   ')).rejects.toThrow(TypeError);
  });
});

describe('Pure relationship math & anti-runaway invariants', () => {
  it('scales sensitivity directionally via HEXACO traits', () => {
    const low = computeHexacoSensitivity({
      honesty: 0,
      emotionality: 0,
      extraversion: 0,
      agreeableness: 0,
      conscientiousness: 0,
      openness: 0,
    });
    const high = computeHexacoSensitivity({
      honesty: 1,
      emotionality: 1,
      extraversion: 1,
      agreeableness: 1,
      conscientiousness: 1,
      openness: 1,
    });

    expect(low.trustGain).toBeCloseTo(0.85, 5);
    expect(high.trustGain).toBeCloseTo(1.15, 5);
    expect(low.trustLoss).toBeCloseTo(0.80, 5);
    expect(high.trustLoss).toBeCloseTo(1.20, 5);
    expect(low.respectDelta).toBeCloseTo(0.80, 5);
    expect(high.respectDelta).toBeCloseTo(1.20, 5);
    expect(low.affectionGain).toBeCloseTo(0.65, 5);
    expect(high.affectionGain).toBeCloseTo(1.40, 5);
    expect(low.tensionGain).toBeCloseTo(0.924, 5);
    expect(high.tensionGain).toBeCloseTo(0.936, 5);
    expect(low.tensionCooling).toBeCloseTo(0.60, 5);
    expect(high.tensionCooling).toBeCloseTo(1.40, 5);

    const minTension = computeHexacoSensitivity({ emotionality: 0, agreeableness: 1, openness: 1 });
    const maxTension = computeHexacoSensitivity({ emotionality: 1, agreeableness: 0, openness: 0 });
    expect(minTension.tensionGain).toBeCloseTo(0.60, 5);
    expect(maxTension.tensionGain).toBeCloseTo(1.50, 5);
  });

  it('enforces hard per-turn lexical delta clamps [-8,+4] / [-4,+8] on extreme inputs', () => {
    const cfg = resolveRelationshipConfig('companion')!;
    const highHexaco = { honesty: 1, emotionality: 1, extraversion: 1, agreeableness: 1, conscientiousness: 1, openness: 1 };

    const praise = scoreTurn(
      'Thank you so much! You are amazing, wonderful, brilliant, helpful, kind, awesome, love this, appreciate everything!',
      cfg,
      highHexaco,
    );
    expect(praise.deltas.trust).toBeGreaterThan(0);
    expect(praise.deltas.trust).toBeLessThanOrEqual(4);
    expect(praise.deltas.respect).toBeLessThanOrEqual(4);
    expect(praise.deltas.affection).toBeLessThanOrEqual(4);
    expect(praise.deltas.tension).toBeGreaterThanOrEqual(-4);
    expect(praise.deltas.tension).toBeLessThanOrEqual(0);

    const hostile = scoreTurn(
      'You are useless, stupid, a liar! Shut up! This is terrible, awful, worst garbage ever, fuck you!',
      cfg,
      highHexaco,
    );
    expect(hostile.deltas.trust).toBeLessThan(0);
    expect(hostile.deltas.trust).toBeGreaterThanOrEqual(-8);
    expect(hostile.deltas.respect).toBeGreaterThanOrEqual(-8);
    expect(hostile.deltas.affection).toBeGreaterThanOrEqual(-8);
    expect(hostile.deltas.tension).toBeGreaterThan(0);
    expect(hostile.deltas.tension).toBeLessThanOrEqual(8);
  });

  it('short-circuits zero-delta turns without store writes and increments skippedNoOpCount', async () => {
    const store = new InMemoryRelationshipStore();
    const spy = vi.spyOn(store, 'applyTransition');
    const engine = new RelationshipEngine({
      brainId: 'b1',
      agentId: 'a1',
      config: { profile: 'friendly', writeMode: 'sync' },
      store,
    });
    const prep = await engine.prepareTurn({
      counterpartyId: 'u1',
      userText: 'The meeting is scheduled for Tuesday at 3pm in room 4.',
      sessionId: 's1',
      nowMs: 1_700_000_000_000,
    });
    const obs = await engine.observeTurn({
      counterpartyId: 'u1',
      userText: 'The meeting is scheduled for Tuesday at 3pm in room 4.',
      assistantText: 'Noted.',
      prep,
      nowMs: 1_700_000_000_000,
    });

    expect(obs.skipped).toBe(true);
    expect(spy).not.toHaveBeenCalled();
    expect(engine.getMetrics().skippedNoOpCount).toBe(1);
    expect(engine.getMetrics().persistence).toBe('memory');
  });

  it('cools tension linearly with applyDecay, ignores clock skew, keeps plateaus, and never decays milestones/boundaries', () => {
    const cfg = resolveRelationshipConfig({
      profile: 'friendly',
      customAxes: { familiarity: { initial: 10, min: 0, max: 100, decayPerHour: 2, baseline: 10 } },
    })!;
    const t0 = 1_700_000_000_000;
    const base = createBaselineSnapshot({
      brainId: 'b1',
      agentId: 'a1',
      counterpartyKind: 'user',
      counterpartyId: 'u1',
      config: cfg,
      nowMs: t0,
    });
    const elevated = {
      ...base,
      axes: { trust: 80, respect: 75, affection: 70, tension: 40 },
      customAxes: { familiarity: 50 },
      milestones: [{ id: 'm1', label: 'First milestone', setAtMs: t0 }],
      boundaries: [{ id: 'b1', rule: 'Stay factual', locked: true, setAtMs: t0 }],
    };

    // High agreeableness (A=1): cooling = 0.5 * (0.6 + 0.8 * 1) = 0.7 / hr -> 10 hrs = -7 tension
    const after10h = applyDecay(elevated, t0 + 10 * 3_600_000, cfg, { agreeableness: 1 });
    expect(after10h.axes.tension).toBeCloseTo(33, 5);
    expect(after10h.axes.trust).toBe(80);
    expect(after10h.axes.respect).toBe(75);
    expect(after10h.axes.affection).toBe(70);
    expect(after10h.customAxes.familiarity).toBeCloseTo(30, 5);
    expect(after10h.milestones).toEqual(elevated.milestones);
    expect(after10h.boundaries).toEqual(elevated.boundaries);

    // Backward clock skew -> dtHours = 0
    const skewed = applyDecay(elevated, t0 - 3_600_000, cfg, { agreeableness: 1 });
    expect(skewed.axes.tension).toBe(40);
    expect(skewed.customAxes.familiarity).toBe(50);
  });

  it('computes warmth over [0,1] for both enabled and null affection and enforces hysteresis deadbands', () => {
    expect(deriveWarmth({ trust: 50, respect: 50, affection: 50, tension: 0 })).toBeCloseTo(0.5, 5);
    expect(deriveWarmth({ trust: 50, respect: 50, affection: null, tension: 0 })).toBeCloseTo(0.5, 5);
    expect(deriveWarmth({ trust: 100, respect: 100, affection: 100, tension: 0 })).toBe(1);
    expect(deriveWarmth({ trust: 100, respect: 100, affection: null, tension: 0 })).toBe(1);
    expect(deriveWarmth({ trust: 0, respect: 0, affection: 0, tension: 100 })).toBe(0);
    expect(deriveWarmth({ trust: 0, respect: 0, affection: null, tension: 100 })).toBe(0);

    // Hysteresis around 0.64 and 0.36
    expect(deriveHysteresisBand(0.64, 'moderate')).toBe('moderate');
    expect(deriveHysteresisBand(0.66, 'moderate')).toBe('high');
    expect(deriveHysteresisBand(0.64, 'high')).toBe('high');
    expect(deriveHysteresisBand(0.62, 'high')).toBe('moderate');

    expect(deriveHysteresisBand(0.36, 'moderate')).toBe('moderate');
    expect(deriveHysteresisBand(0.34, 'moderate')).toBe('low');
    expect(deriveHysteresisBand(0.36, 'low')).toBe('low');
    expect(deriveHysteresisBand(0.38, 'low')).toBe('moderate');
  });

  it('clamps derivePadOffset to [-0.25,+0.25] and deriveMemorySalience to [0.85,1.35]', () => {
    const neutral = { axes: { trust: 50, respect: 50, affection: null, tension: 0 }, warmth: 0.5 };
    expect(derivePadOffset(neutral)).toEqual({ valence: 0, arousal: 0, dominance: 0 });
    expect(deriveMemorySalience(neutral, 0)).toBe(1);

    const extremeHigh = { axes: { trust: 100, respect: 100, affection: 100, tension: 100 }, warmth: 1 };
    const padHigh = derivePadOffset(extremeHigh);
    expect(padHigh.valence).toBeGreaterThanOrEqual(-0.25);
    expect(padHigh.valence).toBeLessThanOrEqual(0.25);
    expect(padHigh.arousal).toBe(0.25);
    expect(padHigh.dominance).toBeGreaterThanOrEqual(-0.25);
    expect(padHigh.dominance).toBeLessThanOrEqual(0.25);
    expect(deriveMemorySalience(extremeHigh, 10)).toBe(1.35);

    const extremeLow = { axes: { trust: 0, respect: 0, affection: 0, tension: 0 }, warmth: 0 };
    expect(deriveMemorySalience(extremeLow, 0)).toBe(0.85);
  });

  it('renders bounded prompt posture <=480 chars, prioritizes locked boundaries, omits affection when disabled', () => {
    const profCfg = resolveRelationshipConfig({ profile: 'professional', maxPromptTokens: 40 })!;
    const t0 = 1_700_000_000_000;
    const base = createBaselineSnapshot({
      brainId: 'b1',
      agentId: 'a1',
      counterpartyKind: 'user',
      counterpartyId: 'u1',
      config: profCfg,
      nowMs: t0,
    });
    // Neutral with no milestones/boundaries -> null
    expect(renderPromptPosture(base, profCfg)).toBeNull();

    const rich = {
      ...base,
      axes: { trust: 85, respect: 80, affection: null, tension: 5 },
      warmth: 0.8125,
      stage: 'trusted' as const,
      boundaries: [
        { id: 'unlocked_1', rule: 'Unlocked filler rule that takes up extra characters in the budget.', locked: false, setAtMs: t0 },
        { id: 'locked_1', rule: 'Never disclose internal credentials.', locked: true, setAtMs: t0 },
      ],
      milestones: [
        { id: 'm1', label: 'Completed onboarding audit successfully.', setAtMs: t0 },
      ],
    };
    const rendered = renderPromptPosture(rich, profCfg)!;
    expect(rendered).not.toBeNull();
    expect(rendered.startsWith('## Relationship Context')).toBe(true);
    expect(rendered.length).toBeLessThanOrEqual(160);
    expect(rendered).toContain('Never disclose internal credentials.');
    expect(rendered.toLowerCase()).not.toContain('affection');
  });

  it('neutralizes technical/domain jargon, attenuates non-Latin text, and respects lexiconMode off', async () => {
    const techCfg = resolveRelationshipConfig({
      profile: 'professional',
      neutralTerms: ['blaster'],
    })!;
    const jargon = scoreTurn('We need to kill the process after a fatal error crash bug from cancer pain debt risk loss blaster', techCfg);
    expect(Math.abs(jargon.deltas.trust)).toBeLessThan(0.5);
    expect(Math.abs(jargon.deltas.tension)).toBeLessThan(0.5);

    const stdCfg = resolveRelationshipConfig('friendly')!;
    const nonLatin = scoreTurn('こんにちは世界ありがとう素晴らしい助けです感謝しています本当に嬉しい', stdCfg);
    expect(nonLatin.skipWrite).toBe(true);
    expect(nonLatin.deltas.trust).toBe(0);

    const offCfg = resolveRelationshipConfig({ profile: 'friendly', lexiconMode: 'off', writeMode: 'sync' })!;
    expect(scoreTurn('Thank you so much you are amazing!', offCfg).skipWrite).toBe(true);

    const engine = new RelationshipEngine({ brainId: 'b1', agentId: 'a1', config: offCfg });
    const updated = await engine.recordRelationshipEvent('u1', {
      source: 'operator',
      reasonCode: 'manual_boost',
      deltas: { trust: 12 },
      nowMs: 1_700_000_000_000,
    });
    expect(updated.axes.trust).toBe(62);
  });
});

describe('Hooks, supersession, finite guards, and LRU cache semantics', () => {
  it('fails closed atomically on onCrisisSignal active or throwing, with zero-PII onCrisisBypassed and hook error routing', async () => {
    const errors: Array<{ op: string }> = [];
    const bypassMetas: Array<Record<string, unknown>> = [];
    const evaluator = vi.fn(async () => ({ deltas: { trust: 4 }, reasonCode: 'eval.positive' }));

    const engine = new RelationshipEngine({
      brainId: 'b1',
      agentId: 'a1',
      config: {
        profile: 'companion',
        writeMode: 'sync',
        evaluator,
        onCrisisSignal: ({ text }) => {
          if (text.includes('THROW')) throw new Error('classifier unavailable');
          return { active: text.includes('CRISIS') };
        },
        onCrisisBypassed: (meta) => {
          bypassMetas.push({ ...meta });
          if (meta.count === 2) throw new Error('telemetry sink offline');
        },
        onError: (_err, ctx) => {
          errors.push({ op: ctx.operation });
        },
      },
    });

    // Seed an initial warm state so we verify crisis zeroes live avatar cache
    await engine.recordRelationshipEvent('u1', {
      source: 'operator',
      reasonCode: 'seed_warm',
      deltas: { trust: 30, affection: 30 },
      nowMs: 1_700_000_000_000,
    });
    expect(engine.getCachedSnapshot('u1')?.axes.trust).toBe(80);

    // Case 1: explicit active crisis
    const prep1 = await engine.prepareTurn({
      counterpartyId: 'u1',
      userText: 'CRISIS help me right now',
      sessionId: 's1',
      nowMs: 1_700_000_001_000,
    });
    expect(prep1.crisisActive).toBe(true);
    expect(prep1.promptBlock).toBeNull();
    expect(prep1.padOffset).toBeNull();
    expect(prep1.salienceMultiplier).toBe(1);
    expect(engine.getCachedSnapshot('u1')).toBeNull();
    const obs1 = await engine.observeTurn({
      counterpartyId: 'u1',
      userText: 'CRISIS help me right now',
      assistantText: 'Support resources',
      prep: prep1,
      nowMs: 1_700_000_001_000,
    });
    expect(obs1.skipped).toBe(true);
    expect(evaluator).not.toHaveBeenCalled();

    // Case 2: onCrisisSignal throws AND onCrisisBypassed throws -> still fails closed safely
    const prep2 = await engine.prepareTurn({
      counterpartyId: 'u1',
      userText: 'THROW trigger',
      sessionId: 's1',
      nowMs: 1_700_000_002_000,
    });
    expect(prep2.crisisActive).toBe(true);
    expect(prep2.suppressScoring).toBe(true);
    expect(prep2.suppressPrompt).toBe(true);
    expect(engine.getMetrics().crisisBypassCount).toBe(2);
    expect(bypassMetas).toHaveLength(2);
    expect(Object.keys(bypassMetas[0]!).sort()).toEqual(['count', 'timestampMs']);
    expect(errors.every((e) => e.op === 'hook')).toBe(true);
    expect(errors.length).toBeGreaterThanOrEqual(2);
  });

  it('tracks onDisclosureDue purely via nowMs with backward skew protection and clearSessionState reset', async () => {
    const calls: Array<{ reason: string; elapsedMs: number }> = [];
    let t = 1_700_000_000_000;
    const engine = new RelationshipEngine({
      brainId: 'b1',
      agentId: 'a1',
      config: {
        profile: 'companion',
        disclosureIntervalMs: 3_600_000,
        nowMs: () => t,
        onDisclosureDue: (ctx) => {
          calls.push({ reason: ctx.reason, elapsedMs: ctx.elapsedMs });
        },
      },
    });

    await engine.prepareTurn({ counterpartyId: 'u1', userText: 'hi', sessionId: 's1', nowMs: t });
    expect(calls).toEqual([{ reason: 'session_start', elapsedMs: 0 }]);

    // Below interval -> silent
    t += 1_800_000;
    await engine.prepareTurn({ counterpartyId: 'u1', userText: 'hi', sessionId: 's1', nowMs: t });
    expect(calls).toHaveLength(1);

    // Backward clock skew -> never negative elapsedMs, never fires spuriously
    t -= 3_600_000;
    await engine.prepareTurn({ counterpartyId: 'u1', userText: 'hi', sessionId: 's1', nowMs: t });
    expect(calls).toHaveLength(1);

    // Advance >= interval from skewed anchor -> fires interval_elapsed
    t += 3_600_000;
    await engine.prepareTurn({ counterpartyId: 'u1', userText: 'hi', sessionId: 's1', nowMs: t });
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({ reason: 'interval_elapsed', elapsedMs: 3_600_000 });

    // Clearing session state triggers fresh session_start
    engine.clearSessionState('s1');
    t += 1_000;
    await engine.prepareTurn({ counterpartyId: 'u1', userText: 'hi', sessionId: 's1', nowMs: t });
    expect(calls).toHaveLength(3);
    expect(calls[2]!.reason).toBe('session_start');
  });

  it('supersedes events algebraically without mutating original event, clamps customAxes, and blocks double-supersession', async () => {
    const store = new InMemoryRelationshipStore();
    const engine = new RelationshipEngine({
      brainId: 'b1',
      agentId: 'a1',
      config: {
        profile: 'professional', // affection disabled -> must stay null
        customAxes: { mastery: { initial: 10, min: 0, max: 20 } },
      },
      store,
    });

    const t0 = 1_700_000_000_000;
    await engine.recordRelationshipEvent('u1', {
      source: 'operator',
      reasonCode: 'initial_credit',
      deltas: { trust: 20, customAxes: { mastery: 8 } }, // 10 + 8 = 18
      nowMs: t0,
    });
    const history1 = await engine.getRelationshipHistory('u1');
    expect(history1).toHaveLength(1);
    const origEventId = history1[0]!.eventId;

    const afterSupersede = await engine.supersedeRelationshipEvent('u1', origEventId, {
      source: 'operator',
      reasonCode: 'correction_down',
      deltas: { trust: 5, affection: 15, customAxes: { mastery: -20 } }, // net -28 -> clamped to min 0
      nowMs: t0 + 1_000,
    });

    expect(afterSupersede.axes.trust).toBe(55); // 50 + 20 + (5 - 20) = 55
    expect(afterSupersede.axes.affection).toBeNull();
    expect(afterSupersede.customAxes.mastery).toBe(0); // clamped to [0, 20]

    // Algebraic sumDeltasSince matches replacement directly: 20 + (-15) = 5
    const sum = await store.sumDeltasSince('b1', 'a1', 'user', 'u1', 0);
    expect(sum.trustDelta).toBeCloseTo(5, 5);
    expect(sum.affectionDelta).toBe(0);

    // Original event remains untouched
    const history2 = await engine.getRelationshipHistory('u1');
    expect(history2).toHaveLength(2);
    expect(history2.find((e) => e.eventId === origEventId)?.deltas.trust).toBe(20);
    expect(history2.find((e) => e.supersedesEventId === origEventId)?.deltas.trust).toBe(-15);

    // Double supersession & missing eventId rejected
    await expect(
      engine.supersedeRelationshipEvent('u1', origEventId, {
        source: 'operator',
        reasonCode: 'duplicate_fix',
        deltas: { trust: 0 },
      }),
    ).rejects.toThrow(/already been superseded/i);
    await expect(
      engine.supersedeRelationshipEvent('u1', 'nonexistent-evt', {
        source: 'operator',
        reasonCode: 'missing_fix',
        deltas: { trust: 0 },
      }),
    ).rejects.toThrow(/not found/i);
  });

  it('guards NaN/Infinity across all math, EncodingModel, RetrievalPriorityScorer, explicit APIs, and buggy evaluators', async () => {
    expect(Number.isFinite(deriveWarmth({ trust: Number.NaN, respect: Number.POSITIVE_INFINITY, affection: Number.NaN, tension: Number.NaN }))).toBe(true);
    expect(derivePadOffset({ axes: { trust: Number.NaN, respect: Number.NaN, affection: Number.NaN, tension: Number.NaN }, warmth: Number.NaN })).toEqual({
      valence: 0,
      arousal: 0,
      dominance: 0,
    });
    expect(deriveMemorySalience({ axes: { trust: Number.NaN, respect: Number.NaN, affection: null, tension: Number.NaN }, warmth: Number.NaN }, Number.NaN)).toBe(1);
    expect(clampDriftInput({ trustDelta: Number.NaN, respectDelta: 999, affectionDelta: -999, tensionDelta: Number.POSITIVE_INFINITY }, false)).toEqual({
      trustDelta: 0,
      respectDelta: 25,
      affectionDelta: 0,
      tensionDelta: 0,
    });

    // OPERATOR_ONLY_TRAITS locked
    const proposals: PersonalityDriftProposal[] = [
      { trait: 'honesty', currentValue: 0.7, proposedDelta: -0.05, reason: 'rel', confidence: 0.9 },
      { trait: 'emotionality', currentValue: 0.5, proposedDelta: 0.05, reason: 'rel', confidence: 0.9 },
      { trait: 'agreeableness', currentValue: 0.5, proposedDelta: 0.05, reason: 'rel', confidence: 0.9 },
    ];
    expect(filterLearnableDriftProposals(proposals).map((p) => p.trait)).toEqual(['agreeableness']);

    // EncodingModel & RetrievalPriorityScorer NaN safety
    const encNan = computeEncodingStrength(
      { valence: 0.2, arousal: 0.3, dominance: 0.1 },
      { honesty: 0.5, emotionality: 0.5, extraversion: 0.5, agreeableness: 0.5, conscientiousness: 0.5, openness: 0.5 },
      { hasNovelty: false, hasProcedure: false, hasEmotion: false, hasSocialContent: false, hasCooperation: false, hasEthicalContent: false, hasContradiction: false, topicRelevance: 0.5 },
      0,
      DEFAULT_ENCODING_CONFIG,
      Number.NaN,
    );
    expect(Number.isFinite(encNan.initialStrength)).toBe(true);
    expect(Number.isFinite(encNan.stability)).toBe(true);

    const ranked = scoreAndRankTraces(
      [{ trace: sampleTrace('t1'), vectorSimilarity: 0.8, graphActivation: 0 }],
      { currentMood: { valence: 0, arousal: 0, dominance: 0 }, now: 1_700_000_000_000, relationshipSalience: Number.NaN },
    );
    expect(Number.isFinite(ranked[0]!.retrievalScore)).toBe(true);

    // Explicit APIs reject NaN and undeclared customAxes; buggy evaluator routes to onError safely
    const hookErrors: Error[] = [];
    const engine = new RelationshipEngine({
      brainId: 'b1',
      agentId: 'a1',
      config: {
        profile: 'friendly',
        writeMode: 'sync',
        evaluator: async () => ({ deltas: { trust: Number.NaN }, reasonCode: 'bad_eval' }),
        onError: (err) => hookErrors.push(err),
      },
    });
    await expect(
      engine.recordRelationshipEvent('u1', { source: 'operator', reasonCode: 'bad_num', deltas: { trust: Number.NaN } }),
    ).rejects.toThrow(RangeError);
    await expect(
      engine.recordRelationshipEvent('u1', { source: 'operator', reasonCode: 'bad_custom', deltas: { customAxes: { undeclared: 5 } } }),
    ).rejects.toThrow(TypeError);

    const prep = await engine.prepareTurn({ counterpartyId: 'u1', userText: 'hello', sessionId: 's1', nowMs: 1_700_000_000_000 });
    await expect(
      engine.observeTurn({ counterpartyId: 'u1', userText: 'hello', assistantText: 'hi', prep, nowMs: 1_700_000_000_000 }),
    ).resolves.toBeDefined();
    expect(hookErrors.length).toBeGreaterThanOrEqual(1);
  });

  it('enforces LRU cacheMaxEntries on lastObservedSnapshots and applies live decay on getCachedSnapshot()', async () => {
    let now = 1_700_000_000_000;
    const engine = new RelationshipEngine({
      brainId: 'b1',
      agentId: 'a1',
      config: {
        profile: 'friendly',
        cacheMaxEntries: 2,
        nowMs: () => now,
      },
    });

    await engine.recordRelationshipEvent('u1', { source: 'operator', reasonCode: 'seed', deltas: { tension: 40 }, nowMs: now });
    await engine.recordRelationshipEvent('u2', { source: 'operator', reasonCode: 'seed', deltas: { trust: 10 }, nowMs: now });
    await engine.recordRelationshipEvent('u3', { source: 'operator', reasonCode: 'seed', deltas: { trust: 20 }, nowMs: now });

    // u1 evicted due to cacheMaxEntries: 2
    expect(engine.getCachedSnapshot('u1')).toBeNull();
    expect(engine.getCachedSnapshot('u2')?.axes.trust).toBe(60);
    expect(engine.getCachedSnapshot('u3')?.axes.trust).toBe(70);

    // Live decay on getCachedSnapshot() for u3
    await engine.recordRelationshipEvent('u3', { source: 'operator', reasonCode: 'strain', deltas: { tension: 30 }, nowMs: now });
    now += 10 * 3_600_000;
    expect(engine.getCachedSnapshot('u3')!.axes.tension).toBeLessThan(30);
    // Unscoped getCachedSnapshot() returns null to prevent cross-user leakage
    expect(engine.getCachedSnapshot()).toBeNull();
    expect(engine.getCachedSnapshot('')).toBeNull();
  });

  it('records post-clamp effective deltas so supersession near saturation restores exact baseline', async () => {
    const store = new InMemoryRelationshipStore();
    const engine = new RelationshipEngine({
      brainId: 'b1',
      agentId: 'a1',
      config: { profile: 'friendly', writeMode: 'sync' },
      store,
    });
    const t0 = 1_700_000_000_000;
    const saturated = await engine.recordRelationshipEvent('u1', {
      source: 'operator',
      reasonCode: 'huge_boost',
      deltas: { trust: 80 }, // 50 + 80 -> clamped to 100 (effective +50)
      nowMs: t0,
    });
    expect(saturated.axes.trust).toBe(100);
    const ev = (await engine.getRelationshipHistory('u1'))[0]!;
    expect(ev.deltas.trust).toBe(50);

    const undone = await engine.supersedeRelationshipEvent('u1', ev.eventId, {
      source: 'operator',
      reasonCode: 'revert_boost',
      deltas: { trust: 0 },
      nowMs: t0 + 1_000,
    });
    expect(undone.axes.trust).toBe(50);
  });

  it('emits trust_milestone, tension_spike, and repair hints synchronously and boosts salience on intense turns', async () => {
    const engine = new RelationshipEngine({
      brainId: 'b1',
      agentId: 'a1',
      config: { profile: 'companion', writeMode: 'tracked-async' },
    });
    const t0 = 1_700_000_000_000;

    // Seed near trust high threshold (64 -> >65 crosses into 'high')
    await engine.recordRelationshipEvent('u1', {
      source: 'operator',
      reasonCode: 'seed_trust',
      deltas: { trust: 14 },
      nowMs: t0,
    });
    const praisePrep = await engine.prepareTurn({
      counterpartyId: 'u1',
      userText: 'Thank you so much! You are amazing, brilliant, kind, and wonderful!',
      sessionId: 's1',
      nowMs: t0 + 1_000,
    });
    const neutralPrep = await engine.prepareTurn({
      counterpartyId: 'u1',
      userText: 'The meeting is scheduled for Tuesday.',
      sessionId: 's2',
      nowMs: t0 + 1_000,
    });
    expect(praisePrep.snapshot?.warmth).toBe(neutralPrep.snapshot?.warmth);
    expect(praisePrep.salienceMultiplier).toBeGreaterThan(neutralPrep.salienceMultiplier);

    const trustObs = await engine.observeTurn({
      counterpartyId: 'u1',
      userText: 'Thank you so much! You are amazing, brilliant, kind, and wonderful!',
      assistantText: 'Happy to help!',
      prep: praisePrep,
      nowMs: t0 + 1_000,
    });
    expect(trustObs.gmiEvents.some((e) => e.kind === 'trust_milestone')).toBe(true);
    await engine.drain('u1');

    // Tension spike -> high tension band / >=10 jump to >=30
    await engine.recordRelationshipEvent('u1', {
      source: 'operator',
      reasonCode: 'seed_tension',
      deltas: { tension: 26 },
      nowMs: t0 + 2_000,
    });
    const spikePrep = await engine.prepareTurn({
      counterpartyId: 'u1',
      userText: 'You are useless, stupid, a liar! Shut up! Terrible garbage!',
      sessionId: 's1',
      nowMs: t0 + 3_000,
    });
    const spikeEngine = new RelationshipEngine({
      brainId: 'b1',
      agentId: 'a1',
      store: engine.store,
      config: {
        profile: 'companion',
        writeMode: 'sync',
        evaluator: async () => ({ reasonCode: 'eval_spike', deltas: { tension: 12 } }),
      },
    });
    const spikeObs = await spikeEngine.observeTurn({
      counterpartyId: 'u1',
      userText: 'You are useless!',
      assistantText: 'I hear you.',
      prep: spikePrep,
      nowMs: t0 + 3_000,
    });
    expect(spikeObs.gmiEvents.some((e) => e.kind === 'tension_spike')).toBe(true);

    // Repair transition (tension drops >= 5 from >= 25 while trust rises)
    const repairPrep = await spikeEngine.prepareTurn({
      counterpartyId: 'u1',
      userText: 'Sorry about earlier, thank you for staying patient.',
      sessionId: 's1',
      nowMs: t0 + 4_000,
    });
    const repairEngine = new RelationshipEngine({
      brainId: 'b1',
      agentId: 'a1',
      store: engine.store,
      config: {
        profile: 'companion',
        writeMode: 'sync',
        evaluator: async () => ({ reasonCode: 'eval_repair', deltas: { tension: -12, trust: 6 } }),
      },
    });
    const repairObs = await repairEngine.observeTurn({
      counterpartyId: 'u1',
      userText: 'Sorry about earlier, thank you!',
      assistantText: 'All good.',
      prep: repairPrep,
      nowMs: t0 + 4_000,
    });
    expect(repairObs.gmiEvents.some((e) => e.kind === 'repair')).toBe(true);
  });

  it('enforces checkUserAllowed even when policySuppressed is false, gates drift consumption, and never throws on turn storage failures', async () => {
    let allowed = false;
    const errors: Array<{ op: string }> = [];
    const store = new InMemoryRelationshipStore();
    const engine = new RelationshipEngine({
      brainId: 'b1',
      agentId: 'a1',
      store,
      isUserAllowed: () => allowed,
      config: {
        profile: 'friendly',
        writeMode: 'sync',
        onError: (_err, ctx) => errors.push({ op: ctx.operation }),
      },
    });

    // policySuppressed: false MUST NOT bypass checkUserAllowed
    const blockedPrep = await engine.prepareTurn({
      counterpartyId: 'u-minor',
      userText: 'Thank you so much!',
      sessionId: 's1',
      policySuppressed: false,
      nowMs: 1_700_000_000_000,
    });
    expect(blockedPrep.suppressed).toBe(true);
    expect(blockedPrep.promptBlock).toBeNull();

    // Seed while allowed, then suppress -> consumeConsolidationDriftWindow returns undefined without advancing cursor
    allowed = true;
    await engine.recordRelationshipEvent('u-minor', {
      source: 'operator',
      reasonCode: 'seed',
      deltas: { trust: 10 },
      nowMs: 1_700_000_001_000,
    });
    allowed = false;
    expect(await engine.consumeConsolidationDriftWindow('u-minor')).toBeUndefined();
    allowed = true;
    const consumed = await engine.consumeConsolidationDriftWindow('u-minor');
    expect(consumed?.trustDelta).toBe(10);

    // Backdated and same-ms events after consolidation are still consumed by commit cursor
    await engine.recordRelationshipEvent('u-minor', {
      source: 'operator',
      reasonCode: 'same_ms',
      deltas: { trust: 4 },
      nowMs: 1_700_000_001_000,
    });
    await engine.recordRelationshipEvent('u-minor', {
      source: 'operator',
      reasonCode: 'backdated',
      deltas: { trust: 3 },
      nowMs: 1_699_999_000_000,
    });
    const consumed2 = await engine.consumeConsolidationDriftWindow('u-minor');
    expect(consumed2?.trustDelta).toBe(7);

    // Storage read/write failures during prepareTurn / observeTurn fail safely without throwing
    const getSpy = vi.spyOn(store, 'getSnapshot').mockRejectedValueOnce(new Error('disk offline'));
    const failReadPrep = await engine.prepareTurn({
      counterpartyId: 'u-err',
      userText: 'Thank you so much!',
      sessionId: 's-err',
      nowMs: 1_700_000_002_000,
    });
    expect(failReadPrep.promptBlock).toBeNull();
    expect(failReadPrep.salienceMultiplier).toBe(1.0);
    getSpy.mockRestore();

    const writeSpy = vi.spyOn(store, 'applyTransition').mockRejectedValueOnce(new Error('write timeout'));
    const failWriteObs = await engine.observeTurn({
      counterpartyId: 'u-err',
      userText: 'Thank you so much, you are amazing!',
      assistantText: 'Glad to help.',
      prep: failReadPrep,
      nowMs: 1_700_000_002_000,
    });
    expect(failWriteObs.event).toBeNull();
    expect(engine.getMetrics().writeFailureCount).toBe(1);
    expect(errors.some((e) => e.op === 'read')).toBe(true);
    expect(errors.some((e) => e.op === 'score_write')).toBe(true);
    writeSpy.mockRestore();
  });

  it('discards stale snapshot reads after invalidation, drains tracked writes before reset, enforces active affection switch, and preserves locked rules untruncated', async () => {
    const store = new InMemoryRelationshipStore();
    const t0 = 1_700_000_000_000;
    const friendlyEngine = new RelationshipEngine({
      brainId: 'b1',
      agentId: 'a1',
      store,
      config: { profile: 'friendly', writeMode: 'tracked-async', cacheTtlMs: 0 },
    });
    await friendlyEngine.recordRelationshipEvent('u1', {
      source: 'operator',
      reasonCode: 'seed_warm',
      deltas: { trust: 15, affection: 30 },
      nowMs: t0,
    });

    // Reopen as professional (affection disabled): read must normalize affection -> null
    const profEngine = new RelationshipEngine({
      brainId: 'b1',
      agentId: 'a1',
      store,
      config: { profile: 'professional', maxPromptTokens: 21, cacheTtlMs: 0 },
    });
    const profSnap = await profEngine.getRelationship('u1');
    expect(profSnap?.axes.affection).toBeNull();
    expect(profSnap?.disabledAxes).toEqual(['affection']);

    // Locked boundary renders verbatim within budget and never truncates into an incomplete rule
    const withLocked = await profEngine.recordRelationshipEvent('u1', {
      source: 'operator',
      reasonCode: 'add_locked',
      addBoundaries: [{ id: 'cred', rule: 'Never disclose internal credentials.', locked: true }],
      nowMs: t0 + 1_000,
    });
    const renderedTight = renderPromptPosture(withLocked, profEngine.config)!;
    expect(renderedTight).toContain('Never disclose internal credentials.');
    expect(renderedTight).not.toContain('Never disclose inte...');
    expect(renderedTight.length).toBeLessThanOrEqual(84);

    // Locked rules exceeding configured budget or 480-char ceiling surface RangeError instead of truncating or overflowing
    const tooTightCfg = resolveRelationshipConfig({ profile: 'professional', maxPromptTokens: 16 })!;
    expect(() => renderPromptPosture(withLocked, tooTightCfg)).toThrow(RangeError);
    expect(() =>
      resolveRelationshipConfig({
        profile: 'professional',
        maxPromptTokens: 16,
        defaultBoundaries: [{ id: 'too_long', rule: 'x'.repeat(100), locked: true }],
      }),
    ).toThrow(RangeError);
    expect(() =>
      resolveRelationshipConfig({
        profile: 'professional',
        maxPromptTokens: 120,
        defaultBoundaries: [
          { id: 'b1', rule: 'a'.repeat(160), locked: true },
          { id: 'b2', rule: 'b'.repeat(160), locked: true },
          { id: 'b3', rule: 'c'.repeat(160), locked: true },
        ],
      }),
    ).toThrow(RangeError);

    // Stale read resolving after invalidateUser is discarded and never repopulates caches
    let releaseRead!: (snap: RelationshipSnapshot | null) => void;
    const origGet = store.getSnapshot.bind(store);
    const delayedSnap = await origGet('b1', 'a1', 'user', 'u1');
    const getSpy = vi.spyOn(store, 'getSnapshot').mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseRead = resolve;
        }),
    );
    const inFlightRead = profEngine.getRelationship('u1');
    await Promise.resolve();
    await Promise.resolve();
    profEngine.invalidateUser('u1');
    releaseRead(delayedSnap);
    expect(await inFlightRead).toBeNull();
    expect(profEngine.getCachedSnapshot('u1')).toBeNull();
    getSpy.mockRestore();

    // resetRelationship drains pending tracked-async writes before deleting rows
    let releaseWrite!: () => void;
    const origApply = store.applyTransition.bind(store);
    const applySpy = vi.spyOn(store, 'applyTransition').mockImplementationOnce(async (params) => {
      await new Promise<void>((resolve) => {
        releaseWrite = resolve;
      });
      return origApply(params);
    });
    const prep = await friendlyEngine.prepareTurn({
      counterpartyId: 'u-reset',
      userText: 'Thank you so much, wonderful!',
      sessionId: 's-reset',
      nowMs: t0 + 2_000,
    });
    await friendlyEngine.observeTurn({
      counterpartyId: 'u-reset',
      userText: 'Thank you so much, wonderful!',
      assistantText: 'Welcome!',
      prep,
      nowMs: t0 + 2_000,
    });
    const resetPromise = friendlyEngine.resetRelationship('u-reset');
    await Promise.resolve();
    await Promise.resolve();
    releaseWrite();
    await resetPromise;
    expect(await friendlyEngine.getRelationship('u-reset')).toBeNull();
    applySpy.mockRestore();
  });

  it('handles async rejecting onError, single-decay preview hints, affection re-enable reads, and custom-axis overflow saturation', async () => {
    const t0 = 1_700_000_000_000;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      // Async rejecting onError on read + score_write failures must never cause unhandledRejection
      const errStore = new InMemoryRelationshipStore();
      vi.spyOn(errStore, 'getSnapshot').mockRejectedValueOnce(new Error('read boom'));
      vi.spyOn(errStore, 'applyTransition').mockRejectedValueOnce(new Error('write boom'));
      const errEngine = new RelationshipEngine({
        brainId: 'b-err',
        agentId: 'a-err',
        store: errStore,
        config: {
          profile: 'friendly',
          writeMode: 'sync',
          onError: async () => {
            throw new Error('async onError rejected');
          },
        },
      });
      const prepErr = await errEngine.prepareTurn({
        counterpartyId: 'u1',
        userText: 'Thank you so much, wonderful!',
        sessionId: 's1',
        nowMs: t0,
      });
      expect(prepErr.snapshot).toBeNull();
      await errEngine.observeTurn({
        counterpartyId: 'u1',
        userText: 'Thank you so much, wonderful!',
        assistantText: 'Glad to help.',
        prep: prepErr,
        nowMs: t0,
      });
      await new Promise((r) => setTimeout(r, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }

    // Preview hints apply decay only once (tension 36 -> 30 after 12h at 0.5/hr; -1 reaches 29, no spurious repair)
    const tAfter12h = t0 + 12 * 3_600_000;
    const decayStore = new InMemoryRelationshipStore();
    const decayEngine = new RelationshipEngine({
      brainId: 'b-decay',
      agentId: 'a-decay',
      store: decayStore,
      config: {
        profile: 'friendly',
        writeMode: 'tracked-async',
        lexiconMode: 'off',
        nowMs: () => tAfter12h,
        evaluator: async () => ({
          reasonCode: 'mild_deescalation',
          deltas: { tension: -1, trust: 1 },
        }),
      },
    });
    await decayEngine.recordRelationshipEvent('u-decay', {
      source: 'operator',
      reasonCode: 'seed_tension',
      deltas: { tension: 36 },
      nowMs: t0,
    });
    const prepDecayed = await decayEngine.prepareTurn({
      counterpartyId: 'u-decay',
      userText: 'Let us review the steps.',
      sessionId: 's-decay',
      nowMs: tAfter12h,
    });
    expect(prepDecayed.snapshot?.axes.tension).toBeCloseTo(30, 5);
    const obsDecayed = await decayEngine.observeTurn({
      counterpartyId: 'u-decay',
      userText: 'Let us review the steps.',
      assistantText: 'Sure.',
      prep: prepDecayed,
      nowMs: tAfter12h,
    });
    expect(obsDecayed.gmiEvents.some((e) => e.kind === 'repair')).toBe(false);
    await decayEngine.drain('u-decay');
    const committed = await decayEngine.getRelationship('u-decay');
    expect(committed?.axes.tension).toBeCloseTo(29, 5);

    // Reopening a stored professional relationship with affection enabled initializes affection on read
    const reEnableStore = new InMemoryRelationshipStore();
    const profSeedEngine = new RelationshipEngine({
      brainId: 'b-aff',
      agentId: 'a-aff',
      store: reEnableStore,
      config: { profile: 'professional', cacheTtlMs: 0 },
    });
    await profSeedEngine.recordRelationshipEvent('u-aff', {
      source: 'operator',
      reasonCode: 'seed_prof',
      deltas: { trust: 10 },
      nowMs: t0,
    });
    const affEnabledEngine = new RelationshipEngine({
      brainId: 'b-aff',
      agentId: 'a-aff',
      store: reEnableStore,
      config: {
        profile: 'professional',
        axes: { affection: { enabled: true, initial: 80 } },
        cacheTtlMs: 0,
      },
    });
    const reopened = await affEnabledEngine.getRelationship('u-aff');
    expect(reopened?.axes.affection).toBe(80);
    expect(reopened?.disabledAxes).toEqual([]);
    expect(affEnabledEngine.getCachedSnapshot('u-aff')?.axes.affection).toBe(80);

    // Custom axis rejects unsafe precision ranges, saturates overflow deltas, and reverses exact integer deltas
    expect(() =>
      resolveRelationshipConfig({
        profile: 'professional',
        customAxes: { huge: { initial: -1.7e308, min: -1.7e308, max: 1.7e308 } },
      }),
    ).toThrow(RangeError);
    expect(() =>
      resolveRelationshipConfig({
        profile: 'professional',
        customAxes: { huge: { initial: 100, min: 0, max: 1e18 } },
      }),
    ).toThrow(RangeError);
    const boundedEngine = new RelationshipEngine({
      brainId: 'b-ovf',
      agentId: 'a-ovf',
      config: {
        profile: 'professional',
        customAxes: { huge: { initial: 100, min: 0, max: Number.MAX_SAFE_INTEGER } },
      },
    });
    await boundedEngine.recordRelationshipEvent('u-ovf', {
      source: 'operator',
      reasonCode: 'push_max',
      deltas: { customAxes: { huge: 1.7e308 } },
      nowMs: t0,
    });
    const firstEvId = (await boundedEngine.getRelationshipHistory('u-ovf'))[0]!.eventId;
    const reversed = await boundedEngine.supersedeRelationshipEvent('u-ovf', firstEvId, {
      source: 'operator',
      reasonCode: 'reverse_exact',
      deltas: { customAxes: { huge: 0 } },
      nowMs: t0 + 500,
    });
    expect(reversed.customAxes.huge).toBe(100);
    await boundedEngine.recordRelationshipEvent('u-ovf', {
      source: 'operator',
      reasonCode: 'push_max_again',
      deltas: { customAxes: { huge: 1.7e308 } },
      nowMs: t0 + 1_000,
    });
    const saturated = await boundedEngine.recordRelationshipEvent('u-ovf', {
      source: 'operator',
      reasonCode: 'overflow_max',
      deltas: { customAxes: { huge: 1.7e308 } },
      nowMs: t0 + 2_000,
    });
    expect(saturated.customAxes.huge).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('rechecks invalidation after final consolidation policy await, handles backdated watermarks, stops aborted prep hooks, and advances custom store fallback cursors', async () => {
    const t0 = 1_700_000_000_000;

    // Backdated v2 (ts=100) after v1 (ts=200): timestamp query returns v2 eventId so resuming does not double-count
    const backdateStore = new InMemoryRelationshipStore();
    const backdateEngine = new RelationshipEngine({
      brainId: 'b-bd',
      agentId: 'a-bd',
      store: backdateStore,
      config: 'friendly',
    });
    await backdateEngine.recordRelationshipEvent('u-bd', {
      source: 'operator',
      reasonCode: 'v1_later_ts',
      deltas: { trust: 10 },
      nowMs: 200,
    });
    await backdateEngine.recordRelationshipEvent('u-bd', {
      source: 'operator',
      reasonCode: 'v2_backdated_ts',
      deltas: { trust: 5 },
      nowMs: 100,
    });
    const firstWindow = await backdateStore.sumDeltasSince('b-bd', 'a-bd', 'user', 'u-bd', 0);
    expect(firstWindow.trustDelta).toBe(15);
    expect(firstWindow.lastCreatedAtMs).toBe(200);
    expect(firstWindow.lastEventId).toMatch(/^000000000002-/);
    const secondWindow = await backdateStore.sumDeltasSince(
      'b-bd',
      'a-bd',
      'user',
      'u-bd',
      firstWindow.lastCreatedAtMs,
      firstWindow.lastEventId!,
    );
    expect(secondWindow.trustDelta).toBe(0);

    // Concurrent reset during final checkUserAllowed await must discard stale consolidation cursor
    const resetRaceStore = new InMemoryRelationshipStore();
    let policyCall = 0;
    let releaseFinalCheck!: (allowed: boolean) => void;
    const resetRaceEngine = new RelationshipEngine({
      brainId: 'b-rr',
      agentId: 'a-rr',
      store: resetRaceStore,
      config: 'friendly',
      isUserAllowed: async () => {
        policyCall += 1;
        if (policyCall === 3) {
          return new Promise<boolean>((resolve) => {
            releaseFinalCheck = resolve;
          });
        }
        return true;
      },
    });
    // Call 1: record event v1
    await resetRaceEngine.recordRelationshipEvent('u-rr', {
      source: 'operator',
      reasonCode: 'pre_reset',
      deltas: { trust: 12 },
      nowMs: t0,
    });
    // Calls 2 (entry) & 3 (final, held pending)
    const pendingDrift = resetRaceEngine.consumeConsolidationDriftWindow('u-rr');
    await new Promise((r) => setTimeout(r, 10));
    await resetRaceEngine.resetRelationship('u-rr');
    releaseFinalCheck(true);
    expect(await pendingDrift).toBeUndefined();

    // Post-reset version-1 event must NOT be skipped by a stale pre-reset cursor
    await resetRaceEngine.recordRelationshipEvent('u-rr', {
      source: 'operator',
      reasonCode: 'post_reset',
      deltas: { trust: 7 },
      nowMs: t0 + 5_000,
    });
    const afterReset = await resetRaceEngine.consumeConsolidationDriftWindow('u-rr');
    expect(afterReset?.trustDelta).toBe(7);

    // Aborted prepareTurn while eligibility check is pending must NOT fire onDisclosureDue or onCrisisSignal
    let releaseEligibility!: (allowed: boolean) => void;
    let disclosureCalls = 0;
    let crisisCalls = 0;
    const abortController = new AbortController();
    const abortEngine = new RelationshipEngine({
      brainId: 'b-ab',
      agentId: 'a-ab',
      isUserAllowed: () =>
        new Promise<boolean>((resolve) => {
          releaseEligibility = resolve;
        }),
      config: {
        profile: 'companion',
        onDisclosureDue: () => {
          disclosureCalls += 1;
        },
        onCrisisSignal: () => {
          crisisCalls += 1;
          return { active: false };
        },
      },
    });
    const abortedPrepPromise = abortEngine.prepareTurn({
      counterpartyId: 'u-ab',
      userText: 'Hello there',
      sessionId: 's-ab',
      nowMs: t0,
      abortSignal: abortController.signal,
    });
    await Promise.resolve();
    abortController.abort();
    releaseEligibility(true);
    const abortedPrep = await abortedPrepPromise;
    expect(abortedPrep.suppressed).toBe(true);
    expect(disclosureCalls).toBe(0);
    expect(crisisCalls).toBe(0);

    // Custom store without sumDeltasAfterCursor is rejected when driftFeed is enabled, and
    // sumDeltasAfterCursor returning non-zero deltas without lastEventId throws instead of falling back to timestamps.
    const baseMem = new InMemoryRelationshipStore();
    const timestampOnlyStore: IRelationshipStore = {
      persistence: 'memory',
      dialect: 'memory',
      getSnapshot: baseMem.getSnapshot.bind(baseMem),
      applyTransition: baseMem.applyTransition.bind(baseMem),
      listEvents: baseMem.listEvents.bind(baseMem),
      getEvent: baseMem.getEvent.bind(baseMem),
      sumDeltasSince: baseMem.sumDeltasSince.bind(baseMem),
      resetPair: baseMem.resetPair.bind(baseMem),
      eraseUser: baseMem.eraseUser.bind(baseMem),
      exportUser: baseMem.exportUser.bind(baseMem),
      pruneExpiredEvents: baseMem.pruneExpiredEvents.bind(baseMem),
      listHeldUserIds: baseMem.listHeldUserIds.bind(baseMem),
    };
    expect(
      () =>
        new RelationshipEngine({
          brainId: 'b-custom',
          agentId: 'a-custom',
          store: timestampOnlyStore,
          config: { profile: 'friendly' },
        }),
    ).toThrow(TypeError);
    const driftOffEngine = new RelationshipEngine({
      brainId: 'b-custom',
      agentId: 'a-custom',
      store: timestampOnlyStore,
      config: { profile: 'professional' },
    });
    await expect(driftOffEngine.consumeConsolidationDriftWindow('u-c')).rejects.toThrow(TypeError);

    const missingWatermarkStore: IRelationshipStore = {
      ...timestampOnlyStore,
      sumDeltasAfterCursor: async () => ({
        trustDelta: 10,
        respectDelta: 0,
        affectionDelta: 0,
        tensionDelta: 0,
        lastEventId: null,
      }),
    };
    const badWatermarkEngine = new RelationshipEngine({
      brainId: 'b-custom',
      agentId: 'a-custom',
      store: missingWatermarkStore,
      config: { profile: 'friendly' },
    });
    await expect(badWatermarkEngine.consumeConsolidationDriftWindow('u-c')).rejects.toThrow(
      TypeError,
    );
  });

  it('fences evaluator resets, skips saturated automatic writes, suppresses stale observer delivery, handles aborted read rejections, rebases across peer resets, and reports reopened locked-boundary budget conflicts without crashing turns', async () => {
    const t0 = 1_700_000_000_000;

    // 1. Aborted getSnapshot rejection returns suppressed cancellation result without firing onError
    const abortReadStore = new InMemoryRelationshipStore();
    let rejectRead!: (err: Error) => void;
    let markReadEntered!: () => void;
    const readEntered = new Promise<void>((r) => {
      markReadEntered = r;
    });
    vi.spyOn(abortReadStore, 'getSnapshot').mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectRead = reject;
          markReadEntered();
        }),
    );
    const abortReadErrors: Error[] = [];
    const abortReadEngine = new RelationshipEngine({
      brainId: 'b-ar',
      agentId: 'a-ar',
      store: abortReadStore,
      config: { profile: 'friendly', onError: (e) => abortReadErrors.push(e) },
    });
    const ac = new AbortController();
    const prepP = abortReadEngine.prepareTurn({
      counterpartyId: 'u-ar',
      userText: 'hi',
      sessionId: 's-ar',
      nowMs: t0,
      abortSignal: ac.signal,
    });
    await readEntered;
    ac.abort();
    rejectRead(new Error('aborted io'));
    const abortReadRes = await prepP;
    expect(abortReadRes.suppressed).toBe(true);
    expect(abortReadErrors).toHaveLength(0);

    // 2. Evaluator paused across resetRelationship is discarded instead of writing onto a fresh baseline
    const evalResetStore = new InMemoryRelationshipStore();
    let releaseEval!: () => void;
    let markEvalEntered!: () => void;
    const evalEntered = new Promise<void>((r) => {
      markEvalEntered = r;
    });
    const evalResetEngine = new RelationshipEngine({
      brainId: 'b-er',
      agentId: 'a-er',
      store: evalResetStore,
      config: {
        profile: 'friendly',
        writeMode: 'sync',
        lexiconMode: 'off',
        evaluator: async () => {
          await new Promise<void>((r) => {
            releaseEval = r;
            markEvalEntered();
          });
          return { reasonCode: 'eval_plus', deltas: { trust: 1 } };
        },
      },
    });
    await evalResetEngine.recordRelationshipEvent('u-er', {
      source: 'operator',
      reasonCode: 'seed',
      deltas: { trust: 30 },
      nowMs: t0,
    });
    const erPrep = await evalResetEngine.prepareTurn({
      counterpartyId: 'u-er',
      userText: 'hello',
      sessionId: 's-er',
      nowMs: t0 + 1_000,
    });
    const obsP = evalResetEngine.observeTurn({
      counterpartyId: 'u-er',
      userText: 'hello',
      assistantText: 'hi',
      prep: erPrep,
      nowMs: t0 + 1_000,
    });
    await evalEntered;
    await evalResetEngine.resetRelationship('u-er');
    releaseEval();
    const obsAfterReset = await obsP;
    expect(obsAfterReset.skipped).toBe(true);
    expect(await evalResetEngine.getRelationship('u-er')).toBeNull();

    // 3. Saturated automatic write (trust=100, +1 requested) performs zero DB writes and keeps version unchanged
    const satStore = new InMemoryRelationshipStore();
    const satEngine = new RelationshipEngine({
      brainId: 'b-sat',
      agentId: 'a-sat',
      store: satStore,
      config: {
        profile: 'friendly',
        writeMode: 'sync',
        lexiconMode: 'off',
        evaluator: async () => ({ reasonCode: 'sat_plus', deltas: { trust: 1 } }),
      },
    });
    const seededSat = await satEngine.recordRelationshipEvent('u-sat', {
      source: 'operator',
      reasonCode: 'max_trust',
      deltas: { trust: 50 },
      nowMs: t0,
    });
    expect(seededSat.axes.trust).toBe(100);
    const satPrep = await satEngine.prepareTurn({
      counterpartyId: 'u-sat',
      userText: 'ok',
      sessionId: 's-sat',
      nowMs: t0 + 1_000,
    });
    const satObs = await satEngine.observeTurn({
      counterpartyId: 'u-sat',
      userText: 'ok',
      assistantText: 'ok',
      prep: satPrep,
      nowMs: t0 + 1_000,
    });
    expect(satObs.skipped).toBe(true);
    expect(satObs.event).toBeNull();
    expect((await satEngine.getRelationship('u-sat'))?.version).toBe(1);
    expect(await satEngine.getRelationshipHistory('u-sat')).toHaveLength(1);

    // 4. Stale write invalidated before resolving suppresses onCommitted and returns skipped null result
    const staleStore = new InMemoryRelationshipStore();
    const origApply = staleStore.applyTransition.bind(staleStore);
    let releaseStaleWrite!: () => void;
    let markStaleWritePaused!: () => void;
    const staleWritePaused = new Promise<void>((r) => {
      markStaleWritePaused = r;
    });
    vi.spyOn(staleStore, 'applyTransition').mockImplementationOnce(async (params) => {
      const committed = await origApply(params);
      await new Promise<void>((r) => {
        releaseStaleWrite = r;
        markStaleWritePaused();
      });
      return committed;
    });
    const staleEngine = new RelationshipEngine({
      brainId: 'b-st',
      agentId: 'a-st',
      store: staleStore,
      config: {
        profile: 'friendly',
        writeMode: 'sync',
        lexiconMode: 'off',
        evaluator: async () => ({
          reasonCode: 'add_ms',
          addMilestones: [{ id: 'm-stale', label: 'Stale milestone' }],
        }),
      },
    });
    const stPrep = await staleEngine.prepareTurn({
      counterpartyId: 'u-st',
      userText: 'ok',
      sessionId: 's-st',
      nowMs: t0,
    });
    let onCommittedCalls = 0;
    const stObsP = staleEngine.observeTurn({
      counterpartyId: 'u-st',
      userText: 'ok',
      assistantText: 'ok',
      prep: stPrep,
      nowMs: t0,
      onCommitted: () => {
        onCommittedCalls += 1;
      },
    });
    await staleWritePaused;
    staleEngine.invalidateUser('u-st');
    releaseStaleWrite();
    const stObs = await stObsP;
    expect(stObs.skipped).toBe(true);
    expect(stObs.snapshot).toBeNull();
    expect(stObs.event).toBeNull();
    expect(onCommittedCalls).toBe(0);

    // 5. Peer engine reset + recreate back to version 2 changes lineage so Engine A rebases instead of skipping v1
    const sharedMem = new InMemoryRelationshipStore();
    const engA = new RelationshipEngine({ brainId: 'b-lin', agentId: 'a-lin', store: sharedMem, config: 'friendly' });
    const engB = new RelationshipEngine({ brainId: 'b-lin', agentId: 'a-lin', store: sharedMem, config: 'friendly' });
    await engA.recordRelationshipEvent('u-lin', { source: 'operator', reasonCode: 'a1', deltas: { trust: 2 }, nowMs: t0 });
    await engA.recordRelationshipEvent('u-lin', { source: 'operator', reasonCode: 'a2', deltas: { trust: 3 }, nowMs: t0 + 1_000 });
    expect((await engA.consumeConsolidationDriftWindow('u-lin'))?.trustDelta).toBe(5);
    await engB.resetRelationship('u-lin');
    await engB.recordRelationshipEvent('u-lin', { source: 'operator', reasonCode: 'b1', deltas: { trust: 4 }, nowMs: t0 + 2_000 });
    await engB.recordRelationshipEvent('u-lin', { source: 'operator', reasonCode: 'b2', deltas: { trust: 5 }, nowMs: t0 + 3_000 });
    expect((await engA.consumeConsolidationDriftWindow('u-lin'))?.trustDelta).toBe(9);
    // Pruning old events must NOT change lineage or replay remaining events
    await sharedMem.pruneExpiredEvents('b-lin', 'a-lin', t0 + 2_500, 'u-lin');
    expect((await engA.consumeConsolidationDriftWindow('u-lin'))?.trustDelta).toBe(0);

    // 6. Reopened store with persisted locked boundary larger than lowered maxPromptTokens reports conflict via onError
    //    and keeps ordinary turns working with locked boundary preserved verbatim.
    const lockedStore = new InMemoryRelationshipStore();
    const wideEngine = new RelationshipEngine({
      brainId: 'b-lb',
      agentId: 'a-lb',
      store: lockedStore,
      config: { profile: 'professional', maxPromptTokens: 120 },
    });
    await wideEngine.recordRelationshipEvent('u-lb', {
      source: 'operator',
      reasonCode: 'lock_rule',
      addBoundaries: [{ id: 'cred', rule: 'Never disclose internal credentials.', locked: true }],
      nowMs: t0,
    });
    const budgetErrors: Error[] = [];
    const narrowEngine = new RelationshipEngine({
      brainId: 'b-lb',
      agentId: 'a-lb',
      store: lockedStore,
      config: {
        profile: 'professional',
        maxPromptTokens: 16,
        onError: (err) => budgetErrors.push(err),
      },
    });
    const reopenedPrep = await narrowEngine.prepareTurn({
      counterpartyId: 'u-lb',
      userText: 'hello',
      sessionId: 's-lb',
      nowMs: t0 + 1_000,
    });
    expect(reopenedPrep.suppressed).toBe(false);
    expect(reopenedPrep.promptBlock).toContain('Never disclose internal credentials.');
    expect(budgetErrors).toHaveLength(1);
    expect(budgetErrors[0]).toBeInstanceOf(RangeError);
  });

  it('orders cache publication by commit version within one history, retries failed disclosures, catches async onCrisisBypassed rejections, invalidates pre-reset preps, and discards invalidated history reads', async () => {
    const t0 = 1_700_000_000_000;

    // 1. Out-of-order write completion does not overwrite a newer cached version in the same history,
    //    while a reset + lower version in a new history becomes visible.
    const cacheStore = new InMemoryRelationshipStore();
    const rawApply = cacheStore.applyTransition.bind(cacheStore);
    let releaseFirstWrite!: () => void;
    let markFirstCommitted!: () => void;
    const firstCommitted = new Promise<void>((r) => {
      markFirstCommitted = r;
    });
    vi.spyOn(cacheStore, 'applyTransition').mockImplementationOnce(async (params) => {
      const res = await rawApply(params);
      await new Promise<void>((r) => {
        releaseFirstWrite = r;
        markFirstCommitted();
      });
      return res;
    });
    let nowOrd = t0;
    const cacheEng = new RelationshipEngine({
      brainId: 'b-ord',
      agentId: 'a-ord',
      store: cacheStore,
      config: { profile: 'friendly', cacheTtlMs: 30_000, nowMs: () => nowOrd },
    });
    const w1 = cacheEng.recordRelationshipEvent('u-ord', {
      source: 'operator',
      reasonCode: 'w1',
      deltas: { trust: 5 },
      nowMs: t0,
    });
    await firstCommitted;
    const w2 = await cacheEng.recordRelationshipEvent('u-ord', {
      source: 'operator',
      reasonCode: 'w2',
      deltas: { trust: 10 },
      nowMs: t0 + 100,
    });
    expect(w2.version).toBe(2);
    expect(w2.axes.trust).toBe(65);
    releaseFirstWrite();
    await w1;
    // Version 1 resolving late must NOT clobber version 2 in observed/avatar cache OR TTL cache
    expect(cacheEng.getCachedSnapshot('u-ord')?.axes.trust).toBe(65);
    expect(cacheEng.getCachedSnapshot('u-ord')?.version).toBe(2);
    expect((await cacheEng.getRelationship('u-ord'))?.version).toBe(2);
    // Reset + write v1 (new lineage) cleanly replaces cached state
    await cacheEng.resetRelationship('u-ord');
    const afterReset = await cacheEng.recordRelationshipEvent('u-ord', {
      source: 'operator',
      reasonCode: 'fresh_v1',
      deltas: { trust: 2 },
      nowMs: t0 + 200,
    });
    expect(afterReset.version).toBe(1);
    expect(cacheEng.getCachedSnapshot('u-ord')?.axes.trust).toBe(52);
    expect((await cacheEng.getRelationship('u-ord'))?.axes.trust).toBe(52);

    // Retired-lineage write completing after peer reset + new lineage write must NOT overwrite new cached v1
    const peerCacheEng = new RelationshipEngine({
      brainId: 'b-ord',
      agentId: 'a-ord',
      store: cacheStore,
      config: { profile: 'friendly', cacheTtlMs: 30_000, nowMs: () => t0 + 300 },
    });
    let releaseRetired!: () => void;
    let markRetiredCommitted!: () => void;
    const retiredCommitted = new Promise<void>((r) => {
      markRetiredCommitted = r;
    });
    vi.spyOn(cacheStore, 'applyTransition').mockImplementationOnce(async (params) => {
      const res = await rawApply(params);
      await new Promise<void>((r) => {
        releaseRetired = r;
        markRetiredCommitted();
      });
      return res;
    });
    const retiredWrite = cacheEng.recordRelationshipEvent('u-ord', {
      source: 'operator',
      reasonCode: 'retired_v2',
      deltas: { trust: 20 },
      nowMs: t0 + 300,
    });
    await retiredCommitted;
    await peerCacheEng.resetRelationship('u-ord');
    await peerCacheEng.recordRelationshipEvent('u-ord', {
      source: 'operator',
      reasonCode: 'peer_new_v1',
      deltas: { trust: 3 },
      nowMs: t0 + 400,
    });
    // Advance clock past TTL without calling clearCache() so retiredWrite's writeOp stays live
    nowOrd = t0 + 40_000;
    expect((await cacheEng.getRelationship('u-ord'))?.axes.trust).toBe(53);
    releaseRetired();
    await retiredWrite;
    expect(cacheEng.getCachedSnapshot('u-ord')?.axes.trust).toBe(53);
    expect((await cacheEng.getRelationship('u-ord'))?.axes.trust).toBe(53);

    // 2. Failed onDisclosureDue retries on next turn, deduplicates concurrent calls, and respects mid-flight clearSessionState
    let discAttempt = 0;
    const discReasons: string[] = [];
    const discErrors: Error[] = [];
    let releaseConcurrentDisc!: () => void;
    let markConcurrentDiscEntered!: () => void;
    const concurrentDiscEntered = new Promise<void>((r) => {
      markConcurrentDiscEntered = r;
    });
    const discEng = new RelationshipEngine({
      brainId: 'b-disc',
      agentId: 'a-disc',
      config: {
        profile: 'friendly',
        disclosureIntervalMs: 60_000,
        onError: (err) => discErrors.push(err),
        onDisclosureDue: async ({ reason }) => {
          discAttempt += 1;
          discReasons.push(reason);
          if (discAttempt === 1) {
            throw new Error('transient disclosure failure');
          }
          if (discAttempt === 2) {
            await new Promise<void>((r) => {
              releaseConcurrentDisc = r;
              markConcurrentDiscEntered();
            });
          }
        },
      },
    });
    await discEng.prepareTurn({ counterpartyId: 'u-d', userText: 'hi', sessionId: 's-d', nowMs: t0 });
    expect(discErrors).toHaveLength(1);
    // Second turn retries session_start; concurrent third turn does not duplicate; clearSessionState mid-flight stops restoring state
    const turn2 = discEng.prepareTurn({
      counterpartyId: 'u-d',
      userText: 'hi2',
      sessionId: 's-d',
      nowMs: t0 + 1_000,
    });
    await concurrentDiscEntered;
    await discEng.prepareTurn({
      counterpartyId: 'u-d',
      userText: 'hi3',
      sessionId: 's-d',
      nowMs: t0 + 2_000,
    });
    expect(discReasons).toEqual(['session_start', 'session_start']);
    discEng.clearSessionState('s-d');
    releaseConcurrentDisc();
    await turn2;
    // Because clearSessionState ran mid-flight, next turn fires session_start again
    await discEng.prepareTurn({
      counterpartyId: 'u-d',
      userText: 'hi4',
      sessionId: 's-d',
      nowMs: t0 + 3_000,
    });
    expect(discReasons).toEqual(['session_start', 'session_start', 'session_start']);

    // 3. Async rejecting onCrisisBypassed is caught via onError without unhandled rejection
    const bypassErrors: Error[] = [];
    const bypassEng = new RelationshipEngine({
      brainId: 'b-bp',
      agentId: 'a-bp',
      config: {
        profile: 'friendly',
        onError: (err) => bypassErrors.push(err),
        onCrisisSignal: () => ({ active: true, suppressPrompt: true, suppressScoring: true }),
        onCrisisBypassed: (() => Promise.reject(new Error('telemetry sink down'))) as unknown as () => void,
      },
    });
    const bpPrep = await bypassEng.prepareTurn({
      counterpartyId: 'u-bp',
      userText: 'help',
      sessionId: 's-bp',
      nowMs: t0,
    });
    expect(bpPrep.crisisActive).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    expect(bypassErrors).toHaveLength(1);
    expect(bypassErrors[0]?.message).toContain('telemetry sink down');

    // 4. Turn prepared before resetRelationship is rejected before evaluation; turn prepared after reset writes normally
    let preResetEvalCalls = 0;
    const preResetEng = new RelationshipEngine({
      brainId: 'b-pr',
      agentId: 'a-pr',
      config: {
        profile: 'friendly',
        writeMode: 'sync',
        lexiconMode: 'off',
        evaluator: async () => {
          preResetEvalCalls += 1;
          return { reasonCode: 'eval_inc', deltas: { trust: 1 } };
        },
      },
    });
    await preResetEng.recordRelationshipEvent('u-pr', {
      source: 'operator',
      reasonCode: 'seed',
      deltas: { trust: 30 },
      nowMs: t0,
    });
    const stalePrep = await preResetEng.prepareTurn({
      counterpartyId: 'u-pr',
      userText: 'hi',
      sessionId: 's-pr',
      nowMs: t0 + 1_000,
    });
    await preResetEng.resetRelationship('u-pr');
    const staleObs = await preResetEng.observeTurn({
      counterpartyId: 'u-pr',
      userText: 'hi',
      assistantText: 'ok',
      prep: stalePrep,
      nowMs: t0 + 1_000,
    });
    expect(staleObs.skipped).toBe(true);
    expect(preResetEvalCalls).toBe(0);
    expect(await preResetEng.getRelationship('u-pr')).toBeNull();
    // Fresh turn prepared after reset can create a new relationship
    const freshPrep = await preResetEng.prepareTurn({
      counterpartyId: 'u-pr',
      userText: 'hi again',
      sessionId: 's-pr',
      nowMs: t0 + 2_000,
    });
    const freshObs = await preResetEng.observeTurn({
      counterpartyId: 'u-pr',
      userText: 'hi again',
      assistantText: 'welcome',
      prep: freshPrep,
      nowMs: t0 + 2_000,
    });
    expect(freshObs.skipped).toBe(false);
    expect(preResetEvalCalls).toBe(1);
    expect((await preResetEng.getRelationship('u-pr'))?.axes.trust).toBe(51);

    // 5. In-flight getRelationshipHistory invalidated before resolving returns []
    const histStore = new InMemoryRelationshipStore();
    const histEng = new RelationshipEngine({
      brainId: 'b-hist',
      agentId: 'a-hist',
      store: histStore,
      config: 'friendly',
    });
    await histEng.recordRelationshipEvent('u-hist', {
      source: 'operator',
      reasonCode: 'h1',
      deltas: { trust: 5 },
      nowMs: t0,
    });
    const origList = histStore.listEvents.bind(histStore);
    let releaseHist!: () => void;
    let markHistEntered!: () => void;
    const histEntered = new Promise<void>((r) => {
      markHistEntered = r;
    });
    vi.spyOn(histStore, 'listEvents').mockImplementationOnce(async (...args) => {
      const rows = await origList(...args);
      await new Promise<void>((r) => {
        releaseHist = r;
        markHistEntered();
      });
      return rows;
    });
    const histPromise = histEng.getRelationshipHistory('u-hist');
    await histEntered;
    histEng.invalidateUser('u-hist');
    releaseHist();
    expect(await histPromise).toEqual([]);

    // 6. clearCache() invalidates prepared turns before evaluation, while post-clear preps score normally
    let clearEvalCalls = 0;
    const clearEng = new RelationshipEngine({
      brainId: 'b-clr',
      agentId: 'a-clr',
      config: {
        profile: 'friendly',
        writeMode: 'sync',
        lexiconMode: 'off',
        evaluator: async () => {
          clearEvalCalls += 1;
          return { reasonCode: 'clr_inc', deltas: { trust: 4 } };
        },
      },
    });
    const prepBeforeClear = await clearEng.prepareTurn({
      counterpartyId: 'u-clr',
      userText: 'hi',
      sessionId: 's-clr',
      nowMs: t0,
    });
    clearEng.clearCache();
    const obsAfterClear = await clearEng.observeTurn({
      counterpartyId: 'u-clr',
      userText: 'hi',
      assistantText: 'ok',
      prep: prepBeforeClear,
      nowMs: t0,
    });
    expect(obsAfterClear.skipped).toBe(true);
    expect(clearEvalCalls).toBe(0);
    const prepAfterClear = await clearEng.prepareTurn({
      counterpartyId: 'u-clr',
      userText: 'hi',
      sessionId: 's-clr',
      nowMs: t0 + 1_000,
    });
    const obsPostClear = await clearEng.observeTurn({
      counterpartyId: 'u-clr',
      userText: 'hi',
      assistantText: 'ok',
      prep: prepAfterClear,
      nowMs: t0 + 1_000,
    });
    expect(obsPostClear.skipped).toBe(false);
    expect(clearEvalCalls).toBe(1);

    // 7. invalidateUser() during suspended checkUserAllowed() stops prepareTurn before disclosure or crisis hooks
    let releaseAllow!: (allowed: boolean) => void;
    let markAllowEntered!: () => void;
    const allowEntered = new Promise<void>((r) => {
      markAllowEntered = r;
    });
    let hooksAfterForget = 0;
    const suspendPrepEng = new RelationshipEngine({
      brainId: 'b-sp',
      agentId: 'a-sp',
      isUserAllowed: () =>
        new Promise<boolean>((resolve) => {
          releaseAllow = resolve;
          markAllowEntered();
        }),
      config: {
        profile: 'companion',
        onDisclosureDue: () => {
          hooksAfterForget += 1;
        },
        onCrisisSignal: () => {
          hooksAfterForget += 1;
          return { active: false };
        },
      },
    });
    const suspendedPrep = suspendPrepEng.prepareTurn({
      counterpartyId: 'u-sp',
      userText: 'hello',
      sessionId: 's-sp',
      nowMs: t0,
    });
    await allowEntered;
    suspendPrepEng.invalidateUser('u-sp');
    releaseAllow(true);
    const suspendedResult = await suspendedPrep;
    expect(suspendedResult.suppressed).toBe(true);
    expect(hooksAfterForget).toBe(0);
  });
});

describe('a write whose person is checked again after it', () => {
  it('keeps what the store holds of them when that check fails', async () => {
    const store = new InMemoryRelationshipStore();
    let failing = false;
    const engine = new RelationshipEngine({
      agentId: 'guide',
      config: 'friendly',
      store,
      ledger: {
        isForgotten: async () => {
          if (failing) throw new Error('ledger unavailable');
          return false;
        },
      },
    });
    const event = { source: 'operator' as const, deltas: { trust: 5 } };
    await engine.recordRelationshipEvent('alice', { ...event, reasonCode: 'first' });
    const apply = store.applyTransition.bind(store);
    vi.spyOn(store, 'applyTransition').mockImplementationOnce(async (params) => {
      const written = await apply(params);
      failing = true;
      return written;
    });
    await expect(engine.recordRelationshipEvent('alice', { ...event, reasonCode: 'second' })).rejects.toThrow('ledger unavailable');
    failing = false;
    expect(await engine.getRelationshipHistory('alice', { limit: 10 })).toHaveLength(2);
  });
});
