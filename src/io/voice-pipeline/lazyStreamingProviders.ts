import { lazyProvider } from '../speech/lazyProviders.js';
import { probeSpeechProvider } from '../speech/probe.js';
import { defaultCapabilities, type HealthyProvider, type HealthCheckResult, type ProviderCapabilities } from './HealthyProvider.js';
import type { ModuleImporter, VoiceProviderLoaderEntry } from './providerLoader.js';
import type { IStreamingSTT, IStreamingTTS } from './types.js';

function lazyImplementation<Provider extends IStreamingSTT | IStreamingTTS>(
  entry: VoiceProviderLoaderEntry,
  options: Record<string, unknown>,
  importer?: ModuleImporter,
) {
  let loaded: Provider | undefined;
  const load = lazyProvider(async () => {
    let provider: Provider;
    try {
      if (entry.peers?.length && entry.usesDeclaredPeers?.(options) !== false) {
        const probe = await probeSpeechProvider({
          id: entry.id, kind: entry.kind, label: entry.id, description: '',
          local: entry.local, envVars: [], peers: entry.peers,
        }, { importer });
        if (!probe.usable) throw new Error('Voice provider dependency is unavailable');
      }
      provider = entry.create(await entry.load(importer), options) as Provider;
      if (typeof provider?.startSession !== 'function') throw new TypeError('Streaming session factory required');
    } catch {
      throw new Error('Voice provider implementation failed to load');
    }
    loaded = provider;
    return provider;
  });
  return {
    load,
    current: () => loaded,
    metadata: {
      providerId: entry.providerId ?? entry.id,
      priority: typeof options.priority === 'number' ? options.priority : entry.priority ?? 100,
      capabilities: defaultCapabilities({ ...entry.capabilities, ...options.capabilities as Partial<ProviderCapabilities> }),
      async healthCheck(): Promise<HealthCheckResult> {
        try {
          const provider = await load() as Provider & Partial<HealthyProvider>;
          return (await provider.healthCheck?.()) ?? { ok: true };
        } catch {
          return { ok: false, error: { class: 'unknown', message: 'Voice provider could not be checked' } };
        }
      },
    },
  };
}

/** Creates a synchronous STT registration that loads its implementation on demand. */
export function lazyStreamingSTT(
  entry: VoiceProviderLoaderEntry,
  options: Record<string, unknown>,
  importer?: ModuleImporter,
): IStreamingSTT & HealthyProvider {
  const { load, current, metadata } = lazyImplementation<IStreamingSTT>(entry, options, importer);
  return {
    ...metadata,
    get isStreaming() { return current()?.isStreaming ?? entry.isStreaming ?? false; },
    async startSession(config) {
      return (await load()).startSession(config);
    },
  };
}

/** Creates a synchronous TTS registration that loads its implementation on demand. */
export function lazyStreamingTTS(
  entry: VoiceProviderLoaderEntry,
  options: Record<string, unknown>,
  importer?: ModuleImporter,
): IStreamingTTS & HealthyProvider {
  const { load, metadata } = lazyImplementation<IStreamingTTS>(entry, options, importer);
  return {
    ...metadata,
    async startSession(config) {
      return (await load()).startSession(config);
    },
  };
}
