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
 *   `maxInternalIterations` tool rounds (default 10), each call's arguments
 *   checked against the tool's `inputSchema` before the tool runs, as a `tool`
 *   node's are. The node's own `llm` assignment picks the provider and model
 *   before `provider` and `model` do; `apiKey` and `baseUrl` belong to the
 *   executor's provider (`provider`, else the provider `generateText()` resolves
 *   `model` to: its `provider:` prefix, else the `setDefaultProvider()` default
 *   or the provider detected in the environment), so a node assigned another
 *   provider calls it with that provider's own key, base URL and default model
 *   unless the assignment names a model. When the model calls tools and writes no text, the node's
 *   output lists the tool results and errors under a header naming the case
 *   (the same text a host `loopController` path gives).
 *   With no provider configured (none of those, no `setDefaultProvider()`
 *   default naming a provider and no provider key in the environment) the node
 *   does not call a model: it logs a warning and succeeds with the output
 *   `'gmi-placeholder'`. A `model` whose provider cannot be resolved fails the node.
 * - A `tool` node runs the tool of that name from `tools` with the node's `args`,
 *   checked against the tool's `inputSchema` first (the library's `ToolExecutor`
 *   runs it). A name that is not in `tools` fails the node with an error naming
 *   the tool, and so do arguments the schema rejects. A graph has no persona and
 *   no approver, so a tool runs with the capabilities it names and no approval
 *   step; a host that needs its permission or approval rules passes
 *   `toolOrchestrator`.
 * - A `guardrail` node judges the same text a `gmi` node receives, uncut, with
 *   the guards in `guardrails` whose ids it names, in the order it names them.
 *   A `block` or `sanitize` verdict, a hold, an answer with no known action, a
 *   guard that throws, a guard with no method for the stages it declares and an
 *   id with no guard registered each fail the check: the graph's state is
 *   structured, so a guard's rewritten text has no single place to go back to.
 *   Without `guardrails` the node passes and logs a warning.
 *
 * Each dependency the host passes in `deps` replaces the default for its node
 * type: `toolOrchestrator` for `tool` nodes (the tools a default `gmi` node calls
 * stay those in `tools`), `guardrailEngine` for `guardrail` nodes, and
 * `loopController` with `providerCall`, or `gmiExecutor`, for `gmi` nodes. A host
 * that passes only one of `loopController` and `providerCall` turns the default
 * `gmi` executor off, so its nodes keep the `'gmi-placeholder'` output unless it
 * also passes `gmiExecutor`, which then runs them.
 */

import type { GraphNode, GraphState } from '../ir/types.js';
import {
  NodeExecutor,
  nodeUsage,
  toolActivityText,
  toolOutputText,
  type NodeExecutionResult,
  type NodeExecutorDeps,
} from './NodeExecutor.js';
import { renderGraphPrompt, renderGraphText, renderValue } from './graphText.js';
import type { SpendBudget, SpendBudgetOptions } from '../../api/runtime/spendBudget.js';
import type { AdaptableToolInput } from '../../api/runtime/toolAdapter.js';
import type { ITool, ToolExecutionContext } from '../../core/tools/ITool.js';
import type { ToolExecutor } from '../../core/tools/ToolExecutor.js';
import {
  GuardrailAction,
  type GuardrailContext,
  type GuardrailEvaluationResult,
  type IGuardrailService,
} from '../../safety/guardrails/IGuardrailService.js';
import { AgentOSResponseChunkType, type AgentOSFinalResponseChunk } from '../../api/types/AgentOSResponse.js';
import { warn } from './warn.js';

export { renderGraphPrompt };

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
  /** One budget for model planning, approval judges and default `gmi` steps across every run of the compiled graph. */
  budget?: SpendBudget | SpendBudgetOptions;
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
  /**
   * The guard's action; `block` for an id with no guard, a guard that threw and a guard with no
   * evaluate method. `block` and `sanitize` fail the check, and so does a hold.
   */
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
  // A host that wires either half of its own GMI path keeps the default off, so
  // graph state never goes to a provider the host did not choose.
  const hostRunsGmi = Boolean(hostDeps.loopController || hostDeps.providerCall);
  const loadTools = toolSetLoader(options.tools);
  return {
    toolOrchestrator: createToolOrchestrator(loadTools),
    ...(options.budget !== undefined && { judgeBudget: () => graphBudget(options) }),
    ...(options.guardrails ? { guardrailEngine: createGuardrailEngine(options.guardrails) } : {}),
    ...(hostRunsGmi ? {} : { gmiExecutor: createGmiExecutor(options, options.tools !== undefined ? loadTools : undefined) }),
    ...hostDeps,
  };
}

/** The {@link DefaultNodeExecutorOptions} fields of a wider options object, without the rest. */
export function pickDefaultNodeExecutorOptions(
  source: DefaultNodeExecutorOptions | undefined,
): DefaultNodeExecutorOptions {
  if (!source) return {};
  const picked: DefaultNodeExecutorOptions = {};
  if (source.budget !== undefined) picked.budget = source.budget;
  if (source.tools !== undefined) picked.tools = source.tools;
  if (source.guardrails !== undefined) picked.guardrails = source.guardrails;
  if (source.provider !== undefined) picked.provider = source.provider;
  if (source.model !== undefined) picked.model = source.model;
  if (source.apiKey !== undefined) picked.apiKey = source.apiKey;
  if (source.baseUrl !== undefined) picked.baseUrl = source.baseUrl;
  return picked;
}

// The builders pick a fresh options object for each compilation. A mission
// keeps that object even when it builds a new executor for the next run.
const budgets = new WeakMap<DefaultNodeExecutorOptions, SpendBudget>();

/** Load the budget with the first model call and share it with every branch. @internal */
export async function graphBudget(options: DefaultNodeExecutorOptions): Promise<SpendBudget | undefined> {
  if (options.budget === undefined) return undefined;
  const { asSpendBudget, runBudgetOf } = await import('../../api/runtime/spendBudget.js');
  // Check after the import so concurrent first calls create only one budget.
  const cached = budgets.get(options);
  if (cached) return cached;
  const budget = runBudgetOf(asSpendBudget(options.budget));
  budgets.set(options, budget);
  return budget;
}

// ---------------------------------------------------------------------------
// tool nodes
// ---------------------------------------------------------------------------

/** The tools of `tools`, adapted once: a single-use registry (a generator) is read one time for every node. */
interface ToolSet {
  tools: ITool[];
  byName: Map<string, ITool>;
  executor: ToolExecutor;
}

function toolSetLoader(input: AdaptableToolInput | undefined): () => Promise<ToolSet> {
  let loaded: Promise<ToolSet> | undefined;
  return () => {
    loaded ??= (async () => {
      const [{ adaptTools }, { ToolExecutor: Executor }] = await Promise.all([
        import('../../api/runtime/toolAdapter.js'),
        import('../../core/tools/ToolExecutor.js'),
      ]);
      const tools = adaptTools(input);
      const executor = new Executor(undefined, undefined, undefined, { builtInTools: false });
      for (const tool of tools) await executor.registerTool(tool);
      return { tools, byName: new Map(tools.map((tool) => [tool.name, tool] as const)), executor };
    })();
    return loaded;
  };
}

let toolCallCounter = 0;

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function createToolOrchestrator(
  loadTools: () => Promise<ToolSet>,
): NonNullable<NodeExecutorDeps['toolOrchestrator']> {
  return {
    async processToolCall({ toolCallRequest }) {
      const { toolName } = toolCallRequest;
      let toolSet: ToolSet;
      try {
        toolSet = await loadTools();
      } catch (err) {
        return { success: false, error: `The graph's tools could not be registered: ${errorText(err)}` };
      }
      const tool = toolSet.byName.get(toolName);
      if (!tool) {
        return {
          success: false,
          error: `Tool "${toolName}" is not registered with this graph runtime: pass it in \`tools\`.`,
        };
      }
      const id = ++toolCallCounter;
      try {
        // The ToolExecutor checks the arguments against the tool's inputSchema before it runs the tool.
        // A graph has no persona, so a tool the host passed runs with the capabilities it names.
        const result = await toolSet.executor.executeTool({
          toolCallRequest: { id: `graph-runtime-tool-${id}`, name: toolName, arguments: toolCallRequest.arguments ?? {} },
          gmiId: 'graph-runtime',
          personaId: 'graph-runtime',
          personaCapabilities: tool.requiredCapabilities ?? [],
          userContext: { userId: 'system', source: 'graph-runtime' },
          correlationId: `graph-runtime:tool:${id}`,
          sessionData: { sessionId: 'graph-runtime', source: 'graph-runtime' },
        });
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

/**
 * `tool` as a default `gmi` node hands it to `generateText()`: the tool's metadata,
 * read from the tool itself (so a getter that reads the tool's private state runs on
 * its own receiver), with an `execute` that runs the tool through the graph's
 * `ToolExecutor`. The executor checks the model's arguments against the tool's
 * `inputSchema` before the tool runs, as a `tool` node's are; `generateText()`'s own
 * tool loop passes them to `execute` unchecked. Arguments the schema rejects come back
 * as a failed call with the executor's error, which the model receives; the tool does
 * not run. The tool runs in the context `generateText()` gives the call (its user,
 * session and correlation id), so each generation keeps its own tool session.
 */
function schemaCheckedTool(tool: ITool, executor: ToolExecutor): ITool {
  const { id, name, displayName, description, inputSchema, outputSchema, requiredCapabilities, category, version, hasSideEffects } = tool;
  return {
    id,
    name,
    displayName,
    description,
    inputSchema,
    ...(outputSchema !== undefined ? { outputSchema } : {}),
    ...(requiredCapabilities !== undefined ? { requiredCapabilities } : {}),
    ...(category !== undefined ? { category } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(hasSideEffects !== undefined ? { hasSideEffects } : {}),
    async execute(args: Record<string, unknown>, context?: Partial<ToolExecutionContext>) {
      const call = ++toolCallCounter;
      return executor.executeTool({
        toolCallRequest: { id: context?.correlationId ?? `graph-runtime-gmi-tool-${call}`, name, arguments: args ?? {} },
        gmiId: context?.gmiId ?? 'graph-runtime',
        personaId: context?.personaId ?? 'graph-runtime',
        // A graph has no persona, so a tool the host passed runs with the capabilities it names.
        personaCapabilities: requiredCapabilities ?? [],
        userContext: context?.userContext ?? { userId: 'system', source: 'graph-runtime' },
        correlationId: context?.correlationId ?? `graph-runtime:gmi-tool:${call}`,
        sessionData: context?.sessionData ?? { sessionId: `graph-runtime:gmi-tool:${call}`, source: 'graph-runtime' },
        ...(context?.signal ? { signal: context.signal } : {}),
        ...(context?.callerTurn ? { callerTurn: context.callerTurn } : {}),
        ...(context?.callerModel ? { callerModel: context.callerModel } : {}),
      });
    },
  };
}

// ---------------------------------------------------------------------------
// gmi nodes
// ---------------------------------------------------------------------------

type GmiNodeConfig = Parameters<NonNullable<NodeExecutorDeps['gmiExecutor']>>[0];

/** What a default `gmi` node passes to `generateText()` to pick its provider. */
interface GmiCallTarget {
  provider?: string;
  model?: string;
  apiKey?: string;
  baseUrl?: string;
  /** The call takes no key and no base URL from a default that names no provider. */
  __strictCredentials?: true;
}

/** A non-empty string, else undefined: a planner's node assignment is not type-checked when it is read. */
function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * The provider the executor's own options reach, as `generateText()` resolves them:
 * `provider`, else the provider `resolveModelOption()` gives for `model` (its
 * `provider:` prefix, else the `setDefaultProvider()` default or the provider
 * detected in the environment). Undefined when none resolves, so the executor's
 * credentials go to no provider a node assigns.
 */
async function executorProvider(options: DefaultNodeExecutorOptions): Promise<string | undefined> {
  if (options.provider !== undefined) return options.provider;
  return resolvedProvider({ model: options.model });
}

/** The provider `generateText()` sends a call naming `provider` and `model` to, or undefined when it resolves none. */
async function resolvedProvider(target: { provider?: string; model?: string }): Promise<string | undefined> {
  const { resolveModelOption } = await import('../../api/model.js');
  try {
    return resolveModelOption(
      {
        ...(target.provider !== undefined ? { provider: target.provider } : {}),
        ...(target.model !== undefined ? { model: target.model } : {}),
      },
      'text',
    ).providerId;
  } catch {
    return undefined;
  }
}

/**
 * The provider, model and credentials a default `gmi` node calls. The node's own `llm`
 * assignment wins. A model assigned without a provider stays on the executor's own
 * ({@link executorProvider}), unless its `provider:` prefix names another; under Ollama a
 * colon id is a tag, so no prefix leads away from it. `apiKey`, `baseUrl` and `model`
 * belong to the executor's provider: they go with an assigned call only when it reaches
 * that same provider, as `generateText()` resolves it. A call that reaches another
 * provider, or one that resolves to none, leaves them behind, so that provider is called
 * with its own key and base URL (the `setDefaultProvider()` default naming it, else its
 * environment variables) and the assignment's model, else its default model. A default
 * that holds a key and names no provider is the executor's too, and never follows a call
 * to another one.
 */
async function gmiCallTarget(options: DefaultNodeExecutorOptions, node: GraphNode | undefined): Promise<GmiCallTarget> {
  let provider = nonEmpty(node?.llm?.providerId);
  let model = nonEmpty(node?.llm?.model);
  const { apiKey, baseUrl } = options;
  const credentials = { ...(apiKey !== undefined ? { apiKey } : {}), ...(baseUrl !== undefined ? { baseUrl } : {}) };
  if (provider === undefined && model === undefined) {
    return {
      ...(options.provider !== undefined ? { provider: options.provider } : {}),
      ...(options.model !== undefined ? { model: options.model } : {}),
      ...credentials,
    };
  }
  const own = await executorProvider(options);
  if (provider === undefined && model !== undefined) {
    const { knownProviderPrefixOf } = await import('../../api/model.js');
    provider = own === 'ollama' ? own : knownProviderPrefixOf(model) ?? own;
  }
  // The resolver keeps every colon of a model id once the provider is Ollama, the prefix's too.
  if (provider === 'ollama') model = model?.replace(/^ollama:/, '');
  const reached = model !== undefined ? await resolvedProvider({ provider, model }) : provider;
  if (own !== undefined && reached === own) {
    model ??= options.model;
    return { ...(provider !== undefined ? { provider } : {}), ...(model !== undefined ? { model } : {}), ...credentials };
  }
  const { getDefaultProvider } = await import('../../api/runtime/global-default.js');
  const shared = getDefaultProvider();
  const unnamed = shared !== undefined && !shared.provider && (shared.apiKey !== undefined || shared.baseUrl !== undefined);
  return {
    ...(provider !== undefined ? { provider } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(unnamed ? { __strictCredentials: true } : {}),
  };
}

function createGmiExecutor(
  options: DefaultNodeExecutorOptions,
  loadTools: (() => Promise<ToolSet>) | undefined,
): NonNullable<NodeExecutorDeps['gmiExecutor']> {
  return async (config: GmiNodeConfig, state: Partial<GraphState>, node?: GraphNode): Promise<NodeExecutionResult> => {
    // A node's own assignment (a mission's provider strategy writes one) wins over the executor's.
    const target = await gmiCallTarget(options, node);
    if (target.provider === undefined && target.model === undefined) {
      const [{ autoDetectProvider }, { getDefaultProvider }] = await Promise.all([
        import('../../api/runtime/provider-defaults.js'),
        import('../../api/runtime/global-default.js'),
      ]);
      // generateText() reads a setDefaultProvider() default only when it names a provider.
      if (!getDefaultProvider()?.provider && !autoDetectProvider('text')) {
        warn(
          'DefaultNodeExecutor',
          { event: 'graph.gmi.no_provider' },
          'A gmi node ran without a model: no provider is configured. Set a provider key or pass `provider` or `model`.',
        );
        return { success: true, output: 'gmi-placeholder' };
      }
    }

    const generation = await import('../../api/generateText.js');
    let failedUsage: import('../../api/generateText.js').TokenUsage | undefined;
    try {
      const toolSet = loadTools ? await loadTools() : undefined;
      const tools = toolSet && toolSet.tools.length > 0
        ? Object.fromEntries(toolSet.tools.map((tool) => [tool.name, schemaCheckedTool(tool, toolSet.executor)] as const))
        : undefined;
      const result = await generation.generateText({
        ...target,
        __onFailedUsage: usage => { failedUsage = usage; },
        ...(options.budget !== undefined ? { budget: await graphBudget(options) } : {}),
        system: config.instructions,
        prompt: renderGraphPrompt(state),
        ...(tools ? { tools, maxSteps: config.maxInternalIterations ?? 10 } : {}),
        ...(config.temperature !== undefined ? { temperature: config.temperature } : {}),
        ...(config.maxTokens !== undefined ? { maxTokens: config.maxTokens } : {}),
      });
      const failed = result.toolCalls.filter((call) => call.error !== undefined);
      const succeeded = result.toolCalls.filter((call) => call.error === undefined);
      const iterationsExhausted = result.finishReason === 'tool-calls';
      // A model that called tools and wrote no text (its rounds ran out, or its provider sends
      // no text beside tool calls) still hands the next node what its tools found.
      const output = !result.text.trim() && result.toolCalls.length > 0
        ? toolActivityText(
            succeeded.map((call) => ({ name: call.name, content: toolOutputText(call.result) })),
            failed.map((call) => ({ name: call.name, error: String(call.error) })),
            iterationsExhausted,
          )
        : result.text;
      return {
        success: true,
        output,
        metadata: {
          toolCalls: succeeded.length,
          toolErrors: failed.length,
          iterationsExhausted,
          ...nodeUsage(result.usage),
        },
      };
    } catch (err) {
      const metadata = nodeUsage(failedUsage ?? generation.usageOfError(err), true);
      return { success: false, error: `GMI execution failed: ${errorText(err)}`, ...(metadata && { metadata }) };
    }
  };
}

// ---------------------------------------------------------------------------
// guardrail nodes
// ---------------------------------------------------------------------------

const GUARD_CONTEXT: GuardrailContext = { userId: 'system', sessionId: 'graph-runtime' };

/** The actions a guard's answer may carry; any other answer fails the check. */
const KNOWN_ACTIONS: ReadonlySet<string> = new Set<string>(Object.values(GuardrailAction));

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
 * One guard's verdict on `text`: its `evaluateInput` when it judges input, else its
 * `evaluateOutput` on the text as a final reply when it judges replies; `'not-evaluable'`
 * when it has no method for a stage it judges. A guard without `stages` judges each
 * stage it has a method for.
 */
async function judge(guard: IGuardrailService, text: string): Promise<GuardrailEvaluationResult | null | 'not-evaluable'> {
  const { evaluateInput, evaluateOutput } = guard;
  const judges = (stage: 'input' | 'output'): boolean => !guard.stages || guard.stages.includes(stage);
  if (typeof evaluateInput === 'function' && judges('input')) {
    return (await evaluateInput.call(guard, {
      context: GUARD_CONTEXT,
      input: { userId: 'system', sessionId: 'graph-runtime', textInput: text },
    })) ?? null;
  }
  if (typeof evaluateOutput === 'function' && judges('output')) {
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
      // A guardrail node passes its state. The human node's post-approval check passes none and
      // names its own ids (`pii-redaction`, `code-safety`): it runs those that are registered.
      const fromGuardrailNode = state !== undefined;
      const text = fromGuardrailNode ? renderGraphText(state, Infinity) || 'Begin.' : renderValue(content, Infinity);
      const results: GraphGuardrailResult[] = [];
      let passed = true;
      for (const guardrailId of guardrailIds) {
        const guard = byId.get(guardrailId);
        if (!guard) {
          if (!fromGuardrailNode) continue;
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
        // No answer (null) passes. An answer is an object whose action is one of the known action
        // strings; anything else (an action of another type, even one whose text names a known
        // action) is a guard that did not judge, and fails the check like one that threw.
        const answer = verdict as unknown;
        const answeredAction = answer !== null && typeof answer === 'object' ? (answer as { action?: unknown }).action : undefined;
        if (answer !== null && (typeof answeredAction !== 'string' || !KNOWN_ACTIONS.has(answeredAction))) {
          passed = false;
          results.push({
            guardrailId,
            action: GuardrailAction.BLOCK,
            reasonCode: 'GUARDRAIL_MALFORMED_RESULT',
            reason: `Guardrail "${guardrailId}" answered without a known action.`,
          });
          continue;
        }
        const action = verdict?.action ?? GuardrailAction.ALLOW;
        const held = verdict?.hold !== undefined && verdict?.hold !== null;
        if (action === GuardrailAction.BLOCK || action === GuardrailAction.SANITIZE || held) passed = false;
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
