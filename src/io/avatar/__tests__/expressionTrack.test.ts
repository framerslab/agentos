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

  it('ignores markdown bold double-asterisks in defaultExtractReplySegments', () => {
    const { segments } = defaultExtractReplySegments('This is **very important** news.');
    expect(segments).toEqual([{ text: 'This is **very important** news.', isAction: false }]);
  });

  it('never emits adjacent duplicate moods when pruning a short opening cue', () => {
    const track = buildExpressionTrack({
      text: 'Wait! Clever! Wait!',
      durationSec: 2.5,
      playbackRate: 1,
      mood: 'thoughtful',
      allowRomanticCues: false,
      inferMood: sampleInferMood,
    });
    for (let i = 1; i < track.cues.length; i++) {
      expect(track.cues[i]!.mood).not.toBe(track.cues[i - 1]!.mood);
    }
  });

  it('keeps viseme-aligned phrase bounds monotonic even under skewed sound counts or NaN', () => {
    const visemes: ExpressionVisemeCue[] = [
      { t: 0.0, code: 'A' },
      { t: 0.05, code: 'S' },
      { t: 0.1, code: 'E' },
      { t: 0.25, code: 'L' },
      { t: 0.4, code: 'O' },
      { t: 0.6, code: 'M' },
      { t: 0.8, code: 'E' },
    ];
    const counts = [1, 1, 10];
    let idx = 0;
    const track = buildExpressionTrack({
      text: 'One. Two. Three four five six seven eight nine ten.',
      durationSec: 4.0,
      visemes,
      mood: 'thoughtful',
      allowRomanticCues: false,
      countSpeechSounds: () => counts[idx++] ?? Number.NaN,
    });
    expect(track.phraseStartsSec).toHaveLength(3);
    expect(track.phraseEndsSec).toHaveLength(3);
    for (let i = 0; i < 3; i++) {
      expect(track.phraseEndsSec[i]!).toBeGreaterThanOrEqual(track.phraseStartsSec[i]!);
      if (i > 0) {
        expect(track.phraseStartsSec[i]!).toBeGreaterThanOrEqual(track.phraseStartsSec[i - 1]!);
      }
    }
  });

  it('guards non-finite playbackRate and voiceRate safely', () => {
    const track = buildExpressionTrack({
      text: 'Steady pacing here.',
      durationSec: 2.0,
      playbackRate: Number.POSITIVE_INFINITY,
      voiceRate: Number.POSITIVE_INFINITY,
      mood: 'thoughtful',
      allowRomanticCues: false,
    });
    expect(track.playbackRate).toBe(1);
    expect(Number.isFinite(track.durationSec)).toBe(true);
  });

  it('suppresses romantic fallback and prior cues when allowRomanticCues is false', () => {
    const romanticTrack = buildExpressionTrack({
      text: 'First line. Second line.',
      durationSec: 4.0,
      mood: 'flirty',
      allowRomanticCues: true,
    });
    expect(romanticTrack.cues[0]?.mood).toBe('flirty');

    const restricted = buildExpressionTrack({
      text: 'First line. Second line.',
      durationSec: 4.0,
      mood: 'flirty',
      allowRomanticCues: false,
      currentTimeSec: 0.5,
      previous: romanticTrack,
    });
    expect(restricted.cues.every((c) => c.mood !== 'flirty')).toBe(true);
    expect(restricted.cues[0]?.mood).toBe('neutral');
  });

  it('keeps viseme forward-snap bounded when voiced count equals phrase count', () => {
    const visemes: ExpressionVisemeCue[] = [
      { t: 0.0, code: 'A' },
      { t: 0.2, code: 'E' },
      { t: 0.22, code: 'S' },
      { t: 0.24, code: 'O' },
    ];
    const track = buildExpressionTrack({
      text: 'One. Two. Three.',
      durationSec: 2.0,
      visemes,
      mood: 'thoughtful',
      allowRomanticCues: false,
      countSpeechSounds: () => 1,
    });
    expect(track.phraseStartsSec).toHaveLength(3);
    expect(track.phraseEndsSec).toHaveLength(3);
    expect(track.phraseStartsSec[2]!).toBeGreaterThanOrEqual(track.phraseStartsSec[1]!);
  });

  it('binary-searches cue indices via expressionCueIndex and re-exports from client entrypoint', async () => {
    const client = await import('../client.js');
    const cues = [
      { atSec: 0.5, mood: 'curious', strength: 0.8 },
      { atSec: 2.0, mood: 'amused', strength: 0.9 },
      { atSec: 4.5, mood: 'thoughtful', strength: 0.7 },
    ];
    expect(client.expressionCueIndex([], 1.0)).toBe(-1);
    expect(client.expressionCueIndex(cues, 0.2)).toBe(-1);
    expect(client.expressionCueIndex(cues, 0.5)).toBe(0);
    expect(client.expressionCueIndex(cues, 1.99)).toBe(0);
    expect(client.expressionCueIndex(cues, 2.0)).toBe(1);
    expect(client.expressionCueIndex(cues, 9.0)).toBe(2);
    expect(typeof client.stepUpperFace).toBe('function');
  });

  it('snaps the surviving first cue to 0s when a short (<=0.5s) strong opening cue is absorbed', () => {
    const track = buildExpressionTrack({
      text: 'Wait! You are standing right outside the front door.',
      mood: 'thoughtful',
      durationSec: 4.0,
      allowRomanticCues: false,
      inferMood: sampleInferMood,
    });
    expect(track.cues.length).toBeGreaterThan(0);
    expect(track.cues[0]!.atSec).toBe(0);
    expect(track.cues[0]!.mood).toBe('thoughtful');
  });

  it('filters custom restricted-alias previous cues via injected inferMood when allowRomanticCues is false', () => {
    const aliasInferMood = (
      _text: string,
      fallback: string | null | undefined,
      options: { readonly allowRomanticCues: boolean },
    ) => {
      const m = fallback?.trim().toLowerCase() || 'neutral';
      if (!options.allowRomanticCues && m === 'teasing') return 'amused';
      return m;
    };
    const prior = buildExpressionTrack({
      text: 'First line. Second line.',
      durationSec: 4.0,
      mood: 'teasing',
      allowRomanticCues: true,
      inferMood: aliasInferMood,
    });
    expect(prior.cues[0]?.mood).toBe('teasing');

    const restricted = buildExpressionTrack({
      text: 'First line. Second line.',
      durationSec: 4.0,
      mood: 'teasing',
      allowRomanticCues: false,
      currentTimeSec: 0.5,
      previous: prior,
      inferMood: aliasInferMood,
    });
    expect(restricted.cues.every((c) => c.mood !== 'teasing')).toBe(true);
    expect(restricted.cues[0]?.mood).toBe('amused');
  });

  it('retains a permitted 0s anchor cue when rebuild filtering drops an elapsed opening cue while a later elapsed cue survives', () => {
    const aliasInferMood = (
      text: string,
      fallback: string | null | undefined,
      options: { readonly allowRomanticCues: boolean },
    ) => {
      const lower = text.toLowerCase();
      if (lower.includes('tease')) return options.allowRomanticCues ? 'teasing' : 'amused';
      if (lower.includes('ponder')) return 'thoughtful';
      const m = fallback?.trim().toLowerCase() || 'neutral';
      if (!options.allowRomanticCues && m === 'teasing') return 'amused';
      return m;
    };

    const prior = buildExpressionTrack({
      text: '*teases* First line here. *ponders* Second line here.',
      durationSec: 4.0,
      mood: 'teasing',
      allowRomanticCues: true,
      inferMood: aliasInferMood,
    });
    expect(prior.cues.map((c) => c.mood)).toEqual(['teasing', 'thoughtful']);

    const rebuilt = buildExpressionTrack({
      text: '*teases* First line here. *ponders* Second line here.',
      durationSec: 4.0,
      mood: 'teasing',
      allowRomanticCues: false,
      currentTimeSec: 2.5,
      previous: prior,
      inferMood: aliasInferMood,
    });
    expect(rebuilt.cues[0]?.atSec).toBe(0);
    expect(rebuilt.cues[0]?.mood).toBe('amused');
    expect(rebuilt.cues[1]?.mood).toBe('thoughtful');
    expect(rebuilt.cues.every((c) => c.mood !== 'teasing')).toBe(true);

    const byAllowedMoods = buildExpressionTrack({
      text: '*teases* First line here. *ponders* Second line here.',
      durationSec: 4.0,
      mood: 'neutral',
      allowRomanticCues: true,
      allowedMoods: ['neutral', 'thoughtful'],
      currentTimeSec: 2.5,
      previous: prior,
      inferMood: aliasInferMood,
    });
    expect(byAllowedMoods.cues[0]?.atSec).toBe(0);
    expect(byAllowedMoods.cues[0]?.mood).toBe('neutral');
    expect(byAllowedMoods.cues[1]?.mood).toBe('thoughtful');

    const threeClause = '*teases* Alpha beta. *ponders* Gamma delta. *laughs* Epsilon zeta.';
    const threePrior = buildExpressionTrack({
      text: threeClause,
      durationSec: 12.0,
      playbackRate: 1,
      mood: 'thoughtful',
      allowRomanticCues: true,
      inferMood: (text, fallback, opts) => {
        if (text.toLowerCase().includes('laugh')) return 'amused';
        return aliasInferMood(text, fallback, opts);
      },
    });
    const activeTime = threePrior.cues[1]!.atSec;
    const rateRebuilt = buildExpressionTrack({
      text: threeClause,
      durationSec: 12.0,
      playbackRate: 3,
      currentTimeSec: activeTime + 0.1,
      previous: threePrior,
      mood: 'thoughtful',
      allowRomanticCues: true,
      allowedMoods: ['thoughtful', 'amused'],
      inferMood: (text, fallback, opts) => {
        if (text.toLowerCase().includes('laugh')) return 'amused';
        return aliasInferMood(text, fallback, opts);
      },
    });
    expect(rateRebuilt.cues[0]?.atSec).toBe(0);
    expect(rateRebuilt.cues[0]?.mood).toBe('thoughtful');
    expect(rateRebuilt.hold?.atSec).toBe(0);
    expect(rateRebuilt.hold?.untilSec).toBeCloseTo(activeTime + 0.1 + 0.8 * 3, 5);
  });
});
