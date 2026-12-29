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
import { moduleLogger } from '../../core/logging/loggerFactory.js';
import { keyPoolStrategyFromEnv } from '../../core/providers/ApiKeyPool.js';
import { deepgramKeyPoolFromEnv } from '../voice-pipeline/providers/deepgramKeyPool.js';
import { speechEndpointShutdown } from './retirements.js';
import type {
  ProviderRegistration,
  ProviderRequirements,
  SpeechProviderCatalogEntry,
  SpeechProviderKind,
  SpeechResolverConfig,
  SpeechRuntimeConfig,
  SpeechRuntimeSessionConfig,
  SpeechToTextProvider,
  SpeechVadProvider,
  TextToSpeechProvider,
  WakeWordProvider,
} from './types.js';

/** Writes the `speech.*` events to the logger current when each is written. */
const speechLog = moduleLogger('speech', 'library');

/**
 * The resolver of a {@link SpeechRuntime}. It asks the runtime for the order of the speech providers each time it lists
 * them, so the order holds before a `refresh()` and after it, whichever way a provider was registered.
 */
class RuntimeSpeechResolver extends SpeechProviderResolver {
  constructor(
    config: SpeechResolverConfig,
    env: Record<string, string | undefined>,
    private readonly arrangeSpeech: (registrations: ProviderRegistration[]) => ProviderRegistration[]
  ) {
    super(config, env);
  }

  override listProviders(kind: SpeechProviderKind): ProviderRegistration[] {
    const registrations = super.listProviders(kind);
    return kind === 'tts' ? this.arrangeSpeech(registrations) : registrations;
  }
}

export class SpeechRuntime {
  private readonly registry: SpeechProviderRegistry;
  private readonly preferredSttProviderId: string | undefined;
  private readonly preferredTtsProviderId: string | undefined;
  /** `OPENAI_TTS_DEFAULT_MODEL`: the model the runtime's own `openai-tts` sends when a call names none. */
  private readonly namedSpeechModel: string | undefined;
  /** The clock OpenAI's shutdown dates are read against. */
  private readonly now: () => number;
  /** Whether the runtime has said that `OPENAI_TTS_DEFAULT_MODEL` names a model OpenAI has shut down. */
  private shutdownReported = false;
  /** The `openai-tts` this runtime registered, when `OPENAI_API_KEY` is set. Any other provider under that id is the host's own. */
  private readonly ownSpeechEndpoint: TextToSpeechProvider | undefined;

  /** Prefer resolver-based provider resolution over direct registry lookups. */
  readonly resolver: SpeechProviderResolver;

  constructor(config: SpeechRuntimeConfig = {}) {
    const env = config.env ?? process.env;
    this.namedSpeechModel = env['OPENAI_TTS_DEFAULT_MODEL'] || undefined;
    this.now = config.now ?? (() => Date.now());

    /* Build resolver config from legacy preferred-provider fields. */
    const resolverConfig: SpeechResolverConfig = {};
    if (config.preferredSttProviderId) {
      resolverConfig.stt = { preferred: [config.preferredSttProviderId] };
    }
    if (config.preferredTtsProviderId) {
      resolverConfig.tts = { preferred: [config.preferredTtsProviderId] };
    }

    this.resolver = new RuntimeSpeechResolver(resolverConfig, env, (registrations) => this.arrangeSpeech(registrations));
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
          model: this.namedSpeechModel,
          voice: env['OPENAI_TTS_DEFAULT_VOICE'] ?? 'nova',
          fetchImpl,
        };
        const endpoint = lazyTextToSpeechProvider('openai-tts', implementation(
          './providers/OpenAITextToSpeechProvider.js',
          () => import('./providers/OpenAITextToSpeechProvider.js'),
          ({ OpenAITextToSpeechProvider }) => new OpenAITextToSpeechProvider(ttsOptions),
        ), true);
        // A call is sent with the model it names, or with the variable's. Once OpenAI has shut that model down
        // openai-realtime speaks the call, so a session or a provider the host took before that day goes on speaking.
        const speechEndpoint: TextToSpeechProvider = {
          ...endpoint,
          synthesize: (text, options) => {
            const ended = options?.model ? this.hasEnded(options.model) : this.namedSpeechModelEnded();
            const realtime = ended ? this.registry.getTtsProvider('openai-realtime') : undefined;
            return (realtime ?? endpoint).synthesize(text, options);
          },
        };
        this.ownSpeechEndpoint = speechEndpoint;

        // OpenAI speech through the Realtime API, where the replacement of the speech-endpoint models speaks. Its
        // clips are WAV, and it maps the voice to a Realtime voice (nova reads as marin). A call that names a
        // speech-endpoint model goes to openai-tts until OpenAI shuts that model down.
        const realtimeOptions = {
          apiKey: openaiApiKey,
          model: env['OPENAI_REALTIME_TTS_MODEL'] || undefined,
          voice: env['OPENAI_TTS_DEFAULT_VOICE'] || undefined,
          speechEndpoint: endpoint,
          now: this.now,
        };
        // Both register ahead of the other vendors below. arrangeSpeech() then puts the one of the two that is not the
        // default behind every other provider, so no other vendor moves.
        this.registerTtsProvider(lazyTextToSpeechProvider('openai-realtime', implementation(
          './providers/OpenAIRealtimeTextToSpeechProvider.js',
          () => import('./providers/OpenAIRealtimeTextToSpeechProvider.js'),
          ({ OpenAIRealtimeTextToSpeechProvider }) => new OpenAIRealtimeTextToSpeechProvider(realtimeOptions),
        ), true, { supportsStreaming: false }));
        this.registerTtsProvider(speechEndpoint);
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
        ), true, { displayName: 'Azure Speech (TTS)' }));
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
   * Resolve a TTS provider via the new {@link SpeechProviderResolver}: the provider
   * `preferredTtsProviderId` names, before a `resolver.refresh()` too, else the first that
   * matches in the order the runtime keeps its speech providers in.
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
    // OpenAI first, through the provider that can speak for a host that names no model.
    const speechEndpoint = this.registry.getTtsProvider('openai-tts');
    const realtime = this.realtimeIsDefault(speechEndpoint) ? this.registry.getTtsProvider('openai-realtime') : undefined;
    return (
      realtime ??
      speechEndpoint ??
      this.registry.getTtsProvider('elevenlabs') ??
      (this.registry.list('tts')[0] as TextToSpeechProvider | undefined)
    );
  }

  /**
   * Whether OpenAI has shut down a model of its `/v1/audio/speech`. The clock is read at each use, so a runtime built
   * before that day follows it.
   */
  private hasEnded(model: string | undefined): boolean {
    const shutdown = speechEndpointShutdown(model);
    return shutdown !== undefined && this.now() >= shutdown;
  }

  /**
   * Whether OpenAI has shut down the model `OPENAI_TTS_DEFAULT_MODEL` names. From that day the runtime reads the variable
   * as unset, and one warning says so.
   */
  private namedSpeechModelEnded(): boolean {
    const model = this.namedSpeechModel;
    if (!this.hasEnded(model)) return false;
    if (!this.shutdownReported) {
      this.shutdownReported = true;
      speechLog.warn('speech.default_model_shut_down', { variable: 'OPENAI_TTS_DEFAULT_MODEL', model });
    }
    return true;
  }

  /**
   * Whether `openai-realtime` is the OpenAI speech provider a host gets when it names none. It is while `openai-tts` is
   * the runtime's own and has no model to send: `/v1/audio/speech` needs one, AgentOS names none by itself, and OpenAI
   * shuts down the one a host names. A provider the host registered under `openai-tts` speaks with what the host built
   * it with, and stays the default.
   *
   * @param speechEndpoint - The provider registered under `openai-tts`, if any.
   */
  private realtimeIsDefault(speechEndpoint: unknown): boolean {
    const own = this.ownSpeechEndpoint;
    if (!own || (speechEndpoint ?? own) !== own) return false;
    return !this.namedSpeechModel || this.namedSpeechModelEnded();
  }

  /**
   * The order the speech providers are tried in: first the one the host prefers, which the resolver alone puts first
   * only from its `refresh()`; then the others in the resolver's order; and last the OpenAI provider that is not the
   * default, so it is not taken ahead of a provider that can speak.
   *
   * @param registrations - The speech registrations, in the resolver's order.
   */
  private arrangeSpeech(registrations: ProviderRegistration[]): ProviderRegistration[] {
    let last: string | undefined;
    if (this.ownSpeechEndpoint) {
      const speechEndpoint = registrations.find(({ id }) => id === 'openai-tts')?.provider;
      last = this.realtimeIsDefault(speechEndpoint) ? 'openai-tts' : 'openai-realtime';
    }
    const place = ({ id }: ProviderRegistration): number =>
      id === this.preferredTtsProviderId ? 0 : id === last ? 2 : 1;
    return [...registrations].sort((a, b) => place(a) - place(b));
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
 * The id of the provider a runtime uses for a kind when a host names none.
 *
 * For `'tts'` it is `openai-tts`, which calls `/v1/audio/speech`, while `OPENAI_TTS_DEFAULT_MODEL` names a model OpenAI
 * serves there. With none named, and from the day OpenAI shuts the named one down (6 January 2027 for all of them), it
 * is `openai-realtime`, which speaks through the Realtime API.
 *
 * @param kind - `'stt'` or `'tts'`.
 * @param env - The environment the runtime reads.
 * @param now - The time OpenAI's shutdown dates are read against, in milliseconds since the epoch.
 * @returns The catalog id, or `undefined` when the catalog lists no such provider.
 */
export function getDefaultSpeechProviderId(
  kind: 'stt' | 'tts',
  env: Record<string, string | undefined> = process.env,
  now: number = Date.now()
): string | undefined {
  if (kind === 'stt') {
    return findSpeechProviderCatalogEntry('openai-whisper')?.id;
  }
  const model = env['OPENAI_TTS_DEFAULT_MODEL'];
  const shutdown = speechEndpointShutdown(model);
  const served = Boolean(model) && (shutdown === undefined || now < shutdown);
  return findSpeechProviderCatalogEntry(served ? 'openai-tts' : 'openai-realtime')?.id;
}
