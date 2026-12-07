import { resolveStorageAdapter, type StorageAdapter } from '@framers/sql-storage-adapter';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import YAML from 'yaml';
import { resetLoggerFactory, setLogger } from '../../core/logging/loggerFactory.js';
import { globalLLMProviderHealth } from '../../core/safety/LLMProviderHealthRegistry.js';
import { agency } from '../agency.js';
import { agent } from '../agent.js';
import { exportAgentConfigYAML, importAgent, importAgentFromJSON, importAgentFromYAML } from '../agentExport.js';
import { exportAgentConfig, exportAgentConfigJSON } from '../agentExportCore.js';
import { souledAgent, type SouledAgent, type SouledAgentOptions } from '../souledAgent.js';
import type { Agent } from '../types.js';
import { script } from './helpers/stubProviders.js';

vi.mock('../../core/llm/providers/implementations/OpenAIProvider', async () => ({
  OpenAIProvider: (await import('./helpers/stubProviders.js')).stubProviderClass('openai'),
}));

const KEY = 'fixture-tombstone-key-231';
const PREVIOUS_KEY_TEXT = 'fixture-tombstone-key-109';
const USER = 'fixture-user-452';
const marker = (name: string) => ({ '<<instance>>': name });
const opened: SouledAgent[] = [];
const adapters: StorageAdapter[] = [];
let directory: string;
let logs: Record<string, unknown>[];
let serial = 0;

beforeEach(() => {
  globalLLMProviderHealth.reset();
  directory = mkdtempSync(join(tmpdir(), 'wiki-config-'));
  writeFileSync(join(directory, 'SOUL.md'), '---\nname: Fixture\nagentId: fixture\n---\nA config fixture.\n');
  logs = [];
  setLogger(pino({ level: 'debug', base: undefined }, { write: (line) => { logs.push(JSON.parse(line)); } }));
});

afterEach(async () => {
  while (opened.length) await opened.pop()!.close();
  while (adapters.length) await adapters.pop()!.close();
  resetLoggerFactory();
  rmSync(directory, { force: true, recursive: true });
});

function fixture() {
  const apiKey = `config-fixture-${++serial}`;
  const provider = script('openai', apiKey, { whole: true, replies: [] });
  const options: SouledAgentOptions = {
    provider: 'openai',
    model: 'stub-model',
    apiKey,
    fallbackProviders: [],
    soul: directory,
    tombstoneKey: { current: KEY, previous: [new TextEncoder().encode(PREVIOUS_KEY_TEXT)] },
  };
  return { options, provider };
}

async function open(options: SouledAgentOptions): Promise<SouledAgent> {
  const handle = await souledAgent(options);
  opened.push(handle);
  return handle;
}

function exportsOf(handle: Agent, redactSecrets: boolean) {
  const options = { redactSecrets };
  const object = exportAgentConfig(handle, undefined, options);
  const json = exportAgentConfigJSON(handle, undefined, options);
  const yaml = exportAgentConfigYAML(handle, undefined, options);
  return {
    configs: [object.config, JSON.parse(json).config, YAML.parse(yaml).config] as Record<string, unknown>[],
    serialized: [JSON.stringify(object), json, yaml],
  };
}

describe('config export of a protected folder preset', () => {
  it('emits portable protection markers in every format and rejects import without supplied values', async () => {
    const { options, provider } = fixture();
    const handle = await open({
      ...options,
      screen: async (text) => text,
      memoryPolicy: () => ({ longTerm: 'compiled' }),
      sharedMemory: { as: USER, reason: 'one-persons-machine' },
      legacyMemory: { attributeTo: USER, reason: 'one-persons-machine' },
    });

    for (const redactSecrets of [true, false]) {
      const { configs, serialized } = exportsOf(handle, redactSecrets);
      for (const config of configs) {
        expect(config.tombstoneKey).toEqual(marker('WikiTombstoneKey'));
        expect(config.screen).toEqual(marker('WikiScreen'));
        expect(config.memoryPolicy).toEqual(marker('WikiMemoryPolicy'));
        expect(config.sharedMemory).toEqual({ as: marker('WikiUserId'), reason: 'one-persons-machine' });
        expect(config.legacyMemory).toEqual({ attributeTo: marker('WikiUserId'), reason: 'one-persons-machine' });
      }
      for (const text of serialized) {
        expect(text).not.toContain(KEY);
        expect(text).not.toContain(PREVIOUS_KEY_TEXT);
        expect(text).not.toContain(USER);
      }
    }

    const beforeImport = provider.seen.length;
    expect(() => importAgentFromJSON(exportAgentConfigJSON(handle))).toThrow(expect.objectContaining({
      name: 'WikiMemoryError',
      code: 'WIKI_REQUIRED_VALUE',
      message: expect.stringContaining('/config/tombstoneKey'),
    }));
    expect(provider.seen).toHaveLength(beforeImport);
    expect(logs.filter(({ event }) => event === 'memory.wiki_config_refused')).toEqual([
      expect.objectContaining({ code: 'WIKI_REQUIRED_VALUE' }),
    ]);
  });

  it('marks protected settings from frozen options without modifying them', async () => {
    const { options } = fixture();
    const frozen = Object.freeze({
      ...options,
      tombstoneKey: KEY,
      sharedMemory: Object.freeze({ as: USER, reason: 'one-persons-machine' as const }),
    });
    const handle = await open(frozen);

    for (const redactSecrets of [true, false]) {
      for (const config of exportsOf(handle, redactSecrets).configs) {
        expect(config.tombstoneKey).toEqual(marker('WikiTombstoneKey'));
        expect(config.sharedMemory).toEqual({ as: marker('WikiUserId'), reason: 'one-persons-machine' });
      }
    }
    expect(frozen.tombstoneKey).toBe(KEY);
    expect(frozen.sharedMemory.as).toBe(USER);
  });

  it('represents both borrowed ledger-side adapters as markers', async () => {
    const { options } = fixture();
    const primary = await resolveStorageAdapter({ filePath: join(directory, 'host.sqlite'), priority: ['better-sqlite3'], quiet: true });
    adapters.push(primary);
    const copy = await resolveStorageAdapter({ filePath: join(directory, 'host-copy.sqlite'), priority: ['better-sqlite3'], quiet: true });
    adapters.push(copy);
    const handle = await open({
      ...options,
      retention: { traces: 'until-deletion' },
      soulStore: { adapter: primary },
      tombstoneCopy: { adapter: copy },
    });

    for (const redactSecrets of [true, false]) {
      for (const config of exportsOf(handle, redactSecrets).configs) {
        expect(config.soulStore).toEqual({ adapter: marker('StorageAdapter') });
        expect(config.tombstoneCopy).toEqual({ adapter: marker('StorageAdapter') });
      }
    }
  });

  it('exports the protections installed at construction after the caller edits its options', async () => {
    const { options } = fixture();
    const copy = await resolveStorageAdapter({ filePath: join(directory, 'mutable-copy.sqlite'), priority: ['better-sqlite3'], quiet: true });
    adapters.push(copy);
    const tombstoneCopy = { adapter: copy };
    const preset: SouledAgentOptions = { ...options, tombstoneCopy, screen: async (text) => text };
    const handle = await open(preset);

    delete preset.screen;
    Reflect.deleteProperty(tombstoneCopy, 'adapter');

    for (const redactSecrets of [true, false]) {
      for (const config of exportsOf(handle, redactSecrets).configs) {
        expect(config).toMatchObject({
          screen: marker('WikiScreen'),
          tombstoneCopy: { adapter: marker('StorageAdapter') },
        });
      }
    }
  });

  it('rejects preset settings in the synchronous importer after all marked values are supplied', async () => {
    const { options, provider } = fixture();
    const handle = await open(options);
    const values = { '/config/tombstoneKey': options.tombstoneKey };
    const callsBeforeImport = provider.seen.length;

    for (const run of [
      () => importAgent(exportAgentConfig(handle), { values }),
      () => importAgentFromJSON(exportAgentConfigJSON(handle), { values }),
      () => importAgentFromYAML(exportAgentConfigYAML(handle), { values }),
    ]) {
      expect(run).toThrow(expect.objectContaining({ name: 'WikiMemoryError', code: 'WIKI_RUNTIME_UNSUPPORTED' }));
    }
    expect(provider.seen).toHaveLength(callsBeforeImport);
    expect(logs.filter(({ event }) => event === 'memory.wiki_config_refused').map(({ code }) => code)).toEqual([
      'WIKI_RUNTIME_UNSUPPORTED', 'WIKI_RUNTIME_UNSUPPORTED', 'WIKI_RUNTIME_UNSUPPORTED',
    ]);
  });

  it('rejects folder preset exports even when the host uses all default memory settings', async () => {
    const { options } = fixture();
    const handle = await open({ ...options, runtime: 'legacy', tombstoneKey: undefined });

    for (const run of [
      () => importAgent(exportAgentConfig(handle)),
      () => importAgentFromJSON(exportAgentConfigJSON(handle)),
      () => importAgentFromYAML(exportAgentConfigYAML(handle)),
    ]) {
      expect(run).toThrow(expect.objectContaining({ name: 'WikiMemoryError', code: 'WIKI_RUNTIME_UNSUPPORTED' }));
    }
  });

  it('writes a marker without invoking the protected accessor or serializing its value', async () => {
    const { options } = fixture();
    const serializeKey = vi.fn(() => KEY);
    const key = Object.assign(new TextEncoder().encode(KEY), { toJSON: serializeKey });
    const readKey = vi.fn(() => key);
    Object.defineProperty(options, 'tombstoneKey', { get: readKey, enumerable: true, configurable: true });
    const handle = await open(options);

    for (const redactSecrets of [true, false]) {
      for (const config of exportsOf(handle, redactSecrets).configs) {
        expect(config.tombstoneKey).toEqual(marker('WikiTombstoneKey'));
      }
    }
    // Construction reads the key once to open the ledger. Capturing and exporting its marker do not read it.
    expect(readKey).toHaveBeenCalledTimes(1);
    expect(serializeKey).not.toHaveBeenCalled();
  });

  it.each(['value', 'getter'])('protects duplicate roster settings for a %s seat', async (form) => {
    const { options } = fixture();
    const seat = { provider: 'openai' as const, model: 'stub-model', apiKey: options.apiKey, tombstoneKey: KEY };
    const roster = form === 'value' ? { 'fixture/seat': seat } : { get 'fixture/seat'() { return seat; } };
    const handle = agency({ agents: roster, strategy: 'sequential' });
    try {
      const expected = { 'fixture/seat': { tombstoneKey: marker('WikiTombstoneKey') } };
      const config = exportAgentConfig(handle, undefined, { redactSecrets: false });
      expect(config.config).toMatchObject({ agents: expected });
      expect(config.agents).toMatchObject(expected);
      const json = exportAgentConfigJSON(handle, undefined, { redactSecrets: false });
      expect(json).not.toContain(KEY);
      expect(() => importAgentFromJSON(json)).toThrow(expect.objectContaining({
        code: 'WIKI_REQUIRED_VALUE',
        message: expect.stringContaining('/agents/fixture~1seat/tombstoneKey'),
      }));
    } finally {
      await handle.close();
    }
  });

  it.each(['seat', 'roster'])('exports the constructed roster when the %s accessor changes', async (accessor) => {
    const { options } = fixture();
    const configuredSeat = { provider: 'openai' as const, model: 'stub-model', apiKey: options.apiKey };
    let currentSeat: typeof configuredSeat & { tombstoneKey?: string } = configuredSeat;
    const readSeat = vi.fn(() => currentSeat);
    const readRoster = vi.fn(() => ({ support: currentSeat }));
    const handle = accessor === 'seat'
      ? agency({ agents: { get support() { return readSeat(); } }, strategy: 'sequential' })
      : agency({ get agents() { return readRoster(); }, strategy: 'sequential' });
    try {
      currentSeat = { ...configuredSeat, tombstoneKey: KEY };
      readSeat.mockClear();
      readRoster.mockClear();
      const unredacted = { redactSecrets: false };
      const doc = exportAgentConfig(handle, undefined, unredacted);
      expect(doc.config).toMatchObject({ agents: { support: doc.agents?.support } });
      const serialized = [
        JSON.stringify(doc),
        exportAgentConfigJSON(handle, undefined, unredacted),
        exportAgentConfigYAML(handle, undefined, unredacted),
      ];
      for (const text of serialized) {
        expect(text.includes(KEY)).toBe(false);
      }
      expect(readSeat).not.toHaveBeenCalled();
      expect(readRoster).not.toHaveBeenCalled();
    } finally {
      await handle.close();
    }
  });

  it('exports the declared options without tools or providers that the preset constructs', async () => {
    const { options } = fixture();
    const handle = await open(options);
    const { serialized, configs } = exportsOf(handle, false);
    expect(configs[0]?.memoryProvider).toBeUndefined();
    for (const value of serialized) expect(value).not.toContain('read_memory_page');
  });

  it('round-trips an ordinary agent config through the synchronous importer', async () => {
    const { options } = fixture();
    const handle = agent({ provider: 'openai', model: 'stub-model', apiKey: options.apiKey, soul: directory });
    let imported: Agent | undefined;
    try {
      const config = exportAgentConfig(handle, undefined, { redactSecrets: false });
      imported = importAgent(config);
      expect(exportAgentConfig(imported, undefined, { redactSecrets: false }).config).toEqual(config.config);
      expect(logs.filter(({ event }) => event === 'memory.wiki_config_refused')).toEqual([]);
    } finally {
      await imported?.close();
      await handle.close();
    }
  });
});
