/**
 * No default names an OpenAI text model that OpenAI has shut down or is about to. A call that takes such a default answers
 * 404 on OpenAI's own API from the shutdown day on, whoever makes it.
 *
 * The test reads the source, since a default is a string wherever it is written: a table, a `??` or `||` fallback, a
 * persona definition, a runnable example. Every string that is exactly such a model id, bare or behind a provider or
 * vendor prefix, fails, save in the places {@link ALLOWED} names. A comment is not a string and is not read, and
 * neither is an id inside a longer text.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { PROVIDER_DEFAULTS } from '../api/runtime/provider-defaults.js';
import { DEFAULT_EMERGENT_CONFIG } from '../cognition/emergent/types.js';
import { DEFAULT_ROLLING_SUMMARY_COMPACTION_CONFIG } from '../core/conversation/RollingSummaryCompactor.js';
import { openAIModelShutdown } from '../core/llm/providers/implementations/openaiRetirements.js';

/** The day OpenAI's deprecations page was last read for the shutdown table. Move it when the page is read again. */
const READ_ON = '2026-12-24';
/** How long before its shutdown day a model may no longer be a default. */
const NOTICE_DAYS = 60;

const horizon = new Date(Date.parse(`${READ_ON}T00:00:00Z`) + NOTICE_DAYS * 86_400_000).toISOString().slice(0, 10);

/** The places that may name such a model, the ids each may name (`'any'` for a table of them), and why. */
const ALLOWED: Record<string, { ids: readonly string[] | 'any'; reason: string }> = {
  'src/core/llm/providers/implementations/openaiRetirements.ts': { ids: 'any', reason: 'the table of shutdowns itself' },
  'src/core/llm/providers/implementations/openaiPricing.ts': {
    ids: 'any',
    reason: 'prices a call to a model a caller names, and the usage record of an earlier call',
  },
  'src/core/llm/providers/openai-cache-params.ts': {
    ids: ['gpt-5', 'gpt-4.1'],
    reason: 'lists the models that take a longer prompt-cache retention, for a caller that names one',
  },
  'src/core/llm/providers/implementations/OpenAIProvider.ts': {
    ids: ['gpt-4o', 'gpt-4-turbo', 'gpt-4', 'gpt-3.5-turbo'],
    reason: "matches an id's prefix to publish the capabilities of a model OpenAI lists",
  },
  'src/core/llm/providers/implementations/OpenRouterProvider.ts': {
    ids: ['gpt-4'],
    reason: "matches part of an id to publish the capabilities of a model OpenRouter lists",
  },
  'src/core/llm/providers/implementations/RequestyProvider.ts': {
    ids: ['gpt-4'],
    reason: "matches part of an id to publish the capabilities of a model Requesty lists",
  },
  'src/core/llm/providers/implementations/OpperProvider.ts': {
    ids: ['gpt-4o', 'gpt-4o-mini'],
    reason: 'lists models Opper serves until OpenAI ends them, so a caller that names one keeps reaching Opper',
  },
  'src/core/llm/IPromptEngine.ts': { ids: ['gpt-3.5-turbo', 'gpt-4'], reason: 'names a rule for estimating tokens, not a model to call' },
  'src/core/llm/PromptEngine.ts': { ids: ['gpt-4'], reason: 'picks the rule for estimating tokens' },
  'src/core/config/AgentOSConfig.ts': { ids: ['gpt-3.5-turbo'], reason: 'names the rule for estimating tokens' },
  'src/api/gmi.ts': { ids: ['gpt-3.5-turbo'], reason: 'names the rule for estimating tokens' },
  'src/orchestration/pipeline/memory/reader-router.ts': {
    ids: ['gpt-4o', 'gpt-5', 'gpt-5-mini'],
    reason: 'records which model won each category of calibrated runs; the host maps a tier to a model',
  },
  'src/api/runtime/strategies/hierarchical.ts': {
    ids: ['gpt-4o-mini'],
    reason: 'sends a judge model a caller still names to OpenAI',
  },
};

/**
 * The shut-down or ending OpenAI model `text` names, without the provider, vendor or routing suffix around it
 * (`openrouter:openai/gpt-4o:free`); undefined when `text` is not a model id or names another model.
 */
function endingModel(text: string): string | undefined {
  if (/\s/.test(text)) return undefined;
  return text.toLowerCase().split(/[/:]/).find((id) => {
    const row = openAIModelShutdown(id);
    return row !== undefined && (row.state === 'shut-down' || (row.shutdownOn !== undefined && row.shutdownOn <= horizon));
  });
}

/** The TypeScript, JavaScript and JSON files under `dir` that are not tests. */
function* files(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory() && entry.name !== '__tests__' && entry.name !== 'node_modules') yield* files(path);
    if (entry.isFile() && /\.(?:[cm]?[jt]sx?|json)$/.test(entry.name)
      && !/\.(?:d|test|spec)\.[cm]?[jt]sx?$/.test(entry.name)) yield path;
  }
}

/** Every string `source` holds, comments left out: its literals and property names, or a JSON file's values. */
function stringsOf(path: string, source: string): string[] {
  const strings: string[] = [];
  if (path.endsWith('.json')) {
    JSON.parse(source, (_key, value: unknown) => {
      if (typeof value === 'string') strings.push(value);
      return value;
    });
    return strings;
  }
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node)) strings.push(node.text);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true));
  return strings;
}

/** The ending models `source` names, each once. */
function endingModelsIn(path: string, source: string): string[] {
  return [...new Set(stringsOf(path, source).map(endingModel).filter((id): id is string => id !== undefined))];
}

/** Every file of the package and its examples that names an ending model, with the models it names. */
const named = new Map<string, string[]>();
for (const file of [...files('src'), ...files('examples')]) {
  const path = file.split(/[/\\]/).join(posix.sep);
  const ids = endingModelsIn(path, readFileSync(file, 'utf8'));
  if (ids.length > 0) named.set(path, ids);
}

describe('defaults and OpenAI model shutdowns', () => {
  it.each([
    ['a fallback', "const model = config.model ?? 'gpt-4o';", ['gpt-4o']],
    ['a gateway id in a table', "const defaults = { router: { text: 'openai/gpt-4o-mini' } };", ['gpt-4o-mini']],
    ['a gateway id with a routing suffix', "const model = 'openrouter:openai/gpt-4o:free';", ['gpt-4o']],
    ['a provider:model string in a template', 'const judge = `openai:gpt-4.1`;', ['gpt-4.1']],
    ['a dated snapshot', "const model = 'gpt-4.1-mini-2025-04-14';", ['gpt-4.1-mini-2025-04-14']],
    ['a model already shut down', "const model = 'o4-mini';", ['o4-mini']],
  ])('finds %s', (_label, source, expected) => {
    expect(endingModelsIn('src/example.ts', source)).toEqual(expected);
  });

  it('passes a current model, a comment, a longer text and a model that ends after the notice period', () => {
    const source = [
      "// const model = 'gpt-4o';",
      "const small = 'gpt-6-luna';",
      "const hint = 'Name a model such as openai/gpt-4o.';",
      // OpenAI ends gpt-5.1 on 2027-04-01.
      "const later = 'gpt-5.1';",
    ].join('\n');
    expect(endingModelsIn('src/example.ts', source)).toEqual([]);
  });

  it('names no OpenAI model that is shut down or within 60 days of it, outside the places that must', () => {
    const violations: string[] = [];
    for (const [path, ids] of named) {
      const allowed = ALLOWED[path]?.ids;
      if (allowed === 'any') continue;
      for (const id of ids) if (!allowed?.includes(id)) violations.push(`${path}: ${id}`);
    }
    expect(violations.sort()).toEqual([]);
  });

  it('allows no place that no longer names such a model', () => {
    const stale: string[] = [];
    for (const [path, { ids }] of Object.entries(ALLOWED)) {
      if (!named.has(path)) stale.push(path);
      else if (ids !== 'any') for (const id of ids) if (!named.get(path)!.includes(id)) stale.push(`${path}: ${id}`);
    }
    expect(stale).toEqual([]);
  });

  it('resolves every exported default table to a model that is served past the notice period', () => {
    const defaults = [
      ...Object.entries(PROVIDER_DEFAULTS).flatMap(([provider, { text, cheap }]) => [
        [`${provider}.text`, text],
        [`${provider}.cheap`, cheap],
      ]),
      ['emergent.judgeModel', DEFAULT_EMERGENT_CONFIG.judgeModel],
      ['emergent.promotionJudgeModel', DEFAULT_EMERGENT_CONFIG.promotionJudgeModel],
      ['rollingSummary.modelId', DEFAULT_ROLLING_SUMMARY_COMPACTION_CONFIG.modelId],
    ];
    const ending = defaults.filter(([, model]) => model !== undefined && endingModel(model) !== undefined);
    expect(ending).toEqual([]);
  });
});
