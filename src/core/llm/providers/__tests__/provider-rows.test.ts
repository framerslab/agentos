/**
 * @file provider-rows.test.ts
 * The rows are the one place that says what the library knows of a provider: every provider the manager can build has
 * a row, and no other module grows a table of key variables of its own.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PROVIDER_ROWS, fromProviderRows, providerRow, providersWhere, type ProviderRow } from '../provider-rows.js';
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

  // Written out, not read back from a list built from the rows: a changed key, address or default model is a change a
  // host sees, and fails here until it is written here too.
  it('hold what a host relies on for each text provider', () => {
    const text = Object.fromEntries(
      Object.entries(PROVIDER_ROWS as Record<string, ProviderRow>).flatMap(([id, row]) =>
        row.models?.text ? [[id, [row.keyVar, row.urlVar, row.models.text, row.models.cheap, row.models.embedding]]] : [],
      ),
    );

    expect(text).toEqual({
      minimax: ['MINIMAX_API_KEY', 'MINIMAX_BASE_URL', 'MiniMax-M3.1-Flash', 'MiniMax-M3.1-Flash', undefined],
      openai: ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'gpt-6.3-astra', 'gpt-6-luna', 'text-embedding-3-small'],
      anthropic: ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'claude-sonnet-5-5', 'claude-haiku-5-5', undefined],
      ollama: [undefined, 'OLLAMA_BASE_URL', 'llama3.2', 'llama3.2', 'nomic-embed-text'],
      openrouter: ['OPENROUTER_API_KEY', 'OPENROUTER_BASE_URL', 'openai/gpt-6-luna', 'openai/gpt-6-luna', undefined],
      requesty: ['REQUESTY_API_KEY', 'REQUESTY_BASE_URL', 'openai/gpt-6.2-sol', 'openai/gpt-6-luna', undefined],
      opper: ['OPPER_API_KEY', 'OPPER_BASE_URL', 'gpt-6.2-sol', 'gpt-6-luna', undefined],
      gemini: ['GEMINI_API_KEY', undefined, 'gemini-3.8-flash', 'gemini-3.5-flash-lite', undefined],
      'claude-code-cli': [undefined, undefined, 'claude-sonnet-5-5', 'claude-haiku-5-5', undefined],
      'gemini-cli': [undefined, undefined, 'gemini-3.5-flash', 'gemini-3.5-flash-lite', undefined],
      groq: ['GROQ_API_KEY', undefined, 'llama-3.3-70b-versatile', 'gemma2-9b-it', undefined],
      together: ['TOGETHER_API_KEY', undefined, 'meta-llama/Llama-3.3-70B-Instruct-Turbo', 'meta-llama/Llama-3.3-70B-Instruct-Turbo', undefined],
      mistral: ['MISTRAL_API_KEY', undefined, 'mistral-large-latest', 'mistral-small-latest', undefined],
      xai: ['XAI_API_KEY', undefined, 'grok-4.20-0309-non-reasoning', 'grok-4.3', undefined],
      venice: ['VENICE_API_KEY', undefined, 'z-ai-glm-5-3-flash', 'z-ai-glm-5-3-flash', undefined],
      bf16: ['BF16_API_KEY', undefined, 'deepseek/deepseek-v4.1-flash-uncensored', 'qwen/qwen4-35b-a3b-uncensored', undefined],
    });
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
