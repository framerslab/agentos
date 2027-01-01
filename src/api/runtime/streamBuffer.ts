export * from '../streamBuffer.js';

/** A spread of an agency keeps its stream method even when it loses the instance metadata. @internal */
export const agencyStreams = new WeakSet<object>();
