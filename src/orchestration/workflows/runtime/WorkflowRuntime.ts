import { AsyncResource } from 'node:async_hooks';
import { uuidv4 } from '../../../core/utils/uuid';

import { isTerminal, type WorkflowEngine } from '../WorkflowEngine';
import type {
  WorkflowDefinition,
  WorkflowEvent,
  WorkflowInstance,
  WorkflowTaskDefinition,
} from '../WorkflowTypes';
import type { WorkflowTaskUpdate } from '../storage/IWorkflowStore';
import { WorkflowTaskStatus } from '../WorkflowTypes';
import type { GMIManager, GMIAgencyContextOptions } from '../../../cognition/substrate/GMIManager';
import { GMIError } from '../../../core/utils/errors';
import { ownValue } from '../../../core/utils/propertyPath';
import type { GuardrailContext } from '../../../safety/guardrails/IGuardrailService';
import type { IToolOrchestrator } from '../../../core/tools/IToolOrchestrator';
import { listedErrorFields } from '../../../core/logging/events';
import { sinkCall } from '../../../core/logging/forward';
import { settlesWithin } from '../../../cognition/substrate/shutdownBound';
import type { ILogger } from '../../../core/logging/ILogger';
import { AgencyRegistry } from '../../../agents/agency/AgencyRegistry';
import type { AgencySeatState, AgencySession } from '../../../agents/agency/AgencyTypes';
import type { AgentOSAgencyUpdateChunk, AgentOSFinalResponseChunk } from '../../../api/types/AgentOSResponse';
import { GMIInteractionType, GMIOutputChunkType, type GMIToolCallGate, type GMITurnInput } from '../../../cognition/substrate/IGMI';
import { TOOL_CALL_REFUSED_REASON } from '../../../cognition/substrate/toolCallGate';
import { readGmiTurn } from '../../../cognition/substrate/readTurn';
import type { PersonaEvolutionContext } from '../../../cognition/substrate/persona_overlays/PersonaOverlayTypes';
import type { ToolExecutionRequestDetails } from '../../../core/tools/ToolExecutor';
import {
  EXTENSION_KIND_WORKFLOW_EXECUTOR,
  type WorkflowExtensionExecutionResult,
  type WorkflowExtensionExecutor,
} from '../../../extensions/types';
import type { ExtensionManager } from '../../../extensions';

/**
 * Dependencies required to bootstrap the workflow runtime.
 */
export interface WorkflowRuntimeDependencies {
  workflowEngine: WorkflowEngine;
  gmiManager: GMIManager;
  /** Sends the agency's progress to its conversation. */
  onAgencyUpdate?: (agency: AgentOSAgencyUpdateChunk['agency'], userId?: string) => Promise<void>;
  /** Supplies the tool and text checks for one GMI turn. */
  stepGuardrails?: (
    context: GuardrailContext & { organizationId?: string },
    gmiInstanceId: string,
    streamId: string,
  ) => { toolCallGate?: GMIToolCallGate; judgeText(text: string, ragSources?: AgentOSFinalResponseChunk['ragSources']): Promise<string> } | null;
  toolOrchestrator: IToolOrchestrator;
  agencyRegistry?: AgencyRegistry;
  extensionManager: ExtensionManager;
  logger?: ILogger;
}

/** Limits how many workflow steps can run at once. */
class ConcurrencyQueue {
  private running = 0;
  private readonly queue: Array<() => void> = [];
  private readonly idleResolvers: Array<() => void> = [];

  constructor(private readonly concurrency: number) {}

  public add<T>(task: () => Promise<T> | T): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const execute = async (): Promise<void> => {
        this.running += 1;
        try {
          const result = await task();
          resolve(result);
        } catch (error) {
          reject(error);
        } finally {
          this.running -= 1;
          this.dequeue();
        }
      };

      if (this.running < this.concurrency) {
        void execute();
      } else {
        // A task that ends calls the next one: this one still runs as the code that added it.
        this.queue.push(AsyncResource.bind(execute));
      }
    });
  }

  public async onIdle(): Promise<void> {
    if (this.running === 0 && this.queue.length === 0) {
      return;
    }
    return new Promise<void>((resolve) => {
      this.idleResolvers.push(resolve);
    });
  }

  public clear(): void {
    this.queue.length = 0;
  }

  private dequeue(): void {
    if (this.queue.length > 0 && this.running < this.concurrency) {
      const next = this.queue.shift();
      if (next) {
        next();
      }
      return;
    }

    if (this.running === 0 && this.queue.length === 0) {
      this.resolveIdle();
    }
  }

  private resolveIdle(): void {
    if (!this.idleResolvers.length) {
      return;
    }
    const resolvers = this.idleResolvers.splice(0, this.idleResolvers.length);
    for (const resolve of resolvers) {
      resolve();
    }
  }
}

interface RunningStep {
  controller: AbortController;
  retry?: WorkflowEvent;
  extension?: Promise<WorkflowExtensionExecutionResult>;
  /** Set while the result is being saved. */
  result?: WorkflowTaskUpdate;
}

function waitForRetry(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
    function finish(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    }
  });
}

/** Runs ready steps and releases their agency when the workflow ends. */
export class WorkflowRuntime {
  private readonly queue = new ConcurrencyQueue(4);
  private readonly agencyRegistry: AgencyRegistry;
  private readonly extensionManager: ExtensionManager;
  private workflowListener?: (event: WorkflowEvent) => void | Promise<void>;
  private started = false;
  private readonly running = new Map<string, Map<string, RunningStep>>();
  private readonly agencyOwners = new WeakMap<AgencySession, string | undefined>();

  constructor(private readonly deps: WorkflowRuntimeDependencies) {
    this.agencyRegistry = deps.agencyRegistry ?? new AgencyRegistry(deps.logger?.child?.({ component: 'AgencyRegistry' }));
    this.extensionManager = deps.extensionManager;
  }

  /**
   * Begins listening to workflow engine events and prepares the execution queue.
   */
  public async start(): Promise<void> {
    if (this.started) {
      return;
    }
    const listener = async (event: WorkflowEvent): Promise<void> => {
      await this.handleWorkflowEvent(event);
    };
    this.workflowListener = listener;
    this.deps.workflowEngine.onEvent(listener);
    this.started = true;
    this.deps.logger?.info?.('Workflow runtime started.');
  }

  /**
   * Drops queued work and stops active steps before the managers shut down.
   */
  public async stop(): Promise<void> {
    if (!this.started) {
      return;
    }
    this.started = false;
    if (this.workflowListener) {
      this.deps.workflowEngine.offEvent(this.workflowListener);
      this.workflowListener = undefined;
    }
    this.queue.clear();
    const interrupted: Promise<void>[] = [];
    for (const [workflowId, calls] of this.running) {
      this.releaseWorkflow(workflowId);
      if (calls.size) {
        interrupted.push(this.deps.workflowEngine.interruptTasks(workflowId, [...calls.keys()]).catch((error) => {
          this.deps.logger?.error?.('WorkflowRuntime: could not restore interrupted tasks', { workflowId, ...listedErrorFields(error) });
        }));
      }
    }
    const draining = Promise.all([...interrupted, this.queue.onIdle()]);
    await settlesWithin(draining, this.deps.gmiManager.shutdownTimeoutMs);
    this.deps.logger?.info?.('Workflow runtime stopped.');
  }

  /** Starts ready steps and stops work when a workflow ends. */
  private async handleWorkflowEvent(event: WorkflowEvent): Promise<void> {
    switch (event.type) {
      case 'workflow_created': {
        this.deps.logger?.debug?.('WorkflowRuntime observed workflow creation', {
          workflowId: event.workflowId,
          definitionId: event.definitionId,
        });
        break;
      }
      case 'workflow_status_changed': {
        if (isTerminal(event.payload?.status)) {
          this.releaseWorkflow(event.workflowId);
        }
        break;
      }
      case 'task_status_changed': {
        const { workflowId, definitionId, taskId } = event;
        if (taskId === undefined) break;
        const status = event.payload?.status;
        const call = this.running.get(workflowId)?.get(taskId);
        if (status === WorkflowTaskStatus.COMPLETED || status === WorkflowTaskStatus.FAILED || status === WorkflowTaskStatus.SKIPPED) {
          const agency = this.agencyRegistry.getAgencyByWorkflow(workflowId);
          if (agency && ownValue(agency.seats, taskId)?.metadata?.status === 'running') {
            this.agencyRegistry.mergeSeatMetadata(agency.agencyId, taskId, { status });
            void this.emitAgencyUpdate(agency, this.agencyOwners.get(agency));
          }
          // The event of the call's own result must not end the attempts to write what follows from it.
          if (call && call.result?.status !== status) {
            call.retry = undefined;
            call.controller.abort();
          }
        } else if (status === WorkflowTaskStatus.READY) {
          // A retry can come from the host or from the extension whose call is still running.
          if (call) {
            call.retry = event;
            break;
          }
          void this.enqueueTaskExecution(workflowId, definitionId, taskId).catch((error) => {
            this.deps.logger?.error?.('WorkflowRuntime: could not finish task', { workflowId, taskId, ...listedErrorFields(error) });
          });
        }
        break;
      }
      default:
        break;
    }
  }

  private releaseWorkflow(workflowId: string): void {
    for (const call of this.running.get(workflowId)?.values() ?? []) call.controller.abort();
    this.running.delete(workflowId);
    const agency = this.agencyRegistry.getAgencyByWorkflow(workflowId);
    if (!agency) return;
    for (const seat of Object.values(agency.seats)) {
      this.deps.gmiManager.clearAgencyPersonaOverlay(agency.agencyId, seat.roleId);
    }
    this.agencyRegistry.removeAgency(agency.agencyId);
  }

  /** Retry only the store operation. A result write must never repeat the executor. */
  private async retryStore(signal: AbortSignal, operation: () => Promise<WorkflowInstance | null>): Promise<WorkflowInstance | null> {
    for (let delay = 1000; !signal.aborted; delay *= 2) {
      try {
        return await operation();
      } catch (error) {
        if (signal.aborted) return null;
        if (delay > 16000) throw error;
        await waitForRetry(delay, signal);
      }
    }
    return null;
  }

  /** Keep the step reserved until its call settles, even after giving the queue its slot back. */
  private async enqueueTaskExecution(workflowId: string, definitionId: string, taskId: string): Promise<void> {
    const call: RunningStep = { controller: new AbortController() };
    const { signal } = call.controller;
    try {
      await this.queue.add(async () => {
        const running = this.running.get(workflowId) ?? new Map<string, RunningStep>();
        if (running.has(taskId)) return;
        running.set(taskId, call);
        this.running.set(workflowId, running);
        const instance = await this.retryStore(signal, () => this.deps.workflowEngine.getWorkflow(workflowId));
        if (!instance || isTerminal(instance.status) || signal.aborted) return;
        if (ownValue(instance.tasks, taskId)?.status !== WorkflowTaskStatus.READY) return;
        await this.executeTask(instance, definitionId, taskId, call);
      });
    } finally {
      if (call.extension && this.running.get(workflowId)?.get(taskId) === call) {
        const answer = await call.extension.catch(() => undefined);
        if (!signal.aborted && call.retry && answer?.status === WorkflowTaskStatus.READY) await waitForRetry(1000, signal);
      }
      const running = this.running.get(workflowId);
      if (running?.get(taskId) === call) {
        running.delete(taskId);
        if (!running.size && !this.agencyRegistry.getAgencyByWorkflow(workflowId)) this.running.delete(workflowId);
        if (call.retry && this.started) await this.handleWorkflowEvent(call.retry);
      }
    }
  }

  /** Claims a step in the engine before calling its executor. Only the engine can accept the result. */
  private async executeTask(
    instance: WorkflowInstance,
    definitionId: string,
    taskId: string,
    call: RunningStep,
  ): Promise<void> {
    const { signal } = call.controller;
    const { workflowId } = instance;
    const engine = this.deps.workflowEngine;
    const definition = engine.definitionOf(workflowId, definitionId);
    const task = definition?.tasks.find((item) => item.id === taskId);
    if (!definition || !task) {
      this.deps.logger?.error?.('WorkflowRuntime: task definition not found', { workflowId, definitionId, taskId });
      return;
    }

    const type = task.executor?.type;
    const status = type === 'human' ? WorkflowTaskStatus.BLOCKED : WorkflowTaskStatus.IN_PROGRESS;
    const claim: WorkflowTaskUpdate = { taskId, status, startedAt: new Date().toISOString() };
    const claimed = await this.retryStore(signal, () => engine.applyExecutorUpdate(workflowId, claim, WorkflowTaskStatus.READY, signal));
    if (!claimed || type === 'human' || signal.aborted) return;

    const metadata: Record<string, unknown> = {};
    const result: WorkflowTaskUpdate = { taskId, status: WorkflowTaskStatus.COMPLETED };
    try {
      switch (type) {
        case 'gmi':
          result.metadata = metadata;
          result.output = { text: await this.executeGmiTask(definition, task, instance, metadata, signal) };
          break;
        case 'tool':
          result.output = await this.executeToolTask(definition, task, instance, signal);
          break;
        case 'extension': {
          const answer = await this.executeExtensionTask(task, instance, call);
          result.status = answer?.status ?? WorkflowTaskStatus.COMPLETED;
          result.output = answer?.output;
          result.metadata = answer?.metadata;
          if (result.status === WorkflowTaskStatus.FAILED) {
            throw new GMIError('Workflow extension failed.', 'WORKFLOW_EXTENSION_FAILED');
          }
          break;
        }
        default:
          throw new GMIError('Missing or unknown workflow executor.', 'WORKFLOW_EXECUTOR_MISSING');
      }
    } catch (error) {
      if (signal.aborted) return;
      const fields = listedErrorFields(error);
      sinkCall(() => this.deps.logger?.error?.('WorkflowRuntime: task execution error', { workflowId, taskId, ...fields }));
      result.status = WorkflowTaskStatus.FAILED;
      result.error = {
        message: task.executor ? 'Workflow step failed.' : `Workflow task '${taskId}' has no executor.`,
        code: fields.code,
      };
    }
    if (signal.aborted) return;
    if (result.status !== WorkflowTaskStatus.READY) result.completedAt = new Date().toISOString();
    call.result = result;
    await this.retryStore(signal, () => engine.applyExecutorUpdate(workflowId, result, WorkflowTaskStatus.IN_PROGRESS, signal,
      type === 'gmi' ? () => this.finishSeat(instance, result) : undefined));
  }

  /** Sends progress to the streams open in the workflow's conversation. */
  protected async emitAgencyUpdate(session: AgencySession, userId?: string): Promise<void> {
    const seats = Object.entries(session.seats).map(([taskId, seat]) => {
      const latestHistory = seat.history?.[seat.history.length - 1];
      const status = (seat.metadata?.status ?? latestHistory?.status ?? 'pending') as string;
      return {
        taskId,
        roleId: seat.roleId,
        gmiInstanceId: seat.gmiInstanceId,
        personaId: seat.personaId,
        metadata: {
          ...(seat.metadata ?? {}),
          status,
          lastOutputPreview: latestHistory?.outputPreview ?? seat.metadata?.lastOutputPreview,
          history: seat.history,
        },
      };
    });

    try {
      await this.deps.onAgencyUpdate?.({
        agencyId: session.agencyId,
        workflowId: session.workflowId,
        conversationId: session.conversationId,
        seats,
        metadata: session.metadata,
      }, userId);
    } catch (error) {
      this.deps.logger?.error?.('WorkflowRuntime: failed to emit agency update', {
        agencyId: session.agencyId,
        ...listedErrorFields(error),
      });
    }
  }

  /** Run one isolated turn and return only text the output guards accept. */
  private async executeGmiTask(
    workflowDefinition: WorkflowDefinition,
    taskDefinition: WorkflowTaskDefinition,
    instance: WorkflowInstance,
    metadata: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<string> {
    const { workflowId } = instance;
    const taskId = taskDefinition.id;
    const roleId = taskDefinition.executor.roleId;
    const personaId =
      taskDefinition.executor.personaId ??
      workflowDefinition.roles?.find((role) => role.roleId === roleId)?.personaId;

    if (!roleId) throw new GMIError('Workflow role is missing.', 'WORKFLOW_ROLE_MISSING');
    if (!personaId) throw new GMIError('Workflow persona is missing.', 'WORKFLOW_PERSONA_MISSING');

    signal.throwIfAborted();
    const conversationId = instance.conversationId ?? '';
    const stepSession = `workflow:${encodeURIComponent(workflowId)}:${encodeURIComponent(taskId)}`;
    const userId = instance.createdByUserId ?? 'system';

    const agencySession = this.agencyRegistry.upsertAgency({ workflowId, conversationId });
    this.agencyOwners.set(agencySession, instance.createdByUserId);
    const roleDefinition = workflowDefinition.roles?.find((role) => role.roleId === roleId);
    const priorSeats = Object.values(agencySession.seats).filter((seat) => seat.roleId === roleId);
    const agencyOptions: GMIAgencyContextOptions = {
      agencyId: agencySession.agencyId,
      roleId,
      workflowId,
      evolutionRules: roleDefinition?.evolutionRules ?? [],
      evolutionContext: this.buildEvolutionContext(workflowId, agencySession.agencyId, roleId, priorSeats),
    };

    let release: (() => Promise<void>) | undefined;
    try {
      const seat = await this.deps.gmiManager.createWorkflowSeat(userId, stepSession, personaId, agencyOptions);
      release = seat.release;
      const { gmi } = seat;
      const registerSeat = () => {
        this.agencyRegistry.registerSeat({
          agencyId: agencySession.agencyId,
          roleId,
          gmiInstanceId: gmi.gmiId,
          personaId,
          metadata: {
            ...roleDefinition?.metadata,
            status: 'running',
            lastTaskId: taskId,
            lastUpdatedAt: new Date().toISOString(),
          },
        }, taskId);
        return this.seatSnapshot(agencySession, instance.createdByUserId);
      };
      const attached = await this.retryStore(signal, () => this.deps.workflowEngine.applyExecutorUpdate(
        workflowId, { taskId }, WorkflowTaskStatus.IN_PROGRESS, signal, registerSeat,
      ));
      if (!attached) throw new Error('The step no longer owns its seat.');

      const instructions =
        taskDefinition.executor.instructions ??
        `Complete workflow task '${taskDefinition.name}' for workflow '${workflowDefinition.displayName}'.`;

      const content = [instructions];
      if (instance.context !== undefined) {
        content.push(`Workflow context:\n${JSON.stringify(instance.context)}`);
      }
      for (const id of taskDefinition.dependsOn ?? []) {
        const output = ownValue(instance.tasks, id)?.output;
        if (output === undefined) continue;
        const name = workflowDefinition.tasks.find((task) => task.id === id)?.name ?? id;
        const text = output && typeof output === 'object' && 'text' in output ? output.text : undefined;
        content.push(`Result of ${JSON.stringify(name)}:\n${typeof text === 'string' ? text : JSON.stringify(output)}`);
      }

      signal.throwIfAborted();
      const interactionId = `${workflowId}-${taskId}-${uuidv4()}`;
      const guardrails = this.deps.stepGuardrails?.(
        { userId, personaId, sessionId: stepSession, conversationId: stepSession, organizationId: instance.organizationId },
        gmi.gmiId,
        interactionId,
      );
      const turnInput: GMITurnInput = {
        interactionId,
        userId,
        sessionId: stepSession,
        type: GMIInteractionType.TEXT,
        content: content.join('\n\n'),
        metadata: {
          options: { abortSignal: signal },
          workflowId,
          taskId,
          agencyId: agencySession.agencyId,
          roleId,
          conversationId: stepSession,
          organizationId: instance.organizationId,
          toolCallGate: guardrails?.toolCallGate,
        },
        timestamp: new Date(),
      };

      let toolRefused = false;
      const { text, output, failure } = await readGmiTurn(gmi.processTurnStream(turnInput), (chunk) => {
        if (chunk.type === GMIOutputChunkType.TOOL_RESULT && chunk.content?.errorDetails?.reason === TOOL_CALL_REFUSED_REASON) {
          toolRefused = true;
        }
      });
      if (output?.usage) metadata.usage = output.usage;
      if (toolRefused) throw new GMIError('Workflow step blocked.', 'GUARDRAIL_BLOCKED');
      if (failure) throw failure;
      signal.throwIfAborted();
      return guardrails ? await guardrails.judgeText(text, output?.ragSources) : text;
    } finally {
      try {
        await release?.();
      } catch (error) {
        this.deps.logger?.warn?.('WorkflowRuntime: failed to release step session', { workflowId, taskId, ...listedErrorFields(error) });
      }
      // A build can end before registration. Only registered roles are cleared when the workflow ends.
      const agency = this.agencyRegistry.getAgency(agencySession.agencyId);
      if (!agency || !Object.values(agency.seats).some((seat) => seat.roleId === roleId)) {
        this.deps.gmiManager.clearAgencyPersonaOverlay(agencySession.agencyId, roleId);
      }
    }
  }

  /** Only a result accepted inside the engine's write queue can supply a preview. */
  private finishSeat(instance: WorkflowInstance, result: WorkflowTaskUpdate): WorkflowInstance['agencyState'] {
    const session = this.agencyRegistry.getAgencyByWorkflow(instance.workflowId);
    const { taskId, error } = result;
    if (!session || !ownValue(session.seats, taskId)) return;
    const status = error ? 'failed' : 'completed';
    const outputPreview = error ? error.message : this.buildOutputPreview((result.output as { text: string }).text);
    const timestamp = new Date().toISOString();
    this.agencyRegistry.appendSeatHistory(session.agencyId, taskId, {
      taskId, timestamp, status, outputPreview,
      metadata: { executor: 'gmi', ...(error ? { errorCode: error.code } : {}) },
    });
    this.agencyRegistry.mergeSeatMetadata(session.agencyId, taskId, {
      status, lastTaskId: taskId, lastUpdatedAt: timestamp, lastOutputPreview: outputPreview,
      ...(error ? { lastError: error.message, errorCode: error.code } : {}),
    });
    return this.seatSnapshot(session, instance.createdByUserId);
  }

  /**
   * Runs a tool task through the tool orchestrator, which applies the disabled list, the permission check and the
   * approval a direct call meets. The task is the workflow's, not a call a model requested, so the output guardrails
   * that evaluate tool calls never judge it.
   */
  private async executeToolTask(
    workflowDefinition: WorkflowDefinition,
    taskDefinition: WorkflowTaskDefinition,
    instance: WorkflowInstance,
    signal: AbortSignal,
  ): Promise<unknown> {
    const workflowId = instance.workflowId;
    const taskId = taskDefinition.id;
    const toolName =
      taskDefinition.executor.extensionId ??
      (taskDefinition.metadata?.toolName as string | undefined);
    if (!toolName) {
      throw new GMIError('Workflow tool name is missing.', 'WORKFLOW_TOOL_NAME_MISSING');
    }

    const roleId = taskDefinition.executor.roleId;
    const roleDefinition = workflowDefinition.roles?.find((role) => role.roleId === roleId);
    const toolArgs = (taskDefinition.metadata?.toolArgs ?? {}) as Record<string, unknown>;
    const userId = instance.createdByUserId ?? 'system';

    signal.throwIfAborted();
    const requestDetails: ToolExecutionRequestDetails = {
      signal,
      toolCallRequest: {
        id: `${workflowId}-${taskId}-tool-call`,
        name: toolName,
        arguments: toolArgs,
      },
      gmiId: `workflow-tool-executor-${workflowId}`,
      personaId: taskDefinition.executor.personaId ?? roleDefinition?.personaId ?? 'workflow-tool-agent',
      personaCapabilities: roleDefinition?.personaCapabilityRequirements ?? [],
      userContext: { userId, organizationId: instance.organizationId },
      sessionData: instance.organizationId ? { organizationId: instance.organizationId } : undefined,
      correlationId: `${workflowId}-${taskId}`,
    };

    const toolResult = await this.deps.toolOrchestrator.processToolCall(requestDetails);
    signal.throwIfAborted();

    if (!toolResult || toolResult.isError) throw toolResult?.errorDetails ?? new Error('Tool execution failed.');
    return toolResult.output;
  }

  /** Invoke the active executor for this extension step. */
  private async executeExtensionTask(
    taskDefinition: WorkflowTaskDefinition,
    instance: WorkflowInstance,
    call: RunningStep,
  ) {
    const { signal } = call.controller;
    const executorId = taskDefinition.executor.extensionId;
    if (!executorId) {
      throw new GMIError('Workflow extension ID is missing.', 'WORKFLOW_EXTENSION_ID_MISSING');
    }

    const registry = this.extensionManager.getRegistry<WorkflowExtensionExecutor>(
      EXTENSION_KIND_WORKFLOW_EXECUTOR,
    );
    const activeDescriptor = registry.getActive(executorId);
    if (!activeDescriptor) {
      throw new GMIError('Workflow extension was not found.', 'WORKFLOW_EXTENSION_NOT_FOUND');
    }

    signal.throwIfAborted();
    let stop!: () => void;
    const stopped = new Promise<never>((_, reject) => {
      stop = () => reject(signal.reason);
      signal.addEventListener('abort', stop, { once: true });
    });
    try {
      call.extension = Promise.resolve(activeDescriptor.payload({ workflow: instance, task: taskDefinition, signal }));
      return await Promise.race([call.extension, stopped]);
    } finally {
      signal.removeEventListener('abort', stop);
    }
  }

  private buildOutputPreview(text: string, maxLength = 600): string {
    if (!text) {
      return '';
    }
    const normalized = text.trim();
    return normalized.length > maxLength ? `${normalized.slice(0, maxLength)}…` : normalized;
  }

  private buildEvolutionContext(
    workflowId: string,
    agencyId: string,
    roleId: string,
    priorSeats: AgencySeatState[],
  ): PersonaEvolutionContext {
    const history = priorSeats.flatMap((seat) => seat.history ?? []).sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    const recentOutputs = history
      .slice(-3)
      .map((entry) =>
        entry.outputPreview
          ? { taskId: entry.taskId ?? 'unknown_task', output: entry.outputPreview }
          : undefined,
      )
      .filter((entry): entry is { taskId: string; output: string } => Boolean(entry));

    return {
      workflowId,
      agencyId,
      roleId,
      recentOutputs: recentOutputs.length > 0 ? recentOutputs : undefined,
      metadata: {
        lastEvent: history.at(-1)?.status,
        seatMetadata: priorSeats.at(-1)?.metadata,
      },
    };
  }

  /** Capture the same seats for the stored workflow and the owner's open streams. */
  private seatSnapshot(session: AgencySession, userId?: string): WorkflowInstance['agencyState'] {
    void this.emitAgencyUpdate(session, userId);
    return { agencyId: session.agencyId, seats: { ...session.seats }, metadata: session.metadata };
  }
}
