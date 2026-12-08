/**
 * @fileoverview Core types for the AgentOS Voice Call System.
 *
 * Voice calls enable agents to make and receive phone calls via telephony
 * providers (Twilio, Telnyx, Plivo). This module defines the call lifecycle
 * state machine, event types, and configuration.
 *
 * ## Call lifecycle state machine
 *
 * ```
 *                   ┌──────────────────────────────────────────────┐
 *                   │             Terminal states                   │
 *                   │  completed | hangup-user | hangup-bot        │
 *                   │  timeout | error | failed | no-answer        │
 *                   │  busy | voicemail                            │
 *                   └───────────────────────────────────────▲──────┘
 *                                                           │ (from any non-terminal)
 *  initiated ──► ringing ──► answered ──► active ──► speaking ◄──► listening
 *       (monotonic forward-only)                    (can cycle)
 * ```
 *
 * Modeled after OpenClaw's voice-call extension architecture with adaptations
 * for the AgentOS extension pack pattern.
 *
 * @module @framers/agentos/voice/types
 */

// ============================================================================
// Provider Identification
// ============================================================================

/**
 * Supported telephony providers.
 *
 * The explicit literals enable autocomplete and exhaustiveness checking while
 * the `(string & {})` arm keeps the type open for future providers without
 * requiring a code change.
 */
export type VoiceProviderName =
  | 'twilio'
  | 'telnyx'
  | 'plivo'
  | 'mock'
  | (string & {});

// ============================================================================
// Call State Machine
// ============================================================================

/**
 * States a voice call can be in.
 *
 * Transitions follow a monotonic order
 * (`initiated` -> `ringing` -> `answered` -> `active` -> `speaking`/`listening`),
 * except `speaking` <-> `listening` which can cycle during conversation turns.
 * Terminal states can be reached from **any** non-terminal state.
 *
 * ## Non-terminal states (forward-only progression)
 * - `initiated` -- Call record created, provider request sent.
 * - `ringing`   -- Provider confirmed the destination phone is ringing.
 * - `answered`  -- Callee picked up; media channel not yet established.
 * - `active`    -- Bidirectional media stream is established.
 *
 * ## Conversation cycling states (can alternate freely)
 * - `speaking`  -- Agent TTS is playing audio to the caller.
 * - `listening` -- Agent STT is listening for caller speech.
 *
 * ## Terminal states (once reached, no further transitions)
 * - `completed`   -- Normal call completion (both parties done).
 * - `hangup-user` -- The remote caller hung up.
 * - `hangup-bot`  -- The agent initiated the hangup.
 * - `timeout`     -- Call exceeded `maxDurationSeconds`.
 * - `error`       -- Unrecoverable error during the call.
 * - `failed`      -- Provider could not place the call at all.
 * - `no-answer`   -- Callee did not pick up within the ring timeout.
 * - `busy`        -- Callee line is busy.
 * - `voicemail`   -- Answering machine / voicemail detected.
 */
export type CallState =
  // Non-terminal (forward-only progression)
  | 'initiated'
  | 'ringing'
  | 'answered'
  | 'active'
  // Conversation cycling (can alternate)
  | 'speaking'
  | 'listening'
  // Terminal states
  | 'completed'
  | 'hangup-user'
  | 'hangup-bot'
  | 'timeout'
  | 'error'
  | 'failed'
  | 'no-answer'
  | 'busy'
  | 'voicemail';

/**
 * Set of terminal call states -- once reached, no further transitions are
 * allowed by the {@link CallManager} state machine.
 *
 * Used for guard checks: `if (TERMINAL_CALL_STATES.has(call.state)) return;`
 */
export const TERMINAL_CALL_STATES = new Set<CallState>([
  'completed',
  'hangup-user',
  'hangup-bot',
  'timeout',
  'error',
  'failed',
  'no-answer',
  'busy',
  'voicemail',
]);

/**
 * States that can cycle during multi-turn conversations.
 *
 * The state machine allows free transitions between these two states so that
 * the agent can alternate between speaking and listening without violating
 * monotonic ordering.
 */
export const CONVERSATION_STATES = new Set<CallState>(['speaking', 'listening']);

/**
 * Non-terminal state order for monotonic transition enforcement.
 *
 * The {@link CallManager} only allows a forward transition when
 * `STATE_ORDER.indexOf(newState) > STATE_ORDER.indexOf(currentState)`.
 * This prevents impossible regressions like `answered` -> `ringing`.
 */
export const STATE_ORDER: readonly CallState[] = [
  'initiated',
  'ringing',
  'answered',
  'active',
  'speaking',
  'listening',
];

// ============================================================================
// Call Modes
// ============================================================================

/**
 * How the agent interacts during a call:
 * - `notify`: Speak a message and hang up (one-way TTS).
 * - `conversation`: Full duplex conversation with STT + LLM + TTS loop.
 */
export type CallMode = 'notify' | 'conversation';

/**
 * Call direction.
 */
export type CallDirection = 'outbound' | 'inbound';

/**
 * Inbound call policy -- how the agent handles incoming calls.
 * - `disabled`: Reject all inbound calls.
 * - `allowlist`: Only accept from allowed numbers.
 * - `pairing`: Accept and pair with agent owner.
 * - `open`: Accept all inbound calls.
 */
export type InboundPolicy = 'disabled' | 'allowlist' | 'pairing' | 'open';

/**
 * Why an inbound caller was admitted or refused, as one word:
 * - `disabled`: the policy refuses every call.
 * - `not-allowed`: the caller's number is not on the allowlist, not paired, or not a phone number.
 * - `allowed`: the caller's number is on the allowlist.
 * - `paired`: the caller's number is in the pairing store.
 * - `pairing-required`: an unpaired caller is admitted only to enter the pairing code.
 * - `open`: the policy admits every caller.
 * - `rate-limited`: the caller has called more often than `inboundRateLimit` allows.
 * - `busy`: the manager already holds `maxConcurrentInboundCalls` live inbound calls.
 * - `admitted`: the host admitted the call before the webhook, with {@link CallManager.handleInboundCall}.
 */
export type InboundDecisionReason =
  | 'disabled'
  | 'not-allowed'
  | 'allowed'
  | 'paired'
  | 'pairing-required'
  | 'open'
  | 'rate-limited'
  | 'busy'
  | 'admitted';

/** The parts of the inbound policy that decide one caller, as {@link evaluateInboundPolicy} reads them. */
export interface InboundPolicyConfig {
  /** The policy; `disabled` when omitted. */
  policy?: InboundPolicy;
  /** Numbers the `allowlist` policy admits. Each is compared after {@link normalizePhoneNumber}. */
  allowedNumbers?: readonly string[];
  /** Set when unpaired callers may pair by entering a code; only its presence is read here. */
  pairingCode?: string;
  /** Country calling code (`1`, `44`) for numbers written without one, such as `(555) 000-0001`. */
  defaultCallingCode?: string;
}

/** How the manager admitted an inbound call, kept on its {@link CallRecord}. */
export interface InboundAdmission {
  /** Why the call was admitted. */
  reason: InboundDecisionReason;
  /** `required` until the caller enters the pairing code, then `completed`. */
  pairing?: 'required' | 'completed';
  /** Wrong pairing codes entered on the call, kept with the call so every manager reading it counts them. */
  pairingAttempts?: number;
}

/**
 * The manager's answer to an inbound call announced by a webhook. Admitted or refused, the host route
 * returns `answerXml` to the carrier when it is set; otherwise it answers with an empty success response.
 */
export interface InboundDecision {
  /** Whether the call was admitted. */
  accept: boolean;
  /** Why, as one word. */
  reason: InboundDecisionReason;
  /** The admitted call's id. */
  callId?: CallId;
  /**
   * What the host route returns to an XML carrier (Twilio, Plivo): the document that starts the media stream for an
   * admitted call (when `streaming.enabled` is set), or the one that rejects a refused call.
   */
  answerXml?: string;
  /** Set when the caller is admitted only to pair: the host's flow gathers the code and calls `completePairing`. */
  pairing?: 'required';
}

/**
 * Where paired numbers are kept. Numbers are E.164 (`+15550000001`); they are caller data and are never logged.
 * `InMemoryPairingStore` and `SqlPairingStore` implement it.
 */
export interface IPairingStore {
  /** Whether the number is paired. */
  has(number: string): Promise<boolean>;
  /** Pairs the number; adding a paired number again changes nothing. */
  add(number: string): Promise<void>;
  /** Unpairs the number. */
  remove(number: string): Promise<void>;
}

// ============================================================================
// Transcript
// ============================================================================

/** A single entry in a call transcript. */
export interface TranscriptEntry {
  /** Unix timestamp (ms) when this was recorded. */
  timestamp: number;
  /** Who spoke. */
  speaker: 'bot' | 'user';
  /** The spoken text. */
  text: string;
  /** Whether this is a finalized transcript (vs. partial/streaming). */
  isFinal: boolean;
}

// ============================================================================
// Call Record
// ============================================================================

/** Opaque call identifier. */
export type CallId = string;

/**
 * Full record of a voice call -- used for tracking, persistence, and status queries.
 */
export interface CallRecord {
  /** Unique call identifier (UUID). */
  callId: CallId;
  /** Provider-assigned call ID (e.g., Twilio CallSid). */
  providerCallId?: string;
  /** Creation request identity when distinct from the actual call leg. */
  providerRequestId?: string;
  /** Which provider is handling this call. */
  provider: VoiceProviderName;
  /** Current state in the call lifecycle. */
  state: CallState;
  /** Call direction. */
  direction: CallDirection;
  /** Call interaction mode. */
  mode: CallMode;
  /**
   * The message a notify call speaks, as passed to `CallManager.initiateCall`. It is kept on the
   * record, and in a store the record is persisted to, so the provider can speak it when the call
   * is answered.
   */
  message?: string;
  /** E.164 phone number of the caller. */
  fromNumber: string;
  /** E.164 phone number being called. */
  toNumber: string;
  /** Agent seed ID (if bound to a specific agent). */
  seedId?: string;
  /** Conversation transcript. */
  transcript: TranscriptEntry[];
  /** Number of gathers that collected input. An absent count is zero. */
  inputs?: number;
  /** IDs of webhook events already processed (idempotency). */
  processedEventIds: string[];
  /** Stream SID for media streams (Twilio-specific). */
  streamSid?: string;
  /** Unix timestamp (ms) when the call was created. */
  createdAt: number;
  /** Unix timestamp (ms) when the call was answered; `maxDurationSeconds` counts from it. */
  answeredAt?: number;
  /** Unix timestamp (ms) when the call reached a terminal state. */
  endedAt?: number;
  /** The manager ended the call and still needs the carrier to accept its hangup command. */
  pendingCarrierHangup?: true;
  /** Error message if state is 'error' or 'failed'. */
  errorMessage?: string;
  /** How an inbound call the manager admitted from a webhook was admitted. */
  admission?: InboundAdmission;
  /** Provider-specific metadata. */
  metadata?: Record<string, unknown>;
}

// ============================================================================
// Normalized Events (from providers)
// ============================================================================

/**
 * Normalized webhook event from any telephony provider.
 *
 * Uses a discriminated union on the `kind` field so consumers can narrow
 * with a `switch (event.kind)` and get full type safety for each variant's
 * payload.
 *
 * Provider-specific webhook formats (Twilio form-encoded, Telnyx JSON,
 * Plivo URL-encoded/JSON) are all mapped into these canonical shapes by
 * each provider's {@link IVoiceCallProvider.parseWebhookEvent} implementation.
 */
export type NormalizedCallEvent =
  | NormalizedCallRinging
  | NormalizedCallAnswered
  | NormalizedCallCompleted
  | NormalizedCallFailed
  | NormalizedCallBusy
  | NormalizedCallNoAnswer
  | NormalizedCallVoicemail
  | NormalizedCallHangupUser
  | NormalizedCallError
  | NormalizedTranscript
  | NormalizedSpeechStart
  | NormalizedMediaStreamConnected
  | NormalizedDtmfReceived
  | NormalizedCallGatherResult
  | NormalizedNotifyMessageSpoken
  | NormalizedCallIncoming
  | NormalizedCallRecording;

/**
 * Common fields shared by every normalized event variant.
 *
 * These fields enable idempotent processing ({@link eventId}), call record
 * lookup ({@link providerCallId}), and chronological ordering ({@link timestamp}).
 */
interface NormalizedEventBase {
  /** Provider-assigned event ID for idempotency. */
  eventId: string;
  /** Provider-assigned call ID. */
  providerCallId: string;
  /** Unix timestamp (ms). */
  timestamp: number;
  /** Provider namespace attached by stable carrier parsing. */
  provider?: VoiceProviderName;
  /** Creation request identity when distinct from the actual call leg. */
  providerRequestId?: string;
}

/** The destination phone is ringing. */
export interface NormalizedCallRinging extends NormalizedEventBase {
  kind: 'call-ringing';
}

/** The callee answered the call. */
export interface NormalizedCallAnswered extends NormalizedEventBase {
  kind: 'call-answered';
}

/** The call completed normally. */
export interface NormalizedCallCompleted extends NormalizedEventBase {
  kind: 'call-completed';
  /** Call duration in seconds, if reported by the provider. */
  duration?: number;
}

/** The provider could not place or maintain the call. */
export interface NormalizedCallFailed extends NormalizedEventBase {
  kind: 'call-failed';
  /** Human-readable failure reason from the provider. */
  reason?: string;
}

/** The callee's line is busy. */
export interface NormalizedCallBusy extends NormalizedEventBase {
  kind: 'call-busy';
}

/** The callee did not answer within the ring timeout. */
export interface NormalizedCallNoAnswer extends NormalizedEventBase {
  kind: 'call-no-answer';
}

/** Voicemail / answering machine detected (via AMD or similar). */
export interface NormalizedCallVoicemail extends NormalizedEventBase {
  kind: 'call-voicemail';
}

/** The remote caller (user) hung up the call. */
export interface NormalizedCallHangupUser extends NormalizedEventBase {
  kind: 'call-hangup-user';
}

/** An unrecoverable error occurred during the call. */
export interface NormalizedCallError extends NormalizedEventBase {
  kind: 'call-error';
  /** Error description. */
  error: string;
}

/** A speech-to-text transcript segment (partial or final). */
export interface NormalizedTranscript extends NormalizedEventBase {
  kind: 'transcript';
  /** The transcribed text. */
  text: string;
  /** Whether this is a finalized transcript (vs. in-progress partial). */
  isFinal: boolean;
}

/** The caller started speaking (voice activity detection trigger). */
export interface NormalizedSpeechStart extends NormalizedEventBase {
  kind: 'speech-start';
}

/** A bidirectional media stream WebSocket has connected successfully. */
export interface NormalizedMediaStreamConnected extends NormalizedEventBase {
  kind: 'media-stream-connected';
  /** Provider-assigned stream identifier for routing audio frames. */
  streamSid: string;
}

/**
 * DTMF (Dual-Tone Multi-Frequency) digit received during a call.
 *
 * DTMF events do NOT trigger a call state transition -- the call remains in
 * its current state (typically `listening` or `active`). They are relayed as
 * informational events so higher-level logic (e.g., IVR menus, PIN entry)
 * can react to caller key-presses.
 *
 * ## Delivery paths
 * All three carriers have webhook and media-stream DTMF paths. A webhook
 * occurrence identity and a media-stream sequence belong to their own
 * delivery channels; hosts choose one input path for an IVR action.
 */
export interface NormalizedDtmfReceived extends NormalizedEventBase {
  kind: 'call-dtmf';
  /**
   * The digit pressed by the caller.
   *
   * Standard DTMF digits: `'0'`-`'9'`, `'*'`, `'#'`.
   * Extended DTMF (rarely supported): `'A'`-`'D'`.
   */
  digit: string;
  /**
   * How long the key was pressed in milliseconds, when the message carries it.
   *
   * Most messages omit it: Twilio's documented media-stream `dtmf` message
   * carries only the track and the digit, and Telnyx and Plivo webhook
   * payloads typically omit it.
   */
  durationMs?: number;
}

/** The payload of a `call:gather` notification. Treat keys and speech as caller content. */
export interface CallGatherResult {
  /** The input the gather collected, or `none` for an empty gather. */
  input: 'dtmf' | 'speech' | 'none';
  /** The sequence of keys reported by the carrier. */
  digits?: string;
  /** The carrier's recognized speech. */
  speech?: string;
  /** Speech recognition confidence between zero and one, when supplied. */
  confidence?: number;
  /** Carrier-specific gather outcome, when supplied. */
  status?: string;
}

/** A verified call webhook can report a completed gather independently of individual keys. */
export interface NormalizedCallGatherResult extends NormalizedEventBase, CallGatherResult {
  kind: 'call-gather-result';
}

/**
 * The carrier has spoken a notify call's message to the end. A
 * carrier-profile Telnyx provider reports it from the `call.speak.ended`
 * webhook of the `speak` command that carried the message, when its status
 * is `completed`; `CallManager` then hangs the notify call up.
 */
export interface NormalizedNotifyMessageSpoken extends NormalizedEventBase {
  kind: 'notify-message-spoken';
}

/**
 * A call recording the carrier started, saved or could not save. It names the recording by the id the provider gave
 * its `CallRecordingHandle`, when the recording is one the provider started; its file reaches that handle alone, since
 * a recording and its URL are content.
 */
export interface NormalizedCallRecording extends NormalizedEventBase {
  kind: 'call-recording-started' | 'call-recording-saved' | 'call-recording-failed';
  /** The recording's id, as its handle names it. */
  recordingId?: string;
  /** How long the saved recording is, in seconds. */
  durationSeconds?: number;
}

/**
 * A call coming in to one of the host's numbers, before anything has answered it: Twilio's voice request with
 * `Direction=inbound` and `CallStatus=ringing`, Telnyx's `call.initiated` with `direction: incoming`, and Plivo's
 * answer request with `Direction=inbound`. `CallManager` decides it under the inbound policy.
 */
export interface NormalizedCallIncoming extends NormalizedEventBase {
  kind: 'call-incoming';
  /**
   * The caller as the carrier reports it: E.164 for a phone number (`+15550000001`), otherwise the carrier's own
   * text (`anonymous`, `client:name`). Caller data: never logged.
   */
  from: string;
  /** The number called, as the carrier reports it (E.164 for a phone number). */
  to: string;
  /** Always `inbound`. */
  direction: 'inbound';
}

// ============================================================================
// Webhook Verification
// ============================================================================

/**
 * Raw webhook context passed to provider verification.
 *
 * Encapsulates everything a provider needs to verify a webhook's authenticity
 * and parse its payload, without coupling to any specific HTTP framework
 * (Express, Fastify, Koa, etc.).
 */
export interface WebhookContext {
  /** HTTP method (usually POST). */
  method: string;
  /** Full request URL (used for signature verification). */
  url: string;
  /** HTTP headers. */
  headers: Record<string, string | string[] | undefined>;
  /** Raw request body (string or Buffer). */
  body: string | Buffer;
  /** Parsed body (for providers that need form-encoded data). */
  parsedBody?: Record<string, string>;
}

/** Result of webhook signature verification. */
export interface WebhookVerificationResult {
  /** Whether the webhook signature is valid. */
  valid: boolean;
  /** Error message if verification failed. */
  error?: string;
}

/** Result of parsing a provider webhook into normalized events. */
export interface WebhookParseResult {
  /** Normalized events extracted from the webhook. */
  events: NormalizedCallEvent[];
  /** Provider-specific raw data for debugging. */
  rawData?: unknown;
}

// ============================================================================
// TTS Configuration (for telephony audio)
// ============================================================================

/** TTS provider for phone audio. */
export type TelephonyTtsProvider = 'openai' | 'elevenlabs' | (string & {});

/** TTS configuration overrides for voice calls. */
export interface VoiceCallTtsConfig {
  /** TTS provider to use. */
  provider?: TelephonyTtsProvider;
  /** Voice ID / name. */
  voice?: string;
  /** Speed multiplier. */
  speed?: number;
  /** Provider-specific options. */
  options?: Record<string, unknown>;
}

/** STT configuration for voice calls. */
export interface VoiceCallSttConfig {
  /** STT provider (currently only 'openai-realtime' supported). */
  provider?: 'openai-realtime' | 'whisper' | (string & {});
  /** Language hint for STT. */
  language?: string;
  /** Provider-specific options. */
  options?: Record<string, unknown>;
}

// ============================================================================
// Voice Call Configuration
// ============================================================================

/** Provider-specific configuration. */
export interface TwilioProviderConfig {
  accountSid: string;
  authToken: string;
  fromNumber: string;
}

export interface TelnyxProviderConfig {
  apiKey: string;
  connectionId: string;
  publicKey?: string;
  fromNumber: string;
}

export interface PlivoProviderConfig {
  authId: string;
  authToken: string;
  fromNumber: string;
}

/** Union of all provider configs. */
export type ProviderConfig =
  | { provider: 'twilio'; config: TwilioProviderConfig }
  | { provider: 'telnyx'; config: TelnyxProviderConfig }
  | { provider: 'plivo'; config: PlivoProviderConfig }
  | { provider: 'mock'; config?: Record<string, unknown> }
  /**
   * A provider registered under a name of its own, as a telephony pack's (`voice-livekit-sip`): the manager uses the
   * provider registered under `name`. `config` is the pack's own.
   */
  | { provider: 'custom'; name: string; config?: unknown };

/** Full voice call system configuration. */
export interface VoiceCallConfig {
  /** Active telephony provider. */
  provider: ProviderConfig;
  /** TTS settings for phone audio. */
  tts?: VoiceCallTtsConfig;
  /** STT settings for phone audio. */
  stt?: VoiceCallSttConfig;
  /** Inbound call policy (default `disabled`). */
  inboundPolicy?: InboundPolicy;
  /** Allowlist of E.164 numbers (for 'allowlist' policy). */
  allowedNumbers?: string[];
  /**
   * The code an unpaired caller enters to pair under the `pairing` policy. Without it, the `pairing` policy refuses
   * unpaired callers. The manager keeps only its SHA-256 digest and compares entered codes in constant time.
   */
  pairingCode?: string;
  /** Where paired numbers are kept (an `InMemoryPairingStore` when omitted). */
  pairingStore?: IPairingStore;
  /** Wrong codes a caller may enter on one call before `completePairing` refuses every further code (default 3). */
  maxPairingAttempts?: number;
  /** Country calling code for numbers written without one, in `allowedNumbers` or from a carrier (`1`, `44`). */
  defaultCallingCode?: string;
  /** Admitted calls one caller may place within a window; later calls are refused as `rate-limited`. Per manager. */
  inboundRateLimit?: { calls: number; windowSeconds: number };
  /** Live inbound calls this manager holds before it refuses new ones as `busy`. */
  maxConcurrentInboundCalls?: number;
  /** Default call mode for outbound calls. */
  defaultMode?: CallMode;
  /**
   * Maximum call duration in seconds, counted from the answer. A call still up at the limit is ended in the `timeout`
   * state and its carrier is asked to hang up. Unset, calls have no limit.
   */
  maxDurationSeconds?: number;
  /** Webhook base URL for receiving provider callbacks. */
  webhookBaseUrl?: string;
  /** Media stream configuration. */
  streaming?: {
    /** Whether to use bidirectional media streams. */
    enabled: boolean;
    /** WebSocket path for media streams (default: /voice/media-stream). */
    wsPath?: string;
  };
  /** Opt-in in-process transition repair; durable callbacks use the repaired reducer regardless. */
  eventHandling?: 'legacy' | 'carrier';
}

/** One provider/account partition's locked call state and alias index. */
export interface TelephonyCallTransaction {
  /** Reads a detached record by its internal id. */
  get(callId: string): Promise<CallRecord | undefined>;
  /** Finds by call id or the namespaced request alias. */
  find(providerIdentity: string): Promise<CallRecord | undefined>;
  /** Atomically stores state, processed ids and unique request/call aliases. */
  put(call: CallRecord): Promise<void>;
}
/**
 * Rolls back all writes on rejection and serializes the provider partition across instances.
 * A store instance belongs to one configured carrier account namespace. Retain terminal state
 * and processed ids through the host's callback retention window; this API never evicts them.
 */
export interface ITelephonyCallStore {
  /** Holds the transaction until work returns; work performs no network I/O or event delivery. */
  withProvider<T>(provider: VoiceProviderName, work: (tx: TelephonyCallTransaction) => Promise<T>): Promise<T>;
}
