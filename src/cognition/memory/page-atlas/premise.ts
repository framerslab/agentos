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

  const pages: PreparedPremisePage[] = records.map(({ title, url, names }) => {
    const heading = normalizeLabelKey(title.split('|')[0] ?? title);
    const fullTitle = normalizeLabelKey(title);
    const labels = new Set<string>();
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
    return { title, url, heading, fullTitle, labels };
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
  'field|button|tab|module|status|link|option|menu|checkbox|column|dropdown';

const NAMED_CONTROL_RE = {
  after: new RegExp(`^\\s*(?:${CONTROL_ROLES_PATTERN})\\b`, 'i'),
  before: new RegExp(`\\b(?:${CONTROL_ROLES_PATTERN})\\s+(?:named |called |labeled )$`, 'i'),
  called: new RegExp(
    `\\b(?:${CONTROL_ROLES_PATTERN}) (?:named|called|labeled) ([A-Z][\\w-]*(?: [A-Z][\\w-]*){0,4})\\b`,
    'g',
  ),
};

function extractPremiseCandidates(question: string): {
  names: Set<string>;
  pages: Set<string>;
} {
  const names = new Set<string>();
  const pages = new Set<string>();
  if (
    /\b(?:substring\w*|contain(?:s|ing)?|(?:start|begin|end)(?:s|ing)? with|prefix|suffix|such as|for example|e\.g|example|hypothetical|suppose|imagine)\b/i.test(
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
    if (
      /^\s*(?:page|screen|view)\b/i.test(after) ||
      /\b(?:page|screen|view) (?:named )?$/i.test(before)
    ) {
      pages.add(normalizeLabelKey(name));
    } else if (NAMED_CONTROL_RE.after.test(after) || NAMED_CONTROL_RE.before.test(before)) {
      names.add(name);
    }
  }

  const plain = question.replace(quotedRe, ' ');
  const suffixRe = new RegExp(
    `\\b(?:the|The|click|Click|Select|Open) (\\p{Lu}[\\p{L}\\d_-]*(?: [\\p{L}\\d_-]+){0,4}?) (${CONTROL_ROLES_PATTERN}|page|screen|view)\\b`,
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
    if (['page', 'screen', 'view'].includes(role.toLowerCase())) {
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
  if (!names.size || targets.size > 1) return undefined;

  const allPages = sessions.flatMap((session) => session.pages);
  const local = allPages.filter(
    (page) => targets.has(page.heading) || targets.has(page.fullTitle),
  );
  if (targets.size > 0 && !local.length) return undefined;

  for (const name of names) {
    const key = normalizeLabelKey(name);
    if (key.length < 3 || !/\p{L}/u.test(key)) continue;
    const contains = (page: PreparedPremisePage): boolean => page.labels.has(key);
    if (local.some(contains)) continue;
    const found = allPages.find(contains);
    if (found && !local.length) continue;
    if (found) {
      return `${local[0].title} does not show “${name}” in memory. It appears on ${found.title} (${found.url}).`;
    }
    const alternatives = closestRecordedLabels(sessions, key);
    if (alternatives) {
      return `No page in memory shows “${name}”. The closest names are ${alternatives}.`;
    }
  }
  return undefined;
}

/** Short alias for {@link checkControlPremise}. */
export const checkPremise = checkControlPremise;
