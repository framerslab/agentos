/**
 * @fileoverview Pure state-transition kernel for RelationshipEngine.
 *
 * All functions are side-effect-free and accept an explicit `nowMs: number`
 * (zero hidden `Date.now()` calls, zero timers, finite-guarded clamps).
 *
 * @module agentos/cognition/relationship/transitions
 */

import {
  HEXACO_TRAIT_KEYS,
  normalizeHexacoTraits,
  type HexacoTraitKey,
  type HexacoTraitValues,
} from '../substrate/personas/hexaco.js';
import { OPERATOR_ONLY_TRAITS } from '../substrate/personas/personalityPrompt.js';
import type { PADState } from '../memory/core/config.js';
import type {
  PersonalityDriftProposal,
  RelationshipDriftInput,
} from '../memory/mechanisms/PersonaDriftMechanism.js';
import {
  RELATIONSHIP_PROMPT_MAX_CHARS,
  RELATIONSHIP_PROMPT_MAX_TOKENS,
  type HexacoRelationshipSensitivity,
  type RelationshipAxes,
  type RelationshipBand,
  type RelationshipBands,
  type RelationshipBoundary,
  type RelationshipCounterpartyKind,
  type RelationshipEventInput,
  type RelationshipEventSource,
  type RelationshipMilestone,
  type RelationshipSnapshot,
  type RelationshipStage,
  type ResolvedRelationshipConfig,
} from './types.js';

/** Finite-guarded numeric clamp preventing NaN/Infinity propagation. */
export function safeClamp(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(max, Math.max(min, value))
    : fallback;
}

function zeroNeg(n: number): number {
  return n === 0 ? 0 : n;
}

/** Overflow-aware bounded addition that saturates toward the delta's bound on +/-Infinity. */
function boundedAdd(base: number, delta: number, min: number, max: number): number {
  const clampedBase = safeClamp(base, min, max, min);
  if (typeof delta !== 'number' || !Number.isFinite(delta) || delta === 0) {
    return clampedBase;
  }
  const sum = clampedBase + delta;
  if (!Number.isFinite(sum)) {
    return delta > 0 ? max : min;
  }
  return Math.min(max, Math.max(min, sum));
}

/** Normalize HEXACO traits into a complete finite map in [0, 1] (missing -> 0.5). */
export function resolveHexacoMap(raw?: HexacoTraitValues | null): Record<HexacoTraitKey, number> {
  const normalized = normalizeHexacoTraits(raw);
  const out = {} as Record<HexacoTraitKey, number>;
  for (const key of HEXACO_TRAIT_KEYS) {
    out[key] = safeClamp(normalized[key], 0, 1, 0.5);
  }
  return out;
}

/**
 * Compute bounded HEXACO sensitivity multipliers for relationship transitions.
 */
export function computeHexacoSensitivity(
  raw?: HexacoTraitValues | null,
): HexacoRelationshipSensitivity {
  const h = resolveHexacoMap(raw);
  return {
    trustGain: 0.85 + 0.30 * h.agreeableness,
    trustLoss: 0.80 + 0.40 * h.honesty,
    respectDelta: 0.80 + 0.40 * h.conscientiousness,
    affectionGain: safeClamp(
      (0.70 + 0.60 * h.emotionality) * (0.80 + 0.40 * h.extraversion),
      0.65,
      1.40,
      1.0,
    ),
    affectionLoss: 0.70 + 0.60 * h.emotionality,
    tensionGain: safeClamp(
      (0.70 + 0.60 * h.emotionality) * (1.20 - 0.40 * h.agreeableness) * (1.10 - 0.20 * h.openness),
      0.60,
      1.50,
      1.0,
    ),
    tensionCooling: 0.60 + 0.80 * h.agreeableness,
  };
}

/**
 * Derive normalized warmth in [0, 1] from canonical axes.
 * Cleanly renormalizes over active axes when `affection` is `null`.
 */
export function deriveWarmth(
  axes: Pick<RelationshipAxes, 'trust' | 'respect' | 'affection' | 'tension'>,
): number {
  const trust = safeClamp(axes?.trust, 0, 100, 50);
  const respect = safeClamp(axes?.respect, 0, 100, 50);
  const tension = safeClamp(axes?.tension, 0, 100, 0);

  if (axes?.affection !== null && axes?.affection !== undefined) {
    const affection = safeClamp(axes.affection, 0, 100, 50);
    const raw = (0.45 * trust + 0.40 * affection + 0.15 * respect - 0.50 * tension) / 100;
    return zeroNeg(safeClamp(raw, 0, 1, 0.5));
  }
  const raw = (0.75 * trust + 0.25 * respect - 0.50 * tension) / 100;
  return zeroNeg(safeClamp(raw, 0, 1, 0.5));
}

/**
 * Hysteresis band helper mirrored from personalityPrompt.ts (0.65/0.63, 0.35/0.37).
 */
export function deriveHysteresisBand(value: number, previous?: RelationshipBand): RelationshipBand {
  const v = safeClamp(value, 0, 1, 0.5);
  if (previous === 'high') {
    return v > 0.63 ? 'high' : v < 0.35 ? 'low' : 'moderate';
  }
  if (previous === 'low') {
    return v < 0.37 ? 'low' : v > 0.65 ? 'high' : 'moderate';
  }
  return v > 0.65 ? 'high' : v < 0.35 ? 'low' : 'moderate';
}

/** Derive all 4 hysteresis bands from axes + warmth + optional previous bands. */
export function deriveBands(
  axes: Pick<RelationshipAxes, 'trust' | 'respect' | 'tension'>,
  warmth: number,
  previous?: Partial<RelationshipBands>,
): RelationshipBands {
  return {
    warmth: deriveHysteresisBand(warmth, previous?.warmth),
    trust: deriveHysteresisBand(safeClamp(axes.trust, 0, 100, 50) / 100, previous?.trust),
    respect: deriveHysteresisBand(safeClamp(axes.respect, 0, 100, 50) / 100, previous?.respect),
    tension: deriveHysteresisBand(safeClamp(axes.tension, 0, 100, 0) / 100, previous?.tension),
  };
}

/** Classify coarse relational posture stage from axes and hysteresis bands. */
export function deriveStage(
  axes: Pick<RelationshipAxes, 'tension'>,
  bands: Pick<RelationshipBands, 'warmth' | 'trust' | 'tension'>,
): RelationshipStage {
  const tension = safeClamp(axes.tension, 0, 100, 0);
  if (bands.tension === 'high' || (bands.trust === 'low' && tension >= 40)) {
    return 'strained';
  }
  if (bands.warmth === 'low' || bands.trust === 'low') {
    return 'guarded';
  }
  if (bands.warmth === 'high' && bands.trust === 'high' && bands.tension === 'low') {
    return 'trusted';
  }
  if (bands.warmth === 'high') {
    return 'warm';
  }
  return 'neutral';
}

function decayToward(
  current: number,
  target: number,
  ratePerHour: number,
  dtHours: number,
  min: number,
  max: number,
): number {
  const clamped = safeClamp(current, min, max, target);
  if (ratePerHour <= 0 || dtHours <= 0) return clamped;
  const step = ratePerHour * dtHours;
  if (!Number.isFinite(step)) return target;
  if (clamped > target) return Math.max(target, clamped - step);
  if (clamped < target) return Math.min(target, clamped + step);
  return clamped;
}

/**
 * Create a baseline RelationshipSnapshot from resolved config.
 * Uses `version = 0` as the unpersisted insert sentinel unless overridden.
 */
export function createBaselineSnapshot(params: {
  brainId: string;
  agentId: string;
  counterpartyKind: RelationshipCounterpartyKind;
  counterpartyId: string;
  config: ResolvedRelationshipConfig;
  nowMs: number;
  version?: number;
}): RelationshipSnapshot {
  const { brainId, agentId, counterpartyKind, counterpartyId, config, nowMs, version = 0 } = params;
  const axes: RelationshipAxes = {
    trust: config.axes.trust.initial,
    respect: config.axes.respect.initial,
    affection: config.axes.affection.enabled ? (config.axes.affection.initial ?? 50) : null,
    tension: config.axes.tension.initial,
  };
  const customAxes: Record<string, number> = {};
  for (const [key, spec] of Object.entries(config.customAxes)) {
    customAxes[key] = spec.initial;
  }
  const boundaries: RelationshipBoundary[] = config.defaultBoundaries.map((b) =>
    Object.freeze({
      id: b.id,
      rule: b.rule,
      locked: b.locked,
      setAtMs: nowMs,
    }),
  );
  const warmth = deriveWarmth(axes);
  const bands = deriveBands(axes, warmth);
  const stage = deriveStage(axes, bands);
  const disabledAxes: readonly ('affection')[] = config.axes.affection.enabled
    ? Object.freeze([])
    : Object.freeze(['affection'] as const);

  return Object.freeze({
    brainId,
    agentId,
    counterpartyKind,
    counterpartyId,
    axes: Object.freeze(axes),
    warmth,
    stage,
    bands: Object.freeze(bands),
    disabledAxes,
    customAxes: Object.freeze(customAxes),
    milestones: Object.freeze([]),
    boundaries: Object.freeze(boundaries),
    version,
    lastSource: 'system' as const,
    lastReasonCode: 'init',
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
  });
}

/**
 * Pure time-decay projection applied over an explicit `nowMs`.
 *
 * - Tension cools linearly toward 0 at `tension.decayPerHour * sensitivity.tensionCooling`.
 * - Trust, respect, affection decay toward their baseline ONLY when `decayPerHour > 0`.
 * - Custom axes decay toward `spec.baseline` when `spec.decayPerHour > 0`.
 * - Milestones and boundaries NEVER decay.
 * - Backward clock skew (`nowMs < snapshot.updatedAtMs`) clamps strictly to `dtHours = 0`.
 */
export function applyDecay(
  snapshot: RelationshipSnapshot,
  nowMs: number,
  config?: Pick<ResolvedRelationshipConfig, 'axes' | 'customAxes'>,
  hexaco?: HexacoTraitValues | null,
): RelationshipSnapshot {
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) {
    throw new RangeError('relationship: nowMs must be a finite number');
  }
  const updatedAt = Number.isFinite(snapshot.updatedAtMs) ? snapshot.updatedAtMs : nowMs;
  const dtHours = Math.max(0, nowMs - updatedAt) / 3_600_000;
  const sensitivity = computeHexacoSensitivity(hexaco);

  const tensionRate = (config?.axes.tension.decayPerHour ?? 0.5) * sensitivity.tensionCooling;
  const trustRate = config?.axes.trust.decayPerHour ?? 0;
  const trustBase = config?.axes.trust.initial ?? 50;
  const respectRate = config?.axes.respect.decayPerHour ?? 0;
  const respectBase = config?.axes.respect.initial ?? 50;
  const affectionRate = config?.axes.affection.decayPerHour ?? 0;
  const affectionBase = config?.axes.affection.initial ?? 50;

  const nextTrust = decayToward(snapshot.axes.trust, trustBase, trustRate, dtHours, 0, 100);
  const nextRespect = decayToward(snapshot.axes.respect, respectBase, respectRate, dtHours, 0, 100);
  const affectionEnabled = config?.axes.affection.enabled;
  const rawAffection =
    affectionEnabled === false
      ? null
      : snapshot.axes.affection !== null
        ? snapshot.axes.affection
        : affectionEnabled === true
          ? affectionBase
          : null;
  const nextAffection =
    rawAffection === null
      ? null
      : decayToward(rawAffection, affectionBase, affectionRate, dtHours, 0, 100);
  const currentTension = safeClamp(snapshot.axes.tension, 0, 100, 0);
  const nextTension = safeClamp(Math.max(0, currentTension - tensionRate * dtHours), 0, 100, 0);

  const nextAxes: RelationshipAxes = {
    trust: zeroNeg(nextTrust),
    respect: zeroNeg(nextRespect),
    affection: nextAffection === null ? null : zeroNeg(nextAffection),
    tension: zeroNeg(nextTension),
  };

  const nextCustomAxes: Record<string, number> = { ...snapshot.customAxes };
  if (config?.customAxes) {
    for (const [key, spec] of Object.entries(config.customAxes)) {
      const currentVal = nextCustomAxes[key] ?? spec.initial;
      nextCustomAxes[key] = zeroNeg(
        decayToward(currentVal, spec.baseline, spec.decayPerHour, dtHours, spec.min, spec.max),
      );
    }
  }

  const warmth = deriveWarmth(nextAxes);
  const bands = deriveBands(nextAxes, warmth, snapshot.bands);
  const stage = deriveStage(nextAxes, bands);
  const disabledAxes: readonly ('affection')[] =
    nextAffection === null ? Object.freeze(['affection'] as const) : Object.freeze([]);

  return Object.freeze({
    ...snapshot,
    axes: Object.freeze(nextAxes),
    warmth,
    stage,
    bands: Object.freeze(bands),
    disabledAxes,
    customAxes: Object.freeze(nextCustomAxes),
  });
}

/**
 * Purely apply an event's numeric deltas, milestones, and boundaries onto a snapshot at `nowMs`.
 * Time decay up to `nowMs` is applied first before adding deltas.
 */
export function applyDelta(
  current: RelationshipSnapshot,
  input: RelationshipEventInput & { source: RelationshipEventSource },
  config: ResolvedRelationshipConfig,
  hexaco: HexacoTraitValues | null | undefined,
  nowMs: number,
): {
  next: RelationshipSnapshot;
  appliedDeltas: {
    trust: number;
    respect: number;
    affection: number;
    tension: number;
    customAxes: Record<string, number>;
    addedMilestones: string[];
    supersededMilestones: string[];
    addedBoundaries: string[];
  };
  maxAbsAxisDelta: number;
} {
  const decayed = applyDecay(current, nowMs, config, hexaco);
  const deltas = input.deltas ?? {};

  const dTrust = safeClamp(deltas.trust ?? 0, -100, 100, 0);
  const dRespect = safeClamp(deltas.respect ?? 0, -100, 100, 0);
  const dAffection = config.axes.affection.enabled
    ? safeClamp(deltas.affection ?? 0, -100, 100, 0)
    : 0;
  const dTension = safeClamp(deltas.tension ?? 0, -100, 100, 0);

  const nextTrust = zeroNeg(safeClamp(decayed.axes.trust + dTrust, 0, 100, 50));
  const nextRespect = zeroNeg(safeClamp(decayed.axes.respect + dRespect, 0, 100, 50));
  const baseAffection = decayed.axes.affection ?? config.axes.affection.initial ?? 50;
  const nextAffection = config.axes.affection.enabled
    ? zeroNeg(safeClamp(baseAffection + dAffection, 0, 100, 50))
    : null;
  const nextTension = zeroNeg(safeClamp(decayed.axes.tension + dTension, 0, 100, 0));

  // Effective post-clamp deltas actually realized on the snapshot so history,
  // consolidation drift, and later supersession remain algebraically exact near saturation.
  const effTrust = zeroNeg(nextTrust - decayed.axes.trust);
  const effRespect = zeroNeg(nextRespect - decayed.axes.respect);
  const effAffection =
    config.axes.affection.enabled && nextAffection !== null
      ? zeroNeg(nextAffection - baseAffection)
      : 0;
  const effTension = zeroNeg(nextTension - decayed.axes.tension);

  const nextCustomAxes: Record<string, number> = { ...decayed.customAxes };
  const appliedCustom: Record<string, number> = {};
  let maxCustomAbs = 0;

  if (deltas.customAxes) {
    for (const [key, rawDelta] of Object.entries(deltas.customAxes)) {
      const spec = config.customAxes[key];
      if (!spec) continue;
      const base = safeClamp(
        nextCustomAxes[key] ?? spec.initial,
        spec.min,
        spec.max,
        spec.initial,
      );
      const finiteDelta = typeof rawDelta === 'number' && Number.isFinite(rawDelta) ? rawDelta : 0;
      const nextVal = zeroNeg(boundedAdd(base, finiteDelta, spec.min, spec.max));
      nextCustomAxes[key] = nextVal;
      const effCustom = zeroNeg(nextVal - base);
      if (effCustom !== 0) {
        appliedCustom[key] = effCustom;
        maxCustomAbs = Math.max(maxCustomAbs, Math.abs(effCustom));
      }
    }
  }

  // Merge milestones (non-decaying, preserve immutable provenance)
  const milestones: RelationshipMilestone[] = decayed.milestones.map((m) => ({ ...m }));
  const addedMilestones: string[] = [];
  if (input.addMilestones) {
    for (const item of input.addMilestones) {
      const existingIdx = milestones.findIndex((m) => m.id === item.id);
      if (existingIdx === -1) {
        milestones.push(
          Object.freeze({
            id: item.id,
            label: item.label.trim(),
            setAtMs: nowMs,
            source: input.source,
          }),
        );
        addedMilestones.push(item.id);
      }
    }
  }

  const supersededMilestones: string[] = [];
  if (input.supersedeMilestones) {
    for (const item of input.supersedeMilestones) {
      const idx = milestones.findIndex((m) => m.id === item.id);
      if (idx !== -1 && !milestones[idx]!.supersededBy) {
        milestones[idx] = Object.freeze({
          ...milestones[idx]!,
          supersededBy: item.supersededBy,
        });
        supersededMilestones.push(item.id);
      }
    }
  }

  // Merge boundaries (locked boundaries cannot be weakened/removed by non-operators)
  const boundaries: RelationshipBoundary[] = decayed.boundaries.map((b) => ({ ...b }));
  const addedBoundaries: string[] = [];
  if (input.addBoundaries) {
    for (const item of input.addBoundaries) {
      const idx = boundaries.findIndex((b) => b.id === item.id);
      const locked = item.locked ?? false;
      if (idx === -1) {
        boundaries.push(
          Object.freeze({
            id: item.id,
            rule: item.rule.trim(),
            locked,
            setAtMs: nowMs,
          }),
        );
        addedBoundaries.push(item.id);
      } else {
        const existing = boundaries[idx]!;
        // Locked boundaries can only be updated by an 'operator' source
        if (existing.locked && input.source !== 'operator') {
          continue;
        }
        boundaries[idx] = Object.freeze({
          id: item.id,
          rule: item.rule.trim(),
          locked: existing.locked && input.source !== 'operator' ? true : locked,
          setAtMs: nowMs,
        });
        addedBoundaries.push(item.id);
      }
    }
  }

  const nextAxes: RelationshipAxes = {
    trust: nextTrust,
    respect: nextRespect,
    affection: nextAffection,
    tension: nextTension,
  };
  const warmth = deriveWarmth(nextAxes);
  const bands = deriveBands(nextAxes, warmth, decayed.bands);
  const stage = deriveStage(nextAxes, bands);
  const disabledAxes: readonly ('affection')[] = config.axes.affection.enabled
    ? Object.freeze([])
    : Object.freeze(['affection'] as const);

  const maxAbsAxisDelta = Math.max(
    Math.abs(effTrust),
    Math.abs(effRespect),
    Math.abs(effAffection),
    Math.abs(effTension),
    maxCustomAbs,
  );

  const next: RelationshipSnapshot = Object.freeze({
    brainId: current.brainId,
    agentId: current.agentId,
    counterpartyKind: current.counterpartyKind,
    counterpartyId: current.counterpartyId,
    axes: Object.freeze(nextAxes),
    warmth,
    stage,
    bands: Object.freeze(bands),
    disabledAxes,
    customAxes: Object.freeze(nextCustomAxes),
    milestones: Object.freeze(milestones),
    boundaries: Object.freeze(boundaries),
    version: current.version + 1,
    lastSource: input.source,
    lastReasonCode: input.reasonCode,
    createdAtMs: current.version === 0 ? nowMs : current.createdAtMs,
    updatedAtMs: nowMs,
  });

  return {
    next,
    appliedDeltas: {
      trust: effTrust,
      respect: effRespect,
      affection: effAffection,
      tension: effTension,
      customAxes: appliedCustom,
      addedMilestones,
      supersededMilestones,
      addedBoundaries,
    },
    maxAbsAxisDelta,
  };
}

/**
 * Derive clamped [-0.25, +0.25] PAD mood offset from a relationship snapshot.
 * Returns { valence: 0, arousal: 0, dominance: 0 } at neutral baseline.
 */
export function derivePadOffset(
  snapshot: Pick<RelationshipSnapshot, 'axes' | 'warmth'>,
): PADState {
  const warmth = safeClamp(snapshot?.warmth, 0, 1, 0.5);
  const tension = safeClamp(snapshot?.axes?.tension, 0, 100, 0);
  const respect = safeClamp(snapshot?.axes?.respect, 0, 100, 50);
  const affection =
    snapshot?.axes?.affection !== null && snapshot?.axes?.affection !== undefined
      ? safeClamp(snapshot.axes.affection, 0, 100, 50)
      : null;

  const valence = zeroNeg(
    safeClamp((warmth - 0.5) * 0.40 - (tension / 100) * 0.20, -0.25, 0.25, 0),
  );
  const arousal = zeroNeg(
    safeClamp(
      (tension / 100) * 0.25 + (affection !== null ? ((affection - 50) / 50) * 0.08 : 0),
      -0.25,
      0.25,
      0,
    ),
  );
  const dominance = zeroNeg(
    safeClamp(((respect - 50) / 50) * 0.10 - (tension / 100) * 0.10, -0.25, 0.25, 0),
  );
  return { valence, arousal, dominance };
}

/**
 * Derive clamped [0.85, 1.35] memory encoding/retrieval salience multiplier.
 * Returns exact 1.0 at neutral baseline (warmth=0.5, tension=0, turnImpact=0).
 */
export function deriveMemorySalience(
  snapshot: Pick<RelationshipSnapshot, 'axes' | 'warmth'>,
  maxAbsTurnDelta = 0,
): number {
  const warmth = safeClamp(snapshot?.warmth, 0, 1, 0.5);
  const tension = safeClamp(snapshot?.axes?.tension, 0, 100, 0);
  const absDelta = safeClamp(Math.abs(maxAbsTurnDelta), 0, Number.MAX_SAFE_INTEGER, 0);
  const turnImpact = Math.min(1, absDelta / 8);
  const raw = 1.0 + 0.20 * turnImpact + 0.10 * (tension / 100) + (warmth - 0.5) * 0.30;
  return zeroNeg(safeClamp(raw, 0.85, 1.35, 1.0));
}

const STAGE_POSTURE_LINES: Readonly<Record<RelationshipStage, string>> = Object.freeze({
  strained: 'Posture: strained. Stay calm, factual, and de-escalatory; avoid defensiveness.',
  guarded: 'Posture: guarded. Be concise, precise, and transparent; earn trust through accuracy.',
  neutral: 'Posture: balanced and professional.',
  warm: 'Posture: warm and collaborative while staying honest and grounded.',
  trusted: 'Posture: established rapport. Communicate directly and warmly while upholding all boundaries.',
});

const RELATIONSHIP_PROMPT_HEADING = '## Relationship Context';
const LOCKED_BOUNDARY_PREFIX = '- Boundary (locked): ';

/** Compute the strict character budget for `renderPromptPosture` from `maxPromptTokens`. */
export function promptCharBudgetOf(maxPromptTokens?: number): number {
  const maxTokens = safeClamp(
    maxPromptTokens ?? RELATIONSHIP_PROMPT_MAX_TOKENS,
    16,
    RELATIONSHIP_PROMPT_MAX_TOKENS,
    RELATIONSHIP_PROMPT_MAX_TOKENS,
  );
  return Math.min(Math.floor(maxTokens) * 4, RELATIONSHIP_PROMPT_MAX_CHARS);
}

/** Compute exact character count required for the heading plus all locked boundaries verbatim. */
export function measureLockedPromptChars(
  boundaries: readonly Pick<RelationshipBoundary, 'rule' | 'locked'>[],
): number {
  let chars = RELATIONSHIP_PROMPT_HEADING.length;
  for (const boundary of boundaries) {
    if (!boundary.locked) continue;
    chars += 1 + LOCKED_BOUNDARY_PREFIX.length + boundary.rule.length;
  }
  return chars;
}

/**
 * Render heading plus persisted locked boundaries verbatim (omitting posture, unlocked boundaries,
 * and milestones). Used by `RelationshipEngine.prepareTurn` after reporting a budget conflict when
 * a reopened store already contains locked boundaries larger than a lowered `maxPromptTokens`.
 */
export function renderLockedBoundariesOnly(snapshot: RelationshipSnapshot): string | null {
  const locked = snapshot.boundaries.filter((b) => b.locked);
  if (locked.length === 0) return null;
  return [
    RELATIONSHIP_PROMPT_HEADING,
    ...locked.map((b) => `${LOCKED_BOUNDARY_PREFIX}${b.rule}`),
  ].join('\n');
}

/**
 * Render bounded `## Relationship Context` prompt posture block (<= 120 tokens / <= 480 chars).
 *
 * Returns `null` at neutral baseline with no active milestones or boundaries.
 * Prioritizes `locked: true` boundaries before posture line, non-locked boundaries, and milestones.
 * Throws `RangeError` if locked boundaries alone exceed the configured prompt budget rather than
 * truncating rules or silently exceeding the ceiling.
 */
export function renderPromptPosture(
  snapshot: RelationshipSnapshot,
  config?: Pick<ResolvedRelationshipConfig, 'maxPromptTokens'>,
): string | null {
  const activeMilestones = snapshot.milestones
    .filter((m) => !m.supersededBy)
    .slice()
    .sort((a, b) => b.setAtMs - a.setAtMs)
    .slice(0, 3);

  const lockedBoundaries = snapshot.boundaries.filter((b) => b.locked);
  const openBoundaries = snapshot.boundaries.filter((b) => !b.locked);

  const isNeutralBaseline =
    snapshot.stage === 'neutral' &&
    snapshot.bands.warmth === 'moderate' &&
    snapshot.bands.trust === 'moderate' &&
    snapshot.bands.respect === 'moderate' &&
    snapshot.bands.tension === 'low' &&
    activeMilestones.length === 0 &&
    snapshot.boundaries.length === 0;

  if (isNeutralBaseline) {
    return null;
  }

  const maxTokens = safeClamp(
    config?.maxPromptTokens ?? RELATIONSHIP_PROMPT_MAX_TOKENS,
    16,
    RELATIONSHIP_PROMPT_MAX_TOKENS,
    RELATIONSHIP_PROMPT_MAX_TOKENS,
  );
  const charBudget = promptCharBudgetOf(maxTokens);

  const heading = RELATIONSHIP_PROMPT_HEADING;
  if (lockedBoundaries.length > 0) {
    const requiredLockedChars = measureLockedPromptChars(lockedBoundaries);
    if (requiredLockedChars > charBudget) {
      throw new RangeError(
        `relationship: locked boundaries require ${requiredLockedChars} chars, exceeding prompt budget of ${charBudget} chars (maxPromptTokens=${Math.floor(maxTokens)})`,
      );
    }
  }

  const lines: string[] = [heading];
  let usedChars = heading.length;

  const tryAppend = (line: string): boolean => {
    const needed = 1 + line.length;
    if (usedChars + needed <= charBudget) {
      lines.push(line);
      usedChars += needed;
      return true;
    }
    return false;
  };

  // Priority 1: locked boundaries (guaranteed above to fit verbatim within charBudget)
  for (const boundary of lockedBoundaries) {
    const line = `${LOCKED_BOUNDARY_PREFIX}${boundary.rule}`;
    lines.push(line);
    usedChars += 1 + line.length;
  }

  // Priority 2: neutral, non-manipulative posture line for current stage
  const postureLine = STAGE_POSTURE_LINES[snapshot.stage] ?? STAGE_POSTURE_LINES.neutral;
  tryAppend(postureLine);

  // Priority 3: non-locked boundaries
  for (const boundary of openBoundaries) {
    if (!tryAppend(`- Boundary: ${boundary.rule}`)) break;
  }

  // Priority 4: up to 3 most recent non-superseded milestones
  for (const milestone of activeMilestones) {
    if (!tryAppend(`- Milestone: ${milestone.label}`)) break;
  }

  return lines.join('\n');
}

/**
 * Finite-guard and clamp consolidation relationship deltas to [-25, +25].
 * Sets `affectionDelta = 0` when affection is disabled.
 */
export function clampDriftInput(
  raw: Partial<RelationshipDriftInput> | null | undefined,
  affectionEnabled = true,
): RelationshipDriftInput {
  return {
    trustDelta: zeroNeg(safeClamp(raw?.trustDelta, -25, 25, 0)),
    respectDelta: zeroNeg(safeClamp(raw?.respectDelta, -25, 25, 0)),
    affectionDelta: affectionEnabled
      ? zeroNeg(safeClamp(raw?.affectionDelta, -25, 25, 0))
      : 0,
    tensionDelta: zeroNeg(safeClamp(raw?.tensionDelta, -25, 25, 0)),
  };
}

/**
 * Filter out proposals targeting operator-only HEXACO traits (`honesty`, `emotionality`).
 */
export function filterLearnableDriftProposals(
  proposals: readonly PersonalityDriftProposal[],
): PersonalityDriftProposal[] {
  return proposals.filter((proposal) => !OPERATOR_ONLY_TRAITS.includes(proposal.trait));
}
