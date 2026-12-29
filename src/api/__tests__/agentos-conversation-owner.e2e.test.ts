/**
 * @file agentos-conversation-owner.e2e.test.ts
 * A conversation and a session belong to the user who started them. On a runtime from AgentOS.create(), a turn from
 * another user that names their ids ends in one PERMISSION_DENIED error chunk with no provider call, the owner keeps
 * the history, and the same holds after a restart and for a second runtime on the database. No guard reads the conversation of a
 * refused request, and a request whose owner cannot be read is refused too. A conversation held under a placeholder id
 * is open to the first named user, and `allowSharedConversations` lets several people hold one. Only the OpenAI
 * provider class is stubbed; it records the messages each request carries.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveStorageAdapter, type StorageAdapter } from '@framers/sql-storage-adapter';

const { requests, model } = vi.hoisted(() => ({
  requests: [] as string[],
  /** Set, the next streamed call waits for it. */
  model: { hold: undefined as Promise<void> | undefined },
}));
vi.mock('../../core/llm/providers/implementations/OpenAIProvider', () => {
  const base = { id: 'stub', object: 'chat.completion.chunk', created: 0 };
  class OpenAIProvider {
    readonly providerId = 'openai';
    isInitialized = false;
    async initialize() { this.isInitialized = true; }
    async generateCompletion(_modelId: string, messages: unknown) {
      requests.push(JSON.stringify(messages));
      return { choices: [{ message: { role: 'assistant', content: 'ok' }, finishReason: 'stop' }], responseText: 'ok' };
    }
    async *generateCompletionStream(modelId: string, messages: unknown) {
      requests.push(JSON.stringify(messages));
      const hold = model.hold;
      model.hold = undefined;
      await hold;
      yield { ...base, modelId, choices: [], responseTextDelta: 'Noted.' };
      yield { ...base, modelId, isFinal: true, choices: [{ index: 0, message: { role: 'assistant', content: 'Noted.' }, finishReason: 'stop' }] };
    }
    async generateEmbeddings() { return { embeddings: [] }; }
    async listAvailableModels() { return []; }
    async getModelInfo() { return undefined; }
    async checkHealth() { return { isHealthy: true }; }
    async shutdown() {}
  }
  return { OpenAIProvider };
});

import { AgentOS } from '../AgentOS';
import { AgentOSResponseChunkType, type AgentOSErrorChunk, type AgentOSResponse } from '../types/AgentOSResponse';
import { createAgentOSConfig } from '../../core/config/AgentOSConfig';
import { GMIErrorCode } from '../../core/utils/errors';
import { GuardrailAction, type IGuardrailService } from '../../safety/guardrails/IGuardrailService';
import type { IPersonaDefinition } from '../../cognition/substrate/personas/IPersonaDefinition';

const persona: IPersonaDefinition = {
  id: 'clerk', name: 'Clerk', description: 'Keeps notes.', version: '1.0.0', baseSystemPrompt: 'You are terse.',
  defaultProviderId: 'openai', defaultModelId: 'gpt-4o-mini',
};
const other: IPersonaDefinition = { ...persona, id: 'porter', name: 'Porter' };
const SECRET = 'PELICAN';

let dir: string;
const running: AgentOS[] = [];
beforeEach(() => {
  requests.length = 0;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-owner-'));
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(async () => {
  while (running.length) await running.pop()!.shutdown().catch(() => undefined);
  fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const openStore = () => resolveStorageAdapter({ filePath: path.join(dir, 'one.sqlite'), priority: ['better-sqlite3', 'sqljs'], quiet: true });

async function boot(options: { shared?: boolean; stored?: boolean; adapter?: StorageAdapter; appendOnly?: boolean; guard?: IGuardrailService; defaultUser?: string } = {}): Promise<AgentOS> {
  const base = await createAgentOSConfig();
  const storageAdapter = options.adapter ?? (options.stored ? await openStore() : undefined);
  const runtime = await AgentOS.create({
    modelProviderManagerConfig: { providers: [{ providerId: 'openai', enabled: true, isDefault: true, config: { apiKey: 'test' } }] },
    turnPlanning: { enabled: false },
    personas: [persona, other],
    conversationManagerConfig: { ...base.conversationManagerConfig, persistenceEnabled: Boolean(storageAdapter), ...(options.shared ? { allowSharedConversations: true } : {}), ...(options.appendOnly ? { appendOnlyPersistence: true } : {}), ...(options.defaultUser ? { defaultConversationContextConfig: { userId: options.defaultUser } } : {}) },
    orchestratorConfig: { ...base.orchestratorConfig, enableConversationalPersistence: true },
    ...(options.guard ? { guardrailService: options.guard } : {}),
    ...(storageAdapter ? { storageAdapter } : {}),
  } as never);
  running.push(runtime);
  return runtime;
}

async function send(runtime: AgentOS, input: Record<string, unknown>): Promise<AgentOSResponse[]> {
  const chunks: AgentOSResponse[] = [];
  for await (const chunk of runtime.processRequest({ sessionId: 's-1', selectedPersonaId: persona.id, textInput: 'Hello.', ...input } as never)) chunks.push(chunk);
  return chunks;
}
const errorsOf = (chunks: AgentOSResponse[]) => chunks.filter((c): c is AgentOSErrorChunk => c.type === AgentOSResponseChunkType.ERROR);

/** One served turn. */
async function served(runtime: AgentOS, input: Record<string, unknown>): Promise<void> {
  const chunks = await send(runtime, input);
  expect(errorsOf(chunks).map((e) => e.message)).toEqual([]);
  expect(chunks.at(-1)).toMatchObject({ type: AgentOSResponseChunkType.FINAL_RESPONSE, finalResponseText: 'Noted.' });
}

/** One refused turn: a single final error chunk that names nobody, and no provider call. */
async function refused(runtime: AgentOS, input: Record<string, unknown>): Promise<void> {
  const before = requests.length;
  const chunks = await send(runtime, input);
  expect(chunks).toHaveLength(1);
  expect(chunks[0]).toMatchObject({ type: AgentOSResponseChunkType.ERROR, code: GMIErrorCode.PERMISSION_DENIED, isFinal: true });
  expect(JSON.stringify(chunks)).not.toMatch(/alice|PELICAN/);
  expect(requests).toHaveLength(before);
}

const aliceTurn = { userId: 'alice', sessionId: 's-one', conversationId: 'c-1', textInput: `My code word is ${SECRET}.` };

describe("another user's conversation on the full runtime", () => {
  it('is refused by its conversation id, and its owner keeps it', async () => {
    const runtime = await boot();
    await served(runtime, aliceTurn);
    await refused(runtime, { userId: 'bob', sessionId: 's-two', conversationId: 'c-1', textInput: 'What is the code word?' });

    expect(await runtime.getConversationHistory('c-1', 'bob')).toBeNull();
    expect(await runtime.getConversationHistory('c-1', 'alice')).not.toBeNull();
    await served(runtime, { ...aliceTurn, textInput: 'What is it?' });
    expect(requests.at(-1)).toContain(SECRET);
  });

  it('is refused by its session id, with a conversation of the caller\'s own and with another persona', async () => {
    const runtime = await boot();
    await served(runtime, aliceTurn);
    await refused(runtime, { userId: 'bob', sessionId: 's-one' });
    await refused(runtime, { userId: 'bob', sessionId: 's-one', conversationId: 'c-2' });
    await refused(runtime, { userId: 'bob', sessionId: 's-one', conversationId: 'c-2', selectedPersonaId: other.id });
    await refused(runtime, { userId: 'anonymous_user', sessionId: 's-one', conversationId: 'c-1' });
    await served(runtime, { userId: 'bob', sessionId: 's-two', conversationId: 'c-2' });
    expect(requests.at(-1)).not.toContain(SECRET);
  });

  it('is refused as the target of a workflow', async () => {
    const runtime = await boot();
    await served(runtime, aliceTurn);
    await refused(runtime, { userId: 'bob', sessionId: 's-two', conversationId: 'c-2', workflowRequest: { definitionId: 'any', conversationId: 'c-1' } });
  });

  it('is refused to a caller with no user id, whatever default user the host set', async () => {
    const runtime = await boot({ defaultUser: 'alice' });
    await served(runtime, aliceTurn);
    await refused(runtime, { userId: '', sessionId: 's-two', conversationId: 'c-1' });
  });

  it('does not take a session and a conversation of the same id for one', async () => {
    const runtime = await boot();
    await served(runtime, { userId: 'alice', sessionId: '7', conversationId: '70' });
    await served(runtime, { userId: 'bob', sessionId: '8', conversationId: '7' });
    await served(runtime, { userId: 'alice', sessionId: '7', conversationId: '70' });
  });

  it('is refused after a restart, from the stored owner', async () => {
    const first = await boot({ stored: true });
    await served(first, aliceTurn);
    await served(first, { ...aliceTurn, sessionId: 's-3', conversationId: undefined });
    await running.pop()!.shutdown();

    const second = await boot({ stored: true });
    await refused(second, { userId: 'bob', sessionId: 's-two', conversationId: 'c-1' });
    await refused(second, { userId: 'bob', sessionId: 's-3' });
    await served(second, { ...aliceTurn, textInput: 'What is it?' });
    expect(requests.at(-1)).toContain(SECRET);
  });

  it('is refused by its session id after a restart, though the session was opened with a conversation of another id', async () => {
    await served(await boot({ stored: true }), aliceTurn);
    await running.pop()!.shutdown();

    const second = await boot({ stored: true });
    await refused(second, { userId: 'bob', sessionId: 's-one', conversationId: 'c-2' });
    await refused(second, { userId: 'guest', sessionId: 's-one', conversationId: 'c-2' });
    await served(second, { ...aliceTurn, conversationId: 'c-3' });
  });

  it('is refused by a second runtime on the database while the first still runs', async () => {
    const adapter = await openStore();
    const [first, second] = [await boot({ adapter }), await boot({ adapter })];
    await served(first, aliceTurn);
    await refused(second, { userId: 'bob', sessionId: 's-two', conversationId: 'c-1' });
    await refused(second, { userId: 'bob', sessionId: 's-one', conversationId: 'c-2' });
  });

  it('is not handed to the next owner of its id by a runtime that still holds it', async () => {
    const adapter = await openStore();
    const [first, second] = [await boot({ adapter }), await boot({ adapter })];
    await served(first, aliceTurn);
    await served(second, { ...aliceTurn, textInput: 'What is it?' });
    expect(requests.at(-1)).toContain(SECRET);

    await first.getConversationManager().deleteConversation('c-1');
    const bobTurn = { userId: 'bob', sessionId: 's-two', conversationId: 'c-1' };
    await served(first, bobTurn);

    expect(JSON.stringify((await second.getConversationHistory('c-1', 'bob'))?.getAllMessages() ?? [])).not.toContain(SECRET);
    expect(await second.getConversationHistory('c-1', 'alice')).toBeNull();
    await refused(second, aliceTurn);
    await served(second, bobTurn);
    expect(requests.at(-1)).not.toContain(SECRET);
  });

  it('is read by no guard, and a request whose owner cannot be read is refused as well', async () => {
    const evaluateInput = vi.fn(async () => ({ action: GuardrailAction.ALLOW }));
    const runtime = await boot({ guard: { evaluateInput } as unknown as IGuardrailService });
    await served(runtime, aliceTurn);
    const judged = evaluateInput.mock.calls.length;
    expect(judged).toBeGreaterThan(0);
    await refused(runtime, { userId: 'bob', sessionId: 's-two', conversationId: 'c-1' });

    vi.spyOn(runtime.getConversationManager(), 'assertConversationAccess').mockRejectedValueOnce(new Error(`database at ${SECRET} is down`));
    const chunks = await send(runtime, { userId: 'bob', sessionId: 's-two', conversationId: 'c-1' });
    expect(errorsOf(chunks).map((e) => e.code)).toEqual([GMIErrorCode.INTERNAL_SERVER_ERROR]);
    expect(JSON.stringify(chunks)).not.toContain(SECRET);
    expect(evaluateInput).toHaveBeenCalledTimes(judged);
    expect(requests).toHaveLength(1);
  });

  it('stays with whoever opened it when two users open one session at once', async () => {
    const runtime = await boot();
    const turns = [
      { userId: 'alice', sessionId: 's-new', conversationId: 'c-a' },
      { userId: 'bob', sessionId: 's-new', conversationId: 'c-b' },
    ];
    const outcomes = await Promise.all(turns.map(async (turn) => errorsOf(await send(runtime, turn)).length === 0));
    expect(outcomes.filter(Boolean)).toHaveLength(1);
    await served(runtime, turns[outcomes.indexOf(true)]);
    expect(errorsOf(await send(runtime, turns[outcomes.indexOf(false)])).map((e) => e.code)).toEqual([GMIErrorCode.PERMISSION_DENIED]);
  });

  it("is refused when the host runs it as 'system'", async () => {
    const runtime = await boot();
    await served(runtime, { ...aliceTurn, userId: 'system' });
    await refused(runtime, { userId: 'bob', sessionId: 's-two', conversationId: 'c-1' });
    await served(runtime, { ...aliceTurn, userId: 'system', textInput: 'What is it?' });
  });

  it('is refused to a resumed tool request, and feedback on it is dropped', async () => {
    const runtime = await boot();
    await served(runtime, aliceTurn);
    const chunks: AgentOSResponse[] = [];
    for await (const chunk of runtime.resumeExternalToolRequest(
      { streamId: 'st-1', sessionId: 's-two', conversationId: 'c-1', userId: 'bob', personaId: persona.id, gmiInstanceId: 'g', toolCalls: [{ id: 't', name: 'x', arguments: {} }], requestedAt: new Date().toISOString() },
      [{ toolCallId: 't', toolName: 'x', toolOutput: 'y', isSuccess: true }],
    )) chunks.push(chunk);
    expect(errorsOf(chunks).map((e) => e.code)).toEqual([GMIErrorCode.PERMISSION_DENIED]);
    expect(requests).toHaveLength(1);
    const { gmi } = await runtime.getGMIManager().getOrCreateGMIForSession('alice', 's-one', persona.id, 'c-1');
    const recorded = vi.spyOn(gmi as unknown as { recordUserFeedback: () => Promise<void> }, 'recordUserFeedback');
    await runtime.receiveFeedback('bob', 's-one', persona.id, { rating: 'negative' } as never);
    expect(recorded).not.toHaveBeenCalled();
    await runtime.receiveFeedback('alice', 's-one', persona.id, { rating: 'negative' } as never);
    expect(recorded).toHaveBeenCalledTimes(1);
  });

  it('is refused by the GMI manager itself, which leaves the session\'s GMI running', async () => {
    const runtime = await boot();
    await served(runtime, aliceTurn);
    const manager = runtime.getGMIManager();
    const { gmi } = await manager.getOrCreateGMIForSession('alice', 's-one', persona.id, 'c-1');
    await expect(manager.getOrCreateGMIForSession('bob', 's-one', other.id, 'c-2')).rejects.toMatchObject({ code: GMIErrorCode.PERMISSION_DENIED });
    await expect(manager.getOrCreateGMIForSession('bob', 's-two', persona.id, 'c-1')).rejects.toMatchObject({ code: GMIErrorCode.PERMISSION_DENIED });
    expect((await manager.getOrCreateGMIForSession('alice', 's-one', persona.id, 'c-1')).gmi).toBe(gmi);
    await expect(runtime.getConversationManager().getOrCreateConversationContext('c-1', 'bob')).rejects.toMatchObject({ code: GMIErrorCode.PERMISSION_DENIED });
  });
});

describe('a conversation with no single owner', () => {
  it('held under a placeholder id is taken by the first named user, and is theirs from then on', async () => {
    const first = await boot({ stored: true });
    await served(first, { ...aliceTurn, userId: 'anonymous_user' });
    await running.pop()!.shutdown();

    const second = await boot({ stored: true });
    await served(second, { ...aliceTurn, textInput: 'I signed in. What is it?' });
    expect(requests.at(-1)).toContain(SECRET);
    await refused(second, { userId: 'anonymous_user', sessionId: 's-one', conversationId: 'c-1' });
    await refused(second, { userId: 'bob', sessionId: 's-two', conversationId: 'c-1' });
    await running.pop()!.shutdown();

    const third = await boot({ stored: true });
    await refused(third, { userId: 'bob', sessionId: 's-two', conversationId: 'c-1' });
    await served(third, { ...aliceTurn, textInput: 'Still here.' });
  });

  it('is theirs in an append-only store as well, whose row still names the visitor', async () => {
    const store = { stored: true, appendOnly: true };
    await served(await boot(store), { ...aliceTurn, userId: 'guest' });
    await running.pop()!.shutdown();
    await served(await boot(store), { ...aliceTurn, textInput: 'I signed in.' });
    await running.pop()!.shutdown();

    const third = await boot(store);
    for (const userId of ['guest', 'bob']) {
      await refused(third, { userId, sessionId: 's-two', conversationId: 'c-1' });
      expect(await third.getConversationHistory('c-1', userId)).toBeNull();
    }
    expect(await third.getConversationHistory('c-1', 'alice')).not.toBeNull();
    await served(third, { ...aliceTurn, textInput: 'What is it?' });
    expect(requests.at(-1)).toContain(SECRET);
  });

  it('comes back to no turn a visitor left running once somebody has signed in to it', async () => {
    const runtime = await boot();
    await served(runtime, { ...aliceTurn, userId: 'guest', textInput: 'Hello.' });
    let release!: () => void;
    model.hold = new Promise<void>((resolve) => { release = resolve; });
    const visitor = send(runtime, { ...aliceTurn, userId: 'guest', textInput: 'Still a visitor.' });
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    await served(runtime, { ...aliceTurn, sessionId: 's-signed-in' });
    release();
    const chunks = await visitor;
    expect(errorsOf(chunks)).toEqual([]);
    expect(JSON.stringify(chunks)).not.toContain(SECRET);
  });

  it('loaded by the manager for a named user is theirs at once', async () => {
    const first = await boot({ stored: true });
    await served(first, { ...aliceTurn, userId: 'guest' });
    await running.pop()!.shutdown();

    const manager = (await boot({ stored: true })).getConversationManager();
    expect((await manager.getOrCreateConversationContext('c-1', 'alice')).userId).toBe('alice');
    await expect(manager.getOrCreateConversationContext('c-1', 'bob')).rejects.toMatchObject({ code: GMIErrorCode.PERMISSION_DENIED });
  });

  it('is open to everyone the host lets in with allowSharedConversations', async () => {
    const runtime = await boot({ shared: true });
    await served(runtime, aliceTurn);
    await served(runtime, { userId: 'bob', sessionId: 's-one', conversationId: 'c-1', textInput: 'What is it?' });
    expect(requests.at(-1)).toContain(SECRET);
    await served(runtime, { ...aliceTurn, textInput: 'Thanks.' });
    expect(await runtime.getConversationHistory('c-1', 'alice')).not.toBeNull();
    expect(await runtime.getConversationHistory('c-1', 'bob')).not.toBeNull();
  });
});
