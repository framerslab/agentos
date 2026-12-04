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

function metadata(id: string) {
  const entry = findSpeechProviderCatalogEntry(id);
  const label = entry?.label ?? id;
  return { id, displayName: label, getProviderName: () => label, supportsStreaming: entry?.streaming ?? false };
}

/** Registers stable batch STT metadata while deferring construction until transcription. */
export function lazySpeechToTextProvider(
  id: string,
  build: () => Promise<SpeechToTextProvider>,
): SpeechToTextProvider {
  const load = lazyProvider(build);
  return {
    ...metadata(id),
    async transcribe(audio, options) {
      return (await load()).transcribe(audio, options);
    },
  };
}

/** Registers stable batch TTS metadata while deferring construction until synthesis or voice lookup. */
export function lazyTextToSpeechProvider(
  id: string,
  build: () => Promise<TextToSpeechProvider>,
  listsVoices: boolean,
): TextToSpeechProvider {
  const load = lazyProvider(build);
  const proxy: TextToSpeechProvider = {
    ...metadata(id),
    async synthesize(text, options) {
      return (await load()).synthesize(text, options);
    },
  };
  if (listsVoices) proxy.listAvailableVoices = async () => (await load()).listAvailableVoices?.() ?? [];
  return proxy;
}
