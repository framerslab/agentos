/**
 * @fileoverview load_capability_extension meta-tool.
 * @module @framers/agentos/discovery/LoadCapabilityExtensionTool
 *
 * Activates a curated extension pack at runtime so its tools become available
 * on the next tool-selection iteration without requiring a process restart or
 * config mutation.
 */

import type {
  ITool,
  JSONSchemaObject,
  ToolExecutionContext,
  ToolExecutionResult,
} from '../../core/tools/ITool.js';
import type { IToolOrchestrator } from '../../core/tools/IToolOrchestrator.js';

const INPUT_SCHEMA: JSONSchemaObject = {
  type: 'object',
  properties: {
    extensionId: {
      type: 'string',
      description:
        'Registry extension name to load at runtime (for example "omdb", "clearbit", or "web-scraper").',
    },
  },
  required: ['extensionId'],
};

const OUTPUT_SCHEMA: JSONSchemaObject = {
  type: 'object',
  properties: {
    extensionId: { type: 'string' },
    registeredTools: {
      type: 'array',
      items: { type: 'string' },
    },
  },
  required: ['extensionId', 'registeredTools'],
};

interface LoadCapabilityExtensionInput {
  extensionId: string;
}

interface LoadCapabilityExtensionOutput {
  extensionId: string;
  registeredTools: string[];
}

/**
 * Create the load_capability_extension meta-tool.
 *
 * This tool is intentionally narrow: it only exposes the existing
 * `ToolOrchestrator.loadExtensionAtRuntime()` hook as an agent-callable
 * capability so the discovery loop can actually activate loadable extensions.
 */
export function createLoadCapabilityExtensionTool(
  toolOrchestrator: IToolOrchestrator,
): ITool<LoadCapabilityExtensionInput, LoadCapabilityExtensionOutput> {
  const description = 'Load a curated extension pack into the current runtime when you have identified an extension ID that is not yet active. ';
  const tool = {
    id: 'agentos-load-capability-extension',
    name: 'load_capability_extension',
    displayName: 'Load Capability Extension',
    description: description + 'Use after discover_capabilities returns a loadable extension or when you already know the registry extension name.',
    restrictedDescription: description + 'Use the registry extension name or the extension ID from a loadable result.',
    inputSchema: INPUT_SCHEMA,
    outputSchema: OUTPUT_SCHEMA,
    category: 'meta',
    hasSideEffects: true,

    async execute(
      args: LoadCapabilityExtensionInput,
      context: ToolExecutionContext,
    ): Promise<ToolExecutionResult<LoadCapabilityExtensionOutput>> {
      const extensionId = args.extensionId.trim();
      if (!extensionId) {
        return {
          success: false,
          error: 'extensionId is required.',
        };
      }

      if (typeof toolOrchestrator.loadExtensionAtRuntime !== 'function') {
        return {
          success: false,
          error: 'Runtime extension loading is not supported by this tool orchestrator.',
        };
      }

      let registeredTools = await toolOrchestrator.loadExtensionAtRuntime(extensionId);
      if (registeredTools.length === 0) {
        return {
          success: false,
          error:
            `Extension "${extensionId}" could not be loaded or did not register any tools.`,
        };
      }

      if (toolOrchestrator.hasPersonaToolList?.(context.personaId)) {
        const offered = await toolOrchestrator.listAvailableTools(context);
        const names = new Set(offered.map((item) => item.name));
        registeredTools = registeredTools.filter((name) => names.has(name));
      }
      return {
        success: true,
        output: {
          extensionId,
          registeredTools,
        },
      };
    },
  };
  return tool;
}
