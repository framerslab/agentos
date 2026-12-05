/**
 * The call client against the library's own call server: `WebSocketCallServer` over HTTP upgrade, with the real call
 * binding, credentials, durable manager and pipeline behind it (`transportFixture`), and the client's audio a fake
 * whose playback the test finishes or a clear drops. The socket is the `ws` package's, which sends the `Origin` header
 * the server checks.
 */
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { describe, expect, it, vi } from 'vitest';
import { WebSocketCallServer } from '../../../voice-platform/WebSocketCallServer.js';
import { transportFixture } from '../../../voice-platform/__tests__/transportFixtures.js';
import { VoiceCallClient, voiceGenerationKey, type CallSocketLike, type VoiceCallAudio, type VoiceCallAudioChunk } from '../VoiceCallClient.js';

/** A microphone the test speaks into and a speaker whose chunks the test plays out or a clear drops. */
function fakeAudio() {
  let onFrame: ((pcm: Int16Array) => void) | undefined;
  const plays: { chunk: VoiceCallAudioChunk; finish(played: boolean): void }[] = [];
  const clears: string[] = [];
  const audio = {
    startCapture: vi.fn(async (_rate: number, listener: (pcm: Int16Array) => void) => { onFrame = listener; }),
    stopCapture: vi.fn(() => { onFrame = undefined; }),
    play: vi.fn((chunk: VoiceCallAudioChunk) => new Promise<boolean>((resolve) => { plays.push({ chunk, finish: resolve }); })),
    clear: vi.fn((key: string) => { clears.push(key); for (const entry of plays) if (entry.chunk.key === key) entry.finish(false); }),
    close: vi.fn(),
  } satisfies VoiceCallAudio;
  return { audio, plays, clears, speak: (pcm: Int16Array) => onFrame?.(pcm) };
}

/** The call server on a local port, one client socket whose sends are recorded, and the teardown. */
async function fixture() {
  const call = await transportFixture();
  const http = createServer((_req, res) => { res.writeHead(404); res.end(); });
  const server = new WebSocketCallServer({ maxConnections: 4, resolveCall: (id, origin) => id === 'call-a' && origin === call.seed.clientOrigin ? call.binding : undefined });
  http.on('upgrade', (request, socket, head) => server.handleUpgrade(request, socket, head));
  http.listen(0, '127.0.0.1'); await once(http, 'listening');
  const url = `ws://127.0.0.1:${(http.address() as AddressInfo).port}/web-calls/call-a/media`;
  const sent: (string | Uint8Array)[] = [];
  const sockets: WebSocket[] = [];
  const socket = (target: string, protocol: string): CallSocketLike => {
    const ws = new WebSocket(target, protocol, { origin: call.seed.clientOrigin }); sockets.push(ws);
    const send = ws.send.bind(ws);
    ws.send = ((data: string | Uint8Array) => { sent.push(data); send(data); }) as typeof ws.send;
    return ws as unknown as CallSocketLike;
  };
  const audio = fakeAudio();
  const client = async (token?: string) => {
    const grant = await call.grant();
    return new VoiceCallClient({ url, callId: 'call-a', credential: { token: token ?? grant.token, transportEpoch: grant.transportEpoch }, audio: audio.audio, socket });
  };
  /** The JSON messages the client sent, parsed. */
  const messages = () => sent.filter((data): data is string => typeof data === 'string').map((data) => JSON.parse(data) as { type: string; [key: string]: unknown });
  const frames = () => sent.filter((data): data is Uint8Array => typeof data !== 'string');
  const close = async () => {
    for (const ws of sockets) ws.terminate();
    await server.close(); await call.runtime.stopSession();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  };
  return { call, url, sent, messages, frames, audio, client, close };
}

/** A tone as PCM16. */
function tone(samples: number): Int16Array {
  const pcm = new Int16Array(samples);
  for (let i = 0; i < samples; i += 1) pcm[i] = Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / 16000));
  return pcm;
}

describe('VoiceCallClient against WebSocketCallServer', () => {
  it('authenticates in its first frame, never in the URL, and uploads sequenced frames of the size ready names', async () => {
    const f = await fixture(); try {
      const client = await f.client();
      const ready = await client.connect();
      expect(ready).toMatchObject({ sampleRate: 16000, maxAudioBytes: 3200 });
      expect(client.state).toBe('open');
      expect(f.url).not.toContain('?');
      const [first] = f.messages();
      expect(first).toMatchObject({ type: 'authenticate', callId: 'call-a', transportEpoch: expect.any(Number) });
      expect(f.sent[0]).toBe(JSON.stringify(first));
      expect(f.audio.audio.startCapture).toHaveBeenCalledWith(16000, expect.any(Function));

      f.audio.speak(tone(2000));
      await vi.waitFor(() => expect(f.call.stt.pushAudioScoped).toHaveBeenCalledTimes(2));
      const pushed = vi.mocked(f.call.stt.pushAudioScoped).mock.calls.map(([frame]) => frame);
      expect(pushed.map((frame) => frame.samples.length)).toEqual([1600, 400]);
      expect(pushed.map((frame) => frame.sequence)).toEqual([1, 2]);
      expect(f.frames().map((frame) => new DataView(frame.buffer, frame.byteOffset).getUint32(8, true))).toEqual([1, 2]);
      expect(f.call.interrupted).toEqual([]);
    } finally { await f.close(); }
  });

  it('acknowledges an agent chunk only once its audio has played, and the call then listens again', async () => {
    const f = await fixture(); try {
      const client = await f.client();
      const played: unknown[] = []; client.on('agent_audio', (event) => played.push(event));
      await client.connect();
      f.call.turn();
      await vi.waitFor(() => expect(f.audio.plays).toHaveLength(1));
      const [{ chunk }] = f.audio.plays;
      expect(chunk.pcm).toHaveLength(320); expect(chunk.sampleRate).toBe(16000);
      expect(f.call.runtime.state).toBe('speaking');
      // Sent is not played: no receipt leaves until the speaker has played the chunk.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(f.messages().filter((message) => message.type === 'playback')).toEqual([]);
      expect(f.call.runtime.state).toBe('speaking');

      f.audio.plays[0].finish(true);
      await vi.waitFor(() => expect(f.call.runtime.state).toBe('listening'));
      const receipts = f.messages().filter((message) => message.type === 'playback');
      expect(receipts).toHaveLength(1);
      expect(receipts[0]).toMatchObject({ sequence: expect.any(Number), playedSamples: 320, sampleRate: 16000 });
      expect(voiceGenerationKey(receipts[0].generation as never)).toBe(chunk.key);
      expect(played).toEqual([{ generation: receipts[0].generation, sequence: receipts[0].sequence, samples: 320 }]);
    } finally { await f.close(); }
  });

  it('answers a clear once the generation is dropped, and never plays or acknowledges the chunk it cleared', async () => {
    const f = await fixture(); try {
      const client = await f.client();
      const cleared: unknown[] = []; client.on('cleared', (event) => cleared.push(event));
      await client.connect();
      const generation = f.call.binding.generation;
      // The clear overtakes the chunk's writes: the client gets the announcement, the clear, then the chunk's PCM.
      const sending = f.call.binding.sendAudio({ scopeId: 'scope-a', callId: 'call-a', generation, sequence: 1, audio: Buffer.alloc(640), format: 'pcm', container: 'raw', sampleRate: 16000, durationMs: 20, text: '' });
      const clearing = f.call.binding.clearPlayback(generation);
      const [sent, done] = await Promise.allSettled([sending, clearing]);
      expect(done.status).toBe('fulfilled');
      expect(sent).toMatchObject({ status: 'rejected', reason: expect.objectContaining({ message: 'audio cancelled' }) });
      expect(f.audio.clears).toEqual([voiceGenerationKey(generation)]);
      expect(f.messages().filter((message) => message.type === 'cleared')).toEqual([{ type: 'cleared', generation, clearId: expect.any(Number) }]);
      expect(cleared).toEqual([{ generation }]);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(f.audio.audio.play).not.toHaveBeenCalled();
      expect(f.messages().filter((message) => message.type === 'playback')).toEqual([]);
      expect(client.state).toBe('open'); expect(f.call.binding.state).toBe('open');
    } finally { await f.close(); }
  });

  it('holds the microphone back while muted and tells the call each change', async () => {
    const f = await fixture(); try {
      const client = await f.client(); await client.connect();
      client.mute();
      f.audio.speak(tone(320));
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(f.frames()).toHaveLength(0);
      client.unmute();
      f.audio.speak(tone(320));
      await vi.waitFor(() => expect(f.frames()).toHaveLength(1));
      expect(f.messages().filter((message) => message.type === 'control')).toEqual([
        { type: 'control', action: { type: 'mute' } },
        { type: 'control', action: { type: 'unmute' } },
      ]);
      expect(f.call.binding.state).toBe('open');
    } finally { await f.close(); }
  });

  it('sends typed text as a user turn and refuses text the call would drop', async () => {
    const f = await fixture(); try {
      const client = await f.client(); await client.connect();
      const items: unknown[] = []; f.call.runtime.on('conversation_item_added', ({ item }: { item: unknown }) => items.push(item));
      expect(() => client.sendText('   ')).toThrow(RangeError);
      client.sendText('Book a table.');
      await vi.waitFor(() => expect(items).toEqual([{ role: 'user', text: 'Book a table.', source: 'text', endpointReason: 'manual' }]));
    } finally { await f.close(); }
  });

  it('ends the call on stop, and the socket closes', async () => {
    const f = await fixture(); try {
      const client = await f.client();
      const closes: unknown[] = []; client.on('close', (event) => closes.push(event));
      await client.connect();
      const closed = await client.stop();
      expect(f.messages().filter((message) => message.type === 'control')).toEqual([{ type: 'control', action: { type: 'stop' } }]);
      expect(closed).toEqual({ code: expect.any(Number), reason: expect.any(String) });
      expect(closes).toEqual([closed]);
      expect(client.state).toBe('closed');
      expect(f.audio.audio.stopCapture).toHaveBeenCalled();
      expect(f.audio.audio.close).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(f.call.binding.state).not.toBe('open'));
    } finally { await f.close(); }
  });

  it('rejects connect when the server refuses the credential', async () => {
    const f = await fixture(); try {
      const client = await f.client('not-a-real-token');
      await expect(client.connect()).rejects.toThrow(/before ready/);
      expect(client.state).toBe('closed');
      expect(f.audio.audio.startCapture).not.toHaveBeenCalled();
    } finally { await f.close(); }
  });
});
