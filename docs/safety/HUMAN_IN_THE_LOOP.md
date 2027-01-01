---
title: Human-in-the-Loop (HITL)
description: Five approval triggers, six handler factories (cli, slack, webhook, llmJudge, autoApprove, autoReject), the graph human node, and the runtime HumanInteractionManager. Pause AgentOS agent runs at any lifecycle event for human review.
keywords:
  - human in the loop
  - hitl
  - ai approval workflow
  - llm judge approval
  - agent safety gates
  - agency hitl
  - workflow human step
  - approval handler
  - slack approval bot
  - cli approval
  - agentos hitl
  - approval request decision
  - hitl timeout policy
---

# Human-in-the-Loop (HITL)

Pause an agent run at specific lifecycle events, route the pending action to a human (or an LLM judge, or both), and resume with an approve / reject / modify decision. AgentOS exposes HITL on three integration surfaces, each with its own contract. `agency({ hitl })` passes an `ApprovalRequest` to `hitl.handler` and acts on the `ApprovalDecision` it returns (`approved`, `reason`, `modifications`). A graph's human node resolves from its own `autoAccept`, `autoReject` or `judge` options, or suspends the run with an interrupt. The runtime `HumanInteractionManager` takes a `PendingAction` in `requestApproval()` and answers with its own `ApprovalDecision` type (`actionId`, `approved`, `rejectionReason`, `decidedBy`, `decidedAt`).

![Three HITL surfaces, each with its own decision contract. Agency lane: agency({ hitl }) with five opt-in approval triggers (beforeTool for listed tool names or '*', beforeAgent for listed agent names, beforeEmergent for spawn_specialist, beforeReturn for the final answer, and beforeStrategyOverride, which pauses nothing) and six handler factories; its contract is an ApprovalRequest, the handler's ApprovalDecision (approved, reason, modifications), with timeoutMs and onTimeout applied on beforeTool and beforeReturn, and a post-approval check (code-safety, pii-redaction) that can veto a yes. Graph lane: a human node resolves by autoAccept, autoReject or a judge, in that order, and otherwise suspends (a workflow() step takes no mode, so it always suspends); a yes no human gave is checked through deps.guardrailEngine when one is wired, and with no decision the runtime saves a checkpoint and emits an interrupt, and the host writes the answer into a fork of it and resumes. Runtime lane: HumanInteractionManager takes a severity-aware PendingAction through four interaction modes; requestApproval() notifies approval_required, submitApprovalDecision() answers with the manager's own ApprovalDecision type, and ToolOrchestrator and the step gate ask it before tools with side effects when hitl.enabled is set.](/img/diagrams/human-in-the-loop.svg)

## What HITL is in AgentOS

Three places HITL plugs in:

| Layer | Primitive | Source | Use when |
|---|---|---|---|
| **Agency** | [`HitlConfig`](https://github.com/framerslab/agentos/blob/master/src/api/types.ts) on `agency({ hitl: {...} })`; `agent()` accepts the field and does not read it | [`src/api/types.ts`](https://github.com/framerslab/agentos/blob/master/src/api/types.ts) | The host runs a multi-agent agency and wants declarative gates at specific lifecycle events (a tool name, an agent name, a specialist spawn, the final return). |
| **Workflow / graph** | `humanNode({ prompt, autoAccept?, autoReject?, judge? })` in an `AgentGraph`; `workflow()`'s `step({ human: { prompt } })` | [`src/orchestration/builders/nodes.ts`](https://github.com/framerslab/agentos/blob/master/src/orchestration/builders/nodes.ts) + [`src/orchestration/runtime/NodeExecutor.ts`](https://github.com/framerslab/agentos/blob/master/src/orchestration/runtime/NodeExecutor.ts) | The host owns an explicit graph and wants a node that suspends the run until the host resumes it. |
| **Runtime** | [`HumanInteractionManager`](https://github.com/framerslab/agentos/blob/master/src/orchestration/hitl/HumanInteractionManager.ts) implementing [`IHumanInteractionManager`](https://github.com/framerslab/agentos/blob/master/src/orchestration/hitl/IHumanInteractionManager.ts) | [`src/orchestration/hitl/`](https://github.com/framerslab/agentos/tree/master/src/orchestration/hitl) | A subsystem (planner, custom orchestrator, evaluator) needs severity-aware approval with clarification, edit, and escalation flows in addition to approve/reject. |

The agency-level surface is what most apps need. Reach for a human node when you're already authoring a graph. Reach for the runtime manager when you need the full clarification/edit/escalation vocabulary outside of an `agency()` run.

## Five approval triggers

`HitlConfig.approvals` is the declarative trigger surface. Every field is optional. A tool or agent named in `beforeTool` or `beforeAgent`, or `beforeEmergent` or `beforeReturn` set to `true`, pauses the run at that lifecycle event; `beforeStrategyOverride` pauses nothing (see the table below):

```typescript
import { agency, hitl } from '@framers/agentos';

const guarded = agency({
  agents: { worker: { instructions: 'Execute tasks.' } },
  hitl: {
    approvals: {
      beforeTool: ['delete-file', 'send-email'],
      beforeAgent: ['billing-specialist'],
      beforeEmergent: true,
      beforeReturn: true,
      beforeStrategyOverride: true,
    },
    handler: hitl.cli(),
  },
});
```

| Trigger | Pauses before | Typical use |
|---|---|---|
| `beforeTool: string[]` | Any tool whose name appears in the list (`'*'`: every tool), on every tool loop of the agency's seats and nested agencies, after `onBeforeToolExecution` has run | Destructive or high-cost tool calls (`delete-file`, `send-email`, `purchase`). |
| `beforeAgent: string[]` | Any agent in the agency whose name appears in the list | Specialists that should only run after human go-ahead (`billing-agent`, `legal-review`). |
| `beforeEmergent: boolean` | Runtime synthesis of a new specialist via `spawn_specialist` | Production agencies that allow emergent capabilities but require approval before the roster grows. |
| `beforeReturn: boolean` | The final answer leaves the agency | Customer-facing channels where the last response gets a human or judge review. |
| `beforeStrategyOverride: boolean` | Nothing: no strategy makes a `strategy-override` request. Like every trigger, setting it makes `agency()` require a `handler` | Reserved; set it and nothing pauses. |

A team a GMI launches with `launch_agency` runs under `agencies.hitl` (a `gmi()` agent's, or `AgentOSConfig.agencies` on the full runtime) at a root launch, after the gate the launching turn carries: its `beforeTool` list covers every tool call of every seat, a nested team's seats included, each call asked once, and a call whose turn has already stopped is refused without asking anyone. On the full runtime a seat's call to a composition the runtime's emergent engine holds is asked by the composition's name, and each step the composition reaches by the step tool's name, before the step runs. An approval is for the tool it was asked about: on the full runtime, a tool registered under the name while the approval was pending does not run under it, and the seat's call is refused (`STEP_REPLACED`) with nothing run. A handler that fails on a call of a nested team's seat fails the call of the root team, whose gate it is: the nested launch reports how its own team ran, every later tool call under that gate is refused, and the root team's call rejects with the handler's error once its strategy settles, as it does when the handler fails on a call of one of its own seats. Its `beforeAgent` and `beforeReturn` are asked in the root team alone.

Source: [`HitlConfig.approvals` in `src/api/types.ts`](https://github.com/framerslab/agentos/blob/master/src/api/types.ts).

## Six handler factories

The [`hitl`](https://github.com/framerslab/agentos/blob/master/src/api/hitl.ts) namespace exports six ready-to-use handler factories. Each returns a [`HitlHandler`](https://github.com/framerslab/agentos/blob/master/src/api/hitl.ts) (an async function taking [`ApprovalRequest`](https://github.com/framerslab/agentos/blob/master/src/api/types.ts) and resolving to [`ApprovalDecision`](https://github.com/framerslab/agentos/blob/master/src/api/types.ts)), so you compose them by wrapping in your own function when you need logging, fallback chains, or conditional routing.

Source: [`src/api/hitl.ts`](https://github.com/framerslab/agentos/blob/master/src/api/hitl.ts).

### `hitl.cli()`

Interactive terminal prompt. Reads from `process.stdin`. Before it asks, it prints the request's description, agent, action, type and details; for a tool call the details hold the arguments the tool will run with, so the approver sees the recipient, the path or the query being approved. Use locally and in interactive scripts; **not safe for CI or serverless**.

```typescript
handler: hitl.cli();
```

### `hitl.autoApprove()`

Approves every request immediately. Use in tests and CI.

```typescript
handler: hitl.autoApprove();
```

### `hitl.autoReject(reason?)`

Rejects every request. Use for dry-run mode where you want to confirm which actions *would* fire without permitting any.

```typescript
handler: hitl.autoReject('dry-run mode — no side effects permitted');
```

A [governed tool](./SAFETY_PRIMITIVES.md#governed-tools)'s dry run (`mode: 'dryRun'`) runs nothing and answers the model with the policy's `dryRunOutput(args)` (default `{ dryRun: true }`) as a successful result, where `autoReject` tells the model the call was skipped. The answer is the configured one, not the tool's own, so the model can take another path in the dry run than it would after a real call.

### `hitl.webhook(url)`

POSTs the [`ApprovalRequest`](https://github.com/framerslab/agentos/blob/master/src/api/types.ts) as JSON to your endpoint and reads back an [`ApprovalDecision`](https://github.com/framerslab/agentos/blob/master/src/api/types.ts). Non-2xx is treated as rejection with the status code as the reason. Use this when you have an in-house approval service.

```typescript
handler: hitl.webhook('https://approvals.example.com/decide');
```

### `hitl.slack({ channel, token })`

Posts the request to a Slack channel and **approves it at once**. The message asks for a `:white_check_mark:` or `:x:` reaction, and the handler reads none. Use it as an audit trail, and pair it with a handler that decides when the team must answer.

```typescript
handler: hitl.slack({ channel: '#approvals', token: process.env.SLACK_BOT_TOKEN! });
```

### `hitl.llmJudge({ ... })`

Delegates the decision to a model (OpenAI and the central judge model by default). `provider`, `model`, `apiKey` and `baseUrl` route the judge call as they route a `generateText()` call: a `baseUrl` sends it to that endpoint, and without one the provider's base-URL variable applies (`OPENAI_BASE_URL`, `ANTHROPIC_BASE_URL`). The judge replies with a structured `{approved, confidence, reasoning}` JSON object. When `confidence < confidenceThreshold` (default `0.7`), the reply lacks those fields, or the call fails, the request goes to the `fallback` handler, which rejects by default. The judge sees the request's type, agent, action, description and details.

```typescript
handler: hitl.llmJudge({
  model: 'gpt-6-luna',
  criteria: 'Approve unless the action would delete data, send messages externally, or spend more than $1.',
  confidenceThreshold: 0.8,
  fallback: hitl.cli(),
});
```

This is the recommended production default for agencies where most actions are low-risk: a cheap judge auto-handles the easy majority, the human only sees what the judge isn't confident about.

## The [`ApprovalRequest`](https://github.com/framerslab/agentos/blob/master/src/api/types.ts) / [`ApprovalDecision`](https://github.com/framerslab/agentos/blob/master/src/api/types.ts) contract

Source: [`ApprovalRequest` + `ApprovalDecision` in `src/api/types.ts`](https://github.com/framerslab/agentos/blob/master/src/api/types.ts).

Every handler receives this:

```typescript
interface ApprovalRequest {
  id: string;
  type: 'tool' | 'agent' | 'emergent' | 'output' | 'strategy-override';
  agent: string;             // name of the agent that triggered the pause
  action: string;            // short label (tool/agent name)
  description: string;
  details: Record<string, unknown>; // structured args / config
  context: {
    agentCalls: AgentCallRecord[];
    totalTokens: number;
    totalCostUSD: number;
    elapsedMs: number;
  };
}
```

At all four approval points, the handler must return a decision with `approved` set to the boolean `true` or `false`. If the decision is missing or `approved` has any other value, the gate raises an `AgencyConfigError` and skips `approvalDecided`. The same rules apply as when the handler throws. A tool or agent cannot run on that answer, a request to add a specialist fails, and `generate()` rejects if the error occurs at final approval.

```typescript
interface ApprovalDecision {
  approved: boolean;
  reason?: string;
  modifications?: {
    toolArgs?: unknown;     // never applied: a beforeTool approval that carries it is refused
    output?: string;        // replaces the final text (beforeReturn)
    instructions?: string;  // added to the agent's input (beforeAgent)
  };
}
```

When `approved: true` and `modifications` are set, the orchestrator applies them before proceeding. This is the path for "approve but with these changes": `output` on a `beforeReturn` approval replaces the final text (a `hitl.webhook()` endpoint can return a sanitized version of a text the post-approval check passes, but not clear one it blocks, as [the safety net](#guardrail-override-post-approval-safety-net) explains; `hitl.llmJudge()` returns no modifications), after the replacement has gone through the agency's output guardrails and the post-approval check (in an agency with an `output` schema, `parsed` is read from the replacement, and one that does not match the schema is returned with `parsed` undefined, without a second run of the strategy; a replacement equal to the strategy's text counts as an approval without modifications, and a text that does not match is retried under `generate()`, not under `stream()`; without one, a replacement that changes the text leaves `parsed` undefined), and `instructions` on a `beforeAgent` approval are added to the input of the agent it lets run, under every strategy (sequential, parallel, hierarchical, graph, review-loop, debate and panel), the post-approval check reads that input with them, and the agent's record in the result's `agentCalls` holds the input it was sent, the instructions included. Tool arguments are the exception. A `beforeTool` approval approves or refuses the arguments the call will run with; it never applies `modifications.toolArgs`, and it refuses an approval that carries them (anything but `undefined` or `null`), so the call is skipped rather than run with the arguments the approver meant to replace. Rewrite tool arguments in `onBeforeToolExecution`, which runs before the handler is asked.

## Timeout policy

A [saved agency run](../orchestration/AGENCY_API.md#saved-runs-and-resume)
asks again for every approval the remaining seats and the final return
require. A rejected final text, including a default timeout or a block by
the post-approval check, ends the run. A handler that throws or a timeout
under `onTimeout: 'error'` leaves it open for another attempt.

```typescript
hitl: {
  approvals: { beforeTool: ['delete-file'] },
  handler: hitl.webhook('https://approvals.example.com/decide'),
  timeoutMs: 60_000,
  onTimeout: 'reject',
}
```

| Field | Default | Meaning |
|---|---|---|
| `timeoutMs` | `30_000` | Milliseconds a `beforeTool` or `beforeReturn` handler may take before `onTimeout` decides. |
| `onTimeout: 'reject'` | (default) | The request is denied: a `beforeTool` call is skipped and the run goes on, and a `beforeReturn` request makes `generate()` reject with an `AgencyConfigError` whose message starts `Final output rejected by HITL`. |
| `onTimeout: 'approve'` | — | The request is approved as if the handler had approved it: the post-approval check runs, and the action proceeds unless the check vetoes it. Use sparingly. |
| `onTimeout: 'error'` | — | The request fails with `AgencyConfigError('HITL approval timed out')`: on `beforeTool`, the tool and every later one are skipped and the call rejects with that error once the strategy settles; on `beforeReturn`, `generate()` rejects with it. Use for hard SLAs where neither approve nor reject is acceptable on timeout. |

The timer covers `beforeTool` and `beforeReturn` requests, which `agency()` asks through `resolveApprovalDecision()` in [`src/api/runtime/approval-gate.ts`](https://github.com/framerslab/agentos/blob/master/src/api/runtime/approval-gate.ts). For `beforeAgent` and `beforeEmergent`, [`runBeforeAgentGate()` and `checkBeforeEmergentSpawn()`](https://github.com/framerslab/agentos/blob/master/src/api/runtime/strategies/shared.ts) ask through `askApprover()` with no timer. The run waits for the handler's answer however long it takes, and `onTimeout` never applies. Only a panel's `seatDeadlineMs` ends the wait of its seat.

## Guardrail-override post-approval safety net

After a `beforeTool`, `beforeAgent` or `beforeReturn` approval, `agency()` runs built-in pattern checks named by `postApprovalGuardrails` over the tool's name and arguments, the agent's name and the input the strategy passes it, or the final text, and vetoes the approval when one matches. That input is the one the strategy built for the agent, and the approver is shown it in `details.input`: under the sequential, graph, review-loop and debate strategies and at the panel's chair it carries what other agents wrote (the previous agent's output, the dependencies' outputs, the draft and the reviewer's feedback, the debate transcript, the seats' answers), so an earlier agent's output the check blocks vetoes the approval and never reaches the agent. There the check also reads the task and each of those outputs on its own, since the strategy writes more text after them, so a statement the check matches only at the end of a text (`rm -rf .`, a `DELETE FROM <table>` with nothing after it but whitespace and a semicolon) is caught at the end of the task or of an earlier agent's output as it is at the end of the input. The check reads every text as JSON, where a line break or a tab inside a text is written `\n` or `\t`; a space, a line break or a tab after such a statement still leaves it at the end of the text. Every strategy adds the approval's `modifications.instructions` to the agent's input, and the check reads the input as the strategy passes it and the text the agent is sent, the instructions included, so instructions the check blocks veto the approval. On a `beforeReturn` approval it reads the strategy's text and, when the approval's `modifications.output` replaces it, the replacement, after the agency's output guardrails have read it, so a replacement the check blocks vetoes the approval as a blocked final text does. A replacement does not clear a strategy text the check blocks: under `stream()` that text has been streamed before the approval is asked for, and under sequential, graph and review-loop it is the last agent's output in the result's `agentCalls`, so the check vetoes the approval whatever the replacement says. A webhook that redacts an SSN or a card number the `pii-redaction` check finds in the final text gets the call rejected, unless `pii-redaction` is left out of `postApprovalGuardrails`. These are fixed checks inside `agency()`, not the guardrail extension packs: `code-safety` looks for destructive commands and statements (`rm -rf /`, `mkfs.`, `dd ... of=/dev`, `DROP TABLE`, `TRUNCATE TABLE`, `chmod -R 777 /`, `shutdown` and others), `pii-redaction` for unredacted SSNs and card numbers, and any other id passes. A veto fires `guardrailHitlOverride` (its `toolName` is the tool's name, `agent:<name>` for an agent, or `return` for the final output) and skips the tool, turns the agent's approval into a rejection, so the agent does not run, or, for the final output, rejects `generate()` with an `AgencyConfigError`. A `beforeEmergent` approval gets no check. This catches the case where a human (or LLM judge) approves something destructive.

```typescript
hitl: {
  approvals: { beforeTool: ['delete-file'] },
  handler: hitl.llmJudge({ /* ... */ }),
  guardrailOverride: true,                            // default
  postApprovalGuardrails: ['pii-redaction', 'code-safety'], // default
}
```

Set `guardrailOverride: false` to disable the safety net and give the handler full autonomy. Default `true` is the right setting for production.

### Approvals of a governed tool

A [governed tool](./SAFETY_PRIMITIVES.md#governed-tools) listed in `approvals.beforeTool` is asked for first by the approval gate and governed when it runs. Its arguments hold the messages its evidence quotes, and the two built-in checks read them: an approved action is vetoed when a message it quotes holds a sixteen-digit number, a number shaped like a US social security number, or a command such as `shutdown`, `reboot` or `kill -9`, which are the messages a report about a person quotes. `postApprovalGuardrails` has no per-tool form: setting it to `[]` turns the checks off for the whole agency, for every other `beforeTool` approval, every `beforeAgent` approval and the final output as well. The governed tool's evidence check holds each quote to the host's store; it does not replace these content checks. Keep the default list unless the agency accepts losing them everywhere. The agency hears of any veto through `on.guardrailHitlOverride`.

The approver is asked before the evidence is checked: the gate runs before the tool's `execute()`, so the host's handler calls `verifyActionEvidence()` itself before it shows a person the quotes, and the governed tool checks again when it runs. The tool loops of `generateText()` and `streamText()` and the gate do not ask the tool's `refusalBeforeApproval()`, so a person can be asked about a call the governed tool then refuses. The handler and `on.approvalRequested` receive the arguments, quotes included; a callback that throws them back is written as `agency.callback_failed` with its name and the error's listed type and code, never its message.

## Graph `human` nodes

A human node suspends a graph run until the host resumes it. `workflow()` lowers `step('id', { human: { prompt } })` to `humanNode({ prompt, timeout })`: the step takes a prompt and the step's `timeout`, and nothing else, so it always suspends. The resolution modes below are options of [`humanNode()`](https://github.com/framerslab/agentos/blob/master/src/orchestration/builders/nodes.ts), which an [`AgentGraph`](../architecture/AGENT_GRAPH.md) takes as a node.

If the step takes longer than `timeout` milliseconds, the judge's call and the check after an approval together, `onTimeout` decides whether to accept, reject or fail the step (the default). A step that needs a person suspends at once. Neither `timeout` nor `onTimeout` applies while the run is suspended.

```typescript
import { humanNode } from '@framers/agentos/orchestration';

graph.addNode('human-review', humanNode({
  prompt: 'Approve the draft, or reject it with a reason.',
  judge: {
    model: 'gpt-6-luna',
    criteria: 'Approve unless the draft contains unverified claims or PII.',
    confidenceThreshold: 0.8,
  },
}));
```

Resolution modes, checked in this order:

| Mode | Behaviour |
|---|---|
| `autoAccept: true` | Resolve at once as approved. Use in tests. |
| `autoReject: true` or `'reason string'` | Resolve at once as rejected. Use for dry-run pipelines. For a dry run of the actions a tool takes, a governed tool's own `mode: 'dryRun'` runs nothing and answers the model with its configured `dryRunOutput`, not the tool's own response. |
| `judge: { model?, provider?, criteria?, confidenceThreshold? }` | The provider selected by `judge` receives the question, criteria and the run's full input, results (`artifacts`) and notes (`scratch`), as one JSON object. Results and notes omit top-level keys starting with `_`. The node uses the judge's `{ approved, confidence }`, with its `reasoning` when it gives one, at or above `confidenceThreshold` (default `0.7`). A lower score, a reply without a boolean `approved` and a number `confidence`, a failed call, or a run that JSON cannot write suspends the run for a person. |
| (none of the above) | Suspend: the runtime saves a checkpoint and emits an `interrupt` event. |

The judge's provider can differ from the one that wrote the draft. The node sends each section uncut, so long runs can cost more. The call takes the route of any other model call: when the judge's provider fails or refuses the request, for a run longer than its context window too, the host's fallback providers receive the run and one of them can decide. The run suspends for a person when the whole call fails.

After an automatic approval (`autoAccept`, the judge or `onTimeout: 'accept'`), the node asks the graph's `deps.guardrailEngine`, when present, to run `pii-redaction` and `code-safety`. This check reads only the question and the decision. A block turns the approval into `approved: false`. Setting `guardrailOverride: false` turns off the post-approval check. To check the run's content, put a [`guardrailNode`](../architecture/AGENT_GRAPH.md#guardrailnode) before the human node.

When a person answers, [`resume(id, patch)`](../orchestration/CHECKPOINTING.md#resuming-a-run) on a compiled `AgentGraph` puts the answer in the state. It marks the suspended human node complete with its recorded output (`{ prompt }`) without asking again. A plain edge to the next step continues even after a refusal.

Here a router checks the answer before the graph publishes a draft. Give it both edges when building the graph. Only an explicit approval selects `publish`.

```typescript
import { END, routerNode } from '@framers/agentos/orchestration';

graph
  .addNode('route', routerNode(state => state.artifacts['human-review']?.approved === true ? 'publish' : END))
  .addEdge('human-review', 'route')
  .addEdge('route', 'publish')
  .addEdge('route', END);

// After the interrupt, pass the answer to the same compiled graph.
await compiled.resume(runId, { artifacts: { 'human-review': { approved } } });
```

## Runtime [`HumanInteractionManager`](https://github.com/framerslab/agentos/blob/master/src/orchestration/hitl/HumanInteractionManager.ts)

Source: [`src/orchestration/hitl/HumanInteractionManager.ts`](https://github.com/framerslab/agentos/blob/master/src/orchestration/hitl/HumanInteractionManager.ts) + interface [`IHumanInteractionManager`](https://github.com/framerslab/agentos/blob/master/src/orchestration/hitl/IHumanInteractionManager.ts).

This is the richer surface of the full runtime: pass one as `hitlManager` in the `AgentOS` config and, with `toolOrchestratorConfig.hitl.enabled`, its `ToolOrchestrator` asks `requestApproval()` before a tool with `hasSideEffects: true` runs (a tool written as a plain definition says it the same way, beside `description`, `parameters` and `execute`); the emergent step gate asks it before a composed tool's side-effecting step. A call or a step whose stop has already come (its turn stopped, its time ran out) is refused (`STEP_ABORTED`) without asking. A pending approval is not withdrawn when the stop comes: the call waits for its answer, or for the request's timeout (`approvalTimeoutMs`, else the manager's `defaultTimeoutMs`), and is then refused, so nothing runs. Custom orchestrators can call it too. It speaks four interaction modes plus checkpoints and feedback ingestion:

```typescript
interface IHumanInteractionManager {
  requestApproval(action: PendingAction): Promise<ApprovalDecision>;
  requestClarification(request: ClarificationRequest): Promise<ClarificationResponse>;
  requestEdit(draft: DraftOutput): Promise<EditedOutput>;
  escalate(context: EscalationContext): Promise<EscalationDecision>;
  // ...checkpoint submission, feedback ingestion, status queries
}
```

If the manager returns no decision or its `approved` field is not a boolean, `ToolOrchestrator` refuses the call with `HITL error` and the standalone step gate refuses the step with `approval_failed`.

[`PendingAction`](https://github.com/framerslab/agentos/blob/master/src/orchestration/hitl/IHumanInteractionManager.ts) carries the dimensions a high-stakes approval needs: a severity level, a category, whether the action is reversible, potential consequences, and an estimated cost.

```typescript
type ActionSeverity = 'low' | 'medium' | 'high' | 'critical';

interface PendingAction {
  actionId: string;
  description: string;
  severity: ActionSeverity;
  category?: 'data_modification' | 'external_api' | 'financial'
           | 'communication'    | 'system'        | 'other';
  agentId: string;
  context: Record<string, unknown>;
  potentialConsequences?: string[];
  reversible: boolean;
  estimatedCost?: { amount: number; currency: string };
  alternatives?: AlternativeAction[];
  requestedAt: Date;
  timeoutMs?: number;
}
```

Escalation reasons ([`EscalationReason`](https://github.com/framerslab/agentos/blob/master/src/orchestration/hitl/IHumanInteractionManager.ts)) cover the situations the agent should not decide unilaterally:

```typescript
type EscalationReason =
  | 'low_confidence'         | 'repeated_failures'
  | 'ethical_concern'        | 'out_of_scope'
  | 'resource_limit'         | 'conflicting_instructions'
  | 'safety_concern'         | 'user_requested'
  | 'policy_violation'       | 'unknown_territory';
```

…and escalation decisions return one of:

```typescript
type EscalationDecision =
  | { type: 'human_takeover'; instructions?: string }
  | { type: 'agent_continue'; guidance: string; adjustedParameters?: Record<string, unknown> }
  | { type: 'abort'; reason: string }
  | { type: 'delegate'; targetAgentId: string; instructions: string };
```

Wire a notification handler ([`HITLNotificationHandler`](https://github.com/framerslab/agentos/blob/master/src/orchestration/hitl/IHumanInteractionManager.ts)) to surface new pending actions to whatever channel hosts your humans — a UI queue, a Slack channel, a PagerDuty incident, etc.

## Worked example — CLI handler (local dev)

```typescript
import { agency, hitl } from '@framers/agentos';

const writer = agency({
  provider: 'openai',
  model: 'gpt-6-luna',
  agents: {
    drafter: { instructions: 'Draft a paragraph based on the user input.' },
  },
  hitl: {
    approvals: { beforeReturn: true },
    handler: hitl.cli(),
    timeoutMs: 60_000,
    onTimeout: 'reject',
  },
});

const result = await writer.generate('Why AgentOS uses cognitive memory.');
console.log(result.text);
```

Running from a terminal pauses before the draft is returned and prints:

```
[APPROVAL NEEDED] Approve the final agency response before returning it.
Agent: __agency__ | Action: return
Type: output
Details: { output: '<the drafted paragraph>' }
Approve? (y/n):
```

The agent line names the agency (`__agency__` when it has no `name`), and the details hold the draft being approved. Approve and the draft returns. Answer `n`, or nothing within the 60 seconds of `timeoutMs` (`onTimeout: 'reject'`), and `generate()` rejects with an `AgencyConfigError` whose message starts `Final output rejected by HITL`.

## Worked example — LLM judge with CLI fallback (production default)

```typescript
import { agency, hitl } from '@framers/agentos';

const guarded = agency({
  provider: 'openai',
  model: 'gpt-6-luna',
  agents: {
    worker: {
      instructions: 'Execute requested tasks using the available tools.',
      // ...tools, etc.
    },
  },
  hitl: {
    approvals: {
      beforeTool: ['delete-file', 'send-email'],
      beforeReturn: true,
    },
    handler: hitl.llmJudge({
      model: 'gpt-6-luna',
      criteria: 'Approve unless the action would delete user data, send a message externally, or spend more than $1.',
      confidenceThreshold: 0.8,
      fallback: hitl.cli(),
    }),
    guardrailOverride: true,
    postApprovalGuardrails: ['pii-redaction', 'code-safety'],
  },
});
```

Routing pattern: cheap judge handles low-risk approvals; the human only sees calls the judge can't confidently decide.

## Worked example — Slack notification

```typescript
import { agency, hitl } from '@framers/agentos';

const teamAgency = agency({
  provider: 'openai',
  model: 'gpt-6-luna',
  agents: { worker: { instructions: 'Run the requested operation.' } },
  hitl: {
    approvals: { beforeTool: ['publish-blog-post'] },
    handler: hitl.slack({
      channel: '#approvals',
      token: process.env.SLACK_BOT_TOKEN!,
    }),
  },
});
```

The Slack handler posts the approval message to the channel and approves at once; it reads no reactions. Treat Slack as an audit trail and combine it with a gating handler when you need to *wait* on the team:

```typescript
import type { HitlHandler } from '@framers/agentos';

const slackThenWebhook: HitlHandler = async (request) => {
  await hitl.slack({ channel: '#approvals', token: process.env.SLACK_BOT_TOKEN! })(request);
  return hitl.webhook('https://approvals.internal/decide')(request);
};
```

## Worked example — a graph `human` node

```typescript
import { AgentGraph, START, END, gmiNode, humanNode } from '@framers/agentos/orchestration';
import { z } from 'zod';

const draftThenReview = new AgentGraph({
  input: z.object({ topic: z.string() }),
  scratch: z.object({}),
  artifacts: z.object({}),
})
  .addNode('draft', gmiNode({ instructions: 'Draft a 2-paragraph post on the topic.' }))
  .addNode('review', humanNode({
    prompt: 'Approve the draft (yes/no).',
    judge: {
      model: 'gpt-6-luna',
      criteria: 'Approve unless the draft contains unverified claims, PII, or marketing fluff.',
      confidenceThreshold: 0.8,
    },
  }))
  .addEdge(START, 'draft')
  .addEdge('draft', 'review')
  .addEdge('review', END)
  .compile({ deps: { /* host bindings: loopController, providerCall, guardrailEngine */ } });
```

For agencies that already use the higher-level `agency({ hitl: { approvals: { beforeReturn: true } } })`, prefer the agency-level surface; a human node is for explicit graphs that mix LLM, non-LLM, and human nodes.

## Pitfalls

**`hitl.cli()` hangs in non-interactive environments.** It reads from `process.stdin`. In CI, serverless, or any environment without a TTY, the handler never resolves: on a `beforeTool` or `beforeReturn` request the `onTimeout` policy fires after `timeoutMs`, and a `beforeAgent` or `beforeEmergent` request, which has no timer, never gets an answer. Use `hitl.autoApprove()` in CI and `hitl.cli()` only locally.

**`hitl.slack(...)` approves after notifying.** It does not wait for a reaction. Use it for audit, or wrap it in a webhook for blocking approval.

**`beforeEmergent: true` requires emergent to be enabled.** Setting `beforeEmergent: true` without `emergent: { enabled: true }` on the agency does nothing — there's no emergent path to gate. Pair the two.

**`postApprovalGuardrails` names built-in checks, not loaded guardrails.** The two ids it knows are `code-safety` and `pii-redaction` (the default list); any other id passes without a check, and the guardrail packs registered with a runtime are not consulted.

**A human node's resolution modes are checked in a fixed order.** `autoAccept` first, then `autoReject`, then `judge`: a node with `autoAccept: true` and a `judge` never asks the judge. Pick one mode per node.

## FAQ

**Does `beforeReturn` block streaming?** Yes — when `beforeReturn: true`, the agency's `stream.finalTextStream` does not emit until the handler resolves. `stream.textStream` (raw live chunks) continues unaffected.

**Can a handler modify the action without rejecting it?** For the final answer and for an agent run, yes. Return `{ approved: true, modifications: { output: '...' } }` from a `beforeReturn` approval to replace the final text (the replacement goes through the agency's output guardrails and the post-approval check, and one the check blocks rejects the call, as does any replacement of a strategy text the check blocks; with an `output` schema, `parsed` is read from the replacement, and one that does not match comes back with `parsed` undefined and no retry, unless it is the strategy's own text handed back, which counts as an approval without modifications and is retried under `generate()`, not under `stream()`), or `{ approved: true, modifications: { instructions: '...' } }` from a `beforeAgent` approval to add instructions to that agent's input. For a tool call, no: a `beforeTool` approval does not apply `modifications.toolArgs`, and it refuses an approval that carries them, so a handler that redacts or redirects an argument gets a skipped call, never the original one. Rewrite tool arguments in `onBeforeToolExecution`, which runs before the handler is asked.

**Do agency callbacks (`approvalRequested`, `approvalDecided`) fire for graph human nodes?** No — those callbacks are on [`AgencyCallbacks`](https://github.com/framerslab/agentos/blob/master/src/api/types.ts) and only fire for [`HitlConfig`](https://github.com/framerslab/agentos/blob/master/src/api/types.ts)-driven pauses. A human node that suspends yields an `interrupt` event on the compiled graph's `stream()`.

**Can the LLM judge see the full agent call history?** No. `hitl.llmJudge()` sends the judge only the request's type, agent, action, description and details. A handler of your own can read `ApprovalRequest.context.agentCalls` and pass it on. A `beforeReturn` request carries the run's agent calls and a `beforeTool` request carries none. A `beforeAgent` or `beforeEmergent` request carries a copy of the list of calls completed when the request was made; under `parallel` that list is empty. With a checkpoint store, each handler and callback gets a copy of its own.

In a graph, a `humanNode` judge receives the question, criteria and the full input, results and notes so far. The judge's provider sees the entire draft in the example above. Top-level keys starting with `_` are left out of results and notes.

## See also

- [Guardrails Usage](./GUARDRAILS_USAGE.md) — the guardrail packs a runtime loads; the post-approval check above runs its own built-in patterns instead.
- [Agency API](../orchestration/AGENCY_API.md) — full `agency()` reference, including the [`HitlConfig`](https://github.com/framerslab/agentos/blob/master/src/api/types.ts) field.
- [`workflow()` DSL](../orchestration/WORKFLOW_DSL.md) and [AgentGraph](../architecture/AGENT_GRAPH.md) — graphs with human nodes.
- [Emergent Capabilities](../architecture/EMERGENT_CAPABILITIES.md) — how `beforeEmergent` gates `spawn_specialist`.
- [Streaming Semantics](../architecture/STREAMING_SEMANTICS.md) — how `beforeReturn` interacts with the streaming surfaces.
- [`src/api/hitl.ts`](https://github.com/framerslab/agentos/blob/master/src/api/hitl.ts) — source for the six handler factories.
- [`src/api/types.ts`](https://github.com/framerslab/agentos/blob/master/src/api/types.ts) — [`HitlConfig`](https://github.com/framerslab/agentos/blob/master/src/api/types.ts), `ApprovalRequest`, `ApprovalDecision`.
- [`src/orchestration/hitl/`](https://github.com/framerslab/agentos/tree/master/src/orchestration/hitl) — runtime [`HumanInteractionManager`](https://github.com/framerslab/agentos/blob/master/src/orchestration/hitl/HumanInteractionManager.ts).
