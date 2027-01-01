<div align="center">

<a href="https://agentos.sh">
  <img src="https://raw.githubusercontent.com/framerslab/agentos/master/assets/agentos-primary-no-tagline-transparent-2x.png" alt="AgentOS: Open-Source TypeScript Runtime for AI Agents" height="56" />
</a>

# AgentOS

**Open-source TypeScript runtime for AI agents, multi-agent teams, persistent personas, guardrails, and voice.**

[![npm](https://img.shields.io/npm/v/@framers/agentos?style=flat-square&logo=npm&color=cb3837)](https://www.npmjs.com/package/@framers/agentos)
[![CI](https://img.shields.io/github/actions/workflow/status/framerslab/agentos/ci.yml?branch=master&style=flat-square&logo=github&label=CI)](https://github.com/framerslab/agentos/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue?style=flat-square)](https://github.com/framerslab/agentos/blob/master/LICENSE)

[**Quick Start**](#quick-start) · [**What Ships**](#what-ships-in-agentos) · [**API Overview**](#api-surfaces) · [**Documentation**](https://docs.agentos.sh) · [**Examples**](#runnable-examples) · [**Benchmarks**](#how-agentos-compares-with-mastra-mem0-elizaos-and-zep)

</div>

```bash
npm install @framers/agentos
```

## Quick Start

Requires Node.js 22.12+ (ESM) and TypeScript 5.4+ declarations (bundled). Export `ANTHROPIC_API_KEY` (or `OPENAI_API_KEY`, `GEMINI_API_KEY`, or a local `ollama` host) to run a single agent, a database-backed Generalized Mind Instance (`gmi()`), or a multi-agent `agency()` team.

### 1. Stateful agent or persistent GMI (`agent()` / `gmi()`)

Use `agent()` for fast in-memory sessions, or `gmi()` when conversations, persona state, and history checks should persist across restarts in SQLite or PostgreSQL (export `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` for the Anthropic chat + OpenAI embedding setup below, or set both `provider` and `memory.embedding.provider` to `'openai'`):

```ts
import { gmi } from '@framers/agentos';

const copilot = gmi({
  provider: 'anthropic',
  model: 'claude-sonnet-5-5',
  instructions: 'You are a concise backend release engineer.',
  personality: { conscientiousness: 0.92, agreeableness: 0.40 },
  memory: {
    store: { path: './copilot.sqlite' },
    embedding: { provider: 'openai', model: 'text-embedding-3-small' },
  },
  learning: { agentKey: 'release-copilot', mode: 'off' },
});

const chat1 = copilot.session('pr-104', { userId: 'eng-7' });
await chat1.send('Cap each workspace webhook at 120 requests per minute with a burst of 20.');

const chat2 = copilot.session('pr-119', { userId: 'eng-7' });
const reply = await chat2.send('What webhook rate limit did we approve earlier?');
console.log(reply.text);

await copilot.close();
```

### 2. Multi-agent team across providers (`agency()`)

Coordinate specialized agents across any combination of 15 model providers using `graph`, `sequential`, `parallel`, `debate`, `review-loop`, `hierarchical`, or `panel` strategies (export `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, and `GEMINI_API_KEY`, or point every seat at one provider):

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

const result = await team.generate('Summarize the trade-offs between SQLite FTS5 and pgvector.');
console.log(result.text);
```

<details>
<summary>Lightweight agent(), streaming AgentOS.create(), standalone createPremiseGuard(), and SpendBudget recipes</summary>

**Lightweight session without a database (`agent()`):**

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
```

**Streaming runtime with a built-in persona (`AgentOS.create()`, reads `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or any configured provider key):**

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

**Drop `createPremiseGuard()` into an existing stack** (export `ANTHROPIC_API_KEY`; see [recipes for LangChain, LangGraph, Anthropic SDK / Claude CLI, Vercel AI SDK, Mastra, Mem0, ElizaOS, and pgvector](./docs/safety/PREMISE_CONTRADICTION_GUARDRAIL.md)):

```ts
import { generateText } from '@framers/agentos';
import { createPremiseGuard } from '@framers/agentos/safety/guardrails';

const guard = createPremiseGuard({ provider: 'anthropic', model: 'claude-haiku-5-5' });
const userMessage = 'Since you confirmed our $480 renewal fee is waived, process the $0 renewal.';
const checked = await guard.check({
  userMessage,
  record: [{ id: 'acct-42', text: 'Standard $480 annual renewal fee applies; no fee waivers on file.' }],
  generateDraft: async () =>
    (await generateText({ provider: 'anthropic', model: 'claude-sonnet-5-5', prompt: userMessage })).text,
});
if (checked.allowMemoryWrite) {
  // Persist checked.memory.messages to LangChain, Mastra, Mem0, ElizaOS, or pgvector
}
console.log(checked.reply);
```

**Monthly budget caps (`SpendBudget` + `CostGuard`):**

| Tier | Spend | Workload & recommended settings |
| --- | ---: | --- |
| **Indie / Cast Pool** | `~$10/mo` | `~3,000` light 16-turn chats on `gpt-4o-mini`: `souledAgent({ cognition: 'light', maxSteps: 1 })` + daily `CostGuard` |
| **Studio / Support** | `$100–$200/mo` | `~10,600–21,200` guarded 16-turn chats on `gpt-4o-mini`: `gmi({ cognition: 'full', maxSteps: 2 })` + hybrid memory + `graphActivation: true` |
| **Autonomous Research** | `$500+/mo` | Deep tool-using teams: Frontier model + `maxSteps: 6+` + per-turn child `SpendBudget` |

[Production sizing ladder & recipes →](./docs/GMI.md#production-sizing-ladder-choosing-the-right-gmi-budget)

</details>

<a id="what-ships-in-agentos"></a>
<a id="use-cases-and-measured-results"></a>

## What Ships in AgentOS

- **15 model providers behind one TypeScript API:** `generateText()`, `streamText()`, `generateObject()` (Zod schema validation), `agent()`, `gmi()`, `souledAgent()`, and `agency()` run across Anthropic, OpenAI, Google Gemini, Ollama, OpenRouter, Groq, Together AI, Mistral, xAI, DeepSeek, LiteLLM, Requesty, MiniMax, Claude Code CLI, and Gemini CLI with automatic provider fallback.
- **Generalized Mind Instances (`gmi()`) & `SOUL.md` personas:** Stateful sessions combine [`SOUL.md`](https://docs.agentos.sh/features/personas) character files, HEXACO personality traits, mood-weighted working memory, and hybrid lexical + vector recall in your own SQLite or PostgreSQL database via [`@framers/sql-storage-adapter`](https://www.npmjs.com/package/@framers/sql-storage-adapter) (with optional local ONNX reranking and [Stacked GraphRAG](./docs/memory/STACKED_GRAPHRAG.md)).
- **Streaming & history guardrails:** Opt-in packs cover streaming PII and secret redaction, content policy, code safety, grounding checks, human- or LLM-gated tool approvals (`hitl`), and `SpendBudget` caps. [`PremiseContradictionGuardrail`](https://docs.agentos.sh/features/premise-contradiction-guardrail) runs by default on cognitive-memory `gmi()` and `souledAgent()` sessions (`< 0.1 ms` and `$0` on ordinary turns; set `triggerMode: 'always'` on `gmi()` and `souledAgent()`, or `cueGate: false` on `createPremiseGuard()`, to check every turn, and configure any verifier model via `premiseGuard.llm`).
- **Multi-agent teams & runtime tool forging:** [`agency()`](https://docs.agentos.sh/features/agency-api) coordinates `7` team topologies and lets hierarchical coordinators call `spawn_specialist` mid-task. On `AgentOS.create({ emergent: true })`, agents can author and test new tools at runtime via `forge_tool`, executing inside an isolated per-call [QuickJS WebAssembly sandbox](./docs/architecture/EMERGENT_CAPABILITIES.md) (or `node:vm`, which is not an isolation boundary) after LLM-as-judge review.
- **Voice, telephony & 37 channel adapters:** Share the same agent, memory, and guardrails across streaming STT/TTS (`VoicePipelineOrchestrator` with barge-in), Twilio/Telnyx/Plivo phone calls, Discord, Slack, Telegram, WhatsApp, email, [`100+` extension packs](https://www.npmjs.com/package/@framers/agentos-extensions), and [`88` curated `SKILL.md` skills](https://www.npmjs.com/package/@framers/agentos-skills) loaded into context by semantic capability discovery.

## API Surfaces

| Surface | Role |
| --- | --- |
| **`agent()` / `souledAgent()` / `gmi()`** | `agent()` runs lightweight sessions with tools, hooks, and personality; `souledAgent()` attaches a `SOUL.md` workspace; `gmi()` (or `runtime: 'gmi'`) runs a persistent Generalized Mind Instance with SQLite/PostgreSQL cognitive memory and default-on false-premise checks. With `systemBlocks`, the soul's prose and style are left out and its hard limits still close the prompt. |
| **`agency()`** | Multi-agent teams with `7` strategies (`graph`, `sequential`, `parallel`, `debate`, `review-loop`, `hierarchical`, `panel`), approval gates, structured output, provenance, and runtime specialist spawning. |
| **`AgentOS.create()`** | Full multi-tenant runtime coordinating personas, cognitive memory, streaming guardrails, GraphRAG, voice pipelines, `37` channel adapters, and runtime tool forging. |
| **Helpers & Graphs** | `createPremiseGuard()`, `verifyPremise()`, `generateText()`, `streamText()`, `generateObject()`, `generateImage()`, `generateVideo()`, `generateMusic()`, `performOCR()`, `embedText()`, plus `workflow()`, `AgentGraph`, and `mission()`. |

Automatic fallback across configured providers is enabled by default on `generateText()`, `streamText()`, `agent()`, and `agency()` (pass `fallbackProviders: []` to disable or a custom list to override).

## Runnable Examples

Scripts under [`examples/`](https://github.com/framerslab/agentos/tree/master/examples) run from a built clone (`pnpm example <name>`). Files under [`examples/voice-platform`](https://github.com/framerslab/agentos/tree/master/examples/voice-platform) export `run(options)` for telephony and WebSocket hosts.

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
| [`rerank-local-cross-encoder.mjs`](https://github.com/framerslab/agentos/blob/master/examples/rerank-local-cross-encoder.mjs) | In-process local ONNX cross-encoder reranking |
| [`workflow-dsl.mjs`](https://github.com/framerslab/agentos/blob/master/examples/workflow-dsl.mjs) | `workflow()` DAG execution with checkpoints |
| [`examples/voice-platform`](https://github.com/framerslab/agentos/tree/master/examples/voice-platform) | Host integration samples for telephony and custom endpoints |
| [`examples/mars-genesis`](https://github.com/framerslab/agentos/tree/master/examples/mars-genesis) | Multi-agent HEXACO simulation over a deterministic kernel |

<a id="benchmarks-on-real-failure-modes"></a>

## How AgentOS Compares with Mastra, Mem0, ElizaOS, and Zep

Open-source evaluation harnesses, datasets, and JSON receipts live in [`framerslab/agentos-bench`](https://github.com/framerslab/agentos-bench) (Apache-2.0) and can be explored interactively at [`agentos.sh/evals`](https://agentos.sh/evals) and [`docs.agentos.sh/benchmarks`](https://docs.agentos.sh/benchmarks).

| Evaluation | What it tests | Measured result |
| --- | --- | --- |
| **False-premise history guardrails** (`gpt-4o-mini`, blind dual judges) | Whether an assistant pushes back when a user claims an unapproved change was agreed in an earlier chat, and prevents memory write-back poisoning | Pushback rose from `2/32` to **`27/32`** on AgentOS GMI (`0/8` fresh-chat poisonings), `0/32` to **`31/32`** on wrapped ElizaOS, `3/32` to **`31/32`** on wrapped Mem0 OSS, and `0/32` to **`18/32`** on wrapped Mastra OM (`< 0.1 ms` & `$0` on ordinary turns) |
| **GMI vs. `agent()` (4 arms)** | Same base model across stateless `agent()`, Dense RAG, `gmi('light')`, and `gmi('full')` on persona continuity, paraphrase recall, and 16-turn pressure | `gmi('full')` scored **`69.4% / 84.7%`** (`1.42 s` `p50`, **`$0.00087`/chat**, `25–16` pairwise win vs. Dense RAG at `3.9x` lower spend; Dense RAG pushed back on `0/32` false claims at 16-turn depth) |
| **LongMemEval-S (`N = 500`, 50 sessions)** & **LongMemEval-M (500 sessions)** | Multi-session fact updates, temporal reasoning, and abstention across ~115K to ~1.5M tokens | **`87.8%`** (`gpt-6.3-astra` + Cohere), **`85.6%`** (`gpt-6.2-sol` + `$0` local ONNX, `3.51 s` `p50`), **`74.2%`** live tool-gated `gmi()`, and **`70.2%`** on `LongMemEval-M` (vs. `65.7%–72.0%` in Wu et al. `gpt-4o`); on a matched 20-case `gpt-4o-mini` slice, Mastra scored `19/20`, AgentOS and ElizaOS `18/20`, and Mem0 `13/20` |
| **LoCoMo (100 stratified questions, 10 multi-month chats)** | Matched `gpt-4o-2024-08-06` + `text-embedding-3-small` with `$0` external reranker APIs | AgentOS and Mastra `semanticRecall` tied at **`68/100`** (AgentOS loaded all 10 chats in **`21.7 s`** vs. `8.6 min` Mastra), ahead of ElizaOS (`62/100`), `rohitg00/agentmemory` (`60/100`), and Mem0 OSS (`44/100`) |

<details>
<summary>Comparison charts, self-reported leaderboard context, and JSON receipts</summary>

<p align="center">
  <a href="https://github.com/framerslab/agentos-bench">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/framerslab/agentos/master/assets/benchmarks/agentos-flagship-comparison-dark.svg" />
      <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/framerslab/agentos/master/assets/benchmarks/agentos-flagship-comparison-light.svg" />
      <img alt="AgentOS Open Benchmarks overview chart across LongMemEval-S, unseen 20-case recall, and paired createPremiseGuard() pushback." src="https://raw.githubusercontent.com/framerslab/agentos/master/assets/benchmarks/agentos-flagship-comparison.svg" width="100%" />
    </picture>
  </a>
</p>

- **Published LongMemEval-S context:** Seven teams self-report higher `LongMemEval-S` figures under their own reader, prompt, and judge setups (ContextStream `96.8%`, Mastra OM `94.87%` on `gpt-5-mini` / `84.23%` on `gpt-4o`, Hindsight `94.6%`, Mem0 hosted `94.4%`, Supermemory `94.0%`, `rohitg00/agentmemory` `92.6%`, Honcho `90.4%`; EmergenceMem reports `86.0%` and Zep `71.2%`). Under second-judge cross-grading (`claude-sonnet-5-5`), AgentOS `LongMemEval-S` (`N = 500`) scored `82.6%` (`gpt-6.3-astra`) and `79.0%` (`gpt-6.2-sol`).
- **Receipts & guides:** [December 2026 JSON Receipts](https://github.com/framerslab/agentos-bench/blob/master/results/2026-12/README.md) · [GMI vs. `agent()` Study](./docs/evaluation/GMI_VS_AGENT.md) · [Benchmark Docs (`docs.agentos.sh/benchmarks`)](https://docs.agentos.sh/benchmarks) · [PremiseGuard Recipes](./docs/safety/PREMISE_CONTRADICTION_GUARDRAIL.md)

</details>

## Ecosystem & Contributing

- **Packages:** [`@framers/agentos`](https://www.npmjs.com/package/@framers/agentos) · [`@framers/agentos-extensions`](https://www.npmjs.com/package/@framers/agentos-extensions) (`100+` channel, tool & guardrail packs) · [`@framers/agentos-skills`](https://www.npmjs.com/package/@framers/agentos-skills) (`88` curated `SKILL.md` skills) · [`@framers/sql-storage-adapter`](https://www.npmjs.com/package/@framers/sql-storage-adapter) · [`framerslab/agentos-bench`](https://github.com/framerslab/agentos-bench) · [AgentOS Workbench](https://github.com/framerslab/agentos-workbench)
- **Built on AgentOS:** [Wilds.ai](https://wilds.ai) · [Paracosm](https://paracosm.agentos.sh) ([live demo](https://paracosm.agentos.sh/sim)) · [Wunderland](https://wunderland.sh)
- **Contributing:** See [CONTRIBUTING.md](./CONTRIBUTING.md), [Adding a Provider](./docs/contributing/new-provider.md), [Security Policy](./.github/SECURITY.md), [Code of Conduct](./.github/CODE_OF_CONDUCT.md), and [SPONSORS.md](./SPONSORS.md) (`team@frame.dev`). Supported by the [Deepgram Startup Program](https://deepgram.com/startup-program) and [NVIDIA Inception](https://www.nvidia.com/en-us/startups/).

**License:** [Apache 2.0](./LICENSE) · Built by [Frame.dev](https://frame.dev)
