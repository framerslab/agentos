import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPostgresAdapter, resolveStorageAdapter, type StorageAdapter } from '@framers/sql-storage-adapter';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Memory } from '../../../cognition/memory/io/facade/Memory.js';
import { Brain } from '../../../cognition/memory/retrieval/store/Brain.js';
import { conversationScopeKey } from '../../../cognition/memory/retrieval/store/conversationScopeKey.js';
import { resetLoggerFactory, setLogger } from '../../../core/logging/loggerFactory.js';
import { openAgentMemoryBrain } from '../agentCognitiveMemory.js';
import {
  assertNoBrainCollision,
  assertNotStranded,
  encodeWikiBrainId,
  openWikiStore,
  resolveWikiBrainId,
  type WikiStoreLease,
} from '../wikiBrain.js';

const AGENT_ID = 'agent_25%';
const subjectKey = conversationScopeKey(AGENT_ID, { kind: 'user', id: 'subject-1' });
const dirs: string[] = [];
let logged: Array<Record<string, unknown>>;

beforeEach(() => {
  logged = [];
  setLogger(pino({ level: 'debug', base: undefined }, {
    write(line: string) { logged.push(JSON.parse(line)); },
  }));
});

afterEach(async () => {
  resetLoggerFactory();
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function folder(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'wiki-brain-'));
  dirs.push(dir);
  return dir;
}

function refusals(): Array<Record<string, unknown>> {
  return logged.filter(({ event }) => event === 'memory.wiki_refused');
}

async function orphanPage(brain: Brain): Promise<void> {
  await brain.run(
    `INSERT INTO ${brain.tables.memory_pages} (brain_id, scope, scope_id, page_id, content, content_hash, chunk_ids, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [brain.brainId, 'conversation', subjectKey, 'notes/example', 'A fixture page.', 'fixture-hash', '[]', 1],
  );
}

function checkStranded(lease: WikiStoreLease): Promise<void> {
  return assertNotStranded({ lease, agentId: AGENT_ID });
}

describe('wiki Brain IDs', () => {
  it('encodes each UTF-16 code unit as four lowercase hex digits', () => {
    expect(encodeWikiBrainId('ab')).toBe('wiki:v1:00610062');
    expect(encodeWikiBrainId('A')).toBe('wiki:v1:0041');
    expect(encodeWikiBrainId('\u{1F600}')).toBe('wiki:v1:d83dde00');
    expect(encodeWikiBrainId('wiki:v1:00')).not.toBe('wiki:v1:00');
  });

  it('uses an explicit ID, an encoded cognitive ID or the filename-derived ID', () => {
    expect(resolveWikiBrainId({ explicit: 'w-1', cognitiveBrainId: 'c-1' })).toBe('w-1');
    expect(resolveWikiBrainId({ cognitiveBrainId: 'ab' })).toBe('wiki:v1:00610062');
    expect(resolveWikiBrainId({ solo: { kind: 'path', derivedId: 'memory' } })).toBe('memory');
    expect(() => resolveWikiBrainId({ solo: { kind: 'adapter' } })).toThrow(
      expect.objectContaining({ code: 'WIKI_BRAIN_ID_REQUIRED' }),
    );
    expect(() => resolveWikiBrainId({ explicit: '  ' })).toThrow(
      expect.objectContaining({ code: 'WIKI_STORE_INVALID' }),
    );
  });

  it('refuses a collision with any Brain and logs only IDs that fit a log field', () => {
    expect(() => assertNoBrainCollision({
      wikiBrainId: 'c-1',
      others: [{ id: 'another-1', cognition: false }, { id: 'c-1', cognition: true }],
    })).toThrow(expect.objectContaining({ code: 'WIKI_BRAIN_COLLISION', message: expect.stringContaining('learning.agentKey') }));
    const longId = 'very-long-id-'.repeat(7);
    expect(() => assertNoBrainCollision({
      wikiBrainId: longId,
      others: [{ id: longId, cognition: false }],
    })).toThrow(expect.objectContaining({ message: expect.stringContaining(longId) }));
    expect(refusals()).toEqual([
      expect.objectContaining({ code: 'WIKI_BRAIN_COLLISION', wikiBrainId: 'c-1', otherBrainId: 'c-1' }),
      expect.objectContaining({ code: 'WIKI_BRAIN_COLLISION', wikiBrainId: 'unrepresentable', otherBrainId: 'unrepresentable' }),
    ]);
  });
});

describe('wiki Brain leases on SQLite', () => {
  it('refuses scopes or orphan pages stranded under another Brain', async () => {
    const filePath = join(await folder(), 'memory.sqlite');
    const old = await Memory.createSqlite(filePath, { brainId: 'old-traces' });
    try {
      await old.remember('Fixture conversation.', { type: 'episodic', scope: 'conversation', scopeId: subjectKey });
    } finally {
      await old.close();
    }
    const pageBrain = await Brain.openSqlite(filePath, { brainId: 'old-pages' });
    try {
      await orphanPage(pageBrain);
    } finally {
      await pageBrain.close();
    }

    const lease = await openWikiStore({ store: { path: filePath }, wikiBrainId: 'new-brain' });
    try {
      await expect(checkStranded(lease)).rejects.toMatchObject({
        name: 'WikiMemoryError',
        code: 'WIKI_BRAIN_STRANDED',
        message: expect.stringMatching(/old-pages.*old-traces/s),
      });
      expect(refusals()).toEqual([expect.objectContaining({ code: 'WIKI_BRAIN_STRANDED' })]);
      expect(JSON.stringify(refusals())).not.toMatch(/old-pages|old-traces|new-brain/);
    } finally {
      await lease.close();
    }
  });

  it('supplies both settings when the stranded Brain is assigned to cognition', async () => {
    const filePath = join(await folder(), 'memory.sqlite');
    const old = await Brain.openSqlite(filePath, { brainId: 'old-wiki' });
    try {
      await orphanPage(old);
    } finally {
      await old.close();
    }
    const open = (wikiBrainId: string, cognitiveBrainId: string) =>
      openWikiStore({ store: { path: filePath }, wikiBrainId, cognitiveBrainId });

    const taken = await open('new-wiki', 'old-wiki');
    try {
      await expect(checkStranded(taken)).rejects.toMatchObject({
        code: 'WIKI_BRAIN_STRANDED',
        message: expect.stringMatching(/wiki\.store\.brainId.*learning\.agentKey/s),
      });
    } finally {
      await taken.close();
    }
    await expect(open('old-wiki', 'old-wiki')).rejects.toMatchObject({ code: 'WIKI_BRAIN_COLLISION' });

    const distinct = await open('new-wiki', 'new-cognitive');
    try {
      await expect(checkStranded(distinct)).rejects.toMatchObject({ code: 'WIKI_BRAIN_STRANDED' });
    } finally {
      await distinct.close();
    }
    const inPlace = await open('old-wiki', 'new-cognitive');
    try {
      await expect(checkStranded(inPlace)).resolves.toBeUndefined();
    } finally {
      await inPlace.close();
    }
  });

  it('shares concurrent leases and path aliases until the last owner closes', async () => {
    const dir = await folder();
    const filePath = join(dir, 'memory.sqlite');
    const aliasDir = join(await folder(), 'alias');
    await symlink(dir, aliasDir, 'dir');
    const [first, second] = await Promise.all([
      openWikiStore({ store: { path: filePath }, wikiBrainId: 'wiki-1', cognitiveBrainId: 'cog-1' }),
      openWikiStore({ store: { path: join(aliasDir, 'memory.sqlite') }, wikiBrainId: 'wiki-1' }),
    ]);
    try {
      expect(first.ownership).toBe('owned');
      expect(first.wikiBrain.adapter).toBe(first.cognitiveBrain!.adapter);
      expect(first.adapter).toBe(second.adapter);
      expect(first.key).toBe(second.key);
      const cognitive = await openAgentMemoryBrain({ path: filePath }, 'cog-1', first);
      expect(cognitive.brain).toBe(first.cognitiveBrain);
      await cognitive.close();

      await first.close();
      await first.close();
      expect(await second.adapter.get('SELECT 1 AS one')).toEqual({ one: 1 });
    } finally {
      await first.close();
      await second.close();
    }
    await expect(second.adapter.get('SELECT 1 AS one')).rejects.toThrow();
  });

  it('refuses a second sql.js adapter writing the same file', async () => {
    const filePath = join(await folder(), 'memory.sqlite');
    const first = await resolveStorageAdapter({ filePath, priority: ['sqljs'], quiet: true });
    const second = await resolveStorageAdapter({ filePath, priority: ['sqljs'], quiet: true });
    try {
      const lease = await openWikiStore({ store: { adapter: first }, wikiBrainId: 'wiki' });
      try {
        await expect(openWikiStore({ store: { adapter: second }, wikiBrainId: 'wiki' })).rejects.toMatchObject({
          code: 'WIKI_STORE_INVALID',
        });
      } finally {
        await lease.close();
      }
      expect(await first.get('SELECT 1 AS one')).toEqual({ one: 1 });
      expect(await second.get('SELECT 1 AS one')).toEqual({ one: 1 });
    } finally {
      await second.close();
      await first.close();
    }
  });

  it('reopens a prefixed wiki through the SQLite path lease', async () => {
    const path = join(await folder(), 'prefixed.sqlite');
    const existing = await Brain.openSqlite(path, { brainId: 'old-wiki', tablePrefix: 'agentos_brain_' });
    try {
      await orphanPage(existing);
    } finally {
      await existing.close();
    }
    const lease = await openWikiStore({ store: { path }, wikiBrainId: 'new-wiki' });
    try {
      expect(lease.wikiBrain.tablePrefix).toBe('agentos_brain_');
      await expect(checkStranded(lease)).rejects.toMatchObject({ code: 'WIKI_BRAIN_STRANDED' });
    } finally {
      await lease.close();
    }
  });

  it.each(['', 'agentos_brain_'])(
    'refuses stranded pages without closing a borrowed SQLite adapter with prefix %j',
    async (tablePrefix) => {
      const filePath = join(await folder(), 'memory.sqlite');
      const adapter = await resolveStorageAdapter({ filePath, priority: ['better-sqlite3'], quiet: true });
      try {
        await checkBorrowed(adapter, tablePrefix);
      } finally {
        await adapter.close();
      }
    },
  );
});

async function checkBorrowed(adapter: StorageAdapter, tablePrefix: string): Promise<void> {
  const old = await Brain.openWithAdapter(adapter, { brainId: 'old-brain', tablePrefix });
  await orphanPage(old);
  const lease = await openWikiStore({ store: { adapter }, wikiBrainId: 'new-brain' });
  try {
    expect(lease.ownership).toBe('borrowed');
    expect(lease.adapter).toBe(adapter);
    const memory = await Memory.fromBrain(lease.wikiBrain);
    await memory.close();
    expect(await adapter.get('SELECT 1 AS one')).toEqual({ one: 1 });
    await expect(checkStranded(lease)).rejects.toMatchObject({ code: 'WIKI_BRAIN_STRANDED' });
  } finally {
    await lease.close();
  }
  expect(await adapter.get('SELECT 1 AS one')).toEqual({ one: 1 });
}

const POSTGRES_URL = process.env.AGENTOS_TEST_POSTGRES_URL;
it.skipIf(!POSTGRES_URL).each(['', 'agentos_brain_'])(
  'refuses stranded pages without closing a borrowed PostgreSQL adapter with prefix %j',
  async (tablePrefix) => {
    const segment = 'wiki_brain_' + randomUUID().replaceAll('-', '');
    const adapter = createPostgresAdapter({ connectionString: POSTGRES_URL!, segment, typeParsers: { int8: 'number' } });
    const admin = createPostgresAdapter({ connectionString: POSTGRES_URL! });
    try {
      await adapter.open();
      await checkBorrowed(adapter, tablePrefix);
    } finally {
      await adapter.close();
      await admin.open();
      try {
        await admin.exec('DROP SCHEMA IF EXISTS "' + segment + '" CASCADE');
      } finally {
        await admin.close();
      }
    }
  },
);
