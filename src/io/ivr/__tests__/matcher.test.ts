/**
 * @fileoverview The IVR choice matcher: keys, keywords on word boundaries, keys said as words, and the classifier
 * fallback consulted only on a no-match, with a bounded time and no words in its log line.
 */

import { describe, expect, expectTypeOf, it, vi } from 'vitest';

import { createIvrMatcher, type IvrMatcher } from '../matcher.js';
import { registerKeyWords, spokenKeys } from '../numberWords.js';
import type { IIntentClassifier } from '../types.js';

const MENU = {
  sales: { digits: '1', keywords: ['sales'] },
  support: { digits: '2', keywords: ['support', 'help'] },
  cancel: { digits: '01', keywords: ['cancel order'] },
  no: { digits: '9', keywords: ['no'] },
};

describe('createIvrMatcher', () => {
  it('matches keys to the choice with those digits, and nothing else', () => {
    const matcher = createIvrMatcher(MENU);
    expect(matcher.matchDigits('2')).toBe('support');
    expect(matcher.matchDigits('01')).toBe('cancel');
    expect(matcher.matchDigits('3')).toBeNull();
    expect(matcher.matchDigits('')).toBeNull();
  });

  it('matches keywords on whole words, never inside a word', async () => {
    const matcher = createIvrMatcher(MENU);
    expect(await matcher.matchSpeech('I need help')).toEqual({ choiceId: 'support', by: 'keywords' });
    expect(await matcher.matchSpeech('No.')).toEqual({ choiceId: 'no', by: 'keywords' });
    expect(await matcher.matchSpeech('I know')).toBeNull();
    expect(await matcher.matchSpeech('helpful')).toBeNull();
  });

  it('matches a phrase only when its words are adjacent and in order', async () => {
    const matcher = createIvrMatcher(MENU);
    expect(await matcher.matchSpeech('cancel order please')).toEqual({ choiceId: 'cancel', by: 'keywords' });
    expect(await matcher.matchSpeech('please cancel my order')).toBeNull();
    expect(await matcher.matchSpeech('order cancel')).toBeNull();
  });

  it('matches keys said as words or digits', async () => {
    const matcher = createIvrMatcher(MENU);
    expect(await matcher.matchSpeech('two')).toEqual({ choiceId: 'support', by: 'number-words' });
    expect(await matcher.matchSpeech('2')).toEqual({ choiceId: 'support', by: 'number-words' });
    expect(await matcher.matchSpeech('oh one')).toEqual({ choiceId: 'cancel', by: 'number-words' });
    expect(await matcher.matchSpeech('press two please')).toBeNull();
  });

  it('does not call the classifier when a keyword matches, and takes its answer on a no-match', async () => {
    const classify = vi.fn<IIntentClassifier['classify']>(async () => 'sales');
    const matcher = createIvrMatcher(MENU, { classifier: { classify } });
    expect(await matcher.matchSpeech('support please')).toEqual({ choiceId: 'support', by: 'keywords' });
    expect(classify).not.toHaveBeenCalled();
    expect(await matcher.matchSpeech('I want to buy something')).toEqual({ choiceId: 'sales', by: 'classifier' });
    expect(classify).toHaveBeenCalledWith('I want to buy something', ['sales', 'support', 'cancel', 'no'], expect.any(AbortSignal));
  });

  it('ignores a classifier answer that is not a choice, with one warning that names no words', async () => {
    const warn = vi.fn();
    const matcher = createIvrMatcher(MENU, { classifier: { classify: async () => 'refunds' }, logger: { warn } });
    expect(await matcher.matchSpeech('refund my order')).toBeNull();
    expect(warn.mock.calls).toEqual([['IVR classifier answered no choice']]);
  });

  it('gives up on a classifier that times out, aborts it, and logs one line without the words', async () => {
    vi.useFakeTimers();
    try {
      let aborted = false;
      const warn = vi.fn();
      const classify: IIntentClassifier['classify'] = (_text, _ids, signal) => new Promise((resolve) => {
        signal.addEventListener('abort', () => { aborted = true; resolve('sales'); });
      });
      const matcher = createIvrMatcher(MENU, { classifier: { classify }, classifierTimeoutMs: 500, logger: { warn } });
      const result = matcher.matchSpeech('my account number is 4242');
      await vi.advanceTimersByTimeAsync(500);
      expect(await result).toBeNull();
      expect(aborted).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/account|4242/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps written key symbols, so "*9" and "9#" never pick the choice for 9', async () => {
    const matcher = createIvrMatcher({ nine: { digits: '9' }, starNine: { digits: '*9' }, nineHash: { digits: '9#' } });
    expect(await matcher.matchSpeech('*9')).toEqual({ choiceId: 'starNine', by: 'number-words' });
    expect(await matcher.matchSpeech('star nine')).toEqual({ choiceId: 'starNine', by: 'number-words' });
    expect(await matcher.matchSpeech('9#')).toEqual({ choiceId: 'nineHash', by: 'number-words' });
    expect(await matcher.matchSpeech('9')).toEqual({ choiceId: 'nine', by: 'number-words' });
  });

  it('keeps an empty choice id when keys said as words pick it', async () => {
    expect(await createIvrMatcher({ '': { digits: '2' } }).matchSpeech('two')).toEqual({ choiceId: '', by: 'number-words' });
  });

  it('returns null at once when the caller aborts, even if the classifier then answers a choice', async () => {
    let answer!: (id: string) => void;
    const classify: IIntentClassifier['classify'] = () => new Promise((resolve) => { answer = resolve; });
    const matcher = createIvrMatcher(MENU, { classifier: { classify } });
    const controller = new AbortController();
    const result = matcher.matchSpeech('I would like to buy', controller.signal);
    await Promise.resolve();
    controller.abort();
    answer('sales');
    expect(await result).toBeNull();
  });

  it('returns null for a signal aborted before the match, even when a keyword or keys said as words would match', async () => {
    const controller = new AbortController();
    controller.abort();
    const matcher = createIvrMatcher(MENU);
    expect(await matcher.matchSpeech('help', controller.signal)).toBeNull();
    expect(await matcher.matchSpeech('two', controller.signal)).toBeNull();
    expect(await matcher.matchSpeech('help')).toEqual({ choiceId: 'support', by: 'keywords' });
  });

  it('keeps a combining mark inside a registered key word said by the caller', async () => {
    registerKeyWords('hi', { 'दो': '2', 'एक': '1' });
    const matcher = createIvrMatcher({ support: { digits: '2' }, sales: { digits: '1' } }, { language: 'hi-IN' });
    expect(await matcher.matchSpeech('दो')).toEqual({ choiceId: 'support', by: 'number-words' });
    expect(await matcher.matchSpeech('एक')).toEqual({ choiceId: 'sales', by: 'number-words' });
  });

  it('treats a classifier that throws as no match', async () => {
    const warn = vi.fn();
    const matcher = createIvrMatcher(MENU, { classifier: { classify: async () => { throw new Error('model down'); } }, logger: { warn } });
    expect(await matcher.matchSpeech('something else')).toBeNull();
    expect(warn).toHaveBeenCalledWith('IVR classifier failed');
  });
});

describe('createIvrMatcher with key rules', () => {
  it('sends no rejected spoken keys to the classifier, and keeps the classifier for other words', async () => {
    const classify = vi.fn<IIntentClassifier['classify']>(async () => 'sales');
    // The gather's key rules admit only 2 (as `validDigits: '2'` does).
    const matcher = createIvrMatcher(MENU, { classifier: { classify }, readKeys: (keys) => (keys === '2' ? keys : null) });
    expect(await matcher.matchSpeech('one')).toBeNull();
    expect(await matcher.matchSpeech('1')).toBeNull();
    expect(classify).not.toHaveBeenCalled();
    expect(matcher.matchWords('one')).toBeNull();
    expect(await matcher.matchSpeech('two')).toEqual({ choiceId: 'support', by: 'number-words' });
    expect(await matcher.matchSpeech('I want to buy something')).toEqual({ choiceId: 'sales', by: 'classifier' });
    expect(classify).toHaveBeenCalledOnce();
  });

  it('keeps IvrMatcher to the keys and speech methods, so a matcher of a host\'s own still implements it', () => {
    const own = { matchDigits: (digits: string) => (digits === '1' ? 'sales' : null), matchSpeech: async () => null };
    expectTypeOf(own).toMatchTypeOf<IvrMatcher>();
    const matcher: IvrMatcher = own;
    expect(matcher.matchDigits('1')).toBe('sales');
    // The library's matcher also matches words at once.
    expect(createIvrMatcher(MENU).matchWords('help')).toEqual({ choiceId: 'support', by: 'keywords' });
  });
});

describe('spokenKeys', () => {
  it('reads key words and digit runs, and nothing else', () => {
    expect(spokenKeys(['oh', 'one'])).toBe('01');
    expect(spokenKeys(['four', '2', 'pound'])).toBe('42#');
    expect(spokenKeys(['star', 'nine'])).toBe('*9');
    expect(spokenKeys(['press', 'two'])).toBeNull();
    expect(spokenKeys([])).toBeNull();
  });

  it('reads a registered language by its primary subtag', () => {
    registerKeyWords('de', { eins: '1', zwei: '2' });
    expect(spokenKeys(['zwei', 'eins'], 'de-AT')).toBe('21');
    expect(spokenKeys(['two'], 'de')).toBeNull();
    expect(spokenKeys(['two'], 'fr')).toBe('2');
  });

  it('stores registered key words in NFC and lower case, as the words of an utterance are read', async () => {
    registerKeyWords('nl', { Twee: '2', 'E\u0301en': '1' });
    expect(spokenKeys(['twee', '\u00e9en'], 'nl')).toBe('21');
    const matcher = createIvrMatcher({ support: { digits: '2' } }, { language: 'nl' });
    expect(await matcher.matchSpeech('Twee')).toEqual({ choiceId: 'support', by: 'number-words' });
  });
});
