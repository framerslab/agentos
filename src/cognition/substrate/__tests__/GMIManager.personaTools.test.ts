import { expect, it } from 'vitest';
import { validatePersona } from '../personas/PersonaValidation.js';
import { AgentOS } from '../../../api/AgentOS.js';

it('reports malformed tool lists as validation errors', async () => {
  for (const toolIds of ['search_docs', ['search_docs', false], null, {}]) {
    const result = await validatePersona({
      id: 'support', name: 'Support', description: 'Helps customers.', version: '1.0.0',
      baseSystemPrompt: 'Help the customer.', toolIds: toolIds as unknown as string[],
    });
    expect(result.issues).toContainEqual(expect.objectContaining({
      severity: 'error', code: 'invalid_tool_ids', field: 'toolIds',
    }));
  }
});

it('accepts registered ids and declared external names and rejects unknown ids under strict validation', async () => {
  const persona = { name: 'Support', description: 'Helps customers.', version: '1.0.0', baseSystemPrompt: 'Help the customer.' };
  const runtime = await AgentOS.create({
    modelProviderManagerConfig: { providers: [] },
    turnPlanning: { enabled: false },
    gmiManagerConfig: {
      personaLoaderConfig: { personaSource: 'inline' },
      personaValidationStrict: { enabled: true, mode: 'load_block' },
    },
    tools: { search_docs: { description: 'Search the docs.', parameters: { type: 'object' } } },
    externalTools: {
      open_profile: { description: 'Open a profile.', inputSchema: { type: 'object' }, execute: async () => ({ success: true }) },
      close_profile: async () => ({ success: true }),
    },
    personas: [
      { ...persona, id: 'external', toolIds: ['open_profile', 'close_profile'] },
      { ...persona, id: 'registered', toolIds: ['search_docs-v1'] },
      { ...persona, id: 'unknown', toolIds: ['search_docs-v2'] },
    ],
  });
  try {
    const available = await runtime.listAvailablePersonas();
    expect(available.map((entry) => entry.id)).toEqual(['external', 'registered']);

    const manager = runtime.getGMIManager();
    const reloading = manager.initialize();
    const duringReload = manager.personaToolIds('registered');
    await reloading;
    expect(duringReload).toEqual(['search_docs-v1']);
  } finally {
    await runtime.shutdown();
  }
});
