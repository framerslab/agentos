/**
 * @fileoverview Types shared by the IVR matcher and the digit gather.
 *
 * @module @framers/agentos/io/ivr/types
 */

/** One menu choice: the keys that pick it and the phrases that pick it when said. */
export interface IvrChoice {
  /** The keys that pick the choice (`'1'`, `'*9'`). */
  digits?: string;
  /** Phrases that pick the choice when the caller says them; each matches on whole words, in order. */
  keywords?: readonly string[];
}

/** How a choice was matched. */
export type IvrMatchedBy = 'digits' | 'keywords' | 'number-words' | 'classifier';

/** A matched choice. */
export interface IvrMatch {
  /** The choice's id in the menu. */
  choiceId: string;
  /** What matched it. */
  by: IvrMatchedBy;
}

/**
 * A model fallback for speech the classical matcher could not match: given the caller's words and the choice ids, it
 * answers one id or `null`. It is consulted only on a no-match, within the matcher's timeout, and must stop on `signal`.
 */
export interface IIntentClassifier {
  classify(text: string, choiceIds: readonly string[], signal: AbortSignal): Promise<string | null>;
}
