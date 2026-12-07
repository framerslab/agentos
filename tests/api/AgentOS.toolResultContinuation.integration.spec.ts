import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentOS, type AgentOSConfig } from '../../src/api/AgentOS';
import type { AgentOSInput } from '../../src/api/types/AgentOSInput';
import { AGENTOS_PENDING_EXTERNAL_TOOL_REQUEST_METADATA_KEY } from '../../src/api/types/AgentOSExternalToolRequest';
import {
  AgentOSResponseChunkType,
  isActionableToolCallRequestChunk,
  type AgentOSErrorChunk,
  type AgentOSFinalResponseChunk,
  type AgentOSResponse,
  type AgentOSToolCallRequestChunk,
} from '../../src/api/types/AgentOSResponse';
import { WorkflowFacade } from '../../src/api/runtime/WorkflowFacade';
import { RagMemoryInitializer } from '../../src/api/runtime/RagMemoryInitializer';
import { processRequestWithExternalTools, type AgentOSExternalToolHandlerContext } from '../../src/api/runtime/processRequestWithExternalTools';
import { resumeExternalToolRequestWithRegisteredTools } from '../../src/api/runtime/resumeExternalToolRequestWithRegisteredTools';
import type { StructuredReplyOutput } from '../../src/api/runtime/structuredReply';
import type { RagRetrievedChunk } from '../../src/cognition/rag/IRetrievalAugmentor';
import { GMI } from '../../src/cognition/substrate/GMI.js';
import { GMIManager } from '../../src/cognition/substrate/GMIManager.js';
import {
  GMIOutputChunkType,
  GMIPrimeState,
  type AudioOutputConfig,
  type GMIOutput,
  type GMIOutputChunk,
  type GMITurnInput,
  type ToolCallRequest,
} from '../../src/cognition/substrate/IGMI.js';
import { InMemoryWorkingMemory } from '../../src/cognition/substrate/memory/InMemoryWorkingMemory.js';
import type { ILearningLayer, TurnInputForLearning, TurnPreparation } from '../../src/cognition/learning/types';
import { ConversationContext } from '../../src/core/conversation/ConversationContext';
import type { RollingSummaryCompactionConfig } from '../../src/core/conversation/RollingSummaryCompactor';
import type { RollingSummaryCompactionProfilesConfig } from '../../src/api/types/OrchestratorConfig';
import { PromptEngine } from '../../src/core/llm/PromptEngine';
import type { ChatMessage, ModelCompletionResponse } from '../../src/core/llm/providers/IProvider';
import {
  GuardrailAction,
  type GuardrailOutputPayload,
  type IGuardrailService,
} from '../../src/safety/guardrails/IGuardrailService';
import type { ICrossAgentGuardrailService } from '../../src/safety/guardrails/ICrossAgentGuardrailService';
import type { ISpendMeter } from '../../src/safety/runtime/SpendMeter';
import { wrapWithCrossAgentGuardrails } from '../../src/safety/guardrails/crossAgentGuardrailDispatcher';

/**
 * Tool-result continuations on the real path: AgentOS.initialize(), the orchestrator, its tool-result handler, the
 * tool orchestrator and the shipped GMI, with the model stubbed at the provider. The host's turn stops for READ_CALL,
 * a call the host runs; the shipped GMI runs the turn the host resumes with its result.
 */

function createConfig(overrides: Partial<AgentOSConfig> = {}): AgentOSConfig {
  return {
    gmiManagerConfig: {
      personaLoaderConfig: {
        personaSource: './personas',
        loaderType: 'file_system',
        options: {},
      },
    },
    orchestratorConfig: {},
    promptEngineConfig: {},
    toolOrchestratorConfig: {},
    toolPermissionManagerConfig: {},
    conversationManagerConfig: {
      persistenceEnabled: false,
    },
    streamingManagerConfig: {},
    modelProviderManagerConfig: {
      providers: [],
    },
    defaultPersonaId: 'test-persona',
    prisma: {} as any,
    utilityAIService: {
      summarizeConversationHistory: async () => ({
        summaryMessages: [],
        originalTokenCount: 0,
        finalTokenCount: 0,
        messagesSummarized: 0,
      }),
      summarizeRAGContext: async () => ({
        summary: '',
        originalTokenCount: 0,
        finalTokenCount: 0,
        preservedSources: [],
      }),
    } as any,
    ...overrides,
  };
}

async function collect(stream: AsyncIterable<AgentOSResponse>): Promise<AgentOSResponse[]> {
  const responses: AgentOSResponse[] = [];
  for await (const chunk of stream) {
    responses.push(chunk);
  }
  return responses;
}

/**
 * The chunks a host reads from `stream`, as `collect()` returns them. A stream that neither ends nor stops for the host
 * within `ms` fails the read, where a host reading it would wait for ever.
 */
async function collectWithin(stream: AsyncIterable<AgentOSResponse>, what: string, ms = 5000): Promise<AgentOSResponse[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} neither ended nor stopped for the host within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([collect(stream), stalled]);
  } finally {
    clearTimeout(timer);
  }
}

/** Holds the operation that calls wait() until the test releases it. */
function operationBarrier() {
  let enter!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  return {
    entered,
    release,
    async wait() {
      enter();
      await released;
    },
  };
}

/** The ids of the calls an assistant message of `messages` names and no tool message after it answers. */
function unansweredToolCallIds(
  messages: ReadonlyArray<{ role: string; tool_calls?: ReadonlyArray<{ id: string }> | null; tool_call_id?: string | null }>,
): string[] {
  return messages.flatMap((message, index) =>
    message.role === 'assistant' && Array.isArray(message.tool_calls)
      ? message.tool_calls
          .filter((call) => !messages.slice(index + 1).some((later) => later.role === 'tool' && later.tool_call_id === call.id))
          .map((call) => call.id)
      : [],
  );
}

/** The call ids of the tool messages of `messages` that answer a call no assistant message before them names. */
function unrequestedToolResultIds(
  messages: ReadonlyArray<{ role: string; tool_calls?: ReadonlyArray<{ id: string }> | null; tool_call_id?: string | null }>,
): string[] {
  return messages.flatMap((message, index) =>
    message.role === 'tool' &&
    !messages
      .slice(0, index)
      .some((earlier) => earlier.role === 'assistant' && (earlier.tool_calls ?? []).some((call) => call.id === message.tool_call_id))
      ? [String(message.tool_call_id)]
      : [],
  );
}

/** The call the host's turn stops for: the host runs it and passes back its result. */
const READ_CALL: ToolCallRequest = { id: 'call-read-1', name: 'read_file', arguments: { path: 'notes.txt' } };

/** A call of a tool registered with the runtime: the GMI runs it itself. */
const LOOKUP_CALL: ToolCallRequest = { id: 'call-lookup-1', name: 'lookup_notes', arguments: { query: 'standup' } };

/** A call of a registered tool that the shell guard refuses. */
const SHELL_CALL: ToolCallRequest = { id: 'call-shell-1', name: 'shell_execute', arguments: { command: 'rm -rf /' } };

/** A second call the host runs. */
const WRITE_CALL: ToolCallRequest = { id: 'call-write-1', name: 'write_file', arguments: { path: 'notes.txt' } };

/** The sources a GMI's retrieval found for its reply. */
const SOURCES: RagRetrievedChunk[] = [
  { id: 'chunk-standup', content: 'Standup moved to 10:00.', originalDocumentId: 'doc-team-notes' },
];

/** The value a structured reply parsed to, with its check. */
const STRUCTURED: StructuredReplyOutput = {
  value: { standup: '10:00' },
  meta: { schemaName: 'standup', valid: true, attempts: 1, enforcement: 'prompt_only', stage: 'model' },
};

/** A structured reply that names the room, and the value it parsed to. */
const ROOM_REPLY = '{"standup":"10:00","room":"4B"}';
const ROOM_STRUCTURED: StructuredReplyOutput = {
  value: { standup: '10:00', room: '4B' },
  meta: { schemaName: 'standup', valid: true, attempts: 1, enforcement: 'prompt_only', stage: 'model' },
};

/** The structured reply without the room, as a guard rewrites it. */
const ROOMLESS_REPLY = '{"standup":"10:00"}';

/** The audio output a GMI made of `reply`: the voice settings, the text it spoke and the audio file. */
function audioOf(reply: string): AudioOutputConfig {
  return {
    provider: 'test-tts',
    voiceId: 'voice-1',
    textToSpeak: reply,
    url: 'https://audio.example.com/reply.mp3',
    format: 'mp3',
  };
}

/**
 * An output guard that rewrites every final response to `text`, or removes the reply when `text` is null. It declares
 * `canSanitize`: the dispatcher applies a rewrite only from a sanitizer, and turns any other guard's SANITIZE into a
 * FLAG.
 */
function finalRewriter(text: string | null): IGuardrailService {
  return {
    id: 'final-rewriter',
    config: { canSanitize: true },
    async evaluateOutput({ chunk }: GuardrailOutputPayload) {
      return chunk.type === AgentOSResponseChunkType.FINAL_RESPONSE ? { action: GuardrailAction.SANITIZE, modifiedText: text } : null;
    },
  };
}

/** An output guard that blocks every final response and gives `text` as the reply in its place. */
function finalBlocker(text: string): IGuardrailService {
  return {
    id: 'final-blocker',
    async evaluateOutput({ chunk }: GuardrailOutputPayload) {
      return chunk.type === AgentOSResponseChunkType.FINAL_RESPONSE
        ? { action: GuardrailAction.BLOCK, reason: 'The reply named a room.', replacementText: text }
        : null;
    },
  };
}

/** A supervisor that rewrites every final response of the agents it observes to `text`, or removes it when null. */
function finalSupervisor(text: string | null): ICrossAgentGuardrailService {
  return {
    id: 'final-supervisor',
    canInterruptOthers: true,
    async evaluateCrossAgentOutput({ chunk }) {
      return chunk.type === AgentOSResponseChunkType.FINAL_RESPONSE ? { action: GuardrailAction.SANITIZE, modifiedText: text } : null;
    },
  };
}

/** An output guard that judges streamed text too, and keeps the chunk type and RAG sources of each evaluation. */
function sourcesRecorder() {
  const seen: Array<[AgentOSResponseChunkType, RagRetrievedChunk[] | undefined]> = [];
  const guard: IGuardrailService = {
    id: 'sources-recorder',
    config: { evaluateStreamingChunks: true },
    async evaluateOutput({ chunk, ragSources }: GuardrailOutputPayload) {
      seen.push([chunk.type, ragSources]);
      return null;
    },
  };
  return { guard, seen };
}

/**
 * An output guard that evaluates tool calls and blocks a TOOL_CALL_REQUEST chunk that calls shell_execute: any such
 * chunk, or, with `internalOnly`, only the chunk for a call the runtime runs itself (`executionMode: 'internal'`).
 */
function shellGuard(internalOnly: boolean): IGuardrailService {
  return {
    id: 'shell-guard',
    config: { evaluateToolCalls: true },
    async evaluateOutput({ chunk }: GuardrailOutputPayload) {
      if (chunk.type !== AgentOSResponseChunkType.TOOL_CALL_REQUEST) return null;
      const request = chunk as AgentOSToolCallRequestChunk;
      if (internalOnly && request.executionMode !== 'internal') return null;
      return request.toolCalls.some((call) => call.name === SHELL_CALL.name)
        ? { action: GuardrailAction.BLOCK, reason: 'A destructive shell command', reasonCode: 'SHELL_DESTRUCTIVE' }
        : null;
    },
  };
}

/** A source the user's turn retrieves, marked confidential. */
const PAYROLL_SOURCE: RagRetrievedChunk = {
  id: 'chunk-payroll-1',
  content: 'October payroll: the salaries of the team.',
  originalDocumentId: 'doc-payroll',
  metadata: { classification: 'confidential' },
};

/** An output guard that evaluates tool calls and blocks a shell command in a turn whose retrieved sources hold a confidential one. */
function confidentialSourcesGuard(): IGuardrailService {
  return {
    id: 'confidential-sources',
    config: { evaluateToolCalls: true },
    async evaluateOutput({ chunk, ragSources }: GuardrailOutputPayload) {
      if (chunk.type !== AgentOSResponseChunkType.TOOL_CALL_REQUEST) return null;
      const confidential = (ragSources ?? []).some((source) => source.metadata?.classification === 'confidential');
      const shell = (chunk as AgentOSToolCallRequestChunk).toolCalls.some((call) => call.name === SHELL_CALL.name);
      return confidential && shell
        ? { action: GuardrailAction.BLOCK, reason: 'A shell command in a turn that read confidential sources', reasonCode: 'CONFIDENTIAL_SOURCES' }
        : null;
    },
  };
}

const PERSONA = {
  id: 'test-persona',
  name: 'Test Persona',
  version: '1.0.0',
  baseSystemPrompt: 'You keep notes for the user.',
  defaultModelId: 'mock-model',
  defaultProviderId: 'mock-provider',
  defaultModelCompletionOptions: { temperature: 0.1 },
  allowedCapabilities: [],
  memoryConfig: { enabled: false, ragConfig: { enabled: false } },
  moodAdaptation: { enabled: false, defaultMood: 'neutral' },
  toolIds: [],
  allowedInputModalities: ['text'],
  allowedOutputModalities: ['text'],
  conversationContextConfig: { maxMessages: 10 },
  minSubscriptionTier: 'FREE',
  isPublic: true,
  activationKeywords: [],
  strengths: [],
  uiInteractionStyle: 'collaborative',
  initialMemoryImprints: [],
};

/** One model reply: the tool calls of a step, or the text that answers. */
type ModelReply = { toolCalls: ToolCallRequest[] } | { text: string };

/** A provider whose n-th model call gives the n-th reply. It keeps the messages of each call. */
function scriptedProvider(replies: ModelReply[]) {
  const promptCalls: ChatMessage[][] = [];
  const provider = {
    providerId: 'mock-provider',
    isInitialized: true,
    generateCompletionStream: vi.fn(async function* (
      _modelId: string,
      messages: ChatMessage[],
    ): AsyncGenerator<ModelCompletionResponse, void, undefined> {
      promptCalls.push(messages);
      const reply = replies[promptCalls.length - 1];
      if (!reply) {
        throw new Error(`The model was called ${promptCalls.length} times; the test scripted ${replies.length} replies.`);
      }
      const id = `cmp-${promptCalls.length}`;

      if ('toolCalls' in reply) {
        yield {
          id,
          object: 'chat.completion.chunk',
          created: Date.now(),
          modelId: 'mock-model',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: null,
                tool_calls: reply.toolCalls.map((call) => ({
                  id: call.id,
                  type: 'function' as const,
                  function: { name: call.name, arguments: JSON.stringify(call.arguments) },
                })),
              },
              finishReason: 'tool_calls',
            },
          ],
          usage: { promptTokens: 12, completionTokens: 4, totalTokens: 16 },
          isFinal: true,
        };
        return;
      }

      yield {
        id,
        object: 'chat.completion.chunk',
        created: Date.now(),
        modelId: 'mock-model',
        choices: [{ index: 0, message: { role: 'assistant', content: reply.text }, finishReason: null }],
        responseTextDelta: reply.text,
        isFinal: false,
      };
      yield {
        id,
        object: 'chat.completion.chunk',
        created: Date.now(),
        modelId: 'mock-model',
        choices: [{ index: 0, message: { role: 'assistant', content: reply.text }, finishReason: 'stop' }],
        usage: { promptTokens: 18, completionTokens: 6, totalTokens: 24 },
        isFinal: true,
      };
    }),
  } as any;
  return { provider, promptCalls };
}

/** A prompt engine that sends the GMI's history as it stands. */
function historyPromptEngine() {
  return {
    constructPrompt: vi.fn(async (components: any) => {
      const prompt: ChatMessage[] = (components.conversationHistory ?? []).map((message: any) => ({
        role:
          message.role === 'assistant'
            ? 'assistant'
            : message.role === 'tool'
              ? 'tool'
              : message.role === 'system'
                ? 'system'
                : 'user',
        content:
          typeof message.content === 'string' || message.content === null
            ? message.content
            : JSON.stringify(message.content),
        name: message.name,
        tool_call_id: message.tool_call_id,
        tool_calls: Array.isArray(message.tool_calls)
          ? message.tool_calls.map((toolCall: any) => ({
              id: toolCall.id,
              type: 'function' as const,
              function: {
                name: toolCall.function?.name ?? toolCall.name,
                arguments:
                  typeof toolCall.function?.arguments === 'string'
                    ? toolCall.function.arguments
                    : JSON.stringify(toolCall.arguments ?? {}),
              },
            }))
          : undefined,
      }));
      if (components.userInput) {
        prompt.push({ role: 'user', content: components.userInput });
      }
      return { prompt, formattedToolSchemas: [], estimatedTokenCount: 12, tokenCount: 12, issues: [] };
    }),
  } as any;
}

/**
 * A GMI that stops the user's turn for READ_CALL, streaming the call before it returns, as a GMI that leaves tools to
 * the host does; the tool result continues it to `continuation`.
 */
function hostToolGmi(continuation: GMIOutput = { isFinal: true, responseText: 'Done.' }) {
  return {
    getCurrentPrimaryPersonaId: () => 'test-persona',
    getGMIId: () => 'gmi-host-tools',
    getPersona: () => PERSONA,
    processTurnStream: async function* (): AsyncGenerator<any, GMIOutput, undefined> {
      yield {
        type: GMIOutputChunkType.TOOL_CALL_REQUEST,
        content: [READ_CALL],
        interactionId: 'interaction-host-tools',
        timestamp: new Date(),
        metadata: { executionMode: 'external', requiresExternalToolResult: true },
      };
      return { isFinal: false, responseText: 'I need the notes file first.', toolCalls: [READ_CALL] };
    },
    hydrateConversationHistory: vi.fn(),
    handleToolResult: vi.fn(async (): Promise<GMIOutput> => continuation),
  };
}

/** A recall capture as a memory manager's assembly returns it: ids, ranks, scores, counts and timings. */
const RECALL_CAPTURE = {
  version: 'memory-recall-capture/1',
  retrieval: 'dense',
  budget: { requested: 1600, effective: 1600 },
  tokensUsed: 120,
  allocation: { workingMemory: 0.1, semanticRecall: 0.4, recentEpisodic: 0.25, prospectiveAlerts: 0.05, graphAssociations: 0.05, observationNotes: 0.05, persistentMemory: 0.1 },
  legs: [{ leg: 'dense', ran: true, candidates: 1, ineligible: 0, ms: 2 }],
  lexicalBackend: 'none',
  reranker: { provider: 'none', reason: 'none_configured' },
  memoryQuestionReserve: { fired: false, added: 0 },
  candidates: [{ id: 'mt-notes', ranks: { dense: 1 }, fusedScore: 0.7, outcome: 'included', tokens: 20, section: 'semanticRecall' }],
  timings: { legsMs: 2, fuseMs: 0, dedupeMs: 0, rerankMs: 0, assembleMs: 1, totalMs: 3 },
};

/** The record of the model hop that served the paused turn: the assembly's record with the hop's budget and delivery. */
const HOP_RECALL_CAPTURE = {
  ...RECALL_CAPTURE,
  budget: { requested: 1600, effective: 1600, promptShareTokens: 25_600, otherContextTokens: 0, hop: 0 },
  delivery: { memoryBlockTokens: 118 },
};

/**
 * A GMI whose turn streams the assembly's recall capture first (as a GMI does when its memory manager's
 * `recall.capture` is 'metadata+stream') when `announce` is set, returns the serving hop's record, and then stops for
 * READ_CALL as `hostToolGmi` does; its continuation, like the shipped GMI's, retrieves nothing and returns no capture.
 */
function memoryRecallToolGmi(announce: boolean) {
  return {
    ...hostToolGmi(),
    getGMIId: () => 'gmi-memory-recall',
    processTurnStream: async function* (): AsyncGenerator<any, GMIOutput, undefined> {
      if (announce) {
        yield {
          type: GMIOutputChunkType.MEMORY_SOURCES_AVAILABLE,
          content: { memorySources: RECALL_CAPTURE },
          interactionId: 'interaction-memory-recall',
          timestamp: new Date(),
        };
      }
      yield {
        type: GMIOutputChunkType.TOOL_CALL_REQUEST,
        content: [READ_CALL],
        interactionId: 'interaction-memory-recall',
        timestamp: new Date(),
        metadata: { executionMode: 'external', requiresExternalToolResult: true },
      };
      return { isFinal: false, responseText: 'I need the notes file first.', toolCalls: [READ_CALL], memoryRecall: HOP_RECALL_CAPTURE as any };
    },
  };
}

/**
 * A GMI that runs LOOKUP_CALL itself, streaming it as a call the runtime runs, and then stops the user's turn for
 * READ_CALL without streaming that call.
 */
function mixedToolsGmi() {
  return {
    getCurrentPrimaryPersonaId: () => 'test-persona',
    getGMIId: () => 'gmi-mixed-tools',
    getPersona: () => PERSONA,
    processTurnStream: async function* (): AsyncGenerator<any, GMIOutput, undefined> {
      yield {
        type: GMIOutputChunkType.TOOL_CALL_REQUEST,
        content: [LOOKUP_CALL],
        interactionId: 'interaction-mixed-tools',
        timestamp: new Date(),
        metadata: { executionMode: 'internal', requiresExternalToolResult: false },
      };
      return { isFinal: false, responseText: 'I need the notes file first.', toolCalls: [READ_CALL] };
    },
    hydrateConversationHistory: vi.fn(),
    handleToolResult: vi.fn(async (): Promise<GMIOutput> => ({ isFinal: true, responseText: 'Done.' })),
  };
}

/**
 * A GMI that streams a request for host calls that names no call, and then stops the user's turn for READ_CALL
 * without streaming that call.
 */
function emptyRequestGmi() {
  return {
    getCurrentPrimaryPersonaId: () => 'test-persona',
    getGMIId: () => 'gmi-empty-request',
    getPersona: () => PERSONA,
    processTurnStream: async function* (): AsyncGenerator<any, GMIOutput, undefined> {
      yield {
        type: GMIOutputChunkType.TOOL_CALL_REQUEST,
        content: [],
        interactionId: 'interaction-empty-request',
        timestamp: new Date(),
        metadata: { executionMode: 'external', requiresExternalToolResult: true },
      };
      return { isFinal: false, responseText: 'I need the notes file first.', toolCalls: [READ_CALL] };
    },
    hydrateConversationHistory: vi.fn(),
    handleToolResult: vi.fn(async (): Promise<GMIOutput> => ({ isFinal: true, responseText: 'Done.' })),
  };
}

/** The rationale each request of `streamingRequestsGmi()` gives. */
const STREAMED_RATIONALE = 'Reading the notes file.';

/**
 * A GMI that streams `streamed` in order, each part a request for calls the host runs (with `STREAMED_RATIONALE`) or a
 * piece of text, and then returns `output`.
 */
function streamingRequestsGmi(streamed: Array<ToolCallRequest[] | string>, output: GMIOutput) {
  return {
    getCurrentPrimaryPersonaId: () => 'test-persona',
    getGMIId: () => 'gmi-streamed-requests',
    getPersona: () => PERSONA,
    processTurnStream: async function* (): AsyncGenerator<any, GMIOutput, undefined> {
      for (const part of streamed) {
        yield typeof part === 'string'
          ? { type: GMIOutputChunkType.TEXT_DELTA, content: part, interactionId: 'interaction-streamed-requests', timestamp: new Date() }
          : {
              type: GMIOutputChunkType.TOOL_CALL_REQUEST,
              content: part,
              interactionId: 'interaction-streamed-requests',
              timestamp: new Date(),
              metadata: { executionMode: 'external', requiresExternalToolResult: true, rationale: STREAMED_RATIONALE },
            };
      }
      return output;
    },
    hydrateConversationHistory: vi.fn(),
    handleToolResult: vi.fn(async (): Promise<GMIOutput> => ({ isFinal: true, responseText: 'Done.' })),
  };
}

/** A GMI whose turn ends with `reply` and the value a structured turn parsed from it. */
function structuredReplyGmi(reply: string, structuredOutput: StructuredReplyOutput) {
  return {
    getCurrentPrimaryPersonaId: () => 'test-persona',
    getGMIId: () => 'gmi-structured-reply',
    getPersona: () => PERSONA,
    processTurnStream: async function* (): AsyncGenerator<any, GMIOutput, undefined> {
      yield {
        type: GMIOutputChunkType.TEXT_DELTA,
        content: reply,
        interactionId: 'interaction-structured-reply',
        timestamp: new Date(),
      };
      return { isFinal: true, responseText: reply, structuredOutput };
    },
    hydrateConversationHistory: vi.fn(),
  };
}

/** A GMI whose turn streams the reply of `output` and ends with `output`. */
function replyGmi(output: GMIOutput & { responseText: string }) {
  return {
    getCurrentPrimaryPersonaId: () => 'test-persona',
    getGMIId: () => 'gmi-reply',
    getPersona: () => PERSONA,
    processTurnStream: async function* (): AsyncGenerator<any, GMIOutput, undefined> {
      yield {
        type: GMIOutputChunkType.TEXT_DELTA,
        content: output.responseText,
        interactionId: 'interaction-reply',
        timestamp: new Date(),
      };
      return output;
    },
    hydrateConversationHistory: vi.fn(),
  };
}

/**
 * A GMI that runs the user's turn on `inner`, the shipped GMI, and then stops the turn for READ_CALL, streaming the call
 * before it returns, as a host that adds a tool of its own to the shipped GMI does; the tool result continues `inner`.
 */
function hostOverShippedGmi(inner: GMI): ReturnType<typeof hostToolGmi> {
  const host = hostToolGmi();
  host.processTurnStream = async function* (turnInput?: unknown): AsyncGenerator<any, GMIOutput, undefined> {
    const turn = inner.processTurnStream(turnInput as Parameters<GMI['processTurnStream']>[0]);
    for (let step = await turn.next(); !step.done; step = await turn.next()) {
      yield step.value;
    }
    yield {
      type: GMIOutputChunkType.TOOL_CALL_REQUEST,
      content: [READ_CALL],
      interactionId: 'interaction-host-tools',
      timestamp: new Date(),
      metadata: { executionMode: 'external', requiresExternalToolResult: true },
    };
    return { isFinal: false, responseText: 'I need the notes file first.', toolCalls: [READ_CALL] };
  };
  host.handleToolResult.mockImplementation((...args: any[]) =>
    (inner.handleToolResult as (...forwarded: any[]) => Promise<GMIOutput>)(...args),
  );
  return host;
}

/**
 * GMIManager's own methods, kept before the tests replace them on the prototype: the tests of a session that serves
 * several conversations acquire their GMIs from a real manager.
 */
const managerMethods = {
  initialize: GMIManager.prototype.initialize,
  getOrCreateGMIForSession: GMIManager.prototype.getOrCreateGMIForSession,
  shutdown: GMIManager.prototype.shutdown,
};

describe('AgentOS tool-result continuations', () => {
  const openAgents: AgentOS[] = [];
  const openGmis: GMI[] = [];

  beforeEach(() => {
    vi.spyOn(WorkflowFacade.prototype, 'initialize').mockResolvedValue(undefined);
    vi.spyOn(RagMemoryInitializer.prototype, 'initializeRag').mockResolvedValue(undefined);
    vi.spyOn(PromptEngine.prototype, 'initialize').mockResolvedValue(undefined);
    vi.spyOn(PromptEngine.prototype, 'clearCache').mockResolvedValue(undefined);
    vi.spyOn(GMIManager.prototype, 'initialize').mockResolvedValue(undefined);
    vi.spyOn(GMIManager.prototype, 'shutdown').mockResolvedValue(undefined);
  });

  afterEach(async () => {
    for (const gmi of openGmis.splice(0)) {
      try {
        await gmi.shutdown();
      } catch {
        // best effort cleanup
      }
    }
    for (const agent of openAgents.splice(0)) {
      try {
        await agent.shutdown();
      } catch {
        // best effort cleanup
      }
    }
    vi.restoreAllMocks();
  });

  /**
   * A runtime with lookup_notes and shell_execute registered, over the conversation `conversationId`, which takes
   * `contextConfig` as its settings. The session's GMI is the one the test sets with `useGmi()`, as the GMI manager
   * hands a session the GMI it holds or builds for it.
   */
  async function runtime(
    conversationId: string,
    overrides: Partial<AgentOSConfig> = {},
    contextConfig: ConstructorParameters<typeof ConversationContext>[1] = {},
  ) {
    const context = new ConversationContext(conversationId, contextConfig);
    context.setMetadata('userId', 'user-1');
    let sessionGmi: unknown;
    vi.spyOn(GMIManager.prototype, 'getOrCreateGMIForSession').mockImplementation(
      async () => ({ gmi: sessionGmi, conversationContext: context }) as any,
    );

    const lookup = vi.fn(async () => ({ success: true, output: { notes: ['Standup moved to 10:00.'] } }));
    const shell = vi.fn(async () => ({ success: true, output: { exitCode: 0 } }));
    const agentos = new AgentOS();
    openAgents.push(agentos);
    await agentos.initialize(
      createConfig({
        tools: new Map([
          [
            'lookup_notes',
            {
              description: 'Search the notes of the user.',
              inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
              execute: lookup,
            },
          ],
          [
            'shell_execute',
            {
              description: 'Run a shell command on the host.',
              inputSchema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
              execute: shell,
            },
          ],
        ]),
        ...overrides,
      }),
    );
    vi.spyOn(agentos.getConversationManager(), 'getConversation').mockImplementation(async (id: string) =>
      id === conversationId ? (context as any) : null,
    );

    /**
     * The shipped GMI on a provider that gives `replies`, with the runtime's tool orchestrator and `gmiConfig` over
     * its base config. With `sources`, the persona retrieves on a user turn's query and the retrieval returns them.
     */
    async function shippedGmi(
      replies: ModelReply[],
      options: {
        sources?: RagRetrievedChunk[];
        gmiConfig?: Record<string, unknown>;
        /** Providers besides the persona's, by id: the provider manager serves each model call from the provider it names. */
        providers?: Record<string, unknown>;
      } = {},
    ) {
      const { provider, promptCalls } = scriptedProvider(replies);
      const sources = options.sources;
      const retrieveContext = vi.fn(async (queryText: string) => ({
        queryText,
        retrievedChunks: sources ?? [],
        augmentedContext: (sources ?? []).map((source) => source.content).join('\n'),
      }));
      const gmi = new GMI(`gmi-shipped-${conversationId}`);
      openGmis.push(gmi);
      // The prompt components of each model call, the retrieved context among them.
      const promptEngine = historyPromptEngine();
      const persona = sources
        ? { ...PERSONA, memoryConfig: { enabled: false, ragConfig: { enabled: true, retrievalTriggers: { onUserQuery: true } } } }
        : PERSONA;
      await gmi.initialize(persona as any, {
        ...options.gmiConfig,
        workingMemory: new InMemoryWorkingMemory(),
        ...(sources ? { retrievalAugmentor: { augmenterId: 'stub-retrieval', retrieveContext } as any } : {}),
        promptEngine,
        llmProviderManager: {
          getModelInfo: options.providers
            ? vi.fn(async (modelId: string, providerId?: string) => ({
                modelId,
                providerId: providerId ?? 'mock-provider',
                contextWindowSize: 8192,
                capabilities: ['chat', 'tool_use'],
                supportsStreaming: true,
              }))
            : vi.fn().mockResolvedValue({
                modelId: 'mock-model',
                providerId: 'mock-provider',
                contextWindowSize: 8192,
                capabilities: ['chat', 'tool_use'],
                supportsStreaming: true,
              }),
          getProvider: options.providers
            ? vi.fn((providerId: string) => options.providers?.[providerId] ?? provider)
            : vi.fn().mockReturnValue(provider),
          getProviderForModel: vi.fn().mockReturnValue({ providerId: 'mock-provider' }),
        } as any,
        utilityAI: { summarize: vi.fn(), parseJsonSafe: vi.fn() } as any,
        toolOrchestrator: agentos.getToolOrchestrator(),
        defaultLlmModelId: 'mock-model',
        defaultLlmProviderId: 'mock-provider',
      });
      return { gmi, provider, promptCalls, retrieveContext, promptEngine };
    }

    const input: AgentOSInput = {
      userId: 'user-1',
      sessionId: `session-${conversationId}`,
      conversationId,
      textInput: 'What do my notes say about the standup?',
      selectedPersonaId: 'test-persona',
    };

    /** The pause the conversation holds, as a host reads it. */
    const pending = () => agentos.getPendingExternalToolRequest(conversationId, 'user-1');

    /**
     * Runs the user's turn on the host's GMI and waits for the pause it saves for READ_CALL: a turn saves its pause
     * after it streams the call.
     */
    async function pauseOnRead(host: ReturnType<typeof hostToolGmi>, turnInput: Partial<AgentOSInput> = {}) {
      sessionGmi = host;
      const responses = await collect(agentos.processRequest({ ...input, ...turnInput }));
      const request = responses.find((r) => isActionableToolCallRequestChunk(r));
      expect(request?.toolCalls).toEqual([READ_CALL]);
      await vi.waitFor(() => expect(context.getMetadata(AGENTOS_PENDING_EXTERNAL_TOOL_REQUEST_METADATA_KEY)).toBeDefined());
      const saved = await pending();
      expect(saved?.toolCalls).toEqual([READ_CALL]);
      return { request: request!, saved: saved! };
    }

    return {
      agentos,
      context,
      input,
      lookup,
      shell,
      pending,
      pauseOnRead,
      shippedGmi,
      useGmi: (gmi: unknown) => {
        sessionGmi = gmi;
      },
    };
  }

  /** The tool result the host passes back for READ_CALL. */
  const READ_RESULT = {
    toolCallId: READ_CALL.id,
    toolName: READ_CALL.name,
    toolOutput: 'Standup: see the team notes.',
    isSuccess: true,
  };

  // The conversation that the rolling-summary and history-limit tests at the end of this file run, and the GMI that
  // runs it.

  /** The result the host passes back for WRITE_CALL. */
  const WRITE_RESULT = {
    toolCallId: WRITE_CALL.id,
    toolName: WRITE_CALL.name,
    toolOutput: 'Wrote the summary to notes.txt.',
    isSuccess: true,
  };

  /** The user's messages and the GMI's replies, by the name the tests give each. */
  const TEXTS = {
    question1: 'Where do I keep my notes?',
    reply1: 'In notes.txt.',
    question2: 'What do they cover?',
    reply2: 'The standup and the launch.',
    question3: 'Read the file and write a summary of it back.',
    done: 'The file is read and the summary written.',
    question4: 'What did the file say about the standup?',
    reply4: 'The standup moved to 10:00.',
    question5: 'And about the launch?',
    reply5: 'The launch is on Friday.',
  } as const;

  const NAMES = new Map<unknown, string>(Object.entries(TEXTS).map(([name, text]) => [text, name]));

  /** The name of a message of the conversation: its text's name, `call` for the round's call, `read` and `write` for its results. */
  function nameOf(message: { role: string; content?: unknown; tool_calls?: unknown; tool_call_id?: unknown }): string {
    if (message.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) return 'call';
    if (message.role === 'tool') return message.tool_call_id === READ_CALL.id ? 'read' : 'write';
    return NAMES.get(message.content) ?? `an unexpected ${message.role} message`;
  }

  /**
   * A GMI that answers each user turn with the next of `turns`: a reply, or a stop for the calls the host runs. It
   * keeps the history the runtime hands each turn for its prompt; the host's results for a stop continue the turn to
   * `continuation`.
   */
  function scriptedTurnsGmi(turns: Array<string | ToolCallRequest[]>, continuation: GMIOutput) {
    const histories: Array<Array<{ id: string; role: string; tool_calls?: ToolCallRequest[] | null; tool_call_id?: string | null }>> = [];
    return {
      histories,
      getCurrentPrimaryPersonaId: () => 'test-persona',
      getGMIId: () => 'gmi-scripted-turns',
      getPersona: () => PERSONA,
      processTurnStream: async function* (turnInput?: {
        metadata?: { conversationHistoryForPrompt?: any[] };
      }): AsyncGenerator<any, GMIOutput, undefined> {
        histories.push([...(turnInput?.metadata?.conversationHistoryForPrompt ?? [])]);
        const turn = turns[histories.length - 1];
        if (turn === undefined) {
          throw new Error(`The GMI was given turn ${histories.length}; the test scripted ${turns.length}.`);
        }
        if (Array.isArray(turn)) {
          yield {
            type: GMIOutputChunkType.TOOL_CALL_REQUEST,
            content: turn,
            interactionId: 'interaction-scripted-turns',
            timestamp: new Date(),
            metadata: { executionMode: 'external', requiresExternalToolResult: true },
          };
          return { isFinal: false, responseText: 'I need the file read and the summary written.', toolCalls: turn };
        }
        yield { type: GMIOutputChunkType.TEXT_DELTA, content: turn, interactionId: 'interaction-scripted-turns', timestamp: new Date() };
        return { isFinal: true, responseText: turn };
      },
      hydrateConversationHistory: vi.fn(),
      handleToolResults: vi.fn(async (): Promise<GMIOutput> => continuation),
    };
  }

  /**
   * Runs the conversation's first three turns on `rt`: two questions with their replies, then a turn the GMI stops
   * for READ_CALL and WRITE_CALL, whose results (`results`) the host passes back and whose continuation replies.
   */
  async function runToolRoundTurns(rt: Awaited<ReturnType<typeof runtime>>, results = [READ_RESULT, WRITE_RESULT]) {
    await collect(rt.agentos.processRequest({ ...rt.input, textInput: TEXTS.question1 }));
    await collect(rt.agentos.processRequest({ ...rt.input, textInput: TEXTS.question2 }));
    const stopped = await collect(rt.agentos.processRequest({ ...rt.input, textInput: TEXTS.question3 }));
    const request = stopped.find((r) => isActionableToolCallRequestChunk(r)) as AgentOSToolCallRequestChunk;
    expect(request.toolCalls).toEqual([READ_CALL, WRITE_CALL]);
    await vi.waitFor(() => expect(rt.context.getMetadata(AGENTOS_PENDING_EXTERNAL_TOOL_REQUEST_METADATA_KEY)).toBeDefined());
    const continued = await collect(rt.agentos.handleToolResults(request.streamId, results));
    expect((continued.at(-1) as AgentOSFinalResponseChunk).finalResponseText).toBe(TEXTS.done);
  }

  it('a resumed turn whose model uses a tool the GMI runs itself ends with FINAL_RESPONSE and leaves no pause', async () => {
    const rt = await runtime('conv-internal-tool');
    const { saved } = await rt.pauseOnRead(hostToolGmi());

    // the host resumes the saved pause on a runtime whose session GMI is the shipped one
    const { gmi, provider } = await rt.shippedGmi([{ toolCalls: [LOOKUP_CALL] }, { text: 'Standup moved to 10:00.' }]);
    rt.useGmi(gmi);
    const resumed = await collect(rt.agentos.resumeExternalToolRequest(saved, [READ_RESULT]));

    // the GMI ran lookup_notes itself, once, and answered
    expect(provider.generateCompletionStream).toHaveBeenCalledTimes(2);
    expect(rt.lookup).toHaveBeenCalledTimes(1);

    const last = resumed.at(-1) as AgentOSFinalResponseChunk;
    expect(last.type).toBe(AgentOSResponseChunkType.FINAL_RESPONSE);
    expect(last.finalResponseText).toBe('Standup moved to 10:00.');
    expect(last.finalToolCalls).toEqual([LOOKUP_CALL]);
    expect(resumed.some((r) => isActionableToolCallRequestChunk(r))).toBe(false);
    expect(await rt.pending()).toBeNull();
  });

  it('a continuation that asks the host for a new call stops for exactly that call', async () => {
    const writeCall: ToolCallRequest = { id: 'call-write-1', name: 'write_file', arguments: { path: 'notes.txt' } };
    const host = hostToolGmi({ isFinal: false, responseText: 'Now I write the file.', toolCalls: [writeCall] });
    const rt = await runtime('conv-next-external');
    const { request } = await rt.pauseOnRead(host);

    const continuation = await collect(
      rt.agentos.handleToolResult(request.streamId, READ_CALL.id, READ_CALL.name, READ_RESULT.toolOutput, true),
    );

    expect(host.handleToolResult).toHaveBeenCalledTimes(1);
    const requests = continuation.filter((r) => isActionableToolCallRequestChunk(r));
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ streamId: request.streamId, toolCalls: [writeCall] });
    expect(continuation.at(-1)).toBe(requests[0]);
    expect(continuation.some((r) => r.type === AgentOSResponseChunkType.FINAL_RESPONSE)).toBe(false);
    const saved = await rt.pending();
    expect(saved?.streamId).toBe(request.streamId);
    expect(saved?.toolCalls).toEqual([writeCall]);
  });

  it.each([
    ['a guard that blocks the call on any chunk', false],
    ['a guard that blocks only the calls the runtime runs itself', true],
  ])('%s: a call the gate refused in a resumed turn is never paused on', async (_label, internalOnly) => {
    const rt = await runtime(`conv-refused-${internalOnly ? 'internal' : 'any'}`, {
      guardrailService: shellGuard(internalOnly),
    });
    const { saved } = await rt.pauseOnRead(hostToolGmi());

    const { gmi, provider, promptCalls } = await rt.shippedGmi([
      { toolCalls: [LOOKUP_CALL, SHELL_CALL] },
      { text: 'Standup moved to 10:00. The command was refused.' },
    ]);
    rt.useGmi(gmi);
    const resumed = await collect(rt.agentos.resumeExternalToolRequest(saved, [READ_RESULT]));

    // the gate refused shell_execute before it ran, lookup_notes ran, and the model read both results
    expect(provider.generateCompletionStream).toHaveBeenCalledTimes(2);
    expect(rt.shell).not.toHaveBeenCalled();
    expect(rt.lookup).toHaveBeenCalledTimes(1);
    const refusal = promptCalls[1]?.find((m) => m.role === 'tool' && m.tool_call_id === SHELL_CALL.id);
    expect(String(refusal?.content)).toContain('AUTH_PERMISSION_DENIED');

    const last = resumed.at(-1) as AgentOSFinalResponseChunk;
    expect(last.type).toBe(AgentOSResponseChunkType.FINAL_RESPONSE);
    expect(last.finalResponseText).toBe('Standup moved to 10:00. The command was refused.');
    expect(resumed.some((r) => isActionableToolCallRequestChunk(r))).toBe(false);
    expect(await rt.pending()).toBeNull();
  });

  it('a continuation on the stream asks the gate before each call the GMI runs itself, and a refused call never runs', async () => {
    const rt = await runtime('conv-continuation-gate', { guardrailService: shellGuard(false) });
    const { gmi, provider, promptCalls } = await rt.shippedGmi([
      { toolCalls: [SHELL_CALL] },
      { text: 'The command was refused.' },
    ]);
    // the host's GMI stops the user's turn for READ_CALL; the shipped GMI takes the tool result and runs the rest
    const host = hostToolGmi();
    host.handleToolResult.mockImplementation((...args: any[]) =>
      (gmi.handleToolResult as (...forwarded: any[]) => Promise<GMIOutput>)(...args),
    );
    const { request } = await rt.pauseOnRead(host);

    const continuation = await collect(
      rt.agentos.handleToolResult(request.streamId, READ_CALL.id, READ_CALL.name, READ_RESULT.toolOutput, true),
    );

    expect(host.handleToolResult).toHaveBeenCalledTimes(1);
    expect(provider.generateCompletionStream).toHaveBeenCalledTimes(2);
    expect(rt.shell).not.toHaveBeenCalled();
    const refusal = promptCalls[1]?.find((m) => m.role === 'tool' && m.tool_call_id === SHELL_CALL.id);
    expect(String(refusal?.content)).toContain('AUTH_PERMISSION_DENIED');
    expect(String(refusal?.content)).toContain('A destructive shell command');

    const last = continuation.at(-1) as AgentOSFinalResponseChunk;
    expect(last.type).toBe(AgentOSResponseChunkType.FINAL_RESPONSE);
    expect(last.finalResponseText).toBe('The command was refused.');
    expect(last.finalToolCalls).toEqual([SHELL_CALL]);
    expect(continuation.some((r) => isActionableToolCallRequestChunk(r))).toBe(false);
    expect(await rt.pending()).toBeNull();
  });

  it.each([
    ['on the stream', 'stream'],
    ['resumed from the saved pause', 'resume'],
  ] as const)(
    'a continuation %s judges the calls the GMI runs itself with the sources the turn it continues retrieved',
    async (_label, path) => {
      const rt = await runtime(`conv-continuation-sources-${path}`, { guardrailService: confidentialSourcesGuard() });
      const { gmi, provider, promptCalls, retrieveContext } = await rt.shippedGmi(
        [{ text: 'I will read the notes file first.' }, { toolCalls: [SHELL_CALL] }, { text: 'The command was refused.' }],
        { sources: [PAYROLL_SOURCE] },
      );
      // the shipped GMI runs the user's turn and retrieves the confidential source; the host stops the turn for READ_CALL
      const { request, saved } = await rt.pauseOnRead(hostOverShippedGmi(gmi));
      expect(retrieveContext).toHaveBeenCalledTimes(1);

      const continuation = await collect(
        path === 'stream'
          ? rt.agentos.handleToolResult(request.streamId, READ_CALL.id, READ_CALL.name, READ_RESULT.toolOutput, true)
          : rt.agentos.resumeExternalToolRequest(saved, [READ_RESULT]),
      );

      // the continuation retrieves nothing of its own; the gate judged shell_execute with the turn's source and refused it
      expect(retrieveContext).toHaveBeenCalledTimes(1);
      expect(provider.generateCompletionStream).toHaveBeenCalledTimes(3);
      expect(rt.shell).not.toHaveBeenCalled();
      const refusal = promptCalls[2]?.find((m) => m.role === 'tool' && m.tool_call_id === SHELL_CALL.id);
      expect(String(refusal?.content)).toContain('AUTH_PERMISSION_DENIED');
      expect(String(refusal?.content)).toContain('A shell command in a turn that read confidential sources');

      const last = continuation.at(-1) as AgentOSFinalResponseChunk;
      expect(last.type).toBe(AgentOSResponseChunkType.FINAL_RESPONSE);
      expect(last.finalResponseText).toBe('The command was refused.');
      expect(continuation.some((r) => isActionableToolCallRequestChunk(r))).toBe(false);
      expect(await rt.pending()).toBeNull();
    },
  );

  it.each([
    ['on the stream', 'stream'],
    ['resumed from the saved pause on a GMI that ran none of the turn', 'resume'],
  ] as const)(
    "a continuation %s sends its model call to the provider and model the turn named, over the persona's",
    async (_label, path) => {
      const rt = await runtime(`conv-continuation-provider-${path}`);
      const named = { preferredProviderId: 'anthropic', preferredModelId: 'claude-sonnet-4-0' };
      const anthropic = scriptedProvider(
        path === 'stream' ? [{ text: 'I will read the notes file first.' }, { text: 'From Anthropic.' }] : [{ text: 'From Anthropic.' }],
      );
      anthropic.provider.providerId = 'anthropic';
      // the persona's provider scripts no reply: a model call that reaches it fails the turn
      const { gmi, provider } = await rt.shippedGmi([], { providers: { anthropic: anthropic.provider } });

      let continuation: AgentOSResponse[];
      if (path === 'stream') {
        // the shipped GMI runs the user's turn on the provider it names; the host stops the turn for READ_CALL
        const { request } = await rt.pauseOnRead(hostOverShippedGmi(gmi), { options: named });
        continuation = await collect(
          rt.agentos.handleToolResult(request.streamId, READ_CALL.id, READ_CALL.name, READ_RESULT.toolOutput, true),
        );
      } else {
        // the turn the host stopped ran on another GMI; the resume names the provider and model again, as a host does
        const { saved } = await rt.pauseOnRead(hostToolGmi(), { options: named });
        rt.useGmi(gmi);
        continuation = await collect(rt.agentos.resumeExternalToolRequest(saved, [READ_RESULT], named));
      }

      expect(provider.generateCompletionStream).not.toHaveBeenCalled();
      expect(anthropic.provider.generateCompletionStream.mock.calls.map((call: unknown[]) => call[0])).toEqual(
        path === 'stream' ? ['claude-sonnet-4-0', 'claude-sonnet-4-0'] : ['claude-sonnet-4-0'],
      );
      const last = continuation.at(-1) as AgentOSFinalResponseChunk;
      expect(last.type).toBe(AgentOSResponseChunkType.FINAL_RESPONSE);
      expect(last.finalResponseText).toBe('From Anthropic.');
      expect(await rt.pending()).toBeNull();
    },
  );

  it('a turn with no continuation is unchanged: a call the GMI runs itself ends in FINAL_RESPONSE with no pause', async () => {
    const rt = await runtime('conv-turn-only');
    const { gmi, provider } = await rt.shippedGmi([{ toolCalls: [LOOKUP_CALL] }, { text: 'Standup moved to 10:00.' }]);
    rt.useGmi(gmi);

    const responses = await collect(rt.agentos.processRequest(rt.input));

    expect(provider.generateCompletionStream).toHaveBeenCalledTimes(2);
    expect(rt.lookup).toHaveBeenCalledTimes(1);
    // the stream carries the call as one the runtime runs itself
    const informational = responses.filter(
      (r): r is AgentOSToolCallRequestChunk => r.type === AgentOSResponseChunkType.TOOL_CALL_REQUEST,
    );
    expect(informational.map((r) => [r.executionMode, r.toolCalls])).toEqual([['internal', [LOOKUP_CALL]]]);
    expect(responses.some((r) => isActionableToolCallRequestChunk(r))).toBe(false);

    const last = responses.at(-1) as AgentOSFinalResponseChunk;
    expect(last.type).toBe(AgentOSResponseChunkType.FINAL_RESPONSE);
    expect(last.finalResponseText).toBe('Standup moved to 10:00.');
    expect(last.finalToolCalls).toEqual([LOOKUP_CALL]);
    expect(await rt.pending()).toBeNull();
  });

  it.each([
    ['an output with isFinal: false and no calls', 'conv-not-final-no-calls', { isFinal: false, responseText: 'I am still reading the notes.' } as GMIOutput],
    [
      'an output that leaves isFinal out',
      'conv-unmarked',
      { responseText: 'Now I write the file.', toolCalls: [WRITE_CALL] } as unknown as GMIOutput,
    ],
  ])('%s ends the continuation with FINAL_RESPONSE, as it ends a turn, so the host never waits on an open stream', async (_label, conversationId, output) => {
    const rt = await runtime(conversationId);
    const { request } = await rt.pauseOnRead(hostToolGmi(output));

    const continuation = await collectWithin(
      rt.agentos.handleToolResult(request.streamId, READ_CALL.id, READ_CALL.name, READ_RESULT.toolOutput, true),
      'the continuation',
    );

    const last = continuation.at(-1) as AgentOSFinalResponseChunk;
    expect(last.type).toBe(AgentOSResponseChunkType.FINAL_RESPONSE);
    expect(last.finalResponseText).toBe(output.responseText);
    expect(continuation.some((r) => isActionableToolCallRequestChunk(r))).toBe(false);
    expect(await rt.pending()).toBeNull();
  });

  it.each([
    ['a turn', 'conv-no-reply-turn', false],
    ['a resumed turn', 'conv-no-reply-resumed', true],
  ])('%s that ends with no reply after a tool round the GMI ran leaves the next turn no unanswered call', async (_label, conversationId, resumes) => {
    const rt = await runtime(conversationId);
    const saved = resumes ? (await rt.pauseOnRead(hostToolGmi())).saved : undefined;
    // the GMI stops its tool loop after one round, as it does when the model keeps calling tools; the next turn answers
    const { gmi, provider, promptCalls } = await rt.shippedGmi(
      [{ toolCalls: [LOOKUP_CALL] }, { text: 'Standup moved to 10:00.' }],
      { gmiConfig: { maxToolLoopIterations: 1 } },
    );
    rt.useGmi(gmi);

    const ended = saved
      ? await collect(rt.agentos.resumeExternalToolRequest(saved, [READ_RESULT]))
      : await collect(rt.agentos.processRequest(rt.input));
    const final = ended.at(-1) as AgentOSFinalResponseChunk;
    expect(final.type).toBe(AgentOSResponseChunkType.FINAL_RESPONSE);
    expect(final.finalResponseText).toBeNull();
    expect(final.finalToolCalls).toEqual([LOOKUP_CALL]);
    expect(rt.lookup).toHaveBeenCalledTimes(1);
    // the call's result lives in the GMI's history: the stored conversation names no call it does not answer
    expect(unansweredToolCallIds(rt.context.getAllMessages())).toEqual([]);

    const next = await collect(rt.agentos.processRequest({ ...rt.input, textInput: 'When is the standup now?' }));

    expect((next.at(-1) as AgentOSFinalResponseChunk).finalResponseText).toBe('Standup moved to 10:00.');
    expect(provider.generateCompletionStream).toHaveBeenCalledTimes(2);
    // a provider refuses a request that holds a call with no result
    expect(unansweredToolCallIds(promptCalls[1] ?? [])).toEqual([]);
  });

  it('a turn that streams a call the GMI runs itself and then stops for a host call hands the host that call', async () => {
    const rt = await runtime('conv-mixed-turn');
    rt.useGmi(mixedToolsGmi());

    const responses = await collectWithin(rt.agentos.processRequest(rt.input), 'the turn');

    const requests = responses.filter(
      (r): r is AgentOSToolCallRequestChunk => r.type === AgentOSResponseChunkType.TOOL_CALL_REQUEST,
    );
    expect(requests.map((r) => [r.executionMode, r.toolCalls])).toEqual([
      ['internal', [LOOKUP_CALL]],
      ['external', [READ_CALL]],
    ]);
    expect(isActionableToolCallRequestChunk(responses.at(-1))).toBe(true);
    expect((await rt.pending())?.toolCalls).toEqual([READ_CALL]);
  });

  it('a turn that streams a request naming no call and then stops for a host call hands the host that call', async () => {
    const rt = await runtime('conv-empty-request');
    rt.useGmi(emptyRequestGmi());

    const responses = await collectWithin(rt.agentos.processRequest(rt.input), 'the turn');

    // a request that names no call gives the host nothing to run, and the host stops reading at a request
    const requests = responses.filter(
      (r): r is AgentOSToolCallRequestChunk => r.type === AgentOSResponseChunkType.TOOL_CALL_REQUEST,
    );
    expect(requests.map((r) => r.toolCalls)).toEqual([[READ_CALL]]);
    expect(isActionableToolCallRequestChunk(responses.at(-1))).toBe(true);
    expect((await rt.pending())?.toolCalls).toEqual([READ_CALL]);
  });

  it.each([
    ['one request that names part of the calls it stops for', 'conv-streamed-part', [[READ_CALL]], [READ_CALL, WRITE_CALL]],
    ['a request for each call it stops for', 'conv-streamed-each', [[READ_CALL], [WRITE_CALL]], [READ_CALL, WRITE_CALL]],
    ['a request that names a call it does not stop for', 'conv-streamed-more', [[READ_CALL, WRITE_CALL]], [READ_CALL]],
  ])('a turn whose GMI streamed %s hands the host one request for exactly the calls it saved', async (_label, conversationId, streamed, pauseCalls) => {
    const rt = await runtime(conversationId);
    rt.useGmi(streamingRequestsGmi(streamed, { isFinal: false, responseText: 'I need the notes file first.', toolCalls: pauseCalls }));

    const responses = await collectWithin(rt.agentos.processRequest(rt.input), 'the turn');

    // the host stops reading at the first request it acts on, so that request names every call the turn waits on
    const requests = responses.filter(isActionableToolCallRequestChunk);
    expect(requests.map((r) => r.toolCalls)).toEqual([pauseCalls]);
    expect(responses.at(-1)).toBe(requests[0]);
    // the pause is saved before the host reads its request
    expect((await rt.pending())?.toolCalls).toEqual(pauseCalls);
  });

  it("a turn that streams its request for host calls before its text hands the host the text, then the GMI's request", async () => {
    const rt = await runtime('conv-streamed-text');
    rt.useGmi(
      streamingRequestsGmi([[READ_CALL], 'Reading your notes.'], {
        isFinal: false,
        responseText: 'I need the notes file first.',
        toolCalls: [READ_CALL],
      }),
    );

    const responses = await collectWithin(rt.agentos.processRequest(rt.input), 'the turn');

    // the request waits for the GMI's output, so the text the GMI streamed after it reaches the host before it
    expect(
      responses
        .filter((r) => r.type === AgentOSResponseChunkType.TEXT_DELTA || r.type === AgentOSResponseChunkType.TOOL_CALL_REQUEST)
        .map((r) => r.type),
    ).toEqual([AgentOSResponseChunkType.TEXT_DELTA, AgentOSResponseChunkType.TOOL_CALL_REQUEST]);
    const request = responses.at(-1) as AgentOSToolCallRequestChunk;
    expect(isActionableToolCallRequestChunk(request)).toBe(true);
    // the GMI's own request, which names exactly the calls the turn stops for
    expect(request.toolCalls).toEqual([READ_CALL]);
    expect(request.rationale).toBe(STREAMED_RATIONALE);
    expect((await rt.pending())?.toolCalls).toEqual([READ_CALL]);
  });

  it('a turn whose GMI streamed a request for host calls and then ends without stopping hands the host its FINAL_RESPONSE', async () => {
    const rt = await runtime('conv-streamed-no-pause');
    rt.useGmi(streamingRequestsGmi([[READ_CALL]], { isFinal: true, responseText: 'Standup moved to 10:00.' }));

    const responses = await collectWithin(rt.agentos.processRequest(rt.input), 'the turn');

    // the turn waits on no call, and a request would stop the host's read before the reply
    expect(responses.some((r) => isActionableToolCallRequestChunk(r))).toBe(false);
    const final = responses.at(-1) as AgentOSFinalResponseChunk;
    expect(final.type).toBe(AgentOSResponseChunkType.FINAL_RESPONSE);
    expect(final.finalResponseText).toBe('Standup moved to 10:00.');
    expect(await rt.pending()).toBeNull();
  });

  it.each([
    ['an output that lists the calls the GMI ran', 'conv-final-calls', [LOOKUP_CALL]],
    ['an output with no calls', 'conv-final-plain', undefined],
  ])('%s: the continuation ends with a FINAL_RESPONSE that holds the reply, its sources and its structured value', async (_label, conversationId, toolCalls) => {
    const rt = await runtime(conversationId);
    const reply = '**Standup** moved to 10:00.';
    const { request } = await rt.pauseOnRead(
      hostToolGmi({ isFinal: true, responseText: reply, toolCalls, ragSources: SOURCES, structuredOutput: STRUCTURED }),
    );

    const continuation = await collect(
      rt.agentos.handleToolResult(request.streamId, READ_CALL.id, READ_CALL.name, READ_RESULT.toolOutput, true),
    );

    const final = continuation.at(-1) as AgentOSFinalResponseChunk;
    expect(final.type).toBe(AgentOSResponseChunkType.FINAL_RESPONSE);
    expect(final.finalResponseText).toBe(reply);
    expect(final.finalToolCalls).toEqual(toolCalls);
    expect(final.ragSources).toEqual(SOURCES);
    expect(final.structured).toEqual(STRUCTURED);
    // the plain text a voice host speaks, as a turn's final response carries it
    expect(final.finalResponseTextPlain).toBe('Standup moved to 10:00.');
    const stored = (final.updatedConversationContext as unknown as { messages: Array<{ role: string; content: unknown }> }).messages;
    expect(stored.at(-1)).toMatchObject({ role: 'assistant', content: reply });
  });

  it.each([
    ['streamed its recall capture', 'conv-recall-streamed', true],
    ['streamed no recall capture', 'conv-recall-quiet', false],
  ])("a turn that %s and stopped for the host: the continuation's FINAL_RESPONSE carries the serving hop's record only when the stream announced a capture", async (_label, conversationId, announce) => {
    const rt = await runtime(conversationId);
    const { request } = await rt.pauseOnRead(memoryRecallToolGmi(announce) as unknown as ReturnType<typeof hostToolGmi>);

    const continuation = await collect(
      rt.agentos.handleToolResult(request.streamId, READ_CALL.id, READ_CALL.name, READ_RESULT.toolOutput, true),
    );

    const final = continuation.at(-1) as AgentOSFinalResponseChunk;
    expect(final.type).toBe(AgentOSResponseChunkType.FINAL_RESPONSE);
    expect(final.finalResponseText).toBe('Done.');
    // The paused output's record, with the hop's budget and delivery, not the assembly's record the stream announced.
    if (announce) expect(final.memoryRecall).toEqual(HOP_RECALL_CAPTURE);
    else expect('memoryRecall' in final).toBe(false);
  });

  it('a turn ends with a FINAL_RESPONSE that holds the reply as plain text', async () => {
    const rt = await runtime('conv-plain-text');
    const { gmi } = await rt.shippedGmi([{ text: '**Standup** moved to 10:00.' }]);
    rt.useGmi(gmi);

    const responses = await collect(rt.agentos.processRequest(rt.input));

    const final = responses.at(-1) as AgentOSFinalResponseChunk;
    expect(final.type).toBe(AgentOSResponseChunkType.FINAL_RESPONSE);
    expect(final.finalResponseText).toBe('**Standup** moved to 10:00.');
    expect(final.finalResponseTextPlain).toBe('Standup moved to 10:00.');
  });

  it("a supervisor's rewrite of a final response leaves the original reply in none of its fields", async () => {
    const rt = await runtime('conv-supervised');
    const { gmi } = await rt.shippedGmi([{ text: '**Standup** moved to 10:00, in room 4B.' }]);
    rt.useGmi(gmi);
    const supervisor: ICrossAgentGuardrailService = {
      id: 'room-redactor',
      canInterruptOthers: true,
      async evaluateCrossAgentOutput({ chunk }) {
        return chunk.type === AgentOSResponseChunkType.FINAL_RESPONSE
          ? { action: GuardrailAction.SANITIZE, modifiedText: 'Standup moved to 10:00.' }
          : null;
      },
    };

    const supervised = await collect(
      wrapWithCrossAgentGuardrails(
        [supervisor],
        { sourceAgentId: 'notes-agent', observerAgentId: 'supervisor' },
        { userId: 'user-1', sessionId: rt.input.sessionId, personaId: 'test-persona', conversationId: 'conv-supervised' },
        rt.agentos.processRequest(rt.input),
        { streamId: 'supervised-notes-agent' },
      ),
    );

    const final = supervised.at(-1) as AgentOSFinalResponseChunk;
    expect(final.type).toBe(AgentOSResponseChunkType.FINAL_RESPONSE);
    expect(final.finalResponseText).toBe('Standup moved to 10:00.');
    // the plain text a voice host speaks, and the conversation the chunk carries, read the rewrite too
    expect(final.finalResponseTextPlain).toBe('Standup moved to 10:00.');
    const carried = (final.updatedConversationContext as unknown as { messages: Array<{ role: string; content: unknown }> }).messages;
    expect(carried.filter((m) => m.role === 'assistant').map((m) => m.content)).toEqual(['Standup moved to 10:00.']);
  });

  it("a supervisor's rewrite of a structured reply withdraws the value parsed from the reply it replaced", async () => {
    const rt = await runtime('conv-supervised-structured');
    rt.useGmi(structuredReplyGmi(ROOM_REPLY, ROOM_STRUCTURED));

    const supervised = await collect(
      wrapWithCrossAgentGuardrails(
        [finalSupervisor(ROOMLESS_REPLY)],
        { sourceAgentId: 'notes-agent', observerAgentId: 'supervisor' },
        { userId: 'user-1', sessionId: rt.input.sessionId, personaId: 'test-persona', conversationId: 'conv-supervised-structured' },
        rt.agentos.processRequest(rt.input),
        { streamId: 'supervised-structured' },
      ),
    );

    const final = supervised.at(-1) as AgentOSFinalResponseChunk;
    expect(final.type).toBe(AgentOSResponseChunkType.FINAL_RESPONSE);
    expect(final.finalResponseText).toBe(ROOMLESS_REPLY);
    // the wrapper holds no schema to check the rewrite against, so the value parsed from the original does not reach the host
    expect(final.structured).toMatchObject({ value: null, meta: { schemaName: 'standup', valid: false, stage: 'post_guardrail' } });
  });

  it.each([
    ["an output guard's rewrite", 'conv-plain-rewrite', 'rewrite'],
    ["a supervisor's rewrite", 'conv-plain-supervised', 'supervisor'],
    ["an output guard's fixed reply for a block", 'conv-plain-block', 'block'],
  ] as const)('%s of a final response reaches the host as plain text, as a turn renders its own reply', async (_label, conversationId, mode) => {
    const reply = '**Standup** moved to [10:00](https://example.com/standup).';
    const guardrailService = mode === 'rewrite' ? finalRewriter(reply) : mode === 'block' ? finalBlocker(reply) : undefined;
    const rt = await runtime(conversationId, guardrailService ? { guardrailService } : {});
    const { gmi } = await rt.shippedGmi([{ text: 'Standup moved to 10:00, in room 4B.' }]);
    rt.useGmi(gmi);
    const turn = rt.agentos.processRequest(rt.input);

    const responses = await collect(
      mode === 'supervisor'
        ? wrapWithCrossAgentGuardrails(
            [finalSupervisor(reply)],
            { sourceAgentId: 'notes-agent', observerAgentId: 'supervisor' },
            { userId: 'user-1', sessionId: rt.input.sessionId, personaId: 'test-persona', conversationId },
            turn,
            { streamId: `supervised-${conversationId}` },
          )
        : turn,
    );

    const final = responses.at(-1) as AgentOSFinalResponseChunk;
    expect(final.type).toBe(AgentOSResponseChunkType.FINAL_RESPONSE);
    expect(final.finalResponseText).toBe(reply);
    // the plain text a voice host speaks
    expect(final.finalResponseTextPlain).toBe('Standup moved to 10:00.');
  });

  it('in hold mode, the text before a host request reaches the guards as a reply with its plain text, as a final reply does', async () => {
    const plain: Array<string | null | undefined> = [];
    const recorder: IGuardrailService = {
      id: 'plain-recorder',
      async evaluateOutput({ chunk }: GuardrailOutputPayload) {
        if (chunk.type === AgentOSResponseChunkType.FINAL_RESPONSE) {
          plain.push((chunk as AgentOSFinalResponseChunk).finalResponseTextPlain);
        }
        return null;
      },
    };
    const rt = await runtime('conv-hold-plain', { guardrailService: recorder, guardrailOutputMode: 'hold' });
    rt.useGmi(
      streamingRequestsGmi(['**Reading** your notes.', [READ_CALL]], {
        isFinal: false,
        responseText: 'I need the notes file first.',
        toolCalls: [READ_CALL],
      }),
    );

    const responses = await collectWithin(rt.agentos.processRequest(rt.input), 'the turn');

    expect(isActionableToolCallRequestChunk(responses.at(-1))).toBe(true);
    expect(plain).toEqual(['Reading your notes.']);
  });

  it("an output guard's rewrite of a continuation's structured reply withdraws the value parsed from the reply it replaced", async () => {
    const rt = await runtime('conv-guarded-structured', { guardrailService: finalRewriter(ROOMLESS_REPLY) });
    const { request } = await rt.pauseOnRead(
      hostToolGmi({ isFinal: true, responseText: ROOM_REPLY, structuredOutput: ROOM_STRUCTURED }),
    );

    const continuation = await collect(
      rt.agentos.handleToolResult(request.streamId, READ_CALL.id, READ_CALL.name, READ_RESULT.toolOutput, true),
    );

    const final = continuation.at(-1) as AgentOSFinalResponseChunk;
    expect(final.type).toBe(AgentOSResponseChunkType.FINAL_RESPONSE);
    expect(final.finalResponseText).toBe(ROOMLESS_REPLY);
    // a continuation holds no schema to check the rewrite against, so the value parsed from the original does not reach the host
    expect(final.structured).toMatchObject({ value: null, meta: { schemaName: 'standup', valid: false, stage: 'post_guardrail' } });
  });

  it.each([
    ["an output guard's rewrite", 'conv-audio-rewrite', 'guard', '**Standup** moved to 10:00.'],
    ["a supervisor's rewrite", 'conv-audio-supervised', 'supervisor', '**Standup** moved to 10:00.'],
    ["an output guard's removal", 'conv-audio-removed', 'guard', null],
  ] as const)('%s of a final response leaves the reply it replaced out of the audio output', async (_label, conversationId, mode, rewrite) => {
    const reply = 'Standup moved to 10:00, in room 4B.';
    const rt = await runtime(conversationId, mode === 'guard' ? { guardrailService: finalRewriter(rewrite) } : {});
    rt.useGmi(replyGmi({ isFinal: true, responseText: reply, audioOutput: audioOf(reply) }));
    const turn = rt.agentos.processRequest(rt.input);

    const responses = await collect(
      mode === 'supervisor'
        ? wrapWithCrossAgentGuardrails(
            [finalSupervisor(rewrite)],
            { sourceAgentId: 'notes-agent', observerAgentId: 'supervisor' },
            { userId: 'user-1', sessionId: rt.input.sessionId, personaId: 'test-persona', conversationId },
            turn,
            { streamId: `supervised-${conversationId}` },
          )
        : turn,
    );

    const final = responses.at(-1) as AgentOSFinalResponseChunk;
    expect(final.type).toBe(AgentOSResponseChunkType.FINAL_RESPONSE);
    expect(final.finalResponseText).toBe(rewrite);
    // the voice settings stay and speak the rewrite as plain text; the audio file spoke the reply it replaced, and a
    // removed reply leaves nothing to speak
    expect(final.audioOutput).toEqual(
      rewrite === null
        ? undefined
        : { provider: 'test-tts', voiceId: 'voice-1', textToSpeak: 'Standup moved to 10:00.', format: 'mp3' },
    );
  });

  it.each([
    ["an output guard's SANITIZE of a continuation's reply", 'conv-unchanged-guarded', 'guard'],
    ["a supervisor's SANITIZE of a turn's reply", 'conv-unchanged-supervised', 'supervisor'],
  ] as const)('%s that leaves the reply as it was keeps the value parsed from it and its audio output', async (_label, conversationId, mode) => {
    const output: GMIOutput = {
      isFinal: true,
      responseText: ROOM_REPLY,
      structuredOutput: ROOM_STRUCTURED,
      audioOutput: audioOf(ROOM_REPLY),
    };
    let responses: AgentOSResponse[];
    if (mode === 'guard') {
      const rt = await runtime(conversationId, { guardrailService: finalRewriter(ROOM_REPLY) });
      const { request } = await rt.pauseOnRead(hostToolGmi(output));
      responses = await collect(
        rt.agentos.handleToolResult(request.streamId, READ_CALL.id, READ_CALL.name, READ_RESULT.toolOutput, true),
      );
    } else {
      const rt = await runtime(conversationId);
      rt.useGmi(replyGmi({ ...output, responseText: ROOM_REPLY }));
      responses = await collect(
        wrapWithCrossAgentGuardrails(
          [finalSupervisor(ROOM_REPLY)],
          { sourceAgentId: 'notes-agent', observerAgentId: 'supervisor' },
          { userId: 'user-1', sessionId: rt.input.sessionId, personaId: 'test-persona', conversationId },
          rt.agentos.processRequest(rt.input),
          { streamId: `supervised-${conversationId}` },
        ),
      );
    }

    const final = responses.at(-1) as AgentOSFinalResponseChunk;
    expect(final.type).toBe(AgentOSResponseChunkType.FINAL_RESPONSE);
    expect(final.finalResponseText).toBe(ROOM_REPLY);
    // the guard rewrote nothing, so the value parsed from the reply and the audio made of it still hold
    expect(final.structured).toEqual(ROOM_STRUCTURED);
    expect(final.audioOutput).toEqual(audioOf(ROOM_REPLY));
  });

  it("every output guard evaluation of a continuation's reply reads the sources the GMI used", async () => {
    const recorder = sourcesRecorder();
    const rt = await runtime('conv-guarded-sources', { guardrailService: recorder.guard });
    const { request } = await rt.pauseOnRead(
      hostToolGmi({ isFinal: true, responseText: 'Standup moved to 10:00.', ragSources: SOURCES }),
    );
    recorder.seen.length = 0;

    await collect(rt.agentos.handleToolResult(request.streamId, READ_CALL.id, READ_CALL.name, READ_RESULT.toolOutput, true));

    // as on a turn, where the sources reach the stream before the text
    expect(recorder.seen).toEqual([
      [AgentOSResponseChunkType.TEXT_DELTA, SOURCES],
      [AgentOSResponseChunkType.FINAL_RESPONSE, SOURCES],
    ]);
  });

  /** The tool messages of the conversation that answer `callId`. */
  const answersOf = (context: ConversationContext, callId: string) =>
    context.getAllMessages().filter((message) => message.role === 'tool' && message.tool_call_id === callId);

  it('a new turn on a conversation that holds a pause answers its calls as not run, so the model reads no call without its result', async () => {
    const rt = await runtime('conv-new-turn-ends-pause');
    const host = hostToolGmi();
    const { request } = await rt.pauseOnRead(host);

    // the host never passes READ_CALL's result: the user asks something else, and the shipped GMI answers
    const { gmi, provider, promptCalls } = await rt.shippedGmi([{ text: 'Standup moved to 10:00.' }]);
    rt.useGmi(gmi);
    const next = await collect(rt.agentos.processRequest({ ...rt.input, textInput: 'Never mind the file. When is the standup?' }));

    expect((next.at(-1) as AgentOSFinalResponseChunk).finalResponseText).toBe('Standup moved to 10:00.');
    expect(provider.generateCompletionStream).toHaveBeenCalledTimes(1);
    // a provider refuses a request that holds a call with no result; the model reads that the call did not run
    expect(unansweredToolCallIds(promptCalls[0] ?? [])).toEqual([]);
    const notRun = promptCalls[0]?.find((m) => m.role === 'tool' && m.tool_call_id === READ_CALL.id);
    expect(String(notRun?.content)).toContain('EXTERNAL_TOOL_NOT_RUN');
    // the answer follows the pause's assistant message, before the new question
    const messages = rt.context.getAllMessages() as any[];
    const pauseAt = messages.findIndex(
      (m) => m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.some((call: ToolCallRequest) => call.id === READ_CALL.id),
    );
    expect(pauseAt).toBeGreaterThanOrEqual(0);
    expect(messages[pauseAt + 1]).toMatchObject({ role: 'tool', tool_call_id: READ_CALL.id });
    expect(messages[pauseAt + 2]).toMatchObject({ role: 'user', content: 'Never mind the file. When is the standup?' });
    expect(await rt.pending()).toBeNull();

    // the stream that stopped for the call takes no result once the conversation moved on
    const late = await collect(
      rt.agentos.handleToolResult(request.streamId, READ_CALL.id, READ_CALL.name, READ_RESULT.toolOutput, true),
    );
    expect(late.map((r) => r.type)).toEqual([AgentOSResponseChunkType.ERROR]);
    expect(host.handleToolResult).not.toHaveBeenCalled();
    expect(answersOf(rt.context, READ_CALL.id)).toHaveLength(1);
  });

  it('a result passed on the stream of a pause a resume already continued is refused, and the GMI takes it once', async () => {
    const rt = await runtime('conv-resumed-then-stream');
    const host = hostToolGmi();
    const { request, saved } = await rt.pauseOnRead(host);

    const resumed = await collect(rt.agentos.resumeExternalToolRequest(saved, [READ_RESULT]));
    expect(resumed.at(-1)?.type).toBe(AgentOSResponseChunkType.FINAL_RESPONSE);
    expect(host.handleToolResult).toHaveBeenCalledTimes(1);
    const messagesAfterResume = rt.context.getAllMessages().length;

    // the host passes the same result on the turn's stream as well, as a retry does
    const late = await collect(
      rt.agentos.handleToolResult(request.streamId, READ_CALL.id, READ_CALL.name, READ_RESULT.toolOutput, true),
    );

    expect(late.map((r) => r.type)).toEqual([AgentOSResponseChunkType.ERROR]);
    expect(host.handleToolResult).toHaveBeenCalledTimes(1);
    expect(rt.context.getAllMessages()).toHaveLength(messagesAfterResume);
    expect(answersOf(rt.context, READ_CALL.id)).toHaveLength(1);
  });

  it('a result for a call the stream no longer waits on is refused, and the pause the stream waits on stays', async () => {
    const host = hostToolGmi({ isFinal: false, responseText: 'Now I write the file.', toolCalls: [WRITE_CALL] });
    const rt = await runtime('conv-stale-result');
    const { request } = await rt.pauseOnRead(host);
    const first = await collect(
      rt.agentos.handleToolResult(request.streamId, READ_CALL.id, READ_CALL.name, READ_RESULT.toolOutput, true),
    );
    expect(first.filter((r) => isActionableToolCallRequestChunk(r)).map((r) => (r as AgentOSToolCallRequestChunk).toolCalls)).toEqual([
      [WRITE_CALL],
    ]);
    const messagesAfterFirst = rt.context.getAllMessages().length;

    // the host passes READ_CALL's result again, as a retry of the first does
    const stale = await collect(
      rt.agentos.handleToolResult(request.streamId, READ_CALL.id, READ_CALL.name, READ_RESULT.toolOutput, true),
    );

    expect(stale.map((r) => r.type)).toEqual([AgentOSResponseChunkType.ERROR]);
    expect((stale[0] as AgentOSErrorChunk).code).toBe('SYS_INVALID_STATE');
    expect(host.handleToolResult).toHaveBeenCalledTimes(1);
    expect(rt.context.getAllMessages()).toHaveLength(messagesAfterFirst);
    expect(answersOf(rt.context, READ_CALL.id)).toHaveLength(1);
    const pause = await rt.pending();
    expect(pause?.streamId).toBe(request.streamId);
    expect(pause?.toolCalls).toEqual([WRITE_CALL]);
  });

  it.each([
    ['on the stream', 'stream'],
    ['resumed from the saved pause', 'resume'],
  ] as const)(
    'a continuation %s of the shipped GMI gives the output guards and the host the sources the turn it continues retrieved',
    async (_label, path) => {
      const recorder = sourcesRecorder();
      const rt = await runtime(`conv-continued-sources-${path}`, { guardrailService: recorder.guard });
      const { gmi, retrieveContext, promptEngine } = await rt.shippedGmi(
        [{ text: 'I will read the notes file first.' }, { text: 'Payroll runs on Friday.' }],
        { sources: [PAYROLL_SOURCE] },
      );
      // the shipped GMI runs the user's turn and retrieves the source; the host stops the turn for READ_CALL
      const { request, saved } = await rt.pauseOnRead(hostOverShippedGmi(gmi));
      expect(retrieveContext).toHaveBeenCalledTimes(1);
      recorder.seen.length = 0;

      const continuation = await collect(
        path === 'stream'
          ? rt.agentos.handleToolResult(request.streamId, READ_CALL.id, READ_CALL.name, READ_RESULT.toolOutput, true)
          : rt.agentos.resumeExternalToolRequest(saved, [READ_RESULT]),
      );

      // the continuation retrieves nothing of its own; its reply was written from the turn's source
      expect(retrieveContext).toHaveBeenCalledTimes(1);
      // and its model call is given the text the turn's retrieval returned, as the turn's own call was
      const builds = promptEngine.constructPrompt.mock.calls.map(([components]) => String((components as { retrievedContext?: unknown }).retrievedContext ?? ''));
      expect(builds.length).toBeGreaterThanOrEqual(2);
      expect(builds[0]).toContain(PAYROLL_SOURCE.content);
      expect(builds.at(-1)).toContain(PAYROLL_SOURCE.content);
      const last = continuation.at(-1) as AgentOSFinalResponseChunk;
      expect(last.type).toBe(AgentOSResponseChunkType.FINAL_RESPONSE);
      expect(last.finalResponseText).toBe('Payroll runs on Friday.');
      expect(last.ragSources).toEqual([PAYROLL_SOURCE]);
      expect(recorder.seen).toEqual([
        [AgentOSResponseChunkType.TEXT_DELTA, [PAYROLL_SOURCE]],
        [AgentOSResponseChunkType.FINAL_RESPONSE, [PAYROLL_SOURCE]],
      ]);
    },
  );

  it('with conversational persistence off, a pause and its continuation leave no message in the conversation, so the next turn sends no call without its result', async () => {
    const rt = await runtime('conv-unrecorded', { orchestratorConfig: { enableConversationalPersistence: false } });
    const { request } = await rt.pauseOnRead(hostToolGmi());
    const continued = await collect(
      rt.agentos.handleToolResult(request.streamId, READ_CALL.id, READ_CALL.name, READ_RESULT.toolOutput, true),
    );
    expect(continued.at(-1)?.type).toBe(AgentOSResponseChunkType.FINAL_RESPONSE);
    // the runtime records no message in a conversation it does not persist
    expect(rt.context.getAllMessages()).toEqual([]);

    const { gmi, promptCalls } = await rt.shippedGmi([{ text: 'Standup moved to 10:00.' }]);
    rt.useGmi(gmi);
    const next = await collect(rt.agentos.processRequest({ ...rt.input, textInput: 'When is the standup now?' }));

    expect((next.at(-1) as AgentOSFinalResponseChunk).finalResponseText).toBe('Standup moved to 10:00.');
    expect(unansweredToolCallIds(promptCalls[0] ?? [])).toEqual([]);
  });

  it("with conversational persistence off, a resume continues on the GMI's own history", async () => {
    const rt = await runtime('conv-unrecorded-resume', { orchestratorConfig: { enableConversationalPersistence: false } });
    const host = hostToolGmi();
    const { saved } = await rt.pauseOnRead(host);

    const resumed = await collect(rt.agentos.resumeExternalToolRequest(saved, [READ_RESULT]));

    expect(resumed.at(-1)?.type).toBe(AgentOSResponseChunkType.FINAL_RESPONSE);
    expect(host.handleToolResult).toHaveBeenCalledTimes(1);
    // the conversation holds no history the runtime recorded, so none replaces the GMI's
    expect(host.hydrateConversationHistory).not.toHaveBeenCalled();
  });

  it('with conversational persistence off, a pause an output guard blocked leaves no message in the conversation, so the next turn reads the GMI\'s own history', async () => {
    const readBlocker: IGuardrailService = {
      id: 'read-blocker',
      config: { evaluateToolCalls: true },
      async evaluateOutput({ chunk }: GuardrailOutputPayload) {
        return chunk.type === AgentOSResponseChunkType.TOOL_CALL_REQUEST &&
          (chunk as AgentOSToolCallRequestChunk).toolCalls.some((call) => call.id === READ_CALL.id)
          ? { action: GuardrailAction.BLOCK, reason: 'The notes file is private.', reasonCode: 'NOTES_PRIVATE' }
          : null;
      },
    };
    const rt = await runtime('conv-unrecorded-block', {
      orchestratorConfig: { enableConversationalPersistence: false },
      guardrailService: readBlocker,
    });
    rt.useGmi(hostToolGmi());

    const blocked = await collect(rt.agentos.processRequest(rt.input));

    // the guard's verdict ends the stream, and the pause the turn saved for the call is dropped before it
    expect(blocked.some((r) => isActionableToolCallRequestChunk(r))).toBe(false);
    expect((blocked.at(-1) as AgentOSErrorChunk).code).toBe('NOTES_PRIVATE');
    expect(await rt.pending()).toBeNull();
    // the runtime records neither the call nor its refusal in a conversation it does not persist
    expect(rt.context.getAllMessages()).toEqual([]);

    const { gmi, promptCalls } = await rt.shippedGmi([{ text: 'Standup moved to 10:00.' }]);
    rt.useGmi(gmi);
    const next = await collect(rt.agentos.processRequest({ ...rt.input, textInput: 'When is the standup now?' }));

    expect((next.at(-1) as AgentOSFinalResponseChunk).finalResponseText).toBe('Standup moved to 10:00.');
    // no history from the conversation replaces the GMI's own: the model reads the question alone
    expect(promptCalls[0]?.map((message) => message.role)).toEqual(['user']);
  });

  it('results for part of a pause answer the calls they leave out as not run, before the GMI writes again', async () => {
    const rt = await runtime('conv-partial-results');
    const host = hostToolGmi();
    host.processTurnStream = async function* (): AsyncGenerator<any, GMIOutput, undefined> {
      yield {
        type: GMIOutputChunkType.TOOL_CALL_REQUEST,
        content: [READ_CALL, WRITE_CALL],
        interactionId: 'interaction-two-calls',
        timestamp: new Date(),
        metadata: { executionMode: 'external', requiresExternalToolResult: true },
      };
      return { isFinal: false, responseText: 'I need the notes file read and written.', toolCalls: [READ_CALL, WRITE_CALL] };
    };
    rt.useGmi(host);
    const first = await collect(rt.agentos.processRequest(rt.input));
    const request = first.find((r) => isActionableToolCallRequestChunk(r)) as AgentOSToolCallRequestChunk;
    expect(request.toolCalls).toEqual([READ_CALL, WRITE_CALL]);

    // the host passes READ_CALL's result alone, and the GMI's continuation answers
    const continued = await collect(
      rt.agentos.handleToolResult(request.streamId, READ_CALL.id, READ_CALL.name, READ_RESULT.toolOutput, true),
    );

    expect(continued.at(-1)?.type).toBe(AgentOSResponseChunkType.FINAL_RESPONSE);
    const messages = rt.context.getAllMessages() as any[];
    // a provider refuses a request that holds a call with no result
    expect(unansweredToolCallIds(messages)).toEqual([]);
    expect(answersOf(rt.context, READ_CALL.id)).toHaveLength(1);
    const left = answersOf(rt.context, WRITE_CALL.id);
    expect(left).toHaveLength(1);
    expect(String(left[0]?.content)).toContain('EXTERNAL_TOOL_NOT_RUN');
    // the call left out is answered before the reply the continuation stored
    const replyAt = messages.findIndex((m) => m.role === 'assistant' && m.content === 'Done.');
    expect(replyAt).toBeGreaterThan(0);
    expect(messages.findIndex((m) => m.role === 'tool' && m.tool_call_id === WRITE_CALL.id)).toBeLessThan(replyAt);
  });

  it.each(['stream', 'resume'] as const)(
    'refuses a same-conversation turn during a %s continuation before acquiring its GMI or recording it',
    async (mode) => {
      const rt = await runtime(`conv-turn-during-${mode}`);
      const host = hostToolGmi({ isFinal: true, responseText: TEXTS.done });
      const { request, saved } = await rt.pauseOnRead(host);
      let started!: () => void;
      const continuingStarted = new Promise<void>((resolve) => {
        started = resolve;
      });
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      if (mode === 'resume') {
        // The resume has taken the pause when it closes the old stream.
        const streamingManager = (rt.agentos as any).streamingManager;
        const closeStream = streamingManager.closeStream.bind(streamingManager);
        vi.spyOn(streamingManager, 'closeStream').mockImplementation(async (...args: unknown[]) => {
          if (args[0] === request.streamId) {
            started();
            await released;
          }
          return closeStream(...args);
        });
      } else {
        host.handleToolResult.mockImplementationOnce(async () => {
          started();
          await released;
          return { isFinal: true, responseText: TEXTS.done };
        });
      }
      const continuing = collectWithin(
        mode === 'resume'
          ? rt.agentos.resumeExternalToolRequest(saved, [READ_RESULT])
          : rt.agentos.handleToolResults(request.streamId, [READ_RESULT]),
        'the continuation',
      );
      const nextInput = { ...rt.input, textInput: TEXTS.question4 };
      let continued: AgentOSResponse[];
      try {
        await Promise.race([continuingStarted, continuing.then(() => {
          throw new Error('The continuation ended before reaching the test barrier.');
        })]);
        const acquisition = vi.mocked(GMIManager.prototype.getOrCreateGMIForSession);
        const acquisitions = acquisition.mock.calls.length;
        await expect(collect(rt.agentos.processRequest(nextInput))).rejects.toMatchObject({
          code: 'SYS_INVALID_STATE',
          message: expect.stringMatching(/retry/i),
        });
        expect(acquisition).toHaveBeenCalledTimes(acquisitions);
      } finally {
        release();
        continued = await continuing;
      }

      expect((continued.at(-1) as AgentOSFinalResponseChunk).finalResponseText).toBe(TEXTS.done);
      expect(host.handleToolResult).toHaveBeenCalledTimes(1);
      expect(rt.context.getAllMessages()).toMatchObject([
        { role: 'user', content: rt.input.textInput },
        { role: 'assistant', tool_calls: [{ id: READ_CALL.id }] },
        { role: 'tool', tool_call_id: READ_CALL.id, content: READ_RESULT.toolOutput },
        { role: 'assistant', content: TEXTS.done },
      ]);

      rt.useGmi(replyGmi({ isFinal: true, responseText: TEXTS.reply4 }));
      const retried = await collect(rt.agentos.processRequest(nextInput));
      expect((retried.at(-1) as AgentOSFinalResponseChunk).finalResponseText).toBe(TEXTS.reply4);
    },
  );

  it('runs a turn on a different conversation while a continuation is open', async () => {
    const rt = await runtime('conv-continuing');
    const { request } = await rt.pauseOnRead(hostToolGmi({ isFinal: true, responseText: TEXTS.done }));
    const continuation = rt.agentos.handleToolResults(request.streamId, [READ_RESULT]);
    try {
      const first = await continuation.next();
      expect(first.done).toBe(false);

      const other = new ConversationContext('conv-other', {});
      other.setMetadata('userId', rt.input.userId);
      vi.mocked(GMIManager.prototype.getOrCreateGMIForSession).mockResolvedValueOnce({
        conversationContext: other,
        gmi: replyGmi({ isFinal: true, responseText: TEXTS.reply4 }) as unknown as GMI,
      });
      const next = await collect(rt.agentos.processRequest({
        ...rt.input,
        conversationId: other.sessionId,
        textInput: TEXTS.question4,
      }));
      expect((next.at(-1) as AgentOSFinalResponseChunk).finalResponseText).toBe(TEXTS.reply4);
    } finally {
      await collect(continuation);
    }
  });

  it.each(['stream setup', 'GMI acquisition'] as const)(
    'refuses the turn if a continuation takes the pause while the turn waits for %s',
    async (stage) => {
      const store = { loadWindows: vi.fn(async () => ({})), saveWindow: vi.fn(async () => undefined) };
      const rt = await runtime(`conv-continuation-wins-${stage}`, {
        taskOutcomeTelemetryStore: store,
        orchestratorConfig: {
          taskOutcomeTelemetry: { enabled: true, scope: 'global', alertMinSamples: 1 },
          adaptiveExecution: { enabled: true, minSamples: 1 },
        },
      });
      rt.useGmi(replyGmi({ isFinal: true, responseText: TEXTS.reply4 }));
      await collect(rt.agentos.processRequest(rt.input));
      const kpi = (rt.agentos as any).agentOSOrchestrator.telemetry;
      const before = kpi.getCurrentKpi({});
      expect(before).toMatchObject({ sampleCount: 1 });
      const writes = store.saveWindow.mock.calls.length;

      const host = hostToolGmi();
      const producer = operationBarrier();
      host.handleToolResult.mockImplementationOnce(async () => {
        await producer.wait();
        return { isFinal: true, responseText: TEXTS.done };
      });
      const { request } = await rt.pauseOnRead(host);
      rt.useGmi(replyGmi({ isFinal: true, responseText: TEXTS.reply4 }));
      const barrier = operationBarrier();
      const acquisition = vi.mocked(GMIManager.prototype.getOrCreateGMIForSession);
      if (stage === 'stream setup') {
        const streamingManager = (rt.agentos as any).streamingManager;
        const createStream = streamingManager.createStream.bind(streamingManager);
        vi.spyOn(streamingManager, 'createStream').mockImplementationOnce(async () => {
          await barrier.wait();
          return createStream();
        });
      } else {
        const acquire = acquisition.getMockImplementation()!;
        acquisition.mockImplementationOnce(async (...args) => {
          await barrier.wait();
          return acquire(...args);
        });
      }
      const next = collectWithin(
        rt.agentos.processRequest({ ...rt.input, textInput: TEXTS.question4 }),
        'the turn waiting for setup',
      );
      let continuation: Promise<AgentOSResponse[]> | undefined;
      try {
        await Promise.race([barrier.entered, next.then(() => {
          throw new Error('The turn ended before reaching the test barrier.');
        })]);
        const reading = collectWithin(rt.agentos.handleToolResults(request.streamId, [READ_RESULT]), 'the held continuation');
        continuation = reading;
        await Promise.race([producer.entered, reading.then(() => {
          throw new Error('The continuation ended before reaching the test barrier.');
        })]);
        const acquisitions = acquisition.mock.calls.length;
        barrier.release();
        if (stage === 'stream setup') {
          await expect(next).rejects.toMatchObject({ code: 'SYS_INVALID_STATE' });
          expect(acquisition).toHaveBeenCalledTimes(acquisitions);
        } else {
          const chunks = await next;
          expect(chunks.at(-1)).toMatchObject({ type: AgentOSResponseChunkType.ERROR, code: 'SYS_INVALID_STATE' });
        }
        expect(kpi.getCurrentKpi({})).toEqual({ ...before, timestamp: expect.any(String) });
        expect(store.saveWindow).toHaveBeenCalledTimes(writes);
        expect(rt.context.getAllMessages().filter((message) => message.role === 'user').map((message) => message.content))
          .toEqual([rt.input.textInput, rt.input.textInput]);
      } finally {
        barrier.release();
        await next.catch(() => undefined);
        producer.release();
        await continuation;
      }
    },
  );

  it('refuses a new turn after a resume claims the pause and while it waits for its GMI', async () => {
    const rt = await runtime('conv-turn-during-resume-acquire');
    const { saved } = await rt.pauseOnRead(hostToolGmi({ isFinal: true, responseText: TEXTS.done }));
    const barrier = operationBarrier();
    const acquisition = vi.mocked(GMIManager.prototype.getOrCreateGMIForSession);
    const acquire = acquisition.getMockImplementation()!;
    acquisition.mockImplementationOnce(async (...args) => {
      await barrier.wait();
      return acquire(...args);
    });
    const resuming = collectWithin(rt.agentos.resumeExternalToolRequest(saved, [READ_RESULT]), 'the resume');
    let resumed: AgentOSResponse[];
    try {
      await Promise.race([barrier.entered, resuming.then(() => {
        throw new Error('The resume ended before reaching the test barrier.');
      })]);
      expect(await rt.pending()).toEqual(saved);
      const acquisitions = acquisition.mock.calls.length;
      await expect(collect(rt.agentos.processRequest({ ...rt.input, textInput: TEXTS.question4 })))
        .rejects.toMatchObject({ code: 'SYS_INVALID_STATE' });
      expect(acquisition).toHaveBeenCalledTimes(acquisitions);
    } finally {
      barrier.release();
      resumed = await resuming;
    }
    expect((resumed.at(-1) as AgentOSFinalResponseChunk).finalResponseText).toBe(TEXTS.done);
  });

  it('runs a new turn after the tool-result continuation ends with an error', async () => {
    const rt = await runtime('conv-after-continuation-error');
    const host = hostToolGmi();
    const { request } = await rt.pauseOnRead(host);
    host.handleToolResult.mockRejectedValueOnce(new Error('The continuation failed.'));

    const continued = await collectWithin(rt.agentos.handleToolResults(request.streamId, [READ_RESULT]), 'the failed continuation');
    expect(continued.at(-1)?.type).toBe(AgentOSResponseChunkType.ERROR);

    rt.useGmi(replyGmi({ isFinal: true, responseText: TEXTS.reply4 }));
    const next = await collect(rt.agentos.processRequest({ ...rt.input, textInput: TEXTS.question4 }));
    expect((next.at(-1) as AgentOSFinalResponseChunk).finalResponseText).toBe(TEXTS.reply4);
  });

  it('runs a new turn after the reader leaves a continuation stream early', async () => {
    const rt = await runtime('conv-after-abandoned-continuation');
    const { request } = await rt.pauseOnRead(
      hostToolGmi({ isFinal: false, responseText: 'I need to write the file.', toolCalls: [WRITE_CALL] }),
    );
    const continuation = rt.agentos.handleToolResults(request.streamId, [READ_RESULT]);
    try {
      const first = await continuation.next();
      expect(first.done).toBe(false);
      expect(await rt.pending()).toMatchObject({ toolCalls: [WRITE_CALL] });
    } finally {
      await continuation.return();
    }

    rt.useGmi(replyGmi({ isFinal: true, responseText: TEXTS.reply4 }));
    const next = await collect(rt.agentos.processRequest({ ...rt.input, textInput: TEXTS.question4 }));
    expect((next.at(-1) as AgentOSFinalResponseChunk).finalResponseText).toBe(TEXTS.reply4);
  });

  it.each(['stream', 'resume'] as const)(
    'accepts a new turn after a %s producer finishes even when the reader is abandoned',
    async (mode) => {
      const rt = await runtime(`conv-abandon-reader-${mode}`);
      const { request, saved } = await rt.pauseOnRead(hostToolGmi({ isFinal: true, responseText: TEXTS.done }));
      const continuation = mode === 'resume'
        ? rt.agentos.resumeExternalToolRequest(saved, [READ_RESULT])
        : rt.agentos.handleToolResults(request.streamId, [READ_RESULT]);
      const first = await continuation.next();
      expect(first.done).toBe(false);
      if (mode === 'resume' && first.value) {
        await (rt.agentos as any).agentOSOrchestrator.waitForTurnCompletion(first.value.streamId);
      }

      rt.useGmi(replyGmi({ isFinal: true, responseText: TEXTS.reply4 }));
      const next = await collect(rt.agentos.processRequest({ ...rt.input, textInput: TEXTS.question4 }));
      expect((next.at(-1) as AgentOSFinalResponseChunk).finalResponseText).toBe(TEXTS.reply4);
    },
  );

  it('accepts a new turn while the host runs a tool requested by a continuation', async () => {
    const rt = await runtime('conv-turn-during-second-host-tool');
    rt.useGmi(hostToolGmi({ isFinal: false, responseText: 'I need to write the file.', toolCalls: [WRITE_CALL] }));
    const execute = vi.fn(async ({ toolCall }: AgentOSExternalToolHandlerContext) => {
      if (toolCall.id === READ_CALL.id) return { toolOutput: READ_RESULT.toolOutput };

      expect(toolCall.id).toBe(WRITE_CALL.id);
      expect(await rt.pending()).toMatchObject({ toolCalls: [WRITE_CALL] });
      rt.useGmi(replyGmi({ isFinal: true, responseText: TEXTS.reply4 }));
      const next = await collect(rt.agentos.processRequest({ ...rt.input, textInput: TEXTS.question4 }));
      expect((next.at(-1) as AgentOSFinalResponseChunk).finalResponseText).toBe(TEXTS.reply4);
      expect(await rt.pending()).toBeNull();
      return { toolOutput: WRITE_RESULT.toolOutput };
    });

    await collectWithin(processRequestWithExternalTools(rt.agentos, rt.input, execute), 'the host tool rounds');
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('a continuation whose taken pause the store refuses to save ends with an error before the GMI takes the results', async () => {
    const rt = await runtime('conv-unsaved-take');
    const host = hostToolGmi();
    const { request } = await rt.pauseOnRead(host);
    // the store takes no save of the conversation once its pause is taken
    vi.spyOn(rt.agentos.getConversationManager(), 'saveConversation').mockImplementation(async (saved: ConversationContext) => {
      if (saved.getMetadata(AGENTOS_PENDING_EXTERNAL_TOOL_REQUEST_METADATA_KEY) === undefined) {
        throw new Error('The conversation store is unavailable.');
      }
    });

    const continued = await collect(
      rt.agentos.handleToolResult(request.streamId, READ_CALL.id, READ_CALL.name, READ_RESULT.toolOutput, true),
    );

    // the stored conversation still holds the pause, so the GMI does not take results the store has not seen taken
    expect(continued.map((r) => r.type)).toEqual([AgentOSResponseChunkType.ERROR]);
    expect(host.handleToolResult).not.toHaveBeenCalled();
  });

  /** A result for a call that no pause of the conversation holds. */
  const UNKNOWN_RESULT = {
    toolCallId: 'call-unknown-1',
    toolName: READ_CALL.name,
    toolOutput: 'Standup: see the team notes.',
    isSuccess: true,
  };

  it.each([
    ['a call the pause does not hold', [UNKNOWN_RESULT]],
    ['its call and a call it does not hold', [READ_RESULT, UNKNOWN_RESULT]],
  ] as const)('a resume with results for %s is refused with nothing changed, and the pause stays for its result', async (_label, results) => {
    const rt = await runtime(`conv-resume-unknown-${results.length}`);
    const host = hostToolGmi();
    const { saved } = await rt.pauseOnRead(host);
    const messagesBefore = rt.context.getAllMessages().length;

    const refused = await collect(rt.agentos.resumeExternalToolRequest(saved, [...results]));

    // as on the pause's stream, results the pause does not wait on never reach the GMI or the conversation
    expect(refused.map((r) => r.type)).toEqual([AgentOSResponseChunkType.ERROR]);
    expect((refused[0] as AgentOSErrorChunk).code).toBe('SYS_INVALID_STATE');
    expect(host.handleToolResult).not.toHaveBeenCalled();
    expect(rt.context.getAllMessages()).toHaveLength(messagesBefore);
    expect(await rt.pending()).toEqual(saved);

    const resumed = await collect(rt.agentos.resumeExternalToolRequest(saved, [READ_RESULT]));
    expect(resumed.at(-1)?.type).toBe(AgentOSResponseChunkType.FINAL_RESPONSE);
    expect(host.handleToolResult).toHaveBeenCalledTimes(1);
    expect(answersOf(rt.context, READ_CALL.id)).toHaveLength(1);
  });

  it('a resume whose organization the runtime refuses leaves the pause for a resume it accepts', async () => {
    const rt = await runtime('conv-resume-refused-organization', {
      orchestratorConfig: {
        tenantRouting: { mode: 'single_tenant', defaultOrganizationId: 'org-notes', strictOrganizationIsolation: true },
      },
    });
    const host = hostToolGmi();
    const { saved } = await rt.pauseOnRead(host);

    const refused = await collect(
      rt.agentos.resumeExternalToolRequest(saved, [READ_RESULT], { organizationId: 'org-elsewhere' }),
    );

    expect(refused.some((r) => r.type === AgentOSResponseChunkType.ERROR)).toBe(true);
    expect(refused.some((r) => r.type === AgentOSResponseChunkType.FINAL_RESPONSE)).toBe(false);
    expect(host.handleToolResult).not.toHaveBeenCalled();
    expect(await rt.pending()).toEqual(saved);

    const resumed = await collect(rt.agentos.resumeExternalToolRequest(saved, [READ_RESULT]));
    expect(resumed.at(-1)?.type).toBe(AgentOSResponseChunkType.FINAL_RESPONSE);
    expect(host.handleToolResult).toHaveBeenCalledTimes(1);
    expect(answersOf(rt.context, READ_CALL.id)).toHaveLength(1);
  });

  it.each([
    ['on the stream', 'the store refuses to save that the pause was taken', 'stream', 'store'],
    ['on the stream', 'a result cannot be recorded', 'stream', 'unrecordable'],
    ['resumed from the saved pause', 'the store refuses to save that the pause was taken', 'resume', 'store'],
    ['resumed from the saved pause', 'a result cannot be recorded', 'resume', 'unrecordable'],
  ] as const)(
    'a continuation %s that fails before its results reach the conversation (%s) leaves the pause for a resume',
    async (_pathLabel, _failureLabel, path, failure) => {
      const rt = await runtime(`conv-failed-before-results-${path}-${failure}`);
      const host = hostToolGmi();
      const { request, saved } = await rt.pauseOnRead(host);
      if (failure === 'store') {
        vi.spyOn(rt.agentos.getConversationManager(), 'saveConversation').mockRejectedValueOnce(
          new Error('The conversation store is unavailable.'),
        );
      }
      // a BigInt has no JSON form, so a result that holds one cannot be recorded in the conversation
      const output = failure === 'store' ? READ_RESULT.toolOutput : { pages: 3n };

      const failed = await collect(
        path === 'stream'
          ? rt.agentos.handleToolResult(request.streamId, READ_CALL.id, READ_CALL.name, output, true)
          : rt.agentos.resumeExternalToolRequest(saved, [{ ...READ_RESULT, toolOutput: output }]),
      );

      expect(failed.some((r) => r.type === AgentOSResponseChunkType.ERROR)).toBe(true);
      expect(failed.some((r) => r.type === AgentOSResponseChunkType.FINAL_RESPONSE)).toBe(false);
      expect(host.handleToolResult).not.toHaveBeenCalled();
      expect(answersOf(rt.context, READ_CALL.id)).toHaveLength(0);
      // the conversation holds the pause again, as the store does, so the model never reads the call without a result
      expect(await rt.pending()).toEqual(saved);

      const resumed = await collect(rt.agentos.resumeExternalToolRequest(saved, [READ_RESULT]));
      expect(resumed.at(-1)?.type).toBe(AgentOSResponseChunkType.FINAL_RESPONSE);
      expect(host.handleToolResult).toHaveBeenCalledTimes(1);
      const answers = answersOf(rt.context, READ_CALL.id);
      expect(answers).toHaveLength(1);
      expect(answers[0]?.content).toBe(READ_RESULT.toolOutput);
    },
  );

  it("a continuation whose next pause the store refuses to save ends its stream and answers that pause's calls as not run", async () => {
    const host = hostToolGmi({ isFinal: false, responseText: 'Now I write the file.', toolCalls: [WRITE_CALL] });
    const rt = await runtime('conv-unsaved-next-pause');
    const { request } = await rt.pauseOnRead(host);
    // the store goes down when it is asked to keep the pause for WRITE_CALL, and stays down until the next turn
    let storeDown = false;
    vi.spyOn(rt.agentos.getConversationManager(), 'saveConversation').mockImplementation(async (saved: ConversationContext) => {
      const pause = saved.getMetadata(AGENTOS_PENDING_EXTERNAL_TOOL_REQUEST_METADATA_KEY) as
        | { toolCalls?: ToolCallRequest[] }
        | undefined;
      if (pause?.toolCalls?.some((call) => call.id === WRITE_CALL.id)) {
        storeDown = true;
      }
      if (storeDown) {
        throw new Error('The conversation store is unavailable.');
      }
    });

    const continued = await collect(
      rt.agentos.handleToolResult(request.streamId, READ_CALL.id, READ_CALL.name, READ_RESULT.toolOutput, true),
    );

    expect(continued.map((r) => r.type)).toEqual([AgentOSResponseChunkType.ERROR]);
    expect(host.handleToolResult).toHaveBeenCalledTimes(1);
    // the stream ends, and the conversation keeps no pause the host was never asked to answer
    const streamingManager = (rt.agentos as any).streamingManager;
    expect(await streamingManager.getActiveStreamIds()).not.toContain(request.streamId);
    expect(await rt.pending()).toBeNull();
    const writeAnswers = answersOf(rt.context, WRITE_CALL.id);
    expect(writeAnswers).toHaveLength(1);
    expect(String(writeAnswers[0]?.content)).toContain('EXTERNAL_TOOL_NOT_RUN');

    // the store is back for the next turn, which sends the model no call without its result
    storeDown = false;
    const { gmi, promptCalls } = await rt.shippedGmi([{ text: 'Standup moved to 10:00.' }]);
    rt.useGmi(gmi);
    const next = await collect(rt.agentos.processRequest({ ...rt.input, textInput: 'When is the standup?' }));
    expect((next.at(-1) as AgentOSFinalResponseChunk).finalResponseText).toBe('Standup moved to 10:00.');
    expect(unansweredToolCallIds(promptCalls[0] ?? [])).toEqual([]);
  });

  it("a turn whose pause the store refuses to save answers the pause's calls as not run, so the next turn sends no call without its result", async () => {
    const rt = await runtime('conv-unsaved-turn-pause');
    rt.useGmi(hostToolGmi());
    // the store goes down when it is asked to keep the turn's pause for READ_CALL, and stays down until the next turn
    let storeDown = false;
    vi.spyOn(rt.agentos.getConversationManager(), 'saveConversation').mockImplementation(async (saved: ConversationContext) => {
      const pause = saved.getMetadata(AGENTOS_PENDING_EXTERNAL_TOOL_REQUEST_METADATA_KEY) as
        | { toolCalls?: ToolCallRequest[] }
        | undefined;
      if (pause?.toolCalls?.some((call) => call.id === READ_CALL.id)) {
        storeDown = true;
      }
      if (storeDown) {
        throw new Error('The conversation store is unavailable.');
      }
    });

    const turn = await collect(rt.agentos.processRequest(rt.input));

    // the turn ends with an error before the host is asked for the call, and the conversation answers the call
    expect(turn.some((r) => r.type === AgentOSResponseChunkType.ERROR)).toBe(true);
    expect(turn.some((r) => isActionableToolCallRequestChunk(r))).toBe(false);
    expect(await rt.pending()).toBeNull();
    const readAnswers = answersOf(rt.context, READ_CALL.id);
    expect(readAnswers).toHaveLength(1);
    expect(String(readAnswers[0]?.content)).toContain('EXTERNAL_TOOL_NOT_RUN');

    // the store is back for the next turn, which sends the model no call without its result
    storeDown = false;
    const { gmi, promptCalls } = await rt.shippedGmi([{ text: 'Standup moved to 10:00.' }]);
    rt.useGmi(gmi);
    const next = await collect(rt.agentos.processRequest({ ...rt.input, textInput: 'When is the standup?' }));
    expect((next.at(-1) as AgentOSFinalResponseChunk).finalResponseText).toBe('Standup moved to 10:00.');
    expect(unansweredToolCallIds(promptCalls[0] ?? [])).toEqual([]);
  });

  it('a resume with results for part of its pause gives the GMI the calls they leave out as not run, so the model reads every call answered', async () => {
    const rt = await runtime('conv-partial-resume-shipped');
    const host = hostToolGmi();
    host.processTurnStream = async function* (): AsyncGenerator<any, GMIOutput, undefined> {
      yield {
        type: GMIOutputChunkType.TOOL_CALL_REQUEST,
        content: [READ_CALL, WRITE_CALL],
        interactionId: 'interaction-two-calls',
        timestamp: new Date(),
        metadata: { executionMode: 'external', requiresExternalToolResult: true },
      };
      return { isFinal: false, responseText: 'I need the notes file read and written.', toolCalls: [READ_CALL, WRITE_CALL] };
    };
    rt.useGmi(host);
    await collect(rt.agentos.processRequest(rt.input));
    await vi.waitFor(() => expect(rt.context.getMetadata(AGENTOS_PENDING_EXTERNAL_TOOL_REQUEST_METADATA_KEY)).toBeDefined());
    const saved = await rt.pending();
    expect(saved?.toolCalls).toEqual([READ_CALL, WRITE_CALL]);

    // the host resumes with READ_CALL's result alone, on a runtime whose session GMI is the shipped one
    const { gmi, promptCalls } = await rt.shippedGmi([{ text: 'The notes say the standup moved to 10:00.' }]);
    rt.useGmi(gmi);
    const resumed = await collect(rt.agentos.resumeExternalToolRequest(saved!, [READ_RESULT]));

    expect((resumed.at(-1) as AgentOSFinalResponseChunk).finalResponseText).toBe('The notes say the standup moved to 10:00.');
    // a provider refuses a request that holds a call with no result: the model reads that WRITE_CALL has none
    expect(unansweredToolCallIds(promptCalls[0] ?? [])).toEqual([]);
    const notRun = promptCalls[0]?.find((m) => m.role === 'tool' && m.tool_call_id === WRITE_CALL.id);
    expect(String(notRun?.content)).toContain('EXTERNAL_TOOL_NOT_RUN');
  });

  it('a new turn whose organization the runtime refuses leaves the pause it found, and the pause goes on with its result', async () => {
    const rt = await runtime('conv-turn-refused-organization', {
      orchestratorConfig: {
        tenantRouting: { mode: 'single_tenant', defaultOrganizationId: 'org-notes', strictOrganizationIsolation: true },
      },
    });
    const host = hostToolGmi();
    const { request, saved } = await rt.pauseOnRead(host);

    const refused = await collect(
      rt.agentos.processRequest({ ...rt.input, organizationId: 'org-elsewhere', textInput: 'When is the standup?' }),
    );

    // the turn is refused before it records its input, so the conversation has not moved on and keeps its pause
    expect(refused.some((r) => r.type === AgentOSResponseChunkType.ERROR)).toBe(true);
    expect(await rt.pending()).toEqual(saved);
    expect(answersOf(rt.context, READ_CALL.id)).toHaveLength(0);

    const continued = await collect(
      rt.agentos.handleToolResult(request.streamId, READ_CALL.id, READ_CALL.name, READ_RESULT.toolOutput, true),
    );
    expect(continued.at(-1)?.type).toBe(AgentOSResponseChunkType.FINAL_RESPONSE);
    expect(host.handleToolResult).toHaveBeenCalledTimes(1);
    const answers = answersOf(rt.context, READ_CALL.id);
    expect(answers).toHaveLength(1);
    expect(answers[0]?.content).toBe(READ_RESULT.toolOutput);
  });

  it('a turn whose pause the store refuses to save keeps nothing of its closed stream, and settles as a turn that failed before any output', async () => {
    const settle = vi.fn(async () => ({ status: 'settled' as const }));
    const meter: ISpendMeter = {
      reserve: async (request) => ({
        status: 'reserved',
        operationId: request.operationId,
        accountId: request.accountId,
        period: '2026-10',
        units: request.units ?? 1,
        attempt: 1,
        remaining: 9,
        expiresAt: Date.now() + 60_000,
      }),
      settle,
      heartbeat: async () => undefined,
      reconcile: async () => ({ consumed: 0, released: 0, pending: 0 }),
      snapshot: async () => {
        throw new Error('The test reads no snapshot.');
      },
      setAllowance: async () => undefined,
    };
    const rt = await runtime('conv-unsaved-turn-pause-stream', { spendMeter: { meter } });
    rt.useGmi(hostToolGmi());
    // the store refuses to keep the turn's pause for READ_CALL
    vi.spyOn(rt.agentos.getConversationManager(), 'saveConversation').mockImplementation(async (saved: ConversationContext) => {
      const pause = saved.getMetadata(AGENTOS_PENDING_EXTERNAL_TOOL_REQUEST_METADATA_KEY) as
        | { toolCalls?: ToolCallRequest[] }
        | undefined;
      if (pause?.toolCalls?.some((call) => call.id === READ_CALL.id)) {
        throw new Error('The conversation store is unavailable.');
      }
    });

    const turn = await collect(rt.agentos.processRequest({ ...rt.input, operationId: 'op-unsaved-turn-pause' }));

    const error = turn.find((r) => r.type === AgentOSResponseChunkType.ERROR);
    expect(error).toBeDefined();
    expect(turn.some((r) => isActionableToolCallRequestChunk(r))).toBe(false);
    // the turn's stream is closed, and the runtime keeps nothing of it once the turn has settled
    const orchestrator = (rt.agentos as any).agentOSOrchestrator;
    await vi.waitFor(() => expect(settle).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(orchestrator.getStreamIdentity(error!.streamId)).toBeNull());
    // neither text nor a request reached the host, so the turn is settled as one that failed before any output
    expect(settle).toHaveBeenCalledWith(expect.objectContaining({ operationId: 'op-unsaved-turn-pause', outcome: 'released' }));
  });

  describe('on a session that serves several conversations', () => {
    /** The conversation whose turn stops for READ_CALL, and the one a turn runs on while the host runs it. */
    const NOTES_CONVERSATION = 'conv-shared-notes';
    const TRAVEL_CONVERSATION = 'conv-shared-travel';
    const NOTES_QUESTION = 'What do my notes say about the standup?';
    const TRAVEL_QUESTION = 'Which hotel did I book in Lisbon?';
    const NOTES_REPLY = 'Standup moved to 10:00.';
    const TRAVEL_REPLY = 'You booked the Hotel Avenida in Lisbon.';
    const NOTES_SOURCE: RagRetrievedChunk = {
      id: 'chunk-team-standup',
      content: 'Team notes: the standup moves to 10:00 from Monday.',
      originalDocumentId: 'doc-team-notes',
    };
    const TRAVEL_SOURCE: RagRetrievedChunk = {
      id: 'chunk-lisbon-hotel',
      content: 'Hotel Avenida, Lisbon: check-in from 15:00.',
      originalDocumentId: 'doc-travel-bookings',
    };
    /** A persona that retrieves on the user's question, and a second persona a turn of the session can ask for. */
    const NOTES_PERSONA = {
      ...PERSONA,
      memoryConfig: { enabled: false, ragConfig: { enabled: true, retrievalTriggers: { onUserQuery: true } } },
    };
    const TRAVEL_PERSONA = {
      ...NOTES_PERSONA,
      id: 'travel-persona',
      name: 'Travel Persona',
      baseSystemPrompt: 'You plan trips for the user.',
    };
    /** The model's replies, in order: the notes turn, the travel turn, and the notes turn's continuation. */
    const REPLIES: ModelReply[] = [{ text: 'I will read the notes file first.' }, { text: TRAVEL_REPLY }, { text: NOTES_REPLY }];

    const managers: GMIManager[] = [];

    afterEach(async () => {
      for (const manager of managers.splice(0)) {
        await managerMethods.shutdown.call(manager).catch(() => undefined);
      }
    });

    /** The user messages of a model request. */
    const userMessagesOf = (prompt: ChatMessage[]) =>
      prompt.filter((message) => message.role === 'user').map((message) => message.content);
    /** The content of every message of a model request. */
    const contentsOf = (prompt: ChatMessage[]) => prompt.map((message) => message.content);

    /**
     * A runtime whose sessions get their GMIs from a GMIManager, as AgentOS's sessions do: one GMI per session, which
     * serves every conversation of the session and is shut down and built again when a turn asks for another persona.
     * Each GMI is the shipped one, on a provider that gives `replies` and a retrieval that finds NOTES_SOURCE for the
     * notes question and TRAVEL_SOURCE for the travel question. The host's tool layer stops each user turn of the notes
     * conversation for READ_CALL once the GMI's turn ends, as a host that adds a tool of its own to the shipped GMI does.
     * `learningLayer` gives the manager a learning layer.
     */
    async function sharedSessionRuntime(
      overrides: Partial<AgentOSConfig> = {},
      replies: ModelReply[] = REPLIES,
      learningLayer?: ILearningLayer,
    ) {
      const agentos = new AgentOS();
      openAgents.push(agentos);
      await agentos.initialize(createConfig(overrides));

      const { provider, promptCalls } = scriptedProvider(replies);
      const retrieveContext = vi.fn(async (queryText: string) => {
        const sources = queryText.includes(NOTES_QUESTION)
          ? [NOTES_SOURCE]
          : queryText.includes(TRAVEL_QUESTION)
            ? [TRAVEL_SOURCE]
            : [];
        return { queryText, retrievedChunks: sources, augmentedContext: sources.map((source) => source.content).join('\n') };
      });
      const personas = [NOTES_PERSONA, TRAVEL_PERSONA];
      const promptEngine = { ...historyPromptEngine(), estimateTokenCount: async () => 10 };
      const manager = new GMIManager(
        { personaLoaderConfig: { personaSource: 'in-memory' }, ...(learningLayer ? { learningLayer } : {}) },
        undefined,
        undefined,
        agentos.getConversationManager(),
        promptEngine,
        {
          getModelInfo: vi.fn().mockResolvedValue({
            modelId: 'mock-model',
            providerId: 'mock-provider',
            contextWindowSize: 8192,
            capabilities: ['chat', 'tool_use'],
            supportsStreaming: true,
          }),
          getProvider: vi.fn().mockReturnValue(provider),
          getProviderForModel: vi.fn().mockReturnValue({ providerId: 'mock-provider' }),
        } as any,
        { summarize: vi.fn(), parseJsonSafe: vi.fn() } as any,
        agentos.getToolOrchestrator(),
        { augmenterId: 'stub-retrieval', retrieveContext } as any,
        {
          initialize: async () => undefined,
          loadPersonaById: async (id: string) => personas.find((persona) => persona.id === id),
          loadAllPersonaDefinitions: async () => personas,
        } as any,
      );
      await managerMethods.initialize.call(manager);
      managers.push(manager);
      // the runtime's turns, continuations and resumes acquire their GMIs from this manager
      vi.spyOn(GMIManager.prototype, 'getOrCreateGMIForSession').mockImplementation((...args) =>
        managerMethods.getOrCreateGMIForSession.apply(manager, args),
      );
      const runTurn = GMI.prototype.processTurnStream;
      vi.spyOn(GMI.prototype, 'processTurnStream').mockImplementation(async function* (this: GMI, turnInput: GMITurnInput) {
        const output: GMIOutput = yield* runTurn.call(this, turnInput);
        if (turnInput.metadata?.isToolContinuation === true || turnInput.metadata?.conversationId !== NOTES_CONVERSATION) {
          return output;
        }
        const hostRequest: GMIOutputChunk = {
          type: GMIOutputChunkType.TOOL_CALL_REQUEST,
          content: [READ_CALL],
          interactionId: turnInput.interactionId,
          timestamp: new Date(),
          metadata: { executionMode: 'external', requiresExternalToolResult: true },
        };
        yield hostRequest;
        return { ...output, isFinal: false, toolCalls: [READ_CALL] };
      });

      const ask = (
        conversationId: string,
        textInput: string,
        selectedPersonaId: string = NOTES_PERSONA.id,
        applicationNote?: string,
      ) =>
        collect(
          agentos.processRequest({
            userId: 'user-1',
            sessionId: 'session-shared',
            conversationId,
            textInput,
            selectedPersonaId,
            ...(applicationNote === undefined ? {} : { applicationNote }),
          }),
        );
      const pending = () => agentos.getPendingExternalToolRequest(NOTES_CONVERSATION, 'user-1');

      /**
       * Runs the notes turn, with the host's note `applicationNote` when given, which stops for READ_CALL, and returns
       * the request the host reads and the saved pause.
       */
      async function pauseNotesTurn(applicationNote?: string) {
        const responses = await ask(NOTES_CONVERSATION, NOTES_QUESTION, NOTES_PERSONA.id, applicationNote);
        const request = responses.find((r) => isActionableToolCallRequestChunk(r)) as AgentOSToolCallRequestChunk | undefined;
        expect(request?.toolCalls).toEqual([READ_CALL]);
        await vi.waitFor(async () => expect(await pending()).not.toBeNull());
        const saved = (await pending())!;
        expect(saved.toolCalls).toEqual([READ_CALL]);
        return { request: request!, saved };
      }

      return { agentos, manager, promptEngine, promptCalls, retrieveContext, ask, pending, pauseNotesTurn };
    }

    it.each([NOTES_PERSONA.id, TRAVEL_PERSONA.id])(
      'keeps the paused GMI and its conversation metadata when %s access resolves during a continuation',
      async (selectedPersonaId) => {
        const rt = await sharedSessionRuntime({ orchestratorConfig: { enableConversationalPersistence: false } }, [
          REPLIES[0]!,
          { text: NOTES_REPLY },
        ]);
        const { request, saved } = await rt.pauseNotesTurn();
        const gmi = rt.manager.getGMIByInstanceId(saved.gmiInstanceId);
        expect(gmi).toBeDefined();
        const context = await rt.agentos.getConversationHistory(NOTES_CONVERSATION, 'user-1');
        expect(context).not.toBeNull();
        const access = operationBarrier();
        vi.spyOn(rt.manager as unknown as { userMeetsPersonaTier(): Promise<boolean> }, 'userMeetsPersonaTier')
          .mockImplementationOnce(async () => {
            await access.wait();
            return true;
          });
        const deactivation = vi.spyOn(rt.manager, 'deactivateGMIForSession');
        const producer = operationBarrier();
        const handleResults = GMI.prototype.handleToolResults;
        vi.spyOn(GMI.prototype, 'handleToolResults').mockImplementationOnce(async function (this: GMI, ...args) {
          await producer.wait();
          return handleResults.apply(this, args);
        });
        const next = collectWithin(rt.agentos.processRequest({
          userId: 'user-1',
          sessionId: 'session-shared',
          conversationId: NOTES_CONVERSATION,
          selectedPersonaId,
          textInput: TRAVEL_QUESTION,
          options: { preferredModelId: 'a-different-model' },
        }), 'the turn waiting for persona access');
        let continuing: Promise<AgentOSResponse[]> | undefined;
        try {
          await Promise.race([access.entered, next.then(() => {
            throw new Error('The turn ended before checking persona access.');
          })]);
          const reading = collectWithin(
            rt.agentos.handleToolResults(request.streamId, [READ_RESULT]),
            'the continuation producing its reply',
          );
          continuing = reading;
          await Promise.race([producer.entered, reading.then(() => {
            throw new Error('The continuation ended before taking the tool results.');
          })]);

          access.release();
          const refused = await next;
          expect(refused.at(-1)).toMatchObject({ type: AgentOSResponseChunkType.ERROR, code: 'SYS_INVALID_STATE' });
          expect(deactivation).not.toHaveBeenCalled();
          expect(rt.manager.getGMIByInstanceId(saved.gmiInstanceId)).toBe(gmi);
          expect(context?.getMetadata('preferredModelId')).toBeUndefined();
        } finally {
          access.release();
          await next.catch(() => undefined);
          producer.release();
          await continuing;
        }
        const continued = await continuing;
        expect(continued?.at(-1)).toMatchObject({
          type: AgentOSResponseChunkType.FINAL_RESPONSE,
          finalResponseText: NOTES_REPLY,
          gmiInstanceId: saved.gmiInstanceId,
        });
      },
    );

    it.each([
      ['on the stream', 'stream'],
      ['resumed from the saved pause', 'resume'],
    ] as const)(
      'a continuation %s reads its own conversation and the sources its turn retrieved, not the turn another conversation ran on the session meanwhile',
      async (_label, path) => {
        const recorder = sourcesRecorder();
        const rt = await sharedSessionRuntime({ guardrailService: recorder.guard });
        const { request, saved } = await rt.pauseNotesTurn();
        // while the host runs READ_CALL, the session's GMI runs a turn of the travel conversation
        const travel = await rt.ask(TRAVEL_CONVERSATION, TRAVEL_QUESTION);
        const travelReply = travel.at(-1) as AgentOSFinalResponseChunk;
        expect(travelReply.finalResponseText).toBe(TRAVEL_REPLY);
        expect(travelReply.ragSources).toEqual([TRAVEL_SOURCE]);
        expect(travelReply.gmiInstanceId).toBe(request.gmiInstanceId);
        recorder.seen.length = 0;

        const continuation = await collect(
          path === 'stream'
            ? rt.agentos.handleToolResult(request.streamId, READ_CALL.id, READ_CALL.name, READ_RESULT.toolOutput, true)
            : rt.agentos.resumeExternalToolRequest(saved, [READ_RESULT]),
        );

        const last = continuation.at(-1) as AgentOSFinalResponseChunk;
        expect(last.type).toBe(AgentOSResponseChunkType.FINAL_RESPONSE);
        expect(last.finalResponseText).toBe(NOTES_REPLY);
        // the model read the notes conversation, its question and READ_CALL's result, and nothing of the travel one
        const prompt = rt.promptCalls[2] ?? [];
        expect(userMessagesOf(prompt)).toEqual([NOTES_QUESTION]);
        expect(contentsOf(prompt)).toContain(READ_RESULT.toolOutput);
        expect(contentsOf(prompt)).not.toContain(TRAVEL_REPLY);
        expect(unansweredToolCallIds(prompt)).toEqual([]);
        // the reply, and every output guard evaluation of it, carries the sources the notes turn retrieved
        expect(last.ragSources).toEqual([NOTES_SOURCE]);
        expect(recorder.seen).toEqual([
          [AgentOSResponseChunkType.TEXT_DELTA, [NOTES_SOURCE]],
          [AgentOSResponseChunkType.FINAL_RESPONSE, [NOTES_SOURCE]],
        ]);
        expect(await rt.pending()).toBeNull();
      },
    );

    it("a continuation on the stream whose GMI a persona change on the session shut down completes on a GMI for the pause's persona, from its own conversation", async () => {
      const rt = await sharedSessionRuntime();
      const { request } = await rt.pauseNotesTurn();
      const pausedGmi = rt.manager.getGMIByInstanceId(request.gmiInstanceId)!;
      expect(pausedGmi).toBeDefined();
      // the travel turn asks for another persona: the manager shuts the session's GMI down and builds one for it
      const travel = await rt.ask(TRAVEL_CONVERSATION, TRAVEL_QUESTION, TRAVEL_PERSONA.id);
      expect((travel.at(-1) as AgentOSFinalResponseChunk).finalResponseText).toBe(TRAVEL_REPLY);
      expect(pausedGmi.getCurrentState()).toBe(GMIPrimeState.SHUTDOWN);

      const continuation = await collect(
        rt.agentos.handleToolResult(request.streamId, READ_CALL.id, READ_CALL.name, READ_RESULT.toolOutput, true),
      );

      expect(continuation.filter((r) => r.type === AgentOSResponseChunkType.ERROR)).toEqual([]);
      const last = continuation.at(-1) as AgentOSFinalResponseChunk;
      expect(last.type).toBe(AgentOSResponseChunkType.FINAL_RESPONSE);
      expect(last.finalResponseText).toBe(NOTES_REPLY);
      // the pause's persona answered, on the GMI the session now holds for it
      expect(last.personaId).toBe(NOTES_PERSONA.id);
      expect(last.gmiInstanceId).not.toBe(request.gmiInstanceId);
      expect(rt.manager.getGMIByInstanceId(last.gmiInstanceId)?.getPersona().id).toBe(NOTES_PERSONA.id);
      // from the notes conversation, with the sources the notes turn retrieved
      const prompt = rt.promptCalls[2] ?? [];
      expect(userMessagesOf(prompt)).toEqual([NOTES_QUESTION]);
      expect(contentsOf(prompt)).toContain(READ_RESULT.toolOutput);
      expect(contentsOf(prompt)).not.toContain(TRAVEL_REPLY);
      expect(unansweredToolCallIds(prompt)).toEqual([]);
      expect(last.ragSources).toEqual([NOTES_SOURCE]);
      expect(await rt.pending()).toBeNull();
    });

    it('a continuation on the stream reads nothing of a turn another conversation ran on the session before the paused turn', async () => {
      const rt = await sharedSessionRuntime({}, [
        { text: TRAVEL_REPLY },
        { text: 'I will read the notes file first.' },
        { text: NOTES_REPLY },
      ]);
      // the travel conversation's turn runs on the session's GMI first; then the notes turn stops for READ_CALL
      const travel = await rt.ask(TRAVEL_CONVERSATION, TRAVEL_QUESTION);
      expect((travel.at(-1) as AgentOSFinalResponseChunk).finalResponseText).toBe(TRAVEL_REPLY);
      const { request } = await rt.pauseNotesTurn();

      const continuation = await collect(
        rt.agentos.handleToolResult(request.streamId, READ_CALL.id, READ_CALL.name, READ_RESULT.toolOutput, true),
      );

      const last = continuation.at(-1) as AgentOSFinalResponseChunk;
      expect(last.type).toBe(AgentOSResponseChunkType.FINAL_RESPONSE);
      expect(last.finalResponseText).toBe(NOTES_REPLY);
      const prompt = rt.promptCalls[2] ?? [];
      expect(userMessagesOf(prompt)).toEqual([NOTES_QUESTION]);
      expect(contentsOf(prompt)).toContain(READ_RESULT.toolOutput);
      expect(contentsOf(prompt)).not.toContain(TRAVEL_REPLY);
      expect(unansweredToolCallIds(prompt)).toEqual([]);
      expect(last.ragSources).toEqual([NOTES_SOURCE]);
    });

    it('with conversational persistence off, a result on the stream of a pause whose GMI a persona change shut down is refused before the model runs, and the pause stays', async () => {
      const rt = await sharedSessionRuntime({ orchestratorConfig: { enableConversationalPersistence: false } });
      const { request } = await rt.pauseNotesTurn();
      const travel = await rt.ask(TRAVEL_CONVERSATION, TRAVEL_QUESTION, TRAVEL_PERSONA.id);
      const travelReply = travel.at(-1) as AgentOSFinalResponseChunk;
      expect(travelReply.finalResponseText).toBe(TRAVEL_REPLY);

      const continuation = await collect(
        rt.agentos.handleToolResult(request.streamId, READ_CALL.id, READ_CALL.name, READ_RESULT.toolOutput, true),
      );

      // the conversation holds nothing of the paused turn, and the GMI that held it is gone
      expect(continuation.map((r) => r.type)).toEqual([AgentOSResponseChunkType.ERROR]);
      expect((continuation[0] as AgentOSErrorChunk).message).toContain('holds no history of the paused turn');
      expect(rt.promptCalls).toHaveLength(2);
      // the session keeps the travel persona's GMI, and the pause waits for a new turn to end it
      expect(rt.manager.getGMIByInstanceId(travelReply.gmiInstanceId)?.getCurrentState()).not.toBe(GMIPrimeState.SHUTDOWN);
      expect((await rt.pending())?.toolCalls).toEqual([READ_CALL]);
    });

    it('a continuation on the stream keeps the calls the GMI ran itself in the paused turn when a turn of another conversation ran on the session meanwhile', async () => {
      const lookup = vi.fn(async () => ({ success: true, output: { notes: ['Standup moved to 10:00.'] } }));
      const rt = await sharedSessionRuntime(
        {
          tools: new Map([
            [
              'lookup_notes',
              {
                description: 'Search the notes of the user.',
                inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
                execute: lookup,
              },
            ],
          ]),
        },
        [{ toolCalls: [LOOKUP_CALL] }, { text: 'I will read the notes file first.' }, { text: TRAVEL_REPLY }, { text: NOTES_REPLY }],
      );
      // the notes turn runs lookup_notes itself, then stops for READ_CALL
      const { request } = await rt.pauseNotesTurn();
      expect(lookup).toHaveBeenCalledTimes(1);
      // while the host runs READ_CALL, the session's GMI runs a turn of the travel conversation
      const travel = await rt.ask(TRAVEL_CONVERSATION, TRAVEL_QUESTION);
      expect((travel.at(-1) as AgentOSFinalResponseChunk).finalResponseText).toBe(TRAVEL_REPLY);

      const continuation = await collect(
        rt.agentos.handleToolResult(request.streamId, READ_CALL.id, READ_CALL.name, READ_RESULT.toolOutput, true),
      );

      const last = continuation.at(-1) as AgentOSFinalResponseChunk;
      expect(last.type).toBe(AgentOSResponseChunkType.FINAL_RESPONSE);
      expect(last.finalResponseText).toBe(NOTES_REPLY);
      // the model read the paused turn as the GMI ran it: lookup_notes's call and result, then READ_CALL's result once
      const prompt = rt.promptCalls[3] ?? [];
      expect(userMessagesOf(prompt)).toEqual([NOTES_QUESTION]);
      expect(
        prompt.some((m) => m.role === 'assistant' && m.tool_calls?.some((call) => call.id === LOOKUP_CALL.id)),
      ).toBe(true);
      expect(String(prompt.find((m) => m.role === 'tool' && m.tool_call_id === LOOKUP_CALL.id)?.content)).toContain(
        'Standup moved to 10:00.',
      );
      expect(prompt.filter((m) => m.role === 'tool' && m.tool_call_id === READ_CALL.id).map((m) => m.content)).toEqual([
        READ_RESULT.toolOutput,
      ]);
      // and nothing of the travel conversation; every call has its result and every result its call
      expect(contentsOf(prompt)).not.toContain(TRAVEL_REPLY);
      expect(unansweredToolCallIds(prompt)).toEqual([]);
      expect(unrequestedToolResultIds(prompt)).toEqual([]);
      expect(last.ragSources).toEqual([NOTES_SOURCE]);
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(await rt.pending()).toBeNull();
    });

    it.each([
      ['on the stream', 'stream'],
      ['resumed from the saved pause', 'resume'],
    ] as const)(
      'a continuation %s keeps the calls the GMI ran itself in the paused turn when a turn of another conversation ran on the session before it',
      async (_label, path) => {
        const lookup = vi.fn(async () => ({ success: true, output: { notes: ['Standup moved to 10:00.'] } }));
        const rt = await sharedSessionRuntime(
          {
            tools: new Map([
              [
                'lookup_notes',
                {
                  description: 'Search the notes of the user.',
                  inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
                  execute: lookup,
                },
              ],
            ]),
          },
          [{ text: TRAVEL_REPLY }, { toolCalls: [LOOKUP_CALL] }, { text: 'I will read the notes file first.' }, { text: NOTES_REPLY }],
        );
        // the travel conversation's turn runs on the session's GMI first; then the notes turn runs lookup_notes itself
        // and stops for READ_CALL
        const travel = await rt.ask(TRAVEL_CONVERSATION, TRAVEL_QUESTION);
        expect((travel.at(-1) as AgentOSFinalResponseChunk).finalResponseText).toBe(TRAVEL_REPLY);
        const { request, saved } = await rt.pauseNotesTurn();
        expect(lookup).toHaveBeenCalledTimes(1);

        const continuation = await collect(
          path === 'stream'
            ? rt.agentos.handleToolResult(request.streamId, READ_CALL.id, READ_CALL.name, READ_RESULT.toolOutput, true)
            : rt.agentos.resumeExternalToolRequest(saved, [READ_RESULT]),
        );

        const last = continuation.at(-1) as AgentOSFinalResponseChunk;
        expect(last.type).toBe(AgentOSResponseChunkType.FINAL_RESPONSE);
        expect(last.finalResponseText).toBe(NOTES_REPLY);
        // the model read the paused turn as the GMI ran it: lookup_notes's call and result, then READ_CALL's result once
        const prompt = rt.promptCalls[3] ?? [];
        expect(userMessagesOf(prompt)).toEqual([NOTES_QUESTION]);
        expect(
          prompt.some((m) => m.role === 'assistant' && m.tool_calls?.some((call) => call.id === LOOKUP_CALL.id)),
        ).toBe(true);
        expect(String(prompt.find((m) => m.role === 'tool' && m.tool_call_id === LOOKUP_CALL.id)?.content)).toContain(
          'Standup moved to 10:00.',
        );
        expect(prompt.filter((m) => m.role === 'tool' && m.tool_call_id === READ_CALL.id).map((m) => m.content)).toEqual([
          READ_RESULT.toolOutput,
        ]);
        // and nothing of the travel conversation's turn; every call has its result and every result its call
        expect(contentsOf(prompt)).not.toContain(TRAVEL_REPLY);
        expect(unansweredToolCallIds(prompt)).toEqual([]);
        expect(unrequestedToolResultIds(prompt)).toEqual([]);
        expect(last.ragSources).toEqual([NOTES_SOURCE]);
        expect(lookup).toHaveBeenCalledTimes(1);
        expect(await rt.pending()).toBeNull();
      },
    );

    it.each([
      ['on the stream', 'stream'],
      ['resumed from the saved pause', 'resume'],
    ] as const)(
      'a continuation %s that the orchestrator is given no tool-call gate for, after a turn of another conversation on the session, is judged with the gate its turn ran with',
      async (_label, path) => {
        const shell = vi.fn(async () => ({ success: true, output: { exitCode: 0 } }));
        const rt = await sharedSessionRuntime(
          {
            guardrailService: shellGuard(false),
            tools: new Map([
              [
                'shell_execute',
                {
                  description: 'Run a shell command on the host.',
                  inputSchema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
                  execute: shell,
                },
              ],
            ]),
          },
          [
            { text: 'I will read the notes file first.' },
            { text: TRAVEL_REPLY },
            { toolCalls: [SHELL_CALL] },
            { text: 'The command was refused.' },
          ],
        );
        const { request, saved } = await rt.pauseNotesTurn();
        // while the host runs READ_CALL, the session's GMI runs a turn of the travel conversation
        const travel = await rt.ask(TRAVEL_CONVERSATION, TRAVEL_QUESTION);
        expect((travel.at(-1) as AgentOSFinalResponseChunk).finalResponseText).toBe(TRAVEL_REPLY);

        // a host that drives the orchestrator itself passes READ_CALL's result with no tool-call gate
        const orchestrator = (rt.agentos as any).agentOSOrchestrator;
        if (path === 'stream') {
          await orchestrator.orchestrateToolResult(request.streamId, READ_CALL.id, READ_CALL.name, READ_RESULT.toolOutput, true);
        } else {
          await orchestrator.orchestrateResumedToolResults(saved, [READ_RESULT]);
        }
        await vi.waitFor(() => expect(rt.promptCalls).toHaveLength(4));

        // the notes turn's gate judged shell_execute, which the continuation's model asked for, and refused it
        expect(shell).not.toHaveBeenCalled();
        const refusal = rt.promptCalls[3]?.find((m) => m.role === 'tool' && m.tool_call_id === SHELL_CALL.id);
        expect(String(refusal?.content)).toContain('AUTH_PERMISSION_DENIED');
        expect(String(refusal?.content)).toContain('A destructive shell command');
        await vi.waitFor(async () => expect(await rt.pending()).toBeNull());
      },
    );

    it.each(['stream', 'resume'] as const)(
      'preserves the claimed persona refresh when a %s continuation arrives during shutdown',
      async (mode) => {
        const rt = await sharedSessionRuntime({ orchestratorConfig: { enableConversationalPersistence: false } }, [
          { text: 'I will read the notes file first.' },
          { text: TRAVEL_REPLY },
        ]);
        const { request, saved } = await rt.pauseNotesTurn();
        const shutdown = operationBarrier();
        vi.spyOn(InMemoryWorkingMemory.prototype, 'close').mockImplementationOnce(() => shutdown.wait());
        const next = rt.ask(NOTES_CONVERSATION, TRAVEL_QUESTION, TRAVEL_PERSONA.id);
        const acquisition = vi.mocked(GMIManager.prototype.getOrCreateGMIForSession);
        const acquire = acquisition.getMockImplementation()!;
        const competingAcquisition = operationBarrier();
        let continuing: Promise<AgentOSResponse[]> | undefined;
        try {
          await Promise.race([shutdown.entered, next.then(() => {
            throw new Error('The persona refresh finished before reaching the shutdown barrier.');
          })]);
          acquisition.mockImplementationOnce(async (...args) => {
            await competingAcquisition.wait();
            return acquire(...args);
          });
          const reading = collectWithin(
            mode === 'resume'
              ? rt.agentos.resumeExternalToolRequest(saved, [READ_RESULT])
              : rt.agentos.handleToolResults(request.streamId, [READ_RESULT]),
            'the competing continuation',
          );
          continuing = reading;
          const responses = await Promise.race([reading, competingAcquisition.entered.then(() => {
            throw new Error('The competing continuation started GMI acquisition during the refresh.');
          })]);
          expect(responses.at(-1)).toMatchObject({
            type: AgentOSResponseChunkType.ERROR,
            code: 'SYS_INVALID_STATE',
            message: expect.stringMatching(/persona refresh/i),
          });
          expect(await rt.pending()).toEqual(saved);
        } finally {
          shutdown.release();
          await next;
          competingAcquisition.release();
          await continuing;
        }

        const chunks = await next;
        expect(chunks.filter((chunk) => chunk.type === AgentOSResponseChunkType.ERROR)).toEqual([]);
        expect(chunks.find(isActionableToolCallRequestChunk)).toMatchObject({ personaId: TRAVEL_PERSONA.id });
        expect(rt.promptCalls).toHaveLength(2);
      },
    );

    it("a continuation on the stream that comes while the manager still retires the GMI it paused on completes on a live GMI for the pause's persona", async () => {
      const rt = await sharedSessionRuntime({}, [{ text: 'I will read the notes file first.' }, { text: NOTES_REPLY }]);
      const { request } = await rt.pauseNotesTurn();
      const pausedGmi = rt.manager.getGMIByInstanceId(request.gmiInstanceId)!;
      // the paused GMI's shutdown stops at closing its working memory until the case lets it end
      let endShutdown!: () => void;
      const shutdownHeld = new Promise<void>((resolve) => {
        endShutdown = resolve;
      });
      vi.spyOn(InMemoryWorkingMemory.prototype, 'close').mockImplementationOnce(() => shutdownHeld);
      // the manager deactivates the session's GMI, as its idle cleanup or a turn that asks for another persona does:
      // the GMI stays bound to the session until its shutdown ends
      const retirement = rt.manager.deactivateGMIForSession('session-shared');
      expect(pausedGmi.getCurrentState()).toBe(GMIPrimeState.SHUTTING_DOWN);
      const acquisitions = vi.mocked(GMIManager.prototype.getOrCreateGMIForSession).mock.calls.length;

      const continuation = collect(
        rt.agentos.handleToolResult(request.streamId, READ_CALL.id, READ_CALL.name, READ_RESULT.toolOutput, true),
      );
      // the continuation asks for the session's GMI while the retired one is still shutting down
      await vi.waitFor(() =>
        expect(vi.mocked(GMIManager.prototype.getOrCreateGMIForSession).mock.calls.length).toBeGreaterThan(acquisitions),
      );
      endShutdown();
      await retirement;
      const responses = await continuation;

      expect(responses.filter((r) => r.type === AgentOSResponseChunkType.ERROR)).toEqual([]);
      const last = responses.at(-1) as AgentOSFinalResponseChunk;
      expect(last.type).toBe(AgentOSResponseChunkType.FINAL_RESPONSE);
      expect(last.finalResponseText).toBe(NOTES_REPLY);
      // it ran on the GMI the session holds now, for the pause's persona, and never on the one that was shutting down
      expect(last.gmiInstanceId).not.toBe(request.gmiInstanceId);
      expect(pausedGmi.getCurrentState()).toBe(GMIPrimeState.SHUTDOWN);
      expect(rt.manager.gmiSessionMap.get('session-shared')).toBe(last.gmiInstanceId);
      expect(rt.manager.getGMIByInstanceId(last.gmiInstanceId)?.getPersona().id).toBe(NOTES_PERSONA.id);
      const prompt = rt.promptCalls[1] ?? [];
      expect(userMessagesOf(prompt)).toEqual([NOTES_QUESTION]);
      expect(contentsOf(prompt)).toContain(READ_RESULT.toolOutput);
      expect(unansweredToolCallIds(prompt)).toEqual([]);
      expect(unrequestedToolResultIds(prompt)).toEqual([]);
      expect(last.ragSources).toEqual([NOTES_SOURCE]);
      expect(await rt.pending()).toBeNull();
    });

    it("a continuation on the stream sends none of the learning preparation of the turn another conversation ran on the session meanwhile, and asks for its own", async () => {
      // a learning layer whose preparation names the turn it was made for
      const prepareTurn = vi.fn(
        async (input: TurnInputForLearning): Promise<TurnPreparation> => ({
          systemPrompts: [
            {
              content: `Learner section for ${input.continuation ? 'a continuation' : input.text}`,
              priority: 2,
              source: 'learning:personality',
            },
          ],
          learner: 'bound',
          mode: 'on',
        }),
      );
      const learningLayer = {
        manifest: vi.fn(),
        forLearner: vi.fn(async () => ({ prepareTurn, endSession: vi.fn(async () => undefined), currentTraits: () => ({}) })),
        close: vi.fn(async () => undefined),
      } as unknown as ILearningLayer;
      const rt = await sharedSessionRuntime({}, REPLIES, learningLayer);
      const { request } = await rt.pauseNotesTurn();
      // while the host runs READ_CALL, the session's GMI runs a turn of the travel conversation, prepared for its question
      const travel = await rt.ask(TRAVEL_CONVERSATION, TRAVEL_QUESTION);
      expect((travel.at(-1) as AgentOSFinalResponseChunk).finalResponseText).toBe(TRAVEL_REPLY);
      expect(prepareTurn).toHaveBeenLastCalledWith(expect.objectContaining({ text: TRAVEL_QUESTION }));

      const continuation = await collect(
        rt.agentos.handleToolResult(request.streamId, READ_CALL.id, READ_CALL.name, READ_RESULT.toolOutput, true),
      );

      expect((continuation.at(-1) as AgentOSFinalResponseChunk).finalResponseText).toBe(NOTES_REPLY);
      // the continuation's model request carries the section prepared for it, never the travel turn's
      const sections = (rt.promptEngine.constructPrompt.mock.calls.at(-1)?.[0]?.systemPrompts ?? []).map(
        (prompt: { content: string }) => prompt.content,
      );
      expect(sections).toContain('Learner section for a continuation');
      expect(sections).not.toContain(`Learner section for ${TRAVEL_QUESTION}`);
      expect(prepareTurn).toHaveBeenLastCalledWith(expect.objectContaining({ continuation: true, text: null }));
    });

    /** The host's note (`applicationNote`) the GMI handed the prompt engine for each model request, in order. */
    const notesHanded = (rt: { promptEngine: { constructPrompt: { mock: { calls: any[][] } } } }) =>
      rt.promptEngine.constructPrompt.mock.calls.map(([components]) => components?.applicationNote);

    it("a continuation on the stream carries its turn's note; the conversation's next turn, given none, carries none, and the stored history holds no note", async () => {
      const rt = await sharedSessionRuntime({}, [
        { text: 'I will read the notes file first.' },
        { text: NOTES_REPLY },
        { text: 'I will read the notes file again.' },
      ]);
      const { request } = await rt.pauseNotesTurn('Note one.');

      const continuation = await collect(
        rt.agentos.handleToolResult(request.streamId, READ_CALL.id, READ_CALL.name, READ_RESULT.toolOutput, true),
      );
      expect((continuation.at(-1) as AgentOSFinalResponseChunk).finalResponseText).toBe(NOTES_REPLY);
      // the conversation's next turn gives no note; it stops for READ_CALL, as every user turn of the notes conversation here does
      await rt.pauseNotesTurn();

      expect(notesHanded(rt)).toEqual(['Note one.', 'Note one.', undefined]);
      expect(JSON.stringify(rt.promptCalls[2])).not.toContain('Note one.');
      const stored = (await rt.agentos.getConversationManager().getConversation(NOTES_CONVERSATION))?.getAllMessages() ?? [];
      expect(stored.map((message) => message.content)).toContain(NOTES_QUESTION);
      expect(JSON.stringify(stored)).not.toContain('Note one.');
    });

    it.each([
      ['a note of its own', 'A private note', ['A private note', 'B private note', 'A private note']],
      ['no note', undefined, [undefined, 'B private note', undefined]],
    ] as const)(
      "a continuation on the stream of a turn given %s carries that, never the note of the turn another conversation ran on the session meanwhile",
      async (_label, note, handed) => {
        const rt = await sharedSessionRuntime();
        const { request } = await rt.pauseNotesTurn(note);
        // while the host runs READ_CALL, the session's GMI runs a turn of the travel conversation with a note of its own
        const travel = await rt.ask(TRAVEL_CONVERSATION, TRAVEL_QUESTION, NOTES_PERSONA.id, 'B private note');
        const travelReply = travel.at(-1) as AgentOSFinalResponseChunk;
        expect(travelReply.finalResponseText).toBe(TRAVEL_REPLY);
        expect(travelReply.gmiInstanceId).toBe(request.gmiInstanceId);

        const continuation = await collect(
          rt.agentos.handleToolResult(request.streamId, READ_CALL.id, READ_CALL.name, READ_RESULT.toolOutput, true),
        );

        expect((continuation.at(-1) as AgentOSFinalResponseChunk).finalResponseText).toBe(NOTES_REPLY);
        expect(notesHanded(rt)).toEqual(handed);
        expect(JSON.stringify(rt.promptEngine.constructPrompt.mock.calls[2]?.[0])).not.toContain('B private note');
      },
    );

    it("a continuation on the stream whose GMI a persona change on the session shut down carries its turn's note on the GMI built for it", async () => {
      const rt = await sharedSessionRuntime();
      const { request } = await rt.pauseNotesTurn('A private note');
      const pausedGmi = rt.manager.getGMIByInstanceId(request.gmiInstanceId)!;
      expect(pausedGmi).toBeDefined();
      // the travel turn asks for another persona: the manager shuts the session's GMI down and builds one for it
      const travel = await rt.ask(TRAVEL_CONVERSATION, TRAVEL_QUESTION, TRAVEL_PERSONA.id);
      expect((travel.at(-1) as AgentOSFinalResponseChunk).finalResponseText).toBe(TRAVEL_REPLY);
      expect(pausedGmi.getCurrentState()).toBe(GMIPrimeState.SHUTDOWN);

      const continuation = await collect(
        rt.agentos.handleToolResult(request.streamId, READ_CALL.id, READ_CALL.name, READ_RESULT.toolOutput, true),
      );

      const last = continuation.at(-1) as AgentOSFinalResponseChunk;
      expect(last.finalResponseText).toBe(NOTES_REPLY);
      expect(last.gmiInstanceId).not.toBe(request.gmiInstanceId);
      expect(notesHanded(rt)).toEqual(['A private note', undefined, 'A private note']);
    });

    it.each([
      ['a note of its own', { applicationNote: 'Resumed note.' }, 'Resumed note.'],
      ['no note, while this runtime holds the paused stream', {}, 'A private note'],
    ] as const)('a resume given %s continues with that note', async (_label, options, carried) => {
      const rt = await sharedSessionRuntime({}, [{ text: 'I will read the notes file first.' }, { text: NOTES_REPLY }]);
      const { saved } = await rt.pauseNotesTurn('A private note');

      const continuation = await collect(rt.agentos.resumeExternalToolRequest(saved, [READ_RESULT], options));

      expect((continuation.at(-1) as AgentOSFinalResponseChunk).finalResponseText).toBe(NOTES_REPLY);
      expect(notesHanded(rt)).toEqual(['A private note', carried]);
    });

    it("a resume given a blank note continues with none, though this runtime holds the paused stream's note", async () => {
      const rt = await sharedSessionRuntime({}, [{ text: 'I will read the notes file first.' }, { text: NOTES_REPLY }]);
      const { saved } = await rt.pauseNotesTurn('A private note');

      const continuation = await collect(
        rt.agentos.resumeExternalToolRequest(saved, [READ_RESULT], { applicationNote: ' \n\t ' }),
      );

      expect((continuation.at(-1) as AgentOSFinalResponseChunk).finalResponseText).toBe(NOTES_REPLY);
      expect(notesHanded(rt)).toEqual(['A private note', undefined]);
    });

    it.each([
      ['a note of its own', { applicationNote: 'Resumed note.' }, 'Resumed note.'],
      ['a blank note', { applicationNote: ' \n\t ' }, undefined],
      ['no note, while this runtime holds the paused stream', {}, 'A private note'],
    ] as const)('a resume through resumeExternalToolRequestWithRegisteredTools given %s continues as a direct resume does', async (_label, options, carried) => {
      const rt = await sharedSessionRuntime({}, [{ text: 'I will read the notes file first.' }, { text: NOTES_REPLY }]);
      const { saved } = await rt.pauseNotesTurn('A private note');
      const readNotes = vi.fn(async () => ({ success: true, output: READ_RESULT.toolOutput }));

      const continuation = await collect(
        resumeExternalToolRequestWithRegisteredTools(rt.agentos, saved, {
          ...options,
          externalTools: { [READ_CALL.name]: readNotes },
        }),
      );

      expect((continuation.at(-1) as AgentOSFinalResponseChunk).finalResponseText).toBe(NOTES_REPLY);
      expect(notesHanded(rt)).toEqual(['A private note', carried]);
      // the helper runs the host's tool with the pause's context, which holds no note
      expect(readNotes).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(readNotes.mock.calls)).not.toMatch(/A private note|Resumed note\./);
    });
  });

  describe('with the rolling summary on', () => {
    /** How many messages a compaction keeps at the head and the tail, and any other setting a test sets. */
    type SummaryWindow = Pick<RollingSummaryCompactionConfig, 'headMessagesToKeep' | 'tailMessagesToKeep'> &
      Partial<RollingSummaryCompactionConfig>;

    /** Compaction settings that run a pass on every turn that has a message to summarize, with `window` over them. */
    function summarySettings(window: SummaryWindow): RollingSummaryCompactionConfig {
      return {
        enabled: true,
        modelId: 'summary-model',
        providerId: 'summary-provider',
        cooldownMs: 0,
        minMessagesToSummarize: 1,
        maxMessagesToSummarizePerPass: 48,
        maxOutputTokens: 300,
        ...window,
      };
    }

    /**
     * A runtime over `conversationId` whose rolling summary runs on every turn that has a message to summarize, with
     * `window` over its settings, and with the compaction profiles `profiles` when they are given. The compaction's
     * model answers each pass with a summary, and `summarizedTurns` keeps the turns each pass sent it. Each message the
     * runtime records gets a time of its own, later than the one before.
     */
    async function summaryRuntime(
      conversationId: string,
      window: SummaryWindow,
      profiles?: RollingSummaryCompactionProfilesConfig,
    ) {
      const rt = await runtime(conversationId, {
        orchestratorConfig: {
          rollingSummaryCompactionConfig: summarySettings(window),
          rollingSummaryCompactionProfilesConfig: profiles,
        },
      });
      const summarizedTurns: Array<Array<{ id: string }>> = [];
      const summaryProvider = {
        providerId: 'summary-provider',
        generateCompletion: vi.fn(async (_modelId: string, messages: ChatMessage[]) => {
          const prompt = String(messages[messages.length - 1]?.content ?? '');
          summarizedTurns.push(JSON.parse(prompt.slice(prompt.indexOf('INPUT_JSON:') + 'INPUT_JSON:'.length)).new_turns);
          const summary = { summary_markdown: '- The user keeps notes in notes.txt.', memory_json: { facts: [] } };
          return { choices: [{ message: { role: 'assistant', content: JSON.stringify(summary) } }] };
        }),
      };
      const providers = rt.agentos.getModelProviderManager();
      const getProvider = providers.getProvider.bind(providers);
      vi.spyOn(providers, 'getProvider').mockImplementation((providerId: string) =>
        providerId === summaryProvider.providerId ? (summaryProvider as any) : getProvider(providerId),
      );
      let clock = Date.now();
      vi.spyOn(Date, 'now').mockImplementation(() => (clock += 1));
      return { rt, summarizedTurns };
    }

    // The conversation: two questions with their replies, then a turn the host's GMI stops for READ_CALL and
    // WRITE_CALL, whose results the host passes back and whose continuation replies, then a fourth question, whose turn
    // runs the first compaction. Each case sets how many messages the compaction keeps at the head and the tail.
    it.each([
      [
        'a compaction that would end on the call',
        'conv-summary-ends-on-call',
        { headMessagesToKeep: 2, tailMessagesToKeep: 4 },
        { summarized: ['question2', 'reply2', 'question3'], kept: ['question1', 'reply1', 'call', 'read', 'write', 'done'] },
      ],
      [
        'a compaction that would end between the two results',
        'conv-summary-ends-between-results',
        { headMessagesToKeep: 2, tailMessagesToKeep: 3 },
        { summarized: ['question2', 'reply2', 'question3'], kept: ['question1', 'reply1', 'call', 'read', 'write', 'done'] },
      ],
      [
        'a compaction whose limit for one pass would end on the call',
        'conv-summary-pass-limit-ends-on-call',
        { headMessagesToKeep: 2, tailMessagesToKeep: 1, maxMessagesToSummarizePerPass: 4, minMessagesToSummarize: 3 },
        { summarized: ['question2', 'reply2', 'question3'], kept: ['question1', 'reply1', 'call', 'read', 'write', 'done'] },
      ],
      [
        'a compaction whose kept head would end on the call',
        'conv-summary-head-ends-on-call',
        { headMessagesToKeep: 6, tailMessagesToKeep: 1 },
        { summarized: ['done'], kept: ['question1', 'reply1', 'question2', 'reply2', 'question3', 'call', 'read', 'write'] },
      ],
    ])('%s keeps the host tool round whole, out of the summary and in the history the next turn sends', async (_label, conversationId, window, expected) => {
      const { rt, summarizedTurns } = await summaryRuntime(conversationId, window);
      const gmi = scriptedTurnsGmi([TEXTS.reply1, TEXTS.reply2, [READ_CALL, WRITE_CALL], TEXTS.reply4], {
        isFinal: true,
        responseText: TEXTS.done,
      });
      rt.useGmi(gmi);

      await runToolRoundTurns(rt);
      // no turn so far had enough messages to compact
      expect(summarizedTurns).toEqual([]);

      const next = await collect(rt.agentos.processRequest({ ...rt.input, textInput: TEXTS.question4 }));

      expect((next.at(-1) as AgentOSFinalResponseChunk).finalResponseText).toBe(TEXTS.reply4);
      const stored = rt.context.getAllMessages();
      const names = new Map(stored.map((message) => [message.id, nameOf(message)]));
      expect([...names.values()]).toEqual([
        'question1', 'reply1', 'question2', 'reply2', 'question3', 'call', 'read', 'write', 'done', 'question4', 'reply4',
      ]);
      // a provider refuses a request that holds a call without its result, or a result without its call
      const history = gmi.histories[3] ?? [];
      expect(unrequestedToolResultIds(history)).toEqual([]);
      expect(unansweredToolCallIds(history)).toEqual([]);
      expect(history.map((message) => names.get(message.id))).toEqual(expected.kept);
      // the one compaction summarized none of the round, and its boundary is the last message it summarized
      expect(summarizedTurns.map((turns) => turns.map((turn) => names.get(turn.id)))).toEqual([expected.summarized]);
      const boundary = stored.find((message) => names.get(message.id) === expected.summarized.at(-1))!.timestamp;
      const metadata = next.find(
        (r) => r.type === AgentOSResponseChunkType.METADATA_UPDATE && (r as any).updates?.rollingSummary,
      ) as any;
      expect(metadata?.updates.rollingSummary).toMatchObject({ didCompact: true, summaryUptoTimestamp: boundary });
      expect(rt.context.getMetadata('rollingSummaryState')).toMatchObject({ summaryUptoTimestamp: boundary });
    });

    it('a later compaction that starts at the host tool round summarizes the round whole and keeps the head of the conversation', async () => {
      // The fourth turn's compaction summarizes question2 to question3, so the fifth turn's starts at the round's
      // call. The fifth turn sends the conversation's first two messages and the messages after the boundary, so a
      // compaction that kept back the first two messages after the boundary as its head would leave the round out of
      // the summary and out of the history.
      const { rt, summarizedTurns } = await summaryRuntime('conv-summary-later-pass-starts-at-call', {
        headMessagesToKeep: 2,
        tailMessagesToKeep: 3,
      });
      const gmi = scriptedTurnsGmi([TEXTS.reply1, TEXTS.reply2, [READ_CALL, WRITE_CALL], TEXTS.reply4, TEXTS.reply5], {
        isFinal: true,
        responseText: TEXTS.done,
      });
      rt.useGmi(gmi);

      await runToolRoundTurns(rt);
      await collect(rt.agentos.processRequest({ ...rt.input, textInput: TEXTS.question4 }));
      const next = await collect(rt.agentos.processRequest({ ...rt.input, textInput: TEXTS.question5 }));

      expect((next.at(-1) as AgentOSFinalResponseChunk).finalResponseText).toBe(TEXTS.reply5);
      const stored = rt.context.getAllMessages();
      const names = new Map(stored.map((message) => [message.id, nameOf(message)]));
      expect([...names.values()]).toEqual([
        'question1', 'reply1', 'question2', 'reply2', 'question3', 'call', 'read', 'write', 'done', 'question4', 'reply4',
        'question5', 'reply5',
      ]);
      // each message before the fifth question is in one summary or in the history the fifth turn sends
      expect(summarizedTurns.map((turns) => turns.map((turn) => names.get(turn.id)))).toEqual([
        ['question2', 'reply2', 'question3'],
        ['call', 'read', 'write', 'done'],
      ]);
      const history = gmi.histories[4] ?? [];
      expect(history.map((message) => names.get(message.id))).toEqual(['question1', 'reply1', 'question4', 'reply4']);
      const boundary = stored.find((message) => names.get(message.id) === 'done')!.timestamp;
      const metadata = next.find(
        (r) => r.type === AgentOSResponseChunkType.METADATA_UPDATE && (r as any).updates?.rollingSummary,
      ) as any;
      expect(metadata?.updates.rollingSummary).toMatchObject({ didCompact: true, summaryUptoTimestamp: boundary });
      expect(rt.context.getMetadata('rollingSummaryState')).toMatchObject({ summaryUptoTimestamp: boundary });
    });

    it('a later compaction sends the compaction model a result the host returned empty, with the call it answers', async () => {
      // The host's read returned nothing. The conversation records the empty result, and the compaction that
      // summarizes the round sends it with the call, so the compaction model reads no call without its answer.
      const { rt, summarizedTurns } = await summaryRuntime('conv-summary-later-pass-empty-result', {
        headMessagesToKeep: 2,
        tailMessagesToKeep: 3,
      });
      const gmi = scriptedTurnsGmi([TEXTS.reply1, TEXTS.reply2, [READ_CALL, WRITE_CALL], TEXTS.reply4, TEXTS.reply5], {
        isFinal: true,
        responseText: TEXTS.done,
      });
      rt.useGmi(gmi);

      await runToolRoundTurns(rt, [{ ...READ_RESULT, toolOutput: '' }, WRITE_RESULT]);
      await collect(rt.agentos.processRequest({ ...rt.input, textInput: TEXTS.question4 }));
      const next = await collect(rt.agentos.processRequest({ ...rt.input, textInput: TEXTS.question5 }));

      expect((next.at(-1) as AgentOSFinalResponseChunk).finalResponseText).toBe(TEXTS.reply5);
      const stored = rt.context.getAllMessages();
      const names = new Map(stored.map((message) => [message.id, nameOf(message)]));
      expect(stored.find((message) => names.get(message.id) === 'read')?.content).toBe('');
      expect(summarizedTurns.map((turns) => turns.map((turn) => names.get(turn.id)))).toEqual([
        ['question2', 'reply2', 'question3'],
        ['call', 'read', 'write', 'done'],
      ]);
      expect(summarizedTurns[1]?.find((turn) => names.get(turn.id) === 'read')).toMatchObject({
        role: 'tool',
        content: '[empty result]',
      });
      const history = gmi.histories[4] ?? [];
      expect(history.map((message) => names.get(message.id))).toEqual(['question1', 'reply1', 'question4', 'reply4']);
    });

    // The conversation's first four turns run under the compaction profile `first`, and its fifth turn, through
    // `customFlags.mode`, under `second`, which keeps another number of messages at the head. Both profiles write the
    // conversation's one summary state: the fourth turn's compaction is the conversation's first, the fifth turn's its
    // second.
    it.each([
      [
        'a shorter head',
        'conv-summary-profile-shorter-head',
        { headMessagesToKeep: 6, tailMessagesToKeep: 1 },
        { headMessagesToKeep: 2, tailMessagesToKeep: 1 },
        {
          summarized: [['done'], ['question4', 'reply4']],
          kept: ['question1', 'reply1', 'question2', 'reply2', 'question3', 'call', 'read', 'write'],
        },
      ],
      [
        'a longer head',
        'conv-summary-profile-longer-head',
        { headMessagesToKeep: 2, tailMessagesToKeep: 3 },
        { headMessagesToKeep: 6, tailMessagesToKeep: 1 },
        {
          summarized: [['question2', 'reply2', 'question3'], ['call', 'read', 'write', 'done', 'question4', 'reply4']],
          kept: ['question1', 'reply1'],
        },
      ],
    ])(
      'a turn under a compaction profile with %s than the summary was built with summarizes or sends each earlier message, once',
      async (_label, conversationId, first, second, expected) => {
        const { rt, summarizedTurns } = await summaryRuntime(conversationId, first, {
          defaultProfileId: 'first',
          defaultProfileByMode: { second: 'second' },
          profiles: { first: { config: summarySettings(first) }, second: { config: summarySettings(second) } },
        });
        const gmi = scriptedTurnsGmi([TEXTS.reply1, TEXTS.reply2, [READ_CALL, WRITE_CALL], TEXTS.reply4, TEXTS.reply5], {
          isFinal: true,
          responseText: TEXTS.done,
        });
        rt.useGmi(gmi);

        await runToolRoundTurns(rt);
        await collect(rt.agentos.processRequest({ ...rt.input, textInput: TEXTS.question4 }));
        const next = await collect(
          rt.agentos.processRequest({ ...rt.input, textInput: TEXTS.question5, options: { customFlags: { mode: 'second' } } }),
        );

        expect((next.at(-1) as AgentOSFinalResponseChunk).finalResponseText).toBe(TEXTS.reply5);
        const stored = rt.context.getAllMessages();
        const names = new Map(stored.map((message) => [message.id, nameOf(message)]));
        const history = gmi.histories[4] ?? [];
        // each message before the fifth question is in one summary or in the history the fifth turn sends, and in one
        // place only: a message in neither reaches no model call, and one in both reaches the model twice
        const earlier = stored.slice(0, stored.findIndex((message) => names.get(message.id) === 'question5'));
        const placesOf = (id: string) =>
          [...summarizedTurns.flat(), ...history].filter((message) => message.id === id).length;
        expect(Object.fromEntries(earlier.map((message) => [names.get(message.id), placesOf(message.id)]))).toEqual(
          Object.fromEntries(earlier.map((message) => [names.get(message.id), 1])),
        );
        expect(summarizedTurns.map((turns) => turns.map((turn) => names.get(turn.id)))).toEqual(expected.summarized);
        expect(history.map((message) => names.get(message.id))).toEqual(expected.kept);
        // the fifth turn's compaction ran under `second`, and the summary state keeps the head `first` built it with
        const boundary = stored.find((message) => names.get(message.id) === 'reply4')!.timestamp;
        const metadata = next.find(
          (r) => r.type === AgentOSResponseChunkType.METADATA_UPDATE && (r as any).updates?.rollingSummary,
        ) as any;
        expect(metadata?.updates.rollingSummary).toMatchObject({
          profileId: 'second',
          didCompact: true,
          summaryUptoTimestamp: boundary,
        });
        expect(rt.context.getMetadata('rollingSummaryState')).toMatchObject({
          summaryUptoTimestamp: boundary,
          headMessagesToKeep: first.headMessagesToKeep,
        });
      },
    );
  });

  describe('with the rolling summary off and a history limit', () => {
    it('a trim whose cut falls between the call and its results keeps the round whole, in the conversation and in the history the next turn sends', async () => {
      // A limit of six keeps the conversation's first two messages and its newest four. The conversation holds six
      // when the fourth question is recorded, and its newest four then start at the round's first result: a cut
      // there drops the call and keeps both results.
      const rt = await runtime('conv-history-limit-cuts-into-round', {}, { maxHistoryLengthMessages: 6 });
      const gmi = scriptedTurnsGmi([TEXTS.reply1, TEXTS.reply2, [READ_CALL, WRITE_CALL], TEXTS.reply4, TEXTS.reply5], {
        isFinal: true,
        responseText: TEXTS.done,
      });
      rt.useGmi(gmi);

      await runToolRoundTurns(rt);
      const next = await collect(rt.agentos.processRequest({ ...rt.input, textInput: TEXTS.question4 }));

      expect((next.at(-1) as AgentOSFinalResponseChunk).finalResponseText).toBe(TEXTS.reply4);
      // a provider refuses a request that holds a call without its result, or a result without its call
      const history = gmi.histories[3] ?? [];
      expect(unrequestedToolResultIds(history)).toEqual([]);
      expect(unansweredToolCallIds(history)).toEqual([]);
      expect(history.map(nameOf)).toEqual(['question1', 'reply1', 'call', 'read', 'write', 'done']);
      // the conversation keeps the round whole, past the limit
      expect(rt.context.getAllMessages().map(nameOf)).toEqual([
        'question1', 'reply1', 'call', 'read', 'write', 'done', 'question4', 'reply4',
      ]);

      // once the newest four start after the round, the next trim leaves the round out whole
      const after = await collect(rt.agentos.processRequest({ ...rt.input, textInput: TEXTS.question5 }));

      expect((after.at(-1) as AgentOSFinalResponseChunk).finalResponseText).toBe(TEXTS.reply5);
      expect((gmi.histories[4] ?? []).map(nameOf)).toEqual(['question1', 'reply1', 'done', 'question4', 'reply4']);
      expect(rt.context.getAllMessages().map(nameOf)).toEqual([
        'question1', 'reply1', 'question4', 'reply4', 'question5', 'reply5',
      ]);
    });
  });
});
