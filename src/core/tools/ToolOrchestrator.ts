// File: backend/agentos/core/tools/ToolOrchestrator.ts
/**
 * @fileoverview Implements the ToolOrchestrator class, which serves as the central
 * hub for managing, discovering, authorizing, and orchestrating the execution of tools
 * within the AgentOS system.
 *
 * The ToolOrchestrator acts as a facade over the `ToolPermissionManager` and `ToolExecutor`.
 * It provides a unified and simplified interface for higher-level components, such as GMIs
 * (Generalized Mind Instances) or the main AgentOS orchestrator, to interact with the tool ecosystem.
 *
 * Key Responsibilities:
 * - Tool Registration: Manages an internal registry of available `ITool` instances.
 * - Tool Discovery: Provides methods like `listAvailableTools()` to get tool definitions
 * suitable for LLM consumption (e.g., for function calling).
 * - Permission Enforcement: Collaborates with `IToolPermissionManager` to authorize tool calls
 * based on Persona capabilities, user subscriptions, or other defined policies.
 * - Execution Delegation: Delegates the actual tool execution (including argument validation)
 * to the `ToolExecutor`.
 * - Result Formatting: Standardizes and returns tool execution results (`ToolCallResult` for GMIs).
 * - Lifecycle Management: Handles initialization and shutdown of itself and potentially registered tools.
 *
 * @module backend/agentos/core/tools/ToolOrchestrator
 * @see ./IToolOrchestrator.ts for the interface definition.
 * @see ./ITool.ts for the core tool contract and related types like ToolExecutionResult.
 * @see ./IToolPermissionManager.ts for permission management logic and related types.
 * @see ./ToolExecutor.ts for the component that directly executes tools.
 * @see ../../config/ToolOrchestratorConfig.ts for configuration options.
 * @see ../../cognitive_substrate/IGMI.ts for GMI-related types like ToolCallRequest, ToolCallResult, UserContext.
 */

import { uuidv4 } from '../utils/uuid.js';
import { IToolOrchestrator, ToolDefinitionForLLM } from './IToolOrchestrator';
import { ITool, JSONSchemaObject, ToolExecutionContext, ToolExecutionResult } from './ITool';
import {
  IToolPermissionManager,
  PermissionCheckContext,
  PermissionCheckResult,
} from './permissions/IToolPermissionManager';
import { ToolExecutor, ToolExecutionRequestDetails } from './ToolExecutor';
import { ToolOrchestratorConfig } from '../config/ToolOrchestratorConfig';
import { ToolCallResult, UserContext } from '../../cognition/substrate/IGMI';
import type { GMIToolCallRefusal } from '../../cognition/substrate/IGMI';
import { GMIError, GMIErrorCode, createGMIErrorFromError } from '../utils/errors.js';
import { untilAborted } from '../utils/untilAborted.js';
import type {
  ActionSeverity,
  IHumanInteractionManager,
  PendingAction,
} from '../../orchestration/hitl/IHumanInteractionManager';
import type { EmergentConfig, EmergentConfigOverrides, EmergentTool } from '../../cognition/emergent/types.js';
import { DEFAULT_EMERGENT_CONFIG } from '../../cognition/emergent/types.js';
import { resolveSelfImprovementConfig, type SelfImprovementConfig } from '../../cognition/emergent/SelfImprovementConfig.js';
import { EmergentCapabilityEngine, type EmergentExecutableTool } from '../../cognition/emergent/EmergentCapabilityEngine.js';
import { ComposableToolBuilder } from '../../cognition/emergent/ComposableToolBuilder.js';
import { EmergentJudge } from '../../cognition/emergent/EmergentJudge.js';
import { EmergentToolRegistry } from '../../cognition/emergent/EmergentToolRegistry.js';
import type { IStorageAdapter as EmergentStorageAdapter } from '../../cognition/emergent/EmergentToolRegistry.js';
import { ForgeToolMetaTool } from '../../cognition/emergent/ForgeToolMetaTool.js';
import {
  FORGE_TRACE_CAPS,
  FORGE_TRACE_DELIVER,
  buildForgeTrace,
  forgeCallScope,
  newForgeCallRecord,
  settleForgeTrace,
  thrownReason,
  traceString,
} from '../../cognition/emergent/ForgeTrace.js';
import type {
  ForgeCallAuthor,
  ForgeCallRecord,
  ForgeTrace,
  KnownForgeTraceStage,
} from '../../cognition/emergent/ForgeTrace.js';
import { checkStepPermissions, type StepGate } from '../../cognition/emergent/StepGate.js';
import type { SelfImprovementToolDeps } from '../../cognition/emergent/EmergentCapabilityEngine.js';
import { createContentSafeConsole } from '../logging/contentSafeConsole.js';
import { gmiIdForLine } from '../logging/gmiIdForLine.js';

/** This module's fixed diagnostic origin; no runtime name enters telemetry. */
const console = createContentSafeConsole('tools');

/**
 * @class ToolOrchestrator
 * @implements {IToolOrchestrator}
 * @description The central component responsible for the comprehensive management of tools.
 * It orchestrates their registration, discovery, permission-based authorization, and execution,
 * acting as a crucial facade for higher-level system components like GMIs.
 */
export class ToolOrchestrator implements IToolOrchestrator {
  /**
   * A unique identifier for this ToolOrchestrator instance, useful for logging and telemetry.
   * @public
   * @readonly
   * @type {string}
   */
  public readonly orchestratorId: string;

  /**
   * Holds the resolved configuration for this orchestrator instance, merging defaults with user-provided settings.
   * @private
   * @type {Readonly<Required<ToolOrchestratorConfig>>}
   */
  private config!: Readonly<Required<ToolOrchestratorConfig>>;

  /**
   * An instance of the permission manager used to authorize tool calls.
   * @private
   * @type {IToolPermissionManager}
   */
  private permissionManager!: IToolPermissionManager;

  /**
   * An instance of the tool executor responsible for the actual invocation of tool logic.
   * @private
   * @type {ToolExecutor}
   */
  private toolExecutor!: ToolExecutor;

  /**
   * Optional human-in-the-loop manager used to gate risky tool executions.
   */
  private hitlManager?: IHumanInteractionManager;

  /**
   * The emergent capability engine instance, created when `emergentOptions.enabled` is true.
   * Manages runtime tool creation via the forge pipeline.
   * @private
   */
  private emergentEngine?: EmergentCapabilityEngine;
  /**
   * This orchestrator's own forge_tool, made with the engine. A call to it gets a forge record at its start, and the
   * orchestrator records the forge's trace when it ends the call before the tool runs.
   */
  private emergentForgeTool?: ForgeToolMetaTool;
  /** Removes this orchestrator's registration listener; set while forging is enabled. */
  private stopWatchingRegistrations?: () => void;
  /** Which forged tool owns the executable registered under each name (the newest wins). */
  private readonly emergentExecutables = new Map<string, string>();
  private emergentDiscoveryIndexer?: (tools: EmergentTool[]) => Promise<void>;

  /**
   * A flag indicating whether the orchestrator has been successfully initialized and is ready for operation.
   * @private
   * @type {boolean}
   */
  private isInitialized: boolean = false;

  /**
   * Default configuration values for the ToolOrchestrator.
   * These are applied if specific values are not provided during initialization, ensuring robust default behavior.
   * @private
   * @static
   * @readonly
   */
  private static readonly DEFAULT_CONFIG: Required<ToolOrchestratorConfig> = {
    orchestratorId: '',
    defaultToolCallTimeoutMs: 0,
    maxConcurrentToolCalls: 10,
    // tool arguments and outputs reach the console in development only; a host turns it on elsewhere by name
    logToolCalls: typeof process !== 'undefined' && process.env?.NODE_ENV === 'development',
    globalDisabledTools: [],
    toolRegistrySettings: {
      allowDynamicRegistration: true,
      persistRegistry: false,
      persistencePath: undefined,
    },
    hitl: {
      enabled: false,
      requireApprovalForSideEffects: true,
      defaultSideEffectsSeverity: 'high',
      approvalTimeoutMs: undefined,
      autoApproveWhenNoManager: false,
    },
    customParameters: {},
  };

  /**
   * Constructs a ToolOrchestrator instance.
   * The orchestrator is not operational until the `initialize` method has been successfully called.
   * An `orchestratorId` is generated upon construction.
   */
  constructor() {
    this.orchestratorId = `tool-orch-${uuidv4()}`;
    this.config = { ...ToolOrchestrator.DEFAULT_CONFIG, orchestratorId: this.orchestratorId };
  }

  /**
   * @inheritdoc
   */
  public async initialize(
    config: ToolOrchestratorConfig | undefined, // Can be undefined
    permissionManager: IToolPermissionManager,
    toolExecutor: ToolExecutor,
    initialTools?: ITool[],
    hitlManager?: IHumanInteractionManager,
    emergentOptions?: {
      /** Enable emergent capability creation. */
      enabled: boolean;
      /** Emergent settings to merge with the defaults; `selfImprovement` takes any part of its settings. */
      config?: EmergentConfigOverrides;
      /**
       * LLM text generation callback for the EmergentJudge.
       * When omitted the judge rejects all tools (safe fallback).
       */
      generateText?: (model: string, prompt: string) => Promise<string>;
      /** Optional persistent storage adapter for the emergent registry. */
      storageAdapter?: EmergentStorageAdapter;
      /**
       * Runtime hooks for the self-improvement tools (adapt_personality,
       * manage_skills, create_workflow, self_evaluate).
       *
       * Only used when `config.selfImprovement.enabled` is `true`.
       * When omitted and self-improvement is enabled, the engine still
       * attempts tool creation but any deps-dependent tools are skipped.
       */
      selfImprovementDeps?: SelfImprovementToolDeps;
      /**
       * Called once for every forge, after its outcome is final, with its trace: the forges the engine runs and the
       * calls to this orchestrator's own forge_tool that the orchestrator or the executor ends before the tool runs.
       * The promise it returns is awaited up to 1,000 ms; its synchronous work runs to its end before that bound
       * starts, and no timer cuts it short. A throw or rejection is caught and never changes the forge's result.
       */
      onForgeTrace?: (trace: ForgeTrace) => void | Promise<void>;
      /**
       * The provider the judge's `generateText` calls, written into each trace's provenance; absent means unknown. A
       * function is called as each review request is sent, so it names the provider that request went to.
       */
      judgeProviderId?: string | (() => string | undefined);
    }
  ): Promise<void> {
    if (this.isInitialized) {
      console.warn(
        `ToolOrchestrator (ID: ${this.orchestratorId}): Attempting to re-initialize an already initialized instance. Existing tools will be cleared and re-registered if provided.`
      );
      await this.shutdownRegisteredTools();
    }

    const baseConfig = { ...ToolOrchestrator.DEFAULT_CONFIG, orchestratorId: this.orchestratorId };
    this.config = Object.freeze({
      ...baseConfig,
      ...(config || {}), // Handle undefined config
      toolRegistrySettings: {
        ...baseConfig.toolRegistrySettings,
        ...(config?.toolRegistrySettings || {}),
      },
      hitl: {
        ...baseConfig.hitl,
        ...(config?.hitl || {}),
      },
    });

    if (!permissionManager) {
      throw new GMIError(
        'IToolPermissionManager dependency is required for ToolOrchestrator initialization.',
        GMIErrorCode.DEPENDENCY_ERROR,
        { orchestratorId: this.orchestratorId, missingDependency: 'IToolPermissionManager' }
      );
    }
    if (!toolExecutor) {
      throw new GMIError(
        'ToolExecutor dependency is required for ToolOrchestrator initialization.',
        GMIErrorCode.DEPENDENCY_ERROR,
        { orchestratorId: this.orchestratorId, missingDependency: 'ToolExecutor' }
      );
    }

    this.permissionManager = permissionManager;
    this.toolExecutor = toolExecutor;
    this.hitlManager = hitlManager;

    if (initialTools && initialTools.length > 0) {
      console.log(
        `ToolOrchestrator (ID: ${this.orchestratorId}): Registering ${initialTools.length} initial tool(s)...`
      );
      for (const tool of initialTools) {
        try {
          // Initial tools are part of bootstrapping and should be registered even if
          // dynamic registration is disabled. We also allow this while uninitialized.
          await this.registerInitialTool(tool);
        } catch (registrationError: any) {
          const errorMsg = `Failed to register initial tool '${tool.name || tool.id}': ${registrationError.message}`;
          console.error(
            `ToolOrchestrator (ID: ${this.orchestratorId}): ${errorMsg}`,
            registrationError
          );
        }
      }
    }

    // -----------------------------------------------------------------------
    // Emergent Capability Engine (optional: only when emergentOptions.enabled is true)
    // -----------------------------------------------------------------------
    if (emergentOptions?.enabled) {
      // The host's self-improvement settings are any part of the whole: each field it leaves unset keeps its default.
      const { selfImprovement: givenSelfImprovement, ...givenEmergentConfig } = emergentOptions.config ?? {};
      const selfImprovementConfig: SelfImprovementConfig | undefined = givenSelfImprovement
        ? resolveSelfImprovementConfig(givenSelfImprovement)
        : undefined;
      const emergentConfig: EmergentConfig = {
        ...DEFAULT_EMERGENT_CONFIG,
        ...givenEmergentConfig,
        ...(selfImprovementConfig ? { selfImprovement: selfImprovementConfig } : {}),
        enabled: true,
      };

      // ComposableToolBuilder — every step of a composed tool is a tool call
      // through this orchestrator's processToolCall, as the composed call's
      // caller (see buildStepGate).
      const stepGate = this.buildStepGate();
      const composableBuilder = new ComposableToolBuilder(stepGate);

      // EmergentJudge — wired to the provided generateText callback, or a
      // no-op stub that rejects all tools when no LLM is configured.
      const generateText: (model: string, prompt: string) => Promise<string> =
        emergentOptions.generateText ??
        (async () => {
          throw new Error('No LLM provider configured for the emergent judge.');
        });

      const judge = new EmergentJudge({
        judgeModel: emergentConfig.judgeModel,
        promotionModel: emergentConfig.promotionJudgeModel,
        generateText,
        providerId: emergentOptions.judgeProviderId,
      });

      const registry = new EmergentToolRegistry(emergentConfig, emergentOptions.storageAdapter);
      await registry.ensureSchema();

      // Assemble the engine.
      this.emergentEngine = new EmergentCapabilityEngine({
        config: emergentConfig,
        composableBuilder,
        judge,
        registry,
        stepGate,
        onForgeTrace: emergentOptions.onForgeTrace,
        onToolForged: async (tool, executable) => {
          await this.registerInitialTool(executable);
          // The executor holds one executable per name; the newest forged tool
          // of a name owns it.
          this.emergentExecutables.set(executable.name, tool.id);
        },
        onToolPromoted: async (tool) => {
          await this.emergentDiscoveryIndexer?.([tool]);
        },
        // Suspending or removing a forged tool takes its executable out of the
        // executor; before this hook was wired the tool stayed callable.
        onToolRemoved: async (tool) => {
          // Only this tool's own executable: a later tool of the same name
          // replaced it in the executor, and that one stays.
          if (this.emergentExecutables.get(tool.name) === tool.id) {
            this.emergentExecutables.delete(tool.name);
            await this.toolExecutor.unregisterTool(tool.name);
          }
        },
        // A forge that took a host tool's name and then took its own
        // executable out again (its composition reached itself) hands the
        // name back to the host's tool.
        onToolRestored: async (tool) => {
          await this.registerInitialTool(tool);
        },
      });

      // Create and register the forge_tool meta-tool.
      const forgeMetaTool = new ForgeToolMetaTool(this.emergentEngine);
      this.emergentForgeTool = forgeMetaTool;
      await this.registerInitialTool(forgeMetaTool);

      // A composition suspended for a missing or refused step is re-checked
      // when a tool with that name is registered, by any path.
      this.stopWatchingRegistrations?.();
      const executorEvents = this.toolExecutor as Partial<Pick<ToolExecutor, 'onToolRegistered'>>;
      if (typeof executorEvents.onToolRegistered === 'function') {
        this.stopWatchingRegistrations = executorEvents.onToolRegistered((toolName) => {
          const engine = this.emergentEngine;
          if (!engine) {
            return;
          }
          void engine.onHostToolRegistered(toolName).catch((error: unknown) => {
            console.warn(
              `ToolOrchestrator (ID: ${this.orchestratorId}): re-checking compositions after '${toolName}' was registered failed:`,
              error
            );
          });
        });
      }

      console.log(
        `ToolOrchestrator (ID: ${this.orchestratorId}): Emergent capability engine initialized. ` +
          `forge_tool meta-tool registered.`
      );

      // -----------------------------------------------------------------
      // Self-improvement tools (conditional on selfImprovement.enabled)
      // -----------------------------------------------------------------
      // Creates up to 4 tools: adapt_personality, manage_skills,
      // create_workflow, self_evaluate. Each tool is individually
      // try-caught inside the engine so missing modules are gracefully
      // skipped. Registration uses the same registerInitialTool path as
      // forge_tool above.
      if (emergentConfig.selfImprovement?.enabled && emergentOptions.selfImprovementDeps) {
        try {
          const selfImprovementTools =
            await this.emergentEngine.createSelfImprovementTools(
              emergentOptions.selfImprovementDeps,
            );

          for (const tool of selfImprovementTools) {
            await this.registerInitialTool(tool);
          }

          if (selfImprovementTools.length > 0) {
            console.log(
              `ToolOrchestrator (ID: ${this.orchestratorId}): Self-improvement tools registered: ` +
                `${selfImprovementTools.map((t) => t.name).join(', ')}.`
            );
          }
        } catch (selfImprovementError: any) {
          // Non-fatal — the agent operates without self-improvement.
          console.warn(
            `ToolOrchestrator (ID: ${this.orchestratorId}): Failed to create self-improvement tools: ` +
              `${selfImprovementError.message ?? selfImprovementError}`
          );
        }
      }
    }

    this.isInitialized = true;
    console.log(
      `ToolOrchestrator (ID: ${this.orchestratorId}) initialized. Registered tools: ${this.toolExecutor.listAvailableTools().length}. Logging tool calls: ${this.config.logToolCalls}.`
    );
  }

  private async registerInitialTool(tool: ITool): Promise<void> {
    if (
      !tool ||
      typeof tool.name !== 'string' ||
      !tool.name.trim() ||
      typeof tool.id !== 'string' ||
      !tool.id.trim()
    ) {
      throw new GMIError(
        "Tool registration failed: The provided tool object is invalid or missing required 'id' or 'name' properties.",
        GMIErrorCode.INVALID_ARGUMENT,
        { receivedToolDetails: { id: (tool as any)?.id, name: (tool as any)?.name } }
      );
    }

    if (
      this.config.globalDisabledTools?.includes(tool.name) ||
      this.config.globalDisabledTools?.includes(tool.id)
    ) {
      console.warn(
        `ToolOrchestrator (ID: ${this.orchestratorId}): Registering tool '${tool.name}' (ID: '${tool.id}'), but it is listed as globally disabled. It may not be executable.`
      );
    }

    await this.toolExecutor.registerTool(tool);
    console.log(
      `ToolOrchestrator (ID: ${this.orchestratorId}): Tool '${tool.name}' (ID: '${tool.id}', Version: ${tool.version || 'N/A'}) successfully registered.`
    );
  }

  private classifySideEffectCategory(tool: ITool): PendingAction['category'] {
    const raw = String(tool.category || '').toLowerCase();
    if (raw.includes('finance') || raw.includes('billing') || raw.includes('payment'))
      return 'financial';
    if (raw.includes('comm') || raw.includes('email') || raw.includes('sms'))
      return 'communication';
    if (
      raw.includes('file') ||
      raw.includes('storage') ||
      raw.includes('db') ||
      raw.includes('data')
    )
      return 'data_modification';
    if (raw.includes('network') || raw.includes('api') || raw.includes('web'))
      return 'external_api';
    if (raw.includes('system') || raw.includes('admin')) return 'system';
    return 'other';
  }

  /**
   * Ensures the ToolOrchestrator instance has been initialized before allowing operations.
   * @private
   * @throws {GMIError} if the orchestrator is not initialized (`GMIErrorCode.NOT_INITIALIZED`).
   */
  private ensureInitialized(): void {
    if (!this.isInitialized) {
      throw new GMIError(
        `ToolOrchestrator (ID: ${this.orchestratorId}) is not initialized. Please call the initialize() method with valid configuration and dependencies.`,
        GMIErrorCode.NOT_INITIALIZED,
        { component: 'ToolOrchestrator', orchestratorId: this.orchestratorId }
      );
    }
  }

  /**
   * @inheritdoc
   */
  public async registerTool(tool: ITool): Promise<void> {
    this.ensureInitialized();
    if (!this.config.toolRegistrySettings.allowDynamicRegistration) {
      throw new GMIError(
        'Dynamic tool registration is disabled by the current ToolOrchestrator configuration.',
        GMIErrorCode.PERMISSION_DENIED,
        { toolName: tool?.name, orchestratorId: this.orchestratorId }
      );
    }
    if (
      !tool ||
      typeof tool.name !== 'string' ||
      !tool.name.trim() ||
      typeof tool.id !== 'string' ||
      !tool.id.trim()
    ) {
      throw new GMIError(
        "Tool registration failed: The provided tool object is invalid or missing required 'id' or 'name' properties.",
        GMIErrorCode.INVALID_ARGUMENT,
        { receivedToolDetails: { id: tool?.id, name: tool?.name } }
      );
    }
    if (
      this.config.globalDisabledTools?.includes(tool.name) ||
      this.config.globalDisabledTools?.includes(tool.id)
    ) {
      console.warn(
        `ToolOrchestrator (ID: ${this.orchestratorId}): Registering tool '${tool.name}' (ID: '${tool.id}'), but it is listed as globally disabled. It may not be executable.`
      );
    }
    await this.toolExecutor.registerTool(tool);
    console.log(
      `ToolOrchestrator (ID: ${this.orchestratorId}): Tool '${tool.name}' (ID: '${tool.id}', Version: ${tool.version || 'N/A'}) successfully registered.`
    );
  }

  /**
   * @inheritdoc
   */
  public async unregisterTool(toolName: string): Promise<boolean> {
    this.ensureInitialized();
    if (!this.config.toolRegistrySettings.allowDynamicRegistration) {
      throw new GMIError(
        'Dynamic tool unregistration is disabled by the current ToolOrchestrator configuration.',
        GMIErrorCode.PERMISSION_DENIED,
        { toolName, orchestratorId: this.orchestratorId }
      );
    }
    const success = await this.toolExecutor.unregisterTool(toolName);
    if (success) {
      console.log(
        `ToolOrchestrator (ID: ${this.orchestratorId}): Tool '${toolName}' successfully unregistered.`
      );
    } else {
      console.warn(
        `ToolOrchestrator (ID: ${this.orchestratorId}): Attempted to unregister tool '${toolName}', but it was not found in the registry.`
      );
    }
    return success;
  }

  /**
   * @inheritdoc
   */
  public async getTool(toolName: string): Promise<ITool | undefined> {
    this.ensureInitialized();
    return this.toolExecutor.getTool(toolName);
  }

  /** @inheritdoc */
  public hasPersonaToolList(personaId: string): boolean {
    return this.permissionManager.hasPersonaToolList?.(personaId) ?? false;
  }

  /** @inheritdoc */
  public checkPersonaToolList(personaId: string, tool: Pick<ITool, 'id' | 'name'>): PermissionCheckResult {
    return this.permissionManager.checkPersonaToolList?.(personaId, tool) ?? { isAllowed: true };
  }

  /** Check the exact registration the caller will use, including any nested steps. */
  public async checkToolPermission(context: PermissionCheckContext): Promise<PermissionCheckResult> {
    this.ensureInitialized();
    const { tool } = context;
    const result = await this.permissionManager.isExecutionAllowed(context);
    if (!result.isAllowed) return result;
    const steps = (tool as EmergentExecutableTool).stepTools;
    return steps?.length ? this.checkStepPermissions(steps, context) : result;
  }

  /** A host can resolve a composition's steps in its own registry. */
  private checkStepPermissions(
    names: readonly string[],
    caller: Omit<PermissionCheckContext, 'tool'>,
  ): Promise<PermissionCheckResult> {
    return checkStepPermissions({
      resolve: (name) => this.toolExecutor.getTool(name),
      permissionManager: this.permissionManager,
      isDisabled: (tool) => Boolean(
        this.config.globalDisabledTools?.includes(tool.name) || this.config.globalDisabledTools?.includes(tool.id)
      ),
    }, names, caller);
  }

  /**
   * @inheritdoc
   */
  public async listAvailableTools(context?: {
    personaId?: string;
    personaCapabilities?: string[];
    userContext?: UserContext;
  }): Promise<ToolDefinitionForLLM[]> {
    this.ensureInitialized();
    const availableToolsLLM: ToolDefinitionForLLM[] = [];
    const activeTools = this.toolExecutor.listAvailableTools();
    const { personaId, personaCapabilities, userContext } = context ?? {};

    for (const toolSummary of activeTools) {
      const tool = await this.getTool(toolSummary.name);
      if (!tool) {
        continue;
      }

      if (
        this.config.globalDisabledTools?.includes(tool.name) ||
        this.config.globalDisabledTools?.includes(tool.id)
      ) {
        if (this.config.logToolCalls) {
          console.log(
            `ToolOrchestrator (ID: ${this.orchestratorId}): Tool '${tool.name}' (ID: '${tool.id}') skipped from listing as it is globally disabled.`
          );
        }
        continue;
      }

      if (personaId !== undefined) {
        try {
          const permissionResult = personaId && personaCapabilities && userContext
            ? await this.checkToolPermission({ tool, personaId, personaCapabilities, userContext })
            : this.checkPersonaToolList(personaId, tool);
          if (!permissionResult.isAllowed) {
            if (this.config.logToolCalls) {
              console.log(
                `ToolOrchestrator (ID: ${this.orchestratorId}): Tool '${tool.name}' filtered out for persona '${personaId}' due to permission policy. Reason: ${permissionResult.reason || 'N/A'}.`
              );
            }
            continue;
          }
        } catch (permissionError: any) {
          console.error(
            `ToolOrchestrator (ID: ${this.orchestratorId}): Error while evaluating permissions for tool '${tool.name}'.`,
            permissionError
          );
          continue;
        }
      }

      // Discovery tools have shorter descriptions that do not recommend another tool.
      const description = 'restrictedDescription' in tool && typeof tool.restrictedDescription === 'string' &&
        personaId !== undefined && this.hasPersonaToolList(personaId)
        ? tool.restrictedDescription : tool.description;
      availableToolsLLM.push({
        name: tool.name,
        description,
        inputSchema: tool.inputSchema as JSONSchemaObject,
        outputSchema: tool.outputSchema as JSONSchemaObject | undefined,
      });
    }

    return availableToolsLLM;
  }

  /**
   * Lists only the tools that appear in a CapabilityDiscoveryResult.
   * Filters the full tool registry to only include tools whose names
   * match capabilities in the Tier 1 or Tier 2 results.
   *
   * This dramatically reduces the tool list sent to the LLM,
   * preventing context rot from unused tool schemas.
   * The tools that came with the turn's own request stay beside what was found: discovery does not know them.
   */
  public async listDiscoveredTools(
    discoveryResult: import('../../cognition/discovery/types').CapabilityDiscoveryResult,
    context?: {
      personaId?: string;
      personaCapabilities?: string[];
      userContext?: UserContext;
    }
  ): Promise<ToolDefinitionForLLM[]> {
    this.ensureInitialized();

    // Collect tool names from Tier 1 and Tier 2 results
    const discoveredToolNames = new Set<string>();
    for (const item of discoveryResult.tier1) {
      if (item.capability.kind === 'tool') {
        discoveredToolNames.add(item.capability.name);
      }
    }
    for (const item of discoveryResult.tier2) {
      if (item.capability.kind === 'tool') {
        discoveredToolNames.add(item.capability.name);
      }
    }

    // Always include the discovery meta-tools
    discoveredToolNames.add('discover_capabilities');
    discoveredToolNames.add('load_capability_extension');

    // Get all available tools and filter to discovered ones
    const allTools = await this.listAvailableTools(context);
    const found = allTools.filter((tool) => discoveredToolNames.has(tool.name));
    if (found.length === 0) return found;
    return allTools.filter((tool) => found.includes(tool) || this.toolExecutor.cameWithRequest(tool.name));
  }

  /**
   * The gate composed tools and workflows run their steps through: each step
   * is a tool call through processToolCall, as the composed call's caller,
   * with the instance the pipeline checked, so it meets the disabled list,
   * the permission check, the approval and argument validation that a direct
   * call meets. The orchestrator's refusals reach the step's result as
   * `details.code` (permission_denied, step_disabled, approval_rejected,
   * approval_unavailable, approval_failed, step_replaced, step_aborted), with
   * the orchestrator's own code kept as `orchestratorCode`. A step is not a
   * call the model requested, so the output guardrails that evaluate tool
   * calls never judge it: they judge the composed tool's own call.
   *
   * A step of a composed call that carries `callerTurn.dispatch` (a call
   * made through a view of this orchestrator, such as a launched seat's)
   * runs through it, with that `callerTurn` on its request: the step meets
   * the view's tool names, hooks and approval gate, then this orchestrator's
   * checks, as a direct call through the view does. A composed call with no
   * `callerTurn` runs its steps through this orchestrator's own
   * processToolCall.
   */
  private buildStepGate(): StepGate {
    return {
      resolve: (name) => this.toolExecutor.getTool(name),
      sharedByRequests: (name) => this.toolExecutor.cameWithRequest(name),
      checkPermissions: (names, context) => this.checkStepPermissions(names, {
        personaId: context.personaId,
        personaCapabilities: context.personaCapabilities ?? [],
        gmiId: context.gmiId,
        userContext: context.userContext,
      }),
      run: async (step, args, context, signal) => {
        const request: ToolExecutionRequestDetails = {
          toolCallRequest: { id: `step-${uuidv4()}`, name: step.name, arguments: args },
          gmiId: context.gmiId,
          personaId: context.personaId,
          personaCapabilities: context.personaCapabilities ?? [],
          userContext: context.userContext,
          correlationId: context.correlationId,
          sessionData: context.sessionData,
          tool: step,
          ...(signal ? { signal } : {}),
          // A composed call that came through a view (a launched seat's, a
          // gmi() agent's tool hook) carries that view's turn: each step runs
          // through the view's own processToolCall, so it meets the view's
          // names, hooks and gate as a direct call does, and so do a nested
          // composition's steps in turn.
          ...(context.callerTurn ? { callerTurn: context.callerTurn } : {}),
        };
        const dispatch = context.callerTurn?.dispatch;
        const result = dispatch ? await dispatch(request) : await this.processToolCall(request);
        const effects = result.effects ? { effects: result.effects } : {};
        if (!result.isError) {
          return { success: true, output: result.output, ...effects };
        }
        const errorDetails = (result.errorDetails ?? {}) as {
          message?: string;
          code?: string;
          reason?: string;
          details?: Record<string, unknown>;
        };
        const code = stepCodeFor(errorDetails.code, errorDetails.reason);
        // A code inside the step tool's own details is a nested composition's
        // refusal of one of its steps: it moves to innerCode, so only that
        // composition is suspended, not this one.
        const { code: innerCode, ...stepDetails } = (errorDetails.details ?? {}) as Record<string, unknown>;
        return {
          success: false,
          error: errorDetails.message ?? `Step tool "${step.name}" failed.`,
          details: {
            ...stepDetails,
            ...(innerCode !== undefined ? { innerCode } : {}),
            ...(code ? { code } : {}),
            ...(errorDetails.code ? { orchestratorCode: errorDetails.code } : {}),
          },
          ...effects,
        };
      },
    };
  }

  /**
   * The refusal a tool names for a call before the approval gate ({@link ITool.refusalBeforeApproval}), read with the
   * context the executor would give the call. A tool without the method, or one whose method throws, names none, and
   * the call is gated as before.
   */
  private refusalBeforeApproval(tool: ITool, requestDetails: ToolExecutionRequestDetails): ToolExecutionResult | undefined {
    if (typeof tool.refusalBeforeApproval !== 'function') return undefined;
    const { toolCallRequest, gmiId, personaId, personaCapabilities, userContext, correlationId, sessionData, signal } = requestDetails;
    let args: Record<string, any> = {};
    try {
      const raw = toolCallRequest.arguments as unknown;
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, any>;
    } catch {
      // Arguments that do not parse name no refusal here; the executor reports them.
      return undefined;
    }
    const context: ToolExecutionContext = {
      gmiId,
      personaId,
      userContext,
      ...(correlationId ? { correlationId } : {}),
      ...(sessionData ? { sessionData } : {}),
      ...(personaCapabilities ? { personaCapabilities } : {}),
      ...(signal ? { signal } : {}),
      ...(requestDetails.callerTurn ? { callerTurn: requestDetails.callerTurn } : {}),
      ...(requestDetails.callerModel ? { callerModel: requestDetails.callerModel } : {}),
    };
    try {
      const refusal = tool.refusalBeforeApproval(args, context);
      return refusal && refusal.success === false ? refusal : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * @inheritdoc
   */
  public async processToolCall(
    requestDetails: ToolExecutionRequestDetails
  ): Promise<ToolCallResult> {
    this.ensureInitialized();
    const { toolCallRequest, gmiId, personaId, personaCapabilities, userContext, signal } = requestDetails;

    // Check if toolCallRequest and toolCallRequest.name are valid
    if (!toolCallRequest || !toolCallRequest.name || typeof toolCallRequest.name !== 'string') {
      const errorMsg = "Invalid ToolCallRequest: 'name' is missing or not a string.";
      console.error(`ToolOrchestrator (ID: ${this.orchestratorId}): ${errorMsg}`, this.config.logToolCalls ? { requestDetails } : { personaId: requestDetails?.personaId });
      return {
        toolCallId: toolCallRequest?.id || `invalid-call-${uuidv4()}`,
        toolName: 'unknown',
        output: null,
        isError: true,
        errorDetails: { message: errorMsg, code: GMIErrorCode.VALIDATION_ERROR },
      };
    }
    const toolName = toolCallRequest.name;
    const llmProvidedCallId = toolCallRequest.id;
    // A call to this orchestrator's own forge_tool is a forge from its start: its record holds the forge's id and
    // start time, and every layer inside (forge_tool, the engine) records the forge under it.
    const forgeRecord = this.ownForgeRecord(requestDetails, toolName);
    // With logToolCalls off, the lines of an own forge call that would print a reason or an error print fixed words:
    // the text stays in the tool result and in the forge's trace, where a host reads it.
    const quietForge = forgeRecord !== undefined && this.config.logToolCalls !== true;
    /** Records an own forge call's trace for a stage the orchestrator ended, then hands back the result as it is. */
    const ended = async (result: ToolCallResult, stage: KnownForgeTraceStage): Promise<ToolCallResult> => {
      if (forgeRecord) {
        await this.traceOwnForgeEnd(forgeRecord, requestDetails, stage, result.errorDetails?.message ?? null);
      }
      return result;
    };

    const logPrefix = `ToolOrchestrator (ID: ${this.orchestratorId}, GMI: ${gmiIdForLine(gmiId)}, Persona: ${personaId}, LLMCallID: ${llmProvidedCallId}, Tool: ${toolName}):`;
    /** The refusal of a call whose stop came before it was delegated (its turn stopped, or its time ran out): nothing ran. */
    const stopped = (): ToolCallResult => {
      const errorMsg = `step_aborted: the call to '${toolName}' was stopped before it ran (its turn stopped or its time ran out); nothing ran.`;
      console.warn(`${logPrefix} ${errorMsg}`);
      return {
        toolCallId: llmProvidedCallId,
        toolName,
        output: null,
        isError: true,
        errorDetails: { message: errorMsg, code: 'STEP_ABORTED' },
      };
    };

    if (this.config.logToolCalls) {
      const argsPreview =
        JSON.stringify(toolCallRequest.arguments).substring(0, 200) +
        (JSON.stringify(toolCallRequest.arguments).length > 200 ? '...' : '');
      console.log(`${logPrefix} Received tool call request. Arguments preview: ${argsPreview}`);
    }

    if (this.config.globalDisabledTools?.includes(toolName)) {
      const errorMsg = `Attempted to execute globally disabled tool '${toolName}'. Execution denied.`;
      console.warn(`${logPrefix} ${errorMsg}`);
      return ended(
        {
          toolCallId: llmProvidedCallId,
          toolName,
          output: null,
          isError: true,
          errorDetails: {
            message: errorMsg,
            code: GMIErrorCode.PERMISSION_DENIED,
            reason: 'Tool is globally disabled.',
          },
        },
        'orchestrator_refused',
      );
    }

    // A composed step arrives with the instance its pipeline checked; every
    // check below is about that instance, and the call is refused before
    // delegation when the name no longer resolves to it.
    const resolvedForStep = requestDetails.tool;
    const tool = resolvedForStep ?? (await this.getTool(toolName));
    if (!tool) {
      const errorMsg = `Tool '${toolName}' not found in orchestrator's tool registry.`;
      console.error(`${logPrefix} ${errorMsg}`);
      return {
        toolCallId: llmProvidedCallId,
        toolName,
        output: null,
        isError: true,
        errorDetails: { message: errorMsg, code: GMIErrorCode.TOOL_NOT_FOUND },
      };
    }

    if (
      this.config.globalDisabledTools?.includes(tool.name) ||
      this.config.globalDisabledTools?.includes(tool.id)
    ) {
      const errorMsg = `Attempted to execute globally disabled tool '${toolName}' (ID: '${tool.id}'). Execution denied.`;
      console.warn(`${logPrefix} ${errorMsg}`);
      return ended(
        {
          toolCallId: llmProvidedCallId,
          toolName,
          output: null,
          isError: true,
          errorDetails: {
            message: errorMsg,
            code: GMIErrorCode.PERMISSION_DENIED,
            reason: 'Tool is globally disabled.',
          },
        },
        'orchestrator_refused',
      );
    }

    const permissionContext: PermissionCheckContext = {
      tool,
      personaId,
      personaCapabilities,
      userContext,
      gmiId,
    };
    let permissionResult: PermissionCheckResult;
    try {
      permissionResult = await this.checkToolPermission(permissionContext);
    } catch (permError: any) {
      const errorMsg = `An unexpected error occurred during permission check for tool '${toolName}'.`;
      if (quietForge) {
        console.error(`${logPrefix} ${errorMsg}`);
      } else {
        console.error(`${logPrefix} ${errorMsg}`, permError);
      }
      const wrappedError = createGMIErrorFromError(
        permError,
        GMIErrorCode.PERMISSION_DENIED,
        undefined,
        errorMsg
      );
      return ended(
        {
          toolCallId: llmProvidedCallId,
          toolName,
          output: null,
          isError: true,
          // The model reads this. It gets neither the person's context nor the error's details.
          errorDetails: { message: wrappedError.message, code: wrappedError.code, details: { toolName, personaId } },
        },
        'permission_check_failed',
      );
    }

    if (!permissionResult.isAllowed) {
      const deniedWords = `Permission denied by ToolPermissionManager for tool '${toolName}'.`;
      const errorMsg = permissionResult.reason || deniedWords;
      if (quietForge) {
        console.warn(`${logPrefix} ${deniedWords}`);
      } else {
        console.warn(`${logPrefix} ${errorMsg}`, permissionResult.details);
      }
      return ended(
        {
          toolCallId: llmProvidedCallId,
          toolName,
          output: null,
          isError: true,
          errorDetails: {
            message: errorMsg,
            code: GMIErrorCode.PERMISSION_DENIED,
            details: permissionResult.details,
          },
        },
        'orchestrator_refused',
      );
    }

    // A call whose stop has already come (the next call of a turn that stopped, a step its composed call or workflow
    // reached after the stop) is refused here, after its checks and before its approval, so no one is asked about a
    // call that cannot run; a stop that comes while the approval is pending ends the wait and refuses the call, below.
    if (signal?.aborted) {
      return ended(stopped(), 'orchestrator_refused');
    }

    // Optional HITL gating for side-effect tools.
    const hitlConfig = this.config.hitl;
    const requiresSideEffectsApproval =
      Boolean(hitlConfig?.enabled) &&
      (hitlConfig?.requireApprovalForSideEffects ?? true) &&
      tool.hasSideEffects === true &&
      // A composed tool's side-effecting steps are each asked when they run,
      // through the step gate; asking at the composed call too would ask twice.
      (tool as { emergentMode?: string }).emergentMode !== 'compose';

    // A call the tool refuses whatever a human would answer (a self-modification tool on a turn the learning layer
    // refuses) is answered with that refusal, so no one is asked to approve a call that cannot act.
    const refusedBeforeApproval = requiresSideEffectsApproval ? this.refusalBeforeApproval(tool, requestDetails) : undefined;
    if (refusedBeforeApproval) {
      console.warn(`${logPrefix} Tool '${toolName}' refused the call before the approval gate: ${refusedBeforeApproval.error ?? 'refused'}`);
      return ended(
        {
          toolCallId: llmProvidedCallId,
          toolName,
          output: null,
          isError: true,
          errorDetails: {
            message: refusedBeforeApproval.error || `Tool '${toolName}' refused the call.`,
            details: refusedBeforeApproval.details,
          },
        },
        'refused_before_approval',
      );
    }

    if (requiresSideEffectsApproval) {
      if (!this.hitlManager) {
        const autoApprove = Boolean(hitlConfig?.autoApproveWhenNoManager);
        if (!autoApprove) {
          const errorMsg = `Tool '${toolName}' has side effects and requires approval, but no HITL manager is configured.`;
          console.warn(`${logPrefix} ${errorMsg}`);
          return ended(
            {
              toolCallId: llmProvidedCallId,
              toolName,
              output: null,
              isError: true,
              errorDetails: {
                message: errorMsg,
                code: GMIErrorCode.PERMISSION_DENIED,
                reason: 'HITL manager missing',
                details: { hitlEnabled: true, toolHasSideEffects: true },
              },
            },
            'orchestrator_refused',
          );
        }
      } else {
        // The tool's id is in the action id: an approval is for this
        // registration, and the call runs only that registration (checked
        // before delegation below).
        const actionId = `tool:${gmiId}:${personaId}:${toolName}:${tool.id}:${llmProvidedCallId || uuidv4()}`;
        const severity = (hitlConfig?.defaultSideEffectsSeverity ?? 'high') as ActionSeverity;

        const argsPreview = (() => {
          try {
            const raw = JSON.stringify(toolCallRequest.arguments);
            return raw.length > 800 ? raw.slice(0, 800) + '...' : raw;
          } catch {
            return '[unserializable args]';
          }
        })();

        const pending: PendingAction = {
          actionId,
          description: `Execute tool '${toolName}' (side effects)`,
          severity,
          category: this.classifySideEffectCategory(tool),
          agentId: personaId,
          context: {
            toolName: tool.name,
            toolId: tool.id,
            toolCategory: tool.category,
            toolRequiredCapabilities: tool.requiredCapabilities,
            argsPreview,
            userContext: { userId: userContext?.userId },
            gmiId,
            personaId,
            llmProvidedCallId,
            // An own forge call's justification, beside the preview that can cut it off, up to the trace's cap for it.
            ...(forgeRecord ? approvalJustification(requestDetails) : {}),
          },
          reversible: false,
          requestedAt: new Date(),
          timeoutMs: hitlConfig?.approvalTimeoutMs,
        };

        if (this.config.logToolCalls) {
          console.log(
            `${logPrefix} Awaiting human approval (actionId='${actionId}', severity='${severity}').`
          );
        }

        try {
          const asked = this.hitlManager.requestApproval(pending);
          const decision = await (signal ? untilAborted(asked, signal) : asked);
          const approved = decision?.approved;
          if (typeof approved !== 'boolean') {
            throw new Error('the approval manager returned a malformed decision: approved must be a boolean');
          }
          if (!approved) {
            const rejectedWords = `Human rejected tool '${toolName}'.`;
            const errorMsg = decision.rejectionReason || rejectedWords;
            console.warn(`${logPrefix} ${quietForge ? rejectedWords : errorMsg}`);
            // A decision the system made (an approval that timed out under autoRejectOnTimeout) is nobody's denial.
            const decidedBySystem = readSafely(() => decision.decidedBy) === 'system';
            return ended(
              {
                toolCallId: llmProvidedCallId,
                toolName,
                output: null,
                isError: true,
                errorDetails: {
                  message: errorMsg,
                  code: GMIErrorCode.PERMISSION_DENIED,
                  reason: 'HITL rejected',
                  details: decision,
                },
              },
              decidedBySystem ? 'approval_timed_out' : 'human_denied',
            );
          }
        } catch (hitlError: any) {
          // The turn stopped while the approval was pending. A yes that comes later runs nothing.
          if (signal?.aborted) return ended(stopped(), 'orchestrator_refused');
          const errorMsg = `Approval request failed: ${hitlError?.message ?? String(hitlError)}`;
          console.warn(`${logPrefix} ${quietForge ? 'Approval request failed.' : errorMsg}`);
          return ended(
            {
              toolCallId: llmProvidedCallId,
              toolName,
              output: null,
              isError: true,
              errorDetails: {
                message: errorMsg,
                code: GMIErrorCode.PERMISSION_DENIED,
                reason: 'HITL error',
              },
            },
            'approval_failed',
          );
        }
      }
    }

    if (this.config.logToolCalls) {
      console.log(
        `${logPrefix} Permissions granted for tool '${toolName}'. Delegating execution to ToolExecutor.`
      );
    }

    if (signal?.aborted) {
      return ended(stopped(), 'orchestrator_refused');
    }
    // Every call runs the instance its checks and approval were for: a
    // composed step the one its pipeline checked, a direct call the one
    // resolved when the call began. A registration that replaces the name
    // meanwhile (while an approval is pending, say) is refused. No await
    // between this check and the executor's own lookup of the name, which
    // happens synchronously when executeTool is entered.
    if (this.toolExecutor.getTool(toolName) !== tool) {
      const errorMsg = resolvedForStep
        ? `step_replaced: the tool registered as '${toolName}' changed after it was checked; nothing ran.`
        : `tool_replaced: the tool registered as '${toolName}' is not the one this call's checks and approval were for (it was replaced or unregistered meanwhile); nothing ran.`;
      console.warn(`${logPrefix} ${errorMsg}`);
      return ended(
        {
          toolCallId: llmProvidedCallId,
          toolName,
          output: null,
          isError: true,
          errorDetails: { message: errorMsg, code: resolvedForStep ? 'STEP_REPLACED' : 'TOOL_REPLACED' },
        },
        'orchestrator_refused',
      );
    }

    let coreExecutorResult: ToolExecutionResult;
    try {
      // the executor's console lines follow this orchestrator's setting for this call (another orchestrator may share the executor)
      // The permission manager allowed this call above, capabilities included, so the executor does not ask again.
      const executorRequest: ToolExecutionRequestDetails = {
        ...requestDetails,
        logToolCalls: this.config.logToolCalls === true,
        timeoutMs: this.config.defaultToolCallTimeoutMs,
        permissionChecked: true,
      };
      // An own forge call runs in its record's scope, so forge_tool takes the record this call started with. The
      // executor is still entered synchronously: forgeCallScope.run calls its function at once.
      coreExecutorResult = await (forgeRecord
        ? forgeCallScope.run(forgeRecord, () => this.toolExecutor.executeTool(executorRequest))
        : this.toolExecutor.executeTool(executorRequest));
    } catch (executorPipelineError: any) {
      const errorMsg = `Critical error within ToolExecutor's internal pipeline while processing '${toolName}'. This is not an error from the tool's execute method itself.`;
      if (quietForge) {
        console.error(`${logPrefix} ${errorMsg}`);
      } else {
        console.error(`${logPrefix} ${errorMsg}`, executorPipelineError);
      }
      // An own forge call whose forge_tool recorded nothing: the executor's pipeline threw around it.
      if (forgeRecord && forgeRecord.trace === undefined) {
        await this.traceOwnForgeEnd(forgeRecord, requestDetails, 'thrown', thrownReason(executorPipelineError));
      }
      // The failure's details go into the tool message the model receives and into the trace, both serialised: the
      // request's facts, without the live objects a call carries (the calling turn's budget, gate, names and hooks, its
      // stop, the resolved tool instance), the session data its caller supplied, which can hold any value, or the model
      // that answered the call's step, which nothing the model reads carries.
      const { callerTurn: _callerTurn, signal: _signal, tool: _tool, sessionData: _sessionData, callerModel: _callerModel, ...requestFacts } = requestDetails;
      const wrappedError = createGMIErrorFromError(
        executorPipelineError,
        GMIErrorCode.TOOL_EXECUTION_FAILED,
        requestFacts,
        errorMsg
      );
      return {
        toolCallId: llmProvidedCallId,
        toolName,
        output: null,
        isError: true,
        errorDetails: {
          message: wrappedError.message,
          code: wrappedError.code,
          details: wrappedError.details,
        },
      };
    }

    if (this.config.logToolCalls) {
      const outputPreview = coreExecutorResult.output
        ? JSON.stringify(coreExecutorResult.output).substring(0, 150) +
          (JSON.stringify(coreExecutorResult.output).length > 150 ? '...' : '')
        : 'N/A';
      console.log(
        `${logPrefix} Tool '${toolName}' execution completed by executor. Success: ${coreExecutorResult.success}. Output Preview: ${outputPreview}. Error: ${coreExecutorResult.error || 'N/A'}`
      );
    }

    const callResult: ToolCallResult = {
      toolCallId: llmProvidedCallId,
      toolName: toolName,
      output: coreExecutorResult.success ? coreExecutorResult.output : null,
      ...(coreExecutorResult.awaitsHost && tool.runBy === 'host' && requestDetails.handToHost ? { awaitsHost: true, hostArguments: coreExecutorResult.hostArguments } : {}),
      isError: !coreExecutorResult.success,
      errorDetails: !coreExecutorResult.success
        ? {
            message:
              coreExecutorResult.error ||
              `Tool '${toolName}' reported failure without a specific error message.`,
            ...(coreExecutorResult.details?.code === GMIErrorCode.TIMEOUT ? { code: GMIErrorCode.TIMEOUT } : {}),
            details: coreExecutorResult.details,
          }
        : undefined,
      ...(coreExecutorResult.effects ? { effects: coreExecutorResult.effects } : {}),
    };
    // An own forge call that failed before forge_tool took its record: the executor refused it before `execute` (its
    // argument parse or its schema check), and nothing inside recorded the forge.
    if (forgeRecord && !coreExecutorResult.success && !forgeRecord.seen && forgeRecord.trace === undefined) {
      const refusal = executorRefusal(callResult.errorDetails?.message ?? '', coreExecutorResult.details);
      await this.traceOwnForgeEnd(forgeRecord, requestDetails, 'schema_check', refusal.reason, refusal.args);
    }
    return callResult;
  }

  /**
   * Records a call that a turn's tool-call gate refused before {@link processToolCall}: a forge trace with the stage
   * `guardrail_refused`, the refusal's reason as its reason, for a call to this orchestrator's own forge_tool, handed
   * to the engine's `onForgeTrace` once; nothing for any other call. Never throws.
   *
   * @param requestDetails - The refused call, as processToolCall would have received it.
   * @param refusal - Why the gate refused it.
   */
  public async recordRefusedToolCall(
    requestDetails: ToolExecutionRequestDetails,
    refusal: GMIToolCallRefusal,
  ): Promise<void> {
    try {
      const toolName = readSafely(() => requestDetails.toolCallRequest.name);
      if (!this.isInitialized || typeof toolName !== 'string') {
        return;
      }
      const record = this.ownForgeRecord(requestDetails, toolName);
      if (record) {
        await this.traceOwnForgeEnd(record, requestDetails, 'guardrail_refused', readSafely(() => refusal.reason) ?? null);
      }
    } catch {
      // A trace that cannot be recorded changes nothing about the refused call.
    }
  }

  /**
   * The forge record of a call to this orchestrator's own forge_tool, made at the call's start; undefined for every
   * other call. The request's author is the call's model when the call names it (`callerModel`: the model that answered
   * the call's step, or the model the step asked for, labelled `requested`), else a model whose provider and model are
   * unknown: a model called forge_tool, so the request is model-written.
   */
  private ownForgeRecord(requestDetails: ToolExecutionRequestDetails, toolName: string): ForgeCallRecord | undefined {
    const forgeTool = this.emergentForgeTool;
    if (forgeTool === undefined || (requestDetails.tool ?? this.toolExecutor.getTool(toolName)) !== forgeTool) {
      return undefined;
    }
    const record = newForgeCallRecord();
    record.author = answeringModelAuthor(requestDetails);
    return record;
  }

  /**
   * Builds the trace of an own forge call the orchestrator ended, keeps it on the call's record and hands it to the
   * engine's `onForgeTrace` once. Never throws.
   *
   * @param record - The call's forge record.
   * @param requestDetails - The call as the orchestrator received it.
   * @param stage - Where the call ended.
   * @param reason - The refusal's or error's text, or the thrown value.
   * @param args - The arguments the trace keeps; the call's arguments, parsed when they arrived as JSON text, by default.
   */
  private async traceOwnForgeEnd(
    record: ForgeCallRecord,
    requestDetails: ToolExecutionRequestDetails,
    stage: KnownForgeTraceStage,
    reason: unknown,
    args: unknown = forgeCallArguments(requestDetails),
  ): Promise<void> {
    const trace = buildForgeTrace({
      record,
      recordedBy: 'orchestrator',
      via: 'forge_tool',
      stage,
      reason,
      args,
      ...forgeCallIds(requestDetails),
    });
    const engine = this.emergentEngine;
    await settleForgeTrace(record, trace, engine ? (kept) => engine[FORGE_TRACE_DELIVER](kept) : undefined);
  }

  // --------------------------------------------------------------------------
  // EMERGENT CAPABILITY HELPERS
  // --------------------------------------------------------------------------

  /**
   * Returns the underlying emergent capability engine instance, or
   * `undefined` if emergent capabilities were not enabled at initialization.
   *
   * Callers can use this to access engine methods like `getSessionTools()`,
   * `getAgentTools()`, or `checkPromotion()` that are not exposed through
   * the orchestrator's own API.
   *
   * @returns The engine instance, or `undefined`.
   */
  public getEmergentEngine(): EmergentCapabilityEngine | undefined {
    return this.emergentEngine;
  }

  /**
   * Clean up all emergent session-scoped tools for a given session.
   *
   * Delegates to the emergent engine's `cleanupSession()` method. This should
   * be called when a conversation/session ends to free session-tier tools.
   *
   * No-op if emergent capabilities are not enabled.
   *
   * @param sessionId - The session identifier to clean up.
   */
  public cleanupEmergentSession(sessionId: string): void {
    if (this.emergentEngine) {
      const removedTools = this.emergentEngine.cleanupSession(sessionId);
      void Promise.allSettled(
        removedTools.map((tool) => {
          if (this.emergentExecutables.get(tool.name) !== tool.id) {
            return Promise.resolve(false);
          }
          this.emergentExecutables.delete(tool.name);
          // Through the executor, as onToolRemoved does: this cleanup is the
          // library's own and does not depend on allowDynamicRegistration.
          return this.toolExecutor.unregisterTool(tool.name);
        }),
      );
      console.log(
        `ToolOrchestrator (ID: ${this.orchestratorId}): Cleaned up an emergent session.`
      );
    }
  }

  /**
   * Register a dynamically forged emergent tool with the orchestrator so the
   * agent can use it in subsequent turns within the same session.
   *
   * This is the bridge between the emergent capability engine (which
   * stores tool metadata) and the `ToolOrchestrator` (which the LLM
   * tool-call pipeline queries). After forge_tool produces a new tool, call
   * this method to make it appear in `listAvailableTools()`.
   *
   * @param tool - An `ITool` instance wrapping the emergent tool.
   */
  public async registerForgedTool(tool: ITool): Promise<void> {
    this.ensureInitialized();
    await this.registerInitialTool(tool);
    console.log(
      `ToolOrchestrator (ID: ${this.orchestratorId}): Forged tool '${tool.name}' registered dynamically.`
    );
  }

  public setEmergentDiscoveryIndexer(indexer: (tools: EmergentTool[]) => Promise<void>): void {
    this.emergentDiscoveryIndexer = indexer;
  }

  /**
   * Dynamically load an extension at runtime and register its tools.
   *
   * Used by the discovery engine when the agent encounters a request
   * outside its loaded toolset. The extension is loaded for the current
   * session only — it does not persist to config.
   *
   * @param extensionId - The extension ID from the tool catalog (e.g., 'omdb').
   * @returns The names of newly registered tools, or empty array on failure.
   */
  public async loadExtensionAtRuntime(extensionId: string): Promise<string[]> {
    this.ensureInitialized();
    const logPrefix = `ToolOrchestrator (ID: ${this.orchestratorId})`;

    try {
      const registry = await import('@framers/agentos-extensions-registry');
      const catalog: Array<{
        name: string;
        createPack?: (context: import('@framers/agentos-extensions-registry').RegistryOptions & Record<string, unknown>) => Promise<unknown> | unknown;
        [key: string]: unknown;
      }> = (registry.TOOL_CATALOG as any[]) ?? [];
      const entry = catalog.find((e) => e.name === extensionId);

      if (!entry) {
        console.warn(
          `${logPrefix}: Runtime load — extension "${extensionId}" not found in catalog.`
        );
        return [];
      }

      if (!entry.createPack) {
        console.warn(
          `${logPrefix}: Runtime load — extension "${extensionId}" has no createPack factory.`
        );
        return [];
      }

      const envMap: Record<string, { envVar: string }> = (registry.SECRET_ENV_MAP as any) ?? {};

      const pack: any = await entry.createPack({
        options: {},
        getSecret: (id: string) => {
          const mapping = envMap[id];
          return mapping ? process.env[mapping.envVar] : undefined;
        },
        logger: console,
      } as any);

      if (!pack?.descriptors) return [];

      const registered: string[] = [];
      for (const desc of pack.descriptors as Array<{ kind?: string; id: string; payload?: ITool }>) {
        if (desc.kind === 'tool' && desc.payload) {
          await this.registerTool(desc.payload);
          registered.push(desc.payload.name ?? desc.id);
        }
      }

      if (typeof pack.onActivate === 'function') {
        await pack.onActivate({ logger: console });
      }

      if (registered.length > 0) {
        console.log(
          `${logPrefix}: Runtime loaded "${extensionId}": ${registered.join(', ')}.`
        );
      }

      return registered;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(
        `${logPrefix}: Runtime load failed for "${extensionId}": ${msg}`
      );
      return [];
    }
  }

  /**
   * @inheritdoc
   */
  public async checkHealth(): Promise<{ isHealthy: boolean; details?: any }> {
    this.ensureInitialized();
    let pmHealth = {
      isHealthy: true,
      details:
        'ToolPermissionManager: Health not explicitly checked or no checkHealth method available.',
    };
    if (
      this.permissionManager &&
      typeof (this.permissionManager as any).checkHealth === 'function'
    ) {
      try {
        pmHealth = await (this.permissionManager as any).checkHealth();
      } catch (e: any) {
        pmHealth = {
          isHealthy: false,
          details: `Failed to retrieve ToolPermissionManager health: ${e.message}`,
        };
      }
    }

    let execHealth = {
      isHealthy: true,
      details: 'ToolExecutor: Health not explicitly checked or no checkHealth method available.',
    };
    if (this.toolExecutor && typeof (this.toolExecutor as any).checkHealth === 'function') {
      try {
        execHealth = await (this.toolExecutor as any).checkHealth();
      } catch (e: any) {
        execHealth = {
          isHealthy: false,
          details: `Failed to retrieve ToolExecutor health: ${e.message}`,
        };
      }
    }

    const isOverallHealthy = this.isInitialized && pmHealth.isHealthy && execHealth.isHealthy;
    return {
      isHealthy: isOverallHealthy,
      details: {
        orchestratorId: this.orchestratorId,
        status: this.isInitialized ? 'INITIALIZED' : 'NOT_INITIALIZED',
        registeredToolCount: this.toolExecutor.listAvailableTools().length,
        configSnapshot: {
          logToolCalls: this.config.logToolCalls,
          allowDynamicRegistration: this.config.toolRegistrySettings.allowDynamicRegistration,
          globalDisabledToolsCount: this.config.globalDisabledTools.length,
        },
        permissionManagerStatus: pmHealth,
        toolExecutorStatus: execHealth,
      },
    };
  }

  /**
   * Shuts down all registered tools that implement the `shutdown` method.
   * Prefers using `ToolExecutor.shutdownAllTools()` if available.
   * @private
   * @async
   */
  private async shutdownRegisteredTools(): Promise<void> {
    console.log(
      `ToolOrchestrator (ID: ${this.orchestratorId}): Initiating shutdown for registered tools via ToolExecutor.`
    );
    if (this.toolExecutor && typeof this.toolExecutor.shutdownAllTools === 'function') {
      try {
        await this.toolExecutor.shutdownAllTools();
        console.log(
          `ToolOrchestrator (ID: ${this.orchestratorId}): ToolExecutor successfully completed shutdownAllTools.`
        );
      } catch (e: any) {
        console.error(
          `ToolOrchestrator (ID: ${this.orchestratorId}): Error during ToolExecutor.shutdownAllTools: ${e.message}`,
          e
        );
      }
    }
  }

  /**
   * @inheritdoc
   */
  public async shutdown(): Promise<void> {
    this.stopWatchingRegistrations?.();
    this.stopWatchingRegistrations = undefined;
    if (!this.isInitialized) {
      console.log(
        `ToolOrchestrator (ID: ${this.orchestratorId}): Shutdown called, but orchestrator was not initialized or already shut down.`
      );
      return;
    }
    console.log(`ToolOrchestrator (ID: ${this.orchestratorId}): Initiating shutdown sequence...`);

    await this.shutdownRegisteredTools();

    this.isInitialized = false;
    console.log(
      `ToolOrchestrator (ID: ${this.orchestratorId}) shut down complete. All tools processed for shutdown and registry cleared.`
    );
  }
}

/**
 * The step code for an orchestrator refusal: what a composed step's result
 * says in `details.code`, so the engine can tell a refused step from a
 * failed one. `undefined` for a failure that is the tool's own.
 */
function stepCodeFor(code: string | undefined, reason: string | undefined): string | undefined {
  if (code === 'STEP_REPLACED') {
    return 'step_replaced';
  }
  if (code === 'STEP_ABORTED') {
    return 'step_aborted';
  }
  if (code !== GMIErrorCode.PERMISSION_DENIED) {
    return undefined;
  }
  switch (reason) {
    case 'Tool is globally disabled.':
      return 'step_disabled';
    case 'HITL rejected':
      return 'approval_rejected';
    case 'HITL manager missing':
      return 'approval_unavailable';
    case 'HITL error':
      return 'approval_failed';
    default:
      return 'permission_denied';
  }
}

/** A read of a host's request that answers undefined where a getter throws. */
function readSafely(read: () => unknown): unknown {
  try {
    return read();
  } catch {
    return undefined;
  }
}

/**
 * Who wrote an own forge call's request: the call's model, when the request names it (a GMI sets it): `answered`, or
 * `requested` when its `modelSource` says the step's answer named no model; else a model whose provider and model are
 * unknown.
 */
function answeringModelAuthor(requestDetails: ToolExecutionRequestDetails): ForgeCallAuthor {
  const answered = readSafely(() => requestDetails.callerModel);
  if (answered !== null && typeof answered === 'object') {
    const providerId = readSafely(() => (answered as { providerId?: unknown }).providerId);
    const modelId = readSafely(() => (answered as { modelId?: unknown }).modelId);
    const modelSource = readSafely(() => (answered as { modelSource?: unknown }).modelSource);
    return {
      kind: 'model',
      role: 'forging_agent',
      provider: typeof providerId === 'string' ? providerId : null,
      model: typeof modelId === 'string' ? modelId : null,
      // The model the step asked for, when its answer named none, is requested; else the model answered.
      modelSource: modelSource === 'requested' ? 'requested' : 'answered',
    };
  }
  return { kind: 'model', role: 'forging_agent', provider: null, model: null, modelSource: null };
}

/** An own forge call's arguments as a trace keeps them: JSON text parsed, and kept as the text when it does not parse. */
function forgeCallArguments(requestDetails: ToolExecutionRequestDetails): unknown {
  const raw = readSafely(() => requestDetails.toolCallRequest.arguments);
  if (typeof raw !== 'string') {
    return raw;
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

/** An own forge call's persona, session and correlation ids, each null when the request does not carry it as a string. */
function forgeCallIds(requestDetails: ToolExecutionRequestDetails): {
  agentId: string | null;
  sessionId: string | null;
  correlationId: string | null;
} {
  const agentId = readSafely(() => requestDetails.personaId);
  const sessionId = readSafely(() => requestDetails.sessionData?.sessionId);
  const correlationId = readSafely(() => requestDetails.correlationId);
  return {
    agentId: typeof agentId === 'string' ? agentId : null,
    sessionId: typeof sessionId === 'string' ? sessionId : null,
    correlationId: typeof correlationId === 'string' ? correlationId : null,
  };
}

/**
 * The justification an own forge call's approval request shows: the arguments' string `justification`, as its
 * whole-character start within the trace's justification cap; nothing when the arguments carry no string one.
 */
function approvalJustification(requestDetails: ToolExecutionRequestDetails): { justification?: string } {
  const args = forgeCallArguments(requestDetails);
  if (args === null || typeof args !== 'object') {
    return {};
  }
  const justification = readSafely(() => (args as { justification?: unknown }).justification);
  if (typeof justification !== 'string') {
    return {};
  }
  return { justification: traceString(justification, FORGE_TRACE_CAPS.justification, 'justification', []) };
}

/**
 * The reason and arguments of an own forge call the executor refused before forge_tool ran: its schema check's
 * messages with the arguments it checked, or its argument parse's error with the arguments as they arrived.
 */
function executorRefusal(message: string, details: unknown): { reason: string; args: unknown } {
  const read = (key: string): unknown =>
    details !== null && typeof details === 'object' ? readSafely(() => (details as Record<string, unknown>)[key]) : undefined;
  try {
    const validationErrors = read('validationErrors');
    if (Array.isArray(validationErrors)) {
      const messages = validationErrors
        .map((entry: unknown) =>
          entry !== null && typeof entry === 'object' ? readSafely(() => (entry as { message?: unknown }).message) : undefined,
        )
        .join('; ');
      return { reason: `${message} ${messages}`, args: read('providedParsedArgs') };
    }
    const parseError = read('argumentParsingError');
    if (parseError !== undefined) {
      return { reason: `${message} ${String(parseError)}`, args: read('rawArguments') };
    }
  } catch {
    // A detail that cannot be written as text: the refusal's own message stands alone.
  }
  return { reason: message, args: undefined };
}
