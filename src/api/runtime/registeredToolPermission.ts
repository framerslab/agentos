import type { ToolCallRequest } from '../../cognition/substrate/IGMI';
import { GMIErrorCode } from '../../core/utils/errors.js';
import { AgentOSServiceError } from '../errors';
import type { AgentOSExternalToolHandlerResult } from './processRequestWithExternalTools';
import type { ITool, ToolExecutionContext } from '../../core/tools/ITool';
import type { IToolOrchestrator } from '../../core/tools/IToolOrchestrator';
import type { AgentOSToolResultInput } from '../types/AgentOSToolResult';
import { createExternalToolProxyTool, executeExternalToolFromRegistry, normalizeExternalToolRegistry, type ExternalToolRegistry } from './externalToolRegistry';

/** A resumed call can precede temporary registration. Check the same identity its proxy will have. */
export function registeredToolRefusal(
  orchestrator: IToolOrchestrator,
  personaId: string,
  name: string,
  registered: ITool | undefined,
  registry: ExternalToolRegistry | undefined,
): Omit<AgentOSToolResultInput, 'toolCallId' | 'toolName'> | undefined {
  if (!orchestrator.hasPersonaToolList?.(personaId)) return;
  const entry = registered ? undefined : normalizeExternalToolRegistry(registry)?.get(name);
  const tool = registered ?? (entry ? createExternalToolProxyTool({
    name, description: name, inputSchema: { type: 'object' },
    execute: typeof entry === 'function' ? entry : entry.execute,
  }) : { id: name, name });
  const permission = orchestrator.checkPersonaToolList?.(personaId, tool);
  if (permission?.isAllowed === false) {
    return { toolOutput: null, isSuccess: false, errorMessage: permission.reason ?? `Permission denied for '${name}'.` };
  }
}

/** Check the persona again and run a host call through the same registry and fallback on a live stream or a resume. */
export async function executeRegisteredHostCall(
  orchestrator: IToolOrchestrator,
  call: ToolCallRequest,
  context: ToolExecutionContext,
  registry: ExternalToolRegistry | undefined,
  streamId: string,
  origin: 'createRegisteredExternalToolHandler' | 'executePendingExternalToolCall',
  fallback?: () => Promise<AgentOSExternalToolHandlerResult>,
): Promise<AgentOSExternalToolHandlerResult> {
  const tool = await orchestrator.getTool(call.name);
  const refusal = registeredToolRefusal(orchestrator, context.personaId, call.name, tool, registry);
  if (refusal) return refusal;
  if (tool && tool.runBy !== 'host') {
    return {
      toolOutput: null,
      isSuccess: false,
      errorMessage: `Tool "${call.name}" runs inside the turn and cannot be run by the host helper.`,
    };
  }

  const execution = await executeExternalToolFromRegistry(registry, call.name, call.arguments, context, {
    errorOrigin: origin,
    failureMessage: `Failed to execute external tool '${call.name}' from externalTools registry`,
  });
  if (execution) return execution;
  if (fallback) {
    try {
      return await fallback();
    } catch (error: unknown) {
      throw AgentOSServiceError.wrap(
        error, GMIErrorCode.TOOL_ERROR, `Failed to execute fallback external tool '${call.name}'`, origin
      );
    }
  }

  const pending = origin === 'executePendingExternalToolCall';
  throw new AgentOSServiceError(
    tool?.runBy === 'host'
      ? `Give "${call.name}" a function in externalTools or pass fallbackExternalToolHandler.`
      : pending
      ? `Pending external tool '${call.name}' is not registered.`
      : `Registered external tool '${call.name}' is not available.`,
    GMIErrorCode.RESOURCE_NOT_FOUND,
    {
      ...(pending ? { conversationId: context.sessionData?.conversationId } : {}),
      streamId, toolCallId: call.id, toolName: call.name,
    },
    origin
  );
}
