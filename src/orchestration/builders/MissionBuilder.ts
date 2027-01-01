/**
 * @file MissionBuilder.ts
 * @description Fluent builder API for goal-oriented mission authoring.
 *
 * The `mission()` factory function returns a `MissionBuilder` that collects
 * configuration through a chainable interface before compiling the mission into
 * a `CompiledMission`. The compiler applies the same phase ordering, anchors
 * and policies to template steps, supplied plans and model-generated plans.
 *
 * Typical usage:
 * ```ts
 * const researchMission = mission('research')
 *   .input(z.object({ topic: z.string() }))
 *   .goal('Research {{topic}} and produce a concise summary')
 *   .returns(z.object({ summary: z.string() }))
 *   .planner({ style: 'llm', maxSteps: 6 })
 *   .policy({ guardrails: ['content-safety'] })
 *   .compile();
 *
 * const result = await researchMission.invoke({ topic: 'quantum computing' });
 * ```
 */

import type { GraphNode, CompiledExecutionGraph, GraphState } from '../ir/types.js';
import type { ICheckpointStore } from '../checkpoint/ICheckpointStore.js';
import { InMemoryCheckpointStore } from '../checkpoint/InMemoryCheckpointStore.js';
import { MissionCompiler, type MissionConfig } from '../compiler/MissionCompiler.js';
import type { GeneratedMission } from '../compiler/generateMissionPlan.js';
import { GraphRuntime } from '../runtime/GraphRuntime.js';
import { warn } from '../runtime/warn.js';
import {
  createDefaultNodeExecutor,
  pickDefaultNodeExecutorOptions,
  type DefaultNodeExecutorOptions,
} from '../runtime/DefaultNodeExecutor.js';
import type { WorkflowRuntimeDeps } from './WorkflowBuilder.js';
import type { GraphEvent } from '../events/GraphEvent.js';

// ---------------------------------------------------------------------------
// Factory function
// ---------------------------------------------------------------------------

/**
 * Create a new `MissionBuilder` for the named mission.
 *
 * @param name - The compiled graph's display name.
 * @returns A fresh `MissionBuilder` instance ready to be configured.
 *
 * @example
 * ```ts
 * const m = mission('summarise-article')
 *   .input(inputSchema)
 *   .goal('Summarise {{url}} in three bullet points')
 *   .returns(outputSchema)
 *   .planner({ style: 'qa' })
 *   .compile();
 * ```
 */
export function mission(name: string): MissionBuilder {
  return new MissionBuilder(name);
}

// ---------------------------------------------------------------------------
// MissionBuilder
// ---------------------------------------------------------------------------

/**
 * Fluent builder that collects mission configuration and validates it at `.compile()` time.
 *
 * All setter methods return `this` for chaining.  No compilation work is performed until
 * `.compile()` is called, ensuring fast construction of mission objects at module load time.
 */
export class MissionBuilder {
  /** @internal Zod or JSON-Schema describing the mission's input payload. */
  private _inputSchema: any;
  /** @internal Goal prompt template with optional `{{variable}}` placeholders. */
  private _goalTemplate: string = '';
  /** @internal Zod or JSON-Schema describing the mission's output artifacts. */
  private _returnsSchema: any;
  /** @internal Planner configuration (strategy, step budget, iteration caps). */
  private _plannerConfig: MissionConfig['plannerConfig'] | undefined;
  /** @internal Optional mission-level policy overrides. */
  private _policyConfig: MissionConfig['policyConfig'];
  /** @internal Declarative anchor node splice descriptors. */
  private _anchors: MissionConfig['anchors'] = [];

  // -- Self-expanding mission orchestrator extensions --
  /** @internal Autonomy mode: autonomous, guided, guardrailed. */
  private _autonomy: 'autonomous' | 'guided' | 'guardrailed' | undefined;
  /** @internal Provider assignment strategy configuration. */
  private _providerStrategy: { strategy: string; assignments?: Record<string, { provider: string; model?: string }>; fallback?: string } | undefined;
  /** @internal Maximum cost cap in USD. */
  private _costCap: number | undefined;
  /** @internal Maximum concurrent agent count. */
  private _maxAgents: number | undefined;
  /** @internal Number of Tree of Thought branches to explore. */
  private _branchCount: number | undefined;
  /** @internal Model used to write the steps for style 'llm'. */
  private _plannerModel: string | undefined;
  /** @internal Execution model identifier (for agent nodes). */
  private _executionModel: string | undefined;

  /**
   * @param name - Display name for this mission; passed through to the compiled graph.
   */
  constructor(private readonly name: string) {}

  // -------------------------------------------------------------------------
  // Builder setters
  // -------------------------------------------------------------------------

  /**
   * Declare the input schema for this mission.
   *
   * Accepts a Zod schema object or a plain JSON-Schema `Record<string, unknown>`.
   * Model planning sees the schema as JSON Schema. The runtime does not validate input.
   *
   * @param schema - Zod or JSON-Schema object describing the expected input payload.
   */
  input(schema: any): this {
    this._inputSchema = schema;
    return this;
  }

  /**
   * Set the goal template for this mission.
   *
   * The template is a free-form string that describes what the mission should achieve.
   * Generated instructions keep `{{variable}}` placeholders as written.
   * The runtime passes the input to the steps separately.
   *
   * Example: `'Research {{topic}} and produce a concise summary'`
   *
   * @param template - Goal prompt template string.
   */
  goal(template: string): this {
    this._goalTemplate = template;
    return this;
  }

  /**
   * Declare the output (return) schema for this mission.
   *
   * Accepts a Zod schema object or a plain JSON-Schema `Record<string, unknown>`.
   * The schema is stored in the compiled graph's `stateSchema.artifacts` field.
   *
   * @param schema - Zod or JSON-Schema object describing the expected artifact payload.
   */
  returns(schema: any): this {
    this._returnsSchema = schema;
    return this;
  }

  /**
   * Supply a plan, select a template or use `style: 'llm'` to generate steps
   * from the goal on the first invoke(), stream() or explain().
   *
   * @param config - Plan source, step limit and reasoning node options.
   */
  planner(config: MissionConfig['plannerConfig']): this {
    this._plannerConfig = config;
    return this;
  }

  /**
   * Apply mission-level policy overrides.
   *
   * Policies declared here are applied to **all** compiled nodes unless a node already
   * carries its own policy declaration.  This is the preferred mechanism for setting
   * blanket guardrails, memory consistency modes, or persona settings across a mission.
   *
   * @param config - Policy configuration object.
   */
  policy(config: NonNullable<MissionConfig['policyConfig']>): this {
    this._policyConfig = config;
    return this;
  }

  /**
   * Declare an anchor node that will be spliced into the execution order.
   *
   * Anchors let callers inject pre-built `GraphNode` objects (e.g. specialised tool
   * invocations, human-in-the-loop checkpoints, or validation guardrails) at precise
   * positions within the phase-ordered plan without modifying the planner output.
   *
   * @param id          - Unique node id assigned to the anchor in the compiled graph.
   * @param node        - Pre-built `GraphNode` (from `gmiNode`, `toolNode`, etc.).
   * @param constraints - Placement constraints: phase, `after` / `before` ordering.
   */
  anchor(
    id: string,
    node: GraphNode,
    constraints: MissionConfig['anchors'][0]['constraints'],
  ): this {
    this._anchors.push({ id, node, constraints });
    return this;
  }

  // -------------------------------------------------------------------------
  // Self-expanding mission orchestrator extensions
  // -------------------------------------------------------------------------

  /**
   * Store the autonomy mode. The mission runtime does not read it.
   */
  autonomy(mode: 'autonomous' | 'guided' | 'guardrailed'): this {
    this._autonomy = mode;
    return this;
  }

  /**
   * Store a provider strategy. The mission runtime does not read it.
   *
   * @param strategy - Strategy name: best, cheapest, balanced, explicit, mixed.
   * @param options - Optional explicit assignments and fallback strategy.
   */
  providerStrategy(
    strategy: string,
    options?: {
      assignments?: Record<string, { provider: string; model?: string }>;
      fallback?: string;
    },
  ): this {
    this._providerStrategy = {
      strategy,
      assignments: options?.assignments,
      fallback: options?.fallback,
    };
    return this;
  }

  /**
   * Store a cost cap without enforcing it. Use `compile({ budget: { maxCostUSD } })` to limit spending.
   *
   * @param amount - Cost cap in USD.
   */
  costCap(amount: number): this {
    this._costCap = amount;
    return this;
  }

  /**
   * Store an agent count cap. The mission runtime does not enforce it.
   *
   * @param count - Agent count cap.
   */
  maxAgents(count: number): this {
    this._maxAgents = count;
    return this;
  }

  /**
   * Store a branch count. The mission planner does not read it.
   *
   * @param count - Branch count.
   */
  branches(count: number): this {
    this._branchCount = count;
    return this;
  }

  /**
   * Override the model that writes the plan for `style: 'llm'`.
   * Defaults to the model passed to compile().
   *
   * @param model - Model id, optionally prefixed with a provider and a colon.
   */
  plannerModel(model: string): this {
    this._plannerModel = model;
    return this;
  }

  /**
   * Override the model on generated steps for `style: 'llm'`. The plan records it on each step,
   * so a plan saved from `explain()` runs on the same model. Anchors keep their own assignments.
   *
   * @param model - Model id, optionally prefixed with a provider and a colon.
   */
  executionModel(model: string): this {
    this._executionModel = model;
    return this;
  }

  // -------------------------------------------------------------------------
  // Compile
  // -------------------------------------------------------------------------

  /**
   * Validate configuration and compile this mission into a `CompiledMission`.
   *
   * Required fields: `input`, `goal`, `returns`, `planner`.
   * Throws with a descriptive message if any required field is missing.
   *
   * @param options - Optional compilation overrides.
   * @returns A `CompiledMission` ready to `invoke()`, `stream()`, or `explain()`.
   * @throws {Error} When required builder fields are missing.
   */
  compile(options?: {
    /** Custom checkpoint store; defaults to `InMemoryCheckpointStore`. */
    checkpointStore?: ICheckpointStore;
    /**
     * Host executors forwarded to the underlying `NodeExecutor`; each one
     * replaces the default executor's handling of its node type:
     * `toolOrchestrator` for `tool` nodes, `guardrailEngine` for `guardrail`
     * nodes, `loopController` + `providerCall` (or `gmiExecutor`) for `gmi`
     * nodes, `extensionExecutor` for `extension` nodes, and so on. Without
     * them, `gmi`, `tool` and `guardrail` nodes run on the default node
     * executor (`createDefaultNodeExecutor()`) with the `tools`, `guardrails`
     * and model options passed here.
     *
     * @see {@link WorkflowRuntimeDeps}
     */
    deps?: WorkflowRuntimeDeps;
  } & DefaultNodeExecutorOptions): CompiledMission {
    if (!this._inputSchema) {
      throw new Error('mission() requires .input() — input schema is required');
    }
    if (!this._goalTemplate) {
      throw new Error('mission() requires .goal() — goal template is required');
    }
    if (!this._returnsSchema) {
      throw new Error('mission() requires .returns() — returns schema is required');
    }
    if (!this._plannerConfig) {
      throw new Error('mission() requires .planner() — planner config is required');
    }

    const config: MissionConfig = {
      name: this.name,
      inputSchema: this._inputSchema,
      goalTemplate: this._goalTemplate,
      returnsSchema: this._returnsSchema,
      plannerConfig: this._plannerConfig,
      policyConfig: this._policyConfig,
      anchors: this._anchors,
      // Self-expanding mission orchestrator extensions
      ...(this._autonomy && { autonomy: this._autonomy }),
      ...(this._providerStrategy && { providerStrategy: this._providerStrategy }),
      ...(this._costCap !== undefined && { costCap: this._costCap }),
      ...(this._maxAgents !== undefined && { maxAgents: this._maxAgents }),
      ...(this._branchCount !== undefined && { branchCount: this._branchCount }),
      ...(this._plannerModel && { plannerModel: this._plannerModel }),
      ...(this._executionModel && { executionModel: this._executionModel }),
    };

    const unused = Object.entries({
      costCap: this._costCap,
      autonomy: this._autonomy,
      providerStrategy: this._providerStrategy,
      maxAgents: this._maxAgents,
      branches: this._branchCount,
    }).filter(([, value]) => value !== undefined);
    if (unused.length) {
      warn('MissionBuilder', {
        event: 'workflow.settings_not_applied', mission: this.name, settings: unused.map(([setting]) => setting),
        ...(this._costCap !== undefined ? { hint: 'Use compile({ budget: { maxCostUSD } }) to limit spending.' } : {}),
      });
    }
    const store = options?.checkpointStore ?? new InMemoryCheckpointStore();
    return new CompiledMission(config, store, options?.deps, pickDefaultNodeExecutorOptions(options));
  }
}

// ---------------------------------------------------------------------------
// CompiledMission
// ---------------------------------------------------------------------------

/**
 * Execution wrapper for a compiled mission. Model planning is shared across
 * runs of this instance. Each run has its own runtime and graph state.
 */
export class CompiledMission {
  private readonly planLimit?: number;
  private pending?: Promise<GeneratedMission>;
  private planned?: GeneratedMission;
  private costShown = false;

  /**
   * @param config          - Mission configuration collected by the builder.
   * @param checkpointStore - Checkpoint persistence backend.
   * @param deps            - Optional runtime executors forwarded to `NodeExecutor`.
   *                          See {@link WorkflowRuntimeDeps}.
   * @param defaults        - Tools, guards and the model the default node executor
   *                          runs `tool`, `guardrail` and `gmi` nodes with.
   */
  constructor(
    private readonly config: MissionConfig,
    private readonly checkpointStore: ICheckpointStore,
    private readonly deps: WorkflowRuntimeDeps = {},
    private readonly defaults: DefaultNodeExecutorOptions = {},
  ) {
    if (config.plannerConfig.style === 'llm' && !config.plannerConfig.plan) {
      const { maxSteps = 8 } = config.plannerConfig;
      if (!Number.isInteger(maxSteps) || maxSteps < 1) {
        throw new Error("planner.maxSteps must be a positive integer for style 'llm'.");
      }
      this.planLimit = maxSteps;
      // Further builder edits must not change the plan while the model is writing it.
      this.config = { ...config, plannerConfig: { ...config.plannerConfig }, anchors: [...config.anchors] };
    }
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  /**
   * The graph to run. A template's or a supplied plan's is compiled at once, so the run takes its input as it stands
   * at the call. A planned one is awaited: callers share one attempt, graph validation included, and only a failed
   * attempt is discarded.
   */
  private prepareIR(): CompiledExecutionGraph | Promise<CompiledExecutionGraph> {
    return this.planLimit === undefined || this.planned ? this.compileIR() : this.plan(this.planLimit);
  }

  private async plan(limit: number): Promise<CompiledExecutionGraph> {
    this.pending ??= import('../compiler/generateMissionPlan.js')
      .then(({ generateMissionPlan }) => generateMissionPlan(this.config, this.defaults, limit))
      .catch(cause => {
        this.pending = undefined;
        const reason = cause instanceof Error ? cause.message : String(cause);
        throw Object.assign(new Error(`Mission planning failed for "${this.config.name}": ${reason}`), { cause });
      });
    this.planned = await this.pending;
    this.pending = undefined;
    return this.planned.ir;
  }

  /** Synchronous access never starts a planning call. */
  private compileIR(): CompiledExecutionGraph {
    if (this.planLimit === undefined) return MissionCompiler.compile(this.config);
    if (!this.planned) {
      throw new Error(`Mission "${this.config.name}" has no plan yet. Please await explain() first.`);
    }
    return this.planned.ir;
  }

  /** A graph to hand out: the mission keeps its own, which a host's edit of a node or an edge must not reach. */
  private exported(ir: CompiledExecutionGraph): CompiledExecutionGraph {
    if (this.planLimit === undefined) return ir;
    return {
      ...ir,
      nodes: ir.nodes.map(node => ({
        ...node,
        executorConfig: { ...node.executorConfig },
        ...(node.llm ? { llm: { ...node.llm } } : {}),
      })),
      edges: ir.edges.map(edge => ({ ...edge })),
    };
  }

  /**
   * Create a new `GraphRuntime` bound to this mission's checkpoint store.
   * A fresh runtime is created per invocation to ensure full call isolation.
   */
  private createRuntime(): GraphRuntime {
    return new GraphRuntime({
      checkpointStore: this.checkpointStore,
      nodeExecutor: createDefaultNodeExecutor(this.defaults, this.deps),
    });
  }

  // -------------------------------------------------------------------------
  // Execution API
  // -------------------------------------------------------------------------

  /**
   * Execute the mission to completion and return the final artifacts.
   *
   * @param input - Input payload conforming to the mission's `inputSchema`.
   * @returns The final `GraphState.artifacts` value once all nodes have completed.
   */
  async invoke(input: unknown): Promise<unknown> {
    const prepared = this.prepareIR();
    const ir = prepared instanceof Promise ? await prepared : prepared;
    return this.createRuntime().invoke(ir, input);
  }

  /**
   * Execute the mission while yielding `GraphEvent` values at each step.
   *
   * Useful for streaming progress updates to a UI or logging pipeline.
   *
   * @param input - Input payload conforming to the mission's `inputSchema`.
   * @yields `GraphEvent` objects emitted by the runtime at each node lifecycle point.
   */
  async *stream(input: unknown): AsyncIterable<GraphEvent> {
    if (this.planLimit !== undefined) {
      yield { type: 'mission:planning_start', goal: this.config.goalTemplate };
    }
    const prepared = this.prepareIR();
    const ir = prepared instanceof Promise ? await prepared : prepared;
    if (this.planned) {
      // The plan is paid for once: its cost is told once, by explain() or by the stream that first shows the plan.
      const estimatedCost = this.costShown ? 0 : this.planned.planning.usage.costUSD ?? 0;
      this.costShown = true;
      yield { type: 'mission:graph_compiled', nodeCount: ir.nodes.length, edgeCount: ir.edges.length, estimatedCost };
    }
    yield* this.createRuntime().stream(ir, input);
  }

  /**
   * Resume the same run on its original steps. The next checkpoint saves the patched state.
   *
   * @param checkpointId - Either the original run id or an exact checkpoint id.
   * @param patch        - Fields to merge into the saved input, scratch, artifacts and diagnostics.
   * @returns The final `GraphState.artifacts` value once execution completes.
   */
  async resume(checkpointId: string, patch?: Partial<GraphState>): Promise<unknown> {
    const savedPlan = `pass the plan the run was made with as planner({ plan })`;
    if (this.planLimit !== undefined && !this.planned) {
      throw new Error(`To resume mission "${this.config.name}", ${savedPlan}.`);
    }
    const ir = this.compileIR();
    // As the runtime finds it. A run continues only on the steps it was made with: another plan would run its own
    // steps from the top over the old run's results.
    const checkpoint = (await this.checkpointStore.latest(checkpointId)) ?? (await this.checkpointStore.get(checkpointId));
    if (checkpoint) {
      const ids = new Set(ir.nodes.map(node => node.id));
      const foreign = this.planLimit !== undefined
        ? checkpoint.graphId !== ir.id
        : checkpoint.visitedNodes.some(id => !ids.has(id));
      if (foreign) {
        throw new Error(`Run "${checkpoint.runId}" was not made with this mission's steps. To resume it, ${savedPlan}.`);
      }
    }
    // The checkpoint that was checked: the run may have gone on meanwhile, and a patch answers this one.
    return this.createRuntime().resume(ir, checkpoint?.id ?? checkpointId, patch);
  }

  /**
   * Retrieve a diagnostic snapshot of a completed or in-progress run.
   *
   * @param _runId - Run id assigned by the runtime at invocation time.
   * @returns An empty object. Run inspection is not implemented.
   */
  async inspect(_runId: string): Promise<unknown> {
    return {};
  }

  // -------------------------------------------------------------------------
  // Introspection utilities
  // -------------------------------------------------------------------------

  /**
   * Return a human-readable execution plan without actually running the mission.
   *
   * Useful for debugging, testing, and displaying "what will happen" summaries in UIs.
   *
   * @param _input - Unused. Planning depends on the goal and schemas, never a run's input.
   * @returns The nodes and graph. Model planning also returns the reusable plan
   * and the provider, model and usage of the planning call.
   */
  async explain(_input: unknown): Promise<{
    steps: any[];
    ir: CompiledExecutionGraph;
    plan?: GeneratedMission['plan'];
    planning?: GeneratedMission['planning'];
  }> {
    const ir = this.exported(await this.prepareIR());
    // The caller has the plan's cost from here: a stream after it carries 0.
    if (this.planned) this.costShown = true;
    return {
      ...(this.planned && { plan: structuredClone(this.planned.plan), planning: structuredClone(this.planned.planning) }),
      steps: ir.nodes.map(n => ({
        id: n.id,
        type: n.type,
        config: n.executorConfig,
      })),
      ir,
    };
  }

  /**
   * Export the compiled plan as a static `CompiledExecutionGraph`.
   *
   * For model planning, await explain() first to prepare the graph.
   *
   * @returns The compiled IR, suitable for passing directly to `GraphRuntime`.
   */
  toWorkflow(): CompiledExecutionGraph {
    return this.exported(this.compileIR());
  }

  /**
   * Alias of `toWorkflow()` — returns the compiled `CompiledExecutionGraph` IR.
   *
   * @returns The compiled IR.
   */
  toIR(): CompiledExecutionGraph {
    return this.exported(this.compileIR());
  }
}
