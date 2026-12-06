import { AdaptiveVAD } from '../AdaptiveVAD.js';
import { EnvironmentalCalibrator } from '../EnvironmentalCalibrator.js';
import type { AdaptiveVADConfig } from '../AdaptiveVAD.js';
import type { CalibrationConfig } from '../EnvironmentalCalibrator.js';
import type { SpeechVadDecision, SpeechVadProvider } from '../../speech/types.js';

/** Root mean square energy of one frame, the measure `AdaptiveVAD` and `EnvironmentalCalibrator` use. */
function frameRms(frame: Float32Array): number {
  let sumOfSquares = 0;
  for (let i = 0; i < frame.length; i++) sumOfSquares += frame[i] * frame[i];
  return frame.length === 0 ? 0 : Math.sqrt(sumOfSquares / frame.length);
}

/**
 * Configuration for the {@link BuiltInAdaptiveVadProvider}.
 *
 * All fields are optional — sensible defaults are applied for 16kHz mono
 * audio with 20ms frames (the standard voice pipeline configuration).
 *
 * @see {@link BuiltInAdaptiveVadProvider} for usage examples
 * See `AdaptiveVADConfig` for detailed VAD tuning parameters.
 * See `CalibrationConfig` for environmental calibration settings.
 */
export interface BuiltInAdaptiveVadProviderConfig {
  /**
   * Audio sample rate in Hz. Must match the actual audio stream.
   * @default 16_000 (16 kHz, standard for voice processing)
   */
  sampleRate?: number;

  /**
   * Duration of each audio frame in milliseconds. Determines the number
   * of samples expected in each `processFrame()` call.
   * At 16kHz with 20ms frames, each frame is 320 samples.
   * @default 20
   */
  frameDurationMs?: number;

  /**
   * Environmental calibration settings. Controls how the noise floor and
   * spectral profile are estimated from ambient audio.
   *
   * See `CalibrationConfig` for available options.
   */
  calibration?: CalibrationConfig;

  /**
   * VAD algorithm configuration. Controls speech detection thresholds,
   * minimum speech duration, hangover period, etc.
   *
   * See `AdaptiveVADConfig` for available options.
   */
  vad?: AdaptiveVADConfig;
}

/**
 * Built-in voice activity detection (VAD) provider backed by the
 * `AdaptiveVAD` engine and `EnvironmentalCalibrator`.
 *
 * This is the default VAD provider in AgentOS and requires no external
 * dependencies or API keys. It operates entirely locally on raw audio frames.
 *
 * ## How It Works
 *
 * 1. The constructor seeds the `EnvironmentalCalibrator` for raw PCM
 *    (`initializeForPcm()`: a quiet room, a noise floor of 0.005 RMS), so the
 *    `AdaptiveVAD` starts from that profile's thresholds and no Web Audio is needed.
 * 2. Each frame of the room's noise goes to the calibrator's
 *    `continuousAdaptation()`, which re-estimates the noise floor from those
 *    frames (no spectral analysis) and updates the profile when the room changes.
 *    A frame the VAD judges speech, a frame while speech is in progress and a
 *    frame whose own energy clears the speech threshold (the onset of speech,
 *    before the smoothing catches it) are left out, so the user's voice does
 *    not raise the floor.
 * 3. The `AdaptiveVAD` takes each new profile's thresholds — louder rooms get
 *    higher thresholds to avoid false positives.
 * 4. Each `processFrame()` call returns a {@link SpeechVadDecision} with
 *    `isSpeech`, the frame's `confidence` (0.5 to 1, see `VADResult.confidence`),
 *    the raw VAD result, and the current noise profile.
 *
 * ## Configuration Defaults
 *
 * - Sample rate: 16 kHz (standard for voice pipelines)
 * - Frame duration: 20ms (320 samples per frame)
 * - VAD and calibration: Use sensible defaults from the underlying engines
 *
 * @see {@link BuiltInAdaptiveVadProviderConfig} for configuration options
 * See `AdaptiveVAD` for the underlying VAD algorithm.
 * See `EnvironmentalCalibrator` for the noise profiling engine.
 *
 * @example
 * ```ts
 * const vad = new BuiltInAdaptiveVadProvider({
 *   sampleRate: 16_000,
 *   frameDurationMs: 20,
 *   vad: { minSpeechDurationMs: 100 },
 * });
 *
 * const frame = new Float32Array(320); // 20ms at 16kHz
 * // ... fill frame with audio samples ...
 * const decision = vad.processFrame(frame);
 * if (decision.isSpeech) {
 *   console.log(`Speech detected (confidence: ${decision.confidence})`);
 * }
 * ```
 */
export class BuiltInAdaptiveVadProvider implements SpeechVadProvider {
  /** Unique provider identifier used for registration and resolution. */
  public readonly id = 'agentos-adaptive-vad';

  /** Human-readable display name for UI and logging. */
  public readonly displayName = 'AgentOS Adaptive VAD';

  /**
   * Environmental calibrator that estimates the ambient noise profile.
   * Shared with the VAD engine for dynamic threshold adaptation.
   */
  private readonly calibrator: EnvironmentalCalibrator;

  /**
   * Adaptive VAD engine that performs frame-by-frame speech detection
   * using the calibrator's noise profile for dynamic thresholding.
   */
  private readonly vad: AdaptiveVAD;

  /**
   * Creates a new BuiltInAdaptiveVadProvider.
   *
   * Initializes both the environmental calibrator and the adaptive VAD
   * engine with the provided or default configuration.
   *
   * @param config - Optional VAD configuration. All fields default to
   *   standard values suitable for 16kHz mono voice audio.
   *
   * @example
   * ```ts
   * // Default configuration (16kHz, 20ms frames)
   * const vad = new BuiltInAdaptiveVadProvider();
   *
   * // Custom configuration
   * const vad = new BuiltInAdaptiveVadProvider({
   *   sampleRate: 48_000,
   *   frameDurationMs: 10,
   *   vad: { minSpeechDurationMs: 200 },
   * });
   * ```
   */
  constructor(config: BuiltInAdaptiveVadProviderConfig = {}) {
    this.calibrator = new EnvironmentalCalibrator({
      sampleRate: config.sampleRate ?? 16_000,
      ...(config.calibration ?? {}),
    });
    // Seeded before the VAD is made, so the VAD starts from the seed's thresholds.
    this.calibrator.initializeForPcm();
    this.vad = new AdaptiveVAD(config.vad ?? {}, this.calibrator, config.frameDurationMs ?? 20);
  }

  /**
   * Process a single audio frame and return a speech/non-speech decision.
   *
   * This method must be called sequentially with consecutive audio frames.
   * The VAD maintains internal state (speech onset tracking, hangover counters)
   * that depends on temporal continuity between frames.
   *
   * @param frame - A Float32Array of audio samples for one frame. The expected
   *   length is `sampleRate * frameDurationMs / 1000` (e.g. 320 for 16kHz/20ms).
   *   Samples should be normalized to the range [-1.0, 1.0].
   * @returns A decision object with `isSpeech`, `confidence`, the raw VAD result,
   *   and the current environmental noise profile. A frame of the room's noise
   *   (not speech, outside speech in progress, its own energy under the speech
   *   threshold) is also fed to the calibrator's continuous adaptation.
   *
   * @example
   * ```ts
   * const frame = new Float32Array(320);
   * // ... fill with audio samples ...
   * const decision = vad.processFrame(frame);
   * console.log(decision.isSpeech, decision.confidence);
   * ```
   */
  processFrame(frame: Float32Array): SpeechVadDecision {
    const result = this.vad.processFrame(frame);
    // Only the room's noise adapts the floor: no frame judged speech, none while speech is in progress, and none whose
    // own energy clears the speech threshold, such as the onset of speech the smoothing has not caught up with yet.
    // `result.frameEnergy` is the smoothed energy, so the frame's own RMS is measured here.
    if (
      !result.isSpeech &&
      !this.vad.getCurrentState().isSpeaking &&
      frameRms(frame) <= result.currentSpeechThreshold
    ) {
      this.calibrator.continuousAdaptation(frame);
    }
    return {
      isSpeech: result.isSpeech,
      confidence: result.confidence,
      result,
      profile: this.calibrator.getCurrentProfile(),
    };
  }

  /**
   * Reset the VAD state for a new audio session.
   *
   * Clears internal counters (speech onset tracking, hangover timers) so the
   * VAD starts fresh. Should be called when starting a new conversation turn
   * or after a significant audio gap. Does NOT reset the environmental
   * calibrator — the noise profile persists across resets.
   *
   * @example
   * ```ts
   * // Start a new conversation turn
   * vad.reset();
   * ```
   */
  reset(): void {
    this.vad.resetState();
  }

  /**
   * Returns the current environmental noise profile estimated by the calibrator.
   *
   * The noise profile holds the noise floor (`baselineRMS`), its spread
   * (`noiseStdDev`), the room's class (`environmentType`), the thresholds it
   * suggests and a confidence. The provider seeds it when it is made, so it is
   * never `null` here; the type keeps `null` from the calibrator's signature.
   *
   * @returns The current noise profile.
   *
   * @example
   * ```ts
   * const profile = vad.getNoiseProfile();
   * if (profile) {
   *   console.log(`Noise floor: ${profile.baselineRMS} (${profile.environmentType})`);
   * }
   * ```
   */
  getNoiseProfile() {
    return this.calibrator.getCurrentProfile();
  }
}
