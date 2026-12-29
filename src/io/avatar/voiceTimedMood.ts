/**
 * @module io/avatar/voiceTimedMood
 *
 * Pure, DOM-free voice-clock facial expression hold controller.
 *
 * Implements the Wilds Live Face expression timing contract:
 * - Holds each non-acute phrase expression for at least {@link EXPRESSION_HOLD_MS}
 *   (`800 ms` wall time) so rapid speech clauses or playback-rate multipliers
 *   never flicker facial expressions.
 * - While a voice clip is decoding ({@link VoiceTimedMoodStepInput.pendingKey}),
 *   holds the settled expression for up to {@link IDLE_SETTLE_MS} (`1200 ms`)
 *   so incoming text does not flash a mood before audible speech begins, and
 *   resets that window when a new `pendingKey` preempts an earlier decode.
 * - Unlocks cue `0` of the spoken phrase track immediately when `voiceActive`
 *   transitions from `false` to `true`.
 * - Pins sustained acute overrides (e.g. exposed bluff or curse shock) for
 *   their active span without corrupting the underlying hold or pending timers.
 */

/** Minimum wall-clock duration (ms) an ordinary expression stands before the next. */
export const EXPRESSION_HOLD_MS = 800;

/** Maximum duration (ms) to wait on a pending voice decode before settling to posture mood. */
export const IDLE_SETTLE_MS = 1200;

/** Per-step inputs for {@link VoiceTimedMoodController.step}. */
export interface VoiceTimedMoodStepInput<TMood extends string = string> {
  /** Monotonic wall-clock timestamp in milliseconds (e.g. `performance.now()`). */
  readonly nowMs: number;
  /** Baseline posture mood uncontaminated by whole-line speech text inference. */
  readonly postureMood: TMood;
  /** Phrase-aligned mood sampled at the current clip timestamp, if any. */
  readonly trackMood?: TMood | null;
  /** Sustained acute override mood (e.g. public reaction or curse shock) that wins immediately while set. */
  readonly acuteOverride?: TMood | null;
  /** True while audible voice playback is actively advancing on the audio clock. */
  readonly voiceActive: boolean;
  /** Active in-flight decoding clip key for this speaker, or `null`/`''` when none is pending. */
  readonly pendingKey?: string | null;
  /** True when an unvoiced text track (e.g. muted play or silent partner signal) should step phrase moods. */
  readonly unvoicedSpeech?: boolean;
  /** When true (e.g. `prefers-reduced-motion: reduce`), applies target mood immediately with zero hold. */
  readonly immediate?: boolean;
}

/** Stateful zero-allocation voice-timed mood controller. */
export interface VoiceTimedMoodController<TMood extends string = string> {
  /** Latest settled non-acute mood. */
  readonly current: TMood;
  /** Timestamp (ms) when {@link current} took effect (`-Infinity` before first step). */
  readonly sinceMs: number;
  /** Reset settled mood and clear all pending decode state. */
  reset(mood: TMood, nowMs?: number): void;
  /** Advance controller at `input.nowMs` and return the mood to display on this frame. */
  step(input: VoiceTimedMoodStepInput<TMood>): TMood;
}

/**
 * Create a stateful {@link VoiceTimedMoodController} initialized to `initialMood`.
 *
 * Uses a non-inferring parameter type so unparameterized calls such as
 * `createVoiceTimedMoodController('neutral')` widen `TMood` to `string` while
 * explicit unions (`createVoiceTimedMoodController<MyMood>('neutral')`) check
 * `initialMood` strictly against `MyMood`.
 */
type NoInferMood<T> = [T][T extends unknown ? 0 : never];

export function createVoiceTimedMoodController<TMood extends string = string>(
  initialMood: NoInferMood<TMood>,
): VoiceTimedMoodController<TMood> {
  let shown: TMood = initialMood;
  let sinceMs = -Infinity;
  let pendingSinceMs = Number.NaN;
  let lastPendingKey: string | null = null;
  let wasVoiceActive = false;
  let voiceUnlockPending = false;

  return {
    get current() {
      return shown;
    },
    get sinceMs() {
      return sinceMs;
    },
    reset(mood: TMood, nowMs?: number) {
      shown = mood;
      sinceMs = nowMs !== undefined && Number.isFinite(nowMs) ? nowMs : -Infinity;
      pendingSinceMs = Number.NaN;
      lastPendingKey = null;
      wasVoiceActive = false;
      voiceUnlockPending = false;
    },
    step(input: VoiceTimedMoodStepInput<TMood>): TMood {
      const { nowMs } = input;
      if (!Number.isFinite(nowMs)) {
        return shown;
      }

      if (Number.isFinite(sinceMs) && nowMs < sinceMs) {
        sinceMs = nowMs;
      }
      if (Number.isFinite(pendingSinceMs) && nowMs < pendingSinceMs) {
        pendingSinceMs = nowMs;
      }

      const pKey =
        !input.voiceActive && typeof input.pendingKey === 'string' && input.pendingKey.length > 0
          ? input.pendingKey
          : null;
      if (pKey !== null) {
        if (pKey !== lastPendingKey || !Number.isFinite(pendingSinceMs)) {
          lastPendingKey = pKey;
          pendingSinceMs = nowMs;
        }
      } else {
        lastPendingKey = null;
        pendingSinceMs = Number.NaN;
      }

      if (input.voiceActive && !wasVoiceActive) {
        voiceUnlockPending = true;
      } else if (!input.voiceActive) {
        voiceUnlockPending = false;
      }
      wasVoiceActive = input.voiceActive;

      if (input.immediate) {
        const nonAcuteTarget =
          (input.voiceActive || input.unvoicedSpeech) && input.trackMood
            ? input.trackMood
            : input.postureMood;
        if (nonAcuteTarget !== shown || !Number.isFinite(sinceMs)) {
          shown = nonAcuteTarget;
          sinceMs = nowMs;
        }
        voiceUnlockPending = false;
        return input.acuteOverride ?? shown;
      }

      // Anchor initial mount timestamp before any acute return so subsequent clock jumps stay bounded.
      if (!Number.isFinite(sinceMs)) {
        const initialCandidate =
          (input.voiceActive || input.unvoicedSpeech) && input.trackMood
            ? input.trackMood
            : pKey !== null
              ? shown
              : input.postureMood;
        shown = initialCandidate;
        sinceMs = nowMs;
        if (input.acuteOverride == null) {
          voiceUnlockPending = false;
        }
      }

      if (input.acuteOverride != null) {
        return input.acuteOverride;
      }

      if (pKey !== null && nowMs - pendingSinceMs < IDLE_SETTLE_MS) {
        return shown;
      }

      const candidate =
        (input.voiceActive || input.unvoicedSpeech) && input.trackMood
          ? input.trackMood
          : input.postureMood;

      const unlockNow = voiceUnlockPending;
      voiceUnlockPending = false;

      if (candidate !== shown && (unlockNow || nowMs - sinceMs >= EXPRESSION_HOLD_MS)) {
        shown = candidate;
        sinceMs = nowMs;
      } else if (unlockNow) {
        sinceMs = nowMs;
      }

      return shown;
    },
  };
}
