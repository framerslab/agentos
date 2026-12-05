/**
 * @fileoverview The inbound call policy: which callers a host admits, decided offline from the caller's number.
 *
 * The same evaluator decides a carrier webhook's caller (through `CallManager`) and a LiveKit SIP participant
 * ({@link admitSipParticipant}). Numbers are compared in E.164 after {@link normalizePhoneNumber}; nothing here
 * reaches the network or writes a log line, and a number is never part of a decision's text.
 *
 * @module @framers/agentos/io/channels/telephony/inbound
 */

import type { InboundDecision, InboundPolicyConfig } from './types.js';

/** A decision without the parts only the manager knows (the call id and the carrier's answer). */
export type InboundPolicyDecision = Omit<InboundDecision, 'callId' | 'answerXml'>;

/** rtc-node's `ParticipantKind.SIP`: a phone caller LiveKit SIP brought into the room. */
const PARTICIPANT_KIND_SIP = 3;

/** Calling codes whose national numbers keep their leading 0 in E.164 (ITU-T E.164 assignments: Italy, San Marino, Vatican City). */
const KEEPS_LEADING_ZERO = new Set(['39', '378', '379']);

/** The LiveKit participant attribute that holds a SIP caller's number. */
const SIP_PHONE_NUMBER_ATTRIBUTE = 'sip.phoneNumber';

/**
 * A phone number in E.164 (`+15550000001`), or `null` when the text is not one. Spaces, dots, dashes and parentheses
 * are dropped, a `tel:` prefix and an international `00` prefix are read, and a number without a country code takes
 * `defaultCallingCode` when one is given, its trunk prefix 0 dropped (kept for Italy, San Marino and Vatican City,
 * whose numbers keep it). With calling code `1`, eleven digits starting with 1 (`15550000001`) already hold it. Carrier text such as `anonymous` or `client:name` is `null`.
 *
 * @param raw - The number as written.
 * @param defaultCallingCode - The country calling code (`1`, `44`) for a number written without one.
 * @returns The E.164 number, or `null`.
 */
export function normalizePhoneNumber(raw: string, defaultCallingCode?: string): string | null {
  let text = raw.trim().replace(/^tel:/i, '').replace(/[\s.\-()]/g, '');
  if (text.startsWith('00')) text = `+${text.slice(2)}`;
  if (!text.startsWith('+')) {
    const code = defaultCallingCode?.replace(/^\+/, '');
    if (!code || !/^[1-9]\d{0,2}$/.test(code) || !/^\d+$/.test(text)) return null;
    // A North American number written with its 1 and without the + (`15550000001`) already holds the code.
    if (code === '1' && /^1[2-9]\d{9}$/.test(text)) return `+${text}`;
    // A national trunk prefix 0 is dropped, except where the 0 belongs to the number (Italy, San Marino, Vatican City).
    text = `+${code}${KEEPS_LEADING_ZERO.has(code) ? text : text.replace(/^0+/, '')}`;
  }
  return /^\+[1-9]\d{1,14}$/.test(text) ? text : null;
}

/**
 * Decides one caller under the inbound policy:
 *
 * | Policy | Admits | Refuses |
 * |---|---|---|
 * | `disabled` (the default) | nobody | everyone, as `disabled` |
 * | `allowlist` | a number in `allowedNumbers`, as `allowed` | any other caller, as `not-allowed` |
 * | `pairing` | a number in `paired`, as `paired`; with `pairingCode` set, any other phone number, to pair (`pairing-required`) | without a code, unpaired callers, as `not-allowed` |
 * | `open` | everyone, as `open` | nobody |
 *
 * A caller whose number is not a phone number (`anonymous`) is refused by `allowlist` and `pairing`.
 *
 * @param from - The caller's number as the carrier reported it.
 * @param policy - The policy and its numbers.
 * @param paired - Paired numbers, in E.164.
 * @returns Whether the caller is admitted, and why.
 */
export function evaluateInboundPolicy(
  from: string,
  policy: InboundPolicyConfig,
  paired: ReadonlySet<string>,
): InboundPolicyDecision {
  const mode = policy.policy ?? 'disabled';
  if (mode === 'disabled') return { accept: false, reason: 'disabled' };
  if (mode === 'open') return { accept: true, reason: 'open' };
  const caller = normalizePhoneNumber(from, policy.defaultCallingCode);
  if (!caller) return { accept: false, reason: 'not-allowed' };
  if (mode === 'allowlist') {
    const allowed = (policy.allowedNumbers ?? []).some((number) => normalizePhoneNumber(number, policy.defaultCallingCode) === caller);
    return allowed ? { accept: true, reason: 'allowed' } : { accept: false, reason: 'not-allowed' };
  }
  if (paired.has(caller)) return { accept: true, reason: 'paired' };
  return policy.pairingCode ? { accept: true, reason: 'pairing-required', pairing: 'required' } : { accept: false, reason: 'not-allowed' };
}

/**
 * Decides a LiveKit SIP caller under the same policy, from its `sip.phoneNumber` attribute. LiveKit has already
 * admitted the caller through its inbound trunk and dispatch rule; this applies the host's policy on top. A
 * participant whose kind is given and is not SIP is refused as `not-allowed`.
 *
 * @param participant - The room participant (rtc-node's `RemoteParticipant` fits).
 * @param policy - The policy and its numbers.
 * @param paired - Paired numbers, in E.164.
 * @returns Whether the caller is admitted, and why.
 */
export function admitSipParticipant(
  participant: { kind?: number; attributes: Record<string, string> },
  policy: InboundPolicyConfig,
  paired: ReadonlySet<string>,
): InboundPolicyDecision {
  if (participant.kind !== undefined && participant.kind !== PARTICIPANT_KIND_SIP) return { accept: false, reason: 'not-allowed' };
  return evaluateInboundPolicy(participant.attributes[SIP_PHONE_NUMBER_ATTRIBUTE] ?? '', policy, paired);
}
