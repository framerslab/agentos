import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPvAudioBackend, loadNodeAudioBackend, type PvRecorderLike, type PvSpeakerLike } from '../backends.js';

/** PvRecorder and PvSpeaker as their published declarations shape them, recording what the backend does. */
function picovoice(recorderRate = 16_000) {
  const recorders: FakeRecorder[] = [];
  const speakers: FakeSpeaker[] = [];
  class FakeRecorder implements PvRecorderLike {
    readonly sampleRate = recorderRate;
    started = false; released = false; reads = 0;
    stopThrows = false;
    private pending?: (frame: Int16Array) => void;
    private failing?: (error: Error) => void;
    constructor(readonly frameLength: number, readonly deviceIndex?: number) { recorders.push(this); }
    start(): void { this.started = true; }
    stop(): void { this.started = false; this.pending?.(new Int16Array(0)); if (this.stopThrows) throw new Error('recorder busy'); }
    read(): Promise<Int16Array> { this.reads += 1; return new Promise((resolve, reject) => { this.pending = resolve; this.failing = reject; }); }
    /** The device fails the read waiting on it. */
    fail(error: Error): void { const failing = this.failing; this.pending = undefined; this.failing = undefined; failing?.(error); }
    /** The device delivers one frame to the read waiting for it. */
    deliver(frame: Int16Array): void { const pending = this.pending; this.pending = undefined; pending?.(frame); }
    release(): void { this.released = true; }
  }
  class FakeSpeaker implements PvSpeakerLike {
    started = false; released = false; readonly written: number[] = [];
    /** The most samples one write takes, as a buffer with that much room would; unset, all of them. */
    static cap = Number.POSITIVE_INFINITY;
    static failStart = false;
    constructor(readonly sampleRate: number, readonly bitsPerSample: number, readonly options?: { bufferSizeSecs?: number; deviceIndex?: number }) { speakers.push(this); }
    start(): void { if (FakeSpeaker.failStart) { FakeSpeaker.failStart = false; throw new Error('no output device'); } this.started = true; }
    stop(): void { this.started = false; }
    write(pcm: ArrayBuffer): number {
      const accepted = Math.min(pcm.byteLength / 2, FakeSpeaker.cap);
      this.written.push(accepted);
      return accepted;
    }
    release(): void { this.released = true; }
  }
  return { classes: { PvRecorder: FakeRecorder, PvSpeaker: FakeSpeaker }, recorders, speakers, FakeSpeaker };
}

afterEach(() => { vi.useRealTimers(); });

describe('the PvRecorder and PvSpeaker backend', () => {
  it('reads the recorder frame by frame, and frees it on stop', async () => {
    const pv = picovoice();
    const backend = createPvAudioBackend(pv.classes);
    const frames: Int16Array[] = [];
    await backend.startCapture((pcm) => frames.push(pcm), { sampleRate: 16_000, frameLength: 320 });
    const [recorder] = pv.recorders;
    expect(recorder).toMatchObject({ frameLength: 320, deviceIndex: -1, started: true });
    recorder!.deliver(new Int16Array(320).fill(7));
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    expect(frames[0]![0]).toBe(7);
    await backend.stopCapture();
    expect(recorder).toMatchObject({ started: false, released: true });
  });

  it('ends a capture whose read fails, frees the device, says so, and starts again on the next call', async () => {
    const pv = picovoice();
    const backend = createPvAudioBackend(pv.classes);
    const errors: Error[] = [];
    await backend.startCapture(() => {}, { onError: (error) => errors.push(error) });
    pv.recorders[0]!.fail(new Error('device lost'));
    await vi.waitFor(() => expect(errors.map((error) => error.message)).toEqual(['device lost']));
    expect(pv.recorders[0]).toMatchObject({ started: false, released: true });
    await backend.startCapture(() => {});
    expect(pv.recorders).toHaveLength(2);
    expect(pv.recorders[1]!.started).toBe(true);
    await backend.release();
  });

  it('converts a recorder of another rate to the rate asked for', async () => {
    const pv = picovoice(48_000);
    const backend = createPvAudioBackend(pv.classes);
    const frames: Int16Array[] = [];
    await backend.startCapture((pcm) => frames.push(pcm), { sampleRate: 16_000, frameLength: 960 });
    pv.recorders[0]!.deliver(new Int16Array(960).fill(1_000));
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    expect(frames[0]!.length).toBe(320);
    expect(frames[0]![0]).toBe(1_000);
    await backend.release();
  });

  it('writes PCM16 to a speaker opened at its rate, drains on its playout clock, and drops the buffer on stop', async () => {
    vi.useFakeTimers();
    const pv = picovoice();
    const backend = createPvAudioBackend(pv.classes);
    await backend.play(new Int16Array(4_800), 24_000);
    const [speaker] = pv.speakers;
    expect(speaker).toMatchObject({ sampleRate: 24_000, bitsPerSample: 16, started: true, options: { bufferSizeSecs: 10, deviceIndex: -1 } });
    expect(speaker!.written).toEqual([4_800]);
    let drained = false;
    void backend.drain().then(() => { drained = true; });
    await vi.advanceTimersByTimeAsync(150);
    expect(drained).toBe(false);
    await vi.advanceTimersByTimeAsync(60);
    expect(drained).toBe(true);
    await backend.play(new Int16Array(24_000), 24_000);
    await backend.stopPlayback();
    expect(speaker).toMatchObject({ started: false, released: true });
    // The next block opens the speaker again, at the block's rate.
    await backend.play(new Int16Array(160), 16_000);
    expect(pv.speakers).toHaveLength(2);
    expect(pv.speakers[1]).toMatchObject({ sampleRate: 16_000, started: true });
    await backend.release();
    expect(pv.speakers[1]!.released).toBe(true);
  });
});

describe('the PvRecorder and PvSpeaker backend at its edges', () => {
  it('lets the audio before a rate change play before it opens a speaker at the new rate', async () => {
    vi.useFakeTimers();
    const pv = picovoice();
    const backend = createPvAudioBackend(pv.classes);
    await backend.play(new Int16Array(4_800), 24_000);
    let switched = false;
    void backend.play(new Int16Array(160), 16_000).then(() => { switched = true; });
    await vi.advanceTimersByTimeAsync(150);
    expect(switched).toBe(false);
    expect(pv.speakers[0]!.released).toBe(false);
    await vi.advanceTimersByTimeAsync(60);
    expect(switched).toBe(true);
    expect(pv.speakers[0]!.released).toBe(true);
    expect(pv.speakers[1]).toMatchObject({ sampleRate: 16_000, written: [160] });
  });

  it('writes what the speaker could not take once it has room, and counts only what it took', async () => {
    vi.useFakeTimers();
    const pv = picovoice();
    pv.FakeSpeaker.cap = 1_000;
    try {
      const backend = createPvAudioBackend(pv.classes);
      let queued = false;
      void backend.play(new Int16Array(4_800), 16_000).then(() => { queued = true; });
      await vi.advanceTimersByTimeAsync(100);
      expect(queued).toBe(true);
      expect(pv.speakers[0]!.written).toEqual([1_000, 1_000, 1_000, 1_000, 800]);
    } finally { pv.FakeSpeaker.cap = Number.POSITIVE_INFINITY; }
  });

  it('drops a block that waited for a rate change across a stop, and frees the speaker when the recorder will not stop', async () => {
    vi.useFakeTimers();
    const pv = picovoice();
    const backend = createPvAudioBackend(pv.classes);
    await backend.play(new Int16Array(4_800), 24_000);
    const waiting = backend.play(new Int16Array(160), 16_000);
    await vi.advanceTimersByTimeAsync(50);
    await backend.stopPlayback();
    await waiting;
    expect(pv.speakers).toHaveLength(1);
    await backend.play(new Int16Array(160), 24_000);
    await backend.startCapture(() => {});
    pv.recorders[0]!.stopThrows = true;
    await expect(backend.release()).rejects.toThrow('recorder busy');
    expect(pv.speakers[1]!.released).toBe(true);
  });

  it('frees a speaker that fails to start, and a recorder that refuses to stop', async () => {
    const pv = picovoice();
    pv.FakeSpeaker.failStart = true;
    const backend = createPvAudioBackend(pv.classes);
    await expect(backend.play(new Int16Array(160), 16_000)).rejects.toThrow('no output device');
    expect(pv.speakers[0]!.released).toBe(true);
    await backend.startCapture(() => {});
    pv.recorders[0]!.stopThrows = true;
    await expect(backend.stopCapture()).rejects.toThrow('recorder busy');
    expect(pv.recorders[0]!.released).toBe(true);
  });
});

describe('loadNodeAudioBackend', () => {
  it('loads both packages by name, from an ES module or a CommonJS default', async () => {
    const pv = picovoice();
    const importer = vi.fn(async (specifier: string) => specifier.endsWith('pvrecorder-node')
      ? { PvRecorder: pv.classes.PvRecorder }
      : { default: { PvSpeaker: pv.classes.PvSpeaker } });
    const backend = await loadNodeAudioBackend('pvrecorder', importer);
    expect(importer.mock.calls.map(([specifier]) => specifier)).toEqual(['@picovoice/pvrecorder-node', '@picovoice/pvspeaker-node']);
    expect(backend.id).toBe('pvrecorder');
  });

  it('names both packages when they are not installed, and passes a backend of the program\'s own through', async () => {
    await expect(loadNodeAudioBackend('pvrecorder', async () => { throw new Error('Cannot find package'); }))
      .rejects.toThrow('The Node audio backend needs @picovoice/pvrecorder-node and @picovoice/pvspeaker-node');
    await expect(loadNodeAudioBackend('pvrecorder', async () => ({}))).rejects.toThrow(/@picovoice\/pvspeaker-node/);
    const own = createPvAudioBackend(picovoice().classes);
    expect(await loadNodeAudioBackend(own)).toBe(own);
  });
});
