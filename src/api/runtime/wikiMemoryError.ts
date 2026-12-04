/** Reasons a configuration carrying wiki memory protections can be refused. */
export type WikiMemoryErrorCode = 'WIKI_REQUIRED_VALUE' | 'WIKI_RUNTIME_UNSUPPORTED';

/** A wiki memory configuration requires supplied values or a different construction path. */
export class WikiMemoryError extends Error {
  override readonly name = 'WikiMemoryError';

  constructor(readonly code: WikiMemoryErrorCode, message: string) {
    super(message);
  }
}
