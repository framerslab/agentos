import type { ExtensionManager } from '../../extensions/ExtensionManager.js';
import {
  EXTENSION_KIND_STT_PROVIDER,
  EXTENSION_KIND_TTS_PROVIDER,
  EXTENSION_KIND_VAD_PROVIDER,
  EXTENSION_KIND_WAKE_WORD_PROVIDER,
} from '../../extensions/types.js';
import { findSpeechProviderCatalogEntry, getSpeechProviderCatalog } from './providerCatalog.js';
import { SpeechProviderRegistry } from './SpeechProviderRegistry.js';
import { SpeechProviderResolver } from './SpeechProviderResolver.js';
import { SpeechSession } from './SpeechSession.js';
import { lazySpeechToTextProvider, lazyTextToSpeechProvider } from './lazyProviders.js';
import { BuiltInAdaptiveVadProvider } from '../hearing/providers/BuiltInAdaptiveVadProvider.js';
import { keyPoolStrategyFromEnv } from '../../core/providers/ApiKeyPool.js';
import { deepgramKeyPoolFromEnv } from '../voice-pipeline/providers/deepgramKeyPool.js';
import type {
  ProviderRequirements,
  SpeechProviderCatalogEntry,
  SpeechResolverConfig,
  SpeechRuntimeConfig,
  SpeechRuntimeSessionConfig,
  SpeechToTextProvider,
  SpeechVadProvider,
  TextToSpeechProvider,
  WakeWordProvider,
} from './types.js';

export class SpeechRuntime {
  private readonly registry: SpeechProviderRegistry;
  private readonly preferredSttProviderId: string | undefined;
  private readonly preferredTtsProviderId: string | undefined;
  /**
   * The OpenAI speech provider a host gets when it names none: `openai-tts` when `OPENAI_TTS_DEFAULT_MODEL` names a
   * model for `/v1/audio/speech`, and `openai-realtime` when it names none, since `openai-tts` then refuses every call
   * that names no model.
   */
  private readonly openAiSpeechProviderId: 'openai-tts' | 'openai-realtime';

  /** Prefer resolver-based provider resolution over direct registry lookups. */
  readonly resolver: SpeechProviderResolver;

  constructor(config: SpeechRuntimeConfig = {}) {
    const env = config.env ?? process.env;
    this.openAiSpeechProviderId = defaultOpenAiSpeechProviderId(env);

    /* Build resolver config from legacy preferred-provider fields. */
    const resolverConfig: SpeechResolverConfig = {};
    if (config.preferredSttProviderId) {
      resolverConfig.stt = { preferred: [config.preferredSttProviderId] };
    }
    if (config.preferredTtsProviderId) {
      resolverConfig.tts = { preferred: [config.preferredTtsProviderId] };
    }

    this.resolver = new SpeechProviderResolver(resolverConfig, env);
    this.registry = new SpeechProviderRegistry();
    this.preferredSttProviderId =
      typeof config.preferredSttProviderId === 'string' && config.preferredSttProviderId.trim()
        ? config.preferredSttProviderId.trim()
        : undefined;
    this.preferredTtsProviderId =
      typeof config.preferredTtsProviderId === 'string' && config.preferredTtsProviderId.trim()
        ? config.preferredTtsProviderId.trim()
        : undefined;

    /* VAD — always registered. */
    const vadProvider = new BuiltInAdaptiveVadProvider();
    this.registry.registerVadProvider(vadProvider);
    this.registerProviderInResolver(vadProvider, 'vad');

    if (config.autoRegisterFromEnv !== false) {
      const importer = config.importer;
      const fetchImpl = globalThis.fetch;
      const implementation = <Module, Provider>(
        specifier: string,
        load: () => Promise<Module>,
        create: (module: Module) => Provider,
      ) => async () => create(importer ? await importer(specifier) as Module : await load());
      /** Set when `openai-realtime` registers after every other provider, which it does when `openai-tts` is first. */
      let registerRealtimeLast: (() => void) | undefined;

      const openaiApiKey = env['OPENAI_API_KEY'];
      if (openaiApiKey) {
        const sttOptions = {
          apiKey: openaiApiKey,
          // The provider selects whisper-1 for timestamped formats when the
          // host leaves the transcription model unset.
          model: env['WHISPER_MODEL_DEFAULT'] || undefined,
          fetchImpl,
        };
        this.registerSttProvider(lazySpeechToTextProvider('openai-whisper', implementation(
          '../hearing/providers/OpenAIWhisperSpeechToTextProvider.js',
          () => import('../hearing/providers/OpenAIWhisperSpeechToTextProvider.js'),
          ({ OpenAIWhisperSpeechToTextProvider }) => new OpenAIWhisperSpeechToTextProvider(sttOptions),
        )));

        const ttsOptions = {
          apiKey: openaiApiKey,
          // This provider uses the speech endpoint. Realtime synthesis is a separate provider.
          // Every model the speech endpoint takes shuts down on 2027-01-06, so the runtime
          // passes only the model the host names; the provider refuses a call with none.
          model: env['OPENAI_TTS_DEFAULT_MODEL'] || undefined,
          voice: env['OPENAI_TTS_DEFAULT_VOICE'] ?? 'nova',
          fetchImpl,
        };
        const registerSpeechEndpoint = (): void => {
          this.registerTtsProvider(lazyTextToSpeechProvider('openai-tts', implementation(
            './providers/OpenAITextToSpeechProvider.js',
            () => import('./providers/OpenAITextToSpeechProvider.js'),
            ({ OpenAITextToSpeechProvider }) => new OpenAITextToSpeechProvider(ttsOptions),
          ), true));
        };

        // OpenAI speech through the Realtime API, where the replacement of the speech-endpoint models speaks. Its
        // clips are WAV, and it maps the voice to a Realtime voice (nova reads as marin).
        const realtimeOptions = {
          apiKey: openaiApiKey,
          model: env['OPENAI_REALTIME_TTS_MODEL'] || undefined,
          voice: env['OPENAI_TTS_DEFAULT_VOICE'] || undefined,
        };
        const registerRealtime = (): void => {
          this.registerTtsProvider(lazyTextToSpeechProvider('openai-realtime', implementation(
            './providers/OpenAIRealtimeTextToSpeechProvider.js',
            () => import('./providers/OpenAIRealtimeTextToSpeechProvider.js'),
            ({ OpenAIRealtimeTextToSpeechProvider }) => new OpenAIRealtimeTextToSpeechProvider(realtimeOptions),
          ), true));
        };

        // The resolver's default is the first provider registered. With no model named for the speech endpoint,
        // openai-tts refuses every call that names none, so openai-realtime goes first and is the OpenAI speech
        // provider a host gets. With a model named, openai-tts is first, as before, and openai-realtime registers
        // after every other provider below, so none of them moves.
        if (this.openAiSpeechProviderId === 'openai-realtime') {
          registerRealtime();
          registerSpeechEndpoint();
        } else {
          registerSpeechEndpoint();
          registerRealtimeLast = registerRealtime;
        }
      }

      const elevenLabsApiKey = env['ELEVENLABS_API_KEY'];
      if (elevenLabsApiKey) {
        const options = {
          apiKey: elevenLabsApiKey,
          keyPool: keyPoolStrategyFromEnv('elevenlabs', env),
          model: env['ELEVENLABS_TTS_MODEL'] ?? 'eleven_multilingual_v2',
          voiceId: env['ELEVENLABS_VOICE_ID'],
          fetchImpl,
        };
        this.registerTtsProvider(lazyTextToSpeechProvider('elevenlabs', implementation(
          './providers/ElevenLabsTextToSpeechProvider.js',
          () => import('./providers/ElevenLabsTextToSpeechProvider.js'),
          ({ ElevenLabsTextToSpeechProvider }) => new ElevenLabsTextToSpeechProvider(options),
        ), true));
      }

      // The other core catalog providers, registered under their catalog ids when
      // their keys are set. They register after OpenAI and ElevenLabs, so with
      // no preferred provider those stay the defaults.
      const deepgramApiKey = env['DEEPGRAM_API_KEY'];
      if (deepgramApiKey) {
        const options = { apiKey: deepgramApiKey, keyPool: deepgramKeyPoolFromEnv(env), fetchImpl };
        this.registerSttProvider(lazySpeechToTextProvider('deepgram-batch', implementation(
          '../hearing/providers/DeepgramBatchSTTProvider.js',
          () => import('../hearing/providers/DeepgramBatchSTTProvider.js'),
          ({ DeepgramBatchSTTProvider }) => new DeepgramBatchSTTProvider(options),
        ), 'Deepgram (Batch)'));
        this.registerTtsProvider(lazyTextToSpeechProvider('deepgram-aura', implementation(
          './providers/DeepgramTextToSpeechProvider.js',
          () => import('./providers/DeepgramTextToSpeechProvider.js'),
          ({ DeepgramTextToSpeechProvider }) => new DeepgramTextToSpeechProvider(options),
        ), true));
      }

      const assemblyAiApiKey = env['ASSEMBLYAI_API_KEY'];
      if (assemblyAiApiKey) {
        this.registerSttProvider(lazySpeechToTextProvider('assemblyai', implementation(
          '../hearing/providers/AssemblyAISTTProvider.js',
          () => import('../hearing/providers/AssemblyAISTTProvider.js'),
          ({ AssemblyAISTTProvider }) => new AssemblyAISTTProvider({ apiKey: assemblyAiApiKey, fetchImpl }),
        )));
      }

      const azureSpeechKey = env['AZURE_SPEECH_KEY'];
      const azureSpeechRegion = env['AZURE_SPEECH_REGION'];
      if (azureSpeechKey && azureSpeechRegion) {
        const options = { key: azureSpeechKey, region: azureSpeechRegion, fetchImpl };
        this.registerSttProvider(lazySpeechToTextProvider('azure-speech-stt', implementation(
          '../hearing/providers/AzureSpeechSTTProvider.js',
          () => import('../hearing/providers/AzureSpeechSTTProvider.js'),
          ({ AzureSpeechSTTProvider }) => new AzureSpeechSTTProvider(options),
        ), 'Azure Speech (STT)'));
        this.registerTtsProvider(lazyTextToSpeechProvider('azure-speech-tts', implementation(
          './providers/AzureSpeechTTSProvider.js',
          () => import('./providers/AzureSpeechTTSProvider.js'),
          ({ AzureSpeechTTSProvider }) => new AzureSpeechTTSProvider(options),
        ), true, 'Azure Speech (TTS)'));
      }

      const miniMaxApiKey = env['MINIMAX_API_KEY'];
      if (miniMaxApiKey) {
        const region: 'china' | 'global' = env['MINIMAX_REGION'] === 'china' ? 'china' : 'global';
        const options = {
          apiKey: miniMaxApiKey,
          region,
          model: env['MINIMAX_TTS_MODEL'] ?? 'speech-2.8-hd',
          voice: env['MINIMAX_TTS_VOICE'],
          fetchImpl,
          // The hosts URL output may be downloaded from, comma-separated.
          audioUrlHosts: env['MINIMAX_TTS_AUDIO_URL_HOSTS']
            ?.split(',')
            .map((host) => host.trim())
            .filter(Boolean),
        };
        this.registerTtsProvider(lazyTextToSpeechProvider('minimax-tts', implementation(
          './providers/MiniMaxTextToSpeechProvider.js',
          () => import('./providers/MiniMaxTextToSpeechProvider.js'),
          ({ MiniMaxTextToSpeechProvider }) => new MiniMaxTextToSpeechProvider(options),
        ), false));
      }

      registerRealtimeLast?.();
    }
  }

  getProviderRegistry(): SpeechProviderRegistry {
    return this.registry;
  }

  // Each register method also registers the provider in the resolver, which
  // getSTT(), getTTS() and the resolve methods read.
  registerSttProvider(provider: SpeechToTextProvider): void {
    this.registry.registerSttProvider(provider);
    this.registerProviderInResolver(provider, 'stt');
  }

  registerTtsProvider(provider: TextToSpeechProvider): void {
    this.registry.registerTtsProvider(provider);
    this.registerProviderInResolver(provider, 'tts');
  }

  registerVadProvider(provider: SpeechVadProvider): void {
    this.registry.registerVadProvider(provider);
    this.registerProviderInResolver(provider, 'vad');
  }

  registerWakeWordProvider(provider: WakeWordProvider): void {
    this.registry.registerWakeWordProvider(provider);
    this.registerProviderInResolver(provider, 'wake-word');
  }

  hydrateFromExtensionManager(manager: ExtensionManager): void {
    for (const descriptor of manager
      .getRegistry<SpeechToTextProvider>(EXTENSION_KIND_STT_PROVIDER)
      .listActive()) {
      this.registry.registerSttProvider(descriptor.payload);
      this.registerProviderInResolver(descriptor.payload, 'stt', 'extension');
    }
    for (const descriptor of manager
      .getRegistry<TextToSpeechProvider>(EXTENSION_KIND_TTS_PROVIDER)
      .listActive()) {
      this.registry.registerTtsProvider(descriptor.payload);
      this.registerProviderInResolver(descriptor.payload, 'tts', 'extension');
    }
    for (const descriptor of manager
      .getRegistry<SpeechVadProvider>(EXTENSION_KIND_VAD_PROVIDER)
      .listActive()) {
      this.registry.registerVadProvider(descriptor.payload);
      this.registerProviderInResolver(descriptor.payload, 'vad', 'extension');
    }
    for (const descriptor of manager
      .getRegistry<WakeWordProvider>(EXTENSION_KIND_WAKE_WORD_PROVIDER)
      .listActive()) {
      this.registry.registerWakeWordProvider(descriptor.payload);
      this.registerProviderInResolver(descriptor.payload, 'wake-word', 'extension');
    }
  }

  /**
   * Resolve an STT provider via the new {@link SpeechProviderResolver}.
   * Returns `undefined` instead of throwing when no provider matches.
   */
  getSTT(requirements?: ProviderRequirements): SpeechToTextProvider | undefined {
    try {
      return this.resolver.resolveSTT(requirements);
    } catch {
      return undefined;
    }
  }

  /**
   * Resolve a TTS provider via the new {@link SpeechProviderResolver}.
   * Returns `undefined` instead of throwing when no provider matches.
   */
  getTTS(requirements?: ProviderRequirements): TextToSpeechProvider | undefined {
    try {
      return this.resolver.resolveTTS(requirements);
    } catch {
      return undefined;
    }
  }

  createSession(config: SpeechRuntimeSessionConfig = {}): SpeechSession {
    const providers = {
      stt: config.sttProviderId
        ? this.registry.getSttProvider(config.sttProviderId)
        : this.resolveDefaultSttProvider(),
      tts: config.ttsProviderId
        ? this.registry.getTtsProvider(config.ttsProviderId)
        : this.resolveDefaultTtsProvider(),
      vad: config.vadProviderId
        ? this.registry.getVadProvider(config.vadProviderId)
        : this.resolveDefaultVadProvider(),
      wakeWord: config.wakeWordProviderId
        ? this.registry.getWakeWordProvider(config.wakeWordProviderId)
        : this.resolveDefaultWakeWordProvider(),
    };
    return new SpeechSession(config, providers);
  }

  listProviders(): Array<SpeechProviderCatalogEntry & { registered: boolean }> {
    return getSpeechProviderCatalog().map((entry) => ({
      ...entry,
      registered: this.isProviderRegistered(entry),
    }));
  }

  getProvider(
    id: string
  ):
    | SpeechToTextProvider
    | TextToSpeechProvider
    | SpeechVadProvider
    | WakeWordProvider
    | undefined {
    return (
      this.registry.getSttProvider(id) ??
      this.registry.getTtsProvider(id) ??
      this.registry.getVadProvider(id) ??
      this.registry.getWakeWordProvider(id)
    );
  }

  private isProviderRegistered(entry: SpeechProviderCatalogEntry): boolean {
    switch (entry.kind) {
      case 'stt':
        return Boolean(this.registry.getSttProvider(entry.id));
      case 'tts':
        return Boolean(this.registry.getTtsProvider(entry.id));
      case 'vad':
        return Boolean(this.registry.getVadProvider(entry.id));
      case 'wake-word':
        return Boolean(this.registry.getWakeWordProvider(entry.id));
      default:
        return false;
    }
  }

  /**
   * Bridge helper — registers a provider instance into the resolver with
   * sensible defaults derived from the static catalog.
   */
  private registerProviderInResolver(
    provider: { id: string; getProviderName?: () => string; supportsStreaming?: boolean },
    kind: 'stt' | 'tts' | 'vad' | 'wake-word',
    source: 'core' | 'extension' = 'core'
  ): void {
    // A catalog entry of another kind under the same id describes another provider.
    const listed = findSpeechProviderCatalogEntry(provider.id);
    const entry: SpeechProviderCatalogEntry =
      listed?.kind === kind
        ? listed
        : {
            id: provider.id,
            kind,
            label: provider.getProviderName?.() ?? provider.id,
            envVars: [],
            local: false,
            description: '',
          };
    // The catalog describes the vendor; the instance says whether it streams.
    const catalogEntry =
      typeof provider.supportsStreaming === 'boolean'
        ? { ...entry, streaming: provider.supportsStreaming }
        : entry;
    this.resolver.register({
      id: provider.id,
      kind,
      provider: provider as any,
      catalogEntry,
      isConfigured: true,
      priority: source === 'extension' ? 200 : 100,
      source,
    });
  }

  private resolveDefaultSttProvider(): SpeechToTextProvider | undefined {
    if (this.preferredSttProviderId) {
      const preferred = this.registry.getSttProvider(this.preferredSttProviderId);
      if (preferred) return preferred;
    }
    return (
      this.registry.getSttProvider('openai-whisper') ??
      (this.registry.list('stt')[0] as SpeechToTextProvider | undefined)
    );
  }

  private resolveDefaultTtsProvider(): TextToSpeechProvider | undefined {
    if (this.preferredTtsProviderId) {
      const preferred = this.registry.getTtsProvider(this.preferredTtsProviderId);
      if (preferred) return preferred;
    }
    // OpenAI first, through the provider that can speak with what the host named (see openAiSpeechProviderId).
    const openai =
      this.openAiSpeechProviderId === 'openai-realtime'
        ? (this.registry.getTtsProvider('openai-realtime') ?? this.registry.getTtsProvider('openai-tts'))
        : this.registry.getTtsProvider('openai-tts');
    return (
      openai ??
      this.registry.getTtsProvider('elevenlabs') ??
      (this.registry.list('tts')[0] as TextToSpeechProvider | undefined)
    );
  }

  private resolveDefaultVadProvider(): SpeechVadProvider | undefined {
    return (
      this.registry.getVadProvider('agentos-adaptive-vad') ??
      (this.registry.list('vad')[0] as SpeechVadProvider | undefined)
    );
  }

  private resolveDefaultWakeWordProvider(): WakeWordProvider | undefined {
    return this.registry.list('wake-word')[0] as WakeWordProvider | undefined;
  }
}

export function createSpeechRuntime(config: SpeechRuntimeConfig = {}): SpeechRuntime {
  return new SpeechRuntime(config);
}

export function createSpeechRuntimeFromEnv(
  env: Record<string, string | undefined> = process.env,
  config: Omit<SpeechRuntimeConfig, 'env'> = {}
): SpeechRuntime {
  return new SpeechRuntime({
    ...config,
    autoRegisterFromEnv: config.autoRegisterFromEnv ?? true,
    env,
  });
}

/**
 * The OpenAI speech provider a host gets when it names none. `openai-tts` calls `/v1/audio/speech`, whose every model
 * OpenAI shuts down on 6 January 2027, and names no model by itself: it is the default only when
 * `OPENAI_TTS_DEFAULT_MODEL` names one. With none named, `openai-realtime` is, which speaks through the Realtime API.
 */
function defaultOpenAiSpeechProviderId(env: Record<string, string | undefined>): 'openai-tts' | 'openai-realtime' {
  return env['OPENAI_TTS_DEFAULT_MODEL'] ? 'openai-tts' : 'openai-realtime';
}

/**
 * The id of the provider a runtime uses for a kind when a host names none.
 *
 * @param kind - `'stt'` or `'tts'`.
 * @param env - The environment the runtime reads. For `'tts'`, `OPENAI_TTS_DEFAULT_MODEL` decides between `openai-tts`
 *   (a model is named) and `openai-realtime` (none is).
 * @returns The catalog id, or `undefined` when the catalog lists no such provider.
 */
export function getDefaultSpeechProviderId(
  kind: 'stt' | 'tts',
  env: Record<string, string | undefined> = process.env
): string | undefined {
  if (kind === 'stt') {
    return findSpeechProviderCatalogEntry('openai-whisper')?.id;
  }
  return findSpeechProviderCatalogEntry(defaultOpenAiSpeechProviderId(env))?.id;
}
