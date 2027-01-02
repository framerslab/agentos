# Structured Output API — generateObject, streamObject & embedText

Three functions exported from `@framers/agentos` turn a model call into data:

| Function | Returns |
|-----|---------|
| [`generateObject()`](https://github.com/framerslab/agentos/blob/master/src/api/generateObject.ts) | A value checked against Zod 4 or a JSON Schema, with retries on errors |
| [`streamObject()`](https://github.com/framerslab/agentos/blob/master/src/api/streamObject.ts) | Unchecked partial values and a checked final value. Zod also supports streaming individual array elements |
| [`embedText()`](https://github.com/framerslab/agentos/blob/master/src/api/embedText.ts) | One embedding vector per input text |

For a schema inside a session, see [structured replies](../features/STRUCTURED_REPLY.md).

---

## generateObject()

Pass a [stored JSON Schema](#stored-json-schema) or build a schema with Zod 4 for an inferred result type. If a shared package still exports a Zod 3 schema, rebuild it with Zod 4 in that package. `generateObject()` raises a `TypeError` before contacting the provider when it encounters a Zod 3 schema.

```typescript
import { generateObject } from '@framers/agentos';
import { z } from 'zod';

const ReviewSchema = z.object({
  summary: z.string().max(200),
  sentiment: z.enum(['positive', 'neutral', 'negative']),
  score: z.number().int().min(1).max(5),
  keywords: z.array(z.string()).min(1).max(10),
  recommendation: z.boolean(),
});

const result = await generateObject({
  provider: 'openai',
  schema: ReviewSchema,
  schemaName: 'Review',
  prompt: 'Analyze this review: "Great product! Fast shipping, exactly as described. Would buy again."',
});

result.object;       // typed as z.infer<typeof ReviewSchema>
result.text;         // the raw reply that validated
result.usage;        // { promptTokens, completionTokens, totalTokens, costUSD?, cacheReadTokens?, cacheCreationTokens? }, summed over every attempt
result.provider;     // 'openai'
result.model;        // 'gpt-6.3-astra', the provider's default text model
result.finishReason; // of the attempt that validated
result.fallback;     // { fired, finalProvider, finalModel, hops }
```

### Stored JSON Schema

An application can load a schema from a file or database. The returned value has passed that schema. TypeScript sees `unknown`, so narrow the fields you use. Declare the schema as `JsonSchemaObject`: one typed `any`, as `JSON.parse()` gives it, makes the object `any` too.

```typescript
import { readFile } from 'node:fs/promises';
import { generateObject, type JsonSchemaObject } from '@framers/agentos';

const storedSchema: JsonSchemaObject = JSON.parse(await readFile('review.schema.json', 'utf8'));
const { object } = await generateObject({
  provider: 'openai',
  schema: storedSchema,
  prompt: 'Summarize this review in one sentence. The package arrived a day early.',
});

if (object && typeof object === 'object' && 'summary' in object && typeof object.summary === 'string') {
  console.log(object.summary);
}
```

Both functions check it as a [structured reply](../features/STRUCTURED_REPLY.md#json-schema-dialects) is checked: draft-07, or 2020-12 when `$schema` is `https://json-schema.org/draft/2020-12/schema`, as in the output of `z.toJSONSchema()`. A schema that does not compile throws a `TypeError` before anything is sent: another dialect, a malformed schema, a reference that leads nowhere, `$async`, or a keyword that would not be checked (`prefixItems` and `dependentRequired` need 2020-12).

The model reads the schema in the system prompt, with JSON mode on [the providers that have one](../features/LLM_PROVIDERS.md#tool-calling-support); each fallback decides that anew. A stored schema is never sent as a strict `json_schema` or as a forced tool. JSON mode answers with an object, so a list is asked for as `{"items": [...]}`, and anything else that need not be an object as `{"value": ...}`; `object` is the list or the value itself, checked against the schema as you gave it, and `text` is what the model wrote. `generateObject()` sizes the output budget from the schema (its fields, lists, maps, string lengths and references) unless `maxTokens` sets it; `streamObject()` sets none.

`generateObject()` rejects repeated keys and sends the validation problems back to the model for correction. It keeps explicit nulls, enum spelling and string-encoded containers as written. A field that allows omission still needs to allow `null` explicitly to accept it. After the last failed check, `ObjectGenerationError.issues` lists the problems. Usage includes every attempt.

### What a Zod call does

1. The Zod schema is converted to JSON Schema ([`lowerZodToJsonSchema`](https://github.com/framerslab/agentos/blob/master/src/orchestration/compiler/SchemaLowering.ts)), which handles strings, numbers, booleans, null, objects, arrays, enums, literals, records, tuples, unions and discriminated unions, and the optional, default and nullable wrappers. Any other Zod type, `z.lazy()` included, becomes `{}`, an untyped field. The text of `.describe()` is not carried over.
2. The JSON Schema goes into the system prompt after `system`, with an instruction to answer with JSON only, the `schemaName` and the `schemaDescription`. The prompt's copy keeps the size checks (`.min()`, `.max()`, `.length()`), which the provider payload leaves out.
3. The provider gets its own structured-output format: strict `json_schema` on OpenAI and OpenRouter when the schema fits OpenAI's strict rules (JSON-object mode otherwise); `responseSchema` on Gemini; nothing on the other providers ([Tool Calling Support](../features/LLM_PROVIDERS.md#tool-calling-support)); and on Anthropic one of three routes, picked for the model and the schema: the native JSON output format (`output_config.format`) on a model that has it when the schema fits the format's limits; a forced tool call whose input is the schema, without `strict`, for a schema the format cannot carry (a `z.record()`, more than 16 union-typed properties) on a model that accepts a forced tool choice, Claude Sonnet 4.6 among them, and for every schema on Claude Opus 4 and Sonnet 4; and the schema in the system prompt alone on a model that refuses a forced tool choice (Claude Opus 5.5, Sonnet 5.5, Fable, Mythos 5.1) when the format cannot carry the schema, and wherever a `thinking` budget would clamp the forced tool to `auto` or a passthrough `customModelParams.tool_choice` of `auto`, `none` or another tool's name lets the model skip the schema tool (`any` keeps the forced tool). On the forced route the call's input is the reply's text, and the call is never run as a tool. A fallback provider gets the format for its own provider. OpenAI's strict mode takes no optional property, so the strict `json_schema` lists every property as required and makes each one the Zod schema leaves optional (`.optional()`, `.default()`) accept `null`; the model writes `null` for one it leaves out. OpenRouter sends a Claude model's (`anthropic/...`) strict schema on to Anthropic's JSON output format, which refuses a schema with more than 16 union-typed properties (each nullable one counts) or more than 24 optional ones, so such a schema on a Claude model goes to OpenRouter in JSON-object mode instead. Anthropic's format also refuses a schema whose compiled grammar is too large (HTTP 400, "The compiled grammar is too large"), which no count of the schema predicts: the provider, Anthropic or OpenRouter on a Claude model, sends the request once more without the format (Anthropic: the schema in the system prompt; OpenRouter: JSON-object mode), remembers the refusal for the process by model and schema so later calls skip the refused round trip, and writes one `llm.schema_format_refused` log line. The caller's schema validates the reply as on any prompt route.
4. A top-level `z.array()` schema is sent as an object with the array under `items` (named `<schemaName>Envelope`), since OpenAI's JSON modes take only objects, and the array is returned unwrapped.
5. Without `maxTokens`, the output budget is estimated from the schema's size.
6. The reply is parsed as JSON: the whole text, then a fenced code block, then the text from the first `{` to the last `}`. When validation finds an array or object that came back as a quoted JSON string, that string is parsed in place once, and the value is validated against the Zod schema. Before validation, a `null` for a property the schema takes as absent and refuses as `null` (an optional or default field without `.nullable()`) is dropped, so a strict reply's `null` reads as the field left out; a `.nullable()` field keeps its `null`. `session.send` (on both runtimes) and the GMI's structured turn drop those nulls too; `session.send` parses the reply text as JSON as it stands, with no fenced-block extraction or container repair.

When the reply does not parse or does not validate, the reply (shortened) and a correction are added to the conversation and the call runs again, up to `maxRetries` more times (default 2, so three attempts in all). A reply that is not JSON gets the parse error; a reply that does not validate gets the Zod issues (the first ones, with the count of the rest), and a field where an array or object was expected is named with a note to write it as inline JSON; a reply cut off at the token limit (`finishReason: 'length'`; on Anthropic's forced route the cut call's raw input is the reply's text, empty when none of it arrived) is told so and the next attempt gets a budget 1.5 times larger, up to 64,000 tokens. A reply cut off at the limit that parses and validates is returned, its `finishReason` saying `length`. When the last attempt fails, `generateObject()` throws [`ObjectGenerationError`](#errors).

### Options

| Option | Description |
|---|---|
| `schema` | A Zod 4 schema or a JSON Schema object (required) |
| `prompt`, `messages` | The user prompt, and earlier turns to send before it |
| `provider`, `model` | As on `generateText()`; with neither, the global default or the environment picks them |
| `system` | A string, or `SystemContentBlock[]` whose `cacheBreakpoint` flags are kept; the schema instructions come after it |
| `schemaName`, `schemaDescription` | Written into the system prompt |
| `temperature`, `maxTokens` | Passed to the model call; `maxTokens` replaces the estimate |
| `maxRetries` | Retries after a reply that does not parse or validate (default 2) |
| `apiKey`, `baseUrl` | Override the key and the endpoint |
| `fallbackProviders`, `onFallback` | The provider fallback chain, as on `generateText()` ([Fallback Behavior](../features/LLM_PROVIDERS.md#fallback-behavior)); `[]` turns it off |
| `policyTier` | `'safe'`, `'standard'`, `'mature'` or `'private-adult'`; mature tiers fall back to the tier's uncensored models on a refusal ([Uncensored Content](../features/UNCENSORED_CONTENT.md)) |
| `requestTimeout` | Per-call request timeout in milliseconds |
| `maxAttempts`, `onAttempt` | The most requests each generation's call sends, a first and its retries together (the provider's configured count when left out), and a callback that reports each request sent with its number, its HTTP status or `null` when none came, and whether it succeeded ([Attempts](../getting-started/HIGH_LEVEL_API.md#attempts)) |
| `abortSignal` | Ends the call when it aborts: the request in flight is cancelled, no further attempt or fallback hop starts, and the call rejects with the signal's reason ([Cancellation](../getting-started/HIGH_LEVEL_API.md#cancellation)) |
| `effort`, `thinking` | Reasoning depth and the thinking switch, passed to the provider; thinking tokens count toward `maxTokens` |
| `cache`, `schemaCacheTtl` | Prompt caching: `cache: false` marks nothing, `cache: { tail: false }` keeps the system and schema markers and puts none on the messages, and `schemaCacheTtl: '1h'` gives the schema block a one-hour cache marker ([Prompt Caching](../features/PROMPT_CACHING.md#per-call-controls)) |
| `sessionId` | Sent to OpenRouter as `session_id` for sticky routing; other providers ignore it |
| `serviceTier` | OpenAI's service tier (`'auto'`, `'default'`, `'flex'` or `'priority'`), sent as `service_tier` on every attempt; other providers ignore it ([OpenAI typed cache options](../features/PROMPT_CACHING.md#openai-typed-cache-options)) |
| `store` | Whether OpenAI keeps the output, sent as `store` on every attempt, on Chat Completions and Responses alike; left out, a chat completion sends no `store` key and a Responses request sends `store: false` ([OpenAI response storage](../getting-started/HIGH_LEVEL_API.md#openai-response-storage)) |
| `customModelParams` | Provider-specific request fields spread onto every attempt's request body, as on `generateText()`; a fallback leg gets them minus the fields only another vendor accepts ([Fallback Behavior](../features/LLM_PROVIDERS.md#fallback-behavior)) |
| `source` | A label passed to the usage observer |
| `accountIdOf` | Names the account on the usage observer's events when `budget` names none ([The usage observer](../observability/OBSERVABILITY.md#the-usage-observer)); `streamObject()` takes it too |
| `budget` | A `SpendBudget`, or its settings: each attempt's provider call is checked against what is left before it is made and recorded after it, and a refused attempt ends the call ([A spend budget for a run of calls](../safety/COST_OPTIMIZATION.md#a-spend-budget-for-a-run-of-calls)) |
| `usageLedger` | Usage ledger options, passed to `generateText()` on every attempt |

---

## streamObject()

With a [stored JSON Schema](#stored-json-schema), read `partialObjectStream` to the end before awaiting `object`. Both partials and the final result have type `unknown`. Partials are previews, of an object or a list; a single value comes with `object` alone. Only the finished value is checked, once. A cut stream or failed check rejects `object` without a repair request. Supplying `elements` with a stored schema throws a `TypeError` before the request.

With Zod, the stream also supports [elements of an array field](#elements-of-an-array-field).

```typescript
import { streamObject } from '@framers/agentos';
import { z } from 'zod';

const ArticleSchema = z.object({
  title: z.string(),
  sections: z.array(z.object({ heading: z.string(), body: z.string() })),
  tags: z.array(z.string()),
});

const { partialObjectStream, object, text, usage } = streamObject({
  provider: 'openai',
  schema: ArticleSchema,
  prompt: 'Write a short article about TypeScript generics',
});

for await (const partial of partialObjectStream) {
  // DeepPartial<z.infer<typeof ArticleSchema>>: any field may be missing
  console.log(partial.title ?? '(generating...)', partial.sections?.length ?? 0);
}

const article = await object; // validated against ArticleSchema
console.log(await usage);
```

- The model call starts when `partialObjectStream` or `elementStream` is first read, and `object`, `text`, `usage`, `reportedUsage` and `skipped` settle after the stream ends. A caller that reads neither waits on them forever. The two iterables can be read together, and the stream moves as fast as its readers read it. When every iterable that was read stops before the end (a `break` out of its loop), the request is closed: `object` rejects with `ObjectGenerationError` (`Stream interrupted: ...`), `text` resolves to the text that arrived, and `reportedUsage` to `undefined`. When `abortSignal` aborted before the stop, `object` rejects with the signal's reason instead.
- After each text chunk, the text so far is parsed with the open strings, arrays and objects closed, and an object is yielded when it differs from the last one yielded. The partial values are not validated: a field can hold a string that is still being written. A reader of `partialObjectStream` that starts after `elementStream` began the stream receives the latest partial object first.
- When the stream ends, the whole text is parsed (as in `generateObject()`: whole text, fenced block, first `{` to last `}`) and validated. `object` rejects with `ObjectGenerationError` when the text does not parse or does not validate; there is no retry, and `maxRetries` is accepted and not read. A rejection of `object` that nothing awaits is not reported as an unhandled rejection.
- `streamObject()` reads the `fullStream` of `streamText()`, so a failed stream ends at its `error` part: `partialObjectStream` ends without throwing, `elementStream` throws the stream's error, and `object` rejects with `ObjectGenerationError` (`Stream interrupted: <message>`, the provider's message). When `abortSignal` aborts, the provider's stream stops, both iterations end, and `object` rejects with the signal's reason.
- `usage` resolves to the token usage `streamText()` summed, in which usage the provider never reported counts as zero. `reportedUsage` resolves to that usage when the stream ended on its own and the provider reported usage, a report of zero tokens included, and to `undefined` when the stream failed, was aborted or was not read to its end, or no usage was reported, so a cut stream never reads as costing nothing.
- The schema goes in the system prompt. A stored JSON Schema also enables JSON mode where available. With Zod the stream uses the prompt alone. Its options are `schema`, `schemaName` and `schemaDescription` (written into the system prompt), `elements` (below), `maxRetries` (not read), and `provider`, `model`, `prompt`, `messages`, `system` (a string), `temperature`, `maxTokens`, `effort`, `thinking`, `apiKey`, `baseUrl`, `abortSignal`, `requestTimeout` (the per-call request timeout in milliseconds), `maxAttempts`, `onAttempt`, `serviceTier` (OpenAI's `service_tier`), `customModelParams` (provider-specific request fields) and `accountIdOf` (names the account on the usage observer's events), which go to `streamText()` ([Attempts](../getting-started/HIGH_LEVEL_API.md#attempts)). It takes no fallback, policy-tier or cache option, so `streamText()` runs its default fallback chain (built from the keys in the environment) when the first provider fails with a retryable error before any text arrives.

### Elements of an array field

With `elements` naming one array field of the Zod schema, `elementStream` yields each element of that array as soon as it is complete, so a caller can use the first item of an answer while the rest is still streaming:

```typescript
import { streamObject } from '@framers/agentos';
import { z } from 'zod';

const AnswerSchema = z.object({
  sentences: z.array(z.object({ text: z.string().min(1), passage: z.number().int().min(1) })),
});

const { elementStream, skipped, reportedUsage } = streamObject({
  provider: 'openai',
  schema: AnswerSchema,
  elements: 'sentences',
  prompt: 'Answer from the passages, one sentence per claim, citing the passage number.',
});

for await (const sentence of elementStream) {
  // { text: string; passage: number }, validated against the element schema
  console.log(sentence.passage, sentence.text);
}

console.log(await skipped, await reportedUsage);
```

- An element is complete once the next element begins, and the last one once the array's closing bracket arrives, while any field the schema puts after the array is still streaming, or at the latest when the stream ends with text that parses. A reply cut off at the token limit never yields its unfinished last element.
- When the stream ends with text that does not parse, such as a reply cut off at the token limit, `elementStream` throws the `ObjectGenerationError` that `object` rejects with (`Failed to parse streamed JSON: ...`) after the elements completed before the end, so a cut answer never reads as a finished one. An empty reply ends the iteration with nothing yielded, and `object` rejects.
- Each element is parsed by the array's element schema and yielded as the value the schema parses it to. An element that fails the schema is skipped, and `skipped` resolves to the number skipped when the stream ends.
- `elements` names a top-level field of the schema that holds an array; an optional, nullable or default array counts, and one behind a transform, a pipe or `z.lazy()` does not. Any other name throws a `TypeError` at the call, before a request is sent.
- When the stream fails, `elementStream` throws the stream's error after the elements completed before it, so a failed answer never reads as a finished one. A reader of `elementStream` that starts after every iterable that was read stopped before the end throws `ObjectGenerationError` (`Stream interrupted: ...`) after the elements completed before the stop. When `abortSignal` aborts, the iteration ends.
- Without `elements`, `elementStream` yields nothing and `skipped` resolves to 0.

---

## embedText()

```typescript
import { embedText } from '@framers/agentos';

const { embeddings, model, provider, usage } = await embedText({
  provider: 'openai',
  input: ['First document text', 'Second document text'],
});

embeddings.length;    // 2: one number[] per input, in input order
embeddings[0].length; // 1536 for text-embedding-3-small
usage;                // { promptTokens, totalTokens, costUSD? }
```

`input` takes one string or an array, and `embeddings` holds one vector per string either way. The options are `provider`, `model`, `input`, `dimensions`, `maxInputsPerRequest`, `apiKey`, `baseUrl`, `usageLedger`, `budget`, `abortSignal`, `maxAttempts` and `onAttempt`. `onAttempt` reports each request sent to an OpenAI-compatible endpoint, one a batch, as attempt 1 with its HTTP status (`null` when no answer came); a batch is sent once, so `maxAttempts` only refuses a count below 1 ([Attempts](../getting-started/HIGH_LEVEL_API.md#attempts)). When `abortSignal` aborts, the request in flight is cancelled, no later request starts (Gemini sends 100 inputs a request), and the call rejects with the signal's reason; a call whose signal has already aborted sends nothing.

OpenAI-compatible calls send inputs in order in requests of at most 2,048 inputs and 300,000 UTF-8 bytes. Set `maxInputsPerRequest` to an integer from 1 to 2,048 for a smaller batch size. The byte bound conservatively limits total tokens; each input must still fit the model's per-input token limit. An input above the byte bound is rejected. Returned usage sums all requests, and usage from completed requests is recorded even if a later request fails or the call aborts. Native Gemini and Ollama ignore `maxInputsPerRequest`.

| Provider | Default model | Endpoint |
|---|---|---|
| `openai` | `text-embedding-3-small` | `/embeddings` at `https://api.openai.com/v1` or `OPENAI_BASE_URL` |
| `gemini` | `gemini-embedding-2` | Gemini's own embedding API through `GeminiProvider`; a `baseUrl` other than Google's native endpoint uses `/embeddings` |
| `ollama` | `nomic-embed-text` | `/api/embed` at `OLLAMA_BASE_URL` (or `baseUrl`); usage is reported as 0 |
| `openrouter` | None: pass `model` | `/embeddings` at `https://openrouter.ai/api/v1` or `OPENROUTER_BASE_URL` |
| `mistral` | None: pass `model`, such as `mistral-embed` | `/embeddings` at `https://api.mistral.ai/v1` |
| `requesty` | None: pass `model` | `/embeddings` at `https://router.requesty.ai/v1` or `REQUESTY_BASE_URL` |
| `opper` | None: pass `model`, such as `text-embedding-3-small` | `/embeddings` at `https://api.opper.ai/v3/compat` or `OPPER_BASE_URL` |
| `anthropic`, `groq`, `together`, `xai`, `venice`, `bf16`, `minimax`, the image providers and the CLIs | None | None: the call is refused before its key is read, whatever the base URL |
| A provider id agentos does not know | None: pass `model` | `/embeddings` at the call's or the global default's `baseUrl`; the call is refused without one |

- With neither `provider` nor `model`, the global default provider (`setDefaultProvider()`) is used when one is set, with the default's model when that is not a chat model and the provider's default embedding model otherwise; a provider without one throws. Without a global default, the first of OpenAI (`OPENAI_API_KEY`) and Ollama (`OLLAMA_BASE_URL`) found in the environment is used. That holds for a call with no `apiKey` and no `baseUrl`: a call that passes either names its provider, by `provider`, by a model such as `openai:text-embedding-3-small`, or through the global default, and is refused before any request when it names none.
- A provider's key goes only to its own endpoint in the table or to a base URL the caller set: the call's `baseUrl`, the global default's, or the provider's base-URL variable. Each endpoint is the one the provider documents: [OpenAI](https://developers.openai.com/api/reference/resources/embeddings/methods/create), [OpenRouter](https://openrouter.ai/docs/api/api-reference/embeddings/submit-an-embedding-request), [Mistral](https://docs.mistral.ai/api/endpoint/embeddings) and [Requesty](https://docs.requesty.ai/api-reference/endpoint/embeddings-create) (read 2026-10-25), and [Opper](https://api.opper.ai/v3/openapi.yaml) (`createEmbeddings`, read 2026-11-05). An OpenAI-compatible server of your own takes a provider id of your own with `baseUrl` and `apiKey`. A `baseUrl` that is empty or whitespace alone is unset, on the call, in the global default and in the variable alike: the next source applies, with none the provider's own endpoint in the table, and a provider with none (Ollama, a provider id agentos does not know) is refused with no request; no request is built on a relative `/embeddings`.
- [Anthropic offers no embedding model](https://platform.claude.com/docs/en/build-with-claude/embeddings), the API references of [Groq](https://console.groq.com/docs/api-reference) and [xAI](https://docs.x.ai/llms.txt) list no embeddings endpoint, [Together AI serves no embedding model on serverless](https://docs.together.ai/docs/serverless-models) and [MiniMax's API reference](https://platform.minimax.io/docs/api-reference) names none (read 2026-10-25). agentos has no embeddings for `venice`, `bf16`, `stability`, `replicate`, `fal`, `bfl`, `stable-diffusion-local`, `claude-code-cli` or `gemini-cli` either. A call to any of them rejects with an error that says why and names the providers that embed, and no request is sent; an Anthropic call is not sent on to OpenRouter.
- `dimensions` is sent as the `dimensions` field on `/embeddings`, to Mistral as `output_dimension` (the field [Mistral's embeddings](https://docs.mistral.ai/api/endpoint/embeddings) take) and to Gemini as `outputDimensionality`; Ollama does not receive it. Vectors are returned as the provider sends them, with no normalisation.

### Storing the vectors

```typescript
import { embedText } from '@framers/agentos';
import { InMemoryVectorStore } from '@framers/agentos/cognition/rag';

const docs = ['Document 1 text...', 'Document 2 text...', 'Document 3 text...'];
const { embeddings } = await embedText({ provider: 'openai', input: docs });

const store = new InMemoryVectorStore();
await store.initialize({ id: 'docs-store', type: 'in_memory' });
await store.createCollection('docs', embeddings[0].length);
await store.upsert('docs', docs.map((text, i) => ({
  id: `doc-${i}`,
  embedding: embeddings[i],
  textContent: text,
})));

const { embeddings: [queryVector] } = await embedText({ provider: 'openai', input: 'What is the main topic?' });
const { documents } = await store.query('docs', queryVector, { topK: 3, includeTextContent: true });
// [{ id, similarityScore, textContent }, ...], highest cosine similarity first
```

---

## Schemas

Unions, discriminated unions, nested objects and arrays convert to JSON Schema the model can read:

```typescript
const EventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('meeting'), attendees: z.array(z.string()), duration: z.number() }),
  z.object({ type: z.literal('deadline'), project: z.string(), dueDate: z.string() }),
  z.object({ type: z.literal('reminder'), message: z.string(), priority: z.enum(['low', 'medium', 'high']) }),
]);
```

A union becomes `anyOf` with one entry per variant. A recursive schema built with `z.lazy()` converts to `{}`, so the model sees no structure for it; the reply is still validated against the Zod schema. Field descriptions written with `.describe()` do not reach the model: put guidance for a field in `schemaDescription`, `system` or the prompt.

---

## Errors

```typescript
import { generateObject, ObjectGenerationError } from '@framers/agentos';

try {
  await generateObject({ schema: ReviewSchema, prompt: '...', maxRetries: 3 });
} catch (error) {
  if (error instanceof ObjectGenerationError) {
    console.log(error.message);          // names the number of attempts
    console.log(error.rawText);          // the last reply
    console.log(error.issues);           // JSON Schema problems from the last check
    console.log(error.validationErrors); // the ZodError of the last attempt, when it parsed but did not validate
    console.log(error.refusal);          // the model's refusal message, when it refused the request
    console.log(error.usage?.costUSD);   // total reported cost across attempts, when available
  }
}
```

When the model refuses the request with a refusal message (OpenAI's refusal), `generateObject()` makes no repair attempt: it throws `ObjectGenerationError` at once, with the message in `refusal` (the piece that came, when the output cap cut it off). [A refusal from the model](../getting-started/HIGH_LEVEL_API.md#a-refusal-from-the-model) describes the `refusal` field.

Errors created by `generateObject()` include `usage` with the token counts and any reported cost from every reply it received, including an invalid or refused reply. The `usage` field is optional on errors constructed by other callers.

`ObjectGenerationError` is also what `streamObject()`'s `object` rejects with. Provider errors (a missing key, an HTTP failure after the fallback chain) are thrown as they are.

---

## Checking tool arguments

`generateText({ tools })` runs a tool with the arguments the model wrote and does not check them against the tool's `parameters`. Check them at the start of `execute`, so a wrong argument never reaches the operation. What `execute` throws goes back to the model as the tool's error.

```typescript
import { generateText } from '@framers/agentos';
import { z } from 'zod';

const orders = new Map([['123', { state: 'paid' }]]);
const parameters = z.object({ id: z.string().min(1) });
await generateText({
  provider: 'openai',
  prompt: 'Look up order 123.',
  tools: {
    lookupOrder: {
      description: 'Look up an order by ID',
      parameters,
      execute: async (args: unknown) => {
        const { id } = parameters.parse(args);
        return orders.get(id) ?? 'No such order.';
      },
    },
  },
});
```

---

## Moving from StructuredOutputManager

`StructuredOutputManager` was deprecated in 0.27.1 and has been removed, together with the `@framers/agentos/api/structured` entry that exported it.

| Before | Now |
|---|---|
| `generate({ prompt, schema })` | `generateObject({ prompt, schema })`, with the same JSON Schema or a Zod one |
| `generateFunctionCalls({ functions })` | `generateText({ tools })`, with the [arguments checked in each tool](#checking-tool-arguments) |
| `extractEntities({ text, entitySchema })` | `generateObject()` with a schema whose field is a list of the entity |
| `strategy`, `recommendStrategy()` | Nothing to set: the format is chosen for the provider and model |
| `registerSchema()`, `getSchema()` | Keep the schema in a variable of your own |
| `getStatistics()` | `usage` on the result, and on the error |
| `JSONSchema` | `JsonSchemaObject` |
| `StructuredOutputError` | `ObjectGenerationError` |

---

## Related Documentation

- [Structured Reply](../features/STRUCTURED_REPLY.md): schema answers in `agent()` sessions and GMI turns
- [LLM Providers](../features/LLM_PROVIDERS.md): provider configuration, fallback and structured-output support
- [High-Level API](../getting-started/HIGH_LEVEL_API.md): every high-level function
