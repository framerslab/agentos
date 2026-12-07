/**
 * @fileoverview The mock carrier: its events reach the call manager, it simulates inbound calls, key presses,
 * gathers, transcripts and hangups, and a completed call's duration counts from its answer.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import { CallManager } from '../CallManager.js';
import type { CallManagerEvent } from '../CallManager.js';
import { MockVoiceProvider } from '../providers/mock.js';
import type { NormalizedCallEvent } from '../types.js';

const CALLER = '+15550000002';
const OUR_NUMBER = '+15550000001';

function wired(config: ConstructorParameters<typeof CallManager>[0] = { provider: { provider: 'mock' }, inboundPolicy: 'open' }) {
  const manager = new CallManager(config);
  const provider = new MockVoiceProvider();
  manager.registerProvider(provider);
  provider.onEvent((event) => manager.processNormalizedEvent(event));
  const events: CallManagerEvent[] = [];
  manager.on((event) => { events.push(event); });
  return { manager, provider, events };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('MockVoiceProvider', () => {
  it('admits an inbound call from its webhook and delivers key presses, a gather, a transcript and the caller hangup to the manager', async () => {
    const { manager, provider, events } = wired();
    try {
      const { providerCallId, webhook } = provider.receiveCall({ from: CALLER, to: OUR_NUMBER });
      const decision = await manager.processWebhook('mock', webhook).inbound;
      expect(decision).toMatchObject({ accept: true, reason: 'open' });
      await vi.waitFor(() => expect(manager.getCall(decision!.callId!)?.state).toBe('listening'));

      provider.pressKey(providerCallId, '1');
      provider.pressKey(providerCallId, '#');
      provider.completeGather(providerCallId, { input: 'dtmf', digits: '42' });
      provider.transcribe(providerCallId, 'billing please');
      provider.callerHangup(providerCallId);

      expect(events.map((event) => event.type)).toEqual([
        'call:ringing', 'call:answered', 'call:active', 'call:listening',
        'call:dtmf', 'call:dtmf', 'call:gather', 'call:transcript', 'call:ended',
      ]);
      expect(events.filter((event) => event.type === 'call:dtmf').map((event) => (event.data as { digit: string }).digit)).toEqual(['1', '#']);
      expect(events.find((event) => event.type === 'call:gather')?.data).toEqual({ input: 'dtmf', digits: '42' });
      expect(manager.getCall(decision!.callId!)).toMatchObject({ state: 'hangup-user', direction: 'inbound', fromNumber: CALLER, inputs: 1 });
    } finally {
      manager.dispose();
    }
  });

  it('reports a three-second call as lasting three seconds', async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 5) });
    const provider = new MockVoiceProvider();
    const events: NormalizedCallEvent[] = [];
    provider.onEvent((event) => { events.push(event); });
    const { providerCallId } = await provider.initiateCall({ callId: 'local', fromNumber: OUR_NUMBER, toNumber: CALLER, mode: 'conversation', webhookUrl: 'https://example.test' });
    await vi.advanceTimersByTimeAsync(300);
    expect(events.map((event) => event.kind)).toEqual(['call-ringing', 'call-answered']);
    await vi.advanceTimersByTimeAsync(3000);
    await provider.hangupCall({ providerCallId });
    expect(events.at(-1)).toMatchObject({ kind: 'call-completed', duration: 3 });
  });

  it('places an outbound call that rings, answers and ends on the agent hangup', async () => {
    const { manager, events } = wired();
    try {
      const call = await manager.initiateCall({ toNumber: CALLER, providerName: 'mock' });
      await vi.waitFor(() => expect(manager.getCall(call.callId)?.state).toBe('listening'));
      await manager.hangupCall(call.callId);
      expect(manager.getCall(call.callId)?.state).toBe('hangup-bot');
      expect(events.map((event) => event.type)).toEqual(['call:initiated', 'call:ringing', 'call:answered', 'call:active', 'call:listening', 'call:ended']);
    } finally {
      manager.dispose();
    }
  });

  it('runs the example in its documentation', async () => {
    const manager = new CallManager({ provider: { provider: 'mock' }, inboundPolicy: 'open' });
    const provider = new MockVoiceProvider();
    manager.registerProvider(provider);
    provider.onEvent((event) => manager.processNormalizedEvent(event));
    try {
      const { providerCallId, webhook } = provider.receiveCall({ from: '+15550000002', to: '+15550000001' });
      const decision = await manager.processWebhook('mock', webhook).inbound;
      provider.pressKey(providerCallId, '1');
      expect(decision?.accept).toBe(true);
    } finally {
      manager.dispose();
    }
  });

  it('reads nothing from a webhook that is not its own JSON events', () => {
    const provider = new MockVoiceProvider();
    const parse = (body: string) => provider.parseWebhookEvent({ method: 'POST', url: 'https://mock.invalid', headers: {}, body }).events;
    expect(parse('not json')).toEqual([]);
    expect(parse(JSON.stringify({ events: [{ kind: 'unknown', providerCallId: 'x', eventId: 'e' }, { kind: 'call-ringing', eventId: 'e' }] }))).toEqual([]);
  });
});
