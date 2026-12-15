import { describe, expect, it } from 'vitest';
import {
  SOCIAL_SIMULATION_SCHEMA_VERSION,
  advanceMechanicBlueprint,
  applyBoundedHexacoDrift,
  applyHalfLifeDecay,
  applySocialRelationshipSignal,
  assignConflictGraphColorsDSatur,
  computeAudienceEngagementProbability,
  conveneTwoHorizonDirectorSummit,
  coolSocialTensionOnRead,
  createDyadicPrivateMemory,
  createEpistemicFact,
  createInitialHexacoDriftState,
  createInitialSocialRelationship,
  createMulberry32Rng,
  createScopedRumor,
  decayPadMoodToBaseline,
  deriveSpokenWritingPhysics,
  deterministicHexHash,
  drawAndResolveLifeCard,
  evaluateHysteresisBand,
  isFatigueKeyAvailable,
  isGreetingOnlyMessage,
  lintSpokenDialogueVoice,
  listRetiredFatigueKeys,
  recordFatigueUsage,
  resolveAllyChainReactions,
  resolveUnlockedBackstoryTier,
  scoreEnsembleResponseUrges,
  seedFromString,
  summarizeAudienceWindow,
  tickScopedRumors,
  translateActorStateToBehavioralCues,
  validateMultiTurnBanter,
  type FatigueEntry,
  type HysteresisBandSpec,
} from '../../src/cognition/social-simulation/index.js';

describe('social-simulation unified isomorphic engine', () => {
  it('produces bit-identical seeded mulberry32 sequences and half-life decay', () => {
    expect(SOCIAL_SIMULATION_SCHEMA_VERSION).toBe(1);
    const seed = seedFromString('actor-alpha|episode-42');
    const rngA = createMulberry32Rng(seed);
    const rngB = createMulberry32Rng(seed);
    const seqA = [rngA(), rngA(), rngA(), rngA()];
    const seqB = [rngB(), rngB(), rngB(), rngB()];
    expect(seqA).toEqual(seqB);
    expect(deterministicHexHash('anchor-pair')).toHaveLength(16);

    const decayed = applyHalfLifeDecay(100, 20, 60_000, 60_000);
    expect(decayed).toBeCloseTo(60, 5);
  });

  it('prevents band oscillation via hysteresis enterAt / exitBelow thresholds', () => {
    const bands: ReadonlyArray<HysteresisBandSpec<'low' | 'mid' | 'high'>> = [
      { band: 'low', enterAt: 0, exitBelow: 0 },
      { band: 'mid', enterAt: 50, exitBelow: 45 },
      { band: 'high', enterAt: 80, exitBelow: 75 },
    ];
    expect(evaluateHysteresisBand(51, 'low', bands)).toBe('mid');
    // Dropping from 51 -> 47 stays in 'mid' because exitBelow is 45
    expect(evaluateHysteresisBand(47, 'mid', bands)).toBe('mid');
    expect(evaluateHysteresisBand(44, 'mid', bands)).toBe('low');
  });

  it('retires overused low-engagement gags/callbacks in FatigueLedger while keeping high-scoring ones', () => {
    let ledger: FatigueEntry[] = [];
    for (let i = 0; i < 4; i += 1) {
      ledger = recordFatigueUsage(
        ledger,
        { key: 'gag-tired', engagementScore: 0.15 },
        { nowMs: 1_000 + i * 1_000 }
      );
      ledger = recordFatigueUsage(
        ledger,
        { key: 'gag-fresh', engagementScore: 0.85 },
        { nowMs: 1_000 + i * 1_000 }
      );
    }
    const retired = listRetiredFatigueKeys(ledger, { nowMs: 10_000 });
    expect(retired).toContain('gag-tired');
    expect(retired).not.toContain('gag-fresh');
    expect(isFatigueKeyAvailable(ledger, 'gag-tired', { nowMs: 10_000 })).toBe(false);
    expect(isFatigueKeyAvailable(ledger, 'gag-fresh', { nowMs: 10_000 })).toBe(true);
  });

  it('enforces 3-cap HEXACO drift (per-beat 0.05, per-day 0.10, lifetime 0.20 from baseline)', () => {
    const t0 = { nowMs: 1_000_000 };
    let drift = createInitialHexacoDriftState({ agreeableness: 0.5 }, t0);

    // Single proposal of -0.30 clamps to -0.05 per-beat cap
    const r1 = applyBoundedHexacoDrift(
      drift,
      [{ axis: 'agreeableness', delta: -0.3, reasonCode: 'clash.1' }],
      t0
    );
    drift = r1.state;
    expect(drift.current.agreeableness).toBeCloseTo(0.45, 4);

    // Second -0.30 same day hits -0.10 daily ceiling (0.40)
    drift = applyBoundedHexacoDrift(
      drift,
      [{ axis: 'agreeableness', delta: -0.3, reasonCode: 'clash.2' }],
      { nowMs: t0.nowMs + 60_000 }
    ).state;
    expect(drift.current.agreeableness).toBeCloseTo(0.4, 4);

    // Third proposal same day is blocked by daily cap
    const r3 = applyBoundedHexacoDrift(
      drift,
      [{ axis: 'agreeableness', delta: -0.05, reasonCode: 'clash.3' }],
      { nowMs: t0.nowMs + 120_000 }
    );
    expect(r3.applied).toHaveLength(0);
    expect(r3.state.current.agreeableness).toBeCloseTo(0.4, 4);

    // Across multiple subsequent days, lifetime excursion never exceeds 0.20 below 0.50 (floor 0.30)
    let cur = r3.state;
    for (let day = 1; day <= 5; day += 1) {
      const dayClock = { nowMs: t0.nowMs + day * 25 * 3_600_000 };
      cur = applyBoundedHexacoDrift(
        cur,
        [{ axis: 'agreeableness', delta: -0.05, reasonCode: `day.${day}.a` }],
        dayClock
      ).state;
      cur = applyBoundedHexacoDrift(
        cur,
        [{ axis: 'agreeableness', delta: -0.05, reasonCode: `day.${day}.b` }],
        { nowMs: dayClock.nowMs + 1_000 }
      ).state;
    }
    expect(cur.current.agreeableness).toBeCloseTo(0.3, 4);
  });

  it('separates professional 5D vs companion 7D relationship axes and applies 3x boundary cost + lazy cooling', () => {
    const prof = createInitialSocialRelationship({ nowMs: 1_000 }, { profile: 'professional' });
    expect(prof.attraction).toBeNull();
    expect(prof.intimacy).toBeNull();

    const comp = createInitialSocialRelationship({ nowMs: 1_000 }, { profile: 'companion' });
    expect(comp.attraction).not.toBeNull();
    expect(comp.intimacy).toBeGreaterThan(0);

    const crossed = applySocialRelationshipSignal(
      prof,
      { fromId: 'a', toId: 'b', event: 'boundary-crossed', intensity: 1 },
      { nowMs: 2_000 }
    );
    expect(crossed.respect).toBeLessThan(prof.respect - 10);
    expect(crossed.tension).toBeGreaterThan(prof.tension + 15);

    const cooled = coolSocialTensionOnRead(crossed, { nowMs: 2_000 + 12 * 3_600_000 });
    expect(cooled.tension).toBeLessThan(crossed.tension);
  });

  it('derives PAD mood regions, writing physics, and bracketed mood decay', () => {
    const physics = deriveSpokenWritingPhysics({
      pleasure: -0.3,
      arousal: 0.7,
      dominance: 0.4,
    });
    expect(physics.region).toBe('clipped');
    expect(physics.preferredDelivery).toBe('clipped');
    expect(physics.maxWordsPerTurn).toBeLessThan(20);

    const decayed = decayPadMoodToBaseline(
      { pleasure: -0.8, arousal: 0.9, dominance: -0.6, updatedAtMs: 1_000 },
      { nowMs: 1_000 + 25 * 3_600_000 }
    );
    expect(Math.abs(decayed.arousal)).toBeLessThan(0.3);
  });

  it('enforces 3-tier epistemics: blocks RUMORs and unsourced KNOWS facts targeting real entities', () => {
    const clock = { nowMs: 50_000 };
    const realPerson = { id: 'real-ceo', realm: 'real' as const, displayName: 'Jane Public' };
    const castMember = { id: 'cast-vesper', realm: 'cast' as const, displayName: 'Vesper Vance' };

    expect(
      createScopedRumor(
        { subject: realPerson, originContextId: 'desk-a', claim: 'heard a hallway rumor' },
        clock
      )
    ).toBeNull();

    expect(
      createEpistemicFact({ claim: 'Unverified claim', subject: realPerson }, clock)
    ).toBeNull();

    const validRealFact = createEpistemicFact(
      {
        claim: 'Quarterly filing reported 14% revenue growth.',
        sourceUrl: 'https://sec.gov/Archives/edgar/data/example',
        subject: realPerson,
      },
      clock
    );
    expect(validRealFact).not.toBeNull();

    const castRumor = createScopedRumor(
      {
        subject: castMember,
        allowedEntityIds: new Set(['cast-vesper']),
        originContextId: 'desk-a',
        claim: 'lost a hallway espresso bet before roll-in',
      },
      clock
    );
    expect(castRumor).not.toBeNull();

    const spread = tickScopedRumors(
      [castRumor!],
      { 'desk-a': ['desk-b'] },
      { nowMs: clock.nowMs + 15 * 60_000 }
    );
    expect(spread[0].knownByContextIds).toContain('desk-b');

    const priv = createDyadicPrivateMemory(
      { participantAId: 'cast-vesper', participantBId: 'cast-harlan', note: 'agreed to split notes' },
      clock
    );
    expect(priv?.tier).toBe('PRIVATE');
    expect(
      resolveUnlockedBackstoryTier({ relationshipStage: 'guarded', stressLevel: 85, arousal: 0.7 })
        .involuntaryStressLeak
    ).toBe(true);
  });

  it('isolates directly addressed actors in scoreEnsembleResponseUrges and triggers ally chain reactions', () => {
    const actors = [
      { actorId: 'harlan', displayName: 'Harlan Pike', interests: ['macro', 'rates'] },
      { actorId: 'vesper', displayName: 'Vesper Vance', interests: ['chips', 'compute'] },
      { actorId: 'celeste', displayName: 'Celeste Ward', interests: ['macro', 'bonds'] },
    ];
    const urges = scoreEnsembleResponseUrges(
      'Vesper, why are you ignoring the supply numbers?',
      actors,
      { nowMs: 100_000 }
    );
    expect(urges[0].actorId).toBe('vesper');
    expect(urges[0].directlyAddressed).toBe(true);
    expect(urges.find((u) => u.actorId === 'harlan')?.urge).toBe(0);
    expect(urges.find((u) => u.actorId === 'celeste')?.urge).toBe(0);

    const chain = resolveAllyChainReactions({
      instigatorId: 'harlan',
      targetId: 'vesper',
      event: 'boundary-crossed',
      intensity: 0.9,
      observers: [
        {
          observerId: 'celeste',
          affectionTowardTarget: 78,
          trustTowardInstigator: 38,
          hexaco: { extraversion: 0.72, agreeableness: 0.42 },
        },
      ],
    });
    expect(chain).toHaveLength(1);
    expect(chain[0].observerId).toBe('celeste');
    expect(chain[0].reactionMove).toBe('defend-ally');
    expect(chain[0].triggersBargeIn).toBe(true);
  });

  it('validates multi-turn banter friction, audience DEAD-tier hallucinations, GreetingBucket, and DSatur coloring', () => {
    const deadDigest = summarizeAudienceWindow([], undefined, { nowMs: 500_000 });
    expect(deadDigest.tier).toBe('DEAD');

    const badBanterErrors = validateMultiTurnBanter(
      {
        topicId: 'top-1',
        register: 'straight',
        turns: [
          {
            speakerId: 'harlan',
            move: 'setup',
            text: 'Everyone in chat is asking about this print.',
            respondsTo: -1,
            cutIn: false,
            delivery: 'dry',
            refs: [],
          },
          {
            speakerId: 'vesper',
            move: 'yes-and',
            text: 'Agreed, the print moved fast across the board today.',
            respondsTo: 0,
            cutIn: false,
            delivery: 'warm',
            refs: [],
          },
          {
            speakerId: 'harlan',
            move: 'tag',
            text: 'Watch the close.',
            respondsTo: 1,
            cutIn: false,
            delivery: 'clipped',
            refs: [],
          },
        ],
      },
      {
        allowedSpeakerIds: new Set(['harlan', 'vesper']),
        audienceTier: 'DEAD',
        knownRefIds: {},
      }
    );
    expect(badBanterErrors).toContain('missing_interrupt_or_rebuttal_friction');
    expect(badBanterErrors).toContain('phantom_audience_mention_in_dead_tier_at_0');

    expect(isGreetingOnlyMessage('hiiii!!!')).toBe(true);
    const greetingSpam = Array.from({ length: 12 }, (_, idx) => ({
      id: `m-${idx}`,
      authorId: `u-${idx}`,
      handle: `viewer${idx}`,
      text: idx === 11 ? 'What does the 10-year yield spread imply for Q3?' : 'hey there',
      timestampMs: 495_000 + idx * 100,
    }));
    const activeDigest = summarizeAudienceWindow(greetingSpam, 'DEAD', { nowMs: 500_000 }, { topicKeywords: ['yield'] });
    expect(activeDigest.tier).toBe('ACTIVE');
    expect(activeDigest.greetingAction).toBe('suppress_roll_call');
    expect(activeDigest.topSubstantivePick?.id).toBe('m-11');
    expect(computeAudienceEngagementProbability({ tier: 'DEAD' })).toBe(0);

    const colors = assignConflictGraphColorsDSatur(
      ['a', 'b', 'c'],
      [
        { a: 'a', b: 'b', weight: 5 },
        { a: 'b', b: 'c', weight: 3 },
        { a: 'a', b: 'c', weight: 2 },
      ],
      ['voice-1', 'voice-2', 'voice-3']
    );
    expect(new Set([colors.a, colors.b, colors.c]).size).toBe(3);
  });

  it('draws deterministic off-screen LifeCards, runs Two-Horizon Director summits, and steps blueprints', () => {
    const clock = { nowMs: 2_000_000 };
    const lifeRes = drawAndResolveLifeCard({
      actor: { id: 'cast-vesper', realm: 'cast', displayName: 'Vesper' },
      coActorId: 'cast-harlan',
      originContextId: 'desk-tech',
      mood: { pleasure: 0, arousal: 0.1, dominance: 0.1, updatedAtMs: 1_900_000 },
      hexaco: { conscientiousness: 0.85, openness: 0.78 },
      fatigueLedger: [],
      seedKey: 'day-2026-12-15',
      clock,
    });
    expect(lifeRes).not.toBeNull();
    expect(lifeRes!.privateMemory?.tier).toBe('PRIVATE');
    expect(lifeRes!.nextFatigueLedger.length).toBe(1);

    const mandate = conveneTwoHorizonDirectorSummit({
      contextId: 'channel-tech',
      units: [{ unitId: 'morning-show', actorIds: ['cast-vesper', 'cast-harlan'] }],
      arcs: [
        {
          arcId: 'arc-1',
          title: 'Chip Margin Squeeze',
          stage: 'seed',
          episodesInStage: 1,
          catchUpSummary: 'Supply guidance tightened earlier this week.',
        },
      ],
      recentFeedback: [
        { blockId: 'b1', mechanicId: 'crossfire', gagIdsUsed: ['stale-bit'], engagementScore: 0.2, timestampMs: 1_000 },
        { blockId: 'b2', mechanicId: 'crossfire', gagIdsUsed: ['stale-bit'], engagementScore: 0.22, timestampMs: 2_000 },
        { blockId: 'b3', mechanicId: 'crossfire', gagIdsUsed: ['stale-bit'], engagementScore: 0.18, timestampMs: 3_000 },
        { blockId: 'b4', mechanicId: 'crossfire', gagIdsUsed: ['stale-bit'], engagementScore: 0.25, timestampMs: 4_000 },
        { blockId: 'b5', mechanicId: 'receipt_audit', gagIdsUsed: ['good-bit'], engagementScore: 0.84, timestampMs: 5_000 },
      ],
      actorNotes: [
        {
          actorId: 'cast-vesper',
          blockId: 'b5',
          strongestBeat: 'Margin table breakdown',
          partnerChemistryNote: 'Sharp pushback on capex',
          tomorrowFollowUpPitch: 'Audit Q4 foundry utilization footnotes',
          timestampMs: 5_500,
        },
      ],
      fatigueLedger: [],
      advanceArcs: true,
      clock,
    });
    expect(mandate.retiredGagIds).toContain('stale-bit');
    expect(mandate.promotedMechanics).toContain('receipt_audit');
    expect(mandate.updatedArcs[0].stage).toBe('escalation');
    expect(mandate.memosByUnitId['morning-show'].actorPitchIncorporated).toContain('foundry utilization');

    const bpSpec = {
      id: 'live_desk',
      segments: ['open', 'catalyst', 'rebuttal', 'recap'] as const,
      maxWordsPerLine: 24,
      interruptProbability: 0.2,
      bargeWindowSegment: 'rebuttal' as const,
    };
    const s0 = advanceMechanicBlueprint(bpSpec, null);
    const s1 = advanceMechanicBlueprint(bpSpec, s0);
    const s2 = advanceMechanicBlueprint(bpSpec, s1);
    expect(s2.currentSegment).toBe('rebuttal');
    expect(s2.isBargeWindow).toBe(true);
  });

  it('emits float-free behavioral cues and blocks LLM tells plus uncited real-entity allegations', () => {
    const rel = createInitialSocialRelationship({ nowMs: 10_000 }, { overrides: { trust: 82, respect: 84, affection: 76, tension: 12 } });
    const cues = translateActorStateToBehavioralCues({
      actorName: 'Vesper',
      partnerName: 'Harlan',
      hexaco: { conscientiousness: 0.88, agreeableness: 0.28, extraversion: 0.79 },
      mood: { pleasure: 0.1, arousal: 0.55, dominance: 0.35 },
      relationship: rel,
      offScreenHook: 'spent two off-clock hours verifying footnotes',
    });
    expect(cues).toContain('Vesper posture:');
    expect(cues).not.toMatch(/\b0\.\d{2,}\b/);
    expect(cues.length).toBeLessThanOrEqual(480);

    expect(lintSpokenDialogueVoice("It's not a correction, it's a structural reset.").ok).toBe(false);
    expect(lintSpokenDialogueVoice("That's a great point, Harlan.").ok).toBe(false);
    expect(lintSpokenDialogueVoice('Wait \u2014 read footnote four.').violations).toContain('em_dash_monologue_pivot');

    const realCompany = { id: 'acme-corp', realm: 'real' as const, displayName: 'Acme Corp' };
    const defamatory = lintSpokenDialogueVoice('Acme Corp committed massive fraud in Q3.', {
      realEntitiesInScope: [realCompany],
      hasVerifiedSourceCitation: false,
    });
    expect(defamatory.ok).toBe(false);
    expect(defamatory.violations).toContain('uncited_allegation_near_real_entity:acme-corp');

    const cited = lintSpokenDialogueVoice('Forty-two percent margin compression. Read footnote four.', {
      fingerprint: { maxWordsPerSentence: 10, lexicalTaboos: ['synergy'] },
      realEntitiesInScope: [realCompany],
    });
    expect(cited.ok).toBe(true);
  });
});
