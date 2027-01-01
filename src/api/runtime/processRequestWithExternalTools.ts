import type { AgentOSInput } from '../types/AgentOSInput';
import type { AgentOSPendingExternalToolRequest } from '../types/AgentOSExternalToolRequest';
import type { AgentOSToolResultInput } from '../types/AgentOSToolResult';
import {
  isActionableToolCallRequestChunk,
  type AgentOSActionableToolCallRequestChunk,
  type AgentOSResponse,
} from '../types/AgentOSResponse';
import type { IAgentOS } from '../interfaces/IAgentOS';
import type { ToolCallRequest } from '../../cognition/substrate/IGMI';
import { AgentOSServiceError } from '../errors';
import { GMIErrorCode } from '../../core/utils/errors.js';

export interface AgentOSExternalToolHandlerContext {
  agentos: Pick<IAgentOS, 'handleToolResult'> &
    Partial<Pick<IAgentOS, 'handleToolResults'>>;
  streamId: string;
  requestChunk: AgentOSActionableToolCallRequestChunk;
  toolCall: ToolCallRequest;
}

export interface AgentOSExternalToolHandlerResult {
  toolOutput: unknown;
  isSuccess?: boolean;
  errorMessage?: string;
}

export type AgentOSExternalToolHandler = (
  context: AgentOSExternalToolHandlerContext,
) => Promise<AgentOSExternalToolHandlerResult>;

type ToolRuntime = Pick<IAgentOS, 'handleToolResult'> &
  Partial<Pick<IAgentOS, 'handleToolResults' | 'handleToolResultsWithHandler'>>;

async function* continueStreamWithExternalTools(
  agentos: ToolRuntime,
  stream: AsyncIterable<AgentOSResponse>,
  executeToolCall: AgentOSExternalToolHandler,
): AsyncGenerator<AgentOSResponse, void, undefined> {
  for (let next = stream; ;) {
    let request: AgentOSActionableToolCallRequestChunk | undefined;
    for await (const chunk of next) {
      // A copy, so what the caller does with the chunk changes no call.
      if (isActionableToolCallRequestChunk(chunk)) request = { ...chunk, toolCalls: structuredClone(chunk.toolCalls) };
      yield chunk;
      // The stream that stopped is closed before its continuation is read.
      if (request) break;
    }
    if (!request) return;
    next = await continuationOf(agentos, request, executeToolCall);
  }
}

/** Runs the calls of a request and continues the turn with their results. */
async function continuationOf(
  agentos: ToolRuntime,
  request: AgentOSActionableToolCallRequestChunk,
  executeToolCall: AgentOSExternalToolHandler,
): Promise<AsyncIterable<AgentOSResponse>> {
  const { streamId } = request;
  // The runtime names the calls it waits for now. The caller can have answered this request already.
  const run = async ({ toolCalls }: Pick<AgentOSPendingExternalToolRequest, 'toolCalls'>) => {
    const toolResults: AgentOSToolResultInput[] = [];
    for (const toolCall of toolCalls) {
      const { id, name } = toolCall;
      const execution = await executeToolCall({ agentos, streamId, requestChunk: { ...request, toolCalls }, toolCall });
      toolResults.push({
        toolCallId: id,
        toolName: name,
        toolOutput: execution.toolOutput,
        isSuccess: execution.isSuccess ?? true,
        errorMessage: execution.errorMessage,
      });
    }
    return toolResults;
  };
  if (agentos.handleToolResultsWithHandler) return agentos.handleToolResultsWithHandler(streamId, run);

  const toolResults = await run(request);
  const [first] = toolResults;
  if (toolResults.length > 1 && !agentos.handleToolResults) {
    throw new AgentOSServiceError(
      `processRequestWithExternalTools received ${toolResults.length} actionable external tool calls, but the provided AgentOS runtime does not support batched continuation.`,
      GMIErrorCode.INVALID_STATE,
      {
        streamId,
        toolCallCount: request.toolCalls.length,
        toolCalls: request.toolCalls.map(({ id, name }) => ({ id, name })),
      },
      'processRequestWithExternalTools',
    );
  }
  return toolResults.length === 1 || !agentos.handleToolResults
    ? agentos.handleToolResult(streamId, first!.toolCallId, first!.toolName, first!.toolOutput, first!.isSuccess, first!.errorMessage)
    : agentos.handleToolResults(streamId, toolResults);
}

/**
 * Runs a full `AgentOS.processRequest(...)` turn and automatically resumes any
 * actionable external tool pauses through `handleToolResult(...)`.
 *
 * Actionable external tool calls are executed in emitted order. When a pause
 * contains multiple actionable tool calls, the helper batches their results and
 * resumes the stream once through `handleToolResults(...)` when available.
 */
export async function* processRequestWithExternalTools(
  agentos: ToolRuntime & Pick<IAgentOS, 'processRequest'>,
  input: AgentOSInput,
  executeToolCall: AgentOSExternalToolHandler,
): AsyncGenerator<AgentOSResponse, void, undefined> {
  yield* continueStreamWithExternalTools(
    agentos,
    agentos.processRequest(input),
    executeToolCall,
  );
}
