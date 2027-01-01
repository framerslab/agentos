# LLM Providers — multi-provider configuration & routing

AgentOS abstracts every LLM behind a single [`IProvider`](https://github.com/framerslab/agentos/blob/master/src/core/llm/providers/IProvider.ts) interface. Eighteen providers are wired in directly: sixteen reached with an API key or a base URL, and two local CLI bridges: Claude Code in bare mode, which authenticates with `ANTHROPIC_API_KEY`, an `apiKeyHelper` or cloud provider credentials, and the Gemini CLI on a Google account login. Five of the eighteen are gateways: OpenRouter, Requesty, Opper and Voight route to models from many vendors, and LiteLLM is a proxy you host. Every provider speaks the same streaming protocol, supports the same tool-call shape (with the documented exceptions below), and reports each call's token usage in the same shape; [Prices and Cost Reporting](#prices-and-cost-reporting) says which providers also report the call's cost. The fallback chain is auto-built from whichever keys are set in the environment and is overridable per agent.

---

## Table of Contents

1. [Overview](#overview)
2. [Provider Matrix](#provider-matrix)
3. [Quick Start](#quick-start)
4. [Auto-Detection Order](#auto-detection-order)
5. [Provider Configuration](#provider-configuration)
6. [Fallback Behavior](#fallback-behavior)
7. [Prices and Cost Reporting](#prices-and-cost-reporting)
8. [Provider Details](#provider-details)
   - [OpenAI](#openai)
   - [Anthropic](#anthropic)
   - [Google Gemini](#google-gemini)
   - [Groq](#groq)
   - [Together AI](#together-ai)
   - [Mistral AI](#mistral-ai)
   - [xAI (Grok)](#xai-grok)
   - [Venice AI](#venice-ai)
   - [bf16.ai](#bf16ai)
   - [OpenRouter](#openrouter)
   - [Requesty](#requesty)
   - [Opper](#opper)
   - [Voight](#voight)
   - [LiteLLM](#litellm)
   - [Ollama](#ollama)
9. [Programmatic Configuration](#programmatic-configuration)
10. [Adding a Custom Provider](#adding-a-custom-provider)
11. [Provider Capabilities Detail](#provider-capabilities-detail)
12. [Related Documentation](#related-documentation)

---

## Overview

AgentOS abstracts LLM access behind a unified [`IProvider`](https://github.com/framerslab/agentos/blob/master/src/core/llm/providers/IProvider.ts) interface. You configure providers via environment variables, and AgentOS handles model selection, streaming, tool calling, retries, and fallback routing.

**Key features:**

- **18 providers** supported out of the box (16 by API key or base URL, 2 CLI-based)
- **CLI providers**: Run a local CLI. Claude Code runs in bare mode and needs `ANTHROPIC_API_KEY`, an `apiKeyHelper` or cloud provider credentials, not the subscription login; the Gemini CLI uses your Google account login
- **Auto-detection**: Set an API key or install a CLI and the provider is available
- **Fallback**: Automatic retry with alternate providers on failure (`fallbackProviders`)
- **Cost-aware caps**: `agency()` checks `controls.maxCostUSD` and the other run limits after each run; `agent()` applies `controls.maxTotalTokens` and `controls.maxDurationMs` to each model call; a `budget` on `generateText()`, `streamText()`, `generateObject()`, `embedText()` or `agent()` checks each provider call against a spend cap before it is sent; a custom router sends requests to cheaper models
- **Streaming**: All providers support streaming with a unified async iterator
- **Tool calling**: Unified function/tool calling across providers that support it

---

## Provider Matrix

| Provider | Env Var | Default Model | Streaming | Tool Calling | Vision | Embedding | Default model's price (input / output, USD per 1M tokens) |
|----------|---------|---------------|-----------|--------------|--------|-----------|-----------|
| **OpenAI** | `OPENAI_API_KEY` | `gpt-6.3-astra` | Yes | Yes | Yes | Yes | $8.00 / $40.00 |
| **Anthropic** | `ANTHROPIC_API_KEY` | `claude-sonnet-5-5` | Yes | Yes | Yes | No | $2.00 / $10.00 |
| **Gemini** | `GEMINI_API_KEY` | `gemini-3.8-flash` | Yes | Yes | Yes | Yes | $0.75 / $3.75 through Dec 31, 2026, then $1.50 / $7.50 |
| **Groq** | `GROQ_API_KEY` | `llama-3.3-70b-versatile` | Yes | Yes | No | No | Enterprise contracts only |
| **Together** | `TOGETHER_API_KEY` | `meta-llama/Llama-3.3-70B-Instruct-Turbo` | Yes | Yes | No | No | $1.04 / $1.04 |
| **Mistral** | `MISTRAL_API_KEY` | `mistral-large-latest` | Yes | Yes | No | Yes | $0.50 / $1.50 |
| **xAI** | `XAI_API_KEY` | `grok-4.20-0309-non-reasoning` | Yes | Yes | Yes | No | See [xAI models](https://docs.x.ai/developers/models) |
| **Venice AI** | `VENICE_API_KEY` | `z-ai-glm-5-3-flash` | Yes | Model-dep. | No | No | See [Venice models](https://docs.venice.ai/overview/models) |
| **bf16.ai** | `BF16_API_KEY` | `deepseek/deepseek-v4.1-flash-uncensored` | Yes | Yes | Model-dep. | No | $0.0765 / $0.342 (see [bf16.ai models](https://bf16.ai/models)) |
| **MiniMax** | `MINIMAX_API_KEY` | `MiniMax-M3.1-Flash` | Yes | Yes | Yes | No | $0.15 / $0.60 |
| **OpenRouter** | `OPENROUTER_API_KEY` | `openai/gpt-6-luna` | Yes | Yes | Yes* | Yes* | $0.10 / $0.50 |
| **Requesty** | `REQUESTY_API_KEY` | `openai/gpt-6.2-sol` | Yes | Yes | Yes* | Yes* | $2.00 / $10.00 |
| **Opper** | `OPPER_API_KEY` | `gpt-6.2-sol` | Yes | Yes | Yes* | Yes* | $2.00 / $10.00 |
| **Voight** | `VOIGHT_API_KEY` | `z-ai/glm-5.4` | Yes | Yes | Yes* | No | See [Voight models](https://voight.xyz/models) |
| **LiteLLM** | _(none read; pass `apiKey`)_ | _(none; pass `model`)_ | Yes | Yes* | Yes* | Yes* | Your proxy's upstream prices |
| **Ollama** | `OLLAMA_BASE_URL` | `llama3.2` | Yes | Partial | Model-dep. | Yes | Free |
| **Claude Code CLI** | _(PATH detection)_ | `claude-sonnet-5-5` | Yes | Yes | Yes | No | Billed to the key bare mode uses* |
| **Gemini CLI** | _(PATH detection)_ | `gemini-3.5-flash` | Yes | Partial** | Yes | No | Free* |

Prices are the vendors' list prices, read on 2026-10-12 (OpenRouter's, Requesty's and Opper's on 2026-12-24); [Prices and Cost Reporting](#prices-and-cost-reporting) links each source.

*The CLI providers report `costUSD: 0` because they do not compute cost. The Claude Code provider runs [bare mode](https://code.claude.com/docs/en/headless#start-faster-with-bare-mode), so its calls are billed to `ANTHROPIC_API_KEY`, the `apiKeyHelper`'s key or the cloud account. The Gemini CLI runs on your Google account.
**Gemini CLI tool calling uses XML prompt-based parsing (less reliable than native API tool calling).

> **Gemini CLI ToS Warning**: Google's Gemini CLI ToS may prohibit third-party subprocess invocation with OAuth auth. Use `gemini` with API key for production. See [CLI Providers](../getting-started/CLI_PROVIDERS.md) for details.

*OpenRouter, Requesty, Opper, Voight and LiteLLM capabilities depend on the underlying model selected.

---

## Quick Start

### Option 1: Environment Variable (Simplest)

Set one API key and start using AgentOS:

```bash
export OPENAI_API_KEY=sk-...
```

```typescript
import { agent } from '@framers/agentos';

const myAgent = agent({});  // Auto-detects from env (OpenAI here)
const result = await myAgent.generate('Hello, world!');
console.log(result.text);
```

### Option 2: Programmatic

```typescript
import { agent } from '@framers/agentos';

const myAgent = agent({
  provider: 'anthropic',
  model: 'claude-sonnet-5-5',
});
```

The `agent()` factory is **synchronous** — it does not return a Promise. The first network call happens on `generate()` / `stream()` / `session().send()`.

---

## Auto-Detection Order

When neither `provider` nor `model` is set, AgentOS checks for API keys in this
order and uses the first one found:

1. `OPENROUTER_API_KEY` → OpenRouter
2. `OPENAI_API_KEY` → OpenAI
3. `ANTHROPIC_API_KEY` → Anthropic
4. `GEMINI_API_KEY` → Google Gemini
5. `GROQ_API_KEY` → Groq
6. `TOGETHER_API_KEY` → Together AI
7. `MISTRAL_API_KEY` → Mistral
8. `XAI_API_KEY` → xAI
9. `VENICE_API_KEY` → Venice AI
10. `BF16_API_KEY` → bf16.ai
11. `REQUESTY_API_KEY` → Requesty
12. `MINIMAX_API_KEY` → MiniMax (text)
13. `OPPER_API_KEY` → Opper
14. `which claude` → Claude Code CLI (PATH detection — bare mode: `ANTHROPIC_API_KEY`, an `apiKeyHelper` or cloud provider credentials, not the subscription login)
15. `which gemini` → Gemini CLI (PATH detection — no API key, uses Google account)
16. `OLLAMA_BASE_URL` → Ollama
17. `VOIGHT_API_KEY` → Voight

An `OLLAMA_BASE_URL` that is empty or whitespace alone is unset, as the call reads it, so detection passes over Ollama.

LiteLLM is never auto-detected: name it with `provider: 'litellm'` ([LiteLLM](#litellm)).

You can override auto-detection in four ways, highest priority first:

1. **Inline** — `agent({ provider: '...', apiKey: '...' })` on a single call.
2. **Module-level default** — `setDefaultProvider({ provider, apiKey })` once at boot. Every subsequent call inherits it; inline opts still win when supplied. Useful when credentials live in a secrets manager rather than `.env`.
3. **Reorder the auto-detect chain** — `setProviderPriority(['anthropic', 'openai', ...])` to change which env-var keys are preferred when multiple are set, without forcing a single provider. Empty array disables auto-detect entirely.
4. **CLI flag** — for the [Wunderland](https://wunderland.sh) CLI, pass `--provider <name>`.

```typescript
import { setDefaultProvider, generateText, agent } from '@framers/agentos';

setDefaultProvider({
  provider: 'openai',
  apiKey: process.env.MY_OWN_KEY,
  // optional: model: 'gpt-6-luna', baseUrl: '...'
});

// No env vars, no inline opts — just works:
const { text } = await generateText({ prompt: 'hello' });
const bot = agent({ instructions: '...' });

// Inline still wins; the key goes to the provider the default names:
generateText({ apiKey: 'sk-tenant-scoped', prompt: 'isolated call' });
```

With no default that names one, a call that passes an `apiKey` or a `baseUrl` names its provider, by `provider` or by a
model such as `openai:gpt-6.2-sol`. It is refused otherwise: detection picks a provider from the environment, and the
key would go to that vendor.

---

## Provider Configuration

Each provider is configured via environment variables. You can set them in
your shell or `.env` file:

```bash
# .env

# Primary provider
OPENAI_API_KEY=sk-...

# Fallback provider
OPENROUTER_API_KEY=sk-or-...

# Local provider (no API key needed)
OLLAMA_BASE_URL=http://localhost:11434
```

For a provider that rotates keys, the key variable (or the `apiKey` you pass) may hold a comma-separated list: a key pool. The LLM providers move a request to the next usable key when one is revoked, unpaid or throttled, probe a failed key before it returns, and persist the keys' standing when given a store; `AGENTOS_KEY_POOL_STRATEGY_ANTHROPIC=ordered` uses Anthropic's keys in the order given (credited keys first, the paid key last), and the same variable with another provider's name (`_OPENAI`, `_GEMINI`, `_OPENROUTER`, `_REQUESTY`) orders that provider's; `AGENTOS_KEY_POOL_STRATEGY=ordered` orders every provider's keys, so a list kept for load spreading on another provider becomes ordered too. [API Key Rotation](../KEY_ROTATION.md) has the strategies, the failure kinds, and the providers that need a single key.

### Per-Agent Override

Individual agents pick their provider/model directly in the `agent({ ... })` config:

```typescript
import { agent } from '@framers/agentos';

const writer = agent({
  provider: 'anthropic',
  model: 'claude-sonnet-5-5',
  apiKey: process.env.ANTHROPIC_API_KEY, // optional override
});
```

---

## Fallback Behavior

AgentOS supports automatic fallback when a provider request fails on a
retryable error: HTTP 401, 402, 403, 408, 409, 429 or 500 and above, a
network failure or request timeout, a primary provider that cannot initialize
(for example a revoked key that its model listing rejects), a request larger
than the model's context window, or a content-policy refusal
([`isRetryableError()`](https://github.com/framerslab/agentos/blob/master/src/api/generateText.ts)).
Fallback is **on by default** with an auto-built chain — to disable it, pass
an empty array.

The chain serves `generateText()` and `streamText()`, and `agent()` and
`agency()` through them. The GMIs of the full runtime (`processRequest()`)
call their provider without a fallback chain; a GMI built with a completion
gateway moves to the next hop when a hop cannot start or an attempt fails
with a retryable error before any output
([Model calls through a completion gateway](../GMI.md#model-calls-through-a-completion-gateway)).
An agent created with `runtime: 'gmi'` builds that gateway from its own
`fallbackProviders` (unset, the same auto-built chain), `policyTier`, `router`
and `onFallback`, so its sessions fall back as a gateway does: before a step's
first output, and not after it
([GMIs from agent()](../GMI.md#gmis-from-agent)).

A provider can also answer 200 and then fail: it sends an error inside the
stream, or the body holds an error and no answer, or the stream stops before the
answer has finished, because the connection dropped or the body just ended.
Before any text that is a failed request like any other, and the call moves on
when the error is a retryable one; a stream that stopped always is, for
`streamText()` and for a completion gateway (which also counts a piece of a tool
call as text that came). After some text the stream ends with an `error`
part and `finishReason: 'error'`, and `text` keeps what came. An answer that
has finished keeps its ending, whatever the connection does after it.

Leaving a `streamText()` loop early cancels the unfinished provider request.
Calling `return()` or `throw()` on a `textStream` or `fullStream` iterator also
cancels it at once, even during a pending read, as does canceling a web reader
created with `ReadableStream.from(textStream)`. The result keeps the partial
answer as it does on `break`, while a caller's `abortSignal` that fires first
ends the stream with its reason and `finishReason: 'error'`.

Anthropic's answer ends when a `message_delta` names a stop reason. If the
stream is cut before then on every attempt, or no response headers come in
time, `generateText()` discards the partial answer and moves on to the next
provider. The error an `onFallback` callback receives has the code
`NETWORK_ERROR` or `REQUEST_TIMEOUT`, with the stream's own code in
`details.streamCode`. The call's usage includes
each cut stream's reported input and cache counts from `message_start`.
Without a final output count, the provider estimates it and sets
`completionTokensEstimated: true`.

A failover never repeats work the caller already received or that had side
effects. A stream that has delivered text or tool activity is not restarted
on a fallback provider; it ends with an `error` part, so the consumer never
receives a partial answer followed by a second one. A `generateText` call
that already ran native tool rounds continues on the fallback provider from
those rounds (the fallback sees each tool call and its result) instead of
starting over and running the tools again. A call whose prompt-emulated
tools (`toolMode: 'prompt'`) ran throws the error instead of failing over.

Each leg receives the caller's `customModelParams` minus the fields only
another vendor accepts: OpenRouter's routing controls (`provider`, `models`,
`route`, `transforms`) reach only OpenRouter, and Gemini's request fields
(`thinkingConfig`, `topK`, `safetySettings` and the rest of
[`GEMINI_ONLY_PARAM_KEYS`](https://github.com/framerslab/agentos/blob/master/src/core/llm/providers/openrouter-only-params.ts)) reach only Gemini.
The structured-output fields follow the same rule: OpenAI's `response_format`
does not reach Anthropic or Gemini, and Anthropic's `output_config` does not
reach OpenAI or Gemini, so an OpenAI call that fails over to Claude (or the
reverse) sends the leg only fields its API defines; the leg's own structured
output is built for it by its provider. The Anthropic provider ignores
`customModelParams.stream` so the request matches the reader. A host that
initializes an `AnthropicProvider` itself can set `streamCompletions: false`
in its config to request whole answers as JSON.

With `planning` on, the planning call carries the caller's messages, so it
takes OpenRouter's routing controls and `plugins` from `customModelParams`: a
`provider.data_collection: 'deny'` or a context-compression plugin set for
the turn holds for it too. The other keys, such as `max_tokens` or
`response_format`, go to the turn's requests alone.

```
Primary provider (e.g., Anthropic)
  ↓ fails with a retryable error
OpenAI gpt-6.3-astra                              (if OPENAI_API_KEY is set)
  ↓ fails
OpenRouter openai/gpt-6.3-astra                   (if OPENROUTER_API_KEY is set)
  ↓ fails
Gemini gemini-3.1-pro-preview                     (if GEMINI_API_KEY is set)
  ↓ fails
Groq llama-3.3-70b-versatile                      (if GROQ_API_KEY is set)
  ↓ fails
Together meta-llama/Llama-3.3-70B-Instruct-Turbo  (if TOGETHER_API_KEY is set)
  ↓ fails
Mistral mistral-large-latest                      (if MISTRAL_API_KEY is set)
  ↓ fails
xAI grok-4.20-0309-non-reasoning                  (if XAI_API_KEY is set)
  ↓ fails
Venice z-ai-glm-5-3-flash                         (if VENICE_API_KEY is set)
  ↓ fails
bf16.ai deepseek/deepseek-v4.1-flash-uncensored   (if BF16_API_KEY is set)
  ↓ fails
Requesty openai/gpt-6.2-sol                       (if REQUESTY_API_KEY is set)
  ↓ fails
MiniMax MiniMax-M3.1-Flash                        (if MINIMAX_API_KEY is set)
  ↓ fails
Opper gpt-6.2-sol                                 (if OPPER_API_KEY is set)
  ↓ fails
Voight z-ai/glm-5.4                               (if VOIGHT_API_KEY is set)
  ↓ fails
Error returned to caller
```

The auto-built chain ([`buildFallbackChain()`](https://github.com/framerslab/agentos/blob/master/src/api/generateText.ts))
has one leg for every text provider whose API key is set, in this order, and
leaves out the primary's own provider: OpenAI `gpt-6.3-astra`, Anthropic
`claude-sonnet-5-5` (effort `low`, 1024 tokens of output headroom), OpenRouter
`openai/gpt-6.3-astra` (effort `low`), Gemini `gemini-3.1-pro-preview` (effort
`low`, 1024 tokens of output headroom), then Groq, Together, Mistral, xAI,
Venice, bf16.ai, Requesty, MiniMax, Opper and Voight (Requesty and Opper at effort
`low`, with 1024 tokens of output headroom), each on its provider's default text
model
([`PROVIDER_DEFAULTS`](https://github.com/framerslab/agentos/blob/master/src/api/runtime/provider-defaults.ts)),
the order auto-detection reads their keys in. The walk passes over a leg that
cannot serve the call, with an `llm.fallback_skipped` line: one naming a model
the call excludes, or one without a capability the call requires
(`routerParams.requiredCapabilities` or the host policy's; passing `tools` alone
does not add `function_calling` to this filter). Those ten legs are checked
against the capabilities their provider publishes for the model, so a call that
explicitly requires `vision_input` skips Groq's `llama-3.3-70b-versatile` and
Venice's default `z-ai-glm-5-3-flash` (which lists `chat`, `tool_use`, and
`json_mode`, whereas Venice's prose-only uncensored catalog entries
`venice-uncensored-1-2` and `venice-uncensored-role-play` omit `tool_use` and
are skipped when `function_calling` or `tool_use` is explicitly required);
Requesty's leg publishes none and is skipped whenever the call requires one.
Sonnet 5.5 uses `auto` with an instruction for required or named tools.
Eligible tool schemas use strict validation. Tool invocation is best effort. No
leg sets `cache`, so each hop caches as the call does: prompt caching is on for
a hop whose provider and model support it, and a call with `cache: false` keeps
it off on every hop ([Prompt caching](./PROMPT_CACHING.md)). The providers
configured by a base URL or a binary on `PATH` (Ollama, LiteLLM, the Claude
Code and Gemini CLI bridges) are not in the auto-built chain; list one in
`fallbackProviders` to use it. For a call whose policy tier is `mature` or
`private-adult`, the chain starts with the policy catalog's fallback ladder for
that tier filtered to whichever of `OPENROUTER_API_KEY`, `XAI_API_KEY`, and
`VENICE_API_KEY` are set
([`buildPolicyAwareFallbackChain()`](https://github.com/framerslab/agentos/blob/master/src/api/generateText.ts)).

### Configuring Fallback

```typescript
import { agent } from '@framers/agentos';

const myAgent = agent({
  provider: 'anthropic',
  model: 'claude-sonnet-5-5',
  // Ordered fallback chain — each entry can override the model.
  fallbackProviders: [
    { provider: 'openrouter', model: 'anthropic/claude-sonnet-5.5' },
    { provider: 'ollama',     model: 'llama3.2' },
  ],
  onFallback: (err, next) => {
    console.warn(`Falling back to ${next}: ${err.message}`);
  },
});

// Disable fallback entirely:
const strict = agent({ provider: 'anthropic', fallbackProviders: [] });
```

### OpenRouter as Universal Fallback

Setting `OPENROUTER_API_KEY` automatically enables it as a fallback for any
primary provider in the auto-built chain. OpenRouter routes to 200+ models
across all major providers.

```bash
# Primary: Anthropic. Fallback: OpenRouter (automatic)
export ANTHROPIC_API_KEY=sk-ant-...
export OPENROUTER_API_KEY=sk-or-...
```

---

## Prices and Cost Reporting

Every provider reports each call's token usage. Whether the result also carries the call's cost, `usage.costUSD`, depends on the provider:

| Provider | `usage.costUSD` |
|----------|-----------------|
| OpenAI, Anthropic, Gemini | Priced from the provider's own table of the vendor's list prices ([`openaiPricing.ts`](https://github.com/framerslab/agentos/blob/master/src/core/llm/providers/implementations/openaiPricing.ts), [`anthropicCatalog.ts`](https://github.com/framerslab/agentos/blob/master/src/core/llm/providers/implementations/anthropicCatalog.ts), [`GeminiProvider.ts`](https://github.com/framerslab/agentos/blob/master/src/core/llm/providers/implementations/GeminiProvider.ts)). A model the table has no row for reports no cost. |
| OpenRouter, Requesty | The cost the gateway returns with the response |
| Opper | The cost Opper reports with the response (the `X-Opper-Cost` header, or `cost` on a streamed answer's usage chunk); none when the response reports none. A spend budget prices a call with no reported cost at the row a host registered for `opper` with `registerModelPricing()`, where it registered one |
| Voight | The cost Voight reports in the answer's `usage.cost`, on a streamed answer in its last chunk; none when the answer reports none |
| bf16.ai | The cost bf16.ai reports: on a whole answer the `X-BF16-Cost-USD` header, else the body's `cost` or `usage.cost`; on a streamed one the figure a chunk carries, else the header. None when the response reports none |
| Ollama, Claude Code CLI, Gemini CLI | `0` |
| Groq, Together, Mistral, xAI, Venice, LiteLLM, MiniMax | These providers send their calls through the OpenAI provider (MiniMax extends it), which prices a call from OpenAI's table ([`openaiPricing.ts`](https://github.com/framerslab/agentos/blob/master/src/core/llm/providers/implementations/openaiPricing.ts)) by the model id the response names, exact or with a trailing `-YYYY-MM-DD` removed; an id the table has no row for reports no cost. The table lists only OpenAI's models, so a call to the default model of Groq, Together, Mistral, xAI, Venice or MiniMax reports no cost, and a LiteLLM call whose response names an OpenAI model, such as `gpt-6-luna`, is priced at OpenAI's list price. A spend budget charges such a call at the row a host registered for the provider with `registerModelPricing()`, where it registered one, instead of the cost reported. |

Prices for a host: `openAIModelPricing(modelId)` and `anthropicModelPricing(modelId)`, exported from `@framers/agentos/safety/runtime` and from the package root with the types `OpenAIModelPrice` and `AnthropicModelPrice`, give a spend guard a call's list price in USD per 1K tokens before the call is made, without loading a provider: `{ input, output, cachedInput? }` for OpenAI, `cachedInput` being the cached-input rate [OpenAI's pricing page](https://developers.openai.com/api/docs/pricing) lists for the model (absent where it lists none, for the pro models, or no longer lists the model; such a model's cache reads are billed at `input`), and `{ input, output, cacheRead, cacheWrite, cacheWriteOneHour, longContext? }` for Claude, `cacheWrite` and `cacheWriteOneHour` being the 5-minute and 1-hour prompt-cache writes at 1.25x and 2x the input rate. `modelPricing(providerId, modelId)` reads both tables, and a table a host registers for any other provider with `registerModelPricing()`, in one shape in USD per million tokens with every tier a request can reach; `estimateMaxCallCostUSD()` bounds a call's cost with it ([Pricing a call before it is sent](../safety/SAFETY_PRIMITIVES.md#pricing-a-call-before-it-is-sent)). `anthropicModelPricing` resolves an exact catalog id, a dated snapshot of a bare id (`claude-sonnet-5-5-20261001`) and the bare alias of a dated row (`claude-opus-4-5`), and answers `undefined` for any other id (`claude-opus-4`, `claude-sonnet-4`, `claude`), never a prefix guess; a retired snapshot (`claude-opus-4-20250514`) prices by its exact id alone. `longContext` is present on a model priced by prompt length (Claude Haiku 5.5: `{ fromTokens: 100000, input, output, cacheRead, cacheWrite, cacheWriteOneHour }`) and names the prompt size above which its long `input`, `output` and `cacheRead` rates apply; `estimateAnthropicCostUSD` bills a response whose prompt, cached tokens included, is over that size at the same long rates.

These rates are in USD per million tokens. GPT-6.3 Astra comes from OpenAI's model page read on 2026-12-17; the other rates come from vendor pages read on 2026-10-12, Anthropic on 2026-11-18, OpenRouter, Requesty and Opper on 2026-12-24, and MiniMax on 2026-12-30.

| Provider | Default text model | Input | Output | Source |
|----------|--------------------|-------|--------|--------|
| Ollama | `llama3.2` | 0 | 0 | Runs on your machine |
| Claude Code CLI | `claude-sonnet-5-5` | $2.00* | $10.00* | *Billed through bare mode to the API key or cloud account it uses, at the Anthropic row's rate; the provider reports `costUSD: 0` |
| Gemini CLI | `gemini-3.5-flash` | 0 | 0 | Uses your existing subscription |
| OpenRouter | `openai/gpt-6-luna` | $0.10 | $0.50 | [OpenRouter: GPT-6 Luna](https://openrouter.ai/openai/gpt-6-luna) |
| Gemini | `gemini-3.8-flash` | $0.75 through Dec 31, 2026, then $1.50 | $3.75 through Dec 31, 2026, then $7.50, thinking included | [Gemini API pricing](https://ai.google.dev/gemini-api/docs/pricing) |
| Mistral | `mistral-large-latest` (Mistral Large 3) | $0.50 | $1.50 | [Mistral Large 3](https://docs.mistral.ai/models/mistral-large-3-25-12) |
| Together | `meta-llama/Llama-3.3-70B-Instruct-Turbo` | $1.04 | $1.04 | [Together AI pricing](https://www.together.ai/pricing) |
| Anthropic | `claude-sonnet-5-5` | $2.00 | $10.00 | [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing) |
| OpenAI | `gpt-6.3-astra` | $8.00 | $40.00 | [OpenAI: GPT-6.3 Astra](https://developers.openai.com/api/docs/models/gpt-6.3-astra) |
| Requesty | `openai/gpt-6.2-sol` | $2.00 | $10.00 | [Requesty model list](https://router.requesty.ai/v1/models) |
| Opper | `gpt-6.2-sol` | $2.00 | $10.00 | [Opper model list](https://api.opper.ai/v3/models?search=gpt-6.2-sol) |
| Voight | `z-ai/glm-5.4` | See source | See source | [Voight models](https://voight.xyz/models) ([Voight](#voight)) |
| Groq | `llama-3.3-70b-versatile` | On request | On request | [Groq models](https://console.groq.com/docs/models): enterprise contracts only ([Groq](#groq)) |
| xAI | `grok-4.20-0309-non-reasoning` | See source | See source | [xAI models](https://docs.x.ai/developers/models) ([xAI](#xai-grok)) |
| Venice AI | `z-ai-glm-5-3-flash` | See source | See source | [Venice models](https://docs.venice.ai/overview/models) ([Venice AI](#venice-ai)) |
| bf16.ai | `deepseek/deepseek-v4.1-flash-uncensored` | $0.0765 | $0.342 | [bf16.ai models](https://bf16.ai/models) ([bf16.ai](#bf16ai)) |
| MiniMax | `MiniMax-M3.1-Flash` | $0.15 | $0.60 | [MiniMax pricing](https://platform.minimax.io/docs/pricing/overview) |
| LiteLLM | none; pass `model` | Your proxy's upstream | Your proxy's upstream | |

### Cost-Aware Caps

Run limits live on `controls`, and [`agency()`](https://github.com/framerslab/agentos/blob/master/src/api/agency.ts) is the surface that checks all of them:

```typescript
import { agency } from '@framers/agentos';

const team = agency({
  provider: 'anthropic',
  agents: {
    researcher: { instructions: 'Find the facts.' },
    writer: { instructions: 'Write the summary.' },
  },
  controls: {
    maxCostUSD: 0.05,           // total cost of a run
    maxTotalTokens: 50_000,     // prompt + completion tokens of a run
    maxDurationMs: 30_000,      // wall-clock time of a run
    maxAgentCalls: 10,          // agent invocations in a run
    onLimitReached: 'error',    // 'stop' | 'warn' | 'error'
  },
  on: {
    limitReached: (e) => console.warn(`${e.metric}: ${e.value} > ${e.limit}`),
  },
});
```

`agency()` compares a run against these limits when the run ends, and compares
the agency's running token and cost totals against them before each new run
starts. A breach calls `on.limitReached`; with `onLimitReached: 'error'` it
throws an `AgencyConfigError` instead. `'stop'` and `'warn'` both report
through the callback, and no limit interrupts a run that is in progress.

`agent()` reads two of the fields, per model call: `controls.maxTotalTokens`
becomes the call's completion-token cap (`maxTokens`) when the agent sets no
`maxTokens`, and `controls.maxDurationMs` becomes the request timeout. It does
not read `maxCostUSD`, `maxAgentCalls` or `onLimitReached`. To cap an agent's
spend, give it a `budget` (`agent({ budget: { maxCostUSD: 0.25 } })`): each
provider call of its `generate()`, `stream()` and sessions is checked against
what is left before it is sent, and by default a call whose estimated cost
would pass the cap is refused with `CostCapExceededError`. The budget holds its
spending in a
[`CostGuard`](https://github.com/framerslab/agentos/blob/master/src/safety/runtime/CostGuard.ts)
([Cost Optimization](../safety/COST_OPTIMIZATION.md#a-spend-budget-for-a-run-of-calls)).

For cheap-first routing across multiple models, attach a custom [`IModelRouter`](https://github.com/framerslab/agentos/blob/master/src/core/llm/routing/IModelRouter.ts)
via `agent({ router })` — the router decides which provider/model to call per
request. See [Cost Optimization](../safety/COST_OPTIMIZATION.md) for the full guide.

---

## Provider Details

### OpenAI

Every OpenAI client in AgentOS accepts a comma-separated `OPENAI_API_KEY`. This includes Chat Completions, Responses, vision, translation, embeddings, images, speech synthesis, and transcription, including Realtime.

```dotenv
OPENAI_API_KEY=<credited key>,<paid key>
AGENTOS_KEY_POOL_STRATEGY_OPENAI=ordered
```

`ordered` selects the first usable key. Put credited keys first and the paid key last. A key failure moves the request to the next usable key. See [all OpenAI clients and key rotation](../KEY_ROTATION.md#openai-keys-in-cost-order).

| Model | Context | Vision | Tool Calling | Price (input / cached input / output, USD per 1M tokens) | Notes |
|-------|---------|--------|-------------|------|-------|
| `gpt-6.3-astra` | 1.05M | Yes | Yes | $8.00 / $0.40 / $40.00 | Default OpenAI text model and judge. The fallback chain also uses it on OpenAI and OpenRouter. |
| `gpt-6.3-astra-healthcare` | 1.05M | Yes | Yes | $8.00 / $0.40 / $40.00 | Select explicitly with `model: 'gpt-6.3-astra-healthcare'`. |
| `gpt-6.2-astra` | 1.05M | Yes | Yes | $8.00 / $0.40 / $40.00 | Previous Astra generation |
| `gpt-6.2-sol` | 1.05M | Yes | Yes | $2.00 / $0.10 / $10.00 | The default for general work through Requesty and Opper, and in the deprecated `PlanningEngine` and `StructuredOutputManager`. Always reasons. |
| `gpt-6.1-terra` | 1.05M | Yes | Yes | $1.00 / $0.05 / $5.00 | |
| `gpt-6-luna` | 1.05M | Yes | Yes | $0.10 / $0.01 / $0.50 | The cheapest current model, for small, high-volume jobs, and AgentOS's cheap default. Answers a simple prompt without a setting; on a harder one it reasons, and its reasoning counts against `maxTokens`: a call with a small cap passes `effort: 'low'` and leaves room. |
| `gpt-6-astra` | 1.05M | Yes | Yes | $10.00 / $1.00 / $50.00 | Original Astra generation |
| `gpt-6-sol` | 1.05M | Yes | Yes | $2.00 / $0.20 / $10.00 | |
| `gpt-6.1-sol` | 1.05M | Yes | Yes | $2.00 / $0.10 / $10.00 | |
| `gpt-5.6-sol` | 1.05M | Yes | Yes | $4.00 / $0.40 / $20.00 | A promotional rate until 2026-11-30; `gpt-6.2-sol` costs half |
| `gpt-4o` | 128K | Yes | Yes | $2.50 / $1.25 / $10.00 | Takes `temperature` and has no reasoning step. Deprecated: ends 2027-01-14 |
| `gpt-4o-mini` | 128K | Yes | Yes | $0.15 / $0.075 / $0.60 | Deprecated: ends 2027-01-14 |
| `gpt-4.1` | 1M | Yes | Yes | $2.00 / $0.50 / $8.00 | Deprecated: ends 2027-01-14 |
| `gpt-4.1-mini` | 1M | Yes | Yes | $0.40 / $0.10 / $1.60 | Deprecated: ends 2027-01-14 |
| `gpt-image-2.5-flare` | n/a | n/a | n/a | n/a | Image generation only: the `generateImage()` default |
| `gpt-image-2.5-sunburst` | n/a | n/a | n/a | n/a | Image editing: the `editImage()`, `variateImage()` and `transferStyle()` default |

AgentOS uses the GPT-6.2 Astra rates for both GPT-6.3 models. The other rows use OpenAI's standard tier for prompts of 272,000 input tokens or fewer ([pricing](https://developers.openai.com/api/docs/pricing), read 2026-11-17). Over 272,000 prompt tokens a call to a 1.05M-context model bills its whole input at twice these rates and its output at one and a half times. From GPT-5.6 on, a prompt-cache write bills at 1.25 times the input rate for the default 30-minute lifetime and 2.5 times for the 12-hour one. The GPT-5, GPT-6 and o-series models bill their reasoning tokens as output, so a call moved from `gpt-4o` to one of them can cost more than the rates suggest.

| Ends on | Models | Replacement in the retirement table |
|---------|--------|---------------------|
| Shut down 2026-02-17 | `chatgpt-4o-latest` | `gpt-6.2-sol` |
| Shut down 2026-08-10 | `gpt-5.3-chat-latest` | `gpt-6.2-sol` |
| Shut down 2026-10-23 | `o1`, `gpt-4`, `gpt-4-turbo`, `gpt-4o-2024-05-13` | `gpt-6.2-sol` |
| Shut down 2026-10-23 | `o1-pro` | `gpt-6.2-astra` |
| Shut down 2026-10-23 | `o3-mini`, `o4-mini`, `gpt-4.1-nano`, `gpt-3.5-turbo` | `gpt-6-luna` |
| Shut down 2026-12-11 | `gpt-5`, `o3` | `gpt-6.2-sol` |
| Shut down 2026-12-11 | `gpt-5-mini`, `gpt-5-nano` | `gpt-6-luna` |
| Shut down 2026-12-11 | `gpt-5-pro`, `o3-pro` | `gpt-6.2-astra` |
| 2027-01-14 | `gpt-4o`, `gpt-4.1` and their other dated snapshots | `gpt-6.2-sol` |
| 2027-01-14 | `gpt-4o-mini`, `gpt-4.1-mini` and their dated snapshots | `gpt-6-luna` |
| 2027-04-01 | `gpt-5.1` | `gpt-6.2-sol` |

The days are from OpenAI's [deprecations page](https://developers.openai.com/api/docs/deprecations), read 2026-11-17, and on 2026-12-24 for 2026-12-11 and 2027-01-14. For 2027-01-14 the page names `gpt-6-luna` as the replacement of all four models. The replacement column records the model named by `openAIModelShutdown()`. Selecting a retired model does not trigger an automatic switch. On OpenAI's own endpoint the provider refuses a call to a shut-down model before it sends anything, with an `OpenAIProviderError` whose code is `MODEL_RETIRED` (HTTP status 404 and OpenAI code `model_not_found`, as OpenAI's own answer carries) and whose message names that model, and leaves shut-down models out of `listAvailableModels()`. A model whose day is still to come is served until that day. `openAIModelShutdown(model)` returns a model's row (`state` `shut-down` or `scheduled`, `shutdownOn`, `replacement`, `source`), `OPENAI_MODEL_SHUTDOWNS` holds every row, and both are exported from `@framers/agentos`. The check reads the model the request names, so a `customModelParams.model` override is checked, routed and shaped as that model. A gateway set as `baseURL` keeps its own catalog, so a call through it is sent as written.

The GPT-5, GPT-6 and o-series models reject `temperature` and `top_p` and require `max_completion_tokens`; the provider handles both. `gpt-6.2-sol`, `gpt-6.2-astra` and `gpt-6-luna` also refuse `stop` and any `presencePenalty` or `frequencyPenalty` but 0 on Chat Completions (HTTP 400, probed 2026-11-17), so the provider sends no GPT-6 model either and a call answers in full; a dropped stop sequence writes a debug line (`llm.option_ignored`, reason `stop_sequences`). For both GPT-6.3 Astra variants, AgentOS maps a requested `max` effort to `max` on Responses and `xhigh` on Chat Completions. On Responses, it raises an output cap below 16 tokens to 16. Both models use the Astra cache settings. The provider forwards `30m` and `24h` and drops `in_memory`. An `effort` of `low` goes to a `-pro` model as `medium`, the lowest level those models take.

Streamed and non-streamed calls follow one routing rule. The provider sends a call to the Responses API when it goes to a Responses-only model (the `-pro` models, the codex models, `gpt-5.6-cyber` and the deep-research models) or when it is a GPT-5 or GPT-6 call carrying function tools, in `tools` or in a `customModelParams.tools` override, with or without an `effort`; everything else goes to Chat Completions. Chat Completions refuses function tools for these models unless `reasoning_effort` is `"none"`, and a call that names no effort runs at the model's default: `gpt-5.6-sol`, whose default is `medium` ([model page](https://developers.openai.com/api/docs/models/gpt-5.6-sol)), answers a tool call there with no `reasoning_effort` key with HTTP 400 "Function tools with reasoning_effort are not supported for gpt-5.6-sol in /v1/chat/completions. To use function tools, use /v1/responses or set reasoning_effort to 'none'." `gpt-5.5` defaults to `medium` too ([model page](https://developers.openai.com/api/docs/models/gpt-5.5)). Every GPT-5 model page (one per id at `https://developers.openai.com/api/docs/models/{id}`, listed on [Models](https://developers.openai.com/api/docs/models)) lists `v1/responses` as supported (read 2026-11-21), and the provider never sends `"none"` in its place. A fallback leg to a GPT-5 model carries no effort unless it pins one, so its tool calls take this route too. The route follows the model id on OpenAI's endpoint and on a `baseURL` alike, since a proxy in front of OpenAI meets the same refusal on Chat Completions, so a gateway that serves these models by their OpenAI ids must also serve `/responses`. On the Responses path, `responseFormat` travels as `text.format`, images in user turns and tool results travel as `input_image`, PDF `file` parts in user turns travel as `input_file` with their `file_id`, `filename` and `file_data` ([file inputs](https://developers.openai.com/api/docs/guides/pdf-files)), a `customModelParams.messages` override is what `input` is built from (the body carries no `messages` key), and a streamed call reports its usage on the final chunk. Responses takes no `stop`, no presence or frequency penalty and no message `name` (an input message is `content`, `role`, `phase` and `type`: [create a response](https://developers.openai.com/api/reference/resources/responses/methods/create)), so a call routed there that sets them, as options or as the `customModelParams` keys `stop`, `presence_penalty` and `frequency_penalty`, is answered without them and writes a debug line (`llm.option_ignored`, reason `stop_sequences`, `penalties` or `message_name`). The body that reference lists has no `seed`, `n`, `logit_bias` or `logprobs` either: those `customModelParams` keys are left off a Responses body too (reason `chat_only_param`). A chat output limit in `customModelParams` (`max_completion_tokens`, `max_tokens`) goes as `max_output_tokens`, and one under 16 goes as 16, which a call's [spend bound](../safety/COST_OPTIMIZATION.md#a-spend-budget-for-a-run-of-calls) counts. A `customModelParams.messages` override with an entry that is not a message object is refused with `RESPONSES_UNMAPPABLE_CONTENT`. A call that leaves `store` out goes there with `store: false` ([OpenAI response storage](../getting-started/HIGH_LEVEL_API.md#openai-response-storage)). A result marked `failed` throws `RESPONSES_FAILED`, whatever text it holds, with the usage it reported in `details.usage`. A streamed one throws only while no text, refusal or tool call has gone out: a stream that fails after one went out ends with a final chunk that carries the error (`error.type` `response_failed`) and that usage instead, so the partial answer stays with the caller. A non-streamed one whose error code is retryable (`server_error`, `server_is_overloaded`, `rate_limit_exceeded`, `vector_store_timeout`) comes with a 200 and is sent again while the call has attempts left, as a 5xx is, and the provider reports that attempt as the success its status was; the usage it reported, priced as its own request, is added to the result the call returns, or to the error it ends with in `details.usage` (an answer with no output items among them, whose `INVALID_RESPONSE` carries its body with `usage` in the provider's form), so two requests each below the long-context threshold are never priced as one above it. One marked `failed` with `rate_limit_exceeded` rests its pooled key as a 429 does, and the retry goes out with the key the pool draws next: a usable one, or, when every key rests, the one whose rest ends soonest ([Key rotation](../KEY_ROTATION.md)). A message part Responses cannot carry, such as audio, fails a call that has no Chat Completions route (a Responses-only model, a GPT-5 or GPT-6 tool call) with `RESPONSES_UNMAPPABLE_CONTENT`, before anything is sent. OpenAI shut down `o1`, `o1-pro`, `o3-mini` and `o4-mini` on 2026-10-23 and ends `o3` and `o3-pro` on 2026-12-11 (the table above).

When the model refuses a request, OpenAI's response carries a refusal message ([refusals](https://developers.openai.com/api/docs/guides/structured-outputs#refusals-with-structured-outputs)). On Chat Completions it is `message.refusal`, which the guide's example shows beside `finish_reason: "stop"`, and a stream sends it as `delta.refusal` ([chunk reference](https://developers.openai.com/api/reference/resources/chat/subresources/completions/streaming-events)). On the Responses API it is a message content part of type `refusal`, which the guide's example shows in a `completed` response, and a stream sends it in `response.refusal.delta` events ([streaming events](https://developers.openai.com/api/reference/resources/responses/streaming-events)). The provider keeps the message on both paths, streamed or not, in the choice's `refusal` field, beside the finish reason OpenAI gave (`stop` for a whole refusal). The field is set only when the model refused, so it is what tells a refusal from an empty answer. A Responses `refusal` part with an empty message is a refusal too, its `refusal` the empty string. So is a Chat Completions `refusal` field holding the empty string, whole or streamed; an empty one beside text or tool calls holds no refusal, and the answer is that text or those calls. When the answer also holds function calls, the choice keeps the finish reason `tool_calls` beside the message, and `generateText`, `streamText` and a GMI turn end the call on the refusal without running them. A Chat Completions stream that ends inside a refusal message, an empty one included, before a chunk that finishes the answer ends with an error chunk (`stream_truncated`), as a Responses stream cut before its terminal event does. A refusal the output cap cut off (`finish_reason: "length"`, or an `incomplete` response for `max_output_tokens`) keeps finish reason `length`, and `refusal` holds the piece that came: the guide's examples check for an incomplete response before they look for a refusal ([structured outputs](https://developers.openai.com/api/docs/guides/structured-outputs)). A streamed answer sends each piece in a chunk's `refusalDelta`, never in `responseTextDelta`, and the chunk that reports the finish reason holds the whole message. On a Responses stream the terminal response decides whether the answer holds a refusal and what it says, as the same response read whole does; the refusal deltas decide only when the terminal response carries no output. `generateText` and `streamText` keep the message in `refusal`, separate from the text. A whole message gives `stop`. A token cap gives `length` and a filter gives `content_filter`. In either case `refusal` keeps the part that arrived. A refusal is returned as a result: the call does not throw, and nothing is sent to a fallback provider. An answer the model did not refuse has no `refusal` field. A Responses stream that fails after a piece of a refusal message went out ends with a final chunk that carries the error, as one that fails after text does. The providers built on the OpenAI provider (Groq, xAI, Venice, bf16.ai, Together, Mistral, Opper, LiteLLM, MiniMax) keep a refusal message their endpoint sends in the same way.

`usage.costUSD` prices the input as the [prompt-caching guide](https://developers.openai.com/api/docs/guides/prompt-caching) does: `cached_tokens` at the model's cached-input rate (gpt-6-sol $0.20 against $2 input per MTok), and on GPT-5.6 and later `cache_write_tokens` at 1.25x input for the 30-minute lifetime and 2.5x for the 12-hour one, by the Responses API's `cache_write_tokens_details` split (a usage without the split is priced as 30-minute writes, the lifetime a request with no cache setting writes with); the rest of `prompt_tokens` at the input rate. Over 272,000 prompt tokens on a model with long-context pricing, every input rate doubles. The 12-hour count reaches the usage as `cacheCreationExtendedInputTokens`.

**OAuth support:** Use your ChatGPT subscription instead of an API key via the device code flow. See [OAuth Auth](./OAUTH_AUTH.md) for details.

### Anthropic

```bash
export ANTHROPIC_API_KEY=sk-ant-...
```

| Model | Context | Vision | Tool Calling | Notes |
|-------|---------|--------|-------------|-------|
| `claude-opus-5-5` | 1M | Yes | Yes | Recommended starting model ($4/$20 per MTok) |
| `claude-fable-5-2` | 1M | Yes | Yes | Most capable ($8/$40 per MTok) |
| `claude-fable-5-1` | 1M | Yes | Yes | Previous Fable ($10/$50 per MTok) |
| `claude-sonnet-5-5` | 1M | Yes | Yes | Current Sonnet ($2/$10 per MTok) |
| `claude-sonnet-5` | 1M | Yes | Yes | Near-Opus coding and agentic work ($2/$10 per MTok) |
| `claude-opus-5` | 1M | Yes | Yes | Previous Opus ($5/$25 per MTok) |
| `claude-sonnet-4-6` | 1M | Yes | Yes | Previous Sonnet ($3/$15 per MTok) |
| `claude-haiku-5-5` | 1M | Yes | Yes | Current Haiku ($0.10/$0.50 per MTok up to a 100K-token prompt) |
| `claude-haiku-4-5-20251001` | 200K | Yes | Yes | Previous Haiku ($1/$5 per MTok) |
| `claude-opus-4-5-20251101` | 200K | Yes | Yes | Legacy Opus, 64K output ($5/$25 per MTok) |

Reasoning-default models (`claude-opus-5-5`, `claude-fable-5-2`, `claude-fable-5-1`, `claude-sonnet-5-5`, `claude-opus-5`, `claude-fable-5`, `claude-sonnet-5`, `claude-opus-4-8`, `claude-opus-4-7`) reject `temperature` and `top_p` with HTTP 400; the provider drops both automatically for these models and sends adaptive thinking when a thinking budget is requested. `claude-haiku-5-5` rejects any non-default `temperature`, `top_p` or `top_k` too, so the provider drops `temperature` and `top_p` for it as well; it thinks adaptively by default, so a thinking budget sends no `thinking` block there. The same fields passed through `customModelParams` are dropped too (`top_k` as well on Claude Sonnet 5.5 and Claude Haiku 5.5, whose migration guides say to remove it), with a one-time warning. A `customModelParams.thinking` in the manual form, `{ type: 'enabled', budget_tokens }`, is sent as `{ type: 'adaptive' }` to the models after Claude Sonnet 4.6 (Opus 4.7 and later, Sonnet 5 and later, Haiku 5.5, Fable and Mythos), which answer the manual form with HTTP 400, with a one-time warning; `effort` sets how much they think. Claude Sonnet 4.6 and older models get it as passed. A `customModelParams.model` replaces the model on the wire, and the provider shapes the request (sampling, thinking, effort, `max_tokens` and caching) for that model rather than the one given. Claude Opus 5.5, Claude Sonnet 5.5, Claude Mythos 5.1 and the Fable models also reject a forced `tool_choice`, so the provider sends `auto` for them. A text call that names Anthropic and no model and forces a tool (`toolChoice: 'required'` or a named function) runs on `claude-sonnet-5` instead of the default `claude-sonnet-5-5`, so the tool stays required: Claude Sonnet 5 takes a forced choice and costs the same ([Sonnet 5.5 migration guide](https://platform.claude.com/docs/en/models/sonnet-5-5/migration-guide#forced-tool-use)). The one exception is a call that also turns thinking on (a thinking budget, which goes out as adaptive thinking): Anthropic refuses thinking together with a forced `tool_choice`, so the provider sends `auto` with a one-time warning, and the model may answer without calling the tool. Leave thinking off on a call whose tool must run. A call that names one of these models keeps it, and gets `auto`. a schema request on these models takes the native JSON output format (`output_config.format`, see Tool Calling Support below) when the schema fits the format's limits, and the provider's own schema block in the system prompt when it does not. The provider sends a forced `tool_choice` to every other Claude model when thinking is off, so a schema the format cannot carry goes to it as a forced tool call (Claude Haiku 5.5 among them, probed on 2026-10-19); with thinking on, Anthropic refuses a forced `tool_choice`, so that schema goes in the system prompt instead. Anthropic retired `claude-opus-4-20250514` and `claude-sonnet-4-20250514` on 2026-06-15 (the API answers 404 for both; the catalog keeps them as `deprecated`); a schema request on those two ids takes the forced tool.

Opus 5 and later, Sonnet 5 and later, Haiku 5.5, Fable and Mythos think by default. Pass `thinking: false` to turn thinking off: the provider sends `{ type: 'between_tools' }` on `claude-sonnet-5-5` and `{ type: 'disabled' }` on `claude-opus-5`, `claude-sonnet-5` and `claude-haiku-5-5`, and lowers `effort` to `high` on Sonnet 5.5, Opus 5 and Haiku 5.5, which turn thinking off only at that level or below; an `effort` passed through `customModelParams.output_config` is lowered the same way, and the rest of that `output_config` is sent as given. `claude-opus-5-5`, the Fable models and Mythos always think; `thinking: false` sends nothing there and logs a warning once. Older models think only when asked, so `thinking: false` leaves the field out. `effort` follows each model's ladder: `claude-opus-4-5` takes `low`, `medium` and `high`, `claude-opus-4-6` and `claude-sonnet-4-6` add `max`, and later models (`claude-haiku-5-5` among them) take all five levels; a level a model does not take is sent as `high`. `claude-haiku-4-5` takes no `effort`, so the provider leaves it out there. `generateObject` and `streamObject` take the same `thinking` and `effort` options and forward them unchanged; a structured call on a model that thinks by default needs `thinking: false` or room in `maxTokens` for the thinking.

`usage.costUSD` prices cache reads at 0.1x the input price, except Claude Opus 5.5 and Claude Sonnet 5.5 (0.05x) and Claude Fable 5.2 and 5.1 (0.025x), and cache writes at 1.25x for the 5-minute TTL and 2x for the 1-hour TTL, read from the response's `cache_creation` split; a response without the split is priced as 5-minute writes, the TTL a `cache_control` without `ttl` writes with. The 1-hour count reaches the call's usage as `cacheCreationExtendedInputTokens` (`cacheCreationExtendedTokens` on a `generateText()` or `streamText()` result), so a spend budget that prices the tokens itself (a model the catalog lacks, priced at a host's row) prices the two TTLs apart.

A call on the anthropic provider is sent to `ANTHROPIC_BASE_URL` when it is set (`https://api.anthropic.com` form, without `/v1`, as Anthropic's own SDKs read it), after the call's own `baseUrl` and the global default's, as `OPENAI_BASE_URL` routes the openai provider. A value with surrounding whitespace is read trimmed, trailing slashes are dropped before `/v1/messages` is appended, and an empty or whitespace-only value is unset. `AgentOS.create()` reads both variables, and the other providers' base-URL variables, the same way.

When Claude declines a request (`stop_reason: "refusal"`), the provider throws an `AnthropicProviderError` with code `content_filter`, whether the refusal came before any output or partway through it. The error carries `stop_details` and any partial text in `details`, and no tool call from the refused turn runs. `generateText` and `streamText` treat it like other content-policy errors: the fallback chain fires, and with `fallbackProviders: []` the call fails. A `streamText` refusal that arrives after text has streamed ends the stream with an `error` part and finish reason `error` instead of falling back, because the refused text has already reached the consumer. Refusals do not count toward the provider-health breaker.

### Google Gemini

```bash
export GEMINI_API_KEY=AIza...
```

The key travels in the `x-goog-api-key` header, never in the request URL, so proxy and access logs do not record it. A comma-separated list of keys is a key pool: a key that answers HTTP 429, or the 400 that names an invalid key, is taken out and the request moves to the next usable key at once; a streaming request marks the key and the next request draws another.

| Model | Context | Vision | Tool Calling | Notes |
|-------|---------|--------|-------------|-------|
| `gemini-3.1-pro-preview` | 1M | Yes | Yes | Most capable ($2/$12 per MTok, $4/$18 once the prompt passes 200K tokens) |
| `gemini-3.8-flash` | 1M | Yes | Yes | Newest Flash ($0.75/$3.75 per MTok through 2026-12-31, then $1.50/$7.50) |
| `gemini-3.5-flash-lite` | 1M | Yes | Yes | Current Flash-Lite ($0.30/$2.50 per MTok) |
| `gemini-2.5-pro` | 1M | Yes | Yes | Previous-generation Pro |

Google has retired `gemini-2.0-flash`, `gemini-2.0-flash-lite` and `gemini-1.5-pro`, and requests for them return HTTP 404. A request for `gemini-3.1-pro-preview` that returns 404 is retried once on `gemini-pro-latest`, within the call's `maxAttempts`: the alias gets the attempts the pinned request left, and with `maxAttempts: 1` the 404 ends the call. On `gemini-3.1-pro-preview`, `effort` sets the thinking level (`low`, `medium` or `high`; `xhigh` and `max` send `high`), and other models keep the API default. A `thinkingConfig` object passed through `customModelParams` takes precedence: `thinkingBudget` on Gemini 2.5, `thinkingLevel` on Gemini 3. With `thinkingConfig.includeThoughts`, the model's thought summaries come back on the provider's message as `reasoningText` (streamed as `reasoningTextDelta` chunks), apart from the answer; no provider sends them back. The shared `thinking` option is Anthropic's and Gemini ignores it. Gemini 3 requires its thought signature back on every tool-call turn; the provider captures and replays it, and sends Google's placeholder when a turn has none, such as a call made by another provider in a fallback chain.

Images go to Gemini in two ways. A data URL is sent inline, read as WHATWG Fetch reads it, and a request carries at most 100 MB of inline data counted in base64 ([Google's file limits](https://blog.google/innovation-and-ai/technology/developers-tools/gemini-api-new-file-limits/)). An https URL is sent as `fileData`, and Gemini fetches it itself, up to 15 MB a file ([file input methods](https://ai.google.dev/gemini-api/docs/file-input-methods)); the provider fetches nothing. An http URL, a malformed data URL and too much inline data are refused before the request, with HTTP status 400, so they count as the caller's error and not against Gemini's health. A prompt Gemini blocks (`promptFeedback.blockReason`) and an answer its filters stop with no content (`SAFETY`, `RECITATION`, `BLOCKLIST`, `PROHIBITED_CONTENT`, `SPII` and the `IMAGE_` reasons) throw a `content_filter` error that names the reason.

### Groq

```bash
export GROQ_API_KEY=gsk_...
```

`provider: 'groq'` without a model uses `llama-3.3-70b-versatile`. Groq shut that model and `llama-3.1-8b-instant` down for its free and developer plans on 2026-08-16 and serves them only under enterprise contracts, and it shut `mixtral-8x7b-32768` down on 2025-03-20 ([Groq deprecations](https://console.groq.com/docs/deprecations), read 2026-10-12). On other plans, name a model from [Groq's model list](https://console.groq.com/docs/models), such as `openai/gpt-oss-120b`, which Groq recommends in place of Llama 3.3 70B ($0.15 input and $0.60 output per 1M tokens on 2026-10-12):

```typescript
import { generateText } from '@framers/agentos';

const { text } = await generateText({
  provider: 'groq',
  model: 'openai/gpt-oss-120b',
  prompt: 'Hello',
});
```

Groq runs its models on its own LPU hardware; its model list gives each model's speed in tokens per second.

### Together AI

```bash
export TOGETHER_API_KEY=...
```

| Model | Context | Vision | Tool Calling | Notes |
|-------|---------|--------|-------------|-------|
| `meta-llama/Llama-3.3-70B-Instruct-Turbo` | 128K | No | Yes | Default |
| `openai/gpt-oss-120b` | 128K | No | Yes | Always reasons |
| `zai-org/GLM-5.3-Flash` | 1M | No | Yes | Thinking on by default |

Together serverless offers no embedding models.

### Mistral AI

```bash
export MISTRAL_API_KEY=...
```

| Model | Context | Vision | Tool Calling | Notes |
|-------|---------|--------|-------------|-------|
| `mistral-large-latest` | 256K | No | Yes | Mistral Large 3 (`mistral-large-2512`); the default |
| `codestral-latest` | 128K | No | Yes | Codestral (`codestral-2508`), for code |
| `mistral-small-latest` | 256K | No | Yes | Mistral Small 4 (`mistral-small-2603`) |

Each alias's model and context window are from its page in [Mistral's model list](https://docs.mistral.ai/models), read 2026-10-12.

### xAI (Grok)

```bash
export XAI_API_KEY=xai-...
```

`provider: 'xai'` without a model uses `grok-4.20-0309-non-reasoning` (cheap tier: `grok-4.3`).

| Model | Context | Tool Calling | Notes |
|-------|---------|-------------|-------|
| `grok-4.20-0309-non-reasoning` | 2M | Yes | Default text model |
| `grok-4.20-0309-reasoning` | 2M | Yes | Reasoning variant |
| `grok-4.3` | 1M | Yes | Cheap-tier default |
| `grok-4.6` | 500K | Yes | General-purpose chat and tools |
| `grok-4.7` | 500K | Yes | General-purpose chat and tools |

### Venice AI

```bash
export VENICE_API_KEY=...
```

`provider: 'venice'` talks to `https://api.venice.ai/api/v1` and defaults to `z-ai-glm-5-3-flash` (tool-capable). On every completion and stream call, `VeniceProvider` injects `venice_parameters: { include_venice_system_prompt: false }` unless configured otherwise (`includeVeniceSystemPrompt: true`) or overridden in `customModelParams.venice_parameters`. Other providers strip `venice_parameters` on failover.

| Model | Context | Tool Calling | Notes |
|-------|---------|-------------|-------|
| `z-ai-glm-5-3-flash` | 1M | Yes | Default tool-capable model |
| `z-ai-glm-5-3` | 1M | Yes | Long-context tool-capable model |
| `olafangensan-glm-4.7-flash-heretic` | 200K | Yes | Uncensored tool-capable model |
| `venice-uncensored-1-2` | 128K | No | Prose-only uncensored model |
| `venice-uncensored-role-play` | 128K | No | Prose-only role-play model |

### bf16.ai

```bash
export BF16_API_KEY=sk-bf16-v1-...
```

`provider: 'bf16'` talks to `https://api.bf16.ai/v1` and defaults to `deepseek/deepseek-v4.1-flash-uncensored` (cheap tier: `qwen/qwen4-35b-a3b-uncensored`). All active endpoints provide a 1M context window, 131K max output tokens, native tool calling, structured outputs (`json_schema` / `json_object`), and zero prompt retention. `BF16Provider` maps AgentOS's `effort` (`none`/`off` → `'off'`, `low`, `medium`, `high`, `xhigh`, `max`) and `thinking: false` onto `reasoning_effort`, preserves smart-router slugs (`bf16/auto`, `bf16/auto:fast`, `bf16/auto:coding`, `bf16/auto:reasoning`), and reads per-request USD cost from `X-BF16-Cost-USD` when reported. See [bf16.ai docs](https://bf16.ai/docs) and [bf16.ai models](https://bf16.ai/models).

```typescript
import { generateText } from '@framers/agentos';

const { text } = await generateText({
  provider: 'bf16',
  model: 'deepseek/deepseek-v4.1-flash-uncensored',
  prompt: 'Hello',
});
```

| Model | Context | Max Output | Vision | Tool Calling | Price (input / output, USD per 1M tokens) | Notes |
|-------|---------|------------|--------|--------------|-------------------------------------------|-------|
| `deepseek/deepseek-v4.1-flash-uncensored` | 1M | 131K | Yes | Yes | $0.0765 / $0.342 | Default text model |
| `deepseek/deepseek-v4.1-flash-uncensored-fast` | 1M | 131K | Yes | Yes | $0.108 / $0.405 | High-speed lane |
| `qwen/qwen4-35b-a3b-uncensored` | 1M | 131K | Yes | Yes | $0.058 / $0.34 | Cheap-tier default |
| `zai-org/glm-5.3-flash-uncensored` | 1M | 131K | Yes | Yes | $0.30 / $1.12 | Multimodal GLM Flash |
| `zai-org/glm-5.3-uncensored` | 1M | 131K | No | Yes | $1.35 / $4.20 | GLM flagship |
| `zai-org/glm-5.4-uncensored` | 1M | 131K | Yes | Yes | $2.00 / $4.40 | Multimodal GLM-5.4 (output is slower than GLM-5.3) |
| `moonshotai/kimi-k3.1-pro-uncensored` | 1M | 131K | Yes | Yes | $1.95 / $6.90 | Frontier multimodal |
| `bf16/auto` | 1M | 131K | Yes | Yes | Dynamic | Balanced smart router |
| `bf16/auto:fast` | 1M | 131K | Yes | Yes | Dynamic | Lowest-latency smart router |
| `bf16/auto:coding` | 1M | 131K | Yes | Yes | Dynamic | Code and tool-adherence router |
| `bf16/auto:reasoning` | 1M | 131K | Yes | Yes | Dynamic | Reasoning-capable smart router |

bf16.ai does not publish an embeddings endpoint.

### OpenRouter

```bash
export OPENROUTER_API_KEY=sk-or-...
```

OpenRouter is a multi-provider proxy that routes to 200+ models. Specify the
model using the `provider/model` format:

```typescript
import { agent } from '@framers/agentos';

const myAgent = agent({
  provider: 'openrouter',
  model: 'anthropic/claude-sonnet-5.5',
});
```

Popular OpenRouter models:
- `openai/gpt-6.2-sol`
- `anthropic/claude-sonnet-5.5`
- `google/gemini-3.8-flash`
- `meta-llama/llama-3.3-70b-instruct`

`provider: 'openrouter'` without a model uses `openai/gpt-6-luna`, and so does
a persona that names no model on an `AgentOS` runtime whose default provider is
OpenRouter, unless the runtime's `gmiManagerConfig.defaultGMIBaseConfigDefaults`
names another model. Name the model for a stronger one. No OpenRouter host of a
GPT-6 model takes `temperature`, `topP`, `stopSequences` or the penalties, so
the provider leaves them out for one.

`effort` reaches the OpenAI reasoning models on OpenRouter (`openai/o*`,
`openai/gpt-5*`, `openai/gpt-6*`, and their `~openai/` aliases) as
`reasoning: { effort }`, streamed or not, tool calls included. Each of the
five levels goes as given: OpenRouter maps a level the model does not take to
the nearest one it does
([Reasoning Tokens](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens)).
Setting `thinking: false` on OpenRouter hybrid-reasoning slugs (`deepseek/deepseek-v4*`,
`deepseek/deepseek-v3.2*`, `x-ai/grok-4.20*`) sends `reasoning: { enabled: false }`
unless `customModelParams.reasoning` or `customModelParams.reasoning_effort` is
set; always-reasoning slugs such as `x-ai/grok-4.7` and `z-ai/glm-5.4` never
receive `reasoning: { enabled: false }`.
Other models get no `reasoning` field from `effort`; on Anthropic models
OpenRouter would turn it into a thinking budget sized from `max_tokens`. A
`reasoning` object or a `reasoning_effort` passed through `customModelParams`
takes the place of the one `effort` or `thinking: false` sets, for any model (OpenRouter refuses
`reasoning_effort` beside a different `reasoning.effort`), and a
`customModelParams.model` is the model that decides.

### Requesty

```bash
export REQUESTY_API_KEY=...
```

Requesty is an OpenAI-compatible gateway at `https://router.requesty.ai/v1`
(`REQUESTY_BASE_URL` overrides it). Name models as `vendor/model`:

```typescript
import { agent } from '@framers/agentos';

const myAgent = agent({
  provider: 'requesty',
  model: 'anthropic/claude-sonnet-5-5',
});
```

`provider: 'requesty'` without a model uses `openai/gpt-6.2-sol`. `effort`
reaches the OpenAI reasoning models as `reasoning_effort`, except beside
function tools. The GPT-6 models refuse `temperature`, `topP`, `stopSequences`
and the penalties, and an earlier reasoning model refuses `temperature` and
`topP` once `effort` is set, so the provider leaves those out.

Requesty allows 60 seconds per attempt for a whole answer, including the
body, and 180 seconds to open a stream and for each wait for the next
event. Set `requestTimeout` on a call to override its default. On a stream
the same limit applies to each read, starting again when data arrives.
An idle stream ends with `REQUEST_TIMEOUT`.

### Opper

```bash
export OPPER_API_KEY=...
```

Opper is a European AI gateway with an OpenAI-compatible API at
`https://api.opper.ai/v3/compat` (`OPPER_BASE_URL` overrides it). Name a
model by its bare name, which Opper routes to any provider that serves it, or
as `vendor/model` to pin one route:

```typescript
import { agent } from '@framers/agentos';

const myAgent = agent({
  provider: 'opper',
  model: 'claude-sonnet-4-6',
});
```

`provider: 'opper'` without a model uses `gpt-6.2-sol`, which takes no
`temperature`, `topP`, `stopSequences` or penalties: the provider leaves them
out. Keys are created at
[platform.opper.ai](https://platform.opper.ai), and the models are listed at
[opper.ai/models](https://opper.ai/models).

A `vendor/model` id goes to Opper when the call names Opper, with
`provider: 'opper'` or as `opper:anthropic/claude-sonnet-4-6`. Without a
provider, a prefix that is a provider id agentos knows names that provider,
as it does for an OpenRouter or Requesty id, so `anthropic/claude-sonnet-4-6`
alone goes to Anthropic. In an AgentOS runtime whose provider manager has
Opper as its default provider (`isDefault: true`), a `vendor/model` id with
no provider goes to Opper instead, never to the vendor's own provider and its
key, and a bare id that Opper's catalog and another provider's both list,
such as `gpt-6.2-sol`, goes to Opper as the default.

`OPPER_API_KEY` and a `setDefaultProvider()` key for Opper go only to Opper's
own root, to `OPPER_BASE_URL` or to the global default's `baseUrl`: a call
that names a `baseUrl` of its own passes its own `apiKey` with it, or is
refused before any request. `OPPER_BASE_URL` and a configured `baseURL` must
use https; plain http is accepted only for `localhost` or `127.0.0.1`, and any
other is refused before the key is sent. `OPPER_API_KEY` can hold several keys
separated by commas; chat calls and `embedText()` each send one key of the pool
per request, ordered by `AGENTOS_KEY_POOL_STRATEGY_OPPER`.

A `vendor/model` id is judged by its model name for the request's parameters:
`openai/gpt-5-mini` gets the `reasoning_effort` and `max_completion_tokens`
that `gpt-5-mini` gets, and its catalog entry (`anthropic/claude-sonnet-4-6`
has `claude-sonnet-4-6`'s context window), while the request names the id
whole. A Gemini model's thought signature on a tool call, which Opper returns
as `extra_content.google.thought_signature`, is kept on the call
(`thoughtSignature`) whole or streamed, and sent back in that shape on the
next turn, so a Gemini thinking model accepts the request that carries the
tool's result.

A call's `usage.costUSD` is the cost Opper reported for it: the
`X-Opper-Cost` response header on an answer read whole, or the `cost` on a
streamed answer's usage chunk
([Opper's OpenAPI document](https://api.opper.ai/v3/openapi.yaml)). An answer
that reports none has no cost: Opper bills the rate of the route that served
the call, which OpenAI's price table does not hold. Retries, malformed
streams and the other transport events are logged under the provider
`opper`.

### Voight

```bash
export VOIGHT_API_KEY=vk_...
```

Voight is a gateway with an OpenAI-compatible API at
`https://gateway.voight.xyz/v1` ([Voight's quickstart](https://docs.voight.xyz/gateway/quickstart)).
It names models `maker/model`:

```typescript
import { generateText } from '@framers/agentos';

const { text } = await generateText({
  provider: 'voight',
  model: 'qwen/qwen4-35b-a3b',
  prompt: 'Summarize this changelog in three lines.',
});
```

`provider: 'voight'` without a model uses `z-ai/glm-5.4` (cheap tier:
`qwen/qwen4-35b-a3b`). The provider lists a few models with their
capabilities; any other id at [voight.xyz/models](https://voight.xyz/models)
can be passed as `model`. Keys are created at
[dashboard.voight.xyz/keys](https://dashboard.voight.xyz/keys).

A `maker/model` id goes to Voight when the call names Voight, with
`provider: 'voight'` or as `voight:qwen/qwen4-35b-a3b`. An `effort` is not
translated for Voight, since its models take different levels: pass the
model's own field in `customModelParams`, such as
`{ reasoning_effort: 'low' }`. Reasoning tokens count toward `maxTokens`.

Voight's model list is public and answers any key, so `initialize()`,
`checkHealth()` and the key pool's recheck of a refused key ask `GET /key`,
which answers 401 to a key Voight does not accept. `VOIGHT_API_KEY` can hold
several keys separated by commas, ordered by
`AGENTOS_KEY_POOL_STRATEGY_VOIGHT`.

A call's `usage.costUSD` is the cost Voight reported for it in `usage.cost`,
which a streamed answer carries in its last chunk. An answer that reports none
has no cost. A Gemini model's thought signature on a tool call is kept and
sent back on the next turn, as it is for [Opper](#opper). Voight publishes no
embeddings endpoint.

### LiteLLM

[LiteLLM](https://docs.litellm.ai/) is a proxy you host; it exposes the models
you configure on it through an OpenAI-compatible API. AgentOS reaches it with
`provider: 'litellm'` and three explicit fields, because it reads no
environment variable for this provider and has no default model for it:

```typescript
import { generateText } from '@framers/agentos';

const { text } = await generateText({
  provider: 'litellm',
  model: 'anthropic/claude-sonnet-5-5',     // a model name your proxy serves
  apiKey: process.env.LITELLM_API_KEY,      // the proxy's master or virtual key
  baseUrl: 'http://localhost:4000/v1',      // the default when omitted
  prompt: 'Hello',
});
```

`provider: 'litellm'` without `model` throws `Unknown provider "litellm"`, and
without `apiKey` it throws `No API key for litellm`. The provider class has a
default model of its own, `gpt-6-luna`, used only when the class is driven
directly without a model id; `generateText()`, `streamText()` and `agent()`
never reach it. LiteLLM is not part of
auto-detection or of the auto-built fallback chain; add it to
`fallbackProviders` with its `model`, `apiKey` and `baseUrl` to use it as a
fallback.

### Ollama

```bash
export OLLAMA_BASE_URL=http://localhost:11434
```

Run any open model locally. No API key, no cost, full privacy.
[Running Muse Glimmer 1.5 Locally](./MUSE_GLIMMER_LOCAL.md) takes one open-weights model from hardware to a working call, with context length, images, tools and a hosted fallback.

```bash
# Pull models manually
ollama pull llama3.2
ollama pull codellama
ollama pull dolphin-mixtral
```

| Model | Parameters | Context | Tool Calling | Notes |
|-------|-----------|---------|-------------|-------|
| `llama3.2` | 3B/8B | 128K | Partial | General-purpose |
| `codellama` | 7B/13B/34B | 16K | No | Code-optimized |
| `dolphin-mixtral` | 8x7B | 32K | No | Uncensored |
| `mistral` | 7B | 32K | Partial | Fast |
| `phi3` | 3.8B | 128K | No | Small, fast |

---

## Programmatic Configuration

### Provider + Model + Auth

The agent factory accepts `provider`, `model`, `apiKey`, and `baseUrl`
directly. There is no separate `LLMProviderConfig` type — these fields live
on [`AgentOptions`](https://github.com/framerslab/agentos/blob/master/src/api/agent.ts) (and on [`BaseAgentConfig`](https://github.com/framerslab/agentos/blob/master/src/api/types.ts), so every sub-agent in an
`agency()` roster takes the same fields).

```typescript
import { agent } from '@framers/agentos';

const myAgent = agent({
  provider: 'anthropic',
  model: 'claude-sonnet-5-5',
  apiKey: process.env.ANTHROPIC_API_KEY,        // optional override
  baseUrl: undefined,                           // optional custom base URL
});
```

### Per-Call Overrides

`generate()` and `stream()` accept the same provider/model fields as a
per-call override on top of the agent's base config — useful for sending one
specific question through a different provider:

```typescript
const result = await myAgent.generate(
  'Run this complex analysis as a one-off.',
  {
    provider: 'openai',
    model: 'gpt-6.2-sol',
  },
);
```

### Operation id across retries

`OpenAIProvider`, `AnthropicProvider`, `OpenRouterProvider` and `RequestyProvider` can send each call's operation id in a header you name. A server in front of the provider, such as a proxy that meters spend, reads it to tell a retry of a call from a new call.

```bash
# Every request from these providers carries x-operation-id: <uuid>
export AGENTOS_OPERATION_ID_HEADER=x-operation-id
```

```typescript
import { AnthropicProvider } from '@framers/agentos/core/llm/providers/implementations/AnthropicProvider';

const anthropic = new AnthropicProvider();
await anthropic.initialize({
  apiKey: process.env.ANTHROPIC_API_KEY!,
  baseURL: 'https://proxy.example.com',
  operationIdHeader: 'x-operation-id', // wins over AGENTOS_OPERATION_ID_HEADER
});
```

- The provider makes the id, a UUID, once before a call's first attempt, unless the call names its own in the `operationId` option. Every [retry of the same request](../getting-started/HIGH_LEVEL_API.md#attempts) sends the same value, including a retry after an Anthropic stream ends early and a hop to another key of the pool.
- The next call gets a new id. So does a request sent again with a changed body: the request `generateObject` sends again with a raised token budget after a truncated answer, and OpenRouter's schema request sent again without its schema, which keeps a call's own `operationId` when it names one.
- On a `SpendBudget` with a spend meter, the generation helpers and a launched team's seats pass each provider call the operation id its reservation is under, so the header carries the id the meter holds the call by ([Cost Optimization](../safety/COST_OPTIMIZATION.md#a-spend-budget-for-a-run-of-calls)). `embedText()` sends its requests itself and puts that id on each of them, in the header `AGENTOS_OPERATION_ID_HEADER` names.
- Streamed calls, embeddings (OpenAI, OpenRouter and Requesty), key probes and the OpenRouter and Requesty health checks carry the header too. Each probe request has an id of its own. An embeddings call that names an `operationId` sends it in place of the id the provider makes.
- `GeminiProvider` sends the header on embeddings only, and only when the call names an `operationId`, which it sends on every batch and retry, under its `operationIdHeader` or else the name `AGENTOS_OPERATION_ID_HEADER` gives. Its completions send none.
- Requesty reads `AGENTOS_OPERATION_ID_HEADER` at each call. The other providers let you override it with `operationIdHeader` in their config. A blank value counts as unset. With neither, no header is sent.
- On OpenAI, the id replaces a `customHeaders` entry of the same name in any case (`X-Operation-Id` for `x-operation-id`), so each request carries one value. The other custom headers are sent as before.
- A name that is not an HTTP header name, or one the provider sets itself (`Authorization`, `x-api-key`, `x-goog-api-key`, `Content-Type`, `anthropic-version`, `anthropic-beta`, `OpenAI-Organization`, `HTTP-Referer`, `X-Title`, `User-Agent`), is refused with a `RangeError` before anything is sent: by the provider's `initialize()`, by each call, and by `probeApiKey()` and so `probeProviderKey()`. A key probe answers for the key; a refused name is the host's error, so the probe rejects rather than answering `unknown`.

---

## Adding a Custom Provider

[`AIModelProviderManager`](https://github.com/framerslab/agentos/blob/master/src/core/llm/providers/AIModelProviderManager.ts) builds providers from a fixed list of ids, skips
an id it does not know, and has no method that registers another
[`IProvider`](https://github.com/framerslab/agentos/blob/master/src/core/llm/providers/IProvider.ts) class. There are three ways to reach a model the list
does not cover:

1. **An OpenAI-compatible endpoint.** Point the `openai` provider at it with
   `baseUrl` (or `OPENAI_BASE_URL`):

   ```typescript
   import { generateText } from '@framers/agentos';

   const { text } = await generateText({
     provider: 'openai',
     baseUrl: 'https://llm.internal.example.com/v1',
     apiKey: process.env.INTERNAL_LLM_KEY,
     model: 'my-model',
     prompt: 'Hello',
   });
   ```

   The endpoint must answer `GET /models`: the provider lists the models when
   it initializes, and a listing that fails fails the call. A `baseUrl` that
   is empty or whitespace alone is unset: `OPENAI_BASE_URL` applies, and with
   neither the request goes to `https://api.openai.com/v1`; no request is
   built on a blank base.

   For streaming, end each event with a blank line and flush it right away so callers see each piece as it arrives (LF, CRLF and CR all work, with or without a space after `data:`).

2. **A gateway.** [OpenRouter](#openrouter), [Requesty](#requesty),
   [Opper](#opper), [Voight](#voight) and a self-hosted [LiteLLM](#litellm) proxy each put many
   vendors behind one provider id.

3. **A new provider in AgentOS.** Implement `IProvider` (`providerId`,
   `isInitialized`, `initialize()`, `generateCompletion()`,
   `generateCompletionStream()`, `generateEmbeddings()`,
   `listAvailableModels()`, `getModelInfo()`, `checkHealth()`, `shutdown()`)
   next to the classes under [`src/core/llm/providers/implementations/`](https://github.com/framerslab/agentos/tree/master/src/core/llm/providers/implementations), add
   its id to the manager and its row to
   [`provider-rows.ts`](https://github.com/framerslab/agentos/blob/master/src/core/llm/providers/provider-rows.ts), and open a pull request.
   [Adding an LLM Provider](../contributing/new-provider.md) lists what a
   provider pull request must include.

The interface is importable for typing as
`import type { IProvider } from '@framers/agentos/core/llm/providers/IProvider'`.

---

## Provider Capabilities Detail

### Tool Calling Support

The Structured Output column is the provider-side enforcement that
`generateObject()` and a session's `responseSchema` request. `generateObject()`
also writes the schema into the system prompt on every provider. A session's
`responseSchema`, on either agent runtime, writes it there only when the
provider-side format carries no schema: on a provider whose entry is "None",
on an Anthropic model whose schema neither the JSON output format nor a forced
tool carries (a record schema on a model that refuses a forced tool choice), and
in JSON-object mode. Each fallback provider is checked for its
own format, and so is the provider a call is sent to: a session send that
`agent({ router })` moves to another provider or model is sent the format of
the provider and model it goes to, and the schema in its system prompt when
that format carries none, so a send moved from Anthropic to an OpenRouter
model goes out with OpenRouter's `json_schema` or JSON-object format rather
than an Anthropic payload OpenRouter does not forward. A call on Anthropic
with no Anthropic key or base URL goes to OpenRouter, whether the caller names
Anthropic, a router picks it or a fallback leg names it, and is sent
OpenRouter's format there, with the key and base URL a call that names
OpenRouter is sent with (a `setDefaultProvider()` default that names
OpenRouter, else `OPENROUTER_API_KEY` and `OPENROUTER_BASE_URL`). A fallback entry whose model id carries
another provider's prefix (`{ provider: 'anthropic', model:
'openrouter:anthropic/claude-sonnet-5.5' }`) is sent the format of the provider
the prefix names, and `onFallback`, the `llm.fallback_fired` line (its
`fallbackProvider` and `fallbackModel`) and the leg's hop in
`result.fallback.hops` name that provider and the model id after the prefix
(`openrouter`, `anthropic/claude-sonnet-5.5`). An Anthropic entry the
credential layer sends to OpenRouter (`{ provider: 'anthropic', model:
'claude-sonnet-5-5' }` with no Anthropic key or base URL and
`OPENROUTER_API_KEY` set) is sent under the slug OpenRouter's model list
gives it, the version dotted and any `-YYYYMMDD` release date dropped
(`claude-sonnet-5-5` as `anthropic/claude-sonnet-5.5`,
`claude-haiku-5-5` as `anthropic/claude-haiku-5.5`), and is named
that way, `openrouter` and `anthropic/claude-sonnet-5.5`, in both
`generateText()` and `streamText()`:
in `onFallback`, the `llm.fallback_fired`, `llm.fallback_succeeded` and
`llm.fallback_failed_after_output` lines and the hops; its breaker read is
OpenRouter's, its capability check judges `anthropic/claude-sonnet-5.5`, and
an `llm.fallback_skipped` line names the provider and model
(`fallbackProvider`, `fallbackModel`) the entry would have been sent as. An
excluded model (`routerParams.excludedModelIds`: a bare id, a
`provider:model` id, or a `provider/model` id whose prefix is a provider
agentos knows, read as that provider's model) skips every entry that names it
as written, as the model resolves (the provider's default for an entry with no
model, the id after a `provider:` or `provider/` prefix) or as it is sent; on
a gateway that names models `vendor/model` (OpenRouter, Requesty, bf16, Voight) the sent id
is also read after the vendor, and every id also without a `-YYYYMMDD` release
date and with a Claude version written in dashes, so an exclusion names a model
by either spelling: `claude-sonnet-5.5` (OpenRouter's) skips
`{ provider: 'anthropic', model: 'claude-sonnet-5-5' }` sent to Anthropic's own
API, and `claude-sonnet-5-5` skips `{ provider: 'openrouter', model:
'anthropic/claude-sonnet-5.5' }`. So `claude-sonnet-5-5` and `anthropic:claude-sonnet-5-5` skip
`{ provider: 'openrouter', model: 'anthropic/claude-sonnet-5-5' }`, `gpt-6-luna`
skips `{ provider: 'openrouter' }` (sent as `openai/gpt-6-luna`),
`anthropic/claude-sonnet-5-5` skips an Anthropic entry whether it is sent to
Anthropic or rerouted to OpenRouter, and `claude-haiku-5-5` skips
`claude-haiku-5-5` either way, while
`openrouter:anthropic/claude-sonnet-5-5` names OpenRouter's slug only and
does not skip an entry sent to Anthropic's own API. This holds in
`generateText()`, `streamText()` and the completion gateway, which all send a
fallback entry with its own `apiKey` and `baseUrl` when it has them (else the
environment's) and judge it on the route those give. An entry with its own key
or base URL whose model prefix names another provider (`provider: 'anthropic'`,
`model: 'openrouter:anthropic/claude-sonnet-5-5'`) is refused in all three, so
its credentials never go to the provider the prefix names, and the walk moves
to the next entry.
When a leg's own walk serves on a later entry, the outer
`llm.fallback_succeeded` and `llm.fallback_failed_after_output` lines name the
provider that served, in both walkers. The completion gateway's
`onHopSkipped` report names the entry as written (`provider`, `model`) and the
provider and model it would have been sent to (`sentAsProvider`,
`sentAsModel`), the names its `onFallback` and `onHopFailure` reports use. A send that goes to the agent's own provider and
model keeps the agent's format. `streamObject()`
sends no provider-side format for a Zod schema on any provider: the
schema travels in the system prompt only. A stored JSON Schema adds JSON-object
mode, as described below. All three validate the reply against
the caller's schema, and `send()` throws an `ObjectGenerationError` when the
reply is not matching JSON.

On Anthropic, `anthropicSchemaRoute(modelId, schema)`
([`model-strict-tool-use.ts`](https://github.com/framerslab/agentos/blob/master/src/core/llm/providers/model-strict-tool-use.ts))
picks one of three routes for the model and the schema. The native JSON output
format (`output_config.format` with `type: json_schema`) goes to every model
that has it (Opus 4.5 and later, Sonnet 4.5 and later, Haiku 4.5 and later,
Fable, Mythos) when the schema fits the vendor's limits: an object root with
properties, `additionalProperties: false` on every object (stamped on the wire
copy), no `$ref`, `oneOf`, `not` or record, at most 16 union-typed and 24
optional properties. `minLength`, `maxLength` and `pattern` go out as written;
`minItems` above 1, `maxItems`, numeric bounds and a `format` outside the
vendor's list are stripped from the wire copy, and the caller's Zod schema
re-validates the answer with every constraint. The model answers JSON in its
text block; the format rides with adaptive thinking and beside a direct
caller's tools, with no beta header, and the vendor's union-typed and optional
property limits count a direct caller's `strict: true` tools with the format's
schema. A forced tool call whose input is the schema, sent without `strict` and
with `tool_choice` forced on it, carries a schema the format cannot carry (a
record, say) on every model that accepts a forced tool choice, Claude Sonnet
4.6, Opus 4.5 to 4.8, Opus 5, Sonnet 4.5,
Sonnet 5, Haiku 4.5 and Haiku 5.5 among them. It carries every schema on Claude
Opus 4 and Claude Sonnet 4 (the May 2025 ids, retired on 2026-06-15), which have
no JSON output format. The call's input is the answer: it becomes the message's
JSON text and leaves `tool_calls`, so `generateText()`'s tool loop never runs it
as a tool. On a streamed call the text is the input as the model wrote it
(the streamed input deltas joined), so a key the model repeated reaches
`generateObject()`'s parse, which refuses it and asks again. A single-shot call
(`streamCompletions: false`) receives the input already parsed by the API, which
has kept only a repeated key's last value, and its text is that input written
out with `JSON.stringify`. A call to the tool a request forces by name (a
caller's `toolChoice: { type: 'function', function: { name } }`, as
`StructuredOutputManager`'s `function_calling` strategy sends) keeps its
arguments as the stream delivered them, for the same reason; every other call's
arguments are its parsed input written out.
A passthrough `customModelParams.tools` array replaces the schema
tool, so it must hold a tool of the schema's name for the forced choice to go
out; without one the schema rides the prompt. A passthrough `tool_choice` keeps
precedence too: one under which the model need not call the schema tool
(`auto`, `none`, another tool's name) sends the schema in the prompt, and `any`
keeps the forced tool, since under `any` the model calls a tool and writes no
text: a call to the schema tool is the answer, and a call to another tool stays
a tool call. The format and prompt routes send no schema tool,
so a passthrough `tool_choice` they leave with no tool on the wire is dropped.
When neither route carries the schema (such a schema on Claude Opus 5.5, Sonnet
5.5, Fable or Mythos 5.1, which refuse a forced tool choice), and when a request
on the forced-tool route turns thinking on, which a forced tool choice cannot
ride beside, the provider puts the schema into the system prompt itself as one
block after the caller's ("Answer with JSON only, matching this schema: ...")
and warns once per model and reason. The format also refuses a schema whose
compiled grammar is too large, a limit no count of the schema predicts (HTTP
400, "The compiled grammar is too large, which would cause performance issues.
Simplify your tool schemas or reduce the number of strict tools."): a schema
with many nested objects, arrays and enums can be refused inside the 16
union-typed and 24 optional properties. The provider then sends the same
request once more on the prompt route, with no `output_config.format` (a
passthrough one included) and no schema tool, and the rest unchanged; a system
prompt that states the schema already (generateObject's) gets no second copy.
The re-send is part of the call's `maxAttempts`: a call whose refused request
used every attempt (`maxAttempts: 1`) ends with the refusal. It remembers the
refusal for the process, keyed by the model on the wire and a hash of the
schema with any strict tools sent beside it, so later requests with that schema
on that model take the prompt route at once, and it
writes one `llm.schema_format_refused` line (the provider, the model, the
schema's name and the reason `grammar_too_large`; nothing of the prompt or the
key). Any other 400 reaches the caller as before. The schema tool is never sent clamped to
`auto`, and thinking moves only the forced-tool route: a request on the format
route keeps the format with thinking on. A request that enables citations
leaves the format, which the API refuses beside citations, for the forced tool,
or for the prompt on a model that refuses a forced choice. Every completion and
stream chunk of a schema request names the route it took (`schemaRoute`), and
one whose schema rode the prompt says `schemaInPayload: false`, so a completion
gateway lifts the answer from where the request put it. A cut-off answer
(`max_tokens`) keeps `finishReason: 'length'`, even when its JSON parses. The
API sends none of the input of a forced call the limit stops (the single-shot
response gives it `{}`, the stream one empty input delta; probed on 2026-10-19
on Claude Sonnet 4.6 and Haiku 5.5), so the provider answers that call with no
text, never a `{}` that would pass for an answer under a schema whose fields
are all optional, and answers a forced call cut mid-JSON with its raw input as
the text, in one request.
`generateObject()` raises its output budget and asks again when the answer does
not parse or validate, and returns one that does with `finishReason: 'length'`;
a completion gateway lifts nothing from a cut-off, and a session's `send()` on
the GMI runtime rejects naming the cut-off, whatever the JSON. Two cautions
from the vendor's page: a schema property that asks for the model's reasoning
may draw a refusal, and the capitalization of `enum` and `const` values is not
guaranteed, so `generateObject()` repairs an enum or literal value that differs
from the schema's only by case once before it spends a retry.

The Tool Choice column is what the provider does with the `toolChoice` option
(`'auto'`, `'none'`, `'required'`, or `{ type: 'function', function: { name } }`).
`generateText()` and `streamText()` both send it, on every step of the call: a
provider that honors a forced tool keeps calling it until `maxSteps`. It is not
sent in prompt tool mode, which has no field to force a tool with, nor on a call
whose tools the model router took off.

The Structured Output column is about a Zod schema. A stored JSON Schema is never sent as a strict format or a forced
tool: `generateObject()` and `streamObject()` write it into the prompt, with JSON-object mode on OpenAI, OpenRouter,
Opper, Voight, bf16.ai, Gemini, Mistral, xAI, Venice and Ollama.

| Provider | Structured Output | Tool Choice |
|----------|-------------------|-------------|
| OpenAI | `json_schema` with `strict: true` when the schema fits OpenAI's strict rules, otherwise JSON-object mode. Strict mode takes no optional property, so every property is required and each optional one accepts `null`. Before validation the reply readers drop a `null` only where the caller's schema takes the field's absence and refuses `null`; a `.nullable()` field keeps it | Sent as `tool_choice` |
| Anthropic | The native JSON output format (`output_config.format`) on every model that has it and whose schema fits its limits; a non-strict forced tool call whose input is the schema for a schema the format cannot carry on a model that accepts a forced choice, and for every schema on Claude Opus 4 and Sonnet 4; the provider's own schema block in the system prompt when neither carries the schema, and on the forced-tool route when the request turns thinking on, a passthrough `tools` drops the schema tool, or a passthrough `tool_choice` of `auto`, `none` or another tool's name lets the model skip it (the format route keeps the format with thinking on) | `'required'` is sent as `any` and a named function as `tool`; `'none'` is sent as `auto`. A model that rejects a forced choice gets `auto` |
| Gemini | `responseSchema` with JSON output | Not sent; the API default applies |
| OpenRouter | Strict `json_schema` when the schema fits, otherwise JSON-object mode. On a Claude model (`anthropic/...`), whose strict schema OpenRouter sends on to Anthropic's JSON output format, a strict schema over Anthropic's limits (16 union-typed parameters, each nullable property among them, and 24 optional ones) is sent in JSON-object mode, since Anthropic refuses it with an HTTP 400. When OpenRouter finds no endpoint that serves the strict schema (HTTP 404, "No endpoints found"), the request is sent once more in JSON-object mode with the schema written into its system prompt, unless the system prompt states a schema already. The same holds when a Claude model's endpoint refuses the strict schema as too large for Anthropic's grammar (HTTP 400, streamed or not, "Provider returned error" with Anthropic's "The compiled grammar is too large" in `metadata.raw`); that refusal is remembered for the process by model and schema, so later requests go in JSON-object mode at once, and it writes one `llm.schema_format_refused` line | Sent as `tool_choice`; the routed model decides |
| Requesty | None | Sent as `tool_choice`; the routed model decides |
| Opper | JSON-object mode | Sent as `tool_choice`; the routed model decides |
| Voight | Strict `json_schema` when the schema fits OpenAI's strict rules, otherwise JSON-object mode; the routed model decides how closely it is held to it | Sent as `tool_choice` |
| bf16.ai | Strict `json_schema` when the schema fits OpenAI's strict rules, otherwise JSON-object mode | Sent as `tool_choice` |
| Groq, Together, Mistral, xAI, Venice, LiteLLM | None | Sent as `tool_choice`; the vendor decides which values it accepts |
| Ollama | None | Not sent |
| Claude Code CLI, Gemini CLI | None | Written into the prompt as an instruction; `'none'` leaves the tool schemas out |

### Embedding Support

| Provider | Models | Dimensions | Batch Size |
|----------|--------|-----------|------------|
| OpenAI | `text-embedding-3-small`, `text-embedding-3-large` | 256–3072 | 2048 |
| Gemini | `gemini-embedding-001`, `gemini-embedding-2` | 3072 | 100 |
| Mistral | `mistral-embed` | 1024 | 512 |
| Ollama | `nomic-embed-text`, `mxbai-embed-large` | 768–1024 | 512 |

`embedText()` posts an OpenAI, OpenRouter, Mistral, Requesty or Opper call to that provider's own `/embeddings` endpoint, or to the base URL the caller set, so a key never goes to another provider's host. It refuses Anthropic, Groq, Together, xAI, Venice, bf16, Voight, MiniMax, the image providers and the CLIs before their key is read, and a provider id agentos does not know needs `baseUrl`. [embedText()](../orchestration/STRUCTURED_OUTPUT_API.md#embedtext) lists each provider's endpoint and the documentation it comes from.

---

## Related Documentation

- [Getting Started](../getting-started/GETTING_STARTED.md) — Initial setup and configuration
- [Cost Optimization](../safety/COST_OPTIMIZATION.md) — Budget management and routing
- [Architecture](../architecture/ARCHITECTURE.md) — System architecture overview
- [Structured Output API](../orchestration/STRUCTURED_OUTPUT_API.md) — `generateObject()` and `streamObject()`, and the format each provider is sent
- [API Key Rotation](../KEY_ROTATION.md): comma-separated key lists as a pool, the strategies, failover and probes, and which providers need a single key
- [CLI Error Codes](./CLI_ERROR_CODES.md): the errors the Claude Code and Gemini CLI providers raise
- [Running Muse Glimmer 1.5 Locally](./MUSE_GLIMMER_LOCAL.md): hardware, install routes and configuration for one local open-weights model

## Prompt caching

Provider-side prompt caching (Anthropic explicit breakpoints, OpenAI and
Gemini automatic, OpenRouter forwarding) is on by default with per-call
overrides — see [Prompt Caching](./PROMPT_CACHING.md).
