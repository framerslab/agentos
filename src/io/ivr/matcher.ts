/**
 * @fileoverview The IVR choice matcher: keys against each choice's digits, speech against each choice's keywords on
 * word boundaries, keys said as words, and an optional classifier consulted only when nothing else matched.
 *
 * Matching is offline and classical first. A classifier is a host's model call; it gets the caller's words only when
 * the classical matcher found nothing, has a bounded time, and its failure is a no-match. Neither the words nor the keys
 * reach a log line.
 *
 * @module @framers/agentos/io/ivr/matcher
 */

import { lexicalTokens, WORD_PATTERN } from '../../cognition/library/tokens.js';
import type { ILogger } from '../../core/logging/ILogger.js';
import { spokenKeys } from './numberWords.js';
import type { IIntentClassifier, IvrChoice, IvrMatch } from './types.js';

/** Options for {@link createIvrMatcher}. */
export interface IvrMatcherOptions {
  /** The caller's language (BCP-47), for keys said as words; English when unset. */
  language?: string;
  /** A model fallback consulted on speech that matched nothing. */
  classifier?: IIntentClassifier;
  /** How long the classifier may take before its answer is dropped (default 2000 ms). */
  classifierTimeoutMs?: number;
  /** Receives one line when the classifier fails or times out; the line names no words. */
  logger?: Pick<ILogger, 'warn'>;
  /**
   * Applies a gather's key rules to keys said as words or written before they are looked up in `digits`: returns the
   * keys to look up, or `null` when they match nothing. `runGather` cuts them at its finish key and refuses a key
   * outside `validDigits`, as it does keys pressed; unset, the keys are looked up as said.
   */
  readKeys?: (keys: string) => string | null;
}

/** A matcher over one menu's choices. */
export interface IvrMatcher {
  /** The choice whose `digits` equal the keys, the first in the menu's order; `null` when none does. */
  matchDigits(digits: string): string | null;
  /**
   * The choice the caller's words pick: a keyword phrase whose words appear in the utterance in order and next to each
   * other, then keys said as words or written ("two", "oh one", "*9") against `digits`, then the classifier. `null`
   * when none matches, and whenever `signal` is aborted before the match settles: a cancelled match never returns a
   * classifier's choice.
   */
  matchSpeech(text: string, signal?: AbortSignal): Promise<IvrMatch | null>;
}

/** The matcher {@link createIvrMatcher} builds: an {@link IvrMatcher} that also matches words at once. */
export interface IvrMenuMatcher extends IvrMatcher {
  /**
   * The classical part of {@link IvrMatcher.matchSpeech}, at once: keyword phrases, then keys said as words or written;
   * `null` when neither matches. It never asks the classifier.
   */
  matchWords(text: string): IvrMatch | null;
}

/**
 * Builds the matcher for a menu.
 *
 * @example
 * ```typescript
 * const matcher = createIvrMatcher({ sales: { digits: '1', keywords: ['sales'] }, support: { digits: '2', keywords: ['support', 'help'] } });
 * matcher.matchDigits('2');                 // 'support'
 * await matcher.matchSpeech('I need help'); // { choiceId: 'support', by: 'keywords' }
 * await matcher.matchSpeech('two');         // { choiceId: 'support', by: 'number-words' }
 * ```
 */
export function createIvrMatcher(choices: Readonly<Record<string, IvrChoice>>, options: IvrMatcherOptions = {}): IvrMenuMatcher {
  const entries = Object.entries(choices).map(([id, choice]) => ({
    id,
    digits: choice.digits,
    phrases: (choice.keywords ?? []).map((keyword) => lexicalTokens(keyword)).filter((phrase) => phrase.length > 0),
  }));
  const ids = entries.map(({ id }) => id);
  const timeoutMs = options.classifierTimeoutMs ?? 2000;

  const matchDigits = (digits: string): string | null => entries.find((entry) => entry.digits !== undefined && entry.digits === digits)?.id ?? null;

  async function classify(text: string, signal?: AbortSignal): Promise<IvrMatch | null> {
    const classifier = options.classifier;
    if (!classifier || signal?.aborted) return null;
    const controller = new AbortController();
    let cancel!: () => void;
    // The caller's abort settles the match at once, whether or not the classifier stops.
    const cancelled = new Promise<typeof CANCELLED>((resolve) => { cancel = () => { resolve(CANCELLED); controller.abort(); }; });
    signal?.addEventListener('abort', cancel, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<typeof TIMED_OUT>((resolve) => { timer = setTimeout(() => { resolve(TIMED_OUT); controller.abort(); }, timeoutMs); });
    try {
      const answer = await Promise.race([classifier.classify(text, ids, controller.signal), timedOut, cancelled]);
      if (answer === CANCELLED || signal?.aborted) return null;
      if (answer === TIMED_OUT) {
        options.logger?.warn('IVR classifier timed out');
        return null;
      }
      if (answer !== null && ids.includes(answer)) return { choiceId: answer, by: 'classifier' };
      if (answer !== null) options.logger?.warn('IVR classifier answered no choice');
      return null;
    } catch {
      if (!signal?.aborted) options.logger?.warn('IVR classifier failed');
      return null;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    }
  }

  // The classical match, or `rejected` when the words are keys the key rules refuse: those reach no classifier, which
  // could otherwise pick the choice the rules refused.
  const classical = (text: string): IvrMatch | 'rejected' | null => {
    const tokens = lexicalTokens(text);
    for (const entry of entries) {
      if (entry.phrases.some((phrase) => containsRun(tokens, phrase))) return { choiceId: entry.id, by: 'keywords' };
    }
    // Written keys keep their symbols here ("*9", "9#"), which the word rule drops.
    const said = spokenKeys(keyTokens(text), options.language);
    if (said === null) return null;
    const keys = options.readKeys ? options.readKeys(said) : said;
    if (keys === null) return 'rejected';
    const byKeys = matchDigits(keys);
    return byKeys === null ? null : { choiceId: byKeys, by: 'number-words' };
  };

  return {
    matchDigits,
    matchWords(text) {
      const match = classical(text);
      return match === 'rejected' ? null : match;
    },
    async matchSpeech(text, signal) {
      if (signal?.aborted) return null;
      const match = classical(text);
      if (match === 'rejected') return null;
      return match ?? classify(text, signal);
    },
  };
}

/**
 * The keys an utterance says, as words ("four two seven one", "oh one") or written ("4271", "*9"), in the language's
 * key words (English when unset); `null` when any word is not a key.
 *
 * @param text - The caller's words.
 * @param language - The caller's language (BCP-47).
 * @returns The keys, or `null`.
 */
export function spokenDigits(text: string, language?: string): string | null {
  return spokenKeys(keyTokens(text), language);
}

/** The classifier's time ran out; a symbol, so no choice id can be mistaken for it. */
const TIMED_OUT: unique symbol = Symbol('classifier timed out');
/** The caller aborted the match. */
const CANCELLED: unique symbol = Symbol('match cancelled');

/** The library's word rule (marks stay inside their word), with `*` and `#` kept as words of their own. */
const KEY_TOKENS = new RegExp(`${WORD_PATTERN}|[*#]`, 'gu');

/** An utterance's words in NFC and lower case, as `lexicalTokens` reads them, with `*` and `#` kept as words. */
function keyTokens(text: string): string[] {
  return text.normalize('NFC').toLowerCase().match(KEY_TOKENS) ?? [];
}

/** Whether `phrase` appears in `tokens` as a run of adjacent words, in order. */
function containsRun(tokens: readonly string[], phrase: readonly string[]): boolean {
  for (let start = 0; start + phrase.length <= tokens.length; start += 1) {
    if (phrase.every((word, offset) => tokens[start + offset] === word)) return true;
  }
  return false;
}
