import { describe, expect, it } from 'vitest';
import { PlaybackAcknowledgementSchema } from '../../PlaybackAcknowledgements.js';
import { isClearedReceipt, isPlaybackReceipt, PLAYBACK_RECEIPT_TOPIC } from '../receipts.js';
import { LIVEKIT_TRANSPORT_DEFAULT_TOPIC } from '../../LiveKitStreamTransport.js';

const generation = { workerGeneration: 1, inferenceGeneration: 2, transportEpoch: 3 };
const playback = { type: 'playback', generation, sequence: 4, playedSamples: 320, sampleRate: 16000 };
const cleared = { type: 'cleared', generation, clearId: 5 };

/** Good receipts, and values that differ from one in one way each. */
const corpus: unknown[] = [
  playback,
  cleared,
  { ...playback, generation: { workerGeneration: Number.MAX_SAFE_INTEGER, inferenceGeneration: 1, transportEpoch: 1 } },
  { ...cleared, clearId: Number.MAX_SAFE_INTEGER },
  { ...playback, type: 'cleared' },
  { ...cleared, type: 'playback' },
  { ...playback, type: 'clear' },
  { ...playback, extra: true },
  { ...cleared, extra: true },
  { ...playback, generation: { ...generation, extra: 1 } },
  { ...playback, generation: { workerGeneration: 1, inferenceGeneration: 2 } },
  { ...playback, sequence: 0 },
  { ...playback, sequence: -1 },
  { ...playback, sequence: 1.5 },
  { ...playback, sequence: Number.MAX_SAFE_INTEGER + 1 },
  { ...playback, sequence: Number.POSITIVE_INFINITY },
  { ...playback, sequence: Number.NaN },
  { ...playback, sequence: '4' },
  { ...playback, playedSamples: 0 },
  { ...playback, sampleRate: 16000.5 },
  { ...cleared, clearId: 0 },
  { ...cleared, generation: { ...generation, transportEpoch: 0 } },
  { ...cleared, generation: null },
  { ...cleared, generation: [1, 2, 3] },
  { type: 'playback', generation, sequence: 4, playedSamples: 320 },
  { type: 'cleared', generation },
  null,
  undefined,
  [],
  'playback',
  42,
  {},
];

/** The zod schema's verdict, the server's own check. */
function schemaAccepts(value: unknown): 'playback' | 'cleared' | false {
  const parsed = PlaybackAcknowledgementSchema.safeParse(value);
  return parsed.success ? parsed.data.type : false;
}

/** The browser validators' verdict. */
function validatorsAccept(value: unknown): 'playback' | 'cleared' | false {
  if (isPlaybackReceipt(value)) return 'playback';
  if (isClearedReceipt(value)) return 'cleared';
  return false;
}

describe('the browser receipt validators', () => {
  it('give every value of the corpus the verdict the server schema gives it', () => {
    const verdicts = corpus.map((value) => [validatorsAccept(value), schemaAccepts(value)]);
    for (const [index, [validators, schema]] of verdicts.entries()) expect(validators, `corpus[${index}]`).toBe(schema);
    // The corpus holds receipts of both kinds that both accept, so agreement is not agreement on refusing everything.
    expect(verdicts.filter(([validators]) => validators === 'playback')).toHaveLength(2);
    expect(verdicts.filter(([validators]) => validators === 'cleared')).toHaveLength(2);
  });

  it('name the topic the LiveKit transport reads receipts on', () => {
    expect(PLAYBACK_RECEIPT_TOPIC).toBe(LIVEKIT_TRANSPORT_DEFAULT_TOPIC);
  });
});
