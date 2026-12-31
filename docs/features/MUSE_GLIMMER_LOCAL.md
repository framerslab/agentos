---
title: "Running Muse Glimmer 1.5 Locally"
description: "Run Meta's open-weights model Muse Glimmer 1.5 on your own machine and call it from AgentOS. Covers hardware, install routes, provider configuration, context length, reasoning effort, images, tools, structured output, a hosted fallback and a cost comparison method."
---

# Running Muse Glimmer 1.5 Locally

Muse Glimmer 1.5 is an open-weights model from Meta, released on 2026-12-18 under Apache 2.0. This page covers the hardware it needs, three ways to serve it on your own machine and the AgentOS configuration that reaches each one. It then covers context length, reasoning effort, images, tools and schemas, a hosted fallback, a method for comparing cost and the model's measured limits.

The facts about the model and its runtimes were read on 2026-12-23, five days after the release, and each one links the page it came from. The runtimes change from week to week, so check those pages for the state on the day you read this. AgentOS behaviour is described from the source files linked in each section.

## The model

| Property | Value |
|---|---|
| Maker | Meta Superintelligence Labs |
| Parameters | About 29.6 billion, dense, vision encoder included |
| Input | Text, images and video. Audio is not supported |
| Output | Text |
| Context window | 1,048,576 tokens |
| Reasoning | Always on. Four efforts: `low`, `medium`, `high` and `xhigh`, which is the default |
| Licence | Apache 2.0, with a usage policy ([Licence and usage policy](#licence-and-usage-policy)) |
| Meta's own API | Not served. Meta lists the model's API endpoints as "None (self-host)" |

The values come from the [model card](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B), Meta's [recommended settings](https://dev.meta.ai/docs/muse-glimmer/settings) and Meta's [model list](https://dev.meta.ai/docs/models).

Terms used on this page:

- **Quantisation** stores each weight in fewer bits. The full-precision weights are 16-bit and take 59.6 GB. The 4-bit GGUF and NVFP4 builds take 17.4 GB each. Meta reports an average accuracy loss of 2.0 per cent for its INT4 build and 1.3 per cent for NVFP4 across 16 benchmarks ([launch post](https://research.meta.ai/blog/muse-glimmer-1-5)). That figure is Meta's own.
- **The key-value cache** is the memory a runtime keeps for the tokens it has already read. It grows with the context length you reserve and sits on top of the weights.
- **The drafter** (DFlash-2) is a small companion model for speculative decoding, which speeds up generation. It is optional and adds 1.9 GB to the 4-bit download.

### Measured strengths

| Measurement | Result | Measured by |
|---|---|---|
| Intelligence Index v5.1 at `xhigh` | 31, the highest of any open-weights model under 40 billion parameters. The next, Qwen4 35B A3B, scores 24 | [Artificial Analysis](https://artificialanalysis.ai/articles/meta-muse-glimmer-1-5), 2026-12-18 |
| Coding | Terminal-Bench 4.1 at 34.8 per cent and FrontierCode-AA 2.0 at 26.2 per cent. Qwen4 35B A3B scores 21.2 and 16.1 | The same article |
| 23 tests on one RTX 3090 at `low` | 8.35 out of 10, with an average answer in 6.7 seconds. Qwen4 35B A3B scores 7.97 in 20.2 seconds | [AI Benchy](https://aibenchy.com/articles/qwen4-vs-muse-glimmer-1-5-rtx-3090/), 2026-12-19 |
| Long prompts | Three hidden passphrases found at 32K, 128K, 512K and 1M tokens, one run each | [Classmethod](https://dev.classmethod.jp/en/articles/dgx-spark-muse-glimmer-1-5-first-touch/), 2026-12-19 |
| Tool calls and images | 5 of 5 single tool calls, and 9 of 9 image readings at every effort | The same article |

Use it when:

- the work has to stay on your machine, or has to run without a network connection;
- you have a 24 GB graphics card or a 32 GB Apple silicon Mac ([Hardware](#hardware));
- the tasks are coding or agent work. On Terminal-Bench 4.1 and FrontierCode-AA 2.0 it scores above Qwen4 35B A3B, the next open-weights model under 40 billion parameters on Artificial Analysis's Intelligence Index.

Pick another model when answers depend on facts the model has to recall unaided, when a person waits on each answer at `high` effort, or when the price per token is the only goal. [Limits](#limits) has the measurement behind each of those. AI Benchy ran both models on one 24 GB card and recommends Qwen4 35B A3B there.

## Hardware

The table lists four of the five checkpoints in Meta's [setup guide](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B/blob/main/GETTING_STARTED.md), with the formats and sizes it gives. The fifth, `Muse-Glimmer-1.5-30B-ExecuTorch`, holds the exports that Muse Inference downloads for you, and its size varies by target. The setup guide gives no memory figures, so the last two columns come from Meta's [launch post](https://research.meta.ai/blog/muse-glimmer-1-5) and [deployment guide](https://dev.meta.ai/docs/muse-glimmer/deploy).

| Checkpoint | Format | Download | Memory | Context that fits |
|---|---|---|---|---|
| [`Muse-Glimmer-1.5-30B-GGUF`](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B-GGUF) | 4-bit GGUF (`Q4_K`) with the vision projector, for llama.cpp and other GGUF runtimes | 17.4 GB, plus 1.9 GB for the drafter | About 22.1 GiB for the weights and a 4-bit cache of the full window, plus 2.5 to 3.5 GiB of working buffers | With a 4-bit cache, 512K tokens on a 24 GiB card and the full window in 32 GB. With the default 16-bit cache, 32,768 tokens "fits next to the model on most laptops" |
| [`Muse-Glimmer-1.5-30B-NVFP4`](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B-NVFP4) | 4-bit NVIDIA ModelOpt safetensors, for vLLM and SGLang on Blackwell cards such as the RTX 50 series | 17.4 GB, plus 1.9 GB for the drafter | About 21.8 GiB for the weights and a 4-bit cache of the full window, plus the same buffers | With a 4-bit cache, the same 512K and full-window figures |
| [`Muse-Glimmer-1.5-30B-INT4`](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B-INT4) | Packed 4-bit safetensors for engine authors. Standard engines do not load it | 16.0 GB, plus 1.8 GB for the drafter | Not stated | Not stated |
| [`Muse-Glimmer-1.5-30B`](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B) | Full-precision (BF16) safetensors | 59.6 GB, plus 5.5 GB for the drafter | An 80 GB card in Meta's example | 131,072 tokens in that example, because the full window "leaves no room for the key-value cache" |

What that means for a given machine:

- **A 24 GB graphics card.** Meta's support table starts at this class (RTX 4090, RX 7900 XTX, Arc Pro B60), with the note "Allow extra memory for context". The 512K figure needs the 4-bit cache, which Muse Inference has. Released llama.cpp builds can keep the whole cache in 8 or 4 bits (`-ctk` and `-ctv`), but not yet the mix of 4-bit and 16-bit layers the model was trained with ([llama.cpp](#llamacpp)). With the default 16-bit cache, [AI Benchy](https://aibenchy.com/articles/qwen4-vs-muse-glimmer-1-5-rtx-3090/) ran the 4-bit build and the drafter at a 131,072-token context in about 20 GB of video memory on an RTX 3090 with text input only. With an 8-bit cache, [bgeneto](https://github.com/bgeneto/muse-glimmer-3090) held three slots of 256K tokens each on the same card model at a peak of 24.2 GB, with the vision encoder on the processor (2026-12-19).
- **A 32 GB Apple silicon Mac or a 32 GB card.** Meta's second class (M4 and M5 Macs, RTX 5090, Radeon AI PRO R9700, Arc Pro B70). Meta's statement that "32 GB of RAM is enough for a million tokens of context" also depends on the 4-bit cache. With a 16-bit cache the full window needs about 14 GB of cache by itself.
- **Under 24 GB.** Meta lists no such device. The 4-bit files are 17.4 GB before any context, which is more than a 16 GB machine has.
- **No graphics card.** llama.cpp runs the 4-bit file on a processor. One published test measured 3.1 tokens a second on a desktop Core i5-13600K with a 4-bit build larger than Meta's (19.25 GB) in llama.cpp ([rakibulinux](https://www.rakibulinux.com/blogs/muse-glimmer-1-5-30b-self-host-cpu-llama-cpp), tested 2026-12-20).

## Install and run

### Ollama

Ollama has installers for macOS, Linux and Windows on its [download page](https://ollama.com/download), so it comes first here. It added the model in [v0.40.25](https://github.com/ollama/ollama/releases/tag/v0.40.25) on 2026-12-19, so update an older install first.

```bash
ollama pull muse-glimmer-1.5
ollama run muse-glimmer-1.5 "Say hello in one sentence."
```

`muse-glimmer-1.5` is the tag on Ollama's [library page](https://ollama.com/library/muse-glimmer-1.5). It is a 19 GB download that takes text and images. The server listens on `http://localhost:11434`. AgentOS does not pull models, so pull once before the first call.

### Muse Inference

[Muse Inference](https://dev.meta.ai/docs/muse-glimmer/muse-inference) is Meta's own engine. It downloads the export for your platform and starts an OpenAI-compatible server. It supports Apple silicon Macs on macOS 26.2 or later, and x86-64 Linux with an NVIDIA card (a driver that supports CUDA 13.2) or an AMD card (the ROCm 10.0 runtime). Windows is not on the list. Its releases are release candidates: [v0.1.0rc7](https://github.com/meta-models/muse-inference/releases) was published on 2026-12-19.

```bash
uv venv --python 3.12 .venv
source .venv/bin/activate
uv pip install muse-inference
muse-inference pull glimmer_1_5
muse-inference serve    # listens at http://127.0.0.1:8000
```

On an AMD card, install the wheel from the GitHub releases as the [README](https://github.com/meta-models/muse-inference) describes. The same pages cover images and context:

- The default download on Apple silicon and NVIDIA is text only. For images, pull a vision variant: `muse-inference pull glimmer_1_5 --variant metal-int4-text-vision` on a Mac, or `--variant cuda-int4-text-vision` on NVIDIA.
- `muse-inference serve --context <tokens>` sets the context length. `--kv-storage q4_gs32_zpf16` keeps the cache of the full-attention layers in 4 bits, "which uses about a third of the memory".

### llama.cpp

llama.cpp runs Meta's GGUF file on graphics cards and on processors. Its support for this model on 2026-12-23:

| Feature | State | Source |
|---|---|---|
| Text | Works in released builds | Meta's [engine support table](https://dev.meta.ai/docs/muse-glimmer/deploy) |
| Image and video input | Merged upstream on 2026-12-18 and first built as `b13489`. The newest versioned release, v1.2.0 of 2026-12-16, is older. Meta's table still lists image input as needing a patch | [Pull request 35153](https://github.com/ggml-org/llama.cpp/pull/35153) |
| The 4-bit key-value cache the model was trained with | Open and unmerged on 2026-12-23. The default cache is 16-bit | [Pull request 35154](https://github.com/ggml-org/llama.cpp/pull/35154) |

Install llama.cpp with a package manager ([install page](https://github.com/ggml-org/llama.cpp/blob/master/docs/install.md)) or take a pre-built binary from its [releases](https://github.com/ggml-org/llama.cpp/releases). `hf` is the Hugging Face CLI: `pip install -U huggingface_hub`. Meta's commands for the download and the server:

```bash
hf download meta-models/Muse-Glimmer-1.5-30B-GGUF --local-dir ./muse-glimmer-1.5-gguf
cd muse-glimmer-1.5-gguf

llama-server -m Muse-Glimmer-1.5-30B-INT4-Q4_K.gguf \
  --mmproj mmproj-Muse-Glimmer-1.5-30B-INT4.gguf \
  --jinja \
  -c 32768 \
  --port 8080
```

`--jinja` applies the chat template stored in the file, `-c` is the context length, and leaving out `--mmproj` serves text only.

## AgentOS configuration

AgentOS reaches a local server in two ways. The `ollama` provider speaks Ollama's native API. The `openai` provider with a `baseUrl` speaks to any OpenAI-compatible server, which covers Muse Inference, `llama-server` and Ollama's own `/v1` endpoint.

### The `ollama` provider

```bash
export OLLAMA_BASE_URL=http://localhost:11434
```

```typescript
import { generateText } from '@framers/agentos';

const result = await generateText({
  provider: 'ollama',
  model: 'muse-glimmer-1.5',
  prompt: 'Explain what a mutex is in three sentences.',
  maxTokens: 16_384,        // reasoning and answer together, at the model's default xhigh effort
  requestTimeout: 600_000,  // ten minutes; the provider's default is 60 seconds
  fallbackProviders: [],    // local only: an error is thrown and nothing goes to a hosted model
});

console.log(result.text);
console.log(result.usage); // { promptTokens, completionTokens, totalTokens, costUSD: 0 }
```

The provider reads no API key and sends its requests to the base URL. With the model pulled and `fallbackProviders: []`, the call needs no internet connection.

| Option | What reaches Ollama | When you leave it out |
|---|---|---|
| `provider` | Names the provider | Auto-detection reads `OLLAMA_BASE_URL` last, after every key variable and both CLI bridges. A machine that also holds a hosted key picks the hosted provider |
| `model` | Sent as `model`. A tag with a colon, such as `muse-glimmer-1.5:30b`, is kept whole under `provider: 'ollama'` | `llama3.2`, the provider's default text model |
| `baseUrl` | The server's address. A trailing `/v1` is removed and `/api` is added | `OLLAMA_BASE_URL`. With neither, the call throws `No base URL for ollama. Set OLLAMA_BASE_URL or pass baseUrl.` before any request |
| `apiKey` | Not read for this provider | |
| `temperature`, `topP` | `options.temperature` and `options.top_p` | Not sent |
| `maxTokens` | `options.num_predict` | Not sent |
| `customModelParams` | Each key is written into Ollama's `options` object, after the typed options. Keys that belong to another vendor's API (OpenRouter's `provider`, `models`, `route` and `transforms`, and Gemini's and Venice's fields) are left out | Nothing is added |
| `requestTimeout` | The HTTP timeout of the call, in milliseconds | 60,000 |
| `tools` | Sent as `tools` | No `tools` field |
| `toolChoice`, `effort`, `thinking` | Not sent | |

[`OllamaProvider.ts`](https://github.com/framerslab/agentos/blob/master/src/core/llm/providers/implementations/OllamaProvider.ts) builds the request. [`model.ts`](https://github.com/framerslab/agentos/blob/master/src/api/model.ts) resolves the provider, the model id and the base URL. [`provider-defaults.ts`](https://github.com/framerslab/agentos/blob/master/src/api/runtime/provider-defaults.ts) holds the default model and the detection order.

Meta recommends `temperature` 1.0, `top_p` 0.95 and `top_k` 64 ([recommended settings](https://dev.meta.ai/docs/muse-glimmer/settings)). `temperature` and `topP` are typed options. `top_k` is one of Ollama's model [parameters](https://docs.ollama.com/modelfile#valid-parameters-and-values), which its API takes in `options`, so it goes through `customModelParams: { top_k: 64 }`.

`agent()` takes `provider`, `model`, `baseUrl`, `apiKey`, `maxTokens`, `tools`, `effort`, `thinking` and `customModelParams`. It has no `temperature`, `topP`, `requestTimeout` or `toolChoice` field. `controls.maxDurationMs` becomes each request's timeout, and on this provider the sampling values go in `customModelParams: { temperature: 1, top_p: 0.95, top_k: 64 }`. `generate()` takes all of the options for one call as its second argument.

```typescript
import { agent } from '@framers/agentos';

const reviewer = agent({
  provider: 'ollama',
  model: 'muse-glimmer-1.5',
  baseUrl: 'http://localhost:11434',
  instructions: 'You review TypeScript. Name the line and the fix.',
  maxTokens: 16_384,
  controls: { maxDurationMs: 600_000 },
  fallbackProviders: [],
});

const session = reviewer.session('review-1');
const { text } = await session.send('Review this function: ...');
```

### An OpenAI-compatible server

```typescript
import { generateText } from '@framers/agentos';

const { text } = await generateText({
  provider: 'openai',
  baseUrl: 'http://localhost:11434/v1',
  apiKey: 'ollama',  // AgentOS needs a value here, and Ollama ignores it
  model: 'muse-glimmer-1.5',
  prompt: 'Classify this ticket as bug, feature or question: "The export button does nothing."',
  customModelParams: { reasoning_effort: 'low' },
  maxTokens: 2048,
  requestTimeout: 300_000,
  fallbackProviders: [],
});
```

The base URL is `http://localhost:11434/v1` for Ollama, `http://127.0.0.1:8000/v1` for Muse Inference and `http://127.0.0.1:8080/v1` for the `llama-server` command above. What the `openai` provider does on this route ([`OpenAIProvider.ts`](https://github.com/framerslab/agentos/blob/master/src/core/llm/providers/implementations/OpenAIProvider.ts)):

- **Pass `apiKey` with `baseUrl`.** The provider refuses to start without a key. When the call gives none, AgentOS sends the key in `OPENAI_API_KEY` to the address you named. Ollama's [compatibility page](https://docs.ollama.com/api/openai-compatibility) says its local server ignores the value, and Meta's example for Muse Inference passes a dummy one.
- **The server must answer `GET /models`.** The provider lists models when it starts, and a failed listing fails the call ([Adding a Custom Provider](./LLM_PROVIDERS.md#adding-a-custom-provider)).
- **The model id is the server's.** Ollama uses its tag. For Muse Inference and `llama-server`, read the id from the listing. Meta's own example for Muse Inference does the same:

  ```typescript
  const response = await fetch('http://127.0.0.1:8000/v1/models');
  const listing = (await response.json()) as { data: Array<{ id: string }> };
  const model = listing.data[0].id;
  ```

- **`customModelParams` keys go to the top level of the request.** That is how `reasoning_effort` reaches the server.
- **`usage.costUSD` is absent.** The provider prices only the models in OpenAI's own table.

The two routes differ in what they can send:

| Behaviour | `provider: 'ollama'` | `provider: 'openai'` with `baseUrl` |
|---|---|---|
| Key | None | A placeholder `apiKey` |
| Reasoning effort | Not sent | `customModelParams: { reasoning_effort }` |
| `toolChoice` | Not sent | Sent as `tool_choice`. Ollama's `/v1` does not support the field |
| Schema from `generateObject()` | In the system prompt. A stored JSON Schema adds Ollama's JSON mode (`format: 'json'`) | In the system prompt and as `response_format`. For a stored JSON Schema that field asks for JSON-object mode and carries no schema |
| Images | Data URLs | Data URLs. An `http(s)` address goes out as written, and Ollama's `/v1` refuses it |
| A request past its timeout | Thrown | Retried, three attempts by default (`maxAttempts` sets the count), then passed to the fallback chain |
| `usage.costUSD` | `0` | Absent |

### Errors

`generateText()` throws these. `streamText()` puts them in an `error` part instead, with the code `STREAM_CONNECTION_FAILED` in place of `API_REQUEST_FAILED`. If Ollama returns a 404 before the stream opens, the message names the missing model when Ollama includes it in the error body.

| Error | Cause | What clears it |
|---|---|---|
| `No base URL for ollama. Set OLLAMA_BASE_URL or pass baseUrl.` | Neither is set. Nothing was sent | Set one of them |
| `Provider 'ollama' failed to initialize: OllamaProvider initialization failed: Could not connect to Ollama at http://localhost:11434/api. Ensure Ollama is running and accessible.`, followed by the HTTP client's error | The server is not running, or the address is wrong | Start Ollama, or correct the address |
| `OllamaProviderError` with code `API_REQUEST_FAILED` and `httpStatus: 404` | Ollama answers [404](https://docs.ollama.com/api/errors) for a model it does not have | `ollama pull muse-glimmer-1.5` |
| `OllamaProviderError` with code `API_REQUEST_FAILED`, no `httpStatus` and the HTTP client's timeout message | The answer took longer than `requestTimeout` | Raise the timeout, stream, or call Ollama's `/v1` endpoint through the `openai` provider with a lower effort ([Reasoning effort and timeouts](#reasoning-effort-and-timeouts)) |
| `OllamaProviderError` with code `IMAGE_URL_NOT_SUPPORTED` | An image part holds an `http(s)` address | Pass the image as a data URL ([Image input](#image-input)) |
| `[503] Provider 'ollama' circuit open; cooldown ...ms` | Five failures in a row. AgentOS sends nothing for 60 seconds | Fix the cause above, then wait out the minute |

## Context length

The context length is a server setting. AgentOS does not read it back from any of the three servers.

**Ollama.** Its default depends on video memory: 4k tokens under 24 GiB, 32k from 24 to 48 GiB, and 256k from 48 GiB up ([context length](https://docs.ollama.com/context-length)). On a Mac the figure is the share of memory macOS gives the graphics processor. A 32 GB M1 Max reports 22.9 GB ([published log](https://github.com/ObrienlabsDev/machine-learning/issues/7)), which is under 24 GiB, so expect the 4k default on a 32 GB Mac. Ollama's own advice is at least 64,000 tokens for agents and coding tools. Set it on the server, then check the `CONTEXT` and `PROCESSOR` columns of `ollama ps`. A model that shows anything less than `100% GPU` has spilled onto the processor.

```bash
OLLAMA_CONTEXT_LENGTH=64000 ollama serve
```

The desktop app and the Linux service already run the server. There, set the variable the way Ollama's [FAQ](https://docs.ollama.com/faq#how-do-i-configure-ollama-server) gives for your system and restart it. Then load the model and run `ollama ps` in another terminal.

**Per request.** Ollama's API also takes the size as `options.num_ctx` ([FAQ](https://docs.ollama.com/faq#how-can-i-specify-the-context-window-size)), and AgentOS writes `customModelParams` into `options`:

```typescript
const { text } = await generateText({
  provider: 'ollama',
  model: 'muse-glimmer-1.5',
  prompt: 'List the open questions in the design note below. ...',
  customModelParams: { num_ctx: 32768 },
  requestTimeout: 600_000,
  fallbackProviders: [],
});
```

`customModelParams` travel with the call to every fallback leg, so with a hosted fallback the hosted request carries `num_ctx` too. Set the size on the server in that case, or put it in the Ollama entry's `requestParams` when Ollama is the fallback ([Fallback](#fallback)).

**Muse Inference and llama.cpp.** Set it at start with `muse-inference serve --context <tokens>` or `llama-server -c <tokens>`. Meta's advice is to reserve what the workload needs and no more: "Every token of context you reserve costs cache memory" ([recommended settings](https://dev.meta.ai/docs/muse-glimmer/settings)).

**What AgentOS does with a long prompt.** `generateText()`, `streamText()` and `agent()` on its default runtime send the whole prompt. A session drops its oldest turns past about 120,000 tokens by default, so raise `history: { maxTokens }` to use a longer window ([High-Level API](../getting-started/HIGH_LEVEL_API.md#agent)). The three calls check a request against a context window only for models in the library's own catalog, and a local model is not in it ([`contextWindowFit.ts`](https://github.com/framerslab/agentos/blob/master/src/api/runtime/contextWindowFit.ts)). The server's setting decides what the model sees.

An agent created with `runtime: 'gmi'` is different. Its prompt engine budgets against the window the provider reports and gives conversation history 35 per cent of it ([GMIs from agent()](../GMI.md#gmis-from-agent)). The Ollama provider looks a model up in Ollama's listing by its exact name, and the listing carries the tag: `muse-glimmer-1.5:latest`. With `model: 'muse-glimmer-1.5'` nothing matches and the budget is 8,192 tokens. With the full name it is 4,096, the figure the provider reports for every model in the listing. The server's setting changes neither.

## Reasoning effort and timeouts

The model reasons before every answer, and the effort decides how long that takes. Meta's levels ([recommended settings](https://dev.meta.ai/docs/muse-glimmer/settings)):

| `reasoning_effort` | Meta's use for it |
|---|---|
| `low` | Classification, extraction, straightforward questions and short tool loops |
| `medium` | General agentic work |
| `high` | Multi-step reasoning, hard debugging and long tool loops |
| `xhigh` (default) | Problems where depth matters more than latency |

Two measurements show the spread. On one RTX 3090, [AI Benchy](https://aibenchy.com/articles/qwen4-vs-muse-glimmer-1-5-rtx-3090/) recorded an average answer in 6.7 seconds at `low`, 84.8 seconds at `high` and 114.1 seconds at `xhigh`. Over ten Japanese-language tasks, [Classmethod](https://dev.classmethod.jp/en/articles/dgx-spark-muse-glimmer-1-5-first-touch/) counted 2,578 output tokens at `low` and 19,938 at `high`.

What each route sends:

| Route | Effort |
|---|---|
| `provider: 'ollama'` | No effort field. Ollama applies the model's default, which its [library page](https://ollama.com/library/muse-glimmer-1.5) gives as `xhigh` |
| `provider: 'openai'` with Ollama's `/v1`, Muse Inference or `llama-server` | `customModelParams: { reasoning_effort: 'low' }`. All three document the field ([Ollama](https://docs.ollama.com/api/openai-compatibility), [Muse Inference](https://dev.meta.ai/docs/muse-glimmer/muse-inference), [llama.cpp](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md)) |
| `provider: 'openrouter'` | `customModelParams: { reasoning: { effort: 'low' } }`. OpenRouter's [listing](https://openrouter.ai/api/v1/models) gives `medium` as its default for this model |

The typed `effort` option is not sent for this model on any of the three. The `ollama` provider does not read it, and the `openai` and `openrouter` providers send it only for OpenAI's reasoning models.

Timeouts follow from this:

- **The default timeout is 60 seconds** on the `ollama`, `openai` and `openrouter` providers, and 180 seconds for an OpenRouter stream. A call without streaming gets nothing back until the whole answer is written, reasoning included. The averages above at `high` and `xhigh` are over that limit, so set `requestTimeout` on the call or `controls.maxDurationMs` on the agent.
- **On the `openai` provider a call without streaming stops at 300 seconds, whatever `requestTimeout` says.** That provider uses Node's built-in `fetch`, which gives up when no response headers arrive in that time ([undici](https://github.com/nodejs/undici/blob/main/docs/docs/api/Client.md)), and a local server sends none until the whole answer is written. The call is retried and then fails with `Network error: unable to reach ...`. Stream an answer that can take longer, or use the `ollama` provider, which has no such limit.
- **Leave room in `maxTokens`.** Meta's guidance is to "give max_tokens enough room for the reasoning plus the answer" ([deployment guide](https://dev.meta.ai/docs/muse-glimmer/deploy)). At `xhigh`, AI Benchy's average of 114.1 seconds at 86 tokens a second is roughly 9,800 tokens an answer. When the reasoning uses the whole budget, `text` is empty and `finishReason` is `'length'`. The context window has to hold the prompt, the reasoning and the answer together, so on a machine where Ollama starts at 4k tokens, raise the [context length](#context-length) as well.
- **Stream long answers.** Meta recommends streaming for reasoning workloads "so long generations don't hit request timeouts". On the `openai` provider the `requestTimeout` timer stops when the response starts. Two limits of Node's `fetch` stay, 300 seconds each: the server has to send its response headers within that time, and after them some data at least that often ([undici](https://github.com/nodejs/undici/blob/main/docs/docs/api/Client.md)). A prompt that takes longer than that to read can fail on the first one, even in a stream. To raise them, pass an undici `Agent` with a higher `headersTimeout` and `bodyTimeout` to [`setGlobalDispatcher()`](https://github.com/nodejs/undici#undicisetglobaldispatcherdispatcher), which changes every `fetch` in the process. `streamText()` takes the same options:

  ```typescript
  import { streamText } from '@framers/agentos';

  const stream = streamText({
    provider: 'openai',
    baseUrl: 'http://localhost:11434/v1',
    apiKey: 'ollama',
    model: 'muse-glimmer-1.5',
    prompt: 'Summarise the trade-offs of optimistic locking.',
    customModelParams: { reasoning_effort: 'medium' },
    maxTokens: 8192,
    requestTimeout: 300_000,  // time to load the model and begin the answer
    fallbackProviders: [],
  });

  for await (const part of stream.fullStream) {
    if (part.type === 'text') process.stdout.write(part.text);
    if (part.type === 'error') throw part.error;
  }
  console.log(await stream.usage);
  ```

  `streamText()` does not throw when a call fails. It ends with an `error` part on `fullStream`, and `textStream` ends without one.

- **The first call after a pause also loads the model.** Ollama unloads an idle model after five minutes by default, and `OLLAMA_KEEP_ALIVE` on the server changes that ([FAQ](https://docs.ollama.com/faq#how-do-i-keep-a-model-loaded-in-memory-or-make-it-unload-immediately)). The provider sends no `keep_alive` of its own.
- **Five failures in a row pause the provider.** After five consecutive timeouts, refused connections or HTTP 5xx answers, AgentOS skips that provider for 60 seconds ([`LLMProviderHealthRegistry.ts`](https://github.com/framerslab/agentos/blob/master/src/core/safety/LLMProviderHealthRegistry.ts)). With `fallbackProviders: []`, a call in that time fails at once with `[503] Provider 'ollama' circuit open`, and nothing is sent to the server.

## Image input

```typescript
import { readFile } from 'node:fs/promises';
import { generateText } from '@framers/agentos';

const png = await readFile('./chart.png');

const { text } = await generateText({
  provider: 'ollama',
  model: 'muse-glimmer-1.5',
  messages: [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'What does this chart show?' },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${png.toString('base64')}` } },
      ],
    },
  ],
  maxTokens: 16_384,
  requestTimeout: 600_000,
  fallbackProviders: [],
});
```

- **The `ollama` provider takes data URLs.** It sends the base64 payload in Ollama's `images` field. An `http` or `https` address is refused before any request with `IMAGE_URL_NOT_SUPPORTED`, because Ollama's native API fetches nothing. Read or download the image yourself and pass it as a data URL.
- **The OpenAI-compatible route forwards the parts as written**, so the server decides what it takes. Ollama's `/v1/chat/completions` takes base64 data URLs and answers HTTP 400 to an `http` or `https` address ([compatibility page](https://docs.ollama.com/api/openai-compatibility)).
- **An image takes up to 4,096 visual tokens** ([model card](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B)). That is the whole of the 4k context Ollama gives a card under 24 GiB by default, so raise the [context length](#context-length) first.
- **Ollama's build takes text and images**, and the `ollama` provider maps those two part types. Video input is outside this page.
- **Muse Inference needs a vision variant** on Apple silicon and NVIDIA ([Muse Inference](#muse-inference)).

Classmethod read three images three times each at every effort on a DGX Spark with llama.cpp. All 9 readings were correct at each effort, at 18.9 seconds an image on `low` and 108.2 seconds on `xhigh`.

## Tool calls

```typescript
import { generateText } from '@framers/agentos';

const result = await generateText({
  provider: 'ollama',
  model: 'muse-glimmer-1.5',
  prompt: 'What is the weather in Lisbon and in Porto?',
  tools: {
    get_weather: {
      description: 'Current weather for a city.',
      parameters: {
        type: 'object',
        properties: { city: { type: 'string' } },
        required: ['city'],
      },
      execute: async ({ city }: { city: string }) => ({ city, tempC: 14 }),
    },
  },
  maxSteps: 4,
  maxTokens: 16_384,
  requestTimeout: 600_000,
  fallbackProviders: [],
});

console.log(result.text);
console.log(result.toolCalls); // one record per call: { name, args, result }
```

The `ollama` provider sends the tools in the OpenAI function shape and reads the calls from Ollama's reply. AgentOS runs each tool and sends its result back on the next step. `generateText()` makes one model call unless you set `maxSteps`, and `agent()` defaults to five steps.

- **`toolChoice` has no effect on either Ollama route.** The `ollama` provider does not send it ([Tool Calling Support](./LLM_PROVIDERS.md#tool-calling-support)). The OpenAI-compatible route sends it as `tool_choice`, which Ollama lists as unsupported on its `/v1/chat/completions` ([compatibility page](https://docs.ollama.com/api/openai-compatibility)). Other servers differ: Classmethod found that `tool_choice: "required"` returned no call on vLLM and one call on llama.cpp, so test it on your server before you rely on it.
- **The measurements are from other runtimes.** Classmethod's 5 of 5 single calls and its two calls in one response ran on vLLM and llama.cpp. A two-tool round trip also passed on llama.cpp with Meta's 4-bit file on an RTX 3090 ([bgeneto](https://github.com/bgeneto/muse-glimmer-3090), 2026-12-19). Ollama lists tool calling for the model on its library page.
- **Every step is a full generation.** Each one reasons again at the server's effort, so a four-step loop at `xhigh` takes four long waits. Meta's table above puts short tool loops at `low`.

## Structured output

```typescript
import { z } from 'zod';
import { generateObject } from '@framers/agentos';

const { object } = await generateObject({
  provider: 'ollama',
  model: 'muse-glimmer-1.5',
  schema: z.object({
    category: z.enum(['bug', 'feature', 'question']),
    summary: z.string(),
  }),
  prompt: 'Classify: "The export button does nothing on Safari."',
  maxTokens: 16_384,
  requestTimeout: 600_000,
  fallbackProviders: [],
});
```

`generateObject()` writes the schema into the system prompt on every provider, validates the reply against the schema, and asks again up to twice when the reply does not parse or validate ([generateObject()](../orchestration/STRUCTURED_OUTPUT_API.md#generateobject)). What the server enforces depends on the route:

- **On the `ollama` provider the server does not enforce the schema.** For a Zod schema AgentOS sends no format field. For a stored JSON Schema it sends `format: 'json'`, Ollama's JSON mode, which carries no schema. The prompt and the validation carry it in both cases.
- **On the OpenAI-compatible route AgentOS sends `response_format`.** For a Zod schema it is a strict `json_schema` when the schema fits OpenAI's strict rules and JSON-object mode otherwise. For a stored JSON Schema it is always JSON-object mode. Ollama lists `response_format` among the fields its `/v1/chat/completions` accepts.
- **Pass `maxTokens`.** Without it `generateObject()` sizes the output budget from the schema, between 512 and 32,000 tokens, and the model reasons before it writes the JSON.
- **A cut-off reply is flagged on the `ollama` provider.** It reads Ollama's `done_reason`, so a reply the output limit cut short comes back as `length`. When such a reply does not parse or validate, `generateObject()` asks again with an output budget 1.5 times larger, up to 64,000 tokens, or with the same one where the call gave more than that. Raise `maxTokens` when the replies keep coming back incomplete.

The only schema measurement we found for this model is three runs of a strict `json_schema` on llama.cpp, each of which validated ([bgeneto](https://github.com/bgeneto/muse-glimmer-3090), 2026-12-19). The same test found that vLLM leaves `json_schema` unenforced for this model unless it is started with `--structured-outputs-config '{"enable_in_reasoning":true}'`. Keep the Zod validation on every route.

## Fallback

The mechanism is `fallbackProviders`, an ordered list of provider and model pairs that `generateText()`, `streamText()` and `agent()` walk when a call fails with a retryable error ([Fallback Behavior](./LLM_PROVIDERS.md#fallback-behavior)). Set it on every local call. Left out, AgentOS builds a chain from the hosted keys in your environment, and its first legs are flagship models ([Know what a fallback costs](../safety/COST_OPTIMIZATION.md#know-what-a-fallback-costs)). Ollama is never in that auto-built chain.

### Local first, hosted second

```typescript
import { agent } from '@framers/agentos';

const assistant = agent({
  provider: 'ollama',
  model: 'muse-glimmer-1.5',
  baseUrl: 'http://localhost:11434',
  maxTokens: 16_384,
  controls: { maxDurationMs: 600_000 },
  fallbackProviders: [
    {
      provider: 'openrouter',
      model: 'meta/muse-glimmer-1.5',
      requestParams: { reasoning: { effort: 'low' } },
    },
  ],
  onFallback: (error, provider) => {
    console.warn(`local model unavailable (${error.message}); sent to ${provider}`);
  },
});
```

The hosted leg reads `OPENROUTER_API_KEY`, or an `apiKey` on the entry. What moves a call to it:

| What happens locally | Result |
|---|---|
| The server is not running, or its machine cannot be reached | The call moves to the fallback |
| Ollama answers 401, 402, 403, 408, 409, 429 or 500 and above | The call moves to the fallback |
| Five failures in a row without an HTTP status or with a 5xx one | The local provider is skipped for 60 seconds, and calls in that window go to the fallback |
| The model is not pulled, and Ollama answers 404 | The error is thrown |
| The request runs past its timeout on the `ollama` provider | The error is thrown. The walk reads timeout codes from other providers, and the Ollama provider raises none ([`isRetryableError()`](https://github.com/framerslab/agentos/blob/master/src/api/generateText.ts)) |
| An image part holds an `http(s)` address | The error is thrown |

- **A fallback sends the prompt off the machine.** When the reason for a local model is that the data stays local, use `fallbackProviders: []`.
- **The hosted leg inherits the call's options.** `maxTokens`, the timeout and `customModelParams` go with it. A call that sets no `maxTokens` reaches OpenRouter with `max_tokens: 4096`. Keys meant for one leg belong in that entry's `requestParams`, which apply only when that entry serves the call.
- **A stream moves only before its first output.** Once `streamText()` has delivered text or run a tool, a failure ends the stream with an `error` part and the fallback is not tried ([Fallback Behavior](./LLM_PROVIDERS.md#fallback-behavior)).
- **The result says who answered.** A call's result names the leg in `provider` and `fallback`, and its `usage.costUSD` includes what the hosted leg reported.

### Hosted first, local second

```typescript
import { agent } from '@framers/agentos';

const assistant = agent({
  provider: 'openrouter',
  model: 'meta/muse-glimmer-1.5',
  maxTokens: 8192,
  controls: { maxDurationMs: 600_000 },
  fallbackProviders: [
    {
      provider: 'openai',                    // Ollama's OpenAI-compatible endpoint
      baseUrl: 'http://localhost:11434/v1',
      apiKey: 'ollama',
      model: 'muse-glimmer-1.5',
      requestParams: { reasoning_effort: 'low' },
    },
  ],
});
```

An entry carries its own `baseUrl` and `apiKey`. A plain `{ provider: 'ollama', model: 'muse-glimmer-1.5' }` entry works too and reads `OLLAMA_BASE_URL`. It runs at the model's default effort, `xhigh`, so give it more room with `maxTokensHeadroom: 8192`, which is added to the call's `maxTokens`. Keep provider-specific keys out of the call's own `customModelParams` here, since they are sent to every leg.

The local leg in the example runs on the `openai` provider, so each of its attempts stops at 300 seconds without streaming, even with `maxDurationMs` at 600,000 ([Reasoning effort and timeouts](#reasoning-effort-and-timeouts)). A hosted request that runs past its timeout is retried and then thrown. It does not move to the local leg.

## Cost comparison

A local model costs a fixed amount for the hours the machine is on, whatever the number of tokens. A hosted model costs an amount per token. Which is cheaper depends on how many tokens the machine processes in those hours. The method:

1. **Take a sample of real requests** from the workload, with the effort, context length and `maxTokens` you would ship.
2. **Run the sample locally and record the tokens and the time.** Every call returns `usage`:

   ```typescript
   import { generateText } from '@framers/agentos';

   const samples: string[] = [/* prompts from your own workload */];
   let promptTokens = 0;
   let completionTokens = 0;
   const started = Date.now();

   for (const prompt of samples) {
     const { usage } = await generateText({
       provider: 'ollama',
       model: 'muse-glimmer-1.5',
       prompt,
       maxTokens: 16_384,
       requestTimeout: 600_000,
       fallbackProviders: [],
     });
     promptTokens += usage.promptTokens;
     completionTokens += usage.completionTokens;
   }

   const hours = (Date.now() - started) / 3_600_000;
   const hostedUSD = (promptTokens * 0.30 + completionTokens * 1.20) / 1_000_000;
   console.log({ promptTokens, completionTokens, hours, hostedUSD });
   ```

3. **Price those tokens at the hosted rate.** The last lines above use the list price of the same model. For another hosted model, run the sample through it and read `usage.costUSD`, which OpenRouter returns with each call ([Prices and Cost Reporting](./LLM_PROVIDERS.md#prices-and-cost-reporting)). Match the effort on both sides: OpenRouter's default for this model is `medium`, and the `ollama` provider runs at the model's default, `xhigh`.
4. **Work out the local cost of a month.** For a rented card it is the hourly price times the hours it is on. For a machine you own it is electricity plus the share of the purchase price you assign to each month.
5. **Scale the sample to a month and compare.** Local is cheaper when the hosted bill for the month's tokens is higher than the local cost, and the machine can finish the month's work in the hours it is on.

List prices in USD per million tokens, from OpenRouter's public [model listing](https://openrouter.ai/api/v1/models), read on 2026-12-23:

| Model | Input | Output |
|---|---|---|
| `meta/muse-glimmer-1.5` | 0.30 | 1.20 |
| `qwen/qwen4-35b-a3b` | 0.02 | 0.15 |
| `openai/gpt-6-luna` | 0.10 | 0.50 |

As a worked example, RunPod lists an RTX 3090 with 24 GB at 0.50 USD an hour ([price page](https://www.runpod.io/gpu-models/rtx-3090), read 2026-12-23), which is 365 USD for a 730-hour month.

- A workload of 100 million input tokens and 20 million output tokens a month costs 30 + 24 = 54 USD at the hosted rate for this model. The rented card costs almost seven times that.
- The card pays for itself only when the month's tokens price out above 365 USD, for example 600 million input and 155 million output tokens (180 + 186 = 366 USD).
- That volume has to fit in the month. At the 86 tokens a second AI Benchy measured on one RTX 3090 with llama.cpp and the drafter, 155 million output tokens take about 500 hours of generation, before the time the card spends reading the prompts.

For a machine you own, AI Benchy's electricity estimate is one reference point. At 300 W and 0.2896 EUR per kWh, its 69 answers at `high` effort cost 0.161 USD for the generation time alone, without hardware or idle power.

The hosted alternative is the model you would otherwise call, and the table shows it may be cheaper than this one. Compare answers on your own tasks before you compare prices ([Evaluation Guide](../observability/EVALUATION.md)).

## Limits

| Limit | Measurement | Source |
|---|---|---|
| Recall of facts | On the AA-Omniscience knowledge test its accuracy is 21 per cent, "among the lowest of the models we compared". It declines 51 per cent of the questions, and its hallucination rate is 34 per cent | [Artificial Analysis](https://artificialanalysis.ai/articles/meta-muse-glimmer-1-5), 2026-12-18 |
| Speed against its nearest rival on one RTX 3090 | 86 tokens a second against 135 for Qwen4 35B A3B. At `high` effort the two score the same (9.31 and 9.33 out of 10), and the average answer takes 84.8 seconds against 32.2. At `xhigh` it scored 8.62 in the published run and 9.16 in an earlier one with other sampling settings, so the article says not to read that gap as an exact number | [AI Benchy](https://aibenchy.com/articles/qwen4-vs-muse-glimmer-1-5-rtx-3090/), 2026-12-19 |
| Reasoning | It cannot be turned off. Meta's settings page says the model "rejects any other value, such as none or max" | [Recommended settings](https://dev.meta.ai/docs/muse-glimmer/settings) |
| Operating systems | Ollama installs on macOS, Linux and Windows. Muse Inference supports Apple silicon Macs and x86-64 Linux with an NVIDIA or AMD card. Windows is not on its list | [Ollama](https://ollama.com/download), [Muse Inference](https://dev.meta.ai/docs/muse-glimmer/muse-inference) |
| Long prompts | A 1,044,198-token prompt took 32 to 34 minutes to reach its first token on a DGX Spark | [Classmethod](https://dev.classmethod.jp/en/articles/dgx-spark-muse-glimmer-1-5-first-touch/), 2026-12-19 |
| No graphics card | 3.1 tokens a second on a desktop Core i5-13600K, and a 4,634-token prompt took 219 seconds to answer | [rakibulinux](https://www.rakibulinux.com/blogs/muse-glimmer-1-5-30b-self-host-cpu-llama-cpp), 2026-12-20 |
| Languages | Meta says the model "has not been evaluated on all languages" | [Model card](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B) |

Because recall is the weak point, give the model the facts it needs through retrieval or tools instead of asking it to remember them ([RAG Memory Configuration](../memory/RAG_MEMORY_CONFIGURATION.md)).

## Licence and usage policy

The weights are released under [Apache 2.0](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B/blob/main/LICENSE). The model card also binds use to Meta's [usage policy](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B/blob/main/USAGE_POLICY.md), which says the model is not intended for people under 18 and prohibits, among other things, removing its safety measures and presenting its output as written by a person. The commands on this page use Meta's own weights and Ollama's library tag.

## Related

- [LLM Providers](./LLM_PROVIDERS.md): Providers, default models, the fallback chain and what each provider does with tools and schemas
- [Cost Optimization](../safety/COST_OPTIMIZATION.md): Usage, budgets and the cost of a fallback
- [Getting Started](../getting-started/GETTING_STARTED.md): Provider setup and the three API levels
- [Structured Output API](../orchestration/STRUCTURED_OUTPUT_API.md): `generateObject()` and `streamObject()`
- [Evaluation Guide](../observability/EVALUATION.md): Measure quality before you move a workload to another model
