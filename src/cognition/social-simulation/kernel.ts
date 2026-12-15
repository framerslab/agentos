/**
 * @fileoverview Pure deterministic simulation kernel: explicit clock/horizon,
 * seeded mulberry32 PRNG, FNV-1a hex hashing, exponential & bracketed decay,
 * hysteresis band evaluation, unified FatigueLedger, and entity realm guards.
 *
 * Zero Node.js built-ins, zero wall-clock `Date.now()`, zero `Math.random()`.
 * Safe for browser bundles, deterministic save-game replay, and 24/7 continuous streams.
 *
 * @module agentos/cognition/social-simulation/kernel
 */

export const SOCIAL_SIMULATION_SCHEMA_VERSION = 1 as const;

/** Generic time horizon unifying turn-based games and wall-clock continuous streams. */
export type SimulationHorizon = 'beat' | 'day' | 'season' | 'lifetime';

/** Explicit simulation clock passed into every reducer (never reads `Date.now()`). */
export interface SimulationClock {
  /** Monotonic timestamp in milliseconds (or logical turn-ticks scaled to ms). */
  nowMs: number;
  /** Optional active horizon label for drift/cap accounting. */
  horizon?: SimulationHorizon;
}

/**
 * Epistemic entity realm classification:
 * - `'fictional'`: Purely fictional world characters (e.g., narrative RPG NPCs).
 * - `'cast'`: Fictionalized ensemble hosts/personas operating on real-world feeds.
 * - `'real'`: Real-world individuals, organizations, or public figures (rumors & uncited allegations forbidden).
 */
export type EntityRealm = 'fictional' | 'cast' | 'real';

export interface SimulationEntityRef {
  id: string;
  realm: EntityRealm;
  displayName?: string;
}

/** Clamps a numeric value to `[min, max]`, returning `min` if `NaN`. */
export function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

/** Safe `Object.prototype.hasOwnProperty` check compatible with ES2020 targets. */
export function hasOwnKey<T extends object>(obj: T, key: PropertyKey): key is keyof T {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/**
 * Browser-safe deterministic FNV-1a dual-32-bit hash formatted as 16 hex chars.
 * Replaces `node:crypto` SHA-1/SHA-256 across isomorphic reducers.
 */
export function deterministicHexHash(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

/** Derives a non-zero 32-bit unsigned integer seed from an arbitrary string key. */
export function seedFromString(key: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i += 1) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  const unsigned = h >>> 0;
  return unsigned === 0 ? 0x9e3779b9 : unsigned;
}

/**
 * Deterministic `mulberry32` seeded PRNG returning floats in `[0, 1)`.
 * Preserves bit-identical replay for identical seed sequences.
 */
export function createMulberry32Rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Exponential half-life decay toward `baseline` over `elapsedMs`.
 * At `elapsedMs === halfLifeMs`, distance to `baseline` halves cleanly.
 */
export function applyHalfLifeDecay(
  value: number,
  baseline: number,
  elapsedMs: number,
  halfLifeMs: number
): number {
  if (!Number.isFinite(value)) return baseline;
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return value;
  if (!Number.isFinite(halfLifeMs) || halfLifeMs <= 0) return baseline;
  const factor = Math.pow(0.5, elapsedMs / halfLifeMs);
  return baseline + (value - baseline) * factor;
}

const MOOD_DECAY_BRACKETS: ReadonlyArray<{ maxMs: number; factor: number }> = [
  { maxMs: 5 * 60_000, factor: 0 },
  { maxMs: 30 * 60_000, factor: 0.05 },
  { maxMs: 2 * 3_600_000, factor: 0.15 },
  { maxMs: 8 * 3_600_000, factor: 0.3 },
  { maxMs: 24 * 3_600_000, factor: 0.5 },
  { maxMs: 72 * 3_600_000, factor: 0.7 },
  { maxMs: Number.POSITIVE_INFINITY, factor: 0.9 },
];

/**
 * Stepwise human-perceptual mood softening factor (`0` = no decay, `0.9` = near-full return to baseline).
 */
export function computeBracketedDecayFactor(elapsedMs: number): number {
  const safe = Math.max(0, Number.isFinite(elapsedMs) ? elapsedMs : 0);
  for (const bracket of MOOD_DECAY_BRACKETS) {
    if (safe < bracket.maxMs) return bracket.factor;
  }
  return 0.9;
}

// ============================================================================
// Generic Hysteresis Band Classifier
// ============================================================================

/**
 * Ordered band boundary with separate upward (`enterAt`) and downward (`exitBelow`) thresholds
 * (`exitBelow <= enterAt`) to prevent boundary oscillation.
 */
export interface HysteresisBandSpec<TBand extends string> {
  band: TBand;
  /** Minimum value required to step UP into this band from a lower band. */
  enterAt: number;
  /** Value strictly below which an actor currently in this band steps DOWN. */
  exitBelow: number;
}

/**
 * Evaluates an ordered list of ascending hysteresis bands (lowest band first).
 * Unifies relationship stages (`strained..trusted`), audience crowd tiers (`DEAD..FLOOD`),
 * and emotional intensity bands under one deterministic primitive.
 */
export function evaluateHysteresisBand<TBand extends string>(
  value: number,
  currentBand: TBand | null | undefined,
  specs: ReadonlyArray<HysteresisBandSpec<TBand>>
): TBand {
  if (specs.length === 0) {
    throw new Error('evaluateHysteresisBand requires at least one band spec');
  }
  const v = Number.isFinite(value) ? value : specs[0].enterAt;
  let candidateIdx = 0;
  for (let i = 1; i < specs.length; i += 1) {
    if (v >= specs[i].enterAt) {
      candidateIdx = i;
    }
  }
  if (!currentBand) {
    return specs[candidateIdx].band;
  }
  const currentIdx = specs.findIndex((s) => s.band === currentBand);
  if (currentIdx === -1) {
    return specs[candidateIdx].band;
  }
  if (candidateIdx > currentIdx) {
    return specs[candidateIdx].band;
  }
  // Stepping down requires falling strictly below each band's `exitBelow` threshold
  let resolvedIdx = currentIdx;
  while (resolvedIdx > 0 && v < specs[resolvedIdx].exitBelow) {
    resolvedIdx -= 1;
  }
  return specs[resolvedIdx].band;
}

// ============================================================================
// Unified FatigueLedger (Callbacks, Running Gags, Rumors, Catchphrases, Cards)
// ============================================================================

export interface FatigueEntry {
  key: string;
  appearances: number;
  firstSeenMs: number;
  lastSeenMs: number;
  /** Exponential moving average of audience/player engagement in `[0, 1]`. */
  scoreEma: number;
  /** Optional payload gist (e.g., callback summary). */
  label?: string;
  /** Optional hard expiration timestamp. */
  expiresAtMs?: number;
  retired: boolean;
}

export interface FatiguePolicyConfig {
  /** EMA smoothing alpha in `(0, 1]` (default `0.35`). */
  emaAlpha?: number;
  /** Minimum appearances before low-engagement retirement triggers (default `4`). */
  retireMinAppearances?: number;
  /** Retire when `appearances >= retireMinAppearances && scoreEma < retireBelowScore` (default `0.35`). */
  retireBelowScore?: number;
  /** Minimum cooldown window between consecutive uses of the same key (default `0`). */
  cooldownMs?: number;
  /** Optional TTL from each appearance (e.g., `72h` for callbacks/rumors). */
  ttlMs?: number;
  /** Maximum retained entries in the ledger (default `128`). */
  maxEntries?: number;
}

const DEFAULT_FATIGUE_POLICY: Required<FatiguePolicyConfig> = {
  emaAlpha: 0.35,
  retireMinAppearances: 4,
  retireBelowScore: 0.35,
  cooldownMs: 0,
  ttlMs: 0,
  maxEntries: 128,
};

export function pruneFatigueLedger(
  ledger: ReadonlyArray<FatigueEntry>,
  clock: SimulationClock
): FatigueEntry[] {
  return ledger.filter(
    (entry) => entry.expiresAtMs === undefined || entry.expiresAtMs > clock.nowMs
  );
}

export function isFatigueKeyAvailable(
  ledger: ReadonlyArray<FatigueEntry>,
  key: string,
  clock: SimulationClock,
  policy?: FatiguePolicyConfig
): boolean {
  const cfg = { ...DEFAULT_FATIGUE_POLICY, ...policy };
  const entry = ledger.find((e) => e.key === key);
  if (!entry) return true;
  if (entry.expiresAtMs !== undefined && entry.expiresAtMs <= clock.nowMs) {
    return true;
  }
  if (entry.retired) return false;
  if (cfg.cooldownMs > 0 && clock.nowMs - entry.lastSeenMs < cfg.cooldownMs) {
    return false;
  }
  return true;
}

/**
 * Records an appearance + normalized engagement feedback `[0, 1]` for `key` in a `FatigueLedger`,
 * automatically retiring overused low-engagement items (`appearances >= 4 && scoreEma < 0.35`).
 */
export function recordFatigueUsage(
  ledger: ReadonlyArray<FatigueEntry>,
  input: {
    key: string;
    engagementScore?: number;
    label?: string;
  },
  clock: SimulationClock,
  policy?: FatiguePolicyConfig
): FatigueEntry[] {
  const cfg = { ...DEFAULT_FATIGUE_POLICY, ...policy };
  const cleanKey = input.key.trim();
  if (!cleanKey) return pruneFatigueLedger(ledger, clock);

  const live = pruneFatigueLedger(ledger, clock);
  const score = clampNumber(input.engagementScore ?? 0.55, 0, 1);
  const existingIdx = live.findIndex((e) => e.key === cleanKey);
  const expiresAtMs = cfg.ttlMs > 0 ? clock.nowMs + cfg.ttlMs : undefined;

  let updated: FatigueEntry;
  if (existingIdx >= 0) {
    const prev = live[existingIdx];
    const appearances = prev.appearances + 1;
    const scoreEma = Number(
      (prev.scoreEma * (1 - cfg.emaAlpha) + score * cfg.emaAlpha).toFixed(4)
    );
    const retired =
      prev.retired ||
      (appearances >= cfg.retireMinAppearances && scoreEma < cfg.retireBelowScore);
    updated = {
      ...prev,
      appearances,
      lastSeenMs: clock.nowMs,
      scoreEma,
      label: input.label ?? prev.label,
      expiresAtMs: expiresAtMs ?? prev.expiresAtMs,
      retired,
    };
    const copy = [...live];
    copy.splice(existingIdx, 1);
    copy.push(updated);
    return copy.slice(-cfg.maxEntries);
  }

  const initialRetired =
    1 >= cfg.retireMinAppearances && score < cfg.retireBelowScore;
  updated = {
    key: cleanKey,
    appearances: 1,
    firstSeenMs: clock.nowMs,
    lastSeenMs: clock.nowMs,
    scoreEma: Number(score.toFixed(4)),
    label: input.label,
    expiresAtMs,
    retired: initialRetired,
  };
  return [...live, updated].slice(-cfg.maxEntries);
}

export function listRetiredFatigueKeys(
  ledger: ReadonlyArray<FatigueEntry>,
  clock: SimulationClock
): string[] {
  return pruneFatigueLedger(ledger, clock)
    .filter((e) => e.retired)
    .map((e) => e.key);
}
