/**
 * @fileoverview Per-actor cognitive & relational mind reducers:
 * - Configurable relationship axis profiles (`professional` 5D vs `companion` 7D)
 * - Cross-dimensional trust/affection/tension cascades + 3x boundary-violation asymmetry
 * - Hysteresis `RelationshipStage` (`strained | guarded | neutral | warm | trusted`)
 * - 3D PAD `MoodEngine` -> named mood region + spoken writing physics
 * - 3-cap bounded HEXACO persona drift (`beat`, `day`, `lifetime` from authored baseline)
 * - 3-tier Epistemic Memory Ledger (`KNOWS` witnessed canon, `PRIVATE` dyadic secrets,
 *   `RUMORS` decaying unreliable hearsay that hard-rejects `realm: 'real'` subjects)
 * - `BackstoryTierResolver` progressive secret unlocking (`0..3` + stress/arousal leak)
 *
 * @module agentos/cognition/social-simulation/mind
 */

import {
  applyHalfLifeDecay,
  clampNumber,
  computeBracketedDecayFactor,
  deterministicHexHash,
  evaluateHysteresisBand,
  hasOwnKey,
  type HysteresisBandSpec,
  type SimulationClock,
  type SimulationEntityRef,
} from './kernel.js';

// ============================================================================
// 1. HEXACO Personality & 3-Cap Bounded Persona Drift
// ============================================================================

/**
 * Six-factor HEXACO personality trait vector with each dimension normalized to `[0, 1]`
 * (`0` = low pole, `0.5` = population midpoint, `1` = high pole).
 */
export interface HexacoVector {
  /** Sincerity, fairness, greed-avoidance, modesty in `[0, 1]`. */
  honestyHumility: number;
  /** Fearfulness, anxiety, dependence, sentimentality in `[0, 1]`. */
  emotionality: number;
  /** Social self-esteem, social boldness, sociability, liveliness in `[0, 1]`. */
  extraversion: number;
  /** Forgiveness, gentleness, flexibility, patience in `[0, 1]`. */
  agreeableness: number;
  /** Organization, diligence, perfectionism, prudence in `[0, 1]`. */
  conscientiousness: number;
  /** Aesthetic appreciation, inquisitiveness, creativity, unconventionality in `[0, 1]`. */
  openness: number;
}

export type HexacoAxisKey = keyof HexacoVector;

export const HEXACO_AXIS_KEYS: ReadonlyArray<HexacoAxisKey> = [
  'honestyHumility',
  'emotionality',
  'extraversion',
  'agreeableness',
  'conscientiousness',
  'openness',
];

/** Balanced default `[0, 1]` HEXACO baseline used when partial trait overrides omit axes. */
export const DEFAULT_HEXACO_VECTOR: HexacoVector = {
  honestyHumility: 0.6,
  emotionality: 0.45,
  extraversion: 0.58,
  agreeableness: 0.48,
  conscientiousness: 0.65,
  openness: 0.62,
};

export interface HexacoDriftCaps {
  /** Maximum cumulative trait delta per axis in a single beat/turn call (default `0.05`). */
  maxPerBeat: number;
  /** Maximum cumulative trait delta per axis within one 24h day/session window (default `0.10`). */
  maxPerDay: number;
  /** Maximum lifetime excursion from `authoredBaseline` in `[0, 1]` units (default `0.20`). */
  maxLifetimeFromBaseline: number;
  /** Noise floor below which tiny proposals are ignored (default `0.004`). */
  noiseFloor: number;
}

export const DEFAULT_HEXACO_DRIFT_CAPS: HexacoDriftCaps = {
  maxPerBeat: 0.05,
  maxPerDay: 0.1,
  maxLifetimeFromBaseline: 0.2,
  noiseFloor: 0.004,
};

export interface HexacoDriftState {
  authoredBaseline: HexacoVector;
  current: HexacoVector;
  dayWindowStartMs: number;
  dayAccumulatedAbs: Record<HexacoAxisKey, number>;
  updatedAtMs: number;
}

export interface HexacoDriftProposal {
  axis: HexacoAxisKey;
  delta: number;
  reasonCode: string;
}

const DAY_MS = 24 * 3_600_000;

export function createInitialHexacoDriftState(
  baseline: Partial<HexacoVector> | undefined,
  clock: SimulationClock
): HexacoDriftState {
  const authored: HexacoVector = {
    honestyHumility: clampNumber(baseline?.honestyHumility ?? DEFAULT_HEXACO_VECTOR.honestyHumility, 0, 1),
    emotionality: clampNumber(baseline?.emotionality ?? DEFAULT_HEXACO_VECTOR.emotionality, 0, 1),
    extraversion: clampNumber(baseline?.extraversion ?? DEFAULT_HEXACO_VECTOR.extraversion, 0, 1),
    agreeableness: clampNumber(baseline?.agreeableness ?? DEFAULT_HEXACO_VECTOR.agreeableness, 0, 1),
    conscientiousness: clampNumber(baseline?.conscientiousness ?? DEFAULT_HEXACO_VECTOR.conscientiousness, 0, 1),
    openness: clampNumber(baseline?.openness ?? DEFAULT_HEXACO_VECTOR.openness, 0, 1),
  };
  return {
    authoredBaseline: authored,
    current: { ...authored },
    dayWindowStartMs: clock.nowMs,
    dayAccumulatedAbs: {
      honestyHumility: 0,
      emotionality: 0,
      extraversion: 0,
      agreeableness: 0,
      conscientiousness: 0,
      openness: 0,
    },
    updatedAtMs: clock.nowMs,
  };
}

/**
 * Applies bounded HEXACO persona drift with 3-horizon caps (`perBeat`, `perDay`, `lifetime`),
 * tracking cumulative per-axis movement within the beat batch as well as across the 24h window.
 */
export function applyBoundedHexacoDrift(
  state: HexacoDriftState,
  proposals: ReadonlyArray<HexacoDriftProposal>,
  clock: SimulationClock,
  caps: Partial<HexacoDriftCaps> = {}
): { state: HexacoDriftState; applied: Array<{ axis: HexacoAxisKey; appliedDelta: number; reasonCode: string }> } {
  const cfg: HexacoDriftCaps = {
    maxPerBeat:
      typeof caps.maxPerBeat === 'number' && Number.isFinite(caps.maxPerBeat)
        ? Math.max(0, caps.maxPerBeat)
        : DEFAULT_HEXACO_DRIFT_CAPS.maxPerBeat,
    maxPerDay:
      typeof caps.maxPerDay === 'number' && Number.isFinite(caps.maxPerDay)
        ? Math.max(0, caps.maxPerDay)
        : DEFAULT_HEXACO_DRIFT_CAPS.maxPerDay,
    maxLifetimeFromBaseline:
      typeof caps.maxLifetimeFromBaseline === 'number' && Number.isFinite(caps.maxLifetimeFromBaseline)
        ? Math.max(0, caps.maxLifetimeFromBaseline)
        : DEFAULT_HEXACO_DRIFT_CAPS.maxLifetimeFromBaseline,
    noiseFloor:
      typeof caps.noiseFloor === 'number' && Number.isFinite(caps.noiseFloor)
        ? Math.max(0, caps.noiseFloor)
        : DEFAULT_HEXACO_DRIFT_CAPS.noiseFloor,
  };
  const resetDay = clock.nowMs - state.dayWindowStartMs >= DAY_MS;
  const dayAccum: Record<HexacoAxisKey, number> = resetDay
    ? {
        honestyHumility: 0,
        emotionality: 0,
        extraversion: 0,
        agreeableness: 0,
        conscientiousness: 0,
        openness: 0,
      }
    : { ...state.dayAccumulatedAbs };

  const beatAccum: Record<HexacoAxisKey, number> = {
    honestyHumility: 0,
    emotionality: 0,
    extraversion: 0,
    agreeableness: 0,
    conscientiousness: 0,
    openness: 0,
  };

  const nextCurrent: HexacoVector = { ...state.current };
  const applied: Array<{ axis: HexacoAxisKey; appliedDelta: number; reasonCode: string }> = [];

  for (const prop of proposals) {
    if (!hasOwnKey(nextCurrent, prop.axis)) continue;
    if (!Number.isFinite(prop.delta) || Math.abs(prop.delta) < cfg.noiseFloor) continue;

    const sign = prop.delta >= 0 ? 1 : -1;
    const remainingBeat = Math.max(0, cfg.maxPerBeat - beatAccum[prop.axis]);
    const beatCapped = Math.min(Math.abs(prop.delta), remainingBeat);
    const remainingDay = Math.max(0, cfg.maxPerDay - dayAccum[prop.axis]);
    const dayCapped = Math.min(beatCapped, remainingDay);
    if (dayCapped < cfg.noiseFloor) continue;

    const baseVal = state.authoredBaseline[prop.axis];
    const minAllowed = clampNumber(baseVal - cfg.maxLifetimeFromBaseline, 0, 1);
    const maxAllowed = clampNumber(baseVal + cfg.maxLifetimeFromBaseline, 0, 1);
    const prevVal = nextCurrent[prop.axis];
    const candidateVal = clampNumber(prevVal + sign * dayCapped, minAllowed, maxAllowed);
    const actualDelta = Number((candidateVal - prevVal).toFixed(4));
    if (Math.abs(actualDelta) < cfg.noiseFloor) continue;

    nextCurrent[prop.axis] = Number(candidateVal.toFixed(4));
    beatAccum[prop.axis] = Number((beatAccum[prop.axis] + Math.abs(actualDelta)).toFixed(4));
    dayAccum[prop.axis] = Number((dayAccum[prop.axis] + Math.abs(actualDelta)).toFixed(4));
    applied.push({
      axis: prop.axis,
      appliedDelta: actualDelta,
      reasonCode: prop.reasonCode.slice(0, 64),
    });
  }

  return {
    state: {
      authoredBaseline: state.authoredBaseline,
      current: nextCurrent,
      dayWindowStartMs: resetDay ? clock.nowMs : state.dayWindowStartMs,
      dayAccumulatedAbs: dayAccum,
      updatedAtMs: clock.nowMs,
    },
    applied,
  };
}

// ============================================================================
// 2. Configurable Relationship Axis Profiles, Cascades & Hysteresis Stages
// ============================================================================

/**
 * `'professional'` omits romance/attraction axes (safe for newsrooms, analysts, co-hosts);
 * `'companion'` enables full 7D axes including `attraction` and derived `intimacy`.
 */
export type RelationshipAxisProfile = 'professional' | 'companion';

export type SocialRelationshipStage = 'strained' | 'guarded' | 'neutral' | 'warm' | 'trusted';

/** Monotonic numeric rank (`0` = `'strained'` .. `4` = `'trusted'`) for stage comparisons. */
export const SOCIAL_RELATIONSHIP_STAGE_RANK: Readonly<Record<SocialRelationshipStage, number>> = {
  strained: 0,
  guarded: 1,
  neutral: 2,
  warm: 3,
  trusted: 4,
};

export type SocialCounterpartyKind = 'user' | 'agent' | 'audience';

/**
 * Directional dyadic relationship state between two actors or an actor and a user/audience.
 * Primary axes (`trust`, `respect`, `affection`, `tension`, `attachment`, plus optional
 * `attraction` / `intimacy` in `'companion'` mode) live in `[0, 100]`, whereas `affinity`
 * is a signed net disposition score in `[-100, 100]`.
 */
export interface SocialRelationshipState {
  profile: RelationshipAxisProfile;
  counterpartyKind: SocialCounterpartyKind;
  /** Confidence in the counterparty's reliability and honesty in `[0, 100]`. */
  trust: number;
  /** Regard for the counterparty's competence and judgement in `[0, 100]`. */
  respect: number;
  /** Warmth / camaraderie toward the counterparty in `[0, 100]`. */
  affection: number;
  /** Active interpersonal friction in `[0, 100]` (decays toward `8` with ~6h tau). */
  tension: number;
  /** Shared history / investment bond strength in `[0, 100]`. */
  attachment: number;
  /** Romantic/magnetic pull in `[0, 100]`, or `null` when `profile === 'professional'`. */
  attraction: number | null;
  /** Derived `0.40*trust + 0.35*affection + 0.25*respect` in `[0, 100]`, or `null` in `'professional'` mode. */
  intimacy: number | null;
  /** Signed directional net disposition in `[-100, 100]` (`< 0` adversarial, `> 0` favorable). */
  affinity: number;
  stage: SocialRelationshipStage;
  interactionCount: number;
  updatedAtMs: number;
}

export type SocialInteractionEventKind =
  | 'agree'
  | 'playful-disagree'
  | 'respectful-disagree'
  | 'roast-landed'
  | 'roast-missed'
  | 'interrupted'
  | 'conceded'
  | 'callback-honored'
  | 'defended-ally'
  | 'vulnerability-shared'
  | 'boundary-crossed';

export interface SocialRelationshipSignal {
  fromId: string;
  toId: string;
  event: SocialInteractionEventKind;
  intensity: number; // 0..1
  reasonCode?: string;
}

const TENSION_HALF_LIFE_MS = Math.round(6 * 3_600_000 * Math.LN2);

const RELATIONSHIP_STAGE_BANDS: ReadonlyArray<HysteresisBandSpec<SocialRelationshipStage>> = [
  { band: 'strained', enterAt: 0, exitBelow: 0 },
  { band: 'guarded', enterAt: 28, exitBelow: 25 },
  { band: 'neutral', enterAt: 44, exitBelow: 41 },
  { band: 'warm', enterAt: 64, exitBelow: 61 },
  { band: 'trusted', enterAt: 80, exitBelow: 77 },
];

/**
 * Computes the `[0, 100]` composite bond score driving `SocialRelationshipStage` hysteresis:
 * `0.42 * trust + 0.33 * respect + 0.25 * affection - 0.28 * tension`.
 *
 * Stage upward/downward (`enterAt` / `exitBelow`) thresholds:
 * - `'strained'`: `< 28`
 * - `'guarded'`: enter `28`, exit below `25`
 * - `'neutral'`: enter `44`, exit below `41`
 * - `'warm'`: enter `64`, exit below `61`
 * - `'trusted'`: enter `80`, exit below `77`
 */
export function computeCompositeBondScore(
  state: Pick<SocialRelationshipState, 'trust' | 'respect' | 'affection' | 'tension'>
): number {
  const positive = state.trust * 0.42 + state.respect * 0.33 + state.affection * 0.25;
  return clampNumber(Number((positive - state.tension * 0.28).toFixed(2)), 0, 100);
}

export function computeCompanionIntimacy(
  state: Pick<SocialRelationshipState, 'trust' | 'affection' | 'respect'>
): number {
  return clampNumber(
    Number((state.trust * 0.4 + state.affection * 0.35 + state.respect * 0.25).toFixed(2)),
    0,
    100
  );
}

/**
 * Initializes a `SocialRelationshipState` at `clock.nowMs` (defaulting to `'professional'` 5D
 * profile with neutral working baselines: `trust=54, respect=60, affection=48, tension=20,
 * attachment=42, affinity=+16`), clamping any caller overrides to their valid ranges.
 */
export function createInitialSocialRelationship(
  clock: SimulationClock,
  opts?: {
    profile?: RelationshipAxisProfile;
    counterpartyKind?: SocialCounterpartyKind;
    overrides?: Partial<
      Pick<
        SocialRelationshipState,
        'trust' | 'respect' | 'affection' | 'tension' | 'attachment' | 'attraction' | 'affinity'
      >
    >;
  }
): SocialRelationshipState {
  const profile = opts?.profile ?? 'professional';
  const trust = clampNumber(opts?.overrides?.trust ?? 54, 0, 100);
  const respect = clampNumber(opts?.overrides?.respect ?? 60, 0, 100);
  const affection = clampNumber(opts?.overrides?.affection ?? 48, 0, 100);
  const tension = clampNumber(opts?.overrides?.tension ?? 20, 0, 100);
  const attachment = clampNumber(opts?.overrides?.attachment ?? 42, 0, 100);
  const affinity = clampNumber(opts?.overrides?.affinity ?? 16, -100, 100);
  const attraction =
    profile === 'companion' ? clampNumber(opts?.overrides?.attraction ?? 25, 0, 100) : null;
  const intimacy =
    profile === 'companion' ? computeCompanionIntimacy({ trust, affection, respect }) : null;
  const composite = computeCompositeBondScore({ trust, respect, affection, tension });
  const stage = evaluateHysteresisBand(composite, undefined, RELATIONSHIP_STAGE_BANDS);

  return {
    profile,
    counterpartyKind: opts?.counterpartyKind ?? 'agent',
    trust,
    respect,
    affection,
    tension,
    attachment,
    attraction,
    intimacy,
    affinity,
    stage,
    interactionCount: 0,
    updatedAtMs: clock.nowMs,
  };
}

/**
 * Lazy exponential tension cooling toward baseline `8` on read without background intervals.
 * Preserves full floating-point precision so frequent short-interval reads decay identically
 * to a single long-interval read over the same total elapsed duration.
 */
export function coolSocialTensionOnRead(
  state: SocialRelationshipState,
  clock: SimulationClock
): SocialRelationshipState {
  const elapsedMs = Math.max(0, clock.nowMs - state.updatedAtMs);
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0 || state.tension <= 8) return { ...state };
  const cooledTension = clampNumber(
    applyHalfLifeDecay(state.tension, 8, elapsedMs, TENSION_HALF_LIFE_MS),
    0,
    100
  );
  const composite = computeCompositeBondScore({ ...state, tension: cooledTension });
  const stage = evaluateHysteresisBand(composite, state.stage, RELATIONSHIP_STAGE_BANDS);
  return {
    ...state,
    tension: cooledTension,
    stage,
    updatedAtMs: clock.nowMs,
  };
}

/**
 * Pure relational transition reducer combining 7D cascades, 3x asymmetric boundary-violation
 * respect loss, and hysteresis `SocialRelationshipStage` classification.
 */
export function applySocialRelationshipSignal(
  prev: SocialRelationshipState,
  signal: SocialRelationshipSignal,
  clock: SimulationClock
): SocialRelationshipState {
  const cur = coolSocialTensionOnRead(prev, clock);
  const k = clampNumber(signal.intensity, 0, 1);

  let trustDelta = 0;
  let respectDelta = 0;
  let affectionDelta = 0;
  let tensionDelta = 0;
  let attachmentDelta = 0;
  let affinityDelta = 0;

  switch (signal.event) {
    case 'agree':
      trustDelta = 2.8 * k;
      respectDelta = 2.0 * k;
      affectionDelta = 1.8 * k;
      tensionDelta = -2.2 * k;
      affinityDelta = 2.8 * k;
      break;
    case 'playful-disagree':
      affectionDelta = 1.5 * k;
      respectDelta = 1.5 * k;
      tensionDelta = 1.0 * k;
      affinityDelta = 1.5 * k;
      break;
    case 'respectful-disagree':
      respectDelta = 3.5 * k;
      trustDelta = 1.0 * k;
      tensionDelta = 2.0 * k;
      affinityDelta = 1.0 * k;
      break;
    case 'roast-landed':
      respectDelta = 2.5 * k;
      affectionDelta = 2.0 * k;
      tensionDelta = 1.5 * k;
      affinityDelta = 2.4 * k;
      break;
    case 'roast-missed':
      tensionDelta = 5.5 * k;
      respectDelta = -3.0 * k;
      affectionDelta = -1.5 * k;
      affinityDelta = -3.5 * k;
      break;
    case 'interrupted':
      tensionDelta = 4.0 * k;
      respectDelta = -1.2 * k;
      break;
    case 'conceded':
      trustDelta = 4.5 * k;
      respectDelta = 4.0 * k;
      tensionDelta = -4.0 * k;
      affinityDelta = 4.0 * k;
      break;
    case 'callback-honored':
      attachmentDelta = 4.0 * k;
      affectionDelta = 3.0 * k;
      trustDelta = 2.5 * k;
      affinityDelta = 3.5 * k;
      break;
    case 'defended-ally':
      trustDelta = 5.5 * k;
      affectionDelta = 5.0 * k;
      attachmentDelta = 3.5 * k;
      tensionDelta = -3.0 * k;
      affinityDelta = 5.5 * k;
      break;
    case 'vulnerability-shared':
      trustDelta = 3.5 * k;
      affectionDelta = 3.5 * k;
      attachmentDelta = 3.0 * k;
      tensionDelta = -1.5 * k;
      affinityDelta = 3.2 * k;
      break;
    case 'boundary-crossed':
      // Asymmetric 3x respect penalty: one crossed line triggers a multi-day repair arc
      trustDelta = -9.0 * k;
      respectDelta = -10.5 * k;
      affectionDelta = -5.0 * k;
      tensionDelta = 13.0 * k;
      affinityDelta = -11.0 * k;
      break;
  }

  const nextTrust = clampNumber(cur.trust + trustDelta, 0, 100);
  // Cross-dimensional cascades: positive trust when >60 lifts affection (0.3x); negative trust spikes tension (0.5x)
  if (trustDelta > 0 && nextTrust > 60) {
    affectionDelta += trustDelta * 0.3;
  }
  if (trustDelta < 0) {
    tensionDelta += Math.abs(trustDelta) * 0.5;
  }

  const trust = Number(nextTrust.toFixed(2));
  const respect = Number(clampNumber(cur.respect + respectDelta, 0, 100).toFixed(2));
  const affection = Number(clampNumber(cur.affection + affectionDelta, 0, 100).toFixed(2));
  const tension = clampNumber(cur.tension + tensionDelta, 0, 100);
  const attachment = Number(clampNumber(cur.attachment + attachmentDelta, 0, 100).toFixed(2));
  const affinity = Number(clampNumber(cur.affinity + affinityDelta, -100, 100).toFixed(2));
  const intimacy =
    cur.profile === 'companion' ? computeCompanionIntimacy({ trust, affection, respect }) : null;
  const composite = computeCompositeBondScore({ trust, respect, affection, tension });
  const stage = evaluateHysteresisBand(composite, cur.stage, RELATIONSHIP_STAGE_BANDS);

  return {
    ...cur,
    trust,
    respect,
    affection,
    tension,
    attachment,
    intimacy,
    affinity,
    stage,
    interactionCount: cur.interactionCount + 1,
    updatedAtMs: clock.nowMs,
  };
}

// ============================================================================
// 3. 3D PAD MoodEngine -> Named Mood Region & Spoken Writing Physics
// ============================================================================

export interface PadMoodState {
  pleasure: number; // -1..1
  arousal: number; // -1..1
  dominance: number; // -1..1
  updatedAtMs: number;
}

export type SpokenDeliveryStyle =
  | 'flat'
  | 'dry'
  | 'warm'
  | 'clipped'
  | 'incredulous'
  | 'deadpan';

export type PadMoodRegion =
  | 'excited'
  | 'warm'
  | 'composed'
  | 'dry'
  | 'clipped'
  | 'incredulous'
  | 'strained'
  | 'deadpan';

export interface SpokenWritingPhysics {
  region: PadMoodRegion;
  maxWordsPerTurn: number;
  cutInProbability: number;
  interruptBias: number;
  preferredDelivery: SpokenDeliveryStyle;
}

export function decayPadMoodToBaseline(
  mood: PadMoodState,
  clock: SimulationClock,
  baseline: Pick<PadMoodState, 'pleasure' | 'arousal' | 'dominance'> = {
    pleasure: 0.1,
    arousal: 0,
    dominance: 0.05,
  }
): PadMoodState {
  const elapsedMs = Math.max(0, clock.nowMs - mood.updatedAtMs);
  const factor = computeBracketedDecayFactor(elapsedMs);
  if (factor <= 0) return { ...mood };
  return {
    pleasure: Number(
      clampNumber(mood.pleasure + (baseline.pleasure - mood.pleasure) * factor, -1, 1).toFixed(3)
    ),
    arousal: Number(
      clampNumber(mood.arousal + (baseline.arousal - mood.arousal) * factor, -1, 1).toFixed(3)
    ),
    dominance: Number(
      clampNumber(mood.dominance + (baseline.dominance - mood.dominance) * factor, -1, 1).toFixed(3)
    ),
    updatedAtMs: clock.nowMs,
  };
}

export function classifyPadMoodRegion(
  pad: Pick<PadMoodState, 'pleasure' | 'arousal' | 'dominance'>
): PadMoodRegion {
  const p = clampNumber(pad.pleasure, -1, 1);
  const a = clampNumber(pad.arousal, -1, 1);
  const d = clampNumber(pad.dominance, -1, 1);

  if (a > 0.45 && p >= 0.25) return 'excited';
  if (a > 0.45 && p < -0.15 && d >= 0) return 'clipped';
  if (a > 0.45 && d < 0) return 'incredulous';
  if (p < -0.35) return 'strained';
  if (p >= 0.35) return 'warm';
  if (a < -0.3 && Math.abs(p) < 0.25) return 'deadpan';
  if (d >= 0.25) return 'composed';
  return 'dry';
}

export function deriveSpokenWritingPhysics(
  pad: Pick<PadMoodState, 'pleasure' | 'arousal' | 'dominance'>
): SpokenWritingPhysics {
  const p = clampNumber(pad.pleasure, -1, 1);
  const a = clampNumber(pad.arousal, -1, 1);
  const d = clampNumber(pad.dominance, -1, 1);
  const normA = (a + 1) * 0.5;
  const normD = (d + 1) * 0.5;

  const maxWordsPerTurn = Math.round(28 - normA * 14);
  const cutInProbability = Number(
    clampNumber(0.12 + normA * 0.42 + normD * 0.18, 0.05, 0.75).toFixed(2)
  );
  const interruptBias = Number(clampNumber(0.15 + normD * 0.55, 0.1, 0.85).toFixed(2));
  const region = classifyPadMoodRegion(pad);

  let preferredDelivery: SpokenDeliveryStyle = 'dry';
  if (region === 'clipped') preferredDelivery = 'clipped';
  else if (region === 'incredulous') preferredDelivery = 'incredulous';
  else if (region === 'warm' || region === 'excited') preferredDelivery = 'warm';
  else if (region === 'deadpan') preferredDelivery = 'deadpan';
  else if (p < -0.35) preferredDelivery = 'flat';

  return {
    region,
    maxWordsPerTurn,
    cutInProbability,
    interruptBias,
    preferredDelivery,
  };
}

// ============================================================================
// 4. 3-Tier Epistemic Memory Scoping (KNOWS / PRIVATE / RUMORS) + Realm Gate
// ============================================================================

export type EpistemicTier = 'KNOWS' | 'PRIVATE' | 'RUMOR';

export interface EpistemicFact {
  id: string;
  tier: 'KNOWS';
  claim: string;
  /** Mandatory primary source URL when `subject.realm === 'real'`. */
  sourceUrl?: string;
  /**
   * True only when a trusted caller verified that `sourceUrl` substantiates `claim`
   * (or for in-world `'fictional' | 'cast'` canon). URL-only `'real'` facts remain `false`
   * until `sourceVerified: true` is supplied so prompts do not label unchecked claims verified.
   */
  sourceVerified: boolean;
  subject?: SimulationEntityRef;
  witnessedByIds: string[];
  createdAtMs: number;
}

export interface DyadicPrivateMemory {
  id: string;
  tier: 'PRIVATE';
  participantAId: string;
  participantBId: string;
  note: string;
  /** Minimum relationship stage or stress leak needed before hinting publicly. */
  revealStage: SocialRelationshipStage;
  createdAtMs: number;
  expiresAtMs?: number;
}

export interface ScopedRumor {
  id: string;
  tier: 'RUMOR';
  /** Restricted strictly to `'fictional'` or `'cast'` entities — NEVER `'real'`. */
  subjectId: string;
  subjectRealm: 'fictional' | 'cast';
  originContextId: string;
  knownByContextIds: string[];
  claim: string;
  createdAtMs: number;
  expiresAtMs: number;
}

/**
 * Records a `KNOWS` epistemic fact. Rejects facts about `realm: 'real'` subjects unless
 * backed by an `http(s)://` `sourceUrl`, and tracks `sourceVerified` separately so
 * URL-only real-subject claims are not treated as claim-verified canon unless a trusted
 * caller attests `sourceVerified: true`.
 */
function isNonRealRealm(realm: unknown): realm is 'fictional' | 'cast' {
  return realm === 'fictional' || realm === 'cast';
}

export function createEpistemicFact(
  input: {
    claim: string;
    sourceUrl?: string;
    sourceVerified?: boolean;
    subject?: SimulationEntityRef;
    witnessedByIds?: ReadonlyArray<string>;
  },
  clock: SimulationClock
): EpistemicFact | null {
  const cleanClaim = input.claim.trim().replace(/\s+/g, ' ').slice(0, 280);
  if (!cleanClaim) return null;
  const treatsAsReal = input.subject !== undefined && !isNonRealRealm(input.subject.realm);
  if (treatsAsReal) {
    if (!input.sourceUrl || !/^https?:\/\/[^\s/$.?#]\S*$/i.test(input.sourceUrl.trim())) {
      return null;
    }
  }
  const sourceVerified = treatsAsReal
    ? input.sourceVerified === true
    : input.sourceVerified !== false;
  const id = `fact-${deterministicHexHash(`${cleanClaim}|${input.sourceUrl ?? ''}`).slice(0, 10)}`;
  return {
    id,
    tier: 'KNOWS',
    claim: cleanClaim,
    sourceUrl: input.sourceUrl?.trim(),
    sourceVerified,
    subject: input.subject,
    witnessedByIds: [...(input.witnessedByIds ?? [])],
    createdAtMs: clock.nowMs,
  };
}

export function createDyadicPrivateMemory(
  input: {
    participantAId: string;
    participantBId: string;
    note: string;
    revealStage?: SocialRelationshipStage;
    ttlMs?: number;
  },
  clock: SimulationClock
): DyadicPrivateMemory | null {
  const cleanNote = input.note.trim().replace(/\s+/g, ' ').slice(0, 200);
  if (!cleanNote || !input.participantAId || !input.participantBId) return null;
  const pairKey = [input.participantAId, input.participantBId].sort().join('|');
  const id = `priv-${deterministicHexHash(`${pairKey}|${cleanNote}`).slice(0, 10)}`;
  return {
    id,
    tier: 'PRIVATE',
    participantAId: input.participantAId,
    participantBId: input.participantBId,
    note: cleanNote,
    revealStage: input.revealStage ?? 'warm',
    createdAtMs: clock.nowMs,
    expiresAtMs: input.ttlMs && input.ttlMs > 0 ? clock.nowMs + input.ttlMs : undefined,
  };
}

/**
 * Creates a decaying hearsay `RUMOR`.
 * Hard-enforces defamation safety: always returns `null` when `subject.realm === 'real'`,
 * and also returns `null` when `allowedEntityIds` is provided and does not contain `subject.id`.
 */
export function createScopedRumor(
  input: {
    subject: SimulationEntityRef;
    allowedEntityIds?: ReadonlySet<string>;
    originContextId: string;
    claim: string;
    ttlMs?: number;
  },
  clock: SimulationClock
): ScopedRumor | null {
  if (!isNonRealRealm(input.subject?.realm)) {
    return null;
  }
  if (input.allowedEntityIds && !input.allowedEntityIds.has(input.subject.id)) {
    return null;
  }
  const cleanClaim = input.claim.trim().replace(/\s+/g, ' ').slice(0, 160);
  if (!cleanClaim) return null;
  const ttlMs = clampNumber(input.ttlMs ?? 72 * 3_600_000, 3_600_000, 96 * 3_600_000);
  const id = `rum-${deterministicHexHash(`${input.subject.id}|${input.originContextId}|${cleanClaim}`).slice(0, 10)}`;
  return {
    id,
    tier: 'RUMOR',
    subjectId: input.subject.id,
    subjectRealm: input.subject.realm,
    originContextId: input.originContextId,
    knownByContextIds: [input.originContextId],
    claim: cleanClaim,
    createdAtMs: clock.nowMs,
    expiresAtMs: clock.nowMs + ttlMs,
  };
}

/**
 * Deterministically prunes expired rumors and spreads live rumors one hop across `contextAdjacency`.
 */
export function tickScopedRumors(
  rumors: ReadonlyArray<ScopedRumor>,
  contextAdjacency: Readonly<Record<string, ReadonlyArray<string>>>,
  clock: SimulationClock
): ScopedRumor[] {
  const live: ScopedRumor[] = [];
  const stepBucket = Math.floor(clock.nowMs / (15 * 60_000));

  for (const r of rumors) {
    if (!isNonRealRealm(r.subjectRealm)) continue;
    if (r.expiresAtMs <= clock.nowMs) continue;
    const expanded = new Set(r.knownByContextIds);
    for (const ctx of r.knownByContextIds) {
      const neighbors = hasOwnKey(contextAdjacency, ctx) ? contextAdjacency[ctx] : [];
      if (neighbors && neighbors.length > 0) {
        const pickIdx =
          parseInt(deterministicHexHash(`${r.id}|${ctx}|${stepBucket}`).slice(0, 6), 16) %
          neighbors.length;
        expanded.add(neighbors[pickIdx]);
      }
    }
    live.push({
      ...r,
      knownByContextIds: Array.from(expanded),
    });
  }
  return live.slice(-256);
}

// ============================================================================
// 5. BackstoryTierResolver (Progressive Secret & Off-Screen Hook Unlocking)
// ============================================================================

export type BackstoryUnlockTier = 0 | 1 | 2 | 3;

/**
 * Resolves the highest backstory/private-secret tier (`0` public .. `3` deep confidence)
 * unlocked between two actors, with an involuntary leak path under acute stress + high arousal.
 */
export function resolveUnlockedBackstoryTier(opts: {
  relationshipStage: SocialRelationshipStage;
  stressLevel?: number; // 0..100
  arousal?: number; // -1..1
}): { tier: BackstoryUnlockTier; involuntaryStressLeak: boolean } {
  const involuntaryStressLeak =
    (opts.stressLevel ?? 0) >= 78 && (opts.arousal ?? 0) >= 0.55;

  let baseTier: BackstoryUnlockTier = 0;
  if (opts.relationshipStage === 'trusted') baseTier = 3;
  else if (opts.relationshipStage === 'warm') baseTier = 2;
  else if (opts.relationshipStage === 'neutral') baseTier = 1;

  if (involuntaryStressLeak && baseTier < 2) {
    return { tier: 2, involuntaryStressLeak: true };
  }
  return { tier: baseTier, involuntaryStressLeak };
}
