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

import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { AnswerCallInput, IVoiceCallProvider, InitiateCallInput } from './IVoiceCallProvider.js';
import { isCallControl, type ICallControl } from './ICallControl.js';
import {
  CallCapabilityUnavailableError,
  type CallCapabilityContext,
  type CallCapabilityPayload,
  type CallCapabilityRegistry,
  type CallMediaPath,
} from './capabilities.js';
import type { ExtensionManager } from '../../../extensions/ExtensionManager.js';
import { EXTENSION_KIND_CALL_CAPABILITY, EXTENSION_KIND_VOICE_CALL_PROVIDER } from '../../../extensions/types.js';
import type { TransportDtmfEvent } from '../../voice-pipeline/dtmf.js';
import type {
  CallDirection,
  CallGatherResult,
  CallId,
  CallMode,
  CallRecord,
  CallState,
  InboundAdmission,
  InboundDecision,
  InboundDecisionReason,
  InboundPolicyConfig,
  IPairingStore,
  ITelephonyCallStore,
  NormalizedCallEvent,
  NormalizedCallIncoming,
  NormalizedCallRecording,
  TranscriptEntry,
  VoiceCallConfig,
  VoiceProviderName,
  WebhookContext,
} from './types.js';
import { evaluateInboundPolicy, normalizePhoneNumber } from './inbound.js';
import { InMemoryPairingStore } from './PairingStore.js';
import {
  CONVERSATION_STATES,
  STATE_ORDER,
  TERMINAL_CALL_STATES,
} from './types.js';
import { createContentSafeConsole } from '../../../core/logging/contentSafeConsole.js';

/** This module's fixed diagnostic origin; no runtime name enters telemetry. */
const console = createContentSafeConsole('channels');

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
  | 'call:capability'
  | 'call:recording'
  | 'media:connected';

export interface CallManagerEvent {
  type: CallManagerEventType;
  callId: CallId;
  call: CallRecord;
  data?: unknown;
}

export type CallManagerEventHandler = (event: CallManagerEvent) => void | Promise<void>;

/** What {@link CallManager.processWebhook} reports about one webhook. */
export interface WebhookProcessResult {
  /**
   * Set for a webhook that announced an inbound call: the manager's decision. It settles once the call is admitted
   * or refused and any carrier command (Telnyx `answer` or `reject`) has been sent, and rejects when the pairing
   * store or that command fails.
   */
  inbound?: Promise<InboundDecision>;
}

/** What {@link CallManager.processWebhookDurable} reports about one webhook. */
export interface DurableWebhookResult {
  /** Whether the webhook's signature was verified. */
  accepted: boolean;
  /** Events that changed a stored call, an admitted inbound call included. */
  applied: number;
  /** Set for a webhook that announced an inbound call: the manager's decision. */
  inbound?: InboundDecision;
}

/** The SHA-256 digest a pairing code is kept and compared as. */
function pairingDigest(code: string): Buffer {
  return createHash('sha256').update(code.trim(), 'utf8').digest();
}

/** The longest delay a timer takes (2^31 - 1 ms); a longer one fires at once. */
const MAX_TIMER_MS = 2_147_483_647;

/** Entries the inbound rate limit's history holds before it drops callers with no call inside the window. */
const INBOUND_HISTORY_BOUND = 10_000;

function logCallDiagnostic(level: 'warn' | 'error', message: string): void {
  void import('../../../core/logging/loggerFactory.js')
    .then(({ createLogger }) => createLogger('CallManager')[level](message))
    .catch(() => { /* A host logger failure must leave callback processing and sibling handlers running. */ });
}

/**
 * The data of a `call:recording` event: the recording's state, its id and its length, never its file or URL (content).
 */
function recordingNotice(event: NormalizedCallRecording): { state: 'started' | 'saved' | 'failed'; recordingId?: string; durationSeconds?: number } {
  const state = event.kind === 'call-recording-started' ? 'started' : event.kind === 'call-recording-saved' ? 'saved' : 'failed';
  return {
    state,
    ...(event.recordingId !== undefined ? { recordingId: event.recordingId } : {}),
    ...(event.durationSeconds !== undefined ? { durationSeconds: event.durationSeconds } : {}),
  };
}

function recordGatherResult(call: CallRecord, result: CallGatherResult): CallGatherResult {
  const { input, digits, speech, confidence, status } = result;
  if (input !== 'none') call.inputs = (call.inputs ?? 0) + 1;
  return { input, digits, speech, confidence, status };
}

/** A place held for an inbound admission until its call is published. */
interface InboundReservation {
  /** Frees the place; the published call (if any) counts from now on. */
  release(): void;
  /** Removes the caller's charge against `inboundRateLimit`. */
  rollback(): void;
}

interface HangupTarget {
  providerCallId: CallRecord['providerCallId'];
  store?: ITelephonyCallStore;
  /** The state the hangup ends a live call in: `hangup-bot`, or `timeout` at the maximum duration. */
  endState: CallState;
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
  /** Where paired numbers are kept. */
  private readonly pairingStore: IPairingStore;
  /** The pairing code's digest, read once from the config; the code itself is not kept. */
  private readonly pairingCodeDigest?: Buffer;
  /** Admissions that passed the limits and have not yet published their call, held against `maxConcurrentInboundCalls`. */
  private reservedInbound = 0;
  /** Carrier calls the policy refused, newest last: their later events are acknowledged and change nothing. */
  private readonly refusedInbound = new Set<string>();
  /** When each caller's admitted calls arrived, for `inboundRateLimit`. */
  private readonly inboundHistory = new Map<string, number[]>();
  /** Each live answered call's `maxDurationSeconds` timer. */
  private readonly durationTimers = new Map<CallId, ReturnType<typeof setTimeout>>();
  /** Inbound calls being decided, by provider and carrier call id. */
  private readonly admissionsInFlight = new Map<string, Promise<{ decision: InboundDecision; created: boolean }>>();
  /** The call capabilities packs offer, by name: several packs can offer one, each for its providers and media paths. */
  private readonly capabilityPacks = new Map<string, CallCapabilityPayload[]>();
  /** The media path a host attached to each call. */
  private readonly callMedia = new Map<CallId, CallMediaPath>();
  /** Each call's capabilities, created on first use, and the signal that aborts as the call ends. */
  private readonly callCapabilities = new Map<CallId, { created: Map<string, Promise<unknown>>; ended: AbortController }>();

  constructor(config: VoiceCallConfig) {
    // The pairing code is kept only as its digest: the retained configuration leaves it out.
    const { pairingCode, ...retained } = config;
    this.config = retained;
    this.pairingStore = config.pairingStore ?? new InMemoryPairingStore();
    if (pairingCode) this.pairingCodeDigest = pairingDigest(pairingCode);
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
    return this.providers.get(this.configuredProvider());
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
    // An ended call needs no duration limit.
    if (event.type === 'call:ended' || event.type === 'call:error') this.clearDurationGuard(event.callId);
    // A call that ended, by its end or by a terminal error, stops its capabilities and lets go of its media path.
    if (event.type === 'call:ended' || (event.type === 'call:error' && TERMINAL_CALL_STATES.has(event.call.state))) this.releaseCallCapabilities(event.callId);
    // Over the handlers as the event began: one a handler removes (a capability's key listener that hangs up) does not
    // move the next into the slot just visited, so every observer hears the event.
    for (const handler of [...this.handlers]) {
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
        `No provider registered for "${params.providerName || this.configuredProvider()}"`,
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
  async hangupCall(callId: CallId, store?: ITelephonyCallStore, providerName = this.configuredProvider()): Promise<void> {
    if (store && !this.activeCalls.has(callId)) {
      await this.durable(async () => {
        if (this.activeCalls.has(callId)) return;
        const stored = await store.withProvider(providerName, (tx) => tx.get(callId));
        if (!stored) throw new Error('unknown durable call');
        if (stored.pendingCarrierHangup) this.refreshDurable(stored, store, []);
      });
      if (this.disposed) throw new Error('call manager disposed before the carrier hangup');
    }
    return this.beginHangup(callId, 'hangup-bot');
  }

  /** Starts, or joins, the hangup of a call the manager holds, ending a live call in `endState`. */
  private beginHangup(callId: CallId, endState: CallState): Promise<void> {
    const call = this.activeCalls.get(callId);
    if (!call) return Promise.resolve();
    const inFlight = this.hangupsInFlight.get(callId);
    if (inFlight) return inFlight.completion;

    const target: HangupTarget = { providerCallId: call.providerCallId, store: this.durableStores.get(callId), endState };
    // The attempt is registered before it starts: ending the call aborts its capabilities' signals synchronously, and
    // a capability that hangs up from its abort listener joins this attempt instead of asking the carrier again.
    let settle!: { resolve: () => void; reject: (error: unknown) => void };
    const completion = new Promise<void>((resolve, reject) => {
      settle = { resolve, reject };
    });
    this.hangupsInFlight.set(callId, { target, completion });
    this.finishHangup(call, target).then(settle.resolve, settle.reject);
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
    if (ended) {
      this.markHangupPending(call, target.endState);
      // The call is ended from here: its capabilities stop now, while the carrier is still asked to hang up.
      this.releaseCallCapabilities(call.callId);
    }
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

  private markHangupPending(call: CallRecord, endState: CallState = 'hangup-bot'): void {
    this.transitionState(call, endState);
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
   * Idempotent — duplicate event IDs are silently skipped. A webhook that fails
   * verification changes nothing and returns `{}`.
   *
   * A webhook announcing an inbound call (`call-incoming`) is decided under the
   * inbound policy (see {@link CallManager.processWebhookDurable}); the result's
   * `inbound` promise carries the decision, whose `answerXml` the host route
   * returns to Twilio or Plivo.
   */
  processWebhook(providerName: VoiceProviderName, ctx: WebhookContext): WebhookProcessResult {
    const provider = this.providers.get(providerName);
    if (!provider) {
      logCallDiagnostic('warn', 'Unknown voice provider');
      return {};
    }

    // Verify webhook signature
    const verification = provider.verifyWebhook(ctx);
    if (!verification.valid) {
      logCallDiagnostic('warn', 'Webhook verification failed');
      return {};
    }

    // Parse events
    const parsed = provider.parseWebhookEvent(ctx).events;
    const incoming = parsed.find((event): event is NormalizedCallIncoming => event.kind === 'call-incoming');
    const events = parsed.filter((event) => event.kind !== 'call-incoming');
    // The admission starts first, so the webhook's other events for the call (Plivo's answer) wait for its record.
    const inbound = incoming ? this.admitInbound(provider, { ...incoming, provider: providerName }).then(({ decision }) => decision) : undefined;
    // The host may ignore the result: a failure is logged here and still rejects the promise it holds.
    if (inbound) void inbound.catch(() => logCallDiagnostic('error', 'Inbound call admission failed'));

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
    return inbound ? { inbound } : {};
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
    if (event.kind === 'call-incoming') {
      // An inbound call is decided under the inbound policy; the decision is not returned here.
      const provider = this.getProvider(event.provider);
      if (!provider) {
        logCallDiagnostic('warn', 'Unknown voice provider');
        return;
      }
      void this.admitInbound(provider, event).catch(() => logCallDiagnostic('error', 'Inbound call admission failed'));
      return;
    }
    this.applyNormalizedEvent(event);
  }

  private applyNormalizedEvent(event: NormalizedCallEvent, inputNotifications?: CallManagerEvent[]): void {
    // A refused call's later events (its hangup after a reject) change nothing.
    if (this.isRefusedInbound(event)) return;
    // An event for a call still being admitted applies once the admission settles, so it is not lost.
    const admitting = this.admissionsInFlight.get(JSON.stringify([event.provider ?? this.configuredProvider(), event.providerCallId]));
    if (admitting) {
      const apply = (): void => this.applyNormalizedEvent(event);
      void admitting.then(apply, apply);
      return;
    }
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
        // A repeated answered status (Twilio's answer URL requested again after a prompt's redirect) changes nothing.
        if (!answeredNow) break;
        call.answeredAt = Date.now();
        this.emit({ type: 'call:answered', callId: call.callId, call });
        // Auto-transition to active then listening for conversation mode
        if (call.mode === 'conversation') {
          this.transitionState(call, 'active');
          this.emit({ type: 'call:active', callId: call.callId, call });
          this.transitionState(call, 'listening');
          this.emit({ type: 'call:listening', callId: call.callId, call });
        }
        this.setUpAnsweredCall(call);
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

      case 'call-recording-started':
      case 'call-recording-saved':
      case 'call-recording-failed':
        this.emit({ type: 'call:recording', callId: call.callId, call, data: recordingNotice(event) });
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
      case 'call-answered': {
        if (!TERMINAL_CALL_STATES.has(call.state) && STATE_ORDER.indexOf(call.state) < STATE_ORDER.indexOf('answered')) call.answeredAt = event.timestamp;
        if (move('answered', 'call:answered') && call.mode === 'conversation') { move('active', 'call:active'); move('listening', 'call:listening'); }
        break;
      }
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
      case 'call-recording-started':
      case 'call-recording-saved':
      case 'call-recording-failed': emit('call:recording', recordingNotice(event)); break;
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
   *
   * A webhook announcing an inbound call (`call-incoming`) is decided under the inbound policy (`inboundPolicy`,
   * `allowedNumbers`, the pairing store, `inboundRateLimit`, `maxConcurrentInboundCalls`), after its signature has
   * been verified. An admitted caller gets a `ringing` record in `conversation` mode, committed to the store, and
   * `call:ringing`; the result's `inbound` decision carries the carrier's answer: the stream TwiML or XML for Twilio
   * and Plivo, or, for a carrier-profile Telnyx provider, the `answer` command already sent. A refused caller gets no
   * record: the decision carries the rejecting TwiML or XML, or Telnyx's `reject` command is sent. A redelivered
   * inbound webhook finds the stored call and answers it again without a second record; a failed carrier command
   * rejects the promise, so the host returns an error and the carrier retries.
   */
  async processWebhookDurable(providerName: VoiceProviderName, context: WebhookContext, store: ITelephonyCallStore): Promise<DurableWebhookResult> {
    const provider = this.providers.get(providerName);
    if (!provider || provider.webhookIdentity !== 'stable-v1') throw new Error('stable carrier provider required');
    if (!provider.verifyWebhook(context).valid) return { accepted: false, applied: 0 };
    const parsed = provider.parseWebhookEvent(context).events;
    const incoming = parsed.find((event): event is NormalizedCallIncoming => event.kind === 'call-incoming');
    const events = parsed.filter((event) => event.kind !== 'call-incoming');
    let admission: { decision: InboundDecision; created: boolean } | undefined;
    if (incoming) {
      if (incoming.provider !== providerName || !incoming.eventId.startsWith(`${providerName}:v1:`)) throw new Error('unstable carrier event');
      admission = await this.admitInbound(provider, incoming, store);
    }
    const result = await this.durable(async () => {
      const committed = await store.withProvider(providerName, async (tx) => {
        const notifications: CallManagerEvent[] = []; const calls = new Map<string, CallRecord>(); const speech = new Map<string, TranscriptEntry[]>(); const hangups = new Set<CallId>(); let applied = 0;
        for (const event of events) {
          if (event.provider !== providerName || !event.eventId.startsWith(`${providerName}:v1:`)) throw new Error('unstable carrier event');
          // A refused call's later events (its hangup after a reject) are acknowledged and change nothing.
          if (this.isRefusedInbound(event)) continue;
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
    const applied = result.applied + (admission?.created ? 1 : 0);
    return admission ? { accepted: true, applied, inbound: admission.decision } : { accepted: true, applied };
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
    // A record that ends the call, this manager's hangup or another's, stops the call's capabilities.
    if (TERMINAL_CALL_STATES.has(local.state)) this.releaseCallCapabilities(local.callId);
    // A stored call answered before this manager read it keeps its limit, for the time it has left.
    if (local.answeredAt !== undefined) this.armDurationGuard(local);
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
        // A call the manager let go of while the save ran (finalizeCall drops an ended call's record) stays let go:
        // refreshing would install its record and its carrier lookup again, with no end to drop them.
        const local = this.activeCalls.get(callId);
        if (!local) {
          this.unsavedSpeech.delete(callId);
          return;
        }
        // A call that ended here while the save ran (an end the store has not taken) keeps its end: the committed row
        // is still live, and would make the call live again. Only the speech the save committed leaves the unsaved list.
        if (TERMINAL_CALL_STATES.has(local.state) && !TERMINAL_CALL_STATES.has(committed.stored.state)) {
          const unsaved = (this.unsavedSpeech.get(callId) ?? []).filter((entry) => !committed.speech.includes(entry));
          if (unsaved.length) this.unsavedSpeech.set(callId, unsaved); else this.unsavedSpeech.delete(callId);
          return;
        }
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
        if (ended) this.markHangupPending(stored, target.endState);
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
    this.armDurationGuard(this.activeCalls.get(call.callId) ?? call);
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
   * Handle an inbound call based on the configured policy, for a host that parses the carrier's request itself.
   * Creates a CallRecord if the call is accepted; a call the manager already holds for that carrier call id is
   * returned as it is. It applies `disabled` and `allowlist` (numbers compared in E.164); `pairing` and `open` admit
   * every caller here. Webhook admission ({@link processWebhook}, {@link processWebhookDurable}) applies the whole
   * policy, pairing and the rate limits included.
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

    // A call already admitted, by an earlier call or from its webhook, is returned as it is.
    const existing = this.findCallByProviderCallId(params.providerCallId);
    if (existing && existing.provider === params.provider) return existing;

    if (policy === 'allowlist') {
      const decision = evaluateInboundPolicy(params.fromNumber, this.inboundPolicyConfig(), new Set());
      if (!decision.accept) return null;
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

  /**
   * Pairs the caller of an inbound call admitted to pair (its decision said `pairing: 'required'`): when `code` is the
   * configured `pairingCode`, the caller's number goes into the pairing store, the call's admission becomes `paired`
   * (committed to the call's store when it has one), and later calls from the number are admitted as `paired`.
   *
   * The code is compared with the configured one's SHA-256 digest in constant time, after surrounding spaces are
   * trimmed. After `maxPairingAttempts` wrong codes (3 by default) on one call, every further code is refused.
   * Neither the code nor the number is logged.
   *
   * @param callId - The admitted call.
   * @param code - The code the caller entered (gathered keys or speech).
   * @returns Whether the caller is now paired; `false` for a wrong code, a used-up call, or a call not waiting to pair.
   * @throws When the pairing store or the call's store fails.
   */
  async completePairing(callId: CallId, code: string): Promise<boolean> {
    const call = this.activeCalls.get(callId);
    if (!call || call.direction !== 'inbound' || TERMINAL_CALL_STATES.has(call.state)) return false;
    const expected = this.pairingCodeDigest;
    if (!expected) return false;
    const matches = timingSafeEqual(pairingDigest(code), expected);
    const number = normalizePhoneNumber(call.fromNumber, this.config.defaultCallingCode);
    if (matches && !number) return false;
    const maxAttempts = this.config.maxPairingAttempts ?? 3;
    /** Counts the attempt on a record; a wrong code is kept on the record so every manager sees it. */
    const attempt = (record: CallRecord): 'paired' | 'refused' | 'closed' => {
      const admission = record.admission;
      if (record.direction !== 'inbound' || admission?.pairing !== 'required' || TERMINAL_CALL_STATES.has(record.state)) return 'closed';
      const attempts = admission.pairingAttempts ?? 0;
      if (attempts >= maxAttempts) return 'closed';
      if (matches) return 'paired';
      record.admission = { ...admission, pairingAttempts: attempts + 1 };
      return 'refused';
    };
    const completed: InboundAdmission = { reason: 'paired', pairing: 'completed' };
    const store = this.durableStores.get(callId);
    if (!store) {
      const outcome = attempt(call);
      if (outcome === 'refused') logCallDiagnostic('warn', 'Pairing code refused');
      if (outcome !== 'paired') return false;
      await this.pairingStore.add(number!);
      call.admission = completed;
      return true;
    }
    // A stored call counts its attempts in its store, so another manager or a restart starts from the same count.
    const outcome = await this.updateStoredCall(store, call.provider, callId, attempt);
    if (outcome === 'refused') logCallDiagnostic('warn', 'Pairing code refused');
    if (outcome !== 'paired') return false;
    await this.pairingStore.add(number!);
    // Completion is published by the commit: a failed commit leaves the call waiting to pair, and a retry pairs again.
    await this.updateStoredCall(store, call.provider, callId, (record) => {
      if (record.admission?.pairing === 'required') record.admission = completed;
    });
    return true;
  }

  /** Changes a stored call in one transaction, with its unsaved speech, and makes the committed record the manager's. */
  private updateStoredCall<T>(store: ITelephonyCallStore, provider: VoiceProviderName, callId: CallId, change: (record: CallRecord) => T): Promise<T> {
    return this.durable(async () => {
      const committed = await store.withProvider(provider, async (tx) => {
        const stored = await tx.get(callId);
        if (!stored) throw new Error('unknown durable call');
        const result = change(stored);
        const speech = this.applyUnsavedSpeech(stored);
        await tx.put(stored);
        return { stored, speech, result };
      });
      this.refreshDurable(committed.stored, store, committed.speech);
      return committed.result;
    });
  }

  /**
   * Decides an inbound call announced by a verified webhook, creates its record when it is admitted, and gives the
   * carrier its answer. A call the manager or its store already holds is answered again, never created twice; a
   * redelivery that arrives while the first delivery is still being decided shares that decision.
   */
  private admitInbound(
    provider: IVoiceCallProvider,
    event: NormalizedCallIncoming,
    store?: ITelephonyCallStore,
  ): Promise<{ decision: InboundDecision; created: boolean }> {
    const key = JSON.stringify([provider.name, event.providerCallId]);
    const running = this.admissionsInFlight.get(key);
    if (running) {
      return running.then(async ({ decision }) => {
        // A durable delivery joining an in-process admission stores the call it admitted.
        if (store && decision.accept && decision.callId && !this.durableStores.has(decision.callId)) await this.persistCall(decision.callId, store);
        return { decision, created: false };
      });
    }
    const admission = this.decideInbound(provider, event, store).finally(() => this.admissionsInFlight.delete(key));
    this.admissionsInFlight.set(key, admission);
    return admission;
  }

  /** {@link admitInbound}'s work for one delivery. */
  private async decideInbound(
    provider: IVoiceCallProvider,
    event: NormalizedCallIncoming,
    store?: ITelephonyCallStore,
  ): Promise<{ decision: InboundDecision; created: boolean }> {
    const existing = await this.findInbound(provider.name, event.providerCallId, store);
    if (existing) {
      if (store && !this.durableStores.has(existing.callId)) await this.persistCall(existing.callId, store);
      this.refusedInbound.delete(JSON.stringify([provider.name, event.providerCallId]));
      return { decision: await this.answerAdmitted(provider, this.activeCalls.get(existing.callId) ?? existing), created: false };
    }

    const policy = this.inboundPolicyConfig();
    const caller = normalizePhoneNumber(event.from, policy.defaultCallingCode);
    const paired = new Set<string>();
    if (policy.policy === 'pairing' && caller && (await this.pairingStore.has(caller))) paired.add(caller);
    if (this.disposed) throw new Error('call manager disposed before the admission');
    let verdict = evaluateInboundPolicy(event.from, policy, paired);
    let reservation: InboundReservation | undefined;
    if (verdict.accept) {
      const limited = this.reserveInbound(caller ?? event.from);
      if (typeof limited === 'string') verdict = { accept: false, reason: limited };
      else reservation = limited;
    }
    if (!verdict.accept) {
      this.rememberRefused(provider.name, event.providerCallId);
      logCallDiagnostic('warn', `Inbound call refused: ${verdict.reason}`);
      await provider.rejectCall?.({ providerCallId: event.providerCallId });
      const answerXml = provider.inboundRejectXml?.();
      return { decision: { accept: false, reason: verdict.reason, ...(answerXml !== undefined ? { answerXml } : {}) }, created: false };
    }

    const call: CallRecord = {
      callId: randomUUID(),
      providerCallId: event.providerCallId,
      ...(event.providerRequestId ? { providerRequestId: event.providerRequestId } : {}),
      provider: provider.name,
      state: 'ringing',
      direction: 'inbound',
      mode: 'conversation',
      fromNumber: caller ?? event.from,
      toNumber: normalizePhoneNumber(event.to, policy.defaultCallingCode) ?? event.to,
      transcript: [],
      processedEventIds: [],
      createdAt: Date.now(),
      admission: { reason: verdict.reason, ...(verdict.pairing ? { pairing: verdict.pairing } : {}) },
    };
    let record = call;
    let created = true;
    try {
      if (store) {
        const saved = await this.durable(async () => {
          const result = await store.withProvider(provider.name, async (tx) => {
            // A redelivery admitted by another manager meanwhile keeps that manager's record.
            const found = await tx.find(event.providerCallId);
            if (found) return { record: found, created: false };
            await tx.put(call);
            return { record: call, created: true };
          });
          this.refreshDurable(result.record, store, []);
          return result;
        });
        record = this.activeCalls.get(saved.record.callId) ?? saved.record;
        created = saved.created;
      } else {
        this.activeCalls.set(call.callId, call);
        this.providerCallIdMap.set(event.providerCallId, call.callId);
      }
    } catch (error) {
      // No call was admitted: the caller's arrival is not charged, and the carrier's retry is decided afresh.
      reservation?.rollback();
      throw error;
    } finally {
      // The call is now in the manager's records (or was not admitted): it counts there, not as a reservation.
      reservation?.release();
    }
    if (!created) reservation?.rollback();
    // An admitted call's events count again, should an earlier delivery have been refused.
    this.refusedInbound.delete(JSON.stringify([provider.name, event.providerCallId]));
    if (this.disposed) throw new Error('call manager disposed before the admission');
    if (created) this.emit({ type: 'call:ringing', callId: record.callId, call: record });
    return { decision: await this.answerAdmitted(provider, record), created };
  }

  /** The admitted call the manager, or the store, holds for a carrier call id. */
  private async findInbound(providerName: VoiceProviderName, providerCallId: string, store?: ITelephonyCallStore): Promise<CallRecord | undefined> {
    if (!store) {
      const call = this.findCallByProviderCallId(providerCallId);
      return call && call.provider === providerName ? call : undefined;
    }
    return this.durable(async () => {
      const found = await store.withProvider(providerName, (tx) => tx.find(providerCallId));
      if (found) {
        this.refreshDurable(found, store, []);
        return this.activeCalls.get(found.callId) ?? found;
      }
      // A call this manager admitted in process and the store does not hold yet keeps its identity.
      const local = this.findCallByProviderCallId(providerCallId);
      return local && local.provider === providerName ? local : undefined;
    });
  }

  /**
   * The decision for an admitted call, with the carrier's answer: the stream document for an XML carrier and, while
   * the call still rings, the answer command for a carrier answered by command. A call the host admitted itself
   * ({@link handleInboundCall}) is the host's to answer.
   */
  private async answerAdmitted(provider: IVoiceCallProvider, call: CallRecord): Promise<InboundDecision> {
    const admission = call.admission;
    const decision: InboundDecision = { accept: true, reason: admission?.reason ?? 'admitted', callId: call.callId };
    if (admission?.pairing === 'required') decision.pairing = 'required';
    if (!admission || call.direction !== 'inbound' || !call.providerCallId) return decision;
    // An ended call gets no stream: a late redelivery of its inbound webhook is answered with nothing.
    if (TERMINAL_CALL_STATES.has(call.state)) return decision;
    const input: AnswerCallInput = { callId: call.callId, providerCallId: call.providerCallId, mediaStreamUrl: this.mediaStreamUrl(), mediaStreamToken: call.callId };
    const answerXml = provider.inboundAnswerXml?.(input);
    let current = call;
    if (answerXml !== undefined) {
      decision.answerXml = answerXml;
      // An XML carrier answers the call with this document, so the call counts as answered from here.
      if (call.state === 'ringing') await this.answerByDocument(call);
      current = this.activeCalls.get(call.callId) ?? call;
      // The committed call may have ended meanwhile (another manager's callback): an ended call gets no stream.
      if (TERMINAL_CALL_STATES.has(current.state)) delete decision.answerXml;
    }
    if (current.state === 'ringing' && provider.answerCall) await provider.answerCall(input);
    return decision;
  }

  /**
   * Moves a ringing inbound call to `answered` (and, in conversation mode, `listening`) when its answer document is
   * returned, committing the change for a stored call, and sets it up as answered (the duration limit included).
   */
  private async answerByDocument(call: CallRecord): Promise<void> {
    const answer = (record: CallRecord): CallManagerEvent[] => {
      if (record.state !== 'ringing') return [];
      const out: CallManagerEvent[] = [];
      // Read when the update runs, so time spent waiting behind earlier store work is not counted against the limit.
      record.answeredAt = Date.now();
      this.transitionState(record, 'answered');
      out.push({ type: 'call:answered', callId: record.callId, call: structuredClone(record) });
      if (record.mode === 'conversation') {
        this.transitionState(record, 'active');
        out.push({ type: 'call:active', callId: record.callId, call: structuredClone(record) });
        this.transitionState(record, 'listening');
        out.push({ type: 'call:listening', callId: record.callId, call: structuredClone(record) });
      }
      return out;
    };
    const store = this.durableStores.get(call.callId);
    const notifications = store ? await this.updateStoredCall(store, call.provider, call.callId, answer) : answer(call);
    for (const notification of notifications) this.emit(notification);
    if (notifications.length) this.setUpAnsweredCall(this.activeCalls.get(call.callId) ?? call);
  }

  /** The inbound policy as {@link evaluateInboundPolicy} reads it. */
  private inboundPolicyConfig(): InboundPolicyConfig {
    return {
      policy: this.config.inboundPolicy ?? 'disabled',
      ...(this.config.allowedNumbers ? { allowedNumbers: this.config.allowedNumbers } : {}),
      ...(this.pairingCodeDigest ? { pairingCode: 'configured' } : {}),
      ...(this.config.defaultCallingCode ? { defaultCallingCode: this.config.defaultCallingCode } : {}),
    };
  }

  /**
   * Checks an admissible caller against the manager's limits and reserves its place: `busy` at
   * `maxConcurrentInboundCalls` live or reserved inbound calls, `rate-limited` past `inboundRateLimit` calls from the
   * caller in its window. The reservation counts until the call is published or refused; `rollback` also removes the
   * caller's charge, for an admission that stored nothing.
   */
  private reserveInbound(caller: string): InboundDecisionReason | InboundReservation {
    const maxLive = this.config.maxConcurrentInboundCalls;
    if (maxLive !== undefined) {
      let live = this.reservedInbound;
      for (const call of this.activeCalls.values()) if (call.direction === 'inbound' && !TERMINAL_CALL_STATES.has(call.state)) live += 1;
      if (live >= maxLive) return 'busy';
    }
    const limit = this.config.inboundRateLimit;
    const now = Date.now();
    let charged = false;
    if (limit) {
      const windowMs = limit.windowSeconds * 1000;
      const recent = (this.inboundHistory.get(caller) ?? []).filter((at) => now - at < windowMs);
      if (recent.length >= limit.calls) {
        this.inboundHistory.set(caller, recent);
        return 'rate-limited';
      }
      recent.push(now);
      charged = true;
      this.inboundHistory.set(caller, recent);
      if (this.inboundHistory.size > INBOUND_HISTORY_BOUND) {
        for (const [key, times] of this.inboundHistory) if (!times.some((at) => now - at < windowMs)) this.inboundHistory.delete(key);
        // Still over the bound with every caller inside the window: the callers seen longest ago go first.
        for (const key of this.inboundHistory.keys()) {
          if (this.inboundHistory.size <= INBOUND_HISTORY_BOUND) break;
          if (key !== caller) this.inboundHistory.delete(key);
        }
      }
    }
    this.reservedInbound += 1;
    let held = true;
    return {
      release: () => {
        if (!held) return;
        held = false;
        this.reservedInbound -= 1;
      },
      rollback: () => {
        if (!charged) return;
        charged = false;
        // The caller's history may have been replaced by a later arrival: remove the charge from the one it holds now.
        const current = this.inboundHistory.get(caller);
        const at = current?.indexOf(now) ?? -1;
        if (current && at >= 0) current.splice(at, 1);
      },
    };
  }

  /** Remembers a refused carrier call, so its later events (its hangup after a reject) are acknowledged. */
  private rememberRefused(provider: VoiceProviderName, providerCallId: string): void {
    const key = JSON.stringify([provider, providerCallId]);
    this.refusedInbound.delete(key);
    this.refusedInbound.add(key);
    if (this.refusedInbound.size > INBOUND_HISTORY_BOUND) this.refusedInbound.delete(this.refusedInbound.values().next().value!);
  }

  /** Whether an event belongs to a carrier call this manager refused. */
  private isRefusedInbound(event: NormalizedCallEvent): boolean {
    return this.refusedInbound.size > 0 && this.refusedInbound.has(JSON.stringify([event.provider ?? this.configuredProvider(), event.providerCallId]));
  }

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
    if (prov.provider === 'mock' || prov.provider === 'custom') return '';
    return prov.config.fromNumber || '';
  }

  /** The name of the configured provider: a custom provider's `name`, or the carrier's. */
  private configuredProvider(): VoiceProviderName {
    const prov = this.config.provider;
    return prov.provider === 'custom' ? prov.name : prov.provider;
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
    this.refusedInbound.clear();
    this.inboundHistory.clear();
    for (const timer of this.durationTimers.values()) clearTimeout(timer);
    this.durationTimers.clear();
    for (const callId of [...this.callCapabilities.keys()]) this.releaseCallCapabilities(callId);
    this.callMedia.clear();
  }

  // ── Call capabilities ──

  /**
   * Registers a call capability a pack offers, under its name. Several packs can offer one name, each for its own
   * providers and media paths: a call gets the first registered that works with it. The same payload registered again
   * changes nothing.
   *
   * @param payload - The capability.
   */
  registerCapability(payload: CallCapabilityPayload): void {
    const packs = this.capabilityPacks.get(payload.capability) ?? [];
    if (!packs.includes(payload)) packs.push(payload);
    this.capabilityPacks.set(payload.capability, packs);
  }

  /**
   * Registers the voice call providers (kind `voice-provider`) and the call capabilities (kind `call-capability`) an
   * extension manager holds active. A capability's factory is not called: its pack's SDK loads on a call's first use.
   *
   * @param extensions - The extension manager.
   */
  hydrateFromExtensionManager(extensions: ExtensionManager): void {
    for (const descriptor of extensions.getRegistry<IVoiceCallProvider>(EXTENSION_KIND_VOICE_CALL_PROVIDER).listActive()) {
      this.registerProvider(descriptor.payload);
    }
    for (const descriptor of extensions.getRegistry<CallCapabilityPayload>(EXTENSION_KIND_CALL_CAPABILITY).listActive()) {
      this.registerCapability(descriptor.payload);
    }
  }

  /**
   * Attaches a call's media path (a LiveKit room, a carrier media stream) so its capabilities speak, play audio, take
   * keys and read audio through it. Without one a call's path is `webhook`.
   *
   * @param callId - The call.
   * @param media - The media path.
   * @returns Detaches it.
   */
  attachCallMedia(callId: CallId, media: CallMediaPath): () => void {
    const call = this.activeCalls.get(callId);
    // A path that arrives once the call has ended is not kept: nothing would let it go.
    if (!call || TERMINAL_CALL_STATES.has(call.state)) return () => undefined;
    this.callMedia.set(callId, media);
    return () => {
      if (this.callMedia.get(callId) === media) this.callMedia.delete(callId);
    };
  }

  /**
   * The call capability named `name` for a call, created with the call's context on its first use and kept for the call
   * until it ends.
   *
   * @param callId - The call.
   * @param name - The capability's name.
   * @returns The capability's API.
   * @throws {CallCapabilityUnavailableError} When no registered pack offers it (`not-installed`), or its pack does not
   *   work with the call's provider (`unsupported-provider`) or media path (`unsupported-transport`).
   * @throws {Error} When the call is not known or has ended.
   */
  async useCapability<K extends keyof CallCapabilityRegistry & string>(callId: CallId, name: K): Promise<CallCapabilityRegistry[K]>;
  async useCapability(callId: CallId, name: string): Promise<unknown>;
  async useCapability(callId: CallId, name: string): Promise<unknown> {
    const call = this.activeCalls.get(callId);
    if (!call || TERMINAL_CALL_STATES.has(call.state)) throw new Error('The call is not live');
    // The API created for this call is the call's until it ends, whatever media path is attached or detached since.
    const existing = this.callCapabilities.get(callId);
    const cached = existing?.created.get(name);
    if (cached) return this.whileLive(cached, existing!.ended.signal);
    const packs = this.capabilityPacks.get(name) ?? [];
    if (packs.length === 0) throw new CallCapabilityUnavailableError(name, 'not-installed');
    const kind = this.callMedia.get(callId)?.kind ?? 'webhook';
    const forProvider = packs.filter((candidate) => !candidate.providers || candidate.providers.includes(call.provider));
    if (forProvider.length === 0) throw new CallCapabilityUnavailableError(name, 'unsupported-provider', packs[0]!.package);
    const pack = forProvider.find((candidate) => !candidate.transports || candidate.transports.includes(kind));
    if (!pack) throw new CallCapabilityUnavailableError(name, 'unsupported-transport', forProvider[0]!.package);
    let entry = this.callCapabilities.get(callId);
    if (!entry) {
      entry = { created: new Map(), ended: new AbortController() };
      this.callCapabilities.set(callId, entry);
    }
    // The creation is the call's before the factory runs, so a use from inside it (an event handler the factory
    // triggers) shares it rather than creating a second.
    let settle!: (value: Promise<unknown>) => void;
    let fail!: (error: unknown) => void;
    const created = new Promise<unknown>((resolve, reject) => { settle = resolve; fail = reject; });
    entry.created.set(name, created);
    // Each creation has its own signal: the call's end aborts it, and so does the creation's failure, which stops what
    // the failed factory subscribed to (its key listeners) before the capability is created again.
    const attempt = new AbortController();
    const ended = entry.ended.signal;
    const stopAttempt = (): void => attempt.abort();
    ended.addEventListener('abort', stopAttempt, { once: true });
    // A capability that failed to start is created afresh on the next use.
    created.catch(() => {
      ended.removeEventListener('abort', stopAttempt);
      attempt.abort();
      if (this.callCapabilities.get(callId)?.created.get(name) === created) this.callCapabilities.get(callId)?.created.delete(name);
    });
    try {
      settle(pack.create(this.capabilityContext(call, attempt.signal)));
    } catch (error) {
      fail(error);
    }
    return this.whileLive(created, entry.ended.signal);
  }

  /**
   * A capability's API, refused when the call ends while it is created, at the end itself: the call's end stopped the
   * capability (its signal aborted), so its API is handed to no one, as a later `useCapability` refuses it.
   */
  private whileLive(created: Promise<unknown>, ended: AbortSignal): Promise<unknown> {
    // The call's end refuses the use at once, whether or not the factory ever settles; while the call is live, the
    // factory's own error is the use's.
    return new Promise<unknown>((resolve, reject) => {
      const refuse = (): void => reject(new Error('The call is not live'));
      if (ended.aborted) {
        refuse();
        return;
      }
      ended.addEventListener('abort', refuse, { once: true });
      created.then(
        (api) => {
          ended.removeEventListener('abort', refuse);
          if (ended.aborted) refuse();
          else resolve(api);
        },
        (error: unknown) => {
          ended.removeEventListener('abort', refuse);
          if (ended.aborted) refuse();
          else reject(error);
        },
      );
    });
  }

  /**
   * What a capability is given about a call: its provider's call control, its media path, and how to speak, play audio,
   * take keys, record a step and hang up.
   */
  private capabilityContext(call: CallRecord, signal: AbortSignal): CallCapabilityContext {
    const callId = call.callId;
    const carrierCallId = (): string | undefined => this.activeCalls.get(callId)?.providerCallId;
    const provider = this.getProvider(call.provider);
    const control: ICallControl = isCallControl(provider) ? provider : { capabilities: new Set() };
    // The media path is read as each step runs, so one attached or detached after the capability was created counts.
    const media = (): CallMediaPath | undefined => this.callMedia.get(callId);
    const live = (): CallRecord => {
      const current = this.activeCalls.get(callId);
      if (signal.aborted || !current || TERMINAL_CALL_STATES.has(current.state)) throw new Error('The call is not live');
      return current;
    };
    const tap = <L>(name: 'onInboundAudio' | 'onOutboundAudio') => (listener: L): (() => void) => {
      live();
      const path = media();
      const subscribe = path?.[name] as ((listener: L) => () => void) | undefined;
      if (!subscribe) throw new CallCapabilityUnavailableError(name === 'onInboundAudio' ? 'inbound-audio' : 'outbound-audio', 'unsupported-transport');
      const remove = subscribe.call(path, listener);
      // As a key listener does, a tap stops at the call's end, whether or not the capability removes it. The path's own
      // unsubscribe runs inside the call's end: a throw of it costs the end, and the other taps, nothing.
      let removed = false;
      const stop = (): void => {
        if (removed) return;
        removed = true;
        signal.removeEventListener('abort', stop);
        try {
          remove();
        } catch {
          // The path's failure to unsubscribe is its own.
        }
      };
      signal.addEventListener('abort', stop, { once: true });
      if (signal.aborted) stop();
      return stop;
    };
    return {
      callId,
      get providerCallId() {
        return carrierCallId();
      },
      provider: call.provider,
      get transport() {
        const path = media();
        return { kind: path?.kind ?? 'webhook', handle: path?.handle, ...(path?.participantIdentity ? { participantIdentity: path.participantIdentity } : {}) };
      },
      control,
      onInboundAudio: tap('onInboundAudio'),
      onOutboundAudio: tap('onOutboundAudio'),
      say: async (text) => {
        const current = live();
        const path = media();
        if (path?.say) await path.say(text);
        else {
          // A media path that cannot speak is refused: the provider's speech would go around it (on Twilio, replacing
          // the call's running TwiML, its stream included). A call with no path speaks through the provider.
          if (path || !provider?.playTts || !current.providerCallId) throw new CallCapabilityUnavailableError('say', 'unsupported-transport');
          await provider.playTts({ providerCallId: current.providerCallId, text });
        }
        // The line joins the call's transcript as its speech, whichever path played it, on a call that ended while it
        // played too.
        this.recordPlayedSpeech(callId, text);
      },
      playAudio: async (source, options) => {
        live();
        const path = media();
        if (!path?.playAudio) throw new CallCapabilityUnavailableError('play-audio', 'unsupported-transport');
        await path.playAudio(source, options);
      },
      onDtmf: (listener) => {
        // A listener added after the call ended hears nothing; one added before stops at the call's end, whether or not
        // the capability removes it.
        if (signal.aborted) return () => undefined;
        const path = media();
        let removed = false;
        const remove = path?.onDtmf ? path.onDtmf(listener) : this.on((event) => {
          // A listener stopped while this event is delivered hears no more of it.
          if (removed || event.callId !== callId || event.type !== 'call:dtmf') return;
          const data = event.data as { digit?: unknown; durationMs?: unknown } | undefined;
          const digit = data?.digit;
          if (typeof digit !== 'string') return;
          const durationMs = data?.durationMs;
          listener({ digit, source: 'webhook', ...(typeof durationMs === 'number' ? { durationMs } : {}) } satisfies TransportDtmfEvent);
        });
        const stop = (): void => {
          if (removed) return;
          removed = true;
          signal.removeEventListener('abort', stop);
          remove();
        };
        signal.addEventListener('abort', stop, { once: true });
        // A key the path delivered as the listener subscribed can end the call before the subscription returns.
        if (signal.aborted) stop();
        return stop;
      },
      record: (entry) => {
        const current = this.activeCalls.get(callId);
        if (!current) return;
        this.emit({ type: 'call:capability', callId, call: current, data: { kind: entry.kind, at: entry.at ?? Date.now(), ...(entry.data ? { data: { ...entry.data } } : {}) } });
      },
      hangup: async () => {
        await this.hangupCall(callId);
      },
      signal,
    };
  }

  /**
   * Records a line a capability played as the call's speech: on a live call as {@link speakText} does; on a call that
   * ended while it played, the entry joins the transcript and its store as speech on a call another manager ended does,
   * and the call keeps its outcome, with no `speaking` state and no `call:speaking`. A call whose record the manager no
   * longer holds (`finalizeCall` drops an ended call's record 30 seconds after its end) gets nothing: recording would
   * bring the record back, through a store refresh, for a call the manager has finalized.
   */
  private recordPlayedSpeech(callId: CallId, text: string): void {
    const call = this.activeCalls.get(callId);
    if (!call) return;
    if (!TERMINAL_CALL_STATES.has(call.state)) {
      this.speakText(callId, text);
      return;
    }
    const entry = this.addTranscriptEntry(call, 'bot', text);
    const store = this.durableStores.get(callId);
    if (store) {
      this.unsavedSpeech.set(callId, [...(this.unsavedSpeech.get(callId) ?? []), entry]);
      void this.saveSpeech(call.provider, callId, store);
    }
  }

  /** Stops a call's capabilities (their signal aborts) and lets go of its media path. */
  private releaseCallCapabilities(callId: CallId): void {
    const entry = this.callCapabilities.get(callId);
    this.callCapabilities.delete(callId);
    this.callMedia.delete(callId);
    entry?.ended.abort();
  }

  /**
   * Arms the call's `maxDurationSeconds` limit, counted from its answer, once: a live call still up when it passes is
   * ended in the `timeout` state and its carrier is asked to hang up.
   */
  private armDurationGuard(call: CallRecord): void {
    const limit = this.config.maxDurationSeconds;
    if (limit === undefined || this.disposed || this.durationTimers.has(call.callId) || TERMINAL_CALL_STATES.has(call.state)) return;
    const answeredAt = call.answeredAt ?? Date.now();
    const left = Math.max(0, answeredAt + limit * 1000 - Date.now());
    // A timer holds at most about 24.8 days; a longer wait is taken in steps, checking the limit again after each.
    this.durationTimers.set(call.callId, setTimeout(() => {
      this.durationTimers.delete(call.callId);
      if (left > MAX_TIMER_MS) this.armDurationGuard(this.activeCalls.get(call.callId) ?? call);
      else this.endAtMaxDuration(call.callId);
    }, Math.min(left, MAX_TIMER_MS)));
  }

  private clearDurationGuard(callId: CallId): void {
    const timer = this.durationTimers.get(callId);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.durationTimers.delete(callId);
  }

  /** Ends a call that reached `maxDurationSeconds`: state `timeout`, then the carrier's hangup. */
  private endAtMaxDuration(callId: CallId): void {
    this.durationTimers.delete(callId);
    const call = this.activeCalls.get(callId);
    if (!call || TERMINAL_CALL_STATES.has(call.state)) return;
    logCallDiagnostic('warn', 'Call reached its maximum duration');
    // A failed carrier hangup is logged by the hangup and stays pending for a retry.
    void this.beginHangup(callId, 'timeout').catch(() => undefined);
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
