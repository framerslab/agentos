/**
 * @fileoverview Telephony integration tests.
 *
 * Exercises three end-to-end paths without any real network I/O:
 *
 * ## Suite 1: Media stream path
 * ```
 * TwilioMediaStreamParser -> TelephonyStreamTransport -> AudioFrame events
 * ```
 * Validates that real Twilio JSON messages flow through the parser and
 * transport, producing correctly-shaped AudioFrame events with Float32
 * samples normalised to [-1, 1].
 *
 * ## Suite 2: Webhook state machine path
 * ```
 * TwilioVoiceProvider + CallManager -> state transitions
 * ```
 * Validates the full ringing -> answered -> completed lifecycle via
 * HMAC-SHA1 signed webhooks processed by the CallManager.
 *
 * ## Suite 3: Unsigned webhook path
 * ```
 * TelnyxVoiceProvider without a public key + CallManager -> nothing applied
 * ```
 * Validates that an unsigned key press or hangup posted to the webhook URL
 * changes no call and emits no call event, also when the host sets
 * `allowUnverifiedWebhooks` on its config object after constructing the
 * provider.
 *
 * No network I/O is performed -- WebSocket and HTTP interactions are mocked.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { createHmac } from 'node:crypto';

import { TwilioMediaStreamParser } from '../parsers/TwilioMediaStreamParser.js';
import { TelephonyStreamTransport } from '../TelephonyStreamTransport.js';
import { CallManager } from '../CallManager.js';
import { TwilioVoiceProvider } from '../providers/twilio.js';
import { TelnyxVoiceProvider } from '../providers/telnyx.js';
import { PlivoVoiceProvider } from '../providers/plivo.js';
import { InMemoryTelephonyCallStore } from '../TelephonyCallStore.js';
import { resetLoggerFactory, setLoggerFactory } from '../../../../core/logging/loggerFactory.js';
import type { AudioFrame } from '../../../voice-pipeline/types.js';

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** Build a minimal mock WebSocket-like EventEmitter with send() and close(). */
function createMockWS(): EventEmitter & { send: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> } {
  const ws = new EventEmitter();
  (ws as any).send = vi.fn();
  (ws as any).close = vi.fn();
  return ws as EventEmitter & { send: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> };
}

/** Build a mu-law silence buffer (0x7f = zero-crossing in G.711 mu-law). */
function mulawBytes(count = 16): Buffer {
  return Buffer.alloc(count, 0x7f);
}

/** Build a Twilio `start` JSON string with call metadata. */
function twilioStart(streamSid = 'MX_STREAM_001', callSid = 'CA_CALL_001'): string {
  return JSON.stringify({
    event: 'start',
    streamSid,
    start: { callSid, streamSid, mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 } },
  });
}

/** Build a Twilio `media` JSON string with base64-encoded mu-law audio. */
function twilioMedia(streamSid = 'MX_STREAM_001', payloadBytes = 16): string {
  return JSON.stringify({
    event: 'media',
    streamSid,
    media: {
      track: 'inbound',
      payload: mulawBytes(payloadBytes).toString('base64'),
    },
  });
}

/** Build a Twilio `dtmf` JSON string for a key-press event. */
function twilioDtmf(streamSid = 'MX_STREAM_001', digit = '7', duration = 200): string {
  return JSON.stringify({
    event: 'dtmf',
    streamSid,
    dtmf: { digit, duration },
  });
}

/** Build a Twilio `stop` JSON string for stream termination. */
function twilioStop(streamSid = 'MX_STREAM_001'): string {
  return JSON.stringify({ event: 'stop', streamSid });
}

/**
 * Compute the Twilio HMAC-SHA1 webhook signature.
 *
 * Reproduces Twilio's signing: URL + sorted key-value pairs, HMAC-SHA1,
 * base64-encoded.
 */
function twilioSig(authToken: string, url: string, body: string): string {
  const params = new URLSearchParams(body);
  let data = url;
  for (const key of [...new Set(params.keys())].sort()) {
    for (const value of [...new Set(params.getAll(key))].sort()) data += key + value;
  }
  return createHmac('sha1', authToken).update(data).digest('base64');
}

function captureCallWarnings() {
  const warn = vi.fn();
  setLoggerFactory(() => ({ info: vi.fn(), warn, error: vi.fn() }));
  return warn;
}

// ---------------------------------------------------------------------------
// Suite 1: TwilioMediaStreamParser + TelephonyStreamTransport (media stream)
// ---------------------------------------------------------------------------

describe('TwilioMediaStreamParser + TelephonyStreamTransport integration', () => {
  let ws: ReturnType<typeof createMockWS>;
  let parser: TwilioMediaStreamParser;
  let transport: TelephonyStreamTransport;

  beforeEach(() => {
    ws = createMockWS();
    parser = new TwilioMediaStreamParser();
    transport = new TelephonyStreamTransport(ws, parser, { outputSampleRate: 16000 });
  });

  it('should start in "connecting" state before any Twilio messages arrive', () => {
    expect(transport.state).toBe('connecting');
  });

  it('should transition to "open" after receiving a Twilio start message', () => {
    ws.emit('message', twilioStart());
    expect(transport.state).toBe('open');
  });

  it('should send a connected acknowledgment JSON message after receiving start', () => {
    ws.emit('message', twilioStart('MX1', 'CA1'));
    // TwilioMediaStreamParser.formatConnected returns the connected handshake.
    expect((ws.send as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
    const sent = JSON.parse((ws.send as ReturnType<typeof vi.fn>).mock.calls[0][0] as string);
    expect(sent).toMatchObject({ event: 'connected', protocol: 'Call' });
  });

  it('should emit an "audio" event with Float32Array AudioFrame when media messages arrive', () => {
    ws.emit('message', twilioStart());

    const frames: AudioFrame[] = [];
    transport.on('audio', (f: AudioFrame) => frames.push(f));

    ws.emit('message', twilioMedia('MX_STREAM_001', 16));

    expect(frames).toHaveLength(1);
    const frame = frames[0];
    expect(frame.samples).toBeInstanceOf(Float32Array);
    expect(frame.sampleRate).toBe(16000);
    expect(typeof frame.timestamp).toBe('number');
  });

  it('should normalise Float32 samples to the [-1, 1] range', () => {
    ws.emit('message', twilioStart());
    const frames: AudioFrame[] = [];
    transport.on('audio', (f: AudioFrame) => frames.push(f));
    ws.emit('message', twilioMedia('MX_STREAM_001', 64));

    const { samples } = frames[0];
    for (let i = 0; i < samples.length; i++) {
      expect(samples[i]).toBeGreaterThanOrEqual(-1);
      expect(samples[i]).toBeLessThanOrEqual(1);
    }
  });

  it('should emit "dtmf" event with digit and durationMs when DTMF arrives', () => {
    ws.emit('message', twilioStart());

    const dtmfEvents: Array<{ digit: string; durationMs?: number }> = [];
    transport.on('dtmf', (d) => dtmfEvents.push(d));

    ws.emit('message', twilioDtmf('MX_STREAM_001', '7', 200));

    expect(dtmfEvents).toEqual([{ digit: '7', code: 7, durationMs: 200, source: 'stream' }]);
  });

  it('delivers telephone-event codes only after the carrier stream is authorized', () => {
    const socket = createMockWS();
    const carrier = new TelephonyStreamTransport(
      socket,
      new TwilioMediaStreamParser({ protocol: 'carrier' }),
      { protocol: 'carrier', authorizeStart: () => true },
    );
    const received = vi.fn();
    carrier.on('dtmf', received);
    try {
      socket.emit('message', twilioDtmf('MX_STREAM_001', '#'));
      expect(received).not.toHaveBeenCalled();
      socket.emit('message', twilioStart());
      socket.emit('message', twilioDtmf('foreign', '#'));
      socket.emit('message', twilioDtmf('MX_STREAM_001', '#'));
      expect(received).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ digit: '#', code: 11, source: 'stream' }),
      );
    } finally {
      carrier.close();
    }
  });

  it('should emit "close" and transition to "closed" when stop message arrives', () => {
    ws.emit('message', twilioStart());

    let closedFired = false;
    transport.on('close', () => { closedFired = true; });

    ws.emit('message', twilioStop());

    expect(closedFired).toBe(true);
    expect(transport.state).toBe('closed');
  });

  it('should emit "close" and transition to "closed" when WebSocket closes unexpectedly', () => {
    ws.emit('message', twilioStart());

    let closedFired = false;
    transport.on('close', () => { closedFired = true; });

    ws.emit('close');

    expect(closedFired).toBe(true);
    expect(transport.state).toBe('closed');
  });

  it('should not emit a second "close" when WS close fires after stop message', () => {
    ws.emit('message', twilioStart());

    let closeCount = 0;
    transport.on('close', () => { closeCount++; });

    ws.emit('message', twilioStop());
    ws.emit('close');

    // Only one close event should fire, not two.
    expect(closeCount).toBe(1);
  });

  it('should discard outbound media messages (track=outbound) to prevent echo', () => {
    ws.emit('message', twilioStart());

    const frames: AudioFrame[] = [];
    transport.on('audio', (f: AudioFrame) => frames.push(f));

    const outboundMsg = JSON.stringify({
      event: 'media',
      streamSid: 'MX_STREAM_001',
      media: { track: 'outbound', payload: mulawBytes(16).toString('base64') },
    });
    ws.emit('message', outboundMsg);

    expect(frames).toHaveLength(0);
  });
});

describe('carrier gather callbacks', () => {
  const callback = 'https://example.test/gather?gather=1&event_key=first';
  const context = { method: 'POST', url: callback, headers: {} };
  const twilio = new TwilioVoiceProvider({ accountSid: 'account', authToken: 'fixture', protocol: 'carrier' });
  const plivo = new PlivoVoiceProvider({ authId: 'account', authToken: 'fixture', protocol: 'carrier' });
  const telnyx = new TelnyxVoiceProvider({ apiKey: 'fixture', connectionId: 'connection', protocol: 'carrier' });

  it('separates Twilio gather results from single key events and keeps speech confidence', () => {
    const parse = (fields: string) => twilio.parseWebhookEvent({ ...context, body: `CallSid=leg&${fields}` }).events;

    expect(parse('Digits=1234')).toMatchObject([{ kind: 'call-gather-result', input: 'dtmf', digits: '1234' }]);
    expect(parse('Digits=%23')).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'call-gather-result', input: 'dtmf', digits: '#' }),
      expect.objectContaining({ kind: 'call-dtmf', digit: '#' }),
    ]));
    expect(parse('SpeechResult=Sales&Confidence=0.72')).toMatchObject([
      { kind: 'call-gather-result', input: 'speech', speech: 'Sales', confidence: 0.72 },
    ]);
    expect(parse('SpeechResult=Sales&Confidence=2')).toMatchObject([
      { kind: 'call-gather-result', input: 'speech', speech: 'Sales' },
    ]);
    expect(parse('SpeechResult=Sales&Confidence=2')[0]).not.toHaveProperty('confidence');
    expect(parse('')).toMatchObject([{ kind: 'call-gather-result', input: 'none' }]);
    expect(twilio.parseWebhookEvent({
      ...context, url: 'https://example.test/status?event_key=other', body: 'CallSid=leg&CallStatus=in-progress',
    }).events).toMatchObject([{ kind: 'call-answered' }]);
  });

  it('reads Plivo GetInput and GetDigits callbacks', () => {
    const parse = (fields: string) => plivo.parseWebhookEvent({ ...context, body: `CallUUID=leg&${fields}` }).events;

    expect(parse('InputType=dtmf&Digits=1234&Speech=')).toMatchObject([
      { kind: 'call-gather-result', input: 'dtmf', digits: '1234' },
    ]);
    expect(parse('Digits=6')).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'call-gather-result', input: 'dtmf', digits: '6' }),
      expect.objectContaining({ kind: 'call-dtmf', digit: '6' }),
    ]));
    expect(parse('InputType=speech&Digits=&Speech=Help&SpeechConfidenceScore=0.8')).toMatchObject([
      { kind: 'call-gather-result', input: 'speech', speech: 'Help', confidence: 0.8 },
    ]);
    expect(parse('InputType=dtmf&Digits=')).toMatchObject([{ kind: 'call-gather-result', input: 'none' }]);
  });

  it('reads Telnyx gather completion and treats an unknown outcome without keys as empty', () => {
    const parse = (event_type: string, payload: Record<string, unknown>) => telnyx.parseWebhookEvent({
      ...context,
      body: JSON.stringify({ data: { id: 'delivery', event_type, payload: { call_control_id: 'leg', ...payload } } }),
    }).events;

    expect(parse('call.gather.ended', { digits: '123', status: 'valid' })).toMatchObject([
      { kind: 'call-gather-result', input: 'dtmf', digits: '123', status: 'valid' },
    ]);
    expect(parse('call.gather.ended', { digits: '', status: 'unrecognized-status' })).toMatchObject([
      { kind: 'call-gather-result', input: 'none', status: 'unrecognized-status' },
    ]);
    expect(parse('call.dtmf.received', { digit: '12' })).toEqual([]);
  });

  it('requires verification for Telnyx gathers even with the development opt-out', async () => {
    const manager = new CallManager({ provider: { provider: 'mock' }, inboundPolicy: 'open' });
    const store = new InMemoryTelephonyCallStore();
    manager.registerProvider(new TelnyxVoiceProvider({
      apiKey: 'fixture', connectionId: 'connection', protocol: 'carrier',
      allowUnverifiedWebhooks: true,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }));
    const call = manager.handleInboundCall({
      provider: 'telnyx', providerCallId: 'leg', fromNumber: '+15550000001', toNumber: '+15550000002',
    });
    await manager.persistCall(call!.callId, store);
    const received = vi.fn();
    manager.on(received);
    try {
      const result = await manager.processWebhookDurable('telnyx', {
        ...context,
        body: JSON.stringify({
          data: { id: 'delivery', event_type: 'call.gather.ended', payload: { call_control_id: 'leg', digits: '1' } },
        }),
      }, store);
      expect(result).toEqual({ accepted: false, applied: 0 });
      expect(received).not.toHaveBeenCalled();
    } finally {
      manager.dispose();
    }
  });

  it('requires a signed body occurrence for Telnyx gather identity', () => {
    expect(() => telnyx.parseWebhookEvent({
      ...context,
      body: JSON.stringify({
        data: { event_type: 'call.gather.ended', payload: { call_control_id: 'leg', digits: '1' } },
      }),
    })).toThrow('Gather occurrence identity required');
  });

  it('logs a fixed diagnostic when a gather handler rejects with caller content', async () => {
    const manager = new CallManager({ provider: { provider: 'mock' }, inboundPolicy: 'open' });
    manager.registerProvider(twilio);
    const call = manager.handleInboundCall({
      provider: 'twilio', providerCallId: 'leg', fromNumber: '+15550000001', toNumber: '+15550000002',
    });
    expect(call).toBeDefined();
    manager.on(async (event) => {
      if (String(event.type) === 'call:gather') throw new Error(JSON.stringify(event.data));
    });
    const error = vi.fn();
    setLoggerFactory(() => ({ info: vi.fn(), warn: vi.fn(), error }));
    try {
      const body = 'CallSid=leg&SpeechResult=Private+words';
      manager.processWebhook('twilio', {
        ...context, body, headers: { 'x-twilio-signature': twilioSig('fixture', callback, body) },
      });
      await vi.waitFor(() => expect(error).toHaveBeenCalledExactlyOnceWith('Call event handler failed'));
    } finally {
      resetLoggerFactory();
      manager.dispose();
    }
  });

  it.each(['legacy', 'carrier'] as const)(
    'delivers the single-key gather when its key handler ends the call in %s mode',
    async (mode) => {
      const manager = new CallManager({
        provider: { provider: 'mock' },
        inboundPolicy: 'open',
        eventHandling: mode,
      });
      manager.registerProvider(new TwilioVoiceProvider({
        accountSid: 'account',
        authToken: 'fixture',
        protocol: mode,
        fetchImpl: vi.fn<typeof fetch>(async () => new Response('{}')),
      }));
      const call = manager.handleInboundCall({
        provider: 'twilio', providerCallId: 'leg', fromNumber: '+15550000001', toNumber: '+15550000002',
      })!;
      const received = vi.fn();
      let hangup: Promise<void> | undefined;
      manager.on((event) => {
        if (event.type === 'call:dtmf') hangup = manager.hangupCall(call.callId);
        if (event.type === 'call:dtmf' || event.type === 'call:gather') received(event.type, event.data);
      });

      try {
        const body = 'CallSid=leg&Digits=1';
        manager.processWebhook('twilio', {
          ...context, body, headers: { 'x-twilio-signature': twilioSig('fixture', callback, body) },
        });
        expect(received.mock.calls).toEqual([
          ['call:dtmf', { digit: '1' }],
          ['call:gather', { input: 'dtmf', digits: '1' }],
        ]);
      } finally {
        await hangup;
        manager.dispose();
      }
    },
  );

  it.each(['legacy', 'carrier', 'durable'] as const)(
    'delivers signed gathers without changing the call state or storing caller input in %s mode',
    async (mode) => {
      const authToken = 'fixture';
      const manager = new CallManager({
        provider: { provider: 'mock' },
        inboundPolicy: 'open',
        eventHandling: mode === 'legacy' ? 'legacy' : 'carrier',
      });
      manager.registerProvider(new TwilioVoiceProvider({
        accountSid: 'account',
        authToken,
        protocol: mode === 'legacy' ? 'legacy' : 'carrier',
      }));
      const call = manager.handleInboundCall({
        provider: 'twilio', providerCallId: 'leg', fromNumber: '+15550000001', toNumber: '+15550000002',
      });
      expect(call).toBeDefined();
      const callId = call!.callId;
      const store = new InMemoryTelephonyCallStore();
      if (mode === 'durable') await manager.persistCall(callId, store);
      const received = vi.fn();
      manager.on(received);
      const send = (body: string, key: string, sign = true) => {
        const url = `https://example.test/gather?gather=1&event_key=${key}`;
        const headers = sign ? { 'x-twilio-signature': twilioSig(authToken, url, body) } : {};
        const input = { method: 'POST', url, body, headers };
        if (mode === 'durable') return manager.processWebhookDurable('twilio', input, store);
        manager.processWebhook('twilio', input);
        return undefined;
      };
      const digits = 'CallSid=leg&Digits=8462';
      const speech = 'CallSid=leg&SpeechResult=Store+no+words&Confidence=0.45';
      const warn = captureCallWarnings();
      try {
        await send(speech, 'bad', false);
        await send('CallSid=leg&SpeechResult=First&SpeechResult=Second', 'conflict');
        expect(received).not.toHaveBeenCalled();
        await send(digits, 'one');
        if (mode !== 'legacy') await send(digits, 'one');
        await send(speech, 'two');
        await send('CallSid=leg', 'three');

        expect(received.mock.calls.map(([event]) => ({ type: event.type, data: event.data }))).toEqual([
          { type: 'call:gather', data: { input: 'dtmf', digits: '8462' } },
          { type: 'call:gather', data: { input: 'speech', speech: 'Store no words', confidence: 0.45 } },
          { type: 'call:gather', data: { input: 'none' } },
        ]);
        const record = mode === 'durable'
          ? await store.withProvider('twilio', (tx) => tx.get(callId))
          : manager.getCall(callId);
        expect(record).toMatchObject({ state: 'ringing', inputs: 2, transcript: [] });
        expect(JSON.stringify(record)).not.toContain('Store no words');
        expect(JSON.stringify(record)).not.toContain('"8462"');
        if (mode === 'durable') {
          expect(warn).not.toHaveBeenCalled();
        } else {
          await vi.waitFor(() => expect(warn.mock.calls).toEqual([
            ['Webhook verification failed'], ['Webhook verification failed'],
          ]));
        }
      } finally {
        resetLoggerFactory();
        manager.dispose();
      }
    },
  );
});

// ---------------------------------------------------------------------------
// Suite 2: CallManager + TwilioVoiceProvider webhook state transitions
// ---------------------------------------------------------------------------

describe('CallManager + TwilioVoiceProvider integration', () => {
  const ACCOUNT_SID = 'ACtest_integration';
  const AUTH_TOKEN = 'secret_integration_token';
  const WEBHOOK_URL = 'https://example.com/voice/webhook/twilio';

  let fetchMock: ReturnType<typeof vi.fn>;
  let provider: TwilioVoiceProvider;
  let manager: CallManager;

  beforeEach(() => {
    fetchMock = vi.fn();

    provider = new TwilioVoiceProvider({
      accountSid: ACCOUNT_SID,
      authToken: AUTH_TOKEN,
      fetchImpl: fetchMock as typeof fetch,
    });

    manager = new CallManager({
      provider: { provider: 'twilio', config: { accountSid: 'test', authToken: 'test', phoneNumber: '+1' } } as any,
      webhookBaseUrl: 'https://example.com',
    });

    manager.registerProvider(provider);
  });

  /** Build a signed webhook context for a URL-encoded body. */
  function makeCtx(body: string) {
    const sig = twilioSig(AUTH_TOKEN, WEBHOOK_URL, body);
    return {
      method: 'POST' as const,
      url: WEBHOOK_URL,
      headers: { 'x-twilio-signature': sig } as Record<string, string>,
      body,
    };
  }

  it('should register the twilio provider and retrieve it by name', () => {
    expect(manager.getProvider('twilio')).toBe(provider);
  });

  it('should initiate an outbound call and create a CallRecord in "initiated" state', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ sid: 'CA_OUT_001' }),
      text: async () => '{"sid":"CA_OUT_001"}',
    });

    const call = await manager.initiateCall({
      toNumber: '+15550001234',
      fromNumber: '+15559876543',
      mode: 'conversation',
    });

    expect(call.state).toBe('initiated');
    expect(call.toNumber).toBe('+15550001234');
    expect(call.provider).toBe('twilio');
    expect(call.providerCallId).toBe('CA_OUT_001');
  });

  it('should transition to "ringing" when a call-ringing webhook arrives', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ sid: 'CA_RING_001' }),
      text: async () => '{"sid":"CA_RING_001"}',
    });

    const events: string[] = [];
    manager.on((e) => { events.push(e.type); });

    await manager.initiateCall({ toNumber: '+15550001111', fromNumber: '+15559991111' });

    const body = new URLSearchParams({
      CallSid: 'CA_RING_001',
      CallStatus: 'ringing',
      From: '+15559991111',
      To: '+15550001111',
    }).toString();

    manager.processWebhook('twilio', makeCtx(body));

    const call = manager.getActiveCalls()[0];
    expect(call?.state).toBe('ringing');
    expect(events).toContain('call:ringing');
  });

  it('should transition through answered to completed via sequential webhooks', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ sid: 'CA_FULL_001' }),
      text: async () => '{"sid":"CA_FULL_001"}',
    });

    const stateHistory: string[] = [];
    manager.on((e) => { stateHistory.push(e.type); });

    await manager.initiateCall({ toNumber: '+15550002222', fromNumber: '+15559992222' });

    const callSid = 'CA_FULL_001';

    const makeBody = (status: string) =>
      new URLSearchParams({ CallSid: callSid, CallStatus: status, From: '+15559992222', To: '+15550002222' }).toString();

    // Process the full lifecycle: ringing -> in-progress -> completed.
    manager.processWebhook('twilio', makeCtx(makeBody('ringing')));
    manager.processWebhook('twilio', makeCtx(makeBody('in-progress')));
    manager.processWebhook('twilio', makeCtx(makeBody('completed')));

    const call = manager.getActiveCalls()[0];
    expect(call.state).toBe('completed');
    expect(stateHistory).toContain('call:ringing');
    expect(stateHistory).toContain('call:answered');
    expect(stateHistory).toContain('call:ended');
  });

  it('should reject a webhook with an invalid signature and log a warning', async () => {
    const badCtx = {
      method: 'POST' as const,
      url: WEBHOOK_URL,
      headers: { 'x-twilio-signature': 'bad_signature' } as Record<string, string>,
      body: new URLSearchParams({ CallSid: 'CA_BAD', CallStatus: 'ringing' }).toString(),
    };

    // processWebhook logs a warning and returns without processing events.
    const warnSpy = captureCallWarnings();
    try {
      manager.processWebhook('twilio', badCtx);
      await vi.waitFor(() => expect(warnSpy).toHaveBeenCalledExactlyOnceWith('Webhook verification failed'));
    } finally {
      resetLoggerFactory();
    }
  });

  it('should emit call:initiated event when a call is successfully initiated', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ sid: 'CA_EVT_001' }),
      text: async () => '{"sid":"CA_EVT_001"}',
    });

    const events: string[] = [];
    manager.on((e) => { events.push(e.type); });

    await manager.initiateCall({ toNumber: '+15550003333', fromNumber: '+15559993333' });
    expect(events).toContain('call:initiated');
  });
});

// ---------------------------------------------------------------------------
// Suite 3: CallManager + TelnyxVoiceProvider without a public key
// ---------------------------------------------------------------------------

describe('CallManager + TelnyxVoiceProvider without a public key', () => {
  const WEBHOOK_URL = 'https://example.com/voice/webhook/telnyx';

  /** Build an unsigned Telnyx event for the call, as anyone who can reach the webhook URL could post it. */
  function unsignedCtx(eventType: string, payload: Record<string, unknown>) {
    return {
      method: 'POST' as const,
      url: WEBHOOK_URL,
      headers: {} as Record<string, string>,
      body: JSON.stringify({ data: { event_type: eventType, payload: { call_control_id: 'ctrl-unsigned-001', ...payload } } }),
    };
  }

  it('should drop an unsigned key press and an unsigned hangup instead of applying them to the call', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ data: { call_control_id: 'ctrl-unsigned-001', call_session_id: 'sess-unsigned-001' } }),
      text: async () => '{}',
    });
    const provider = new TelnyxVoiceProvider({
      apiKey: 'KEY_test_integration',
      connectionId: 'conn-integration',
      fetchImpl: fetchMock as typeof fetch,
    });
    const manager = new CallManager({
      provider: {
        provider: 'telnyx',
        config: { apiKey: 'KEY_test_integration', connectionId: 'conn-integration', fromNumber: '+15559994444' },
      },
      webhookBaseUrl: 'https://example.com',
    });
    manager.registerProvider(provider);

    const events: string[] = [];
    manager.on((e) => { events.push(e.type); });

    const call = await manager.initiateCall({ toNumber: '+15550004444' });
    expect(call.providerCallId).toBe('ctrl-unsigned-001');

    const warnSpy = captureCallWarnings();
    try {
      manager.processWebhook('telnyx', unsignedCtx('call.dtmf.received', { digit: '1' }));
      manager.processWebhook('telnyx', unsignedCtx('call.hangup', { hangup_cause: 'normal_clearing' }));

      expect(events).not.toContain('call:dtmf');
      expect(events).not.toContain('call:ended');
      expect(call.state).toBe('initiated');
      await vi.waitFor(() => expect(warnSpy).toHaveBeenCalledWith('Webhook verification failed'));
    } finally {
      resetLoggerFactory();
    }
  });

  it('should keep dropping unsigned webhooks when the host sets allowUnverifiedWebhooks on its config object after constructing the provider', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ data: { call_control_id: 'ctrl-unsigned-001', call_session_id: 'sess-unsigned-001' } }),
      text: async () => '{}',
    });
    const config = {
      apiKey: 'KEY_test_integration',
      connectionId: 'conn-integration',
      allowUnverifiedWebhooks: false,
      fetchImpl: fetchMock as typeof fetch,
    };
    const provider = new TelnyxVoiceProvider(config);
    config.allowUnverifiedWebhooks = true;
    const manager = new CallManager({
      provider: {
        provider: 'telnyx',
        config: { apiKey: 'KEY_test_integration', connectionId: 'conn-integration', fromNumber: '+15559994444' },
      },
      webhookBaseUrl: 'https://example.com',
    });
    manager.registerProvider(provider);

    const events: string[] = [];
    manager.on((e) => { events.push(e.type); });

    const call = await manager.initiateCall({ toNumber: '+15550004444' });

    const warnSpy = captureCallWarnings();
    try {
      manager.processWebhook('telnyx', unsignedCtx('call.dtmf.received', { digit: '1' }));
      manager.processWebhook('telnyx', unsignedCtx('call.hangup', { hangup_cause: 'normal_clearing' }));

      expect(events).not.toContain('call:dtmf');
      expect(events).not.toContain('call:ended');
      expect(call.state).toBe('initiated');
      await vi.waitFor(() => expect(warnSpy).toHaveBeenCalledWith('Webhook verification failed'));
    } finally {
      resetLoggerFactory();
    }
  });
});
