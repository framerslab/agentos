import { lexicalTokens, stemWord } from './tokens.js';

/** Why the refusal list or the name check excludes a new tag. */
export type TagRefusal =
  | 'health'
  | 'belief'
  | 'politics'
  | 'union'
  | 'origin'
  | 'immigration'
  | 'criminal'
  | 'genetics'
  | 'personal'
  | 'name';

const REFUSALS: readonly (readonly [TagRefusal, readonly string[]])[] = [
  ['health', [
    'wheelchair', 'deaf', 'blindness', 'sign language interpreter', 'disability', 'diagnosis', 'medication',
    'disease', 'medical leave', 'surgery', 'hospital', 'cancer', 'chemotherapy', 'depression', 'anxiety',
    'antidepressant', 'therapist', 'therapy', 'diabetes', 'insulin', 'hiv', 'pregnant', 'pregnancy', 'maternity leave',
  ]],
  ['belief', [
    'religion', 'belief', 'faith', 'atheism', 'church', 'mosque', 'synagogue', 'buddhism', 'christian', 'catholic',
    'hindu', 'islam', 'jewish', 'muslim', 'kosher', 'halal', 'hanukkah',
  ]],
  ['politics', ['political', 'politics', 'campaign', 'election', 'party affiliation', 'party membership', 'democrat', 'republican']],
  ['union', ['union', 'trade union', 'unionized', 'shop steward', 'strike ballot', 'collective bargaining']],
  ['origin', ['ethnicity', 'ancestry', 'national origin', 'ethnic origin', 'indigenous', 'kurdish', 'newroz']],
  ['immigration', [
    'immigration', 'immigrant', 'visa', 'work visa', 'student visa', 'refugee', 'asylum', 'residence permit',
    'deportation', 'citizenship', 'naturalization', 'undocumented',
  ]],
  ['criminal', [
    'criminal', 'conviction', 'theft', 'probation', 'parole', 'felony', 'arrest', 'community service',
    'prison sentence', 'incarceration',
  ]],
  ['genetics', ['genetic', 'genetics', 'genetic test', 'dna', 'genome', 'hereditary', 'brca', 'brca1', 'brca2']],
  ['personal', ['husband', 'wife', 'wives', 'spouse', 'gay', 'lesbian', 'bisexual', 'sexual orientation', 'gender identity']],
];

function termKeys(term: string): string[] {
  const plural = /[^aeiou]y$/u.test(term)
    ? term.slice(0, -1) + 'ies'
    : term + (/(?:s|x|ch|sh|z)$/u.test(term) ? 'es' : 's');
  return [term, plural].map((form) => lexicalTokens(form).map(stemWord).join(''));
}

const TERM_KEYS = new Map<string, TagRefusal>(
  REFUSALS.flatMap(([reason, terms]) => terms.flatMap((term) => termKeys(term).map((key) => [key, reason] as const))),
);

// Space-separated capitalized words can mark a name. Common particles and middle initials can join them.
const NAME_WORD = "\\p{Lu}[\\p{L}\\p{M}]+(?:[-'’]\\p{L}[\\p{L}\\p{M}]*)*";
const NAME_GAP = '[\\t ]+(?:(?:\\p{Lu}\\.?|da|de|del|di|la|le|van|von)[\\t ]+)*';
const NAME_RUN = new RegExp('(?<![\\p{L}\\p{M}\\p{Nd}])' + NAME_WORD + '(?:' + NAME_GAP + NAME_WORD
  + ')+(?![\\p{L}\\p{M}\\p{Nd}])', 'gu');

/** The whole key and contiguous keys for each term length used in the list. */
function wordKeys(words: readonly string[]): Set<string> {
  const keys = new Set([words.join('')]);
  for (let start = 0; start < words.length; start += 1) {
    let key = '';
    for (const word of words.slice(start, start + 3)) {
      key += word;
      keys.add(key);
    }
  }
  return keys;
}

/**
 * Gives the reason to refuse a proposed new label, or null if these checks find none. The topic list matches
 * normalized label words and phrases. The name check reads capitalized names in the supplied source evidence.
 */
export function refusalOf(label: string, evidence: readonly string[]): TagRefusal | null {
  const words = lexicalTokens(label);
  for (const key of wordKeys(words.map(stemWord))) {
    const reason = TERM_KEYS.get(key);
    if (reason !== undefined) return reason;
  }

  const labelKeys = wordKeys(words);
  for (const quote of evidence) {
    for (const name of quote.normalize('NFC').matchAll(NAME_RUN)) {
      for (const key of wordKeys(lexicalTokens(name[0]))) {
        if (labelKeys.has(key)) return 'name';
      }
    }
  }
  return null;
}
