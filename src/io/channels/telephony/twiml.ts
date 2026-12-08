/**
 * @fileoverview TwiML and XML generation helpers for telephony providers.
 *
 * Generates provider-specific XML/TwiML response payloads for Twilio, Telnyx,
 * and Plivo. All text content and attribute values are XML-escaped via
 * {@link escapeXml} to prevent injection or malformed markup.
 *
 * ## XSS / injection prevention
 *
 * Every dynamic value (URLs, text content, voice names) passes through
 * {@link escapeXml} before being interpolated into the XML template. This
 * replaces the five XML-sensitive characters with their named entity
 * equivalents:
 *
 * | Character | Entity    |
 * |-----------|-----------|
 * | `<`       | `&lt;`    |
 * | `>`       | `&gt;`    |
 * | `&`       | `&amp;`   |
 * | `"`       | `&quot;`  |
 * | `'`       | `&apos;`  |
 *
 * This ensures that user-controlled input (caller names, agent-generated
 * messages, etc.) cannot break out of an attribute or inject child elements.
 *
 * @module @framers/agentos/voice/twiml
 */

import { randomUUID } from 'node:crypto';
import { escapeXml, validateE164 } from './telephony-audio.js';
import type { CarrierProtocolOptions } from './MediaStreamParser.js';

const XML_DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>\n';

/** Options of {@link twilioConversationTwiml}. */
export interface TwilioConversationOptions extends CarrierProtocolOptions {
  /**
   * Absolute http(s) URL Twilio requests when the stream ends (`<Connect action>`), so the call continues with the
   * TwiML that URL returns instead of ending.
   */
  action?: string;
}

// ============================================================================
// Twilio TwiML
// ============================================================================

/** Generates bidirectional stream XML; carrier mode carries tokens in custom parameters. */
export function twilioConversationTwiml(streamUrl: string, token?: string, options: TwilioConversationOptions = {}): string {
  const connect = options.action === undefined ? '<Connect>' : `<Connect${attributes({ action: webUrl(options.action, 'action') })}>`;
  if (options.protocol !== 'carrier') {
    const url = token ? `${streamUrl}?token=${token}` : streamUrl;
    return `<?xml version="1.0" encoding="UTF-8"?>\n<Response>${connect}<Stream url="${escapeXml(url)}" /></Connect></Response>`;
  }
  const url = new URL(streamUrl);
  if (url.protocol !== 'wss:' || url.search || url.hash || url.username || url.password) throw new Error('invalid carrier stream URL');
  if (token !== undefined && (!token || token.length + 'token'.length >= 500)) throw new Error('invalid carrier parameter length');
  const parameter = token === undefined ? '' : `<Parameter name="token" value="${escapeXml(token)}" />`;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<Response>${connect}<Stream url="${escapeXml(streamUrl)}">${parameter}</Stream></Connect></Response>`;
}

/**
 * Generate TwiML for Twilio notify mode -- synthesise `text` over the call then hang up.
 *
 * Useful for delivering one-shot announcements (e.g. voicemail greetings, error
 * messages, appointment reminders) without establishing a full media stream.
 *
 * @param text - The message to speak to the caller. XML-escaped automatically.
 * @param voice - Optional Twilio voice name (e.g. `'Polly.Joanna'`, `'alice'`).
 * @returns A complete TwiML XML document string.
 *
 * @example
 * ```typescript
 * twilioNotifyTwiml('Your appointment is confirmed.');
 * // => '<?xml version="1.0" encoding="UTF-8"?>\n<Response><Say>Your appointment is confirmed.</Say><Hangup/></Response>'
 *
 * twilioNotifyTwiml('Hello', 'Polly.Joanna');
 * // => '...><Say voice="Polly.Joanna">Hello</Say><Hangup/></Response>'
 * ```
 */
export function twilioNotifyTwiml(text: string, voice?: string): string {
  const voiceAttr = voice ? ` voice="${escapeXml(voice)}"` : '';
  return `<?xml version="1.0" encoding="UTF-8"?>\n<Response><Say${voiceAttr}>${escapeXml(text)}</Say><Hangup/></Response>`;
}

/**
 * Generate TwiML that refuses an incoming call with Twilio's `<Reject>`: the caller hears a rejection and the call
 * is not answered.
 *
 * @returns A complete TwiML XML document string.
 */
export function twilioRejectTwiml(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<Response><Reject/></Response>`;
}

// ============================================================================
// Telnyx XML
// ============================================================================

/**
 * Generate a Telnyx streaming XML response.
 *
 * Telnyx primarily uses a REST API for call control, but this helper produces
 * an XML acknowledgment document wrapping the stream URL for webhook responses
 * that require XML.
 *
 * @param streamUrl - WebSocket URL Telnyx should stream audio to.
 * @returns A complete XML document string.
 *
 * @example
 * ```typescript
 * telnyxStreamXml('wss://api.example.com/telnyx-stream');
 * // => '<?xml version="1.0" encoding="UTF-8"?>\n<Response><Stream url="wss://api.example.com/telnyx-stream" /></Response>'
 * ```
 */
export function telnyxStreamXml(streamUrl: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<Response><Stream url="${escapeXml(streamUrl)}" /></Response>`;
}

// ============================================================================
// Plivo XML
// ============================================================================

/** Generates Plivo stream XML; carrier mode explicitly selects the parser's PCMU 8 kHz format. */
export function plivoStreamXml(streamUrl: string, options: CarrierProtocolOptions = {}): string {
  if (options.protocol !== 'carrier') return `<?xml version="1.0" encoding="UTF-8"?>\n<Response><Stream bidirectional="true" keepCallAlive="true">${escapeXml(streamUrl)}</Stream></Response>`;
  const url = new URL(streamUrl);
  if (url.protocol !== 'wss:' || url.hash || url.username || url.password) throw new Error('invalid carrier stream URL');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<Response><Stream bidirectional="true" keepCallAlive="true" audioTrack="inbound" contentType="audio/x-mulaw;rate=8000">${escapeXml(streamUrl)}</Stream></Response>`;
}

/**
 * Generate Plivo speak + hangup XML.
 *
 * Synthesises `text` to the caller using Plivo's TTS engine and immediately
 * hangs up after playback completes. Equivalent to Twilio's `<Say>...<Hangup/>`
 * but uses Plivo's `<Speak>` element name.
 *
 * @param text - The message to speak to the caller. XML-escaped automatically.
 * @param voice - Optional Plivo voice name (e.g. `'WOMAN'`, `'Polly.Joanna'`).
 * @returns A complete Plivo XML document string.
 *
 * @example
 * ```typescript
 * plivoNotifyXml('Your order has shipped.');
 * // => '<?xml version="1.0" encoding="UTF-8"?>\n<Response><Speak>Your order has shipped.</Speak><Hangup/></Response>'
 *
 * plivoNotifyXml('Hello', 'WOMAN');
 * // => '...><Speak voice="WOMAN">Hello</Speak><Hangup/></Response>'
 * ```
 */
export function plivoNotifyXml(text: string, voice?: string): string {
  const voiceAttr = voice ? ` voice="${escapeXml(voice)}"` : '';
  return `<?xml version="1.0" encoding="UTF-8"?>\n<Response><Speak${voiceAttr}>${escapeXml(text)}</Speak><Hangup/></Response>`;
}

/**
 * Generate Plivo XML that refuses an incoming call: `<Hangup reason="rejected"/>`, so the caller hears a rejection
 * tone.
 *
 * @returns A complete Plivo XML document string.
 */
export function plivoRejectXml(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<Response><Hangup reason="rejected"/></Response>`;
}

// ============================================================================
// IVR builders: gather, dial, record and play
// ============================================================================

/** What a gather listens for: keys, speech, or both. */
export type CarrierGatherInput = 'dtmf' | 'speech' | 'dtmf speech';

/** Options of {@link twilioGatherTwiml}. */
export interface TwilioGatherOptions {
  /**
   * Absolute http(s) URL Twilio requests with the input. The builder sets `gather=1` and `event_key` on it and sets
   * `actionOnEmptyResult`, so a gather that ends without input also reaches it and parses as `input: 'none'`.
   */
  action: string;
  /**
   * The gather's callback key, 1 to 256 characters, set as `event_key` on the action URL. A carrier-profile provider
   * identifies a repeated callback by it: each gather needs its own key, and a carrier's retry of the action request
   * carries the same key and is delivered once. Without one, the action URL's own single `event_key` is kept, and a
   * URL with none (or several) gets a random key, so each document built is its own gather.
   */
  eventKey?: string;
  /** What to listen for; `'dtmf'` when unset. */
  input?: CarrierGatherInput;
  /** Keys to collect before the gather ends; a whole number, 1 or more. */
  numDigits?: number;
  /** The key that ends the entry: one of `0`-`9`, `#`, `*`, or `''` for none. Twilio's default is `#`. */
  finishOnKey?: string;
  /** Seconds Twilio waits for input after the prompt; a whole number, 1 or more. Twilio's default is 5. */
  timeoutSeconds?: number;
  /** The speech recognition language, a tag such as `en-US`. */
  language?: string;
  /** What plays while Twilio listens: `<Say>` text, then a `<Play>` audio URL. */
  prompt?: { say?: string; play?: string };
}

/**
 * Generate TwiML that collects keys or speech with Twilio's
 * [`<Gather>`](https://www.twilio.com/docs/voice/twiml/gather) and posts them to `action`.
 *
 * The action URL carries `gather=1` and the gather's `event_key`, and the gather sets `actionOnEmptyResult="true"`,
 * so the provider's webhook parser reports every outcome as `call-gather-result` (`input: 'dtmf'`, `'speech'` or
 * `'none'`). Text and URLs are escaped; characters XML 1.0 does not allow are dropped from the prompt text.
 *
 * @throws {TypeError} When `action` or `prompt.play` is not an absolute http(s) URL, or `eventKey`, `input`,
 *   `finishOnKey` or `language` is not one of the values above.
 * @throws {RangeError} When `numDigits` or `timeoutSeconds` is not a whole number of 1 or more.
 *
 * @example
 * ```typescript
 * twilioGatherTwiml({ action: 'https://example.com/ivr', eventKey: 'menu-1', numDigits: 1, prompt: { say: 'Press 1 for sales.' } });
 * // => '...<Response><Gather action="https://example.com/ivr?gather=1&amp;event_key=menu-1" actionOnEmptyResult="true"
 * //     input="dtmf" numDigits="1"><Say>Press 1 for sales.</Say></Gather></Response>'
 * ```
 */
export function twilioGatherTwiml(options: TwilioGatherOptions): string {
  const gather = attributes({
    action: gatherAction(options.action, options.eventKey),
    actionOnEmptyResult: 'true',
    input: gatherInput(options.input),
    numDigits: wholeNumber(options.numDigits, 'numDigits', 1),
    finishOnKey: keyOption(options.finishOnKey, /^[0-9#*]?$/),
    timeout: wholeNumber(options.timeoutSeconds, 'timeoutSeconds', 1),
    language: languageTag(options.language),
  });
  const say = options.prompt?.say === undefined ? '' : `<Say>${xmlText(options.prompt.say)}</Say>`;
  const play = options.prompt?.play === undefined ? '' : `<Play>${xmlText(webUrl(options.prompt.play, 'play'))}</Play>`;
  return `${XML_DECLARATION}<Response><Gather${gather}>${say}${play}</Gather></Response>`;
}

/** Options of {@link twilioDialTwiml} and {@link plivoDialXml}. */
export interface CarrierDialOptions {
  /** An E.164 number (`<Number>`), or a `sip:` or `sips:` URI (Twilio `<Sip>`, Plivo `<User>`). */
  to: string;
  /** The caller id the dialled party sees: an E.164 number (spaces, dashes and brackets are removed). */
  callerId?: string;
  /**
   * Seconds the dialled party rings before the dial gives up. Twilio takes 5 to 600; Plivo a whole number, 1 or more.
   * Both carriers default to 30.
   */
  timeoutSeconds?: number;
  /** Absolute http(s) URL the carrier requests when the dial ends. */
  action?: string;
}

/**
 * Generate TwiML that connects the call to a number or a SIP address with Twilio's
 * [`<Dial>`](https://www.twilio.com/docs/voice/twiml/dial). Updating a live call with it is a cold transfer.
 *
 * @throws {TypeError} When `to` is neither an E.164 number nor a SIP URI, `callerId` is not an E.164 number, or
 *   `action` is not an absolute http(s) URL. The error names the field, never its value.
 * @throws {RangeError} When `timeoutSeconds` is not a whole number from 5 to 600, the range Twilio documents.
 */
export function twilioDialTwiml(options: CarrierDialOptions): string {
  const target = dialTarget(options.to);
  const dial = attributes({
    action: options.action === undefined ? undefined : webUrl(options.action, 'action'),
    callerId: options.callerId === undefined ? undefined : callerIdNumber(options.callerId),
    timeout: wholeNumber(options.timeoutSeconds, 'timeoutSeconds', 5, 600),
  });
  const noun = target.sip ? `<Sip>${xmlText(target.value)}</Sip>` : `<Number>${xmlText(target.value)}</Number>`;
  return `${XML_DECLARATION}<Response><Dial${dial}>${noun}</Dial></Response>`;
}

/** Options of {@link twilioRecordTwiml}. */
export interface TwilioRecordOptions {
  /** Absolute http(s) URL Twilio requests when the recording ends. */
  action: string;
  /** The longest recording in seconds: a whole number from 2 to 86400. Twilio's default is 3600. */
  maxLengthSeconds?: number;
  /** Whether a beep plays before the recording starts. Twilio's default is `true`. */
  playBeep?: boolean;
  /** Keys that end the recording: one or more of `0`-`9`, `#`, `*`. */
  finishOnKey?: string;
}

/**
 * Generate TwiML that records the caller with Twilio's [`<Record>`](https://www.twilio.com/docs/voice/twiml/record).
 * Twilio's transcription stays off (its default): the builder has no option for it.
 *
 * @throws {TypeError} When `action` is not an absolute http(s) URL or `finishOnKey` holds another character.
 * @throws {RangeError} When `maxLengthSeconds` is not a whole number from 2 to 86400.
 */
export function twilioRecordTwiml(options: TwilioRecordOptions): string {
  const record = attributes({
    action: webUrl(options.action, 'action'),
    maxLength: wholeNumber(options.maxLengthSeconds, 'maxLengthSeconds', 2, 86_400),
    playBeep: options.playBeep === undefined ? undefined : String(options.playBeep === true),
    finishOnKey: keyOption(options.finishOnKey, /^[0-9#*]+$/),
  });
  return `${XML_DECLARATION}<Response><Record${record}/></Response>`;
}

/** Options of {@link twilioPlayTwiml}. */
export interface TwilioPlayOptions {
  /** Absolute http(s) URL of the audio file. */
  url: string;
  /**
   * How many times the audio plays: a whole number from 0 to 9, where 0 repeats it until the call ends or Twilio has
   * played it 1000 times, whichever comes first. Twilio's default is 1.
   */
  loop?: number;
}

/**
 * Generate TwiML that plays an audio file with Twilio's [`<Play>`](https://www.twilio.com/docs/voice/twiml/play).
 *
 * @throws {TypeError} When `url` is not an absolute http(s) URL.
 * @throws {RangeError} When `loop` is not a whole number from 0 to 9.
 */
export function twilioPlayTwiml(options: TwilioPlayOptions): string {
  const play = attributes({ loop: wholeNumber(options.loop, 'loop', 0, 9) });
  return `${XML_DECLARATION}<Response><Play${play}>${xmlText(webUrl(options.url, 'url'))}</Play></Response>`;
}

/** Options of {@link plivoGetInputXml}. */
export interface PlivoGetInputOptions {
  /**
   * Absolute http(s) URL Plivo posts the input to. The builder sets `gather=1` and `event_key` on it and follows the
   * `<GetInput>` with a `<Redirect>` to it, so a gather that ends without input also reaches it and parses as
   * `input: 'none'`.
   */
  action: string;
  /** The gather's callback key, set as `event_key` on the action URL, as {@link TwilioGatherOptions.eventKey} describes. */
  eventKey?: string;
  /** What to listen for; `'dtmf'` when unset. */
  inputType?: CarrierGatherInput;
  /** Keys to collect: a whole number from 1 to 32. */
  numDigits?: number;
  /** The key that ends the entry: one of `0`-`9`, `#`, `*`, or `'none'`. Plivo's default is `#`. */
  finishOnKey?: string;
  /** Seconds Plivo waits for input: a whole number from 5 to 60. Plivo's default is 15. */
  executionTimeoutSeconds?: number;
  /** The speech recognition language, a tag such as `en-US`. */
  language?: string;
  /** Text Plivo speaks while it listens (`<Speak>`). */
  speak?: string;
}

/**
 * Generate Plivo XML that collects keys or speech with [`<GetInput>`](https://www.plivo.com/docs/voice/xml/input).
 *
 * The action URL carries `gather=1` and the gather's `event_key`, and a
 * [`<Redirect>`](https://www.plivo.com/docs/voice/xml/routing) to it follows the `<GetInput>` for the call that gives no
 * input, so the provider's webhook parser reports every outcome as `call-gather-result`.
 *
 * @throws {TypeError} When `action` is not an absolute http(s) URL, or `eventKey`, `inputType`, `finishOnKey` or
 *   `language` is not one of the values above.
 * @throws {RangeError} When `numDigits` or `executionTimeoutSeconds` is outside its range.
 */
export function plivoGetInputXml(options: PlivoGetInputOptions): string {
  const action = gatherAction(options.action, options.eventKey);
  const getInput = attributes({
    action,
    inputType: gatherInput(options.inputType),
    numDigits: wholeNumber(options.numDigits, 'numDigits', 1, 32),
    finishOnKey: keyOption(options.finishOnKey, /^(?:[0-9#*]|none)$/),
    executionTimeout: wholeNumber(options.executionTimeoutSeconds, 'executionTimeoutSeconds', 5, 60),
    language: languageTag(options.language),
  });
  const speak = options.speak === undefined ? '' : `<Speak>${xmlText(options.speak)}</Speak>`;
  return `${XML_DECLARATION}<Response><GetInput${getInput}>${speak}</GetInput><Redirect>${xmlText(action)}</Redirect></Response>`;
}

/**
 * Generate Plivo XML that connects the call to a number or a SIP address with Plivo's `<Dial>`
 * ([call control XML](https://www.plivo.com/docs/voice-agents/audio-streaming/xml/call-control)): `<Number>` for an
 * E.164 number, `<User>` for a SIP URI.
 *
 * @throws {TypeError} When `to` is neither an E.164 number nor a SIP URI, `callerId` is not an E.164 number, or
 *   `action` is not an absolute http(s) URL. The error names the field, never its value.
 * @throws {RangeError} When `timeoutSeconds` is not a whole number of 1 or more.
 */
export function plivoDialXml(options: CarrierDialOptions): string {
  const target = dialTarget(options.to);
  const dial = attributes({
    action: options.action === undefined ? undefined : webUrl(options.action, 'action'),
    callerId: options.callerId === undefined ? undefined : callerIdNumber(options.callerId),
    timeout: wholeNumber(options.timeoutSeconds, 'timeoutSeconds', 1),
  });
  const noun = target.sip ? `<User>${xmlText(target.value)}</User>` : `<Number>${xmlText(target.value)}</Number>`;
  return `${XML_DECLARATION}<Response><Dial${dial}>${noun}</Dial></Response>`;
}

/** Options of {@link plivoRecordXml}. */
export interface PlivoRecordOptions {
  /** Absolute http(s) URL Plivo requests when the recording ends. */
  action: string;
  /** The longest recording in seconds; a whole number, 1 or more. Plivo's default is 60. */
  maxLengthSeconds?: number;
  /** Whether a beep plays before the recording starts. Plivo's default is `true`. */
  playBeep?: boolean;
  /** The key that ends the recording: one of `0`-`9`, `#`, `*`, or `'none'`. */
  finishOnKey?: string;
}

/**
 * Generate Plivo XML that records the caller with [`<Record>`](https://www.plivo.com/docs/voice/xml/record).
 *
 * @throws {TypeError} When `action` is not an absolute http(s) URL or `finishOnKey` is another value.
 * @throws {RangeError} When `maxLengthSeconds` is not a whole number of 1 or more.
 */
export function plivoRecordXml(options: PlivoRecordOptions): string {
  const record = attributes({
    action: webUrl(options.action, 'action'),
    maxLength: wholeNumber(options.maxLengthSeconds, 'maxLengthSeconds', 1),
    playBeep: options.playBeep === undefined ? undefined : String(options.playBeep === true),
    finishOnKey: keyOption(options.finishOnKey, /^(?:[0-9#*]|none)$/),
  });
  return `${XML_DECLARATION}<Response><Record${record}/></Response>`;
}

// ============================================================================
// Builder helpers
// ============================================================================

/**
 * Element text: the characters XML 1.0 does not allow, escaped or not, dropped (C0 controls other than tab, newline
 * and return, U+FFFE, U+FFFF and lone surrogates), then the five XML characters escaped. A loop, not a regular
 * expression, since eslint's no-control-regex refuses control characters in one.
 */
function xmlText(value: string): string {
  let kept = '';
  for (const char of String(value)) {
    const code = char.codePointAt(0)!;
    const allowed = code === 0x09 || code === 0x0a || code === 0x0d
      || (code >= 0x20 && code <= 0xd7ff) || (code >= 0xe000 && code <= 0xfffd) || code >= 0x10000;
    if (allowed) kept += char;
  }
  return escapeXml(kept);
}

/** Attributes in order, each escaped; tab, newline and return kept as character references so a parser reads them back unchanged. */
function attributes(values: Record<string, string | number | undefined>): string {
  let out = '';
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) continue;
    const escaped = xmlText(String(value)).replace(/\t/g, '&#9;').replace(/\n/g, '&#10;').replace(/\r/g, '&#13;');
    out += ` ${name}="${escaped}"`;
  }
  return out;
}

/** An absolute http or https URL, serialised; a TypeError naming the field otherwise (never the value, which can carry a token). */
function webUrl(value: string, field: string): string {
  return parseWebUrl(value, field).toString();
}

function parseWebUrl(value: string, field: string): URL {
  if (typeof value !== 'string' || !URL.canParse(value)) throw new TypeError(`invalid ${field} URL`);
  const url = new URL(value);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new TypeError(`invalid ${field} URL`);
  return url;
}

/** A UTF-16 surrogate without its pair. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/**
 * The action URL with `gather=1`, the marker the providers' webhook parsers read as a gather callback, and one
 * `event_key`, the gather's occurrence in the carrier profile ({@link TwilioGatherOptions.eventKey}).
 */
function gatherAction(action: string, eventKey: string | undefined): string {
  const url = parseWebUrl(action, 'action');
  // A lone surrogate would be written as U+FFFD, so two keys that differ only there would name one gather.
  if (eventKey !== undefined && (typeof eventKey !== 'string' || eventKey.length === 0 || eventKey.length > 256 || LONE_SURROGATE.test(eventKey))) {
    throw new TypeError('invalid eventKey');
  }
  const existing = url.searchParams.getAll('event_key');
  const [only] = existing;
  const kept = existing.length === 1 && only && only.length <= 256 ? only : undefined;
  url.searchParams.set('gather', '1');
  url.searchParams.set('event_key', eventKey ?? kept ?? randomUUID());
  return url.toString();
}

function gatherInput(input: CarrierGatherInput | undefined): CarrierGatherInput {
  if (input === undefined) return 'dtmf';
  if (input === 'dtmf' || input === 'speech' || input === 'dtmf speech') return input;
  throw new TypeError('invalid gather input');
}

function wholeNumber(value: number | undefined, field: string, min: number, max = Number.MAX_SAFE_INTEGER): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(max === Number.MAX_SAFE_INTEGER ? `${field} must be a whole number of ${min} or more` : `${field} must be a whole number from ${min} to ${max}`);
  }
  return value;
}

function keyOption(value: string | undefined, pattern: RegExp): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !pattern.test(value)) throw new TypeError('invalid finishOnKey');
  return value;
}

function languageTag(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/.test(value)) throw new TypeError('invalid language');
  return value;
}

/**
 * A `sip:` or `sips:` URI as RFC 3261 writes one: optional user information before `@`, a host (a DNS name, which may
 * end with a dot, an IPv4 address or a bracketed IPv6 address), an optional port, then optional `;` parameters and `?`
 * headers.
 */
const SIP_URI = /^sips?:(?:[^\s@]+@)?(?:\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\.?)(?::\d{1,5})?(?:;[^\s?]*)?(?:\?\S*)?$/i;

/**
 * A dial target: an E.164 number, or a SIP URI with a host and no whitespace, control character or comma (a carrier
 * can read what follows a comma as keys to send once the destination answers).
 */
function dialTarget(to: string): { sip: boolean; value: string } {
  if (typeof to === 'string' && SIP_URI.test(to) && !to.includes(',') && !hasControl(to)) return { sip: true, value: to };
  const number = typeof to === 'string' ? validateE164(to) : null;
  if (number) return { sip: false, value: number };
  throw new TypeError('invalid dial target');
}

/** A caller id: an E.164 number, or a TypeError that never holds the value. */
function callerIdNumber(callerId: string): string {
  const number = typeof callerId === 'string' ? validateE164(callerId) : null;
  if (!number) throw new TypeError('invalid callerId');
  return number;
}

/** Whether a string holds a C0 control, DEL or a C1 control. */
function hasControl(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}
