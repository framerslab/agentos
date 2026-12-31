export * from '../streamBuffer.js';

/** A GMI reports a failed turn on its parts even when its text ends normally. @internal */
export const GMI_STREAM = Symbol.for('agentos.gmi.stream');

/** A spread of an agency keeps its stream method even when it loses the instance metadata. @internal */
export const agencyStreams = new WeakSet<object>();
