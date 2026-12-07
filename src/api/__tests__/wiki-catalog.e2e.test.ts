import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { conversationScopeKey } from '../../cognition/memory/retrieval/store/conversationScopeKey.js';
import { resetLoggerFactory, setLogger } from '../../core/logging/loggerFactory.js';
import { globalLLMProviderHealth } from '../../core/safety/LLMProviderHealthRegistry.js';
import { souledAgent, type SouledAgent, type SouledAgentOptions } from '../souledAgent.js';
import { memoryRecallBlockTokens } from '../runtime/memoryDataBlock.js';
import { reply, script, systemTextOf, type ProviderScript } from './helpers/stubProviders.js';

vi.mock('../../core/llm/providers/implementations/OpenAIProvider', async () => ({
  OpenAIProvider: (await import('./helpers/stubProviders')).stubProviderClass('openai'),
}));

const AGENT_ID = 'catalog-fixture';
const operatorKey = conversationScopeKey(AGENT_ID, { kind: 'operator' });
const scopeOf = (id: string) => conversationScopeKey(AGENT_ID, { kind: 'user', id });
const dayOne = Date.UTC(2026, 0, 4, 23);
const dayTwo = Date.UTC(2026, 0, 5, 1);
const opened: SouledAgent[] = [];
let sequence = 0;
let folder: string;
let events: Array<Record<string, unknown>>;

beforeEach(() => {
  globalLLMProviderHealth.reset();
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-catalog-'));
  fs.writeFileSync(path.join(folder, 'SOUL.md'),
    '---\nname: Catalog fixture\nagentId: catalog-fixture\n---\nHelp with notes.\n\n## Hard limits\n\nKeep the fixtures separate.');
  events = [];
  setLogger(pino({ level: 'debug', base: undefined }, { write(line: string) { events.push(JSON.parse(line)); } }));
});

afterEach(async () => {
  try {
    while (opened.length) await opened.pop()!.close();
  } finally {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    resetLoggerFactory();
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

function operatorPage(id: string, summary: string, body = 'Fixture text.'): void {
  const file = path.join(folder, 'memory', id + '.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '---\nsummary: ' + summary + '\n---\n' + body + '\n');
}

async function open(
  options: Partial<SouledAgentOptions> = {},
  replies: ProviderScript['replies'] = [
    reply.text('First turn.'), reply.text('Second turn.'),
    reply.text('Compiled page.'), reply.text('Merged page.'), reply.text('More notes.'),
  ],
) {
  const apiKey = 'catalog-case-' + ++sequence;
  const calls = script('openai', apiKey, { whole: true, replies });
  const agent = await souledAgent({
    provider: 'openai',
    model: 'stub-model',
    apiKey,
    fallbackProviders: [],
    soul: folder,
    ...options,
  });
  opened.push(agent);
  return { agent, calls };
}

describe('the wiki page catalog', () => {
  it.each(['legacy', 'gmi'] as const)('reads operator edits on the next %s turn', async (runtime) => {
    operatorPage('notes/tea', 'Tea notes');
    const { agent, calls } = await open({ runtime, compile: false });
    const session = agent.session('first-session', { userId: 'subject-1' });
    await session.send('Hello.');
    operatorPage('notes/coffee', 'Coffee notes');
    await session.send('Again.');

    const first = JSON.stringify(calls.seen[0].messages);
    const second = JSON.stringify(calls.seen[1].messages);
    expect(first).toContain('notes/tea');
    expect(first).not.toContain('notes/coffee');
    expect(second).toContain('notes/coffee');
    expect(second).toContain('<memory_recall>');
    expect(systemTextOf(calls.seen[1].messages)).not.toContain('Long-Term Memory (index)');
  });

  it('omits both catalog and recall at a zero memory budget', async () => {
    operatorPage('notes/tea', 'Tea notes');
    const { agent, calls } = await open({ runtime: 'legacy', compile: false, memoryProviderOptions: { tokenBudget: 0 } });
    await agent.session('first-session', { userId: 'subject-1' }).send('Hello.');
    const text = JSON.stringify(calls.seen[0].messages);
    expect(text).not.toContain('notes/tea');
    // The system prompt's line that explains the block names its tag; no message carries a block.
    expect(calls.seen[0].messages.filter(({ content }) =>
      typeof content === 'string' && content.startsWith('<memory_recall>'))).toEqual([]);
    expect(text).not.toContain('<memory_recall>{');
  });

  it("asks the host's policy on a zero-budget turn, so the page tool serves the subject's own pages", async () => {
    const asked: string[] = [];
    const { agent, calls } = await open({
      runtime: 'legacy',
      compile: false,
      memoryProviderOptions: { tokenBudget: 0 },
      memoryPolicy: (context) => {
        asked.push(String(context.userId));
        return { longTerm: 'compiled' };
      },
    }, [reply.tools([{ id: 'list-1', name: 'read_memory_page', args: { list: true } }]), reply.text('Listed.')]);
    await agent.memory!.writePageRow(scopeOf('subject-1'), {
      pageId: 'notes/own-page',
      content: '---\nsummary: Subject-only fixture\n---\nOwn page text.\n',
      contentHash: 'own-fixture-hash',
    });
    await agent.session('first-session', { userId: 'subject-1' }).send('List my pages.');

    expect(asked[0]).toBe('subject-1');
    expect(JSON.stringify(calls.seen[1].messages.filter(({ role }) => role === 'tool'))).toContain('notes/own-page');
    expect(calls.seen[0].messages.filter(({ content }) =>
      typeof content === 'string' && content.startsWith('<memory_recall>'))).toEqual([]);
  });

  it('cuts a limited catalog by whole entries and reports the count', async () => {
    for (let i = 0; i < 8; i += 1) operatorPage('notes/topic-' + i, 'Reference notes for one topic');
    const { agent, calls } = await open({ runtime: 'legacy', compile: false, memoryProviderOptions: { tokenBudget: 85 } });
    await agent.session('first-session', { userId: 'subject-1' }).send('Hello.');
    const recall = calls.seen[0].messages.find(({ content }) =>
      typeof content === 'string' && content.startsWith('<memory_recall>'))?.content as string;
    const { catalog } = JSON.parse(recall.slice('<memory_recall>'.length, -'</memory_recall>'.length)) as {
      catalog: Array<{ id: string; summary: string }>;
    };
    const shown = new Set(catalog.map(({ id }) => id));
    expect(shown.size).toBeGreaterThan(0);
    expect(shown.size).toBeLessThan(8);
    // The wiki cuts the catalog by its entries' own count; the runtime then holds the whole block, its tags, note and
    // keys included, to the same budget, and reports what more it left out.
    expect(memoryRecallBlockTokens(recall)).toBeLessThanOrEqual(85);
    const wikiCut = events.filter(({ event }) => event === 'memory.wiki_catalog_truncated');
    expect(wikiCut).toEqual([expect.objectContaining({ count: expect.any(Number) })]);
    const blockCut = events.filter(({ event }) => event === 'memory.recall.block_trimmed');
    const runtimeDropped = blockCut.reduce((sum, line) => sum + Number(line.catalog_dropped ?? 0), 0);
    expect(Number(wikiCut[0].count) + runtimeDropped).toBe(8 - shown.size);
  });

  it('refreshes the fixed operator index for cognitive memory and keeps own pages in the tool listing', async () => {
    const embeddings = 'catalog-cognitive-embeddings';
    script('openai', embeddings, { replies: [] });
    vi.stubEnv('OPENAI_API_KEY', embeddings);
    operatorPage('notes/tea', 'Tea notes');
    const { agent, calls } = await open({
      runtime: 'gmi',
      cognition: { memory: { embedding: { provider: 'openai' } }, mechanisms: false },
      compile: false,
    }, [reply.text('Hello.'), reply.tools([{ id: 'list-1', name: 'read_memory_page', args: { list: true } }]), reply.text('Listed.')]);
    const session = agent.session('first-session', { userId: 'subject-1' });
    await session.send('Hello.');
    await agent.memory!.writePageRow(scopeOf('subject-1'), {
      pageId: 'notes/own-page',
      content: '---\nsummary: Subject-only fixture\n---\nOwn page text.\n',
      contentHash: 'own-fixture-hash',
    });
    operatorPage('notes/coffee', 'Coffee notes');
    await session.send('List my pages.');

    const firstSystem = systemTextOf(calls.seen[0].messages);
    const nextSystem = systemTextOf(calls.seen[1].messages);
    expect(firstSystem).toContain('notes/tea');
    expect(firstSystem).not.toContain('notes/coffee');
    expect(nextSystem).toContain('notes/coffee');
    expect(nextSystem).not.toContain('Subject-only fixture');
    expect(JSON.stringify(calls.seen[2].messages.filter(({ role }) => role === 'tool'))).toContain('notes/own-page');
  });
});

describe('daily wiki pages', () => {
  it('compiles two UTC days independently and leaves the operator row store alone', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(dayTwo + 60_000);
    const { agent } = await open({ runtime: 'legacy' });
    const session = agent.session('first-session', { userId: 'subject-1' });
    await session.send('Yesterday’s fixture.', { at: dayOne });
    await session.send('Today’s fixture.', { at: dayTwo });
    await vi.waitFor(async () => expect(await agent.memory!.countScope('conversation', scopeOf('subject-1'))).toBeGreaterThanOrEqual(4));

    await agent.memory!.compileWiki();
    const own = await agent.memory!.listPageRows(scopeOf('subject-1'));
    expect(own.map(({ pageId }) => pageId).sort()).toEqual(['log/2026-01-04', 'log/2026-01-05']);
    expect(await agent.memory!.listPageRows(operatorKey)).toEqual([]);
  });

  it('keeps one day’s pages separate for two subjects', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(dayTwo + 60_000);
    const { agent } = await open({
      runtime: 'legacy',
      retention: { traces: 'until-deletion' },
      tombstoneKey: 'catalog-multi-subject',
    });
    await agent.session('first-session', { userId: 'subject-1' }).send('First subject.', { at: dayTwo });
    await agent.session('second-session', { userId: 'subject-2' }).send('Second subject.', { at: dayTwo });
    for (const id of ['subject-1', 'subject-2']) {
      await vi.waitFor(async () => expect(await agent.memory!.countScope('conversation', scopeOf(id))).toBeGreaterThanOrEqual(2));
    }
    await agent.memory!.compileWiki();
    for (const id of ['subject-1', 'subject-2']) {
      const pages = await agent.memory!.listPageRows(scopeOf(id));
      expect(pages.map(({ pageId }) => pageId)).toEqual(['log/2026-01-05']);
    }
  });

  it('uses a supplied entity without making an extraction call', async () => {
    const { agent, calls } = await open({ runtime: 'legacy' }, [reply.text('Kettle page.')]);
    await agent.memory!.remember('The kettle is ready.', {
      scope: 'conversation', scopeId: scopeOf('subject-1'), entities: ['Kettle'], type: 'episodic',
    });
    expect((await agent.memory!.compileWiki()).pagesWritten).toEqual(['entities/kettle']);
    expect(calls.seen).toHaveLength(1);
  });

  it('merges one daily page in each batch when a day has more than 500 traces', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(dayTwo + 1_000);
    const { agent, calls } = await open({ runtime: 'legacy' }, [reply.text('First batch.'), reply.text('Second batch.')]);
    for (let i = 0; i < 501; i += 1) {
      await agent.memory!.remember('Fixture trace ' + i, {
        scope: 'conversation', scopeId: scopeOf('subject-1'), type: 'episodic', createdAt: dayTwo + i,
      });
    }
    await agent.memory!.compileWiki();
    expect((await agent.memory!.listPageRows(scopeOf('subject-1'))).map(({ pageId }) => pageId)).toEqual(['log/2026-01-05']);
    expect(calls.seen).toHaveLength(2);
  });
});

it('refuses host row writes when the folder owns the operator pages', async () => {
  const { agent } = await open({ runtime: 'legacy' });
  await expect(agent.memory!.writeOperatorPage(AGENT_ID, {
    id: 'notes/operator-fixture',
    type: 'concept',
    summary: 'Fixture summary',
    body: 'Fixture body.',
    updated: '',
    sources: [],
    links: [],
  })).rejects.toMatchObject({ code: 'WIKI_STORE_INVALID' });
  expect(await agent.memory!.listPageRows(operatorKey)).toEqual([]);
});

it('reserves the page ID of the migrated operator notes', async () => {
  fs.writeFileSync(path.join(folder, 'MEMORY.md'), 'Migrated operator fixture.');
  operatorPage('operator/memory-md', 'Conflicting note');
  await expect(open({ runtime: 'legacy' })).rejects.toMatchObject({ code: 'WIKI_STORE_INVALID' });
});
