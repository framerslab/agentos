/**
 * @fileoverview Mock voice call provider for development and testing.
 *
 * Simulates a carrier in memory: outbound calls that ring and answer on short timers, inbound calls announced by a
 * webhook, key presses (one webhook event per key, or one gather result), caller transcripts and hangups by either
 * side. No external dependencies and no network.
 *
 * @module @framers/agentos/voice/providers/mock
 */

import type {
  IVoiceCallProvider,
  InitiateCallInput,
  InitiateCallResult,
  HangupCallInput,
  AnswerCallInput,
  PlayTtsInput,
} from '../IVoiceCallProvider.js';

import type {
  CallGatherResult,
  VoiceCallConfig,
  NormalizedCallEvent,
  NormalizedCallIncoming,
  WebhookContext,
  WebhookVerificationResult,
  WebhookParseResult,
  CallState,
} from '../types.js';

// ---------------------------------------------------------------------------
// Internal call record
// ---------------------------------------------------------------------------

interface MockCallRecord {
  providerCallId: string;
  callId?: string;
  from: string;
  to: string;
  state: CallState;
  timers: ReturnType<typeof setTimeout>[];
  /** When the call was answered (ms), for the completed call's duration. */
  answeredAt?: number;
}

/** Event kinds a mock webhook body may carry. */
const MOCK_WEBHOOK_KINDS = new Set<NormalizedCallEvent['kind']>([
  'call-incoming', 'call-ringing', 'call-answered', 'call-completed', 'call-failed', 'call-busy', 'call-no-answer',
  'call-voicemail', 'call-hangup-user', 'call-error', 'transcript', 'speech-start', 'media-stream-connected',
  'call-dtmf', 'call-gather-result', 'notify-message-spoken',
]);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let callCounter = 0;
let eventCounter = 0;

function nextCallId(): string {
  return `mock-call-${++callCounter}`;
}

function nextEventId(): string {
  return `mock-evt-${++eventCounter}`;
}

/** Options for {@link MockVoiceProvider}. */
export interface MockVoiceProviderOptions {
  /** Milliseconds from an outbound call's start to its ringing (default 100). */
  ringMs?: number;
  /** Milliseconds from an outbound call's start to its answer (default 300). */
  answerMs?: number;
}

// ---------------------------------------------------------------------------
// MockVoiceProvider
// ---------------------------------------------------------------------------

/**
 * A mock IVoiceCallProvider that simulates a carrier in memory.
 *
 * - An outbound call from `initiateCall()` rings after `ringMs` (100) and is answered after `answerMs` (300); it stays
 *   up until either side hangs up.
 * - An inbound call starts with {@link receiveCall}, which returns the webhook the carrier would post; the manager
 *   admits it from that webhook and answers it through {@link answerCall}, which reports the call answered.
 * - {@link pressKey}, {@link completeGather}, {@link transcribe} and {@link callerHangup} report the caller's input
 *   and hangup.
 *
 * Events reach the manager through the handler given to {@link onEvent}. A completed call reports its duration in
 * whole seconds from its answer. Webhooks are not signed: never register this provider where real carriers post.
 *
 * @example
 * ```typescript
 * import { CallManager } from '@framers/agentos/io/channels/telephony';
 * import { MockVoiceProvider } from '@framers/agentos/io/channels/telephony/testing';
 *
 * const manager = new CallManager({ provider: { provider: 'mock' }, inboundPolicy: 'open' });
 * const provider = new MockVoiceProvider();
 * manager.registerProvider(provider);
 * provider.onEvent((event) => manager.processNormalizedEvent(event));
 *
 * const { providerCallId, webhook } = provider.receiveCall({ from: '+15550000002', to: '+15550000001' });
 * const decision = await manager.processWebhook('mock', webhook).inbound;
 * provider.pressKey(providerCallId, '1');
 * ```
 */
export class MockVoiceProvider implements IVoiceCallProvider {
  readonly name = 'mock' as const;

  private calls = new Map<string, MockCallRecord>();
  private eventHandler?: (event: NormalizedCallEvent) => void;
  private readonly ringMs: number;
  private readonly answerMs: number;

  constructor(options: MockVoiceProviderOptions = {}) {
    this.ringMs = options.ringMs ?? 100;
    this.answerMs = options.answerMs ?? 300;
  }

  // ── Lifecycle ────────────────────────────────────────────────────────────

  /**
   * Initialize the mock provider. No-op since there is no external service.
   */
  async initialize(_config: VoiceCallConfig): Promise<void> {
    // Nothing to initialize for the mock provider.
  }

  /**
   * Shut down the mock provider -- clears all in-flight calls and timers.
   */
  async shutdown(): Promise<void> {
    for (const call of this.calls.values()) {
      for (const timer of call.timers) {
        clearTimeout(timer);
      }
    }
    this.calls.clear();
    this.eventHandler = undefined;
  }

  // ── Event subscription ───────────────────────────────────────────────────

  /**
   * Register the handler that receives the provider's normalized events, usually
   * `(event) => manager.processNormalizedEvent(event)`.
   */
  onEvent(handler: (event: NormalizedCallEvent) => void): void {
    this.eventHandler = handler;
  }

  // ── Webhook ──────────────────────────────────────────────────────────────

  /**
   * Verify a webhook request. Always valid: the mock's webhooks carry no signature.
   */
  verifyWebhook(_ctx: WebhookContext): WebhookVerificationResult {
    return { valid: true };
  }

  /**
   * Parse a mock webhook: a JSON body `{ "events": [...] }` of normalized events, as {@link receiveCall} builds it.
   * Anything else, and any event of an unknown kind or without a call id, yields no events.
   */
  parseWebhookEvent(ctx: WebhookContext): WebhookParseResult {
    let body: unknown;
    try {
      body = JSON.parse(ctx.body.toString());
    } catch {
      return { events: [] };
    }
    const events = (body as { events?: unknown } | null)?.events;
    if (!Array.isArray(events)) return { events: [] };
    return {
      events: events.filter((event): event is NormalizedCallEvent => {
        const candidate = event as Partial<NormalizedCallEvent> | null;
        return typeof candidate?.kind === 'string' && MOCK_WEBHOOK_KINDS.has(candidate.kind)
          && typeof candidate.providerCallId === 'string' && candidate.providerCallId.length > 0
          && typeof candidate.eventId === 'string';
      }),
    };
  }

  // ── Inbound calls and caller input ───────────────────────────────────────

  /**
   * Start a call coming in to the host's number. Returns the carrier's call id and the webhook announcing the call,
   * which the host passes to `CallManager.processWebhook` (or a route does) to have it admitted.
   *
   * @param input - The caller's and the called numbers. Use fake numbers such as `+15550000002`.
   */
  receiveCall(input: { from: string; to: string }): { providerCallId: string; webhook: WebhookContext } {
    const providerCallId = nextCallId();
    this.calls.set(providerCallId, { providerCallId, from: input.from, to: input.to, state: 'ringing', timers: [] });
    const incoming: NormalizedCallIncoming = {
      eventId: nextEventId(), providerCallId, timestamp: Date.now(), kind: 'call-incoming', direction: 'inbound', from: input.from, to: input.to,
    };
    return {
      providerCallId,
      webhook: { method: 'POST', url: 'https://mock.invalid/voice/webhook/mock', headers: {}, body: JSON.stringify({ events: [incoming] }) },
    };
  }

  /**
   * Answer an inbound call the manager admitted: the call is reported answered on the next microtask.
   */
  async answerCall(input: AnswerCallInput): Promise<void> {
    const record = this.calls.get(input.providerCallId);
    if (!record || record.state !== 'ringing') return;
    record.callId = input.callId;
    queueMicrotask(() => this.emitStateEvent(input.providerCallId, 'answered'));
  }

  /** Report one key the caller pressed, as a webhook `call-dtmf`. */
  pressKey(providerCallId: string, digit: string): void {
    this.emit({ eventId: nextEventId(), providerCallId, timestamp: Date.now(), kind: 'call-dtmf', digit });
  }

  /** Report a completed gather: the keys or speech the carrier collected. */
  completeGather(providerCallId: string, result: CallGatherResult): void {
    this.emit({ eventId: nextEventId(), providerCallId, timestamp: Date.now(), kind: 'call-gather-result', ...result });
  }

  /** Report the caller's speech as the carrier transcribed it. */
  transcribe(providerCallId: string, text: string, isFinal = true): void {
    this.emit({ eventId: nextEventId(), providerCallId, timestamp: Date.now(), kind: 'transcript', text, isFinal });
  }

  /** The caller hangs up: reports `call-hangup-user` and forgets the call. */
  callerHangup(providerCallId: string): void {
    const record = this.calls.get(providerCallId);
    if (!record) return;
    for (const timer of record.timers) clearTimeout(timer);
    this.calls.delete(providerCallId);
    this.emit({ eventId: nextEventId(), providerCallId, timestamp: Date.now(), kind: 'call-hangup-user' });
  }

  // ── Call Control ─────────────────────────────────────────────────────────

  /**
   * Initiate a simulated outbound call. The call rings after `ringMs` and is answered after `answerMs`.
   */
  async initiateCall(input: InitiateCallInput): Promise<InitiateCallResult> {
    const providerCallId = nextCallId();

    const record: MockCallRecord = {
      providerCallId,
      callId: input.callId,
      from: input.fromNumber,
      to: input.toNumber,
      state: 'initiated',
      timers: [],
    };

    this.calls.set(providerCallId, record);

    record.timers.push(
      setTimeout(() => this.emitStateEvent(providerCallId, 'ringing'), this.ringMs),
    );
    record.timers.push(
      setTimeout(() => this.emitStateEvent(providerCallId, 'answered'), this.answerMs),
    );

    return { providerCallId, success: true };
  }

  /**
   * Hang up a simulated call: reports `call-completed` with the seconds since the answer (0 for an unanswered call)
   * and forgets the call.
   */
  async hangupCall(input: HangupCallInput): Promise<void> {
    const record = this.calls.get(input.providerCallId);
    if (!record) return;

    for (const timer of record.timers) {
      clearTimeout(timer);
    }
    record.timers = [];
    this.calls.delete(input.providerCallId);

    this.emit({
      eventId: nextEventId(),
      providerCallId: input.providerCallId,
      kind: 'call-completed',
      timestamp: Date.now(),
      duration: record.answeredAt === undefined ? 0 : Math.round((Date.now() - record.answeredAt) / 1000),
    });
  }

  /**
   * Simulate TTS playback: nothing is reported, as a carrier reports nothing for a spoken prompt.
   */
  async playTts(input: PlayTtsInput): Promise<void> {
    const record = this.calls.get(input.providerCallId);
    if (!record) return;
    record.state = 'speaking';
  }

  // ── Internal ─────────────────────────────────────────────────────────────

  private emit(event: NormalizedCallEvent): void {
    this.eventHandler?.(event);
  }

  /**
   * Advance a call to a new state and emit the corresponding normalized event.
   */
  private emitStateEvent(providerCallId: string, newState: 'ringing' | 'answered'): void {
    const record = this.calls.get(providerCallId);
    if (!record) return;

    record.state = newState;
    const base = { eventId: nextEventId(), providerCallId, timestamp: Date.now() };
    if (newState === 'ringing') {
      this.emit({ ...base, kind: 'call-ringing' });
    } else {
      record.answeredAt = Date.now();
      this.emit({ ...base, kind: 'call-answered' });
    }
  }
}
