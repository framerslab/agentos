import { GMIErrorCode } from '../../core/utils/errors.js';
import type { UserContext } from '../../cognition/substrate/IGMI';

import type { ToolDefinitionForLLM } from '../../core/tools/IToolOrchestrator';
import type { IToolOrchestrator } from '../../core/tools/IToolOrchestrator';
import type {
  ToolExecutionContext,
  ToolExecutionResult,
  ITool,
  JSONSchemaObject,
} from '../../core/tools/ITool';
import { AgentOSServiceError } from '../errors';
import type { AgentOSExternalToolHandlerResult } from './processRequestWithExternalTools';
import { asRequest, requestHere } from './sessionTurns';

export type ExternalToolExecutor<
  TArgs extends Record<string, any> = Record<string, any>,
  TOutput = unknown,
> = (args: TArgs, context: ToolExecutionContext) => Promise<ToolExecutionResult<TOutput>>;

type ExternalToolPromptMetadata = Partial<
  Pick<
    ITool<Record<string, any>, unknown>,
    | 'name'
    | 'displayName'
    | 'description'
    | 'inputSchema'
    | 'outputSchema'
    | 'requiredCapabilities'
    | 'category'
    | 'version'
    | 'hasSideEffects'
    | 'executionTimeoutMs'
  >
>;

export type ExternalToolRegistryEntry =
  | ExternalToolExecutor
  | (Pick<ITool<Record<string, any>, unknown>, 'execute'> & ExternalToolPromptMetadata);

export type NamedExternalToolRegistryEntry = Pick<
  ITool<Record<string, any>, unknown>,
  'name' | 'execute'
> &
  ExternalToolPromptMetadata;

export type ExternalToolRegistry =
  | ReadonlyMap<string, ExternalToolRegistryEntry>
  | Record<string, ExternalToolRegistryEntry>
  | Iterable<NamedExternalToolRegistryEntry>;

export type NormalizedExternalToolRegistry = ReadonlyMap<string, ExternalToolRegistryEntry>;

type ResolvedExternalToolRegistryEntry = {
  name: string;
  entry: ExternalToolRegistryEntry;
};

export type PromptAwareExternalToolRegistryEntry = {
  name: string;
  execute: ITool<Record<string, any>, unknown>['execute'];
  description: string;
  inputSchema: JSONSchemaObject;
  displayName?: string;
  outputSchema?: JSONSchemaObject;
  requiredCapabilities?: string[];
  category?: string;
  version?: string;
  hasSideEffects?: boolean;
  /** Execution limit in milliseconds. Zero disables the orchestrator's limit. */
  executionTimeoutMs?: number;
};

export interface OpenAIFunctionToolSchema {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: JSONSchemaObject;
  };
}

type ToolRegistry = Pick<IToolOrchestrator, 'getTool' | 'registerTool' | 'unregisterTool'>;

/** The tools each open request brought, by name. A request that nothing holds any more takes its tools with it. */
const toolsOf = new WeakMap<object, Map<string, ITool>>();

/** The names that requests have taken in one registry. */
interface TakenNames {
  /** Stands for a caller that names no request: its tools serve every turn. */
  everyTurn: object;
  /** How many hold each name, and what the registry gives for it. */
  held: Map<string, { count: number; registered: ITool | undefined }>;
  /** Changes of the names wait for each other. The turns do not. */
  pending: Promise<void>;
}

const takenNames = new WeakMap<ToolRegistry, TakenNames>();

export function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed || undefined;
}

export function buildScopedExternalToolContextParts(input: {
  userId: string;
  organizationId?: string;
  sessionId?: string;
  conversationId?: string;
  userContext?: Record<string, unknown>;
}): {
  userContext: UserContext;
  sessionData: Record<string, unknown>;
} {
  const organizationId = normalizeOptionalString(input.organizationId);
  const userContext: UserContext = {
    ...(input.userContext ?? {}),
    userId: input.userId,
  };
  if (organizationId) {
    userContext.organizationId = organizationId;
  }

  const sessionData: Record<string, unknown> = {};
  const sessionId = normalizeOptionalString(input.sessionId);
  const conversationId = normalizeOptionalString(input.conversationId);
  if (sessionId) {
    sessionData.sessionId = sessionId;
  }
  if (conversationId) {
    sessionData.conversationId = conversationId;
  }
  if (organizationId) {
    sessionData.organizationId = organizationId;
  }

  return { userContext, sessionData };
}

function isIterableRegistry(value: unknown): value is Iterable<NamedExternalToolRegistryEntry> {
  return (
    value !== null &&
    value !== undefined &&
    typeof value !== 'string' &&
    typeof (value as Iterable<NamedExternalToolRegistryEntry>)[Symbol.iterator] === 'function'
  );
}

function isFunctionEntry(value: ExternalToolRegistryEntry): value is ExternalToolExecutor {
  return typeof value === 'function';
}

function isRecordRegistry(
  value: ExternalToolRegistry | undefined
): value is Record<string, ExternalToolRegistryEntry> {
  return (
    value !== null && value !== undefined && !isIterableRegistry(value) && !(value instanceof Map)
  );
}

function createDisplayName(name: string): string {
  return name
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function normalizeToolName(name: string): string | undefined {
  if (typeof name !== 'string') {
    return undefined;
  }

  const trimmed = name.trim();
  return trimmed || undefined;
}

function resolveExternalToolRegistryEntries(
  registry: ExternalToolRegistry | undefined
): ResolvedExternalToolRegistryEntry[] {
  if (!registry) {
    return [];
  }

  if (registry instanceof Map) {
    return Array.from(registry.entries()).map(([name, entry]) => ({ name, entry }));
  }

  if (isIterableRegistry(registry)) {
    const resolved: ResolvedExternalToolRegistryEntry[] = [];
    for (const entry of registry) {
      resolved.push({
        name: entry.name,
        entry,
      });
    }
    return resolved;
  }

  if (!isRecordRegistry(registry)) {
    return [];
  }

  return Object.entries(registry).map(([name, entry]) => ({ name, entry }));
}

function resolveRegistryEntry(
  registry: ExternalToolRegistry | undefined,
  toolName: string
): ExternalToolRegistryEntry | undefined {
  for (const resolved of resolveExternalToolRegistryEntries(registry)) {
    if (resolved.name === toolName) {
      return resolved.entry;
    }
  }

  return undefined;
}

export function normalizeExternalToolRegistry(
  registry: ExternalToolRegistry | undefined
): NormalizedExternalToolRegistry | undefined {
  const normalized = new Map<string, ExternalToolRegistryEntry>();

  for (const resolved of resolveExternalToolRegistryEntries(registry)) {
    const toolName = normalizeToolName(resolved.name);
    if (!toolName) {
      continue;
    }

    normalized.set(toolName, resolved.entry);
  }

  return normalized.size > 0 ? normalized : undefined;
}

export function mergeExternalToolRegistries(
  ...registries: Array<ExternalToolRegistry | undefined>
): NormalizedExternalToolRegistry | undefined {
  const merged = new Map<string, ExternalToolRegistryEntry>();

  for (const registry of registries) {
    const normalized = normalizeExternalToolRegistry(registry);
    if (!normalized) {
      continue;
    }

    for (const [toolName, entry] of normalized.entries()) {
      merged.set(toolName, entry);
    }
  }

  return merged.size > 0 ? merged : undefined;
}

function getEntryExecutor(
  entry: ExternalToolRegistryEntry
): ITool<Record<string, any>, unknown>['execute'] {
  return isFunctionEntry(entry) ? entry : entry.execute.bind(entry);
}

function isPromptAwareEntry(
  name: string,
  entry: ExternalToolRegistryEntry
): entry is Pick<ITool<Record<string, any>, unknown>, 'execute'> &
  ExternalToolPromptMetadata & {
    description: string;
    inputSchema: JSONSchemaObject;
  } {
  if (isFunctionEntry(entry)) {
    return false;
  }

  return (
    typeof name === 'string' &&
    name.trim().length > 0 &&
    typeof entry.description === 'string' &&
    entry.description.trim().length > 0 &&
    typeof entry.inputSchema === 'object' &&
    entry.inputSchema !== null
  );
}

export function listPromptAwareExternalTools(
  registry: ExternalToolRegistry | undefined
): PromptAwareExternalToolRegistryEntry[] {
  return resolveExternalToolRegistryEntries(registry)
    .filter(
      (
        resolved
      ): resolved is {
        name: string;
        entry: Pick<ITool<Record<string, any>, unknown>, 'execute'> &
          ExternalToolPromptMetadata & {
            description: string;
            inputSchema: JSONSchemaObject;
          };
      } => isPromptAwareEntry(resolved.name, resolved.entry)
    )
    .map(({ name, entry }) => ({
      name,
      execute: getEntryExecutor(entry),
      displayName:
        typeof entry.displayName === 'string' && entry.displayName.trim().length > 0
          ? entry.displayName
          : createDisplayName(name),
      description: entry.description,
      inputSchema: entry.inputSchema,
      outputSchema: entry.outputSchema,
      requiredCapabilities: entry.requiredCapabilities,
      category: entry.category,
      version: entry.version,
      hasSideEffects: entry.hasSideEffects,
      executionTimeoutMs: entry.executionTimeoutMs,
    }));
}

export function listExternalToolDefinitionsForLLM(
  registry: ExternalToolRegistry | undefined
): ToolDefinitionForLLM[] {
  return listPromptAwareExternalTools(registry).map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    outputSchema: tool.outputSchema,
  }));
}

export function formatToolDefinitionsForOpenAI(
  definitions: ReadonlyArray<ToolDefinitionForLLM>
): OpenAIFunctionToolSchema[] {
  return definitions.map((definition) => ({
    type: 'function',
    function: {
      name: definition.name,
      description: definition.description,
      parameters: definition.inputSchema,
    },
  }));
}

export function formatExternalToolsForOpenAI(
  registry: ExternalToolRegistry | undefined
): OpenAIFunctionToolSchema[] {
  return formatToolDefinitionsForOpenAI(listExternalToolDefinitionsForLLM(registry));
}

export function createExternalToolProxyTool(
  entry: PromptAwareExternalToolRegistryEntry
): ITool<Record<string, any>, unknown> {
  return {
    id: `external-tool-proxy-${entry.name}`,
    name: entry.name,
    displayName: entry.displayName ?? createDisplayName(entry.name),
    description: entry.description,
    inputSchema: entry.inputSchema,
    outputSchema: entry.outputSchema,
    requiredCapabilities: entry.requiredCapabilities,
    category: entry.category,
    version: entry.version ?? 'external-proxy',
    hasSideEffects: entry.hasSideEffects,
    executionTimeoutMs: entry.executionTimeoutMs,
    execute: entry.execute,
  };
}

/** What is registered under a name that requests bring tools for. A turn finds the tool of its own request. */
function standIn(tool: ITool, everyTurn: object): ITool {
  const { name } = tool;
  const forTurn = (): ITool | undefined => {
    const request = requestHere();
    return (request && toolsOf.get(request)?.get(name)) ?? toolsOf.get(everyTurn)?.get(name);
  };
  return {
    ...tool,
    forTurn,
    async execute(args, context) {
      const own = forTurn();
      return own ? own.execute(args, context) : { success: false, error: `Tool '${name}' came with another request.` };
    },
  };
}

/**
 * Registers the tools of `registry` that the model can be told about, until the returned function is called.
 *
 * @param request - The request that brought them, which its stream is read as (`readAs()`): only its turn finds them.
 *   Without it every turn does.
 */
export async function registerTemporaryExternalTools(
  toolOrchestrator: ToolRegistry,
  registry: ExternalToolRegistry | undefined,
  request?: object
): Promise<() => Promise<void>> {
  const tools = listPromptAwareExternalTools(registry);
  if (!tools.length) return async () => {};
  const names: TakenNames = takenNames.get(toolOrchestrator) ?? { everyTurn: {}, held: new Map(), pending: Promise.resolve() };
  takenNames.set(toolOrchestrator, names);
  const { everyTurn, held } = names;
  const owner = request ?? everyTurn;
  const own = toolsOf.get(owner) ?? new Map<string, ITool>();
  toolsOf.set(owner, own);

  function enqueue(change: () => Promise<void>): Promise<void> {
    const next = names.pending.then(change);
    names.pending = next.catch(() => {});
    return next;
  }

  const acquired: string[] = [];
  async function release(): Promise<void> {
    for (const name of acquired.splice(0).reverse()) {
      const holders = held.get(name)!;
      holders.count -= 1;
      if (request || !holders.count) own.delete(name);
      if (holders.count) continue;

      held.delete(name);
      // A tool that the host or a pack registered under the name meanwhile stays.
      const current = await toolOrchestrator.getTool(name).catch(() => undefined);
      if (current?.execute && current !== holders.registered) continue;
      await toolOrchestrator.unregisterTool(name).catch(() => false);
    }
  }

  await enqueue(async () => {
    try {
      for (const brought of tools) {
        const { name } = brought;
        const holders = held.get(name);
        if (!holders && (await toolOrchestrator.getTool(name))) continue;

        const tool = createExternalToolProxyTool(brought);
        if (!own.has(name)) own.set(name, tool);
        if (holders) {
          holders.count += 1;
        } else {
          try {
            // As the request, so that what checks a new tool, such as a composition that waits for it, finds this one.
            const registered = await asRequest(owner, async () => {
              await toolOrchestrator.registerTool(standIn(tool, everyTurn));
              return toolOrchestrator.getTool(name);
            });
            held.set(name, { count: 1, registered });
          } catch (error) {
            own.delete(name);
            throw error;
          }
        }
        acquired.push(name);
      }
    } catch (error) {
      await release();
      throw error;
    }
  });
  return () => enqueue(release);
}

export async function executeExternalToolFromRegistry(
  registry: ExternalToolRegistry | undefined,
  toolName: string,
  args: Record<string, any>,
  context: ToolExecutionContext,
  options: {
    errorOrigin: string;
    failureMessage: string;
  }
): Promise<AgentOSExternalToolHandlerResult | undefined> {
  const entry = resolveRegistryEntry(registry, toolName);
  if (!entry) {
    return undefined;
  }

  const executor = getEntryExecutor(entry);

  try {
    const execution = await executor(args, context);

    return {
      toolOutput: execution.output,
      isSuccess: execution.success,
      errorMessage: execution.error,
    };
  } catch (error: unknown) {
    throw AgentOSServiceError.wrap(
      error,
      GMIErrorCode.TOOL_ERROR,
      options.failureMessage,
      options.errorOrigin
    );
  }
}
