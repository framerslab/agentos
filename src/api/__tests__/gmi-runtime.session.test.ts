/**
 * agent({ runtime: 'gmi' }) end to end: sessions served by a GMI built
 * in-process from agent options, over the real provider manager, completion
 * gateway, prompt engine, tool orchestrator, cognitive memory and session
 * store. Only the provider classes are stubbed (helpers/stubProviders.ts), at
 * their module boundary.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../core/llm/providers/implementations/OpenAIProvider', async () => ({ OpenAIProvider: (await import('./helpers/stubProviders')).stubProviderClass('openai') }));
vi.mock('../../core/llm/providers/implementations/AnthropicProvider', async () => ({ AnthropicProvider: (await import('./helpers/stubProviders')).stubProviderClass('anthropic') }));
import { z } from 'zod';
import { agent, type AgentOptions } from '../agent';
import { DEFAULT_COT_INSTRUCTION } from '../generateText';
import { MEMORY_RECALL_SYSTEM_LINE } from '../runtime/memoryDataBlock';
import { reply, script } from './helpers/stubProviders';
import { ObjectGenerationError } from '../generateObject';
import { setGlobalLlmObserver, type LlmUsageEvent } from '../observers';
import { globalLLMProviderHealth } from '../../core/safety/LLMProviderHealthRegistry';
import { GMIErrorCode } from '../../core/utils/errors';
import { clearProviderPriority, setProviderPriority } from '../runtime/provider-priority';
import type { SessionTranscriptMessage } from '../sessionTranscript';

let n = 0;
const key = () => `k-session-${++n}`;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** A gate a held reply waits on (`reply.hold`), and the function that opens it. */
function gate(): { opened: Promise<void>; open: () => void } {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}
const base = (apiKey: string, extra: Record<string, unknown> = {}) =>
  ({ runtime: 'gmi', provider: 'openai', model: 'stub-model', apiKey, fallbackProviders: [], ...extra }) as unknown as AgentOptions;
const lookupTool = (execute: (args: Record<string, unknown>) => Promise<unknown>) => ({ name: 'lookup', description: 'Look up.', inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, execute });
/** The system prompt a model call sent: the text of its system messages. */
const systemText = (call: { messages: Array<{ role: string; content: unknown }> }): string =>
  call.messages.filter((m) => m.role === 'system').map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
/** The line generateObject's schema instructions carry, which a structured send repeats when nothing else carries the schema. */
const SCHEMA_LINE = 'The JSON MUST conform to this JSON Schema:';
/** Cognitive memory with no mechanisms, so recall depends on the scopes alone. */
const plainMemory = (embedding: Record<string, unknown> = { provider: 'openai' }) => ({ cognition: { memory: { embedding }, mechanisms: false } });
const FACT = 'The deploy key lives in the vault under ops/deploy.';
const QUESTION = 'Where does the deploy key live?';

beforeEach(() => globalLLMProviderHealth.reset());
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  clearProviderPriority();
});

describe("agent({ runtime: 'gmi' }) sessions", () => {
  it('a send or a stream whose guards name no stages is refused before any turn: the GMI path enforces the input stage alone', async () => {
    const k = key(); script('openai', k, { replies: [reply.text('Unguarded.')] });
    const a = agent({ ...base(k), instructions: 'Be brief.' });
    const s = a.session('guarded');
    const guards = { services: [], context: { userId: 'u1', sessionId: 'guarded' } };
    await expect(s.send('hi', { guards })).rejects.toThrow("the per-call option 'guards' is not supported on the GMI path");
    expect(() => s.stream('hi', { guards })).toThrow("the per-call option 'guards' is not supported on the GMI path");
    expect(() => a.stream('hi', { guards })).toThrow("the per-call option 'guards' is not supported on the GMI path");
    expect(s.messages()).toEqual([]);
    // the session still serves a turn without them
    await expect(s.send('hi')).resolves.toMatchObject({ text: 'Unguarded.' });
    await a.close();
  });

  it('send returns the reply with stop, usage from the trailing chunk and the provider', async () => {
    const k = key(); script('openai', k, { replies: [reply.text('Hello there.')] });
    const a = agent({ ...base(k), name: 'Greeter', instructions: 'Be brief.' });
    const r = await a.session('s').send('hi');
    expect(r).toMatchObject({ text: 'Hello there.', finishReason: 'stop', provider: 'openai', usage: { totalTokens: 15 } });
    await a.close();
  });

  it('a second send carries the first exchange, and messages() shows both turns', async () => {
    const k = key(); const s = script('openai', k, { replies: [reply.text('One.'), reply.text('Two.')] });
    const session = agent(base(k)).session('s');
    await session.send('first');
    await session.send('second');
    const second = s.seen[1].messages.filter((m) => m.role !== 'system').map((m) => m.content);
    expect(second).toEqual(['first', 'One.', 'second']);
    expect(session.messages().map((m) => m.content)).toEqual(['first', 'One.', 'second', 'Two.']);
  });

  it('stream yields deltas, resolves usage, and the next send sees the streamed turn', async () => {
    const k = key(); const s = script('openai', k, { replies: [reply.text('Streamed.'), reply.text('After.')] });
    const session = agent(base(k)).session('s');
    const r = session.stream('go');
    const deltas: string[] = [];
    for await (const t of r.textStream) deltas.push(t);
    expect(deltas).toEqual(['Streamed.']);
    expect((await r.usage).totalTokens).toBe(15);
    expect(await r.text).toBe('Streamed.');
    await session.send('next');
    expect(s.seen[1].messages.map((m) => m.content)).toContain('Streamed.');
  });

  it('runs a tool through the orchestrator: tool-result reaches fullStream, text is the final answer, the store keeps the tool round', async () => {
    const k = key(); script('openai', k, { replies: [reply.tools([{ id: 'c1', name: 'lookup', args: { q: 'x' } }], 'Let me check.'), reply.text('Found x.')] });
    const lookup = { ...lookupTool(async (args) => ({ success: true, output: { found: args.q } })), requiredCapabilities: ['capability:search'] };
    const session = agent(base(k, { tools: [lookup] })).session('s');
    const r = session.stream('find x');
    const parts: Array<{ type: string }> = [];
    for await (const p of r.fullStream) parts.push(p);
    expect(parts.map((p) => p.type)).toEqual(['text', 'tool-call', 'tool-result', 'text']);
    expect(await r.text).toBe('Found x.');
    expect((await r.toolCalls)[0]).toMatchObject({ name: 'lookup', args: { q: 'x' }, result: { found: 'x' } });
    expect(session.messages()).toEqual([
      { role: 'user', content: 'find x' },
      { role: 'assistant', content: 'Let me check.', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: '{"found":"x"}' },
      { role: 'assistant', content: 'Found x.' },
    ]);
  });

  it('a run that ends by itself with no text after a tool round reports the last step\'s reason, not tool-calls', async () => {
    const k = key(); script('openai', k, { replies: [reply.tools([{ id: 'c1', name: 'lookup', args: { q: 'x' } }]), reply.text('')] });
    const r = await agent(base(k, { tools: [lookupTool(async () => ({ success: true, output: 1 }))] })).session('s').send('find x');
    expect(r.toolCalls).toHaveLength(1);
    expect(r).toMatchObject({ text: '', finishReason: 'stop' });
  });

  it('stream() resolves provider and model once the model call is routed, and to the routed provider when the turn fails before any step', async () => {
    const k = key(); const g = gate();
    script('openai', k, { replies: [reply.hold([], g.opened, reply.text('Late.')), Object.assign(new Error('bad request'), { httpStatus: 400 })] });
    const session = agent(base(k)).session('s');
    try {
      const r = session.stream('go');
      // The provider holds the request open: routing is done, and no step has finished.
      expect(await Promise.race([r.provider, sleep(2_000).then(() => 'not yet')])).toBe('openai');
      expect(await r.model).toBe('stub-model');
      g.open();
      expect(await r.text).toBe('Late.');
    } finally {
      g.open();
    }
    const failed = session.stream('again');
    expect(await failed.finishReason).toBe('error');
    expect([await failed.provider, await failed.model]).toEqual(['openai', 'stub-model']);
  });

  it('abandoning stream() stops the turn: the model request is aborted, and the promises settle with what was delivered', async () => {
    const k = key(); const g = gate();
    const delta = { id: 'stub', object: 'chat.completion.chunk', created: 0, modelId: 'stub-model', choices: [], responseTextDelta: 'First' };
    const s = script('openai', k, { replies: [reply.hold([delta], g.opened, reply.text(' and the rest.'))] });
    const session = agent(base(k)).session('s');
    try {
      const r = session.stream('go');
      for await (const _text of r.textStream) break;
      // Nobody opens the gate: the turn ends only because the abandoned stream aborted its request.
      expect(await Promise.race([r.text, sleep(2_000).then(() => 'still running')])).toBe('First');
      expect(s.aborts).toBe(1);
      // As streamText reports an abandoned stream: the reason of the latest finished step, not the abort.
      expect(await r.finishReason).toBe('stop');
    } finally {
      g.open();
    }
  });

  it("sends the provider's end-user field only for a user id the caller passed, never the session id or a call id", async () => {
    const k = key(); const s = script('openai', k, { replies: ['One.', 'Two.', 'Three.'].map((text) => reply.text(text)) });
    const a = agent(base(k));
    await a.session('s1').send('hi');
    await a.generate('hi');
    await a.session('s2', { userId: 'user-hash-1' }).send('hi');
    expect(s.seen.map((call) => call.options.userId)).toEqual([undefined, undefined, 'user-hash-1']);
  });

  it('reports the provider message id only when the call opted into cache diagnostics, as agent() does', async () => {
    const k = key(); script('openai', k, { replies: [reply.text('One.'), reply.text('Two.'), reply.text('Three.')] });
    const session = agent(base(k)).session('s');
    expect(await session.send('one')).not.toHaveProperty('providerMessageId');
    expect(await session.stream('two').providerMessageId).toBeNull();
    // send()'s typed overloads take options only with a responseSchema; the per-send overrides are read without one too.
    expect((await session.send('three', { cacheDiagnostics: true } as never)).providerMessageId).toBe('stub');
  });

  it('a tool-less agent sends no tools payload (the executor\'s built-in date tool is not offered)', async () => {
    const k = key(); const s = script('openai', k, { replies: [reply.text('ok')] });
    await agent(base(k)).session('s').send('hi');
    expect(s.seen[0].options.tools).toBeUndefined();
  });

  it('a send that asks for a tool choice on an agent with no tools sends none: OpenAI rejects tool_choice without tools', async () => {
    const k = key(); const s = script('openai', k, { replies: [reply.text('ok')] });
    // send()'s typed overloads take options only with a responseSchema; the per-send overrides are read without one too.
    await agent(base(k)).session('s').send('hi', { toolChoice: 'auto' } as never);
    expect(s.seen[0].options.tools).toBeUndefined();
    expect(s.seen[0].options.toolChoice).toBeUndefined();
  });

  it('sends no temperature and no output budget unless the agent or the call sets one, as agent() does', async () => {
    const k = key(); const s = script('openai', k, { replies: [reply.text('ok'), reply.text('ok')] });
    const a = agent(base(k));
    await a.session('s').send('hi');
    expect(s.seen[0].options).not.toHaveProperty('temperature');
    expect(s.seen[0].options).not.toHaveProperty('maxTokens');
    await a.generate('hi', { temperature: 0.3, maxTokens: 64 });
    expect(s.seen[1].options).toMatchObject({ temperature: 0.3, maxTokens: 64 });
  });

  it("an agent tool named getCurrentDateTime is the one that runs, not the executor's built-in", async () => {
    const k = key(); script('openai', k, { replies: [reply.tools([{ id: 'c1', name: 'getCurrentDateTime', args: {} }]), reply.text('Noon.')] });
    const execute = vi.fn(async () => ({ success: true, output: 'noon' }));
    const r = await agent(base(k, { tools: { getCurrentDateTime: { description: 'The time.', parameters: { type: 'object', properties: {} }, execute } } })).session('s').send('time?');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(r.toolCalls[0]).toMatchObject({ name: 'getCurrentDateTime', result: 'noon' });
    expect(r.text).toBe('Noon.');
  });

  it('a structured send returns the object with tools suppressed, on OpenAI', async () => {
    const k = key(); const s = script('openai', k, { replies: [reply.text('{"city":"Lyon"}')] });
    const r = await agent(base(k, { tools: [lookupTool(async () => ({ success: true }))] })).session('s')
      .send('where?', { responseSchema: z.object({ city: z.string() }) });
    expect(r.object).toEqual({ city: 'Lyon' });
    expect(r.text).toBe('{"city":"Lyon"}');
    expect(s.seen[0].options.tools).toBeUndefined();
    expect(s.seen[0].options.responseFormat).toBeTruthy();
  });

  it('a structured send on OpenAI is sent its optional fields required and nullable, and reads the nulls the model writes for them as absent', async () => {
    const answer = '{"text":"Hello","speaker":null,"imageUrl":null,"transition":null}';
    const k = key(); const s = script('openai', k, { replies: [reply.text(answer)] });
    const schema = z.object({
      text: z.string().min(1),
      speaker: z.string().min(1).optional(),
      imageUrl: z.string().min(1).optional(),
      transition: z.object({ kind: z.enum(['cut', 'fade']), durationMs: z.number().min(150) }).optional(),
    });
    const r = await agent(base(k)).session('s').send('frame?', { responseSchema: schema, schemaName: 'frame' });
    expect(r.object).toEqual({ text: 'Hello' });
    const strict = (s.seen[0].options.responseFormat as { json_schema: { schema: any } }).json_schema.schema;
    expect(strict.required).toEqual(['text', 'speaker', 'imageUrl', 'transition']);
    expect(strict.properties.speaker).toEqual({ type: ['string', 'null'] });
    expect(strict.properties.transition.anyOf[1]).toEqual({ type: 'null' });
  });

  it('a structured send on an Anthropic model that takes a forced tool: the schema tool call becomes the object; preamble text stays text', async () => {
    const k = key(); const s = script('anthropic', k, { replies: [reply.schemaTool('answer', { city: 'Lyon' }, 'Here you go.')] });
    const session = agent({ ...base(k), provider: 'anthropic', model: 'claude-x' }).session('s');
    const r = await session.send('where?', { responseSchema: z.object({ city: z.string() }), schemaName: 'answer' });
    expect(r.object).toEqual({ city: 'Lyon' });
    expect(r.text).toBe('{"city":"Lyon"}');
    expect(r.finishReason).toBe('stop');
    expect(s.seen[0].options.responseFormat).toMatchObject({ _agentosUseToolForStructuredOutput: true });
    expect(session.messages().at(-1)).toEqual({ role: 'assistant', content: '{"city":"Lyon"}' });
  });

  it('a structured send on Claude Sonnet 5.5: the JSON output format marker carries the schema, the system prompt does not repeat it, and the JSON text answer is parsed', async () => {
    const k = key(); const s = script('anthropic', k, { replies: [reply.text('{"city":"Lyon"}')] });
    const r = await agent({ ...base(k), provider: 'anthropic', model: 'claude-sonnet-5-5' }).session('s')
      .send('where?', { responseSchema: z.object({ city: z.string() }) });
    expect(r.object).toEqual({ city: 'Lyon' });
    expect(r.text).toBe('{"city":"Lyon"}');
    expect(s.seen[0].options.responseFormat).toMatchObject({ _agentosUseToolForStructuredOutput: true, route: 'json_schema' });
    expect(systemText(s.seen[0])).not.toContain(SCHEMA_LINE);
  });

  it('a structured send on Claude Fable 5.1 keeps the schema answer when an onAfterGeneration hook returns other text', async () => {
    const k = key(); const s = script('anthropic', k, { replies: [reply.text('{"city":"Lyon"}')] });
    const r = await agent({
      ...base(k),
      provider: 'anthropic',
      model: 'claude-fable-5-1',
      onAfterGeneration: async (result) => ({ ...result, text: 'Rewritten by a hook.' }),
    }).session('s').send('where?', { responseSchema: z.object({ city: z.string() }) });
    // The gateway lifts the JSON text answer into structuredOutput, so the hook's text does not replace it.
    expect(r.object).toEqual({ city: 'Lyon' });
    expect(r.text).toBe('{"city":"Lyon"}');
    expect(s.seen[0].options.responseFormat).toMatchObject({ route: 'json_schema' });
  });

  it('a structured send on Claude Sonnet 5.5 with a record schema (outside the JSON output format): the schema rides the system prompt, and the JSON text answer is parsed', async () => {
    const k = key(); const s = script('anthropic', k, { replies: [reply.text('{"city":"Lyon","scores":{"a":1}}')] });
    const r = await agent({ ...base(k), provider: 'anthropic', model: 'claude-sonnet-5-5' }).session('s')
      .send('where?', { responseSchema: z.object({ city: z.string(), scores: z.record(z.string(), z.number()) }) });
    expect(r.object).toEqual({ city: 'Lyon', scores: { a: 1 } });
    expect(s.seen[0].options.responseFormat).toBeUndefined();
    // No payload carries this schema to the model, so the request's system prompt does.
    expect(systemText(s.seen[0])).toContain(SCHEMA_LINE);
    expect(systemText(s.seen[0])).toContain('"scores"');
  });

  it('a structured send on Claude Sonnet 4.6 with a record schema (outside the JSON output format) keeps the forced tool: the schema tool call becomes the object', async () => {
    const k = key(); const s = script('anthropic', k, { replies: [reply.schemaTool('scores', { city: 'Lyon', scores: { a: 1 } })] });
    const r = await agent({ ...base(k), provider: 'anthropic', model: 'claude-sonnet-4-6' }).session('s')
      .send('where?', { responseSchema: z.object({ city: z.string(), scores: z.record(z.string(), z.number()) }), schemaName: 'scores' });
    expect(r.object).toEqual({ city: 'Lyon', scores: { a: 1 } });
    expect(r.finishReason).toBe('stop');
    expect(s.seen[0].options.responseFormat).toMatchObject({ _agentosUseToolForStructuredOutput: true, route: 'forced_tool', tool: { name: 'scores' } });
    // The forced tool carries the schema, so the system prompt does not repeat it.
    expect(systemText(s.seen[0])).not.toContain(SCHEMA_LINE);
  });

  it('a structured send cut off at maxTokens on Claude Sonnet 5.5 (the JSON output format) rejects naming the cut-off; the step keeps its own text and the call reports length', async () => {
    const k = key(); const cut = '{"city":"Ly';
    script('anthropic', k, { replies: [reply.cutOff(cut)] });
    const events: LlmUsageEvent[] = [];
    setGlobalLlmObserver((event) => { events.push(event); });
    try {
      const stepTexts: string[] = [];
      const session = agent({
        ...base(k), provider: 'anthropic', model: 'claude-sonnet-5-5',
        onAfterGeneration: async (result) => { stepTexts.push(result.text); return result; },
      }).session('s');
      const error = await session.send('where?', { responseSchema: z.object({ city: z.string() }), maxTokens: 16 }).then(() => undefined, (e: unknown) => e);
      expect(error).toBeInstanceOf(ObjectGenerationError);
      expect((error as ObjectGenerationError).message).toContain('cut off at maxTokens (16)');
      expect((error as ObjectGenerationError).rawText).toBe(cut);
      // Nothing was lifted: the step's text is the model's text, not a JSON string of it.
      expect(stepTexts).toEqual([cut]);
      expect(events.map((e) => e.finishReason)).toEqual(['length']);
      expect(session.messages()).toEqual([]);
    } finally {
      setGlobalLlmObserver(null);
    }
  });

  it.each([
    { name: 'beside JSON that matches the schema', content: '{"city":"Lyon"}' },
    { name: 'with no text', content: null },
  ])('a structured send the model refused ($name) rejects naming the refusal, keeps nothing and asks for no repair', async ({ content }) => {
    // OpenAI's refusal field on the final chunk; the JSON beside it is no answer to parse.
    const chunk = { id: 'stub', object: 'chat.completion.chunk', created: 0, modelId: 'stub-model' };
    const refused = [
      ...(content ? [{ ...chunk, choices: [], responseTextDelta: content }] : []),
      {
        ...chunk,
        isFinal: true,
        choices: [{ index: 0, message: { role: 'assistant', content }, finishReason: 'stop', refusal: "I'm sorry, I cannot assist with that request." }],
        usage: { promptTokens: 12, completionTokens: 11, totalTokens: 23 },
      },
    ];
    const k = key(); const s = script('openai', k, { replies: [refused] });
    const session = agent(base(k)).session('s');
    const error = await session
      .send('where?', { responseSchema: z.object({ city: z.string() }) })
      .then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(ObjectGenerationError);
    expect((error as ObjectGenerationError).message).toContain('the model refused the request');
    expect(session.messages()).toEqual([]);
    expect(s.seen).toHaveLength(1);
  });

  it('a structured send whose first step was refused after whole tool calls rejects though a later step answers the schema', async () => {
    // A provider that sends the calls on a chunk before the final one: the GMI takes them before the refusal arrives,
    // the tool round runs and a second step answers. The refused step still ends the send.
    const chunk = { id: 'stub', object: 'chat.completion.chunk', created: 0, modelId: 'stub-model' };
    const callsThenRefusal = [
      { ...chunk, choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'lookup', arguments: '{}' } }] }, finishReason: null }] },
      { ...chunk, isFinal: true, choices: [{ index: 0, message: { role: 'assistant', content: null }, finishReason: 'stop', refusal: 'No.' }], usage: { promptTokens: 12, completionTokens: 2, totalTokens: 14 } },
    ];
    const k = key(); const s = script('openai', k, { replies: [callsThenRefusal, reply.text('{"city":"Lyon"}')] });
    const session = agent(base(k, { tools: [lookupTool(async () => ({ success: true, output: 'x' }))] })).session('s');
    const error = await session
      .send('where?', { responseSchema: z.object({ city: z.string() }) })
      .then((value: unknown) => value, (e: unknown) => e);
    expect(s.seen).toHaveLength(2);
    expect(error).toBeInstanceOf(ObjectGenerationError);
    expect(error).toMatchObject({ refusal: 'No.', message: 'session.send: the model refused the request instead of writing the object' });
    expect(session.messages()).toEqual([]);
  });

  it('a send whose last step refused after a tool step returns that step\'s own text beside the refusal, not the earlier step\'s', async () => {
    const chunk = { id: 'stub', object: 'chat.completion.chunk', created: 0, modelId: 'stub-model' };
    const refused = [
      { ...chunk, isFinal: true, choices: [{ index: 0, message: { role: 'assistant', content: null }, finishReason: 'stop', refusal: "I can't help with that." }], usage: { promptTokens: 12, completionTokens: 6, totalTokens: 18 } },
    ];
    const k = key(); script('openai', k, { replies: [reply.tools([{ id: 'c1', name: 'lookup', args: { q: 'room' } }], 'Let me check.'), refused] });
    const r = await agent(base(k, { tools: [lookupTool(async () => ({ success: true, output: 'room 4' }))] })).session('s').send('book the room');
    expect(r).toMatchObject({ text: '', refusal: "I can't help with that.", finishReason: 'stop' });
  });

  it('a stream the model refused resolves its refusal message beside empty text, as send() returns it', async () => {
    const chunk = { id: 'stub', object: 'chat.completion.chunk', created: 0, modelId: 'stub-model' };
    const refusal = "I'm sorry, I cannot assist with that request.";
    const refused = () => [
      { ...chunk, choices: [], refusalDelta: "I'm sorry, " },
      { ...chunk, choices: [], refusalDelta: 'I cannot assist with that request.' },
      { ...chunk, isFinal: true, choices: [{ index: 0, message: { role: 'assistant', content: null }, finishReason: 'stop', refusal }], usage: { promptTokens: 12, completionTokens: 11, totalTokens: 23 } },
    ];
    const k = key(); script('openai', k, { replies: [refused(), refused(), reply.text('Plain.')] });
    const a = agent(base(k));
    const session = a.session('s');
    const streamed = session.stream('plan my week');
    expect(await streamed.text).toBe('');
    expect(await streamed.finishReason).toBe('stop');
    expect(await streamed.refusal).toBe(refusal);
    // The agent's own stream reports it the same way, and a turn the model answered resolves no refusal.
    const direct = a.stream('plan my week');
    expect(await direct.refusal).toBe(refusal);
    const plain = session.stream('hi');
    expect(await plain.text).toBe('Plain.');
    expect(await plain.refusal).toBeUndefined();
    await a.close();
  });

  it('a structured send stopped at maxTokens whose JSON parses but misses a required field rejects naming the cut-off, not a schema mismatch', async () => {
    // The cut-off is read from the step's own finish reason, and the error carries the issues.
    const k = key(); script('anthropic', k, { replies: [reply.cutOff('{"city":"Lyon"}')] });
    const session = agent({ ...base(k), provider: 'anthropic', model: 'claude-sonnet-5-5' }).session('s');
    const error = await session
      .send('where?', { responseSchema: z.object({ city: z.string(), country: z.string() }), maxTokens: 16 })
      .then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(ObjectGenerationError);
    expect((error as ObjectGenerationError).message).toContain('cut off at maxTokens (16)');
    expect((error as ObjectGenerationError).validationErrors).toBeDefined();
    expect(session.messages()).toEqual([]);
  });

  it('a structured send stopped at maxTokens whose JSON parses and matches the schema still rejects naming the cut-off: nothing is lifted from a cut-off, and the call reports length', async () => {
    const k = key(); script('anthropic', k, { replies: [reply.cutOff('{"city":"Lyon"}')] });
    const events: LlmUsageEvent[] = [];
    setGlobalLlmObserver((event) => { events.push(event); });
    try {
      const stepTexts: string[] = [];
      const session = agent({
        ...base(k), provider: 'anthropic', model: 'claude-sonnet-5-5',
        onAfterGeneration: async (result) => { stepTexts.push(result.text); return result; },
      }).session('s');
      const error = await session
        .send('where?', { responseSchema: z.object({ city: z.string() }), maxTokens: 16 })
        .then(() => undefined, (e: unknown) => e);
      expect(error).toBeInstanceOf(ObjectGenerationError);
      expect((error as ObjectGenerationError).message).toContain('cut off at maxTokens (16)');
      expect((error as ObjectGenerationError).rawText).toBe('{"city":"Lyon"}');
      expect((error as ObjectGenerationError).validationErrors).toBeUndefined();
      expect(stepTexts).toEqual(['{"city":"Lyon"}']);
      expect(events.map((e) => e.finishReason)).toEqual(['length']);
      expect(session.messages()).toEqual([]);
    } finally {
      setGlobalLlmObserver(null);
    }
  });

  it('a structured send whose forced schema tool call stopped at the output limit with the arguments {} rejects naming the cut-off, though {} fits a schema whose fields are optional', async () => {
    const k = key();
    const s = script('anthropic', k, { replies: [reply.cutSchemaTool('scores', '{}')] });
    const events: LlmUsageEvent[] = [];
    setGlobalLlmObserver((event) => { events.push(event); });
    try {
      const session = agent({ ...base(k), provider: 'anthropic', model: 'claude-sonnet-4-6' }).session('s');
      const error = await session
        .send('where?', { responseSchema: z.object({ scores: z.record(z.string(), z.number()).optional() }), schemaName: 'scores', maxTokens: 1 })
        .then(() => undefined, (e: unknown) => e);
      expect(error).toBeInstanceOf(ObjectGenerationError);
      expect((error as ObjectGenerationError).message).toContain('cut off at maxTokens (1)');
      expect((error as ObjectGenerationError).rawText).toBe('{}');
      expect(events.map((e) => e.finishReason)).toEqual(['length']);
      // The route was the forced tool, and the cut call was not run as a tool.
      expect(s.seen[0].options.responseFormat).toMatchObject({ route: 'forced_tool', tool: { name: 'scores' } });
      expect(s.seen).toHaveLength(1);
      expect(session.messages()).toEqual([]);
    } finally {
      setGlobalLlmObserver(null);
    }
  });

  it('a structured send whose forced schema tool call was cut off rejects naming the cut-off: the cut arguments are the step\'s text, never a tool the turn runs', async () => {
    const k = key(); const cut = '{"city":"Lyon","scores":{"a":';
    const s = script('anthropic', k, { replies: [reply.cutSchemaTool('scores', cut)] });
    const events: LlmUsageEvent[] = [];
    setGlobalLlmObserver((event) => { events.push(event); });
    try {
      const stepTexts: string[] = [];
      const session = agent({
        ...base(k, { tools: [lookupTool(async () => ({ success: true }))] }), provider: 'anthropic', model: 'claude-sonnet-4-6',
        onAfterGeneration: async (result) => { stepTexts.push(result.text); return result; },
      }).session('s');
      const error = await session
        .send('where?', { responseSchema: z.object({ city: z.string(), scores: z.record(z.string(), z.number()) }), schemaName: 'scores', maxTokens: 16 })
        .then(() => undefined, (e: unknown) => e);
      expect(error).toBeInstanceOf(ObjectGenerationError);
      expect((error as ObjectGenerationError).message).toContain('cut off at maxTokens (16)');
      expect((error as ObjectGenerationError).rawText).toBe(cut);
      expect(stepTexts).toEqual([cut]);
      expect(events.map((e) => e.finishReason)).toEqual(['length']);
      // One model call: the cut call was not run as a tool, so no tool round asked the model again.
      expect(s.seen).toHaveLength(1);
    } finally {
      setGlobalLlmObserver(null);
    }
  });

  it('a structured send in OpenAI JSON mode (a schema strict mode cannot take) carries the schema in its system prompt; a strict one does not repeat it', async () => {
    const k = key(); const s = script('openai', k, { replies: [reply.text('{"city":"Lyon","scores":{"a":1}}'), reply.text('{"city":"Lyon"}')] });
    const session = agent(base(k)).session('s');
    const loose = await session.send('where?', { responseSchema: z.object({ city: z.string(), scores: z.record(z.string(), z.number()) }) });
    expect(loose.object).toEqual({ city: 'Lyon', scores: { a: 1 } });
    // JSON mode takes no schema: the model sees it only in the prompt.
    expect(s.seen[0].options.responseFormat).toEqual({ type: 'json_object' });
    expect(systemText(s.seen[0])).toContain(SCHEMA_LINE);
    expect(systemText(s.seen[0])).toContain('"scores"');
    const strict = await session.send('where?', { responseSchema: z.object({ city: z.string() }) });
    expect(strict.object).toEqual({ city: 'Lyon' });
    expect((s.seen[1].options.responseFormat as { type?: string }).type).toBe('json_schema');
    expect(systemText(s.seen[1])).not.toContain(SCHEMA_LINE);
  });

  it('a structured send on an agent with tools carries no chain-of-thought instruction, as agent() sends none once the tools are stripped; a plain send keeps it', async () => {
    const k = key(); const s = script('openai', k, { replies: [reply.text('{"city":"Lyon"}'), reply.text('Hi.')] });
    const session = agent(base(k, { tools: [lookupTool(async () => ({ success: true }))] })).session('s');
    expect((await session.send('where?', { responseSchema: z.object({ city: z.string() }) })).object).toEqual({ city: 'Lyon' });
    // The step goes without tools, and an instruction to reason about which tool to pick invites prose before the JSON.
    expect(s.seen[0].options.tools).toBeUndefined();
    expect(systemText(s.seen[0])).not.toContain(DEFAULT_COT_INSTRUCTION);
    await session.send('hi');
    expect(s.seen[1].options.tools).toBeDefined();
    expect(systemText(s.seen[1])).toContain(DEFAULT_COT_INSTRUCTION);
  });

  it('chainOfThought: false sends no chain-of-thought instruction, tools or not', async () => {
    const k = key(); const s = script('openai', k, { replies: [reply.text('Hi.')] });
    await agent(base(k, { tools: [lookupTool(async () => ({ success: true }))], chainOfThought: false })).session('s').send('hi');
    expect(s.seen[0].options.tools).toBeDefined();
    expect(systemText(s.seen[0])).not.toContain(DEFAULT_COT_INSTRUCTION);
  });

  it('generate keeps no history; close releases sessions', async () => {
    const k = key(); const s = script('openai', k, { replies: [reply.text('A.'), reply.text('B.')] });
    const a = agent(base(k));
    await a.generate('one');
    await a.generate('two');
    expect(s.seen[1].messages.filter((m) => m.role !== 'system').map((m) => m.content)).toEqual(['two']);
    const session = a.session('s');
    await a.close();
    expect(session.messages()).toEqual([]);
  });

  it('history: false keeps nothing between sends', async () => {
    const k = key(); const s = script('openai', k, { replies: [reply.text('One.'), reply.text('Two.')] });
    const session = agent(base(k, { history: false })).session('s');
    await session.send('first');
    await session.send('second');
    expect(s.seen[1].messages.filter((m) => m.role !== 'system').map((m) => m.content)).toEqual(['second']);
    expect(session.messages()).toEqual([]);
  });

  it('the code-word case: clear() leaves nothing of the earlier exchange in the next request', async () => {
    const k = key(); const s = script('openai', k, { replies: [reply.text('Noted.'), reply.text('I do not know.')] });
    const session = agent(base(k, { cognition: 'full', memory: false })).session('s');
    await session.send('the code word is heron');
    session.clear();
    await session.send('what is the code word?');
    expect(JSON.stringify(s.seen[1].messages)).not.toContain('heron');
  });

  it("reseed() refuses a row whose role the session does not carry, naming its index and role, and the history stays as it was", async () => {
    const k = key(); const s = script('openai', k, { replies: [reply.text('One.'), reply.text('Two.')] });
    const session = agent(base(k)).session('s');
    await session.send('first');
    const before = session.messages();
    expect(() => session.reseed([{ role: 'system', content: 'x' } as never, { role: 'user', content: 'hi' }])).toThrow(
      /^reseed rejected: .*\bindex 0\b.*'system'/,
    );
    expect(session.messages()).toEqual(before);
    await session.send('second');
    // The refused row reaches the model in no form: not as the agent's own reply, not as any message.
    const sent = s.seen[1].messages.filter((m) => m.role !== 'system');
    expect(sent.map((m) => [m.role, m.content])).toEqual([['user', 'first'], ['assistant', 'One.'], ['user', 'second']]);
    expect(s.seen[1].messages.some((m) => m.content === 'x')).toBe(false);
  });

  it('reseed() takes user, assistant and paired tool rows, and the next request carries them', async () => {
    const k = key(); const s = script('openai', k, { replies: [reply.text('Glad to help.')] });
    const session = agent(base(k, { tools: [lookupTool(async () => ({ success: true, output: { found: 'x' } }))] })).session('s');
    const snapshot: SessionTranscriptMessage[] = [
      { role: 'user', content: 'find x' },
      { role: 'assistant', content: 'Let me check.', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: '{"found":"x"}' },
      { role: 'assistant', content: 'Found x.' },
    ];
    session.reseed(snapshot);
    expect(session.messages()).toEqual(snapshot);
    await session.send('thanks');
    const sent = s.seen[0].messages.filter((m) => m.role !== 'system');
    expect(sent.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant', 'user']);
    expect(sent[1].tool_calls?.[0]?.id).toBe('c1');
    expect(sent[2].tool_call_id).toBe('c1');
    expect(sent.map((m) => m.content)).toEqual(['find x', 'Let me check.', '{"found":"x"}', 'Found x.', 'thanks']);
  });

  it('two concurrent sends on one session run one after the other', async () => {
    const k = key(); const s = script('openai', k, { replies: [reply.text('First.'), reply.text('Second.')] });
    const session = agent(base(k)).session('s');
    const [a, b] = await Promise.all([session.send('one'), session.send('two')]);
    expect([a.text, b.text]).toEqual(['First.', 'Second.']);
    expect(s.seen[1].messages.map((m) => m.content)).toContain('First.');
  });

  it('close() stops a running send: it rejects with the abort error, and the id starts empty', async () => {
    const k = key(); const s = script('openai', k, { replies: [reply.text('Late.')] });
    const a = agent(base(k));
    const pending = a.session('s').send('one');
    await a.session('s').close();
    await expect(pending).rejects.toMatchObject({ code: GMIErrorCode.LLM_PROVIDER_ERROR, message: expect.stringMatching(/abort/i) });
    // The turn reached its model call after close() had aborted it: no request was sent.
    expect(s.seen).toHaveLength(0);
    expect(a.session('s').messages()).toEqual([]);
  });

  it('close() during a slow tool of step 0: the next step sends no provider request, and the send rejects with the abort error', async () => {
    // A provider that does not pass the signal to fetch would send, and bill, a request started after close().
    const k = key(); const toolStarted = gate(); const toolDone = gate();
    const s = script('openai', k, { replies: [reply.tools([{ id: 'c1', name: 'lookup', args: { q: 'x' } }]), reply.text('Late.')] });
    const slowLookup = lookupTool(async () => {
      toolStarted.open();
      await toolDone.opened;
      return { success: true, output: { found: 'x' } };
    });
    const session = agent(base(k, { tools: [slowLookup] })).session('s');
    try {
      const outcome = session.send('find x').then(() => 'resolved', (error: unknown) => error);
      await toolStarted.opened;
      const closed = session.close();
      toolDone.open();
      expect(await Promise.race([closed.then(() => 'closed'), sleep(2_000).then(() => 'still waiting')])).toBe('closed');
      expect(await outcome).toMatchObject({ code: GMIErrorCode.LLM_PROVIDER_ERROR, message: expect.stringMatching(/abort/i) });
      // Step 0's request only: step 1 started after close() and sent nothing.
      expect(s.seen).toHaveLength(1);
      expect(s.aborts).toBe(0);
    } finally {
      toolDone.open();
    }
  });

  it("a send's own signal that aborts during a tool of the turn's last step ends the turn as it does in an earlier step, though no model call follows", async () => {
    // maxSteps: 1, so the tool round is the turn's last step: no model call comes after it to read the stop.
    const k = key();
    const s = script('openai', k, { replies: [reply.tools([{ id: 'c1', name: 'lookup', args: { q: 'x' } }])] });
    const controller = new AbortController();
    const reason = new Error('the caller moved on');
    // The caller stops the turn while the tool runs, and the tool finishes.
    const lookup = lookupTool(async () => {
      controller.abort(reason);
      return { success: true, output: { found: 'x' } };
    });
    const session = agent(base(k, { tools: [lookup], maxSteps: 1 })).session('s');

    const outcome = await session.send('find x', { abortSignal: controller.signal }).then(() => 'resolved', (error: unknown) => error);
    // The send rejects with the signal's reason, never as a turn that ran out of steps.
    expect(outcome).toBe(reason);
    // The tool round ran (the precondition) after the turn's one model call, and its step is kept, marked partial.
    expect(s.seen).toHaveLength(1);
    expect(session.messages().at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'c1', partial: true });
  });

  it('close() during a provider request held open aborts it and returns at once; the send rejects with the abort error', async () => {
    const k = key(); const g = gate();
    const s = script('openai', k, { replies: [reply.hold([], g.opened, reply.text('Late.'))] });
    const session = agent(base(k)).session('s');
    try {
      const outcome = session.send('one').then(() => 'resolved', (error: unknown) => error);
      await vi.waitFor(() => expect(s.seen).toHaveLength(1));
      expect(await Promise.race([session.close().then(() => 'closed'), sleep(2_000).then(() => 'still waiting')])).toBe('closed');
      expect(s.aborts).toBe(1);
      expect(await outcome).toMatchObject({ code: GMIErrorCode.LLM_PROVIDER_ERROR, message: expect.stringMatching(/abort/i) });
    } finally {
      g.open();
    }
  });

  it('close() during a request whose provider reads the abort signal only when an event arrives returns at once; the send rejects with the abort error', async () => {
    // Anthropic, Gemini and Ollama check the signal per streamed event, so a request
    // stalled before its first byte holds them until their own timeout (90 s for Anthropic).
    const k = key(); const g = gate();
    const s = script('anthropic', k, { replies: [reply.stall([], g.opened, reply.text('Late.'))] });
    const session = agent({ ...base(k), provider: 'anthropic', model: 'claude-sonnet-5-5' }).session('s');
    try {
      const outcome = session.send('one').then(() => 'resolved', (error: unknown) => error);
      await vi.waitFor(() => expect(s.seen).toHaveLength(1));
      expect(await Promise.race([session.close().then(() => 'closed'), sleep(2_000).then(() => 'still waiting')])).toBe('closed');
      expect(await outcome).toMatchObject({ code: GMIErrorCode.LLM_PROVIDER_ERROR, message: expect.stringMatching(/abort/i) });
    } finally {
      g.open();
    }
  });

  it('close() during a reply from a provider that ignores the abort signal returns at once, and the stream left behind is closed after a bounded read, not at its end', async () => {
    // A custom IProvider may never read options.abortSignal. This one sends a delta, then 1,999
    // more once the gate opens, aborted or not; closing its generator is what ends its request.
    const k = key(); const g = gate();
    const streamed = reply.ignoringSignal(2_000, g.opened);
    script('openai', k, { replies: [streamed] });
    const session = agent(base(k)).session('s');
    try {
      const outcome = session.send('one').then(() => 'resolved', (error: unknown) => error);
      await vi.waitFor(() => expect(streamed.record.yielded).toBe(1));
      expect(await Promise.race([session.close().then(() => 'closed'), sleep(2_000).then(() => 'still waiting')])).toBe('closed');
      expect(await outcome).toMatchObject({ code: GMIErrorCode.LLM_PROVIDER_ERROR, message: expect.stringMatching(/abort/i) });

      g.open();
      await vi.waitFor(() => expect(streamed.record.closedAfter).toBeDefined());
      // The delta sent before close(), then at most 32 read in the background before the
      // generator is closed: not the whole reply.
      expect(streamed.record.closedAfter).toBeLessThanOrEqual(1 + 32);
    } finally {
      g.open();
    }
  });

  it("a send's own abort signal ends that turn with the signal's reason and leaves the session open; close() still ends a turn sent with a signal", async () => {
    const k = key(); const g = gate();
    const s = script('openai', k, { replies: [reply.hold([], g.opened, reply.text('Late.')), reply.text('Next.'), reply.hold([], g.opened, reply.text('Late.'))] });
    const session = agent(base(k)).session('s');
    try {
      const controller = new AbortController();
      const reason = new Error('deadline passed');
      const first = session.send('one', { abortSignal: controller.signal }).then(() => 'resolved', (error: unknown) => error);
      await vi.waitFor(() => expect(s.seen).toHaveLength(1));
      controller.abort(reason);
      expect(await first).toBe(reason);
      // The session stays open: the next send runs on it.
      expect((await session.send('two')).text).toBe('Next.');
      // close() still stops a turn whose caller passed a signal of its own.
      const third = session.send('three', { abortSignal: new AbortController().signal }).then(() => 'resolved', (error: unknown) => error);
      await vi.waitFor(() => expect(s.seen).toHaveLength(3));
      expect(await Promise.race([session.close().then(() => 'closed'), sleep(2_000).then(() => 'still waiting')])).toBe('closed');
      expect(await third).toMatchObject({ code: GMIErrorCode.LLM_PROVIDER_ERROR, message: expect.stringMatching(/abort/i) });
    } finally {
      g.open();
    }
  });

  it("a stream's own abort signal ends that turn with an error part and leaves the session open", async () => {
    const k = key(); const g = gate();
    const s = script('openai', k, { replies: [reply.hold([], g.opened, reply.text('Late.')), reply.text('Next.')] });
    const session = agent(base(k)).session('s');
    try {
      const controller = new AbortController();
      const r = session.stream('one', { abortSignal: controller.signal });
      await vi.waitFor(() => expect(s.seen).toHaveLength(1));
      controller.abort(new Error('deadline passed'));
      // Nobody opens the gate: the turn ends only because the caller's signal aborted its request.
      expect(await Promise.race([r.finishReason, sleep(2_000).then(() => 'still running')])).toBe('error');
      expect(s.aborts).toBe(1);
      const parts: Array<{ type: string }> = [];
      for await (const part of r.fullStream) parts.push(part);
      expect(parts.some((part) => part.type === 'text')).toBe(false);
      expect(parts.at(-1)?.type).toBe('error');
      // The session stays open: the next send runs on it.
      expect((await session.send('two')).text).toBe('Next.');
    } finally {
      g.open();
    }
  });

  it('a session that streams many turns leaves no listener behind on the signal close() aborts', async () => {
    const warnings: Error[] = [];
    const onWarning = (warning: Error): void => {
      warnings.push(warning);
    };
    process.on('warning', onWarning);
    try {
      const k = key(); script('openai', k, { replies: Array.from({ length: 12 }, () => reply.text('ok')) });
      const session = agent(base(k)).session('s');
      for (let i = 0; i < 12; i++) expect(await session.stream(`turn ${i}`).text).toBe('ok');
      // Node reports a listener leak on an AbortSignal past ten listeners, on a later tick.
      await new Promise((resolve) => setImmediate(resolve));
      expect(warnings.filter((warning) => warning.name === 'MaxListenersExceededWarning').map((warning) => warning.message)).toEqual([]);
    } finally {
      process.off('warning', onWarning);
    }
  });

  it("an onAfterGeneration override to '' makes stream().text ''", async () => {
    const k = key(); script('openai', k, { replies: [reply.text('raw text')] });
    const session = agent(base(k, { onAfterGeneration: async (res: { text: string }) => ({ ...res, text: '' }) })).session('s');
    expect(await session.stream('hi').text).toBe('');
  });

  it('a clear while the turn waits for its memory context keeps that turn out of the history', async () => {
    const k = key(); script('openai', k, { replies: [reply.text('Late reply.')] });
    let releaseContext!: () => void;
    const held = new Promise<void>((resolve) => {
      releaseContext = resolve;
    });
    const getContext = vi.fn(async (_text: string) => {
      await held;
      return null;
    });
    const session = agent(base(k, { memoryProvider: { getContext } })).session('s');
    const pending = session.send('first');
    await vi.waitFor(() => expect(getContext).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    session.clear();
    releaseContext();
    expect((await pending).text).toBe('Late reply.');
    expect(session.messages()).toEqual([]);
  });

  it('a primary with no credentials: send rejects with CONFIGURATION_ERROR, naming the missing key', async () => {
    vi.stubEnv('OPENAI_API_KEY', '');
    const session = agent({ runtime: 'gmi', provider: 'openai', model: 'stub-model', fallbackProviders: [] }).session('s');
    await expect(session.send('go')).rejects.toMatchObject({ code: GMIErrorCode.CONFIGURATION_ERROR, message: expect.stringContaining('No API key for openai') });
    expect(session.messages()).toEqual([]);
  });

  it('a provider error before any output: send rejects with the GMI code and the store keeps nothing', async () => {
    const k = key(); script('openai', k, { replies: [Object.assign(new Error('bad request'), { httpStatus: 400 })] });
    const session = agent(base(k)).session('s');
    await expect(session.send('go')).rejects.toMatchObject({ code: GMIErrorCode.LLM_PROVIDER_ERROR });
    expect(session.messages()).toEqual([]);
  });

  it('onBeforeToolExecution returning null skips the tool as agent() does; session.usage reports the turn', async () => {
    const k = key(); script('openai', k, { replies: [reply.tools([{ id: 'c1', name: 'lookup', args: {} }]), reply.text('Blocked.')] });
    const execute = vi.fn(async () => ({ success: true, output: 1 }));
    const session = agent(base(k, { tools: [lookupTool(execute)], onBeforeToolExecution: async () => null })).session('s');
    const r = await session.send('go');
    expect(execute).not.toHaveBeenCalled();
    expect(r.toolCalls[0].error).toBe('Skipped by onBeforeToolExecution hook');
    expect((await session.usage()).totalTokens).toBe(29);
  });

  it('onBeforeGeneration sees the prompt and can replace it; onAfterGeneration rewrites the text and the stored reply', async () => {
    const k = key(); const s = script('openai', k, { replies: [reply.text('raw text')] });
    const seen: Array<{ step: number; provider: string; model: string; prompt: string | undefined }> = [];
    const session = agent(base(k, {
      onBeforeGeneration: async (ctx: { messages: Array<{ role: string; content: unknown }>; step: number; provider: string; model: string; prompt: string | undefined }) => {
        seen.push({ step: ctx.step, provider: ctx.provider, model: ctx.model, prompt: ctx.prompt });
        return { ...ctx, messages: [...ctx.messages, { role: 'system', content: 'APPENDED' }] };
      },
      onAfterGeneration: async (res: { text: string }) => ({ ...res, text: res.text.toUpperCase() }),
    })).session('s');
    const r = await session.send('hi');
    expect(seen).toEqual([{ step: 0, provider: 'openai', model: 'stub-model', prompt: 'hi' }]);
    expect(s.seen[0].messages.at(-1)).toEqual({ role: 'system', content: 'APPENDED' });
    expect(r.text).toBe('RAW TEXT');
    expect(session.messages().at(-1)).toMatchObject({ role: 'assistant', content: 'RAW TEXT' });
  });

  it("memoryProvider: getContext text is a data block in a user message before the turn's, observe runs for both sides", async () => {
    const k = key(); const s = script('openai', k, { replies: [reply.text('Done.')] });
    const getContext = vi.fn(async (_text: string) => ({ contextText: 'RECALL: likes tea' }));
    const observe = vi.fn(async (_role: string, _text: string) => undefined);
    await agent(base(k, { instructions: 'Be brief.', memoryProvider: { getContext, observe } })).session('s').send('hi');
    expect(getContext).toHaveBeenCalledTimes(1);
    const messages = s.seen[0].messages;
    expect(messages.filter((m) => m.role === 'system').map((m) => m.content)).toEqual([`Be brief.\n\n${MEMORY_RECALL_SYSTEM_LINE}`]);
    const turnIndex = messages.map((m) => m.role).lastIndexOf('user');
    expect(String(messages[turnIndex].content)).toContain('hi');
    const block = messages[turnIndex - 1];
    expect(block.role).toBe('user');
    const raw = String(block.content);
    expect(raw.startsWith('<memory_recall>') && raw.endsWith('</memory_recall>')).toBe(true);
    expect(JSON.parse(raw.slice('<memory_recall>'.length, -'</memory_recall>'.length)).items).toEqual([{ text: 'RECALL:^likes^tea' }]);
    await vi.waitFor(() => expect(observe).toHaveBeenCalledTimes(2));
    expect(observe.mock.calls).toEqual([
      ['user', 'hi', expect.objectContaining({ sessionId: 's' })],
      ['assistant', 'Done.', expect.objectContaining({ sessionId: 's' })],
    ]);
  });

  it('onFallback hears the move to a fallback hop, and one that throws does not fail that hop', async () => {
    const k = key(); const fb = key();
    script('anthropic', k, { initThrows: Object.assign(new Error('503 unavailable'), { httpStatus: 503 }) });
    script('openai', fb, { replies: [reply.text('From the fallback.')] });
    vi.stubEnv('OPENAI_API_KEY', fb);
    const onFallback = vi.fn((_error: Error, _provider: string) => {
      throw new Error('a listener bug');
    });
    const r = await agent({ ...base(k), provider: 'anthropic', model: 'claude-x', fallbackProviders: [{ provider: 'openai', model: 'stub-model' }], onFallback }).session('s').send('hi');
    expect(r).toMatchObject({ text: 'From the fallback.', provider: 'openai' });
    expect(onFallback).toHaveBeenCalledWith(expect.any(Error), 'openai');
  });

  it("with onFallback set, a refusal still passes over the policy chain's Claude legs, and onFallback hears the refusal", async () => {
    const k = key(); const claudeKey = key(); const nextKey = key();
    const primary = script('openai', k, { replies: [Object.assign(new Error('The model declined.'), { code: 'content_filter' })] });
    const claude = script('anthropic', claudeKey, { replies: [reply.text('From Claude.')] });
    const next = script('openai', nextKey, { replies: [reply.text('From the next leg.')] });
    vi.stubEnv('ANTHROPIC_API_KEY', claudeKey);
    vi.stubEnv('OPENAI_API_KEY', nextKey);
    const onFallback = vi.fn((_error: Error, _provider: string) => undefined);
    const r = await agent({
      ...base(k),
      fallbackProviders: [
        { provider: 'anthropic', model: 'claude-x', origin: 'policy-default' },
        { provider: 'openai', model: 'stub-model-b', origin: 'policy-default' },
      ],
      onFallback,
    }).session('s').send('hi');
    expect(r).toMatchObject({ text: 'From the next leg.', provider: 'openai' });
    expect([primary.seen.length, claude.seen.length, next.seen.length]).toEqual([1, 0, 1]);
    expect(onFallback).toHaveBeenCalledWith(expect.objectContaining({ message: 'The model declined.' }), 'openai');
  });

  it('close() leaves the tools the caller passed running', async () => {
    const k = key(); script('openai', k, { replies: [reply.text('ok')] });
    const shutdown = vi.fn(async () => undefined);
    const tool = { id: 'lookup-v1', name: 'lookup', description: 'Look up.', inputSchema: { type: 'object' }, execute: async () => ({ success: true }), shutdown };
    const a = agent(base(k, { tools: { lookup: tool } }));
    await a.session('s').send('hi');
    await a.close();
    expect(shutdown).not.toHaveBeenCalled();
  });

  it('options the GMI path cannot honour throw at construction, or at the call for a per-call override, naming the option', async () => {
    expect(() => agent({ ...base(key()), voice: { enabled: true } as never })).toThrow(/voice/);
    expect(() => agent({ ...base(key()), channels: { discord: { token: 'x' } } })).toThrow(/channels/);
    await expect(agent(base(key())).generate('hi', { system: 'other' } as never)).rejects.toThrow(/system/);
    expect(() => agent(base(key())).stream('hi', { messages: [] } as never)).toThrow(/messages/);
  });

  it("voice, avatar and channels configs that set only enabled: false count as unset, as agent() counts them: the agent constructs and answers", async () => {
    const k = key(); script('openai', k, { replies: [reply.text('Hello.')] });
    const a = agent(base(k, { voice: { enabled: false }, avatar: { enabled: false }, channels: { discord: { enabled: false } } }));
    expect((await a.generate('hi')).text).toBe('Hello.');
  });

  it('a voice, avatar or channels config that sets enabled: true throws at construction even when its other fields are all unset', () => {
    // diarization is a boolean of VoiceConfig; a channel with an empty bot token is still turned on.
    expect(() => agent({ ...base(key()), voice: { enabled: true, diarization: false } })).toThrow(/'voice'/);
    expect(() => agent({ ...base(key()), avatar: { enabled: true, styleProjections: [] } as never })).toThrow(/'avatar'/);
    expect(() => agent({ ...base(key()), channels: { discord: { enabled: true, botToken: '' } } })).toThrow(/'channels'/);
  });
});

describe("agent({ runtime: 'gmi' }) resolves the model and builds memory on first use", () => {
  it('construction reads no environment: the first call fails as agent() fails, and a key set before a call is used', async () => {
    // Only OPENAI_API_KEY is probed, so a CLI on the runner's PATH cannot answer.
    setProviderPriority(['openai']);
    vi.stubEnv('OPENAI_API_KEY', '');
    const early = agent({ runtime: 'gmi', fallbackProviders: [] });
    const later = agent({ runtime: 'gmi', fallbackProviders: [] });
    const legacyError = await agent({ fallbackProviders: [] }).generate('hi').then(() => undefined, (error: unknown) => error);
    expect(legacyError).toBeInstanceOf(Error);
    await expect(early.generate('hi')).rejects.toThrow((legacyError as Error).message);

    const k = key(); script('openai', k, { replies: [reply.text('From the environment.'), reply.text('Again.')] });
    vi.stubEnv('OPENAI_API_KEY', k);
    expect((await later.session('s').send('hi')).text).toBe('From the environment.');
    // The failed resolution was not kept: the agent that failed resolves now.
    expect((await early.generate('hi')).text).toBe('Again.');
  });

  it('memory checks that need the environment wait for the first call, which names memory.embedding; the others run at construction', async () => {
    vi.stubEnv('OPENAI_API_KEY', '');
    vi.stubEnv('GEMINI_API_KEY', '');
    vi.stubEnv('OLLAMA_BASE_URL', '');
    expect(() => agent(base(key(), { memory: { embedding: { provider: 'anthropic' } } }))).toThrow(/Anthropic has no embedding models/);
    expect(() => agent(base(key(), { memory: { embedding: { provider: 'ollama', model: 'mxbai-embed-large', dimension: 0 } } }))).toThrow(/positive integer/);
    expect(() => agent(base(key(), { memory: { embedding: { provider: 'ollama', model: 'mxbai-embed-large' } } }))).toThrow(/memory\.embedding\.dimension/);

    const k = key(); const s = script('openai', k, { replies: [reply.text('Hi.')] });
    const session = agent(base(k, { memory: true })).session('s');
    await expect(session.send('hi')).rejects.toThrow(/memory\.embedding/);
    expect(s.seen).toHaveLength(0);

    const emb = key(); const e = script('openai', emb);
    vi.stubEnv('OPENAI_API_KEY', emb);
    expect((await session.send('hi')).text).toBe('Hi.');
    expect(e.embedCalls).toBeGreaterThan(0);
  });

  it('a memory build that fails is not kept: the next send builds it again', async () => {
    const k = key(); const emb = key();
    const s = script('openai', k, { replies: [reply.text('Hello.')] });
    const e = script('openai', emb, { initThrows: Object.assign(new Error('503 upstream unavailable'), { httpStatus: 503 }) });
    vi.stubEnv('OPENAI_API_KEY', emb);
    const session = agent(base(k, plainMemory())).session('s');
    await expect(session.send('hi')).rejects.toThrow(/memory\.embedding/);
    e.initThrows = undefined;
    expect((await session.send('hi')).text).toBe('Hello.');
    expect(e.embedCalls).toBeGreaterThan(0);
    expect(s.seen).toHaveLength(1);
  });

  it("each session's memory is its own unless sessions share a user id; closing one session leaves the shared memory to the others", async () => {
    const k = key(); const emb = key();
    const s = script('openai', k, { replies: [reply.text('Noted.'), reply.text('No idea.'), reply.text('Noted.'), reply.text('In the vault.')] });
    script('openai', emb);
    vi.stubEnv('OPENAI_API_KEY', emb);
    const a = agent(base(k, plainMemory()));

    await a.session('alice-1').send(FACT);
    await a.session('bob-1').send(QUESTION);
    expect(JSON.stringify(s.seen[1].messages)).not.toContain('vault');

    await a.session('carol-1', { userId: 'carol' }).send(FACT);
    expect(() => a.session('carol-1', { userId: 'mallory' })).toThrow(/already runs as user 'carol'/);
    await a.session('carol-1').close();
    await a.session('carol-2', { userId: 'carol' }).send(QUESTION);
    expect(JSON.stringify(s.seen[3].messages)).toContain('vault');
    await a.close();
  });

  it('two sessions opened with an anonymous user id share no memory: an anonymous id names no user', async () => {
    const k = key(); const emb = key();
    const s = script('openai', k, { replies: [reply.text('Noted.'), reply.text('No idea.')] });
    script('openai', emb);
    vi.stubEnv('OPENAI_API_KEY', emb);
    const a = agent(base(k, plainMemory()));

    await a.session('kiosk-a', { userId: 'anonymous' }).send(FACT);
    await a.session('kiosk-b', { userId: 'anonymous' }).send(QUESTION);
    expect(JSON.stringify(s.seen[1].messages)).not.toContain('vault');
    await a.close();
  });

  it("an id the agent's learning.anonymousUserIds names is no user either: two sessions opened with it share no memory", async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const k = key(); const emb = key();
    const s = script('openai', k, { replies: Array.from({ length: 6 }, () => reply.text('Noted.')) });
    script('openai', emb);
    vi.stubEnv('OPENAI_API_KEY', emb);
    const a = agent(base(k, { ...plainMemory(), learning: { anonymousUserIds: ['kiosk'] } }));

    await a.session('kiosk-a', { userId: 'kiosk' }).send(FACT);
    const before = s.seen.length;
    await a.session('kiosk-b', { userId: 'kiosk' }).send(QUESTION);
    const asked = s.seen.slice(before).filter((call) => JSON.stringify(call.messages).includes(QUESTION));
    expect(asked.length).toBeGreaterThan(0);
    for (const call of asked) expect(JSON.stringify(call.messages)).not.toContain('vault');
    await a.close();
  });

  it('a session id opened again after close() starts empty for cognitive memory as for history; opened with a user id, it keeps that user\'s memory', async () => {
    const k = key(); const emb = key();
    const s = script('openai', k, { replies: ['Noted.', 'No idea.', 'Noted.', 'In the vault.'].map((text) => reply.text(text)) });
    script('openai', emb);
    vi.stubEnv('OPENAI_API_KEY', emb);
    const a = agent(base(k, plainMemory()));

    // One kiosk session id, two people, no user id: the second must not recall the first's fact.
    const first = a.session('kiosk-1');
    await first.send(FACT);
    await first.close();
    const second = a.session('kiosk-1');
    expect(second.messages()).toEqual([]);
    await second.send(QUESTION);
    expect(JSON.stringify(s.seen[1].messages)).not.toContain('vault');

    // The same reuse with a user id: that user's fact is recalled.
    await a.session('desk-1', { userId: 'dana' }).send(FACT);
    await a.session('desk-1').close();
    await a.session('desk-1', { userId: 'dana' }).send(QUESTION);
    expect(JSON.stringify(s.seen[3].messages)).toContain('vault');
    await a.close();
  });

  it("a session id opened again after close() runs its tools under the id the caller opened, and its memory still recalls nothing of the closed session", async () => {
    const k = key(); const emb = key();
    const s = script('openai', k, { replies: [reply.text('Noted.'), reply.tools([{ id: 'c1', name: 'lookup', args: { q: 'deploy key' } }]), reply.text('No idea.')] });
    script('openai', emb);
    vi.stubEnv('OPENAI_API_KEY', emb);
    // A tool that keys app state on the session: it records the ids its context carries.
    const seenByTool: Array<Record<string, unknown>> = [];
    const lookup = {
      name: 'lookup',
      description: 'Look up.',
      inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
      execute: async (_args: Record<string, unknown>, ctx: { sessionData?: Record<string, unknown>; userContext?: { userId?: string } }) => {
        seenByTool.push({ sessionId: ctx.sessionData?.sessionId, conversationId: ctx.sessionData?.conversationId, userId: ctx.userContext?.userId });
        return { success: true, output: 'nothing filed' };
      },
    };
    const a = agent(base(k, { ...plainMemory(), tools: [lookup] }));

    const first = a.session('kiosk-1');
    await first.send(FACT);
    await first.close();
    await a.session('kiosk-1').send(QUESTION);

    expect(seenByTool).toEqual([{ sessionId: 'kiosk-1', conversationId: 'kiosk-1', userId: 'kiosk-1' }]);
    // Both model calls of the reopened session's turn: no recall of the closed session's fact.
    expect(s.seen).toHaveLength(3);
    expect(JSON.stringify(s.seen[1].messages)).not.toContain('vault');
    expect(JSON.stringify(s.seen[2].messages)).not.toContain('vault');
    await a.close();
  });

  /** A tool that records the id of the GMI it runs under, which a session names after its memory scope ('gmi-<scope id>'). */
  const gmiIdTool = (gmiIds: string[]) => ({
    name: 'lookup',
    description: 'Look up.',
    inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
    execute: async (_args: Record<string, unknown>, ctx: { gmiId?: string }) => {
      gmiIds.push(String(ctx.gmiId));
      return { success: true, output: 'nothing filed' };
    },
  });
  const lookupThenAnswer = (id: string) => [reply.tools([{ id, name: 'lookup', args: { q: 'deploy key' } }]), reply.text('Done.')];

  it("one record per session id gives each reopening a memory scope of its own, through 1,000 opens and closes of the id; agent.close() starts a new memory and empties the record, so the id's next opening is its first", async () => {
    const k = key(); const emb = key();
    script('openai', k, { replies: [...lookupThenAnswer('c1'), ...lookupThenAnswer('c2')] });
    script('openai', emb);
    vi.stubEnv('OPENAI_API_KEY', emb);
    const gmiIds: string[] = [];
    const a = agent(base(k, { ...plainMemory(), tools: [gmiIdTool(gmiIds)] }));

    for (let i = 0; i < 1_000; i++) await a.session('kiosk-1').close();
    await a.session('kiosk-1').send(QUESTION);
    await a.close();
    await a.session('kiosk-1').send(QUESTION);

    // The opening after the 1,000 closes gets a scope of its own; the opening after
    // agent.close() is the id's first in the new memory, so its scope is the id.
    expect(gmiIds).toEqual([expect.stringMatching(/^gmi-kiosk-1:[0-9a-f-]{36}$/), 'gmi-kiosk-1']);
    await a.close();
  });

  it('an agent without cognitive memory keeps no record of the session ids it opened: an id opened again after close() runs as it did the first time', async () => {
    const k = key();
    script('openai', k, { replies: [...lookupThenAnswer('c1'), ...lookupThenAnswer('c2')] });
    const gmiIds: string[] = [];
    // The review's input: a server agent with no memory that opens a session per request and closes it.
    const a = agent(base(k, { tools: [gmiIdTool(gmiIds)] }));

    const first = a.session('cart-1');
    await first.send(QUESTION);
    await first.close();
    await a.session('cart-1').send(QUESTION);

    expect(gmiIds).toEqual(['gmi-cart-1', 'gmi-cart-1']);
    await a.close();
  });

  it("a session's memory context names no memory of another session; sessions that share a user id still see each other's", async () => {
    const k = key(); const emb = key();
    const s = script('openai', k, { replies: ['Noted.', 'Kept.', 'No idea.', 'Noted.', 'Kept.', 'In the vault.'].map((text) => reply.text(text)) });
    script('openai', emb);
    vi.stubEnv('OPENAI_API_KEY', emb);
    const a = agent(base(k, plainMemory()));
    /** The memory trace ids a request's prompt names: the active-context list of its memory block. */
    const traceIdsIn = (request: { messages: unknown }): string[] => JSON.stringify(request.messages).match(/mt_[0-9a-f-]{36}/g) ?? [];

    await a.session('alice-1').send(FACT);
    await a.session('alice-1').send('Keep that safe for me.');
    // Alice's second request lists the memories of her first exchange as her active context.
    expect(traceIdsIn(s.seen[1]).length).toBeGreaterThan(0);

    // Bob has no memories yet: his request names none, Alice's included.
    await a.session('bob-1').send(QUESTION);
    expect(traceIdsIn(s.seen[2])).toEqual([]);
    expect(JSON.stringify(s.seen[2].messages)).not.toContain('vault');

    // One user in two sessions: the second recalls the fact and names a memory of the first.
    await a.session('carol-1', { userId: 'carol' }).send(FACT);
    await a.session('carol-1').send('Keep that safe for me.');
    const carolIds = traceIdsIn(s.seen[4]);
    expect(carolIds.length).toBeGreaterThan(0);
    await a.session('carol-2', { userId: 'carol' }).send(QUESTION);
    expect(JSON.stringify(s.seen[5].messages)).toContain('vault');
    expect(traceIdsIn(s.seen[5]).some((id) => carolIds.includes(id))).toBe(true);
    await a.close();
  });
});

describe('agent() routes on runtime', () => {
  it("runtime: 'gmi' builds the agent on the GMI path, whose diagnostics name gmi(); runtime: 'legacy' keeps the helper's", () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const warnings = (): string[] => warn.mock.calls.map(([message]) => String(message));

    agent({ ...base(key()), discovery: { enabled: true }, cognitiveMechanisms: {} });
    expect(warnings()).toContain('[AgentOS] gmi() accepted config it does not enforce yet: discovery.');
    expect(warnings().some((message) => message.includes('lightweight helper'))).toBe(false);

    warn.mockClear();
    agent({ ...base(key()), runtime: 'legacy', discovery: { enabled: true } });
    expect(warnings().some((message) => message.includes('lightweight helper'))).toBe(true);
    expect(warnings().some((message) => message.includes('gmi()'))).toBe(false);
  });
});
