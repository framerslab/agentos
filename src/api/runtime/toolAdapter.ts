/**
 * @file toolAdapter.ts
 * Adapts user-supplied tool definitions (plain objects, Zod schemas, or `ITool`
 * instances) into the canonical `ITool` shape expected by the AgentOS runtime.
 *
 * This module is used internally by {@link generateText} and {@link streamText} to
 * normalise the `tools` option before handing them to a provider.
 */
import { isDeepStrictEqual } from 'node:util';
import { toJSONSchema, type $ZodType } from 'zod/v4/core';
import { setOwn } from '../../core/utils/propertyPath.js';
import type {
  ITool,
  ToolExecutionResult,
  ToolExecutionContext,
  JSONSchemaObject,
} from '../../core/tools/ITool.js';
import type { ToolDefinitionForLLM } from '../../core/tools/IToolOrchestrator.js';
import type { ExternalToolRegistry } from './externalToolRegistry.js';

/**
 * Loose tool definition accepted by the high-level API.
 * Consumers may supply a plain object with an optional Zod or JSON Schema
 * `parameters` shape plus an `execute` callback.
 */
export interface ToolDefinition extends Partial<Pick<ITool,
  'id' | 'displayName' | 'outputSchema' | 'requiredCapabilities' | 'category' | 'version' |
  'validateArgs' | 'refusalBeforeApproval' | 'shutdown'
>> {
  /** Another spelling of `parameters`, which wins when both are there. With `runBy: 'host'` the two must agree. */
  inputSchema?: JSONSchemaObject;
  /** Stop the turn for the host to run this tool. Leave `execute` out. */
  runBy?: 'host';
  /** Human-readable description forwarded to the model in the tool schema. */
  description?: string;
  /**
   * Parameter schema for the tool: a JSON Schema object, or a Zod 4 schema, which
   * the model is given as JSON Schema with its descriptions and limits. A Zod 3
   * schema is refused.
   */
  parameters?: Record<string, unknown> | object;
  /**
   * Whether running the tool changes something outside the agent (sends a message,
   * writes a record, buys something). The full runtime asks a person before it runs
   * such a tool when its approvals are on (`toolOrchestratorConfig.hitl`), and an
   * agent-made composition may only chain a tool that says which it is.
   */
  hasSideEffects?: boolean;
  /** Execution limit in milliseconds. Zero disables the orchestrator's limit. */
  executionTimeoutMs?: number;
  /**
   * Async function that receives the parsed tool arguments and returns any value.
   * Without this or `runBy`, the tool returns `{ success: true }`.
   */
  execute?: (args: any) => Promise<any>;
}

/** Map of tool name → definition accepted by the high-level API. */
export type ToolDefinitionMap = Record<string, ToolDefinition | ITool>;

/**
 * Additional tool inputs accepted by the high-level API.
 *
 * - `ExternalToolRegistry`: host-managed external tools, including `Map` and iterable forms.
 * - `ToolDefinitionForLLM[]`: prompt-only schemas with no attached executor.
 */
export type AdaptableToolInput =
  | ToolDefinitionMap
  | ExternalToolRegistry
  | ReadonlyArray<ToolDefinitionForLLM>;

type NamedExternalToolEntry = {
  id?: string;
  name: string;
  execute?: (args: any, context: ToolExecutionContext) => Promise<ToolExecutionResult | unknown>;
  description?: string;
  displayName?: string;
  inputSchema?: JSONSchemaObject;
  outputSchema?: JSONSchemaObject;
  requiredCapabilities?: string[];
  category?: string;
  version?: string;
  hasSideEffects?: boolean;
  /** Execution limit in milliseconds. Zero disables the orchestrator's limit. */
  executionTimeoutMs?: number;
  validateArgs?: ITool['validateArgs'];
  refusalBeforeApproval?: ITool['refusalBeforeApproval'];
  shutdown?: ITool['shutdown'];
};

function defaultObjectSchema(): JSONSchemaObject {
  return { type: 'object', properties: {} };
}

/** A tool's parameters as JSON Schema: a Zod schema converted, a JSON Schema as it is. */
function parameterSchemaOf(name: string, parameters: ToolDefinition['parameters']): JSONSchemaObject {
  if (!parameters) return defaultObjectSchema();
  if (!('_def' in parameters)) return parameters as JSONSchemaObject;
  // Zod 3 names a schema's kind in `typeName`, and Zod 4 does not.
  if (typeof (parameters as { _def?: { typeName?: unknown } })._def?.typeName === 'string') {
    throw new TypeError(`Tool "${name}" has a Zod 3 schema in \`parameters\`. Build it with Zod 4, or pass JSON Schema.`);
  }
  // `input`: what the model writes, so a field with a default is optional. A type JSON cannot hold (a date) is left open.
  const { $schema: _dialect, ...schema } = toJSONSchema(parameters as unknown as $ZodType, { io: 'input', unrepresentable: 'any', target: 'draft-07' });
  return schema as JSONSchemaObject;
}

function humanizeToolName(name: string): string {
  return name
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function isIterableInput(value: unknown): value is Iterable<unknown> {
  return (
    value !== null &&
    value !== undefined &&
    typeof value !== 'string' &&
    !Array.isArray(value) &&
    typeof (value as Iterable<unknown>)[Symbol.iterator] === 'function'
  );
}

function isITool(value: unknown): value is ITool {
  return (
    typeof value === 'object' &&
    value !== null &&
    'id' in value &&
    'inputSchema' in value &&
    // A definition can have all the others, and its name is the key it stands under.
    typeof (value as ITool).name === 'string' &&
    typeof (value as ITool).execute === 'function'
  );
}

function isToolDefinitionForLLM(value: unknown): value is ToolDefinitionForLLM {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as ToolDefinitionForLLM).name === 'string' &&
    typeof (value as ToolDefinitionForLLM).description === 'string' &&
    typeof (value as ToolDefinitionForLLM).inputSchema === 'object' &&
    (value as ToolDefinitionForLLM).inputSchema !== null &&
    !('execute' in (value as Record<string, unknown>))
  );
}

function isNamedExternalToolEntry(value: unknown): value is NamedExternalToolEntry {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as NamedExternalToolEntry).name === 'string' &&
    ('execute' in (value as Record<string, unknown>) ||
      'inputSchema' in (value as Record<string, unknown>) ||
      'description' in (value as Record<string, unknown>) ||
      'displayName' in (value as Record<string, unknown>))
  );
}

function isExternalRegistryObjectEntry(value: unknown): value is NamedExternalToolEntry {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as NamedExternalToolEntry).execute === 'function' &&
    !('parameters' in (value as Record<string, unknown>))
  );
}

function normalizeExecutionResult(output: unknown): ToolExecutionResult {
  if (
    typeof output === 'object' &&
    output !== null &&
    'success' in (output as Record<string, unknown>) &&
    typeof (output as ToolExecutionResult).success === 'boolean'
  ) {
    return output as ToolExecutionResult;
  }

  return {
    success: true,
    output,
  };
}

function createPromptOnlyTool(definition: ToolDefinitionForLLM): ITool {
  return {
    id: `${definition.name}-prompt-only-v1`,
    name: definition.name,
    displayName: humanizeToolName(definition.name),
    description: definition.description,
    inputSchema: definition.inputSchema,
    outputSchema: definition.outputSchema,
    hasSideEffects: false,
    async execute(): Promise<ToolExecutionResult> {
      return {
        success: false,
        error: `No executor configured for prompt-only tool "${definition.name}".`,
      };
    },
  };
}

function createToolFromDefinition(name: string, def: ToolDefinition): ITool {
  const { parameters, runBy, execute: _execute, ...fields } = def;
  if (runBy === 'host' && def.execute !== undefined) {
    throw new TypeError(`Tool "${name}" cannot have both runBy: 'host' and execute.`);
  }
  const inputSchema = parameterSchemaOf(name, parameters ?? def.inputSchema);
  if (runBy === 'host' && def.parameters && def.inputSchema && !isDeepStrictEqual(inputSchema, parameterSchemaOf(name, def.inputSchema))) {
    throw new TypeError(`Tool "${name}" has different parameters and inputSchema. Supply one schema.`);
  }
  const executeFn = def.execute ?? (async () => ({ success: true }));

  return {
    ...fields,
    ...(runBy ? { runBy } : {}),
    id: def.id ?? `${name}-v1`,
    name,
    displayName: def.displayName ?? humanizeToolName(name),
    description: def.description ?? '',
    inputSchema,
    // Left unset when the host says nothing: `false` would vouch for the tool in the host's name.
    hasSideEffects: def.hasSideEffects,
    executionTimeoutMs: def.executionTimeoutMs,
    async execute(args: any, _ctx: ToolExecutionContext): Promise<ToolExecutionResult> {
      if (runBy === 'host') {
        return { success: false, error: `Tool "${name}" runs on the host, and this call cannot be handed over.` };
      }
      try {
        return normalizeExecutionResult(await executeFn(args));
      } catch (err: any) {
        return { success: false, error: err?.message ?? String(err) };
      }
    },
  };
}

function createToolFromExternalEntry(name: string, entry: NamedExternalToolEntry): ITool {
  const displayName = entry.displayName ?? humanizeToolName(name);
  const description =
    typeof entry.description === 'string' && entry.description.trim().length > 0
      ? entry.description
      : displayName;
  const executeFn =
    typeof entry.execute === 'function'
      ? entry.execute
      : async () => ({
          success: false,
          error: `No executor configured for external tool "${name}".`,
        });

  return {
    id: entry.id ?? `${name}-external-v1`,
    name,
    displayName,
    description,
    inputSchema: entry.inputSchema ?? defaultObjectSchema(),
    outputSchema: entry.outputSchema,
    requiredCapabilities: entry.requiredCapabilities,
    category: entry.category,
    version: entry.version,
    hasSideEffects: entry.hasSideEffects,
    executionTimeoutMs: entry.executionTimeoutMs,
    ...(entry.validateArgs ? { validateArgs: entry.validateArgs } : {}),
    ...(entry.refusalBeforeApproval !== undefined ? { refusalBeforeApproval: entry.refusalBeforeApproval } : {}),
    ...(entry.shutdown ? { shutdown: entry.shutdown } : {}),
    async execute(args: any, context: ToolExecutionContext): Promise<ToolExecutionResult> {
      try {
        return normalizeExecutionResult(await executeFn(args, context));
      } catch (err: any) {
        return { success: false, error: err?.message ?? String(err) };
      }
    },
  };
}

function adaptNamedEntries(entries: Iterable<[string, unknown]>): ITool[] {
  const result: ITool[] = [];

  for (const [name, def] of entries) {
    if (isITool(def)) {
      result.push(def);
      continue;
    }

    if (typeof def === 'function') {
      result.push(
        createToolFromExternalEntry(name, {
          name,
          execute: def as NamedExternalToolEntry['execute'],
        })
      );
      continue;
    }

    if (isExternalRegistryObjectEntry(def) && !('runBy' in def && def.runBy === 'host')) {
      result.push(createToolFromExternalEntry(name, def));
      continue;
    }

    result.push(createToolFromDefinition(name, def as ToolDefinition));
  }

  return result;
}

/**
 * Whether `tools` is an iterator, which one read exhausts (a generator): such
 * a table is read once, since a second {@link adaptTools} of it would be
 * empty. An array, a Map, a record and an iterable that makes a fresh iterator
 * on each read are read again before a later step.
 *
 * @param tools - The high-level tool input.
 * @returns `true` for an iterator.
 */
export function isSingleUseToolInput(tools: AdaptableToolInput | undefined): boolean {
  return isIterableInput(tools) && typeof (tools as { next?: unknown }).next === 'function';
}

/**
 * The names a tool table holds, read without adapting it: a record's keys, a
 * Map's keys, and the `name` of each entry of an array or of an iterable that
 * makes a fresh iterator on each read. No schema is converted, so a later step
 * reads them to tell whether the table changed. An iterator's entries are not
 * read, since one read exhausts it.
 *
 * @param tools - The high-level tool input.
 * @returns The names, in the table's order.
 */
export function toolInputNames(tools: AdaptableToolInput | undefined): string[] {
  if (!tools || isSingleUseToolInput(tools)) return [];
  const nameOf = (entry: unknown): string => {
    const name = typeof entry === 'object' && entry !== null ? (entry as { name?: unknown }).name : undefined;
    return typeof name === 'string' ? name : '';
  };
  if (Array.isArray(tools)) return tools.map(nameOf);
  if (tools instanceof Map) return Array.from(tools.keys(), (key) => String(key));
  if (isIterableInput(tools)) return Array.from(tools as Iterable<unknown>, nameOf);
  return Object.keys(tools);
}

/**
 * Converts supported tool inputs into an array of `ITool` instances
 * suitable for use with the AgentOS provider layer.
 *
 * - Existing `ITool` instances (identified by `inputSchema` + `id` properties)
 *   are passed through unchanged.
 * - Plain `ToolDefinition` objects are wrapped in a minimal `ITool`
 *   implementation.  Zod 4 schemas are converted to JSON Schema.
 * - {@link ExternalToolRegistry} inputs are adapted into executable `ITool`
 *   instances, preserving any prompt metadata they expose.
 * - `ToolDefinitionForLLM[]` arrays are treated as prompt-only schemas and
 *   produce tools that fail explicitly when invoked without an executor.
 *
 * @param tools - Optional map of tool names to definitions. Returns `[]` when falsy.
 * @returns Flat array of normalised `ITool` instances ready for provider dispatch.
 *
 * @example
 * ```ts
 * const tools = adaptTools({
 *   getWeather: {
 *     description: 'Returns current weather for a city.',
 *     parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
 *     execute: async ({ city }) => fetchWeather(city),
 *   },
 * });
 * ```
 */
export function adaptTools(tools: AdaptableToolInput | undefined): ITool[] {
  if (!tools) return [];

  if (Array.isArray(tools)) {
    if (tools.every(isToolDefinitionForLLM)) {
      return tools.map((definition) => 'runBy' in definition && definition.runBy === 'host'
        ? createToolFromDefinition(definition.name, { ...definition, runBy: 'host' })
        : createPromptOnlyTool(definition));
    }

    if (tools.every(isNamedExternalToolEntry)) {
      return adaptNamedEntries(tools.map((entry) => [entry.name, entry]));
    }

    return [];
  }

  if (tools instanceof Map) {
    return adaptNamedEntries(tools.entries());
  }

  if (isIterableInput(tools)) {
    const namedEntries = Array.from(tools as Iterable<unknown>).filter(isNamedExternalToolEntry);
    return adaptNamedEntries(namedEntries.map((entry) => [entry.name, entry]));
  }

  return adaptNamedEntries(Object.entries(tools));
}

/**
 * Converts any supported tool input into a named tool map.
 *
 * Later helpers such as `agent()` / `agency()` use this to safely merge tool
 * inputs that may arrive as records, `Map` registries, or prompt-only schemas.
 * The returned map always contains executable `ITool` instances keyed by
 * tool name.
 *
 * @param tools - Optional high-level tool input.
 * @returns A name-keyed tool map. Returns `{}` when no tools are supplied.
 */
export function adaptToolsToMap(tools: AdaptableToolInput | undefined): ToolDefinitionMap {
  return mergeAdaptableTools(tools) ?? {};
}

/**
 * Merges supported tool inputs with later inputs taking precedence by tool name.
 *
 * This normalizes each input first, which means agency-level defaults can be
 * combined safely with per-agent maps, external registries, or prompt-only tool
 * schemas without relying on object spread semantics.
 *
 * @param inputs - Tool inputs ordered from lowest to highest precedence.
 * @returns A merged tool map, or `undefined` when no tools were supplied.
 */
export function mergeAdaptableTools(
  ...inputs: Array<AdaptableToolInput | undefined>
): ToolDefinitionMap | undefined {
  const merged: ToolDefinitionMap = {};

  for (const input of inputs) {
    for (const tool of adaptTools(input)) setOwn(merged, tool.name, tool);
  }

  return Object.keys(merged).length > 0 ? merged : undefined;
}
