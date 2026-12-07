/** Reasons wiki memory configuration or construction can be refused. */
export type WikiMemoryErrorCode =
  | 'WIKI_REQUIRED_VALUE'
  | 'WIKI_RUNTIME_UNSUPPORTED'
  | 'WIKI_BRAIN_ID_REQUIRED'
  | 'WIKI_BRAIN_COLLISION'
  | 'WIKI_BRAIN_STRANDED'
  | 'WIKI_STORE_INVALID'
  | 'WIKI_BACKEND_UNPROVED';

/** Wiki memory cannot be constructed with the supplied settings or store. */
export class WikiMemoryError extends Error {
  override readonly name = 'WikiMemoryError';

  constructor(readonly code: WikiMemoryErrorCode, message: string) {
    super(message);
  }
}
