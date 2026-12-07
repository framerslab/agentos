import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SilenceDetector, type SilenceDetectorConfig } from '../SilenceDetector';
import type { VADResult } from '../AdaptiveVAD';

const frame: VADResult = { isSpeech: false, frameEnergy: 0, currentSpeechThreshold: 0.02, currentSilenceThreshold: 0.01 };

describe('SilenceDetector', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps the defaults the docs state when given nothing', () => {
    const detector = new SilenceDetector();
    expect(detector.getConfig()).toEqual({
      significantPauseThresholdMs: 1500,
      utteranceEndThresholdMs: 3000,
      minSilenceTimeToConsiderAfterSpeech: 500,
      silenceCheckIntervalMs: 250,
    });
  });

  it.each([
    'significantPauseThresholdMs',
    'utteranceEndThresholdMs',
    'minSilenceTimeToConsiderAfterSpeech',
    'silenceCheckIntervalMs',
  ] as const)('holds 0 when %s is set to 0', (key) => {
    const config: SilenceDetectorConfig = {};
    config[key] = 0;
    const detector = new SilenceDetector(config);
    expect(detector.getConfig()[key]).toBe(0);
    detector.dispose();
  });

  it('lowers a setting that contradicts the order of the others no further than the setting above it', () => {
    // A pause after the utterance end cannot fire: it is lowered to the utterance end, and the wait after speech with it.
    const detector = new SilenceDetector({ utteranceEndThresholdMs: 200 });
    const config = detector.getConfig();
    expect(config.utteranceEndThresholdMs).toBe(200);
    expect(config.significantPauseThresholdMs).toBe(200);
    expect(config.minSilenceTimeToConsiderAfterSpeech).toBe(100);
    // The orders the earlier floors already gave are kept.
    expect(new SilenceDetector({ utteranceEndThresholdMs: 1200 }).getConfig().significantPauseThresholdMs).toBe(700);
    expect(new SilenceDetector({ significantPauseThresholdMs: 400 }).getConfig().minSilenceTimeToConsiderAfterSpeech).toBe(200);
  });

  it('reports a pause at the first check after speech when the pause threshold and the wait after speech are 0', () => {
    const detector = new SilenceDetector({
      significantPauseThresholdMs: 0,
      minSilenceTimeToConsiderAfterSpeech: 0,
      utteranceEndThresholdMs: 1000,
      silenceCheckIntervalMs: 10,
    });
    const pauses: number[] = [];
    const ends: number[] = [];
    detector.on('significant_pause_detected', (ms) => pauses.push(ms));
    detector.on('utterance_end_detected', (ms) => ends.push(ms));

    detector.handleSpeechStart(frame);
    detector.handleSpeechEnd(frame, 400);
    vi.advanceTimersByTime(10);

    expect(pauses).toEqual([10]);
    expect(ends).toEqual([]);

    vi.advanceTimersByTime(1000);
    expect(ends).toHaveLength(1);
    detector.dispose();
  });
});
