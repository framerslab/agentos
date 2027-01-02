/**
 * @fileoverview Deterministic control-premise verifier for recorded pages.
 *
 * Indexes every observed accessible control label per page using character
 * bigrams so questions assuming a nonexistent or misplaced button, tab, field,
 * option, or column receive an immediate factual premise check naming where the
 * control actually lives or the closest recorded control names.
 *
 * @module agentos/memory/page-atlas/premise
 */

import type {
  PremiseLabelEntry,
  PremisePageInput,
  PreparedPremisePage,
  PreparedPremiseSession,
} from './types.js';

const normalizeLabelKey = (text: string): string =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

function characterPairs(text: string): Set<string> {
  const grams = new Set<string>();
  for (let i = 1; i < text.length; i += 1) {
    grams.add(text.slice(i - 1, i + 1));
  }
  return grams;
}

/**
 * Indexes a session's recorded page titles and control names into normalized
 * per-page label sets and a character-bigram index for fast premise checks.
 */
export function preparePremisePages(
  records: ReadonlyArray<PremisePageInput>,
): PreparedPremiseSession {
  const distinct = new Map<string, PremiseLabelEntry>();
  const byPair = new Map<string, PremiseLabelEntry[]>();

  const pages: PreparedPremisePage[] = records.map(({ title, url, names, beyond }) => {
    const heading = normalizeLabelKey(title.split('|')[0] ?? title);
    const fullTitle = normalizeLabelKey(title);
    const labels = new Set<string>();
    const complete = !(beyond && beyond > 0);
    for (const name of names) {
      const key = normalizeLabelKey(name);
      if (key.length < 2) continue;
      labels.add(key);
      if (key.length > 100 || distinct.has(key)) continue;
      const grams = characterPairs(key);
      const entry: PremiseLabelEntry = {
        key,
        name,
        title,
        url,
        size: grams.size,
        order: distinct.size,
      };
      distinct.set(key, entry);
      for (const gram of grams) {
        let bucket = byPair.get(gram);
        if (!bucket) {
          bucket = [];
          byPair.set(gram, bucket);
        }
        bucket.push(entry);
      }
    }
    return { title, url, heading, fullTitle, labels, complete };
  });

  const iter = distinct.values();
  const first = iter.next().value;
  const second = iter.next().value;
  const fallback = [first, second].filter((entry): entry is PremiseLabelEntry => Boolean(entry));
  return { pages, byPair, fallback };
}

/** Short alias for {@link preparePremisePages}. */
export const preparePages = preparePremisePages;

const CONTROL_ROLES_PATTERN =
  'field|button|tab|module|status|link|option|menu|checkbox|column|dropdown|section|panel|filter|toggle|switch|radio|action|icon|input|textbox';

const PAGE_TARGETS_PATTERN =
  'page|screen|view|form|table|grid|list|dialog|dashboard|modal';
const PAGE_TARGET_SET = new Set(PAGE_TARGETS_PATTERN.split('|'));
// Only ambiguous role words that double as transitive verbs ("filter the list", "switch the view",
// "toggle the panel", "link the account") get the direct-object determiner guard; pure noun roles
// such as "button" still match in "click the Archive button a second time".
const CONTROL_PURE_NOUN_ROLES =
  'button|tab|module|status|option|menu|checkbox|column|dropdown|section|panel|radio|action|icon|textbox';
const CONTROL_AMBIGUOUS_VERB_ROLES = 'field|link|filter|toggle|switch|input';
const CONTROL_NOUN_ROLE_PATTERN = `(?:${CONTROL_PURE_NOUN_ROLES}|(?:${CONTROL_AMBIGUOUS_VERB_ROLES})(?!\\s+(?:the|a|an|all|any|this|these|those|my|our|your|its)\\b))`;
const PAGE_TARGET_AFTER_RE = new RegExp(
  `^\\s*(?:${PAGE_TARGETS_PATTERN})\\b(?!\\s+${CONTROL_NOUN_ROLE_PATTERN}\\b)`,
  'i',
);
const PAGE_TARGET_BEFORE_RE = new RegExp(
  `\\b(?:${PAGE_TARGETS_PATTERN}) (?:named |called |labeled )?$`,
  'i',
);

const NAMED_CONTROL_RE = {
  after: new RegExp(`^\\s*(?:${CONTROL_ROLES_PATTERN})\\b`, 'i'),
  before: new RegExp(`\\b(?:${CONTROL_ROLES_PATTERN})\\s+(?:named |called |labeled )$`, 'i'),
  called: new RegExp(
    `\\b(?:${CONTROL_ROLES_PATTERN}) (?:named|called|labeled) ([A-Z][\\w-]*(?: [A-Z][\\w-]*){0,4})\\b`,
    'g',
  ),
};

const META_STRING_CONTAIN_RE =
  /\bcontain(?:s|ing)?\s+(?:the\s+)?(?:word|words|letter|letters|character|characters|substring|phrase)\b/i;

function extractPremiseCandidates(question: string): {
  names: Set<string>;
  pages: Set<string>;
} {
  const names = new Set<string>();
  const pages = new Set<string>();
  if (
    META_STRING_CONTAIN_RE.test(question) ||
    /\b(?:substring\w*|(?:start|begin|end)(?:s|ing)? with|prefix|suffix|such as|for example|e\.g|example|hypothetical|suppose|imagine)\b/i.test(
      question,
    ) ||
    /^\s*(?:\([A-Z]\)|[A-Z][.)])\s+/im.test(question)
  ) {
    return { names, pages };
  }

  const quotedRe = /["“\x60]([^"”\x60\n]{2,80})["”\x60]|(?<!\w)['‘]([^'’\n]{2,80})['’](?!\w)/gu;
  for (const hit of question.matchAll(quotedRe)) {
    const name = hit[1] ?? hit[2];
    if (!name) continue;
    const hitIndex = hit.index ?? 0;
    const after = question.slice(hitIndex + hit[0].length);
    const before = question.slice(0, hitIndex);
    if (PAGE_TARGET_AFTER_RE.test(after) || PAGE_TARGET_BEFORE_RE.test(before)) {
      pages.add(normalizeLabelKey(name));
    } else if (NAMED_CONTROL_RE.after.test(after) || NAMED_CONTROL_RE.before.test(before)) {
      names.add(name);
    }
  }

  const plain = question.replace(quotedRe, ' ');
  const suffixRe = new RegExp(
    `\\b(?:the|The|click|Click|Select|Open) (\\p{Lu}[\\p{L}\\d_-]*(?: [\\p{L}\\d_-]+){0,4}?) (${CONTROL_NOUN_ROLE_PATTERN}|(?:${PAGE_TARGETS_PATTERN})(?!\\s+${CONTROL_NOUN_ROLE_PATTERN}\\b))\\b`,
    'gu',
  );
  for (const [, name, role] of plain.matchAll(suffixRe)) {
    if (
      /\b(?:the|from|which|can|my|your|on|in|is|to|with|for|using|what|where|how|does|click|select|open)\b/i.test(
        name,
      )
    ) {
      continue;
    }
    if (PAGE_TARGET_SET.has(role.toLowerCase())) {
      pages.add(normalizeLabelKey(name));
    } else {
      names.add(name);
    }
  }

  for (const [, name] of plain.matchAll(NAMED_CONTROL_RE.called)) {
    names.add(name);
  }
  return { names, pages };
}

function closestRecordedLabels(
  sessions: ReadonlyArray<PreparedPremiseSession>,
  targetKey: string,
): string {
  const queryPairs = characterPairs(targetKey);
  const best: Array<{ score: number; session: number; entry: PremiseLabelEntry }> = [];

  for (let sIdx = 0; sIdx < sessions.length; sIdx += 1) {
    const { byPair, fallback } = sessions[sIdx];
    const counts = new Map<PremiseLabelEntry, number>(
      fallback.map((entry) => [entry, 0] as const),
    );
    for (const gram of queryPairs) {
      for (const entry of byPair.get(gram) ?? []) {
        counts.set(entry, (counts.get(entry) ?? 0) + 1);
      }
    }
    for (const [entry, shared] of counts) {
      const denom = queryPairs.size + entry.size;
      const score = denom > 0 ? (2 * shared) / denom : 0;
      if (best.length === 2 && score < best[1].score) continue;
      if (best.some((hit) => hit.entry.key === entry.key)) continue;
      best.push({ score, session: sIdx, entry });
      best.sort(
        (a, b) =>
          b.score - a.score ||
          a.session - b.session ||
          a.entry.order - b.entry.order,
      );
      if (best.length > 2) best.length = 2;
    }
  }

  return best
    .map(({ entry }) => `“${entry.name}” on ${entry.title} (${entry.url})`)
    .join(', ');
}

/**
 * Checks whether a question presupposes a control on a page (or anywhere in
 * memory) that never appeared there, returning a factual contradiction note or
 * `undefined` when all named premises are satisfied or unconstrained.
 */
export function checkControlPremise(
  sessions: ReadonlyArray<PreparedPremiseSession>,
  question: string,
): string | undefined {
  const { names, pages: targets } = extractPremiseCandidates(question);
  if (!names.size) return undefined;

  const allPages = sessions.flatMap((session) => session.pages);
  if (!allPages.length) return undefined;

  const local: PreparedPremisePage[] = [];
  let everyTargetMatchedAndComplete = targets.size >= 1 && targets.size <= 2;
  if (everyTargetMatchedAndComplete) {
    for (const targetKey of targets) {
      const matched = allPages.filter(
        (page) => page.heading === targetKey || page.fullTitle === targetKey,
      );
      if (!matched.length || matched.some((page) => page.complete === false)) {
        everyTargetMatchedAndComplete = false;
        break;
      }
      for (const page of matched) {
        if (!local.includes(page)) local.push(page);
      }
    }
  }

  const allPagesComplete = allPages.every((page) => page.complete !== false);
  const findings: string[] = [];

  for (const name of names) {
    const key = normalizeLabelKey(name);
    if (key.length < 3 || !/\p{L}/u.test(key)) continue;
    const contains = (page: PreparedPremisePage): boolean => page.labels.has(key);
    const found = allPages.find(contains);

    if (!found) {
      if (
        allPagesComplete &&
        (targets.size === 0 || targets.size > 2 || everyTargetMatchedAndComplete)
      ) {
        const alternatives = closestRecordedLabels(sessions, key);
        if (alternatives) {
          findings.push(`No page in memory shows “${name}”. The closest names are ${alternatives}.`);
        }
      }
      continue;
    }

    if (everyTargetMatchedAndComplete && !local.some(contains)) {
      const distinctTitles = [...new Set(local.map((page) => page.title))];
      if (distinctTitles.length === 1) {
        findings.push(
          `${distinctTitles[0]} does not show “${name}” in memory. It appears on ${found.title} (${found.url}).`,
        );
      } else {
        findings.push(
          `${distinctTitles.join(' and ')} do not show “${name}” in memory. It appears on ${found.title} (${found.url}).`,
        );
      }
    }
  }

  return findings.length > 0 ? findings.join(' ') : undefined;
}

/** Short alias for {@link checkControlPremise}. */
export const checkPremise = checkControlPremise;
