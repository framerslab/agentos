import { expect, it } from 'vitest';
import { AgentOS } from '../../../api/AgentOS.js';

it('accepts a registered tool id and rejects an unknown id under strict persona validation', async () => {
  const persona = { name: 'Support', description: 'Helps customers.', version: '1.0.0', baseSystemPrompt: 'Help the customer.' };
  const runtime = await AgentOS.create({
    modelProviderManagerConfig: { providers: [] },
    turnPlanning: { enabled: false },
    gmiManagerConfig: {
      personaLoaderConfig: { personaSource: 'inline' },
      personaValidationStrict: { enabled: true, mode: 'load_block' },
    },
    tools: { search_docs: { description: 'Search the docs.', parameters: { type: 'object' } } },
    personas: [
      { ...persona, id: 'registered', toolIds: ['search_docs-v1'] },
      { ...persona, id: 'unknown', toolIds: ['search_docs-v2'] },
    ],
  });
  try {
    const available = await runtime.listAvailablePersonas();
    expect(available.map((entry) => entry.id)).toEqual(['registered']);
  } finally {
    await runtime.shutdown();
  }
});
