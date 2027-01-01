/**
 * @fileoverview Accessibility tree outline normalizer and action resolver.
 *
 * Converts verbose single-element-per-line browser accessibility trees into
 * compact, deterministic page outlines where each control, landmark, text run,
 * and table row appears once in top-to-bottom page order.
 *
 * @module agentos/memory/page-atlas/outline
 */

import type {
  OutlineAttributeValue,
  OutlineNode,
  OutlineOptions,
  PageOutlineResult,
  SpokenStatePattern,
  SpokenStatePatternInput,
} from './types.js';

const ESCAPE_MAP: Readonly<Record<string, string>> = { n: ' ', r: ' ', t: ' ' };
const PRIVATE_USE_RE = /[\uE000-\uF8FF\u200B-\u200F\u2060\uFEFF]/g;

function cleanText(text: string): string {
  return text
    .replace(/\\(?:u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|(.))/gs, (_, u?: string, x?: string, c?: string) =>
      u || x ? String.fromCharCode(parseInt((u ?? x)!, 16)) : (c !== undefined ? (ESCAPE_MAP[c] ?? c) : ''),
    )
    .replace(PRIVATE_USE_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Default spoken screen-reader field state annotations stripped from element
 * labels and promoted to structured field attributes.
 */
export const DEFAULT_SPOKEN_STATE_PATTERNS: readonly SpokenStatePattern[] = [
  {
    pattern: /^Mandatory - (?:must be populated before Submit|preloaded with saved data)\s*/,
    stateFlag: 'required',
  },
  {
    pattern: /^Read only - cannot be modified\s*/,
    stateFlag: 'readonly',
  },
  {
    pattern: /^Field value has changed since last update\s*/,
    stateFlag: 'changed',
  },
  {
    pattern: /^Link opens in new window\s+(?=\S)/,
  },
  {
    pattern: /(?<=\S)\s*This field is required\.?$/,
    stateFlag: 'required',
  },
];

const OPTION_ROLE_RE = /^(?:listbox|menulist)?option$/i;
const CELL_ROLE_RE = /^(?:gridcell|cell|columnheader|rowheader|LayoutTableCell)$/;
const CHOOSER_ROLE_RE = /^(?:combobox|listbox|menulist|MenuListPopup)$/i;
const CONTROL_ROLE_RE =
  /^(?:link|button|togglebutton|textbox|textarea|input|searchbox|combobox|listbox|menulist|MenuListPopup|checkbox|radio|switch|slider|spinbutton|tab|menuitem\w*|treeitem|option|heading|disclosuretriangle|progressbar|meter)$/i;
const AREA_ROLE_RE =
  /^(?:navigation|main|banner|contentinfo|complementary|dialog|alertdialog|alert|form|search|region|toolbar|tablist|tabpanel|menu|menubar|article|feed|group|radiogroup|table|grid|treegrid|figure|status)$/;
const FIELD_ROLE_RE = /^(?:textbox|searchbox|textarea|combobox|listbox|spinbutton|checkbox|radio|switch)$/i;

const AREA_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  banner: 'page header',
  contentinfo: 'page footer',
  complementary: 'sidebar',
};

const DEFAULT_MAX_INLINE_OPTIONS = 80;
const LABEL_MARK = '\u0000';
const HELD_MARK = '\u0001';

function normalizeSpokenPatterns(
  patterns?: ReadonlyArray<SpokenStatePatternInput>,
): ReadonlyArray<SpokenStatePattern> {
  if (!patterns) return DEFAULT_SPOKEN_STATE_PATTERNS;
  return patterns.map((entry) =>
    Array.isArray(entry)
      ? { pattern: entry[0], stateFlag: entry[1] }
      : (entry as SpokenStatePattern),
  );
}

function normalizeLabel(
  rawName: string,
  role: string,
  has: Record<string, OutlineAttributeValue>,
  patterns: ReadonlyArray<SpokenStatePattern>,
): string {
  let name = rawName;
  for (const { pattern, stateFlag, replacement = '' } of patterns) {
    if (!pattern.test(name)) continue;
    name = name.replace(pattern, replacement).trim();
    if (stateFlag && FIELD_ROLE_RE.test(role)) {
      has[stateFlag] = true;
    }
  }
  return name;
}

const isIdChar = (ch: string): boolean =>
  (ch >= 'a' && ch <= 'z') ||
  (ch >= 'A' && ch <= 'Z') ||
  (ch >= '0' && ch <= '9') ||
  ch === '_' ||
  ch === '.' ||
  ch === '-';

const isRoleStartChar = (ch: string): boolean =>
  (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z');

const isRoleBodyChar = (ch: string): boolean =>
  isRoleStartChar(ch) || (ch >= '0' && ch <= '9') || ch === '_' || ch === '-';

const isWordChar = (ch: string): boolean =>
  isRoleStartChar(ch) || (ch >= '0' && ch <= '9') || ch === '_';

function readQuotedSpan(
  input: string,
  openQuoteIndex: number,
): { value: string; nextIndex: number } | null {
  const quoteChar = input[openQuoteIndex];
  let i = openQuoteIndex + 1;
  while (i < input.length) {
    const ch = input[i];
    if (ch === '\r' || ch === '\n') return null;
    if (ch === '\\') {
      if (i + 1 >= input.length) return null;
      i += 2;
      continue;
    }
    if (ch === quoteChar) {
      return { value: input.slice(openQuoteIndex + 1, i), nextIndex: i + 1 };
    }
    i += 1;
  }
  return null;
}

interface ParsedElementLine {
  indent: string;
  id?: string;
  role: string;
  rawName: string;
  rest: string;
}

function parseElementLine(line: string): ParsedElementLine | null {
  const len = line.length;
  let pos = 0;
  while (pos < len && (line[pos] === ' ' || line[pos] === '\t')) {
    pos += 1;
  }
  const indent = line.slice(0, pos);

  let id: string | undefined;
  if (pos < len && line[pos] === '[') {
    let idEnd = pos + 1;
    while (idEnd < len && isIdChar(line[idEnd])) {
      idEnd += 1;
    }
    if (idEnd > pos + 1 && idEnd < len && line[idEnd] === ']') {
      let afterId = idEnd + 1;
      while (afterId < len && (line[afterId] === ' ' || line[afterId] === '\t')) {
        afterId += 1;
      }
      if (afterId < len && isRoleStartChar(line[afterId])) {
        id = line.slice(pos + 1, idEnd);
        pos = afterId;
      }
    }
  }

  if (pos >= len || !isRoleStartChar(line[pos])) {
    return null;
  }
  let roleEnd = pos + 1;
  while (roleEnd < len && isRoleBodyChar(line[roleEnd])) {
    roleEnd += 1;
  }
  const role = line.slice(pos, roleEnd);
  pos = roleEnd;

  let rawName = '';
  let wsEnd = pos;
  while (wsEnd < len && (line[wsEnd] === ' ' || line[wsEnd] === '\t')) {
    wsEnd += 1;
  }
  if (wsEnd > pos && wsEnd < len && (line[wsEnd] === "'" || line[wsEnd] === '"')) {
    const quoted = readQuotedSpan(line, wsEnd);
    if (quoted) {
      rawName = quoted.value;
      pos = quoted.nextIndex;
    }
  }

  return { indent, id, role, rawName, rest: line.slice(pos) };
}

function parseAttributes(rest: string): Record<string, OutlineAttributeValue> {
  const has: Record<string, OutlineAttributeValue> = {};
  const len = rest.length;
  let i = 0;
  let afterComma = false;

  while (i < len) {
    while (i < len && (rest[i] === ' ' || rest[i] === '\t')) {
      i += 1;
    }
    if (i >= len) break;
    if (rest[i] === ',') {
      afterComma = true;
      i += 1;
      continue;
    }
    if (isRoleStartChar(rest[i])) {
      let keyEnd = i + 1;
      while (keyEnd < len && isWordChar(rest[keyEnd])) {
        keyEnd += 1;
      }
      const key = rest.slice(i, keyEnd);
      i = keyEnd;
      if (i < len && rest[i] === '=') {
        afterComma = false;
        i += 1;
        if (i < len && (rest[i] === "'" || rest[i] === '"')) {
          const quoted = readQuotedSpan(rest, i);
          if (quoted) {
            has[key] = cleanText(quoted.value);
            i = quoted.nextIndex;
            continue;
          }
        } else if (i < len && isWordChar(rest[i])) {
          let valEnd = i + 1;
          while (valEnd < len && isWordChar(rest[valEnd])) {
            valEnd += 1;
          }
          has[key] = rest.slice(i, valEnd);
          i = valEnd;
          continue;
        }
      } else if (afterComma) {
        let look = i;
        while (look < len && (rest[look] === ' ' || rest[look] === '\t')) {
          look += 1;
        }
        if (look === len || rest[look] === ',') {
          has[key] = true;
          afterComma = false;
          i = look;
          continue;
        }
      }
      afterComma = false;
      continue;
    }
    afterComma = false;
    i += 1;
  }
  return has;
}

function parseTree(
  tree: string,
  patterns: ReadonlyArray<SpokenStatePattern>,
): OutlineNode {
  const root: OutlineNode = { role: 'root', name: '', icon: false, has: {}, children: [], depth: -1 };
  const path: OutlineNode[] = [root];
  for (const line of tree.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parsed = parseElementLine(line);
    if (!parsed) {
      const current = path[path.length - 1];
      current.name = `${current.name} ${cleanText(line)}`.trim();
      continue;
    }
    const { indent, id, role, rawName, rest } = parsed;
    const has = parseAttributes(rest);
    const icon = /^\s*(?:\\u[ef][0-9a-f]{3}|[\uE000-\uF8FF])/i.test(rawName);
    const node: OutlineNode = {
      ...(id ? { id } : {}),
      role,
      name: normalizeLabel(cleanText(rawName), role, has, patterns),
      icon,
      has,
      children: [],
      depth: indent.length,
    };
    while (path[path.length - 1].depth >= node.depth) {
      path.pop();
    }
    path[path.length - 1].children.push(node);
    path.push(node);
  }
  return root;
}

const compactKey = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const spacedWords = (text: string): string =>
  ` ${text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
const isSelected = (node: OutlineNode): boolean => String(node.has.selected).toLowerCase() === 'true';

function* walkNodes(node: Pick<OutlineNode, 'children'>): Generator<OutlineNode> {
  for (const child of node.children) {
    yield child;
    yield* walkNodes(child);
  }
}

function textsOf(node: Pick<OutlineNode, 'children'>): string[] {
  const texts: string[] = [];
  const visit = (parent: Pick<OutlineNode, 'children'>): void => {
    for (const child of parent.children) {
      if (OPTION_ROLE_RE.test(child.role)) continue;
      if (
        child.name &&
        /^(?:StaticText|text|time|image|term|definition|DescriptionListTerm|DescriptionListDetail)$/i.test(
          child.role,
        )
      ) {
        texts.push(child.name);
      }
      visit(child);
    }
  };
  visit(node);
  return texts;
}

function renderStates(node: OutlineNode, showValue = true): string {
  const { role, name, icon, has } = node;
  const notes: string[] = [];
  const rawValue = has.value;
  const valueStr = typeof rawValue === 'string' ? rawValue : rawValue === true ? 'true' : undefined;
  if (showValue && rawValue !== undefined && (CHOOSER_ROLE_RE.test(role) || (valueStr && valueStr !== name))) {
    notes.push(`= ${valueStr || '(blank)'}`);
  } else if (showValue && !valueStr && /^(?:textbox|searchbox|textarea|spinbutton)$/i.test(role)) {
    notes.push('empty');
  }
  for (const flag of [
    'checked',
    'pressed',
    'selected',
    'expanded',
    'required',
    'disabled',
    'readonly',
    'invalid',
    'changed',
  ]) {
    const value = String(has[flag] ?? '').toLowerCase();
    if (value === 'true' || value === 'mixed') {
      notes.push(
        flag === 'expanded'
          ? 'open'
          : flag === 'readonly'
            ? 'read only'
            : value === 'mixed'
              ? `${flag} in part`
              : flag,
      );
    } else if (
      value === 'false' &&
      ['checkbox', 'radio', 'switch'].includes(role.toLowerCase()) &&
      flag === 'checked'
    ) {
      notes.push('not checked');
    }
  }
  if (icon && FIELD_ROLE_RE.test(role)) notes.push('marked with an icon');
  if (has.hasPopup && !CHOOSER_ROLE_RE.test(role) && String(has.expanded).toLowerCase() !== 'true') {
    notes.push('has a menu');
  }
  return notes.length ? ` (${notes.join(', ')})` : '';
}

const KNOWN_STATE_NOTES = new Set([
  'checked',
  'not checked',
  'pressed',
  'selected',
  'open',
  'required',
  'disabled',
  'read only',
  'invalid',
  'changed',
  'marked with an icon',
  'has a menu',
]);

function isKnownStateNote(part: string): boolean {
  if (KNOWN_STATE_NOTES.has(part)) return true;
  if (!part.endsWith(' in part')) return false;
  const word = part.slice(0, -8);
  if (!word) return false;
  for (let i = 0; i < word.length; i += 1) {
    if (!isWordChar(word[i])) return false;
  }
  return true;
}

const OFFERS_MARKER_RE = / has \d+ options?: /;

interface ParsedControlLine {
  prefix: string;
  stateRaw: string;
  hasValue: boolean;
  notes: string[];
  shows: string;
  offers: string;
}

function findControlLabelEnd(beforeShows: string): number {
  let i = 0;
  const len = beforeShows.length;
  while (i < len && isRoleBodyChar(beforeShows[i])) {
    i += 1;
  }
  if (i === 0 || i >= len || beforeShows[i] !== ' ') return -1;
  i += 1;
  if (beforeShows.startsWith('(no name)', i)) {
    i += 9;
  } else if (beforeShows[i] === '"') {
    const closeQuote = beforeShows.indexOf('"', i + 1);
    if (closeQuote < 0) return -1;
    i = closeQuote + 1;
  } else {
    return -1;
  }
  if (beforeShows.startsWith(' labelled "', i)) {
    const closeLabel = beforeShows.indexOf('"', i + 11);
    if (closeLabel >= 0) {
      i = closeLabel + 1;
    }
  }
  return i;
}

function parseStateInner(
  inner: string,
): { hasValue: boolean; notes: string[] } | null {
  if (!inner) return null;
  const trailingNotes: string[] = [];
  let rest = inner;
  while (rest.length > 0) {
    const commaIdx = rest.lastIndexOf(', ');
    if (commaIdx < 0) break;
    const tail = rest.slice(commaIdx + 2);
    if (!isKnownStateNote(tail)) break;
    trailingNotes.unshift(tail);
    rest = rest.slice(0, commaIdx);
  }
  if (rest === 'empty' || rest.startsWith('= ')) {
    return { hasValue: true, notes: trailingNotes };
  }
  if (isKnownStateNote(rest)) {
    return { hasValue: false, notes: [rest, ...trailingNotes] };
  }
  return null;
}

function splitTailShowsAndOffers(
  tail: string,
): { shows: string; offers: string } | null {
  if (!tail) return { shows: '', offers: '' };
  let rest = tail;
  let shows = '';
  if (rest.startsWith(' shows "')) {
    const closeQuote = rest.indexOf('"', 8);
    if (closeQuote < 0) return null;
    shows = rest.slice(0, closeQuote + 1);
    rest = rest.slice(closeQuote + 1);
  }
  if (!rest) return { shows, offers: '' };
  if (/^ has \d+ options?: /.test(rest)) {
    return { shows, offers: rest };
  }
  return null;
}

function parseControlLine(line: string): ParsedControlLine {
  const labelEnd = findControlLabelEnd(line);
  if (labelEnd > 0) {
    const prefix = line.slice(0, labelEnd);
    const afterLabel = line.slice(labelEnd);

    // First check whether a `shows` / `offers` tail follows directly with no state block.
    const directTail = splitTailShowsAndOffers(afterLabel);
    if (directTail) {
      return {
        prefix,
        stateRaw: '',
        hasValue: false,
        notes: [],
        shows: directTail.shows,
        offers: directTail.offers,
      };
    }

    // Otherwise scan for the `)` that closes the state block and leaves a valid tail.
    if (afterLabel.startsWith(' (')) {
      for (
        let closeIdx = afterLabel.indexOf(')', 2);
        closeIdx >= 2;
        closeIdx = afterLabel.indexOf(')', closeIdx + 1)
      ) {
        const tailParts = splitTailShowsAndOffers(afterLabel.slice(closeIdx + 1));
        if (!tailParts) continue;
        const parsedState = parseStateInner(afterLabel.slice(2, closeIdx));
        if (!parsedState) continue;
        return {
          prefix,
          stateRaw: afterLabel.slice(1, closeIdx + 1),
          hasValue: parsedState.hasValue,
          notes: parsedState.notes,
          shows: tailParts.shows,
          offers: tailParts.offers,
        };
      }
    }
  }

  const offersIdx = line.search(OFFERS_MARKER_RE);
  const beforeOffers = offersIdx >= 0 ? line.slice(0, offersIdx) : line;
  const offers = offersIdx >= 0 ? line.slice(offersIdx) : '';
  return {
    prefix: beforeOffers,
    stateRaw: '',
    hasValue: false,
    notes: [],
    shows: '',
    offers,
  };
}

function isRecordNumberToken(token: string): boolean {
  let consecutiveDigits = 0;
  let maxDigits = 0;
  for (let i = 0; i < token.length; i += 1) {
    const ch = token[i];
    if (ch >= '0' && ch <= '9') {
      consecutiveDigits += 1;
      if (consecutiveDigits > maxDigits) maxDigits = consecutiveDigits;
    } else {
      consecutiveDigits = 0;
    }
  }
  if (maxDigits >= 5) return true;
  if (
    maxDigits >= 3 &&
    token.length >= 5 &&
    token[0] >= 'A' &&
    token[0] <= 'Z' &&
    token[1] >= 'A' &&
    token[1] <= 'Z'
  ) {
    return true;
  }
  return false;
}

function extractBracketedOptions(offers: string): string[] {
  const chosen: string[] = [];
  let openIdx = -1;
  for (let i = 0; i < offers.length; i += 1) {
    const ch = offers[i];
    if (ch === '[') {
      openIdx = i;
    } else if (ch === ']' && openIdx >= 0) {
      chosen.push(offers.slice(openIdx, i + 1));
      openIdx = -1;
    }
  }
  return chosen;
}

/** Strips a control's current value while preserving non-value states such as `required` or `read only`. */
export const withoutValue = (line: string): string => {
  const parsed = parseControlLine(line);
  if (!parsed.hasValue) return line;
  const noteBlock = parsed.notes.length ? ` (${parsed.notes.join(', ')})` : '';
  return `${parsed.prefix}${noteBlock}${parsed.shows}${parsed.offers}`;
};

/** Strips a control's current value, transient state flags, and selected-option brackets. */
export const controlOf = (line: string): string => {
  const parsed = parseControlLine(line);
  const cleanOffers = parsed.offers ? parsed.offers.replace(/[[\]]/g, '') : '';
  return `${parsed.prefix}${parsed.shows}${cleanOffers}`;
};

/** Replaces record IDs (and numeric badges inside links) with `#` so repeated instances share one control shape. */
export const unnumbered = (line: string): string =>
  controlOf(line)
    .replace(/[A-Za-z0-9_][\w-]*/g, (token) => (isRecordNumberToken(token) ? '#' : token))
    .replace(line.startsWith('link ') ? /\d+/g : /$^/, '#');

/** Canonical lowercase structural identity key for a control line across sessions. */
export const identity = (line: string): string => unnumbered(line).toLowerCase();

/** Extracts availability/obligation constraints (`required`, `read only`, `disabled`) on a control itself. */
export function stateIn(line: string): string {
  const parsed = parseControlLine(line);
  if (parsed.stateRaw) {
    const noteSet = new Set(parsed.notes);
    return ['required', 'read only', 'disabled'].filter((s) => noteSet.has(s)).join(' and ');
  }
  const own = parsed.prefix + parsed.shows;
  return ['required', 'read only', 'disabled']
    .filter((state) => new RegExp(`[(,] ?${state}[,)]`).test(own))
    .join(' and ');
}

/** Extracts what value or option a control was set to in a rendered line. */
export function stateOf(line: string): string {
  const parsed = parseControlLine(line);
  const chosen = parsed.offers ? extractBracketedOptions(parsed.offers) : [];
  return [parsed.stateRaw, ...chosen].filter(Boolean).join(' ') || '(nothing set)';
}

function quoteLabel(name: string): string {
  return `"${name.replace(/"/g, "'")}"`;
}

const COUNTED_CONTAINERS: Readonly<Record<string, readonly [unit: string, rolePattern: RegExp]>> = {
  tablist: ['tab', /^tab$/i],
  menu: ['item', /^menuitem/i],
  menubar: ['item', /^menuitem/i],
  radiogroup: ['choice', /^radio$/i],
  table: ['row', /^row$/i],
  grid: ['row', /^row$/i],
  treegrid: ['row', /^row$/i],
};

function census(node: OutlineNode): string {
  const rule = COUNTED_CONTAINERS[node.role.toLowerCase()];
  if (!rule) return '';
  let count = 0;
  const visit = (parent: OutlineNode): void => {
    for (const child of parent.children) {
      if (child.role.toLowerCase() === node.role.toLowerCase()) continue;
      const isHeaderRow =
        rule[0] === 'row' &&
        child.children.length > 0 &&
        child.children.every((c) => c.role === 'columnheader');
      if (rule[1].test(child.role) && !isHeaderRow) count += 1;
      visit(child);
    }
  };
  visit(node);
  return count ? ` (${count} ${rule[0]}${count === 1 ? '' : 's'})` : '';
}

function describeControl(node: OutlineNode, maxInlineOptions: number): string {
  const texts = textsOf(node);
  const name = node.name || texts.join(' ');
  const rawValue = typeof node.has.value === 'string' ? node.has.value : '';
  const known = spacedWords(`${name} ${rawValue}`);
  const extra = node.name ? texts.filter((t) => compactKey(t) && !known.includes(spacedWords(t))) : [];
  const options = CHOOSER_ROLE_RE.test(node.role)
    ? [...walkNodes(node)].filter((child) => OPTION_ROLE_RE.test(child.role))
    : [];
  const shown = options.filter((child, idx) => idx < maxInlineOptions || isSelected(child));
  let line =
    `${node.role.toLowerCase()} ${name ? quoteLabel(name) : '(no name)'}` +
    renderStates(node, !shown.some(isSelected));
  if (extra.length) line += ` shows ${quoteLabel(extra.join(' '))}`;
  if (options.length) {
    line +=
      ` has ${options.length} ${options.length === 1 ? 'option' : 'options'}: ` +
      shown
        .map((child) => {
          const label = child.name || '(blank)';
          const disabled = String(child.has.disabled).toLowerCase() === 'true';
          return (isSelected(child) ? `[${label}]` : label) + (disabled ? ' (disabled)' : '');
        })
        .join(' | ');
    if (options.length > shown.length) {
      line += ` | and ${options.length - shown.length} more`;
    }
  }
  return line;
}

function renderInline(node: OutlineNode, maxInlineOptions: number): string {
  if (node.role === 'StaticText') return node.name;
  if (CONTROL_ROLE_RE.test(node.role)) return describeControl(node, maxInlineOptions);
  const inner = node.children
    .map((child) => renderInline(child, maxInlineOptions))
    .filter(Boolean)
    .join(' ');
  return node.name && !compactKey(inner).includes(compactKey(node.name))
    ? `${node.name} ${inner}`.trim()
    : inner || node.name;
}

function hasControls(node: OutlineNode): boolean {
  for (const child of walkNodes(node)) {
    if (CONTROL_ROLE_RE.test(child.role)) return true;
  }
  return false;
}

function renderCellText(node: OutlineNode, maxInlineOptions: number): string {
  if (hasControls(node)) {
    const inner = node.children
      .map((child) => renderInline(child, maxInlineOptions))
      .filter(Boolean)
      .join(' ');
    return node.name && !compactKey(inner).includes(compactKey(node.name))
      ? `${node.name} ${inner}`.trim()
      : inner || node.name;
  }
  const known = spacedWords(node.name);
  const extra = textsOf(node).filter((t) => !known.includes(spacedWords(t)));
  return [node.name, ...extra].join(' ').trim() || renderInline(node, maxInlineOptions);
}

function renderNodes(
  node: Pick<OutlineNode, 'role' | 'children'>,
  lines: string[],
  maxInlineOptions: number,
): void {
  let sentence: string[] = [];
  const flush = (): void => {
    const text = sentence
      .join(' ')
      .replace(/\s+([,.;:!?])/g, '$1')
      .trim();
    sentence = [];
    if (compactKey(text)) lines.push(text);
  };

  for (const child of node.children) {
    if (child.role === 'StaticText') {
      if (child.name) sentence.push(child.name);
      continue;
    }
    if (/^(?:strong|emphasis|time|superscript|subscript|mark|code|abbr|LineBreak)$/i.test(child.role)) {
      const text = renderInline(child, maxInlineOptions);
      if (text) sentence.push(text);
      continue;
    }
    flush();
    if (OPTION_ROLE_RE.test(child.role) && CHOOSER_ROLE_RE.test(node.role)) continue;
    if (/^(?:LabelText|Legend)$/.test(child.role)) {
      const text = textsOf(child).join(' ');
      if (compactKey(text)) lines.push(LABEL_MARK + text);
      const inner: string[] = [];
      renderNodes(
        {
          role: child.role,
          children: child.children.filter((c) => c.role !== 'StaticText'),
        },
        inner,
        maxInlineOptions,
      );
      for (const line of inner) {
        if (compactKey(line) !== compactKey(text)) lines.push(line);
      }
      continue;
    }
    if (/^paragraph$/i.test(child.role)) {
      const text = renderInline(child, maxInlineOptions).replace(/\s+([,.;:!?])/g, '$1');
      if (compactKey(text)) lines.push(text);
    } else if (/^(?:row|LayoutTableRow)$/.test(child.role)) {
      const cells = child.children.filter((inner) => CELL_ROLE_RE.test(inner.role));
      const words = (cells.length ? cells : child.children).map((inner) => {
        const text = renderCellText(inner, maxInlineOptions);
        const sortAttr = inner.role === 'columnheader' && inner.has.sort ? ` (sorted ${String(inner.has.sort)})` : '';
        return `${text || '-'}${sortAttr}`;
      });
      const named =
        child.name && !spacedWords(words.join(' ')).includes(spacedWords(child.name))
          ? `${child.name} | `
          : '';
      const filled = words.filter((w) => w !== '-').length;
      const controls = [...walkNodes(child)].filter((inner) => CONTROL_ROLE_RE.test(inner.role));
      if (controls.length && (words.join(' | ').length > 500 || (filled === 1 && controls.length > 1))) {
        renderNodes(child, lines, maxInlineOptions);
      } else if (filled) {
        const prefix =
          cells.length && cells.every((c) => c.role === 'columnheader') ? 'table columns: ' : 'row: ';
        lines.push(`${prefix}${named}${words.join(' | ')}`);
        for (const inner of controls) {
          if (FIELD_ROLE_RE.test(inner.role) || /^(?:button|tab|menuitem\w*)$/i.test(inner.role)) {
            lines.push(HELD_MARK + describeControl(inner, maxInlineOptions));
          }
        }
      }
    } else if (CONTROL_ROLE_RE.test(child.role)) {
      lines.push(describeControl(child, maxInlineOptions));
      for (const inner of child.children) {
        if (hasControls(inner) || CONTROL_ROLE_RE.test(inner.role)) {
          renderNodes({ role: child.role, children: [inner] }, lines, maxInlineOptions);
        }
      }
    } else if (/^image$/i.test(child.role)) {
      if (child.name) lines.push(`image ${quoteLabel(child.name)}`);
      renderNodes(child, lines, maxInlineOptions);
    } else {
      const role = child.role.toLowerCase();
      if (
        AREA_ROLE_RE.test(child.role) &&
        (child.name ||
          /^(?:navigation|main|banner|contentinfo|complementary|dialog|alertdialog|tablist)$/.test(child.role))
      ) {
        const displayArea = AREA_DISPLAY_NAMES[role] ?? role;
        const headingLine = `## ${displayArea}${child.name ? ` ${quoteLabel(child.name)}` : ''}${census(child)}`;
        const innerLines: string[] = [];
        renderNodes(child, innerLines, maxInlineOptions);
        if (
          innerLines.length > 0 ||
          /^## (?:dialog|alertdialog|alert|form|article|tablist) "/.test(headingLine)
        ) {
          lines.push(headingLine, ...innerLines);
        }
      } else {
        if (child.name && !AREA_ROLE_RE.test(child.role) && !/^RootWebArea$|^Iframe$/i.test(child.role)) {
          if (!compactKey(textsOf(child).join(' ')).includes(compactKey(child.name))) {
            lines.push(child.name);
          }
        }
        renderNodes(child, lines, maxInlineOptions);
      }
    }
  }
  flush();
}

function tidyOutlineLines(rawLines: string[]): string[] {
  const lines = [...rawLines];
  const kept: string[] = [];
  const nameOf = (other?: string): string => other?.match(/^[a-z]+ "([^"]*)"/)?.[1] ?? '';

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const next = lines[i + 1];
    if (
      line.startsWith('## ') &&
      !next &&
      !/^## (?:dialog|alertdialog|alert|form|article|tablist) "/.test(line)
    ) {
      continue;
    }
    if (line.startsWith(LABEL_MARK)) {
      const words = line
        .slice(1)
        .toLowerCase()
        .match(/[\p{L}\p{N}]+/gu);
      const near = [1, 2, 3, 4, -1]
        .map((step) => lines[i + step])
        .filter((other): other is string => /^[a-z]+ "/.test(other ?? ''));
      if (
        !/^\p{N}+$/u.test(line.slice(1)) &&
        near.some(
          (other) =>
            words?.every((word) => spacedWords(other).includes(` ${word} `)) &&
            (!line.includes('*') || /\*|required/.test(other)),
        )
      ) {
        continue;
      }
      const text = line.slice(1);
      const named = next?.match(/^(\w+) (?:"[^"]*"|\(no name\))/);
      if (named && FIELD_ROLE_RE.test(named[1])) {
        lines[i + 1] = `${named[0]} labelled ${quoteLabel(text)}${next.slice(named[0].length)}`;
      } else {
        kept.push(text);
      }
    } else {
      const isPlainText =
        !nameOf(line) && !/^(?:## |row: |table columns: |[a-z]+ \(no name\))/.test(line);
      if (isPlainText && !/^\p{N}+$/u.test(line)) {
        const lastKept = kept.length > 0 ? kept[kept.length - 1] : undefined;
        if (
          line === lastKept ||
          spacedWords(nameOf(next)).includes(spacedWords(line)) ||
          spacedWords(nameOf(lines[i - 1])) === spacedWords(line)
        ) {
          continue;
        }
      }
      kept.push(line);
    }
  }
  return kept;
}

/**
 * Normalizes a browser accessibility tree into deduplicated page lines,
 * controls held inside table rows, distinct element names, and an ID map.
 */
export function outline(tree: string, options?: OutlineOptions): PageOutlineResult {
  const patterns = normalizeSpokenPatterns(options?.spokenStatePatterns);
  const maxInlineOptions = options?.maxInlineOptions ?? DEFAULT_MAX_INLINE_OPTIONS;
  const root = parseTree(tree, patterns);
  const names = new Set<string>();
  const elements = new Map<string, OutlineNode>();
  let title = '';
  for (const node of walkNodes(root)) {
    if (/^RootWebArea$/i.test(node.role)) {
      if (!title) title = node.name;
    } else if (node.name && node.name.length <= 160) {
      names.add(node.name);
    }
    if (node.id) elements.set(node.id, node);
  }
  const rawLines: string[] = [];
  renderNodes(root, rawLines, maxInlineOptions);
  const isHeld = (line: string): boolean => line.startsWith(HELD_MARK);
  return {
    title,
    lines: tidyOutlineLines(rawLines.filter((line) => !isHeld(line))),
    held: rawLines.filter(isHeld).map((line) => line.slice(1)),
    names,
    elements,
  };
}

/** Descriptive alias for {@link outline}. */
export const outlineAccessibilityTree = outline;

const ACTION_PREFIX_RE =
  /^(click|dblclick|fill|select_option|hover|press|focus|clear|check|uncheck|upload_file|drag_and_drop)\(\s*(?:bid\s*=\s*)?(['"])([\w.-]+)\2/;

/**
 * Rewrites an element-ID action expression such as `click('b78')` into a
 * human-readable action (`click button "Manage Attachments"`) using the
 * element maps from the pages where the action occurred.
 */
export function readable(
  action: string,
  ...pages: Array<ReadonlyMap<string, OutlineNode> | undefined>
): string {
  const trimmed = action.trim();
  if (!trimmed.endsWith(')')) return trimmed;
  const match = trimmed.match(ACTION_PREFIX_RE);
  if (!match) return trimmed;
  const tail = trimmed.slice(match[0].length, -1).trim();
  if (tail.length > 0 && !tail.startsWith(',')) return trimmed;
  const rest = tail.startsWith(',') ? tail.slice(1).trim() : '';

  let node: OutlineNode | undefined;
  for (const elements of pages) {
    const candidate = elements?.get(match[3]);
    if (candidate) {
      node = candidate;
      break;
    }
  }
  if (!node) return trimmed;
  const name = node.name || textsOf(node).join(' ');
  return (
    `${match[1]} ${node.role.toLowerCase()} ` +
    (name ? quoteLabel(name.slice(0, 160)) : '(no name)') +
    (rest ? ` with ${rest}` : '')
  );
}

/** Descriptive alias for {@link readable}. */
export const readableAction = readable;
