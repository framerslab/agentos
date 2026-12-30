/** Full runtime startup with a real extension manager and a stub model provider. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveStorageAdapter, type StorageAdapter } from '@framers/sql-storage-adapter';
import { AgentOS } from '../AgentOS';
import { resetLoggerFactory, setLoggerFactory, type ILogger } from '../../core/logging';
import { createCurrentDateTimeTool } from '../../core/tools/builtins/currentDateTime';
import type { ExtensionPackManifestEntry } from '../../extensions/manifest';
import { script, scripts } from './helpers/stubProviders';

vi.mock('../../core/llm/providers/implementations/OpenAIProvider', async () => ({
  OpenAIProvider: (await import('./helpers/stubProviders')).stubProviderClass('openai'),
}));

const log = { info: vi.fn(), warn: vi.fn<ILogger['warn']>(), error: vi.fn<ILogger['error']>() };
let runtime: AgentOS | undefined;
let db: StorageAdapter | undefined;

beforeEach(() => {
  script('openai', 'manifest-test');
  setLoggerFactory(() => log);
});

afterEach(async () => {
  await runtime?.shutdown();
  await db?.close();
  runtime = undefined;
  db = undefined;
  scripts.clear();
  resetLoggerFactory();
  vi.clearAllMocks();
});

/** Starts the full runtime and keeps a successful instance for teardown. */
async function start(packs: ExtensionPackManifestEntry[], logger?: ILogger, more: Partial<Parameters<typeof AgentOS.create>[0]> = {}): Promise<AgentOS> {
  runtime = await AgentOS.create({
    modelProviderManagerConfig: {
      providers: [{ providerId: 'openai', enabled: true, isDefault: true, config: { apiKey: 'manifest-test' } }],
    },
    personas: [{ id: 'test', name: 'Test', description: 'Test persona', version: '1.0.0', baseSystemPrompt: 'Hello' }],
    turnPlanning: { enabled: false },
    storageAdapter: db,
    extensionManifest: { packs },
    ...more,
  }, logger);
  return runtime;
}

describe('extension packs at startup', () => {
  const cause = Object.assign(new TypeError('private factory message'), { code: 'ECONNRESET' });
  const broken = { identifier: 'audit', factory: () => { throw cause; } };

  it('reports one optional failure without its message and keeps the other packs active', async () => {
    const tool = createCurrentDateTimeTool();
    const os = await start([
      { factory: () => ({ name: 'clock', descriptors: [{ kind: 'tool', id: tool.name, payload: tool }] }) },
      broken,
      { factory: () => ({
        name: 'guards',
        descriptors: [{ kind: 'guardrail', id: 'pii', payload: { evaluateInput: async () => null } }],
      }) },
    ]);

    expect(log.error.mock.calls).toEqual([['runtime.pack_load_failed', {
      pack: 'audit', entry: 1, reason: 'failed', type: 'TypeError', code: 'ECONNRESET',
    }]]);
    expect(await os.getToolOrchestrator().getTool(tool.name)).toBe(tool);
    expect(os.getExtensionManager().getRegistry('guardrail').getActive('pii')).toBeDefined();
  });

  it('names a required pack, keeps its cause and shuts down packs that did start', async () => {
    const onDeactivate = vi.fn(() => { throw new Error('private cleanup message'); });
    await expect(start([
      { factory: () => ({ name: 'started', descriptors: [], onDeactivate }) },
      { ...broken, required: true },
      { identifier: 'missing', module: '' },
    ])).rejects.toMatchObject({ message: expect.stringContaining('audit'), cause });
    expect(log.error.mock.calls.map(([, fields]) => fields?.pack)).toEqual(['audit', 'missing']);
    expect(onDeactivate).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith('extension.cleanup_failed', {
      stage: 'pack', type: 'Error', code: 'unknown',
    });
  });

  it('reports safe fields to the supplied logger even if a previous write threw', async () => {
    const supplied = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn().mockImplementationOnce(() => { throw new Error('logger unavailable'); }),
    };
    const unlisted = Object.assign(new Error('private message'), { name: 'PrivateError', code: 'PRIVATE_CODE' });
    await start([
      { identifier: 'missing', module: '' },
      { identifier: 'private words', factory: () => { throw unlisted; } },
    ], supplied);
    expect(supplied.error.mock.calls).toEqual([
      ['runtime.pack_load_failed', { pack: 'missing', entry: 0, reason: 'unresolved', type: 'Error', code: 'unknown' }],
      ['runtime.pack_load_failed', { pack: 'unknown', entry: 1, reason: 'failed', type: 'unknown', code: 'unknown' }],
    ]);
    expect(log.error).not.toHaveBeenCalled();
  });

  it('names a module by its file, without its folders and its query', async () => {
    await expect(start([{ module: 'file:///private/folder/missing-pack.mjs?token=private', required: true }])).rejects.toMatchObject({
      message: "Required extension pack 'missing-pack.mjs' did not load.",
    });
    expect(log.error.mock.calls.map(([, fields]) => fields?.pack)).toEqual(['missing-pack.mjs']);
  });

  it('refuses a required pack that left an item out for want of a key, and runs with an optional one', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const search = { identifier: 'search', factory: () => ({
      name: 'search',
      descriptors: [{ kind: 'tool', id: 'webSearch', payload: createCurrentDateTimeTool(), requiredSecrets: [{ id: 'manifest.test.key' }] }],
    }) };

    await expect(start([{ ...search, required: true }])).rejects.toMatchObject({
      message: expect.stringContaining('search'), cause: { message: 'The extension pack needs manifest.test.key.' },
    });
    expect(log.error.mock.calls).toEqual([['runtime.pack_load_failed', { pack: 'search', entry: 0, reason: 'missing_secret', type: 'Error', code: 'unknown' }]]);

    log.error.mockClear();
    await start([search]);
    expect(log.error).not.toHaveBeenCalled();
  });

  it("takes a failed pack's workflow out of the workflow engine", async () => {
    const os = await start([]);
    const workflow = { id: 'weekly-report', displayName: 'Weekly report', tasks: [] };
    const listed = () => os.listWorkflowDefinitions().map((definition) => definition.id);
    let seen: string[] = [];
    await expect(os.getExtensionManager().loadPackFromFactory({
      name: 'reports',
      descriptors: [
        { kind: 'workflow', id: 'weekly-report', payload: { definition: workflow } },
        { kind: 'tool', id: 'broken', payload: {}, onActivate: () => { seen = listed(); throw cause; } },
      ],
    })).rejects.toBe(cause);

    expect(seen).toContain('weekly-report');
    expect(listed()).not.toContain('weekly-report');
  });

  it('shuts down the packs that did start when a required guardrail is missing', async () => {
    const onDeactivate = vi.fn();
    await expect(start([{ factory: () => ({ name: 'started', descriptors: [], onDeactivate }) }], undefined, {
      requiredGuardrails: [{ id: 'pii', stages: ['input'], timeoutMs: 100 }],
    })).rejects.toThrow(/pii/);
    expect(onDeactivate).toHaveBeenCalledTimes(1);
  });

  it.each([{ module: '' }, { factory: () => null }])('rejects a required unresolved entry %j', async (entry) => {
    await expect(start([{ ...entry, identifier: 'redaction', required: true }])).rejects.toMatchObject({
      message: expect.stringContaining('redaction'), cause: expect.any(Error),
    });
    expect(log.error).toHaveBeenCalledTimes(1);
  });

  it('quietly skips an optional null factory, disabled entries and packs already loaded', async () => {
    const os = await start([
      { factory: async () => null },
      { ...broken, enabled: false, required: true },
      { identifier: 'audit', factory: () => ({ name: 'audit', descriptors: [] }) },
      { ...broken, required: true },
    ]);
    expect(log.error).not.toHaveBeenCalled();
    const manager = os.getExtensionManager();
    const ignored: Promise<void> = manager.loadManifest();
    await ignored;
    expect(manager.listLoadedPacks().map((pack) => pack.name)).toContain('audit');
  });

  it('leaves storage alone without a provenance pack', async () => {
    db = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3', 'sqljs'], quiet: true });
    await start([]);
    expect(log.warn.mock.calls.some(([event]) => event === 'runtime.provenance_hooks_missing')).toBe(false);
  });

  it.each([{}, { hooks: {} }])('warns when the provenance descriptor supplies no storage hooks in %j', async (result) => {
    db = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3', 'sqljs'], quiet: true });
    await start([{ factory: () => ({
      name: 'provenance',
      descriptors: [{ kind: 'provenance', id: 'provenance-system', payload: { result } }],
    }) }]);
    expect(log.warn.mock.calls.filter(([event]) => event === 'runtime.provenance_hooks_missing')).toHaveLength(1);
  });

  it('still refuses a sealed policy that leaves the conversation tables out, when the pack gives no hook to write through', async () => {
    db = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3', 'sqljs'], quiet: true });
    const storagePolicy = { mode: 'sealed', protectedTables: ['conversations', 'conversation_messages'] };
    await expect(start([{ factory: () => ({
      name: 'provenance',
      descriptors: [{ kind: 'provenance', id: 'provenance-system', payload: { result: { hooks: {} }, config: { storagePolicy } } }],
    }) }], undefined, { conversationManagerConfig: { persistenceEnabled: true, tablePrefix: 'agentos_' } })).rejects.toThrow(/agentos_conversations, agentos_conversation_messages/);
  });
});
