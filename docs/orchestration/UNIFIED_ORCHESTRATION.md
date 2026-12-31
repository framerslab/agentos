# Unified Orchestration Layer

Three authoring APIs. One compiled intermediate representation. A single runtime that executes every graph, streams its events and checkpoints its state; the model calls, tools and guardrails a graph runs go through the default node executor or executors the host supplies, and extensions through the host's executor.

## Architecture

Every orchestration surface in AgentOS — [`AgentGraph`](https://github.com/framerslab/agentos/blob/master/src/orchestration/builders/AgentGraph.ts), `workflow()`, and `mission()` — compiles to the same [`CompiledExecutionGraph`](https://github.com/framerslab/agentos/blob/master/src/orchestration/ir/types.ts) IR. The [`GraphRuntime`](https://github.com/framerslab/agentos/blob/master/src/orchestration/runtime/GraphRuntime.ts) executes that IR regardless of which API produced it.

```mermaid
graph TD
    subgraph Authoring["Authoring APIs"]
        AG["AgentGraph&lt;S&gt;<br/><em>Full graph control</em>"]
        WF["workflow()<br/><em>Deterministic DAG</em>"]
        MS["mission()<br/><em>Steps from a goal, template or supplied plan</em>"]
    end

    subgraph IR["Compiled IR"]
        CEG["CompiledExecutionGraph<br/>━━━━━━━━━━━━━━━━━━━━<br/>nodes: GraphNode[]<br/>edges: GraphEdge[]<br/>stateSchema: JSONSchema<br/>checkpointPolicy<br/>memoryPolicy<br/>reducers: StateReducers"]
    end

    subgraph Runtime["GraphRuntime"]
        CP["ICheckpointStore"]
        NE["NodeExecutor"]
    end

    subgraph Deps["Executors the host supplies (compile({ deps }))"]
        LC["loopController + providerCall<br/>(gmi nodes)"]
        TO["toolOrchestrator<br/>(tool nodes)"]
        GE["guardrailEngine<br/>(guardrail nodes)"]
        EX["extensionExecutor, subgraphResolver,<br/>voiceExecutor"]
    end

    AG --> CEG
    WF --> CEG
    MS --> CEG
    CEG --> NE
    NE --> CP
    NE --> LC
    NE --> TO
    NE --> GE
    NE --> EX
```

A graph compiled without `deps`, and a `GraphRuntime` given no `nodeExecutor`, run their nodes on the default node executor (`createDefaultNodeExecutor()`): a `gmi` node calls `generateText()` on the provider whose key is set (or the `provider` and `model` passed to `compile()`), a `tool` node runs the tool of its name from the `tools` passed to `compile()`, and a `guardrail` node runs the guards of its ids from `guardrails`. A host dependency in `deps` replaces the default for its node type; for `gmi` nodes that is `loopController` and `providerCall` together, or `gmiExecutor`, and a host that passes only one of the pair, without `gmiExecutor`, keeps the `'gmi-placeholder'` output. A node with no executor does not throw: a `gmi` node with no provider configured (no `provider` or `model`, no `setDefaultProvider()` default naming a provider and no provider key in the environment) succeeds with the output `'gmi-placeholder'` and logs a warning while a `model` whose provider cannot be resolved fails it, a `tool` node whose tool is not registered and a `voice` node without `deps.voiceExecutor` fail (`success: false`), an `extension` node succeeds with `'extension-not-configured'`, a `subgraph` node with `'subgraph-placeholder'`, and a `guardrail` node without `guardrails` passes and logs a warning. The [Orchestration Guide](./ORCHESTRATION.md#executors-the-default-or-the-hosts) lists each node type's default.

### Node Types

| Node Type | Purpose | Notes |
| --- | --- | --- |
| `gmi` | LLM reasoning with tool calling | Core reasoning node |
| `tool` | Single tool invocation | Uses the shared tool runtime |
| `extension` | Extension pack execution | Partial in the bare runtime; host bridges may be required |
| `human` | Human-in-the-loop gate | Approval/review checkpoint |
| `guardrail` | Safety check node | Input/output policy node |
| `router` | Conditional branching | State-based routing |
| `subgraph` | Nested graph execution | Partial in the bare runtime; host bridges may be required |
| `voice` | Voice pipeline node | Voice orchestration surface |

### Edge Types

| Edge Type | Behavior |
| --- | --- |
| `static` | Unconditional transition |
| `conditional` | `workflow().branch()` adds one per route, behind a router node. `AgentGraph.addConditionalEdge()` stores one with the placeholder target `__CONDITIONAL__`, and a graph with such an edge runs none of its nodes ([AgentGraph](../architecture/AGENT_GRAPH.md)) |
| `discovery` | Follows its target when the runtime's discovery engine finds a match, else its fallback target; the builders' runtimes have no discovery engine, so it takes the fallback |
| `personality` | Routes on a trait value from `scratch._personaTraits` (0.5 when absent) against a threshold |

A router node returns the id of the node to run next, and the runtime marks the router's other targets skipped. A node runs at most once per run, so the runtime runs no cycle.

## Three APIs

### AgentGraph — Full Graph Control

Explicit nodes, edges and subgraphs. Use this when you lay out the graph yourself: router nodes that pick the next node from the state, personality and discovery edges, and subgraphs.

```typescript
import { AgentGraph, END, START, gmiNode, toolNode } from '@framers/agentos/orchestration';
import { z } from 'zod';

const graph = new AgentGraph({
  input: z.object({ topic: z.string() }),
  scratch: z.object({}),
  artifacts: z.object({ summary: z.string().optional() }),
})
  .addNode('search', toolNode('web_search', { args: { query: 'quantum computing' } }))
  .addNode('summarize', gmiNode({ instructions: 'Summarize the results.' }))
  .addEdge(START, 'search')
  .addEdge('search', 'summarize')
  .addEdge('summarize', END)
  .compile({ deps: { toolOrchestrator, loopController, providerCall } });
```

### workflow() — Deterministic DAG

Fluent DSL for steps declared in order, with parallel fan-out. `compile()` rejects a cycle. A `gmi` step is recorded as `single_turn`; the runtime does not read the mode, so the step runs the same bounded tool loop as any `gmi` node. A `.branch()` runs none of its routes ([workflow() DSL](./WORKFLOW_DSL.md)).

```typescript
import { workflow } from '@framers/agentos/orchestration';
import { z } from 'zod';

const wf = workflow('onboarding')
  .input(z.object({ userId: z.string() }))
  .returns(z.object({ welcomed: z.boolean() }))
  .step('fetch-user', { tool: 'get_user' })
  .step('send-email', { tool: 'send_email', effectClass: 'external' })
  .compile({ deps: { toolOrchestrator } });
```

### mission() — Intent-Driven Orchestration

Choose a template (`research`, `qa` or `creative`), let the goal text select one or supply a finished plan. To generate steps from the goal, set `style: 'llm'`. The first `explain()`, `invoke()` or `stream()` plans for the lifetime of that compiled mission. All paths use the same anchors and policies.

```typescript
import { mission } from '@framers/agentos/orchestration';
import { z } from 'zod';

const m = mission('deep-research')
  .input(z.object({ topic: z.string() }))
  .goal('Research quantum computing and produce a structured report')
  .returns(z.object({ report: z.string() }))
  .planner({ style: 'research' })
  .compile();
```

## Decision Guide

| Situation | Use |
| --- | --- |
| Exact steps known upfront | `workflow()` |
| Routing on a node's output | [`AgentGraph`](https://github.com/framerslab/agentos/blob/master/src/orchestration/builders/AgentGraph.ts) with a router node |
| A linear plan for a goal | `mission()` |
| Prototype quickly, then reuse the generated IR directly | `mission()` → await `explain(input)` → `toWorkflow()` |

## Why One IR

- One IR means one streaming and checkpointing model across all three authoring APIs.
- Tools, guardrails and model calls run through the same node executor, whichever API built the graph.

## Detailed Guides

- [AgentGraph](../architecture/AGENT_GRAPH.md)
- [workflow() DSL](./WORKFLOW_DSL.md)
- [mission() API](./MISSION_API.md)
- [MissionPlanner](./MISSION_PLANNER.md)
- [Checkpointing](./CHECKPOINTING.md)
