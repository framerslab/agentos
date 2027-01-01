import type { ITool } from '../../core/tools/ITool';
import type { IToolOrchestrator } from '../../core/tools/IToolOrchestrator';
import type { AgentOSToolResultInput } from '../types/AgentOSToolResult';
import { createExternalToolProxyTool, normalizeExternalToolRegistry, type ExternalToolRegistry } from './externalToolRegistry';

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
