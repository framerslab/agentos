import { describe, expect, it } from 'vitest';
// @ts-expect-error The tests-only commit precedes the DTMF module.
import { DTMF_EVENT_CODES, dtmfCode, isDtmfDigit } from '../dtmf.js';

describe('RFC 4733 telephone event codes', () => {
  it('maps all sixteen keys to their telephone event numbers', () => {
    const keys = Array.from('0123456789*#ABCD');
    keys.forEach((digit, code) => {
      expect(isDtmfDigit(digit)).toBe(true);
      expect(dtmfCode(digit)).toBe(code);
      expect(DTMF_EVENT_CODES[digit]).toBe(code);
    });
  });

  it.each(['', 'a', '12', ' 1', 'constructor'])('rejects %j as a key', (value) => {
    expect(isDtmfDigit(value)).toBe(false);
    expect(() => dtmfCode(value)).toThrow(RangeError);
  });
});
