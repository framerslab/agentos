/**
 * @fileoverview Telnyx telephony provider for AgentOS voice calls.
 *
 * Implements {@link IVoiceCallProvider} using the Telnyx Call Control v2 API.
 *
 * ## REST API contract
 *
 * | Operation      | Method | Endpoint                                 | Body format |
 * |----------------|--------|------------------------------------------|-------------|
 * | Initiate call  | POST   | `/v2/calls`                              | JSON        |
 * | Hangup call    | POST   | `/v2/calls/{id}/actions/hangup`          | JSON        |
 * | Answer call    | POST   | `/v2/calls/{id}/actions/answer`          | JSON        |
 * | Reject call    | POST   | `/v2/calls/{id}/actions/reject`          | JSON        |
 * | Play TTS       | POST   | `/v2/calls/{id}/actions/speak`           | JSON        |
 * | Transfer call  | POST   | `/v2/calls/{id}/actions/transfer`        | JSON        |
 * | Send keys      | POST   | `/v2/calls/{id}/actions/send_dtmf`       | JSON        |
 * | Start recording| POST   | `/v2/calls/{id}/actions/record_start`    | JSON        |
 * | Stop recording | POST   | `/v2/calls/{id}/actions/record_stop`     | JSON        |
 *
 * All requests use Bearer token authentication: `Authorization: Bearer {apiKey}`.
 * Request bodies are JSON (unlike Twilio's form-encoded convention).
 *
 * ## Media streaming
 *
 * Carrier mode includes the configured media stream URL, a PCMU stream and
 * bidirectional PCMU RTP settings when dialing, and when answering an inbound call
 * ({@link TelnyxVoiceProvider.answerCall}), so the stream starts with the
 * call and no `streaming_start` command is sent. Legacy mode leaves stream
 * startup, and answering, to the host.
 *
 * ## Answered calls
 *
 * In carrier mode, when `CallManager` reports a notify call answered
 * ({@link TelnyxVoiceProvider.onCallAnswered}), the provider speaks the call's
 * message with the `speak` command, tagged with a `client_state`. The
 * `call.speak.ended` webhook Telnyx sends with that tag and status
 * `completed` becomes a `notify-message-spoken` event, on which `CallManager`
 * hangs the call up. Legacy mode leaves both to the host.
 *
 * ## Webhook verification: Ed25519
 *
 * Telnyx signs webhooks using Ed25519 public key cryptography:
 *
 * 1. Telnyx generates a signed payload: `{timestamp}|{rawBody}`.
 * 2. The signature is computed with the account's Ed25519 private key.
 * 3. The Telnyx portal shows the public key as base64 of its 32 raw bytes,
 *    the form telnyx-node passes to tweetnacl. A base64 DER SPKI blob is
 *    accepted too.
 * 4. Headers: `Telnyx-Timestamp` (the timestamp) and
 *    `Telnyx-Signature-Ed25519` (base64-encoded Ed25519 signature), as
 *    telnyx-node and telnyx-python read them. The `X-` prefixed names are
 *    read as well.
 * 5. Verification: decode the signature from base64, construct the payload
 *    string `{timestamp}|{body}`, and verify using `crypto.verify()` with
 *    the key as DER SPKI. As in telnyx-node, a timestamp more than 300
 *    seconds old is rejected.
 *
 * When no public key is configured, every webhook is refused in either
 * profile, unless the provider is constructed with
 * `allowUnverifiedWebhooks: true` for local development. The option logs a
 * warning and permits unverified events outside the gather completion path.
 *
 * ## Event mapping table (hangup_cause)
 *
 * | Telnyx `event_type`              | `hangup_cause`            | Normalised `kind`    |
 * |----------------------------------|---------------------------|----------------------|
 * | `call.initiated`                 | --                        | `call-ringing`; `call-incoming` with `direction: incoming` |
 * | `call.answered`                  | --                        | `call-answered`      |
 * | `call.hangup`                    | `normal_clearing`         | `call-hangup-user`   |
 * | `call.hangup`                    | `user_busy`               | `call-hangup-user`   |
 * | `call.hangup`                    | `originator_cancel`       | `call-hangup-user`   |
 * | `call.hangup`                    | (anything else)           | `call-completed`     |
 * | `call.dtmf.received`             | --                        | `call-dtmf`          |
 * | `call.gather.ended`              | --                        | `call-gather-result` |
 * | `call.machine.detection.ended`   | result=`machine`          | `call-voicemail`     |
 * | `call.machine.detection.ended`   | result=`human`            | (no event)           |
 *
 * In carrier mode, a `call.speak.ended` whose `client_state` is the tag the
 * provider puts on a notify call's `speak` and whose `status` is `completed`
 * becomes `notify-message-spoken`. Any other `call.speak.ended`, and every
 * one in legacy mode, yields no event.
 *
 * @module @framers/agentos/voice/providers/telnyx
 */

import { verify } from 'node:crypto';
import { randomUUID } from 'node:crypto';

import type {
  IVoiceCallProvider,
  InitiateCallInput,
  InitiateCallResult,
  HangupCallInput,
  CallAnsweredInput,
  AnswerCallInput,
  RejectCallInput,
  PlayTtsInput,
} from '../IVoiceCallProvider.js';

import type {
  WebhookContext,
  WebhookVerificationResult,
  WebhookParseResult,
  NormalizedCallEvent,
} from '../types.js';

import { stableCarrierEvents, callbackOccurrence } from '../CarrierEventIdentity.js';
import { normalizeGatherInput } from '../gatherResult.js';
import { isDtmfDigit } from '../../../voice-pipeline/dtmf.js';
import type { ILogger } from '../../../../core/logging/ILogger.js';
import type { CallControlCapability, CallRecordingArtifact, CallRecordingHandle, ICallControl } from '../ICallControl.js';
import { callDestination, callerIdNumber, callKeys, ringingSeconds } from '../callControlInput.js';
import { createContentSafeConsole } from '../../../../core/logging/contentSafeConsole.js';

/** This module's fixed diagnostic origin; no runtime name enters telemetry. */
const console = createContentSafeConsole('channels');

// ============================================================================
// Config
// ============================================================================

/**
 * Configuration for {@link TelnyxVoiceProvider}.
 */
export interface TelnyxVoiceProviderConfig {
  /** Telnyx API key (starts with "KEY"). */
  apiKey: string;
  /** Telnyx connection/application ID for call routing. */
  connectionId: string;
  /**
   * Ed25519 public key for webhook verification, base64-encoded: the 32-byte
   * key as the Telnyx portal shows it, or a DER SPKI blob.
   *
   * Without it, {@link TelnyxVoiceProvider.verifyWebhook} refuses every
   * webhook in either profile, unless the provider was constructed with
   * {@link TelnyxVoiceProviderConfig.allowUnverifiedWebhooks} set and no key.
   * Gather completion always requires verification.
   */
  publicKey?: string;
  /**
   * Permits unverified webhooks outside the gather completion path when no
   * `publicKey` is set. Use this option only for local development. The
   * provider logs one warning at construction when the option is enabled.
   * A configured `publicKey` is checked in either profile.
   *
   * It is read once, when the provider is constructed: setting it, or
   * removing `publicKey`, on this object afterwards does not open the
   * webhook.
   */
  allowUnverifiedWebhooks?: boolean;
  /**
   * Receives the warning that
   * {@link TelnyxVoiceProviderConfig.allowUnverifiedWebhooks} logs. When
   * omitted, the warning goes to `createLogger('TelnyxVoiceProvider')` from
   * `@framers/agentos/logging`, which is loaded only to write it. When its
   * `warn` throws, the warning goes to `console.warn` instead and the
   * provider is still constructed.
   */
  logger?: ILogger;
  /**
   * How old a webhook's `Telnyx-Timestamp` may be, in seconds, before it is
   * rejected as a replay. Defaults to 300, telnyx-node's default; 0 turns
   * the check off.
   */
  webhookToleranceSec?: number;
  /**
   * Optional fetch implementation override -- inject a mock in tests.
   * Defaults to the global `fetch`.
   */
  fetchImpl?: typeof fetch;
  /** Explicitly enables stable identities and documented carrier behavior; omitted keeps legacy parsing. */
  protocol?: 'legacy' | 'carrier';
}

// ============================================================================
// Internal types
// ============================================================================

/**
 * Shape of Telnyx webhook payload.
 *
 * Telnyx wraps all webhook data in a `data` envelope containing the
 * `event_type` discriminant and a `payload` object with call-specific fields.
 */
interface TelnyxWebhookPayload {
  data: {
    event_type: string;
    id?: string;
    occurred_at?: string;
    payload: {
      call_control_id?: string;
      call_session_id?: string;
      /** Reason the call was terminated (e.g., `normal_clearing`, `user_busy`). */
      hangup_cause?: string;
      /** DTMF digit pressed by the caller. */
      digit?: string;
      /** AMD result: `'machine'` or `'human'`. */
      result?: string;
      /** `incoming` for a call to the host's number, `outgoing` for a call it placed (`call.initiated`). */
      direction?: string;
      /** The caller (`call.initiated`). */
      from?: string;
      /** The number called (`call.initiated`). */
      to?: string;
      /** The base64 state a command on the call set (`client_state`). */
      client_state?: string;
      /** How a `speak` ended: `completed`, `call_hangup` or `cancelled_amd`. */
      status?: string;
      [key: string]: unknown;
    };
  };
}

function readTelnyxWebhook(body: WebhookContext['body']): TelnyxWebhookPayload | undefined {
  try {
    const parsed = JSON.parse(body.toString()) as TelnyxWebhookPayload;
    const payload = parsed?.data?.payload;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

// ============================================================================
// TelnyxVoiceProvider
// ============================================================================

/** DER header of an Ed25519 SubjectPublicKeyInfo; the 32 raw key bytes follow it. */
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/** Default webhook replay window in seconds, telnyx-node's `DEFAULT_TOLERANCE`. */
const DEFAULT_WEBHOOK_TOLERANCE_SEC = 300;

/** The refusal of a webhook when no public key is configured and unverified webhooks are not allowed. */
const NO_PUBLIC_KEY_ERROR = 'No publicKey configured to verify Telnyx webhooks';

/**
 * The `client_state` on a notify call's `speak`, base64 as Telnyx requires it.
 * Telnyx sends it back on the call's later webhooks, so the `call.speak.ended`
 * of that command can be told from the end of a `speak` the host sent before.
 * A `call.speak.ended` carries no `command_id`, and `client_state` belongs to
 * the call rather than the command: a `speak` the host sends, or a
 * `client_state` it sets, while the message plays can end the call early or
 * keep it from hanging up.
 */
const NOTIFY_SPEAK_CLIENT_STATE = Buffer.from('agentos:notify').toString('base64');

/**
 * The `target_leg_client_state` a transfer sets on the leg it dials. Telnyx sends it on every webhook of that leg, so the
 * provider knows the leg is the transfer's destination, not a call the manager holds, and reports nothing of it: a
 * durable manager would otherwise refuse each of the leg's webhooks as an unknown call, and Telnyx would retry them.
 */
const TRANSFER_LEG_CLIENT_STATE = Buffer.from('agentos:transfer-leg').toString('base64');

/** The warning a provider logs once when it is constructed to accept webhooks unverified. */
const UNVERIFIED_WEBHOOKS_WARNING =
  'Telnyx webhooks are accepted without verification: allowUnverifiedWebhooks is set and no publicKey is configured. Use it in local development only.';

/**
 * Writes {@link UNVERIFIED_WEBHOOKS_WARNING} to the host's logger or, without
 * one, to the library's `createLogger`. The logging module is imported when
 * a diagnostic is written to keep the telephony entry lean. If the host's logger
 * throws, or that import or the write fails, the warning goes to the console
 * instead of being lost, and the provider is still constructed.
 *
 * @param logger - The logger from the provider's config, if any.
 */
function warnUnverifiedWebhooks(logger: ILogger | undefined): void {
  const warnOnConsole = (): void => console.warn(`[TelnyxVoiceProvider] ${UNVERIFIED_WEBHOOKS_WARNING}`);
  if (logger) {
    // A host logger that throws must not stop the provider from being built.
    try {
      logger.warn(UNVERIFIED_WEBHOOKS_WARNING);
    } catch {
      warnOnConsole();
    }
    return;
  }
  void import('../../../../core/logging/loggerFactory.js')
    .then(({ createLogger }) => createLogger('TelnyxVoiceProvider').warn(UNVERIFIED_WEBHOOKS_WARNING))
    .catch(warnOnConsole);
}

/**
 * The configured public key as DER SPKI. A 32-byte key (the portal's form)
 * gets the Ed25519 SPKI header; anything else is taken as DER SPKI already.
 *
 * @param publicKey - The base64 public key from the config.
 * @returns The key bytes for `crypto.verify()` with `format: 'der'`.
 */
function telnyxPublicKeyDer(publicKey: string): Buffer {
  const bytes = Buffer.from(publicKey, 'base64');
  return bytes.length === 32 ? Buffer.concat([ED25519_SPKI_PREFIX, bytes]) : bytes;
}

/**
 * The stream settings a carrier-profile dial or answer carries for a media
 * stream URL: the URL, the inbound track streamed as PCMU (`stream_codec`;
 * Telnyx otherwise streams the call's own codec, which the carrier media
 * parser refuses), and bidirectional RTP with PCMU. None without a URL.
 *
 * @param mediaStreamUrl - The media stream WebSocket URL, if any.
 * @returns The fields to add to the command's JSON body.
 */
function telnyxStreamSettings(mediaStreamUrl: string | undefined): Record<string, string> {
  return mediaStreamUrl
    ? { stream_url: mediaStreamUrl, stream_track: 'inbound_track', stream_codec: 'PCMU', stream_bidirectional_mode: 'rtp', stream_bidirectional_codec: 'PCMU' }
    : {};
}

/**
 * A call control id as a URL path segment. Characters a path segment may hold
 * as they are (`:` among them, as in Telnyx's `v3:` ids) stay; the rest are
 * percent-encoded, as telnyx-node's `encodeURIPath` does.
 *
 * @param id - The call control id.
 * @returns The id, safe to put between two `/` in a command URL.
 */
function telnyxPathSegment(id: string): string {
  return id.replace(/[^A-Za-z0-9._~!$&'()*+,;=:@-]+/g, encodeURIComponent);
}

/** How long a recording waits for Telnyx's `call.recording.saved` once it was stopped or its call hung up. */
const RECORDING_SAVE_TIMEOUT_MS = 300_000;

/** How many finished recordings {@link TelnyxVoiceProvider.stopRecording} still finds by id. */
const FINISHED_RECORDINGS_KEPT = 256;

/** How many recording webhooks the provider remembers by their signed occurrence, so a redelivery settles nothing. */
const RECORDING_OUTCOMES_KEPT = 512;

/**
 * How far a save's signed `recording_started_at` may fall before the time the recording was asked for, as the clocks of
 * Telnyx and the host differ: a save of a recording that began earlier is an earlier recording's.
 */
const RECORDING_CLOCK_SKEW_MS = 60_000;

/** What a recording webhook reports, as its normalized event carries it. */
interface TelnyxRecordingOutcome {
  kind: 'call-recording-saved' | 'call-recording-failed';
  recordingId?: string;
  durationSeconds?: number;
}

/** A recording {@link TelnyxVoiceProvider.startRecording} started, until Telnyx saves it or it fails. */
interface TelnyxRecording {
  /** The call's `call_control_id`. */
  readonly callControlId: string;
  /** When `record_start` was sent (`Date.now()`). */
  readonly requestedAt: number;
  /** What the caller holds. */
  readonly handle: CallRecordingHandle;
  /** The `record_stop` request under way, once one was sent. */
  stopping?: Promise<void>;
  /** Whether the call hung up: Telnyx stopped the recording, and a stop sends nothing. */
  readonly hungUp: boolean;
  /** Settles the handle, once; `kept: false` for a recording whose start failed, which no stop finds afterwards. */
  settle(outcome: { artifact: CallRecordingArtifact } | { error: Error }, kept?: boolean): void;
  /** Starts the wait for the save, once: as a stop request is sent, or as the call hangs up. */
  awaitSave(cause: 'stop' | 'hangup'): void;
  /** Drops the wait a stop request started, when that request failed and the call has not hung up. */
  cancelStopWait(): void;
}

/** The WAV file of a saved recording, as `call.recording.saved` gives it: an http(s) URL, or none. */
function savedRecordingUri(payload: Record<string, unknown>): string | undefined {
  for (const field of ['recording_urls', 'public_recording_urls']) {
    const urls = payload[field];
    const wav = urls && typeof urls === 'object' ? (urls as { wav?: unknown }).wav : undefined;
    if (typeof wav === 'string' && /^https?:\/\//i.test(wav)) return wav;
  }
  return undefined;
}

/** A saved recording's length from its signed start and end times, when both are dates in order. */
function savedRecordingDurationMs(payload: Record<string, unknown>): number | undefined {
  const started = typeof payload.recording_started_at === 'string' ? Date.parse(payload.recording_started_at) : NaN;
  const ended = typeof payload.recording_ended_at === 'string' ? Date.parse(payload.recording_ended_at) : NaN;
  return Number.isFinite(started) && Number.isFinite(ended) && ended >= started ? ended - started : undefined;
}

/**
 * Telnyx voice call provider.
 *
 * Uses the Telnyx Call Control v2 API for outbound call initiation and
 * in-call actions (hangup, speak). Webhook verification uses Ed25519 public
 * key signing; without a public key every webhook is refused, unless the
 * provider is constructed with `allowUnverifiedWebhooks` for local
 * development.
 *
 * @example
 * ```typescript
 * const provider = new TelnyxVoiceProvider({
 *   apiKey:       process.env.TELNYX_API_KEY!,
 *   connectionId: process.env.TELNYX_CONNECTION_ID!,
 *   publicKey:    process.env.TELNYX_PUBLIC_KEY!,  // verifies webhooks
 * });
 * ```
 */
export class TelnyxVoiceProvider implements IVoiceCallProvider, ICallControl {
  /** Provider identifier, always `'telnyx'`. */
  readonly name = 'telnyx' as const;

  /**
   * The call control this provider sends to Telnyx: `transfer`, `dtmf` and `record` in either profile, and `answer`
   * and `reject` in the carrier profile, where {@link answerCall} and {@link rejectCall} send their commands.
   */
  get capabilities(): ReadonlySet<CallControlCapability> {
    return new Set<CallControlCapability>(this.config.protocol === 'carrier' ? ['answer', 'reject', 'transfer', 'dtmf', 'record'] : ['transfer', 'dtmf', 'record']);
  }

  /** The recording running on each call, by its `call_control_id`: a call records once at a time through this provider. */
  private readonly recordings = new Map<string, TelnyxRecording>();

  /** Finished recordings by id, the most recent {@link FINISHED_RECORDINGS_KEPT}, so a late stop gives their outcome. */
  private readonly finishedRecordings = new Map<string, { callControlId: string; handle: CallRecordingHandle }>();

  /** The outcome each verified recording webhook gave, by its signed occurrence, the latest {@link RECORDING_OUTCOMES_KEPT}. */
  private readonly recordingOutcomes = new Map<string, TelnyxRecordingOutcome>();

  /** Declares whether callback ids satisfy the durable manager contract. */
  get webhookIdentity(): 'legacy' | 'stable-v1' { return this.config.protocol === 'carrier' ? 'stable-v1' : 'legacy'; }

  /** The caller's config object. It is not copied: the methods read its current values. */
  private readonly config: TelnyxVoiceProviderConfig;

  /**
   * Whether webhooks are accepted without verification: `allowUnverifiedWebhooks`
   * was `true` and no `publicKey` was set when the provider was constructed.
   * It is decided once, by the check that logs the warning, so a later change
   * to the config object cannot open the webhook without that warning.
   */
  private readonly acceptsUnverifiedWebhooks: boolean;

  /** Base URL for the Telnyx v2 API. */
  private readonly baseUrl: string;

  /** Pre-computed `Authorization: Bearer ...` header value. */
  private readonly authHeader: string;

  /** HTTP fetch implementation (injectable for testing). */
  private readonly fetch: typeof fetch;

  /**
   * @param config - Telnyx credentials and optional overrides. With
   *   `allowUnverifiedWebhooks: true` and no `publicKey`, the provider logs
   *   one warning and permits unverified events outside gather completion. That is decided here,
   *   once: a later change to `config` does not open the webhook.
   */
  constructor(config: TelnyxVoiceProviderConfig) {
    this.config = config;
    this.baseUrl = 'https://api.telnyx.com/v2';
    this.authHeader = `Bearer ${config.apiKey}`;
    this.fetch = config.fetchImpl ?? globalThis.fetch;
    this.acceptsUnverifiedWebhooks = config.allowUnverifiedWebhooks === true && !config.publicKey;
    if (this.acceptsUnverifiedWebhooks) warnUnverifiedWebhooks(config.logger);
  }

  // ── Webhook ───────────────────────────────────────────────────────────────

  /**
   * Verify an incoming Telnyx webhook using Ed25519 signature verification.
   *
   * ## Algorithm (step by step)
   *
   * 1. If no public key is configured, refuse the webhook in either profile,
   *    unless the provider was constructed with `allowUnverifiedWebhooks`
   *    and no key, for local development. Gather completion always requires a key.
   * 2. Extract the `Telnyx-Timestamp` and `Telnyx-Signature-Ed25519` headers
   *    (or their `X-` prefixed forms).
   * 3. Decode the signature from base64 into a raw byte Buffer.
   * 4. Construct the signed payload: `"{timestamp}|{rawBody}"`.
   * 5. Decode the public key from base64 into DER SPKI ({@link telnyxPublicKeyDer}).
   * 6. Call `crypto.verify(null, payload, { key, format: 'der', type: 'spki' }, signature)`.
   * 7. Reject a timestamp older than `webhookToleranceSec` (default 300).
   * 8. Return the verification result.
   *
   * @param ctx - Raw webhook request context.
   * @returns Verification result. Without a public key it is `{ valid: false }`
   *   in either profile, or `{ valid: true }` when the provider was
   *   constructed with `allowUnverifiedWebhooks` and no key and the event is
   *   outside the gather completion path.
   */
  verifyWebhook(ctx: WebhookContext): WebhookVerificationResult {
    // Nothing can be verified without a public key: refuse the webhook in
    // either profile, unless the host opted in for local development when it
    // constructed the provider.
    if (!this.config.publicKey) {
      if (this.acceptsUnverifiedWebhooks && readTelnyxWebhook(ctx.body)?.data.event_type !== 'call.gather.ended') {
        return { valid: true };
      }
      return { valid: false, error: NO_PUBLIC_KEY_ERROR };
    }

    const timestamp = ctx.headers['telnyx-timestamp'] ?? ctx.headers['x-telnyx-timestamp'];
    const sigHeader = ctx.headers['telnyx-signature-ed25519'] ?? ctx.headers['x-telnyx-signature-ed25519'];

    if (!timestamp || Array.isArray(timestamp) || !sigHeader || Array.isArray(sigHeader)) {
      return { valid: false, error: 'Missing Telnyx signature headers' };
    }

    const signature = Buffer.from(sigHeader, 'base64');
    // Telnyx signs the concatenation of timestamp, pipe separator, and raw body.
    const payload = Buffer.from(`${timestamp}|${ctx.body.toString()}`);

    let valid: boolean;
    try {
      valid = verify(
        null, // Ed25519 does not use a separate hash algorithm parameter.
        payload,
        {
          key: telnyxPublicKeyDer(this.config.publicKey),
          format: 'der',
          type: 'spki',
        },
        signature,
      );
    } catch {
      // crypto.verify throws on malformed keys or invalid DER encoding.
      return { valid: false, error: 'Verification failed' };
    }
    if (!valid) {
      return { valid: false, error: 'Signature mismatch' };
    }

    // A signed timestamp older than the window is a replay. A non-numeric
    // timestamp fails the comparison and is rejected too.
    const toleranceSec = this.config.webhookToleranceSec ?? DEFAULT_WEBHOOK_TOLERANCE_SEC;
    const ageSec = Math.floor(Date.now() / 1000) - Number(timestamp);
    if (toleranceSec > 0 && !(ageSec <= toleranceSec)) {
      return { valid: false, error: 'Timestamp outside the tolerance window' };
    }
    return { valid: true };
  }

  /**
   * Parse a Telnyx webhook JSON body into normalized {@link NormalizedCallEvent}s.
   *
   * Telnyx sends all webhook payloads as JSON with a `data.event_type`
   * discriminant field. The `data.payload` object contains call-specific
   * fields like `call_control_id`, `hangup_cause`, `digit`, and `result`.
   *
   * ## Hangup cause mapping
   *
   * Telnyx's `call.hangup` event includes a `hangup_cause` field that must
   * be inspected to determine whether the user or the system terminated
   * the call:
   * - `normal_clearing` / `user_busy` / `originator_cancel` -> `call-hangup-user`
   * - All other causes (e.g., `call_rejected`, `unallocated_number`) -> `call-completed`
   *
   * A body without a `data` object holding a `payload` object yields no
   * events. In carrier mode each event carries a stable id from
   * {@link stableCarrierEvents}; a DTMF event's occurrence is the webhook's
   * `data.id`, else its `data.occurred_at`, else the callback URL's `event_key`.
   * Gather completion uses an occurrence in the signed body.
   *
   * @param ctx - Raw webhook request context.
   * @returns Parsed result containing zero or more normalized events.
   */
  parseWebhookEvent(ctx: WebhookContext): WebhookParseResult {
    const parsed = readTelnyxWebhook(ctx.body);
    if (!parsed) return { events: [] };

    const { event_type, payload } = parsed.data;
    // A transfer's destination leg ({@link transferCall} tags it) is no call the manager holds: its webhooks report nothing.
    if (payload.client_state === TRANSFER_LEG_CLIENT_STATE) return { events: [] };
    const providerCallId = payload.call_control_id ?? '';
    const timestamp = Date.now();
    const events: NormalizedCallEvent[] = [];

    /** Helper: shared base fields with a unique event ID for idempotency. */
    const base = () => ({ eventId: randomUUID(), providerCallId, timestamp });

    switch (event_type) {
      case 'call.initiated':
        // A call to the host's number is parked until the host answers or rejects it.
        if (payload.direction === 'incoming') {
          events.push({ ...base(), kind: 'call-incoming', direction: 'inbound', from: typeof payload.from === 'string' ? payload.from : '', to: typeof payload.to === 'string' ? payload.to : '' });
        } else {
          events.push({ ...base(), kind: 'call-ringing' });
        }
        break;

      case 'call.answered':
        events.push({ ...base(), kind: 'call-answered' });
        break;

      case 'call.hangup': {
        // Telnyx stops a call's recording when the call ends; its save follows.
        const recording = this.recordings.get(providerCallId);
        if (recording && this.verifyWebhook(ctx).valid) recording.awaitSave('hangup');
        // Distinguish user-initiated hangup from normal call completion
        // by inspecting the hangup_cause field.
        const cause = (payload.hangup_cause as string | undefined) ?? '';
        const kind =
          cause === 'user_busy' || cause === 'normal_clearing' || cause === 'originator_cancel'
            ? 'call-hangup-user'
            : 'call-completed';
        events.push({ ...base(), kind });
        break;
      }

      case 'call.dtmf.received': {
        // Webhook DTMF is handled here; media-stream DTMF is handled by the corresponding carrier parser.
        if (typeof payload.digit === 'string' && isDtmfDigit(payload.digit)) {
          events.push({ ...base(), kind: 'call-dtmf', digit: payload.digit });
        }
        break;
      }

      case 'call.gather.ended': {
        if (typeof providerCallId !== 'string' || !providerCallId) break;
        const result = normalizeGatherInput(payload.digits);
        const status = typeof payload.status === 'string' && payload.status ? { status: payload.status } : {};
        events.push({ ...base(), kind: 'call-gather-result', ...result, ...status });
        break;
      }

      case 'call.machine.detection.ended':
        // Only emit voicemail for machine detection; human detection is a no-op.
        if (payload.result === 'machine') {
          events.push({ ...base(), kind: 'call-voicemail' });
        }
        break;

      case 'call.speak.ended':
        // Only the end of the speak that carried a notify call's message, spoken to the end.
        if (this.config.protocol === 'carrier' && payload.client_state === NOTIFY_SPEAK_CLIENT_STATE && payload.status === 'completed') {
          events.push({ ...base(), kind: 'notify-message-spoken' });
        }
        break;

      case 'call.recording.saved':
      case 'call.recording.error':
        if (providerCallId) {
          const signedId = typeof parsed.data.id === 'string' && parsed.data.id ? parsed.data.id : undefined;
          events.push({ ...base(), ...this.recordingOutcome(ctx, providerCallId, event_type, payload, signedId) });
        }
        break;

      default:
        // Unrecognized event type -- silently ignore for forward-compatibility.
        break;
    }

    if (this.config.protocol !== 'carrier') return { events };
    if (typeof providerCallId !== 'string' || !providerCallId) return { events: [] };
    const { id, occurred_at: occurredAt } = parsed.data;
    const signedOccurrence = typeof id === 'string' && id ? id : typeof occurredAt === 'string' && occurredAt ? occurredAt : undefined;
    const occurrence = signedOccurrence ?? (event_type === 'call.gather.ended' ? undefined : callbackOccurrence(ctx.url));
    return { events: stableCarrierEvents(events, { provider: this.name, account: this.config.connectionId, occurrence }) };
  }

  // ── Call Control ──────────────────────────────────────────────────────────

  /**
   * Initiate an outbound call via the Telnyx Call Control v2 API.
   *
   * POSTs to `/v2/calls` with a JSON body containing the `connection_id`,
   * phone numbers, and webhook URL. In carrier mode a `mediaStreamUrl` is
   * sent as `stream_url` with the inbound track streamed as PCMU and
   * bidirectional PCMU RTP.
   * Legacy mode neither sends nor keeps it: the host starts a stream with
   * the `streaming_start` action after `call.answered`.
   *
   * @param input - Call initiation parameters (from/to numbers, webhook URL).
   * @returns Result containing the Telnyx `call_control_id` on success.
   * @throws Never throws; returns `{ success: false, error: '...' }` on failure.
   */
  async initiateCall(input: InitiateCallInput): Promise<InitiateCallResult> {
    const url = `${this.baseUrl}/calls`;

    const response = await this.fetch(url, {
      method: 'POST',
      headers: {
        Authorization: this.authHeader,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ connection_id: this.config.connectionId, to: input.toNumber, from: input.fromNumber, webhook_url: input.webhookUrl,
        ...(this.config.protocol === 'carrier' ? telnyxStreamSettings(input.mediaStreamUrl) : {}) }),
    });

    if (!response.ok) {
      const text = await response.text().catch(() => String(response.status));
      return { providerCallId: '', success: false, error: `Telnyx error ${response.status}: ${text}` };
    }

    const data = (await response.json()) as { data: { call_control_id: string; call_session_id: string } };
    return { providerCallId: data.data.call_control_id, success: true };
  }

  /**
   * Answer an inbound call. `CallManager.answerInboundCall` calls it once the
   * host has admitted the call.
   *
   * In the carrier profile it POSTs to `/v2/calls/{id}/actions/answer` with a
   * `command_id` named after the call, so Telnyx ignores the command if it is
   * sent again for that call, and, given a media stream URL, the stream
   * settings the dial request carries (`stream_url`, the inbound track
   * streamed as PCMU, bidirectional RTP with PCMU), so the stream starts with
   * the answer.
   *
   * The legacy profile sends nothing: its host answers the call.
   *
   * @param input - The inbound call and its media stream URL.
   * @throws When Telnyx answers the command with a status outside 2xx.
   */
  async answerCall(input: AnswerCallInput): Promise<void> {
    if (this.config.protocol !== 'carrier') return;
    const response = await this.fetch(`${this.baseUrl}/calls/${telnyxPathSegment(input.providerCallId)}/actions/answer`, {
      method: 'POST',
      headers: {
        Authorization: this.authHeader,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ command_id: `${input.callId}:answer`, ...telnyxStreamSettings(input.mediaStreamUrl) }),
    });
    if (!response.ok) throw new Error(`Telnyx answer failed: ${response.status}`);
  }

  /**
   * Refuse an inbound call. `CallManager` calls it for a caller the inbound
   * policy refuses.
   *
   * In the carrier profile it POSTs to `/v2/calls/{id}/actions/reject` with
   * `cause: CALL_REJECTED` (the caller receives SIP 603 Decline), or
   * `USER_BUSY` (486 Busy Here) for `reason: 'busy'`, and a `command_id`, so
   * Telnyx ignores the command if it is sent again for that call. The legacy
   * profile sends nothing: its host refuses the call.
   *
   * @param input - The inbound call, and why it is refused.
   * @throws When Telnyx answers the command with a status outside 2xx.
   */
  async rejectCall(input: RejectCallInput & { reason?: 'busy' | 'rejected' }): Promise<void> {
    if (this.config.protocol !== 'carrier') return;
    const response = await this.fetch(`${this.baseUrl}/calls/${telnyxPathSegment(input.providerCallId)}/actions/reject`, {
      method: 'POST',
      headers: {
        Authorization: this.authHeader,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ cause: input.reason === 'busy' ? 'USER_BUSY' : 'CALL_REJECTED', command_id: 'agentos:reject' }),
    });
    if (!response.ok) throw new Error(`Telnyx reject failed: ${response.status}`);
  }

  /**
   * Hands a live call to another number or SIP address with Telnyx's
   * [`transfer`](https://developers.telnyx.com/api-reference/call-commands/transfer-call)
   * command (a cold transfer), in either profile: `to`, `from` set to
   * `callerId` when given (Telnyx shows the call's own number otherwise), and
   * `timeout_secs` from `ringingTimeoutMs` (rounded up to whole seconds, 5 to
   * 600; Telnyx waits 30 when unset). Telnyx has no dial-tone option: the
   * caller hears the destination's early media, so `playDialtone` sends
   * nothing.
   *
   * The command's acceptance is not the transfer's success: when the
   * destination does not answer, Telnyx reports the other leg's
   * `call.hangup` and the call stays up with the agent. The new leg is
   * tagged with a `target_leg_client_state`, which Telnyx sends on each of
   * its webhooks, and the provider reports nothing of that leg, so a durable
   * manager acknowledges its webhooks instead of refusing them as an unknown
   * call.
   *
   * @param input - The call, the destination (an E.164 number or a `sip:` URI) and the ringing options.
   * @throws {TypeError} Before any request, for a mode other than `'cold'`, a destination or caller id that is not
   *   usable; the message never holds the number.
   * @throws {RangeError} Before any request, when `ringingTimeoutMs` gives fewer than 5 or more than 600 seconds.
   * @throws When Telnyx answers the command with a status outside 2xx.
   */
  async transferCall(input: { providerCallId: string; to: string; mode: 'cold'; ringingTimeoutMs?: number; playDialtone?: boolean; callerId?: string }): Promise<void> {
    if (input.mode !== 'cold') throw new TypeError('only a cold transfer is supported');
    const to = callDestination(input.to).value;
    const from = input.callerId === undefined ? undefined : callerIdNumber(input.callerId);
    const timeoutSecs = ringingSeconds(input.ringingTimeoutMs, 5, 600);
    const response = await this.fetch(`${this.baseUrl}/calls/${telnyxPathSegment(input.providerCallId)}/actions/transfer`, {
      method: 'POST',
      headers: {
        Authorization: this.authHeader,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        to,
        ...(from ? { from } : {}),
        ...(timeoutSecs === undefined ? {} : { timeout_secs: timeoutSecs }),
        target_leg_client_state: TRANSFER_LEG_CLIENT_STATE,
      }),
    });
    if (!response.ok) throw new Error(`Telnyx transfer failed: ${response.status}`);
  }

  /**
   * Sends keys to the far end of a live call with Telnyx's
   * [`send_dtmf`](https://developers.telnyx.com/api-reference/call-commands/send-dtmf)
   * command, in either profile: `0`-`9`, `*`, `#`, `A`-`D`, and the pauses `w`
   * (half a second) and `W` (a second).
   *
   * @param input - The call and the keys. Keys can be a PIN: nothing logs them.
   * @throws {TypeError} Before any request, for an empty entry, more than 64 characters or another character; the
   *   message never holds the keys.
   * @throws When Telnyx answers the command with a status outside 2xx.
   */
  async sendDtmf(input: { providerCallId: string; digits: string }): Promise<void> {
    const digits = callKeys(input.digits, /[A-DwW]/);
    const response = await this.fetch(`${this.baseUrl}/calls/${telnyxPathSegment(input.providerCallId)}/actions/send_dtmf`, {
      method: 'POST',
      headers: {
        Authorization: this.authHeader,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ digits }),
    });
    if (!response.ok) throw new Error(`Telnyx send_dtmf failed: ${response.status}`);
  }

  /**
   * Records a live call with Telnyx's
   * [`record_start`](https://developers.telnyx.com/api-reference/call-commands/recording-start) command, in either
   * profile: a WAV file, `channels: 'single'`, or `'dual'` (the caller on one channel, the other legs on the second)
   * for `channels: 'dual'`. A call records once at a time through this provider.
   *
   * The handle settles from Telnyx's
   * [`call.recording.saved`](https://developers.telnyx.com/api-reference/callbacks/call-recording-saved) webhook for
   * the call, with the WAV's URL (Telnyx keeps a `recording_urls` link valid for 10 minutes) and the length between its
   * signed start and end times; `call.recording.error`, or a save with no WAV URL, rejects it. Only a webhook whose
   * signature verifies settles it, whoever parses it. Telnyx stops the recording when the call ends; once the
   * recording is stopped or the call has hung up, a recording not saved within five minutes rejects. Telnyx's
   * transcription of a recording is left off: a transcript is content.
   *
   * @param input - The call, and `'mono'` (the default) or `'dual'`.
   * @returns The recording's handle: `stop()` sends `record_stop` once and settles with `completed`.
   * @throws {TypeError} Before any request, for another `channels` value or an empty call id.
   * @throws When a recording is already running on the call, or Telnyx answers the command with a status outside 2xx.
   */
  async startRecording(input: { providerCallId: string; channels?: 'mono' | 'dual' }): Promise<CallRecordingHandle> {
    if (input.channels !== undefined && input.channels !== 'mono' && input.channels !== 'dual') throw new TypeError('channels must be mono or dual');
    if (typeof input.providerCallId !== 'string' || !input.providerCallId) throw new TypeError('a call id is required');
    if (this.recordings.has(input.providerCallId)) throw new Error('A recording is already running on this call');
    // The recording holds the call's place before the request, so a second start while the first is sent is refused.
    const recording = this.newRecording(input.providerCallId);
    this.recordings.set(input.providerCallId, recording);
    let response: Response;
    try {
      response = await this.fetch(`${this.baseUrl}/calls/${telnyxPathSegment(input.providerCallId)}/actions/record_start`, {
        method: 'POST',
        headers: {
          Authorization: this.authHeader,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ format: 'wav', channels: input.channels === 'dual' ? 'dual' : 'single', command_id: randomUUID() }),
      });
    } catch (error) {
      recording.settle({ error: new Error('Telnyx record_start failed') }, false);
      throw error;
    }
    if (!response.ok) {
      recording.settle({ error: new Error(`Telnyx record_start failed: ${response.status}`) }, false);
      throw new Error(`Telnyx record_start failed: ${response.status}`);
    }
    return recording.handle;
  }

  /**
   * Stops a recording {@link startRecording} started on the call, as its handle's `stop()` does, and gives its file
   * once Telnyx has saved it. A recording that has finished gives its outcome again.
   *
   * @param input - The call and the recording's id.
   * @returns The saved recording.
   * @throws When the call has no recording with that id, or as the handle's `stop()` does.
   */
  async stopRecording(input: { providerCallId: string; recordingId: string }): Promise<CallRecordingArtifact> {
    const running = this.recordings.get(input.providerCallId);
    if (running && running.handle.recordingId === input.recordingId) return running.handle.stop();
    const finished = this.finishedRecordings.get(input.recordingId);
    if (finished && finished.callControlId === input.providerCallId) return finished.handle.completed;
    throw new Error('There is no recording with this id on the call');
  }

  /** A recording on a call, before its `record_start` is sent. */
  private newRecording(callControlId: string): TelnyxRecording {
    const recordingId = randomUUID();
    let resolve!: (artifact: CallRecordingArtifact) => void;
    let reject!: (error: Error) => void;
    const completed = new Promise<CallRecordingArtifact>((onSaved, onFailed) => {
      resolve = onSaved;
      reject = onFailed;
    });
    // A handle nobody awaits reports no unhandled rejection.
    completed.catch(() => undefined);
    let settled = false;
    let hungUp = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const recording: TelnyxRecording = {
      callControlId,
      requestedAt: Date.now(),
      handle: {
        recordingId,
        completed,
        stop: () => this.stopTelnyxRecording(recording),
      },
      get hungUp() {
        return hungUp;
      },
      settle: (outcome, kept = true) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        if (this.recordings.get(callControlId) === recording) this.recordings.delete(callControlId);
        if (kept) {
          this.finishedRecordings.set(recordingId, { callControlId, handle: recording.handle });
          if (this.finishedRecordings.size > FINISHED_RECORDINGS_KEPT) this.finishedRecordings.delete(this.finishedRecordings.keys().next().value!);
        }
        if ('artifact' in outcome) resolve(outcome.artifact);
        else reject(outcome.error);
      },
      awaitSave: (cause) => {
        if (cause === 'hangup') hungUp = true;
        if (settled || timer !== undefined) return;
        timer = setTimeout(() => recording.settle({ error: new Error('The recording was not saved in time') }), RECORDING_SAVE_TIMEOUT_MS);
        (timer as { unref?: () => void }).unref?.();
      },
      cancelStopWait: () => {
        if (hungUp || timer === undefined) return;
        clearTimeout(timer);
        timer = undefined;
      },
    };
    return recording;
  }

  /** Sends a running recording's `record_stop` once, then waits for its save; a failed request lets a later stop retry. */
  private stopTelnyxRecording(recording: TelnyxRecording): Promise<CallRecordingArtifact> {
    // A recording that finished, or whose call hung up (Telnyx stopped it), only waits for its save.
    if (this.recordings.get(recording.callControlId) !== recording || recording.hungUp) return recording.handle.completed;
    if (!recording.stopping) {
      // The wait for the save starts as the request is sent: a request that never answers holds the call's recording no
      // longer than the wait.
      recording.awaitSave('stop');
      const stopping = (async () => {
        const response = await this.fetch(`${this.baseUrl}/calls/${telnyxPathSegment(recording.callControlId)}/actions/record_stop`, {
          method: 'POST',
          headers: {
            Authorization: this.authHeader,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ command_id: randomUUID() }),
        });
        if (!response.ok) throw new Error(`Telnyx record_stop failed: ${response.status}`);
      })();
      recording.stopping = stopping;
      stopping.catch(() => {
        // A refused or failed request leaves the recording running: its wait goes, and a later stop sends it again.
        if (recording.stopping !== stopping) return;
        recording.stopping = undefined;
        recording.cancelStopWait();
      });
    }
    // The stop settles with the recording, whether or not the `record_stop` response ever comes; a request that fails
    // before the recording completes rejects it, and a later stop sends the request again.
    return Promise.race([recording.stopping.then(() => recording.handle.completed), recording.handle.completed]);
  }

  /**
   * The normalized event of a `call.recording.saved` or `call.recording.error` webhook, settling the call's running
   * recording when the webhook's signature verifies: a forged webhook can neither hand a recording another file nor
   * fail it. The event names the recording and its length, never its URL.
   */
  private recordingOutcome(ctx: WebhookContext, providerCallId: string, eventType: string, payload: Record<string, unknown>, signedId: string | undefined): TelnyxRecordingOutcome {
    const verified = this.verifyWebhook(ctx).valid;
    // A webhook delivered again (a redelivery, a durable manager's retry) gives the outcome it gave first and settles
    // nothing: the recording it settled may since have given way to another on the call.
    const key = verified && signedId ? `${providerCallId}\u0000${signedId}` : undefined;
    const seen = key ? this.recordingOutcomes.get(key) : undefined;
    if (seen) return { ...seen };
    const uri = eventType === 'call.recording.saved' ? savedRecordingUri(payload) : undefined;
    const durationMs = savedRecordingDurationMs(payload);
    const kind = uri ? 'call-recording-saved' : 'call-recording-failed';
    const length = uri && durationMs !== undefined ? { durationSeconds: durationMs / 1000 } : {};
    const recording = this.recordings.get(providerCallId);
    // A save of a recording that began before this one was asked for is an earlier recording's.
    const startedAt = typeof payload.recording_started_at === 'string' ? Date.parse(payload.recording_started_at) : NaN;
    const earlier = recording !== undefined && Number.isFinite(startedAt) && startedAt < recording.requestedAt - RECORDING_CLOCK_SKEW_MS;
    let outcome: TelnyxRecordingOutcome = { kind, ...length };
    if (recording && verified && !earlier) {
      const { recordingId } = recording.handle;
      if (uri) recording.settle({ artifact: { recordingId, durationMs: durationMs ?? 0, contentType: 'audio/wav', source: { uri } } });
      else recording.settle({ error: new Error(eventType === 'call.recording.saved' ? 'Telnyx saved the recording with no file' : 'Telnyx reported the recording failed') });
      outcome = { kind, recordingId, ...length };
    }
    if (key) {
      this.recordingOutcomes.set(key, outcome);
      if (this.recordingOutcomes.size > RECORDING_OUTCOMES_KEPT) this.recordingOutcomes.delete(this.recordingOutcomes.keys().next().value!);
    }
    return { ...outcome };
  }


  /**
   * Hang up an active call via the Telnyx Call Control hangup action.
   *
   * POSTs an empty JSON body to `/v2/calls/{call_control_id}/actions/hangup`.
   * Telnyx will terminate the call and fire a `call.hangup` webhook.
   *
   * @param input - Contains the Telnyx `call_control_id` to hang up.
   * @throws In the carrier profile, when Telnyx answers the command with a
   *   status outside 2xx; `CallManager` writes it to the console.
   */
  async hangupCall(input: HangupCallInput): Promise<void> {
    const url = `${this.baseUrl}/calls/${input.providerCallId}/actions/hangup`;

    const response = await this.fetch(url, {
      method: 'POST',
      headers: {
        Authorization: this.authHeader,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    if (this.config.protocol === 'carrier' && !response.ok) throw new Error(`Telnyx hangup failed: ${response.status}`);
  }

  /**
   * Set up a call Telnyx reports answered. `CallManager` calls it once per
   * call, when an event first moves the call to `answered`.
   *
   * In the carrier profile a notify call with a message speaks it: a POST to
   * `/v2/calls/{id}/actions/speak` with the message as `payload`, the voice
   * given (`female` when none is), language `en-US`, a `command_id` named
   * after the call, so Telnyx ignores the command if it is sent again for that
   * call, and a `client_state` tag. It does not hang up: the command's
   * `call.speak.ended` webhook, with that tag and status `completed`, parses
   * to `notify-message-spoken`, on which `CallManager` hangs the call up. A
   * conversation call gets no command: an outbound call's dial request
   * carries the media stream URL.
   *
   * The legacy profile sends nothing, and its host sends the commands.
   *
   * @param input - The answered call.
   * @throws When Telnyx answers the command with a status outside 2xx.
   */
  async onCallAnswered(input: CallAnsweredInput): Promise<void> {
    if (this.config.protocol !== 'carrier' || input.mode !== 'notify' || !input.message) return;
    const response = await this.fetch(`${this.baseUrl}/calls/${telnyxPathSegment(input.providerCallId)}/actions/speak`, {
      method: 'POST',
      headers: {
        Authorization: this.authHeader,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        payload: input.message,
        voice: input.voice ?? 'female',
        language: 'en-US',
        command_id: `${input.callId}:notify`,
        client_state: NOTIFY_SPEAK_CLIENT_STATE,
      }),
    });
    if (!response.ok) throw new Error(`Telnyx speak failed: ${response.status}`);
  }

  /**
   * Speak text into a live call using Telnyx's text-to-speech speak action.
   *
   * POSTs a JSON body to `/v2/calls/{id}/actions/speak` with the text
   * `payload`, `voice` (default `'female'`), and `language` (`input.language`,
   * default `'en-US'`). The prompt plays over the running call.
   *
   * @param input - TTS parameters (text, optional voice and language, call ID).
   * @throws When Telnyx answers the command with a status outside 2xx, in either profile.
   */
  async playTts(input: PlayTtsInput): Promise<void> {
    const url = `${this.baseUrl}/calls/${input.providerCallId}/actions/speak`;

    const response = await this.fetch(url, {
      method: 'POST',
      headers: {
        Authorization: this.authHeader,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        payload: input.text,
        voice: input.voice ?? 'female',
        language: input.language ?? 'en-US',
      }),
    });
    if (!response.ok) throw new Error(`Telnyx speak failed: ${response.status}`);
  }
}
