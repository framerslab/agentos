/**
 * @file generateText-anthropic-wire.integration.test.ts
 * generateText, streamText and generateObject against the real
 * AnthropicProvider, with only fetch stubbed. The stub answers per model, read
 * from each request body, so a fallback hop to a second Claude model gets its
 * own reply. The tests assert on what the public API returns and on the
 * request bodies the provider put on the wire.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

import { buildFallbackChain, generateText, isContentPolicyRefusal, type GenerateTextOptions } from '../../generateText.js';
import { generateObject, ObjectGenerationError } from '../../generateObject.js';
import { streamObject } from '../../streamObject.js';
import { streamText, type StreamPart } from '../../streamText.js';
import { agent } from '../../agent.js';
import { globalLLMProviderHealth } from '../../../core/safety/LLMProviderHealthRegistry.js';
import { SelfEvaluateTool } from '../../../cognition/emergent/SelfEvaluateTool.js';

type Json = Record<string, any>;
type Reply = () => Response;

/** An SSE response carrying `events` in order. */
function sse(events: unknown[]): Response {
  return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

/** The message_start event of a streamed reply from `model`. */
function messageStart(model: string, usage: Json): Json {
  return {
    type: 'message_start',
    message: {
      id: `msg_${model}`, type: 'message', role: 'assistant', content: [], model,
      stop_reason: null, stop_sequence: null, usage: { output_tokens: 1, ...usage },
    },
  };
}

/** A completed text reply from `model`. */
function textTurn(model: string, text: string, usage: Json = { input_tokens: 10 }, outputTokens = 3): Reply {
  return () =>
    sse([
      messageStart(model, usage),
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: outputTokens },
      },
      { type: 'message_stop' },
    ]);
}

/** A forced tool call to `name` with `input` from `model`, as the forced schema tool is answered. */
function toolTurn(model: string, name: string, input: Json): Reply {
  return () =>
    sse([
      messageStart(model, { input_tokens: 10 }),
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name, input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 5 } },
      { type: 'message_stop' },
    ]);
}

/**
 * A forced tool call to `name` whose input arrives as the `partialJson` chunks, as written: the joined chunks need not
 * be what JSON.stringify of the parsed input gives (spacing, a key written twice).
 */
function rawToolTurn(model: string, name: string, partialJson: string[]): Reply {
  return () =>
    sse([
      messageStart(model, { input_tokens: 10 }),
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name, input: {} } },
      ...partialJson.map((chunk) => ({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: chunk } })),
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 5 } },
      { type: 'message_stop' },
    ]);
}

/** A forced tool call to `name` cut off by `max_tokens` while its input was still being written. */
function cutToolTurn(model: string, name: string, partialJson: string): Reply {
  return () =>
    sse([
      messageStart(model, { input_tokens: 10 }),
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name, input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: partialJson } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'max_tokens', stop_sequence: null }, usage: { output_tokens: 16 } },
      { type: 'message_stop' },
    ]);
}

/**
 * A forced tool call to `name` cut off by `max_tokens` before any of its input arrived, in the API's shape for every
 * forced call the limit stops (live-probed 2026-10-19 on claude-sonnet-4-6 at max_tokens 1, 12, 40 and 200, and on
 * claude-haiku-5-5 at 1 and 200): the block starts with input {}, one input_json_delta carries an empty partial_json,
 * no content_block_stop follows, and the turn stops at max_tokens.
 */
function inputlessCutToolTurn(model: string, name: string): Reply {
  return () =>
    sse([
      messageStart(model, { input_tokens: 10 }),
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name, input: {} } },
      { type: 'ping' },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '' } },
      { type: 'message_delta', delta: { stop_reason: 'max_tokens', stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ]);
}

/** A reply cut off by `max_tokens` after writing `text`. */
function truncatedTurn(model: string, text: string): Reply {
  return () =>
    sse([
      messageStart(model, { input_tokens: 10 }),
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'max_tokens', stop_sequence: null }, usage: { output_tokens: 3 } },
      { type: 'message_stop' },
    ]);
}

/**
 * A reply Claude refuses (`stop_reason: 'refusal'`), after writing
 * `partialText` when one is given.
 */
function refusalTurn(model: string, partialText = ''): Reply {
  return () =>
    sse([
      messageStart(model, { input_tokens: 12 }),
      ...(partialText
        ? [
            { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: partialText } },
            { type: 'content_block_stop', index: 0 },
          ]
        : []),
      {
        type: 'message_delta',
        delta: {
          stop_reason: 'refusal',
          stop_sequence: null,
          stop_details: { type: 'refusal', category: 'example_category', explanation: 'Declined.' },
        },
        usage: { output_tokens: 4 },
      },
      { type: 'message_stop' },
    ]);
}

/**
 * Partial text a refusal cuts off. It holds a ReAct-style tool call that the
 * text tool-call parser would pick up if the partial text were kept as a turn.
 */
const PARTIAL_WITH_TOOL_CALL = 'Let me check.\nAction: get_weather\nInput: {"city":"Paris"}';

/** A weather tool whose executions the refusal tests count. */
function weatherTools() {
  const execute = vi.fn(async (args: { city: string }) => ({ city: args.city, temp_c: 18 }));
  return {
    execute,
    tools: {
      get_weather: {
        description: 'Current weather for a city.',
        parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
        execute,
      },
    },
  };
}

/** Awaits `promise` and returns what it rejected with. */
async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected the call to reject');
}

/** Collects every part of a stream (streamText runs only while it is read). */
async function collect(stream: AsyncIterable<StreamPart>): Promise<StreamPart[]> {
  const parts: StreamPart[] = [];
  for await (const part of stream) parts.push(part);
  return parts;
}

/** Routes each POST to the next reply queued for the model its body names. */
function route(replies: Record<string, Reply[]>): void {
  fetchMock.mockImplementation(async (_url: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body)) as Json;
    const next = replies[String(body.model)]?.shift();
    if (!next) throw new Error(`unexpected request for model ${String(body.model)}`);
    return next();
  });
}

/** Parsed body of every request, in call order. */
function postedBodies(): Json[] {
  return fetchMock.mock.calls.map(([, init]) => JSON.parse(String((init as { body?: unknown }).body)) as Json);
}

const savedAnthropicKey = process.env.ANTHROPIC_API_KEY;
const savedOpenRouterKey = process.env.OPENROUTER_API_KEY;

beforeAll(() => {
  // Fallback hops resolve their key from the environment.
  process.env.ANTHROPIC_API_KEY = 'sk-ant-wire-test';
  // Without an Anthropic key the resolver reroutes to OpenRouter; keep it out.
  delete process.env.OPENROUTER_API_KEY;
});

afterAll(() => {
  if (savedAnthropicKey === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = savedAnthropicKey;
  if (savedOpenRouterKey === undefined) delete process.env.OPENROUTER_API_KEY;
  else process.env.OPENROUTER_API_KEY = savedOpenRouterKey;
});

beforeEach(() => {
  fetchMock.mockReset();
  globalLLMProviderHealth.reset();
});

describe('Anthropic catalog and pricing through the public API', () => {
  it('generateObject on Claude Sonnet 5.5 sends the JSON output format, no forced tool, and parses the JSON reply', async () => {
    route({ 'claude-sonnet-5-5': [textTurn('claude-sonnet-5-5', '{"answer":"ok"}')] });

    const result = await generateObject({
      model: 'anthropic:claude-sonnet-5-5',
      schema: z.object({ answer: z.string() }),
      prompt: 'Answer with ok.',
      fallbackProviders: [],
    });

    expect(result.object).toEqual({ answer: 'ok' });
    const [body] = postedBodies();
    // Sonnet 5.5 has the JSON output format: the schema goes out as
    // output_config.format, with no tool and no tool_choice.
    expect(body.output_config.format.type).toBe('json_schema');
    expect(body.output_config.format.schema).toMatchObject({ type: 'object', additionalProperties: false, required: ['answer'] });
    expect(body.tool_choice).toBeUndefined();
    expect(body.tools).toBeUndefined();
  });

  it('generateObject on Claude Opus 5.5 sends output_config.format with the stamped Zod schema and no tools, and parses the text answer', async () => {
    route({ 'claude-opus-5-5': [textTurn('claude-opus-5-5', '{"name":"Ada","tags":["a","b"]}')] });

    const result = await generateObject({
      model: 'anthropic:claude-opus-5-5',
      schema: z.object({ name: z.string(), tags: z.array(z.string()) }),
      schemaName: 'person',
      prompt: 'Describe Ada.',
      fallbackProviders: [],
    });

    expect(result.object).toEqual({ name: 'Ada', tags: ['a', 'b'] });
    const bodies = postedBodies();
    expect(bodies).toHaveLength(1);
    expect(bodies[0].output_config.format.type).toBe('json_schema');
    expect(bodies[0].output_config.format.schema).toMatchObject({
      type: 'object',
      additionalProperties: false,
      properties: { name: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } } },
    });
    expect(bodies[0].tools).toBeUndefined();
    expect(bodies[0].tool_choice).toBeUndefined();
  });

  it('generateObject on Claude Opus 5.5 escalates the output budget after a max_tokens stop and completes on the second attempt', async () => {
    route({
      'claude-opus-5-5': [
        truncatedTurn('claude-opus-5-5', '{"name":"Ada","ta'),
        textTurn('claude-opus-5-5', '{"name":"Ada","tags":["a"]}'),
      ],
    });

    const result = await generateObject({
      model: 'anthropic:claude-opus-5-5',
      schema: z.object({ name: z.string(), tags: z.array(z.string()) }),
      prompt: 'Describe Ada.',
      fallbackProviders: [],
    });

    expect(result.object).toEqual({ name: 'Ada', tags: ['a'] });
    const bodies = postedBodies();
    expect(bodies).toHaveLength(2);
    expect(bodies[1].max_tokens).toBeGreaterThan(bodies[0].max_tokens);
    expect(bodies[1].output_config.format.type).toBe('json_schema');
  });

  it('generateObject repairs an enum value that differs from the schema by case without spending a retry', async () => {
    route({ 'claude-opus-5-5': [textTurn('claude-opus-5-5', '{"answer":"Yes"}')] });

    const result = await generateObject({
      model: 'anthropic:claude-opus-5-5',
      schema: z.object({ answer: z.enum(['yes', 'no']) }),
      prompt: 'Yes or no?',
      fallbackProviders: [],
    });

    expect(result.object).toEqual({ answer: 'yes' });
    expect(postedBodies()).toHaveLength(1);
  });

  it('generateObject with a record schema on Claude Sonnet 4.6 sends one non-strict tool with a forced tool_choice and returns the tool call as the object', async () => {
    // A record is outside the JSON output format; Sonnet 4.6, the provider's
    // default text model, accepts a forced tool choice, so the non-strict
    // forced tool carries the schema, as it did before the format.
    route({ 'claude-sonnet-4-6': [toolTurn('claude-sonnet-4-6', 'scores', { scores: { a: 1, b: 2 } })] });

    const result = await generateObject({
      model: 'anthropic:claude-sonnet-4-6',
      schema: z.object({ scores: z.record(z.string(), z.number()) }),
      schemaName: 'scores',
      prompt: 'Score a and b.',
      fallbackProviders: [],
    });

    expect(result.object).toEqual({ scores: { a: 1, b: 2 } });
    // The forced schema call is the answer: generateText's tool loop never sees it as a missing tool.
    expect(result.finishReason).toBe('stop');
    const bodies = postedBodies();
    expect(bodies).toHaveLength(1);
    expect(bodies[0].tools).toHaveLength(1);
    expect(bodies[0].tools[0].name).toBe('scores');
    expect(bodies[0].tools[0].strict).toBeUndefined();
    expect(bodies[0].tools[0].input_schema.properties.scores).toMatchObject({ type: 'object' });
    expect(bodies[0].tool_choice).toEqual({ type: 'tool', name: 'scores' });
    expect(bodies[0].output_config?.format).toBeUndefined();
  });

  it('generateObject with a record schema on Claude Sonnet 4.6 raises the output budget after max_tokens cuts the forced tool call mid-JSON, and completes on the second request', async () => {
    // The cut call's input does not parse. The provider answers with that raw
    // input and the length stop, which generateObject raises its budget for;
    // an incomplete-stream error was retried at the same budget, then thrown.
    route({
      'claude-sonnet-4-6': [
        cutToolTurn('claude-sonnet-4-6', 'scores', '{"scores":{"a":1,"b'),
        toolTurn('claude-sonnet-4-6', 'scores', { scores: { a: 1, b: 2 } }),
      ],
    });

    const result = await generateObject({
      model: 'anthropic:claude-sonnet-4-6',
      schema: z.object({ scores: z.record(z.string(), z.number()) }),
      schemaName: 'scores',
      prompt: 'Score a and b.',
      fallbackProviders: [],
    });

    expect(result.object).toEqual({ scores: { a: 1, b: 2 } });
    const bodies = postedBodies();
    expect(bodies).toHaveLength(2);
    expect(bodies[1].max_tokens).toBeGreaterThan(bodies[0].max_tokens);
    for (const body of bodies) expect(body.tool_choice).toEqual({ type: 'tool', name: 'scores' });
  });

  it('generateObject with an all-optional record schema on Claude Sonnet 4.6 raises the output budget after max_tokens stops the forced tool call before any of its input arrived, and completes on the second request', async () => {
    // None of the call's input arrived. A {} built for the cut call would
    // validate against this schema and come back as the object after one request.
    route({
      'claude-sonnet-4-6': [
        inputlessCutToolTurn('claude-sonnet-4-6', 'scores'),
        toolTurn('claude-sonnet-4-6', 'scores', { scores: { a: 1, b: 2 } }),
      ],
    });

    const result = await generateObject({
      model: 'anthropic:claude-sonnet-4-6',
      schema: z.object({ scores: z.record(z.string(), z.number()).optional() }),
      schemaName: 'scores',
      prompt: 'Score a and b.',
      maxTokens: 8,
      fallbackProviders: [],
    });

    expect(result.object).toEqual({ scores: { a: 1, b: 2 } });
    const bodies = postedBodies();
    expect(bodies).toHaveLength(2);
    expect(bodies[1].max_tokens).toBeGreaterThan(bodies[0].max_tokens);
    for (const body of bodies) expect(body.tool_choice).toEqual({ type: 'tool', name: 'scores' });
  });

  it('a session send with a record schema on Claude Sonnet 4.6 (the default runtime) takes one request: the forced schema call is the answer, not a tool round', async () => {
    // agent() runs up to five steps by default; a schema call left in tool_calls
    // ran as a missing tool and asked the model again on each of them.
    route({ 'claude-sonnet-4-6': [toolTurn('claude-sonnet-4-6', 'scores', { scores: { a: 1 } })] });
    const session = agent({ provider: 'anthropic', model: 'claude-sonnet-4-6', memory: false, fallbackProviders: [] }).session('legacy-forced');

    const result = await session.send('Score a.', {
      responseSchema: z.object({ scores: z.record(z.string(), z.number()) }),
      schemaName: 'scores',
    });

    expect(result.object).toEqual({ scores: { a: 1 } });
    expect(result.finishReason).toBe('stop');
    expect(result.toolCalls).toEqual([]);
    expect(postedBodies()).toHaveLength(1);
    expect(session.messages().map((m) => m.role)).toEqual(['user', 'assistant']);
  });

  it('generateObject with a record schema and a thinking budget on Claude Opus 4.8 sends no clamped tool, and the provider\'s schema block survives the auto-cache', async () => {
    // Opus 4.8 accepts a forced tool choice, but not beside thinking: the
    // schema rides the prompt, and the auto-cache re-emits the system blocks
    // as an array to place its marker, the schema block among them.
    route({ 'claude-opus-4-8': [textTurn('claude-opus-4-8', '{"scores":{"a":1}}')] });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = await generateObject({
        model: 'anthropic:claude-opus-4-8',
        schema: z.object({ scores: z.record(z.string(), z.number()) }),
        schemaName: 'scores',
        system: `You grade things. ${'Apply the grading rubric consistently across every criterion. '.repeat(80)}`,
        prompt: 'Grade a.',
        thinking: { budgetTokens: 1024 },
        fallbackProviders: [],
      });

      expect(result.object).toEqual({ scores: { a: 1 } });
      const [body] = postedBodies();
      expect(['adaptive', 'enabled']).toContain(body.thinking?.type);
      expect(body.tools).toBeUndefined();
      expect(body.tool_choice).toBeUndefined();
      expect(body.output_config?.format).toBeUndefined();
      expect(Array.isArray(body.system)).toBe(true);
      expect((body.system as Json[]).some((block) => block.cache_control)).toBe(true);
      expect(String((body.system as Json[]).at(-1)?.text)).toMatch(/^Answer with JSON only, matching this schema: /);
      expect(warn.mock.calls.some((call) => String(call[0]).includes('clamping'))).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it('reports Claude Opus 5.5 cache reads at 0.05x in result.usage.costUSD', async () => {
    route({
      'claude-opus-5-5': [
        textTurn(
          'claude-opus-5-5',
          'Hello.',
          { input_tokens: 1000, cache_read_input_tokens: 100000, cache_creation_input_tokens: 0 },
          500,
        ),
      ],
    });

    const result = await generateText({
      provider: 'anthropic',
      model: 'claude-opus-5-5',
      prompt: 'Say hello.',
      fallbackProviders: [],
    });

    // $0.004 input + $0.02 cache reads + $0.01 output.
    expect(result.usage.costUSD).toBeCloseTo(0.034, 6);
  });

  it('generateObject sums inclusiveInputTokens over its attempts: input_tokens plus the cache writes and reads of each Claude reply', async () => {
    // Claude's input_tokens leaves the cached prompt out. A host pricing calls
    // by inclusiveInputTokens, with promptTokens as its fallback, priced each
    // cached structured call on its 4- or 8-token uncached tail.
    route({
      'claude-sonnet-5-5': [
        textTurn('claude-sonnet-5-5', 'not json', {
          input_tokens: 4,
          cache_creation_input_tokens: 2000,
          cache_read_input_tokens: 0,
        }),
        textTurn('claude-sonnet-5-5', '{"answer":"ok"}', {
          input_tokens: 8,
          cache_creation_input_tokens: 30,
          cache_read_input_tokens: 2000,
        }),
      ],
    });

    const result = await generateObject({
      model: 'anthropic:claude-sonnet-5-5',
      schema: z.object({ answer: z.string() }),
      prompt: 'Answer with ok.',
      fallbackProviders: [],
    });

    expect(result.object).toEqual({ answer: 'ok' });
    expect(postedBodies()).toHaveLength(2);
    expect(result.usage.promptTokens).toBe(12);
    expect(result.usage.cacheCreationTokens).toBe(2030);
    expect(result.usage.cacheReadTokens).toBe(2000);
    expect(result.usage.inclusiveInputTokens).toBe(4 + 2000 + 0 + 8 + 30 + 2000);
  });

  it('generateObject reports inclusiveInputTokens equal to promptTokens over two attempts when the Claude replies carry no cache fields', async () => {
    route({
      'claude-sonnet-5-5': [
        textTurn('claude-sonnet-5-5', 'not json', { input_tokens: 10 }),
        textTurn('claude-sonnet-5-5', '{"answer":"ok"}', { input_tokens: 15 }),
      ],
    });

    const result = await generateObject({
      model: 'anthropic:claude-sonnet-5-5',
      schema: z.object({ answer: z.string() }),
      prompt: 'Answer with ok.',
      fallbackProviders: [],
    });

    expect(result.object).toEqual({ answer: 'ok' });
    expect(postedBodies()).toHaveLength(2);
    expect(result.usage.promptTokens).toBe(25);
    expect(result.usage.inclusiveInputTokens).toBe(result.usage.promptTokens);
  });
});

describe('the prompt-cache modes on the wire', () => {
  // A judge's call: a long rubric (>= 512 tokens on Claude Haiku 5.5) sent on
  // every call and marked for caching, and a candidate that is new each time.
  const rubric = [{ text: 'Grade the candidate against this rubric. '.repeat(60), cacheBreakpoint: true }];

  /** The cache_control markers a request body carries, by where they sit. */
  function cacheMarkers(body: Json): { request: unknown; system: unknown[]; messages: unknown[][] } {
    const markersOf = (content: unknown): unknown[] =>
      Array.isArray(content) ? (content as Json[]).map((block) => block.cache_control).filter(Boolean) : [];
    return {
      request: body.cache_control,
      system: markersOf(body.system),
      messages: (body.messages as Json[]).map((message) => markersOf(message.content)),
    };
  }

  /** One single-turn judge call on Claude Haiku 5.5 with `cache`, and the request body it sent. */
  async function judge(cache: GenerateTextOptions['cache']): Promise<Json> {
    route({ 'claude-haiku-5-5': [textTurn('claude-haiku-5-5', 'pass')] });
    const result = await generateText({
      provider: 'anthropic',
      model: 'claude-haiku-5-5',
      system: rubric,
      prompt: 'Candidate 41: the answer is 12.',
      ...(cache !== undefined ? { cache } : {}),
      fallbackProviders: [],
    });
    expect(result.text).toBe('pass');
    const bodies = postedBodies();
    expect(bodies).toHaveLength(1);
    return bodies[0];
  }

  it('cache { tail: false } sends the marker on the caller\'s system prefix and none on the last message', async () => {
    const body = await judge({ tail: false });
    expect(cacheMarkers(body)).toEqual({ request: undefined, system: [{ type: 'ephemeral' }], messages: [[]] });
  });

  it('the single-turn default sends the marker on the caller\'s system prefix and skips the tail on the sole user message', async () => {
    const body = await judge(undefined);
    expect(cacheMarkers(body)).toEqual({
      request: undefined,
      system: [{ type: 'ephemeral' }],
      messages: [[]],
    });
  });

  it('cache { tail: true } opts a single-turn call back into pinning the tail marker', async () => {
    const body = await judge({ tail: true });
    expect(cacheMarkers(body)).toEqual({
      request: undefined,
      system: [{ type: 'ephemeral' }],
      messages: [[{ type: 'ephemeral' }]],
    });
  });

  it('a multi-turn call defaults to pinning the tail marker on the final message', async () => {
    route({ 'claude-haiku-5-5': [textTurn('claude-haiku-5-5', 'pass')] });
    const result = await generateText({
      provider: 'anthropic',
      model: 'claude-haiku-5-5',
      system: rubric,
      messages: [
        { role: 'user', content: 'Candidate 40: the answer is 11.' },
        { role: 'assistant', content: 'fail' },
        { role: 'user', content: 'Candidate 41: the answer is 12.' },
      ],
      fallbackProviders: [],
    });
    expect(result.text).toBe('pass');
    const [body] = postedBodies();
    expect(cacheMarkers(body)).toEqual({
      request: undefined,
      system: [{ type: 'ephemeral' }],
      messages: [[], [], [{ type: 'ephemeral' }]],
    });
  });

  it('cache: false sends neither', async () => {
    const body = await judge(false);
    expect(cacheMarkers(body)).toEqual({ request: undefined, system: [], messages: [[]] });
  });
});

describe('Claude refusals through the public API', () => {
  it('generateText falls back to the next model when Claude refuses before any output', async () => {
    route({
      'claude-opus-5-5': [refusalTurn('claude-opus-5-5')],
      'claude-opus-4-8': [textTurn('claude-opus-4-8', 'Recovered.')],
    });

    const result = await generateText({
      provider: 'anthropic',
      model: 'claude-opus-5-5',
      prompt: 'What is the weather in Paris?',
      fallbackProviders: [{ provider: 'anthropic', model: 'claude-opus-4-8' }],
    });

    expect(result.text).toBe('Recovered.');
    expect(result.fallback?.fired).toBe(true);
    expect(result.fallback?.hops).toEqual([
      { provider: 'anthropic', model: 'claude-opus-5-5', ok: false },
      { provider: 'anthropic', model: 'claude-opus-4-8', ok: true },
    ]);
  });

  it('generateText rejects with a content-policy error when no fallback is configured', async () => {
    route({ 'claude-opus-5-5': [refusalTurn('claude-opus-5-5')] });

    const error = await rejectionOf(
      generateText({
        provider: 'anthropic',
        model: 'claude-opus-5-5',
        prompt: 'What is the weather in Paris?',
        fallbackProviders: [],
      }),
    );

    // Never an empty-string success.
    expect(isContentPolicyRefusal(error)).toBe(true);
  });

  it('generateText never runs a tool call parsed from the text of a refused turn', async () => {
    route({ 'claude-opus-5-5': [refusalTurn('claude-opus-5-5', PARTIAL_WITH_TOOL_CALL)] });
    const { execute, tools } = weatherTools();

    const error = await rejectionOf(
      generateText({
        provider: 'anthropic',
        model: 'claude-opus-5-5',
        prompt: 'What is the weather in Paris?',
        tools,
        maxSteps: 3,
        fallbackProviders: [],
      }),
    );

    expect(isContentPolicyRefusal(error)).toBe(true);
    expect(execute).not.toHaveBeenCalled();
    expect(postedBodies()).toHaveLength(1);
  });

  it('leaves the Anthropic breaker closed after six refusals in a row', async () => {
    route({ 'claude-opus-5-5': Array.from({ length: 6 }, () => refusalTurn('claude-opus-5-5')) });

    for (let i = 0; i < 6; i++) {
      const error = await rejectionOf(
        generateText({
          provider: 'anthropic',
          model: 'claude-opus-5-5',
          prompt: `Question ${i}`,
          fallbackProviders: [],
        }),
      );
      // A refusal counted as a provider failure would open the breaker after
      // five, and the sixth call would fail with circuit-open instead.
      expect(isContentPolicyRefusal(error)).toBe(true);
    }
    expect(globalLLMProviderHealth.isOpen('anthropic')).toBe(false);
  });

  it('streamText falls back when Claude refuses before any text streamed', async () => {
    route({
      'claude-opus-5-5': [refusalTurn('claude-opus-5-5')],
      'claude-opus-4-8': [textTurn('claude-opus-4-8', 'Recovered.')],
    });

    const result = streamText({
      provider: 'anthropic',
      model: 'claude-opus-5-5',
      prompt: 'What is the weather in Paris?',
      fallbackProviders: [{ provider: 'anthropic', model: 'claude-opus-4-8' }],
    });
    const parts = await collect(result.fullStream);

    expect(parts).toEqual([{ type: 'text', text: 'Recovered.' }]);
    expect(await result.finishReason).toBe('stop');
  });

  it('streamText ends unsuccessfully and runs no tool when Claude refuses after text streamed', async () => {
    route({
      'claude-opus-5-5': [refusalTurn('claude-opus-5-5', PARTIAL_WITH_TOOL_CALL)],
      'claude-opus-4-8': [textTurn('claude-opus-4-8', 'Recovered.')],
    });
    const { execute, tools } = weatherTools();

    const result = streamText({
      provider: 'anthropic',
      model: 'claude-opus-5-5',
      prompt: 'What is the weather in Paris?',
      tools,
      maxSteps: 3,
      fallbackProviders: [{ provider: 'anthropic', model: 'claude-opus-4-8' }],
    });
    const parts = await collect(result.fullStream);

    expect(parts[0]).toEqual({ type: 'text', text: PARTIAL_WITH_TOOL_CALL });
    const last = parts[parts.length - 1];
    expect(last.type).toBe('error');
    expect(isContentPolicyRefusal(last.type === 'error' ? last.error : undefined)).toBe(true);
    expect(parts.some((part) => part.type === 'tool-call' || part.type === 'tool-result')).toBe(false);
    expect(execute).not.toHaveBeenCalled();
    expect(await result.finishReason).toBe('error');
    // The refused text already reached the consumer, so no fallback request.
    expect(postedBodies().map((body) => body.model)).toEqual(['claude-opus-5-5']);
  });

  it('generateText falls back to the next model when an SSE api_error ends the reply before any output', async () => {
    // Anthropic reports a server failure inside the 200 stream as an `error`
    // event. The provider retries it in place (three attempts in all), then
    // throws it with no HTTP status and the class in anthropicErrorType; the
    // walk then moves on to the next model.
    const apiError = (): Reply => () =>
      sse([
        messageStart('claude-opus-5-5', { input_tokens: 10 }),
        { type: 'error', error: { type: 'api_error', message: 'Internal server error' } },
      ]);
    route({
      'claude-opus-5-5': [apiError(), apiError(), apiError()],
      'claude-opus-4-8': [textTurn('claude-opus-4-8', 'Recovered.')],
    });
    // The provider's backoff between its attempts, at its shortest.
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const result = await generateText({
        provider: 'anthropic',
        model: 'claude-opus-5-5',
        prompt: 'Hello?',
        fallbackProviders: [{ provider: 'anthropic', model: 'claude-opus-4-8' }],
      });

      expect(result.text).toBe('Recovered.');
      expect(postedBodies().map((b) => b.model)).toEqual([
        'claude-opus-5-5',
        'claude-opus-5-5',
        'claude-opus-5-5',
        'claude-opus-4-8',
      ]);
    } finally {
      random.mockRestore();
    }
  });
});

describe('Structured sends on the GMI runtime through the real provider', () => {
  const gmiSession = (model: string, id: string) =>
    agent({ runtime: 'gmi', provider: 'anthropic', model, memory: false, fallbackProviders: [] }).session(id);

  it('a send cut off at maxTokens on Claude Sonnet 5.5 rejects naming the cut-off, after one request on the JSON output format', async () => {
    route({ 'claude-sonnet-5-5': [truncatedTurn('claude-sonnet-5-5', '{"city":"Ly')] });
    const session = gmiSession('claude-sonnet-5-5', 'cut-format');

    const error = await rejectionOf(session.send('Where?', { responseSchema: z.object({ city: z.string() }), maxTokens: 16 }));

    expect(error).toBeInstanceOf(ObjectGenerationError);
    expect((error as ObjectGenerationError).message).toContain('cut off at maxTokens (16)');
    expect((error as ObjectGenerationError).rawText).toBe('{"city":"Ly');
    const bodies = postedBodies();
    expect(bodies).toHaveLength(1);
    expect(bodies[0].output_config.format.type).toBe('json_schema');
    expect(bodies[0].tools).toBeUndefined();
    expect(session.messages()).toEqual([]);
  });

  it('a send with a record schema on Claude Sonnet 4.6 sends one non-strict forced tool and returns its call as the object', async () => {
    route({ 'claude-sonnet-4-6': [toolTurn('claude-sonnet-4-6', 'scores', { scores: { a: 1, b: 2 } })] });
    const session = gmiSession('claude-sonnet-4-6', 'forced-record');

    const result = await session.send('Score a and b.', {
      responseSchema: z.object({ scores: z.record(z.string(), z.number()) }),
      schemaName: 'scores',
    });

    expect(result.object).toEqual({ scores: { a: 1, b: 2 } });
    expect(result.finishReason).toBe('stop');
    const bodies = postedBodies();
    expect(bodies).toHaveLength(1);
    expect(bodies[0].tools).toHaveLength(1);
    expect(bodies[0].tools[0].name).toBe('scores');
    expect(bodies[0].tools[0].strict).toBeUndefined();
    expect(bodies[0].tool_choice).toEqual({ type: 'tool', name: 'scores' });
    expect(bodies[0].output_config?.format).toBeUndefined();
  });

  it('a send whose forced schema tool call on Claude Sonnet 4.6 was cut off at maxTokens rejects naming the cut-off, with one request and no tool run', async () => {
    route({ 'claude-sonnet-4-6': [cutToolTurn('claude-sonnet-4-6', 'scores', '{"scores":{"a":')] });
    const session = gmiSession('claude-sonnet-4-6', 'forced-cut');

    const error = await rejectionOf(
      session.send('Score a.', { responseSchema: z.object({ scores: z.record(z.string(), z.number()) }), schemaName: 'scores', maxTokens: 16 }),
    );

    expect(error).toBeInstanceOf(ObjectGenerationError);
    expect((error as ObjectGenerationError).message).toContain('cut off at maxTokens (16)');
    expect((error as ObjectGenerationError).rawText).toBe('{"scores":{"a":');
    expect(postedBodies()).toHaveLength(1);
    expect(session.messages()).toEqual([]);
  });

  it('a send whose forced schema tool call on Claude Sonnet 4.6 was cut before any of its input arrived rejects naming the cut-off: no {} is built to pass for an answer under a schema whose fields are optional', async () => {
    route({ 'claude-sonnet-4-6': [inputlessCutToolTurn('claude-sonnet-4-6', 'scores')] });
    const session = gmiSession('claude-sonnet-4-6', 'forced-cut-empty');

    const error = await rejectionOf(
      session.send('Score a.', {
        responseSchema: z.object({ scores: z.record(z.string(), z.number()).optional() }),
        schemaName: 'scores',
        maxTokens: 1,
      }),
    );

    expect(error).toBeInstanceOf(ObjectGenerationError);
    expect((error as ObjectGenerationError).message).toContain('cut off at maxTokens (1) before the JSON was complete');
    expect((error as ObjectGenerationError).rawText).toBe('');
    const bodies = postedBodies();
    expect(bodies).toHaveLength(1);
    expect(bodies[0].tool_choice).toEqual({ type: 'tool', name: 'scores' });
    expect(session.messages()).toEqual([]);
  });
});

describe('Claude refusals in a session', () => {
  it('records a streamed turn before the stream\'s text settles', async () => {
    route({ 'claude-opus-5-5': [textTurn('claude-opus-5-5', 'Hello.')] });
    const session = agent({
      provider: 'anthropic',
      model: 'claude-opus-5-5',
      memory: false,
      fallbackProviders: [],
    }).session('stream-order');

    const result = session.stream('Hi.');
    void collect(result.fullStream);
    await result.text;

    expect(session.messages().map((m) => m.role)).toEqual(['user', 'assistant']);
  });

  it('leaves a refused stream out of the history, so the next request stays valid', async () => {
    route({
      'claude-opus-5-5': [
        refusalTurn('claude-opus-5-5', 'Here is how you'),
        textTurn('claude-opus-5-5', 'Happy to help with that.'),
      ],
    });
    const session = agent({
      provider: 'anthropic',
      model: 'claude-opus-5-5',
      memory: false,
      fallbackProviders: [],
    }).session('refused-stream');

    const parts = await collect(session.stream('First question.').fullStream);
    expect(parts[parts.length - 1]?.type).toBe('error');
    // History is updated once the stream's promises settle.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(session.messages()).toEqual([]);

    await session.send('Second question.');
    const messages = postedBodies()[1].messages as Json[];
    expect(messages.filter((m) => m.role === 'assistant')).toEqual([]);
    expect(session.messages().map((m) => m.role)).toEqual(['user', 'assistant']);
  });
});

/** Request headers of every request, in call order (the provider sends a plain object). */
function postedHeaders(): Array<Record<string, string>> {
  return fetchMock.mock.calls.map(
    ([, init]) => (init as { headers?: Record<string, string> } | undefined)?.headers ?? {},
  );
}

describe('Claude thinking off and effort through the public API', () => {
  it('turns Sonnet 5.5 off with between_tools and caps effort at high', async () => {
    route({ 'claude-sonnet-5-5': [textTurn('claude-sonnet-5-5', 'Done.')] });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await generateText({
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      prompt: 'Be quick.',
      thinking: false,
      effort: 'max',
      fallbackProviders: [],
    });

    const [body] = postedBodies();
    expect(body.thinking).toEqual({ type: 'between_tools' });
    expect(body.output_config).toEqual({ effort: 'high' });
    warn.mockRestore();
  });

  it('sends each fallback model its own off shape, never Sonnet 5.5\'s', async () => {
    route({
      'claude-sonnet-5-5': [refusalTurn('claude-sonnet-5-5')],
      'claude-sonnet-5': [textTurn('claude-sonnet-5', 'Done.')],
    });

    const result = await generateText({
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      prompt: 'Be quick.',
      thinking: false,
      fallbackProviders: [{ provider: 'anthropic', model: 'claude-sonnet-5' }],
    });

    expect(result.text).toBe('Done.');
    const [primary, leg] = postedBodies();
    expect(primary.thinking).toEqual({ type: 'between_tools' });
    expect(leg.thinking).toEqual({ type: 'disabled' });
  });

  it('keeps a forced tool_choice and sends no interleaved-thinking beta when Opus 5 has thinking off', async () => {
    route({ 'claude-opus-5': [textTurn('claude-opus-5', 'No tool needed.')] });
    const { tools } = weatherTools();

    await generateText({
      provider: 'anthropic',
      model: 'claude-opus-5',
      prompt: 'Weather in Paris?',
      tools,
      toolChoice: 'required',
      thinking: false,
      fallbackProviders: [],
    });

    const [body] = postedBodies();
    expect(body.thinking).toEqual({ type: 'disabled' });
    expect(body.tool_choice).toEqual({ type: 'any' });
    expect(postedHeaders()[0]['anthropic-beta'] ?? '').not.toContain('interleaved-thinking');
  });

  it('turns thinking off for the planning call too, in generateText and streamText', async () => {
    const plan = '{"steps":[{"description":"Answer directly.","tool":null,"reasoning":"No tool needed."}]}';
    route({
      'claude-opus-5': [
        textTurn('claude-opus-5', plan),
        textTurn('claude-opus-5', 'Done.'),
        textTurn('claude-opus-5', plan),
        textTurn('claude-opus-5', 'Streamed.'),
      ],
    });

    await generateText({
      provider: 'anthropic',
      model: 'claude-opus-5',
      prompt: 'Be quick.',
      planning: true,
      thinking: false,
      fallbackProviders: [],
    });
    const stream = streamText({
      provider: 'anthropic',
      model: 'claude-opus-5',
      prompt: 'Be quick.',
      planning: true,
      thinking: false,
      fallbackProviders: [],
    });
    await collect(stream.fullStream);

    const bodies = postedBodies();
    expect(bodies).toHaveLength(4);
    for (const body of bodies) expect(body.thinking).toEqual({ type: 'disabled' });
  });

  it('sends no thinking field to a model that always thinks or thinks only when asked', async () => {
    route({
      'claude-opus-5-5': [textTurn('claude-opus-5-5', 'One.')],
      'claude-opus-4-8': [textTurn('claude-opus-4-8', 'Two.')],
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await generateText({ provider: 'anthropic', model: 'claude-opus-5-5', prompt: 'Hi', thinking: false, fallbackProviders: [] });
    await generateText({ provider: 'anthropic', model: 'claude-opus-4-8', prompt: 'Hi', thinking: false, fallbackProviders: [] });

    const [alwaysOn, onRequest] = postedBodies();
    expect(alwaysOn.thinking).toBeUndefined();
    expect(onRequest.thinking).toBeUndefined();
    warn.mockRestore();
  });

  it('sends each Claude model an effort level it accepts', async () => {
    route({
      'claude-sonnet-4-6': [textTurn('claude-sonnet-4-6', 'a')],
      'claude-opus-4-5-20251101': [textTurn('claude-opus-4-5-20251101', 'b')],
      'claude-opus-4-6': [textTurn('claude-opus-4-6', 'c')],
      'claude-opus-4-8': [textTurn('claude-opus-4-8', 'd')],
    });

    await generateText({ provider: 'anthropic', model: 'claude-sonnet-4-6', prompt: 'x', effort: 'xhigh', fallbackProviders: [] });
    await generateText({ provider: 'anthropic', model: 'claude-opus-4-5-20251101', prompt: 'x', effort: 'max', fallbackProviders: [] });
    await generateText({ provider: 'anthropic', model: 'claude-opus-4-6', prompt: 'x', effort: 'max', fallbackProviders: [] });
    await generateText({ provider: 'anthropic', model: 'claude-opus-4-8', prompt: 'x', effort: 'xhigh', fallbackProviders: [] });

    expect(postedBodies().map((b) => b.output_config?.effort)).toEqual(['high', 'high', 'max', 'xhigh']);
  });
});

describe('Claude Haiku 5.5 through the public API', () => {
  // Claude Haiku 5.5 answers a non-default temperature, top_p or top_k with a 400, takes all five effort
  // levels, and turns thinking off with { type: 'disabled' } only at effort high or below.
  it('generateText sends no temperature or top_p, so the call is not refused', async () => {
    route({ 'claude-haiku-5-5': [textTurn('claude-haiku-5-5', 'positive')] });

    const result = await generateText({
      provider: 'anthropic',
      model: 'claude-haiku-5-5',
      prompt: 'Classify: I loved it.',
      temperature: 0,
      topP: 0.5,
      fallbackProviders: [],
    });

    expect(result.text).toBe('positive');
    const [body] = postedBodies();
    expect(body.model).toBe('claude-haiku-5-5');
    expect(body).not.toHaveProperty('temperature');
    expect(body).not.toHaveProperty('top_p');
    expect(body).not.toHaveProperty('top_k');
  });

  it('streamText sends no temperature either', async () => {
    route({ 'claude-haiku-5-5': [textTurn('claude-haiku-5-5', 'Hi.')] });

    const { textStream } = streamText({
      provider: 'anthropic',
      model: 'claude-haiku-5-5',
      prompt: 'Say hi.',
      temperature: 0.3,
      fallbackProviders: [],
    });
    let text = '';
    for await (const chunk of textStream) text += chunk;

    expect(text).toBe('Hi.');
    const [body] = postedBodies();
    expect(body).not.toHaveProperty('temperature');
  });

  it('still sends temperature to Claude Haiku 4.5, which accepts it', async () => {
    route({ 'claude-haiku-4-5-20251001': [textTurn('claude-haiku-4-5-20251001', 'ok')] });

    await generateText({
      provider: 'anthropic',
      model: 'claude-haiku-4-5-20251001',
      prompt: 'x',
      temperature: 0,
      fallbackProviders: [],
    });

    expect(postedBodies()[0].temperature).toBe(0);
  });

  it('sends the effort level the caller set', async () => {
    route({ 'claude-haiku-5-5': [textTurn('claude-haiku-5-5', 'a')] });

    await generateText({ provider: 'anthropic', model: 'claude-haiku-5-5', prompt: 'x', effort: 'low', fallbackProviders: [] });

    expect(postedBodies()[0].output_config).toEqual({ effort: 'low' });
  });

  it('turns thinking off with disabled and caps effort at high', async () => {
    route({ 'claude-haiku-5-5': [textTurn('claude-haiku-5-5', 'Done.')] });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await generateText({
      provider: 'anthropic',
      model: 'claude-haiku-5-5',
      prompt: 'Be quick.',
      thinking: false,
      effort: 'max',
      fallbackProviders: [],
    });

    const [body] = postedBodies();
    expect(body.thinking).toEqual({ type: 'disabled' });
    expect(body.output_config).toEqual({ effort: 'high' });
    warn.mockRestore();
  });

  it('caps an effort passed through customModelParams when thinking is off', async () => {
    route({ 'claude-haiku-5-5': [textTurn('claude-haiku-5-5', '{"answer":"done"}')] });
    const answerSchema = {
      type: 'object',
      properties: { answer: { type: 'string' } },
      required: ['answer'],
      additionalProperties: false,
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await generateText({
      provider: 'anthropic',
      model: 'claude-haiku-5-5',
      prompt: 'Be quick.',
      thinking: false,
      customModelParams: { output_config: { effort: 'max', format: { type: 'json_schema', schema: answerSchema } } },
      fallbackProviders: [],
    });

    const [body] = postedBodies();
    expect(body.thinking).toEqual({ type: 'disabled' });
    // The cap lowers the effort and keeps the rest of the passthrough output_config.
    expect(body.output_config).toEqual({ effort: 'high', format: { type: 'json_schema', schema: answerSchema } });
    warn.mockRestore();
  });

  it('caps a passthrough effort on Claude Opus 5 with thinking off as well', async () => {
    route({ 'claude-opus-5': [textTurn('claude-opus-5', 'Done.')] });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await generateText({
      provider: 'anthropic',
      model: 'claude-opus-5',
      prompt: 'Be quick.',
      thinking: false,
      customModelParams: { output_config: { effort: 'xhigh' } },
      fallbackProviders: [],
    });

    const [body] = postedBodies();
    expect(body.thinking).toEqual({ type: 'disabled' });
    expect(body.output_config).toEqual({ effort: 'high' });
    warn.mockRestore();
  });

  it('leaves a passthrough effort alone when thinking stays on', async () => {
    route({ 'claude-haiku-5-5': [textTurn('claude-haiku-5-5', 'Done.')] });

    await generateText({
      provider: 'anthropic',
      model: 'claude-haiku-5-5',
      prompt: 'Think hard.',
      customModelParams: { output_config: { effort: 'max' } },
      fallbackProviders: [],
    });

    const [body] = postedBodies();
    expect(body).not.toHaveProperty('thinking');
    expect(body.output_config).toEqual({ effort: 'max' });
  });

  it('drops sampling parameters passed through customModelParams', async () => {
    route({ 'claude-haiku-5-5': [textTurn('claude-haiku-5-5', 'ok')] });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await generateText({
      provider: 'anthropic',
      model: 'claude-haiku-5-5',
      prompt: 'x',
      customModelParams: { temperature: 0.2, top_p: 0.9, top_k: 40 },
      fallbackProviders: [],
    });

    const [body] = postedBodies();
    expect(body).not.toHaveProperty('temperature');
    expect(body).not.toHaveProperty('top_p');
    expect(body).not.toHaveProperty('top_k');
    warn.mockRestore();
  });

  it('still sends a passthrough top_k to Claude Haiku 4.5', async () => {
    route({ 'claude-haiku-4-5-20251001': [textTurn('claude-haiku-4-5-20251001', 'ok')] });

    await generateText({
      provider: 'anthropic',
      model: 'claude-haiku-4-5-20251001',
      prompt: 'x',
      customModelParams: { top_k: 40 },
      fallbackProviders: [],
    });

    expect(postedBodies()[0].top_k).toBe(40);
  });

  it('shapes the request for a passthrough model: Haiku 5.5 overridden to Haiku 4.5 sends no effort', async () => {
    route({ 'claude-haiku-4-5-20251001': [textTurn('claude-haiku-4-5-20251001', 'ok')] });

    await generateText({
      provider: 'anthropic',
      model: 'claude-haiku-5-5',
      prompt: 'x',
      effort: 'low',
      temperature: 0,
      customModelParams: { model: 'claude-haiku-4-5-20251001' },
      fallbackProviders: [],
    });

    const [body] = postedBodies();
    expect(body.model).toBe('claude-haiku-4-5-20251001');
    expect(body).not.toHaveProperty('output_config');
    expect(body.temperature).toBe(0);
  });

  it('shapes the request for a passthrough model: Haiku 4.5 overridden to Haiku 5.5 sends no temperature', async () => {
    route({ 'claude-haiku-5-5': [textTurn('claude-haiku-5-5', 'ok')] });

    await generateText({
      provider: 'anthropic',
      model: 'claude-haiku-4-5-20251001',
      prompt: 'x',
      temperature: 0,
      effort: 'low',
      customModelParams: { model: 'claude-haiku-5-5' },
      fallbackProviders: [],
    });

    const [body] = postedBodies();
    expect(body.model).toBe('claude-haiku-5-5');
    expect(body).not.toHaveProperty('temperature');
    expect(body.output_config).toEqual({ effort: 'low' });
  });
});

describe('the Anthropic default models through the public API', () => {
  // A call that names the provider and no model takes Claude Sonnet 5.5, and the cheap default is Claude Haiku 5.5.
  // Sonnet 5.5 answers temperature, top_p, top_k, a thinking budget, `thinking: disabled` and a forced tool_choice with
  // a 400; Claude Sonnet 4.6, the default before it, took every one of them. Each case fails on the old default: the
  // stub has no reply for `claude-sonnet-4-6` or `claude-haiku-4-5-20251001`.
  it('generateText with no model sends Claude Sonnet 5.5 a request it accepts', async () => {
    route({ 'claude-sonnet-5-5': [textTurn('claude-sonnet-5-5', 'Hello.')] });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { tools, execute } = weatherTools();
    try {
      const result = await generateText({
        provider: 'anthropic',
        prompt: 'Say hello.',
        temperature: 0.2,
        topP: 0.9,
        customModelParams: { top_k: 40 },
        tools,
        toolChoice: 'auto',
        fallbackProviders: [],
      });

      expect(result.text).toBe('Hello.');
      expect(result.provider).toBe('anthropic');
      const bodies = postedBodies();
      expect(bodies).toHaveLength(1);
      const [body] = bodies;
      expect(body.model).toBe('claude-sonnet-5-5');
      expect(body).not.toHaveProperty('temperature');
      expect(body).not.toHaveProperty('top_p');
      expect(body).not.toHaveProperty('top_k');
      // No thinking field: the model thinks adaptively, with no budget and no `disabled`.
      expect(body).not.toHaveProperty('thinking');
      expect(body.tool_choice).toEqual({ type: 'auto' });
      expect(body.max_tokens).toBeGreaterThan(0);
      expect(execute).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('uses instructed strict tools on Sonnet 5.5 for required and named choices', async () => {
    route({ 'claude-sonnet-5-5': [textTurn('claude-sonnet-5-5', 'Checking.'), textTurn('claude-sonnet-5-5', 'Checking.')] });
    const { tools } = weatherTools();

    await generateText({ provider: 'anthropic', prompt: 'Weather in Paris?', tools, toolChoice: 'required', fallbackProviders: [] });
    await generateText({
      provider: 'anthropic',
      prompt: 'Weather in Paris?',
      tools,
      toolChoice: { type: 'function', function: { name: 'get_weather' } },
      fallbackProviders: [],
    });

    const [required, named] = postedBodies();
    expect(required.model).toBe('claude-sonnet-5-5');
    expect(required.tool_choice).toEqual({ type: 'auto' });
    expect(JSON.stringify(required.system)).toContain('Call one of the available tools now.');
    expect(required.tools).toEqual([expect.objectContaining({ name: 'get_weather', strict: true })]);
    expect(named.model).toBe('claude-sonnet-5-5');
    expect(named.tool_choice).toEqual({ type: 'auto' });
    expect(JSON.stringify(named.system)).toContain('Call the get_weather tool now.');
  });

  it('translates a raw disabled thinking override on the Sonnet 5.5 default', async () => {
    route({ 'claude-sonnet-5-5': [textTurn('claude-sonnet-5-5', 'Hello.')] });
    await generateText({
      provider: 'anthropic',
      prompt: 'Say hello.',
      customModelParams: { thinking: { type: 'disabled' }, output_config: { effort: 'max' } },
      fallbackProviders: [],
    });
    const [body] = postedBodies();
    expect(body.thinking).toEqual({ type: 'between_tools' });
    expect(body.output_config).toEqual({ effort: 'high' });
  });

  it('sends a legacy thinking budget passed to the default as adaptive thinking, and leaves it alone on Claude Sonnet 4.6', async () => {
    // Claude Sonnet 5.5 answers `thinking: { type: 'enabled', budget_tokens }` with a 400; its migration guide replaces
    // the budget with adaptive thinking and an effort level. Claude Sonnet 4.6 takes the manual form.
    route({
      'claude-sonnet-5-5': [textTurn('claude-sonnet-5-5', 'One.')],
      'claude-sonnet-4-6': [textTurn('claude-sonnet-4-6', 'Two.')],
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const legacy = { thinking: { type: 'enabled', budget_tokens: 2048 } };
    try {
      await generateText({ provider: 'anthropic', prompt: 'x', maxTokens: 4000, customModelParams: legacy, fallbackProviders: [] });
      await generateText({
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
        prompt: 'x',
        maxTokens: 4000,
        customModelParams: legacy,
        fallbackProviders: [],
      });

      const [onDefault, onSonnet46] = postedBodies();
      expect(onDefault.model).toBe('claude-sonnet-5-5');
      expect(onDefault.thinking).toEqual({ type: 'adaptive' });
      expect(onSonnet46.model).toBe('claude-sonnet-4-6');
      expect(onSonnet46.thinking).toEqual({ type: 'enabled', budget_tokens: 2048 });
      const budgetWarnings = warn.mock.calls.filter(([message]) => String(message).includes('takes no thinking budget'));
      expect(budgetWarnings).toHaveLength(1);
      expect(String(budgetWarnings[0][0])).toContain('claude-sonnet-5-5');
    } finally {
      warn.mockRestore();
    }
  });

  it('streamText with no model streams from Claude Sonnet 5.5, with no temperature on the request', async () => {
    route({ 'claude-sonnet-5-5': [textTurn('claude-sonnet-5-5', 'Hi.')] });

    const { textStream } = streamText({ provider: 'anthropic', prompt: 'Say hi.', temperature: 0.3, fallbackProviders: [] });
    let text = '';
    for await (const chunk of textStream) text += chunk;

    expect(text).toBe('Hi.');
    const [body] = postedBodies();
    expect(body.model).toBe('claude-sonnet-5-5');
    expect(body).not.toHaveProperty('temperature');
  });

  it('turns thinking off on the default with between_tools, and sends a thinking budget as adaptive thinking', async () => {
    route({ 'claude-sonnet-5-5': [textTurn('claude-sonnet-5-5', 'One.'), textTurn('claude-sonnet-5-5', 'Two.')] });

    await generateText({ provider: 'anthropic', prompt: 'x', thinking: false, maxTokens: 300, fallbackProviders: [] });
    await generateText({ provider: 'anthropic', prompt: 'x', thinking: { budgetTokens: 2000 }, maxTokens: 4000, fallbackProviders: [] });

    const [off, on] = postedBodies();
    expect(off.model).toBe('claude-sonnet-5-5');
    expect(off.thinking).toEqual({ type: 'between_tools' });
    expect(off.max_tokens).toBe(300);
    expect(on.model).toBe('claude-sonnet-5-5');
    expect(on.thinking?.type).toBe('adaptive');
    expect(on.thinking).not.toHaveProperty('budget_tokens');
  });

  it('generateObject with a record schema and no model sends Claude Sonnet 5.5 no forced tool, and parses its JSON reply', async () => {
    // Claude Sonnet 4.6 took a record schema as a forced tool call. The JSON output format does not carry a record and
    // Sonnet 5.5 refuses a forced tool_choice, so the schema rides the prompt.
    route({ 'claude-sonnet-5-5': [textTurn('claude-sonnet-5-5', '{"scores":{"a":1}}')] });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = await generateObject({
        provider: 'anthropic',
        schema: z.object({ scores: z.record(z.string(), z.number()) }),
        schemaName: 'scores',
        prompt: 'Score a.',
        fallbackProviders: [],
      });

      expect(result.object).toEqual({ scores: { a: 1 } });
      const bodies = postedBodies();
      expect(bodies).toHaveLength(1);
      expect(bodies[0].model).toBe('claude-sonnet-5-5');
      expect(['any', 'tool']).not.toContain(bodies[0].tool_choice?.type);
      expect(bodies[0].tools).toBeUndefined();
    } finally {
      warn.mockRestore();
    }
  });

  it('the self-evaluation judge on the cheap default sends Claude Haiku 5.5 its 200-token call with thinking off', async () => {
    // The judge reads PROVIDER_DEFAULTS.anthropic.cheap and caps its answer at 200 tokens. Haiku 5.5 thinks unless told
    // not to, and its thinking counts against max_tokens, so the call turns thinking off; it refuses temperature too.
    const savedOpenAiKey = process.env.OPENAI_API_KEY;
    // Auto-detection reads an OpenAI key ahead of Anthropic's.
    delete process.env.OPENAI_API_KEY;
    route({ 'claude-haiku-5-5': [textTurn('claude-haiku-5-5', '{"relevance":0.9,"clarity":0.8,"accuracy":1,"helpfulness":0.7}')] });
    try {
      const tool = new SelfEvaluateTool({
        config: { autoAdjust: false, adjustableParams: [], maxEvaluationsPerSession: 5 },
      });

      const result = await tool.execute(
        { action: 'evaluate', response: 'The capital of France is Paris.', query: 'What is the capital of France?' },
        { gmiId: 'wire-gmi', personaId: 'wire-persona', userContext: { userId: 'wire-user' }, correlationId: 'wire-default' } as never,
      );

      expect(result.success).toBe(true);
      expect((result.output as Json).scores).toEqual({ relevance: 0.9, clarity: 0.8, accuracy: 1, helpfulness: 0.7 });
      const bodies = postedBodies();
      expect(bodies).toHaveLength(1);
      expect(bodies[0].model).toBe('claude-haiku-5-5');
      expect(bodies[0].max_tokens).toBe(200);
      expect(bodies[0].thinking).toEqual({ type: 'disabled' });
      expect(bodies[0]).not.toHaveProperty('temperature');
    } finally {
      if (savedOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = savedOpenAiKey;
    }
  });
});

describe('structured calls carry thinking and effort to the wire', () => {
  it('generateObject on Sonnet 5.5 with thinking off sends between_tools at the given effort', async () => {
    route({ 'claude-sonnet-5-5': [textTurn('claude-sonnet-5-5', '{"answer":"ok"}')] });

    const result = await generateObject({
      model: 'anthropic:claude-sonnet-5-5',
      schema: z.object({ answer: z.string() }),
      prompt: 'Answer with ok.',
      thinking: false,
      effort: 'low',
      fallbackProviders: [],
    });

    expect(result.object).toEqual({ answer: 'ok' });
    const [body] = postedBodies();
    expect(body.thinking).toEqual({ type: 'between_tools' });
    // The JSON output format rides beside the effort in the same output_config.
    expect(body.output_config).toMatchObject({ effort: 'low', format: { type: 'json_schema' } });
  });

  it('streamObject on Sonnet 5.5 with thinking off sends between_tools at the given effort', async () => {
    route({ 'claude-sonnet-5-5': [textTurn('claude-sonnet-5-5', '{"answer":"ok"}')] });

    const result = streamObject({
      model: 'anthropic:claude-sonnet-5-5',
      schema: z.object({ answer: z.string() }),
      prompt: 'Answer with ok.',
      thinking: false,
      effort: 'low',
    });
    for await (const _partial of result.partialObjectStream) {
      // drain the stream so the request is made
    }

    await expect(result.object).resolves.toEqual({ answer: 'ok' });
    const [body] = postedBodies();
    expect(body.thinking).toEqual({ type: 'between_tools' });
    expect(body.output_config).toEqual({ effort: 'low' });
  });
});

describe('the Anthropic rescue leg of buildFallbackChain on the wire', () => {
  it('runs Sonnet 5.5 at effort low with 1024 tokens of headroom and keeps the caller\'s thinking off', async () => {
    const saved = { openai: process.env.OPENAI_API_KEY, gemini: process.env.GEMINI_API_KEY };
    // The chain an OpenAI-primary call builds; with no OpenAI, OpenRouter or
    // Gemini key its only leg is Anthropic's.
    delete process.env.OPENAI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const chain = buildFallbackChain('openai');
      expect(chain.map((entry) => entry.model)).toEqual(['claude-sonnet-5-5']);
      route({
        'claude-opus-5-5': [refusalTurn('claude-opus-5-5')],
        'claude-sonnet-5-5': [textTurn('claude-sonnet-5-5', 'Rescued.')],
      });

      const result = await generateText({
        provider: 'anthropic',
        model: 'claude-opus-5-5',
        prompt: 'Say something.',
        maxTokens: 500,
        thinking: false,
        fallbackProviders: chain,
      });

      expect(result.text).toBe('Rescued.');
      const leg = postedBodies().find((body) => body.model === 'claude-sonnet-5-5');
      expect(leg).toBeDefined();
      expect(leg!.max_tokens).toBe(1524);
      expect(leg!.output_config).toEqual({ effort: 'low' });
      expect(leg!.thinking).toEqual({ type: 'between_tools' });
    } finally {
      warn.mockRestore();
      if (saved.openai === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = saved.openai;
      if (saved.gemini === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = saved.gemini;
    }
  });
});

describe('a key the model writes twice in a structured reply', () => {
  // A schema with a record field goes to Claude Sonnet 4.6 as the non-strict forced tool (the JSON output format does
  // not carry a record), so the reply is the tool call's streamed input.
  const clipSchema = z.object({
    items: z.array(z.object({ id: z.string(), frames: z.array(z.number()).optional() })),
    scores: z.record(z.string(), z.number()).optional(),
  });
  const TOP_LEVEL_DUPLICATE = ['{"items":[{"id":"a"},', '{"id":"b"}],"items":[{"id":"c"}]}'];
  const NESTED_DUPLICATE = ['{"items":[{"id":"a","frames":[1],', '"frames":[2]}]}'];

  it('generateObject refuses a forced tool reply that repeats a top-level key: the error carries the raw input and no object is returned', async () => {
    route({ 'claude-sonnet-4-6': [rawToolTurn('claude-sonnet-4-6', 'clip', TOP_LEVEL_DUPLICATE)] });

    const error = await rejectionOf(
      generateObject({
        model: 'anthropic:claude-sonnet-4-6',
        schema: clipSchema,
        schemaName: 'clip',
        prompt: 'List the items.',
        maxRetries: 0,
        fallbackProviders: [],
      }),
    );

    expect(error).toBeInstanceOf(ObjectGenerationError);
    expect((error as ObjectGenerationError).rawText).toBe(TOP_LEVEL_DUPLICATE.join(''));
    expect((error as ObjectGenerationError).message).toContain('Duplicate key "items" in the object at <root>');
    const bodies = postedBodies();
    expect(bodies).toHaveLength(1);
    expect(bodies[0].tool_choice).toEqual({ type: 'tool', name: 'clip' });
  });

  it('generateObject refuses a forced tool reply that repeats a key inside a nested object, naming where', async () => {
    route({ 'claude-sonnet-4-6': [rawToolTurn('claude-sonnet-4-6', 'clip', NESTED_DUPLICATE)] });

    const error = await rejectionOf(
      generateObject({
        model: 'anthropic:claude-sonnet-4-6',
        schema: clipSchema,
        schemaName: 'clip',
        prompt: 'List the items.',
        maxRetries: 0,
        fallbackProviders: [],
      }),
    );

    expect(error).toBeInstanceOf(ObjectGenerationError);
    expect((error as ObjectGenerationError).rawText).toBe(NESTED_DUPLICATE.join(''));
    expect((error as ObjectGenerationError).message).toContain('Duplicate key "frames" in the object at items[0]');
  });

  it('generateObject asks again after a repeated key, naming it, and returns the next reply\'s object', async () => {
    route({
      'claude-sonnet-4-6': [
        rawToolTurn('claude-sonnet-4-6', 'clip', TOP_LEVEL_DUPLICATE),
        rawToolTurn('claude-sonnet-4-6', 'clip', ['{"items":[{"id":"a"},{"id":"b"},{"id":"c"}]}']),
      ],
    });

    const result = await generateObject({
      model: 'anthropic:claude-sonnet-4-6',
      schema: clipSchema,
      schemaName: 'clip',
      prompt: 'List the items.',
      fallbackProviders: [],
    });

    expect(result.object.items.map((item) => item.id)).toEqual(['a', 'b', 'c']);
    const bodies = postedBodies();
    expect(bodies).toHaveLength(2);
    expect(JSON.stringify(bodies[1].messages)).toContain('Duplicate key');
  });

  it('generateObject returns a clean forced tool reply\'s object, and its text is the joined input byte for byte', async () => {
    const written = ['{ "items": [ {"id": "a"},', '\n  {"id": "b", "frames": [1, 2]} ],', ' "scores": {"a": 1} }'];
    route({ 'claude-sonnet-4-6': [rawToolTurn('claude-sonnet-4-6', 'clip', written)] });

    const result = await generateObject({
      model: 'anthropic:claude-sonnet-4-6',
      schema: clipSchema,
      schemaName: 'clip',
      prompt: 'List the items.',
      fallbackProviders: [],
    });

    expect(result.object).toEqual({ items: [{ id: 'a' }, { id: 'b', frames: [1, 2] }], scores: { a: 1 } });
    expect(result.text).toBe(written.join(''));
    expect(result.finishReason).toBe('stop');
  });

  it('generateObject on the JSON output format keeps the text answer as written', async () => {
    const written = '{ "answer": "ok" }';
    route({ 'claude-sonnet-5-5': [textTurn('claude-sonnet-5-5', written)] });

    const result = await generateObject({
      model: 'anthropic:claude-sonnet-5-5',
      schema: z.object({ answer: z.string() }),
      prompt: 'Answer with ok.',
      fallbackProviders: [],
    });

    expect(result.object).toEqual({ answer: 'ok' });
    expect(result.text).toBe(written);
    expect(postedBodies()[0].output_config.format.type).toBe('json_schema');
  });

  it('a GMI session send refuses a forced tool reply that repeats a key: the error carries the raw input, and the session keeps nothing of the turn', async () => {
    route({ 'claude-sonnet-4-6': [rawToolTurn('claude-sonnet-4-6', 'clip', TOP_LEVEL_DUPLICATE)] });
    const session = agent({ runtime: 'gmi', provider: 'anthropic', model: 'claude-sonnet-4-6', memory: false, fallbackProviders: [] }).session(
      'forced-duplicate',
    );

    const error = await rejectionOf(session.send('List the items.', { responseSchema: clipSchema, schemaName: 'clip' }));

    expect(error).toBeInstanceOf(ObjectGenerationError);
    expect((error as ObjectGenerationError).rawText).toBe(TOP_LEVEL_DUPLICATE.join(''));
    expect((error as ObjectGenerationError).message).toContain('Duplicate key "items" in the object at <root>');
    expect(postedBodies()).toHaveLength(1);
    expect(session.messages()).toEqual([]);
  });
});

describe('generateObject per-leg Anthropic schema cache floor on the wire', () => {
  it('strips the auto schema breakpoint below the model floor while keeping explicit caller system breakpoints', async () => {
    route({ 'claude-sonnet-5-5': [textTurn('claude-sonnet-5-5', '{"answer":"ok"}')] });

    const result = await generateObject({
      model: 'anthropic:claude-sonnet-5-5',
      schema: z.object({ answer: z.string() }),
      system: [
        { text: 'Short caller block.', cacheBreakpoint: true },
        { text: 'Dynamic note.' },
      ],
      prompt: 'Answer ok.',
      fallbackProviders: [],
    });

    expect(result.object).toEqual({ answer: 'ok' });
    const [body] = postedBodies();
    const system = body.system as Json[];
    expect(Array.isArray(system)).toBe(true);
    expect(system[0].cache_control).toEqual({ type: 'ephemeral' });
    expect(system[2].text).toContain('JSON Schema');
    expect(system[2].cache_control).toBeUndefined();
  });

  it('retains the auto schema breakpoint on Sonnet 4.6 when the forced schema tool + system prefix clears the 1,024-token floor', async () => {
    // Record schema routes to a forced tool on Sonnet 4.6. System + schema text alone
    // sits below 2,048 chars (1,024 tokens at 2 chars/token), while wire tools + system clears it.
    const extraFields = Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [
        `criterion_evaluation_field_${String(i).padStart(2, '0')}`,
        z.string().optional(),
      ]),
    );
    const richRecordSchema = z.object({
      scores: z.record(z.string(), z.number()),
      ...extraFields,
    });
    route({ 'claude-sonnet-4-6': [toolTurn('claude-sonnet-4-6', 'scores', { scores: { a: 1 } })] });

    const result = await generateObject({
      model: 'anthropic:claude-sonnet-4-6',
      schema: richRecordSchema,
      schemaName: 'scores',
      system: [
        { text: 'Short caller rubric.', cacheBreakpoint: true },
        { text: 'Dynamic note.' },
      ],
      prompt: 'Score a.',
      fallbackProviders: [],
    });

    expect(result.object).toEqual({ scores: { a: 1 } });
    const [body] = postedBodies();
    expect(Array.isArray(body.tools)).toBe(true);
    const system = body.system as Json[];
    const systemChars = system.reduce((sum, block) => sum + String(block.text ?? '').length, 0);
    expect(systemChars).toBeLessThan(2048);
    expect(JSON.stringify(body.tools).length + systemChars).toBeGreaterThanOrEqual(2048);
    expect(system[0].cache_control).toEqual({ type: 'ephemeral' });
    expect(system[2].text).toContain('JSON Schema');
    expect(system[2].cache_control).toEqual({ type: 'ephemeral' });
  });

  it('evaluates the schema floor per leg so Haiku 4.5 primary failing over to Sonnet 5.5 retains the schema breakpoint on the fallback leg', async () => {
    // ~1,500-char rubric + ~180-char schema: below Haiku 4.5's 4,096 floor (8,192 chars),
    // but above Sonnet 5.5's 512 floor (1,024 chars).
    route({
      'claude-haiku-4-5-20251001': [refusalTurn('claude-haiku-4-5-20251001')],
      'claude-sonnet-5-5': [textTurn('claude-sonnet-5-5', '{"answer":"ok"}')],
    });

    const result = await generateObject({
      model: 'anthropic:claude-haiku-4-5-20251001',
      schema: z.object({ answer: z.string() }),
      system: [
        { text: 'Detailed grading rubric. '.repeat(60), cacheBreakpoint: true },
        { text: 'Dynamic note.' },
      ],
      cache: { tail: false },
      prompt: 'Answer ok.',
      fallbackProviders: [{ provider: 'anthropic', model: 'claude-sonnet-5-5' }],
    });

    expect(result.object).toEqual({ answer: 'ok' });
    const [primaryBody, fallbackBody] = postedBodies();
    expect(primaryBody.model).toBe('claude-haiku-4-5-20251001');
    expect(fallbackBody.model).toBe('claude-sonnet-5-5');

    // Primary leg (Haiku 4.5, 4,096 floor): drops the auto schema breakpoint, keeps caller's block 0.
    const primarySystem = primaryBody.system as Json[];
    expect(primarySystem[0].cache_control).toEqual({ type: 'ephemeral' });
    expect(primarySystem[2].cache_control).toBeUndefined();

    // Fallback leg (Sonnet 5.5, 512 floor): retains the schema breakpoint AND caller's block 0.
    const fallbackSystem = fallbackBody.system as Json[];
    expect(fallbackSystem[0].cache_control).toEqual({ type: 'ephemeral' });
    expect(fallbackSystem[2].cache_control).toEqual({ type: 'ephemeral' });
  });

  it('honors explicit schemaCacheTtl even when system + schema sits below the floor', async () => {
    route({ 'claude-sonnet-5-5': [textTurn('claude-sonnet-5-5', '{"answer":"ok"}')] });

    const result = await generateObject({
      model: 'anthropic:claude-sonnet-5-5',
      schema: z.object({ answer: z.string() }),
      system: [{ text: 'Short caller block.' }],
      schemaCacheTtl: '1h',
      prompt: 'Answer ok.',
      fallbackProviders: [],
    });

    expect(result.object).toEqual({ answer: 'ok' });
    const [body] = postedBodies();
    const system = body.system as Json[];
    expect(system[1].text).toContain('JSON Schema');
    expect(system[1].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
  });
});
