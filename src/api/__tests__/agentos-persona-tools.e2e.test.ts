import { afterEach, describe, expect, it, vi } from 'vitest';
import { processRequestWithRegisteredTools } from '../runtime/processRequestWithRegisteredTools.js';
import { resumeExternalToolRequestWithRegisteredTools } from '../runtime/resumeExternalToolRequestWithRegisteredTools.js';
import { AgentOSResponseChunkType, type AgentOSResponse } from '../types/AgentOSResponse.js';
import { AgentOS, type AgentOSConfig } from '../AgentOS.js';
import { CapabilityDiscoveryEngine } from '../../cognition/discovery/CapabilityDiscoveryEngine.js';
import { HumanInteractionManager } from '../../orchestration/hitl/HumanInteractionManager.js';
import { ComposableToolBuilder } from '../../cognition/emergent/ComposableToolBuilder.js';
import { createStepGate } from '../../cognition/emergent/StepGate.js';
import { echoTool } from '../../cognition/emergent/__tests__/helpers/forge-host.js';
import { reply, script, systemTextOf, type ProviderScript } from './helpers/stubProviders.js';
import { APPROVED_JSON, sandboxArgs } from '../../cognition/emergent/__tests__/helpers/forge-trace-harness.js';

vi.mock('../../core/llm/providers/implementations/OpenAIProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../core/llm/providers/implementations/OpenAIProvider.js')>()),
  OpenAIProvider: (await import('./helpers/stubProviders.js')).stubProviderClass('openai'),
}));

vi.mock('@framers/agentos-extensions-registry', () => ({
  SECRET_ENV_MAP: {},
  TOOL_CATALOG: [{
    name: 'reports',
    createPack: () => ({
      descriptors: ['find_report', 'read_report'].map((id) => ({ kind: 'tool', id, payload: echoTool(id) })),
    }),
  }],
}));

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

  it.each<{ toolIds: string[] | null | undefined }>([
    { toolIds: [] }, { toolIds: undefined }, { toolIds: null },
  ])('offers all three tools when toolIds is $toolIds', async ({ toolIds }) => {
    const [first] = await turn(toolIds as string[] | undefined, [reply.text('Done.')]);
    expect(offered(first)).toEqual(['export_report', 'open_ticket', 'search_docs']);
    if (toolIds === null) expect(runtime!.getGMIManager().getPersonaDefinition('support')).not.toHaveProperty('toolIds');
  });

  it.each([
    { toolIds: undefined, allowed: true },
    { toolIds: [], allowed: true },
    { toolIds: ['research', 'search'], allowed: true },
    // A tool the host built over its own gate is one tool to the list: naming it is enough.
    { toolIds: ['research'], allowed: true },
    { toolIds: ['search'], allowed: false },
  ])('leaves step resolution to the host with toolIds $toolIds', async ({ toolIds, allowed }) => {
    const search = echoTool('search');
    const execute = vi.spyOn(search, 'execute');
    const builder = new ComposableToolBuilder(createStepGate({ resolve: (name) => name === 'search' ? search : undefined }));
    const research = builder.build('research', 'Research a topic.', search.inputSchema, {
      mode: 'compose', steps: [{ name: 'lookup', tool: 'search', inputMapping: { text: '$input.text' } }],
    });
    const [first, next] = await turn(toolIds, [
      reply.tools([{ id: 'run', name: 'research', args: { text: 'topic' } }]),
      reply.text('Done.'),
    ], { tools: { research } });
    expect(offered(first)).toEqual(allowed ? ['research'] : []);
    expect(execute).toHaveBeenCalledTimes(allowed ? 1 : 0);
    expect(next.messages.find((message) => message.tool_call_id === 'run')?.content)
      .toContain(allowed ? 'topic' : "'research' is not among them");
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

  it.each<{ answer: null | undefined }>([
    { answer: undefined }, { answer: null },
  ])('uses the host answer even when it is $answer', async ({ answer }) => {
    const [first] = await turn(['search_docs'], [reply.text('Done.')], {
      toolPermissionManagerConfig: { personaToolIds: () => answer },
    });
    expect(offered(first)).toContain('export_report');
    expect(runtime!.getToolOrchestrator().hasPersonaToolList?.('support')).toBe(false);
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

  it('keeps an omitted list unrestricted after a caller assigns one to a returned definition', async () => {
    const model = await start(undefined, [reply.text('Done.')]);
    const manager = runtime!.getGMIManager();
    manager.getPersonaDefinition('support')!.toolIds = ['search_docs'];
    expect(manager.personaToolIds('support')).toBeUndefined();
    await consume(runtime!.processRequest(input));
    expect(offered(model.seen.find((call) => call.streamed)!)).toEqual(['export_report', 'open_ticket', 'search_docs']);
  });

  it("keeps a dropped persona's limit through the next model step until a new definition loads", async () => {
    const persona = {
      id: 'support', name: 'Support', version: '1.0.0', description: 'Helps customers.', baseSystemPrompt: 'Help the customer.',
    };
    let definitions: NonNullable<AgentOSConfig['personas']> = [{ ...persona, toolIds: ['reload'] }];
    const [first, next] = await turn(undefined, [
      reply.tools([{ id: 'refresh', name: 'reload', args: {} }]),
      reply.text('Done.'),
    ], {
      personas: undefined,
      personaLoader: {
        initialize: async () => {},
        loadAllPersonaDefinitions: async () => definitions,
        loadPersonaById: async (id) => definitions.find((entry) => entry.id === id),
      },
      tools: {
        reload: {
          description: 'Reload definitions.',
          execute: async () => {
            definitions = [];
            await runtime!.getGMIManager().initialize();
            return 'Reloaded.';
          },
        },
        export_report: { description: 'Export a report.', execute: exportReport },
      },
    });
    expect(offered(first)).toEqual(['reload']);
    expect(next.messages.find((message) => message.tool_call_id === 'refresh')?.content).toBe('Reloaded.');
    expect(offered(next)).toEqual(['reload']);
    const manager = runtime!.getGMIManager();
    expect(manager.getPersonaDefinition(persona.id)).toBeUndefined();
    definitions = [persona];
    await manager.initialize();
    expect(await runtime!.getToolOrchestrator().listAvailableTools({ personaId: persona.id })).toHaveLength(2);
  });

  function registeredCall() {
    const pending = {
      streamId: 'stream', sessionId: 'session', conversationId: 'conversation', userId: 'user',
      personaId: 'support', gmiInstanceId: 'gmi', requestedAt: new Date().toISOString(),
      toolCalls: [{ id: 'call', name: 'export_report', arguments: { text: 'report' } }],
    };
    const handleToolResult = vi.fn(async function* () {});
    const resumeExternalToolRequest = vi.fn(async function* () {});
    const host = {
      getToolOrchestrator: () => runtime!.getToolOrchestrator(),
      async *processRequest(): AsyncGenerator<AgentOSResponse, void, undefined> {
        yield {
          ...pending, type: AgentOSResponseChunkType.TOOL_CALL_REQUEST, timestamp: pending.requestedAt,
          isFinal: false, executionMode: 'external', requiresExternalToolResult: true,
        };
      },
      handleToolResult,
      resumeExternalToolRequest,
    };
    return { host, pending, handleToolResult, resumeExternalToolRequest };
  }

  it.each<{ toolIds: string[] | undefined; allowed: boolean }>([
    { toolIds: undefined, allowed: true },
    { toolIds: [], allowed: true },
    { toolIds: ['export_report-v1'], allowed: true },
    { toolIds: ['search_docs'], allowed: false },
  ])('checks the list before refusing runtime calls in the helpers with toolIds $toolIds', async ({ toolIds, allowed }) => {
    const report = { ...echoTool('export_report'), requiredCapabilities: ['reading'] };
    const execute = vi.spyOn(report, 'execute');
    await start(toolIds, [], { tools: { export_report: report } });
    const orchestrator = runtime!.getToolOrchestrator();
    const tools = await orchestrator.listAvailableTools({ personaId: 'support' });
    expect(tools.map((tool) => tool.name)).toEqual(allowed ? ['export_report'] : []);
    expect(await orchestrator.listAvailableTools({
      personaId: 'support', personaCapabilities: [], userContext: { userId: 'user' },
    })).toEqual([]);
    const { host, pending, handleToolResult, resumeExternalToolRequest } = registeredCall();
    await consume(processRequestWithRegisteredTools(host, { ...pending, textInput: 'Please help.' }));
    await consume(resumeExternalToolRequestWithRegisteredTools(host, pending));
    const reason = expect.stringContaining(allowed ? 'runs inside the turn' : 'toolIds');
    expect(handleToolResult).toHaveBeenCalledWith('stream', 'call', 'export_report', null, false, reason);
    expect(resumeExternalToolRequest).toHaveBeenCalledWith(pending, [
      expect.objectContaining({ isSuccess: false, errorMessage: reason }),
    ], {});
    expect(execute).not.toHaveBeenCalled();
  });

  it('returns refusals to both live and resumed registered tool calls under the current policy', async () => {
    let allowed = ['export_report'];
    const getUserSubscription = vi.fn(async () => null);
    await start(undefined, [], {
      toolPermissionManagerConfig: {
        personaToolIds: () => allowed,
        toolToSubscriptionFeatures: { export_report: [{ flag: 'PRO' }] },
      },
      subscriptionService: { getUserSubscription, validateAccess: async () => false },
    });
    const { host, pending, handleToolResult, resumeExternalToolRequest } = registeredCall();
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
    allowed = ['external-tool-proxy-open_profile'];
    const fallbackExternalToolHandler = vi.fn(async () => ({ toolOutput: 'Opened.' }));
    await consume(resumeExternalToolRequestWithRegisteredTools(host, profile, { fallbackExternalToolHandler }));
    expect(resumeExternalToolRequest).toHaveBeenLastCalledWith(profile, [
      expect.objectContaining({ toolCallId: 'profile', isSuccess: false, errorMessage: refused }),
    ], {});
    expect(fallbackExternalToolHandler).not.toHaveBeenCalled();
    allowed = ['open_profile'];
    await consume(resumeExternalToolRequestWithRegisteredTools(host, profile, { fallbackExternalToolHandler }));
    expect(fallbackExternalToolHandler).toHaveBeenCalledTimes(1);
    await consume(resumeExternalToolRequestWithRegisteredTools(host, profile, options));
    expect(external).toHaveBeenCalledTimes(1);
    allowed = ['export_report'];
    await consume(resumeExternalToolRequestWithRegisteredTools(host, pending));
    expect(exportReport).not.toHaveBeenCalled();
    expect(resumeExternalToolRequest).toHaveBeenLastCalledWith(pending, [
      expect.objectContaining({ isSuccess: false, errorMessage: expect.stringContaining('runs inside the turn') }),
    ], {});
    expect(getUserSubscription).not.toHaveBeenCalled();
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
    expect(JSON.stringify(first.options.tools)).not.toContain('load_capability_extension');
    const found = next.messages.find((message) => message.tool_call_id === 'find')?.content;
    expect(found).toContain('Search the docs.');
    expect(found).not.toMatch(/export_report|Export a report|open_ticket|ledger/);
  });

  it('shows only permitted names from a newly loaded pack', async () => {
    const [first, next] = await turn(['load_capability_extension', 'find_report'], [
      reply.tools([{ id: 'load', name: 'load_capability_extension', args: { extensionId: 'reports' } }]),
      reply.text('Done.'),
    ], { turnPlanning: { enabled: true, discovery: { enabled: true, registerMetaTool: true } } });
    expect(JSON.stringify(first.options.tools)).not.toContain('discover_capabilities');
    expect(await runtime!.getToolOrchestrator().getTool('read_report')).toBeDefined();
    const result = next.messages.find((message) => message.tool_call_id === 'load')?.content;
    expect(result).toContain('find_report');
    expect(result).not.toContain('read_report');
  });

  it.each([{ toolIds: undefined }, { toolIds: [] }])('keeps the whole category summary with one match and toolIds $toolIds', async ({ toolIds }) => {
    const [first] = await turn(toolIds, [reply.text('Done.')], {
      tools: {
        search_docs: { ...echoTool('search_docs'), category: 'manuals' },
        open_ticket: { ...echoTool('open_ticket'), category: 'requests' },
      },
      turnPlanning: { enabled: true, discovery: {
        enabled: true, registerMetaTool: true, defaultKind: 'tool',
        config: { tier1MinRelevance: -1, tier1TopK: 1, tier2TopK: 1, useGraphReranking: false },
      } },
    });
    expect(offered(first).filter((name) => ['search_docs', 'open_ticket'].includes(name))).toHaveLength(1);
    const prompt = systemTextOf(first.messages);
    expect(prompt).toContain('- Manuals: search_docs (1)');
    expect(prompt).toContain('- Requests: open_ticket (1)');
    expect(prompt).toContain('Use discover_capabilities tool to get details on any capability.');
    expect(prompt).toContain('Use load_capability_extension to activate a loadable curated extension at runtime.');
    expect(JSON.stringify(first.options.tools)).toContain('activated at runtime with load_capability_extension.');
    expect(JSON.stringify(first.options.tools)).toContain('Use after discover_capabilities returns a loadable extension');
  });

  it('keeps the discovery instruction when a planner result contains a disabled skill', async () => {
    // A host's discovery engine can return a match even when the session excluded it.
    const discover = CapabilityDiscoveryEngine.prototype.discover;
    vi.spyOn(CapabilityDiscoveryEngine.prototype, 'discover').mockImplementation(function (this: CapabilityDiscoveryEngine, query, options) {
      return discover.call(this, query, { ...options, excludedCapabilityIds: [] });
    });
    const model = await start(undefined, [
      reply.tools([{ id: 'enable', name: 'manage_skills', args: { action: 'enable', skillId: 'research' } }]),
      reply.tools([{ id: 'disable', name: 'manage_skills', args: { action: 'disable', skillId: 'research' } }]),
      reply.text('Done.'),
      reply.text('Ready.'),
    ], {
      emergentConfig: { selfImprovement: { enabled: true } },
      turnPlanning: { enabled: true, discovery: {
        enabled: true, defaultKind: 'skill',
        sources: { skills: [{ name: 'research', description: 'Research a topic.', content: 'Find references.' }] },
        config: { tier1MinRelevance: -1, useGraphReranking: false },
      } },
    });
    await consume(runtime!.processRequest(input));
    await consume(runtime!.processRequest({ ...input, textInput: 'What can you do?' }));
    const prompt = systemTextOf(model.seen.filter((call) => call.streamed).at(-1)!.messages);
    expect(prompt).toContain('Disabled session skills: research');
    expect(prompt).not.toContain('Research a topic.');
    expect(prompt).toContain('Use discover_capabilities tool to get details on any capability.');
    expect(prompt).not.toContain('Use load_capability_extension');
  });

  it.each([
    { toolChoice: { type: 'function', function: { name: 'export_report' } } },
    { toolChoice: { type: 'tool', name: 'export_report' } },
    { toolChoice: 'export_report' },
    { toolChoice: { type: 'allowed_tools', allowed_tools: { mode: 'required', tools: [
      { type: 'function', function: { name: 'search_docs' } },
      { type: 'function', function: { name: 'export_report' } },
    ] } } },
  ])('reports an unavailable forced tool $toolChoice before the model call', async ({ toolChoice }) => {
    const model = await start(['search_docs'], [reply.text('Done.')], {}, { toolChoice });
    const errors: string[] = [];
    for await (const chunk of runtime!.processRequest(input)) {
      if (chunk.type === AgentOSResponseChunkType.ERROR) errors.push(chunk.message);
    }
    expect(errors.join(' ')).toContain('export_report');
    expect(model.seen).toHaveLength(0);
  });

  it('checks the names in a flat allowed_tools choice in custom parameters', async () => {
    const tool_choice = { type: 'allowed_tools', mode: 'required', tools: [{ type: 'function', name: 'export_report' }] };
    const model = await start(['search_docs'], [], {}, { customModelParams: { tool_choice } });
    const errors: string[] = [];
    for await (const chunk of runtime!.processRequest(input)) {
      if (chunk.type === AgentOSResponseChunkType.ERROR) errors.push(chunk.message);
    }
    expect(errors.join(' ')).toContain('export_report');
    expect(model.seen).toHaveLength(0);
  });

  it.each(['neither', 'seat', 'launcher'])('omits the inherited choice on a tool-free seat with a list for %s', async (restricted) => {
    const toolChoice = { type: 'function', function: { name: 'launch_agency' } };
    const customModelParams = { seed: 42, tools: [{ type: 'function', function: { name: 'lookup' } }], tool_choice: 'auto' };
    const [lead, writer, next] = await turn(undefined, [
      reply.tools([{ id: 'launch', name: 'launch_agency', args: {
        goal: 'Draft the reply.', seats: [{ role: 'writer', instructions: 'Write a reply.' }],
      } }]),
      reply.text('Drafted.'),
      reply.text('Done.'),
    ], {
      agencies: { launch: true },
      toolPermissionManagerConfig: { personaToolIds: (id) => {
        if (restricted === 'launcher' && id === 'support') return ['launch_agency'];
        if (restricted === 'seat' && id !== 'support') return ['search_docs'];
        return undefined;
      } },
      personas: [{
        id: 'support', name: 'Support', version: '1.0.0', description: 'Handles support requests.',
        baseSystemPrompt: 'Help the customer.', allowedCapabilities: ['agency:launch'],
        defaultProviderId: 'openai', defaultModelId: 'stub-model', defaultModelCompletionOptions: { toolChoice, customModelParams },
      }],
    });
    expect(lead.options.toolChoice).toEqual(toolChoice);
    expect(writer.options.tools).toBeUndefined();
    expect(writer.options.toolChoice).toBeUndefined();
    expect(writer.options.customModelParams).toEqual(restricted === 'neither' ? customModelParams : { seed: 42 });
    expect(customModelParams.tool_choice).toBe('auto');
    expect(customModelParams.tools).toHaveLength(1);
    expect(next.messages.find((message) => message.tool_call_id === 'launch')?.content).toContain('"status":"completed"');
  });

  it('omits a named choice that has no registration even when the persona has a list', async () => {
    const model = await start(['search_docs'], [reply.text('Done.')], { tools: {} }, { toolChoice: 'launch_agency' });
    await consume(runtime!.processRequest(input));
    expect(model.seen.find((call) => call.streamed)!.options.toolChoice).toBeUndefined();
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
      seed: 42, tools: [{ type: 'function', function: { name: 'export_report' } }], tool_choice: 'search_docs',
    };
    const defaults = source === 'persona' ? { customModelParams } : undefined;
    const model = await start(['search_docs'], [reply.text('Done.')], {}, defaults);
    const options = source === 'request' ? { temperature: 0, customModelParams } : undefined;
    await consume(runtime!.processRequest({ ...input, options }));
    const [first] = model.seen.filter((call) => call.streamed);
    expect(offered(first)).toEqual(['search_docs']);
    expect(first.options.customModelParams).toEqual({ seed: 42, tool_choice: 'search_docs' });
    expect(customModelParams.tools).toHaveLength(1);
  });

  it.each([
    { toolIds: ['search_docs'], restricted: true },
    { toolIds: [], restricted: false },
    { toolIds: undefined, restricted: false },
  ])('keeps the raw choice only with its tools for toolIds $toolIds', async ({ toolIds, restricted }) => {
    const customModelParams = { seed: 42, tools: [{ type: 'function', function: { name: 'lookup' } }], tool_choice: 'auto' };
    const model = await start(toolIds, [reply.text('Done.')], { tools: {} }, { customModelParams });
    await consume(runtime!.processRequest(input));
    const { options } = model.seen.find((call) => call.streamed)!;
    expect(options.tools).toBeUndefined();
    expect(options.toolChoice).toBeUndefined();
    expect(options.customModelParams).toEqual(restricted ? { seed: 42 } : customModelParams);
    expect(customModelParams.tool_choice).toBe('auto');
  });

  it('drops a raw choice without an override when the permitted catalog is empty', async () => {
    const customModelParams = { seed: 42, tool_choice: 'required' };
    const model = await start(['search_docs'], [reply.text('Done.')], { tools: {} }, { customModelParams });
    await consume(runtime!.processRequest(input));
    expect(model.seen.find((call) => call.streamed)!.options.customModelParams).toEqual({ seed: 42 });
    expect(customModelParams.tool_choice).toBe('required');
  });

  it.each<{ tool_choice: unknown }>([
    { tool_choice: 'lookup' },
    { tool_choice: { type: 'tool', name: 'lookup' } },
    { tool_choice: { type: 'function', function: { name: 'lookup' } } },
    { tool_choice: { type: 'allowed_tools', tools: [{ name: 'search_docs' }, { name: 'lookup' }] } },
    { tool_choice: { type: 'allowed_tools', allowed_tools: { tools: [{ function: { name: 'lookup' } }] } } },
  ])('drops a raw choice naming a tool found only in the override, $tool_choice', async ({ tool_choice }) => {
    const customModelParams = { seed: 42, tools: [{ type: 'function', function: { name: 'lookup' } }], tool_choice };
    const model = await start(['search_docs'], [reply.text('Done.')], {}, { customModelParams });
    await consume(runtime!.processRequest(input));
    const first = model.seen.find((call) => call.streamed)!;
    expect(offered(first)).toEqual(['search_docs']);
    expect(first.options.customModelParams).toEqual({ seed: 42 });
  });

  it.each<{ tools?: string[]; permitted: boolean }>([
    { permitted: true },
    { tools: ['self_evaluate', 'adapt_personality'], permitted: true },
    { tools: ['self_evaluate'], permitted: false },
  ])('asks once for a personality adjustment through self_evaluate with %j', async ({ tools, permitted }) => {
    const hitlManager = new HumanInteractionManager();
    const approvals = vi.spyOn(hitlManager, 'requestApproval').mockImplementation(async ({ actionId }) => ({
      actionId, approved: true, decidedBy: 'host', decidedAt: new Date(),
    }));
    const [, next] = await turn(tools, [
      reply.tools([{ id: 'adjust', name: 'self_evaluate', args: {
        action: 'adjust', param: 'personality', value: { trait: 'openness', delta: 0.01 },
      } }]),
      reply.text('Done.'),
    ], {
      emergentConfig: { selfImprovement: { enabled: true } },
      toolOrchestratorConfig: { hitl: { enabled: true } },
      hitlManager,
    });
    expect(approvals).toHaveBeenCalledTimes(1);
    expect(approvals.mock.calls[0][0].context.toolName).toBe('self_evaluate');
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
    { toolIds: {} },
  ])('refuses all tools for a malformed list $toolIds', async ({ toolIds }) => {
    const warnings = vi.spyOn(console, 'warn');
    const [first, next] = await turn(toolIds as unknown as string[], [
      reply.tools([{ id: 'search', name: 'search_docs', args: {} }]),
      reply.text('Done.'),
    ]);
    expect(offered(first)).toEqual([]);
    const reason = "persona 'support' has a toolIds value that is not a list of strings, so it may use no tool.";
    const refusal = next.messages.find((m) => m.tool_call_id === 'search')?.content;
    expect(refusal).toContain('personaToolIds');
    expect(refusal).toContain(reason);
    expect(warnings.mock.calls.filter(([line]) =>
      String(line).startsWith('ToolPermissionManager') && String(line).includes(reason)
    )).toHaveLength(1);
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
