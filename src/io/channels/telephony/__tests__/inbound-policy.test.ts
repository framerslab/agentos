/**
 * @fileoverview The inbound policy decided offline: number normalization, the policy matrix, LiveKit SIP callers,
 * and the pairing stores (in memory and on SQLite through the storage adapter).
 */

import { resolveStorageAdapter } from '@framers/sql-storage-adapter';
import { describe, expect, it } from 'vitest';

import { admitSipParticipant, evaluateInboundPolicy, normalizePhoneNumber } from '../inbound.js';
import { InMemoryPairingStore, SqlPairingStore, pairingStoreDdl } from '../PairingStore.js';
import type { IPairingStore, InboundPolicy, InboundPolicyConfig } from '../types.js';

const ALLOWED = '+15550000001';
const UNKNOWN = '+15550000009';

describe('normalizePhoneNumber', () => {
  it.each([
    ['+15550000001', undefined, '+15550000001'],
    ['+1 (555) 000-0001', undefined, '+15550000001'],
    ['+1.555.000.0001', undefined, '+15550000001'],
    ['tel:+15550000001', undefined, '+15550000001'],
    ['0015550000001', undefined, '+15550000001'],
    ['(555) 000-0001', '1', '+15550000001'],
    ['020 7946 0000', '44', '+442079460000'],
    ['02 12345678', '39', '+390212345678'],
    ['15550000001', '1', '+15550000001'],
    ['1 (555) 000-0001', '1', '+15550000001'],
    ['(555) 000-0001', undefined, null],
    ['anonymous', '1', null],
    ['client:agent', undefined, null],
    ['+0123', undefined, null],
    ['', undefined, null],
  ])('reads %j with calling code %j as %j', (raw, code, expected) => {
    expect(normalizePhoneNumber(raw, code)).toBe(expected);
  });
});

describe('evaluateInboundPolicy', () => {
  const callers = {
    allowed: ALLOWED,
    'allowed, written differently': '+1 (555) 000-0001',
    'allowed, without its country code': '(555) 000-0001',
    unknown: UNKNOWN,
    unparseable: 'anonymous',
  } as const;
  type Caller = keyof typeof callers;
  const base = { allowedNumbers: ['+1 555 000 0001'], defaultCallingCode: '1' };

  const matrix: Record<InboundPolicy, Record<Caller, string>> = {
    disabled: { allowed: 'refused:disabled', 'allowed, written differently': 'refused:disabled', 'allowed, without its country code': 'refused:disabled', unknown: 'refused:disabled', unparseable: 'refused:disabled' },
    allowlist: { allowed: 'admitted:allowed', 'allowed, written differently': 'admitted:allowed', 'allowed, without its country code': 'admitted:allowed', unknown: 'refused:not-allowed', unparseable: 'refused:not-allowed' },
    pairing: { allowed: 'admitted:paired', 'allowed, written differently': 'admitted:paired', 'allowed, without its country code': 'admitted:paired', unknown: 'admitted:pairing-required', unparseable: 'refused:not-allowed' },
    open: { allowed: 'admitted:open', 'allowed, written differently': 'admitted:open', 'allowed, without its country code': 'admitted:open', unknown: 'admitted:open', unparseable: 'admitted:open' },
  };

  for (const [policy, row] of Object.entries(matrix) as Array<[InboundPolicy, Record<Caller, string>]>) {
    for (const [caller, expected] of Object.entries(row) as Array<[Caller, string]>) {
      it(`${policy} decides the ${caller} caller: ${expected}`, () => {
        // Under `pairing` the allowed number is the paired one and a pairing code is configured.
        const config: InboundPolicyConfig = { ...base, policy, pairingCode: 'configured' };
        const decision = evaluateInboundPolicy(callers[caller], config, new Set([ALLOWED]));
        expect(`${decision.accept ? 'admitted' : 'refused'}:${decision.reason}`).toBe(expected);
        expect(decision.pairing).toBe(expected === 'admitted:pairing-required' ? 'required' : undefined);
      });
    }
  }

  it('refuses an unpaired caller under pairing when no pairing code is configured', () => {
    expect(evaluateInboundPolicy(UNKNOWN, { policy: 'pairing' }, new Set([ALLOWED]))).toEqual({ accept: false, reason: 'not-allowed' });
  });

  it('defaults to disabled', () => {
    expect(evaluateInboundPolicy(ALLOWED, {}, new Set([ALLOWED]))).toEqual({ accept: false, reason: 'disabled' });
  });

  it('keeps every number out of the decision', () => {
    for (const policy of ['disabled', 'allowlist', 'pairing', 'open'] as const) {
      const text = JSON.stringify(evaluateInboundPolicy(UNKNOWN, { ...base, policy, pairingCode: 'configured' }, new Set()));
      expect(text).not.toContain('555');
    }
  });
});

describe('admitSipParticipant', () => {
  const policy: InboundPolicyConfig = { policy: 'allowlist', allowedNumbers: [ALLOWED] };

  it('decides a LiveKit SIP caller by its sip.phoneNumber attribute', () => {
    expect(admitSipParticipant({ kind: 3, attributes: { 'sip.phoneNumber': ALLOWED } }, policy, new Set())).toEqual({ accept: true, reason: 'allowed' });
    expect(admitSipParticipant({ kind: 3, attributes: { 'sip.phoneNumber': UNKNOWN } }, policy, new Set())).toEqual({ accept: false, reason: 'not-allowed' });
    expect(admitSipParticipant({ kind: 3, attributes: {} }, policy, new Set())).toEqual({ accept: false, reason: 'not-allowed' });
  });

  it('applies pairing to a SIP caller', () => {
    const pairing: InboundPolicyConfig = { policy: 'pairing', pairingCode: 'configured' };
    expect(admitSipParticipant({ kind: 3, attributes: { 'sip.phoneNumber': ALLOWED } }, pairing, new Set([ALLOWED]))).toEqual({ accept: true, reason: 'paired' });
    expect(admitSipParticipant({ attributes: { 'sip.phoneNumber': UNKNOWN } }, pairing, new Set([ALLOWED]))).toEqual({ accept: true, reason: 'pairing-required', pairing: 'required' });
  });

  it('refuses a participant of another kind, whatever its attributes say', () => {
    for (const kind of [0, 1, 2, 4]) {
      expect(admitSipParticipant({ kind, attributes: { 'sip.phoneNumber': ALLOWED } }, { policy: 'open' }, new Set())).toEqual({ accept: false, reason: 'not-allowed' });
    }
  });
});

function pairingStoreContract(name: string, open: () => Promise<{ store: IPairingStore; close(): Promise<void> }>): void {
  describe(name, () => {
    it('pairs, finds and unpairs numbers; pairing twice keeps one', async () => {
      const { store, close } = await open();
      try {
        expect(await store.has(ALLOWED)).toBe(false);
        await store.add(ALLOWED);
        await store.add(ALLOWED);
        expect(await store.has(ALLOWED)).toBe(true);
        expect(await store.has(UNKNOWN)).toBe(false);
        await store.remove(ALLOWED);
        expect(await store.has(ALLOWED)).toBe(false);
      } finally {
        await close();
      }
    });

    it('holds E.164 numbers only', async () => {
      const { store, close } = await open();
      try {
        await expect(store.add('(555) 000-0001')).rejects.toThrow('E.164');
        await expect(store.add('anonymous')).rejects.toThrow('E.164');
      } finally {
        await close();
      }
    });
  });
}

pairingStoreContract('InMemoryPairingStore', async () => ({ store: new InMemoryPairingStore(), close: async () => {} }));

pairingStoreContract('SqlPairingStore on SQLite', async () => {
  const db = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3'] });
  await db.exec(pairingStoreDdl('fixture'));
  return { store: new SqlPairingStore(db, 'fixture'), close: () => db.close() };
});

describe('pairing stores', () => {
  it('seeds the in-memory store and refuses a table prefix that is not an identifier', () => {
    expect(() => new InMemoryPairingStore(['5550000001'])).toThrow('E.164');
    expect(() => pairingStoreDdl('bad-prefix;')).toThrow('invalid pairing table prefix');
  });
});
