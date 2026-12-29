/**
 * @file provider-rows.test.ts
 * The rows are the one place that says what the library knows of a provider: every provider the manager can build has
 * a row, and no other module grows a table of key variables of its own.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PROVIDER_ROWS, fromProviderRows, providerRow, providersWhere } from '../provider-rows.js';
import { providerEnvVars } from '../../../../api/model.js';
import { PROVIDER_DEFAULTS } from '../../../../api/runtime/provider-defaults.js';

const SRC = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..', '..');

/** A module's code without its comments, in which a variable may be named freely. */
function codeOf(path: string): string {
  return readFileSync(path, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');
}

function modulesUnder(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : modulesUnder(join(folder, entry.name));
    return /\.ts$/.test(entry.name) && !/\.(test|spec|d)\.ts$/.test(entry.name) ? [join(folder, entry.name)] : [];
  });
}

describe('the provider rows', () => {
  it('have one for every provider the manager can build', () => {
    const manager = codeOf(join(SRC, 'core', 'llm', 'providers', 'AIModelProviderManager.ts'));
    const built = [...manager.matchAll(/case '([a-z0-9-]+)':/g)].map((match) => match[1]!);

    expect(built).toContain('openai');
    expect(built.filter((id) => !providerRow(id))).toEqual([]);
  });

  it('are what the key variables and the default models are read from', () => {
    for (const [id, row] of Object.entries(PROVIDER_ROWS)) {
      expect(providerEnvVars(id), id).toEqual({ key: 'keyVar' in row ? row.keyVar : undefined, url: 'urlVar' in row ? row.urlVar : undefined });
      expect(PROVIDER_DEFAULTS[id], id).toEqual('models' in row ? row.models : undefined);
    }
    expect(Object.keys(fromProviderRows((row) => row.models)).sort()).toEqual(Object.keys(PROVIDER_DEFAULTS).sort());
  });

  it('give a text provider a cheap model beside its default one', () => {
    for (const id of providersWhere((row) => Boolean(row.models?.text))) expect(providerRow(id)?.models?.cheap, id).toBeTruthy();
  });

  it('know no provider by a name every object inherits', () => {
    expect(providerRow('constructor')).toBeUndefined();
    expect(providerRow('toString')).toBeUndefined();
  });

  it('are the only table of key variables', () => {
    const keys = Object.values(fromProviderRows((row) => row.keyVar));
    // Each of these names many keys for a reason of its own; a table of what a provider is belongs in the rows.
    const reasons: Record<string, string> = {
      'core/llm/providers/provider-rows.ts': 'the rows',
      'core/config/AgentOSConfig.ts': 'the environment snapshot of AgentOS.create()',
      'api/generateText.ts': 'the fallback chain, which picks a model and an effort for each leg',
    };

    const tables = modulesUnder(SRC)
      .filter((path) => {
        const code = codeOf(path);
        return keys.filter((key) => new RegExp(`\\b${key}\\b`).test(code)).length >= 8;
      })
      .map((path) => relative(SRC, path).split(sep).join('/'));

    expect(tables.filter((path) => !(path in reasons))).toEqual([]);
    expect(tables).toContain('core/llm/providers/provider-rows.ts');
  });
});
