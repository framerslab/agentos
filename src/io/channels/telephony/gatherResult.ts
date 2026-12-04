import { isDtmfDigit } from '../../voice-pipeline/dtmf.js';
import type { CallGatherResult } from './types.js';

/** Identifies an action callback whose carrier can omit every input field. */
export function isGatherCallback(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const markers = new URL(url).searchParams.getAll('gather');
  return markers.length === 1 && markers[0] === '1';
}

/** Reads complete keypad input or speech with an optional confidence score. */
export function normalizeGatherInput(digits: unknown, speech?: string, confidence?: string): CallGatherResult {
  if (typeof digits === 'string' && digits.length > 0 && [...digits].every(isDtmfDigit)) {
    return { input: 'dtmf', digits };
  }
  if (speech?.trim()) {
    const score = confidence && /^(?:\d+(?:\.\d+)?|\.\d+)$/.test(confidence) ? Number(confidence) : NaN;
    return { input: 'speech', speech, ...(score >= 0 && score <= 1 ? { confidence: score } : {}) };
  }
  return { input: 'none' };
}
