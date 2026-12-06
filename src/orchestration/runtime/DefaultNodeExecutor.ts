/**
 * @file DefaultNodeExecutor.ts
 * @description The node executor a graph runtime runs when the host passes none.
 *
 * {@link createDefaultNodeExecutor} returns a {@link NodeExecutor} whose `gmi`,
 * `tool` and `guardrail` nodes run on the library itself:
 *
 * - A `gmi` node calls a model through `generateText()`. Its instructions are the
 *   system prompt; the run's input, its results so far and its notes are the user
 *   message ({@link renderGraphPrompt}); it may call the tools in `tools`, up to
 *   `maxInternalIterations` tool rounds (default 10). The node's own `llm`
 *   assignment picks the provider and model before `provider` and `model` do.
 *   With no provider configured (none of those, and no provider key in the
 *   environment) the node does not call a model: it logs a warning and succeeds
 *   with the output `'gmi-placeholder'`.
 * - A `tool` node runs the tool of that name from `tools` with the node's `args`.
 *   A name that is not in `tools` fails the node with an error naming the tool.
 * - A `guardrail` node judges the same text a `gmi` node receives with the guards
 *   in `guardrails` whose ids it names, in the order it names them. A `block`
 *   verdict, a hold, a guard that throws and an id with no guard registered each
 *   fail the check. Without `guardrails` the node passes and logs a warning.
 *
 * Each dependency the host passes in `deps` replaces the default for its node
 * type: `toolOrchestrator` for `tool` nodes (and the tools a default `gmi` node
 * runs stay those in `tools`), `guardrailEngine` for `guardrail` nodes,
 * `loopController` with `providerCall` (or `gmiExecutor`) for `gmi` nodes.
 */

import type { GraphNode, GraphState } from '../ir/types.js';
import { NodeExecutor, type NodeExecutionResult, type NodeExecutorDeps } from './NodeExecutor.js';
import type { AdaptableToolInput } from '../../api/runtime/toolAdapter.js';
import type { ITool, ToolExecutionContext } from '../../core/tools/ITool.js';
import {
  GuardrailAction,
  type GuardrailContext,
  type GuardrailEvaluationResult,
  type IGuardrailService,
} from '../../safety/guardrails/IGuardrailService.js';
import { AgentOSResponseChunkType, type AgentOSFinalResponseChunk } from '../../api/types/AgentOSResponse.js';
import type { ILogger } from '../../core/logging/ILogger.js';

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

/**
 * Guards a `guardrail` node names by id: an array matched by each guard's
 * `id`, or a record keyed by id.
 */
export type GraphGuardrails =
  | ReadonlyArray<IGuardrailService>
  | Readonly<Record<string, IGuardrailService>>;

/**
 * What the default node executor runs `gmi`, `tool` and `guardrail` nodes with.
 * Every field is optional: with none, a `gmi` node calls the provider whose key
 * is set in the environment, a `tool` node fails (no tool is registered) and a
 * `guardrail` node passes with a logged warning.
 */
export interface DefaultNodeExecutorOptions {
  /**
   * Tools a `tool` node runs by name and a `gmi` node may call: the shapes
   * `generateText({ tools })` takes (a record of `{ description, parameters,
   * execute }` definitions or `ITool`s, an external tool registry, or
   * prompt-only schemas).
   */
  tools?: AdaptableToolInput;
  /** Guards a `guardrail` node names by id (see {@link GraphGuardrails}). */
  guardrails?: GraphGuardrails;
  /**
   * Provider `gmi` nodes call. Omitted, it is chosen as `generateText()` chooses
   * it: from the model's `provider:` prefix, else the first provider whose key
   * is set in the environment.
   */
  provider?: string;
  /** Model `gmi` nodes call, `provider:model` or a bare id. Omitted: the provider's default text model. */
  model?: string;
  /** API key for the `gmi` nodes' provider. Omitted: the provider's environment variable. */
  apiKey?: string;
  /** Base URL for the `gmi` nodes' provider. */
  baseUrl?: string;
}

/** One guard's answer on a `guardrail` node, as the node's output lists it. */
export interface GraphGuardrailResult {
  /** The id the node named. */
  guardrailId: string;
  /** The guard's action; `block` for an id with no guard, a guard that threw and a guard with no evaluate method. */
  action: GuardrailAction;
  /** Whether the guard kept the content back for a person's review. */
  held?: boolean;
  /** The guard's reason code, or the executor's own for the failures above. */
  reasonCode?: string;
  /** The guard's reason. */
  reason?: string;
}

// ---------------------------------------------------------------------------
// Public entry points
// ---------------------------------------------------------------------------

/**
 * Builds the node executor a graph runtime uses when the host passes none.
 *
 * @param options - Tools, guards and the model `gmi` nodes call.
 * @param deps    - Host executors; each one replaces the default for its node type.
 * @returns A {@link NodeExecutor} that runs `gmi`, `tool` and `guardrail` nodes.
 *
 * @example
 * ```ts
 * const runtime = new GraphRuntime({
 *   checkpointStore: new InMemoryCheckpointStore(),
 *   nodeExecutor: createDefaultNodeExecutor({ tools: { lookup_user: { description, parameters, execute } } }),
 * });
 * ```
 */
export function createDefaultNodeExecutor(
  options: DefaultNodeExecutorOptions = {},
  deps: NodeExecutorDeps = {},
): NodeExecutor {
  return new NodeExecutor(defaultNodeExecutorDeps(options, deps));
}

/**
 * The dependencies {@link createDefaultNodeExecutor} gives its `NodeExecutor`:
 * the defaults, with every dependency the host set in `deps` in place of its default.
 */
export function defaultNodeExecutorDeps(
  options: DefaultNodeExecutorOptions = {},
  deps: NodeExecutorDeps = {},
): NodeExecutorDeps {
  const hostDeps = Object.fromEntries(
    Object.entries(deps).filter(([, value]) => value !== undefined),
  ) as NodeExecutorDeps;
  const hostRunsGmi = Boolean(hostDeps.loopController && hostDeps.providerCall);
  return {
    toolOrchestrator: createToolOrchestrator(options.tools),
    ...(options.guardrails ? { guardrailEngine: createGuardrailEngine(options.guardrails) } : {}),
    ...(hostRunsGmi ? {} : { gmiExecutor: createGmiExecutor(options) }),
    ...hostDeps,
  };
}

/** The {@link DefaultNodeExecutorOptions} fields of a wider options object, without the rest. */
export function pickDefaultNodeExecutorOptions(
  source: DefaultNodeExecutorOptions | undefined,
): DefaultNodeExecutorOptions {
  if (!source) return {};
  const picked: DefaultNodeExecutorOptions = {};
  if (source.tools !== undefined) picked.tools = source.tools;
  if (source.guardrails !== undefined) picked.guardrails = source.guardrails;
  if (source.provider !== undefined) picked.provider = source.provider;
  if (source.model !== undefined) picked.model = source.model;
  if (source.apiKey !== undefined) picked.apiKey = source.apiKey;
  if (source.baseUrl !== undefined) picked.baseUrl = source.baseUrl;
  return picked;
}

// ---------------------------------------------------------------------------
// The text a gmi node receives and a guardrail node judges
// ---------------------------------------------------------------------------

/** Longest rendering of one state section; a longer one is cut and marked. */
const SECTION_CAP = 16_000;

function renderValue(value: unknown): string {
  let text: string;
  if (typeof value === 'string') {
    text = value;
  } else {
    try {
      text = JSON.stringify(value, null, 2) ?? String(value);
    } catch {
      text = String(value);
    }
  }
  return text.length > SECTION_CAP ? `${text.slice(0, SECTION_CAP)}\n[truncated]` : text;
}

/** A state partition without its runtime keys (`_`-prefixed), or undefined when nothing is left. */
function visiblePartition(partition: unknown): Record<string, unknown> | undefined {
  if (!partition || typeof partition !== 'object' || Array.isArray(partition)) return undefined;
  const entries = Object.entries(partition as Record<string, unknown>).filter(([key]) => !key.startsWith('_'));
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/**
 * The user message a default `gmi` node sends, and the text a default
 * `guardrail` node judges: the run's input (a string as it is, anything else as
 * JSON), then its results so far (`artifacts`) and its notes (`scratch`) as
 * JSON when they hold anything. Keys starting with `_` are left out, and each
 * section is cut at 16,000 characters.
 */
export function renderGraphPrompt(state: Partial<GraphState>): string {
  const sections: string[] = [];
  const input = state.input;
  if (typeof input === 'string') {
    if (input.trim()) sections.push(input);
  } else if (input !== undefined && input !== null) {
    sections.push(`Input:\n${renderValue(input)}`);
  }
  const results = visiblePartition(state.artifacts);
  if (results) sections.push(`Results so far:\n${renderValue(results)}`);
  const notes = visiblePartition(state.scratch);
  if (notes) sections.push(`Notes so far:\n${renderValue(notes)}`);
  return sections.length > 0 ? sections.join('\n\n') : 'Begin.';
}

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------

let loggerPromise: Promise<ILogger> | undefined;

/** Writes one warning through the library's logger. Lines carry ids and counts, never run content. */
function warn(message: string, meta: Record<string, unknown>): void {
  loggerPromise ??= import('../../core/logging/loggerFactory.js').then(({ createLogger }) =>
    createLogger('DefaultNodeExecutor'),
  );
  void loggerPromise.then((logger) => logger.warn(message, meta)).catch(() => undefined);
}

// ---------------------------------------------------------------------------
// tool nodes
// ---------------------------------------------------------------------------

let toolCallCounter = 0;

function toolContext(): ToolExecutionContext {
  const id = ++toolCallCounter;
  return {
    gmiId: 'graph-runtime',
    personaId: 'graph-runtime',
    userContext: { userId: 'system', source: 'graph-runtime' },
    correlationId: `graph-runtime:tool:${id}`,
    sessionData: { sessionId: 'graph-runtime', source: 'graph-runtime' },
  };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function createToolOrchestrator(
  tools: AdaptableToolInput | undefined,
): NonNullable<NodeExecutorDeps['toolOrchestrator']> {
  let registry: Promise<Map<string, ITool>> | undefined;
  const load = (): Promise<Map<string, ITool>> => {
    registry ??= import('../../api/runtime/toolAdapter.js').then(({ adaptTools }) =>
      new Map(adaptTools(tools).map((tool) => [tool.name, tool] as const)),
    );
    return registry;
  };

  return {
    async processToolCall({ toolCallRequest }) {
      const { toolName } = toolCallRequest;
      const tool = (await load()).get(toolName);
      if (!tool) {
        return {
          success: false,
          error: `Tool "${toolName}" is not registered with this graph runtime: pass it in \`tools\`.`,
        };
      }
      try {
        const result = await tool.execute(toolCallRequest.arguments ?? {}, toolContext());
        return {
          success: result.success,
          output: result.output,
          ...(result.error !== undefined ? { error: result.error } : {}),
        };
      } catch (err) {
        return { success: false, error: `Tool "${toolName}" failed: ${errorText(err)}` };
      }
    },
  };
}

// ---------------------------------------------------------------------------
// gmi nodes
// ---------------------------------------------------------------------------

type GmiNodeConfig = Parameters<NonNullable<NodeExecutorDeps['gmiExecutor']>>[0];

function createGmiExecutor(options: DefaultNodeExecutorOptions): NonNullable<NodeExecutorDeps['gmiExecutor']> {
  return async (config: GmiNodeConfig, state: Partial<GraphState>, node?: GraphNode): Promise<NodeExecutionResult> => {
    // A node's own assignment (a mission's provider strategy writes one) wins over the executor's.
    const provider = node?.llm?.providerId ?? options.provider;
    const model = node?.llm?.model ?? options.model;
    if (provider === undefined && model === undefined) {
      const { autoDetectProvider } = await import('../../api/runtime/provider-defaults.js');
      if (!autoDetectProvider('text')) {
        warn('A gmi node ran without a model: no provider is configured. Set a provider key or pass `provider` or `model`.', {
          event: 'graph.gmi.no_provider',
        });
        return { success: true, output: 'gmi-placeholder' };
      }
    }

    const { generateText } = await import('../../api/generateText.js');
    try {
      const result = await generateText({
        ...(provider !== undefined ? { provider } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
        ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
        system: config.instructions,
        prompt: renderGraphPrompt(state),
        ...(options.tools !== undefined
          ? { tools: options.tools, maxSteps: config.maxInternalIterations ?? 10 }
          : {}),
        ...(config.temperature !== undefined ? { temperature: config.temperature } : {}),
        ...(config.maxTokens !== undefined ? { maxTokens: config.maxTokens } : {}),
      });
      const toolErrors = result.toolCalls.filter((call) => call.error !== undefined).length;
      return {
        success: true,
        output: result.text,
        metadata: {
          toolCalls: result.toolCalls.length - toolErrors,
          toolErrors,
          iterationsExhausted: result.finishReason === 'tool-calls',
        },
      };
    } catch (err) {
      return { success: false, error: `GMI execution failed: ${errorText(err)}` };
    }
  };
}

// ---------------------------------------------------------------------------
// guardrail nodes
// ---------------------------------------------------------------------------

const GUARD_CONTEXT: GuardrailContext = { userId: 'system', sessionId: 'graph-runtime' };

function finalChunkOf(text: string): AgentOSFinalResponseChunk {
  return {
    type: AgentOSResponseChunkType.FINAL_RESPONSE,
    streamId: 'graph-runtime',
    gmiInstanceId: 'graph-runtime',
    personaId: 'graph-runtime',
    isFinal: true,
    timestamp: new Date().toISOString(),
    finalResponseText: text,
  } as AgentOSFinalResponseChunk;
}

/**
 * One guard's verdict on `text`: its `evaluateInput` when it judges input (no
 * `stages`, or `stages` naming `input`), else its `evaluateOutput` on the text
 * as a final reply; `'not-evaluable'` when it has neither.
 */
async function judge(guard: IGuardrailService, text: string): Promise<GuardrailEvaluationResult | null | 'not-evaluable'> {
  const { evaluateInput, evaluateOutput } = guard;
  if (typeof evaluateInput === 'function' && (!guard.stages || guard.stages.includes('input'))) {
    return (await evaluateInput.call(guard, {
      context: GUARD_CONTEXT,
      input: { userId: 'system', sessionId: 'graph-runtime', textInput: text },
    })) ?? null;
  }
  if (typeof evaluateOutput === 'function') {
    return (await evaluateOutput.call(guard, { context: GUARD_CONTEXT, chunk: finalChunkOf(text) })) ?? null;
  }
  return 'not-evaluable';
}

function createGuardrailEngine(guardrails: GraphGuardrails): NonNullable<NodeExecutorDeps['guardrailEngine']> {
  const byId = new Map<string, IGuardrailService>();
  if (Array.isArray(guardrails)) {
    for (const guard of guardrails as ReadonlyArray<IGuardrailService>) {
      if (guard && typeof guard.id === 'string' && guard.id) byId.set(guard.id, guard);
    }
  } else {
    for (const [id, guard] of Object.entries(guardrails as Readonly<Record<string, IGuardrailService>>)) {
      if (guard) byId.set(id, guard);
    }
  }

  return {
    async evaluate(content: unknown, guardrailIds: string[], state?: Partial<GraphState>) {
      const text = state ? renderGraphPrompt(state) : renderValue(content);
      const results: GraphGuardrailResult[] = [];
      let passed = true;
      for (const guardrailId of guardrailIds) {
        const guard = byId.get(guardrailId);
        if (!guard) {
          passed = false;
          results.push({
            guardrailId,
            action: GuardrailAction.BLOCK,
            reasonCode: 'GUARDRAIL_NOT_REGISTERED',
            reason: `No guardrail with id "${guardrailId}" is registered with this graph runtime.`,
          });
          continue;
        }
        let verdict: GuardrailEvaluationResult | null | 'not-evaluable';
        try {
          verdict = await judge(guard, text);
        } catch (err) {
          passed = false;
          results.push({
            guardrailId,
            action: GuardrailAction.BLOCK,
            reasonCode: 'GUARDRAIL_THREW',
            reason: `Guardrail "${guardrailId}" threw: ${errorText(err)}`,
          });
          continue;
        }
        if (verdict === 'not-evaluable') {
          passed = false;
          results.push({
            guardrailId,
            action: GuardrailAction.BLOCK,
            reasonCode: 'GUARDRAIL_NOT_EVALUABLE',
            reason: `Guardrail "${guardrailId}" has no evaluateInput or evaluateOutput method.`,
          });
          continue;
        }
        const action = verdict?.action ?? GuardrailAction.ALLOW;
        const held = verdict?.hold !== undefined && verdict?.hold !== null;
        if (action === GuardrailAction.BLOCK || held) passed = false;
        results.push({
          guardrailId,
          action,
          ...(held ? { held: true } : {}),
          ...(verdict?.reasonCode !== undefined ? { reasonCode: verdict.reasonCode } : {}),
          ...(verdict?.reason !== undefined ? { reason: verdict.reason } : {}),
        });
      }
      return { passed, results };
    },
  };
}
