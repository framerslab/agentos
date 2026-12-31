/**
 * @file generateObject.test.ts
 * Tests for the Zod-validated structured output generation API.
 *
 * Mocks the underlying model resolution and provider layer to exercise
 * JSON extraction, schema validation, retry logic, and error propagation
 * without hitting real LLM endpoints.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { z } from 'zod';
import { z as z3 } from 'zod/v3';

// ---------------------------------------------------------------------------
// Mock setup — hoist provider mocks so they're available before imports
// ---------------------------------------------------------------------------

const hoisted = vi.hoisted(() => {
  const generateCompletion = vi.fn();
  const getProvider = vi.fn(() => ({ generateCompletion }));
  const createProviderManager = vi.fn(async () => ({ getProvider }));
  return {
    generateCompletion,
    getProvider,
    createProviderManager,
  };
});

vi.mock('../../model.js', () => ({
  resolveModelOption: vi.fn(() => ({ providerId: 'openai', modelId: 'gpt-4o' })),
  resolveProvider: vi.fn(() => ({ providerId: 'openai', modelId: 'gpt-4o', apiKey: 'test-key' })),
  createProviderManager: hoisted.createProviderManager,
}));

import { generateObject, ObjectGenerationError } from '../generateObject.js';
import { globalLLMProviderHealth } from '../../../core/safety/LLMProviderHealthRegistry.js';
import type { ModelUsage } from '../../../core/llm/providers/IProvider.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Creates a mock completion response whose assistant message contains `text`.
 */
function mockResponse(
  text: string,
  usage: ModelUsage = { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
) {
  return {
    modelId: 'gpt-4o',
    usage,
    choices: [
      {
        message: { role: 'assistant', content: text },
        finishReason: 'stop',
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('generateObject', () => {
  const personSchema = z.object({
    name: z.string(),
    age: z.number(),
  });

  beforeEach(() => {
    hoisted.generateCompletion.mockReset();
  });

  it.each([
    ['object', z3.object({ items: z3.array(z3.object({ key: z3.string() })) })],
    ['top-level array', z3.array(z3.string())],
  ] as const)('rejects a Zod 3 %s before calling the provider', async (_, schema) => {
    hoisted.generateCompletion.mockResolvedValue(mockResponse('{"items":[]}'));
    await expect(generateObject({
      schema: schema as unknown as z.ZodType,
      prompt: 'List the items',
      maxRetries: 0,
    })).rejects.toThrow(/Zod 3.*Zod 4/);
    expect(hoisted.generateCompletion).not.toHaveBeenCalled();
  });

  it('rejects a bare Zod shape before calling the provider', async () => {
    await expect(generateObject({
      schema: { name: z.string() },
      prompt: 'List the items',
      maxRetries: 0,
    })).rejects.toThrow(/Zod 4 schema/);
    expect(hoisted.generateCompletion).not.toHaveBeenCalled();
  });

  it('accepts an unconstrained JSON Schema', async () => {
    hoisted.generateCompletion.mockResolvedValue(mockResponse('{"items":[]}'));
    const result = await generateObject({ schema: {}, prompt: 'List the items' });
    expect(result.object).toEqual({ items: [] });
  });

  it('parses valid JSON and validates against the Zod schema', async () => {
    hoisted.generateCompletion.mockResolvedValue(
      mockResponse('{"name": "Alice", "age": 28}'),
    );

    const result = await generateObject({
      schema: personSchema,
      prompt: 'Extract person info',
    });

    expect(result.object).toEqual({ name: 'Alice', age: 28 });
    expect(result.provider).toBe('openai');
    expect(result.model).toBe('gpt-4o');
    expect(result.finishReason).toBe('stop');
    expect(result.usage.totalTokens).toBe(15);
  });

  it('forwards effort through generateText to the provider options', async () => {
    hoisted.generateCompletion.mockResolvedValue(mockResponse('{"name": "Alice", "age": 28}'));

    await generateObject({
      schema: personSchema,
      prompt: 'Extract person info',
      effort: 'max',
    });

    // generateText calls provider.generateCompletion(modelId, messages, options);
    // without the generateObject -> generateText effort forward, options.effort is undefined.
    const callArgs = hoisted.generateCompletion.mock.calls[0];
    const providerOptions = callArgs[2] as { effort?: string };
    expect(providerOptions.effort).toBe('max');
  });

  it('forwards thinking through generateText to the provider options', async () => {
    hoisted.generateCompletion.mockResolvedValue(mockResponse('{"name": "Alice", "age": 28}'));

    await generateObject({
      schema: personSchema,
      prompt: 'Extract person info',
      thinking: false,
    });

    // Without the forward, a structured call on a model that thinks by default
    // (Sonnet 5.5) cannot turn thinking off and spends its JSON budget on it.
    const callArgs = hoisted.generateCompletion.mock.calls[0];
    const providerOptions = callArgs[2] as { thinking?: unknown };
    expect(providerOptions.thinking).toBe(false);
  });

  it('forwards sessionId from generateObject through generateText to the provider options', async () => {
    hoisted.generateCompletion.mockResolvedValue(mockResponse('{"name": "Alice", "age": 28}'));

    await generateObject({
      schema: personSchema,
      prompt: 'Extract person info',
      sessionId: 'bp-1234',
    });

    // Same forwarding contract as effort/cache: generateObject -> generateText
    // -> ModelCompletionOptions.sessionId (OpenRouter emits it as session_id
    // for provider sticky routing; other providers ignore it).
    const callArgs = hoisted.generateCompletion.mock.calls[0];
    const providerOptions = callArgs[2] as { sessionId?: string };
    expect(providerOptions.sessionId).toBe('bp-1234');
  });

  it('forwards maxAttempts and onAttempt through generateText to the provider options', async () => {
    hoisted.generateCompletion.mockResolvedValue(mockResponse('{"name": "Alice", "age": 28}'));
    const onAttempt = vi.fn();

    await generateObject({
      schema: personSchema,
      prompt: 'Extract person info',
      maxAttempts: 1,
      onAttempt,
    });

    // generateObject -> generateText -> ModelCompletionOptions: the call's attempt
    // count and its report reach the provider, which counts and reports each request.
    expect(hoisted.generateCompletion).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ maxAttempts: 1, onAttempt }),
    );
  });

  it("honors an explicit schemaCacheTtl of '5m' on a string system (block emission, default-TTL marker)", async () => {
    hoisted.generateCompletion.mockResolvedValue(mockResponse('{"name": "Alice", "age": 28}'));

    await generateObject({
      schema: personSchema,
      system: 'You extract people.',
      prompt: 'Extract person info',
      schemaCacheTtl: '5m',
    });

    // Explicit '5m' must not fall through to the joined-string branch
    // (which carries no marker at all): the system reaches the provider
    // as blocks whose schema block asks for the default-TTL breakpoint.
    const callArgs = hoisted.generateCompletion.mock.calls[0];
    const messages = callArgs[1] as Array<{ role: string; content: unknown }>;
    const systemMsg = messages.find((m) => m.role === 'system');
    expect(Array.isArray(systemMsg?.content)).toBe(true);
    const blocks = systemMsg?.content as Array<Record<string, unknown>>;
    const schemaBlock = blocks[blocks.length - 1];
    expect(schemaBlock.cache_control).toEqual({ type: 'ephemeral' });
  });

  it('surfaces the source label on the global usage observer event', async () => {
    hoisted.generateCompletion.mockResolvedValue(mockResponse('{"name": "Alice", "age": 28}'));
    const { setGlobalLlmObserver } = await import('../../observers.js');
    const seen: Array<{ source?: string; surface?: string }> = [];
    setGlobalLlmObserver((e) => {
      seen.push({ source: e.source, surface: e.surface });
    });
    try {
      await generateObject({
        schema: personSchema,
        prompt: 'Extract person info',
        source: 'codegen_tool',
      });
      expect(seen.some((e) => e.source === 'codegen_tool')).toBe(true);
    } finally {
      setGlobalLlmObserver(null);
    }
  });

  it('forwards usageLedger through generateText and records usage into SqlUsageLedger on every attempt', async () => {
    hoisted.generateCompletion
      .mockResolvedValueOnce(mockResponse('not valid json', { promptTokens: 12, completionTokens: 4, totalTokens: 16 }))
      .mockResolvedValueOnce(mockResponse('{"name": "Alice", "age": 28}', { promptTokens: 18, completionTokens: 6, totalTokens: 24 }));

    const { resolveStorageAdapter } = await import('@framers/sql-storage-adapter');
    const { SqlUsageLedger, getRecordedAgentOSUsage } = await import('../usageLedger.js');
    const db = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3'] });
    try {
      const ledger = new SqlUsageLedger(db);
      const res = await generateObject({
        schema: personSchema,
        prompt: 'Extract person info',
        maxRetries: 1,
        usageLedger: { ledger, sessionId: 'obj-ledger-session', source: 'premise_verifier' },
      });
      expect(res.object).toEqual({ name: 'Alice', age: 28 });

      const agg = await getRecordedAgentOSUsage({ ledger, sessionId: 'obj-ledger-session' });
      expect(agg).toMatchObject({
        calls: 2,
        promptTokens: 30,
        completionTokens: 10,
        totalTokens: 40,
      });
      const events = await ledger.readAll();
      expect(events).toHaveLength(2);
      expect(events.every((e) => e.source === 'premise_verifier' && e.sessionId === 'obj-ledger-session')).toBe(true);
    } finally {
      await db.close();
    }
  });

  it('omits sessionId from provider options when the caller did not set it', async () => {
    hoisted.generateCompletion.mockResolvedValue(mockResponse('{"name": "Alice", "age": 28}'));

    await generateObject({
      schema: personSchema,
      prompt: 'Extract person info',
    });

    const callArgs = hoisted.generateCompletion.mock.calls[0];
    const providerOptions = callArgs[2] as { sessionId?: string };
    expect(providerOptions.sessionId).toBeUndefined();
  });

  it('surfaces fallback.fired when the underlying generateText fell back', async () => {
    globalLLMProviderHealth.reset();
    hoisted.generateCompletion
      .mockRejectedValueOnce(new Error('429 rate limit exceeded'))
      .mockResolvedValueOnce(mockResponse('{"name": "Alice", "age": 28}'));

    process.env.ANTHROPIC_API_KEY = 'test-anthropic-key';
    try {
      const result = await generateObject({ schema: personSchema, prompt: 'Extract person info' });
      expect(result.object).toEqual({ name: 'Alice', age: 28 });
      expect(result.fallback?.fired).toBe(true);
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
      globalLLMProviderHealth.reset();
    }
  });

  it('keeps fallback.fired = true across retries even when the final attempt recovers on the primary', async () => {
    globalLLMProviderHealth.reset();
    hoisted.generateCompletion
      .mockRejectedValueOnce(new Error('429 rate limit exceeded')) // attempt 0 primary fails -> falls back
      .mockResolvedValueOnce(mockResponse('{"name": "NoAge"}')) // attempt 0 fallback: Zod-invalid (missing age)
      .mockResolvedValueOnce(mockResponse('{"name": "Alice", "age": 28}')); // attempt 1 primary: valid

    process.env.ANTHROPIC_API_KEY = 'test-anthropic-key';
    try {
      const result = await generateObject({ schema: personSchema, prompt: 'x' });
      expect(result.object).toEqual({ name: 'Alice', age: 28 });
      // Attempt 0 fell back (degraded) before attempt 1 recovered on the
      // primary; the degradation must stay visible to the caller.
      expect(result.fallback?.fired).toBe(true);
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
      globalLLMProviderHealth.reset();
    }
  });

  it('propagates cacheReadTokens + cacheCreationTokens from the provider', async () => {
    // Anthropic provider surfaces cache_read_input_tokens +
    // cache_creation_input_tokens on every cached call; generateText
    // translates them to cacheReadTokens + cacheCreationTokens on its
    // TokenUsage result. generateObject's accumulator must forward
    // those fields — without this, every generateObject caller sees
    // usage.cacheReadTokens as undefined even on hits, which blinds
    // cost trackers to prompt-cache savings.
    hoisted.generateCompletion.mockResolvedValue(
      mockResponse('{"name": "Cached", "age": 40}', {
        promptTokens: 100,
        completionTokens: 10,
        totalTokens: 110,
        cacheReadInputTokens: 80,
        cacheCreationInputTokens: 20,
      } as unknown as { promptTokens: number; completionTokens: number; totalTokens: number }),
    );

    const result = await generateObject({
      schema: personSchema,
      prompt: 'Extract person info',
    });

    expect(result.usage.cacheReadTokens).toBe(80);
    expect(result.usage.cacheCreationTokens).toBe(20);
  });

  it('accumulates cache tokens across retry attempts', async () => {
    // First attempt: cache miss (writes to cache). Second attempt:
    // cache hit. The aggregated usage should sum both so downstream
    // cost savings math reflects the full call.
    hoisted.generateCompletion
      .mockResolvedValueOnce(
        mockResponse('{"name": "Bad",', {
          promptTokens: 100,
          completionTokens: 5,
          totalTokens: 105,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 90,
        } as unknown as { promptTokens: number; completionTokens: number; totalTokens: number }),
      )
      .mockResolvedValueOnce(
        mockResponse('{"name": "Fixed", "age": 30}', {
          promptTokens: 100,
          completionTokens: 10,
          totalTokens: 110,
          cacheReadInputTokens: 85,
          cacheCreationInputTokens: 0,
        } as unknown as { promptTokens: number; completionTokens: number; totalTokens: number }),
      );

    const result = await generateObject({
      schema: personSchema,
      prompt: 'Extract person info',
    });

    expect(result.object).toEqual({ name: 'Fixed', age: 30 });
    expect(result.usage.cacheReadTokens).toBe(85);
    expect(result.usage.cacheCreationTokens).toBe(90);
  });

  it('sums the 1-hour share of the cache writes across retry attempts', async () => {
    hoisted.generateCompletion
      .mockResolvedValueOnce(
        mockResponse('{"name": "Bad",', {
          promptTokens: 100,
          completionTokens: 5,
          totalTokens: 105,
          cacheCreationInputTokens: 90,
          cacheCreationExtendedInputTokens: 60,
        } as unknown as { promptTokens: number; completionTokens: number; totalTokens: number }),
      )
      .mockResolvedValueOnce(
        mockResponse('{"name": "Fixed", "age": 30}', {
          promptTokens: 100,
          completionTokens: 10,
          totalTokens: 110,
          cacheCreationInputTokens: 10,
          cacheCreationExtendedInputTokens: 5,
        } as unknown as { promptTokens: number; completionTokens: number; totalTokens: number }),
      );

    const result = await generateObject({ schema: personSchema, prompt: 'Extract person info' });

    expect(result.usage.cacheCreationTokens).toBe(100);
    expect(result.usage.cacheCreationExtendedTokens).toBe(65);
  });

  it('leaves cache-token fields undefined when provider does not report them', async () => {
    // OpenAI auto-caches but does not surface per-call counters. The
    // provider's usage has no cacheReadInputTokens; generateObject must
    // NOT invent a zero for that case — callers rely on undefined to
    // decide whether to hide cache UI for the run.
    hoisted.generateCompletion.mockResolvedValue(
      mockResponse('{"name": "NoCache", "age": 25}'),
    );

    const result = await generateObject({
      schema: personSchema,
      prompt: 'Extract person info',
    });

    expect(result.usage.cacheReadTokens).toBeUndefined();
    expect(result.usage.cacheCreationTokens).toBeUndefined();
  });

  it('extracts JSON from code fences when the model wraps output', async () => {
    hoisted.generateCompletion.mockResolvedValue(
      mockResponse('Here is the result:\n```json\n{"name": "Bob", "age": 42}\n```'),
    );

    const result = await generateObject({
      schema: personSchema,
      prompt: 'Extract person info',
    });

    expect(result.object).toEqual({ name: 'Bob', age: 42 });
  });

  it('extracts JSON from bare code fences (no json annotation)', async () => {
    hoisted.generateCompletion.mockResolvedValue(
      mockResponse('```\n{"name": "Carol", "age": 19}\n```'),
    );

    const result = await generateObject({
      schema: personSchema,
      prompt: 'Extract person info',
    });

    expect(result.object).toEqual({ name: 'Carol', age: 19 });
  });

  it('extracts JSON embedded in prose by finding outer braces', async () => {
    hoisted.generateCompletion.mockResolvedValue(
      mockResponse('Sure! The answer is {"name": "Dave", "age": 55} — hope that helps!'),
    );

    const result = await generateObject({
      schema: personSchema,
      prompt: 'Extract person info',
    });

    expect(result.object).toEqual({ name: 'Dave', age: 55 });
  });

  it('retries on malformed JSON then succeeds on the second attempt', async () => {
    // First call returns broken JSON; second returns valid JSON
    hoisted.generateCompletion
      .mockResolvedValueOnce(mockResponse('{"name": "Eve", "age":'))
      .mockResolvedValueOnce(mockResponse('{"name": "Eve", "age": 31}'));

    const result = await generateObject({
      schema: personSchema,
      prompt: 'Extract person info',
      maxRetries: 2,
    });

    expect(result.object).toEqual({ name: 'Eve', age: 31 });
    // Should have been called twice: initial attempt + 1 retry
    expect(hoisted.generateCompletion).toHaveBeenCalledTimes(2);
    // Usage should be aggregated across attempts
    expect(result.usage.totalTokens).toBe(30);
  });

  it('retries on Zod validation failure then succeeds', async () => {
    // First call returns JSON that doesn't match schema (age is a string)
    hoisted.generateCompletion
      .mockResolvedValueOnce(mockResponse('{"name": "Frank", "age": "thirty"}'))
      .mockResolvedValueOnce(mockResponse('{"name": "Frank", "age": 30}'));

    const result = await generateObject({
      schema: personSchema,
      prompt: 'Extract person info',
      maxRetries: 1,
    });

    expect(result.object).toEqual({ name: 'Frank', age: 30 });
    expect(hoisted.generateCompletion).toHaveBeenCalledTimes(2);
  });

  it.each([
    { failure: 'schema validation', text: '{"name": "Frank", "age": "thirty"}' },
    { failure: 'JSON parsing', text: 'This is not JSON at all' },
  ])('reports usage from all attempts when $failure fails', async ({ text }) => {
    hoisted.generateCompletion
      .mockResolvedValueOnce(mockResponse(text, {
        promptTokens: 10, completionTokens: 5, totalTokens: 15, costUSD: 0.125,
      }))
      .mockResolvedValueOnce(mockResponse(text, {
        promptTokens: 20, completionTokens: 6, totalTokens: 26, costUSD: 0.25,
      }))
      .mockResolvedValueOnce(mockResponse(text, {
        promptTokens: 30, completionTokens: 7, totalTokens: 37, costUSD: 0.5,
      }));

    const result = generateObject({ schema: personSchema, prompt: 'Extract person info', maxRetries: 2 });

    await expect(result).rejects.toBeInstanceOf(ObjectGenerationError);
    await expect(result).rejects.toMatchObject({
      usage: { promptTokens: 60, completionTokens: 18, totalTokens: 78, costUSD: 0.875 },
    });
  });

  it('reports usage through the attempt that refused', async () => {
    const refused = mockResponse('', {
      promptTokens: 20, completionTokens: 6, totalTokens: 26, costUSD: 0.25,
    });
    hoisted.generateCompletion
      .mockResolvedValueOnce(mockResponse('{"name": "Frank"}', {
        promptTokens: 10, completionTokens: 5, totalTokens: 15, costUSD: 0.125,
      }))
      .mockResolvedValueOnce({
        ...refused,
        choices: [{ ...refused.choices[0], refusal: 'I cannot answer that request.' }],
      });

    const result = generateObject({ schema: personSchema, prompt: 'Extract person info', maxRetries: 2 });

    await expect(result).rejects.toBeInstanceOf(ObjectGenerationError);
    await expect(result).rejects.toMatchObject({
      refusal: 'I cannot answer that request.',
      usage: { promptTokens: 30, completionTokens: 11, totalTokens: 41, costUSD: 0.375 },
    });
  });

  it('throws ObjectGenerationError after maxRetries exhausted with bad JSON', async () => {
    hoisted.generateCompletion.mockResolvedValue(
      mockResponse('This is not JSON at all'),
    );

    await expect(
      generateObject({
        schema: personSchema,
        prompt: 'Extract person info',
        maxRetries: 1,
      }),
    ).rejects.toThrow(ObjectGenerationError);

    // 1 initial + 1 retry = 2 calls
    expect(hoisted.generateCompletion).toHaveBeenCalledTimes(2);
  });

  it('throws ObjectGenerationError with rawText and validationErrors after schema failures', async () => {
    // Always returns wrong types — age as string
    hoisted.generateCompletion.mockResolvedValue(
      mockResponse('{"name": 123, "age": "young"}'),
    );

    try {
      await generateObject({
        schema: personSchema,
        prompt: 'Extract person info',
        maxRetries: 0,
      });
      // Should not reach here
      expect.unreachable('Should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(ObjectGenerationError);
      const ogErr = err as ObjectGenerationError;
      expect(ogErr.rawText).toBe('{"name": 123, "age": "young"}');
      expect(ogErr.validationErrors).toBeDefined();
    }
  });

  it('uses maxRetries: 2 by default', async () => {
    hoisted.generateCompletion.mockResolvedValue(
      mockResponse('not json'),
    );

    await expect(
      generateObject({
        schema: personSchema,
        prompt: 'Extract person info',
        // maxRetries defaults to 2
      }),
    ).rejects.toThrow(ObjectGenerationError);

    // 1 initial + 2 retries = 3 calls
    expect(hoisted.generateCompletion).toHaveBeenCalledTimes(3);
  });

  it('passes schemaName and schemaDescription through to the system prompt', async () => {
    hoisted.generateCompletion.mockResolvedValue(
      mockResponse('{"name": "Grace", "age": 25}'),
    );

    await generateObject({
      schema: personSchema,
      schemaName: 'PersonRecord',
      schemaDescription: 'A person extracted from text.',
      prompt: 'Extract person info',
    });

    // Verify the system prompt was constructed with schema info by
    // inspecting the first call's messages argument
    const messages = hoisted.generateCompletion.mock.calls[0][1];
    const systemMsg = messages.find((m: Record<string, unknown>) => m.role === 'system');
    expect(systemMsg?.content).toContain('PersonRecord');
    expect(systemMsg?.content).toContain('A person extracted from text.');
    expect(systemMsg?.content).toContain('JSON Schema');
  });

  it('preserves user-supplied system prompt alongside schema instructions', async () => {
    hoisted.generateCompletion.mockResolvedValue(
      mockResponse('{"name": "Hana", "age": 22}'),
    );

    await generateObject({
      schema: personSchema,
      system: 'You are an expert data extractor.',
      prompt: 'Extract person info',
    });

    const messages = hoisted.generateCompletion.mock.calls[0][1];
    const systemMsg = messages.find((m: Record<string, unknown>) => m.role === 'system');
    expect(systemMsg?.content).toContain('You are an expert data extractor.');
    expect(systemMsg?.content).toContain('JSON Schema');
  });

  describe('top-level array schema (envelope wrap)', () => {
    // Regression for the 2026-05-10 user report: passing
    // `schema: z.array(...)` made gpt-4o consistently return
    // `{"<schemaName>":[...]}` (because OpenAI structured-output
    // requires a top-level object) and the bare-array Zod schema
    // rejected it as "expected array, received object". Repro from
    // wilds-ai's import/extract route — now generateObject wraps
    // arrays internally so callers never have to know about the
    // OpenAI quirk.
    const characterSchema = z.array(z.object({ name: z.string() }));

    it('accepts a top-level z.array() schema and unwraps the envelope', async () => {
      hoisted.generateCompletion.mockResolvedValue(
        mockResponse('{"items": [{"name": "Vegeta"}, {"name": "Goku"}]}'),
      );

      const result = await generateObject({
        schema: characterSchema,
        schemaName: 'Characters',
        prompt: 'Extract characters',
      });

      // Caller gets the bare array shape, not the wrapped envelope.
      expect(result.object).toEqual([{ name: 'Vegeta' }, { name: 'Goku' }]);
    });

    it('appends "Envelope" to the schemaName so the LLM returns the wrapped shape', async () => {
      hoisted.generateCompletion.mockResolvedValue(
        mockResponse('{"items": []}'),
      );

      await generateObject({
        schema: characterSchema,
        schemaName: 'Characters',
        prompt: 'Extract',
      });

      const messages = hoisted.generateCompletion.mock.calls[0][1];
      const systemMsg = messages.find((m: Record<string, unknown>) => m.role === 'system');
      // The wrapped envelope's name leaks into the schema instruction
      // so the model knows it's producing an object with `items` not
      // a bare array.
      expect(systemMsg?.content).toContain('CharactersEnvelope');
      expect(systemMsg?.content).toContain('items');
    });

    it('still validates array contents — rejects items that fail the inner schema', async () => {
      // age is a number in the schema; LLM returns a string.
      const peopleSchema = z.array(z.object({ name: z.string(), age: z.number() }));
      hoisted.generateCompletion.mockResolvedValue(
        mockResponse('{"items": [{"name": "X", "age": "not-a-number"}]}'),
      );

      await expect(
        generateObject({
          schema: peopleSchema,
          prompt: 'Extract',
          maxRetries: 0,
        }),
      ).rejects.toThrow(ObjectGenerationError);
    });

    it('does not wrap when the caller already passes z.object({ items: z.array(...) })', async () => {
      // User-supplied envelope shape — no double-wrapping; result
      // surfaces as-is.
      const wrappedSchema = z.object({ items: z.array(z.string()) });
      hoisted.generateCompletion.mockResolvedValue(
        mockResponse('{"items": ["a", "b"]}'),
      );

      const result = await generateObject({
        schema: wrappedSchema,
        prompt: 'Extract',
      });

      expect(result.object).toEqual({ items: ['a', 'b'] });
    });
  });

  it('accepts SystemContentBlock[] and preserves caller cache breakpoints', async () => {
    hoisted.generateCompletion.mockResolvedValue(
      mockResponse('{"name": "Iris", "age": 33}'),
    );

    await generateObject({
      schema: personSchema,
      system: [
        { text: 'You are an expert data extractor.', cacheBreakpoint: true },
        { text: 'Focus on the latest document.' },
      ],
      prompt: 'Extract person info',
    });

    // When SystemContentBlock[] is passed, generateText converts it to a
    // content parts array with cache_control on cached blocks. Verify the
    // caller's cache breakpoint survived and the schema block was appended.
    const messages = hoisted.generateCompletion.mock.calls[0][1];
    const systemMsg = messages.find((m: Record<string, unknown>) => m.role === 'system');
    const parts = systemMsg?.content as Array<Record<string, unknown>>;
    expect(Array.isArray(parts)).toBe(true);
    expect(parts[0]).toMatchObject({
      type: 'text',
      text: 'You are an expert data extractor.',
      cache_control: { type: 'ephemeral' },
    });
    expect(parts[1]).toMatchObject({ type: 'text', text: 'Focus on the latest document.' });
    expect(parts[1]).not.toHaveProperty('cache_control');
    // Trailing schema block must be present AND cached so repeat calls with
    // the same schema hit the cache.
    const last = parts[parts.length - 1];
    expect(last.text).toContain('JSON Schema');
    expect(last).toMatchObject({ cache_control: { type: 'ephemeral' } });
  });

  it('threads cacheTtl 1h through to the converted cache_control', async () => {
    hoisted.generateCompletion.mockResolvedValue(
      mockResponse('{"name": "Iris", "age": 33}'),
    );

    await generateObject({
      schema: personSchema,
      system: [
        { text: 'Stable session prefix.', cacheBreakpoint: true, cacheTtl: '1h' },
        { text: 'Dynamic per-turn state.' },
      ],
      prompt: 'Extract person info',
    });

    const messages = hoisted.generateCompletion.mock.calls[0][1];
    const systemMsg = messages.find((m: Record<string, unknown>) => m.role === 'system');
    const parts = systemMsg?.content as Array<Record<string, unknown>>;
    // The 1h TTL rides the cache_control marker so a slow-cadence prefix stays
    // cached across human-paced turns instead of expiring at 5 minutes.
    expect(parts[0]).toMatchObject({
      type: 'text',
      text: 'Stable session prefix.',
      cache_control: { type: 'ephemeral', ttl: '1h' },
    });
    expect(parts[1]).not.toHaveProperty('cache_control');
  });

  describe('provider-specific structured-output routing (2026-05-28)', () => {
    // Before this slice, only openai got native structured-output via the
    // strict `json_schema` response_format. Anthropic / Gemini fell through
    // to prompt-only enforcement — strict Zod schemas with .refine()
    // invariants reliably failed structured output even with retries
    // because the model was not actually constrained. generateObject now
    // routes through buildResponseFormat() for anthropic + gemini so the
    // provider implementation receives the native structured-output payload
    // (anthropic forced tool_use, gemini responseSchema).

    it('forwards anthropic forced tool_use payload to provider for anthropic models', async () => {
      const { resolveModelOption } = await import('../../model.js');
      vi.mocked(resolveModelOption).mockReturnValueOnce({
        providerId: 'anthropic',
        modelId: 'claude-sonnet-4-6',
      });
      hoisted.generateCompletion.mockResolvedValueOnce(
        mockResponse('{"name": "Z", "age": 1}'),
      );

      await generateObject({
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
        schema: personSchema,
        schemaName: 'PersonInfo',
        prompt: 'Extract',
      });

      const args = hoisted.generateCompletion.mock.calls[0][2];
      expect(args.responseFormat).toMatchObject({
        _agentosUseToolForStructuredOutput: true,
        tool: {
          name: 'PersonInfo',
          input_schema: expect.objectContaining({ type: 'object' }),
        },
      });
    });

    it('routes Fable to the JSON output format marker (route json_schema), never a forced tool', async () => {
      // Claude Fable rejects a forced tool_choice at the API level
      // ("tool_choice forces tool use is not compatible with this model") and
      // has the native JSON output format, so the marker rides with route
      // json_schema and the provider sends output_config.format; the result
      // text is extractJson + safeParse'd in the retry loop as on every provider.
      const { resolveModelOption } = await import('../../model.js');
      vi.mocked(resolveModelOption).mockReturnValueOnce({
        providerId: 'anthropic',
        modelId: 'claude-fable-5',
      });
      hoisted.generateCompletion.mockResolvedValueOnce(
        mockResponse('{"name": "F", "age": 5}'),
      );

      const { object } = await generateObject({
        provider: 'anthropic',
        model: 'claude-fable-5',
        schema: personSchema,
        schemaName: 'PersonInfo',
        prompt: 'Extract',
      });

      const args = hoisted.generateCompletion.mock.calls[0][2];
      expect(args.responseFormat).toMatchObject({ _agentosUseToolForStructuredOutput: true, route: 'json_schema' });
      expect(object).toEqual({ name: 'F', age: 5 });
    });

    it('forwards Gemini responseSchema payload to provider for gemini models', async () => {
      const { resolveModelOption } = await import('../../model.js');
      vi.mocked(resolveModelOption).mockReturnValueOnce({
        providerId: 'gemini',
        modelId: 'gemini-2.5-pro',
      });
      hoisted.generateCompletion.mockResolvedValueOnce(
        mockResponse('{"name": "Y", "age": 2}'),
      );

      await generateObject({
        provider: 'gemini',
        model: 'gemini-2.5-pro',
        schema: personSchema,
        prompt: 'Extract',
      });

      const args = hoisted.generateCompletion.mock.calls[0][2];
      expect(args.responseFormat).toMatchObject({
        type: 'json_object',
        _gemini: { responseSchema: expect.objectContaining({ type: 'object' }) },
      });
    });

    it('keeps OpenAI strict json_schema payload for openai models (regression check)', async () => {
      const { resolveModelOption } = await import('../../model.js');
      vi.mocked(resolveModelOption).mockReturnValueOnce({
        providerId: 'openai',
        modelId: 'gpt-4o',
      });
      hoisted.generateCompletion.mockResolvedValueOnce(
        mockResponse('{"name": "X", "age": 3}'),
      );

      await generateObject({
        schema: personSchema,
        schemaName: 'PersonInfo',
        prompt: 'Extract',
      });

      const args = hoisted.generateCompletion.mock.calls[0][2];
      expect(args.responseFormat).toMatchObject({
        type: 'json_schema',
        json_schema: { name: 'PersonInfo', strict: true },
      });
    });

    it('upgrades openrouter to strict json_schema when the schema is strict-compatible (regression check)', async () => {
      // Pre-0.9.113 this asserted json_object; the schema-enforced OpenRouter
      // structured-output change routes strict-compatible schemas through the
      // OpenAI-shaped json_schema payload (with require_parameters routing at
      // the provider layer). Strict-INcompatible schemas (e.g. z.record) still
      // degrade to json_object — covered by responseFormatForProvider.test.ts.
      const { resolveModelOption } = await import('../../model.js');
      vi.mocked(resolveModelOption).mockReturnValueOnce({
        providerId: 'openrouter',
        modelId: 'anthropic/claude-sonnet-4-6',
      });
      hoisted.generateCompletion.mockResolvedValueOnce(
        mockResponse('{"name": "W", "age": 4}'),
      );

      await generateObject({
        provider: 'openrouter',
        model: 'anthropic/claude-sonnet-4-6',
        schema: personSchema,
        prompt: 'Extract',
      });

      const args = hoisted.generateCompletion.mock.calls[0][2];
      expect(args.responseFormat).toMatchObject({ type: 'json_schema' });
      expect(args.responseFormat.json_schema.strict).toBe(true);
    });
  });

  describe('truncation-aware retry (finishReason: length)', () => {
    // A response cut off at the output-token limit produces unterminated JSON;
    // extractJson throws, and the legacy retry re-ran with the SAME budget →
    // it truncated again → exhausted → ObjectGenerationError. generateObject
    // now detects finishReason 'length' and ESCALATES maxTokens on the next
    // attempt (the provider layer clamps it to the model's real ceiling), so a
    // truncated structured-output call self-heals instead of hard-failing.
    function truncatedResponse(text: string) {
      return {
        modelId: 'gpt-4o',
        usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
        choices: [{ message: { role: 'assistant', content: text }, finishReason: 'length' }],
      };
    }

    it('escalates the token budget after a truncated attempt, then succeeds', async () => {
      hoisted.generateCompletion
        .mockResolvedValueOnce(truncatedResponse('{"name": "Eve", "age":')) // cut off mid-JSON
        .mockResolvedValueOnce(mockResponse('{"name": "Eve", "age": 31}')); // complete

      const result = await generateObject({
        schema: personSchema,
        prompt: 'Extract person info',
        maxRetries: 2,
      });

      expect(result.object).toEqual({ name: 'Eve', age: 31 });
      const firstBudget = hoisted.generateCompletion.mock.calls[0][2].maxTokens as number;
      const secondBudget = hoisted.generateCompletion.mock.calls[1][2].maxTokens as number;
      expect(secondBudget).toBeGreaterThan(firstBudget);
    });

    it.each([
      [50_000, 64_000],
      [80_000, 80_000],
    ])('asks again for a reply cut at a budget of %i tokens with %i, never with less', async (maxTokens, retried) => {
      hoisted.generateCompletion
        .mockResolvedValueOnce(truncatedResponse('{"name": "Eve", "age":'))
        .mockResolvedValueOnce(mockResponse('{"name": "Eve", "age": 31}'));

      await generateObject({ schema: personSchema, prompt: 'Extract person info', maxTokens, maxRetries: 2 });

      expect(hoisted.generateCompletion.mock.calls.map(([, , options]) => options.maxTokens)).toEqual([maxTokens, retried]);
    });

    it('sizes the first budget of a GPT-6 model with room for its reasoning on top', async () => {
      const { resolveModelOption } = await import('../../model.js');
      const firstBudgetOn = async (modelId: string): Promise<number> => {
        vi.mocked(resolveModelOption).mockReturnValueOnce({ providerId: 'openai', modelId });
        hoisted.generateCompletion.mockResolvedValueOnce(mockResponse('{"name": "Eve", "age": 31}'));
        await generateObject({ schema: personSchema, prompt: 'Extract person info' });
        return hoisted.generateCompletion.mock.calls.at(-1)![2].maxTokens as number;
      };

      expect(await firstBudgetOn('gpt-6.2-sol')).toBe((await firstBudgetOn('gpt-4.1')) + 1024);
    });

    it.each(['stop', 'content_filter'])('keeps the budget on a parse failure with finishReason %s', async (finishReason) => {
      const first = mockResponse('{"name": "Eve", "age":');
      first.choices[0].finishReason = finishReason;
      hoisted.generateCompletion
        .mockResolvedValueOnce(first)
        .mockResolvedValueOnce(mockResponse('{"name": "Eve", "age": 31}'));

      await generateObject({ schema: personSchema, prompt: 'Extract person info', maxRetries: 2 });

      const firstBudget = hoisted.generateCompletion.mock.calls[0][2].maxTokens as number;
      const secondBudget = hoisted.generateCompletion.mock.calls[1][2].maxTokens as number;
      expect(secondBudget).toBe(firstBudget);
    });
  });
});

describe('generateObject fallback-leg responseFormat rebuild (2026-07-07)', () => {
  beforeEach(() => {
    hoisted.generateCompletion.mockReset();
    globalLLMProviderHealth.reset();
  });

  it('record schema, anthropic primary down -> openai leg gets json_object and output parses', async () => {
    const { resolveModelOption, resolveProvider } = await import('../../model.js');
    // Echo the requested provider/model through resolution so the anthropic
    // primary and the openai leg each resolve as themselves.
    vi.mocked(resolveModelOption).mockImplementation(
      (opts: { provider?: string; model?: string }) => ({
        providerId: opts?.provider ?? 'openai',
        modelId: opts?.model ?? 'gpt-4o',
      }),
    );
    vi.mocked(resolveProvider).mockImplementation(
      (providerId: string, modelId: string) => ({
        providerId,
        modelId: modelId || 'default-model',
        apiKey: 'test-key',
      }),
    );
    try {
      hoisted.generateCompletion.mockImplementation(async (modelId: string) => {
        if (modelId === 'gpt-4o-mini') {
          return mockResponse('{"palette": {"primary": "#aabbcc"}}');
        }
        throw new Error('503 overloaded');
      });
      // z.record lowers to a schema-valued additionalProperties -> fails the
      // strict gate on the openai leg -> json_object degrade (the exact
      // MechanicsComposition shape from the 2026-07-07 incident).
      const schema = z.object({ palette: z.record(z.string(), z.string()) });

      const result = await generateObject({
        provider: 'anthropic',
        model: 'claude-opus-4-8',
        prompt: 'Compose',
        schema,
        fallbackProviders: [{ provider: 'openai', model: 'gpt-4o-mini' }],
        maxRetries: 0,
      });

      expect(result.object).toEqual({ palette: { primary: '#aabbcc' } });
      const calls = hoisted.generateCompletion.mock.calls as unknown[][];
      // The primary carried the forced-tool marker: a record schema is outside the JSON output format, and Opus 4.8
      // accepts a forced tool choice, so the non-strict forced tool carries it as it did before the format…
      const primaryOptions = (calls.find((c) => c[0] === 'claude-opus-4-8')?.[2] ?? {}) as {
        responseFormat?: Record<string, unknown>;
      };
      expect(primaryOptions.responseFormat).toMatchObject({ _agentosUseToolForStructuredOutput: true, route: 'forced_tool' });
      // …and the openai LEG was rebuilt to json_object (record schema fails
      // the strict gate), NOT the verbatim anthropic marker.
      const legOptions = (calls.find((c) => c[0] === 'gpt-4o-mini')?.[2] ?? {}) as {
        responseFormat?: Record<string, unknown>;
      };
      expect(legOptions.responseFormat).toEqual({ type: 'json_object' });
    } finally {
      vi.mocked((await import('../../model.js')).resolveModelOption).mockImplementation(() => ({
        providerId: 'openai',
        modelId: 'gpt-4o',
      }));
      vi.mocked((await import('../../model.js')).resolveProvider).mockImplementation(() => ({
        providerId: 'openai',
        modelId: 'gpt-4o',
        apiKey: 'test-key',
      }));
      globalLLMProviderHealth.reset();
    }
  });
});

describe('string-encoded container repair', () => {
  // Claude's tool-use / structured-output path intermittently DOUBLE-ENCODES
  // a nested container — `{"verdicts": "[{...}]"}` instead of
  // `{"verdicts": [{...}]}` — most often on long, deeply nested payloads.
  // The JSON extracts fine, Zod rejects `expected array, received string`
  // on every attempt, and the call burns its full retry budget for nothing:
  // the 2026-07-10..16 outage where every wilds converge chain exhausted on
  // visual_evidence_missing was exactly this shape.
  const verdictsSchema = z.object({
    verdicts: z.array(z.object({ trackId: z.string(), verdict: z.string() })),
  });

  beforeEach(() => {
    hoisted.generateCompletion.mockReset();
  });

  it('repairs a container field the model double-encoded as a JSON string, without burning a retry', async () => {
    hoisted.generateCompletion.mockResolvedValue(
      mockResponse('{"verdicts":"[{\\"trackId\\":\\"hud_renders\\",\\"verdict\\":\\"red\\"}]"}'),
    );

    const result = await generateObject({
      schema: verdictsSchema,
      prompt: 'grade the tracks',
    });

    expect(result.object.verdicts).toEqual([{ trackId: 'hud_renders', verdict: 'red' }]);
    expect(hoisted.generateCompletion).toHaveBeenCalledTimes(1);
  });

  it('repairs a nested string-encoded OBJECT as well', async () => {
    const schema = z.object({ meta: z.object({ tags: z.array(z.string()) }) });
    hoisted.generateCompletion.mockResolvedValue(
      mockResponse('{"meta":"{\\"tags\\":[\\"a\\",\\"b\\"]}"}'),
    );

    const result = await generateObject({ schema, prompt: 'x' });

    expect(result.object.meta.tags).toEqual(['a', 'b']);
  });

  it('a string that is not JSON for the expected container still retries as before', async () => {
    hoisted.generateCompletion
      .mockResolvedValueOnce(mockResponse('{"verdicts":"not json at all"}'))
      .mockResolvedValueOnce(
        mockResponse('{"verdicts":[{"trackId":"a","verdict":"green"}]}'),
      );

    const result = await generateObject({
      schema: verdictsSchema,
      prompt: 'x',
      maxRetries: 1,
    });

    expect(result.object.verdicts[0]?.trackId).toBe('a');
    expect(hoisted.generateCompletion).toHaveBeenCalledTimes(2);
  });

  it('surfaces the INNER validation error when the unwrapped container still fails', async () => {
    // The residual failure class: the unwrap works, but the content inside
    // the string was genuinely invalid (here: a verdict outside the enum).
    // The retry feedback and the terminal error must carry the inner issue,
    // not the misleading pre-repair "expected array, received string".
    const verdictsSchema2 = z.object({
      verdicts: z.array(
        z.object({ trackId: z.string(), verdict: z.enum(['green', 'yellow', 'red']) }),
      ),
    });
    hoisted.generateCompletion.mockResolvedValue(
      mockResponse('{"verdicts":"[{\\"trackId\\":\\"t\\",\\"verdict\\":\\"purple\\"}]"}'),
    );

    const err = await generateObject({
      schema: verdictsSchema2,
      prompt: 'x',
      maxRetries: 1,
    }).then(
      () => null,
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(ObjectGenerationError);
    const issues = (err as ObjectGenerationError).validationErrors?.issues ?? [];
    const paths = issues.map((i) => i.path.join('.'));
    expect(paths.some((p) => p.startsWith('verdicts.0.verdict'))).toBe(true);
    expect(issues.some((i) => i.message.includes('received string'))).toBe(false);
  });

  it('an unrepairable string still exhausts retries into ObjectGenerationError', async () => {
    hoisted.generateCompletion.mockResolvedValue(mockResponse('{"verdicts":"nope"}'));

    await expect(
      generateObject({ schema: verdictsSchema, prompt: 'x', maxRetries: 0 }),
    ).rejects.toThrow(ObjectGenerationError);
  });

  it('names the container-as-string mistake in the retry feedback when the inner string does not parse', async () => {
    const verdictsSchema2 = z.object({
      verdicts: z.array(z.object({ trackId: z.string(), verdict: z.string() })),
    });
    hoisted.generateCompletion
      // Complete outer JSON; the quoted inner content is broken JSON, so the
      // in-place repair declines and the call must burn a retry — with a
      // feedback line that names the exact mistake.
      .mockResolvedValueOnce(mockResponse('{"verdicts":"[{ broken"}'))
      .mockResolvedValueOnce(
        mockResponse('{"verdicts":[{"trackId":"t","verdict":"green"}]}'),
      );

    const result = await generateObject({
      schema: verdictsSchema2,
      prompt: 'x',
      maxRetries: 1,
    });

    expect(result.object).toEqual({ verdicts: [{ trackId: 't', verdict: 'green' }] });
    expect(hoisted.generateCompletion).toHaveBeenCalledTimes(2);
    const secondCall = JSON.stringify(hoisted.generateCompletion.mock.calls[1]);
    expect(secondCall).toContain('NEVER a quoted or stringified JSON value');
    expect(secondCall).toContain('verdicts');
  });
});

describe('generateObject — the schema text carries the Zod size checks (2026-10-03)', () => {
  // Provider structured-output modes accept different JSON Schema keyword
  // subsets, so the payload lowering drops every size check. On the
  // prompt-only path (Anthropic models that reject a forced tool_choice) the
  // schema text in the system prompt is the only place the model can learn a
  // limit; without it a reply over any `.max()` failed validation on every
  // attempt (the wilds design contract, 15 of 46 fast passes in 2026-09).
  const boundedSchema = z.object({
    title: z.string().max(40),
    tags: z.array(z.string()).min(1).max(3),
  });

  beforeEach(() => {
    hoisted.generateCompletion.mockReset();
  });

  function systemText(): string {
    const messages = hoisted.generateCompletion.mock.calls[0][1];
    const systemMsg = messages.find((m: Record<string, unknown>) => m.role === 'system');
    const content = systemMsg?.content;
    return typeof content === 'string' ? content : JSON.stringify(content);
  }

  it('the JSON output format path: the limits are in the system prompt and the payload schema is free of them', async () => {
    const { resolveModelOption } = await import('../../model.js');
    vi.mocked(resolveModelOption).mockReturnValueOnce({
      providerId: 'anthropic',
      modelId: 'claude-fable-5',
    });
    hoisted.generateCompletion.mockResolvedValueOnce(mockResponse('{"title": "T", "tags": ["a"]}'));

    const { object } = await generateObject({
      provider: 'anthropic',
      model: 'claude-fable-5',
      schema: boundedSchema,
      schemaName: 'Bounded',
      prompt: 'Make one',
    });

    expect(object).toEqual({ title: 'T', tags: ['a'] });
    const args = hoisted.generateCompletion.mock.calls[0][2];
    // Claude Fable 5 takes the JSON output format; the lowering drops the size checks, so the payload's schema has none.
    expect(args.responseFormat).toMatchObject({ _agentosUseToolForStructuredOutput: true, route: 'json_schema' });
    const payloadSchema = JSON.stringify(args.responseFormat.tool.input_schema);
    expect(payloadSchema).not.toContain('maxLength');
    expect(payloadSchema).not.toContain('minItems');
    expect(payloadSchema).not.toContain('maxItems');
    const text = systemText();
    expect(text).toContain('"maxLength": 40');
    expect(text).toContain('"minItems": 1');
    expect(text).toContain('"maxItems": 3');
  });

  it('OpenAI strict payload stays free of size keywords while the text has them', async () => {
    // The openai and openrouter branches are the ones that consume the lowered
    // `jsonSchema` for their payload (the Anthropic branch lowers the schema
    // again itself), so this is the case that fails if the bounded lowering is
    // ever handed to the payload builder: strict mode accepts `maxLength` and
    // the request would carry it.
    const { resolveModelOption } = await import('../../model.js');
    vi.mocked(resolveModelOption).mockReturnValueOnce({ providerId: 'openai', modelId: 'gpt-4o' });
    hoisted.generateCompletion.mockResolvedValueOnce(mockResponse('{"title": "T", "tags": ["a"]}'));

    await generateObject({
      schema: boundedSchema,
      schemaName: 'Bounded',
      prompt: 'Make one',
    });

    const args = hoisted.generateCompletion.mock.calls[0][2];
    const payload = JSON.stringify(args.responseFormat);
    expect(payload).toContain('"json_schema"');
    expect(payload).not.toMatch(/maxLength|minItems|maxItems/);
    expect(systemText()).toContain('"maxLength": 40');
  });

  it('forced-tool path: the provider payload stays free of size keywords while the text has them', async () => {
    const { resolveModelOption } = await import('../../model.js');
    vi.mocked(resolveModelOption).mockReturnValueOnce({
      providerId: 'anthropic',
      modelId: 'claude-sonnet-4-6',
    });
    hoisted.generateCompletion.mockResolvedValueOnce(mockResponse('{"title": "T", "tags": ["a"]}'));

    await generateObject({
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      schema: boundedSchema,
      schemaName: 'Bounded',
      prompt: 'Make one',
    });

    const args = hoisted.generateCompletion.mock.calls[0][2];
    const payload = JSON.stringify(args.responseFormat);
    expect(payload).toContain('"input_schema"');
    expect(payload).not.toMatch(/maxLength|minItems|maxItems/);
    expect(systemText()).toContain('"maxLength": 40');
  });
});

describe('enum casing repair', () => {
  // Anthropic's JSON output format does not guarantee the capitalization of
  // enum and const values; generateObject repairs a case-only difference once
  // before a retry is spent.
  beforeEach(() => {
    hoisted.generateCompletion.mockReset();
  });

  it('an enum value that differs from the schema only by case is repaired without a retry', async () => {
    const schema = z.object({ verdict: z.enum(['red', 'green']) });
    hoisted.generateCompletion.mockResolvedValue(mockResponse('{"verdict":"RED"}'));

    const result = await generateObject({ schema, prompt: 'grade' });

    expect(result.object).toEqual({ verdict: 'red' });
    expect(hoisted.generateCompletion).toHaveBeenCalledTimes(1);
  });

  it('when the repaired candidate still fails, the retry is told the issue that remains, not the casing', async () => {
    // Zod runs an object's refinement only once its fields parse, so the casing is the sole issue of the first
    // parse, the repair runs, and the revalidation reaches the refinement: that failure is the one to report.
    const schema = z
      .object({ verdict: z.enum(['red', 'green']), score: z.number() })
      .refine((v) => v.score <= 10, { message: 'score must be at most 10', path: ['score'] });
    hoisted.generateCompletion
      .mockResolvedValueOnce(mockResponse('{"verdict":"RED","score":42}'))
      .mockResolvedValueOnce(mockResponse('{"verdict":"red","score":7}'));

    const result = await generateObject({ schema, prompt: 'grade' });

    expect(result.object).toEqual({ verdict: 'red', score: 7 });
    expect(hoisted.generateCompletion).toHaveBeenCalledTimes(2);
    const retry = JSON.stringify(hoisted.generateCompletion.mock.calls[1]);
    const at = retry.indexOf('Validation errors:');
    expect(at).toBeGreaterThan(-1);
    const feedback = retry.slice(at, retry.indexOf('Please fix the JSON', at));
    expect(feedback).toContain('score');
    expect(feedback).not.toContain('verdict');
  });
});

describe('Anthropic schema block per-leg auto floor handoff', () => {
  const smallSchema = z.object({
    name: z.string(),
    age: z.number(),
  });

  beforeEach(() => {
    hoisted.generateCompletion.mockReset();
    hoisted.generateCompletion.mockResolvedValue(mockResponse('{"name": "Ada", "age": 36}'));
  });

  it('tags the auto-cached schema block index in options so AnthropicProvider evaluates the floor per leg', async () => {
    const { resolveModelOption } = await import('../../model.js');
    vi.mocked(resolveModelOption).mockReturnValueOnce({
      providerId: 'anthropic',
      modelId: 'claude-sonnet-5-5',
    });

    await generateObject({
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      schema: smallSchema,
      system: [
        { text: 'Short caller block.', cacheBreakpoint: true },
        { text: 'Dynamic note.' },
      ],
      prompt: 'Extract Ada.',
    });

    const messages = hoisted.generateCompletion.mock.calls[0][1] as Array<{ role: string; content: unknown }>;
    const completionOpts = hoisted.generateCompletion.mock.calls[0][2] as Record<string, unknown>;
    const systemMsg = messages.find((m) => m.role === 'system');
    const parts = systemMsg?.content as Array<Record<string, unknown>>;
    // Explicit caller breakpoint (index 0) is never tagged for auto-floor stripping…
    expect(parts[0]).toEqual({ type: 'text', text: 'Short caller block.', cache_control: { type: 'ephemeral' } });
    // …while the auto-appended schema block (index 2) keeps its wire shape clean and is tagged via options.
    expect(parts[2]).toMatchObject({ type: 'text', cache_control: { type: 'ephemeral' } });
    expect(parts[2]).not.toHaveProperty('_autoCacheFloor');
    expect(completionOpts.autoCacheFloorSystemBlockIndices).toEqual([2]);
  });

  it('does not tag the schema block for auto-floor stripping when schemaCacheTtl is explicitly specified', async () => {
    const { resolveModelOption } = await import('../../model.js');
    vi.mocked(resolveModelOption).mockReturnValueOnce({
      providerId: 'anthropic',
      modelId: 'claude-sonnet-5-5',
    });

    await generateObject({
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      schema: smallSchema,
      system: [{ text: 'Short caller block.' }],
      schemaCacheTtl: '1h',
      prompt: 'Extract Ada.',
    });

    const messages = hoisted.generateCompletion.mock.calls[0][1] as Array<{ role: string; content: unknown }>;
    const completionOpts = hoisted.generateCompletion.mock.calls[0][2] as Record<string, unknown>;
    const systemMsg = messages.find((m) => m.role === 'system');
    const parts = systemMsg?.content as Array<Record<string, unknown>>;
    const schemaPart = parts[parts.length - 1];
    expect(schemaPart).toMatchObject({ cache_control: { type: 'ephemeral', ttl: '1h' } });
    expect(completionOpts.autoCacheFloorSystemBlockIndices).toBeUndefined();
  });
});
