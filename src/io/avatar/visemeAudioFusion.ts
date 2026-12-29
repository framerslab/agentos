/**
 * @module io/avatar/visemeAudioFusion
 *
 * Continuous 60fps 8-viseme articulatory target sampler and 2-band Web Audio
 * envelope fusion solver.
 *
 * Preserves short bilabial and labiodental consonants (`'M'`, `'F'`), rounded
 * vowel puckers (`'O'`), and sibilant spreads (`'E'`, `'T'`) during voiced
 * playback even on non-humanoid or paper-puppet rigs whose morphology pose
 * solver suppresses human lip overlays or steps body motion at 12fps.
 *
 * Pure TypeScript with zero DOM or Node.js dependencies; safe for both server
 * runtimes and browser client bundles.
 */

/** Canonical 8-symbol viseme alphabet shared by AgentOS and Wilds speech pipelines. */
export type FusionVisemeCode = 'S' | 'M' | 'F' | 'O' | 'E' | 'A' | 'T' | 'L';

/** Immutable articulatory mouth targets for a viseme code. */
export interface VisemeArticulationTarget {
  /** Normalized jaw aperture in `[0, 1]`. */
  readonly jawOpen: number;
  /** Signed horizontal lip spread in `[-1, 1]`. */
  readonly lipSpread: number;
  /** Lip rounding / pucker in `[0, 1]`. */
  readonly lipPucker: number;
  /** Bilabial or labiodental lip compression / closure in `[0, 1]`. */
  readonly lipClose: number;
}

/** Mutable scratch target used to avoid per-frame object allocation in 60fps loops. */
export interface MutableVisemeArticulationTarget {
  jawOpen: number;
  lipSpread: number;
  lipPucker: number;
  lipClose: number;
}

/** Minimal timed viseme cue accepted by {@link sampleContinuousVisemeTargets}. */
export interface TimedVisemeCue {
  /** Cue start timestamp in seconds within the spoken clip. */
  readonly startSec: number;
  /** Cue end timestamp in seconds within the spoken clip. */
  readonly endSec: number;
  /** Viseme symbol from the 8-code alphabet. */
  readonly code: FusionVisemeCode;
}

/** Real-time 2-band Web Audio telemetry input for {@link fuseVisemeWithAudio}. */
export interface FusionAudioEnvelopeInput {
  /** True when a voice clip is actively playing on the audio clock. */
  readonly active: boolean;
  /** Normalized RMS vocal energy in `[0, 1]`, or `undefined` when unmeasured. */
  readonly energy?: number;
  /** Low-to-high formant ratio in `[0, 1]` (`~0.85` open vowel, `~0.25` sibilant). */
  readonly openness?: number;
}

/** Solved per-frame mouth aperture and lip shape parameters. */
export interface FusedLipSyncFrame {
  /** Normalized jaw opening in `[0, 1]`. */
  jawOpen: number;
  /** Horizontal mouth width multiplier (`< 1` pucker, `1` neutral, `> 1` spread). */
  lipWidth: number;
  /** Rounded pucker intensity in `[0, 1]`. */
  lipPucker: number;
  /** Bilabial / labiodental lip compression in `[0, 1]`. */
  lipClose: number;
  /** Effective vocal energy driving bob, glow, and equalizer meters in `[0, 1]`. */
  energy: number;
}

/** Measured RMS energy threshold at or below which voiced audio is treated as inter-word silence. */
export const AUDIO_SILENCE_GATE = 0.02;

/** Raised-cosine coarticulation crossfade window across viseme boundaries (seconds). */
export const CONTINUOUS_VISEME_CROSSFADE_SEC = 0.022;

const MAX_CONTIGUOUS_GAP_SEC = 0.045;

const SILENT_TARGET: VisemeArticulationTarget = Object.freeze({
  jawOpen: 0,
  lipSpread: 0,
  lipPucker: 0,
  lipClose: 0,
});

/** Canonical un-suppressed articulatory target table for all 8 viseme codes. */
export const VISEME_ARTICULATION_TARGETS: Readonly<
  Record<FusionVisemeCode, VisemeArticulationTarget>
> = Object.freeze({
  S: SILENT_TARGET,
  M: Object.freeze({ jawOpen: 0, lipSpread: -0.1, lipPucker: 0.08, lipClose: 0.95 }),
  F: Object.freeze({ jawOpen: 0.11, lipSpread: 0.14, lipPucker: 0, lipClose: 0.58 }),
  O: Object.freeze({ jawOpen: 0.44, lipSpread: -0.62, lipPucker: 0.88, lipClose: 0 }),
  E: Object.freeze({ jawOpen: 0.28, lipSpread: 0.74, lipPucker: 0, lipClose: 0 }),
  A: Object.freeze({ jawOpen: 0.78, lipSpread: 0.12, lipPucker: 0, lipClose: 0 }),
  T: Object.freeze({ jawOpen: 0.14, lipSpread: 0.4, lipPucker: 0, lipClose: 0.18 }),
  L: Object.freeze({ jawOpen: 0.36, lipSpread: 0.18, lipPucker: 0, lipClose: 0 }),
});

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function clamp01(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

function copyTarget(
  src: VisemeArticulationTarget,
  dst: MutableVisemeArticulationTarget,
): MutableVisemeArticulationTarget {
  dst.jawOpen = src.jawOpen;
  dst.lipSpread = src.lipSpread;
  dst.lipPucker = src.lipPucker;
  dst.lipClose = src.lipClose;
  return dst;
}

function blendTargets(
  a: VisemeArticulationTarget,
  b: VisemeArticulationTarget,
  t: number,
  dst: MutableVisemeArticulationTarget,
): MutableVisemeArticulationTarget {
  const w = 0.5 - 0.5 * Math.cos(Math.PI * clamp01(t));
  const inv = 1 - w;
  dst.jawOpen = a.jawOpen * inv + b.jawOpen * w;
  dst.lipSpread = a.lipSpread * inv + b.lipSpread * w;
  dst.lipPucker = a.lipPucker * inv + b.lipPucker * w;
  dst.lipClose = a.lipClose * inv + b.lipClose * w;
  return dst;
}

function cueHalfCrossfadeSec(cue: TimedVisemeCue): number {
  const span = Math.max(1e-4, cue.endSec - cue.startSec);
  const half = Math.min(CONTINUOUS_VISEME_CROSSFADE_SEC * 0.5, span * 0.35);
  return half <= 1e-4 ? 0 : half;
}

/**
 * Sample continuous 60fps articulatory viseme targets at `timeSec` from an
 * aligned viseme timeline without 12fps stop-motion quantization or morphology
 * lip-channel suppression.
 */
export function sampleContinuousVisemeTargets(
  cues: readonly TimedVisemeCue[],
  timeSec: number,
  out?: MutableVisemeArticulationTarget,
): MutableVisemeArticulationTarget {
  const dst: MutableVisemeArticulationTarget = out ?? {
    jawOpen: 0,
    lipSpread: 0,
    lipPucker: 0,
    lipClose: 0,
  };
  if (!cues.length || !Number.isFinite(timeSec) || timeSec < 0) {
    return copyTarget(SILENT_TARGET, dst);
  }

  let lo = 0;
  let hi = cues.length - 1;
  let hit = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const c = cues[mid]!;
    if (timeSec < c.startSec) {
      hi = mid - 1;
    } else if (timeSec > c.endSec) {
      lo = mid + 1;
    } else {
      hit = mid;
      break;
    }
  }

  if (hit < 0) {
    const prev = hi >= 0 ? cues[hi] : undefined;
    const next = lo < cues.length ? cues[lo] : undefined;
    if (prev && next && next.startSec - prev.endSec <= MAX_CONTIGUOUS_GAP_SEC) {
      const gap = Math.max(0, next.startSec - prev.endSec);
      const halfPrev = cueHalfCrossfadeSec(prev);
      const halfNext = cueHalfCrossfadeSec(next);
      const total = Math.max(1e-4, halfPrev + gap + halfNext);
      const t = (halfPrev + (timeSec - prev.endSec)) / total;
      return blendTargets(
        VISEME_ARTICULATION_TARGETS[prev.code] ?? SILENT_TARGET,
        VISEME_ARTICULATION_TARGETS[next.code] ?? SILENT_TARGET,
        t,
        dst,
      );
    }
    return copyTarget(SILENT_TARGET, dst);
  }

  const cue = cues[hit]!;
  const curTarget = VISEME_ARTICULATION_TARGETS[cue.code] ?? SILENT_TARGET;
  const half = cueHalfCrossfadeSec(cue);
  if (half <= 0) {
    return copyTarget(curTarget, dst);
  }

  const intoStart = timeSec - cue.startSec;
  if (intoStart < half) {
    const prev = hit > 0 ? cues[hit - 1] : undefined;
    if (prev && cue.startSec - prev.endSec <= MAX_CONTIGUOUS_GAP_SEC) {
      const prevTarget = VISEME_ARTICULATION_TARGETS[prev.code] ?? SILENT_TARGET;
      const gap = Math.max(0, cue.startSec - prev.endSec);
      const halfPrev = cueHalfCrossfadeSec(prev);
      const total = Math.max(1e-4, halfPrev + gap + half);
      return blendTargets(prevTarget, curTarget, (halfPrev + gap + intoStart) / total, dst);
    }
    return blendTargets(SILENT_TARGET, curTarget, intoStart / half, dst);
  }

  const beforeEnd = cue.endSec - timeSec;
  if (beforeEnd < half) {
    const next = hit + 1 < cues.length ? cues[hit + 1] : undefined;
    if (next && next.startSec - cue.endSec <= MAX_CONTIGUOUS_GAP_SEC) {
      const nextTarget = VISEME_ARTICULATION_TARGETS[next.code] ?? SILENT_TARGET;
      const gap = Math.max(0, next.startSec - cue.endSec);
      const halfNext = cueHalfCrossfadeSec(next);
      const total = Math.max(1e-4, half + gap + halfNext);
      return blendTargets(curTarget, nextTarget, (half - beforeEnd) / total, dst);
    }
    return blendTargets(curTarget, SILENT_TARGET, 1 - beforeEnd / half, dst);
  }

  return copyTarget(curTarget, dst);
}

/**
 * Fuse continuous 8-viseme articulatory targets with real-time 2-band Web Audio
 * energy and vowel/sibilant openness.
 *
 * - Closes the mouth completely during measured acoustic silence (`energy <= 0.02`).
 * - Falls back cleanly to viseme-driven articulation when audio is unvoiced or
 *   when `AnalyserNode` telemetry is unavailable (`energy === undefined`).
 * - Preserves bilabial/labiodental consonant dips (`'M'`, `'F'`), `'O'` pucker,
 *   and `'E'/'T'` spread while preventing mistimed `'S'` text cues from
 *   clamping an audible spoken vowel shut.
 */
export function fuseVisemeWithAudio(
  targets: VisemeArticulationTarget,
  audio: FusionAudioEnvelopeInput,
  out?: FusedLipSyncFrame,
): FusedLipSyncFrame {
  const dst: FusedLipSyncFrame = out ?? {
    jawOpen: 0,
    lipWidth: 1,
    lipPucker: 0,
    lipClose: 0,
    energy: 0,
  };

  const close = clamp01(targets.lipClose);
  const spread = clamp(targets.lipSpread, -1, 1);
  const pucker = clamp01(targets.lipPucker);
  const jaw = clamp01(targets.jawOpen);

  const hasMeasuredAudio =
    audio.active && audio.energy !== undefined && Number.isFinite(audio.energy);

  if (!hasMeasuredAudio) {
    const unvoicedJaw = clamp01(jaw * 1.18);
    dst.jawOpen = unvoicedJaw;
    dst.lipWidth = clamp(1 + 0.28 * spread - 0.28 * pucker - 0.08 * close, 0.72, 1.24);
    dst.lipPucker = pucker;
    dst.lipClose = close;
    dst.energy = unvoicedJaw;
    return dst;
  }

  const rawEnergy = Math.max(0, audio.energy!);
  if (rawEnergy <= AUDIO_SILENCE_GATE) {
    dst.jawOpen = 0;
    dst.lipWidth = 1;
    dst.lipPucker = 0;
    dst.lipClose = 1;
    dst.energy = 0;
    return dst;
  }

  const env = Math.min(1, Math.pow(rawEnergy, 0.72));
  const open =
    audio.openness !== undefined && Number.isFinite(audio.openness)
      ? clamp01(audio.openness)
      : 0.72;
  const acousticJaw = clamp01(env * (0.34 + 0.72 * open));
  const articulation = clamp01(Math.max(jaw, close, pucker) / 0.12);
  const articulatedShape = clamp((0.44 + 0.76 * jaw) * (1 - 0.56 * close), 0.32, 1.16);
  const visemeShape = 0.78 * (1 - articulation) + articulatedShape * articulation;

  const visemeWidth = 1 + 0.28 * spread - 0.3 * pucker - 0.08 * close;
  const acousticWidth = 1.14 - 0.28 * open;

  dst.jawOpen = clamp01(acousticJaw * visemeShape);
  dst.lipWidth = clamp(0.65 * visemeWidth + 0.35 * acousticWidth, 0.68, 1.28);
  dst.lipPucker = clamp01(pucker * (0.5 + 0.5 * env));
  dst.lipClose = clamp01(close * (1 - 0.35 * acousticJaw));
  dst.energy = env;
  return dst;
}
