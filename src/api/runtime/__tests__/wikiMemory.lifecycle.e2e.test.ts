import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { agent } from '../../agent.js';
import { generateText } from '../../generateText.js';
import { resolveModelOption, resolveProviderRoute } from '../../model.js';
import { listNamedMemoryUsers, readStoredTraceRefs } from '../../../cognition/memory/io/facade/Memory.js';
import { forgetUserMemory, reapplyTombstones, writeTombstonesTogether } from '../../../cognition/memory/io/forgetUserMemory.js';
import { correctSubjectMemory, exportSubjectMemory } from '../../../cognition/memory/io/userMemoryExport.js';
import { conversationScopeKey } from '../../../cognition/memory/retrieval/store/conversationScopeKey.js';
import { embeddingRouteOf, openAgentMemoryBrain } from '../agentCognitiveMemory.js';
import { credentialsGoWith, modelNamesAnotherProvider } from '../credentialOwner.js';
import { openFolderWiki } from '../wikiFolder.js';
import { resolveWikiMemory } from '../wikiMemory.js';

async function withFolderResolver(
  run: (
    resolved: Awaited<ReturnType<typeof resolveWikiMemory>>,
    store: Awaited<ReturnType<typeof openFolderWiki>>,
  ) => Promise<void>,
): Promise<void> {
  const memoryDir = await mkdtemp(join(tmpdir(), 'wiki-memory-lifecycle-'));
  const agentId = 'wiki-lifecycle';
  try {
    const store = await openFolderWiki({ memoryDir, agentId, namespaces: [] });
    try {
      const resolved = await resolveWikiMemory({
        agentId,
        operatorKey: conversationScopeKey(agentId, { kind: 'operator' }),
        agentOptions: { runtime: 'legacy', provider: 'openai', model: 'test-model', apiKey: 'test-key' },
        settings: { compile: false },
        store,
        waitMs: 100,
        budget: undefined,
        ledger: undefined,
        mind: undefined,
        learningConfig: undefined,
        anonymousUserIds: undefined,
        cognitiveMemoryOf: () => false,
        model: { generateText, resolveModelOption, resolveProviderRoute, credentialsGoWith, modelNamesAnotherProvider, embeddingRouteOf },
        operations: {
          openAgentMemoryBrain, listNamedMemoryUsers, readStoredTraceRefs,
          forgetUserMemory, reapplyTombstones, writeTombstonesTogether, correctSubjectMemory, exportSubjectMemory,
        },
      });
      await run(resolved, store);
    } finally {
      await store.close();
    }
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
}

it('closes an agent built during shutdown without replaying tombstones', async () => {
  await withFolderResolver(async (resolved, store) => {
    const replay = vi.spyOn(store.memory.forgotten!, 'reconcile');
    let startBuild!: () => void;
    const started = new Promise<void>((resolve) => { startBuild = resolve; });
    let finishBuild!: () => void;
    const building = new Promise<void>((resolve) => { finishBuild = resolve; });
    let closeAgent!: ReturnType<typeof vi.spyOn>;
    const opened = resolved.build(async (options) => {
      const built = agent({ ...options, runtime: 'legacy' });
      closeAgent = vi.spyOn(built, 'close');
      startBuild();
      await building;
      return built;
    });
    const rejected = expect(opened).rejects.toThrow('souledAgent: the memory store is closing');
    await Promise.race([started, opened]);
    const closing = resolved.close();
    finishBuild();
    await Promise.all([closing, rejected]);
    expect(replay).not.toHaveBeenCalled();
    expect(closeAgent).toHaveBeenCalledTimes(1);
  });
});

it('refuses a second agent build on a resolver whose first build is pending', async () => {
  await withFolderResolver(async (resolved) => {
    let finishBuild!: () => void;
    const building = new Promise<void>((resolve) => { finishBuild = resolve; });
    const first = resolved.build(async (options) => {
      await building;
      return agent({ ...options, runtime: 'legacy' });
    });
    const duplicateFactory = vi.fn(agent);
    const second = resolved.build(duplicateFactory);
    try {
      await expect(second).rejects.toThrow('souledAgent: the wiki memory resolver builds one agent');
      expect(duplicateFactory).not.toHaveBeenCalled();
    } finally {
      const settled = Promise.allSettled([first, second]);
      const closing = resolved.close();
      finishBuild();
      await Promise.all([settled, closing]);
    }
  });
});
