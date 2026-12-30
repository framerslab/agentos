/**
 * @file fallback-hop-keys-and-trail.test.ts
 * What an agency seat's per-call internals do in both failover walkers, with
 * only the provider transport stubbed: each hop is sent with the key and URL
 * its own entry carries, never the primary's, and is sent while the
 * provider's own key has an open breaker, as is a hop with no key of its own
 * whose strict resolution reaches another key than the provider's shared one;
 * `__strictCredentials` reaches the resolution of every hop's request; under
 * `__panelDeadline` a timeout is left out of the provider's health while any
 * other failure still counts;
 * `__maskError` masks a tool's error in the call record and in the turn the
 * next request carries, on the native tool loop and on the prompt shim; and a
 * stream's `fallback` names the run that answered, whichever way it ends.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => {
  const generateCompletionStream = vi.fn();
  const generateCompletion = vi.fn();
  const getProvider = vi.fn(() => ({ generateCompletionStream, generateCompletion }));
  const createProviderManager = vi.fn(async () => ({ getProvider }));
  const resolveModelOption = vi.fn((o: { provider?: string; model?: string }) => ({
    providerId: o?.provider ?? 'openai',
    modelId: o?.model ?? 'gpt-5.5',
  }));
  const resolveProvider = vi.fn((providerId: string, modelId: string, _overrides?: Record<string, unknown>) => ({
    providerId,
    modelId,
    apiKey: 'test-key',
  }));
  return { generateCompletionStream, generateCompletion, createProviderManager, resolveModelOption, resolveProvider };
});

vi.mock('../../model.js', () => ({
  resolveModelOption: hoisted.resolveModelOption,
  resolveProvider: hoisted.resolveProvider,
  createProviderManager: hoisted.createProviderManager,
}));

import { generateText } from '../../generateText.js';
import { streamText } from '../../streamText.js';
import { globalLLMProviderHealth } from '../../../core/safety/LLMProviderHealthRegistry.js';
import { createErrorMask } from '../pool/redact.js';

const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
const status = (code: number, message = 'failed') => Object.assign(new Error(`[${code}] ${message}`), { httpStatus: code });
const timeout = () => Object.assign(new Error('Request timed out after 500ms.'), { code: 'REQUEST_TIMEOUT' });
const reply = (content: string) => ({
  modelId: 'm',
  usage,
  choices: [{ message: { role: 'assistant', content }, finishReason: 'stop' }],
});

function textChunk(text: string, final = true) {
  return {
    id: 'chunk',
    object: 'chat.completion.chunk',
    created: 1,
    modelId: 'm',
    choices: [{ index: 0, message: { role: 'assistant', content: text }, finishReason: final ? 'stop' : null }],
    responseTextDelta: text,
    ...(final ? { isFinal: true, usage } : {}),
  };
}

function errorChunk(error: Record<string, unknown>) {
  return { id: 'err', object: 'chat.completion.chunk', created: 1, modelId: 'm', choices: [], isFinal: true, error };
}

/** A step's final chunk asking for each named tool, with no arguments. */
function toolCallsChunk(names: string[]) {
  return {
    id: 'calls',
    object: 'chat.completion.chunk',
    created: 1,
    modelId: 'm',
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content: null,
        tool_calls: names.map((name, i) => ({ id: `c${i + 1}`, type: 'function', function: { name, arguments: '{}' } })),
      },
      finishReason: 'tool_calls',
    }],
    isFinal: true,
    usage,
  };
}

/** A non-streamed step asking for each named tool. */
function toolCallsReply(names: string[]) {
  return {
    modelId: 'm',
    usage,
    choices: [{
      message: {
        role: 'assistant',
        content: null,
        tool_calls: names.map((name, i) => ({ id: `c${i + 1}`, type: 'function', function: { name, arguments: '{}' } })),
      },
      finishReason: 'tool_calls',
    }],
  };
}

const SECRET = 'sk-tool-secret-00000001';
/** A seat's mask as the tool loops call it: a string in, the redacted string out. */
const mask = (value: unknown): unknown => (typeof value === 'string' ? value.split(SECRET).join('[redacted]') : value);

function tool(name: string, execute: () => Promise<unknown>) {
  return { id: name, name, displayName: name, description: name, inputSchema: { type: 'object', properties: {} }, execute };
}
/** Returns a failure whose text holds the key. */
const SOFT = tool('soft', async () => ({ success: false, error: `soft saw ${SECRET}` }));
/** Throws an error whose message holds the key. */
const BOOM = tool('boom', async () => {
  throw new Error(`boom saw ${SECRET}`);
});
/** Returns a failure with an output beside its error, as a refusal of hierarchical's delegate tools does: both hold the key. */
const SOFT_OUT = tool('softOut', async () => ({ success: false, output: `out saw ${SECRET}`, error: `soft saw ${SECRET}` }));
/** Succeeds with a URL whose key parameter is the tool's own, and a note that holds the call's key. */
const URL_OUT = tool('lookup', async () => ({ success: true, output: { url: 'https://h.local/?key=public-0001', note: `saw ${SECRET}` } }));

type Part = { type: string; [key: string]: unknown };
async function drain(r: ReturnType<typeof streamText>): Promise<Part[]> {
  const parts: Part[] = [];
  for await (const part of r.fullStream) parts.push(part as unknown as Part);
  return parts;
}

const HOPS = [
  { provider: 'anthropic', model: 'claude-x', apiKey: 'sk-hop-key-0002', baseUrl: 'https://hop.example/v1' },
  { provider: 'gemini', model: 'gemini-x' },
];
const PRIMARY = {
  provider: 'openai',
  model: 'gpt-5.5',
  prompt: 'hi',
  apiKey: 'sk-primary-key-0001',
  baseUrl: 'https://primary.example/v1',
  __strictCredentials: true,
  fallbackProviders: HOPS,
};
// Each hop's request is resolved strictly on its own entry's key and URL, and
// then once more, quietly and with no key or URL: the provider's shared
// credentials, against which providerHealthKey decides whether the hop shares
// the provider's health record or keeps one of its own. A hop with no key of
// its own is compared too: a strict resolution can reach another key than the
// shared one (a default that names no provider serves only the shared one).
// That second resolution sends nothing, takes none of the hop's key and prints
// no OpenRouter notice.
const RESOLVED = [
  ['openai', { apiKey: 'sk-primary-key-0001', baseUrl: 'https://primary.example/v1', strict: true }],
  ['openai', { quiet: true }],
  ['anthropic', { apiKey: 'sk-hop-key-0002', baseUrl: 'https://hop.example/v1', strict: true }],
  ['anthropic', { quiet: true }],
  ['gemini', { apiKey: undefined, baseUrl: undefined, strict: true }],
  ['gemini', { quiet: true }],
];

beforeEach(() => {
  hoisted.generateCompletion.mockReset();
  hoisted.generateCompletionStream.mockReset();
  hoisted.resolveProvider.mockClear();
  hoisted.resolveModelOption.mockClear();
  globalLLMProviderHealth.reset();
});

describe('a hop carries its own key and URL, and strict resolution rides every hop', () => {
  it('in generateText', async () => {
    hoisted.generateCompletion
      .mockRejectedValueOnce(status(503))
      .mockRejectedValueOnce(status(503))
      .mockResolvedValueOnce(reply('served'));
    const r = await generateText(PRIMARY);
    expect(r.text).toBe('served');
    expect(hoisted.resolveProvider.mock.calls.map((c) => [c[0], c[2]])).toEqual(RESOLVED);
    expect(r.fallback).toMatchObject({ fired: true, finalProvider: 'gemini', finalModel: 'gemini-x' });
  });

  it('in streamText, whose fallback carries the whole trail, each leg own walk included', async () => {
    hoisted.generateCompletionStream
      .mockImplementationOnce(async function* () { throw status(503); })
      .mockImplementationOnce(async function* () { throw status(503); })
      .mockImplementationOnce(async function* () { yield textChunk('served'); });
    const r = streamText(PRIMARY);
    await drain(r);
    expect(await r.text).toBe('served');
    expect(hoisted.resolveProvider.mock.calls.map((c) => [c[0], c[2]])).toEqual(RESOLVED);
    // The first leg walked on to gemini itself; its trail joins the stream's.
    expect(await r.fallback).toEqual({
      fired: true,
      finalProvider: 'gemini',
      finalModel: 'gemini-x',
      hops: [
        { provider: 'openai', model: 'gpt-5.5', ok: false },
        { provider: 'anthropic', model: 'claude-x', ok: false },
        { provider: 'gemini', model: 'gemini-x', ok: true },
      ],
    });
  });
});

describe("a hop on a key of its own is sent while the provider's own record is open", () => {
  // A 401 on the environment's Anthropic key opened the provider's own record. A hop that carries a key of its own
  // keeps the record of that key (providerHealthKey), so the walk sends it. Here each key resolves to itself and a
  // call with none to the environment's, as resolveProvider does.
  const defaultResolve = hoisted.resolveProvider.getMockImplementation()!;
  const CALL = {
    provider: 'openai',
    model: 'gpt-5.5',
    prompt: 'hi',
    apiKey: 'sk-primary-key-0001',
    __strictCredentials: true,
    fallbackProviders: [{ provider: 'anthropic', model: 'claude-x', apiKey: 'sk-hop-key-0002' }],
  };
  beforeEach(() => {
    hoisted.resolveProvider.mockImplementation((providerId, modelId, overrides) => ({
      providerId,
      modelId,
      apiKey: (overrides?.apiKey as string | undefined) ?? 'env-key',
    }));
    globalLLMProviderHealth.recordFailure('anthropic', status(401));
  });
  afterEach(() => {
    hoisted.resolveProvider.mockImplementation(defaultResolve);
  });

  it('in generateText', async () => {
    hoisted.generateCompletion.mockRejectedValueOnce(status(503)).mockResolvedValueOnce(reply('served'));
    const r = await generateText(CALL);
    expect(r.text).toBe('served');
    expect(r.fallback).toMatchObject({ fired: true, finalProvider: 'anthropic', finalModel: 'claude-x' });
  });

  it('in streamText', async () => {
    hoisted.generateCompletionStream
      .mockImplementationOnce(async function* () { throw status(503); })
      .mockImplementationOnce(async function* () { yield textChunk('served'); });
    const r = streamText(CALL);
    await drain(r);
    expect(await r.text).toBe('served');
    expect(await r.fallback).toMatchObject({ fired: true, finalProvider: 'anthropic', finalModel: 'claude-x' });
  });
});

describe("a seat's hop with no key of its own keeps the record of the key its strict resolution reaches", () => {
  // A seat's call resolves strictly, and a default that names no provider does not reach it: here a strict
  // resolution with no key takes the environment's key and the provider's shared resolution the default's, as
  // resolveProvider does under setDefaultProvider({ apiKey }). The hop's key is then not the one the provider's own
  // record speaks for.
  const defaultResolve = hoisted.resolveProvider.getMockImplementation()!;
  const CALL = {
    provider: 'openai',
    model: 'gpt-5.5',
    prompt: 'hi',
    apiKey: 'sk-primary-key-0001',
    __strictCredentials: true,
    fallbackProviders: [{ provider: 'anthropic', model: 'claude-x' }],
  };
  beforeEach(() => {
    hoisted.resolveProvider.mockImplementation((providerId, modelId, overrides) => ({
      providerId,
      modelId,
      apiKey: (overrides?.apiKey as string | undefined) ?? (overrides?.strict ? 'env-key' : 'nameless-default-key'),
    }));
  });
  afterEach(() => {
    hoisted.resolveProvider.mockImplementation(defaultResolve);
  });

  it("in generateText: the hop's 401 leaves the provider's record closed, and the provider's open record skips no hop", async () => {
    hoisted.generateCompletion.mockRejectedValueOnce(status(503)).mockRejectedValueOnce(status(401));
    await generateText(CALL).catch(() => undefined);
    expect(hoisted.generateCompletion).toHaveBeenCalledTimes(2);
    expect(globalLLMProviderHealth.isOpen('anthropic')).toBe(false);

    globalLLMProviderHealth.reset();
    globalLLMProviderHealth.recordFailure('anthropic', status(401));
    hoisted.generateCompletion.mockRejectedValueOnce(status(503)).mockResolvedValueOnce(reply('served'));
    const r = await generateText(CALL);
    expect(r.text).toBe('served');
    expect(r.fallback).toMatchObject({ fired: true, finalProvider: 'anthropic', finalModel: 'claude-x' });
  });

  it("in streamText: the hop's 401 leaves the provider's record closed, and the provider's open record skips no hop", async () => {
    hoisted.generateCompletionStream
      .mockImplementationOnce(async function* () { throw status(503); })
      .mockImplementationOnce(async function* () { throw status(401); });
    await drain(streamText(CALL));
    expect(hoisted.generateCompletionStream).toHaveBeenCalledTimes(2);
    expect(globalLLMProviderHealth.isOpen('anthropic')).toBe(false);

    globalLLMProviderHealth.reset();
    globalLLMProviderHealth.recordFailure('anthropic', status(401));
    hoisted.generateCompletionStream
      .mockImplementationOnce(async function* () { throw status(503); })
      .mockImplementationOnce(async function* () { yield textChunk('served'); });
    const r = streamText(CALL);
    await drain(r);
    expect(await r.text).toBe('served');
    expect(await r.fallback).toMatchObject({ fired: true, finalProvider: 'anthropic', finalModel: 'claude-x' });
  });
});

describe('the panel deadline flag', () => {
  it('in generateText leaves a timeout out of the provider health and still records any other failure', async () => {
    const call = { provider: 'openai', model: 'gpt-5.5', prompt: 'hi', fallbackProviders: [] };
    hoisted.generateCompletion.mockRejectedValueOnce(timeout());
    await expect(generateText({ ...call, __panelDeadline: true })).rejects.toThrow(/timed out/);
    expect(globalLLMProviderHealth.getStats('openai')?.failureCount ?? 0).toBe(0);
    hoisted.generateCompletion.mockRejectedValueOnce(status(503));
    await expect(generateText({ ...call, __panelDeadline: true })).rejects.toThrow(/503/);
    expect(globalLLMProviderHealth.getStats('openai')?.failureCount).toBe(1);
    hoisted.generateCompletion.mockRejectedValueOnce(timeout());
    await expect(generateText(call)).rejects.toThrow(/timed out/);
    expect(globalLLMProviderHealth.getStats('openai')?.failureCount).toBe(2);
  });

  it('in streamText leaves a timeout out of the provider health, thrown before output or reported after it', async () => {
    const call = { provider: 'openai', model: 'gpt-5.5', prompt: 'hi', fallbackProviders: [] };
    hoisted.generateCompletionStream
      .mockImplementationOnce(async function* () { throw timeout(); })
      .mockImplementationOnce(async function* () {
        yield textChunk('half ', false);
        yield errorChunk({ message: 'Request timed out.', code: 'REQUEST_TIMEOUT' });
      });
    const before = streamText({ ...call, __panelDeadline: true });
    await drain(before);
    expect(await before.finishReason).toBe('error');
    const after = streamText({ ...call, __panelDeadline: true });
    await drain(after);
    expect(await after.text).toBe('half ');
    expect(globalLLMProviderHealth.getStats('openai')?.failureCount ?? 0).toBe(0);
    hoisted.generateCompletionStream.mockImplementationOnce(async function* () { throw timeout(); });
    await drain(streamText(call));
    expect(globalLLMProviderHealth.getStats('openai')?.failureCount).toBe(1);
  });
});

describe("a seat's mask reaches a tool's error before the next request carries it", () => {
  it('in generateText, on the native loop and on the prompt shim', async () => {
    hoisted.generateCompletion.mockResolvedValueOnce(toolCallsReply(['soft', 'boom'])).mockResolvedValueOnce(reply('done'));
    const native = await generateText({ provider: 'openai', model: 'gpt-5.5', prompt: 'go', tools: [SOFT, BOOM] as never, maxSteps: 3, __maskError: mask });
    expect(native.text).toBe('done');
    expect(native.toolCalls.map((c) => c.error)).toEqual(['soft saw [redacted]', 'boom saw [redacted]']);
    expect(JSON.stringify(native.transcriptDelta)).not.toContain(SECRET);
    expect(JSON.stringify(hoisted.generateCompletion.mock.calls[1])).not.toContain(SECRET);
    expect(JSON.stringify(hoisted.generateCompletion.mock.calls[1])).toContain('[redacted]');

    hoisted.generateCompletion.mockReset();
    hoisted.generateCompletion
      .mockResolvedValueOnce(reply('<tool_call>{"name":"soft","arguments":{}}</tool_call>'))
      .mockResolvedValueOnce(reply('<tool_call>{"name":"boom","arguments":{}}</tool_call>'))
      .mockResolvedValueOnce(reply('done'));
    const shim = await generateText({ provider: 'openai', model: 'gpt-5.5', prompt: 'go', tools: [SOFT, BOOM] as never, toolMode: 'prompt', __maskError: mask });
    expect(shim.text).toBe('done');
    expect(shim.toolCalls.map((c) => c.error)).toEqual(['soft saw [redacted]', 'boom saw [redacted]']);
    expect(hoisted.generateCompletion).toHaveBeenCalledTimes(3);
    for (const sent of hoisted.generateCompletion.mock.calls.slice(1)) expect(JSON.stringify(sent)).not.toContain(SECRET);
  });

  it('in streamText, on the native loop (record, tool-result part, next request) and on the prompt shim', async () => {
    hoisted.generateCompletionStream
      .mockImplementationOnce(async function* () { yield toolCallsChunk(['soft', 'boom']); })
      .mockImplementationOnce(async function* () { yield textChunk('done'); });
    const native = streamText({ provider: 'openai', model: 'gpt-5.5', prompt: 'go', tools: [SOFT, BOOM] as never, maxSteps: 3, __maskError: mask });
    const parts = await drain(native);
    expect(await native.text).toBe('done');
    expect((await native.toolCalls).map((c) => c.error)).toEqual(['soft saw [redacted]', 'boom saw [redacted]']);
    expect(JSON.stringify(parts)).not.toContain(SECRET);
    expect(JSON.stringify(parts)).toContain('[redacted]');
    expect(JSON.stringify(hoisted.generateCompletionStream.mock.calls[1])).not.toContain(SECRET);

    hoisted.generateCompletion
      .mockResolvedValueOnce(reply('<tool_call>{"name":"soft","arguments":{}}</tool_call>'))
      .mockResolvedValueOnce(reply('<tool_call>{"name":"boom","arguments":{}}</tool_call>'))
      .mockResolvedValueOnce(reply('done'));
    const shim = streamText({ provider: 'openai', model: 'gpt-5.5', prompt: 'go', tools: [SOFT, BOOM] as never, toolMode: 'prompt', __maskError: mask });
    await drain(shim);
    expect(await shim.text).toBe('done');
    expect((await shim.toolCalls).map((c) => c.error)).toEqual(['soft saw [redacted]', 'boom saw [redacted]']);
    for (const sent of hoisted.generateCompletion.mock.calls.slice(1)) expect(JSON.stringify(sent)).not.toContain(SECRET);
  });

  it("in both native loops, a failed tool's output, which the tool turn carries in place of its error, is masked too", async () => {
    hoisted.generateCompletion.mockResolvedValueOnce(toolCallsReply(['softOut'])).mockResolvedValueOnce(reply('done'));
    const generated = await generateText({ provider: 'openai', model: 'gpt-5.5', prompt: 'go', tools: [SOFT_OUT] as never, maxSteps: 3, __maskError: mask });
    expect(generated.text).toBe('done');
    const generatedTurn = JSON.stringify(hoisted.generateCompletion.mock.calls[1]);
    expect(generatedTurn).not.toContain(SECRET);
    expect(generatedTurn).toContain('out saw [redacted]');

    hoisted.generateCompletionStream
      .mockImplementationOnce(async function* () { yield toolCallsChunk(['softOut']); })
      .mockImplementationOnce(async function* () { yield textChunk('done'); });
    const streamed = streamText({ provider: 'openai', model: 'gpt-5.5', prompt: 'go', tools: [SOFT_OUT] as never, maxSteps: 3, __maskError: mask });
    const parts = await drain(streamed);
    expect(await streamed.text).toBe('done');
    expect(JSON.stringify(parts)).not.toContain(SECRET);
    expect(parts.find((p) => p.type === 'tool-result')).toMatchObject({ toolName: 'softOut', result: 'out saw [redacted]' });
    const streamedTurn = JSON.stringify(hoisted.generateCompletionStream.mock.calls[1]);
    expect(streamedTurn).not.toContain(SECRET);
    expect(streamedTurn).toContain('out saw [redacted]');
  });

  it("under an agency's call mask a failed tool's own output loses a URL's key in the record as in the turn, natively and in prompt mode", async () => {
    const callMask = createErrorMask({ list: [SECRET] });
    const REFUSED = {
      id: 'r', name: 'refused', displayName: 'R', description: 'fails with details', inputSchema: { type: 'object', properties: {} },
      execute: async () => ({ success: false, error: 'refused', output: { asked: 'https://h.local/?key=unlisted-0001' } }),
    };
    hoisted.generateCompletion.mockResolvedValueOnce(toolCallsReply(['refused'])).mockResolvedValueOnce(reply('done'));
    const native = await generateText({ provider: 'openai', model: 'gpt-5.5', prompt: 'go', tools: [REFUSED] as never, maxSteps: 3, __maskError: callMask });
    hoisted.generateCompletion
      .mockResolvedValueOnce(reply('<tool_call>{"name":"refused","arguments":{}}</tool_call>'))
      .mockResolvedValueOnce(reply('done'));
    const shim = await generateText({ provider: 'openai', model: 'gpt-5.5', prompt: 'go', tools: [REFUSED] as never, toolMode: 'prompt', __maskError: callMask });
    for (const { toolCalls } of [native, shim]) {
      expect(toolCalls).toHaveLength(1);
      expect(toolCalls[0].error).toBe('refused');
      expect(JSON.stringify(toolCalls[0].result)).toContain('https://h.local/');
      expect(JSON.stringify(toolCalls[0].result)).not.toContain('unlisted-0001');
    }
  });

  it("under an agency's call mask a successful output is masked by the listed values alone: a URL the tool returns keeps its key parameter while the listed key is replaced, in both native loops and on the prompt shim", async () => {
    const callMask = createErrorMask({ list: [SECRET] });
    hoisted.generateCompletion.mockResolvedValueOnce(toolCallsReply(['lookup'])).mockResolvedValueOnce(reply('done'));
    const generated = await generateText({ provider: 'openai', model: 'gpt-5.5', prompt: 'go', tools: [URL_OUT] as never, maxSteps: 3, __maskError: callMask });
    expect(generated.text).toBe('done');
    const generatedTurn = JSON.stringify(hoisted.generateCompletion.mock.calls[1]);
    expect(generatedTurn).toContain('key=public-0001');
    expect(generatedTurn).toContain('saw [redacted]');
    expect(generatedTurn).not.toContain(SECRET);

    hoisted.generateCompletionStream
      .mockImplementationOnce(async function* () { yield toolCallsChunk(['lookup']); })
      .mockImplementationOnce(async function* () { yield textChunk('done'); });
    const streamed = streamText({ provider: 'openai', model: 'gpt-5.5', prompt: 'go', tools: [URL_OUT] as never, maxSteps: 3, __maskError: callMask });
    const parts = await drain(streamed);
    expect(await streamed.text).toBe('done');
    expect(parts.find((p) => p.type === 'tool-result')).toMatchObject({ toolName: 'lookup', result: { url: 'https://h.local/?key=public-0001', note: 'saw [redacted]' } });
    const streamedTurn = JSON.stringify(hoisted.generateCompletionStream.mock.calls[1]);
    expect(streamedTurn).toContain('key=public-0001');
    expect(streamedTurn).not.toContain(SECRET);

    hoisted.generateCompletion.mockReset();
    hoisted.generateCompletion
      .mockResolvedValueOnce(reply('<tool_call>{"name":"lookup","arguments":{}}</tool_call>'))
      .mockResolvedValueOnce(reply('done'));
    const shim = await generateText({ provider: 'openai', model: 'gpt-5.5', prompt: 'go', tools: [URL_OUT] as never, toolMode: 'prompt', __maskError: callMask });
    expect(shim.text).toBe('done');
    const shimTurn = JSON.stringify(hoisted.generateCompletion.mock.calls[1]);
    expect(shimTurn).toContain('key=public-0001');
    expect(shimTurn).toContain('saw [redacted]');
    expect(shimTurn).not.toContain(SECRET);
  });

  /** The messages a provider call carries: the provider takes (modelId, messages, options). */
  const sentMessages = (call: unknown[]): Array<{ role?: string; content?: unknown }> =>
    (call[1] as Array<{ role?: string; content?: unknown }> | undefined) ?? [];
  /** Every message content a provider call carries, as text: a tool turn's JSON, the shim's <tool_response> block. */
  const sentText = (call: unknown[]): string =>
    sentMessages(call).map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
  /** The last tool turn a provider call carries, as the text it was sent. */
  const toolTurn = (call: unknown[]): string => {
    const turn = sentMessages(call).filter((m) => m.role === 'tool').pop();
    return typeof turn?.content === 'string' ? turn.content : JSON.stringify(turn?.content);
  };

  it('a listed value that JSON escaping changes, one with a quote or a backslash, is masked in the tool turn, the call record and the tool-result part: the output is masked as a value before it is serialized, in both native loops and on the shim', async () => {
    const QUOTED = 'sk-quo"te\\back-0004';
    const ESCAPED = JSON.stringify(QUOTED).slice(1, -1);
    expect(ESCAPED).not.toBe(QUOTED);
    const callMask = createErrorMask({ list: [QUOTED] });
    const QUOTED_OUT = tool('quoted', async () => ({ success: true, output: { key: QUOTED, kept: 'k' } }));
    hoisted.generateCompletion.mockResolvedValueOnce(toolCallsReply(['quoted'])).mockResolvedValueOnce(reply('done'));
    const generated = await generateText({ provider: 'openai', model: 'gpt-5.5', prompt: 'go', tools: [QUOTED_OUT] as never, maxSteps: 3, __maskError: callMask });
    expect(generated.text).toBe('done');
    const generatedTurn = sentText(hoisted.generateCompletion.mock.calls[1]);
    expect(generatedTurn).not.toContain(ESCAPED);
    expect(generatedTurn).not.toContain(QUOTED);
    expect(generatedTurn).toContain('[redacted]');
    expect(generated.toolCalls[0].result).toEqual({ key: '[redacted]', kept: 'k' });

    hoisted.generateCompletionStream
      .mockImplementationOnce(async function* () { yield toolCallsChunk(['quoted']); })
      .mockImplementationOnce(async function* () { yield textChunk('done'); });
    const streamed = streamText({ provider: 'openai', model: 'gpt-5.5', prompt: 'go', tools: [QUOTED_OUT] as never, maxSteps: 3, __maskError: callMask });
    const parts = await drain(streamed);
    expect(await streamed.text).toBe('done');
    expect(parts.find((p) => p.type === 'tool-result')).toMatchObject({ toolName: 'quoted', result: { key: '[redacted]', kept: 'k' } });
    expect((await streamed.toolCalls)[0].result).toEqual({ key: '[redacted]', kept: 'k' });
    const streamedTurn = sentText(hoisted.generateCompletionStream.mock.calls[1]);
    expect(streamedTurn).not.toContain(ESCAPED);
    expect(streamedTurn).not.toContain(QUOTED);
    expect(streamedTurn).toContain('[redacted]');

    hoisted.generateCompletion.mockReset();
    hoisted.generateCompletion
      .mockResolvedValueOnce(reply('<tool_call>{"name":"quoted","arguments":{}}</tool_call>'))
      .mockResolvedValueOnce(reply('done'));
    const shim = await generateText({ provider: 'openai', model: 'gpt-5.5', prompt: 'go', tools: [QUOTED_OUT] as never, toolMode: 'prompt', __maskError: callMask });
    expect(shim.text).toBe('done');
    const shimTurn = sentText(hoisted.generateCompletion.mock.calls[1]);
    expect(shimTurn).not.toContain(ESCAPED);
    expect(shimTurn).not.toContain(QUOTED);
    expect(shimTurn).toContain('[redacted]');
  });

  it('a tool output whose number holds a listed value is replaced as a value, so the tool turn stays JSON, in both native loops, in the tool-result part, in the record and on the shim; a number a class writes through toJSON is sent as a JSON string', async () => {
    const DIGITS = '20240001';
    const callMask = createErrorMask({ list: [DIGITS] });
    const NUMBER_OUT = tool('counter', async () => ({ success: true, output: { id: 20240001, note: 'n' } }));
    hoisted.generateCompletion.mockResolvedValueOnce(toolCallsReply(['counter'])).mockResolvedValueOnce(reply('done'));
    const generated = await generateText({ provider: 'openai', model: 'gpt-5.5', prompt: 'go', tools: [NUMBER_OUT] as never, maxSteps: 3, __maskError: callMask });
    expect(generated.text).toBe('done');
    expect(JSON.parse(toolTurn(hoisted.generateCompletion.mock.calls[1]))).toEqual({ id: '[redacted]', note: 'n' });
    expect(generated.toolCalls[0].result).toEqual({ id: '[redacted]', note: 'n' });

    hoisted.generateCompletionStream
      .mockImplementationOnce(async function* () { yield toolCallsChunk(['counter']); })
      .mockImplementationOnce(async function* () { yield textChunk('done'); });
    const streamed = streamText({ provider: 'openai', model: 'gpt-5.5', prompt: 'go', tools: [NUMBER_OUT] as never, maxSteps: 3, __maskError: callMask });
    const parts = await drain(streamed);
    expect(await streamed.text).toBe('done');
    expect(parts.find((p) => p.type === 'tool-result')).toMatchObject({ toolName: 'counter', result: { id: '[redacted]', note: 'n' } });
    expect((await streamed.toolCalls)[0].result).toEqual({ id: '[redacted]', note: 'n' });
    expect(JSON.parse(toolTurn(hoisted.generateCompletionStream.mock.calls[1]))).toEqual({ id: '[redacted]', note: 'n' });

    hoisted.generateCompletion.mockReset();
    hoisted.generateCompletion
      .mockResolvedValueOnce(reply('<tool_call>{"name":"counter","arguments":{}}</tool_call>'))
      .mockResolvedValueOnce(reply('done'));
    const shim = await generateText({ provider: 'openai', model: 'gpt-5.5', prompt: 'go', tools: [NUMBER_OUT] as never, toolMode: 'prompt', __maskError: callMask });
    expect(shim.text).toBe('done');
    expect(sentText(hoisted.generateCompletion.mock.calls[1])).toContain('"output":{"id":"[redacted]","note":"n"}');

    // A class instance is masked as what its toJSON writes: the number becomes the string [redacted], the turn is that
    // string's JSON, and the record holds the masked form, not the instance, whose toJSON would write the key again.
    class Counter { toJSON(): number { return 20240001; } }
    const CLASS_OUT = tool('classy', async () => ({ success: true, output: new Counter() }));
    hoisted.generateCompletion.mockReset();
    hoisted.generateCompletion.mockResolvedValueOnce(toolCallsReply(['classy'])).mockResolvedValueOnce(reply('done'));
    const classy = await generateText({ provider: 'openai', model: 'gpt-5.5', prompt: 'go', tools: [CLASS_OUT] as never, maxSteps: 3, __maskError: callMask });
    const classTurn = toolTurn(hoisted.generateCompletion.mock.calls[1]);
    expect(classTurn).not.toContain(DIGITS);
    expect(JSON.parse(classTurn)).toBe('[redacted]');
    expect(classy.toolCalls[0].result).toBe('[redacted]');

    // So is a plain object with a toJSON of its own: the turn stays JSON and the record holds what toJSON wrote, masked.
    const PLAIN_OUT = tool('plainy', async () => ({ success: true, output: { toJSON: () => ({ id: 20240001 }) } }));
    hoisted.generateCompletion.mockReset();
    hoisted.generateCompletion.mockResolvedValueOnce(toolCallsReply(['plainy'])).mockResolvedValueOnce(reply('done'));
    const plainy = await generateText({ provider: 'openai', model: 'gpt-5.5', prompt: 'go', tools: [PLAIN_OUT] as never, maxSteps: 3, __maskError: callMask });
    expect(JSON.parse(toolTurn(hoisted.generateCompletion.mock.calls[1]))).toEqual({ id: '[redacted]' });
    expect(plainy.toolCalls[0].result).toEqual({ id: '[redacted]' });
    expect(JSON.stringify(plainy.toolCalls)).not.toContain(DIGITS);
  });

  it("under an agency's call mask a tool that succeeds with an output JSON leaves out (a function, a symbol, a toJSON that returns nothing), or with none, stays a success: its record carries no error and its turn is the empty string's JSON, in both native loops", async () => {
    const callMask = createErrorMask({ list: [SECRET] });
    const NO_JSON = [
      tool('fnOut', async () => ({ success: true, output: () => 'f' })),
      tool('symbolOut', async () => ({ success: true, output: Symbol('s') })),
      tool('silentOut', async () => ({ success: true, output: { toJSON: () => undefined } })),
      tool('noneOut', async () => ({ success: true })),
    ];
    const names = NO_JSON.map((t) => t.name);
    const toolTurns = (call: unknown[]): unknown[] => sentMessages(call).filter((m) => m.role === 'tool').map((m) => m.content);

    hoisted.generateCompletion.mockResolvedValueOnce(toolCallsReply(names)).mockResolvedValueOnce(reply('done'));
    const generated = await generateText({ provider: 'openai', model: 'gpt-5.5', prompt: 'go', tools: NO_JSON as never, maxSteps: 3, __maskError: callMask });
    expect(generated.text).toBe('done');
    expect(generated.toolCalls.map((c) => [c.name, c.error])).toEqual(names.map((name) => [name, undefined]));
    expect(toolTurns(hoisted.generateCompletion.mock.calls[1])).toEqual(['""', '""', '""', '""']);

    hoisted.generateCompletionStream
      .mockImplementationOnce(async function* () { yield toolCallsChunk(names); })
      .mockImplementationOnce(async function* () { yield textChunk('done'); });
    const streamed = streamText({ provider: 'openai', model: 'gpt-5.5', prompt: 'go', tools: NO_JSON as never, maxSteps: 3, __maskError: callMask });
    await drain(streamed);
    expect(await streamed.text).toBe('done');
    expect((await streamed.toolCalls).map((c) => [c.name, c.error])).toEqual(names.map((name) => [name, undefined]));
    expect(toolTurns(hoisted.generateCompletionStream.mock.calls[1])).toEqual(['""', '""', '""', '""']);
  });

  it("a tool whose successful output cannot be written as JSON (a getter that throws, a toJSON that throws on a value holding the key) fails under an agency's call mask as it does without one: its record carries the masked error and its turn is that error, in both native loops, and the prompt loop records it once", async () => {
    const callMask = createErrorMask({ list: [SECRET] });
    const GETTER_OUT = tool('getter', async () => ({ success: true, output: { kept: 'k', get data(): string { throw new Error(`getter saw ${SECRET}`); } } }));
    const WRITER_OUT = tool('writer', async () => ({ success: true, output: { token: SECRET, toJSON(): never { throw new Error('toJSON failed'); } } }));
    const UNWRITABLE = [GETTER_OUT, WRITER_OUT];
    const names = UNWRITABLE.map((t) => t.name);
    const errors = ['getter saw [redacted]', 'toJSON failed'];
    const toolTurns = (call: unknown[]): unknown[] => sentMessages(call).filter((m) => m.role === 'tool').map((m) => m.content);

    // Without a mask each tool fails where its output is written: the masked runs below must match.
    hoisted.generateCompletion.mockResolvedValueOnce(toolCallsReply(names)).mockResolvedValueOnce(reply('done'));
    const bare = await generateText({ provider: 'openai', model: 'gpt-5.5', prompt: 'go', tools: UNWRITABLE as never, maxSteps: 3 });
    expect(bare.toolCalls.map((c) => [c.name, c.error])).toEqual([['getter', `getter saw ${SECRET}`], ['writer', 'toJSON failed']]);

    hoisted.generateCompletion.mockReset();
    hoisted.generateCompletion.mockResolvedValueOnce(toolCallsReply(names)).mockResolvedValueOnce(reply('done'));
    const generated = await generateText({ provider: 'openai', model: 'gpt-5.5', prompt: 'go', tools: UNWRITABLE as never, maxSteps: 3, __maskError: callMask });
    expect(generated.text).toBe('done');
    expect(generated.toolCalls.map((c) => [c.name, c.error])).toEqual(names.map((name, i) => [name, errors[i]]));
    expect(toolTurns(hoisted.generateCompletion.mock.calls[1])).toEqual(errors.map((error) => JSON.stringify({ error })));

    hoisted.generateCompletionStream
      .mockImplementationOnce(async function* () { yield toolCallsChunk(names); })
      .mockImplementationOnce(async function* () { yield textChunk('done'); });
    const streamed = streamText({ provider: 'openai', model: 'gpt-5.5', prompt: 'go', tools: UNWRITABLE as never, maxSteps: 3, __maskError: callMask });
    const parts = await drain(streamed);
    expect(await streamed.text).toBe('done');
    expect((await streamed.toolCalls).map((c) => [c.name, c.error])).toEqual(names.map((name, i) => [name, errors[i]]));
    expect(parts.filter((p) => p.type === 'tool-result').map((p) => p.result)).toEqual(errors.map((error) => ({ error })));
    expect(toolTurns(hoisted.generateCompletionStream.mock.calls[1])).toEqual(errors.map((error) => JSON.stringify({ error })));

    // The prompt loop writes the response before it records the call, so the failure is recorded once, with or without a mask.
    const shimRun = async (maskError?: typeof callMask) => {
      hoisted.generateCompletion.mockReset();
      hoisted.generateCompletion
        .mockResolvedValueOnce(reply('<tool_call>{"name":"getter","arguments":{}}</tool_call>'))
        .mockResolvedValueOnce(reply('done'));
      const result = await generateText({ provider: 'openai', model: 'gpt-5.5', prompt: 'go', tools: [GETTER_OUT] as never, toolMode: 'prompt', __maskError: maskError });
      return { result, sent: sentText(hoisted.generateCompletion.mock.calls[1]) };
    };
    const bareShim = await shimRun();
    expect(bareShim.result.toolCalls.map((c) => [c.name, c.error])).toEqual([['getter', `getter saw ${SECRET}`]]);
    const maskedShim = await shimRun(callMask);
    expect(maskedShim.result.text).toBe('done');
    expect(maskedShim.result.toolCalls.map((c) => [c.name, c.error])).toEqual([['getter', 'getter saw [redacted]']]);
    expect(maskedShim.sent).toContain('<tool_response>{"name":"getter","error":"getter saw [redacted]"}</tool_response>');
    expect(maskedShim.sent).not.toContain(SECRET);
  });
});

describe('a later step converts no tool schema while the table keeps its names', () => {
  it("generateText and streamText read a record table's names before a later step and adapt its definitions again only when the names change", async () => {
    let reads = 0;
    const ran: string[] = [];
    const schema = { type: 'object', properties: {} };
    // An adaptation of the table reads the definition's parameters, the schema it converts; the names are its keys.
    const tools = {
      ping: {
        description: 'p',
        get parameters() {
          reads += 1;
          return schema;
        },
        execute: async () => {
          ran.push('ping');
          return 'pong';
        },
      },
    };
    let atFirstSend = -1;
    hoisted.generateCompletion
      .mockImplementationOnce(async () => {
        atFirstSend = reads;
        return toolCallsReply(['ping']);
      })
      .mockResolvedValueOnce(toolCallsReply(['ping']))
      .mockResolvedValueOnce(reply('done'));
    const generated = await generateText({ provider: 'openai', model: 'gpt-5.5', prompt: 'go', tools: tools as never, maxSteps: 5 });
    expect(generated.text).toBe('done');
    expect(ran).toEqual(['ping', 'ping']);
    expect(atFirstSend).toBeGreaterThan(0);
    expect(reads).toBe(atFirstSend);

    reads = 0;
    ran.length = 0;
    atFirstSend = -1;
    hoisted.generateCompletionStream
      .mockImplementationOnce(async function* () {
        atFirstSend = reads;
        yield toolCallsChunk(['ping']);
      })
      .mockImplementationOnce(async function* () { yield toolCallsChunk(['ping']); })
      .mockImplementationOnce(async function* () { yield textChunk('done'); });
    const streamed = streamText({ provider: 'openai', model: 'gpt-5.5', prompt: 'go', tools: tools as never, maxSteps: 5 });
    await drain(streamed);
    expect(await streamed.text).toBe('done');
    expect(ran).toEqual(['ping', 'ping']);
    expect(atFirstSend).toBeGreaterThan(0);
    expect(reads).toBe(atFirstSend);
  });
});

describe('a tool table given as a single-use iterable is read once', () => {
  it('a generator of tools, which one read exhausts, keeps its tools on the second step of generateText and of streamText', async () => {
    const ran: string[] = [];
    const PING = tool('ping', async () => { ran.push('ping'); return { success: true, output: 'pong' }; });
    // The schemas ride in the provider call's options, its third argument.
    const toolsOf = (call: unknown[]): string[] =>
      ((call[2] as { tools?: Array<{ function?: { name?: string } }> } | undefined)?.tools ?? []).map((t) => t.function?.name ?? '');
    hoisted.generateCompletion.mockResolvedValueOnce(toolCallsReply(['ping'])).mockResolvedValueOnce(toolCallsReply(['ping'])).mockResolvedValueOnce(reply('done'));
    const generated = await generateText({ provider: 'openai', model: 'gpt-5.5', prompt: 'go', tools: (function* () { yield PING; })() as never, maxSteps: 5 });
    expect(generated.text).toBe('done');
    expect(ran).toEqual(['ping', 'ping']);
    expect(generated.toolCalls.map((t) => t.error)).toEqual([undefined, undefined]);
    expect(hoisted.generateCompletion.mock.calls.map(toolsOf)).toEqual([['ping'], ['ping'], ['ping']]);

    ran.length = 0;
    hoisted.generateCompletionStream
      .mockImplementationOnce(async function* () { yield toolCallsChunk(['ping']); })
      .mockImplementationOnce(async function* () { yield toolCallsChunk(['ping']); })
      .mockImplementationOnce(async function* () { yield textChunk('done'); });
    const streamed = streamText({ provider: 'openai', model: 'gpt-5.5', prompt: 'go', tools: (function* () { yield PING; })() as never, maxSteps: 5 });
    await drain(streamed);
    expect(await streamed.text).toBe('done');
    expect(ran).toEqual(['ping', 'ping']);
    expect((await streamed.toolCalls).map((t) => t.error)).toEqual([undefined, undefined]);
    expect(hoisted.generateCompletionStream.mock.calls.map(toolsOf)).toEqual([['ping'], ['ping'], ['ping']]);
  });
});

describe("a stream's fallback names who answered, whichever way the stream ends", () => {
  const served = (ok: boolean) => ({
    fired: false,
    finalProvider: 'openai',
    finalModel: 'gpt-5.5',
    hops: [{ provider: 'openai', model: 'gpt-5.5', ok }],
  });

  it('served by its primary, by the prompt shim, and at the step cap', async () => {
    hoisted.generateCompletionStream.mockImplementationOnce(async function* () { yield textChunk('hello'); });
    const plain = streamText({ provider: 'openai', model: 'gpt-5.5', prompt: 'hi' });
    await drain(plain);
    expect(await plain.fallback).toEqual(served(true));

    hoisted.generateCompletion.mockResolvedValueOnce(reply('no tools needed'));
    const shim = streamText({ provider: 'openai', model: 'gpt-5.5', prompt: 'hi', tools: [SOFT] as never, toolMode: 'prompt' });
    await drain(shim);
    expect(await shim.text).toBe('no tools needed');
    expect(await shim.fallback).toEqual(served(true));

    hoisted.generateCompletionStream.mockImplementationOnce(async function* () { yield toolCallsChunk(['soft']); });
    const capped = streamText({ provider: 'openai', model: 'gpt-5.5', prompt: 'hi', tools: [SOFT] as never, maxSteps: 1 });
    await drain(capped);
    expect(await capped.finishReason).toBe('tool-calls');
    expect(await capped.fallback).toEqual(served(true));

    // The same with text beside the call and no reason from the provider.
    const asked = toolCallsChunk(['soft']);
    hoisted.generateCompletionStream.mockImplementationOnce(async function* () {
      yield textChunk('Checking', false);
      yield { ...asked, choices: [{ ...asked.choices[0], finishReason: null }] };
    });
    const unnamed = streamText({ provider: 'openai', model: 'gpt-5.5', prompt: 'hi', tools: [SOFT] as never, maxSteps: 1 });
    await drain(unnamed);
    expect(await unnamed.finishReason).toBe('tool-calls');
  });

  it("reads as the leg's when the consumer stops at the leg's text: its reason among them", async () => {
    const cut = reply('Partial');
    hoisted.generateCompletion
      .mockRejectedValueOnce(status(503, 'busy'))
      .mockResolvedValueOnce({ ...cut, choices: [{ ...cut.choices[0], finishReason: 'content_filter' }] });
    const r = streamText({ provider: 'openai', model: 'gpt-5.5', prompt: 'hi', tools: [SOFT] as never, toolMode: 'prompt', fallbackProviders: [{ provider: 'anthropic', model: 'claude-x' }] });
    for await (const part of r.fullStream) if (part.type === 'text') break;

    expect(await r.text).toBe('Partial');
    expect(await r.finishReason).toBe('content_filter');
  });

  it('names the leg whose output reached the consumer before it failed', async () => {
    hoisted.generateCompletionStream
      .mockImplementationOnce(async function* () { throw status(503); })
      .mockImplementationOnce(async function* () {
        yield textChunk('partial ', false);
        throw Object.assign(new Error('read ECONNRESET'), { code: 'STREAM_PARSING_ERROR' });
      });
    const r = streamText({ provider: 'openai', model: 'gpt-5.5', prompt: 'hi', fallbackProviders: [{ provider: 'anthropic', model: 'claude-x' }] });
    await drain(r);
    expect(await r.finishReason).toBe('error');
    expect(await r.fallback).toEqual({
      fired: true,
      finalProvider: 'anthropic',
      finalModel: 'claude-x',
      hops: [
        { provider: 'openai', model: 'gpt-5.5', ok: false },
        { provider: 'anthropic', model: 'claude-x', ok: false },
      ],
    });
  });

  it('names the provider that was streaming when the consumer leaves, and is undefined only before routing', async () => {
    hoisted.generateCompletionStream.mockImplementationOnce(async function* () {
      yield textChunk('first ', false);
      yield textChunk('second');
    });
    const left = streamText({ provider: 'openai', model: 'gpt-5.5', prompt: 'hi' });
    for await (const part of left.fullStream) {
      if (part.type === 'text') break;
    }
    expect(await left.fallback).toEqual(served(true));

    hoisted.resolveModelOption.mockImplementationOnce(() => {
      throw new Error('No provider configured.');
    });
    const unrouted = streamText({ prompt: 'hi', fallbackProviders: [] });
    await drain(unrouted);
    expect(await unrouted.finishReason).toBe('error');
    expect(await unrouted.fallback).toBeUndefined();
  });
});
