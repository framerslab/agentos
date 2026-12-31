/**
 * @file VoiceNodeExecutor.ts
 * @description Executes voice nodes in the orchestration graph by managing a voice
 * pipeline session, collecting turns via `VoiceTurnCollector`, and racing
 * multiple exit conditions (hangup, turns exhausted, keyword, silence timeout,
 * barge-in abort) to determine when the voice node completes.
 *
 * ## Design rationale
 *
 * The executor follows the standard 2-arg `execute(node, state)` contract used by
 * {@link NodeExecutor}. Internally it creates an `AbortController` for barge-in
 * support and optionally merges a parent abort signal from `state.scratch.abortSignal`.
 *
 * Exit conditions are modelled as a **single `Promise.race`** rather than a state
 * machine because the conditions are orthogonal and any one of them can fire at any
 * time. The `settled` flag inside {@link raceExitConditions} guards against
 * double-resolution when two conditions fire within the same microtask. When the race
 * settles, every listener it added, the collector's included, its silence timer and its
 * abort listener are released, so a node that runs again and again on one session and
 * one transport leaves nothing behind.
 *
 * ## State contract
 *
 * Voice transport and session references are expected in `state.scratch`:
 * - `voiceSession` -- a started `VoicePipelineSession`, whose own events the node reads:
 *   `user_input_transcribed`, `conversation_item_added`, `user_state_changed`, `barge_in`
 *   and `close` (`VoiceTransportAdapter` puts it there when given `{ session, orchestrator }`).
 * - `voiceTransport` -- the bidirectional transport EventEmitter (emits `close` / `disconnected`);
 *   without it, the started session's `transport`.
 * - `voiceTransport._voiceSession` -- deprecated, read only without `voiceSession` and kept until
 *   the next minor: an emitter of the pipeline's events relayed under the names
 *   `final_transcript`, `interim_transcript`, `turn_complete`, `speech_start` and `barge_in`.
 *
 * Checkpoint data is stored in `state.scratch[nodeId]` as a {@link VoiceNodeCheckpoint},
 * enabling the graph runtime to resume a voice session from the exact turn index where
 * it was previously suspended.
 *
 * See `VoiceTurnCollector` for transcript buffering and event bridging.
 * See `VoiceTransportAdapter` for how graph I/O is wrapped at the transport level.
 * @see {@link VoiceInterruptError} for the structured barge-in error type.
 */

import { EventEmitter } from 'events';
import type { GraphNode, GraphState, VoiceNodeConfig } from '../ir/types.js';
import type { GraphEvent } from '../events/GraphEvent.js';
import type { NodeExecutionResult } from './NodeExecutor.js';
import { VoiceTurnCollector, type VoiceTurnCollectorEvents } from './VoiceTurnCollector.js';
import { VoiceInterruptError } from '../../io/voice-pipeline/VoiceInterruptError.js';
import type { CapturedTurn, TurnCapture, VoiceSessionEventMap } from '../../io/voice-pipeline/types.js';
import { createIvrMatcher } from '../../io/ivr/matcher.js';
import type { IIntentClassifier } from '../../io/ivr/types.js';
import type { GatherIo } from '../../io/ivr/runGather.js';
import type { ILogger } from '../../core/logging/ILogger.js';
import { ownValue } from '../../core/utils/propertyPath.js';
import { TERMINAL_CALL_STATES, type CallState } from '../../io/channels/telephony/types.js';

/** The silence a `silence-timeout` node waits through, in milliseconds, when it sets no `silenceTimeoutMs`. */
const SILENCE_TIMEOUT_MS = 30_000;

/** What a gather node reads of `state.scratch` beyond the session and the transport. */
interface GatherScratch {
  /** `VoiceTransportAdapter`: the prompts and the cut, through the orchestrator. */
  voiceAdapter?: {
    speakPrompt?(text: string, options?: { allowInterruptions?: boolean }): Promise<void>;
    interruptOutput?(): Promise<void>;
    deliverNodeOutput?(nodeId: string, output: string): Promise<void>;
  };
  /**
   * A call manager that reports the keys of `voiceCallId`, for a call whose keys come by webhook. Set it only then: keys
   * the transport reports as well would be taken twice.
   */
  voiceCallManager?: {
    on(handler: (event: { type: string; callId: string; call?: { state?: string }; data?: unknown }) => void): () => void;
    /** The call's record, whose state tells a call that ended before the node subscribed. */
    getCall?(callId: string): { state?: string } | undefined;
  };
  /** The call whose keys `voiceCallManager` reports. */
  voiceCallId?: string;
  /**
   * Which of the manager's events carry the keys, one input path per call: `gather` (default), the keys of each
   * `call:gather` result, the carrier's own gather; or `dtmf`, each `call:dtmf` key. A carrier that reports a one-key
   * gather as both events has it taken once.
   */
  voiceCallInput?: 'gather' | 'dtmf';
  /** A model fallback for speech no choice of a gather node matched. */
  ivrClassifier?: IIntentClassifier;
  /** Receives a gather's content-free warnings: a classifier that failed, a prompt that failed to play. */
  ivrLogger?: Pick<ILogger, 'warn'>;
}

/** A started session as a gather node uses it: its turn capture, its prompts and its cut, when it has them. */
interface GatherSession extends EventEmitter {
  captureTurns?(onTurn: (turn: CapturedTurn) => void): TurnCapture;
  say?(text: string, options?: { allowInterruptions?: boolean }): Promise<void>;
  interrupt?(): Promise<void>;
}

/**
 * Waits until a started session listens: `true` once it does (or at once for a session that reports no state), `false`
 * when it closes or the signal aborts first. The session's state is read on each of its agent and pipeline state
 * events; every listener is removed once it settles.
 *
 * @param session - The started session.
 * @param signal - The node's abort signal.
 * @returns Whether the session listens.
 */
function untilListening(session: EventEmitter, signal: AbortSignal | undefined): Promise<boolean> {
  const state = (): unknown => (session as { state?: unknown }).state;
  if (state() === 'listening' || state() === undefined) return Promise.resolve(true);
  if (state() === 'closed' || signal?.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const finish = (listening: boolean): void => {
      session.off('agent_state_changed', check);
      session.off('state_change', check);
      session.off('close', closed);
      signal?.removeEventListener('abort', closed);
      resolve(listening);
    };
    const check = (): void => {
      const now = state();
      if (now === 'listening') finish(true);
      else if (now === 'closed') finish(false);
    };
    const closed = (): void => finish(false);
    session.on('agent_state_changed', check);
    session.on('state_change', check);
    session.on('close', closed);
    signal?.addEventListener('abort', closed, { once: true });
  });
}

/**
 * What a gather node runs over: the prompts through the transport adapter (or the session's own `say()`), keys from
 * the transport's `dtmf` events and, for a call whose keys come by webhook, from the call manager, the session's turn
 * capture, and the end of the call from the transport and the session.
 *
 * @param nodeId - The node, for an adapter that only delivers node output.
 * @param scratch - The graph's scratch.
 * @param transport - The transport.
 * @param session - The started session, when there is one.
 * @returns The gather's I/O.
 */
function gatherIo(nodeId: string, scratch: GatherScratch, transport: EventEmitter, session: GatherSession | undefined): GatherIo {
  const adapter = scratch.voiceAdapter;
  const capture = typeof session?.captureTurns === 'function' ? session.captureTurns.bind(session) : undefined;
  const speaker: EventEmitter | undefined = session;
  const listen = (emitter: EventEmitter, event: string, listener: (...args: any[]) => void): (() => void) => {
    emitter.on(event, listener);
    return () => emitter.off(event, listener);
  };
  return {
    async playPrompt(text, { allowSpeech }) {
      // The session's own say() (createVoiceSession's) first, then the adapter's orchestrator, which speaks through the
      // call under a call profile.
      if (typeof session?.say === 'function') await session.say(text, { allowInterruptions: allowSpeech });
      else if (adapter?.speakPrompt) await adapter.speakPrompt(text, { allowInterruptions: allowSpeech });
      else await adapter?.deliverNodeOutput?.(nodeId, text);
    },
    async interruptOutput() {
      if (typeof session?.interrupt === 'function') await session.interrupt();
      else if (adapter?.interruptOutput) await adapter.interruptOutput();
    },
    onKey(listener) {
      const removals = [listen(transport, 'dtmf', (event: { digit?: unknown } | undefined) => {
        if (typeof event?.digit === 'string') listener(event.digit);
      })];
      const manager = scratch.voiceCallManager;
      const callId = scratch.voiceCallId;
      if (manager && callId !== undefined) {
        const byKey = scratch.voiceCallInput === 'dtmf';
        removals.push(manager.on((event) => {
          if (event.callId !== callId) return;
          const data = event.data as { digit?: unknown; digits?: unknown } | undefined;
          if (byKey && event.type === 'call:dtmf' && typeof data?.digit === 'string') listener(data.digit);
          else if (!byKey && event.type === 'call:gather' && typeof data?.digits === 'string') for (const digit of data.digits) listener(digit);
        }));
      }
      return () => { for (const remove of removals) remove(); };
    },
    ...(capture ? { captureTurns: (onTurn: (turn: { transcript: string }) => void) => capture(onTurn) } : {}),
    ...(speaker
      ? {
          onSpeechStart: (listener: () => void) => listen(speaker, 'user_state_changed', (event: Partial<VoiceSessionEventMap['user_state_changed']> | undefined) => {
            if (event?.newState === 'speaking') listener();
          }),
          onSpeechEnd: (listener: () => void) => listen(speaker, 'user_state_changed', (event: Partial<VoiceSessionEventMap['user_state_changed']> | undefined) => {
            if (event?.oldState === 'speaking' && event.newState !== 'speaking') listener();
          }),
        }
      : {}),
    onHangup(listener) {
      const removals = [listen(transport, 'close', listener), listen(transport, 'disconnected', listener)];
      if (speaker) removals.push(listen(speaker, 'close', listener));
      // A webhook-driven call's end comes from its call manager: its `call:ended`, or a `call:error` that ended it.
      const manager = scratch.voiceCallManager;
      const callId = scratch.voiceCallId;
      if (manager && callId !== undefined) {
        removals.push(manager.on((event) => {
          if (event.callId !== callId) return;
          if (event.type === 'call:ended' || (event.type === 'call:error' && isTerminalCallState(event.call?.state))) listener();
        }));
      }
      return () => { for (const remove of removals) remove(); };
    },
    // A webhook-driven call that ended before the gather subscribed reads so in its manager's record.
    ended: () => readsClosed(session) || readsClosed(transport) || callEnded(scratch),
  };
}

/**
 * Whether a call state is one a call ends in.
 *
 * @param state - The call record's state.
 * @returns `true` for a state in `TERMINAL_CALL_STATES`.
 */
function isTerminalCallState(state: unknown): boolean {
  return typeof state === 'string' && TERMINAL_CALL_STATES.has(state as CallState);
}

/**
 * Whether the webhook-driven call of `voiceCallManager` and `voiceCallId` has ended, read from the manager's record.
 *
 * @param scratch - The node's scratch.
 * @returns `true` when the manager holds the call in a terminal state.
 */
function callEnded(scratch: GatherScratch): boolean {
  const manager = scratch.voiceCallManager;
  const callId = scratch.voiceCallId;
  if (!manager?.getCall || callId === undefined) return false;
  try {
    return isTerminalCallState(manager.getCall(callId)?.state);
  } catch {
    return false;
  }
}

/**
 * Whether a session or a transport reads `closed`, as a `VoicePipelineSession` and an `IStreamTransport` report it in
 * `state`. An emitter without a `state`, such as one a host relays a pipeline's events onto, never does.
 *
 * @param value - The session or the transport.
 * @returns `true` when its `state` is `'closed'`.
 */
function readsClosed(value: unknown): boolean {
  return (value as { state?: unknown } | null | undefined)?.state === 'closed';
}

// ---------------------------------------------------------------------------
// Checkpoint type
// ---------------------------------------------------------------------------

/**
 * Checkpoint data stored in `state.scratch[nodeId]` after a voice node completes.
 *
 * The graph runtime persists this structure so that a subsequent invocation of the
 * same voice node (e.g. after a graph loop or checkpoint restore) can continue the
 * conversation from `turnIndex` rather than resetting to zero.
 *
 * @example
 * ```ts
 * // Restoring from a checkpoint:
 * const checkpoint = state.scratch['voice-1'] as VoiceNodeCheckpoint;
 * const resumedTurnIndex = checkpoint.turnIndex; // e.g. 5
 * ```
 */
export interface VoiceNodeCheckpoint {
  /** Number of turns completed when the checkpoint was captured. */
  turnIndex: number;

  /**
   * Full transcript buffer at the time of checkpoint.
   *
   * Each entry records a confirmed (final) utterance with its speaker label
   * and wall-clock timestamp, preserving the full conversation history for
   * downstream summarisation or analytics.
   */
  transcript: Array<{ speaker: string; text: string; timestamp: number }>;

  /**
   * Exit reason that caused the voice node to complete.
   * `null` when the checkpoint was captured mid-session (e.g. process crash).
   */
  lastExitReason: string | null;

  /**
   * Maps diarization speaker labels to human-readable names.
   * Reserved for future use -- populated as an empty object today.
   */
  speakerMap: Record<string, string>;

  /**
   * The voice config that was active when this checkpoint was created.
   * Stored so that a resumed session can verify config compatibility before
   * continuing from the persisted turn index.
   */
  sessionConfig: VoiceNodeConfig;
}

// ---------------------------------------------------------------------------
// VoiceNodeExecutor
// ---------------------------------------------------------------------------

/**
 * Executes voice-type graph nodes by running a voice pipeline session and racing
 * multiple exit conditions to determine when the node is done.
 *
 * Exit conditions are evaluated concurrently via a single `Promise` race:
 * - **Hangup** -- transport emits `close` or `disconnected`, or a started session emits `close`;
 *   at once when either already reads `closed` as the node starts.
 * - **Turns exhausted** -- a user turn completes (a started session's `conversation_item_added`
 *   with a user item, or a relayed `turn_complete`) and the collector's count reaches
 *   `config.maxTurns`.
 * - **Keyword** -- a final transcript (a started session's final `user_input_transcribed`, or a
 *   relayed `final_transcript`) contains one of `config.exitKeywords`.
 * - **Silence timeout** -- no speech activity for 30 seconds (when `exitOn: 'silence-timeout'`).
 * - **Abort/barge-in** -- the internal `AbortController` is signalled, either by a
 *   parent abort signal (at once when it was aborted before the node started) or a
 *   `VoiceInterruptError`.
 *
 * @example
 * ```ts
 * const executor = new VoiceNodeExecutor((event) => emitter.emit(event));
 * const result = await executor.execute(voiceNode, graphState);
 * console.log(result.output.exitReason);
 * // 'turns-exhausted' | 'hangup' | 'keyword:goodbye' | 'silence-timeout' | 'interrupted'
 * ```
 *
 * See `VoiceTurnCollector` for session subscription and transcript buffering.
 * @see {@link VoiceInterruptError} -- structured barge-in error that triggers the `interrupted` path.
 */
export class VoiceNodeExecutor {
  /**
   * Creates a new VoiceNodeExecutor.
   *
   * @param eventSink - Callback invoked synchronously for every emitted {@link GraphEvent}.
   *                     Typically bound to the graph runtime's event emitter so that
   *                     voice lifecycle events (`voice_session`, `voice_transcript`, etc.)
   *                     are visible to all graph event consumers.
   */
  constructor(private readonly eventSink: (event: GraphEvent) => void) {}

  /**
   * Execute a voice node. Matches the standard 2-arg `execute(node, state)` signature
   * used throughout the orchestration runtime.
   *
   * ## Lifecycle
   *
   * 1. Validates that `node.executorConfig.type` is `'voice'`.
   * 2. Extracts the started session (`state.scratch.voiceSession`) and the `voiceTransport`
   *    from `state.scratch`, or the started session's own transport (pre-placed by the
   *    graph runtime or `VoiceTransportAdapter`).
   * 3. Checks for a {@link VoiceNodeCheckpoint} to resume from.
   * 4. Emits a `voice_session` started event.
   * 5. Creates an internal `AbortController` for barge-in, wiring it to any parent
   *    abort signal in `state.scratch.abortSignal`.
   * 6. Wires a `VoiceTurnCollector` onto the session and races exit conditions; the
   *    collector's and the race's listeners, the race's timer and the parent abort
   *    listener are released as the race settles.
   * 7. Resolves the exit reason to a route target via the node's edge map.
   * 8. Returns a {@link NodeExecutionResult} with transcript, exit reason, checkpoint,
   *    and optional route target.
   *
   * @param node  - Immutable voice node descriptor from the compiled graph IR.
   *                Must have `executorConfig.type === 'voice'`.
   * @param state - Current (partial) graph state threaded from the runtime.
   *                Must contain `scratch.voiceSession` (a started `VoicePipelineSession`)
   *                or `scratch.voiceTransport` for the voice session.
   * @returns A {@link NodeExecutionResult} with transcript, exit reason, and optional route target.
   *          On success, `output` contains `{ transcript, turns, exitReason, lastSpeaker, interruptedText }`.
   *          `scratchUpdate` carries the {@link VoiceNodeCheckpoint} keyed by node id.
   * @throws Never -- all errors are caught and returned as `{ success: false, error }`.
   *         {@link VoiceInterruptError} is caught and mapped to `exitReason: 'interrupted'`.
   *
   * @see {@link raceExitConditions} for the concurrent exit condition implementation.
   */
  async execute(node: GraphNode, state: Partial<GraphState>): Promise<NodeExecutionResult> {
    const config = node.executorConfig;

    // Guard: only voice nodes should reach this executor.
    if (config.type !== 'voice') {
      return { success: false, error: 'VoiceNodeExecutor received non-voice node' };
    }

    const voiceConfig = config.voiceConfig;
    const scratch = (state as any)?.scratch as Record<string, unknown> | undefined;

    // A started VoicePipelineSession, whose own events the node reads. VoiceTransportAdapter puts it here when it is
    // given `{ session, orchestrator }`.
    const startedSession = scratch?.voiceSession as (EventEmitter & { transport?: unknown }) | undefined;

    // The voice transport must be pre-placed in state.scratch by the graph runtime
    // or VoiceTransportAdapter before executing a voice node, or come with the
    // started session. Without it we cannot detect hangup.
    const transport = (scratch?.voiceTransport ?? startedSession?.transport) as EventEmitter | undefined;
    if (!transport) {
      return { success: false, error: 'Voice node requires voiceTransport in state.scratch' };
    }

    // speak-only nodes (e.g. greet / farewell bookends) deliver a single line
    // to TTS via the transport adapter, then complete. They do NOT race exit
    // conditions — there is no user turn to wait on. The adapter is placed in
    // scratch by `VoiceTransportAdapter.init()`.
    if (voiceConfig.mode === 'speak-only') {
      const adapter = (state as any)?.scratch?.voiceAdapter as
        | {
            deliverNodeOutput?: (nodeId: string, out: string) => Promise<void>;
            speakPrompt?: (text: string) => Promise<void>;
            interruptOutput?: () => Promise<void>;
          }
        | undefined;
      const speaker = startedSession as GatherSession | undefined;
      // The node's abort signal (a timeout, a cancel) ends it `interrupted`: one aborted before it starts speaks nothing,
      // and one that fires while the line plays cuts the line and ends the node without waiting for the cut.
      const parentSignal = (state as any)?.scratch?.abortSignal as AbortSignal | undefined;
      let interrupted = parentSignal?.aborted === true;
      if (voiceConfig.speakText && !interrupted) {
        const text = voiceConfig.speakText;
        // A prompt starts only on a session that listens; one busy with a reply gets the line as node output through
        // the adapter, which adds it to the speech under way, when the adapter delivers node output. With no started
        // session to tell (an adapter given relayed events and an orchestrator), the line is node output too, as it
        // always was: a prompt would be refused while the orchestrator speaks.
        const sessionState = (speaker as { state?: unknown } | undefined)?.state;
        const ready = speaker !== undefined && (sessionState === undefined || sessionState === 'listening');
        const asOutput = !ready && typeof adapter?.deliverNodeOutput === 'function';
        const speaking = (async () => {
          try {
            // The line is spoken as a prompt, which plays while the session listens: the session's own say(), then the
            // adapter's orchestrator; an adapter that only delivers node output gets it as before. Node output reports
            // its own outbound `voice_audio`; a prompt reports it once spoken.
            let spoken = false;
            if (asOutput) await adapter!.deliverNodeOutput!(node.id, text);
            else if (typeof speaker?.say === 'function') {
              // A session busy with a reply, with nothing to add the line to it, speaks the line once it listens again;
              // one that closes first, or a node aborted first, speaks nothing.
              if (!(await untilListening(speaker, parentSignal))) return;
              await speaker.say(text);
              spoken = true;
            } else if (adapter?.speakPrompt) {
              await adapter.speakPrompt(text);
              spoken = true;
            } else if (adapter?.deliverNodeOutput) await adapter.deliverNodeOutput(node.id, text);
            if (spoken && !parentSignal?.aborted) this.eventSink({ type: 'voice_audio', nodeId: node.id, direction: 'outbound', format: 'tts', durationMs: 0 });
          } catch {
            // Best-effort: a TTS delivery failure must not strand the graph.
          }
        })();
        if (parentSignal) {
          let onAbort!: () => void;
          const aborted = new Promise<void>((resolve) => {
            onAbort = resolve;
            parentSignal.addEventListener('abort', onAbort, { once: true });
            // An abort the line's start fired (a listener of the session's state stopping the flow) came before the
            // listener: it is read here, since the signal fires no second event.
            if (parentSignal.aborted) resolve();
          });
          try {
            await Promise.race([speaking, aborted]);
          } finally {
            parentSignal.removeEventListener('abort', onAbort);
          }
          if (parentSignal.aborted) {
            interrupted = true;
            // The line still playing is cut; a cut that stalls holds nothing up.
            void Promise.resolve()
              .then(() => (typeof speaker?.interrupt === 'function' ? speaker.interrupt() : adapter?.interruptOutput?.()))
              .catch(() => undefined);
          }
        } else {
          await speaking;
        }
      }
      const speakEdges = (node as any).edges ?? {};
      const speakExit = interrupted ? 'interrupted' : 'completed';
      this.eventSink({
        type: 'voice_session',
        nodeId: node.id,
        action: 'ended',
        exitReason: speakExit,
      });
      return {
        success: true,
        output: { transcript: [], turns: 0, exitReason: speakExit },
        routeTarget: typeof speakEdges === 'object' ? speakEdges[speakExit] : undefined,
      };
    }

    // gather nodes play a prompt and take the caller's keys or spoken answer, with retries, through the gather runtime.
    if (voiceConfig.mode === 'gather') {
      return this.executeGather(node, voiceConfig, scratch ?? {}, transport, startedSession as GatherSession | undefined);
    }

    // Check for checkpoint restore -- if the node was previously executed and the
    // graph was suspended/restored, the prior turn count is in the checkpoint.
    // This lets the turn counter continue from where it left off rather than
    // resetting to zero, which would cause premature exits on maxTurns.
    const checkpoint = (scratch && ownValue(scratch, node.id)) as VoiceNodeCheckpoint | undefined;
    const initialTurnCount = checkpoint?.turnIndex ?? 0;

    // Signal that the voice session is now active for this node.
    this.eventSink({ type: 'voice_session', nodeId: node.id, action: 'started' });

    // Create an internal AbortController so barge-in events or parent cancellation
    // can terminate the exit condition race without waiting for a session event.
    const controller = new AbortController();

    // If a parent abort signal exists in scratch (e.g. from a graph-level timeout
    // or manual cancellation), forward its abort to our internal controller so that
    // the voice session is cancelled when the parent cancels. The listener goes when
    // the race settles, so a node run again and again under one signal leaves none.
    const parentSignal = scratch?.abortSignal as AbortSignal | undefined;
    const onParentAbort = (): void => controller.abort(parentSignal?.reason);
    parentSignal?.addEventListener('abort', onParentAbort, { once: true });
    // A signal aborted before the node started fires no abort event again: the node is interrupted at once.
    if (parentSignal?.aborted) controller.abort(parentSignal.reason);

    try {
      // The session whose events the node reads: the started session, under its own
      // names. Without one, and deprecated until the next minor, the emitter a host
      // relays the pipeline's events onto as transport._voiceSession, under the
      // relayed names; without that either, a fresh emitter, which fires nothing, so
      // that only a hangup or an abort ends the node.
      const events: VoiceTurnCollectorEvents = startedSession ? 'session' : 'relayed';
      const session: EventEmitter = startedSession ?? (transport as any)._voiceSession ?? new EventEmitter();

      // Create the turn collector -- it subscribes to the session's transcripts,
      // turns and barge-ins and bridges them into GraphEvents while maintaining a
      // running transcript buffer and turn counter.
      const collector = new VoiceTurnCollector(session, this.eventSink, node.id, initialTurnCount, { events });

      // Race all exit conditions against each other. The first condition to fire
      // determines exitReason and ends the voice node; the collector's listeners
      // go with the race's own.
      const result = await this.raceExitConditions(session, events, collector, voiceConfig, controller, transport).finally(() => {
        collector.dispose();
        parentSignal?.removeEventListener('abort', onParentAbort);
      });

      // Map the exitReason string to a target node id using the edge map.
      // This is how voice nodes implement conditional routing: different exit
      // conditions route to different downstream nodes.
      const edges = (node as any).edges ?? {};
      const routeTarget = typeof edges === 'object' ? edges[result.reason] : undefined;

      // Build the checkpoint so the runtime can persist and restore later.
      // This is written into scratchUpdate and merged back into state.scratch
      // by the graph runtime after execution completes.
      const voiceCheckpoint: VoiceNodeCheckpoint = {
        turnIndex: collector.getTurnCount(),
        transcript: collector.getTranscript(),
        lastExitReason: result.reason,
        speakerMap: {},
        sessionConfig: voiceConfig,
      };

      // Signal that the voice session has ended for this node.
      this.eventSink({
        type: 'voice_session',
        nodeId: node.id,
        action: 'ended',
        exitReason: result.reason,
      });

      return {
        success: true,
        output: {
          transcript: collector.getTranscript(),
          turns: collector.getTurnCount(),
          exitReason: result.reason,
          lastSpeaker: collector.getLastSpeaker(),
          interruptedText: result.interruptedText,
        },
        routeTarget,
        scratchUpdate: { [node.id]: voiceCheckpoint },
      };
    } catch (err) {
      // VoiceInterruptError is a structured barge-in -- the user spoke over the
      // agent. This is not an error condition; it's a valid exit path that the
      // graph should be able to route on. We convert it to a successful result
      // with exitReason: 'interrupted' so edge routing works as expected.
      if (err instanceof VoiceInterruptError) {
        const edges = (node as any).edges ?? {};
        const routeTarget = edges['interrupted'];

        this.eventSink({
          type: 'voice_session',
          nodeId: node.id,
          action: 'ended',
          exitReason: 'interrupted',
        });

        return {
          success: true,
          output: {
            transcript: [],
            turns: 0,
            exitReason: 'interrupted',
            interruptedText: err.interruptedText,
            userSpeech: err.userSpeech,
          },
          routeTarget,
        };
      }

      // Unhandled error -- surface as a failed result so the graph runtime can
      // decide whether to retry, reroute, or halt.
      this.eventSink({
        type: 'voice_session',
        nodeId: node.id,
        action: 'ended',
        exitReason: 'error',
      });
      return { success: false, error: String(err) };
    }
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  /**
   * Runs a `gather` node through the gather runtime (`runGather`, imported when a gather node first runs): the prompt,
   * the caller's keys or spoken answer, the retries, and the exit routed through the node's edges. The result goes to
   * the next node as `scratch.gather`; the node's output carries the exit, the tries, the input kind and the choice,
   * and no keys or words.
   *
   * @param node - The node.
   * @param config - Its voice config, `mode: 'gather'`.
   * @param scratch - The graph's scratch.
   * @param transport - The transport.
   * @param session - The started session, when there is one.
   * @returns The node's result.
   */
  private async executeGather(
    node: GraphNode,
    config: VoiceNodeConfig,
    scratch: Record<string, unknown>,
    transport: EventEmitter,
    session: GatherSession | undefined
  ): Promise<NodeExecutionResult> {
    this.eventSink({ type: 'voice_session', nodeId: node.id, action: 'started' });
    const controller = new AbortController();
    const parentSignal = scratch.abortSignal as AbortSignal | undefined;
    const onParentAbort = (): void => controller.abort(parentSignal?.reason);
    parentSignal?.addEventListener('abort', onParentAbort, { once: true });
    if (parentSignal?.aborted) controller.abort(parentSignal.reason);
    const extra = scratch as GatherScratch;
    try {
      const { runGather } = await import('../../io/ivr/runGather.js');
      const result = await runGather(gatherIo(node.id, extra, transport, session), {
        prompt: config.prompt,
        input: config.input,
        numDigits: config.numDigits,
        minDigits: config.minDigits,
        finishOnKey: config.finishOnKey,
        validDigits: config.validDigits,
        firstInputTimeoutMs: config.firstInputTimeoutMs,
        interDigitTimeoutMs: config.interDigitTimeoutMs,
        maxTries: config.maxTries,
        noInputPrompt: config.noInputPrompt,
        invalidPrompt: config.invalidPrompt,
        choices: config.choices,
        bargeIn: config.bargeIn,
        language: config.language,
        classifier: extra.ivrClassifier,
        classifierTimeoutMs: config.classifierTimeoutMs,
        logger: extra.ivrLogger,
        signal: controller.signal,
      });
      const edges = (node as any).edges ?? {};
      this.eventSink({ type: 'voice_session', nodeId: node.id, action: 'ended', exitReason: result.exit });
      return {
        success: true,
        output: {
          exitReason: result.exit,
          tries: result.tries,
          input: result.input,
          ...(result.choiceId !== undefined ? { choiceId: result.choiceId } : {}),
        },
        routeTarget: typeof edges === 'object' ? edges[result.exit] : undefined,
        scratchUpdate: { gather: result },
      };
    } catch (err) {
      this.eventSink({ type: 'voice_session', nodeId: node.id, action: 'ended', exitReason: 'error' });
      return { success: false, error: String(err) };
    } finally {
      parentSignal?.removeEventListener('abort', onParentAbort);
    }
  }

  /**
   * Races all configured exit conditions against each other and resolves with
   * the first one that fires.
   *
   * ## How it works
   *
   * Each exit condition is wired as a listener on either the `session` or
   * `transport` EventEmitter, through `subscribe()`, which records how to remove
   * it. All listeners call a shared `settleWith()` helper that settles the outer
   * Promise exactly once (guarded by a `settled` boolean); as it settles, by a
   * resolve or a reject, every listener the race added is removed, the silence
   * timer is cleared and the abort listener is dropped, so a node that loops on
   * one session adds nothing per run.
   *
   * The `AbortController` signal is also monitored -- if it fires with a
   * {@link VoiceInterruptError} the Promise rejects (handled by the caller's
   * catch block), otherwise it resolves with `{ reason: 'interrupted' }`.
   *
   * ## Which events
   *
   * On a started session (`events: 'session'`): a user item in
   * `conversation_item_added` is a turn, a final `user_input_transcribed` is a
   * transcript, the user's `user_state_changed` to `'speaking'` and each turn are
   * speech activity, and the session's `close` is a hangup. On relayed events
   * (`events: 'relayed'`): `turn_complete`, `final_transcript`, and `speech_start`
   * with `turn_complete`, as before.
   *
   * ## Why a Promise race instead of a state machine?
   *
   * The exit conditions are independent and asynchronous. A Promise-based race
   * avoids complex state transitions and lets each condition be a simple
   * event listener. The `settled` guard handles the only tricky case: two
   * conditions firing in the same microtask.
   *
   * @param session    - The session whose events the node reads.
   * @param events     - The names those events come under.
   * @param collector  - Active turn collector tracking turn count and transcript.
   * @param config     - Voice node configuration with exit settings (`maxTurns`,
   *                     `exitOn`, `exitKeywords`).
   * @param controller - Internal AbortController for barge-in signalling.
   * @param transport  - Bidirectional transport EventEmitter that fires `close`
   *                     and `disconnected` on hangup.
   * @returns The winning exit condition's reason string and optional interrupted text.
   */
  private async raceExitConditions(
    session: EventEmitter,
    events: VoiceTurnCollectorEvents,
    collector: VoiceTurnCollector,
    config: VoiceNodeConfig,
    controller: AbortController,
    transport: EventEmitter
  ): Promise<{ reason: string; interruptedText?: string }> {
    return new Promise((resolve, reject) => {
      /** Prevents double-resolution when multiple conditions fire simultaneously. */
      let settled = false;

      /** How to undo each listener and timer the race set up, run once as it settles. */
      const releases: Array<() => void> = [];

      /**
       * Adds a listener and records its removal.
       *
       * @param emitter  - The session or the transport.
       * @param event    - The event.
       * @param listener - What the race runs on it.
       */
      const subscribe = (emitter: EventEmitter, event: string, listener: (...args: any[]) => void): void => {
        emitter.on(event, listener);
        releases.push(() => emitter.off(event, listener));
      };

      /** Removes every listener the race added, clears its timer and drops its abort listener. */
      const release = (): void => {
        for (const undo of releases.splice(0)) undo();
      };

      /**
       * Settle the promise with a resolve value, guarding against double-settle.
       * Every exit condition calls this instead of `resolve()` directly.
       *
       * @param result - The exit condition result containing the reason string.
       */
      const settleWith = (result: { reason: string; interruptedText?: string }): void => {
        if (settled) return;
        settled = true;
        release();
        resolve(result);
      };

      /**
       * Settle the promise with a rejection, guarding against double-settle.
       *
       * @param reason - The rejection: a {@link VoiceInterruptError}.
       */
      const failWith = (reason: unknown): void => {
        if (settled) return;
        settled = true;
        release();
        reject(reason);
      };

      // -- Hangup: transport disconnects -----------------------------------
      // Both `close` and `disconnected` events indicate the transport is gone.
      // We listen for both because different transport implementations emit
      // different event names (WebSocket uses `close`, telephony uses `disconnected`).
      // A started session that closes, by its transport or by a stop, says nothing more.
      const onDisconnect = (): void => settleWith({ reason: 'hangup' });
      subscribe(transport, 'close', onDisconnect);
      subscribe(transport, 'disconnected', onDisconnect);
      if (events === 'session') subscribe(session, 'close', onDisconnect);

      /** Whether a session event's payload is a user item of the conversation: a completed turn. */
      const isUserTurn = (evt: Partial<VoiceSessionEventMap['conversation_item_added']> | undefined): boolean =>
        evt?.item?.role === 'user';

      // -- Turns exhausted -------------------------------------------------
      // Only armed when maxTurns is a positive number. We check the collector's
      // count (not a local counter) because the collector may have been seeded
      // with an initialTurnCount from a checkpoint restore. The collector counts
      // the turn first: it subscribed before the race did.
      if (config.maxTurns && config.maxTurns > 0) {
        const onTurn = (): void => {
          if (collector.getTurnCount() >= config.maxTurns!) {
            settleWith({ reason: 'turns-exhausted' });
          }
        };
        if (events === 'session') {
          subscribe(session, 'conversation_item_added', (evt: Partial<VoiceSessionEventMap['conversation_item_added']> | undefined) => {
            if (isUserTurn(evt)) onTurn();
          });
        } else {
          subscribe(session, 'turn_complete', onTurn);
        }
      }

      // -- Keyword detection -----------------------------------------------
      // Only armed when exitOn is 'keyword' and at least one keyword is provided.
      // A keyword matches on whole words, case-insensitively, through the IVR
      // matcher: "goodbye" matches "okay goodbye then", and "no" does not match
      // "know". The first keyword of the list that the words hold wins: each keyword has a matcher of its own, tried
      // in the list's order, since an object keyed by keyword would put one that reads as a number ('2') first.
      if (config.exitOn === 'keyword' && config.exitKeywords?.length) {
        const keywords = config.exitKeywords.map((keyword) => ({ keyword, matcher: createIvrMatcher({ exit: { keywords: [keyword] } }) }));
        const onFinal = (said: string): void => {
          // Matched at once, so a close that follows the final in the same tick does not take its place.
          const match = keywords.find(({ matcher }) => matcher.matchWords(said) !== null);
          if (match) settleWith({ reason: `keyword:${match.keyword}` });
        };
        if (events === 'session') {
          subscribe(session, 'user_input_transcribed', (evt: Partial<VoiceSessionEventMap['user_input_transcribed']> | undefined) => {
            if (evt?.isFinal) onFinal(evt.transcript ?? '');
          });
        } else {
          subscribe(session, 'final_transcript', (evt: any) => onFinal(evt?.text ?? ''));
        }
      }

      // -- Silence timeout (default 30 s) ----------------------------------
      // Only armed when exitOn is 'silence-timeout'. A watchdog timer is reset
      // on every speech activity event. If the timer fires without being reset,
      // the user has been silent for too long and the session ends. On a started
      // session the silence counts while the agent listens and the user is
      // quiet: the timer starts when the agent's speech has ended
      // (agent_state_changed to 'listening'), and is held while the agent
      // thinks or speaks and while the user speaks.
      if (config.exitOn === 'silence-timeout') {
        const silenceMs = config.silenceTimeoutMs ?? SILENCE_TIMEOUT_MS;
        let silenceTimer: ReturnType<typeof setTimeout> | undefined;
        // Relayed events carry no agent state: the timer runs from the node's start, as it always has.
        const sessionState = (session as { state?: unknown }).state;
        let agentListening = events !== 'session' || sessionState === undefined || sessionState === 'listening';
        // The user speaking holds the silence too, on a started session, whose user state reports the speech's end;
        // relayed events report only its start, which resets the timer. A caller already speaking as the node starts
        // holds it from the start.
        let userSpeaking = events === 'session' && (session as { userState?: unknown }).userState === 'speaking';

        /**
         * Reset the silence watchdog -- called on any speech activity. Once the race has settled it sets no timer: an
         * emit under way still calls the listeners it began with, the ones the settle removed included. While the agent
         * thinks or speaks, it only clears the timer.
         */
        const resetTimer = (): void => {
          if (settled) return;
          clearTimeout(silenceTimer);
          silenceTimer = agentListening && !userSpeaking ? setTimeout(() => settleWith({ reason: 'silence-timeout' }), silenceMs) : undefined;
        };
        releases.push(() => clearTimeout(silenceTimer));

        // Reset as the user begins to speak and as a turn completes, to cover all
        // speech activity signals.
        if (events === 'session') {
          // The session's state stands for the agent's until the agent reports one: a session paused as the node starts
          // (`interrupting` after a mute, while the agent listens) emits no agent state as it listens again.
          let agentReported = false;
          subscribe(session, 'agent_state_changed', (evt: Partial<VoiceSessionEventMap['agent_state_changed']> | undefined) => {
            if (!evt?.newState) return;
            agentReported = true;
            agentListening = evt.newState === 'listening';
            resetTimer();
          });
          subscribe(session, 'state_change', (state: unknown) => {
            if (agentReported || typeof state !== 'string') return;
            const listening = state === 'listening';
            if (listening === agentListening) return;
            agentListening = listening;
            resetTimer();
          });
          subscribe(session, 'user_state_changed', (evt: Partial<VoiceSessionEventMap['user_state_changed']> | undefined) => {
            if (!evt?.newState) return;
            userSpeaking = evt.newState === 'speaking';
            resetTimer();
          });
          subscribe(session, 'conversation_item_added', (evt: Partial<VoiceSessionEventMap['conversation_item_added']> | undefined) => {
            if (isUserTurn(evt)) resetTimer();
          });
        } else {
          subscribe(session, 'speech_start', resetTimer);
          subscribe(session, 'turn_complete', resetTimer);
        }
        resetTimer(); // Start the initial timer at once while the agent listens.
      }

      // -- Abort signal (barge-in or parent cancellation) ------------------
      // If the abort reason is a VoiceInterruptError, we reject the Promise
      // (the caller's catch block converts it to exitReason: 'interrupted').
      // For any other abort reason (e.g. parent timeout), we resolve normally
      // with reason: 'interrupted'.
      const onAbort = (): void => {
        const reason = controller.signal.reason;
        if (reason instanceof VoiceInterruptError) {
          failWith(reason);
        } else {
          settleWith({ reason: 'interrupted' });
        }
      };
      controller.signal.addEventListener('abort', onAbort, { once: true });
      releases.push(() => controller.signal.removeEventListener('abort', onAbort));

      // -- Already over ----------------------------------------------------
      // An abort that came before the race, and a call that ended before the
      // node started, fire nothing more: the race settles at once, once every
      // listener above is in place, so that settling releases them all.
      if (controller.signal.aborted) {
        onAbort();
      } else if ((events === 'session' && readsClosed(session)) || readsClosed(transport)) {
        settleWith({ reason: 'hangup' });
      }
    });
  }
}
