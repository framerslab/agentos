import type { UserContext, ToolCallRequest } from '../../cognition/substrate/IGMI';
import type { ToolExecutionContext } from '../../core/tools/ITool';
import type { IAgentOS } from '../interfaces/IAgentOS';
import { executeRegisteredHostCall } from './registeredToolPermission';
import type {
  AgentOSPendingExternalToolRequest,
  AgentOSResumeExternalToolRequestOptions,
} from '../types/AgentOSExternalToolRequest';
import type { AgentOSResponse } from '../types/AgentOSResponse';
import type { AgentOSToolResultInput } from '../types/AgentOSToolResult';
import {
  buildScopedExternalToolContextParts,
  mergeExternalToolRegistries,
  normalizeOptionalString,
  registerTemporaryExternalTools,
  type ExternalToolRegistry,
} from './externalToolRegistry';
import type { AgentOSExternalToolHandlerResult } from './processRequestWithExternalTools';
import { onBehalfOf, readAs } from './sessionTurns';

function buildResumeOptions(
  options: ResumeExternalToolRequestWithRegisteredToolsOptions
): AgentOSResumeExternalToolRequestOptions {
  const resumeOptions: AgentOSResumeExternalToolRequestOptions = {};

  if (options.userApiKeys) {
    resumeOptions.userApiKeys = options.userApiKeys;
  }
  if (options.preferredModelId) {
    resumeOptions.preferredModelId = options.preferredModelId;
  }
  if (options.preferredProviderId) {
    resumeOptions.preferredProviderId = options.preferredProviderId;
  }
  if (options.structuredReply) {
    resumeOptions.structuredReply = options.structuredReply;
  }
  if (options.organizationId) {
    resumeOptions.organizationId = options.organizationId;
  }
  // a blank note goes on too: it tells the resume to send none, over the paused stream's note
  if (options.applicationNote !== undefined) {
    resumeOptions.applicationNote = options.applicationNote;
  }

  return resumeOptions;
}

export interface PendingExternalToolExecutionOptions {
  /**
   * Optional additional user-context fields to merge into the execution
   * context. `pendingRequest.userId` always wins.
   */
  userContext?: Partial<UserContext>;
  /**
   * Trusted runtime-only organization context to propagate into both
   * `userContext.organizationId` and `sessionData.organizationId`.
   */
  organizationId?: string;
  /**
   * Optional correlation ID for tool execution tracing. Defaults to the pending
   * stream ID when omitted.
   */
  correlationId?: string;
  /** Runs a host call when the external registry has no entry for it. */
  fallbackExternalToolHandler?: PendingExternalToolHandler;
  /** Host handlers by tool name. A per-call entry overrides a configured entry. */
  externalTools?: ExternalToolRegistry;
}

export interface ResumeExternalToolRequestWithRegisteredToolsOptions
  extends PendingExternalToolExecutionOptions,
    AgentOSResumeExternalToolRequestOptions {}

type RegisteredToolExecutionRuntime = Pick<
  IAgentOS,
  'getToolOrchestrator' | 'resumeExternalToolRequest'
> &
  Partial<Pick<IAgentOS, 'getExternalToolRegistry' | 'resumeExternalToolRequestWithHandler'>>;

function resolveExternalToolsForRuntime(
  agentos: Partial<Pick<IAgentOS, 'getExternalToolRegistry'>>,
  registry: ExternalToolRegistry | undefined
): ExternalToolRegistry | undefined {
  return mergeExternalToolRegistries(agentos.getExternalToolRegistry?.(), registry);
}

export interface PendingExternalToolHandlerContext {
  agentos: Pick<IAgentOS, 'getToolOrchestrator'>;
  pendingRequest: AgentOSPendingExternalToolRequest;
  toolCall: ToolCallRequest;
}

export type PendingExternalToolHandler = (
  context: PendingExternalToolHandlerContext
) => Promise<AgentOSExternalToolHandlerResult>;

/** Builds the context for a host tool on a saved pause. */
export function buildPendingExternalToolExecutionContext(
  pendingRequest: AgentOSPendingExternalToolRequest,
  options: PendingExternalToolExecutionOptions = {}
): ToolExecutionContext {
  const organizationId = normalizeOptionalString(
    options.organizationId ?? options.userContext?.organizationId
  );
  const { userContext, sessionData } = buildScopedExternalToolContextParts({
    userId: pendingRequest.userId,
    organizationId,
    sessionId: pendingRequest.sessionId,
    conversationId: pendingRequest.conversationId,
    userContext: options.userContext as Record<string, unknown> | undefined,
  });

  return {
    gmiId: pendingRequest.gmiInstanceId,
    personaId: pendingRequest.personaId,
    userContext,
    correlationId: normalizeOptionalString(options.correlationId) ?? pendingRequest.streamId,
    sessionData,
  };
}

/** Answers a saved host call through the external registry or fallback handler. */
export async function executePendingExternalToolCall(
  agentos: Pick<IAgentOS, 'getToolOrchestrator'> &
    Partial<Pick<IAgentOS, 'getExternalToolRegistry'>>,
  pendingRequest: AgentOSPendingExternalToolRequest,
  toolCall: ToolCallRequest,
  options: PendingExternalToolExecutionOptions = {}
): Promise<AgentOSToolResultInput> {
  const externalTools = resolveExternalToolsForRuntime(agentos, options.externalTools);
  const fallback = options.fallbackExternalToolHandler;
  const execution = await executeRegisteredHostCall(
    agentos.getToolOrchestrator(),
    toolCall,
    buildPendingExternalToolExecutionContext(pendingRequest, {
      ...options,
      correlationId: options.correlationId ?? toolCall.id,
    }),
    externalTools,
    pendingRequest.streamId,
    'executePendingExternalToolCall',
    fallback ? () => fallback({ agentos, pendingRequest, toolCall }) : undefined,
  );
  return {
    toolCallId: toolCall.id,
    toolName: toolCall.name,
    toolOutput: execution.toolOutput,
    isSuccess: execution.isSuccess ?? true,
    errorMessage: execution.errorMessage,
  };
}

/** Answers the host calls of a saved pause in order. */
export async function executePendingExternalToolCalls(
  agentos: Pick<IAgentOS, 'getToolOrchestrator'> &
    Partial<Pick<IAgentOS, 'getExternalToolRegistry'>>,
  pendingRequest: AgentOSPendingExternalToolRequest,
  options: PendingExternalToolExecutionOptions = {}
): Promise<AgentOSToolResultInput[]> {
  const toolResults: AgentOSToolResultInput[] = [];

  for (const toolCall of pendingRequest.toolCalls) {
    toolResults.push(
      await executePendingExternalToolCall(agentos, pendingRequest, toolCall, options)
    );
  }

  return toolResults;
}

/** Answers the saved host calls through the external registry or fallback handler and resumes the turn. */
export async function* resumeExternalToolRequestWithRegisteredTools(
  agentos: RegisteredToolExecutionRuntime,
  pendingRequest: AgentOSPendingExternalToolRequest,
  options: ResumeExternalToolRequestWithRegisteredToolsOptions = {}
): AsyncGenerator<AgentOSResponse, void, undefined> {
  const externalTools = resolveExternalToolsForRuntime(agentos, options.externalTools);
  const request = {};
  let cleanup: (() => Promise<void>) | undefined;
  const run = async (held: AgentOSPendingExternalToolRequest) => {
    const results = await onBehalfOf(request, () => executePendingExternalToolCalls(agentos, held, {
      ...options, externalTools,
    }));
    cleanup = await registerTemporaryExternalTools(agentos.getToolOrchestrator(), externalTools, request);
    return results;
  };
  try {
    const resumeOptions = buildResumeOptions(options);
    const stream = agentos.resumeExternalToolRequestWithHandler
      ? agentos.resumeExternalToolRequestWithHandler(pendingRequest, run, resumeOptions)
      : agentos.resumeExternalToolRequest(pendingRequest, await run(pendingRequest), resumeOptions);
    yield* readAs(request, stream);
  } finally {
    await cleanup?.();
  }
}
