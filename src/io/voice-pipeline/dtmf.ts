/** One telephone key received by a transport. Treat digits as caller content. */
export interface TransportDtmfEvent {
  /** A single key from `0` through `9`, `*`, `#`, or `A` through `D`. */
  digit: string;
  /** RFC 4733 event code, when available. */
  code?: number;
  /** Key duration in milliseconds, when available. */
  durationMs?: number;
  /** How the key reached the transport. */
  source: 'stream' | 'webhook' | 'room';
}

/** Telephone event codes for the sixteen keys in RFC 4733, Table 3. */
export const DTMF_EVENT_CODES: Readonly<Record<string, number>> = Object.freeze({
  '0': 0,
  '1': 1,
  '2': 2,
  '3': 3,
  '4': 4,
  '5': 5,
  '6': 6,
  '7': 7,
  '8': 8,
  '9': 9,
  '*': 10,
  '#': 11,
  A: 12,
  B: 13,
  C: 14,
  D: 15,
});

/** Returns whether the value is exactly one of the sixteen telephone keys. */
export function isDtmfDigit(value: string): boolean {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(DTMF_EVENT_CODES, value);
}

/**
 * Returns the RFC 4733 event code for one telephone key.
 * @throws {RangeError} If the value is not one of the sixteen keys.
 */
export function dtmfCode(digit: string): number {
  if (!isDtmfDigit(digit)) throw new RangeError('Invalid DTMF digit');
  return DTMF_EVENT_CODES[digit];
}
