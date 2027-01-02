# mission() API

> [Template example in `examples/mission-api.mjs`](https://github.com/framerslab/agentos/blob/master/examples/mission-api.mjs).

`mission()` builds a linear graph from a goal. Choose a template, supply steps yourself or ask a model to write them. All three use the same compiler, anchors and runtime. Use [`workflow()`](./WORKFLOW_DSL.md) or [`AgentGraph`](../architecture/AGENT_GRAPH.md) to write the graph yourself.

## Quick Start

The trip planner needs a reusable set of steps for any city. Preview them once, then run the mission with a city as input.

```typescript
import { mission } from '@framers/agentos/orchestration';
import { z } from 'zod';

const trip = () => mission('trip')
  .input(z.object({ city: z.string() }))
  .goal('Plan a rainy weekend for two in the city of the input')
  .returns(z.object({ plan: z.string() }));

const m = trip()
  .planner({ style: 'llm', maxSteps: 5 })
  .compile({ provider: 'openai' });

const { steps, plan, planning } = await m.explain({ city: 'Lisbon' });
console.log(steps.map(step => step.id), planning?.usage);
const artifacts = await m.invoke({ city: 'Lisbon' });
```

Here `explain()` makes the planning call. Both this run and a later one for a different city use those steps. Each run still makes its own execution calls. To use a template without a planning call, replace the planner setting with `.planner({})`.

## Factory Function

```typescript
mission(name: string): MissionBuilder
```

Returns a new [`MissionBuilder`](https://github.com/framerslab/agentos/blob/master/src/orchestration/builders/MissionBuilder.ts). The name becomes the compiled graph's name.

## Builder API

All methods return `this` for chaining. `.compile()` throws if `input`, `goal`, `returns` or `planner` is missing.

### .input(schema) and .returns(schema)

Declare the input and output schemas, as Zod schemas or plain JSON Schema objects. Model planning sees both as JSON Schema. The runtime does not validate input or output against them.

### .goal(template)

The planning prompt and each generated step include the goal as data inside `<mission_goal>` tags. The compiler strips embedded goal tags and leaves `{{variable}}` placeholders as written. The runtime sends the actual input to the steps separately. A plan you supply keeps its own descriptions.

### .planner(config)

Call `.planner()` with a configuration object. All its fields are optional. The first applicable row determines where the steps come from.

| Setting | Steps |
|---|---|
| `plan` | A finished `SimplePlan`. It takes precedence over every style, including `'llm'`. The compiler checks for at least one step, unique ids, known actions and phases, and a tool name on tool calls. |
| `style: 'llm'` | A model writes the steps once for this compiled mission. |
| `style: 'research'` | `gather-info` (gather, 8 iterations), `process-info` (process), `deliver-result` (deliver), `refine-output` (deliver) |
| `style: 'qa'` | `research-quick` (gather, 5 iterations), `answer` (deliver) |
| `style: 'creative'` | `brainstorm` (gather), `develop-concept` (process), `produce-artifact` (deliver), `polish` (deliver) |
| Neither `plan` nor `style` | `MissionCompiler.classifyGoal()` picks a template. Question openings such as `what is` and `explain` give `qa`. Creative openings such as `write a` and `design a` give `creative`. Remaining questions of up to 120 characters ending in `?` give `qa`. Other goals give `research`. |

- `maxSteps` limits model-generated steps, excluding anchors. It defaults to 8. For model planning, `compile()` rejects anything except an integer of at least 1. Templates and supplied plans ignore the limit.
- Each template step is a reasoning (`gmi`) node whose instructions say which tools to use: the research template asks for several `web_search` calls, `image_search` and `web_scrape`.
- `maxIterationsPerNode` caps a reasoning node's iterations and never raises them. A step can request a lower limit. The compiler forwards `parallelTools` to each reasoning node.
- `strategy` is accepted for compatibility and has no effect.

#### Model planning

The first `explain()`, `invoke()` or iteration of `stream()` asks [`generateObject()`](./STRUCTURED_OUTPUT_API.md) for one list of steps. The prompt includes the goal, both schemas, the step limit and the names and descriptions of the tools passed to `compile()`. A run's input values stay out of the planning prompt. Concurrent callers share the attempt. Leaving a stream does not cancel planning for other callers.

The model writes an `id`, a `phase` and `instructions` for each step. Every step becomes a reasoning node (`gmi`) with the goal before its instructions. The runtime follows the phases `gather`, `process`, `validate`, `deliver`, preserving list order within each phase. The default executor gives each step the input, previous results and access to the mission's tools. The planner is told that the last step writes the result; nothing checks that it does. The runtime still returns artifacts keyed by node id. An anchor's `after` can name a generated step only once you know its id, so place anchors of a planned mission by `phase`.

The schema requires a nonempty list within the limit and nonblank instructions. Ids are unique slugs of up to 64 lowercase letters and digits with single hyphens between words. Anchor ids and the graph's start and end ids are reserved. An invalid reply gets up to two correction attempts. If planning fails, the call rejects or the stream throws `Mission planning failed for "<name>": <reason>` with the original error in `cause`. No template runs and no other provider is tried in place of the planning model. The next call tries planning again.

#### Models and cost

Planning uses the `provider`, `model`, `apiKey` and `baseUrl` passed to `compile()`, with the usual provider defaults. A host executor in `deps` only replaces step execution. Use `.plannerModel('anthropic:claude-opus-5-5')` to override the planning model alone. Use `.executionModel('gpt-4o-mini')` to set the model of the generated steps; the plan records it on each step (`llm`), and anchors keep their own. A bare model id stays on the mission's provider, a default from `setDefaultProvider()` included. A `provider:` prefix switches provider and leaves the mission's key and base URL behind. A mission on Ollama reads a colon id as an Ollama tag, so it cannot switch provider this way. Without an execution override, the steps use the same defaults as template steps.

`explain()` returns the resolved planning provider, model and usage in `planning`. The usage includes correction attempts. `planning.usage.costUSD` is the reported planning cost, when available. A later call on the same compiled mission reports the original usage. Count it once: a stream after `explain()` carries 0 as its `estimatedCost`. The separate [`MissionPlanner`](./MISSION_PLANNER.md) class explores candidate graphs. `mission()` never calls it.

### .policy(config)

```typescript
.policy({
  guardrails: ['content-safety', 'pii-redaction'],
  memory: { consistency: 'snapshot' },
})
```

`guardrails` sets an output guardrail policy with `onViolation: 'warn'` on every node that has none. The runtime does not enforce that policy. A human node with a guardrail engine runs `pii-redaction` and `code-safety` after an auto-accept, a judge's approval or a timeout accept (`onTimeout: 'accept'`), unless `guardrailOverride` is `false`.

`memory.consistency` sets the graph's memory consistency mode (default `'snapshot'`). The runtime ignores this setting, `discovery` and `personality`.

### .anchor(id, node, constraints)

Splices a node of your own into the step order.

```typescript
import { toolNode, humanNode } from '@framers/agentos/orchestration';

mission('research')
  // ...
  .anchor('source-verify', toolNode('citation_checker', {}, { effectClass: 'read' }), {
    required: true,
    phase: 'gather',
    after: 'gather-info',
  })
  .anchor('human-review', humanNode({ prompt: 'Review the draft before publishing.' }), {
    required: true,
    phase: 'deliver',
  });
```

| Field | Effect |
|---|---|
| `phase` | `gather`, `process`, `validate` or `deliver`; the anchor joins that phase, after the phase's plan steps |
| `after` | The id of a node already placed; the anchor goes right after it. An id not placed yet puts the anchor at the phase's end |
| `before` | Accepted and not read |
| `required` | Required by the type; not read |

An anchor without a phase goes at the end of the graph. The compiled node takes the anchor's `id`. The graph is a straight chain from the first step to the last.

### Other builder methods

`autonomy()`, `providerStrategy()`, `costCap()`, `maxAgents()` and `branches()` store settings that `mission()` does not use, and `compile()` names the ones you set in a `workflow.settings_not_applied` warning. To limit spending, pass `compile({ budget: { maxCostUSD: 5 } })`. Model planning, including corrections, and all default model steps share that budget across runs. A refused plan rejects the call. A refused step ends the run with an `error` event. Read `explain().planning.usage` for planning and `run_end.usage` for the steps.

## Compilation

```typescript
import { InMemoryCheckpointStore } from '@framers/agentos/orchestration';

const compiled = trip().planner({ style: 'qa' }).compile({
  provider: 'openai',
  checkpointStore: new InMemoryCheckpointStore(), // the default
});
```

`compile()` checks the required fields and returns a [`CompiledMission`](https://github.com/framerslab/agentos/blob/master/src/orchestration/builders/MissionBuilder.ts). It is synchronous and makes no model call. A model-generated graph is reused for the life of that instance. Templates and supplied plans compile afresh on each call.

The default node executor takes `budget`, `tools`, `guardrails`, `provider`, `model`, `apiKey` and `baseUrl` from `compile()`. Use `deps` to replace an executor for a node type ([executor options](./ORCHESTRATION.md#executors-the-default-or-the-hosts)).

- A reasoning node calls `generateText()` with its own `llm` assignment or the mission defaults. It can call the tools in `tools`. The executor checks each call's arguments against the tool's `inputSchema`.
- With no provider configured, a default reasoning node logs a warning and returns `'gmi-placeholder'`. A model whose provider cannot be resolved fails the node. Model planning requires a working provider even if you supply your own step executor.
- `deps.loopController` and `deps.providerCall(instructions, state)` together, or `deps.gmiExecutor`, replace the reasoning call. Supplying only one of the pair without `deps.gmiExecutor` keeps the placeholder output.
- A tool node runs the named tool from `tools` and fails if it is missing. `deps.toolOrchestrator` replaces that lookup.

## Execution

`invoke(input)` resolves to the run's artifacts. Each node writes under its id unless an executor returns its own artifact update. `stream(input)` yields runtime events from `run_start` through `run_end`. Model planning adds two events before `run_start`, including on a run that reuses a plan.

1. `mission:planning_start` carries the goal.
2. `mission:graph_compiled` carries the node and edge counts and `estimatedCost`: the planning call's reported cost in USD on the stream that first shows the plan, and 0 when it is unknown, the plan is reused or `explain()` has already returned it.

## Resuming a run

The runtime checkpoints after every node. Call `resume(runId)` or `resume(checkpointId)` on the same compiled mission to continue. Pass a [state patch](./CHECKPOINTING.md#resuming-a-run) as the second argument to give the remaining steps new data. `inspect()` returns `{}`.

For a restart, use a [durable checkpoint store](./CHECKPOINTING.md) from the first run and save the `plan` from `explain()` alongside the run id. A new mission with `style: 'llm'` rejects `resume()` of a run it did not start, whether it has planned or not: a new plan could name other steps. A mission given a plan rejects a run that visited a step the plan does not have. Restore the original steps with `.planner({ plan })`.

The following code uses the `trip` factory above. Both instances use the same store. In a different process, load the saved plan and run id and reconnect to that store.

```typescript
const options = { provider: 'openai', checkpointStore };
const first = trip().planner({ style: 'llm', maxSteps: 5 }).compile(options);
const input = { city: 'Lisbon' };
const { plan: savedPlan } = await first.explain(input);
if (!savedPlan) throw new Error('Expected a generated plan');

for await (const event of first.stream(input)) {
  if (event.type === 'run_start') await savePlan(event.runId, savedPlan);
  if (event.type === 'checkpoint_saved') break;
}

const saved = await loadRun();
const restored = trip().planner({ plan: saved.plan }).compile(options);
const result = await restored.resume(saved.runId);
```

`savePlan` and `loadRun` are host functions. A `SimplePlan` contains the steps and their descriptions, including the goal. It also holds the model each step runs on when you used `.executionModel()`. Restore the same anchors, policies, iteration settings, tools and `compile()` options separately.

## Introspection

`explain(input)` returns `steps` (each node's id, type and executor config) and `ir` without executing nodes. With model planning it also returns `plan` and `planning`. The node list shows the supplied or generated order followed by anchors. Follow `ir.edges` for execution order.

Both graph exports are synchronous, and for a planned mission each call returns a copy, as `explain()` does. Before a model-generated graph is ready they throw an error asking you to await `explain(input)` first.

`toWorkflow()` and `toIR()` return the [`CompiledExecutionGraph`](https://github.com/framerslab/agentos/blob/master/src/orchestration/ir/types.ts). The example below uses the graph from the quick start as a subgraph. The host supplies [subgraph resolution and runtime creation](./ORCHESTRATION.md) in `deps`. A subgraph reads its input from the outer graph's `scratch` through `inputMapping`, so a node before it has to write the city there.

```typescript
import { AgentGraph, subgraphNode, START, END } from '@framers/agentos/orchestration';

const outer = new AgentGraph({ input: z.object({ city: z.string() }), scratch: z.object({ city: z.string() }), artifacts: z.object({}) })
  .addNode('trip', subgraphNode(m.toWorkflow(), { inputMapping: { city: 'city' } }))
  .addEdge(START, 'trip')
  .addEdge('trip', END)
  .compile({ deps });
```

## Moving from PlanningEngine

`PlanningEngine` was deprecated in 0.27.1 and has been removed.

| Before | Now |
|---|---|
| `generatePlan(goal)` | `.planner({ style: 'llm' })`, then `explain()` for the steps |
| `runAutonomousLoop(goal)` | `.planner({ style: 'llm' })`, then `stream()` |
| `executeStep(step)` | [`workflow()`](./WORKFLOW_DSL.md) for steps you write yourself, or `.planner({ plan })` |
| `requireApprovalFor`, `onApprovalRequired` | A `humanNode` placed with [`.anchor()`](#anchorid-node-constraints) |
| `saveCheckpoint()`, `restoreCheckpoint()` | The mission's `checkpointStore` and [`resume()`](#resuming-a-run) |
| `refinePlan()`, `reflect()` | [`MissionPlanner`](./MISSION_PLANNER.md), which scores several graphs and refines the one it picks before it runs |

## See Also

- [MissionPlanner](./MISSION_PLANNER.md) — a standalone planner for candidate graphs
- [AgentGraph](../architecture/AGENT_GRAPH.md) — explicit graph control
- [workflow() DSL](./WORKFLOW_DSL.md) — deterministic DAG pipelines
- [Checkpointing](./CHECKPOINTING.md) — `ICheckpointStore` and resume semantics
- [Unified Orchestration](./UNIFIED_ORCHESTRATION.md) — architecture overview

---

## References

- Yao, S., Zhao, J., Yu, D., Du, N., Shafran, I., Narasimhan, K., & Cao, Y. (2023). [*ReAct: Synergizing reasoning and acting in language models.*](https://arxiv.org/abs/2210.03629) ICLR 2023. — Interleaved reasoning and tool use, the pattern of the template's reasoning nodes.
- Hong, S., Zhuge, M., Chen, J., et al. (2023). [*MetaGPT: Meta programming for a multi-agent collaborative framework.*](https://arxiv.org/abs/2308.00352) ICLR 2024. — Task decomposition into ordered roles and phases.

### Implementation references

- [`src/orchestration/builders/MissionBuilder.ts`](https://github.com/framerslab/agentos/blob/master/src/orchestration/builders/MissionBuilder.ts) — the `mission()` factory and builder
- [`src/orchestration/compiler/MissionCompiler.ts`](https://github.com/framerslab/agentos/blob/master/src/orchestration/compiler/MissionCompiler.ts) — templates, goal classification, anchor placement
- [`src/orchestration/compiler/generateMissionPlan.ts`](https://github.com/framerslab/agentos/blob/master/src/orchestration/compiler/generateMissionPlan.ts) — prompt, schema and plan generation
- [`src/orchestration/runtime/NodeExecutor.ts`](https://github.com/framerslab/agentos/blob/master/src/orchestration/runtime/NodeExecutor.ts) — what each node type needs from `deps`
