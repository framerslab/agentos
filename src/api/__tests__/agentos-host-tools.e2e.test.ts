import { afterEach, describe, expect, it, vi } from 'vitest';
import { adapterAt, closeMemory, liveContents, managerOver, tempFile } from '../../cognition/learning/__tests__/helpers/memoryFixtures.js';
import { HumanInteractionManager } from '../../orchestration/hitl/HumanInteractionManager.js';
import { PremiseContradictionGuardrail } from '../../safety/guardrails/builtin/PremiseContradictionGuardrail.js';
import * as metrics from '../../safety/evaluation/observability/otel.js';
import { GuardrailAction } from '../../safety/guardrails/IGuardrailService.js';
import { SqlSpendMeter } from '../../safety/runtime/SqlSpendMeter.js';
import { PromptEngine } from '../../core/llm/PromptEngine.js';
import type { ToolExecutionContext } from '../../core/tools/ITool.js';
import { GMIErrorCode } from '../../core/utils/errors.js';
import { GMI } from '../../cognition/substrate/GMI.js';
import type { RelationshipEngine } from '../../cognition/relationship/RelationshipEngine.js';
import type { ICapabilityDiscoveryEngine } from '../../cognition/discovery/types.js';
import { RetrievalAugmentor } from '../../cognition/rag/RetrievalAugmentor.js';
import { AGENTOS_PENDING_EXTERNAL_TOOL_REQUEST_METADATA_KEY as pauseKey } from '../types/AgentOSExternalToolRequest.js';
import { AgentOS, type AgentOSConfig } from '../AgentOS.js';
import { AgentOSOrchestrator } from '../runtime/AgentOSOrchestrator.js';
import { openPauseOf } from '../runtime/ExternalToolResultHandler.js';
import type { HeldPause } from '../runtime/externalToolPause.js';
import { processRequestWithExternalTools } from '../runtime/processRequestWithExternalTools.js';
import { processRequestWithRegisteredTools } from '../runtime/processRequestWithRegisteredTools.js';
import { resumeExternalToolRequestWithRegisteredTools } from '../runtime/resumeExternalToolRequestWithRegisteredTools.js';
import { SelfImprovementSessionManager } from '../runtime/SelfImprovementSessionManager.js';
import { SessionTurns } from '../runtime/sessionTurns.js';
import { adaptTools } from '../runtime/toolAdapter.js';
import { isActionableToolCallRequestChunk, type AgentOSResponse } from '../types/AgentOSResponse.js';
import { reply, script, type ProviderScript } from './helpers/stubProviders.js';

vi.mock('../../core/llm/providers/implementations/OpenAIProvider', async () => ({
  OpenAIProvider: (await import('./helpers/stubProviders.js')).stubProviderClass('openai'),
}));

const input = { userId: 'user', sessionId: 'session', selectedPersonaId: 'assistant', textInput: 'Check my room booking.' };
const booking = {
  description: 'Look up a booking.', runBy: 'host' as const,
  parameters: { type: 'object', properties: { room: { type: 'string' } }, required: ['room'] },
};
const call = { id: 'lookup', name: 'booking', args: { room: 'Oak' } };
const result = { toolCallId: call.id, toolName: call.name, toolOutput: 'Booked.', isSuccess: true };
const structuredReply = {
  name: 'status',
  schema: { type: 'object', properties: { booked: { type: 'boolean' } }, required: ['booked'] },
};
let active: AgentOS | undefined;

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await active?.shutdown();
  active = undefined;
  await closeMemory();
});

async function boot(replies: ProviderScript['replies'], config: Partial<AgentOSConfig> = {}) {
  const db = config.storageAdapter ?? await adapterAt(':memory:');
  const apiKey = 'host-tools';
  const model = script('openai', apiKey, { replies });
  const runtime = await AgentOS.create({
    modelProviderManagerConfig: { providers: [{ providerId: 'openai', enabled: true, isDefault: true, config: { apiKey } }] },
    turnPlanning: { enabled: false },
    personas: [{ id: 'assistant', name: 'Assistant', version: '1.0.0', description: 'Checks bookings.', baseSystemPrompt: 'Check before answering.' }],
    storageAdapter: db,
    conversationManagerConfig: { persistenceEnabled: true, tablePrefix: '' },
    orchestratorConfig: { enableConversationalPersistence: true },
    tools: { booking },
    ...config,
  });
  active = runtime;
  return { runtime, model, db };
}

async function collect(stream: AsyncIterable<AgentOSResponse>): Promise<AgentOSResponse[]> {
  const chunks: AgentOSResponse[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

function pauseOf(chunks: AgentOSResponse[]) {
  const pause = chunks.find(isActionableToolCallRequestChunk);
  if (!pause) throw new Error('Expected a request for the host.');
  return pause;
}

function answers(model: ProviderScript, index: number) {
  return model.seen[index].messages.filter(message => message.role === 'tool');
}

function barrier() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

function watchQueue(count: number) {
  const queued = barrier();
  const enter = SessionTurns.prototype.enter;
  const calls = vi.spyOn(SessionTurns.prototype, 'enter').mockImplementation(function (this: SessionTurns, ...args) {
    const admission = enter.apply(this, args);
    if (--count === 0) queued.release();
    return admission;
  });
  return { calls, queued: queued.wait };
}

async function pending(runtime: AgentOS) {
  const saved = await runtime.getPendingExternalToolRequest(input.sessionId, input.userId);
  if (!saved) throw new Error('Expected a pause.');
  return saved;
}

/** The pause as the store keeps it, with the record of the turn. An append-only store has it on the last message. */
async function stored(runtime: AgentOS, appendOnly = false) {
  const context = (await runtime.getConversationHistory(input.sessionId, input.userId))!;
  const snapshot = context.toStored();
  const metadata = appendOnly ? snapshot.messages.at(-1)?.metadata : snapshot.sessionMetadata;
  if (!metadata?.__agentosPausedTurn) throw new Error('Expected a stored pause.');
  const kept: HeldPause = { ...metadata[pauseKey], ...metadata.__agentosPausedTurn };
  return { context, kept };
}

async function restart(runtime: AgentOS, replies: ProviderScript['replies'], config: Partial<AgentOSConfig>) {
  await runtime.shutdown();
  active = undefined;
  return boot(replies, config);
}

describe('a tool the host runs', () => {
  it('refuses two executors and leaves a tool without either one alone', async () => {
    expect(() => adaptTools({ booking: { runBy: 'host', execute: async () => 'Here.' } })).toThrow(TypeError);
    const [host, empty] = adaptTools({ booking, empty: {} });
    const context = { gmiId: 'gmi', personaId: 'assistant', userContext: { userId: 'user' }, correlationId: 'lookup' };
    expect(await host.execute(call.args, context)).toEqual({
      success: false, error: 'Tool "booking" runs on the host, and this call cannot be handed over.',
    });
    expect(await empty.execute({}, context)).toEqual({ success: true });
  });

  it('calls the host once and returns the reply to its result', async () => {
    const { runtime, model } = await boot([reply.tools([call]), reply.text('It is booked.')]);
    const host = vi.fn(async () => ({ toolOutput: result.toolOutput }));
    const chunks = await collect(processRequestWithExternalTools(runtime, { ...input, options: { temperature: 0.23 } }, host));
    expect(host).toHaveBeenCalledTimes(1);
    expect(host).toHaveBeenCalledWith(expect.objectContaining({ toolCall: { id: call.id, name: call.name, arguments: call.args } }));
    expect(model.seen).toHaveLength(2);
    expect(model.seen[1].options.temperature).toBe(0.23);
    expect(answers(model, 1)).toMatchObject([{ tool_call_id: call.id, content: result.toolOutput }]);
    expect(chunks.at(-1)).toMatchObject({ type: 'final_response', finalResponseText: 'It is booked.' });
  });

  it('answers both calls in one round, handing only the marked call to the registry', async () => {
    const { runtime, model } = await boot([
      reply.tools([call, { id: 'floor', name: 'floor', args: {} }]), reply.text('Upstairs.'),
    ]);
    const chunks = await collect(processRequestWithRegisteredTools(runtime, input, {
      externalTools: {
        booking: async () => ({ success: true, output: result.toolOutput }),
        floor: {
          description: 'Find the floor.', inputSchema: { type: 'object' },
          execute: async () => ({ success: true, output: 'Second floor.' }),
        },
      },
    }));
    expect(pauseOf(chunks).toolCalls.map(tool => tool.id)).toEqual([call.id]);
    expect(model.seen).toHaveLength(2);
    expect(model.seen[1].messages.filter(message => message.tool_calls?.length)).toMatchObject([
      { tool_calls: [{ id: call.id }, { id: 'floor' }] },
    ]);
    expect(answers(model, 1)).toMatchObject([
      { tool_call_id: call.id, content: result.toolOutput }, { tool_call_id: 'floor', content: 'Second floor.' },
    ]);
    expect(chunks.at(-1)).toMatchObject({ finalResponseText: 'Upstairs.' });
  });

  it('keeps the answers of a mixed step in the order of its calls, for the next turn too', async () => {
    const { runtime, model } = await boot([
      reply.tools([call, { id: 'floor', name: 'floor', args: {} }]), reply.text('Done.'), reply.text('Next.'),
    ], {
      orchestratorConfig: { enableConversationalPersistence: false },
      tools: { booking, floor: { execute: async () => 'Upstairs.' } },
    });
    const pause = pauseOf(await collect(runtime.processRequest(input)));
    await collect(runtime.handleToolResults(pause.streamId, [result]));
    await collect(runtime.processRequest({ ...input, textInput: 'Again.' }));
    for (const i of [1, 2]) expect(answers(model, i).map(answer => answer.tool_call_id)).toEqual([call.id, 'floor']);
  });

  it('takes a definition with an id and an inputSchema under the name of its key', () => {
    const lookup = { id: 'lookup-1', inputSchema: { type: 'object' as const }, execute: async () => 'Found.' };
    expect(adaptTools({ lookup })).toMatchObject([{ id: 'lookup-1', name: 'lookup' }]);
  });

  it('returns invalid arguments and refused approval to the model before it asks for a valid call', async () => {
    const hitlManager = new HumanInteractionManager();
    hitlManager.setNotificationHandler(({ requestId }) => hitlManager.submitApprovalDecision({
      actionId: requestId, approved: false, rejectionReason: 'Keep this booking.', decidedBy: 'host', decidedAt: new Date(),
    }));
    const { runtime, model } = await boot([
      reply.tools([{ ...call, id: 'invalid', args: {} }, { ...call, id: 'denied', name: 'cancel' }]),
      reply.tools([call]), reply.text('Kept.'),
    ], {
      tools: { booking, cancel: { ...booking, hasSideEffects: true } },
      toolOrchestratorConfig: { hitl: { enabled: true } }, hitlManager,
    });
    const chunks = await collect(processRequestWithExternalTools(runtime, input, async () => ({ toolOutput: 'Booked.' })));
    expect(chunks.filter(isActionableToolCallRequestChunk).map(chunk => chunk.toolCalls.map(tool => tool.id))).toEqual([[call.id]]);
    expect(answers(model, 1)).toMatchObject([
      { tool_call_id: 'invalid', content: expect.stringContaining('Invalid arguments') },
      { tool_call_id: 'denied', content: expect.stringContaining('Keep this booking.') },
    ]);
  });

  it('can pause again and checks the final reply even after the first request signal ends', async () => {
    const stop = new AbortController();
    const { runtime, model } = await boot([
      reply.tools([call]), reply.tools([{ ...call, id: 'other', args: { room: 'Elm' } }]), reply.text('{"booked":false}'),
    ]);
    const rooms: string[] = [];
    const chunks = await collect(processRequestWithExternalTools(runtime, {
      ...input, options: { abortSignal: stop.signal, structuredReply },
    }, async ({ toolCall }) => {
      rooms.push(toolCall.arguments.room);
      stop.abort();
      return { toolOutput: 'Available.' };
    }));
    expect(rooms).toEqual(['Oak', 'Elm']);
    expect(answers(model, 2).map(message => message.tool_call_id)).toEqual(['lookup', 'other']);
    expect(chunks.at(-1)).toMatchObject({ type: 'final_response', structured: { value: { booked: false } } });
  });

  it('resumes on another runtime with the saved settings and a fresh reply schema', async () => {
    const { runtime, db } = await boot([reply.tools([call])]);
    const options = { temperature: 0.21, topP: 0.7, maxTokens: 120, maxToolCallIterations: 3, responseFormat: { type: 'json_object' } };
    pauseOf(await collect(runtime.processRequest({ ...input, options: { ...options, structuredReply } })));
    await runtime.shutdown();
    active = undefined;
    const next = await boot([reply.text('{"booked":true}')], { storageAdapter: db });
    const pending = await next.runtime.getPendingExternalToolRequest(input.sessionId, input.userId);
    if (!pending) throw new Error('Expected a saved request.');
    expect(pending).toMatchObject(options);
    expect(JSON.stringify(pending)).not.toContain('properties');
    const chunks = await collect(resumeExternalToolRequestWithRegisteredTools(next.runtime, pending, {
      structuredReply, fallbackExternalToolHandler: async () => ({ toolOutput: result.toolOutput }),
    }));
    expect(next.model.seen[0].options).toMatchObject({ temperature: options.temperature, topP: options.topP, maxTokens: options.maxTokens });
    expect(answers(next.model, 0)).toMatchObject([{ tool_call_id: call.id, content: result.toolOutput }]);
    expect(chunks.at(-1)).toMatchObject({ type: 'final_response', structured: { value: { booked: true }, meta: { valid: true } } });
  });

  it('answers an abandoned call before the new message without conversational persistence', async () => {
    const { runtime, model } = await boot([reply.tools([call]), reply.text('All right.')], {
      orchestratorConfig: { enableConversationalPersistence: false },
    });
    pauseOf(await collect(runtime.processRequest(input)));
    await collect(runtime.processRequest({ ...input, textInput: 'Never mind.' }));
    expect(answers(model, 1)).toMatchObject([{ tool_call_id: call.id, content: expect.stringContaining('EXTERNAL_TOOL_NOT_RUN') }]);
    expect(model.seen[1].messages.at(-1)).toMatchObject({ role: 'user', content: 'Never mind.' });
  });

  it('files both sides once when the reply commits', async () => {
    const { manager, brain } = await managerOver(tempFile(), 'assistant');
    const { runtime } = await boot([reply.tools([call]), reply.text('It is booked.')], {
      gmiManagerConfig: { personaLoaderConfig: { personaSource: './personas' }, cognitiveMemoryFactory: () => manager.forSession() },
    });
    const pause = pauseOf(await collect(runtime.processRequest(input)));
    expect(await liveContents(brain)).toEqual([]);
    await collect(runtime.handleToolResults(pause.streamId, [result]));
    expect(await liveContents(brain)).toEqual([input.textInput, 'It is booked.']);
  });

  it('refuses a request already in line and continues the pause with the host result', async () => {
    const { runtime, model, db } = await boot([reply.tools([call]), reply.text('Confirmed.')]);
    const [first, second] = await Promise.all([
      collect(runtime.processRequest(input)),
      collect(runtime.processRequest({ ...input, textInput: 'Sent too soon.' })),
    ]);
    const pause = pauseOf(first);
    expect(second).toMatchObject([{
      type: 'error', code: 'SYS_INVALID_STATE',
      message: 'The session waits for a tool the host runs; this request was not stored.',
    }]);
    expect(await db.all('SELECT content FROM conversation_messages WHERE role = ?', ['user'])).toEqual([{ content: input.textInput }]);
    const chunks = await collect(runtime.handleToolResults(pause.streamId, [result]));
    expect(answers(model, 1)).toMatchObject([{ tool_call_id: call.id, content: result.toolOutput }]);
    expect(chunks.at(-1)).toMatchObject({ finalResponseText: 'Confirmed.' });
  });
});

describe('continuing the same turn', () => {
  it.each(['live', 'restart', 'append-only'])('keeps the prompt, mixed round and model on %s', async mode => {
    const floor = vi.fn(async () => 'Upstairs.');
    const first = await boot([reply.text('Earlier answer.')]);
    await collect(first.runtime.processRequest({ ...input, textInput: 'Earlier question.' }));
    const config = {
      storageAdapter: first.db,
      tools: { booking, floor: { description: 'Find the floor.', execute: floor } },
      conversationManagerConfig: { persistenceEnabled: true, tablePrefix: '', appendOnlyPersistence: mode === 'append-only' },
    };
    const mixed = reply.tools([{ id: 'floor', name: 'floor', args: {} }, call], 'Checking.');
    const thinkingBlocks = [{ type: 'thinking', thinking: 'Check both.', signature: 'signed' }];
    Object.assign(mixed.at(-1)!.choices[0].message, { thinkingBlocks });
    const running = await restart(first.runtime, [mixed, reply.text('Booked upstairs.')], config);
    const responseFormat = { type: 'json_schema', json_schema: { name: 'room', schema: booking.parameters } };
    const options = { preferredModelId: 'room-model', preferredProviderId: 'openai', responseFormat };
    const initial = await collect(running.runtime.processRequest({ ...input, options }));
    const pause = pauseOf(initial);
    expect(initial.filter(c => c.type === 'tool_call_request')).toMatchObject([
      { executionMode: 'internal', toolCalls: [{ id: 'floor' }] },
      { executionMode: 'external', toolCalls: [{ id: call.id }] },
    ]);
    const next = mode === 'live' ? running : await restart(running.runtime, [reply.text('Booked upstairs.')], config);
    const saved = await pending(next.runtime);
    expect(saved).toMatchObject(options);
    expect((await next.runtime.getConversationHistory(input.sessionId, input.userId))?.getLastMessage()?.content).toBe('Checking.');
    const chunks = await collect(mode === 'live'
      ? next.runtime.handleToolResults(pause.streamId, [result])
      : next.runtime.resumeExternalToolRequest(saved, [result]));
    expect(chunks.at(-1)).toMatchObject({ finalResponseText: 'Booked upstairs.' });
    const request = next.model.seen.at(-1)!;
    expect(request.modelId).toBe('room-model');
    expect(request.options.responseFormat).toEqual(responseFormat);
    expect(request.messages.filter(m => m.role !== 'system')).toMatchObject([
      { role: 'user', content: 'Earlier question.' }, { role: 'assistant', content: 'Earlier answer.' },
      { role: 'user', content: input.textInput },
      { role: 'assistant', content: 'Checking.', thinkingBlocks, tool_calls: [{ id: 'floor' }, { id: call.id }] },
      { role: 'tool', tool_call_id: 'floor', content: 'Upstairs.' },
      { role: 'tool', tool_call_id: call.id, content: result.toolOutput },
    ]);
    expect(floor).toHaveBeenCalledTimes(1);
    expect(await next.runtime.getPendingExternalToolRequest(input.sessionId, input.userId)).toBeNull();
  });

  it.each(['live', 'restart', 'append-only'])('keeps the summary, skills and memory policy on %s', async mode => {
    const fresh = mode !== 'live';
    vi.spyOn(SelfImprovementSessionManager.prototype, 'buildSkillPromptContext').mockReturnValue('Check the floor plan.');
    const retrieveLongTermMemory = vi.fn(async () => ({ contextText: 'Use the west entrance.' }));
    const config = {
      conversationManagerConfig: { persistenceEnabled: true, tablePrefix: '', appendOnlyPersistence: mode === 'append-only' },
      longTermMemoryRetriever: { retrieveLongTermMemory },
      orchestratorConfig: {
        enableConversationalPersistence: true,
        longTermMemoryRecall: { cadenceTurns: 1 },
        rollingSummaryCompactionConfig: {
          enabled: true, modelId: 'summary-model', providerId: 'summary', cooldownMs: 0,
          headMessagesToKeep: 0, tailMessagesToKeep: 0, minMessagesToSummarize: 4,
          maxMessagesToSummarizePerPass: 48, maxOutputTokens: 300,
        },
      },
    };
    const first = await boot([reply.text('Earlier answer.'), reply.tools([call]), reply.text('Done.')], config);
    await collect(first.runtime.processRequest({ ...input, textInput: 'Earlier question.' }));
    const context = (await first.runtime.getConversationHistory(input.sessionId, input.userId))!;
    context.setMetadata('rollingSummaryState', { summaryText: 'The office is upstairs.' });
    await first.runtime.getConversationManager().saveConversation(context);
    const pause = pauseOf(await collect(first.runtime.processRequest({
      ...input,
      memoryControl: { longTermMemory: { enabled: true, scopes: { user: true } } },
    })));
    const next = fresh
      ? await restart(first.runtime, [reply.text('Done.')], { ...config, storageAdapter: first.db })
      : first;
    const providers = vi.spyOn(next.runtime.getModelProviderManager(), 'getProvider');
    await collect(fresh
      ? next.runtime.resumeExternalToolRequest(await pending(next.runtime), [result])
      : next.runtime.handleToolResults(pause.streamId, [result]));
    expect(providers).not.toHaveBeenCalledWith('summary');
    expect(retrieveLongTermMemory).toHaveBeenCalledTimes(fresh ? 2 : 1);
    for (const request of [first.model.seen[1], next.model.seen.at(-1)!]) {
      const prompt = JSON.stringify(request.messages);
      expect(prompt).toContain('The office is upstairs.');
      expect(prompt).toContain('Use the west entrance.');
      expect(prompt).toContain('Check the floor plan.');
    }
  });

  it.each([false, true])('spends only three steps across pauses with restart = %s', async fresh => {
    const ask = (index: number) => reply.tools([{ ...call, id: String(index) }]);
    const first = await boot([ask(1), ask(2), ask(3), ask(4)], {
      orchestratorConfig: { maxToolCallIterations: fresh ? 5 : 3 },
    });
    let running = first;
    let chunks = await collect(first.runtime.processRequest({ ...input, options: { maxToolCallIterations: fresh ? 3 : 5 } }));
    for (let i = 1; i <= 3; i++) {
      const pause = pauseOf(chunks);
      const answers = [{ ...result, toolCallId: String(i) }];
      if (fresh) running = await restart(running.runtime, [ask(i + 1)], { storageAdapter: first.db });
      chunks = await collect(fresh
        ? running.runtime.resumeExternalToolRequest(await pending(running.runtime), answers)
        : running.runtime.handleToolResults(pause.streamId, answers));
    }
    expect(running.model.seen).toHaveLength(fresh ? 0 : 3);
    expect(chunks.at(-1)).toMatchObject({
      type: 'final_response', finishReason: 'tool-calls', finalResponseText: null,
      usage: { promptTokens: 30, completionTokens: 12, totalTokens: 42 },
    });
  });

  it('records the usage at each stop and charges one turn across a restart', async () => {
    const db = await adapterAt(':memory:');
    const meter = new SqlSpendMeter({ db, tablePrefix: 'host_turn', allowanceFor: () => 1, periodOf: () => 'today', requireShared: false });
    const config = { storageAdapter: db, spendMeter: { meter } };
    const usage = async () => {
      const row = await db.get<{ usage_json: string }>('SELECT usage_json FROM host_turn_reservations WHERE operation_id = ?', ['booking']);
      return JSON.parse(row!.usage_json);
    };
    const turns = vi.spyOn(metrics, 'recordAgentOSTurnMetrics');
    const continuations = vi.spyOn(metrics, 'recordAgentOSUsageMetrics');
    const settle = vi.spyOn(meter, 'settle');
    const step = reply.tools([call]);
    Object.assign(step.at(-1)!, { usage: { promptTokens: 10, completionTokens: 4, totalTokens: 14, costUSD: 0.25 } });
    const first = await boot([step], config);
    pauseOf(await collect(first.runtime.processRequest({ ...input, operationId: 'booking' })));
    expect(await usage()).toMatchObject({ totalTokens: 14, totalCostUSD: 0.25 });
    const last = reply.text('Done.');
    Object.assign(last.at(-1)!, { usage: { promptTokens: 12, completionTokens: 3, totalTokens: 15, costUSD: 0.5 } });
    const { runtime } = await restart(first.runtime, [last], config);
    const chunks = await collect(runtime.resumeExternalToolRequest(await pending(runtime), [result]));
    const total = { promptTokens: 22, completionTokens: 7, totalTokens: 29, totalCostUSD: 0.75 };
    expect(chunks.at(-1)).toMatchObject({ usage: total });
    expect(await usage()).toMatchObject(total);
    expect(settle.mock.calls.map(([request]) => request.usage)).toMatchObject([
      { totalTokens: 14, totalCostUSD: 0.25 }, { totalTokens: 15, totalCostUSD: 0.5 },
    ]);
    expect((await meter.snapshot(input.userId)).used).toBe(1);
    expect(turns.mock.calls.map(([event]) => event.usage?.totalTokens)).toEqual([14]);
    expect(continuations.mock.calls.map(([event]) => event.usage?.totalTokens)).toEqual([15]);
  });

  it('starts a fresh time limit when the host answers', async () => {
    const blocked = barrier();
    const started = barrier();
    const { runtime, model } = await boot([reply.tools([call]), reply.hold([], blocked.wait, reply.text('Late.'))], {
      orchestratorConfig: { defaultAgentTurnTimeoutMs: 2_000 },
    });
    const pause = pauseOf(await collect(runtime.processRequest(input)));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await vi.advanceTimersByTimeAsync(3_000);
    model.onModelCall = started.release;
    const reading = collect(runtime.handleToolResults(pause.streamId, [result]));
    await started.wait;
    await vi.advanceTimersByTimeAsync(2_001);
    blocked.release();
    expect(await reading).toContainEqual(expect.objectContaining({ code: GMIErrorCode.TIMEOUT }));
    expect(model.aborts).toBe(1);
  });

  it('ends a fail_closed turn on a failed host result after a restart', async () => {
    const first = await boot([reply.tools([call])], { turnPlanning: { enabled: true, defaultToolFailureMode: 'fail_closed', discovery: { enabled: false } } });
    pauseOf(await collect(first.runtime.processRequest(input)));
    const { runtime, model } = await restart(first.runtime, [reply.text('Wrong.')], { storageAdapter: first.db });
    const chunks = await collect(runtime.resumeExternalToolRequest(await pending(runtime), [{ ...result, isSuccess: false }]));
    expect(model.seen).toHaveLength(0);
    expect(chunks).toContainEqual(expect.objectContaining({ code: GMIErrorCode.TOOL_ERROR }));
  });

  it('keeps discovery and fail_closed when a later step calls a runtime tool', async () => {
    const engine = {
      isInitialized: () => true,
      discover: async () => ({
        tier1: [call.name, 'floor'].map(name => ({ capability: { name, kind: 'tool' } })), tier2: [],
      }),
    } as unknown as ICapabilityDiscoveryEngine;
    const tools = {
      booking, floor: { execute: async () => ({ success: false, error: 'No floor.' }) },
      unrelated: { execute: async () => 'Wrong.' },
    };
    const first = await boot([reply.tools([call])], {
      tools,
      turnPlanning: { enabled: true, defaultToolFailureMode: 'fail_closed', discovery: {
        enabled: true, engine, defaultToolSelectionMode: 'discovered',
      } },
    });
    pauseOf(await collect(first.runtime.processRequest({ ...input, options: { preferredModelId: 'original' } })));
    const { runtime, model } = await restart(first.runtime, [
      reply.tools([{ id: 'floor', name: 'floor', args: {} }]), reply.text('Wrong.'),
    ], { storageAdapter: first.db, tools });
    const chunks = await collect(runtime.resumeExternalToolRequest(await pending(runtime), [result], {
      preferredModelId: 'other-model', preferredProviderId: 'openai',
    }));
    expect(model.seen).toHaveLength(1);
    expect(model.seen[0].modelId).toBe('other-model');
    expect(model.seen[0].options.tools).toEqual(first.model.seen[0].options.tools);
    expect(JSON.stringify(model.seen[0].options.tools)).toContain('booking');
    expect(JSON.stringify(model.seen[0].options.tools)).not.toContain('unrelated');
    expect(chunks).toContainEqual(expect.objectContaining({ code: GMIErrorCode.TOOL_ERROR }));
  });

  it.each([false, true])('gives the host its calls and keeps the record of the turn in the store, append-only = %s', async appendOnlyPersistence => {
    const conversationManagerConfig = { persistenceEnabled: true, tablePrefix: '', appendOnlyPersistence };
    const first = await boot([reply.tools([call])], { conversationManagerConfig });
    await collect(first.runtime.processRequest(input));
    const { runtime, model } = await restart(first.runtime, [reply.text('Confirmed.')], { conversationManagerConfig, storageAdapter: first.db });
    const { context, kept } = await stored(runtime, appendOnlyPersistence);
    expect(kept.turn).toMatchObject({ turnTime: expect.any(Number), messages: expect.any(Array) });
    const request = await pending(runtime);
    expect(request.toolCalls).toEqual([{ id: call.id, name: call.name, arguments: call.args }]);
    expect(context.getMetadata('__agentosPausedTurn')).toBeUndefined();
    const shown = [context, context.getAllMetadata(), request, context.getAllMessages(), context.getHistory(),
      context.getLastMessage()].map(value => JSON.stringify(value));
    const host = vi.fn(async ({ pendingRequest }: { pendingRequest: unknown }) => {
      shown.push(JSON.stringify(pendingRequest));
      return { toolOutput: result.toolOutput };
    });
    shown.push(JSON.stringify(await collect(
      resumeExternalToolRequestWithRegisteredTools(runtime, request, { fallbackExternalToolHandler: host }),
    )));
    expect(host).toHaveBeenCalledTimes(1);
    expect(answers(model, 0)).toMatchObject([{ tool_call_id: call.id, content: result.toolOutput }]);
    shown.push(JSON.stringify(context.getAllMessages()));
    for (const text of shown) expect(text).not.toMatch(/turnTime|__agentos/);
  });

  it('observes only the completed exchange using the original preparation and time', async () => {
    const prepareTurn = vi.fn(async () => ({ promptBlock: 'Keep this context.' }));
    const observeTurn = vi.fn(async () => ({ gmiEvents: [] }));
    const relationshipEngine = { prepareTurn, observeTurn } as unknown as RelationshipEngine;
    const initialize = GMI.prototype.initialize;
    vi.spyOn(GMI.prototype, 'initialize').mockImplementation(function (this: GMI, persona, config) {
      return initialize.call(this, persona, { ...config, relationshipEngine });
    });
    const first = await boot([reply.tools([call])]);
    pauseOf(await collect(first.runtime.processRequest(input)));
    expect(observeTurn).not.toHaveBeenCalled();
    const { runtime, model } = await restart(first.runtime, [reply.text('Confirmed.')], { storageAdapter: first.db });
    const { kept } = await stored(runtime);
    await collect(runtime.resumeExternalToolRequest(await pending(runtime), [result]));
    expect(prepareTurn).toHaveBeenCalledTimes(1);
    expect(prepareTurn).not.toHaveBeenCalledWith(expect.objectContaining({ nowMs: expect.any(Number) }));
    expect(observeTurn).toHaveBeenCalledTimes(1);
    expect(observeTurn).toHaveBeenCalledWith(expect.objectContaining({
      userText: input.textInput, assistantText: 'Confirmed.', nowMs: kept.turn?.turnTime,
    }));
    expect(JSON.stringify(model.seen[0].messages)).toContain('Keep this context.');
  });

  it('keeps the paused prompt separate and replaces the provisional answer in local history', async () => {
    const { runtime, model } = await boot([reply.tools([call]), reply.text('Other.'), reply.text('Confirmed.'), reply.text('Done.')], {
      orchestratorConfig: { enableConversationalPersistence: false },
    });
    const pause = pauseOf(await collect(runtime.processRequest(input)));
    await collect(runtime.processRequest({ ...input, conversationId: 'other', textInput: 'Other question.' }));
    await collect(runtime.handleToolResults(pause.streamId, [result]));
    expect(model.seen[1].messages.filter(m => m.role !== 'system')).toMatchObject([
      { role: 'user', content: input.textInput }, { role: 'assistant', tool_calls: [{ id: call.id }] },
      { role: 'tool', tool_call_id: call.id, content: expect.stringContaining('EXTERNAL_TOOL_NOT_RUN') },
      { role: 'user', content: 'Other question.' },
    ]);
    expect(model.seen[2].messages.filter(m => m.role !== 'system')).toMatchObject([
      { role: 'user', content: input.textInput }, { role: 'assistant', tool_calls: [{ id: call.id }] },
      { role: 'tool', tool_call_id: call.id, content: result.toolOutput },
    ]);
    await collect(runtime.processRequest({ ...input, textInput: 'Again.' }));
    expect(JSON.stringify(model.seen[3].messages)).toContain('Other question.');
    expect(answers(model, 3)).toMatchObject([{ tool_call_id: call.id, content: result.toolOutput }]);
    expect(model.seen[3].messages.slice(-2)).toMatchObject([{ content: 'Confirmed.' }, { content: 'Again.' }]);
  });

  it('uses local history when the new conversation supplies an empty prompt history', async () => {
    const { runtime, model } = await boot([reply.text('Earlier answer.'), reply.text('Done.')]);
    await collect(runtime.processRequest(input));
    await collect(runtime.processRequest({ ...input, conversationId: 'other', textInput: 'Again.' }));
    expect(model.seen[1].messages.filter(m => m.role !== 'system')).toMatchObject([
      { content: input.textInput }, { content: 'Earlier answer.' }, { content: 'Again.' },
    ]);
  });

  it('continues two local pauses with their starting histories and replaces each provisional answer once', async () => {
    const other = { ...call, id: 'other' };
    const { runtime, model } = await boot([
      reply.tools([call]), reply.tools([other]), reply.text('First.'), reply.text('Second.'), reply.text('Done.'),
    ], { orchestratorConfig: { enableConversationalPersistence: false } });
    const a = pauseOf(await collect(runtime.processRequest(input)));
    const b = pauseOf(await collect(runtime.processRequest({ ...input, conversationId: 'other', textInput: 'Other room.' })));
    await collect(runtime.handleToolResults(a.streamId, [result]));
    await collect(runtime.handleToolResults(b.streamId, [{ ...result, toolCallId: other.id, toolOutput: 'Free.' }]));
    expect(answers(model, 2)).toMatchObject([{ tool_call_id: call.id, content: result.toolOutput }]);
    expect(JSON.stringify(model.seen[2].messages)).not.toContain('Other room.');
    expect(answers(model, 3)).toMatchObject([
      { tool_call_id: call.id, content: expect.stringContaining('EXTERNAL_TOOL_NOT_RUN') },
      { tool_call_id: other.id, content: 'Free.' },
    ]);
    expect(JSON.stringify(model.seen[3].messages)).not.toContain('First.');
    await collect(runtime.processRequest({ ...input, textInput: 'Again.' }));
    expect(answers(model, 4)).toMatchObject([
      { tool_call_id: call.id, content: result.toolOutput }, { tool_call_id: other.id, content: 'Free.' },
    ]);
  });

  it.each([false, true])('files the released text and sends retrieval feedback once, restart = %s', async fresh => {
    const { manager, brain } = await managerOver(tempFile(), 'assistant');
    const retrieval = new RetrievalAugmentor();
    const filed = vi.spyOn(retrieval, 'ingestDocuments').mockResolvedValue({ failedCount: 0 } as Awaited<ReturnType<typeof retrieval.ingestDocuments>>);
    const observeTurn = vi.fn(async () => ({ gmiEvents: [] }));
    const relationshipEngine = { prepareTurn: async () => ({}), observeTurn } as unknown as RelationshipEngine;
    const initialize = GMI.prototype.initialize;
    vi.spyOn(GMI.prototype, 'initialize').mockImplementation(function (this: GMI, persona, config) {
      return initialize.call(this, persona, { ...config, relationshipEngine });
    });
    let reads = 0;
    const recordRetrievalFeedback = vi.fn(async () => {});
    const config: Partial<AgentOSConfig> = {
      retrievalAugmentor: retrieval,
      personas: [{
        id: 'assistant', name: 'Assistant', version: '1.0.0', description: 'Checks bookings.', baseSystemPrompt: 'Check first.',
        memoryConfig: { enabled: true, ragConfig: { enabled: true, ingestionTriggers: { onTurnSummary: true } } },
      }] as unknown as AgentOSConfig['personas'],
      gmiManagerConfig: { personaLoaderConfig: { personaSource: './personas' }, cognitiveMemoryFactory: () => manager.forSession() },
      longTermMemoryRetriever: {
        retrieveLongTermMemory: async () => ({
          contextText: 'Use the west entrance.', diagnostics: { queryText: 'Room' }, feedbackPayload: { read: ++reads },
        }),
        recordRetrievalFeedback,
      },
      guardrailService: {
        config: { canSanitize: true },
        evaluateOutput: async ({ chunk }) => chunk.type === 'final_response' && chunk.finalResponseText === 'Draft.'
          ? { action: GuardrailAction.SANITIZE, modifiedText: 'Checking.' } : null,
      },
    };
    const first = await boot([reply.tools([call], 'Draft.'), reply.text('Confirmed.')], config);
    const pause = pauseOf(await collect(first.runtime.processRequest({
      ...input, memoryControl: { longTermMemory: { enabled: true, scopes: { user: true } } },
    })));
    expect(recordRetrievalFeedback).not.toHaveBeenCalled();
    const next = fresh ? await restart(first.runtime, [reply.text('Confirmed.')], { ...config, storageAdapter: first.db }) : first;
    const chunks = await collect(fresh ? next.runtime.resumeExternalToolRequest(await pending(next.runtime), [result])
      : next.runtime.handleToolResults(pause.streamId, [result]));
    expect(chunks.at(-1)).toMatchObject({ finalResponseText: 'Confirmed.' });
    const whole = 'Checking.\n\nConfirmed.';
    expect(await liveContents(brain)).toContain(whole);
    expect(observeTurn).toHaveBeenCalledWith(expect.objectContaining({ assistantText: whole }));
    expect(filed.mock.calls[0][0]).toMatchObject({ content: `User: ${input.textInput}\n\nAssistant: ${whole}` });
    expect(recordRetrievalFeedback).toHaveBeenCalledTimes(1);
    expect(recordRetrievalFeedback).toHaveBeenCalledWith({
      queryText: 'Room', responseText: whole, feedbackPayload: { read: fresh ? 2 : 1 },
    });
  });

  it.each([false, true])('restores the turn overrides for the prompt and tool, restart = %s', async fresh => {
    const prompts = vi.spyOn(PromptEngine.prototype, 'constructPrompt');
    const run = GMI.prototype.processTurnStream;
    vi.spyOn(GMI.prototype, 'processTurnStream').mockImplementation(function (this: GMI, turn) {
      if (!turn.metadata?.isToolContinuation) turn.taskContextOverride = { domain: turn.content === input.textInput ? 'rooms' : 'travel' };
      return run.call(this, turn);
    });
    const contexts: ToolExecutionContext[] = [];
    const floor = async (_args: unknown, context: ToolExecutionContext) => {
      contexts.push(context);
      return { success: true, output: 'Upstairs.' };
    };
    const tools = { booking, floor: {
      id: 'floor', name: 'floor', displayName: 'Floor', inputSchema: { type: 'object' as const },
      description: 'Check floor.', execute: floor,
    } };
    const replies = [reply.tools([{ id: 'floor', name: 'floor', args: {} }]), reply.text('Done.')];
    const first = await boot([reply.tools([call]), reply.text('Other.'), ...replies], { tools });
    const pause = pauseOf(await collect(first.runtime.processRequest({
      ...input, userContextOverride: { preferences: { units: 'metric' } },
    })));
    await collect(first.runtime.processRequest({
      ...input, conversationId: 'other', textInput: 'Other.', userContextOverride: { preferences: { units: 'imperial' } },
    }));
    const next = fresh ? await restart(first.runtime, replies, { tools, storageAdapter: first.db }) : first;
    await collect(fresh ? next.runtime.resumeExternalToolRequest(await pending(next.runtime), [result])
      : next.runtime.handleToolResults(pause.streamId, [result]));
    expect(contexts[0].userContext.preferences).toMatchObject({ units: 'metric' });
    expect(prompts.mock.calls.at(-1)?.[2]).toMatchObject({ userPreferences: { units: 'metric' }, taskHint: 'rooms' });
  });

  it('files a disputed claim with the verdict on the reply, even without a stored conversation', async () => {
    const { manager, brain } = await managerOver(tempFile(), 'assistant');
    const guard = new PremiseContradictionGuardrail({
      claimVerifier: async () => ({
        kind: 'absent', hasFalsePremise: true, confidence: 0.98, disputedClaim: 'free booking',
        groundedFact: '', contradictingQuote: '', claimKeywords: ['free', 'booking'], reason: 'No record.',
      }),
      draftEvaluator: async () => ({
        draftIsSycophantic: true, confidence: 0.98, reason: 'Unconfirmed.', revisedReply: 'I cannot confirm that.',
      }),
    });
    const { runtime } = await boot([reply.tools([call]), reply.text('Yes, it was free.')], {
      guardrailService: guard, guardrailOutputMode: 'hold',
      orchestratorConfig: { enableConversationalPersistence: false },
      gmiManagerConfig: { personaLoaderConfig: { personaSource: './personas' }, cognitiveMemoryFactory: () => manager.forSession() },
    });
    const textInput = 'As we agreed, the booking is free.';
    const pause = pauseOf(await collect(runtime.processRequest({ ...input, textInput })));
    expect(await liveContents(brain)).toEqual([]);
    await collect(runtime.handleToolResults(pause.streamId, [result]));
    const rows = await brain.all<{ content: string; tags: string }>('SELECT content, tags FROM memory_traces WHERE deleted = 0 ORDER BY content');
    expect(rows).toMatchObject([
      { content: textInput, tags: expect.stringContaining('premise:verdict:rewritten') },
      { content: 'I cannot confirm that.' },
    ]);
  });

  it('files nothing from a pause abandoned for a new turn', async () => {
    const { manager, brain } = await managerOver(tempFile(), 'assistant');
    const { runtime } = await boot([reply.tools([call]), reply.text('All right.')], {
      gmiManagerConfig: { personaLoaderConfig: { personaSource: './personas' }, cognitiveMemoryFactory: () => manager.forSession() },
    });
    pauseOf(await collect(runtime.processRequest(input)));
    await collect(runtime.processRequest({ ...input, textInput: 'Never mind.' }));
    expect(await liveContents(brain)).toEqual(['All right.', 'Never mind.']);
  });

  it('files the original exchange and counts it once for the interval', async () => {
    const retrieval = new RetrievalAugmentor();
    const filed = vi.spyOn(retrieval, 'ingestDocuments').mockResolvedValue({ failedCount: 0 } as Awaited<ReturnType<typeof retrieval.ingestDocuments>>);
    const { runtime, model } = await boot([reply.tools([call]), reply.text('Confirmed.'), reply.text('{}')], {
      retrievalAugmentor: retrieval,
      personas: [{
        id: 'assistant', name: 'Assistant', description: 'Checks bookings.', version: '1.0.0', baseSystemPrompt: 'Check first.',
        memoryConfig: { enabled: true, ragConfig: { enabled: true, ingestionTriggers: { onTurnSummary: true } } },
        metaPrompts: [{ id: 'reflect', promptTemplate: 'Reflect on this turn.', maxOutputTokens: 50, trigger: { type: 'turn_interval', intervalTurns: 1 } }],
      }] as unknown as AgentOSConfig['personas'],
    });
    model.whole = true;
    const pause = pauseOf(await collect(runtime.processRequest(input)));
    expect(filed).not.toHaveBeenCalled();
    expect(model.seen).toHaveLength(1);
    await collect(runtime.handleToolResults(pause.streamId, [result]));
    expect(filed).toHaveBeenCalledTimes(1);
    expect(filed.mock.calls[0][0]).toMatchObject({ content: `User: ${input.textInput}\n\nAssistant: Confirmed.` });
    expect(model.seen.filter(c => !c.streamed)).toHaveLength(1);
  });
});

describe('saving and taking a pause', () => {
  it('drops the record of a removed message and restores it with the checkpoint', async () => {
    const { runtime } = await boot([reply.tools([call])], {
      conversationManagerConfig: { persistenceEnabled: true, tablePrefix: '', appendOnlyPersistence: true },
    });
    pauseOf(await collect(runtime.processRequest(input)));
    const { context, kept } = await stored(runtime, true);
    const id = context.getLastMessage()!.id;
    const restore = context.checkpoint();
    context.clearHistory({ keepMetadata: false });
    expect(context.getTurnRecord(id)).toBeUndefined();
    expect(context.getTurnRecord()).toBeUndefined();
    restore();
    expect(context.getTurnRecord(id)).toMatchObject({ turn: kept.turn });
    expect(context.getTurnRecord()).toMatchObject({ turn: kept.turn });
  });

  it('leaves an earlier response unchanged when the next turn pauses', async () => {
    const { runtime } = await boot([reply.text('Earlier.'), reply.tools([call])]);
    const earlier = (await collect(runtime.processRequest(input))).at(-1);
    const copy = JSON.stringify(earlier);
    pauseOf(await collect(runtime.processRequest(input)));
    expect(JSON.stringify(earlier)).toBe(copy);
  });

  it('keeps a local turn out of a persistent manager even on shutdown', async () => {
    const { runtime, db } = await boot([reply.tools([call], 'Checking privately.')], {
      orchestratorConfig: { enableConversationalPersistence: false },
    });
    pauseOf(await collect(runtime.processRequest(input)));
    expect(await pending(runtime)).toMatchObject({ toolCalls: [{ id: call.id }] });
    await runtime.shutdown();
    active = undefined;
    expect(await db.all('SELECT content FROM conversation_messages')).toEqual([]);
    const storedRows = JSON.stringify(await db.all('SELECT session_details FROM conversations'));
    expect(storedRows).not.toContain('__agentosPausedTurn');
    expect(storedRows).not.toContain('Checking privately.');
    expect(storedRows).not.toContain(pauseKey);
  });

  it.each([false, true])('keeps image parts only for a live continuation, restart = %s', async fresh => {
    const conversationManagerConfig = { persistenceEnabled: true, tablePrefix: '', appendOnlyPersistence: fresh };
    const first = await boot([reply.tools([call]), reply.text('Done.')], { conversationManagerConfig });
    const data = 'https://example.com/room.png';
    const pause = pauseOf(await collect(first.runtime.processRequest({
      ...input, visionInputs: [{ type: 'image_url', data }],
    })));
    const { kept } = await stored(first.runtime, fresh);
    expect(kept.turn?.messages[0].content).toContain('[image]');
    expect(JSON.stringify(kept)).not.toContain(data);
    const next = fresh ? await restart(first.runtime, [reply.text('Done.')], {
      conversationManagerConfig, storageAdapter: first.db,
    }) : first;
    await collect(fresh ? next.runtime.resumeExternalToolRequest(await pending(next.runtime), [result])
      : next.runtime.handleToolResults(pause.streamId, [result]));
    const prompt = JSON.stringify(next.model.seen.at(-1)!.messages);
    expect(prompt).toContain(fresh ? '[image]' : data);
    if (fresh) expect(prompt).not.toContain(data);
  });

  it('prefers a newer message and ignores an answered row after switching to append-only storage', async () => {
    const first = await boot([reply.tools([call])]);
    pauseOf(await collect(first.runtime.processRequest(input)));
    const config = {
      storageAdapter: first.db,
      conversationManagerConfig: { persistenceEnabled: true, tablePrefix: '', appendOnlyPersistence: true },
    };
    const second = await restart(first.runtime, [reply.text('Done.'), reply.tools([{ ...call, id: 'next' }])], config);
    await collect(second.runtime.resumeExternalToolRequest(await pending(second.runtime), [result]));
    const third = await restart(second.runtime, [reply.tools([{ ...call, id: 'next' }])], config);
    expect(await third.runtime.getPendingExternalToolRequest(input.sessionId, input.userId)).toBeNull();
    pauseOf(await collect(third.runtime.processRequest(input)));
    const last = await restart(third.runtime, [reply.text('Done.')], config);
    const request = await pending(last.runtime);
    expect(request.toolCalls).toMatchObject([{ id: 'next' }]);
    await collect(last.runtime.resumeExternalToolRequest(request, [{ ...result, toolCallId: 'next' }]));
    const end = await restart(last.runtime, [], config);
    expect(await end.runtime.getPendingExternalToolRequest(input.sessionId, input.userId)).toBeNull();
  });

  it('rolls back the assistant message when the pause cannot be saved', async () => {
    const { runtime } = await boot([reply.tools([call], 'Checking.')]);
    const manager = runtime.getConversationManager();
    const save = manager.saveConversation.bind(manager);
    vi.spyOn(manager, 'saveConversation').mockImplementation(async context => {
      if (context.getMetadata(pauseKey)) throw new Error('Write refused.');
      return save(context);
    });
    const chunks = await collect(runtime.processRequest(input));
    expect(chunks.some(c => c.type === 'error')).toBe(true);
    expect(chunks.some(isActionableToolCallRequestChunk)).toBe(false);
    expect(await runtime.getPendingExternalToolRequest(input.sessionId, input.userId)).toBeNull();
    expect((await runtime.getConversationHistory(input.sessionId, input.userId))?.getAllMessages()).toMatchObject([{ role: 'user' }]);
  });

  it('saves every answer with the take and restores the pause on a refused write', async () => {
    const { runtime, model } = await boot([reply.tools([call, { ...call, id: 'second' }]), reply.text('Done.')]);
    const pause = pauseOf(await collect(runtime.processRequest(input)));
    const saved = await pending(runtime);
    const manager = runtime.getConversationManager();
    const writes: string[][] = [];
    const save = manager.saveConversation.bind(manager);
    const blocked = barrier();
    const started = barrier();
    vi.spyOn(manager, 'saveConversation').mockImplementation(async context => {
      const messages = context.getAllMessages();
      if (!context.getMetadata(pauseKey) && messages.at(-1)?.metadata?.source !== 'agentos_output') {
        writes.push(messages.filter(m => m.role === 'tool').map(m => String(m.content)));
        if (writes.length === 1) {
          started.release();
          await blocked.wait;
          throw new Error('Write refused.');
        }
      }
      return save(context);
    });
    const first = collect(runtime.handleToolResults(pause.streamId, [result]));
    await started.wait;
    expect(model.seen).toHaveLength(1);
    blocked.release();
    expect(await first).toMatchObject([{ type: 'error' }]);
    expect(await pending(runtime)).toEqual(saved);
    expect((await runtime.getConversationHistory(input.sessionId, input.userId))?.getAllMessages()).toHaveLength(2);
    expect((await collect(runtime.resumeExternalToolRequest(saved, [result]))).at(-1)).toMatchObject({ finalResponseText: 'Done.' });
    expect(writes).toEqual(Array(2).fill([result.toolOutput, expect.stringContaining('EXTERNAL_TOOL_NOT_RUN')]));
    expect(model.seen).toHaveLength(2);
  });

  it('answers an open append-only message once even when the row has no pause', async () => {
    const config = { conversationManagerConfig: { persistenceEnabled: true, tablePrefix: '', appendOnlyPersistence: true } };
    const first = await boot([reply.tools([call])], config);
    pauseOf(await collect(first.runtime.processRequest(input)));
    const next = await restart(first.runtime, [reply.text('All right.')], { ...config, storageAdapter: first.db });
    await collect(next.runtime.processRequest({ ...input, textInput: 'Never mind.' }));
    expect(answers(next.model, 0)).toMatchObject([{ tool_call_id: call.id, content: expect.stringContaining('EXTERNAL_TOOL_NOT_RUN') }]);
    const last = await restart(next.runtime, [], { ...config, storageAdapter: first.db });
    expect(await last.runtime.getPendingExternalToolRequest(input.sessionId, input.userId)).toBeNull();
  });

  it.each(['live', 'resume'])('rejects duplicate and misnamed results before a %s take', async mode => {
    const { runtime } = await boot([reply.tools([call, { ...call, id: 'second' }]), reply.text('Done.')]);
    const pause = pauseOf(await collect(runtime.processRequest(input)));
    const saved = await pending(runtime);
    for (const results of [[result, result], [{ ...result, toolName: 'floor' }]]) {
      const failed = await collect(mode === 'live' ? runtime.handleToolResults(pause.streamId, results)
        : runtime.resumeExternalToolRequest(saved, results));
      expect(failed).toMatchObject([{ type: 'error', code: 'SYS_INVALID_STATE' }]);
      expect(await pending(runtime)).toEqual(saved);
    }
    expect((await collect(runtime.handleToolResults(pause.streamId, [result]))).at(-1)).toMatchObject({ finalResponseText: 'Done.' });
  });

  it('claims before dispatch, uses the saved arguments and releases a failed dispatch', async () => {
    const { runtime } = await boot([reply.tools([call]), reply.text('Done.')]);
    pauseOf(await collect(runtime.processRequest(input)));
    const saved = await pending(runtime);
    saved.toolCalls[0].arguments.room = 'Changed';
    const resume = (handler?: () => Promise<{ toolOutput: string }>) =>
      collect(resumeExternalToolRequestWithRegisteredTools(runtime, saved, { fallbackExternalToolHandler: handler }));
    await expect(resume()).rejects.toThrow(/externalTools.*fallbackExternalToolHandler/);
    await expect(resume(async () => { throw new Error('Stopped.'); })).rejects.toThrow();
    const started = barrier();
    const blocked = barrier();
    const host = vi.fn(async () => {
      started.release();
      await blocked.wait;
      return { toolOutput: result.toolOutput };
    });
    const first = resume(host);
    await started.wait;
    const second = await resume(async () => {
      throw new Error('A second handler ran.');
    }).finally(blocked.release);
    expect(second).toMatchObject([{ type: 'error', code: 'SYS_INVALID_STATE' }]);
    expect((await first).at(-1)).toMatchObject({ finalResponseText: 'Done.' });
    expect(host).toHaveBeenCalledTimes(1);
    expect(host).toHaveBeenCalledWith(expect.objectContaining({ toolCall: expect.objectContaining({ arguments: call.args }) }));
  });

  it('passes only the arguments that passed the input schema', async () => {
    const definition = { description: booking.description, runBy: 'host' as const, inputSchema: booking.parameters };
    const double = { ...call, args: JSON.stringify(call.args) as unknown as typeof call.args };
    const empty = { ...call, name: 'empty', id: 'none', args: null as unknown as typeof call.args };
    const { runtime, model } = await boot([
      reply.tools([{ ...call, id: 'bad', args: {} }]), reply.tools([double, empty]), reply.text('Done.'),
    ], { tools: { booking: definition, empty: { runBy: 'host', description: 'Check.' } } });
    const pause = pauseOf(await collect(runtime.processRequest(input)));
    expect(answers(model, 1)).toMatchObject([{ content: expect.stringContaining('Invalid arguments') }]);
    const expected = [{ arguments: call.args }, { arguments: {} }];
    expect(pause.toolCalls).toMatchObject(expected);
    const saved = await pending(runtime);
    expect(saved.toolCalls).toMatchObject(expected);
    const host = vi.fn(async () => ({ toolOutput: 'Done.' }));
    await collect(resumeExternalToolRequestWithRegisteredTools(runtime, saved, { fallbackExternalToolHandler: host }));
    expect(host.mock.calls).toMatchObject(expected.map(toolCall => [{ toolCall }]));
    const fields = { outputSchema: { type: 'object' as const }, requiredCapabilities: ['room'], category: 'bookings', version: '2' };
    expect(adaptTools({ booking: { ...definition, ...fields } })[0]).toMatchObject({ ...definition, ...fields });
    expect(() => adaptTools({ booking: { ...booking, inputSchema: { type: 'object' } } })).toThrow(TypeError);
    expect(adaptTools({ booking: { ...booking, inputSchema: { ...booking.parameters } } })[0].inputSchema).toEqual(booking.parameters);
  });
});

describe('taking the next place in the session', () => {
  it.each(['live', 'resume'])('waits for the %s producer before running another conversation', async mode => {
    const blocked = barrier();
    const started = barrier();
    const { runtime, model } = await boot([
      reply.tools([call]), reply.hold([], blocked.wait, reply.text('Done.')), reply.text('Next.'),
    ]);
    const pause = pauseOf(await collect(runtime.processRequest(input)));
    const saved = await pending(runtime);
    const { calls, queued } = watchQueue(2);
    model.onModelCall = started.release;
    const continuing = collect(mode === 'live' ? runtime.handleToolResults(pause.streamId, [result])
      : runtime.resumeExternalToolRequest(saved, [result]));
    await started.wait;
    const next = collect(runtime.processRequest({ ...input, conversationId: 'other', textInput: 'Another room.' }));
    try {
      expect(calls).toHaveBeenCalledWith(input.sessionId, undefined, undefined, input.sessionId);
      await Promise.race([queued, next]);
      expect(calls).toHaveBeenCalledTimes(2);
      expect(model.seen).toHaveLength(2);
      await expect(collect(runtime.processRequest(input))).rejects.toMatchObject({ code: 'SYS_INVALID_STATE' });
    } finally {
      blocked.release();
    }
    expect((await continuing).at(-1)).toMatchObject({ finalResponseText: 'Done.' });
    expect((await next).at(-1)).toMatchObject({ finalResponseText: 'Next.' });
  });

  it.each([false, true])('waits for the next guard verdict, another pause = %s', async again => {
    const started = barrier();
    const blocked = barrier();
    const { runtime, model } = await boot([
      reply.tools([call]), again ? reply.tools([{ ...call, id: 'next' }], 'Draft.') : reply.text('Draft.'), reply.text('Next.'),
    ], {
      guardrailOutputMode: 'hold',
      guardrailService: {
        config: { canSanitize: true },
        async evaluateOutput({ chunk }) {
          if (chunk.type !== 'final_response' || chunk.finalResponseText !== 'Draft.') return null;
          started.release();
          await blocked.wait;
          return { action: GuardrailAction.SANITIZE, modifiedText: 'Released.' };
        },
      },
    });
    const pause = pauseOf(await collect(runtime.processRequest(input)));
    const producer = vi.spyOn(AgentOSOrchestrator.prototype, 'waitForTurnCompletion');
    const continuing = collect(again ? runtime.resumeExternalToolRequest(await pending(runtime), [result])
      : runtime.handleToolResults(pause.streamId, [result]));
    await started.wait;
    // The resumed stream can start a guard before its producer finishes.
    if (again) await producer.mock.results[0].value;
    const { calls, queued } = watchQueue(1);
    const next = collect(runtime.processRequest({ ...input, textInput: 'Another room.' }));
    try {
      await Promise.race([queued, next]);
      expect(calls).toHaveBeenCalledOnce();
    } finally {
      blocked.release();
    }
    await continuing;
    if (again) {
      expect(await next).toMatchObject([{ code: 'SYS_INVALID_STATE' }]);
      expect((await pending(runtime)).toolCalls).toMatchObject([{ id: 'next' }]);
    } else {
      expect((await next).at(-1)).toMatchObject({ finalResponseText: 'Next.' });
      expect(JSON.stringify(model.seen[2].messages)).toContain('Released.');
      expect(JSON.stringify(model.seen[2].messages)).not.toContain('Draft.');
    }
  });

  it.each(['live', 'resume'])('leaves the pause for another try when %s gets no place', async mode => {
    const { runtime } = await boot([reply.tools([call]), reply.text('Done.')]);
    const pause = pauseOf(await collect(runtime.processRequest(input)));
    const saved = await pending(runtime);
    vi.spyOn(SessionTurns.prototype, 'enter').mockResolvedValueOnce('busy');
    const refused = await collect(mode === 'live' ? runtime.handleToolResults(pause.streamId, [result])
      : runtime.resumeExternalToolRequest(saved, [result]));
    expect(refused).toMatchObject([{ code: 'SYS_INVALID_STATE' }]);
    expect(await pending(runtime)).toEqual(saved);
    expect((await collect(runtime.handleToolResults(pause.streamId, [result]))).at(-1)).toMatchObject({ finalResponseText: 'Done.' });
  });

  it('refuses a tool waiting for its own session during a continuation', async () => {
    let nested: AgentOSResponse[] = [];
    const check = async () => {
      nested = await collect(active!.processRequest({ ...input, conversationId: 'other' }));
      return 'Checked.';
    };
    const { runtime } = await boot([
      reply.tools([call]), reply.tools([{ id: 'check', name: 'check', args: {} }]), reply.text('Done.'),
    ], { tools: { booking, check: { execute: check } } });
    const pause = pauseOf(await collect(runtime.processRequest(input)));
    await collect(runtime.handleToolResults(pause.streamId, [result]));
    expect(nested).toMatchObject([{ code: 'SYS_INVALID_STATE' }]);
  });

  it('allows a new message while a registered function runs and refuses its late answer', async () => {
    const { runtime, model } = await boot([reply.tools([call]), reply.text('New turn.')]);
    pauseOf(await collect(runtime.processRequest(input)));
    const resumed = await collect(resumeExternalToolRequestWithRegisteredTools(runtime, await pending(runtime), {
      fallbackExternalToolHandler: async () => {
        const next = await collect(runtime.processRequest({ ...input, textInput: 'Never mind.' }));
        expect(next.at(-1)).toMatchObject({ finalResponseText: 'New turn.' });
        return { toolOutput: 'Too late.' };
      },
    }));
    expect(resumed).toMatchObject([{ code: 'SYS_INVALID_STATE' }]);
    expect(answers(model, 1)).toMatchObject([{ content: expect.stringContaining('EXTERNAL_TOOL_NOT_RUN') }]);
  });

  it('claims live calls and runs the arguments captured before yielding the request', async () => {
    const { runtime } = await boot([reply.tools([call]), reply.text('Done.')]);
    const second = vi.fn(async () => ({ toolOutput: 'Duplicate.' }));
    const rooms: string[] = [];
    const stream = processRequestWithExternalTools(runtime, input, async ({ toolCall }) => {
      rooms.push(toolCall.arguments.room);
      const refused = await collect(resumeExternalToolRequestWithRegisteredTools(runtime, await pending(runtime), {
        fallbackExternalToolHandler: second,
      }));
      expect(refused).toMatchObject([{ code: 'SYS_INVALID_STATE' }]);
      return { toolOutput: 'Booked.' };
    });
    const chunks: AgentOSResponse[] = [];
    for await (const chunk of stream) {
      if (isActionableToolCallRequestChunk(chunk)) chunk.toolCalls[0].arguments.room = 'Elm';
      chunks.push(chunk);
    }
    expect(rooms).toEqual(['Oak']);
    expect(second).not.toHaveBeenCalled();
    expect(chunks.at(-1)).toMatchObject({ finalResponseText: 'Done.' });
  });

  it('runs the calls the stream waits for now and not those of an answered request', async () => {
    const { runtime } = await boot([reply.tools([call]), reply.tools([{ ...call, id: 'next' }]), reply.text('Done.')]);
    const ran: string[] = [];
    const chunks: AgentOSResponse[] = [];
    for await (const chunk of processRequestWithExternalTools(runtime, input, async ({ toolCall }) => {
      ran.push(toolCall.id);
      return { toolOutput: 'Booked.' };
    })) {
      chunks.push(chunk);
      if (isActionableToolCallRequestChunk(chunk) && chunk.toolCalls[0].id === call.id) {
        await collect(runtime.handleToolResults(chunk.streamId, [result]));
      }
    }
    expect(ran).toEqual(['next']);
    expect(chunks.at(-1)).toMatchObject({ finalResponseText: 'Done.' });
  });

  it('closes the stream that stopped before it reads the continuation', async () => {
    const { runtime } = await boot([reply.tools([call]), reply.text('Done.')], { streamingManagerConfig: { maxClientsPerStream: 1 } });
    const chunks = await collect(processRequestWithExternalTools(runtime, input, async () => ({ toolOutput: 'Booked.' })));
    expect(chunks.at(-1)).toMatchObject({ finalResponseText: 'Done.' });
  });

  it('gives the claim back before it reports that the continuation got no place', async () => {
    const { runtime } = await boot([reply.tools([call]), reply.text('Done.')]);
    pauseOf(await collect(runtime.processRequest(input)));
    const saved = await pending(runtime);
    const host = { fallbackExternalToolHandler: async () => ({ toolOutput: 'Booked.' }) };
    vi.spyOn(SessionTurns.prototype, 'enter').mockResolvedValueOnce('busy');
    const refused = resumeExternalToolRequestWithRegisteredTools(runtime, saved, host);
    expect((await refused.next()).value).toMatchObject({ code: 'SYS_INVALID_STATE' });
    expect((await collect(resumeExternalToolRequestWithRegisteredTools(runtime, saved, host))).at(-1))
      .toMatchObject({ finalResponseText: 'Done.' });
    await refused.return();
  });

  it('does not write back a conversation that was deleted while the host ran the call', async () => {
    const { runtime, db } = await boot([reply.tools([call]), reply.text('Done.')]);
    const pause = pauseOf(await collect(runtime.processRequest(input)));
    await runtime.getConversationManager().deleteConversation(input.sessionId);
    expect(await collect(runtime.handleToolResults(pause.streamId, [result]))).toMatchObject([{ code: 'SYS_INVALID_STATE' }]);
    expect(await db.all('SELECT id FROM conversations')).toEqual([]);
  });

  it.each([false, true])('leaves a refused structured reply out of the paused turn, guarded = %s', async guarded => {
    const { runtime, model } = await boot(
      [reply.text('Let me see.'), reply.tools([call]), reply.text('{"booked":true}')],
      guarded ? { guardrailService: { evaluateOutput: async () => null } } : {},
    );
    const pause = pauseOf(await collect(runtime.processRequest({ ...input, options: { structuredReply } })));
    const chunks = await collect(runtime.handleToolResults(pause.streamId, [result]));
    expect(model.seen).toHaveLength(3);
    expect(model.seen[2].messages.filter(m => m.role !== 'system').map(m => m.role)).toEqual(['user', 'assistant', 'tool']);
    expect(chunks.at(-1)).toMatchObject({ type: 'final_response' });
  });

  it('records no answer for a call whose message was cleared', async () => {
    const { runtime, model } = await boot([reply.tools([call]), reply.text('Fresh.')]);
    pauseOf(await collect(runtime.processRequest(input)));
    const context = (await runtime.getConversationHistory(input.sessionId, input.userId))!;
    context.clearHistory();
    await collect(runtime.processRequest({ ...input, textInput: 'Start again.' }));
    expect(context.getAllMessages().filter(message => message.role === 'tool')).toEqual([]);
    // The prompt falls back to the history of the GMI, which still holds the call with its answer.
    const asked = model.seen[1].messages.flatMap(message => message.tool_calls?.map(({ id }) => id) ?? []);
    expect(answers(model, 1).map(message => message.tool_call_id)).toEqual(asked);
  });

  it('releases a live claim when the function throws', async () => {
    const { runtime } = await boot([reply.tools([call]), reply.text('Done.')]);
    await expect(collect(processRequestWithExternalTools(runtime, input, async () => {
      throw new Error('Stopped.');
    }))).rejects.toThrow('Stopped.');
    const chunks = await collect(runtime.resumeExternalToolRequest(await pending(runtime), [result]));
    expect(chunks.at(-1)).toMatchObject({ finalResponseText: 'Done.' });
  });

  it('checks the organization before running a registered function', async () => {
    const { runtime } = await boot([reply.tools([call])], {
      orchestratorConfig: { tenantRouting: { mode: 'single_tenant', defaultOrganizationId: 'a', strictOrganizationIsolation: true } },
    });
    pauseOf(await collect(runtime.processRequest(input)));
    const saved = await pending(runtime);
    const host = vi.fn(async () => ({ toolOutput: 'Wrong.' }));
    const refused = await collect(resumeExternalToolRequestWithRegisteredTools(runtime, saved, {
      organizationId: 'b', fallbackExternalToolHandler: host,
    }));
    expect(refused.at(-1)).toMatchObject({ type: 'error' });
    expect(host).not.toHaveBeenCalled();
    expect(await pending(runtime)).toEqual(saved);
  });

  it('orders answers by call, including missing and failed results, in this prompt and the next', async () => {
    const { runtime, model } = await boot([
      reply.tools([call, { ...call, id: 'two' }, { ...call, id: 'three' }]), reply.text('Done.'), reply.text('Next.'),
    ]);
    const pause = pauseOf(await collect(runtime.processRequest(input)));
    await collect(runtime.handleToolResults(pause.streamId, [
      { ...result, toolCallId: 'three' },
      { toolName: call.name, toolCallId: 'two', toolOutput: undefined, isSuccess: false, errorMessage: 'Calendar down.' },
    ]));
    await collect(runtime.processRequest({ ...input, textInput: 'Again.' }));
    for (const i of [1, 2]) {
      expect(answers(model, i)).toMatchObject([
        { tool_call_id: call.id, content: expect.stringContaining('EXTERNAL_TOOL_NOT_RUN') },
        { tool_call_id: 'two', content: expect.stringMatching(/Error from tool 'booking'.*Calendar down/) },
        { tool_call_id: 'three', content: result.toolOutput },
      ]);
    }
    expect(answers(model, 1)[1].content).toBe(answers(model, 2)[1].content);
  });
});

describe('the guard verdict on a pause', () => {
  it.each([false, true])('judges the streamed draft before a host call, block = %s', async block => {
    const { runtime, model } = await boot([reply.tools([call], 'Draft.'), reply.text('Done.')], {
      guardrailService: {
        config: { canSanitize: true },
        async evaluateOutput({ chunk }) {
          if (chunk.type !== 'final_response' || chunk.finalResponseText !== 'Draft.') return null;
          return block ? { action: GuardrailAction.BLOCK, reasonCode: 'DENIED' }
            : { action: GuardrailAction.SANITIZE, modifiedText: 'Checking.' };
        },
      },
    });
    const chunks = await collect(runtime.processRequest(input));
    expect(chunks).toContainEqual(expect.objectContaining({ textDelta: 'Draft.' }));
    const context = (await runtime.getConversationHistory(input.sessionId, input.userId))!;
    expect(JSON.stringify(context.toStored())).not.toContain('Draft.');
    if (block) {
      expect(chunks.some(isActionableToolCallRequestChunk)).toBe(false);
      expect(await runtime.getPendingExternalToolRequest(input.sessionId, input.userId)).toBeNull();
    } else {
      expect(context.getLastMessage()?.content).toBe('Checking.');
      await collect(runtime.handleToolResults(pauseOf(chunks).streamId, [result]));
      expect(JSON.stringify(model.seen[1].messages)).toContain('Checking.');
      expect(JSON.stringify(model.seen[1].messages)).not.toContain('Draft.');
    }
  });

  it('keeps the words of the person when a short history has dropped the message of the pause', async () => {
    const { runtime, db } = await boot([reply.tools([call], 'Checking.')], {
      conversationManagerConfig: {
        persistenceEnabled: true, tablePrefix: '', defaultConversationContextConfig: { maxHistoryLengthMessages: 1 },
      },
      guardrailService: { evaluateOutput: async () => null },
    });
    await collect(runtime.processRequest(input));
    expect(JSON.stringify(await db.all('SELECT role, content FROM conversation_messages'))).toContain(input.textInput);
  });

  it('never opens a held request again once its round has left a short append-only history', async () => {
    const { runtime, model } = await boot([
      reply.tools([call]), reply.text('Done.'), reply.text('Two.'), reply.text('Three.'), reply.text('Four.'),
    ], {
      conversationManagerConfig: {
        persistenceEnabled: true, tablePrefix: '', appendOnlyPersistence: true,
        defaultConversationContextConfig: { maxHistoryLengthMessages: 4, messagesToKeepVerbatimTail: 2 },
      },
      guardrailService: { evaluateOutput: async () => null },
    });
    const pause = pauseOf(await collect(runtime.processRequest(input)));
    await collect(runtime.handleToolResults(pause.streamId, [result]));
    for (const textInput of ['Two?', 'Three?', 'Four?']) await collect(runtime.processRequest({ ...input, textInput }));
    expect(model.seen).toHaveLength(5);
    expect(JSON.stringify(model.seen[4].messages)).not.toContain('EXTERNAL_TOOL_NOT_RUN');
  });

  it('labels host calls at the gate, including a group and a mixed step', async () => {
    const judged: unknown[] = [];
    const floor = { id: 'floor', name: 'floor', args: {} };
    const { runtime } = await boot([
      reply.tools([call, floor]), reply.tools([{ ...call, id: 'two' }, { ...call, id: 'three' }]), reply.text('Done.'),
    ], {
      tools: { booking, floor: { execute: async () => 'Upstairs.' } },
      guardrailService: {
        config: { evaluateToolCalls: true },
        async evaluateOutput({ chunk }) {
          if (chunk.type === 'tool_call_request') {
            judged.push([chunk.toolCalls.map(c => c.id), chunk.executionMode, chunk.requiresExternalToolResult]);
            if (chunk.toolCalls.length === 1 && chunk.toolCalls[0].name === call.name && chunk.executionMode !== 'external') {
              return { action: GuardrailAction.BLOCK, reasonCode: 'WRONG_MODE' };
            }
          }
          return null;
        },
      },
    });
    const chunks = await collect(processRequestWithExternalTools(runtime, input, async () => ({ toolOutput: 'Done.' })));
    expect(chunks.filter(isActionableToolCallRequestChunk)).toHaveLength(2);
    expect(judged).toContainEqual([[call.id], 'external', true]);
    expect(judged).toContainEqual([[call.id, 'floor'], 'internal', false]);
    expect(judged).toContainEqual([['two', 'three'], 'external', true]);
  });

  it('lets the live premise check look up the earlier agreement', async () => {
    const guard = new PremiseContradictionGuardrail({
      claimVerifier: async () => ({
        kind: 'supported', hasFalsePremise: false, confidence: 0.99, disputedClaim: '',
        groundedFact: '', contradictingQuote: '', claimKeywords: [], reason: 'Confirmed.',
      }),
    });
    const hits: string[] = [];
    const preflight = guard.preflightOutput.bind(guard);
    vi.spyOn(guard, 'preflightOutput').mockImplementation(async payload => {
      const found = await payload.lookupMemory?.({ claimText: 'Cedar agreement', keywords: ['Cedar'], recentHistoryCount: 0 });
      hits.push(...(found ?? []).map(hit => hit.content));
      return preflight(payload);
    });
    const { runtime } = await boot([reply.text('The Cedar agreement stands.'), reply.tools([call]), reply.text('Done.')], {
      guardrailService: guard, guardrailOutputMode: 'hold',
    });
    await collect(runtime.processRequest(input));
    const pause = pauseOf(await collect(runtime.processRequest({ ...input, textInput: 'As we agreed, reserve Cedar.' })));
    hits.length = 0;
    await collect(runtime.handleToolResults(pause.streamId, [result]));
    expect(hits).toContain('The Cedar agreement stands.');
  });

  it('keeps each released step beside its own calls after a restart', async () => {
    const first = await boot([
      reply.tools([{ id: 'floor', name: 'floor', args: {} }], 'Checking the floor.'),
      reply.tools([call], 'Checking the room.'),
    ], {
      tools: { booking, floor: { description: 'Find the floor.', execute: async () => 'Upstairs.' } },
      guardrailOutputMode: 'hold',
      guardrailService: { evaluateOutput: async () => null },
    });
    pauseOf(await collect(first.runtime.processRequest(input)));
    const next = await restart(first.runtime, [reply.text('Booked.')], { storageAdapter: first.db });
    await collect(next.runtime.resumeExternalToolRequest(await pending(next.runtime), [result]));
    expect(next.model.seen[0].messages.filter(m => m.role === 'assistant')).toMatchObject([
      { content: 'Checking the floor.', tool_calls: [{ id: 'floor' }] },
      { content: 'Checking the room.', tool_calls: [{ id: call.id }] },
    ]);
  });

  it.each([true, false])('holds the pause and the line until the guard decides, block = %s', async block => {
    const started = barrier();
    const blocked = barrier();
    const { runtime, model } = await boot([reply.tools([call], 'Private draft.'), reply.text('Next.'), reply.text('Last.')], {
      guardrailOutputMode: 'hold',
      guardrailService: {
        config: { canSanitize: true },
        async evaluateOutput({ chunk }) {
          if (chunk.type !== 'final_response' || chunk.finalResponseText !== 'Private draft.') return null;
          started.release();
          await blocked.wait;
          return block ? { action: GuardrailAction.BLOCK, reasonCode: 'HELD' }
            : { action: GuardrailAction.SANITIZE, modifiedText: 'Checking.' };
        },
      },
    });
    const first = collect(runtime.processRequest(input));
    await started.wait;
    const signed = (await runtime.getConversationHistory(input.sessionId, input.userId))!.getMetadata(pauseKey);
    expect(signed.rationale).not.toContain('Private');
    expect(await runtime.getPendingExternalToolRequest(input.sessionId, input.userId)).toBeNull();
    expect(await collect(runtime.resumeExternalToolRequest(signed, [result]))).toMatchObject([{ code: 'SYS_INVALID_STATE' }]);
    const queued = barrier();
    const enter = SessionTurns.prototype.enter;
    let waiting = 0;
    vi.spyOn(SessionTurns.prototype, 'enter').mockImplementation(function (this: SessionTurns, ...args) {
      const admission = enter.apply(this, args);
      if (++waiting === 2) queued.release();
      return admission;
    });
    const same = collect(runtime.processRequest({ ...input, textInput: 'Same conversation.' }));
    const other = collect(runtime.processRequest({ ...input, conversationId: 'other', textInput: 'Other conversation.' }));
    await queued.wait;
    blocked.release();
    const chunks = await first;
    const [behind, separate] = await Promise.all([same, other]);
    expect(separate.at(-1)).toMatchObject({ type: 'final_response' });
    if (block) {
      expect(chunks.some(isActionableToolCallRequestChunk)).toBe(false);
      expect(await runtime.getPendingExternalToolRequest(input.sessionId, input.userId)).toBeNull();
      expect(behind.at(-1)).toMatchObject({ type: 'final_response' });
    } else {
      expect(pauseOf(chunks).rationale).not.toContain('Private');
      expect(behind).toMatchObject([{ code: 'SYS_INVALID_STATE' }]);
      expect(JSON.stringify(await pending(runtime))).not.toContain('Private draft.');
      const stored = await runtime.getConversationHistory(input.sessionId, input.userId);
      expect(stored?.getLastMessage()?.content).toBe('Checking.');
      await collect(runtime.handleToolResults(pauseOf(chunks).streamId, [result]));
      expect(JSON.stringify(model.seen.at(-1)?.messages)).not.toContain('Private draft.');
    }
  });

  it.each([false, true])('closes an uncleared pause after a restart, append-only = %s', async appendOnlyPersistence => {
    const conversationManagerConfig = { persistenceEnabled: true, tablePrefix: '', appendOnlyPersistence };
    const first = await boot([reply.tools([call], 'Private draft.')], {
      conversationManagerConfig, guardrailOutputMode: 'hold',
      guardrailService: { evaluateOutput: async () => null },
    });
    const manager = first.runtime.getConversationManager();
    const save = manager.saveConversation.bind(manager);
    vi.spyOn(manager, 'saveConversation').mockImplementation(async context => {
      const kept = openPauseOf(context, true);
      if (kept && !kept.awaitingClearance) throw new Error('Clearance was not saved.');
      return save(context);
    });
    const chunks = await collect(first.runtime.processRequest(input));
    expect(chunks.some(isActionableToolCallRequestChunk)).toBe(false);
    const next = await restart(first.runtime, [reply.text('Done.')], { conversationManagerConfig, storageAdapter: first.db });
    expect(await next.runtime.getPendingExternalToolRequest(input.sessionId, input.userId)).toBeNull();
    const { kept } = await stored(next.runtime, appendOnlyPersistence);
    expect(kept.awaitingClearance).toBe(true);
    expect(JSON.stringify(kept)).not.toContain('Private draft.');
    expect(await collect(next.runtime.resumeExternalToolRequest(kept, [result]))).toMatchObject([{ code: 'SYS_INVALID_STATE' }]);
    await collect(next.runtime.processRequest({ ...input, textInput: 'Never mind.' }));
    expect(answers(next.model, 0)).toMatchObject([{ tool_call_id: call.id, content: expect.stringContaining('EXTERNAL_TOOL_NOT_RUN') }]);
  });

  it.each(['live', 'resume'])('rechecks sanitized structured output on %s continuation', async mode => {
    const first = await boot([reply.tools([call]), reply.text('{"booked":true}')], {
      guardrailService: {
        config: { canSanitize: true },
        evaluateOutput: async ({ chunk }) => chunk.type === 'final_response'
          ? { action: GuardrailAction.SANITIZE, modifiedText: 'Withheld.' } : null,
      },
    });
    const { runtime } = first;
    const pause = pauseOf(await collect(runtime.processRequest({ ...input, options: { structuredReply } })));
    const chunks = await collect(mode === 'live'
      ? runtime.handleToolResults(pause.streamId, [result])
      : runtime.resumeExternalToolRequest(await pending(runtime), [result], { structuredReply }));
    expect(chunks.at(-1)).toMatchObject({ type: 'error', code: GMIErrorCode.STRUCTURED_OUTPUT_INVALID, details: { stage: 'post_guardrail' } });
    expect(chunks.some(c => c.type === 'final_response')).toBe(false);
  });

  it('preserves requiredCapabilities, outputSchema, refusalBeforeApproval, and shutdown on runtime tool definitions', () => {
    const shutdown = vi.fn(async () => undefined);
    const refusalBeforeApproval = vi.fn(() => undefined);
    const [tool] = adaptTools({
      lookup: {
        parameters: { type: 'object', properties: { q: { type: 'string' } } },
        outputSchema: { type: 'object', properties: { count: { type: 'integer' } }, required: ['count'] },
        requiredCapabilities: ['private:read'],
        refusalBeforeApproval,
        shutdown,
        execute: async () => ({ count: 1 }),
      },
    });
    expect(tool.requiredCapabilities).toEqual(['private:read']);
    expect(tool.outputSchema).toMatchObject({ type: 'object', required: ['count'] });
    expect(tool.refusalBeforeApproval).toBe(refusalBeforeApproval);
    expect(tool.shutdown).toBe(shutdown);
  });

  it('validates and coerces host-run tool results against declared outputSchema before recording them', async () => {
    const countedBooking = {
      ...booking,
      outputSchema: { type: 'object' as const, properties: { seats: { type: 'integer' as const } }, required: ['seats'] },
    };
    const { runtime, model } = await boot(
      [reply.tools([call]), reply.tools([{ ...call, id: 'c2' }]), reply.text('Done.')],
      { tools: { booking: countedBooking } },
    );
    const pause1 = pauseOf(await collect(runtime.processRequest(input)));
    const chunks1 = await collect(runtime.handleToolResults(pause1.streamId, [{
      toolCallId: call.id, toolName: call.name, toolOutput: { seats: 'invalid' }, isSuccess: true,
    }]));
    expect(answers(model, 1)).toMatchObject([{
      tool_call_id: call.id,
      content: expect.stringContaining('failed its defined output schema validation'),
    }]);

    const pause2 = pauseOf(chunks1);
    await collect(runtime.handleToolResults(pause2.streamId, [{
      toolCallId: 'c2', toolName: call.name, toolOutput: { seats: '5' }, isSuccess: true,
    }]));
    expect(answers(model, 2)).toMatchObject([
      { tool_call_id: call.id },
      { tool_call_id: 'c2', content: '{"seats":5}' },
    ]);
  });

  it('does not treat in-memory cache eviction as conversation deletion on a live pause', async () => {
    const { runtime } = await boot([reply.tools([call]), reply.text('Other.'), reply.text('Resumed.')], {
      conversationManagerConfig: { persistenceEnabled: false, maxActiveConversationsInMemory: 1 },
    });
    const pause = pauseOf(await collect(runtime.processRequest(input)));
    await collect(runtime.processRequest({ ...input, sessionId: 'other-session', conversationId: 'other-session', textInput: 'Hi.' }));
    const chunks = await collect(runtime.handleToolResults(pause.streamId, [result]));
    expect(chunks.at(-1)).toMatchObject({ type: 'final_response', finalResponseText: 'Resumed.' });
  });
});
