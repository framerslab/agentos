import { afterEach, describe, expect, it, vi } from 'vitest';
import { adaptTools } from '../../../src/api/runtime/toolAdapter.js';
import { ToolExecutor } from '../../../src/core/tools/ToolExecutor.js';
import { ToolOrchestrator } from '../../../src/core/tools/ToolOrchestrator.js';
import type { FeatureFlag } from '../../../src/core/tools/permissions/IToolPermissionManager.js';
import { ToolPermissionManager } from '../../../src/core/tools/permissions/ToolPermissionManager.js';

describe('Tool subscription features', () => {
  const pro = [{ flag: 'PRO' }];
  const byName = { export_report: pro };
  const byId = { 'export_report-v1': pro };
  const both = { ...byId, export_report: [{ flag: 'BASIC' }] };

  afterEach(() => { vi.restoreAllMocks(); });

  it('remembers only the most recent 1024 personas warned about a refused tool', async () => {
    const permissions = new ToolPermissionManager();
    await permissions.initialize({ personaToolIds: () => ['search_docs'] });
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const [tool] = adaptTools({ export_report: { parameters: { type: 'object' }, execute: async () => 'done' } });
    for (let seat = 0; seat < 1025; seat++) {
      await permissions.isExecutionAllowed({
        personaId: `agency-${seat}-reader`, tool, userContext: { userId: 'user' }, personaCapabilities: [],
      });
    }
    warnings.mockClear();
    for (const seat of [1024, 0]) {
      await permissions.isExecutionAllowed({
        personaId: `agency-${seat}-reader`, tool, userContext: { userId: 'user' }, personaCapabilities: [],
      });
    }
    expect(warnings).toHaveBeenCalledTimes(1);
    expect(warnings).toHaveBeenCalledWith(expect.stringContaining('agency-0-reader'));
  });

  it('permits a forged tool to the persona that forged it and not to another that lists the forge', async () => {
    const permissions = new ToolPermissionManager();
    await permissions.initialize({ personaToolIds: () => ['forge_tool'] });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const forged = { id: 'emergent-tool:1', name: 'add_numbers', emergentMode: 'sandbox', forgedBy: 'support' };
    expect(permissions.checkPersonaToolList('support', forged).isAllowed).toBe(true);
    expect(permissions.checkPersonaToolList('sales', forged)).toMatchObject({ isAllowed: false, details: { checkType: 'personaToolIds' } });
  });

  it('matches an id and a second tool of the same name and checks subscriptions only with full context', async () => {
    const permissions = new ToolPermissionManager();
    const features: string[] = [];
    const getUserSubscription = vi.fn(async () => ({ name: 'test', level: 1, features }));
    await permissions.initialize({
      personaToolIds: () => ['search-v1'],
      toolToSubscriptionFeatures: { 'search-v1': pro },
    }, undefined, {
      getUserSubscription,
      validateAccess: async (_, feature) => features.includes(feature),
    });
    const definition = { parameters: { type: 'object' }, execute: async () => 'done' };
    const orchestrator = new ToolOrchestrator();
    const executor = new ToolExecutor(undefined, undefined, undefined, { builtInTools: false });
    await orchestrator.initialize(undefined, permissions, executor, adaptTools({ search: definition, 'search-v1': definition }));
    const personaId = 'support';
    const userContext = { userId: 'user' };
    const personaCapabilities: string[] = [];
    expect(await orchestrator.listAvailableTools({ personaId })).toHaveLength(2);
    expect(await orchestrator.listAvailableTools({ personaId, userContext })).toHaveLength(2);
    expect(await orchestrator.listAvailableTools({ personaId, personaCapabilities })).toHaveLength(2);
    expect(getUserSubscription).not.toHaveBeenCalled();
    const context = { personaId, userContext, personaCapabilities };
    expect(await orchestrator.listAvailableTools(context)).toEqual([]);
    features.push('PRO');
    expect((await orchestrator.listAvailableTools(context)).map((tool) => tool.name).sort()).toEqual(['search', 'search-v1']);
  });

  it.each<{
    title: string;
    gates: Record<string, FeatureFlag[]>;
    features?: string[];
    allowed: boolean;
    name?: string;
  }>([
    { title: 'allows a subscriber by name', gates: byName, features: ['PRO'], allowed: true },
    { title: 'requires the feature by name', gates: byName, features: [], allowed: false },
    { title: 'allows a subscriber by id', gates: byId, features: ['PRO'], allowed: true },
    { title: 'requires the feature by id', gates: byId, features: [], allowed: false },
    { title: 'accepts the id feature alone when both gates exist', gates: both, features: ['PRO'], allowed: true },
    { title: 'requires the id feature when both gates exist', gates: both, features: ['BASIC'], allowed: false },
    {
      title: 'uses the name when the id lists no features',
      gates: { ...byName, 'export_report-v1': [] },
      features: [],
      allowed: false,
    },
    { title: 'allows access without a subscription service', gates: byName, allowed: true },
    { title: 'allows an ungated tool named constructor', name: 'constructor', gates: {}, features: [], allowed: true },
  ])('$title', async ({ gates, features, allowed, name = 'export_report' }) => {
    const warnings = vi.spyOn(console, 'warn');
    const permissions = new ToolPermissionManager();
    await permissions.initialize({ toolToSubscriptionFeatures: gates }, undefined, features && {
      getUserSubscription: async () => ({ name: 'test', level: 1, features }),
      validateAccess: async (_, feature) => features.includes(feature),
    });
    if (!features) {
      expect(warnings).toHaveBeenCalledWith(expect.stringContaining('these gates are not applied'));
    }
    const execute = vi.fn(async () => 'done');
    const tools = adaptTools({ [name]: { parameters: { type: 'object' }, execute } });
    const orchestrator = new ToolOrchestrator();
    const executor = new ToolExecutor(undefined, undefined, undefined, { builtInTools: false });
    await orchestrator.initialize(undefined, permissions, executor, tools);
    const context = { personaId: 'analyst', personaCapabilities: [], userContext: { userId: 'user' } };

    const offered = await orchestrator.listAvailableTools(context);
    const result = await orchestrator.processToolCall({
      ...context,
      gmiId: 'gmi',
      toolCallRequest: { id: 'call', name, arguments: {} },
    });

    expect(offered.map((tool) => tool.name)).toEqual(allowed ? [name] : []);
    expect(result.isError).toBe(!allowed);
    expect(execute).toHaveBeenCalledTimes(allowed ? 1 : 0);
    if (!allowed) {
      expect(result.errorDetails?.details).toMatchObject({
        checkType: 'userSubscriptionFeatures',
        missingFeatures: ['PRO'],
      });
    }
  });
});
