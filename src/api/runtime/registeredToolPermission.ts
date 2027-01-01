import type { ITool, ToolExecutionContext } from '../../core/tools/ITool';
import type { IAgentOS } from '../interfaces/IAgentOS';
import type { AgentOSToolResultInput } from '../types/AgentOSToolResult';
import { createExternalToolProxyTool, normalizeExternalToolRegistry, type ExternalToolRegistry } from './externalToolRegistry';

/** A resumed call can precede temporary registration. Check the same identity its proxy will have. */
export async function registeredToolRefusal(
  runtime: Pick<IAgentOS, 'getToolOrchestrator'> & Partial<Pick<IAgentOS, 'getGMIManager'>>,
  context: ToolExecutionContext,
  name: string,
  registered: ITool | undefined,
  registry: ExternalToolRegistry | undefined,
): Promise<Omit<AgentOSToolResultInput, 'toolCallId' | 'toolName'> | undefined> {
  const orchestrator = runtime.getToolOrchestrator();
  if (!orchestrator.checkToolPermission) return;
  let tool = registered;
  if (!tool) {
    const entry = normalizeExternalToolRegistry(registry)?.get(name);
    if (!entry) return;
    const metadata = typeof entry === 'function' ? undefined : entry;
    tool = createExternalToolProxyTool({
      name,
      description: metadata?.description ?? name,
      inputSchema: metadata?.inputSchema ?? { type: 'object' },
      requiredCapabilities: metadata?.requiredCapabilities,
      execute: typeof entry === 'function' ? entry : entry.execute.bind(entry),
    });
  }
  context.personaCapabilities ??= (runtime.getGMIManager
    ? runtime.getGMIManager().getPersonaDefinition(context.personaId)?.allowedCapabilities
    : orchestrator.getPersonaCapabilities?.(context.personaId)) ?? [];
  const permission = await orchestrator.checkToolPermission({
    tool,
    personaId: context.personaId,
    personaCapabilities: context.personaCapabilities,
    userContext: context.userContext,
    gmiId: context.gmiId,
  });
  if (!permission.isAllowed) {
    return { toolOutput: null, isSuccess: false, errorMessage: permission.reason ?? `Permission denied for '${name}'.` };
  }
}
