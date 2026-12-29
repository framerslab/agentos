/**
 * @module voice-pipeline/__tests__/spokenMatch
 *
 * Whether a voice said the text it was asked to say: both texts cut into words the same way, digits and written
 * numbers folded to one form, and the two word sequences compared. The written numbers come from CLDR's spell-out
 * rules for each of the nine languages (spokenNumbers.fixture.json, whose first key names the CLDR commit).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { spokenMatch, spokenWords } from '../spokenMatch.js';
import { foldNumbers } from '../spokenNumbers.js';

describe('spokenMatch', () => {
  it('matches the same text', () => {
    expect(spokenMatch('Nos vemos a las tres.', 'Nos vemos a las tres.', 'es')).toEqual({ match: true, ratio: 1 });
  });
  it('matches through punctuation, case and width', () => {
    expect(spokenMatch('Hello, World!', 'hello world', 'en').match).toBe(true);
    // Fullwidth letters and an ideographic space, written as escapes: the lint step rewrites a literal U+3000 in a source file.
    expect(spokenMatch('ＡＢＣ　ｄｅｆ', 'abc def', 'en').match).toBe(true);
  });
  it('refuses a dropped word, an added sentence and a changed number', () => {
    expect(spokenMatch('We meet at three today', 'We meet at three', 'en').match).toBe(false);
    expect(spokenMatch('We meet at three', 'We meet at three. See you there.', 'en').match).toBe(false);
    expect(spokenMatch('The room holds 15 people', 'The room holds 50 people', 'en').match).toBe(false);
  });
  it('folds a digit run and its written form', () => {
    expect(spokenMatch('We meet at 3', 'We meet at three', 'en').match).toBe(true);
    expect(spokenMatch('Tengo 3 gatos', 'Tengo tres gatos', 'es').match).toBe(true);
    expect(spokenMatch('Ich habe 3 Katzen', 'Ich habe drei Katzen', 'de').match).toBe(true);
  });
  it('keeps two numbers said side by side apart', () => {
    expect(spokenMatch('We need 7 chairs', 'We need three four chairs', 'en').match).toBe(false);
    expect(spokenMatch('We need 3 4 chairs', 'We need three four chairs', 'en').match).toBe(true);
  });
  it('compares a Chinese and a Hindi pair by words', () => {
    expect(spokenWords('我们三点见面。', 'zh-Hans').length).toBeGreaterThan(1);
    expect(spokenMatch('我们三点见面。', '我们三点见面', 'zh-Hans').match).toBe(true);
    expect(spokenMatch('我们三点见面', '我们四点见面', 'zh-Hans').match).toBe(false);
    expect(spokenMatch('हम तीन बजे मिलते हैं।', 'हम तीन बजे मिलते हैं', 'hi').match).toBe(true);
  });
  it('answers no match, and a ratio under one, for words in another order', () => {
    const verdict = spokenMatch('red green blue white', 'red blue green white', 'en');
    expect(verdict.match).toBe(false);
    expect(verdict.ratio).toBeCloseTo(0.75, 5);
  });
  it('answers no match for a reply with no transcript', () => {
    expect(spokenMatch('Hello', '', 'en')).toEqual({ match: false, ratio: 0 });
  });
  it('keeps a time, a date, a fraction, a sign, an amount and a percent as written', () => {
    expect(spokenMatch('The appointment is 3:15', 'The appointment is 3/15', 'en').match).toBe(false);
    expect(spokenMatch('Wait 1/2 hour', 'Wait one two hour', 'en').match).toBe(false);
    expect(spokenMatch('-5', 'five', 'en').match).toBe(false);
    expect(spokenMatch('$5', 'five', 'en').match).toBe(false);
    expect(spokenMatch('5%', '5', 'en').match).toBe(false);
    expect(spokenMatch('Meet at 3:15.', 'meet at 3:15', 'en').match).toBe(true);
    // A hyphen after a letter is no sign.
    expect(spokenMatch('covid-19', 'covid 19', 'en').match).toBe(true);
  });
  it('reads a compound spelling up to 999,999', () => {
    expect(spokenMatch('999999', 'neunhundertneunundneunzigtausendneunhundertneunundneunzig', 'de').match).toBe(true);
    expect(spokenMatch('777777', 'siebenhundertsiebenundsiebzigtausendsiebenhundertsiebenundsiebzig', 'de').match).toBe(true);
    expect(spokenMatch('777777', 'settecentosettantasettemilasettecentosettantasette', 'it').match).toBe(true);
  });
  it('reads a grouped number in any script', () => {
    expect(spokenMatch('१,०००', 'एक हज़ार', 'hi').match).toBe(true);
  });
  it('compares a digit run with a leading zero as written, so a dropped zero of a code does not match', () => {
    expect(spokenMatch('Your code is 0100', 'Your code is one hundred', 'en').match).toBe(false);
    expect(spokenMatch('Agent 007', 'Agent seven', 'en').match).toBe(false);
    expect(spokenMatch('Agent 007', 'Agent 007', 'en').match).toBe(true);
    expect(foldNumbers(['0100', '0', '००७'], 'en')).toEqual(['0100', '0', '007']);
    expect(spokenMatch('0', 'zero', 'en').match).toBe(true);
  });
  it("reads a grouped number in the grouping of the tag's own region", () => {
    // French groups with a narrow no-break space, which NFKC makes a space; written as an escape for the lint step.
    expect(spokenMatch('1 000 personnes', 'mille personnes', 'fr').match).toBe(true);
    expect(spokenMatch('1 000 personnes', 'mille personnes', 'fr-FR').match).toBe(true);
    expect(spokenMatch('12 345', 'douze mille trois cent quarante-cinq', 'fr').match).toBe(true);
    expect(spokenMatch('Tengo 1,000 gatos', 'Tengo mil gatos', 'es-MX').match).toBe(true);
    expect(spokenMatch('Tengo 1.000 gatos', 'Tengo mil gatos', 'es').match).toBe(true);
    expect(spokenMatch('10 000', 'dez mil', 'pt-PT').match).toBe(true);
    // Where a region writes the other point as its decimal mark, the number compares as written.
    expect(spokenMatch('Tengo 1,000 gatos', 'Tengo mil gatos', 'es-ES').match).toBe(false);
    expect(spokenMatch('Tengo 1.000 gatos', 'Tengo mil gatos', 'es-MX').match).toBe(false);
    // A language that does not group with spaces keeps two numbers written side by side apart.
    expect(spokenMatch('We need 3 100 chairs', 'We need three thousand one hundred chairs', 'en').match).toBe(false);
    expect(spokenMatch('We need 3 100 chairs', 'We need three one hundred chairs', 'en').match).toBe(true);
  });
  it('reads a word with an apostrophe as one word without it', () => {
    expect(spokenMatch("don't", 'dont', 'en').match).toBe(true);
    expect(spokenWords("Don’t stop, l'homme! 3:15", 'en')).toEqual(['dont', 'stop', 'lhomme', '3:15']);
  });
  it('cuts the same words where the platform has no Intl.Segmenter', async () => {
    const intl = Intl as unknown as { Segmenter?: unknown };
    const segmenter = intl.Segmenter;
    vi.resetModules();
    delete intl.Segmenter;
    try {
      const fallback = await import('../spokenMatch.js');
      expect(fallback.spokenWords("Don’t stop, l'homme! 3:15", 'en')).toEqual(['dont', 'stop', 'lhomme', '3:15']);
    } finally {
      intl.Segmenter = segmenter;
      vi.resetModules();
    }
  });
  it('reads a long run of digits in time that grows with its length alone', () => {
    // A scan that retried the numeric span from each digit took 16.9 seconds here; one pass takes milliseconds.
    const run = '1'.repeat(50_000);
    const started = performance.now();
    expect(spokenWords(`code ${run} done`, 'en')).toEqual(['code', run, 'done']);
    expect(spokenMatch(run, run, 'en').match).toBe(true);
    expect(performance.now() - started).toBeLessThan(2000);
  });
  it('keeps the comparison of two long texts bounded', () => {
    const words = Array.from({ length: 2000 }, (_, at) => `w${at}`);
    // The shared start and end are counted; past a million pairs of words between them, nothing more is, and the verdict
    // says that its ratio is the least the two share.
    expect(spokenMatch([...words, 'x'].join(' '), ['y', ...words].join(' '), 'en')).toEqual({
      match: false,
      ratio: 0,
      ratioIsFloor: true,
    });
    const long = Array.from({ length: 3000 }, (_, at) => `w${at}`);
    const changed = long.map((word, at) => (at === 1500 ? 'other' : word));
    expect(spokenMatch(long.join(' '), changed.join(' '), 'en').ratio).toBeCloseTo(2999 / 3000, 9);
    expect(spokenMatch(long.join(' '), long.join(' '), 'en')).toEqual({ match: true, ratio: 1 });
  });
  it('flags the ratio of a long text as a floor only when it did not compare the words between two differences', () => {
    // Words of letters alone: a word that mixes letters and digits is cut where they meet and would count as two.
    const text = Array.from({ length: 1100 }, (_, at) => `w${String(at).replace(/\d/g, (digit) => 'abcdefghij'[Number(digit)]!)}`);
    /** The text with its 10th word and the word at `last` written another way. */
    const heard = (last: number): string => text.map((word, at) => (at === 9 || at === last ? `other${word}` : word)).join(' ');
    // 1,081 words lie between the 10th and the 1,090th on each side: over a million pairs, so 9 + 10 of 1,100 are counted.
    const far = spokenMatch(text.join(' '), heard(1089), 'en');
    expect(far.match).toBe(false);
    expect(far.ratio).toBeCloseTo(19 / 1100, 9);
    expect(far.ratioIsFloor).toBe(true);
    // 991 words between the 10th and the 1,000th: compared, and the ratio is the share.
    const near = spokenMatch(text.join(' '), heard(999), 'en');
    expect(near.ratio).toBeCloseTo(1098 / 1100, 9);
    expect('ratioIsFloor' in near).toBe(false);
  });
});

/** The fixture: for each language, the BCP-47 tag the comparison is given, CLDR's rule set, and each number's written form. */
interface NumbersFixture {
  cldr: string;
  languages: Record<string, { tag: string; ruleset: string; forms: Record<string, string> }>;
}

const fixture = JSON.parse(
  readFileSync(new URL('./spokenNumbers.fixture.json', import.meta.url), 'utf8')
) as NumbersFixture;

const NUMBERS = ['0', '7', '15', '21', '50', '99', '100', '101', '365', '1000', '2026'];

describe('foldNumbers against CLDR spell-out', () => {
  it('names the CLDR commit first, and holds the nine launch languages with every number', () => {
    expect(Object.keys(fixture)[0]).toBe('cldr');
    expect(fixture.cldr).toMatch(/unicode-org\/cldr\/tree\/[0-9a-f]{40}\/common\/rbnf/);
    expect(Object.keys(fixture.languages).sort()).toEqual(['de', 'en', 'es', 'fr', 'hi', 'it', 'ko', 'pt', 'zh']);
    for (const { forms } of Object.values(fixture.languages)) expect(Object.keys(forms).sort()).toEqual([...NUMBERS].sort());
  });

  for (const [language, { tag, forms }] of Object.entries(fixture.languages)) {
    it(`folds ${language}'s numbers written as digits and in words to the same word`, () => {
      for (const [digits, written] of Object.entries(forms)) {
        expect(foldNumbers(spokenWords(digits, tag), tag), digits).toEqual([digits]);
        expect(foldNumbers(spokenWords(written, tag), tag), written).toEqual([digits]);
        expect(spokenMatch(digits, written, tag).match, `${digits} against ${written}`).toBe(true);
      }
    });
  }
});
