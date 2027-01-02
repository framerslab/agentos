---
title: Agency API
description: High-level multi-agent factory for AgentOS — coordinate a roster of sub-agents under graph, sequential, parallel, or debate orchestration
keywords:
  - agency api
  - multi agent orchestration
  - agent roster
  - sequential strategy
  - parallel strategy
  - graph strategy
  - debate strategy
  - emergent agent creation
  - human in the loop
  - agency memory
  - structured zod output
---

# Agency API

> **Live runs**: side-by-side code + captured output for both the `graph` strategy (research → writer ‖ illustrator → reviewer DAG) and the `sequential` strategy with streaming + HITL approval are on the [agentos.sh demo gallery](https://agentos.sh/#live-demo). Source: [`examples/agency-graph.mjs`](https://github.com/framerslab/agentos/blob/master/examples/agency-graph.mjs), [`examples/agency-streaming.mjs`](https://github.com/framerslab/agentos/blob/master/examples/agency-streaming.mjs).

`agency()` is the high-level multi-agent factory in AgentOS. It coordinates a
named roster of sub-agents under a chosen orchestration strategy and returns a
single `Agent`-compatible interface so callers can swap a single agent for an
entire team without changing call sites.

What it does: strategy orchestration, session history, aggregate usage and
cost tracking, run limits (`controls`), [HITL](/features/human-in-the-loop) approval gates, structured Zod
output with validation retries, an in-memory provenance trail, specialists
spawned at runtime on the hierarchical strategy, a `listen()` WebSocket that
exchanges JSON text, and per-agent streaming events on the sequential and graph
strategies. It accepts `guardrails`, `rag`, `memory`, `security`,
`permissions` and `observability` and applies none of them: guardrail ids are
reported through `on.guardrailResult` with `enforced: false`, and no retrieved
context is added to a prompt. `connect()` always rejects; channel adapters are
wired outside `agency()`.

## Mental Model

Agency is the multi-brain primitive. Each roster member is an `agent()`: a
system prompt with its instructions and HEXACO traits, its tools and its hooks.
A member whose config sets `runtime: 'gmi'` (or sets no `runtime` in an agency
that does), or a pre-built `agent({ runtime: 'gmi' })`, is served by
[GMIs](/architecture/gmi). The strategies call a member's `generate()` or
`stream()`, and on the GMI path each call runs on a GMI built for it, on the
`'light'` profile: a persona, an affective mood and a reasoning trace, with no history
and no cognitive memory, whatever the member's `cognition` and `memory` options
say. A member seated with `sessionSeat()` runs as itself instead, on its own
profile, through one session of its own for the run ([GMI Seats](#gmi-seats)).
In an agency whose `hitl.approvals.beforeTool` is set, a GMI member's tool calls
wait for the approval handler as other members' calls do. The agency layer adds
three things on top of those members.

**1. Orchestration strategy declares how outputs flow between brains.**
Sequential chains them, parallel fans them out and synthesises, debate has them
argue and refine, hierarchical lets a coordinator dispatch, graph DAG declares
explicit dependencies, and panel has each member answer on its own model for a
chair to synthesise. The strategy is the data-flow shape. Picking the strategy
picks how brain-to-brain context propagates; the work itself happens inside
each brain.

**2. The strategy connects the agents.** It decides the order and what each
agent receives: the previous output (sequential), the same prompt (parallel
and panel), every prior argument (debate), the manager's delegations
(hierarchical) or its predecessors' outputs (graph); the hierarchical strategy
can add specialists at run time through [`EmergentAgentForge`](https://github.com/framerslab/agentos/blob/master/src/cognition/emergent/EmergentAgentForge.ts).
`agency()` builds no shared memory store and runs no retrieval of its own: the
`memory` and `rag` options are accepted and deferred on this path (see the
capability contract), and
[`AgencyMemoryManager`](https://github.com/framerslab/agentos/blob/master/src/agents/agency/AgencyMemoryManager.ts) and
[`AgentCommunicationBus`](https://github.com/framerslab/agentos/blob/master/src/agents/agency/AgentCommunicationBus.ts) are
exported classes a host wires itself.

**3. A team-wide coordination shell wraps the whole agency.** HITL approval
gates (`hitl.approvals.beforeTool` is enforced on every member's tool calls),
[run limits and a shared budget](#resource-controls) and structured Zod output (`output`).
These apply to the team rather than per-agent. `agency()` accepts
`guardrails`, `security`, `permissions`, `observability`, `rag` and `memory`
without applying them. The full runtime sets guardrails, observability,
retrieval and memory through its own config, and no surface acts on
`security` or `permissions`.

```mermaid
graph TB
    Input["Input"]
    subgraph Agency["Agency · coordination shell · HITL approvals · controls · structured output"]
        Strategy["Orchestration strategy<br/>sequential · parallel · debate<br/>review-loop · hierarchical · graph · panel"]
        subgraph Members["Agents (lightweight agent() members)"]
            direction LR
            A["Agent A<br/>instructions · personality<br/>tools · own session"]
            B["Agent B<br/>instructions · personality<br/>tools · own session"]
            C["Agent C<br/>instructions · personality<br/>tools · own session"]
        end
        Strategy -->|routes outputs| A
        Strategy -->|routes outputs| B
        Strategy -->|routes outputs| C
    end
    Input --> Strategy
    A --> Output["Coordinated output"]
    B --> Output
    C --> Output
```

Three frames worth keeping:

- **Per-agent isolation holds.** Each member is its own lightweight `agent()`
  with its own session history; nothing is shared between members except what
  the strategy passes between them.
- **Strategy is the flow, not the work.** Strategies define how outputs
  propagate between members. The work happens inside each member; the strategy
  decides who reads what and when.
- **Flows compose.** `agency()` returns an `Agent`, so an entire agency can sit
  inside another agency, or as a step inside `workflow()`, or as a node inside
  [`AgentGraph`](https://github.com/framerslab/agentos/blob/master/src/orchestration/builders/AgentGraph.ts). The brain abstraction stacks at every layer.

The `agency()` factory returns an `Agent`-compatible interface, so anywhere you
called `agent().generate(input)` you can drop in `agency().generate(input)`. The
team becomes a single composable unit.

## Scope: when to reach for `agency()`

`agency()` is for **single-request multi-agent coordination** — patterns where
one external request produces one coordinated multi-agent response. It is
deliberately *not* a general "all multi-agent patterns" abstraction; some
multi-agent patterns belong in your own orchestrator with `agent()` plus
agentos's lower-level primitives.

| Pattern | Use `agency()`? | Why |
|---|---|---|
| Research workflow: user asks a question, a researcher → writer → reviewer team produces one answer | Yes | Single request → coordinated response is the canonical fit |
| Customer support escalation: one user message routed through triage → specialist → supervisor | Yes | Same shape — one in, one coordinated out |
| Code review pipeline: one PR, parallel reviewers (style + security + tests) produce one review | Yes (use `parallel` or `graph`) | Fan-out / fan-in over a single input |
| Multi-agent debate to consensus on a single question | Yes (use `debate`) | The strategy is built for it |
| Long-running world simulation where a fixed roster of agents all run in parallel every turn against an evolving world state (e.g. paracosm) | **No** | Each simulation turn is closer to N independent `agent().session()` calls coordinated by your loop than to one `agency().generate()` call. Build your own turn loop; use `agent()` + (optionally) [`EmergentAgentForge`](https://github.com/framerslab/agentos/blob/master/src/cognition/emergent/EmergentAgentForge.ts) / [`EmergentAgentJudge`](https://github.com/framerslab/agentos/blob/master/src/cognition/emergent/EmergentAgentJudge.ts) for runtime synthesis |
| Multi-turn conversation with persistent agent roster, shared [`AgencyMemoryManager`](https://github.com/framerslab/agentos/blob/master/src/agents/agency/AgencyMemoryManager.ts), and persistent specialists from `spawn_specialist` across turns | **No** | `agency().session()` keeps the session's message history and usage totals. `agency()` keeps no shared memory, and each `.send()` starts from the configured roster: a specialist `spawn_specialist` adds during one call is gone in the next, whatever `emergent.tier` names. Build your own multi-call coordination on top, or [open an issue](https://github.com/framerslab/agentos/issues) describing the use case |
| Companion app where a single agent has a persistent identity across many user turns | **No** — use `agent()` directly | `agent().session()` already covers this. agency() is overkill for single-agent stateful chat |

The shared rule: if your problem decomposes into "one external request →
one coordinated response", `agency()` is the right primitive. If your problem
is fundamentally multi-turn with state evolving between turns, build your
own orchestrator and reach into agentos for the lower-level primitives
(`agent()`, [`AgencyMemoryManager`](https://github.com/framerslab/agentos/blob/master/src/agents/agency/AgencyMemoryManager.ts), [`AgentCommunicationBus`](https://github.com/framerslab/agentos/blob/master/src/agents/agency/AgentCommunicationBus.ts), [`EmergentAgentForge`](https://github.com/framerslab/agentos/blob/master/src/cognition/emergent/EmergentAgentForge.ts),
[`EmergentAgentJudge`](https://github.com/framerslab/agentos/blob/master/src/cognition/emergent/EmergentAgentJudge.ts), the cognitive memory layer) directly.

---

## Table of Contents

1. [Mental Model](#mental-model)
2. [Scope: when to reach for agency()](#scope-when-to-reach-for-agency)
3. [API Hierarchy](#api-hierarchy)
4. [Minimal Example](#minimal-example)
5. [Models, Providers and Keys per Agent](#models-providers-and-keys-per-agent)
6. [Model Pools, Seating and the Panel Strategy](#model-pools-seating-and-the-panel-strategy)
7. [Orchestration Strategies](#orchestration-strategies)
   - [Saved Runs and Resume](#saved-runs-and-resume)
8. [Adaptive Mode](#adaptive-mode)
9. [Emergent Agent Creation](#emergent-agent-creation)
10. [Human-in-the-Loop (HITL)](#human-in-the-loop-hitl)
11. [Memory and RAG](#memory-and-rag)
12. [Voice and Channels](#voice-and-channels)
13. [Guardrails and Security](#guardrails-and-security)
14. [Permissions](#permissions)
15. [Resource Controls](#resource-controls)
16. [Observability and Callbacks](#observability-and-callbacks)
17. [Structured Output with Zod](#structured-output-with-zod)
18. [Nested Agencies](#nested-agencies)
19. [GMI Seats](#gmi-seats)
20. [Hierarchical Delegation — Manager Dispatches Dynamically](#hierarchical-delegation--manager-dispatches-dynamically)
21. [Full-Featured Example](#full-featured-example)

---

## API Hierarchy

The public API has several entry points. `agency()` builds its members with
`agent()`, and `agent()` calls `generateText()` and `streamText()`; the
orchestration builders (`workflow()`, `mission()`, `AgentGraph`) compile to a
graph that `GraphRuntime` executes on the default node executor, or on executors
the host supplies in `deps`.

| Entry point | Adds | Best for |
|---|---|---|
| `generateText()` | Nothing — raw call | One-shot prompts, evals |
| `streamText()` | Streaming tokens | Chat UIs, long responses |
| `generateImage()` | Image generation | Visuals, multi-modal pipelines |
| `agent()` | Session history, tools | Single-agent assistants |
| `agency()` | Multi-agent orchestration, HITL approvals, run limits | Research pipelines, content teams, autonomous workflows |
| `workflow()` | A typed DAG of tool, model and human steps | Multi-stage pipelines with branching logic |
| [`AgentGraph`](https://github.com/framerslab/agentos/blob/master/src/orchestration/builders/AgentGraph.ts) | Programmatic graph construction with conditional, discovery and personality edges | Custom topologies, dynamic routing |

---

## Minimal Example

Three lines to create and run a two-agent research pipeline:

```typescript
import { agency } from '@framers/agentos';

const team = agency({
  agents: {
    researcher: { instructions: 'Find relevant facts.' },
    writer:     { instructions: 'Write a clear, concise summary.' },
  },
  strategy: 'sequential',
});

const result = await team.generate('Summarise recent advances in fusion energy.');
console.log(result.text);
```

Set `OPENAI_API_KEY` (or another provider's key) and the agency auto-detects
the provider.  Pass `provider: 'openai', model: 'gpt-6.3-astra'` (or any other
provider/model pair) to control the model explicitly.

---

## Models, Providers and Keys per Agent

Every roster entry is a `BaseAgentConfig` or a pre-built `agent()`. For a
config entry, `model`, `provider`, `apiKey` and `baseUrl` set on the seat win
over the agency-level values, and each of the four is inherited on its own when
the seat leaves it out. A seat `baseUrl` that is empty or whitespace alone is
unset and counts as left out: the seat inherits the agency-level `baseUrl`
under the rule below, as a seat with none does. A seat's `tools` are merged
with the agency's `tools`. The seats and chair share the agency's [budget](#resource-controls).
Set `effort`, `thinking` and `maxTokens` on each seat. Setting them on the
agency gives a warning because they reach neither the seats nor the chair.
Agency-level `instructions`
go to the chair (parallel), the judge (debate) and the coordinator
(hierarchical). The agency applies its [output schema](#structured-output-with-zod)
to the final text or, in a sequential or graph stream, to the last seat's
answer. A seat's own `output` has no effect. A
pre-built `agent()` in the roster runs as it is and inherits nothing. The
agency's `hitl.approvals.beforeTool` list is not copied into any seat: it is
enforced per call, on config seats and pre-built seats alike (see
[Approval triggers](#approval-triggers)).

```typescript
const team = agency({
  // Default for seats that set nothing, and the chair for parallel, debate and hierarchical.
  provider: 'openai', model: 'gpt-6.3-astra',
  agents: {
    drafter: { instructions: 'Draft the answer.' },                                  // openai / gpt-6.3-astra
    checker: { provider: 'anthropic', model: 'claude-opus-5-5', effort: 'high',
               instructions: 'Check every claim in the draft.' },
    local:   { provider: 'ollama', model: 'llama3.2', baseUrl: 'http://127.0.0.1:11434',
               instructions: 'Summarize in three sentences.' },
    keyed:   { provider: 'gemini', model: 'gemini-3.1-pro-preview', apiKey: process.env.GEMINI_REVIEW_KEY,
               instructions: 'Give a second opinion.' },
  },
  strategy: 'sequential',
});
```

Because the four values are inherited one by one, set `provider`, `model` and
the key together on every seat of a multi-vendor roster:

- A seat that sets `provider` but not `model` inherits the agency's model id. An
  Anthropic seat that inherits `gpt-6.3-astra` gets a 404 from Anthropic, which is
  not retried on another provider, and the seat fails.
- An agency-level `apiKey` or `baseUrl` belongs to the provider the agency's
  own calls go to. A config seat that sets none inherits them only when its
  calls go to that same provider; a seat whose calls go to another provider
  (its own `provider`, or one its `model` names, described next) does not, so
  an OpenAI key never reaches Anthropic through a seat. Nor does a seat whose
  calls go to auto-detection: under an agency that names its provider only
  by its model's prefix (`model: 'openai:gpt-6.2-sol'`), a seat with a plain
  `model` (`gpt-6-luna`) has no provider to inherit, so it goes to
  whichever provider the environment's keys select and uses that provider's
  key. Write the prefix on the seat's model (`openai:gpt-6-luna`) or set its
  `provider` to share the agency's key. When the agency's provider is left to
  auto-detection (no `provider` and no prefix on its `model`), it is unknown,
  and every seat that sets none inherits the agency's key and URL.
- A seat value set explicitly to `undefined` (for example
  `apiKey: process.env.UNSET_VAR`) counts as set and blocks inheritance. A
  seat that sets `provider: undefined` goes to auto-detection, so under an
  agency whose provider is known it does not inherit the agency's key or URL.

A seat `model` written as `provider:model` (`anthropic:claude-opus-5-5`) names
its provider and does not inherit the agency's `provider`. A call goes to the
provider its `model` prefix names (`provider:`, which wins over `provider`
except under `provider: 'ollama'`, or `provider/` when `provider` is unset or
repeats it; an id that also holds a colon takes the `provider/` form only
when `provider` repeats it), or else to its `provider`. Under `provider: 'openrouter'` a
`vendor/model` id (`anthropic/claude-sonnet-5-5`) stays an OpenRouter id and
the seat keeps the agency's OpenRouter key. A colon splits an id only when its
prefix is a provider agentos knows: `qwen2.5:7b` under `provider: 'ollama'`
and `meta-llama/llama-3.3-70b-instruct:free` under `provider: 'openrouter'`
stay whole, and under `provider: 'ollama'` an id is never split. A colon id
whose prefix is not a provider agentos knows, with no `provider`, is rejected:
`qwen2.5:7b` alone throws and asks for `provider: 'ollama'`, rather than being
sent to whichever cloud provider the environment's keys select. An Ollama tag named after a provider (`mistral:7b`) is the one
case to watch: as a seat `model` under an Ollama agency it names the Mistral
provider and goes to Mistral's API, so a seat that means the local tag writes
`provider: 'ollama'` itself.

Keys resolve per seat: the seat's `apiKey`, else the agency's `apiKey` when the
seat inherits it (above), else a
key set with `setDefaultProvider()` (used when that default names no provider
or names the seat's provider), else the provider's environment variable
(`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, and so on). A
comma-separated key value becomes a rotating key pool. A seat with no key at
all fails without failover, with one exception: `provider: 'anthropic'` with no
Anthropic key but an `OPENROUTER_API_KEY` in the environment is routed through
OpenRouter as `anthropic/<model>` and reports `provider: 'openrouter'`. In an
agency with a model pool or a panel, the rules of the next section replace this
paragraph: a seat's key never comes from a default that names no provider, and
Anthropic is never rerouted.

Options passed to `generate(prompt, options)` apply to every seat and to the
chair. A `model` or `provider` passed there replaces every seat's own setting,
so configure models on the roster, not per call.

Each seat keeps the default provider failover. When a seat's call fails with a
retryable error (HTTP 401, 402, 403, 408, 409, 429 or 500 and above, a network
error or a timeout), the call is retried on the providers whose keys are in the
environment. With no `policyTier` set, the order and models are: OpenAI
`gpt-6.3-astra`, Anthropic `claude-sonnet-5-5` (effort `low`), OpenRouter `openai/gpt-6.3-astra`,
Gemini `gemini-3.1-pro-preview`; the seat's own provider is skipped. The
seat's result and its `agentCalls` record then name the provider and model
that answered, and the record carries `fallback`. To pin every seat and the chair to their
configured providers, pass `generate(prompt, { fallbackProviders: [] })`; to pin
one seat, put a pre-built `agent({ ..., fallbackProviders: [] })` in the roster.

The per-seat ledger `agentCalls` records each seat's name, input (the text the
seat was sent, a `beforeAgent` approval's instructions included), output, tool
calls, usage and duration; the chair's own call is not in it. The result's
top-level `provider` and `model` are the chair's for parallel, debate and
hierarchical, the last seat's for sequential, and the last result of the final
tier for graph. review-loop results and `stream()` results carry neither.

---

## Model Pools, Seating and the Panel Strategy

`modelPool` names the models a seat may sit on. Each entry sets `provider` and a
plain `model` id (a `provider:` prefix is rejected) and may set `apiKey`,
`baseUrl`, `effort`, `thinking` and `maxTokens` (the defaults of a seat that
sits there and sets none of its own), `weight` (its share under `weighted` and
`round-robin`) and `vendor` (who trained the model, when the ids do not say).
A pool entry may name `openai`, `openrouter`, `requesty`, `opper`, `voight`, `minimax`,
`ollama`, `anthropic`, `groq`, `together`, `mistral`, `xai`, `venice`, `bf16`, `gemini`, `claude-code-cli` or
`gemini-cli`. A config seat that names neither `provider` nor `model` is a
pooled seat: on every call it is filled from the pool, from the entries its
`from` list names (default: every entry, in pool order). A seat with its own
`provider` or `model` is a fixed seat; a pre-built `agent()` runs as it is.

```typescript
const team = agency({
  strategy: 'panel',
  modelPool: {
    opus:   { provider: 'anthropic', model: 'claude-opus-5-5' },
    astra:  { provider: 'openai',    model: 'gpt-6.3-astra' },
    gemini: { provider: 'gemini',    model: 'gemini-3.1-pro-preview' },
  },
  seating: { policy: 'preferred', distinct: 'vendor' },
  agents: {
    correctness: { instructions: 'Find logic errors.' },
    security:    { instructions: 'Find security defects.', from: ['astra', 'gemini'] },
    failure:     { instructions: 'Find silent failures.' },
  },
  chair: { from: ['opus'], instructions: 'Merge the findings.' },
  panel: { seatDeadlineMs: 120_000, concurrency: 3 },
  quorum: { minAgents: 2, minVendors: 2 },
});

const result = await team.generate('Review this change.');
result.seats;   // one record per seat: status, entry, provider, model, vendor, finishReason, truncated, text, usage, durationMs, error
result.chair;   // the chair's record
result.quorum;  // { met, healthy, providers, vendors, shortfall? }
result.seating; // which entry sat in each seat, which entries were available, which were skipped and why
```

### Seating

`seating.policy` decides which available candidate a pooled seat takes:
`preferred` (default) takes the first, `weighted` draws by `weight`,
`round-robin` rotates call after call, `random` draws evenly. `seed` (a whole
number from 0 to 4294967295, or a string) fixes the sequence of draws under
`weighted` and `random`. `distinct` keeps seats on different vendors, providers
or models while the pool allows it: `'vendor'` by default under `panel` and
`parallel`, `false` under the other strategies. Fixed seats are seated first,
so a fixed seat holds its vendor; pooled seats follow, the most constrained
first.

An entry is available when its provider's requirement is met and its circuit
breaker is closed: a key for an API provider, a base URL for `ollama`, the
binary on `PATH` for a CLI provider. An entry that fails is skipped for the
call and listed in `seating.skipped` with the reason. Outside `panel`, a seat
with no available candidate throws `AgencySeatingError` before any model is
called, and a pooled seat's failover chain is its other available candidates,
each with its own key (in preference order under `preferred`, by weight then
pool order otherwise). Under `panel` a seat with no candidate is recorded
`unseated`, a pooled seat has no chain, and a fixed seat keeps the
`fallbackProviders` it names and no default chain. Every result carries
`seating`.

### Strict credentials and redaction

In an agency with `modelPool`, `seating`, `chair`, `panel`, `quorum.minVendors`
or `strategy: 'panel'`, one resolver gives every seat, pool entry and the chair
its key and URL: the entry's or seat's own, else a `setDefaultProvider()`
default that names that provider, else the provider's environment variable. The
agency-level `apiKey` and `baseUrl` reach only a fixed seat or chair on the
agency's own provider; a default that names no provider reaches no seat;
Anthropic is never rerouted through OpenRouter; a provider with no key of its
own fails. The rule rides every hop of a seat's chain, and the parallel and
debate synthesizer, the hierarchical manager, a spawned specialist and the
emergent judge resolve their keys the same way. A fixed seat's own
`fallbackProviders` hops get their keys at seating; a hop whose requirement is
unmet is dropped for the call and listed in `seating.skipped`. A seat with
`runtime: 'gmi'` is rejected in such an agency; put a `gmi()` agent in the
roster as a pre-built seat instead. Agencies without these options keep the
rules of the previous section; their emergent judge takes the agency-level key
on the agency's provider, else a default that names its provider, and leaves
the provider's variables to the usual order, as the manager's and the
specialists' calls do.

Every credential of eight characters or more that the call can send (from the
config, a default or the environment; a comma-separated key pool part by part;
a pre-built seat's own key, URL and hops, a nested agency's level, pool, seats
and chair included) is replaced with `[redacted]` in the result's text,
`agentCalls` (outputs, tool arguments and results, an Error a tool returned
as its output included, and a class instance it returned, or an Error with a
`toJSON` of its own, held as its JSON, masked, as the tool turn carried it; an
object's keys are masked as its values are), `toolCalls`, `transcriptDelta`,
seat records, thrown errors (message, stack, cause and details; an error whose
own `toJSON` still writes a listed value, read from a private field or a
closure, is replaced by a plain Error with its name, code, `httpStatus` and
masked message and stack), `on.error` and `agentEnd`
payloads, the provenance trail (an approval decision's reason and
modifications, its numbers included), stream parts (a secret split between two text
chunks, or around a tool call and its result between two steps, is masked
whole; every other string of a part too), tool errors and tool turns (a tool result that holds a
credential reaches the seat's next request masked; a successful result is
masked by the listed values alone, so a URL it returns keeps its query and
credentials as the tool gave them, while a failed tool's text also loses any
URL credentials and `key=` value; the output is masked as a value before it is
serialized, so a listed value with a quote or a backslash, which JSON escaping
would change, is masked whole, a number whose digits hold a listed value
becomes the string `[redacted]` (in a tool's output, a pre-built seat's tool
calls and tool-result parts included, and an approval decision alone: the
library's own counts, durations and timestamps stay numbers), the call record and the tool-result part hold
the masked output, and the turn the next request carries stays JSON; an output JSON leaves out, a function or
a symbol, is sent as an absent one is, and the tool stays a success; an output that cannot be written as JSON,
a getter or a `toJSON` that throws, fails the tool as it does without a mask), `onFallback` and the `fallback_fired` and
`fallback_exhausted` log lines. What a seat answers reaches the next seat, a
synthesizer, a manager or the chair masked. A pre-built seat's answers and
errors are masked as they leave it, a rejected `generate()` included, a frozen
seat's too; its own requests to its provider are its own.

Per call, a pooled agency rejects `model`, `provider`, `apiKey`, `baseUrl`,
`fallbackProviders`, `onFallback`, `router`, `routerParams`, `hostPolicy`,
`policyTier` and `customModelParams.model` or `.models` with
`AgencyConfigError`, since each would move every seat off its seating. Under
`panel` a call accepts only `temperature`, `topP`, `frequencyPenalty`,
`presencePenalty`, `maxTokens`, `thinking`, `effort`, `requestTimeout`,
`cache`, `promptCacheKey`, `promptCacheRetention`, `serviceTier`, `store`,
`cacheDiagnostics`, `sessionId`, `usageLedger`, `source`, `toolChoice`,
`chainOfThought`, `planning`, `onAfterGeneration`, `onBeforeToolExecution`,
`customModelParams` (without `model`, `models`, `system`, `messages`, `tools`,
`tool_choice`, `response_format`, `contents` or `systemInstruction`), `budget`,
`hookErrors`, `abortSignal`, `maxAttempts` and `onAttempt`. A per-call `effort`
sets every hop's.

### The panel strategy

`strategy: 'panel'` sends one prompt to every seat at once, each on its own
model, under `panel.seatDeadlineMs` (no default) and `panel.concurrency`
(default: all). Each seat ends with one status: `ok` (it returned at least
`panel.minChars` non-whitespace characters, default 1), `empty`, `error` (it
threw, its breaker was open, or a tool approval failed during its call),
`timeout`, `rejected` (by a `beforeAgent` gate) or `unseated`. An `ok` seat
whose answer was cut off (`finishReason` is `length`, `tool-calls`,
`content_filter` or `other`) carries `truncated: true` and counts toward the
quorum; the chair's record carries it the same way. A seat stopped
by its deadline is aborted: its request in flight ends, no further step or hop
starts, and the timeout does not count against the provider's breaker. The
caller's `abortSignal` settles every seat at once, a seat waiting on its
approval included (an approval that resolves as the abort lands starts
nothing), and the call rejects with the panel's ledger error carrying
the abort's reason. The quorum below is read first, over the seats that had
answered: a shortfall it throws on is `AgencyQuorumError`; any other run
ends in `AgencyPanelError` (`panel aborted: <reason>`), with a chair or with
`chair: false`, so no chair starts and no answer is returned after the
abort. A signal from another realm or a polyfill's, which no `instanceof`
check of this realm recognizes, is linked to each seat's stop by its `abort`
event the same way.

The quorum counts the healthy seats (status `ok`): `minAgents` defaults to 2
for a roster of two or more and to 0 for a roster of one; `minProviders` counts
distinct provider ids; `minVendors` counts distinct known vendors (an unknown
vendor and a pre-built seat never count). Zero healthy seats always throws
`AgencyQuorumError`, whatever `onShortfall` says; any other shortfall throws by
default or, with `onShortfall: 'proceed'`, writes `panel_quorum_shortfall`
through the host's logger and goes on. Construction
rejects a `minAgents` above the seat count, a `minProviders` above the most
distinct providers one assignment of the seats can answer with (each seat one
provider of its own reach, so a seat that reaches three providers beside two
seats on one makes two, not three; one more per pre-built seat), a
`minVendors` above the vendors the config seats can answer with the same way,
a `minProviders` and a `minVendors` that no one assignment meets together
(both are counted over the same answers, so seat a on OpenRouter for Meta or
on Together for Mistral, beside seat b on OpenRouter for Mistral or on
Together for Meta, gives two providers or two vendors in a run, never both; a
pre-built seat may add a provider, never a vendor), and `minVendors` with a
pool entry whose vendor is unknown. A pool entry, a
fixed seat and a fixed seat's hop are within reach only when their key, URL or
binary is present at construction, since seating leaves the rest out at the
call: a fixed seat with no key of its own adds nothing, its keyed hops
included, because seating unseats it before its chain is read. A bound that
fails names each entry, seat and hop it left out, and why.

The chair is seated from its `from` list with the preferred rule, or as a fixed
seat from its own config or the agency level. It gets the task and the healthy
seats' answers under their seat names, never a model or vendor name, in one
step; `chair: false` returns the labelled answers as `text`. A chair that
throws, times out, is rejected or returns no text throws `AgencyPanelError`.
`AgencyQuorumError` and `AgencyPanelError` carry `seats`, `seating`, `quorum`
and `usage` (every call that returned), and that usage is added to the
agency's totals before the error is thrown. Under `panel`, `output` is not
supported, `adaptive: true` is rejected, a seat named `chair` is rejected, and
`stream()` yields one error part per failed seat, then one text part.
`generate()` resolves to `PanelResult`.

### Log lines

Through the host's logger factory (`setLoggerFactory`), with every message
masked: `agency_no_seat_answered` (info; a run whose every seat was rejected
returns `text: ''` and runs no validation retry), `agency_replacement_unparsed`
(info; a `beforeReturn` approval's replacement that does not match `output` is
returned with `parsed` `undefined` and runs no validation retry; the agency and
the strategy, none of the text), `parallel_seat_failed` (warn),
`panel_seat_failed` (warn; a panel seat that failed, timed out or found no
entry to sit on, with its `status`, written whether or not the run meets its
quorum), `panel_quorum_shortfall` and `parallel_quorum_shortfall` (warn; a
shortfall the call goes on from under `onShortfall: 'proceed'`),
and `fallback_fired` and `fallback_exhausted` from the `fallback` component.
A callback that throws is written through the typed event
`agency.callback_failed` (warn; the callback's name and the error's listed
type and code, never its message, and a type or a code the library does not
list is written `unknown`; see
[Logging](../observability/LOGGING.md#governed-action-events)).

### Upgrading to 0.14

- `agency()` returns `AgencyInstance`: `generate()` is `Promise<AgencyResult>`
  (`Promise<PanelResult>` under `panel`) where it was `Promise<unknown>`. A
  cast of the result to an unrelated type needs `as unknown as` first.
- `result.text` is `''`, not missing, when every seat was rejected; under
  `parallel` and `debate` no synthesizer runs then, and a `panel` with no
  healthy seat throws `AgencyQuorumError` instead. A nested agency that no
  seat of its own answered counts as a rejected seat (under `panel`, an
  `empty` one). A `parallel` run left
  with no seat because a seat failed rejects with the first failed seat's
  error, or, when a `quorum` it does not meet throws `AgencyQuorumError`,
  with that error as the quorum error's `cause`. A session
  adds no assistant turn for an empty answer, such a run's or a seat's reply
  with no text: `messages()` keeps the user's turn alone, and the next prompt
  carries no empty `Assistant:` line.
- `stream()` carries `result`, a promise of the finalized result `generate()`
  returns.
- A nested agency's `seating`, `seats`, `chair`, `quorum` and `provenanceTrail`
  are stripped from the parent's result.
- A callback that throws, or an async one whose promise rejects, whichever
  part of the run fires it (the agency, its strategy, a tool approval or a HITL
  check), is written through the host's logger as `agency.callback_failed`
  (its name and the error's listed type and code, never its message) and no
  longer rejects the call or leaves a rejection unhandled.
- A run that breaches `maxTotalTokens` or `maxCostUSD` is added to the usage
  totals before the limit error is thrown.
- `quorum` is read by `panel` as well as `parallel`; `AgencyQuorumError` takes
  an optional ledger and is exported from the package entry point with
  `AgencyPanelError` and `AgencySeatingError`.
- In an agency with `modelPool`, `seating`, `chair`, `panel`, `quorum.minVendors`
  or `strategy: 'panel'`, credentials are strict (above): a
  `setDefaultProvider()` key that names no provider no longer reaches a seat,
  Anthropic is not rerouted through OpenRouter, and a per-call `model`,
  `provider`, `apiKey`, `baseUrl`, `fallbackProviders` or any other option on
  the rejected list above is refused, as is, under `panel`, any option outside
  the panel's accepted list. An agency without those options keeps the earlier
  rules.

---

## Orchestration Strategies

### sequential (default)

Agents run one after another. The first receives the prompt; each later agent
receives the original task followed by the previous agent's output, forming a
progressive refinement chain. An agent its approver rejects is skipped, as is
a nested agency that no seat of its own answered: neither adds a call record,
and the next agent's input and the run's text stay as they were.

To [save and resume a sequential run](#saved-runs-and-resume), pass a `checkpointStore` to `agency()`.

```typescript
const pipeline = agency({
  provider: 'openai', model: 'gpt-6.2-sol',
  agents: {
    researcher: { instructions: 'Gather facts on the topic.' },
    editor:     { instructions: 'Edit for clarity and concision.' },
    reviewer:   { instructions: 'Check tone and factual accuracy.' },
  },
  strategy: 'sequential',
});

const { text, agentCalls } = await pipeline.generate('Write about quantum computing.');
console.log(agentCalls.length); // 3 — one record per agent
```

### parallel

All agents run concurrently on the same prompt.  A synthesis step merges their
outputs using the agency-level `model` and `provider` (the chair).  Requires
`model` or `provider` at the agency level.  When no seat is left, no
synthesis runs: if each seat was rejected or blocked, the text is `''`; if a
seat failed, the call rejects with the first failed seat's error, after each
failure is written as `parallel_seat_failed` and passed to `on.error`. A
`quorum` the run does not meet throws `AgencyQuorumError` first, with the
first failed seat's error as its `cause` when a seat failed. A nested agency
that no seat of its own answered counts as a rejected seat, toward the quorum
too.

Each seat can run on its own provider, model and key, so one question can be
put to several vendors at once and the chair reads every answer:

```typescript
const panel = agency({
  // The chair: synthesizes the seats' answers.
  provider: 'anthropic', model: 'claude-opus-5-5',
  agents: {
    claude: { provider: 'anthropic', model: 'claude-opus-5-5',        effort: 'high', instructions: 'Review the change for defects.' },
    gpt:    { provider: 'openai',    model: 'gpt-6.3-astra',            effort: 'high', instructions: 'Review the change for defects.' },
    gemini: { provider: 'gemini',    model: 'gemini-3.1-pro-preview', effort: 'high', instructions: 'Review the change for defects.' },
  },
  strategy: 'parallel',
  quorum: { minAgents: 2, minProviders: 2 },
});

const change = `
- if (attempt > maxRetries) throw err;
+ if (attempt >= maxRetries) throw err;
`;

const { text, agentCalls } = await panel.generate(`Review this change for defects:\n${change}`);
console.log(agentCalls.map((c) => c.agent)); // the seats that answered
```

#### Provider quorum

`quorum` sets a floor on the panel after the fan-out and before synthesis:

- `minAgents`: how many seats must succeed. A seat succeeds when its call
  resolves and no HITL gate rejected it; a nested agency succeeds when a seat
  of its own answered.
- `minProviders`: how many distinct provider ids must be among the successful
  seats. The id is the `provider` each seat's result reports, which is the
  provider that answered: a seat served by its failover chain counts as the
  failover provider. Ids are not vendors: OpenRouter is one provider whatever
  model it serves, so an `openai` seat plus a seat that failed over to
  OpenRouter's `openai/gpt-6.3-astra` leg passes `minProviders: 2` on one vendor.
- `onShortfall`: `'error'` (default) throws [`AgencyQuorumError`](https://github.com/framerslab/agentos/blob/master/src/api/types.ts) before
  synthesis, with the first failed seat's error as its `cause` when a seat
  failed; `'proceed'` writes `parallel_quorum_shortfall` through the
  host's logger and synthesizes anyway, unless no seat is left. The class is
  exported from the package entry point, with `AgencyPanelError` and
  `AgencySeatingError`.

Three things the quorum does not check: a plain seat that returned empty text
still counts as succeeded (a nested agency that no seat of its own answered
does not, as above); two seats on different models of one provider count as
one provider; and with `adaptive: true` the agency compiles the hierarchical
strategy whatever `strategy` says, so the quorum is skipped without a warning.
`parallel` and `panel` enforce `quorum`; the panel's rules are in
[Model Pools, Seating and the Panel Strategy](#model-pools-seating-and-the-panel-strategy).

### debate

Agents argue over `maxRounds` rounds (default: 3), speaking in roster order.
The first speaker of round one gets the motion alone and writes an opening
statement.  Every later turn gets the motion plus the transcript of all earlier
turns, including the current round's, and must quote the strongest opposing
claim, attack it and add one new point in about 150 words.  After the last
round a judge built from the agency-level `model` or `provider` writes the
verdict, so one of the two is required.  A turn the approver rejects is sat
out, as is a nested agency's turn that no seat of its own answered; when every
turn is, no verdict is written and the text is `''`.  Putting
the two sides on different vendors keeps one model from arguing with itself:

```typescript
const debaters = agency({
  provider: 'openai', model: 'gpt-6.3-astra',                           // the judge
  agents: {
    proponent: { provider: 'anthropic', model: 'claude-opus-5-5',
                 instructions: 'Defend your position vigorously.' },
    critic:    { provider: 'gemini', model: 'gemini-3.1-pro-preview',
                 instructions: 'Challenge every claim you hear.' },
  },
  strategy: 'debate',
  maxRounds: 4,
});

const { text } = await debaters.generate('Is remote work better than in-office?');
```

### review-loop

One agent produces output; another reviews it and requests revisions.  The loop
continues until the reviewer is satisfied or `maxRounds` is reached.  The first
roster entry is the producer and the second the reviewer; each runs on its own
model, so the reviewer can come from a different vendor than the drafter. A
producer that is rejected, or is a nested agency that no seat of its own
answered, ends the loop on the current draft, and no reviewer is sent an empty
one; such a reviewer leaves the current draft standing.

```typescript
const loop = agency({
  agents: {
    drafter:  { provider: 'openai', model: 'gpt-6.3-astra',
                instructions: 'Draft a press release.' },
    reviewer: { provider: 'anthropic', model: 'claude-opus-5-5',
                instructions: 'Review for brand voice and accuracy. Request changes if needed.' },
  },
  strategy: 'review-loop',
  maxRounds: 3,
});

const { text } = await loop.generate('Announce our new product launch.');
```

### hierarchical

A coordinator agent dispatches sub-tasks to specialist agents via tool calls.
The coordinator decides which agents to invoke and in what order at runtime.
Required for emergent agent synthesis. A delegate its approver rejects, or a
nested agency that no seat of its own answered, returns a refusal the
coordinator reads ("gave no answer" for the latter) and adds no call record.
The coordinator's roster and each `delegate_to_<name>` tool describe a config
agent by its `instructions`, and a pre-built agent by its own `description`
when the handle carries a non-blank one (a `sessionSeat()` handle's, or a
property set on a handle); any other agent reads "General purpose".

```typescript
const team = agency({
  provider: 'openai', model: 'gpt-6.3-astra',                           // the coordinator
  agents: {
    researcher: { provider: 'gemini', model: 'gemini-3.1-pro-preview', instructions: 'Find factual information.' },
    coder:      { provider: 'anthropic', model: 'claude-opus-5-5',     instructions: 'Write and explain code.' },
    writer:     { instructions: 'Produce polished prose.' },          // inherits openai / gpt-6.3-astra
  },
  strategy: 'hierarchical',
});

const { text } = await team.generate('Explain and demonstrate the quicksort algorithm.');
```

### graph

Agents declare explicit dependencies via `dependsOn`. The orchestrator
topologically sorts agents into tiers. `generate()` runs the agents of a tier
concurrently; `stream()` runs them one after another so the streamed text stays
in order. An agent with dependencies receives the original user prompt plus the
plain-text outputs of its direct dependencies; an agent without any receives the
prompt alone.

**Auto-detection:** when _any_ agent in the roster has a `dependsOn` array that
names at least one agent, and the agency names no strategy and is not adaptive,
the strategy is automatically set to `'graph'` — you don't need to specify it
explicitly (though doing so is fine). An empty `dependsOn` names no agent. A
pre-built agent in the roster counts too: a built `Agent` that carries its own
`dependsOn` array of names (a `sessionSeat()` handle given `dependsOn`, or a
property set on a handle) selects the graph and waits for those agents, on
`generate()` and `stream()` alike. The handles `agent()`, `agency()`, `gmi()`
and `importAgent()` return carry none.

**Cycle detection:** `agency()` validates the dependency DAG when it is called
and throws `AgencyConfigError` for a cycle or for a `dependsOn` entry that names
no agent in the roster. It also throws `AgencyConfigError`, naming the agent, for
a `dependsOn` that is set and is not a list of agent names (one name written as
a string, a number among the names), on a config and a pre-built agent alike;
`null` counts as unset.

**Context passing:** an agent with dependencies receives:

```
Original task: <original user prompt>

Outputs from dependencies:
[<dependencyName>]:
<plain text output>

[<otherDependencyName>]:
<plain text output>
```

There is no expression language (no `$steps.<name>` references).  Each agent
receives plain text from its predecessors. A dependency its approver
rejected, or a nested agency that no seat of its own answered, is passed on as
`[skipped by HITL]` and adds no call record.

#### Agent config — `dependsOn`

| Option | Type | Default | Description |
|---|---|---|---|
| `dependsOn` | `string[]` | `[]` | Names of agents in the same agency that must complete before this agent runs.  Agents with no `dependsOn`, or an empty one, are roots and execute first. Anything but a list of names throws `AgencyConfigError`. |

#### Full example — research team

```typescript
const team = agency({
  provider: 'openai', model: 'gpt-6.2-sol',
  agents: {
    // Tier 0 — no dependencies, runs first
    researcher: {
      instructions: 'Research the topic thoroughly. Provide facts, statistics, and sources.',
    },

    // Tier 1 — both depend on researcher, run concurrently
    writer: {
      instructions: 'Write a polished article based on the research provided.',
      dependsOn: ['researcher'],
    },
    illustrator: {
      instructions: 'Describe 3 illustrations that would complement the article.',
      dependsOn: ['researcher'],
    },

    // Tier 2 — depends on both writer and illustrator, runs last
    reviewer: {
      instructions: 'Review the article and illustrations for consistency and accuracy.',
      dependsOn: ['writer', 'illustrator'],
    },
  },
  strategy: 'graph', // optional — auto-detected from dependsOn
});

const { text, agentCalls } = await team.generate('Write about the James Webb Space Telescope.');
console.log(text);
console.log(agentCalls.map(c => `${c.agent} (${c.durationMs}ms)`));
// researcher (2100ms)
// writer (1800ms)        — ran concurrently with illustrator
// illustrator (1200ms)   — ran concurrently with writer
// reviewer (1500ms)
```

#### Streaming

```typescript
const stream = team.stream('Write about the James Webb Space Telescope.');
for await (const chunk of stream.textStream) {
  process.stdout.write(chunk);
}
```

Important: `textStream` is the raw live stream. If a `beforeReturn` HITL
approval rewrites the answer (`modifications.output`), the finalized output is
available via:

- `stream.text`
- `stream.finalTextStream`
- `final-output` events on `stream.fullStream`

Use `textStream` to display tokens as they arrive and `finalTextStream` to
show only the approved answer. In a [graph stream](../architecture/STREAMING_SEMANTICS.md#guarantees),
a failed provider call from a built-in seat emits an `error` naming the seat
and then its `agent-end` in `fullStream`. The graph keeps the record and
continues with the text so far. If a seat throws or cannot be built, the
stream ends after those parts. The outer stream does not repeat error
parts from calls inside a nested team.

---

## Saved Runs and Resume

A sequential agency can save the run after each seat answers. If the editor's
request fails after the researcher and writer finish, another process can pick
up at the editor. Here `db` is your open database connection, and `jobs` keeps
the run id for a job your application owns.

```typescript
import { agency } from '@framers/agentos';
import { SqlCheckpointStore } from '@framers/agentos/orchestration/checkpoint';

let runId: string | undefined;
const store = new SqlCheckpointStore({ db });
const build = () => agency({
  name: 'release-notes',
  provider: 'openai', model: 'gpt-6.2-sol',
  agents: {
    researcher: { instructions: 'Gather the facts.' },
    writer:     { instructions: 'Write the notes.' },
    editor:     { instructions: 'Edit for clarity.' },
  },
  on: { agentStart: event => { runId = event.runId; } },
  checkpointStore: store,
});

try {
  await build().generate('Write the notes for v2.', { store: false });
} catch (error) {
  const latest = runId && await store.latest(runId);
  if (!latest || latest.nodeId === '__END__') throw error;
  await jobs.set(jobId, latest.runId);
}
```

When the provider is available again, the recovery worker opens the same
database and rebuilds the team. It passes the retention setting again.

```typescript
const id = await jobs.get(jobId);
const result = await build().resume(id, { store: false });
result.agentCalls.map(call => call.agent); // researcher, writer, editor
```

The result carries `runId`. For a call that might reject, capture it in
`agentStart` before any seat runs. With `stream()`, read `stream.runId` as soon
as the call returns. Check that the run belongs to the caller before resuming
it. Knowing an id grants no permission.

Pass the run id or its newest checkpoint id to `resume()`. It returns a result
even for a run started with `stream()`. In that case the remaining seats stream
and the result joins all the seats' text in order. For `generate()` it uses the
last answer. A saved stream keeps the last seat's answer separately when it
differs from the recorded output. Older checkpoints use the recorded output.
A resume applies the [current schema](#structured-output-with-zod) once.
Only an initial call can retry the whole roster with a revised prompt.
Before any callback runs, `resume()` rejects a record that lists a completed
seat twice or has missing or nonnumeric usage counts.

### What a crash or a stop can repeat

| When the call stopped | What a resume does |
|---|---|
| Before the first save | Refuses the id. Start a new call. A run with no completed seats has no record. |
| While a seat awaited approval, ran, failed or awaited its save | Asks again and repeats the unsaved work, including model and tool calls. |
| When the store refused a seat's save | Runs the seat again. You pay for it again. |
| After the last seat's save and before the end was saved | Calls no seat. Applies the final checks and asks for final approval again. |
| During a validation retry, before its first save | Finishes the previous pass. |
| After the end was saved, even if the caller missed the result | Refuses the id. Fork the checkpoint before the end to submit the text for approval again. |

Run only one call of a run at a time, including the initial call. Wait for
it to settle before resuming. There is no lock, so two concurrent calls can
both pay for the remaining seats. Leaving a stream's loop lets the run
continue. Use `abortSignal` to stop it. The agency checks the signal before
each seat and before asking for final approval. If the signal fires while
the approver is deciding, the agency still acts on the answer and saves the
end of the run.

With a store, a failed seat ends the call even under `stream()`. A custom
seat can report a failed stream by throwing, rejecting its `text`, `usage`,
`toolCalls`, `provider`, `model`, `finishReason` or `fallback` promise, or
returning the finish reason `error`. A model refusal
or an answer cut short with `length`, `content_filter` or `tool-calls` counts
as an answer. The next seat receives it, and its record keeps the finish
reason. To repeat that seat, fork the preceding checkpoint if one exists.
Make tools safe to repeat, just as you would a graph's `write` node.

### Which settings apply

A resume uses the agency you resume with and the options you pass to it.
The store saves none of the first call's options, guards, approvals, keys
or budget. Nothing compares them. Pass again what should still apply.
Only sequential agencies accept a store. An implicit graph from `dependsOn`
or a manager selected by `adaptive` also rules out a store.

The record names the next seat. It must be in the new roster. A seat you
insert before it is skipped. New seats after it run, and completed seats
stay skipped even if you move them later. A seat refused by `beforeAgent`
adds no record. If the call stops before the next save, its approval can
be asked again. A pool seats the whole roster anew, including saved seats.

Per-call `guards` judge the inputs and answers of seats the resume runs.
A saved answer reaches the next seat as input and gets no second judgment
as an answer. A session seat ignores per-call `guards` on every call.
The agency still processes the final text under its own output guardrail
settings, limits, `beforeReturn` and post-approval check. As on a fresh call,
[guardrail ids report events](#guardrails-and-security). An approver such
as `hitl.llmJudge()` can make a paid call each time.

With a store, `stream()` calls a nested agency as a whole. Its final text
arrives in one part when it settles. That is the text saved and passed on.
An interrupted nested team repeats as one seat. If it has its own store,
resuming its own run directly uses its approvals alone. A parent without a
store can pass through the last nested seat's `runId` with its other result
fields. Resuming a session turn returns the answer without adding it to
the session. After a restart, `provenanceTrail` begins with the events the
new instance recorded.

### Usage and limits

`controls` count the current call. A call that ends early counts the seats
it saved. A fresh instance can finish a run that exceeded a limit at the
end without calling a seat. The original instance still checks its totals
before it runs.

The result's `usage` includes saved seats and new seats. It omits spending
by failed seats and attempts before a repaired reply. Do not rebuild a
budget from it. For a dollar limit across processes, pass a `SpendBudget`
with a shared `meter` and `accountId` to the first call and every resume.
The meter shares the dollar allowance. `maxCostUSD` and `maxTotalTokens`
start from zero in each process.

### Keeping and reopening records

Protect [checkpoints](./CHECKPOINTING.md#runs-agency-saved) as you protect
results. They contain the prepared prompt, each completed seat's input and
answer, and tool calls with arguments and results, including anything a hook
or tool wrote there. A rejected final text remains in its seat's answer.
A pool masks keys the agency knows in the prompt and records, leaving seat
names intact. Keys known only to a session you supply can still appear.
Tool values return in JSON form, so a `Date` becomes a string. A value JSON
cannot write becomes `[not saved: JSON cannot write this value]`. A restored
seat brings back its call record. Other result fields such as its own
`parsed` value are unavailable.

Returning or refusing the final text saves an end without an answer or
decision. The default approval timeout counts as refusal. For a slow
approver, increase `timeoutMs` or set `onTimeout: 'error'` to leave the run
open. A handler that throws also leaves it open. If the handler's `approved`
field is missing or contains anything other than the boolean `true` or
`false`, the call fails and a resume asks again.

Forking the end gives another ended run. To ask again without repeating a
seat, fork the checkpoint immediately before it. The store lists the newest
checkpoint first under the original agency name, even after a rename.

```typescript
const [end, previous] = await store.list('release-notes', { runId: id });
if (end?.nodeId === '__END__' && previous) {
  const forkId = await store.fork(previous.id);
  const reviewed = await build().resume(forkId, { store: false });
}
```

Use `store.load(id, 'writer')` to find the checkpoint after a particular
seat. Forking an earlier checkpoint repeats later work under a new run id.
`agency()` deletes nothing. Delete a run's oldest checkpoint first so the
end remains visible until the last deletion.

---

## Adaptive Mode

With `adaptive: true`, `agency()` compiles the hierarchical strategy whatever
`strategy` says: a manager built from the agency-level model and instructions
receives one `delegate_to_<name>` tool per roster agent and decides which to
call. The declared `strategy` is not passed to the manager, so it plays no part
in the run, and a `quorum` (read by `parallel` and `panel`) is skipped.
`adaptive: true` with `strategy: 'panel'` is rejected at construction.

```typescript
const smart = agency({
  provider: 'openai', model: 'gpt-6.2-sol',
  agents: {
    analyst:  { instructions: 'Analyse data and trends.' },
    reporter: { instructions: 'Write clear reports.' },
  },
  adaptive: true,          // runs as hierarchical
});

const { text } = await smart.generate('Analyse this dataset and write a report.');
```

Adaptive mode is also the second way to unlock emergent agent synthesis (the
first is `strategy: 'hierarchical'`).

---

## Emergent Agent Creation

When enabled, the orchestrator may synthesise new specialist agents at runtime
to handle tasks not covered by the statically defined roster. Mechanically, the
hierarchical manager gets one extra tool — `spawn_specialist({ role,
instructions, justification? })` — alongside its `delegate_to_<name>` tools.
Calling it forges a new sub-agent via [`EmergentAgentForge`](https://github.com/framerslab/agentos/blob/master/src/cognition/emergent/EmergentAgentForge.ts)
and (when `judge: true`) gates it through [`EmergentAgentJudge`](https://github.com/framerslab/agentos/blob/master/src/cognition/emergent/EmergentAgentJudge.ts)
before it joins the live roster. Emergent agents are also subject to HITL
approval when `hitl.approvals.beforeEmergent` is set.

Emergent requires either `strategy: 'hierarchical'` or `adaptive: true`.

```typescript
const research = agency({
  provider: 'openai', model: 'gpt-6.2-sol',
  agents: {
    researcher: { instructions: 'Find sources and pull verbatim quotes.' },
    writer: { instructions: 'Write clear, well-cited prose.' },
  },
  strategy: 'hierarchical',
  emergent: {
    enabled: true,
    judge: true,              // EmergentAgentJudge gates each spawn
    planner: {
      maxSpecialists: 3,      // hard cap per run; default 5
      requireJustification: true,  // manager must explain each spawn
    },
  },
});
```

A specialist the manager spawns stays in the roster until the run that spawned
it ends. Every run starts from the configured roster, since
[`hierarchical.ts`](https://github.com/framerslab/agentos/blob/master/src/api/runtime/strategies/hierarchical.ts)
copies it at the start of each run, so the specialist is gone in the next
`generate()`, `stream()` or session `send()`, and in a retry that a failed
`output` validation starts. `emergent.tier` (`'session'`, `'agent'` or
`'shared'`) is accepted and not read, so no tier keeps a specialist past its
run.

The manager's tool table is read again before each of its steps, so
`delegate_to_<role>` is in the manager's next request and runs when the manager
calls it. The same holds for any tool that a tool's `execute` adds to the table
an `agent()` was given, in `generate()` and in `stream()`. A table given as a
single-use iterable (a generator), which the first read exhausts, is read once
and keeps its tools. The prompt shim (`toolMode: 'prompt'`, or a model that
refuses native tool calls under `'auto'`) reads the table before each of its
rounds too, and renders its tool block again when the names changed, so a
specialist spawned under it is listed in the next round and runs when the
manager calls it.

| `planner` field | Default | Effect |
|---|---|---|
| `maxSpecialists` | `5` | Hard cap on **successful** synthesis count per run. Past the cap, `spawn_specialist` returns an error to the manager. |
| `requireJustification` | `false` | Forces the manager to supply a `justification` string explaining why no static agent fits. Surfaces on the `emergentForge` callback's [`ForgeEvent`](https://github.com/framerslab/agentos/blob/master/src/api/types.ts). |
| `maxJudgeCalls` | `maxSpecialists * 2` | Bounds the judge LLM cost — counts rejected spawns too (the judge already ran). Has no effect when `judge: false`. |
| `judgeModel` | small-model default per provider (`gpt-6-luna`, `claude-haiku-5-5`, `gemini-3.8-flash`, `llama-3.3-70b-versatile`) → falls back to agency model | Override when you want a more capable judge or the small-model default does not exist for your provider. |

Tested rejection paths (each surfaces a structured tool-result error the manager can recover from): empty instructions, reserved role name (e.g. `spawn_specialist`, `final_answer`), invalid identifier (spaces / leading digit), missing justification when required, `maxSpecialists` cap reached, `maxJudgeCalls` cap reached, role collision with existing roster entry, HITL `beforeEmergent` rejection, judge rejection, judge LLM error / malformed JSON.

---

## Human-in-the-Loop (HITL)

Gate any lifecycle point behind an async approval handler.

A [resumed run](#saved-runs-and-resume) asks for final approval even when every seat has already answered.

### Built-in handlers

```typescript
import { hitl } from '@framers/agentos';

hitl.autoApprove()                      // always approve — use in tests / CI
hitl.autoReject('dry-run mode')         // always reject with an optional reason
hitl.cli()                              // interactive stdin/stdout prompt; prints the request's details (a tool call's arguments) first
hitl.webhook('https://my-service/ok')   // POST to an HTTP endpoint
hitl.slack({ channel: '#approvals', token: process.env.SLACK_BOT_TOKEN })
hitl.llmJudge({                         // delegate to an LLM judge
  model: 'gpt-6-luna',
  criteria: 'Is this action safe and non-destructive?',
  confidenceThreshold: 0.8,
  fallback: hitl.cli(),                 // escalate uncertain decisions to human
})
```

### Approval triggers

```typescript
const guarded = agency({
  provider: 'openai', model: 'gpt-6.2-sol',
  agents: { worker: { instructions: 'Execute tasks.' } },
  hitl: {
    approvals: {
      beforeTool:             ['delete-record', 'send-email'],
      beforeAgent:            ['financial-agent'],
      beforeEmergent:         true,
      beforeReturn:           true,
    },
    handler: hitl.autoApprove(), // replace with hitl.cli() in production
    timeoutMs:  30_000,
    onTimeout:  'reject',        // 'reject' | 'approve' | 'error'
    guardrailOverride: true,     // run post-approval safety checks after HITL
    postApprovalGuardrails: ['pii-redaction', 'code-safety'],
  },
});
```

`beforeStrategyOverride` is accepted and never asked: no strategy switches
mid-run, so no `strategy-override` request is made.

For `beforeTool`, `beforeAgent`, `beforeEmergent` and `beforeReturn`, the handler
must return a decision whose `approved` field is the boolean `true` or `false`.
A missing or malformed decision counts as a handler error. The agency skips
`approvalDecided`. For an agent, a parallel or panel seat fails, a hierarchical
manager receives a failed tool result and can delegate again, and a run under
any other strategy rejects. For a new specialist, the manager receives a failed
tool result and the roster stays unchanged. For the final answer, `generate()`
rejects.

`approvalDecided` is handed a copy of the decision, so a callback that edits it
changes nothing.

`beforeTool` lists tool names, or `'*'` for every tool. A listed call waits for
the handler on every tool loop the agency runs: native tool calls, the
prompt-tool path (`toolMode: 'prompt'`, and `'auto'` after a provider rejects
native tools) and streamed calls, on config seats, pre-built seats, the
hierarchical manager and the specialists it spawns, and nested agencies.

- The handler is asked after the seat's or the caller's
  `onBeforeToolExecution` has run, so it approves the arguments the tool will
  run with. A hook that returns `null` skips the tool without asking; a hook
  that throws is logged and the handler is asked. The gate never applies a
  decision's `modifications.toolArgs`: an approval that carries them (anything
  but `undefined` or `null`) is refused, so the call is skipped rather than run
  with the arguments the approver meant to replace. Rewrite arguments in the
  hook.
- A rejection skips the tool and the model is told; the run goes on.
- A handler that throws, a timeout under `onTimeout: 'error'`, a decision
  whose `approved` is not a boolean (a webhook that answers `null`) and a
  failure after the handler answered (arguments the post-approval guardrails
  cannot serialize, such as a `BigInt` a hook added) skip the tool, go to
  `on.error`, and reject the call with that error once the strategy has
  settled, after the run's usage has been added to the agency totals. The model is told only that the approval handler failed: the
  error's message, which can name a URL or a credential, stays out of the
  conversation. Every later tool call of the run is skipped without asking the
  handler. No finalization step runs: no output guardrails, no `beforeReturn`
  approval, no `agentEnd` and no validation retry. Under `stream()` the
  result's promises reject with the error, and `textStream` and `fullStream`
  end by throwing it. A strategy that fails after that error (a later seat's
  own failure, a `beforeAgent` handler that throws) does not replace it: the
  call still rejects with the approval error, and the strategy's error goes to
  `on.error`. If the strategy fails, the agency adds the usage of the seats
  it saved during this call to the totals. Without a checkpoint store, a
  failed strategy adds no usage.
- After the handler approves, the post-approval guardrails
  (`hitl.postApprovalGuardrails`, default `pii-redaction` and `code-safety`)
  run over the arguments unless `hitl.guardrailOverride` is `false`; a block
  skips the tool and fires `guardrailHitlOverride`.
- A pre-built seat enforces `beforeTool` only when it forwards per-call options
  to `generateText` or `streamText`, as every `agent()` and `agency()` does; a
  custom `Agent` that drops unknown per-call keys runs its listed tools
  unasked.
- A parent agency's gate holds inside the agencies it nests and is asked
  first: after a parent refusal the nested agency's handler is not asked, and a
  parent handler error rejects the parent call while the nested call
  completes.

`onBeforeToolExecution` runs on the prompt-tool path as it does on native tool
calls, for every `generateText` and `streamText` caller.

### Custom handler

```typescript
const custom = agency({
  agents: { worker: { instructions: 'Do work.' } },
  hitl: {
    approvals: { beforeReturn: true },
    handler: async (request) => {
      // request.type, request.agent, request.action, request.description
      const ok = await myApprovalDatabase.lookup(request.id);
      return {
        approved: ok,
        reason: ok ? 'Approved by policy' : 'Blocked by policy',
        modifications: ok ? undefined : { output: '[redacted]' },
      };
    },
  },
});
```

### LLM-as-judge handler

`hitl.llmJudge()` delegates approval decisions to an LLM that evaluates the
request against configurable criteria and returns a structured decision with a
confidence score. When the LLM's confidence falls below the threshold, the
decision is escalated to a fallback handler.

An approval judge runs outside the agency run. The run's limit neither counts
nor stops the judge's own calls. Pass the same `SpendBudget` instance to
`agency()` and `hitl.llmJudge({ budget })` to cover both. If the budget
refuses the judge's request, the fallback handler decides.

```typescript
import { agency, hitl } from '@framers/agentos';

// Automated quality gate — LLM decides, uncertain cases go to a human.
const qualityGated = agency({
  provider: 'openai', model: 'gpt-6.2-sol',
  agents: { writer: { instructions: 'Write marketing copy.' } },
  hitl: {
    approvals: { beforeReturn: true },
    handler: hitl.llmJudge({
      model: 'gpt-6-luna',
      criteria: 'Is this response factually accurate, on-brand, and free of hallucinations?',
      confidenceThreshold: 0.8,
      fallback: hitl.cli(), // low-confidence decisions escalate to interactive CLI
    }),
  },
});
```

**`hitl.llmJudge()` options:**

| Option | Type | Default | Description |
|---|---|---|---|
| `model` | `string` | `'gpt-6.3-astra'` | Judge model. The default comes from the central judge resolver; `AGENTOS_JUDGE_MODEL` overrides it. |
| `provider` | `string` | `'openai'` | Judge provider (`AGENTOS_JUDGE_PROVIDER` overrides the default). Pinning a provider other than `openai` requires an explicit `model`. |
| `effort` | `string` | `'max'` | Reasoning effort. The default applies only when the resolver also chose the model; a caller-pinned `model` gets no effort unless one is passed. |
| `criteria` | `string` | `'Evaluate whether this action is safe, relevant, and appropriate.'` | Custom rubric the judge evaluates against. |
| `budget` | `SpendBudget` or `SpendBudgetOptions` | None | Settings create one budget shared by every call to this handler. |
| `confidenceThreshold` | `number` | `0.7` | Confidence threshold (0-1). Below this the fallback handler is used. |
| `fallback` | [`HitlHandler`](https://github.com/framerslab/agentos/blob/master/src/api/hitl.ts) | `hitl.autoReject(...)` | Handler invoked when confidence is below threshold or LLM call fails. |
| `apiKey` | `string` | - | Optional API key override. |
| `baseUrl` | `string` | - | Endpoint the judge call is sent to. Without one, the provider's base-URL variable applies (`OPENAI_BASE_URL`, `ANTHROPIC_BASE_URL`); an empty or whitespace-only value is unset. |

---

## Memory and RAG

`agency()` accepts `memory` and `rag` for forward compatibility with the full
runtime and does not act on them: the capability contract marks both as
accepted and deferred on the lightweight path, no shared memory store is
built, and `injectRagContext()` returns the prompt unchanged because no vector
store is initialised (a `documents` list only logs guidance to use the
runtime). Each member keeps its own session history for the duration of one
`generate()` or `stream()` call; inside `agency().session()`, only the
user/assistant message history and aggregate usage persist between `.send()`
calls, and an empty answer (a run no seat answered, or a reply with no text)
adds no assistant turn to that history.

To give members memory, pass built agents as roster members: an
[`agent()`](https://github.com/framerslab/agentos/blob/master/src/api/agent.ts) with a `memoryProvider` keeps its hooks when it sits in a
roster, and a member can carry a `soul` file the same way.

```typescript
import { agent, agency, type AgentMemoryProvider } from '@framers/agentos';

const myMemory: AgentMemoryProvider = {
  getContext: async (text) => ({ contextText: await lookupNotes(text) }),   // sent as a data block before the turn's message
  observe: async (turn) => { await saveNotes(turn); },                       // runs after the reply
};

const researcher = agent({
  provider: 'openai', model: 'gpt-6.2-sol',
  instructions: 'Research the topic.',
  memoryProvider: myMemory,
});

const team = agency({
  provider: 'openai', model: 'gpt-6.2-sol',      // inherited by the inline writer
  agents: { researcher, writer: { instructions: 'Write from the research.' } },
  strategy: 'sequential',
});
```

Cognitive memory (the `CognitiveMemoryManager`, its mechanisms, the memory
bridge) and the RAG pipeline (vector stores, GraphRAG, HyDE, reranking) run on
the full runtime: see [Memory Model](../MEMORY_MODEL.md), [Cognitive Memory](../memory/COGNITIVE_MEMORY.md) and the RAG guides.

---

## Voice and Channels

### Voice pipeline

When `voice.enabled` is `true` the agency exposes a `listen()` method that
starts a WebSocket server on `127.0.0.1` and returns its port, URL and a
`close()` function. Each message a client sends must be one JSON object whose
only field is a non-empty `text` string of at most 16384 characters; the agency
runs `generate()` on it and replies with `{ "text": "..." }`. A connection
carries one request at a time, and a frame over 65536 bytes closes it. Errors
come back as `{ "error": { "code": "...", "message": "..." } }` with the codes
`invalid_message`, `request_in_progress`, `generation_failed` (the
generation's own error is not sent) and `output_unavailable` (a reply that is
not text or exceeds 32768 bytes). `agency()` reads no other `voice` field and
handles no audio: a binary frame receives `audio_not_supported` and close code
1003, and frames that arrive while a connection is closing are ignored. For
spoken calls use `VoiceSessionFactory`, or put speech-to-text and
text-to-speech in front of the socket (the
[Voice Pipeline](/features/voice-pipeline) and its providers live in
`src/io/voice-pipeline/`).

```typescript
const voiceAgent = agency({
  provider: 'openai', model: 'gpt-6.2-sol',
  agents: { assistant: { instructions: 'You are a helpful voice assistant.' } },
  voice: { enabled: true },
});

// Bind to an OS-assigned port.
const server = await voiceAgent.listen();
console.log(`WebSocket ready at ${server.url}`);
// A client sends {"text":"Hello"} and receives {"text":"..."}.
await server.close();
```

The `ws` package the listener uses is a dependency of `@framers/agentos`.

### Channel adapters

When `channels` contains at least one entry the agency exposes a `connect()`
method so the surface matches the full runtime. The lightweight `agency()`
constructs no channel adapters: `connect()` rejects with the configured
channel names. Channel wiring (Discord, Telegram, Slack and the rest) is done
with `ChannelRouter` and the adapters in `src/io/channels/` (the Channels guide
shows the standalone form), or by the full AgentOS runtime with its
`messaging-channel` extension packs; `connect()` never does it.

```typescript
const social = agency({
  provider: 'openai', model: 'gpt-6.2-sol',
  agents: { community: { instructions: 'Engage helpfully with community messages.' } },
  channels: {
    discord:  { token: process.env.DISCORD_BOT_TOKEN, guildId: '...' },
    telegram: { token: process.env.TELEGRAM_BOT_TOKEN },
    slack:    { token: process.env.SLACK_BOT_TOKEN, signingSecret: '...' },
  },
});

try {
  await social.connect();
} catch (error) {
  // agency().connect() cannot connect "discord", "telegram", "slack": the
  // lightweight agency() helper constructs no channel adapters ...
  console.error((error as Error).message);
}
```

---

## Guardrails and Security

At construction, `agency()` warns when you set `guardrails` or `security` and names the options it ignores.

`agency()` accepts guardrail ids, as a list or as `{ input, output }`, and
evaluates none of them. For each id it calls `on.guardrailResult` with
`passed: true`, `enforced: false` and `action: 'allow'`, and the text passes
unchanged:

```typescript
const team = agency({
  provider: 'openai', model: 'gpt-6.2-sol',
  agents: { assistant: { instructions: 'Be helpful.' } },
  guardrails: { input: ['pii-redaction'], output: ['grounding-guard'] },
  on: {
    guardrailResult: (e) => console.log(e.guardrailId, e.enforced), // 'pii-redaction' false
  },
});
```

Guardrail packs run on the full runtime ([Guardrails](/features/guardrails)). The
checks `agency()` does run are the post-approval patterns of the HITL gate:
after an approval, `hitl.postApprovalGuardrails` (default `pii-redaction` and
`code-safety`) are matched against the approved tool arguments, agent input or
final text, and a match overrides the approval. The `security` tier has no effect.

---

## Permissions

`agency()` accepts `permissions` (`tools`, `network`, `filesystem`, `spawn`,
`requireApproval`) and enforces none of it. A warning at construction names
`permissions` when you set one of its fields. To gate tools, list them in
`hitl.approvals.beforeTool`; to limit what a member can call, give it only the
tools it needs.

---

## Resource Controls

Limits on token spend, cost, duration and agent calls.

On [resume](#saved-runs-and-resume), limits count new work and the result includes usage from completed seats.

```typescript
const budgeted = agency({
  provider: 'openai', model: 'gpt-6.2-sol',
  agents: {
    a: { instructions: 'Step 1.' },
    b: { instructions: 'Step 2.' },
  },
  strategy: 'sequential',
  controls: {
    maxTotalTokens: 50_000,   // prompt + completion tokens of a run
    maxCostUSD:     0.50,
    maxDurationMs:  30_000,
    maxAgentCalls:  20,
    onLimitReached: 'warn',   // 'stop' | 'warn' | 'error'
  },
  on: {
    limitReached: (e) => {
      console.warn(`Limit breached: ${e.metric} = ${e.value} (limit ${e.limit})`);
    },
  },
});
```

Before a call starts, the agency checks its cumulative tokens and cost. At
the end it checks the run's tokens, cost, duration and agent calls. With
`'warn'` or no policy a breach calls `on.limitReached` and the run continues.
The deprecated `'stop'` does the same.

With `onLimitReached: 'error'` a breach throws `AgencyConfigError`. Before
each model request the agency also checks what the run has already spent.
If it exceeds `maxCostUSD` or `maxTotalTokens`, no further request goes out.
A call at the limit can still run. Calls already under way can finish,
including the provider's own retries, so the limit may save only the
synthesis or chair request. Once over the limit, the run skips approval
for the next seat. A stream delivers any earlier text before `textStream`
and `fullStream` throw the same error that rejects `text` and `result`.
A budget refusal that ends a run reaches all four readers the same way.

Each validation attempt starts a new count. It includes billed failures,
repairs and upkeep calls, even when the answer omits them. When a run with
an error limit or a budget fails, `usage()` adds its total tokens and cost.
The prompt and completion counts are those of the seats that finished. A
graph run rejects as soon as one seat fails: a seat still waiting for
approval does not start, and one already running is added to `usage()` as
its calls end.

To refuse a request whose **estimate** would pass a cap, set
`budget: { maxCostUSD: 0.50 }` on the agency. All seats, the manager,
specialist judge, synthesizer and chair share it across calls. The budget
holds each estimate while the call runs, so seats that run at once cannot
pass the cap together. A seat's own cap applies alongside the agency budget
and any run limit. A `budget` passed to `generate()`, `stream()` or
`resume()` replaces the agency budget for that call, including retries. It
also replaces the seats' own budgets. Each call is then checked against it
before it is sent and holds no estimate, so seats that run at once can pass
it by one call each. With an error limit on cost or tokens a call's budget
works as the agency's does. Pass a
[`SpendBudget`](../safety/COST_OPTIMIZATION.md#a-spend-budget-for-a-run-of-calls)
instance to share spending across agencies.

The deprecated `maxStepsPerAgent` and `maxEmergentAgents` give a warning
and have no effect. Use a seat's `maxSteps` and the agency's
`emergent.planner.maxSpecialists`. `maxValidationRetries` is described under
[Structured Output with Zod](#structured-output-with-zod).

---

## Observability and Callbacks

### Lifecycle callbacks

For [saved runs](#saved-runs-and-resume), `agentStart` carries `runId` before `generate()` returns its promise.

```typescript
const observed = agency({
  provider: 'openai', model: 'gpt-6.2-sol',
  name: 'research-team',
  agents: {
    researcher: { instructions: 'Research.' },
    writer:     { instructions: 'Write.' },
  },
  strategy: 'sequential',
  on: {
    agentStart:        (e) => console.log(`[START] ${e.agent} — ${e.input.slice(0, 60)}`),
    agentEnd:          (e) => console.log(`[END]   ${e.agent} — ${e.durationMs}ms`),
    guardrailResult:   (e) => console.log(`[GUARD] ${e.guardrailId}: enforced=${e.enforced} passed=${e.passed}`),
    emergentForge:     (e) => console.log(`[FORGE] ${e.agentName} approved=${e.approved}`),
    approvalRequested: (e) => console.log(`[HITL] ${e.type}: ${e.description}`),
    limitReached:      (e) => console.warn(`[LIMIT] ${e.metric}: ${e.value}/${e.limit}`),
    error:             (e) => console.error(`[ERROR] ${e.agent}: ${e.error.message}`),
  },
});

const result = await observed.generate('Summarise this week in AI.');
for (const call of result.agentCalls) {
  console.log(`${call.agent}: ${call.durationMs}ms, ${call.usage.totalTokens} tokens`);
}
```

The agency fires `agentStart` when the run starts and `agentEnd` each time
it finalizes a result, including an attempt it retries. Both use the
agency's `name` (`'__agency__'` when it has none).
A panel also fires `agentStart` before calling each seat and the chair,
and `agentEnd` when each succeeds.
A seat that returns too little text to count still fires `agentEnd`.
A failed call, a timeout or a tool approval error fires `on.error` and
skips `agentEnd`. A chair that returns only whitespace or no text also
skips `agentEnd`.

The per-member record is `result.agentCalls`, and on the sequential and graph
strategies `stream()` emits `agent-start` and `agent-end` parts per approved seat on
`fullStream`. `handoff` and `toolCall` are declared on the callback type and
never fired. A callback that throws, or an async one whose promise rejects,
is written through the host's logger as `agency.callback_failed`, with its
name and the error's listed type and code and never its message, and never
fails the run or changes its result, whichever part of the run fires it. The
agency reads each callback from `on` when the run fires it, and nothing of `on`
when it is built: one set, replaced or deleted on that object after `agency()`
returns is the one that runs, from the next event on, and a getter there is
read only when its event fires, so one that throws is written as
`agency.callback_failed` and never fails `agency()`. `observability` (`logLevel`,
`traceEvents`, `otel`) is accepted and not read by `agency()`.

### Provenance / audit trail

```typescript
const auditable = agency({
  provider: 'openai', model: 'gpt-6.2-sol',
  agents: { worker: { instructions: 'Do auditable work.' } },
  provenance: {
    enabled:   true,
    hashChain: true,                       // SHA-256 chain over the recorded events
    record:    { guardrailResult: false }, // event kinds to leave out; the rest are recorded
  },
});

const result = await auditable.generate('Summarise the incident report.');
console.log(result.provenanceTrail);
```

The recorder keeps the trail in memory and attaches it to the result as
`provenanceTrail`. It records the callbacks that fire (`agentStart`,
`agentEnd`, `emergentForge`, `guardrailResult`, `approvalDecided`, `error`)
and the final output. `record` turns kinds off by name; `export` is accepted
and not read, so nothing is written to a file, a collector or a chain. Signed
events and anchoring are on the full runtime's provenance pack
([Provenance](/features/provenance-guide)).

---

## Structured Output with Zod

Pass a Zod schema to `output` to validate the answer. The result's `parsed`
field carries the typed value.

A [resume](#saved-runs-and-resume) parses once and leaves `parsed` undefined on a mismatch.

```typescript
import { z } from 'zod';
import { agency } from '@framers/agentos';

const schema = z.object({
  title:    z.string(),
  summary:  z.string(),
  keyPoints: z.array(z.string()).min(3),
  sentiment: z.enum(['positive', 'neutral', 'negative']),
});

const extractor = agency({
  provider: 'openai', model: 'gpt-6.2-sol',
  agents: {
    extractor: { instructions: 'Extract structured information from the text.' },
  },
  output: schema,
});

const result = await extractor.generate('...article text...');
const data = result.parsed as z.infer<typeof schema> | undefined;
console.log(data?.title, data?.keyPoints);
```

`agency()` appends a short JSON instruction to the prompt; for an object
schema it names the top-level keys. It reads the reply as JSON, then from a fenced code block, then
from the first `{ ... }` object in the text. JSON in which one object repeats a
key does not parse, whichever of the three finds it: `JSON.parse` keeps only the
key's last value, so the reply would lose the others. When that fails, `generate()` and
a session's `send()` repeat the run up to `controls.maxValidationRetries`
times (default `1`) with the previous reply quoted in the prompt; when every
attempt fails, `parsed` is `undefined` and no error is thrown. `stream()` and
a session's `stream()` finalize the one run they streamed and repeat nothing:
a reply that does not match leaves `parsed` `undefined`. A member's own
`output` is not read.

The agency normally parses the final text. A `sequential` or `graph` stream
joins every seat's text but parses the last seat's answer, including the
final answer of a nested team. With output guardrails or `beforeReturn`
approval, it parses the checked text instead if that text does not contain
the whole answer. In every strategy, a change to the text in
`modifications.output` takes precedence. If the replacement fails the
schema, the agency returns it with `parsed` set to
`undefined`. `generate()` skips the retry because it would discard the
approver's text and ask for approval again.

A replacement equal to the strategy's text, an approver handing the text back
unedited, replaces nothing and counts as an approval without modifications:
under `generate()` a text that does not match is retried, and the approval is
asked for the new attempt; under `stream()` it is returned with `parsed`
`undefined`, as every reply that does not match is.

In an agency without `output`, the `parsed` of `generate()`'s result is
whatever the strategy's result carried: `sequential` returns its last seat's
result and `graph` the last result of its final tier, so a seat with its own
`responseSchema` passes on its `parsed`. A `beforeReturn` replacement that
changes the text leaves `parsed` `undefined`, since nothing parsed the
replacement.

---

## Nested Agencies

An `agency()` instance satisfies the `Agent` interface and can be placed
directly in another agency's `agents` roster.  The outer strategy treats it
as a single opaque agent call.

With [saved runs](#saved-runs-and-resume), even a streaming parent waits for the nested agency's final answer.

```typescript
import { agency } from '@framers/agentos';

// Inner agency — dedicated research pipeline
const researchTeam = agency({
  provider: 'openai', model: 'gpt-6-luna',
  agents: {
    searcher: { instructions: 'Search for sources.' },
    analyst:  { instructions: 'Analyse and rank sources.' },
  },
  strategy: 'sequential',
});

// Outer agency — uses researchTeam as one of its agents
const publishingTeam = agency({
  provider: 'openai', model: 'gpt-6.2-sol',
  agents: {
    researchTeam,                                         // nested agency
    writer:  { instructions: 'Write from research.' },
    editor:  { instructions: 'Polish and fact-check.' },
  },
  strategy: 'sequential',
});

const { text, agentCalls } = await publishingTeam.generate('Write about quantum computing.');
// agentCalls[0] represents the entire researchTeam run as a single call
```

Nesting can go arbitrarily deep. The nested agency's usage is added to the
outer totals. The team appears as one record in `agentCalls`. Its `output`
holds the text the outer seat received, which can include several drafts
when the inner team streams. Closing the outer agency calls `close()` on
every pre-built member of its roster, including nested agencies.

---

## GMI Seats

A [resume](#saved-runs-and-resume) skips a saved session seat even if its original session has closed.

`runtime: 'gmi'` on the agency serves every config seat with a GMI; a seat's own
`runtime` wins:

```typescript
import { agency } from '@framers/agentos';

const team = agency({
  provider: 'openai',
  model: 'gpt-6.2-sol',
  runtime: 'gmi',
  agents: {
    researcher: { instructions: 'Find relevant papers.' },
    writer: { runtime: 'legacy', instructions: 'Write a clear summary.' },
  },
});
```

`sessionSeat()` seats a persistent `gmi()` agent as itself, through a session of
its own that runs every call of the run:

```typescript
import { agency, gmi, sessionSeat } from '@framers/agentos';

const tutor = gmi({
  provider: 'openai',
  model: 'gpt-6.2-sol',
  name: 'Tutor',
  instructions: 'You are a patient maths tutor.',
  tools: {
    checkStep: {
      description: 'Checks one step of a proof.',
      parameters: { type: 'object', properties: { step: { type: 'string' } } },
      execute: async ({ step }) => (step.includes('=') ? 'valid' : 'unclear'),
    },
  },
});

const team = agency({
  provider: 'openai',
  model: 'gpt-6.2-sol',
  strategy: 'hierarchical',
  agents: { tutor: sessionSeat(tutor, { tools: ['checkStep'], brief: 'Check each step.' }) },
});
```

The seat's session has memory scoped to it and no learner; `team.close()` closes
it and leaves `tutor` serving its own sessions. A pre-built seat may carry
`description` and `dependsOn`, which the hierarchical and graph strategies read
as they read a config's. [Seats served by GMIs](../AGENCIES.md#seats-served-by-gmis)
lists the seat's options and what it refuses. A GMI can also launch a team from
inside a turn: [Teams a GMI launches](../AGENCIES.md#teams-a-gmi-launches).

---

## Hierarchical Delegation — Manager Dispatches Dynamically

In the hierarchical strategy, a coordinator agent receives delegation tools for
every specialist in the roster. The coordinator decides which agents to invoke,
in what order, and how to merge their outputs -- all at runtime. Combine with
`emergent` so the coordinator can also synthesise new specialists on the fly
when the static roster is insufficient.

```typescript
import { agency } from '@framers/agentos';

// Stand-ins for the host-supplied tools the researcher delegates to.
// Replace with real implementations (Tavily, arxiv-api, etc.).
const webSearchTool = {
  name: 'web_search',
  description: 'Search the web.',
  inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
  execute: async ({ query }) => ({ success: true, output: `(stub) ${query}` }),
};
const arxivTool = {
  name: 'arxiv_search',
  description: 'Search arXiv for papers.',
  inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
  execute: async ({ query }) => ({ success: true, output: `(stub) arxiv: ${query}` }),
};

// Hierarchical agency where the coordinator delegates dynamically.
// The coordinator is not a roster entry: it is built from the agency-level
// model and provider, and the agency-level `instructions` are added to its brief.
const dynamicTeam = agency({
  provider: 'openai', model: 'gpt-6.3-astra',
  instructions: 'Delegate research, analysis, and writing tasks to the specialists.',
  agents: {
    researcher: {
      provider: 'gemini', model: 'gemini-3.1-pro-preview',
      instructions: 'Find information from web and academic sources.',
      tools: [webSearchTool, arxivTool],
    },
    analyst: {
      provider: 'anthropic', model: 'claude-opus-5-5',
      instructions: 'Analyze data and extract insights.',
    },
    writer: {
      instructions: 'Write polished content based on research and analysis.',   // inherits openai / gpt-6.3-astra
    },
  },
  strategy: 'hierarchical',
  // the coordinator gets delegate_to_researcher, delegate_to_analyst, delegate_to_writer tools
});

const result = await dynamicTeam.generate(
  'Write a comprehensive report on the state of AI agents in 2026'
);
console.log(result.text);
```

### Adding Emergent Agent Creation

Enable `emergent` so the manager can spawn ad-hoc specialists via the
`spawn_specialist` tool when the predefined roster does not cover a sub-task.
With `judge: true`, [`EmergentAgentJudge`](https://github.com/framerslab/agentos/blob/master/src/cognition/emergent/EmergentAgentJudge.ts)
runs one LLM-as-judge call evaluating the spec on safety / scope / risk
before it joins the roster.

```typescript
const emergentTeam = agency({
  provider: 'openai', model: 'gpt-6.2-sol',
  agents: {
    researcher: {
      instructions: 'Research topics using web and academic sources.',
      tools: [webSearchTool, arxivTool],
    },
    writer: {
      instructions: 'Produce polished, well-structured content.',
    },
  },
  strategy: 'hierarchical',
  emergent: {
    enabled: true,
    tier: 'session',           // synthesised agents discarded after generate() returns
    judge: true,               // EmergentAgentJudge gates each spawn
    planner: {
      maxSpecialists: 3,       // hard cap per run
      requireJustification: true,  // manager must explain each spawn
    },
  },
  hitl: {
    approvals: { beforeEmergent: true },
    handler: async (request) => {
      console.log(`Emergent agent requested: ${request.description}`);
      return { approved: true };
    },
  },
  on: {
    emergentForge: (e) =>
      console.log(`[FORGE] ${e.agentName} — approved: ${e.approved}`),
  },
});

// The manager may spawn a "data-visualiser" or "statistician" agent on the fly
const report = await emergentTeam.generate(
  'Analyze the 2026 State of AI survey data and produce an executive brief with charts'
);
console.log(report.text);
```

---

## Full-Featured Example

The following example combines all major features in one agency configuration.

```typescript
import { z } from 'zod';
import { agency, hitl } from '@framers/agentos';

// Reusable inner team handling research
const researchTeam = agency({
  provider: 'openai', model: 'gpt-6-luna',
  agents: {
    searcher: { instructions: 'Search for authoritative sources on the topic.' },
    fact:     { instructions: 'Verify claims and flag unsupported assertions.' },
  },
  strategy: 'sequential',
  controls: { maxTotalTokens: 20_000 },
});

// Outer agency orchestrating the full content pipeline
const contentPipeline = agency({
  name: 'content-pipeline',
  provider: 'openai', model: 'gpt-6.2-sol',

  agents: {
    research: researchTeam,    // nested agency
    writer: {
      instructions: 'Write a compelling, well-structured article.',
      maxSteps: 5,
    },
    editor: {
      instructions: 'Edit for clarity, grammar, and brand voice.',
    },
  },

  // Hierarchical: a manager built from the agency-level model delegates to
  // the members and, with `emergent`, can spawn specialists.
  strategy: 'hierarchical',
  instructions: 'Have the research team gather sources, then the writer draft and the editor polish.',

  emergent: {
    enabled: true,
    tier: 'session',
    judge: true,
  },

  hitl: {
    approvals: {
      beforeReturn:   true,
      beforeEmergent: true,
    },
    handler:   hitl.autoApprove(), // swap for hitl.cli() or hitl.webhook() in production
    timeoutMs: 60_000,
    onTimeout: 'reject',
  },

  controls: {
    maxTotalTokens:  100_000,
    maxCostUSD:      2.00,
    maxDurationMs:   120_000,
    maxAgentCalls:   50,
    onLimitReached:  'warn',
  },

  on: {
    agentStart:      (e) => console.log(`[>] ${e.agent}`),                      // 'content-pipeline'
    agentEnd:        (e) => console.log(`[<] ${e.agent} (${e.durationMs}ms)`),
    limitReached:    (e) => console.warn(`limit: ${e.metric} = ${e.value}`),
    error:           (e) => console.error(`error in ${e.agent}: ${e.error.message}`),
  },

  output: z.object({
    title:      z.string(),
    body:       z.string(),
    wordCount:  z.number(),
    readingTime: z.string(),
  }),
});

// Non-streaming call
const result = await contentPipeline.generate('Write an article about large language models.');
console.log(result.parsed ?? result.text);
console.log(result.agentCalls.length, 'agent calls');
console.log(result.usage.totalTokens, 'total tokens');

// Streaming call
const stream = contentPipeline.stream('Write about transformers.');
for await (const chunk of stream.textStream) {
  process.stdout.write(chunk);
}

// Multi-turn session
const session = contentPipeline.session('article-001');
await session.send('Outline the article.');
await session.send('Now write the introduction.');
const history = session.messages(); // [{role:'user',content:'...'}, ...]
console.log(history.length, 'messages in session');

// Cleanup
await contentPipeline.close();
```

---

## See Also

- [`docs/HIGH_LEVEL_API.md`](../getting-started/HIGH_LEVEL_API.md) — `generateText()`, `streamText()`, `generateImage()`, single `agent()`
- [`docs/HUMAN_IN_THE_LOOP.md`](../safety/HUMAN_IN_THE_LOOP.md) — HITL handler deep-dive
- [`docs/GUARDRAILS_USAGE.md`](../safety/GUARDRAILS_USAGE.md) — guardrail policies and custom guardrail authoring
- [`docs/RAG_MEMORY_CONFIGURATION.md`](../memory/RAG_MEMORY_CONFIGURATION.md) — RAG and memory configuration reference
- [`docs/OBSERVABILITY.md`](../observability/OBSERVABILITY.md) — OTEL integration and trace event reference
- [`docs/STRUCTURED_OUTPUT_API.md`](./STRUCTURED_OUTPUT_API.md) — `generateObject()` and `streamObject()`: output checked against a Zod schema or a JSON Schema
- [`docs/AGENT_GRAPH.md`](../architecture/AGENT_GRAPH.md) — [`AgentGraph`](https://github.com/framerslab/agentos/blob/master/src/orchestration/builders/AgentGraph.ts) programmatic graph builder (advanced)
- [`src/api/types.ts`](../../src/api/types.ts) — canonical TypeScript type definitions
- [`src/api/agency.ts`](../../src/api/agency.ts) — `agency()` implementation
- [`src/api/hitl.ts`](../../src/api/hitl.ts) — HITL handler factories
