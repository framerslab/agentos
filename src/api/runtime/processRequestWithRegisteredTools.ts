import type { UserContext } from '../../cognition/substrate/IGMI';
import type { ToolExecutionContext } from '../../core/tools/ITool';
import type { IAgentOS } from '../interfaces/IAgentOS';
import type { AgentOSInput } from '../types/AgentOSInput';
import { executeRegisteredHostCall } from './registeredToolPermission';
import {
  buildScopedExternalToolContextParts,
  mergeExternalToolRegistries,
  normalizeOptionalString,
  registerTemporaryExternalTools,
  type ExternalToolRegistry,
} from './externalToolRegistry';
import {
  processRequestWithExternalTools,
  type AgentOSExternalToolHandler,
  type AgentOSExternalToolHandlerContext,
} from './processRequestWithExternalTools';
import { onBehalfOf, readAs } from './sessionTurns';
import type { AgentOSResponse } from '../types/AgentOSResponse';

export interface RegisteredExternalToolExecutionOptions {
  /**
   * Optional additional user-context fields to merge into the live tool
   * execution context. `input.userId` always wins.
   */
  userContext?: Partial<UserContext>;
  /**
   * Trusted runtime-only organization context to propagate into both
   * `userContext.organizationId` and `sessionData.organizationId`.
   */
  organizationId?: string;
  /**
   * Optional correlation ID override. Defaults to the tool call ID.
   */
  correlationId?: string;
  /** Runs a host call when the external registry has no entry for it. */
  fallbackExternalToolHandler?: AgentOSExternalToolHandler;
  /** Host handlers by tool name. A per-call entry overrides a configured entry. */
  externalTools?: ExternalToolRegistry;
}

type RegisteredToolRuntime = Pick<
  IAgentOS,
  'processRequest' | 'handleToolResult' | 'getToolOrchestrator'
> &
  Partial<Pick<IAgentOS, 'getExternalToolRegistry' | 'handleToolResults'>>;

function resolveExternalToolsForRuntime(
  agentos: Partial<Pick<IAgentOS, 'getExternalToolRegistry'>>,
  registry: ExternalToolRegistry | undefined
): ExternalToolRegistry | undefined {
  return mergeExternalToolRegistries(agentos.getExternalToolRegistry?.(), registry);
}

/** Builds the context for a host tool on a live stream. */
export function buildRegisteredExternalToolExecutionContext(
  input: AgentOSInput,
  context: Pick<AgentOSExternalToolHandlerContext, 'requestChunk' | 'toolCall'>,
  options: RegisteredExternalToolExecutionOptions = {}
): ToolExecutionContext {
  const organizationId = normalizeOptionalString(
    options.organizationId ??
      context.requestChunk.metadata?.organizationId ??
      input.organizationId ??
      options.userContext?.organizationId
  );

  const sessionId =
    normalizeOptionalString(context.requestChunk.metadata?.sessionId) ??
    normalizeOptionalString(input.sessionId) ??
    undefined;
  const conversationId =
    normalizeOptionalString(context.requestChunk.metadata?.conversationId) ??
    normalizeOptionalString(input.conversationId) ??
    sessionId;

  const { userContext, sessionData } = buildScopedExternalToolContextParts({
    userId: input.userId,
    organizationId,
    sessionId,
    conversationId,
    userContext: options.userContext as Record<string, unknown> | undefined,
  });

  return {
    gmiId: context.requestChunk.gmiInstanceId,
    personaId: context.requestChunk.personaId,
    userContext,
    correlationId: normalizeOptionalString(options.correlationId) ?? context.toolCall.id,
    ...(Object.keys(sessionData).length > 0 ? { sessionData } : {}),
  };
}

/** Routes host calls to the external registry, then to the fallback handler. */
export function createRegisteredExternalToolHandler(
  agentos: Pick<IAgentOS, 'getToolOrchestrator'> &
    Partial<Pick<IAgentOS, 'getExternalToolRegistry'>>,
  input: AgentOSInput,
  options: RegisteredExternalToolExecutionOptions = {}
): AgentOSExternalToolHandler {
  const externalTools = resolveExternalToolsForRuntime(agentos, options.externalTools);

  const fallback = options.fallbackExternalToolHandler;
  return (context) => executeRegisteredHostCall(
    agentos.getToolOrchestrator(),
    context.toolCall,
    buildRegisteredExternalToolExecutionContext(input, context, options),
    externalTools,
    context.streamId,
    'createRegisteredExternalToolHandler',
    fallback ? () => fallback(context) : undefined,
  );
}

/** Runs a turn and answers each host pause through the external registry or fallback handler. */
export async function* processRequestWithRegisteredTools(
  agentos: RegisteredToolRuntime,
  input: AgentOSInput,
  options: RegisteredExternalToolExecutionOptions = {}
): AsyncGenerator<AgentOSResponse, void, undefined> {
  const externalTools = resolveExternalToolsForRuntime(agentos, options.externalTools);
  const request = {};
  const cleanup = await registerTemporaryExternalTools(
    agentos.getToolOrchestrator(),
    externalTools,
    request
  );

  const handler = createRegisteredExternalToolHandler(agentos, input, { ...options, externalTools });

  try {
    yield* readAs(request, processRequestWithExternalTools(
      agentos,
      input,
      (context) => onBehalfOf(request, () => handler(context))
    ));
  } finally {
    await cleanup();
  }
}
