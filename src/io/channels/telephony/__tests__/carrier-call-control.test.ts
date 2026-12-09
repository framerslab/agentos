/**
 * @fileoverview The carrier providers' call control, reached the way a phone capability pack reaches it: a capability
 * registered on {@link CallManager} is created for a live call of the real provider, and its context's `control` is the
 * provider. Each command is read off a recording `fetch`: its method, its URL and its body, as the carriers' references
 * show them. Refused input sends nothing, and no error holds a number or a key.
 */

import { describe, expect, it, vi } from 'vitest';
import { CallManager } from '../CallManager.js';
import { TelnyxVoiceProvider } from '../providers/telnyx.js';
import { TwilioVoiceProvider } from '../providers/twilio.js';
import { PlivoVoiceProvider } from '../providers/plivo.js';
import { isCallControl, type ICallControl } from '../ICallControl.js';
import type { CallCapabilityContext, CallCapabilityPayload } from '../capabilities.js';
import type { IVoiceCallProvider } from '../IVoiceCallProvider.js';
import { InMemoryTelephonyCallStore } from '../TelephonyCallStore.js';

/** The tag a Telnyx transfer sets on the leg it dials: `agentos:transfer-leg`, base64. */
const TRANSFER_LEG = Buffer.from('agentos:transfer-leg').toString('base64');

interface RecordedRequest {
  method: string;
  url: string;
  body: string;
}

/** A `fetch` that records each request and answers with `status`. */
function recordingFetch(status = 200) {
  const requests: RecordedRequest[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    requests.push({ method: init?.method ?? 'GET', url: String(input), body: typeof init?.body === 'string' ? init.body : '' });
    return new Response('{}', { status });
  });
  return { requests, fetchImpl };
}

/** A live call of `provider` on a manager holding a capability that hands its context's control to the test. */
async function controlOf(provider: IVoiceCallProvider, providerCallId = 'leg-1') {
  const manager = new CallManager({ provider: { provider: 'mock' }, inboundPolicy: 'open', eventHandling: 'carrier' });
  manager.registerProvider(provider);
  const call = manager.handleInboundCall({ provider: provider.name, providerCallId, fromNumber: '+15550000001', toNumber: '+15550000002' });
  expect(call).not.toBeNull();
  const contexts: CallCapabilityContext[] = [];
  const payload: CallCapabilityPayload = {
    capability: 'call-control-probe',
    package: '@example/call-control-probe',
    create: async (context) => {
      contexts.push(context);
      return context.control;
    },
  };
  manager.registerCapability(payload);
  const control = (await manager.useCapability(call!.callId, 'call-control-probe')) as ICallControl;
  return { manager, control, context: contexts[0]! };
}

/** The error a call throws, so its type and its message can be read. */
async function rejection(run: () => Promise<unknown>): Promise<Error> {
  try {
    await run();
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected the call to reject');
}

describe('carrier call control through a capability context', () => {
  it('gives a capability the Telnyx provider as its control, and sends transfer and keys as Telnyx documents them', async () => {
    const http = recordingFetch();
    const provider = new TelnyxVoiceProvider({ apiKey: 'key', connectionId: 'connection', protocol: 'carrier', fetchImpl: http.fetchImpl });
    const { manager, control, context } = await controlOf(provider, 'v3:leg-1');
    try {
      expect(control).toBe(provider);
      expect(isCallControl(control)).toBe(true);
      expect([...control.capabilities].sort()).toEqual(['answer', 'dtmf', 'record', 'reject', 'transfer']);
      expect(context.providerCallId).toBe('v3:leg-1');

      await control.transferCall!({ providerCallId: context.providerCallId!, to: '+1 (555) 010-0199', mode: 'cold', ringingTimeoutMs: 20_500, callerId: '+15550100100' });
      await control.transferCall!({ providerCallId: context.providerCallId!, to: 'sip:desk@pbx.example.com', mode: 'cold' });
      await control.sendDtmf!({ providerCallId: context.providerCallId!, digits: '12#w3A' });

      expect(http.requests.map(({ method, url, body }) => ({ method, url, body: JSON.parse(body) as unknown }))).toEqual([
        { method: 'POST', url: 'https://api.telnyx.com/v2/calls/v3:leg-1/actions/transfer', body: { to: '+15550100199', from: '+15550100100', timeout_secs: 21, target_leg_client_state: TRANSFER_LEG } },
        { method: 'POST', url: 'https://api.telnyx.com/v2/calls/v3:leg-1/actions/transfer', body: { to: 'sip:desk@pbx.example.com', target_leg_client_state: TRANSFER_LEG } },
        { method: 'POST', url: 'https://api.telnyx.com/v2/calls/v3:leg-1/actions/send_dtmf', body: { digits: '12#w3A' } },
      ]);
    } finally {
      manager.dispose();
    }
  });

  it('gives a capability the Twilio provider as its control, and transfers by updating the call with escaped <Dial> TwiML', async () => {
    const http = recordingFetch();
    const provider = new TwilioVoiceProvider({ accountSid: 'account', authToken: 'token', protocol: 'carrier', fetchImpl: http.fetchImpl });
    const { manager, control, context } = await controlOf(provider);
    try {
      expect(control).toBe(provider);
      expect([...control.capabilities].sort()).toEqual(['record', 'transfer']);

      await control.transferCall!({ providerCallId: context.providerCallId!, to: '+15550100199', mode: 'cold', ringingTimeoutMs: 30_000, callerId: '+15550100100', playDialtone: true });
      await control.transferCall!({ providerCallId: context.providerCallId!, to: 'sip:desk@pbx.example.com?x-team=a&b', mode: 'cold' });

      expect(http.requests.map(({ method, url }) => ({ method, url }))).toEqual([
        { method: 'POST', url: 'https://api.twilio.com/2010-04-01/Accounts/account/Calls/leg-1.json' },
        { method: 'POST', url: 'https://api.twilio.com/2010-04-01/Accounts/account/Calls/leg-1.json' },
      ]);
      expect(http.requests.map(({ body }) => new URLSearchParams(body).get('Twiml'))).toEqual([
        '<Response><Dial callerId="+15550100100" timeout="30"><Number>+15550100199</Number></Dial></Response>',
        '<Response><Dial><Sip>sip:desk@pbx.example.com?x-team=a&amp;b</Sip></Dial></Response>',
      ]);
    } finally {
      manager.dispose();
    }
  });

  it('gives a capability the Plivo provider as its control, and sends keys on the first leg', async () => {
    const http = recordingFetch();
    const provider = new PlivoVoiceProvider({ authId: 'account', authToken: 'token', protocol: 'carrier', fetchImpl: http.fetchImpl });
    const { manager, control, context } = await controlOf(provider);
    try {
      expect(control).toBe(provider);
      expect([...control.capabilities].sort()).toEqual(['dtmf', 'record']);

      await control.sendDtmf!({ providerCallId: context.providerCallId!, digits: '1234#W' });

      expect(http.requests.map(({ method, url, body }) => ({ method, url, body: JSON.parse(body) as unknown }))).toEqual([
        { method: 'POST', url: 'https://api.plivo.com/v1/Account/account/Call/leg-1/DTMF/', body: { digits: '1234#W', leg: 'aleg' } },
      ]);
    } finally {
      manager.dispose();
    }
  });

  it('refuses unusable input before any request, with errors that hold no number and no key', async () => {
    const http = recordingFetch();
    const telnyx = new TelnyxVoiceProvider({ apiKey: 'key', connectionId: 'connection', protocol: 'carrier', fetchImpl: http.fetchImpl });
    const twilio = new TwilioVoiceProvider({ accountSid: 'account', authToken: 'token', protocol: 'carrier', fetchImpl: http.fetchImpl });
    const plivo = new PlivoVoiceProvider({ authId: 'account', authToken: 'token', protocol: 'carrier', fetchImpl: http.fetchImpl });
    const transfer = { providerCallId: 'leg-1', to: '+15550100199', mode: 'cold' as const };
    const refusals: Array<[string, () => Promise<unknown>, ErrorConstructor]> = [
      ['a warm transfer', () => telnyx.transferCall({ ...transfer, mode: 'warm' as never }), TypeError],
      ['a number without its country code', () => telnyx.transferCall({ ...transfer, to: '5550100199' }), TypeError],
      ['keys after a comma in a SIP address', () => telnyx.transferCall({ ...transfer, to: 'sip:desk@pbx.example.com,5550100199' }), TypeError],
      ['a SIP caller id', () => telnyx.transferCall({ ...transfer, callerId: 'sip:desk@pbx.example.com' }), TypeError],
      ['4 seconds of ringing', () => telnyx.transferCall({ ...transfer, ringingTimeoutMs: 4_000 }), RangeError],
      ['601 seconds of ringing', () => twilio.transferCall({ ...transfer, ringingTimeoutMs: 600_001 }), RangeError],
      ['a Twilio number without its country code', () => twilio.transferCall({ ...transfer, to: '5550100199' }), TypeError],
      ['no keys', () => telnyx.sendDtmf({ providerCallId: 'leg-1', digits: '' }), TypeError],
      ['a letter Telnyx does not send', () => telnyx.sendDtmf({ providerCallId: 'leg-1', digits: '55501x' }), TypeError],
      ['a letter key on Plivo', () => plivo.sendDtmf({ providerCallId: 'leg-1', digits: '5550A' }), TypeError],
      ['65 keys', () => plivo.sendDtmf({ providerCallId: 'leg-1', digits: '5'.repeat(65) }), TypeError],
    ];
    for (const [name, run, type] of refusals) {
      const error = await rejection(run);
      expect(error, name).toBeInstanceOf(type);
      expect(error.message, name).not.toMatch(/555/);
    }
    expect(http.fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects a refused command with the carrier status and no number or key', async () => {
    const http = recordingFetch(422);
    const telnyx = new TelnyxVoiceProvider({ apiKey: 'key', connectionId: 'connection', protocol: 'carrier', fetchImpl: http.fetchImpl });
    const plivo = new PlivoVoiceProvider({ authId: 'account', authToken: 'token', protocol: 'carrier', fetchImpl: http.fetchImpl });
    const twilio = new TwilioVoiceProvider({ accountSid: 'account', authToken: 'token', protocol: 'carrier', fetchImpl: http.fetchImpl });
    for (const run of [
      () => telnyx.transferCall({ providerCallId: 'leg-1', to: '+15550100199', mode: 'cold' }),
      () => telnyx.sendDtmf({ providerCallId: 'leg-1', digits: '5550' }),
      () => twilio.transferCall({ providerCallId: 'leg-1', to: '+15550100199', mode: 'cold' }),
      () => plivo.sendDtmf({ providerCallId: 'leg-1', digits: '5550' }),
    ]) {
      const error = await rejection(run);
      expect(error.message).toMatch(/422/);
      expect(error.message).not.toMatch(/555/);
    }
    expect(http.fetchImpl).toHaveBeenCalledTimes(4);
  });

  it("acknowledges the webhooks of a Telnyx transfer's destination leg on a durable manager, and reports nothing of them", async () => {
    const provider = new TelnyxVoiceProvider({ apiKey: 'key', connectionId: 'connection', protocol: 'carrier', allowUnverifiedWebhooks: true, fetchImpl: recordingFetch().fetchImpl });
    const manager = new CallManager({ provider: { provider: 'mock' }, inboundPolicy: 'open', eventHandling: 'carrier' });
    manager.registerProvider(provider);
    const store = new InMemoryTelephonyCallStore();
    const events: unknown[] = [];
    manager.on((event) => {
      events.push(event);
    });
    const webhook = (clientState?: string) => ({
      method: 'POST',
      url: 'https://example.test/telnyx',
      headers: {},
      body: JSON.stringify({
        data: {
          id: `evt-${clientState ? 'tagged' : 'plain'}`,
          event_type: 'call.hangup',
          occurred_at: '2026-12-07T21:00:00Z',
          payload: { call_control_id: 'v3:leg-b', hangup_cause: 'timeout', ...(clientState ? { client_state: clientState } : {}) },
        },
      }),
    });
    try {
      // The destination did not answer: Telnyx reports the new leg's hangup, tagged as the transfer set it.
      await expect(manager.processWebhookDurable('telnyx', webhook(TRANSFER_LEG), store)).resolves.toMatchObject({ accepted: true, applied: 0 });
      expect(events).toEqual([]);
      // Untagged, the same leg is an unknown call, refused so Telnyx delivers it again.
      await expect(manager.processWebhookDurable('telnyx', webhook(), store)).rejects.toThrow('unknown carrier call');
    } finally {
      manager.dispose();
    }
  });

  it('refuses a transfer to a SIP address whose bracketed host is no IPv6 address, before any request and without the address', async () => {
    const http = recordingFetch();
    const telnyx = new TelnyxVoiceProvider({ apiKey: 'key', connectionId: 'connection', protocol: 'carrier', fetchImpl: http.fetchImpl });
    const error = await rejection(() => telnyx.transferCall({ providerCallId: 'leg-1', to: 'sip:desk@[:::]', mode: 'cold' }));
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).not.toContain(':::');
    await telnyx.transferCall({ providerCallId: 'leg-1', to: 'sip:desk@[2001:db8::1]:5061', mode: 'cold' });
    expect(http.requests.map(({ body }) => (JSON.parse(body) as { to: string }).to)).toEqual(['sip:desk@[2001:db8::1]:5061']);
  });

  it('refuses keys on a Plivo call that has no leg yet, before any request', async () => {
    const http = recordingFetch();
    const plivo = new PlivoVoiceProvider({ authId: 'account', authToken: 'token', protocol: 'carrier', fetchImpl: http.fetchImpl });
    await expect(plivo.sendDtmf({ providerCallId: 'request:7d1f', digits: '1' })).rejects.toThrow(/no live leg/);
    expect(http.fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses a busy caller with USER_BUSY, and names answer and reject on Telnyx only in the carrier profile', async () => {
    const http = recordingFetch();
    const carrier = new TelnyxVoiceProvider({ apiKey: 'key', connectionId: 'connection', protocol: 'carrier', fetchImpl: http.fetchImpl });
    await carrier.rejectCall({ providerCallId: 'leg-1', reason: 'busy' });
    await carrier.rejectCall({ providerCallId: 'leg-2' });
    expect(http.requests.map(({ url, body }) => ({ url, cause: (JSON.parse(body) as { cause: string }).cause }))).toEqual([
      { url: 'https://api.telnyx.com/v2/calls/leg-1/actions/reject', cause: 'USER_BUSY' },
      { url: 'https://api.telnyx.com/v2/calls/leg-2/actions/reject', cause: 'CALL_REJECTED' },
    ]);

    const legacyHttp = recordingFetch();
    const legacy = new TelnyxVoiceProvider({ apiKey: 'key', connectionId: 'connection', fetchImpl: legacyHttp.fetchImpl });
    expect([...legacy.capabilities].sort()).toEqual(['dtmf', 'record', 'transfer']);
    await legacy.rejectCall({ providerCallId: 'leg-1', reason: 'busy' });
    expect(legacyHttp.fetchImpl).not.toHaveBeenCalled();
    await legacy.sendDtmf({ providerCallId: 'leg-1', digits: '1' });
    expect(legacyHttp.requests.map(({ url }) => url)).toEqual(['https://api.telnyx.com/v2/calls/leg-1/actions/send_dtmf']);
  });
});
