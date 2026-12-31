# MissionPlanner

[`MissionPlanner`](https://github.com/framerslab/agentos/blob/master/src/orchestration/planning/MissionPlanner.ts) asks a model for candidate graphs, compares them and returns a graph for a host to run. [`mission()`](./MISSION_API.md) does not call this class. Use `.planner({ style: 'llm' })` on a mission when you want one ordered list of steps.

## Calling the planner

Import the class from `@framers/agentos/orchestration`. The host supplies a [`PlannerConfig`](https://github.com/framerslab/agentos/blob/master/src/orchestration/planning/types.ts), tool descriptions and the ids of available providers. All planning calls use `config.plannerLlmCaller` if present, otherwise `config.llmCaller`. Each receives system and user text and returns a promise of text containing JSON.

```typescript
import { MissionPlanner, type PlannerConfig } from '@framers/agentos/orchestration';

async function planReview(config: PlannerConfig) {
  const planner = new MissionPlanner(config);
  return planner.plan(
    'Compare the two proposals and flag missing evidence',
    { tools: [], providers: ['openai'] },
    event => console.log(event.type),
  );
}
```

## How it chooses a graph

1. The planner requests up to `branchCount` candidates concurrently, in the order linear, parallel, hierarchical, with at most one of each. It drops failed candidates and throws if none succeed.
2. Even with one candidate, a separate call scores feasibility, cost efficiency, latency and robustness. The planner takes the recommended branch, falling back to the first surviving candidate if the id is unknown.
3. Another call proposes refinements and revised cost and latency estimates. The planner applies `add_node`, `remove_node` and `add_edge`. Removing a node also removes its incident edges. Other changes can appear in the returned descriptions without changing the graph.
4. [`ProviderAssignmentEngine`](https://github.com/framerslab/agentos/blob/master/src/orchestration/planning/ProviderAssignmentEngine.ts) applies `config.providerStrategy` to the `gmi` nodes. It checks assignments against the available provider list. The host supplies credentials for execution separately.

## Using the result

`plan()` returns `allBranches` with the evaluation scores, the refined `selectedBranch` with provider assignments, the `refinements` descriptions and a `compiledGraph`. The optional callback receives planning progress. Its `mission:graph_compiled` event reports the selected branch's estimated cost. The planner does not measure planning spend or enforce `costCap`.

The graph uses empty state schemas, live memory consistency and checkpointing after every node. The planner does not run `GraphValidator` or execute the graph. Check the graph and the tools it names before passing it to [`GraphRuntime`](./ORCHESTRATION.md).
