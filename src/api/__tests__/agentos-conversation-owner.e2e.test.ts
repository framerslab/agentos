/**
 * @file agentos-conversation-owner.e2e.test.ts
 * A conversation and a session belong to the user who started them. On a runtime from AgentOS.create(), a turn from
 * another user that names their ids ends in one PERMISSION_DENIED error chunk with no provider call, the owner keeps
 * the history, and the same holds after a restart on the stored conversation. A conversation held under a placeholder
 * id is open to the first named user, and `allowSharedConversations` lets several people hold one. Only the OpenAI
 * provider class is stubbed; it records the messages each request carries.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveStorageAdapter } from '@framers/sql-storage-adapter';

const requests = vi.hoisted(() => [] as string[]);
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

async function boot(options: { shared?: boolean; stored?: boolean } = {}): Promise<AgentOS> {
  const base = await createAgentOSConfig();
  const storageAdapter = options.stored
    ? await resolveStorageAdapter({ filePath: path.join(dir, 'one.sqlite'), priority: ['better-sqlite3', 'sqljs'], quiet: true })
    : undefined;
  const runtime = await AgentOS.create({
    modelProviderManagerConfig: { providers: [{ providerId: 'openai', enabled: true, isDefault: true, config: { apiKey: 'test' } }] },
    turnPlanning: { enabled: false },
    personas: [persona, other],
    conversationManagerConfig: { ...base.conversationManagerConfig, ...(options.shared ? { allowSharedConversations: true } : {}) },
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
  expect(errorsOf(await send(runtime, input)).map((e) => e.message)).toEqual([]);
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

const aliceTurn = { userId: 'alice', sessionId: 's-alice', conversationId: 'c-1', textInput: `My code word is ${SECRET}.` };

describe("another user's conversation on the full runtime", () => {
  it('is refused by its conversation id, and its owner keeps it', async () => {
    const runtime = await boot();
    await served(runtime, aliceTurn);
    await refused(runtime, { userId: 'bob', sessionId: 's-bob', conversationId: 'c-1', textInput: 'What is the code word?' });

    expect(await runtime.getConversationHistory('c-1', 'bob')).toBeNull();
    expect(await runtime.getConversationHistory('c-1', 'alice')).not.toBeNull();
    await served(runtime, { ...aliceTurn, textInput: 'What is it?' });
    expect(requests.at(-1)).toContain(SECRET);
  });

  it('is refused by its session id, with a conversation of the caller\'s own and with another persona', async () => {
    const runtime = await boot();
    await served(runtime, aliceTurn);
    await refused(runtime, { userId: 'bob', sessionId: 's-alice' });
    await refused(runtime, { userId: 'bob', sessionId: 's-alice', conversationId: 'c-bob' });
    await refused(runtime, { userId: 'bob', sessionId: 's-alice', conversationId: 'c-bob', selectedPersonaId: other.id });
    await refused(runtime, { userId: 'anonymous_user', sessionId: 's-alice', conversationId: 'c-1' });
    await served(runtime, { userId: 'bob', sessionId: 's-bob', conversationId: 'c-bob' });
    expect(requests.at(-1)).not.toContain(SECRET);
  });

  it('is refused after a restart, from the stored owner', async () => {
    const first = await boot({ stored: true });
    await served(first, { ...aliceTurn, sessionId: 's-1', conversationId: undefined });
    await running.pop()!.shutdown();

    const second = await boot({ stored: true });
    await refused(second, { userId: 'bob', sessionId: 's-1' });
    await refused(second, { userId: 'bob', sessionId: 's-1', conversationId: 'c-bob' });
    await served(second, { userId: 'alice', sessionId: 's-1', textInput: 'What is it?' });
    expect(requests.at(-1)).toContain(SECRET);
  });

  it('is refused to a resumed tool request and to feedback', async () => {
    const runtime = await boot();
    await served(runtime, aliceTurn);
    const chunks: AgentOSResponse[] = [];
    for await (const chunk of runtime.resumeExternalToolRequest(
      { streamId: 'st-1', sessionId: 's-bob', conversationId: 'c-1', userId: 'bob', personaId: persona.id, gmiInstanceId: 'g', toolCalls: [{ id: 't', name: 'x', arguments: {} }], requestedAt: new Date().toISOString() },
      [{ toolCallId: 't', toolName: 'x', toolOutput: 'y', isSuccess: true }],
    )) chunks.push(chunk);
    expect(errorsOf(chunks).map((e) => e.code)).toEqual([GMIErrorCode.PERMISSION_DENIED]);
    expect(requests).toHaveLength(1);
    await expect(runtime.receiveFeedback('bob', 's-alice', persona.id, { rating: 'negative' } as never)).rejects.toThrow(/belongs to another user/);
  });

  it('is refused by the GMI manager itself, which leaves the session\'s GMI running', async () => {
    const runtime = await boot();
    await served(runtime, aliceTurn);
    const manager = runtime.getGMIManager();
    const { gmi } = await manager.getOrCreateGMIForSession('alice', 's-alice', persona.id, 'c-1');
    await expect(manager.getOrCreateGMIForSession('bob', 's-alice', other.id, 'c-bob')).rejects.toMatchObject({ code: GMIErrorCode.PERMISSION_DENIED });
    await expect(manager.getOrCreateGMIForSession('bob', 's-bob', persona.id, 'c-1')).rejects.toMatchObject({ code: GMIErrorCode.PERMISSION_DENIED });
    expect((await manager.getOrCreateGMIForSession('alice', 's-alice', persona.id, 'c-1')).gmi).toBe(gmi);
    await expect(runtime.getConversationManager().getOrCreateConversationContext('c-1', 'bob')).rejects.toMatchObject({ code: GMIErrorCode.PERMISSION_DENIED });
  });
});

describe('a conversation with no single owner', () => {
  it('held under a placeholder id is taken by the first named user, and is theirs from then on', async () => {
    const runtime = await boot();
    await served(runtime, { ...aliceTurn, userId: 'anonymous_user' });
    await served(runtime, { ...aliceTurn, textInput: 'I signed in. What is it?' });
    expect(requests.at(-1)).toContain(SECRET);
    await refused(runtime, { userId: 'anonymous_user', sessionId: 's-alice', conversationId: 'c-1' });
    await refused(runtime, { userId: 'bob', sessionId: 's-alice', conversationId: 'c-1' });
  });

  it('is open to everyone the host lets in with allowSharedConversations', async () => {
    const runtime = await boot({ shared: true });
    await served(runtime, aliceTurn);
    await served(runtime, { userId: 'bob', sessionId: 's-alice', conversationId: 'c-1', textInput: 'What is it?' });
    expect(requests.at(-1)).toContain(SECRET);
    await served(runtime, { ...aliceTurn, textInput: 'Thanks.' });
  });
});
