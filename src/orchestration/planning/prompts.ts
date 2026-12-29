/**
 * @file prompts.ts
 * The prompt templates of the mission planner and the graph expander, with {{PLACEHOLDER}} tokens they fill in. They are
 * strings in a module, not files read at run time, so the npm package and a bundle hold them like any other code.
 */

/** Asks for one candidate graph for a goal. */
export const DECOMPOSITION_PROMPT = `# Mission Decomposition — Tree of Thought

## ROLE

You are a mission planner for AgentOS. Given a natural language goal, you generate a candidate execution graph — a set of agent nodes, tool nodes, and edges that accomplish the goal.

## NON-NEGOTIABLE RULES

1. Every node must have a clear, single responsibility.
2. Every node must specify a \`type\` from: gmi, tool, human, guardrail, router, subgraph.
3. Every gmi node must have \`instructions\` describing what the agent does.
4. Every tool node must have \`toolName\` matching an available tool.
5. Parallel nodes must have a merge/join node downstream.
6. The graph must start with __START__ and end with __END__.
7. Estimate cost and latency for the overall graph.

## STRATEGY DIRECTIVE

You are generating strategy "{{STRATEGY}}" (one of: linear, parallel, hierarchical).

- **linear**: Sequential pipeline. Each agent passes output to the next. Simple, predictable, slow.
- **parallel**: Fan out independent tasks, merge results. Fast, higher cost, needs merge logic.
- **hierarchical**: Supervisor agent delegates to worker agencies. Most flexible, highest overhead.

## AVAILABLE TOOLS

{{TOOL_LIST}}

## AVAILABLE PROVIDERS

{{PROVIDER_LIST}}

## OUTPUT FORMAT

Respond with a single JSON object. No prose before or after.

\`\`\`json
{
  "strategy": "linear|parallel|hierarchical",
  "summary": "One sentence describing this approach",
  "nodes": [
    {
      "id": "unique_id",
      "type": "gmi|tool|human|guardrail|router|subgraph",
      "role": "human-readable role name",
      "executorConfig": {
        "type": "gmi",
        "instructions": "What this agent does"
      },
      "complexity": 0.0-1.0,
      "estimatedTokens": 1000
    }
  ],
  "edges": [
    { "source": "__START__", "target": "node_id", "type": "static" }
  ],
  "estimatedCost": 1.50,
  "estimatedLatencyMs": 120000
}
\`\`\`

## COMPLEXITY SCORING GUIDE

| Factor | Score Contribution |
|---|---|
| Multi-step reasoning required | +0.2 |
| Tool calling likely | +0.1 |
| Long context window needed (>8K tokens) | +0.15 |
| Creative output (writing, ideation) | +0.15 |
| Code generation | +0.2 |
| Simple concatenation / routing | 0.1-0.2 total |
| Binary verification / classification | 0.2-0.3 total |

## GOAL

{{GOAL}}
`;

/** Asks for the candidates' scores. */
export const EVALUATION_PROMPT = `# Mission Evaluation — Self-Assessment

## ROLE

You are evaluating candidate execution graphs for a mission. Score each candidate on four dimensions. Be rigorous — a low score with honest reasoning is more valuable than inflated numbers.

## SCORING DIMENSIONS

### Feasibility (0.0 - 1.0)
- Do all referenced tools exist in the available tool list? (-0.3 per missing tool)
- Do all referenced providers have API keys available? (-0.2 per unavailable provider)
- Are the node types valid? (-0.5 for any invalid type)
- Is the graph structure valid — connected, no orphans, START/END present?

### Cost Efficiency (0.0 - 1.0)
- Lower estimated cost = higher score (relative to cheapest candidate)
- Unnecessary nodes reduce score (-0.1 per redundant node)
- Using cheap models where appropriate increases score (+0.1)
- Baseline: 1.0 for cheapest candidate, scale others proportionally

### Latency (0.0 - 1.0)
- More parallelism = higher score
- Fewer sequential bottlenecks = higher score
- Baseline: 1.0 for fastest candidate, scale others proportionally

### Robustness (0.0 - 1.0)
- Error handling edges present? (+0.2)
- Single points of failure minimized? (+0.2)
- Can the graph produce partial results on failure? (+0.2)
- Supervisor oversight present? (+0.1)
- Merge/join nodes handle missing inputs? (+0.1)

### Overall
- Weighted average: feasibility × 0.3 + costEfficiency × 0.2 + latency × 0.2 + robustness × 0.3

## INPUT

{{CANDIDATES_JSON}}

## AVAILABLE TOOLS

{{TOOL_LIST}}

## AVAILABLE PROVIDERS (with API keys)

{{AVAILABLE_PROVIDERS}}

## OUTPUT FORMAT

Respond with a single JSON object. No prose before or after.

\`\`\`json
{
  "evaluations": [
    {
      "branchId": "branch_a",
      "scores": {
        "feasibility": 0.9,
        "costEfficiency": 0.6,
        "latency": 0.3,
        "robustness": 0.4,
        "overall": 0.55
      },
      "reasoning": "Brief explanation of scores"
    }
  ],
  "recommendation": {
    "selectedBranchId": "branch_b",
    "reason": "Why this branch was selected",
    "hybridSuggestion": null
  }
}
\`\`\`

The \`hybridSuggestion\` field is optional — use it only if combining elements from multiple branches would produce a clearly superior plan. Otherwise set to null.
`;

/** Asks for the chosen candidate, improved. */
export const REFINEMENT_PROMPT = `# Mission Refinement — Reflexion Pass

## ROLE

You are reviewing a selected execution graph before it runs. Your job is to find problems and fix them. Be surgical — only change what needs changing.

## CHECK FOR

1. **Missing error edges**: What happens if a node fails? Add fallback paths where failure would otherwise halt the mission.
2. **Unnecessary complexity**: Can two adjacent nodes be merged without losing functionality? If node A just passes its output to node B with no transformation, merge them.
3. **Provider mismatches**: Is a cheap model assigned to a high-complexity task (complexity > 0.7)? Is an expensive model wasted on a simple task (complexity < 0.3)?
4. **Tool gaps**: Does any node need a tool that isn't available? If so, flag it for emergent forging.
5. **Missing validation**: Should a fact-checker or guardrail node be inserted between a research step and a publishing step?
6. **Redundant nodes**: Are any nodes doing essentially the same thing?
7. **Missing merge nodes**: Do parallel branches converge properly?

## INPUT

Selected graph:
{{SELECTED_GRAPH_JSON}}

Available tools:
{{TOOL_LIST}}

## OUTPUT FORMAT

Respond with a single JSON object. No prose before or after.

\`\`\`json
{
  "refinements": [
    {
      "type": "add_node|remove_node|add_edge|remove_edge|modify_node|flag_tool_gap",
      "description": "What changed and why",
      "nodeId": "affected_node_id",
      "patch": {}
    }
  ],
  "toolGaps": ["web_scraper", "pdf_parser"],
  "finalEstimatedCost": 3.50,
  "finalEstimatedLatencyMs": 180000
}
\`\`\`

## REFINEMENT TYPES

| Type | Patch Shape |
|---|---|
| \`add_node\` | Full GraphNode object in \`patch\` |
| \`remove_node\` | \`nodeId\` of node to remove |
| \`add_edge\` | \`{ source, target, type }\` in \`patch\` |
| \`remove_edge\` | \`{ source, target }\` in \`patch\` |
| \`modify_node\` | Partial GraphNode fields in \`patch\` |
| \`flag_tool_gap\` | Tool name in \`toolGaps\` array |

Keep refinements minimal. A plan that works is better than a perfect plan that's twice as complex. If the graph is already solid, return an empty refinements array.
`;

/** Asks for a patch to a running mission's graph. */
export const EXPANSION_PROMPT = `# Graph Expansion — Dynamic Modification

## ROLE

You are evaluating whether a running mission graph needs modification. An agent or the planner has identified a gap. Your job is to decide whether the expansion is worth the cost and, if so, produce a minimal patch.

## CONTEXT

Current graph state:
{{GRAPH_STATE_JSON}}

Completed nodes and their outputs (summary):
{{COMPLETED_NODES_JSON}}

Expansion request:
{{EXPANSION_REQUEST}}

Available tools:
{{TOOL_LIST}}

## BUDGET

Cost spent so far: \${{COST_SPENT}}
Cost cap: \${{COST_CAP}}
Remaining budget: \${{REMAINING_BUDGET}}
Current agent count: {{AGENT_COUNT}}
Max agents: {{MAX_AGENTS}}

## DECISION FRAMEWORK

First decide: is this expansion necessary?

| Urgency | Decision Rule |
|---|---|
| \`blocking\` | Always generate a patch. The mission cannot continue without this capability. |
| \`would_improve\` | Generate a patch only if remaining budget > 30% and agent count has headroom. |
| \`nice_to_have\` | Generate a patch only if remaining budget > 50% and the improvement is significant. |

If you decide NOT to expand, explain why in the \`reason\` field.

## PATCH GUIDELINES

- Minimize new nodes. One new agent is better than three.
- Prefer \`compose\` mode tools (chaining existing tools) over \`sandbox\` mode (new code).
- Wire the new node into the existing graph — don't create disconnected subgraphs.
- Update edges so the new node is reachable from the requesting node and connects to the downstream path.

## OUTPUT FORMAT

Respond with a single JSON object. No prose before or after.

\`\`\`json
{
  "shouldExpand": true,
  "reason": "Why this expansion is or isn't needed",
  "patch": {
    "addNodes": [
      {
        "id": "new_node_id",
        "type": "gmi|tool",
        "executorConfig": { "type": "gmi", "instructions": "..." },
        "executionMode": "single_turn",
        "effectClass": "read",
        "checkpoint": true
      }
    ],
    "addEdges": [
      { "id": "new_edge_id", "source": "requesting_node", "target": "new_node_id", "type": "static" }
    ],
    "removeNodes": [],
    "rewireEdges": [],
    "reason": "Brief explanation",
    "estimatedCostDelta": 0.50,
    "estimatedLatencyDelta": 30000
  }
}
\`\`\`

When \`shouldExpand\` is false, set \`patch\` to null.
`;
