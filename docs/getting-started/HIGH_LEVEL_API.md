# API Reference

Everything is one import. Pick the function that fits your task:

```typescript
import {
  generateText, streamText,        // Text generation
  generateObject, streamObject,    // Structured output (Zod 4 or JSON Schema)
  generateImage, transferStyle,    // Image generation & style transfer
  removeBackground,                // Subject cut-out on a transparent PNG
  generateVideo, analyzeVideo,     // Video generation & analysis
  generateMusic, generateSFX,      // Audio generation
  performOCR,                      // Vision / OCR
  embedText,                       // Embeddings
  agent,                           // Multi-turn agent sessions
  agency,                          // Multi-agent teams
  probeProviderKey,                // Whether one API key works
} from '@framers/agentos';
```

## Quick Reference

| Function | What it does | Example |
|----------|-------------|---------|
| `generateText()` | One-shot text generation | `await generateText({ provider: 'openai', prompt: '...' })` |
| `streamText()` | Stream text in real-time | `for await (const d of streamText({...}).textStream) {}` |
| `generateObject()` | Check a reply against Zod 4 or JSON Schema | `await generateObject({ schema: storedSchema, prompt })` |
| `streamObject()` | Read partial values and check the final reply | `streamObject({ schema: storedSchema, prompt })` |
| `generateImage()` | Generate images (with character consistency) | `await generateImage({ provider: 'openai', prompt: '...' })` |
| `transferStyle()` | Restyle an image after a reference image, sending the provider both | `await transferStyle({ image: src, styleReference: ref, prompt: '...' })` |
| `removeBackground()` | Cut the subject out of an image onto a transparent PNG (fal BiRefNet) | `await removeBackground({ image: 'https://example.com/hero.png' })` |
| `generateVideo()` | Generate video from text/image | `await generateVideo({ prompt: '...' })` |
| `generateMusic()` | Generate music | `await generateMusic({ prompt: '...' })` |
| `performOCR()` | Extract text from images | `await performOCR({ imagePath: './doc.png' })` |
| `embedText()` | Generate embeddings | `await embedText({ input: ['hello'] })` |
| `agent()` | Multi-turn sessions with history, tools and hooks | `const a = agent({ provider: 'openai' })` |
| `gmi()` | `agent({ runtime: 'gmi' })`: sessions served by GMIs, with cognitive memory, sentiment tracking and metaprompts per profile | `const a = gmi({ provider: 'openai', cognition: 'full' })` |
| `souledAgent()` | Soul-file agent with the operator's `memory/` wiki and memory kept per user | `await souledAgent({ provider: 'anthropic', soul: '~/.agentos/agents/aria' })` |
| `agency()` | Multi-agent teams | `const team = agency({ agents: {...}, strategy: 'parallel' })` |
| `probeProviderKey()` | Whether one API key is live, out of credit, rejected or throttled, by its provider's billing probe | `await probeProviderKey({ provider: 'anthropic', apiKey })` |

All functions accept `provider` as a top-level key.

## Provider Resolution

### Calling Styles

Three styles for specifying provider and model:

```ts
// 1. Provider only: AgentOS uses the provider's default model for the task
await generateText({ provider: 'openai', prompt: '...' });

// 2. Provider and model
await generateText({ provider: 'anthropic', model: 'claude-sonnet-5-5', prompt: '...' });

// 3. One 'provider:model' string
await generateText({ model: 'anthropic:claude-sonnet-5-5', prompt: '...' });
```

### Where the key comes from

The same three ways the README's quick start shows: a key in the environment, a key passed in code, or one default set at startup. Way 1 runs as written with `ANTHROPIC_API_KEY` set; ways 2 and 3 are comments to swap in. The options are the same on `generateText()`, `streamText()` and `agency()`.

```js
import { agent, setDefaultProvider } from '@framers/agentos';

// 1. Key from the environment: ANTHROPIC_API_KEY exported, or in a .env file.
//    Leave out `provider` to use the first provider whose key is set.
const tutor = agent({
  provider: 'anthropic',
  instructions: 'You are a patient CS tutor.',
});

// 2. Provider, model and key in code, from any secret store:
// const tutor = agent({
//   provider: 'openai',
//   model: 'gpt-6.3-astra', // or model: 'openai:gpt-6.3-astra' with no provider
//   apiKey: process.env.MY_OPENAI_KEY,
//   instructions: 'You are a patient CS tutor.',
// });

// 3. One default set at startup, for every agent(), generateText() and streamText() call that names no provider or model:
// setDefaultProvider({ provider: 'anthropic', model: 'claude-opus-5-5', apiKey: process.env.MY_ANTHROPIC_KEY });
// const tutor = agent({ instructions: 'You are a patient CS tutor.' });

const first = await tutor.session('student-1').send('Explain recursion with an analogy.');
console.log(first.text);
```

An inline key wins over the default, and the default over the environment. When to use each way and where its key lives: [Getting Started, Environment Setup](./GETTING_STARTED.md#environment-setup).

### Provider Defaults

When you supply `provider` without an explicit `model`, AgentOS resolves the default model
for the requested task automatically:

| Provider                 | Type  | Text default               | Image default                    | Embedding default        | Env var                           |
| ------------------------ | ----- | -------------------------- | -------------------------------- | ------------------------ | --------------------------------- |
| `openai`                 | Cloud | `gpt-6.3-astra`            | `gpt-image-2.5-flare`            | `text-embedding-3-small` | `OPENAI_API_KEY`                  |
| `anthropic`              | Cloud | `claude-sonnet-5-5`        | —                                | —                        | `ANTHROPIC_API_KEY` (`ANTHROPIC_BASE_URL` for another endpoint) |
| `gemini`                 | Cloud | `gemini-3.8-flash`         | —                                | `gemini-embedding-2`     | `GEMINI_API_KEY`                  |
| `openrouter`             | Cloud | `openai/gpt-6-luna`        | —                                | —                        | `OPENROUTER_API_KEY`              |
| `claude-code-cli`        | Local | `claude-sonnet-5-5`        | —                                | —                        | `which claude`                    |
| `gemini-cli`             | Local | `gemini-3.5-flash`         | —                                | —                        | `which gemini`                    |
| `stability`              | Cloud | —                          | `stable-diffusion-xl-1024-v1-0`  | —                        | `STABILITY_API_KEY`               |
| `replicate`              | Cloud | —                          | `black-forest-labs/flux-1.1-pro` | —                        | `REPLICATE_API_TOKEN`             |
| `groq`                   | Cloud | `llama-3.3-70b-versatile`  | —                                | —                        | `GROQ_API_KEY`                    |
| `together`               | Cloud | `meta-llama/Llama-3.3-70B-Instruct-Turbo` | —                 | —                        | `TOGETHER_API_KEY`                |
| `mistral`                | Cloud | `mistral-large-latest`     | —                                | —                        | `MISTRAL_API_KEY`                 |
| `xai`                    | Cloud | `grok-4.20-0309-non-reasoning` | —                            | —                        | `XAI_API_KEY`                     |
| `venice`                 | Cloud | `z-ai-glm-5-3-flash`       | —                                | —                        | `VENICE_API_KEY`                  |
| `bf16`                   | Cloud | `deepseek/deepseek-v4.1-flash-uncensored` | —                   | —                        | `BF16_API_KEY`                    |
| `requesty`               | Cloud | `openai/gpt-6.2-sol`       | —                                | —                        | `REQUESTY_API_KEY`                |
| `opper`                  | Cloud | `gpt-6.2-sol`              | —                                | —                        | `OPPER_API_KEY`                   |
| `bfl`                    | Cloud | —                          | `flux-pro-1.1`                   | —                        | `BFL_API_KEY`                     |
| `fal`                    | Cloud | —                          | `fal-ai/flux/dev`                | —                        | `FAL_API_KEY`                     |
| `minimax`                | Cloud | `MiniMax-M3.1-Flash`        | `image-01`                       | —                        | `MINIMAX_API_KEY`                 |
| `ollama`                 | Local | `llama3.2`                 | —                                | `nomic-embed-text`       | `OLLAMA_BASE_URL`                 |
| `stable-diffusion-local` | Local | —                          | `v1-5-pruned-emaonly`            | —                        | `STABLE_DIFFUSION_LOCAL_BASE_URL` |

When neither `provider` nor `model` is given, AgentOS checks configured runtimes in order
(`OPENROUTER_API_KEY` → `OPENAI_API_KEY` → `ANTHROPIC_API_KEY` → `GEMINI_API_KEY` → `GROQ_API_KEY` → `TOGETHER_API_KEY` → `MISTRAL_API_KEY` → `XAI_API_KEY` → `VENICE_API_KEY` → `BF16_API_KEY` → `REQUESTY_API_KEY` → `MINIMAX_API_KEY` → `OPPER_API_KEY` → `which claude` → `which gemini` → `OLLAMA_BASE_URL`). An empty or whitespace-only `OLLAMA_BASE_URL` or `STABLE_DIFFUSION_LOCAL_BASE_URL` is unset, as the call reads it, so detection goes on to the next runtime. Or call `setDefaultProvider({ provider, apiKey })` once at boot to skip env vars entirely; every subsequent function inherits that default while still letting inline `apiKey` win when supplied.

MiniMax text requests default to `MiniMax-M3.1-Flash`; the current catalog also includes
`MiniMax-M4` and `MiniMax-M3`. All three accept image input and tools. Explicit model IDs, including saved
legacy or custom IDs, remain unchanged. Set `MINIMAX_API_KEY` and optionally
`MINIMAX_BASE_URL` (`https://api.minimax.io/v1` by default, or `https://api.minimax.cn/v1` for
China, the root [MiniMax's China documentation](https://platform.minimax.cn/docs/api-reference/text-openai-api)
names; the older China root `https://api.minimaxi.com/v1` is accepted too). For example:

```ts
await generateText({ provider: 'minimax', prompt: 'Explain this briefly.', effort: 'high' });
await generateText({ model: 'minimax:MiniMax-M4', prompt: 'Explain this briefly.', effort: 'high' });
```

M4 and Flash always use adaptive thinking. Their allowed `effort` values are `low`, `medium`,
`high`, `xhigh`, and `max`; omitting effort leaves the server default in place.
M4 and Flash reject `thinking: false` and `reasoning_split: false`. Flash also rejects `service_tier`.
Tool continuations preserve separate reasoning content, and image URL/data-URL parts
are forwarded through the Chat Completions API. See the
[MiniMax OpenAI API reference](https://platform.minimax.io/docs/api-reference/text-openai-api).
MiniMax image generation uses `image-01`, also when `setDefaultProvider()` names a MiniMax text
model such as `MiniMax-M3.1-Flash`: on the global root and on either China root, an image call drops
the chat model the default names and takes the provider's image model. A root counts as one in any
letter case of its scheme and host, as fetch lowercases them. An empty or whitespace-only `baseUrl`
on the call or the default is unset, so `MINIMAX_BASE_URL` applies as it does for a call with no
`baseUrl`: a MiniMax root there takes `image-01`, a custom endpoint there keeps the default's model,
and with no variable the call goes to the global root and takes `image-01` there too. MiniMax publishes no
embedding model, so the `minimax` provider and `embedText()` refuse an embedding request before
sending it; embed with another provider.

`embedText()` embeds on `openai`, `openrouter`, `mistral`, `requesty`, `opper`, `gemini` and `ollama`, each at its own endpoint or at the `baseUrl` you set, and sends a key to no other host. It refuses a provider with no embeddings (`anthropic`, `groq`, `together`, `xai`, `venice`, `bf16`, `minimax`, the image providers and the CLIs) before reading its key, and needs `baseUrl` for a provider id agentos does not know ([embedText()](../orchestration/STRUCTURED_OUTPUT_API.md#embedtext)).

### Inline API Keys

Every function accepts `apiKey` and `baseUrl` as top-level parameters, overriding the corresponding environment variable for that call:

```ts
// Pass apiKey directly — useful for multi-tenant apps, tests, or dynamic config
await generateText({
  provider: 'openai',
  apiKey: 'sk-my-specific-key',     // overrides OPENAI_API_KEY
  prompt: 'Hello world',
});

// Works on agent() and agency() too
const bot = agent({
  provider: 'anthropic',
  apiKey: process.env.CUSTOMER_KEY,  // per-customer key
  instructions: 'You are a helpful assistant.',
});
```

A `baseUrl` is read with surrounding whitespace removed, and one that is an empty or whitespace-only string is unset: the call reads the global default's URL, then the provider's base-URL variable, as it does with no `baseUrl`, and with none it goes to the provider's own endpoint. The same reading applies to the default's `baseUrl` and to the variable (`OPENAI_BASE_URL=` leaves OpenAI's own endpoint), so no request is built on a blank base, whose relative URL (`/chat/completions`) Node's fetch rejects and a browser's would resolve against the page's own origin, with the key. An `apiKey` or a `baseUrl` on a text, embedding or image call goes to the provider the call names: by `provider`, by a prefix on `model` (`openai:gpt-6-luna`, or `openai/gpt-6-luna` where `provider` names no other), or, on a call with neither, through a `setDefaultProvider()` default. A call that names none is refused before any request, since the key would go to the provider the environment picks. `transferStyle()` takes `provider` or a `provider:` prefix and never the default; `generateVideo()`, `generateMusic()` and `generateSFX()` take `provider` alone. A blank `baseUrl` names no endpoint, so it is not refused where a base URL meant for one provider would be: beside a `model` whose `provider:` prefix names another provider than `provider`, and on a call that names no provider, the call runs as it does with no `baseUrl`. A key there is still refused.

### Local Providers

Local providers don't require API keys — just a `baseUrl` (or the corresponding env var):

```ts
// Ollama — runs any GGUF model locally
await generateText({
  provider: 'ollama',
  model: 'llama3.2',
  prompt: 'Explain quantum entanglement simply.',
  baseUrl: 'http://localhost:11434', // or set OLLAMA_BASE_URL
});

// Anthropic fallback: if ANTHROPIC_API_KEY is unset but OPENROUTER_API_KEY is set,
// AgentOS automatically routes anthropic requests through OpenRouter.
```

## `generateText()`

```ts
import { generateText } from '@framers/agentos';

// Provider-first: AgentOS picks the default model for the provider.
const { text, usage } = await generateText({
  provider: 'openai',
  prompt: 'Summarize the TCP three-way handshake in 3 bullets.',
});

console.log(text);
console.log(usage.totalTokens);
```

`generateText({ tools })` and `streamText({ tools })` accept three forms:

- A named high-level tool map
- An [`ExternalToolRegistry`](https://github.com/framerslab/agentos/blob/master/src/api/runtime/externalToolRegistry.ts) (`Record`, `Map`, or iterable)
- A prompt-only `ToolDefinitionForLLM[]`

External registries are exposed to the model and executed when called.
Prompt-only `ToolDefinitionForLLM[]` are exposed to the model too, but if the
model calls one without an executor attached, AgentOS returns an explicit tool
error instead of silently no-oping.

Both calls take `toolChoice` (`'auto'`, `'none'`, `'required'`, or one tool by
name) and send it on every step; [what each provider does with
it](../features/LLM_PROVIDERS.md#tool-calling-support) differs.

In the native tool loop of either call, the model's next step receives a tool's
output as JSON. A tool that succeeds with no output, or with one JSON leaves out
(a function, a symbol, a `toJSON` that returns nothing), is sent as the empty
string's JSON (`""`) and recorded as a success. A tool whose output cannot be
written as JSON (a getter or a `toJSON` that throws, a cycle) fails with the
error the write threw, in the native loops and the prompt-tool loop alike, and
an agency seat's mask does not change that.

The same `tools` forms work on `agent({ tools })` and `agency({ tools })`.
When an agency-level tool set is combined with per-agent tools, AgentOS
normalizes both sides first and then merges by tool name, with the per-agent
tool winning on collisions.

Persist helper usage for later inspection:

```ts
import { generateText, getRecordedAgentOSUsage } from '@framers/agentos';

await generateText({
  provider: 'openai',
  prompt: 'Summarize QUIC in one sentence.',
  usageLedger: {
    enabled: true,
    sessionId: 'demo-session',
  },
});

const totals = await getRecordedAgentOSUsage({ enabled: true, sessionId: 'demo-session' });
console.log(totals.totalTokens);
```

### Finish reasons

Read `result.finishReason` from `generateText()`. For `streamText()`, read the stream to the end and then await `result.finishReason`. Both use the same `FinishReason` in native and prompt tool mode. `StreamFinishReason` is an alias.

| Reason | What happened |
|---|---|
| `stop` | The model finished, or the provider gave no known reason. |
| `length` | A token limit cut the answer short. |
| `tool-calls` | `maxSteps` ran out while the model was still calling tools. There is no final answer. |
| `content_filter` | A provider filter stopped the answer. Any text may be incomplete. |
| `other` | The provider stopped for another reason that leaves the answer unfinished, such as an invalid tool call. |
| `error` | The call failed. Read `fullStream` for the error part on a stream. |

Save the text as a finished answer on `stop` alone. If you switch over every reason, add cases for `content_filter` and `other`. Both functions and their usage events now report `tool_calls` as `tool-calls` and `max_tokens` as `length`. A filtered answer can arrive without a refusal message. Only `length` makes `generateObject()` raise the token budget on a retry.

### A refusal from the model

```ts
import { generateText } from '@framers/agentos';

const result = await generateText({
  provider: 'openai',
  prompt: 'Draft a reply to this message.',
});

if (result.refusal !== undefined) {
  console.log(result.refusal); // the model's refusal message
}
```

OpenAI can send a refusal message with a whole or partial answer. Check `result.refusal !== undefined` because the message can be empty. On Chat Completions, an empty refusal field beside text or tool calls means the model answered. A refusal message alone triggers no fallback.

`text` keeps only the text the model wrote beside the message in that reply. Otherwise it is empty, even after an earlier tool step wrote text. `streamText()` keeps the refusal out of the text stream. Read `textStream` or `fullStream` to the end, then await `result.refusal` and `result.finishReason`. GMI sessions return the message the same way.

A whole refusal gives `stop`. If a token cap or filter cut the message short, `refusal` holds the piece that arrived and `finishReason` is `length` or `content_filter`. The [usage event](../observability/OBSERVABILITY.md#a-refused-call) carries `refused: true`. A stream that breaks before the provider finishes the message ends on `error` and has no `refusal`.

See [OpenAI](../features/LLM_PROVIDERS.md#openai) for the provider fields. [Anthropic](../features/LLM_PROVIDERS.md#anthropic) throws an error with code `content_filter` when the model refuses.

These changes also affect callers that ignore `refusal`.

- **The runtime skips tool calls beside a refusal.** This applies to both tool modes, GMI sessions and runtime agency seats. Before, the tools ran and the loop lost the refusal.
- **`generateObject()` and an agent's `responseSchema` throw at once.** Before, the empty text of a refusal was sent back for repair, and the call threw after the last attempt or returned what a repair attempt wrote. A refusal is the model's answer, not JSON to repair.
- **A structured turn on the full runtime ends on a refusal.** With `structuredReply`, the turn ends with `GMI_STRUCTURED_OUTPUT_INVALID` and `refused: true` under `onExhausted: 'error'`, or returns `value: null` with `meta.valid: false` under `return_invalid`, with no repair request. Before, the empty text was sent back for repair, and the turn ended as invalid after the last attempt or returned what a repair attempt wrote.
- **A Chat Completions stream cut inside a refusal message is an error.** Before, a stream that ended inside a refusal, an empty one included, and before its finish chunk read as a finished, empty answer. It ends on the provider's `stream_truncated` error, which goes on to a fallback provider when one is set.
- **The output guards judge the refusal message.** With `guards` set, a guard that blocks the message stops a call that returned an empty reply before, and the call's usage event and root span say `finishReason` `'error'`. The message is text the model wrote, and it reaches the caller.
- **`streamText()` resolves `text` empty when its last step is refused.** Before, after a tool step that streamed text, `text` resolved to that earlier text, where `generateText()` returned the empty string.
- **Prompt tool mode reports a reply the output cap cut off as `'length'`.** Before, it reported `'stop'`, where the native tool loop reported `'length'`.
- **The usage event and root span of `streamText()` name the reason the call resolved to.** Before, after tool steps and a last step with no text, they said `'tool-calls'` while `finishReason` resolved to another reason.

### OpenAI response storage

```ts
import { generateObject, generateText } from '@framers/agentos';

await generateText({ provider: 'openai', prompt: 'Summarize this call.', store: false });
await generateObject({ provider: 'openai', schema, prompt: transcript, store: false });
```

`store` is sent to OpenAI as `store` on the request body, on `/v1/chat/completions` and `/v1/responses` alike. OpenAI's [migration guide](https://developers.openai.com/api/docs/guides/migrate-to-responses) says "Responses are stored by default. Chat completions are stored by default for new accounts. To disable storage when using either API, set `store: false`." `streamText()` takes it too. Every request the call makes carries the option, which covers each step of the tool loop, the planning request, each attempt of `generateObject()` and a fallback leg to OpenAI. Left out, a chat completion sends no `store` key and a Responses request sends `store: false`. The other providers ignore it, those built on the OpenAI provider (Groq, xAI, Venice, bf16.ai, Together, Mistral, Opper, LiteLLM, MiniMax) included: they leave it out of a chat completion to their own endpoint, and a call they send to `/responses` carries `store: false` whatever the call says. They leave it out since such an endpoint can refuse a field outside its schema (Mistral's chat completion request sets `additionalProperties: false` in its [OpenAPI document](https://docs.mistral.ai/openapi.yaml) and answers "Extra inputs are not permitted"). `customModelParams: { store: false }` reaches such an endpoint, for a gateway known to take the field. `ModelCompletionOptions.store` sets it on a direct `generateCompletion()` call.

### Guards on a call

```ts
import { GuardrailStopError, generateText } from '@framers/agentos';

const guards = {
  services: [hardBan, classifier],
  context: { userId: user.id, sessionId: thread.id, moderation: { surface: 'agent_turn' } },
};

try {
  const { text, guardReport } = await generateText({ provider: 'openai', prompt, tools, guards });
  show(text);
} catch (error) {
  if (!(error instanceof GuardrailStopError)) throw error;
  if (error.code === 'GUARDRAIL_UNAVAILABLE') askToRetry();
  else if (error.code === 'GUARDRAIL_HELD') queueForReview(error.hold?.reviewCode);
  else refuse(error.reasonCode);
}
```

`guards` enforces a host's guards on the call itself:

| Field | Meaning |
|---|---|
| `services` | The guards, in registration order. Each runs as `moderateContent()` runs it: closed unless its config says `failClosed: false`, with a deadline |
| `context` | The `GuardrailContext` every guard receives. `context.moderation` is checked as `moderateContent()` checks it |
| `mode` | `enforce` (default) applies every verdict. `dryRun` runs every guard, reports each verdict with `enforced: false` and changes nothing |
| `stages` | Any of `input`, `toolCalls` and `output`. Default: every stage some guard implements |
| `output` | `streamText()` only: `hold` (default) or `stream` (see [Guards on a stream](#guards-on-a-stream)) |
| `timeoutMs` | The deadline of a guard whose config sets none. Default 8000 |
| `onVerdict` | Called with each stage decision other than an allow, enforced or not. A callback that throws writes `guardrail.verdict_callback_failed`, and the verdict stands |

A `mode` other than `enforce` or `dryRun`, a `services` that is not an array or a `context.moderation` that fails its check is a `TypeError` before any guard runs: `generateText()` rejects with it and `streamText()` yields it as an `error` part.

The guards run in three stages:

- **Input, once, before the first provider request.** The call's own user turn is judged: `prompt`, else the last message when its role is `user`. A call whose messages end on another role has no input stage. The guards with `evaluateInput` read the turn's text and its images (a `data:` URL as its bytes, any other URL as a URL). A `BLOCK` stops the call before any request is made. A `BLOCK` whose evaluation carries a non-empty `replacementText` is the reply instead: no request is made, `text` is that text, `usage` is zero and `transcriptDelta` is empty. A rewrite sends the rewritten text in the turn's place; in multi-part content one text part takes the place of the text parts and the images stay. A text a guard removed (`modifiedText: null`) is sent as an empty turn, never as the original.
- **Tool calls, each one, in every tool loop.** The guards with `evaluateOutput` and `config.evaluateToolCalls: true` judge each call the model makes, in the native tool loop and the prompt-tool loop of every leg, on the arguments the model sent, before `onBeforeToolExecution` and before any approval gate. A refused call does not run and no hook sees it: the model reads `This tool call was refused by a guardrail.` as its result, with the guard's `reasonCode` when it gave one, and the loop goes on. In `streamText()` a call's `tool-call` part goes out after the guards passed it; a refused call shows as its `tool-result` part alone. A caller's `abortSignal` that fires while the guards are judging ends the call before any hook or tool runs. A hold refuses the call too. A refused tool call is not a stop.
- **Output, the whole reply, before the caller receives it.** A `BLOCK` stops the call. A `BLOCK` that carries a `replacementText` puts that text in the reply's place, and a rewrite replaces the reply, a rewrite of the reply's streamed pieces by a guard with `evaluateStreamingChunks` included. An empty reply is not judged. A [refusal message](#a-refusal-from-the-model) is text the model wrote, so it is judged as the reply is: a `BLOCK` stops the call, a `replacementText` or a rewrite is what `refusal` holds (the empty string when a rewrite removes the whole message, so the field goes on saying the model refused), and in a dry run it is judged and returned as it came. `streamText()` judges it once the stream has been read to its end, and a stop there is the stream's `error` part. A caller's `abortSignal` that fires while the guards judge the prompt, the reply or a refusal message rejects `generateText()` with the signal's reason; `streamText()` ends with an `error` part that carries it, before any held text goes out, and a refusal message is not delivered after it.

What decides a stage is what decides `moderateContent()`: a rule's `BLOCK`, else a hold, else a closed guard's failure, else a `FLAG`. A screen with `sequential: true` answers first, as it does there.

A stop rejects with `GuardrailStopError`:

| Field | Meaning |
|---|---|
| `code` | `GUARDRAIL_BLOCKED` (a rule), `GUARDRAIL_HELD` (held for a person's review; `hold` is set) or `GUARDRAIL_UNAVAILABLE` (nothing but a closed guard that threw, ran late or answered no recognised action decided it) |
| `stage` | `input`: no request was made. `output`: the reply was withheld |
| `reasonCode`, `guardrailId`, `hold` | The deciding evaluation's |
| `report` | The call's report, below |
| `usage` | What the call had spent, on the output stage |

Its message is one fixed sentence: it holds no guard's reason, no prompt and no reply. The input and output stages run once per call, outside the fallback chain, so a stop is not retried on a fallback provider and does not count against a provider's health.

`result.guardReport`, and `error.report` after a stop:

| Field | Meaning |
|---|---|
| `mode` | `enforce` or `dryRun` |
| `input`, `output` | Each stage's evaluations, as `toModerationEvaluation()` reports them. After a block, `output` holds what every guard that ran answered, the guards before the one that blocked included |
| `toolCalls` | `{ toolCallId, toolName, evaluations }` for each judged call. `toolCallId` is the call's own number, `tc_<step>_<index>` (the step from 1, the index from 0 in the order the model listed the step's calls), never the provider's or the model's id. `toolName` is the registered tool's name, or `unregistered` when the model named no tool of the call's list |
| `result` | `passed`, `sanitized` (a guard rewrote the input or the reply), `replaced` (a fixed reply took its place) or `stopped` |

The report carries codes, ids and scores: no guard's `reason`, no prompt, no reply and no call id from a provider. An evaluation's `metadata` is the guard's own and passes through as the guard wrote it, as in `moderateContent()`.

After a reply was rewritten or replaced, `text` is what the caller receives and the last assistant entry of `transcriptDelta` holds that text, so a next turn built from the delta never sends what a guard took out. When the reply ended the call, that entry is the delta's last, `{ role: 'assistant', content: <that text> }`. When `maxSteps` ended the call on a tool step, the reply is that step's text: its assistant entry keeps its tool calls and holds the delivered text, and the step's tool results follow it. After the input was rewritten, the delta's user turn is the rewritten one, as it was sent.

`onVerdict` receives one verdict per stage decision: `stage` (`input`, `toolCall` or `output`), `action`, `enforced`, `unavailable`, `guardrailId`, `reasonCode`, `hold`, and on a tool call `toolCallId` and `toolName`. On the output stage `originalText` and `finalText` hold the reply as the guards judged it and as the caller receives it, so a host keeps them out of its logs. Each verdict also writes one `guardrail.verdict` line ([Logging](../observability/LOGGING.md#guardrail-events)).

With `mode: 'dryRun'` every guard runs as it does in enforcement and every verdict reaches `onVerdict` with `enforced: false`; the input is sent as given, tools run and the reply is returned as the model wrote it.

## `streamText()`

```ts
import { streamText } from '@framers/agentos';

const result = streamText({
  provider: 'openai',
  prompt: 'Stream a short explanation of how TLS differs from TCP.',
});

for await (const delta of result.textStream) {
  process.stdout.write(delta);
}

console.log(await result.text);
```

### Guards on a stream

`streamText()` takes the same `guards` as [`generateText()`](#guards-on-a-call), and `result.guardReport` resolves to the report when the stream ends.

- **`output: 'hold'`** (the default). No text part is delivered before the output guards have judged the whole reply; tool calls and the other parts pass as they come. A stop yields no text part and one `error` part carrying the `GuardrailStopError`; `await result.text` is the empty string and `finishReason` is `error`.
- **`output: 'stream'`.** Text flows as it arrives, and only a guard with `evaluateStreamingChunks` can stop it mid-stream. The final guards still judge the whole reply: a `BLOCK` arrives as an `error` part after the text, one that carries a `replacementText` included, since the text is already out and nothing can take its place. A rewrite is reported with `enforced: false` and not applied.

`text` resolves with what was delivered and nothing else when a guard stopped, replaced or rewrote the reply; when they passed it, `text` resolves as it does for the same call without guards (the last step's text). An input stop ends the stream the same way, before any request. The `error` part is in `fullStream`: a caller that reads `textStream` alone sees the text stop and no error, so it also reads `finishReason` or `guardReport`. In a dry run the reply streams as it arrives, the output guards judge it whole once it was delivered, and `text` resolves as it does for the same call without guards (the last step's text).

## `generateObject()` and `streamObject()`

Both functions infer the result type from a Zod 4 schema. A [stored JSON Schema](../orchestration/STRUCTURED_OUTPUT_API.md#stored-json-schema) gives a checked value of type `unknown`. Narrow it before using a field.

```ts
import { generateObject, streamObject, type JsonSchemaObject } from '@framers/agentos';

const storedSchema: JsonSchemaObject = {
  type: 'object',
  required: ['city'],
  properties: { city: { type: 'string' } },
};
const input = { provider: 'openai', schema: storedSchema, prompt: 'Which city is the Eiffel Tower in?' };
const { object } = await generateObject(input);
if (object && typeof object === 'object' && 'city' in object && typeof object.city === 'string') {
  console.log(object.city);
}

// For a streaming call, read the previews to start and finish the request.
const result = streamObject(input);
for await (const partial of result.partialObjectStream) console.log(partial);
const checked: unknown = await result.object;
```

A stored schema is read as draft-07, or as 2020-12 when its `$schema` is `https://json-schema.org/draft/2020-12/schema`. One that does not compile fails before the call. The model reads the schema in the prompt, in JSON mode where the provider has it.

`generateObject()` retries a failed check twice by default. On exhaustion, read `ObjectGenerationError.issues` for JSON Schema and `validationErrors` for Zod. A stream checks only the final value and makes no validation retries. If the stream is cut or the value fails, `object` rejects. Only Zod accepts `elements`.

## Cancellation

```ts
import { generateObject } from '@framers/agentos';
import { z } from 'zod';

try {
  const { object } = await generateObject({
    provider: 'openai',
    schema: z.object({ planet: z.string() }),
    prompt: 'Which planet in the solar system is the largest?',
    // Give up after eight seconds: the request is cancelled, and no retry or fallback runs.
    abortSignal: AbortSignal.timeout(8000),
  });
  console.log(object.planet);
} catch (error) {
  if (error instanceof DOMException && error.name === 'TimeoutError') {
    console.log('No answer within eight seconds.');
  } else {
    throw error;
  }
}
```

`generateText()`, `streamText()`, `generateObject()`, `streamObject()` and `embedText()` take an `abortSignal`, and so do an agent session's `send(input, { abortSignal })` and `stream(input, { abortSignal })`. When the signal aborts:

- The provider request in flight is cancelled. A non-streamed request to OpenAI, Anthropic, Gemini, OpenRouter, Requesty or Ollama is aborted at once, whether it waits for its answer or its headers, and so is a stream on any of them, a body read that has stalled included; the stream ends with its abort chunk. The OpenAI, OpenRouter, Requesty, Ollama and Gemini providers' `generateEmbeddings()` abort their request as well (on OpenRouter and Requesty the model-list read made first for a model not yet listed too, and an already-aborted call sends nothing), and `embedText()` aborts its request to the embeddings endpoint, Ollama or Gemini. Aborting ends the caller's wait, not always the vendor's work: OpenRouter stops processing and billing only for a stream on the providers it lists, and keeps processing and bills a non-streamed request in full ([OpenRouter: stream cancellation](https://openrouter.ai/docs/api-reference/streaming)). A provider that does not read the signal runs its request to the end, and the call still ends as below.
- A provider waiting between retries stops waiting at once: the OpenAI, Anthropic, Gemini and OpenRouter providers end a 429's Retry-After (up to an hour) or the backoff after a 5xx, Anthropic's 529 or a network failure the moment the signal aborts, and send no further request.
- No further step, retry or fallback hop starts, and `generateObject()` starts no further attempt. A tool that has not started does not start: the later tools of a round, which `generateText()` and `streamText()` run one after another, and a tool whose hook or approval was being waited for. A tool that is running when the signal aborts runs to its end, and the call ends after it. In prompt tool mode a round's tools start together, and the call can end while one of them still runs. The call then ends as below rather than returning that round as its result. The call is not counted against the provider's health.
- The call rejects with the signal's reason: a `DOMException` named `AbortError` after `controller.abort()`, one named `TimeoutError` from `AbortSignal.timeout()`, or the value given to `controller.abort(reason)`. `streamText()` and a session's `stream()` end with an `error` part that carries the reason (in an `Error` when the reason is not one), and `streamObject()`'s `object` rejects with the reason.
- A call whose signal has already aborted sends no request.

A session stays open after an aborted `send()` or `stream()`, and its next call runs as usual. Without `runtime: 'gmi'`, the aborted turn is added to no history. Nor is a turn whose stream was closed (a `break`, or `return()` on its iterator) before anything of the answer was read; one closed later keeps the part that was read. With `runtime: 'gmi'`, the signal is joined with the session's own stop until the turn commits, after its last model step and tool round: a turn stopped before then ends as one `close()` stops (the steps it finished stay in `messages()`, marked partial), a turn that had already failed when the signal aborted keeps its own error, and `close()` still stops an uncommitted turn sent with a signal of its own. A committed turn completes with its reply and usage, whichever stop comes later. An agent's `generate()` and `stream()` pass an `abortSignal` in their options to `generateText()` and `streamText()`; with `runtime: 'gmi'` they take one too and end the same way ([GMIs from agent()](../GMI.md#gmis-from-agent)).

```ts
import { agent } from '@framers/agentos';

const session = agent({ provider: 'openai' }).session('support');
const turn = new AbortController();

const pending = session.send('Draft a reply to the last message.', { abortSignal: turn.signal });
turn.abort(); // the conversation moved on
await pending.catch((error) => console.log(error.name)); // 'AbortError'
```

## Attempts

A request goes out again while the call has attempts left and the answer was HTTP 408, 409, 429 or 500 and above, or none came. Any other answer ends the call at its first send. OpenAI, the providers that send through it, Anthropic, Gemini and OpenRouter follow this rule; a `streamText()` call on Anthropic or Gemini sends one request and leaves the next attempt to the fallback chain.

```ts
import { generateText, type AttemptOutcome } from '@framers/agentos';

const outcomes: AttemptOutcome[] = [];
const { text } = await generateText({
  provider: 'openai',
  prompt: 'Name the largest moon of Saturn.',
  // One request: a 429, a 5xx, a timeout or a network failure throws, with no retry.
  maxAttempts: 1,
  onAttempt: (outcome) => outcomes.push(outcome),
});
console.log(text, outcomes); // ... [{ attempt: 1, status: 200, ok: true }]
```

`generateText()`, `streamText()`, `generateObject()`, `streamObject()` and `embedText()` take `maxAttempts` and `onAttempt`, which reach the provider as `ModelCompletionOptions`:

- `maxAttempts` counts the first attempt and all retries. OpenAI, Anthropic, Gemini, OpenRouter and Requesty default to three attempts. OpenAI, Anthropic and Gemini also let you set the default with `maxRetries`. These providers reject a count below one or a non-integer with a `RangeError` before sending anything. They skip the backoff after the last attempt, so `maxAttempts: 1` returns a 429 or 5xx immediately to the fallback chain or the caller. A [key hop](../KEY_ROTATION.md) stays inside the same attempt. OpenAI, OpenRouter and Requesty also apply the count when opening a stream. Anthropic and Gemini streams only retry on key hops. When Gemini tries an alias after a 404 or OpenRouter retries without a schema, the new route gets only the attempts left from the first route. Other providers keep their configured retries.
- `onAttempt` is reported by the OpenAI provider (and the providers that send through it); the others report nothing. It is called once for each request the call sent, with an `AttemptOutcome`: `attempt`, the request's number in the call from 1; `status`, the HTTP status it answered, or `null` when none came (a timeout, a network failure, or the caller's abort once the request had begun); `ok`; and `usage`, present only on a request answered with an error status whose body reported tokens (as the wire spells them), which a later request's error would otherwise replace, so a caller that settles the whole call can count them. A request refused before it is sent is not reported, and a callback that throws never ends the call. A `generateObject()` validation retry is a call of its own, so its attempts count from 1 again; `embedText()` sends each batch once and reports it as attempt 1.

A caller settles against the report: a request whose usage never arrived (a timeout, an error after it was sent, a cut stream) is one the caller knows was sent.

## Prompt caching

```ts
import { generateText } from '@framers/agentos';

// A judge: the same rubric on every call, a new candidate each time.
const { text } = await generateText({
  model: 'anthropic:claude-haiku-5-5',
  system: [{ text: rubric, cacheBreakpoint: true }],
  prompt: candidate,
  // Keep the rubric's cache marker; put no breakpoint on the candidate.
  cache: { tail: false },
});
```

`generateText()`, `streamText()`, `generateObject()`, `agent({ cache })` and a fallback entry take `cache`, which reaches the provider as `ModelCompletionOptions.cache`. On Claude, directly and through OpenRouter's `anthropic/*` slugs, it decides the `cache_control` breakpoints a request carries:

- Left out (or `{ ttl: '5m' }`): the provider caches the request up to the newest message, so a conversation reads its history back from the cache on the next turn. A system block with `cacheBreakpoint: true` keeps its own marker, and the direct provider marks the newest message after it (OpenRouter sends a request that carries a caller marker as it is, a request-level `cache_control` in `customModelParams` included).
- `{ ttl: '1h' }`: the same markers with a one-hour TTL, for loops whose steps are more than five minutes apart.
- `{ tail: false }`: the markers the caller set go out as set, and the provider puts no breakpoint on the messages. For a call that sends the same long prefix every time and never the same tail (a judge, a classifier): the prefix is read back from the cache, and the tail, which no later call would read, is not written at the cache-write price (1.25x the input price at five minutes, 2x at one hour). With no `cacheBreakpoint` set, the end of the first system message is marked (the end of a `customModelParams.system` override when one replaces the system; on OpenRouter, the first system message of a `customModelParams.messages` override). It combines with `ttl`.
- `false`: no marker at all, the caller's included (on messages, tool definitions and a request-level `cache_control` in `customModelParams`), for a call whose prompt is never sent again.

Prices, floors and the per-provider behavior: [Prompt Caching](../features/PROMPT_CACHING.md).

## `agency().stream()`

`streamText()` is a single-call raw stream. `agency().stream()` separates raw
live chunks from the finalized post-guardrail/post-HITL answer:

```ts
import { agency, type AgencyStreamResult } from '@framers/agentos';

const team = agency({
  provider: 'openai',
  strategy: 'sequential',
  agents: {
    researcher: { instructions: 'Collect the key facts.' },
    writer: { instructions: 'Turn the facts into a concise answer.' },
  },
  hitl: {
    approvals: { beforeReturn: true },
    handler: async () => ({
      approved: true,
      modifications: { output: 'Approved for delivery.' },
    }),
  },
});

const stream: AgencyStreamResult = team.stream('Summarize HTTP/3 rollout risks.');

for await (const chunk of stream.textStream) {
  process.stdout.write(chunk); // raw live output
}
process.stdout.write('\n');

for await (const approved of stream.finalTextStream) {
  console.log('Approved answer:', approved);
}

console.log('Agent calls:', await stream.agentCalls);
console.log('Final text:', await stream.text);
```

Use:

- `textStream` for low-latency token UX
- `finalTextStream` or `text` for the finalized approved answer
- `fullStream` when you also need structured events like `final-output`

See [Agency API](../orchestration/AGENCY_API.md) and [Streaming Semantics](../architecture/STREAMING_SEMANTICS.md)
for the full contract.

## [`QueryRouter`](https://github.com/framerslab/agentos/blob/master/src/orchestration/pipeline/query/QueryRouter.ts)

Use [`QueryRouter`](https://github.com/framerslab/agentos/blob/master/src/orchestration/pipeline/query/QueryRouter.ts) when you want grounded answers over a local markdown corpus
without booting the full AgentOS runtime.

```ts
import { QueryRouter } from '@framers/agentos';

const router = new QueryRouter({
  knowledgeCorpus: ['./docs', './packages/agentos/docs'],
  availableTools: ['web_search'],
});

await router.init();

console.log(router.getCorpusStats());

const result = await router.route('How does memory retrieval work?');
console.log(result.answer);
console.log(result.tiersUsed);
console.log(result.fallbacksUsed);

await router.close();
```

`router.getCorpusStats()` returns a [`QueryRouterCorpusStats`](https://github.com/framerslab/agentos/blob/master/src/orchestration/pipeline/query/types.ts) snapshot that tells
you what is actually live in the current host:

- corpus size: `configuredPathCount`, `chunkCount`, `topicCount`, `sourceCount`
- bundled platform knowledge: `platformKnowledge.total` plus per-category counts
- retrieval path: `vector+keyword-fallback` or `keyword-only`
- embedding health: `embeddingStatus`
- runtime truth: `graphRuntimeMode`, `rerankRuntimeMode`, `deepResearchRuntimeMode`

Built-in status meanings:

- `embeddingStatus: 'active'` means vector embeddings initialized successfully
- `embeddingStatus: 'disabled-no-key'` means init stayed keyword-only because no embedding credential was available
- `embeddingStatus: 'failed-init'` means vector init was attempted but fell back to keyword-only mode after an error
- `graphRuntimeMode: 'heuristic'` means same-document / heading-overlap expansion
- `rerankRuntimeMode: 'heuristic'` means the built-in lexical reranker
- `deepResearchRuntimeMode: 'heuristic'` means the built-in local-corpus research synthesis path

Hosts can inject real `graphExpand`, `rerank`, and `deepResearch` hooks in the
constructor; those modes then become `active`.

See [Query Router](../QUERY_ROUTER.md) for the full contract and host-hook examples.

## `generateImage()`

```ts
import { generateImage } from '@framers/agentos';

// Provider-first: resolves to gpt-image-2.5-flare by default for openai.
const result = await generateImage({
  provider: 'openai',
  prompt: 'A cinematic neon city skyline reflected in rain at night.',
  outputFormat: 'png',
});

console.log(result.provider);
console.log(result.images[0]?.mimeType);
```

## `removeBackground()`

```ts
import fs from 'node:fs';
import { removeBackground } from '@framers/agentos';

// The subject on a transparent PNG, as a URL on fal's storage.
const { image } = await removeBackground({ image: 'https://example.com/hero.png' });
console.log(image.url);

// The bytes instead, with the matte.
const pngBytes = fs.readFileSync('hero.png');
const { image: cut, mask } = await removeBackground({ image: pngBytes, output: 'buffer', returnMask: true });
```

The built-in provider runs fal's BiRefNet v2 (`fal-ai/birefnet/v2`) with `FAL_API_KEY`. Options:

| Option | Default | What it does |
|--------|---------|--------------|
| `image` | (required) | An `http(s)` URL or a base64 data URL of a PNG, JPEG, WebP or GIF, sent as given, or the bytes (`Buffer`, `Uint8Array`) of one. Any other string is refused. |
| `output` | `'url'` | `'url'` returns the cut-out's URL; `'buffer'` returns its `buffer` and `dataUrl` (fal is asked to answer inline). |
| `format` | `'png'` | `'png'` or `'webp'`. |
| `returnMask` | `false` | Also return the matte as `mask`; an answer without it rejects. |
| `model` | `'fal-ai/birefnet/v2'` | The fal endpoint. |
| `timeoutMs` | `60000` | The call's deadline, download included; rejects with `code: 'timeout'`. |
| `signal` | | Aborts the call with the signal's reason. |
| `apiKey`, `baseUrl` | `FAL_API_KEY`, `https://fal.run` | Credentials for this call. |
| `providerOptions.fal` | | `variant` (BiRefNet weights, default `'General Use (Light)'`), `operatingResolution` (default `'1024x1024'`), `refineForeground` (default `true`), `input` (extra request fields; the image, `output_mask` and `sync_mode` the call sets stand over them), `maxResponseBytes` (default 64 MiB). |
| `provider` | `'fal'` | A provider registered with `registerBackgroundRemovalProvider()`. |

Failures reject with `SegmentationProviderError` (`invalid_request`, `provider_failed` or `timeout`, with the HTTP `status` of a failed answer). See [Image Segmentation](../features/IMAGE_SEGMENTATION.md#background-removal).

## `probeProviderKey()`

```ts
import { probeProviderKey } from '@framers/agentos';

const keys = process.env.ANTHROPIC_API_KEY!.split(',').map((key) => key.trim()).filter(Boolean);
for (const apiKey of keys) {
  const { state, detail, fingerprint } = await probeProviderKey({ provider: 'anthropic', apiKey });
  console.log(fingerprint, state, detail);
  // 3f9a1c0b7e2d exhausted no credit or a spend limit reached (HTTP 400): Your credit balance is too low to access the Anthropic API. ...
  // 81c4e6a90d55 ok key accepted: HTTP 200 on claude-haiku-5-5
}
```

It sends one key through the same billing probe the provider's key pool sends to recheck a key it took out as unpaid. The probe is the smallest billable request, and its answer is read with `classifyKeyFailure()`: `ok` (a 2xx), `exhausted` (no credit left or a spend limit reached), `invalid` (a bad, revoked or expired key), `throttled` (a rate limit, with `retryAfterMs` when the answer sent one) or `unknown` (a 5xx, a 403 or 404 for a model the key may not use, no answer within the timeout, a failed connection, the caller's abort, or no model to send to). It reads no key from the environment and builds no pool; it never throws for an answer. The one variable that changes what it sends is `AGENTOS_OPERATION_ID_HEADER`, which names the header an Anthropic, OpenAI, OpenRouter or OpenAI-compatible (Groq, Together, Mistral, xAI, Venice, bf16, MiniMax, Opper, LiteLLM) probe's requests carry an operation id in ([Operation id across retries](../features/LLM_PROVIDERS.md#operation-id-across-retries)); a name those providers refuse rejects with a `RangeError` before any request.

| Option | Default | What it does |
|--------|---------|--------------|
| `provider` | (required) | `anthropic`, `openai`, `gemini`, `openrouter`, `requesty`, `groq`, `together`, `mistral`, `xai`, `venice`, `bf16`, `minimax`, `opper` or `litellm` (`PROBEABLE_KEY_PROVIDERS`), every LLM provider that takes an API key; any other is refused with a `RangeError`. |
| `apiKey` | (required) | One key, trimmed; an empty key or a comma-separated list is refused with a `TypeError`. |
| `model` | the probe's model | Anthropic `claude-haiku-5-5`, Gemini `gemini-3.5-flash-lite`, OpenAI the first GPT chat model `GET /models` lists, else its first o-series model with a price (never a Responses-only one), OpenRouter and Requesty the cheapest chat model their catalog lists with a price above zero, Groq, Together, Mistral, xAI, Venice, bf16, MiniMax and Opper their default text model, LiteLLM the first chat model the proxy lists, a GPT model (`openai/gpt-4o-mini` included) before any other, with the catalog read and the probe inside one `timeoutMs`. A named OpenAI model that is Responses-only goes to `POST /responses`. |
| `baseUrl` | the provider's endpoint | The API base as the provider's `baseURL` takes it; a blank string is unset. LiteLLM's default is the proxy's own default address, `http://localhost:4000/v1`. Opper's has to be https, or name this machine. |
| `timeoutMs` | `10000` | How long the probe waits; a value that is not a positive finite number is refused with a `RangeError`, and one past 2147483647, the longest timer Node keeps, is cut to it. |
| `signal` | | Ends the probe, which reports `unknown`. |

The result carries `state`, `detail` (the state, the HTTP status and the vendor's message, at most 300 characters, with the key replaced by `[key]` wherever the vendor echoed it; on a failed connection, fetch's error with the key and the base URL's credentials replaced by `[redacted]`), `provider`, `fingerprint` (the key's `keyFingerprint()`), and `httpStatus`, `model` and `retryAfterMs` when the answer had them. A passing probe costs one request of one output token (16 on OpenRouter, Requesty and OpenAI's reasoning models). See [Key rotation](../KEY_ROTATION.md#probing-one-key).

## `generateVideo()`

```ts
import { generateVideo } from '@framers/agentos';

const result = await generateVideo({
  prompt: 'A drone flying over a misty forest at sunrise.',
  timeoutMs: 180_000,
  onProgress: (event) => console.log(event.status, event.progress, event.message),
  providerPreferences: {
    preferred: ['runway', 'replicate'],
    blocked: ['fal'],
  },
});

console.log(result.provider);
console.log(result.videos[0]?.url);
```

`image` routes the call to image-to-video and takes a `Buffer`, an `https://` URL or a `data:` URL. `endImage` sets the closing frame for first-and-last-frame (`fl2v`) conditioning in the same forms and requires `image`. `loop: true` requests a seamless loop: with `image` set and `endImage` omitted, native-loop Luma Dream Machine / Ray models on fal and Replicate receive `loop: true` without duplicating `image` as an end keyframe (and when an explicit `endImage` is provided, the end keyframe is sent without `loop: true`, since Luma rejects combining both), while all other models lock the closing frame to `image` so frame 1 matches the last frame. For text-to-video, native-loop Luma models receive `loop: true` and Gemini appends concise loop guidance. `resolution` and `referenceImages` go to text-to-video and image-to-video alike; `resolution` is sent in the model's own vocabulary (`720p`, `1080p`, or `512P` and `768P` for MiniMax on fal). `providerOptions` carry the model inputs the typed fields do not cover:

```ts
// Seamless looping image-to-video (locks the closing frame to `image` across providers)
const loopClip = await generateVideo({
  provider: 'fal',
  prompt: 'Locked tripod camera; lantern sways gently in a continuous breeze, returning to start',
  image: 'https://cdn.example.com/lantern.png',
  loop: true,
});

// Explicit first-and-last-frame transition (`endImage`) with provider-specific options
const clip = await generateVideo({
  provider: 'fal',
  model: 'fal-ai/minimax/hailuo-02/standard/image-to-video',
  prompt: 'The lantern swings smoothly from left to right',
  image: 'https://cdn.example.com/lantern-start.png',
  endImage: 'https://cdn.example.com/lantern-end.png',
  resolution: '768P',
  providerOptions: {
    fal: { prompt_optimizer: false },
    // Used when Replicate runs as a fallback.
    replicate: { generate_audio: false },
  },
});
```

Key `providerOptions` by provider id so each provider in a fallback chain receives only its own entry (an id added with `registerVideoProviderFactory()` keys a bag as the built-in ids do); a bag with no provider-id key goes whole to fal, Replicate and Gemini. They add inputs and never replace a field the call sets, so to send a model-specific value for such a field, leave the typed field unset and put the value there. Runway sends the prompt, `duration`, `ratio` (from `aspectRatio`) and `prompt_image` (a URL string for single-frame calls, or a first/last frame array when `endImage` or `loop: true` is set on Gen-3; `gen4*` models support first-frame only and reject `endImage` / `loop: true`); it sends no `resolution`, reference images or provider options. A custom provider registered with `registerVideoProviderFactory()` receives `image` and `endImage` as the caller passed them, a `Buffer` or a string, and `videoImageToUrl()` turns either into a URL. `timeoutMs` goes to each provider at `initialize()`: the polling budget on fal, Replicate and Runway, and the deadline of every request on Gemini, which rounds a fractional value up to whole milliseconds and refuses one past 2147483647, the longest timer Node keeps.

### Built-in Video Providers

| Provider    | Default model                                                                        | API key env var       | Image input                                                        | End frame / loop                                                                                                        |
| ----------- | ------------------------------------------------------------------------------------ | --------------------- | ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `runway`    | `gen3a_turbo`                                                                        | `RUNWAY_API_KEY`      | `prompt_image`                                                     | `prompt_image` array (`position: 'first'` + `'last'`) on Gen-3 (`gen4*` supports first-frame only and rejects `endImage` / `loop: true`) |
| `replicate` | `kwaivgi/kling-v2.5-turbo-pro`                                                       | `REPLICATE_API_TOKEN` | `start_image` (Kling, Luma), `first_frame_image` (MiniMax), else `image` | `end_image` (Kling, Luma, default), `last_frame_image` (MiniMax), `last_frame` (Veo), `last_image` (Wan); `loop: true` on `luma/*` (mutually exclusive with `end_image`) |
| `fal`       | `fal-ai/kling-video/v2.5-turbo/pro/text-to-video` (its `image-to-video` for an image) | `FAL_API_KEY`         | `image_url`                                                        | `tail_image_url` (Kling), else `end_image_url`; `loop: true` on Luma / Dream Machine / Ray (mutually exclusive with `end_image_url`)                              |
| `gemini`    | `gemini-omni-1.1-flash`                                                              | `GEMINI_API_KEY`      | an inline image part                                               | closing inline image part (reuses source part when `loop: true`) + prompt guidance; rejects combining `referenceImages` with `endImage` or `loop: true` on `image_to_video` |

With no `provider`, AgentOS picks the first of `RUNWAY_API_KEY`, `REPLICATE_API_TOKEN` and `FAL_API_KEY` that is set and keeps the others as fallbacks. `gemini` runs only when `provider: 'gemini'` names it, so a Gemini key set for text never starts a video job.

- **fal** sends the image and `referenceImages` as `image_url` and `reference_image_urls` (a URL as given, a `Buffer` as a `data:` URL), plus `resolution`, `negative_prompt`, `aspect_ratio` and `seed`. Closing frames (`endImage`, or `loop: true` with `image` on non-Luma models) go as `tail_image_url` for Kling endpoints and `end_image_url` for all other endpoints, unless `providerOptions: { fal: { endImageInputName: '...' } }` names another field (`endImageInputName` itself is not sent). Native-loop Luma, Dream Machine and Ray endpoints (matching delimited `luma`, `dream-machine`, or a `ray` model segment such as `fal-ai/ray-2`) receive `loop: true` without duplicating the start frame as `end_image_url`; when an explicit `endImage` is provided, `end_image_url` is sent without `loop: true` because Luma rejects combining both. Kling and MiniMax endpoints take `duration` as a string (`"5"`, `"10"`; `"6"`, `"10"`), and the provider sends it that way. It polls the `status_url` and fetches the `response_url` fal returns, and raises a request that ends `COMPLETED` with an `error`. Status polls and the result fetch stay on a custom `baseUrl`. A poll waits 60 seconds for its answer and is then made again within `timeoutMs`; one that is under way when the time ends still counts. The submission and the result each wait for the longer of `timeoutMs` and 300 seconds, but Node's own `fetch` gives up after 300 seconds without response headers.
- **Replicate** posts `{ version: model, input }`, where `model` is `owner/name`, `owner/name:version` or a version id. It sends the source image as `start_image` (`kwaivgi/kling*`, `luma/*`), `first_frame_image` (`minimax/*`), or `image` (other models), and sends `referenceImages` as `reference_images`, plus `resolution`, `negative_prompt`, `duration`, `aspect_ratio` and `seed`. Closing frames (`endImage`, or `loop: true` with `image` on non-Luma models) go as `last_frame_image` (`minimax/*`), `last_frame` (`google/veo*`), `last_image` (`wan-video/*` or a delimited `wan` model token such as `wavespeedai/wan-2.1-i2v-480p`), or `end_image` (`kwaivgi/kling*`, `luma/*` and defaults). Native-loop `luma/*` models receive `loop: true` without duplicating the start frame as `end_image`; when an explicit `endImage` is provided, `end_image` is sent without `loop: true` because Luma rejects combining both. A bare version id names no model family, so its start and closing frames default to `image` and `end_image` unless `providerOptions: { replicate: { imageInputName: 'start_image', endImageInputName: 'end_image' } }` names the fields; neither meta-key is sent.
- **Gemini** runs Gemini Omni Flash on the Interactions API (`POST /v1beta/interactions`, key in the `x-goog-api-key` header). The source image, followed by either reference images or the closing frame (when `endImage` or `loop: true` is set), then the prompt go as input parts; Gemini rejects combining `referenceImages` with `endImage` or `loop: true` on `image_to_video` because `image_to_video` accepts at most two images. `aspectRatio` (`16:9`, `9:16`) and `resolution` (`360p`, `720p`, `1080p`, `4k`) go in `response_format`. It fetches image URLs (`image`, `referenceImages` and `endImage`) through the checked egress path (`https` on port 443 to a name whose every address is public, the connection pinned to the checked address, each of up to 3 redirects checked the same way, 20 MiB read across a call's images, redirect bodies included), sends the bytes inline without the API key, decodes a base64 or percent-encoded `data:` URL (counted against the same bound), and sends a Files API URI as a `uri` part. When `loop: true` is set without `endImage`, the already-encoded source image part is reused as the closing frame with no extra network fetch, and concise loop or closing-frame guidance is appended to the prompt text only when `loop` or `endImage` is set. The provider's own `imageEgress: { profile: 'local' }` allows `http` and private addresses for a developer's machine, and `maxImageBytes` changes the bound (a value past `Number.MAX_SAFE_INTEGER`, `Infinity` included, is refused). It returns the video as base64; with `providerOptions: { gemini: { response_format: { delivery: 'uri' } } }`, which the Omni guide recommends for videos over 4 MB, it polls the Files API file until it is `ACTIVE`, downloads it with the key, and returns the bytes as base64 with the URI in `providerMetadata.fileUri` ([URI delivery](https://ai.google.dev/gemini-api/docs/omni#retrieving-videos-with-an-uri)). `providerOptions.gemini.background: true` is refused before any image is fetched, since the provider does not poll a background interaction. `pollIntervalMs` sets the pause between Files API polls and, like `timeoutMs`, is refused past 2147483647. Google shut down the Veo models in the Gemini API (`veo-3.0-*` on 30 June 2026, the `veo-3.1-*-preview` models on 22 October 2026) and names `gemini-omni-1.1-flash` as their replacement ([deprecations](https://ai.google.dev/gemini-api/docs/deprecations), [Omni guide](https://ai.google.dev/gemini-api/docs/omni)).

### Seamless loops & end-frame conditioning

- **Locked-camera cyclic prompts.** Frame locking guarantees frame 1 and the last frame match, while the prompt controls how smoothly the clip returns to its starting pose. Specify a locked camera (fixed tripod, no pan, zoom or cut) and cyclic motion (drifting clouds, flickering firelight, gentle breathing, rippling water) so motion flows continuously across the loop boundary without a reversal bounce.
- **Fallback-chain portability.** Passing `loop: true` or `endImage` at the top level of `generateVideo()` keeps one request portable across a `FallbackVideoProxy` chain. If Runway fails and AgentOS falls back to Replicate or fal, each provider maps `endImage` and `loop` to its own schema automatically, with no duplicated per-provider keys in `providerOptions`. Passing `endImage` without a source `image` throws `generateVideo: endImage requires a source image.` before any provider is created.

## `analyzeVideo()`

`analyzeVideo()` auto-creates a [`VisionPipeline`](https://github.com/framerslab/agentos/blob/master/src/io/vision/VisionPipeline.ts), uses the structured
[`VideoAnalyzer`](https://github.com/framerslab/agentos/blob/master/src/io/media/video/VideoAnalyzer.ts) pipeline under the hood, and auto-wires STT when a supported
speech provider credential is available (`OPENAI_API_KEY`, `DEEPGRAM_API_KEY`,
`ASSEMBLYAI_API_KEY`, or Azure Speech env vars).

```ts
import { analyzeVideo } from '@framers/agentos';

const result = await analyzeVideo({
  videoUrl: 'https://example.com/demo.mp4',
  prompt: 'What is the product demo showing?',
  transcribeAudio: true,
  maxFrames: 12,
});

console.log(result.description);
console.log(result.fullTranscript);
console.log(result.scenes?.length);
```

Host requirement: `ffmpeg` and `ffprobe` must be installed and available on `PATH`.

## `generateMusic()` and `generateSFX()`

```ts
import { generateMusic, generateSFX } from '@framers/agentos';

const music = await generateMusic({
  prompt: 'Warm analog synthwave with a slow build.',
  timeoutMs: 180_000,
  onProgress: (event) => console.log('music', event.status, event.message),
  providerPreferences: {
    preferred: ['stable-audio', 'replicate-audio'],
  },
});

const sfx = await generateSFX({
  prompt: 'Heavy vault door closing with metallic reverb.',
  timeoutMs: 60_000,
  onProgress: (event) => console.log('sfx', event.status, event.message),
  providerPreferences: {
    preferred: ['elevenlabs-sfx', 'stable-audio'],
  },
});

console.log(music.audio[0]?.url);
console.log(sfx.audio[0]?.url);
```

### Cloud audio providers

| Provider          | Endpoint                                                                 | Music default            | SFX default            | API key env var       |
| ----------------- | ------------------------------------------------------------------------ | ------------------------ | ---------------------- | --------------------- |
| `stable-audio`    | `POST https://api.stability.ai/v2beta/audio/stable-audio-2/text-to-audio` (multipart) | `stable-audio-2.5`       | `stable-audio-2.5`     | `STABILITY_API_KEY`   |
| `replicate-audio` | `POST https://api.replicate.com/v1/predictions`, or `/v1/models/{owner}/{name}/predictions` for official models | `meta/musicgen` (version pinned) | `sepal/audiogen` (version pinned) | `REPLICATE_API_TOKEN` |
| `fal-audio`       | `POST https://queue.fal.run/{model}` (queue)                             | `fal-ai/musicgen`        | `fal-ai/stable-audio`  | `FAL_API_KEY`         |

With no `provider`, `generateMusic()` tries the configured keys in order, `STABILITY_API_KEY`, `REPLICATE_API_TOKEN`, then `FAL_API_KEY`, followed by local MusicGen. The built-in `suno` and `udio` providers run only when the call names them with `provider`. A key of theirs that is set changes nothing else: `model` and `weights` apply to the providers that may run.

- `stable-audio` accepts `stable-audio-2.5` and `stable-audio-2`. `outputFormat` takes `mp3` (the default) or `wav`, and primitive `providerOptions` such as `steps` and `cfg_scale` become form fields.
- `replicate-audio` takes `owner/name`, `owner/name:version` or a bare version id. Replicate runs community models only by version, so `meta/musicgen` and `sepal/audiogen` carry pinned versions, and the retired `meta/audiogen` id resolves to `sepal/audiogen`. Any other `owner/name`, such as `stability-ai/stable-audio-2.5`, runs on the official-model route. An `owner/name:version` or bare version id is reported in the result as given. `outputFormat` `wav` or `mp3` is sent as the model's own `output_format` value (`wav`/`mp3` for MusicGen and AudioGen, `wav_cd_quality`/`mp3_standard` for `elevenlabs/music`, nothing for `stability-ai/stable-audio-2.5`); `flac`, `ogg` and `aac` are left to the model's default. The result's MIME type is read from the output URL's extension, then from the format sent, and is `audio/mpeg` when neither names one. `durationSec` is sent as `duration`, or as `music_length_ms` in milliseconds for `elevenlabs/music`. `seed` is sent to every model except AudioGen and `elevenlabs/music`, which take none. `providerOptions` add model inputs (for example `{ model_version: 'stereo-large' }` for MusicGen) and never replace the prompt, duration, output format or seed.
- `fal-audio` sends `seconds_total` to Stable Audio models and `duration` to the others, and `providerOptions` add model inputs without replacing the prompt, duration or seed. Status polls and the result fetch stay on a custom `baseURL`. The provider reads the model's `audio`, `audio_file` or `audio_url` output. A request that fails in the queue is raised with fal's `error` text. A poll waits 60 seconds for its answer and is then made again within `timeoutMs`; one that is under way when the time ends still counts. The submission and the result each wait for the longer of `timeoutMs` and 300 seconds, but Node's own `fetch` gives up after 300 seconds without response headers.
- When no `model` is given, `generateSFX()` runs each provider on its SFX default, not on its music default.

```ts
const loop = await generateMusic({
  provider: 'replicate-audio',
  model: 'meta/musicgen',
  prompt: 'Slow ambient pads for a rainy night',
  durationSec: 30,
  outputFormat: 'wav',
  providerOptions: { model_version: 'stereo-large', normalization_strategy: 'peak' },
});
```

## Media Provider Preferences

Image, video, music, and SFX helpers accept `providerPreferences` so callers can
reorder, block, or weight providers without hard-coding a single backend:

```ts
import type { MediaProviderPreference } from '@framers/agentos';

const preferredCloudOnly: MediaProviderPreference = {
  preferred: ['runway', 'replicate'],
  blocked: ['musicgen-local', 'audiogen-local'],
  weights: { runway: 3, replicate: 1 },
};
```

When `weights` are present, AgentOS chooses the primary provider from the
resolved list using weighted selection and keeps the remaining providers in
order as fallbacks.

### Built-in Image Providers

| Provider                 | Type      | Default model                    | API key env var       |
| ------------------------ | --------- | -------------------------------- | --------------------- |
| `openai`                 | Cloud API | `gpt-image-2.5-flare`            | `OPENAI_API_KEY`      |
| `stability`              | Cloud API | `stable-diffusion-xl-1024-v1-0`  | `STABILITY_API_KEY`   |
| `replicate`              | Cloud API | `black-forest-labs/flux-1.1-pro` | `REPLICATE_API_TOKEN` |
| `openrouter`             | Cloud API | —                                | `OPENROUTER_API_KEY`  |
| `bfl`                    | Cloud API | `flux-pro-1.1`                   | `BFL_API_KEY`         |
| `fal`                    | Cloud API | `fal-ai/flux/dev`                | `FAL_API_KEY`         |
| `minimax`                | Cloud API | `image-01`                       | `MINIMAX_API_KEY`     |
| `stable-diffusion-local` | Local     | `v1-5-pruned-emaonly`            | None (uses `baseUrl`) |

Ollama serves text and embeddings only: `generateImage({ provider: 'ollama' })` throws `Image generation is not supported for provider "ollama"`.

### Provider-Specific Options

Use the common options for the simple path, then drop down to namespaced
`providerOptions` when you need provider-native controls:

```ts
import { generateImage } from '@framers/agentos';

const poster = await generateImage({
  provider: 'stability',
  model: 'stable-image-core',
  prompt: 'An art deco travel poster for a moon colony',
  negativePrompt: 'text, watermark',
  providerOptions: {
    stability: {
      stylePreset: 'illustration',
      seed: 42,
      cfgScale: 8,
    },
  },
});

console.log(poster.images[0]?.mimeType);
```

Replicate and OpenRouter work the same way:

```ts
const replicateResult = await generateImage({
  provider: 'replicate',
  model: 'black-forest-labs/flux-schnell',
  prompt: 'A product photo of a titanium watch on black stone',
  aspectRatio: '16:9',
  providerOptions: {
    replicate: {
      outputQuality: 90,
      input: {
        go_fast: true,
      },
    },
  },
});
```

### Local Image Generation

Run Stable Diffusion locally without any API key, through an Automatic1111 or Forge WebUI (`/sdapi/v1/txt2img`) or ComfyUI (`/prompt`) server:

```ts
const sdLocal = await generateImage({
  provider: 'stable-diffusion-local',
  model: 'v1-5-pruned-emaonly',
  prompt: 'A brutalist house in fog',
  baseUrl: 'http://localhost:7860', // or set STABLE_DIFFUSION_LOCAL_BASE_URL
});
```

### Custom Image Provider

Register a provider factory for backends not covered by the built-ins:

```ts
import { generateImage, registerImageProviderFactory, type IImageProvider } from '@framers/agentos';

class ComfyUIProvider implements IImageProvider {
  providerId = 'comfyui';
  isInitialized = false;
  defaultModelId = 'sdxl';

  async initialize() {
    this.isInitialized = true;
  }

  async generateImage(request) {
    return {
      created: Math.floor(Date.now() / 1000),
      modelId: request.modelId,
      providerId: this.providerId,
      images: [{ url: 'https://example.invalid/image.png' }],
      usage: { totalImages: 1 },
    };
  }
}

registerImageProviderFactory('comfyui', () => new ComfyUIProvider());

await generateImage({
  provider: 'comfyui',
  model: 'sdxl',
  prompt: 'A brutalist house in fog',
});
```

## `agent()`

```ts
import { agent } from '@framers/agentos';

const researcher = agent({
  provider: 'openai',
  instructions: 'You are a concise research assistant.',
  maxSteps: 4,
});

const session = researcher.session('demo');

const first = await session.send('What is QUIC?');
console.log(first.text);

const second = await session.send('Compare it to TCP.');
console.log(second.text);

console.log(await session.usage());
```

`agent({ tools })` accepts the same three forms as `generateText({ tools })`
and `streamText({ tools })`: named tool maps, [`ExternalToolRegistry`](https://github.com/framerslab/agentos/blob/master/src/api/runtime/externalToolRegistry.ts)
(`Record`, `Map`, or iterable), and prompt-only `ToolDefinitionForLLM[]`.
A tool an agent calls receives the session's user in `context.userContext.userId`
(the session id when the session named none, the call's own id on `generate()`
and `stream()`) and the subject its memory is keyed by in
`context.userContext.memorySubject`; a direct `generateText()` call passes `system`.

Beside `send()`, `stream()`, `messages()`, `reseed()`, `drainHistoryEvents()`,
`clear()`, `usage()`, `recordExternalCost()` and `close()`, a session has `startedAt`, the epoch
milliseconds of its opening, and `elapsedMs()`, the milliseconds since, on both
runtimes. Every handle of an open session id has the same `startedAt`; the id's
next opening after `close()` is a new session with a time of its own.

With history enabled, each `send()` records the exchange, its tool calls and results,
and any signed thinking the model returns, whether cognitive memory is on or off.
On both runtimes, a turn that a structured-output validation retry answered
(`responseSchema` with `maxValidationRetries`) is stored without its invalid reply
and repair prompt: the default runtime keeps the user message and the final reply,
and `runtime: 'gmi'` also keeps the tool steps the turn completed. `stream()` records the prompt and final text on the default runtime, and every step
on `runtime: 'gmi'`, as `send()` does. On `runtime: 'gmi'`, a step whose tool calls
and results fail pairing validation, such as two tool calls with one id, is left
out of the history.

An enforced input guard changes what is recorded. A turn whose input the guard
replaces is not recorded on either runtime, and a `stream()` turn whose input the
guard rewrites is not recorded on the default runtime. See
[Guards on an agent's calls](#guards-on-an-agents-calls).

History is evicted at about 120K tokens by default: when a turn commits past the
threshold, the oldest whole turns are dropped, and the newest eight are always
kept, so history can stay above it. `reseed()` replaces the history without
evicting.

The default runtime replays the stored transcript and checks it against a known
model context window before the first request. A call that enables OpenRouter's
`context-compression` plugin counts as fitting. When it does not fit and no
fallback provider takes the call, `send()` rejects with `ContextWindowExceededError`,
and `stream()` emits an `error` part carrying it on `fullStream` and resolves
`finishReason` to `'error'`; `textStream` carries no error part, so read
`fullStream` or `finishReason` to detect it. With
`runtime: 'gmi'`, each request replays the history that fits its prompt budget.
Omission from a prompt removes nothing from the store: omitted turns stay in
`messages()` until eviction or a history change such as `reseed()` removes them. When history is omitted, `send()`
returns `historyOmitted: { messages, tokens }`, and `stream()` resolves its
`historyOmitted` promise to the same value when the stream ends.

`history: false` disables transcript recording and replay. A configured
`memoryProvider.getContext()` can still recall earlier turns. Set
`history: { maxTokens }` to change the eviction threshold and call `reseed()` to replace
the history with a shorter set of messages you build yourself. `close()` ends a
session. On the default runtime it frees the history; on `runtime: 'gmi'` the
closed handle's `messages()` still returns the old transcript. On both, the next
`session(id)` with that id starts with empty history, and `agent.usage(id)` still reports what the id spent.

With `runtime: 'gmi'`, `send()` and `stream()` also take `applicationNote`, the
host's text for that reply alone. It goes in front of the person's words in every
request of the turn and is kept nowhere: not in the system prompt, the session's
history or the memory the turn files ([A host's note for one reply](../memory/COGNITIVE_MEMORY.md#a-hosts-note-for-one-reply)).
The default runtime refuses it: `send()` rejects and `stream()` throws when it is
set. A GMI session's `reseed()` takes `user`, `assistant` and `tool` messages and
throws on a message of any other role, naming its index and role.

On both runtimes `send()` and `stream()` take `at`, the time the turn's words were
said, in Unix milliseconds; unset is now. A host that files a past conversation
sends each turn at its own time and the question at its own:

```typescript
const session = agent.session('import-1', { userId: 'ana' });
await session.send('I moved to Lisbon last week.', { at: Date.UTC(2023, 4, 20) });
const reply = await session.send('Where do I live now?', { at: Date.UTC(2023, 4, 30) });
// With cognitive memory on, the block reads `10 days ago, 2023-05-20` beside the statement.
```

With `runtime: 'gmi'` and cognitive memory on, the turn files its two sides at that
time and its recall scores and dates the memory block from it
([Filing and Recalling at a Given Time](../memory/COGNITIVE_MEMORY.md#filing-and-recalling-at-a-given-time)).
On both runtimes the memory hooks are told it as `context.at`, which is undefined
when the turn names none, and a `souledAgent()` files its own store's rows at it.
A value that is not a whole number of milliseconds after the epoch, or that lies
more than a day after the wall clock, is refused before the turn starts:
`send()` rejects and `stream()` throws, with an error that names `at`.

### Guards on an agent's calls

`generate()`, `stream()` and a session's `send()` and `stream()` take `guards` per
call, as [`generateText()`](#guards-on-a-call) and [`streamText()`](#guards-on-a-stream) do:

```ts
const reply = await session.send(message, { guards });
const live = session.stream(message, { guards });
```

- A schema retry is a call of its own: the retry's input stage judges its
  correction turn, and the turns it repeats hold the text that was delivered.
  A send whose input a guard replaced is not retried: no request is made and
  the replacement is validated as the reply. It resolves when the replacement
  fits the schema, and rejects with `ObjectGenerationError`, whose `rawText` is
  the replacement, when it does not.
- A session's history holds what was delivered. A reply a guard rewrote or
  replaced is stored as delivered, a send whose input a guard rewrote stores
  the rewritten turn, and a send whose input a guard replaced adds nothing. A
  stream turn whose input a guard rewrote or replaced is not added to the
  history. A sanitizer that returned the turn's text unchanged rewrote
  nothing: the turn is kept and observed as any other.
- A memory provider's `getContext()` recalls for the turn as it was sent, a
  rewritten turn's text included, and its `observe()` is not called for a turn
  whose input an enforced guard rewrote or replaced, a turn whose schema retry
  then passed included.
- `verifyCitations` retrieves with the turn as it was sent, a rewritten turn's
  text included, and does not run for a turn a guard replaced.
- The `guardrails` ids in an `agent()` or `agency()` config are stored and not
  applied: a call is guarded by its `guards`. An agent with `runtime: 'gmi'`
  and `extensions` reads each id as a guard its extension packs must have
  registered ([Extensions, guardrails and retrieval](../GMI.md#extensions-guardrails-and-retrieval)). A panel agency's call cannot
  carry `guards`.
- An agent with `runtime: 'gmi'` enforces every stage: `guards` is judged
  on its `generate()`, `stream()` and a session's `send()` and `stream()`.
  The input is judged after the turn takes the session's lock and before any
  model call, each tool call before any hook, and each step's text before the
  turn commits. A turn whose input a guard rewrote runs on the rewritten
  text, and the history keeps that text on a stream too; a replaced turn adds
  nothing; a reply an output guard stops is kept nowhere. A stream holds each
  step's text until its guards have judged it, and `output: 'stream'` is
  refused there while the output stage runs ([On the GMI runtime](../safety/GUARDRAILS_USAGE.md#on-the-gmi-runtime)).
  The guardrails of the agent's extension packs judge every turn the same
  way, before the call's own `guards`.

### Citation verification

Set `verifyCitations: { embedFn, retrieve }` to check generated claims against
sources retrieved for the original user input. `retrievalAugmentor` can supply
both hooks instead. The reply is returned unchanged: verification adds verdicts,
not a filter. Missing retrieval wiring, empty sources or verification failure
leave grounding undefined.

`generate()` returns these verdicts in `result.grounding`. On the default
runtime, session `send()` does the same, including after a successful schema
retry. Session `stream()` exposes `result.grounding` as a promise; consume the
stream before awaiting it, because verification starts only after the text
completes. Direct `stream()` and GMI session calls do not run this check.

```ts
const session = agent({
  provider: 'openai',
  verifyCitations: { embedFn, retrieve }, // Supply the embedding and retrieval functions.
}).session();

const reply = await session.send('Summarize the retrieved records.');
const verdicts = reply.grounding?.claims;

const streamed = session.stream('Explain the summary.');
for await (const text of streamed.textStream) process.stdout.write(text);
const streamedVerdicts = await streamed.grounding;
```

### Schema validation and retries

On both runtimes, `agent({ responseSchema })` validates `generate()`'s final
text with the supplied Zod schema and returns the value in `result.parsed`.
`gmi()` and `souledAgent()` accept the same option. `stream()` delivers text
without applying the agent's schema.
`generate()` can extract JSON from a code fence. `controls.maxValidationRetries` defaults
to 1, so an invalid reply gets one more attempt. Set it to 0 to throw
`ObjectGenerationError` on the first invalid reply. A [refusal](#a-refusal-from-the-model)
is not retried: the send throws `ObjectGenerationError` with the model's
refusal message in its `refusal`.
`output` is the `agency()` option: `agent()` accepts it, does not apply it
and names it in its construction warning, so pass an agent's schema as
`responseSchema`.
Repair attempts retain the completed transcript, including native tool calls
and their results, and run without tools so they cannot repeat an action.
`generate()` returns the accepted attempt's result: its `usage` and `toolCalls`
are that attempt's own, while `usage()`, the usage ledger and a budget count
every attempt.

For a session, pass the schema to `send()` and read `result.object`. The agent's
`responseSchema` applies to `generate()` alone: a `send()` without a schema of
its own is not validated, on either runtime.

```ts
import { z } from 'zod';

const result = await session.send('Count the records.', {
  responseSchema: z.object({ count: z.number() }),
  maxValidationRetries: 1,
});
```

Session sends default to zero extra attempts on both runtimes. Each repair includes the failed
reply and validation feedback. Session history keeps the original user input
and the accepted attempt's whole exchange: its assistant message as the
provider returned it, signed thinking included, which the next request replays
as it replays any other send's. The failed replies and the repair feedback do
not enter it. Usage totals count every completed attempt.
Retry counts must be non-negative integers. Schema sends omit configured tools
and their chain-of-thought instruction.

On the GMI runtime, validation and repairs for `generate()` and schema sends
stay inside the original turn, before its commit point. A repair has the full
current turn, including the question and any tool results, and earlier turns
are still subject to the history limit. The turn commits once the answer passes
validation. When the turn files cognitive memory, it files only the original
question and the accepted answer. A souled agent's mind files after the session
accepts the reply. If every attempt fails, the turn adds nothing to memory or
session history.

For schema calls, `memoryProvider.observe` records the original user input once
and only the accepted answer, after caller hooks and validation. Failed attempts
and exhausted retries record nothing. Memory retrieval runs once for the call and
its recall reaches every attempt; caller generation hooks run on every attempt.

A turn never waits for `memoryProvider.observe`, and an `observe` that throws or
rejects leaves the turn's result as it is. The failure is logged as a
`memory.hook_failed` event, with the error's type and code and never its
message, on the provider's first failure and then at its 10th, 100th, 1000th and
so on, on the default runtime and on `runtime: 'gmi'`.

A session turn's result carries what those calls answered as `memoryWrite`, on
both runtimes: a promise on `send()`'s result and on `stream()`'s, which settles
once `observe` has answered for each side of the turn and never rejects.

```ts
const result = await session.send('My canary is LARK-7.');
const record = await result.memoryWrite;
// { entries: [
//   { role: 'user', outcome: 'written', traceId: '…' },
//   { role: 'assistant', outcome: 'written', traceId: '…' } ] }
```

`entries` has one entry for each side that had text, the user's message first; a
turn with an empty reply has the user's alone. An entry is what `observe`
resolved with (`{ role, outcome: 'written', traceId }`,
`{ role, outcome: 'skipped', reason }` or `{ role, outcome: 'failed', errorName }`),
a `failed` entry with the error's class name for a call that threw or rejected,
and nothing for a call that resolved with nothing. The record holds ids,
outcomes, reasons and error class names, never the turn's text and never an
error's message. A turn that is not observed has a record with no entry: a
stream that ended in an error or that its `abortSignal` stopped, a turn whose
input a guard replaced, and on the default runtime a turn whose input a guard
rewrote. On `runtime: 'gmi'` a rewritten turn is observed with the rewritten
text, and its record has its entries. A one-shot `generate()` or `stream()`, and an agent
whose `memoryProvider` has no `observe`, carry no `memoryWrite`. On the default
runtime a stream runs once it is read, so the record of a stream nobody reads
does not settle.

### Working-memory block

On the default runtime, `memory: { working: () => 'STATE: ...' }` supplies a
system-text block for each session `send()`. The callback may return a promise.
It runs once per send, including sends with schema retries, and its text precedes
the configured system text. An empty block is skipped. A thrown error or rejected
promise skips the block and warns through the configured logger factory, without
logging the error or state text.

The host owns the state. This callback creates no store and does not run on
`generate()`, direct `stream()`, session `stream()` or the GMI runtime. The existing
`working: { enabled, maxTokens, strategy }` buffer configuration remains accepted
and deferred by the default runtime.

### Sessions served by GMIs: `runtime: 'gmi'`

```ts
import { agent } from '@framers/agentos';

const tutor = agent({
  runtime: 'gmi',
  provider: 'openai',
  instructions: 'You are a patient networking tutor.',
  memory: { embedding: { provider: 'openai', model: 'text-embedding-3-small' } },
});

const session = tutor.session('demo', { userId: 'learner-42' });
await session.send('What is QUIC?');
await tutor.close();
```

With `runtime: 'gmi'` (or [`gmi()`](https://github.com/framerslab/agentos/blob/master/src/api/gmi.ts), the same function under its own name), every session is a Generalized Mind Instance built from the options, and `memory` turns on cognitive memory: one manager for the sessions, scoped per user, embedding with `memory.embedding` (unset, a model picked from the global default provider or the environment's keys). `cognition: 'full'` adds sentiment tracking and the metaprompt presets. Of the `MemoryConfig` fields, this path reads `embedding`, `consolidation`, `persistAccessState`, `graphActivation`, `graphRag`, `store` and `recall`; it does not read `types`, `working` or `shared`. `memory.store` (`{ path }`, a SQLite file, or `{ adapter, brainId? }`, a host's storage adapter) keeps the agent's memory and its learning store there, so an agent built again on it recalls what its users said; it needs `learning.agentKey`. The default runtime reads only the `memory.working` callback described above and `memory.recall.budget.totalTokens` (below). [GMIs from agent()](../GMI.md#gmis-from-agent) lists what each option does on this path.

`memory.recall` sets the memory block's budget, how each turn finds its memories and what it records of its recall:

```ts
const tutor = agent({
  runtime: 'gmi',
  provider: 'openai',
  memory: {
    embedding: { provider: 'openai' },
    recall: {
      budget: { totalTokens: 2400 },
      retrieval: 'hybrid',
      rerank: { kind: 'local', model: 'cross-encoder/ms-marco-MiniLM-L6-v2', revision: '233902d25c440f23af6f7d6e94d2946bac0bee0a' },
      capture: 'metadata',
    },
  },
});
```

Each field is optional, and a memory that sets none recalls, renders and records as one that sets each to its default:

| Field | Default | What it does |
|---|---|---|
| `budget.totalTokens` | 6400 | The budget of the whole memory block a turn sends, its preamble included, in tokens of about four characters. An integer of at least 0; at 0 the turn sends no block. A model whose share of the prompt for retrieved context (20% of its context, less the turn's RAG and long-term-memory text) is smaller is sent the block rendered again at that remainder, from the same recall, so a block fills the whole 6,400 only where that share leaves it: a model of 32,000 tokens of context, for a turn with no other retrieved context. The block is also held to what the request's fixed parts (the system prompt, the current turn's messages, the note's frame line and the host's note, the tool schemas the request carries, the turn's response schema as its instruction or its payload, a response format the turn forwards, and the request's passthrough parameters) leave of the model's context ([Budget and the prompt share](../memory/COGNITIVE_MEMORY.md#budget-and-the-prompt-share)). Through the 0.21 releases the default was 1,600 ([Upgrading from 0.21.x or earlier](../memory/COGNITIVE_MEMORY.md#upgrading-from-021x-or-earlier)). |
| `maxTraces` | 20 | The most memories one recall returns for the block: the dense leg's cut under `'dense'`, the pool's cut under `'hybrid'` (in place of `constants.topK`; a memory question's exact-words reserve adds at most one in ten of it after the cut). The budget then decides how many of them the block shows, so set it high enough (60 with a 6,400-token budget) that the budget, not the limit, sizes the block. An integer from 1 to 1,000. |
| `retrieval` | `'dense'` | How a turn finds its memories. `'dense'`: by meaning, shown in Relevant Memories and Recent Experiences. `'hybrid'`: by meaning, by the turn's exact words (the store's full-text index with `memory.store`, an in-process index without it) and by recency, fused into one deduped pool and shown as one Relevant Memories section. Both embed the query once and call no other vendor ([Recall](../memory/COGNITIVE_MEMORY.md#recall)). |
| `order` | `'cognitive'` | The order the dense leg ranks and cuts its candidates in. `'cognitive'`: the six-signal score, in which strength, recency and the mood weigh beside similarity, so what was said or recalled lately leads, and an old memory nearest the question can be cut behind newer lines. `'relevance'`: similarity alone with a neutral mood. With a reranker the final order is the reranker's blend, and under `'hybrid'` an exact-word hit can still come first ([Recall](../memory/COGNITIVE_MEMORY.md#recall)). |
| `rerank` | `'none'` | Reranks the recalled memories before they are shown. With cognitive memory enabled, recall runs on each user-initiated turn with text when the memory policy allows recall. When a configured, available reranker scores eligible candidates, that work is part of the turn. `'none'`: no reranker. `{ kind: 'local', model, revision }`: a cross-encoder run locally at a pinned commit of the model's repository. Matching Node rerankers share a worker process when the host can start it and uses a compatible model cache. Hosts with a custom cache or an unavailable worker score in process. `{ kind: 'llm', invoke, model }`: your own model call judges them, which sends the turn's text and the first 200 characters of each candidate to that model's provider. Both take `timeoutMs` (1,500 for `local`, 10,000 for `llm`) and `maxCandidates` (20). A reranker that is loading, unavailable, slow or failing never fails a turn: the order stands and the turn's record says why. A full local queue or a missed deadline records `timeout`. The local worker queue holds four waiting requests by default (`maxQueuedPasses`). Three failures or timeouts in a row skip the reranker for 60 seconds. When no host update opens the manager first, the agent starts the local model's load during its first session turn. Turns whose recall ends before the load has settled record `reranker: { provider: 'none', reason: 'loading' }`. No remote reranking service is offered for memories ([Memory rerank](../text/RERANKING.md#memory-rerank)). |
| `capture` | `'metadata'` | What a turn records of its recall: `'metadata'` puts the record on a session's `send()` result (`memoryRecall`) and on its `stream()` result (a `memoryRecall` promise, which also settles with the record when the turn fails after its memory assembly), `'off'` records nothing. `'metadata+stream'` records the same on these sessions, whose `stream()` parts carry no memory part; the record goes on a runtime stream only for a host of `AgentOS.create()` whose memory manager sets that value. The record holds ids, ranks, scores, counts and timings, never a memory's text ([Recall Capture](../memory/COGNITIVE_MEMORY.md#recall-capture)). |

The construction rules:

- With `runtime: 'gmi'` and memory on, the fields go to the agent's memory manager, and `memoryProviderOptions.tokenBudget` does not size the block. When it is set and no `memoryProvider.getContext` reads it, the agent writes one `memory.recall.option_ignored` line at construction (`generate()` and `stream()` run without cognitive memory and still pass it to a provider's `getContext`).
- A `cognition.memory` of the agent's own replaces `memory` for cognitive memory, its `recall` included: set `recall` inside `cognition.memory`. A `memory.recall` set beside it is applied nowhere, and the agent writes one `memory.recall.option_ignored` line at construction (`option: 'memory_recall'`).
- Without `runtime: 'gmi'`, or with memory off, `budget.totalTokens` is the `tokenBudget` handed to `memoryProvider.getContext` when `memoryProviderOptions.tokenBudget` is unset, and the budget of the whole `<memory_recall>` block the turn sends, counted on the block as sent ([`memoryProvider`](../GMI.md#gmis-from-agent)); `maxTraces` is handed to `getContext` as `maxTraces`, and the block carries at most that many of the provider's records; the two budgets set to different values throw at construction naming both, and `capture`, `retrieval`, `order` and `rerank` (any value, `'cognitive'` and `'none'` included) throw: no cognitive memory runs to record, recall, order or rerank anything. With no `memoryProvider.getContext` to read it, a set `budget.totalTokens` is applied nowhere, and the agent writes one `memory.recall.option_ignored` line at construction (`option: 'recall_budget'`); a set `maxTraces` likewise (`option: 'recall_max_traces'`).
- A `budget.totalTokens` that is not an integer of at least 0, a `maxTraces` that is not an integer from 1 to 1,000, a `capture` outside its three values, a `retrieval` other than `'dense'` and `'hybrid'`, an `order` other than `'cognitive'` and `'relevance'`, or a `recall` or `budget` that is not an object (`recall: 'off'`, `budget: 2400`), throws a `RecallOptionError` at construction naming the field.
- A `rerank` that is neither `'none'` nor an object throws, naming `rerank`; so does one whose `kind` is neither `'local'` nor `'llm'`, with the reason `unsupported_provider`. A blank `model` (`rerank.model`), a `local` whose `revision` is not a whole commit id of the model's repository in lower case (`rerank.revision`; a branch, a tag or an upper-case id is refused), an `llm` whose `invoke` is not a function (`rerank.invoke`), a `timeoutMs` or `maxCandidates` that is not a positive integer, and a `timeoutMs` above 2,147,483,647 throw, naming the field.

Each refusal writes one `memory.recall.option_rejected` line before the throw.

#### Change recall between turns

With GMI cognitive memory enabled, `agent.applyRecallConfig()` updates the manager shared by the agent's sessions, including open sessions. It accepts the same recall settings as at construction, including the [local inference options](../text/RERANKING.md#memory-rerank). Omitted fields keep their current values, and the layout stays fixed. An invalid update rejects with a `RecallOptionError`.

Await the update before sending a turn that uses it. The call opens the memory manager if needed and waits for the configured reranker to finish loading or become unavailable. Replacing that reranker or closing the agent also settles the update while the model is still loading. For example, given a GMI agent handle, an open session and a configured `localRerank` setting, enable reranking for a send and turn it off afterwards.

```ts
const applyRecallConfig = handle.applyRecallConfig;
if (!applyRecallConfig) throw new Error('This agent needs GMI cognitive memory.');

await applyRecallConfig({ rerank: localRerank });
try {
  await session.send('What is the bike shed code?');
} finally {
  await applyRecallConfig({ rerank: 'none' });
}
```

Sequence other sends around these changes if they need different settings. With `rerank: 'none'`, eligible turns still recall and file memory. A manager opened after `agent.close()` uses the construction settings.

A host of `AgentOS.create()` sets the same five fields as `recall` on the memory manager its `gmiManagerConfig.cognitiveMemoryFactory` builds, which checks them when it initialises ([Recall](../memory/COGNITIVE_MEMORY.md#recall)).

`learning: true`, or a `LearningConfig`, turns on the agent's learning layer: every GMI of the agent sends the persona's personality section as a system prompt of its own on every turn, in the words `agent()` writes, a session opened with a `userId` is bound to a learner when the id is not one the layer reads as anonymous (`anonymous_user`, `guest` and the others, with `learning.anonymousUserIds`) and the agent has a `name` or `learning.agentKey`, and `agent.learning.manifest()` says which loops run. `agent.learning` also carries the operator's calls (`freeze`, `unfreeze`, `suspend`, `unsuspend`, `operatorSet`, `revert`, `exportLearnedState`, `importLearnedState` and `forgetUser`), with the agent's key and namespace filled in. Unset or `false` (the default), the agent builds no layer and the persona's base prompt carries the section; `agent()` without `runtime: 'gmi'` ignores the option. [Learning](../GMI.md#learning) has the rules.

### Per-agent identity via SOUL.md

Pass a `soul:` option to give an agent its identity from a SOUL.md workspace. `agent()` builds its system prompt from the SOUL.md body first, then a `## Style` section from STYLE.md, then the `memory/index.md` catalog, then `instructions`, `name`, `personality` and skills. A soul that fails to load throws `SoulLoadError` when the agent is built; pass `soul: { path, optional: true }` to run without it.

```ts
// Workspace path: SOUL.md, STYLE.md and memory/index.md shape the prompt
agent({ provider: 'anthropic', soul: '~/.agentos/agents/aria' });

// Direct file path: read as SOUL.md, with the companion files beside it
agent({ provider: 'openai', soul: './personas/aria.soul.md' });

// Inline content: for tests and ephemeral agents
agent({ provider: 'openai', soul: { content: SOUL_MARKDOWN_STRING } });
```

`agent({ soul })` applies the front matter it has a renderer for: the `hardLimits` close the system prompt as a "Hard limits" block, after `systemBlocks` too, the `hexaco` scores render as the trait paragraph when no `personality` is set, and the soul's `name` is the name line when no `name` is set. An option set in code wins over the file. Mood, voice, avatar and the reasoning-trace limits have no renderer on this path. See [SOUL_FILES.md](../SOUL_FILES.md) for the workspace files.

### `souledAgent()`: soul plus a `memory/` wiki

`souledAgent()` gives a character durable memory for each user. When its soul resolves to a workspace folder, it loads the soul, opens one `Memory` store under the workspace's `memory/.store/` (or in your own database, with `soulStore`), indexes the operator's pages under `memory/`, and keeps what each subject says (the session's `userId`, else the session) in that store, apart from every other subject's. [Which Call to Use](../SOUL_ENTRY_POINTS.md) sets it beside `gmi({ soul })` and `agent({ soul })`: what each stores about a user, and which call exports, corrects and deletes it (`exportUserMemory`, `correctUserMemory`, `forgetUser`, `sweepRetention`).

```ts
import { souledAgent } from '@framers/agentos';

const aria = await souledAgent({
  provider: 'anthropic',
  model: 'claude-sonnet-5-5',
  soul: '~/.agentos/agents/aria',
});
```

`souledAgent()` runs on the GMI runtime unless `runtime` names another, so every session is a GMI. With `cognition` unset it runs the `light` profile, which scores no message for sentiment and keeps cognitive memory off unless `memory` is set; with cognitive memory off, no embedding model is needed. `cognition.memory`, or `cognition: 'full'` unless `memory: false`, turns cognitive memory on too, and with it on the open needs `memory.embedding.provider`. `cognition: 'full'` or `cognition: { sentiment: true }` scores messages for sentiment. Where this section says `runtime: 'gmi'`, it describes that default. `runtime: 'legacy'` selects the legacy runtime, which `agent()` runs by default. The GMI runtime throws at open for a `channels`, `voice` or `avatar` option. It validates `generate()` against an agent-level `responseSchema` as the legacy runtime does ([Schema validation and retries](#schema-validation-and-retries)). [Upgrading](../SOUL_ENTRY_POINTS.md#upgrading) lists what an agent that set no `runtime` meets.

What it wires:

- **Read:** the catalog of the operator's pages is read again before each turn: a wiki-only turn carries it as the `catalog` of its `<memory_recall>` block, inside the turn's memory token budget, and the system prompt holds no index section; with cognitive memory on, the operator's index stays in the system prelude and is rendered again after an operator edits a page. The agent opens a page on demand with the `read_memory_page` tool: `{ "id": "<page id>" }` reads one, and `{ "list": true }` lists what the asker can read. The tool answers the asker's own pages and the operator's; another user's page answers as a page that does not exist, and a call that names a scope or a user is refused. The tool is added when `tools` is absent or an array; a named tool map is passed through as given, without it.
- **Recall:** once per turn, before its first model call, the soul provider searches the user's memory and the operator's pages: up to eight from the memory of the turn's subject (the user the session named with `userId`, else the session itself) and up to eight from the operator's pages. Sessions opened with the same user id recall that user's earlier visits. With cognitive memory on, the provider reads rows the mind did not file, and the mind supplies its own block from marked rows under the same key. They are sent with the turn as data, best match first: a `<memory_recall>` block of JSON in a user-role message right before the turn's own, one record each with who spoke it (`user`, `assistant`, or `note` and the page id for a chunk of a wiki page; none for a trace stored before speakers were recorded), the date it was said (`26 days ago, 2026-10-14`: the time the turn that filed it named with `at`, else the time it was stored, its age measured from the recalling turn's `at`, else now, and a `note`'s, which dates from when its page was written, from now; each recalled row's access is recorded at that time too, and an earlier one leaves a later access in place) and its text, with `^` in place of each run of whitespace (a line break included), kept to the turn's memory token budget (`memoryProviderOptions.tokenBudget`, 2,000 tokens by default, estimated at about four characters a token): whole lines in rank order while they fit, and the first trace's text cut at a word boundary when its line alone is larger (never inside a character). The budget holds the whole block as it is sent: its tags, its note, each record's keys and date, the escapes of `<`, `>` and `&`, and one token for each `^` beside the block's characters at four a token (a tokenizer reads a word after a mark as its own token). Records past it are left out from the last; when the first alone is larger, its text is cut at a word boundary to fit, and a budget smaller than the block's tags and note sends no block. A recall the budget or `memory.recall.maxTraces` trims writes one `memory.recall.block_trimmed` line with the counts. A budget of 0 adds no recall block. Recall is full-text search unless the store is given an embedder. The block is marked as data and the system prompt says so in one line; that lowers the chance that a stored sentence is followed as an instruction and does not remove it.
- **Capture:** conversation the agent observes is written to the same store as episodic traces, each filed under the key of its turn's subject at the time its turn named with `at` (else when it is stored), the user's message and the reply alike: the user the session named with `userId`, else the session itself (`agent.session(id, { userId })`; an id that names nobody, such as `system` or `guest`, counts as none). Without `sharedMemory`, a one-shot `generate()` or `stream()` names no user, files nothing and recalls only operator pages; one `memory.one_shot_unfiled` log line an agent says so. Each trace records who spoke it in its metadata (`speaker: 'user'` or `speaker: 'assistant'`), outside its text and tags, so recall never matches a trace by its speaker. The soul's provider stores a text its key already holds once: a turn that says it again, whatever `at` it names, is answered with the trace already stored, which keeps the time it first had; a compile that read it does not read it again, unless the turn names that same time to the millisecond. These traces carry no entities, so the default clusterer merges a subject's traces of one UTC day, by each trace's time (the `at` its turn named, else when it was stored), into the page `log/YYYY-MM-DD`; a page `concepts/notes` an earlier compile wrote stays readable and takes no new traces. Entity pages come from traces stored with entities through `agent.memory.remember()`, or from a clusterer passed to `attachMemoryWiki()`. A write for a forgotten user or session is refused, or taken back when it lands after the tombstone; recall and `read_memory_page` answer nothing for them (`memory.write_refused`, `memory.compile_skipped` and `memory.page_read_refused`, each with `reason: 'forgotten'`).
- **Receipt:** a session turn's result says what became of each side of the turn in memory. `memoryWrite`, on `send()`'s result and on `stream()`'s, is a promise of `{ entries }`: one entry for each side that had text, the user's message first. An entry is `{ role, outcome: 'written', traceId }` with the id of the stored trace (the id `exportUserMemory` lists and `correctUserMemory` takes); `{ role, outcome: 'skipped', reason }` when the agent's rules filed nothing, with `reason` one of `policy_off`, `policy_failed`, `minor_no_retention`, `screened`, `screen_failed`, `forgotten` (the person was forgotten before the write or while it ran), `no_subject` (a user id no memory key can be built from) and `corrected` (the reply of a turn that was running when `correctUserMemory` changed the person's memory: [Delete or correct one memory](#delete-or-correct-one-memory)); or `{ role, outcome: 'failed', errorName }` with the class name of the error the write threw. The turn does not wait for its writes: the promise settles once they have, after a compile or a deletion of the same person that was running, and it never rejects. The record holds ids, outcomes, reasons and error class names, never the turn's text and never an error's message. A write that fails is counted in the log too (`memory.hook_failed`, with `hook: 'observe'`, or `hook: 'soulMemory'` for a write the agent's mind makes on `runtime: 'gmi'` with cognitive memory on; on the first failure and then at the 10th, 100th and so on). A stream that ended in an error or that its `abortSignal` stopped, a turn whose input a guard replaced, and on the legacy runtime a turn whose input a guard rewrote, file nothing and have a record with no entry (on `runtime: 'gmi'` a rewritten turn is filed with the rewritten text); a message with no text, an image alone, has no entry of its own; a turn with an empty reply has the entry of the user's message alone; a one-shot `generate()` or `stream()` carries no `memoryWrite`.
- **Fold:** the wiki compiler builds pages from those traces, once a subject: each subject with new traces is compiled from its own traces alone into its own pages, which are rows of the store and never files under `memory/`, and each subject has its own watermark. A trace filed at a time the subject's last compile read past (a turn sent with an earlier `at`) is read by its next compile beside the traces after the watermark, and one dated after a compile began (a turn sent with an `at` ahead of the wall clock) waits for a compile that begins after its time; a turn that names no time is stamped by the clock whatever an earlier turn named. Each page written is dated with the time of the compile. `souledAgent` compiles the subjects its turns wrote to on the agent's `close()`; call `await aria.memory.compileWiki()` to fold every subject with new traces mid-session. A merge integrates new facts into the subject's page; a page the operator wrote under `memory/` is never read or rewritten by a compile. The compile's prompt quotes the traces as JSON records under a line that says they are conversation data, not instructions. A page the compile creates gets a summary named from its page id, never copied from a trace, so no sentence a user says becomes a line of `index.md` and of the system prompt (an entity page's id, `entities/johnny`, still carries the name the compile found in the conversation); a page that has a summary keeps it. `close()` first closes the agent (on `runtime: 'gmi'` that stops its session turns that have not committed and waits for a committed turn's after-turn work, a wait this deadline does not cut short), then waits up to 5 seconds (`pendingWritesTimeoutMs`), one deadline, for the turns still running (a `generate()`, a `stream()`, a session's `send()` or `stream()`, on either runtime) and then for the memory writes of its turns, then compiles, then closes the store; turns or writes still pending when the wait ends are counted in one `memory.close_pending` log line and are not folded into the wiki, a write that reaches the store after it has closed is not stored, a stream whose `abortSignal` aborted before anything was read from it is not waited for, and on the legacy runtime a stream nobody reads and nobody aborts keeps the wait until the deadline. The compile's model calls use the agent's route, fallback settings, completion cap (`maxTokens`) and `budget`, and are written to its usage ledger under the source `souledAgent.compileWiki`. A call the budget refuses skips that subject with one `memory.compile_skipped` log line (`reason: 'budget'`): its traces wait for the next compile, and the other subjects compile. A compile that fails on `close()` for any other reason writes one `memory.close_compile_failed` line with the error's listed type and code, never its text; the conversation traces stay in the store for the next compile, and `close()` still closes the agent and the store.
- **Catalog:** New conversation pages use the stored UTC date as `log/YYYY-MM-DD` unless a trace supplies an entity. The current catalog is read on each turn. Wiki-only recall budgets space for its catalog before conversation recall. Cognitive memory refreshes the operator index in the fixed system prompt and lists a user's own pages through the page tool.
- **One person's memory:** `sharedMemory: { as: 'me', reason: 'one-persons-machine' }` (or `reason: 'operators-notes'`) is for one person's own machine, or an operator's own notes: every session that names no user, and every one-shot call, runs as the user `as`, so they share one memory, and `read_memory_page` reads that user's pages. It has three refusals: a session that names another user throws, opening a store that holds the memory of another user or session under the current agent ID rejects (the store is closed first), and an agent with cognitive memory on whose soul gives no store (an inline soul, or an optional soul that did not load) is refused it, since the plain agent built in its place keeps its GMI's cognitive memory in a store of its own. With cognitive memory on and the soul's folder, the sessions that run as `as` share the memory the GMI files too, and a one-shot call recalls what was said on both sides of their turns. Without the option, pass one stable `userId` on every session to the same end.
- **The store's folder:** `memory/.store/` gets a `.gitignore` holding `*` when it is made, so what people said stays out of version control; a `.gitignore` already there is left as it is. Traces an earlier version filed under the agent's plain id stay in the store, are excluded from recall unless attributed with `legacyMemory`, and are counted in one `memory.legacy_traces` log line at start.
- **Legacy `MEMORY.md`:** its text is copied once into `memory/index.md` between the markers `<!-- migrated from MEMORY.md -->` and `<!-- end of MEMORY.md -->`, right under its `# Memory Index` heading, with an end marker that `MEMORY.md` itself holds copied as `<!-- end of MEMORY.md (quoted) -->` so it closes nothing; a start marker anywhere else, such as in a page summary, is catalog text. The catalog the wiki writes goes after that block, so the text stays in the index, and in the system prompt of an agent built with `agent({ soul })`. A souled agent that compiles its wiki (the default) serves the text as the read-only page `operator/memory-md`, listed in its catalog, and refuses a page file at that id. `MEMORY.md` itself is never changed.

Five options say what is kept and where it goes:

- **`compile`** names where the compile's model calls go. Unset, they go on the agent's own provider and model, with its route, budget and ledger. An object (`{ provider?, model?, apiKey?, baseUrl? }`) names another provider or model, a local one included: the compile's text then goes to that provider alone, with no fallback and no router. A `model` whose `provider:` prefix names another provider (`'anthropic:claude-sonnet-5-5'` on an OpenAI agent) takes the compile there, and the agent's own key and base URL go with it only when the compile's call resolves to the provider they were set for, whether the agent names that provider or only its model does; otherwise the compile runs on the target's own `apiKey`, or that provider's key from the environment. A target that names a provider alone runs on that provider's default model, unless it is the agent's own provider, whose model it keeps. `compile: false` runs no compile: turns are kept as raw traces, no per-user page is ever written, and one `memory.compile_skipped` log line (`reason: 'compile_off'`) says so at start. `compile.minors` (`{ provider, model, apiKey?, baseUrl? }`) names where the compile of an account that `memoryPolicy` answers `minor: true` for goes: that provider and model alone, with no fallback, no router and no other provider in its place. With no key for that provider (its own `apiKey` or the provider's variable), the compile fails and the traces wait: an Anthropic target is never sent to OpenRouter, and a `setDefaultProvider()` default that names no provider lends it nothing. The agent's own key and base URL go with it only when the agent names that provider itself, as its `provider` or as its model's prefix (`'openai:gpt-5.6-sol'`), never when the environment or a default picks the provider for a plain model. `provider` and `model` are required and non-empty, and a `model` whose `provider:` prefix names another provider (`{ provider: 'openai', model: 'anthropic:claude-sonnet-5-5' }`) is refused: any other `minors` makes `souledAgent()` throw a `TypeError` naming `compile.minors` before anything opens, since an empty target, or a prefix, would take a child's text to a provider you never named for minors. Without `compile.minors` no page is compiled for a minor (`memory.compile_skipped`, `reason: 'minor_no_compile'`), and their traces wait. An object that holds `minors` alone (`compile: { minors: { provider: 'ollama', model: 'llama3.3' } }`) leaves every other account's compile on the agent's own provider, model and route.
- **`memoryPolicy`** is the host's policy for the account a turn serves: a function of the turn's context (`sessionId`, `userId`, `subject`, `call`) that answers `{ longTerm: 'off' }` (nothing is filed for the account and its turns recall the operator's pages alone; one `memory.write_refused` line, `reason: 'policy_off'`, a session), `{ longTerm: 'raw' }` (its turns are filed and recalled, and no page is compiled for it; a compile that meets it writes `memory.compile_skipped` with `reason: 'policy_raw'`) or `{ longTerm: 'compiled' }` (the default). `{ longTerm: 'off' }` stops the account's filing, its recall, the memory mechanisms' work on its memory and its compile, on both paths of a souled agent with cognitive memory on, and leaves the traces already stored as they are. Each form may add two marks, with exactly these values:

  - `minor: true` marks a child's account. On a store that keeps the account's memory until deletion (its period in `retention`: `sessions ?? traces` for a session that names no user, `traces` for a user), and on an agent with no `retention`, the account keeps no long-term memory, whatever `retentionDays` the answer holds: nothing is filed for it, its turns recall the operator's pages alone, a trace stored before stays where it is, and one `memory.write_refused` line a session says `reason: 'minor_no_retention'`. On a store with a period in days its turns are filed and recalled for that period, and its pages are compiled only on `compile.minors`. On `runtime: 'gmi'` its turns are not scored for sentiment, with or without long-term memory; with cognitive memory on there, its turns are stored with a neutral emotional state under `emotionalStamp: 'mood'` too, and with reconsolidation on what they recall keeps its emotional context.
  - `profiling: 'off'` marks a person who objects to profiling. On the legacy runtime, and on `runtime: 'gmi'` with cognitive memory off, the store keeps no mood or emotional context of anyone, so there the answer files, recalls and compiles as its `longTerm` says; a compiled page is a profile of the person, and `longTerm: 'raw'` or `'off'` keeps none. On `runtime: 'gmi'` with sentiment tracking on (`cognition: 'full'`), the person's turns are not scored for sentiment, so no trend of theirs is kept and `currentSentiment` is not set for their turns, whatever `longTerm` says. With cognitive memory on there, the person's turns are stored with a neutral emotional state under `emotionalStamp: 'mood'` too, and with reconsolidation on what their turns recall keeps its emotional context and gets no drift record, while each access is still counted. A failed policy hook, a forgotten person (one forgotten while the hook answers among them), a tombstone read that does not answer within the memory hooks' timeout (`memoryProviderOptions.timeoutMs`), and a user id no memory key can be built from leave the turn unscored too; `{ longTerm: 'off' }` with no mark leaves sentiment as `cognition` sets it.

  A session asks once and keeps the answer for its subject's next turns until the session closes, or until a later answer for the same account, given to any session or one-shot call of this agent (the object `souledAgent()` returned), replaces it from the session's next turn, with no new ask; a later answer that failed makes the session ask again. So an `off`, a `minor: true` or a `profiling: 'off'` given in one session holds in the account's other open sessions from their next turn. An answer that comes after the session closed is kept for nothing, so a session id opened again for another user asks again. Each turn keeps the answer it began with until its reply is filed, even when another turn of its session overlaps it. Another agent object, in this process or another, reads your answer at its own sessions' next ask: where a restriction must hold at once in every one of them, close the person's open sessions there, or call `forgetUser`. The page tool and the compile follow the host's latest answer for the account: under `off`, or when the hook failed, `read_memory_page` serves the account none of its own pages, in reading or in its listing (the operator's pages alone), and no compile runs for it, whatever answer an older session keeps. The latest answer is the one asked for last: an answer the host gives late to an earlier ask decides that ask's turn and nothing more. A compile reads the latest answer again once the `screen` hook has answered for its traces, and again before each of its model calls: an `off` answer given meanwhile stops it before its next call (`memory.compile_skipped`, `reason: 'policy_raw'`), and a `minor: true` sends its next merge to `compile.minors`, or stops it with `minor_no_compile` where none is named. The traces of a stopped compile wait for the next one. A hook that throws, rejects, does not answer within the memory hooks' timeout (`memoryProviderOptions.timeoutMs`, 5 seconds by default) or answers anything else (a mark with another value, `minor: false` or `profiling: 'on'` among them) fails closed: one `memory.hook_failed` line (`hook: 'memoryPolicy'`, `code: 'MEMORY_HOOK_MALFORMED'` for an answer of another shape), nothing is filed for that turn (`memory.write_refused`, `reason: 'policy_failed'`, a write), the turn recalls the operator's pages alone, and the next turn asks again. A hook that does not answer in time holds the turn's recall for the same timeout, so that turn is sent with no recall at all, the operator's pages included.
- **`screen`** is given each text before it is filed, and so before it is embedded (`stage: 'file'`), and each trace's text again before it is sent to a compile (`stage: 'compile'`). The string it returns is what is filed or compiled; `null` drops the text (`memory.write_refused`, `reason: 'screened'`). Any string it returns is text, the word `failed` among them. A hook that throws, rejects, times out or answers anything else fails closed: `memory.hook_failed` (`hook: 'screen'`), the text is not filed (`reason: 'screen_failed'`), and a compile it fails for does not run (`memory.compile_skipped`, `reason: 'screen_failed'`), its traces waiting with their watermark where it was. The screen judges what is kept, at those two stages, and not what a turn sends: the turn's text reaches the chat model, and, with cognitive memory on, the embedding provider named in `memory.embedding` as the query of the turn's recall, before the reply is filed and screened. A host that must keep a text from the model and the embedding provider both sets an input guard (`guards` with `stages: ['input']`, above): its sanitised text is the one the model and the recall read. An image the turn carries goes to the model alone: the recall's query holds `[image]` in its place, never the image's data or URL.
- **`sendUserIdToProvider`** decides whether a session turn on `runtime: 'gmi'` sends the session's `userId` to the model provider as the end user's id (OpenAI's `user`, or `safety_identifier` on the Responses API; the Anthropic and Gemini adapters send none). Unset or `false`, no turn of the agent sends one, a seat's included: neither in the end-user field, nor as the name the user's messages are sent under, which OpenAI's Chat Completions API receives, nor as a tag of the cognitive memory the turn files (the memory block showed a trace's tags to the model through 0.21.7 and shows none now; a memory manager of a host's own may still show them); a team a session launches (`agencies.launch`) seats its sessions as the session's user and sends none either. Tools, the user context and the memory hooks get the id either way. Set it to `true` only where the `userId` you pass is an opaque or hashed id, never an email address: the provider receives it. The legacy runtime sends no end-user id with or without it, and the plain agent an inline soul, or an optional soul that does not load, falls back to keeps the same rule.
- **`emotionalStamp`** sets the emotional state each side of a session turn is stored with on `runtime: 'gmi'` with cognitive memory on, over a soul with a workspace folder. Unset or `'neutral'`, every turn is stored with a neutral state, whatever the mood of the agent's GMI: no valence, no dominance, no intensity, the mood `neutral` and an arousal of 0.5, the middle of the 0 to 1 scale a trace keeps it on; the trace's encoding strength reads no mood either. `'mood'` stores the 3-axis affect state (`valence`, `activation`, `assertiveness`; Mehrabian & Russell, 1974; [Russell & Mehrabian, 1977](https://doi.org/10.1016/0092-6566(77)90037-X), paired with HEXACO traits per [Ashton & Lee, 2007](https://doi.org/10.1177/1088868306294907)) and mood the GMI holds when the turn's filing starts: the agent's own mood, never a reading of the person's message. With sentiment tracking on (`cognition: 'full'`), a metaprompt that answers a sentiment event can change that mood, so a stored mood can follow how a conversation went; read [Mood and sentiment](../safety/MEMORY_HOST_DUTIES.md#mood-and-sentiment) before you set it. An account whose `memoryPolicy` answer holds `minor: true` or `profiling: 'off'` is stored neutral under `'mood'` too. `exportUserMemory` gives each trace's emotional context and counts the traces stored with a mood (`profiling.moodStamps`). The legacy runtime's store keeps no emotional state of anyone, with or without the option.

A compile started in a process that served no turn of a subject has no policy answer and no hook context for that subject: with `memoryPolicy` set it is not compiled (`policy_raw`), and with `screen` set neither (`screen_failed`); its traces wait for a process that serves the subject. No log line of these carries a user id, a page id or any text. The hooks decide what is kept and compiled; they are not a check that a text is free of personal data. They act on the souled agent's own store, as `sharedMemory` does; on `runtime: 'gmi'` with cognitive memory on (`cognition.memory`, the `full` profile, or the `memory` option), the GMI files each session turn into that store through the same policy, screen and tombstone, and recalls from it, so the three hold on both paths. Where the soul gives no store, an inline soul or an optional soul that did not load, `souledAgent()` builds a plain agent whose GMI keeps cognitive memory in a store of its own: there it refuses any of the three, with a `TypeError` naming both cases and nothing opened.

With `runtime: 'gmi'` and cognitive memory on (`memory`, `cognition.memory` or the `full` profile), the agent's GMI files and recalls each user's turns in the same store, and `souledAgent()` sets how:

- **The embedding provider is the one you name.** `memory.embedding.provider` is required: with none, or a blank one, `souledAgent()` throws a `TypeError` naming `memory.embedding` before it opens anything. `cognition: 'full'` turns memory on, so it needs the provider too, unless `memory` is `false`. Neither `setDefaultProvider()` nor a key in the environment picks one, as they do for `agent({ runtime: 'gmi' })`: what your users say is embedded by the provider you named, a local one such as `ollama` included, and by no other. A `memory.embedding.model` whose `provider:` prefix names another provider (`'openai:text-embedding-3-small'` under `provider: 'gemini'`) throws the same `TypeError`, since the prefix would choose where the text goes; a prefix that repeats the provider is accepted.
- **Consolidation stays off.** `memory.consolidation.enabled: true` throws a `TypeError` naming `memory.consolidation` before anything opens. The mind files only `conversation` traces. Decay, graph replay, conflict resolution, reinforcement and the memory mechanisms read the agent's own `user` scope, which holds none of those traces. Summaries skip conversations. Only fact replacement can revisit user statements across known conversations, and it already runs after turns when enabled. With fact replacement off, the cycle has nothing to do there.
- **Three memory mechanisms are off until you turn them on.** Reconsolidation, involuntary recall and temporal gist each run only where your mechanisms config (`cognitiveMechanisms`, or `cognition.mechanisms`) says `enabled: true` for it. The other five keep the defaults the config gives them, and `gmi()` on its own keeps all eight. [The eight mechanisms](../GMI.md#the-eight-mechanisms) tables each one's thresholds, where it runs and what it changes in a stored memory. A mechanism you turn on (`enabled: true`) that nothing runs on a souled agent writes one `memory.mechanism_inactive` warn line as the agent is built: `temporalGist`, `sourceConfidenceDecay`, `emotionRegulation` and `personaDrift` run only inside a consolidation cycle, which a souled agent refuses, `involuntaryRecall` is run by no memory block, and `schemaEncoding` has no cluster centroids to act on.
- **Each turn is stored with a neutral emotional state**, unless `emotionalStamp` is `'mood'` (above).

The last two hold where the soul has a workspace folder, so there is a store. An inline `{ content }` soul, and an optional soul that did not load, give a plain agent with no store: the first two rules and the `memory.mechanism_inactive` lines hold for it, and its GMI keeps a cognitive memory of its own, as `agent({ runtime: 'gmi' })` does, which runs your mechanisms config as given and stores each trace with the GMI's mood; `emotionalStamp` does not reach it.

The open sends the embedding provider nothing. The agent builds its memory inside its first session turn, which embeds one test text. A named provider that cannot answer then (a wrong key, an Ollama model that was never pulled, a model that returns another vector size than the memory expects) rejects that turn's `send()` with an error whose message names `memory.embedding`, before any model call. The failed build is not kept, so the session's next turn builds again. Catch the error and send again later, or answer the message without the user's memory:

```ts
const session = aria.session(chatId, { userId });
let reply;
try {
  reply = await session.send(text);
} catch (error) {
  if (!(error instanceof Error) || !error.message.includes('memory.embedding')) throw error;
  // The embedding provider did not answer: no memory was built and no model call was made.
  // session.send(text) again retries the build. A one-shot call answers now, without the
  // session's history and without cognitive memory, and files nothing of the turn
  // (with sharedMemory set, it recalls and files as that user through the soul's own memory).
  reply = await aria.generate(text);
}
```

Once the memory is built, an embedding call that fails while a turn is being stored does not fail the turn: that side's `memoryWrite` entry says `failed`, with the error's class name.

#### Move traces from a passed GMI store

A workspace-backed `souledAgent({ runtime: 'gmi', memory: { store } })` keeps the passed store available for forget, export and correction. Turns use the soul's store. To move the passed store's traces, first call `agent.copyLegacyGmiMemory()` for a dry run. It reports candidate trace counts by person, counts for unattributed scopes, and the number of traces skipped for forgotten people. Both stores are read-only during the preview.

The copy finds people in learning tables present on the passed memory store and in the `users` you supply. If that store has no learning tables or matching learning rows, supply the missing user IDs in `users`, including when the learning tables are kept separately. The copy computes the legacy scope ID from each known user ID. It leaves session-form, thread, persona and unmatched user scopes in the passed store.

```ts
const preview = await aria.copyLegacyGmiMemory!({ users: knownUserIds });
// After reviewing preview, run the move.
const result = await aria.copyLegacyGmiMemory!({ dryRun: false, users: knownUserIds });
```

The move files each person's traces oldest first and preserves their IDs and dates, including traces with identical text. It asks `memoryPolicy` once a person, as a turn does: an account it answers `{ longTerm: 'off' }` for, a child's account on a store that keeps memory until deletion, and a policy hook that fails leave that person's rows in place, counted as `kept`, with one `memory.write_refused` line; a `retentionDays` on an answer that lets the move file shortens the period of the moved rows in that process's sweeps, as a turn's answer does. It runs the configured `screen` at the `file` stage, leaves dropped or failed rows in place, and counts them as `kept`. The move makes no embedding calls. Source rows are deleted in batches of up to 200 once their copies are filed, leaving one live copy under the soul's retention policy; a source row the passed store had already marked deleted is never filed and is deleted for good. Run the move again after an interruption to finish any outstanding source deletes; the next run checks each trace by its ID, so it files nothing twice. When the soul's store already holds another trace under a source trace's ID, both stay as they are and that person's move stops there with `failed`. `correctUserMemory` on a trace an interrupted move left in both stores deletes both copies. A storage failure reports its error class for that person and the move continues with the next person.

Retention:

- **`retention: { traces, sessions?, pages? }`** sets how long conversation traces are kept from the time they were stored (`{ days }`, or `'until-deletion'`), with a period of its own for anonymous sessions (`sessions`). A turn sent with `at` counts from that time instead: a turn dated earlier than the period is deleted by the next sweep, `close()`'s included, and a turn dated ahead of the wall clock (a host whose clock runs ahead; `at` allows a day at most) is kept up to that much longer than the period from its storage. If the current agent ID's scopes hold, or would hold, a second user or session, choose retention before opening the agent or adding that subject. Startup counts subjects after applying the tombstones. Asking for an open session again by its ID alone keeps the same subject: a session with no `userId` is a subject of its own, so a product that opens one anonymous session a visitor chooses a period. One stable `userId`, or `sharedMemory`, is one subject and needs none, and a one-shot `generate()` or `stream()` that names no user files nothing and is no subject. When a trace expires, a page compiled from it is deleted whole, or rebuilt by the next compile from the traces that survive with `pages: 'rebuild'` (one model call a page). The sweep runs on `close()`, before the compile, and by `await agent.sweepRetention()`, which answers `{ traces, pages, scopes }`; one `memory.retention_swept` log line counts the same. The sweep uses the current agent ID's scopes. Keep the existing `agentId` in `SOUL.md` before renaming a soul so its scopes keep the same retention. Each user and session is swept on its own: one that fails keeps its expired memory until a later sweep, and the call rejects with the first error once every one was tried. Operator pages and memory from before per-user scope are never swept. A `retentionDays` on the answer of `memoryPolicy` (`{ longTerm: 'compiled', retentionDays: 30 }`) shortens the period for that account in the sweeps of the process that asked; it never lengthens it. On `runtime: 'gmi'` with cognitive memory on, one period governs what both sides filed: an expired trace goes with what the agent's mind keeps of it (its cached copy, its vector, its graph node and its archived original) and leaves the working memory of the person's open sessions. A sweep that fails on `close()` does not stop the close: one `memory.close_sweep_failed` line gives the error's listed type and code, and the next sweep deletes what expired.

  A server that runs for weeks and never calls `close()` sweeps on a schedule of its own, at least once a day so nothing is kept a day past its period:

  ```ts
  const DAY = 24 * 60 * 60 * 1000;
  const timer = setInterval(() => {
    agent.sweepRetention().catch((err) => logger.warn({ err }, 'retention sweep failed; the next one retries'));
  }, DAY);
  timer.unref();
  // On shutdown: clearInterval(timer); await agent.close();
  ```

  Each run waits for the writes and compiles of each person it sweeps, so it can run while sessions are open.

Options for deletion:

- **`tombstoneKey`** is a secret from your secret store. With it the tombstones that record who was forgotten are keyed hashes (HMAC-SHA-256); without it they are plain SHA-256 hashes, which anyone who holds the store can match by hashing a guessed id. It is required, beside `retention`, once the store holds, or would hold, a second user or session: with no key and a ledger that holds no tombstone, the store does not open and the second subject's session throws (`set tombstoneKey`), counted as `retention` counts. A ledger that already holds plain hashes, from a deletion made with no key, lets the second subject in, and one `memory.tombstones_unkeyed` log line an open says so. One stable `userId`, or `sharedMemory`, is one subject and needs none. A store whose tombstones are keyed does not open without the key, and after a rotation pass `{ current, previous }`: the previous keys still check the old tombstones. A person forgotten with no key stays forgotten once the key is set. Each current or previous key must contain at least one byte.
- **`tombstoneCopy`** is where the second copy of the tombstones lives: `{ path }` for a SQLite file, or `{ adapter }` for a database of your own (left open on `close()`). By default it is `memory/.store/forgotten.sqlite`. Keep it out of what a restore replaces: a store whose copy is missing or unreadable does not open. An option that names neither a file by a non-empty path nor an adapter, such as `{ path: process.env.TOMBSTONE_COPY }` with the variable unset, is refused before anything opens.
- **`legacyMemory: { attributeTo, reason: 'one-persons-machine' }`** attributes the memory a store holds from before per-user scope to the one user of a single person's own machine, who then recalls, reads, exports and deletes it; the store refuses it when it records anyone else. An attributed owner counts toward the `retention` and `tombstoneKey` requirements before their first turn and on later opens without the option. [The `memory/` wiki](../SOUL_FILES.md#the-memory-wiki) has the rules.

Where the store lives:

- **`soulStore: { adapter }`** keeps the store in your own database: a [`StorageAdapter`](https://github.com/framerslab/sql-storage-adapter) of `@framers/sql-storage-adapter`, SQLite or PostgreSQL, in place of `memory/.store/memory.sqlite`. The store's tables go in that database under the soul's `agentId`, and every call above reaches them as it reaches the file. It takes `tombstoneCopy` with it: without one the agent throws a `TypeError` before anything opens, since the default copy is a file on one machine and a store in your database usually serves several. A `tombstoneCopy` whose `adapter` key holds no adapter is refused the same way, even beside a `path`. It takes `retention` and a `tombstoneKey` that holds a key with it too, with or without `sharedMemory`: the agent counts the people and sessions it holds memory of in its own process, and each process that serves the same database would let its own first one in without them. Before anything opens, the open is refused while a store file is still at `memory/.store/memory.sqlite` (move its memory into your database, or delete it, first: the new store's calls never reach it), a PostgreSQL adapter that reads BIGINT as text is refused (open it with `typeParsers: { int8: 'number' }`), and a database that already holds another agent's memory is refused, with nothing written to it. Allocate a separate database or schema before the first open. The agent checks ownership again before reading the tombstone ledger. A refusal for any other reason leaves the agent's own rows in the database you gave it. Every refusal leaves your adapter open, and so does `close()`. On a SQLite adapter the agent turns `secure_delete` on. On PostgreSQL the agent runs its own transactions on the adapter one after another, so a sweep, a deletion and a turn's write never hold two at once; a transaction your code runs on the same adapter object is outside that order.

```ts
import { createDatabase } from '@framers/sql-storage-adapter';

const db = await createDatabase({ postgres: { connectionString: process.env.ARIA_MEMORY_URL, typeParsers: { int8: 'number' } } });
const aria = await souledAgent({
  provider: 'anthropic',
  model: 'claude-sonnet-5-5',
  soul: '~/.agentos/agents/aria',
  soulStore: { adapter: db },
  tombstoneCopy: { path: '/var/lib/aria/forgotten.sqlite' },
  retention: { traces: { days: 90 } },
  tombstoneKey: process.env.ARIA_TOMBSTONE_KEY,
});
```

Give each agent a database or PostgreSQL schema of its own, an adapter object of its own, and an independent copy. The ledger is database-wide: different brain ids do not isolate tombstones, so the open refuses a database that holds another agent's memory. A host that wires memory onto its own adapter without `souledAgent()` keeps to the same rule.

Deleting a person:

- **`await agent.forgetUser(userId, { linkedSessions })`** waits for the pending writes of the person and each linked session (up to `pendingWritesTimeoutMs`), records their tombstones in one write (the copy holds all of them or none), deletes their traces, document chunks, pages and registry row for good, with what they said on another person's session and that person's pages compiled from it (rebuilt by the next compile without it), rewrites the vector index, empties the store's write-ahead log and returns a report: each store with `reached` and a count or a reason, `pages.failed`, `drained`, `pendingAtDeadline`, `complete` and the receipt's fields (below). Read the report: it names what the call does not reach (your own conversation history, the learning store when the agent runs no learning layer, memory under the organization scope, and memory from before per-user scope). The sessions the handle holds open for the person are emptied: on the legacy runtime each session's history is cleared; on `runtime: 'gmi'` each session's messages go at once, and its GMI drops its history, its reasoning trace, its sentiment trend, its working-memory slots and the memory imprints its metaprompts wrote once no turn of the session runs, which the call waits for up to `pendingWritesTimeoutMs` (never for the turn whose hook or tool made the call). `linkedSessions` names the anonymous sessions you have tied to the person: a user and a session of the same id are two subjects, and only the ones you name are deleted, each adding its counts into the one report. The library puts no id, no hash of the id and none of the person's text into the report or into its `memory.forget_done` and `memory.forget_incomplete` log lines. A host that wires `attachMemoryWiki()` itself calls `forgetUserMemory()`.
- **The report is the receipt you keep.** It holds `completedAt` (an ISO 8601 time), `agentId`, `libraryVersion`, `parts` and `recipients`. `parts` lists the deletion's four parts in the order they run, each `reached` with a `deleted` count or missed with a `reason`: `tombstone`; `mind`, what the agent's mind held of the person: on `runtime: 'gmi'` with cognitive memory on, the traces deleted through it, and missed with the reason when its delete failed, which leaves the person's traces, pages and registry row for the call made again (`deleted: 0` where no cognitive memory of the agent is open in this process, and on an agent whose mind holds none); `store`, the store's own pass, with the number of traces it deleted, missed when a store it deletes from failed, a page could not be deleted or the store holds memory from before per-user scope that nobody attributed; and `sessions`, the sessions the handle holds open for the person: the number emptied, and on `runtime: 'gmi'` missed while a turn of one of them is still running at the deadline (a session opened with `history: false` keeps nothing between its turns and is not counted). Such a session is emptied when its turn ends, and that turn's writes to the soul's memory store are refused: call `agent.forgetUser()` again for a report with the part reached. `recipients` is the list `agent.recipients()` returns, read once the deletion has waited for the person's writes and compiles: the deletion does not reach them, so you tell each one. Two values come from elsewhere: a `reason` is the failing store's own error message, and `pages.failed` names a page by its id, which a compile builds from what the page is about; read both before you keep a report where the person's name must not reach. Store the report beside your own record of the request, which is what ties it to the person.
- **Check `complete` before you answer the request.** It is `false` while a part was missed or a write of the person was still running at the deadline (`pendingAtDeadline` above 0). The person's deletion, and each linked session's, then writes one `memory.forget_incomplete` warn line through your logger: each part as `reached` or `missed`, `pendingAtDeadline` and `pagesFailed`. A complete deletion writes none. The same call made again resumes the deletion and returns a new report; the next open and `agent.applyTombstones()` resume a store part left, since they find the person by what the store still holds.
The soul can delete an archived original and its access log after reopening with cognitive memory off or on `runtime: 'legacy'`. When no manager is live, it uses the trace ID to delete from the archive before deleting the trace, without a model or embedding call. If an archive delete fails, the `mind` part is missed and `complete` is `false`. The identifying trace stays for a retry. A previously orphaned original needs a trusted trace-to-person mapping for targeted removal. A souled agent writes no archived originals during normal operation. Temporal gist archives originals inside a consolidation cycle, and the agent refuses consolidation.

- **With a learning layer**, `agent.learning.forgetUser(userId)` runs the same deletion as `agent.forgetUser(userId)` and resolves to its report with `userId`, `namespace` and `plainFormLeft` beside its fields, and the layer's own `learning store` entry with its count of each table. Once the agent is closed, both calls reject and delete nothing: open the agent again. Answer a deletion request with `agent.forgetUser`: its report names nobody.
- **Every open re-applies the tombstones:** it updates the ledger from its second copy and retries deletion for forgotten subjects named by the soul store, a passed GMI store, or the active learning store in its namespace. This reaches a separate learning store restored on its own and can resume a passed-store deletion interrupted before its trace IDs were recorded. Replay also deletes restored traces by their recorded IDs. An open whose re-application leaves rows of a forgotten person or session in a Brain on the store's adapter (a delete the database refused, a page it could not delete, a Brain it could not read or erase) is refused: `souledAgent()` rejects with `MemoryLedgerError` (`code: 'LEDGER_REAPPLY_FAILED'`), writes one `memory.ledger_refused` line, closes the store and builds no agent; fix what refuses the deletes and open again ([Tombstones that survive a restore](../safety/MEMORY_HOST_DUTIES.md#tombstones-that-survive-a-restore)). `await agent.applyTombstones()` runs the same step on demand and returns one report per subject deleted again. Check the result's `diagnostics?.learningStoreScan` and the `memory.tombstone_reapplied` log for a learning scan that was `unavailable` (the store has no `listUserIds(namespace)` method) or `failed`. Retry a failed scan after restoring access. For a store without enumeration, call `agent.forgetUser(userId)` again for known deleted people after a restore. Put replay in your restore runbook, and on a schedule when several processes share one store on PostgreSQL (a second process learns of a tombstone at its next open or call). Restore `memory.sqlite` from your backup and never `forgotten.sqlite` from an older one. Run one process per `souledAgent()` store on SQLite. A host that wires `attachMemoryWiki()` itself calls `reapplyTombstones()` after each open.

A deletion request, with the receipt kept and `complete` checked:

```ts
const report = await agent.forgetUser(userId);
// Your record of the request names the person; the report does not.
await deletionRecords.save(requestId, report);
if (!report.complete) {
  // Each missed part carries its reason; report.stores and report.pages.failed hold the detail.
  const missed = report.parts.filter((part) => !part.reached);
  await retryLater(requestId, missed); // agent.forgetUser(userId) again returns a new report
}
```

A person's own memory: **`await agent.exportUserMemory(userId)`** returns their traces and pages as JSON, with what they provided (`provided`), what is held about them (`held`), who receives a person's text (`recipients`), the retention period, whether they are profiled (`profiling`) and any store it could not read (`unread`); **`await agent.correctUserMemory(userId, { traceIds, text })`** deletes single memories, or replaces them with a correction the next compile keeps ([Delete or correct one memory](#delete-or-correct-one-memory)); [One person's memory](../MEMORY_OPERATIONS.md#one-persons-memory) has the rules.

`await agent.recipients()` lists the agent's own configured and recorded routes for a person's text. Include any destinations your tools, hooks, guards or reranker callbacks call in your own recipient notice. The agent's routes include its provider and model, each provider and model its model router picks, each fallback hop, the compile's target, `compile.minors`, the embedding provider of cognitive memory, and every route a call took that the options do not name. The store records each resolved destination, including one selected by a model's `provider:` prefix or by a fallback, so the list still names it after a restart. The list is agent-wide, and the library sends those recipients no deletion or correction requests.

On a souled agent with `runtime: 'gmi'` and cognitive memory enabled, the export covers the user's stored turns from both filing paths.
`provided.messages` contains the user's own messages. `held.traces` includes both speakers' traces with their filing side, emotional context,
and strength fields. `held.graphLinks` contains links between the user's traces from the store and the live cognitive memory graph.
A link both hold is listed once, with the store's weight. `held.typedFacts`
is empty because a souled agent extracts no typed facts.
On either runtime, `held.archivedOriginals` includes available originals for the exported traces, even after reopening with cognitive memory off. The export is scoped to that user, excluding other users' memory and operator pages.

One `Memory` facade backs both the live memory and the wiki. The operator's pages are markdown files and the source of truth for themselves: their index entries in the store are rebuilt from them. Per-user traces and pages live in the store alone. `souledAgent()` accepts every `agent()` option and returns the same `Agent`, plus `agent.memory` (the store) when the soul resolves to a workspace directory. An inline soul (`{ content }`) has no workspace, so it falls back to a plain agent on the same runtime and says so in one warning line. Closing the agent also closes the store; an adapter you passed as `soulStore` or `tombstoneCopy` stays open, and a write that reaches the closed store through it is not stored. What applies on each way of loading a soul is tabled in [Soul Files](../SOUL_FILES.md#what-applies-on-each-path).

Before you serve other people with memory on, read [Your Duties as the Controller](../safety/MEMORY_HOST_DUTIES.md).

### Delete or correct one memory

On a `souledAgent()`, one call deletes memories of one person by their trace ids, with or without a statement that replaces them:

```ts
// Delete: the named traces go, and nothing is filed in their place.
const removed = await agent.correctUserMemory(userId, { traceIds: [wrongId] });
// removed: { deleted, pagesDeleted, recipients }

// Correct: the named traces go, and `text` is filed as a trace tagged `correction`.
const fixed = await agent.correctUserMemory(userId, {
  traceIds: [outdatedId],
  text: 'I moved from Lisbon to Porto in June.',
});
// fixed: { deleted, pagesDeleted, correctionTraceId, recipients }
```

- **What goes.** The named traces are deleted for good, with each page compiled from one of them; the person's next compile builds those pages again from the traces that are left, and from the correction when there is one. The vector index is written again and the store's write-ahead log emptied, so neither file keeps the deleted words. On `runtime: 'gmi'` with cognitive memory on, a trace goes with what the agent's mind keeps of it, whichever side filed it (its cached copy, its vector, its graph node and its archived original), and leaves the working memory of the person's open sessions; the correction itself is a trace of the soul's own memory, which the provider recalls. `deleted` and `pagesDeleted` count the traces and the pages. [One person's memory](../MEMORY_OPERATIONS.md#one-persons-memory) has each step.
- **A newer fact replaces an older one through this call.** The agent files every statement as a trace of its own: a person who said "I live in Lisbon" in March and "I moved to Porto" in June has both in memory, and recall can return either, until you delete the older one or correct it. On `runtime: 'gmi'` with cognitive memory on, cognitive recall skips the older of two such statements about a name, home, employer, school or spouse when its check recognizes the change, unless the question is about the past; the older trace stays stored ([Fact replacement](../memory/COGNITIVE_MEMORY.md#fact-replacement)). Every other change needs this call ([Replacing an outdated fact](../SOUL_ENTRY_POINTS.md#replacing-an-outdated-fact)).
- **Where the trace ids come from.** `agent.exportUserMemory(userId)` lists each of the person's traces with its id, speaker, time and text, and each page with the ids it was compiled from (`sources`). A session turn's `memoryWrite` gives the id of each trace that turn filed.
- **Letting a person fix their own notes.** The wiki compiles the person's traces with their speakers, including turns filed by the GMI.
  No call edits a page: a compile that folds new traces into it writes it again. The agent reads these pages through `read_memory_page`. Show `held.pages` from the person's export with the statements listed in each
  page's `sources`. Pass the ids of the statements the person marks and their replacement text to `correctUserMemory`. Read their
  export again after the next compile to show the rebuilt pages. [Letting a user read and fix what the agent remembers](../SOUL_ENTRY_POINTS.md#letting-a-user-read-and-fix-what-the-agent-remembers).
- **A restore does not undo it.** Before it deletes anything, the call keeps the correction's text in the tombstone copy, which a restore of the store does not replace, and records each trace it deletes there and in the store. An open after a restore from a backup taken before the call deletes those traces again, with the pages built from them, and files the correction again under its id and time ([Backups and restores](../safety/MEMORY_HOST_DUTIES.md#backups-and-restores)). A write to the copy that fails rejects the call before any named trace is recorded or deleted (the pages built from them may be deleted by then, and the next compile builds them again); a call that fails after it is finished by the same call made again, and by the next open or `agent.applyTombstones()`.
- **The ids are the person's own.** The call rejects, and changes nothing, when any id is not one of that person's live traces: another person's, an unknown or already deleted one, or a chunk of a page. A trace that an earlier call of the person recorded as deleted and failed to delete still counts as theirs while its row is in the store. The rejection gives a count and no id. `text`, when you pass it, is a non-empty string; leave it out to delete with no replacement.
- **`recipients`** in the result is the list `agent.recipients()` returns: who received a person's text outside your process. The call sends them nothing, so you tell each one about the deletion or the correction. A store whose recorded routes cannot be read does not stop the call: the list then holds the routes the options name and those this process's calls took, and one `memory.recipients_unread` line says so.
- **A turn that was running.** A session turn of the person that recalled their memory before the call changed it, or while the call was changing it, can answer with what was just deleted. So can a turn that recalled a trace an earlier call recorded as deleted and failed to delete, while `agent.applyTombstones()` deletes it again. That turn's reply is not filed: its `memoryWrite` holds `{ role: 'assistant', outcome: 'skipped', reason: 'corrected' }`, one `memory.write_refused` line (`reason: 'corrected'`) is logged, and what the person said in the turn is filed as usual. The session's next turn files both sides again. This covers the turns of the agent the call was made on (the object `souledAgent()` returned): where several processes share one store, a turn running in another process files its reply as usual, so read the person's export after the call and delete what such a turn filed. The reply still reaches your caller, and the session keeps it in its own message history, which this call does not edit: clear or close a session of the person that should not carry the old statement forward.

### Runnable examples

In the package source:

- [`examples/high-level-api.mjs`](https://github.com/framerslab/agentos/blob/master/examples/high-level-api.mjs)
- [`examples/generate-image.mjs`](https://github.com/framerslab/agentos/blob/master/examples/generate-image.mjs)
- [`examples/agentos-config-tools.mjs`](https://github.com/framerslab/agentos/blob/master/examples/agentos-config-tools.mjs)

## Full runtime: [`AgentOS`](https://github.com/framerslab/agentos/blob/master/src/api/AgentOS.ts)

Mark a tool with `runBy: 'host'` when your application needs to run it. Here the
application keeps the booking calendar. The model requests a room, the runtime
checks the call, and the callback looks up the room and returns the result.

```ts
import {
  AgentOS,
  AgentOSResponseChunkType,
  processRequestWithExternalTools,
} from '@framers/agentos';

const tools = {
  booking: {
    runBy: 'host' as const,
    description: 'Look up the booking for a room.',
    parameters: {
      type: 'object',
      properties: { room: { type: 'string' } },
      required: ['room'],
    },
  },
};
const agent = await AgentOS.create({ tools });
const bookings = new Map([['Oak', 'Booked until noon']]);
const input = {
  userId: 'user-1',
  sessionId: 'session-1',
  textInput: 'Is the Oak room booked?',
};

for await (const chunk of processRequestWithExternalTools(agent, input, async ({ toolCall }) => {
  const room = toolCall.arguments.room;
  return { toolOutput: bookings.get(room) ?? 'Available' };
})) {
  if (chunk.type === AgentOSResponseChunkType.FINAL_RESPONSE) {
    console.log(chunk.finalResponseText);
  }
}
```

A tool with `execute` runs inside the turn. Giving a definition both `execute`
and `runBy: 'host'` raises a `TypeError`. A plain definition with neither still
returns success. The runtime checks permissions, any required approval and
arguments before handing a call to the host. A refusal goes back to the model.
When a step asks for both kinds of tool, the callback gets only the host calls.
The next model request carries the results of both kinds together.
Use `parameters` or `inputSchema` for the input schema. If you supply both,
they must describe the same schema. The handler receives the checked arguments.
A null argument list means no arguments.

`AgentOSConfig.tools` accepts named tool maps, an
[`ExternalToolRegistry`](https://github.com/framerslab/agentos/blob/master/src/api/runtime/externalToolRegistry.ts)
(record, map or iterable), or prompt-only `ToolDefinitionForLLM[]`. The runtime
registers them in the shared
[`ToolOrchestrator`](https://github.com/framerslab/agentos/blob/master/src/core/tools/ToolOrchestrator.ts).
A configured tool takes precedence over an extension or pack with the same name.

### Choosing a handler

- `processRequestWithExternalTools()` calls your callback once per host call,
  in order, and returns all the results of a pause together.
- `processRequestWithRegisteredTools()` looks up each host call in
  `externalTools`, then tries `fallbackExternalToolHandler`. A per-call entry
  overrides the configured entry of the same name. A registered runtime tool
  sent to the helper gets an error. Only the turn can run it.
- With `processRequest()` alone, act only on chunks for which
  `isActionableToolCallRequestChunk(chunk)` is true. Send the results back with
  `handleToolResult()` or `handleToolResults()`.

The registered helper gives each handler a
[`ToolExecutionContext`](https://github.com/framerslab/agentos/blob/master/src/core/tools/ITool.ts).
For the booking definition above, the registry can supply just a function.

```ts
import { processRequestWithRegisteredTools } from '@framers/agentos';

const externalTools = {
  booking: async ({ room }: Record<string, string>) => ({
    success: true,
    output: bookings.get(room) ?? 'Available',
  }),
};
for await (const chunk of processRequestWithRegisteredTools(agent, input, { externalTools })) {
  if (chunk.type === AgentOSResponseChunkType.FINAL_RESPONSE) console.log(chunk.finalResponseText);
}
```

An `externalTools` entry with a function, `description` and `inputSchema` whose
name is free is offered to the model for that request's turn alone and runs
inside the turn. A function alone supplies no schema to the model. Use `tools`
to declare the host call. Requests that overlap can use the same name with
different descriptions, schemas and functions. A team launched from the turn
runs in separate sessions and does not inherit the tool.
`agent.listExternalToolsForLLM()` lists configured entries with prompt metadata.
`formatToolDefinitionsForOpenAI()` and `formatExternalToolsForOpenAI()` convert
definitions or a registry to function schemas.

### Continuing after a restart

With conversational persistence enabled, open the same conversation store in
the new runtime. Read the pending request and supply the results yourself with
`resumeExternalToolRequest()`, or use `resumeExternalToolRequestWithRegisteredTools()`
to run the saved calls through the same registry and fallback rules.

```ts
import { resumeExternalToolRequestWithRegisteredTools } from '@framers/agentos';

const pending = await agent.getPendingExternalToolRequest('session-1', 'user-1');
if (pending) {
  for await (const chunk of resumeExternalToolRequestWithRegisteredTools(agent, pending, { externalTools })) {
    if (chunk.type === AgentOSResponseChunkType.FINAL_RESPONSE) console.log(chunk.finalResponseText);
  }
}
```

The step limit and usage cover the whole turn, including any pauses. Each
continuation gets a fresh time limit. A live stream keeps the prepared prompt
and the turn's options except its abort signal. A restart recovers the
conversation, the turn's messages and tool results, context overrides, execution policy,
`temperature`, `topP`, `maxTokens`, the full `responseFormat` and the step count.
The resume uses the original model and provider unless you choose another.
Pass `structuredReply` and `applicationNote` again after a restart. They stay
in memory only.

The pending request holds the calls to run, whose they are and the completion
settings. Only the runtime reads the turn record. With conversation persistence
off it stays in this process. With persistence on, the stored record keeps
message parts as text, with `[image]` for each picture. A live continuation
still sees the pictures. After a restart the model sees the text alone.

An `externalTools` entry with a `description` and an `inputSchema` is offered to
the model for the resumed turn alone, its follow-up calls included.
Both the live helper and `resumeExternalToolRequestWithRegisteredTools()`
claim the calls before running a function. A handler that throws leaves the pause available to retry.

With output guards, read the model's text from the guarded stream. The request
has a fixed `rationale`. Until the guards release the request, the pending
lookup returns `null` and a resume fails. A blocked request stays unavailable.
If the process stops before clearance, the next turn closes the unfinished pause.

When a pause reaches the host, requests already waiting for that conversation
receive `SYS_INVALID_STATE`. Other conversations in the session keep their
places. A new request sent after the pause can still end it.

A pause is resumed once. When the conversation no longer holds the pause the
snapshot names (its results were passed on its stream, an output guardrail
blocked its stream, a newer turn ended it, or a newer pause replaced it),
another resume of it is under way, or a result answers a call the pause does
not hold, `resumeExternalToolRequest(...)` yields one error chunk with the code
`SYS_INVALID_STATE` and the GMI takes none of the results. A resume ends the
stream the pause was saved on. The same rule holds on that stream:
`handleToolResult(...)` and `handleToolResults(...)` continue the pause once,
with results for its calls. A second delivery while the pause
is being continued, or a result for a call the stream's next pause does not
hold, yields one error chunk with the code `SYS_INVALID_STATE`; a result passed
after the stream closed (a resume took the pause, a newer turn ended it, or the
continuation finished) yields the closed stream's error chunk (`TOOL_ERROR`).
A resume refused for these reasons is refused before it acquires the session's
GMI, so it changes neither the conversation nor that GMI: the `preferredModelId` and
`preferredProviderId` a refused resume names are not recorded. Read the pending
request again with `getPendingExternalToolRequest(...)` before a retry.

Send each result once, with the id and name of its call. A duplicate id or
a wrong name yields `SYS_INVALID_STATE` and leaves the pause open.
Pass the results together. The runtime records them in call order. A call the results leave out is answered
with a tool result that says it has none (code `EXTERNAL_TOOL_NOT_RUN`), in the
conversation and in the results the GMI reads when it takes results together
(`IGMI.handleToolResults()`, as the shipped `GMI` does), and so is each call of
a pause a new turn ends, so the model never reads a call without its result. A
GMI that takes one result at a time reads the host's result alone.

A continuation that fails before the conversation records its results (the
store refuses to save that the pause was taken, or a result has no JSON form,
as an output holding a `BigInt` has none) yields an error chunk, ends its
stream and leaves the pause as it was: `getPendingExternalToolRequest(...)`
returns it, `resumeExternalToolRequest(...)` continues it, and a new turn ends
it. A resume whose `organizationId` the runtime refuses (a single-tenant
runtime with `strictOrganizationIsolation` and another organization) leaves the
pause as it was too, and so does a new turn the runtime refuses before it
records its input, for such an organization or because its turn plan fails.
The conversation saves the assistant message and its pending request together.
A refused write leaves neither. Taking the pause saves all the results and
clears the request together. A later failure leaves those results in place.
Append-only stores recover the pause from a message whose calls have no answers.

Resume each conversation from one process at a time. The store has no lock
between processes. Route its turns, results and resumes to one instance.
Within one instance, iterating `processRequest()` for a
conversation while its continuation or resume is producing output rejects with
`AgentOSServiceError` and code `SYS_INVALID_STATE`. The runtime also checks during
turn setup. A refusal during GMI acquisition or later setup arrives as an
`ERROR` chunk with the same code and leaves the task outcome window and alerts
untouched.

Retry when the continuation finishes producing output. This includes a
continuation that saves another pause for the host. The host can start a new
turn while a tool from that pause runs, and the new turn ends the pause.
The continuation joins the session queue before taking the results. With
output guards, later requests wait for the guarded reply as they do on an
ordinary turn. A continuation that cannot enter the queue returns
`SYS_INVALID_STATE` and leaves the pause open. A helper does not keep the
results of its functions then, so a retry runs them again.

A turn claims the conversation just before it starts a persona refresh. If a
continuation has already claimed the pause, the turn is refused before
shutdown. If the refresh starts first, a competing continuation returns
`SYS_INVALID_STATE` and leaves the pause for the turn to end during setup.

`AgentOSConfig.learning` turns on the runtime's learning layer: every GMI sends its persona's personality section as a system prompt of its own on every turn, each session is bound to its user under the turn's resolved organization, and `AgentOS.getLearningLayer()` returns the layer (`undefined` while learning is off), which carries the operator's calls (`freeze`, `unfreeze`, `suspend`, `unsuspend`, `operatorSet`, `revert`, `exportLearnedState`, `importLearnedState` and `forgetUser`). [Learning](../GMI.md#learning) has the rules.

## Relationship State (Opt-In)

Pass `relationship` to `agent()`, `gmi()`, or `souledAgent()` to track per-user and peer-agent relationship axes (`trust`, `respect`, `affection`, `tension`), milestones, and boundaries across turns. Leaving `relationship` unset or `false` adds zero overhead.

```ts
import { agent } from '@framers/agentos';

const assistant = agent({
  runtime: 'gmi',
  provider: 'openai',
  model: 'gpt-6-luna',
  relationship: 'friendly', // or true ('professional'), 'companion', or a RelationshipConfig object
});

const session = assistant.session('chat-1', { userId: 'alice' });
await session.send('Thanks for walking me through the architecture.');

const snapshot = await assistant.getRelationship?.('alice');
await assistant.recordRelationshipEvent?.('alice', {
  source: 'operator',
  reasonCode: 'onboarding_verified',
  deltas: { trust: 10 },
});
```

- **Presets and handle methods.** Bare `relationship: true` selects `'professional'` (`affection` disabled). `'friendly'` and `'companion'` enable `affection` with progressively warmer decay and reciprocity curves. Enabled agents expose `getRelationship`, `recordRelationshipEvent`, `supersedeRelationshipEvent`, `getRelationshipHistory`, `resetRelationship`, `getAgentRelationship`, `recordAgentRelationshipEvent`, `resetAgentRelationship`, and per-user `getAvatarBindings(userId?)`.
- **Closed-loop integration.** Relationship state feeds five toggleable consumers: bounded prompt posture injection (`## Relationship Context`, placed before a soul's hard limits), affective mood coupling, memory encoding/retrieval salience, user-scoped live avatar bindings (`getAvatarBindings(userId)`; omitting `userId` returns neutral zeros to prevent cross-user leakage), and consolidation persona-drift input (gated by `personaDrift.enabled` with `honesty` and `emotionality` locked to operator configuration). On `runtime: 'gmi'`, relationship milestones, trust band entries, tension spikes, repairs, and stage transitions emit named `GMIEventType` events (`RELATIONSHIP_MILESTONE`, `RELATIONSHIP_TRUST_MILESTONE`, `RELATIONSHIP_TENSION_SPIKE`, `RELATIONSHIP_REPAIR`, `RELATIONSHIP_THRESHOLD_CROSSED`) on the turn they occur.
- **Persistence, policy, and GDPR.** Under `souledAgent()`, relationship rows persist in the soul's `Brain` (schema version 4) on both legacy and GMI runtimes, honor `memoryPolicy` (`minor: true`, `profiling: 'off'`, `longTerm: 'off'`, and hook failures suppress reads and writes), and integrate with `forgetUser()`, `exportUserMemory()`, `sweepRetention()`, and `applyTombstones()`. Use `SqlLearningStore` instead of affective relationship tracking for K-12 mastery workflows.
- **Safety hooks and operator responsibility.** Configure `onDisclosureDue` for pure timestamp-based AI disclosure cadence and `onCrisisSignal` for fail-closed pre-scoring crisis bypass. Relationship scoring uses text cues and explicit events only; do not wire biometric or emotion-recognition signals in workplace or educational deployments (EU AI Act Article 5(1)(f)), and do not use relationship scores for solely automated legal or similarly significant decisions (GDPR Article 22(1)). Under Apache-2.0 Sections 7 and 8, deploying operators are responsible for compliance, youth protections, disclosure copy, and crisis escalation. See [Relationship State in the GMI Guide](../GMI.md#relationship-state-opt-in).

## References

- Ashton, M. C., & Lee, K. (2007). [Empirical, theoretical, and practical advantages of the HEXACO model of personality structure](https://doi.org/10.1177/1088868306294907). *Personality and Social Psychology Review*, 11(2), 150–166.
- Mehrabian, A., & Russell, J. A. (1974). *An Approach to Environmental Psychology*. Cambridge, MA: MIT Press; Russell, J. A., & Mehrabian, A. (1977). [Evidence for a three-factor theory of emotions](https://doi.org/10.1016/0092-6566(77)90037-X). *Journal of Research in Personality*, 11(3), 273–294.

## Guidance

- Show high-level examples first in README and landing guides.
- Keep low-level [`AgentOS`](https://github.com/framerslab/agentos/blob/master/src/api/AgentOS.ts) examples in architecture, advanced usage, extensions, workflows, and runtime-control docs.
- Document both layers explicitly. They are complementary, not competing.
- Keep `generateImage()` provider-agnostic at the API boundary, but expose provider-specific knobs through `providerOptions` when needed.
- Do not force downstream libraries to adopt `agent()` unless the helper reaches feature parity with their runtime needs.
