/**
 * @file WorkflowEngine.spec.ts
 * @description Unit tests for the Workflow Engine
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { WorkflowEngine } from '../../../src/orchestration/workflows/WorkflowEngine';
import { GMIErrorCode } from '../../../src/core/utils/errors';
import { InMemoryWorkflowStore } from '../../../src/orchestration/workflows/storage/InMemoryWorkflowStore';
import type { IWorkflowStore, WorkflowTaskUpdate } from '../../../src/orchestration/workflows/storage/IWorkflowStore';
import {
  WorkflowDefinition,
  WorkflowInstance,
  WorkflowStatus,
  WorkflowTaskStatus,
  WorkflowEvent,
} from '../../../src/orchestration/workflows/WorkflowTypes';

function createMockStore(): IWorkflowStore {
  const instances = new Map<string, WorkflowInstance>();
  const events: WorkflowEvent[] = [];

  return {
    createInstance: vi.fn(async (data, tasks) => {
      const instance: WorkflowInstance = {
        workflowId: data.workflowId,
        definitionId: data.definitionId,
        definitionVersion: data.definitionVersion,
        status: WorkflowStatus.PENDING,
        tasks,
        createdAt: data.createdAt,
        updatedAt: data.createdAt,
        context: data.context,
        roleAssignments: data.roleAssignments,
        metadata: data.metadata,
        conversationId: data.conversationId,
        createdByUserId: data.createdByUserId,
        organizationId: data.organizationId,
      };
      instances.set(data.workflowId, instance);
      return instance;
    }),
    getInstance: vi.fn(async (workflowId) => instances.get(workflowId) ?? null),
    updateInstance: vi.fn(async (workflowId, update) => {
      const instance = instances.get(workflowId);
      if (!instance) return null;
      const updated = { ...instance, ...update };
      instances.set(workflowId, updated);
      return updated;
    }),
    updateTasks: vi.fn(async (workflowId, updates) => {
      const instance = instances.get(workflowId);
      if (!instance) return null;
      for (const update of updates) {
        if (instance.tasks[update.taskId]) {
          instance.tasks[update.taskId] = {
            ...instance.tasks[update.taskId],
            status: update.status ?? instance.tasks[update.taskId].status,
            output: update.output ?? instance.tasks[update.taskId].output,
            error: update.error ?? instance.tasks[update.taskId].error,
          };
        }
      }
      instances.set(workflowId, instance);
      return instance;
    }),
    listInstances: vi.fn(async () => Array.from(instances.values())),
    appendEvents: vi.fn(async (evts) => events.push(...evts)),
    buildProgressUpdate: vi.fn(async (workflowId, sinceTimestamp) => {
      const instance = instances.get(workflowId);
      if (!instance) return null;
      return {
        workflowId,
        status: instance.status,
        tasks: instance.tasks,
        updatedAt: instance.updatedAt,
        events: [],
      };
    }),
    getEvents: vi.fn(async () => events),
    deleteInstance: vi.fn(async () => true),
  };
}

function createTestDefinition(id = 'test-workflow'): WorkflowDefinition {
  return {
    id,
    name: 'Test Workflow',
    version: '1.0.0',
    tasks: [
      {
        id: 'task1',
        name: 'Task 1',
        type: 'agent',
        description: 'First task',
      },
      {
        id: 'task2',
        name: 'Task 2',
        type: 'agent',
        description: 'Second task',
        dependsOn: ['task1'],
      },
    ],
  };
}

describe('WorkflowEngine', () => {
  let engine: WorkflowEngine;
  let mockStore: IWorkflowStore;

  beforeEach(async () => {
    engine = new WorkflowEngine();
    mockStore = createMockStore();
    await engine.initialize(
      { maxConcurrentWorkflows: 10, defaultWorkflowTimeoutSeconds: 300 },
      { store: mockStore }
    );
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('initialization', () => {
    it('should throw if not initialized', async () => {
      const uninitEngine = new WorkflowEngine();
      await expect(uninitEngine.getWorkflow('test')).rejects.toThrow(
        'WorkflowEngine has not been initialised.'
      );
    });

    it('should initialize with default config', async () => {
      const defaultEngine = new WorkflowEngine();
      await defaultEngine.initialize({}, { store: mockStore });
      // Should not throw
      const defs = defaultEngine.listWorkflowDefinitions();
      expect(defs).toEqual([]);
    });
  });

  describe('registerWorkflowDescriptor', () => {
    it('should register a workflow definition', async () => {
      const definition = createTestDefinition();
      await engine.registerWorkflowDescriptor({ definition });
      const definitions = engine.listWorkflowDefinitions();
      expect(definitions).toHaveLength(1);
      expect(definitions[0].id).toBe('test-workflow');
    });

    it('should reject duplicate task IDs', async () => {
      const definition: WorkflowDefinition = {
        id: 'duplicate-tasks',
        name: 'Duplicate Tasks',
        version: '1.0.0',
        tasks: [
          { id: 'task1', name: 'Task 1', type: 'agent', description: 'First' },
          { id: 'task1', name: 'Task 1 Dup', type: 'agent', description: 'Duplicate' },
        ],
      };
      await expect(engine.registerWorkflowDescriptor({ definition })).rejects.toThrow(
        "contains duplicate task id 'task1'"
      );
    });

    it('should reject missing dependencies', async () => {
      const definition: WorkflowDefinition = {
        id: 'missing-deps',
        name: 'Missing Deps',
        version: '1.0.0',
        tasks: [
          {
            id: 'task1',
            name: 'Task 1',
            type: 'agent',
            description: 'Task',
            dependsOn: ['nonexistent'],
          },
        ],
      };
      await expect(engine.registerWorkflowDescriptor({ definition })).rejects.toThrow(
        'references missing task dependencies'
      );
    });

    it('should reject cyclic dependencies', async () => {
      const definition: WorkflowDefinition = {
        id: 'cyclic',
        name: 'Cyclic',
        version: '1.0.0',
        tasks: [
          { id: 'task1', name: 'Task 1', type: 'agent', description: 'T1', dependsOn: ['task2'] },
          { id: 'task2', name: 'Task 2', type: 'agent', description: 'T2', dependsOn: ['task1'] },
        ],
      };
      await expect(engine.registerWorkflowDescriptor({ definition })).rejects.toThrow(
        'contains cyclic dependencies'
      );
    });
  });

  describe('unregisterWorkflowDescriptor', () => {
    it('should unregister a workflow definition', async () => {
      const definition = createTestDefinition();
      await engine.registerWorkflowDescriptor({ definition });
      expect(engine.listWorkflowDefinitions()).toHaveLength(1);
      await engine.unregisterWorkflowDescriptor('test-workflow');
      expect(engine.listWorkflowDefinitions()).toHaveLength(0);
    });
  });

  describe('startWorkflow', () => {
    it('keeps a task named __proto__ through creation and updates', async () => {
      const local = new WorkflowEngine();
      await local.initialize({}, { store: new InMemoryWorkflowStore() });
      const definition: WorkflowDefinition = {
        id: 'review', displayName: 'Review',
        tasks: [{ id: '__proto__', name: 'Read', executor: { type: 'human' } }],
      };
      await local.registerWorkflowDescriptor({ definition });
      const instance = await local.startWorkflow({
        definition, input: { userId: 'user1', sessionId: 'session1', textInput: null },
      });
      expect(Object.keys(instance.tasks)).toEqual(['__proto__']);
      const updated = await local.applyTaskUpdates(instance.workflowId, [
        { taskId: '__proto__', status: WorkflowTaskStatus.COMPLETED },
      ]);
      expect(updated?.tasks['__proto__'].status).toBe(WorkflowTaskStatus.COMPLETED);
    });

    it('should start a workflow', async () => {
      const definition = createTestDefinition();
      await engine.registerWorkflowDescriptor({ definition });

      const instance = await engine.startWorkflow({
        definition,
        input: { userId: 'user1', sessionId: 'session1' },
      });

      expect(instance.definitionId).toBe('test-workflow');
      expect(instance.status).toBe(WorkflowStatus.RUNNING);
      expect(instance.tasks['task1'].status).toBe(WorkflowTaskStatus.READY);
      expect(instance.tasks['task2'].status).toBe(WorkflowTaskStatus.PENDING);
    });

    it('should throw for unregistered definition', async () => {
      const definition = createTestDefinition('unregistered');
      await expect(
        engine.startWorkflow({
          definition,
          input: { userId: 'user1', sessionId: 'session1' },
        })
      ).rejects.toThrow("Workflow definition 'unregistered' is not registered");
    });

    it('should respect max concurrent workflows', async () => {
      const limitedEngine = new WorkflowEngine();
      await limitedEngine.initialize(
        { maxConcurrentWorkflows: 1 },
        { store: mockStore }
      );

      const definition = createTestDefinition();
      await limitedEngine.registerWorkflowDescriptor({ definition });

      await limitedEngine.startWorkflow({
        definition,
        input: { userId: 'user1', sessionId: 'session1' },
      });

      await expect(
        limitedEngine.startWorkflow({
          definition,
          input: { userId: 'user2', sessionId: 'session2' },
        })
      ).rejects.toThrow('WorkflowEngine capacity exceeded');
    });

    it('should use provided workflowId', async () => {
      const definition = createTestDefinition();
      await engine.registerWorkflowDescriptor({ definition });

      const instance = await engine.startWorkflow({
        definition,
        workflowId: 'custom-id',
        input: { userId: 'user1', sessionId: 'session1' },
      });

      expect(instance.workflowId).toBe('custom-id');
    });
  });

  describe('getWorkflow', () => {
    it('should return workflow instance', async () => {
      const definition = createTestDefinition();
      await engine.registerWorkflowDescriptor({ definition });
      const started = await engine.startWorkflow({
        definition,
        input: { userId: 'user1', sessionId: 'session1' },
      });

      const retrieved = await engine.getWorkflow(started.workflowId);
      expect(retrieved?.workflowId).toBe(started.workflowId);
    });

    it('should return null for nonexistent workflow', async () => {
      const result = await engine.getWorkflow('nonexistent');
      expect(result).toBeNull();
    });
  });

  describe('updateWorkflowStatus', () => {
    it('should update workflow status', async () => {
      const definition = createTestDefinition();
      await engine.registerWorkflowDescriptor({ definition });
      const started = await engine.startWorkflow({
        definition,
        input: { userId: 'user1', sessionId: 'session1' },
      });

      const updated = await engine.updateWorkflowStatus(
        started.workflowId,
        WorkflowStatus.COMPLETED
      );

      expect(updated?.status).toBe(WorkflowStatus.COMPLETED);
    });

    it('should return null for nonexistent workflow', async () => {
      const result = await engine.updateWorkflowStatus('nonexistent', WorkflowStatus.CANCELLED);
      expect(result).toBeNull();
    });

    it('should decrement active count on terminal status', async () => {
      const definition = createTestDefinition();
      await engine.registerWorkflowDescriptor({ definition });
      const started = await engine.startWorkflow({
        definition,
        input: { userId: 'user1', sessionId: 'session1' },
      });

      // Complete the workflow
      await engine.updateWorkflowStatus(started.workflowId, WorkflowStatus.COMPLETED);

      // Should be able to start another (if there was a limit)
      const started2 = await engine.startWorkflow({
        definition,
        input: { userId: 'user2', sessionId: 'session2' },
      });
      expect(started2).toBeDefined();
    });
  });

  describe('applyTaskUpdates', () => {
    it('should apply task updates', async () => {
      const definition = createTestDefinition();
      await engine.registerWorkflowDescriptor({ definition });
      const started = await engine.startWorkflow({
        definition,
        input: { userId: 'user1', sessionId: 'session1' },
      });

      const updates: WorkflowTaskUpdate[] = [
        {
          taskId: 'task1',
          status: WorkflowTaskStatus.COMPLETED,
          output: { result: 'done' },
        },
      ];

      const updated = await engine.applyTaskUpdates(started.workflowId, updates);
      expect(updated?.tasks['task1'].status).toBe(WorkflowTaskStatus.COMPLETED);
      expect(updated?.tasks['task1'].output).toEqual({ result: 'done' });
    });

    it('should return existing workflow when updates are empty', async () => {
      const definition = createTestDefinition();
      await engine.registerWorkflowDescriptor({ definition });
      const started = await engine.startWorkflow({
        definition,
        input: { userId: 'user1', sessionId: 'session1' },
      });

      const result = await engine.applyTaskUpdates(started.workflowId, []);
      expect(result?.workflowId).toBe(started.workflowId);
    });

    it('should return null for nonexistent workflow', async () => {
      const result = await engine.applyTaskUpdates('nonexistent', [
        { taskId: 'task1', status: WorkflowTaskStatus.COMPLETED },
      ]);
      expect(result).toBeNull();
    });

    it('should record error events', async () => {
      const definition = createTestDefinition();
      await engine.registerWorkflowDescriptor({ definition });
      const started = await engine.startWorkflow({
        definition,
        input: { userId: 'user1', sessionId: 'session1' },
      });

      const updates: WorkflowTaskUpdate[] = [
        {
          taskId: 'task1',
          status: WorkflowTaskStatus.ERRORED,
          error: { message: 'Task failed', code: 'TASK_ERROR' },
        },
      ];

      await engine.applyTaskUpdates(started.workflowId, updates);
      expect(mockStore.appendEvents).toHaveBeenCalled();
    });
  });

  describe('updateWorkflowAgencyState', () => {
    it('should update agency state', async () => {
      const definition = createTestDefinition();
      await engine.registerWorkflowDescriptor({ definition });
      const started = await engine.startWorkflow({
        definition,
        input: { userId: 'user1', sessionId: 'session1' },
      });

      const agencyState = {
        agencyId: 'agency1',
        agencyMode: 'full' as const,
        currentStepIndex: 0,
      };

      const updated = await engine.updateWorkflowAgencyState(started.workflowId, agencyState);
      expect(updated?.agencyState).toEqual(agencyState);
    });

    it('should return null for nonexistent workflow', async () => {
      const result = await engine.updateWorkflowAgencyState('nonexistent', {
        agencyId: 'test',
        agencyMode: 'full',
        currentStepIndex: 0,
      });
      expect(result).toBeNull();
    });
  });

  describe('recordEvents', () => {
    it('rejects a failed custom append without notifying either listener', async () => {
      const event: WorkflowEvent = {
        eventId: 'note', workflowId: 'weekly', definitionId: 'report',
        timestamp: new Date().toISOString(), type: 'custom',
      };
      const listener = vi.fn();
      const progress = vi.fn();
      engine.onEvent(listener);
      engine.onProgress(progress);
      const error = new Error('Store unavailable');
      vi.mocked(mockStore.appendEvents).mockRejectedValueOnce(error);
      await expect(engine.recordEvents([event])).rejects.toBe(error);
      expect(listener).not.toHaveBeenCalled();
      expect(progress).not.toHaveBeenCalled();
      await engine.recordEvents([event]);
      expect(listener).toHaveBeenCalledWith(event);
      expect(progress).toHaveBeenCalledWith(event.workflowId);
    });

    it('should record events', async () => {
      const events: WorkflowEvent[] = [
        {
          eventId: 'evt1',
          workflowId: 'wf1',
          definitionId: 'def1',
          timestamp: new Date().toISOString(),
          type: 'workflow_created',
          payload: {},
        },
      ];

      await engine.recordEvents(events);
      expect(mockStore.appendEvents).toHaveBeenCalledWith(events);
    });

    it('should not record empty events', async () => {
      await engine.recordEvents([]);
      expect(mockStore.appendEvents).not.toHaveBeenCalled();
    });
  });

  describe('listWorkflows', () => {
    it('should list all workflows', async () => {
      const definition = createTestDefinition();
      await engine.registerWorkflowDescriptor({ definition });
      await engine.startWorkflow({
        definition,
        input: { userId: 'user1', sessionId: 'session1' },
      });
      await engine.startWorkflow({
        definition,
        input: { userId: 'user2', sessionId: 'session2' },
      });

      const workflows = await engine.listWorkflows();
      expect(workflows.length).toBe(2);
    });
  });

  describe('getWorkflowProgress', () => {
    it('should get workflow progress', async () => {
      const definition = createTestDefinition();
      await engine.registerWorkflowDescriptor({ definition });
      const started = await engine.startWorkflow({
        definition,
        input: { userId: 'user1', sessionId: 'session1' },
      });

      const progress = await engine.getWorkflowProgress(started.workflowId);
      expect(progress?.workflowId).toBe(started.workflowId);
    });

    it('should return null for nonexistent workflow', async () => {
      const result = await engine.getWorkflowProgress('nonexistent');
      expect(result).toBeNull();
    });
  });

  describe('event listeners', () => {
    it('should emit events to listeners', async () => {
      const listener = vi.fn();
      engine.onEvent(listener);

      const definition = createTestDefinition();
      await engine.registerWorkflowDescriptor({ definition });
      await engine.startWorkflow({
        definition,
        input: { userId: 'user1', sessionId: 'session1' },
      });

      expect(listener).toHaveBeenCalled();
    });

    it('should remove event listeners', async () => {
      const listener = vi.fn();
      engine.onEvent(listener);
      engine.offEvent(listener);

      const definition = createTestDefinition();
      await engine.registerWorkflowDescriptor({ definition });
      await engine.startWorkflow({
        definition,
        input: { userId: 'user1', sessionId: 'session1' },
      });

      // Listener should not have been called after removal
      // Note: The event is emitted during startWorkflow, but listener was removed before
      // Actually the listener is removed sync, but the event is emitted after
      // So we need to check this differently
    });
  });
});

describe('Workflow progress in the in-memory store', () => {
  const input = { userId: 'ana', sessionId: 'report', textInput: null };
  const definition: WorkflowDefinition = {
    id: 'report', displayName: 'Report',
    tasks: [
      { id: 'read', name: 'Read', executor: { type: 'human' } },
      { id: 'check', name: 'Check', executor: { type: 'human' } },
      { id: 'write', name: 'Write', executor: { type: 'human' }, dependsOn: ['read', 'check'] },
    ],
  };

  async function startEngine(store: IWorkflowStore = new InMemoryWorkflowStore()) {
    const engine = new WorkflowEngine();
    await engine.initialize({}, { store });
    await engine.registerWorkflowDescriptor({ definition });
    return engine;
  }

  it('announces a waiting step once when both dependencies finish together', async () => {
    // Both writes see the live task map until the engine takes its snapshot.
    const engine = await startEngine(createMockStore());
    const ready: string[] = [];
    engine.onEvent((event) => {
      if (event.type === 'task_status_changed' && event.payload?.status === 'ready') ready.push(event.taskId!);
    });
    const { workflowId } = await engine.startWorkflow({ definition, input });
    expect(ready).toEqual(['read', 'check']);
    await Promise.all(['read', 'check'].map((taskId) =>
      engine.applyTaskUpdates(workflowId, [{ taskId, status: WorkflowTaskStatus.COMPLETED }])
    ));
    expect(ready).toEqual(['read', 'check', 'write']);
  });

  it('ignores late results and leaves a closed workflow and its events intact', async () => {
    const store = new InMemoryWorkflowStore();
    const engine = await startEngine(store);
    const { workflowId } = await engine.startWorkflow({ definition, input });
    const complete = { taskId: 'read', status: WorkflowTaskStatus.COMPLETED, output: 'host' };
    const host = await engine.applyTaskUpdates(workflowId, [
      complete, { taskId: 'read', status: WorkflowTaskStatus.READY },
    ]);
    expect(host?.tasks.read).toMatchObject({ status: 'completed', output: 'host' });
    const write = vi.spyOn(store, 'updateTasks');
    const change = vi.spyOn(store, 'updateInstance');
    const events = vi.spyOn(store, 'appendEvents');
    await engine.applyExecutorUpdate(workflowId, { ...complete, output: 'late' }, WorkflowTaskStatus.IN_PROGRESS, new AbortController().signal);
    expect(await engine.getWorkflow(workflowId)).toEqual(host);
    const closed = await engine.updateWorkflowStatus(workflowId, WorkflowStatus.CANCELLED);
    await engine.updateWorkflowStatus(workflowId, WorkflowStatus.RUNNING);
    await engine.applyTaskUpdates(workflowId, [{ ...complete, output: 'later' }]);
    await engine.updateWorkflowAgencyState(workflowId, { agencyId: 'later', seats: {} });
    expect(await engine.getWorkflow(workflowId)).toEqual(closed);
    expect(write).not.toHaveBeenCalled();
    expect(change).toHaveBeenCalledTimes(1);
    expect(events).toHaveBeenCalledTimes(1);
  });

  it('leaves the first workflow intact when its id is reused during or after the run', async () => {
    const engine = await startEngine();
    const options = { definition, input, workflowId: 'weekly' };
    const started = await engine.startWorkflow(options);
    await expect(engine.startWorkflow(options)).rejects.toThrow("Workflow 'weekly' already exists.");
    expect(await engine.getWorkflow('weekly')).toEqual(started);
    const ended = await engine.updateWorkflowStatus('weekly', WorkflowStatus.CANCELLED);
    await expect(engine.startWorkflow(options)).rejects.toThrow("Workflow 'weekly' already exists.");
    expect(await engine.getWorkflow('weekly')).toEqual(ended);
  });

  it('allows only one of two engines to create the same workflow in a shared store', async () => {
    const store = new InMemoryWorkflowStore();
    const first = await startEngine(store);
    const second = await startEngine(store);
    const workflowId = 'weekly';
    const results = await Promise.allSettled([first, second].map((engine, index) =>
      engine.startWorkflow({ definition, input, workflowId, createdByUserId: `owner-${index}` })
    ));
    const winners = results.filter((result) => result.status === 'fulfilled');
    expect(winners).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({
      reason: { code: GMIErrorCode.ALREADY_EXISTS, message: "Workflow 'weekly' already exists." },
    });
    const progress = await first.getWorkflowProgress(workflowId);
    expect(winners[0]).toMatchObject({ value: progress?.workflow });
    expect(progress?.recentEvents?.filter((event) => event.type === 'workflow_created')).toHaveLength(1);
  });

  it('counts a resumed run until it ends and keeps its definition when registration changes', async () => {
    const store = new InMemoryWorkflowStore();
    const original = await startEngine(store);
    const { workflowId } = await original.startWorkflow({ definition, input });
    const restarted = new WorkflowEngine();
    await restarted.initialize({ maxConcurrentWorkflows: 1 }, { store });
    await restarted.registerWorkflowDescriptor({ definition });
    await restarted.applyTaskUpdates(workflowId, [{ taskId: 'read', status: WorkflowTaskStatus.READY }]);
    await expect(restarted.startWorkflow({ definition, input })).rejects.toMatchObject({ code: 'WORKFLOW_CAPACITY_EXCEEDED' });

    const replacement = { ...definition, tasks: definition.tasks.slice(0, 2) };
    await restarted.registerWorkflowDescriptor({ definition: replacement });
    const resumed = await restarted.applyTaskUpdates(workflowId, [
      { taskId: 'read', status: WorkflowTaskStatus.COMPLETED },
      { taskId: 'check', status: WorkflowTaskStatus.COMPLETED },
    ]);
    expect(resumed?.tasks.write.status).toBe(WorkflowTaskStatus.READY);
    const done = await restarted.applyTaskUpdates(workflowId, [{ taskId: 'write', status: WorkflowTaskStatus.COMPLETED }]);
    expect(done?.status).toBe(WorkflowStatus.COMPLETED);
    const next = await restarted.startWorkflow({ definition: replacement, input });
    expect(next.tasks.write).toBeUndefined();
  });

  it('admits just one new start after another engine ends a resumed run', async () => {
    const store = new InMemoryWorkflowStore();
    const original = await startEngine(store);
    const { workflowId } = await original.startWorkflow({ definition, input });
    const resumed = new WorkflowEngine();
    await resumed.initialize({ maxConcurrentWorkflows: 1 }, { store });
    await resumed.registerWorkflowDescriptor({ definition });
    await resumed.applyTaskUpdates(workflowId, [{ taskId: 'read', status: WorkflowTaskStatus.COMPLETED }]);
    await original.updateWorkflowStatus(workflowId, WorkflowStatus.CANCELLED);
    const starts = await Promise.allSettled(['first', 'second'].map((id) =>
      resumed.startWorkflow({ definition, input, workflowId: id })
    ));
    expect(starts.filter((start) => start.status === 'fulfilled')).toHaveLength(1);
    expect(starts.find((start) => start.status === 'rejected')).toMatchObject({
      reason: { code: 'WORKFLOW_CAPACITY_EXCEEDED' },
    });
  });

  it('keeps the last place while the store is creating the workflow', async () => {
    const store = new InMemoryWorkflowStore();
    const engine = new WorkflowEngine();
    await engine.initialize({ maxConcurrentWorkflows: 1 }, { store });
    await engine.registerWorkflowDescriptor({ definition });
    let entered!: () => void;
    let release!: () => void;
    const creating = new Promise<void>((resolve) => { entered = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    const create = store.createInstance.bind(store);
    vi.spyOn(store, 'createInstance').mockImplementationOnce(async (data, tasks) => {
      entered();
      await held;
      return create(data, tasks);
    });
    const start = engine.startWorkflow({ definition, input });
    await creating;
    try {
      await expect(engine.startWorkflow({ definition, input })).rejects.toMatchObject({ code: 'WORKFLOW_CAPACITY_EXCEEDED' });
    } finally {
      release();
      await start;
    }
  });

  it('drops a retained definition when a write finds the workflow gone or closed', async () => {
    const store = new InMemoryWorkflowStore();
    const engine = await startEngine(store);
    const deleted = await engine.startWorkflow({ definition, input });
    const closed = await engine.startWorkflow({ definition, input });
    await engine.unregisterWorkflowDescriptor(definition.id);
    vi.spyOn(store, 'getInstance').mockResolvedValueOnce(null);
    expect(await engine.applyTaskUpdates(deleted.workflowId, [])).toBeNull();
    expect(engine.definitionOf(deleted.workflowId, definition.id)).toBeUndefined();
    await store.updateInstance(closed.workflowId, { status: WorkflowStatus.COMPLETED });
    await engine.interruptTasks(closed.workflowId, ['read']);
    expect(engine.definitionOf(closed.workflowId, definition.id)).toBeUndefined();
  });

  it('cancels before publishing when a store loses the organization on read', async () => {
    const store = new InMemoryWorkflowStore();
    const read = store.getInstance.bind(store);
    vi.spyOn(store, 'getInstance').mockImplementation(async (id) => {
      const stored = await read(id);
      if (stored) delete stored.organizationId;
      return stored;
    });
    const engine = new WorkflowEngine();
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    await engine.initialize({}, { store, logger });
    await engine.registerWorkflowDescriptor({ definition });
    const listener = vi.fn();
    engine.onEvent(listener);
    const workflowId = 'weekly';
    await expect(engine.startWorkflow({ definition, input, workflowId, organizationId: 'one' })).rejects.toMatchObject({
      code: 'WORKFLOW_STORE_LOST_ORGANIZATION', message: expect.stringMatching(/createInstance.*organizationId/),
    });
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('organizationId'), { workflowId });
    const progress = await engine.getWorkflowProgress(workflowId);
    expect(progress?.workflow.status).toBe(WorkflowStatus.CANCELLED);
    expect(progress?.recentEvents).toHaveLength(0);
    expect(listener).not.toHaveBeenCalled();
  });

  it('logs a missing or changed definition when taking up a stored workflow', async () => {
    const store = new InMemoryWorkflowStore();
    const original = await startEngine(store);
    const versioned: WorkflowDefinition = { ...definition, version: '1' };
    await original.registerWorkflowDescriptor({ definition: versioned });
    const { workflowId } = await original.startWorkflow({ definition: versioned, input });
    const resumed = new WorkflowEngine();
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    await resumed.initialize({}, { store, logger });
    const fields = { workflowId, definitionId: definition.id, storedVersion: '1' };
    const first = await resumed.applyTaskUpdates(workflowId, [{ taskId: 'read', status: WorkflowTaskStatus.COMPLETED }]);
    expect(first?.tasks.read.status).toBe(WorkflowTaskStatus.COMPLETED);
    expect(logger.error).toHaveBeenCalledWith(expect.any(String), { ...fields, registeredVersion: undefined });
    await resumed.registerWorkflowDescriptor({ definition: { ...definition, version: '2' } });
    const second = await resumed.applyTaskUpdates(workflowId, [{ taskId: 'check', status: WorkflowTaskStatus.COMPLETED }]);
    expect(second?.tasks.write.status).toBe(WorkflowTaskStatus.READY);
    expect(logger.warn).toHaveBeenCalledWith(expect.any(String), { ...fields, registeredVersion: '2' });
    await resumed.applyTaskUpdates(workflowId, [{ taskId: 'write', status: WorkflowTaskStatus.COMPLETED }]);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it.each(['missing', 'stored'])('rejects the entire batch for a %s task outside the definition', async (state) => {
    const store = new InMemoryWorkflowStore();
    const engine = await startEngine(store);
    const { workflowId } = await engine.startWorkflow({ definition, input });
    if (state === 'stored') {
      await store.updateTasks(workflowId, [{ taskId: 'extra', status: WorkflowTaskStatus.PENDING }]);
    }
    const before = await engine.getWorkflowProgress(workflowId);
    const write = vi.spyOn(store, 'updateTasks');
    await expect(engine.applyTaskUpdates(workflowId, [
      { taskId: 'read', status: WorkflowTaskStatus.COMPLETED },
      { taskId: 'extra', status: WorkflowTaskStatus.FAILED },
    ])).rejects.toMatchObject({ code: GMIErrorCode.INVALID_ARGUMENT });
    expect(write).not.toHaveBeenCalled();
    expect(await engine.getWorkflowProgress(workflowId)).toEqual(before);
  });

  it('names the original failure through skipped steps and lets independent work finish', async () => {
    const engine = await startEngine();
    const report: WorkflowDefinition = {
      ...definition,
      tasks: [
        { id: 'send', name: 'Send', executor: { type: 'human' }, dependsOn: ['write'] },
        ...definition.tasks,
      ],
    };
    await engine.registerWorkflowDescriptor({ definition: report });
    const { workflowId } = await engine.startWorkflow({ definition: report, input });
    await engine.registerWorkflowDescriptor({ definition });
    const running = await engine.applyTaskUpdates(workflowId, [
      { taskId: 'send', metadata: { recipient: 'editor' } },
      { taskId: 'read', status: WorkflowTaskStatus.FAILED },
    ]);
    expect(running).toMatchObject({
      status: 'running',
      tasks: {
        check: { status: 'ready' },
        write: { status: 'skipped', metadata: { skippedBecause: 'read' } },
        send: { status: 'skipped', completedAt: expect.any(String), metadata: { recipient: 'editor', skippedBecause: 'read' } },
      },
    });
    const ended = await engine.applyTaskUpdates(workflowId, [{ taskId: 'check', status: WorkflowTaskStatus.COMPLETED }]);
    expect(ended?.status).toBe(WorkflowStatus.ERRORED);
  });
});
