/**
 * The audio taps of a session under a call profile, over the fake call parts `session-events.call-profile.test.ts`
 * uses: the caller's frames and the agent's chunks on one timeline that counts 48000 Hz samples from the session's
 * start. 16 kHz caller frames are placed by their capture times, a silence between two kept as a gap. The agent's
 * 24 kHz chunks are reported queued as they are handed to the transport, played over the interval that ends at their
 * acknowledgement, and cleared when a cut discards them, each with its generation and playback sequence; a receipt that
 * comes after the cut plays nothing, so only the played prefix of the cut reply survives. A listener that throws costs
 * the others nothing, and the taps end with the session, which reports a chunk still unplayed as cleared. The timeline
 * itself mixes a stereo frame to mono, places frames stamped on a media clock from 0 by their distance from the first,
 * and skips a frame it cannot place exactly; it hands each listener its own copy, delivers one event at a time (a
 * clear a listener causes reaches everyone after the queued event under way), stops a listener stopped or a session
 * closed during a delivery, reports to a listener only the chunks queued after it subscribed, and discards a
 * listener's rejected promise.
 */
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VoicePipelineOrchestrator, type CallPipelineProfile } from '../VoicePipelineOrchestrator.js';
import { CallAudioTimeline } from '../audioTimeline.js';
import type { CallAudioFrame, CallOutputAudioEvent } from '../../channels/telephony/capabilities.js';
import type { Pcm16View } from '../audioFormat.js';
import type {
  AudioIdentity,
  EncodedAudioChunk,
  IAudioEndpointDetector,
  IPlaybackTransport,
  IStreamTransport,
  IVadSession,
  PlaybackReceipt,
  ScopedStreamingSTTSession,
  StreamingTTSConfig,
  StreamingTTSSession,
  VoiceGeneration,
} from '../types.js';

/** The session's start, in epoch milliseconds, on a clock the test moves. */
const START = 1_800_000_000_000;
let now = START;

beforeEach(() => {
  now = START;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** A 20 ms chunk of the reply: 24 kHz PCM16, every sample `value`. */
function chunk24k(value: number, call: AudioIdentity): EncodedAudioChunk {
  const audio = Buffer.alloc(960);
  for (let i = 0; i < 480; i += 1) audio.writeInt16LE(value, i * 2);
  return { scopeId: call.scopeId, callId: call.callId, audio, format: 'pcm', container: 'raw', sampleRate: 24000, durationMs: 20, text: 'hello', generation: { ...call.generation } };
}

/** 20 ms of the caller at 16 kHz, every sample `value`, captured `offsetMs` after the session's start. */
function callerFrame(offsetMs: number, value = 0) {
  return { samples: new Float32Array(320).fill(value), sampleRate: 16000, channels: 1, timestamp: START + offsetMs };
}

/**
 * A call over fake parts whose replies are two 24 kHz chunks (every sample 1000, then 2000). The transport acknowledges
 * a chunk's playback when the test calls `ack(sequence)`, and its wait stays open past a cut, so a receipt can come
 * after one. The VAD hears no speech: the caller's frames start no turn and cut no reply.
 */
async function call() {
  let identity: AudioIdentity = {
    scopeId: 'scope-a',
    callId: 'call-a',
    turnId: 'turn-a',
    generation: { workerGeneration: 1, inferenceGeneration: 1, transportEpoch: 1 },
  };
  const receipts = new Map<number, () => void>();
  const transport: IPlaybackTransport = Object.assign(new EventEmitter(), {
    id: 'transport-a',
    state: 'open' as const,
    sendAudio: vi.fn(async () => {}),
    sendControl: vi.fn(async () => {}),
    close: vi.fn(),
    waitForPlayback: vi.fn(
      async (generation: VoiceGeneration, sequence: number) =>
        new Promise<PlaybackReceipt>((resolve) => {
          receipts.set(sequence, () => resolve({ generation: { ...generation }, sequence, playedSamples: 480, sampleRate: 24000 }));
        })
    ),
    clearPlayback: vi.fn(async () => {}),
  });
  const stt: ScopedStreamingSTTSession = Object.assign(new EventEmitter(), {
    pushAudio() {},
    pushAudioScoped: vi.fn(async () => {}),
    reset: vi.fn(async (next: AudioIdentity) => {
      identity = next;
    }),
    flush: async () => {},
    close: vi.fn(),
  });
  const vad: IVadSession = Object.assign(new EventEmitter(), {
    pushAudio: async () => {},
    reset: vi.fn(async () => {}),
    flush: async () => {},
    dispose: vi.fn(async () => {}),
  });
  const endpoint: IAudioEndpointDetector = Object.assign(new EventEmitter(), {
    mode: 'semantic' as const,
    pushAudio: vi.fn(async () => {}),
    pushVadEvent: vi.fn(async () => {}),
    pushTranscript: vi.fn(async () => {}),
    reset: vi.fn(async () => {}),
    dispose: vi.fn(async () => {}),
  });
  const agent = {
    sendText: vi.fn(async function* () {
      yield 'hello';
    }),
    abort: vi.fn(),
  };
  const profile: CallPipelineProfile = {
    identity,
    vadSession: vad,
    audioEndpointDetector: endpoint,
    maxInputFrames: 32,
    maxInputSamples: 10240,
    playback: { maxBytes: 64000, maxDurationMs: 2000 },
    minSpeechMs: 120,
    maxTextCharacters: 4096,
    maxSynthesisRequests: 64,
    onGeneration: vi.fn(async () => {}),
    onInterrupted: vi.fn(),
    onFailure: vi.fn(),
    fenceInference: vi.fn(async () => {}),
  };
  const runtime = new VoicePipelineOrchestrator({ stt: 'fake', tts: 'fake' });
  await runtime.startSession(transport, agent, {
    streamingSTT: { providerId: 'fake', isStreaming: true, startSession: async () => stt },
    streamingTTS: {
      providerId: 'fake',
      startSession: async (config?: StreamingTTSConfig) => {
        let sink: ((chunk: EncodedAudioChunk) => Promise<void>) | undefined;
        const usage = (status: 'running' | 'completed') => ({ ...config!.call!, providerId: 'fake', acceptedCharacters: 5, generatedSamples: 960, sampleRate: 24000, status, final: status !== 'running' });
        const t: StreamingTTSSession = Object.assign(new EventEmitter(), {
          pushTokens() {},
          setAudioSink(fn: (chunk: EncodedAudioChunk) => Promise<void>) {
            sink = fn;
          },
          async writeTokens() {
            t.emit('usage', usage('running'));
            await sink!(chunk24k(1000, config!.call!));
            await sink!(chunk24k(2000, config!.call!));
          },
          async flush() {
            t.emit('usage', usage('completed'));
            t.emit('flush_complete');
          },
          cancel: vi.fn(),
          close: vi.fn(),
        });
        return t;
      },
    },
    callProfile: profile,
  });
  const turn = () => endpoint.emit('turn_complete', { ...identity, transcript: 'hello', confidence: 1, durationMs: 20, reason: 'manual' });
  const ack = (sequence: number) => receipts.get(sequence)!();
  return { runtime, transport, turn, ack, profile };
}

describe('audio taps under a call profile', () => {
  it("places the caller's frames by their capture times on the session's timeline, a silence kept as a gap", async () => {
    const f = await call();
    try {
      const listening = f.transport.listenerCount('audio');
      const frames: CallAudioFrame[] = [];
      const stop = f.runtime.onInboundAudio((frame) => frames.push(frame));
      expect(f.transport.listenerCount('audio')).toBe(listening + 1);

      f.transport.emit('audio', callerFrame(0, 0.25));
      f.transport.emit('audio', callerFrame(20, -0.25));
      // 180 ms pass with no frame: the next starts after the gap.
      now = START + 200;
      f.transport.emit('audio', callerFrame(200, 0.5));
      // A frame stamped inside the one before it starts at that one's end.
      f.transport.emit('audio', callerFrame(210));
      expect(frames.map(({ startSample, sequence, sampleRate, pcm }) => ({ startSample, sequence, sampleRate, samples: pcm.length, first: pcm[0] }))).toEqual([
        { startSample: 0, sequence: 1, sampleRate: 16000, samples: 320, first: 8192 },
        { startSample: 960, sequence: 2, sampleRate: 16000, samples: 320, first: -8192 },
        { startSample: 9600, sequence: 3, sampleRate: 16000, samples: 320, first: 16384 },
        { startSample: 10560, sequence: 4, sampleRate: 16000, samples: 320, first: 0 },
      ]);
      expect(frames.every((frame) => frame.pcm instanceof Int16Array && frame.timelineId === frames[0]!.timelineId)).toBe(true);

      // A stopped listener hears nothing more, and the transport's frames are no longer read for it.
      stop();
      expect(f.transport.listenerCount('audio')).toBe(listening);
      f.transport.emit('audio', callerFrame(230));
      expect(frames).toHaveLength(4);
      expect(f.profile.onFailure).not.toHaveBeenCalled();
    } finally {
      await f.runtime.stopSession();
    }
  });

  it("reports the agent's chunks queued, played over the interval their acknowledgement ends, and cleared by a cut; a receipt after the cut plays nothing", async () => {
    const f = await call();
    try {
      expect(f.runtime.reportsOutboundAudio).toBe(true);
      const events: CallOutputAudioEvent[] = [];
      const inbound: CallAudioFrame[] = [];
      // A listener that throws costs the one after it nothing.
      f.runtime.onOutboundAudio(() => {
        throw new Error('listener failed');
      });
      f.runtime.onOutboundAudio((event) => events.push(event));
      f.runtime.onInboundAudio((frame) => inbound.push(frame));
      f.transport.emit('audio', callerFrame(0));
      const timelineId = inbound[0]!.timelineId;

      // The reply's first chunk is handed to the transport 1 s into the call.
      now = START + 1_000;
      f.turn();
      await vi.waitFor(() => expect(f.transport.waitForPlayback).toHaveBeenCalledOnce());
      const generation = { ...vi.mocked(f.transport.waitForPlayback).mock.calls[0]![0] };
      expect(events).toEqual([
        { type: 'queued', frame: { pcm: expect.any(Int16Array), sampleRate: 24000, timelineId, startSample: 48_000, sequence: 1 }, generation, playbackSequence: 1 },
      ]);
      const first = (events[0] as Extract<CallOutputAudioEvent, { type: 'queued' }>).frame.pcm;
      expect([first.length, first[0], first[479]]).toEqual([480, 1000, 1000]);

      // It has played by 40 ms later: the played interval, 960 timeline samples, ends at the acknowledgement.
      now = START + 1_040;
      f.ack(1);
      await vi.waitFor(() => expect(f.transport.waitForPlayback).toHaveBeenCalledTimes(2));
      expect(events.slice(1)).toEqual([
        { type: 'played', timelineId, startSample: 48_960, generation, playbackSequence: 1, playedSamples: 480, sampleRate: 24000 },
        { type: 'queued', frame: { pcm: expect.any(Int16Array), sampleRate: 24000, timelineId, startSample: 49_920, sequence: 2 }, generation, playbackSequence: 2 },
      ]);
      expect((events[2] as Extract<CallOutputAudioEvent, { type: 'queued' }>).frame.pcm[0]).toBe(2000);

      // A cut while the second chunk plays clears it; its receipt, when it comes, plays nothing.
      const cut = f.runtime.interrupt();
      await vi.waitFor(() => expect(events).toHaveLength(4));
      expect(events[3]).toEqual({ type: 'cleared', timelineId, generation, playbackSequence: 2 });
      f.ack(2);
      await cut;
      await vi.waitFor(() => expect(f.runtime.state).toBe('listening'));
      expect(events).toHaveLength(4);
      // Of the cut reply, only its first chunk was heard.
      expect(events.flatMap((event) => (event.type === 'played' ? [event.playbackSequence] : []))).toEqual([1]);
    } finally {
      await f.runtime.stopSession();
    }
  });

  it('ends the taps with the session, reporting a chunk it never played as cleared, and has none before it starts', async () => {
    expect(() => new VoicePipelineOrchestrator({ stt: 'fake', tts: 'fake' }).onInboundAudio(() => undefined)).toThrow(/not started/);
    const f = await call();
    const frames: CallAudioFrame[] = [];
    const events: CallOutputAudioEvent[] = [];
    f.runtime.onInboundAudio((frame) => frames.push(frame));
    f.runtime.onOutboundAudio((event) => events.push(event));
    // The session closes while the reply's first chunk waits for its acknowledgement.
    f.turn();
    await vi.waitFor(() => expect(f.transport.waitForPlayback).toHaveBeenCalledOnce());
    const stopping = f.runtime.stopSession();
    await vi.waitFor(() => expect(events.map(({ type, playbackSequence }) => `${type} ${playbackSequence}`)).toEqual(['queued 1', 'cleared 1']));
    f.ack(1);
    await stopping;
    expect(events).toHaveLength(2);
    f.transport.emit('audio', callerFrame(0));
    expect(frames).toEqual([]);
    expect(() => f.runtime.onInboundAudio(() => undefined)).toThrow(/ended/);
    expect(() => f.runtime.onOutboundAudio(() => undefined)).toThrow(/ended/);
  });
});

describe('CallAudioTimeline', () => {
  /** A transport that only emits the frames the test hands it. */
  function frames(): IStreamTransport {
    return Object.assign(new EventEmitter(), { id: 'frames', state: 'open' as const, sendAudio: async () => {}, sendControl: async () => {}, close: () => {} });
  }

  it('mixes a stereo frame to mono, places frames stamped on a media clock from 0 by their distance from the first, and skips a frame it cannot place', () => {
    const transport = frames();
    let clock = START;
    const timeline = new CallAudioTimeline(transport, () => clock);
    // The first frame arrives 1 s after the timeline starts: that is where it is placed.
    clock = START + 1_000;
    const heard: CallAudioFrame[] = [];
    timeline.onInbound((frame) => heard.push(frame));

    const stereo = new Float32Array(640);
    for (let i = 0; i < 640; i += 2) {
      stereo[i] = 0.5;
      stereo[i + 1] = -0.25;
    }
    transport.emit('audio', { samples: stereo, sampleRate: 16000, channels: 2, timestamp: 0 });
    // Frames the timeline cannot place are skipped and counted nowhere.
    transport.emit('audio', { samples: new Float32Array(320), sampleRate: 0, timestamp: 20 });
    transport.emit('audio', { samples: new Float32Array(320), sampleRate: 16000, timestamp: Number.NaN });
    transport.emit('audio', { samples: new Float32Array(0), sampleRate: 16000, timestamp: 20 });
    // 8 kHz, 100 ms after the first on the transport's clock, whenever it arrives.
    clock = START + 5_000;
    transport.emit('audio', { samples: new Float32Array(160).fill(-1), sampleRate: 8000, timestamp: 100 });

    expect(heard.map(({ startSample, sequence, sampleRate, pcm }) => ({ startSample, sequence, sampleRate, samples: pcm.length, first: pcm[0] }))).toEqual([
      { startSample: 48_000, sequence: 1, sampleRate: 16000, samples: 320, first: 4096 },
      { startSample: 52_800, sequence: 2, sampleRate: 8000, samples: 160, first: -32768 },
    ]);
    timeline.close();
    expect(transport.listenerCount('audio')).toBe(0);
  });

  /** The fences of the agent's chunks in these cases. */
  const GENERATION = { workerGeneration: 1, inferenceGeneration: 1, transportEpoch: 1 };

  /** A queue's view of a 20 ms chunk at 24 kHz, every sample `value`. */
  function view(value: number): Pcm16View {
    const pcm = Buffer.alloc(960);
    for (let i = 0; i < 480; i += 1) pcm.writeInt16LE(value, i * 2);
    return { pcm, samples: 480, sampleRate: 24000, durationMs: 20 };
  }

  it("hands each listener its own copy, and stops a listener stopped during a delivery and each subscription of a listener added twice on its own", () => {
    const transport = frames();
    const timeline = new CallAudioTimeline(transport, () => START);
    const heard: number[][] = [[], [], []];
    let stopThird: () => void = () => undefined;
    timeline.onInbound((frame) => {
      heard[0]!.push(frame.pcm[0]!);
      // This listener changes its copy and stops the third listener before it is reached.
      frame.pcm[0] = 0;
      frame.startSample = -1;
      stopThird();
    });
    timeline.onInbound((frame) => heard[1]!.push(frame.pcm[0]!, frame.startSample));
    stopThird = timeline.onInbound((frame) => heard[2]!.push(frame.pcm[0]!));
    transport.emit('audio', { samples: new Float32Array(320).fill(0.25), sampleRate: 16000, timestamp: 0 });
    expect(heard).toEqual([[8192], [8192, 0], []]);

    const sequences: number[] = [];
    const twice = (frame: CallAudioFrame) => sequences.push(frame.sequence);
    const first = timeline.onInbound(twice);
    timeline.onInbound(twice);
    first();
    first();
    transport.emit('audio', { samples: new Float32Array(320), sampleRate: 16000, timestamp: 20 });
    expect(sequences).toEqual([2]);
  });

  it('stops the delivery under way when a listener closes the session, and discards a listener\'s rejected promise', () => {
    const transport = frames();
    const timeline = new CallAudioTimeline(transport, () => START);
    const after: CallAudioFrame[] = [];
    timeline.onInbound(async () => {
      throw new Error('storage write failed');
    });
    timeline.onInbound(() => timeline.close());
    timeline.onInbound((frame) => after.push(frame));
    transport.emit('audio', { samples: new Float32Array(320), sampleRate: 16000, timestamp: 0 });
    expect(after).toEqual([]);
    expect(transport.listenerCount('audio')).toBe(0);
  });

  it('delivers a clear a listener causes after the queued event under way, to every listener in that order', () => {
    const timeline = new CallAudioTimeline(frames(), () => START);
    const heard: string[] = [];
    timeline.onOutbound((event) => {
      heard.push(`a ${event.type} ${event.playbackSequence}`);
      // An interrupt as the chunk is queued: the queue clears it at once.
      if (event.type === 'queued') timeline.playback.cleared(GENERATION, event.playbackSequence);
    });
    timeline.onOutbound((event) => heard.push(`b ${event.type} ${event.playbackSequence}`));
    timeline.playback.queued(view(1000), GENERATION, 1);
    expect(heard).toEqual(['a queued 1', 'b queued 1', 'a cleared 1', 'b cleared 1']);
  });

  it('reports to a listener only the chunks queued after it subscribed, and at the close each one still unplayed as cleared', () => {
    let clock = START;
    const timeline = new CallAudioTimeline(frames(), () => clock);
    const heard: string[] = [];
    timeline.onOutbound((event) => heard.push(`early ${event.type} ${event.playbackSequence}`));
    timeline.playback.queued(view(1000), GENERATION, 1);
    timeline.onOutbound((event) => heard.push(`late ${event.type} ${event.playbackSequence}`));
    clock = START + 20;
    timeline.playback.played({ generation: { ...GENERATION }, sequence: 1, playedSamples: 480, sampleRate: 24000 });
    timeline.playback.queued(view(2000), GENERATION, 2);
    timeline.close();
    // The queue's own clear, after the close, reaches no one.
    timeline.playback.cleared(GENERATION, 2);
    expect(heard).toEqual(['early queued 1', 'early played 1', 'early queued 2', 'late queued 2', 'early cleared 2', 'late cleared 2']);
    expect(() => timeline.onOutbound(() => undefined)).toThrow(/ended/);
  });

  it('skips a frame whose place or length cannot be counted exactly, and the frames after it keep their places', () => {
    const transport = frames();
    const timeline = new CallAudioTimeline(transport, () => START);
    const heard: CallAudioFrame[] = [];
    timeline.onInbound((frame) => heard.push(frame));
    transport.emit('audio', { samples: new Float32Array(320), sampleRate: 16000, timestamp: 0 });
    transport.emit('audio', { samples: new Float32Array(320), sampleRate: 1e-300, timestamp: 20 });
    transport.emit('audio', { samples: new Float32Array(320), sampleRate: 16000, timestamp: 1e300 });
    transport.emit('audio', { samples: new Float32Array(320), sampleRate: 16000, timestamp: 20 });
    expect(heard.map(({ sequence, startSample }) => [sequence, startSample])).toEqual([[1, 0], [2, 960]]);
  });
});
