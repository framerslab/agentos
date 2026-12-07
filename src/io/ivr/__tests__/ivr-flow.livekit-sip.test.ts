/**
 * An IVR flow over a LiveKit SIP caller: one compiled graph (a `welcome` gather routing to `sales`, `support`,
 * `operator` and `goodbye` nodes) run by `runIvrFlow` on a real `VoicePipelineOrchestrator` session, whose
 * `LiveKitStreamTransport` runs on the testing entry's `FakeSipRoom`. The caller's keys come through the room's
 * `dtmfReceived`, the prompts play on the agent's track, and speech comes from a fake STT session. Five calls: a key
 * pressed while the prompt is still queued on the track cuts it and routes `choice:support`; "I need help." after the
 * prompt routes the same way and never reaches the agent; three wrong keys exit `max-tries` after two invalid prompts;
 * silence exits `max-tries` after two no-input prompts; and a hangup mid-gather exits `hangup`, leaving no key listener.
 * A gather node with a `timeout` is aborted at it, and the flow hands the graph the input it is given, `null` included.
 */
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { AgentGraph } from '../../../orchestration/builders/AgentGraph.js';
import { routerNode } from '../../../orchestration/builders/nodes.js';
import { voiceNode } from '../../../orchestration/builders/VoiceNodeBuilder.js';
import { END, START } from '../../../orchestration/ir/types.js';
import type { GraphEvent } from '../../../orchestration/events/GraphEvent.js';
import { FakeSipRoom } from '../../channels/telephony/testing/index.js';
import { HardCutBargeinHandler } from '../../voice-pipeline/HardCutBargeinHandler.js';
import { HeuristicEndpointDetector } from '../../voice-pipeline/HeuristicEndpointDetector.js';
import { LiveKitStreamTransport } from '../../voice-pipeline/LiveKitStreamTransport.js';
import { VoicePipelineOrchestrator } from '../../voice-pipeline/VoicePipelineOrchestrator.js';
import type { PipelineState, StreamingSTTSession, StreamingTTSSession } from '../../voice-pipeline/types.js';
import { runIvrFlow } from '../runIvrFlow.js';

const PROMPT = 'For sales, press 1 or say sales. For support, press 2 or say support.';
const NO_INPUT = 'Sorry, I did not hear you. For sales, press 1. For support, press 2.';
const INVALID = 'Sorry, that is not an option. For sales, press 1. For support, press 2.';

/** The menu as one compiled graph. */
function menuFlow() {
  const line = (id: string, speakText: string) => voiceNode(id, { mode: 'speak-only', speakText }).build();
  return new AgentGraph({ input: z.object({}), scratch: z.object({}), artifacts: z.object({}) })
    .addNode(
      'welcome',
      voiceNode('welcome', { mode: 'gather' })
        .gather({
          prompt: PROMPT,
          noInputPrompt: NO_INPUT,
          invalidPrompt: INVALID,
          choices: { sales: { digits: '1', keywords: ['sales'] }, support: { digits: '2', keywords: ['support', 'help'] } },
          numDigits: 1,
          firstInputTimeoutMs: 200,
        })
        .on('choice:sales', 'sales')
        .on('choice:support', 'support')
        .on('max-tries', 'operator')
        .on('hangup', 'goodbye')
        .build()
    )
    .addNode('sales', line('sales', 'Connecting you to sales.'))
    .addNode('support', line('support', 'Connecting you to support.'))
    .addNode('operator', line('operator', 'Connecting you to an operator.'))
    .addNode('goodbye', line('goodbye', 'Goodbye.'))
    .addEdge(START, 'welcome')
    .addEdge('welcome', 'sales')
    .addEdge('welcome', 'support')
    .addEdge('welcome', 'operator')
    .addEdge('welcome', 'goodbye')
    .addEdge('sales', END)
    .addEdge('support', END)
    .addEdge('operator', END)
    .addEdge('goodbye', END)
    .compile()
    .toIR();
}

/**
 * A LiveKit SIP call: a fake room with a phone caller, a speaking LiveKit transport on it, and a session a host started
 * on that transport over fake STT, TTS and agent parts. The TTS session sends 20 ms of 48 kHz audio for each text it
 * is flushed with, and records the text.
 */
async function sipCall(playout: 'instant' | 'manual' = 'instant') {
  const fake = new FakeSipRoom({ playout });
  const transport = new LiveKitStreamTransport({
    room: fake.room,
    rtc: fake.rtc,
    participant: 'first',
    sampleRate: 16_000,
    publisher: { sampleRate: 48_000, maxBytes: 256_000, maxDurationMs: 2_000, receiptTimeoutMs: 1_000 },
  });
  const stt: StreamingSTTSession = Object.assign(new EventEmitter(), {
    pushAudio: () => undefined,
    flush: async () => undefined,
    close: () => undefined,
  });
  const spoken: string[] = [];
  let tokens = '';
  const tts: StreamingTTSSession = Object.assign(new EventEmitter(), {
    pushTokens: (text: string) => {
      tokens += text;
    },
    flush: async () => {
      const text = tokens;
      tokens = '';
      if (!text) return;
      spoken.push(text);
      setImmediate(() => {
        tts.emit('audio', { audio: Buffer.alloc(960 * 2), format: 'pcm', container: 'raw', sampleRate: 48_000, durationMs: 20, text });
        tts.emit('flush_complete');
      });
    },
    cancel: vi.fn(() => {
      tokens = '';
    }),
    close: () => undefined,
  });
  const sendText = vi.fn(async function* () {
    yield 'How can I help?';
  });
  const orchestrator = new VoicePipelineOrchestrator({ stt: 'fake-stt', tts: 'fake-tts' });
  const session = await orchestrator.startSession(
    transport,
    { sendText },
    {
      streamingSTT: { providerId: 'fake-stt', isStreaming: true, startSession: async () => stt },
      streamingTTS: { providerId: 'fake-tts', startSession: async () => tts },
      endpointDetector: new HeuristicEndpointDetector(),
      bargeinHandler: new HardCutBargeinHandler(),
    }
  );
  /**
   * Calls `then` each time the session listens again after speaking, after each prompt has played or was cut, for the
   * first `times` prompts.
   */
  const afterEachPrompt = (then: () => void, times: number): void => {
    let spoke = false;
    let left = times;
    orchestrator.on('state_changed', ({ to }: { to: PipelineState }) => {
      if (to === 'speaking') spoke = true;
      else if (to === 'listening' && spoke && left > 0) {
        spoke = false;
        left -= 1;
        setImmediate(then);
      }
    });
  };
  const events: GraphEvent[] = [];
  const exitOf = (nodeId: string) => (events.find((event) => event.type === 'node_end' && event.nodeId === nodeId) as { output?: unknown } | undefined)?.output;
  return { fake, transport, stt, tts, spoken, sendText, orchestrator, session, afterEachPrompt, events, exitOf };
}

/** The samples in a list of the fake room's frames. */
const samplesOf = (frames: readonly { samples: number }[]): number => frames.reduce((sum, frame) => sum + frame.samples, 0);

describe('an IVR flow over a LiveKit SIP caller', () => {
  it('cuts the prompt still queued on the track when the caller presses 2, and routes choice:support', async () => {
    const call = await sipCall('manual');
    // The caller presses 2 once the prompt's audio waits on the agent's track; the support line that follows is played out.
    const pressed = vi
      .waitFor(() => expect(call.fake.pending.length).toBeGreaterThan(0), { timeout: 5_000 })
      .then(() => call.fake.pressKey('2'))
      .then(() => vi.waitFor(() => expect(call.fake.pending.length).toBeGreaterThan(0), { timeout: 5_000 }))
      .then(() => call.fake.playOut());
    try {
      const result = await runIvrFlow(call.session, menuFlow(), { orchestrator: call.orchestrator, onEvent: (event) => call.events.push(event) });
      await pressed;
      expect(result.path).toEqual(['welcome', 'support']);
      expect(call.exitOf('welcome')).toEqual({ exitReason: 'choice:support', tries: 1, input: 'dtmf', choiceId: 'support' });
      // The prompt was cleared off the track unheard: the caller heard the support line's 20 ms alone.
      expect(call.fake.clears).toBeGreaterThanOrEqual(1);
      expect(samplesOf(call.fake.heard)).toBe(960);
      expect(call.spoken).toEqual([PROMPT, 'Connecting you to support.']);
      expect(call.sendText).not.toHaveBeenCalled();
    } finally {
      await call.orchestrator.stopSession();
    }
  }, 15_000);

  it('takes "I need help." after the prompt, keeps it from the agent and routes choice:support', async () => {
    const call = await sipCall();
    call.afterEachPrompt(() => {
      call.stt.emit('speech_start');
      call.stt.emit('transcript', { text: 'I need help.', confidence: 0.93, words: [], isFinal: true });
      call.stt.emit('speech_end');
    }, 1);
    try {
      const result = await runIvrFlow(call.session, menuFlow(), { orchestrator: call.orchestrator, onEvent: (event) => call.events.push(event) });
      expect(result.path).toEqual(['welcome', 'support']);
      expect(call.exitOf('welcome')).toEqual({ exitReason: 'choice:support', tries: 1, input: 'speech', choiceId: 'support' });
      // The prompt played out on the agent's track to the caller.
      expect(samplesOf(call.fake.heard)).toBeGreaterThan(0);
      expect(call.sendText).not.toHaveBeenCalled();
    } finally {
      await call.orchestrator.stopSession();
    }
  }, 15_000);

  it('exits max-tries after two invalid prompts when the caller presses 9 three times', async () => {
    const call = await sipCall();
    call.afterEachPrompt(() => call.fake.pressKey('9'), 3);
    try {
      const result = await runIvrFlow(call.session, menuFlow(), { orchestrator: call.orchestrator, onEvent: (event) => call.events.push(event) });
      expect(result.path).toEqual(['welcome', 'operator']);
      expect(call.exitOf('welcome')).toEqual({ exitReason: 'max-tries', tries: 3, input: 'none' });
      expect(call.spoken.slice(0, 3)).toEqual([PROMPT, INVALID, INVALID]);
      expect(call.sendText).not.toHaveBeenCalled();
    } finally {
      await call.orchestrator.stopSession();
    }
  }, 15_000);

  it('exits max-tries after two no-input prompts when the caller stays silent', async () => {
    const call = await sipCall();
    try {
      const result = await runIvrFlow(call.session, menuFlow(), { orchestrator: call.orchestrator, onEvent: (event) => call.events.push(event) });
      expect(result.path).toEqual(['welcome', 'operator']);
      expect(call.exitOf('welcome')).toEqual({ exitReason: 'max-tries', tries: 3, input: 'none' });
      expect(call.spoken.slice(0, 3)).toEqual([PROMPT, NO_INPUT, NO_INPUT]);
    } finally {
      await call.orchestrator.stopSession();
    }
  }, 15_000);

  it('exits hangup when the caller hangs up mid-gather, and leaves no key listener on the transport', async () => {
    const call = await sipCall();
    const keyListeners = call.transport.listenerCount('dtmf');
    call.afterEachPrompt(() => call.fake.hangup(), 1);
    try {
      const result = await runIvrFlow(call.session, menuFlow(), { orchestrator: call.orchestrator, onEvent: (event) => call.events.push(event) });
      expect(result.path).toEqual(['welcome', 'goodbye']);
      expect(call.exitOf('welcome')).toEqual({ exitReason: 'hangup', tries: 1, input: 'none' });
      expect(call.transport.listenerCount('dtmf')).toBe(keyListeners);
      expect(call.sendText).not.toHaveBeenCalled();
    } finally {
      await call.orchestrator.stopSession();
    }
  }, 15_000);

  it('aborts a gather node at its timeout: the flow exits error with node_timeout, and the gather gives the turns back', async () => {
    const call = await sipCall();
    const welcome = voiceNode('welcome', { mode: 'gather' })
      .gather({ prompt: PROMPT, choices: { sales: { digits: '1', keywords: ['sales'] } }, numDigits: 1, firstInputTimeoutMs: 10_000, maxTries: 1 })
      .build();
    const graph = new AgentGraph({ input: z.object({}), scratch: z.object({}), artifacts: z.object({}) })
      .addNode('welcome', { ...welcome, timeout: 300 })
      .addEdge(START, 'welcome')
      .addEdge('welcome', END)
      .compile()
      .toIR();
    try {
      const started = Date.now();
      const result = await runIvrFlow(call.session, graph, { orchestrator: call.orchestrator, onEvent: (event) => call.events.push(event) });
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(result).toEqual({ exit: 'error', path: ['welcome'] });
      expect(call.events).toContainEqual({ type: 'node_timeout', nodeId: 'welcome', timeoutMs: 300 });
      // The gather released the session's turns as it stopped: another owner can take them.
      call.session.captureTurns!(vi.fn()).release();
      expect(call.sendText).not.toHaveBeenCalled();
    } finally {
      await call.orchestrator.stopSession();
    }
  }, 15_000);

  it('hands the graph a null input as it is given, and {} when none is given', async () => {
    const call = await sipCall();
    const seen: unknown[] = [];
    const graph = () =>
      new AgentGraph({ input: z.null(), scratch: z.object({}), artifacts: z.object({}) })
        .addNode(
          'check',
          routerNode((state: { input: unknown }) => {
            seen.push(state.input);
            return END;
          })
        )
        .addEdge(START, 'check')
        .addEdge('check', END)
        .compile()
        .toIR();
    try {
      await runIvrFlow(call.session, graph(), { orchestrator: call.orchestrator, input: null });
      await runIvrFlow(call.session, graph(), { orchestrator: call.orchestrator });
      expect(seen).toEqual([null, {}]);
    } finally {
      await call.orchestrator.stopSession();
    }
  });
});
