/**
 * The opt-in call profile: synthesis output of another scope is refused
 * before playback; an audio send the transport refuses ends the call, as no
 * failed send does on a session without the profile; a reply stays speaking
 * until the transport acknowledges
 * its playback, and real PCM reaches both detector seams; a short click does
 * not interrupt while six successive 20 ms speech frames do, cancelling the
 * model, synthesis and playback behind the inference fence; and a transient
 * detach keeps the call open, refuses results of the detached generation and
 * reattaches only with a newer transport epoch.
 */
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { VoicePipelineOrchestrator, type CallPipelineProfile } from '../VoicePipelineOrchestrator.js';
import { LiveKitStreamTransport } from '../LiveKitStreamTransport.js';
import { FakeAudioSource, FakeAudioStream, FakePublication, FakeRoom, FakeTrack, fakePublishingRtc, fakeRtc, rtcFrame } from '../../hearing/__tests__/livekit-fakes.js';
import { TelephonyStreamTransport } from '../../channels/telephony/TelephonyStreamTransport.js';
import { TwilioMediaStreamParser } from '../../channels/telephony/parsers/TwilioMediaStreamParser.js';
import { TelnyxMediaStreamParser } from '../../channels/telephony/parsers/TelnyxMediaStreamParser.js';
import { PlivoMediaStreamParser } from '../../channels/telephony/parsers/PlivoMediaStreamParser.js';
import type {
  AudioIdentity,
  EncodedAudioChunk,
  IAudioEndpointDetector,
  IPlaybackTransport,
  IStreamTransport,
  IVadSession,
  ScopedAudioFrame,
  ScopedStreamingSTTSession,
  StreamingTTSConfig,
  StreamingTTSSession,
  VoiceGeneration,
} from '../types.js';

async function fixture(foreignOutput = false, media?: {
  transport: IStreamTransport;
  onGeneration?(generation: VoiceGeneration): void;
}, observeRuntime?: (runtime: VoicePipelineOrchestrator, profile: CallPipelineProfile, startRecognition: () => Promise<ScopedStreamingSTTSession>) => void) {
  const initial: AudioIdentity = {
    scopeId: 'scope-a',
    callId: 'call-a',
    turnId: 'turn-a',
    generation: { workerGeneration: 1, inferenceGeneration: 1, transportEpoch: 1 },
  };
  let identity = initial;
  let sampleSequence = 0;
  let ack!: () => void;
  const transport: IPlaybackTransport = Object.assign(new EventEmitter(), {
    id: 'transport-a',
    state: 'open' as const,
    sendAudio: vi.fn(async () => {}),
    sendControl: vi.fn(async () => {}),
    close: vi.fn(),
    waitForPlayback: vi.fn(async (generation: AudioIdentity['generation'], sequence: number, signal: AbortSignal) => new Promise<{ generation: AudioIdentity['generation']; sequence: number; playedSamples: number; sampleRate: number }>((resolve, reject) => {
      ack = () => resolve({ generation, sequence, playedSamples: 320, sampleRate: 16000 });
      if (signal.aborted) reject(new Error('aborted'));
      else signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    })),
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
    pushAudio: async (frame: ScopedAudioFrame) => {
      vad.emit('vad', { ...frame, source: 'vad', type: 'speech_start', speech: true, durationMs: frame.samples.length / 16 });
    },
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
  const sessions: StreamingTTSSession[] = [];
  const agent = {
    sendText: vi.fn(async function* () {
      yield 'hello';
    }),
    abort: vi.fn(),
  };
  const profile: CallPipelineProfile = {
    identity: initial,
    vadSession: vad,
    audioEndpointDetector: endpoint,
    maxInputFrames: 32,
    maxInputSamples: 10240,
    playback: { maxBytes: 64000, maxDurationMs: 2000 },
    minSpeechMs: 120,
    maxTextCharacters: 4096,
    maxSynthesisRequests: 64,
    onGeneration: vi.fn(async (generation) => { media?.onGeneration?.(generation); }),
    onInterrupted: vi.fn(),
    onFailure: vi.fn(),
    fenceInference: vi.fn(async () => {}),
  };
  const runtime = new VoicePipelineOrchestrator({ stt: 'fake', tts: 'fake' });
  const startRecognition = vi.fn(async () => stt);
  observeRuntime?.(runtime, profile, startRecognition);
  const session = await runtime.startSession(media?.transport ?? transport, agent, {
    streamingSTT: { providerId: 'fake', isStreaming: true, startSession: startRecognition },
    streamingTTS: {
      providerId: 'fake',
      startSession: async (config?: StreamingTTSConfig) => {
        let sink: ((chunk: EncodedAudioChunk) => Promise<void>) | undefined;
        const generatedSamples = media ? 640 : 320;
        const t: StreamingTTSSession = Object.assign(new EventEmitter(), {
          pushTokens() {},
          setAudioSink(fn: (chunk: EncodedAudioChunk) => Promise<void>) {
            sink = fn;
          },
          async writeTokens() {
            const call = config!.call!;
            t.emit('usage', { ...call, providerId: 'fake', acceptedCharacters: 5, generatedSamples, sampleRate: 16000, status: 'running', final: false });
            const chunk: EncodedAudioChunk = {
              scopeId: foreignOutput ? 'scope-b' : call.scopeId,
              callId: call.callId,
              audio: Buffer.alloc(640),
              format: 'pcm',
              container: 'raw',
              sampleRate: 16000,
              durationMs: 20,
              text: 'hello',
              generation: { ...call.generation },
            };
            await sink!(chunk);
            if (media) await sink!(chunk);
          },
          async flush() {
            t.emit('usage', { ...config!.call!, providerId: 'fake', acceptedCharacters: 5, generatedSamples, sampleRate: 16000, status: 'completed', final: true });
            t.emit('flush_complete');
          },
          cancel: vi.fn(),
          close: vi.fn(),
        });
        sessions.push(t);
        return t;
      },
    },
    callProfile: profile,
  });
  const turn = () => endpoint.emit('turn_complete', { ...identity, transcript: 'hello', confidence: 1, durationMs: 20, reason: 'manual' });
  const audio = () => transport.emit('audio', { samples: new Float32Array(320), sampleRate: 16000, channels: 1, timestamp: ++sampleSequence * 20 });
  return { runtime, session, turn, audio, ack: () => ack(), transport, profile, vad, endpoint, stt, agent, sessions, identity: () => identity };
}

interface CallMedia {
  transport: IStreamTransport;
  onGeneration?(generation: VoiceGeneration): void;
  sendSpeech(): void;
  sentChunks(): number;
  clearCount(): number;
  acknowledgedChunks?(): number;
  acknowledge(index: number): void;
  stop(): void;
}

function roomCall(): CallMedia {
  const room = new FakeRoom();
  room.addSipCaller('caller', new FakePublication(new FakeTrack('caller-track')));
  const sourceIndex = FakeAudioSource.created.length;
  const streamIndex = FakeAudioStream.opened.length;
  let generation = { workerGeneration: 1, inferenceGeneration: 1, transportEpoch: 1 };
  const transport = new LiveKitStreamTransport({
    room, participantIdentity: 'caller', sampleRate: 16000, rtc: fakeRtc(),
    publisher: {
      scopeId: 'scope-a', callId: 'call-a', generation: () => generation, rtc: fakePublishingRtc(),
      sampleRate: 16000, maxBytes: 64000, maxDurationMs: 2000, receiptTimeoutMs: 1000,
    },
  });
  const source = () => FakeAudioSource.created[sourceIndex];
  return {
    transport, onGeneration: (next) => { generation = next; },
    sendSpeech: () => FakeAudioStream.opened[streamIndex]!.push(rtcFrame(new Array<number>(320).fill(1000), 16000, 1)),
    sentChunks: () => (source()?.capturedSamples ?? 0) / 320,
    clearCount: () => source()?.clears ?? 0,
    acknowledge: () => source()!.playOut(),
    stop: () => transport.close(),
  };
}

function carrierCall(carrier: 'twilio' | 'telnyx' | 'plivo', authorizeStart = () => true) {
  const frames: Array<{ event: string; mark?: { name: string }; name?: string }> = [];
  const socket = Object.assign(new EventEmitter(), {
    send(data: string | Buffer, written?: () => void) { frames.push(JSON.parse(data.toString())); written?.(); },
    close() { socket.emit('close'); },
  });
  const config = { protocol: 'carrier' } as const;
  const parsers = { twilio: new TwilioMediaStreamParser(config), telnyx: new TelnyxMediaStreamParser(config), plivo: new PlivoMediaStreamParser(config) };
  const transport = new TelephonyStreamTransport(socket, parsers[carrier], { ...config, authorizeStart });
  const sid = carrier === 'plivo' ? { streamId: 'stream' } : carrier === 'telnyx' ? { stream_id: 'stream' } : { streamSid: 'stream' };
  const pcmu = { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 };
  const starts = {
    twilio: { callSid: 'call', mediaFormat: pcmu },
    telnyx: { call_control_id: 'call', media_format: { encoding: 'PCMU', sample_rate: 8000, channels: 1 } },
    plivo: { callId: 'call', mediaFormat: pcmu },
  };
  const receive = (frame: object) => socket.emit('message', JSON.stringify({ ...sid, ...frame }));
  const marks = () => frames.filter(({ event }) => event === (carrier === 'plivo' ? 'checkpoint' : 'mark'));
  let chunk = 0;
  const played = vi.fn();
  transport.on('playback', played);
  return {
    transport,
    start: () => receive({ event: 'start', start: starts[carrier] }),
    sendSpeech: () => receive({ event: 'media', media: { chunk: ++chunk, timestamp: chunk * 20, payload: Buffer.alloc(160, 0xff).toString('base64') } }),
    sentChunks: () => marks().length,
    acknowledgedChunks: () => played.mock.calls.length,
    clearCount: () => frames.filter(({ event }) => event === (carrier === 'plivo' ? 'clearAudio' : 'clear')).length,
    acknowledge: (index) => {
      const frame = marks()[index]!;
      expect(frames[frames.indexOf(frame) - 1]?.event).toBe(carrier === 'plivo' ? 'playAudio' : 'media');
      receive(carrier === 'plivo' ? { event: 'playedStream', name: frame.name } : { event: 'mark', mark: frame.mark });
    },
    stop: () => receive({ event: 'stop' }),
  } satisfies CallMedia & { start(): void };
}

describe('call profile over room and carrier playback', () => {
  it.each(['livekit', 'twilio', 'telnyx', 'plivo'] as const)('plays turns and fences a cut reply on %s', async (kind) => {
    const media: CallMedia = kind === 'livekit' ? roomCall() : (() => {
      const call = carrierCall(kind);
      call.start();
      return call;
    })();
    try {
      const f = await fixture(false, media);
      if (kind === 'livekit') await vi.waitFor(() => expect(FakeAudioStream.opened.at(-1)).toBeDefined());
      f.turn();
      await vi.waitFor(() => expect(media.sentChunks()).toBe(1));
      expect(f.runtime.state).toBe('speaking');
      media.acknowledge(0);
      await vi.waitFor(() => expect(media.sentChunks()).toBe(2));
      media.acknowledge(1);
      await vi.waitFor(() => expect(f.runtime.state).toBe('listening'));

      f.turn();
      await vi.waitFor(() => expect(media.sentChunks()).toBe(3));
      const clears = media.clearCount();
      for (let index = 1; index <= 6; index++) {
        media.sendSpeech();
        await vi.waitFor(() => expect(f.endpoint.pushAudio).toHaveBeenCalledTimes(index));
      }
      await vi.waitFor(() => expect(f.runtime.state).toBe('listening'));
      if (kind === 'livekit') {
        // Native playout clears the track again after the pending capture settles.
        expect(media.clearCount()).toBeGreaterThan(clears);
      } else {
        expect(media.clearCount()).toBe(clears + 1);
        media.acknowledge(2);
        expect(media.acknowledgedChunks?.()).toBe(2);
      }
      expect(media.sentChunks()).toBe(3);

      f.turn();
      await vi.waitFor(() => expect(media.sentChunks()).toBe(4));
      media.acknowledge(3);
      await vi.waitFor(() => expect(media.sentChunks()).toBe(5));
      media.acknowledge(4);
      await vi.waitFor(() => expect(f.runtime.state).toBe('listening'));
      expect(f.profile.onFailure).not.toHaveBeenCalled();
      media.stop();
      await vi.waitFor(() => expect(f.runtime.state).toBe('closed'));
      await f.runtime.stopSession();
    } finally { media.transport.close(); }
  });

  it.each([true, false])('keeps the profile opening pending until carrier authorization is %s', async (authorized) => {
    const media = carrierCall('twilio', () => authorized);
    const resolved = vi.fn();
    const rejected = vi.fn();
    const startupEvents: string[] = [];
    const onFailure = vi.fn();
    try {
      const opening = fixture(false, media, (runtime, profile) => {
        profile.onFailure = onFailure;
        runtime.on('session_error', ({ source }) => startupEvents.push(source));
        runtime.on('close', ({ reason }) => startupEvents.push(reason));
      });
      void opening.then(resolved, rejected);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(resolved).not.toHaveBeenCalled();
      expect(rejected).not.toHaveBeenCalled();
      media.start();
      if (authorized) {
        const f = await opening;
        expect(f.runtime.state).toBe('listening');
        media.stop();
        await f.runtime.stopSession();
        expect(onFailure).not.toHaveBeenCalled();
        expect(startupEvents).toEqual(['transport_closed']);
      } else {
        await expect(opening).rejects.toThrow('carrier start refused');
        expect(onFailure).toHaveBeenCalledExactlyOnceWith('transport_failure');
        expect(startupEvents).toEqual(['transport', 'transport_failure']);
      }
    } finally { media.transport.close(); }
  });

  it('never opens recognition when a detector closes the call during carrier readiness', async () => {
    const media = carrierCall('twilio');
    let releaseFence!: () => void;
    const fence = new Promise<void>((resolve) => { releaseFence = resolve; });
    let failDetector!: () => void;
    let startRecognition!: () => Promise<ScopedStreamingSTTSession>;
    const closed = vi.fn();
    try {
      const opening = fixture(false, media, (runtime, profile, start) => {
        runtime.on('close', closed);
        profile.fenceInference = () => fence;
        failDetector = () => profile.vadSession.emit('error', new Error('vad fixture failed'));
        startRecognition = start;
      });
      const refused = expect(opening).rejects.toThrow('session closed during start');
      failDetector();
      expect(closed).toHaveBeenCalledOnce();
      media.start();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(startRecognition).not.toHaveBeenCalled();
      releaseFence();
      await refused;
    } finally { releaseFence(); media.transport.close(); }
  });

  it('refuses the legacy phone transport before opening scoped recognition', async () => {
    const socket = Object.assign(new EventEmitter(), { send() {}, close() {} });
    const legacy = new TelephonyStreamTransport(socket, new TwilioMediaStreamParser());
    await expect(fixture(false, { transport: legacy })).rejects.toThrow('carrier mode required');
  });
});

describe('call profile', () => {
  it('refuses foreign output before playback', async () => {
    const f = await fixture(true);
    f.turn();
    await vi.waitFor(() => expect(f.runtime.state).toBe('closed'));
    expect(f.transport.sendAudio).not.toHaveBeenCalled();
    await f.runtime.stopSession();
  });

  it('ends the call when the transport refuses its audio', async () => {
    const f = await fixture();
    f.transport.sendAudio = vi.fn(async () => {
      throw new Error('send failed');
    });
    f.turn();
    await vi.waitFor(() => expect(f.runtime.state).toBe('closed'));
    expect(f.profile.onFailure).toHaveBeenCalledOnce();
    expect(f.transport.waitForPlayback).not.toHaveBeenCalled();
    expect(f.transport.sendControl).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'agent_done' }));
    await f.runtime.stopSession();
  });

  it('stays speaking through playback, reports real PCM arrival and completes only on acknowledgement', async () => {
    const f = await fixture();
    f.audio();
    await vi.waitFor(() => expect(f.endpoint.pushAudio).toHaveBeenCalledOnce());
    f.turn();
    await vi.waitFor(() => expect(f.transport.waitForPlayback).toHaveBeenCalledOnce());
    expect(f.runtime.state).toBe('speaking');
    expect(f.transport.sendControl).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'agent_done' }));
    f.ack();
    await vi.waitFor(() => expect(f.runtime.state).toBe('listening'));
    expect(f.transport.sendControl).toHaveBeenCalledWith(expect.objectContaining({ type: 'agent_done', durationMs: 20 }));
    await f.runtime.stopSession();
    expect(f.vad.dispose).toHaveBeenCalledOnce();
  });

  it('ignores a short click and cancels at six successive twenty-millisecond speech frames', async () => {
    const f = await fixture();
    f.turn();
    await vi.waitFor(() => expect(f.runtime.state).toBe('speaking'));
    f.audio();
    await vi.waitFor(() => expect(f.endpoint.pushVadEvent).toHaveBeenCalledOnce());
    expect(f.agent.abort).not.toHaveBeenCalled();
    for (let i = 0; i < 5; i++) {
      f.audio();
      await vi.waitFor(() => expect(f.endpoint.pushAudio).toHaveBeenCalledTimes(i + 2));
    }
    await vi.waitFor(() => expect(f.agent.abort).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(f.runtime.state).toBe('listening'));
    expect(f.sessions[0]!.cancel).toHaveBeenCalledOnce();
    expect(f.transport.clearPlayback).toHaveBeenCalled();
    expect(f.profile.fenceInference).toHaveBeenCalled();
    await f.runtime.stopSession();
  });

  it('detaches without close, fences old results and requires a newer epoch', async () => {
    const f = await fixture();
    const closed = vi.fn();
    f.session.on('close', closed);
    const old = f.identity();
    await f.runtime.detach('socket_lost', 1);
    expect(closed).not.toHaveBeenCalled();
    f.endpoint.emit('turn_complete', { ...old, transcript: 'stale', confidence: 1, durationMs: 20, reason: 'manual' });
    expect(f.agent.sendText).not.toHaveBeenCalled();
    await expect(f.runtime.reattach({ workerGeneration: 1, inferenceGeneration: 2, transportEpoch: 1 })).rejects.toThrow();
    await f.runtime.reattach({ workerGeneration: 1, inferenceGeneration: 2, transportEpoch: 2 });
    const waiting = expect(f.runtime.waitForUserTurn()).rejects.toThrow('closed');
    await f.runtime.stopSession();
    await waiting;
    expect(closed).toHaveBeenCalledOnce();
  });
});
