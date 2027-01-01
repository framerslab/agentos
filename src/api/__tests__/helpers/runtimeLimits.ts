import { onTestFinished, vi } from 'vitest';
import { AgentOS, type AgentOSConfig } from '../../AgentOS.js';
import type { ProcessingOptions } from '../../types/AgentOSInput.js';
import type { AgentOSResponse } from '../../types/AgentOSResponse.js';
import type { IPersonaDefinition } from '../../../cognition/substrate/personas/IPersonaDefinition.js';
import { script, type ProviderScript } from './stubProviders.js';

vi.mock('../../../core/llm/providers/implementations/OpenAIProvider', async () => ({
  OpenAIProvider: (await import('./stubProviders.js')).stubProviderClass('openai'),
}));

export const assistant: IPersonaDefinition = {
  id: 'assistant', name: 'Assistant', description: 'Answers with tools.', version: '1.0.0',
  baseSystemPrompt: 'Check before answering.',
};

/** Run successive turns on one session, scripting only the provider's replies. */
export async function startRuntime(replies: ProviderScript['replies'], config: Partial<AgentOSConfig>) {
  const apiKey = 'runtime-limits';
  const model = script('openai', apiKey, { replies });
  const runtime = await AgentOS.create({
    modelProviderManagerConfig: { providers: [{ providerId: 'openai', enabled: true, isDefault: true, config: { apiKey } }] },
    turnPlanning: { enabled: false },
    personas: [assistant],
    ...config,
  });
  onTestFinished(async () => { await runtime.shutdown(); });

  async function turn(options: ProcessingOptions = {}): Promise<AgentOSResponse[]> {
    const chunks: AgentOSResponse[] = [];
    for await (const chunk of runtime.processRequest({
      userId: 'user', sessionId: 'session', selectedPersonaId: 'assistant', textInput: 'Check.', options,
    })) chunks.push(chunk);
    return chunks;
  }
  return { model, turn, runtime };
}
