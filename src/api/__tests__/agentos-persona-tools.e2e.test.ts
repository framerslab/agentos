import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentOS, type AgentOSConfig } from '../AgentOS.js';
import { reply, script, type ProviderScript } from './helpers/stubProviders.js';
import { APPROVED_JSON, sandboxArgs } from '../../cognition/emergent/__tests__/helpers/forge-trace-harness.js';

vi.mock('../../core/llm/providers/implementations/OpenAIProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../core/llm/providers/implementations/OpenAIProvider.js')>()),
  OpenAIProvider: (await import('./helpers/stubProviders.js')).stubProviderClass('openai'),
}));

let runtime: AgentOS | undefined;
const exportReport = vi.fn(async () => 'Exported.');

afterEach(async () => {
  await runtime?.shutdown();
  runtime = undefined;
  exportReport.mockClear();
  vi.restoreAllMocks();
});

async function turn(toolIds: string[] | undefined, replies: ProviderScript['replies'], extra: Partial<AgentOSConfig> = {}) {
  const apiKey = 'persona-tools';
  const model = script('openai', apiKey, { replies, whole: true });
  runtime = await AgentOS.create({
    modelProviderManagerConfig: { providers: [{ providerId: 'openai', enabled: true, isDefault: true, config: { apiKey } }] },
    turnPlanning: { enabled: false },
    personas: [{
      id: 'support', name: 'Support', version: '1.0.0', description: 'Handles support requests.',
      baseSystemPrompt: 'Help the customer.', toolIds,
    }],
    tools: {
      search_docs: { description: 'Search the docs.', execute: async () => 'Found.' },
      open_ticket: { description: 'Open a ticket.', parameters: { type: 'object' }, execute: async () => 'Opened.' },
      export_report: { description: 'Export a report.', execute: exportReport },
    },
    toolPermissionManagerConfig: { logToolCalls: false },
    ...extra,
  });
  const input = { userId: 'user', sessionId: 'session', selectedPersonaId: 'support', textInput: 'Please help.' };
  for await (const chunk of runtime.processRequest(input)) {
    expect(chunk.type).not.toBe('error');
  }
  return model.seen.filter((call) => call.streamed);
}

function offered(call: ProviderScript['seen'][number]): string[] {
  const tools = call.options.tools as Array<{ function: { name: string } }> | undefined;
  return (tools ?? []).map((tool) => tool.function.name).sort();
}

describe('Persona tool lists', () => {
  it('offers tools by name and id and refuses a call to an unlisted tool', async () => {
    const warnings = vi.spyOn(console, 'warn');
    const [first, next] = await turn(['search_docs', 'open_ticket-v1'], [
      reply.tools([
        { id: 'ticket', name: 'open_ticket', args: {} },
        { id: 'report', name: 'export_report', args: {} },
      ]),
      reply.text('Done.'),
    ]);

    expect(offered(first)).toEqual(['open_ticket', 'search_docs']);
    expect(next.messages.find((m) => m.tool_call_id === 'ticket')?.content).toBe('Opened.');
    const refusal = next.messages.find((m) => m.tool_call_id === 'report')?.content;
    const reason = "Permission Denied: persona 'support' may use only the tools its toolIds name, and 'export_report' is not among them.";
    expect(refusal).toContain(reason);
    expect(refusal).toContain('"checkType":"personaToolIds"');
    expect(exportReport).not.toHaveBeenCalled();
    const notices = warnings.mock.calls.filter(([line]) =>
      String(line).startsWith('ToolPermissionManager') && String(line).includes(reason)
    );
    expect(notices).toHaveLength(1);
  });

  it.each([{ toolIds: [] }, { toolIds: undefined }])('offers all three tools when toolIds is $toolIds', async ({ toolIds }) => {
    const [first] = await turn(toolIds, [reply.text('Done.')]);
    expect(offered(first)).toEqual(['export_report', 'open_ticket', 'search_docs']);
  });

  it("uses the host's list when the host supplies one", async () => {
    const [first] = await turn(['open_ticket'], [reply.text('Done.')], {
      toolPermissionManagerConfig: { personaToolIds: (id) => id === 'support' ? ['search_docs'] : undefined },
    });
    expect(offered(first)).toEqual(['search_docs']);
  });

  it('lets a persona that lists forge_tool call the tool it forged', async () => {
    const [first, next, last] = await turn(['forge_tool'], [
      reply.tools([{ id: 'forge', name: 'forge_tool', args: sandboxArgs() }]),
      reply.text(APPROVED_JSON),
      reply.tools([{ id: 'add', name: 'add_numbers', args: { a: 6, b: 7 } }]),
      reply.text('Thirteen.'),
    ], { emergentConfig: { allowSandboxTools: true } });
    expect(offered(first)).toEqual(['forge_tool']);
    expect(offered(next)).toEqual(['add_numbers', 'forge_tool']);
    expect(last.messages.find((m) => m.tool_call_id === 'add')?.content).toBe('{"sum":13}');
  });
});
