/**
 * @fileoverview Long-horizon & off-screen simulation director:
 * - Deterministic seeded `LifeCard` off-screen / off-air simulation engine
 *   (stat floors, HEXACO-weighted choice resolution, `FatigueLedger` cooldowns,
 *   pair relationship repercussions, `PRIVATE` memory & `fictional|cast` rumor emission)
 * - Two-horizon self-improving director summit (`Intraday/Session` x `7d/Campaign`,
 *   `seed -> escalation -> twist -> payoff` arc stepping, `FatigueLedger` gag/trope
 *   retirement, and bidirectional `DirectorToActorMemo` / `ActorToDirectorNote`)
 * - Generic JSON-serializable `MechanicBlueprint` segment stepper
 *
 * @module agentos/cognition/social-simulation/director
 */

import {
  clampNumber,
  createMulberry32Rng,
  hasOwnKey,
  isFatigueKeyAvailable,
  listRetiredFatigueKeys,
  recordFatigueUsage,
  seedFromString,
  setOwnRecordProperty,
  type FatigueEntry,
  type FatiguePolicyConfig,
  type SimulationClock,
  type SimulationEntityRef,
} from './kernel.js';
import {
  DEFAULT_HEXACO_VECTOR,
  createDyadicPrivateMemory,
  createScopedRumor,
  type DyadicPrivateMemory,
  type HexacoAxisKey,
  type HexacoVector,
  type PadMoodState,
  type ScopedRumor,
  type SocialInteractionEventKind,
  type SocialRelationshipSignal,
} from './mind.js';

// ============================================================================
// 1. Deterministic Off-Screen / Off-Air LifeCard Engine
// ============================================================================

export type ActorLifeStatKey = 'energy' | 'stress' | 'composure' | 'reputation' | 'wealth';

/**
 * Five bounded `[0, 100]` off-screen life-simulation meters tracking actor stamina (`energy`),
 * acute pressure (`stress`), poise (`composure`), public standing (`reputation`), and resources (`wealth`).
 */
export type ActorLifeStats = Record<ActorLifeStatKey, number>;

/** Default `[0, 100]` starting off-screen life stats for a rested, composed actor. */
export const DEFAULT_ACTOR_LIFE_STATS: ActorLifeStats = {
  energy: 68,
  stress: 28,
  composure: 72,
  reputation: 60,
  wealth: 55,
};

export interface OffScreenLifeCardOption {
  id: string;
  label: string;
  /** HEXACO trait inclination biasing autonomous actors toward this choice. */
  traitBias?: Partial<Record<HexacoAxisKey, number>>;
  /** Stat deltas applied when chosen (clamped `[0, 100]`). */
  statEffects?: Partial<ActorLifeStats>;
  /** PAD mood deltas applied when chosen (clamped `[-1, 1]`). */
  moodEffects?: Partial<Pick<PadMoodState, 'pleasure' | 'arousal' | 'dominance'>>;
  /** Optional relationship signal emitted toward `coActorId`. */
  relationshipEvent?: {
    event: SocialInteractionEventKind;
    intensity: number;
  };
  /** Concise `<= 140`-char outcome hook recorded in `PRIVATE` memory. */
  outcomeHook: string;
  /** Optional rumor claim emitted ONLY if actor is `'fictional'` or `'cast'` and stress >= leakFloor. */
  rumorClaimOnLeak?: string;
}

export interface OffScreenLifeCard {
  id: string;
  category: string;
  prompt: string;
  weight?: number;
  /** Minimum stat floors required for this card to enter the draw pool. */
  requiresMinStats?: Partial<ActorLifeStats>;
  /** Maximum stat ceilings required for this card to enter the draw pool (e.g., low energy). */
  requiresMaxStats?: Partial<ActorLifeStats>;
  options: ReadonlyArray<OffScreenLifeCardOption>;
}

export interface OffScreenLifeResolution {
  cardId: string;
  chosenOptionId: string;
  outcomeHook: string;
  nextStats: ActorLifeStats;
  nextMood: PadMoodState;
  nextFatigueLedger: FatigueEntry[];
  relationshipSignal: SocialRelationshipSignal | null;
  privateMemory: DyadicPrivateMemory | null;
  leakedRumor: ScopedRumor | null;
}

/** Built-in domain-neutral off-screen life cards usable when a consumer passes no custom deck. */
export const DEFAULT_OFFSCREEN_LIFE_DECK: ReadonlyArray<OffScreenLifeCard> = [
  {
    id: 'life-late-archive-audit',
    category: 'research_obsession',
    prompt: 'Spends two off-clock hours cross-checking an anomalous footnote against primary records.',
    weight: 1.2,
    options: [
      {
        id: 'publish-receipt-note',
        label: 'Keep a quiet receipt note for the next session',
        traitBias: { conscientiousness: 0.7, openness: 0.4 },
        statEffects: { energy: -6, composure: 5, reputation: 3 },
        moodEffects: { dominance: 0.12, pleasure: 0.06 },
        relationshipEvent: { event: 'respectful-disagree', intensity: 0.45 },
        outcomeHook: 'spent two off-clock hours verifying an anomalous primary footnote and kept the receipt',
      },
      {
        id: 'drop-audit-for-sleep',
        label: 'Close the notebook and catch four hours of sleep',
        traitBias: { agreeableness: 0.4, conscientiousness: -0.2 },
        statEffects: { energy: 10, stress: -7 },
        moodEffects: { arousal: -0.1, pleasure: 0.08 },
        outcomeHook: 'closed an unfinished research notebook early to recover from a long stretch',
      },
    ],
  },
  {
    id: 'life-hallway-wager',
    category: 'side_wager',
    prompt: 'Gets pulled into an off-clock hallway wager with a peer over how tomorrow thesis ages.',
    weight: 1.0,
    options: [
      {
        id: 'double-down-wager',
        label: 'Double the wager in front of witnesses',
        traitBias: { extraversion: 0.65, honestyHumility: -0.35 },
        statEffects: { stress: 9, composure: -4, wealth: -3 },
        moodEffects: { arousal: 0.22, dominance: 0.15 },
        relationshipEvent: { event: 'playful-disagree', intensity: 0.6 },
        outcomeHook: 'doubled an off-clock hallway wager and still owes a public concession if the call misses',
        rumorClaimOnLeak: 'quietly doubled a side wager off-clock and refused to hedge before roll-in',
      },
      {
        id: 'decline-wager-dryly',
        label: 'Decline the bet with a dry one-liner',
        traitBias: { conscientiousness: 0.5, honestyHumility: 0.45 },
        statEffects: { composure: 4, stress: -3 },
        moodEffects: { dominance: 0.08 },
        outcomeHook: 'turned down an off-clock side wager with a dry three-word refusal',
      },
    ],
  },
  {
    id: 'life-missed-transit-commute',
    category: 'commute_friction',
    prompt: 'Delayed transit turns the pre-session commute into a double-espresso sprint.',
    weight: 0.9,
    options: [
      {
        id: 'sprint-with-espresso',
        label: 'Arrive four minutes before start with two espressos',
        traitBias: { emotionality: 0.45, conscientiousness: 0.4 },
        statEffects: { energy: -8, stress: 11, composure: -6 },
        moodEffects: { arousal: 0.28, pleasure: -0.14 },
        relationshipEvent: { event: 'interrupted', intensity: 0.35 },
        outcomeHook: 'arrived four minutes before start with two espressos and zero patience for soft premises',
      },
      {
        id: 'reroute-calmly',
        label: 'Walk the last six blocks reviewing notes',
        traitBias: { agreeableness: 0.5, emotionality: -0.3 },
        statEffects: { energy: -3, stress: -2, composure: 3 },
        moodEffects: { pleasure: 0.05, arousal: -0.05 },
        outcomeHook: 'walked the last six blocks in quiet focus after a transit delay',
      },
    ],
  },
  {
    id: 'life-repair-coffee-olive-branch',
    category: 'fence_mending',
    prompt: 'Runs into a strained colleague by the coffee counter with nobody else around.',
    weight: 1.1,
    requiresMinStats: { stress: 30 },
    options: [
      {
        id: 'offer-quiet-credit',
        label: 'Pass over a spare coffee and concede yesterday point privately',
        traitBias: { agreeableness: 0.75, honestyHumility: 0.5 },
        statEffects: { stress: -9, composure: 6, reputation: 2 },
        moodEffects: { pleasure: 0.16, arousal: -0.08 },
        relationshipEvent: { event: 'conceded', intensity: 0.65 },
        outcomeHook: 'quietly conceded a contested point over off-clock coffee when nobody was listening',
      },
      {
        id: 'keep-score-folded',
        label: 'Nod once and keep the receipt folded for next round',
        traitBias: { agreeableness: -0.45, conscientiousness: 0.35 },
        statEffects: { stress: 4, composure: 1 },
        moodEffects: { dominance: 0.1, pleasure: -0.06 },
        outcomeHook: 'kept a contested receipt folded in pocket after a quiet hallway crossing',
        rumorClaimOnLeak: 'walked past the coffee counter in stony silence still holding yesterday receipt',
      },
    ],
  },
];

function cardMatchesStatGates(card: OffScreenLifeCard, stats: ActorLifeStats): boolean {
  if (card.requiresMinStats) {
    for (const [k, floor] of Object.entries(card.requiresMinStats) as Array<[ActorLifeStatKey, number]>) {
      if (typeof floor === 'number' && stats[k] < floor) return false;
    }
  }
  if (card.requiresMaxStats) {
    for (const [k, ceiling] of Object.entries(card.requiresMaxStats) as Array<[ActorLifeStatKey, number]>) {
      if (typeof ceiling === 'number' && stats[k] > ceiling) return false;
    }
  }
  return true;
}

function scoreOptionForHexaco(
  opt: OffScreenLifeCardOption,
  hx: HexacoVector,
  rngJitter: number
): number {
  let score = rngJitter * 0.25;
  if (opt.traitBias) {
    for (const [axis, weight] of Object.entries(opt.traitBias) as Array<[HexacoAxisKey, number]>) {
      if (typeof weight === 'number' && hasOwnKey(hx, axis)) {
        score += (hx[axis] - 0.5) * weight;
      }
    }
  }
  return score;
}

function resolveCardWeight(weight?: number): number {
  return typeof weight === 'number' && Number.isFinite(weight) ? Math.max(0.05, weight) : 1;
}

/**
 * Deterministically draws and resolves one eligible off-screen `LifeCard` (`$0` LLM spend),
 * evolving actor stats, PAD mood, pair relationship signals, `PRIVATE` memory, and optional
 * `fictional | cast` rumors (never `real` entities). Returns `null` when every card in the
 * deck fails stat gates or is currently retired / on `FatigueLedger` cooldown.
 */
export function drawAndResolveLifeCard(opts: {
  actor: SimulationEntityRef;
  coActorId?: string;
  originContextId: string;
  stats?: Partial<ActorLifeStats>;
  mood: PadMoodState;
  hexaco?: Partial<HexacoVector>;
  fatigueLedger: ReadonlyArray<FatigueEntry>;
  deck?: ReadonlyArray<OffScreenLifeCard>;
  seedKey: string;
  clock: SimulationClock;
  cardCooldownMs?: number;
  rumorLeakStressFloor?: number;
}): OffScreenLifeResolution | null {
  const deck = opts.deck && opts.deck.length > 0 ? opts.deck : DEFAULT_OFFSCREEN_LIFE_DECK;
  const stats: ActorLifeStats = {
    energy: clampNumber(opts.stats?.energy ?? DEFAULT_ACTOR_LIFE_STATS.energy, 0, 100),
    stress: clampNumber(opts.stats?.stress ?? DEFAULT_ACTOR_LIFE_STATS.stress, 0, 100),
    composure: clampNumber(opts.stats?.composure ?? DEFAULT_ACTOR_LIFE_STATS.composure, 0, 100),
    reputation: clampNumber(opts.stats?.reputation ?? DEFAULT_ACTOR_LIFE_STATS.reputation, 0, 100),
    wealth: clampNumber(opts.stats?.wealth ?? DEFAULT_ACTOR_LIFE_STATS.wealth, 0, 100),
  };
  const hx: HexacoVector = {
    honestyHumility: clampNumber(opts.hexaco?.honestyHumility ?? DEFAULT_HEXACO_VECTOR.honestyHumility, 0, 1),
    emotionality: clampNumber(opts.hexaco?.emotionality ?? DEFAULT_HEXACO_VECTOR.emotionality, 0, 1),
    extraversion: clampNumber(opts.hexaco?.extraversion ?? DEFAULT_HEXACO_VECTOR.extraversion, 0, 1),
    agreeableness: clampNumber(opts.hexaco?.agreeableness ?? DEFAULT_HEXACO_VECTOR.agreeableness, 0, 1),
    conscientiousness: clampNumber(opts.hexaco?.conscientiousness ?? DEFAULT_HEXACO_VECTOR.conscientiousness, 0, 1),
    openness: clampNumber(opts.hexaco?.openness ?? DEFAULT_HEXACO_VECTOR.openness, 0, 1),
  };
  const cooldownPolicy: FatiguePolicyConfig = {
    cooldownMs: opts.cardCooldownMs ?? 2 * 3_600_000,
    retireMinAppearances: 8,
    retireBelowScore: 0.2,
  };

  const eligible = deck.filter((card) => {
    const cleanId = card.id.trim();
    return (
      cleanId.length > 0 &&
      card.options.length > 0 &&
      cardMatchesStatGates(card, stats) &&
      isFatigueKeyAvailable(opts.fatigueLedger, `card:${cleanId}`, opts.clock, cooldownPolicy)
    );
  });
  if (eligible.length === 0) return null;

  const rng = createMulberry32Rng(seedFromString(`${opts.actor.id}|${opts.seedKey}|${opts.clock.nowMs}`));
  const totalWeight = eligible.reduce((acc, c) => acc + resolveCardWeight(c.weight), 0);
  let cursor = rng() * totalWeight;
  let pickedCard = eligible[eligible.length - 1];
  for (const card of eligible) {
    cursor -= resolveCardWeight(card.weight);
    if (cursor <= 0) {
      pickedCard = card;
      break;
    }
  }

  let pickedOption = pickedCard.options[0];
  let bestOptScore = Number.NEGATIVE_INFINITY;
  for (const opt of pickedCard.options) {
    const sc = scoreOptionForHexaco(opt, hx, rng());
    if (sc > bestOptScore) {
      bestOptScore = sc;
      pickedOption = opt;
    }
  }

  const nextStats: ActorLifeStats = { ...stats };
  if (pickedOption.statEffects) {
    for (const [k, delta] of Object.entries(pickedOption.statEffects) as Array<[ActorLifeStatKey, number]>) {
      if (typeof delta === 'number' && hasOwnKey(nextStats, k)) {
        nextStats[k] = Number(clampNumber(nextStats[k] + delta, 0, 100).toFixed(2));
      }
    }
  }

  const nextMood: PadMoodState = {
    pleasure: Number(
      clampNumber(opts.mood.pleasure + (pickedOption.moodEffects?.pleasure ?? 0), -1, 1).toFixed(3)
    ),
    arousal: Number(
      clampNumber(opts.mood.arousal + (pickedOption.moodEffects?.arousal ?? 0), -1, 1).toFixed(3)
    ),
    dominance: Number(
      clampNumber(opts.mood.dominance + (pickedOption.moodEffects?.dominance ?? 0), -1, 1).toFixed(3)
    ),
    updatedAtMs: opts.clock.nowMs,
  };

  const cleanPickedId = pickedCard.id.trim();
  const nextFatigueLedger = recordFatigueUsage(
    opts.fatigueLedger,
    { key: `card:${cleanPickedId}`, engagementScore: 0.6, label: pickedOption.outcomeHook },
    opts.clock,
    cooldownPolicy
  );

  const relationshipSignal: SocialRelationshipSignal | null =
    opts.coActorId && pickedOption.relationshipEvent
      ? {
          fromId: opts.actor.id,
          toId: opts.coActorId,
          event: pickedOption.relationshipEvent.event,
          intensity: pickedOption.relationshipEvent.intensity,
          reasonCode: `lifecard:${cleanPickedId}`,
        }
      : null;

  const privateMemory = opts.coActorId
    ? createDyadicPrivateMemory(
        {
          participantAId: opts.actor.id,
          participantBId: opts.coActorId,
          note: pickedOption.outcomeHook,
          revealStage: 'warm',
          ttlMs: 72 * 3_600_000,
        },
        opts.clock
      )
    : null;

  const leakFloor = opts.rumorLeakStressFloor ?? 48;
  const leakedRumor =
    pickedOption.rumorClaimOnLeak && nextStats.stress >= leakFloor
      ? createScopedRumor(
          {
            subject: opts.actor,
            originContextId: opts.originContextId,
            claim: pickedOption.rumorClaimOnLeak,
            ttlMs: 72 * 3_600_000,
          },
          opts.clock
        )
      : null;

  return {
    cardId: cleanPickedId,
    chosenOptionId: pickedOption.id,
    outcomeHook: pickedOption.outcomeHook,
    nextStats,
    nextMood,
    nextFatigueLedger,
    relationshipSignal,
    privateMemory,
    leakedRumor,
  };
}

// ============================================================================
// 2. Two-Horizon Self-Improving Narrative / Show Director Summit
// ============================================================================

export type NarrativeArcStage = 'seed' | 'escalation' | 'twist' | 'payoff';

export interface NarrativeArcTrack {
  arcId: string;
  title: string;
  stage: NarrativeArcStage;
  episodesInStage: number;
  catchUpSummary: string;
}

export interface BlockFeedbackSample {
  blockId: string;
  mechanicId: string;
  gagIdsUsed: ReadonlyArray<string>;
  /** Normalized retention / replay / reaction score in `[0, 1]`. */
  engagementScore: number;
  returningViewerRatio?: number;
  timestampMs: number;
}

export interface ActorToDirectorPostBlockNote {
  actorId: string;
  blockId: string;
  strongestBeat: string;
  partnerChemistryNote: string;
  tomorrowFollowUpPitch: string;
  timestampMs: number;
}

export interface DirectorToActorMemo {
  unitId: string;
  targetActorIds: ReadonlyArray<string>;
  cadenceDirective: string;
  straightFocusRatio: number; // clamped [0.65, 0.92]
  activeArcTitle: string;
  activeArcStage: NarrativeArcStage;
  returningCatchUpHook: string;
  promotedMechanicId: string | null;
  retiredGagIds: ReadonlyArray<string>;
  actorPitchIncorporated: string | null;
}

export interface TwoHorizonDirectorMandate {
  contextId: string;
  generatedAtMs: number;
  straightFocusRatio: number;
  promotedMechanics: string[];
  retiredGagIds: string[];
  updatedArcs: NarrativeArcTrack[];
  nextFatigueLedger: FatigueEntry[];
  memosByUnitId: Record<string, DirectorToActorMemo>;
}

const ARC_STAGE_ORDER: ReadonlyArray<NarrativeArcStage> = [
  'seed',
  'escalation',
  'twist',
  'payoff',
];

/**
 * Increments `arc.episodesInStage` by one and advances `arc.stage` one step along
 * `seed -> escalation -> twist -> payoff` (wrapping from `'payoff'` back to `'seed'`
 * with `episodesInStage = 0`) once `episodesInStage + 1 >= advanceThresholdEpisodes`.
 */
export function stepNarrativeArcTrack(
  arc: NarrativeArcTrack,
  advanceThresholdEpisodes = 2
): NarrativeArcTrack {
  const nextCount = arc.episodesInStage + 1;
  if (nextCount < Math.max(1, advanceThresholdEpisodes)) {
    return { ...arc, episodesInStage: nextCount };
  }
  const idx = ARC_STAGE_ORDER.indexOf(arc.stage);
  const nextStage = ARC_STAGE_ORDER[(idx + 1) % ARC_STAGE_ORDER.length];
  return {
    ...arc,
    stage: nextStage,
    episodesInStage: 0,
  };
}

/**
 * Runs the Two-Horizon (`Intraday/Session` x `7d/Campaign`) self-improving summit:
 * - Updates `FatigueLedger` idempotently per `(gagId, blockId)` from `recentFeedback`,
 *   retiring fatigued gags/tropes (`appearances >= 4 && scoreEma < 0.35`) without double-counting
 *   overlapping rolling feedback windows
 * - Promotes highest-scoring mechanics (`avgScore >= 0.58`)
 * - Advances multi-day narrative arcs (`seed -> escalation -> twist -> payoff`) with catch-up framing
 * - Folds actor `tomorrowFollowUpPitch` notes back into per-unit `DirectorToActorMemo` briefings
 */
export function conveneTwoHorizonDirectorSummit(input: {
  contextId: string;
  units: ReadonlyArray<{ unitId: string; actorIds: ReadonlyArray<string>; baseStraightRatio?: number }>;
  arcs: ReadonlyArray<NarrativeArcTrack>;
  recentFeedback: ReadonlyArray<BlockFeedbackSample>;
  actorNotes?: ReadonlyArray<ActorToDirectorPostBlockNote>;
  fatigueLedger: ReadonlyArray<FatigueEntry>;
  advanceArcs?: boolean;
  clock: SimulationClock;
}): TwoHorizonDirectorMandate {
  let ledger = [...input.fatigueLedger];
  const mechanicScores = new Map<string, { sum: number; count: number }>();

  const sortedFeedback = [...input.recentFeedback].sort(
    (a, b) => (Number.isFinite(a.timestampMs) ? a.timestampMs : 0) - (Number.isFinite(b.timestampMs) ? b.timestampMs : 0)
  );

  for (const sample of sortedFeedback) {
    const score = clampNumber(sample.engagementScore, 0, 1);
    const cur = mechanicScores.get(sample.mechanicId) ?? { sum: 0, count: 0 };
    mechanicScores.set(sample.mechanicId, { sum: cur.sum + score, count: cur.count + 1 });

    const uniqueGags = new Set(
      sample.gagIdsUsed.map((g) => g.trim()).filter((g) => g.length > 0)
    );
    for (const gagId of uniqueGags) {
      ledger = recordFatigueUsage(
        ledger,
        { key: gagId, engagementScore: score, blockId: sample.blockId },
        { nowMs: sample.timestampMs },
        { retireMinAppearances: 4, retireBelowScore: 0.35 }
      );
    }
  }

  const retiredGagIds = listRetiredFatigueKeys(ledger, input.clock);

  const promotedMechanics = Array.from(mechanicScores.entries())
    .map(([id, agg]) => ({ id, avg: agg.sum / Math.max(1, agg.count) }))
    .filter((m) => m.avg >= 0.58)
    .sort((a, b) => b.avg - a.avg)
    .map((m) => m.id);

  const updatedArcs =
    input.arcs.length > 0
      ? input.arcs.map((a) => (input.advanceArcs ? stepNarrativeArcTrack(a) : { ...a }))
      : [
          {
            arcId: `${input.contextId}-default-arc`,
            title: 'Ongoing Desk & World Continuity',
            stage: 'seed' as const,
            episodesInStage: 1,
            catchUpSummary: 'Baseline positions established; watching for first confirmation or reversal.',
          },
        ];

  const avgEngagement =
    input.recentFeedback.length > 0
      ? input.recentFeedback.reduce((s, f) => s + clampNumber(f.engagementScore, 0, 1), 0) /
        input.recentFeedback.length
      : 0.55;
  const globalStraightRatio = Number(
    clampNumber(0.8 - (avgEngagement - 0.5) * 0.1, 0.65, 0.92).toFixed(2)
  );

  const memosByUnitId: Record<string, DirectorToActorMemo> = {};
  for (let i = 0; i < input.units.length; i += 1) {
    const unit = input.units[i];
    const arc = updatedArcs[i % updatedArcs.length];
    const matchingNote = (input.actorNotes ?? [])
      .slice()
      .reverse()
      .find((n) => unit.actorIds.includes(n.actorId));
    const straightFocusRatio = Number(
      clampNumber(unit.baseStraightRatio ?? globalStraightRatio, 0.65, 0.92).toFixed(2)
    );

    setOwnRecordProperty(memosByUnitId, unit.unitId, {
      unitId: unit.unitId,
      targetActorIds: [...unit.actorIds],
      cadenceDirective:
        arc.stage === 'payoff'
          ? 'Close open receipts decisively; keep rebuttals clipped and factual.'
          : arc.stage === 'twist'
            ? 'Surface the counter-thesis early and challenge consensus assumptions.'
            : 'Lead straight with verified facts; earn wry beats through specific callbacks.',
      straightFocusRatio,
      activeArcTitle: arc.title,
      activeArcStage: arc.stage,
      returningCatchUpHook: arc.catchUpSummary,
      promotedMechanicId: promotedMechanics[0] ?? null,
      retiredGagIds,
      actorPitchIncorporated: matchingNote ? matchingNote.tomorrowFollowUpPitch.slice(0, 140) : null,
    });
  }

  return {
    contextId: input.contextId,
    generatedAtMs: input.clock.nowMs,
    straightFocusRatio: globalStraightRatio,
    promotedMechanics,
    retiredGagIds,
    updatedArcs,
    nextFatigueLedger: ledger,
    memosByUnitId,
  };
}

// ============================================================================
// 3. Generic JSON-Serializable Mechanic Blueprint Segment Interpreter
// ============================================================================

export interface MechanicBlueprintSpec<TSegment extends string = string> {
  id: string;
  segments: ReadonlyArray<TSegment>;
  maxWordsPerLine: number;
  interruptProbability: number;
  bargeWindowSegment?: TSegment | null;
}

export interface MechanicBlueprintCursor<TSegment extends string = string> {
  blueprintId: string;
  segmentIndex: number;
  currentSegment: TSegment;
  isBargeWindow: boolean;
  completedCycles: number;
}

/**
 * Deterministically initializes (`prev == null` or blueprint change) or steps a cursor
 * through `spec.segments`, wrapping to index `0` and incrementing `completedCycles` after
 * the final segment and flagging `isBargeWindow` when `currentSegment === spec.bargeWindowSegment`.
 */
export function advanceMechanicBlueprint<TSegment extends string>(
  spec: MechanicBlueprintSpec<TSegment>,
  prev?: MechanicBlueprintCursor<TSegment> | null
): MechanicBlueprintCursor<TSegment> {
  if (spec.segments.length === 0) {
    throw new Error(`MechanicBlueprintSpec "${spec.id}" must define at least one segment`);
  }
  if (
    !prev ||
    prev.blueprintId !== spec.id ||
    !Number.isInteger(prev.segmentIndex) ||
    prev.segmentIndex < 0
  ) {
    const first = spec.segments[0];
    return {
      blueprintId: spec.id,
      segmentIndex: 0,
      currentSegment: first,
      isBargeWindow: spec.bargeWindowSegment === first,
      completedCycles: 0,
    };
  }
  const nextRaw = prev.segmentIndex + 1;
  const wrapped = nextRaw >= spec.segments.length;
  const segmentIndex = wrapped ? 0 : nextRaw;
  const currentSegment = spec.segments[segmentIndex];
  return {
    blueprintId: spec.id,
    segmentIndex,
    currentSegment,
    isBargeWindow: spec.bargeWindowSegment === currentSegment,
    completedCycles: prev.completedCycles + (wrapped ? 1 : 0),
  };
}
