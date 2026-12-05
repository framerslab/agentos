/**
 * The page audio's scheduling and capture on a structural audio context in Node: chunks scheduled back to back and
 * reported played when their source ends, a clear that stops a key's chunks and pulls the next start back, capture
 * converted to 16 kHz PCM16, and close. The same audio on a real page is `WebAudioCallAudio.browser.test.ts`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebAudioCallAudio } from '../WebAudioCallAudio.js';

/** A buffer source: started at a time, stopped, ended by the test. */
class FakeSource {
  buffer: { duration: number } | null = null;
  onended: (() => void) | null = null;
  startedAt?: number;
  stopped = false;
  connect = vi.fn();
  disconnect = vi.fn();
  start(at: number): void { this.startedAt = at; }
  stop(): void { this.stopped = true; }
}

/** The worklet node the capture builds; the test posts blocks through its port. */
class FakeWorkletNode {
  static created: FakeWorkletNode[] = [];
  readonly port = { onmessage: null as ((event: { data: Float32Array }) => void) | null, postMessage: vi.fn() };
  connect = vi.fn();
  disconnect = vi.fn();
  constructor(readonly context: unknown, readonly name: string, readonly options: unknown) { FakeWorkletNode.created.push(this); }
}

/** An audio context at 48 kHz whose clock the test sets. */
function fakeContext() {
  const sources: FakeSource[] = [];
  const context = {
    sampleRate: 48_000,
    currentTime: 1,
    destination: {},
    audioWorklet: { addModule: vi.fn(async () => {}) },
    createMediaStreamSource: vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() })),
    createGain: vi.fn(() => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() })),
    createBuffer: vi.fn((_channels: number, length: number, rate: number) => {
      const data = new Float32Array(length);
      return { duration: length / rate, length, getChannelData: () => data };
    }),
    createBufferSource: vi.fn(() => { const source = new FakeSource(); sources.push(source); return source; }),
  };
  return { context: context as unknown as AudioContext, raw: context, sources };
}

afterEach(() => { vi.unstubAllGlobals(); FakeWorkletNode.created.length = 0; });

describe('WebAudioCallAudio scheduling', () => {
  it('schedules chunks back to back at the context rate and reports each played when its source ends', async () => {
    const f = fakeContext();
    const audio = new WebAudioCallAudio({ context: f.context, stream: {} as MediaStream, captureModuleUrl: '/capture-worklet.js' });
    const first = audio.play({ key: '1:1:1', pcm: new Int16Array(3_200), sampleRate: 16_000 });
    const second = audio.play({ key: '1:1:1', pcm: new Int16Array(3_200), sampleRate: 16_000 });
    // A 200 ms chunk at 16 kHz is 9,600 samples at 48 kHz; the second starts as the first ends.
    expect(f.raw.createBuffer).toHaveBeenNthCalledWith(1, 1, 9_600, 48_000);
    expect(f.sources.map((source) => source.startedAt)).toEqual([1, 1.2]);
    f.sources[0]!.onended!();
    expect(await first).toBe(true);
    f.sources[1]!.onended!();
    expect(await second).toBe(true);
    expect(f.sources.every((source) => !source.stopped && source.disconnect.mock.calls.length === 1)).toBe(true);
    // An empty chunk has nothing to schedule and counts as played.
    expect(await audio.play({ key: '1:1:1', pcm: new Int16Array(0), sampleRate: 16_000 })).toBe(true);
  });

  it("stops a cleared key's chunks, leaves another key's, and starts the next chunk where the kept ones end", async () => {
    const f = fakeContext();
    const audio = new WebAudioCallAudio({ context: f.context, stream: {} as MediaStream, captureModuleUrl: '/capture-worklet.js' });
    const kept = audio.play({ key: '1:1:1', pcm: new Int16Array(1_600), sampleRate: 16_000 });
    const dropped = [audio.play({ key: '1:2:1', pcm: new Int16Array(16_000), sampleRate: 16_000 }), audio.play({ key: '1:2:1', pcm: new Int16Array(16_000), sampleRate: 16_000 })];
    audio.clear('1:2:1');
    expect(await Promise.all(dropped)).toEqual([false, false]);
    expect(f.sources.slice(1).every((source) => source.stopped)).toBe(true);
    expect(f.sources[0]!.stopped).toBe(false);
    void audio.play({ key: '1:3:1', pcm: new Int16Array(1_600), sampleRate: 16_000 });
    expect(f.sources[3]!.startedAt).toBeCloseTo(1.1, 6);
    audio.close();
    expect(await kept).toBe(false);
  });
});

describe('WebAudioCallAudio capture', () => {
  it('converts the worklet blocks to PCM16 at the rate asked for, once, and stops', async () => {
    vi.stubGlobal('AudioWorkletNode', FakeWorkletNode);
    const f = fakeContext();
    const audio = new WebAudioCallAudio({ context: f.context, stream: {} as MediaStream, captureModuleUrl: '/capture-worklet.js', blockSize: 960 });
    const frames: Int16Array[] = [];
    await audio.startCapture(16_000, (pcm) => frames.push(pcm));
    await audio.startCapture(16_000, (pcm) => frames.push(pcm));
    expect(f.raw.audioWorklet.addModule).toHaveBeenCalledOnce();
    expect(FakeWorkletNode.created).toHaveLength(1);
    FakeWorkletNode.created[0]!.port.onmessage!({ data: new Float32Array(960).fill(0.5) });
    expect(frames).toHaveLength(1);
    expect(frames[0]!.length).toBe(320);
    expect(frames[0]![0]).toBe(16_384);
    audio.stopCapture();
    expect(FakeWorkletNode.created[0]!.port.postMessage).toHaveBeenCalled();
  });

  it('leaves no capture behind when the worklet module fails to load', async () => {
    vi.stubGlobal('AudioWorkletNode', FakeWorkletNode);
    const f = fakeContext();
    f.raw.audioWorklet.addModule.mockRejectedValueOnce(new Error('module not served'));
    const audio = new WebAudioCallAudio({ context: f.context, stream: {} as MediaStream, captureModuleUrl: '/missing.js' });
    await expect(audio.startCapture(16_000, () => {})).rejects.toThrow('module not served');
    await audio.startCapture(16_000, () => {});
    expect(FakeWorkletNode.created).toHaveLength(1);
  });
});
