/**
 * @module voice-pipeline/__tests__/VoicePipelineOrchestrator.spec
 *
 * Tests for the VoicePipelineOrchestrator state machine. All pipeline
 * components (STT, TTS, endpoint detector, barge-in handler, agent session)
 * are mocked to isolate the orchestrator's wiring and state transition logic.
 *
 * ## What is tested
 *
 * - Initial state is `'idle'`
 * - startSession transitions to `'listening'`
 * - Audio frames are forwarded from transport to STT
 * - Transcript events are forwarded from STT to endpoint detector AND transport
 * - turn_complete triggers LISTENING -> PROCESSING -> SPEAKING transitions
 * - LLM tokens are piped to TTS during SPEAKING
 * - TTS audio chunks are forwarded to transport
 * - flush_complete triggers SPEAKING -> LISTENING
 * - Barge-in (speech_start during SPEAKING) cancels TTS and returns to LISTENING
 * - Transport disconnect transitions to CLOSED
 * - stopSession tears down all components
 * - VAD events are forwarded from STT speech_start/speech_end to endpoint detector
 * - turn_complete is re-emitted on the orchestrator, so waitForUserTurn() resolves
 * - A turn_complete listener that stops the session leaves it closed, and no turn is taken
 * - A turn_complete listener that throws is reported; the listeners after it run and the turn is taken
 * - A transport send that rejects is reported once as 'error' and the turn goes on; with nothing listening
 *   for 'error' it is written as a console warning that names the failure, as is an 'error' listener that
 *   throws or rejects, and the listeners after that one still get the failure
 * - The errorMonitor listeners get each failure first, even when nothing listens for 'error'
 * - A listener's rejection is reported from a promise of another realm or library as from a native one
 * - Of the audio chunks a transport refuses, the first of each reply is reported and the rest of that reply's
 *   are not, whatever order the replies' sends settle in; a refused control message is reported each time
 * - A send refused with a value String() cannot print (an object without a prototype, a revoked proxy) is
 *   reported, as is an 'error' listener that throws one, and nothing is left unhandled
 * - A session takes speech from the first source it receives, the transport's audio or a client's transcripts;
 *   what arrives from the other is dropped, and the drop is reported once
 * - A session started on a detector an earlier session used hands its first final to the agent: no late final of
 *   the earlier session's last turn is awaited
 * - A detector the host hands to one session after another loses each session's listeners as it stops, and as a
 *   start fails, with no listener-limit warning
 * - On the HeuristicEndpointDetector, a backchannel is dropped only while the agent holds the floor: said while the
 *   agent speaks, keyed by an item or not and whatever its trailing punctuation, or after the user's turn completed
 *   and before the reply has a word; while the agent listens a lone one is the user's turn, after a statement as
 *   after a question; a client's lone backchannel said while the agent speaks reaches the detector on its own, and
 *   a detector without isBackchannel() gets every client final joined
 * - A lone final that ends with a question mark, such as "Right?" after a statement, is the user's turn; the session
 *   tells the detector the agent listens as it starts, so a lone "sure" as its first utterance is the user's turn
 * - On the HeuristicEndpointDetector, a transcriber that sends each keyed final before its end of speech, as Deepgram
 *   does and marks with beforeSpeechEnd, has every turn handed to the agent, the second one included
 * - With the stock handlers, barge-in follows the user's speech as it grows: the handler is asked at its start and
 *   every 100 ms while it lasts, with the speech so far, the reply's text and the audio sent. HardCut cancels once the
 *   speech reaches minSpeechMs and lets a shorter sound go. SoftFade's pause holds the reply's audio, and the speech's
 *   end decides: a final with words cancels the reply and becomes the user's turn, from the STT session or a client's
 *   line, whether it comes before or after the end of speech, keyed by an item or not; a backchannel or no final
 *   within 1,500 ms resumes the reply where it paused, and a reply whose synthesis completed during the pause ends
 *   after the resume; a final with words that comes after the resume, while the reply plays, cuts it and becomes the
 *   user's turn, and speech that starts after the resume pauses the reply again and resumes it on its own final.
 *   SoftFade cancels at cancelMs before any final, and a stop during a pause leaves no timer behind.
 *   falseInterruptionMs sets how long a pause waits for the final, from the end of speech: a final with words within
 *   it cuts the reply though the handler answers it late, and the constructor refuses one that is not a finite number
 *   of zero or more
 * - The session events: one turn emits the agent's and the user's states, the transcripts, the user's item, the
 *   reply's speech and its item, in order, on the orchestrator from before startSession() returns and on the session;
 *   a cancel emits barge_in and an interrupted item; a failure keeps its Error on 'error' and errorMonitor and adds
 *   session_error before close; session_started goes out as the session opens and session_ended before the transport
 *   closes; state_change and turn_complete stay beside the new events; the user is away after userAwayTimeoutMs
 * - Typed text, a text_input message, is a user turn of its own, an item with source 'text' and no turn_complete:
 *   while the agent speaks it cancels the reply as a cancel barge-in does, with no speech, and the agent receives the
 *   text once the cut reply's request has ended, as AgentSessionVoiceAdapter needs; while the session listens it drops
 *   the speech the detector holds and starts a turn; a text the check refuses is dropped; and it is no speech, so a
 *   session that takes its speech from audio or from client transcripts takes it all the same; a text that cuts the
 *   reply while the session's StreamingTTSChain switches to its next provider, the one in use having failed mid-reply,
 *   is answered through that provider, and its reply ends as it played
 * - The floor until playout: a reply stays speaking until a transport that reports its playout says the audio played,
 *   or, on one that cannot, for the sent audio's duration, at most maxPlayoutWaitMs; a barge-in or a stop ends the wait
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { VoicePipelineOrchestrator } from '../VoicePipelineOrchestrator.js';
import { HeuristicEndpointDetector } from '../HeuristicEndpointDetector.js';
import { HardCutBargeinHandler } from '../HardCutBargeinHandler.js';
import { SoftFadeBargeinHandler } from '../SoftFadeBargeinHandler.js';
import { AgentSessionVoiceAdapter } from '../providers/AgentSessionVoiceAdapter.js';
import { StreamingTTSChain } from '../providers/StreamingTTSChain.js';
import { StreamingSTTChain } from '../providers/StreamingSTTChain.js';
import { defaultCapabilities, type HealthyProvider } from '../HealthyProvider.js';
import { recordSessionEvents } from './session-event-log.js';
import type {
  AudioFrame,
  BargeinAction,
  EncodedAudioChunk,
  IBargeinHandler,
  IEndpointDetector,
  IStreamTransport,
  IStreamingSTT,
  IStreamingTTS,
  IVoicePipelineAgentSession,
  StreamingSTTSession,
  StreamingTTSSession,
  TurnCompleteEvent,
  VoiceConversationItem,
  VoicePipelineConfig,
  VoiceSessionEventMap,
} from '../types.js';

// ============================================================================
// Mock factories
// ============================================================================

/** Creates a mock IStreamTransport backed by an EventEmitter. */
function createMockTransport(): IStreamTransport & EventEmitter {
  const emitter = new EventEmitter() as IStreamTransport & EventEmitter;
  Object.defineProperty(emitter, 'id', { value: 'transport-1' });
  Object.defineProperty(emitter, 'state', { value: 'open', writable: true });
  (emitter as any).sendAudio = vi.fn().mockResolvedValue(undefined);
  (emitter as any).sendControl = vi.fn().mockResolvedValue(undefined);
  (emitter as any).close = vi.fn();
  return emitter;
}

/** Creates a mock StreamingSTTSession that can emit transcript/speech events. */
function createMockSTTSession(): StreamingSTTSession & EventEmitter {
  const emitter = new EventEmitter() as StreamingSTTSession & EventEmitter;
  (emitter as any).pushAudio = vi.fn();
  (emitter as any).flush = vi.fn().mockResolvedValue(undefined);
  (emitter as any).close = vi.fn();
  return emitter;
}

/** Creates a mock IStreamingSTT factory that resolves with the given session. */
function createMockSTT(session: StreamingSTTSession): IStreamingSTT {
  return {
    providerId: 'mock-stt',
    isStreaming: false,
    startSession: vi.fn().mockResolvedValue(session),
  };
}

/** Creates a mock StreamingTTSSession that can emit audio/flush_complete. */
function createMockTTSSession(): StreamingTTSSession & EventEmitter {
  const emitter = new EventEmitter() as StreamingTTSSession & EventEmitter;
  (emitter as any).pushTokens = vi.fn();
  (emitter as any).flush = vi.fn().mockResolvedValue(undefined);
  (emitter as any).cancel = vi.fn();
  (emitter as any).close = vi.fn();
  return emitter;
}

/** Creates a mock IStreamingTTS factory that resolves with the given session. */
function createMockTTS(session: StreamingTTSSession): IStreamingTTS {
  return {
    providerId: 'mock-tts',
    startSession: vi.fn().mockResolvedValue(session),
  };
}

/** Creates a mock IEndpointDetector backed by an EventEmitter. */
function createMockEndpoint(): IEndpointDetector & EventEmitter {
  const emitter = new EventEmitter() as IEndpointDetector & EventEmitter;
  Object.defineProperty(emitter, 'mode', { value: 'heuristic' });
  (emitter as any).pushVadEvent = vi.fn();
  (emitter as any).pushTranscript = vi.fn();
  (emitter as any).reset = vi.fn();
  return emitter;
}

/** Creates a mock IBargeinHandler that returns the specified action. */
function createMockBargeinHandler(action: BargeinAction = { type: 'cancel' }): IBargeinHandler {
  return {
    mode: 'hard-cut',
    handleBargein: vi.fn().mockReturnValue(action),
  };
}

/** Creates a mock agent session that yields the given tokens from sendText. */
function createMockAgentSession(tokens: string[] = ['Hello', ' world']): IVoicePipelineAgentSession {
  return {
    sendText: vi.fn().mockReturnValue({
      [Symbol.asyncIterator]: async function* () {
        for (const t of tokens) yield t;
      },
    }),
    abort: vi.fn(),
  };
}

/** Creates a minimal VoicePipelineConfig with sensible test defaults. */
function makeConfig(overrides?: Partial<VoicePipelineConfig>): VoicePipelineConfig {
  return {
    stt: 'mock-stt',
    tts: 'mock-tts',
    maxTurnDurationMs: 30_000,
    ...overrides,
  };
}

/** Creates a minimal AudioFrame for injection tests. */
function makeFrame(): AudioFrame {
  return {
    samples: new Float32Array([0.1, 0.2]),
    sampleRate: 16000,
    timestamp: Date.now(),
  };
}

/** Creates a minimal TurnCompleteEvent for triggering turn processing. */
function makeTurnComplete(): TurnCompleteEvent {
  return {
    transcript: 'Hello there',
    confidence: 0.95,
    durationMs: 1200,
    reason: 'silence_timeout',
  };
}

/** Creates a minimal EncodedAudioChunk for TTS audio emission tests. */
function makeAudioChunk(): EncodedAudioChunk {
  return {
    audio: Buffer.from([0]),
    format: 'opus',
    sampleRate: 24000,
    durationMs: 100,
    text: 'Hello',
  };
}

// ============================================================================
// Tests
// ============================================================================

describe('VoicePipelineOrchestrator', () => {
  let transport: ReturnType<typeof createMockTransport>;
  let sttSession: ReturnType<typeof createMockSTTSession>;
  let ttsSession: ReturnType<typeof createMockTTSSession>;
  let endpoint: ReturnType<typeof createMockEndpoint>;
  let bargein: IBargeinHandler;
  let agentSession: IVoicePipelineAgentSession;
  let orchestrator: VoicePipelineOrchestrator;

  beforeEach(() => {
    vi.useFakeTimers();
    transport = createMockTransport();
    sttSession = createMockSTTSession();
    ttsSession = createMockTTSSession();
    endpoint = createMockEndpoint();
    bargein = createMockBargeinHandler();
    agentSession = createMockAgentSession();
    orchestrator = new VoicePipelineOrchestrator(makeConfig());
  });

  /** Helper to start a session with all mock components wired up. */
  async function startSession() {
    return orchestrator.startSession(transport, agentSession, {
      streamingSTT: createMockSTT(sttSession),
      streamingTTS: createMockTTS(ttsSession),
      endpointDetector: endpoint,
      bargeinHandler: bargein,
    });
  }

  it('should start in idle state before any session is created', () => {
    expect(orchestrator.state).toBe('idle');
  });

  it('asks a transport that has readyForPlayback() to get ready as the session starts, and starts though that fails', async () => {
    const readyForPlayback = vi.fn().mockRejectedValue(new Error('track not published'));
    (transport as any).readyForPlayback = readyForPlayback;
    await startSession();
    expect(readyForPlayback).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(0);
    expect(orchestrator.state).toBe('listening');
  });

  it('should transition to listening when startSession is called', async () => {
    await startSession();
    expect(orchestrator.state).toBe('listening');
  });

  it('should forward audio frames from transport to STT session', async () => {
    await startSession();
    const frame = makeFrame();
    transport.emit('audio', frame);
    expect(sttSession.pushAudio).toHaveBeenCalledWith(frame);
  });

  it('should forward transcript events from STT to endpoint detector', async () => {
    await startSession();
    const transcript = { text: 'hello', confidence: 0.9, words: [], isFinal: false };
    sttSession.emit('transcript', transcript);
    expect(endpoint.pushTranscript).toHaveBeenCalledWith(transcript);
  });

  it('should relay transcript events to transport as control messages', async () => {
    await startSession();
    const transcript = { text: 'hello', confidence: 0.9, words: [], isFinal: true };
    sttSession.emit('transcript', transcript);
    expect(transport.sendControl).toHaveBeenCalledWith({
      type: 'transcript',
      text: 'hello',
      isFinal: true,
      confidence: 0.9,
    });
  });

  /**
   * Validates the core state machine progression on turn_complete:
   * LISTENING -> PROCESSING (agent thinking) -> SPEAKING (tokens streaming).
   */
  it('should transition LISTENING -> PROCESSING -> SPEAKING when turn_complete fires', async () => {
    await startSession();
    const states: string[] = [];
    orchestrator.on('state_changed', (evt: { from: string; to: string }) => states.push(evt.to));

    endpoint.emit('turn_complete', makeTurnComplete());
    // Allow the async token iteration to complete
    await vi.advanceTimersByTimeAsync(0);

    expect(states).toContain('processing');
    expect(states).toContain('speaking');
  });

  it('should pipe LLM tokens to the TTS session during SPEAKING', async () => {
    await startSession();
    endpoint.emit('turn_complete', makeTurnComplete());
    await vi.advanceTimersByTimeAsync(0);

    expect(ttsSession.pushTokens).toHaveBeenCalledWith('Hello');
    expect(ttsSession.pushTokens).toHaveBeenCalledWith(' world');
  });

  it('should forward TTS audio chunks to the transport during SPEAKING', async () => {
    await startSession();
    endpoint.emit('turn_complete', makeTurnComplete());
    await vi.advanceTimersByTimeAsync(0);

    const chunk = makeAudioChunk();
    ttsSession.emit('audio', chunk);
    expect(transport.sendAudio).toHaveBeenCalledWith(chunk);
  });

  it('should transition SPEAKING -> LISTENING when TTS flush_complete fires', async () => {
    await startSession();
    endpoint.emit('turn_complete', makeTurnComplete());
    await vi.advanceTimersByTimeAsync(0);

    expect(orchestrator.state).toBe('speaking');
    ttsSession.emit('flush_complete');
    expect(orchestrator.state).toBe('listening');
  });

  it('should send agent_done control message when TTS flush_complete fires', async () => {
    await startSession();
    endpoint.emit('turn_complete', makeTurnComplete());
    await vi.advanceTimersByTimeAsync(0);

    ttsSession.emit('flush_complete');
    expect(transport.sendControl).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'agent_done' }),
    );
  });

  it('stays SPEAKING after flush_complete until a transport that reports its playout has played the reply out, and ends a reply whose wait fails', async () => {
    let played!: () => void;
    let failed!: (error: Error) => void;
    (transport as any).waitForPlayout = vi
      .fn()
      .mockReturnValueOnce(new Promise<void>((resolve) => { played = resolve; }))
      .mockReturnValueOnce(new Promise<void>((_resolve, reject) => { failed = reject; }));
    await startSession();
    endpoint.emit('turn_complete', makeTurnComplete());
    await vi.advanceTimersByTimeAsync(0);

    ttsSession.emit('flush_complete');
    await vi.advanceTimersByTimeAsync(0);
    expect(orchestrator.state).toBe('speaking');
    expect(transport.sendControl).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'agent_done' }));
    played();
    await vi.advanceTimersByTimeAsync(0);
    expect(orchestrator.state).toBe('listening');
    expect(transport.sendControl).toHaveBeenLastCalledWith({ type: 'agent_done', text: 'Hello world', durationMs: 0 });

    // A wait that rejects ends the reply as one that resolves: the transport can no longer say when its audio stops.
    endpoint.emit('turn_complete', makeTurnComplete());
    await vi.advanceTimersByTimeAsync(0);
    ttsSession.emit('flush_complete');
    failed(new Error('track closed'));
    await vi.advanceTimersByTimeAsync(0);
    expect(orchestrator.state).toBe('listening');
    expect(transport.sendControl).toHaveBeenCalledTimes(7); // session_started, then agent_thinking, agent_speaking and agent_done, twice
  });

  /**
   * Validates barge-in: when speech_start is detected during SPEAKING,
   * the handler returns 'cancel', TTS is stopped, agent is aborted,
   * and state returns to LISTENING.
   */
  it('should cancel TTS and return to LISTENING on barge-in during SPEAKING', async () => {
    await startSession();
    endpoint.emit('turn_complete', makeTurnComplete());
    await vi.advanceTimersByTimeAsync(0);

    expect(orchestrator.state).toBe('speaking');

    // Simulate speech_start during SPEAKING (barge-in trigger)
    sttSession.emit('speech_start');
    await vi.advanceTimersByTimeAsync(0);

    expect(ttsSession.cancel).toHaveBeenCalled();
    expect(agentSession.abort).toHaveBeenCalled();
    expect(orchestrator.state).toBe('listening');
    expect(transport.sendControl).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'barge_in' }),
    );
  });

  it('should transition to CLOSED when transport disconnects', async () => {
    await startSession();
    transport.emit('close');
    expect(orchestrator.state).toBe('closed');
    expect(sttSession.close).toHaveBeenCalled();
    expect(ttsSession.close).toHaveBeenCalled();
  });

  it('should tear down all components when stopSession is called', async () => {
    await startSession();
    await orchestrator.stopSession('test teardown');
    expect(orchestrator.state).toBe('closed');
    expect(sttSession.close).toHaveBeenCalled();
    expect(ttsSession.close).toHaveBeenCalled();
    expect(transport.close).toHaveBeenCalledWith(1000, 'test teardown');
  });

  it("ends the session as the TTS part's failure when the TTS session closes on its own, so no reply waits on a closed one", async () => {
    const session = await startSession();
    const sessionErrors: Array<VoiceSessionEventMap['session_error']> = [];
    const closes: Array<VoiceSessionEventMap['close']> = [];
    session.on('session_error', (event) => sessionErrors.push(event));
    session.on('close', (event) => closes.push(event));
    orchestrator.on('error', () => undefined);

    // The provider's session closes while the session listens: every later reply would go to a closed session.
    ttsSession.emit('close');
    await vi.advanceTimersByTimeAsync(0);

    expect(orchestrator.state).toBe('closed');
    expect(sessionErrors.map((event) => [event.source, event.recoverable])).toEqual([['tts', false]]);
    expect(closes.map((event) => event.reason)).toEqual(['provider_failure']);
  });

  it('reports a TTS session that fails and then closes as one failure, and takes the close its own stop makes as none', async () => {
    // A TTS session that emits close as it is closed, as the providers do.
    vi.mocked(ttsSession.close).mockImplementation(() => {
      ttsSession.emit('close');
    });
    orchestrator.on('error', () => undefined);
    const failing = await startSession();
    const failures: Array<VoiceSessionEventMap['session_error']> = [];
    failing.on('session_error', (event) => failures.push(event));
    ttsSession.emit('error', new Error('deepgram aura ws closed'));
    ttsSession.emit('close');
    await vi.advanceTimersByTimeAsync(0);
    expect(orchestrator.state).toBe('closed');
    expect(failures.map((event) => event.source)).toEqual(['tts']);

    // A session stopped by its host closes its TTS session, and that close is no failure.
    const other = new VoicePipelineOrchestrator(makeConfig());
    const otherTTS = createMockTTSSession();
    vi.mocked(otherTTS.close).mockImplementation(() => {
      otherTTS.emit('close');
    });
    const stopped = await other.startSession(createMockTransport(), createMockAgentSession(), {
      streamingSTT: createMockSTT(createMockSTTSession()),
      streamingTTS: createMockTTS(otherTTS),
      endpointDetector: createMockEndpoint(),
      bargeinHandler: createMockBargeinHandler(),
    });
    const stopErrors: Array<VoiceSessionEventMap['session_error']> = [];
    const stopCloses: Array<VoiceSessionEventMap['close']> = [];
    stopped.on('session_error', (event) => stopErrors.push(event));
    stopped.on('close', (event) => stopCloses.push(event));
    await other.stopSession('done');
    expect(otherTTS.close).toHaveBeenCalledOnce();
    expect(stopErrors).toEqual([]);
    expect(stopCloses.map((event) => event.reason)).toEqual(['done']);
  });

  it("ends the session as the STT part's failure when the STT session closes on its own, so transcription never stops in silence", async () => {
    const session = await startSession();
    const sessionErrors: Array<VoiceSessionEventMap['session_error']> = [];
    const closes: Array<VoiceSessionEventMap['close']> = [];
    session.on('session_error', (event) => sessionErrors.push(event));
    session.on('close', (event) => closes.push(event));
    orchestrator.on('error', () => undefined);

    // A socket reset mid-speech: the provider's session emits 'close' alone, with no 'error' before it.
    sttSession.emit('close');
    await vi.advanceTimersByTimeAsync(0);

    expect(orchestrator.state).toBe('closed');
    expect(sessionErrors.map((event) => [event.source, event.recoverable])).toEqual([['stt', false]]);
    expect(closes.map((event) => event.reason)).toEqual(['provider_failure']);
    expect(transport.sendControl).toHaveBeenLastCalledWith({ type: 'session_ended', reason: 'provider_failure' });
    expect(transport.close).toHaveBeenCalledWith(1000, 'provider_failure');
  });

  it('reports an STT session that fails and then closes as one failure, and takes the close its own stop makes as none', async () => {
    // An STT session that emits close as it is closed, as the providers do.
    vi.mocked(sttSession.close).mockImplementation(() => {
      sttSession.emit('close');
    });
    orchestrator.on('error', () => undefined);
    const failing = await startSession();
    const failures: Array<VoiceSessionEventMap['session_error']> = [];
    failing.on('session_error', (event) => failures.push(event));
    sttSession.emit('error', new Error('socket reset'));
    sttSession.emit('close');
    await vi.advanceTimersByTimeAsync(0);
    expect(orchestrator.state).toBe('closed');
    expect(failures.map((event) => event.source)).toEqual(['stt']);

    // A session stopped by its host closes its STT session, and that close is no failure.
    const other = new VoicePipelineOrchestrator(makeConfig());
    const otherSTT = createMockSTTSession();
    vi.mocked(otherSTT.close).mockImplementation(() => {
      otherSTT.emit('close');
    });
    const stopped = await other.startSession(createMockTransport(), createMockAgentSession(), {
      streamingSTT: createMockSTT(otherSTT),
      streamingTTS: createMockTTS(createMockTTSSession()),
      endpointDetector: createMockEndpoint(),
      bargeinHandler: createMockBargeinHandler(),
    });
    const stopErrors: Array<VoiceSessionEventMap['session_error']> = [];
    const stopCloses: Array<VoiceSessionEventMap['close']> = [];
    stopped.on('session_error', (event) => stopErrors.push(event));
    stopped.on('close', (event) => stopCloses.push(event));
    await other.stopSession('done');
    expect(otherSTT.close).toHaveBeenCalledOnce();
    expect(stopErrors).toEqual([]);
    expect(stopCloses.map((event) => event.reason)).toEqual(['done']);
  });

  it("goes on through the user's next STT provider when the one in use closes on its own, and ends the session when none is left", async () => {
    const first = createMockSTTSession();
    const second = createMockSTTSession();
    const provider = (providerId: string, priority: number, session: StreamingSTTSession): IStreamingSTT & HealthyProvider => ({
      providerId,
      priority,
      isStreaming: true,
      capabilities: defaultCapabilities({ streaming: true }),
      startSession: async () => session,
      healthCheck: async () => ({ ok: true }),
    });
    const chain = new StreamingSTTChain([provider('first', 10, first), provider('second', 20, second)], { enableMidUtteranceFailover: true });
    const session = await orchestrator.startSession(transport, agentSession, {
      streamingSTT: chain,
      streamingTTS: createMockTTS(ttsSession),
      endpointDetector: endpoint,
      bargeinHandler: bargein,
    });
    const sessionErrors: Array<VoiceSessionEventMap['session_error']> = [];
    const closes: Array<VoiceSessionEventMap['close']> = [];
    session.on('session_error', (event) => sessionErrors.push(event));
    session.on('close', (event) => closes.push(event));
    orchestrator.on('error', () => undefined);

    // The first provider's socket drops: the chain switches to the second, and the session goes on listening.
    first.emit('close');
    for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(0);
    expect(orchestrator.state).toBe('listening');
    const frame = makeFrame();
    transport.emit('audio', frame);
    await vi.advanceTimersByTimeAsync(0);
    expect(second.pushAudio).toHaveBeenCalledWith(frame);
    expect(sessionErrors).toEqual([]);

    // The second drops too, and no provider is left: the session ends on the STT part's failure, once.
    second.emit('close');
    for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(0);
    expect(orchestrator.state).toBe('closed');
    expect(sessionErrors.map((event) => [event.source, event.recoverable])).toEqual([['stt', false]]);
    expect(closes.map((event) => event.reason)).toEqual(['provider_failure']);
  });

  it('ends the session when an STT session the chain hands over without failover closes on its own', async () => {
    const only = createMockSTTSession();
    const chain = new StreamingSTTChain([
      { providerId: 'only', priority: 10, isStreaming: true, capabilities: defaultCapabilities({ streaming: true }), startSession: async () => only, healthCheck: async () => ({ ok: true }) },
    ]);
    const session = await orchestrator.startSession(transport, agentSession, {
      streamingSTT: chain,
      streamingTTS: createMockTTS(ttsSession),
      endpointDetector: endpoint,
      bargeinHandler: bargein,
    });
    const closes: Array<VoiceSessionEventMap['close']> = [];
    session.on('close', (event) => closes.push(event));
    orchestrator.on('error', () => undefined);

    only.emit('close');
    await vi.advanceTimersByTimeAsync(0);

    expect(orchestrator.state).toBe('closed');
    expect(closes.map((event) => event.reason)).toEqual(['provider_failure']);
  });

  it('takes the close that follows a flush() the host made on the STT session it holds as the end of input, not a failure, and ends the session as the host closes it', async () => {
    const flush = sttSession.flush;
    const session = await startSession();
    const sessionErrors: Array<VoiceSessionEventMap['session_error']> = [];
    const closes: Array<VoiceSessionEventMap['close']> = [];
    const errors: unknown[] = [];
    session.on('session_error', (event) => sessionErrors.push(event));
    session.on('close', (event) => closes.push(event));
    orchestrator.on('error', (error) => errors.push(error));
    transport.emit('audio', makeFrame());
    await vi.advanceTimersByTimeAsync(0);

    // The host ends push-to-talk on the STT session it holds. A provider that ends its stream on flush sends its last
    // final and then closes, as the session contract has it.
    await sttSession.flush();
    sttSession.emit('transcript', { text: 'turn the lights off', isFinal: true, confidence: 0.9 });
    sttSession.emit('close');
    await vi.advanceTimersByTimeAsync(0);

    expect(orchestrator.state).toBe('listening');
    expect(sessionErrors).toEqual([]);
    expect(errors).toEqual([]);
    expect(transport.sendControl).not.toHaveBeenCalledWith({ type: 'session_ended', reason: 'provider_failure' });
    expect(transport.close).not.toHaveBeenCalled();

    // The input has ended: audio that still arrives goes to no closed session.
    vi.mocked(sttSession.pushAudio).mockClear();
    transport.emit('audio', makeFrame());
    await vi.advanceTimersByTimeAsync(0);
    expect(sttSession.pushAudio).not.toHaveBeenCalled();

    // The host closes the connection, and the session ends for that reason.
    transport.emit('close');
    await vi.advanceTimersByTimeAsync(0);
    expect(orchestrator.state).toBe('closed');
    expect(closes.map((event) => event.reason)).toEqual(['transport_closed']);
    expect(sessionErrors).toEqual([]);
    // The session leaves the STT session's flush() as it found it.
    expect(sttSession.flush).toBe(flush);
  });

  it('ends the session on an STT close that came while a flush() was pending once that flush rejects', async () => {
    let reject!: (error: Error) => void;
    vi.mocked(sttSession.flush).mockImplementationOnce(() => new Promise<void>((_, no) => (reject = no)));
    const session = await startSession();
    const sessionErrors: Array<VoiceSessionEventMap['session_error']> = [];
    const closes: Array<VoiceSessionEventMap['close']> = [];
    session.on('session_error', (event) => sessionErrors.push(event));
    session.on('close', (event) => closes.push(event));
    orchestrator.on('error', () => undefined);

    const flushing = sttSession.flush();
    sttSession.emit('close');
    await vi.advanceTimersByTimeAsync(0);
    expect(orchestrator.state).toBe('listening');

    // The flush the close seemed to answer failed: the input was not ended as asked, so the close was a failure.
    reject(new Error('flush failed'));
    await expect(flushing).rejects.toThrow('flush failed');
    await vi.advanceTimersByTimeAsync(0);
    expect(orchestrator.state).toBe('closed');
    expect(sessionErrors.map((event) => [event.source, event.recoverable])).toEqual([['stt', false]]);
    expect(closes.map((event) => event.reason)).toEqual(['provider_failure']);
  });

  it('keeps a session whose STT input already ended as asked running when a later flush() of the closed STT session rejects', async () => {
    // The session's own flush: the orchestrator wraps the method on the session while its session runs.
    const ownFlush = vi.mocked(sttSession.flush);
    const session = await startSession();
    const sessionErrors: Array<VoiceSessionEventMap['session_error']> = [];
    const closes: Array<VoiceSessionEventMap['close']> = [];
    session.on('session_error', (event) => sessionErrors.push(event));
    session.on('close', (event) => closes.push(event));
    orchestrator.on('error', () => undefined);

    await sttSession.flush();
    sttSession.emit('close');
    await vi.advanceTimersByTimeAsync(0);
    expect(orchestrator.state).toBe('listening');

    // The input ended as asked before this flush began: its rejection is the host's to handle, and no failure.
    ownFlush.mockRejectedValueOnce(new Error('session closed'));
    await expect(sttSession.flush()).rejects.toThrow('session closed');
    await vi.advanceTimersByTimeAsync(0);
    expect(orchestrator.state).toBe('listening');
    expect(sessionErrors).toEqual([]);
    expect(closes).toEqual([]);
  });

  it('lets only the newest flush() decide a close: an older pending flush that rejects after a newer one ended the input ends no session', async () => {
    let reject!: (error: Error) => void;
    // The session's own flush: the first call stays pending, the second resolves.
    vi.mocked(sttSession.flush).mockImplementationOnce(() => new Promise<void>((_, no) => (reject = no)));
    const session = await startSession();
    const sessionErrors: Array<VoiceSessionEventMap['session_error']> = [];
    const closes: Array<VoiceSessionEventMap['close']> = [];
    session.on('session_error', (event) => sessionErrors.push(event));
    session.on('close', (event) => closes.push(event));
    orchestrator.on('error', () => undefined);

    const older = sttSession.flush();
    transport.emit('audio', makeFrame());
    await vi.advanceTimersByTimeAsync(0);
    await sttSession.flush();
    sttSession.emit('close');
    await vi.advanceTimersByTimeAsync(0);
    expect(orchestrator.state).toBe('listening');

    reject(new Error('older flush failed'));
    await expect(older).rejects.toThrow('older flush failed');
    await vi.advanceTimersByTimeAsync(0);
    expect(orchestrator.state).toBe('listening');
    expect(sessionErrors).toEqual([]);
    expect(closes).toEqual([]);
  });

  it('still ends the session on an STT close after a flush() once audio has gone to the session again, and on an error after a flush()', async () => {
    const session = await startSession();
    const sessionErrors: Array<VoiceSessionEventMap['session_error']> = [];
    const closes: Array<VoiceSessionEventMap['close']> = [];
    session.on('session_error', (event) => sessionErrors.push(event));
    session.on('close', (event) => closes.push(event));
    orchestrator.on('error', () => undefined);

    // A flush that commits a turn and leaves the session open: the next frame is new input, and a drop after it fails.
    await sttSession.flush();
    transport.emit('audio', makeFrame());
    await vi.advanceTimersByTimeAsync(0);
    sttSession.emit('close');
    await vi.advanceTimersByTimeAsync(0);
    expect(orchestrator.state).toBe('closed');
    expect(sessionErrors.map((event) => [event.source, event.recoverable])).toEqual([['stt', false]]);
    expect(closes.map((event) => event.reason)).toEqual(['provider_failure']);

    // A session that fails as it is flushed reports 'error' before its close: that is a failure.
    const other = new VoicePipelineOrchestrator(makeConfig());
    other.on('error', () => undefined);
    const otherSTT = createMockSTTSession();
    const failing = await other.startSession(createMockTransport(), createMockAgentSession(), {
      streamingSTT: createMockSTT(otherSTT),
      streamingTTS: createMockTTS(createMockTTSSession()),
      endpointDetector: createMockEndpoint(),
      bargeinHandler: createMockBargeinHandler(),
    });
    const failures: Array<VoiceSessionEventMap['session_error']> = [];
    const failedCloses: Array<VoiceSessionEventMap['close']> = [];
    failing.on('session_error', (event) => failures.push(event));
    failing.on('close', (event) => failedCloses.push(event));
    await otherSTT.flush();
    otherSTT.emit('error', new Error('transcription failed'));
    otherSTT.emit('close');
    await vi.advanceTimersByTimeAsync(0);
    expect(other.state).toBe('closed');
    expect(failures.map((event) => event.source)).toEqual(['stt']);
    expect(failedCloses.map((event) => event.reason)).toEqual(['provider_failure']);
  });

  it('takes the close of a host-made session that reports its flush ended the stream as the end of input, though a frame followed the flush', async () => {
    let ended = false;
    Object.defineProperty(sttSession, 'inputEnded', { get: () => ended });
    const session = await startSession();
    const sessionErrors: Array<VoiceSessionEventMap['session_error']> = [];
    const closes: Array<VoiceSessionEventMap['close']> = [];
    session.on('session_error', (event) => sessionErrors.push(event));
    session.on('close', (event) => closes.push(event));
    orchestrator.on('error', () => undefined);

    await sttSession.flush();
    ended = true;
    transport.emit('audio', makeFrame()); // a frame the client had in flight when it stopped
    await vi.advanceTimersByTimeAsync(0);
    sttSession.emit('close');
    await vi.advanceTimersByTimeAsync(0);

    expect(orchestrator.state).toBe('listening');
    expect(sessionErrors).toEqual([]);
    expect(closes).toEqual([]);
    expect(transport.sendControl).not.toHaveBeenCalledWith({ type: 'session_ended', reason: 'provider_failure' });
  });

  it('still ends the session on a close after a frame when the session reports that its flush left the stream open', async () => {
    Object.defineProperty(sttSession, 'inputEnded', { value: false });
    const session = await startSession();
    const closes: Array<VoiceSessionEventMap['close']> = [];
    session.on('close', (event) => closes.push(event));
    orchestrator.on('error', () => undefined);

    await sttSession.flush();
    transport.emit('audio', makeFrame());
    await vi.advanceTimersByTimeAsync(0);
    sttSession.emit('close');
    await vi.advanceTimersByTimeAsync(0);

    expect(orchestrator.state).toBe('closed');
    expect(closes.map((event) => event.reason)).toEqual(['provider_failure']);
  });

  it("takes the close of the user's STT provider in use after the host flushed the chain as the end of input: no next provider opens and the session goes on", async () => {
    const first = createMockSTTSession();
    const second = createMockSTTSession();
    const openSecond = vi.fn(async () => second);
    const provider = (providerId: string, priority: number, open: () => Promise<StreamingSTTSession>): IStreamingSTT & HealthyProvider => ({
      providerId,
      priority,
      isStreaming: true,
      capabilities: defaultCapabilities({ streaming: true }),
      startSession: open,
      healthCheck: async () => ({ ok: true }),
    });
    const chain = new StreamingSTTChain([provider('first', 10, async () => first), provider('second', 20, openSecond)], { enableMidUtteranceFailover: true });
    // A host keeps the session the chain opens, as one that flushes on a push-to-talk stop does.
    let held: StreamingSTTSession | undefined;
    const hosted: IStreamingSTT = {
      providerId: chain.providerId,
      isStreaming: true,
      startSession: async (config) => (held = await chain.startSession(config)),
    };
    const session = await orchestrator.startSession(transport, agentSession, {
      streamingSTT: hosted,
      streamingTTS: createMockTTS(ttsSession),
      endpointDetector: endpoint,
      bargeinHandler: bargein,
    });
    const sessionErrors: Array<VoiceSessionEventMap['session_error']> = [];
    const closes: Array<VoiceSessionEventMap['close']> = [];
    session.on('session_error', (event) => sessionErrors.push(event));
    session.on('close', (event) => closes.push(event));
    orchestrator.on('error', () => undefined);
    transport.emit('audio', makeFrame());
    await vi.advanceTimersByTimeAsync(0);
    expect(first.pushAudio).toHaveBeenCalledOnce();

    await held!.flush();
    expect(first.flush).toHaveBeenCalledOnce();
    first.emit('close');
    for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(0);

    expect(openSecond).not.toHaveBeenCalled();
    expect(orchestrator.state).toBe('listening');
    expect(sessionErrors).toEqual([]);
    expect(closes).toEqual([]);
  });

  it('tells the client the session failed before it closes the transport when every STT provider fails to open, and rejects with the failure', async () => {
    const failing = new VoicePipelineOrchestrator(makeConfig());
    failing.on('error', () => undefined);
    const refused = vi.fn().mockRejectedValue(new Error('provider said: the words the user spoke'));
    const start = failing.startSession(transport, agentSession, {
      streamingSTT: { providerId: 'mock-stt', isStreaming: false, startSession: refused },
      streamingTTS: createMockTTS(ttsSession),
      endpointDetector: endpoint,
      bargeinHandler: bargein,
    });
    const rejected = expect(start).rejects.toThrow('provider said');
    await vi.advanceTimersByTimeAsync(0);
    await rejected;

    // The client gets the protocol's error message, content-free, and the transport closes only after that send.
    expect(transport.sendControl).toHaveBeenCalledTimes(1);
    expect(transport.sendControl).toHaveBeenCalledWith({ type: 'error', code: 'provider_failure', message: 'voice pipeline failed' });
    expect(transport.close).toHaveBeenCalledWith(1000, 'provider_failure');
    expect(vi.mocked(transport.sendControl).mock.invocationCallOrder[0]!).toBeLessThan(vi.mocked(transport.close).mock.invocationCallOrder[0]!);
    expect(failing.state).toBe('closed');
  });

  it('closes the transport half a second after a start failure when the error send never settles', async () => {
    const failing = new VoicePipelineOrchestrator(makeConfig());
    failing.on('error', () => undefined);
    vi.mocked(transport.sendControl).mockReturnValue(new Promise<void>(() => undefined));
    const start = failing.startSession(transport, agentSession, {
      streamingSTT: { providerId: 'mock-stt', isStreaming: false, startSession: vi.fn().mockRejectedValue(new Error('no connection')) },
      streamingTTS: createMockTTS(ttsSession),
      endpointDetector: endpoint,
      bargeinHandler: bargein,
    });
    const rejected = expect(start).rejects.toThrow('no connection');
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.sendControl).toHaveBeenCalledWith({ type: 'error', code: 'provider_failure', message: 'voice pipeline failed' });
    expect(transport.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    await rejected;
    expect(transport.close).toHaveBeenCalledWith(1000, 'provider_failure');
  });

  it('sends nothing to a transport that closed itself before a start failure', async () => {
    const failing = new VoicePipelineOrchestrator(makeConfig());
    failing.on('error', () => undefined);
    (transport as any).state = 'closed';
    await expect(
      failing.startSession(transport, agentSession, {
        streamingSTT: { providerId: 'mock-stt', isStreaming: false, startSession: vi.fn().mockRejectedValue(new Error('no connection')) },
        streamingTTS: createMockTTS(ttsSession),
        endpointDetector: endpoint,
        bargeinHandler: bargein,
      }),
    ).rejects.toThrow('no connection');
    expect(transport.sendControl).not.toHaveBeenCalled();
    expect(transport.close).not.toHaveBeenCalled();
  });

  it('should reset endpoint detector after flush_complete to prepare for next turn', async () => {
    await startSession();
    expect(endpoint.reset).toHaveBeenCalledWith('session'); // as the session started
    vi.mocked(endpoint.reset).mockClear();
    endpoint.emit('turn_complete', makeTurnComplete());
    await vi.advanceTimersByTimeAsync(0);

    ttsSession.emit('flush_complete');
    expect(endpoint.reset).toHaveBeenCalled();
  });

  /**
   * Validates that the orchestrator synthesises VAD events from STT
   * speech_start/speech_end signals and forwards them to the endpoint
   * detector, enabling endpoint detection even without a dedicated VAD.
   */
  it('should forward synthetic VAD events from STT speech_start/speech_end to endpoint detector', async () => {
    await startSession();
    sttSession.emit('speech_start');
    await vi.advanceTimersByTimeAsync(0);
    expect(endpoint.pushVadEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'speech_start', source: 'stt' }),
    );

    sttSession.emit('speech_end');
    expect(endpoint.pushVadEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'speech_end', source: 'stt' }),
    );
  });

  it('re-emits the detector\'s turn_complete, so waitForUserTurn() resolves', async () => {
    const transport = createMockTransport();
    const sttSession = createMockSTTSession();
    const ttsSession = createMockTTSSession();
    const detector = createMockEndpoint();
    const orchestrator = new VoicePipelineOrchestrator({ stt: 'mock', tts: 'mock' } as VoicePipelineConfig);
    await orchestrator.startSession(transport, createMockAgentSession(), {
      streamingSTT: createMockSTT(sttSession),
      streamingTTS: createMockTTS(ttsSession),
      endpointDetector: detector,
      bargeinHandler: createMockBargeinHandler(),
    });
    const turn = orchestrator.waitForUserTurn();
    const event: TurnCompleteEvent = { transcript: 'hello there', confidence: 0.9, durationMs: 800, reason: 'punctuation' };
    detector.emit('turn_complete', event);
    await expect(turn).resolves.toBe(event); // the detector's own event, handed on as it is
  });

  /**
   * A listener on the orchestrator's turn_complete runs inside the handler of
   * the detector's event. One that stops the session must leave it closed: no
   * state after CLOSED, no agent_thinking and no call to the agent.
   */
  it('takes no turn when a turn_complete listener stops the session', async () => {
    await startSession();
    const states: string[] = [];
    orchestrator.on('state_changed', (evt: { from: string; to: string }) => states.push(evt.to));
    orchestrator.on('turn_complete', () => {
      void orchestrator.stopSession('ended by a listener');
    });

    endpoint.emit('turn_complete', makeTurnComplete());
    await vi.advanceTimersByTimeAsync(0);

    expect(orchestrator.state).toBe('closed');
    expect(states).toEqual(['closed']);
    expect(agentSession.sendText).not.toHaveBeenCalled();
    expect(transport.sendControl).not.toHaveBeenCalledWith({ type: 'agent_thinking' });
  });

  it('runs every turn_complete listener and still takes the turn when one of them throws', async () => {
    await startSession();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const errors: Error[] = [];
      orchestrator.on('error', (err: Error) => errors.push(err));
      orchestrator.on('turn_complete', () => {
        throw new Error('a listener failed');
      });
      const turn = orchestrator.waitForUserTurn(); // registered after the listener that throws
      const event = makeTurnComplete();
      endpoint.emit('turn_complete', event);
      await vi.advanceTimersByTimeAsync(0);
      await expect(turn).resolves.toBe(event);
      expect(errors.map((err) => err.message)).toEqual(['a listener failed']);
      expect(agentSession.sendText).toHaveBeenCalledWith('Hello there', expect.objectContaining({ endpointReason: 'silence_timeout' }));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  /**
   * The orchestrator does not wait for its sends, and a transport's send can reject: the WebSocket
   * transport rejects with the error ws.send() reports for a socket that is closing, and the LiveKit
   * transport rejects a control message its room cannot send while it disconnects. Each rejection is
   * reported once as 'error', with the rejection itself, and the turn goes on.
   */
  it('reports each transport send that rejects as error, once, and goes on with the turn', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const thinkingFailed = new Error('agent_thinking was not sent');
      const speakingFailed = new Error('agent_speaking was not sent');
      const audioFailed = new Error('the first chunk was not sent');
      await startSession();
      vi.mocked(transport.sendControl).mockRejectedValueOnce(thinkingFailed).mockRejectedValueOnce(speakingFailed);
      vi.mocked(transport.sendAudio).mockRejectedValueOnce(audioFailed);
      const errors: unknown[] = [];
      orchestrator.on('error', (err: unknown) => errors.push(err));

      endpoint.emit('turn_complete', makeTurnComplete());
      await vi.advanceTimersByTimeAsync(0);
      const second = makeAudioChunk();
      ttsSession.emit('audio', makeAudioChunk());
      ttsSession.emit('audio', second);
      await vi.advanceTimersByTimeAsync(0);
      ttsSession.emit('flush_complete');
      // The reply ends once its two 100 ms chunks have played: this transport cannot say when they did.
      await vi.advanceTimersByTimeAsync(200);

      const failures = [thinkingFailed, speakingFailed, audioFailed];
      expect(errors).toEqual(failures);
      errors.forEach((err, i) => expect(err).toBe(failures[i])); // the rejection itself, not a copy
      // The sends after the failed ones go out, and the turn ends as a turn without a failure does.
      expect(transport.sendAudio).toHaveBeenLastCalledWith(second);
      expect(transport.sendControl).toHaveBeenLastCalledWith(
        expect.objectContaining({ type: 'agent_done', text: 'Hello world' }),
      );
      expect(orchestrator.state).toBe('listening');
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('writes a failed send as a console warning when nothing listens for error, or when the error listener throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      await startSession();
      vi.mocked(transport.sendControl).mockRejectedValue(new Error('the socket is closing'));
      const transcript = { text: 'hello', confidence: 0.9, words: [], isFinal: true };

      sttSession.emit('transcript', transcript); // nothing listens for 'error' yet
      await vi.advanceTimersByTimeAsync(0);
      orchestrator.on('error', () => {
        throw new Error('the error listener failed');
      });
      sttSession.emit('transcript', transcript);
      await vi.advanceTimersByTimeAsync(0);

      expect(warn.mock.calls.map((args) => args.join(' '))).toEqual([
        expect.stringContaining('the socket is closing'),
        expect.stringMatching(/the socket is closing.*the error listener failed/), // both failures
      ]);
      expect(orchestrator.state).toBe('listening');
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      warn.mockRestore();
    }
  });

  /**
   * A transport that does not publish audio, as LiveKitStreamTransport does not, refuses every chunk of every
   * reply. The orchestrator reports the first refused chunk of each reply and not the rest of that reply's
   * chunks, while each refused control message is still reported.
   */
  it('reports the first refused audio chunk of each reply, and each refused control message', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const audioRefused = new Error('this transport does not publish audio');
      const doneFailed = new Error('agent_done was not sent');
      vi.mocked(transport.sendAudio).mockRejectedValue(audioRefused);
      vi.mocked(transport.sendControl).mockImplementation(async (message) => {
        if (message.type === 'agent_done') throw doneFailed;
      });
      await startSession();
      const errors: unknown[] = [];
      orchestrator.on('error', (err: unknown) => errors.push(err));

      // Two replies of three chunks each, every chunk refused. Each reply ends once its three 100 ms chunks would have
      // played: this transport cannot say when they did.
      for (let reply = 0; reply < 2; reply++) {
        endpoint.emit('turn_complete', makeTurnComplete());
        await vi.advanceTimersByTimeAsync(0);
        for (let chunk = 0; chunk < 3; chunk++) ttsSession.emit('audio', makeAudioChunk());
        await vi.advanceTimersByTimeAsync(0);
        ttsSession.emit('flush_complete');
        await vi.advanceTimersByTimeAsync(300);
      }

      expect(transport.sendAudio).toHaveBeenCalledTimes(6);
      expect(errors).toEqual([audioRefused, doneFailed, audioRefused, doneFailed]);
      expect(orchestrator.state).toBe('listening');
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  /**
   * Each reply keeps its own record of the refusal it reported, so the order in which the sends of different replies
   * settle does not matter: a chunk of an earlier reply that is refused after a later reply's refusal was reported is
   * still the earlier reply's first refused chunk, and is reported.
   */
  it("reports an earlier reply's first refused audio chunk when it is refused after a later reply's", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const firstRefused = new Error("the first reply's chunk was not sent");
      const secondRefused = new Error("the second reply's chunk was not sent");
      let refuseFirst: (err: Error) => void = () => undefined;
      vi.mocked(transport.sendAudio)
        .mockImplementationOnce(
          () =>
            new Promise<void>((_resolve, reject) => {
              refuseFirst = reject;
            }),
        )
        .mockRejectedValueOnce(secondRefused);
      await startSession();
      const errors: unknown[] = [];
      orchestrator.on('error', (err: unknown) => errors.push(err));

      // Two replies of one chunk each; the first reply's chunk is still being sent when the second's is refused. Each
      // reply ends once its 100 ms chunk would have played.
      for (let reply = 0; reply < 2; reply++) {
        endpoint.emit('turn_complete', makeTurnComplete());
        await vi.advanceTimersByTimeAsync(0);
        ttsSession.emit('audio', makeAudioChunk());
        await vi.advanceTimersByTimeAsync(0);
        ttsSession.emit('flush_complete');
        await vi.advanceTimersByTimeAsync(100);
      }
      refuseFirst(firstRefused);
      await vi.advanceTimersByTimeAsync(0);

      expect(transport.sendAudio).toHaveBeenCalledTimes(2);
      expect(errors).toEqual([secondRefused, firstRefused]);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  /**
   * The failures are reported from an async event handler or a promise's rejection handler, where an 'error'
   * listener's throw or rejection would become an unhandled rejection. Each is written as a console warning instead,
   * and the listeners after it still get the failure.
   */
  it("hands a failed send to every 'error' listener and writes one that throws or rejects as a console warning", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const refused = new Error('the socket is closing');
      await startSession();
      vi.mocked(transport.sendControl).mockRejectedValue(refused);
      const seen: unknown[] = [];
      orchestrator.on('error', () => {
        throw new Error('the first listener threw');
      });
      orchestrator.on('error', async () => {
        throw new Error('the second listener rejected');
      });
      orchestrator.on('error', (err: unknown) => seen.push(err));

      sttSession.emit('transcript', { text: 'hello', confidence: 0.9, words: [], isFinal: true });
      await vi.advanceTimersByTimeAsync(0);

      expect(seen).toEqual([refused]);
      expect(warn.mock.calls.map((args) => args.join(' '))).toEqual([
        expect.stringMatching(/the socket is closing.*the first listener threw/),
        expect.stringMatching(/the socket is closing.*the second listener rejected/),
      ]);
      expect(orchestrator.state).toBe('listening');
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      warn.mockRestore();
    }
  });

  /**
   * As emit('error') does, the orchestrator hands each failure to the errorMonitor listeners first, even when nothing
   * listens for 'error'; a monitor that rejects is written as a console warning too.
   */
  it("hands a failed send to the errorMonitor listeners, even when nothing listens for 'error'", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const refused = new Error('the socket is closing');
      await startSession();
      vi.mocked(transport.sendControl).mockRejectedValue(refused);
      const monitored: unknown[] = [];
      orchestrator.on(EventEmitter.errorMonitor, (err: unknown) => monitored.push(err));
      orchestrator.on(EventEmitter.errorMonitor, async () => {
        throw new Error('the monitor rejected');
      });

      sttSession.emit('transcript', { text: 'hello', confidence: 0.9, words: [], isFinal: true });
      await vi.advanceTimersByTimeAsync(0);

      expect(monitored).toEqual([refused]);
      expect(warn.mock.calls.map((args) => args.join(' '))).toEqual([
        expect.stringMatching(/the socket is closing$/), // nothing listens for 'error'
        expect.stringMatching(/the socket is closing.*the monitor rejected/),
      ]);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      warn.mockRestore();
    }
  });

  /**
   * A listener can return a promise of another realm, such as a node:vm context, or of another promise library, which
   * is not an instance of this realm's Promise. Its rejection is reported as a native promise's is.
   */
  it('reports a rejection from a promise of another library returned by a turn_complete or an error listener', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      await startSession();
      // A promise-compatible value that is not a Promise of this realm, and rejects.
      const rejecting = (message: string) => ({
        then(_resolve: (value: unknown) => void, reject: (reason: unknown) => void) {
          reject(new Error(message));
        },
      });
      orchestrator.on('turn_complete', () => rejecting('the turn_complete listener rejected'));
      orchestrator.on('error', () => rejecting('the error listener rejected'));

      endpoint.emit('turn_complete', makeTurnComplete());
      await vi.advanceTimersByTimeAsync(0);

      // Both rejections are written, each by its type: a listener's own error can quote the event it was handed.
      expect(warn.mock.calls.map((args) => args.join(' '))).toEqual([
        "[voice-pipeline-orchestrator] a turn_complete listener failed: Error (an 'error' listener failed: Error)",
      ]);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      warn.mockRestore();
    }
  });

  /**
   * A transport can refuse a send with any value, and String() throws for some: an object without a prototype, and a
   * revoked proxy, whose prototype cannot even be read. The refusal is still reported, as an Error that names the
   * value's type, and so is an 'error' listener that throws such a value; neither becomes an unhandled rejection.
   */
  it.each([
    ['an object without a prototype', (): unknown => Object.create(null)],
    [
      'a revoked proxy',
      (): unknown => {
        const { proxy, revoke } = Proxy.revocable({}, {});
        revoke();
        return proxy;
      },
    ],
  ])('reports a send refused with %s, and an error listener that throws one, leaving nothing unhandled', async (_kind, unprintable) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      await startSession();
      vi.mocked(transport.sendControl).mockRejectedValueOnce(unprintable());
      const seen: Error[] = [];
      orchestrator.on('error', () => {
        throw unprintable();
      });
      orchestrator.on('error', (err: Error) => seen.push(err));

      sttSession.emit('transcript', { text: 'hello', confidence: 0.9, words: [], isFinal: true });
      await vi.advanceTimersByTimeAsync(0);

      expect(seen).toHaveLength(1);
      expect(seen[0]).toBeInstanceOf(Error);
      expect(seen[0].message).toBe('an unprintable object');
      expect(warn.mock.calls.map((args) => args.join(' '))).toEqual([
        expect.stringMatching(/an unprintable object.*an 'error' listener failed: an unprintable object/),
      ]);
      expect(orchestrator.state).toBe('listening');
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      warn.mockRestore();
    }
  });

  // --------------------------------------------------------------------------
  // Client transcripts: a client that transcribes on its own device
  // --------------------------------------------------------------------------

  /** Records the endpoint detector's calls, in order, as one log. */
  function logDetector(): string[] {
    const log: string[] = [];
    vi.mocked(endpoint.pushVadEvent).mockImplementation((event) => {
      log.push(`vad ${event.type}`);
    });
    vi.mocked(endpoint.pushTranscript).mockImplementation((event) => {
      log.push(`${event.isFinal ? 'final' : 'interim'} ${event.text}`);
    });
    vi.mocked(endpoint.reset).mockImplementation(() => {
      log.push('reset');
    });
    return log;
  }

  /** A client transcript message, as a transport delivers it. */
  function clientTranscript(itemId: string, text: string, isFinal: boolean, extra: Record<string, unknown> = {}) {
    return { type: 'transcript', text, itemId, isFinal, ...extra };
  }

  it('should hand client transcripts to the endpoint detector between a speech start and a speech end', async () => {
    await startSession();
    const log = logDetector();
    transport.emit('message', clientTranscript('7', 'Hello', false, { startMs: 0, endMs: 400, language: 'en' }));
    transport.emit(
      'message',
      clientTranscript('7', 'Hello there.', true, { confidence: 0.8, startMs: 0, endMs: 900, language: 'en' })
    );
    transport.emit('message', clientTranscript('8', 'Bye.', true));
    await vi.advanceTimersByTimeAsync(0);

    // The mock detector completes no turn, so line 8's final carries the turn's
    // finals so far: the detector keeps one final per turn.
    expect(log).toEqual([
      'vad speech_start',
      'interim Hello',
      'final Hello there.',
      'vad speech_end',
      'vad speech_start',
      'final Hello there. Bye.',
      'vad speech_end',
    ]);
    expect(endpoint.pushVadEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'speech_start', source: 'stt' }),
    );
    // A final carries the turn's text so far, not one line's, so it reaches the detector
    // without the line's itemId.
    expect(endpoint.pushTranscript).toHaveBeenCalledWith({
      text: 'Hello there.',
      confidence: 0.8,
      words: [],
      isFinal: true,
      durationMs: 900,
      startMs: 0,
      endMs: 900,
      language: 'en',
    });
    expect(transport.sendControl).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'transcript' }));
  });

  it("should keep speech open while any client line is open, each final joined with the turn's earlier ones", async () => {
    await startSession();
    const log = logDetector();
    transport.emit('message', clientTranscript('1', 'one', false));
    transport.emit('message', clientTranscript('2', 'two', false));
    transport.emit('message', clientTranscript('1', 'one.', true));
    transport.emit('message', clientTranscript('2', 'two.', true));
    await vi.advanceTimersByTimeAsync(0);

    expect(log).toEqual([
      'vad speech_start',
      'interim one',
      'interim two',
      'final one.',
      'final one. two.',
      'vad speech_end',
    ]);
  });

  it("should take a client's first line while the agent speaks as barge-in, before the line's text", async () => {
    await startSession();
    endpoint.emit('turn_complete', makeTurnComplete());
    await vi.advanceTimersByTimeAsync(0);
    expect(orchestrator.state).toBe('speaking');
    const log = logDetector();

    transport.emit('message', clientTranscript('9', 'Wait', false));
    await vi.advanceTimersByTimeAsync(0);

    expect(ttsSession.cancel).toHaveBeenCalled();
    expect(agentSession.abort).toHaveBeenCalled();
    expect(transport.sendControl).toHaveBeenCalledWith(expect.objectContaining({ type: 'barge_in' }));
    expect(orchestrator.state).toBe('listening');
    expect(log).toEqual(['vad speech_start', 'reset', 'interim Wait']);
  });

  it('should close a client line on an empty final without its text, and ignore an empty line that never opened', async () => {
    await startSession();
    const log = logDetector();
    transport.emit('message', clientTranscript('3', 'Um', false));
    transport.emit('message', clientTranscript('3', '', true));
    transport.emit('message', clientTranscript('4', '', true));
    transport.emit('message', clientTranscript('5', ' ', false));
    await vi.advanceTimersByTimeAsync(0);

    expect(log).toEqual(['vad speech_start', 'interim Um', 'vad speech_end']);
  });

  it('should ignore malformed and other client messages, and client transcripts once closed', async () => {
    await startSession();
    const log = logDetector();
    transport.emit('message', { type: 'transcript', text: 42, itemId: '6', isFinal: true });
    transport.emit('message', { type: 'transcript', text: 'No id.', isFinal: true });
    transport.emit('message', { type: 'control', action: { type: 'mute' } });
    transport.emit('close');
    transport.emit('message', clientTranscript('6', 'Too late.', true));
    await vi.advanceTimersByTimeAsync(0);

    // The close resets the detector, as every stop does; no client message reaches it.
    expect(log).toEqual(['reset']);
  });

  it('should close a client line that gets no message for five seconds, so a later line still starts and ends speech', async () => {
    await startSession();
    const log = logDetector();
    // Line 41's final never comes: the device session that made it failed.
    transport.emit('message', clientTranscript('41', 'Turn the', false));
    await vi.advanceTimersByTimeAsync(4_999);
    expect(log).toEqual(['vad speech_start', 'interim Turn the']);

    await vi.advanceTimersByTimeAsync(1);
    transport.emit('message', clientTranscript('57', 'Lights on.', false));
    transport.emit('message', clientTranscript('57', 'Lights on.', true));
    await vi.advanceTimersByTimeAsync(0);

    expect(log).toEqual([
      'vad speech_start',
      'interim Turn the',
      'vad speech_end',
      'vad speech_start',
      'interim Lights on.',
      'final Lights on.',
      'vad speech_end',
    ]);
  });

  it("drops the client's open lines as typed text takes the turn: a line it opens next interrupts the text's reply, and what it still sends of a dropped line reaches nothing", async () => {
    await startSession();
    const log = logDetector();
    // The user starts to speak, then types: line 61's final has not come when the text arrives.
    transport.emit('message', clientTranscript('61', 'Book a', false));
    await vi.advanceTimersByTimeAsync(0);
    transport.emit('message', { type: 'text_input', text: 'Cancel my order.' });
    await vi.advanceTimersByTimeAsync(0);
    expect(orchestrator.state).toBe('speaking');
    // The user speaks over the text's reply on a line of its own: a speech start, which interrupts the reply.
    transport.emit('message', clientTranscript('62', 'Wait', false));
    await vi.advanceTimersByTimeAsync(0);
    expect(ttsSession.cancel).toHaveBeenCalledOnce();
    expect(transport.sendControl).toHaveBeenCalledWith(expect.objectContaining({ type: 'barge_in' }));
    expect(orchestrator.state).toBe('listening');
    // Line 61's late final belongs to the speech the text dropped: it reaches nothing. Line 62's final ends the speech.
    transport.emit('message', clientTranscript('61', 'Book a table.', true));
    transport.emit('message', clientTranscript('62', 'Wait, stop.', true));
    await vi.advanceTimersByTimeAsync(0);

    expect(log).toEqual([
      'vad speech_start',
      'interim Book a',
      // The text drops what the detector holds of the speech line 61 held open.
      'reset',
      'vad speech_start',
      'reset',
      'interim Wait',
      'final Wait, stop.',
      'vad speech_end',
    ]);
    expect(vi.mocked(agentSession.sendText).mock.calls.map(([text]) => text)).toEqual(['Cancel my order.']);
    // Neither line is open any more, so no line's timer closes one later with an empty final.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(log).toHaveLength(8);
    expect(orchestrator.state).toBe('listening');
  });

  it("drops a client line a capture's release cleared while the line's speech start waited for the barge-in answer: its words reach no detector", async () => {
    const session = await startSession();
    const log = logDetector();
    transport.emit('message', { type: 'text_input', text: 'Cancel my order.' });
    await vi.advanceTimersByTimeAsync(0);
    expect(orchestrator.state).toBe('speaking');
    // The user speaks over the reply: the line's speech start waits for the barge-in handler's answer, held here.
    let decide!: (action: BargeinAction) => void;
    vi.mocked(bargein.handleBargein).mockImplementationOnce(() => new Promise<BargeinAction>((resolve) => { decide = resolve; }));
    transport.emit('message', clientTranscript('63', 'Wait', false));
    // Microtasks only: the message's turn on the chain comes, and no timer asks the handler again.
    for (let tick = 0; tick < 25; tick += 1) await Promise.resolve();
    expect(bargein.handleBargein).toHaveBeenCalledOnce();
    // A capture is taken and released while the speech start waits: the release drops the open line.
    session.captureTurns!(vi.fn()).release();
    decide({ type: 'cancel' });
    await vi.advanceTimersByTimeAsync(0);
    // What the client still sends of the dropped line reaches nothing.
    transport.emit('message', clientTranscript('63', 'Wait, stop.', true));
    await vi.advanceTimersByTimeAsync(0);

    expect(log.filter((entry) => entry.startsWith('interim') || entry.startsWith('final'))).toEqual([]);
    expect(vi.mocked(agentSession.sendText).mock.calls.map(([text]) => text)).toEqual(['Cancel my order.']);
  });

  it("drops a client line queued behind a held speech start when a capture's release comes first: it reaches no detector and no agent", async () => {
    const session = await startSession();
    const log = logDetector();
    transport.emit('message', { type: 'text_input', text: 'Cancel my order.' });
    await vi.advanceTimersByTimeAsync(0);
    expect(orchestrator.state).toBe('speaking');
    let decide!: (action: BargeinAction) => void;
    vi.mocked(bargein.handleBargein).mockImplementationOnce(() => new Promise<BargeinAction>((resolve) => { decide = resolve; }));
    // Line 70's speech start waits for the barge-in answer; line 71's final, spoken during the capture, queues behind it.
    transport.emit('message', clientTranscript('70', 'Wait', false));
    for (let tick = 0; tick < 25; tick += 1) await Promise.resolve();
    expect(bargein.handleBargein).toHaveBeenCalledOnce();
    const capture = session.captureTurns!(vi.fn());
    transport.emit('message', clientTranscript('71', 'Book a table.', true));
    // The capture releases before the answer: both lines were the capture's speech.
    capture.release();
    decide({ type: 'cancel' });
    await vi.advanceTimersByTimeAsync(0);
    expect(log.filter((entry) => entry.startsWith('interim') || entry.startsWith('final'))).toEqual([]);
    expect(vi.mocked(agentSession.sendText).mock.calls.map(([text]) => text)).toEqual(['Cancel my order.']);
    // A line the client opens after the release is new speech.
    transport.emit('message', clientTranscript('72', 'Hello', false));
    await vi.advanceTimersByTimeAsync(0);
    expect(log).toContain('interim Hello');
  });

  it("closes no line typed text dropped while the text's reply speaks: its timer ends no speech five seconds later, and the user listens from the text on", async () => {
    const session = await startSession();
    const log = logDetector();
    const users: string[] = [];
    orchestrator.on('user_state_changed', (event: VoiceSessionEventMap['user_state_changed']) => users.push(`${event.oldState}>${event.newState}`));
    expect(session.userState).toBe('listening');
    transport.emit('message', clientTranscript('63', 'Book a', false));
    await vi.advanceTimersByTimeAsync(0);
    // The session reads the user's state of the moment, as its last user_state_changed reported it.
    expect(session.userState).toBe('speaking');
    transport.emit('message', { type: 'text_input', text: 'Cancel my order.' });
    await vi.advanceTimersByTimeAsync(0);
    expect(orchestrator.state).toBe('speaking');
    expect(users).toEqual(['listening>speaking', 'speaking>listening']);
    expect(session.userState).toBe('listening');
    // Line 63 gets no message again: five seconds on, the text's reply still speaks, and its timer closed nothing.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(log).toEqual(['vad speech_start', 'interim Book a', 'reset']);
    expect(users).toEqual(['listening>speaking', 'speaking>listening']);
    expect(orchestrator.state).toBe('speaking');
  });

  it('takes typed text as the turn though the speech it drops holds a final that ends a sentence, on the HeuristicEndpointDetector', async () => {
    endpoint = new HeuristicEndpointDetector() as unknown as typeof endpoint;
    await startSession();
    // Line 64's final ends a sentence while line 65 is open: the speech has not ended, so the detector holds the final.
    transport.emit('message', clientTranscript('64', 'Book', false));
    transport.emit('message', clientTranscript('65', 'for', false));
    transport.emit('message', clientTranscript('64', 'Book a table.', true));
    await vi.advanceTimersByTimeAsync(0);
    expect(agentSession.sendText).not.toHaveBeenCalled();
    // The text drops the speech: no end of it reaches the detector, whose held final would complete it as the turn.
    transport.emit('message', { type: 'text_input', text: 'Cancel my order.' });
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.mocked(agentSession.sendText).mock.calls.map(([text]) => text)).toEqual(['Cancel my order.']);
    expect(orchestrator.state).toBe('speaking');
  });

  it('should hold at most eight client lines open, and stop a turn at 16,000 characters', async () => {
    await startSession();
    const log = logDetector();
    // Nine lines open, so the first gives way; the other eight close with long finals.
    for (let i = 1; i <= 9; i++) transport.emit('message', clientTranscript(String(i), 'open', false));
    for (let i = 2; i <= 9; i++) transport.emit('message', clientTranscript(String(i), 'x'.repeat(4_000), true));
    await vi.advanceTimersByTimeAsync(0);

    expect(log.filter((entry) => entry.startsWith('vad'))).toEqual(['vad speech_start', 'vad speech_end']);
    const finals = vi
      .mocked(endpoint.pushTranscript)
      .mock.calls.map(([event]) => event)
      .filter((event) => event.isFinal);
    expect(finals.map((event) => event.text.length)).toEqual([
      4_000, 8_001, 12_002, 16_000, 16_000, 16_000, 16_000, 16_000,
    ]);
  });

  it.each(['stopSession()', 'a transport close'] as const)(
    "should clear every open client line's timer on %s, so none fires after the session",
    async (stop) => {
      await startSession();
      transport.emit('message', clientTranscript('1', 'one', false));
      transport.emit('message', clientTranscript('2', 'two', false));
      await vi.advanceTimersByTimeAsync(0);
      // The watchdog's timer, and one timer for each open line.
      expect(vi.getTimerCount()).toBe(3);

      if (stop === 'stopSession()') await orchestrator.stopSession('done');
      else transport.emit('close');

      expect(orchestrator.state).toBe('closed');
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  /**
   * A session takes speech from one source, the first it receives: the transport's audio, which its STT session
   * transcribes, or a client's transcript messages. With both, the endpoint detector would get two sets of speech
   * edges and finals, and a client's final would replace the finals the STT session's transcripts hold. What arrives
   * from the other source is dropped, and the first drop is reported.
   */
  it("should drop a client's transcripts in a session that received audio first, and report the drop once", async () => {
    await startSession();
    const errors: Error[] = [];
    orchestrator.on('error', (err: Error) => errors.push(err));
    const log = logDetector();

    transport.emit('audio', makeFrame());
    transport.emit('message', clientTranscript('1', 'Hello there.', true));
    transport.emit('message', clientTranscript('2', 'Bye.', true));
    transport.emit('audio', makeFrame());
    await vi.advanceTimersByTimeAsync(0);

    expect(sttSession.pushAudio).toHaveBeenCalledTimes(2);
    expect(log).toEqual([]); // no client line reached the detector
    expect(errors.map((err) => err.message)).toEqual([expect.stringMatching(/^a client transcript was dropped/)]);
    expect(orchestrator.state).toBe('listening');
  });

  it('should drop audio in a session that received a client transcript first, and report the drop once', async () => {
    await startSession();
    const errors: Error[] = [];
    orchestrator.on('error', (err: Error) => errors.push(err));
    const log = logDetector();

    transport.emit('message', clientTranscript('1', 'Hello there.', true));
    transport.emit('audio', makeFrame());
    transport.emit('audio', makeFrame());
    transport.emit('message', clientTranscript('2', 'Bye.', true));
    await vi.advanceTimersByTimeAsync(0);

    expect(sttSession.pushAudio).not.toHaveBeenCalled();
    expect(log).toEqual([
      'vad speech_start',
      'final Hello there.',
      'vad speech_end',
      'vad speech_start',
      'final Hello there. Bye.',
      'vad speech_end',
    ]);
    expect(errors.map((err) => err.message)).toEqual([expect.stringMatching(/^audio was dropped/)]);
    expect(orchestrator.state).toBe('listening');
  });

  /**
   * A host can hand one endpoint detector to one session after another. After a turn in which speech started, the
   * heuristic detector drops the late final of that turn until speech ends again; the next session's STT session
   * sends no final of the earlier session's turns, so its first final, which comes before its end of speech as one
   * does under client commits, is an ordinary final of its own turn.
   */
  it("should hand a session's first final to its agent when an earlier session's last turn on the same detector had speech", async () => {
    const detector = new HeuristicEndpointDetector();
    const late = vi.fn();
    detector.on('late_final', late);
    const start = async (stt: ReturnType<typeof createMockSTTSession>, agent: IVoicePipelineAgentSession) => {
      const pipeline = new VoicePipelineOrchestrator(makeConfig());
      await pipeline.startSession(createMockTransport(), agent, {
        streamingSTT: createMockSTT(stt),
        streamingTTS: createMockTTS(createMockTTSSession()),
        endpointDetector: detector,
        bargeinHandler: createMockBargeinHandler(),
      });
      return pipeline;
    };

    const firstStt = createMockSTTSession();
    const firstAgent = createMockAgentSession();
    const first = await start(firstStt, firstAgent);
    firstStt.emit('speech_start');
    firstStt.emit('speech_end');
    firstStt.emit('transcript', { text: 'Book a table for two.', confidence: 0.9, words: [], isFinal: true, itemId: 'item_A' });
    await vi.advanceTimersByTimeAsync(0);
    expect(firstAgent.sendText).toHaveBeenCalledWith('Book a table for two.', expect.objectContaining({ endpointReason: 'punctuation' }));
    await first.stopSession();

    const secondStt = createMockSTTSession();
    const secondAgent = createMockAgentSession();
    const second = await start(secondStt, secondAgent);
    secondStt.emit('transcript', { text: 'What about Friday?', confidence: 0.9, words: [], isFinal: true, itemId: 'item_B' });
    secondStt.emit('speech_end');
    await vi.advanceTimersByTimeAsync(0);

    expect(late).not.toHaveBeenCalled();
    expect(secondAgent.sendText).toHaveBeenCalledWith('What about Friday?', expect.objectContaining({ endpointReason: 'punctuation' }));
    await second.stopSession();
  });

  /**
   * A host can hand one endpoint detector to one session after another. Each session removes the listeners it added
   * to the detector when it stops, by `stopSession()` or by its transport closing, and when its start fails, so no
   * closed session stays reachable from the detector and the detector's listeners do not pile up past Node's limit.
   */
  it('should remove the listeners it added to a detector the host hands to one session after another', async () => {
    const detector = new HeuristicEndpointDetector();
    const hostTurns = vi.fn();
    detector.on('turn_complete', hostTurns);
    const counts = () =>
      Object.fromEntries(
        ['turn_complete', 'error', 'backchannel_detected', 'late_final'].map((event) => [event, detector.listenerCount(event)]),
      );
    const before = counts();
    const warnings: Error[] = [];
    const onWarning = (warning: Error): void => {
      warnings.push(warning);
    };
    process.on('warning', onWarning);
    try {
      for (let session = 0; session < 5; session++) {
        const sessionTransport = createMockTransport();
        const pipeline = new VoicePipelineOrchestrator(makeConfig());
        await pipeline.startSession(sessionTransport, createMockAgentSession(), {
          streamingSTT: createMockSTT(createMockSTTSession()),
          streamingTTS: createMockTTS(createMockTTSSession()),
          endpointDetector: detector,
          bargeinHandler: createMockBargeinHandler(),
        });
        // A session stops by the host's call or by its transport closing.
        if (session % 2 === 0) await pipeline.stopSession();
        else sessionTransport.emit('close');
        expect(pipeline.state).toBe('closed');
      }
      const failing = new VoicePipelineOrchestrator(makeConfig());
      await expect(
        failing.startSession(createMockTransport(), createMockAgentSession(), {
          streamingSTT: { providerId: 'mock-stt', isStreaming: false, startSession: vi.fn().mockRejectedValue(new Error('no connection')) },
          streamingTTS: createMockTTS(createMockTTSSession()),
          endpointDetector: detector,
          bargeinHandler: createMockBargeinHandler(),
        }),
      ).rejects.toThrow('no connection');
      // Node hands a listener-limit warning to process 'warning' on the next tick.
      await new Promise<void>((resolve) => process.nextTick(resolve));

      expect(counts()).toEqual(before);
      expect(detector.listeners('turn_complete')).toEqual([hostTurns]);
      expect(warnings.map((warning) => warning.name)).not.toContain('MaxListenersExceededWarning');
    } finally {
      process.off('warning', onWarning);
    }
  });

  // --------------------------------------------------------------------------
  // Backchannels: the HeuristicEndpointDetector, told what the agent is doing
  // --------------------------------------------------------------------------

  /**
   * Starts a session on a real HeuristicEndpointDetector, with an agent that answers every turn with `reply` and a
   * barge-in handler that lets a reply go on while the user speaks. Gives the texts the agent is handed and the
   * backchannels the detector reports.
   */
  async function startWithDetector(reply: string) {
    const detector = new HeuristicEndpointDetector();
    const backchannels: string[] = [];
    detector.on('backchannel_detected', (event: { text: string }) => backchannels.push(event.text));
    agentSession = createMockAgentSession([reply]);
    await orchestrator.startSession(transport, agentSession, {
      streamingSTT: createMockSTT(sttSession),
      streamingTTS: createMockTTS(ttsSession),
      endpointDetector: detector,
      bargeinHandler: createMockBargeinHandler({ type: 'ignore' }),
    });
    const turns = (): string[] => vi.mocked(agentSession.sendText).mock.calls.map(([text]) => text);
    return { detector, backchannels, turns };
  }

  /**
   * The user says `text`, as the STT session reports it: a start of speech, then the final and the end of speech, the
   * end first for a final keyed by an item (OpenAI Realtime sends an utterance's final after its end of speech).
   */
  async function say(text: string, itemId?: string): Promise<void> {
    const final = { text, confidence: 0.9, words: [], isFinal: true, ...(itemId ? { itemId } : {}) };
    sttSession.emit('speech_start');
    if (itemId) {
      sttSession.emit('speech_end');
      sttSession.emit('transcript', final);
    } else {
      sttSession.emit('transcript', final);
      sttSession.emit('speech_end');
    }
    await vi.advanceTimersByTimeAsync(0);
  }

  /**
   * The STT session names the item of each speech start and end, as `OpenAIRealtimeTranscriptionSTT` does, and the
   * orchestrator hands it to the detector: a final that arrives after its own speech end stopped waiting answers no
   * later speech end, so the turn waits for the second utterance's final and keeps both clauses (#390).
   */
  it("should hand the detector the item of each speech edge, so a delayed final answers only its own utterance's end", async () => {
    const { detector, turns } = await startWithDetector('It is booked.');
    const edges = vi.spyOn(detector, 'pushVadEvent');
    sttSession.emit('speech_start', { itemId: 'item_A' });
    sttSession.emit('speech_end', { itemId: 'item_A' });
    await vi.advanceTimersByTimeAsync(300);
    sttSession.emit('speech_start', { itemId: 'item_B' });
    // item_A's speech end has waited past the 1500 ms silence timeout when item_B's speech ends.
    await vi.advanceTimersByTimeAsync(1_400);
    sttSession.emit('speech_end', { itemId: 'item_B' });
    sttSession.emit('transcript', { text: 'Book a table for two.', confidence: 0.9, words: [], isFinal: true, itemId: 'item_A' });
    await vi.advanceTimersByTimeAsync(100);
    sttSession.emit('transcript', { text: 'At seven tonight.', confidence: 0.9, words: [], isFinal: true, itemId: 'item_B' });
    await vi.advanceTimersByTimeAsync(0);

    expect(turns()).toEqual(['Book a table for two. At seven tonight.']);
    expect(edges.mock.calls.map(([event]) => [event.type, event.source, event.itemId])).toEqual([
      ['speech_start', 'stt', 'item_A'],
      ['speech_end', 'stt', 'item_A'],
      ['speech_start', 'stt', 'item_B'],
      ['speech_end', 'stt', 'item_B'],
    ]);
  });

  it('should drop an item-keyed backchannel said while the agent speaks, whatever its trailing punctuation', async () => {
    const { detector, backchannels, turns } = await startWithDetector('It is booked.');
    const detectorTurns = vi.fn();
    detector.on('turn_complete', detectorTurns);
    await say('Book a table for two.');
    expect(orchestrator.state).toBe('speaking');

    await say('Uh huh.', 'item_A');
    ttsSession.emit('flush_complete');
    await vi.advanceTimersByTimeAsync(1_500);

    expect(backchannels).toEqual(['Uh huh.']);
    expect(detectorTurns).toHaveBeenCalledOnce(); // the first turn: none ended on the backchannel
    expect(turns()).toEqual(['Book a table for two.']);
  });

  it("should drop a backchannel said while the agent speaks, though the agent's last reply asked a question", async () => {
    const { backchannels, turns } = await startWithDetector('Shall I book it?');
    await say('Book a table for two.');
    ttsSession.emit('flush_complete');
    await say('Yes, for seven.');
    expect(orchestrator.state).toBe('speaking');

    await say('Sure.');
    ttsSession.emit('flush_complete');
    await vi.advanceTimersByTimeAsync(1_500);

    expect(backchannels).toEqual(['Sure.']);
    expect(turns()).toEqual(['Book a table for two.', 'Yes, for seven.']);
  });

  it("should drop a lone 'yeah' said after the user's turn completes and before the reply has a word, though the agent's last reply asked a question", async () => {
    const { backchannels, turns } = await startWithDetector('Shall I book it?');
    await say('Book a table for two.');
    ttsSession.emit('flush_complete');
    // The agent thinks before the first word of its next reply.
    let speak = (): void => {};
    const thinking = new Promise<void>((resolve) => {
      speak = resolve;
    });
    vi.mocked(agentSession.sendText).mockReturnValueOnce({
      [Symbol.asyncIterator]: async function* () {
        await thinking;
        yield 'It is booked.';
      },
    });
    await say('Yes, for seven.');

    // The floor is the agent's from the moment the user's turn completes.
    await say('yeah');
    await vi.advanceTimersByTimeAsync(1_500);
    expect(backchannels).toEqual(['yeah']);

    speak();
    await vi.advanceTimersByTimeAsync(0);
    ttsSession.emit('flush_complete');
    expect(turns()).toEqual(['Book a table for two.', 'Yes, for seven.']);
  });

  it("should hand the agent a lone 'yeah' that answers a reply ending in a question", async () => {
    const { backchannels, turns } = await startWithDetector('Shall I book it?');
    await say('Book a table for two.');
    ttsSession.emit('flush_complete');

    await say('yeah');
    // No terminal punctuation: the silence timeout ends the turn.
    await vi.advanceTimersByTimeAsync(1_500);

    expect(turns()).toEqual(['Book a table for two.', 'yeah']);
    expect(backchannels).toEqual([]);
  });

  /**
   * A backchannel is a response made while the other party holds the floor. Once the agent's reply has ended the user
   * holds it, so a lone "okay" after a statement is the user's turn, a minimal one: what to answer is the agent's call.
   */
  it.each([
    { said: 'okay', itemId: undefined },
    { said: 'Uh huh.', itemId: 'item_A' },
  ])('should hand the agent a lone $said said while it listens after a statement', async ({ said, itemId }) => {
    const { backchannels, turns } = await startWithDetector('It is booked.');
    await say('Book a table for two.');
    ttsSession.emit('flush_complete');

    await say(said, itemId);
    // "okay" has no terminal punctuation: the silence timeout ends its turn.
    await vi.advanceTimersByTimeAsync(1_500);

    expect(turns()).toEqual(['Book a table for two.', said]);
    expect(backchannels).toEqual([]);
  });

  it("should hand the agent a lone 'Right?' after a reply that asked no question: a question mark is never a backchannel", async () => {
    const { backchannels, turns } = await startWithDetector('It is booked.');
    await say('Book a table for two.');
    ttsSession.emit('flush_complete');

    await say('Right?');

    expect(turns()).toEqual(['Book a table for two.', 'Right?']);
    expect(backchannels).toEqual([]);
  });

  it("should read a backchannel by the agent's context from the session's first utterance", async () => {
    const { backchannels, turns } = await startWithDetector('It is booked.');

    // The session tells the detector the agent listens as it starts: a lone "sure" is the user's turn, which a
    // detector told nothing would drop by its exact phrase.
    await say('sure');
    await vi.advanceTimersByTimeAsync(1_500);
    expect(backchannels).toEqual([]);
    expect(turns()).toEqual(['sure']);
  });

  it.each([
    { after: 'a statement', reply: 'It is booked.' },
    { after: 'a question', reply: 'Shall I book it?' },
  ])(
    "after $after, should hand the agent a client's lines 'I think we should', 'yeah' and 'go ahead' as one turn, its 'yeah' kept",
    async ({ reply }) => {
      const { backchannels, turns } = await startWithDetector(reply);
      transport.emit('message', clientTranscript('1', 'Book a table for two.', true));
      await vi.advanceTimersByTimeAsync(0);
      ttsSession.emit('flush_complete');

      // The agent listens: the user holds the floor, so a "yeah" in the user's own turn is words of that turn.
      transport.emit('message', clientTranscript('2', 'I think we should', true));
      transport.emit('message', clientTranscript('3', 'yeah', true));
      transport.emit('message', clientTranscript('4', 'go ahead', true));
      await vi.advanceTimersByTimeAsync(1_500);

      expect(turns()).toEqual(['Book a table for two.', 'I think we should yeah go ahead']);
      expect(backchannels).toEqual([]);
    },
  );

  it("should drop a client's lone 'uh huh' line said while the agent speaks, and leave the agent's turns as they were", async () => {
    const { backchannels, turns } = await startWithDetector('It is booked.');
    transport.emit('message', clientTranscript('1', 'Book a table for two.', true));
    await vi.advanceTimersByTimeAsync(0);
    expect(orchestrator.state).toBe('speaking');

    transport.emit('message', clientTranscript('2', 'uh huh', true));
    await vi.advanceTimersByTimeAsync(1_500);
    ttsSession.emit('flush_complete');

    expect(backchannels).toEqual(['uh huh']);
    expect(turns()).toEqual(['Book a table for two.']);
  });

  it('should join every client final for a detector without isBackchannel() or setAgentContext(), as before', async () => {
    await startSession(); // the mock detector has neither
    const log = logDetector();
    endpoint.emit('turn_complete', makeTurnComplete());
    await vi.advanceTimersByTimeAsync(0);
    ttsSession.emit('flush_complete');

    transport.emit('message', clientTranscript('2', 'I think we should', true));
    transport.emit('message', clientTranscript('3', 'yeah', true));
    transport.emit('message', clientTranscript('4', 'go ahead', true));
    await vi.advanceTimersByTimeAsync(0);

    expect(log).toEqual([
      'reset',
      'vad speech_start',
      'final I think we should',
      'vad speech_end',
      'vad speech_start',
      'final I think we should yeah',
      'vad speech_end',
      'vad speech_start',
      'final I think we should yeah go ahead',
      'vad speech_end',
    ]);
  });

  // --------------------------------------------------------------------------
  // Turns: a transcriber that sends each final before its end of speech
  // --------------------------------------------------------------------------

  /**
   * The user says `text` as DeepgramStreamingSTT reports it: a start of speech, then the final, keyed by an item and
   * marked `beforeSpeechEnd`, then the end of speech. Deepgram sends a segment's final before the end of speech of its
   * utterance (`speech_final`), the other order from OpenAI Realtime's.
   */
  async function sayFinalFirst(text: string, itemId: string): Promise<void> {
    sttSession.emit('speech_start');
    sttSession.emit('transcript', { text, confidence: 0.9, words: [], isFinal: true, itemId, beforeSpeechEnd: true });
    sttSession.emit('speech_end');
    await vi.advanceTimersByTimeAsync(0);
  }

  it('should hand the agent each turn of a transcriber that sends its keyed finals before their end of speech, as Deepgram does', async () => {
    const { detector, turns } = await startWithDetector('It is booked.');
    const late = vi.fn();
    detector.on('late_final', late);

    await sayFinalFirst('Book a table for two.', 'dg:1');
    ttsSession.emit('flush_complete');
    await sayFinalFirst('At seven tonight.', 'dg:2');

    expect(turns()).toEqual(['Book a table for two.', 'At seven tonight.']);
    expect(late).not.toHaveBeenCalled();
  });

  // --------------------------------------------------------------------------
  // Barge-in: the stock handlers, asked as the user's speech grows
  // --------------------------------------------------------------------------

  /** One 100 ms chunk of the reply's audio, named by its text. */
  function replyChunk(text: string): EncodedAudioChunk {
    return { audio: Buffer.from([0]), format: 'opus', sampleRate: 24000, durationMs: 100, text };
  }

  /**
   * A final transcript from the STT session, keyed by an item when `itemId` is given, and marked `beforeSpeechEnd` when
   * `beforeSpeechEnd` is, as DeepgramStreamingSTT marks the finals it sends before their end of speech.
   */
  function sttFinal(text: string, itemId?: string, beforeSpeechEnd = false) {
    return { text, confidence: 0.9, words: [], isFinal: true, ...(itemId ? { itemId } : {}), ...(beforeSpeechEnd ? { beforeSpeechEnd } : {}) };
  }

  /**
   * Starts a session on a real HeuristicEndpointDetector and `handler`, hands the agent the user's turn "Book a table
   * for two." and leaves it speaking its reply, "It is booked for two at seven.", whose first 100 ms chunk has been
   * sent. The user speaks through the STT session's events, or, with `client`, through a client's transcript lines.
   * Gives one log of the barge-in controls and the audio the transport was sent, the states the pipeline moves through
   * from here, the user turns the orchestrator re-emitted and the backchannels the detector reported. The fake timers
   * `beforeEach` installs fake `Date` too, the clock the orchestrator measures the user's speech with.
   */
  async function speakingWith(
    handler: IBargeinHandler,
    { config = {}, client = false }: { config?: Partial<VoicePipelineConfig>; client?: boolean } = {},
  ) {
    const detector = new HeuristicEndpointDetector();
    const backchannels: string[] = [];
    detector.on('backchannel_detected', (event: { text: string }) => backchannels.push(event.text));
    const sent: string[] = [];
    vi.mocked(transport.sendAudio).mockImplementation(async (chunk) => {
      sent.push(`audio ${chunk.text}`);
    });
    vi.mocked(transport.sendControl).mockImplementation(async (message) => {
      if (message.type === 'barge_in') sent.push(`barge_in ${message.action.type}`);
    });
    orchestrator = new VoicePipelineOrchestrator(makeConfig(config));
    agentSession = createMockAgentSession(['It is booked for two at seven.']);
    await orchestrator.startSession(transport, agentSession, {
      streamingSTT: createMockSTT(sttSession),
      streamingTTS: createMockTTS(ttsSession),
      endpointDetector: detector,
      bargeinHandler: handler,
    });
    const turns: string[] = [];
    orchestrator.on('turn_complete', (event: TurnCompleteEvent) => turns.push(event.transcript));
    if (client) {
      transport.emit('message', clientTranscript('1', 'Book a table for two.', true));
    } else {
      sttSession.emit('speech_start');
      sttSession.emit('transcript', sttFinal('Book a table for two.'));
      sttSession.emit('speech_end');
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(orchestrator.state).toBe('speaking');
    ttsSession.emit('audio', replyChunk('one'));
    const states: string[] = [];
    orchestrator.on('state_changed', (change: { to: string }) => states.push(change.to));
    return { sent, states, turns, backchannels };
  }

  it('cancels the reply once the user has spoken over it for minSpeechMs, asking a stock HardCutBargeinHandler as the speech grows', async () => {
    const handler = new HardCutBargeinHandler();
    const asked = vi.spyOn(handler, 'handleBargein');
    const { sent, states, turns } = await speakingWith(handler);

    sttSession.emit('speech_start');
    await vi.advanceTimersByTimeAsync(299);
    expect(ttsSession.cancel).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(201); // 500 ms of speech
    sttSession.emit('transcript', sttFinal('Make it three.'));
    sttSession.emit('speech_end');
    await vi.advanceTimersByTimeAsync(0);

    // Asked at the start and every 100 ms as the speech grew, each time with the speech so far, the reply's text and
    // the audio sent, until the handler cancelled at its 300 ms.
    expect(asked.mock.calls.map(([context]) => context)).toEqual(
      [0, 100, 200, 300].map((speechDurationMs) => ({
        speechDurationMs,
        interruptedText: 'It is booked for two at seven.',
        playedDurationMs: 100,
      })),
    );
    expect(transport.sendControl).toHaveBeenCalledWith({ type: 'barge_in', action: { type: 'cancel', injectMarker: '[interrupted]' } });
    expect(ttsSession.cancel).toHaveBeenCalledOnce();
    expect(agentSession.abort).toHaveBeenCalledOnce();
    expect(states.slice(0, 2)).toEqual(['interrupting', 'listening']);
    expect(sent).toEqual(['audio one', 'barge_in cancel']);
    // What the user said after the cancel is the user's turn.
    expect(turns).toEqual(['Book a table for two.', 'Make it three.']);
  });

  it('lets the reply go on when the user speaks over it for less than minSpeechMs', async () => {
    const { sent, states } = await speakingWith(new HardCutBargeinHandler());

    sttSession.emit('speech_start');
    await vi.advanceTimersByTimeAsync(100);
    ttsSession.emit('audio', replyChunk('two'));
    await vi.advanceTimersByTimeAsync(50);
    sttSession.emit('speech_end'); // 150 ms of speech
    await vi.advanceTimersByTimeAsync(0);
    ttsSession.emit('audio', replyChunk('three'));
    await vi.advanceTimersByTimeAsync(1_000);

    expect(sent).toEqual(['audio one', 'audio two', 'audio three']);
    expect(ttsSession.cancel).not.toHaveBeenCalled();
    expect(states).toEqual([]);
  });

  it('holds the reply on a pause, and resumes it where it paused when the speech was a backchannel', async () => {
    const handler = new SoftFadeBargeinHandler();
    const asked = vi.spyOn(handler, 'handleBargein');
    const { sent, states, turns, backchannels } = await speakingWith(handler);

    sttSession.emit('speech_start');
    await vi.advanceTimersByTimeAsync(100); // the handler pauses at its 100 ms
    ttsSession.emit('audio', replyChunk('two'));
    await vi.advanceTimersByTimeAsync(300);
    ttsSession.emit('audio', replyChunk('three'));
    // The pause holds the audio that arrives: none of it is sent.
    expect(sent).toEqual(['audio one', 'barge_in pause']);

    sttSession.emit('transcript', sttFinal('uh huh'));
    sttSession.emit('speech_end'); // 400 ms of speech
    await vi.advanceTimersByTimeAsync(0);
    ttsSession.emit('audio', replyChunk('four'));

    expect(sent).toEqual(['audio one', 'barge_in pause', 'barge_in resume', 'audio two', 'audio three', 'audio four']);
    expect(transport.sendControl).toHaveBeenCalledWith({ type: 'barge_in', action: { type: 'pause', fadeMs: 200 } });
    expect(transport.sendControl).toHaveBeenCalledWith({ type: 'barge_in', action: { type: 'resume' } });
    // The audio held during the pause was not played when the speech ended.
    expect(asked.mock.lastCall?.[0]).toEqual({ speechDurationMs: 400, interruptedText: 'It is booked for two at seven.', playedDurationMs: 100 });
    expect(states).toEqual([]); // speaking throughout
    expect(backchannels).toEqual(['uh huh']);
    expect(turns).toEqual(['Book a table for two.']);
    ttsSession.emit('flush_complete');
    // The three chunks sent at the resume play after one another, so the reply ends 300 ms on.
    await vi.advanceTimersByTimeAsync(299);
    expect(transport.sendControl).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'agent_done' }));
    await vi.advanceTimersByTimeAsync(1);
    expect(transport.sendControl).toHaveBeenLastCalledWith({ type: 'agent_done', text: 'It is booked for two at seven.', durationMs: 400 });
  });

  it('reports and drops a chunk the transport cannot play while a pause holds the reply, and resumes with the chunks it can play', async () => {
    Object.defineProperty(transport, 'playbackFormat', { value: 'opus', configurable: true });
    const handler = new SoftFadeBargeinHandler();
    const { sent } = await speakingWith(handler);
    const errors: Error[] = [];
    orchestrator.on('error', (error: Error) => errors.push(error));

    sttSession.emit('speech_start');
    await vi.advanceTimersByTimeAsync(100); // the handler pauses at its 100 ms
    ttsSession.emit('audio', replyChunk('two'));
    ttsSession.emit('audio', { ...replyChunk('wrong'), format: 'mp3' });
    ttsSession.emit('audio', replyChunk('three'));
    // The pause holds what the transport can play; the chunk it cannot play is reported once and never held.
    expect(sent).toEqual(['audio one', 'barge_in pause']);
    expect(errors.map((error) => error.message)).toEqual(["the TTS provider 'mock-tts' sent mp3 audio, and the transport plays opus only"]);

    sttSession.emit('transcript', sttFinal('uh huh'));
    sttSession.emit('speech_end');
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual(['audio one', 'barge_in pause', 'barge_in resume', 'audio two', 'audio three']);
  });

  it('resumes the reply held on a pause when no final comes within 1,500 ms of the end of speech', async () => {
    const { sent, states, turns } = await speakingWith(new SoftFadeBargeinHandler());

    sttSession.emit('speech_start');
    await vi.advanceTimersByTimeAsync(400);
    ttsSession.emit('audio', replyChunk('two'));
    sttSession.emit('speech_end'); // a sound with no words: no final comes
    await vi.advanceTimersByTimeAsync(1_499);
    expect(sent).toEqual(['audio one', 'barge_in pause']);

    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toEqual(['audio one', 'barge_in pause', 'barge_in resume', 'audio two']);
    expect(states).toEqual([]);
    expect(turns).toEqual(['Book a table for two.']);
  });

  it('resumes the reply held on a pause after the falseInterruptionMs it is given when no final comes', async () => {
    const { sent } = await speakingWith(new SoftFadeBargeinHandler(), { config: { falseInterruptionMs: 500 } });

    sttSession.emit('speech_start');
    await vi.advanceTimersByTimeAsync(400);
    ttsSession.emit('audio', replyChunk('two'));
    sttSession.emit('speech_end');
    await vi.advanceTimersByTimeAsync(499);
    expect(sent).toEqual(['audio one', 'barge_in pause']);

    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toEqual(['audio one', 'barge_in pause', 'barge_in resume', 'audio two']);
  });

  /** SoftFadeBargeinHandler's answers, each 10 ms after the ask, as a handler that awaits something answers. */
  function lateSoftFade(): IBargeinHandler {
    const softFade = new SoftFadeBargeinHandler();
    return {
      mode: 'soft-fade',
      handleBargein: (context) =>
        new Promise<BargeinAction>((resolve) => setTimeout(() => resolve(softFade.handleBargein(context)), 10)),
    };
  }

  it('counts the wait for the final from the end of speech, however long the handler takes to answer', async () => {
    const { sent } = await speakingWith(lateSoftFade());

    sttSession.emit('speech_start');
    await vi.advanceTimersByTimeAsync(400);
    sttSession.emit('speech_end'); // answered 20 ms later
    await vi.advanceTimersByTimeAsync(1_499);
    expect(sent).toEqual(['audio one', 'barge_in pause']);

    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toEqual(['audio one', 'barge_in pause', 'barge_in resume']);
  });

  it('cuts the reply held on a pause when a final with words comes within falseInterruptionMs, though the handler answers late', async () => {
    const { sent, turns } = await speakingWith(lateSoftFade());

    sttSession.emit('speech_start');
    await vi.advanceTimersByTimeAsync(400);
    sttSession.emit('speech_end'); // the wait for its final ends 1,500 ms from now
    await vi.advanceTimersByTimeAsync(1_495);
    // The final's ask is still in flight when the wait ends.
    sttSession.emit('transcript', sttFinal('Make it three.'));
    await vi.advanceTimersByTimeAsync(20);

    expect(sent).toEqual(['audio one', 'barge_in pause', 'barge_in cancel']);
    expect(turns).toEqual(['Book a table for two.', 'Make it three.']);
  });

  it.each([
    { order: 'without an item', itemId: undefined },
    { order: 'keyed by an item', itemId: 'item_B' },
  ])(
    "cuts a reply that resumed when no final came within falseInterruptionMs, once the speech's final with words comes $order, and hands the words to the agent",
    async ({ itemId }) => {
      const { sent, states, turns } = await speakingWith(new SoftFadeBargeinHandler());

      sttSession.emit('speech_start');
      await vi.advanceTimersByTimeAsync(400);
      ttsSession.emit('audio', replyChunk('two')); // held by the pause
      sttSession.emit('speech_end');
      await vi.advanceTimersByTimeAsync(1_600); // no final within 1,500 ms: the reply resumes
      expect(sent).toEqual(['audio one', 'barge_in pause', 'barge_in resume', 'audio two']);

      // The final comes late, while the resumed reply plays.
      ttsSession.emit('audio', replyChunk('three'));
      sttSession.emit('transcript', sttFinal('No, Tuesday.', itemId));
      await vi.advanceTimersByTimeAsync(0);

      expect(sent).toEqual(['audio one', 'barge_in pause', 'barge_in resume', 'audio two', 'audio three', 'barge_in cancel']);
      expect(ttsSession.cancel).toHaveBeenCalledOnce();
      expect(agentSession.abort).toHaveBeenCalledOnce();
      expect(states.slice(0, 2)).toEqual(['interrupting', 'listening']);
      expect(turns).toEqual(['Book a table for two.', 'No, Tuesday.']);
      expect(agentSession.sendText).toHaveBeenLastCalledWith('No, Tuesday.', expect.objectContaining({ endpointReason: 'punctuation' }));
    },
  );

  it("pauses a resumed reply again when the user speaks again, and resumes it on that speech's own final", async () => {
    const { sent, states } = await speakingWith(new SoftFadeBargeinHandler());

    sttSession.emit('speech_start');
    await vi.advanceTimersByTimeAsync(400);
    sttSession.emit('speech_end'); // a sound with no words: no final comes
    await vi.advanceTimersByTimeAsync(1_600); // the reply resumes, and listens on for that final
    expect(sent).toEqual(['audio one', 'barge_in pause', 'barge_in resume']);

    sttSession.emit('speech_start'); // the user speaks again
    await vi.advanceTimersByTimeAsync(100);
    ttsSession.emit('audio', replyChunk('two')); // held by the new pause
    expect(sent).toEqual(['audio one', 'barge_in pause', 'barge_in resume', 'barge_in pause']);

    sttSession.emit('transcript', sttFinal('uh huh'));
    sttSession.emit('speech_end');
    await vi.advanceTimersByTimeAsync(0);
    // The backchannel is this speech's final: the reply resumes at once, without waiting for the first sound's.
    expect(sent).toEqual(['audio one', 'barge_in pause', 'barge_in resume', 'barge_in pause', 'barge_in resume', 'audio two']);
    expect(states).toEqual([]);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1])('refuses a falseInterruptionMs of %s', (falseInterruptionMs) => {
    expect(() => new VoicePipelineOrchestrator(makeConfig({ falseInterruptionMs }))).toThrow(RangeError);
  });

  it.each([
    { order: 'before its end of speech', text: 'wait, change that to three', itemId: undefined, finalFirst: true },
    { order: 'before its end of speech, punctuated', text: 'Wait, change that to three.', itemId: undefined, finalFirst: true },
    { order: 'before its end of speech, keyed by an item', text: 'wait, change that to three', itemId: 'item_B', finalFirst: true },
    { order: 'after its end of speech, keyed by an item', text: 'wait, change that to three', itemId: 'item_B', finalFirst: false },
  ])(
    "cancels the reply held on a pause when the speech had words, its final $order, and hands them to the agent as the user's turn",
    async ({ text, itemId, finalFirst }) => {
      const { sent, states, turns } = await speakingWith(new SoftFadeBargeinHandler());

      sttSession.emit('speech_start');
      await vi.advanceTimersByTimeAsync(900);
      ttsSession.emit('audio', replyChunk('two')); // held by the pause
      if (finalFirst) {
        // Deepgram sends a keyed final before the end of speech of its utterance, and marks it so.
        sttSession.emit('transcript', sttFinal(text, itemId, itemId !== undefined));
        sttSession.emit('speech_end');
      } else {
        // OpenAI Realtime sends an utterance's final after its end of speech.
        sttSession.emit('speech_end');
        sttSession.emit('transcript', sttFinal(text, itemId));
      }
      await vi.advanceTimersByTimeAsync(0);

      expect(sent).toEqual(['audio one', 'barge_in pause', 'barge_in cancel']);
      expect(ttsSession.cancel).toHaveBeenCalledOnce();
      expect(agentSession.abort).toHaveBeenCalledOnce();
      expect(states.slice(0, 2)).toEqual(['interrupting', 'listening']);
      // Without terminal punctuation, the detector's silence timeout ends the user's turn.
      await vi.advanceTimersByTimeAsync(1_500);
      expect(turns).toEqual(['Book a table for two.', text]);
      expect(agentSession.sendText).toHaveBeenLastCalledWith(text, expect.objectContaining({ endpointReason: text.endsWith('.') ? 'punctuation' : 'silence_timeout' }));
      // The audio held by the pause was never sent.
      expect(sent).toEqual(['audio one', 'barge_in pause', 'barge_in cancel']);
    },
  );

  it('cancels the reply held on a pause once the speech reaches cancelMs, before its final', async () => {
    const { sent, states, turns } = await speakingWith(new SoftFadeBargeinHandler());

    sttSession.emit('speech_start');
    await vi.advanceTimersByTimeAsync(1_999);
    expect(sent).toEqual(['audio one', 'barge_in pause']);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toEqual(['audio one', 'barge_in pause', 'barge_in cancel']);
    expect(transport.sendControl).toHaveBeenCalledWith({ type: 'barge_in', action: { type: 'cancel', injectMarker: '[interrupted]' } });
    expect(states).toEqual(['interrupting', 'listening']);

    await vi.advanceTimersByTimeAsync(500);
    sttSession.emit('transcript', sttFinal('No, I said a table for three.'));
    sttSession.emit('speech_end'); // 2,500 ms of speech
    await vi.advanceTimersByTimeAsync(0);
    expect(turns).toEqual(['Book a table for two.', 'No, I said a table for three.']);
  });

  it('ends a reply whose synthesis completed during a pause once the resume has sent its held audio and it has played', async () => {
    const { sent, states } = await speakingWith(new SoftFadeBargeinHandler());

    sttSession.emit('speech_start');
    await vi.advanceTimersByTimeAsync(200);
    ttsSession.emit('audio', replyChunk('two'));
    ttsSession.emit('flush_complete'); // the last of the reply's audio is held by the pause
    expect(orchestrator.state).toBe('speaking');

    sttSession.emit('transcript', sttFinal('Mm hmm.'));
    sttSession.emit('speech_end');
    await vi.advanceTimersByTimeAsync(0);

    expect(sent).toEqual(['audio one', 'barge_in pause', 'barge_in resume', 'audio two']);
    // The held chunk, sent at the resume, plays for its 100 ms before the reply ends.
    expect(states).toEqual([]);
    await vi.advanceTimersByTimeAsync(100);
    expect(states).toEqual(['listening']);
    expect(transport.sendControl).toHaveBeenLastCalledWith({ type: 'agent_done', text: 'It is booked for two at seven.', durationMs: 200 });
  });

  it('ends a reply a pause held on a transport that plays the audio itself with the text proven played alone, which is none', async () => {
    // A speaking LiveKitStreamTransport reports its playout, and its pause discards the audio its track held: which of
    // the reply's words were heard after that is not known, as when its playout wait fails.
    (transport as any).waitForPlayout = vi.fn(async () => {});
    const { sent, states } = await speakingWith(new SoftFadeBargeinHandler());
    const log = recordSessionEvents(orchestrator);

    sttSession.emit('speech_start');
    await vi.advanceTimersByTimeAsync(100); // the handler pauses at its 100 ms, the first chunk sent
    ttsSession.emit('audio', replyChunk('two'));
    ttsSession.emit('flush_complete'); // the last of the reply's audio is held by the pause
    sttSession.emit('transcript', sttFinal('uh huh'));
    sttSession.emit('speech_end');
    await vi.advanceTimersByTimeAsync(0);

    expect(sent).toEqual(['audio one', 'barge_in pause', 'barge_in resume', 'audio two']);
    expect(states).toEqual(['listening']);
    // agent_done carries no text the track is not proven to have played, and the reply joins the conversation as
    // interrupted with none of it known heard.
    expect(transport.sendControl).toHaveBeenLastCalledWith({ type: 'agent_done', text: '', durationMs: 200 });
    expect(log).toContain('item assistant interrupted It is booked for two at seven.|');
    expect(log).not.toContain('item assistant played It is booked for two at seven.|It is booked for two at seven.');
  });

  it("measures a client's line said over the reply, and hands its words to the agent when they cancel the reply", async () => {
    const { sent, turns } = await speakingWith(new SoftFadeBargeinHandler(), { client: true });

    transport.emit('message', clientTranscript('9', 'wait', false));
    await vi.advanceTimersByTimeAsync(600);
    ttsSession.emit('audio', replyChunk('two')); // held by the pause
    transport.emit('message', clientTranscript('9', 'Wait, change that to three.', true));
    await vi.advanceTimersByTimeAsync(0);

    expect(sent).toEqual(['audio one', 'barge_in pause', 'barge_in cancel']);
    expect(turns).toEqual(['Book a table for two.', 'Wait, change that to three.']);
  });

  it.each(['stopSession()', 'a transport close'] as const)(
    'leaves no timer of a pause behind on %s, and sends nothing after it',
    async (stop) => {
      const { sent } = await speakingWith(new SoftFadeBargeinHandler());
      sttSession.emit('speech_start');
      await vi.advanceTimersByTimeAsync(400);
      ttsSession.emit('audio', replyChunk('two'));
      sttSession.emit('speech_end'); // the pause waits for the speech's final
      await vi.advanceTimersByTimeAsync(0);

      if (stop === 'stopSession()') await orchestrator.stopSession('done');
      else transport.emit('close');

      expect(orchestrator.state).toBe('closed');
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(sent).toEqual(['audio one', 'barge_in pause']);
    },
  );
});

// ============================================================================
// Session events
// ============================================================================

describe('VoicePipelineOrchestrator session events', () => {
  let transport: ReturnType<typeof createMockTransport>;
  let sttSession: ReturnType<typeof createMockSTTSession>;
  let ttsSession: ReturnType<typeof createMockTTSSession>;
  let endpoint: ReturnType<typeof createMockEndpoint>;
  let agentSession: IVoicePipelineAgentSession;
  let orchestrator: VoicePipelineOrchestrator;

  beforeEach(() => {
    vi.useFakeTimers();
    transport = createMockTransport();
    sttSession = createMockSTTSession();
    ttsSession = createMockTTSSession();
    endpoint = createMockEndpoint();
    agentSession = createMockAgentSession();
    orchestrator = new VoicePipelineOrchestrator(makeConfig());
  });

  /** Starts a session on the mock components, with `bargein`, a handler that cancels, unless another is given. */
  async function start(bargein: IBargeinHandler = createMockBargeinHandler()) {
    return orchestrator.startSession(transport, agentSession, {
      streamingSTT: createMockSTT(sttSession),
      streamingTTS: createMockTTS(ttsSession),
      endpointDetector: endpoint,
      bargeinHandler: bargein,
    });
  }

  /** The user speaks: a start of speech, an interim and a final in English, and the end of speech. */
  async function speak(): Promise<void> {
    sttSession.emit('speech_start');
    sttSession.emit('transcript', { text: 'Hello', confidence: 0.6, words: [], isFinal: false });
    sttSession.emit('transcript', { text: 'Hello there', confidence: 0.9, words: [], isFinal: true, language: 'en' });
    sttSession.emit('speech_end');
    await vi.advanceTimersByTimeAsync(0);
  }

  /** The detector completes the user's turn, "Hello there", and the agent's reply, "Hello world", has its words. */
  async function takeTurn(): Promise<void> {
    endpoint.emit('turn_complete', makeTurnComplete());
    await vi.advanceTimersByTimeAsync(0);
  }

  /** The user types `text`: the client sends a `text_input` message. */
  async function typeText(text: string): Promise<void> {
    transport.emit('message', { type: 'text_input', text });
    await vi.advanceTimersByTimeAsync(0);
  }

  it('emits the session events of one turn in order', async () => {
    // A transport whose waitForPlayout() resolves: the reply's audio has played.
    (transport as any).waitForPlayout = vi.fn().mockResolvedValue(undefined);
    const log = recordSessionEvents(orchestrator);
    const session = await start();
    // The session has opened by the time startSession() resolves, which a host that listens on the orchestrator hears.
    expect(log).toEqual(['agent initializing>listening']);
    const items: VoiceConversationItem[] = [];
    session.on('conversation_item_added', ({ item }) => items.push(item));

    await speak();
    await takeTurn();
    ttsSession.emit('flush_complete');
    await vi.advanceTimersByTimeAsync(0);

    expect(log).toEqual([
      'agent initializing>listening',
      'user listening>speaking',
      'transcribed interim Hello',
      'transcribed final Hello there',
      'user speaking>listening',
      'item user speech Hello there',
      'agent listening>thinking',
      'speech reply false',
      'agent thinking>speaking',
      'item assistant played Hello world|Hello world',
      'agent speaking>listening',
    ]);
    // The session emits them too, from the moment it is returned.
    expect(items).toEqual([
      { role: 'user', text: 'Hello there', language: 'en', source: 'speech', endpointReason: 'silence_timeout' },
      { role: 'assistant', text: 'Hello world', playedText: 'Hello world', interrupted: false },
    ]);
    expect(orchestrator.state).toBe('listening');
  });

  it("carries a transcript's confidence, language, speaker and key in user_input_transcribed", async () => {
    const session = await start();
    const heard: Array<VoiceSessionEventMap['user_input_transcribed']> = [];
    session.on('user_input_transcribed', (event) => heard.push(event));

    const words = [
      { word: 'Book', start: 0, end: 200, confidence: 0.9, speaker: 'Speaker_1' },
      { word: 'it.', start: 200, end: 400, confidence: 0.9, speaker: 'Speaker_1' },
    ];
    sttSession.emit('transcript', { text: 'Book it.', confidence: 0.9, words, isFinal: true, language: 'en', itemId: 'item_A' });
    // A transcript with no words is no input, and two speakers name no one speaker.
    sttSession.emit('transcript', { text: ' ', confidence: 0, words: [], isFinal: true });
    sttSession.emit('transcript', { text: 'Yes no', confidence: 0.5, words: [words[0], { ...words[1], speaker: 'Speaker_2' }], isFinal: false });

    expect(heard).toEqual([
      { transcript: 'Book it.', isFinal: true, confidence: 0.9, language: 'en', speakerId: 'Speaker_1', itemId: 'item_A', createdAt: expect.any(Number) },
      { transcript: 'Yes no', isFinal: false, confidence: 0.5, createdAt: expect.any(Number) },
    ]);
  });

  it('emits barge_in and an interrupted assistant item on a cancel', async () => {
    const session = await start(createMockBargeinHandler({ type: 'cancel' }));
    const log = recordSessionEvents(session);
    const bargeIns: Array<VoiceSessionEventMap['barge_in']> = [];
    session.on('barge_in', (event) => bargeIns.push(event));

    await takeTurn();
    expect(orchestrator.state).toBe('speaking');
    sttSession.emit('speech_start');
    await vi.advanceTimersByTimeAsync(0);

    expect(log).toEqual([
      'item user speech Hello there',
      'agent listening>thinking',
      'speech reply false',
      'agent thinking>speaking',
      'user listening>speaking',
      'barge_in cancel',
      // Which of its words were heard is not known: playedText says none rather than guess.
      'item assistant interrupted Hello world|',
      'agent speaking>listening',
    ]);
    expect(bargeIns).toEqual([
      { speechDurationMs: 0, interruptedText: 'Hello world', playedDurationMs: 0, action: 'cancel', cause: 'speech', createdAt: expect.any(Number) },
    ]);
    expect(transport.sendControl).toHaveBeenCalledWith({ type: 'barge_in', action: { type: 'cancel' } });
    expect(orchestrator.state).toBe('listening');
  });

  it('a text_input while the agent speaks cancels the reply and the agent receives the text', async () => {
    const session = await start();
    const log = recordSessionEvents(session);
    const bargeIns: Array<VoiceSessionEventMap['barge_in']> = [];
    session.on('barge_in', (event) => bargeIns.push(event));

    await takeTurn();
    expect(orchestrator.state).toBe('speaking');
    await typeText('Book a table.');

    expect(log).toEqual([
      'item user speech Hello there',
      'agent listening>thinking',
      'speech reply false',
      'agent thinking>speaking',
      'barge_in cancel',
      // Which of its words were heard is not known: playedText says none rather than guess.
      'item assistant interrupted Hello world|',
      'agent speaking>listening',
      // The text is the user's turn, with no transcript, and the agent answers it.
      'item user text Book a table.',
      'agent listening>thinking',
      'speech reply false',
      'agent thinking>speaking',
    ]);
    expect(ttsSession.cancel).toHaveBeenCalledOnce();
    expect(agentSession.abort).toHaveBeenCalledOnce();
    expect(transport.sendControl).toHaveBeenCalledWith({ type: 'barge_in', action: { type: 'cancel' } });
    // No speech cut the reply.
    expect(bargeIns).toEqual([
      { speechDurationMs: 0, interruptedText: 'Hello world', playedDurationMs: 0, action: 'cancel', cause: 'text', createdAt: expect.any(Number) },
    ]);
    expect(agentSession.sendText).toHaveBeenCalledTimes(2);
    expect(agentSession.sendText).toHaveBeenLastCalledWith('Book a table.', {
      speakers: [],
      endpointReason: 'manual',
      speechDurationMs: 0,
      wasInterrupted: false,
      transcriptConfidence: 1,
    });
    expect(orchestrator.state).toBe('speaking');
  });

  it('a text_input while listening starts a turn', async () => {
    const session = await start();
    const log = recordSessionEvents(session);
    const items: VoiceConversationItem[] = [];
    session.on('conversation_item_added', ({ item }) => items.push(item));
    const turns = vi.fn();
    orchestrator.on('turn_complete', turns);
    session.on('turn_complete', turns);
    // The session's start resets the detector for the session; the reset counted below is the text's.
    vi.mocked(endpoint.reset).mockClear();

    await typeText('Book a table.');

    expect(log).toEqual(['item user text Book a table.', 'agent listening>thinking', 'speech reply false', 'agent thinking>speaking']);
    expect(items[0]).toEqual({ role: 'user', text: 'Book a table.', source: 'text', endpointReason: 'manual' });
    // What the detector holds of the user's speech is dropped before the agent takes the text.
    expect(endpoint.reset).toHaveBeenCalledOnce();
    expect(vi.mocked(endpoint.reset).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(agentSession.sendText).mock.invocationCallOrder[0]!
    );
    expect(turns).not.toHaveBeenCalled();
    expect(agentSession.sendText).toHaveBeenCalledWith('Book a table.', {
      speakers: [],
      endpointReason: 'manual',
      speechDurationMs: 0,
      wasInterrupted: false,
      transcriptConfidence: 1,
    });
    expect(transport.sendControl).toHaveBeenCalledWith({ type: 'agent_thinking' });
    expect(transport.sendControl).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'barge_in' }));
    expect(orchestrator.state).toBe('speaking');
  });

  it('drops a text_input the check refuses with a warning that names why, never the text', async () => {
    const session = await start();
    const log = recordSessionEvents(session);
    const errors: Error[] = [];
    orchestrator.on('error', (error: Error) => errors.push(error));

    await typeText('   ');
    await typeText('x'.repeat(4_001));
    transport.emit('message', { type: 'text_input', text: 42 });
    await vi.advanceTimersByTimeAsync(0);

    // Each refused message is reported as the orchestrator's 'error' and a recoverable session_error, naming the
    // reason and none of the text; the session listens on and the agent is not asked.
    expect(errors.map((error) => error.message)).toEqual([
      'a text_input message was dropped: its text is blank',
      'a text_input message was dropped: its text is over 4000 characters',
      'a text_input message was dropped: its text is not a string',
    ]);
    expect(errors.some((error) => error.message.includes('xxx'))).toBe(false);
    expect(log).toEqual(['session_error session true', 'session_error session true', 'session_error session true']);
    expect(agentSession.sendText).not.toHaveBeenCalled();
    expect(orchestrator.state).toBe('listening');
  });

  it('writes a refused text_input as one console warning when nothing listens for error', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await start();
      await typeText('   ');
      expect(warn).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith('[voice-pipeline-orchestrator] a refused text_input:', 'a text_input message was dropped: its text is blank');
    } finally {
      warn.mockRestore();
    }
  });

  it.each(['client transcripts', 'audio'] as const)(
    'takes a text_input though the session takes its speech from %s',
    async (source) => {
      const session = await start();
      const errors: Error[] = [];
      orchestrator.on('error', (error: Error) => errors.push(error));
      const log = recordSessionEvents(session);

      // The session takes its speech from the first source it receives.
      if (source === 'audio') transport.emit('audio', makeFrame());
      else transport.emit('message', { type: 'transcript', text: 'Hello there.', itemId: '1', isFinal: true });
      await typeText('Book a table.');

      // Typed text is no speech: it is not dropped as speech from a second source.
      expect(errors).toEqual([]);
      expect(log.filter((line) => !line.startsWith('user') && !line.startsWith('transcribed'))).toEqual([
        'item user text Book a table.',
        'agent listening>thinking',
        'speech reply false',
        'agent thinking>speaking',
      ]);
      expect(agentSession.sendText).toHaveBeenCalledOnce();
      expect(agentSession.sendText).toHaveBeenCalledWith('Book a table.', expect.objectContaining({ endpointReason: 'manual' }));
    }
  );

  it('waits for the request of the reply a text_input cuts to end before the agent receives the text', async () => {
    // AgentSessionVoiceAdapter streams one request at a time: a request pulled while the last one unwinds is refused.
    const stream = vi
      .fn()
      .mockImplementationOnce((_text: string, { abortSignal }: { abortSignal: AbortSignal }) => ({
        textStream: (async function* () {
          yield 'Hello';
          // The model's stream ends once the request is aborted.
          await new Promise<void>((resolve) => abortSignal.addEventListener('abort', () => resolve(), { once: true }));
        })(),
      }))
      .mockImplementationOnce(() => ({
        textStream: (async function* () {
          yield 'A table for two.';
        })(),
      }));
    agentSession = new AgentSessionVoiceAdapter({ stream } as any);
    const session = await start();
    const failures: string[] = [];
    session.on('session_error', (event) => failures.push(event.source));
    const log = recordSessionEvents(session);

    await takeTurn();
    expect(orchestrator.state).toBe('speaking');
    await typeText('Book a table.');

    expect(failures).toEqual([]);
    expect(stream.mock.calls.map(([text]) => text)).toEqual(['Hello there', 'Book a table.']);
    expect(log).toEqual([
      'item user speech Hello there',
      'agent listening>thinking',
      'speech reply false',
      'agent thinking>speaking',
      'barge_in cancel',
      'item assistant interrupted Hello|',
      'agent speaking>listening',
      'item user text Book a table.',
      'agent listening>thinking',
      'speech reply false',
      'agent thinking>speaking',
    ]);
    expect(ttsSession.pushTokens).toHaveBeenLastCalledWith('A table for two.');
    expect(orchestrator.state).toBe('speaking');
  });

  it("takes the text two seconds after the cut when the agent's stream does not end, holds no later message behind it, and keeps a late token of the cut reply out of the next", async () => {
    // An agent whose abort() is a no-op and whose stream, after its first token, yields nothing until the test lets it.
    let release!: (token: string) => void;
    const stalled = new Promise<string>((resolve) => {
      release = resolve;
    });
    agentSession = {
      sendText: vi.fn((text: string) => ({
        [Symbol.asyncIterator]: async function* () {
          if (text === 'Hello there') {
            yield 'Hello';
            yield await stalled;
          } else yield `Reply to ${text}`;
        },
      })),
      abort: vi.fn(),
    };
    const session = await start();
    const log = recordSessionEvents(session);

    await takeTurn();
    expect(orchestrator.state).toBe('speaking');
    await typeText('Book a table.');
    // The reply is cut at once; the agent's request for it has not ended, so the text waits for it.
    expect(log.slice(4)).toEqual(['barge_in cancel', 'item assistant interrupted Hello|', 'agent speaking>listening']);
    expect(agentSession.sendText).toHaveBeenCalledOnce();
    // A second text waits behind the first.
    transport.emit('message', { type: 'text_input', text: 'By the window.' });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(agentSession.sendText).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(0);
    // Two seconds after the cut the agent receives the first text anyway. The second text, next in the chain, cuts
    // the first text's reply before its first word, so that reply joins the conversation as nothing and no barge-in
    // item is added, and the second text is taken in its turn.
    expect(vi.mocked(agentSession.sendText).mock.calls.map(([text]) => text)).toEqual(['Hello there', 'Book a table.', 'By the window.']);
    expect(log.slice(7)).toEqual([
      'item user text Book a table.',
      'agent listening>thinking',
      'barge_in cancel',
      'agent thinking>listening',
      'item user text By the window.',
      'agent listening>thinking',
      'speech reply false',
      'agent thinking>speaking',
    ]);
    expect(orchestrator.state).toBe('speaking');
    // The cut replies' streams yield at last: their tokens belong to no reply that speaks now.
    release(' late');
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.mocked(ttsSession.pushTokens).mock.calls.map(([token]) => token)).toEqual(['Hello', 'Reply to By the window.']);
    expect(orchestrator.state).toBe('speaking');
    // The bound's timer is cleared once the wait ends, and the watchdog is cleared while the agent speaks.
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cuts the reply a turn of speech started while the cut reply's request unwound, and the agent receives the text", async () => {
    // An agent whose abort() is a no-op and whose first stream, after its first token, yields nothing until the test
    // lets it; every later request is answered at once.
    let release!: (token: string) => void;
    const stalled = new Promise<string>((resolve) => {
      release = resolve;
    });
    let requests = 0;
    agentSession = {
      sendText: vi.fn((text: string) => ({
        [Symbol.asyncIterator]: async function* () {
          if (++requests === 1) {
            yield 'Hello';
            yield await stalled;
          } else yield `Reply to ${text}`;
        },
      })),
      abort: vi.fn(),
    };
    const session = await start();
    const log = recordSessionEvents(session);

    await takeTurn();
    expect(orchestrator.state).toBe('speaking');
    await typeText('Book a table.');
    expect(log.slice(4)).toEqual(['barge_in cancel', 'item assistant interrupted Hello|', 'agent speaking>listening']);
    // The detector completes a turn of speech while the text waits for the cut reply's request to end: its reply speaks.
    await takeTurn();
    expect(orchestrator.state).toBe('speaking');
    expect(vi.mocked(agentSession.sendText).mock.calls.map(([text]) => text)).toEqual(['Hello there', 'Hello there']);
    // Two seconds after the cut the wait ends: the text cuts that reply too, then the agent receives it.
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.mocked(agentSession.sendText).mock.calls.map(([text]) => text)).toEqual(['Hello there', 'Hello there', 'Book a table.']);
    expect(log.slice(7)).toEqual([
      'item user speech Hello there',
      'agent listening>thinking',
      'speech reply false',
      'agent thinking>speaking',
      'barge_in cancel',
      'item assistant interrupted Reply to Hello there|',
      'agent speaking>listening',
      'item user text Book a table.',
      'agent listening>thinking',
      'speech reply false',
      'agent thinking>speaking',
    ]);
    expect(orchestrator.state).toBe('speaking');
    // The first reply's stream yields at last: its token belongs to no reply that speaks now.
    release(' late');
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.mocked(ttsSession.pushTokens).mock.calls.map(([token]) => token)).toEqual(['Hello', 'Reply to Hello there', 'Reply to Book a table.']);
    expect(orchestrator.state).toBe('speaking');
    expect(vi.getTimerCount()).toBe(0);
  });

  it("flushes nothing of the text's reply when the cut reply's stream ends after the bound, and that reply ends whole", async () => {
    // An agent whose abort() is a no-op: the cut reply's stream ends only when the test lets it, once the text's reply
    // speaks, and the text's reply holds its last token until the test lets it.
    let endFirst!: () => void;
    const firstHeld = new Promise<void>((resolve) => {
      endFirst = resolve;
    });
    let sendRest!: () => void;
    const restHeld = new Promise<void>((resolve) => {
      sendRest = resolve;
    });
    agentSession = {
      sendText: vi.fn((text: string) => ({
        [Symbol.asyncIterator]: async function* () {
          if (text === 'Hello there') {
            yield 'Hello';
            await firstHeld;
          } else {
            yield 'Booked';
            await restHeld;
            yield ' for two.';
          }
        },
      })),
      abort: vi.fn(),
    };
    // The TTS session completes each flush at once, so the reply a flush belongs to ends with it.
    vi.mocked(ttsSession.flush).mockImplementation(async () => {
      ttsSession.emit('flush_complete');
    });
    await start();

    await takeTurn();
    await typeText('Book a table.');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(orchestrator.state).toBe('speaking');
    expect(vi.mocked(ttsSession.pushTokens).mock.calls.map(([token]) => token)).toEqual(['Hello', 'Booked']);

    // The cut reply's stream ends while the text's reply speaks: the TTS session it shares is not flushed for it.
    endFirst();
    await vi.advanceTimersByTimeAsync(0);
    expect(ttsSession.flush).not.toHaveBeenCalled();
    expect(orchestrator.state).toBe('speaking');

    // The text's reply ends with its own last token, whole.
    sendRest();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.mocked(ttsSession.pushTokens).mock.calls.map(([token]) => token)).toEqual(['Hello', 'Booked', ' for two.']);
    expect(ttsSession.flush).toHaveBeenCalledOnce();
    expect(transport.sendControl).toHaveBeenLastCalledWith({ type: 'agent_done', text: 'Booked for two.', durationMs: 0 });
    expect(orchestrator.state).toBe('listening');
  });

  it('speaks the reply to typed text through the provider a StreamingTTSChain switches to, when the text cuts a reply during the switch', async () => {
    // The developer's chain: two providers in their priority order, with mid-synthesis failover. The first one's
    // connection drops mid-reply, and the second one's takes a while to open.
    const dropped = createMockTTSSession();
    const next = createMockTTSSession();
    // The next provider completes a flush with one frame, as a provider does.
    vi.mocked(next.flush).mockImplementation(async () => {
      next.emit('audio', makeAudioChunk());
      next.emit('flush_complete');
    });
    let opened!: () => void;
    const provider = (providerId: string, priority: number, startSession: () => Promise<StreamingTTSSession>): IStreamingTTS & HealthyProvider => ({
      providerId,
      priority,
      capabilities: defaultCapabilities({ streaming: true }),
      startSession,
      healthCheck: async () => ({ ok: true }),
    });
    const chain = new StreamingTTSChain(
      [
        provider('first', 10, async () => dropped),
        provider(
          'second',
          20,
          () =>
            new Promise<StreamingTTSSession>((resolve) => {
              opened = () => resolve(next);
            })
        ),
      ],
      { enableMidSynthesisFailover: true }
    );
    agentSession = {
      sendText: vi.fn((text: string) => ({
        [Symbol.asyncIterator]: async function* () {
          yield text === 'Book a table.' ? 'A table for two.' : 'Hello world';
        },
      })),
      abort: vi.fn(),
    };
    const session = await orchestrator.startSession(transport, agentSession, {
      streamingSTT: createMockSTT(sttSession),
      streamingTTS: chain,
      endpointDetector: endpoint,
      bargeinHandler: createMockBargeinHandler(),
    });
    const items: VoiceConversationItem[] = [];
    session.on('conversation_item_added', ({ item }) => items.push(item));
    const errors: unknown[] = [];
    orchestrator.on('error', (error: unknown) => errors.push(error));

    await takeTurn();
    expect(orchestrator.state).toBe('speaking');
    dropped.emit('error', new Error('socket hang up'));
    await vi.advanceTimersByTimeAsync(0);
    // The user types while the next provider opens: the text cuts the reply, and the agent answers it.
    await typeText('Book a table.');
    expect(orchestrator.state).toBe('speaking');
    opened();
    await vi.advanceTimersByTimeAsync(0);

    // The next provider takes the text's reply and none of the cut one's, and speaks it; the reply ends once its audio
    // has played.
    expect(vi.mocked(next.pushTokens).mock.calls).toEqual([['A table for two.']]);
    expect(transport.sendAudio).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(100);
    expect(transport.sendControl).toHaveBeenLastCalledWith({ type: 'agent_done', text: 'A table for two.', durationMs: 100 });
    expect(items).toEqual([
      { role: 'user', text: 'Hello there', source: 'speech', endpointReason: 'silence_timeout' },
      { role: 'assistant', text: 'Hello world', playedText: '', interrupted: true },
      { role: 'user', text: 'Book a table.', source: 'text', endpointReason: 'manual' },
      { role: 'assistant', text: 'A table for two.', playedText: 'A table for two.', interrupted: false },
    ]);
    expect(orchestrator.state).toBe('listening');
    expect(errors).toEqual([]);
  });

  it('preserves Error on error and emits metadata on session_error before close', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const session = await start();
      const log: string[] = [];
      const delivered: unknown[] = [];
      session.on(EventEmitter.errorMonitor, (error: unknown) => {
        log.push('errorMonitor');
        delivered.push(error);
      });
      session.on('error', () => {
        throw new Error('a listener failed');
      });
      session.on('error', (error: Error) => {
        log.push(`error ${error instanceof Error} ${error.message} ${typeof error.stack}`);
        delivered.push(error);
      });
      session.on('session_error', (event) => {
        log.push(`session_error ${event.source} ${event.recoverable}`);
        delivered.push(event.error);
      });
      session.on('close', (event) => {
        log.push(`close ${event.reason}`);
        delivered.push(event.error);
      });
      const failures: unknown[] = [];
      orchestrator.on('error', (error: unknown) => failures.push(error));

      sttSession.emit('error', new Error('what the caller said'));
      await vi.advanceTimersByTimeAsync(0);

      expect(log).toEqual([
        'errorMonitor',
        'error true voice pipeline failed string',
        'session_error stt false',
        'close provider_failure',
      ]);
      // One Error, the same object for every listener of the session and of the orchestrator, and content-free.
      expect(new Set([...delivered, ...failures]).size).toBe(1);
      expect(failures).toEqual([expect.any(Error)]);
      expect((failures[0] as Error).message).toBe('voice pipeline failed');
      // The listener that threw is written as a console warning, and the listener after it still got the failure.
      expect(warn.mock.calls.map((args) => args.join(' '))).toEqual([
        expect.stringMatching(/the session ended on a failure.*a listener failed/),
      ]);
      expect(orchestrator.state).toBe('closed');
    } finally {
      warn.mockRestore();
    }
  });

  it('reports a session event listener that throws, and runs the listeners after it', async () => {
    const session = await start();
    const errors: Error[] = [];
    orchestrator.on('error', (error: Error) => errors.push(error));
    const sessionErrors: Array<VoiceSessionEventMap['session_error']> = [];
    session.on('session_error', (event) => sessionErrors.push(event));
    session.on('agent_state_changed', () => {
      throw new Error('a state listener failed');
    });
    const states: string[] = [];
    session.on('agent_state_changed', (event) => states.push(event.newState));

    await takeTurn();

    expect(states).toEqual(['thinking', 'speaking']);
    expect(errors.map((error) => error.message)).toEqual(['a state listener failed', 'a state listener failed']);
    expect(sessionErrors.map((event) => [event.error, event.source, event.recoverable])).toEqual([
      [errors[0], 'session', true],
      [errors[1], 'session', true],
    ]);
    expect(orchestrator.state).toBe('speaking');
  });

  it('sends session_started when the session opens and session_ended before the transport closes', async () => {
    orchestrator = new VoicePipelineOrchestrator(
      makeConfig({ language: 'en', sttOptions: { prompt: 'a vocabulary of the host' }, ttsOptions: { model: 'a model of the host' } })
    );
    const session = await start();

    // The client hears the session's id and the configuration it runs, without the provider options.
    expect(transport.sendControl).toHaveBeenCalledTimes(1);
    expect(transport.sendControl).toHaveBeenCalledWith({
      type: 'session_started',
      sessionId: session.sessionId,
      config: { stt: 'mock-stt', tts: 'mock-tts', maxTurnDurationMs: 30_000, language: 'en' },
    });

    await orchestrator.stopSession('done');
    expect(transport.sendControl).toHaveBeenLastCalledWith({ type: 'session_ended', reason: 'done' });
    const sends = vi.mocked(transport.sendControl).mock.invocationCallOrder;
    expect(vi.mocked(transport.close).mock.invocationCallOrder[0]).toBeGreaterThan(sends[sends.length - 1]!);
    expect(transport.close).toHaveBeenCalledWith(1000, 'done');
  });

  it('closes the transport once the client has its session_ended, when the send settles late', async () => {
    await start();
    let settle!: () => void;
    vi.mocked(transport.sendControl).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          settle = resolve;
        })
    );
    const stopping = orchestrator.stopSession('done');
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.sendControl).toHaveBeenLastCalledWith({ type: 'session_ended', reason: 'done' });
    expect(transport.close).not.toHaveBeenCalled();
    settle();
    await stopping;
    expect(transport.close).toHaveBeenCalledWith(1000, 'done');
  });

  it('closes the transport after half a second when the session_ended send never settles', async () => {
    await start();
    vi.mocked(transport.sendControl).mockImplementationOnce(() => new Promise<void>(() => undefined));
    const stopping = orchestrator.stopSession('done');
    await vi.advanceTimersByTimeAsync(499);
    expect(transport.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await stopping;
    expect(transport.close).toHaveBeenCalledWith(1000, 'done');
  });

  it('sends nothing after session_ended when a listener of the move to speaking stops the session', async () => {
    await start();
    orchestrator.on('state_changed', ({ to }: { from: string; to: string }) => {
      if (to === 'speaking') void orchestrator.stopSession('time_limit');
    });

    await takeTurn();

    // session_ended is the last message before the transport closes: the reply's agent_speaking does not follow it.
    expect(vi.mocked(transport.sendControl).mock.calls.map(([message]) => message.type)).toEqual(['session_started', 'agent_thinking', 'session_ended']);
    expect(orchestrator.state).toBe('closed');
  });

  it("sends the client none of the host's configuration but the fields VoicePipelineConfig declares", async () => {
    // A host's configuration object that carries a setting of the host's own, which the type does not declare.
    orchestrator = new VoicePipelineOrchestrator({ ...makeConfig({ language: 'en' }), deepgramKey: 'not-a-real-key' } as VoicePipelineConfig);
    const session = await start();

    expect(transport.sendControl).toHaveBeenCalledWith({
      type: 'session_started',
      sessionId: session.sessionId,
      config: { stt: 'mock-stt', tts: 'mock-tts', maxTurnDurationMs: 30_000, language: 'en' },
    });
  });

  it('leaves no timer behind when a listener of the return to listening stops the session', async () => {
    const session = await start();
    // The host hangs up once the agent's reply has played and the agent listens again.
    session.on('agent_state_changed', ({ newState }) => {
      if (newState === 'listening') void session.close('bye');
    });

    await takeTurn();
    ttsSession.emit('flush_complete');
    await vi.advanceTimersByTimeAsync(0);

    expect(orchestrator.state).toBe('closed');
    expect(vi.getTimerCount()).toBe(0);
  });

  it("creates the speech a host says through pushToTTS while a reply speaks, with source 'say', without a call profile", async () => {
    await start();
    await takeTurn();
    expect(orchestrator.state).toBe('speaking');
    const created: { source: string; userInitiated: boolean }[] = [];
    orchestrator.on('speech_created', (event) => created.push({ source: event.source, userInitiated: event.userInitiated }));
    await orchestrator.pushToTTS('One moment.');
    expect(ttsSession.pushTokens).toHaveBeenLastCalledWith('One moment.');
    expect(created).toEqual([{ source: 'say', userInitiated: true }]);
  });

  it('creates no speech for a prompt pushed while the session listens, whose audio does not reach the transport', async () => {
    await start();
    const created: string[] = [];
    orchestrator.on('speech_created', ({ source }: VoiceSessionEventMap['speech_created']) => created.push(source));
    // The TTS session synthesizes the prompt, and its audio comes while the session listens.
    vi.mocked(ttsSession.flush).mockImplementationOnce(async () => {
      ttsSession.emit('audio', makeAudioChunk());
      ttsSession.emit('flush_complete');
    });

    await orchestrator.pushToTTS('Thanks for calling.');

    expect(ttsSession.pushTokens).toHaveBeenCalledWith('Thanks for calling.');
    expect(transport.sendAudio).not.toHaveBeenCalled();
    expect(created).toEqual([]);
    expect(orchestrator.state).toBe('listening');
  });

  it('sends no session_ended to a transport that closed itself', async () => {
    await start();
    (transport as any).state = 'closed';
    transport.emit('close');

    expect(orchestrator.state).toBe('closed');
    expect(transport.sendControl).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'session_ended' }));
    expect(transport.close).not.toHaveBeenCalled();
  });

  it('emits no event after close when a listener stops the session while an event is under way', async () => {
    const session = await start();
    // The orchestrator's listener runs first and stops the session as the agent starts thinking.
    orchestrator.on('agent_state_changed', ({ newState }: VoiceSessionEventMap['agent_state_changed']) => {
      if (newState === 'thinking') void orchestrator.stopSession('done');
    });
    const log = recordSessionEvents(session);

    await takeTurn();

    expect(log).toEqual(['item user speech Hello there', 'close done']);
    expect(agentSession.sendText).not.toHaveBeenCalled();
    expect(transport.sendControl).not.toHaveBeenCalledWith({ type: 'agent_thinking' });
  });

  it("hands an event to none of a session's listeners after one of them stops the session", async () => {
    const session = await start();
    session.on('agent_state_changed', ({ newState }) => {
      if (newState === 'thinking') void session.close('done');
    });
    const states: string[] = [];
    session.on('agent_state_changed', ({ newState }) => states.push(newState));
    const closes: string[] = [];
    session.on('close', ({ reason }) => closes.push(reason));

    await takeTurn();

    expect(states).toEqual([]);
    expect(closes).toEqual(['done']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('hands a failure to a session that listens with errorMonitor alone, and writes no warning for it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const session = await start();
      const monitored: unknown[] = [];
      session.on(EventEmitter.errorMonitor, (error: unknown) => monitored.push(error));
      const failures: unknown[] = [];
      orchestrator.on('error', (error: unknown) => failures.push(error));

      sttSession.emit('error', new Error('what the caller said'));
      await vi.advanceTimersByTimeAsync(0);

      expect(monitored).toEqual(failures);
      expect(monitored).toEqual([expect.any(Error)]);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("emits session_error before close though an 'error' listener stops the session", async () => {
    const session = await start();
    session.on('error', () => {
      void session.close('stopped');
    });
    const log = recordSessionEvents(session);
    const closed: Array<VoiceSessionEventMap['close']> = [];
    session.on('close', (event) => closed.push(event));

    sttSession.emit('error', new Error('what the caller said'));
    await vi.advanceTimersByTimeAsync(0);

    expect(log).toEqual(['session_error stt false', 'close stopped']);
    expect(closed[0]!.error).toBeInstanceOf(Error);
    expect(orchestrator.state).toBe('closed');
  });

  it('keeps state_change and turn_complete beside the new events', async () => {
    const session = await start();
    const states: string[] = [];
    const turns: TurnCompleteEvent[] = [];
    session.on('state_change', (state) => states.push(state));
    session.on('turn_complete', (turn) => turns.push(turn));
    const log = recordSessionEvents(session);
    const turn = makeTurnComplete();

    endpoint.emit('turn_complete', turn);
    await vi.advanceTimersByTimeAsync(0);
    ttsSession.emit('flush_complete');

    expect(turns).toEqual([turn]);
    expect(states).toEqual(['processing', 'speaking', 'listening']);
    expect(log).toEqual([
      'item user speech Hello there',
      'agent listening>thinking',
      'speech reply false',
      'agent thinking>speaking',
      'item assistant played Hello world|Hello world',
      'agent speaking>listening',
    ]);
  });

  it("reports the user away once both have listened for userAwayTimeoutMs, and speaking at the user's next speech", async () => {
    orchestrator = new VoicePipelineOrchestrator(makeConfig({ userAwayTimeoutMs: 5_000 }));
    const session = await start();
    const log = recordSessionEvents(session);

    await vi.advanceTimersByTimeAsync(4_999);
    expect(log).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(log).toEqual(['user listening>away']);
    sttSession.emit('speech_start');
    await vi.advanceTimersByTimeAsync(0);
    expect(log).toEqual(['user listening>away', 'user away>speaking']);

    await orchestrator.stopSession('done');
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('refuses a userAwayTimeoutMs of %s', (userAwayTimeoutMs) => {
    expect(() => new VoicePipelineOrchestrator(makeConfig({ userAwayTimeoutMs }))).toThrow(RangeError);
  });

  it('closes the transport at once when its session_ended send throws', async () => {
    await start();
    const failures: unknown[] = [];
    orchestrator.on('error', (error: unknown) => failures.push(error));
    const gone = new Error('the socket is gone');
    vi.mocked(transport.sendControl).mockImplementationOnce(() => {
      throw gone;
    });

    const stopping = orchestrator.stopSession('done');
    // The send has failed already: nothing is left to wait for, and no timer is left behind.
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.close).toHaveBeenCalledWith(1000, 'done');
    await stopping;
    expect(failures).toEqual([gone]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('hands the deprecated turn_complete to no listener after one of them stops the session', async () => {
    const session = await start();
    const heard: string[] = [];
    orchestrator.on('turn_complete', () => {
      heard.push('the listener that stops');
      void orchestrator.stopSession('bye');
    });
    orchestrator.on('turn_complete', () => heard.push('a later orchestrator listener'));
    session.on('turn_complete', () => heard.push('a session listener'));
    session.on('close', () => heard.push('close'));

    await takeTurn();

    expect(heard).toEqual(['the listener that stops', 'close']);
    expect(orchestrator.state).toBe('closed');
  });

  it("writes a session event listener's failure as a console warning by its type, never by what its error quotes", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const session = await start();
      // A listener whose own error quotes the transcript it was handed.
      session.on('user_input_transcribed', ({ transcript }) => {
        throw new Error(`could not read ${transcript}`);
      });

      // Nothing listens for 'error': the warning names the event and the error's type, and nothing that was said.
      sttSession.emit('transcript', { text: 'Hello there', confidence: 0.9, words: [], isFinal: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(warn.mock.calls.map((args) => args.join(' '))).toEqual(['[voice-pipeline-orchestrator] a user_input_transcribed listener failed: Error']);

      // An 'error' listener gets the listener's own Error, the host's to read.
      const errors: Error[] = [];
      orchestrator.on('error', (error: Error) => errors.push(error));
      sttSession.emit('transcript', { text: 'Hello again', confidence: 0.9, words: [], isFinal: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(errors.map((error) => error.message)).toEqual(['could not read Hello again']);
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      warn.mockRestore();
    }
  });

  it("names a failed listener's error by a fixed label, though the listener set the error's name to what it was handed", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const session = await start();
      // A listener that names its error after the transcript, a built-in error type and a plain Error.
      session.on('user_input_transcribed', ({ transcript }) => {
        const error = transcript.startsWith('Hello') ? new TypeError('could not read it') : new Error('could not read it');
        error.name = transcript;
        throw error;
      });

      sttSession.emit('transcript', { text: 'Hello there', confidence: 0.9, words: [], isFinal: true });
      sttSession.emit('transcript', { text: 'Book a table', confidence: 0.9, words: [], isFinal: true });
      await vi.advanceTimersByTimeAsync(0);

      expect(warn.mock.calls.map((args) => args.join(' '))).toEqual([
        '[voice-pipeline-orchestrator] a user_input_transcribed listener failed: TypeError',
        '[voice-pipeline-orchestrator] a user_input_transcribed listener failed: Error',
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it("drops what a cut reply's agent stream yields after the next reply has started speaking", async () => {
    // An agent with no abort(): the cut reply's stream goes on until it ends by itself, as a slow tool call can hold it.
    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const replies = [
      (async function* () {
        await firstHeld;
        yield 'stale';
      })(),
      (async function* () {
        yield 'Booked.';
      })(),
    ];
    agentSession = { sendText: vi.fn(() => replies.shift()!) };
    const session = await start(createMockBargeinHandler({ type: 'cancel' }));
    const created: string[] = [];
    session.on('speech_created', ({ source }) => created.push(source));

    // The first reply has no word yet when the user's speech cuts it.
    await takeTurn();
    expect(orchestrator.state).toBe('speaking');
    sttSession.emit('speech_start');
    await vi.advanceTimersByTimeAsync(0);
    expect(orchestrator.state).toBe('listening');
    sttSession.emit('speech_end');

    // The next turn's reply speaks its word; then the cut reply's stream yields one.
    await takeTurn();
    expect(orchestrator.state).toBe('speaking');
    releaseFirst();
    await vi.advanceTimersByTimeAsync(0);

    // The cut reply's word reaches neither the TTS session nor the reply speaking, and does not end it early.
    expect(vi.mocked(ttsSession.pushTokens).mock.calls).toEqual([['Booked.']]);
    expect(ttsSession.flush).toHaveBeenCalledOnce();
    expect(created).toEqual(['reply']);
    ttsSession.emit('flush_complete');
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.sendControl).toHaveBeenLastCalledWith({ type: 'agent_done', text: 'Booked.', durationMs: 0 });
  });
});

// ============================================================================
// The floor until playout
// ============================================================================

describe('VoicePipelineOrchestrator: the floor until playout', () => {
  let transport: ReturnType<typeof createMockTransport>;
  let sttSession: ReturnType<typeof createMockSTTSession>;
  let ttsSession: ReturnType<typeof createMockTTSSession>;
  let endpoint: ReturnType<typeof createMockEndpoint>;
  let orchestrator: VoicePipelineOrchestrator;

  beforeEach(() => {
    vi.useFakeTimers();
    transport = createMockTransport();
    sttSession = createMockSTTSession();
    ttsSession = createMockTTSSession();
    endpoint = createMockEndpoint();
    orchestrator = new VoicePipelineOrchestrator(makeConfig());
  });

  /** Starts a session whose barge-in handler cancels the reply as soon as the user speaks over it. */
  async function start() {
    return orchestrator.startSession(transport, createMockAgentSession(), {
      streamingSTT: createMockSTT(sttSession),
      streamingTTS: createMockTTS(ttsSession),
      endpointDetector: endpoint,
      bargeinHandler: createMockBargeinHandler({ type: 'cancel' }),
    });
  }

  /** The user's turn completes, and the agent's reply, "Hello world", speaks. */
  async function reply(): Promise<void> {
    endpoint.emit('turn_complete', makeTurnComplete());
    await vi.advanceTimersByTimeAsync(0);
    expect(orchestrator.state).toBe('speaking');
  }

  /** A chunk of the reply's audio, `durationMs` long. */
  function chunk(durationMs: number): EncodedAudioChunk {
    return { ...makeAudioChunk(), durationMs };
  }

  it('holds the floor until the transport says the audio has played', async () => {
    const pending: Array<() => void> = [];
    const waitForPlayout = vi.fn((_signal?: AbortSignal) => new Promise<void>((resolve) => pending.push(resolve)));
    (transport as any).waitForPlayout = waitForPlayout;
    const session = await start();
    const log = recordSessionEvents(session);

    // The first reply's synthesis completes while its audio has not played: it holds the floor.
    await reply();
    ttsSession.emit('flush_complete');
    await vi.advanceTimersByTimeAsync(0);
    expect(orchestrator.state).toBe('speaking');
    expect(transport.sendControl).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'agent_done' }));

    // The user speaks over the rest of it: the cut ends the reply and the wait for its playout.
    sttSession.emit('speech_start');
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.sendControl).toHaveBeenCalledWith({ type: 'barge_in', action: { type: 'cancel' } });
    expect(waitForPlayout.mock.calls[0]![0]!.aborted).toBe(true);
    expect(log).toContain('item assistant interrupted Hello world|');
    expect(orchestrator.state).toBe('listening');

    // The next reply ends once the transport says its audio has played.
    sttSession.emit('speech_end');
    await reply();
    ttsSession.emit('flush_complete');
    await vi.advanceTimersByTimeAsync(0);
    expect(orchestrator.state).toBe('speaking');
    pending[1]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(orchestrator.state).toBe('listening');
    expect(log.slice(-2)).toEqual(['item assistant played Hello world|Hello world', 'agent speaking>listening']);
    expect(transport.sendControl).toHaveBeenLastCalledWith({ type: 'agent_done', text: 'Hello world', durationMs: 0 });
  });

  it("holds the floor for the sent audio's duration on a transport that cannot tell", async () => {
    await start();
    await reply();
    for (let i = 0; i < 3; i++) ttsSession.emit('audio', chunk(400));
    await vi.advanceTimersByTimeAsync(100);
    ttsSession.emit('flush_complete');

    // The three chunks play after one another from when they were sent: 1,200 ms of audio.
    await vi.advanceTimersByTimeAsync(1_099);
    expect(orchestrator.state).toBe('speaking');
    expect(transport.sendControl).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'agent_done' }));
    await vi.advanceTimersByTimeAsync(1);
    expect(orchestrator.state).toBe('listening');
    expect(transport.sendControl).toHaveBeenLastCalledWith({ type: 'agent_done', text: 'Hello world', durationMs: 1_200 });
  });

  it('waits at most maxPlayoutWaitMs, and ends a reply whose audio has played as its synthesis completes', async () => {
    orchestrator = new VoicePipelineOrchestrator(makeConfig({ maxPlayoutWaitMs: 500 }));
    await start();
    await reply();
    for (let i = 0; i < 3; i++) ttsSession.emit('audio', chunk(400));
    ttsSession.emit('flush_complete');
    await vi.advanceTimersByTimeAsync(499);
    expect(orchestrator.state).toBe('speaking');
    await vi.advanceTimersByTimeAsync(1);
    expect(orchestrator.state).toBe('listening');

    // A chunk that has played by the time the reply's synthesis completes holds nothing.
    await reply();
    ttsSession.emit('audio', chunk(100));
    await vi.advanceTimersByTimeAsync(100);
    ttsSession.emit('flush_complete');
    expect(orchestrator.state).toBe('listening');
  });

  it('ends a reply as its synthesis completes with a maxPlayoutWaitMs of zero', async () => {
    orchestrator = new VoicePipelineOrchestrator(makeConfig({ maxPlayoutWaitMs: 0 }));
    await start();
    await reply();
    ttsSession.emit('audio', chunk(400));
    ttsSession.emit('flush_complete');
    expect(orchestrator.state).toBe('listening');
  });

  it('takes speech over the rest of a reply whose synthesis completed as a barge-in, and the cut ends the wait', async () => {
    await start();
    await reply();
    ttsSession.emit('audio', chunk(2_000));
    ttsSession.emit('flush_complete');
    await vi.advanceTimersByTimeAsync(500);
    expect(orchestrator.state).toBe('speaking');

    sttSession.emit('speech_start');
    await vi.advanceTimersByTimeAsync(0);
    expect(ttsSession.cancel).toHaveBeenCalledOnce();
    expect(orchestrator.state).toBe('listening');
    // Nothing of the cut reply ends it again when its audio would have played.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(transport.sendControl).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'agent_done' }));
    expect(orchestrator.state).toBe('listening');
  });

  it("aborts the transport's playout wait when the session stops, and ends no reply after it", async () => {
    const waitForPlayout = vi.fn((_signal?: AbortSignal) => new Promise<void>(() => undefined));
    (transport as any).waitForPlayout = waitForPlayout;
    await start();
    await reply();
    ttsSession.emit('flush_complete');
    const signal = waitForPlayout.mock.calls[0]![0]!;
    expect(signal.aborted).toBe(false);

    await orchestrator.stopSession('done');
    expect(signal.aborted).toBe(true);
    expect(transport.sendControl).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'agent_done' }));
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([Number.NaN, -1, Number.POSITIVE_INFINITY])('refuses a maxPlayoutWaitMs of %s', (maxPlayoutWaitMs) => {
    expect(() => new VoicePipelineOrchestrator(makeConfig({ maxPlayoutWaitMs }))).toThrow(RangeError);
  });

  it('adds a reply whose playout wait failed to the conversation as interrupted, with none of it known heard', async () => {
    // A LiveKit track that stalls discards what it had not played, and its wait rejects with publisher drain timeout.
    (transport as any).waitForPlayout = vi.fn((_signal?: AbortSignal) => Promise.reject(new Error('publisher drain timeout')));
    const session = await start();
    const log = recordSessionEvents(session);

    await reply();
    ttsSession.emit('flush_complete');
    await vi.advanceTimersByTimeAsync(0);

    // The reply ends as before: agent_done goes out and the session listens again.
    expect(orchestrator.state).toBe('listening');
    expect(transport.sendControl).toHaveBeenLastCalledWith({ type: 'agent_done', text: 'Hello world', durationMs: 0 });
    expect(log.slice(-2)).toEqual(['item assistant interrupted Hello world|', 'agent speaking>listening']);
  });
});
