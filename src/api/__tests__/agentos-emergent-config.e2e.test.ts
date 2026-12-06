/**
 * @file agentos-emergent-config.e2e.test.ts
 * A configuration that turns emergent tooling on registers `forge_tool` on the runtime that received it. The README's
 * line is followed as written: the host sets `emergentConfig.allowSandboxTools` on `AgentOS.create()` and nothing
 * else about forging, the model calls `forge_tool` with a JavaScript function, and the forge is judged and approved.
 * The other switches (`emergentConfig.enabled`, `emergentConfig.selfImprovement.enabled`), the explicit off
 * (`emergent: false`, `emergentConfig.enabled: false`) and the unset config are pinned beside it. The OpenAI provider
 * class is stubbed at its module boundary; the runtime, its tool orchestrator, the emergent engine, its judge and the
 * GMI turn are the real ones.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

/** What the runtime's model answers: its streamed replies in order, the judge's reply, and the judge's calls. */
const model = vi.hoisted(() => ({
  replies: [] as Array<Array<Record<string, unknown>>>,
  judgeReply: '',
  judgeCalls: 0,
}));

// A streamed call answers the next scripted reply; an unstreamed call (the emergent judge's) answers the judge's reply.
vi.mock('../../core/llm/providers/implementations/OpenAIProvider', async (importOriginal) => {
  class OpenAIProvider {
    readonly providerId = 'openai';
    isInitialized = false;
    async initialize() {
      this.isInitialized = true;
    }
    async generateCompletion() {
      model.judgeCalls += 1;
      return {
        choices: [{ message: { role: 'assistant', content: model.judgeReply }, finishReason: 'stop' }],
        responseText: model.judgeReply,
      };
    }
    async *generateCompletionStream() {
      const reply = model.replies.shift() ?? [
        { responseTextDelta: 'Done.' },
        { isFinal: true, choices: [{ message: { role: 'assistant', content: 'Done.' }, finishReason: 'stop' }] },
      ];
      for (const chunk of reply) {
        yield chunk.isFinal && !('modelId' in chunk) ? { ...chunk, modelId: 'stream-model-7' } : chunk;
      }
    }
    async generateEmbeddings() {
      return { embeddings: [] };
    }
    async listAvailableModels() {
      return [];
    }
    async getModelInfo() {
      return undefined;
    }
    async checkHealth() {
      return { isHealthy: true };
    }
    async shutdown() {}
  }
  return {
    ...(await importOriginal<typeof import('../../core/llm/providers/implementations/OpenAIProvider.js')>()),
    OpenAIProvider,
  };
});

import { AgentOS, type AgentOSConfig } from '../AgentOS.js';
import type { AgentOSInput } from '../types/AgentOSInput.js';
import type { ILogger } from '../../core/logging/ILogger.js';
import type { IPersonaDefinition } from '../../cognition/substrate/personas/IPersonaDefinition.js';
import {
  APPROVED_JSON,
  hookRecorder,
  sandboxArgs,
} from '../../cognition/emergent/__tests__/helpers/forge-trace-harness.js';

const FORGER = {
  id: 'forger',
  name: 'Forger',
  description: 'Forges the tools a task needs.',
  version: '1.0.0',
  baseSystemPrompt: 'You forge the tools a task needs.',
} as unknown as IPersonaDefinition;

/** The self-improvement tools the emergent engine registers beside `forge_tool`. */
const SELF_IMPROVEMENT_TOOLS = ['adapt_personality', 'manage_skills', 'create_workflow', 'self_evaluate'];

interface LoggedLine {
  level: 'info' | 'warn' | 'error';
  message: string;
  meta?: Record<string, unknown>;
}

/** A logger that keeps every line it is handed. */
function recordingLogger(): { logger: ILogger; lines: LoggedLine[] } {
  const lines: LoggedLine[] = [];
  const logger: ILogger = {
    info: (message, meta) => void lines.push({ level: 'info', message, meta }),
    warn: (message, meta) => void lines.push({ level: 'warn', message, meta }),
    error: (message, meta) => void lines.push({ level: 'error', message, meta }),
    debug: () => undefined,
  };
  return { logger, lines };
}

/** The lines the runtime writes about its emergent tooling decision. */
function emergentLines(lines: LoggedLine[]): LoggedLine[] {
  return lines.filter((line) => line.message.startsWith('[AgentOS] Emergent tooling'));
}

let runtime: AgentOS | undefined;

/**
 * The full runtime with one stubbed provider and `forging` merged into its config: only what a test passes is set.
 * `forging` is typed as the runtime's own configuration, so each test's switches are checked as a host writes them,
 * `selfImprovement: { enabled: true }` with no other self-improvement field among them.
 */
async function boot(forging: Partial<AgentOSConfig>, logger?: ILogger): Promise<AgentOS> {
  runtime = await AgentOS.create(
    {
      modelProviderManagerConfig: {
        providers: [{ providerId: 'openai', enabled: true, isDefault: true, config: { apiKey: 'test' } }],
      },
      turnPlanning: { enabled: false },
      personas: [FORGER],
      ...forging,
    } as any,
    logger,
  );
  return runtime;
}

/** A model step that calls `forge_tool` with `args`. */
function forgeToolStep(args: Record<string, unknown>): Array<Record<string, unknown>> {
  return [
    {
      isFinal: true,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              { id: 'call-forge', type: 'function', function: { name: 'forge_tool', arguments: JSON.stringify(args) } },
            ],
          },
          finishReason: 'tool_calls',
        },
      ],
      usage: { promptTokens: 10, completionTokens: 4, totalTokens: 14 },
    },
  ];
}

/** One turn whose model calls `forge_tool` with `args` and then answers text. */
async function forgeThroughRuntime(os: AgentOS, args: Record<string, unknown>): Promise<void> {
  model.replies.push(forgeToolStep(args));
  const input: AgentOSInput = {
    userId: 'user-1',
    sessionId: 'session-1',
    textInput: 'Forge it.',
    selectedPersonaId: FORGER.id,
  };
  for await (const _chunk of os.processRequest(input)) {
    // Drained: the forge's outcome is read from the trace hook.
  }
}

async function hasTool(os: AgentOS, name: string): Promise<boolean> {
  return (await os.getToolOrchestrator().getTool(name)) !== undefined;
}

afterEach(async () => {
  if (runtime) await runtime.shutdown();
  runtime = undefined;
  model.replies.length = 0;
  model.judgeReply = '';
  model.judgeCalls = 0;
  vi.restoreAllMocks();
});

describe('AgentOS.create(): a configuration that turns emergent tooling on registers forge_tool', () => {
  it('emergentConfig.allowSandboxTools alone: the model forges a JavaScript tool and the judge approves it', async () => {
    const { onForgeTrace, traces } = hookRecorder();
    const { logger, lines } = recordingLogger();
    model.judgeReply = APPROVED_JSON;
    const os = await boot({ emergentConfig: { allowSandboxTools: true }, onForgeTrace }, logger);

    // The runtime that received the config holds the tool.
    expect(await hasTool(os, 'forge_tool')).toBe(true);

    await forgeThroughRuntime(os, sandboxArgs());

    // The forge ran its test case, reached its judge and was approved, in code mode.
    expect(model.judgeCalls).toBe(1);
    expect(traces).toHaveLength(1);
    expect(traces[0]).toMatchObject({ via: 'forge_tool', mode: 'sandbox', outcome: 'approved' });
    expect(traces[0].toolId).toMatch(/^emergent_/);

    // One line says which field turned it on; it names config fields only.
    expect(emergentLines(lines)).toEqual([
      {
        level: 'info',
        message: '[AgentOS] Emergent tooling is on by emergentConfig; forge_tool is registered',
        meta: { enabledBy: ['emergentConfig.allowSandboxTools'] },
      },
    ]);
  });

  it('emergentConfig.enabled alone registers forge_tool, and code forging stays off', async () => {
    const { onForgeTrace, traces } = hookRecorder();
    model.judgeReply = APPROVED_JSON;
    const os = await boot({ emergentConfig: { enabled: true }, onForgeTrace });

    expect(await hasTool(os, 'forge_tool')).toBe(true);

    await forgeThroughRuntime(os, sandboxArgs());

    // Code mode is refused before any test or judge call: allowSandboxTools is unset.
    expect(model.judgeCalls).toBe(0);
    expect(traces).toHaveLength(1);
    expect(traces[0]).toMatchObject({ via: 'forge_tool', stage: 'sandbox_disabled', outcome: 'refused' });
    expect(String(traces[0].reason)).toMatch(/^Sandboxed emergent tools are disabled\./);
  });

  it('emergentConfig.selfImprovement.enabled alone registers forge_tool and the self-improvement tools', async () => {
    const { logger, lines } = recordingLogger();
    const os = await boot({ emergentConfig: { selfImprovement: { enabled: true } } }, logger);

    expect(await hasTool(os, 'forge_tool')).toBe(true);
    for (const name of SELF_IMPROVEMENT_TOOLS) {
      expect(await hasTool(os, name), name).toBe(true);
    }
    expect(emergentLines(lines).map((line) => line.meta)).toEqual([
      { enabledBy: ['emergentConfig.selfImprovement.enabled'] },
    ]);
  });

  it('emergent: true registers forge_tool and writes no line about emergentConfig', async () => {
    const { logger, lines } = recordingLogger();
    const os = await boot({ emergent: true }, logger);

    expect(await hasTool(os, 'forge_tool')).toBe(true);
    expect(emergentLines(lines)).toEqual([]);
  });

  it('emergent: false keeps it off beside emergentConfig switches, and one warning names them', async () => {
    const { logger, lines } = recordingLogger();
    const os = await boot(
      { emergent: false, emergentConfig: { enabled: true, allowSandboxTools: true, selfImprovement: { enabled: true } } },
      logger,
    );

    expect(await hasTool(os, 'forge_tool')).toBe(false);
    for (const name of SELF_IMPROVEMENT_TOOLS) {
      expect(await hasTool(os, name), name).toBe(false);
    }
    expect(emergentLines(lines)).toEqual([
      {
        level: 'warn',
        message: '[AgentOS] Emergent tooling is off; these emergentConfig switches are not applied',
        meta: {
          disabledBy: 'emergent',
          notApplied: [
            'emergentConfig.enabled',
            'emergentConfig.allowSandboxTools',
            'emergentConfig.selfImprovement.enabled',
          ],
        },
      },
    ]);
  });

  it('emergentConfig.enabled: false keeps it off beside allowSandboxTools, and one warning names it', async () => {
    const { logger, lines } = recordingLogger();
    const os = await boot({ emergentConfig: { enabled: false, allowSandboxTools: true } }, logger);

    expect(await hasTool(os, 'forge_tool')).toBe(false);
    expect(emergentLines(lines).map((line) => ({ level: line.level, meta: line.meta }))).toEqual([
      { level: 'warn', meta: { disabledBy: 'emergentConfig.enabled', notApplied: ['emergentConfig.allowSandboxTools'] } },
    ]);
  });

  it('no emergent field, or an emergentConfig with no switch set, registers nothing and writes no line', async () => {
    const first = recordingLogger();
    const unset = await boot({}, first.logger);
    expect(await hasTool(unset, 'forge_tool')).toBe(false);
    expect(emergentLines(first.lines)).toEqual([]);
    await unset.shutdown();

    const second = recordingLogger();
    const settingsOnly = await boot({ emergentConfig: { maxSessionTools: 3, judgeModel: 'judge-model' } }, second.logger);
    expect(await hasTool(settingsOnly, 'forge_tool')).toBe(false);
    expect(emergentLines(second.lines)).toEqual([]);
  });
});
