/**
 * The call client's edges against a socket the test speaks the server's side of: messages that arrive while the
 * microphone is still starting, and `stop()` when no socket opened or the socket never closes.
 */
import { describe, expect, it, vi } from 'vitest';
import { VoiceCallClient, type CallSocketLike, type VoiceCallAudio, type VoiceCallAudioChunk } from '../VoiceCallClient.js';

/** The server's side of a call socket; `closes: false` makes one that never reports its close. */
class ServerSocket implements CallSocketLike {
  binaryType = 'blob';
  readyState = 0;
  readonly sent: (string | Uint8Array)[] = [];
  private readonly listeners = new Map<string, ((event: never) => void)[]>();

  constructor(private readonly closes = true) {
    setTimeout(() => { this.readyState = 1; this.fire('open', {}); }, 0);
  }

  addEventListener(type: string, listener: (event: never) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  send(data: string | Uint8Array): void { this.sent.push(data); }

  closedWith?: { code: number; reason: string };

  close(code = 1000, reason = ''): void {
    this.closedWith ??= { code, reason };
    if (this.readyState === 3 || !this.closes) return;
    this.readyState = 3;
    setTimeout(() => this.fire('close', { code, reason }), 0);
  }

  text(value: unknown): void { this.fire('message', { data: JSON.stringify(value) }); }

  binary(pcm: Int16Array): void { this.fire('message', { data: pcm.slice().buffer }); }

  private fire(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event as never);
  }
}

/** A microphone that starts when the test lets it, and a speaker that records what it is given. */
function heldAudio() {
  let release!: () => void;
  const started = new Promise<void>((resolve) => { release = resolve; });
  const plays: VoiceCallAudioChunk[] = [];
  const audio = {
    startCapture: vi.fn(async () => started),
    stopCapture: vi.fn(),
    play: vi.fn(async (chunk: VoiceCallAudioChunk) => { plays.push(chunk); return true; }),
    clear: vi.fn(),
    close: vi.fn(),
  } satisfies VoiceCallAudio;
  return { audio, plays, release };
}

const credential = { token: 'not-a-real-token', transportEpoch: 1 };
const ready = { type: 'ready', generation: { workerGeneration: 1, inferenceGeneration: 1, transportEpoch: 1 }, encoding: 'pcm16le', sampleRate: 16000, channels: 1, maxAudioBytes: 3200 };

/** Whether a promise settles within `ms`. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | 'hung'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([promise, new Promise<'hung'>((resolve) => { timer = setTimeout(() => resolve('hung'), ms); })]); }
  finally { clearTimeout(timer); }
}

describe('VoiceCallClient protocol edges', () => {
  it("takes the server's messages that arrive after ready while the microphone is still starting", async () => {
    const held = heldAudio();
    let socket: ServerSocket | undefined;
    const messages: unknown[] = [];
    const client = new VoiceCallClient({ url: 'wss://media.example.test/web-calls/call-a/media', callId: 'call-a', credential, audio: held.audio, socket: () => (socket = new ServerSocket()) });
    client.on('message', (message) => messages.push(message));
    const connecting = client.connect();
    await vi.waitFor(() => expect(socket?.sent).toHaveLength(1));
    socket!.text(ready);
    // The server goes on at once: a generation notice, the agent's first chunk and a session message.
    const next = { workerGeneration: 1, inferenceGeneration: 2, transportEpoch: 1 };
    socket!.text({ type: 'generation', generation: next });
    socket!.text({ type: 'audio', scopeId: 'scope-a', callId: 'call-a', generation: next, sequence: 1, samples: 320, sampleRate: 16000, encoding: 'pcm16le', channels: 1 });
    socket!.binary(new Int16Array(320));
    socket!.text({ type: 'agent_thinking' });
    held.release();
    await expect(connecting).resolves.toMatchObject({ sampleRate: 16000 });
    expect(client.generation).toEqual(next);
    expect(held.plays.map((chunk) => chunk.key)).toEqual(['1:2:1']);
    expect(messages).toEqual([{ type: 'agent_thinking' }]);
    await vi.waitFor(() => expect(socket!.sent.filter((data) => typeof data === 'string' && data.includes('"playback"'))).toHaveLength(1));
    expect(client.state).toBe('open');
  });

  it('resolves stop() at once when the socket factory threw', async () => {
    const held = heldAudio();
    const closes: unknown[] = [];
    const client = new VoiceCallClient({ url: 'wss://media.example.test/web-calls/call-a/media', callId: 'call-a', credential, audio: held.audio, socket: () => { throw new SyntaxError('invalid URL'); } });
    client.on('close', (event) => closes.push(event));
    await expect(client.connect()).rejects.toThrow('invalid URL');
    expect(await within(client.stop(), 500)).toEqual({ code: 1000, reason: '' });
    expect(closes).toEqual([{ code: 1000, reason: '' }]);
    expect(client.state).toBe('closed');
  });

  it('resolves stop() after its grace when the socket never reports its close', async () => {
    const held = heldAudio();
    let socket: ServerSocket | undefined;
    const client = new VoiceCallClient({ url: 'wss://media.example.test/web-calls/call-a/media', callId: 'call-a', credential, audio: held.audio, socket: () => (socket = new ServerSocket(false)) });
    const connecting = client.connect();
    await vi.waitFor(() => expect(socket?.sent).toHaveLength(1));
    socket!.text(ready); held.release(); await connecting;
    expect(await within(client.stop(), 4_000)).toEqual({ code: 1000, reason: 'client stop' });
    expect(socket!.sent.filter((data) => typeof data === 'string' && data.includes('"stop"'))).toHaveLength(1);
    expect(client.state).toBe('closed');
    expect(held.audio.close).toHaveBeenCalledOnce();
  });

  /** A client the server has answered ready, with its errors collected. */
  async function opened() {
    const held = heldAudio(); held.release();
    let socket: ServerSocket | undefined;
    const errors: string[] = [];
    const client = new VoiceCallClient({ url: 'wss://media.example.test/web-calls/call-a/media', callId: 'call-a', credential, audio: held.audio, socket: () => (socket = new ServerSocket()) });
    client.on('error', ({ error }) => errors.push(error.message));
    const connecting = client.connect();
    await vi.waitFor(() => expect(socket?.sent).toHaveLength(1));
    socket!.text(ready);
    await connecting;
    return { client, socket: socket!, errors, held };
  }

  const announce = (samples: number) => ({ type: 'audio', scopeId: 'scope-a', callId: 'call-a', generation: ready.generation, sequence: 1, samples, sampleRate: 16000, encoding: 'pcm16le', channels: 1 });

  it.each([
    ['audio with no announcement', (s: ServerSocket) => s.binary(new Int16Array(4)), 'audio with no announcement'],
    ['audio whose length is not its announcement\'s', (s: ServerSocket) => { s.text(announce(8)); s.binary(new Int16Array(4)); }, 'length is not its announcement'],
    ['a second announcement before the first has its audio', (s: ServerSocket) => { s.text(announce(8)); s.text(announce(8)); }, 'before the last one had its audio'],
    ['a malformed announcement', (s: ServerSocket) => s.text({ ...announce(8), encoding: 'opus' }), 'malformed audio announcement'],
    ['a malformed clear', (s: ServerSocket) => s.text({ type: 'clear', generation: ready.generation, clearId: 0 }), 'malformed clear'],
    ['a malformed generation notice', (s: ServerSocket) => s.text({ type: 'generation', generation: { workerGeneration: -1 } }), 'malformed generation notice'],
    ['text that is not JSON', (s: ServerSocket) => (s as unknown as { fire(type: string, event: unknown): void }).fire('message', { data: 'not json' }), 'not JSON'],
    ['JSON that is not an object', (s: ServerSocket) => s.text([1, 2]), 'not an object'],
  ])('reports %s from the server and closes the socket', async (_name, send, message) => {
    const { client, socket, errors, held } = await opened();
    send(socket);
    expect(errors).toEqual([expect.stringContaining(message)]);
    expect(socket.closedWith).toEqual({ code: 4000, reason: 'protocol error' });
    await vi.waitFor(() => expect(client.state).toBe('closed'));
    expect(held.audio.play).not.toHaveBeenCalled();
  });

  it('rejects connect and closes when the audio throws as it starts', async () => {
    const held = heldAudio();
    held.audio.startCapture.mockImplementation(() => { throw new Error('no microphone'); });
    let socket: ServerSocket | undefined;
    const client = new VoiceCallClient({ url: 'wss://media.example.test/web-calls/call-a/media', callId: 'call-a', credential, audio: held.audio, socket: () => (socket = new ServerSocket()) });
    const connecting = client.connect();
    await vi.waitFor(() => expect(socket?.sent).toHaveLength(1));
    socket!.text(ready);
    await expect(within(connecting, 500)).rejects.toThrow('no microphone');
    expect(socket!.closedWith).toEqual({ code: 4000, reason: 'connect failed' });
  });

  it('rejects connect on a malformed ready, and sends nothing before it is open', async () => {
    const held = heldAudio();
    let socket: ServerSocket | undefined;
    const client = new VoiceCallClient({ url: 'wss://media.example.test/web-calls/call-a/media', callId: 'call-a', credential, audio: held.audio, socket: () => (socket = new ServerSocket()) });
    client.mute();
    expect(() => client.sendText('hello')).toThrow(/not open/);
    const connecting = client.connect();
    await expect(client.connect()).rejects.toThrow(/already/);
    await vi.waitFor(() => expect(socket?.sent).toHaveLength(1));
    socket!.text({ ...ready, maxAudioBytes: 3 });
    await expect(connecting).rejects.toThrow('no valid ready');
    expect(socket!.sent).toHaveLength(1);
    expect(held.audio.startCapture).not.toHaveBeenCalled();
  });

  it('refuses a malformed call id, token or transport epoch', () => {
    const audio = heldAudio().audio;
    const url = 'wss://media.example.test/web-calls/call-a/media';
    expect(() => new VoiceCallClient({ url, callId: 'bad id', credential, audio })).toThrow(RangeError);
    expect(() => new VoiceCallClient({ url, callId: 'call-a', credential: { token: '', transportEpoch: 1 }, audio })).toThrow(RangeError);
    expect(() => new VoiceCallClient({ url, callId: 'call-a', credential: { token: 'not-a-real-token', transportEpoch: 0 }, audio })).toThrow(RangeError);
  });
});
