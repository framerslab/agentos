# API Key Rotation

AgentOS runs several API keys per provider from one key string. Set the provider's API key environment variable (or the `apiKey` you pass) to a comma-separated list and the provider instance builds a key pool from it: a strategy picks the key for each request, a key-scoped failure takes a key out of rotation and moves the request to the next usable key, a probe brings a failed key back only when it works again, and a host can persist the keys' standing across restarts.

## Usage

```bash
# Single key:
ANTHROPIC_API_KEY=sk-ant-primary

# Several keys, round-robin (the default):
OPENAI_API_KEY=sk-key1,sk-key2

# Several keys in cost order: the first usable key is used until it fails.
# Credited keys first, the paid key last. The variable names the provider, so
# the OpenAI keys above keep spreading load; AGENTOS_KEY_POOL_STRATEGY=ordered
# would order every provider's keys.
ANTHROPIC_API_KEY=sk-ant-credited-1,sk-ant-credited-2,sk-ant-paid
AGENTOS_KEY_POOL_STRATEGY_ANTHROPIC=ordered
```

The same `apiKey` string works through the TypeScript API:

```ts
import { AnthropicProvider } from '@framers/agentos';

const provider = new AnthropicProvider();
await provider.initialize({
  apiKey: process.env.ANTHROPIC_API_KEY!,
  keyPool: { strategy: 'ordered', recheckMs: 30 * 60_000 },
});
```

## OpenAI keys in cost order

Every OpenAI client in AgentOS accepts a comma-separated `OPENAI_API_KEY`.

```dotenv
OPENAI_API_KEY=<credited key>,<paid key>
AGENTOS_KEY_POOL_STRATEGY_OPENAI=ordered
```

`ordered` selects the first usable key. Put credited keys first and the paid key last. On a key failure, the client marks that key and retries the same request with the next usable key. Realtime clients open a new connection if the key is refused during the upgrade or session setup.

| Client | Requests |
|---|---|
| `OpenAIProvider` | Chat Completions, Responses, streaming, vision, model listing and embeddings for cognitive memory and query routing |
| `OpenAITranslationProvider` and `LanguageService` | Translation through the chat provider |
| `embedText()` | Direct embedding batches |
| `OpenAIImageProvider` | Image generation, edits and style transfer |
| `OpenAITextToSpeechProvider` and `OpenAIBatchTTS` | Speech synthesis |
| `OpenAIWhisperSpeechToTextProvider` and `OpenAIWhisperBatchSTT` | File and batch transcription, including chunked Whisper adapters |
| `OpenAIRealtimeTTS` and `OpenAIRealtimeTranscriptionSTT` | Realtime speech synthesis and transcription |
| `OpenAIRealtimeBatchTTS` and `OpenAIRealtimeTextToSpeechProvider` | One-shot speech synthesis through the Realtime API, one session a call. A key refused in the reply, before any audio, gives way to the next as well |

Chat pools probe failed keys before returning them to rotation. The other OpenAI pools return failed keys after the pool's cooldown or recheck delay. The standalone `probeProviderKey()` diagnostic takes one key per call.

## How It Works

**Strategies.** `round-robin` (the default) is weighted: the first key fills two rotation slots and every other key one, so in a 3-key pool the selection frequency is 50% / 25% / 25%. `ordered` prefers the earliest usable key in the configured order, so a working key keeps being used until it fails. The strategy comes from the provider's `keyPool.strategy`, else from `AGENTOS_KEY_POOL_STRATEGY_<PROVIDER>` for that provider alone (`AGENTOS_KEY_POOL_STRATEGY_ANTHROPIC`, `_OPENAI`, `_GEMINI`, `_OPENROUTER`, `_REQUESTY`, `_OPPER`, `_VOIGHT`, `_GROQ`, `_MISTRAL`, `_TOGETHER`, `_XAI`, `_VENICE`, `_BF16`, `_LITELLM`, `_MINIMAX`, `_DEEPGRAM`, `_ELEVENLABS`, `_CARTESIA`), else from `AGENTOS_KEY_POOL_STRATEGY` for every provider (`ordered` or `round-robin`), else round-robin; so a product can order its Anthropic keys and keep spreading load over its OpenAI keys. A variable that names neither strategy is skipped and logged as `key_pool.strategy_ignored`, once for each value it holds (the line names the variable, not the value), so a typo in a provider's own variable leaves `AGENTOS_KEY_POOL_STRATEGY` in force. Groq, Mistral, Together, xAI, Venice, bf16, Opper, Voight, LiteLLM and MiniMax send through an `OpenAIProvider` but read their own variable, never `AGENTOS_KEY_POOL_STRATEGY_OPENAI`. A single key is used as given, whatever the strategy.

The Deepgram, ElevenLabs, and Cartesia pools read `AGENTOS_KEY_POOL_STRATEGY_DEEPGRAM`, `AGENTOS_KEY_POOL_STRATEGY_ELEVENLABS`, and `AGENTOS_KEY_POOL_STRATEGY_CARTESIA`, respectively.

**Failure kinds.** `classifyKeyFailure()` in [`quotaErrors.ts`](https://github.com/framerslab/agentos/blob/master/src/core/providers/quotaErrors.ts) names what an HTTP answer says about the key, by the status first and by the parsed error envelope second, never by a search of the raw body, so a request that was itself invalid never takes a working key out:

| Kind | The answers that mean it | What the pool does |
|---|---|---|
| `quota` | HTTP 429 (a throttle, a spent rate limit) and 456 | Rests the key for the Retry-After when the server sent one (bounded by `maxRetryAfterMs`, one hour; a Retry-After of zero counts as none), else for `cooldownMs` (15 minutes; a positive number of milliseconds, which the bound does not apply to), then puts it back. |
| `auth` | HTTP 401; a 403 whose envelope names the key (Anthropic's `authentication_error`, OpenAI's `invalid_api_key`, Requesty's "Invalid authorization token"); Google's HTTP 400 with reason `API_KEY_INVALID` | Takes the key out until a probe passes. |
| `billing` | HTTP 402; a 429 whose envelope says `insufficient_quota` (OpenAI), or whose `error.code` is one of OpenAI's credit and limit codes, `credit_balance_exhausted`, `organization_spend_limit_exceeded`, `project_spend_limit_exceeded` or `organization_usage_limit_exceeded`, whatever the type ([OpenAI's error codes](https://developers.openai.com/api/docs/guides/error-codes), read 3 November 2026: "the broader `error.type` can still be `insufficient_quota`"); Anthropic's HTTP 400 "Your credit balance is too low"; Anthropic's spend limits: the HTTP 400 whose message begins "You have reached your specified API usage limits" (or "... specified workspace API usage limits") for a limit the operator set, and the HTTP 429 whose `error.details.error_code` is `enforced_spend_limit_reached` for the tier's monthly cap (no Retry-After, until the next month; [the rate limits page](https://platform.claude.com/docs/en/api/rate-limits), read 18 October 2026) | Takes the key out until a probe passes. |

Every other answer (a bad request, a missing model, a server error, a 403 `permission_error` or `insufficient_permissions` for a model, a feature or a region the key may not use) is the request's or the server's fault and leaves the key alone.

**Hops.** When a request's key fails in one of these kinds and the pool has another usable key, the provider takes the key out and re-sends the same request with the next usable key at once. On OpenAI, a non-streamed `/v1/responses` result that comes back with a 200 and is marked `failed` with `rate_limit_exceeded` is that key's 429: in a pool of several keys it rests the key as a 429 does and is never counted as the key's success, and since the request ran, the call sends it again on its next attempt, with the key the pool draws next (a usable one, or, when every key rests, the one whose rest ends soonest), rather than as a hop. A hop spends none of the provider's retry attempts (those still bound the 429 waits, the 5xx retries and the network retries), and a pool of N keys hops at most N-1 times for one request. When no key is usable but one is merely resting (a throttle), the request still goes out with the key whose rest ends soonest, after the provider's own Retry-After or backoff wait; that wait reads the same header as the pool (delay-seconds or an HTTP-date, bounded by `maxRetryAfterMs`), and on OpenAI (and the providers that send through it), Anthropic, Gemini and OpenRouter it ends the moment the caller aborts, with no further request sent. When every key is out for `auth` or `billing`, the provider throws an error with code `ALL_KEYS_FAILED`, whose `details` carry the `kinds` seen and `retryAfterMs`, the soonest a key may come back; no such credential is sent again on a request until a probe passes (LiteLLM's model listing, below, is outside the pool). Thrown on the answer that takes out the last usable key, it carries that answer's HTTP status and message, so an Anthropic spend limit keeps its 400 or 429; thrown before a request goes out, once every key is already out, it carries the status of the kinds seen (402 when one is `billing`, else 401 when one is `auth`, else 429). Either way the provider health breaker in front of `generateText()` treats a dead pool as it treats that answer, and a billing answer opens the breaker's billing class whatever its status; `generateText()`'s fallback log line names the error's `code` and the `kinds`. `generateText()` treats `ALL_KEYS_FAILED` like a provider outage and moves to the next provider in its order. It treats Anthropic's spend-limit answers (the HTTP 400 for a limit the operator set, and the HTTP 429 whose `error_code` is `enforced_spend_limit_reached`) as it treats the credit-balance 400, for a single key as for a pool: the call moves to the next provider and the provider health breaker opens its billing class (one failure, a five-minute window), where the 429 would otherwise count toward the throttle class and reopen every 30 seconds until the month turns.

| Provider | Hops on a key failure | Streaming |
|---|---|---|
| Anthropic | Yes, inside the request, outside its attempt count (`maxAttempts`) | Hops before the first event reaches the caller; an in-stream error event that names the key marks it. |
| OpenAI and the providers that use its transport (Requesty, MiniMax, Groq, Mistral, Together, xAI, Venice, bf16, LiteLLM, Opper and Voight) | Yes, within one attempt. `onAttempt` reports the last send once, including when the hops end in `ALL_KEYS_FAILED`. Requesty records a per-call override's result when the key belongs to the pool and never hops an override. | Hops before the first event. Requesty reads up to 8 KiB of an HTTP error body and masks the keys before classifying it. |
| Gemini | Yes, inside the request, outside its attempt count (`maxAttempts`) | Hops before the first event reaches the caller. |
| OpenRouter | Yes, inside the request, outside its attempt count (`maxAttempts`) | The same. |
| OpenAI embeddings, images and speech | Yes, for each key failure classified by `classifyKeyFailure()` | Realtime sessions try another key if the upgrade or session setup is refused. |
| Deepgram Aura TTS and Deepgram STT, including pre-recorded and the speech runtime's batch providers | Classifies failures and tries each usable key at most once. HTTP 401 and a key-specific 403 are auth failures, 402 is billing, and 429 rests the key. A 403 for model access leaves the key in rotation. | A key-specific HTTP refusal of a WebSocket upgrade can hop. Aura draws from the pool again when it reconnects and keeps the selected key while its socket is open. |
| ElevenLabs TTS in `SpeechRuntime` | An error `isQuotaError()` recognizes rests the key. The request tries each key at most once. | n/a |
| ElevenLabs sound effects and Hume batch TTS | An error `isQuotaError()` recognizes rests the key. The request gets one more try on the next key. | n/a |
| ElevenLabs and Cartesia batch TTS in the voice pipeline | A refusal for account credentials or exhausted credit moves the request to the next usable key, each at most once. A 429 for request rate alone leaves the key in rotation and ends the request. | n/a |
| Cartesia streaming TTS | A key-specific health check refusal advances to another usable key. | A key-specific upgrade refusal retries with another usable key. |
| ElevenLabs streaming TTS and STT | A key-specific refusal marks the credential so later sessions can draw another usable key. | TTS records an upgrade refusal. STT records a refused transcription request. |
| Serper, Tavily, Brave, Firecrawl and SearchApi (web search) | No: an answer that names the key (a 401, Serper's 403 "Unauthorized.", Brave's 422 `SUBSCRIPTION_TOKEN_INVALID`, a 402, Tavily's 432 and 433 for a spent key, plan or pay-as-you-go limit, which take the key out as `billing`, and a 429, which rests it) marks the key and the search throws an error naming the provider and the status, as every answer that is not 2xx does; the next search draws another key, and a pool whose every key is out throws without a request. They have no probe: a key out for `auth` or `billing` returns by time, once its recheck delay has run | n/a |

A transcription or media job that takes several requests uses one key for the upload, submission, polls and result. The pool is drawn once per job. A poll answered with HTTP 429 waits for the longer of `Retry-After` and the poll interval, then tries again with the same key until the job’s time limit.

A Deepgram pool with several keys throws `ALL_KEYS_FAILED` when no key is usable, including when all keys are resting. Its error details carry `kinds` and `retryAfterMs`, so the speech chain can try its next provider. Deepgram rechecks keys taken out for auth or billing with an authenticated request to the provider’s projects endpoint. A custom URL and HTTP transport also apply to the recheck. If a custom operation URL has no matching projects endpoint path, keys return after the recheck delay unless the caller configures a probe. [Deepgram API errors](https://developers.deepgram.com/docs/errors) and [List Projects](https://developers.deepgram.com/reference/manage/projects/list) describe the responses.

Every other provider in the list below rotates its keys and never marks one.

`isQuotaError()` is the broad test those speech providers use: HTTP 429, 402 and 456, and response bodies that contain `quota_exceeded`, `rate_limit_exceeded`, `insufficient_quota`, `overloaded_error`, `resource_exhausted` or `rate_limit` (case-insensitive).

**Probes.** A key out for `auth` or `billing` is probed off the request path, first after `recheckMs` (30 minutes), then at double the delay on each failed probe up to `maxRecheckMs` (6 hours), with the probe bounded by `probeTimeoutMs` (10 seconds); each of these, with `cooldownMs` and `maxRetryAfterMs`, must be a positive number of milliseconds, and `primaryWeight` a positive whole number: the pool refuses zero, a negative value, a fraction for the weight or a non-finite value with a `RangeError`, since a zero recheck would make every failed key due at once and probe without pause, a zero cooldown would make a throttled key usable at once (so an ordered pool would re-send to the key that had just answered 429), and a zero weight would leave the first key out of the rotation. A failure counts toward that delay only when its request started after the key's previous failure was recorded (strictly later: a request that started in the same millisecond drew the key before the record marked it), so the answers of requests that were in flight together on one key (eight concurrent answers when a spend limit is reached) count as one failure. An `auth` failure is probed with the provider's lightest authenticated request: the models list for OpenAI, Anthropic (`GET /v1/models`), Gemini and Requesty, and OpenRouter's `GET /key`, its documented read of the calling key. A `billing` failure is probed on every provider with the smallest billable completion instead, since a models list or a key read can answer 200 with no credit left: on the provider's default model, else Anthropic's `claude-haiku-5-5`, the first GPT chat model the OpenAI account lists, else its first o-series model with a price, never a Responses-only model, which has no Chat Completions route (the reasoning families take `max_completion_tokens`), Gemini's `gemini-3.8-flash` (a `generateContent` with `maxOutputTokens: 1`), or, for OpenRouter and Requesty, the cheapest chat model their catalog lists with a price above zero, never a free one, which need not refuse an account without credit (`max_tokens: 16`, the floor some of the providers they route to enforce); OpenRouter and Requesty started with every key out list their catalog with the probing key first and keep it (a `probeApiKey()` call with another `baseURL` lists that endpoint's catalog and keeps it to itself). With no model to send, the probe reports unknown and the key stays out. The Anthropic and Gemini fallback ids are the ones their `checkHealth()` sends, so an id that is retired or that the account may not use (a 404, or a 403 that names no key, which classify as no kind) keeps a billing-failed key out until the id is changed: an operator sets `defaultModelId` to a model the account can call, or watches `checkHealth()`, which sends the same id and reports it unhealthy. A probe answer the classifier does not recognize counts as unknown. A probe that passes re-admits the key; one that fails pushes the next probe out; one that times out or errors counts as unknown and does the same. A request's own answer after the probe began wins over the probe. Two answers for one key are ordered by their requests' start times, so a request that started earlier never undoes the result of one that started later; a key revoked between two requests in flight costs one more request on it. Without a probe (a pool built directly from `new ApiKeyPool(keys)` with no `probe`), a failed key returns by time, when its recheck is due.

A pool's `startRechecks()` runs the probes on one timer per pool that never keeps the process alive, armed to the soonest recheck of a failed key (so the first probe runs `recheckMs` after the failure) and at the latest `recheckMs` ahead, so a key comes back even while the provider health breaker holds the provider and no request reaches the pool. The five LLM providers start it once `initialize()` has succeeded, for a pool of several keys; a provider whose every key is out when it starts (the store held them failed) still initializes, without the model listing OpenAI, OpenRouter and Requesty send at start (their first `listAvailableModels()` or model lookup once a key is back makes it), and probes the keys at their recheck, while one whose initialize fails runs no timer; a re-initialize checks the key and builds the new pool first, then closes the old pool before the new configuration and pool replace it, so one that is refused (a missing key, a timing the pool refuses) leaves the provider as it was, its timer included; `AIModelProviderManager.initialize()` called again shuts down the providers it replaces; their `shutdown()` calls the pool's `close()`, which stops the timer, waits for the probes in flight (each bounded by the probe timeout) and writes the keys' standing (bounded by `storeTimeoutMs`), so what a probe found during shutdown is kept and a re-initialize completes even when the store does not answer. The timer holds the pool weakly: a pool nothing else holds (a provider dropped without `shutdown()`, a manager evicted from `createProviderManager()`'s cache) ends its timer at its next run. A request that draws a key also starts the probes that are due, and when it finds no usable key while a probe is running it waits until a probe settles (each at most `probeTimeoutMs`) and draws again, for as long as no key can be drawn, so the first request after a recheck is served by the first key that comes back, without waiting on the probe of another key that hangs; the caller's abort signal ends the wait at once, and the request reports the abort (`REQUEST_ABORTED`, or a stream's abort chunk) on each of the five providers. The signal also rides on each attempt, so an abort ends a request already sent, waiting for its answer or its headers or with its body stalled, and no attempt is sent once it has fired; the abort marks no key and starts no retry, including one that lands while the provider reads an error answer's body (OpenRouter and Requesty end that read at the abort and report it, without classifying the answer). An `ALL_KEYS_FAILED` whose `retryAfterMs` is 0 means a probe is due or running: the provider health breaker does not count it, so the call that half-closes the breaker at the keys' recheck cannot re-open it for another window; once the probe fails, the next recheck is later and the next `ALL_KEYS_FAILED` opens the breaker as before.

**Persisted state.** With a `store` and an `id`, the pool saves each key's standing (status, kind, failures, timestamps; the key itself only as a 12-hex-character fingerprint and a label made of its index and its last four characters) a quarter of a second after it changes, and loads it in `initialize()` before the first request, so a restart does not send a revoked or unpaid key again. A result recorded before the load lands (a request served while a second `initialize()` waits on a cold database) is kept: a row replaces a key's state only when the key has no result yet in this process, or when the row's latest result (its last success or failure, by the time its request started) is later than the latest result recorded here. Both are ordered by their requests' start times, as the pool orders its own results, so a row another instance wrote while a request was in flight, about a request that started earlier, does not undo what the later request found. A row of another version, or one whose state does not parse, is skipped with one warning. `SqlKeyPoolStateStore` in [`KeyPoolStateStore.ts`](https://github.com/framerslab/agentos/blob/master/src/core/providers/KeyPoolStateStore.ts) keeps it in one table (`<prefix>_key_pool_state`, DDL from `keyPoolStateDdl(prefix)`) through a `@framers/sql-storage-adapter` adapter, so the same code runs on SQLite, Postgres and the browser; `InMemoryKeyPoolStateStore` serves tests. A store that fails leaves a fresh state and logs one warning a minute; a load that does not answer within `loadTimeoutMs` (10 seconds) leaves a fresh state too and logs one warning, and rows that arrive after it are ignored. `flush()` writes the pending changes at once and waits for them, at most `storeTimeoutMs` (5 seconds), with one warning when the store does not answer. Both deadlines keep the process alive while they run, so a short-lived host that awaits them reaches the deadline and its warning even when the store holds no connection of its own; the providers' `shutdown()` calls it through `close()`, so a host that shuts its providers down keeps the keys' standing and a connection that never answers cannot hold the shutdown.

```ts
import { createDatabase } from '@framers/sql-storage-adapter';
import { AnthropicProvider, SqlKeyPoolStateStore } from '@framers/agentos';

const db = await createDatabase({ file: './agentos.sqlite' });
// The store creates its table on first use; pass `ensureSchema: false` and run
// `keyPoolStateDdl('agentos')` in the host's migrations to own the schema.
const store = new SqlKeyPoolStateStore({ db, tablePrefix: 'agentos' });
const provider = new AnthropicProvider();
await provider.initialize({
  apiKey: process.env.ANTHROPIC_API_KEY!,
  keyPool: { strategy: 'ordered', store, id: 'anthropic:main' },
});
```

**Logging.** The pool writes one line per state transition through the library's `key-pool` logger, never a key: `key_pool.key_failed` (with the kind, the HTTP status, the rest or the next probe time), `key_pool.all_keys_failed` (once, when the last usable key of a pool of several goes out; a single-key pool writes none), `key_pool.key_recovered` (by a success or by a probe), `key_pool.probe_failed`, `key_pool.state_saved`, `key_pool.state_loaded` and `key_pool.store_failed`; the registry writes `key_pool.registry_config_ignored` (below). A repeat of the same event for the same key without a transition is written once per cooldown.

**Pool sharing.** Providers constructed directly with an `apiKey` build their own pool. The environment voice factory and `SpeechRuntime` use the registry to share a Deepgram pool across TTS and STT for the same `DEEPGRAM_API_KEY` string. A failure observed in either provider changes which keys both can draw. `getKeyPool()` in `ApiKeyPoolRegistry.ts` keys the shared pool by environment variable and key string. The first call supplies its configuration. A later configuration object is ignored and logged once per variable as `key_pool.registry_config_ignored`. The registry releases an entry when its pool is no longer reachable by any provider or caller.

**Health checks.** `checkHealth()` on the OpenAI, Anthropic, Gemini, OpenRouter and Requesty providers sends a key drawn from the pool, as a request does, and reports unhealthy without a request when every key is out. Groq, Mistral, Together, xAI, Venice, bf16, LiteLLM, Opper and Voight pass their health check to an `OpenAIProvider`, so theirs draws from that instance's pool. An `OpenAIProvider` set up with an OAuth flow sends the flow's token, as its requests do. Only `OpenAIProvider` and `RequestyProvider` read a per-request `apiKeyOverride`; `AnthropicProvider`, `GeminiProvider` and `OpenRouterProvider` send a pool key whatever the option says, as they did before the pool. OpenAI never marks or hops an override (even one equal to a pool key) or an OAuth token: those are the caller's choice. Requesty never hops an override either, but marks one that is also a pool key, since the key itself answered as bad.

## Probing One Key

`probeProviderKey()` sends one key the billing probe above, the smallest billable request, and says what the answer shows, so a health check can watch each key of a list without writing its own request or its own reading of each vendor's errors:

```ts
import { probeProviderKey } from '@framers/agentos';

const keys = process.env.ANTHROPIC_API_KEY!.split(',').map((key) => key.trim()).filter(Boolean);
const readings = await Promise.all(keys.map((apiKey) => probeProviderKey({ provider: 'anthropic', apiKey })));
for (const { fingerprint, state, detail } of readings) console.log(fingerprint, state, detail);
```

| State | The answer, as `classifyKeyFailure()` reads it |
|---|---|
| `ok` | 2xx |
| `exhausted` | `billing`: no credit left, or a spend limit reached |
| `invalid` | `auth`: a bad, revoked or expired key |
| `throttled` | `quota`: a rate limit; `retryAfterMs` carries the Retry-After when the answer sent one |
| `unknown` | anything else (a 5xx, Anthropic's 529, a 403 or 404 for a model the key may not use), no answer within `timeoutMs` (10 seconds), a failed connection, the caller's `signal` (either of these two also when it ends the read of an error body or of a models list, which is then not read by its status), or a models list with no model to send to |

It probes every LLM provider that takes an API key (`PROBEABLE_KEY_PROVIDERS`): `anthropic`, `openai`, `gemini`, `openrouter` and `requesty` with their own probes, and `groq`, `together`, `mistral`, `xai`, `venice`, `bf16`, `minimax`, `opper`, `voight` and `litellm` with the OpenAI-compatible client's probe, which their pools send too. It sends the billable request to the model the pool's billing probe uses unless `model` names one (for Groq, Together, Mistral, xAI, Venice, bf16, MiniMax, Opper and Voight their default text model, for LiteLLM the first chat model the proxy lists, a GPT model, `openai/gpt-4o-mini` included, before any other; the catalog read and the probe share one timeout), at the provider's own endpoint unless `baseUrl` names another (for LiteLLM, the proxy's default address `http://localhost:4000/v1`, so name the proxy you run). It reads no key from the environment and builds no pool, so the key is the only credential sent; the one variable that changes what it sends is `AGENTOS_OPERATION_ID_HEADER`, which names the header an Anthropic, OpenAI, OpenRouter or OpenAI-compatible probe's requests carry an operation id in ([Operation id across retries](./features/LLM_PROVIDERS.md#operation-id-across-retries)). The result's `detail` is one line for a person (`no credit or a spend limit reached (HTTP 400): Your credit balance is too low ...`), with the key replaced by `[key]` wherever the vendor's message holds it (before the message is cut to 300 characters, so a cut never leaves part of the key; when the connection fails, fetch's error, which names a URL it refuses and quotes a header value it refuses, has the key and the base URL's `user:password@` replaced by `[redacted]`), and `fingerprint` names the key by `keyFingerprint()`. A provider it has no probe for, an empty key, a comma-separated list (probe each key on its own), a `timeoutMs` that is not a positive finite number an `AGENTOS_OPERATION_ID_HEADER` those providers refuse as a header name and an Opper `baseUrl` that is neither https nor on this machine are refused before any request.

Each of the five providers exposes the probe it runs as `probeApiKey(apiKey, { kind, baseURL, model, timeoutMs, signal })`, which works before `initialize()` and answers the verdict (`ok`, a failure kind or `unknown`) with the HTTP status, the vendor's message, the model and the Retry-After (`KeyProbeAnswer`), and cancels a passing answer's body unread so no connection stays held; a `timeoutMs` past 2147483647, the longest timer Node keeps, is cut to it (`MAX_KEY_PROBE_TIMEOUT_MS`), as `probeProviderKey()` cuts it; the pool's probe of a failed key is that method's verdict. On Anthropic, OpenAI and OpenRouter it rejects with a `RangeError`, before any request, when the operation id header's name is refused: the name is the host's error, not the key's, and the pool reads a probe that rejects as `unknown`. `kind: 'billing'` sends the billable request, any other kind the authenticated read. On OpenAI, a named model that is Responses-only (the `-pro` and `codex` models, which have no Chat Completions route) is sent `POST /responses` with `max_output_tokens: 16` instead.

## Products That Call `generateText()`

`generateText()`, `streamText()` and the completion gateway build their providers through `createProviderManager()` from the key in the environment (`ANTHROPIC_API_KEY` and the rest). Their pools take the strategy from the environment variables above, and a host that wants the keys' standing kept across restarts sets the defaults once at boot, before the first call; Groq, Mistral, Together, xAI, Venice, bf16, Opper, Voight and MiniMax hand the defaults and the pool id (`groq:GROQ_API_KEY` and the rest) to the `OpenAIProvider` pool that sends their keys:

```ts
import { createDatabase } from '@framers/sql-storage-adapter';
import { setKeyPoolDefaults, SqlKeyPoolStateStore } from '@framers/agentos';

const db = await createDatabase({ file: './agentos.sqlite' });
setKeyPoolDefaults({ strategy: 'ordered', store: new SqlKeyPoolStateStore({ db, tablePrefix: 'agentos' }) });
```

A key read from the environment names its pool `<provider>:<ENV_VAR>` (`anthropic:ANTHROPIC_API_KEY`), the id the store keeps its rows under; a key passed as an override or set with `setDefaultProvider()` names no pool, so the store does not apply to it. `createProviderManager()` caches one manager per provider, key, base URL, pool id and version of the defaults, so one key string from the environment and from an override builds two managers, and a call after `setKeyPoolDefaults()` builds a new manager with the new defaults; set them at boot so every pool shares the store from the first call. A short-lived host (a CLI, a job) calls `shutdownProviderManagers()` before it exits: it shuts down every cached manager, whose pools write their pending state at once, so the last quarter second of key state is not lost to the save debounce; a call that builds a manager while it runs waits for it, so the new pools load what the old ones wrote. The module is also importable as `@framers/agentos/api/keyPoolDefaults`.

## Several Subscriptions, One Product

The case the pool is built for: an organization holds several Claude Max subscriptions, each with its own Console organization and monthly API credits, plus one paid organization. The product gets every credited key first and the paid key last, in order, so the credits are spent before a dollar is billed, and an exhausted key (Anthropic answers HTTP 400 "Your credit balance is too low") drops out until its probe passes:

```bash
ANTHROPIC_API_KEY=sk-ant-max-1,sk-ant-max-2,sk-ant-max-3,sk-ant-paid
AGENTOS_KEY_POOL_STRATEGY_ANTHROPIC=ordered
```

The variable names Anthropic alone, so a product that also holds a list of OpenAI or Gemini keys for load spreading keeps them round-robin; `AGENTOS_KEY_POOL_STRATEGY=ordered` orders every provider's keys. Groq, Mistral, Together, xAI, Venice, bf16, Opper, Voight, LiteLLM and MiniMax read their own variable (`AGENTOS_KEY_POOL_STRATEGY_GROQ`, `AGENTOS_KEY_POOL_STRATEGY_VENICE`, and the rest), so ordering OpenAI's keys leaves theirs as they were.

## Supported Providers

- **LLM:** OpenAI, Anthropic, Gemini, OpenRouter and Requesty; Groq, Mistral, Together, xAI, Venice, bf16, Opper, Voight and LiteLLM, each of which sends its requests through an `OpenAIProvider` instance and draws its key from that instance's pool, built with the provider's own pool options, pool id and strategy variable (LiteLLM's model listing is a catalog read outside the pool: it sends the configured keys one at a time, in the order given, whatever their standing in the pool or its strategy, and lists with the first key that returns a catalog; a key the pool took out can still list models, while completions and streams draw from the pool, which sends no key out for `auth` or `billing` until a probe passes and, when every key is resting from a throttle, sends the one whose rest ends soonest); MiniMax text, whose provider extends `OpenAIProvider` and builds that pool with its own strategy variable
- **Speech TTS:** ElevenLabs, OpenAI TTS, Deepgram, MiniMax
- **Speech STT:** OpenAI Whisper, Deepgram, AssemblyAI
- **Voice Pipeline:** OpenAI batch TTS, Whisper batch STT, Realtime TTS and Realtime transcription STT, ElevenLabs batch and streaming TTS and streaming STT, Cartesia batch and streaming TTS, Hume batch and streaming TTS, Deepgram Aura batch and streaming TTS, Deepgram streaming STT and Deepgram pre-recorded batch STT
- **Embeddings and translation:** OpenAI; `embedText()` on Opper too, which sends each request one key of a comma-separated `OPPER_API_KEY` and reads `AGENTOS_KEY_POOL_STRATEGY_OPPER` first
- **Image:** OpenAI, Stability, Flux, Fal, Replicate, OpenRouter
- **Video:** Fal, Replicate, Runway, Gemini
- **Audio:** ElevenLabs SFX, Suno, Udio, Stable Audio, Fal, Replicate
- **Segmentation:** Replicate
- **Web Search:** Serper, Tavily, Brave, Firecrawl, SearchApi

A provider that is not on this list sends the key it is configured with as given, so give it a single key. That covers Azure Speech (TTS and STT), DeepL translation, the MiniMax image provider and the Cohere reranker, among others.

## Implementation

The key pool is implemented in [`src/core/providers/`](https://github.com/framerslab/agentos/tree/master/src/core/providers):

- `ApiKeyPool.ts`: the strategies, `markFailed()` / `markSuccess()`, the probes and rechecks, the persisted state and the log lines; `keyPoolStrategyFromEnv()` reads `AGENTOS_KEY_POOL_STRATEGY`
- `OpenAIKeyPool.ts`: key selection and request failover for direct OpenAI HTTP and Realtime clients
- `KeyPoolStateStore.ts`: `KeyState`, `KeyPoolStateStore`, `InMemoryKeyPoolStateStore`, `SqlKeyPoolStateStore` and the table's DDL
- `quotaErrors.ts`: `classifyKeyFailure()` (the kinds above), `retryAfterMs()` (a Retry-After header as bounded milliseconds), `isQuotaError()` (the broad rotation test), and `QUOTA_STATUS_CODES`, `QUOTA_BODY_SIGNALS` and `hasQuotaBodySignal()`, the statuses and body signals that test reads, which the voice pipeline's `VoicePipelineError.classifyError()` reads too, to class a failure as `quota`
- `keyProbe.ts`: what one probe found (`KeyProbeAnswer`), read from its answer; `probeProviderKey()` in [`src/api/probeProviderKey.ts`](https://github.com/framerslab/agentos/blob/master/src/api/probeProviderKey.ts) turns it into a key's state
- `ApiKeyPoolRegistry.ts`: shared pools by environment variable and key string (`getKeyPool()`), used by the Deepgram environment constructors

The web-search providers settle each answer through [`searchKeyFailure.ts`](https://github.com/framerslab/agentos/blob/master/src/cognition/web-search/providers/searchKeyFailure.ts): the draw, the mark and the error a search throws.

The OpenAI HTTP and Realtime clients given two or more keys record failures through `markFailed()`, as the LLM, Deepgram and web-search providers do; a client given one key sends it as given and records nothing, so a refusal on it logs no `key_pool.key_failed` line. The `key_pool.key_failed` log includes the pool's provider id and the key fingerprint. The first version's `markExhausted()` and `isQuotaError()` keep their behaviour, and the other speech, image, video and audio providers keep rotating through them alone, for quota-only cooldowns: their pools never hand out an empty key, since only `markFailed()` takes a key out. A web-search search that used to resolve to an empty list on a rejected key or a spent plan now throws, naming the status; `WebSearchService` settles each provider on its own, so the other providers' results still come back, and writes a `web_search.provider_failed` warn line naming the provider, the error's kind and the status ([Lexical and Hybrid Search](./text/LEXICAL_AND_HYBRID_SEARCH.md)). What a caller of the first version sees differently, for the record: a 401, 402 or credit-balance 400 on one key of several moves the request to the next key instead of failing it; a 429 on one key of several moves at once and rests the key for its Retry-After (else the cooldown) instead of always the cooldown; `AGENTOS_KEY_POOL_STRATEGY` and the per-provider variables change the strategy of a pool whose config names none; once every key is out an LLM provider's error code is `ALL_KEYS_FAILED` where `API_CLIENT_ERROR`, `RATE_LIMIT_EXCEEDED` or `API_REQUEST_FAILED` came before, while a direct OpenAI client (embeddings, images, speech, Realtime) returns the last key's own refusal, and a request it starts with every key already out throws a plain `Error`, `OpenAI key pool exhausted (HTTP <status>)`, with no code; a key list given as an array is trimmed and deduplicated as a string list always was; and the LLM providers probe their failed keys on a timer.
