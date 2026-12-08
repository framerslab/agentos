/**
 * IVR building blocks that run offline: a menu's choice matcher (keys, keywords on word boundaries, keys said as words,
 * an optional classifier fallback), the keys of one gather attempt with a carrier gather's end conditions and timers,
 * a whole gather (prompt, input, retries) over a session's prompts, keys and captured turns, and a compiled graph of
 * voice nodes run on a started call session.
 *
 * @module @framers/agentos/io/ivr
 */

export { createIvrMatcher, spokenDigits } from './matcher.js';
export type { IvrMatcher, IvrMatcherOptions, IvrMenuMatcher } from './matcher.js';
export { createDigitGather } from './gather.js';
export { runGather } from './runGather.js';
export type { GatherIo, GatherOptions, GatherResult } from './runGather.js';
export { runIvrFlow } from './runIvrFlow.js';
export type { IvrFlowResult, RunIvrFlowOptions } from './runIvrFlow.js';
export type { DigitGather, DigitGatherOptions, DigitGatherOutcome } from './gather.js';
export { spokenKeys, keyWordTable, registerKeyWords } from './numberWords.js';
export type { KeyWordTable } from './numberWords.js';
export type { IIntentClassifier, IvrChoice, IvrMatch, IvrMatchedBy } from './types.js';
