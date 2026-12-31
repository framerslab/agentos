/**
 * @file voice-node-executor.test.ts
 * @description Unit tests for {@link VoiceNodeExecutor}.
 *
 * Covers the following execution paths:
 *
 * 1. **Normal turn completion** -- exits on `turns-exhausted` when `maxTurns` is reached.
 * 2. **Route resolution** -- maps exitReason to `routeTarget` via node edges.
 * 3. **Hangup detection** -- transport `close` event triggers `hangup` exit.
 * 4. **Keyword detection** -- `final_transcript` containing an exit keyword resolves the node.
 * 5. **Missing transport** -- returns `{ success: false }` with a descriptive error.
 * 6. **Checkpoint storage** -- `scratchUpdate` contains the voice node checkpoint.
 * 7. **Event emission** -- `voice_session` started and ended events are emitted.
 * 8. **Checkpoint restore** -- `initialTurnCount` resumes from a persisted value.
 * 9. **Non-voice node rejection** -- returns error for nodes with wrong executor type.
 * 10. **Disconnected event** -- `disconnected` (alternative to `close`) triggers hangup.
 * 11. **A started session** -- `scratch.voiceSession`'s own events: a final `user_input_transcribed`
 *     is a transcript and a keyword, a user item of `conversation_item_added` is a turn, and the
 *     session's `close` is a hangup; its transport stands in for `voiceTransport`.
 * 12. **Release** -- twenty runs of one node on one session and one transport, on a started session
 *     or on relayed events, leave every listener count as it was, no timer and no abort listener.
 *
 * All tests use plain `EventEmitter` instances as transport/session mocks -- no real
 * audio hardware, STT, or TTS provider is needed.
 */

import { describe, it, expect, vi } from 'vitest';
import { EventEmitter, getEventListeners } from 'events';
import { VoiceNodeExecutor } from '../runtime/VoiceNodeExecutor.js';
import type { GraphNode, GraphState } from '../ir/types.js';

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

/**
 * Builds a minimal voice `GraphNode` with the given config overrides and edge map.
 *
 * The returned node has `type: 'voice'` and all mandatory fields set to
 * voice-compatible defaults (`react_bounded`, `external`, `before`).
 *
 * @param config - Partial `VoiceNodeConfig` merged onto defaults.
 * @param edges  - Maps exit reason strings to target node ids.
 * @returns A `GraphNode` suitable for `VoiceNodeExecutor.execute()`.
 */
function createVoiceNode(
  config: Record<string, unknown> = {},
  edges: Record<string, string> = {},
): GraphNode {
  return {
    id: 'voice-1',
    type: 'voice',
    executorConfig: { type: 'voice', voiceConfig: { mode: 'conversation', ...config } },
    executionMode: 'react_bounded',
    effectClass: 'external',
    checkpoint: 'before',
    edges,
  } as any;
}

/**
 * Creates a partial `GraphState` with a voice transport and session wired up.
 *
 * The transport has a `_voiceSession` property pointing to a plain `EventEmitter`
 * so tests can simulate session events (final_transcript, turn_complete, etc.)
 * without a real voice pipeline.
 *
 * @param overrides - Extra fields merged into `scratch`. Used to inject
 *                    checkpoint data for restore tests.
 * @returns A partial `GraphState` ready for `VoiceNodeExecutor.execute()`.
 */
function createState(overrides: Record<string, unknown> = {}): Partial<GraphState> {
  const session = new EventEmitter();
  const transport = new EventEmitter();
  (transport as any)._voiceSession = session;
  return {
    scratch: { voiceTransport: transport, ...overrides },
  } as any;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('VoiceNodeExecutor', () => {
  it('returns success with transcript on normal turn completion', async () => {
    const events: any[] = [];
    const executor = new VoiceNodeExecutor((e) => events.push(e));
    const node = createVoiceNode({ maxTurns: 1 }, { 'turns-exhausted': 'next' });
    const state = createState();

    // Simulate a turn completing after a short delay so the executor has
    // time to wire up its event listeners before the events fire.
    const transport = (state.scratch as any).voiceTransport;
    const session = transport._voiceSession;
    setTimeout(() => {
      session.emit('final_transcript', { text: 'Hello', speaker: 'user', confidence: 0.9 });
      session.emit('turn_complete', { transcript: 'Hello', reason: 'punctuation' });
    }, 10);

    const result = await executor.execute(node, state);
    expect(result.success).toBe(true);
    expect(result.routeTarget).toBe('next');
    expect((result.output as any).exitReason).toBe('turns-exhausted');
  });

  it('resolves routeTarget from node edges based on exitReason', async () => {
    const executor = new VoiceNodeExecutor(vi.fn());
    const node = createVoiceNode(
      { maxTurns: 1 },
      { 'turns-exhausted': 'summarize', 'hangup': 'end' },
    );
    const state = createState();
    const session = ((state.scratch as any).voiceTransport)._voiceSession;
    setTimeout(() => session.emit('turn_complete', { transcript: 'Done', reason: 'silence' }), 10);

    const result = await executor.execute(node, state);
    // The exitReason 'turns-exhausted' should map to 'summarize' in the edge map.
    expect(result.routeTarget).toBe('summarize');
  });

  it('exits on hangup when transport disconnects', async () => {
    const executor = new VoiceNodeExecutor(vi.fn());
    const node = createVoiceNode({}, { hangup: 'end' });
    const state = createState();
    const transport = (state.scratch as any).voiceTransport;
    // Simulate transport closing (e.g. WebSocket close).
    setTimeout(() => transport.emit('close'), 10);

    const result = await executor.execute(node, state);
    expect(result.success).toBe(true);
    expect((result.output as any).exitReason).toBe('hangup');
    expect(result.routeTarget).toBe('end');
  });

  it('exits on keyword detection', async () => {
    const executor = new VoiceNodeExecutor(vi.fn());
    const node = createVoiceNode(
      { exitOn: 'keyword', exitKeywords: ['goodbye'] },
      { 'keyword:goodbye': 'farewell' },
    );
    const state = createState();
    const session = ((state.scratch as any).voiceTransport)._voiceSession;
    // The keyword 'goodbye' is embedded in a longer utterance to verify
    // substring matching works correctly.
    setTimeout(() => {
      session.emit('final_transcript', { text: 'Okay goodbye then', confidence: 0.9 });
    }, 10);

    const result = await executor.execute(node, state);
    expect((result.output as any).exitReason).toBe('keyword:goodbye');
  });

  it('returns error when no transport in state', async () => {
    const executor = new VoiceNodeExecutor(vi.fn());
    const node = createVoiceNode();
    // Pass a state with scratch but no voiceTransport to trigger the guard.
    const result = await executor.execute(node, { scratch: {} } as any);
    expect(result.success).toBe(false);
    expect(result.error).toContain('voiceTransport');
  });

  it('stores checkpoint in scratchUpdate', async () => {
    const executor = new VoiceNodeExecutor(vi.fn());
    const node = createVoiceNode({ maxTurns: 1 });
    const state = createState();
    // Only a checkpoint stored directly on scratch can supply the starting turn.
    Object.setPrototypeOf(state.scratch as object, { [node.id]: { turnIndex: 5 } });
    const session = ((state.scratch as any).voiceTransport)._voiceSession;
    setTimeout(() => session.emit('turn_complete', { transcript: 'Hi', reason: 'silence' }), 10);

    const result = await executor.execute(node, state);
    // The checkpoint is keyed by the node id in scratchUpdate.
    expect(result.scratchUpdate).toBeDefined();
    expect((result.scratchUpdate as any)['voice-1']).toBeDefined();
    expect((result.scratchUpdate as any)['voice-1'].turnIndex).toBe(1);
  });

  it('emits voice_session started and ended events', async () => {
    const events: any[] = [];
    const executor = new VoiceNodeExecutor((e) => events.push(e));
    const node = createVoiceNode({ maxTurns: 1 });
    const state = createState();
    const session = ((state.scratch as any).voiceTransport)._voiceSession;
    setTimeout(() => session.emit('turn_complete', { transcript: 'X', reason: 'silence' }), 10);

    await executor.execute(node, state);
    // Filter to voice_session events only.
    const sessionEvents = events.filter((e) => e.type === 'voice_session');
    expect(sessionEvents).toHaveLength(2);
    expect(sessionEvents[0].action).toBe('started');
    expect(sessionEvents[1].action).toBe('ended');
  });

  it('restores from checkpoint with initial turn count', async () => {
    const executor = new VoiceNodeExecutor(vi.fn());
    // maxTurns is 6, checkpoint has 5 turns already completed.
    // One more turn should exhaust the limit.
    const node = createVoiceNode({ maxTurns: 6 });
    const state = createState({
      'voice-1': {
        turnIndex: 5,
        transcript: [{ speaker: 'user', text: 'Previous', timestamp: 0 }],
      },
    });
    const session = ((state.scratch as any).voiceTransport)._voiceSession;
    setTimeout(() => session.emit('turn_complete', { transcript: 'Last turn', reason: 'silence' }), 10);

    const result = await executor.execute(node, state);
    // 5 (restored) + 1 (new) = 6 -> exits on turns-exhausted.
    expect((result.output as any).turns).toBe(6);
  });

  it('returns error for non-voice node', async () => {
    const executor = new VoiceNodeExecutor(vi.fn());
    const node: GraphNode = {
      id: 'tool-1',
      type: 'tool',
      executorConfig: { type: 'tool', toolName: 'test' },
      executionMode: 'single_turn',
      effectClass: 'external',
      checkpoint: 'none',
    };
    // A non-voice node should be rejected immediately.
    const result = await executor.execute(node, {} as any);
    expect(result.success).toBe(false);
    expect(result.error).toContain('non-voice');
  });

  it('exits on transport disconnected event (alternative to close)', async () => {
    const executor = new VoiceNodeExecutor(vi.fn());
    const node = createVoiceNode({}, { hangup: 'end' });
    const state = createState();
    const transport = (state.scratch as any).voiceTransport;
    // Telephony transports emit 'disconnected' instead of 'close'.
    setTimeout(() => transport.emit('disconnected'), 10);

    const result = await executor.execute(node, state);
    expect(result.success).toBe(true);
    expect((result.output as any).exitReason).toBe('hangup');
    expect(result.routeTarget).toBe('end');
  });
});

// ---------------------------------------------------------------------------
// A started session, and what a settled node leaves behind
// ---------------------------------------------------------------------------

/** A started `VoicePipelineSession` as a node meets it: an emitter with its id, its transport and `close()`. */
function startedSession() {
  const transport = new EventEmitter();
  const session = Object.assign(new EventEmitter(), {
    sessionId: 'session-1',
    state: 'listening',
    transport,
    close: async () => undefined,
  });
  return { session, transport };
}

describe('VoiceNodeExecutor on a started session', () => {
  it("reads scratch.voiceSession's own events: its final transcripts and its user items, and needs no voiceTransport", async () => {
    const events: any[] = [];
    const executor = new VoiceNodeExecutor((e) => events.push(e));
    const node = createVoiceNode({ maxTurns: 1 }, { 'turns-exhausted': 'next' });
    const { session } = startedSession();
    const state = { scratch: { voiceSession: session } } as any;

    const run = executor.execute(node, state);
    session.emit('user_input_transcribed', { transcript: 'Book a table.', isFinal: true, speakerId: 'Speaker_1', createdAt: 1 });
    // An agent reply is no turn of the user's; the user's item is.
    session.emit('conversation_item_added', { item: { role: 'assistant', text: 'Hello.', playedText: 'Hello.', interrupted: false }, createdAt: 2 });
    session.emit('conversation_item_added', { item: { role: 'user', text: 'Book a table.', source: 'speech', endpointReason: 'punctuation' }, createdAt: 3 });
    const result = await run;

    expect(result.success).toBe(true);
    expect(result.routeTarget).toBe('next');
    expect(result.output).toMatchObject({
      exitReason: 'turns-exhausted',
      turns: 1,
      lastSpeaker: 'Speaker_1',
      transcript: [{ speaker: 'Speaker_1', text: 'Book a table.' }],
    });
    expect(events).toContainEqual({ type: 'voice_turn_complete', nodeId: 'voice-1', transcript: 'Book a table.', turnIndex: 1, endpointReason: 'punctuation', speakers: ['Speaker_1'] });
  });

  it("exits on a keyword in a started session's final transcript, and on the session's close", async () => {
    const executor = new VoiceNodeExecutor(vi.fn());
    const keyword = createVoiceNode({ exitOn: 'keyword', exitKeywords: ['goodbye'] }, { 'keyword:goodbye': 'farewell' });
    const hangup = createVoiceNode({}, { hangup: 'end' });
    const { session, transport } = startedSession();
    const state = { scratch: { voiceSession: session, voiceTransport: transport } } as any;

    const said = executor.execute(keyword, state);
    // An interim that holds the keyword is no exit: only a final is.
    session.emit('user_input_transcribed', { transcript: 'okay goodbye', isFinal: false, createdAt: 1 });
    session.emit('user_input_transcribed', { transcript: 'Okay, goodbye then.', isFinal: true, createdAt: 2 });
    expect((await said).routeTarget).toBe('farewell');

    const closed = executor.execute(hangup, state);
    session.emit('close', { reason: 'transport_closed', createdAt: 3 });
    const result = await closed;
    expect((result.output as any).exitReason).toBe('hangup');
    expect(result.routeTarget).toBe('end');
  });

  it('keeps every listener count and leaves no timer after twenty runs of one node on one transport', async () => {
    vi.useFakeTimers();
    try {
      const executor = new VoiceNodeExecutor(vi.fn());
      const node = createVoiceNode({ maxTurns: 1, exitOn: 'silence-timeout' }, { 'turns-exhausted': 'next' });
      const { session, transport } = startedSession();
      const parent = new AbortController();
      const state = { scratch: { voiceSession: session, voiceTransport: transport, abortSignal: parent.signal } } as any;
      const names = ['close', 'disconnected', 'user_input_transcribed', 'conversation_item_added', 'user_state_changed', 'barge_in', 'speech_start', 'turn_complete', 'final_transcript', 'interim_transcript'];
      const counts = () => names.map((name) => `${name} ${session.listenerCount(name)} ${transport.listenerCount(name)}`);
      const before = counts();

      for (let run = 0; run < 20; run++) {
        const result = executor.execute(node, state);
        session.emit('user_state_changed', { oldState: 'listening', newState: 'speaking', createdAt: run });
        session.emit('user_input_transcribed', { transcript: 'Book a table.', isFinal: true, createdAt: run });
        session.emit('conversation_item_added', { item: { role: 'user', text: 'Book a table.', source: 'speech' }, createdAt: run });
        expect((await result).routeTarget).toBe('next');
        expect(counts()).toEqual(before);
        expect(vi.getTimerCount()).toBe(0);
        expect(getEventListeners(parent.signal, 'abort')).toHaveLength(0);
      }
    } finally {
      vi.useRealTimers();
    }
  }, 10_000);

  it('keeps every listener count after twenty runs on relayed events, and exits on silence with no timer left', async () => {
    vi.useFakeTimers();
    try {
      const executor = new VoiceNodeExecutor(vi.fn());
      const node = createVoiceNode({ maxTurns: 1, exitOn: 'silence-timeout' }, { 'turns-exhausted': 'next', 'silence-timeout': 'quiet' });
      const state = createState();
      const transport = (state.scratch as any).voiceTransport as EventEmitter;
      const session = (transport as any)._voiceSession as EventEmitter;
      const names = ['close', 'disconnected', 'speech_start', 'turn_complete', 'final_transcript', 'interim_transcript', 'barge_in'];
      const counts = () => names.map((name) => `${name} ${session.listenerCount(name)} ${transport.listenerCount(name)}`);
      const before = counts();

      for (let run = 0; run < 20; run++) {
        const result = executor.execute(node, state);
        session.emit('speech_start');
        session.emit('turn_complete', { transcript: 'Book a table.', reason: 'punctuation' });
        expect((await result).routeTarget).toBe('next');
        expect(counts()).toEqual(before);
        expect(vi.getTimerCount()).toBe(0);
      }

      // Thirty seconds without speech end the node, and its timer goes with it.
      const quiet = executor.execute(node, state);
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await quiet).routeTarget).toBe('quiet');
      expect(counts()).toEqual(before);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------------
// A node that starts after the call has ended
// ---------------------------------------------------------------------------

/**
 * What `run` settles with, or `'still waiting'` when it has not settled within 100 ms: a node that waits for an event
 * that fired before it started never settles.
 */
async function settledSoon<T>(run: Promise<T>): Promise<T | 'still waiting'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waiting = new Promise<'still waiting'>((resolve) => {
    timer = setTimeout(() => resolve('still waiting'), 100);
  });
  try {
    return await Promise.race([run, waiting]);
  } finally {
    clearTimeout(timer);
  }
}

describe('VoiceNodeExecutor when the call ended before the node started', () => {
  it('hangs up at once on a started session that has closed, and leaves no listener behind', async () => {
    const executor = new VoiceNodeExecutor(vi.fn());
    const node = createVoiceNode({ maxTurns: 1 }, { hangup: 'end' });
    const { session, transport } = startedSession();
    session.state = 'closed';
    const state = { scratch: { voiceSession: session } } as any;

    const result = await settledSoon(executor.execute(node, state));

    expect(result).toMatchObject({ success: true, routeTarget: 'end', output: { exitReason: 'hangup' } });
    expect(session.eventNames()).toEqual([]);
    expect(transport.eventNames()).toEqual([]);
  });

  it('hangs up at once on relayed events when the transport has closed', async () => {
    const executor = new VoiceNodeExecutor(vi.fn());
    const node = createVoiceNode({ maxTurns: 1 }, { hangup: 'end' });
    const state = createState();
    const transport = (state.scratch as any).voiceTransport as EventEmitter;
    (transport as any).state = 'closed';

    const result = await settledSoon(executor.execute(node, state));

    expect(result).toMatchObject({ success: true, routeTarget: 'end', output: { exitReason: 'hangup' } });
    expect(transport.eventNames()).toEqual([]);
  });

  it('ends at once as interrupted under a parent signal aborted before the node started', async () => {
    const executor = new VoiceNodeExecutor(vi.fn());
    const node = createVoiceNode({ maxTurns: 1 }, { interrupted: 'stop' });
    const { session } = startedSession();
    const signal = AbortSignal.abort();
    const state = { scratch: { voiceSession: session, abortSignal: signal } } as any;

    const result = await settledSoon(executor.execute(node, state));

    expect(result).toMatchObject({ success: true, routeTarget: 'stop', output: { exitReason: 'interrupted' } });
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
    expect(session.eventNames()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Exit keywords on whole words, and the silence counted from the agent's last word
// ---------------------------------------------------------------------------

describe('VoiceNodeExecutor exit keywords and silence', () => {
  it('matches an exit keyword on whole words: "no" is not in "know", and is in "No, thanks."', async () => {
    const executor = new VoiceNodeExecutor(vi.fn());
    const node = createVoiceNode({ exitOn: 'keyword', exitKeywords: ['no', 'cancel order'] }, { 'keyword:no': 'declined', 'keyword:cancel order': 'cancel' });
    const { session, transport } = startedSession();
    const state = { scratch: { voiceSession: session, voiceTransport: transport } } as any;

    let settled = false;
    const run = executor.execute(node, state).then((result) => {
      settled = true;
      return result;
    });
    session.emit('user_input_transcribed', { transcript: 'I know the way.', isFinal: true, createdAt: 1 });
    // A phrase's words must be next to each other, in order.
    session.emit('user_input_transcribed', { transcript: 'Please cancel my order.', isFinal: true, createdAt: 2 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    // A close in the same tick as the final does not take the keyword's place.
    session.emit('user_input_transcribed', { transcript: 'No, thanks.', isFinal: true, createdAt: 3 });
    session.emit('close', { reason: 'transport_closed', createdAt: 4 });
    expect((await run).routeTarget).toBe('declined');
  });

  it('takes the first exit keyword of the list the words hold, a keyword that reads as a number included', async () => {
    const executor = new VoiceNodeExecutor(vi.fn());
    const node = createVoiceNode({ exitOn: 'keyword', exitKeywords: ['2', '1'] }, { 'keyword:2': 'two', 'keyword:1': 'one' });
    const { session, transport } = startedSession();
    const state = { scratch: { voiceSession: session, voiceTransport: transport } } as any;
    const run = executor.execute(node, state);
    session.emit('user_input_transcribed', { transcript: '1 then 2', isFinal: true, createdAt: 1 });
    expect((await run).routeTarget).toBe('two');
  });

  it("speaks a speak-only line and a gather's prompt through the session's own say()", async () => {
    const executor = new VoiceNodeExecutor(vi.fn());
    const { session, transport } = startedSession();
    const say = vi.fn(async () => undefined);
    const speakPrompt = vi.fn(async () => undefined);
    const deliverNodeOutput = vi.fn(async () => undefined);
    Object.assign(session, { say });
    const state = { scratch: { voiceSession: session, voiceTransport: transport, voiceAdapter: { speakPrompt, deliverNodeOutput } } } as any;

    const line = createVoiceNode({ mode: 'speak-only', speakText: 'Connecting you to support.' }, { completed: 'next' });
    expect((await executor.execute(line, state)).routeTarget).toBe('next');
    expect(say).toHaveBeenCalledWith('Connecting you to support.');

    const gather = createVoiceNode({ mode: 'gather', prompt: 'Press 1.', numDigits: 1, choices: { one: { digits: '1' } } }, { 'choice:one': 'one' });
    const pressed = executor.execute(gather, state);
    await vi.waitFor(() => expect(say).toHaveBeenCalledTimes(2));
    expect(say).toHaveBeenLastCalledWith('Press 1.', { allowInterruptions: true });
    transport.emit('dtmf', { digit: '1', source: 'stream' });
    expect((await pressed).routeTarget).toBe('one');
    expect(speakPrompt).not.toHaveBeenCalled();
    expect(deliverNodeOutput).not.toHaveBeenCalled();
  });

  it("ends a webhook-driven gather on its call's terminal error, and at once for a call that ended before it began", async () => {
    const executor = new VoiceNodeExecutor(vi.fn());
    const gather = createVoiceNode(
      { mode: 'gather', prompt: 'Press 1 or 2.', numDigits: 1, choices: { sales: { digits: '1' }, support: { digits: '2' } } },
      { hangup: 'end' },
    );
    const { session, transport } = startedSession();
    const manager = new EventEmitter();
    let callState = 'answered';
    const callManager = {
      on: (handler: (event: unknown) => void) => { manager.on('event', handler); return () => manager.off('event', handler); },
      getCall: (callId: string) => (callId === 'call-1' ? { state: callState } : undefined),
    };
    const speakPrompt = vi.fn(async () => undefined);
    const state = { scratch: { voiceSession: session, voiceTransport: transport, voiceAdapter: { speakPrompt }, voiceCallManager: callManager, voiceCallId: 'call-1' } } as any;

    const failed = executor.execute(gather, state);
    await vi.waitFor(() => expect(speakPrompt).toHaveBeenCalledOnce());
    // Another call's error is not this call's end.
    manager.emit('event', { type: 'call:error', callId: 'call-2', call: { state: 'error' } });
    manager.emit('event', { type: 'call:error', callId: 'call-1', call: { state: 'error' } });
    expect((await failed).routeTarget).toBe('end');

    // The carrier ended the call before the node subscribed: the transport still reads open, the manager's record does not.
    callState = 'hangup-user';
    expect((await executor.execute(gather, state)).routeTarget).toBe('end');
    expect(speakPrompt).toHaveBeenCalledOnce();
    expect(manager.listenerCount('event')).toBe(0);
  });

  it('ends a speak-only line interrupted when its abort signal fires while the line plays, cutting it without waiting', async () => {
    const executor = new VoiceNodeExecutor(vi.fn());
    const { session, transport } = startedSession();
    // The line never finishes playing, and the cut never settles.
    const say = vi.fn(() => new Promise<void>(() => {}));
    const interrupt = vi.fn(() => new Promise<void>(() => {}));
    Object.assign(session, { say, interrupt });
    const controller = new AbortController();
    const state = { scratch: { voiceSession: session, voiceTransport: transport, abortSignal: controller.signal } } as any;
    const line = createVoiceNode({ mode: 'speak-only', speakText: 'Please hold.' }, { completed: 'next', interrupted: 'stopped' });

    const run = executor.execute(line, state);
    await vi.waitFor(() => expect(say).toHaveBeenCalledOnce());
    controller.abort(new Error('Node voice-1 timeout'));
    const result = await run;
    expect(result.routeTarget).toBe('stopped');
    expect(result.output).toMatchObject({ exitReason: 'interrupted' });
    await vi.waitFor(() => expect(interrupt).toHaveBeenCalledOnce());

    // A signal aborted before the node starts speaks nothing.
    const silent = await executor.execute(line, state);
    expect(silent.routeTarget).toBe('stopped');
    expect(say).toHaveBeenCalledOnce();
  });

  it('ends a speak-only line interrupted when its start aborts the signal before the node listens for it', async () => {
    const executor = new VoiceNodeExecutor(vi.fn());
    const { session, transport } = startedSession();
    const controller = new AbortController();
    // A listener of the session's state stops the flow as the line starts; the line then never finishes playing.
    const say = vi.fn(() => {
      controller.abort(new Error('flow stopped'));
      return new Promise<void>(() => {});
    });
    const interrupt = vi.fn(async () => undefined);
    Object.assign(session, { say, interrupt });
    const state = { scratch: { voiceSession: session, voiceTransport: transport, abortSignal: controller.signal } } as any;
    const line = createVoiceNode({ mode: 'speak-only', speakText: 'Please hold.' }, { completed: 'next', interrupted: 'stopped' });

    const result = await executor.execute(line, state);
    expect(result.routeTarget).toBe('stopped');
    await vi.waitFor(() => expect(interrupt).toHaveBeenCalledOnce());
  });

  it('speaks a speak-only line as node output while the session speaks a reply, and reports a spoken prompt once', async () => {
    const events: any[] = [];
    const executor = new VoiceNodeExecutor((event) => events.push(event));
    const { session, transport } = startedSession();
    const say = vi.fn(async () => undefined);
    const deliverNodeOutput = vi.fn(async () => undefined);
    Object.assign(session, { say });
    const state = { scratch: { voiceSession: session, voiceTransport: transport, voiceAdapter: { deliverNodeOutput } } } as any;
    const line = createVoiceNode({ mode: 'speak-only', speakText: 'One moment.' }, { completed: 'next' });

    // A session busy with a reply starts no prompt: the line joins the speech under way.
    session.state = 'speaking';
    expect((await executor.execute(line, state)).routeTarget).toBe('next');
    expect(deliverNodeOutput).toHaveBeenCalledWith(line.id, 'One moment.');
    expect(say).not.toHaveBeenCalled();
    expect(events.filter((event) => event.type === 'voice_audio')).toEqual([]);

    // A listening session speaks it as a prompt, reported once as outbound audio.
    session.state = 'listening';
    expect((await executor.execute(line, state)).routeTarget).toBe('next');
    expect(say).toHaveBeenCalledWith('One moment.');
    expect(deliverNodeOutput).toHaveBeenCalledOnce();
    expect(events.filter((event) => event.type === 'voice_audio')).toEqual([
      { type: 'voice_audio', nodeId: line.id, direction: 'outbound', format: 'tts', durationMs: 0 },
    ]);
  });

  it('delivers a speak-only line as node output when no started session tells whether the call listens', async () => {
    const executor = new VoiceNodeExecutor(vi.fn());
    const deliverNodeOutput = vi.fn(async () => undefined);
    // The adapter's orchestrator is busy with a reply: its prompt would be refused.
    const speakPrompt = vi.fn(async () => {
      throw new Error('Voice session is not listening');
    });
    // Relayed events on the transport, as an adapter given { session: relayedEmitter, pipeline } sets them: no started
    // session in scratch.
    const state = createState({ voiceAdapter: { deliverNodeOutput, speakPrompt } });
    const line = createVoiceNode({ mode: 'speak-only', speakText: 'Goodbye.' }, { completed: 'next' });
    expect((await executor.execute(line, state as any)).routeTarget).toBe('next');
    expect(deliverNodeOutput).toHaveBeenCalledWith(line.id, 'Goodbye.');
    expect(speakPrompt).not.toHaveBeenCalled();
  });

  it('speaks a speak-only line on a session busy with a reply once the session listens, when nothing can add it to the reply', async () => {
    const executor = new VoiceNodeExecutor(vi.fn());
    const { session, transport } = startedSession();
    const say = vi.fn(async () => {
      if (session.state !== 'listening') throw new Error('Voice session is not listening');
    });
    Object.assign(session, { say });
    const state = { scratch: { voiceSession: session, voiceTransport: transport } } as any;
    const line = createVoiceNode({ mode: 'speak-only', speakText: 'Goodbye.' }, { completed: 'next' });

    session.state = 'speaking';
    let settled = false;
    const run = executor.execute(line, state).then((result) => {
      settled = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(say).not.toHaveBeenCalled();
    expect(settled).toBe(false);
    // The reply ends: the session listens, and the line follows it.
    session.state = 'listening';
    session.emit('agent_state_changed', { oldState: 'speaking', newState: 'listening', createdAt: 1 });
    expect((await run).routeTarget).toBe('next');
    expect(say).toHaveBeenCalledWith('Goodbye.');

    // A session that closes before it listens again ends the wait: the line is not spoken.
    say.mockClear();
    session.state = 'speaking';
    const closing = executor.execute(line, state);
    await new Promise((resolve) => setTimeout(resolve, 20));
    session.state = 'closed';
    session.emit('close', { reason: 'transport_closed', createdAt: 2 });
    await closing;
    expect(say).not.toHaveBeenCalled();
    expect(session.listenerCount('agent_state_changed')).toBe(0);
    expect(session.listenerCount('close')).toBe(0);
  });

  it('holds the silence timer for a caller already speaking as the node starts', async () => {
    const executor = new VoiceNodeExecutor(vi.fn());
    const node = createVoiceNode({ exitOn: 'silence-timeout', silenceTimeoutMs: 50 }, { 'silence-timeout': 'quiet' });
    const { session, transport } = startedSession();
    Object.assign(session, { userState: 'speaking' });
    const state = { scratch: { voiceSession: session, voiceTransport: transport } } as any;
    let settled = false;
    const run = executor.execute(node, state).then((result) => {
      settled = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(settled).toBe(false);
    session.emit('user_state_changed', { oldState: 'speaking', newState: 'listening', createdAt: 1 });
    expect((await run).routeTarget).toBe('quiet');
  });

  it("takes a webhook-driven call's keys and its end from the call manager", async () => {
    const executor = new VoiceNodeExecutor(vi.fn());
    const gather = createVoiceNode(
      { mode: 'gather', prompt: 'Press 1 or 2.', numDigits: 1, choices: { sales: { digits: '1' }, support: { digits: '2' } } },
      { 'choice:support': 'support', hangup: 'end' },
    );
    const { session, transport } = startedSession();
    const manager = new EventEmitter();
    const callManager = { on: (handler: (event: unknown) => void) => { manager.on('event', handler); return () => manager.off('event', handler); } };
    const speakPrompt = vi.fn(async () => undefined);
    const state = { scratch: { voiceSession: session, voiceTransport: transport, voiceAdapter: { speakPrompt }, voiceCallManager: callManager, voiceCallId: 'call-1' } } as any;

    const keyed = executor.execute(gather, state);
    await vi.waitFor(() => expect(speakPrompt).toHaveBeenCalledOnce());
    // Another call's result is not this call's.
    manager.emit('event', { type: 'call:gather', callId: 'call-2', data: { input: 'dtmf', digits: '1' } });
    manager.emit('event', { type: 'call:gather', callId: 'call-1', data: { input: 'dtmf', digits: '2' } });
    expect((await keyed).routeTarget).toBe('support');

    const ended = executor.execute(gather, state);
    await vi.waitFor(() => expect(speakPrompt).toHaveBeenCalledTimes(2));
    manager.emit('event', { type: 'call:ended', callId: 'call-1' });
    const result = await ended;
    expect(result.routeTarget).toBe('end');
    expect(manager.listenerCount('event')).toBe(0);
  });

  it('holds the silence while the user speaks, and counts it from the end of the speech', async () => {
    vi.useFakeTimers();
    try {
      const executor = new VoiceNodeExecutor(vi.fn());
      const node = createVoiceNode({ exitOn: 'silence-timeout', silenceTimeoutMs: 2_000 }, { 'silence-timeout': 'quiet' });
      const { session, transport } = startedSession();
      const state = { scratch: { voiceSession: session, voiceTransport: transport } } as any;
      let settled = false;
      const run = executor.execute(node, state).then((result) => {
        settled = true;
        return result;
      });
      // The user starts a three-second answer.
      session.emit('user_state_changed', { oldState: 'listening', newState: 'speaking', createdAt: 1 });
      await vi.advanceTimersByTimeAsync(3_000);
      expect(settled).toBe(false);
      session.emit('user_state_changed', { oldState: 'speaking', newState: 'listening', createdAt: 2 });
      await vi.advanceTimersByTimeAsync(1_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect((await run).routeTarget).toBe('quiet');
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts the silence from the end of the agent speaking, for silenceTimeoutMs', async () => {
    vi.useFakeTimers();
    try {
      const executor = new VoiceNodeExecutor(vi.fn());
      const node = createVoiceNode({ exitOn: 'silence-timeout', silenceTimeoutMs: 1_000 }, { 'silence-timeout': 'quiet' });
      const { session, transport } = startedSession();
      // The agent is still speaking its prompt as the node starts.
      session.state = 'speaking';
      const state = { scratch: { voiceSession: session, voiceTransport: transport } } as any;

      let settled = false;
      const run = executor.execute(node, state).then((result) => {
        settled = true;
        return result;
      });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(settled).toBe(false);

      session.emit('agent_state_changed', { oldState: 'speaking', newState: 'listening', createdAt: 1 });
      await vi.advanceTimersByTimeAsync(999);
      expect(settled).toBe(false);
      // The agent speaks again: the silence is held, and counts afresh once it listens.
      session.emit('agent_state_changed', { oldState: 'listening', newState: 'speaking', createdAt: 2 });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(settled).toBe(false);
      session.emit('agent_state_changed', { oldState: 'speaking', newState: 'listening', createdAt: 3 });
      await vi.advanceTimersByTimeAsync(1_000);
      expect((await run).routeTarget).toBe('quiet');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts the silence once a session paused as the node starts listens again, though the agent reports no state', async () => {
    vi.useFakeTimers();
    try {
      const executor = new VoiceNodeExecutor(vi.fn());
      const node = createVoiceNode({ exitOn: 'silence-timeout', silenceTimeoutMs: 1_000 }, { 'silence-timeout': 'quiet' });
      const { session, transport } = startedSession();
      // A mute paused the session while the agent listens: its state is interrupting, and the agent's stays listening.
      session.state = 'interrupting';
      const state = { scratch: { voiceSession: session, voiceTransport: transport } } as any;

      let settled = false;
      const run = executor.execute(node, state).then((result) => {
        settled = true;
        return result;
      });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(settled).toBe(false);
      session.state = 'listening';
      session.emit('state_change', 'listening');
      await vi.advanceTimersByTimeAsync(1_000);
      expect((await run).routeTarget).toBe('quiet');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
