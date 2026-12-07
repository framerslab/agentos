/**
 * IVR building blocks that run offline: a menu's choice matcher (keys, keywords on word boundaries, keys said as words,
 * an optional classifier fallback) and the keys of one gather attempt with a carrier gather's end conditions and timers.
 *
 * @module @framers/agentos/io/ivr
 */

export { createIvrMatcher } from './matcher.js';
export type { IvrMatcher, IvrMatcherOptions } from './matcher.js';
export { createDigitGather } from './gather.js';
export type { DigitGather, DigitGatherOptions, DigitGatherOutcome } from './gather.js';
export { spokenKeys, keyWordTable, registerKeyWords } from './numberWords.js';
export type { KeyWordTable } from './numberWords.js';
export type { IIntentClassifier, IvrChoice, IvrMatch, IvrMatchedBy } from './types.js';
