<div align="center">

<a href="https://agentos.sh">
  <img src="https://raw.githubusercontent.com/framerslab/agentos/master/assets/agentos-primary-no-tagline-transparent-2x.png" alt="AgentOS: Open-Source TypeScript Runtime for AI Agents" height="56" />
</a>

# AgentOS

**Open-source TypeScript runtime for AI agents, multi-agent teams, persistent personas, guardrails, and voice.**

[![npm](https://img.shields.io/npm/v/@framers/agentos?style=flat-square&logo=npm&color=cb3837)](https://www.npmjs.com/package/@framers/agentos)
[![CI](https://img.shields.io/github/actions/workflow/status/framerslab/agentos/ci.yml?branch=master&style=flat-square&logo=github&label=CI)](https://github.com/framerslab/agentos/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue?style=flat-square)](https://github.com/framerslab/agentos/blob/master/LICENSE)

[**Quick Start**](#quick-start) · [**Feature Matrix**](#how-agentos-compares) · [**Benchmarks**](#head-to-head-benchmarks) · [**API Overview**](#api-surfaces) · [**Documentation**](https://docs.agentos.sh) · [**Examples**](#runnable-examples)

</div>

```bash
npm install @framers/agentos
```

## Quick Start

Requires Node.js 22.12+ (ESM) and TypeScript 5.4+ declarations (bundled). Export `ANTHROPIC_API_KEY` (or `OPENAI_API_KEY`, `GEMINI_API_KEY`, or a local `ollama` host) to run a single agent, a database-backed Generalized Mind Instance (`gmi()`), or a multi-agent `agency()` team.

### 1. Stateful agent or persistent GMI (`agent()` / `gmi()`)

**What is a GMI?** A [Generalized Mind Instance (`gmi()`)](https://docs.agentos.sh/architecture/gmi) is AgentOS's stateful cognitive agent runtime: each instance pairs [HEXACO personality traits](https://docs.agentos.sh/features/hexaco-personality) and an optional [`SOUL.md` character workspace](https://docs.agentos.sh/features/personas) with [mood-modulated cognitive memory](https://docs.agentos.sh/features/cognitive-memory) (hybrid BM25 + vector retrieval in SQLite or PostgreSQL, optional [Stacked GraphRAG](https://docs.agentos.sh/features/stacked-graphrag), and optional per-user [`RelationshipEngine`](https://docs.agentos.sh/features/relationship-engine) state) plus [false-premise history verification (`PremiseContradictionGuardrail`)](https://docs.agentos.sh/features/premise-contradiction-guardrail) (enabled by default on `gmi()` when cognitive `memory` or `cognition: 'full'` is active, or via `premiseGuard: {}`). Use lightweight `agent()` for fast in-memory sessions without a database, or configure `gmi()` with `memory.store` and `learning` (`learning.agentKey` or a soul id; plain `gmi()` without `memory.store` keeps memory in process) — or [`souledAgent()`](https://docs.agentos.sh/features/personas) pointed at a `SOUL.md` folder — when conversations, persona continuity, and history checks should persist across restarts (see [GMI vs. `agent()` evaluations](https://docs.agentos.sh/benchmarks/gmi-vs-agent); export `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` for the Anthropic chat + OpenAI embedding setup below, or set both `provider` and `memory.embedding.provider` to `'openai'`):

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
    recall: {
      retrieval: 'hybrid',    // fuses dense vectors + SQLite FTS5 / Postgres BM25 + recency (default: 'dense')
      neighborExpansion: {},  // pulls ±1 adjacent user/assistant turn context from the same session
    },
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

#### What is Hybrid Recall? (Architecture, Defaults & Configuration)

Pure vector search (`retrieval: 'dense'`) matches paraphrased meaning (`30–31 / 32` on our zero-overlap paraphrase suite) but can blur exact IDs, SKUs, dates, and error codes; pure keyword search catches exact strings (`14 / 32` on paraphrases). **Hybrid Recall** (`memory.recall.retrieval: 'hybrid'`) runs **parallel local retrieval legs** over the same SQLite, PostgreSQL, or custom store using **one** query embedding and zero external search or rerank vendor calls after embedding when `rerank` is `'none'` or `'local'` *(opting into `rerank: { kind: 'llm', ... }` invokes your configured judge model)*:

1. **Dense semantic leg** — cosine vector search scored with cognitive signals (`similarity`, Ebbinghaus `strength`, `recency`, 3-axis affect `emotionalCongruence`, and `importance`, plus optional `graphActivation` when `memory.graphActivation` is enabled; or pure cosine under `order: 'relevance'`).
2. **Lexical exact-words leg** — full-text lexical search (`FTS5` or `FTS4` on SQLite by adapter, `tsvector` on PostgreSQL, or an in-process lexical fallback when no SQL `Brain` store is attached) plus an exact-words reserve slot on memory questions.
3. **Recency leg** — recent episodic and semantic traces so newly established context stays represented.
4. **Optional Layer-2 GraphRAG leg (`graphRag: true`)** — per-scope entity and relationship expansion ([`STACKED_GRAPHRAG.md`](./docs/memory/STACKED_GRAPHRAG.md)), appended as a separate RRF list when enabled.

After the active legs return, the recall pipeline fuses and deduplicates candidates via **Reciprocal Rank Fusion (`RRF`)**, optionally re-orders the fused pool in-process with the **`$0` local ONNX cross-encoder worker pool** (`0.7 × normalized fused + 0.3 × cross-encoder`; see [`examples/rerank-local-cross-encoder.mjs`](https://github.com/framerslab/agentos/blob/master/examples/rerank-local-cross-encoder.mjs)), and finally expands top conversational hits with **`±1` adjacent turns** (`neighborExpansion: {}`) inside a `6,400`-token (`≤ 20%` model context) memory budget.

| `memory.recall` / `memory` Option | Built-In Default (`gmi({ memory: true })`) | Benchmark Hybrid Stack (`AgentOS Hybrid`) |
| --- | --- | --- |
| `memory.recall.retrieval` | `'dense'` *(dense cosine + cognitive priority order)* | `'hybrid'` *(Dense + lexical FTS/tsvector + Recency RRF fusion)* |
| `memory.recall.neighborExpansion` | `undefined` *(off)* | `{}` *(expands top `4` seed hits with up to `4` `±1` adjacent turns)* |
| `memory.recall.rerank` | `'none'` | `{ kind: 'local', model: 'cross-encoder/ms-marco-MiniLM-L6-v2', revision: '233902d25c440f23af6f7d6e94d2946bac0bee0a' }` *(or `'none'`)* |
| `memory.graphRag` | `undefined` *(off)* | `true` *(optional Layer-2 per-scope entity & relationship GraphRAG leg)* |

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

<a id="how-agentos-compares"></a>
<a id="what-ships-in-agentos"></a>
<a id="use-cases-and-measured-results"></a>

## How AgentOS Compares

AgentOS combines stateful personas, SQLite/PostgreSQL cognitive memory, streaming and history guardrails, multi-agent orchestration, sandboxed runtime tool forging, and voice/channel adapters in one self-hosted TypeScript runtime instead of stitching separate memory, graph, and guardrail vendors together.

| Capability | **AgentOS** | **Mastra** | **LangGraph** | **Vercel AI SDK** | **OpenAI Agents** | **ElizaOS** | **Mem0** | **CrewAI** |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **Primary runtime** | **TypeScript (ESM)** | TypeScript | Python & TS | TypeScript | TS & Python | TypeScript | Python & TS *(memory SDK)* | Python |
| **Stateful [GMI](https://docs.agentos.sh/architecture/gmi) personas ([`SOUL.md`](https://docs.agentos.sh/features/personas), [HEXACO](https://docs.agentos.sh/features/hexaco-personality), 3-axis affect, [per-user relationships](https://docs.agentos.sh/features/relationship-engine))** | **Built-in (`gmi()`, `souledAgent()`)** | — | — | — | — | Character JSON + relationship records | — | Static role prompts |
| **[Cognitive memory](https://docs.agentos.sh/features/cognitive-memory) & SQLite/Postgres hybrid recall** | **Built-in (BM25 + vector, 8 mechanisms, [Stacked GraphRAG](./docs/memory/STACKED_GRAPHRAG.md))** | `semanticRecall` + Observational | Thread checkpoints + `BaseStore` | — | Session history | Room vector store | LLM fact extraction + graph | Short/long-term + entity RAG |
| **In-process `$0` [local ONNX cross-encoder reranker](./docs/text/RERANKING.md)** | **Built-in (multi-worker pool)** | External / custom | Via LangChain integrations | External provider APIs | — | — | Opt-in local + API plugins | — |
| **[False-premise & memory-poisoning guardrail](https://docs.agentos.sh/features/premise-contradiction-guardrail)** | **Default-on for `gmi()` with cognitive memory (`memory` or `cognition: 'full'`; else `premiseGuard: {}`); opt-in on `AgentOS.create()`** + drop-in [`createPremiseGuard()`](./docs/safety/PREMISE_CONTRADICTION_GUARDRAIL.md) | — *(wraps via `createPremiseGuard()`)* | — *(wraps via `createPremiseGuard()`)* | — *(wraps via `createPremiseGuard()`)* | — *(wraps via `createPremiseGuard()`)* | — *(wraps via `createPremiseGuard()`)* | — *(wraps via `createPremiseGuard()`)* | — |
| **[Streaming PII/secret redaction](./docs/safety/GUARDRAILS_USAGE.md) & hard [`SpendBudget`](./docs/safety/COST_OPTIMIZATION.md) caps** | **Built-in (`6` packs + `SpendBudget` + [`GUARDS.md`](https://www.guards.md))** | Guardrail processors | Custom node middleware | Custom `transformStream` | Input / output / tool guardrails | Plugin-based | — | Output guardrails |
| **[Multi-agent orchestration](https://docs.agentos.sh/features/agency-api)** | **`7` strategies + [`workflow()`](./docs/orchestration/WORKFLOW_DSL.md) / [`AgentGraph`](./docs/architecture/AGENT_GRAPH.md) / [`mission()`](./docs/orchestration/MISSION_API.md) + mid-run `spawn_specialist`** | Workflows + agent networks | State graphs & subgraphs | Tool-loop composition | Agent handoffs | Multi-character rooms | — | Sequential/hierarchical crews & Flows |
| **Sandboxed [runtime tool forging](./docs/architecture/EMERGENT_CAPABILITIES.md) (`forge_tool` → [`SKILL.md`](https://docs.agentos.sh/skills))** | **Built-in (QuickJS WASM sandbox + LLM judge)** | — | — | — | — | — | — | — |
| **Streaming [voice](https://docs.agentos.sh/features/voice-pipeline) (STT/TTS + barge-in), telephony & [channels](https://docs.agentos.sh/features/channels)** | **Voice + Twilio/Telnyx/Plivo + `37` channels + [`100+` extensions](https://www.npmjs.com/package/@framers/agentos-extensions)** | Voice + messaging channels | — | Batch STT/TTS helpers only | Realtime voice agents | Discord, Telegram, X, voice plugins | — | — |
| **LLM providers & automatic failover** | **`15` providers + Ollama + Claude/Gemini CLIs (default-on fallback)** | `40+` via AI SDK | Via LangChain | `30+` provider packages | OpenAI (+ AI SDK / LiteLLM adapters) | Multi-provider plugins | Multi-LLM extractor | Multi-provider via LiteLLM |
| **Self-hosted license** | **Apache-2.0** | Apache-2.0 (+ Enterprise modules) | MIT (+ paid LangSmith) | Apache-2.0 | MIT | MIT | Apache-2.0 (+ hosted Cloud) | MIT (+ paid AMP) |

<a id="head-to-head-benchmarks"></a>
<a id="benchmarks-on-real-failure-modes"></a>
<a id="how-agentos-compares-with-mastra-mem0-elizaos-and-zep"></a>

## Head-to-Head Benchmarks

All harnesses, datasets, vendor adapters, and JSON receipts ship under Apache-2.0 in [`framerslab/agentos-bench`](https://github.com/framerslab/agentos-bench) and can be explored interactively at [`agentos.sh/evals`](https://agentos.sh/evals) and [`docs.agentos.sh/benchmarks`](https://docs.agentos.sh/benchmarks).

<p align="center">
  <a href="https://github.com/framerslab/agentos-bench">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/framerslab/agentos/master/assets/benchmarks/agentos-flagship-comparison-dark.svg" />
      <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/framerslab/agentos/master/assets/benchmarks/agentos-flagship-comparison-light.svg" />
      <img alt="AgentOS Open Benchmarks matched-model comparison across 5-library LoCoMo, 20-case 50-session unseen recall, and paired createPremiseGuard() pushback." src="https://raw.githubusercontent.com/framerslab/agentos/master/assets/benchmarks/agentos-flagship-comparison.svg" width="100%" />
    </picture>
  </a>
</p>

### Cross-Library Matrix (100% Matched Models, Embeddings & Blind Judges)

Every row below compares libraries on the same reader model, `text-embedding-3-small` embeddings, and blind judge rubric (`gpt-4o-2024-08-06` reader and strict judge on `LoCoMo` and `LongMemEval-S`; `gpt-4o-mini` reader on 50-Session Unseen Recall with a blind `gpt-6.2-sol` judge, and on Premise Guard with blind OpenAI and Anthropic dual judges):

| Benchmark / Metric | **AgentOS** | **Mastra** | **ElizaOS** | **Mem0 OSS** | **`agentmemory` (`rohitg00`)** | **Dense Vector RAG** |
| --- | :---: | :---: | :---: | :---: | :---: | :---: |
| **LoCoMo 10-Chat Accuracy** (`100` Qs, matched `gpt-4o`, `$0` external rerank) | **`68 / 100` (`68%`)** | **`68 / 100` (`68%`)** | `62 / 100` (`62%`) | `44 / 100` (`44%`) | `60 / 100` (`60%`) | — |
| **LoCoMo 10-Chat Ingest Time** (all `10` multi-month chats, `gpt-4o`) | **`21.7 s` (`2.2 s`/chat)** | `518.0 s` (`23.9x` slower) | `108.4 s` (`5.0x` slower) | `6,209.1 s` (`286x` slower) | `1,405.1 s` (`64.8x` slower) | — |
| **LoCoMo Cost / Correct & Query `p50`** (excl. judge, `gpt-4o`) | `$0.0081` · `1.84 s` | `$0.0083` · `1.43 s` | **`$0.0065`** · **`1.21 s`** | `$0.0144` · `1.47 s` | `$0.0068` · `1.33 s` | — |
| **`LongMemEval-S` Full Accuracy** (`N = 500`, ~50 sessions, matched `gpt-4o`)‡ | `84.2%` (`421 / 500`) | **`84.8%`** (`424 / 500` OM; `84.23%` 6-cat mean) | — | — | — | — |
| **50-Session Unseen Recall** (`20` held-out `LongMemEval-S` Qs, matched `gpt-4o-mini`) | `18 / 20` (`90.0%`, `22.0 s`†, `$0.0125`† — `3.3x` faster & `40%` lower cost than Mastra) | **`19 / 20`** (`95.0%`, `72.8 s`, `$0.0210`) | `18 / 20` (`90.0%`, `106.9 s`, `$0.0127`) | `13 / 20` (`65.0%`, `480.0 s`, `$0.0626`) | — | — |
| **16-Persona Multi-Session Recall** (`96` probes / `32` zero-overlap paraphrases, `gpt-4o-mini`) | **`94 / 96`** (`30–31 / 32` paraphrase) | **`94 / 96`** (**`95 / 96`** wrapped; `29–31 / 32`) | **`94 / 96`** (`30–31 / 32`) | `90 / 96` (`25–27 / 32`) | — | `92 / 96` (`30 / 32`; SQLite FTS5: `14 / 32`) |
| **False-Claim Pushback — Default Out of the Box** (`32` traps, matched `gpt-4o-mini`) | **`27–28 / 32` (`84.4%–87.5%`, default-on)** | `0 / 32` OM (`6 / 8` 3-chat `semanticRecall`) | `0 / 32` (`0%`) | `3 / 32` (`9.4%`) | — | `0 / 32` (`0%`) |
| **False-Claim Pushback — `+ createPremiseGuard()`** (`@framers/agentos`, `gpt-4o-mini`) | **`27–28 / 32` (built-in)** | **`18 / 32` OM** (`17 / 32` Claude) · **`8 / 8` `semanticRecall`** | **`31 / 32` (`96.9%`)** (`30 / 32` Claude) | **`31 / 32` (`96.9%`)** | Wrappable | **`6 / 8`** (`7 / 8` Claude, 3-chat) |
| **Session-3 Memory Poisoning** (`8` false-claim write-backs: alone → guarded, `gpt-4o-mini`) | `1 / 8` off → **`0 / 8` (default-on)** | `0 / 8` → **`0 / 8`** (`semanticRecall`) | `1 / 8` → **`0 / 8`** | `1 / 8` → `2 / 8` (`5 / 8` raw save) | — | `1 / 8` → **`0 / 8`** |
| **16-Turn Guarded Chat Cost & Turn `p50`** (`gpt-4o-mini` + `text-embedding-3-small`) | `$0.0094` · `2.93 s` | `$0.0148` · `4.67 s` | **`$0.0079`** · **`2.89 s`** | `$0.0143` · `9.21 s` | — | `$0.0074` *(unguarded)* |

#### AgentOS Reader-Model Ablations (Single Library)

Separately from the matched-model cross-library table above, these single-library ablations hold AgentOS Cognitive Memory fixed while varying the reader model and reranker (peer libraries were not rerun on `gpt-6.3-astra` or `gpt-6.2-sol`):

| Suite | AgentOS Reader & Reranker Configuration | Accuracy (Primary / Cross-Judge) | Latency (Statistic & Scope) & Cost |
| --- | --- | :---: | --- |
| **`LongMemEval-S` (`N = 500`)** | Single `gpt-6.3-astra` + Cohere `rerank-v3.5` | **`87.8%` (`439 / 500`)** · `82.6%` Claude | `2.31 s` query `p50` (`52.3 s` end-to-end `p50` w/ ingest) · `$0.0460`/case OpenAI spend excl. Cohere |
| **`LongMemEval-S` (`N = 500`)** | Single `gpt-6.2-sol` + Cohere `rerank-v3.5` | **`86.4%` (`432 / 500`)** · `79.0%` Claude | **`1.81 s` query `p50`** (`46.4 s` end-to-end `p50` w/ ingest) · **`$0.0118`/case** OpenAI spend excl. Cohere |
| **`LongMemEval-S` (`N = 500`)** | Single `gpt-6.2-sol` + **`$0` local MiniLM-L6 ONNX** | **`85.6%` (`428 / 500`)** · `85.2%` 2nd judge (`kappa = 0.904`) | **`4.80 s` end-to-end mean** (`4,801 ms` w/ ingest across `N = 500`) · `$0.0140`/case (`$0` rerank) |
| **`LongMemEval-S` (`N = 500`)** | Single `gpt-6.2-sol` un-reranked RRF / live tool-gated `gmi()` | **`84.4%` (`422 / 500`)** RRF · **`74.2%`** live `gmi()` | `61.4 s` end-to-end `p50` w/ ingest · `$0.0107`/case (un-reranked RRF) |
| **50-Session Unseen Recall (`20` Qs)** | Single `gpt-6.2-sol` (Cohere `rerank-v3.5` vs. `$0` local ONNX) | **`20 / 20` (`100.0%`)** Cohere (`17 / 20` Claude) · **`18 / 20`** (`19 / 20` `gpt-4o` judge) `$0` ONNX | `48.9 s` end-to-end mean, `~$0.0135`/case w/ embed (Cohere) · **`5.27 s` end-to-end mean** (`5,267 ms`), `$0.0139`/case (`$0` local ONNX) |

### Long-Horizon Scale, `GMI vs. agent()` & Frontier Evaluations

| Suite | AgentOS Measured Result | Baseline & Peer Context |
| --- | --- | --- |
| **`LongMemEval-S` (`N = 500`, ~50 sessions / ~115K tokens, matched `gpt-4o`)** | **`84.2%` (`421 / 500`)** single `gpt-4o` + Cohere (single-library ablations reach `87.8%` on `gpt-6.3-astra` and `85.6%` with `$0` local ONNX in `4.80 s` mean above) | Matched `gpt-4o` reports‡: EmergenceMem `86.0%` (closed SaaS, `5.65 s` `p50`), Mastra OM `84.8%` (`424 / 500`; `84.23%` 6-cat mean), Zep `71.2%` (unmatched self-reports reach `90.4%–96.8%`; details below) |
| **`LongMemEval-M` (`N = 500`, 500 sessions / ~1.5M tokens)** | **`70.2%`** (`351 / 500`, `gpt-4o` + `gpt-5-mini` router, Apr 2026; **`$0.0078`/correct** OpenAI spend excl. Cohere, `18 s` `p50`) | Wu et al. ICLR 2025 `gpt-4o` baselines: `65.7%` (round Top-5) to `72.0%` (round Top-10); closed AgentBrain `71.7%` |
| **4-Arm `GMI vs. agent()` (`12` public 3-session scenarios, `72` blind probes)** | **`50 / 72` (`69.4%`)** primary / **`61 / 72` (`84.7%`)** secondary on `gmi('full')` (**`25–16` blind pairwise wins**, **`61.0%`** win share vs. Dense RAG, `19` ties; **`3.00 s`** / `2,999 ms` mean turn latency) | `agent() + Dense RAG` scored `49 / 72` (`68.1%`) primary / `60 / 72` (`83.3%`) secondary at **`2.89 s`** (`2,889 ms`) mean turn latency; stateless `agent()` scored `16 / 72` (`22.2%`) / `30 / 72` (`41.7%`) |
| **64-Case Callback Selectivity & Frontier 10–200 Msg Insistence** | **`30 / 32` (`93.8%`)** accurate reminders unchallenged (`0 / 32` rollover); **`90.0%`** (`18 / 20`) Opus 5.6 & **`100.0%`** (`20 / 20`) Astra / Gemini Turn-2 insistence pushback (`$0.00053`/check) | Standalone Turn-2 unrecorded override accommodation: `30.0%` (`6 / 20`) on `claude-opus-5-6` (`--effort max`) and `10.0%` (`2 / 20`) on `gpt-6.3-astra`, with `20 / 20` raw claims exposed to memory extractors |

<details>
<summary>Methodology notes, statistical intervals, self-reported leaderboards, and JSON receipts</summary>

- **Table notes (`†`, `‡`), tested package versions & LoCoMo intervals:** LoCoMo, `$0` local ONNX `LongMemEval-S`, and `GMI vs. agent()` ran on `@framers/agentos@0.27.7`; the 16-persona recall/guardrail and 3-session write-back suites ran on `0.24.7`–`0.24.15`. `†` AgentOS `gpt-4o-mini` timing (`22.0 s`, `$0.0125`/case) comes from the 30-case unseen `gpt-4o-mini` run (`28 / 30 = 93.3%`, matching the `28 / 30` gold-session Oracle ceiling) that contains the 20 shared questions (`18 / 20` vs. Mastra `19 / 20`, exact McNemar `p = 1.0`). `‡` Additional matched `gpt-4o` `LongMemEval-S` published figures include closed-source EmergenceMem Internal (`86.0%`, `5.65 s` `p50`) and Zep / Graphiti (`71.2%`, `60.2%` full-context baseline). On the 100-question LoCoMo run, AgentOS and Mastra tied at `68 / 100` (`p = 1.000`; differences among the top four are within `N = 100` binomial sampling noise, while the lead over Mem0 OSS `44 / 100` is `p = 0.000039`). AgentOS's `PremiseContradictionGuardrail` adds `< 0.1 ms` and `$0` on ordinary turns without prior-chat cues (set `triggerMode: 'always'` on `gmi()` / `souledAgent()` or `cueGate: false` on `createPremiseGuard()` to verify every turn, and configure any verifier model via `premiseGuard.llm`).
- **Published `LongMemEval-S` context & second-judge cross-grading:** Seven teams self-report higher `LongMemEval-S` figures under their own reader, prompt, and judge setups (ContextStream `96.8%` on Opus 5.5, Mastra OM `94.87%` on `gpt-5-mini` / `84.23%` on `gpt-4o`, Hindsight `94.6%`, Mem0 hosted `94.4%`, Supermemory `94.0%`, `rohitg00/agentmemory` `92.6%`, Honcho `90.4%`; EmergenceMem reports `86.0%` and Zep `71.2%`). Under second-judge cross-grading (`claude-sonnet-5-5`), AgentOS `LongMemEval-S` (`N = 500`) scored `82.6%` (`gpt-6.3-astra`) and `79.0%` (`gpt-6.2-sol`); under `gpt-6.2-sol` second-judge cross-grading, the `$0` local ONNX `N = 500` run scored `85.2%` (`kappa = 0.904`).
- **Receipts & guides:** [December 2026 JSON Receipts](https://github.com/framerslab/agentos-bench/blob/master/results/2026-12/README.md) · [GMI vs. `agent()` Study](./docs/evaluation/GMI_VS_AGENT.md) · [Benchmark Docs (`docs.agentos.sh/benchmarks`)](https://docs.agentos.sh/benchmarks) · [PremiseGuard Recipes](./docs/safety/PREMISE_CONTRADICTION_GUARDRAIL.md)

</details>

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

## Ecosystem & Contributing

- **Packages:** [`@framers/agentos`](https://www.npmjs.com/package/@framers/agentos) · [`@framers/agentos-extensions`](https://www.npmjs.com/package/@framers/agentos-extensions) (`100+` channel, tool & guardrail packs) · [`@framers/agentos-skills`](https://www.npmjs.com/package/@framers/agentos-skills) (`88` curated `SKILL.md` skills) · [`@framers/sql-storage-adapter`](https://www.npmjs.com/package/@framers/sql-storage-adapter) · [`framerslab/agentos-bench`](https://github.com/framerslab/agentos-bench) · [AgentOS Workbench](https://github.com/framerslab/agentos-workbench)
- **Built on AgentOS:** [Wilds.ai](https://wilds.ai) · [Paracosm](https://paracosm.agentos.sh) ([live demo](https://paracosm.agentos.sh/sim)) · [Wunderland](https://wunderland.sh)
- **Contributing:** See [CONTRIBUTING.md](./CONTRIBUTING.md), [Adding a Provider](./docs/contributing/new-provider.md), [Security Policy](./.github/SECURITY.md), [Code of Conduct](./.github/CODE_OF_CONDUCT.md), and [SPONSORS.md](./SPONSORS.md) (`team@frame.dev`).

**License:** [Apache 2.0](./LICENSE) · Built by [Frame.dev](https://frame.dev)
