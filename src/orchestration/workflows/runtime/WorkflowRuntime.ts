import { uuidv4 } from '../../../core/utils/uuid';

import { isTerminal, type WorkflowEngine } from '../WorkflowEngine';
import type {
  WorkflowDefinition,
  WorkflowEvent,
  WorkflowInstance,
  WorkflowTaskDefinition,
} from '../WorkflowTypes';
import { WorkflowTaskStatus } from '../WorkflowTypes';
import type { GMIManager, GMIAgencyContextOptions } from '../../../cognition/substrate/GMIManager';
import { ownValue } from '../../../core/utils/propertyPath';
import type { GuardrailContext } from '../../../safety/guardrails/IGuardrailService';
import type { IToolOrchestrator } from '../../../core/tools/IToolOrchestrator';
import type { ILogger } from '../../../core/logging/ILogger';
import { AgencyRegistry } from '../../../agents/agency/AgencyRegistry';
import type { AgencySeatState, AgencySession } from '../../../agents/agency/AgencyTypes';
import type { AgentOSAgencyUpdateChunk } from '../../../api/types/AgentOSResponse';
import { GMIInteractionType, type GMIToolCallGate, type GMITurnInput } from '../../../cognition/substrate/IGMI';
import { readGmiTurn } from '../../../cognition/substrate/readTurn';
import type { PersonaEvolutionContext } from '../../../cognition/substrate/persona_overlays/PersonaOverlayTypes';
import type { ToolExecutionRequestDetails } from '../../../core/tools/ToolExecutor';
import type { UserContext } from '../../../cognition/substrate/IGMI';
import {
  EXTENSION_KIND_WORKFLOW_EXECUTOR,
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
  onAgencyUpdate?: (agency: AgentOSAgencyUpdateChunk['agency']) => Promise<void>;
  /** Supplies the tool and text checks for one GMI turn. */
  stepGuardrails?: (
    context: GuardrailContext,
    gmiInstanceId: string,
    streamId: string,
  ) => { toolCallGate?: GMIToolCallGate; judgeText(text: string): Promise<string> } | null;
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
        this.queue.push(execute);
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

/** Runs ready steps and releases their agency when the workflow ends. */
export class WorkflowRuntime {
  private readonly queue = new ConcurrencyQueue(4);
  private readonly agencyRegistry: AgencyRegistry;
  private readonly extensionManager: ExtensionManager;
  private workflowListener?: (event: WorkflowEvent) => void | Promise<void>;
  private started = false;
  private readonly running = new Map<string, Set<string>>();
  private readonly controllers = new Map<string, AbortController>();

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
    for (const controller of this.controllers.values()) controller.abort();
    await this.queue.onIdle();
    for (const workflowId of this.controllers.keys()) this.releaseWorkflow(workflowId);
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
          this.controllers.get(event.workflowId)?.abort();
          if (!this.running.has(event.workflowId)) this.releaseWorkflow(event.workflowId);
        }
        break;
      }
      case 'task_status_changed': {
        const { workflowId, definitionId, taskId } = event;
        if (taskId !== undefined && event.payload?.status === WorkflowTaskStatus.READY) {
          void this.queue.add(() => this.enqueueTaskExecution(workflowId, definitionId, taskId)).catch((error) => {
            this.deps.logger?.error?.('WorkflowRuntime: could not finish task', { workflowId, taskId, error });
          });
        }
        break;
      }
      default:
        break;
    }
  }

  private releaseWorkflow(workflowId: string): void {
    this.controllers.delete(workflowId);
    const agency = this.agencyRegistry.getAgencyByWorkflow(workflowId);
    if (!agency) return;
    for (const seat of Object.values(agency.seats)) {
      this.deps.gmiManager.clearAgencyPersonaOverlay(agency.agencyId, seat.roleId);
    }
    this.agencyRegistry.removeAgency(agency.agencyId);
  }

  /** Claims the step before reading the store so a second ready event cannot start it twice. */
  private async enqueueTaskExecution(workflowId: string, definitionId: string, taskId: string): Promise<void> {
    const running = this.running.get(workflowId) ?? new Set<string>();
    if (running.has(taskId)) return;
    running.add(taskId);
    this.running.set(workflowId, running);
    const controller = this.controllers.get(workflowId) ?? new AbortController();
    this.controllers.set(workflowId, controller);
    try {
      const instance = await this.deps.workflowEngine.getWorkflow(workflowId);
      if (!instance || isTerminal(instance.status)) {
        controller.abort();
        return;
      }
      if (ownValue(instance.tasks, taskId)?.status !== WorkflowTaskStatus.READY) return;
      await this.executeTask(instance, definitionId, taskId, controller.signal);
    } finally {
      running.delete(taskId);
      if (!running.size) {
        this.running.delete(workflowId);
        if (controller.signal.aborted) this.releaseWorkflow(workflowId);
      }
    }
  }

  private async executeTask(
    instance: WorkflowInstance,
    definitionId: string,
    taskId: string,
    signal: AbortSignal,
  ): Promise<void> {
    const { workflowId } = instance;
    const definition = this.deps.workflowEngine.definitionOf(workflowId, definitionId);
    if (!definition) {
      this.deps.logger?.error?.('WorkflowRuntime: definition not found', { workflowId, definitionId });
      return;
    }

    const taskDefinition = definition.tasks.find((task) => task.id === taskId);
    if (!taskDefinition) {
      this.deps.logger?.error?.('WorkflowRuntime: task definition not found', { workflowId, definitionId, taskId });
      return;
    }

    const metadata = { ...ownValue(instance.tasks, taskId)?.metadata };
    try {
      signal.throwIfAborted();
      switch (taskDefinition.executor.type) {
        case 'gmi':
          await this.executeGmiTask(definition, taskDefinition, instance, metadata, signal);
          break;
        case 'tool':
          await this.executeToolTask(definition, taskDefinition, instance, signal);
          break;
        case 'extension':
          await this.executeExtensionTask(taskDefinition, instance, signal);
          break;
        case 'human':
          await this.deps.workflowEngine.applyTaskUpdates(workflowId, [
            { taskId, status: WorkflowTaskStatus.BLOCKED, startedAt: new Date().toISOString() },
          ]);
          return;
        default:
          throw new Error(`Workflow task '${taskId}' has an unknown executor type '${taskDefinition.executor.type}'.`);
      }
    } catch (error) {
      this.deps.logger?.error?.('WorkflowRuntime: task execution error', {
        workflowId,
        taskId,
        error,
      });
      const code = (error as { code?: unknown } | null)?.code;
      await this.deps.workflowEngine.applyTaskUpdates(workflowId, [
        {
          taskId,
          status: WorkflowTaskStatus.FAILED,
          metadata: taskDefinition.executor.type === 'gmi' ? metadata : undefined,
          completedAt: new Date().toISOString(),
          error: {
            message: error instanceof Error ? error.message : String(error),
            ...(typeof code === 'string' ? { code } : {}),
          },
        },
      ]);
    }
  }

  /** Sends progress to the streams open in the workflow's conversation. */
  protected async emitAgencyUpdate(session: AgencySession): Promise<void> {
    const seats = Object.values(session.seats).map((seat) => {
      const latestHistory = seat.history?.[seat.history.length - 1];
      const status = (seat.metadata?.status ?? latestHistory?.status ?? 'pending') as string;
      return {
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
      });
    } catch (error) {
      this.deps.logger?.error?.('WorkflowRuntime: failed to emit agency update', {
        agencyId: session.agencyId,
        error,
      });
    }
  }

  private async executeGmiTask(
    workflowDefinition: WorkflowDefinition,
    taskDefinition: WorkflowTaskDefinition,
    instance: WorkflowInstance,
    metadata: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<void> {
    const { workflowId } = instance;
    const taskId = taskDefinition.id;
    const roleId = taskDefinition.executor.roleId;
    const personaId =
      taskDefinition.executor.personaId ??
      workflowDefinition.roles?.find((role) => role.roleId === roleId)?.personaId;

    if (!roleId || !personaId) {
      throw new Error(`Missing role or persona configuration for task '${taskId}'.`);
    }

    const startedAt = new Date().toISOString();
    await this.deps.workflowEngine.applyTaskUpdates(workflowId, [
      { taskId, status: WorkflowTaskStatus.IN_PROGRESS, startedAt },
    ]);

    signal.throwIfAborted();
    const conversationId = instance.conversationId ?? '';
    const stepSession = `workflow:${workflowId}:${taskId}`;
    const userId = instance.createdByUserId ?? 'system';

    const agencySession = this.agencyRegistry.upsertAgency({ workflowId, conversationId });
    const roleDefinition = workflowDefinition.roles?.find((role) => role.roleId === roleId);
    const priorSeatState = agencySession.seats[roleId];
    const agencyOptions: GMIAgencyContextOptions = {
      agencyId: agencySession.agencyId,
      roleId,
      workflowId,
      evolutionRules: roleDefinition?.evolutionRules ?? [],
      evolutionContext: this.buildEvolutionContext(workflowId, agencySession.agencyId, roleId, priorSeatState),
    };

    const { gmi, conversationContext } = await this.deps.gmiManager.getOrCreateGMIForSession(
      userId,
      stepSession,
      personaId,
      stepSession,
      undefined,
      undefined,
      undefined,
      agencyOptions,
    );

    try {
      this.agencyRegistry.registerSeat({
        agencyId: agencySession.agencyId,
        roleId,
        gmiInstanceId: gmi.gmiId,
        personaId,
        metadata: roleDefinition?.metadata,
      });
      this.agencyRegistry.mergeSeatMetadata(agencySession.agencyId, roleId, {
        status: 'running',
        lastTaskId: taskId,
        lastUpdatedAt: new Date().toISOString(),
      });

      const runningSession = this.agencyRegistry.getAgency(agencySession.agencyId);
      if (runningSession) {
        await this.emitAgencyUpdate(runningSession);
        await this.syncWorkflowAgencyState(runningSession, workflowId);
      }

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
        { userId, personaId, sessionId: stepSession, conversationId: stepSession },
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
          toolCallGate: guardrails?.toolCallGate,
        },
        timestamp: new Date(),
      };

      const { text, output, failure } = await readGmiTurn(gmi.processTurnStream(turnInput));
      if (output?.usage) metadata.usage = output.usage;
      if (failure) throw failure;
      const taskOutputText = guardrails ? await guardrails.judgeText(text) : text;
      signal.throwIfAborted();
      conversationContext.setMetadata?.('latestTaskOutput', taskOutputText);

      const outputPreview = this.buildOutputPreview(taskOutputText);
      this.agencyRegistry.appendSeatHistory(agencySession.agencyId, roleId, {
        taskId,
        timestamp: new Date().toISOString(),
        status: 'completed',
        outputPreview,
        metadata: { executor: 'gmi' },
      });
      this.agencyRegistry.mergeSeatMetadata(agencySession.agencyId, roleId, {
        status: 'completed',
        lastOutputPreview: outputPreview,
        lastTaskId: taskId,
        lastUpdatedAt: new Date().toISOString(),
      });

      const completedSession = this.agencyRegistry.getAgency(agencySession.agencyId);
      if (completedSession) {
        await this.emitAgencyUpdate(completedSession);
        await this.syncWorkflowAgencyState(completedSession, workflowId);
      }

      await this.deps.workflowEngine.applyTaskUpdates(workflowId, [
        {
          taskId,
          status: WorkflowTaskStatus.COMPLETED,
          completedAt: new Date().toISOString(),
          output: { text: taskOutputText },
          metadata,
        },
      ]);
    } catch (error) {
      const failureMessage = error instanceof Error ? error.message : String(error);
      this.agencyRegistry.appendSeatHistory(agencySession.agencyId, roleId, {
        taskId,
        timestamp: new Date().toISOString(),
        status: 'failed',
        outputPreview: failureMessage,
        metadata: { executor: 'gmi' },
      });
      this.agencyRegistry.mergeSeatMetadata(agencySession.agencyId, roleId, {
        status: 'failed',
        lastError: failureMessage,
        lastTaskId: taskId,
        lastUpdatedAt: new Date().toISOString(),
      });

      const failedSession = this.agencyRegistry.getAgency(agencySession.agencyId);
      if (failedSession) {
        await this.emitAgencyUpdate(failedSession);
        await this.syncWorkflowAgencyState(failedSession, workflowId);
      }

      throw error;
    } finally {
      try {
        if (!(await this.deps.gmiManager.deactivateGMIForSession(stepSession))) {
          this.deps.logger?.warn?.('WorkflowRuntime: step session was already inactive', { workflowId, taskId });
        }
      } catch (error) {
        this.deps.logger?.warn?.('WorkflowRuntime: failed to deactivate step session', { workflowId, taskId, error });
      }
    }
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
  ): Promise<void> {
    const workflowId = instance.workflowId;
    const taskId = taskDefinition.id;
    const toolName =
      taskDefinition.executor.extensionId ??
      (taskDefinition.metadata?.toolName as string | undefined);
    if (!toolName) {
      throw new Error(`Tool task '${taskId}' is missing executor.extensionId or metadata.toolName`);
    }

    const startedAt = new Date().toISOString();
    await this.deps.workflowEngine.applyTaskUpdates(workflowId, [
      { taskId, status: WorkflowTaskStatus.IN_PROGRESS, startedAt },
    ]);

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
      userContext: { userId } as UserContext,
      correlationId: `${workflowId}-${taskId}`,
    };

    const toolResult = await this.deps.toolOrchestrator.processToolCall(requestDetails);
    signal.throwIfAborted();

    const success = !!toolResult && !toolResult.isError;
    await this.deps.workflowEngine.applyTaskUpdates(workflowId, [
      {
        taskId,
        status: success ? WorkflowTaskStatus.COMPLETED : WorkflowTaskStatus.FAILED,
        completedAt: new Date().toISOString(),
        output: toolResult?.output,
        error: success
          ? undefined
          : {
              message:
                (toolResult?.errorDetails as { message?: string } | undefined)?.message ??
                'Tool execution reported failure',
            },
      },
    ]);
  }

  private async executeExtensionTask(
    taskDefinition: WorkflowTaskDefinition,
    instance: WorkflowInstance,
    signal: AbortSignal,
  ): Promise<void> {
    const workflowId = instance.workflowId;
    const taskId = taskDefinition.id;
    const executorId = taskDefinition.executor.extensionId;
    if (!executorId) {
      throw new Error(`Extension task '${taskId}' is missing executor.extensionId.`);
    }

    const registry = this.extensionManager.getRegistry<WorkflowExtensionExecutor>(
      EXTENSION_KIND_WORKFLOW_EXECUTOR,
    );
    const activeDescriptor = registry.getActive(executorId);
    if (!activeDescriptor) {
      throw new Error(`No workflow executor extension registered with id '${executorId}'.`);
    }

    await this.deps.workflowEngine.applyTaskUpdates(workflowId, [
      { taskId, status: WorkflowTaskStatus.IN_PROGRESS, startedAt: new Date().toISOString() },
    ]);

    signal.throwIfAborted();
    const result = await activeDescriptor.payload({
      workflow: instance,
      task: taskDefinition,
    });
    signal.throwIfAborted();

    await this.deps.workflowEngine.applyTaskUpdates(workflowId, [
      {
        taskId,
        status: result?.status ?? WorkflowTaskStatus.COMPLETED,
        completedAt: new Date().toISOString(),
        output: result?.output,
        metadata: result?.metadata,
      },
    ]);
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
    seatState?: AgencySeatState,
  ): PersonaEvolutionContext {
    const history = seatState?.history ?? [];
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
        seatMetadata: seatState?.metadata,
      },
    };
  }

  private async syncWorkflowAgencyState(session: AgencySession, workflowId: string): Promise<void> {
    await this.deps.workflowEngine.updateWorkflowAgencyState(workflowId, {
      agencyId: session.agencyId,
      seats: Object.fromEntries(
        Object.entries(session.seats).map(([role, seat]) => [
          role,
          {
            roleId: role,
            gmiInstanceId: seat.gmiInstanceId,
            personaId: seat.personaId,
            attachedAt: seat.attachedAt,
            metadata: seat.metadata,
            history: seat.history,
          },
        ]),
      ),
      metadata: session.metadata,
    });
  }
}
