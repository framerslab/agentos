/**
 * @file planNodes.ts
 * @description Reads the nodes and edges a model writes, in a mission's plan or in a request to expand its graph, as
 * graph nodes and edges. The planner and the expansion handler both read them here.
 */

import type { GraphCondition, GraphEdge, GraphNode, NodeLlmConfig, VoiceNodeConfig } from '../ir/types.js';
import { END, START } from '../ir/types.js';

/** Whether a value a model wrote is an object with fields: not null, and not a list. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** A complexity between 0 and 1: a number outside is moved to the nearer end, and anything that is no number is left out. */
export function clampComplexity(value: number | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.max(0, Math.min(1, value));
}

/** The tool a step names, as `toolName` or as `name`. */
function toolNameOf(fields: Record<string, unknown>): string | undefined {
  return [fields.toolName, fields.name].find((value): value is string => typeof value === 'string' && value.trim() !== '')?.trim();
}

/** A model step with these instructions and the limits the fields set. */
function modelStep(instructions: string, fields: Record<string, unknown>): GraphNode['executorConfig'] {
  return {
    type: 'gmi',
    instructions,
    ...(typeof fields.maxInternalIterations === 'number' ? { maxInternalIterations: fields.maxInternalIterations } : {}),
    ...(typeof fields.parallelTools === 'boolean' ? { parallelTools: fields.parallelTools } : {}),
    ...(typeof fields.temperature === 'number' ? { temperature: fields.temperature } : {}),
    ...(typeof fields.maxTokens === 'number' ? { maxTokens: fields.maxTokens } : {}),
  };
}

/**
 * The executor config of a node a model wrote: its own `executorConfig`, or one built from the fields of the node.
 *
 * A tool step runs its tool with the `args` it gives; with no name for the tool, the node's id names it. A step that
 * names a tool and gives no `args` would call it with nothing, so it is a model step instead, told which tool to use:
 * the model writes the arguments from what the run has found so far.
 *
 * @param raw - The node as the model wrote it.
 * @param fallbackId - Names the step where the model described none.
 */
export function buildExecutorConfig(raw: Record<string, unknown>, fallbackId: string): GraphNode['executorConfig'] {
  const given = isRecord(raw.executorConfig) ? raw.executorConfig : undefined;
  const fields: Record<string, unknown> = {
    ...raw,
    ...given,
    type: raw.type ?? given?.type ?? 'gmi',
    // An empty place for arguments in the config does not undo the ones on the node.
    args: isRecord(given?.args) ? given.args : raw.args,
  };
  // The prompts show a `gmi` config as their example, and a model copies it onto a tool step. The step is still a tool
  // step when it names its tool. A config with no kind of its own is read as fields of the node.
  const copiedExample = raw.type === 'tool' && given?.type === 'gmi' && toolNameOf(fields) !== undefined;
  if (given && typeof given.type === 'string' && !copiedExample) {
    return given as unknown as GraphNode['executorConfig'];
  }

  const task = String(fields.instructions ?? fields.role ?? `Execute ${fallbackId}`);
  switch (fields.type) {
    case 'tool': {
      const toolName = toolNameOf(fields);
      if (isRecord(fields.args)) return { type: 'tool', toolName: toolName ?? fallbackId, args: fields.args };
      return modelStep(toolName ? `Use the tool "${toolName}" for this step. ${task}` : task, fields);
    }
    case 'extension':
      return {
        type: 'extension',
        extensionId: String(fields.extensionId ?? 'extension'),
        method: String(fields.method ?? 'run'),
      };
    case 'human':
      return {
        type: 'human',
        prompt: String(fields.prompt ?? fields.instructions ?? fields.role ?? `Review ${fallbackId}`),
      };
    case 'guardrail':
      return {
        type: 'guardrail',
        guardrailIds: Array.isArray(fields.guardrailIds)
          ? fields.guardrailIds.filter((value): value is string => typeof value === 'string')
          : [],
        onViolation:
          fields.onViolation === 'reroute'
          || fields.onViolation === 'warn'
          || fields.onViolation === 'sanitize'
            ? fields.onViolation
            : 'block',
        ...(typeof fields.rerouteTarget === 'string' ? { rerouteTarget: fields.rerouteTarget } : {}),
      };
    case 'router':
      return { type: 'router', condition: conditionOf(fields.condition) ?? { type: 'expression', expr: `'${END}'` } };
    case 'subgraph':
      return {
        type: 'subgraph',
        graphId: String(fields.graphId ?? fallbackId),
        ...(isRecord(fields.inputMapping) ? { inputMapping: fields.inputMapping as Record<string, string> } : {}),
        ...(isRecord(fields.outputMapping) ? { outputMapping: fields.outputMapping as Record<string, string> } : {}),
      };
    case 'voice':
      return {
        type: 'voice',
        voiceConfig: isRecord(fields.voiceConfig)
          ? fields.voiceConfig as unknown as VoiceNodeConfig
          : { mode: 'conversation' as const },
      };
    case 'gmi':
    default:
      return modelStep(task, fields);
  }
}

/**
 * The condition of a router or an edge: an expression, as an object or as plain text, or a function a host's own patch
 * holds. Anything else is left out: the runtime would call a function that is not there and end the run.
 */
function conditionOf(raw: unknown): GraphCondition | undefined {
  if (typeof raw === 'string' && raw.trim() !== '') return { type: 'expression', expr: raw };
  if (!isRecord(raw)) return undefined;
  const written = (raw.type === 'expression' && typeof raw.expr === 'string') || (raw.type === 'function' && typeof raw.fn === 'function');
  return written ? raw as unknown as GraphCondition : undefined;
}

/** A graph node from the fields a model wrote. */
export function normalizeNode(raw: Record<string, unknown>): GraphNode {
  const checkpoint =
    raw.checkpoint === true
      ? 'after'
      : raw.checkpoint === false
        ? 'none'
        : (raw.checkpoint as GraphNode['checkpoint'] | undefined) ?? 'after';
  // Kept as written: the edges name the node by it.
  const id =
    (typeof raw.id === 'string' && raw.id.trim()) || typeof raw.id === 'number'
      ? String(raw.id)
      : `node_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const executorConfig = buildExecutorConfig(raw, id);

  return {
    id,
    // A tool step that became a model step is one to the rest of the library too, which gives it a model.
    type: raw.type === 'tool' ? executorConfig.type : String(raw.type ?? 'gmi') as GraphNode['type'],
    executorConfig,
    executionMode: (raw.executionMode as GraphNode['executionMode']) ?? 'single_turn',
    effectClass: (raw.effectClass as GraphNode['effectClass']) ?? 'read',
    checkpoint,
    complexity: clampComplexity(raw.complexity as number | undefined),
    ...(isRecord(raw.llm) ? { llm: raw.llm as unknown as NodeLlmConfig } : {}),
    ...(typeof raw.timeout === 'number' ? { timeout: raw.timeout } : {}),
    ...(isRecord(raw.retryPolicy) ? { retryPolicy: raw.retryPolicy as unknown as GraphNode['retryPolicy'] } : {}),
    ...(isRecord(raw.inputSchema) ? { inputSchema: raw.inputSchema } : {}),
    ...(isRecord(raw.outputSchema) ? { outputSchema: raw.outputSchema } : {}),
    ...(isRecord(raw.memoryPolicy)
      ? { memoryPolicy: raw.memoryPolicy as unknown as GraphNode['memoryPolicy'] }
      : {}),
    ...(isRecord(raw.discoveryPolicy)
      ? { discoveryPolicy: raw.discoveryPolicy as unknown as GraphNode['discoveryPolicy'] }
      : {}),
    ...(isRecord(raw.personaPolicy)
      ? { personaPolicy: raw.personaPolicy as unknown as GraphNode['personaPolicy'] }
      : {}),
    ...(isRecord(raw.guardrailPolicy)
      ? { guardrailPolicy: raw.guardrailPolicy as unknown as GraphNode['guardrailPolicy'] }
      : {}),
  };
}

/**
 * A step of a plan or of a forked branch, from the fields a model wrote. A tool config with no arguments says which tool
 * to use and not what to ask it, so the node is read as if the model had named the tool alone: see
 * {@link buildExecutorConfig}. A request to add one tool is read by {@link normalizeNode}, and runs it either way.
 */
export function plannedNode(raw: Record<string, unknown>): GraphNode {
  const config = raw.executorConfig;
  return normalizeNode(
    isRecord(config) && config.type === 'tool' && !isRecord(config.args)
      ? { ...raw, ...config, args: raw.args, executorConfig: undefined }
      : raw,
  );
}

/**
 * A graph edge from the fields a model wrote.
 *
 * @param raw - The edge as the model wrote it.
 * @param fallbackId - The id of an edge the model gave none.
 */
export function normalizeEdge(raw: Record<string, unknown>, fallbackId: string): GraphEdge {
  const condition = conditionOf(raw.condition);
  return {
    id: String(raw.id ?? fallbackId),
    source: String(raw.source ?? START),
    target: String(raw.target ?? END),
    type: String(raw.type ?? 'static') as GraphEdge['type'],
    ...(condition ? { condition } : {}),
    ...(typeof raw.discoveryQuery === 'string' ? { discoveryQuery: raw.discoveryQuery } : {}),
    ...(typeof raw.discoveryKind === 'string' ? { discoveryKind: raw.discoveryKind as GraphEdge['discoveryKind'] } : {}),
    ...(typeof raw.discoveryFallback === 'string' ? { discoveryFallback: raw.discoveryFallback } : {}),
    ...(isRecord(raw.personalityCondition)
      ? { personalityCondition: raw.personalityCondition as GraphEdge['personalityCondition'] }
      : {}),
    ...(isRecord(raw.guardrailPolicy)
      ? { guardrailPolicy: raw.guardrailPolicy as unknown as GraphEdge['guardrailPolicy'] }
      : {}),
  };
}
