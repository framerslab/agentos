/**
 * @fileoverview Voice Call Manager — state machine for call lifecycle.
 *
 * Manages active calls, enforces monotonic state transitions, handles
 * webhook event processing, and persists call records. Provider-agnostic:
 * delegates to {@link IVoiceCallProvider} implementations for actual
 * telephony operations.
 *
 * Modeled after OpenClaw's 888-line CallManager with simplifications
 * for the AgentOS extension architecture.
 *
 * @module @framers/agentos/voice/CallManager
 */

import { randomUUID } from 'node:crypto';
import type { IVoiceCallProvider, InitiateCallInput } from './IVoiceCallProvider.js';
import type {
  CallDirection,
  CallGatherResult,
  CallId,
  CallMode,
  CallRecord,
  CallState,
  ITelephonyCallStore,
  NormalizedCallEvent,
  TranscriptEntry,
  VoiceCallConfig,
  VoiceProviderName,
  WebhookContext,
} from './types.js';
import {
  CONVERSATION_STATES,
  STATE_ORDER,
  TERMINAL_CALL_STATES,
} from './types.js';

/** The event kinds that end a call. */
const ENDING_EVENT_KINDS: ReadonlySet<NormalizedCallEvent['kind']> = new Set<NormalizedCallEvent['kind']>([
  'call-completed',
  'call-failed',
  'call-busy',
  'call-no-answer',
  'call-voicemail',
  'call-hangup-user',
  'call-error',
]);

// ============================================================================
// Event Emitter Types
// ============================================================================

/** Events emitted by the CallManager. */
export type CallManagerEventType =
  | 'call:initiated'
  | 'call:ringing'
  | 'call:answered'
  | 'call:active'
  | 'call:speaking'
  | 'call:listening'
  | 'call:ended'
  | 'call:error'
  | 'call:transcript'
  | 'call:speech-start'
  | 'call:dtmf'
  | 'call:gather'
  | 'media:connected';

export interface CallManagerEvent {
  type: CallManagerEventType;
  callId: CallId;
  call: CallRecord;
  data?: unknown;
}

export type CallManagerEventHandler = (event: CallManagerEvent) => void | Promise<void>;

function logCallDiagnostic(level: 'warn' | 'error', message: string): void {
  void import('../../../core/logging/loggerFactory.js')
    .then(({ createLogger }) => createLogger('CallManager')[level](message))
    .catch(() => { /* A host logger failure must leave callback processing and sibling handlers running. */ });
}

function recordGatherResult(call: CallRecord, result: CallGatherResult): CallGatherResult {
  const { input, digits, speech, confidence, status } = result;
  if (input !== 'none') call.inputs = (call.inputs ?? 0) + 1;
  return { input, digits, speech, confidence, status };
}

interface HangupTarget {
  providerCallId: CallRecord['providerCallId'];
  store?: ITelephonyCallStore;
}

// ============================================================================
// CallManager
// ============================================================================

export class CallManager {
  private readonly activeCalls = new Map<CallId, CallRecord>();
  private readonly hangupsInFlight = new Map<CallId, { target: HangupTarget; completion: Promise<void> }>();
  private readonly providerCallIdMap = new Map<string, CallId>();
  private readonly processedEventIds = new Set<string>();
  private readonly providers = new Map<VoiceProviderName, IVoiceCallProvider>();
  private readonly handlers: CallManagerEventHandler[] = [];
  private readonly config: VoiceCallConfig;
  /** The store each call was last persisted to or read from: the manager's own changes to the call commit there. */
  private readonly durableStores = new Map<CallId, ITelephonyCallStore>();
  /** Bot speech recorded on such a call and not yet committed to its store, oldest first. */
  private readonly unsavedSpeech = new Map<CallId, TranscriptEntry[]>();
  /** The last of this manager's store transactions: they run one at a time, in the order requested. */
  private durableTail: Promise<void> = Promise.resolve();
  /** Set by {@link dispose}: a store transaction still in flight then commits, but changes none of the manager's records. */
  private disposed = false;

  constructor(config: VoiceCallConfig) {
    this.config = config;
  }

  // ── Provider Management ──

  /**
   * Register a telephony provider.
   */
  registerProvider(provider: IVoiceCallProvider): void {
    this.providers.set(provider.name, provider);
  }

  /**
   * Get a registered provider by name.
   */
  getProvider(name?: VoiceProviderName): IVoiceCallProvider | undefined {
    if (name) return this.providers.get(name);
    return this.providers.get(this.config.provider.provider);
  }

  // ── Event Handlers ──

  /**
   * Register a handler for call events.
   * @returns Unsubscribe function.
   */
  on(handler: CallManagerEventHandler): () => void {
    this.handlers.push(handler);
    return () => {
      const idx = this.handlers.indexOf(handler);
      if (idx >= 0) this.handlers.splice(idx, 1);
    };
  }

  private emit(event: CallManagerEvent): void {
    for (const handler of this.handlers) {
      try {
        const result = handler(event);
        if (result instanceof Promise) {
          result.catch(() => {
            logCallDiagnostic('error', 'Call event handler failed');
          });
        }
      } catch {
        logCallDiagnostic('error', 'Call event handler failed');
      }
    }
  }

  // ── Call Initiation ──

  /**
   * Initiate an outbound phone call.
   *
   * Creates a CallRecord in 'initiated' state, delegates to the provider
   * to place the call, and returns the internal call ID.
   */
  async initiateCall(params: {
    toNumber: string;
    fromNumber?: string;
    mode?: CallMode;
    message?: string;
    seedId?: string;
    providerName?: VoiceProviderName;
  }): Promise<CallRecord> {
    const provider = this.getProvider(params.providerName);
    if (!provider) {
      throw new Error(
        `No provider registered for "${params.providerName || this.config.provider.provider}"`,
      );
    }

    const callId = randomUUID();
    const fromNumber = params.fromNumber || this.getDefaultFromNumber();
    const mode = params.mode || this.config.defaultMode || 'conversation';

    const call: CallRecord = {
      callId,
      provider: provider.name,
      state: 'initiated',
      direction: 'outbound',
      mode,
      ...(params.message !== undefined ? { message: params.message } : {}),
      fromNumber,
      toNumber: params.toNumber,
      seedId: params.seedId,
      transcript: [],
      processedEventIds: [],
      createdAt: Date.now(),
    };

    this.activeCalls.set(callId, call);

    // Build webhook URLs
    const baseUrl = this.config.webhookBaseUrl || 'http://localhost:3000';
    const webhookUrl = `${baseUrl}/voice/webhook/${provider.name}`;
    const statusCallbackUrl = `${baseUrl}/voice/status/${provider.name}`;
    const mediaStreamUrl = this.mediaStreamUrl();

    const input: InitiateCallInput = {
      callId,
      fromNumber,
      toNumber: params.toNumber,
      mode,
      message: params.message,
      notifyVoice: this.config.tts?.voice,
      webhookUrl,
      statusCallbackUrl,
      mediaStreamUrl,
      mediaStreamToken: callId, // Use callId as token for validation
    };

    try {
      const result = await provider.initiateCall(input);

      if (!result.success) {
        this.transitionState(call, 'failed');
        call.errorMessage = result.error;
        this.emit({ type: 'call:error', callId, call, data: { error: result.error } });
        return call;
      }

      call.providerCallId = result.providerCallId;
      call.providerRequestId = result.providerRequestId;
      this.providerCallIdMap.set(result.providerCallId, callId);
      this.emit({ type: 'call:initiated', callId, call });
    } catch (err) {
      this.transitionState(call, 'error');
      call.errorMessage = err instanceof Error ? err.message : String(err);
      this.emit({ type: 'call:error', callId, call, data: { error: call.errorMessage } });
    }

    return call;
  }

  // ── Call Control ──

  /**
   * End a call as `hangup-bot` and ask its carrier to hang up. A stored call commits the end and the pending
   * hangup together before the request. `call:ended` is emitted once, after the first attempt finishes.
   * A refused or failed request rejects the promise and leaves the hangup pending. Calling this method again
   * retries the command on the ended call. The flag clears when the carrier accepts the command or reports
   * that the current call leg ended. Pass the store after a restart to recover a pending hangup by call ID.
   * The store is read under the configured provider unless `providerName` selects another provider.
   * Concurrent requests for the same carrier identity share an attempt. A request for a newly bound leg waits
   * for the active attempt to finish before asking the carrier to hang up that leg.
   * If the initial end fails to commit, the carrier is still asked and the promise rejects with the store error.
   */
  async hangupCall(callId: CallId, store?: ITelephonyCallStore, providerName = this.config.provider.provider): Promise<void> {
    if (store && !this.activeCalls.has(callId)) {
      await this.durable(async () => {
        if (this.activeCalls.has(callId)) return;
        const stored = await store.withProvider(providerName, (tx) => tx.get(callId));
        if (!stored) throw new Error('unknown durable call');
        if (stored.pendingCarrierHangup) this.refreshDurable(stored, store, []);
      });
      if (this.disposed) throw new Error('call manager disposed before the carrier hangup');
    }
    const call = this.activeCalls.get(callId);
    if (!call) return;
    const inFlight = this.hangupsInFlight.get(callId);
    if (inFlight) return inFlight.completion;

    const target: HangupTarget = { providerCallId: call.providerCallId, store: this.durableStores.get(callId) };
    const completion = this.finishHangup(call, target);
    this.hangupsInFlight.set(callId, { target, completion });
    return completion;
  }

  private async finishHangup(initialCall: CallRecord, target: HangupTarget): Promise<void> {
    const { callId } = initialCall;
    let call = initialCall;
    try {
      for (;;) {
        const attempt = target.store
          ? this.hangupDurable(call, target.store, target)
          : this.hangupLocal(call, target);
        const outcome = await attempt.then(
          () => ({ accepted: true } as const),
          (error: unknown) => ({ accepted: false, error } as const),
        );
        const current = this.activeCalls.get(callId);
        if (current?.pendingCarrierHangup && current.providerCallId !== target.providerCallId) {
          // Cancellation applies to the request identity even if a call leg binds while it is in flight.
          call = current;
          target.providerCallId = current.providerCallId;
          continue;
        }
        if (!outcome.accepted) throw outcome.error;
        return;
      }
    } catch (error) {
      try {
        const { createLogger } = await import('../../../core/logging/loggerFactory.js');
        createLogger('CallManager').error('Carrier hangup attempt failed');
      } catch {
        // A host logger failure must not replace the original hangup error.
      }
      throw error;
    } finally {
      this.hangupsInFlight.delete(callId);
    }
  }

  private async hangupLocal(call: CallRecord, target: HangupTarget): Promise<void> {
    const ended = !TERMINAL_CALL_STATES.has(call.state);
    if (!ended && !call.pendingCarrierHangup) return;
    if (ended) this.markHangupPending(call);
    try {
      const providerCallId = target.providerCallId;
      if (call.pendingCarrierHangup && providerCallId) {
        await this.requestCarrierHangup(this.getProvider(call.provider), providerCallId);
        // A persistence transaction queued during the request may have installed a stored record.
        await this.durable(async () => {
          if (target.store) await this.clearStoredHangup(call, target.store, providerCallId);
          if (call.providerCallId === providerCallId) delete call.pendingCarrierHangup;
        });
      }
      if (!target.store && !call.pendingCarrierHangup) this.finalizeCall(call);
    } finally {
      if (ended) this.emit({ type: 'call:ended', callId: call.callId, call });
    }
  }

  private markHangupPending(call: CallRecord): void {
    this.transitionState(call, 'hangup-bot');
    call.endedAt = Date.now();
    if (call.providerCallId) call.pendingCarrierHangup = true;
  }

  /**
   * Add a bot speech entry to the transcript and transition to speaking.
   *
   * On a call persisted with {@link persistCall} or read by {@link processWebhookDurable}, the entry and the speaking
   * state also commit to the call's store, after the manager's earlier store transactions; until one commits them,
   * every later transaction for the call carries them, so a callback does not drop them from the manager's record.
   * When another manager has ended the call in the store meanwhile, the entry still commits to its transcript and the
   * call keeps its stored outcome. A failed commit is written to the console and left to the next transaction.
   */
  speakText(callId: CallId, text: string): void {
    const call = this.activeCalls.get(callId);
    if (!call || TERMINAL_CALL_STATES.has(call.state)) return;

    const entry = this.addTranscriptEntry(call, 'bot', text);
    this.transitionState(call, 'speaking');
    const store = this.durableStores.get(callId);
    if (store) {
      this.unsavedSpeech.set(callId, [...(this.unsavedSpeech.get(callId) ?? []), entry]);
      void this.saveSpeech(call.provider, callId, store);
    }
    this.emit({ type: 'call:speaking', callId, call, data: { text } });
  }

  // ── Webhook Processing ──

  /**
   * Process an incoming webhook from a telephony provider.
   *
   * Verifies the signature, parses events, and applies state transitions.
   * Idempotent — duplicate event IDs are silently skipped.
   */
  processWebhook(providerName: VoiceProviderName, ctx: WebhookContext): void {
    const provider = this.providers.get(providerName);
    if (!provider) {
      logCallDiagnostic('warn', 'Unknown voice provider');
      return;
    }

    // Verify webhook signature
    const verification = provider.verifyWebhook(ctx);
    if (!verification.valid) {
      logCallDiagnostic('warn', 'Webhook verification failed');
      return;
    }

    // Parse events
    const { events } = provider.parseWebhookEvent(ctx);

    // Apply both views of a gathered key before an input handler can end the call.
    const inputNotifications: CallManagerEvent[] | undefined =
      events.some((event) => event.kind === 'call-gather-result')
      && events.some((event) => event.kind === 'call-dtmf') ? [] : undefined;
    try {
      for (const event of events) {
        const normalized = { ...event, provider: providerName };
        if (inputNotifications) this.applyNormalizedEvent(normalized, inputNotifications);
        else this.processNormalizedEvent(normalized);
      }
    } finally {
      inputNotifications?.forEach((notification) => this.emit(notification));
    }
  }

  /**
   * Process a single normalized call event.
   *
   * With `eventHandling: 'carrier'` the event is matched to a call by its
   * provider and call id (or its request id), bound to that call's carrier
   * identity and applied once per record: a state the call has passed emits
   * nothing, a call emits one terminal notification, and the record stays in
   * the manager. This repairs transitions in process and adds no restart
   * durability; see {@link processWebhookDurable}. Otherwise the original
   * handling below applies, except that an event ending a call that has
   * already ended (the carrier's report of a hangup the manager asked for,
   * say) only acknowledges any pending carrier hangup and emits no second `call:ended`.
   *
   * In either handling, the first `notify-message-spoken` event for a notify
   * call requests a hangup. Later non-ending events retry a pending hangup.
   * Processing continues without waiting for either attempt.
   */
  processNormalizedEvent(event: NormalizedCallEvent): void {
    this.applyNormalizedEvent(event);
  }

  private applyNormalizedEvent(event: NormalizedCallEvent, inputNotifications?: CallManagerEvent[]): void {
    if (this.config.eventHandling === 'carrier') {
      const call = [...this.activeCalls.values()].find((candidate) => (!event.provider || candidate.provider === event.provider) && (candidate.providerCallId === event.providerCallId || (event.providerRequestId !== undefined && candidate.providerRequestId === event.providerRequestId)));
      if (!call) return;
      this.bindCarrierIdentity(call, event);
      if (call.pendingCarrierHangup) {
        this.handlePendingHangupEvent(call, event);
        return;
      }
      const spoken = this.isNotifyMessageSpoken(call, event);
      const notifications = this.applyCarrierEvent(call, event);
      for (const notification of notifications) {
        if (notification.type === 'call:dtmf' || notification.type === 'call:gather') {
          this.emitInput(notification, inputNotifications);
        } else {
          this.emit(notification);
        }
      }
      if (notifications.some((notification) => notification.type === 'call:answered')) this.setUpAnsweredCall(call);
      if (spoken) this.hangUpFromWebhook(call.callId);
      return;
    }
    const call = this.findCallByProviderCallId(event.providerCallId);
    if (call?.pendingCarrierHangup) {
      if ((!event.provider || event.provider === call.provider) && call.providerCallId === event.providerCallId) {
        this.handlePendingHangupEvent(call, event);
      }
      return;
    }
    // Idempotency check
    if (this.processedEventIds.has(event.eventId)) return;
    this.processedEventIds.add(event.eventId);

    if (!call) {
      // Could be an inbound call — create record if policy allows
      logCallDiagnostic('warn', 'Event for unknown call');
      return;
    }

    // A call ends once: an ending event for a call that has ended, such as the carrier's report of a hangup the
    // manager asked for, changes nothing and emits nothing.
    if (TERMINAL_CALL_STATES.has(call.state) && ENDING_EVENT_KINDS.has(event.kind)) {
      this.processedEventIds.delete(event.eventId);
      return;
    }

    call.processedEventIds.push(event.eventId);

    switch (event.kind) {
      case 'call-ringing':
        this.transitionState(call, 'ringing');
        this.emit({ type: 'call:ringing', callId: call.callId, call });
        break;

      case 'call-answered': {
        const before = call.state;
        this.transitionState(call, 'answered');
        const answeredNow = before !== 'answered' && call.state === 'answered';
        this.emit({ type: 'call:answered', callId: call.callId, call });
        // Auto-transition to active then listening for conversation mode
        if (call.mode === 'conversation') {
          this.transitionState(call, 'active');
          this.emit({ type: 'call:active', callId: call.callId, call });
          this.transitionState(call, 'listening');
          this.emit({ type: 'call:listening', callId: call.callId, call });
        }
        if (answeredNow) this.setUpAnsweredCall(call);
        break;
      }

      case 'call-completed':
        this.transitionState(call, 'completed');
        call.endedAt = Date.now();
        this.finalizeCall(call);
        this.emit({ type: 'call:ended', callId: call.callId, call });
        break;

      case 'call-failed':
        this.transitionState(call, 'failed');
        call.errorMessage = event.reason;
        call.endedAt = Date.now();
        this.finalizeCall(call);
        this.emit({ type: 'call:error', callId: call.callId, call, data: { error: event.reason } });
        break;

      case 'call-busy':
        this.transitionState(call, 'busy');
        call.endedAt = Date.now();
        this.finalizeCall(call);
        this.emit({ type: 'call:ended', callId: call.callId, call });
        break;

      case 'call-no-answer':
        this.transitionState(call, 'no-answer');
        call.endedAt = Date.now();
        this.finalizeCall(call);
        this.emit({ type: 'call:ended', callId: call.callId, call });
        break;

      case 'call-voicemail':
        this.transitionState(call, 'voicemail');
        call.endedAt = Date.now();
        this.finalizeCall(call);
        this.emit({ type: 'call:ended', callId: call.callId, call });
        break;

      case 'call-hangup-user':
        this.transitionState(call, 'hangup-user');
        call.endedAt = Date.now();
        this.finalizeCall(call);
        this.emit({ type: 'call:ended', callId: call.callId, call });
        break;

      case 'call-error':
        this.transitionState(call, 'error');
        call.errorMessage = event.error;
        call.endedAt = Date.now();
        this.finalizeCall(call);
        this.emit({ type: 'call:error', callId: call.callId, call, data: { error: event.error } });
        break;

      case 'transcript':
        if (event.isFinal) {
          this.addTranscriptEntry(call, 'user', event.text);
          this.transitionState(call, 'listening');
        }
        this.emit({
          type: 'call:transcript',
          callId: call.callId,
          call,
          data: { text: event.text, isFinal: event.isFinal },
        });
        break;

      case 'speech-start':
        this.emit({ type: 'call:speech-start', callId: call.callId, call });
        break;

      case 'media-stream-connected':
        call.streamSid = event.streamSid;
        this.emit({
          type: 'media:connected',
          callId: call.callId,
          call,
          data: { streamSid: event.streamSid },
        });
        break;

      case 'call-dtmf':
        // DTMF key-presses are informational events -- they do NOT trigger a
        // state transition. The call remains in its current state (typically
        // 'listening' or 'active') because pressing a phone key is not a
        // lifecycle event. Higher-level logic (IVR menus, PIN entry, etc.)
        // subscribes to the 'call:dtmf' event to react to caller input.
        //
        // The `digit` field contains '0'-'9', '*', '#', or rarely 'A'-'D'.
        // The `durationMs` field is set only when the provider's message carries
        // one: Twilio's documented media-stream `dtmf` message does not, and
        // Telnyx and Plivo webhooks omit it.
        this.emitInput({
          type: 'call:dtmf',
          callId: call.callId,
          call,
          data: { digit: event.digit, durationMs: event.durationMs },
        }, inputNotifications);
        break;

      case 'call-gather-result':
        if (!TERMINAL_CALL_STATES.has(call.state)) {
          this.emitInput(
            { type: 'call:gather', callId: call.callId, call, data: recordGatherResult(call, event) },
            inputNotifications,
          );
        }
        break;

      case 'notify-message-spoken':
        // The carrier has spoken a notify call's message to the end: the call has done its work.
        if (call.mode === 'notify') this.hangUpFromWebhook(call.callId);
        break;
    }
  }

  private emitInput(notification: CallManagerEvent, inputNotifications?: CallManagerEvent[]): void {
    if (inputNotifications) inputNotifications.push(notification);
    else this.emit(notification);
  }

  /** A matched end event acknowledges a pending local hangup without changing the call's outcome. */
  private handlePendingHangupEvent(call: CallRecord, event: NormalizedCallEvent): void {
    if (ENDING_EVENT_KINDS.has(event.kind)) {
      delete call.pendingCarrierHangup;
      this.finalizeCall(call);
    } else {
      this.hangUpFromWebhook(call.callId);
    }
  }

  /** Checks an event against the record's carrier identity, binding a pending `request:` identity to its call leg once. */
  private bindCarrierIdentity(call: CallRecord, event: NormalizedCallEvent): void {
    if (event.provider && event.provider !== call.provider) throw new Error('carrier provider mismatch');
    if (event.providerRequestId !== undefined && call.providerRequestId !== event.providerRequestId) throw new Error('carrier request mismatch');
    if (call.providerCallId !== event.providerCallId) {
      if (!call.providerRequestId || !event.providerRequestId || call.providerCallId !== `request:${call.providerRequestId}`) throw new Error('carrier call identity conflict');
      call.providerCallId = event.providerCallId;
    }
  }
  /** Applies one stable event to the record and returns its notifications; a processed id or a terminal record yields none. */
  private applyCarrierEvent(call: CallRecord, event: NormalizedCallEvent): CallManagerEvent[] {
    if (call.processedEventIds.includes(event.eventId) || TERMINAL_CALL_STATES.has(call.state)) return [];
    if (call.processedEventIds.length >= 10000) throw new Error('carrier event retention bound');
    call.processedEventIds.push(event.eventId);
    const out: CallManagerEvent[] = [];
    const emit = (type: CallManagerEventType, data?: unknown): void => { out.push({ type, callId: call.callId, call: structuredClone(call), data }); };
    const move = (state: CallState, type: CallManagerEventType): boolean => { const old = call.state; this.transitionState(call, state); if (old === call.state) return false; emit(type); return true; };
    const end = (state: CallState, error?: string): void => { this.transitionState(call, state); call.endedAt = event.timestamp; if (error) call.errorMessage = error; emit(error ? 'call:error' : 'call:ended', error ? { error } : undefined); };
    switch (event.kind) {
      case 'call-ringing': move('ringing', 'call:ringing'); break;
      case 'call-answered':
        if (move('answered', 'call:answered') && call.mode === 'conversation') { move('active', 'call:active'); move('listening', 'call:listening'); }
        break;
      case 'call-completed': end('completed'); break;
      case 'call-failed': end('failed', event.reason ?? 'call failed'); break;
      case 'call-busy': end('busy'); break;
      case 'call-no-answer': end('no-answer'); break;
      case 'call-voicemail': end('voicemail'); break;
      case 'call-hangup-user': end('hangup-user'); break;
      case 'call-error': end('error', event.error); break;
      case 'transcript':
        if (event.isFinal) { call.transcript.push({ timestamp: event.timestamp, speaker: 'user', text: event.text, isFinal: true }); this.transitionState(call, 'listening'); }
        emit('call:transcript', { text: event.text, isFinal: event.isFinal }); break;
      case 'speech-start': emit('call:speech-start'); break;
      case 'media-stream-connected': call.streamSid = event.streamSid; emit('media:connected', { streamSid: event.streamSid }); break;
      case 'call-dtmf': emit('call:dtmf', { digit: event.digit, durationMs: event.durationMs }); break;
      case 'call-gather-result': emit('call:gather', recordGatherResult(call, event)); break;
    }
    return out;
  }
  /** Inserts an admitted call once. A callback that races admission must be retried, never acknowledged. */
  async persistCall(callId: CallId, store: ITelephonyCallStore): Promise<CallRecord> {
    return this.durable(async () => {
      const local = this.activeCalls.get(callId);
      if (!local) throw new Error('unknown local call'); const snapshot = structuredClone(local);
      const saved = await store.withProvider(snapshot.provider, async (tx) => {
        const existing = await tx.get(callId); if (existing) return existing;
        await tx.put(snapshot); return snapshot;
      });
      this.refreshDurable(saved, store, []); return saved;
    });
  }
  /**
   * Verifies, binds and applies callbacks in the store transaction. State and dedupe commit together.
   * Unknown admission throws so the host returns a retryable response. Notifications happen only after
   * commit and are best-effort; financial/external effects must consume durable records, not handlers.
   * A call's bot speech not yet committed commits first, and the manager's record of each call becomes the
   * committed one with the speech recorded since on top; the manager's store transactions run one at a time.
   * A `notify-message-spoken` event on a live notify call counts as applied and requests a hangup after the commit.
   * A callback can also retry a pending hangup on an ended record, without counting as applied. Ending callbacks
   * clear the pending flag for the matched identity. The promise waits for the hangup and rejects with its error, or if the manager was
   * disposed before the attempt. Any carrier request runs outside the store transaction.
   */
  async processWebhookDurable(providerName: VoiceProviderName, context: WebhookContext, store: ITelephonyCallStore): Promise<{ accepted: boolean; applied: number }> {
    const provider = this.providers.get(providerName);
    if (!provider || provider.webhookIdentity !== 'stable-v1') throw new Error('stable carrier provider required');
    if (!provider.verifyWebhook(context).valid) return { accepted: false, applied: 0 };
    const events = provider.parseWebhookEvent(context).events;
    const result = await this.durable(async () => {
      const committed = await store.withProvider(providerName, async (tx) => {
        const notifications: CallManagerEvent[] = []; const calls = new Map<string, CallRecord>(); const speech = new Map<string, TranscriptEntry[]>(); const hangups = new Set<CallId>(); let applied = 0;
        for (const event of events) {
          if (event.provider !== providerName || !event.eventId.startsWith(`${providerName}:v1:`)) throw new Error('unstable carrier event');
          const call = await tx.find(event.providerCallId) ?? (event.providerRequestId ? await tx.find(`request:${event.providerRequestId}`) : undefined);
          if (!call) throw new Error('unknown carrier call');
          if (!speech.has(call.callId)) speech.set(call.callId, this.applyUnsavedSpeech(call));
          this.bindCarrierIdentity(call, event);
          // The hangup below ends the call; until it commits, a redelivery of the event is not a duplicate.
          const ends = this.isNotifyMessageSpoken(call, event);
          if (call.pendingCarrierHangup && ENDING_EVENT_KINDS.has(event.kind)) {
            delete call.pendingCarrierHangup;
            hangups.delete(call.callId);
          } else if (ends || call.pendingCarrierHangup) {
            hangups.add(call.callId);
          }
          const changed = ends ? [] : this.applyCarrierEvent(call, event); if (changed.length || ends) applied += 1;
          await tx.put(call); calls.set(call.callId, call); notifications.push(...changed);
        }
        return { applied, notifications, calls: [...calls.values()], speech, hangups };
      });
      for (const call of committed.calls) this.refreshDurable(call, store, committed.speech.get(call.callId) ?? []);
      for (const event of committed.notifications) this.emit(event);
      for (const event of committed.notifications) if (event.type === 'call:answered') this.setUpAnsweredCall(event.call);
      return { applied: committed.applied, hangups: committed.hangups };
    });
    // Outside the store queue: each hangup commits the call's end in a transaction of its own, then asks the carrier.
    for (const callId of result.hangups) {
      // A disposed manager no longer holds the call and cannot hang it up: refuse the webhook so it is redelivered.
      if (this.disposed) throw new Error('call manager disposed before the carrier hangup');
      await this.hangupCall(callId);
    }
    return { accepted: true, applied: result.applied };
  }
  /** Runs `work` once this manager's earlier store transactions, and the refreshes after them, have finished. */
  private durable<T>(work: () => Promise<T>): Promise<T> {
    const run = this.durableTail.then(work);
    this.durableTail = run.then(() => undefined, () => undefined);
    return run;
  }
  /**
   * Adds the call's unsaved bot speech to a stored record and returns the entries it took. A record another manager
   * has ended takes them too and keeps its outcome, since `transitionState` leaves an ended state as it is.
   */
  private applyUnsavedSpeech(call: CallRecord): TranscriptEntry[] {
    const speech = [...(this.unsavedSpeech.get(call.callId) ?? [])];
    for (const entry of speech) { call.transcript.push(structuredClone(entry)); this.transitionState(call, 'speaking'); }
    return speech;
  }
  /**
   * Makes a committed record the manager's record of the call: the speech the commit took leaves the unsaved list,
   * and speech recorded since stays on top until a later transaction commits it, on an ended call too, which keeps its
   * state. A disposed manager takes no record: a transaction in flight at {@link dispose} commits without refilling it.
   */
  private refreshDurable(call: CallRecord, store: ITelephonyCallStore, committed: TranscriptEntry[]): void {
    const inFlight = this.hangupsInFlight.get(call.callId);
    if (inFlight) inFlight.target.store = store;
    if (this.disposed) return;
    const unsaved = (this.unsavedSpeech.get(call.callId) ?? []).filter((entry) => !committed.includes(entry));
    if (unsaved.length) this.unsavedSpeech.set(call.callId, unsaved); else this.unsavedSpeech.delete(call.callId);
    const local = structuredClone(call);
    for (const entry of unsaved) { local.transcript.push(structuredClone(entry)); this.transitionState(local, 'speaking'); }
    this.activeCalls.set(call.callId, local); this.durableStores.set(call.callId, store);
    if (local.providerCallId) this.providerCallIdMap.set(local.providerCallId, local.callId);
  }
  /** Commits the call's unsaved bot speech after the manager's earlier store transactions; a failure leaves it unsaved. */
  private async saveSpeech(provider: VoiceProviderName, callId: CallId, store: ITelephonyCallStore): Promise<void> {
    try {
      await this.durable(async () => {
        if (!this.unsavedSpeech.get(callId)?.length) return;
        const committed = await store.withProvider(provider, async (tx) => {
          const stored = await tx.get(callId);
          if (!stored) throw new Error('unknown durable call');
          const speech = this.applyUnsavedSpeech(stored); await tx.put(stored); return { stored, speech };
        });
        this.refreshDurable(committed.stored, store, committed.speech);
      });
    } catch (err) {
      console.error('[CallManager] Saving bot speech failed:', err);
    }
  }
  /**
   * Commits and refreshes the pending hangup before sending it. The provider is resolved before the commit
   * so disposing the manager during that commit does not cancel the request.
   */
  private async hangupDurable(call: CallRecord, store: ITelephonyCallStore, target: HangupTarget): Promise<void> {
    const provider = this.getProvider(call.provider);
    const committed = await this.durable(async () => {
      const result = await store.withProvider(call.provider, async (tx) => {
        const stored = await tx.get(call.callId);
        if (!stored) throw new Error('unknown durable call');
        const speech = this.applyUnsavedSpeech(stored); const ended = !TERMINAL_CALL_STATES.has(stored.state);
        if (ended) this.markHangupPending(stored);
        await tx.put(stored); return { stored, speech, ended };
      });
      this.refreshDurable(result.stored, store, result.speech);
      return result;
    }).catch(async (error: unknown) => {
      // A callback committed ahead of this attempt may have bound the current carrier leg.
      const providerCallId = this.activeCalls.get(call.callId)?.providerCallId ?? call.providerCallId;
      if (providerCallId && !TERMINAL_CALL_STATES.has(call.state)) {
        target.providerCallId = providerCallId;
        await this.requestCarrierHangup(provider, providerCallId).catch(() => undefined);
      }
      throw error;
    });
    let stored = committed.stored;
    const providerCallId = stored.providerCallId;
    target.providerCallId = providerCallId;
    try {
      if (stored.pendingCarrierHangup && providerCallId) {
        await this.requestCarrierHangup(provider, providerCallId);
        stored = await this.durable(() => this.clearStoredHangup(call, store, providerCallId));
      }
    } finally {
      if (committed.ended) this.emit({ type: 'call:ended', callId: call.callId, call: structuredClone(stored) });
    }
  }

  private async clearStoredHangup(call: CallRecord, store: ITelephonyCallStore, providerCallId: string): Promise<CallRecord> {
    const current = await store.withProvider(call.provider, async (tx) => {
      const record = await tx.get(call.callId);
      if (!record) throw new Error('unknown durable call');
      // An accepted request cancellation does not acknowledge a newly bound call leg.
      if (record.pendingCarrierHangup && record.providerCallId === providerCallId) {
        delete record.pendingCarrierHangup;
        await tx.put(record);
      }
      return record;
    });
    this.refreshDurable(current, store, []);
    return current;
  }
  /**
   * Hands a call that has just reached `answered` to its provider's {@link IVoiceCallProvider.onCallAnswered}, with
   * the call's mode, its notify message and the configured TTS voice. It does not wait for the provider: webhook
   * processing goes on, and a provider that throws or rejects is written to the console, as a failed hangup is.
   */
  private setUpAnsweredCall(call: CallRecord): void {
    const provider = this.getProvider(call.provider);
    if (!provider?.onCallAnswered || !call.providerCallId) return;
    const report = (err: unknown): void => console.error('[CallManager] Setting up the answered call failed:', err);
    try {
      provider.onCallAnswered({
        callId: call.callId,
        providerCallId: call.providerCallId,
        direction: call.direction,
        mode: call.mode,
        ...(call.message !== undefined ? { message: call.message } : {}),
        ...(this.config.tts?.voice !== undefined ? { voice: this.config.tts.voice } : {}),
      }).catch(report);
    } catch (err) {
      report(err);
    }
  }

  /**
   * Whether a carrier event, not yet applied to the call, reports that the carrier has spoken the call's notify
   * message to the end ({@link NormalizedCallEvent} `notify-message-spoken`). Read before the event is applied: a
   * repeated event, or one for an ended call, is not new.
   */
  private isNotifyMessageSpoken(call: CallRecord, event: NormalizedCallEvent): boolean {
    return event.kind === 'notify-message-spoken' && call.mode === 'notify' && !call.processedEventIds.includes(event.eventId) && !TERMINAL_CALL_STATES.has(call.state);
  }

  /** Starts a synchronous webhook's hangup without waiting. {@link hangupCall} logs any failure. */
  private hangUpFromWebhook(callId: CallId): void {
    void this.hangupCall(callId).catch(() => undefined);
  }

  /** Lets a carrier refusal or transport failure reach the caller. */
  private async requestCarrierHangup(provider: IVoiceCallProvider | undefined, providerCallId: string): Promise<void> {
    if (!provider) throw new Error('carrier provider unavailable for hangup');
    await provider.hangupCall({ providerCallId });
  }

  // ── Query ──

  /** Get a call by internal ID. */
  getCall(callId: CallId): CallRecord | undefined {
    return this.activeCalls.get(callId);
  }

  /** Find a call by provider-assigned call ID. */
  findCallByProviderCallId(providerCallId: string): CallRecord | undefined {
    const callId = this.providerCallIdMap.get(providerCallId);
    if (callId) return this.activeCalls.get(callId);

    // Fallback linear search for edge cases
    for (const call of this.activeCalls.values()) {
      if (call.providerCallId === providerCallId) return call;
    }
    return undefined;
  }

  /** Get all active (non-terminal) calls. */
  getActiveCalls(): CallRecord[] {
    return Array.from(this.activeCalls.values());
  }

  // ── Inbound Call Handling ──

  /**
   * Handle an inbound call based on the configured policy.
   * Creates a CallRecord if the call is accepted.
   */
  handleInboundCall(params: {
    providerCallId: string;
    provider: VoiceProviderName;
    fromNumber: string;
    toNumber: string;
    seedId?: string;
  }): CallRecord | null {
    const policy = this.config.inboundPolicy || 'disabled';

    if (policy === 'disabled') return null;

    if (policy === 'allowlist') {
      const allowed = this.config.allowedNumbers || [];
      if (!allowed.includes(params.fromNumber)) return null;
    }

    const callId = randomUUID();
    const call: CallRecord = {
      callId,
      providerCallId: params.providerCallId,
      provider: params.provider,
      state: 'ringing',
      direction: 'inbound',
      mode: 'conversation',
      fromNumber: params.fromNumber,
      toNumber: params.toNumber,
      seedId: params.seedId,
      transcript: [],
      processedEventIds: [],
      createdAt: Date.now(),
    };

    this.activeCalls.set(callId, call);
    this.providerCallIdMap.set(params.providerCallId, callId);
    this.emit({ type: 'call:ringing', callId, call });

    return call;
  }

  /**
   * Answer an inbound call the host has admitted with {@link handleInboundCall} and, for
   * {@link processWebhookDurable}, persisted with {@link persistCall}, on a carrier that answers by command
   * ({@link IVoiceCallProvider.answerCall}). A carrier-profile Telnyx provider sends `answer`, carrying the media stream
   * URL when `streaming.enabled` is set, so the stream starts with the answer; the `call.answered` webhook that follows
   * moves the call to `listening`. On a carrier the host's answer XML answers (Twilio, Plivo), and with a legacy-profile
   * Telnyx provider, it sends nothing. A call that is no longer ringing (answered, or ended) is not answered again.
   *
   * @param callId - The id of the call {@link handleInboundCall} returned.
   * @throws When the manager holds no inbound call with this id, or when the carrier refuses the answer.
   */
  async answerInboundCall(callId: CallId): Promise<void> {
    const call = this.activeCalls.get(callId);
    if (!call || call.direction !== 'inbound') throw new Error(`[CallManager] no inbound call ${callId}`);
    if (call.state !== 'ringing' || !call.providerCallId) return;
    const provider = this.getProvider(call.provider);
    if (!provider?.answerCall) return;
    await provider.answerCall({ callId, providerCallId: call.providerCallId, mediaStreamUrl: this.mediaStreamUrl(), mediaStreamToken: callId });
  }

  // ── State Machine ──

  /**
   * Transition call state with monotonic enforcement.
   *
   * Rules:
   * 1. No-op for same state or already terminal.
   * 2. Terminal states can always be reached from non-terminal.
   * 3. Speaking ↔ Listening can cycle (conversation turns).
   * 4. Otherwise, only forward transitions in STATE_ORDER.
   */
  private transitionState(call: CallRecord, newState: CallState): void {
    // No-op for same state or already terminal
    if (call.state === newState || TERMINAL_CALL_STATES.has(call.state)) return;

    // Terminal states can always be reached
    if (TERMINAL_CALL_STATES.has(newState)) {
      call.state = newState;
      return;
    }

    // Allow cycling between speaking and listening
    if (CONVERSATION_STATES.has(call.state) && CONVERSATION_STATES.has(newState)) {
      call.state = newState;
      return;
    }

    // Only allow forward transitions
    const currentIndex = STATE_ORDER.indexOf(call.state);
    const newIndex = STATE_ORDER.indexOf(newState);
    if (newIndex > currentIndex) {
      call.state = newState;
    }
  }

  /** Add a transcript entry and return it. */
  private addTranscriptEntry(call: CallRecord, speaker: 'bot' | 'user', text: string): TranscriptEntry {
    const entry: TranscriptEntry = {
      timestamp: Date.now(),
      speaker,
      text,
      isFinal: true,
    };
    call.transcript.push(entry);
    return entry;
  }

  /** Move a call from active tracking after terminal state. */
  private finalizeCall(call: CallRecord): void {
    // Keep in activeCalls briefly for status queries, then clean up
    // In production, this would persist to DB and then remove
    if (call.providerCallId) {
      this.providerCallIdMap.delete(call.providerCallId);
    }
    for (const eventId of call.processedEventIds) {
      this.processedEventIds.delete(eventId);
    }
    // Remove from active calls after a brief delay for status queries
    setTimeout(() => {
      this.activeCalls.delete(call.callId);
    }, 30_000);
  }

  /**
   * The media stream URL a call is given when `streaming.enabled` is set: `webhookBaseUrl` (`http://localhost:3000`
   * when unset) with `http` replaced by `ws`, plus `streaming.wsPath` (`/voice/media-stream` when unset).
   */
  private mediaStreamUrl(): string | undefined {
    if (!this.config.streaming?.enabled) return undefined;
    const baseUrl = this.config.webhookBaseUrl || 'http://localhost:3000';
    return `${baseUrl.replace('http', 'ws')}${this.config.streaming.wsPath || '/voice/media-stream'}`;
  }

  /** Get the default "from" number from config. */
  private getDefaultFromNumber(): string {
    const prov = this.config.provider;
    if (prov.provider === 'mock') return '';
    return prov.config.fromNumber || '';
  }

  /**
   * Clean up all state (for shutdown).
   *
   * A store transaction already in flight still commits, and a hangup whose end is committing still asks its
   * carrier, but neither changes the records of a disposed manager.
   */
  dispose(): void {
    this.disposed = true;
    this.activeCalls.clear();
    this.providerCallIdMap.clear();
    this.processedEventIds.clear();
    this.providers.clear();
    this.handlers.length = 0;
    this.durableStores.clear();
    this.unsavedSpeech.clear();
  }
}

// ============================================================================
// Host manager binding
// ============================================================================

/** Minimal typed tool target shared by carrier packs and a host-owned manager. */
export interface VoiceCallToolHandler {
  /** Starts a call through the binding's provider. */
  initiateCall(toNumber: string, message?: string, mode?: CallMode): Promise<CallRecord>;
  /** Adds the bot's text to the manager's conversation; media synthesis remains host wiring. */
  speakText(callId: string, text: string): void;
  /** Hangs up the selected call. */
  hangupCall(callId: string): Promise<void>;
  /** Returns the host manager's current record. */
  getCallStatus(callId: string): CallRecord | undefined;
  /** Returns the host manager's retained records. */
  getActiveCalls(): CallRecord[];
}
/** Public carrier binding; tools and webhook hosts share the actual manager instance. */
export interface VoiceProviderBinding {
  /** The provider registered on the selected manager. */
  readonly provider: IVoiceCallProvider;
  /** The current host-owned manager. */
  readonly manager: CallManager;
  /** Stable proxy object whose operations use the current manager. */
  readonly toolHandler: VoiceCallToolHandler;
  /** Explicitly rebinds tools; the caller disposes the old manager when it owns its lifetime. */
  setManager(manager: CallManager): void;
}
/** Registers the provider and exposes a replaceable manager binding without a private hidden instance. */
export function bindVoiceProvider(provider: IVoiceCallProvider, initial: CallManager): VoiceProviderBinding {
  let manager = initial; manager.registerProvider(provider);
  const toolHandler: VoiceCallToolHandler = {
    initiateCall: (toNumber, message, mode) => manager.initiateCall({ toNumber, message, mode, providerName: provider.name }),
    speakText: (id, text) => manager.speakText(id, text), hangupCall: (id) => manager.hangupCall(id),
    getCallStatus: (id) => manager.getCall(id), getActiveCalls: () => manager.getActiveCalls(),
  };
  return { provider, get manager() { return manager; }, toolHandler, setManager: (next) => { next.registerProvider(provider); manager = next; } };
}
