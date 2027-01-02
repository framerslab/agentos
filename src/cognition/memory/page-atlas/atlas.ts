/**
 * @fileoverview Cross-session Page Atlas merger and BPE-safe token estimator.
 *
 * Merges multiple recordings of each web application page across sessions into
 * a single canonical page record, factors out shared site-wide chrome (`S1`),
 * clusters structural sibling pages (`K1`), supports eager `finalize()`
 * settlement before timed queries, and tracks factual per-record completeness.
 *
 * @module agentos/memory/page-atlas/atlas
 */

import { controlOf, identity, stateIn, unnumbered } from './outline.js';
import type {
  AtlasSessionInput,
  AtlasSessionRef,
  AtlasSliceDoc,
  AttachedSessionOutline,
  MergedPageLine,
  OutlineLineEntry,
  PageKindGroup,
  PageRecordOptions,
  PageRecordResult,
  RecordedPageEntry,
  RecordedPageLineInput,
  SessionOutline,
  SettledPage,
  SiteChromeFrame,
  TitlePartStats,
} from './types.js';

/**
 * Deterministic, dependency-free BPE-safe token estimator.
 *
 * Counts ASCII word chunks of `<= 4` characters, individual punctuation/symbol
 * characters, numeric runs in 1-3 digit chunks, and multi-byte UTF-8 sequences
 * so estimates track modern BPE tokenizers closely and conservatively without
 * requiring an external tokenizer binary or vocabulary package.
 */
export function estimateBpeTokens(text: string): number {
  if (!text) return 0;
  let tokens = 0;
  let i = 0;
  const len = text.length;
  while (i < len) {
    const code = text.charCodeAt(i);
    if (code === 0x20) {
      const next = i + 1 < len ? text.charCodeAt(i + 1) : 0;
      const nextIsAlnum =
        (next >= 0x41 && next <= 0x5a) ||
        (next >= 0x61 && next <= 0x7a) ||
        (next >= 0x30 && next <= 0x39);
      if (nextIsAlnum) {
        i += 1;
        continue;
      }
      let spaces = 0;
      while (i < len && text.charCodeAt(i) === 0x20) {
        spaces += 1;
        i += 1;
      }
      tokens += Math.ceil(spaces / 4);
      continue;
    }
    if (code === 0x0a || code === 0x0d || code === 0x09) {
      let ws = 0;
      while (i < len) {
        const c = text.charCodeAt(i);
        if (c !== 0x0a && c !== 0x0d && c !== 0x09) break;
        ws += 1;
        i += 1;
      }
      tokens += Math.ceil(ws / 2);
      continue;
    }
    if ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)) {
      let wordLen = 0;
      while (i < len) {
        const c = text.charCodeAt(i);
        if (!((c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a))) break;
        wordLen += 1;
        i += 1;
      }
      tokens += Math.ceil(wordLen / 4);
      continue;
    }
    if (code >= 0x30 && code <= 0x39) {
      let digits = 0;
      while (i < len) {
        const c = text.charCodeAt(i);
        if (c < 0x30 || c > 0x39) break;
        digits += 1;
        i += 1;
      }
      tokens += Math.ceil(digits / 3);
      continue;
    }
    if (code < 0x80) {
      tokens += 1;
      i += 1;
      continue;
    }
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        tokens += 3;
        i += 2;
        continue;
      }
    }
    tokens += 2;
    i += 1;
  }
  return tokens;
}

function safeUtf16PrefixEnd(text: string, index: number): number {
  if (index <= 0) return 0;
  if (index >= text.length) return text.length;
  const prev = text.charCodeAt(index - 1);
  return prev >= 0xd800 && prev <= 0xdbff ? index - 1 : index;
}

/**
 * Truncates `text` to the longest prefix whose token count is `<= maxTokens`,
 * preserving valid UTF-16 surrogate pairs.
 */
export function clipByTokens(
  text: string,
  maxTokens: number,
  countTokens: (s: string) => number = estimateBpeTokens,
): string {
  if (!text || maxTokens <= 0) return '';
  if (text.length <= maxTokens * 8 && countTokens(text) <= maxTokens) return text;
  let low = 0;
  let high = Math.min(text.length, Math.max(16, maxTokens * 8));
  while (high < text.length && countTokens(text.slice(0, safeUtf16PrefixEnd(text, high))) <= maxTokens) {
    low = safeUtf16PrefixEnd(text, high);
    high = Math.min(text.length, high * 2);
  }
  if (high === text.length && countTokens(text) <= maxTokens) return text;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    const candidateEnd = safeUtf16PrefixEnd(text, mid);
    if (candidateEnd <= low) {
      const pairEnd = low + 2;
      if (pairEnd <= high && pairEnd <= text.length && countTokens(text.slice(0, pairEnd)) <= maxTokens) {
        low = pairEnd;
      } else {
        break;
      }
      continue;
    }
    if (countTokens(text.slice(0, candidateEnd)) <= maxTokens) {
      low = candidateEnd;
    } else {
      high = candidateEnd - 1;
    }
  }
  return text.slice(0, safeUtf16PrefixEnd(text, low));
}

/**
 * Truncates `text` to `maxTokens` tokens and appends `' … (cut)'` when shortened.
 */
export function shorterByTokens(
  text: string,
  maxTokens: number,
  countTokens: (s: string) => number = estimateBpeTokens,
): string {
  const short = clipByTokens(text, maxTokens, countTokens);
  return short.length < text.length ? `${short} … (cut)` : text;
}

const MAX_LISTED_PAGES = 240;
const NUMBERED_TITLE_WORD_RE = /\d{5}|^[a-z]{2,4}\d{4,}$/;
const TITLE_SEPARATOR_RE = / [|/·-] /;
const PAGE_SORT_WORD_RE =
  /^(?:form|page|table|grid|list|listing|view|screen|dialog|record|section|detail|website|site|portal|new|same|other|another|specific|regular|generic|following|own)$/;
const ENTRY_CONTROL_RE = /^(?:textbox|searchbox|textarea|combobox|listbox|spinbutton|checkbox|radio|switch) /;

const singularize = (word: string): string =>
  word.length > 3 ? word.replace(/(?<=[^s])s$/, '') : word;

function defaultTokenizeWords(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length >= 2);
}

const MULTI_LABEL_PUBLIC_SLDS = new Set([
  'co',
  'com',
  'org',
  'net',
  'gov',
  'edu',
  'ac',
  'mil',
  'or',
  'ne',
  'go',
  'gob',
]);

/**
 * Strips subdomain prefixes when a deep application path (`>= 4` segments)
 * identifies the same logical page across tenant or environment hostnames,
 * preserving multi-label country-code registrable domains (e.g. `alpha.co.uk`).
 */
export function place(kind?: string): string {
  const input = kind ?? '';
  const firstSlash = input.indexOf('/');
  if (firstSlash <= 0) return input;
  const host = input.slice(0, firstSlash);
  if (host.includes(':')) return input;
  const path = input.slice(firstSlash);
  const pathParts = path.split('/');
  if (
    pathParts.length < 5 ||
    !pathParts[1] ||
    !pathParts[2] ||
    !pathParts[3]
  ) {
    return input;
  }
  const labels = host.split('.');
  if (labels.some((label) => !label)) return input;
  const tld = labels[labels.length - 1];
  if (!tld || !/^[a-z]+$/.test(tld)) return input;
  const sld = labels.length >= 2 ? labels[labels.length - 2] : '';
  const registrableLabelCount =
    tld.length === 2 && MULTI_LABEL_PUBLIC_SLDS.has(sld) ? 3 : 2;
  if (labels.length <= registrableLabelCount) return input;
  return `${labels.slice(labels.length - registrableLabelCount).join('.')}${path}`;
}

interface CandidatePageName {
  text: string;
  kind?: string;
  listed?: boolean;
  least?: number;
}

function namesInQuestion(question: string): CandidatePageName[] {
  const keptLines: string[] = [];
  for (const rawLine of question.split('\n')) {
    const trimmed = rawLine.trimStart();
    if (/^action space\b/i.test(trimmed) || /^\(?[A-H][.)]\s/i.test(trimmed)) {
      break;
    }
    keptLines.push(rawLine);
  }
  const rawJoined = keptLines.join('\n');
  let text = '';
  if (!rawJoined.includes('\\boxed')) {
    text = rawJoined;
  } else {
    const segments = rawJoined.split(/([.?!\n])/);
    for (let i = 0; i < segments.length; i += 2) {
      const body = segments[i] ?? '';
      const punct = segments[i + 1] ?? '';
      text += body.includes('\\boxed') ? ' ' : `${body}${punct}`;
    }
  }

  const names: CandidatePageName[] = [];
  const addMembers = (phrase: string, kind: string, last: number): void => {
    const parts = phrase
      .split(/[,/]|\b(?:and|or|vs|versus|with|to)\b|&/i)
      .map((part) => part.trim())
      .filter(Boolean);
    for (const part of parts.slice(-last)) {
      names.push({
        text: part.split(/\s+/).slice(-4).join(' '),
        kind,
        listed: parts.length > 1,
      });
    }
  };

  const pageNounRe =
    /\b(forms?|pages?|tables?|grids?|lists?|views?|screens?|reports?|logs?|editors?|dialogs?|dashboards?)\b/gi;
  let prevEnd = 0;
  for (const match of text.matchAll(pageNounRe)) {
    const noun = match[1];
    const nounStart = match.index ?? 0;
    const nounEnd = nounStart + match[0].length;
    let clauseStart = Math.max(prevEnd, nounStart - 90);
    for (let k = nounStart - 1; k >= clauseStart; k -= 1) {
      const ch = text[k];
      if (ch === '.' || ch === '?' || ch === '!' || ch === '\n' || ch === '(') {
        clauseStart = k + 1;
        break;
      }
    }
    const before = text.slice(clauseStart, nounStart);
    prevEnd = nounEnd;
    if (before.length >= 2) {
      addMembers(before, noun, 5);
      if (/^\p{Lu}/u.test(noun) && before.trim()) {
        names.push({ text: noun, listed: true });
      }
      let afterIdx = nounEnd;
      while (afterIdx < text.length && (text[afterIdx] === ' ' || text[afterIdx] === '\t')) {
        afterIdx += 1;
      }
      if (text[afterIdx] === '(') {
        const closeParen = text.indexOf(')', afterIdx + 1);
        if (closeParen >= afterIdx + 4 && closeParen - afterIdx - 1 <= 120) {
          const inside = text.slice(afterIdx + 1, closeParen);
          if (!inside.includes('\n')) {
            addMembers(inside, noun, 9);
            prevEnd = closeParen + 1;
          }
        }
      }
    }
  }

  for (const [name] of text.matchAll(/(?<=[\p{Ll},"“`]\s?)\p{Lu}[\p{L}\d]+(?:\s+\p{Lu}[\p{L}\d]+)*/gu)) {
    names.push({ text: name, least: 0.6 });
  }
  return names;
}

/** Extracts the page title from a step-prefixed slice header (`Step 3 · Title (https://...)`). */
export function titleOf(text: string): string | undefined {
  const firstNewline = text.indexOf('\n');
  const firstLine = firstNewline >= 0 ? text.slice(0, firstNewline) : text;
  if (!firstLine.startsWith('Step ')) return undefined;
  const sep = firstLine.indexOf(' · ', 5);
  if (sep < 0) return undefined;
  const stepPart = firstLine.slice(5, sep);
  if (!stepPart || /\s/.test(stepPart)) return undefined;
  const rest = firstLine.slice(sep + 3);
  for (let idx = rest.indexOf(' ('); idx >= 0; idx = rest.indexOf(' (', idx + 2)) {
    const urlStart = rest.slice(idx + 2);
    if (urlStart.startsWith('(unknown') || /^[A-Za-z]\w*:/.test(urlStart)) {
      return rest.slice(0, idx);
    }
  }
  return undefined;
}

/**
 * Reassembles multi-part `layout` slices from a session into complete per-step
 * {@link SessionOutline} objects with precomputed identity keys and token sizes.
 */
export function outlinesOf(
  docs: ReadonlyArray<AtlasSliceDoc>,
  countTokens: (s: string) => number = estimateBpeTokens,
): SessionOutline[] {
  const found = new Map<string, SessionOutline>();
  const layoutMarker = 'top to bottom:\n';
  for (let position = 0; position < docs.length; position += 1) {
    const { kind, step, page: of, text } = docs[position];
    if (kind !== 'layout') continue;
    const pageKind = place(of);
    const key = `${step} ${pageKind}`;
    let outlineEntry = found.get(key);
    if (!outlineEntry) {
      outlineEntry = {
        kind: pageKind,
        title: titleOf(text) ?? '',
        step,
        positions: [],
        lines: [],
        keys: new Set<string>(),
      };
      found.set(key, outlineEntry);
    }
    outlineEntry.positions.push(position);
    const markerIndex = text.indexOf(layoutMarker);
    const body = markerIndex >= 0 ? text.slice(markerIndex + layoutMarker.length) : text;
    for (const line of body.split('\n')) {
      const lineKey = identity(line);
      outlineEntry.lines.push({
        line,
        key: lineKey,
        size: countTokens(line) + 1,
      });
      outlineEntry.keys.add(lineKey);
    }
  }
  return [...found.values()];
}

const siteOf = (kind: string): string => kind.split('/')[0] ?? '';

function inCommon(lines: string[]): string {
  const different = [...new Set(lines)];
  if (different.length === 1) return different[0];
  const names = new Set(different.map(controlOf));
  const [firstState, ...otherStates] = new Set(different.map(stateIn));
  const name = names.size === 1 ? [...names][0] : unnumbered(different[0]);
  const note = otherStates.length
    ? ' (not in the same state on all)'
    : firstState
      ? ` (${firstState} on all)`
      : '';
  const optionsIdx = name.search(/ has \d+ options?: /);
  return optionsIdx < 0 ? name + note : name.slice(0, optionsIdx) + note + name.slice(optionsIdx);
}

interface ShortenedOutline {
  text: string;
  keys: string[];
  omitted: boolean;
  controlsOmitted: boolean;
}

const ROW_CONTROL_ROLE_RE =
  /\b(?:button|link|tab|menuitem\w*|checkbox|radio|switch|combobox|listbox|textbox|searchbox|textarea|spinbutton|slider) "/i;

function isPureTableRowLine(line: string): boolean {
  return line.startsWith('row: ') && !ROW_CONTROL_ROLE_RE.test(line);
}

function shortenOutline(
  lines: ReadonlyArray<OutlineLineEntry>,
  limit: number,
  countTokens: (s: string) => number,
): ShortenedOutline {
  const times = new Map<string, number>();
  let nonRowRepeatOmitted = false;
  const kept = lines.filter(({ line }) => {
    const nextCount = (times.get(line) ?? 0) + 1;
    times.set(line, nextCount);
    const keep = nextCount <= 3 || line.startsWith('row: ');
    if (!keep && !isPureTableRowLine(line)) {
      nonRowRepeatOmitted = true;
    }
    return keep;
  });
  const repeatsOmitted = kept.length < lines.length;
  const note = repeatsOmitted
    ? [`(${lines.length - kept.length} repeats of these lines left out)`]
    : [];

  const take = (from: number, step: number, initialRoom: number): number => {
    let room = initialRoom;
    let count = 0;
    for (
      let i = from;
      i >= 0 && i < kept.length && room >= kept[i].size;
      i += step, count += 1
    ) {
      room -= kept[i].size;
    }
    return count;
  };

  const totalSize = kept.reduce((sum, entry) => sum + entry.size, 0);
  const whole = totalSize <= limit;
  const head = whole ? kept.length : Math.max(1, take(0, 1, limit * 0.65));
  const tail = Math.min(kept.length - head, take(kept.length - 1, -1, limit * 0.35));
  const headSlice = kept.slice(0, head);
  const tailSlice = kept.slice(kept.length - tail);
  const omittedMiddle = whole ? [] : kept.slice(head, kept.length - tail);
  const nonRowMiddleOmitted = omittedMiddle.some(({ line }) => !isPureTableRowLine(line));
  let lineCut = false;
  let nonRowLineCut = false;
  const renderPart = (part: OutlineLineEntry[]): string[] =>
    part.map(({ line, size }) => {
      if (size > limit) {
        lineCut = true;
        if (!isPureTableRowLine(line)) {
          nonRowLineCut = true;
        }
        return shorterByTokens(line, limit, countTokens);
      }
      return line;
    });
  const first = renderPart(headSlice);
  const last = renderPart(tailSlice);
  const middleOmitted = !whole && kept.length - head - tail > 0;
  return {
    text: [
      ...first,
      ...(whole ? [] : [`(${kept.length - head - tail} lines left out here)`]),
      ...last,
      ...note,
    ].join('\n'),
    keys: [...headSlice, ...tailSlice].map(({ key }) => key),
    omitted: repeatsOmitted || !whole || middleOmitted || lineCut,
    controlsOmitted: nonRowRepeatOmitted || nonRowMiddleOmitted || nonRowLineCut,
  };
}

function summarizeFieldDemands(lines: ReadonlyArray<string>): string {
  const required: string[] = [];
  const icon: string[] = [];
  const fixed: string[] = [];
  let fields = 0;
  for (const line of lines) {
    const match = line.match(
      /^(?:textbox|searchbox|textarea|combobox|listbox|spinbutton) "([^"]*)"(?: labelled "([^"]*)")?(.*)$/,
    );
    if (!match) continue;
    const [, name, label, rest] = match;
    if (!name || /^search/i.test(name)) continue;
    fields += 1;
    if (/[(,] ?required[,)]/.test(rest) || /\*\s*$/.test(label ?? '')) {
      required.push(label ?? name);
    } else if (/marked with an icon/.test(rest)) {
      icon.push(name);
    }
    if (/[(,] ?(?:read only|disabled)[,)]/.test(rest)) {
      fixed.push(name);
    }
  }
  if (fields < 3) return '';
  const list = (all: string[], most = 24): string =>
    all.slice(0, most).join(', ') + (all.length > most ? ' …' : '');
  const count = (items: string[]): string => `${items.length} (${list(items)})`;
  return (
    `\nFields in the outline: ${fields}. Required: ` +
    (required.length
      ? count(required) + (icon.length ? `, and by the icon before the name ${count(icon)}` : '')
      : icon.length
        ? `${count(icon)}, by the icon before the name`
        : 'none marked so') +
    (fixed.length ? `. Read only or disabled: ${count(fixed)}` : '') +
    '.'
  );
}

interface AddressBucket {
  whole: SettledPage;
  titled: Map<string, SettledPage>;
  split?: boolean;
}

function normalizeRecordedLine(tuple: RecordedPageLineInput): readonly [string, string | null, string] {
  return tuple.length === 3 ? tuple : [tuple[0], tuple[1], identity(tuple[0])];
}

/**
 * Cross-session Page Atlas that merges repeated page observations into
 * canonical page records (`P1`), shared site chrome records (`S1`), and
 * sibling kind comparison records (`K1`).
 */
export class PageAtlas {
  readonly addresses = new Map<string, AddressBucket>();
  readonly common = new Map<string, number>();
  readonly whole = new Map<string, number>();
  readonly sessionOrdinals = new Map<string, number>();
  sites: SiteChromeFrame[] = [];
  readonly words: (text: string) => Set<string>;
  private readonly countTokens: (text: string) => number;
  private maxOrdinal = 0;
  private settled: SettledPage[] | undefined;
  private family: { pages: SettledPage[]; list: PageKindGroup[] } | undefined;
  private chosen: { pages: SettledPage[]; of: Map<SettledPage, AttachedSessionOutline | undefined> } | undefined;

  constructor(
    tokenize: (text: string) => string[] = defaultTokenizeWords,
    countTokens: (text: string) => number = estimateBpeTokens,
  ) {
    this.words = (text: string) => new Set(tokenize(text).map(singularize));
    this.countTokens = countTokens;
  }

  /** Inserts a session's recorded pages and layout outlines into the atlas. */
  insert(session: AtlasSessionInput): void {
    this.settled = undefined;
    this.family = undefined;
    this.chosen = undefined;
    const existingOrdinal = this.sessionOrdinals.get(session.id);
    const insertOrdinal =
      session.insertOrdinal ?? existingOrdinal ?? ++this.maxOrdinal;
    if (insertOrdinal > this.maxOrdinal) {
      this.maxOrdinal = insertOrdinal;
    }
    this.sessionOrdinals.set(session.id, insertOrdinal);
    const sessionRef: AtlasSessionRef = { id: session.id, insertOrdinal };
    for (const entry of session.recorded) {
      const normalizedKind = place(entry.kind);
      const normalizedEntry: RecordedPageEntry = { ...entry, kind: normalizedKind };
      let address = this.addresses.get(normalizedKind);
      if (!address) {
        address = { whole: this.createBlankPage(normalizedEntry), titled: new Map() };
        this.addresses.set(normalizedKind, address);
      }
      const name = this.nameOf(normalizedEntry.title);
      let titledPage = address.titled.get(name);
      if (!titledPage) {
        titledPage = this.createBlankPage(normalizedEntry);
        address.titled.set(name, titledPage);
        this.whole.set(name, (this.whole.get(name) ?? 0) + 1);
      }
      this.mergeIntoPage(address.whole, normalizedEntry, sessionRef, this.common);
      this.mergeIntoPage(titledPage, normalizedEntry, sessionRef);
    }

    for (const outline of session.outlines) {
      const normalizedKind = place(outline.kind);
      const address = this.addresses.get(normalizedKind);
      if (!address) continue;
      const targets = [address.whole, address.titled.get(this.nameOf(outline.title))];
      for (const page of targets) {
        if (page) {
          page.outlines.push({ ...outline, kind: normalizedKind, session: sessionRef });
        }
      }
    }
  }

  /** Total distinct sessions inserted into this atlas. */
  get sessionCount(): number {
    return this.sessionOrdinals.size;
  }

  /** Returns the 1-based monotonic insertion ordinal assigned to `sessionId`. */
  ordinalOf(sessionId: string): number | undefined {
    return this.sessionOrdinals.get(sessionId);
  }

  /**
   * Eagerly settles all pages, site chrome frames (`S1`), sibling kind groups
   * (`K1`), and typical arrival outlines (`typical(page)`) before timed queries begin.
   */
  finalize(): SettledPage[] {
    const pages = this.pages;
    this.kinds();
    for (const page of pages) {
      this.typical(page);
    }
    return pages;
  }

  private createBlankPage({ kind, url }: Pick<RecordedPageEntry, 'kind' | 'url'>): SettledPage {
    const placeholderSite: SiteChromeFrame = {
      name: siteOf(kind),
      pages: [],
      times: new Map(),
      frame: new Set(),
    };
    return {
      id: '',
      kind,
      url,
      beyond: 0,
      titles: new Map(),
      parts: new Map(),
      sessions: new Set(),
      records: 0,
      lines: new Map<string, MergedPageLine>(),
      outlines: [],
      site: placeholderSite,
      framed: false,
    };
  }

  private mergeIntoPage(
    page: SettledPage,
    entry: RecordedPageEntry,
    session: AtlasSessionRef,
    common?: Map<string, number>,
  ): void {
    const { kind, title, lines, beyond = 0 } = entry;
    page.beyond = Math.max(page.beyond, beyond);
    if (!page.titles.has(title)) {
      const pathParts = kind.split(/[/?]/).slice(1).filter(Boolean);
      const segments = [
        ...title.split(TITLE_SEPARATOR_RE),
        ...(pathParts.length ? pathParts.slice(-2) : ['home']),
      ];
      for (const part of segments) {
        const key = this.nameOf(part);
        if (!key) continue;
        let partStats: TitlePartStats | undefined = page.parts.get(key);
        if (!partStats) {
          partStats = { words: new Set(key.split(' ')), titles: 0 };
          page.parts.set(key, partStats);
          if (common) common.set(key, (common.get(key) ?? 0) + 1);
        }
        partStats.titles += 1;
      }
    }
    page.titles.set(title, (page.titles.get(title) ?? 0) + 1);
    page.sessions.add(session.id);
    page.records += 1;
    for (const rawTuple of lines) {
      const [line, after, key] = normalizeRecordedLine(rawTuple);
      const seen = page.lines.get(key);
      if (!seen) {
        page.lines.set(key, {
          line,
          after,
          last: session.id,
          sessions: 1,
          states: new Set([stateIn(line)]),
        });
      } else {
        seen.states.add(stateIn(line));
        if (seen.last !== session.id) seen.sessions += 1;
        seen.last = session.id;
        if (!after && seen.after) {
          seen.after = null;
          seen.line = line;
        }
      }
    }
  }

  /** Settled pages (`P1`, `P2`, ...) with shared site chrome (`S1`) computed. */
  get pages(): SettledPage[] {
    if (this.settled) return this.settled;
    this.settled = [];
    for (const address of this.addresses.values()) {
      const { whole, titled } = address;
      const own = [...titled.values()]
        .map(
          ({ titles }) =>
            new Set(
              [...titles.keys()]
                .flatMap((title) => this.telling(title))
                .flatMap((part) => part.split(' ')),
            ),
        )
        .filter((wordSet) => wordSet.size > 0);
      const times = new Map<string, number>();
      for (const wordSet of own) {
        for (const word of wordSet) {
          times.set(word, (times.get(word) ?? 0) + 1);
        }
      }
      const maxShared = times.size > 0 ? Math.max(...times.values()) : 0;
      address.split = own.length > 1 && maxShared < 0.8 * own.length;
      this.settled.push(...(address.split ? titled.values() : [whole]));
    }

    const siteMap = new Map<string, SiteChromeFrame>();
    for (let i = 0; i < this.settled.length; i += 1) {
      const page = this.settled[i];
      page.id = `P${i + 1}`;
      const name = siteOf(page.kind);
      let site = siteMap.get(name);
      if (!site) {
        site = { name, pages: [], times: new Map(), frame: new Set() };
        siteMap.set(name, site);
      }
      page.site = site;
      site.pages.push(page);
      for (const [key, { after }] of page.lines) {
        if (!after) site.times.set(key, (site.times.get(key) ?? 0) + 1);
      }
    }

    this.sites = [];
    for (const site of siteMap.values()) {
      site.frame = new Set(
        site.pages.length < 12
          ? []
          : [...site.times].flatMap(([key, count]) =>
              count > 0.85 * site.pages.length && !key.includes('(no name)') ? [key] : [],
            ),
      );
      if (site.frame.size > 0) {
        site.id = `S${this.sites.length + 1}`;
        this.sites.push(site);
      }
    }

    for (const page of this.settled) {
      const shownCount = [...page.site.frame].filter((key) => {
        const entry = page.lines.get(key);
        return Boolean(entry && !entry.after);
      }).length;
      page.framed = page.site.frame.size > 0 && shownCount > 0.6 * page.site.frame.size;
    }
    return this.settled;
  }

  /** True when `key` belongs to `page`'s factored-out site-wide chrome. */
  inFrame(page: SettledPage, key: string): boolean {
    return page.framed && page.site.frame.has(key);
  }

  /** Finds a settled site chrome record (`S1`, ...) by ID. */
  findSite(id: string): SiteChromeFrame | undefined {
    void this.pages;
    return this.sites.find((site) => site.id === id);
  }

  private lacking(page: SettledPage): string {
    const missing = [...page.site.frame].filter((key) => {
      const entry = page.lines.get(key);
      return !entry || Boolean(entry.after);
    });
    if (!missing.length) return '';
    return (
      `, of which it lacks ${missing.slice(0, 6).join(' and ')}` +
      (missing.length > 6 ? ` and ${missing.length - 6} more` : '')
    );
  }

  /** Renders a site chrome record (`Site S1 · ...`). */
  siteRecord(site: SiteChromeFrame): string {
    const { id = 'S?', name, pages, frame } = site;
    const countFrameKeys = (page: SettledPage): number =>
      [...frame].filter((key) => page.lines.has(key)).length;
    const fullest = pages.reduce((best, page) =>
      countFrameKeys(page) > countFrameKeys(best) ? page : best,
    );
    const order = [...fullest.lines.keys()].filter((key) => frame.has(key));
    const keys = [...order, ...[...frame].filter((key) => !order.includes(key))];
    const lineOf = (key: string): string =>
      inCommon(
        pages.flatMap((page) => {
          const entry = page.lines.get(key);
          return entry && !entry.after ? [entry.line] : [];
        }),
      );
    return (
      `Site ${id} · ${name} (${pages.length} recorded pages; shared header, menu and footer omitted from framed ${name} records)\n` +
      keys.map((key) => shorterByTokens(lineOf(key), 120, this.countTokens)).join('\n')
    );
  }

  /** Resolves a `(kind, title)` pair to its settled page (`P1`, ...). */
  at(kind: string, title: string): SettledPage | undefined {
    void this.pages;
    const address = this.addresses.get(place(kind));
    if (!address) return undefined;
    return address.split ? address.titled.get(this.nameOf(title)) : address.whole;
  }

  /** Finds a settled page (`P1`, ...) by ID. */
  find(id: string): SettledPage | undefined {
    return this.pages.find((page) => page.id === id);
  }

  /** Finds a sibling kind group (`K1`, ...) by ID. */
  findKind(id: string): PageKindGroup | undefined {
    return this.kinds().find((kind) => kind.id === id);
  }

  /** True when a title segment appears across `> max(4, 20%)` of distinct addresses. */
  sitewide(key: string): boolean {
    return (this.common.get(key) ?? 0) > Math.max(4, 0.2 * this.addresses.size);
  }

  /** Extracts non-sitewide distinguishing segments from a page title. */
  telling(title: string): string[] {
    if ((this.whole.get(this.nameOf(title)) ?? 0) > 4) return [];
    return title
      .split(TITLE_SEPARATOR_RE)
      .map((part) => this.nameOf(part))
      .filter((part) => Boolean(part) && !this.sitewide(part));
  }

  /** Counts non-search form fields present on arrival. */
  fields(page: SettledPage): number {
    let count = 0;
    for (const { line, after } of page.lines.values()) {
      if (!after && /^(?:textbox|searchbox|textarea|combobox) "(?!search)/i.test(line)) {
        count += 1;
      }
    }
    return count;
  }

  /** Normalizes a title segment without record ID numbers unless numbers are all that distinguish it. */
  nameOf(part: string): string {
    const allWords = [...this.words(part)];
    const named = allWords.filter((word) => !NUMBERED_TITLE_WORD_RE.test(word));
    return (named.length ? named : allWords).join(' ');
  }

  /** Finds settled pages explicitly named or compared by a user question. */
  named(question: string): SettledPage[][] {
    const lists: SettledPage[][] = [];
    const taken = new Set<string>();
    const said = this.words(question);
    const siteBoost = new Map<SettledPage, number>();
    for (const page of this.pages) {
      const siteNames = [...page.parts].filter(([key]) => this.sitewide(key));
      const boost = !siteNames.length
        ? 0
        : siteNames.some(([, { words }]) => [...words].every((word) => said.has(word)))
          ? 0.25
          : -0.15;
      siteBoost.set(page, boost);
    }

    for (const { text, kind = '', listed, least = 0.3 } of namesInQuestion(question)) {
      const all = [...this.words(text)].filter((word) => !NUMBERED_TITLE_WORD_RE.test(word));
      const own = all.filter((word) => !PAGE_SORT_WORD_RE.test(word));
      const asked = own.length || !listed ? own : all;
      const key = asked.join(' ');
      if (!asked.length || asked.length > 5 || taken.has(key)) continue;
      taken.add(key);
      const isForm = /form|editor/i.test(kind + text);
      const isList = /table|grid|list|log/i.test(kind + text);
      const fits: Array<{ page: SettledPage; best: number; suits: number }> = [];
      for (const page of this.pages) {
        let best = 0;
        for (const [partKey, { words, titles }] of page.parts) {
          if (this.sitewide(partKey) || titles < 0.2 * page.titles.size) continue;
          const shared = asked.filter((word) => words.has(word)).length;
          const denom = asked.length + words.size - shared;
          if (denom > 0) best = Math.max(best, shared / denom);
        }
        if (best >= least) {
          fits.push({ page, best: best + (siteBoost.get(page) ?? 0), suits: 0 });
        }
      }
      if (!fits.length) continue;
      const top = Math.max(...fits.map((f) => f.best));
      const close = fits.filter((f) => f.best >= top - 0.2);
      for (const fit of close) {
        fit.suits = isForm ? this.fields(fit.page) : isList ? -this.fields(fit.page) : 0;
      }
      close.sort(
        (a, b) =>
          b.suits - a.suits ||
          b.best - a.best ||
          b.page.sessions.size - a.page.sessions.size,
      );
      if (close.length) lists.push(close.slice(0, 2).map((f) => f.page));
    }
    return lists.slice(0, 8);
  }

  /** Clusters sibling pages under shared folders into structural kind groups (`K1`, ...). */
  kinds(): PageKindGroup[] {
    const pages = this.pages;
    if (this.family?.pages === pages) return this.family.list;
    const folders = new Map<string, SettledPage[]>();
    for (const page of pages) {
      const address = this.addresses.get(page.kind);
      const trimmedKind = page.kind.endsWith('/') ? page.kind.slice(0, -1) : page.kind;
      const lastSlash = trimmedKind.lastIndexOf('/');
      const folder = address?.split
        ? page.kind
        : lastSlash >= 0
          ? trimmedKind.slice(0, lastSlash + 1)
          : '';
      let bucket = folders.get(folder);
      if (!bucket) {
        bucket = [];
        folders.set(folder, bucket);
      }
      bucket.push(page);
    }

    const list: PageKindGroup[] = [];
    for (const page of pages) page.sibling = undefined;

    for (const [folder, folderPages] of folders) {
      if (folderPages.length < 2) continue;
      const times = new Map<string, number>();
      const arrivals: Array<[SettledPage, string[]]> = folderPages.map((page) => [
        page,
        [...page.lines].flatMap(([key, { after }]) =>
          after || this.inFrame(page, key) ? [] : [key],
        ),
      ]);
      for (const [, keys] of arrivals) {
        for (const key of keys) times.set(key, (times.get(key) ?? 0) + 1);
      }
      const controls = new Map<SettledPage, Set<string>>(
        arrivals.map(([page, keys]) => [
          page,
          new Set(keys.filter((key) => (times.get(key) ?? 0) > 1)),
        ]),
      );
      const makeup = new Map<SettledPage, Set<string>>(
        [...controls].map(([page, keys]) => [
          page,
          new Set(
            [...keys].filter(
              (key) =>
                !key.startsWith('link ') || (times.get(key) ?? 0) >= 0.5 * folderPages.length,
            ),
          ),
        ]),
      );

      let rest = folderPages
        .filter((page) => (makeup.get(page)?.size ?? 0) >= 4)
        .sort((a, b) => (makeup.get(b)?.size ?? 0) - (makeup.get(a)?.size ?? 0));

      while (rest.length >= 2) {
        const [first] = rest;
        const mine = makeup.get(first)!;
        const alike = rest.filter((page) => {
          const other = makeup.get(page)!;
          let shared = 0;
          for (const key of other) {
            if (mine.has(key)) shared += 1;
          }
          return (
            shared >= 4 &&
            shared >= 0.5 * Math.min(mine.size, other.size) &&
            shared >= 0.25 * Math.max(mine.size, other.size)
          );
        });
        if (alike.length >= 2) {
          const kindGroup: PageKindGroup = {
            id: `K${list.length + 1}`,
            folder,
            pages: alike.sort((a, b) => b.sessions.size - a.sessions.size),
            controls,
          };
          for (const page of alike) page.sibling = kindGroup;
          list.push(kindGroup);
        }
        rest = rest.filter((page) => page !== first && !alike.includes(page));
      }

      const main = list.find(
        (kindGroup) =>
          kindGroup.folder === folder &&
          kindGroup.pages.length >= Math.max(3, 0.6 * folderPages.length),
      );
      if (main) {
        for (const page of folderPages) {
          if (!page.sibling) {
            page.sibling = main;
            main.pages.push(page);
          }
        }
      }
    }

    this.family = { pages, list };
    return list;
  }

  /** Renders a sibling comparison record (`Kind K1 · ...`). */
  kindRecord(kindGroup: PageKindGroup): string {
    const { id, folder, pages, controls } = kindGroup;
    const count = new Map<
      string,
      { there: Map<SettledPage, string>; later: Map<SettledPage, string> }
    >();
    for (const page of pages) {
      const pageControls = controls.get(page);
      for (const [key, { line, after }] of page.lines) {
        if (
          this.inFrame(page, key) ||
          !(
            pageControls?.has(key) ||
            /^(?:button|tab|menuitem|link) "[^"]{2,28}"/.test(key) ||
            ENTRY_CONTROL_RE.test(key)
          )
        ) {
          continue;
        }
        let bucket = count.get(key);
        if (!bucket) {
          bucket = { there: new Map(), later: new Map() };
          count.set(key, bucket);
        }
        (after ? bucket.later : bucket.there).set(page, line);
      }
    }

    const groups = new Map<
      string,
      { having: SettledPage[]; later: SettledPage[]; lines: string[] }
    >();
    for (const { there, later } of count.values()) {
      const who = [there, later]
        .map((having) => [...having.keys()].map((p) => p.id).join(' '))
        .join('|');
      let group = groups.get(who);
      if (!group) {
        group = { having: [...there.keys()], later: [...later.keys()], lines: [] };
        groups.set(who, group);
      }
      const sampleLines = there.size ? [...there.values()] : [...later.values()];
      group.lines.push(shorterByTokens(inCommon(sampleLines), 60, this.countTokens));
    }

    for (const { lines } of groups.values()) {
      lines.sort((a, b) => Number(a.startsWith('link ')) - Number(b.startsWith('link ')));
    }
    const all = [...groups.values()]
      .filter(({ having }) => having.length === pages.length)
      .flatMap(({ lines }) => lines);
    const some = [...groups.values()]
      .filter(({ having }) => having.length < pages.length)
      .sort((a, b) => b.having.length - a.having.length);

    const listed = (lines: string[], most: number): string =>
      lines.slice(0, most).join(' ; ') +
      (lines.length > most ? ` ; and ${lines.length - most} more` : '');
    const ids = (list: SettledPage[], most: number): string =>
      list.slice(0, most).map((p) => p.id).join(', ') + (list.length > most ? ' …' : '');

    return (
      `Kind ${id} · ${pages.length} pages of one kind under ${folder}\n` +
      pages
        .slice(0, 24)
        .map((page) => `${page.id} ${clipByTokens(this.title(page), 16, this.countTokens)}`)
        .join('\n') +
      (pages.length > 24 ? `\nand ${pages.length - 24} more` : '') +
      `\nOn all of them: ${listed(all, 40) || 'nothing in common'}` +
      some
        .slice(0, 30)
        .map(
          ({ having, later, lines }) =>
            `\nOnly ` +
            [
              ...(having.length
                ? [`on ${ids(having, 12)} (${having.length} of ${pages.length})`]
                : []),
              ...(later.length ? [`after an action on ${ids(later, 6)}`] : []),
            ].join(', and ') +
            `: ${listed(lines, having.length > 1 ? 14 : 9)}`,
        )
        .join('') +
      (some.length > 30 ? `\n(${some.length - 30} more groups left out here)` : '')
    );
  }

  /** Summarizes the representative title pattern of a settled page. */
  title(page: Pick<SettledPage, 'titles'>): string {
    let all = [...page.titles].sort((a, b) => b[1] - a[1]).map(([t]) => t);
    if (!all.length) return '';
    const tellingTitles = all.filter((t) => this.telling(t).length > 0);
    if (tellingTitles.length) all = tellingTitles;
    if (all.length === 1) return all[0];

    const parts = all.map((t) => t.split(/ (?=[|/·] )/));
    let shared = 0;
    const firstParts = parts[0];
    while (
      parts.every(
        (part) =>
          shared < part.length &&
          part[part.length - 1 - shared] === firstParts[firstParts.length - 1 - shared],
      )
    ) {
      shared += 1;
    }
    const ending = shared
      ? firstParts
          .slice(firstParts.length - shared)
          .join(' ')
          .replace(/^[|/·] /, '')
      : '';
    return shared > 1 || (shared > 0 && parts.some((part) => part.length === 1))
      ? `${ending}, for example "${clipByTokens(all[0], 30, this.countTokens)}"`
      : all
          .slice(0, 2)
          .map((t) => clipByTokens(t, 30, this.countTokens))
          .join(' or ') + (all.length > 2 ? ' and others' : '');
  }

  /** Selects and caches the highest-scoring arrival outline for `page`. */
  typical(page: SettledPage): AttachedSessionOutline | undefined {
    const pages = this.pages;
    if (this.chosen?.pages !== pages) {
      this.chosen = { pages, of: new Map() };
    }
    if (!this.chosen.of.has(page)) {
      this.chosen.of.set(page, this.chooseTypicalOutline(page));
    }
    return this.chosen.of.get(page);
  }

  private chooseTypicalOutline(
    page: Pick<SettledPage, 'outlines' | 'lines'>,
  ): AttachedSessionOutline | undefined {
    let best: AttachedSessionOutline | undefined;
    for (const outline of page.outlines) {
      let score = 0;
      for (const key of outline.keys) {
        const seen = page.lines.get(key);
        score += !seen ? 0 : seen.after ? -0.25 : seen.sessions;
      }
      if (!best || score >= (best.score ?? -Infinity)) {
        best = { ...outline, score };
      }
    }
    return best;
  }

  /**
   * Renders the merged record for `page` along with factual completeness metadata.
   *
   * `complete` is `true` iff `!page.beyond`, `short` omitted zero lines or repeats,
   * and no supplemental `extras` group had `more > 0` or `unnamed > 0`.
   */
  recordWithMeta(page: SettledPage, options: PageRecordOptions = {}): PageRecordResult {
    const { limit = 3400, room = 1300, said = new Set<string>() } = options;
    const outline = this.typical(page);
    const lines = outline?.lines ?? [];
    const met = new Set<string>();
    const own = lines.filter(({ key }) => {
      if (!this.inFrame(page, key) || met.has(key)) return true;
      met.add(key);
      return false;
    });

    const short = shortenOutline(own, limit, this.countTokens);
    const shown = new Set<string>(short.keys);
    for (const [key, { after }] of page.lines) {
      if (!after && this.inFrame(page, key)) shown.add(key);
    }

    let state = '';
    let hasOmittedSecondaryState = false;
    if (outline && page.outlines.length > 1) {
      const onArrival = (key: string): boolean => {
        const entry = page.lines.get(key);
        return Boolean(entry && !entry.after && !this.inFrame(page, key));
      };
      let other: { candidate: AttachedSessionOutline; has: string[] } | undefined;
      for (const candidate of page.outlines) {
        const has = [...candidate.keys].filter((key) => onArrival(key) && !outline.keys.has(key));
        if (has.length >= 4 && (!other || has.length > other.has.length)) {
          other = { candidate, has };
        }
      }
      if (other) {
        const lacks = [...outline.keys].filter(
          (key) => onArrival(key) && !other.candidate.keys.has(key),
        );
        const most = limit < 1500 ? 6 : 18;
        if (other.has.length > most || lacks.length > most) {
          hasOmittedSecondaryState = true;
        }
        const renderKeys = (keys: string[]): string =>
          keys
            .slice(0, most)
            .map((key) => {
              const fullLine = page.lines.get(key)!.line;
              const shortened = shorterByTokens(fullLine, 45, this.countTokens);
              if (shortened !== fullLine) hasOmittedSecondaryState = true;
              return shortened;
            })
            .join(' ; ') + (keys.length > most ? ` ; and ${keys.length - most} more` : '');
        state =
          `\nAnother state of this page (session ${other.candidate.session.id}, step ${other.candidate.step})` +
          `\nalso has: ${renderKeys(other.has)}` +
          (lacks.length ? `\ndoes not have: ${renderKeys(lacks)}` : '');
        for (const key of other.has.slice(0, most)) shown.add(key);
      }
    }

    const stripOptionsSuffix = (ctrl: string): string => {
      const hitIdx = ctrl.search(/ has \d+ options?: /);
      return hitIdx >= 0 ? ctrl.slice(0, hitIdx) : ctrl;
    };

    const turning = [...page.lines.values()]
      .filter(
        ({ line, states }) =>
          states.size > 1 &&
          /^(?:textbox|searchbox|textarea|combobox|listbox|spinbutton|checkbox|radio|switch|button) "/.test(
            line,
          ),
      )
      .map(
        ({ line, states }) =>
          stripOptionsSuffix(controlOf(line)) +
          ' ' +
          [...states]
            .map((s) => s || 'neither')
            .sort()
            .join(' or '),
      );
    if (turning.length) {
      if (turning.length > 12) hasOmittedSecondaryState = true;
      state +=
        `\nNot in the same state in all recordings: ${turning.slice(0, 12).join(' ; ')}` +
        (turning.length > 12 ? ` ; and ${turning.length - 12} more, left out here` : '');
    }

    interface ExtraGroup {
      sessions: number;
      asked: boolean;
      lines: Array<{ line: string; sessions: number }>;
    }
    const groups = new Map<string, ExtraGroup>();
    for (const [key, { line, after, sessions }] of page.lines) {
      if (shown.has(key)) continue;
      const when = after
        ? `After ${clipByTokens(after, 40, this.countTokens)}`
        : outline?.keys.has(key)
          ? 'Left out of the outline'
          : 'At other times';
      let group = groups.get(when);
      if (!group) {
        group = { sessions: 0, asked: false, lines: [] };
        groups.set(when, group);
      }
      group.sessions = Math.max(group.sessions, sessions);
      group.lines.push({ line, sessions });
    }

    for (const [when, group] of groups) {
      const firstQuote = when.indexOf('"');
      const secondQuote = firstQuote >= 0 ? when.indexOf('"', firstQuote + 1) : -1;
      const inner = secondQuote > firstQuote ? when.slice(firstQuote + 1, secondQuote) : '';
      const quotedName = [...this.words(inner)];
      group.asked = quotedName.length > 0 && quotedName.every((word) => said.has(word));
    }

    const extras: string[] = [];
    let unnamed = 0;
    let hasOmittedGroupControls = false;
    let left = room * 3.2;
    let namedBudgetBoosts = 3;

    const sortedGroups = [...groups].sort(
      (a, b) => Number(b[1].asked) - Number(a[1].asked) || b[1].sessions - a[1].sessions,
    );

    for (const [when, { lines: groupLines, asked }] of sortedGroups) {
      const parts: string[] = [];
      if (asked && namedBudgetBoosts > 0) {
        namedBudgetBoosts -= 1;
        left += room * 1.6;
      }
      for (const { line } of groupLines) {
        const part = shorterByTokens(line, 70, this.countTokens);
        if (parts.length >= (asked ? 150 : 30) || left < part.length) continue;
        if (part !== line) hasOmittedGroupControls = true;
        parts.push(part);
        left -= part.length + 3;
      }
      const more = groupLines.length - parts.length;
      if (more > 0) hasOmittedGroupControls = true;
      if (parts.length || extras.length < 24) {
        extras.push(
          `${when}: ` +
            (parts.length
              ? parts.join(' ; ') + (more ? ` ; and ${more} more, left out here` : '')
              : `${more} controls, left out here`),
        );
      } else {
        unnamed += groupLines.length;
      }
    }

    if (unnamed > 0) {
      extras.push(`After other actions: ${unnamed} controls, left out here`);
    }
    if (page.beyond > 0) {
      extras.push(
        `(a session showed at least ${page.beyond} more controls than are kept for a page, so this list is not complete)`,
      );
    }

    const joinedExtras = extras.join('\n');
    const hasInlineOptionOverflow =
      / \| and \d+ more(?:\b|$)/.test(short.text) ||
      / \| and \d+ more(?:\b|$)/.test(joinedExtras);
    const hasInlineRowOverflow =
      /\(\d+ more rows\)/i.test(short.text) ||
      /\(\d+ more rows\)/i.test(joinedExtras);

    const complete =
      !page.beyond &&
      !short.omitted &&
      !hasOmittedSecondaryState &&
      !hasOmittedGroupControls &&
      !hasInlineOptionOverflow &&
      !hasInlineRowOverflow &&
      unnamed === 0;
    const controlsComplete =
      !page.beyond &&
      !short.controlsOmitted &&
      !hasOmittedSecondaryState &&
      !hasOmittedGroupControls &&
      !hasInlineOptionOverflow &&
      unnamed === 0;

    const { id, url, sessions, records } = page;
    const pageTitle = this.title(page);
    const text =
      `Page ${id} · ${pageTitle} (${url}) · Recorded in ${sessions.size} ${sessions.size === 1 ? 'session' : 'sessions'}` +
      (records > sessions.size ? `, ${records} addresses of this kind` : '') +
      summarizeFieldDemands(own.map((entry) => entry.line)) +
      (outline
        ? `\nOutline, top to bottom (session ${outline.session.id}, step ${outline.step}` +
          (own.length < lines.length
            ? `, without the header and menu of ${page.site.id ?? 'site'}${this.lacking(page)}`
            : '') +
          `):\n${short.text}`
        : '') +
      state +
      (extras.length ? `\nAlso seen on ${pageTitle || url} (${id})\n${joinedExtras}` : '');

    return { text, complete, controlsComplete };
  }

  /** Renders the merged record text for `page`. */
  record(page: SettledPage, options?: PageRecordOptions): string {
    return this.recordWithMeta(page, options).text;
  }

  /** Returns `true` iff `record(page, options)` omits zero controls, lines, or repeats. */
  isCompleteRecord(page: SettledPage, options?: PageRecordOptions): boolean {
    return this.recordWithMeta(page, options).complete;
  }

  /** Renders a compact directory listing of site frames, sibling kinds, and pages ordered by session count. */
  list(): string {
    const kindRows = this.kinds().map(
      ({ id, pages }) =>
        `${id} | ${pages.length} pages of one kind, such as ${clipByTokens(this.title(pages[0]), 20, this.countTokens)} | ` +
        pages
          .slice(0, 12)
          .map((p) => p.id)
          .join(' ') +
        (pages.length > 12 ? ' …' : '') +
        ' |',
    );
    const siteRows = this.sites.map(
      ({ id, name, pages }) =>
        `${id} | header, menu and footer of ${name} | on most of its ${pages.length} pages |`,
    );
    const all = [...this.pages].sort((a, b) => b.sessions.size - a.sessions.size);
    const pageRows = all
      .slice(0, MAX_LISTED_PAGES)
      .map(
        (page) =>
          `${page.id} | ${clipByTokens(this.title(page), 45, this.countTokens)} | ` +
          `${clipByTokens(page.kind, 40, this.countTokens)} | ${page.sessions.size}`,
      );
    if (all.length > pageRows.length) {
      pageRows.push(
        `(${all.length - pageRows.length} more pages, each in few sessions. Search finds them.)`,
      );
    }
    return [...siteRows, ...kindRows, ...pageRows].join('\n');
  }
}

/** Short alias for {@link PageAtlas}. */
export const Atlas = PageAtlas;
