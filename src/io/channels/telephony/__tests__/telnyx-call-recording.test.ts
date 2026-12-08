/**
 * @fileoverview Recording a live Telnyx call the way a phone capability pack does: the capability's `control` is the
 * provider, `startRecording` sends Telnyx's `record_start`, and the handle settles from the carrier's signed
 * `call.recording.saved` (or `call.recording.error`) webhook, as its manager processes it. A webhook whose signature
 * does not verify settles nothing; a recording stopped, or whose call hung up, that is never saved rejects at the
 * deadline. The recording's URL reaches the handle alone: no manager event carries it.
 */

import { generateKeyPairSync, sign } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CallManager, type CallManagerEvent } from '../CallManager.js';
import { TelnyxVoiceProvider } from '../providers/telnyx.js';
import type { ICallControl } from '../ICallControl.js';
import type { CallCapabilityPayload } from '../capabilities.js';
import type { WebhookContext } from '../types.js';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const PUBLIC_KEY = publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64');
const OTHER_KEY = generateKeyPairSync('ed25519').privateKey;
const LEG = 'v3:leg-1';
const RECORDING_URL = 'https://files.example/recording.wav?X-Amz-Signature=secret';

interface RecordedRequest {
  method: string;
  url: string;
  body: Record<string, unknown>;
}

/** A `fetch` that records each request and answers Telnyx's `{ data: { result: 'ok' } }` with `status`. */
function recordingFetch() {
  const requests: RecordedRequest[] = [];
  let status = 200;
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    requests.push({ method: init?.method ?? 'GET', url: String(input), body: JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown> });
    return new Response(JSON.stringify(status < 300 ? { data: { result: 'ok' } } : { errors: [] }), { status });
  });
  return { requests, fetchImpl, answer: (next: number) => { status = next; } };
}

/** A Telnyx webhook for the call, signed with Ed25519 over `{timestamp}|{body}` (by another key when `forged`). */
function telnyxEvent(eventType: string, id: string, payload: Record<string, unknown> = {}, forged = false): WebhookContext {
  const body = JSON.stringify({ data: { record_type: 'event', event_type: eventType, id, occurred_at: '2026-12-08T06:00:43.000Z', payload: { call_control_id: LEG, call_session_id: 'session-1', ...payload } } });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = sign(null, Buffer.from(`${timestamp}|${body}`), forged ? OTHER_KEY : privateKey).toString('base64');
  return { method: 'POST', url: 'https://example.test/voice/webhook/telnyx', headers: { 'telnyx-timestamp': timestamp, 'telnyx-signature-ed25519': signature }, body };
}

/**
 * Telnyx's `call.recording.saved`, as its reference shows it, for a 42.5 s recording that began `startedMsAgo` before now
 * (just now by default).
 */
const saved = (id = 'evt-saved', forged = false, url = RECORDING_URL, startedMsAgo = 0) => {
  // One reading of the clock, so the recording is 42.5 s long to the millisecond.
  const started = Date.now() - startedMsAgo;
  return telnyxEvent('call.recording.saved', id, {
    recording_started_at: new Date(started).toISOString(),
    recording_ended_at: new Date(started + 42_500).toISOString(),
    channels: 'dual',
    recording_urls: { mp3: null, wav: url },
    public_recording_urls: { mp3: null, wav: null },
  }, forged);
};

/** A live inbound call of a carrier-profile Telnyx provider, and the control a capability is given for it. */
async function liveCall(fetchImpl?: typeof fetch) {
  const http = recordingFetch();
  const provider = new TelnyxVoiceProvider({ apiKey: 'key', connectionId: 'connection', publicKey: PUBLIC_KEY, protocol: 'carrier', fetchImpl: fetchImpl ?? http.fetchImpl });
  const manager = new CallManager({ provider: { provider: 'mock' }, inboundPolicy: 'open', eventHandling: 'carrier' });
  manager.registerProvider(provider);
  const call = manager.handleInboundCall({ provider: 'telnyx', providerCallId: LEG, fromNumber: '+15550000001', toNumber: '+15550000002' });
  expect(call).not.toBeNull();
  const events: CallManagerEvent[] = [];
  manager.on((event) => {
    events.push(event);
  });
  const payload: CallCapabilityPayload = { capability: 'call-recording-probe', create: async (context) => context.control };
  manager.registerCapability(payload);
  const control = (await manager.useCapability(call!.callId, 'call-recording-probe')) as ICallControl;
  return { http, provider, manager, control, events };
}

/** Whether a promise has settled, read after the queued work has run. */
async function settled(promise: Promise<unknown>): Promise<boolean> {
  let done = false;
  promise.then(() => { done = true; }, () => { done = true; });
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
  return done;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('Telnyx call recording through a capability context', () => {
  it("sends record_start as Telnyx documents it, and settles the handle from the signed call.recording.saved with the WAV's URL and duration", async () => {
    const { http, manager, control, events } = await liveCall();
    try {
      expect(control.capabilities.has('record')).toBe(true);
      const handle = await control.startRecording!({ providerCallId: LEG, channels: 'dual' });
      expect(http.requests).toEqual([
        { method: 'POST', url: 'https://api.telnyx.com/v2/calls/v3:leg-1/actions/record_start', body: { format: 'wav', channels: 'dual', command_id: expect.any(String) } },
      ]);
      expect(await settled(handle.completed)).toBe(false);

      manager.processWebhook('telnyx', saved());
      const artifact = { recordingId: handle.recordingId, durationMs: 42_500, contentType: 'audio/wav', source: { uri: RECORDING_URL } };
      await expect(handle.completed).resolves.toEqual(artifact);
      // A stop after the save sends nothing and gives the same artifact.
      await expect(handle.stop()).resolves.toEqual(artifact);
      await expect(control.stopRecording!({ providerCallId: LEG, recordingId: handle.recordingId })).resolves.toEqual(artifact);
      expect(http.requests).toHaveLength(1);

      // The manager reports the save with the recording's id and length, never its URL.
      expect(events.filter(({ type }) => type === 'call:recording').map(({ data }) => data)).toEqual([
        { state: 'saved', recordingId: handle.recordingId, durationSeconds: 42.5 },
      ]);
      expect(JSON.stringify(events)).not.toContain('files.example');

      // A mono recording is a single channel; with the first saved, the call can record again.
      const next = await control.startRecording!({ providerCallId: LEG });
      expect(http.requests[1]?.body).toEqual({ format: 'wav', channels: 'single', command_id: expect.any(String) });
      expect(next.recordingId).not.toBe(handle.recordingId);
    } finally {
      manager.dispose();
    }
  });

  it('stops once for any number of stops, waits for the save, and refuses a second recording while one runs', async () => {
    const { http, manager, control } = await liveCall();
    try {
      const handle = await control.startRecording!({ providerCallId: LEG });
      await expect(control.startRecording!({ providerCallId: LEG })).rejects.toThrow(/already/);
      expect(http.requests).toHaveLength(1);

      const first = handle.stop();
      const second = control.stopRecording!({ providerCallId: LEG, recordingId: handle.recordingId });
      await vi.waitFor(() => expect(http.requests).toHaveLength(2));
      expect(http.requests[1]).toEqual({ method: 'POST', url: 'https://api.telnyx.com/v2/calls/v3:leg-1/actions/record_stop', body: { command_id: expect.any(String) } });
      expect(await settled(first)).toBe(false);

      manager.processWebhook('telnyx', saved());
      const [a, b] = await Promise.all([first, second]);
      expect(a).toEqual(b);
      expect(a.source).toEqual({ uri: RECORDING_URL });
      expect(http.requests).toHaveLength(2);
      await expect(control.stopRecording!({ providerCallId: LEG, recordingId: 'another' })).rejects.toThrow(/no recording/);
    } finally {
      manager.dispose();
    }
  });

  it('fails closed: a webhook whose signature does not verify settles nothing, even parsed without the manager', async () => {
    const { provider, manager, control, events } = await liveCall();
    try {
      const handle = await control.startRecording!({ providerCallId: LEG });
      manager.processWebhook('telnyx', saved('evt-forged', true));
      // A host that parses a webhook without verifying it reaches no recording either.
      provider.parseWebhookEvent(saved('evt-forged-2', true));
      expect(await settled(handle.completed)).toBe(false);
      expect(events.filter(({ type }) => type === 'call:recording')).toEqual([]);

      manager.processWebhook('telnyx', saved('evt-saved'));
      await expect(handle.completed).resolves.toMatchObject({ durationMs: 42_500 });
    } finally {
      manager.dispose();
    }
  });

  it('rejects the handle on call.recording.error, on a save with no URL, and at the deadline when a stopped recording is never saved', async () => {
    const { http, manager, control, events } = await liveCall();
    try {
      const failed = await control.startRecording!({ providerCallId: LEG });
      manager.processWebhook('telnyx', telnyxEvent('call.recording.error', 'evt-error', { reason: 'storage' }));
      await expect(failed.completed).rejects.toThrow(/recording failed/);
      await expect(failed.stop()).rejects.toThrow(/recording failed/);
      expect(events.filter(({ type }) => type === 'call:recording').map(({ data }) => data)).toEqual([{ state: 'failed', recordingId: failed.recordingId }]);

      const empty = await control.startRecording!({ providerCallId: LEG });
      manager.processWebhook('telnyx', telnyxEvent('call.recording.saved', 'evt-empty', { recording_urls: { mp3: null, wav: null } }));
      await expect(empty.completed).rejects.toThrow(/no file/);

      vi.useFakeTimers();
      const lost = await control.startRecording!({ providerCallId: LEG });
      const stopping = lost.stop();
      void stopping.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(299_000);
      expect(await settled(lost.completed)).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(lost.completed).rejects.toThrow(/not saved/);
      await expect(stopping).rejects.toThrow(/not saved/);
      expect(http.requests.map(({ url }) => url.split('/').pop())).toEqual(['record_start', 'record_start', 'record_start', 'record_stop']);
    } finally {
      manager.dispose();
    }
  });

  it('waits for the save from the hangup on, as Telnyx stops a recording when the call ends', async () => {
    vi.useFakeTimers();
    const { manager, control } = await liveCall();
    try {
      const handle = await control.startRecording!({ providerCallId: LEG });
      manager.processWebhook('telnyx', telnyxEvent('call.hangup', 'evt-hangup', { hangup_cause: 'normal_clearing' }));
      await vi.advanceTimersByTimeAsync(60_000);
      // The save after the hangup still settles the handle.
      manager.processWebhook('telnyx', saved());
      await expect(handle.completed).resolves.toMatchObject({ recordingId: handle.recordingId, source: { uri: RECORDING_URL } });

      const unsaved = new TelnyxVoiceProvider({ apiKey: 'key', connectionId: 'connection', publicKey: PUBLIC_KEY, protocol: 'carrier', fetchImpl: recordingFetch().fetchImpl });
      const orphan = await unsaved.startRecording({ providerCallId: 'v3:leg-2' });
      unsaved.parseWebhookEvent({ ...telnyxEvent('call.hangup', 'evt-hangup-2', { call_control_id: 'v3:leg-2', hangup_cause: 'normal_clearing' }) });
      const outcome = orphan.completed.catch((error: Error) => error);
      await vi.advanceTimersByTimeAsync(300_000);
      expect(await outcome).toMatchObject({ message: expect.stringMatching(/not saved/) });
    } finally {
      manager.dispose();
    }
  });

  it('lets a stop whose record_stop request hangs settle as the recording is saved', async () => {
    const answered = vi.fn<typeof fetch>(async (input) => (String(input).endsWith('/record_stop')
      ? new Promise<Response>(() => {})
      : new Response(JSON.stringify({ data: { result: 'ok' } }), { status: 200 })));
    const { manager, control } = await liveCall(answered);
    try {
      const handle = await control.startRecording!({ providerCallId: LEG });
      const stopping = handle.stop();
      await vi.waitFor(() => expect(answered).toHaveBeenCalledTimes(2));
      manager.processWebhook('telnyx', saved());
      await expect(stopping).resolves.toMatchObject({ recordingId: handle.recordingId, source: { uri: RECORDING_URL } });
    } finally {
      manager.dispose();
    }
  });

  it('starts the save wait as the stop request is sent, so a request that never answers frees the call at the deadline, and a refused one lets a later stop retry', async () => {
    vi.useFakeTimers();
    let stopStatus: number | 'hang' = 'hang';
    const answered = vi.fn<typeof fetch>(async (input) => {
      if (String(input).endsWith('/record_stop')) {
        if (stopStatus === 'hang') return new Promise<Response>(() => {});
        return new Response('{}', { status: stopStatus });
      }
      return new Response(JSON.stringify({ data: { result: 'ok' } }), { status: 200 });
    });
    const { manager, control } = await liveCall(answered);
    try {
      const hung = await control.startRecording!({ providerCallId: LEG });
      const stopping = hung.stop().catch((error: Error) => error);
      await vi.advanceTimersByTimeAsync(300_000);
      await expect(hung.completed).rejects.toThrow(/not saved/);
      expect(await stopping).toMatchObject({ message: expect.stringMatching(/not saved/) });

      // The call records again; a refused stop request leaves no wait behind, and the next stop sends the request again.
      const refused = await control.startRecording!({ providerCallId: LEG });
      stopStatus = 422;
      await expect(refused.stop()).rejects.toThrow(/422/);
      await vi.advanceTimersByTimeAsync(300_000);
      expect(await settled(refused.completed)).toBe(false);
      stopStatus = 200;
      const retried = refused.stop();
      void retried.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(0);
      expect(answered.mock.calls.filter(([input]) => String(input).endsWith('/record_stop'))).toHaveLength(3);
      manager.processWebhook('telnyx', saved('evt-saved-retried'));
      await expect(retried).resolves.toMatchObject({ recordingId: refused.recordingId });
    } finally {
      manager.dispose();
    }
  });

  it("lets no save of an earlier recording, delivered again or late, complete a later recording's handle", async () => {
    const { manager, control, events } = await liveCall();
    try {
      const first = await control.startRecording!({ providerCallId: LEG });
      manager.processWebhook('telnyx', saved('evt-saved-a', false, 'https://files.example/a.wav'));
      await expect(first.completed).resolves.toMatchObject({ source: { uri: 'https://files.example/a.wav' } });

      const second = await control.startRecording!({ providerCallId: LEG });
      // The first recording's save, delivered again.
      manager.processWebhook('telnyx', saved('evt-saved-a', false, 'https://files.example/a.wav'));
      // A save of a recording that began ten minutes before the second was asked for.
      manager.processWebhook('telnyx', saved('evt-saved-old', false, 'https://files.example/old.wav', 600_000));
      expect(await settled(second.completed)).toBe(false);

      // The second recording's own save completes it.
      manager.processWebhook('telnyx', saved('evt-saved-b', false, 'https://files.example/b.wav'));
      await expect(second.completed).resolves.toMatchObject({ recordingId: second.recordingId, source: { uri: 'https://files.example/b.wav' } });
      expect(events.filter(({ type }) => type === 'call:recording').map(({ data }) => (data as { recordingId?: string }).recordingId))
        .toEqual([first.recordingId, undefined, second.recordingId]);
    } finally {
      manager.dispose();
    }
  });

  it('gives a save parsed again (a durable retry) the outcome it gave first, settling nothing twice', async () => {
    const { provider, manager, control } = await liveCall();
    try {
      const handle = await control.startRecording!({ providerCallId: LEG });
      const webhook = saved('evt-saved-retry');
      const first = provider.parseWebhookEvent(webhook).events;
      const again = provider.parseWebhookEvent(webhook).events;
      expect(first).toHaveLength(1);
      expect(first[0]).toMatchObject({ kind: 'call-recording-saved', recordingId: handle.recordingId, durationSeconds: 42.5 });
      // The retry carries the same recording and the same event id, for the manager's own deduplication.
      expect(again[0]).toMatchObject({ kind: 'call-recording-saved', recordingId: handle.recordingId, durationSeconds: 42.5, eventId: first[0]!.eventId });
      await expect(handle.completed).resolves.toMatchObject({ recordingId: handle.recordingId });
    } finally {
      manager.dispose();
    }
  });

  it('refuses bad input before any request, and a refused record_start with its status, leaving the call free to record', async () => {
    const { http, manager, control } = await liveCall();
    try {
      await expect(control.startRecording!({ providerCallId: LEG, channels: 'stereo' as 'dual' })).rejects.toThrow(TypeError);
      expect(http.requests).toEqual([]);
      http.answer(422);
      const refused = await control.startRecording!({ providerCallId: LEG }).catch((error: Error) => error);
      expect(refused).toBeInstanceOf(Error);
      expect((refused as Error).message).toMatch(/422/);
      http.answer(200);
      await expect(control.startRecording!({ providerCallId: LEG })).resolves.toMatchObject({ recordingId: expect.any(String) });
    } finally {
      manager.dispose();
    }
  });
});
