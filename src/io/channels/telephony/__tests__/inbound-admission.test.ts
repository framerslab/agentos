/**
 * @fileoverview Inbound calls admitted from signed carrier webhooks under the inbound policy.
 *
 * Each test drives a {@link CallManager} with a real provider over a webhook signed the way the carrier signs it
 * (Twilio HMAC-SHA1, Telnyx Ed25519, Plivo V3), through `processWebhookDurable` with a store or `processWebhook` in
 * process, and reads the decision, the stored call and the commands the provider sends. The request fields follow
 * each carrier's inbound request reference: Twilio's voice request (`Direction=inbound`, `CallStatus=ringing`,
 * https://www.twilio.com/docs/voice/twiml), Telnyx's `call.initiated` (`direction: incoming`,
 * https://developers.telnyx.com/api-reference/callbacks/call-initiated) and Plivo's answer request (`Direction`,
 * numbers with their country code, https://www.plivo.com/docs/voice/xml/overview).
 *
 * No network I/O is performed: each provider's fetch is a mock.
 */

import { createHmac, generateKeyPairSync, sign } from 'node:crypto';
import { resolveStorageAdapter } from '@framers/sql-storage-adapter';
import { describe, expect, it, vi } from 'vitest';

import { resetLoggerFactory, setLoggerFactory } from '../../../../core/logging/loggerFactory.js';
import type { ILogger } from '../../../../core/logging/ILogger.js';
import { CallManager } from '../CallManager.js';
import type { CallManagerEventType } from '../CallManager.js';
import { InMemoryPairingStore, SqlPairingStore, pairingStoreDdl } from '../PairingStore.js';
import { InMemoryTelephonyCallStore } from '../TelephonyCallStore.js';
import { PlivoVoiceProvider, computePlivoV3Signature } from '../providers/plivo.js';
import { TelnyxVoiceProvider } from '../providers/telnyx.js';
import { TwilioVoiceProvider } from '../providers/twilio.js';
import { plivoRejectXml, plivoStreamXml, twilioRejectTwiml } from '../twiml.js';
import type { CallRecord, IPairingStore, ITelephonyCallStore, VoiceCallConfig, WebhookContext } from '../types.js';


const CALLER = '+15550000003';
const OTHER_CALLER = '+15550000004';
const OUR_NUMBER = '+15550000001';
const STREAM_URL = 'wss://example.test/voice/media-stream';
const PAIRING_CODE = '24680';

/** Base manager config: streaming on, so admitted calls get a media stream URL. */
function managerConfig(provider: VoiceCallConfig['provider'], config: Partial<VoiceCallConfig>): VoiceCallConfig {
  return { provider, webhookBaseUrl: 'https://example.test', streaming: { enabled: true }, eventHandling: 'carrier', ...config };
}

function eventTypes(manager: CallManager): CallManagerEventType[] {
  const types: CallManagerEventType[] = [];
  manager.on((event) => { types.push(event.type); });
  return types;
}

// ── Twilio ───────────────────────────────────────────────────────────────────

const TWILIO_TOKEN = 'twilio-fixture-token';

/** A Twilio request signed with HMAC-SHA1 over the URL and the sorted fields. */
function twilioRequest(fields: Record<string, string>): WebhookContext {
  const url = 'https://example.test/voice/webhook/twilio';
  const body = new URLSearchParams(fields).toString();
  const params = new URLSearchParams(body);
  let signed = url;
  for (const key of [...params.keys()].sort()) signed += key + params.get(key);
  return { method: 'POST', url, body, headers: { 'x-twilio-signature': createHmac('sha1', TWILIO_TOKEN).update(signed).digest('base64') } };
}

/** Twilio's voice request for a call to the host's number. */
const twilioInbound = (callSid: string, from = CALLER): WebhookContext => twilioRequest({
  CallSid: callSid, AccountSid: 'ACfixture', From: from, To: OUR_NUMBER, CallStatus: 'ringing', Direction: 'inbound', ApiVersion: '2010-04-01',
});

function twilioManager(config: Partial<VoiceCallConfig>, protocol: 'carrier' | 'legacy' = 'carrier'): CallManager {
  const manager = new CallManager(managerConfig({ provider: 'twilio', config: { accountSid: 'ACfixture', authToken: TWILIO_TOKEN, fromNumber: OUR_NUMBER } }, config));
  manager.registerProvider(new TwilioVoiceProvider({ accountSid: 'ACfixture', authToken: TWILIO_TOKEN, protocol, fetchImpl: vi.fn<typeof fetch>() }));
  return manager;
}

describe('Twilio inbound calls', () => {
  it('admits an allowed caller, stores one ringing call, answers with the stream TwiML, and keeps one call on redelivery', async () => {
    const manager = twilioManager({ inboundPolicy: 'allowlist', allowedNumbers: ['+1 (555) 000-0003'] });
    const store = new InMemoryTelephonyCallStore();
    const types = eventTypes(manager);
    try {
      const first = await manager.processWebhookDurable('twilio', twilioInbound('CA-in-1'), store);
      expect(first).toMatchObject({ accepted: true, applied: 1, inbound: { accept: true, reason: 'allowed', callId: expect.any(String) } });
      const callId = first.inbound!.callId!;
      expect(first.inbound!.answerXml).toBe(`<?xml version="1.0" encoding="UTF-8"?>\n<Response><Connect><Stream url="${STREAM_URL}"><Parameter name="token" value="${callId}" /></Stream></Connect></Response>`);
      expect(await store.withProvider('twilio', (tx) => tx.find('CA-in-1'))).toMatchObject({
        callId, direction: 'inbound', state: 'listening', mode: 'conversation', fromNumber: CALLER, toNumber: OUR_NUMBER, admission: { reason: 'allowed' }, answeredAt: expect.any(Number),
      });

      const again = await manager.processWebhookDurable('twilio', twilioInbound('CA-in-1'), store);
      expect(again).toMatchObject({ accepted: true, applied: 0, inbound: { accept: true, reason: 'allowed', callId } });
      expect(types.filter((type) => type === 'call:ringing')).toHaveLength(1);
      expect(types.filter((type) => type === 'call:answered')).toHaveLength(1);
      expect(manager.getActiveCalls().map((call) => call.callId)).toEqual([callId]);
    } finally {
      manager.dispose();
    }
  });

  it('refuses a caller off the allowlist with <Reject/> and stores nothing', async () => {
    const manager = twilioManager({ inboundPolicy: 'allowlist', allowedNumbers: [OTHER_CALLER] });
    const store = new InMemoryTelephonyCallStore();
    try {
      const result = await manager.processWebhookDurable('twilio', twilioInbound('CA-in-2'), store);
      expect(result).toEqual({ accepted: true, applied: 0, inbound: { accept: false, reason: 'not-allowed', answerXml: twilioRejectTwiml() } });
      expect(await store.withProvider('twilio', (tx) => tx.find('CA-in-2'))).toBeUndefined();
      expect(manager.getActiveCalls()).toEqual([]);
    } finally {
      manager.dispose();
    }
  });

  it('refuses every caller under the default policy', async () => {
    const manager = twilioManager({});
    try {
      const decision = await manager.processWebhook('twilio', twilioInbound('CA-in-3')).inbound;
      expect(decision).toEqual({ accept: false, reason: 'disabled', answerXml: twilioRejectTwiml() });
      expect(manager.getActiveCalls()).toEqual([]);
    } finally {
      manager.dispose();
    }
  });

  it('changes nothing for a request whose signature does not verify', async () => {
    const manager = twilioManager({ inboundPolicy: 'open' });
    const store = new InMemoryTelephonyCallStore();
    try {
      const forged = { ...twilioInbound('CA-in-4'), headers: { 'x-twilio-signature': 'forged' } };
      expect(await manager.processWebhookDurable('twilio', forged, store)).toEqual({ accepted: false, applied: 0 });
      expect(manager.processWebhook('twilio', forged)).toEqual({});
      expect(await store.withProvider('twilio', (tx) => tx.find('CA-in-4'))).toBeUndefined();
      expect(manager.getActiveCalls()).toEqual([]);
    } finally {
      manager.dispose();
    }
  });

  it('admits in process with a legacy-profile provider, and two deliveries at once give one call', async () => {
    const manager = twilioManager({ inboundPolicy: 'open' }, 'legacy');
    try {
      const first = manager.processWebhook('twilio', twilioInbound('CA-in-5'));
      const second = manager.processWebhook('twilio', twilioInbound('CA-in-5'));
      const [a, b] = await Promise.all([first.inbound, second.inbound]);
      expect(a).toMatchObject({ accept: true, reason: 'open' });
      expect(b?.callId).toBe(a?.callId);
      expect(a?.answerXml).toContain(`<Stream url="${STREAM_URL}?token=${a?.callId}" />`);
      expect(manager.getActiveCalls()).toHaveLength(1);
      expect(manager.getCall(a!.callId!)).toMatchObject({ state: 'listening', direction: 'inbound', fromNumber: CALLER });
    } finally {
      manager.dispose();
    }
  });

  it('keeps an outbound ringing status a ringing event', async () => {
    const provider = new TwilioVoiceProvider({ accountSid: 'ACfixture', authToken: TWILIO_TOKEN, protocol: 'carrier' });
    const events = provider.parseWebhookEvent(twilioRequest({ CallSid: 'CA-out', CallStatus: 'ringing', Direction: 'outbound-api', From: OUR_NUMBER, To: CALLER })).events;
    expect(events.map((event) => event.kind)).toEqual(['call-ringing']);
  });
});

// ── Telnyx ───────────────────────────────────────────────────────────────────

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const TELNYX_PUBLIC_KEY = publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64');
const CALL_CONTROL_ID = 'v3:call-control-inbound';
const STREAM_SETTINGS = { stream_url: STREAM_URL, stream_track: 'inbound_track', stream_codec: 'PCMU', stream_bidirectional_mode: 'rtp', stream_bidirectional_codec: 'PCMU' };

/** A Telnyx webhook signed with Ed25519 over `{timestamp}|{body}`. */
function telnyxEvent(eventType: string, id: string, payload: Record<string, unknown> = {}): WebhookContext {
  const body = JSON.stringify({ data: { event_type: eventType, id, occurred_at: '2026-12-05T08:00:00.000Z', payload: { call_control_id: CALL_CONTROL_ID, call_session_id: 'session-inbound', ...payload } } });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = sign(null, Buffer.from(`${timestamp}|${body}`), privateKey).toString('base64');
  return { method: 'POST', url: 'https://example.test/voice/webhook/telnyx', headers: { 'telnyx-timestamp': timestamp, 'telnyx-signature-ed25519': signature }, body };
}

/** Telnyx's `call.initiated` for a call to the host's number, parked until it is answered or rejected. */
const telnyxInbound = (from = CALLER): WebhookContext => telnyxEvent('call.initiated', 'evt-inbound', { direction: 'incoming', from, to: OUR_NUMBER, state: 'parked' });

function telnyxManager(config: Partial<VoiceCallConfig>, commandStatus = 200) {
  const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(commandStatus === 200 ? { data: { result: 'ok' } } : { errors: [] }), { status: commandStatus }));
  const manager = new CallManager(managerConfig({ provider: 'telnyx', config: { apiKey: 'KEY_fixture', connectionId: 'conn-inbound', publicKey: TELNYX_PUBLIC_KEY, fromNumber: OUR_NUMBER } }, config));
  manager.registerProvider(new TelnyxVoiceProvider({ apiKey: 'KEY_fixture', connectionId: 'conn-inbound', publicKey: TELNYX_PUBLIC_KEY, protocol: 'carrier', fetchImpl: fetchMock }));
  const commands = () => fetchMock.mock.calls.map(([input, init]) => ({ action: String(input).slice(String(input).lastIndexOf('/') + 1), body: JSON.parse(String(init?.body)) as Record<string, unknown> }));
  return { manager, fetchMock, commands };
}

describe('Telnyx inbound calls', () => {
  it('answers an admitted caller with the answer command and the stream settings; a redelivery repeats the same command id and keeps one call', async () => {
    const { manager, commands } = telnyxManager({ inboundPolicy: 'open' });
    const store = new InMemoryTelephonyCallStore();
    try {
      const first = await manager.processWebhookDurable('telnyx', telnyxInbound(), store);
      expect(first).toMatchObject({ accepted: true, applied: 1, inbound: { accept: true, reason: 'open' } });
      expect(first.inbound!.answerXml).toBeUndefined();
      const callId = first.inbound!.callId!;
      expect(commands()).toEqual([{ action: 'answer', body: { command_id: `${callId}:answer`, ...STREAM_SETTINGS } }]);

      const again = await manager.processWebhookDurable('telnyx', telnyxInbound(), store);
      expect(again.inbound?.callId).toBe(callId);
      expect(commands().map(({ body }) => body.command_id)).toEqual([`${callId}:answer`, `${callId}:answer`]);

      expect(await manager.processWebhookDurable('telnyx', telnyxEvent('call.answered', 'evt-answered'), store)).toEqual({ accepted: true, applied: 1 });
      expect(manager.getCall(callId)?.state).toBe('listening');
      expect(await store.withProvider('telnyx', (tx) => tx.find(CALL_CONTROL_ID))).toMatchObject({ callId, state: 'listening' });
    } finally {
      manager.dispose();
    }
  });

  it('rejects a refused caller with the reject command and stores nothing', async () => {
    const { manager, commands } = telnyxManager({ inboundPolicy: 'allowlist', allowedNumbers: [OTHER_CALLER] });
    const store = new InMemoryTelephonyCallStore();
    try {
      const result = await manager.processWebhookDurable('telnyx', telnyxInbound(), store);
      expect(result).toEqual({ accepted: true, applied: 0, inbound: { accept: false, reason: 'not-allowed' } });
      expect(commands()).toEqual([{ action: 'reject', body: { cause: 'CALL_REJECTED', command_id: 'agentos:reject' } }]);
      expect(await store.withProvider('telnyx', (tx) => tx.find(CALL_CONTROL_ID))).toBeUndefined();
    } finally {
      manager.dispose();
    }
  });

  it('fails the webhook when Telnyx refuses the command, so Telnyx delivers it again', async () => {
    const refused = telnyxManager({ inboundPolicy: 'disabled' }, 500);
    const unanswered = telnyxManager({ inboundPolicy: 'open' }, 500);
    const store = new InMemoryTelephonyCallStore();
    try {
      await expect(refused.manager.processWebhookDurable('telnyx', telnyxInbound(), new InMemoryTelephonyCallStore())).rejects.toThrow('Telnyx reject failed: 500');
      await expect(unanswered.manager.processWebhookDurable('telnyx', telnyxInbound(), store)).rejects.toThrow('Telnyx answer failed: 500');
      // The admitted call is stored ringing; the redelivery answers it again instead of admitting a second call.
      await expect(unanswered.manager.processWebhookDurable('telnyx', telnyxInbound(), store)).rejects.toThrow('Telnyx answer failed: 500');
      expect(unanswered.commands().map(({ action }) => action)).toEqual(['answer', 'answer']);
      expect(await store.withProvider('telnyx', (tx) => tx.find(CALL_CONTROL_ID))).toMatchObject({ state: 'ringing', direction: 'inbound' });
    } finally {
      refused.manager.dispose();
      unanswered.manager.dispose();
    }
  });

  it('leaves an admitted call the host registered itself to the host to answer', async () => {
    const { manager, commands } = telnyxManager({ inboundPolicy: 'open' });
    try {
      const record = manager.handleInboundCall({ providerCallId: CALL_CONTROL_ID, provider: 'telnyx', fromNumber: CALLER, toNumber: OUR_NUMBER });
      const decision = await manager.processWebhook('telnyx', telnyxInbound()).inbound;
      expect(decision).toEqual({ accept: true, reason: 'admitted', callId: record!.callId });
      expect(commands()).toEqual([]);
      expect(manager.handleInboundCall({ providerCallId: CALL_CONTROL_ID, provider: 'telnyx', fromNumber: CALLER, toNumber: OUR_NUMBER })).toBe(record);
    } finally {
      manager.dispose();
    }
  });
});

// ── Plivo ────────────────────────────────────────────────────────────────────

const PLIVO_TOKEN = 'plivo-fixture-token';

/** Plivo's answer request for a call to the host's number, signed with the V3 scheme. Plivo writes numbers without `+`. */
function plivoInbound(callUuid: string, from = '15550000003', status = 'ringing'): WebhookContext {
  const url = 'https://example.test/voice/webhook/plivo';
  const fields = { CallUUID: callUuid, From: from, To: '15550000001', CallStatus: status, Direction: 'inbound', Event: 'StartApp' };
  const nonce = 'nonce-inbound';
  return {
    method: 'POST', url, body: new URLSearchParams(fields).toString(),
    headers: { 'x-plivo-signature-v3-nonce': nonce, 'x-plivo-signature-v3': computePlivoV3Signature('POST', url, nonce, PLIVO_TOKEN, fields) },
  };
}

function plivoManager(config: Partial<VoiceCallConfig>): CallManager {
  const manager = new CallManager(managerConfig({ provider: 'plivo', config: { authId: 'MAfixture', authToken: PLIVO_TOKEN, fromNumber: OUR_NUMBER } }, config));
  manager.registerProvider(new PlivoVoiceProvider({ authId: 'MAfixture', authToken: PLIVO_TOKEN, protocol: 'carrier', fetchImpl: vi.fn<typeof fetch>() }));
  return manager;
}

describe('Plivo inbound calls', () => {
  it('admits an allowed caller with the stream XML, reading Plivo numbers as E.164', async () => {
    const manager = plivoManager({ inboundPolicy: 'allowlist', allowedNumbers: [CALLER] });
    const store = new InMemoryTelephonyCallStore();
    try {
      const result = await manager.processWebhookDurable('plivo', plivoInbound('pl-in-1'), store);
      expect(result).toMatchObject({ accepted: true, applied: 1, inbound: { accept: true, reason: 'allowed', answerXml: plivoStreamXml(STREAM_URL, { protocol: 'carrier' }) } });
      expect(await store.withProvider('plivo', (tx) => tx.find('pl-in-1'))).toMatchObject({ fromNumber: CALLER, toNumber: OUR_NUMBER, state: 'listening', direction: 'inbound' });
      expect((await manager.processWebhookDurable('plivo', plivoInbound('pl-in-1'), store)).inbound?.callId).toBe(result.inbound?.callId);
    } finally {
      manager.dispose();
    }
  });

  it('refuses a caller off the allowlist with the rejecting hangup', async () => {
    const manager = plivoManager({ inboundPolicy: 'allowlist', allowedNumbers: [OTHER_CALLER] });
    try {
      const result = await manager.processWebhookDurable('plivo', plivoInbound('pl-in-2'), new InMemoryTelephonyCallStore());
      expect(result.inbound).toEqual({ accept: false, reason: 'not-allowed', answerXml: plivoRejectXml() });
    } finally {
      manager.dispose();
    }
  });
});

// ── Pairing ──────────────────────────────────────────────────────────────────

describe('pairing', () => {
  it('admits an unpaired caller to pair, pairs it on the right code, and admits its next call as paired', async () => {
    const pairingStore = new InMemoryPairingStore();
    const manager = twilioManager({ inboundPolicy: 'pairing', pairingCode: PAIRING_CODE, pairingStore });
    const store = new InMemoryTelephonyCallStore();
    try {
      const first = (await manager.processWebhookDurable('twilio', twilioInbound('CA-pair-1'), store)).inbound!;
      expect(first).toMatchObject({ accept: true, reason: 'pairing-required', pairing: 'required' });
      const callId = first.callId!;

      expect(await manager.completePairing(callId, '13579')).toBe(false);
      expect(await pairingStore.has(CALLER)).toBe(false);
      expect(await manager.completePairing(callId, ` ${PAIRING_CODE} `)).toBe(true);
      expect(await pairingStore.has(CALLER)).toBe(true);
      expect(await store.withProvider('twilio', (tx) => tx.get(callId))).toMatchObject({ admission: { reason: 'paired', pairing: 'completed' } });
      expect(await manager.completePairing(callId, PAIRING_CODE)).toBe(false);

      const next = (await manager.processWebhookDurable('twilio', twilioInbound('CA-pair-2'), store)).inbound!;
      expect(next).toMatchObject({ accept: true, reason: 'paired' });
      expect(next.pairing).toBeUndefined();
    } finally {
      manager.dispose();
    }
  });

  it('refuses every code after maxPairingAttempts wrong ones on a call', async () => {
    const pairingStore = new InMemoryPairingStore();
    const manager = twilioManager({ inboundPolicy: 'pairing', pairingCode: PAIRING_CODE, pairingStore, maxPairingAttempts: 2 });
    try {
      const decision = await manager.processWebhook('twilio', twilioInbound('CA-pair-3')).inbound;
      expect(await manager.completePairing(decision!.callId!, '1')).toBe(false);
      expect(await manager.completePairing(decision!.callId!, '2')).toBe(false);
      expect(await manager.completePairing(decision!.callId!, PAIRING_CODE)).toBe(false);
      expect(await pairingStore.has(CALLER)).toBe(false);
    } finally {
      manager.dispose();
    }
  });

  it('pairs into a SQL pairing store and admits the caller from it', async () => {
    const db = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3'] });
    await db.exec(pairingStoreDdl('fixture'));
    const pairingStore = new SqlPairingStore(db, 'fixture');
    const manager = twilioManager({ inboundPolicy: 'pairing', pairingCode: PAIRING_CODE, pairingStore });
    try {
      const decision = await manager.processWebhook('twilio', twilioInbound('CA-pair-4')).inbound;
      expect(await manager.completePairing(decision!.callId!, PAIRING_CODE)).toBe(true);
      expect(await pairingStore.has(CALLER)).toBe(true);
      expect(await manager.processWebhook('twilio', twilioInbound('CA-pair-5')).inbound).toMatchObject({ accept: true, reason: 'paired' });
    } finally {
      manager.dispose();
      await db.close();
    }
  });

  it('refuses unpaired callers when no pairing code is configured', async () => {
    const manager = twilioManager({ inboundPolicy: 'pairing' });
    try {
      expect(await manager.processWebhook('twilio', twilioInbound('CA-pair-6')).inbound).toEqual({ accept: false, reason: 'not-allowed', answerXml: twilioRejectTwiml() });
    } finally {
      manager.dispose();
    }
  });
});

// ── Limits ───────────────────────────────────────────────────────────────────

describe('inbound limits', () => {
  it('refuses a caller past inboundRateLimit and admits another caller', async () => {
    const manager = twilioManager({ inboundPolicy: 'open', inboundRateLimit: { calls: 1, windowSeconds: 60 } });
    try {
      expect(await manager.processWebhook('twilio', twilioInbound('CA-rate-1')).inbound).toMatchObject({ accept: true });
      expect(await manager.processWebhook('twilio', twilioInbound('CA-rate-2')).inbound).toEqual({ accept: false, reason: 'rate-limited', answerXml: twilioRejectTwiml() });
      expect(await manager.processWebhook('twilio', twilioInbound('CA-rate-3', OTHER_CALLER)).inbound).toMatchObject({ accept: true });
    } finally {
      manager.dispose();
    }
  });

  it('refuses new callers as busy at maxConcurrentInboundCalls until a call ends', async () => {
    const manager = twilioManager({ inboundPolicy: 'open', maxConcurrentInboundCalls: 1 });
    try {
      expect(await manager.processWebhook('twilio', twilioInbound('CA-busy-1')).inbound).toMatchObject({ accept: true });
      expect(await manager.processWebhook('twilio', twilioInbound('CA-busy-2', OTHER_CALLER)).inbound).toMatchObject({ accept: false, reason: 'busy' });
      manager.processWebhook('twilio', twilioRequest({ CallSid: 'CA-busy-1', CallStatus: 'completed', Direction: 'inbound', From: CALLER, To: OUR_NUMBER }));
      expect(await manager.processWebhook('twilio', twilioInbound('CA-busy-3', OTHER_CALLER)).inbound).toMatchObject({ accept: true });
    } finally {
      manager.dispose();
    }
  });
});

// ── Logging ──────────────────────────────────────────────────────────────────

describe('inbound logging', () => {
  it('writes no caller number and no pairing code to a log line', async () => {
    // The host's logger, as a host hands AgentOS one: every line any component writes lands here.
    const logged: string[] = [];
    const write = (message: string, meta?: Record<string, unknown>): void => { logged.push(meta ? `${message} ${JSON.stringify(meta)}` : message); };
    const sink: ILogger = { debug: write, info: write, warn: write, error: write, fatal: write, child: () => sink };
    setLoggerFactory(() => sink);
    const twilio = twilioManager({ inboundPolicy: 'pairing', pairingCode: PAIRING_CODE, pairingStore: new InMemoryPairingStore() });
    const pairingManager = twilioManager({ inboundPolicy: 'pairing', pairingCode: PAIRING_CODE });
    const telnyx = telnyxManager({ inboundPolicy: 'open' }, 500);
    try {
      expect(await twilio.processWebhook('twilio', twilioInbound('CA-log-1', 'anonymous')).inbound).toEqual({ accept: false, reason: 'not-allowed', answerXml: twilioRejectTwiml() });
      const pairing = await pairingManager.processWebhook('twilio', twilioInbound('CA-log-2')).inbound;
      expect(pairing).toMatchObject({ accept: true, reason: 'pairing-required', pairing: 'required', callId: expect.any(String) });
      expect(pairingManager.getCall(pairing!.callId!)?.admission).toEqual({ reason: 'pairing-required', pairing: 'required' });
      expect(await pairingManager.completePairing(pairing!.callId!, '99999')).toBe(false);
      await expect(telnyx.manager.processWebhook('telnyx', telnyxInbound()).inbound).rejects.toThrow('Telnyx answer failed');
      await vi.waitFor(() => {
        expect(logged.some((line) => line.includes('Inbound call refused: not-allowed'))).toBe(true);
        expect(logged.some((line) => line.includes('Pairing code refused'))).toBe(true);
        expect(logged.some((line) => line.includes('Inbound call admission failed'))).toBe(true);
      });
      for (const line of logged) {
        expect(line).not.toMatch(/555000000\d|anonymous|99999|24680/);
      }
    } finally {
      twilio.dispose();
      pairingManager.dispose();
      telnyx.manager.dispose();
      resetLoggerFactory();
    }
  });
});

// ── Review regressions ───────────────────────────────────────────────────────

/** A store whose next `put` calls fail, `count` of them, for admissions and pairings that must stay retryable. */
function failingPuts(inner: ITelephonyCallStore, state: { count: number }): ITelephonyCallStore {
  return {
    withProvider: (provider, work) => inner.withProvider(provider, (tx) => work({
      ...tx,
      put: async (call: CallRecord) => {
        if (state.count > 0) { state.count -= 1; throw new Error('store down'); }
        return tx.put(call);
      },
    })),
  };
}

/** A pairing store whose lookups wait until `open()` is called, as a database lookup can. */
function slowPairingStore(): IPairingStore & { open(): void } {
  const inner = new InMemoryPairingStore();
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { has: async (number) => { await opened; return inner.has(number); }, add: (number) => inner.add(number), remove: (number) => inner.remove(number), open };
}

describe('inbound admission under concurrency and failure', () => {
  it('admits one of two calls that arrive together under maxConcurrentInboundCalls 1', async () => {
    const manager = twilioManager({ inboundPolicy: 'open', maxConcurrentInboundCalls: 1 });
    const store = new InMemoryTelephonyCallStore();
    try {
      const results = await Promise.all([
        manager.processWebhookDurable('twilio', twilioInbound('CA-race-1'), store),
        manager.processWebhookDurable('twilio', twilioInbound('CA-race-2', OTHER_CALLER), store),
      ]);
      expect(results.map(({ inbound }) => inbound?.reason).sort()).toEqual(['busy', 'open']);
    } finally {
      manager.dispose();
    }
  });

  it('does not charge the rate limit for an admission whose call could not be stored', async () => {
    const manager = twilioManager({ inboundPolicy: 'open', inboundRateLimit: { calls: 1, windowSeconds: 60 } });
    const store = failingPuts(new InMemoryTelephonyCallStore(), { count: 1 });
    try {
      await expect(manager.processWebhookDurable('twilio', twilioInbound('CA-retry'), store)).rejects.toThrow('store down');
      expect((await manager.processWebhookDurable('twilio', twilioInbound('CA-retry'), store)).inbound).toMatchObject({ accept: true, reason: 'open' });
    } finally {
      manager.dispose();
    }
  });

  it('applies an event that arrives while its call is still being admitted', async () => {
    const pairingStore = slowPairingStore();
    await pairingStore.add(CALLER);
    const manager = twilioManager({ inboundPolicy: 'pairing', pairingCode: PAIRING_CODE, pairingStore });
    try {
      const pending = manager.processWebhook('twilio', twilioInbound('CA-early-end')).inbound;
      manager.processWebhook('twilio', twilioRequest({ CallSid: 'CA-early-end', CallStatus: 'completed', Direction: 'inbound', From: CALLER, To: OUR_NUMBER }));
      pairingStore.open();
      const decision = await pending;
      expect(decision).toMatchObject({ accept: true, reason: 'paired' });
      await vi.waitFor(() => expect(manager.getCall(decision!.callId!)?.state).toBe('completed'));
    } finally {
      manager.dispose();
    }
  });

  it('stores the call when a durable delivery joins an admission already running in process', async () => {
    const pairingStore = slowPairingStore();
    await pairingStore.add(CALLER);
    const manager = twilioManager({ inboundPolicy: 'pairing', pairingCode: PAIRING_CODE, pairingStore });
    const store = new InMemoryTelephonyCallStore();
    try {
      const inProcess = manager.processWebhook('twilio', twilioInbound('CA-join')).inbound;
      const durable = manager.processWebhookDurable('twilio', twilioInbound('CA-join'), store);
      pairingStore.open();
      const [first, second] = await Promise.all([inProcess, durable]);
      expect(second.inbound?.callId).toBe(first?.callId);
      expect(await store.withProvider('twilio', (tx) => tx.find('CA-join'))).toMatchObject({ callId: first?.callId, state: 'listening' });
    } finally {
      manager.dispose();
    }
  });

  it("acknowledges a refused Telnyx call's hangup without storing anything", async () => {
    const { manager } = telnyxManager({ inboundPolicy: 'disabled' });
    const store = new InMemoryTelephonyCallStore();
    try {
      expect((await manager.processWebhookDurable('telnyx', telnyxInbound(), store)).inbound).toMatchObject({ accept: false });
      expect(await manager.processWebhookDurable('telnyx', telnyxEvent('call.hangup', 'evt-refused-hangup', { hangup_cause: 'call_rejected' }), store)).toEqual({ accepted: true, applied: 0 });
      expect(await store.withProvider('telnyx', (tx) => tx.find(CALL_CONTROL_ID))).toBeUndefined();
    } finally {
      manager.dispose();
    }
  });

  it('answers the admitted call when Plivo asks for its answer with the call already in progress', async () => {
    const manager = plivoManager({ inboundPolicy: 'open' });
    const store = new InMemoryTelephonyCallStore();
    try {
      const result = await manager.processWebhookDurable('plivo', plivoInbound('pl-up', '15550000003', 'in-progress'), store);
      expect(result.inbound).toMatchObject({ accept: true });
      expect(await store.withProvider('plivo', (tx) => tx.find('pl-up'))).toMatchObject({ state: 'listening', direction: 'inbound' });
    } finally {
      manager.dispose();
    }
  });
});

describe('a late redelivery', () => {
  it('answers an ended call with no stream', async () => {
    const manager = twilioManager({ inboundPolicy: 'open' });
    try {
      const decision = await manager.processWebhook('twilio', twilioInbound('CA-late')).inbound;
      manager.processWebhook('twilio', twilioRequest({ CallSid: 'CA-late', CallStatus: 'completed', Direction: 'inbound', From: CALLER, To: OUR_NUMBER }));
      expect(manager.getCall(decision!.callId!)?.state).toBe('completed');
      expect(await manager.processWebhook('twilio', twilioInbound('CA-late')).inbound).toEqual({ accept: true, reason: 'open', callId: decision!.callId });
    } finally {
      manager.dispose();
    }
  });
});

describe('pairing across managers and failed writes', () => {
  it('keeps the wrong-code count with the stored call, so another manager continues it', async () => {
    const store = new InMemoryTelephonyCallStore();
    const config = { inboundPolicy: 'pairing' as const, pairingCode: PAIRING_CODE, maxPairingAttempts: 2 };
    const first = twilioManager({ ...config, pairingStore: new InMemoryPairingStore() });
    const second = twilioManager({ ...config, pairingStore: new InMemoryPairingStore() });
    try {
      const callId = (await first.processWebhookDurable('twilio', twilioInbound('CA-count'), store)).inbound!.callId!;
      expect(await first.completePairing(callId, '1')).toBe(false);
      expect(await first.completePairing(callId, '2')).toBe(false);
      // The second manager reads the stored call from a later callback of the same call.
      await second.processWebhookDurable('twilio', twilioRequest({ CallSid: 'CA-count', CallStatus: 'in-progress', Direction: 'inbound', From: CALLER, To: OUR_NUMBER }), store);
      expect(await second.completePairing(callId, PAIRING_CODE)).toBe(false);
      expect(await store.withProvider('twilio', (tx) => tx.get(callId))).toMatchObject({ admission: { reason: 'pairing-required', pairing: 'required', pairingAttempts: 2 } });
    } finally {
      first.dispose();
      second.dispose();
    }
  });

  it('marks a stored call paired only once the write commits, and pairs on a retry', async () => {
    const pairingStore = new InMemoryPairingStore();
    const failures = { count: 0 };
    const store = failingPuts(new InMemoryTelephonyCallStore(), failures);
    const manager = twilioManager({ inboundPolicy: 'pairing', pairingCode: PAIRING_CODE, pairingStore });
    try {
      const callId = (await manager.processWebhookDurable('twilio', twilioInbound('CA-commit'), store)).inbound!.callId!;
      failures.count = 1;
      await expect(manager.completePairing(callId, PAIRING_CODE)).rejects.toThrow('store down');
      expect(manager.getCall(callId)?.admission).toEqual({ reason: 'pairing-required', pairing: 'required' });
      expect(await manager.completePairing(callId, PAIRING_CODE)).toBe(true);
      expect(await pairingStore.has(CALLER)).toBe(true);
      expect(await store.withProvider('twilio', (tx) => tx.get(callId))).toMatchObject({ admission: { reason: 'paired', pairing: 'completed' } });
    } finally {
      manager.dispose();
    }
  });

  it('keeps no plaintext pairing code in the manager', () => {
    const manager = twilioManager({ inboundPolicy: 'pairing', pairingCode: PAIRING_CODE });
    try {
      expect(JSON.stringify((manager as unknown as { config: unknown }).config)).not.toContain(PAIRING_CODE);
    } finally {
      manager.dispose();
    }
  });
});

describe('admission follow-ups', () => {
  it("admits a redelivered call an earlier delivery refused, and applies that call's later events", async () => {
    const manager = twilioManager({ inboundPolicy: 'open', maxConcurrentInboundCalls: 1 });
    try {
      expect(await manager.processWebhook('twilio', twilioInbound('CA-first')).inbound).toMatchObject({ accept: true });
      expect(await manager.processWebhook('twilio', twilioInbound('CA-second', OTHER_CALLER)).inbound).toMatchObject({ accept: false, reason: 'busy' });
      manager.processWebhook('twilio', twilioRequest({ CallSid: 'CA-first', CallStatus: 'completed', Direction: 'inbound', From: CALLER, To: OUR_NUMBER }));
      const retry = await manager.processWebhook('twilio', twilioInbound('CA-second', OTHER_CALLER)).inbound;
      expect(retry).toMatchObject({ accept: true });
      manager.processWebhook('twilio', twilioRequest({ CallSid: 'CA-second', CallStatus: 'completed', Direction: 'inbound', From: OTHER_CALLER, To: OUR_NUMBER }));
      expect(manager.getCall(retry!.callId!)?.state).toBe('completed');
    } finally {
      manager.dispose();
    }
  });

  it('stops an admission still pending when the manager is disposed', async () => {
    const pairingStore = slowPairingStore();
    const manager = twilioManager({ inboundPolicy: 'pairing', pairingCode: PAIRING_CODE, pairingStore });
    const pending = manager.processWebhook('twilio', twilioInbound('CA-disposed')).inbound;
    const refused = expect(pending).rejects.toThrow('call manager disposed before the admission');
    manager.dispose();
    pairingStore.open();
    await refused;
    expect(manager.getActiveCalls()).toEqual([]);
  });

  it('keeps the identity of a call admitted in process when a durable delivery finds no stored record', async () => {
    const manager = twilioManager({ inboundPolicy: 'open', maxConcurrentInboundCalls: 1 });
    const store = new InMemoryTelephonyCallStore();
    try {
      const first = await manager.processWebhook('twilio', twilioInbound('CA-local')).inbound;
      const durable = await manager.processWebhookDurable('twilio', twilioInbound('CA-local'), store);
      expect(durable.inbound).toMatchObject({ accept: true, callId: first?.callId });
      expect(await store.withProvider('twilio', (tx) => tx.find('CA-local'))).toMatchObject({ callId: first?.callId });
    } finally {
      manager.dispose();
    }
  });

  it("removes a failed admission's charge even after a later arrival from the same caller replaced the history", async () => {
    const manager = twilioManager({ inboundPolicy: 'open', inboundRateLimit: { calls: 2, windowSeconds: 60 } });
    const store = failingPuts(new InMemoryTelephonyCallStore(), { count: 1 });
    try {
      const [first, second] = await Promise.allSettled([
        manager.processWebhookDurable('twilio', twilioInbound('CA-rate-a'), store),
        manager.processWebhookDurable('twilio', twilioInbound('CA-rate-b'), store),
      ]);
      expect([first.status, second.status]).toEqual(['rejected', 'fulfilled']);
      expect((await manager.processWebhookDurable('twilio', twilioInbound('CA-rate-a'), store)).inbound).toMatchObject({ accept: true, reason: 'open' });
    } finally {
      manager.dispose();
    }
  });

  it("answers Twilio's continuation request for an admitted inbound call with the stream again", async () => {
    const manager = twilioManager({ inboundPolicy: 'open' });
    try {
      const admitted = await manager.processWebhook('twilio', twilioInbound('CA-continue')).inbound;
      const continuation = twilioRequest({ CallSid: 'CA-continue', AccountSid: 'ACfixture', From: CALLER, To: OUR_NUMBER, CallStatus: 'in-progress', Direction: 'inbound' });
      const again = await manager.processWebhook('twilio', continuation).inbound;
      expect(again).toEqual({ accept: true, reason: 'open', callId: admitted?.callId, answerXml: admitted?.answerXml });
      expect(admitted?.answerXml).toContain('<Connect><Stream');
      expect(manager.getActiveCalls()).toHaveLength(1);
    } finally {
      manager.dispose();
    }
  });

  it('withdraws the stream document when another manager ends the stored call before its answer commits', async () => {
    const inner = new InMemoryTelephonyCallStore();
    let transactions = 0;
    // The third transaction (find, insert, then the answer) sees the call another manager has ended.
    const store: ITelephonyCallStore = {
      withProvider: (provider, work) => inner.withProvider(provider, (tx) => {
        transactions += 1;
        if (transactions !== 3) return work(tx);
        return work({ ...tx, get: async (id) => { const record = await tx.get(id); return record ? { ...record, state: 'completed', endedAt: 1 } : record; } });
      }),
    };
    const manager = twilioManager({ inboundPolicy: 'open' });
    try {
      const result = await manager.processWebhookDurable('twilio', twilioInbound('CA-ended-meanwhile'), store);
      expect(result.inbound).toEqual({ accept: true, reason: 'open', callId: result.inbound?.callId });
      expect(await inner.withProvider('twilio', (tx) => tx.find('CA-ended-meanwhile'))).toMatchObject({ state: 'completed' });
    } finally {
      manager.dispose();
    }
  });
});
