/**
 * @fileoverview Twilio telephony provider for AgentOS voice calls.
 *
 * Implements {@link IVoiceCallProvider} using the Twilio REST API v2010-04-01.
 *
 * ## REST API contract
 *
 * | Operation      | Method | Endpoint                                          | Body format     |
 * |----------------|--------|---------------------------------------------------|-----------------|
 * | Initiate call  | POST   | `/2010-04-01/Accounts/{sid}/Calls.json`           | form-encoded    |
 * | Hangup call    | POST   | `/2010-04-01/Accounts/{sid}/Calls/{callSid}.json` | form-encoded    |
 * | Play TTS       | POST   | `/2010-04-01/Accounts/{sid}/Calls/{callSid}.json` | form-encoded    |
 * | Transfer call  | POST   | `/2010-04-01/Accounts/{sid}/Calls/{callSid}.json` | form-encoded    |
 * | Start recording| POST   | `/2010-04-01/Accounts/{sid}/Calls/{callSid}/Recordings.json` | form-encoded |
 * | Stop recording | POST   | `/2010-04-01/Accounts/{sid}/Calls/{callSid}/Recordings/{sid}.json` | form-encoded |
 * | Read recording | GET    | `/2010-04-01/Accounts/{sid}/Recordings/{sid}.json` | (none)   |
 *
 * All requests use HTTP Basic authentication: `Authorization: Basic base64(accountSid:authToken)`.
 * Request bodies are `application/x-www-form-urlencoded` (not JSON), which is
 * Twilio's legacy convention for the 2010-04-01 API.
 *
 * ## Webhook verification: HMAC-SHA1
 *
 * Twilio signs every webhook request using HMAC-SHA1. The verification algorithm:
 *
 * 1. Start with the **full request URL** (including scheme, host, path, and any query string).
 * 2. Parse the POST body as form-encoded key-value pairs.
 * 3. Sort the parameters by key name in case-sensitive code-unit order
 *    (Twilio's "Unix-style" sort; `CallSid` sorts before `Called`).
 * 4. Concatenate each key+value pair (no separator) directly to the URL string.
 * 5. Compute `HMAC-SHA1(authToken, concatenatedString)`.
 * 6. Base64-encode the HMAC digest.
 * 7. Compare the result with the `X-Twilio-Signature` request header in
 *    constant time.
 *
 * If the computed signature matches the header, the request is authentic.
 *
 * ## Event mapping table
 *
 * | Twilio `CallStatus` | Normalised `kind`    |
 * |---------------------|----------------------|
 * | `ringing`           | `call-ringing`, or `call-incoming` with `Direction=inbound` |
 * | `in-progress`       | `call-answered`      |
 * | `completed`         | `call-completed`     |
 * | `failed`            | `call-failed`        |
 * | `busy`              | `call-busy`          |
 * | `no-answer`         | `call-no-answer`     |
 * | `canceled`          | `call-hangup-user`   |
 * | Gather action       | `call-gather-result` and `call-dtmf` for a single key |
 *
 * @module @framers/agentos/voice/providers/twilio
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import { randomUUID } from 'node:crypto';
import { parse as parseQueryString, stringify as stringifyQueryString } from 'node:querystring';

import type {
  IVoiceCallProvider,
  InitiateCallInput,
  InitiateCallResult,
  HangupCallInput,
  AnswerCallInput,
  PlayTtsInput,
} from '../IVoiceCallProvider.js';

import type {
  WebhookContext,
  WebhookVerificationResult,
  WebhookParseResult,
  NormalizedCallEvent,
} from '../types.js';

import { stableCarrierEvents, callbackOccurrence } from '../CarrierEventIdentity.js';
import { isGatherCallback, normalizeGatherInput } from '../gatherResult.js';
import { escapeXml } from '../telephony-audio.js';
import { twilioConversationTwiml, twilioDialTwiml, twilioRejectTwiml } from '../twiml.js';
import type { CallControlCapability, CallRecordingArtifact, CallRecordingHandle, ICallControl } from '../ICallControl.js';
import { callerIdNumber, ringingSeconds } from '../callControlInput.js';
import { PolledCallRecordings, type PolledRecordingReading, type PolledRecordingRef } from '../polledRecordings.js';

// ============================================================================
// Config
// ============================================================================

/**
 * Configuration for {@link TwilioVoiceProvider}.
 */
export interface TwilioVoiceProviderConfig {
  /** Twilio Account SID (starts with "AC"). */
  accountSid: string;
  /** Twilio Auth Token (used for both API auth and webhook HMAC verification). */
  authToken: string;
  /**
   * Optional fetch implementation override -- inject a mock in tests.
   * Defaults to the global `fetch`.
   */
  fetchImpl?: typeof fetch;
  /** Explicitly enables stable identities and documented carrier behavior; omitted keeps legacy parsing. */
  protocol?: 'legacy' | 'carrier';
  /** Escaping is the default. legacy-raw exists only for trusted compatibility callers. */
  speechXml?: 'escaped' | 'legacy-raw';
}

// ============================================================================
// TwilioVoiceProvider
// ============================================================================

/**
 * Compares a computed signature with the received one in constant time. A
 * length mismatch is a plain mismatch.
 *
 * @param expected - The signature computed from the request.
 * @param received - The signature header value.
 * @returns Whether they are equal.
 */
function signaturesMatch(expected: string, received: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(received);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The call statuses after which Twilio has stopped the call's recordings. */
const TWILIO_ENDED_STATUSES = ['completed', 'failed', 'busy', 'no-answer', 'canceled'];

/** A recording's SID, as Twilio's Recording resource defines it. */
const TWILIO_RECORDING_SID = /^RE[0-9a-fA-F]{32}$/;

/**
 * A Recording's `media_url` when it names a file in the account's external storage: an http(s) URL on another host than
 * the API's. Twilio's own media URL is on the API's host.
 */
function externalMediaUrl(mediaUrl: unknown, apiBaseUrl: string): string | undefined {
  if (typeof mediaUrl !== 'string' || !/^https?:\/\//i.test(mediaUrl)) return undefined;
  try {
    return new URL(mediaUrl).hostname.toLowerCase() === new URL(apiBaseUrl).hostname.toLowerCase() ? undefined : mediaUrl;
  } catch {
    return undefined;
  }
}

/** The media type a stored recording's file extension names. */
function mediaTypeOf(url: string): string {
  const path = url.split(/[?#]/, 1)[0]!.toLowerCase();
  if (path.endsWith('.mp3')) return 'audio/mpeg';
  if (path.endsWith('.wav')) return 'audio/wav';
  return 'application/octet-stream';
}

/** How many conversation calls' answer URLs a provider remembers for prompts that continue the call. */
const MAX_REMEMBERED_ANSWER_URLS = 4096;

/** The form fields that decide which call event a webhook produces and, in carrier mode, its occurrence. */
const TWILIO_EVENT_FIELDS = ['CallSid', 'CallStatus', 'Digits', 'SpeechResult', 'Confidence', 'SequenceNumber', 'Timestamp', 'Direction', 'From', 'To'];

/**
 * A form field's value when it has exactly one. The signed string sorts a
 * repeated key's values, so their order in the request is not signed, and a
 * key repeated with different values has no value to trust.
 *
 * @param params - The webhook's form fields.
 * @param name - The field name.
 * @returns The value, or undefined when the field is absent or conflicting.
 */
function singleTwilioField(params: URLSearchParams, name: string): string | undefined {
  const values = params.getAll(name);
  return values.length > 0 && values.every((value) => value === values[0]) ? values[0] : undefined;
}

/**
 * The forms of a webhook URL that twilio-node's `validateRequest` checks,
 * because Twilio signs some requests with the port and some without: the URL
 * without its port, the URL with its port (the scheme's standard port when it
 * has none), and both of those with the query re-encoded by
 * `node:querystring`. The URL exactly as given comes first.
 *
 * @param url - The full URL Twilio requested.
 * @returns The distinct URL forms to try.
 */
function twilioUrlVariants(url: string): string[] {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return [url];
  }
  const withoutPort = new URL(parsed);
  withoutPort.port = '';
  const portForms = [withoutPort.toString(), parsed.port ? parsed.toString() : withStandardPort(parsed)];
  return [...new Set([url, ...portForms, ...portForms.map(withLegacyQueryString)])];
}

/** The URL with `:443` (https) or `:80` after the host, which `URL` itself would drop. */
function withStandardPort(parsed: URL): string {
  const port = parsed.protocol === 'https:' ? ':443' : ':80';
  const credentials = parsed.username || parsed.password
    ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ''}@`
    : '';
  return `${parsed.protocol}//${credentials}${parsed.host}${port}${parsed.pathname}${parsed.search}${parsed.hash}`;
}

/**
 * The URL with its query re-encoded by `node:querystring`, as twilio-node's
 * legacy check does. `maxKeys: 0` lifts the parser's default 1,000-entry
 * cap: with the cap, entries past the first 1,000 are dropped, so padding a
 * signed URL with empty `&` entries and an extra parameter would normalize
 * back to the signed URL and the extra parameter would pass unsigned.
 */
function withLegacyQueryString(url: string): string {
  const parsed = new URL(url);
  if (!parsed.search) return url;
  const query = parseQueryString(parsed.search.slice(1), '&', '=', { maxKeys: 0 });
  parsed.search = '';
  return `${parsed.toString()}?${stringifyQueryString(query)}`;
}

/**
 * Twilio voice call provider.
 *
 * Uses the Twilio REST API 2010-04-01 for outbound call control and
 * HMAC-SHA1 for inbound webhook signature verification.
 *
 * @example
 * ```typescript
 * const provider = new TwilioVoiceProvider({
 *   accountSid: process.env.TWILIO_ACCOUNT_SID!,
 *   authToken:  process.env.TWILIO_AUTH_TOKEN!,
 * });
 * ```
 */
export class TwilioVoiceProvider implements IVoiceCallProvider, ICallControl {
  /** Provider identifier, always `'twilio'`. */
  readonly name = 'twilio' as const;

  /**
   * The call control this provider sends to Twilio, in either profile: `transfer`, by updating the live call with
   * `<Dial>` TwiML, and `record`, through the call's Recordings resource. Twilio answers and refuses an inbound call
   * through the answer route's TwiML, not a command, and keys sent with `<Play digits>` would replace the call's
   * running TwiML, its media stream included, so neither is offered here.
   */
  get capabilities(): ReadonlySet<CallControlCapability> {
    return new Set<CallControlCapability>(['transfer', 'record']);
  }

  /** Declares whether callback ids satisfy the durable manager contract. */
  get webhookIdentity(): 'legacy' | 'stable-v1' { return this.config.protocol === 'carrier' ? 'stable-v1' : 'legacy'; }

  /** Immutable configuration snapshot. */
  private readonly config: TwilioVoiceProviderConfig;

  /** Base URL for the Twilio REST API (2010-04-01 version). */
  private readonly baseUrl: string;

  /** Pre-computed `Authorization: Basic ...` header value. */
  private readonly authHeader: string;

  /** HTTP fetch implementation (injectable for testing). */
  private readonly fetch: typeof fetch;

  /** The answer URL of each conversation call this provider dialled, where a prompt continues the call. */
  private readonly answerUrls = new Map<string, string>();

  /** The recordings {@link startRecording} began, settled by reading Twilio's Recording resource. */
  private readonly recordings = new PolledCallRecordings({
    start: (callSid, channels) => this.sendRecordingStart(callSid, channels),
    stop: (recording) => this.sendRecordingStop(recording),
    read: (recording, signal) => this.readRecording(recording, signal),
  }, 'Twilio');

  /**
   * @param config - Twilio credentials and optional overrides.
   */
  constructor(config: TwilioVoiceProviderConfig) {
    this.config = config;
    this.baseUrl = 'https://api.twilio.com/2010-04-01';
    // Twilio uses HTTP Basic auth with accountSid:authToken.
    this.authHeader =
      'Basic ' +
      Buffer.from(`${config.accountSid}:${config.authToken}`).toString('base64');
    this.fetch = config.fetchImpl ?? globalThis.fetch;
  }

  // ── Webhook ───────────────────────────────────────────────────────────────

  /**
   * Verify an incoming Twilio webhook request using HMAC-SHA1.
   *
   * ## Algorithm (step by step)
   *
   * 1. Extract the `X-Twilio-Signature` header from the request.
   * 2. Parse the request body as URL-encoded form data.
   * 3. Sort the keys in case-sensitive code-unit order, as twilio-node's
   *    `getExpectedTwilioSignature` does. A locale-aware sort puts `Called`
   *    before `CallSid` and fails every real voice webhook.
   * 4. Build the signed string: start with the full URL, then append each
   *    key + value (no delimiters between pairs). A repeated key contributes
   *    each distinct value, sorted, so a webhook whose `CallSid`,
   *    `CallStatus`, `Digits`, `SequenceNumber` or `Timestamp` repeats with
   *    different values is refused.
   * 5. Compute `HMAC-SHA1` of the signed string using the auth token as the key.
   * 6. Base64-encode the digest and compare it to the header value.
   * 7. Repeat with the URL with and without its port, as twilio-node does
   *    (see {@link twilioUrlVariants}); any match is valid.
   *
   * @param ctx - Raw webhook request context.
   * @returns Verification result with `valid: true` if the signature matches.
   */
  verifyWebhook(ctx: WebhookContext): WebhookVerificationResult {
    const signature = ctx.headers['x-twilio-signature'];
    if (!signature || Array.isArray(signature)) {
      return { valid: false, error: 'Missing x-twilio-signature header' };
    }

    // Step 2-3: Parse form body, sort params into the signed suffix. Values
    // are grouped in one pass: getAll() per key would rescan the whole body
    // for every key, quadratic work on a request that is not yet verified.
    const valuesByKey = new Map<string, Set<string>>();
    for (const [key, value] of new URLSearchParams(ctx.body.toString())) {
      const values = valuesByKey.get(key);
      if (values) values.add(value);
      else valuesByKey.set(key, new Set([value]));
    }
    // Sorting makes the order of a repeated key's values unsigned, so a
    // webhook whose event fields repeat with different values is refused
    // instead of read in some order.
    if (TWILIO_EVENT_FIELDS.some((name) => (valuesByKey.get(name)?.size ?? 0) > 1)) {
      return { valid: false, error: 'Conflicting repeated event fields' };
    }
    let signedParams = '';
    for (const key of [...valuesByKey.keys()].sort()) {
      for (const value of [...valuesByKey.get(key)!].sort()) {
        signedParams += key + value;
      }
    }

    // Step 4-7: HMAC-SHA1 over each URL form + params, compare base64 digests.
    const valid = twilioUrlVariants(ctx.url).some((url) =>
      signaturesMatch(
        createHmac('sha1', this.config.authToken).update(url + signedParams).digest('base64'),
        signature,
      ),
    );
    return {
      valid,
      ...(valid ? {} : { error: 'Signature mismatch' }),
    };
  }

  /**
   * Parse a Twilio webhook body into normalized {@link NormalizedCallEvent}s.
   *
   * Twilio sends webhooks with a form-encoded body containing `CallSid`,
   * `CallStatus` and the `Digits` or `SpeechResult` from a gather. A
   * single gathered key also produces a separate `call-dtmf`. The voice
   * request for a call coming in to the host's number (`Direction=inbound`,
   * `CallStatus=ringing`, no gathered input) produces `call-incoming` with the
   * request's `From` and `To` instead of `call-ringing`.
   *
   * In carrier mode a request other than POST yields no events (Twilio signs
   * a GET by its URL alone, so a body there carries nothing Twilio signed),
   * and each event carries a stable id from {@link stableCarrierEvents}: a
   * repeatable input event's occurrence is the signed `SequenceNumber` or
   * `Timestamp`, else the callback URL's `event_key`. Input without an
   * occurrence throws.
   *
   * @param ctx - Raw webhook request context.
   * @returns Parsed result containing zero or more normalized events.
   */
  parseWebhookEvent(ctx: WebhookContext): WebhookParseResult {
    if (this.config.protocol === 'carrier' && ctx.method.toUpperCase() !== 'POST') return { events: [] };
    const params = new URLSearchParams(ctx.body.toString());
    const callSid = singleTwilioField(params, 'CallSid') ?? '';
    const callStatus = singleTwilioField(params, 'CallStatus') ?? '';
    const digits = singleTwilioField(params, 'Digits');
    const speech = singleTwilioField(params, 'SpeechResult');

    const timestamp = Date.now();
    const events: NormalizedCallEvent[] = [];

    /** Helper: shared base fields with a unique event ID for idempotency. */
    const base = () => ({
      eventId: randomUUID(),
      providerCallId: callSid,
      timestamp,
    });

    // Map Twilio CallStatus values to normalized event kinds.
    const gathered = Boolean(callSid) && (digits !== undefined || speech !== undefined || isGatherCallback(ctx.url));
    // A call that ended needs no continuation.
    if (TWILIO_ENDED_STATUSES.includes(callStatus)) {
      this.answerUrls.delete(callSid);
      // Twilio stopped the call's recording: its file is awaited, once the end's signature verifies, so a forged end
      // cannot start a recording's save wait.
      if (callSid && this.verifyWebhook(ctx).valid) this.recordings.callEnded(callSid);
    }
    const inbound = singleTwilioField(params, 'Direction') === 'inbound' && !gathered;
    const incoming = (): NormalizedCallEvent => ({ ...base(), kind: 'call-incoming', direction: 'inbound', from: singleTwilioField(params, 'From') ?? '', to: singleTwilioField(params, 'To') ?? '' });
    switch (callStatus) {
      case 'ringing':
        events.push(inbound ? incoming() : { ...base(), kind: 'call-ringing' });
        break;
      case 'in-progress':
        // An inbound call's answer URL requested again (a prompt's continuation) is answered with the stream again.
        if (inbound) events.push(incoming());
        events.push({ ...base(), kind: 'call-answered' });
        break;
      case 'completed':
        events.push({ ...base(), kind: 'call-completed' });
        break;
      case 'failed':
        events.push({ ...base(), kind: 'call-failed' });
        break;
      case 'busy':
        events.push({ ...base(), kind: 'call-busy' });
        break;
      case 'no-answer':
        events.push({ ...base(), kind: 'call-no-answer' });
        break;
      case 'canceled':
        // Twilio uses "canceled" when the caller hangs up before the callee answers.
        events.push({ ...base(), kind: 'call-hangup-user' });
        break;
      default:
        // initiated / queued / etc. -- no normalized event emitted.
        // These are transient Twilio-internal states that don't map to
        // meaningful call lifecycle events.
        break;
    }

    if (gathered) {
      const result = normalizeGatherInput(digits, speech, singleTwilioField(params, 'Confidence'));
      if (result.digits?.length === 1) events.push({ ...base(), kind: 'call-dtmf', digit: result.digits });
      events.push({ ...base(), kind: 'call-gather-result', ...result });
    }

    if (this.config.protocol !== 'carrier') return { events };
    if (!callSid) return { events: [] };
    const occurrence = singleTwilioField(params, 'SequenceNumber') ?? singleTwilioField(params, 'Timestamp') ?? callbackOccurrence(ctx.url);
    return { events: stableCarrierEvents(events, { provider: this.name, account: this.config.accountSid, occurrence }) };
  }

  // ── Call Control ──────────────────────────────────────────────────────────

  /**
   * Initiate an outbound call via the Twilio Calls API.
   *
   * Posts to `/Accounts/{accountSid}/Calls.json` with a **form-encoded** body
   * (not JSON -- this is Twilio's 2010-era API convention). All four status
   * callback events (`initiated`, `ringing`, `answered`, `completed`) are
   * requested so the {@link CallManager} receives the full state progression.
   *
   * @param input - Call initiation parameters (from/to numbers, webhook URLs).
   * @returns Result containing the Twilio `CallSid` on success.
   * @throws Never throws; returns `{ success: false, error: '...' }` on failure.
   */
  async initiateCall(input: InitiateCallInput): Promise<InitiateCallResult> {
    const url = `${this.baseUrl}/Accounts/${this.config.accountSid}/Calls.json`;

    // Build form-encoded body. Twilio expects this format, not JSON.
    const body = [
      `To=${encodeURIComponent(input.toNumber)}`,
      `From=${encodeURIComponent(input.fromNumber)}`,
      `Url=${encodeURIComponent(input.webhookUrl)}`,
      `StatusCallback=${encodeURIComponent(input.statusCallbackUrl ?? '')}`,
      `StatusCallbackEvent=initiated`,
      `StatusCallbackEvent=ringing`,
      `StatusCallbackEvent=answered`,
      `StatusCallbackEvent=completed`,
    ].join('&');

    const response = await this.fetch(url, {
      method: 'POST',
      headers: {
        Authorization: this.authHeader,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body,
    });

    if (!response.ok) {
      const text = await response.text().catch(() => String(response.status));
      return { providerCallId: '', success: false, error: `Twilio error ${response.status}: ${text}` };
    }

    const data = (await response.json()) as { sid: string };
    if (input.mode === 'conversation') {
      this.answerUrls.set(data.sid, input.webhookUrl);
      // Calls the far side ended are never hung up here: keep the newest few thousand.
      if (this.answerUrls.size > MAX_REMEMBERED_ANSWER_URLS) this.answerUrls.delete(this.answerUrls.keys().next().value!);
    }
    return { providerCallId: data.sid, success: true };
  }

  /**
   * Hang up an active call by POSTing `Status=completed`.
   *
   * Twilio uses the same Calls resource endpoint for both querying and
   * modifying a call. Setting `Status=completed` instructs Twilio to
   * immediately terminate the call.
   *
   * @param input - Contains the Twilio `CallSid` to hang up.
   */
  async hangupCall(input: HangupCallInput): Promise<void> {
    const url = `${this.baseUrl}/Accounts/${this.config.accountSid}/Calls/${input.providerCallId}.json`;

    const response = await this.fetch(url, {
      method: 'POST',
      headers: {
        Authorization: this.authHeader,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: 'Status=completed',
    });
    if (!response.ok) throw new Error(`Twilio hangup failed: ${response.status}`);
    this.answerUrls.delete(input.providerCallId);
    this.recordings.callEnded(input.providerCallId);
  }

  /**
   * The TwiML an answer route returns to admit an inbound call: `<Connect><Stream>` to the media stream URL, with the
   * stream token as a custom parameter in the carrier profile and in the URL's query in the legacy profile. Without a
   * media stream URL there is nothing to connect, and the host writes its own TwiML.
   *
   * @param input - The admitted call and its media stream URL.
   * @returns The TwiML, or `undefined` without a media stream URL.
   * @throws In the carrier profile, when the URL is not `wss:` or carries a query.
   */
  inboundAnswerXml(input: AnswerCallInput): string | undefined {
    if (!input.mediaStreamUrl) return undefined;
    return twilioConversationTwiml(input.mediaStreamUrl, input.mediaStreamToken, { protocol: this.config.protocol === 'carrier' ? 'carrier' : 'legacy' });
  }

  /** The TwiML an answer route returns to refuse an inbound call: `<Reject/>`. */
  inboundRejectXml(): string {
    return twilioRejectTwiml();
  }

  /**
   * Speaks text by updating the live call with `<Say>` TwiML, escaped (raw interpolation is an explicit compatibility
   * option), with `language` when given. The TwiML replaces the call's running TwiML, a `<Connect><Stream>` included,
   * so a `<Redirect>` after the `<Say>` continues the call: to `continuationUrl`, else, for a conversation call this
   * provider dialled, to its answer URL, which starts its stream again. Any other call ends when the TwiML runs out.
   *
   * @throws When Twilio answers with a status outside 2xx.
   */
  async playTts(input: PlayTtsInput): Promise<void> {
    const url = `${this.baseUrl}/Accounts/${this.config.accountSid}/Calls/${encodeURIComponent(input.providerCallId)}.json`;
    const encode = this.config.speechXml === 'legacy-raw' ? (value: string): string => value : escapeXml;
    const voice = input.voice ? ` voice="${encode(input.voice)}"` : '';
    const language = input.language ? ` language="${escapeXml(input.language)}"` : '';
    const continuation = input.continuationUrl ?? this.answerUrls.get(input.providerCallId);
    const redirect = continuation ? `<Redirect method="POST">${escapeXml(continuation)}</Redirect>` : '';
    const twiml = `<Response><Say${voice}${language}>${encode(input.text)}</Say>${redirect}</Response>`;
    const response = await this.fetch(url, { method: 'POST', headers: { Authorization: this.authHeader, 'Content-Type': 'application/x-www-form-urlencoded' }, body: `Twiml=${encodeURIComponent(twiml)}` });
    if (!response.ok) throw new Error(`Twilio speech failed: ${response.status}`);
  }

  /**
   * Hands a live call to another number or SIP address (a cold transfer), in either profile, by
   * [updating the call](https://www.twilio.com/docs/voice/tutorials/how-to-modify-calls-in-progress) with the
   * `<Dial>` TwiML {@link twilioDialTwiml} builds: `<Number>` or `<Sip>`, `callerId` when given, and `timeout` from
   * `ringingTimeoutMs` (rounded up to whole seconds, 5 to 600; Twilio waits 30 when unset). The TwiML replaces the
   * call's running TwiML, its media stream included, so the agent leaves the call. Twilio plays the destination's
   * ringing to the caller, so `playDialtone` sends nothing.
   *
   * When the destination does not answer, the `<Dial>` ends and so does the call: nothing follows it in the TwiML.
   *
   * @param input - The call, the destination (an E.164 number or a `sip:` URI) and the ringing options.
   * @throws {TypeError} Before any request, for a mode other than `'cold'`, or a destination or caller id that is not
   *   usable; the message never holds the number.
   * @throws {RangeError} Before any request, when `ringingTimeoutMs` gives fewer than 5 or more than 600 seconds.
   * @throws When Twilio answers with a status outside 2xx.
   */
  async transferCall(input: { providerCallId: string; to: string; mode: 'cold'; ringingTimeoutMs?: number; playDialtone?: boolean; callerId?: string }): Promise<void> {
    if (input.mode !== 'cold') throw new TypeError('only a cold transfer is supported');
    const document = twilioDialTwiml({
      to: input.to,
      ...(input.callerId === undefined ? {} : { callerId: callerIdNumber(input.callerId) }),
      ...(input.ringingTimeoutMs === undefined ? {} : { timeoutSeconds: ringingSeconds(input.ringingTimeoutMs, 5, 600) }),
    });
    // The call update takes the TwiML document's root element.
    const twiml = document.slice(document.indexOf('<Response>'));
    const url = `${this.baseUrl}/Accounts/${this.config.accountSid}/Calls/${encodeURIComponent(input.providerCallId)}.json`;
    const response = await this.fetch(url, { method: 'POST', headers: { Authorization: this.authHeader, 'Content-Type': 'application/x-www-form-urlencoded' }, body: `Twiml=${encodeURIComponent(twiml)}` });
    if (!response.ok) throw new Error(`Twilio transfer failed: ${response.status}`);
  }

  /**
   * Records a live call with Twilio's
   * [Recordings resource](https://www.twilio.com/docs/voice/api/recording#create-a-recording) of the call, in either
   * profile: `RecordingChannels=mono`, or `dual` (each call leg on its own channel) for `channels: 'dual'`. A call
   * records once at a time through this provider.
   *
   * No recording webhook is asked for. Once the recording is stopped, or its call has ended (a verified status callback
   * that ends it, or {@link hangupCall}), the provider reads the
   * [Recording](https://www.twilio.com/docs/voice/api/recording#retrieve-a-recording) with its own credentials
   * until Twilio reports it `completed`: the handle settles with the WAV's media URL (`.../Recordings/{Sid}.wav`, which
   * Twilio serves only with HTTP Basic authentication by the account or one of its API keys), `contentType:
   * 'audio/wav'` and Twilio's `duration`. A recording Twilio stored externally settles with its `media_url`, the file's
   * location there, and the type its extension names (`audio/mpeg` for `.mp3`, `audio/wav` for `.wav`,
   * `application/octet-stream` otherwise). A recording Twilio reports `absent` or `deleted` rejects, and so does one not
   * saved within five minutes of its stop request being sent or of its call's end.
   *
   * @param input - The call, and `'mono'` (the default) or `'dual'`.
   * @returns The recording's handle, named by Twilio's recording SID: `stop()` sets the recording's `Status` to
   *   `stopped` once and settles with `completed`.
   * @throws {TypeError} Before any request, for another `channels` value or an empty call id.
   * @throws When a recording is already running on the call, Twilio answers with a status outside 2xx, or its answer
   *   names no recording SID.
   */
  startRecording(input: { providerCallId: string; channels?: 'mono' | 'dual' }): Promise<CallRecordingHandle> {
    return this.recordings.start(input);
  }

  /**
   * Stops a recording {@link startRecording} began on the call, as its handle's `stop()` does, and gives its file once
   * Twilio has saved it. A recording that has finished gives its outcome again.
   *
   * @param input - The call and the recording's SID.
   * @returns The saved recording.
   * @throws When the call has no recording with that SID, or as the handle's `stop()` does.
   */
  stopRecording(input: { providerCallId: string; recordingId: string }): Promise<CallRecordingArtifact> {
    return this.recordings.stop(input);
  }

  /** Sends the call's recording start, and gives the recording's SID from Twilio's answer. */
  private async sendRecordingStart(callSid: string, channels: 'mono' | 'dual'): Promise<{ recordingId: string }> {
    const url = `${this.baseUrl}/Accounts/${this.config.accountSid}/Calls/${encodeURIComponent(callSid)}/Recordings.json`;
    const response = await this.fetch(url, {
      method: 'POST',
      headers: { Authorization: this.authHeader, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `RecordingChannels=${channels}`,
    });
    if (!response.ok) throw new Error(`Twilio recording start failed: ${response.status}`);
    const data = await response.json().catch(() => undefined) as { sid?: unknown } | undefined;
    if (typeof data?.sid !== 'string' || !TWILIO_RECORDING_SID.test(data.sid)) throw new Error('Twilio started a recording with no recording SID');
    return { recordingId: data.sid };
  }

  /** Sets the recording's `Status` to `stopped`. */
  private async sendRecordingStop(recording: PolledRecordingRef): Promise<void> {
    const url = `${this.baseUrl}/Accounts/${this.config.accountSid}/Calls/${encodeURIComponent(recording.providerCallId)}/Recordings/${encodeURIComponent(recording.recordingId)}.json`;
    const response = await this.fetch(url, {
      method: 'POST',
      headers: { Authorization: this.authHeader, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'Status=stopped',
    });
    if (!response.ok) throw new Error(`Twilio recording stop failed: ${response.status}`);
  }

  /**
   * Reads the Recording once: `completed` is saved, `absent` and `deleted` are failed, any other status (Twilio shows
   * `processing` until the file is ready) or a refused read is pending. A `media_url` on another host than the API's is
   * the file's location in the account's external storage, where Twilio's own media URL answers Not Found.
   */
  private async readRecording(recording: PolledRecordingRef, signal: AbortSignal): Promise<PolledRecordingReading> {
    const resource = `${this.baseUrl}/Accounts/${this.config.accountSid}/Recordings/${encodeURIComponent(recording.recordingId)}`;
    const response = await this.fetch(`${resource}.json`, { method: 'GET', headers: { Authorization: this.authHeader }, signal });
    if (!response.ok) return { state: 'pending' };
    const data = await response.json() as { status?: unknown; duration?: unknown; media_url?: unknown };
    if (data.status === 'completed') {
      const seconds = typeof data.duration === 'string' || typeof data.duration === 'number' ? Number(data.duration) : NaN;
      const durationMs = Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : 0;
      const external = externalMediaUrl(data.media_url, this.baseUrl);
      if (external) return { state: 'saved', durationMs, contentType: mediaTypeOf(external), uri: external };
      return { state: 'saved', durationMs, contentType: 'audio/wav', uri: `${resource}.wav` };
    }
    if (data.status === 'absent' || data.status === 'deleted') return { state: 'failed', reason: data.status };
    return { state: 'pending' };
  }
}
