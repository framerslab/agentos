import { findSpeechProviderCatalogEntry } from './providerCatalog.js';
import type { SpeechToTextProvider, TextToSpeechProvider } from './types.js';

/** Shares an in-flight factory result and permits a retry after failure. */
export function lazyProvider<T>(build: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | undefined;
  return () => pending ??= Promise.resolve().then(build).catch((error: unknown) => {
    pending = undefined;
    throw error;
  });
}

function metadata(id: string, supportsStreaming: boolean, displayName = findSpeechProviderCatalogEntry(id)?.label ?? id) {
  return { id, displayName, getProviderName: () => displayName, supportsStreaming };
}

/** Registers stable batch STT metadata while deferring construction until transcription. */
export function lazySpeechToTextProvider(
  id: string,
  build: () => Promise<SpeechToTextProvider>,
  displayName?: string,
): SpeechToTextProvider {
  const load = lazyProvider(build);
  return {
    // These built-in STT implementations upload audio for batch transcription.
    ...metadata(id, false, displayName),
    async transcribe(audio, options) {
      return (await load()).transcribe(audio, options);
    },
  };
}

/**
 * Registers stable batch TTS metadata while deferring construction until synthesis or voice lookup.
 *
 * @param id - The provider's id, a catalog id whose label is the default display name.
 * @param build - Loads and builds the provider on first use.
 * @param listsVoices - Whether the provider has `listAvailableVoices()`.
 * @param stated - What else the provider says of itself, needed before it is built: its display name, and whether it
 *   streams, which the resolver matches a host's requirement against. The built-in voices stream unless one says not.
 */
export function lazyTextToSpeechProvider(
  id: string,
  build: () => Promise<TextToSpeechProvider>,
  listsVoices: boolean,
  stated: { displayName?: string; supportsStreaming?: boolean } = {},
): TextToSpeechProvider {
  const load = lazyProvider(build);
  const proxy: TextToSpeechProvider = {
    ...metadata(id, stated.supportsStreaming ?? true, stated.displayName),
    async synthesize(text, options) {
      return (await load()).synthesize(text, options);
    },
  };
  if (listsVoices) proxy.listAvailableVoices = async () => (await load()).listAvailableVoices?.() ?? [];
  return proxy;
}
