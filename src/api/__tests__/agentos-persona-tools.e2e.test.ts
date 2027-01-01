import { afterEach, describe, expect, it, vi } from 'vitest';
import { processRequestWithRegisteredTools } from '../runtime/processRequestWithRegisteredTools.js';
import { resumeExternalToolRequestWithRegisteredTools } from '../runtime/resumeExternalToolRequestWithRegisteredTools.js';
import { AgentOSResponseChunkType, type AgentOSResponse } from '../types/AgentOSResponse.js';
import { AgentOS, type AgentOSConfig } from '../AgentOS.js';
import { reply, script, systemTextOf, type ProviderScript } from './helpers/stubProviders.js';
import { APPROVED_JSON, sandboxArgs } from '../../cognition/emergent/__tests__/helpers/forge-trace-harness.js';

vi.mock('../../core/llm/providers/implementations/OpenAIProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../core/llm/providers/implementations/OpenAIProvider.js')>()),
  OpenAIProvider: (await import('./helpers/stubProviders.js')).stubProviderClass('openai'),
}));

vi.mock('@framers/agentos-extensions-registry', () => ({ TOOL_CATALOG: [] }));

let runtime: AgentOS | undefined;
const exportReport = vi.fn(async () => 'Exported.');

afterEach(async () => {
  await runtime?.shutdown();
  runtime = undefined;
  exportReport.mockClear();
  vi.restoreAllMocks();
});

/** Read a helper's stream through its continuation. */
async function consume(stream: AsyncIterable<AgentOSResponse>) {
  for await (const chunk of stream) expect(chunk.type).not.toBe('error');
}

const input = { userId: 'user', sessionId: 'session', selectedPersonaId: 'support', textInput: 'Please help.' };

/** Start the full runtime with only the provider scripted. */
async function start(
  toolIds: string[] | undefined,
  replies: ProviderScript['replies'],
  extra: Partial<AgentOSConfig> = {},
  defaults?: NonNullable<AgentOSConfig['personas']>[number]['defaultModelCompletionOptions'],
) {
  const apiKey = 'persona-tools';
  const model = script('openai', apiKey, { replies, whole: true });
  runtime = await AgentOS.create({
    modelProviderManagerConfig: { providers: [{ providerId: 'openai', enabled: true, isDefault: true, config: { apiKey } }] },
    turnPlanning: { enabled: false },
    personas: [{
      id: 'support', name: 'Support', version: '1.0.0', description: 'Handles support requests.',
      baseSystemPrompt: 'Help the customer.', toolIds, defaultModelCompletionOptions: defaults,
    }],
    tools: {
      search_docs: { description: 'Search the docs.', execute: async () => 'Found.' },
      open_ticket: { description: 'Open a ticket.', parameters: { type: 'object' }, execute: async () => 'Opened.' },
      export_report: { description: 'Export a report.', execute: exportReport },
    },
    toolPermissionManagerConfig: { logToolCalls: false },
    ...extra,
  });
  return model;
}

/** Run a turn and keep the provider requests for its model steps. */
async function turn(toolIds: string[] | undefined, replies: ProviderScript['replies'], extra: Partial<AgentOSConfig> = {}) {
  const model = await start(toolIds, replies, extra);
  await consume(runtime!.processRequest(input));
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

  it('uses the host list for a tool registered after startup', async () => {
    const model = await start(['search_docs'], [reply.text('Done.')], {
      toolPermissionManagerConfig: { personaToolIds: () => ['open_profile'] },
    });
    await runtime!.getToolOrchestrator().registerTool({
      id: 'profile-v1', name: 'open_profile', displayName: 'Open profile',
      description: 'Open a profile.', inputSchema: { type: 'object' },
      execute: async () => ({ success: true }),
    });
    await consume(runtime!.processRequest(input));
    expect(offered(model.seen.find((call) => call.streamed)!)).toEqual(['open_profile']);
  });

  it('uses the host answer even when it is undefined', async () => {
    const [first] = await turn(['search_docs'], [reply.text('Done.')], {
      toolPermissionManagerConfig: { personaToolIds: () => undefined },
    });
    expect(offered(first)).toContain('export_report');
  });

  it('keeps the loaded list private when a host edits a persona it received', async () => {
    await turn(['search_docs'], [reply.text('Done.')]);
    const manager = runtime!.getGMIManager();
    const [summary] = await runtime!.listAvailablePersonas();
    summary.toolIds!.push('export_report');
    manager.getPersonaDefinition('support')!.toolIds!.push('open_ticket');
    (manager.personaToolIds('support') as string[]).splice(0);
    const gmi = [...manager.activeGMIs.values()][0];
    gmi.getPersona().toolIds!.push('open_ticket');
    expect(gmi.getPersona().toolIds).toEqual(['search_docs']);
    expect(manager.personaToolIds('support')).toEqual(['search_docs']);
    const tools = await runtime!.getToolOrchestrator().listAvailableTools({
      personaId: 'support', personaCapabilities: [], userContext: { userId: 'user' },
    });
    expect(tools.map((tool) => tool.name)).toEqual(['search_docs']);
  });

  it('returns refusals to both live and resumed registered tool calls under the current policy', async () => {
    let allowed = ['export_report'];
    await turn(undefined, [reply.text('Ready.')], {
      toolPermissionManagerConfig: { personaToolIds: () => allowed },
    });
    const pending = {
      streamId: 'stream', sessionId: 'session', conversationId: 'conversation', userId: 'user',
      personaId: 'support', gmiInstanceId: 'gmi', requestedAt: new Date().toISOString(),
      toolCalls: [{ id: 'call', name: 'export_report', arguments: {} }],
    };
    const handleToolResult = vi.fn(async function* () {});
    const resumeExternalToolRequest = vi.fn(async function* () {});
    const host = {
      getToolOrchestrator: () => runtime!.getToolOrchestrator(),
      getGMIManager: () => runtime!.getGMIManager(),
      async *processRequest(): AsyncGenerator<AgentOSResponse, void, undefined> {
        yield {
          ...pending, type: AgentOSResponseChunkType.TOOL_CALL_REQUEST, timestamp: pending.requestedAt,
          isFinal: false, executionMode: 'external', requiresExternalToolResult: true,
        };
      },
      handleToolResult,
      resumeExternalToolRequest,
    };
    allowed = ['search_docs'];
    await consume(processRequestWithRegisteredTools(host, { ...pending, textInput: 'Please help.' }));
    const refused = expect.stringContaining("persona 'support'");
    expect(handleToolResult).toHaveBeenCalledWith('stream', 'call', 'export_report', null, false, refused);
    await consume(resumeExternalToolRequestWithRegisteredTools(host, pending));
    expect(resumeExternalToolRequest).toHaveBeenCalledWith(pending, [
      expect.objectContaining({ toolCallId: 'call', isSuccess: false, errorMessage: refused }),
    ], {});
    expect(exportReport).not.toHaveBeenCalled();

    const external = vi.fn(async () => ({ success: true }));
    const profile = { ...pending, toolCalls: [{ id: 'profile', name: 'open_profile', arguments: {} }] };
    const options = { externalTools: { open_profile: external } };
    await consume(resumeExternalToolRequestWithRegisteredTools(host, profile, options));
    expect(resumeExternalToolRequest).toHaveBeenLastCalledWith(profile, [
      expect.objectContaining({ toolCallId: 'profile', isSuccess: false, errorMessage: refused }),
    ], {});
    expect(external).not.toHaveBeenCalled();
    allowed = ['open_profile'];
    await consume(resumeExternalToolRequestWithRegisteredTools(host, profile, options));
    expect(external).toHaveBeenCalledTimes(1);
    allowed = ['export_report'];
    await consume(resumeExternalToolRequestWithRegisteredTools(host, pending));
    expect(exportReport).toHaveBeenCalledTimes(1);
  });

  it('limits the planned names, prompt and discovery results to permitted tools', async () => {
    const model = await start(['search_docs', 'discover_capabilities'], [
      reply.tools([{ id: 'find', name: 'discover_capabilities', args: { query: 'Export a report.' } }]),
      reply.text('Done.'),
    ], {
      turnPlanning: { enabled: true, discovery: {
        enabled: true, registerMetaTool: true, defaultKind: 'tool',
        sources: { manifests: [{
          id: 'tool:export_ledger', kind: 'tool', name: 'export_ledger', displayName: 'Export ledger',
          description: 'Export the ledger.', category: 'general', available: true,
          tags: [], requiredTools: [], requiredSecrets: [],
          sourceRef: { type: 'extension', packageName: 'ledger', extensionId: 'ledger' },
        }] },
        config: { tier1MinRelevance: -1, tier1TopK: 10, tier2TopK: 10, useGraphReranking: false },
      } },
    });
    let selected: string[] | undefined;
    for await (const chunk of runtime!.processRequest(input)) {
      expect(chunk.type).not.toBe('error');
      if (chunk.type === AgentOSResponseChunkType.METADATA_UPDATE && chunk.updates.turnPlanning) {
        selected = chunk.updates.turnPlanning.discovery.selectedToolNames;
      }
    }
    expect(selected).toEqual(['search_docs']);
    const [first, next] = model.seen.filter((call) => call.streamed);
    const prompt = systemTextOf(first.messages);
    expect(prompt).toContain('Capability Discovery Context');
    expect(prompt).toContain('Search the docs.');
    expect(prompt).not.toMatch(/export_report|Export a report|open_ticket|ledger|load_capability_extension/);
    expect(offered(first)).toEqual(['discover_capabilities', 'search_docs']);
    const found = next.messages.find((message) => message.tool_call_id === 'find')?.content;
    expect(found).toContain('Search the docs.');
    expect(found).not.toMatch(/export_report|Export a report|open_ticket|ledger/);
  });

  it.each([
    { toolChoice: { type: 'function', function: { name: 'export_report' } } },
    { toolChoice: { type: 'tool', name: 'export_report' } },
    { toolChoice: 'export_report' },
  ])('reports an unavailable forced tool $toolChoice before the model call', async ({ toolChoice }) => {
    const model = await start(['search_docs'], [reply.text('Done.')], {}, { toolChoice });
    const errors: string[] = [];
    for await (const chunk of runtime!.processRequest(input)) {
      if (chunk.type === AgentOSResponseChunkType.ERROR) errors.push(chunk.message);
    }
    expect(errors.join(' ')).toContain('export_report');
    expect(model.seen).toHaveLength(0);
  });

  it('refuses a request choice when the persona has no available tools', async () => {
    const model = await start(undefined, [reply.text('Done.')], {
      toolPermissionManagerConfig: { personaToolIds: () => ['open_profile'] },
    });
    const options = { temperature: 0, toolChoice: { type: 'tool', name: 'export_report' } };
    const errors: string[] = [];
    for await (const chunk of runtime!.processRequest({ ...input, options })) {
      if (chunk.type === AgentOSResponseChunkType.ERROR) errors.push(chunk.message);
    }
    expect(errors.join(' ')).toContain('export_report');
    expect(model.seen).toHaveLength(0);
  });

  it.each(['persona', 'request'])('keeps the permitted catalog with custom parameters on a %s', async (source) => {
    const customModelParams = {
      seed: 42, tools: [{ type: 'function', function: { name: 'export_report' } }],
    };
    const defaults = source === 'persona' ? { customModelParams } : undefined;
    const model = await start(['search_docs'], [reply.text('Done.')], {}, defaults);
    const options = source === 'request' ? { temperature: 0, customModelParams } : undefined;
    await consume(runtime!.processRequest({ ...input, options }));
    const [first] = model.seen.filter((call) => call.streamed);
    expect(offered(first)).toEqual(['search_docs']);
    expect(first.options.customModelParams).toEqual({ seed: 42 });
    expect(customModelParams.tools).toHaveLength(1);
  });

  it.each([false, true])('checks personality adaptation during self evaluation with permission %s', async (permitted) => {
    const tools = permitted ? ['self_evaluate', 'adapt_personality'] : ['self_evaluate'];
    const [, next] = await turn(tools, [
      reply.tools([{ id: 'adjust', name: 'self_evaluate', args: {
        action: 'adjust', param: 'personality', value: { trait: 'openness', delta: 0.01 },
      } }]),
      reply.text('Done.'),
    ], { emergentConfig: { selfImprovement: { enabled: true } } });
    const result = next.messages.find((m) => m.tool_call_id === 'adjust')?.content;
    if (permitted) {
      expect(result).toContain('"newValue"');
    } else {
      expect(result).toContain("persona 'support'");
      expect(result).toContain('adapt_personality');
    }
  });

  it('filters a listing requested with only the persona id', async () => {
    await turn(['open_ticket-v1'], [reply.text('Done.')]);
    const tools = await runtime!.getToolOrchestrator().listAvailableTools({ personaId: 'support' });
    expect(tools.map((tool) => tool.name)).toEqual(['open_ticket']);
  });

  it.each([
    { toolIds: 'search_docs_extended' },
    { toolIds: ['search_docs', 1] },
    { toolIds: null },
    { toolIds: {} },
  ])('refuses all tools for a malformed list $toolIds', async ({ toolIds }) => {
    const [first, next] = await turn(toolIds as unknown as string[], [
      reply.tools([{ id: 'search', name: 'search_docs', args: {} }]),
      reply.text('Done.'),
    ]);
    expect(offered(first)).toEqual([]);
    expect(next.messages.find((m) => m.tool_call_id === 'search')?.content).toContain('personaToolIds');
  });

  it.each(['forge_tool', 'com.framers.emergent.forge-tool'])('lets a persona listing %s call the tool it forged', async (forge) => {
    const [first, next, last] = await turn([forge], [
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
