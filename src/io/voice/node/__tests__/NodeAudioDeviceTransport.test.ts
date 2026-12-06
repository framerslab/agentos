import { afterEach, describe, expect, it, vi } from 'vitest';
import { NodeAudioDeviceTransport } from '../NodeAudioDeviceTransport.js';
import type { AudioFrame, EncodedAudioChunk } from '../../../voice-pipeline/types.js';
import { fakeBackend } from './fakeBackend.js';

/** One second of 24 kHz PCM16, as a synthesis provider sends it. */
function second(): EncodedAudioChunk {
  return { audio: Buffer.alloc(48_000), format: 'pcm', container: 'raw', sampleRate: 24_000, durationMs: 1_000, text: '' };
}

afterEach(() => { vi.useRealTimers(); });

describe('NodeAudioDeviceTransport', () => {
  it('hands the microphone to the session as 16 kHz frames on a sample timeline from the moment capture started', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
    const f = fakeBackend();
    const transport = new NodeAudioDeviceTransport(f.backend);
    expect(transport.state).toBe('connecting');
    await transport.open();
    expect(transport.state).toBe('open');
    expect(f.backend.startCapture).toHaveBeenCalledWith(expect.any(Function), { sampleRate: 16_000, onError: expect.any(Function) });
    const frames: AudioFrame[] = [];
    transport.on('audio', (frame: AudioFrame) => frames.push(frame));
    f.speak(new Int16Array(320).fill(16_384));
    f.speak(new Int16Array(320).fill(-16_384));
    expect(frames.map((frame) => [frame.sampleRate, frame.timestamp, frame.samples.length, frame.samples[0]])).toEqual([[16_000, 1_000_000, 320, 0.5], [16_000, 1_000_020, 320, -0.5]]);
    transport.close();
  });

  it('writes the reply at most its lead ahead of the speaker, and settles playout once all of it has played', async () => {
    vi.useFakeTimers();
    const f = fakeBackend();
    const transport = new NodeAudioDeviceTransport(f.backend, { leadMs: 200 });
    await transport.open();
    await transport.sendAudio(second());
    await vi.advanceTimersByTimeAsync(0);
    // 200 ms of 24 kHz audio is written at once; the rest waits for the speaker.
    expect(f.playedSamples()).toBe(4_800);
    let played = false;
    void transport.waitForPlayout().then(() => { played = true; });
    await vi.advanceTimersByTimeAsync(500);
    expect(played).toBe(false);
    expect(f.playedSamples()).toBeGreaterThan(4_800);
    expect(f.playedSamples()).toBeLessThan(24_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.playedSamples()).toBe(24_000);
    expect(played).toBe(true);
    expect(f.backend.drain).toHaveBeenCalled();
    transport.close();
  });

  it('drops the rest of the reply and stops the speaker on a cancel', async () => {
    vi.useFakeTimers();
    const f = fakeBackend();
    const transport = new NodeAudioDeviceTransport(f.backend);
    await transport.open();
    await transport.sendAudio(second());
    await vi.advanceTimersByTimeAsync(0);
    let played = false;
    void transport.waitForPlayout().then(() => { played = true; });
    await transport.sendControl({ type: 'barge_in', action: { type: 'cancel' } });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(f.backend.stopPlayback).toHaveBeenCalledOnce();
    expect(f.playedSamples()).toBe(4_800);
    expect(played).toBe(true);
    transport.close();
  });

  it('stops writing on a pause and writes the rest on resume', async () => {
    vi.useFakeTimers();
    const f = fakeBackend();
    const transport = new NodeAudioDeviceTransport(f.backend);
    await transport.open();
    await transport.sendAudio(second());
    await vi.advanceTimersByTimeAsync(0);
    await transport.sendControl({ type: 'barge_in', action: { type: 'pause', fadeMs: 200 } });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(f.playedSamples()).toBe(4_800);
    await transport.sendControl({ type: 'barge_in', action: { type: 'resume' } });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(f.playedSamples()).toBe(24_000);
    expect(f.backend.stopPlayback).not.toHaveBeenCalled();
    transport.close();
  });

  it('shows the session its other messages, and frees the devices on close', async () => {
    const f = fakeBackend();
    const transport = new NodeAudioDeviceTransport(f.backend);
    await transport.open();
    const shown: unknown[] = []; transport.on('control', (message: unknown) => shown.push(message));
    await transport.sendControl({ type: 'agent_thinking' } as never);
    expect(shown).toEqual([{ type: 'agent_thinking' }]);
    const closed = new Promise<void>((resolve) => transport.once('close', () => resolve()));
    transport.close();
    await closed;
    expect(transport.state).toBe('closed');
    expect(f.backend.release).toHaveBeenCalledOnce();
    await expect(transport.sendAudio(second())).rejects.toThrow(/not open/);
  });

  it('lets a write in flight land before a cancel stops the speaker, and writes nothing of the cancelled reply after it', async () => {
    const f = fakeBackend();
    const transport = new NodeAudioDeviceTransport(f.backend);
    await transport.open();
    const release = f.holdPlay();
    await transport.sendAudio(second());
    await vi.waitFor(() => expect(f.backend.play).toHaveBeenCalledOnce());
    const cancelled = transport.sendControl({ type: 'barge_in', action: { type: 'cancel' } });
    // A chunk of the next reply arrives while the cancel waits for the write.
    await transport.sendAudio({ ...second(), audio: Buffer.alloc(4_800), durationMs: 100 });
    release();
    await cancelled;
    expect(f.order.slice(0, 2)).toEqual(['played', 'stopped']);
    await vi.waitFor(() => expect(f.played).toHaveLength(2));
    // The next reply is written after the stop; nothing more of the cancelled one is.
    expect(f.played.map((entry) => entry.samples)).toEqual([4_800, 2_400]);
    expect(f.order).toEqual(['played', 'stopped', 'played']);
    transport.close();
  });

  it('reports a lost microphone and closes, so the session ends', async () => {
    const f = fakeBackend();
    const transport = new NodeAudioDeviceTransport(f.backend);
    await transport.open();
    const errors: string[] = []; transport.on('error', (error: Error) => errors.push(error.message));
    const closed = new Promise<void>((resolve) => transport.once('close', () => resolve()));
    f.loseMicrophone(new Error('device unplugged'));
    await closed;
    expect(errors).toEqual(['NodeAudioDeviceTransport: the audio backend failed: device unplugged']);
    expect(transport.state).toBe('closed');
  });

  it('hands the session nothing until the armed wake word is heard, and arms it again on request', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(0);
    const f = fakeBackend();
    let heard = 0;
    const detect = vi.fn(async () => (++heard === 3 ? { keyword: 'hey agent' } : null));
    const transport = new NodeAudioDeviceTransport(f.backend, { wake: { id: 'fake-wake', detect, reset: vi.fn() } });
    await transport.open();
    const frames: number[] = []; transport.on('audio', (frame: AudioFrame) => frames.push(frame.timestamp));
    const wakes: unknown[] = []; transport.on('wake', (detection: unknown) => wakes.push(detection));
    expect(transport.wakeArmed).toBe(true);
    for (let i = 0; i < 5; i += 1) f.speak(new Int16Array(320));
    await vi.waitFor(() => expect(frames).toHaveLength(2));
    // The three frames the word was heard in never reached the session; the two after it did.
    expect(detect).toHaveBeenCalledTimes(3);
    expect(wakes).toEqual([{ keyword: 'hey agent' }]);
    expect(frames).toEqual([60, 80]);
    transport.armWake();
    expect(transport.wakeArmed).toBe(true);
    f.speak(new Int16Array(320));
    await vi.waitFor(() => expect(detect).toHaveBeenCalledTimes(4));
    expect(frames).toHaveLength(2);
    transport.close();
  });

  it('holds sendAudio while more than maxQueuedMs waits unwritten', async () => {
    vi.useFakeTimers();
    const f = fakeBackend();
    const transport = new NodeAudioDeviceTransport(f.backend, { leadMs: 200, maxQueuedMs: 500 });
    await transport.open();
    let queued = false;
    void transport.sendAudio({ ...second(), audio: Buffer.alloc(96_000), durationMs: 2_000 }).then(() => { queued = true; });
    await vi.advanceTimersByTimeAsync(600);
    expect(queued).toBe(false);
    await vi.advanceTimersByTimeAsync(1_200);
    expect(queued).toBe(true);
    transport.close();
  });

  it('rejects the playout wait and drops the rest of the reply when a write fails', async () => {
    const f = fakeBackend();
    f.backend.play.mockRejectedValueOnce(new Error('speaker gone'));
    const transport = new NodeAudioDeviceTransport(f.backend);
    await transport.open();
    const errors: string[] = []; transport.on('error', (error: Error) => errors.push(error.message));
    await transport.sendAudio(second());
    await expect(transport.waitForPlayout()).rejects.toThrow('a write to the speaker failed');
    expect(errors).toEqual(['NodeAudioDeviceTransport: the audio backend failed: speaker gone']);
    expect(f.backend.play).toHaveBeenCalledOnce();
    // The next reply plays.
    await transport.sendAudio({ ...second(), audio: Buffer.alloc(4_800), durationMs: 100 });
    await expect(transport.waitForPlayout()).resolves.toBeUndefined();
    transport.close();
  });

  it("does not hand a cut reply's failed write to the next reply's playout wait", async () => {
    const f = fakeBackend();
    f.backend.play.mockRejectedValueOnce(new Error('speaker gone'));
    const transport = new NodeAudioDeviceTransport(f.backend);
    await transport.open();
    transport.on('error', () => {});
    await transport.sendAudio(second());
    await vi.waitFor(() => expect(f.backend.play).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 0));
    await transport.sendControl({ type: 'barge_in', action: { type: 'cancel' } });
    await transport.sendAudio({ ...second(), audio: Buffer.alloc(4_800), durationMs: 100 });
    await expect(transport.waitForPlayout()).resolves.toBeUndefined();
    transport.close();
  });

  it("keeps the next reply when a cut reply's write fails after the cancel", async () => {
    const f = fakeBackend();
    let fail!: () => void;
    f.backend.play.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { fail = () => reject(new Error('late failure')); }));
    const transport = new NodeAudioDeviceTransport(f.backend);
    await transport.open();
    const errors: string[] = []; transport.on('error', (error: Error) => errors.push(error.message));
    await transport.sendAudio(second());
    await vi.waitFor(() => expect(f.backend.play).toHaveBeenCalledOnce());
    const cancelled = transport.sendControl({ type: 'barge_in', action: { type: 'cancel' } });
    await transport.sendAudio({ ...second(), audio: Buffer.alloc(4_800), durationMs: 100 });
    fail();
    await cancelled;
    await expect(transport.waitForPlayout()).resolves.toBeUndefined();
    expect(f.played.map((entry) => entry.samples)).toEqual([2_400]);
    expect(errors).toEqual([]);
    transport.close();
  });

  it('does not throw a backend failure before anything listens for it', async () => {
    const f = fakeBackend();
    const transport = new NodeAudioDeviceTransport(f.backend);
    await transport.open();
    const closed = new Promise<void>((resolve) => transport.once('close', () => resolve()));
    expect(() => f.loseMicrophone(new Error('device unplugged'))).not.toThrow();
    await closed;
  });

  it('keeps every frame after the wake word in order behind the detections still waiting', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(0);
    const f = fakeBackend();
    const answers: ((detection: { keyword: string } | null) => void)[] = [];
    const detect = vi.fn(() => new Promise<{ keyword: string } | null>((resolve) => { answers.push(resolve); }));
    const transport = new NodeAudioDeviceTransport(f.backend, { wake: { id: 'slow-wake', detect } });
    await transport.open();
    const frames: number[] = []; transport.on('audio', (frame: AudioFrame) => frames.push(frame.timestamp));
    transport.on('wake', () => { f.speak(new Int16Array(320)); });
    f.speak(new Int16Array(320)); f.speak(new Int16Array(320)); f.speak(new Int16Array(320));
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    answers[0]!(null);
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    // The word ends in the second frame; the third waits behind it, and the frame heard on the wake goes after the third.
    answers[1]!({ keyword: 'hey agent' });
    await vi.waitFor(() => expect(frames).toHaveLength(2));
    expect(frames).toEqual([40, 60]);
    transport.close();
  });

  it('opens the microphone on disarmWake(), dropping frames still waiting for a stuck detector, and arms again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(0);
    const f = fakeBackend();
    const detect = vi.fn(() => new Promise<null>(() => {}));
    const transport = new NodeAudioDeviceTransport(f.backend, { wake: { id: 'stuck-wake', detect, reset: vi.fn() } });
    await transport.open();
    const frames: number[] = []; transport.on('audio', (frame: AudioFrame) => frames.push(frame.timestamp));
    for (let i = 0; i < 3; i += 1) f.speak(new Int16Array(320));
    await vi.waitFor(() => expect(detect).toHaveBeenCalledOnce());
    transport.disarmWake();
    expect(transport.wakeArmed).toBe(false);
    // The frames after it reach the session at once, in order; the three heard before it never do.
    f.speak(new Int16Array(320)); f.speak(new Int16Array(320));
    expect(frames).toEqual([60, 80]);
    // Disarming again changes nothing; arming sends the next frame to the detector.
    transport.disarmWake();
    transport.armWake();
    expect(transport.wakeArmed).toBe(true);
    f.speak(new Int16Array(320));
    await vi.waitFor(() => expect(detect).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(frames).toEqual([60, 80]);
    transport.close();
  });

  it('drops frames heard before the word while the detector is far behind', async () => {
    const f = fakeBackend();
    const detect = vi.fn(() => new Promise<null>(() => {}));
    const transport = new NodeAudioDeviceTransport(f.backend, { wake: { id: 'stuck-wake', detect } });
    await transport.open();
    const frames: unknown[] = []; transport.on('audio', (frame: unknown) => frames.push(frame));
    for (let i = 0; i < 200; i += 1) f.speak(new Int16Array(320));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(detect).toHaveBeenCalledOnce();
    expect(frames).toEqual([]);
    transport.close();
  });
});
