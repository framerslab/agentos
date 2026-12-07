/**
 * LiveKit SIP participants: the kind check, the call read from the `sip.*` attributes LiveKit SIP sets (the attribute
 * names of livekit/protocol's attrs.go), and each `DisconnectReason` code (livekit/protocol's livekit_models.proto)
 * mapped to how the call ended.
 */
import { describe, expect, it } from 'vitest';
import { isSipParticipant, sipCallInfo, sipEndReason } from '../livekit.js';

describe('LiveKit SIP participants', () => {
  it('tells a SIP participant (kind 3) from the others', () => {
    expect(isSipParticipant({ kind: 3 })).toBe(true);
    for (const kind of [0, 1, 2, 4]) expect(isSipParticipant({ kind })).toBe(false);
    expect(isSipParticipant({})).toBe(false);
    expect(isSipParticipant(undefined)).toBe(false);
  });

  it("reads a SIP caller's call and its mapped headers, and nothing from a standard participant", () => {
    expect(
      sipCallInfo({
        'sip.callID': 'SCL_00000000000000000000',
        'sip.callStatus': 'active',
        'sip.phoneNumber': '+15550000002',
        'sip.trunkPhoneNumber': '+15550000001',
        'sip.hostname': 'sip.example.com',
        'sip.trunkID': 'ST_000000000000',
        'sip.ruleID': 'SDR_000000000000',
        'sip.h.x-tenant': 'demo',
        'sip.h.': 'no name',
        'lk.sip.inviteTime': '1796600000000',
        role: 'caller',
      })
    ).toEqual({
      callId: 'SCL_00000000000000000000',
      callStatus: 'active',
      phoneNumber: '+15550000002',
      trunkPhoneNumber: '+15550000001',
      hostname: 'sip.example.com',
      trunkId: 'ST_000000000000',
      ruleId: 'SDR_000000000000',
      headers: { 'x-tenant': 'demo' },
    });
    expect(sipCallInfo({ role: 'agent' })).toEqual({ headers: {} });
    expect(sipCallInfo(undefined)).toEqual({ headers: {} });
    // An empty attribute is no value.
    expect(sipCallInfo({ 'sip.callStatus': '' })).toEqual({ headers: {} });
    // A header of any name is kept as its own entry.
    const odd = sipCallInfo(JSON.parse('{"sip.h.__proto__":"kept","sip.h.constructor":"also"}'));
    expect(Object.keys(odd.headers)).toEqual(['__proto__', 'constructor']);
    expect(Object.getOwnPropertyDescriptor(odd.headers, '__proto__')?.value).toBe('kept');
    expect(Object.getPrototypeOf(odd.headers)).toBe(Object.prototype);
  });

  it('maps each disconnect reason of the table to the call end, and any other to unknown', () => {
    const table: Array<[number, string, string]> = [
      [1, 'hangup-user', 'caller'],
      [4, 'hangup-bot', 'agent'],
      [5, 'hangup-bot', 'agent'],
      [11, 'no-answer', 'caller'],
      [12, 'busy', 'caller'],
      [13, 'failed', 'system'],
      [14, 'failed', 'system'],
      [15, 'failed', 'system'],
    ];
    for (const [code, endReason, endedBy] of table) expect(sipEndReason(code)).toEqual({ endReason, endedBy });
    for (const code of [0, 2, 3, 6, 10, 16, -1, undefined]) expect(sipEndReason(code)).toEqual({ endReason: 'unknown', endedBy: 'unknown' });
  });
});
