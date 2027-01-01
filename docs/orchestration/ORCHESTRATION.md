# Orchestration Guide

A walkthrough of the three graph builders in `@framers/agentos/orchestration`: [`AgentGraph`](https://github.com/framerslab/agentos/blob/master/src/orchestration/builders/AgentGraph.ts), `workflow()` and `mission()`. Each compiles to the same [`CompiledExecutionGraph`](https://github.com/framerslab/agentos/blob/master/src/orchestration/ir/types.ts) IR and runs on the same [`GraphRuntime`](https://github.com/framerslab/agentos/blob/master/src/orchestration/runtime/GraphRuntime.ts). The reference pages cover each one in full: [AgentGraph](../architecture/AGENT_GRAPH.md), [workflow() DSL](./WORKFLOW_DSL.md), [mission() API](./MISSION_API.md) and [Checkpointing](./CHECKPOINTING.md).

```mermaid
graph LR
    AG["AgentGraph"] -->|compile| IR["CompiledExecutionGraph"]
    WF["workflow()"] -->|compile| IR
    MS["mission()"] -->|compile| IR
    IR -->|invoke / stream / resume| RT["GraphRuntime"]

    style AG fill:#1a1a2e,stroke:#0f3460,color:#e0e0e0
    style WF fill:#1a1a2e,stroke:#0f3460,color:#e0e0e0
    style MS fill:#1a1a2e,stroke:#0f3460,color:#e0e0e0
    style IR fill:#16213e,stroke:#533483,color:#e0e0e0
    style RT fill:#0f3460,stroke:#533483,color:#e0e0e0
```

Every compiled graph exposes its IR (`toIR()`, and `toWorkflow()` on a mission), and any IR can run inside another graph as a `subgraph` node.

---

## How a Run Works

### Executors: the default, or the host's

A graph compiled without `deps` runs its `gmi`, `tool` and `guardrail` nodes on the default node executor ([`createDefaultNodeExecutor()`](https://github.com/framerslab/agentos/blob/master/src/orchestration/runtime/DefaultNodeExecutor.ts)). `compile()` takes what it runs them with, and so does `new GraphRuntime()` when it is given no `nodeExecutor`:

```typescript
import { AgentGraph, END, START, gmiNode, guardrailNode } from '@framers/agentos/orchestration';
import { GuardrailAction, type IGuardrailService } from '@framers/agentos';
import { z } from 'zod';

// Blocks any text that holds an API key.
const noSecretsGuard: IGuardrailService = {
  id: 'no-secrets',
  evaluateInput: async ({ input }) =>
    /sk-[A-Za-z0-9]{16,}/.test(input.textInput ?? '')
      ? { action: GuardrailAction.BLOCK, reasonCode: 'SECRET_FOUND' }
      : { action: GuardrailAction.ALLOW },
};

// With OPENAI_API_KEY (or another provider key) set:
const graph = new AgentGraph({ input: z.object({ service: z.string() }), scratch: z.object({}), artifacts: z.object({}) })
  .addNode('draft', gmiNode({ instructions: 'Write one status line for the service.' }))
  .addNode('check', guardrailNode(['no-secrets'], { onViolation: 'block' }))
  .addEdge(START, 'draft')
  .addEdge('draft', 'check')
  .addEdge('check', END)
  .compile({
    tools: { get_status: { description: 'Reports service health.', parameters: { type: 'object', properties: {} }, execute: async () => ({ healthy: true }) } },
    guardrails: [noSecretsGuard],
  });

const artifacts = await graph.invoke({ service: 'billing' });
```

| Node type | Default executor | Host dependency that replaces it |
|---|---|---|
| `gmi` | Calls `generateText()`: the node's `instructions` are the system prompt, the run's input, results so far (`artifacts`) and notes (`scratch`) are the user message, and the model may call the tools in `tools` for up to `maxInternalIterations` rounds (default 10), each call's arguments checked against the tool's `inputSchema` before the tool runs, as a `tool` node's are (a call the schema rejects does not run the tool, and the model receives the error). The provider and model come from the node's own `llm` assignment (set by `executionModel()` on generated mission steps), then `provider` and `model`, else from the provider key set in the environment. `apiKey` and `baseUrl` go with the provider `provider` and `model` reach as `generateText()` resolves them (`provider`, else the prefix of `model`, else the `setDefaultProvider()` default or the provider key in the environment): a node assigned another provider calls it with that provider's own key and base URL, and with the assignment's model, else that provider's default model. With none of those, no `setDefaultProvider()` default naming a provider and no key, the node logs a warning and succeeds with the output `'gmi-placeholder'`; a `provider` or `model` that `generateText()` cannot reach fails the node with its error. When the model calls tools and writes no text (its rounds run out), the node's output lists each tool result and error under a header naming the case. | `deps.loopController` and `deps.providerCall` together, or `deps.gmiExecutor`. A host that passes only one of the pair, without `deps.gmiExecutor`, turns the default off, and the node succeeds with `'gmi-placeholder'`. |
| `tool` | Runs the tool of the node's `toolName` from `tools` with the node's `args`, after checking them against the tool's `inputSchema`. A name not in `tools`, and arguments the schema rejects, fail the node. A graph has no persona and no approver: a tool runs with the capabilities it names and no approval step. | `deps.toolOrchestrator`, for a host that applies its permission and approval rules to graph tools |
| `guardrail` | Judges the text a `gmi` node would receive, uncut, with the guards in `guardrails` (an array matched by each guard's `id`, or a record keyed by id), in the order the node names them: `evaluateInput`, or `evaluateOutput` for a guard that judges replies only. A `block` or `sanitize` verdict, a hold, an answer without a known action, a guard that throws, a guard with no method for the stages it declares and an id with no guard fail the check; a `sanitize` verdict fails because the graph's state is structured and the rewritten text has no single place to go. Route a recovery branch with `onViolation: 'reroute'`. Without `guardrails`, the node passes and logs a warning. A `human` node's post-approval check runs the guards registered under `pii-redaction` and `code-safety` and skips those ids when they are not registered. | `deps.guardrailEngine` |
| `subgraph` | Succeeds with the output `'subgraph-placeholder'` | `deps.subgraphResolver` with `deps.createSubgraphRuntime` |
| `extension` | Succeeds with the output `'extension-not-configured'` | `deps.extensionExecutor` |
| `voice` | Fails | `deps.voiceExecutor` |
| `router`, `human` | Run on their own | |

Each dependency in `deps` ([`WorkflowRuntimeDeps`](https://github.com/framerslab/agentos/blob/master/src/orchestration/builders/WorkflowBuilder.ts)) replaces the default for its node type only, with `loopController` and `providerCall` as one pair, and a `nodeExecutor` passed to `new GraphRuntime()` runs every node.

The examples on this page share one set of host bindings:

```typescript
import { LoopController } from '@framers/agentos/orchestration';
import type { WorkflowRuntimeDeps } from '@framers/agentos/orchestration/builders/WorkflowBuilder';

// Your application's own tool runner and model call.
declare function runMyTool(name: string, args: Record<string, unknown>): Promise<unknown>;
declare function callMyModel(instructions: string, context: unknown): Promise<string>;

const deps: WorkflowRuntimeDeps = {
  toolOrchestrator: {
    async processToolCall({ toolCallRequest }) {
      const output = await runMyTool(toolCallRequest.toolName, toolCallRequest.arguments);
      return { success: true, output };
    },
  },
  loopController: new LoopController(),
  async *providerCall(instructions, state) {
    // state.artifacts holds the outputs of the nodes that ran before this one;
    // state.scratch holds what extension, subgraph and voice nodes wrote there.
    const text = await callMyModel(instructions, {
      input: state.input,
      scratch: state.scratch,
      artifacts: state.artifacts,
    });
    yield { type: 'text_delta', content: text };
    // No tool calls: the node's loop ends after this turn.
    return { responseText: text, toolCalls: [], finishReason: 'stop' };
  },
};
```

A `gmi` node runs [`LoopController`](https://github.com/framerslab/agentos/blob/master/src/orchestration/runtime/LoopController.ts)'s loop for up to `maxInternalIterations` turns (default 10). Each turn calls `providerCall(instructions, state)`; when the returned `toolCalls` is not empty, the loop runs those calls through `deps.toolOrchestrator` and calls `providerCall` again with the same arguments, so the host keeps the conversation and the tool results itself. The node's output is the text of all its turns.

### State and outputs

- `invoke(input)` freezes `input` into `state.input`. `state.scratch` and `state.artifacts` start empty. The Zod schemas passed to a builder are lowered to JSON Schema and stored in the IR; the runtime neither validates against them nor applies their defaults.
- A node's output goes into `state.artifacts` under the node's id (a `workflow()` step's `outputAs` names another key). `invoke()` returns `state.artifacts`. A `gmi` node's output is its text, a `tool` node's is the tool's `output`.
- `scratch` changes only through executors that return a scratch update: a `subgraph` node's `outputMapping`, an `extension` node whose output is an object, and a `voice` node (its checkpoint). Reducers merge those updates. Every key of an update, `__proto__` included (an output parsed from JSON can carry one), becomes an own key of `scratch`; no update sets the prototype of `scratch`.
- A `tool` node sends the tool the static `args` from `toolNode(name, { args })` and nothing from the graph state.

### Scheduling

- A node runs when every node with an edge into it has completed or been skipped, and it runs at most once per run. A router marks the targets it did not pick skipped; skipping goes no further, so a node whose incoming edges all come from skipped nodes still runs.
- Nodes that become ready together run concurrently, each on its own copy of the state. After such a batch the runtime merges the keys each node wrote to `scratch` and `artifacts`, in the order the nodes are declared: a reducer registered for the key (`scratch.<key>` or `artifacts.<key>`) combines each write with the value the key held before it, as when the nodes run one after another, so the value from before the batch counts once; without one the node declared later wins. A node's copy of a key it did not write is not merged, so it never undoes another node's write. The outputs of every node in the batch reach the nodes after it and the result.
- A node that fails stops the run: the runtime saves a checkpoint and emits `error`, `interrupt` and `run_end` (see [Checkpointing](./CHECKPOINTING.md)). `toolNode(name, { retryPolicy })` and a `workflow()` step's `retryPolicy` re-run a failed node first. A node that fails writes nothing to `scratch` or `artifacts` and records no result, so a resume runs it again. What a failed attempt did outside the graph, such as a call a tool made before it failed, is not undone, and the node's next run repeats it, so a `write` or `external` node should be safe to repeat.
- The events of a batch are yielded once every node of it has run, in the order the nodes are declared. When a node of the batch interrupts or fails, the run reports every node of the batch that completed, then that node and the stop. When the store refuses a checkpoint a node of the batch saves, or a function on one of its edges throws, the other nodes of the batch finish first, and the run then ends with that error and yields none of the batch's events (see [Checkpointing](./CHECKPOINTING.md#when-a-save-or-an-edge-throws)).

---

## AgentGraph

Use [`AgentGraph`](../architecture/AGENT_GRAPH.md) when you lay out the nodes and edges yourself.

### Minimal example

```typescript
import { AgentGraph, START, END, gmiNode, toolNode } from '@framers/agentos/orchestration';
import { z } from 'zod';

const graph = new AgentGraph({
  input:     z.object({ topic: z.string() }),
  scratch:   z.object({}),
  artifacts: z.object({}),
})
  .addNode('search',    toolNode('web_search', { args: { query: 'quantum computing' } }))
  .addNode('summarize', gmiNode({ instructions: 'Summarize the search results in 3 sentences.' }))
  .addEdge(START, 'search')
  .addEdge('search', 'summarize')
  .addEdge('summarize', END)
  .compile({ deps });

const result = await graph.invoke({ topic: 'quantum computing' });
console.log(result.summarize); // the summary text; result.search holds the tool output
```

`compile()` validates the graph and throws on an edge to an unknown node, a missing entry or exit edge, or a node that cannot be reached from `START`.

### Routing on a node's output

A `routerNode` returns the id of the node to run next. Give it a static edge to every node it can return; the runtime follows the one it names and marks the others skipped.

```typescript
import { AgentGraph, START, END, gmiNode, routerNode } from '@framers/agentos/orchestration';
import { z } from 'zod';

const labels = ['factual', 'creative', 'code'];

const graph = new AgentGraph({
  input:     z.object({ query: z.string() }),
  scratch:   z.object({}),
  artifacts: z.object({}),
})
  .addNode('classify', gmiNode({
    instructions: 'Classify the query as "factual", "creative", or "code". Reply with only the label.',
  }))
  .addNode('route', routerNode((state) => {
    const label = String(state.artifacts.classify ?? '').toLowerCase();
    return labels.find((id) => label.includes(id)) ?? 'creative';
  }))
  .addNode('factual',  gmiNode({ instructions: 'Answer with facts and name your sources.' }))
  .addNode('creative', gmiNode({ instructions: 'Write a creative, engaging response.' }))
  .addNode('code',     gmiNode({ instructions: 'Write clean, documented code with an explanation.' }))
  .addEdge(START, 'classify')
  .addEdge('classify', 'route')
  .addEdge('route', 'factual')
  .addEdge('route', 'creative')
  .addEdge('route', 'code')
  .addEdge('factual',  END)
  .addEdge('creative', END)
  .addEdge('code',     END)
  .compile({ deps });

const result = await graph.invoke({ query: 'Write a debounce function in TypeScript' });
// { classify: 'code', code: '...' }
```

```mermaid
graph TD
    S["START"] --> C["classify<br/><em>gmi: label the query</em>"]
    C --> R["route<br/><em>router: read artifacts.classify</em>"]
    R -->|factual| F["factual<br/><em>gmi</em>"]
    R -->|creative| CR["creative<br/><em>gmi</em>"]
    R -->|code| CO["code<br/><em>gmi</em>"]
    F --> E["END"]
    CR --> E
    CO --> E

    style R fill:#533483,stroke:#0f3460,color:#e0e0e0
    style F fill:#0f3460,stroke:#533483,color:#e0e0e0
    style CR fill:#0f3460,stroke:#533483,color:#e0e0e0
    style CO fill:#0f3460,stroke:#533483,color:#e0e0e0
```

`addConditionalEdge(source, fn)` stores its target as the placeholder `__CONDITIONAL__`, and the scheduler counts that placeholder as an edge from the source to every node in the graph, the source included. The source then waits on itself and every other node waits on the source, so no node runs and `invoke()` returns `{}`. Route with a `routerNode` as above.

### Loops

A node runs at most once per run, and a node in a cycle waits for the node before it in the same cycle, so a cycle never starts. `compile()` accepts cycles, and the run ends when only the nodes of the cycle and the nodes after it are left. Repeated work belongs inside a node, in the `gmi` node's tool loop (`maxInternalIterations`), or in a new run.

### Subgraphs

`subgraphNode(ir, { inputMapping, outputMapping })` runs another compiled graph as one node. `inputMapping` maps paths in the parent's `scratch` to paths in the child's input, and `outputMapping` maps paths in the child's artifacts to paths in the parent's `scratch`; the child's artifacts are also the node's output. The node looks the child up with `deps.subgraphResolver(graphId)` and runs it on the runtime that `deps.createSubgraphRuntime()` returns.

```typescript
import {
  AgentGraph, START, END, gmiNode, subgraphNode,
  GraphRuntime, NodeExecutor, InMemoryCheckpointStore,
} from '@framers/agentos/orchestration';
import { z } from 'zod';

const research = new AgentGraph({
  input: z.object({}), scratch: z.object({}), artifacts: z.object({}),
})
  .addNode('notes', gmiNode({ instructions: 'Collect research notes on fusion energy.' }))
  .addEdge(START, 'notes')
  .addEdge('notes', END)
  .compile({ deps });
const researchIR = research.toIR();

const production = new AgentGraph({
  input: z.object({ topic: z.string() }), scratch: z.object({}), artifacts: z.object({}),
})
  .addNode('research', subgraphNode(researchIR, { outputMapping: { notes: 'notes' } }))
  .addNode('write',    gmiNode({ instructions: 'Write a blog post from the research notes.' }))
  .addEdge(START, 'research')
  .addEdge('research', 'write')
  .addEdge('write', END)
  .compile({
    deps: {
      ...deps,
      subgraphResolver: (graphId) => (graphId === researchIR.id ? researchIR : undefined),
      createSubgraphRuntime: () => new GraphRuntime({
        checkpointStore: new InMemoryCheckpointStore(),
        nodeExecutor: new NodeExecutor(deps),
      }),
    },
  });

const result = await production.invoke({ topic: 'fusion energy' });
// result.research = the child's artifacts ({ notes: '...' }); result.write = the post
```

### Node options and policies

```typescript
gmiNode(
  {
    instructions: 'Summarize the document.',
    maxInternalIterations: 5, // read: caps the node's loop (default 10)
    parallelTools: false,     // read: runs a turn's tool calls together when true
    executionMode: 'react_bounded', // stored in the IR, not read
    temperature: 0.3,               // stored in the IR, not passed to providerCall
    maxTokens: 2048,                // stored in the IR, not passed to providerCall
  },
  {
    checkpoint: 'after',      // read: save a checkpoint after the node
    effectClass: 'read',      // read: on resume, a 'write', 'external' or 'human' node keeps its recorded output
    memory: { consistency: 'snapshot', read: { types: ['semantic'], maxTraces: 10 } }, // stored, not read
    guardrails: { output: ['pii-redaction'], onViolation: 'sanitize' },               // stored, not read
  },
)
```

The runtime reads a node's `checkpoint` flag and its `effectClass`. It does not read the `memory`, `discovery`, `persona` or `guardrails` policies; a `guardrailNode` is the step that checks content during a run, and a `humanNode` runs `pii-redaction` and `code-safety` through `deps.guardrailEngine` after an auto-accept, a judge's approval or a timeout accept, unless its `guardrailOverride` is `false`.

---

## workflow()

`workflow()` builds a graph from steps declared in order. `compile()` throws when `.input()` or `.returns()` is missing and when the graph has a cycle, and it always checkpoints after every node.

### Quick start

```typescript
import { workflow } from '@framers/agentos/orchestration';
import { z } from 'zod';

// Your application's own page fetcher.
declare function fetchPage(url: string): Promise<string>;

const pipeline = workflow('content-pipeline')
  .input(z.object({ url: z.string() }))
  .returns(z.object({ summary: z.string(), tags: z.string() }))
  .step('fetch',     { extension: { extensionId: 'web', method: 'fetchPage' } })
  .step('summarize', { gmi: { instructions: 'Summarize the fetched page in 3 sentences.' }, outputAs: 'summary' })
  .step('tag',       { gmi: { instructions: 'Extract 5 topic tags as a JSON array.' }, outputAs: 'tags' })
  .compile({
    deps: {
      ...deps,
      // An extension step receives the run's input and scratch.
      async extensionExecutor(_extensionId, _method, args) {
        const { input } = args as { input: { url: string } };
        return { success: true, output: { page: await fetchPage(input.url) } };
      },
    },
  });

const result = await pipeline.invoke({ url: 'https://example.com/article' });
console.log(result.summary, result.tags); // result.fetch holds { page }
```

A `tool` step sends the tool no arguments: `StepConfig` has no field for them, so a `tool` step cannot read the run's input. An `extension` step can: `deps.extensionExecutor` receives `{ input, scratch }`, and an object it returns is merged into `scratch` and kept as the step's artifact, so the `summarize` step's `providerCall` finds the page in `state.artifacts.fetch` and `state.scratch.page`. A `gmi` step is recorded as `single_turn` and runs the same loop as any `gmi` node, up to 10 turns while `providerCall` returns tool calls.

### Branches

`.branch(condition, routes)` takes a function and a map from route key to step config. The compiler adds a router node that runs the function, and a node per route.

```typescript
workflow('triage')
  .input(z.object({ ticket: z.string() }))
  .returns(z.object({ response: z.string() }))
  .step('classify', { gmi: { instructions: 'Classify as "billing", "technical", or "general".' } })
  .branch(
    (state) => String(state.artifacts.classify ?? '').trim(),
    {
      billing:   { gmi: { instructions: 'Handle the billing issue.' } },
      technical: { gmi: { instructions: 'Diagnose the technical issue.' } },
      general:   { gmi: { instructions: 'Answer the general inquiry.' } },
    },
  )
  .compile({ deps });
```

The router node returns the route key itself, and the runtime takes a router's return value as the id of the node to run next. The route nodes have generated ids (`branch-<key>-<n>`), so no node matches: every route node is marked skipped and the run continues with the step declared after the branch. To route on a value, build the graph with `AgentGraph` and a `routerNode` that returns node ids.

### Parallel steps

`.parallel(steps, join)` adds one node per step config, all connected from the previous step, and registers `join.merge` as reducers. `join.strategy`, `join.quorumCount` and `join.timeout` are stored and not read.

```typescript
// Your application's own search clients.
declare function searchWeb(query: string): Promise<string[]>;
declare function searchNews(query: string): Promise<string[]>;
declare function searchArxiv(query: string): Promise<string[]>;
const search: Record<string, (query: string) => Promise<string[]>> = {
  web: searchWeb, news: searchNews, arxiv: searchArxiv,
};

workflow('multi-source-research')
  .input(z.object({ query: z.string() }))
  .returns(z.object({ report: z.string() }))
  .parallel(
    [
      { extension: { extensionId: 'search', method: 'web' } },
      { extension: { extensionId: 'search', method: 'news' } },
      { extension: { extensionId: 'search', method: 'arxiv' } },
    ],
    { strategy: 'all', merge: { 'scratch.results': 'concat' } },
  )
  .step('synthesize', { gmi: { instructions: 'Synthesize the sources into a report.' }, outputAs: 'report' })
  .compile({
    deps: {
      ...deps,
      async extensionExecutor(_extensionId, method, args) {
        const { input } = args as { input: { query: string } };
        return { success: true, output: { results: await search[method](input.query) } };
      },
    },
  });
```

The three extension nodes become ready together and run concurrently. Each returns `{ results }`, which goes into its branch's `scratch` and, as the node's output, into its artifact. After the batch the `concat` reducer joins the three arrays into `scratch.results` in the order the steps are declared, and each node's artifact stays under its id (see [Scheduling](#scheduling)), so `synthesize`, which runs after all three, finds the results in `state.scratch.results` and in `state.artifacts`. Parallel `tool` steps reach `synthesize` through `state.artifacts` alone: a tool node's output goes only to its artifact.

### Human step

```typescript
workflow('content-approval')
  .input(z.object({ brief: z.string() }))
  .returns(z.object({ post: z.string() }))
  .step('draft',   { gmi: { instructions: 'Write a blog post draft from the brief.' } })
  .step('approve', { human: { prompt: 'Review the draft. Approve or request changes.' } })
  .step('publish', { tool: 'cms_publish', effectClass: 'external' })
  .compile({ deps });
```

The `human` step saves a checkpoint and emits `interrupt` with the reason `human_approval`, followed by `run_end`. Resume this workflow only on approval. `resume(runId)` marks the step complete with its recorded output (`{ prompt }`) and runs `publish`. To route on the answer, use [an AgentGraph with a router](../safety/HUMAN_IN_THE_LOOP.md#graph-human-nodes).

`compile()` rejects `requiresApproval: true` on a step that is no human step. Put a human step before the action. Compilation logs one [`workflow.settings_not_applied` warning](./WORKFLOW_DSL.md#step-primitives) for step `guardrails`, `onFailure: 'skip'` or `onFailure: 'retry'` without a tool retry policy. Only tool steps use `retryPolicy`, whatever `onFailure` says. A failed step stops the run once attempts run out. The runtime ignores step `memory` and `discovery` policies.

---

## mission()

`mission()` builds a linear graph from a template, a supplied plan or steps generated from the goal ([mission() API](./MISSION_API.md)).

```typescript
import { mission } from '@framers/agentos/orchestration';
import { z } from 'zod';

const research = mission('research')
  .input(z.object({ topic: z.string() }))
  .goal('Research quantum error correction and produce a concise 3-paragraph summary with citations.')
  .returns(z.object({ summary: z.string() }))
  .planner({ style: 'research' })
  .compile({ deps });

const artifacts = await research.invoke({ topic: 'quantum error correction' });
// outputs under gather-info, process-info, deliver-result, refine-output
```

- `planner.plan` takes precedence. Otherwise `style` selects a template (`research`, `qa` or `creative`) or asks a model for steps (`llm`). Omit `style` to select a template from the goal.
- With `style: 'llm'`, the first `explain()`, `invoke()` or `stream()` plans once. `maxSteps` defaults to 8. Await `explain(input)` before exporting the graph and save its `plan` for [resuming elsewhere](./MISSION_API.md#resuming-a-run).
- Generated instructions start with the goal in `<mission_goal>` tags. The compiler leaves `{{variable}}` placeholders in place. `.anchor(id, node, constraints)` splices a node into the chain.
- `plannerModel()` overrides the planning model and `executionModel()` sets the model for generated steps. `strategy`, `autonomy()`, `providerStrategy()`, `costCap()`, `maxAgents()` and `branches()` have no effect, and `compile()` names the methods you called in a `workflow.settings_not_applied` warning.
- `compile({ budget: { maxCostUSD: 5 } })` limits what planning and the default model steps spend.

---

## Voice Nodes

`voiceNode(id, config)` builds a `voice` node; `.on(exitReason, target)` maps the reason the voice session ended to the next node, and `.build()` returns the node.

```typescript
import { AgentGraph, START, END, voiceNode, gmiNode, toolNode } from '@framers/agentos/orchestration';
import type { GraphNode } from '@framers/agentos/orchestration';
import { VoiceNodeExecutor } from '@framers/agentos/orchestration/runtime/VoiceNodeExecutor';
import { z } from 'zod';

// Your application's own telephony bridge: resolves to the call's voice transport.
declare function openCallTransport(callerId: string): Promise<unknown>;

// An extension node; the object its executor returns is merged into scratch.
const connect: GraphNode = {
  id: 'connect',
  type: 'extension',
  executorConfig: { type: 'extension', extensionId: 'telephony', method: 'connect' },
  executionMode: 'single_turn',
  effectClass: 'external',
  checkpoint: 'none',
};

const callGraph = new AgentGraph({
  input:     z.object({ callerId: z.string() }),
  scratch:   z.object({}),
  artifacts: z.object({}),
})
  .addNode('connect', connect)
  .addNode('listen', voiceNode('listen', { mode: 'conversation', maxTurns: 10 })
    .on('turns-exhausted', 'resolve')
    .on('hangup', 'cleanup')
    .build())
  .addNode('resolve', gmiNode({ instructions: 'Determine the resolution from the call transcript.' }))
  .addNode('cleanup', toolNode('close_ticket'))
  .addEdge(START, 'connect')
  .addEdge('connect', 'listen')
  .addEdge('listen', 'resolve')
  .addEdge('listen', 'cleanup')
  .addEdge('resolve', END)
  .addEdge('cleanup', END)
  .compile({
    deps: {
      ...deps,
      voiceExecutor: new VoiceNodeExecutor((event) => console.log(event.type)),
      // Puts the transport at state.scratch.voiceTransport, where the voice node reads it.
      async extensionExecutor(_extensionId, _method, args) {
        const { input } = args as { input: { callerId: string } };
        return { success: true, output: { voiceTransport: await openCallTransport(input.callerId) } };
      },
    },
  });
```

A `conversation` or `listen-only` node ends with the first of these exit reasons: `hangup` (the transport emits `close` or `disconnected`), `turns-exhausted` (`maxTurns` turns, when it is above 0), `keyword:<word>` (with `exitOn: 'keyword'`, a final transcript containing one of `exitKeywords`), `silence-timeout` (with `exitOn: 'silence-timeout'`, 30 seconds without speech) and `interrupted` (an `AbortSignal` placed at `state.scratch.abortSignal` fires; a barge-in emits `voice_barge_in` and does not end the node). A `speak-only` node delivers `speakText` and ends with `completed`. The executor returns the target mapped to the exit reason, and the runtime runs that node and skips the others. The node still needs a static edge to each target, because the scheduler and the validator read only edges. An exit reason with no mapping follows every static edge, and a mapping back to the voice node itself does not run it again.

The executor needs the voice transport at `state.scratch.voiceTransport` and fails without it. A run starts with an empty `scratch` and no builder puts a transport there (`workflow().transport('voice', ...)` stores its settings and nothing reads them), so the host writes it from an earlier node, as the `connect` extension node does above. The transport is also kept as the `connect` artifact, so `invoke()` returns it. Voice events (`voice_session`, `voice_transcript`, `voice_barge_in`, `voice_turn_complete`) go to the callback passed to `VoiceNodeExecutor`, not to the graph's event stream.

| Option | Type | Read by the executor |
|---|---|---|
| `mode` | `'conversation' \| 'listen-only' \| 'speak-only'` | Yes (required) |
| `maxTurns` | `number` | Yes: ends the node with `turns-exhausted` (0 or unset = no limit) |
| `exitOn` | `'hangup' \| 'silence-timeout' \| 'keyword' \| 'turns-exhausted' \| 'manual'` | `'keyword'` and `'silence-timeout'` add their exit condition; the other values add none |
| `exitKeywords` | `string[]` | Yes, with `exitOn: 'keyword'` |
| `speakText` | `string` | Yes, on a `speak-only` node |
| `stt`, `tts`, `voice`, `endpointing`, `bargeIn`, `diarization`, `language` | | No: stored in the node's checkpoint and not applied |

---

## Checkpointing and Resume

```typescript
import { AgentGraph, InMemoryCheckpointStore } from '@framers/agentos/orchestration';

const store = new InMemoryCheckpointStore();

const graph = new AgentGraph(stateSchema, { checkpointPolicy: 'every_node' })
  // ...nodes and edges...
  .compile({ checkpointStore: store, deps });

let runId: string | undefined;
for await (const event of graph.stream({ topic: 'fusion energy' })) {
  if (event.type === 'run_start') runId = event.runId;
}

// After an interrupt or a failure: continue from the run's latest checkpoint.
const artifacts = await graph.resume(runId!);

// Fork a checkpoint with patched state and resume the fork.
const [latest] = await store.list(graph.toIR().id, { runId, limit: 1 });
const forkId = await store.fork(latest.id, { scratch: { approved: true } });
const forked = await graph.resume(forkId);
```

`AgentGraph` takes `checkpointPolicy` in its constructor (`'none'` by default); `workflow()` and `mission()` checkpoint after every node. Under every policy the runtime also saves a checkpoint when a node fails or interrupts the run. `InMemoryCheckpointStore` keeps checkpoints in process memory and takes no arguments. [`SqlCheckpointStore`](https://github.com/framerslab/agentos/blob/master/src/orchestration/checkpoint/SqlCheckpointStore.ts) keeps them in SQLite or Postgres through `@framers/sql-storage-adapter`, so a run resumes after a restart; implement [`ICheckpointStore`](https://github.com/framerslab/agentos/blob/master/src/orchestration/checkpoint/ICheckpointStore.ts) for any other durable store. Resume, forks and the policies are in [Checkpointing](./CHECKPOINTING.md).

---

## Graph Events

`stream(input)` yields [`GraphEvent`](https://github.com/framerslab/agentos/blob/master/src/orchestration/events/GraphEvent.ts) values:

```typescript
for await (const event of graph.stream({ topic: 'AI safety' })) {
  switch (event.type) {
    case 'node_start':
      console.log(`-> ${event.nodeId}`);
      break;
    case 'node_end':
      console.log(`ok ${event.nodeId} in ${event.durationMs}ms`);
      break;
    case 'interrupt':
      console.log(`paused at ${event.nodeId}: ${event.reason}`);
      break;
    case 'error':
      console.error(event.nodeId, event.error.code, event.error.message);
      break;
    case 'run_end':
      console.log('done', event.finalOutput);
      break;
  }
}
```

| Event | Payload | When |
|---|---|---|
| `run_start` | `runId`, `graphId` | The run begins |
| `node_start` | `nodeId`, `state` (input and scratch) | A node starts, and again before each retry |
| `node_end` | `nodeId`, `output`, `durationMs`, `telemetry` | A node completes |
| `edge_transition` | `sourceId`, `targetId`, `edgeType` | The runtime follows an edge to a node |
| `checkpoint_saved` | `checkpointId`, `nodeId` | A checkpoint is saved |
| `interrupt` | `nodeId`, `reason` (`human_approval`, `error`, `guardrail_violation`) | A human node pauses the run, or a node fails |
| `node_timeout` | `nodeId`, `timeoutMs` | A node's `timeout` expired |
| `error` | `nodeId`, `error.code`, `error.message` | A node failed (`NODE_EXECUTION_FAILED` or `NODE_TIMEOUT`) |
| `guardrail:hitl-override` | `nodeId`, `guardrailId`, `reason` | A human node's post-approval guardrails rejected the approval |
| `run_end` | `runId`, `finalOutput` (the artifacts), `totalDurationMs`, optional `usage` | The run finishes, fails or pauses |

The default `gmi` executor and the approval judge in `humanNode({ judge })` report `promptTokens`, `completionTokens`, `totalTokens` and, when available, `costUSD` in `node_end.telemetry`. The same fields in `run_end.usage` sum every attempt that reported usage, including failures, retries and parallel branches. A resume counts only new attempts. A child graph's usage counts in its parent when the runtime that `deps.createSubgraphRuntime()` returns has a `stream()`, as `GraphRuntime` does. A host executor can include these fields in its result's `metadata`.

Pass `compile({ budget: { maxCostUSD: 5 } })` to a workflow, mission or `AgentGraph` to check each default model call before sending it. This budget covers every run of that compiled graph and holds estimates for calls in progress. A refused `gmi` step emits an `error` and stops the run. If the budget refuses an approval judge, the human node pauses for a decision. A host that supplies its own `providerCall` handles its own spending.

A model-planned mission yields `mission:planning_start` and `mission:graph_compiled` before `run_start` on every stream; the second carries the plan's cost once. A `GraphRuntime` built with an `expansionHandler` also emits `mission:*` events; none of the builders sets one. The checkpoint it saves before an expansion is described in [Checkpointing](./CHECKPOINTING.md#the-checkpoint-before-an-expansion). The other event types the union declares (`text_delta`, `tool_call`, `tool_result`, `memory_read`, `memory_write`, `discovery_result`, `guardrail_result`) are not emitted by the runtime.

---

## Choosing the Right API

| If you need... | Use |
|---|---|
| Known steps in a fixed order | `workflow()` |
| Routing on a node's output | `AgentGraph` with a `routerNode` |
| A linear graph built from a goal | `mission()` |
| Several agents working on one task | [`agency()`](./AGENCY_API.md) (`sequential`, `parallel`, `debate`, `review-loop`, `hierarchical`, `graph`) |
| One model call | `generateText()` / `streamText()` |
| A voice turn inside a graph | `AgentGraph` with `voiceNode` |

---

## Related Guides

- [AgentGraph](../architecture/AGENT_GRAPH.md): node and edge types, state, subgraphs
- [workflow() DSL](./WORKFLOW_DSL.md): steps, branches, parallel steps
- [mission() API](./MISSION_API.md) — planning from a goal, templates, anchors and introspection
- [MissionPlanner](./MISSION_PLANNER.md) — comparing candidate graphs
- [Checkpointing](./CHECKPOINTING.md): [`ICheckpointStore`](https://github.com/framerslab/agentos/blob/master/src/orchestration/checkpoint/ICheckpointStore.ts), resume, forks
- [Unified Orchestration](./UNIFIED_ORCHESTRATION.md): the shared IR and runtime
- [Human-in-the-Loop](../safety/HUMAN_IN_THE_LOOP.md): approval flows
- [Voice Pipeline](../features/VOICE_PIPELINE.md): STT, TTS and transports
