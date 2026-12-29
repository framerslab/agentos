/**
 * A key given to a text or embedding call goes to the vendor the call names. With none named the call is refused before
 * any request, whatever vendors the environment holds keys of, through every function that takes one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { agent } from '../../agent.js';
import { embedText } from '../../embedText.js';
import { generateObject } from '../../generateObject.js';
import { generateText } from '../../generateText.js';
import { resolveModelOption } from '../../model.js';
import { streamText } from '../../streamText.js';
import { buildLlmCaller, buildSplitCallers } from '../../../orchestration/planning/buildLlmCaller.js';
import { clearDefaultProvider, setDefaultProvider } from '../global-default.js';

const key = { apiKey: 'customer-key' };
const prompt = 'hello';

/** The error a stream reports as its `error` part. */
async function streamError(stream: ReturnType<typeof streamText>): Promise<unknown> {
  for await (const part of stream.fullStream) if (part.type === 'error') return Promise.reject(part.error);
  return undefined;
}

describe('a text or embedding key and the vendor it goes to', () => {
  let request: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    request = vi.fn(async () => { throw new Error('no request belongs here'); });
    vi.stubGlobal('fetch', request);
    // The vendor detection would pick, and the one after it.
    vi.stubEnv('OPENROUTER_API_KEY', 'host-openrouter-key');
    vi.stubEnv('OPENAI_API_KEY', 'host-openai-key');
  });
  afterEach(() => { clearDefaultProvider(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  it.each<[string, () => Promise<unknown>]>([
    ['generateText', () => generateText({ ...key, prompt })],
    ['generateText with a model that names no provider', () => generateText({ ...key, model: 'claude-opus-5-5', prompt })],
    ['generateText with a base URL', () => generateText({ baseUrl: 'https://llm.example/v1', prompt })],
    ['streamText', () => streamError(streamText({ ...key, prompt }))],
    ['generateObject', () => generateObject({ ...key, prompt, schema: z.object({ a: z.string() }) })],
    ['embedText', () => embedText({ ...key, input: prompt })],
    ['agent', () => agent({ ...key, instructions: 'x' }).generate(prompt)],
    ['buildLlmCaller', () => buildLlmCaller(key)],
    ['buildSplitCallers', () => buildSplitCallers({ provider: 'openai', ...key }, key)],
  ])('%s refuses one with no provider', async (_name, call) => {
    const refused = await call().then(() => undefined, (error: Error) => error);
    expect(String(refused?.message)).toContain('needs provider');
    expect(String(refused?.message)).not.toContain('customer-key');
    expect(request).not.toHaveBeenCalled();
  });

  it('takes the provider a model id or the global default names', () => {
    expect(resolveModelOption({ ...key, model: 'anthropic:claude-opus-5-5' }).providerId).toBe('anthropic');
    setDefaultProvider({ provider: 'anthropic', apiKey: 'host-default-key' });
    expect(resolveModelOption(key).providerId).toBe('anthropic');
  });
});
