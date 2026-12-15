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
  estimateConservativeTokenCount,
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
    expect(applyHalfLifeDecay(100, 20, Number.POSITIVE_INFINITY, 60_000)).toBe(20);
    expect(evaluateHysteresisBand(Number.POSITIVE_INFINITY, 'low', [{ band: 'low', enterAt: 0, exitBelow: 0 }, { band: 'high', enterAt: 80, exitBelow: 75 }])).toBe('high');
  });

  it('prevents band oscillation via hysteresis enterAt / exitBelow thresholds', () => {
    const bands: ReadonlyArray<HysteresisBandSpec<'low' | 'mid' | 'high'>> = [
      { band: 'low', enterAt: 0, exitBelow: 0 },
      { band: 'mid', enterAt: 50, exitBelow: 45 },
      { band: 'high', enterAt: 80, exitBelow: 75 },
    ];
    expect(evaluateHysteresisBand(51, 'low', bands)).toBe('mid');
    expect(evaluateHysteresisBand(47, 'mid', bands)).toBe('mid');
    expect(evaluateHysteresisBand(44, 'mid', bands)).toBe('low');
  });

  it('retires overused low-engagement gags/callbacks in FatigueLedger and normalizes padded keys', () => {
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

    const paddedLedger = recordFatigueUsage(
      [],
      { key: '  card:custom-1  ', engagementScore: 0.7 },
      { nowMs: 5_000 },
      { cooldownMs: 60_000 }
    );
    expect(
      isFatigueKeyAvailable(paddedLedger, '  card:custom-1  ', { nowMs: 10_000 }, { cooldownMs: 60_000 })
    ).toBe(false);
  });

  it('enforces 3-cap HEXACO drift including cumulative per-beat budget across same-axis proposals', () => {
    const t0 = { nowMs: 1_000_000 };
    let drift = createInitialHexacoDriftState({ agreeableness: 0.5 }, t0);

    // Two +0.05 proposals on the same axis in ONE beat must cap at +0.05 total (not +0.10)
    const batched = applyBoundedHexacoDrift(
      drift,
      [
        { axis: 'agreeableness', delta: 0.05, reasonCode: 'warm.1' },
        { axis: 'agreeableness', delta: 0.05, reasonCode: 'warm.2' },
      ],
      t0
    );
    expect(batched.state.current.agreeableness).toBeCloseTo(0.55, 4);

    // Reset to test negative daily & lifetime bounds
    drift = createInitialHexacoDriftState({ agreeableness: 0.5 }, t0);
    drift = applyBoundedHexacoDrift(
      drift,
      [{ axis: 'agreeableness', delta: -0.3, reasonCode: 'clash.1' }],
      t0
    ).state;
    expect(drift.current.agreeableness).toBeCloseTo(0.45, 4);

    drift = applyBoundedHexacoDrift(
      drift,
      [{ axis: 'agreeableness', delta: -0.3, reasonCode: 'clash.2' }],
      { nowMs: t0.nowMs + 60_000 }
    ).state;
    expect(drift.current.agreeableness).toBeCloseTo(0.4, 4);

    const r3 = applyBoundedHexacoDrift(
      drift,
      [{ axis: 'agreeableness', delta: -0.05, reasonCode: 'clash.3' }],
      { nowMs: t0.nowMs + 120_000 }
    );
    expect(r3.applied).toHaveLength(0);
    expect(r3.state.current.agreeableness).toBeCloseTo(0.4, 4);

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

  it('separates professional 5D vs companion 7D axes and cools tension identically across frequent vs single reads', () => {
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

    const totalWindowMs = 600_000;
    const singleLongRead = coolSocialTensionOnRead(crossed, { nowMs: 2_000 + totalWindowMs });
    let frequentReadState = crossed;
    for (let s = 1; s <= 600; s += 1) {
      frequentReadState = coolSocialTensionOnRead(frequentReadState, { nowMs: 2_000 + s * 1_000 });
    }
    expect(frequentReadState.tension).toBeCloseTo(singleLongRead.tension, 6);

    // Low-tension (< 8) trusted relationships must NEVER heat up to 8 on read
    const lowTensionTrusted = createInitialSocialRelationship(
      { nowMs: 1_000 },
      { overrides: { trust: 82, respect: 80, affection: 78, tension: 0.5 } }
    );
    const afterIdleRead = coolSocialTensionOnRead(lowTensionTrusted, { nowMs: 1_000 + 48 * 3_600_000 });
    expect(afterIdleRead.tension).toBe(0.5);
    expect(afterIdleRead.stage).toBe('trusted');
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
    const castMember = { id: 'cast-alice', realm: 'cast' as const, displayName: 'Alice Chen' };

    expect(
      createScopedRumor(
        { subject: realPerson, originContextId: 'desk-a', claim: 'heard a hallway rumor' },
        clock
      )
    ).toBeNull();

    expect(
      createEpistemicFact({ claim: 'Unverified claim', subject: realPerson }, clock)
    ).toBeNull();

    const urlOnlyRealFact = createEpistemicFact(
      {
        claim: 'Quarterly filing reported 0.25 point margin expansion.',
        sourceUrl: 'https://sec.gov/Archives/edgar/data/example',
        subject: realPerson,
      },
      clock
    );
    expect(urlOnlyRealFact).not.toBeNull();
    expect(urlOnlyRealFact!.sourceVerified).toBe(false);

    const verifiedRealFact = createEpistemicFact(
      {
        claim: 'Quarterly filing reported 0.25 point margin expansion.',
        sourceUrl: 'https://sec.gov/Archives/edgar/data/example',
        sourceVerified: true,
        subject: realPerson,
      },
      clock
    );
    expect(verifiedRealFact!.sourceVerified).toBe(true);

    const castRumor = createScopedRumor(
      {
        subject: castMember,
        allowedEntityIds: new Set(['cast-alice']),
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
      { participantAId: 'cast-alice', participantBId: 'cast-bob', note: 'agreed to split notes' },
      clock
    );
    expect(priv?.tier).toBe('PRIVATE');
    expect(
      resolveUnlockedBackstoryTier({ relationshipStage: 'guarded', stressLevel: 85, arousal: 0.7 })
        .involuntaryStressLeak
    ).toBe(true);
  });

  it('isolates directly addressed actors (including hyphenated handle prefixes) and triggers ally chain reactions', () => {
    const actors = [
      { actorId: 'bob', displayName: 'Bob Miller', interests: ['macro', 'rates'] },
      { actorId: 'bob-west', displayName: 'Bob West', interests: ['macro', 'fx'] },
      { actorId: 'alice', displayName: 'Alice Chen', interests: ['chips', 'compute'] },
      { actorId: 'clara', displayName: 'Clara Gomez', interests: ['macro', 'bonds'] },
    ];
    const hyphenMention = scoreEnsembleResponseUrges(
      '@bob-west check the currency basis swap.',
      actors,
      { nowMs: 100_000 }
    );
    expect(hyphenMention[0].actorId).toBe('bob-west');
    expect(hyphenMention[0].directlyAddressed).toBe(true);
    expect(hyphenMention.find((u) => u.actorId === 'bob')?.urge).toBe(0);

    const urges = scoreEnsembleResponseUrges(
      'Alice, why are you ignoring the supply numbers?',
      actors,
      { nowMs: 100_000 }
    );
    expect(urges[0].actorId).toBe('alice');
    expect(urges[0].directlyAddressed).toBe(true);
    expect(urges.find((u) => u.actorId === 'bob')?.urge).toBe(0);
    expect(urges.find((u) => u.actorId === 'clara')?.urge).toBe(0);

    const chain = resolveAllyChainReactions({
      instigatorId: 'bob',
      targetId: 'alice',
      event: 'boundary-crossed',
      intensity: 0.9,
      observers: [
        {
          observerId: 'clara',
          affectionTowardTarget: 78,
          trustTowardInstigator: 38,
          hexaco: { extraversion: 0.72, agreeableness: 0.42 },
        },
      ],
    });
    expect(chain).toHaveLength(1);
    expect(chain[0].observerId).toBe('clara');
    expect(chain[0].reactionMove).toBe('defend-ally');
    expect(chain[0].triggersBargeIn).toBe(true);
  });

  it('validates banter middle-move grammar, integer links, DEAD-tier 6m dormant trail, Unicode greetings, and DSatur pins', () => {
    // A single 6-minute-old message leaves uniqueAuthors5m === 0 -> MUST remain DEAD
    const dormantDigest = summarizeAudienceWindow(
      [{ id: 'old-1', authorId: 'u1', handle: 'v1', text: 'Checking in earlier', timestampMs: 140_000 }],
      'TRICKLE',
      { nowMs: 500_000 }
    );
    expect(dormantDigest.tier).toBe('DEAD');
    expect(dormantDigest.hasDormant10mTrail).toBe(true);

    const badBanterErrors = validateMultiTurnBanter(
      {
        topicId: 'top-1',
        register: 'straight',
        turns: [
          {
            speakerId: 'bob',
            move: 'setup',
            text: 'Everyone in chat is asking about this print.',
            respondsTo: -1,
            cutIn: false,
            delivery: 'dry',
            refs: [],
          },
          {
            speakerId: 'alice',
            move: 'button',
            text: 'Agreed, the print moved fast across the board today.',
            respondsTo: 0.5,
            cutIn: false,
            delivery: 'warm',
            refs: [],
          },
          {
            speakerId: 'bob',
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
        allowedSpeakerIds: new Set(['bob', 'alice']),
        audienceTier: 'DEAD',
        knownRefIds: {},
      }
    );
    expect(badBanterErrors).toContain('missing_interrupt_or_rebuttal_friction');
    expect(badBanterErrors).toContain('phantom_audience_mention_in_dead_tier_at_0');
    expect(badBanterErrors).toContain('invalid_middle_move_at_1:button');
    expect(badBanterErrors).toContain('invalid_respondsTo_at_1');

    expect(isGreetingOnlyMessage('hiiii!!!')).toBe(true);
    expect(isGreetingOnlyMessage('helllo')).toBe(true);
    expect(isGreetingOnlyMessage('???')).toBe(false);
    expect(isGreetingOnlyMessage('Hey, why?')).toBe(false);
    expect(isGreetingOnlyMessage('こんにちは、金利はどうなりますか')).toBe(false);

    const greetingSpam = Array.from({ length: 12 }, (_, idx) => ({
      id: `m-${idx}`,
      authorId: `u-${idx}`,
      handle: `viewer${idx}`,
      text: idx === 11 ? 'What does the 10-year yield spread imply for Q3?' : 'hey there',
      timestampMs: 495_000 + idx * 100,
    }));
    const activeDigest = summarizeAudienceWindow(
      greetingSpam,
      'DEAD',
      { nowMs: 500_000 },
      { topicKeywords: ['yield'] }
    );
    expect(activeDigest.tier).toBe('ACTIVE');
    expect(activeDigest.greetingAction).toBe('suppress_roll_call');
    expect(activeDigest.topSubstantivePick?.id).toBe('m-11');
    expect(computeAudienceEngagementProbability({ tier: 'DEAD' })).toBe(0);

    // Conflicting preassigned neighbors are repaired and '__proto__' IDs survive JSON round-trip
    const colors = assignConflictGraphColorsDSatur(
      ['a', 'b', '__proto__'],
      [
        { a: 'a', b: 'b', weight: 5 },
        { a: 'b', b: '__proto__', weight: 3 },
        { a: 'a', b: '__proto__', weight: 2 },
      ],
      ['voice-1', 'voice-2', 'voice-3'],
      { a: 'voice-1', b: 'voice-1' }
    );
    expect(colors.a).not.toBe(colors.b);
    expect(Object.prototype.hasOwnProperty.call(colors, '__proto__')).toBe(true);
    expect(JSON.parse(JSON.stringify(colors))['__proto__']).toBeDefined();

    expect(() =>
      assignConflictGraphColorsDSatur(
        ['a', 'b', 'c'],
        [
          { a: 'a', b: 'b' },
          { a: 'b', b: 'c' },
          { a: 'a', b: 'c' },
        ],
        ['voice-1', 'voice-2'],
        {},
        { strict: true }
      )
    ).toThrow(/palette exhausted/);
  });

  it('returns null when LifeCards fail stat gates or are on cooldown, deduplicates rolling summits, and preserves __proto__ memos', () => {
    const clock = { nowMs: 2_000_000 };
    const gatedDeck = [
      {
        id: 'high-energy-only',
        category: 'sprint',
        prompt: 'Requires peak stamina.',
        requiresMinStats: { energy: 90 },
        options: [{ id: 'go', label: 'Run', outcomeHook: 'ran a sprint' }],
      },
    ];
    expect(
      drawAndResolveLifeCard({
        actor: { id: 'cast-alice', realm: 'cast' },
        originContextId: 'desk-tech',
        stats: { energy: 25 },
        mood: { pleasure: 0, arousal: 0, dominance: 0, updatedAtMs: 1_900_000 },
        fatigueLedger: [],
        deck: gatedDeck,
        seedKey: 's1',
        clock,
      })
    ).toBeNull();

    const singleCardDeck = [
      {
        id: 'solo-card',
        category: 'routine',
        prompt: 'Single card.',
        options: [{ id: 'opt-1', label: 'Take note', outcomeHook: 'logged a note' }],
      },
    ];
    const firstDraw = drawAndResolveLifeCard({
      actor: { id: 'cast-alice', realm: 'cast', displayName: 'Alice' },
      coActorId: 'cast-bob',
      originContextId: 'desk-tech',
      mood: { pleasure: 0, arousal: 0.1, dominance: 0.1, updatedAtMs: 1_900_000 },
      hexaco: { conscientiousness: 0.85, openness: 0.78 },
      fatigueLedger: [],
      deck: singleCardDeck,
      seedKey: 'day-2026-12-15',
      clock,
    });
    expect(firstDraw).not.toBeNull();
    // Immediate redraw during 2h cooldown must return null
    expect(
      drawAndResolveLifeCard({
        actor: { id: 'cast-alice', realm: 'cast', displayName: 'Alice' },
        coActorId: 'cast-bob',
        originContextId: 'desk-tech',
        mood: firstDraw!.nextMood,
        fatigueLedger: firstDraw!.nextFatigueLedger,
        deck: singleCardDeck,
        seedKey: 'day-2026-12-15-b',
        clock: { nowMs: clock.nowMs + 60_000 },
      })
    ).toBeNull();

    // Rolling feedback windows must NOT retire a 2-appearance gag across overlapping summits
    const overlappingSamples = [
      { blockId: 'b1', mechanicId: 'crossfire', gagIdsUsed: ['half-used', 'half-used'], engagementScore: 0.15, timestampMs: 1_000 },
      { blockId: 'b2', mechanicId: 'crossfire', gagIdsUsed: ['half-used'], engagementScore: 0.15, timestampMs: 2_000 },
    ];
    const summitA = conveneTwoHorizonDirectorSummit({
      contextId: 'channel-tech',
      units: [{ unitId: '__proto__', actorIds: ['cast-alice', 'cast-bob'] }],
      arcs: [],
      recentFeedback: overlappingSamples,
      fatigueLedger: [],
      clock,
    });
    const summitB = conveneTwoHorizonDirectorSummit({
      contextId: 'channel-tech',
      units: [{ unitId: '__proto__', actorIds: ['cast-alice', 'cast-bob'] }],
      arcs: [],
      recentFeedback: overlappingSamples,
      fatigueLedger: summitA.nextFatigueLedger,
      clock: { nowMs: clock.nowMs + 10_000 },
    });
    expect(summitB.retiredGagIds).not.toContain('half-used');
    expect(Object.prototype.hasOwnProperty.call(summitB.memosByUnitId, '__proto__')).toBe(true);

    const mandate = conveneTwoHorizonDirectorSummit({
      contextId: 'channel-tech',
      units: [{ unitId: 'morning-show', actorIds: ['cast-alice', 'cast-bob'] }],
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
          actorId: 'cast-alice',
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

  it('scopes private memories & rumors strictly, preserves decimals in facts, enforces 120-token budget, and checks per-sentence allegations', () => {
    const clock = { nowMs: 100_000 };
    const warmRel = createInitialSocialRelationship(clock, {
      overrides: { trust: 72, respect: 70, affection: 68, tension: 14 },
    });
    expect(warmRel.stage).toBe('warm');

    const realEntity = { id: 'acme-corp', realm: 'real' as const, displayName: 'Acme Corp' };
    const verifiedDecimalFact = createEpistemicFact(
      {
        claim: 'Rates rose 0.25 percentage points in Q3.',
        sourceUrl: 'https://federalreserve.gov/newsevents/pressreleases/example.htm',
        sourceVerified: true,
        subject: realEntity,
      },
      clock
    )!;
    const unverifiedUrlFact = createEpistemicFact(
      {
        claim: 'Guidance Rumored To Double.',
        sourceUrl: 'https://example.com/blog',
        subject: realEntity,
      },
      clock
    )!;

    const trustedSecret = createDyadicPrivateMemory(
      {
        participantAId: 'alice',
        participantBId: 'bob',
        note: 'trusted-only secret note',
        revealStage: 'trusted',
      },
      clock
    )!;
    const thirdPartySecret = createDyadicPrivateMemory(
      {
        participantAId: 'alice',
        participantBId: 'clara',
        note: 'clara-only secret note',
        revealStage: 'warm',
      },
      clock
    )!;
    const warmDyadSecret = createDyadicPrivateMemory(
      {
        participantAId: 'alice',
        participantBId: 'bob',
        note: 'shared coffee debrief note',
        revealStage: 'warm',
      },
      clock
    )!;
    const otherRoomRumor = createScopedRumor(
      {
        subject: { id: 'cast-clara', realm: 'cast' },
        originContextId: 'room-other',
        claim: 'other-room rumor should stay hidden',
      },
      clock
    )!;

    const cues = translateActorStateToBehavioralCues({
      actorName: 'Alice',
      actorId: 'alice',
      partnerName: 'Bob',
      partnerId: 'bob',
      contextId: 'room-main',
      clock,
      hexaco: { conscientiousness: 0.88, agreeableness: 0.28, extraversion: 0.79 },
      mood: { pleasure: 0.1, arousal: 0.25, dominance: 0.35 },
      relationship: warmRel,
      knowsFacts: [verifiedDecimalFact],
      privateMemories: [trustedSecret, thirdPartySecret, warmDyadSecret],
      rumors: [otherRoomRumor],
    });
    expect(cues).toContain('Alice posture:');
    expect(cues).toContain('0.25 percentage points');
    expect(cues).not.toContain('0.88');
    expect(cues).not.toContain('trusted-only secret note');
    expect(cues).not.toContain('clara-only secret note');
    expect(cues).toContain('shared coffee debrief note');
    expect(cues).not.toContain('other-room rumor');
    expect(estimateConservativeTokenCount(cues)).toBeLessThanOrEqual(120);

    const unverifiedCues = translateActorStateToBehavioralCues({
      actorName: 'Alice',
      knowsFacts: [unverifiedUrlFact],
    });
    expect(unverifiedCues).toContain('Unverified cited claim');
    expect(unverifiedCues).not.toContain('Verified canon');

    expect(lintSpokenDialogueVoice("It's not a correction, it's a structural reset.").ok).toBe(false);
    expect(lintSpokenDialogueVoice("That's a great point, Bob.").ok).toBe(false);
    expect(lintSpokenDialogueVoice('Wait \u2014 read footnote four.').violations).toContain(
      'em_dash_monologue_pivot'
    );

    // Mixed turn: one cited sentence + one separate uncited allegation sentence MUST still fail
    const mixedAllegation = lintSpokenDialogueVoice(
      'Quarterly revenue rose fourteen percent per the filing. Acme Corp also embezzled customer deposits.',
      {
        realEntitiesInScope: [realEntity],
        hasVerifiedSourceCitation: true,
        verifiedSentenceSubstrings: ['Quarterly revenue rose fourteen percent'],
      }
    );
    expect(mixedAllegation.ok).toBe(false);
    expect(mixedAllegation.violations).toContain('uncited_allegation_near_real_entity:acme-corp');

    // Inflected allegation + shortened entity token ("Acme" from "Acme Corp") MUST fail, while short ID substring ("ge" in "village") must NOT false-positive
    expect(
      lintSpokenDialogueVoice('Acme defrauded investors in Q3.', {
        realEntitiesInScope: [realEntity],
        hasVerifiedSourceCitation: false,
      }).violations
    ).toContain('uncited_allegation_near_real_entity:acme-corp');
    expect(
      lintSpokenDialogueVoice('The rogue ran a scam in the village.', {
        realEntitiesInScope: [{ id: 'ge', realm: 'real', displayName: 'General Electric' }],
        hasVerifiedSourceCitation: false,
      }).ok
    ).toBe(true);

    const cited = lintSpokenDialogueVoice('Forty-two percent margin compression. Read footnote four.', {
      fingerprint: { maxWordsPerSentence: 10, lexicalTaboos: ['synergy'] },
      realEntitiesInScope: [realEntity],
    });
    expect(cited.ok).toBe(true);
  });
});
