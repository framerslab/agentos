import { EventEmitter } from 'node:events';
import { v4 as uuidv4 } from 'uuid';

import type { ILogger } from '../../core/logging/ILogger';
import { sinkCall } from '../../core/logging/forward';
import { createLogger } from '../../core/logging/loggerFactory';
import { GMIError, GMIErrorCode } from '../../core/utils/errors';
import { ownValue, setOwn } from '../../core/utils/propertyPath';
import {
  WorkflowDefinition,
  WorkflowDescriptorPayload,
  WorkflowEvent,
  WorkflowInstance,
  WorkflowProgressUpdate,
  WorkflowStatus,
  WorkflowTaskDefinition,
  WorkflowTaskInstance,
  WorkflowTaskStatus,
} from './WorkflowTypes';
import type {
  IWorkflowStore,
  WorkflowQueryOptions,
  WorkflowTaskUpdate,
} from './storage/IWorkflowStore';
import type {
  IWorkflowEngine,
  StartWorkflowOptions,
  WorkflowEngineConfig,
  WorkflowEngineDependencies,
  WorkflowEngineEventListener,
} from './IWorkflowEngine';

interface RegisteredWorkflow {
  definition: WorkflowDefinition;
  metadata?: Record<string, unknown>;
}

/** Returns whether a workflow has ended. */
export function isTerminal(status: unknown): boolean {
  return status === WorkflowStatus.COMPLETED || status === WorkflowStatus.CANCELLED || status === WorkflowStatus.ERRORED;
}

function taskStatusEvent(instance: WorkflowInstance, update: WorkflowTaskUpdate, timestamp: string): WorkflowEvent {
  return {
    eventId: uuidv4(),
    workflowId: instance.workflowId,
    definitionId: instance.definitionId,
    taskId: update.taskId,
    timestamp,
    type: 'task_status_changed',
    payload: { status: update.status, assignedExecutorId: update.assignedExecutorId },
  };
}

/**
 * A claim and a result each carry their own time, so a repeated write is told from another caller's. Only the call
 * itself makes its running step ready.
 */
function isSavedWrite(task: WorkflowTaskInstance, update: WorkflowTaskUpdate): boolean {
  if (task.status !== update.status) return false;
  if (update.status === WorkflowTaskStatus.READY) return true;
  return update.completedAt !== undefined
    ? task.completedAt === update.completedAt
    : update.startedAt !== undefined && task.startedAt === update.startedAt;
}

function cloneInstance(instance: WorkflowInstance): WorkflowInstance {
  return JSON.parse(JSON.stringify(instance));
}

function buildInitialTasks(definition: WorkflowDefinition): Record<string, WorkflowTaskInstance> {
  const dependencyMap = new Map<string, Set<string>>();
  for (const task of definition.tasks) {
    dependencyMap.set(task.id, new Set(task.dependsOn ?? []));
  }

  const result: Record<string, WorkflowTaskInstance> = {};
  for (const task of definition.tasks) {
    const dependencies = dependencyMap.get(task.id);
    const initialStatus: WorkflowTaskStatus =
      !dependencies || dependencies.size === 0 ? WorkflowTaskStatus.READY : WorkflowTaskStatus.PENDING;
    setOwn(result, task.id, {
      definitionId: task.id,
      status: initialStatus,
      metadata: {},
    });
  }
  return result;
}

function validateWorkflowDefinition(definition: WorkflowDefinition): void {
  const taskIds = new Set<string>();
  for (const task of definition.tasks) {
    if (taskIds.has(task.id)) {
      throw new Error(
        `Workflow definition '${definition.id}' contains duplicate task id '${task.id}'.`,
      );
    }
    taskIds.add(task.id);
  }

  const missingDeps: Array<{ taskId: string; dependencyId: string }> = [];
  for (const task of definition.tasks) {
    for (const dependency of task.dependsOn ?? []) {
      if (!taskIds.has(dependency)) {
        missingDeps.push({ taskId: task.id, dependencyId: dependency });
      }
    }
  }
  if (missingDeps.length > 0) {
    const formatted = missingDeps
      .map(({ taskId, dependencyId }) => `'${taskId}' -> '${dependencyId}'`)
      .join(', ');
    throw new Error(
      `Workflow definition '${definition.id}' references missing task dependencies: ${formatted}`,
    );
  }

  if (hasCycles(definition.tasks)) {
    throw new Error(`Workflow definition '${definition.id}' contains cyclic dependencies.`);
  }
}

function hasCycles(tasks: WorkflowTaskDefinition[]): boolean {
  const graph = new Map<string, string[]>(tasks.map((task) => [task.id, task.dependsOn ?? []]));
  const visiting = new Set<string>();
  const visited = new Set<string>();

  const visit = (node: string): boolean => {
    if (visiting.has(node)) {
      return true;
    }
    if (visited.has(node)) {
      return false;
    }
    visiting.add(node);
    for (const dep of graph.get(node) ?? []) {
      if (visit(dep)) {
        return true;
      }
    }
    visiting.delete(node);
    visited.add(node);
    return false;
  };

  for (const node of graph.keys()) {
    if (visit(node)) {
      return true;
    }
  }
  return false;
}

export class WorkflowEngine implements IWorkflowEngine {
  private initialized = false;
  private config: Required<WorkflowEngineConfig> = {
    maxConcurrentWorkflows: Number.POSITIVE_INFINITY,
    defaultWorkflowTimeoutSeconds: 0,
  };
  private store!: IWorkflowStore;
  private readonly definitions = new Map<string, RegisteredWorkflow>();
  private readonly emitter = new EventEmitter();
  private logger: ILogger = createLogger('WorkflowEngine');
  private readonly active = new Map<string, WorkflowDefinition>();
  private readonly writes = new Map<string, Promise<unknown>>();

  public async initialize(
    config: WorkflowEngineConfig,
    deps: WorkflowEngineDependencies,
  ): Promise<void> {
    this.config = {
      maxConcurrentWorkflows:
        config.maxConcurrentWorkflows ?? Number.POSITIVE_INFINITY,
      defaultWorkflowTimeoutSeconds: config.defaultWorkflowTimeoutSeconds ?? 0,
    };

    this.store = deps.store;
    this.logger = deps.logger ?? createLogger('WorkflowEngine');
    this.initialized = true;
    this.logger.info('Workflow engine initialised', {
      maxConcurrentWorkflows: this.config.maxConcurrentWorkflows,
    });
  }

  public async registerWorkflowDescriptor(descriptor: WorkflowDescriptorPayload): Promise<void> {
    this.ensureInitialized();
    const { definition, metadata } = descriptor;
    validateWorkflowDefinition(definition);
    this.definitions.set(definition.id, { definition, metadata });
    this.logger.debug?.('Registered workflow definition', { definitionId: definition.id });
  }

  public async unregisterWorkflowDescriptor(workflowDefinitionId: string): Promise<void> {
    this.ensureInitialized();
    this.definitions.delete(workflowDefinitionId);
    this.logger.debug?.('Unregistered workflow definition', { workflowDefinitionId });
  }

  public listWorkflowDefinitions(): WorkflowDefinition[] {
    this.ensureInitialized();
    return Array.from(this.definitions.values()).map(({ definition }) => ({ ...definition }));
  }

  /** Returns the definition this run started with, or the registered definition for an inactive run. */
  public definitionOf(workflowId: string, definitionId: string): WorkflowDefinition | undefined {
    return this.active.get(workflowId) ?? this.definitions.get(definitionId)?.definition;
  }

  /** Check the registered version before validating the stored task IDs against it. */
  private definitionForResume(instance: WorkflowInstance): WorkflowDefinition | undefined {
    const { workflowId, definitionId, definitionVersion: storedVersion } = instance;
    const retained = this.active.get(workflowId);
    if (retained) return retained;
    const definition = this.definitions.get(definitionId)?.definition;
    const registeredVersion = definition?.version;
    const fields = { workflowId, definitionId, storedVersion, registeredVersion };
    if (!definition) {
      sinkCall(() => this.logger.error('No definition registered for resumed workflow', fields));
    } else if (storedVersion && registeredVersion && storedVersion !== registeredVersion) {
      sinkCall(() => this.logger.warn('Resumed workflow has a different definition version', fields));
    }
    return definition;
  }

  /** A resumed run can stay running without a workflow status change. */
  private retainDefinition(instance: WorkflowInstance): void {
    const definition = this.definitionForResume(instance);
    if (definition) this.active.set(instance.workflowId, definition);
  }

  /** Another engine may have finished or removed the workflow. */
  private async readForWrite(workflowId: string, checkingCapacity = false) {
    const current = await this.getWorkflow(workflowId);
    if (!current || isTerminal(current.status)) {
      if (!checkingCapacity || !this.writes.has(workflowId)) this.active.delete(workflowId);
      return { current, closed: true } as const;
    }
    return { current, closed: false } as const;
  }

  /** Serializes changes to the same workflow, including the steps each change makes ready. */
  private async serialize<T>(workflowId: string, write: (events: WorkflowEvent[]) => Promise<T>): Promise<T> {
    const previous = this.writes.get(workflowId) ?? Promise.resolve();
    /** Publish the steps and the status they led to as one change. */
    const run = async (): Promise<T> => {
      const events: WorkflowEvent[] = [];
      try {
        return await write(events);
      } catch (error) {
        // A later seat or status write can fail after the store accepted a task change.
        if (events.some((event) => event.type === 'task_status_changed')) {
          const { current, closed } = await this.readForWrite(workflowId);
          if (!closed) await this.recover(current, events);
        }
        throw error;
      } finally {
        if (events.length) await this.publishEvents(events);
      }
    };
    const next = previous.then(run, run);
    this.writes.set(workflowId, next);
    try {
      return await next;
    } finally {
      if (this.writes.get(workflowId) === next) this.writes.delete(workflowId);
    }
  }

  public async startWorkflow(options: StartWorkflowOptions): Promise<WorkflowInstance> {
    this.ensureInitialized();
    const workflowId = options.workflowId ?? uuidv4();
    return this.serialize(workflowId, async () => {
      if ((await this.readForWrite(workflowId)).current) {
        throw new GMIError(`Workflow '${workflowId}' already exists.`, GMIErrorCode.ALREADY_EXISTS);
      }
      if (this.active.size >= this.config.maxConcurrentWorkflows) {
        // A start can hold a place before its instance exists in the store.
        const idle = [...this.active.keys()].filter((id) => !this.writes.has(id));
        await Promise.all(idle.map((id) => this.readForWrite(id, true)));
      }
      if (this.active.size >= this.config.maxConcurrentWorkflows) {
        throw new GMIError('WorkflowEngine capacity exceeded.', 'WORKFLOW_CAPACITY_EXCEEDED');
      }
      const registered = this.definitions.get(options.definition.id);
      if (!registered) {
        throw new Error(`Workflow definition '${options.definition.id}' is not registered.`);
      }
      this.active.set(workflowId, registered.definition);
      try {
        const events: WorkflowEvent[] = [];
        const started = await this.createWorkflow(workflowId, registered.definition, options, events);
        await this.publishEvents(events);
        return started;
      } catch (error) {
        this.active.delete(workflowId);
        throw error;
      }
    });
  }

  private async createWorkflow(
    workflowId: string,
    definition: WorkflowDefinition,
    options: StartWorkflowOptions,
    events: WorkflowEvent[],
  ): Promise<WorkflowInstance> {
    const nowIso = new Date().toISOString();
    const conversationId =
      options.conversationId ?? options.input.conversationId ?? options.input.sessionId;
    const createdByUserId = options.createdByUserId ?? options.input.userId;
    const organization = options.organizationId ?? options.input.organizationId;
    const organizationId = typeof organization === 'string' ? organization.trim() || undefined : undefined;
    const tasks = buildInitialTasks(definition);

    const instance = await this.store.createInstance(
      {
        workflowId,
        definitionId: definition.id,
        definitionVersion: definition.version,
        createdAt: nowIso,
        createdByUserId,
        organizationId,
        conversationId,
        context: options.context,
        roleAssignments: options.roleAssignments,
        metadata: options.metadata,
      },
      tasks,
    );

    const runningInstance =
      (await this.store.updateInstance(workflowId, {
        status: WorkflowStatus.RUNNING,
        updatedAt: nowIso,
      })) ?? instance;

    if (organizationId && (await this.store.getInstance(workflowId))?.organizationId !== organizationId) {
      const message = 'IWorkflowStore.createInstance must preserve organizationId on every read.';
      try {
        await this.store.updateInstance(workflowId, { status: WorkflowStatus.CANCELLED, updatedAt: nowIso });
      } catch {
        sinkCall(() => this.logger.error('Could not cancel workflow after losing organizationId', { workflowId }));
      }
      sinkCall(() => this.logger.error(message, { workflowId }));
      throw new GMIError(message, 'WORKFLOW_STORE_LOST_ORGANIZATION');
    }

    const createdEvent: WorkflowEvent = {
      eventId: uuidv4(),
      workflowId: runningInstance.workflowId,
      definitionId: runningInstance.definitionId,
      timestamp: nowIso,
      type: 'workflow_created',
      payload: {
        conversationId,
        createdByUserId,
        input: {
          userId: options.input.userId,
          sessionId: options.input.sessionId,
          selectedPersonaId: options.input.selectedPersonaId,
        },
      },
    };

    const started = cloneInstance(runningInstance);
    events.push(createdEvent);
    for (const [taskId, task] of Object.entries(started.tasks)) {
      if (task.status === WorkflowTaskStatus.READY) {
        events.push(taskStatusEvent(started, { taskId, status: task.status }, nowIso));
      }
    }
    this.logger.info('Workflow started', { workflowId });
    if (!definition.tasks.length) {
      const completed = await this.writeStatus(workflowId, WorkflowStatus.COMPLETED, events);
      if (!completed) throw new Error(`Workflow '${workflowId}' was not found.`);
      return completed;
    }
    return started;
  }

  public async getWorkflow(workflowId: string): Promise<WorkflowInstance | null> {
    this.ensureInitialized();
    const instance = await this.store.getInstance(workflowId);
    return instance ? cloneInstance(instance) : null;
  }

  public async updateWorkflowStatus(
    workflowId: string,
    status: WorkflowStatus,
  ): Promise<WorkflowInstance | null> {
    this.ensureInitialized();
    return this.serialize(workflowId, async (events) => {
      const { current, closed } = await this.readForWrite(workflowId);
      if (closed) return current;
      return this.writeStatus(workflowId, status, events);
    });
  }

  private async writeStatus(workflowId: string, status: WorkflowStatus, events: WorkflowEvent[]): Promise<WorkflowInstance | null> {
    const nowIso = new Date().toISOString();
    const updated = await this.store.updateInstance(workflowId, {
      status,
      updatedAt: nowIso,
    });
    if (!updated) {
      return null;
    }

    if (isTerminal(status)) {
      this.active.delete(workflowId);
    } else {
      this.retainDefinition(updated);
    }

    const event: WorkflowEvent = {
      eventId: uuidv4(),
      workflowId,
      definitionId: updated.definitionId,
      timestamp: nowIso,
      type: 'workflow_status_changed',
      payload: { status },
    };
    events.push(event);
    this.logger.debug?.('Workflow status updated', { workflowId, status });
    return cloneInstance(updated);
  }

  public async applyTaskUpdates(
    workflowId: string,
    updates: WorkflowTaskUpdate[],
  ): Promise<WorkflowInstance | null> {
    this.ensureInitialized();
    return this.serialize(workflowId, async (events) => {
      const { current, closed } = await this.readForWrite(workflowId);
      if (closed) return current;
      const definition = this.definitionForResume(current);
      const taskIds = definition && new Set(definition.tasks.map((task) => task.id));
      // A host can send several changes to one task in the same batch.
      const accepted: WorkflowTaskUpdate[] = [];
      for (const update of updates) {
        const task = ownValue(current.tasks, update.taskId);
        if (!task || (taskIds && !taskIds.has(update.taskId))) {
          throw new GMIError(`Unknown workflow task '${update.taskId}'.`, GMIErrorCode.INVALID_ARGUMENT);
        }
        if (
          update.status === WorkflowTaskStatus.READY &&
          task.status !== WorkflowTaskStatus.PENDING &&
          task.status !== WorkflowTaskStatus.READY &&
          task.status !== WorkflowTaskStatus.FAILED
        ) continue;
        if (update.status) task.status = update.status;
        accepted.push(update);
      }
      if (updates.length && !accepted.length) return current;
      if (definition) this.active.set(workflowId, definition);
      const updated = accepted.length ? await this.writeHostUpdates(workflowId, accepted, events) : current;
      return updated ? this.advance(updated, events) : null;
    });
  }

  /**
   * A runner claims a ready step, then reports only while it still owns the call.
   * Check inside the write queue so a host that ended it first keeps its answer and seat.
   * Repeating a write the store already saved goes on from there.
   * @internal
   */
  public async applyExecutorUpdate(
    workflowId: string,
    update: WorkflowTaskUpdate,
    expected: WorkflowTaskStatus.READY | WorkflowTaskStatus.IN_PROGRESS,
    signal: AbortSignal,
    seat?: () => WorkflowInstance['agencyState'],
  ): Promise<WorkflowInstance | null> {
    this.ensureInitialized();
    return this.serialize(workflowId, async (events) => {
      const { current, closed } = await this.readForWrite(workflowId);
      if (closed || signal.aborted) return null;
      const task = ownValue(current.tasks, update.taskId);
      if (task?.status !== expected) {
        // The store saved this write before it failed. Finish what follows from it.
        return task && isSavedWrite(task, update) ? this.recover(current, events) : null;
      }
      this.retainDefinition(current);
      const change = update.metadata ? { ...update, metadata: { ...task.metadata, ...update.metadata } } : update;
      let updated = change.status ? await this.writeTaskUpdates(workflowId, [change], events) : current;
      if (!updated) return null;
      const agency = seat?.();
      if (agency) {
        updated = change.status
          ? await this.saveTaskSeats(updated, agency, [update.taskId])
          : await this.writeAgencyState(workflowId, agency);
      }
      return updated && change.status ? this.advance(updated, events) : updated;
    });
  }

  /**
   * Return only calls still in flight at shutdown. No new work is scheduled.
   * @internal
   */
  public async interruptTasks(workflowId: string, ids: string[]): Promise<void> {
    await this.serialize(workflowId, async (events) => {
      const { current, closed } = await this.readForWrite(workflowId);
      if (closed) return;
      const interrupted = ids.filter((id) => ownValue(current.tasks, id)?.status === WorkflowTaskStatus.IN_PROGRESS);
      if (interrupted.length) {
        await this.writeHostUpdates(workflowId, interrupted.map((taskId) => ({ taskId, status: WorkflowTaskStatus.READY })), events);
      }
    });
  }

  /** A call ended by the host or shutdown will never supply another seat snapshot. */
  private async writeHostUpdates(
    workflowId: string,
    updates: WorkflowTaskUpdate[],
    events: WorkflowEvent[],
  ): Promise<WorkflowInstance | null> {
    const updated = await this.writeTaskUpdates(workflowId, updates, events);
    if (!updated?.agencyState) return updated;
    const agency = updated.agencyState;
    const changed: string[] = [];
    for (const { taskId, status } of updates) {
      const seat = ownValue(agency.seats, taskId);
      if (seat?.metadata?.status !== 'running' || !status || status === WorkflowTaskStatus.IN_PROGRESS) continue;
      seat.metadata.status = status;
      changed.push(taskId);
    }
    return changed.length ? this.saveTaskSeats(updated, agency, changed) : updated;
  }

  /** Retry only the snapshot. The store already accepted the task changes. */
  private async saveTaskSeats(
    instance: WorkflowInstance,
    agency: NonNullable<WorkflowInstance['agencyState']>,
    taskIds: string[],
  ): Promise<WorkflowInstance> {
    const { workflowId } = instance;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const saved = await this.writeAgencyState(workflowId, agency);
        if (saved) return saved;
      } catch {
        // The store error can include seat content.
      }
    }
    for (const taskId of taskIds) {
      sinkCall(() => this.logger.error('Could not save workflow seat', { workflowId, taskId }));
    }
    return instance;
  }

  private async writeTaskUpdates(
    workflowId: string,
    updates: WorkflowTaskUpdate[],
    events: WorkflowEvent[],
  ): Promise<WorkflowInstance | null> {
    const nowIso = new Date().toISOString();
    const updated = await this.store.updateTasks(workflowId, updates);
    if (!updated) {
      return null;
    }

    for (const update of updates) {
      if (update.status) events.push(taskStatusEvent(updated, update, nowIso));
      if (update.output !== undefined) {
        events.push({
          eventId: uuidv4(),
          workflowId,
          definitionId: updated.definitionId,
          taskId: update.taskId,
          timestamp: nowIso,
          type: 'task_output_emitted',
          payload: { output: update.output },
        });
      }
      if (update.error) {
        events.push({
          eventId: uuidv4(),
          workflowId,
          definitionId: updated.definitionId,
          taskId: update.taskId,
          timestamp: nowIso,
          type: 'error',
          payload: update.error,
        });
      }
    }

    this.logger.debug?.('Workflow tasks updated', { workflowId, updatesCount: updates.length });
    return cloneInstance(updated);
  }

  /**
   * Goes on after a write that failed. The store can have saved a step as ready without its event being sent, so
   * every ready step is announced. A step that already runs or has ended is not started again.
   */
  private async recover(instance: WorkflowInstance, events: WorkflowEvent[]): Promise<WorkflowInstance | null> {
    const current = await this.advance(instance, events);
    const now = new Date().toISOString();
    for (const [taskId, { status }] of Object.entries(current?.tasks ?? {})) {
      const sent = events.some((event) => event.taskId === taskId && event.payload?.status === status);
      if (current && status === WorkflowTaskStatus.READY && !sent) events.push(taskStatusEvent(current, { taskId, status }, now));
    }
    return current;
  }

  /** Propagates failures and makes steps ready before deciding whether the workflow can still run. */
  private async advance(instance: WorkflowInstance, events: WorkflowEvent[]): Promise<WorkflowInstance | null> {
    if (isTerminal(instance.status)) return instance;
    const { workflowId, definitionId } = instance;
    const definition = this.definitionOf(workflowId, definitionId);
    if (!definition) return instance;

    const tasks = instance.tasks;
    const changes: WorkflowTaskUpdate[] = [];
    let previousCount: number;
    do {
      previousCount = changes.length;
      for (const { id, dependsOn } of definition.tasks) {
        const task = ownValue(tasks, id);
        if (task?.status !== WorkflowTaskStatus.PENDING) continue;
        let ready = true;
        let skippedBecause: string | undefined;
        for (const dependencyId of dependsOn ?? []) {
          const dependency = ownValue(tasks, dependencyId);
          if (dependency?.status === WorkflowTaskStatus.FAILED) {
            skippedBecause = dependencyId;
            break;
          }
          if (dependency?.status === WorkflowTaskStatus.SKIPPED) {
            const cause = dependency.metadata?.skippedBecause;
            if (typeof cause === 'string') {
              skippedBecause = cause;
              break;
            }
          } else if (dependency?.status !== WorkflowTaskStatus.COMPLETED) {
            ready = false;
          }
        }
        if (skippedBecause !== undefined) {
          task.status = WorkflowTaskStatus.SKIPPED;
          task.completedAt = new Date().toISOString();
          task.metadata = { ...task.metadata, skippedBecause };
          changes.push({ taskId: id, status: task.status, completedAt: task.completedAt, metadata: task.metadata });
        } else if (ready) {
          task.status = WorkflowTaskStatus.READY;
          changes.push({ taskId: id, status: task.status });
        }
      }
    } while (changes.length !== previousCount);

    const current = changes.length ? await this.writeTaskUpdates(workflowId, changes, events) : instance;
    if (!current) return null;
    const statuses = Object.values(current.tasks).map((task) => task.status);
    let status = WorkflowStatus.RUNNING;
    if (statuses.every((value) =>
      value === WorkflowTaskStatus.COMPLETED || value === WorkflowTaskStatus.SKIPPED || value === WorkflowTaskStatus.FAILED
    )) {
      status = statuses.includes(WorkflowTaskStatus.FAILED) ? WorkflowStatus.ERRORED : WorkflowStatus.COMPLETED;
    } else if (
      statuses.includes(WorkflowTaskStatus.BLOCKED) &&
      !statuses.includes(WorkflowTaskStatus.READY) &&
      !statuses.includes(WorkflowTaskStatus.IN_PROGRESS)
    ) {
      status = WorkflowStatus.AWAITING_INPUT;
    }
    return status === current.status ? current : this.writeStatus(workflowId, status, events);
  }

  public async updateWorkflowAgencyState(
    workflowId: string,
    agencyState: WorkflowInstance['agencyState'],
  ): Promise<WorkflowInstance | null> {
    this.ensureInitialized();
    return this.serialize(workflowId, async () => {
      const { current, closed } = await this.readForWrite(workflowId);
      if (closed) return current;
      return this.writeAgencyState(workflowId, agencyState);
    });
  }

  /** Saves the agency alongside the task change that owns it. */
  private async writeAgencyState(
    workflowId: string,
    agencyState: WorkflowInstance['agencyState'],
  ): Promise<WorkflowInstance | null> {
    const nowIso = new Date().toISOString();
    const updated = await this.store.updateInstance(workflowId, {
      agencyState,
      updatedAt: nowIso,
    });
    if (updated) {
      this.logger.debug?.('Workflow agency state updated', {
        workflowId,
        agencyId: agencyState?.agencyId,
      });
    }
    return updated ? cloneInstance(updated) : null;
  }

  public async recordEvents(events: WorkflowEvent[]): Promise<void> {
    if (!events.length) return;
    await this.store.appendEvents(events);
    this.notifyListeners(events);
  }

  /** Tasks are already saved. Their listeners still need to hear which steps are ready. */
  private async publishEvents(events: WorkflowEvent[]): Promise<void> {
    try {
      await this.store.appendEvents(events);
    } catch {
      sinkCall(() => this.logger.error('Could not append workflow events', { workflowId: events[0].workflowId }));
    }
    this.notifyListeners(events);
  }

  private notifyListeners(events: WorkflowEvent[]): void {
    for (const event of events) {
      this.emitter.emit('event', event);
    }
    for (const id of new Set(events.map((event) => event.workflowId))) this.emitter.emit('progress', id);
  }

  /** Listens once per batch. Returns the function that stops listening. */
  public onProgress(listener: (workflowId: string) => void): () => void {
    this.emitter.on('progress', listener);
    return () => this.emitter.off('progress', listener);
  }

  public async listWorkflows(options?: WorkflowQueryOptions): Promise<WorkflowInstance[]> {
    this.ensureInitialized();
    const instances = await this.store.listInstances(options);
    return instances.map(cloneInstance);
  }

  public async getWorkflowProgress(
    workflowId: string,
    sinceTimestamp?: string,
  ): Promise<WorkflowProgressUpdate | null> {
    this.ensureInitialized();
    return this.store.buildProgressUpdate(workflowId, sinceTimestamp);
  }

  public onEvent(listener: WorkflowEngineEventListener): void {
    this.emitter.on('event', listener);
  }

  public offEvent(listener: WorkflowEngineEventListener): void {
    this.emitter.off('event', listener);
  }

  private ensureInitialized(): void {
    if (!this.initialized) {
      throw new Error('WorkflowEngine has not been initialised.');
    }
  }
}
