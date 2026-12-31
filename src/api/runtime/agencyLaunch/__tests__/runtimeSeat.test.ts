/**
 * @file runtimeSeat.test.ts
 * The finish reason of a runtime seat's call: its GMI's last step says how the turn ended, and a turn whose last step
 * still called tools ran out of steps, whatever the provider said of it.
 */
import { describe, expect, it } from 'vitest';
import { GMIOutputChunkType } from '../../../../cognition/substrate/IGMI.js';
import { runtimeSeat, type RuntimeSeatOptions } from '../runtimeSeat.js';

/** A seat whose GMI streams these chunks and answers `text`. */
function seatOf(chunks: Array<{ type: GMIOutputChunkType; content: unknown }>, text: string) {
  return runtimeSeat({
    role: 'reader', form: 'temporary', personaId: 'p1', seatSessionId: 'seat:a:reader', userId: 'u1', organizationId: '',
    frame: { launchId: 'a' },
    gmi: {
      gmiId: 'g1',
      getPersona: () => ({}),
      async *processTurnStream() {
        yield* chunks;
        return { responseText: text };
      },
    },
    release: async () => undefined,
    cutWhen: () => false,
    logError: () => undefined,
  } as unknown as RuntimeSeatOptions);
}

const step = (finishReason: string, refused?: true) => ({ type: GMIOutputChunkType.STEP_FINISHED, content: { stepIndex: 0, finishReason, refused } });
const call = { type: GMIOutputChunkType.TOOL_CALL_REQUEST, content: [{ id: 'c1', name: 'lookup', arguments: {} }] };

describe("a runtime seat's finish reason", () => {
  it.each([
    ['an answer', [step('stop')], 'stop'],
    ['an answer the output cap cut', [step('max_tokens')], 'length'],
    ['an answer a filter cut', [step('content_filter')], 'content_filter'],
    ['a tool round and then an answer', [call, step('tool_calls'), step('stop')], 'stop'],
    ['a last step that called a tool, which Gemini ends on STOP', [call, step('stop')], 'tool-calls'],
    ['a refusal that cancelled the tools of its step', [call, step('content_filter', true)], 'content_filter'],
    ['a turn Anthropic paused', [step('pause_turn')], 'other'],
  ])('of %s', async (_name, chunks, expected) => {
    expect(await seatOf(chunks, 'Read.').generate('Read it.')).toMatchObject({ finishReason: expected });
  });
});
