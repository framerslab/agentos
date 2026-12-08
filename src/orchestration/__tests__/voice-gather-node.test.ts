/**
 * @file voice-gather-node.test.ts
 * @description A `gather` voice node over a real `VoicePipelineOrchestrator` the test started, on fake STT, TTS and agent
 * sessions, with `VoiceTransportAdapter` given the started session and its orchestrator: a key the caller presses while
 * the menu's prompt plays cuts the prompt and routes the node's `choice:support` edge; a spoken answer after the prompt
 * is captured from the session, never reaches the agent, and routes the same way; a hangup mid-gather exits `hangup`
 * and leaves no listener behind. The gather's result reaches the next node as `scratch.gather`.
 */

import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { voiceNode } from '../builders/VoiceNodeBuilder.js';
import { VoiceNodeExecutor } from '../runtime/VoiceNodeExecutor.js';
import { VoiceTransportAdapter } from '../runtime/VoiceTransportAdapter.js';
import type { GraphState } from '../ir/types.js';
import { VoicePipelineOrchestrator } from '../../io/voice-pipeline/VoicePipelineOrchestrator.js';
import { HeuristicEndpointDetector } from '../../io/voice-pipeline/HeuristicEndpointDetector.js';
import { HardCutBargeinHandler } from '../../io/voice-pipeline/HardCutBargeinHandler.js';
import type { IStreamTransport, PipelineState, StreamingSTTSession, StreamingTTSSession, VoiceSessionEventMap } from '../../io/voice-pipeline/types.js';

/**
 * A session started as a host starts one: a real orchestrator over fake parts. With `prompts: 'play'` the TTS session
 * reports each prompt synthesized as it is flushed, so a prompt plays to its end; with `'hold'` a prompt keeps playing
 * until it is cut.
 */
async function startedCall(prompts: 'play' | 'hold') {
  const transport: IStreamTransport = Object.assign(new EventEmitter(), {
    id: 'transport-1',
    state: 'open' as const,
    sendAudio: async () => undefined,
    sendControl: async () => undefined,
    close: () => undefined,
  });
  const stt: StreamingSTTSession = Object.assign(new EventEmitter(), {
    pushAudio: () => undefined,
    flush: async () => undefined,
    close: () => undefined,
  });
  const tts: StreamingTTSSession = Object.assign(new EventEmitter(), {
    pushTokens: () => undefined,
    flush: async () => {
      if (prompts === 'play') setImmediate(() => tts.emit('flush_complete'));
    },
    cancel: vi.fn(),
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
  const userItems: string[] = [];
  session.on('conversation_item_added', ({ item }: VoiceSessionEventMap['conversation_item_added']) => {
    if (item.role === 'user') userItems.push(item.text);
  });
  const state: Partial<GraphState> = { scratch: {} };
  const adapter = new VoiceTransportAdapter({}, transport, () => undefined, { session, orchestrator });
  await adapter.init(state);
  /** Runs `then` once, on the session's next move to `to`. */
  const onNext = (to: PipelineState, then: () => void): void => {
    const listener = ({ to: next }: { to: PipelineState }): void => {
      if (next !== to) return;
      orchestrator.off('state_changed', listener);
      setImmediate(then);
    };
    orchestrator.on('state_changed', listener);
  };
  return { transport, stt, tts, sendText, orchestrator, session, state, adapter, userItems, onNext };
}

/** The menu: sales on 1 or "sales", support on 2 or "support" or "help". */
const menu = () =>
  voiceNode('menu', { mode: 'gather' })
    .gather({
      prompt: 'For sales, press 1 or say sales. For support, press 2 or say support.',
      choices: { sales: { digits: '1', keywords: ['sales'] }, support: { digits: '2', keywords: ['support', 'help'] } },
      numDigits: 1,
    })
    .on('choice:sales', 'sales')
    .on('choice:support', 'support')
    .on('max-tries', 'operator')
    .on('hangup', 'end')
    .build();

describe('a gather node on a started session', () => {
  it('cuts the prompt on a key and routes choice:support, with the result in scratch.gather', async () => {
    const call = await startedCall('hold');
    // The caller presses 2 while the prompt plays.
    call.onNext('speaking', () => call.transport.emit('dtmf', { digit: '2', source: 'stream' }));
    try {
      const result = await new VoiceNodeExecutor(() => undefined).execute(menu(), call.state);
      expect(result.success).toBe(true);
      expect(result.routeTarget).toBe('support');
      expect(result.output).toEqual({ exitReason: 'choice:support', tries: 1, input: 'dtmf', choiceId: 'support' });
      expect(result.scratchUpdate).toEqual({
        gather: { exit: 'choice:support', input: 'dtmf', digits: '2', choiceId: 'support', matchedBy: 'digits', tries: 1 },
      });
      // The prompt was cut before the node ended: the session listens again, with its turns given back.
      expect(call.tts.cancel).toHaveBeenCalled();
      expect(call.orchestrator.state).toBe('listening');
      expect(() => call.session.captureTurns!(() => undefined).release()).not.toThrow();
      expect(call.sendText).not.toHaveBeenCalled();
    } finally {
      await call.adapter.dispose();
    }
  }, 15_000);

  it('captures a spoken answer after the prompt, keeps it from the agent and routes choice:support', async () => {
    const call = await startedCall('play');
    // Once the prompt has played, the caller says what they need.
    call.onNext('speaking', () =>
      call.onNext('listening', () => {
        call.stt.emit('speech_start');
        call.stt.emit('transcript', { text: 'I need help.', confidence: 0.93, words: [], isFinal: true });
        call.stt.emit('speech_end');
      })
    );
    try {
      const result = await new VoiceNodeExecutor(() => undefined).execute(menu(), call.state);
      expect(result.routeTarget).toBe('support');
      expect(result.scratchUpdate).toEqual({
        gather: { exit: 'choice:support', input: 'speech', transcript: 'I need help.', choiceId: 'support', matchedBy: 'keywords', tries: 1 },
      });
      expect(call.sendText).not.toHaveBeenCalled();
      expect(call.userItems).toEqual([]);
    } finally {
      await call.adapter.dispose();
    }
  }, 15_000);

  it('exits hangup when the call ends mid-gather, and leaves no listener behind', async () => {
    const call = await startedCall('play');
    const names = ['dtmf', 'close', 'disconnected'];
    const counts = () => names.map((name) => `${name} ${call.transport.listenerCount(name)}`).concat(`user_state_changed ${call.session.listenerCount('user_state_changed')}`);
    const before = counts();
    call.onNext('speaking', () => call.onNext('listening', () => call.transport.emit('disconnected')));
    try {
      const result = await new VoiceNodeExecutor(() => undefined).execute(menu(), call.state);
      expect(result.output).toEqual({ exitReason: 'hangup', tries: 1, input: 'none' });
      expect(result.routeTarget).toBe('end');
      expect(counts()).toEqual(before);
      expect(call.sendText).not.toHaveBeenCalled();
    } finally {
      await call.adapter.dispose();
    }
  }, 15_000);
});
