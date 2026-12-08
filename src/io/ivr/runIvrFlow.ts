/**
 * @fileoverview Runs an IVR flow, a compiled graph of voice nodes, on a call session the host started: each voice node
 * runs on the session (a gather node through the gather runtime), and any other node on the default node executor.
 *
 * @module @framers/agentos/io/ivr/runIvrFlow
 */

import type { ILogger } from '../../core/logging/ILogger.js';
import type { GraphEvent } from '../../orchestration/events/GraphEvent.js';
import type { CompiledExecutionGraph, GraphNode, GraphState } from '../../orchestration/ir/types.js';
import type { NodeExecutionResult, NodeExecutorDeps } from '../../orchestration/runtime/NodeExecutor.js';
import type { VoicePipelineSession } from '../voice-pipeline/types.js';
import type { IIntentClassifier } from './types.js';

/** Options for {@link runIvrFlow}. */
export interface RunIvrFlowOptions {
  /**
   * The `VoicePipelineOrchestrator` that runs the session. Prompts go through the session's own `say()` and
   * `interrupt()` when it has them, as the session `createVoiceSession()` returns does; a session without them, as one
   * `startSession()` returns, has its prompts spoken and cut through the orchestrator (`say()`, `interrupt()`), which
   * under a call profile speaks through the call.
   */
  orchestrator?: unknown;
  /**
   * The call manager of a call whose keys come by webhook, with `callId`: its `call:gather` results (or, with
   * `callInput: 'dtmf'`, its `call:dtmf` keys) for that call are keys of the flow's gathers. Leave it out when the
   * session's transport reports the keys.
   */
  callManager?: { on(handler: (event: { type: string; callId: string; data?: unknown }) => void): () => void };
  /** The call whose keys `callManager` reports. */
  callId?: string;
  /** Which of the manager's events carry the keys (default `gather`). */
  callInput?: 'gather' | 'dtmf';
  /** A model fallback for speech no choice of a gather matched. */
  classifier?: IIntentClassifier;
  /** Receives the gathers' content-free warnings. */
  logger?: Pick<ILogger, 'warn'>;
  /** Ends the voice node that runs as `interrupted`. */
  signal?: AbortSignal;
  /** The graph's input (`{}` when left out; a `null` given is kept). */
  input?: unknown;
  /** Executors for the graph's other nodes, as `AgentGraph.compile({ deps })` takes them. */
  deps?: NodeExecutorDeps;
  /** Receives every graph event, the voice nodes' own included. */
  onEvent?(event: GraphEvent): void;
}

/** How an IVR flow ended. */
export interface IvrFlowResult {
  /**
   * The exit of the last node that reported one: a voice node's `exitReason` (`choice:<id>`, `max-tries`, `hangup`,
   * `completed`, ...); `error` when a node failed; `completed` when no node reported one.
   */
  exit: string;
  /** The ids of the nodes that ran, in order. */
  path: readonly string[];
}

/**
 * Runs a compiled graph on a started call session until the graph ends. Each voice node runs on the session: its
 * `state.scratch` holds the session (`voiceSession`), its transport (`voiceTransport`), with `orchestrator` a
 * `VoiceTransportAdapter` (`voiceAdapter`), and the options' call manager, classifier, logger and signal, so a gather
 * node plays its prompts, takes keys from the transport (or the call manager) and captures spoken answers. Those
 * references are given to each voice node and never written to the graph's own scratch or its checkpoints. A gather's
 * result reaches the next node as `scratch.gather`. A voice node with a `timeout` is aborted at that time, as
 * `options.signal` aborts it, and then fails with the node executor's timeout error, which the graph retries or
 * reports as `node_timeout`. Other nodes run on the default node executor with `deps`.
 *
 * The session is the host's: the flow neither starts nor stops it.
 *
 * @param session - The started session: one `createVoiceSession()` returned, or `VoicePipelineOrchestrator.startSession()`.
 * @param graph - The compiled graph: `AgentGraph.compile().toIR()`.
 * @param options - The orchestrator, the call manager for keys by webhook, a classifier, a logger, an abort signal.
 * @returns The last exit and the nodes that ran.
 *
 * @example
 * ```typescript
 * const graph = new AgentGraph({ input: z.object({}), scratch: z.object({}), artifacts: z.object({}) })
 *   .addNode('welcome', voiceNode('welcome', { mode: 'gather' }).gather({ prompt, choices }).on('choice:support', 'support').build())
 *   .addNode('support', voiceNode('support', { mode: 'speak-only', speakText: 'Connecting you to support.' }).build())
 *   .addEdge(START, 'welcome').addEdge('welcome', 'support').addEdge('support', END)
 *   .compile();
 * const { exit, path } = await runIvrFlow(session, graph.toIR(), { orchestrator });
 * ```
 */
export async function runIvrFlow(session: VoicePipelineSession, graph: CompiledExecutionGraph, options: RunIvrFlowOptions = {}): Promise<IvrFlowResult> {
  // The graph runtime loads when a flow first runs, so the IVR entry stays light for hosts that use its matcher alone.
  const [{ GraphRuntime }, { VoiceNodeExecutor }, { VoiceTransportAdapter }, { createDefaultNodeExecutor }, { InMemoryCheckpointStore }] = await Promise.all([
    import('../../orchestration/runtime/GraphRuntime.js'),
    import('../../orchestration/runtime/VoiceNodeExecutor.js'),
    import('../../orchestration/runtime/VoiceTransportAdapter.js'),
    import('../../orchestration/runtime/DefaultNodeExecutor.js'),
    import('../../orchestration/checkpoint/InMemoryCheckpointStore.js'),
  ]);
  const sink = (event: GraphEvent): void => {
    try {
      options.onEvent?.(event);
    } catch {
      // A listener that throws stops nothing in the call.
    }
  };

  const call: Record<string, unknown> = { voiceSession: session, voiceTransport: session.transport };
  if (options.orchestrator) {
    const adapter = new VoiceTransportAdapter({}, session.transport, sink, { session, orchestrator: options.orchestrator });
    const seed: Partial<GraphState> = { scratch: {} };
    await adapter.init(seed);
    Object.assign(call, seed.scratch);
  }
  if (options.callManager && options.callId !== undefined) {
    Object.assign(call, { voiceCallManager: options.callManager, voiceCallId: options.callId, voiceCallInput: options.callInput ?? 'gather' });
  }
  if (options.classifier) call.ivrClassifier = options.classifier;
  if (options.logger) call.ivrLogger = options.logger;
  if (options.signal) call.abortSignal = options.signal;

  const voice = new VoiceNodeExecutor(sink);
  /**
   * Runs a voice node on the call. A node with a `timeout` gets a signal of its own, aborted at that time or with
   * `options.signal`: the node stops, its gather's listeners, timers and turn capture released and its prompt cut,
   * before the timeout is reported, so the next node finds the session free.
   */
  const runVoice = async (node: GraphNode, state: Partial<GraphState>): Promise<NodeExecutionResult> => {
    const scratch = { ...(state.scratch ?? {}), ...call };
    if (!node.timeout) return voice.execute(node, { ...state, scratch } as Partial<GraphState>);
    const limit = new AbortController();
    const parent = options.signal;
    const onParentAbort = (): void => limit.abort(parent?.reason);
    if (parent?.aborted) limit.abort(parent.reason);
    else parent?.addEventListener('abort', onParentAbort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      limit.abort(new Error(`Node ${node.id} timeout`));
    }, node.timeout);
    try {
      const result = await voice.execute(node, { ...state, scratch: { ...scratch, abortSignal: limit.signal } } as Partial<GraphState>);
      // The same failure as the node executor's own timeout, which the graph runtime reads as a timeout.
      return timedOut ? { success: false, error: `Node ${node.id} timeout after ${node.timeout}ms` } : result;
    } finally {
      clearTimeout(timer);
      parent?.removeEventListener('abort', onParentAbort);
    }
  };
  const others = createDefaultNodeExecutor({}, options.deps ?? {});
  const runtime = new GraphRuntime({
    checkpointStore: new InMemoryCheckpointStore(),
    nodeExecutor: {
      execute: (node: GraphNode, state: Partial<GraphState>) =>
        node.executorConfig.type === 'voice' ? runVoice(node, state) : others.execute(node, state),
    },
  });

  const path: string[] = [];
  let exit = 'completed';
  for await (const event of runtime.stream(graph, options.input === undefined ? {} : options.input)) {
    sink(event);
    if (event.type === 'node_start') path.push(event.nodeId);
    else if (event.type === 'node_end') {
      const reason = (event.output as { exitReason?: unknown } | null | undefined)?.exitReason;
      if (typeof reason === 'string') exit = reason;
    } else if (event.type === 'error') exit = 'error';
  }
  return { exit, path };
}
