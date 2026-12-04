import { EventEmitter } from 'node:events';
import { AdaptiveVAD, type AdaptiveVADConfig } from '../hearing/AdaptiveVAD.js';
import { EnvironmentalCalibrator } from '../hearing/EnvironmentalCalibrator.js';
import { copyAudioIdentity, sameVoiceGeneration, type AudioIdentity, type IVadSession,
  type ScopedAudioFrame, type VadFrameEvent, type VoiceGeneration } from './types.js';

/** Classifies scoped PCM frames with the classical adaptive VAD and an offline noise calibrator. */
export class AdaptiveVadSession extends EventEmitter implements IVadSession {
  private identity?: AudioIdentity;
  private detector?: AdaptiveVAD;
  private calibrator?: EnvironmentalCalibrator;
  private durationMs = 0;
  private sampleRate = 0;
  private frameClockMs = Date.now();
  private speech = false;
  private fenced = false;
  private disposed = false;

  constructor(private readonly options: AdaptiveVADConfig = {}) { super(); }

  /** Emits one classification per admitted frame. Changing geometry starts a fresh detector. */
  async pushAudio(frame: ScopedAudioFrame): Promise<void> {
    if (this.disposed) throw new Error('VAD session disposed');
    this.identity ??= copyAudioIdentity(frame);
    const identity = this.identity;
    if (this.fenced || identity.scopeId !== frame.scopeId || identity.callId !== frame.callId || identity.turnId !== frame.turnId ||
      !sameVoiceGeneration(identity.generation, frame.generation)) return;
    if (!Number.isFinite(frame.sampleRate) || frame.sampleRate <= 0 || frame.channels !== 1 || !frame.samples.length) throw new Error('invalid VAD audio');
    const durationMs = frame.samples.length * 1000 / frame.sampleRate;
    if (!this.detector || durationMs !== this.durationMs || frame.sampleRate !== this.sampleRate) {
      this.releaseDetector();
      this.durationMs = durationMs;
      this.sampleRate = frame.sampleRate;
      this.calibrator = new EnvironmentalCalibrator({ sampleRate: frame.sampleRate, enableFrequencyAnalysis: false });
      this.calibrator.initializeForPcm();
      this.detector = new AdaptiveVAD(this.options, this.calibrator, durationMs);
    }
    this.frameClockMs += durationMs;
    const { isSpeech, frameEnergy } = this.detector.processFrame(frame.samples, this.frameClockMs);
    if (!isSpeech) this.calibrator!.continuousAdaptation(frame.samples);
    const committed = this.detector.getCurrentState().isSpeaking;
    const type = committed === this.speech ? 'silence' : committed ? 'speech_start' : 'speech_end';
    this.speech = committed;
    const event: VadFrameEvent = { ...identity, type, speech: isSpeech, energyLevel: frameEnergy, timestamp: Date.now(),
      source: 'vad', sequence: frame.sequence, durationMs };
    this.emit('vad', event);
  }

  /** Drops the detector's retained audio and starts a new input identity. */
  async reset(identity: AudioIdentity): Promise<void> {
    if (this.disposed) throw new Error('VAD session disposed');
    if (this.identity && (this.identity.scopeId !== identity.scopeId || this.identity.callId !== identity.callId)) throw new Error('foreign VAD identity');
    if (this.fenced && this.identity && sameVoiceGeneration(this.identity.generation, identity.generation)) throw new Error('VAD generation fenced');
    this.identity = copyAudioIdentity(identity);
    this.fenced = false;
    this.speech = false;
    this.frameClockMs = Date.now();
    this.releaseDetector();
  }

  /** Stops output for this input generation while admitting a later reset. */
  fence(generation: VoiceGeneration): void {
    if (this.identity && sameVoiceGeneration(this.identity.generation, generation)) {
      this.fenced = true;
      this.speech = false;
      this.releaseDetector();
    }
  }

  /** Frames are classified synchronously, so there is no queued work to flush. */
  async flush(): Promise<void> {}

  /** Releases the noise calibrator and every detector listener. */
  async dispose(): Promise<void> {
    this.disposed = true;
    this.identity = undefined;
    this.releaseDetector();
    this.removeAllListeners();
  }

  private releaseDetector(): void {
    this.detector?.removeAllListeners();
    this.calibrator?.removeAllListeners();
    this.detector = undefined;
    this.calibrator = undefined;
  }
}
