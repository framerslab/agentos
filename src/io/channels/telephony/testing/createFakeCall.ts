/**
 * @fileoverview A fake phone call for tests: a {@link CallManager} on the {@link MockVoiceProvider}, one call placed
 * or admitted through it, and the call's media path (a carrier's media-stream socket, or a LiveKit room holding the
 * caller as a SIP participant), with helpers that press keys, speak and hang up.
 *
 * @module @framers/agentos/io/channels/telephony/testing/createFakeCall
 */

import { CallManager } from '../CallManager.js';
import { MockVoiceProvider } from '../providers/mock.js';
import type { CallId, VoiceCallConfig } from '../types.js';
import { FakeCarrierSocket, type FakeCarrier } from './FakeCarrierSocket.js';
import { FakeSipRoom } from './FakeSipRoom.js';

/** rtc-node's `DisconnectReason.PARTICIPANT_REMOVED`: the host removed the caller from the room. */
const PARTICIPANT_REMOVED = 4;

/** Options for {@link createFakeCall}. */
export interface FakeCallOptions {
  /**
   * The call's media path: a carrier whose stream frames the socket speaks (default `twilio`), or `livekit-sip` for
   * a LiveKit room holding the caller as a SIP participant.
   */
  carrier?: FakeCarrier | 'livekit-sip';
  /** `inbound` (default): the caller rings the host and the manager admits the call; `outbound`: the manager dials. */
  direction?: 'inbound' | 'outbound';
  /** The caller's number (default `+15550000002`). Use fake numbers only. */
  from?: string;
  /** The called number (default `+15550000001`). */
  to?: string;
  /** Manager configuration on top of the harness's (`provider: mock`, `inboundPolicy: open`). */
  config?: Partial<VoiceCallConfig>;
  /** How the socket echoes playback checkpoints (see {@link FakeCarrierSocket}); carrier calls only. */
  echoMarks?: boolean | number;
  /** When the agent's audio counts as heard in the room (see {@link FakeSipRoom}); `livekit-sip` calls only. */
  playout?: 'instant' | 'manual';
}

/** One event the manager emitted, with the caller's speech left out. */
export interface FakeCallEvent {
  type: string;
  data?: unknown;
}

/** What every fake call has, whatever carries its media. */
interface FakeCallBase {
  /** The manager holding the call. */
  manager: CallManager;
  /** The mock carrier. */
  provider: MockVoiceProvider;
  /** The call's id in the manager. */
  callId: CallId;
  /** The call's id at the mock carrier. */
  providerCallId: string;
  /** The caller speaks: PCM16 at `sampleRate`, sent as the carrier's media frames or as the caller's track in the room. */
  speak(pcm16: Int16Array, sampleRate: number): void;
  /**
   * Hangs the call up: `caller` (default) ends the media path from the caller's side and reports the caller's
   * hangup; `agent` asks the manager, after which the carrier ends the stream or the caller is removed from the room.
   */
  hangup(by?: 'caller' | 'agent'): Promise<void>;
  /** Every manager event for the call, in order; transcript text and gathered speech are left out. */
  readonly events: readonly FakeCallEvent[];
}

/** A fake call on a carrier's media stream, and the handles a test drives it with. */
export interface FakeCall extends FakeCallBase {
  /** The carrier's media-stream socket for the call; hand it to a `TelephonyStreamTransport` in carrier mode. */
  socket: FakeCarrierSocket;
  /**
   * Presses keys, one at a time: `stream` (default) as the socket's `dtmf` frames, which a transport emits as
   * `dtmf`; `webhook` as one carrier `call-dtmf` event per key, which the manager emits as `call:dtmf`; `gather` as
   * one gather result with every key, which the manager emits as `call:gather`.
   */
  pressKeys(digits: string, via?: 'stream' | 'webhook' | 'gather'): Promise<void>;
}

/** A fake call whose caller is a SIP participant in a LiveKit room, and the handles a test drives it with. */
export interface FakeSipCall extends FakeCallBase {
  /** The room holding the caller; hand `room.room` and `room.rtc` to a `LiveKitStreamTransport`. */
  room: FakeSipRoom;
  /**
   * Presses keys, one at a time: `room` (default) as the room's `dtmfReceived` events, which a transport linked to
   * the caller emits as `dtmf`; `webhook` and `gather` as on a carrier call, through the manager.
   */
  pressKeys(digits: string, via?: 'room' | 'webhook' | 'gather'): Promise<void>;
}

/** Lets the provider's microtask events and the manager's handlers run. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/**
 * Creates a fake call. An inbound call is admitted from the mock carrier's webhook under the manager's inbound policy
 * (`open` unless `config` says otherwise) and answered; an outbound call is dialled and answered on the mock's timers.
 * The promise resolves once the call is answered.
 *
 * With `carrier: 'livekit-sip'` the call's media path is a {@link FakeSipRoom}: the other party is in the room as a
 * SIP participant whose `sip.phoneNumber` is the caller's number (the called number for an outbound call) and whose
 * `sip.trunkPhoneNumber` is the host's, while the mock carrier stands in for the trunk's side of the call.
 *
 * @throws When the inbound policy refuses the caller.
 *
 * @example
 * ```typescript
 * const call = await createFakeCall({ carrier: 'twilio' });
 * const transport = new TelephonyStreamTransport(call.socket, new TwilioMediaStreamParser({ protocol: 'carrier' }), {
 *   protocol: 'carrier', authorizeStart: () => true,
 * });
 * call.socket.start();
 * await call.pressKeys('12');
 * await call.hangup();
 * ```
 *
 * @example
 * ```typescript
 * const call = await createFakeCall({ carrier: 'livekit-sip' });
 * const transport = new LiveKitStreamTransport({ room: call.room.room, rtc: call.room.rtc, participant: 'first', sampleRate: 16000 });
 * await call.pressKeys('12');   // the transport emits `dtmf` with source `room`
 * await call.hangup();
 * ```
 */
export function createFakeCall(options: FakeCallOptions & { carrier: 'livekit-sip' }): Promise<FakeSipCall>;
export function createFakeCall(options?: FakeCallOptions & { carrier?: FakeCarrier }): Promise<FakeCall>;
export function createFakeCall(options?: FakeCallOptions): Promise<FakeCall | FakeSipCall>;
export async function createFakeCall(options: FakeCallOptions = {}): Promise<FakeCall | FakeSipCall> {
  const from = options.from ?? '+15550000002';
  const to = options.to ?? '+15550000001';
  const inbound = (options.direction ?? 'inbound') === 'inbound';
  const manager = new CallManager({ provider: { provider: 'mock' }, inboundPolicy: 'open', ...options.config });
  const provider = new MockVoiceProvider({ ringMs: 0, answerMs: 0 });
  manager.registerProvider(provider);
  provider.onEvent((event) => manager.processNormalizedEvent(event));

  const events: FakeCallEvent[] = [];
  let callId: CallId | undefined;
  let answered!: () => void;
  const answeredOnce = new Promise<void>((resolve) => { answered = resolve; });
  manager.on((event) => {
    if (callId !== undefined && event.callId !== callId) return;
    events.push({ type: event.type, ...(event.data === undefined ? {} : { data: withoutSpeech(event.data) }) });
    if (event.type === 'call:answered') answered();
  });

  let providerCallId: string;
  if (inbound) {
    const received = provider.receiveCall({ from, to });
    providerCallId = received.providerCallId;
    const decision = await manager.processWebhook('mock', received.webhook).inbound;
    if (!decision?.accept || !decision.callId) throw new Error(`fake call refused: ${decision?.reason ?? 'no decision'}`);
    callId = decision.callId;
  } else {
    const record = await manager.initiateCall({ toNumber: to, fromNumber: from, providerName: 'mock' });
    callId = record.callId;
    providerCallId = record.providerCallId ?? '';
  }
  await answeredOnce;
  const id = callId;
  const base = { manager, provider, callId: id, providerCallId, events };
  /** Keys by the mock carrier: one `call-dtmf` event each, or one gather result with every key. */
  const pressByCarrier = (digits: string, via: 'webhook' | 'gather'): void => {
    if (via === 'gather') provider.completeGather(providerCallId, { input: digits ? 'dtmf' : 'none', ...(digits ? { digits } : {}) });
    else for (const digit of digits) provider.pressKey(providerCallId, digit);
  };

  if (options.carrier === 'livekit-sip') {
    // The other party's number is the caller's on an inbound call and the called one on an outbound call.
    const room = new FakeSipRoom({
      attributes: { 'sip.phoneNumber': inbound ? from : to, 'sip.trunkPhoneNumber': inbound ? to : from },
      ...(options.playout !== undefined ? { playout: options.playout } : {}),
    });
    const call: FakeSipCall = {
      ...base,
      room,
      async pressKeys(digits, via = 'room') {
        if (via === 'room') for (const digit of digits) room.pressKey(digit);
        else if (via === 'webhook' || via === 'gather') pressByCarrier(digits, via);
        else throw new Error('a livekit-sip fake call has no carrier stream: press keys via room, webhook or gather');
        await settle();
      },
      speak(pcm16, sampleRate) {
        room.sayPcm(pcm16, sampleRate);
      },
      async hangup(by = 'caller') {
        if (by === 'agent') {
          await manager.hangupCall(id);
          // The host removes the caller from the room once the call is hung up.
          room.hangup(PARTICIPANT_REMOVED);
        } else {
          room.hangup();
          provider.callerHangup(providerCallId);
        }
        await settle();
      },
    };
    return call;
  }

  const socket = new FakeCarrierSocket(options.carrier ?? 'twilio', {
    callSid: providerCallId,
    ...(options.echoMarks !== undefined ? { echoMarks: options.echoMarks } : {}),
  });

  const call: FakeCall = {
    ...base,
    socket,
    async pressKeys(digits, via = 'stream') {
      if (via === 'stream') for (const digit of digits) socket.pressKey(digit);
      else if (via === 'webhook' || via === 'gather') pressByCarrier(digits, via);
      else throw new Error('a carrier fake call has no room: press keys via stream, webhook or gather');
      await settle();
    },
    speak(pcm16, sampleRate) {
      socket.sendCallerAudio(pcm16, sampleRate);
    },
    async hangup(by = 'caller') {
      if (by === 'agent') {
        await manager.hangupCall(id);
        // The carrier ends the call's stream once the call is hung up.
        socket.hangup();
      } else {
        socket.hangup();
        provider.callerHangup(providerCallId);
      }
      await settle();
    },
  };
  return call;
}

/** The event's data without the caller's words: transcript text and gathered speech are dropped. */
function withoutSpeech(data: unknown): unknown {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return data;
  const { text: _text, speech: _speech, ...rest } = data as Record<string, unknown>;
  return rest;
}
