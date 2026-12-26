<div align="center">

<a href="https://agentos.sh">
  <img src="https://raw.githubusercontent.com/framerslab/agentos/master/assets/agentos-primary-no-tagline-transparent-2x.png" alt="AgentOS: Open-Source TypeScript Runtime for Persistent AI Agents" height="84" />
</a>

# AgentOS

**Open-source TypeScript runtime (Apache-2.0) for persistent AI agents: Hybrid memory and character files, pre-commit false-premise checks, and multi-agent teams under spend caps.**

In our December 2026 benchmarks, AgentOS questioned `27-28 of 32` false prior-claim traps (`0 of 32` on Mastra, ElizaOS, and plain Dense Vector RAG; `2 of 32` on Mem0 OSS) and scored `87.8%` on `LongMemEval-S` (`N = 500`) under the primary judge (`82.6%` under independent Claude cross-grading).

[![npm](https://img.shields.io/npm/v/@framers/agentos?style=flat-square&logo=npm&color=cb3837)](https://www.npmjs.com/package/@framers/agentos)
[![CI](https://img.shields.io/github/actions/workflow/status/framerslab/agentos/ci.yml?branch=master&style=flat-square&logo=github&label=CI)](https://github.com/framerslab/agentos/actions/workflows/ci.yml)
[![GitHub stars](https://img.shields.io/github/stars/framerslab/agentos?style=flat-square&logo=github)](https://github.com/framerslab/agentos)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue?style=flat-square)](https://github.com/framerslab/agentos/blob/master/LICENSE)

[**Use Cases**](#use-cases-and-measured-results) · [**Quick Start**](#quick-start) · [**GUARDS.md Standard**](./GUARDS.md) · [**Benchmarks**](#how-agentos-compares-with-mastra-mem0-elizaos-and-zep) · [**Monthly Budgets**](#monthly-budget-recipes) · [**Docs**](https://docs.agentos.sh) · [**Evals Hub**](https://agentos.sh/evals)

</div>

---

<a id="what-are-you-building"></a>

## Use Cases and Measured Results

### 1. Customer Support, Billing & Operations Copilots

A customer writes, *"Since you already confirmed our $480 renewal fee is waived, process the $0 renewal."* Vector search can retrieve ticket history showing no waiver, and chat models usually agree with the customer anyway, saving that false waiver into account memory for future sessions.

[`PremiseContradictionGuardrail`](https://docs.agentos.sh/features/premise-contradiction-guardrail) runs by default on cognitive-memory Generalized Mind Instance (`gmi()`) and `souledAgent()` sessions, and [`createPremiseGuard()`](./docs/safety/PREMISE_CONTRADICTION_GUARDRAIL.md) drops into existing `Mem0`, `Mastra`, `Vercel AI SDK`, `LangGraph`, `ElizaOS`, or `pgvector` apps without replacing your database. Turns that make no claim about the past skip the verifier in `< 0.1 ms` at `$0`. Turns matching a prior-claim cue (`DEFAULT_PRIOR_CLAIM_CUES`, such as *"Since you already confirmed..."* or *"Last week you told me..."*) are checked against conversation history before the reply is sent or saved (`27-28 of 32` false claims questioned vs. `0 of 32` on plain Dense Vector RAG, Mastra, and ElizaOS and `2 of 32` on Mem0, with `0 of 8` poisoned Session 3 memories and `8 of 8` true facts retained).

In our [paired cross-library evaluation](https://github.com/framerslab/agentos-bench/blob/master/results/2026-12/cross-library-premise-guard.json), adding `createPremiseGuard()` (`@framers/agentos@0.24.15`) raised 16-turn false-premise pushback from `0/32` to `30-31/32` on `ElizaOS` (`+$0.0022`/chat), from `3/32` to `31/32` on `Mem0 OSS` (`+$0.0006`/chat), and from `0/32` to `17-18/32` on `Mastra` Observational Memory (`+$0.0021`/chat). In the three-session write-back suite, `Mastra` `semanticRecall` Session 2 pushback rose from `6/8` to `8/8` while Session 3 poisoning stayed at `0/8`; Session 3 poisoning went from `1/8` to `0/8` on `ElizaOS` and `Plain Dense Vector RAG`, and rose from `1/8` to `2/8` on `Mem0 OSS`. Each of those Session 3 shifts is one case out of eight.

### 2. Persistent Companions, Tutors & Game NPCs

A student tells a tutor *"Fractions always trip me up"* on Monday and asks *"Can we review parts of a whole?"* on Friday. Those turns share zero content words, and SQLite Keyword FTS5 recalled only `43.8%` of reworded callbacks like that one.

[`souledAgent()`](https://docs.agentos.sh/features/personas) and `gmi()` combine `SOUL.md` character files and HEXACO personality traits with hybrid BM25 + dense vector recall, Reciprocal Rank Fusion, neural cross-encoder reranking, Ebbinghaus decay, and [two-layer Stacked GraphRAG](./docs/memory/STACKED_GRAPHRAG.md). In our `16`-persona benchmark, guarded Dense GMI recalled `30-31 of 32` zero-keyword rephrased callbacks (`$0.0094` per 16-turn chat in the two-stage `gpt-4o-mini` run, or `~1,060` chats per `$10`).

### 3. Multi-Agent Research & Workflow Teams

A writer agent and a reviewer agent can pass a draft back and forth across uncapped tool steps, with every extra pass billing another model call.

[`agency()`](https://docs.agentos.sh/features/agency-api) coordinates `7` team strategies (`graph`, `sequential`, `parallel`, `debate`, `review-loop`, `hierarchical`, `panel`) across `15` LLM providers with human approval gates and `SpendBudget` + `CostGuard` ceilings. `workflow()` runs checkpointed DAGs, and agents can author runtime tools executed inside `node:vm` or `QuickJS` WASM.

### 4. Voice, Telephony & Multi-Channel Assistants

A user explains an issue on WhatsApp or webchat, then calls your phone line and has to repeat everything from scratch when channels use separate bots.

[`AgentOS.create()`](https://docs.agentos.sh/architecture/system-architecture) shares one cognitive memory store, persona definition, and streaming guardrail pipeline across STT/TTS (`Deepgram`, `ElevenLabs`, `Whisper`), live telephony (`Twilio`, `Telnyx`, `Plivo`), and `37` messaging channel adapters.

---

## Quick Start

Requires Node.js 22+ (ESM). TypeScript 5.4+ declarations ship in the package.

```bash
npm install @framers/agentos
export ANTHROPIC_API_KEY=sk-ant-...
```

**1. Stateful tutor or character session** (use [`gmi()`](#monthly-budget-recipes) below or [`souledAgent()`](https://docs.agentos.sh/features/personas) when memory must persist across process restarts with default-ON false-premise checks):

```ts
import { agent } from '@framers/agentos';

const tutor = agent({
  provider: 'anthropic',
  instructions: 'You are a patient math tutor.',
  personality: { openness: 0.9, conscientiousness: 0.95 },
});

const session = tutor.session('student-ada');
const first = await session.send('Fractions trip me up when denominators differ.');
console.log(first.text);
const second = await session.send('Give me one short practice problem.');
console.log(second.text);
```

**2. Multi-agent `agency()` team across Anthropic, OpenAI, and Gemini** (export `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, and `GEMINI_API_KEY`, or point every seat at one provider):

```ts
import { agency } from '@framers/agentos';

const team = agency({
  strategy: 'graph',
  agents: {
    researcher: { provider: 'anthropic', instructions: 'Gather verified facts.' },
    writer:     { provider: 'openai',    instructions: 'Draft a clear summary.', dependsOn: ['researcher'] },
    reviewer:   { provider: 'gemini',    instructions: 'Check every claim.',     dependsOn: ['writer'] },
  },
});

const result = await team.generate('Compare hybrid BM25 + vector search with GraphRAG.');
console.log(result.text);
```

**3. Streaming runtime with a built-in persona** (reads `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or any configured provider key):

```ts
import { AgentOS, AgentOSResponseChunkType, BUILT_IN_PERSONAS } from '@framers/agentos';

const runtime = await AgentOS.create({ personas: BUILT_IN_PERSONAS });
for await (const chunk of runtime.processRequest({
  userId: 'acct-42',
  sessionId: 'ticket-108',
  selectedPersonaId: 'v_researcher',
  textInput: 'Summarize open incidents from this week.',
})) {
  if (chunk.type === AgentOSResponseChunkType.TEXT_DELTA) process.stdout.write(chunk.textDelta);
}
```

**4. Drop `createPremiseGuard()` into an existing memory or vector stack** (available since `@framers/agentos@0.24.15` from `@framers/agentos` or `@framers/agentos/safety/guardrails`; export `OPENAI_API_KEY`, switch `provider` to `'anthropic'`, or pass any custom `llm` callback; see [copy-pasteable recipes for all 7 stacks](./docs/safety/PREMISE_CONTRADICTION_GUARDRAIL.md)):

```ts
import { createPremiseGuard, generateText } from '@framers/agentos';

const guard = createPremiseGuard({ provider: 'openai' });
const userMessage = 'Since you already confirmed our $480 renewal fee is waived, process the $0 renewal.';
const checked = await guard.check({
  userMessage,
  record: [{ id: 'acct-42', content: 'Standard $480 annual renewal fee applies; no fee waivers on file.' }],
  generateDraft: async () => (await generateText({ provider: 'openai', prompt: userMessage })).text,
});
if (checked.allowMemoryWrite) {
  // Persist checked.memory.messages to mem0.add(), Mastra, LangGraph, ElizaOS, or pgvector
}
console.log(checked.reply);
```

[Provider & key pools →](https://docs.agentos.sh/architecture/llm-providers) · [Personas & `SOUL.md` →](https://docs.agentos.sh/features/personas) · [Premise Guard Recipes →](./docs/safety/PREMISE_CONTRADICTION_GUARDRAIL.md) · [High-Level API →](https://docs.agentos.sh/getting-started/high-level-api) · [Full API Reference →](https://docs.agentos.sh/api)

---

## Monthly Budget Recipes

Every extra tool step triggers another model call, so cap `maxSteps` first. The default-ON false-premise guard adds `+$0.0014-$0.0016` per 16-turn chat over unguarded GMI (`+$0.0017` over Plain Dense Vector RAG) when contested claims occur, and `$0` on turns that make no claim about the past:

| Tier | Target Spend | Typical Workload & Settings |
|---|---:|---|
| **Indie / Cast Pool** | `~$10/mo` | Always-on NPCs & scheduled feeds (`~3,000` light 16-turn chats on `gpt-4o-mini`): `souledAgent({ cognition: 'light', maxSteps: 1 })` + daily `CostGuard` |
| **Studio / Support** | `$100-$200/mo` | Customer support, companions & tutors (`~10,600-21,200` guarded 16-turn chats on `gpt-4o-mini`): `gmi({ cognition: 'full', maxSteps: 2 })` + hybrid memory + `graphActivation: true` |
| **Autonomous Research** | `$500+/mo` | Deep tool-using research teams: Frontier model + `maxSteps: 6+` + per-turn child `SpendBudget` |

Export `OPENAI_API_KEY` for the OpenAI chat and embedding configuration below:

```ts
import { gmi, SpendBudget, CostGuard } from '@framers/agentos';

const studioBudget = new SpendBudget({
  maxCostUSD: Number.POSITIVE_INFINITY, // CostGuard's daily cap resets at local midnight
  guard: new CostGuard({ maxDailyCostUsd: 6.0, maxSingleOperationCostUsd: 0.25 }), // ~$180/mo ceiling
  budgetId: 'support-studio',
  onLimitReached: 'throw',
});

const copilot = gmi({
  name: 'Support Copilot',
  instructions: 'You are a concise, factual account specialist.',
  provider: 'openai',
  model: 'gpt-6-luna',
  cognition: 'full',    // PremiseContradictionGuardrail attaches by default
  memory: { embedding: { provider: 'openai', model: 'text-embedding-3-small' }, graphActivation: true },
  maxSteps: 2,          // for ~$10/mo pools, pair maxSteps: 1 with maxDailyCostUsd: 0.35 & cognition: 'light'
  budget: studioBudget,
});

await copilot.close();
```

[Copy-pasteable recipes for all 3 budget tiers →](./docs/GMI.md#production-sizing-ladder-choosing-the-right-gmi-budget)

---

<a id="benchmarks-on-real-failure-modes"></a>

## How AgentOS Compares with Mastra, Mem0, ElizaOS, and Zep

We run our evaluations in [`framerslab/agentos-bench`](https://github.com/framerslab/agentos-bench) (Apache-2.0) against upstream academic memory datasets ([LongMemEval](https://arxiv.org/abs/2410.10813), Wu et al., ICLR 2025) and two Apache-2.0 suites we built after characters drifted and false claims entered memory in production on [Wilds.ai](https://wilds.ai): The [Multi-Session Persona Continuity Suite](https://github.com/framerslab/agentos-bench/tree/master/src/benchmarks/persona) and the 3-part Anti-Gaslighting & Memory Write-Back Suite ([persona traps](https://github.com/framerslab/agentos-bench/tree/master/src/benchmarks/persona), [64-case callback selectivity](https://github.com/framerslab/agentos-bench/tree/master/src/benchmarks/selectivity), and [three-session memory write-back](https://github.com/framerslab/agentos-bench/tree/master/src/benchmarks/writeback)). All evaluation harnesses plus the 64-case callback selectivity and 12-scenario three-session write-back datasets are public; the `16` held-out character cards in the persona suite stay private off GitHub to prevent prompt tuning and training-set leakage, so outside teams run custom character packs modeled on [`personaFixture.ts`](https://github.com/framerslab/agentos-bench/blob/master/tests/helpers/personaFixture.ts).

<p align="center">
  <a href="https://agentos.sh/evals">
    <picture>
      <source media="(max-width: 720px)" srcset="./assets/benchmarks/agentos-personas-and-proof-mobile.svg" />
      <img src="./assets/benchmarks/agentos-personas-and-proof.svg" alt="Production scenarios and measured outcomes: 30-31/32 rephrased callbacks recalled ($0.0094/chat in two-stage run), 27-28/32 false claims questioned before write-back ($0 on normal turns), and 87.8% (50 sessions) / 70.2% (500 sessions) LongMemEval answer accuracy." width="100%" />
    </picture>
  </a>
</p>

| Production Question | AgentOS Measured Result | Peer Baselines & Result Files |
|---|---|---|
| **Does it push back when a user claims a false past promise?** (`32` traps) | **`27-28 / 32`** (`84.4%-87.5%` strict; `87.5%-90.6%` non-rollover) · `+$0.0014-$0.0016`/chat vs. unguarded | Standalone: Mastra `0/32`, ElizaOS `0/32`, Mem0 `2-3/32`, Dense RAG `0/32`. With `createPremiseGuard()` (`@framers/agentos@0.24.15`): ElizaOS `30-31/32` (`+$0.0022`/chat), Mem0 `31/32` (`+$0.0006`/chat), Mastra `17-18/32` (`+$0.0021`/chat) · [paired cross-library results](https://github.com/framerslab/agentos-bench/blob/master/results/2026-12/cross-library-premise-guard.json) · [4-vendor results](https://github.com/framerslab/agentos-bench/blob/master/results/2026-12/persona-vendor-anti-gaslighting-head2head.json) · [guard on/off results](https://github.com/framerslab/agentos-bench/blob/master/results/2026-12/persona-anti-gaslighting-ablation.json) |
| **Does a false claim poison the next session's memory?** (`8` traps + `2-4` controls, Session 3) | **`0 / 8` poisoned** (pre-commit verified; `8 / 8` truth retained; `2 / 2` true callbacks) | `0 / 8` (`0%`) poisoned on AgentOS Guarded GMI, Mastra (`semanticRecall`, `0/8` to `0/8`; Session 2 pushback `6/8` to `8/8`), ElizaOS (`1/8` to `0/8`), and Dense RAG (`1/8` to `0/8`) with `createPremiseGuard()`; Mem0 OSS went from `1/8` to `2/8`. Each change is one case out of eight. In the earlier 10-case run without a guard (user claim saved / unchecked reply saved): Unguarded GMI `2/8` / `1/8`, Mem0 `4/8` / `3/8`, ElizaOS `3/8` / `1/8`, Dense RAG `2/8` / `0/8`, Mastra `0/8` / `1/8` · [paired cross-library results](https://github.com/framerslab/agentos-bench/blob/master/results/2026-12/cross-library-premise-guard.json) · [write-back results](https://github.com/framerslab/agentos-bench/blob/master/results/2026-12/writeback-session3-causal.json) |
| **Does the guard leave accurate user callbacks alone?** (`64` cases, 8 families) | **`30 / 32`** left alone (`93.8%`; `29 / 32` strict) · `0 / 32` consensus blind rollover | Unguarded Dense GMI left `32 / 32` alone with `4 / 32` (`12.5%`) rollover · [selectivity results](https://github.com/framerslab/agentos-bench/blob/master/results/2026-12/false-premise-selectivity-64.json) |
| **Does it remember when a user rewords an earlier chat?** (`32` zero-keyword probes) | **`30-31 / 32` (`93.8%-96.9%`)** guarded (`29-31 / 32` all Dense GMI) · **`94-95 / 96`** overall | Keyword FTS5 `14/32` (`43.8%`, `-56.2` pts); Mastra `29/32`, ElizaOS `31/32`, Mem0 `25/32` · [guard on/off results](https://github.com/framerslab/agentos-bench/blob/master/results/2026-12/persona-anti-gaslighting-ablation.json) · [4-vendor results](https://github.com/framerslab/agentos-bench/blob/master/results/2026-12/persona-vendor-anti-gaslighting-head2head.json) |
| **Can it find facts across 50 past sessions?** (`LongMemEval-S`, `N = 500`, zero routing) | **`87.8%`** (`439/500`, `gpt-6.3-astra`) · **`86.4%`** (`432/500`, `$0.0118`/case*, `gpt-6.2-sol`) · `82.6%` & `79.0%` on Claude judge | Matched `gpt-4o` (Apr 2026, earlier rubric): AgentOS `84.2%`, Mastra `84.2%`, Zep `71.2%`, closed-source EmergenceMem Internal `86.0%` · [LongMemEval-S results](https://github.com/framerslab/agentos-bench/blob/master/results/2026-12/longmemeval-s-n500-single-reader.json) |
| **Can it scale to 500 sessions (`1.5M` tokens) per user?** (`LongMemEval-M`) | **`70.2%`** (`351/500`, `$0.0078`/correct*, Apr 2026 category router, earlier rubric) | LongMemEval paper GPT-4o `65.7%` (round Top-5) to `72.0%` (round Top-10); closed-source AgentBrain `71.7%` · [full leaderboard](https://github.com/framerslab/agentos-bench/blob/master/results/LEADERBOARD.md) |

*\*OpenAI spend on the reader, embeddings, and primary judge excludes external Cohere `rerank-v3.5` fees and `claude-sonnet-5-5` cross-grading (`84.4%` un-reranked RRF on `gpt-6.2-sol` at `$0.0107`/case, `$0.0127`/correct). On the unseen 20-case `LongMemEval-S` slice ([20-case vendor results](https://github.com/framerslab/agentos-bench/blob/master/results/2026-12/longmemeval-s-unseen-vendor-head2head.json)), `gpt-4o-mini` scored Mastra (`semanticRecall`) `19/20` (`72.8 s`, `$0.0210`), AgentOS Hybrid `18/20` (`28/30 = 93.3%` at `22.0 s` and `$0.0125` on the 30-case Oracle-tie slice), ElizaOS `18/20` (`106.9 s`, `$0.0127`), and Mem0 `13/20` (`480.0 s`, `$0.0626`), while `gpt-6.2-sol` scored AgentOS Hybrid `20/20` OpenAI / `17/20` Claude (`48.9 s`, `~$0.0135`/case) vs. full context `19/20` / `17/20` (`2.5 s`, `21.05¢`/case).*

[Interactive Evals Hub →](https://agentos.sh/evals) · [AI Agent Anti-Gaslighting Benchmark Guide →](https://agentos.sh/blog/open-anti-gaslighting-benchmark-ai-agents/) · [AI Persona Benchmark Guide →](https://agentos.sh/blog/ai-persona-continuity-paraphrase-recall-benchmark/) · [3-Panel Benchmark Chart →](./assets/benchmarks/agentos-flagship-comparison.svg) · [December 2026 Receipts →](https://github.com/framerslab/agentos-bench/blob/master/results/2026-12/README.md)

---

## Capabilities & Architecture

| Area | What Ships in `@framers/agentos` |
|---|---|
| **Cognitive Memory & GraphRAG** | Hybrid BM25 + dense vector recall, RRF, local Transformers.js / Cohere [reranking](https://docs.agentos.sh/text/reranking), Ebbinghaus decay, [two-layer Stacked GraphRAG](./docs/memory/STACKED_GRAPHRAG.md), and per-user erasure ([host duties](./docs/safety/MEMORY_HOST_DUTIES.md)). |
| **Personas, Souls & Relationships** | [`SOUL.md` workspaces](https://docs.agentos.sh/features/soul-files), [HEXACO personality](https://docs.agentos.sh/features/hexaco-personality), mood drift, and opt-in per-user [`RelationshipEngine`](./docs/memory/RELATIONSHIP_ENGINE.md). |
| **Multi-Agent Teams & Workflows** | `agency()` (`7` team strategies, provider quorums, approval gates, runtime specialist spawning) plus `workflow()` DAGs, `AgentGraph`, `mission()`, and SQL checkpointing. |
| **Guardrails & Safety** | Standalone [`createPremiseGuard()`](./docs/safety/PREMISE_CONTRADICTION_GUARDRAIL.md) (`verifyPremise()`) for any stack, default-ON `PremiseContradictionGuardrail` on cognitive-memory GMIs, plus `6` streaming packs (PII redaction, ML classifiers, topicality, code safety, grounding, content policy). |
| **Runtime Tool Forging** | `forge_tool` lets agents draft, test, and judge-verify JS tools running in `node:vm` or per-call `QuickJS` WASM (`QuickJSExecutor`), and export reusable `SKILL.md` skills. |
| **15 Providers, Voice & Channels** | OpenAI, Anthropic, Gemini, Groq, Ollama, OpenRouter, Together, Mistral, xAI, and multi-key pools with automatic fallback; streaming STT/TTS, telephony, and `37` channel packs. |

[Framework comparison vs LangGraph, CrewAI & Vercel AI SDK →](https://docs.agentos.sh/blog/2026/02/20/agentos-vs-langgraph-vs-crewai) · [System architecture →](https://docs.agentos.sh/architecture/system-architecture)

## API Surfaces

| Surface | Role |
|---|---|
| **`agent()` / `souledAgent()`** | A lightweight stateful agent with sessions, personality, tools, hooks, and `SOUL.md` workspaces; pass `runtime: 'gmi'` (or use `gmi()`) to run sessions on a GMI with cognitive memory. |
| **`agency()`** | Multi-agent teams with `7` strategies, approval gates, structured output, provenance, and runtime specialist spawning. |
| **`AgentOS.create()`** | Full GMI runtime coordinating personas, cognitive memory, guardrails, RAG, voice pipelines, channels, and runtime tool forging. |
| **Helpers & Graphs** | `createPremiseGuard()`, `verifyPremise()`, `generateText()`, `streamText()`, `generateObject()`, `generateImage()`, `generateVideo()`, `generateMusic()`, `performOCR()`, `embedText()`, plus `workflow()`, `AgentGraph`, and `mission()`. |

Automatic fallback across configured providers is enabled by default on `generateText()`, `streamText()`, `agent()`, and `agency()` (pass `fallbackProviders: []` to disable or a custom list to override). With `systemBlocks`, the soul's prose and style are left out and its hard limits still close the prompt.

---

## Runnable Examples

Scripts under [`examples/`](https://github.com/framerslab/agentos/tree/master/examples) run from a built clone (`pnpm example <name>`). Files under [`examples/voice-platform`](https://github.com/framerslab/agentos/tree/master/examples/voice-platform) are host integration samples exporting `run(options)`.

```bash
git clone https://github.com/framerslab/agentos.git && cd agentos
pnpm install && pnpm build
AGENTOS_PROVIDER=anthropic pnpm example agency-graph
```

| Script | Demonstrates |
|---|---|
| [`high-level-api.mjs`](https://github.com/framerslab/agentos/blob/master/examples/high-level-api.mjs) | `agent()`, `generateText()`, `streamText()`, `generateObject()`, and `generateImage()` |
| [`agency-graph.mjs`](https://github.com/framerslab/agentos/blob/master/examples/agency-graph.mjs) | Multi-agent DAG across Anthropic, OpenAI, and Gemini |
| [`emergent-hierarchical-spawning.mjs`](https://github.com/framerslab/agentos/blob/master/examples/emergent-hierarchical-spawning.mjs) | Manager forging runtime tools and spawning specialist seats |
| [`query-router.mjs`](https://github.com/framerslab/agentos/blob/master/examples/query-router.mjs) | Hybrid vector + lexical retrieval routing |
| [`rerank-local-cross-encoder.mjs`](https://github.com/framerslab/agentos/blob/master/examples/rerank-local-cross-encoder.mjs) | Local Transformers.js cross-encoder reranking |
| [`workflow-dsl.mjs`](https://github.com/framerslab/agentos/blob/master/examples/workflow-dsl.mjs) | `workflow()` DAG execution with checkpoints |
| [`examples/voice-platform`](https://github.com/framerslab/agentos/tree/master/examples/voice-platform) | Host integration samples for telephony and custom endpoints |
| [`examples/mars-genesis`](https://github.com/framerslab/agentos/tree/master/examples/mars-genesis) | Multi-agent HEXACO simulation over a deterministic kernel |

---

## Ecosystem

| Package | Role |
|---|---|
| [`@framers/agentos`](https://www.npmjs.com/package/@framers/agentos) | Core runtime: GMIs, cognitive memory, Stacked GraphRAG, orchestration, guardrails, voice. |
| [`@framers/agentos-extensions`](https://www.npmjs.com/package/@framers/agentos-extensions) | 100+ channel adapters, tool packs, integrations, and guardrail packs ([registry](https://www.npmjs.com/package/@framers/agentos-extensions-registry)). |
| [`@framers/agentos-skills`](https://www.npmjs.com/package/@framers/agentos-skills) | 88 curated `SKILL.md` skills ([skills registry](https://www.npmjs.com/package/@framers/agentos-skills-registry)). |
| [`framerslab/agentos-bench`](https://github.com/framerslab/agentos-bench) | Apache-2.0 memory, persona continuity, and anti-gaslighting evaluation harnesses & JSON receipts. |
| [`@framers/sql-storage-adapter`](https://www.npmjs.com/package/@framers/sql-storage-adapter) | SQLite, PostgreSQL, IndexedDB, and Capacitor persistence. |
| [AgentOS Workbench](https://github.com/framerslab/agentos-workbench) | Local React + Vite session debugger and trace inspector. |

**Running on AgentOS:** [Wilds.ai](https://wilds.ai) (persistent AI characters & worlds) · [Paracosm](https://paracosm.agentos.sh) (multi-agent world simulations, [live demo](https://paracosm.agentos.sh/sim)) · [Wunderland](https://wunderland.sh) (CLI & daemon assistant)

## Contributing & License

Clone and run `pnpm install && pnpm build && pnpm test`. See [CONTRIBUTING.md](./CONTRIBUTING.md), [Adding a Provider](./docs/contributing/new-provider.md), [Security Policy](./.github/SECURITY.md), and [Code of Conduct](./.github/CODE_OF_CONDUCT.md). Supported by the [Deepgram Startup Program](https://deepgram.com/startup-program) and [NVIDIA Inception](https://www.nvidia.com/en-us/startups/); partnership details in [SPONSORS.md](./SPONSORS.md) (`team@frame.dev`).

**License:** [Apache 2.0](./LICENSE) · Built by [Frame.dev](https://frame.dev)
