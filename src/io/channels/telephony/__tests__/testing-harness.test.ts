/**
 * @fileoverview The shipped telephony test harness: a fake call per carrier whose media-stream socket drives a
 * carrier-mode TelephonyStreamTransport (start, caller audio, keys, echoed checkpoints, a clear, the caller's
 * hangup), and whose mock carrier drives the call manager (keys by webhook and by gather, either side's hangup).
 */

import { describe, expect, it } from 'vitest';

import { TelephonyStreamTransport } from '../TelephonyStreamTransport.js';
import type { TelephonyAudioChunk } from '../TelephonyStreamTransport.js';
import { PlivoMediaStreamParser } from '../parsers/PlivoMediaStreamParser.js';
import { TelnyxMediaStreamParser } from '../parsers/TelnyxMediaStreamParser.js';
import { TwilioMediaStreamParser } from '../parsers/TwilioMediaStreamParser.js';
import { createFakeCall, FakeCarrierSocket, MockVoiceProvider } from '../testing/index.js';
import type { FakeCall, FakeCarrier } from '../testing/index.js';
import type { TransportDtmfEvent } from '../../../voice-pipeline/dtmf.js';
import type { AudioFrame, ServerTextMessage } from '../../../voice-pipeline/types.js';

const CARRIERS: FakeCarrier[] = ['twilio', 'telnyx', 'plivo'];

function parserFor(carrier: FakeCarrier) {
  if (carrier === 'twilio') return new TwilioMediaStreamParser({ protocol: 'carrier' });
  if (carrier === 'telnyx') return new TelnyxMediaStreamParser({ protocol: 'carrier' });
  return new PlivoMediaStreamParser({ protocol: 'carrier' });
}

/** A carrier-mode transport on the call's socket that admits only the call's own stream. */
function transportFor(call: FakeCall, carrier: FakeCarrier): TelephonyStreamTransport {
  return new TelephonyStreamTransport(call.socket, parserFor(carrier), {
    protocol: 'carrier',
    authorizeStart: (start) => start.callSid === call.providerCallId,
  });
}

/** 20 ms of agent audio at 16 kHz. */
const agentAudio = (): TelephonyAudioChunk => ({ audio: Buffer.alloc(640), format: 'pcm', container: 'raw', sampleRate: 16000, durationMs: 20 } as TelephonyAudioChunk);

const cancel = { type: 'barge_in', action: { type: 'cancel' } } as unknown as ServerTextMessage;

describe.each(CARRIERS)('a fake %s call', (carrier) => {
  it('opens the stream, carries caller audio and keys, plays agent audio to its echoed checkpoint, and ends on the caller hangup', async () => {
    const call = await createFakeCall({ carrier });
    const transport = transportFor(call, carrier);
    const keys: TransportDtmfEvent[] = [];
    const frames: AudioFrame[] = [];
    transport.on('dtmf', (event: TransportDtmfEvent) => keys.push(event));
    transport.on('audio', (frame: AudioFrame) => frames.push(frame));
    try {
      call.socket.start();
      expect(transport.state).toBe('open');

      call.speak(new Int16Array(640), 16000);
      expect(frames).toHaveLength(2);

      await call.pressKeys('12');
      expect(keys.map(({ digit, source }) => [digit, source])).toEqual([['1', 'stream'], ['2', 'stream']]);

      await transport.sendAudio(agentAudio());
      expect(call.socket.written.map(({ kind }) => kind)).toEqual(['media', 'mark']);
      expect(call.socket.written[0]?.bytes).toBe(160);

      await call.hangup();
      expect(transport.state).toBe('closed');
      expect(call.manager.getCall(call.callId)?.state).toBe('hangup-user');
      expect(call.events.map(({ type }) => type)).toEqual(['call:ringing', 'call:answered', 'call:active', 'call:listening', 'call:ended']);
    } finally {
      transport.close();
      call.manager.dispose();
    }
  });

  it('records the clear an interruption writes while audio waits for its checkpoint', async () => {
    const call = await createFakeCall({ carrier, echoMarks: false });
    const transport = transportFor(call, carrier);
    try {
      call.socket.start();
      const unplayed = expect(transport.sendAudio(agentAudio())).rejects.toThrow();
      await new Promise<void>((resolve) => setImmediate(resolve));
      await transport.sendControl(cancel);
      await unplayed;
      expect(call.socket.written.map(({ kind }) => kind)).toEqual(['media', 'mark', 'clear']);
    } finally {
      transport.close();
      call.manager.dispose();
    }
  });
});

describe('createFakeCall', () => {
  it('delivers keys by webhook and by gather to the manager, with speech left out of its events', async () => {
    const call = await createFakeCall();
    try {
      await call.pressKeys('34', 'webhook');
      await call.pressKeys('56', 'gather');
      call.provider.transcribe(call.providerCallId, 'my account number');
      const input = call.events.filter(({ type }) => type === 'call:dtmf' || type === 'call:gather' || type === 'call:transcript');
      expect(input).toEqual([
        { type: 'call:dtmf', data: { digit: '3' } },
        { type: 'call:dtmf', data: { digit: '4' } },
        { type: 'call:gather', data: { input: 'dtmf', digits: '56' } },
        { type: 'call:transcript', data: { isFinal: true } },
      ]);
      expect(JSON.stringify(call.events)).not.toContain('account');
    } finally {
      call.manager.dispose();
    }
  });

  it('dials an outbound call and hangs it up from the agent side, ending the stream', async () => {
    const call = await createFakeCall({ direction: 'outbound', carrier: 'telnyx' });
    try {
      expect(call.manager.getCall(call.callId)).toMatchObject({ direction: 'outbound', state: 'listening' });
      await call.hangup('agent');
      expect(call.manager.getCall(call.callId)?.state).toBe('hangup-bot');
      expect(call.socket.isClosed).toBe(true);
    } finally {
      call.manager.dispose();
    }
  });

  it('refuses a caller the inbound policy refuses', async () => {
    await expect(createFakeCall({ config: { inboundPolicy: 'allowlist', allowedNumbers: ['+15550000009'] } })).rejects.toThrow('fake call refused: not-allowed');
  });

  it('ships the mock carrier and the socket from the testing entry', () => {
    expect(new FakeCarrierSocket('twilio').callSid).toBe('CA00000000000000000000000000000000');
    expect(new MockVoiceProvider().name).toBe('mock');
  });
});
