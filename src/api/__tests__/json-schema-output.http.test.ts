/** The public object calls through the real providers. Only HTTP is scripted. */
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { z, type ZodType } from 'zod';
import { globalLLMProviderHealth } from '../../core/safety/LLMProviderHealthRegistry.js';
import { generateObject, ObjectGenerationError, type GenerateObjectOptions } from '../generateObject.js';
import { streamObject, type StreamObjectOptions } from '../streamObject.js';
import type { JsonSchemaObject } from '../../index.js';
import { shutdownProviderManagers } from '../model.js';

const openai = { provider: 'openai', model: 'gpt-4.1' };
const anthropic = { provider: 'anthropic', model: 'claude-opus-5-5' };
const call = { ...openai, prompt: 'List the orders', maxAttempts: 1, fallbackProviders: [] };
const draft = 'https://json-schema.org/draft/2020-12/schema';
const orders = {
  type: 'object',
  properties: { orders: { type: 'array', items: { $ref: '#/definitions/order' }, uniqueItems: true } },
  required: ['orders'],
  definitions: {
    order: {
      type: 'object',
      properties: {
        count: { type: 'integer', minimum: 1 },
        state: { enum: ['NEW', 'PAID'] },
        note: { type: 'string', maxLength: 1600 },
      },
      required: ['count', 'state'],
    },
  },
};
const good = '{"orders":[{"count":1,"state":"NEW"}]}';
const usage = { prompt_tokens: 5, completion_tokens: 8, total_tokens: 13 };

function answer(content: string, finish = 'stop', refusal?: string): Response {
  return Response.json({
    id: 'chatcmpl-test', object: 'chat.completion', created: 1, model: openai.model, usage,
    choices: [{ index: 0, message: { role: 'assistant', content, refusal }, finish_reason: finish }],
  });
}

function events(parts: unknown[]): Response {
  return new Response(parts.map((part) => `data: ${JSON.stringify(part)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

function streamed(text: string[], finish = 'stop'): Response {
  const chunk = { id: 'c1', object: 'chat.completion.chunk', created: 1, model: openai.model };
  return events([
    ...text.map((content) => ({ ...chunk, choices: [{ index: 0, delta: { content }, finish_reason: null }] })),
    { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: finish }] },
    { ...chunk, choices: [], usage },
  ]);
}

const start = {
  type: 'message_start',
  message: {
    id: 'msg_test', type: 'message', role: 'assistant', model: anthropic.model, content: [],
    stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 1 },
  },
};

function claude(text: string): Response {
  return events([
    start,
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } },
    { type: 'message_stop' },
  ]);
}

const requests: Array<Record<string, any>> = [];
const replies: Response[] = [];
const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
  const url = String(input);
  if (url === 'https://api.openai.com/v1/models') return Response.json({ data: [] });
  if (url === 'https://api.openai.com/v1/chat/completions' || url === 'https://api.anthropic.com/v1/messages') {
    requests.push(JSON.parse(String(init?.body)));
    const response = replies.shift();
    if (response) return response;
  }
  throw new Error(`Unexpected request to ${url}`);
});

beforeEach(() => {
  requests.length = replies.length = 0;
  fetchMock.mockClear();
  globalLLMProviderHealth.reset();
  vi.stubEnv('OPENAI_API_KEY', 'test-openai');
  vi.stubEnv('ANTHROPIC_API_KEY', 'test-anthropic');
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(async () => {
  await shutdownProviderManagers();
  globalLLMProviderHealth.reset();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('generateObject with a stored JSON Schema', () => {
  it('sends JSON mode and the original schema, budgets for referenced fields and repairs with paths', async () => {
    replies.push(answer('{"orders":[{"count":0,"state":"NEW"}]}'), answer(good));
    const schema: JsonSchemaObject = orders;
    const result = await generateObject({ ...call, schema, schemaName: 'orders' });
    expectTypeOf(result.object).toBeUnknown();
    expect(result.object).toEqual(JSON.parse(good));
    expect(result.usage).toMatchObject({ promptTokens: 10, completionTokens: 16, totalTokens: 26 });
    expect(requests).toHaveLength(2);
    for (const body of requests) {
      expect(body.response_format).toEqual({ type: 'json_object' });
      expect(body.messages[0].content).toContain(JSON.stringify(schema, null, 2));
      expect(body.max_tokens).toBeGreaterThan(3600);
    }
    expect(requests[1].messages.at(-1).content).toContain('/orders/0/count: must be >= 1');
  });

  it('takes a schema of either kind through one variable, as options read off the function do', async () => {
    const object = (schema: ZodType | JsonSchemaObject) => {
      const opts: Parameters<typeof generateObject>[0] = { ...call, schema };
      return generateObject(opts);
    };
    expectTypeOf(object).returns.resolves.toHaveProperty('object').toBeUnknown();
    replies.push(answer(good), answer(good));
    expect((await object(orders)).object).toEqual(JSON.parse(good));
    expect((await object(z.object({ orders: z.array(z.unknown()) }))).object).toEqual(JSON.parse(good));
  });

  it('keeps generic Zod wrappers and named options typed', async () => {
    async function generate<T extends ZodType>(schema: T): Promise<z.infer<T>> {
      const opts: GenerateObjectOptions<T> = { ...call, schema };
      return (await generateObject(opts)).object;
    }
    function stream<T extends ZodType>(schema: T): Promise<z.infer<T>> {
      const opts: StreamObjectOptions<T, never> = { ...call, schema };
      return streamObject(opts).object;
    }
    const schema = z.object({ orders: z.array(z.object({ count: z.number() })) });
    expectTypeOf(stream<typeof schema>).returns.toEqualTypeOf<Promise<z.infer<typeof schema>>>();
    replies.push(answer(good));
    expect(await generate(schema)).toEqual({ orders: [{ count: 1 }] });
  });

  it.each([
    [undefined, /JSON Schema object/],
    [true, /JSON Schema object/],
    [[], /JSON Schema object/],
    [{ type: 'wrong' }, /schema is invalid/],
    [{ $async: true }, /\$async/],
    [{ $schema: 'https://json-schema.org/draft/2019-09/schema' }, /2019-09/],
    [{ $ref: '#/definitions/missing' }, /missing/],
    [{ properties: { tag: { prefixItems: [{ type: 'string' }] } } }, /"prefixItems" would not be checked in a schema read as draft-07/],
    [{ anyOf: [{}, { dependentRequired: { a: ['b'] } }] }, /"dependentRequired" would not be checked/],
    [{ $schema: draft, additionalItems: false }, /"additionalItems" would not be checked in a schema read as 2020-12/],
    [{ $schema: draft, properties: { n: { $dynamicRef: '#n' } }, $defs: { n: { $dynamicAnchor: 'n', type: 'integer' } } }, /"\$dynamicRef"/],
    [{ $schema: draft, type: 'array', contains: { type: 'integer' }, unevaluatedItems: false }, /"unevaluatedItems"/],
    [{ $schema: draft, type: 'array', allOf: [{ contains: { type: 'integer' } }], unevaluatedItems: false }, /"unevaluatedItems"/],
    // Reached by a reference alone, under a key no dialect knows, by a pointer or by a name.
    [{ $ref: '#/x-rule', 'x-rule': { type: 'object', dependentRequired: { a: ['b'] } } }, /"dependentRequired"/],
    [{ $schema: draft, type: 'array', $ref: '#rule', unevaluatedItems: false, $defs: { rule: { $anchor: 'rule', contains: { type: 'integer' } } } }, /"unevaluatedItems"/],
    [{ name: z.string() }, /Zod 4 schema/],
    [{ user: { name: z.string() } }, /Zod 4 schema/],
    [{ type: 'object', properties: { name: z.string() } }, /Zod 4 schema/],
    // An example of the answer, which would check nothing.
    [{ city: 'string', title: 'string' }, /no JSON Schema keyword that describes a value \(city, title\)/],
  ] as const)('rejects %j before contacting either provider', async (schema, message) => {
    const opts = { ...call, schema: schema as unknown as JsonSchemaObject };
    const refused = await generateObject(opts).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(TypeError);
    expect(String(refused)).toMatch(message);
    expect(() => streamObject(opts)).toThrow(message);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('passes over what only describes a value: other tools\' keywords, a format nobody checks, a field named like a keyword', async () => {
    const schema = {
      type: 'object',
      'x-order': 1,
      example: { kind: 'note' },
      // Data of another tool that no reference leads to, spelled like a keyword of the other dialect.
      'x-editor': { dependentRequired: { a: ['b'] } },
      properties: { kind: { const: 'note' }, body: { type: 'string', format: 'markdown' }, prefixItems: { type: 'string' } },
      required: ['kind'],
      oneOf: [{ required: ['body'] }],
      discriminator: { propertyName: 'kind' },
    };
    replies.push(answer('{"kind":"note","body":"# Hi"}'));
    const result = await generateObject({ ...call, schema });
    expect(result.object).toEqual({ kind: 'note', body: '# Hi' });
    expect(requests).toHaveLength(1);
  });

  it.each([
    [{ oneOf: [{ $ref: '#/definitions/a' }, { type: 'object', required: ['b'] }], definitions: { a: { type: 'object', required: ['a'] } } }, '{"a":1}'],
    [{ allOf: [{ type: 'object' }, { required: ['value'] }] }, '{"value":1}'],
  ])('asks for an object that is a choice or a sum of objects as it is (%j)', async (schema, text) => {
    replies.push(answer(text));
    const result = await generateObject({ ...call, schema });
    expect(result.object).toEqual(JSON.parse(text));
    expect(requests[0].messages[0].content).not.toContain('{"value": ...}');
  });

  it('takes a list rule and a rule on what no schema covered when they stand on different lists', async () => {
    const schema = {
      $schema: draft,
      type: 'object',
      properties: {
        counts: { type: 'array', contains: { type: 'integer' } },
        pair: { type: 'array', prefixItems: [{ type: 'string' }], unevaluatedItems: false },
        kind: { const: { unit: 'x' } },
      },
      required: ['counts', 'pair', 'kind', 'a-field-nothing-describes'],
    };
    replies.push(
      answer('{"counts":[1],"pair":["a","b"],"kind":{"unit":"x"},"a-field-nothing-describes":1}'),
      // A listed object is compared by the reply's own `toString`, which is a plain field here.
      answer('{"counts":[1],"pair":["a"],"kind":{"toString":"x"},"a-field-nothing-describes":1}'),
      answer('{"counts":[1],"pair":["a"],"kind":{"unit":"x"},"a-field-nothing-describes":1}'),
    );
    const result = await generateObject({ ...call, schema });
    expect(result.object).toMatchObject({ pair: ['a'], kind: { unit: 'x' } });
    expect(requests[1].messages.at(-1).content).toContain('/pair: must NOT have more than 1 item');
    expect(requests[2].messages.at(-1).content).toContain('the value could not be checked');
  });

  it('sends and checks an OpenAPI `nullable` as it is written', async () => {
    const schema = { type: 'object', properties: { note: { type: ['string'], nullable: true } }, required: ['note'] };
    replies.push(answer('{"note":null}'));
    const result = await generateObject({ ...call, schema });
    expect(result.object).toEqual({ note: null });
    expect(requests[0].messages[0].content).toContain(JSON.stringify(schema, null, 2));
  });

  it('leaves room for every item a list has to hold after its fixed beginning', async () => {
    const schema = { $schema: draft, type: 'array', prefixItems: [{ type: 'string' }], items: { type: 'integer' }, minItems: 100 };
    replies.push(answer(JSON.stringify({ items: ['total', ...Array(99).fill(1)] })));
    await generateObject({ ...call, schema });
    expect(requests[0].max_tokens).toBeGreaterThan(5000);
  });

  it('tells the model which form a list has to come in, and how many problems it is not shown', async () => {
    const schema = { type: 'array', items: { type: 'integer' } };
    replies.push(answer('{"orders":[1]}'), answer('{"items":["a","b","c","d","e","f","g"]}'), answer('{"items":[1]}'));
    const result = await generateObject({ ...call, schema });
    expect(result.object).toEqual([1]);
    const [, second, third] = requests.map((body) => body.messages.at(-1).content);
    expect(second).toContain('- <root>: the answer must be {"items": ...}');
    expect(second).not.toContain('must be array');
    expect(third).toContain('- /4: must be integer');
    expect(third).toContain('(2 more issues omitted)');
  });

  it('reads the dialect of a schema that names the newest one as draft-07', async () => {
    const schema = { $schema: 'http://json-schema.org/schema#', type: 'object', required: ['name'] };
    replies.push(answer('{"name":"Sam"}'));
    expect((await generateObject({ ...call, schema })).object).toEqual({ name: 'Sam' });
  });

  it.each([
    ['a map', { type: 'object', additionalProperties: { type: 'string' } }, 700],
    ['what stands beside a reference', { $schema: draft, $ref: '#/$defs/base', $defs: { base: { type: 'object' } }, properties: { report: { type: 'string', maxLength: 12000 } } }, 4000],
  ])('leaves room for %s', async (_what, schema, tokens) => {
    replies.push(answer('{}'));
    await generateObject({ ...call, schema });
    expect(requests[0].max_tokens).toBeGreaterThan(tokens);
  });

  it('uses a fresh snapshot if the caller changes a stored schema between calls', async () => {
    const schema = { type: 'object', required: ['name'] };
    replies.push(answer('{"name":"Sam"}'), answer('{"name":"Sam"}'));
    const first = generateObject({ ...call, schema, maxRetries: 0 });
    schema.required[0] = 'age';
    await expect(first).resolves.toMatchObject({ object: { name: 'Sam' } });
    await expect(generateObject({ ...call, schema, maxRetries: 0 })).rejects.toMatchObject({
      issues: [expect.stringContaining("'age'")],
    });
  });

  it('leaves optional nulls, wrong enum case and encoded arrays for the model to repair', async () => {
    const last = '{"orders":[{"count":1,"state":"new","note":null}]}';
    replies.push(answer(JSON.stringify({ orders: JSON.stringify(JSON.parse(good).orders) })), answer(last));
    await expect(generateObject({ ...call, schema: orders, maxRetries: 1 })).rejects.toMatchObject({
      name: 'ObjectGenerationError', rawText: last, usage: { totalTokens: 26 },
      validationErrors: undefined,
      issues: expect.arrayContaining([expect.stringContaining('/state'), expect.stringContaining('/note')]),
    });
    expect(requests[1].messages.at(-1).content).toContain('/orders: must be array');
  });

  it('accepts an explicit null when the schema allows it', async () => {
    const schema = { type: 'object', properties: { note: { type: ['string', 'null'] } } };
    replies.push(answer('{"note":null}'));
    const result = await generateObject({ ...call, schema });
    expect(result.object).toEqual({ note: null });
  });

  it('refuses duplicate keys and stops on a refusal even with valid text', async () => {
    replies.push(answer('{"orders":[],"orders":[]}'), answer(good, 'stop', 'Declined'));
    await expect(generateObject({ ...call, schema: orders })).rejects.toMatchObject({
      refusal: 'Declined', usage: { totalTokens: 26 },
    });
    expect(requests).toHaveLength(2);
    expect(requests[1].messages.at(-1).content).toContain('Duplicate key "orders"');
  });

  it('grows an explicit budget after a cut answer', async () => {
    replies.push(answer('{"orders":[', 'length'), answer(good));
    await generateObject({ ...call, schema: orders, maxTokens: 700 });
    expect(requests[0].max_tokens).toBe(700);
    expect(requests[1].max_tokens).toBeGreaterThan(700);
  });

  it('bounds the budget for a recursive definition', async () => {
    const schema = {
      type: 'object',
      properties: { children: { type: 'array', items: { $ref: '#' } } },
    };
    replies.push(answer('{"children":[{}]}'));
    const result = await generateObject({ ...call, schema });
    expect(result.object).toEqual({ children: [{}] });
    expect(requests[0].max_tokens).toBeGreaterThan(512);
    expect(requests[0].max_tokens).toBeLessThan(10000);
  });

  it('checks a 2020-12 schema emitted by Zod without lowering it to provider keywords', async () => {
    const schema = z.toJSONSchema(z.object({ count: z.number().int().positive() }));
    replies.push(answer('{"count":0}'), answer('{"count":2}'));
    const result = await generateObject({ ...call, schema });
    expectTypeOf(result.object).toBeUnknown();
    expect(result.object).toEqual({ count: 2 });
    expect(requests[0].messages[0].content).toContain(draft);
  });

  it('asks for an items envelope in object mode and validates the array with its original refs', async () => {
    const schema = { $schema: draft, type: 'array', items: { $ref: '#/$defs/id' }, $defs: { id: { type: 'integer' } } };
    replies.push(answer('{"items":["2"]}'), answer('{"items":[2]}'));
    const result = await generateObject({ ...call, schema });
    expect(result.object).toEqual([2]);
    expect(requests[0].messages[0].content).toContain('{"items": ...}');
    expect(requests[0].messages[0].content).toContain(JSON.stringify(schema, null, 2));
    expect(requests[1].messages.at(-1).content).toContain('/0: must be integer');
  });

  it.each(['{"items":[1,2]}', '[1,2]'])('takes %s from a prompt-only fallback, which gets no forced tool and no strict format', async (text) => {
    const schema = { type: 'array', items: { type: 'integer' }, uniqueItems: true };
    replies.push(Response.json({ error: { message: 'overloaded', type: 'server_error' } }, { status: 503 }), claude(text));
    const result = await generateObject({ ...call, schema, fallbackProviders: [anthropic] });
    expect(result.object).toEqual([1, 2]);
    expect(result.fallback).toMatchObject({ fired: true, finalProvider: 'anthropic' });
    expect(requests[0].response_format).toEqual({ type: 'json_object' });
    const leg = requests[1];
    expect(JSON.stringify(leg.system)).toContain('uniqueItems');
    expect(leg.tools).toBeUndefined();
    expect(leg.tool_choice).toBeUndefined();
    expect(leg.output_config?.format).toBeUndefined();
    expect(leg.response_format).toBeUndefined();
  });

  it.each([
    [{ type: 'string', maxLength: 4 }, '{"value":"spam"}', 'spam'],
    [{ enum: ['spam', 'ham'] }, '{"value":"ham"}', 'ham'],
    [{ type: ['integer', 'null'] }, '{"value":null}', null],
    [{ anyOf: [{ type: 'string' }, { type: 'null' }] }, '{"value":"yes"}', 'yes'],
    [{ const: 42 }, '{"value":42}', 42],
    [{ $ref: '#name', definitions: { name: { $id: '#name', type: 'string' } } }, '{"value":"Sam"}', 'Sam'],
    [{ properties: {}, const: [1] }, '{"value":[1]}', [1]],
  ])('asks for a root that is no object as the value of one (%j)', async (schema, text, expected) => {
    replies.push(answer(text));
    const result = await generateObject({ ...call, schema });
    expect(result.object).toEqual(expected);
    expect(requests[0].messages[0].content).toContain('{"value": ...}');
  });

  it('adds JSON mode when a prompt-only primary falls back to OpenAI', async () => {
    // Anthropic began an answer and disconnected before sending any text.
    replies.push(events([start]), answer('{"items":[1,"two"]}'));
    const schema = {
      $schema: draft,
      $ref: '#/$defs/pair',
      $defs: { pair: { type: 'array', prefixItems: [{ type: 'integer' }, { type: 'string' }], items: false } },
    };
    const result = await generateObject({ ...call, ...anthropic, schema, fallbackProviders: [openai] });
    expect(result.object).toEqual([1, 'two']);
    expect(result.provider).toBe('openai');
    expect(requests[0].response_format).toBeUndefined();
    expect(requests[1].response_format).toEqual({ type: 'json_object' });
    expect(requests[1].messages[0].content).toContain('{"items": ...}');
  });
});

describe('streamObject with a stored JSON Schema', () => {
  it('rejects elements synchronously even when passed through a variable', () => {
    const options = { ...call, schema: orders, elements: 'orders' };
    // @ts-expect-error Only a Zod schema can check an element on its own.
    expect(() => streamObject(options)).toThrow(TypeError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shows unchecked partials, then rejects the final value without a retry', async () => {
    replies.push(streamed(['{"orders":[', '{"count":0,"state":"NEW"}]}']));
    const result = streamObject({ ...call, schema: orders, maxRetries: 3 });
    expectTypeOf(result.object).toEqualTypeOf<Promise<unknown>>();
    const partials = [];
    for await (const partial of result.partialObjectStream) partials.push(partial);
    expect(partials).toContainEqual({ orders: [] });
    await expect(result.object).rejects.toMatchObject({ issues: [expect.stringContaining('/orders/0/count')] });
    expect(requests).toHaveLength(1);
    expect(requests[0].response_format).toEqual({ type: 'json_object' });
    expect(requests[0].messages[0].content).toContain('uniqueItems');
    // One attempt cannot grow a cap that was too small, so there is none.
    expect(requests[0].max_tokens).toBeUndefined();
  });

  it('unwraps array partials and the checked result', async () => {
    replies.push(streamed(['{"items":[1', ',2]}']));
    const result = streamObject({ ...call, schema: { type: 'array', items: { type: 'integer' } } });
    const partials = [];
    for await (const partial of result.partialObjectStream) partials.push(partial);
    expect(partials).toEqual([[1], [1, 2]]);
    await expect(result.object).resolves.toEqual([1, 2]);
  });

  it.each([
    ['length', '{"orders":['],
    // The JSON reads whole, and the answer was still cut.
    ['length', '{"orders":[]}'],
    ['content_filter', '{"orders":[]}'],
  ])('keeps a stream that ended on %s after %s from passing as a finished value', async (reason, text) => {
    replies.push(streamed([text], reason));
    const result = streamObject({ ...call, schema: orders });
    for await (const partial of result.partialObjectStream) expect(partial).toEqual({ orders: [] });
    await expect(result.object).rejects.toBeInstanceOf(ObjectGenerationError);
    await expect(result.object).rejects.toThrow(reason);
    expect(await result.text).toBe(text);
    expect(requests).toHaveLength(1);
  });

  it('keeps the options read off the function for a host that streams the elements of a Zod schema', () => {
    const opts: Parameters<typeof streamObject>[0] = { ...call, schema: z.object({ orders: z.array(z.number()) }), elements: 'orders' };
    const result: ReturnType<typeof streamObject> = streamObject(opts);
    expectTypeOf(result.elementStream).toEqualTypeOf<AsyncIterable<unknown>>();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects with the message of a model that refuses in the middle of the JSON', async () => {
    const chunk = { id: 'c1', object: 'chat.completion.chunk', created: 1, model: openai.model };
    replies.push(events([
      { ...chunk, choices: [{ index: 0, delta: { content: good }, finish_reason: null }] },
      { ...chunk, choices: [{ index: 0, delta: { refusal: 'Declined' }, finish_reason: null }] },
      { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      { ...chunk, choices: [], usage },
    ]));
    const result = streamObject({ ...call, schema: orders });
    for await (const partial of result.partialObjectStream) void partial;
    await expect(result.object).rejects.toMatchObject({ refusal: 'Declined' });
  });

  it('rejects a disconnected stream even when the last preview looks complete', async () => {
    replies.push(events([{
      id: 'c1', object: 'chat.completion.chunk', created: 1, model: openai.model,
      choices: [{ index: 0, delta: { content: good }, finish_reason: null }],
    }]));
    const result = streamObject({ ...call, schema: orders });
    const partials = [];
    for await (const partial of result.partialObjectStream) partials.push(partial);
    expect(partials).toEqual([JSON.parse(good)]);
    await expect(result.object).rejects.toThrow(/Stream interrupted/);
    expect(await result.reportedUsage).toBeUndefined();
  });
});
