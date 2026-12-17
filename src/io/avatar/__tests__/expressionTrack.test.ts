import { describe, expect, it } from 'vitest';
import {
  buildExpressionTrack,
  defaultExtractReplySegments,
  type ExpressionVisemeCue,
} from '../expressionTrack.js';

describe('defaultExtractReplySegments', () => {
  it('separates asterisk stage directions from spoken prose', () => {
    const { segments } = defaultExtractReplySegments(
      '*narrows eyes* You missed a detail. *smiles faintly* Look again.',
    );
    expect(segments).toEqual([
      { text: 'narrows eyes', isAction: true },
      { text: 'You missed a detail.', isAction: false },
      { text: 'smiles faintly', isAction: true },
      { text: 'Look again.', isAction: false },
    ]);
  });
});

describe('buildExpressionTrack', () => {
  const sampleInferMood = (
    text: string,
    fallback: string | null | undefined,
    options: { readonly allowRomanticCues: boolean },
  ) => {
    const lower = text.toLowerCase();
    if (lower.includes('smirk') || lower.includes('flirt')) {
      return options.allowRomanticCues ? 'flirty' : 'amused';
    }
    if (lower.includes('laugh') || lower.includes('clever')) return 'amused';
    if (lower.includes('wait') || lower.includes('what')) return 'surprised';
    return fallback ?? 'neutral';
  };

  it('returns an empty track for blank text', () => {
    const track = buildExpressionTrack({ text: '   ', allowRomanticCues: false });
    expect(track.cues).toEqual([]);
    expect(track.phraseStartsSec).toEqual([]);
    expect(track.phraseEndsSec).toEqual([]);
    expect(track.durationSec).toBe(0);
  });

  it('builds phrase-by-phrase cues with romantic cue suppression and allowedMoods', () => {
    const track = buildExpressionTrack({
      text: '*smirks* Clever deduction! Wait, what did you just say?',
      durationSec: 4.5,
      mood: 'thoughtful',
      allowRomanticCues: false,
      allowedMoods: ['thoughtful', 'amused', 'surprised'],
      inferMood: sampleInferMood,
    });
    expect(track.cues.length).toBeGreaterThanOrEqual(2);
    expect(track.cues[0]!.mood).toBe('amused');
    expect(track.cues.some((c) => c.mood === 'surprised')).toBe(true);
    expect(track.cues.every((c) => c.mood !== 'flirty')).toBe(true);
  });

  it('aligns phrase boundaries to viseme pauses when visemes are provided', () => {
    const visemes: ExpressionVisemeCue[] = [
      { t: 0.0, code: 'A' },
      { t: 0.15, code: 'E' },
      { t: 0.3, code: 'L' },
      { t: 0.45, code: 'S' },
      { t: 0.5, code: 'O' },
      { t: 0.7, code: 'M' },
      { t: 0.9, code: 'E' },
    ];
    const track = buildExpressionTrack({
      text: 'First clause here. Second clause now.',
      durationSec: 4.0,
      visemes,
      mood: 'thoughtful',
      allowRomanticCues: false,
    });
    expect(track.phraseStartsSec).toHaveLength(2);
    expect(track.phraseEndsSec).toHaveLength(2);
    expect(track.phraseStartsSec[0]).toBe(0);
    expect(track.phraseStartsSec[1]).toBeGreaterThan(0.5);
    expect(track.phraseEndsSec[0]).toBeLessThanOrEqual(track.phraseStartsSec[1]!);
  });

  it('preserves elapsed cues and converts remaining hold across playbackRate changes', () => {
    const initial = buildExpressionTrack({
      text: '*laughs* That was clever! Wait, what happened next?',
      durationSec: 6.0,
      playbackRate: 1,
      mood: 'thoughtful',
      allowRomanticCues: false,
      inferMood: sampleInferMood,
    });
    const rebuilt = buildExpressionTrack({
      text: '*laughs* That was clever! Wait, what happened next?',
      durationSec: 6.0,
      playbackRate: 1.5,
      currentTimeSec: 0.5,
      previous: initial,
      mood: 'thoughtful',
      allowRomanticCues: false,
      inferMood: sampleInferMood,
    });
    expect(rebuilt.cues[0]).toEqual(initial.cues[0]);
    expect(rebuilt.playbackRate).toBe(1.5);
    expect(rebuilt.hold).toBeDefined();
    expect(rebuilt.hold!.untilSec).toBeCloseTo(0.5 + 0.4 * 1.5, 5);
  });
});
