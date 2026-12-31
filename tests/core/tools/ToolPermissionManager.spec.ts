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
