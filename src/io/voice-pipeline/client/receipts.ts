/**
 * @module voice-pipeline/client/receipts
 *
 * The receipts a call client answers with, checked without zod so a browser bundle can take them: the same verdict
 * `PlaybackAcknowledgementSchema` gives, every number a whole number from 1 to `Number.MAX_SAFE_INTEGER` and no key
 * beyond the ones each receipt names. A test holds the two to one verdict over a corpus of good and bad values.
 */
import type { VoiceGeneration } from '../types.js';

/** The text stream topic on which a LiveKit page and the agent's transport exchange audio notices and receipts. */
export const PLAYBACK_RECEIPT_TOPIC = 'agentos.voice';

/** A `playback` receipt: the chunk of `generation` numbered `sequence` has played, all `playedSamples` of it at `sampleRate`. */
export interface PlaybackReceiptMessage {
  type: 'playback';
  generation: VoiceGeneration;
  sequence: number;
  playedSamples: number;
  sampleRate: number;
}

/** A `cleared` receipt: every queued sample of `generation` is dropped, in answer to the `clear` numbered `clearId`. */
export interface ClearedReceiptMessage {
  type: 'cleared';
  generation: VoiceGeneration;
  clearId: number;
}

/** Whether a value is a whole number from 1 to `Number.MAX_SAFE_INTEGER`. */
function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

/** Whether a value is a plain object whose own keys are exactly `keys`. */
function hasExactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

/** Whether a value is a call's generation: its three fences, each a whole number from 1, and nothing else. */
export function isVoiceGeneration(value: unknown): value is VoiceGeneration {
  return hasExactKeys(value, ['workerGeneration', 'inferenceGeneration', 'transportEpoch'])
    && isCount(value.workerGeneration) && isCount(value.inferenceGeneration) && isCount(value.transportEpoch);
}

/** Whether a value is a well-formed `playback` receipt. */
export function isPlaybackReceipt(value: unknown): value is PlaybackReceiptMessage {
  return hasExactKeys(value, ['type', 'generation', 'sequence', 'playedSamples', 'sampleRate'])
    && value.type === 'playback' && isVoiceGeneration(value.generation)
    && isCount(value.sequence) && isCount(value.playedSamples) && isCount(value.sampleRate);
}

/** Whether a value is a well-formed `cleared` receipt. */
export function isClearedReceipt(value: unknown): value is ClearedReceiptMessage {
  return hasExactKeys(value, ['type', 'generation', 'clearId'])
    && value.type === 'cleared' && isVoiceGeneration(value.generation) && isCount(value.clearId);
}
