// File: backend/agentos/config/ToolOrchestratorConfig.ts
/**
 * @fileoverview Defines the configuration interface for the ToolOrchestrator.
 * This configuration allows customization of various aspects of tool management,
 * execution, and registry behavior within AgentOS, providing flexibility and control
 * over the tool ecosystem.
 *
 * @module backend/agentos/config/ToolOrchestratorConfig
 */

/**
 * @interface ToolRegistrySettings
 * @description Defines settings specific to the tool registry behavior within the ToolOrchestrator.
 *
 * @property {boolean} [allowDynamicRegistration=true] - If true (default), tools can be registered or
 * unregistered with the orchestrator after its initial initialization. If false, the set of
 * available tools is fixed once the orchestrator is initialized.
 */
export interface ToolRegistrySettings {
  allowDynamicRegistration?: boolean;
  /** @deprecated it has no effect. */
  persistRegistry?: boolean;
  /** @deprecated it has no effect. */
  persistencePath?: string;
}

export interface ToolOrchestratorHITLConfig {
  /**
   * Enable HITL gating inside the ToolOrchestrator.
   * Default: false.
   */
  enabled?: boolean;
  /**
   * If true, tools with `tool.hasSideEffects === true` require an approval before execution.
   * Default: true (when HITL is enabled).
   */
  requireApprovalForSideEffects?: boolean;
  /**
   * Default severity for side-effect tool approvals.
   * Default: 'high'.
   */
  defaultSideEffectsSeverity?: 'low' | 'medium' | 'high' | 'critical';
  /**
   * Optional per-approval timeout (ms). If omitted, the HITL manager's default timeout is used.
   */
  approvalTimeoutMs?: number;
  /**
   * If true, ToolOrchestrator will execute side-effect tools even if no HITL manager was provided.
   * Default: false.
   */
  autoApproveWhenNoManager?: boolean;
}

/**
 * @interface ToolOrchestratorConfig
 * @description Configuration options for the ToolOrchestrator.
 * This interface allows for fine-tuning its operational parameters, default behaviors,
 * logging levels, and integration points with other system components.
 *
 * @property {string} [orchestratorId] - An optional unique identifier for this ToolOrchestrator instance.
 * If not provided, one may be generated automatically (e.g., by the orchestrator's constructor).
 * This ID is useful for logging, debugging, and potentially for managing multiple orchestrator instances
 * in more complex or distributed setups.
 * @property {number} [defaultToolCallTimeoutMs=0] - Milliseconds to wait for a tool after validation and approval.
 * A positive finite limit signals the tool and returns a timeout error on expiry. The tool may still be running.
 * A tool's `executionTimeoutMs` takes precedence. Zero means no limit.
 * @property {boolean} [logToolCalls] - When true, detailed information about tool calls (including requests,
 * arguments, results, and any errors) will be logged by the orchestrator, and the `ToolExecutor` it is initialized with
 * prints each tool's arguments, an output preview and failure details. Off, the executor's lines name the tool, the
 * duration and the error only, so a tool that reads a person's record keeps their words out of the process log. Defaults
 * to on when `NODE_ENV` is `development` and off elsewhere, in the orchestrator's own defaults and in `AgentOS`'s
 * configuration alike.
 * @property {string[]} [globalDisabledTools] - An array of tool names (`ITool.name`) or tool IDs (`ITool.id`)
 * that are globally disabled. These tools will not be registered or, if already present, will not be
 * executed, irrespective of other permission settings. This provides a system-wide mechanism to quickly
 * disable problematic or deprecated tools.
 * @property {ToolRegistrySettings} [toolRegistrySettings] - Configuration settings that specifically govern
 * the behavior of the internal tool registry, such as dynamic registration allowance.
 * @property {Record<string, any>} [customParameters] - A flexible object to accommodate any other custom
 * parameters or settings that specific `ToolOrchestrator` implementations or extensions might require.
 * This allows for extensibility without modifying the core interface.
 */
export interface ToolOrchestratorConfig {
  orchestratorId?: string;
  defaultToolCallTimeoutMs?: number;
  /** @deprecated a GMI runs a step's calls one at a time. */
  maxConcurrentToolCalls?: number;
  logToolCalls?: boolean;
  globalDisabledTools?: string[];
  toolRegistrySettings?: ToolRegistrySettings;
  hitl?: ToolOrchestratorHITLConfig;
  customParameters?: Record<string, any>;
}
