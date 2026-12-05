/**
 * The call client's audio on a real page (Chromium and WebKit): `WebAudioCallAudio` captures a tone through the
 * capture worklet as 16 kHz PCM16 and plays the agent's chunks on the page's audio context, reporting each played only
 * once its source has ended; and `VoiceCallClient` over it answers a `playback` receipt only after the chunk has played
 * and a `cleared` receipt for a clear, against a socket the test speaks the server's side of. The protocol against the
 * library's own server is `VoiceCallClient.test.ts`.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { userEvent } from 'vitest/browser';
import { WebAudioCallAudio } from '../WebAudioCallAudio.js';
import { VoiceCallClient, voiceGenerationKey, type CallSocketLike } from '../VoiceCallClient.js';

/** The capture worklet's module, served by the test server as a page serves the built `capture-worklet.js`. */
const captureModuleUrl = new URL('../../../hearing/capture-worklet.ts', import.meta.url).href;

const contexts: AudioContext[] = [];
afterEach(async () => {
  for (const context of contexts.splice(0)) await context.close();
});

/** An audio context started from a click, as a page starts one from its call button. */
async function runningContext(): Promise<AudioContext> {
  const context = new AudioContext(); contexts.push(context);
  const button = document.createElement('button');
  button.textContent = 'Start call';
  document.body.append(button);
  button.addEventListener('click', () => { void context.resume(); }, { once: true });
  await userEvent.click(button);
  button.remove();
  await context.resume();
  await expect.poll(() => context.state, { timeout: 5000 }).toBe('running');
  await expect.poll(() => context.currentTime > 0, { timeout: 5000 }).toBe(true);
  return context;
}

/** A 440 Hz tone as a media stream, as a microphone's would be. */
function toneStream(context: AudioContext): MediaStream {
  const oscillator = context.createOscillator();
  oscillator.frequency.value = 440;
  const gain = context.createGain();
  gain.gain.value = 0.5;
  const destination = context.createMediaStreamDestination();
  oscillator.connect(gain).connect(destination);
  oscillator.start();
  return destination.stream;
}

/** A tone as 16 kHz PCM16. */
function tone(samples: number): Int16Array {
  const pcm = new Int16Array(samples);
  for (let i = 0; i < samples; i += 1) pcm[i] = Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / 16000));
  return pcm;
}

/** The root mean square of PCM16 samples. */
function rms(pcm: Int16Array): number {
  let sum = 0;
  for (const sample of pcm) sum += sample * sample;
  return Math.sqrt(sum / Math.max(1, pcm.length));
}

describe('WebAudioCallAudio', () => {
  it('captures the stream as 16 kHz PCM16 through the capture worklet, and stops', async () => {
    const context = await runningContext();
    const audio = new WebAudioCallAudio({ context, stream: toneStream(context), captureModuleUrl });
    const frames: Int16Array[] = [];
    await audio.startCapture(16000, (pcm) => frames.push(pcm));
    const total = () => frames.reduce((sum, frame) => sum + frame.length, 0);
    await expect.poll(total, { timeout: 5000 }).toBeGreaterThanOrEqual(4800);
    expect(frames.every((frame) => frame instanceof Int16Array)).toBe(true);
    // A block of the context's rate becomes a third of its samples or so at 16 kHz.
    const block = frames[1] ?? frames[0];
    expect(block.length).toBeGreaterThan(0);
    expect(Math.abs(block.length - Math.round((2048 * 16000) / context.sampleRate))).toBeLessThanOrEqual(1);
    const joined = new Int16Array(total()); let offset = 0;
    for (const frame of frames) { joined.set(frame, offset); offset += frame.length; }
    // The tone's amplitude is half of full scale, so its RMS is about 11,585.
    expect(rms(joined.subarray(1600))).toBeGreaterThan(5000);
    audio.stopCapture();
    const stopped = total();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(total()).toBe(stopped);
  });

  it('plays chunks one after another and reports each played once its audio has ended', async () => {
    const context = await runningContext();
    const audio = new WebAudioCallAudio({ context, stream: toneStream(context), captureModuleUrl });
    const started = performance.now();
    const ended: number[] = [];
    const first = audio.play({ key: '1:1:1', pcm: tone(3200), sampleRate: 16000 }).then((played) => { ended.push(performance.now() - started); return played; });
    const second = audio.play({ key: '1:1:1', pcm: tone(3200), sampleRate: 16000 }).then((played) => { ended.push(performance.now() - started); return played; });
    expect(await Promise.all([first, second])).toEqual([true, true]);
    // Each chunk is 200 ms: the first ends after about 200 ms, the second after about 400.
    expect(ended[0]).toBeGreaterThanOrEqual(150);
    expect(ended[1]).toBeGreaterThanOrEqual(350);
    expect(ended[1]).toBeGreaterThan(ended[0]);
  });

  it('drops the playing and the queued chunks of a cleared key at once', async () => {
    const context = await runningContext();
    const audio = new WebAudioCallAudio({ context, stream: toneStream(context), captureModuleUrl });
    const started = performance.now();
    const first = audio.play({ key: '1:1:1', pcm: tone(16000), sampleRate: 16000 });
    const second = audio.play({ key: '1:1:1', pcm: tone(16000), sampleRate: 16000 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    audio.clear('1:1:1');
    expect(await Promise.all([first, second])).toEqual([false, false]);
    // Two seconds of audio were queued; the clear ended both long before the first second.
    expect(performance.now() - started).toBeLessThan(900);
    // The next chunk starts at once, not after the dropped ones.
    const next = performance.now();
    expect(await audio.play({ key: '1:2:1', pcm: tone(1600), sampleRate: 16000 })).toBe(true);
    expect(performance.now() - next).toBeLessThan(700);
  });
});

/** The server's side of a call socket, spoken by the test. */
class PageSocket implements CallSocketLike {
  binaryType = 'blob';
  readyState = 0;
  bufferedAmount = 0;
  readonly sent: (string | Uint8Array)[] = [];
  private readonly listeners = new Map<string, ((event: never) => void)[]>();

  constructor(readonly url: string, readonly protocol: string) {
    setTimeout(() => { this.readyState = 1; this.fire('open', {}); }, 0);
  }

  addEventListener(type: string, listener: (event: never) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  send(data: string | Uint8Array): void {
    this.sent.push(typeof data === 'string' ? data : data.slice());
    // The server ends the call on stop and closes the socket.
    if (typeof data === 'string' && JSON.parse(data).type === 'control' && JSON.parse(data).action.type === 'stop') this.close(1000, 'call ended');
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    setTimeout(() => this.fire('close', { code, reason }), 0);
  }

  /** A text message from the server. */
  text(value: unknown): void { this.fire('message', { data: JSON.stringify(value) }); }

  /** A binary message from the server. */
  binary(pcm: Int16Array): void { this.fire('message', { data: pcm.slice().buffer }); }

  /** The JSON messages the client sent. */
  messages(): { type: string; [key: string]: unknown }[] {
    return this.sent.filter((data): data is string => typeof data === 'string').map((data) => JSON.parse(data));
  }

  /** The binary frames the client sent. */
  frames(): Uint8Array[] { return this.sent.filter((data): data is Uint8Array => typeof data !== 'string'); }

  private fire(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event as never);
  }
}

describe('VoiceCallClient on a page', () => {
  it('plays the agent on the page, acknowledges only what played, answers a clear and uploads the microphone', async () => {
    const context = await runningContext();
    let socket: PageSocket | undefined;
    const client = new VoiceCallClient({
      url: 'wss://media.example.test/web-calls/call-a/media',
      callId: 'call-a',
      credential: { token: 'not-a-real-token', transportEpoch: 2 },
      audio: new WebAudioCallAudio({ context, stream: toneStream(context), captureModuleUrl }),
      socket: (url, protocol) => (socket = new PageSocket(url, protocol)),
    });
    const connecting = client.connect();
    await expect.poll(() => socket?.messages().length ?? 0).toBe(1);
    const page = socket!;
    expect(page.protocol).toBe('agentos.voice.v1');
    expect(page.url).not.toContain('not-a-real-token');
    expect(page.messages()[0]).toEqual({ type: 'authenticate', callId: 'call-a', token: 'not-a-real-token', transportEpoch: 2 });
    const generation = { workerGeneration: 1, inferenceGeneration: 1, transportEpoch: 2 };
    page.text({ type: 'ready', generation, encoding: 'pcm16le', sampleRate: 16000, channels: 1, maxAudioBytes: 3200 });
    await connecting;

    // The microphone goes up as sequenced frames headed by the worker generation and the transport epoch.
    await expect.poll(() => page.frames().length, { timeout: 5000 }).toBeGreaterThanOrEqual(2);
    const headers = page.frames().slice(0, 2).map((frame) => {
      const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
      return [view.getUint32(0, true), view.getUint32(4, true), view.getUint32(8, true), (frame.byteLength - 12) % 2];
    });
    expect(headers).toEqual([[1, 2, 1, 0], [1, 2, 2, 0]]);
    expect(page.frames().every((frame) => frame.byteLength <= 12 + 3200)).toBe(true);

    // A 200 ms chunk is acknowledged once it has played, not when it arrives.
    const announced = performance.now();
    page.text({ type: 'audio', scopeId: 'scope-a', callId: 'call-a', generation, sequence: 1, samples: 3200, sampleRate: 16000, encoding: 'pcm16le', channels: 1 });
    page.binary(tone(3200));
    await expect.poll(() => page.messages().filter((message) => message.type === 'playback').length, { timeout: 5000 }).toBe(1);
    expect(performance.now() - announced).toBeGreaterThanOrEqual(150);
    expect(page.messages().find((message) => message.type === 'playback')).toEqual({ type: 'playback', generation, sequence: 1, playedSamples: 3200, sampleRate: 16000 });

    // A one-second chunk cleared while it plays is answered and never acknowledged.
    page.text({ type: 'audio', scopeId: 'scope-a', callId: 'call-a', generation, sequence: 2, samples: 16000, sampleRate: 16000, encoding: 'pcm16le', channels: 1 });
    page.binary(tone(16000));
    await new Promise((resolve) => setTimeout(resolve, 100));
    page.text({ type: 'clear', generation, clearId: 1 });
    await expect.poll(() => page.messages().filter((message) => message.type === 'cleared')).toEqual([{ type: 'cleared', generation, clearId: 1 }]);
    // A chunk of the cleared generation that lands after the clear is dropped too.
    page.text({ type: 'audio', scopeId: 'scope-a', callId: 'call-a', generation, sequence: 3, samples: 1600, sampleRate: 16000, encoding: 'pcm16le', channels: 1 });
    page.binary(tone(1600));
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(page.messages().filter((message) => message.type === 'playback').map((message) => message.sequence)).toEqual([1]);

    // The next generation plays.
    const next = { ...generation, inferenceGeneration: 2 };
    page.text({ type: 'generation', generation: next });
    page.text({ type: 'audio', scopeId: 'scope-a', callId: 'call-a', generation: next, sequence: 1, samples: 1600, sampleRate: 16000, encoding: 'pcm16le', channels: 1 });
    page.binary(tone(1600));
    await expect.poll(() => page.messages().filter((message) => message.type === 'playback').length, { timeout: 5000 }).toBe(2);
    expect(voiceGenerationKey(page.messages().filter((message) => message.type === 'playback')[1].generation as never)).toBe('1:2:2');

    const closed = await client.stop();
    expect(closed).toEqual({ code: 1000, reason: 'call ended' });
    expect(page.messages().filter((message) => message.type === 'control')).toEqual([{ type: 'control', action: { type: 'stop' } }]);
    expect(client.state).toBe('closed');
  });
});
