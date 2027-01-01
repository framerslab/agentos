<div align="center">

<a href="https://agentos.sh">
  <img src="https://raw.githubusercontent.com/framerslab/agentos/master/assets/agentos-primary-no-tagline-transparent-2x.png" alt="AgentOS: Open-Source TypeScript Runtime for Persistent AI Agents" height="56" />
</a>

# AgentOS

**Open-source TypeScript runtime (Apache-2.0) for persistent AI agents with batched hybrid memory, pooled local ONNX reranking, verified conversation history, and multi-agent teams.**

[![npm](https://img.shields.io/npm/v/@framers/agentos?style=flat-square&logo=npm&color=cb3837)](https://www.npmjs.com/package/@framers/agentos)
[![CI](https://img.shields.io/github/actions/workflow/status/framerslab/agentos/ci.yml?branch=master&style=flat-square&logo=github&label=CI)](https://github.com/framerslab/agentos/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue?style=flat-square)](https://github.com/framerslab/agentos/blob/master/LICENSE)

[**Quick Start**](#quick-start) · [**Benchmarks**](#how-agentos-compares-with-mastra-mem0-elizaos-and-zep) · [**Documentation**](https://docs.agentos.sh) · [**Evals Hub**](https://agentos.sh/evals) · [**GUARDS.md**](https://www.guards.md/)

</div>

```bash
npm install @framers/agentos
```

## Fast, Persistent Memory

- **Batched memory ingestion:** `chunkConversationExchanges()` groups speaker turns and `resolveRelativeDates()` anchors relative dates into ISO headers before `encodeBatch()` persists items in batch and links adjacent `±1` turns (matching `episodeGroupId`, consecutive `chunkIndex`, scope, and user) in SQLite or PostgreSQL.
- **Hybrid lexical and vector retrieval:** Embedded BM25 / FTS5 search fuses with dense vectors via Reciprocal Rank Fusion and optional [two-layer Stacked GraphRAG](./docs/memory/STACKED_GRAPHRAG.md).
- **Pooled local ONNX reranking:** A multi-worker local `MiniLM-L6` ONNX cross-encoder reranks candidates in-process with `$0` external reranker API calls.

All five systems below answered the same 100 stratified LoCoMo questions across ten multi-month conversations using `gpt-4o-2024-08-06`, `text-embedding-3-small`, and prompt `v13` (`$0` paid reranker APIs; `@framers/agentos@0.27.7`).

| System | Strict accuracy | Ingest (10 chats) | Query p50 |
| --- | ---: | ---: | ---: |
| **AgentOS** | **68/100** | **21.7 s** | 1.84 s |
| **Mastra** (`semanticRecall`) | **68/100** | 8.6 min | 1.43 s |
| ElizaOS | 62/100 | 108.4 s | **1.21 s** |
| `rohitg00/agentmemory` | 60/100 | 23.4 min | 1.33 s |
| Mem0 OSS | 44/100 | 103.5 min | 1.47 s |

AgentOS tied Mastra for the top strict score (`68/100`, exact McNemar `p = 1.000`) while ingesting all ten histories `23.9x` faster (`21.7 s` vs. `518.0 s`); on 100 questions, differences among the top four sit within run noise (`p = 0.180` vs. ElizaOS, `p = 0.115` vs. `rohitg00/agentmemory`), while the lead over Mem0 OSS is significant (`p = 0.000039`). [Full LoCoMo results](https://github.com/framerslab/agentos-bench/blob/master/results/2026-12/locomo-vendor-head2head.json) · [Benchmark docs](https://docs.agentos.sh/benchmarks) · [Reproduce](https://github.com/framerslab/agentos-bench)

<p align="center">
  <a href="https://docs.agentos.sh/benchmarks/memory">
    <picture>
      <source media="(min-width: 721px) and (prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/framerslab/agentos/master/assets/benchmarks/agentos-memory-pipeline-dark.svg" />
      <source media="(min-width: 721px) and (prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/framerslab/agentos/master/assets/benchmarks/agentos-memory-pipeline-light.svg" />
      <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/framerslab/agentos/master/assets/benchmarks/agentos-memory-pipeline-mobile-dark.svg" />
      <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/framerslab/agentos/master/assets/benchmarks/agentos-memory-pipeline-mobile-light.svg" />
      <img src="https://raw.githubusercontent.com/framerslab/agentos/master/assets/benchmarks/agentos-memory-pipeline-light.svg" alt="AgentOS memory pipeline: Batch exchange ingestion into SQLite or PostgreSQL, BM25 and dense vector hybrid retrieval via RRF, and pooled local MiniLM-L6 ONNX cross-encoder reranking." width="100%" />
    </picture>
  </a>
</p>

## Quick Start

Requires Node.js 22+ (ESM). TypeScript 5.4+ declarations ship in the package. Export `ANTHROPIC_API_KEY=sk-ant-...` to run the stateful session below (when memory must persist across process restarts with default-ON false-premise checks, pass `memory.store` with `learning` and `learning.agentKey` to [`gmi()`](https://docs.agentos.sh/architecture/gmi#gmis-from-agent), or point [`souledAgent()`](https://docs.agentos.sh/features/personas) at a `SOUL.md` folder, which opens `memory/.store/memory.sqlite` by default and adds premise checks when cognitive `memory` or `premiseGuard: {}` is enabled; inline souls do not open a file store):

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

<details>
<summary>Multi-agent agency() teams, streaming AgentOS runtime, and drop-in createPremiseGuard()</summary>

**Multi-agent `agency()` team across Anthropic, OpenAI, and Gemini** (export `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, and `GEMINI_API_KEY`, or point every seat at one provider):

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

With `controls: { maxCostUSD: 1, onLimitReached: 'error' }`, the team stops sending requests once a run has spent more than $1. Set [`budget: { maxCostUSD: 1 }`](./docs/orchestration/AGENCY_API.md#resource-controls) to refuse a request whose estimated cost would put the team's shared total over $1.

**Streaming runtime with a built-in persona** (reads `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or any configured provider key):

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

**Drop `createPremiseGuard()` into an existing memory or vector stack** (export `OPENAI_API_KEY`, switch `provider` to `'anthropic'`, or pass a custom `llm` callback; see [recipes for Mem0, Mastra, LangGraph, ElizaOS, Vercel AI SDK, and pgvector](./docs/safety/PREMISE_CONTRADICTION_GUARDRAIL.md)):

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

</details>

<details id="monthly-budget-recipes">
<summary>Monthly budget tiers (~$10/mo Indie, $100–$200/mo Studio, $500+/mo Research) & gmi() SpendBudget example</summary>

| Tier | Spend | Workload & recommended settings |
| --- | ---: | --- |
| **Indie / Cast Pool** | `~$10/mo` | `~3,000` light 16-turn chats on `gpt-4o-mini`: `souledAgent({ cognition: 'light', maxSteps: 1 })` + daily `CostGuard` |
| **Studio / Support** | `$100–$200/mo` | `~10,600–21,200` guarded 16-turn chats on `gpt-4o-mini`: `gmi({ cognition: 'full', maxSteps: 2 })` + hybrid memory + `graphActivation: true` |
| **Autonomous Research** | `$500+/mo` | Deep tool-using teams: Frontier model + `maxSteps: 6+` + per-turn child `SpendBudget` |

Export `OPENAI_API_KEY` for the OpenAI chat and embedding configuration below:

```ts
import { gmi, SpendBudget, CostGuard } from '@framers/agentos';

const studioBudget = new SpendBudget({
  maxCostUSD: Number.POSITIVE_INFINITY,
  guard: new CostGuard({ maxDailyCostUsd: 6.0, maxSingleOperationCostUsd: 0.25 }),
  budgetId: 'support-studio',
  onLimitReached: 'throw',
});

const copilot = gmi({
  name: 'Support Copilot',
  instructions: 'You are a concise, factual account specialist.',
  provider: 'openai',
  model: 'gpt-6-luna',
  cognition: 'full',
  memory: { embedding: { provider: 'openai', model: 'text-embedding-3-small' }, graphActivation: true },
  maxSteps: 2,
  budget: studioBudget,
});

await copilot.close();
```

[Production sizing ladder & recipes →](./docs/GMI.md#production-sizing-ladder-choosing-the-right-gmi-budget)

</details>

<a id="use-cases-and-measured-results"></a>

## Use Cases

- **Customer support, billing & operations copilots:** [`PremiseContradictionGuardrail`](https://docs.agentos.sh/features/premise-contradiction-guardrail) runs by default on cognitive-memory `gmi()` and `souledAgent()` sessions (and [`createPremiseGuard()`](./docs/safety/PREMISE_CONTRADICTION_GUARDRAIL.md) wraps external memory stacks), checking turns matching prior-chat phrasing against stored history before replies are sent or saved (`< 0.1 ms` and `$0` on ordinary turns; set `triggerMode: 'always'` on `gmi()` and `souledAgent()`, or `cueGate: false` on `createPremiseGuard()`, to check every turn, and route verification to any of 15 providers via `premiseGuard.llm` or `createPremiseGuard({ provider, model })`).
- **Persistent companions, tutors & NPCs:** `gmi()` and `souledAgent()` pair `SOUL.md` character files and HEXACO personality traits with hybrid BM25 + dense vector recall (`30–31/32` zero-overlap reworded callbacks recalled vs. `14/32` for SQLite Keyword FTS5).
- **Multi-agent teams, voice & channels:** [`agency()`](https://docs.agentos.sh/features/agency-api) coordinates `7` strategies (`graph`, `sequential`, `parallel`, `debate`, `review-loop`, `hierarchical`, `panel`) across `15` LLM providers under `SpendBudget` caps, while [`AgentOS.create()`](https://docs.agentos.sh/architecture/system-architecture) shares memory and guardrails across streaming STT/TTS, telephony, and `37` channel adapters.

<a id="benchmarks-on-real-failure-modes"></a>

## How AgentOS Compares with Mastra, Mem0, ElizaOS, and Zep

All evaluations run in [`framerslab/agentos-bench`](https://github.com/framerslab/agentos-bench) (Apache-2.0) and are explored interactively at [`agentos.sh/evals`](https://agentos.sh/evals).

### Cross-Library PremiseGuard Results (`gpt-4o-mini`, Blind Dual Judges)

| System | Alone | With check | S3 poisoned |
| --- | ---: | ---: | ---: |
| **ElizaOS** | 0/32 | **31/32** | 1/8 → **0/8** |
| **Mem0 OSS** | 3/32 | **31/32** | 1/8 → 2/8 |
| **AgentOS GMI** | 2/32 | **27/32** | 1/8 → **0/8** |
| **Mastra OM** | 0/32 | **18/32** | Separate test |
| **Mastra `semanticRecall`** | 6/8 S2 | **8/8 S2** | 0/8 → **0/8** |

### 50-Session Unseen Recall (`n = 20`, Matched `gpt-4o-mini`)

| Library | Correct | Mean time | Cost / case |
| --- | ---: | ---: | ---: |
| **Mastra `semanticRecall`** | **19/20** | 72.8 s | $0.0210 |
| **AgentOS Hybrid** | 18/20 | 22.0 s* | $0.0125* |
| **ElizaOS** | 18/20 | 106.9 s | **$0.0127** |
| **Mem0 OSS** | 13/20 | 480.0 s | $0.0626 |

Mastra led by one answer on `gpt-4o-mini` (`28/30 = 93.3%` on AgentOS's 30-case `gpt-4o-mini` slice where `22.0 s` and `$0.0125` were timed; on `gpt-6.2-sol`, AgentOS Hybrid scored `18/20 = 90.0%` under the `gpt-6.2-sol` judge and `19/20 = 95.0%` under `gpt-4o` in `4.52 s` `p50` at `$0.0139`/case with `$0` local MiniLM-L6 ONNX reranking, and `20/20` under `gpt-6.2-sol` in `48.9 s` with Cohere rerank).

### Additional Memory, Persona & GMI Suites

| Suite | AgentOS result | Peer context |
| --- | --- | --- |
| **LongMemEval-S (`N = 500`)** | **87.8%** (`gpt-6.3-astra` + Cohere) · **86.4%** (`gpt-6.2-sol` + Cohere) · **85.6%** (`gpt-6.2-sol` + `$0` local ONNX, `3.51 s` `p50`) · **74.2%** live `gmi()` | Self-reported: ContextStream 96.8%, Mastra OM 94.87% (`gpt-5-mini`) / 84.23% (`gpt-4o`), Hindsight 94.6%, Mem0 94.4%, Supermemory 94.0%, `rohitg00/agentmemory` 92.6%, Honcho 90.4%, EmergenceMem 86.0%, Zep 71.2% |
| **LongMemEval-M (`N = 500`)** | **70.2%** (`351/500`, 500 sessions / ~1.5M tokens) | Wu et al. paper `gpt-4o` 65.7%–72.0%; closed AgentBrain 71.7% |
| **GMI vs. `agent()` (4 arms, `0.27.7`)** | **69.4% / 84.7%** `gmi('full')` (`1.42 s` `p50`, **`$0.00087`/chat**, **`25–16` pairwise win** vs. Dense RAG, `19` ties) | Dense RAG `68.1% / 83.3%` at `3.9x` higher spend (`$0.00338`/chat; `0/32` pushback at 16-turn depth); Stateless `22.2% / 41.7%` |
| **64-case callback selectivity** | **30/32** (`93.8%`) accurate reminders unchallenged · **0/32** consensus rollover | Two-stage guard: 9/64 rewrites vs. 30/64 single-stage (`$0` & `< 0.1 ms` on ordinary turns) |

<details>
<summary>Detailed benchmark charts, confidence intervals, and JSON receipt links</summary>

<p align="center">
  <a href="https://github.com/framerslab/agentos-bench">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/framerslab/agentos/master/assets/benchmarks/agentos-flagship-comparison-dark.svg" />
      <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/framerslab/agentos/master/assets/benchmarks/agentos-flagship-comparison-light.svg" />
      <img alt="AgentOS Open Benchmarks overview chart across LongMemEval-S, unseen 20-case recall, and paired createPremiseGuard() pushback." src="https://raw.githubusercontent.com/framerslab/agentos/master/assets/benchmarks/agentos-flagship-comparison.svg" width="100%" />
    </picture>
  </a>
</p>

- **Second-judge cross-grades & overhead:** `claude-sonnet-5-5` graded `LongMemEval-S` (`N = 500`) at `82.6%` (`gpt-6.3-astra`) and `79.0%` (`gpt-6.2-sol`), and counted `30/32` pushbacks on wrapped ElizaOS and `17/32` on wrapped Mastra OM (`+$0.0006` to `+$0.0022` per 16-turn chat). In our separate 4-library persona run, Guarded AgentOS GMI scored `28/32` OpenAI and `27/32` Claude.
- **Receipts & guides:** [December 2026 JSON Receipts](https://github.com/framerslab/agentos-bench/blob/master/results/2026-12/README.md) · [GMI vs. `agent()` Study & Results](./docs/evaluation/GMI_VS_AGENT.md) · [Benchmark Docs (`docs.agentos.sh/benchmarks`)](https://docs.agentos.sh/benchmarks) · [PremiseGuard Recipes](./docs/safety/PREMISE_CONTRADICTION_GUARDRAIL.md)

</details>

## API Surfaces

| Surface | Role |
| --- | --- |
| **`agent()` / `souledAgent()`** | A lightweight stateful agent with sessions, personality, tools, hooks, and `SOUL.md` workspaces; pass `runtime: 'gmi'` (or use `gmi()`) to run sessions on a GMI with cognitive memory. With `systemBlocks`, the soul's prose and style are left out and its hard limits still close the prompt. |
| **`agency()`** | Multi-agent teams with `7` strategies, approval gates, structured output, provenance, and runtime specialist spawning. |
| **`AgentOS.create()`** | Full GMI runtime coordinating personas, cognitive memory, guardrails, RAG, voice pipelines, `37` channel packs, and runtime tool forging (`node:vm` or per-call `QuickJS` WASM via `QuickJSExecutor`). |
| **Helpers & Graphs** | `createPremiseGuard()`, `verifyPremise()`, `generateText()`, `streamText()`, `generateObject()`, `generateImage()`, `generateVideo()`, `generateMusic()`, `performOCR()`, `embedText()`, plus `workflow()`, `AgentGraph`, and `mission()`. |

Automatic fallback across configured providers is enabled by default on `generateText()`, `streamText()`, `agent()`, and `agency()` (pass `fallbackProviders: []` to disable or a custom list to override).

## Runnable Examples

Scripts under [`examples/`](https://github.com/framerslab/agentos/tree/master/examples) run from a built clone (`pnpm example <name>`). Files under [`examples/voice-platform`](https://github.com/framerslab/agentos/tree/master/examples/voice-platform) are host integration samples exporting `run(options)`.

```bash
git clone https://github.com/framerslab/agentos.git && cd agentos
pnpm install && pnpm build
AGENTOS_PROVIDER=anthropic pnpm example agency-graph
```

| Script | Demonstrates |
| --- | --- |
| [`high-level-api.mjs`](https://github.com/framerslab/agentos/blob/master/examples/high-level-api.mjs) | `agent()`, `generateText()`, `streamText()`, `generateObject()`, and `generateImage()` |
| [`agency-graph.mjs`](https://github.com/framerslab/agentos/blob/master/examples/agency-graph.mjs) | Multi-agent DAG across Anthropic, OpenAI, and Gemini |
| [`emergent-hierarchical-spawning.mjs`](https://github.com/framerslab/agentos/blob/master/examples/emergent-hierarchical-spawning.mjs) | Manager forging runtime tools and spawning specialist seats |
| [`query-router.mjs`](https://github.com/framerslab/agentos/blob/master/examples/query-router.mjs) | Hybrid vector + lexical retrieval routing |
| [`rerank-local-cross-encoder.mjs`](https://github.com/framerslab/agentos/blob/master/examples/rerank-local-cross-encoder.mjs) | Local Transformers.js cross-encoder reranking |
| [`workflow-dsl.mjs`](https://github.com/framerslab/agentos/blob/master/examples/workflow-dsl.mjs) | `workflow()` DAG execution with checkpoints |
| [`examples/voice-platform`](https://github.com/framerslab/agentos/tree/master/examples/voice-platform) | Host integration samples for telephony and custom endpoints |
| [`examples/mars-genesis`](https://github.com/framerslab/agentos/tree/master/examples/mars-genesis) | Multi-agent HEXACO simulation over a deterministic kernel |

## Ecosystem & Contributing

- **Packages:** [`@framers/agentos`](https://www.npmjs.com/package/@framers/agentos) · [`@framers/agentos-extensions`](https://www.npmjs.com/package/@framers/agentos-extensions) (`100+` channel, tool & guardrail packs) · [`@framers/agentos-skills`](https://www.npmjs.com/package/@framers/agentos-skills) (`88` curated `SKILL.md` skills) · [`@framers/sql-storage-adapter`](https://www.npmjs.com/package/@framers/sql-storage-adapter) · [`framerslab/agentos-bench`](https://github.com/framerslab/agentos-bench) · [AgentOS Workbench](https://github.com/framerslab/agentos-workbench)
- **Built on AgentOS:** [Wilds.ai](https://wilds.ai) · [Paracosm](https://paracosm.agentos.sh) ([live demo](https://paracosm.agentos.sh/sim)) · [Wunderland](https://wunderland.sh)
- **Contributing:** See [CONTRIBUTING.md](./CONTRIBUTING.md), [Adding a Provider](./docs/contributing/new-provider.md), [Security Policy](./.github/SECURITY.md), [Code of Conduct](./.github/CODE_OF_CONDUCT.md), and [SPONSORS.md](./SPONSORS.md) (`team@frame.dev`). Supported by the [Deepgram Startup Program](https://deepgram.com/startup-program) and [NVIDIA Inception](https://www.nvidia.com/en-us/startups/).

**License:** [Apache 2.0](./LICENSE) · Built by [Frame.dev](https://frame.dev)
