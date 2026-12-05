/**
 * @fileoverview A fake phone call for tests: a {@link CallManager} on the {@link MockVoiceProvider}, one call placed
 * or admitted through it, and the carrier's media-stream socket, with helpers that press keys, speak and hang up.
 *
 * @module @framers/agentos/io/channels/telephony/testing/createFakeCall
 */

import { CallManager } from '../CallManager.js';
import { MockVoiceProvider } from '../providers/mock.js';
import type { CallId, VoiceCallConfig } from '../types.js';
import { FakeCarrierSocket, type FakeCarrier } from './FakeCarrierSocket.js';

/** Options for {@link createFakeCall}. */
export interface FakeCallOptions {
  /** Whose stream frames the socket speaks (default `twilio`). */
  carrier?: FakeCarrier;
  /** `inbound` (default): the caller rings the host and the manager admits the call; `outbound`: the manager dials. */
  direction?: 'inbound' | 'outbound';
  /** The caller's number (default `+15550000002`). Use fake numbers only. */
  from?: string;
  /** The called number (default `+15550000001`). */
  to?: string;
  /** Manager configuration on top of the harness's (`provider: mock`, `inboundPolicy: open`). */
  config?: Partial<VoiceCallConfig>;
  /** How the socket echoes playback checkpoints (see {@link FakeCarrierSocket}). */
  echoMarks?: boolean | number;
}

/** One event the manager emitted, with the caller's speech left out. */
export interface FakeCallEvent {
  type: string;
  data?: unknown;
}

/** A fake call and the handles a test drives it with. */
export interface FakeCall {
  /** The manager holding the call. */
  manager: CallManager;
  /** The mock carrier. */
  provider: MockVoiceProvider;
  /** The call's id in the manager. */
  callId: CallId;
  /** The call's id at the mock carrier. */
  providerCallId: string;
  /** The carrier's media-stream socket for the call; hand it to a `TelephonyStreamTransport` in carrier mode. */
  socket: FakeCarrierSocket;
  /**
   * Presses keys, one at a time: `stream` (default) as the socket's `dtmf` frames, which a transport emits as
   * `dtmf`; `webhook` as one carrier `call-dtmf` event per key, which the manager emits as `call:dtmf`; `gather` as
   * one gather result with every key, which the manager emits as `call:gather`.
   */
  pressKeys(digits: string, via?: 'stream' | 'webhook' | 'gather'): Promise<void>;
  /** The caller speaks: PCM16 at `sampleRate`, sent on the socket as the carrier's media frames. */
  speak(pcm16: Int16Array, sampleRate: number): void;
  /** Hangs the call up: `caller` (default) stops the stream and reports the caller's hangup; `agent` asks the manager. */
  hangup(by?: 'caller' | 'agent'): Promise<void>;
  /** Every manager event for the call, in order; transcript text and gathered speech are left out. */
  readonly events: readonly FakeCallEvent[];
}

/** Lets the provider's microtask events and the manager's handlers run. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/**
 * Creates a fake call. An inbound call is admitted from the mock carrier's webhook under the manager's inbound policy
 * (`open` unless `config` says otherwise) and answered; an outbound call is dialled and answered on the mock's timers.
 * The promise resolves once the call is answered.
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
 */
export async function createFakeCall(options: FakeCallOptions = {}): Promise<FakeCall> {
  const from = options.from ?? '+15550000002';
  const to = options.to ?? '+15550000001';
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
  if ((options.direction ?? 'inbound') === 'inbound') {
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

  const socket = new FakeCarrierSocket(options.carrier ?? 'twilio', {
    callSid: providerCallId,
    ...(options.echoMarks !== undefined ? { echoMarks: options.echoMarks } : {}),
  });

  return {
    manager,
    provider,
    callId: id,
    providerCallId,
    socket,
    events,
    async pressKeys(digits, via = 'stream') {
      if (via === 'gather') provider.completeGather(providerCallId, { input: digits ? 'dtmf' : 'none', ...(digits ? { digits } : {}) });
      else for (const digit of digits) {
        if (via === 'stream') socket.pressKey(digit);
        else provider.pressKey(providerCallId, digit);
      }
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
}

/** The event's data without the caller's words: transcript text and gathered speech are dropped. */
function withoutSpeech(data: unknown): unknown {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return data;
  const { text: _text, speech: _speech, ...rest } = data as Record<string, unknown>;
  return rest;
}
