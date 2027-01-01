import { resolveStorageAdapter } from '@framers/sql-storage-adapter';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { AgentOSConfig } from '../AgentOS.js';
import type { AgentOSInput } from '../types/AgentOSInput.js';
import { AgentOSResponseChunkType, type AgentOSResponse } from '../types/AgentOSResponse.js';
import { GuardrailAction, type IGuardrailService } from '../../safety/guardrails/IGuardrailService.js';
import { startRuntime } from './helpers/runtimeLimits.js';
import { reply, type ProviderScript } from './helpers/stubProviders.js';

const refused = {
  type: 'error', code: 'SYS_INVALID_STATE',
  message: "The session's previous turn is still running; this request was not stored.",
};

async function boot(replies: ProviderScript['replies'], config: Partial<AgentOSConfig> = {}) {
  const db = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3', 'sqljs'], quiet: true });
  onTestFinished(async () => { await db.close(); });
  const { runtime, model } = await startRuntime(replies, {
    storageAdapter: db,
    conversationManagerConfig: { persistenceEnabled: true, tablePrefix: '' },
    orchestratorConfig: { enableConversationalPersistence: true },
    ...config,
  });
  async function send(
    textInput: string, sessionId = 'session', abortSignal?: AbortSignal, fields: Partial<AgentOSInput> = {},
  ): Promise<AgentOSResponse[]> {
    const chunks: AgentOSResponse[] = [];
    for await (const chunk of runtime.processRequest({
      userId: 'user', sessionId, selectedPersonaId: 'assistant', textInput, options: { abortSignal }, ...fields,
    })) chunks.push(chunk);
    return chunks;
  }
  const stored = () => db.all<{ role: string; content: string }>(
    'SELECT role, content FROM conversation_messages WHERE conversation_id = ? ORDER BY seq', ['session'],
  );
  return { runtime, model, send, stored };
}

afterEach(() => { vi.useRealTimers(); });

describe('overlapping requests on the full runtime', () => {
  it('answers two first requests in order using one GMI and the first reply', async () => {
    const { runtime, model, send, stored } = await boot([reply.text('One.'), reply.text('Two.')]);
    const [first, second] = await Promise.all([send('First?'), send('Next?')]);
    expect(first.at(-1)).toMatchObject({ type: 'final_response', finalResponseText: 'One.' });
    expect(second.at(-1)).toMatchObject({ type: 'final_response', finalResponseText: 'Two.' });
    expect(model.seen).toHaveLength(2);
    expect(model.seen[1].messages).toContainEqual(expect.objectContaining({ role: 'assistant', content: 'One.' }));
    expect(await stored()).toEqual([
      { role: 'user', content: 'First?' }, { role: 'assistant', content: 'One.' },
      { role: 'user', content: 'Next?' }, { role: 'assistant', content: 'Two.' },
    ]);
    expect(runtime.getGMIManager().activeGMIs.size).toBe(1);
  });

  it('refuses a request after 30 seconds behind a tool, stores nothing of it and passes its place on', async () => {
    let start!: () => void;
    const started = new Promise<void>(resolve => { start = resolve; });
    let finish!: () => void;
    const held = new Promise<void>(resolve => { finish = resolve; });
    const { runtime, send, stored } = await boot([
      reply.tools([{ id: 'wait-1', name: 'wait', args: {} }]), reply.text('Done.'), reply.text('Ready.'),
    ], {
      tools: { wait: { description: 'Wait.', execute: async () => { start(); await held; return 'Done.'; } } },
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const first = send('Wait.');
    await started;
    const second: AgentOSResponse[] = [];
    const correctedContent = 'Tuesday, not Monday.';
    const pending = send('Too soon.', 'session', undefined, { userFeedback: { rating: 'negative', correctedContent } })
      .then(chunks => { second.push(...chunks); });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(second).toHaveLength(0);
    // in line behind the one that gives up
    const third = send('Again.');
    await vi.advanceTimersByTimeAsync(2);
    await pending;
    expect(second).toMatchObject([refused]);
    expect(await stored()).toEqual([{ role: 'user', content: 'Wait.' }]);
    finish();
    expect((await first).at(-1)).toMatchObject({ type: 'final_response', finalResponseText: 'Done.' });
    expect((await third).at(-1)).toMatchObject({ type: 'final_response', finalResponseText: 'Ready.' });
    const { gmi } = await runtime.getGMIManager().getOrCreateGMIForSession('user', 'session', 'assistant');
    expect(JSON.stringify(gmi.getReasoningTrace().entries)).not.toContain(correctedContent);
  });

  it('reads the reply before it as the output guard left it, though it waited since before that reply', async () => {
    let judge!: () => void;
    const judged = new Promise<void>(resolve => { judge = resolve; });
    let ask!: () => void;
    const asked = new Promise<void>(resolve => { ask = resolve; });
    const guard: IGuardrailService = {
      id: 'no-secrets',
      config: { canSanitize: true },
      evaluateOutput: async ({ chunk }) => {
        if (chunk.type !== AgentOSResponseChunkType.FINAL_RESPONSE || !JSON.stringify(chunk).includes('7272')) return null;
        ask();
        await judged;
        return { action: GuardrailAction.SANITIZE, modifiedText: 'The code is hidden.' };
      },
    };
    const { model, send } = await boot([reply.text('The code is 7272.'), reply.text('Two.')], { guardrailService: guard });
    const first = send('Code?');
    const second = send('Say it again.');
    await asked;
    await new Promise<void>(resolve => setTimeout(resolve, 50));
    expect(model.seen).toHaveLength(1);
    judge();
    expect((await first).at(-1)).toMatchObject({ finalResponseText: 'The code is hidden.' });
    expect((await second).at(-1)).toMatchObject({ finalResponseText: 'Two.' });
    const read = JSON.stringify(model.seen[1].messages);
    expect(read).toContain('The code is hidden.');
    expect(read).not.toContain('7272');
  });

  it('holds the session past an error in the middle of a reply until the guard has judged the final response', async () => {
    let judge!: () => void;
    const judged = new Promise<void>(resolve => { judge = resolve; });
    let ask!: () => void;
    const asked = new Promise<void>(resolve => { ask = resolve; });
    let finals = 0;
    const guard: IGuardrailService = {
      id: 'judges-finals',
      evaluateOutput: async ({ chunk }) => {
        if (chunk.type !== AgentOSResponseChunkType.FINAL_RESPONSE || ++finals > 1) return null;
        ask();
        await judged;
        return null;
      },
    };
    const { model, send } = await boot([
      reply.textThenThrow('The code is', new Error('The connection dropped.')), reply.text('Two.'),
    ], { guardrailService: guard });
    const broken = send('Code?');
    const next = send('Say it again.');
    await asked;
    await new Promise<void>(resolve => setTimeout(resolve, 50));
    expect(model.seen).toHaveLength(1);
    judge();
    expect(await broken).toContainEqual(expect.objectContaining({ type: 'error' }));
    expect((await next).at(-1)).toMatchObject({ type: 'final_response', finalResponseText: 'Two.' });
  });

  it('does not hold the session for a caller that stops reading', async () => {
    const { runtime, send } = await boot([reply.text('One.'), reply.text('Two.')]);
    for await (const chunk of runtime.processRequest({ userId: 'user', sessionId: 'session', selectedPersonaId: 'assistant', textInput: 'First?' })) {
      if (chunk.type === AgentOSResponseChunkType.TEXT_DELTA) break;
    }
    expect((await send('Next?')).at(-1)).toMatchObject({ type: 'final_response', finalResponseText: 'Two.' });
  });

  it('lets the next request in after a refusal whose caller never reads on', async () => {
    const guard: IGuardrailService = {
      id: 'no-orders',
      evaluateInput: async ({ input }) =>
        input.textInput === 'Order.' ? { action: GuardrailAction.BLOCK, reason: 'Orders are closed.' } : null,
    };
    const { runtime, send } = await boot([reply.text('One.')], { guardrailService: guard });
    const refusal = await runtime.processRequest({
      userId: 'user', sessionId: 'session', selectedPersonaId: 'assistant', textInput: 'Order.',
    }).next();
    expect(refusal.value).toMatchObject({ type: 'error', isFinal: true });
    expect((await send('Hello.')).at(-1)).toMatchObject({ type: 'final_response', finalResponseText: 'One.' });
  });

  it('runs a request the caller sends as it gets the last chunk of a guarded reply', async () => {
    const guard: IGuardrailService = { id: 'reads-replies', evaluateOutput: async () => null };
    const { runtime, send } = await boot([reply.text('One.'), reply.text('Two.')], { guardrailService: guard });
    const next: AgentOSResponse[] = [];
    for await (const chunk of runtime.processRequest({
      userId: 'user', sessionId: 'session', selectedPersonaId: 'assistant', textInput: 'First?',
    })) {
      if (chunk.isFinal) next.push(...await send('Next?'));
    }
    expect(next.at(-1)).toMatchObject({ type: 'final_response', finalResponseText: 'Two.' });
  });

  it('asks again whose session it is after the wait, before a guard reads the request', async () => {
    const readFrom: unknown[] = [];
    const guard: IGuardrailService = {
      id: 'reads-requests',
      evaluateInput: async ({ context }) => { readFrom.push(context.userId); return null; },
    };
    const { send } = await boot([reply.text('One.')], { guardrailService: guard });
    const [first, second] = await Promise.all([
      send('First?'), send('Mine?', 'session', undefined, { userId: 'other' }),
    ]);
    expect(first.at(-1)).toMatchObject({ type: 'final_response', finalResponseText: 'One.' });
    expect(second).toMatchObject([{ type: 'error', code: 'AUTH_PERMISSION_DENIED' }]);
    expect(readFrom).toEqual(['user']);
  });

  it('refuses an output guard calling back into its own session immediately', async () => {
    const nested: AgentOSResponse[] = [];
    const guard: IGuardrailService = {
      id: 'asks-again',
      evaluateOutput: async ({ chunk }) => {
        if (chunk.type === AgentOSResponseChunkType.FINAL_RESPONSE) nested.push(...await send('Nested.'));
        return null;
      },
    };
    const { send } = await boot([reply.text('One.')], { guardrailService: guard });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    expect((await send('Ask.')).at(-1)).toMatchObject({ type: 'final_response', finalResponseText: 'One.' });
    expect(nested).toMatchObject([refused]);
  });

  it('refuses a tool calling back into its own session immediately and finishes the outer turn', async () => {
    const nested: AgentOSResponse[] = [];
    const { send, stored } = await boot([
      reply.tools([{ id: 'ask-1', name: 'ask', args: {} }]), reply.text('Finished.'),
    ], {
      tools: {
        ask: {
          description: 'Ask again.',
          execute: async (): Promise<string> => { nested.push(...await send('Nested.')); return 'Done.'; },
        },
      },
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const outer = await send('Ask.');
    expect(nested).toMatchObject([refused]);
    expect(outer.at(-1)).toMatchObject({ type: 'final_response', finalResponseText: 'Finished.' });
    expect(await stored()).not.toContainEqual(expect.objectContaining({ content: 'Nested.' }));
  });

  it('stops waiting on the caller signal and lets a different session through', async () => {
    let finish!: () => void;
    const held = new Promise<void>(resolve => { finish = resolve; });
    const { model, send, stored } = await boot([
      reply.hold([], held, reply.text('Done.')), reply.text('Other reply.'),
    ]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const started = new Promise<void>(resolve => { model.onModelCall = resolve; });
    const first = send('Wait.');
    await started;
    try {
      const caller = new AbortController();
      const second = send('Cancelled.', 'session', caller.signal);
      expect((await send('Other.', 'other')).at(-1)).toMatchObject({ type: 'final_response', finalResponseText: 'Other reply.' });
      caller.abort();
      expect(await second).toMatchObject([refused]);
      expect(await stored()).toEqual([{ role: 'user', content: 'Wait.' }]);
    } finally {
      finish();
      await first;
    }
  });
});
