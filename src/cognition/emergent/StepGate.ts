/**
 * @fileoverview The step gate: where a tool run on a caller's behalf (a step
 * of a composed tool, a step of a workflow) meets the checks a direct call
 * meets, and the one rule for which tools may be chained at all.
 * @module @framers/agentos/emergent/StepGate
 */

import type { ITool, ToolExecutionContext, ToolExecutionResult } from '../../core/tools/ITool.js';
import type { IToolPermissionManager, PermissionCheckContext, PermissionCheckResult } from '../../core/tools/permissions/IToolPermissionManager.js';
import type {
  ActionSeverity,
  IHumanInteractionManager,
} from '../../orchestration/hitl/IHumanInteractionManager.js';

/**
 * Runs one step with the host's checks. Built by `ToolOrchestrator`, or by a
 * host with {@link createStepGate}.
 */
export interface StepGate {
  /** The tool a step names, as registered right now, or `undefined`. */
  resolve(name: string): ITool | undefined;
  /** Whether requests share the name, each with a tool of its own: what one turn finds under it says nothing of the others. */
  sharedByRequests?(name: string): boolean;
  /** Check the whole composition for the caller before forging or running it. */
  checkPermissions?(names: readonly string[], context: ToolExecutionContext): Promise<PermissionCheckResult>;
  /**
   * Run one step as the caller in `context`. The step's tool is the instance
   * the pipeline resolved and checked, so a registration that replaces the
   * name between the check and the run is not what runs. A `signal` that is
   * already aborted when the checks are done stops the step before its tool.
   */
  run(
    tool: ITool,
    args: Record<string, unknown>,
    context: ToolExecutionContext,
    signal?: AbortSignal,
  ): Promise<ToolExecutionResult>;
}

/**
 * Why a step may not be chained: no gate to resolve it (`compose_needs_gate`),
 * no tool under its name (`step_missing`), a tool with side effects the host
 * has not listed, or one that is never a step (`step_not_chainable`), a tool
 * that does not declare `hasSideEffects` (`side_effects_undeclared`), or a
 * chain that reaches itself (`step_cycle`).
 */
export type ChainRefusalCode =
  | 'compose_needs_gate'
  | 'step_missing'
  | 'step_not_chainable'
  | 'side_effects_undeclared'
  | 'step_cycle';

/**
 * The rule's verdict for one step tool: chainable (and whether it has side
 * effects, which decides whether a forge test runs it), or refused with a
 * {@link ChainRefusalCode} and a message naming what the host can change.
 */
export type Chainability =
  | { ok: true; sideEffects: boolean }
  | { ok: false; code: ChainRefusalCode; message: string };

/** The message a composition gets when its builder has no gate (`compose_needs_gate`). */
export const COMPOSE_NEEDS_GATE_MESSAGE =
  'this engine composes tools through a bare callback, which cannot say what a step tool is; ' +
  'pass a StepGate (createStepGate({ resolve, ... })) to ComposableToolBuilder or as deps.stepGate';

/**
 * Compositions nest no deeper than this at run time. A deeper chain is
 * refused with `nesting_too_deep`: the call fails and no composition is
 * suspended for it, since a long chain is not a cycle.
 */
export const MAX_COMPOSITION_DEPTH = 8;

/**
 * Tools that are never a step, whatever the host lists. A team is launched
 * from a turn: a workflow's step runs under the workflow's own timer, which
 * would cut a team outside its launch's deadline and close path, and a
 * composed tool would launch a team on every call of what the model sees as
 * one tool.
 */
export const UNCHAINABLE_TOOLS: ReadonlySet<string> = new Set(['launch_agency']);

/**
 * The one rule for chaining a tool as a step.
 *
 * - a tool in {@link UNCHAINABLE_TOOLS}: by no one, listed or not.
 * - `hasSideEffects: false`: chained freely.
 * - `hasSideEffects: true`: only when the host lists the tool's name.
 * - flag unset: by no one, listed or not; the host declares it first.
 * - not registered: nothing to chain.
 */
export function checkChainable(
  stepTool: string,
  tool: ITool | undefined,
  sideEffectingTools: readonly string[],
): Chainability {
  if (UNCHAINABLE_TOOLS.has(stepTool)) {
    return {
      ok: false,
      code: 'step_not_chainable',
      message: `step tool "${stepTool}" can never be a step: a team is launched from a turn`,
    };
  }
  if (!tool) {
    return { ok: false, code: 'step_missing', message: `step tool "${stepTool}" is not registered` };
  }
  if (tool.runBy === 'host') {
    return { ok: false, code: 'step_not_chainable', message: `The host runs "${stepTool}". A composition cannot pause for it.` };
  }
  if (tool.hasSideEffects === false) {
    return { ok: true, sideEffects: false };
  }
  if (tool.hasSideEffects === undefined) {
    return {
      ok: false,
      code: 'side_effects_undeclared',
      message:
        `step tool "${stepTool}" does not declare hasSideEffects; ` +
        'set it to true or false on the tool before a composition or a workflow can chain it',
    };
  }
  if (sideEffectingTools.includes(stepTool)) {
    return { ok: true, sideEffects: true };
  }
  return {
    ok: false,
    code: 'step_not_chainable',
    message:
      `step tool "${stepTool}" has side effects and is not listed in ` +
      'emergent.compose.sideEffectingTools',
  };
}

export interface StepGateOptions {
  /** The step's tool as registered right now. */
  resolve: (name: string) => ITool | undefined;
  /** Whether requests share the name, each with a tool of its own. */
  sharedByRequests?: (name: string) => boolean;
  /** Tools the host has switched off; a step naming one is refused. */
  isDisabled?: (tool: ITool) => boolean;
  /** When given, every step is checked with the caller's capabilities. */
  permissionManager?: Pick<IToolPermissionManager, 'isExecutionAllowed' | 'hasPersonaToolList'>;
  /**
   * When given with `hitl.enabled`, a side-effecting step asks approval; a
   * step that is itself a composition does not, its own steps do.
   */
  hitlManager?: Pick<IHumanInteractionManager, 'requestApproval'>;
  /** Same meaning as `ToolOrchestratorConfig.hitl`. */
  hitl?: {
    enabled?: boolean;
    requireApprovalForSideEffects?: boolean;
    autoApproveWhenNoManager?: boolean;
    defaultSideEffectsSeverity?: ActionSeverity;
    approvalTimeoutMs?: number;
  };
}

/** Check each distinct step for a persona with a tool list, including steps of nested compositions. */
export async function checkStepPermissions(
  options: StepGateOptions,
  names: readonly string[],
  caller: Omit<PermissionCheckContext, 'tool'>,
): Promise<PermissionCheckResult> {
  const manager = options.permissionManager;
  if (!manager?.hasPersonaToolList?.(caller.personaId)) return { isAllowed: true };
  const pending = new Set(names);
  for (const name of pending) {
    const tool = options.resolve(name);
    if (tool && options.isDisabled?.(tool)) {
      return { isAllowed: false, reason: `Step tool '${name}' is disabled.` };
    }
    // A host's own gate can resolve a step that this registry knows only by name.
    const result = await manager.isExecutionAllowed({
      ...caller,
      tool: tool ?? {
        id: name, name, displayName: name, description: name, inputSchema: { type: 'object' },
        execute: async () => ({ success: false, error: 'Only the host can run this step.' }),
      },
    });
    if (!result.isAllowed) return result;
    const nested = (tool as { stepTools?: readonly string[] } | undefined)?.stepTools;
    for (const step of nested ?? []) pending.add(step);
  }
  return { isAllowed: true };
}

/** The refusal of a step whose `signal` aborted before its tool ran: nothing ran. */
function stepStopped(): ToolExecutionResult {
  return {
    success: false,
    error: 'step_aborted: the step was stopped before its tool ran (its call stopped or its time ran out)',
    details: { code: 'step_aborted' },
  };
}

/**
 * A gate for a host that builds the engine itself. `ToolOrchestrator` does
 * not use this: its gate runs each step through `processToolCall`.
 *
 * Built with `resolve` alone, the gate runs a step by calling the tool: no
 * permission check and no approval, as a direct call has in a host with
 * neither manager. The chainability rule is applied by the builder either way.
 * A step whose `signal` has aborted by the time its checks pass is refused
 * (`step_aborted`) before its approval is asked; one whose signal aborts while
 * its approval is pending is refused after it. Nothing runs either way.
 */
export function createStepGate(options: StepGateOptions): StepGate {
  return {
    resolve: options.resolve,
    sharedByRequests: options.sharedByRequests,
    checkPermissions: !options.permissionManager ? undefined : (names, context) => checkStepPermissions(options, names, {
      personaId: context.personaId,
      personaCapabilities: context.personaCapabilities ?? [],
      gmiId: context.gmiId,
      userContext: context.userContext,
    }),
    async run(tool, args, context, signal) {
      const step = tool.name;
      if (options.isDisabled?.(tool)) {
        return { success: false, error: `step tool "${step}" is disabled`, details: { code: 'step_disabled' } };
      }
      if (options.permissionManager) {
        const verdict = await options.permissionManager.isExecutionAllowed({
          tool,
          personaId: context.personaId,
          personaCapabilities: context.personaCapabilities ?? [],
          userContext: context.userContext,
          gmiId: context.gmiId,
        });
        if (!verdict.isAllowed) {
          return {
            success: false,
            error: verdict.reason ?? `permission denied for step tool "${step}"`,
            details: { ...(verdict.details ?? {}), code: 'permission_denied' },
          };
        }
      }
      // A step whose stop has already come asks no one: no approval is asked
      // for a step that cannot run.
      if (signal?.aborted) {
        return stepStopped();
      }
      const hitl = options.hitl;
      // A step that is itself a composition is not asked: its own
      // side-effecting steps are, each when it runs (as processToolCall
      // does for a composed call).
      const composed = (tool as { emergentMode?: string }).emergentMode === 'compose';
      if (
        hitl?.enabled &&
        (hitl.requireApprovalForSideEffects ?? true) &&
        tool.hasSideEffects === true &&
        !composed
      ) {
        if (!options.hitlManager) {
          if (!hitl.autoApproveWhenNoManager) {
            return {
              success: false,
              error: `step tool "${step}" has side effects and requires approval, but no approval manager is configured`,
              details: { code: 'approval_unavailable' },
            };
          }
        } else {
          // The approval is for this registration of the tool: its id is in the action id.
          const decision = await options.hitlManager.requestApproval({
            actionId: `step:${context.gmiId}:${context.personaId}:${step}:${tool.id}:${context.correlationId ?? 'no-correlation'}`,
            description: `Execute tool '${step}' as a step (side effects)`,
            severity: hitl.defaultSideEffectsSeverity ?? 'high',
            agentId: context.personaId,
            context: {
              toolName: tool.name,
              toolId: tool.id,
              gmiId: context.gmiId,
              personaId: context.personaId,
            },
            reversible: false,
            requestedAt: new Date(),
            timeoutMs: hitl.approvalTimeoutMs,
          });
          const approved = decision?.approved;
          if (typeof approved !== 'boolean') {
            return {
              success: false,
              error: 'the approval manager returned a malformed decision: approved must be a boolean',
              details: { code: 'approval_failed' },
            };
          }
          if (!approved) {
            return {
              success: false,
              error: decision.rejectionReason || `step tool "${step}" was rejected`,
              details: { code: 'approval_rejected' },
            };
          }
        }
      }
      if (signal?.aborted) {
        return stepStopped();
      }
      return withInnerCode(await tool.execute(args, context));
    },
  };
}

/**
 * A step's own failed result as the enclosing composition reads it: a `code`
 * the step tool put in its details (a nested composition's refusal of one of
 * its own steps) moves to `innerCode`, so it never reads as a refusal of the
 * enclosing composition's step, and only the nested composition is suspended.
 */
export function withInnerCode(result: ToolExecutionResult): ToolExecutionResult {
  const details = result.details as Record<string, unknown> | undefined;
  if (result.success || !details || details.code === undefined) {
    return result;
  }
  const { code: innerCode, ...rest } = details;
  return { ...result, details: { ...rest, innerCode } };
}
