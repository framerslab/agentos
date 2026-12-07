/**
 * @fileoverview LiveKit SIP participants: telling a phone caller from other participants, reading the `sip.*`
 * attributes LiveKit SIP sets on it, and mapping the reason it left the room to how its call ended.
 *
 * A SIP caller reaches a room through a LiveKit SIP trunk and a dispatch rule; it is a participant of kind SIP whose
 * attributes carry the call (https://github.com/livekit/protocol/blob/main/livekit/attrs.go). Numbers in those
 * attributes are content: never log them.
 *
 * @module @framers/agentos/io/hearing/livekitSip
 */

/** rtc-node's `ParticipantKind.SIP`. */
export const LIVEKIT_PARTICIPANT_KIND_SIP = 3;

/** The call of a LiveKit SIP participant, read from its `sip.*` attributes. */
export interface SipCallInfo {
  /** `sip.callID`: LiveKit's id for the SIP call. */
  callId?: string;
  /** `sip.callStatus`: `ringing`, `dialing`, `automation`, `active` (the participant is ready) or `hangup`. */
  callStatus?: 'active' | 'automation' | 'dialing' | 'hangup' | 'ringing' | (string & {});
  /** `sip.phoneNumber`: the caller's number on an inbound call, the called number on an outbound one. Content: never log it. */
  phoneNumber?: string;
  /** `sip.trunkPhoneNumber`: the number of the LiveKit SIP trunk. */
  trunkPhoneNumber?: string;
  /** `sip.hostname`: the host name on the far side of LiveKit SIP. */
  hostname?: string;
  /** `sip.trunkID`: the LiveKit SIP trunk the call came through. */
  trunkId?: string;
  /** `sip.ruleID`: the dispatch rule that put an inbound call in the room. */
  ruleId?: string;
  /** The SIP headers mapped to `sip.h.*` attributes, by the name after the prefix. */
  headers: Record<string, string>;
}

/** How a SIP participant's call ended, from the reason it left the room. */
export interface SipEndReason {
  /**
   * The call's end, as a call record's terminal state names it: `hangup-user`, `hangup-bot`, `no-answer`, `busy`,
   * `failed`, or `unknown`.
   */
  endReason: 'hangup-user' | 'hangup-bot' | 'no-answer' | 'busy' | 'failed' | 'unknown';
  /** Who ended it: the phone side (`caller`), the agent's side (`agent`), the network (`system`), or `unknown`. */
  endedBy: 'caller' | 'agent' | 'system' | 'unknown';
}

/**
 * LiveKit's `DisconnectReason` codes (https://github.com/livekit/protocol/blob/main/protobufs/livekit_models.proto) and
 * how a SIP call that left the room for each one ended. Any other code ends the call `unknown`.
 *
 * | Code | `DisconnectReason` | `endReason` | `endedBy` |
 * |---|---|---|---|
 * | 1 | `CLIENT_INITIATED` | `hangup-user` | `caller` |
 * | 4 | `PARTICIPANT_REMOVED` | `hangup-bot` | `agent` |
 * | 5 | `ROOM_DELETED` | `hangup-bot` | `agent` |
 * | 11 | `USER_UNAVAILABLE` | `no-answer` | `caller` |
 * | 12 | `USER_REJECTED` | `busy` | `caller` |
 * | 13 | `SIP_TRUNK_FAILURE` | `failed` | `system` |
 * | 14 | `CONNECTION_TIMEOUT` | `failed` | `system` |
 * | 15 | `MEDIA_FAILURE` | `failed` | `system` |
 */
const SIP_END_REASONS: Readonly<Record<number, SipEndReason>> = {
  1: { endReason: 'hangup-user', endedBy: 'caller' },
  4: { endReason: 'hangup-bot', endedBy: 'agent' },
  5: { endReason: 'hangup-bot', endedBy: 'agent' },
  11: { endReason: 'no-answer', endedBy: 'caller' },
  12: { endReason: 'busy', endedBy: 'caller' },
  13: { endReason: 'failed', endedBy: 'system' },
  14: { endReason: 'failed', endedBy: 'system' },
  15: { endReason: 'failed', endedBy: 'system' },
};

/** The prefix of the attributes LiveKit SIP maps SIP headers to. */
const SIP_HEADER_PREFIX = 'sip.h.';

/**
 * Whether a participant is a LiveKit SIP participant: one of kind SIP.
 *
 * @param participant - The participant (rtc-node's, or one with its `kind`).
 * @returns `true` for kind SIP (3).
 */
export function isSipParticipant(participant: { kind?: number } | undefined): boolean {
  return participant?.kind === LIVEKIT_PARTICIPANT_KIND_SIP;
}

/**
 * Reads the call a SIP participant carries from its attributes. A participant that is not a SIP participant gives empty
 * fields and no headers.
 *
 * @param attributes - The participant's attributes.
 * @returns The call's fields that are set, and its mapped SIP headers.
 */
export function sipCallInfo(attributes: Readonly<Record<string, string>> | undefined): SipCallInfo {
  const read = (name: string): string | undefined => {
    const value = attributes?.[name];
    return typeof value === 'string' && value !== '' ? value : undefined;
  };
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(attributes ?? {})) {
    if (name.startsWith(SIP_HEADER_PREFIX) && name.length > SIP_HEADER_PREFIX.length && typeof value === 'string') {
      // An own property whatever the name: a header named `__proto__` is kept as a header, not set as the prototype.
      Object.defineProperty(headers, name.slice(SIP_HEADER_PREFIX.length), { value, enumerable: true, writable: true, configurable: true });
    }
  }
  const info: SipCallInfo = { headers };
  const fields: Array<[keyof Omit<SipCallInfo, 'headers'>, string]> = [
    ['callId', 'sip.callID'],
    ['callStatus', 'sip.callStatus'],
    ['phoneNumber', 'sip.phoneNumber'],
    ['trunkPhoneNumber', 'sip.trunkPhoneNumber'],
    ['hostname', 'sip.hostname'],
    ['trunkId', 'sip.trunkID'],
    ['ruleId', 'sip.ruleID'],
  ];
  for (const [field, name] of fields) {
    const value = read(name);
    if (value !== undefined) info[field] = value;
  }
  return info;
}

/**
 * How a SIP participant's call ended, from rtc-node's `Participant.disconnectReason` (the table on
 * {@link SIP_END_REASONS}).
 *
 * @param disconnectReason - The reason the participant left the room, or `undefined` when it carries none.
 * @returns The call's end and who ended it; `unknown` for any code outside the table.
 */
export function sipEndReason(disconnectReason: number | undefined): SipEndReason {
  const known = disconnectReason === undefined ? undefined : SIP_END_REASONS[disconnectReason];
  return known ? { ...known } : { endReason: 'unknown', endedBy: 'unknown' };
}
