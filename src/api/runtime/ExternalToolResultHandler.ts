/**
 * @fileoverview Handles external tool result processing for the AgentOS orchestrator.
 *
 * This class encapsulates all logic related to receiving external tool results,
 * feeding them back into the GMI for continued processing, persisting pending
 * external tool requests, and managing the resume-from-persisted-state flow.
 *
 * Extracted from AgentOSOrchestrator to reduce its surface area and improve
 * testability of the external tool continuation path.
 *
 * @module backend/agentos/api/ExternalToolResultHandler
 */

import type { StreamId } from '../../core/streaming/StreamingManager';
import type { StreamChunkEmitter } from './StreamChunkEmitter';
import type { AgentOSOrchestratorDependencies } from '../types/OrchestratorConfig';
import type { ProcessingOptions } from '../types/AgentOSInput';
import type { AgentOSToolResultInput } from '../types/AgentOSToolResult';
import {
  AGENTOS_PENDING_EXTERNAL_TOOL_REQUEST_METADATA_KEY as requestKey,
  type AgentOSPendingExternalToolRequest,
  type AgentOSResumeExternalToolRequestOptions,
} from '../types/AgentOSExternalToolRequest';
import {
  AgentOSResponseChunkType,
} from '../types/AgentOSResponse';
import type { ConversationContext } from '../../core/conversation/ConversationContext';
import { conversationFor } from '../../core/conversation/conversationOwner.js';
import { MessageRole, type ConversationMessage } from '../../core/conversation/ConversationMessage';
import { startTurnTimer, type TurnExecutionPipeline } from './TurnExecutionPipeline';
import type {
  IGMI,
  GMIOutput,
  GMIToolCallRefusal,
  GMIToolResultOptions,
  GMITurnInput,
  ToolCallRequest,
  ToolCallResult,
  ToolResultPayload,
} from '../../cognition/substrate/IGMI';
import { toolResultContent } from '../../cognition/substrate/ConversationHistoryManager';
import { GMIPrimeState } from '../../cognition/substrate/IGMI';
import type { RagRetrievedChunk } from '../../cognition/rag/IRetrievalAugmentor';
import { refusedToolCallResult } from '../../cognition/substrate/toolCallGate';
import type { GuardrailToolCallGate } from '../../safety/guardrails/guardrailDispatcher';
import {
  isTurnOrPersonaStructured,
  type PremiseTurnCoordinator,
} from './premiseTurnCoordinator';
import { gmiToolCallGateFor } from './toolCallGate';
import { externalToolPauseCalls, pauseIn, setPause, requestOf, savedTurnOptions, type HeldPause, type RunPendingCalls } from './externalToolPause';
import { pauseCurrentTurn } from './sessionTurns';
import { hostApplicationNote } from './applicationNote';
import { addReplyToConversation, finalResponseFieldsOf, keepPausedMemoryRecall, memoryRecallFieldOf } from './turnFinalResponse';
import { GMIError, GMIErrorCode } from '../../core/utils/errors.js';
import { SchemaChecks, checkValue, type SchemaCheck } from '../../core/utils/schemaChecks.js';
import { snapshotPersonaDetails } from '../../orchestration/turn-planner/helpers';
import {
  withAgentOSSpan,
  recordAgentOSToolResultMetrics,
  recordAgentOSUsageMetrics,
} from '../../safety/evaluation/observability/otel';
import { ORGANIZATION_ID_METADATA_KEY } from '../../core/conversation/LongTermMemoryPolicy';
import { createContentSafeConsole } from '../../core/logging/contentSafeConsole.js';

/** This module's fixed diagnostic origin; no runtime name enters telemetry. */
const console = createContentSafeConsole('runtime');

/** State kept while the turn or its continuation has a stream. */
export interface ActiveStreamContext {
  gmi: IGMI;
  userId: string;
  sessionId: string;
  personaId: string;
  conversationId: string;
  organizationId?: string;
  conversationContext: ConversationContext;
  userApiKeys?: Record<string, string>;
  processingOptions?: ProcessingOptions;
  /** A saved turn can require structured output even when the host did not restore its schema. */
  structured?: boolean;
  languageNegotiation?: any;
  /**
   * The sources the stream's turn retrieved, as the stream announced them (`METADATA_UPDATE.updates.ragSources`);
   * unset while it announced none. A continuation of the turn gives them to a GMI that does not hold them.
   */
  ragSources?: RagRetrievedChunk[];
  /**
   * The recall capture the stream announced for its turn (`METADATA_UPDATE.updates.memorySources`): the continuation's
   * FINAL_RESPONSE carries it as `memoryRecall`, as the turn's would have. A resumed stream announced none.
   */
  streamedMemoryRecall?: import('../../cognition/memory/retrieval/recall/capture.js').MemoryRecallCapture;
  /** Emit internal-only `__guardrailMemoryContext` updates when output guardrails are active on this stream. */
  emitGuardrailMemory?: boolean;
  /** The prepared prompt and live resources stay on the stream. */
  preparedInput?: GMITurnInput;
  /** The opaque feedback belongs to the retrieval that prepared this prompt. */
  retrievalFeedback?: { queryText: string; feedbackPayload: unknown };
  spend?: HeldPause['spend'];
  /**
   * The output guardrails' tool-call gate of the stream: the one its turn ran with, or for a resumed stream the one
   * the resume was given, else the paused stream's. A continuation of the stream given no gate of its own is judged
   * with it, on whatever GMI it runs, since a GMI given the paused turn after another conversation's turn, or built
   * again for it, keeps no gate of the paused turn.
   */
  toolCallGate?: GuardrailToolCallGate;
  /**
   * The host's note for the stream's turn (`AgentOSInput.applicationNote`), trimmed: the one its turn was given, or
   * for a resumed stream the one the resume was given, else the paused stream's. A continuation of the stream sends it
   * on whatever GMI it runs, since one GMI serves every conversation of a session and keeps no note between calls.
   * Unset when the turn has none.
   */
  applicationNote?: string;
}

/** Whether `gmi` was shut down or is shutting down, so it continues nothing. */
function isShutDown(gmi: IGMI): boolean {
  const state = typeof gmi.getCurrentState === 'function' ? gmi.getCurrentState() : undefined;
  return state === GMIPrimeState.SHUTTING_DOWN || state === GMIPrimeState.SHUTDOWN;
}

/** The history a conversation holds, as a turn's prompt reads it: every message but errors and thoughts. */
function storedHistoryOf(conversationContext: ConversationContext) {
  return conversationContext.getHistory?.(undefined, [MessageRole.ERROR, MessageRole.THOUGHT]) ?? [];
}

/**
 * Callback signature for processing GMI output after tool results.
 * The orchestrator or GMIChunkTransformer implements this and supplies
 * it during construction so this handler stays decoupled from those classes.
 */
export type ProcessGMIOutputCallback = (
  streamId: string,
  streamContext: ActiveStreamContext,
  gmiOutput: GMIOutput,
  isContinuation: boolean,
) => Promise<void>;

/** Builds metadata payload attached to TOOL_CALL_REQUEST chunks. */
function buildToolCallChunkMetadata(
  streamContext: ActiveStreamContext,
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  const metadata: Record<string, unknown> = {
    sessionId: streamContext.sessionId,
    conversationId: streamContext.conversationId,
    ...extra,
  };
  if (streamContext.organizationId) {
    metadata.organizationId = streamContext.organizationId;
  }
  return metadata;
}

/**
 * Whether `held`, the pending request a conversation holds, is the pause `given` names: the one its stream saved for
 * the same calls. A snapshot read before its pause was answered, dropped or replaced names none the conversation holds.
 */
function isHeldPendingRequest(
  held: HeldPause | undefined,
  given: AgentOSPendingExternalToolRequest,
): held is HeldPause {
  if (!held || held.streamId !== given.streamId || held.sessionId !== given.sessionId ||
    held.conversationId !== given.conversationId || held.userId !== given.userId || held.personaId !== given.personaId ||
    held.requestedAt !== given.requestedAt ||
    !Array.isArray(held.toolCalls) || !Array.isArray(given.toolCalls)) {
    return false;
  }
  return (
    held.toolCalls.length > 0 &&
    held.toolCalls.length === given.toolCalls.length &&
    held.toolCalls.every((call, index) => call.id === given.toolCalls[index]?.id)
  );
}

/** The key a resume takes a pause under: the pause's conversation and the stream that saved it. */
function pauseKeyOf(pendingRequest: AgentOSPendingExternalToolRequest): string {
  return `${pendingRequest.conversationId}\u0000${pendingRequest.streamId}`;
}

/**
 * Whether each of `toolResults` answers a call of `pendingRequest`, a pause that holds at least one call: the results a
 * pause waits on, on its stream and on a resume alike.
 */
function answersCallsOf(
  pendingRequest: AgentOSPendingExternalToolRequest,
  toolResults: readonly AgentOSToolResultInput[],
): boolean {
  const calls = Array.isArray(pendingRequest.toolCalls) ? pendingRequest.toolCalls : [];
  const remaining = new Map(calls.map(call => [call.id, call.name]));
  return toolResults.length > 0 && toolResults.every(result =>
    remaining.get(result.toolCallId) === result.toolName && remaining.delete(result.toolCallId));
}

function failedAnswer(call: ToolCallRequest, code: string, message: string): ToolCallResult {
  const error = { code, message };
  return { toolCallId: call.id, toolName: call.name, output: error, isError: true, errorDetails: error };
}

/** Match by id, then keep the assistant's order even when the host left a call out. */
function orderedAnswers(pause: HeldPause, results: AgentOSToolResultInput[]): ToolCallResult[] {
  const byId = new Map(results.map(result => [result.toolCallId, result]));
  return pause.toolCalls.map(call => {
    const result = byId.get(call.id);
    if (!result) return failedAnswer(call, EXTERNAL_TOOL_NOT_RUN_CODE,
      `The host passed back results for this pause without one for '${call.name}', so the call has none.`);
    if (!result.isSuccess) return failedAnswer(call, 'EXTERNAL_TOOL_ERROR',
      result.errorMessage || `External tool '${call.name}' execution failed.`);
    return { toolCallId: call.id, toolName: call.name, output: result.toolOutput, isError: false };
  });
}

function toolResultMessage(
  result: ToolCallResult,
  personaId: string | undefined,
): Parameters<ConversationContext['addMessage']>[0] {
  return {
    role: MessageRole.TOOL,
    content: toolResultContent(result),
    tool_call_id: result.toolCallId,
    name: result.toolName,
    metadata: {
      agentPersonaId: personaId,
      source: result.errorDetails?.code === EXTERNAL_TOOL_NOT_RUN_CODE ? 'agentos_tool_call_not_run' : 'agentos_tool_result',
      isSuccess: !result.isError,
    },
  };
}

const staleResumeMessage = 'The pending tool request was answered, dropped, replaced or is being resumed already.';

/** The details of the error that refuses a resume of `pendingRequest`. */
function staleResumeDetails(pendingRequest: AgentOSPendingExternalToolRequest): Record<string, unknown> {
  return {
    conversationId: pendingRequest.conversationId,
    streamId: pendingRequest.streamId,
    toolCallIds: Array.isArray(pendingRequest.toolCalls) ? pendingRequest.toolCalls.map((call) => call.id) : [],
  };
}

/** The code of the tool result that answers a call of a pause that never got its result. */
export const EXTERNAL_TOOL_NOT_RUN_CODE = 'EXTERNAL_TOOL_NOT_RUN';

/** Records, for each of `calls`, a tool result that says why the call has no result, worded as the GMI words a failed result. */
function answerAsNotRun(
  conversationContext: ConversationContext,
  calls: readonly ToolCallRequest[],
  personaId: string | undefined,
  why: (call: ToolCallRequest) => string,
): void {
  const messages = conversationContext.getAllMessages();
  for (const call of calls) {
    // A provider refuses an answer whose call the conversation no longer holds.
    if (!messages.some((message) => message.tool_calls?.some((asked) => asked.id === call.id))) continue;
    conversationContext.addMessage(toolResultMessage(failedAnswer(call, EXTERNAL_TOOL_NOT_RUN_CODE, why(call)), personaId));
  }
}

/**
 * Finds the last open round. An append-only store has the snapshot on the message alone.
 * A newer round can reuse a call id, so only answers after its own message count.
 */
export function openPauseOf(context: ConversationContext | null | undefined, includeHeld = false) {
  if (!context) return undefined;
  const stored = pauseIn(context);
  const messages = context?.getAllMessages?.() ?? [];
  const answered = new Set<string>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === MessageRole.TOOL && message.tool_call_id) answered.add(message.tool_call_id);
    // A request held for the guards counts while nothing follows it. Its round comes next, and a short history can drop
    // that round and keep this message.
    if (message.role === MessageRole.THOUGHT && i < messages.length - 1) continue;
    const snapshot = pauseIn(context, message);
    // A store that can update the conversation's row keeps the pause there alone.
    const saved = snapshot ?? (message.role === MessageRole.ASSISTANT && stored?.toolCalls?.every(
      call => message.tool_calls?.some(declared => declared.id === call.id),
    ) ? stored : undefined);
    if (!saved) continue;
    const open = saved.toolCalls.filter(call => !answered.has(call.id));
    if (!open.length || (saved.awaitingClearance && !includeHeld)) return undefined;
    return open.length === saved.toolCalls.length ? saved : { ...saved, toolCalls: open };
  }
  if (stored?.awaitingClearance && !includeHeld) return undefined;
  return stored?.toolCalls?.every(call => answered.has(call.id)) ? undefined : stored;
}

/**
 * @class ExternalToolResultHandler
 * @description
 * Manages the full lifecycle of external tool result handling:
 *
 * 1. **orchestrateToolResult / orchestrateToolResults** - Receives one or more
 *    tool results, persists them to conversation history, feeds them into the
 *    GMI via `handleToolResult` / `handleToolResults`, and processes the
 *    resulting GMI output for further tool calls or final responses.
 *
 * 2. **resumeToolResultsInternal** - Re-hydrates a stream context from a
 *    persisted `AgentOSPendingExternalToolRequest` after process restart and
 *    continues the GMI with the results on a new stream, as the paused
 *    stream's own continuation does.
 *
 * 3. **buildPendingExternalToolRequest / persistPendingExternalToolRequest /
 *    clearPendingExternalToolRequest** - Construct, persist, and clear the
 *    conversation-metadata snapshot that enables cross-restart recovery.
 *
 * All chunk emission is delegated to the shared {@link StreamChunkEmitter}.
 */
export class ExternalToolResultHandler {
  /** The pauses being resumed, by conversation and stream, until their resumes end. */
  private readonly resumingPauses = new Set<string>();

  /**
   * The streams an output guardrail blocked whose pause is being dropped, with the number of drops under way for each.
   * From the verdict until the drop ends, the pause such a stream saves is neither offered, resumed nor continued.
   */
  private readonly blockedStreams = new Map<string, number>();

  /** Compiled output-schema validators for host-run tool results. */
  private readonly outputSchemaChecks = new SchemaChecks({ allErrors: true, coerceTypes: true, useDefaults: true, strict: false });

  /**
   * Creates an ExternalToolResultHandler.
   *
   * @param activeStreamContexts - Shared mutable map of active stream contexts
   *   (same reference held by the orchestrator). This handler reads and writes
   *   entries to coordinate stream lifecycle with the orchestrator.
   * @param chunks - Delegate for assembling and emitting response chunks.
   * @param dependencies - Injected service dependencies (gmiManager,
   *   conversationManager, streamingManager, etc.).
   * @param enableConversationalPersistence - Whether to persist messages to
   *   the ConversationContext store.
   * @param processGMIOutput - Callback invoked to transform a GMIOutput into
   *   response chunks after tool result processing.
   * @param resolveOrganizationContext - Callback to resolve tenant org context.
   */
  constructor(
    private readonly activeStreamContexts: Map<string, ActiveStreamContext>,
    private readonly chunks: StreamChunkEmitter,
    private readonly dependencies: AgentOSOrchestratorDependencies,
    private readonly enableConversationalPersistence: boolean,
    private processGMIOutputCallback: ProcessGMIOutputCallback,
    private readonly resolveOrganizationContext: (inputOrganizationId: unknown) => string | undefined,
    private readonly pipeline: () => TurnExecutionPipeline,
    private readonly timeoutMs?: number,
  ) {}

  /**
   * Replaces the processGMIOutput callback after construction.
   * Used when the GMIChunkTransformer is created after this handler and the
   * orchestrator needs to re-wire the callback.
   *
   * @param cb - The new callback.
   */
  setProcessGMIOutputCallback(cb: ProcessGMIOutputCallback): void {
    this.processGMIOutputCallback = cb;
  }

  /**
   * Validates each successful host-run tool result against the registered tool's `outputSchema`
   * using the same Ajv compilation and coercion rules as `ToolExecutor.executeTool`.
   */
  private async validateHostToolAnswers(answers: ToolCallResult[]): Promise<ToolCallResult[]> {
    const getTool = this.dependencies.toolOrchestrator?.getTool?.bind(this.dependencies.toolOrchestrator);
    if (!getTool) return answers;
    const validated: ToolCallResult[] = [];
    for (const answer of answers) {
      if (answer.isError || answer.output === undefined) {
        validated.push(answer);
        continue;
      }
      const tool = await getTool(answer.toolName).catch(() => undefined);
      if (!tool?.outputSchema) {
        validated.push(answer);
        continue;
      }
      let validateOutput: SchemaCheck;
      try {
        validateOutput = this.outputSchemaChecks.check(tool.outputSchema);
      } catch (schemaError: any) {
        const msg = `The output schema of tool '${tool.name}' does not compile: ${schemaError?.message ?? String(schemaError)}`;
        const details = { code: GMIErrorCode.CONFIGURATION_ERROR, message: msg };
        validated.push({
          toolCallId: answer.toolCallId,
          toolName: answer.toolName,
          output: details,
          isError: true,
          errorDetails: details,
        });
        continue;
      }
      const checked = checkValue(validateOutput, answer.output);
      if (!checked.valid) {
        const outputErrorMsg = `Tool '${tool.name}' produced output that failed its defined output schema validation.`;
        const outputValidationErrors = Array.isArray(validateOutput.errors)
          ? validateOutput.errors.map(err => ({
              path: err.instancePath,
              message: err.message,
              params: err.params,
            }))
          : [];
        const details = {
          code: GMIErrorCode.TOOL_ERROR,
          message: outputErrorMsg,
          outputValidationWarning: outputErrorMsg,
          outputValidationErrors,
        };
        validated.push({
          toolCallId: answer.toolCallId,
          toolName: answer.toolName,
          output: details,
          isError: true,
          errorDetails: details,
        });
        continue;
      }
      validated.push(checked.value !== answer.output ? { ...answer, output: checked.value } : answer);
    }
    return validated;
  }

  // ---------------------------------------------------------------------------
  // orchestrateToolResult (single)
  // ---------------------------------------------------------------------------

  /**
   * Handles the result of a single external tool execution by delegating to
   * {@link orchestrateToolResults}.
   *
   * @param agentOSStreamId - The orchestrator stream ID.
   * @param toolCallId - ID of the tool call being responded to.
   * @param toolName - Name of the tool.
   * @param toolOutput - The output produced by the tool.
   * @param isSuccess - Whether the tool execution succeeded.
   * @param errorMessage - Optional error message if the tool failed.
   */
  async orchestrateToolResult(
    agentOSStreamId: StreamId,
    toolCallId: string,
    toolName: string,
    toolOutput: any,
    isSuccess: boolean,
    errorMessage?: string,
  ): Promise<void> {
    return this.orchestrateToolResults(agentOSStreamId, [
      { toolCallId, toolName, toolOutput, isSuccess, errorMessage },
    ]);
  }

  // ---------------------------------------------------------------------------
  // orchestrateToolResults (batch)
  // ---------------------------------------------------------------------------

  /**
   * Handles one or more external tool results, feeds them into the GMI, and
   * processes the resulting output. Manages persistence, error recovery, and
   * further tool-call chaining. The results continue the stream only while the
   * conversation holds the pause the stream saved and each result answers one
   * of its calls. Another delivery cannot take the same pause.
   *
   * @param agentOSStreamId - The orchestrator stream ID.
   * @param toolResults - Array of tool results to process.
   * @param toolCallGate - The output guardrails' tool-call gate, which the GMI asks before each call it runs itself in
   *   the continuation.
   * @param onContinuationTaken - Lets the caller claim the conversation before this continuation takes its pause.
   * @throws {GMIError} If the stream context is missing or processing fails; `INVALID_STATE`, with nothing changed,
   *   when an output guardrail blocked the stream or the stream does not wait on every one of the results.
   */
  async orchestrateToolResults(
    agentOSStreamId: StreamId,
    toolResults: AgentOSToolResultInput[],
    toolCallGate?: GuardrailToolCallGate,
    onContinuationTaken?: (conversationId: string) => void,
    emitGuardrailMemory?: boolean,
    premiseCoordinator?: PremiseTurnCoordinator,
    releaseHostClaim?: () => void,
  ): Promise<void> {
    if (!Array.isArray(toolResults) || toolResults.length === 0) {
      throw new GMIError(
        'At least one tool result is required to continue the stream.',
        GMIErrorCode.VALIDATION_ERROR,
        { agentOSStreamId },
      );
    }

    const streamContext = this.activeStreamContexts.get(agentOSStreamId);
    if (!streamContext) {
      const errMsg = 'Received a tool result for an inactive stream.';
      console.error(errMsg);
      throw new GMIError(errMsg, GMIErrorCode.RESOURCE_NOT_FOUND, {
        agentOSStreamId,
        toolResults: toolResults.map((tr) => ({
          toolCallId: tr.toolCallId,
          toolName: tr.toolName,
        })),
      });
    }
    if (this.isBlockedStream(agentOSStreamId)) {
      // the stream's turn runs on after the block, and the pause it saves is dropped when the turn ends
      const errMsg =
        `Orchestrator: An output guardrail blocked stream ${agentOSStreamId}, so tool results do not continue it.`;
      console.warn(errMsg);
      throw new GMIError(errMsg, GMIErrorCode.INVALID_STATE, {
        agentOSStreamId,
        toolResults: toolResults.map((tr) => ({
          toolCallId: tr.toolCallId,
          toolName: tr.toolName,
        })),
      });
    }
    // Deleted while the host ran the calls: saving their results would write the conversation back.
    const { conversationContext } = streamContext;
    if (this.enableConversationalPersistence && conversationContext &&
        this.dependencies.conversationManager.isConversationDeleted?.(conversationContext.sessionId)) {
      throw new GMIError(staleResumeMessage, GMIErrorCode.INVALID_STATE);
    }
    releaseHostClaim?.();
    const takenPause = this.takeStreamPause(agentOSStreamId, streamContext, toolResults, onContinuationTaken);
    streamContext.emitGuardrailMemory = Boolean(emitGuardrailMemory || premiseCoordinator);

    try {
      await this.continueWithToolResults(
        agentOSStreamId, streamContext, takenPause, toolResults, toolCallGate, premiseCoordinator,
      );
    } finally {
      this.resumingPauses.delete(pauseKeyOf(takenPause));
    }
  }

  /**
   * Takes the pause `agentOSStreamId` stopped for, for results the host passes on the stream. The conversation's
   * pending request must be one this stream saved, each result must answer one of its calls, and no resume may hold
   * it. The pending request is cleared at once, before the continuation waits on anything, so a second delivery of the
   * results on the stream and a resume of the pause's snapshot find none.
   *
   * @throws {GMIError} `INVALID_STATE` when the stream does not wait on every call the results answer: its pause was
   *   continued, resumed on another stream, ended by a newer turn or replaced by its next pause, or a result answers a
   *   call the pause does not hold. The pending request and the stream are left as they are.
   * @returns The pause taken.
   */
  private takeStreamPause(
    agentOSStreamId: StreamId,
    streamContext: ActiveStreamContext,
    toolResults: AgentOSToolResultInput[],
    onContinuationTaken?: (conversationId: string) => void,
  ): HeldPause {
    const { conversationContext } = streamContext;
    const held = openPauseOf(conversationContext);
    const streamPause = held !== undefined && held.streamId === agentOSStreamId ? held : undefined;
    if (
      !streamPause ||
      !answersCallsOf(streamPause, toolResults) ||
      this.resumingPauses.has(pauseKeyOf(streamPause))
    ) {
      const errMsg =
        `Orchestrator: Stream ${agentOSStreamId} does not wait on every one of these tool results: the pause it stopped ` +
        'for was continued, resumed, ended by a newer turn or replaced, or does not hold every call they answer, so they ' +
        'do not continue it.';
      console.warn(errMsg);
      throw new GMIError(errMsg, GMIErrorCode.INVALID_STATE, {
        agentOSStreamId,
        toolResults: toolResults.map((tr) => ({
          toolCallId: tr.toolCallId,
          toolName: tr.toolName,
        })),
        pendingToolCallIds:
          streamPause && Array.isArray(streamPause.toolCalls) ? streamPause.toolCalls.map((call) => call.id) : [],
      });
    }
    onContinuationTaken?.(streamContext.conversationId);
    this.resumingPauses.add(pauseKeyOf(streamPause));
    return streamPause;
  }

  /** Save all answers together before continuing. A failed save leaves the pause available for a retry. */
  private async continueWithToolResults(
    agentOSStreamId: StreamId,
    streamContext: ActiveStreamContext,
    takenPause: HeldPause,
    toolResults: AgentOSToolResultInput[],
    toolCallGate?: GuardrailToolCallGate,
    premiseCoordinator?: PremiseTurnCoordinator,
  ): Promise<void> {
    const startedAt = Date.now();
    const { userId, personaId, conversationContext, userApiKeys } = streamContext;
    // the GMI the turn paused on, until the continuation knows the GMI it runs on
    let gmi = streamContext.gmi;
    let gmiInstanceIdForChunks = gmi.getGMIId();
    const metricToolName =
      toolResults.length === 1 ? toolResults[0].toolName : '__batch_external_tools__';
    const metricToolSuccess = toolResults.every((tr) => tr.isSuccess);

    const timer = startTurnTimer(this.timeoutMs);
    let resultsRecorded = false;

    try {
      await withAgentOSSpan('agentos.tool_result', async (span) => {
        span?.setAttribute('agentos.stream_id', agentOSStreamId);
        span?.setAttribute('agentos.gmi_id', gmiInstanceIdForChunks);
        span?.setAttribute('agentos.tool_result_count', toolResults.length);
        span?.setAttribute(
          'agentos.tool_call_ids',
          JSON.stringify(toolResults.map((tr) => tr.toolCallId)),
        );
        span?.setAttribute(
          'agentos.tool_names',
          JSON.stringify(toolResults.map((tr) => tr.toolName)),
        );
        span?.setAttribute('agentos.tool_success', metricToolSuccess);

        try {
          // The results' messages are built before anything is stored, so a result the conversation cannot record
          // fails the continuation with the pause as it was.
          const answers = await this.validateHostToolAnswers(orderedAnswers(takenPause, toolResults));
          const resultMessages =
            this.enableConversationalPersistence && conversationContext
              ? answers.map(answer => toolResultMessage(answer, personaId))
              : [];
          gmi = await this.gmiForContinuation(streamContext, takenPause);
          gmiInstanceIdForChunks = gmi.getGMIId();
          span?.setAttribute('agentos.gmi_id', gmiInstanceIdForChunks);
          // the gate the continuation was given, else the one the stream's turn ran with: the GMI may hold no gate of
          // the paused turn, having dropped another conversation's turn's or been built again for the continuation
          const continuationGate = gmiToolCallGateFor(
            toolCallGate ?? streamContext.toolCallGate,
            agentOSStreamId,
            gmiInstanceIdForChunks,
            streamContext,
          );
          const { applicationNote, processingOptions } = streamContext;
          const continuation = await this.prepareContinuation(agentOSStreamId, streamContext, takenPause, timer.signal);
          const continuationOptions: GMIToolResultOptions = {
            ...(continuation ? { continuation } : {}),
            hostRunsTools: true,
            options: processingOptions,
            ...(continuationGate ? { toolCallGate: continuationGate } : {}),
            ...(applicationNote ? { applicationNote } : {}),
            ...(premiseCoordinator
              ? {
                  onMemoryContextReady: (info) => {
                    premiseCoordinator.onMemoryContextReady(info);
                    void this.chunks
                      .pushChunk(
                        agentOSStreamId,
                        AgentOSResponseChunkType.METADATA_UPDATE,
                        gmiInstanceIdForChunks,
                        personaId,
                        false,
                        {
                          updates: {
                            __guardrailMemoryContext: info.memoryContext ?? '',
                          },
                        },
                      )
                      .catch(() => undefined);
                    if (info.ragSources && info.ragSources.length > 0) {
                      void this.chunks
                        .pushChunk(
                          agentOSStreamId,
                          AgentOSResponseChunkType.METADATA_UPDATE,
                          gmiInstanceIdForChunks,
                          personaId,
                          false,
                          {
                            updates: {
                              ragSources: info.ragSources,
                            },
                          },
                        )
                        .catch(() => undefined);
                    }
                  },
                  onTurnReply: (_canRepair, draftText) => premiseCoordinator.onTurnReply(draftText ?? ''),
                }
              : {}),
          };
          await this.saveChange(conversationContext, () => {
            setPause(conversationContext, undefined);
            for (const message of resultMessages) conversationContext.addMessage(message);
          });
          resultsRecorded = true;
          for (const toolResult of toolResults) {
            const answer = answers.find(item => item.toolCallId === toolResult.toolCallId);
            const emittedOutput = toolResult.isSuccess && answer ? answer.output : toolResult.toolOutput;
            const emittedSuccess = toolResult.isSuccess && answer ? !answer.isError : toolResult.isSuccess;
            const emittedError = toolResult.isSuccess && answer?.isError
              ? (answer.errorDetails?.message ?? `Tool '${toolResult.toolName}' output failed schema validation.`)
              : toolResult.errorMessage;
            await this.chunks.pushChunk(
              agentOSStreamId,
              AgentOSResponseChunkType.TOOL_RESULT_EMISSION,
              gmiInstanceIdForChunks,
              personaId,
              false,
              {
                toolCallId: toolResult.toolCallId, toolName: toolResult.toolName, toolResult: emittedOutput,
                isSuccess: emittedSuccess, errorMessage: emittedError,
              },
            );
          }

          // Feed tool results into the GMI.
          const gmiOutputAfterTool: GMIOutput = await withAgentOSSpan(
            'agentos.gmi.handle_tool_result',
            async (child) => {
              child?.setAttribute('agentos.stream_id', agentOSStreamId);
              child?.setAttribute('agentos.tool_result_count', toolResults.length);
              child?.setAttribute(
                'agentos.tool_call_ids',
                JSON.stringify(toolResults.map((tr) => tr.toolCallId)),
              );
              child?.setAttribute(
                'agentos.tool_names',
                JSON.stringify(toolResults.map((tr) => tr.toolName)),
              );
              child?.setAttribute('agentos.tool_success', metricToolSuccess);

              // A batch answers every call, including those the host left out.
              if (toolResults.length > 1 || (answers.length > 1 && gmi.handleToolResults)) {
                if (!gmi.handleToolResults) {
                  throw new GMIError(
                    `GMI ${gmiInstanceIdForChunks} does not support batched external tool continuation.`,
                    GMIErrorCode.INVALID_STATE,
                    {
                      agentOSStreamId,
                      gmiInstanceId: gmiInstanceIdForChunks,
                      toolResults: toolResults.map((tr) => ({
                        toolCallId: tr.toolCallId,
                        toolName: tr.toolName,
                      })),
                    },
                  );
                }

                return gmi.handleToolResults(
                  answers,
                  userId,
                  userApiKeys || {},
                  continuationOptions,
                );
              }

              // Single tool result path.
              const [toolResult] = toolResults;
              const answer = answers.find(item => item.toolCallId === toolResult.toolCallId)!;
              const toolResultPayload: ToolResultPayload = answer.isError
                ? { type: 'error', error: answer.errorDetails }
                : { type: 'success', result: answer.output };

              return gmi.handleToolResult(
                toolResult.toolCallId,
                toolResult.toolName,
                toolResultPayload,
                userId,
                userApiKeys || {},
                continuationOptions,
              );
            },
          );

          await this.recordContinuationUsage(takenPause, gmiOutputAfterTool);
          // Process the GMI output (sources, text, ui commands, errors). The continuation's own end follows here.
          await this.processGMIOutputCallback(agentOSStreamId, streamContext, gmiOutputAfterTool, true);

          if (gmiOutputAfterTool.error) {
            if (!gmiOutputAfterTool.isFinal) {
              this.activeStreamContexts.delete(agentOSStreamId);
              await this.dependencies.streamingManager.closeStream(
                agentOSStreamId,
                `GMI reported an error: ${gmiOutputAfterTool.error.message}`,
              );
            }
            return;
          }

          // Handle further tool calls or finalization. The continuation stops for the host by the turn's rule, so the
          // calls a final output lists, which the GMI ran or refused itself, end the turn with the final response.
          const pauseCalls = externalToolPauseCalls(gmiOutputAfterTool);
          if (pauseCalls) {
            keepPausedMemoryRecall(gmiOutputAfterTool, streamContext);
            const pending = await this.persistPendingExternalToolRequest(
              agentOSStreamId, streamContext, gmiInstanceIdForChunks, pauseCalls, gmiOutputAfterTool,
              'Agent requires further tool execution.',
            );
            if (!pending.awaitingClearance) pauseCurrentTurn(streamContext.conversationId);
            await this.chunks.pushChunk(
              agentOSStreamId,
              AgentOSResponseChunkType.TOOL_CALL_REQUEST,
              gmiInstanceIdForChunks,
              personaId,
              false,
              {
                toolCalls: structuredClone(pending.toolCalls),
                rationale: pending.rationale,
                executionMode: 'external',
                requiresExternalToolResult: true,
                metadata: buildToolCallChunkMetadata(streamContext),
              },
            );
          } else {
            await this.pipeline().recordRetrievalFeedback(streamContext, gmiOutputAfterTool.responseText);
            // An output that does not stop for the host ends the continuation as it ends a turn, marked final or not:
            // the conversation keeps the reply, and one FINAL_RESPONSE carries what the turn's would.
            if (this.enableConversationalPersistence && conversationContext) {
              try {
                addReplyToConversation(conversationContext, gmiOutputAfterTool, personaId);
                await withAgentOSSpan('agentos.conversation.save', async (child) => {
                  child?.setAttribute('agentos.stage', 'assistant_output_after_tool');
                  child?.setAttribute('agentos.stream_id', agentOSStreamId);
                  await this.dependencies.conversationManager.saveConversation(conversationContext);
                });
              } catch (persistError) {
                console.warn('The reply after the tool result could not be saved.', persistError);
              }
            }

            // Push final response and clean up.
            await this.chunks.pushChunk(
              agentOSStreamId,
              AgentOSResponseChunkType.FINAL_RESPONSE,
              gmiInstanceIdForChunks,
              personaId,
              true,
              {
                ...finalResponseFieldsOf(gmiOutputAfterTool),
                ...memoryRecallFieldOf(gmiOutputAfterTool, streamContext),
                updatedConversationContext: conversationFor(
                  conversationContext,
                  streamContext.userId,
                  this.dependencies.conversationManager?.sharedConversationsAllowed,
                ),
                activePersonaDetails: snapshotPersonaDetails(gmi.getPersona?.()),
              },
            );
            this.activeStreamContexts.delete(agentOSStreamId);
            await this.dependencies.streamingManager.closeStream(
              agentOSStreamId,
              'Tool processing complete and final response generated.',
            );
          }
        } catch (error: any) {
          const gmiErr =
            GMIError.wrap?.(
              error,
              GMIErrorCode.TOOL_ERROR,
              `Error in orchestrateToolResult for stream ${agentOSStreamId}`,
            ) ||
            new GMIError(
              `Error in orchestrateToolResult for stream ${agentOSStreamId}: ${error.message}`,
              GMIErrorCode.TOOL_ERROR,
              error,
            );
          console.error('The turn could not continue with the tool results.', gmiErr);
          if (resultsRecorded) {
            await this.endPauseOfFailedStream(agentOSStreamId, conversationContext, personaId);
          }
          await this.chunks.pushError(
            agentOSStreamId,
            personaId,
            gmiInstanceIdForChunks,
            gmiErr.code,
            gmiErr.message,
            gmiErr.details,
          );
          this.activeStreamContexts.delete(agentOSStreamId);
          await this.dependencies.streamingManager.closeStream(
            agentOSStreamId,
            'Critical error during tool result processing.',
          );
          throw gmiErr;
        }
      });

      recordAgentOSToolResultMetrics({
        durationMs: Date.now() - startedAt,
        status: 'ok',
        toolName: metricToolName,
        toolSuccess: metricToolSuccess,
      });
    } catch (error) {
      recordAgentOSToolResultMetrics({
        durationMs: Date.now() - startedAt,
        status: 'error',
        toolName: metricToolName,
        toolSuccess: metricToolSuccess,
      });
      throw error;
    } finally {
      timer.clear();
    }
  }

  private async recordContinuationUsage(pause: HeldPause, output: GMIOutput): Promise<void> {
    const before = pause.turn?.usage;
    const total = output.usage;
    if (!total || !before) return;
    const usage = {
      totalTokens: total.totalTokens - before.totalTokens,
      promptTokens: total.promptTokens - before.promptTokens,
      completionTokens: total.completionTokens - before.completionTokens,
      ...(total.totalCostUSD !== undefined ? { totalCostUSD: total.totalCostUSD - (before.totalCostUSD ?? 0) } : {}),
      ...(total.cacheReadTokens !== undefined ? { cacheReadTokens: total.cacheReadTokens - (before.cacheReadTokens ?? 0) } : {}),
      ...(total.cacheCreationTokens !== undefined ? { cacheCreationTokens: total.cacheCreationTokens - (before.cacheCreationTokens ?? 0) } : {}),
    };
    if (!usage.totalTokens && !usage.totalCostUSD && !usage.cacheReadTokens && !usage.cacheCreationTokens) return;
    recordAgentOSUsageMetrics({ usage, status: output.error ? 'error' : 'ok', personaId: pause.personaId });
    if (!pause.spend || !this.dependencies.spendMeter) return;
    try {
      await this.dependencies.spendMeter.settle({
        ...pause.spend, outcome: 'consumed', usage, continuationTotal: total,
      });
    } catch (settleError) {
      console.warn('The spend meter could not record continuation usage.', settleError);
    }
  }

  /** Reacquire the persona if its GMI retired while the host ran the tool. */
  private async gmiForContinuation(streamContext: ActiveStreamContext, pause: HeldPause): Promise<IGMI> {
    const { conversationId } = streamContext;
    let gmi = streamContext.gmi;
    if (isShutDown(gmi)) {
      if (!pause.turn && storedHistoryOf(streamContext.conversationContext).length === 0) {
        const message =
          'The GMI shut down and the conversation holds no ' +
          'history of the paused turn to continue it on another GMI, so the results do not continue it.';
        console.warn('AgentOSOrchestrator: refused results of a paused turn: its GMI was shut down and its conversation holds no history.');
        throw new GMIError(message, GMIErrorCode.INVALID_STATE, { conversationId, gmiInstanceId: gmi.getGMIId() });
      }
      const acquired = await this.dependencies.gmiManager.getOrCreateGMIForSession(
        streamContext.userId,
        streamContext.sessionId,
        streamContext.personaId,
        conversationId,
        streamContext.processingOptions?.preferredModelId,
        streamContext.processingOptions?.preferredProviderId,
        streamContext.userApiKeys,
        undefined,
        // the turn's resolved organization, '' for none, as the turn pipeline passed it for the turn: a GMI built here
        // binds its learner as the GMI the turn paused on was bound
        streamContext.organizationId ?? '',
      );
      gmi = acquired.gmi;
      if (isShutDown(gmi)) {
        // the manager waits for a GMI it deactivates before it gives the session another; one shut down without it
        // continues nothing either
        const message =
          'The replacement GMI has shut down and cannot continue the turn.';
        console.warn(`AgentOSOrchestrator: ${message}`);
        throw new GMIError(message, GMIErrorCode.INVALID_STATE, { conversationId, gmiInstanceId: gmi.getGMIId() });
      }
      streamContext.gmi = gmi;
    }
    if (!pause.turn) {
      // Legacy snapshots have only the stored conversation.
      let history = storedHistoryOf(streamContext.conversationContext) as ConversationMessage[];
      const rounds = streamContext.preparedInput?.metadata?.runtimeRounds;
      if (history.length && rounds?.length) history = [...history.slice(0, -1), ...rounds, history[history.length - 1]];
      if (history.length) gmi.hydrateConversationHistory?.(history);
      gmi.hydrateTurnContext?.({
        sessionId: streamContext.sessionId, conversationId, organizationId: streamContext.organizationId,
        ...(streamContext.ragSources ? { ragSources: streamContext.ragSources } : {}),
      });
    }
    return gmi;
  }

  private async prepareContinuation(
    streamId: string, stream: ActiveStreamContext, pause: HeldPause, signal?: AbortSignal,
  ): Promise<GMITurnInput | undefined> {
    const turn = pause.turn;
    if (!turn) return undefined;
    const previous = stream.preparedInput?.metadata;
    const options = stream.processingOptions ?? turn.options;
    const input: GMITurnInput = {
      interactionId: turn.interactionId, sessionId: stream.sessionId, userId: stream.userId,
      type: turn.inputType, content: turn.messages[0].content ?? '',
      userContextOverride: turn.userContextOverride, taskContextOverride: turn.taskContextOverride,
      metadata: {
        conversationId: stream.conversationId, organizationId: stream.organizationId,
        pausedTurn: turn, turnTime: turn.turnTime, inputMessageId: turn.inputMessageId,
        mode: turn.mode, skillPromptContext: turn.skillPromptContext,
        capabilityDiscovery: turn.capabilityDiscovery, executionPolicy: turn.executionPolicy,
        options: { ...options, abortSignal: signal },
        ...(previous ? {
          prepared: previous.prepared, conversationHistoryForPrompt: previous.conversationHistoryForPrompt,
          longTermMemoryPolicy: previous.longTermMemoryPolicy,
          rollingSummary: previous.rollingSummary, promptProfile: previous.promptProfile,
          longTermMemoryContext: previous.longTermMemoryContext, recalled: previous.recalled,
        } : {}),
      },
    };
    if (!previous) await this.pipeline().preparePrompt(streamId, stream, input, undefined, signal);
    stream.preparedInput = input;
    return input;
  }

  /** Messages and metadata move together, including when the store refuses the write. */
  private async saveChange(context: ConversationContext, change: () => void): Promise<void> {
    const undo = context.checkpoint?.();
    try {
      change();
      if (this.enableConversationalPersistence) await this.dependencies.conversationManager.saveConversation(context);
    } catch (error) {
      undo?.();
      throw error;
    }
  }

  // ---------------------------------------------------------------------------
  // Resume from persisted state
  // ---------------------------------------------------------------------------

  /** Reserve this pause before calling the host. Only the stored request supplies the calls and arguments. */
  async claimPendingExternalToolRequest(
    given: AgentOSPendingExternalToolRequest | StreamId,
    results: AgentOSToolResultInput[] | RunPendingCalls,
    options: AgentOSResumeExternalToolRequestOptions,
    onContinuationTaken?: (conversationId: string) => void,
    releaseHostClaim?: () => void,
  ) {
    const conversation = typeof given === 'string'
      ? this.activeStreamContexts.get(given)?.conversationContext
      : await this.dependencies.conversationManager.getConversation(given.conversationId);
    const heldRequest = openPauseOf(conversation);
    const pendingRequest = typeof given === 'string' ? heldRequest : given;
    if (!pendingRequest || (typeof given === 'string' && pendingRequest.streamId !== given)) {
      throw new GMIError(staleResumeMessage, GMIErrorCode.INVALID_STATE);
    }
    const key = pauseKeyOf(pendingRequest);
    releaseHostClaim?.();
    if (
      !isHeldPendingRequest(heldRequest, pendingRequest) ||
      this.isBlockedStream(pendingRequest.streamId) ||
      this.resumingPauses.has(key)
    ) {
      const message = staleResumeMessage;
      console.warn(`AgentOSOrchestrator: ${message}`);
      throw new GMIError(message, GMIErrorCode.INVALID_STATE, staleResumeDetails(pendingRequest));
    }
    const validate = (answers: AgentOSToolResultInput[]) => {
      if (!answersCallsOf(heldRequest, answers)) {
        throw new GMIError('Each result must answer a different pending call by id and name.',
          GMIErrorCode.INVALID_STATE, staleResumeDetails(pendingRequest));
      }
      return answers;
    };
    if (typeof results !== 'function') validate(results);
    else if (typeof given !== 'string') {
      this.resolveOrganizationContext(options.organizationId ?? conversation?.getMetadata(ORGANIZATION_ID_METADATA_KEY));
    }
    onContinuationTaken?.(heldRequest.conversationId);
    this.resumingPauses.add(key);
    let released = false;
    const release = () => {
      if (!released) this.resumingPauses.delete(key);
      released = true;
    };
    try {
      const toolResults = typeof results === 'function' ? validate(await results(requestOf(heldRequest))) : results;
      return { request: heldRequest, toolResults, release };
    } catch (error) {
      release();
      throw error;
    }
  }

  /**
   * Holds `agentOSStreamId` as a stream an output guardrail blocked until the
   * returned release is called. Meanwhile the pause the stream saves is not
   * offered (`getPendingExternalToolRequest()` returns `null` for it), a resume
   * of it is refused, and tool results do not continue the stream.
   *
   * @param agentOSStreamId - The stream the guardrail blocked.
   * @returns The release, called once the stream's pause is dropped or found absent.
   */
  holdBlockedStream(agentOSStreamId: string): () => void {
    this.blockedStreams.set(agentOSStreamId, (this.blockedStreams.get(agentOSStreamId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const holds = (this.blockedStreams.get(agentOSStreamId) ?? 1) - 1;
      if (holds > 0) {
        this.blockedStreams.set(agentOSStreamId, holds);
      } else {
        this.blockedStreams.delete(agentOSStreamId);
      }
    };
  }

  /** Whether an output guardrail blocked `agentOSStreamId` and the pause it saves is being dropped. */
  isBlockedStream(agentOSStreamId: string): boolean {
    return this.blockedStreams.has(agentOSStreamId);
  }

  /**
   * Check the claimed request again after acquiring the GMI. A refused organization
   * leaves the pause open. The continuation saves the answers before giving them to the GMI.
   *
   * @param agentOSStreamId - Fresh stream ID allocated by the orchestrator.
   * @param pendingRequest - The persisted pending request snapshot.
   * @param toolResults - Tool results to feed back.
   * @param options - Runtime-only options for resumption (API keys, model prefs).
   * @param toolCallGate - The output guardrails' tool-call gate, passed on to the continuation.
   */
  async resumeToolResultsInternal(
    agentOSStreamId: StreamId,
    pendingRequest: AgentOSPendingExternalToolRequest,
    toolResults: AgentOSToolResultInput[],
    options: AgentOSResumeExternalToolRequestOptions,
    toolCallGate?: GuardrailToolCallGate,
    emitGuardrailMemory?: boolean,
    premiseCoordinator?: PremiseTurnCoordinator,
  ): Promise<void> {
    if (!Array.isArray(toolResults) || toolResults.length === 0) {
      throw new GMIError(
        'At least one tool result is required to resume an external tool request.',
        GMIErrorCode.VALIDATION_ERROR,
        { agentOSStreamId, conversationId: pendingRequest.conversationId },
      );
    }

    const gmiResult = await withAgentOSSpan('agentos.gmi.resume_get_or_create', async (span) => {
      span?.setAttribute('agentos.user_id', pendingRequest.userId);
      span?.setAttribute('agentos.session_id', pendingRequest.sessionId);
      span?.setAttribute('agentos.conversation_id', pendingRequest.conversationId);
      span?.setAttribute('agentos.persona_id', pendingRequest.personaId);
      return this.dependencies.gmiManager.getOrCreateGMIForSession(
        pendingRequest.userId,
        pendingRequest.sessionId,
        pendingRequest.personaId,
        pendingRequest.conversationId,
        options.preferredModelId ?? (options.preferredProviderId ? undefined : pendingRequest.preferredModelId),
        options.preferredProviderId ?? (options.preferredModelId ? undefined : pendingRequest.preferredProviderId),
        options.userApiKeys,
      );
    });

    const gmi = gmiResult.gmi;
    const conversationContext = gmiResult.conversationContext;

    // The conversation may have moved on while the GMI was being acquired.
    const heldRequest = openPauseOf(conversationContext);
    if (!isHeldPendingRequest(heldRequest, pendingRequest) || this.isBlockedStream(pendingRequest.streamId)) {
      const message = staleResumeMessage;
      console.warn(`AgentOSOrchestrator: ${message}`);
      await this.chunks.pushError(
        agentOSStreamId,
        pendingRequest.personaId,
        pendingRequest.gmiInstanceId,
        GMIErrorCode.INVALID_STATE,
        message,
        staleResumeDetails(pendingRequest),
      );
      await this.dependencies.streamingManager.closeStream(agentOSStreamId, 'The pending tool request is no longer current.');
      return;
    }
    // what can refuse the resume (an organization the runtime refuses) runs here, in the same step as the check and
    // before the take, so a refused resume leaves the pause as it was
    const streamContext = this.openResumedStream(
      agentOSStreamId,
      heldRequest,
      options,
      gmi,
      conversationContext,
      toolCallGate,
      emitGuardrailMemory || Boolean(premiseCoordinator),
    );
    // the pause goes on on this stream, so the stream that stopped for it ends and no result on it continues it again
    await this.endPausedStream(
      pendingRequest.streamId,
      agentOSStreamId,
      `The pending tool request was resumed on stream ${agentOSStreamId}.`,
    );

    await this.chunks.pushChunk(
      agentOSStreamId,
      AgentOSResponseChunkType.SYSTEM_PROGRESS,
      gmi.getGMIId(),
      streamContext.personaId,
      false,
      {
        message: 'Resuming the turn with the tool results.',
        progressPercentage: 10,
      },
    );

    await this.continueWithToolResults(
      agentOSStreamId,
      streamContext,
      heldRequest,
      toolResults,
      toolCallGate,
      premiseCoordinator,
    );
  }

  /**
   * Ends the pause `agentOSStreamId` saved before the turn or the continuation on it failed: the host never read the
   * request for its calls, so each call no tool message answers is answered as not run (code `EXTERNAL_TOOL_NOT_RUN`)
   * and the pending request is cleared, as a new turn ends a pause, and the conversation is saved when persistence is
   * on. A pause another stream saved is left as it is. Nothing here throws: a store that refuses the save is logged,
   * and the conversation's next save stores the end of the pause.
   *
   * @param agentOSStreamId - The stream that failed.
   * @param conversationContext - The stream's conversation, or `undefined` before the turn acquired it (no-op).
   * @param personaId - The persona the not-run results are recorded for.
   */
  async endPauseOfFailedStream(
    agentOSStreamId: StreamId,
    conversationContext: ConversationContext | undefined,
    personaId: string | undefined,
  ): Promise<void> {
    const pause = openPauseOf(conversationContext, true);
    if (!conversationContext || !pause || pause.streamId !== agentOSStreamId) {
      return;
    }
    if (this.enableConversationalPersistence) {
      this.materializeHeldMessage(conversationContext, pause);
      answerAsNotRun(
        conversationContext,
        pause.toolCalls,
        personaId,
        (call) => `The runtime failed before it asked the host to run '${call.name}', so the call has no result.`,
      );
    }
    setPause(conversationContext, undefined);
    if (this.enableConversationalPersistence) {
      try {
        await withAgentOSSpan('agentos.conversation.save', async (span) => {
          span?.setAttribute('agentos.stage', 'end_pending_external_tool_request_after_failure');
          span?.setAttribute('agentos.stream_id', agentOSStreamId);
          await this.dependencies.conversationManager.saveConversation(conversationContext);
        });
      } catch (persistError) {
        console.warn('The end of the failed turn could not be saved.', persistError);
      }
    }
  }

  /** Ends `pausedStreamId`, the stream a pause was saved on, unless it is `currentStreamId` or has ended already. */
  private async endPausedStream(pausedStreamId: string, currentStreamId: string, reason: string): Promise<void> {
    if (pausedStreamId === currentStreamId || !this.activeStreamContexts.has(pausedStreamId)) {
      return;
    }
    this.activeStreamContexts.delete(pausedStreamId);
    try {
      await this.dependencies.streamingManager.closeStream(pausedStreamId, reason);
    } catch (closeError) {
      console.warn('The previous stream could not be closed.', closeError);
    }
  }

  /** Apply new runtime options over the saved settings and reuse live preparation when available. */
  private openResumedStream(
    agentOSStreamId: StreamId,
    pendingRequest: HeldPause,
    options: AgentOSResumeExternalToolRequestOptions,
    gmi: IGMI,
    conversationContext: ConversationContext,
    toolCallGate?: GuardrailToolCallGate,
    emitGuardrailMemory?: boolean,
  ): ActiveStreamContext {
    const currentPersonaId = gmi.getCurrentPrimaryPersonaId();
    const storedOrganizationId = conversationContext.getMetadata(ORGANIZATION_ID_METADATA_KEY);
    const resolvedOrganizationId = this.resolveOrganizationContext(
      options.organizationId ?? storedOrganizationId,
    );
    // the pause never stores the turn's note: the resume's own (a blank one sends none), else the paused stream's while
    // this process holds it
    const applicationNote =
      options.applicationNote !== undefined
        ? hostApplicationNote(options.applicationNote)
        : this.activeStreamContexts.get(pendingRequest.streamId)?.applicationNote;

    const live = this.activeStreamContexts.get(pendingRequest.streamId);
    const pausedOptions = live?.processingOptions;
    const streamContext: ActiveStreamContext = {
      gmi,
      userId: pendingRequest.userId,
      sessionId: pendingRequest.sessionId,
      personaId: currentPersonaId,
      conversationId: conversationContext.sessionId,
      organizationId: resolvedOrganizationId,
      conversationContext,
      userApiKeys: options.userApiKeys,
      structured: pendingRequest.structured,
      processingOptions: {
        ...savedTurnOptions(pendingRequest),
        ...pausedOptions,
        // An explicit model selection replaces the pair, even when the resume names just one of them.
        ...(options.preferredModelId || options.preferredProviderId
          ? { preferredModelId: options.preferredModelId, preferredProviderId: options.preferredProviderId }
          : {}),
        ...(options.structuredReply ? { structuredReply: options.structuredReply } : {}),
      },
      ...(emitGuardrailMemory ? { emitGuardrailMemory: true } : {}),
      preparedInput: live?.organizationId === resolvedOrganizationId ? live?.preparedInput : undefined,
      retrievalFeedback: live?.organizationId === resolvedOrganizationId ? live?.retrievalFeedback : undefined,
      spend: pendingRequest.spend,
      ragSources: live?.ragSources,
      streamedMemoryRecall: live?.streamedMemoryRecall,
      toolCallGate: toolCallGate ?? this.activeStreamContexts.get(pendingRequest.streamId)?.toolCallGate,
      ...(applicationNote ? { applicationNote } : {}),
    };
    this.activeStreamContexts.set(agentOSStreamId, streamContext);

    return streamContext;
  }

  // ---------------------------------------------------------------------------
  // Pending external tool request management
  // ---------------------------------------------------------------------------

  /**
   * Constructs a pending external tool request snapshot without persisting it.
   *
   * @param agentOSStreamId - Current stream ID.
   * @param streamContext - Active stream context.
   * @param gmiInstanceId - GMI instance identifier.
   * @param toolCalls - Tool calls that require external execution.
   * @param rationale - Optional rationale text from the agent.
   * @returns The constructed pending request object.
   */
  buildPendingExternalToolRequest(
    agentOSStreamId: string,
    streamContext: ActiveStreamContext,
    gmiInstanceId: string,
    toolCalls: ToolCallRequest[],
    rationale?: string,
  ): AgentOSPendingExternalToolRequest {
    let personaDefaults:
      | { responseFormat?: unknown; customModelParams?: Record<string, unknown> }
      | undefined;
    try {
      personaDefaults = streamContext.gmi?.getPersona?.()?.defaultModelCompletionOptions as
        | { responseFormat?: unknown; customModelParams?: Record<string, unknown> }
        | undefined;
    } catch {
      personaDefaults = undefined;
    }
    const isStructured = streamContext.structured || isTurnOrPersonaStructured(streamContext.processingOptions, personaDefaults);
    return {
      streamId: agentOSStreamId,
      sessionId: streamContext.sessionId,
      conversationId: streamContext.conversationId,
      userId: streamContext.userId,
      personaId: streamContext.personaId,
      gmiInstanceId,
      toolCalls,
      rationale,
      requestedAt: new Date().toISOString(),
      ...savedTurnOptions(streamContext.processingOptions),
      ...(isStructured ? { structured: true } : {}),
    };
  }

  /** Write the call message and its recovery record in the same save. */
  async persistPendingExternalToolRequest(
    streamId: string,
    stream: ActiveStreamContext,
    gmiInstanceId: string,
    toolCalls: ToolCallRequest[],
    output: GMIOutput,
    fallback: string,
  ): Promise<HeldPause> {
    const { conversationContext: context } = stream;
    const guarded = stream.emitGuardrailMemory === true;
    const rationale = guarded ? 'The turn is waiting for a tool result.' : output.responseText || fallback;
    const pending: HeldPause = this.buildPendingExternalToolRequest(streamId, stream, gmiInstanceId, toolCalls, rationale);
    if (stream.spend) pending.spend = stream.spend;
    if (output.pausedTurn) {
      pending.turn = output.pausedTurn;
      if (guarded) {
        // Only the guarded stream can supply the text of this part of the turn.
        stream.preparedInput?.metadata?.prepared?.setReleasedText?.(null);
        const start = stream.preparedInput?.metadata?.pausedTurn?.messages.length ?? 0;
        pending.turn = {
          ...pending.turn,
          messages: pending.turn.messages.map((message, index) =>
            index >= start && message.role === 'assistant' ? { ...message, content: null } : message),
        };
      }
    }
    if (guarded) pending.awaitingClearance = true;
    // The caller gets a separate snapshot. Changes to it cannot change the checked arguments.
    const saved: HeldPause = JSON.parse(JSON.stringify(pending));
    const release = this.holdBlockedStream(streamId);
    await this.saveChange(context, () => {
      if (this.enableConversationalPersistence) {
        if (guarded && this.dependencies.conversationManager.appendOnlyPersistence) {
          // The store cannot edit a message. Append the visible round only once its text is known.
          const message = context.addMessage({ role: MessageRole.THOUGHT, content: '', metadata: { [requestKey]: requestOf(saved) } });
          setPause(context, saved, true, message.id);
        } else {
          this.addPauseMessage(context, saved, guarded ? null : output.responseText || null);
        }
      }
      setPause(context, saved, this.enableConversationalPersistence);
    }).finally(release);
    return saved;
  }

  private addPauseMessage(context: ConversationContext, pause: HeldPause, text: string | null): void {
    const appendOnly = this.dependencies.conversationManager.appendOnlyPersistence;
    const message = context.addMessage({
      role: MessageRole.ASSISTANT, content: text, tool_calls: pause.toolCalls,
      metadata: {
        agentPersonaId: pause.personaId, source: 'agentos_output_tool_calls',
        // An append-only store writes no row after the first, so there the message keeps the pause.
        ...(appendOnly ? { [requestKey]: requestOf(pause) } : {}),
      },
    });
    if (appendOnly) setPause(context, pause, true, message.id);
  }

  /** An append-only store records the verdict by appending the assistant message. */
  private materializeHeldMessage(context: ConversationContext, pause: HeldPause): void {
    if (this.enableConversationalPersistence && this.dependencies.conversationManager.appendOnlyPersistence &&
        context.getLastMessage()?.role === MessageRole.THOUGHT) this.addPauseMessage(context, pause, null);
  }

  /** The guard wrapper has released the request and the text the host actually read. */
  async clearForHost(streamId: string, text: string): Promise<void> {
    const stream = this.activeStreamContexts.get(streamId);
    const context = stream?.conversationContext;
    const held = openPauseOf(context, true);
    if (!context || !held || held.streamId !== streamId || this.isBlockedStream(streamId)) {
      throw new GMIError(staleResumeMessage, GMIErrorCode.INVALID_STATE);
    }
    if (!held.awaitingClearance) return;
    const cleared = structuredClone(held);
    delete cleared.awaitingClearance;
    const setReleasedText = stream?.preparedInput?.metadata?.prepared?.setReleasedText;
    if (cleared.turn && setReleasedText) setReleasedText(text || null, cleared.turn.messages);
    else {
      const assistant = cleared.turn?.messages.slice().reverse().find(message => message.role === 'assistant');
      if (assistant) assistant.content = text || null;
    }
    const release = this.holdBlockedStream(streamId);
    try {
      await this.saveChange(context, () => {
        if (this.enableConversationalPersistence) {
          const last = context.getLastMessage();
          if (last?.role === MessageRole.THOUGHT) this.addPauseMessage(context, cleared, text || null);
          // A short history can have dropped the message already.
          else if (last?.tool_calls?.some(call => call.id === cleared.toolCalls[0]?.id)) context.replaceMessageContent(last.id, text || null);
        }
        setPause(context, cleared, this.enableConversationalPersistence);
      });
      setReleasedText?.(text || null);
    } finally {
      release();
    }
  }

  /**
   * Drops the pause a stream saved after an output guardrail blocked the
   * stream. It acts only when the conversation's pending request was saved by
   * `agentOSStreamId` and, with `toolCallIds`, holds one of them: each call of
   * the pause is answered with a refused tool result, so the history answers
   * every call the pause's assistant message declared, the pending request is
   * cleared, and the stream's context is removed and the stream closed, so no
   * result for the calls can continue it. The conversation is saved when
   * persistence is on. The stream is closed whether or not the store takes the
   * save: a refused save rejects once the stream is closed, and the stored
   * conversation keeps the pause until the conversation is saved again.
   *
   * @param agentOSStreamId - The stream the guardrail blocked.
   * @param streamContext - The stream's context.
   * @param toolCallIds - The ids of the calls the block withheld, or undefined
   *   for a block that withheld none, which drops the stream's pause whatever
   *   calls it holds.
   * @param refusal - What the refused tool results say.
   * @returns Whether the pause was dropped.
   * @throws The store's error when it refuses the save, after the stream is closed.
   */
  async discardPendingExternalToolRequest(
    agentOSStreamId: string,
    streamContext: ActiveStreamContext,
    toolCallIds: readonly string[] | undefined,
    refusal: GMIToolCallRefusal,
  ): Promise<boolean> {
    const { conversationContext, personaId } = streamContext;
    const pending = openPauseOf(conversationContext, true);
    if (
      !pending ||
      pending.streamId !== agentOSStreamId ||
      !Array.isArray(pending.toolCalls) ||
      pending.toolCalls.length === 0 ||
      (toolCallIds !== undefined && !pending.toolCalls.some((call) => toolCallIds.includes(call.id)))
    ) {
      return false;
    }

    this.materializeHeldMessage(conversationContext, pending);
    // a conversation the runtime does not record holds no message of the pause to answer
    for (const call of this.enableConversationalPersistence ? pending.toolCalls : []) {
      const refused = refusedToolCallResult(call, refusal);
      conversationContext.addMessage({
        role: MessageRole.TOOL,
        // worded as the GMI words a refused result in its own history
        content: toolResultContent(refused),
        tool_call_id: call.id,
        name: call.name,
        metadata: {
          agentPersonaId: personaId,
          source: 'agentos_tool_call_refused',
          isSuccess: false,
        },
      });
    }
    setPause(conversationContext, undefined);
    // the stream goes before the save, so a store that refuses the save cannot leave the calls open on it
    this.activeStreamContexts.delete(agentOSStreamId);

    try {
      if (this.enableConversationalPersistence) {
        await withAgentOSSpan('agentos.conversation.save', async (span) => {
          span?.setAttribute('agentos.stage', 'discard_blocked_external_tool_request');
          span?.setAttribute('agentos.stream_id', agentOSStreamId);
          await this.dependencies.conversationManager.saveConversation(conversationContext);
        });
      }
    } finally {
      await this.dependencies.streamingManager.closeStream(
        agentOSStreamId,
        'An output guardrail blocked the stream, so the tool call it stopped for was dropped.',
      );
    }
    return true;
  }

  /**
   * Ends the pause a conversation holds when a new turn starts on it, before the
   * turn records its input. Each call of the pause that no tool message answers
   * yet is answered with a tool result that says the call never ran (code
   * `EXTERNAL_TOOL_NOT_RUN`), right after the pause's assistant message, so the
   * new turn's prompt holds no call without its result; the pending request is
   * cleared, and the stream that stopped for the pause is removed and closed, so
   * a result passed on it later continues nothing. A conversation the runtime
   * does not record holds no message of the pause, and gets none. The
   * conversation is saved when persistence is on. Nothing here throws: a store
   * that refuses the save is logged, and the turn saves the conversation again
   * when it records its input.
   *
   * @param conversationContext - The conversation the new turn runs on.
   * @param newStreamId - The new turn's stream.
   * @returns Whether a pause was ended.
   */
  async endPendingExternalToolRequestForNewTurn(
    conversationContext: ConversationContext | undefined,
    newStreamId: string,
  ): Promise<boolean> {
    const pending = openPauseOf(conversationContext, true);
    if (!conversationContext || !pending || pending.streamId === newStreamId) {
      return false;
    }

    if (this.enableConversationalPersistence) {
      this.materializeHeldMessage(conversationContext, pending);
      answerAsNotRun(
        conversationContext,
        pending.toolCalls,
        pending.personaId,
        (call) =>
          `A new turn started on the conversation before the host passed back the result of '${call.name}', so the ` +
          'call has none.',
      );
    }
    setPause(conversationContext, undefined);
    await this.endPausedStream(
      pending.streamId,
      newStreamId,
      'A new turn started on the conversation, so the tool call the stream stopped for never ran.',
    );

    if (this.enableConversationalPersistence) {
      try {
        await withAgentOSSpan('agentos.conversation.save', async (span) => {
          span?.setAttribute('agentos.stage', 'end_pending_external_tool_request');
          span?.setAttribute('agentos.stream_id', newStreamId);
          await this.dependencies.conversationManager.saveConversation(conversationContext);
        });
      } catch (persistError) {
        console.warn('The end of the abandoned pause could not be saved.', persistError);
      }
    }
    return true;
  }

  /**
   * Clears a previously persisted pending external tool request from
   * conversation metadata.
   *
   * @param conversationContext - The conversation context to clear, or
   *   `undefined` if no context is available (no-op).
   */
  async clearPendingExternalToolRequest(
    conversationContext: ConversationContext | undefined,
  ): Promise<void> {
    if (!conversationContext) {
      return;
    }
    if (!openPauseOf(conversationContext, true)) {
      return;
    }

    setPause(conversationContext, undefined);

    if (this.enableConversationalPersistence) {
      await withAgentOSSpan('agentos.conversation.save', async (span) => {
        span?.setAttribute('agentos.stage', 'clear_pending_external_tool_request');
        await this.dependencies.conversationManager.saveConversation(conversationContext);
      });
    }
  }
}
