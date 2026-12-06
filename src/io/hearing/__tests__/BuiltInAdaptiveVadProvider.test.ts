import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BuiltInAdaptiveVadProvider } from '../providers/BuiltInAdaptiveVadProvider';

const level = (value: number) => Float32Array.from({ length: 320 }, () => value);

describe('BuiltInAdaptiveVadProvider in Node, with no Web Audio', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(2_000_000);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('starts from the raw PCM seed profile and its thresholds', () => {
    const vad = new BuiltInAdaptiveVadProvider();
    const profile = vad.getNoiseProfile();
    expect(profile).not.toBeNull();
    expect(profile!.baselineRMS).toBeCloseTo(0.005, 6);

    const decision = vad.processFrame(level(0));
    expect(decision.profile).toEqual(profile);
    expect(decision.result!.currentSpeechThreshold).toBeCloseTo(profile!.suggestedSpeechThreshold, 6);
    expect(decision.result!.currentSilenceThreshold).toBeCloseTo(profile!.suggestedSilenceThreshold, 6);
  });

  it("follows the room's noise from its non-speech frames and moves the VAD's thresholds with it", () => {
    const vad = new BuiltInAdaptiveVadProvider({ calibration: { minRmsSamplesForContinuousUpdate: 5, rmsHistoryBufferSize: 5 } });
    const seed = vad.getNoiseProfile()!;
    // A steady hum below the seed's speech threshold: not speech, but louder than the seed's floor.
    const hum = level(0.012);
    expect(0.012).toBeLessThan(seed.suggestedSpeechThreshold);

    for (let i = 0; i < 5; i++) expect(vad.processFrame(hum).isSpeech).toBe(false);
    vi.setSystemTime(2_001_000); // the calibrator's first update interval
    const decision = vad.processFrame(hum);

    expect(decision.isSpeech).toBe(false);
    const adapted = vad.getNoiseProfile()!;
    expect(adapted.baselineRMS).toBeCloseTo(0.012, 5);
    expect(adapted.suggestedSpeechThreshold).toBeGreaterThan(seed.suggestedSpeechThreshold);
    expect(vad.processFrame(hum).result!.currentSpeechThreshold).toBeCloseTo(adapted.suggestedSpeechThreshold, 6);
  });

  it('leaves speech frames out of the noise estimate', () => {
    const vad = new BuiltInAdaptiveVadProvider({
      vad: { minSpeechDurationMs: 0 },
      calibration: { minRmsSamplesForContinuousUpdate: 1, rmsHistoryBufferSize: 1 },
    });
    const seed = vad.getNoiseProfile()!;
    vi.setSystemTime(2_001_000);
    expect(vad.processFrame(level(0.3)).isSpeech).toBe(true);
    expect(vad.getNoiseProfile()!.baselineRMS).toBe(seed.baselineRMS);
  });

  it('leaves the onset of speech out of the noise estimate while the smoothing still judges it silence', () => {
    const vad = new BuiltInAdaptiveVadProvider({ calibration: { minRmsSamplesForContinuousUpdate: 1, rmsHistoryBufferSize: 1 } });
    const seed = vad.getNoiseProfile()!;
    for (let i = 0; i < 3; i++) vad.processFrame(level(0));
    vi.setSystemTime(2_001_000); // the calibrator's first update interval

    // Smoothed over three frames the onset is 0.01, under the seed's speech threshold, though the frame itself is 0.03.
    const onset = vad.processFrame(level(0.03));
    expect(onset.isSpeech).toBe(false);
    // `frameEnergy` reports the smoothed energy, under the threshold; the frame's own RMS (0.03) is over it.
    expect(onset.result!.frameEnergy).toBeCloseTo(0.01, 6);
    expect(onset.result!.frameEnergy).toBeLessThan(onset.result!.currentSpeechThreshold);
    expect(0.03).toBeGreaterThan(onset.result!.currentSpeechThreshold);
    expect(vad.getNoiseProfile()!.baselineRMS).toBe(seed.baselineRMS);
    // So the speech that follows is still heard as speech.
    expect(vad.processFrame(level(0.03)).isSpeech).toBe(true);
  });

  it('reports the confidence of each decision', () => {
    const vad = new BuiltInAdaptiveVadProvider();
    const decision = vad.processFrame(level(0));
    expect(decision.confidence).toBe(1);
    expect(decision.confidence).toBe(decision.result!.confidence);
  });
});
