/**
 * @fileoverview Checks of the values a call control command or a call document carries to a carrier: where a call is
 * dialled or transferred, how long it rings, which keys are sent. Each refusal names the value's field and never the
 * value: a destination is a phone number, and keys can be a PIN.
 *
 * @module @framers/agentos/io/channels/telephony/callControlInput
 */

import { isIPv6 } from 'node:net';
import { validateE164 } from './telephony-audio.js';

/** A destination to dial or transfer to: an E.164 number, or a SIP address. */
export interface CallDestination {
  /** Whether it is a `sip:` or `sips:` URI. */
  sip: boolean;
  /** The E.164 number with its spaces, dashes and brackets removed, or the SIP URI as given. */
  value: string;
}

/**
 * A `sip:` or `sips:` URI as RFC 3261 writes one: optional user information before `@`, a host (a DNS name, which may
 * end with a dot, an IPv4 address or a bracketed IPv6 address, whose text is captured for its own check), an optional
 * port, then optional `;` parameters and `?` headers.
 */
const SIP_URI = /^sips?:(?:[^\s@]+@)?(?:\[([0-9A-Fa-f:.]+)\]|[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\.?)(?::\d{1,5})?(?:;[^\s?]*)?(?:\?\S*)?$/i;

/**
 * Reads a dial or transfer destination: an E.164 number (spaces, dashes and brackets are removed), or a `sip:` or
 * `sips:` URI with a host and no whitespace, control character or comma (a comma after a destination is read by some
 * carriers as keys to send once it answers).
 *
 * @throws {TypeError} `invalid dial target` for anything else; the message never holds the value.
 */
export function callDestination(to: string): CallDestination {
  const sip = typeof to === 'string' ? SIP_URI.exec(to) : null;
  // A bracketed host is an IPv6 address, checked as one: `[:::]` has the characters and is none.
  if (sip && (sip[1] === undefined || isIPv6(sip[1])) && !to.includes(',') && !hasControl(to)) return { sip: true, value: to };
  const number = typeof to === 'string' ? validateE164(to) : null;
  if (number) return { sip: false, value: number };
  throw new TypeError('invalid dial target');
}

/**
 * Reads a caller id to present: an E.164 number (spaces, dashes and brackets are removed).
 *
 * @throws {TypeError} `invalid callerId` for anything else; the message never holds the value.
 */
export function callerIdNumber(callerId: string): string {
  const number = typeof callerId === 'string' ? validateE164(callerId) : null;
  if (!number) throw new TypeError('invalid callerId');
  return number;
}

/**
 * Reads keys to send on a call: one or more of `0`-`9`, `*`, `#`, and the letters `pattern` allows besides (a carrier's
 * `A`-`D` keys or its `w`/`W` pauses), at most 64.
 *
 * @throws {TypeError} `invalid digits`; the message never holds the keys.
 */
export function callKeys(digits: string, extra: RegExp): string {
  if (typeof digits !== 'string' || digits.length === 0 || digits.length > 64) throw new TypeError('invalid digits');
  for (const char of digits) {
    if (!/[0-9*#]/.test(char) && !extra.test(char)) throw new TypeError('invalid digits');
  }
  return digits;
}

/**
 * Converts a ringing timeout in milliseconds to the whole seconds a carrier takes, rounding up, within `[min, max]`.
 *
 * @returns `undefined` when no timeout is given.
 * @throws {RangeError} When the seconds fall outside the range.
 */
export function ringingSeconds(ms: number | undefined, min: number, max: number): number | undefined {
  if (ms === undefined) return undefined;
  const seconds = Number.isFinite(ms) ? Math.ceil(ms / 1000) : Number.NaN;
  if (!(seconds >= min && seconds <= max)) throw new RangeError(`ringingTimeoutMs must give ${min} to ${max} seconds`);
  return seconds;
}

/** Whether a string holds a C0 control, DEL or a C1 control. A loop: eslint's no-control-regex refuses them in a pattern. */
export function hasControl(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}
