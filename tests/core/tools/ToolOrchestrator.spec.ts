import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ToolOrchestrator } from '../../../src/core/tools/ToolOrchestrator';
import { HumanInteractionManager } from '../../../src/orchestration/hitl/HumanInteractionManager';
import { ITool, ToolExecutionResult } from '../../../src/core/tools/ITool';
import {
  IToolPermissionManager,
  PermissionCheckResult,
} from '../../../src/core/tools/permissions/IToolPermissionManager';
import { ToolExecutor, ToolExecutionRequestDetails } from '../../../src/core/tools/ToolExecutor';
import { ToolPermissionManager } from '../../../src/core/tools/permissions/ToolPermissionManager';
import { GMIError, GMIErrorCode } from '@framers/agentos/core/utils/errors';
import { UserContext } from '../../../src/cognition/substrate/IGMI.js';

const userContext: UserContext = { userId: 'user-123' };

const buildEchoTool = (overrides?: Partial<ITool>): ITool => ({
  id: 'echo-tool',
  name: 'echo',
  displayName: 'Echo',
  description: 'Echoes the provided text.',
  inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
  outputSchema: { type: 'object' },
  execute: vi.fn(async (args: Record<string, any>) => ({
    success: true,
    output: { echoed: args?.text ?? null },
  })) as ITool['execute'],
  ...overrides,
});

const createPermissionManager = (
  override?: Partial<IToolPermissionManager>,
): IToolPermissionManager => {
  const base: IToolPermissionManager = {
    initialize: vi.fn(),
    isExecutionAllowed: vi.fn(async () => ({ isAllowed: true })) as unknown as (
      ctx: any,
    ) => Promise<PermissionCheckResult>,
    hasRequiredCapabilities: vi.fn(() => true),
    checkToolSubscriptionAccess: vi.fn(async () => ({ isAllowed: true })),
  };
  return { ...base, ...override } as IToolPermissionManager;
};

const createToolExecutor = () => {
  const registry = new Map<string, ITool>();
  const executor: Partial<ToolExecutor> = {
    registerTool: vi.fn(async (tool: ITool) => {
      registry.set(tool.name, tool);
    }),
    unregisterTool: vi.fn(async (name: string) => registry.delete(name)),
    getTool: vi.fn((name: string) => registry.get(name)),
    listAvailableTools: vi.fn(() =>
      Array.from(registry.values()).map((tool) => ({
        name: tool.name,
        displayName: tool.displayName,
        description: tool.description,
        inputSchema: tool.inputSchema,
        outputSchema: tool.outputSchema,
        category: tool.category,
        requiredCapabilities: tool.requiredCapabilities,
      })),
    ),
    executeTool: vi.fn(
      async (request: ToolExecutionRequestDetails): Promise<ToolExecutionResult> => {
        const tool = registry.get(request.toolCallRequest.name);
        if (!tool) {
          return { success: false, error: 'not found' };
        }
        return tool.execute(request.toolCallRequest.arguments, {
          gmiId: request.gmiId,
          personaId: request.personaId,
          userContext: request.userContext,
        });
      },
    ),
    shutdownAllTools: vi.fn(async () => {
      registry.clear();
    }),
    checkHealth: vi.fn(async () => ({ isHealthy: true, details: 'ok' })),
  };
  return executor as ToolExecutor;
};

const makeRequest = (
  name = 'echo',
  args: Record<string, any> = { text: 'hello' },
): ToolExecutionRequestDetails => ({
  toolCallRequest: { id: 'call-1', name, arguments: args },
  gmiId: 'gmi-1',
  personaId: 'persona-1',
  personaCapabilities: ['can_echo'],
  userContext,
});

describe('a tool that names a capability the persona lacks', () => {
  /** The real permission manager, executor and orchestrator, with one tool that needs `capability:web_search`. */
  async function searchSetup(strictCapabilityChecking: boolean | undefined) {
    const permissions = new ToolPermissionManager();
    await permissions.initialize({ strictCapabilityChecking, logToolCalls: false, toolToSubscriptionFeatures: {} });
    const search = buildEchoTool({ id: 'search-tool', name: 'search', requiredCapabilities: ['capability:web_search'] });
    const orch = new ToolOrchestrator();
    await orch.initialize({ logToolCalls: false }, permissions, new ToolExecutor(), [search]);
    const persona = { personaId: 'persona-1', personaCapabilities: ['can_echo'], userContext };
    return { orch, search, persona };
  }

  it('is offered and runs when strictCapabilityChecking is off', async () => {
    const { orch, search, persona } = await searchSetup(false);
    expect((await orch.listAvailableTools(persona)).map((tool) => tool.name)).toContain('search');
    const result = await orch.processToolCall(makeRequest('search', { text: 'weather' }));
    expect(result).toMatchObject({ isError: false, output: { echoed: 'weather' } });
    expect(search.execute).toHaveBeenCalledTimes(1);
  });

  it.each([true, undefined])('is neither offered nor run with strictCapabilityChecking %s, and a caller cannot claim the check was made', async (setting) => {
    const { orch, search, persona } = await searchSetup(setting);
    expect((await orch.listAvailableTools(persona)).map((tool) => tool.name)).not.toContain('search');
    const result = await orch.processToolCall({ ...makeRequest('search', { text: 'weather' }), permissionChecked: true });
    expect(result.isError).toBe(true);
    expect(search.execute).not.toHaveBeenCalled();
  });
});

it('allows a 31-second call with no configured timeout', async () => {
  const executor = new ToolExecutor();
  const execute = vi.spyOn(executor, 'executeTool');
  const orchestrator = new ToolOrchestrator();
  await orchestrator.initialize(undefined, createPermissionManager(), executor, [
    buildEchoTool({
      execute: async () => {
        await new Promise<void>(resolve => setTimeout(resolve, 31_000));
        return { success: true, output: { echoed: 'hello' } };
      },
    }),
  ]);
  vi.useFakeTimers();
  try {
    const result = orchestrator.processToolCall(makeRequest());
    await vi.advanceTimersByTimeAsync(31_000);
    expect(await result).toMatchObject({ isError: false, output: { echoed: 'hello' } });
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: 0 }));
  } finally {
    vi.useRealTimers();
  }
});

it('stops waiting for an approval when the turn stops, and a later yes runs nothing', async () => {
  let approve!: (decision: { approved: boolean }) => void;
  const hitlManager = {
    requestApproval: vi.fn(() => new Promise((resolve) => { approve = resolve; })),
  } as unknown as HumanInteractionManager;
  const tool = buildEchoTool({ hasSideEffects: true });
  const orchestrator = new ToolOrchestrator();
  await orchestrator.initialize({ hitl: { enabled: true } }, createPermissionManager(), new ToolExecutor(), [tool], hitlManager);
  const turn = new AbortController();
  const result = orchestrator.processToolCall({ ...makeRequest(), signal: turn.signal });
  await vi.waitFor(() => expect(hitlManager.requestApproval).toHaveBeenCalledTimes(1));
  turn.abort();
  expect(await result).toMatchObject({ isError: true, errorDetails: { code: 'STEP_ABORTED' } });
  approve({ approved: true });
  await Promise.resolve();
  expect(tool.execute).not.toHaveBeenCalled();
});

it('lets a call run under a limit longer than a timer can hold', async () => {
  const orchestrator = new ToolOrchestrator();
  await orchestrator.initialize({ defaultToolCallTimeoutMs: 3_000_000_000 }, createPermissionManager(), new ToolExecutor(), [
    buildEchoTool({
      execute: async () => {
        await new Promise<void>(resolve => setTimeout(resolve, 20));
        return { success: true, output: { echoed: 'hello' } };
      },
    }),
  ]);
  expect(await orchestrator.processToolCall(makeRequest())).toMatchObject({ isError: false, output: { echoed: 'hello' } });
});

describe('ToolOrchestrator', () => {
  let orchestrator: ToolOrchestrator;
  let permissionManager: IToolPermissionManager;
  let executor: ToolExecutor;

  beforeEach(async () => {
    orchestrator = new ToolOrchestrator();
    permissionManager = createPermissionManager();
    executor = createToolExecutor();
    await orchestrator.initialize(undefined, permissionManager, executor);
  });

  it('throws when used before initialization', async () => {
    const uninitialized = new ToolOrchestrator();
    await expect(uninitialized.registerTool(buildEchoTool())).rejects.toBeInstanceOf(GMIError);
  });

  it('registers and executes a tool end-to-end', async () => {
    const tool = buildEchoTool();
    await orchestrator.registerTool(tool);

    const result = await orchestrator.processToolCall(makeRequest('echo', { text: 'hi' }));

    expect(result.isError).toBe(false);
    expect(result.output).toEqual({ echoed: 'hi' });
    expect((executor as any).executeTool).toHaveBeenCalledTimes(1);
    expect(permissionManager.isExecutionAllowed).toHaveBeenCalledWith(
      expect.objectContaining({ tool }),
    );
  });

  it('blocks dynamic registration when disabled', async () => {
    const disallowing = new ToolOrchestrator();
    await disallowing.initialize(
      { toolRegistrySettings: { allowDynamicRegistration: false } },
      createPermissionManager(),
      createToolExecutor(),
    );

    await expect(disallowing.registerTool(buildEchoTool())).rejects.toMatchObject({
      code: GMIErrorCode.PERMISSION_DENIED,
    });
  });

  it('returns not found when tool is missing', async () => {
    const result = await orchestrator.processToolCall(makeRequest('missing-tool'));
    expect(result.isError).toBe(true);
    expect(result.errorDetails?.code).toBe(GMIErrorCode.TOOL_NOT_FOUND);
  });

  it('denies execution for globally disabled tools', async () => {
    const tool = buildEchoTool();
    const disabledOrchestrator = new ToolOrchestrator();
    await disabledOrchestrator.initialize(
      { globalDisabledTools: ['echo'] },
      permissionManager,
      executor,
      [tool],
    );

    const result = await disabledOrchestrator.processToolCall(makeRequest('echo'));
    expect(result.isError).toBe(true);
    expect(result.errorDetails?.code).toBe(GMIErrorCode.PERMISSION_DENIED);
  });

  it('denies when permission manager rejects the call', async () => {
    const tool = buildEchoTool();
    permissionManager.isExecutionAllowed = vi.fn(async () => ({
      isAllowed: false,
      reason: 'blocked',
    }));
    await orchestrator.registerTool(tool);

    const result = await orchestrator.processToolCall(makeRequest('echo'));

    expect(result.isError).toBe(true);
    expect(
      String(result.errorDetails?.message || result.errorDetails?.reason || result.errorDetails),
    ).toContain('blocked');
  });

  it('wraps permission manager errors', async () => {
    const tool = buildEchoTool();
    permissionManager.isExecutionAllowed = vi.fn(async () => {
      throw new Error('permission blew up');
    });
    await orchestrator.registerTool(tool);

    const result = await orchestrator.processToolCall(makeRequest('echo'));

    expect(result.isError).toBe(true);
    expect(result.errorDetails?.code).toBe(GMIErrorCode.PERMISSION_DENIED);
  });

  it('tells the model of a failed permission check without the person it was for', async () => {
    permissionManager.isExecutionAllowed = vi.fn(async () => {
      throw Object.assign(new Error('permission blew up'), { details: { userId: 'person-1' } });
    });
    await orchestrator.registerTool(buildEchoTool());
    const request = { ...makeRequest('echo'), userContext: { userId: 'person-1', preferences: { city: 'Lisbon' } } };

    const result = await orchestrator.processToolCall(request);

    expect(result.errorDetails?.details).toEqual({ toolName: 'echo', personaId: request.personaId });
    expect(JSON.stringify(result.errorDetails)).not.toMatch(/person-1|Lisbon/);
  });

  it('returns executor failures as tool errors', async () => {
    const failingTool = buildEchoTool({
      execute: vi.fn(async () => ({ success: false, error: 'boom', details: { reason: 'fail' } })),
    });
    await orchestrator.registerTool(failingTool);

    const result = await orchestrator.processToolCall(makeRequest('echo'));

    expect(result.isError).toBe(true);
    expect(result.errorDetails?.details?.reason).toBe('fail');
  });

  it("reports a failure inside the executor's pipeline with the request's facts, not the live or caller-supplied values it carried", async () => {
    await orchestrator.registerTool(buildEchoTool());
    (executor as any).executeTool = vi.fn(async () => {
      throw new Error('pipeline broke');
    });
    // Session data a caller made circular, and the calling turn's objects.
    const loop: Record<string, unknown> = { name: 'loop' };
    loop.self = loop;
    const result = await orchestrator.processToolCall({
      ...makeRequest('echo'),
      sessionData: { client: loop },
      callerTurn: { toolHooks: [] } as never,
    });

    expect(result.isError).toBe(true);
    // The tool message and the trace serialise the details.
    const serialised = JSON.stringify(result.errorDetails);
    expect(serialised).toContain('pipeline broke');
    expect(serialised).not.toContain('callerTurn');
    expect(serialised).not.toContain('sessionData');
  });

  it('aggregates dependency health', async () => {
    const unhealthyExecutor = createToolExecutor();
    (unhealthyExecutor as any).checkHealth = vi.fn(async () => ({
      isHealthy: false,
      details: 'offline',
    }));
    const healthyPM = createPermissionManager({
      checkHealth: vi.fn(async () => ({ isHealthy: true })),
    });

    const orch = new ToolOrchestrator();
    await orch.initialize({}, healthyPM, unhealthyExecutor);

    const health = await orch.checkHealth();
    expect(health.isHealthy).toBe(false);
    expect(health.details?.toolExecutorStatus?.isHealthy).toBe(false);
    expect(health.details?.permissionManagerStatus?.isHealthy).toBe(true);
  });

  it('requires HITL approval for side-effect tools when enabled', async () => {
    const sideEffectTool = buildEchoTool({ hasSideEffects: true });

    const hitlManager = {
      requestApproval: vi.fn(async () => ({
        actionId: 'approval-1',
        approved: false,
        rejectionReason: 'no',
        decidedBy: 'user',
        decidedAt: new Date(),
      })),
    } as any;

    const orch = new ToolOrchestrator();
    const toolExecutor = createToolExecutor();
    await orch.initialize(
      { hitl: { enabled: true } },
      createPermissionManager(),
      toolExecutor,
      [sideEffectTool],
      hitlManager,
    );

    const result = await orch.processToolCall(makeRequest('echo'));
    expect(result.isError).toBe(true);
    expect(String(result.errorDetails?.reason || result.errorDetails?.message || '')).toContain('HITL');
    expect(hitlManager.requestApproval).toHaveBeenCalledTimes(1);
    expect((toolExecutor as any).executeTool).toHaveBeenCalledTimes(0);
  });

  it('refuses a tool with side effects when the manager returns a malformed decision or no decision', async () => {
    const manager = new HumanInteractionManager();
    manager.setNotificationHandler(({ requestId }) => manager.submitApprovalDecision({
      actionId: requestId,
      approved: 'false' as unknown as boolean,
      decidedBy: 'user',
      decidedAt: new Date(),
    }));
    const orch = new ToolOrchestrator();
    await orch.initialize(
      { hitl: { enabled: true } },
      permissionManager,
      executor,
      [buildEchoTool({ hasSideEffects: true })],
      manager,
    );

    const refusal = {
      isError: true,
      errorDetails: { reason: 'HITL error', message: expect.stringContaining('malformed decision') },
    };
    expect(await orch.processToolCall(makeRequest())).toMatchObject(refusal);
    expect(manager.getStatistics()).toMatchObject({ totalApprovalRequests: 1, approvalRate: 0 });
    vi.spyOn(manager, 'requestApproval').mockResolvedValueOnce(null as never);
    expect(await orch.processToolCall(makeRequest())).toMatchObject(refusal);
    expect(executor.executeTool).not.toHaveBeenCalled();
  });

  it("keeps a tool's arguments and output out of the console when its logToolCalls is off, on an executor another orchestrator logs through", async () => {
    const words = 'the words of the person';
    const shared = new ToolExecutor();
    const tool = buildEchoTool();
    const quiet = new ToolOrchestrator();
    await quiet.initialize({ logToolCalls: false }, createPermissionManager(), shared, [tool]);
    const loud = new ToolOrchestrator();
    await loud.initialize({ logToolCalls: true }, createPermissionManager(), shared, [tool]);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const printed = () =>
      [...log.mock.calls, ...warn.mock.calls]
        .map((call) => call.map((part) => (typeof part === 'string' ? part : JSON.stringify(part))).join(' '))
        .join('\n');
    try {
      const result = await quiet.processToolCall(makeRequest('echo', { text: words }));
      expect(result.isError).toBe(false);
      expect(result.output).toEqual({ echoed: words });
      expect(printed()).toContain('Tool execution successful');
      expect(printed()).not.toContain(words);

      log.mockClear();
      warn.mockClear();
      const loudResult = await loud.processToolCall(makeRequest('echo', { text: words }));
      expect(loudResult.isError).toBe(false);
      expect(printed()).toContain('Output preview');
      expect(printed()).toContain(words);

      // the quiet orchestrator stays quiet after the loud one has used the same executor
      log.mockClear();
      warn.mockClear();
      await quiet.processToolCall(makeRequest('echo', { text: words }));
      expect(printed()).not.toContain(words);
    } finally {
      log.mockRestore();
      warn.mockRestore();
    }
  });
});
