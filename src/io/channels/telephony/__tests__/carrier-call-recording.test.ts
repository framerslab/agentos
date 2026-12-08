/**
 * @fileoverview Recording a live Twilio or Plivo call the way a phone capability pack does: the capability's `control`
 * is the provider, `startRecording` sends the carrier's documented start request, and the handle settles once a read
 * of the carrier's recording resource gives the file, after a stop or the call's verified end. No webhook settles a
 * recording: an end whose signature does not verify starts nothing, and a recording never saved rejects at the
 * deadline. A stop whose request never answers, or that the carrier refuses because the call ended unseen, still finds
 * a saved file; a read that never answers is given up and read again; a call that ends while the start is sent is
 * waited for from its end; and a recording that reaches Plivo's limit is read on a call that goes on.
 */

import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CallManager } from '../CallManager.js';
import { TwilioVoiceProvider } from '../providers/twilio.js';
import { PlivoVoiceProvider, computePlivoV3Signature } from '../providers/plivo.js';
import type { ICallControl } from '../ICallControl.js';
import type { CallCapabilityPayload } from '../capabilities.js';
import type { WebhookContext } from '../types.js';

const TWILIO_TOKEN = 'twilio-fixture-token';
const TWILIO_CALL = `CA${'a'.repeat(32)}`;
const TWILIO_RECORDINGS = ['b', 'c', 'd', 'e', 'f'].map((digit) => `RE${digit.repeat(32)}`);
const TWILIO_API = 'https://api.twilio.com/2010-04-01/Accounts/ACfixture';

const PLIVO_TOKEN = 'plivo-fixture-token';
const PLIVO_CALL = '3a2e4c90-dcee-4931-8a59-f123ab507e60';
const PLIVO_RECORDINGS = ['4', '5', '6', '7', '8'].map((digit) => `${digit}8dfaf60-3b2a-11e3`);
const PLIVO_API = 'https://api.plivo.com/v1/Account/MAfixture';
const plivoFile = (recordingId: string) => `https://media.plivo.com/v1/Account/MAfixture/Recording/${recordingId}.wav`;

/** A request the provider sent: its method, URL and body text. */
interface SentRequest {
  method: string;
  url: string;
  body: string;
}

/**
 * A carrier's REST API as each provider's recording requests reach it. `startStatus` and `stopStatus` answer the start
 * and stop requests (`'hang'` never answers), and a start waits for `startGate` when it is set; `saved` lists the
 * recordings whose file the carrier has, with their length in seconds; `status` overrides what a Twilio read reports
 * (`'absent'`), and `mediaUrl` the `media_url` of a completed one; the next `hangReads` reads never answer. `signals`
 * holds each read's abort signal.
 */
function carrierApi(carrier: 'twilio' | 'plivo') {
  const requests: SentRequest[] = [];
  const state = {
    startStatus: 200,
    stopStatus: 200 as number | 'hang',
    noId: false,
    saved: new Map<string, number>(),
    status: undefined as string | undefined,
    startGate: undefined as Promise<void> | undefined,
    hangReads: 0,
    mediaUrl: undefined as string | undefined,
  };
  const signals: AbortSignal[] = [];
  let started = 0;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const request = { method: init?.method ?? 'GET', url: String(input), body: typeof init?.body === 'string' ? init.body : '' };
    requests.push(request);
    const { method, url } = request;
    if (method === 'GET' && init?.signal) signals.push(init.signal);
    if (method === 'GET' && state.hangReads > 0) {
      state.hangReads -= 1;
      return new Promise<Response>(() => {});
    }
    if (carrier === 'twilio') {
      if (method === 'POST' && url.endsWith('/Recordings.json')) {
        if (state.startGate) await state.startGate;
        if (state.startStatus !== 200) return json({ code: 21220 }, state.startStatus);
        return json(state.noId ? { status: 'in-progress' } : { sid: TWILIO_RECORDINGS[started++], status: 'in-progress', duration: null }, 201);
      }
      if (method === 'POST' && /\/Calls\/[^/]+\/Recordings\/RE[0-9a-f]+\.json$/.test(url)) {
        if (state.stopStatus === 'hang') return new Promise<Response>(() => {});
        return state.stopStatus === 200 ? json({ status: 'stopped' }) : json({ code: 21220 }, state.stopStatus);
      }
      const read = /\/Recordings\/(RE[0-9a-f]+)\.json$/.exec(url);
      if (method === 'GET' && read) {
        const seconds = state.saved.get(read[1]!);
        return json({
          sid: read[1], status: state.status ?? (seconds === undefined ? 'processing' : 'completed'), duration: seconds === undefined ? null : String(seconds),
          media_url: state.mediaUrl ?? `http://api.twilio.com/2010-04-01/Accounts/ACfixture/Recordings/${read[1]}`,
        });
      }
      if (method === 'POST' && url.endsWith(`/Calls/${TWILIO_CALL}.json`)) return json({ status: 'completed' });
    } else {
      if (method === 'POST' && url.endsWith('/Record/')) {
        if (state.startGate) await state.startGate;
        if (state.startStatus !== 200) return json({ error: 'refused' }, state.startStatus);
        const recordingId = PLIVO_RECORDINGS[started++]!;
        return json(state.noId ? { message: 'call recording started' } : { url: plivoFile(recordingId), message: 'call recording started', recording_id: recordingId, api_id: 'api-1' }, 202);
      }
      if (method === 'DELETE' && url.endsWith('/Record/')) {
        if (state.stopStatus === 'hang') return new Promise<Response>(() => {});
        return state.stopStatus === 200 ? new Response(null, { status: 204 }) : json({ error: 'refused' }, state.stopStatus);
      }
      const read = /\/Recording\/([^/]+)\/$/.exec(url);
      if (method === 'GET' && read) {
        const seconds = state.saved.get(read[1]!);
        if (seconds === undefined) return json({ error: 'not found' }, 404);
        return json({
          recording_id: read[1], call_uuid: PLIVO_CALL, recording_url: plivoFile(read[1]!), recording_format: 'wav', recording_type: 'normal',
          recording_duration_ms: `${seconds * 1000}.00000`, recording_start_ms: '1765180800000.00000', recording_end_ms: '1765180842500.00000',
        });
      }
      if (method === 'DELETE' && url.endsWith(`/Call/${PLIVO_CALL}/`)) return new Response(null, { status: 204 });
    }
    return json({ error: 'unexpected request' }, 500);
  });
  return { requests, state, fetchImpl, signals };
}

/** A Twilio status callback for the call, signed with HMAC-SHA1 over the URL and the sorted fields (by another token when `forged`). */
function twilioEnd(forged = false): WebhookContext {
  const url = 'https://example.test/voice/webhook/twilio';
  const fields = { CallSid: TWILIO_CALL, AccountSid: 'ACfixture', CallStatus: 'completed', Direction: 'inbound', CallDuration: '61', ApiVersion: '2010-04-01' };
  const body = new URLSearchParams(fields).toString();
  let signed = url;
  for (const key of Object.keys(fields).sort()) signed += key + fields[key as keyof typeof fields];
  return { method: 'POST', url, body, headers: { 'x-twilio-signature': createHmac('sha1', forged ? 'another-token' : TWILIO_TOKEN).update(signed).digest('base64') } };
}

/** Plivo's hangup callback for the call, signed with the V3 scheme (by another token when `forged`). */
function plivoEnd(forged = false): WebhookContext {
  const url = 'https://example.test/voice/webhook/plivo';
  const fields = { CallUUID: PLIVO_CALL, CallStatus: 'completed', Event: 'Hangup', Direction: 'inbound', HangupCause: 'NORMAL_CLEARING' };
  const nonce = 'nonce-end';
  return {
    method: 'POST', url, body: new URLSearchParams(fields).toString(),
    headers: { 'x-plivo-signature-v3-nonce': nonce, 'x-plivo-signature-v3': computePlivoV3Signature('POST', url, nonce, forged ? 'another-token' : PLIVO_TOKEN, fields) },
  };
}

const CARRIERS = {
  twilio: {
    callId: TWILIO_CALL,
    recordings: TWILIO_RECORDINGS,
    provider: (fetchImpl: typeof fetch) => new TwilioVoiceProvider({ accountSid: 'ACfixture', authToken: TWILIO_TOKEN, protocol: 'carrier', fetchImpl }),
    end: twilioEnd,
    isStop: ({ method, url }: SentRequest) => method === 'POST' && /\/Calls\/[^/]+\/Recordings\/RE[0-9a-f]+\.json$/.test(url),
    isRead: ({ method }: SentRequest) => method === 'GET',
    file: (recordingId: string) => `${TWILIO_API}/Recordings/${recordingId}.wav`,
  },
  plivo: {
    callId: PLIVO_CALL,
    recordings: PLIVO_RECORDINGS,
    provider: (fetchImpl: typeof fetch) => new PlivoVoiceProvider({ authId: 'MAfixture', authToken: PLIVO_TOKEN, protocol: 'carrier', fetchImpl }),
    end: plivoEnd,
    isStop: ({ method, url }: SentRequest) => method === 'DELETE' && url.endsWith('/Record/'),
    isRead: ({ method }: SentRequest) => method === 'GET',
    file: plivoFile,
  },
} as const;

/** A live inbound call of a carrier-profile provider, and the control a capability is given for it. */
async function liveCall(carrier: 'twilio' | 'plivo') {
  const api = carrierApi(carrier);
  const provider = CARRIERS[carrier].provider(api.fetchImpl);
  const manager = new CallManager({ provider: { provider: 'mock' }, inboundPolicy: 'open', eventHandling: 'carrier' });
  manager.registerProvider(provider);
  const call = manager.handleInboundCall({ provider: carrier, providerCallId: CARRIERS[carrier].callId, fromNumber: '+15550000001', toNumber: '+15550000002' });
  expect(call).not.toBeNull();
  const payload: CallCapabilityPayload = { capability: 'call-recording-probe', create: async (context) => context.control };
  manager.registerCapability(payload);
  const control = (await manager.useCapability(call!.callId, 'call-recording-probe')) as ICallControl;
  return { api, provider, manager, control };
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

describe('Twilio call recording through a capability context', () => {
  it("starts a recording on the call's Recordings resource, stops it once, and settles from the Recording read as completed with the WAV's media URL", async () => {
    vi.useFakeTimers();
    const { api, manager, control } = await liveCall('twilio');
    try {
      expect([...control.capabilities].sort()).toEqual(['record', 'transfer']);
      const handle = await control.startRecording!({ providerCallId: TWILIO_CALL, channels: 'dual' });
      expect(handle.recordingId).toBe(TWILIO_RECORDINGS[0]);
      expect(api.requests).toEqual([{ method: 'POST', url: `${TWILIO_API}/Calls/${TWILIO_CALL}/Recordings.json`, body: 'RecordingChannels=dual' }]);

      // Nothing is read while the recording runs.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(api.requests).toHaveLength(1);

      const first = handle.stop();
      const second = control.stopRecording!({ providerCallId: TWILIO_CALL, recordingId: handle.recordingId });
      await vi.advanceTimersByTimeAsync(0);
      expect(api.requests[1]).toEqual({ method: 'POST', url: `${TWILIO_API}/Calls/${TWILIO_CALL}/Recordings/${handle.recordingId}.json`, body: 'Status=stopped' });

      // Twilio shows the stopped recording as processing until its file is ready.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(api.requests[2]).toEqual({ method: 'GET', url: `${TWILIO_API}/Recordings/${handle.recordingId}.json`, body: '' });
      expect(await settled(first)).toBe(false);

      api.state.saved.set(handle.recordingId, 42);
      await vi.advanceTimersByTimeAsync(2_000);
      const artifact = { recordingId: handle.recordingId, durationMs: 42_000, contentType: 'audio/wav', source: { uri: `${TWILIO_API}/Recordings/${handle.recordingId}.wav` } };
      await expect(first).resolves.toEqual(artifact);
      await expect(second).resolves.toEqual(artifact);
      expect(api.requests.filter(CARRIERS.twilio.isStop)).toHaveLength(1);

      // A saved recording is read no more, and a later stop gives its outcome again.
      const sent = api.requests.length;
      await vi.advanceTimersByTimeAsync(120_000);
      expect(api.requests).toHaveLength(sent);
      await expect(control.stopRecording!({ providerCallId: TWILIO_CALL, recordingId: handle.recordingId })).resolves.toEqual(artifact);

      // The call records again, mono by default.
      const next = await control.startRecording!({ providerCallId: TWILIO_CALL });
      expect(next.recordingId).toBe(TWILIO_RECORDINGS[1]);
      expect(api.requests.at(-1)).toEqual({ method: 'POST', url: `${TWILIO_API}/Calls/${TWILIO_CALL}/Recordings.json`, body: 'RecordingChannels=mono' });
    } finally {
      manager.dispose();
    }
  });

  it('rejects a recording Twilio reports absent, and a start answered with no recording SID', async () => {
    vi.useFakeTimers();
    const { api, manager, control } = await liveCall('twilio');
    try {
      const handle = await control.startRecording!({ providerCallId: TWILIO_CALL });
      api.state.status = 'absent';
      const stopping = handle.stop();
      void stopping.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(handle.completed).rejects.toThrow(/Twilio reported the recording failed: absent/);
      await expect(stopping).rejects.toThrow(/absent/);

      api.state.noId = true;
      await expect(control.startRecording!({ providerCallId: TWILIO_CALL })).rejects.toThrow(/no recording SID/);
    } finally {
      manager.dispose();
    }
  });

  it("settles a recording Twilio stored externally with its media_url and the type its extension names", async () => {
    vi.useFakeTimers();
    const { api, manager, control } = await liveCall('twilio');
    try {
      const handle = await control.startRecording!({ providerCallId: TWILIO_CALL });
      const external = 'https://recordings.example.com/calls/external-recording.mp3?version=2';
      api.state.mediaUrl = external;
      api.state.saved.set(handle.recordingId, 30);
      const stopping = handle.stop();
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(stopping).resolves.toEqual({ recordingId: handle.recordingId, durationMs: 30_000, contentType: 'audio/mpeg', source: { uri: external } });
    } finally {
      manager.dispose();
    }
  });
});

describe('Plivo call recording through a capability context', () => {
  it("records a WAV for up to 24 hours, stops that recording by its file URL, and settles once Plivo lists the recording with its URL", async () => {
    vi.useFakeTimers();
    const { api, manager, control } = await liveCall('plivo');
    try {
      expect([...control.capabilities].sort()).toEqual(['dtmf', 'record']);
      const handle = await control.startRecording!({ providerCallId: PLIVO_CALL, channels: 'dual' });
      expect(handle.recordingId).toBe(PLIVO_RECORDINGS[0]);
      expect(api.requests.map(({ method, url, body }) => ({ method, url, body: JSON.parse(body) as unknown }))).toEqual([
        { method: 'POST', url: `${PLIVO_API}/Call/${PLIVO_CALL}/Record/`, body: { time_limit: 86_400, file_format: 'wav', record_channel_type: 'stereo' } },
      ]);

      const stopping = handle.stop();
      await vi.advanceTimersByTimeAsync(0);
      expect(api.requests[1]).toEqual({ method: 'DELETE', url: `${PLIVO_API}/Call/${PLIVO_CALL}/Record/`, body: JSON.stringify({ URL: plivoFile(handle.recordingId) }) });

      // Plivo answers 404 for the recording until its file is stored.
      await vi.advanceTimersByTimeAsync(1_000 + 2_000);
      expect(api.requests.slice(2)).toEqual([
        { method: 'GET', url: `${PLIVO_API}/Recording/${handle.recordingId}/`, body: '' },
        { method: 'GET', url: `${PLIVO_API}/Recording/${handle.recordingId}/`, body: '' },
      ]);
      expect(await settled(stopping)).toBe(false);

      api.state.saved.set(handle.recordingId, 42.5);
      await vi.advanceTimersByTimeAsync(4_000);
      const artifact = { recordingId: handle.recordingId, durationMs: 42_500, contentType: 'audio/wav', source: { uri: plivoFile(handle.recordingId) } };
      await expect(stopping).resolves.toEqual(artifact);
      await expect(handle.completed).resolves.toEqual(artifact);

      const next = await control.startRecording!({ providerCallId: PLIVO_CALL });
      expect(JSON.parse(api.requests.at(-1)!.body)).toEqual({ time_limit: 86_400, file_format: 'wav', record_channel_type: 'mono' });
      expect(next.recordingId).toBe(PLIVO_RECORDINGS[1]);
    } finally {
      manager.dispose();
    }
  });

  it('refuses a call it knows only by its request before any request, and a start answered with no recording id', async () => {
    const { api, provider, manager, control } = await liveCall('plivo');
    try {
      await expect(provider.startRecording({ providerCallId: 'request:5b40a428-bfc7-4daf-9d06-726c558bf3b8' })).rejects.toThrow(/no live leg/);
      expect(api.requests).toEqual([]);
      api.state.noId = true;
      await expect(control.startRecording!({ providerCallId: PLIVO_CALL })).rejects.toThrow(/no recording id/);
    } finally {
      manager.dispose();
    }
  });

  it("reads a recording that reached Plivo's 24-hour limit on a call that goes on, and frees the call", async () => {
    vi.useFakeTimers();
    const api = carrierApi('plivo');
    const provider = CARRIERS.plivo.provider(api.fetchImpl);
    const handle = await provider.startRecording({ providerCallId: PLIVO_CALL });
    // Nothing is read while it records.
    await vi.advanceTimersByTimeAsync(86_400_000 - 1);
    expect(api.requests.filter(CARRIERS.plivo.isRead)).toEqual([]);
    api.state.saved.set(handle.recordingId, 86_400);
    await vi.advanceTimersByTimeAsync(1 + 1_000);
    await expect(handle.completed).resolves.toMatchObject({ recordingId: handle.recordingId, durationMs: 86_400_000 });
    // Plivo stopped it: a stop sends nothing, and the call records again.
    await expect(handle.stop()).resolves.toMatchObject({ recordingId: handle.recordingId });
    expect(api.requests.filter(CARRIERS.plivo.isStop)).toEqual([]);
    await expect(provider.startRecording({ providerCallId: PLIVO_CALL })).resolves.toMatchObject({ recordingId: PLIVO_RECORDINGS[1] });
  });
});

describe.each(['twilio', 'plivo'] as const)('%s call recording, whichever way it ends', (carrier) => {
  const { callId, recordings, end, isStop, isRead, file } = CARRIERS[carrier];

  it("reads the file from the call's verified end on, with no stop, and a forged end starts nothing, even parsed without the manager", async () => {
    vi.useFakeTimers();
    const { api, provider, manager, control } = await liveCall(carrier);
    try {
      const handle = await control.startRecording!({ providerCallId: callId });
      manager.processWebhook(carrier, end(true));
      provider.parseWebhookEvent(end(true));
      await vi.advanceTimersByTimeAsync(300_000);
      expect(api.requests.filter(isRead)).toEqual([]);
      expect(await settled(handle.completed)).toBe(false);

      manager.processWebhook(carrier, end());
      await vi.advanceTimersByTimeAsync(1_000);
      expect(api.requests.filter(isRead)).toHaveLength(1);
      // The carrier stopped the recording with the call: a stop sends nothing and waits for the file.
      const stopping = handle.stop();
      api.state.saved.set(handle.recordingId, 61);
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(stopping).resolves.toEqual({ recordingId: handle.recordingId, durationMs: 61_000, contentType: 'audio/wav', source: { uri: file(handle.recordingId) } });
      expect(api.requests.filter(isStop)).toEqual([]);
    } finally {
      manager.dispose();
    }
  });

  it("reads the file after the provider's own hangup", async () => {
    vi.useFakeTimers();
    const { api, provider, manager, control } = await liveCall(carrier);
    try {
      const handle = await control.startRecording!({ providerCallId: callId });
      await provider.hangupCall({ providerCallId: callId });
      api.state.saved.set(handle.recordingId, 3);
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(handle.completed).resolves.toMatchObject({ recordingId: handle.recordingId, durationMs: 3_000 });
    } finally {
      manager.dispose();
    }
  });

  it('rejects a stopped recording never saved at the deadline, reads one whose stop request never answers, and frees the call', async () => {
    vi.useFakeTimers();
    const { api, manager, control } = await liveCall(carrier);
    try {
      const lost = await control.startRecording!({ providerCallId: callId });
      const stopping = lost.stop();
      void stopping.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(299_000);
      expect(await settled(lost.completed)).toBe(false);
      expect(api.requests.filter(isRead).length).toBeGreaterThan(5);
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(lost.completed).rejects.toThrow(/not saved in time/);
      await expect(stopping).rejects.toThrow(/not saved in time/);
      const reads = api.requests.filter(isRead).length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(api.requests.filter(isRead)).toHaveLength(reads);

      // A stop request that never answers: the recording is read all the same, and settles once the carrier has its file.
      api.state.stopStatus = 'hang';
      const hung = await control.startRecording!({ providerCallId: callId });
      expect(hung.recordingId).toBe(recordings[1]);
      const hanging = hung.stop();
      api.state.saved.set(hung.recordingId, 7);
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(hanging).resolves.toMatchObject({ recordingId: hung.recordingId, durationMs: 7_000 });

      // One whose file never comes rejects at the deadline, and the call records again.
      const never = await control.startRecording!({ providerCallId: callId });
      const waiting = never.stop().catch((error: Error) => error);
      await vi.advanceTimersByTimeAsync(300_000);
      expect(await waiting).toMatchObject({ message: expect.stringMatching(/not saved in time/) });
      await expect(control.startRecording!({ providerCallId: callId })).resolves.toMatchObject({ recordingId: recordings[3] });
    } finally {
      manager.dispose();
    }
  });

  it('rejects a refused stop with its status once a read finds the recording still running, leaving no wait behind, so a later stop sends the request again', async () => {
    vi.useFakeTimers();
    const { api, manager, control } = await liveCall(carrier);
    try {
      const handle = await control.startRecording!({ providerCallId: callId });
      api.state.stopStatus = 422;
      await expect(handle.stop()).rejects.toThrow(/422/);
      // One read, at the refusal, found no file: the recording still runs, and nothing more is read.
      expect(api.requests.filter(isRead)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(300_000);
      expect(await settled(handle.completed)).toBe(false);
      expect(api.requests.filter(isRead)).toHaveLength(1);

      api.state.stopStatus = 200;
      const retried = handle.stop();
      api.state.saved.set(handle.recordingId, 9);
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(retried).resolves.toMatchObject({ recordingId: handle.recordingId, durationMs: 9_000 });
      expect(api.requests.filter(isStop)).toHaveLength(2);
    } finally {
      manager.dispose();
    }
  });

  it('settles a refused stop from the file when the call ended unseen and the carrier has saved the recording', async () => {
    vi.useFakeTimers();
    const { api, manager, control } = await liveCall(carrier);
    try {
      const handle = await control.startRecording!({ providerCallId: callId });
      // No end callback reached the provider: the carrier refuses the stop of a call that is gone, and has the file.
      api.state.stopStatus = 404;
      api.state.saved.set(handle.recordingId, 12);
      await expect(handle.stop()).resolves.toEqual({ recordingId: handle.recordingId, durationMs: 12_000, contentType: 'audio/wav', source: { uri: file(handle.recordingId) } });
      api.state.stopStatus = 200;
      await expect(control.startRecording!({ providerCallId: callId })).resolves.toMatchObject({ recordingId: recordings[1] });
    } finally {
      manager.dispose();
    }
  });

  it('aborts a read that never answers and reads again, so a stalled read costs one attempt', async () => {
    vi.useFakeTimers();
    const { api, manager, control } = await liveCall(carrier);
    try {
      const handle = await control.startRecording!({ providerCallId: callId });
      api.state.hangReads = 1;
      api.state.saved.set(handle.recordingId, 5);
      const stopping = handle.stop();
      // The first read, at 1 s, never answers: it is aborted at 11 s, and the next read, 2 s later, finds the file.
      await vi.advanceTimersByTimeAsync(12_999);
      expect(await settled(stopping)).toBe(false);
      expect(api.signals[0]!.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      await expect(stopping).resolves.toMatchObject({ recordingId: handle.recordingId, durationMs: 5_000 });
      expect(api.requests.filter(isRead)).toHaveLength(2);
    } finally {
      manager.dispose();
    }
  });

  it("waits for the file from the call's end when the call ends while the start is sent, and gives up a start that never answers", async () => {
    vi.useFakeTimers();
    const { api, provider, manager, control } = await liveCall(carrier);
    try {
      let answer!: () => void;
      api.state.startGate = new Promise<void>((resolve) => { answer = resolve; });
      const starting = control.startRecording!({ providerCallId: callId });
      await vi.advanceTimersByTimeAsync(0);
      provider.parseWebhookEvent(end());
      // The start answers 30 s after the call's end: its file is awaited for the 270 s left, and a stop sends nothing.
      await vi.advanceTimersByTimeAsync(30_000);
      answer();
      const handle = await starting;
      const stopping = handle.stop();
      void stopping.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(269_000);
      expect(await settled(handle.completed)).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(handle.completed).rejects.toThrow(/not saved in time/);
      await expect(stopping).rejects.toThrow(/not saved in time/);
      expect(api.requests.filter(isStop)).toEqual([]);

      // A start that never answers is given up 300 s after the call's end, which frees the call.
      api.state.startGate = new Promise<void>(() => {});
      const unanswered = control.startRecording!({ providerCallId: callId }).catch((error: Error) => error);
      await vi.advanceTimersByTimeAsync(0);
      provider.parseWebhookEvent(end());
      await vi.advanceTimersByTimeAsync(299_000);
      expect(await settled(unanswered)).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await unanswered).toMatchObject({ message: expect.stringMatching(/not saved in time/) });
      api.state.startGate = undefined;
      await expect(control.startRecording!({ providerCallId: callId })).resolves.toMatchObject({ recordingId: recordings[1] });
    } finally {
      manager.dispose();
    }
  });

  it('refuses bad input and a second recording before any request, and a refused start with its status, leaving the call free to record', async () => {
    const { api, manager, control } = await liveCall(carrier);
    try {
      await expect(control.startRecording!({ providerCallId: callId, channels: 'stereo' as 'dual' })).rejects.toThrow(TypeError);
      await expect(control.startRecording!({ providerCallId: '' })).rejects.toThrow(TypeError);
      expect(api.requests).toEqual([]);

      api.state.startStatus = 422;
      await expect(control.startRecording!({ providerCallId: callId })).rejects.toThrow(/422/);
      api.state.startStatus = 200;
      const handle = await control.startRecording!({ providerCallId: callId });
      const sent = api.requests.length;
      await expect(control.startRecording!({ providerCallId: callId })).rejects.toThrow(/already/);
      expect(api.requests).toHaveLength(sent);
      await expect(control.stopRecording!({ providerCallId: callId, recordingId: 'another' })).rejects.toThrow(/no recording/);
      expect(handle.recordingId).toBe(recordings[0]);
    } finally {
      manager.dispose();
    }
  });
});
