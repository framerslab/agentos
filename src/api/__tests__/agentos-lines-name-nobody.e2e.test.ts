/**
 * What the library prints while it serves one person names neither the person, the session nor the conversation.
 *
 * @module
 */
import { inspect } from 'node:util';
import { resolveStorageAdapter } from '@framers/sql-storage-adapter';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import type { Logger } from '../../core/logging/Logger.js';
import { resetLoggerFactory, setLogger } from '../../core/logging/loggerFactory.js';
import { startRuntime } from './helpers/runtimeLimits.js';
import { InMemoryVectorStore } from '../../cognition/rag/vector_stores/InMemoryVectorStore.js';
import { gmi } from '../gmi.js';
import { reply, script } from './helpers/stubProviders.js';

const ids = { userId: 'person-ana', sessionId: 'session-ana', conversationId: 'conversation-ana' };
const tools = { look_up: { description: 'Look up.', execute: async () => { throw new Error('The line is busy.'); } } };
const call = reply.tools([{ id: 'call-1', name: 'look_up', args: {} }]);

afterEach(() => { resetLoggerFactory(); });

/** A logger that keeps each line as one string. */
function recorder() {
  const lines: string[] = [];
  const write = (...line: unknown[]): void => { lines.push(inspect(line, { depth: 10, breakLength: Infinity })); };
  const logger: Logger = { debug: write, info: write, warn: write, error: write, fatal: write, child: () => logger };
  return { lines, logger };
}

describe('the lines the library prints', () => {
  it('name nobody on the full runtime through a failed tool, a second turn, two failed requests and a refused resume', async () => {
    const { lines, logger } = recorder();
    setLogger(logger);
    const db = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3', 'sqljs'], quiet: true });
    onTestFinished(async () => { await db.close(); });
    const { runtime } = await startRuntime([
      call, reply.text('It is closed.'), reply.text('On Monday.'), reply.textThenThrow('At', new Error('The connection dropped.')),
    ], {
      storageAdapter: db,
      conversationManagerConfig: { persistenceEnabled: true, tablePrefix: '' },
      orchestratorConfig: { enableConversationalPersistence: true },
      tools,
    });
    for (const textInput of ['Is it open?', 'When does it open?']) {
      const chunks = [];
      for await (const chunk of runtime.processRequest({ ...ids, selectedPersonaId: 'assistant', textInput })) chunks.push(chunk);
      expect(chunks.at(-1)).toMatchObject({ type: 'final_response' });
    }
    for (const selectedPersonaId of ['assistant', 'no-such-persona']) {
      const chunks = [];
      for await (const chunk of runtime.processRequest({ ...ids, selectedPersonaId, textInput: 'And on Sunday?' })) chunks.push(chunk);
      expect(chunks).toContainEqual(expect.objectContaining({ type: 'error' }));
    }
    const refused = [];
    for await (const chunk of runtime.resumeExternalToolRequest({
      ...ids, streamId: 'stream', personaId: 'assistant', gmiInstanceId: 'gmi', requestedAt: new Date(0).toISOString(),
      toolCalls: [{ id: 'call-2', name: 'book', arguments: {} }],
    }, [{ toolCallId: 'call-2', toolName: 'book', toolOutput: 'Booked.', isSuccess: true }])) refused.push(chunk);
    expect(refused.at(-1)).toMatchObject({ type: 'error', code: 'SYS_INVALID_STATE' });
    await runtime.shutdown();
    expect(lines.length).toBeGreaterThan(0);
    for (const id of Object.values(ids)) expect(lines.filter((line) => line.includes(id))).toEqual([]);
  });

  it("name no person for a store that is configured under a person's scope, as a memory graph's is", async () => {
    const { lines, logger } = recorder();
    setLogger(logger);
    const store = new InMemoryVectorStore();
    for (let times = 0; times < 2; times += 1) await store.initialize({ id: `cogmem-graphrag-user:${ids.userId}`, type: 'in_memory' });
    await store.shutdown();
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.filter((line) => line.includes(ids.userId))).toEqual([]);
  });

  it('name no session of a gmi() agent, which names its GMI after it', async () => {
    const { lines, logger } = recorder();
    setLogger(logger);
    const apiKey = 'lines-name-nobody';
    script('openai', apiKey, { replies: [call, reply.text('It is closed.')] });
    const agent = gmi({ provider: 'openai', model: 'gpt-4o-mini', apiKey, instructions: 'Answer.', tools });
    expect((await agent.session(ids.sessionId).send('Is it open?')).text).toBe('It is closed.');
    await agent.close();
    expect(lines.some((line) => line.includes('look_up'))).toBe(true);
    expect(lines.filter((line) => line.includes(ids.sessionId))).toEqual([]);
  });
});
