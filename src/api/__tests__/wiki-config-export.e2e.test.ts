import { resolveStorageAdapter, type StorageAdapter } from '@framers/sql-storage-adapter';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import YAML from 'yaml';
import { resetLoggerFactory, setLogger } from '../../core/logging/loggerFactory.js';
import { globalLLMProviderHealth } from '../../core/safety/LLMProviderHealthRegistry.js';
import { exportAgentConfigYAML, importAgentFromJSON } from '../agentExport.js';
import { exportAgentConfig, exportAgentConfigJSON } from '../agentExportCore.js';
import { souledAgent, type SouledAgent, type SouledAgentOptions } from '../souledAgent.js';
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

function exportsOf(handle: SouledAgent, redactSecrets: boolean) {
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
});
