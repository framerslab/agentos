import type { VoiceProviderLoaderEntry } from '../voice-pipeline/providerLoader.js';

const entries = new Map<string, VoiceProviderLoaderEntry>();

/** Registers a host provider for future sessions. The returned function removes that registration. */
export function registerVoiceProvider(entry: VoiceProviderLoaderEntry): () => void {
  const row = { ...entry };
  entries.set(row.id, row);
  return () => {
    if (entries.get(row.id) === row) entries.delete(row.id);
  };
}

/** Takes a stable snapshot for one session opening. */
export function snapshotVoiceProviders(): ReadonlyMap<string, VoiceProviderLoaderEntry> {
  return new Map(entries);
}
