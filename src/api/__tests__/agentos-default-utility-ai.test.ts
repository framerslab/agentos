/**
 * @file agentos-default-utility-ai.test.ts
 * The utility AI a runtime builds for itself when the host gives none. A host that names no default model gets
 * OpenAI's small one, whose reasoning counts against the output cap, so a summary asks for low effort with room on top.
 */
import { describe, expect, it, vi } from 'vitest';
import { AgentOS } from '../AgentOS';
import type { IUtilityAI } from '../../cognition/nlp/ai_utilities/IUtilityAI';

/** The utility AI a runtime with these GMI defaults builds, and the model calls it makes. */
async function defaultUtility(defaultGMIBaseConfigDefaults?: { defaultLlmModelId: string }) {
  const generateCompletion = vi.fn(async (_modelId: string, _messages: unknown, _options: Record<string, unknown>) => ({
    choices: [{ message: { role: 'assistant', content: 'A short summary.' }, finishReason: 'stop' }],
  }));
  const runtime = Object.assign(Object.create(AgentOS.prototype), {
    config: {
      gmiManagerConfig: { ...(defaultGMIBaseConfigDefaults ? { defaultGMIBaseConfigDefaults } : {}) },
      modelProviderManagerConfig: { providers: [{ providerId: 'openai' }] },
    },
    modelProviderManager: { getProvider: () => ({ generateCompletion }) },
  }) as { buildDefaultUtilityAI(): Promise<IUtilityAI> };
  return { utility: await runtime.buildDefaultUtilityAI(), generateCompletion };
}

describe("the runtime's own utility AI", () => {
  it('summarizes on gpt-6-luna at low effort, with room for its reasoning, when the host names no model', async () => {
    const { utility, generateCompletion } = await defaultUtility();

    await expect(utility.summarize('A long text to summarize.')).resolves.toBe('A short summary.');

    const [modelId, , options] = generateCompletion.mock.calls[0];
    expect(modelId).toBe('gpt-6-luna');
    expect(options).toMatchObject({ maxTokens: 500 + 1024, effort: 'low' });
  });

  it("summarizes on the host's default model when it names one", async () => {
    const { utility, generateCompletion } = await defaultUtility({ defaultLlmModelId: 'claude-haiku-5-5' });

    await utility.summarize('A long text to summarize.');

    const [modelId, , options] = generateCompletion.mock.calls[0];
    expect(modelId).toBe('claude-haiku-5-5');
    expect(options.maxTokens).toBe(500);
    expect(options).not.toHaveProperty('effort');
  });
});
