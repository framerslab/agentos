import { describe, expect, it, vi } from 'vitest';

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));

vi.mock('p-queue', () => {
  class ImmediateQueue {
    public add<T>(task: () => Promise<T> | T): Promise<T> {
      return Promise.resolve().then(task);
    }

    public onIdle(): Promise<void> {
      return Promise.resolve();
    }
  }

  return { default: ImmediateQueue };
});

import { WorkflowRuntime } from '../../../src/orchestration/workflows/runtime/WorkflowRuntime';
import type {
  WorkflowDefinition,
  WorkflowInstance,
  WorkflowTaskDefinition,
} from '../../../src/orchestration/workflows/WorkflowTypes';
import { WorkflowStatus, WorkflowTaskStatus } from '../../../src/orchestration/workflows/WorkflowTypes';
import { WorkflowEngine } from '../../../src/orchestration/workflows/WorkflowEngine';
import { InMemoryWorkflowStore } from '../../../src/orchestration/workflows/storage/InMemoryWorkflowStore';
import type { GMIManager } from '../../../src/cognition/substrate/GMIManager.js';
import type { IToolOrchestrator } from '../../../src/core/tools/IToolOrchestrator';
import type { ToolExecutionRequestDetails } from '../../../src/core/tools/ToolExecutor';
import { ExtensionManager } from '../../../src/extensions';
import {
  EXTENSION_KIND_WORKFLOW_EXECUTOR,
  type WorkflowExtensionExecutor,
} from '../../../src/extensions/types';

interface RuntimeOptions {
  definition?: WorkflowDefinition;
  instance?: WorkflowInstance;
  toolResult?: { success: boolean; output?: unknown; isError?: boolean; errorDetails?: unknown };
  extensionHandlers?: Record<string, WorkflowExtensionExecutor>;
}

const baseWorkflowDefinition: WorkflowDefinition = {
  id: 'definition-1',
  displayName: 'Test Workflow',
  description: 'Testing',
  tasks: [],
};

const baseWorkflowInstance: WorkflowInstance = {
  workflowId: 'workflow-1',
  definitionId: baseWorkflowDefinition.id,
  status: WorkflowStatus.RUNNING,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  conversationId: 'conversation-1',
  createdByUserId: 'user-1',
  tasks: {},
  metadata: {},
};

const buildRuntime = (options: RuntimeOptions = {}) => {
  const definition = options.definition ?? clone(baseWorkflowDefinition);
  const instance = options.instance ?? clone(baseWorkflowInstance);

  const applyTaskUpdatesMock = vi.fn().mockResolvedValue(instance);
  const updateWorkflowAgencyState = vi.fn().mockResolvedValue(instance);
  const workflowEngine = {
    definitionOf: vi.fn().mockReturnValue(definition),
    getWorkflow: vi.fn().mockResolvedValue(instance),
    applyExecutorUpdate: applyTaskUpdatesMock,
    updateWorkflowAgencyState,
    onEvent: vi.fn(),
    offEvent: vi.fn(),
  } as unknown as WorkflowEngine;

  const toolResult = options.toolResult ?? { success: true, output: { data: 'ok' } };
  const toolOrchestrator = {
    processToolCall: vi.fn().mockResolvedValue(toolResult),
  } as unknown as IToolOrchestrator;

  const extensionManager = new ExtensionManager();
  const extensionRegistry =
    extensionManager.getRegistry<WorkflowExtensionExecutor>(EXTENSION_KIND_WORKFLOW_EXECUTOR);
  if (options.extensionHandlers) {
    for (const [id, handler] of Object.entries(options.extensionHandlers)) {
      extensionRegistry.register({
        id,
        kind: EXTENSION_KIND_WORKFLOW_EXECUTOR,
        payload: handler,
        metadata: {},
        priority: 0,
      });
    }
  }

  const loggerError = vi.fn();
  const loggerWarn = vi.fn();
  const runtime = new WorkflowRuntime({
    workflowEngine,
    gmiManager: {} as GMIManager,
    toolOrchestrator,
    extensionManager,
    logger: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: loggerWarn,
      error: loggerError,
      child: vi.fn().mockReturnValue({
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      }),
    },
  });

  return {
    runtime,
    workflowEngine,
    applyTaskUpdatesMock,
    updateWorkflowAgencyState,
    toolOrchestrator,
    loggerError,
  };
};

async function startExtensions(tasks: WorkflowTaskDefinition[], executor: WorkflowExtensionExecutor) {
  const definition = { ...baseWorkflowDefinition, tasks };
  const engine = new WorkflowEngine();
  await engine.initialize({}, { store: new InMemoryWorkflowStore() });
  await engine.registerWorkflowDescriptor({ definition });
  const extensionManager = new ExtensionManager();
  await extensionManager.getRegistry<WorkflowExtensionExecutor>(EXTENSION_KIND_WORKFLOW_EXECUTOR).register({
    id: 'check', kind: EXTENSION_KIND_WORKFLOW_EXECUTOR, payload: executor, metadata: {}, priority: 0,
  });
  const runtime = new WorkflowRuntime({
    workflowEngine: engine, extensionManager, gmiManager: {} as GMIManager, toolOrchestrator: {} as IToolOrchestrator,
  });
  await runtime.start();
  const input = { userId: 'user', sessionId: 'session', textInput: null };
  return { engine, runtime, start: (workflowId: string) => engine.startWorkflow({ workflowId, definition, input }) };
}

describe('WorkflowRuntime', () => {
  const check: WorkflowTaskDefinition = {
    id: 'check', name: 'Check', executor: { type: 'extension', extensionId: 'check' },
  };

  it('frees all four slots on cancellation even when extensions ignore the signal', async () => {
    const signals: AbortSignal[] = [];
    const tasks = ['a', 'b', 'c', 'd'].map((id) => ({ ...check, id }));
    const { engine, start, runtime } = await startExtensions(tasks, ({ workflow, signal }) => {
      if (workflow.workflowId === 'next') return { output: 'Done.' };
      signals.push(signal);
      return new Promise<never>(() => {});
    });
    try {
      await start('held');
      await vi.waitFor(() => expect(signals).toHaveLength(4));
      expect(signals.every((signal) => !signal.aborted)).toBe(true);
      await start('next');
      await engine.updateWorkflowStatus('held', WorkflowStatus.CANCELLED);
      expect(signals.every((signal) => signal.aborted)).toBe(true);
      await vi.waitFor(async () => expect((await engine.getWorkflow('next'))?.status).toBe(WorkflowStatus.COMPLETED));
      expect((await engine.getWorkflow('held'))?.status).toBe(WorkflowStatus.CANCELLED);
    } finally {
      await runtime.stop();
    }
  });

  it('writes ready and reruns the extension before releasing the dependent', async () => {
    const calls: string[] = [];
    const { engine, start, runtime } = await startExtensions([
      check, { ...check, id: 'send', dependsOn: ['check'] },
    ], ({ task }) => {
      calls.push(task.id);
      return calls.length === 1 ? { status: WorkflowTaskStatus.READY } : { output: 'Done.' };
    });
    try {
      await start('retry');
      await vi.waitFor(async () => expect((await engine.getWorkflow('retry'))?.status).toBe(WorkflowStatus.COMPLETED));
      expect(calls).toEqual(['check', 'check', 'send']);
      const events = (await engine.getWorkflowProgress('retry', new Date(0).toISOString()))?.recentEvents;
      expect(events?.filter((event) => event.type === 'task_status_changed' && event.taskId === 'check')
        .map((event) => event.payload?.status)).toEqual(['ready', 'in_progress', 'ready', 'in_progress', 'completed']);
    } finally {
      await runtime.stop();
    }
  });

  it('executes tool tasks via the tool orchestrator', async () => {
    const toolTaskDefinition: WorkflowTaskDefinition = {
      id: 'tool-task',
      name: 'Lookup',
      executor: {
        type: 'tool',
        extensionId: 'lookupTool',
      },
      metadata: {
        toolArgs: { query: 'hello' },
      },
    };

    const definition: WorkflowDefinition = {
      ...clone(baseWorkflowDefinition),
      tasks: [toolTaskDefinition],
    };

    const instance: WorkflowInstance = {
      ...clone(baseWorkflowInstance),
      tasks: {
        'tool-task': { definitionId: 'tool-task', status: WorkflowTaskStatus.READY },
      },
    };

    const { runtime, applyTaskUpdatesMock, toolOrchestrator } = buildRuntime({
      definition,
      instance,
      toolResult: { success: true, output: { answer: 42 } },
    });

    await (runtime as any).enqueueTaskExecution(instance.workflowId, definition.id, 'tool-task');

    expect(toolOrchestrator.processToolCall).toHaveBeenCalled();
    const request: ToolExecutionRequestDetails = toolOrchestrator.processToolCall.mock.calls[0][0];
    expect(request.toolCallRequest.name).toBe('lookupTool');
    expect(request.toolCallRequest.arguments).toEqual({ query: 'hello' });

    const statuses = applyTaskUpdatesMock.mock.calls.map(([, update]) => update.status);
    expect(statuses).toContain(WorkflowTaskStatus.COMPLETED);
  });

  it('executes extension tasks via registered workflow executors', async () => {
    const extensionTask: WorkflowTaskDefinition = {
      id: 'extension-task',
      name: 'Custom Logic',
      executor: {
        type: 'extension',
        extensionId: 'custom-executor',
      },
    };

    const definition: WorkflowDefinition = {
      ...clone(baseWorkflowDefinition),
      tasks: [extensionTask],
    };

    const instance: WorkflowInstance = {
      ...clone(baseWorkflowInstance),
      tasks: {
        'extension-task': { definitionId: 'extension-task', status: WorkflowTaskStatus.READY },
      },
    };

    const executor: WorkflowExtensionExecutor = vi.fn().mockResolvedValue({
      output: { value: 'done' },
      status: WorkflowTaskStatus.COMPLETED,
    });

    const { runtime, applyTaskUpdatesMock } = buildRuntime({
      definition,
      instance,
      extensionHandlers: { 'custom-executor': executor },
    });

    await (runtime as any).enqueueTaskExecution(
      instance.workflowId,
      definition.id,
      'extension-task',
    );

    expect(executor).toHaveBeenCalled();
    const update = applyTaskUpdatesMock.mock.calls.at(-1)?.[1];
    expect(update?.status).toBe(WorkflowTaskStatus.COMPLETED);
    expect(update?.output).toEqual({ value: 'done' });
  });
});



