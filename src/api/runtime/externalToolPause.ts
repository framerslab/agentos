/**
 * @fileoverview The rule that stops a turn for the host. The turn and each tool-result continuation decide with it
 * whether the GMI's output waits on calls the host runs; the chunk transformer reads with it which request the GMI
 * streamed reaches the host, and the turn which requests for host calls the GMI streamed wait for its output and which
 * one the host reads.
 * @module backend/agentos/api/runtime/externalToolPause
 */

import { GMIOutputChunkType } from '../../cognition/substrate/IGMI';
import type { GMIOutput, GMIOutputChunk, GMIPausedTurn, ToolCallRequest } from '../../cognition/substrate/IGMI';
import type { ConversationContext } from '../../core/conversation/ConversationContext';
import type { ConversationMessage } from '../../core/conversation/ConversationMessage';
import { turnContentText } from '../../cognition/substrate/turnContent';
import { AGENTOS_PENDING_EXTERNAL_TOOL_REQUEST_METADATA_KEY as requestKey, type AgentOSPendingExternalToolRequest } from '../types/AgentOSExternalToolRequest';
import type { ProcessingOptions } from '../types/AgentOSInput';
import type { AgentOSToolCallExecutionMode } from '../types/AgentOSResponse';

/** The JSON completion settings a turn keeps across restarts. */
export type SavedTurnOptions = Pick<ProcessingOptions,
  'temperature' | 'topP' | 'maxTokens' | 'responseFormat' | 'maxToolCallIterations' | 'preferredModelId' | 'preferredProviderId'
>;

/** Leave the signal, reply checker and host callbacks on the live stream. */
export function savedTurnOptions(options: SavedTurnOptions = {}): SavedTurnOptions {
  const { temperature, topP, maxTokens, responseFormat, maxToolCallIterations, preferredModelId, preferredProviderId } = options;
  return {
    ...(temperature !== undefined ? { temperature } : {}),
    ...(topP !== undefined ? { topP } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(responseFormat ? { responseFormat } : {}),
    ...(maxToolCallIterations !== undefined ? { maxToolCallIterations } : {}),
    ...(preferredModelId ? { preferredModelId } : {}),
    ...(preferredProviderId ? { preferredProviderId } : {}),
  };
}

/** What the continuation reads beside the host's request. */
interface PauseRecord {
  /** The turn that stopped for these calls. */
  turn?: GMIPausedTurn;
  /** The output guards have yet to release the request. */
  awaitingClearance?: boolean;
  /** The reservation settled at the first pause. */
  spend?: { operationId: string; attempt?: number };
}

/** A pause as the runtime keeps it. */
export type HeldPause = AgentOSPendingExternalToolRequest & PauseRecord;

/** The request as the host gets it: the calls to run and whose they are. */
export function requestOf({ turn: _turn, awaitingClearance: _held, spend: _spend, ...request }: HeldPause): AgentOSPendingExternalToolRequest {
  return structuredClone(request);
}

function forStorage(record: PauseRecord): PauseRecord {
  const { turn } = record;
  if (!turn?.messages.some(message => Array.isArray(message.content))) return record;
  const messages = turn.messages.map(message => Array.isArray(message.content)
    ? { ...message, content: turnContentText(message.content) } : message);
  return { ...record, turn: { ...turn, messages } };
}

/** Keep the request public and the turn private. Append-only messages already carry their request. */
export function setPause(context: ConversationContext, pause?: HeldPause, persist = false, messageId?: string): void {
  if (messageId === undefined) context.setMetadata(requestKey, pause && requestOf(pause));
  const record: PauseRecord | undefined = pause && {
    turn: pause.turn, awaitingClearance: pause.awaitingClearance, spend: pause.spend,
  };
  context.setTurnRecord?.(record, persist && record ? forStorage(record) : undefined, messageId);
}

/** Read the request and its private record together, including requests saved without a record. */
export function pauseIn(context: ConversationContext, message?: Readonly<ConversationMessage>): HeldPause | undefined {
  const request = message ? message.metadata?.[requestKey] : context.getMetadata?.(requestKey);
  return request ? { ...request, ...(context.getTurnRecord?.(message?.id) as PauseRecord | undefined) } : undefined;
}

/** Runs the calls from a claimed pause. @internal */
export type RunPendingCalls = (held: AgentOSPendingExternalToolRequest) => Promise<import('../types/AgentOSToolResult').AgentOSToolResultInput[]>;

/**
 * The calls a GMI's output stops its turn for: the host runs them and passes their results back through
 * `handleToolResult()`, `handleToolResults()` or `resumeExternalToolRequest()`. Only an output that is not final
 * (`isFinal: false`) and names at least one call stops the turn. A final output's `toolCalls` are the calls of the GMI's
 * own tool rounds, each one run or refused by the tool-call gate, with its result already in the GMI's history; the
 * turn reports them in `FINAL_RESPONSE.finalToolCalls` and never waits on them. An output that does not stop the turn
 * ends it, and a continuation, with `FINAL_RESPONSE`, whether it is marked final or not.
 *
 * @param output - The GMI's output for a turn or for a tool-result continuation.
 * @returns The calls the turn waits on, or undefined when the output does not stop the turn.
 */
export function externalToolPauseCalls(output: GMIOutput): ToolCallRequest[] | undefined {
  if (output.isFinal !== false || !Array.isArray(output.toolCalls) || output.toolCalls.length === 0) {
    return undefined;
  }
  return output.toolCalls;
}

/**
 * How the runtime stream reports a `TOOL_CALL_REQUEST` chunk a GMI streamed: `executionMode: 'external'` when the
 * chunk's metadata says so and `'internal'` otherwise, and `requiresExternalToolResult` as the metadata states it or,
 * when it states none, as the mode implies.
 *
 * @param metadata - The streamed chunk's metadata.
 * @returns The chunk's execution mode, and whether the host passes back results for its calls.
 */
export function toolCallChunkMode(metadata: Record<string, any> | undefined): {
  executionMode: AgentOSToolCallExecutionMode;
  requiresExternalToolResult: boolean;
} {
  const executionMode: AgentOSToolCallExecutionMode = metadata?.executionMode === 'external' ? 'external' : 'internal';
  return {
    executionMode,
    requiresExternalToolResult:
      typeof metadata?.requiresExternalToolResult === 'boolean'
        ? metadata.requiresExternalToolResult
        : executionMode === 'external',
  };
}

/**
 * The calls a `TOOL_CALL_REQUEST` chunk a GMI streamed names, when it names at least one. The runtime stream carries
 * only such a chunk: a request that names no call gives the host nothing to run, and a host stops reading at a request.
 *
 * @param chunk - A chunk the GMI streamed.
 * @returns The chunk's calls, or undefined when the chunk is no request or names no call.
 */
export function streamedToolCalls(chunk: GMIOutputChunk): ToolCallRequest[] | undefined {
  if (chunk.type !== GMIOutputChunkType.TOOL_CALL_REQUEST || !Array.isArray(chunk.content) || chunk.content.length === 0) {
    return undefined;
  }
  return chunk.content as ToolCallRequest[];
}

/**
 * Whether a chunk a GMI streamed is a request for calls the host runs and passes back, one the stream would report as
 * actionable (`isActionableToolCallRequestChunk()`). The host stops reading the turn's stream at such a chunk, so the
 * turn holds it until the GMI's output names the calls the turn stops for (`streamedRequestForPause()`). A chunk for a
 * call the GMI runs itself does not stop the host's read and streams as it comes, and a chunk that names no call never
 * reaches the host (`streamedToolCalls()`).
 *
 * @param chunk - A chunk the GMI streamed.
 * @returns Whether the stream reports the chunk as a `TOOL_CALL_REQUEST` with at least one call,
 *   `executionMode: 'external'` and `requiresExternalToolResult: true`.
 */
export function streamsActionableToolCalls(chunk: GMIOutputChunk): boolean {
  if (!streamedToolCalls(chunk)) {
    return false;
  }
  const mode = toolCallChunkMode(chunk.metadata);
  return mode.executionMode === 'external' && mode.requiresExternalToolResult;
}

/**
 * The request the GMI streamed that the host reads when its turn stops for `pauseCalls`: the one request for host calls
 * it streamed (`streamsActionableToolCalls()`), when that request names exactly the calls of `pauseCalls`, by id. The
 * host stops reading at the first request it acts on and runs only the calls it names, so any other set of streamed
 * requests (one that names part of the calls, one per call, one that names a call the turn does not stop for) gives way
 * to a request the turn builds for `pauseCalls`. The caller streams the request it picks with `pauseCalls` as its calls,
 * the calls as the turn saved them.
 *
 * @param streamed - The requests for host calls the GMI streamed during the turn, in order.
 * @param pauseCalls - The calls the turn stops for (`externalToolPauseCalls()`).
 * @returns The streamed request whose rationale and metadata the host's request keeps, or undefined when the turn
 *   streams a request of its own.
 */
export function streamedRequestForPause(
  streamed: readonly GMIOutputChunk[],
  pauseCalls: readonly ToolCallRequest[],
): GMIOutputChunk | undefined {
  if (streamed.length !== 1) {
    return undefined;
  }
  const calls = streamedToolCalls(streamed[0]!);
  if (!calls) {
    return undefined;
  }
  const streamedIds = new Set(calls.map((call) => call.id));
  const pauseIds = new Set(pauseCalls.map((call) => call.id));
  const namesExactly =
    streamedIds.size === calls.length &&
    pauseIds.size === pauseCalls.length &&
    streamedIds.size === pauseIds.size &&
    [...streamedIds].every((id) => pauseIds.has(id));
  return namesExactly ? streamed[0] : undefined;
}
