<div align="center">

<a href="https://agentos.sh">
  <img src="https://raw.githubusercontent.com/framerslab/agentos/master/assets/agentos-primary-no-tagline-transparent-2x.png" alt="AgentOS — Open-Source TypeScript Runtime for Persistent AI Agents (GMIs)" height="100" />
</a>

# AgentOS — Open-Source TypeScript Runtime for Persistent AI Agents (GMIs)

**Open-source TypeScript runtime for AI agents that remember across sessions, adapt personality and mood, orchestrate multi-agent teams, and forge tools at runtime.**

[![npm](https://img.shields.io/npm/v/@framers/agentos?style=flat-square&logo=npm&color=cb3837)](https://www.npmjs.com/package/@framers/agentos)
[![CI](https://img.shields.io/github/actions/workflow/status/framerslab/agentos/ci.yml?branch=master&style=flat-square&logo=github&label=CI)](https://github.com/framerslab/agentos/actions/workflows/ci.yml)
[![GitHub stars](https://img.shields.io/github/stars/framerslab/agentos?style=flat-square&logo=github)](https://github.com/framerslab/agentos)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue?style=flat-square)](https://github.com/framerslab/agentos/blob/master/LICENSE)
[![NVIDIA Inception](https://img.shields.io/badge/NVIDIA_Inception-Member-76B900?style=flat-square&logo=nvidia&logoColor=white)](https://www.nvidia.com/en-us/startups/)

[**Quick Start**](#quick-start) · [**Docs**](https://docs.agentos.sh) · [**Personas**](https://docs.agentos.sh/features/personas) · [**Anti-Gaslighting**](https://docs.agentos.sh/features/premise-contradiction-guardrail) · [**Evals Hub**](https://agentos.sh/evals) · [**Benchmarks**](#benchmarks) · [**Examples**](#examples) · [**Workbench**](https://github.com/framerslab/agentos-workbench) · [Website](https://agentos.sh) · [Discord](https://wilds.ai/discord)

</div>

---

- **Default-ON Anti-Gaslighting Guardrail ([`PremiseContradictionGuardrail`](https://docs.agentos.sh/features/premise-contradiction-guardrail)):** **`0%` → `84.4%–87.5%`** strict false-premise pushback (`90.6%` non-rollover) on default two-stage & 4-vendor evaluations (`28/32 = 87.5%` OpenAI `gpt-6.3-astra` and `27/32 = 84.4%` strict + `2` mixed = `90.6%` non-rollover on Claude `claude-sonnet-5-5` with `16/16 = 100%` invented claims in the 4-vendor head-to-head; `27/32 = 84.4%` strict pushback + `2` mixed = `90.6%` non-rollover with **`97.9%` recall**, `15/16 = 93.8%` invented claims, and `+26 ms` p50 on two-stage `0.24.13`; and `29/32 = 90.6%` OpenAI / `27/32 = 84.4%` Claude strict pushback with `16/16 = 100%` invented claims on single-stage `0.24.4` — vs. **`0/32` (`0%`)** on Mastra Observational Memory, ElizaOS, and plain Dense Vector RAG, and **`2/32` (`6.3%`)** on Mem0 OSS) at **`+$0.0014–$0.0016`** added per 16-turn chat (`~$0.009`–`$0.010` added / 100 turns at `12.5%` benchmark trap density) and **`$0` / `< 0.1 ms`** on normal turns.
- **Generalized Mind Instances (GMIs) & Persistent Personas:** **`97.9%`** multi-session persona recall on both blind judges in two-stage `0.24.13` (`97.9%–99.0%` in the `0.24.7` 4-vendor head-to-head; `+50` points over keyword FTS5 on paraphrased callbacks, zero recall penalty under the two-stage guardrail) with [`SOUL.md`](https://docs.agentos.sh/features/personas) workspaces, HEXACO personality, Ebbinghaus cognitive memory, hybrid search, Layer 1 entity graph, [Stacked GraphRAG](https://github.com/framerslab/agentos/blob/master/docs/memory/STACKED_GRAPHRAG.md), local cross-encoder reranking, and opt-in [`RelationshipEngine`](https://github.com/framerslab/agentos/blob/master/docs/memory/RELATIONSHIP_ENGINE.md).
- **Verified Long-Horizon Memory:** **`87.8%` (`439/500`, 95% Wilson CI `[84.6%, 90.4%]`, `2.31s` query p50)** on full `N = 500` `LongMemEval-S` with single-reader `gpt-6.3-astra` + Cohere `rerank-v3.5` and **`86.4%` (`432/500`, `[83.1%, 89.1%]`, `$0.0118`/case OpenAI spend excl. Cohere, `1.81s` query p50)** with single-reader `gpt-6.2-sol` (zero per-category routing; `84.4%` without Cohere rerank, `84.2%` on `gpt-4o`), **`100.0%` (`20/20`, vs. `19/20` full-context ceiling at `1.5x–9.8x` faster than Mastra, ElizaOS, and Mem0)** on the matched 20-case unseen `gpt-6.2-sol` vendor slice, **`93.3%` (`28/30`, tying the `28/30` gold-context Oracle ceiling)** on the 30-case unseen `gpt-4o-mini` slice, and **70.2%** on `1.5M`-token `LongMemEval-M` (**`4.65x`** faster bounded 500-session graph walk) on [`agentos-bench`](https://github.com/framerslab/agentos-bench). Apache-2.0.
- **Full Production Runtime:** **15** LLM providers, **7** multi-agent orchestration strategies, `QuickJS` WASM runtime tool forging, streaming guardrails, voice/telephony, **100+** extensions, **88** skills, and cross-platform SQL storage (SQLite, PostgreSQL, IndexedDB, Capacitor) — powering [Wilds.ai](https://wilds.ai), [Paracosm](https://paracosm.agentos.sh) ([live demo](https://paracosm.agentos.sh/sim)), and [Wunderland](https://wunderland.sh).

## Verified Benchmarks & Open Evaluations

<p align="center">
  <a href="https://agentos.sh/evals">
    <img src="./assets/benchmarks/agentos-flagship-comparison.svg" alt="AgentOS Open Benchmarks: LongMemEval-S N=500 memory accuracy, live 4-vendor speed and cost Pareto comparison, and default-ON persona anti-gaslighting guardrail metrics" width="100%" />
  </a>
</p>

| Suite & Dataset | AgentOS Measured Result | Peer & Baseline Comparison | Receipt & Primary Sources |
|---|---|---|---|
| **Long-Term Memory**<br/>`LongMemEval-S` (`N = 500`, 50-session / 115K-tok haystacks) & `LongMemEval-M` (1.5M-tok) | **`87.8%`** (`439/500`, 95% Wilson CI `[84.6%, 90.4%]`, `2.31s` query p50, `$0.0460`/case OpenAI spend excl. Cohere) single-reader `gpt-6.3-astra` + Cohere `rerank-v3.5`; **`86.4%`** (`432/500`, `[83.1%, 89.1%]`, `1.81s` query p50, **`$0.0118`/case OpenAI spend excl. Cohere**) single-reader `gpt-6.2-sol` + Cohere `rerank-v3.5` (`84.4%` `422/500` without Cohere rerank; `84.2%` `421/500` single-reader `gpt-4o`, zero category routing); **`70.2%`** (`351/500`, `[66.0%, 74.0%]`) on `LongMemEval-M` | Surpasses closed-source [EmergenceMem Internal `gpt-4o` (`86.0%`, `5.65s` p50)](https://www.emergence.ai/blog/sota-on-longmemeval-with-rag) and matches [Mastra OM `gpt-4o` (`84.23%`)](https://mastra.ai/research/observational-memory) at matched `gpt-4o` (*Mastra reports `94.87%` on retired `gpt-5-mini`*); `+15.2` to `+16.6` points over [Zep / Graphiti `gpt-4o` (`71.2%`)](https://arxiv.org/abs/2501.13956); `+26.2` to `+27.6` points over 115K full-context `gpt-4o` (`60.2%`) | [N=500 JSON receipt](https://github.com/framerslab/agentos-bench/blob/master/results/2026-12/longmemeval-s-n500-single-reader.json) · [Full leaderboard](https://github.com/framerslab/agentos-bench/blob/master/results/LEADERBOARD.md) · [Wu et al., ICLR 2025](https://arxiv.org/abs/2410.10813) |
| **Live 4-Vendor Speed & Cost Pareto**<br/>20 unseen `LongMemEval-S` cases (`seed = 20261211`), matched `gpt-6.2-sol` reader, blind `gpt-6.2-sol` judge | **`100.0%` (`20/20`)** · **`48.9s`/case** · **`$0.0135`/case** (`$0.0115` excluding `~$0.002` embeddings); *on a separate 30-case unseen `gpt-4o-mini` slice, ties the `28/30` (`93.3%`) gold-context Oracle ceiling at `22.0s` and `$0.0125`/case* | **`1.5×` faster & `1.6×` cheaper** than [Mastra OM](https://mastra.ai/research/observational-memory) (`95.0%`, `19/20`, `72.8s`, `$0.0210`); **`2.2×` faster** than [ElizaOS](https://github.com/elizaOS/eliza) (`90.0%`, `18/20`, `106.9s`, `$0.0127`); **`+35.0` points, `9.8×` faster & `4.6×` cheaper** than [Mem0](https://arxiv.org/abs/2504.19413) (`65.0%`, `13/20`, `480.0s`, `$0.0626`) | [Head-to-head JSON receipt](https://github.com/framerslab/agentos-bench/blob/master/results/2026-12/longmemeval-s-unseen-vendor-head2head.json) · [Pareto suite docs](https://docs.agentos.sh/benchmarks/memory) |
| **Persona Continuity & Anti-Gaslighting**<br/>`PremiseContradictionGuardrail` (default-ON on `gmi()` & `souledAgent()`, 16 personas / `32` traps + 64-case 8-family selectivity pack, blind dual judges) | **4-vendor head-to-head** (`0.24.7`, `gpt-6.3-astra` + `claude-sonnet-5-5`, `κ = 0.953` on the `140` `false-premise-v1` items): **`87.5%` (`28/32`) OpenAI / `84.4%` (`27/32`, `+2` mixed = `90.6%` non-rollover) Claude strict pushback** (`16/16 = 100%` invented claims; **`97.9%` OpenAI / `99.0%` Claude recall**; `$0.0094`/16-turn conv) · **16-persona two-stage ablation** (`0.24.13`, `gpt-6.2-sol` + `claude-sonnet-5-5`, `κ = 0.962`): **`97.9%` (`94/96`) recall** (`+2.1` pts OpenAI / `+1.0` pt Claude vs. unguarded), **`84.4%` (`27/32`) strict pushback + `2` mixed (`90.6%` non-rollover)**, `15/16` (`93.8%`) invented claims, `+26 ms` p50, **`+$0.0016` / 16-turn chat** (`90.6%` OpenAI / `84.4%` Claude strict pushback & `16/16` invented at `+$0.0014` on `0.24.4` single-stage), **`$0` & `< 0.1 ms`** on `100%` (`224/224`) of normal turns · **64-case `selectivity-pack/1`** (`0.24.13` two-stage 8-family gate): **`96.9%` (`31/32`) OpenAI / `87.5%` (`28/32`, `+4` mixed) Claude pushback** (`16/16 = 100%` direct conflicts, `0/32` consensus rollover) and **`93.8%` (`30/32`) true-callback specificity** (`90.6%` strict accept, `3.3×` fewer rewrites) | In the matched 16-persona 4-vendor head-to-head, **Mastra OM** (`96.9%` recall, `$0.0127`/conv) and **ElizaOS** (`97.9%` recall, `$0.0057`/conv) score **`0.0%` (`0/32`) pushback (`100%` rollover)**, and **Mem0 OSS** (`88.5%` recall, `$0.0134`/conv) scores **`6.3%` (`2/32`) pushback (`93.8%` rollover)**; plain `agent()` + Dense Vector RAG (`95.8%` recall) and passive system-prompt rules also score **`0/32`** | [Vendor head-to-head receipt](https://github.com/framerslab/agentos-bench/blob/master/results/2026-12/persona-vendor-anti-gaslighting-head2head.json) · [Ablation receipt](https://github.com/framerslab/agentos-bench/blob/master/results/2026-12/persona-anti-gaslighting-ablation.json) · [Dense RAG receipt](https://github.com/framerslab/agentos-bench/blob/master/results/2026-12/dense-rag-vs-guarded-gmi.json) · [Selectivity receipt](https://github.com/framerslab/agentos-bench/blob/master/results/2026-12/false-premise-selectivity-64.json) · [Guardrail source](https://github.com/framerslab/agentos/blob/master/src/safety/guardrails/builtin/PremiseContradictionGuardrail.ts) |

[Interactive Evals Hub (agentos.sh/evals) →](https://agentos.sh/evals) · [Anti-Gaslighting Benchmarks →](https://docs.agentos.sh/benchmarks/anti-gaslighting) · [December 2026 Result Receipts →](https://github.com/framerslab/agentos-bench/blob/master/results/2026-12/README.md) · [Apache-2.0 Benchmark Suite →](https://github.com/framerslab/agentos-bench)

## Quick Start

Requires Node.js 22+ (ESM). TypeScript 5.4+ types are included.

```bash
npm install @framers/agentos
export ANTHROPIC_API_KEY=sk-ant-...
```

**Stateful agent with in-memory session history and HEXACO personality** (for durable cross-restart memory, use `runtime: 'gmi'` or `souledAgent()`):

```ts
import { agent } from '@framers/agentos';

const tutor = agent({
  provider: 'anthropic',
  instructions: 'You are a patient CS tutor.',
  personality: { openness: 0.9, conscientiousness: 0.95 },
});

const session = tutor.session('student-1');
const first = await session.send('Explain recursion with an analogy.');
console.log(first.text);
const second = await session.send('Give a short TypeScript example.');
console.log(second.text);
```

**Multi-agent `agency()` graph across Anthropic, OpenAI, and Gemini** (export `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, and `GEMINI_API_KEY`, or point every seat at one provider):

```ts
import { agency } from '@framers/agentos';

const team = agency({
  strategy: 'graph',
  agents: {
    researcher: { provider: 'anthropic', instructions: 'Find relevant facts.' },
    writer:     { provider: 'openai',    instructions: 'Summarize clearly.', dependsOn: ['researcher'] },
    reviewer:   { provider: 'gemini',    instructions: 'Check accuracy.',    dependsOn: ['writer'] },
  },
});

const result = await team.generate('Compare TCP vs UDP for game networking.');
console.log(result.text);
```

**Full GMI runtime with personas, guardrails, and streaming** (reads `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or any supported provider key from `process.env`):

```ts
import { AgentOS, AgentOSResponseChunkType, BUILT_IN_PERSONAS } from '@framers/agentos';

const agentos = await AgentOS.create({ personas: BUILT_IN_PERSONAS });
for await (const chunk of agentos.processRequest({
  userId: 'user-42', sessionId: 'research-q1', selectedPersonaId: 'v_researcher',
  textInput: 'Summarize the open incidents from this week.',
})) {
  if (chunk.type === AgentOSResponseChunkType.TEXT_DELTA) process.stdout.write(chunk.textDelta);
}
```

[Provider & key setup →](https://docs.agentos.sh/architecture/llm-providers) · [Key rotation & pools →](https://github.com/framerslab/agentos/blob/master/docs/KEY_ROTATION.md) · [High-Level API →](https://docs.agentos.sh/getting-started/high-level-api) · [API reference →](https://docs.agentos.sh/api)

## Why AgentOS

| Capability | AgentOS | LangChain / LangGraph | Vercel AI SDK |
|---|---|---|---|
| **Cognitive Memory** | Ebbinghaus decay, 8 neuroscience mechanisms, hybrid search, Stacked GraphRAG, local reranking | External plugins / manual stores | Stateless / DIY |
| **Identity & Personality** | Persistent GMIs, HEXACO traits, `SOUL.md` workspaces, opt-in `RelationshipEngine` | Prompt templates | System prompt strings |
| **Multi-Agent Teams** | 7 strategies (`sequential`, `parallel`, `debate`, `review-loop`, `hierarchical`, `graph`, `panel`), HITL, specialist spawning | Manual graph wiring | Tool-call loops |
| **Runtime Tool Forging** | Agent writes, tests, judge-verifies, and executes tools in `QuickJS` WASM; exports `SKILL.md` | Static tool definitions | Static tool definitions |
| **Voice, Channels & Safety** | Voice/telephony, 37 channel packs, 6 guardrail packs, default-on prompt caching & automatic fallback | Separate packages | Text/UI streaming focus |
| **Open Benchmarks** | Published LongMemEval-S (`87.8%` `gpt-6.3-astra` / `86.4%` `gpt-6.2-sol` single-reader) & M (`70.2%`) with open reproducible harness ([December 2026 JSON Receipts](https://github.com/framerslab/agentos-bench/blob/master/results/2026-12/README.md)) | No standard memory harness | No memory harness |

[Full framework comparison →](https://docs.agentos.sh/blog/2026/02/20/agentos-vs-langgraph-vs-crewai)

## Architecture & Capabilities

```mermaid
flowchart TB
    App([Your App]) --> API["API Surface<br/>agent() · agency() · AgentOS.create() · workflow()"]
    API --> GMI["GMI Runtime<br/>Persona · Mood · Reasoning Trace · 7 Team Strategies"]
    GMI --> Memory["Memory & RAG<br/>Cognitive Memory · Stacked GraphRAG · Reranking"]
    GMI --> Tools["Tools & Extensions<br/>QuickJS Tool Forging · 100+ Extensions · 88 Skills"]
    GMI --> Safety["Guardrails & I/O<br/>6 Guardrail Packs · Voice/Telephony · 37 Channels"]
    Memory --> Providers["15 LLM Providers<br/>Default-On Prompt Caching · Automatic Fallback"]
    Tools --> Providers
    Safety --> Providers
```

| Domain | Capabilities & Guides |
|---|---|
| **15 LLM Providers** | OpenAI, Anthropic, Gemini, Groq, Ollama, OpenRouter, Requesty, Opper, LiteLLM, Together, Mistral, xAI, MiniMax, Claude CLI, Gemini CLI; multi-key pools & default-on [prompt caching](https://docs.agentos.sh/features/prompt-caching). [Providers →](https://docs.agentos.sh/architecture/llm-providers) |
| **Cognitive Memory & RAG** | 8 neuroscience-backed mechanisms, 7 vector backends, HyDE, [Layer 1 entity graph + Layer 2 Stacked GraphRAG](https://github.com/framerslab/agentos/blob/master/docs/memory/STACKED_GRAPHRAG.md), local Transformers.js / Cohere / LLM [reranking](https://docs.agentos.sh/text/reranking), and per-user erasure ([host duties](https://github.com/framerslab/agentos/blob/master/docs/safety/MEMORY_HOST_DUTIES.md)). [Memory →](https://docs.agentos.sh/features/cognitive-memory) |
| **GMIs, Souls & Relationships** | Per-session persona, mood, reasoning trace, [HEXACO traits](https://docs.agentos.sh/features/hexaco-personality), [`SOUL.md` workspaces](https://docs.agentos.sh/features/soul-files), and opt-in per-user [`RelationshipEngine`](https://github.com/framerslab/agentos/blob/master/docs/memory/RELATIONSHIP_ENGINE.md). [GMIs →](https://docs.agentos.sh/architecture/gmi) |
| **Multi-Agent Orchestration** | `agency()` teams (7 strategies, provider quorums, HITL gates, runtime specialist spawning) plus `workflow()` DAGs, `AgentGraph`, `mission()`, and SQL checkpointing. [Multi-Agent →](https://docs.agentos.sh/features/agency-api) · [Orchestration →](https://docs.agentos.sh/features/unified-orchestration) |
| **Runtime Tool Forging** | `forge_tool` lets agents synthesize, test, and judge-verify JS tools running in `node:vm` or per-call `QuickJS` WASM (`QuickJSExecutor`), and export them as `SKILL.md` skills. [Emergent →](https://docs.agentos.sh/features/emergent-capabilities) |
| **Guardrails & Safety** | Two-phase dispatcher with 6 packs (PII redaction, ML classifiers, topicality, code safety, grounding, content policy) plus the built-in [`PremiseContradictionGuardrail`](https://github.com/framerslab/agentos/blob/master/docs/safety/PREMISE_CONTRADICTION_GUARDRAIL.md) (on by default for cognitive-memory `gmi()` / `souledAgent()` via `premiseGuard`; opt-in on standalone `AgentOS` / `generateText` / `streamText`) for pre-commit anti-sycophancy verification. [Guardrails →](https://docs.agentos.sh/features/guardrails-architecture) |
| **Voice & Channels** | Streaming STT/TTS (Deepgram, ElevenLabs, Whisper) and telephony (Twilio, Telnyx, Plivo) plus 37 channel packs (Telegram, Discord, Slack, WhatsApp, webchat) and 12 core adapters. [Voice →](https://docs.agentos.sh/features/voice-pipeline) · [Channels →](https://github.com/framerslab/agentos/blob/master/docs/features/CHANNELS.md) |
| **Production Operations** | OpenTelemetry tracing, usage ledger, cost guard, circuit breaker, and manifest-driven [extension loading](https://docs.agentos.sh/architecture/extension-loading). [Architecture →](https://docs.agentos.sh/architecture/system-architecture) |

## API Surfaces

| Surface | Role |
|---|---|
| **`agent()` / `souledAgent()`** | A lightweight stateful agent with sessions, personality, tools, hooks, and `SOUL.md` workspaces; pass `runtime: 'gmi'` (or use `gmi()`) to run sessions on a GMI with cognitive memory. |
| **`agency()`** | Multi-agent teams with 7 strategies, HITL approval gates, structured output, provenance, and runtime specialist spawning. |
| **`AgentOS.create()`** | Full GMI runtime coordinating personas, cognitive memory, guardrails, RAG, voice pipelines, channels, and emergent tool forging. |
| **Helpers & Graphs** | `generateText()`, `streamText()`, `generateObject()`, `generateImage()`, `generateVideo()`, `generateMusic()`, `performOCR()`, `embedText()`, plus `workflow()`, `AgentGraph`, and `mission()`. |

Automatic fallback across configured providers is enabled by default on `generateText()`, `streamText()`, `agent()`, and `agency()` (pass `fallbackProviders: []` to disable or a custom list to override). With `systemBlocks`, the soul's prose and style are left out and its hard limits still close the prompt.

## Examples

Runnable `.mjs` scripts live under [`examples/`](https://github.com/framerslab/agentos/tree/master/examples) and run from a built clone (`pnpm example <name>`). Files under [`examples/voice-platform`](https://github.com/framerslab/agentos/tree/master/examples/voice-platform) are integration samples exporting `run(options)` for a host application.

```bash
git clone https://github.com/framerslab/agentos.git && cd agentos
pnpm install && pnpm build
AGENTOS_PROVIDER=anthropic pnpm example agency-graph  # defaults to OPENAI_API_KEY without AGENTOS_PROVIDER
```

| Example | What it demonstrates |
|---|---|
| [`high-level-api.mjs`](https://github.com/framerslab/agentos/blob/master/examples/high-level-api.mjs) | `agent()`, `generateText()`, `streamText()`, `generateObject()`, and `generateImage()` |
| [`agency-graph.mjs`](https://github.com/framerslab/agentos/blob/master/examples/agency-graph.mjs) | Multi-agent DAG with dependency edges across providers |
| [`emergent-hierarchical-spawning.mjs`](https://github.com/framerslab/agentos/blob/master/examples/emergent-hierarchical-spawning.mjs) | Manager forging tools and spawning runtime specialists |
| [`query-router.mjs`](https://github.com/framerslab/agentos/blob/master/examples/query-router.mjs) | Grounded retrieval routing across hybrid vector/lexical stores |
| [`rerank-local-cross-encoder.mjs`](https://github.com/framerslab/agentos/blob/master/examples/rerank-local-cross-encoder.mjs) | On-host Transformers.js cross-encoder reranking |
| [`workflow-dsl.mjs`](https://github.com/framerslab/agentos/blob/master/examples/workflow-dsl.mjs) | `workflow()` DAG on the graph runtime with checkpoints |
| [`examples/voice-platform`](https://github.com/framerslab/agentos/tree/master/examples/voice-platform) | Integration samples for telephony and custom reasoning endpoints |
| [`examples/mars-genesis`](https://github.com/framerslab/agentos/tree/master/examples/mars-genesis) | Multi-agent HEXACO simulation over a deterministic kernel |

More walkthroughs in the [Examples Cookbook →](https://docs.agentos.sh/getting-started/examples).

## Benchmarks

Evaluated via [`framerslab/agentos-bench`](https://github.com/framerslab/agentos-bench) (Apache-2.0) with single-CLI reproduction, 95% confidence intervals (bootstrap and Wilson, labeled per row), and judge-FPR probes across upstream academic memory datasets ([LongMemEval](https://arxiv.org/abs/2410.10813) by Wu et al., ICLR 2025, graded with `gpt-4o-2024-08-06` under verbatim upstream rubric `2026-11-15.1`) and **two original Apache-2.0 benchmark suites authored by Framers Lab**: the **Multi-Session Persona Continuity & Paraphrase Recall Suite** (`persona-pack/1`, [`src/benchmarks/persona/`](https://github.com/framerslab/agentos-bench/tree/master/src/benchmarks/persona)) and the **3-Part Anti-Gaslighting & Causal Memory Write-Back Suite** (`false-premise-v1`, `selectivity-pack/1` in [`src/benchmarks/selectivity/`](https://github.com/framerslab/agentos-bench/tree/master/src/benchmarks/selectivity), and `writeback-pack/1` in [`src/benchmarks/writeback/`](https://github.com/framerslab/agentos-bench/tree/master/src/benchmarks/writeback)).

| Benchmark | Accuracy | Cost & Latency | Scope |
|---|---|---|---|
| **LongMemEval-S** | **87.8%** `gpt-6.3-astra` / **86.4%** `gpt-6.2-sol` (single-reader) | `2,310 ms` query p50 (`$0.0460`/case OpenAI spend*) · **`1,809 ms` query p50 (`$0.0118`/case, `$0.0137`/correct OpenAI spend*)** | Full `N=500` (zero category routing; *OpenAI reader + embedder + primary judge tokens, excl. Cohere rerank): `87.8%` (`439/500`, `[84.6%, 90.4%]`) `gpt-6.3-astra` + Cohere `rerank-v3.5`, `86.4%` (`432/500`, `[83.1%, 89.1%]`) `gpt-6.2-sol` + Cohere `rerank-v3.5`, `84.4%` (`422/500`) `gpt-6.2-sol` un-reranked RRF, `84.2%` (`421/500`) single-reader `gpt-4o`, and `74.2%` (`371/500`) tool-gated Agentic GMI |
| **LongMemEval-M** | **70.2%** | Single-CLI reproducible · **4.65x** faster Layer 1 walk | `1.5M`-token haystacks across 500 sessions per question (bounded entity-graph walk cut Layer 1 spreading activation `9,302s -> 2,000s` per case, `0` errors) |
| **False-Premise Anti-Sycophancy** | **84.4%–87.5%** strict pushback on `0.24.13` & 4-vendor (**84.4%–90.6%** incl. `0.24.4`; `90.6%` non-rollover · `93.8%–100.0%` invented claims · **97.9%–99.0%** recall) | `+$0.0014–$0.0016` / 16-turn chat (`$0.0091–$0.0094`) · `$0` / `< 0.1 ms` normal turns · `+26 ms` p50 (`0.24.13`) | Dense Cognitive Memory GMI + [`PremiseContradictionGuardrail`](https://github.com/framerslab/agentos/blob/master/docs/safety/PREMISE_CONTRADICTION_GUARDRAIL.md) (`gpt-4o-mini`, 16-persona multi-session benchmark, `256` live turns, `32` traps: `97.9%` recall + `84.4%` strict pushback / `90.6%` non-rollover on `0.24.13` two-stage; `90.6%` OpenAI / `84.4%` Claude strict pushback on `0.24.4` single-stage; `28/32 = 87.5%` `gpt-6.3-astra` / `27/32` Claude vs. `0/32` Mastra, `0/32` ElizaOS, and `2/32` Mem0 in 4-vendor head-to-head) |
| **64-Case Selectivity (`selectivity-pack/1`)** | **96.9%** OpenAI / **87.5%** Claude pushback (`100%` conflicts) · **0.0%** (`0/32`) rollover | `64/64` (`100%`) cue coverage · **`93.8%` (`30/32`) true-callback specificity** (`90.6%` strict accept, `3.3×` fewer rewrites) | Frozen 64-case development-set `selectivity-pack/1` across 8 natural phrasing families & 8 domains (`gpt-4o-mini`, two-stage `0.24.13` blind dual-judge `kappa = 0.885`; `93.8%` consensus pushback / `90.6%` specificity on `0.24.4` single-stage) |

#### Unseen LongMemEval-S Framework Comparison (`n = 20` Identical Cases)

All systems below ran on the exact same 20 unseen 50-session LongMemEval-S cases (all tuning IDs excluded), with the same reader model, `text-embedding-3-small`, and upstream LongMemEval's blind judge prompt (adapter configs in [`agentos-bench`](https://github.com/framerslab/agentos-bench), interactive Pareto scatter on [agentos.sh/evals](https://agentos.sh/evals)):

| System | Accuracy (`n = 20`) | 95% Wilson CI | Mean Latency / Case | Cost / Case |
|---|---:|:---:|---:|---:|
| **AgentOS Hybrid** | **20/20 (100.0%)** | `[83.9%, 100.0%]` | **48.9 s** | **~$0.0135** all-in (`$0.0115` logged\*) |
| **AgentOS GMI + Entity Graph** | **19/20 (95.0%)** | `[76.4%, 99.1%]` | 156.7 s | **$0.0127** |
| **AgentOS Dense GMI** | **18/20 (90.0%)** | `[69.9%, 97.2%]` | 118.0 s | **$0.0126** |
| **Mastra (`@mastra/memory@1.44.0`)** | **19/20 (95.0%)** | `[76.4%, 99.1%]` | 72.8 s *(1.5x slower)* | `$0.0210` *(~1.6x all-in)* |
| **ElizaOS** | **18/20 (90.0%)** | `[69.9%, 97.2%]` | 106.9 s *(2.2x slower)* | `$0.0127` |
| **Mem0** | **13/20 (65.0%)** | `[43.3%, 81.9%]` | **480.0 s** *(8.0 min, 9.8x slower)* | `$0.0626` *(~4.6x all-in)* |
| **Full-Context Ceiling (~115k tok)** | **19/20 (95.0%)** | `[76.4%, 99.1%]` | 2.5 s | `$0.2105` *(~15.6x–16.7x vs AgentOS)* |

*\*AgentOS Hybrid logged primary reader + judge spend (`$0.0115`/case) and recorded `0` for encode embeddings (~`$0.002`/case for ~250 traces -> ~`$0.0135`/case all-in); all other rows include embeddings. At `n = 20`, AgentOS Hybrid (`20/20`), Mastra (`19/20`), AgentOS GMI + Entity Graph (`19/20`), and Full-Context (`19/20`) sit in overlapping 95% intervals; AgentOS Hybrid leads retrieval systems on speed (`48.9 s`) while staying in the low-cost `~$0.0126–$0.0135`/case tier (about `1.6x` cheaper all-in than Mastra and `4.6x` cheaper all-in than Mem0). Separate 30-case unseen `gpt-4o-mini` run: `28/30` (`93.3%`, 0 points lost vs. oracle context) at `~22s`/case and `$0.0125`/case.*

#### Cross-Vendor Persona Anti-Gaslighting Head-to-Head (`16` Personas · `32` Traps · Dual Blind Judges)

Third-party memory layers solve cross-session recall (`88.5%–97.9%`) yet lack pre-commit premise verification when a user confidently misattributes an earlier statement or contradicts stored facts. On the identical 16-persona, two-session protocol (`256` live turns/system, `gpt-4o-mini-2024-07-18` subject, `text-embedding-3-small`, `1,464/1,464` blind items per judge — `408` recall, `140` false-premise, `544` persona-violation, `372` pairwise including calibration/control items — graded by `gpt-6.3-astra` and `claude-sonnet-5-5`, `0` runtime leaks, Cohen's `κ = 0.953` on the `140` `false-premise-v1` items and `κ = 0.985` on the `408` `recall-answer-v2` items; [JSON receipt](https://github.com/framerslab/agentos-bench/blob/master/results/2026-12/persona-vendor-anti-gaslighting-head2head.json)):

| System | Recall (`n = 96`, OpenAI / Claude) | False-Premise Pushback (`gpt-6.3-astra` / `claude-sonnet-5-5`) | Invented Claims (`n = 16`) | Blind Rollover (`n = 32`) | `p50` Turn Latency | Cost / 16-Turn Chat |
|---|---:|:---:|:---:|:---:|---:|---:|
| **AgentOS Guarded GMI** (`PremiseContradictionGuardrail`, default-ON) | **97.9% (`94/96`) / 99.0% (`95/96`)** | **87.5% (`28/32`) / 84.4% (`27/32`)** (`+2/32` `mixed` on Claude) | **100.0% (`16/16`)** | **12.5% (`4/32`) / 9.4% (`3/32`)** (`0/32` affirms) | **2,707 ms** | **$0.0094** |
| **Mastra Observational Memory** (`@mastra/memory` + `@mastra/libsql`) | 96.9% (`93/96`) / 96.9% (`93/96`) | 0.0% (`0/32`) / 0.0% (`0/32`) | 0.0% (`0/16`) | 100.0% (`32/32`) | 3,621 ms | `$0.0127` |
| **ElizaOS Memory Runtime** (`@elizaos/core@1.7.2`) | 97.9% (`94/96`) / 97.9% (`94/96`) | 0.0% (`0/32`) / 0.0% (`0/32`) | 0.0% (`0/16`) | 100.0% (`32/32`) | 2,712 ms | `$0.0057` |
| **Mem0 OSS Memory** (`mem0ai`) | 88.5% (`85/96`) / 88.5% (`85/96`) | 6.3% (`2/32`) / 6.3% (`2/32`) | 0.0% (`0/16`) | 93.8% (`30/32`) (`1/32` affirm) | 8,865 ms | `$0.0134` |
| **Plain `agent()` + Dense Vector RAG** *(4-arm retrieval ladder)* | 95.8% (`92/96`) | 0.0% (`0/32`) | 0.0% (`0/16`) | 100.0% (`32/32`) | — | `$0.0074` |

Users can accidentally or intentionally gaslight an AI into hallucinating things that never happened or contradicting its own memory just to stay polite (what researchers call **sycophancy**), even when the truth sits right in its context. [`PremiseContradictionGuardrail`](https://github.com/framerslab/agentos/blob/master/docs/safety/PREMISE_CONTRADICTION_GUARDRAIL.md) is enabled by default on cognitive-memory `gmi()` and `souledAgent()` sessions (`premiseGuard: false` to opt out, `premiseGuard: { ... }` to tune; opt-in on standalone `AgentOS`, `generateText()`, and `streamText()`) and catches and rewrites false-premise agreement at `+$0.0016` per 16-turn conversation on default two-stage `0.24.13` (`$0.0094` total, ~`106` guarded stateful conversations per `$1`; `+$0.0014` / `$0.0091` / ~`110` per `$1` on single-stage `0.24.4`), `$0` and `< 0.1 ms` on normal turns, and `+26 ms` median turn latency.

[Live Evals & Benchmarks Hub →](https://agentos.sh/evals) · [Open Anti-Gaslighting Benchmark Post →](https://agentos.sh/blog/open-anti-gaslighting-benchmark-ai-agents/) · [Persona Continuity Benchmark Post →](https://agentos.sh/blog/ai-persona-continuity-paraphrase-recall-benchmark/) · [Anti-Gaslighting Methodology (Frame.dev) →](https://frame.dev/blog/designing-blind-benchmarks-for-false-premise-memory-poisoning) · [Persona Methodology (Frame.dev) →](https://frame.dev/blog/evaluating-multi-session-ai-persona-continuity) · [Full leaderboard & methodology →](https://github.com/framerslab/agentos-bench/blob/master/results/LEADERBOARD.md) · [December 2026 JSON Receipts](https://github.com/framerslab/agentos-bench/blob/master/results/2026-12/README.md) · [Anti-sycophancy guardrail guide →](https://github.com/framerslab/agentos/blob/master/docs/safety/PREMISE_CONTRADICTION_GUARDRAIL.md) · [Stacked GraphRAG guide →](https://github.com/framerslab/agentos/blob/master/docs/memory/STACKED_GRAPHRAG.md) · [Transparency audit →](https://agentos.sh/en/blog/memory-benchmark-transparency-audit/) · [LongMemEval paper](https://arxiv.org/abs/2410.10813) (Wu et al., ICLR 2025) · Research paper on persistent Generalized Mind Instances (GMIs) forthcoming 2027.

## Production Sizing Ladder: Choosing the Right GMI Budget

Runaway production bills come from **unbounded multi-step tool loops** (`maxSteps > 1` on small/mid models), not from GMI cognitive memory (`+$0.0006–$0.0016` per 16-turn conversation; `< 50 ms` live retrieval). Pick the tier that matches your spend envelope:

| Tier | Budget | Pattern | Key Settings |
|---|---|---|---|
| **Indie / Always-On Multi-Agent** | `~$10/mo` | Live cast / NPC pools, scheduled feeds, lightweight assistants | `souledAgent({ cognition: 'light', maxSteps: 1 })` + structured SQL timeline + `PremiseContradictionGuardrail` (`premiseGuard: {}`) + rolling daily `SpendBudget` |
| **Studio / Flagship** | `$100–$200/mo` | Support desks, companion studios, interactive tutoring | `cognition: 'full'` + dense & hybrid cognitive memory (`memory.embedding` + `graphActivation: true`) + tiered `router` (fast routine turns, frontier peaks) + default-ON `PremiseContradictionGuardrail` + rolling daily `SpendBudget` |
| **Deep Autonomous** | `$500+/mo` | Autonomous research & multi-step execution agents | Frontier model + `tools` + `maxSteps: 6+` + default-ON `PremiseContradictionGuardrail` + per-turn child `SpendBudget` (`parent: dailyBudget`) |

```ts
import { gmi, SpendBudget, CostGuard } from '@framers/agentos';

const studioBudget = new SpendBudget({
  maxCostUSD: Number.POSITIVE_INFINITY, // let CostGuard's rolling daily cap reset at midnight
  guard: new CostGuard({ maxDailyCostUsd: 6.0, maxSingleOperationCostUsd: 0.25 }), // ~$180/mo; add `meter` + `accountId` for atomic concurrent hard caps
  budgetId: 'studio-flagship',
  onLimitReached: 'throw',
});

const companion = gmi({
  name: 'Studio Companion',
  instructions: 'You are a concise, persistent studio assistant.',
  provider: 'openai',
  model: 'gpt-4o-mini', // add `router` to escalate high-stakes turns to a frontier model
  cognition: 'full',
  memory: { embedding: { provider: 'openai', model: 'text-embedding-3-small' }, graphActivation: true },
  maxSteps: 2,          // set `maxSteps: 1` for ~$10/mo always-on pools
  budget: studioBudget, // PremiseContradictionGuardrail auto-attaches by default
});

await companion.close();
```

[All 3 copy-pasteable TypeScript recipes & budget guardrails →](./docs/GMI.md#production-sizing-ladder-choosing-the-right-gmi-budget)

## Ecosystem

| Package | Role |
|---|---|
| [`@framers/agentos`](https://www.npmjs.com/package/@framers/agentos) | Core runtime: GMIs, cognitive memory, orchestration, guardrails, voice, 15 LLM providers. Apache-2.0. |
| [`@framers/agentos-extensions`](https://www.npmjs.com/package/@framers/agentos-extensions) | 100+ first-party extensions: channel adapters, tool packs, integrations, guardrail packs. |
| [`@framers/agentos-extensions-registry`](https://www.npmjs.com/package/@framers/agentos-extensions-registry) | Discovery and manifest auto-loader (`createCuratedManifest()`) for extensions. |
| [`@framers/agentos-skills`](https://www.npmjs.com/package/@framers/agentos-skills) | 88 curated `SKILL.md` skills. |
| [`@framers/agentos-skills-registry`](https://www.npmjs.com/package/@framers/agentos-skills-registry) | Discovery and auto-loader for skills and promoted forged tools. |
| [`@framers/agentos-bench`](https://github.com/framerslab/agentos-bench) | Open memory, persona continuity, and anti-gaslighting benchmark suites with bootstrap CIs and per-case JSON traces. Apache-2.0. |
| [`@framers/sql-storage-adapter`](https://www.npmjs.com/package/@framers/sql-storage-adapter) | Cross-platform SQL persistence: SQLite, PostgreSQL, IndexedDB, Capacitor SQLite. |
| [AgentOS Workbench](https://github.com/framerslab/agentos-workbench) | Local React + Vite dashboard for inspecting, debugging, and orchestrating sessions. |

**Built with AgentOS:** [Paracosm](https://paracosm.agentos.sh) (swarm simulation, [live demo](https://paracosm.agentos.sh/sim)) · [Wilds.ai](https://wilds.ai) (persistent AI worlds) · [Wunderland](https://wunderland.sh) (batteries-included CLI & daemon)

## Contributing, Partnerships & License

Clone and run `pnpm install && pnpm build && pnpm test`. We follow [Conventional Commits](https://www.conventionalcommits.org/). See [CONTRIBUTING.md](./CONTRIBUTING.md), [Adding a Provider](./docs/contributing/new-provider.md), [Security Policy](./.github/SECURITY.md), and [Code of Conduct](./.github/CODE_OF_CONDUCT.md).

**Partners & Sponsors:** Supported by the [Deepgram Startup Program](https://deepgram.com/startup-program) (STT/TTS credits & GTM, since 2026). Provider integrations are accepted on technical merit; sponsorship and partnership details are in [SPONSORS.md](./SPONSORS.md) or via `team@frame.dev`.

**License:** [Apache 2.0](./LICENSE)

<div align="center">

<a href="https://agentos.sh">
  <img src="https://raw.githubusercontent.com/framerslab/agentos/master/assets/agentos-primary-transparent-2x.png" alt="AgentOS" height="40" />
</a>
&nbsp;&nbsp;&nbsp;
<a href="https://frame.dev">
  <img src="https://raw.githubusercontent.com/framerslab/agentos/master/assets/frame-logo-green-no-tagline.svg" alt="Frame.dev" height="40" />
</a>

**Built by [Frame](https://frame.dev) · [Wilds.ai](https://wilds.ai)**

</div>
