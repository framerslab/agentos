import { createStorageFeatures } from '@framers/sql-storage-adapter/core';
import { IndexedDbAdapter } from '@framers/sql-storage-adapter/indexeddb';
import { expect, it } from 'vitest';
import { commands } from 'vitest/browser';
import { sha256 } from '../../core/util/crossPlatformCrypto.js';
import { SqlStorageMemoryArchive } from '../SqlStorageMemoryArchive.js';

it('detects and reopens the archive namespace in an IndexedDB-backed SQLite database', async () => {
  const dist = await commands.sqlJsDist();
  const options = {
    dbName: `agentos-archive-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    sqlJsConfig: { locateFile: (file: string) => `/@fs${dist}/${file}` },
    crossTab: true,
  };
  const first = new IndexedDbAdapter(options);
  await first.open();
  try {
    await first.exec('CREATE TABLE agentos_brain_brain_meta (brain_id TEXT, key TEXT, value TEXT)');
    const archive = new SqlStorageMemoryArchive(first, createStorageFeatures(first), 'browser-brain');
    await archive.initialize();
    expect(await first.all('SELECT trace_id FROM agentos_brain_archived_traces')).toEqual([]);
    const verbatimContent = 'Archive fixture.';
    await archive.store({
      traceId: 'fixture',
      agentId: 'fixture-agent',
      verbatimContent,
      contentHash: await sha256(verbatimContent),
      traceType: 'episodic',
      emotionalContext: { valence: 0, arousal: 0, dominance: 0, intensity: 0, gmiMood: 'neutral' },
      entities: [],
      tags: [],
      createdAt: 1_760_000_000_000,
      archivedAt: 1_760_000_001_000,
      archiveReason: 'temporal_gist',
    });
  } finally {
    await first.close();
  }

  const reopened = new IndexedDbAdapter(options);
  await reopened.open();
  try {
    const archive = new SqlStorageMemoryArchive(reopened, createStorageFeatures(reopened), 'browser-brain');
    await archive.initialize();
    expect(await archive.list()).toMatchObject([{ traceId: 'fixture', archivedAt: 1_760_000_001_000 }]);
    expect(await archive.rehydrate('fixture')).toMatchObject({ verbatimContent: 'Archive fixture.' });
  } finally {
    await reopened.close();
  }
});
