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

const ELEMENT_LINE_RE =
  /^(\s*)(?:\[([\w.-]+)\]\s*)?([A-Za-z][\w-]*)(?:\s+(['"])((?:\\.|(?!\4)[^\\\r\n])*)\4)?(.*)$/;
const ATTRIBUTE_TOKEN_RE =
  /([A-Za-z]\w*)=(?:(['"])((?:\\.|(?!\2)[^\\\r\n])*)\2|(\w+))|(?<=,\s*)([A-Za-z]\w*)(?=,|$)/g;

function parseTree(
  tree: string,
  patterns: ReadonlyArray<SpokenStatePattern>,
): OutlineNode {
  const root: OutlineNode = { role: 'root', name: '', icon: false, has: {}, children: [], depth: -1 };
  const path: OutlineNode[] = [root];
  for (const line of tree.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const match = line.match(ELEMENT_LINE_RE);
    if (!match) {
      const current = path[path.length - 1];
      current.name = `${current.name} ${cleanText(line)}`.trim();
      continue;
    }
    const [, indent, id, role, , rawName = '', rest] = match;
    const has: Record<string, OutlineAttributeValue> = {};
    for (const attr of rest.matchAll(ATTRIBUTE_TOKEN_RE)) {
      const [, attrKey, , quoted, bare, flag] = attr;
      const targetKey = flag ?? attrKey;
      if (!targetKey) continue;
      has[targetKey] = flag ? true : quoted === undefined ? (bare ?? '') : cleanText(quoted);
    }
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

const STATE_NOTE_PATTERN =
  '(?:checked|not checked|pressed|selected|open|required|disabled|read only|invalid|changed|marked with an icon|has a menu|\\w+ in part)';
const STATE_ENDING_PATTERN = '(?= shows "| has \\d+ options?: |$)';
const VALUED_STATE_RE = new RegExp(` \\((?:= .*?|empty)((?:, ${STATE_NOTE_PATTERN})*)\\)${STATE_ENDING_PATTERN}`);
const NOTED_STATE_RE = new RegExp(` \\(${STATE_NOTE_PATTERN}(?:, ${STATE_NOTE_PATTERN})*\\)${STATE_ENDING_PATTERN}`);
const OFFERS_OPTIONS_RE = / has \d+ options?: .*$/;

/** Strips a control's current value while preserving non-value states such as `required` or `read only`. */
export const withoutValue = (line: string): string =>
  line.replace(VALUED_STATE_RE, (_, notes: string) => (notes ? ` (${notes.slice(2)})` : ''));

/** Strips a control's current value, transient state flags, and selected-option brackets. */
export const controlOf = (line: string): string =>
  withoutValue(line)
    .replace(NOTED_STATE_RE, '')
    .replace(OFFERS_OPTIONS_RE, (options) => options.replace(/[[\]]/g, ''));

/** Identifier pattern matching numbered record codes (e.g. `INC0010123`, `000000148`). */
const RECORD_NUMBER_RE = /\b(?:[A-Z]{2,}[\w-]*\d{3,}|[\w-]*\d{5,})[\w-]*/g;

/** Replaces record IDs (and numeric badges inside links) with `#` so repeated instances share one control shape. */
export const unnumbered = (line: string): string =>
  controlOf(line)
    .replace(RECORD_NUMBER_RE, '#')
    .replace(line.startsWith('link ') ? /\d+/g : /$^/, '#');

/** Canonical lowercase structural identity key for a control line across sessions. */
export const identity = (line: string): string => unnumbered(line).toLowerCase();

/** Extracts availability/obligation constraints (`required`, `read only`, `disabled`) on a control itself. */
export function stateIn(line: string): string {
  const own = line.replace(OFFERS_OPTIONS_RE, '');
  return ['required', 'read only', 'disabled']
    .filter((state) => new RegExp(`[(,] ?${state}[,)]`).test(own))
    .join(' and ');
}

/** Extracts what value or option a control was set to in a rendered line. */
export function stateOf(line: string): string {
  const chosen = line.match(OFFERS_OPTIONS_RE)?.[0].match(/\[[^\]]*\]/g) ?? [];
  return (
    [(line.match(VALUED_STATE_RE) ?? line.match(NOTED_STATE_RE))?.[0].trim(), ...chosen]
      .filter(Boolean)
      .join(' ') || '(nothing set)'
  );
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
    return (
      node.children
        .map((child) => renderInline(child, maxInlineOptions))
        .filter(Boolean)
        .join(' ') || node.name
    );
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
        lines.push(`## ${displayArea}${child.name ? ` ${quoteLabel(child.name)}` : ''}${census(child)}`);
      } else if (child.name && !AREA_ROLE_RE.test(child.role) && !/^RootWebArea$|^Iframe$/i.test(child.role)) {
        if (!compactKey(textsOf(child).join(' ')).includes(compactKey(child.name))) {
          lines.push(child.name);
        }
      }
      renderNodes(child, lines, maxInlineOptions);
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
      (!next || next.startsWith('## ')) &&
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

const ACTION_CALL_RE =
  /^(click|dblclick|fill|select_option|hover|press|focus|clear|check|uncheck|upload_file|drag_and_drop)\(\s*(?:bid\s*=\s*)?(['"])([\w.-]+)\2\s*,?\s*([\s\S]*)\)$/;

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
  const match = trimmed.match(ACTION_CALL_RE);
  if (!match) return trimmed;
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
  const rest = match[4].trim();
  return (
    `${match[1]} ${node.role.toLowerCase()} ` +
    (name ? quoteLabel(name.slice(0, 160)) : '(no name)') +
    (rest ? ` with ${rest}` : '')
  );
}

/** Descriptive alias for {@link readable}. */
export const readableAction = readable;
