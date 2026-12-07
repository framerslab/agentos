/**
 * @fileoverview The shipped telephony test harness: a fake call per carrier whose media-stream socket drives a
 * carrier-mode TelephonyStreamTransport (start, caller audio, keys, echoed checkpoints, a clear, the caller's
 * hangup), and whose mock carrier drives the call manager (keys by webhook and by gather, either side's hangup); and
 * a fake LiveKit room whose SIP caller drives a LiveKitStreamTransport (caller audio, keys, the agent's track and
 * its clear, keys the agent sends, either side's hangup).
 */

import { describe, expect, it } from 'vitest';

import { TelephonyStreamTransport } from '../TelephonyStreamTransport.js';
import type { TelephonyAudioChunk } from '../TelephonyStreamTransport.js';
import { PlivoMediaStreamParser } from '../parsers/PlivoMediaStreamParser.js';
import { TelnyxMediaStreamParser } from '../parsers/TelnyxMediaStreamParser.js';
import { TwilioMediaStreamParser } from '../parsers/TwilioMediaStreamParser.js';
import { createFakeCall, FakeCarrierSocket, FakeSipRoom, MockVoiceProvider } from '../testing/index.js';
import type { FakeCall, FakeCarrier, FakeSipRoomAudio } from '../testing/index.js';
import type { TransportDtmfEvent } from '../../../voice-pipeline/dtmf.js';
import { isLiveKitSipParticipant } from '../../../voice-pipeline/LiveKitAudioPublisher.js';
import { LiveKitStreamTransport } from '../../../voice-pipeline/LiveKitStreamTransport.js';
import type { AudioFrame, EncodedAudioChunk, ServerTextMessage } from '../../../voice-pipeline/types.js';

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

/** Lets the transport's input pump and the manager's handlers run. */
async function settle(rounds = 5): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

/** The samples in a list of the fake room's frames. */
const samplesOf = (frames: readonly FakeSipRoomAudio[]): number => frames.reduce((sum, frame) => sum + frame.samples, 0);

/** 20 ms of agent audio at 48 kHz, the speaking track's rate below. */
const trackAudio = (): EncodedAudioChunk => ({ audio: Buffer.alloc(960 * 2), format: 'pcm', container: 'raw', sampleRate: 48_000, durationMs: 20, text: '' });

/** A speaking track's bounds, with no receipt protocol: a phone caller is played natively. */
const speaking = { sampleRate: 48_000 as const, maxBytes: 256_000, maxDurationMs: 2_000, receiptTimeoutMs: 1_000 };

describe('a fake LiveKit SIP call', () => {
  it('links the SIP caller, carries caller audio and keys to a LiveKit transport, and ends on the caller hangup', async () => {
    const call = await createFakeCall({ carrier: 'livekit-sip' });
    const transport = new LiveKitStreamTransport({ room: call.room.room, rtc: call.room.rtc, participant: 'first', sampleRate: 16_000 });
    const keys: TransportDtmfEvent[] = [];
    const frames: AudioFrame[] = [];
    transport.on('dtmf', (event: TransportDtmfEvent) => keys.push(event));
    transport.on('audio', (frame: AudioFrame) => frames.push(frame));
    try {
      expect(transport.participantIdentity).toBe('sip_caller');
      expect(isLiveKitSipParticipant(call.room.participant)).toBe(true);
      expect(call.room.participant.attributes).toMatchObject({ 'sip.phoneNumber': '+15550000002', 'sip.trunkPhoneNumber': '+15550000001', 'sip.callStatus': 'active' });

      // 20 ms at 8 kHz, said before the transport opened the track: held, then read at the transport's 16 kHz.
      call.speak(new Int16Array(160), 8_000);
      await settle();
      expect(frames.reduce((sum, frame) => sum + frame.samples.length, 0)).toBe(320);
      expect(frames.every((frame) => frame.sampleRate === 16_000 && frame.speakerHint === 'sip_caller')).toBe(true);

      await call.pressKeys('1#');
      expect(keys.map(({ digit, code, source }) => [digit, code, source])).toEqual([['1', 1, 'room'], ['#', 11, 'room']]);

      await call.hangup();
      expect(transport.state).toBe('closed');
      expect(call.room.callerLeft).toBe(true);
      expect(call.room.participant.attributes?.['sip.callStatus']).toBe('hangup');
      expect(call.room.participant.disconnectReason).toBe(1);
      expect(call.manager.getCall(call.callId)?.state).toBe('hangup-user');
      expect(call.events.map(({ type }) => type)).toEqual(['call:ringing', 'call:answered', 'call:active', 'call:listening', 'call:ended']);
    } finally {
      transport.close();
      call.manager.dispose();
    }
  });

  it('delivers keys by webhook and by gather to the manager, and removes the caller when the agent hangs up', async () => {
    const call = await createFakeCall({ carrier: 'livekit-sip', direction: 'outbound' });
    try {
      // On an outbound call the participant in the room is the called party.
      expect(call.room.participant.attributes).toMatchObject({ 'sip.phoneNumber': '+15550000001', 'sip.trunkPhoneNumber': '+15550000002' });
      await call.pressKeys('3', 'webhook');
      await call.pressKeys('45', 'gather');
      expect(call.events.filter(({ type }) => type === 'call:dtmf' || type === 'call:gather')).toEqual([
        { type: 'call:dtmf', data: { digit: '3' } },
        { type: 'call:gather', data: { input: 'dtmf', digits: '45' } },
      ]);
      await call.hangup('agent');
      expect(call.manager.getCall(call.callId)?.state).toBe('hangup-bot');
      expect(call.room.callerLeft).toBe(true);
      // rtc-node's DisconnectReason.PARTICIPANT_REMOVED.
      expect(call.room.participant.disconnectReason).toBe(4);
    } finally {
      call.manager.dispose();
    }
  });
});

describe('FakeSipRoom', () => {
  it('holds the agent audio on its track until the test plays it out, drops what an interruption clears, and records the keys the agent sends', async () => {
    const fake = new FakeSipRoom({ playout: 'manual' });
    const transport = new LiveKitStreamTransport({ room: fake.room, rtc: fake.rtc, participantIdentity: fake.callerIdentity, sampleRate: 16_000, publisher: speaking });
    try {
      await transport.sendAudio(trackAudio());
      expect(transport.playout).toBe('native');
      expect(samplesOf(fake.pending)).toBe(960);
      expect(fake.heard).toEqual([]);

      let playedOut = false;
      const playout = transport.waitForPlayout().then(() => { playedOut = true; });
      await settle();
      expect(playedOut).toBe(false);
      fake.playOut();
      await playout;
      expect(samplesOf(fake.heard)).toBe(960);
      expect(fake.pending).toEqual([]);

      // An interruption clears the track: the second chunk is never heard.
      await transport.sendAudio(trackAudio());
      await transport.sendControl({ type: 'barge_in', action: { type: 'pause', fadeMs: 200 } });
      expect(fake.clears).toBe(1);
      expect(fake.pending).toEqual([]);
      expect(samplesOf(fake.heard)).toBe(960);
      await transport.sendControl({ type: 'barge_in', action: { type: 'resume' } });

      await transport.sendDtmf('42');
      expect(fake.keysSent).toBe('42');
      // A phone caller runs no client code: no text stream is sent to it.
      expect(fake.textSent).toEqual([]);
    } finally {
      transport.close();
      await transport.whenClosed();
    }
  });

  it('holds caller audio said after one transport closed for the next transport, as it was said', async () => {
    const fake = new FakeSipRoom();
    const first = new LiveKitStreamTransport({ room: fake.room, rtc: fake.rtc, participantIdentity: fake.callerIdentity, sampleRate: 16_000 });
    await settle();
    first.close();
    await first.whenClosed();

    // Said while no transport reads the track; the test then reuses its buffer, which must not change what was said.
    const said = new Int16Array(160).fill(1000);
    fake.sayPcm(said, 16_000);
    said.fill(-1000);

    const second = new LiveKitStreamTransport({ room: fake.room, rtc: fake.rtc, participantIdentity: fake.callerIdentity, sampleRate: 16_000 });
    const frames: AudioFrame[] = [];
    second.on('audio', (frame: AudioFrame) => frames.push(frame));
    try {
      await settle();
      expect(frames.reduce((sum, frame) => sum + frame.samples.length, 0)).toBe(160);
      expect(frames.every((frame) => frame.samples.every((value) => value > 0))).toBe(true);
    } finally {
      second.close();
      await second.whenClosed();
    }
  });

  it('keeps the caller audio its length when it is said in small pieces at a rate the reader converts', async () => {
    const fake = new FakeSipRoom();
    const transport = new LiveKitStreamTransport({ room: fake.room, rtc: fake.rtc, participantIdentity: fake.callerIdentity, sampleRate: 16_000 });
    const frames: AudioFrame[] = [];
    transport.on('audio', (frame: AudioFrame) => frames.push(frame));
    try {
      await settle();
      // Ten one-sample pieces at 11,025 Hz are as long as one ten-sample piece: 15 samples at 16 kHz.
      for (let i = 0; i < 10; i++) fake.sayPcm(new Int16Array([500]), 11_025);
      await settle();
      expect(frames.reduce((sum, frame) => sum + frame.samples.length, 0)).toBe(15);
    } finally {
      transport.close();
      await transport.whenClosed();
    }
  });

  it("converts each of the agent's chunks on its own, a one-sample chunk to one sample", () => {
    const fake = new FakeSipRoom();
    const resampler = new fake.rtc.AudioResampler(48_000, 16_000, 1);
    const frames = resampler.push(new fake.rtc.AudioFrame(new Int16Array(1), 48_000, 1, 1));
    expect(frames.map((frame) => [frame.samplesPerChannel, frame.sampleRate])).toEqual([[1, 16_000]]);
  });

  it('gives each agent track its own queue, and drops the queued audio unheard when the room disconnects', async () => {
    const fake = new FakeSipRoom({ playout: 'manual' });
    const first = new fake.rtc.AudioSource(48_000, 1, 1_000);
    const second = new fake.rtc.AudioSource(48_000, 1, 1_000);
    const frame = () => new fake.rtc.AudioFrame(new Int16Array(960), 48_000, 1, 960);
    await first.captureFrame(frame());
    await second.captureFrame(frame());
    expect(samplesOf(fake.pending)).toBe(1920);

    // A clear of the first track leaves the second's audio queued and its playout wait open.
    let secondPlayed = false;
    const secondPlayout = second.waitForPlayout().then(() => { secondPlayed = true; });
    first.clearQueue();
    await settle();
    expect(fake.clears).toBe(1);
    expect(samplesOf(fake.pending)).toBe(960);
    expect(secondPlayed).toBe(false);
    fake.playOut();
    await secondPlayout;
    expect(samplesOf(fake.heard)).toBe(960);

    // Audio still queued when the room disconnects is never heard, even if the test plays out afterwards.
    await second.captureFrame(frame());
    fake.disconnect();
    expect(fake.pending).toEqual([]);
    fake.playOut();
    expect(samplesOf(fake.heard)).toBe(960);
  });

  it("drops the agent's queued audio unheard when the caller hangs up, and hears none it sends after", async () => {
    const fake = new FakeSipRoom({ playout: 'manual' });
    const source = new fake.rtc.AudioSource(48_000, 1, 1_000);
    const frame = () => new fake.rtc.AudioFrame(new Int16Array(960), 48_000, 1, 960);
    await source.captureFrame(frame());
    let played = false;
    const playout = source.waitForPlayout().then(() => { played = true; });

    fake.hangup();
    await playout;
    expect(played).toBe(true);
    expect(fake.pending).toEqual([]);
    // A frame the agent sends once the caller has gone, and a playout the test asks for after, reach no one.
    await source.captureFrame(frame());
    fake.playOut();
    expect(fake.pending).toEqual([]);
    expect(fake.heard).toEqual([]);
  });

  it('drops the queued audio before the departure events, so a listener that plays out during a hangup hears none', async () => {
    const fake = new FakeSipRoom({ playout: 'manual' });
    const source = new fake.rtc.AudioSource(48_000, 1, 1_000);
    await source.captureFrame(new fake.rtc.AudioFrame(new Int16Array(960), 48_000, 1, 960));
    const pendingAtEvent: number[] = [];
    for (const event of ['participantAttributesChanged', 'trackUnsubscribed', 'participantDisconnected']) {
      fake.room.on(event, () => { pendingAtEvent.push(samplesOf(fake.pending)); fake.playOut(); });
    }

    fake.hangup();
    expect(pendingAtEvent).toEqual([0, 0, 0]);
    expect(fake.heard).toEqual([]);
  });

  it('plays the agent audio out as it is captured unless playout is manual, and ends its streams when the room disconnects', async () => {
    const fake = new FakeSipRoom({ callerIdentity: 'sip_other', attributes: { 'sip.h.x-tenant': 'demo' } });
    const transport = new LiveKitStreamTransport({ room: fake.room, rtc: fake.rtc, participantIdentity: 'sip_other', sampleRate: 16_000, publisher: speaking });
    try {
      expect(fake.participant.attributes).toMatchObject({ 'sip.callID': 'SCL_00000000000000000000', 'sip.h.x-tenant': 'demo' });
      await transport.sendAudio(trackAudio());
      await transport.waitForPlayout();
      expect(samplesOf(fake.heard)).toBe(960);
      expect(fake.pending).toEqual([]);
      expect(() => fake.pressKey('x')).toThrow(RangeError);

      fake.disconnect();
      await settle();
      expect(fake.room.isConnected).toBe(false);
      expect(transport.state).toBe('closed');
    } finally {
      transport.close();
    }
  });
});
