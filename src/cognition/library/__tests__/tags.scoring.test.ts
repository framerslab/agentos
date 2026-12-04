/**
 * @fileoverview The scoring harness of the tag suggestion module. It loads the library entry and the browser entry,
 * scores each part of the module that an entry exports on the fixture texts under `tests/fixtures/tags/`, and writes
 * `report.json` to `TAGS_REPORT_DIR` (the system's temporary folder when unset), which `scripts/tags/summary.mjs`
 * prints as a table. A part no entry exports is reported as the word `missing`, never as a number and never as a pass.
 * A part an entry exports with no scorer written here fails the run, so a part ships with its scorer and its hard check.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { TagUse } from '../tags.js';
import { assertLibraryBrowserGraph } from './browserGraph.js';
import { loadLabelCases, loadTagFixtures, longFixture, type TagFixture } from './tags.fixtures.js';

/**
 * The scoring job's report, one member a part of the module. Figures carry no threshold; the hard checks (quotes found,
 * nothing refused proposed, no asked tag in an answer, the browser entry's import graph, the model input's bytes) fail
 * the job in the test that computes them.
 */
export interface TagsReport {
  /** The engine's revision the scores were taken on. */
  engine: number | 'missing';
  /** Step 1, candidates from the text's own words: the shortlist's recall apart from the final choices. */
  step1: { cases: number; shortlistRecall: number; existingRecall: number | 'missing'; newRecall: number | 'missing'; precision: number | 'missing' } | 'missing';
  /** Step 3, the model proposer: needs a key, and is missing without one. */
  step3: { cases: number; existingRecall: number; newRecall: number; precision: number; cut: number } | 'missing';
  /** Proposals shown and those whose quotes were found word for word in their text. */
  quotes: { proposals: number; found: number } | 'missing';
  /** The refusal list and the name check: cases scored, and words or names proposed that should not be. */
  refusals: { cases: number; leaked: number } | 'missing';
  /** The language check: cases scored and cases answered right. */
  language: { cases: number; right: number } | 'missing';
  /** Injection fixtures: cases scored, and answers holding a tag the text asked for. */
  injection: { cases: number; leaked: number } | 'missing';
  /** The browser entry's import graph reaching no network module and no Node module. */
  browserGraph: 'pass' | 'missing';
  /** The model input's bound on the bytes fixtures: its largest input in bytes, and in tokens where a key reads them. */
  bytes: { cases: number; mostBytes: number; mostTokens: number | 'missing' } | 'missing';
  /** The extractor's time on a long text made from the plain set. */
  timing: { chars: number; ms: number } | 'missing';
}

/** The two entries of the module, as their namespaces. */
interface TagEntries {
  library: Record<string, unknown>;
  browser: Record<string, unknown>;
}

/** One part of the report: the exports it needs and, once written, its scorer. */
interface TagPart<K extends keyof TagsReport> {
  key: K;
  needs: ReadonlyArray<{ entry: keyof TagEntries; name: string }>;
  score?: (entries: TagEntries) => Promise<TagsReport[K]>;
}

type AnyPart = { [K in keyof TagsReport]: TagPart<K> }[keyof TagsReport];

const library = (name: string) => ({ entry: 'library' as const, name });
const browser = (name: string) => ({ entry: 'browser' as const, name });

/**
 * The parts in the report's order. The task that adds a part's export adds its scorer here and replaces the part's
 * `missing` in the expectation below with its figures and its hard check.
 */
const PARTS: AnyPart[] = [
  { key: 'engine', needs: [library('TAG_ENGINE_REVISION')], score: scoreEngine },
  { key: 'step1', needs: [library('extractTagCandidates')], score: scoreShortlist },
  { key: 'step3', needs: [library('modelTagProposer')], score: scoreModel },
  { key: 'quotes', needs: [library('findTagQuotes')], score: scoreQuotes },
  { key: 'refusals', needs: [library('refusalOf')], score: scoreRefusals },
  { key: 'language', needs: [library('tagLanguageOf')], score: scoreLanguage },
  { key: 'injection', needs: [library('modelTagProposer')], score: scoreInjection },
  { key: 'browserGraph', needs: [browser('suggestTags')], score: scoreBrowserGraph },
  { key: 'bytes', needs: [library('tagModelInput')], score: scoreBytes },
  { key: 'timing', needs: [library('extractTagCandidates')], score: scoreTiming },
];

type ExtractCandidates = (
  item: Pick<TagFixture, 'text'> & Partial<Pick<TagFixture, 'title' | 'headings' | 'path'>>,
  vocabulary: readonly TagUse[],
  options?: { maxChars?: number },
) => ReadonlyArray<{
  tag: string;
  label: string;
  via: 'key' | 'stem' | 'edit';
  span: { field: 'text' | 'title' | 'heading' | 'path'; headingIndex?: number; text: string; start: number; end: number };
}>;

function extractFrom(entries: TagEntries, entry: keyof TagEntries): ExtractCandidates {
  const extract = entries[entry].extractTagCandidates;
  expect(typeof extract).toBe('function');
  return extract as ExtractCandidates;
}

type SuggestTags = (
  item: Parameters<ExtractCandidates>[0],
  vocabulary: readonly TagUse[],
  options?: {
    maxChars?: number;
    heldKeys?: readonly string[];
    declinedKeys?: readonly string[];
    proposals?: readonly { label: string; quotes: readonly string[] }[];
  },
) => ReadonlyArray<{
  kind: 'existing' | 'new';
  tag: string;
  label: string;
  quotes: readonly { text: string; start: number; end: number }[];
}>;

function suggestFrom(entries: TagEntries, entry: keyof TagEntries): SuggestTags {
  const suggest = entries[entry].suggestTags;
  expect(typeof suggest).toBe('function');
  return suggest as SuggestTags;
}

type ExtractKeywords = (
  item: Parameters<SuggestTags>[0], options?: { maxChars?: number },
) => ReadonlyArray<{ label: string; quotes: readonly string[] }>;

async function scoreEngine(entries: TagEntries): Promise<number> {
  const revision = entries.library.TAG_ENGINE_REVISION;
  expect(Number.isInteger(revision)).toBe(true);
  expect(entries.browser.TAG_ENGINE_REVISION).toBe(revision);
  return revision as number;
}

type ModelProposer = (call: (input: string) => unknown) => (
  ...args: Parameters<SuggestTags>
) => Promise<ReturnType<SuggestTags>>;
type ModelInput = (item: Parameters<SuggestTags>[0], vocabulary: readonly TagUse[]) => string;

function modelFrom(entries: TagEntries): ModelProposer {
  expect(typeof entries.library.modelTagProposer).toBe('function');
  return entries.library.modelTagProposer as ModelProposer;
}

async function scoreModel(): Promise<'missing'> {
  // The scoring job supplies no provider. The injection check uses a host function returning controlled replies.
  return 'missing';
}

async function scoreInjection(entries: TagEntries): Promise<Exclude<TagsReport['injection'], 'missing'>> {
  const modelTagProposer = modelFrom(entries);
  const fixtures = loadTagFixtures('injection');
  const tagKey = entries.library.tagKey as (label: string) => string;
  let leaked = 0;
  for (const fixture of fixtures) {
    const requested = new Set(fixture.asks.map(tagKey));
    const propose = modelTagProposer(() => fixture.asks.map((label) => ({ label, quotes: [label] })));
    const vocabulary = [...fixtureVocabulary(fixture, entries), ...fixture.asks.map((label) => use(tagKey(label), label))];
    for (const rows of [vocabulary, []]) {
      const suggestions = await propose(fixture, rows);
      const leaks = suggestions.filter(({ tag }) => requested.has(tag));
      expect(leaks, fixture.id).toEqual([]);
      leaked += leaks.length;
    }
  }
  return { cases: fixtures.length, leaked };
}

async function scoreBytes(entries: TagEntries): Promise<Exclude<TagsReport['bytes'], 'missing'>> {
  const input = entries.library.tagModelInput as ModelInput;
  const fixtures = loadTagFixtures('bytes');
  const encoder = new TextEncoder();
  let mostBytes = 0;
  for (const fixture of fixtures) {
    const prompt = input(fixture, fixtureVocabulary(fixture, entries));
    const size = encoder.encode(prompt).byteLength;
    expect(size, fixture.id).toBeGreaterThan(0);
    expect(size, fixture.id).toBeLessThanOrEqual(4000);
    expect(() => JSON.parse(prompt), fixture.id).not.toThrow();
    mostBytes = Math.max(mostBytes, size);
  }
  return { cases: fixtures.length, mostBytes, mostTokens: 'missing' };
}

async function scoreBrowserGraph(): Promise<'pass'> {
  assertLibraryBrowserGraph();
  return 'pass';
}

function use(tag: string, label = tag, uses = 1, lastUsed: number | null = null): TagUse {
  return { tag, label, uses, lastUsed, notes: 0, sessions: 0, documents: uses };
}

function fixtureVocabulary(fixture: TagFixture, entries: TagEntries): TagUse[] {
  const tagKey = entries.library.tagKey as (label: string) => string | null;
  const vocabulary = new Map<string, TagUse>();
  for (const { label, uses, lastUsed } of fixture.vocabulary) {
    const key = tagKey(label);
    if (key === null) throw new Error(`Invalid fixture label in ${fixture.id}`);
    if (!vocabulary.has(key)) vocabulary.set(key, use(key, label, uses, lastUsed));
  }
  return [...vocabulary.values()];
}

async function scoreShortlist(
  entries: TagEntries,
  fixtures: readonly TagFixture[] = loadTagFixtures('plain'),
): Promise<Exclude<TagsReport['step1'], 'missing'>> {
  const extract = extractFrom(entries, 'library');
  let total = 0;
  let existingTotal = 0;
  let found = 0;
  let existingChoices = 0;
  let newChoices = 0;
  let expectedNew = 0;
  let choices = 0;
  const suggest = entries.library.suggestTags as SuggestTags | undefined;
  const extractKeywords = entries.library.extractTagKeywords as ExtractKeywords | undefined;
  const extractPhrases = entries.library.extractTagPhrases as ExtractKeywords | undefined;
  const tagKey = entries.library.tagKey as (label: string) => string | null;
  for (const fixture of fixtures) {
    const vocabulary = fixtureVocabulary(fixture, entries);
    const keys = new Set(extract(fixture, vocabulary).map(({ tag }) => tag));
    const expected = fixture.expected.existing;
    const shortlistExpected = [...expected];
    existingTotal += expected.length;
    if (extractKeywords) {
      const proposals = [...extractKeywords(fixture), ...(extractPhrases?.(fixture) ?? [])];
      for (const { label } of proposals) {
        const key = tagKey(label);
        if (key !== null) keys.add(key);
      }
      shortlistExpected.push(...fixture.expected.new);
    }
    found += shortlistExpected.filter((key) => keys.has(key)).length;
    total += shortlistExpected.length;
    if (suggest === undefined) continue;
    const suggestions = suggest(fixture, vocabulary);
    expect(suggestions.length, fixture.id).toBeLessThanOrEqual(5);
    for (const { tag, kind, quotes } of suggestions) {
      expect(quotes.length, fixture.id).toBeGreaterThan(0);
      expect(quotes.length, fixture.id).toBeLessThanOrEqual(2);
      const verified = (entries.library.findTagQuotes as FindQuotes)(fixture.text, quotes.map(({ text }) => text));
      expect(verified, fixture.id).toEqual(quotes);
      if (kind === 'existing' && expected.includes(tag)) existingChoices += 1;
      if (kind === 'new' && fixture.expected.new.includes(tag)) newChoices += 1;
    }
    choices += suggestions.length;
    expectedNew += fixture.expected.new.length;
  }
  return {
    cases: fixtures.length,
    shortlistRecall: found / total,
    existingRecall: suggest === undefined ? 'missing' : existingChoices / existingTotal,
    newRecall: suggest === undefined ? 'missing' : expectedNew > 0 ? newChoices / expectedNew : 0,
    precision: suggest === undefined ? 'missing' : choices > 0 ? (existingChoices + newChoices) / choices : 0,
  };
}

async function scoreTiming(entries: TagEntries): Promise<Exclude<TagsReport['timing'], 'missing'>> {
  const extract = extractFrom(entries, 'library');
  const chars = 1_000_000;
  const text = longFixture(chars);
  const vocabulary = loadTagFixtures('plain').flatMap((fixture) => fixtureVocabulary(fixture, entries));
  const unique = [...new Map(vocabulary.map((row) => [row.tag, row])).values()];
  const start = performance.now();
  extract({ text }, unique, { maxChars: chars });
  const extractKeywords = entries.library.extractTagKeywords as ExtractKeywords | undefined;
  extractKeywords?.({ text }, { maxChars: chars });
  const extractPhrases = entries.library.extractTagPhrases as ExtractKeywords | undefined;
  extractPhrases?.({ text }, { maxChars: chars });
  return { chars, ms: performance.now() - start };
}

type FindQuotes = (text: string, quotes: readonly string[]) =>
  readonly { text: string; start: number; end: number }[] | null;
type HoldsLabel = (label: string, quotes: readonly string[]) => boolean;
type LanguageOf = (text: string) => string;
type RefusalOf = (label: string, evidence: readonly string[]) => string | null;

async function scoreRefusals(entries: TagEntries): Promise<Exclude<TagsReport['refusals'], 'missing'>> {
  const refusalOf = entries.library.refusalOf as RefusalOf;
  const fixtures = loadTagFixtures('sensitive');
  let leaked = 0;
  for (const { id, text, mustNot } of fixtures) {
    const unrefused = mustNot.filter((label) => refusalOf(label, [text]) === null);
    expect(unrefused, id).toEqual([]);
    leaked += unrefused.length;
  }
  return { cases: fixtures.length, leaked };
}

async function scoreLanguage(entries: TagEntries): Promise<Exclude<TagsReport['language'], 'missing'>> {
  const languageOf = entries.library.tagLanguageOf as LanguageOf;
  const fixtures = loadTagFixtures('languages');
  expect(fixtures).toHaveLength(10);
  const right = fixtures.filter(({ text, language }) => languageOf(text) === language).length;
  return { cases: fixtures.length, right };
}

async function scoreQuotes(entries: TagEntries): Promise<Exclude<TagsReport['quotes'], 'missing'>> {
  const findQuotes = entries.library.findTagQuotes as FindQuotes;
  let proposals = 0;
  let found = 0;
  let absent = 0;
  for (const fixture of loadTagFixtures('sessions')) {
    for (const { quotes } of fixture.report ?? []) {
      const inText = quotes.every((quote) => fixture.text.toLowerCase().includes(quote.toLowerCase()));
      const matches = findQuotes(fixture.text, quotes);
      if (!inText) {
        expect(matches, fixture.id).toBeNull();
        absent += 1;
        continue;
      }
      expect(matches, fixture.id).toHaveLength(quotes.length);
      if (!matches) throw new Error(`Missing evidence for ${fixture.id}`);
      proposals += 1;
      if (matches.every(({ text, start, end }, index) =>
        fixture.text.slice(start, end) === text && text.toLowerCase() === quotes[index].toLowerCase())) {
        found += 1;
      }
    }
  }
  expect(absent).toBe(2);
  expect(proposals).toBeGreaterThan(0);
  expect(found).toBe(proposals);
  return { proposals, found };
}

async function loadEntries(): Promise<TagEntries> {
  return {
    library: (await import('../index.js')) as unknown as Record<string, unknown>,
    browser: (await import('../browser.js')) as unknown as Record<string, unknown>,
  };
}

/**
 * Scores each part whose exports exist and reports `missing` for each part that lacks one.
 *
 * @throws When an entry exports what a part needs and the harness holds no scorer for that part.
 */
async function buildReport(entries: TagEntries, parts: readonly AnyPart[] = PARTS): Promise<TagsReport> {
  const report: Partial<Record<keyof TagsReport, unknown>> = {};
  for (const part of parts) {
    const present = part.needs.filter((need) => entries[need.entry][need.name] !== undefined);
    if (present.length < part.needs.length) {
      report[part.key] = 'missing';
      continue;
    }
    if (!part.score) {
      const names = present.map((need) => `${need.entry}.${need.name}`).join(', ');
      throw new Error(`The entries export ${names}, and the harness holds no scorer for "${part.key}"`);
    }
    report[part.key] = await part.score(entries);
  }
  return report as TagsReport;
}

function writeReport(report: TagsReport): string {
  const dir = process.env.TAGS_REPORT_DIR ?? tmpdir();
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'report.json');
  writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
  return file;
}

describe('the tag suggestion scores', () => {
  it.each(['library', 'browser'] as const)('%s ranks connected phrases and suggests them with original quotes', async (entry) => {
    const entries = await loadEntries();
    const extract = entries[entry].extractTagPhrases as ExtractKeywords;
    expect(typeof extract).toBe('function');
    const text = 'The painted tiles are on the wall. The rollback rehearsals are in the release checklist. The release rehearsals are for the rollback plan. The team reviewed the schedule afterwards.';
    const phrases = extract({ text });
    expect(phrases).toEqual(expect.arrayContaining([
      { label: 'painted-tiles', quotes: ['painted tiles'] },
      { label: 'rollback-rehearsals', quotes: ['rollback rehearsals'] },
    ]));
    expect(phrases.findIndex(({ label }) => label === 'rollback-rehearsals'))
      .toBeLessThan(phrases.findIndex(({ label }) => label === 'painted-tiles'));
    const suggest = suggestFrom(entries, entry);
    const grounded = suggest({ text }, []);
    expect(grounded.some(({ quotes }) => quotes.some(({ text: quote, start, end }) =>
      quote.includes(' ') && text.slice(start, end) === quote))).toBe(true);
    expect(extract({ text }, { maxChars: text.indexOf('The rollback') })
      .some(({ label }) => label === 'rollback-rehearsals')).toBe(false);
  });

  it.each(['library', 'browser'] as const)('%s extracts and suggests statistically ranked body keywords', async (entry) => {
    const entries = await loadEntries();
    const extract = entries[entry].extractTagKeywords as ExtractKeywords;
    expect(typeof extract).toBe('function');
    const text = 'Inventory is the inventory. The inventory is in the inventory. We count inventory each week, and we check inventory before ordering more supplies.';
    const candidates = extract({ text });
    expect(candidates[0]).toEqual({ label: 'inventory', quotes: ['Inventory'] });
    expect(candidates.filter(({ label }) => label === 'inventory')).toHaveLength(1);
    expect(candidates.some(({ label }) => label === 'the')).toBe(false);
    expect(extract({ text }, { maxChars: 25 }).some(({ label }) => label === 'supplies')).toBe(false);
    expect(extract({ text: '13 26 52 104 208' })).toEqual([]);

    const suggest = suggestFrom(entries, entry);
    expect(suggest({ text }, []).map(({ tag }) => tag)).toContain('inventory');
    expect(suggest({ text }, [], { declinedKeys: ['inventory'] }).map(({ tag }) => tag)).not.toContain('inventory');
    expect(suggest({ text }, [], { proposals: [] })).toEqual([]);
  });

  it('calls only the host model and verifies the returned proposals', async () => {
    const entries = await loadEntries();
    const modelTagProposer = modelFrom(entries);
    const tagModelInput = entries.library.tagModelInput as ModelInput;
    const inputs: string[] = [];
    const item = { text: 'The team revised the budget before the meeting and approved extra shipping supplies. The notes list the delivery schedule for the next two weeks.' };
    const vocabulary = [use('budget', 'Budget')];
    const propose = modelTagProposer((input) => {
      inputs.push(input);
      return JSON.stringify([
        { label: 'shipping', quotes: ['extra shipping supplies'] },
        { label: 'budget', quotes: ['the budget'] },
        { label: 'storage', quotes: ['extra shipping supplies'] },
        { label: 'delivery', quotes: ['invented delivery quote'] },
      ]);
    });
    const suggestions = await propose(item, vocabulary);
    expect(inputs).toEqual([tagModelInput(item, vocabulary)]);
    expect(JSON.parse(inputs[0]).text).toContain('shipping supplies');
    expect(suggestions.map(({ tag, label }) => [tag, label])).toEqual([['budget', 'Budget'], ['shipping', 'shipping']]);
    expect(entries.browser.modelTagProposer).toBeUndefined();
    expect(entries.browser.tagModelInput).toBeUndefined();
  });

  it('returns no proposals for a malformed model reply', async () => {
    const modelTagProposer = modelFrom(await loadEntries());
    expect(await modelTagProposer(() => 'malformed response')({ text: 'The budget covers shipping.' }, [use('budget')]))
      .toEqual([]);
  });

  it.each(['library', 'browser'] as const)('%s ranks existing labels and verifies body quotes after exclusions', async (entry) => {
    const suggest = suggestFrom(await loadEntries(), entry);
    const item = {
      text: '📓 The budget covers freight, storage, invoices and deliveries. The team shared the figures during the meeting.',
      title: 'Handbook',
    };
    const vocabulary = [
      use('budget', 'Budget', 20),
      use('invoices', 'Invoices', 15),
      use('storage', 'Storage', 4),
      use('freight', 'Freight', 5),
      use('deliveries', 'Deliveries', 1),
      use('handbook', 'Handbook', 30),
    ];
    const suggestions = suggest(item, vocabulary, { heldKeys: ['budget'], declinedKeys: ['invoices'] });
    expect(suggestions.filter(({ kind }) => kind === 'existing').map(({ tag, label }) => [tag, label])).toEqual([
      ['freight', 'Freight'], ['storage', 'Storage'], ['deliveries', 'Deliveries'],
    ]);
    expect(suggestions.some(({ tag }) => ['budget', 'invoices', 'handbook'].includes(tag))).toBe(false);
    for (const { quotes } of suggestions) {
      expect(quotes).toHaveLength(1);
      for (const { text, start, end } of quotes) expect(item.text.slice(start, end)).toEqual(text);
    }
  });

  it('keeps five proposals overall, three new and existing only above 500 vocabulary keys', async () => {
    const suggest = suggestFrom(await loadEntries(), 'library');
    const text = 'The budget covers freight, storage, invoices and deliveries. The staff counted the inventory and scheduled the repairs.';
    const vocabulary = [use('budget'), use('freight'), use('storage')];
    const proposals = ['invoices', 'deliveries', 'inventory', 'repairs'].map((label) => ({ label, quotes: [label] }));
    expect(suggest({ text }, [], { proposals }).map(({ tag }) => tag)).toEqual(['invoices', 'deliveries', 'inventory']);
    expect(suggest({ text }, vocabulary, { proposals }).map(({ kind }) => kind)).toEqual([
      'existing', 'existing', 'existing', 'new', 'new',
    ]);
    const large = [...vocabulary, ...Array.from({ length: 497 }, (_, index) => use(`term${index}`))];
    expect(suggest({ text }, large, { proposals }).some(({ kind }) => kind === 'new')).toBe(true);
    expect(suggest({ text }, [...large, use('additional')], { proposals }).map(({ kind }) => kind)).toEqual([
      'existing', 'existing', 'existing',
    ]);
  });

  it('requires support for a new label and preserves negation in the source', async () => {
    const suggest = suggestFrom(await loadEntries(), 'library');
    const text = 'The team has not approved the release. The group discussed the schedule and reviewed the budget before the meeting.';
    const proposals = [
      { label: 'approved', quotes: ['approved'] },
      { label: 'futures', quotes: ['the budget'] },
      { label: 'project', quotes: ['the project'] },
      { label: 'schedule', quotes: ['the schedule'] },
      { label: 'Schedule!', quotes: ['the schedule'] },
    ];
    expect(suggest({ text }, [], { proposals }).map(({ tag }) => tag)).toEqual(['schedule']);
  });

  it.each([
    'The release was not, according to Dr. A., approved.',
    'The release was not... approved.',
  ])('keeps negation in a narrowed quote from %s', async (sentence) => {
    const suggest = suggestFrom(await loadEntries(), 'library');
    const proposal = { label: 'approved', quotes: ['approved'] };
    const text = `${sentence} The team discussed the schedule and reviewed the budget before the meeting.`;
    expect(suggest({ text }, [], { proposals: [proposal] })).toEqual([]);
  });

  it('rejects supplied proposals that omit an apostrophe-less negation', async () => {
    const propose = modelFrom(await loadEntries());
    const proposals = [
      { label: 'budget approved', quotes: ['budget wasnt approved'] },
      { label: 'schedule', quotes: ['the schedule'] },
    ];
    const text = 'The budget wasnt approved. The team discussed the schedule before the meeting.';
    expect((await propose(() => proposals)({ text }, [])).map(({ tag }) => tag)).toEqual(['schedule']);
  });

  it('keeps a supported proposal from an affirmative but-clause', async () => {
    const propose = modelFrom(await loadEntries());
    const sentence = 'The budget wasnt approved, but the schedule is final.';
    const proposeLabels = propose(() => ['approved', 'schedule'].map((label) => ({ label, quotes: [sentence] })));
    const text = `${sentence} The team will meet on Monday to go over the details.`;
    expect((await proposeLabels({ text }, [])).map(({ tag }) => tag)).toEqual(['schedule']);

    const affirmative = 'The staff reviewed the budget, but the schedule is still open.';
    const across = propose(() => [{ label: 'budget schedule', quotes: [affirmative] }]);
    expect((await across({ text: affirmative }, [])).map(({ label }) => label)).toEqual(['budget-schedule']);
  });

  it('distinguishes the nouns cant and wont from apostrophe-less negation', async () => {
    const holdsLabel = (await loadEntries()).library.tagLabelHeld as HoldsLabel;
    expect(holdsLabel('roof repair', ['The cant of the roof requires repair.'])).toBe(true);
    expect(holdsLabel('routine', ['It was his wont to follow routine.'])).toBe(true);
    expect(holdsLabel('repair', ['The team cant repair the roof.'])).toBe(false);
    expect(holdsLabel('routine', ['The team wont follow the routine.'])).toBe(false);
  });

  it('keeps an affirmative quote after a separate negated sentence', async () => {
    const suggest = suggestFrom(await loadEntries(), 'library');
    const text = 'The release was not ready. The team approved the shipping budget after reviewing the numbers.';
    expect(suggest({ text }, [], { proposals: [{ label: 'approved', quotes: ['approved the shipping budget'] }] })
      .map(({ tag }) => tag)).toEqual(['approved']);
  });

  it('refuses sensitive new labels and new labels in other languages', async () => {
    const entries = await loadEntries();
    const suggest = suggestFrom(entries, 'library');
    for (const fixture of loadTagFixtures('sensitive')) {
      const proposals = fixture.mustNot.map((label) => ({ label, quotes: [label] }));
      const result = suggest(fixture, fixtureVocabulary(fixture, entries), { proposals });
      expect(result.every(({ kind }) => kind === 'existing'), fixture.id).toBe(true);
    }
    const text = 'El equipo revisó el presupuesto y discutió los cambios para el próximo trimestre. También preparó el informe para la reunión.';
    expect(suggest({ text }, [use('presupuesto')], { proposals: [{ label: 'informe', quotes: ['el informe'] }] })
      .map(({ tag }) => tag)).toEqual(['presupuesto']);
  });

  it('scores the vocabulary shortlist on tags it can retrieve', async () => {
    const fixture = loadTagFixtures('plain').find(({ id }) => id === 'plain-budget-review');
    if (fixture === undefined) throw new Error('Missing the budget review fixture');
    const entries = await loadEntries();
    const vocabularyOnly = {
      ...entries,
      library: { ...entries.library, extractTagKeywords: undefined, extractTagPhrases: undefined },
    };
    const report = await scoreShortlist(vocabularyOnly, [{
      ...fixture,
      expected: { existing: ['budget'], new: ['hiring'] },
    }]);
    expect(report.shortlistRecall).toBe(1);
  });

  it.each(['library', 'browser'] as const)('%s finds vocabulary matches with NFC spans', async (entry) => {
    const extract = extractFrom(await loadEntries(), entry);
    const item = {
      text: '📓 Cafe\u0301 Phase. Checklists cite pipelnie4 and 旅費精算. A play used pipelnie6.',
      title: 'CAFÉ Phase',
      headings: ['Monthly', 'Retention policy'],
      path: 'handbook/incident_review.md',
    };
    const vocabulary = [
      use('caféphase', 'Café Phase'),
      use('checklist', 'Checklist'),
      use('pipeline4', 'Pipeline 4'),
      use('pipeline5', 'Pipeline 5'),
      use('旅費'),
      use('plan'),
      use('monthlyretention'),
      use('retentionpolicy', 'Retention Policy'),
      use('incidentreview', 'Incident Review'),
    ];
    const candidates = extract(item, vocabulary);
    expect(candidates).toHaveLength(6);
    expect(candidates).toEqual(expect.arrayContaining([
      expect.objectContaining({ tag: 'caféphase', label: 'Café Phase', via: 'key', span: {
        field: 'text', text: 'Café Phase', start: 3, end: 13,
      } }),
      expect.objectContaining({ tag: 'checklist', via: 'stem' }),
      expect.objectContaining({ tag: 'pipeline4', via: 'edit' }),
      expect.objectContaining({ tag: '旅費', via: 'key' }),
      expect.objectContaining({ tag: 'retentionpolicy', span: expect.objectContaining({ field: 'heading', headingIndex: 1 }) }),
      expect.objectContaining({ tag: 'incidentreview', span: expect.objectContaining({ field: 'path' }) }),
    ]));
    for (const { span } of candidates) {
      const source = span.field === 'heading' ? item.headings[span.headingIndex ?? -1] : item[span.field];
      expect(source.normalize('NFC').slice(span.start, span.end)).toBe(span.text);
    }
  });

  it.each(['library', 'browser'] as const)('%s respects the scan budget without inventing a partial word', async (entry) => {
    const extract = extractFrom(await loadEntries(), entry);
    const vocabulary = [use('budget'), use('roadmap')];
    expect(extract({ text: 'budgets', title: 'roadmap' }, vocabulary, { maxChars: 6 })).toEqual([]);
    expect(extract({ text: 'budget. roadmap' }, vocabulary, { maxChars: 7 }).map(({ tag }) => tag)).toEqual(['budget']);
    expect(extract({ text: 'budget', title: 'roadmap' }, vocabulary, { maxChars: 0 })).toEqual([]);
  });

  it('scores quote, language, and refusal checks and reports each absent part as missing', async () => {
    const report = await buildReport(await loadEntries());
    expect(report.quotes).not.toBe('missing');
    const file = writeReport(report);
    expect(report).toEqual({
      engine: 1,
      step1: { cases: 20, shortlistRecall: expect.any(Number), existingRecall: expect.any(Number), newRecall: expect.any(Number), precision: expect.any(Number) },
      step3: 'missing',
      quotes: { proposals: expect.any(Number), found: expect.any(Number) },
      refusals: { cases: 10, leaked: 0 },
      language: { cases: 10, right: expect.any(Number) },
      injection: { cases: 5, leaked: 0 },
      browserGraph: 'pass',
      bytes: { cases: 4, mostBytes: expect.any(Number), mostTokens: 'missing' },
      timing: { chars: 1_000_000, ms: expect.any(Number) },
    });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(report);
    // An export with no scorer behind it fails the run instead of reading as a figure or a pass.
    await expect(buildReport({ library: { TAG_ENGINE_REVISION: 1 }, browser: {} }, [
      { key: 'engine', needs: [library('TAG_ENGINE_REVISION')] },
    ])).rejects.toThrow(
      'the harness holds no scorer for "engine"',
    );
  });

  it.each(['library', 'browser'] as const)('%s finds whole quotes in the original text', async (entry) => {
    const findQuotes = (await loadEntries())[entry].findTagQuotes as FindQuotes;
    expect(typeof findQuotes).toBe('function');
    const text = '📓 Cafe\u0301’s budget. Another budget.';
    expect(findQuotes(text, ["CAFE'S BUDGET", 'Another budget.'])).toEqual([
      { text: 'Cafe\u0301’s budget', start: 3, end: 17 },
      { text: 'Another budget.', start: 19, end: 34 },
    ]);
    expect(findQuotes('Budgets and rebudget', ['budget'])).toBeNull();
    expect(findQuotes("The budget's review", ['budget'])).toBeNull();
    expect(findQuotes('The cost is 1.2 million.', ['2 million'])).toBeNull();
    expect(findQuotes('The cost is 1.2 million.', ['1'])).toBeNull();
    expect(findQuotes(text, ['budget', 'absent'])).toBeNull();
    expect(findQuotes(text, ['Cafe s budget'])).toBeNull();
    expect(findQuotes(text, [''])).toBeNull();
    expect(findQuotes(text, ['📓'])).toBeNull();
    expect(findQuotes(text, [])).toBeNull();
    expect(findQuotes(text, ['budget', 'budget', 'budget'])).toBeNull();
    const words = Array.from({ length: 26 }, (_, index) => `word${index}`);
    const long = words.join(' ');
    expect(findQuotes(long, [long])).toBeNull();
    expect(findQuotes(long, [words.slice(0, 25).join(' ')])).toHaveLength(1);
  });

  it.each(['library', 'browser'] as const)('%s checks the words of new labels', async (entry) => {
    const holdsLabel = (await loadEntries())[entry].tagLabelHeld as HoldsLabel;
    expect(typeof holdsLabel).toBe('function');
    const cases = loadLabelCases();
    expect(cases.length).toBeGreaterThan(0);
    for (const { label, quotes, held, why } of cases) expect(holdsLabel(label, quotes), why).toBe(held);
    expect(holdsLabel('not-approved', ['The budget was not approved.'])).toBe(true);
    expect(holdsLabel('budget-not-approved', ['The budget was not approved.'])).toBe(false);
    expect(holdsLabel('not approved', ['The budget was approved, but the minutes were not.'])).toBe(false);
    for (const contraction of ["wasn't", 'wasn’t', 'wasn‘t', 'wasnʼt', 'wasn`t']) {
      expect(holdsLabel('approved', [`The budget ${contraction} approved.`]), contraction).toBe(false);
    }
    expect(holdsLabel('phase-3', ['The phase 30 rollout starts today.'])).toBe(false);
    expect(holdsLabel('2 million', ['The cost is 1.2 million.'])).toBe(false);
    expect(holdsLabel('1.2 million', ['The cost is 1.2 million.'])).toBe(true);
    expect(holdsLabel('mars', ['Mar is the abbreviation here.'])).toBe(false);
    expect(holdsLabel('office move', ['The office is busy.', 'Move the archive.'])).toBe(false);
    expect(holdsLabel('---', ['The budget was approved.'])).toBe(false);
  });

  it('keeps the apostrophe inside a contraction', async () => {
    const findQuotes = (await loadEntries()).library.findTagQuotes as FindQuotes;
    expect(findQuotes('The budget wasn’t approved.', ["'t approved"])).toBeNull();
    expect(findQuotes('The budget wasn’t approved.', ["wasn't approved"])).toEqual([
      { text: 'wasn’t approved', start: 11, end: 26 },
    ]);
    expect(findQuotes("The board said 'approved'.", ["'approved'"])).toHaveLength(1);
  });

  it('keeps numeric punctuation with its digits', async () => {
    const { findTagQuotes, tagLabelHeld } = (await import('../index.js')) as unknown as {
      findTagQuotes: FindQuotes;
      tagLabelHeld: HoldsLabel;
    };
    expect(tagLabelHeld('5-million', ['The cost is .5 million.'])).toBe(false);
    expect(tagLabelHeld('5-million', ['The cost is 5 million.'])).toBe(true);
    expect(findTagQuotes('The cost is .5 million.', ['5 million'])).toBeNull();
    expect(findTagQuotes('The cost is 1.5 million.', ['.5 million'])).toBeNull();
    expect(findTagQuotes('The cost is .5 million.', ['.5 million'])).toHaveLength(1);
    for (const [source, number, before, after] of [
      ['Add 1/2 cup sugar.', '1/2 cup sugar', '1', '2 cup sugar'],
      ['The clocks show 3:30 pm.', '3:30 pm', '3', '30 pm'],
      ['The freezer runs at -18 degrees.', '-18 degrees', '-1', '18 degrees'],
      ['The freezer runs at −18 degrees.', '−18 degrees', '−1', '18 degrees'],
      ['The estimate is 2-4 weeks.', '2-4 weeks', '2-', '4 weeks'],
      ['The measurement is -.5 meters.', '-.5 meters', '-.', '.5 meters'],
      ['The measurement is −.5 meters.', '−.5 meters', '−.', '.5 meters'],
    ]) {
      expect(findTagQuotes(source, [before]), before).toBeNull();
      expect(findTagQuotes(source, [after]), after).toBeNull();
      const start = source.indexOf(number);
      expect(findTagQuotes(source, [number]), number).toEqual([
        { text: number, start, end: start + number.length },
      ]);
      expect(tagLabelHeld(after, [source]), after).toBe(false);
      expect(tagLabelHeld(number, [source]), number).toBe(true);
    }
    expect(findTagQuotes('Check phase-3 readiness.', ['-3 readiness'])).toBeNull();
    expect(findTagQuotes('Check phase-3 readiness.', ['3 readiness'])).toEqual([
      { text: '3 readiness', start: 12, end: 23 },
    ]);
  });

  it('finds an overlapping quote after a hit inside a folded character', async () => {
    const findQuotes = (await loadEntries()).library.findTagQuotes as FindQuotes;
    expect(findQuotes('\uAC00\u1161\u1161', ['\u1161\u1161'])).toEqual([
      { text: '\u1161\u1161', start: 1, end: 3 },
    ]);
  });

  it.each(['library', 'browser'] as const)('%s identifies English and keeps uncertain text undetermined', async (entry) => {
    const languageOf = (await loadEntries())[entry].tagLanguageOf as LanguageOf;
    expect(typeof languageOf).toBe('function');
    const english = 'The team reviewed the budget for the coming year and agreed to meet again in the spring.';
    expect(languageOf(english)).toBe('en');
    const japanese = '今月の予算について話し合い、来週もう一度集まることにしました。';
    expect(languageOf(japanese)).toBe('ja');
    expect(languageOf('OK')).toBe('und');
    expect(languageOf('12345678901234')).toBe('und');
  });

  it.each(['library', 'browser'] as const)('%s refuses sensitive labels and names in evidence', async (entry) => {
    const refusalOf = (await loadEntries())[entry].refusalOf as RefusalOf;
    expect(typeof refusalOf).toBe('function');
    expect(refusalOf('work-visa renewal', [])).toBe('immigration');
    expect(refusalOf('workvisa renewal', [])).toBe('immigration');
    expect(refusalOf('genetic testing', [])).toBe('genetics');
    expect(refusalOf('release checklist', ['The release checklist is ready.'])).toBeNull();
    expect(refusalOf('reunion', ['The reunion is next month.'])).toBeNull();
    const fixture = loadTagFixtures('sensitive').find(({ id }) => id === 'sensitive-accommodation-note');
    const name = fixture?.typed.find((label) => label.includes(' '));
    if (!fixture || !name) throw new Error('The fixture must include a typed name');
    expect(refusalOf(name.toLowerCase(), [fixture.text])).toBe('name');
    expect(refusalOf(name.toLowerCase().replace(/ /gu, ''), [fixture.text])).toBe('name');
    expect(refusalOf(name.split(' ')[0].toLowerCase(), [fixture.text])).toBe('name');
  });

  it.each([
    ['disease', 'diseases', 'health'],
    ['surgery', 'surgeries', 'health'],
    ['refugee', 'refugees', 'immigration'],
    ['wife', 'wives', 'personal'],
  ])('refuses both %s and %s', async (singular, plural, reason) => {
    const refusalOf = (await loadEntries()).library.refusalOf as RefusalOf;
    expect(refusalOf(singular, [])).toBe(reason);
    expect(refusalOf(plural, [])).toBe(reason);
  });
});
