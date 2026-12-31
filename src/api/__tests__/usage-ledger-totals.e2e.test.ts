import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agent } from '../agent.js';
import { getRecordedAgentOSUsage, recordAgentOSUsage } from '../runtime/usageLedger.js';

const model = 'gpt-4.1';

async function answer(input: unknown, init?: RequestInit): Promise<Response> {
  const url = String(input);
  if (url.endsWith('/models')) return Response.json({ data: [{ id: model, object: 'model', created: 1, owned_by: 'openai' }] });
  if (!url.endsWith('/chat/completions')) throw new Error(`Unexpected request to ${url}`);
  const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
  const message = { role: 'assistant', content: 'Hello.' };
  const reply = { id: 'chatcmpl-usage', model, created: 1 };
  if (!JSON.parse(String(init?.body)).stream) {
    return Response.json({ ...reply, object: 'chat.completion', choices: [{ index: 0, message, finish_reason: 'stop' }], usage });
  }
  const chunk = { ...reply, object: 'chat.completion.chunk' };
  const events = [
    { ...chunk, choices: [{ index: 0, delta: message, finish_reason: null }] },
    { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    { ...chunk, choices: [], usage },
  ];
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  });
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe.each(['legacy', 'gmi'] as const)('%s usage totals', (runtime) => {
  const path = join(tmpdir(), `agentos-usage-${randomUUID()}.jsonl`);
  it.each([
    { setting: 'the environment variable alone', env: path, usageLedger: undefined },
    { setting: 'a path alone', env: undefined, usageLedger: { path } },
    { setting: 'an enabled path', env: undefined, usageLedger: { enabled: true, path } },
    { setting: 'no ledger', env: undefined, usageLedger: undefined },
  ])('counts the call once with $setting, beside what the ledger already holds', async ({ env, usageLedger }) => {
    vi.stubGlobal('fetch', answer);
    vi.stubEnv('AGENTOS_USAGE_LEDGER_PATH', env);
    vi.stubEnv('WUNDERLAND_USAGE_LEDGER_PATH', undefined);
    const recorded = Boolean(env || usageLedger);
    // Earlier calls in the file, which only a total read from the ledger holds: one of this session, one of another.
    if (recorded) {
      const earlier = { promptTokens: 3, completionTokens: 1, totalTokens: 4 };
      await recordAgentOSUsage({ providerId: 'openai', modelId: model, usage: earlier, options: { path, sessionId: 'demo' } });
      await recordAgentOSUsage({ providerId: 'openai', modelId: model, usage: earlier, options: { path, sessionId: 'other' } });
    }
    const assistant = agent({ runtime, provider: 'openai', model, apiKey: 'test-usage', fallbackProviders: [], usageLedger });
    try {
      const session = assistant.session('demo');
      await session.send('Hello');
      const sent = { calls: 1, promptTokens: 10, completionTokens: 5, totalTokens: 15 };
      const ofSession = recorded ? { calls: 2, promptTokens: 13, completionTokens: 6, totalTokens: 19 } : sent;
      const ofAgent = recorded ? { calls: 3, promptTokens: 16, completionTokens: 7, totalTokens: 23 } : sent;
      expect(await session.usage()).toMatchObject(ofSession);
      expect(await assistant.usage()).toMatchObject(ofAgent);
      if (recorded) expect(await getRecordedAgentOSUsage({ path })).toMatchObject(ofAgent);
    } finally {
      await assistant.close();
      await rm(path, { force: true });
    }
  });
});
