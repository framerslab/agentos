/**
 * @fileoverview maxDurationSeconds under fake timers: an answered call still up at its limit ends in the `timeout`
 * state and its carrier is asked to hang up; a call that ends first leaves no timer; a stored call read by another
 * manager keeps the time it has left.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CallManager } from '../CallManager.js';
import type { CallManagerEventType } from '../CallManager.js';
import type { IVoiceCallProvider } from '../IVoiceCallProvider.js';
import { InMemoryTelephonyCallStore } from '../TelephonyCallStore.js';
import { PlivoVoiceProvider, computePlivoV3Signature } from '../providers/plivo.js';
import { TwilioVoiceProvider } from '../providers/twilio.js';
import type { CallRecord, NormalizedCallEvent, VoiceCallConfig } from '../types.js';
import { signedStatus } from './carrier-store.contract.js';

const START = Date.UTC(2026, 11, 5, 9, 0, 0);

beforeEach(() => { vi.useFakeTimers({ now: START }); });

/** Lets the hangup's awaited steps finish without moving the clock. */
async function flush(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}
afterEach(() => { vi.useRealTimers(); });

/** A carrier that dials at once and records hangups; its events are fed to the manager by the test. */
function fakeCarrier() {
  const hangups: string[] = [];
  const provider: IVoiceCallProvider = {
    name: 'fake',
    verifyWebhook: () => ({ valid: true }),
    parseWebhookEvent: () => ({ events: [] }),
    initiateCall: async () => ({ providerCallId: 'fake-call', success: true }),
    hangupCall: async ({ providerCallId }) => { hangups.push(providerCallId); },
  };
  return { provider, hangups };
}

function managerWith(config: Partial<VoiceCallConfig>) {
  const { provider, hangups } = fakeCarrier();
  const manager = new CallManager({ provider: { provider: 'fake' as 'mock' }, ...config });
  manager.registerProvider(provider);
  const types: CallManagerEventType[] = [];
  manager.on((event) => { types.push(event.type); });
  const event = (kind: 'call-answered' | 'call-hangup-user'): void => manager.processNormalizedEvent({ eventId: `${kind}-${Date.now()}`, providerCallId: 'fake-call', timestamp: Date.now(), kind } as NormalizedCallEvent);
  return { manager, hangups, types, event };
}

describe('maxDurationSeconds', () => {
  it('ends a call answered at 0 at 300 seconds, in the timeout state, and asks the carrier to hang up', async () => {
    const { manager, hangups, types, event } = managerWith({ maxDurationSeconds: 300 });
    try {
      const call = await manager.initiateCall({ toNumber: '+15550000002', fromNumber: '+15550000001' });
      event('call-answered');
      expect(manager.getCall(call.callId)?.answeredAt).toBe(START);
      await vi.advanceTimersByTimeAsync(299_999);
      expect(hangups).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await flush();
      expect(hangups).toEqual(['fake-call']);
      expect(manager.getCall(call.callId)).toMatchObject({ state: 'timeout', endedAt: START + 300_000 });
      expect(types.filter((type) => type === 'call:ended')).toHaveLength(1);
    } finally {
      manager.dispose();
    }
  });

  it('leaves no timer for a call that ends first', async () => {
    const { manager, hangups, event } = managerWith({ maxDurationSeconds: 300 });
    try {
      const call = await manager.initiateCall({ toNumber: '+15550000002', fromNumber: '+15550000001' });
      event('call-answered');
      await vi.advanceTimersByTimeAsync(120_000);
      event('call-hangup-user');
      expect(manager.getCall(call.callId)?.state).toBe('hangup-user');
      // Only the manager's own clean-up of the ended record (30 s) is left.
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(300_000);
      expect(hangups).toEqual([]);
    } finally {
      manager.dispose();
    }
  });

  it('keeps a limit longer than one timer can wait, and ends the call when it passes', async () => {
    const thirtyDays = 30 * 24 * 3600;
    const { manager, hangups, event } = managerWith({ maxDurationSeconds: thirtyDays });
    try {
      const call = await manager.initiateCall({ toNumber: '+15550000002', fromNumber: '+15550000001' });
      event('call-answered');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(manager.getCall(call.callId)?.state).toBe('listening');
      await vi.advanceTimersByTimeAsync(thirtyDays * 1000 - 1_001);
      expect(manager.getCall(call.callId)?.state).toBe('listening');
      await vi.advanceTimersByTimeAsync(1);
      await flush();
      expect(manager.getCall(call.callId)?.state).toBe('timeout');
      expect(hangups).toEqual(['fake-call']);
    } finally {
      manager.dispose();
    }
  });

  it("ignores a repeated answered status, as Twilio's answer URL sends after a prompt's redirect", async () => {
    const { manager, types, event } = managerWith({ maxDurationSeconds: 300 });
    try {
      const call = await manager.initiateCall({ toNumber: '+15550000002', fromNumber: '+15550000001' });
      event('call-answered');
      manager.speakText(call.callId, 'One moment');
      await vi.advanceTimersByTimeAsync(10_000);
      event('call-answered');
      expect(types.filter((type) => type === 'call:answered')).toHaveLength(1);
      expect(manager.getCall(call.callId)).toMatchObject({ state: 'speaking', answeredAt: START });
    } finally {
      manager.dispose();
    }
  });

  it('applies a custom limit, and none when maxDurationSeconds is unset', async () => {
    const limited = managerWith({ maxDurationSeconds: 60 });
    const unlimited = managerWith({});
    try {
      const short = await limited.manager.initiateCall({ toNumber: '+15550000002', fromNumber: '+15550000001' });
      const long = await unlimited.manager.initiateCall({ toNumber: '+15550000002', fromNumber: '+15550000001' });
      limited.event('call-answered');
      unlimited.event('call-answered');
      await vi.advanceTimersByTimeAsync(60_000);
      await flush();
      expect(limited.manager.getCall(short.callId)?.state).toBe('timeout');
      expect(limited.hangups).toEqual(['fake-call']);
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(unlimited.manager.getCall(long.callId)?.state).toBe('listening');
      expect(unlimited.hangups).toEqual([]);
    } finally {
      limited.manager.dispose();
      unlimited.manager.dispose();
    }
  });

  it('re-arms a stored call another manager reads for the time it has left', async () => {
    const store = new InMemoryTelephonyCallStore();
    const answeredAt = START - 250_000;
    const stored: CallRecord = {
      callId: 'local', provider: 'twilio', providerCallId: 'remote', direction: 'outbound', mode: 'conversation',
      fromNumber: '+15550000001', toNumber: '+15550000002', state: 'listening', transcript: [], processedEventIds: [],
      createdAt: answeredAt - 5_000, answeredAt,
    };
    await store.withProvider('twilio', (tx) => tx.put(stored));
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('{}'));
    const manager = new CallManager({ provider: { provider: 'mock' }, eventHandling: 'carrier', maxDurationSeconds: 300 });
    manager.registerProvider(new TwilioVoiceProvider({ accountSid: 'account', authToken: 'fixture', protocol: 'carrier', fetchImpl }));
    try {
      // A status callback after a restart: the manager reads the stored call and keeps its limit.
      expect((await manager.processWebhookDurable('twilio', signedStatus('in-progress'), store)).accepted).toBe(true);
      await vi.advanceTimersByTimeAsync(49_999);
      expect(fetchImpl).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
      expect(String(fetchImpl.mock.calls[0]![0])).toContain('/Calls/remote.json');
      expect(await store.withProvider('twilio', (tx) => tx.get('local'))).toMatchObject({ state: 'timeout' });
    } finally {
      manager.dispose();
    }
  });

  it('limits an inbound Plivo call whose answer request arrives with the call already in progress', async () => {
    const url = 'https://example.test/voice/webhook/plivo';
    const fields = { CallUUID: 'pl-limit', From: '15550000003', To: '15550000001', CallStatus: 'in-progress', Direction: 'inbound', Event: 'StartApp' };
    const nonce = 'nonce-limit';
    const context = { method: 'POST', url, body: new URLSearchParams(fields).toString(), headers: { 'x-plivo-signature-v3-nonce': nonce, 'x-plivo-signature-v3': computePlivoV3Signature('POST', url, nonce, 'fixture', fields) } };
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('{}'));
    const manager = new CallManager({ provider: { provider: 'plivo', config: { authId: 'MA', authToken: 'fixture', fromNumber: '+15550000001' } }, inboundPolicy: 'open', eventHandling: 'carrier', maxDurationSeconds: 60 });
    manager.registerProvider(new PlivoVoiceProvider({ authId: 'MA', authToken: 'fixture', protocol: 'carrier', fetchImpl }));
    const store = new InMemoryTelephonyCallStore();
    try {
      const { inbound } = await manager.processWebhookDurable('plivo', context, store);
      expect(manager.getCall(inbound!.callId!)).toMatchObject({ state: 'listening', answeredAt: START });
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
      expect(await store.withProvider('plivo', (tx) => tx.get(inbound!.callId!))).toMatchObject({ state: 'timeout' });
    } finally {
      manager.dispose();
    }
  });
});
