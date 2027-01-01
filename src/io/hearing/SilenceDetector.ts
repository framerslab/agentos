// hearing/SilenceDetector.ts

import { EventEmitter } from 'events';
import { VADResult } from './AdaptiveVAD'; // VADResult from AdaptiveVAD.ts
import { createContentSafeConsole } from '../../core/logging/contentSafeConsole.js';

/** This module's fixed diagnostic origin; no runtime name enters telemetry. */
const console = createContentSafeConsole('voice');

/**
 * @fileoverview Intelligent silence detection for continuous listening scenarios.
 * Interprets events and states from AdaptiveVAD to determine meaningful silences
 * like pauses and utterance endings, suitable for a web-based client.
 * @module hearing/SilenceDetector
 */

/**
 * Configuration for the SilenceDetector.
 *
 * Every setting is optional. An absent setting takes its default; a value the host passes is kept as given, 0
 * included, except that a setting which contradicts the order of the one above it is lowered under that one (see the
 * constructor).
 */
export interface SilenceDetectorConfig {
  /**
   * Minimum duration of continuous silence (ms) after speech has ended
   * to be considered a "significant pause". This might indicate the user is thinking
   * or expecting a response.
   * @default 1500 ms
   */
  significantPauseThresholdMs?: number;

  /**
   * Maximum duration of continuous silence (ms) after speech has ended
   * before considering the user's utterance fully complete.
   * This should typically be longer than `significantPauseThresholdMs`.
   * @default 3000 ms
   */
  utteranceEndThresholdMs?: number;

  /**
   * After VAD signals `speech_start`, how long (ms) must silence persist
   * before it's considered for `significant_pause` or `utterance_end`.
   * This prevents cutting off very short speech segments immediately if followed by silence.
   * Should be less than `significantPauseThresholdMs`.
   * @default 500 ms
   */
  minSilenceTimeToConsiderAfterSpeech?: number;

  /**
   * Polling interval in milliseconds to check silence duration if no new VAD events occur.
   * This ensures long silences are detected even if VAD remains in a 'no_voice_activity' state.
   * 0 checks on every timer tick (about once a millisecond in Node).
   * @default 250 ms
   */
  silenceCheckIntervalMs?: number;
}

/**
 * Events emitted by the SilenceDetector.
 */
export interface SilenceDetectorEvents {
  /** Emitted when a significant pause is detected after speech. */
  'significant_pause_detected': (pauseDurationMs: number) => void;
  /** Emitted when an utterance is considered ended due to prolonged silence after speech. */
  'utterance_end_detected': (totalSilenceDurationMs: number) => void;
  /** Emitted when VAD indicates silence immediately following a speech segment. */
  'post_speech_silence_started': () => void;
}

/**
 * SilenceDetector - Interprets VAD events to detect meaningful conversational silences.
 *
 * Two classes run one. `AcousticEndpointDetector` (a voice session's `turnDetection: 'acoustic'`) ends a turn with
 * it: its `utterance_end_detected` becomes the detector's `turn_complete` with `reason: 'silence_timeout'`.
 * `SpeechSession` finalizes an utterance with it, reason `'silence-timeout'`. `HeuristicEndpointDetector` (a voice
 * session's default) and the call profile's `defaultAudioEndpoint()` do not use it: they end a turn on the speech ends
 * they are given and their own `silenceTimeoutMs`.
 */
export class SilenceDetector extends EventEmitter {
  private config: Required<SilenceDetectorConfig>;
  private vadIsCurrentlySpeaking: boolean = false; // Tracks VAD's speaking state
  private silenceAfterSpeechStartTimeMs: number | null = null; // When silence began *after* speech
  private lastSpeechEndTimeMs: number | null = null; // When VAD last reported speech_end or transitioned to no_voice_activity
  
  private significantPauseAlreadyEmitted: boolean = false;
  private silenceCheckIntervalTimer: NodeJS.Timeout | null = null;

  public override on<U extends keyof SilenceDetectorEvents>(event: U, listener: SilenceDetectorEvents[U]): this {
    return super.on(event, listener);
  }

  public override emit<U extends keyof SilenceDetectorEvents>(event: U, ...args: Parameters<SilenceDetectorEvents[U]>): boolean {
    return super.emit(event, ...args);
  }

  /**
   * Creates a new SilenceDetector instance.
   * @param {SilenceDetectorConfig} config - Configuration options.
   */
  constructor(config: SilenceDetectorConfig = {}) {
    super();
    // `??`, not `||`: 0 is a value a host can set, and only an absent setting takes its default.
    this.config = {
      significantPauseThresholdMs: config.significantPauseThresholdMs ?? 1500,
      utteranceEndThresholdMs: config.utteranceEndThresholdMs ?? 3000,
      minSilenceTimeToConsiderAfterSpeech: config.minSilenceTimeToConsiderAfterSpeech ?? 500,
      silenceCheckIntervalMs: config.silenceCheckIntervalMs ?? 250,
    };

    // A setting that contradicts the order of the one above it is lowered: the pause to 500 ms under the utterance end,
    // the wait after speech to 200 ms under the pause. The floors (500 ms and 100 ms) never lift a setting above the one it
    // must stay under: an utterance end of 200 ms gives a pause of 200 ms. Equal values of 0 already hold that order.
    const pause = Math.max(Math.min(500, this.config.utteranceEndThresholdMs), this.config.utteranceEndThresholdMs - 500);
    if (this.config.significantPauseThresholdMs >= this.config.utteranceEndThresholdMs && pause !== this.config.significantPauseThresholdMs) {
      console.warn("SilenceDetectorConfig: significantPauseThresholdMs should be less than utteranceEndThresholdMs. Adjusting.");
      this.config.significantPauseThresholdMs = pause;
    }
    const wait = Math.max(Math.min(100, this.config.significantPauseThresholdMs), this.config.significantPauseThresholdMs - 200);
    if (this.config.minSilenceTimeToConsiderAfterSpeech >= this.config.significantPauseThresholdMs && wait !== this.config.minSilenceTimeToConsiderAfterSpeech) {
        console.warn("SilenceDetectorConfig: minSilenceTimeToConsiderAfterSpeech should be less than significantPauseThresholdMs. Adjusting.");
        this.config.minSilenceTimeToConsiderAfterSpeech = wait;
    }
  }

  /**
   * The settings the detector runs with: each one the host passed, 0 included, or its default, after the order
   * adjustment the constructor makes.
   */
  public getConfig(): Readonly<Required<SilenceDetectorConfig>> {
    return { ...this.config };
  }

  // --- Public methods to be called by AudioProcessor based on VAD events ---

  /**
   * Handles the `speech_start` event from AdaptiveVAD.
   * @param {VADResult} _vadResult - The VAD result associated with speech start.
   */
  public handleSpeechStart(_vadResult: VADResult): void {
    // console.debug("SilenceDetector: VAD Speech Start");
    this.vadIsCurrentlySpeaking = true;
    this.clearSilenceState(); // Reset silence tracking
    this.stopSilenceCheckTimer();
  }

  /**
   * Handles the `voice_activity` event from AdaptiveVAD.
   * Call this for every frame VAD identifies as speech.
   * @param {VADResult} _vadResult - The VAD result for the active voice frame.
   */
  public handleVoiceActivity(_vadResult: VADResult): void {
    // console.debug("SilenceDetector: VAD Voice Activity");
    this.vadIsCurrentlySpeaking = true; // Reaffirm
    this.clearSilenceState(); // Ongoing speech resets any incipient silence
    this.stopSilenceCheckTimer();
    this.lastSpeechEndTimeMs = null; // No definitive speech end yet
  }

  /**
   * Handles the `no_voice_activity` event from AdaptiveVAD.
   * Call this for every frame VAD identifies as non-speech.
   * @param {VADResult} _vadResult - The VAD result for the non-speech frame.
   */
  public handleNoVoiceActivity(_vadResult: VADResult): void {
    // console.debug("SilenceDetector: VAD No Voice Activity");
    if (this.vadIsCurrentlySpeaking) { // This means speech just transitioned to silence
        // This is the first moment of silence AFTER speech
        this.vadIsCurrentlySpeaking = false; // VAD is no longer reporting active speech frames
        this.lastSpeechEndTimeMs = Date.now(); // Mark when VAD reported end of active speech signal
        
        if (!this.silenceAfterSpeechStartTimeMs) {
            this.silenceAfterSpeechStartTimeMs = this.lastSpeechEndTimeMs;
            this.significantPauseAlreadyEmitted = false;
            this.emit('post_speech_silence_started');
            // console.debug(`SilenceDetector: Post-speech silence started at ${this.silenceAfterSpeechStartTimeMs}`);
        }
        this.startSilenceCheckTimer(); // Start checking for pause/utterance end
    } else if (this.silenceAfterSpeechStartTimeMs) {
        // Silence continues after speech, timer will handle checks.
        // Ensure timer is running if it somehow stopped.
        this.startSilenceCheckTimer();
    }
    // If !this.vadIsCurrentlySpeaking and !this.silenceAfterSpeechStartTimeMs, it's just ongoing silence before any speech, which we don't act on.
  }

  /**
   * Handles the `speech_end` event from AdaptiveVAD.
   * This signifies VAD has determined a speech segment is over due to its internal pause limits.
   * @param {VADResult} _vadResult - The VAD result associated with speech end.
   * @param {number} _speechDurationMs - The duration of the speech segment as determined by VAD.
   */
  public handleSpeechEnd(_vadResult: VADResult, _speechDurationMs: number): void {
    // console.debug(`SilenceDetector: VAD Speech End. Duration: ${speechDurationMs}ms`);
    this.vadIsCurrentlySpeaking = false;
    this.lastSpeechEndTimeMs = Date.now(); // Mark when VAD confirmed speech segment end

    if (!this.silenceAfterSpeechStartTimeMs) {
      this.silenceAfterSpeechStartTimeMs = this.lastSpeechEndTimeMs;
      this.significantPauseAlreadyEmitted = false;
      this.emit('post_speech_silence_started');
      // console.debug(`SilenceDetector: Post-speech silence started (after VAD speech_end) at ${this.silenceAfterSpeechStartTimeMs}`);
    }
    this.startSilenceCheckTimer(); // Start checking for further pause/utterance end
  }

  // --- Internal logic ---

  private clearSilenceState(): void {
    this.silenceAfterSpeechStartTimeMs = null;
    this.significantPauseAlreadyEmitted = false;
    this.lastSpeechEndTimeMs = null;
  }

  private startSilenceCheckTimer(): void {
    if (this.silenceCheckIntervalTimer) return; // Already running

    this.silenceCheckIntervalTimer = setInterval(() => {
      this.checkSilenceDuration();
    }, this.config.silenceCheckIntervalMs);
    // console.debug("SilenceDetector: Silence check timer started.");
  }

  private stopSilenceCheckTimer(): void {
    if (this.silenceCheckIntervalTimer) {
      clearInterval(this.silenceCheckIntervalTimer);
      this.silenceCheckIntervalTimer = null;
      // console.debug("SilenceDetector: Silence check timer stopped.");
    }
  }

  /**
   * Called periodically by the interval timer to check current silence duration.
   */
  private checkSilenceDuration(): void {
    if (!this.silenceAfterSpeechStartTimeMs || this.vadIsCurrentlySpeaking) {
      // If speech has resumed or silence never really started after speech, stop checking.
      this.stopSilenceCheckTimer();
      this.clearSilenceState();
      return;
    }

    const now = Date.now();
    const silenceDurationMs = now - this.silenceAfterSpeechStartTimeMs;

    // Ensure enough time has passed since actual speech ended, as per config
    if (this.lastSpeechEndTimeMs && (now - this.lastSpeechEndTimeMs < this.config.minSilenceTimeToConsiderAfterSpeech)) {
        // console.debug(`SilenceDetector: Waiting for minSilenceTimeToConsiderAfterSpeech (${silenceDurationMs}ms / ${this.config.minSilenceTimeToConsiderAfterSpeech}ms)`);
        return; // Not enough silence yet post-speech to consider it for major events.
    }


    // Check for utterance_end first, as it's the longer duration
    if (silenceDurationMs >= this.config.utteranceEndThresholdMs) {
      this.emit('utterance_end_detected', silenceDurationMs);
      // console.debug(`SilenceDetector: Utterance end detected. Duration: ${silenceDurationMs}ms`);
      this.clearSilenceState(); // Reset for next utterance
      this.stopSilenceCheckTimer(); // Stop checking once utterance ended
      return; // Important: return after utterance end to not also emit significant_pause
    }

    // Check for significant_pause
    if (!this.significantPauseAlreadyEmitted &&
        silenceDurationMs >= this.config.significantPauseThresholdMs) {
      this.emit('significant_pause_detected', silenceDurationMs);
      // console.debug(`SilenceDetector: Significant pause detected. Duration: ${silenceDurationMs}ms`);
      this.significantPauseAlreadyEmitted = true; // Emit only once per pause period
    }
  }

  /**
   * Resets the SilenceDetector's internal state.
   * Should be called when a conversation or voice session is fully reset.
   */
  public reset(): void {
    // console.log('🔄 SilenceDetector reset.');
    this.vadIsCurrentlySpeaking = false;
    this.clearSilenceState();
    this.stopSilenceCheckTimer();
  }

  /**
   * Call this when the component is being destroyed to clean up timers.
   */
  public dispose(): void {
    this.stopSilenceCheckTimer();
    // console.log('🗑️ SilenceDetector disposed.');
  }
}
