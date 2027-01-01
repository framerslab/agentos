import { AsyncLocalStorage } from 'node:async_hooks';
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
  const store = new InMemoryWorkflowStore();
  await engine.initialize({}, { store });
  await engine.registerWorkflowDescriptor({ definition });
  const extensionManager = new ExtensionManager();
  await extensionManager.getRegistry<WorkflowExtensionExecutor>(EXTENSION_KIND_WORKFLOW_EXECUTOR).register({
    id: 'check', kind: EXTENSION_KIND_WORKFLOW_EXECUTOR, payload: executor, metadata: {}, priority: 0,
  });
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const runtime = new WorkflowRuntime({
    workflowEngine: engine, extensionManager, logger, gmiManager: {} as GMIManager, toolOrchestrator: {} as IToolOrchestrator,
  });
  await runtime.start();
  const input = { userId: 'user', sessionId: 'session', textInput: null };
  return { engine, runtime, store, logger, start: (workflowId: string) => engine.startWorkflow({ workflowId, definition, input }) };
}

describe('WorkflowRuntime', () => {
  const check: WorkflowTaskDefinition = {
    id: 'check', name: 'Check', executor: { type: 'extension', extensionId: 'check' },
  };
  const review: WorkflowTaskDefinition = { id: 'review', name: 'Review', executor: { type: 'human' } };

  it('frees all four slots on cancellation even when extensions ignore the signal', async () => {
    const signals: AbortSignal[] = [];
    const tasks = ['a', 'b', 'c', 'd'].map((id) => ({ ...check, id }));
    const { engine, start, runtime } = await startExtensions(tasks, ({ workflow, signal }) => {
      if (workflow.workflowId === 'next') return { output: 'Done.' };
      if (!signal) throw new Error('Missing step signal');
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

  it('runs a step that waited for a slot in the async context that added it', async () => {
    const whose = new AsyncLocalStorage<string>();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const seen: Array<[string, string | undefined]> = [];
    const tasks = ['a', 'b', 'c', 'd'].map((id) => ({ ...check, id }));
    const { engine, start, runtime } = await startExtensions(tasks, async ({ workflow }) => {
      seen.push([workflow.workflowId, whose.getStore()]);
      if (workflow.workflowId === 'first') await held;
      return { output: 'Done.' };
    });
    try {
      await whose.run('first', () => start('first'));
      await vi.waitFor(() => expect(seen).toHaveLength(4));
      await whose.run('second', () => start('second'));
      release();
      await vi.waitFor(async () => expect((await engine.getWorkflow('second'))?.status).toBe(WorkflowStatus.COMPLETED));
      expect(seen).toHaveLength(8);
      for (const [workflowId, context] of seen) expect(context).toBe(workflowId);
    } finally {
      release();
      await runtime.stop();
    }
  });

  it('frees a slot for another step but waits for the old extension before a host retry', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const tasks = ['check', 'a', 'b', 'c', 'next'].map((id) => ({ ...check, id }));
    const calls: string[] = [];
    const { engine, start, runtime } = await startExtensions(tasks, async ({ task }) => {
      calls.push(task.id);
      if (task.id !== 'next') await held;
      return { output: task.id };
    });
    vi.useFakeTimers();
    try {
      const { workflowId } = await start('held');
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toHaveLength(4);
      const ready = { taskId: 'check', status: WorkflowTaskStatus.READY };
      await engine.applyTaskUpdates(workflowId, [{ taskId: 'check', status: WorkflowTaskStatus.FAILED }]);
      await engine.applyTaskUpdates(workflowId, [ready, ready]);
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toEqual(['check', 'a', 'b', 'c', 'next']);
      expect((await engine.getWorkflow(workflowId))?.tasks.check.status).toBe(WorkflowTaskStatus.READY);
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(calls.slice(5)).toEqual(['check']);
      expect((await engine.getWorkflow(workflowId))?.status).toBe(WorkflowStatus.COMPLETED);
    } finally {
      release();
      vi.useRealTimers();
      await runtime.stop();
    }
  });

  it('drops a host retry when the old extension returns after a restart', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const run = vi.fn<WorkflowExtensionExecutor>(async () => {
      await held;
      return { output: 'Late.' };
    });
    const { engine, start, runtime } = await startExtensions([check, review], run);
    vi.useFakeTimers();
    try {
      const { workflowId } = await start('restart');
      await vi.advanceTimersByTimeAsync(0);
      await engine.applyTaskUpdates(workflowId, [
        { taskId: 'check', status: WorkflowTaskStatus.FAILED },
        { taskId: 'check', status: WorkflowTaskStatus.READY },
      ]);
      await runtime.stop();
      await runtime.start();
      release();
      await vi.advanceTimersByTimeAsync(1000);
      expect(run).toHaveBeenCalledTimes(1);
      expect((await engine.getWorkflow(workflowId))?.tasks.check.status).toBe(WorkflowTaskStatus.READY);
    } finally {
      release();
      vi.useRealTimers();
      await runtime.stop();
    }
  });

  it('waits one second after an extension answers ready before running it again', async () => {
    const calls: string[] = [];
    const { engine, start, runtime } = await startExtensions([
      check, { ...check, id: 'send', dependsOn: ['check'] },
    ], ({ task }) => {
      calls.push(task.id);
      return calls.length === 1 ? { status: WorkflowTaskStatus.READY } : { output: 'Done.' };
    });
    vi.useFakeTimers();
    try {
      await start('retry');
      await vi.advanceTimersByTimeAsync(999);
      expect(calls).toEqual(['check']);
      expect((await engine.getWorkflow('retry'))?.tasks.check.status).toBe(WorkflowTaskStatus.READY);
      await vi.advanceTimersByTimeAsync(1);
      expect((await engine.getWorkflow('retry'))?.status).toBe(WorkflowStatus.COMPLETED);
      expect(calls).toEqual(['check', 'check', 'send']);
      const events = (await engine.getWorkflowProgress('retry', new Date(0).toISOString()))?.recentEvents;
      expect(events?.filter((event) => event.type === 'task_status_changed' && event.taskId === 'check')
        .map((event) => event.payload?.status)).toEqual(['ready', 'in_progress', 'ready', 'in_progress', 'completed']);
    } finally {
      vi.useRealTimers();
      await runtime.stop();
    }
  });

  it('leaves the slots free while polling and cancels the waits when the workflow ends', async () => {
    const tasks = ['a', 'b', 'c', 'd', 'next'].map((id) => ({ ...check, id }));
    const run = vi.fn<WorkflowExtensionExecutor>(({ task }) => (
      task.id === 'next' ? { output: 'Done.' } : { status: WorkflowTaskStatus.READY }
    ));
    const { engine, start, runtime } = await startExtensions(tasks, run);
    vi.useFakeTimers();
    try {
      const { workflowId } = await start('poll');
      await vi.advanceTimersByTimeAsync(10);
      expect(run).toHaveBeenCalledTimes(5);
      expect((await engine.getWorkflow(workflowId))?.tasks.next.status).toBe(WorkflowTaskStatus.COMPLETED);
      await engine.updateWorkflowStatus(workflowId, WorkflowStatus.CANCELLED);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(1000);
      expect(run).toHaveBeenCalledTimes(5);
    } finally {
      vi.useRealTimers();
      await runtime.stop();
    }
  });

  it('retries the read, claim and result write without repeating the extension', async () => {
    const run = vi.fn<WorkflowExtensionExecutor>(() => ({ output: 'Done.' }));
    const { engine, start, runtime, store } = await startExtensions([check], run);
    const unavailable = new Error('Store unavailable');
    vi.spyOn(store, 'getInstance').mockResolvedValueOnce(null).mockRejectedValueOnce(unavailable);
    const update = store.updateTasks.bind(store);
    const writes = vi.spyOn(store, 'updateTasks')
      .mockRejectedValueOnce(unavailable).mockImplementationOnce(update).mockRejectedValueOnce(unavailable);
    vi.useFakeTimers();
    try {
      const { workflowId } = await start('recover');
      await vi.advanceTimersByTimeAsync(999);
      expect(writes).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
      expect(writes).toHaveBeenCalledTimes(1);
      expect(run).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
      expect(writes).toHaveBeenCalledTimes(3);
      expect((await engine.getWorkflow(workflowId))?.tasks.check.status).toBe(WorkflowTaskStatus.IN_PROGRESS);
      await vi.advanceTimersByTimeAsync(1);
      expect((await engine.getWorkflow(workflowId))?.tasks.check).toMatchObject({ status: 'completed', output: 'Done.' });
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      await runtime.stop();
    }
  });

  it('goes on from a claim and a result that were saved although the store answered with an error', async () => {
    const run = vi.fn<WorkflowExtensionExecutor>(({ task }) => ({ output: task.id }));
    const { engine, start, runtime, store } = await startExtensions([check, { ...check, id: 'next', dependsOn: ['check'] }], run);
    const save = store.updateTasks.bind(store);
    let writes = 0;
    vi.spyOn(store, 'updateTasks').mockImplementation(async (id, updates) => {
      const saved = await save(id, updates);
      if (++writes <= 2) throw new Error('Store unavailable');
      return saved;
    });
    vi.useFakeTimers();
    try {
      const { workflowId } = await start('saved');
      await vi.advanceTimersByTimeAsync(999);
      expect((await engine.getWorkflow(workflowId))?.tasks.check.status).toBe(WorkflowTaskStatus.IN_PROGRESS);
      expect(run).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(run).toHaveBeenCalledTimes(1);
      expect((await engine.getWorkflow(workflowId))?.tasks).toMatchObject({
        check: { status: WorkflowTaskStatus.COMPLETED }, next: { status: WorkflowTaskStatus.PENDING },
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect(run.mock.calls.map(([{ task }]) => task.id)).toEqual(['check', 'next']);
      expect((await engine.getWorkflow(workflowId))?.status).toBe(WorkflowStatus.COMPLETED);
    } finally {
      vi.useRealTimers();
      await runtime.stop();
    }
  });

  it('starts the dependent when the store takes its update after the result was saved', async () => {
    const run = vi.fn<WorkflowExtensionExecutor>(({ task }) => ({ output: task.id }));
    const { engine, start, runtime, store } = await startExtensions([check, { ...check, id: 'next', dependsOn: ['check'] }], run);
    const save = store.updateTasks.bind(store);
    let refused = 0;
    vi.spyOn(store, 'updateTasks').mockImplementation(async (id, updates) => {
      // The engine writes the dependent twice before it gives the error back to the runtime.
      if (updates.some(({ taskId }) => taskId === 'next') && refused < 2) {
        refused++;
        throw new Error('Store unavailable');
      }
      return save(id, updates);
    });
    vi.useFakeTimers();
    try {
      const { workflowId } = await start('dependent');
      await vi.advanceTimersByTimeAsync(999);
      expect(refused).toBe(2);
      expect((await engine.getWorkflow(workflowId))?.tasks).toMatchObject({
        check: { status: WorkflowTaskStatus.COMPLETED }, next: { status: WorkflowTaskStatus.PENDING },
      });
      await vi.advanceTimersByTimeAsync(1);
      expect(run.mock.calls.map(([{ task }]) => task.id)).toEqual(['check', 'next']);
      expect((await engine.getWorkflow(workflowId))?.status).toBe(WorkflowStatus.COMPLETED);
    } finally {
      vi.useRealTimers();
      await runtime.stop();
    }
  });

  it('asks an extension again when the store saved its "not yet" and answered with an error', async () => {
    const run = vi.fn<WorkflowExtensionExecutor>(() => ({ output: 'Done.' }));
    run.mockReturnValueOnce({ status: WorkflowTaskStatus.READY });
    const { engine, start, runtime, store } = await startExtensions([check], run);
    const save = store.updateTasks.bind(store);
    let writes = 0;
    vi.spyOn(store, 'updateTasks').mockImplementation(async (id, updates) => {
      const saved = await save(id, updates);
      if (++writes === 2) throw new Error('Store unavailable');
      return saved;
    });
    vi.useFakeTimers();
    try {
      const { workflowId } = await start('not-yet');
      await vi.advanceTimersByTimeAsync(1000);
      expect((await engine.getWorkflow(workflowId))?.tasks.check.status).toBe(WorkflowTaskStatus.READY);
      expect(run).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1000);
      expect(run).toHaveBeenCalledTimes(2);
      expect((await engine.getWorkflow(workflowId))?.status).toBe(WorkflowStatus.COMPLETED);
    } finally {
      vi.useRealTimers();
      await runtime.stop();
    }
  });

  it('starts a dependent that the store saved as ready before it failed', async () => {
    const run = vi.fn<WorkflowExtensionExecutor>(({ task }) => ({ output: task.id }));
    const { engine, start, runtime, store } = await startExtensions([check, { ...check, id: 'next', dependsOn: ['check'] }], run);
    const save = store.updateTasks.bind(store);
    let failed = false;
    vi.spyOn(store, 'updateTasks').mockImplementation(async (id, updates) => {
      const saved = await save(id, updates);
      if (!failed && updates.some(({ taskId }) => taskId === 'next')) {
        failed = true;
        throw new Error('Store unavailable');
      }
      return saved;
    });
    vi.useFakeTimers();
    try {
      const { workflowId } = await start('saved-ready');
      await vi.advanceTimersByTimeAsync(0);
      expect(failed).toBe(true);
      expect(run.mock.calls.map(([{ task }]) => task.id)).toEqual(['check', 'next']);
      expect((await engine.getWorkflow(workflowId))?.status).toBe(WorkflowStatus.COMPLETED);
      await vi.advanceTimersByTimeAsync(2000);
      expect(run).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      await runtime.stop();
    }
  });

  it('leaves a ready step for the host after five waits and clears a pending wait on stop', async () => {
    const run = vi.fn<WorkflowExtensionExecutor>(() => ({ output: 'Done.' }));
    const { engine, start, runtime, store, logger } = await startExtensions([check], run);
    vi.useFakeTimers();
    try {
      const writes = vi.spyOn(store, 'updateTasks').mockRejectedValue(new Error('Store unavailable'));
      const { workflowId } = await start('outage');
      await vi.advanceTimersByTimeAsync(0);
      for (const delay of [1000, 2000, 4000, 8000, 16000]) {
        const attempts = writes.mock.calls.length;
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(writes).toHaveBeenCalledTimes(attempts);
        await vi.advanceTimersByTimeAsync(1);
        expect(writes).toHaveBeenCalledTimes(attempts + 1);
      }
      expect(writes).toHaveBeenCalledTimes(6);
      expect(logger.error).toHaveBeenCalledWith('WorkflowRuntime: could not finish task', expect.objectContaining({
        workflowId, taskId: 'check',
      }));
      expect(vi.getTimerCount()).toBe(0);
      expect((await engine.getWorkflow(workflowId))?.tasks.check.status).toBe(WorkflowTaskStatus.READY);
      writes.mockRestore();
      await engine.applyTaskUpdates(workflowId, [{ taskId: 'check', status: WorkflowTaskStatus.READY }]);
      await vi.advanceTimersByTimeAsync(0);
      expect(run).toHaveBeenCalledTimes(1);
      vi.spyOn(store, 'updateTasks').mockRejectedValue(new Error('Store unavailable'));
      await start('stop');
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(1);
      await runtime.stop();
      expect(vi.getTimerCount()).toBe(0);
      expect(run).toHaveBeenCalledTimes(1);
      expect(logger.error).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      await runtime.stop();
    }
  });

  it('runs the dependent when the host skips a human step', async () => {
    const run = vi.fn<WorkflowExtensionExecutor>(() => ({ output: 'Done.' }));
    const { engine, start, runtime } = await startExtensions([review, { ...check, dependsOn: ['review'] }], run);
    vi.useFakeTimers();
    try {
      const { workflowId } = await start('skip');
      await vi.advanceTimersByTimeAsync(0);
      expect((await engine.getWorkflow(workflowId))?.tasks.review.status).toBe(WorkflowTaskStatus.BLOCKED);
      const changed = await engine.applyTaskUpdates(workflowId, [{ taskId: 'review', status: WorkflowTaskStatus.SKIPPED }]);
      expect(changed?.tasks.check.status).toBe(WorkflowTaskStatus.READY);
      await vi.advanceTimersByTimeAsync(0);
      expect(run).toHaveBeenCalledTimes(1);
      expect((await engine.getWorkflow(workflowId))?.status).toBe(WorkflowStatus.COMPLETED);
    } finally {
      vi.useRealTimers();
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



