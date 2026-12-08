/**
 * Turn capture (`captureTurns()`) in both runtimes, as an IVR gather uses it: while an owner holds the turns, a turn the
 * endpoint detector completes and the user's typed text go to the owner and never to the agent or the conversation,
 * while `turn_complete` and transcripts still arrive; the agent's reply under way is cut as the capture begins, a host
 * prompt is not; a second owner is refused; an owner that releases in its handler does not let that turn reach the
 * agent; and after `release()` a final that comes late for the captured speech reaches no one, while the next turn
 * reaches the agent once. The runtime without a call profile runs over the mock parts of
 * `VoicePipelineOrchestrator.test.ts`; the call-profile runtime over the parts of `session-events.call-profile.test.ts`.
 */
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VoicePipelineOrchestrator, type CallPipelineProfile } from '../VoicePipelineOrchestrator.js';
import type {
  AudioIdentity,
  CapturedTurn,
  EncodedAudioChunk,
  IAudioEndpointDetector,
  IBargeinHandler,
  IEndpointDetector,
  IPlaybackTransport,
  IStreamTransport,
  IVadSession,
  IVoicePipelineAgentSession,
  ScopedAudioFrame,
  ScopedStreamingSTTSession,
  StreamingSTTSession,
  StreamingTTSConfig,
  StreamingTTSSession,
  TurnCompleteEvent,
  VoicePipelineSession,
  VoiceSessionEventMap,
} from '../types.js';

/** The parts of a session without a call profile: a transport, STT and TTS sessions, a detector and an agent. */
function componentParts() {
  const transport = Object.assign(new EventEmitter(), {
    id: 'transport-1',
    state: 'open' as const,
    sendAudio: vi.fn(async () => {}),
    sendControl: vi.fn(async () => {}),
    close: vi.fn(),
  }) as unknown as IStreamTransport & EventEmitter;
  const stt = Object.assign(new EventEmitter(), { pushAudio: vi.fn(), flush: vi.fn(async () => {}), close: vi.fn() }) as unknown as StreamingSTTSession & EventEmitter;
  const tts = Object.assign(new EventEmitter(), { pushTokens: vi.fn(), flush: vi.fn(async () => {}), cancel: vi.fn(), close: vi.fn() }) as unknown as StreamingTTSSession & EventEmitter;
  const endpoint = Object.assign(new EventEmitter(), { mode: 'heuristic' as const, pushVadEvent: vi.fn(), pushTranscript: vi.fn(), reset: vi.fn() }) as unknown as IEndpointDetector & EventEmitter;
  const bargein: IBargeinHandler = { mode: 'hard-cut', handleBargein: vi.fn(() => ({ type: 'cancel' as const })) };
  const agent: IVoicePipelineAgentSession = {
    sendText: vi.fn(() => ({
      [Symbol.asyncIterator]: async function* () {
        yield 'Sure.';
      },
    })),
    abort: vi.fn(),
  };
  return { transport, stt, tts, endpoint, bargein, agent };
}

/** A session without a call profile over {@link componentParts}, with the user items and turns it emits. */
async function componentSession() {
  const parts = componentParts();
  const orchestrator = new VoicePipelineOrchestrator({ stt: 'mock-stt', tts: 'mock-tts', maxTurnDurationMs: 30_000 });
  const session = await orchestrator.startSession(parts.transport, parts.agent, {
    streamingSTT: { providerId: 'mock-stt', isStreaming: false, startSession: vi.fn(async () => parts.stt) },
    streamingTTS: { providerId: 'mock-tts', startSession: vi.fn(async () => parts.tts) },
    endpointDetector: parts.endpoint,
    bargeinHandler: parts.bargein,
  });
  const userItems: string[] = [];
  const turns: string[] = [];
  const finals: string[] = [];
  session.on('conversation_item_added', ({ item }: VoiceSessionEventMap['conversation_item_added']) => {
    if (item.role === 'user') userItems.push(item.text);
  });
  session.on('turn_complete', (event: TurnCompleteEvent) => turns.push(event.transcript));
  session.on('user_input_transcribed', (event: VoiceSessionEventMap['user_input_transcribed']) => {
    if (event.isFinal) finals.push(event.transcript);
  });
  const said = (text: string): void => {
    parts.stt.emit('transcript', { text, confidence: 0.9, words: [], isFinal: true });
    parts.endpoint.emit('turn_complete', { transcript: text, confidence: 0.9, durationMs: 800, reason: 'silence_timeout' });
  };
  return { ...parts, orchestrator, session, userItems, turns, finals, said };
}

/** The capture of a started session, which both runtimes' sessions have. */
const capture = (session: VoicePipelineSession, onTurn: (turn: CapturedTurn) => void) => session.captureTurns!(onTurn);

describe('turn capture without a call profile', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('hands a spoken PIN and typed consent to the owner, never to the agent, then gives the turns back with no late final', async () => {
    vi.useFakeTimers();
    const f = await componentSession();
    const captured: CapturedTurn[] = [];
    const held = capture(f.session, (turn) => captured.push(turn));

    // The transcriber reports speech edges.
    f.stt.emit('speech_start');
    f.said('4 2 7 1');
    f.stt.emit('speech_end');
    await vi.advanceTimersByTimeAsync(0);
    f.transport.emit('message', { type: 'text_input', text: 'yes' });
    await vi.advanceTimersByTimeAsync(0);

    expect(captured).toEqual([
      { transcript: '4 2 7 1', confidence: 0.9, durationMs: 800, reason: 'silence_timeout', source: 'speech' },
      { transcript: 'yes', confidence: 1, durationMs: 0, reason: 'manual', source: 'text' },
    ]);
    expect(f.agent.sendText).not.toHaveBeenCalled();
    expect(f.userItems).toEqual([]);
    expect(f.orchestrator.state).toBe('listening');
    // Transcripts and the spoken turn are still emitted.
    expect(f.finals).toEqual(['4 2 7 1']);
    expect(f.turns).toEqual(['4 2 7 1']);

    held.release();
    held.release();
    // A final that comes late for the captured speech, after audio has come in again, reaches neither the detector nor
    // the agent: it carries no item, and no speech has started since.
    f.transport.emit('audio', { samples: new Float32Array(2), sampleRate: 16000, timestamp: 1 });
    const pushed = vi.mocked(f.endpoint.pushTranscript).mock.calls.length;
    f.stt.emit('transcript', { text: '8', confidence: 0.9, words: [], isFinal: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.mocked(f.endpoint.pushTranscript).mock.calls.length).toBe(pushed);
    expect(f.finals).toEqual(['4 2 7 1']);

    // New speech after the release is the agent's again, once.
    f.stt.emit('speech_start');
    f.said('what are your hours');
    await vi.advanceTimersByTimeAsync(0);
    expect(f.agent.sendText).toHaveBeenCalledOnce();
    expect(f.agent.sendText).toHaveBeenCalledWith('what are your hours', expect.anything());
    expect(f.userItems).toEqual(['what are your hours']);
    await f.orchestrator.stopSession();
  });

  it("cuts the agent's reply under way, refuses a second owner, and keeps a turn its owner releases on from the agent", async () => {
    vi.useFakeTimers();
    const f = await componentSession();
    f.said('hello');
    await vi.advanceTimersByTimeAsync(0);
    expect(f.orchestrator.state).toBe('speaking');

    const first = capture(f.session, vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    expect(f.tts.cancel).toHaveBeenCalledOnce();
    expect(f.orchestrator.state).toBe('listening');
    expect(() => capture(f.session, vi.fn())).toThrow(/already captured/);
    first.release();

    // An owner that releases as it is handed the turn: the turn still never reaches the agent.
    const onTurn = vi.fn(() => second.release());
    const second = capture(f.session, onTurn);
    f.said('two');
    await vi.advanceTimersByTimeAsync(0);
    expect(onTurn).toHaveBeenCalledOnce();
    expect(f.agent.sendText).toHaveBeenCalledOnce();
    expect(f.userItems).toEqual(['hello']);

    // An owner that throws is reported, and the session goes on.
    const errors: unknown[] = [];
    f.orchestrator.on('error', (error) => errors.push(error));
    const third = capture(f.session, () => {
      throw new Error('PIN 4271 refused');
    });
    f.said('4 2 7 1');
    await vi.advanceTimersByTimeAsync(0);
    expect(errors).toHaveLength(1);
    expect(f.orchestrator.state).toBe('listening');
    third.release();
    await f.orchestrator.stopSession();
    expect(() => capture(f.session, vi.fn())).toThrow(/not started/);
  });

  it("reports an async owner's rejection as its throw is: one error, no unhandled rejection, and the session goes on", async () => {
    vi.useFakeTimers();
    const f = await componentSession();
    const errors: unknown[] = [];
    f.orchestrator.on('error', (error) => errors.push(error));
    const held = capture(f.session, async () => {
      throw new Error('PIN 4271 refused');
    });
    f.said('4 2 7 1');
    await vi.advanceTimersByTimeAsync(0);
    expect(errors).toHaveLength(1);
    expect(f.agent.sendText).not.toHaveBeenCalled();
    expect(f.orchestrator.state).toBe('listening');
    held.release();
    await f.orchestrator.stopSession();
  });

  it('leaves a host prompt playing as the capture begins', async () => {
    vi.useFakeTimers();
    const f = await componentSession();
    const prompt = f.orchestrator.say('Press one for sales.').catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(f.orchestrator.state).toBe('speaking');
    const held = capture(f.session, vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    expect(f.tts.cancel).not.toHaveBeenCalled();
    expect(f.orchestrator.state).toBe('speaking');
    held.release();
    await f.orchestrator.stopSession();
    await prompt;
  });

  it('lets a prompt that caller speech paused go on when the release drops that speech', async () => {
    vi.useFakeTimers();
    const f = await componentSession();
    vi.mocked(f.bargein.handleBargein).mockReturnValue({ type: 'pause' });
    const prompt = f.orchestrator.say('Press one for sales.').catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    const held = capture(f.session, vi.fn());
    // The caller starts to speak over the prompt, which pauses it until the floor is decided.
    f.stt.emit('speech_start');
    await vi.advanceTimersByTimeAsync(0);
    expect(f.transport.sendControl).toHaveBeenCalledWith({ type: 'barge_in', action: { type: 'pause' } });

    // The release drops that speech, whose end is then never taken: the prompt resumes rather than waiting for it.
    held.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.transport.sendControl).toHaveBeenCalledWith({ type: 'barge_in', action: { type: 'resume' } });
    expect(f.orchestrator.state).toBe('speaking');
    await f.orchestrator.stopSession();
    await prompt;
  });

  it('takes the finals of a backup without speech edges after a release, once recognition changed provider', async () => {
    vi.useFakeTimers();
    const f = await componentSession();
    const held = capture(f.session, vi.fn());
    f.stt.emit('speech_start');
    f.said('4 2 7 1');
    f.stt.emit('speech_end');
    await vi.advanceTimersByTimeAsync(0);
    held.release();

    // The provider that reported speech edges gives way to a backup that reports none: its finals are new speech.
    f.orchestrator.reportRecognitionFailover();
    f.transport.emit('audio', { samples: new Float32Array(2), sampleRate: 16000, timestamp: 1 });
    f.said('what are your hours');
    await vi.advanceTimersByTimeAsync(0);
    expect(f.finals).toEqual(['4 2 7 1', 'what are your hours']);
    expect(f.endpoint.pushTranscript).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'what are your hours' }));
    await f.orchestrator.stopSession();
  });

  it("drops the recognizer's replay of the captured speech at the release, so a later failover replays none of it", async () => {
    vi.useFakeTimers();
    const f = await componentSession();
    const dropReplay = vi.fn();
    Object.assign(f.stt, { dropReplay });
    const held = capture(f.session, vi.fn());
    f.transport.emit('audio', { samples: new Float32Array(2), sampleRate: 16000, timestamp: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(dropReplay).not.toHaveBeenCalled();
    held.release();
    expect(dropReplay).toHaveBeenCalledOnce();
    // The host's own clear drops it too.
    f.orchestrator.clearUserTurn();
    expect(dropReplay).toHaveBeenCalledTimes(2);
    await f.orchestrator.stopSession();
  });

  it("ends the user's speech a provider started and never ended when recognition changes provider, so a gather's timer runs again", async () => {
    vi.useFakeTimers();
    const f = await componentSession();
    const users: string[] = [];
    f.session.on('user_state_changed', ({ oldState, newState }: VoiceSessionEventMap['user_state_changed']) => users.push(`${oldState}>${newState}`));
    f.stt.emit('speech_start');
    await vi.advanceTimersByTimeAsync(0);
    expect(f.session.userState).toBe('speaking');
    // The provider fails before its speech_end: the backup replays, and reports its own start if it hears speech.
    f.orchestrator.reportRecognitionFailover();
    expect(users).toEqual(['listening>speaking', 'speaking>listening']);
    expect(f.session.userState).toBe('listening');
    f.stt.emit('speech_start');
    await vi.advanceTimersByTimeAsync(0);
    expect(users).toEqual(['listening>speaking', 'speaking>listening', 'listening>speaking']);
    // A failover with no speech under way leaves the user's state as it is.
    f.stt.emit('speech_end');
    await vi.advanceTimersByTimeAsync(0);
    f.orchestrator.reportRecognitionFailover();
    expect(users).toHaveLength(4);
    await f.orchestrator.stopSession();
  });

  it('gives typed text admitted during a capture to no one when the capture releases before the text is taken', async () => {
    vi.useFakeTimers();
    const f = await componentSession();
    const captured: CapturedTurn[] = [];
    const held = capture(f.session, (turn) => captured.push(turn));
    // The text is admitted while the capture holds, and taken after it has released.
    f.transport.emit('message', { type: 'text_input', text: 'yes' });
    held.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(captured).toEqual([]);
    expect(f.agent.sendText).not.toHaveBeenCalled();
    expect(f.userItems).toEqual([]);
    await f.orchestrator.stopSession();
  });

  it('gives typed text that waits for a cut reply to unwind to no one when its capture is released meanwhile', async () => {
    vi.useFakeTimers();
    const f = await componentSession();
    // The agent's stream does not end when it is aborted, so a typed text waits out the unwind bound.
    vi.mocked(f.agent.sendText).mockImplementation(() => ({
      [Symbol.asyncIterator]: async function* () {
        yield 'Sure.';
        await new Promise<never>(() => {});
      },
    }));
    f.said('hello');
    await vi.advanceTimersByTimeAsync(0);
    expect(f.agent.sendText).toHaveBeenCalledOnce();
    const captured: CapturedTurn[] = [];
    const held = capture(f.session, (turn) => captured.push(turn));
    await vi.advanceTimersByTimeAsync(0);
    f.transport.emit('message', { type: 'text_input', text: 'yes' });
    await vi.advanceTimersByTimeAsync(0);
    held.release();
    await vi.advanceTimersByTimeAsync(3_000);

    expect(captured).toEqual([]);
    expect(f.agent.sendText).toHaveBeenCalledOnce();
    expect(f.userItems).not.toContain('yes');
    const stopped = f.orchestrator.stopSession();
    await vi.advanceTimersByTimeAsync(5_000);
    await stopped;
  });

  it('lets typed text of a released capture cut nothing: a prompt that starts while the text waits plays on', async () => {
    vi.useFakeTimers();
    const f = await componentSession();
    vi.mocked(f.agent.sendText).mockImplementation(() => ({
      [Symbol.asyncIterator]: async function* () {
        yield 'Sure.';
        await new Promise<never>(() => {});
      },
    }));
    f.said('hello');
    await vi.advanceTimersByTimeAsync(0);
    const held = capture(f.session, vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    // The text is the capture's, and waits for the cut reply's request to unwind.
    f.transport.emit('message', { type: 'text_input', text: 'yes' });
    await vi.advanceTimersByTimeAsync(0);
    held.release();
    const cuts: string[] = [];
    f.session.on('barge_in', ({ cause }: VoiceSessionEventMap['barge_in']) => cuts.push(cause));
    const aborts = vi.mocked(f.agent.abort!).mock.calls.length;
    // The host plays the next menu while the text still waits.
    const prompt = f.orchestrator.say('Press 1 for sales.');
    void prompt.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(cuts).toEqual([]);
    expect(vi.mocked(f.agent.abort!).mock.calls.length).toBe(aborts);
    expect(vi.mocked(f.tts.pushTokens).mock.calls.map(([text]) => text)).toContain('Press 1 for sales.');
    expect(f.userItems).not.toContain('yes');
    const stopped = f.orchestrator.stopSession();
    await vi.advanceTimersByTimeAsync(5_000);
    await stopped;
  });
});

/** A call over fake parts, as `session-events.call-profile.test.ts` builds it, with the call's identity readable. */
async function callSession(overrides: Partial<CallPipelineProfile> = {}) {
  const initial: AudioIdentity = {
    scopeId: 'scope-a',
    callId: 'call-a',
    turnId: 'turn-a',
    generation: { workerGeneration: 1, inferenceGeneration: 1, transportEpoch: 1 },
  };
  let identity = initial;
  let ack!: () => void;
  const transport: IPlaybackTransport = Object.assign(new EventEmitter(), {
    id: 'transport-a',
    state: 'open' as const,
    sendAudio: vi.fn(async () => {}),
    sendControl: vi.fn(async () => {}),
    close: vi.fn(),
    waitForPlayback: vi.fn(
      async (generation: AudioIdentity['generation'], sequence: number, signal: AbortSignal) =>
        new Promise<{ generation: AudioIdentity['generation']; sequence: number; playedSamples: number; sampleRate: number }>((resolve, reject) => {
          ack = () => resolve({ generation, sequence, playedSamples: 320, sampleRate: 16000 });
          if (signal.aborted) reject(new Error('aborted'));
          else signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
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
    onGeneration: vi.fn(async () => {}),
    onInterrupted: vi.fn(),
    onFailure: vi.fn(),
    fenceInference: vi.fn(async () => {}),
    ...overrides,
  };
  const runtime = new VoicePipelineOrchestrator({ stt: 'fake', tts: 'fake' });
  const session = await runtime.startSession(transport, agent, {
    streamingSTT: { providerId: 'fake', isStreaming: true, startSession: async () => stt },
    streamingTTS: {
      providerId: 'fake',
      startSession: async (config?: StreamingTTSConfig) => {
        let sink: ((chunk: EncodedAudioChunk) => Promise<void>) | undefined;
        // The characters written so far: each write reports its usage, and the flush the final usage, as a provider does.
        let written = 0;
        const usage = (status: 'running' | 'completed') => ({
          ...config!.call!,
          providerId: 'fake',
          acceptedCharacters: written,
          generatedSamples: 320,
          sampleRate: 16000,
          status,
          final: status === 'completed',
        });
        const t: StreamingTTSSession = Object.assign(new EventEmitter(), {
          pushTokens() {},
          setAudioSink(fn: (chunk: EncodedAudioChunk) => Promise<void>) {
            sink = fn;
          },
          async writeTokens(token: string) {
            const scoped = config!.call!;
            written += token.length;
            t.emit('usage', usage('running'));
            await sink!({
              scopeId: scoped.scopeId,
              callId: scoped.callId,
              audio: Buffer.alloc(640),
              format: 'pcm',
              container: 'raw',
              sampleRate: 16000,
              durationMs: 20,
              text: 'hello',
              generation: { ...scoped.generation },
            });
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
  const userItems: string[] = [];
  session.on('conversation_item_added', ({ item }: VoiceSessionEventMap['conversation_item_added']) => {
    if (item.role === 'user') userItems.push(item.text);
  });
  let sampleSequence = 0;
  /** 20 ms of the caller's audio on the transport. */
  const audio = () => transport.emit('audio', { samples: new Float32Array(320), sampleRate: 16000, channels: 1, timestamp: ++sampleSequence * 20 });
  /** The detector completes a turn of `id`'s recognition turn, the call's current one when not given. */
  const turn = (transcript: string, id: AudioIdentity = identity) =>
    endpoint.emit('turn_complete', { ...id, transcript, confidence: 1, durationMs: 20, reason: 'manual' });
  return { runtime, session, transport, stt, agent, profile, endpoint, userItems, turn, audio, identity: () => identity, ack: () => ack() };
}

describe('turn capture under a call profile', () => {
  it('hands a spoken PIN and typed consent to the owner, moves the recognition on, and drops a late turn of the captured speech', async () => {
    const f = await callSession();
    const captured: CapturedTurn[] = [];
    const resets = (): number => vi.mocked(f.stt.reset).mock.calls.length;
    const before = resets();
    const held = capture(f.session, (turn) => captured.push(turn));

    f.turn('4 2 7 1');
    // The recognition moves to a new turn: what the recognizer held of the PIN is dropped.
    await vi.waitFor(() => expect(resets()).toBe(before + 1));
    f.transport.emit('message', { type: 'text_input', text: 'yes' });
    await vi.waitFor(() => expect(captured).toHaveLength(2));
    expect(captured).toEqual([
      { transcript: '4 2 7 1', confidence: 1, durationMs: 20, reason: 'manual', source: 'speech' },
      { transcript: 'yes', confidence: 1, durationMs: 0, reason: 'manual', source: 'text' },
    ]);
    expect(f.agent.sendText).not.toHaveBeenCalled();
    expect(f.userItems).toEqual([]);

    const during = f.identity();
    held.release();
    // The typed text moved the recognition on once more, and the release once more.
    await vi.waitFor(() => expect(resets()).toBe(before + 3));
    // A turn of the recognition turn the capture held reaches no one.
    f.turn('8', during);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(f.agent.sendText).not.toHaveBeenCalled();

    // The next turn is the agent's, once.
    f.turn('what are your hours');
    await vi.waitFor(() => expect(f.transport.waitForPlayback).toHaveBeenCalledOnce());
    expect(f.agent.sendText).toHaveBeenCalledOnce();
    expect(f.agent.sendText).toHaveBeenCalledWith('what are your hours', expect.anything());
    expect(f.userItems).toEqual(['what are your hours']);
    f.ack();
    await vi.waitFor(() => expect(f.runtime.state).toBe('listening'));
    expect(f.profile.onFailure).not.toHaveBeenCalled();
    await f.runtime.stopSession();
  });

  it("cuts a reply whose turn is still changing its generation before the agent is asked", async () => {
    const f = await callSession();
    f.turn('hello');
    // The turn was taken a moment ago: its generation change is still under way.
    const held = capture(f.session, vi.fn());
    await vi.waitFor(() => expect(f.runtime.state).toBe('listening'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.agent.sendText).not.toHaveBeenCalled();
    expect(f.transport.waitForPlayback).not.toHaveBeenCalled();
    held.release();
    expect(f.profile.onFailure).not.toHaveBeenCalled();
    await f.runtime.stopSession();
  });

  it('plays a prompt spoken right after a captured turn once the recognition has moved on', async () => {
    const f = await callSession();
    const held = capture(f.session, vi.fn());
    f.turn('nine');
    // The captured turn moves the recognition on; a retry prompt spoken meanwhile waits for it, then plays.
    const prompt = f.runtime.say('Sorry, that is not an option.');
    await vi.waitFor(() => expect(f.transport.waitForPlayback).toHaveBeenCalledOnce());
    f.ack();
    await expect(prompt).resolves.toBeUndefined();
    expect(f.agent.sendText).not.toHaveBeenCalled();
    held.release();
    expect(f.profile.onFailure).not.toHaveBeenCalled();
    await f.runtime.stopSession();
  });

  it('keeps a prompt said with allowInterruptions: false playing through the caller\'s speech', async () => {
    const f = await callSession();
    const prompt = f.runtime.say('Please hold.', { allowInterruptions: false });
    await vi.waitFor(() => expect(f.transport.waitForPlayback).toHaveBeenCalledOnce());
    // Six 20 ms frames of speech reach the profile's 120 ms, which cut a reply.
    for (let i = 0; i < 6; i++) {
      f.audio();
      await vi.waitFor(() => expect(f.endpoint.pushAudio).toHaveBeenCalledTimes(i + 1));
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.runtime.state).toBe('speaking');
    f.ack();
    await expect(prompt).resolves.toBeUndefined();
    expect(f.profile.onFailure).not.toHaveBeenCalled();
    await f.runtime.stopSession();
  });

  it('cuts a prompt the host interrupts while it is still being prepared, before it speaks', async () => {
    const f = await callSession();
    const prompt = f.runtime.say('Please hold.');
    // The prompt is changing its generation as it is prepared: the cut waits the change out, then cuts the prompt.
    expect(f.runtime.state).toBe('processing');
    const cut = f.runtime.interrupt();
    await vi.waitFor(() => expect(f.runtime.state).toBe('listening'));
    await cut;
    await expect(prompt).resolves.toBeUndefined();
    expect(f.transport.waitForPlayback).not.toHaveBeenCalled();
    expect(f.profile.onFailure).not.toHaveBeenCalled();
    await f.runtime.stopSession();
  });

  it("keeps a floor-holding prompt's hold when an earlier cut prompt settles after it began", async () => {
    const f = await callSession({ abortGraceMs: 10 });
    f.runtime.on('error', vi.fn());
    // The first prompt's agent_speaking send stalls, so that prompt settles only after the cut stopped waiting for it.
    const send = f.transport.sendControl;
    let stalled = false;
    let releaseSend!: () => void;
    (f.transport as any).sendControl = vi.fn((message: any) => {
      if (!stalled && message?.type === 'agent_speaking') {
        stalled = true;
        return new Promise<void>((resolve) => { releaseSend = resolve; });
      }
      return send(message);
    });
    const first = f.runtime.say('Please hold.', { allowInterruptions: false });
    await vi.waitFor(() => expect(stalled).toBe(true));
    await f.runtime.interrupt();
    expect(f.runtime.state).toBe('listening');

    const second = f.runtime.say('Your call is important to us.', { allowInterruptions: false });
    await vi.waitFor(() => expect(f.transport.waitForPlayback).toHaveBeenCalledOnce());
    releaseSend();
    await first;
    // Speech that reaches the length that cuts a reply leaves the second prompt playing.
    for (let i = 0; i < 6; i++) {
      f.audio();
      await vi.waitFor(() => expect(f.endpoint.pushAudio).toHaveBeenCalledTimes(i + 1));
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.runtime.state).toBe('speaking');
    f.ack();
    await expect(second).resolves.toBeUndefined();
    await f.runtime.stopSession();
  });

  it("drops a cut prompt's floor hold, so speech cuts a prompt that may be cut and starts before the cut one settles", async () => {
    const f = await callSession({ abortGraceMs: 10 });
    f.runtime.on('error', vi.fn());
    // The first prompt's agent_speaking send stalls, so that prompt settles only after the cut stopped waiting for it.
    const send = f.transport.sendControl;
    let stalled = false;
    let releaseSend!: () => void;
    (f.transport as any).sendControl = vi.fn((message: any) => {
      if (!stalled && message?.type === 'agent_speaking') {
        stalled = true;
        return new Promise<void>((resolve) => { releaseSend = resolve; });
      }
      return send(message);
    });
    const first = f.runtime.say('Please hold.', { allowInterruptions: false });
    await vi.waitFor(() => expect(stalled).toBe(true));
    await f.runtime.interrupt();
    expect(f.runtime.state).toBe('listening');

    // A prompt speech may cut starts while the first is still pending: speech long enough to cut a reply cuts it.
    const second = f.runtime.say('Press one for sales.').catch(() => {});
    await vi.waitFor(() => expect(f.transport.waitForPlayback).toHaveBeenCalledOnce());
    for (let i = 0; i < 6; i++) {
      f.audio();
      await vi.waitFor(() => expect(f.endpoint.pushAudio).toHaveBeenCalledTimes(i + 1));
    }
    await vi.waitFor(() => expect(f.runtime.state).not.toBe('speaking'));
    releaseSend();
    await first;
    await second;
    await f.runtime.stopSession();
  });

  it("cuts the agent's reply under way and refuses a second owner", async () => {
    const f = await callSession();
    f.turn('hello');
    await vi.waitFor(() => expect(f.transport.waitForPlayback).toHaveBeenCalledOnce());
    expect(f.runtime.state).toBe('speaking');

    const held = capture(f.session, vi.fn());
    await vi.waitFor(() => expect(f.runtime.state).toBe('listening'));
    expect(f.agent.abort).toHaveBeenCalled();
    expect(() => capture(f.session, vi.fn())).toThrow(/already captured/);
    held.release();
    expect(f.profile.onFailure).not.toHaveBeenCalled();
    await f.runtime.stopSession();
    expect(() => capture(f.session, vi.fn())).toThrow(/not started/);
  });

  it('moves the recognition to a new turn once the call listens again, for a capture released while a prompt plays', async () => {
    const f = await callSession();
    const held = capture(f.session, vi.fn());
    const prompt = f.runtime.pushToTTS('Please hold.');
    await vi.waitFor(() => expect(f.transport.waitForPlayback).toHaveBeenCalledOnce());
    expect(f.runtime.state).toBe('speaking');
    // What the caller says over the prompt is in the prompt's recognition turn.
    const during = f.identity();
    held.release();
    f.ack();
    await prompt;
    // Once the prompt has played, the recognition leaves the turn the capture held.
    await vi.waitFor(() => expect(f.identity().turnId).not.toBe(during.turnId));
    await vi.waitFor(() => expect(f.runtime.state).toBe('listening'));
    f.turn('8', during);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(f.agent.sendText).not.toHaveBeenCalled();
    expect(f.userItems).toEqual([]);

    // The next turn is the agent's.
    f.turn('what are your hours');
    await vi.waitFor(() => expect(f.agent.sendText).toHaveBeenCalledOnce());
    expect(f.agent.sendText).toHaveBeenCalledWith('what are your hours', expect.anything());
    expect(f.profile.onFailure).not.toHaveBeenCalled();
    await f.runtime.stopSession();
  });

  it('gives typed text admitted during a capture to no one when the capture releases before the call takes it', async () => {
    const f = await callSession();
    const captured: CapturedTurn[] = [];
    const held = capture(f.session, (turn) => captured.push(turn));
    f.transport.emit('message', { type: 'text_input', text: 'yes' });
    held.release();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(captured).toEqual([]);
    expect(f.agent.sendText).not.toHaveBeenCalled();
    expect(f.userItems).toEqual([]);
    await f.runtime.stopSession();
  });

  it('refuses a capture while the call is still starting', async () => {
    // The orchestrator that is starting, read as its startSession() begins.
    const startSession = VoicePipelineOrchestrator.prototype.startSession as (...args: unknown[]) => Promise<VoicePipelineSession>;
    let starting: VoicePipelineOrchestrator | undefined;
    const spy = vi.spyOn(VoicePipelineOrchestrator.prototype, 'startSession').mockImplementation(function (this: VoicePipelineOrchestrator, ...args: unknown[]) {
      starting = this;
      return startSession.apply(this, args);
    } as any);
    let refusal: unknown;
    try {
      // The call's first generation is set up as it starts: a capture asked for then is refused.
      const f = await callSession({
        onGeneration: vi.fn(async () => {
          if (refusal !== undefined) return;
          try {
            starting!.captureTurns(vi.fn());
            refusal = null;
          } catch (error) {
            refusal = error;
          }
        }),
      });
      expect(refusal).toBeInstanceOf(Error);
      expect((refusal as Error).message).toMatch(/not started/);
      // Started, the call takes a capture.
      capture(f.session, vi.fn()).release();
      await f.runtime.stopSession();
    } finally {
      spy.mockRestore();
    }
  });

  it("reports an async owner's rejection as its throw is, and the call goes on", async () => {
    const f = await callSession();
    const errors: unknown[] = [];
    f.runtime.on('error', (error) => errors.push(error));
    const held = capture(f.session, async () => {
      throw new Error('PIN 4271 refused');
    });
    f.turn('4 2 7 1');
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(f.agent.sendText).not.toHaveBeenCalled();
    held.release();
    await f.runtime.stopSession();
  });

  it('fails the call when the fence of a reply a capture cuts fails, and the close still releases the call', async () => {
    // The cut's fence is refused; the close that follows fences again, and that one succeeds.
    const fenceInference = vi.fn<CallPipelineProfile['fenceInference']>()
      .mockRejectedValueOnce(new Error('fence refused'))
      .mockResolvedValue(undefined);
    const f = await callSession({ fenceInference });
    f.runtime.on('error', vi.fn());
    f.turn('hello');
    await vi.waitFor(() => expect(f.transport.waitForPlayback).toHaveBeenCalledOnce());
    expect(fenceInference).not.toHaveBeenCalled();
    capture(f.session, vi.fn());
    await vi.waitFor(() => expect(f.profile.onFailure).toHaveBeenCalledWith('provider_failure'));
    // The close completes: the failed cut, reported as the call's failure, does not fail it again.
    await f.runtime.stopSession();
    expect(fenceInference.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(f.transport.close).toHaveBeenCalledWith(1000, 'session closed');
  });

  it("fails the call when the host's cut of a reply cannot complete, so the call's cleanup runs", async () => {
    const fenceInference = vi.fn<CallPipelineProfile['fenceInference']>()
      .mockRejectedValueOnce(new Error('fence refused'))
      .mockResolvedValue(undefined);
    const f = await callSession({ fenceInference });
    f.runtime.on('error', vi.fn());
    f.turn('hello');
    await vi.waitFor(() => expect(f.transport.waitForPlayback).toHaveBeenCalledOnce());
    // A key over the reply: the host cuts it, and the cut's fence is refused.
    await expect(f.runtime.interrupt()).rejects.toThrow('fence refused');
    await vi.waitFor(() => expect(f.profile.onFailure).toHaveBeenCalledWith('provider_failure'));
    await f.runtime.stopSession();
    expect(f.transport.close).toHaveBeenCalledWith(1000, 'session closed');
  });

  it("drops the language of a captured turn that never completed when the release moves the recognition on", async () => {
    const f = await callSession();
    const languages: Array<string | undefined> = [];
    f.session.on('conversation_item_added', ({ item }: VoiceSessionEventMap['conversation_item_added']) => {
      if (item.role === 'user') languages.push(item.language);
    });
    const finals: string[] = [];
    f.session.on('user_input_transcribed', (event: VoiceSessionEventMap['user_input_transcribed']) => {
      if (event.isFinal) finals.push(event.transcript);
    });
    const held = capture(f.session, vi.fn());
    const during = f.identity();
    // A final in Spanish, of a turn the detector never completes.
    f.stt.emit('transcript', { ...during, text: 'cuatro', isFinal: true, confidence: 0.9, language: 'es' });
    await vi.waitFor(() => expect(finals).toEqual(['cuatro']));
    held.release();
    await vi.waitFor(() => expect(f.identity().turnId).not.toBe(during.turnId));
    await vi.waitFor(() => expect(f.runtime.state).toBe('listening'));

    // The next turn names no language of its own: it takes none of the dropped turn's.
    f.turn('what are your hours');
    await vi.waitFor(() => expect(f.agent.sendText).toHaveBeenCalledOnce());
    expect(f.userItems).toEqual(['what are your hours']);
    expect(languages).toEqual([undefined]);
    await f.runtime.stopSession();
  });

  it('moves the recognition to a new turn for a capture released while the call resets its input after a prompt', async () => {
    const f = await callSession();
    const held = capture(f.session, vi.fn());
    const prompt = f.runtime.pushToTTS('Please hold.');
    await vi.waitFor(() => expect(f.transport.waitForPlayback).toHaveBeenCalledOnce());
    const during = f.identity();
    // The input reset that follows the prompt's playout, which keeps the prompt's turn, waits until the test lets it go.
    let letGo!: () => void;
    const gate = new Promise<void>((resolve) => { letGo = resolve; });
    const resets = vi.mocked(f.stt.reset).mock.calls.length;
    vi.mocked(f.stt.reset).mockImplementationOnce(async () => { await gate; });
    f.ack();
    await vi.waitFor(() => expect(vi.mocked(f.stt.reset).mock.calls.length).toBe(resets + 1));
    held.release();
    letGo();
    await prompt;

    // Once the call listens, the recognition leaves the turn the capture held, and a late turn of it reaches no one.
    await vi.waitFor(() => expect(f.identity().turnId).not.toBe(during.turnId));
    await vi.waitFor(() => expect(f.runtime.state).toBe('listening'));
    f.turn('8', during);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(f.agent.sendText).not.toHaveBeenCalled();
    expect(f.userItems).toEqual([]);

    // The next turn is the agent's.
    f.turn('what are your hours');
    await vi.waitFor(() => expect(f.agent.sendText).toHaveBeenCalledOnce());
    expect(f.agent.sendText).toHaveBeenCalledWith('what are your hours', expect.anything());
    expect(f.userItems).toEqual(['what are your hours']);
    expect(f.profile.onFailure).not.toHaveBeenCalled();
    await f.runtime.stopSession();
  });
});
