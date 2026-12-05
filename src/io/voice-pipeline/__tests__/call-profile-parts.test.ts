import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { AdaptiveVadSession } from '../AdaptiveVadSession.js';
import { scopeStreamingSTT } from '../scopeStreamingSTT.js';
import { pullStreamingTTS } from '../pullStreamingTTS.js';
import type { AudioIdentity, ScopedAudioFrame, StreamingSTTSession, StreamingTTSSession } from '../types.js';

const first: AudioIdentity = { scopeId: 'scope', callId: 'call', turnId: 'first',
  generation: { workerGeneration: 1, inferenceGeneration: 1, transportEpoch: 1 } };
const second: AudioIdentity = { ...first, turnId: 'second', generation: { ...first.generation, inferenceGeneration: 2 } };
const frame = (identity: AudioIdentity, sequence: number, level: number, samples = 320): ScopedAudioFrame => ({
  ...identity, sequence, sampleRate: 16000, channels: 1, samples: new Float32Array(samples).fill(level),
  timestamp: sequence * 20,
});

describe('call-profile parts', () => {
  it('stamps recognition with admitted identity and discards results from a flushed session', async () => {
    const opened: StreamingSTTSession[] = [];
    const provider = scopeStreamingSTT({ providerId: 'fixture', isStreaming: true, async startSession() {
      const native = Object.assign(new EventEmitter(), {
        pushAudio: vi.fn(), flush: vi.fn(async () => { native.emit('transcript', { text: 'old final', isFinal: true }); }), close: vi.fn(),
      });
      opened.push(native);
      return native;
    } });
    const recognizer = await provider.startSession({ call: first });
    const transcript = vi.fn();
    recognizer.on('transcript', transcript);
    try {
      expect(() => recognizer.pushAudio({ samples: new Float32Array(320), sampleRate: 16000, timestamp: 0 })).toThrow('scoped audio required');
      await recognizer.pushAudioScoped(frame(first, 1, 0));
      opened[0]!.emit('transcript', { text: 'initial', isFinal: true });
      opened[0]!.emit('transcript', { text: 'foreign', isFinal: true, scopeId: 'foreign' });
      await recognizer.reset(second);
      opened[0]!.emit('transcript', { text: 'late', isFinal: true });
      await recognizer.pushAudioScoped(frame(second, 2, 0));
      opened[1]!.emit('transcript', { text: 'current', isFinal: true });
      expect(opened[0]!.flush).toHaveBeenCalledOnce();
      expect(opened[0]!.close).toHaveBeenCalledOnce();
      expect(transcript.mock.calls.map(([event]) => [event.text, event.turnId, event.generation])).toEqual([
        ['initial', first.turnId, first.generation], ['current', second.turnId, second.generation],
      ]);
    } finally { recognizer.close(); }
  });

  it('rejects audio carrying a different call scope before invoking the sink', async () => {
    const native = Object.assign(new EventEmitter(), {
      pushTokens() { native.emit('audio', { format: 'pcm', scopeId: 'foreign', audio: Buffer.alloc(640), sampleRate: 16000 }); },
      flush: async () => {}, cancel() {}, close() {},
    });
    const provider = pullStreamingTTS({ providerId: 'fixture', startSession: async () => native });
    const session = await provider.startSession({ call: { ...first, requestId: 'request' } });
    const sink = vi.fn(async () => {});
    session.setAudioSink(sink);
    try {
      await expect(session.writeTokens('hello')).rejects.toThrow('synthesis failed');
      expect(sink).not.toHaveBeenCalled();
    } finally { session.close(); }
  });

  it('counts only native pull writes that were accepted', async () => {
    const native = Object.assign(new EventEmitter(), {
      pushTokens() {}, setAudioSink: vi.fn(),
      writeTokens: vi.fn<NonNullable<StreamingTTSSession['writeTokens']>>()
        .mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('write refused')),
      flush: async () => {}, cancel: vi.fn(), close() {},
    });
    const provider = pullStreamingTTS({ providerId: 'fixture', startSession: async () => native });
    const session = await provider.startSession({ call: { ...first, requestId: 'request' } });
    const usage = vi.fn();
    session.on('usage', usage);
    session.setAudioSink(async () => {});
    try {
      await expect(session.writeTokens('a'.repeat(65_537))).rejects.toThrow('synthesis text bound');
      expect(native.writeTokens).not.toHaveBeenCalled();
      await session.writeTokens('hello');
      await expect(session.writeTokens('refused')).rejects.toThrow('synthesis failed');
      expect(usage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ acceptedCharacters: 5, status: 'failed', final: true }));
    } finally { session.close(); }
  });

  it('stops a push producer that exceeds the bounded PCM queue', async () => {
    const native = Object.assign(new EventEmitter(), {
      pushTokens() {
        for (let index = 0; index < 3; index++) {
          native.emit('audio', { format: 'pcm', audio: Buffer.alloc(32_000), sampleRate: 16000 });
        }
      },
      flush: async () => {}, cancel: vi.fn(), close() {},
    });
    const provider = pullStreamingTTS({ providerId: 'fixture', startSession: async () => native });
    const session = await provider.startSession({ call: { ...first, requestId: 'request' } });
    const usage = vi.fn();
    session.on('usage', usage);
    session.setAudioSink(async () => {});
    try {
      await expect(session.writeTokens('hello')).rejects.toThrow('synthesis failed');
      expect(native.cancel).toHaveBeenCalledOnce();
      expect(usage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ acceptedCharacters: 5, generatedSamples: 48_000, final: true }));
    } finally { session.close(); }
  });

  it('reports final recognition usage when replaced sockets finish closing', async () => {
    let connectionIndex = 0;
    const provider = scopeStreamingSTT({ providerId: 'fixture', isStreaming: true, async startSession() {
      const index = ++connectionIndex;
      const native = Object.assign(new EventEmitter(), {
        pushAudio() {}, flush: async () => {}, close() {
          queueMicrotask(() => {
            native.emit('usage', { providerId: 'fixture', connectionIndex: index, audioSeconds: index, final: true });
            native.emit('close');
          });
        },
      });
      return native;
    } });
    const recognizer = await provider.startSession({ call: first });
    const usage = vi.fn();
    recognizer.on('usage', usage);
    await recognizer.reset(second);
    recognizer.close();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(usage.mock.calls.map(([event]) => [event.connectionIndex, event.audioSeconds, event.final])).toEqual([
      [1, 1, true], [2, 2, true],
    ]);
  });

  it.each(['completed', 'cancelled'] as const)('emits final %s usage from admitted text and generated samples', async (status) => {
    const native: StreamingTTSSession = Object.assign(new EventEmitter(), {
      pushTokens(text: string) { native.emit('audio', { audio: Buffer.alloc(640), format: 'pcm', sampleRate: 16000, durationMs: 20, text }); },
      flush: async () => {}, cancel: vi.fn(), close: vi.fn(),
    });
    const provider = pullStreamingTTS({ providerId: 'fixture', startSession: async () => native });
    const synthesis = await provider.startSession({ call: { ...first, requestId: 'request' } });
    const usage = vi.fn();
    const sink = vi.fn(async () => {});
    synthesis.on('usage', usage);
    synthesis.setAudioSink(sink);
    try {
      await synthesis.writeTokens('hello');
      if (status === 'completed') await synthesis.flush();
      else synthesis.cancel();
      expect(sink).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ format: 'pcm', scopeId: first.scopeId, generation: first.generation }));
      expect(usage).toHaveBeenLastCalledWith(expect.objectContaining({ requestId: 'request', acceptedCharacters: 5,
        generatedSamples: 320, sampleRate: 16000, status, final: true }));
    } finally { synthesis.close(); }
  });

  it('labels speech and silence from the actual frame geometry after a reset', async () => {
    const vad = new AdaptiveVadSession({ energySmoothingFrames: 1, minSpeechDurationMs: 20, maxSilenceDurationMsInSpeech: 1 });
    const output = vi.fn();
    vad.on('vad', output);
    try {
      await vad.pushAudio(frame(first, 1, 0.25));
      await vad.pushAudio(frame(first, 2, 0));
      await vad.pushAudio(frame(first, 3, 0));
      await vad.reset(second);
      await vad.pushAudio(frame(second, 4, 0.25, 160));
      expect(output.mock.calls.map(([event]) => [event.type, event.turnId, event.sequence, event.durationMs])).toEqual([
        ['speech_start', 'first', 1, 20], ['silence', 'first', 2, 20], ['speech_end', 'first', 3, 20], ['silence', 'second', 4, 10],
      ]);
    } finally { await vad.dispose(); }
  });

  it('requires consecutive loud frames before starting an endpoint turn', async () => {
    const vad = new AdaptiveVadSession({ energySmoothingFrames: 1, minSpeechDurationMs: 40 });
    const output = vi.fn();
    vad.on('vad', output);
    try {
      await vad.pushAudio(frame(first, 1, 0.25));
      await vad.pushAudio(frame(first, 2, 0));
      await vad.pushAudio(frame(first, 3, 0.25));
      await vad.pushAudio(frame(first, 4, 0.25));
      expect(output.mock.calls.map(([event]) => [event.type, event.speech])).toEqual([
        ['silence', true], ['silence', false], ['silence', true], ['speech_start', true],
      ]);
    } finally { await vad.dispose(); }
  });

  it('keeps speech duration across frame sizes and suppresses a click left in the smoothing window', async () => {
    const vad = new AdaptiveVadSession({ minSpeechDurationMs: 120 });
    const output = vi.fn();
    vad.on('vad', output);
    try {
      await vad.pushAudio(frame(first, 1, 0.25, 640));
      await vad.pushAudio(frame(first, 2, 0, 640));
      await vad.pushAudio(frame(first, 3, 0, 640));
      expect(output.mock.calls.map(([event]) => event.type)).toEqual(['silence', 'silence', 'silence']);
      output.mockClear();
      for (let index = 4; index <= 21; index++) {
        await vad.pushAudio(frame(first, index, 0.25, index % 2 === 0 ? 160 : 320));
      }
      expect(output.mock.calls.map(([event]) => event.type).filter((type) => type !== 'silence')).toEqual(['speech_start']);
      expect(output.mock.calls.slice(0, 7).every(([event]) => event.type === 'silence')).toBe(true);
      expect(output.mock.calls[7]?.[0].type).toBe('speech_start');
    } finally { await vad.dispose(); }
  });
});
