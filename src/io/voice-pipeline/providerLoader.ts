import type { ILogger } from '../../core/logging/ILogger.js';
import type { ExtensionManager } from '../../extensions/ExtensionManager.js';
import { EXTENSION_KIND_STREAMING_STT, EXTENSION_KIND_STREAMING_TTS } from '../../extensions/types.js';
import { findSpeechProviderCatalogEntry } from '../speech/providerCatalog.js';
import { probeSpeechProvider, type ModuleImporter, type SpeechProviderProbeOptions } from '../speech/probe.js';
import type { ProviderCapabilities } from './HealthyProvider.js';
import type { IStreamingSTT, IStreamingTTS } from './types.js';
import type { DeepgramStreamingSTTConfig } from './providers/DeepgramStreamingSTT.js';
import type { ElevenLabsStreamingSTTConfig } from './providers/ElevenLabsStreamingSTT.js';
import type { OpenAIRealtimeTranscriptionSTTConfig } from './providers/OpenAIRealtimeTranscriptionSTT.js';
import type { MoonshineBrowserSTTConfig } from './providers/MoonshineBrowserSTT.js';
import type { DeepgramAuraStreamingTTSConfig } from './providers/DeepgramAuraStreamingTTS.js';
import type { ElevenLabsStreamingTTSConfig } from './providers/ElevenLabsStreamingTTS.js';
import type { OpenAIRealtimeTTSConfig } from './providers/OpenAIRealtimeTTS.js';
import type { CartesiaStreamingTTSConfig } from './providers/CartesiaStreamingTTS.js';
import type { HumeStreamingTTSConfig } from './providers/HumeStreamingTTS.js';

export type { ModuleImporter } from '../speech/probe.js';

type Kind = 'stt' | 'tts';
type StreamingProvider = IStreamingSTT | IStreamingTTS;
type FallbackReason = 'no-key' | 'probe-failed' | 'load-failed';

/** A provider registered under one catalogue ID. */
export interface VoiceProviderLoaderEntry {
  /** Catalogue ID or the ID assigned by a host. */
  id: string;
  /** Stream direction. */
  kind: Kind;
  /** Whether the provider can run without a network or key. */
  local: boolean;
  /** Optional dependencies the provider needs on this host. */
  peers?: readonly string[];
  /** Whether the options require the declared peers. Defaults to true. */
  usesDeclaredPeers?(options: Record<string, unknown>): boolean;
  /** Runtime provider ID, when it differs from the catalogue ID. */
  providerId?: string;
  /** Default priority for a synchronous chain. */
  priority?: number;
  /** Streaming behavior for synchronous STT inspection before the implementation loads. */
  isStreaming?: boolean;
  /** Capabilities available before importing the provider. */
  capabilities?: Partial<ProviderCapabilities>;
  /** Whether the current platform can select this row as a local default. */
  availableByDefault?(): boolean;
  /** Loads just this provider's implementation. */
  load(importer?: ModuleImporter): Promise<unknown>;
  /** Constructs a provider using the configuration for this selection. */
  create(module: unknown, options: Record<string, unknown>): StreamingProvider;
}

type CoreMetadata = Pick<VoiceProviderLoaderEntry,
  'providerId' | 'priority' | 'capabilities' | 'availableByDefault' | 'usesDeclaredPeers'>;

function coreEntry<Module, Options>(
  id: string,
  kind: Kind,
  metadata: CoreMetadata,
  specifier: string,
  load: () => Promise<Module>,
  create: (module: Module, options: Options) => StreamingProvider,
): VoiceProviderLoaderEntry {
  const entry = findSpeechProviderCatalogEntry(id);
  return {
    id,
    kind,
    ...metadata,
    ...(kind === 'stt' ? { isStreaming: true } : {}),
    local: entry?.local === true,
    peers: entry?.peers,
    load: (importer) => importer ? importer(specifier) : load(),
    create: (module, options) => create(module as Module, options as Options),
  };
}

const coreEntries = [
  coreEntry(
    'deepgram-streaming', 'stt', { priority: 10 },
    './providers/DeepgramStreamingSTT.js', () => import('./providers/DeepgramStreamingSTT.js'),
    (module, options: DeepgramStreamingSTTConfig) => new module.DeepgramStreamingSTT(options),
  ),
  coreEntry(
    'elevenlabs-streaming-stt', 'stt', { priority: 20, capabilities: { latencyClass: 'near-realtime' } },
    './providers/ElevenLabsStreamingSTT.js', () => import('./providers/ElevenLabsStreamingSTT.js'),
    (module, options: ElevenLabsStreamingSTTConfig) => new module.ElevenLabsStreamingSTT(options),
  ),
  coreEntry(
    'openai-realtime-transcription', 'stt', { priority: 15 },
    './providers/OpenAIRealtimeTranscriptionSTT.js', () => import('./providers/OpenAIRealtimeTranscriptionSTT.js'),
    (module, options: OpenAIRealtimeTranscriptionSTTConfig) => new module.OpenAIRealtimeTranscriptionSTT(options),
  ),
  coreEntry(
    'moonshine-browser', 'stt', {
      priority: 0,
      capabilities: { languages: ['en'], costTier: 'cheap' },
      availableByDefault: () => 'window' in globalThis,
      usesDeclaredPeers: (options) => options.moonshine == null,
    },
    './providers/MoonshineBrowserSTT.js', () => import('./providers/MoonshineBrowserSTT.js'),
    (module, options: MoonshineBrowserSTTConfig) => new module.MoonshineBrowserSTT(options),
  ),
  coreEntry(
    'deepgram-aura', 'tts', { priority: 5, capabilities: { costTier: 'cheap' } },
    './providers/DeepgramAuraStreamingTTS.js', () => import('./providers/DeepgramAuraStreamingTTS.js'),
    (module, options: DeepgramAuraStreamingTTSConfig) => new module.DeepgramAuraStreamingTTS(options),
  ),
  coreEntry(
    'elevenlabs-streaming-tts', 'tts', { providerId: 'elevenlabs-streaming', priority: 10 },
    './providers/ElevenLabsStreamingTTS.js', () => import('./providers/ElevenLabsStreamingTTS.js'),
    (module, options: ElevenLabsStreamingTTSConfig) => new module.ElevenLabsStreamingTTS(options),
  ),
  coreEntry(
    'openai-realtime', 'tts', { priority: 20, capabilities: { costTier: 'premium' } },
    './providers/OpenAIRealtimeTTS.js', () => import('./providers/OpenAIRealtimeTTS.js'),
    (module, options: OpenAIRealtimeTTSConfig) => new module.OpenAIRealtimeTTS(options),
  ),
  coreEntry(
    'cartesia-sonic-stream', 'tts', { priority: 12 },
    './providers/CartesiaStreamingTTS.js', () => import('./providers/CartesiaStreamingTTS.js'),
    (module, options: CartesiaStreamingTTSConfig) => new module.CartesiaStreamingTTS(options),
  ),
  coreEntry(
    'hume-octave-stream', 'tts', { priority: 14, capabilities: { costTier: 'premium' } },
    './providers/HumeStreamingTTS.js', () => import('./providers/HumeStreamingTTS.js'),
    (module, options: HumeStreamingTTSConfig) => new module.HumeStreamingTTS(options),
  ),
];

/** Core streaming implementations by catalogue ID. Pack-only rows use their catalogue extension. */
export const VOICE_PROVIDER_TABLE: ReadonlyMap<string, VoiceProviderLoaderEntry> = new Map(
  coreEntries.map((entry) => [entry.id, entry]),
);

/** Host inputs for streaming provider selection. */
export interface ResolveStreamingProviderContext extends SpeechProviderProbeOptions {
  /** Loads providers from packs named in the catalogue. */
  extensionManager?: ExtensionManager;
  /** Host rows take precedence over core rows and provide local defaults. */
  registry?: ReadonlyMap<string, VoiceProviderLoaderEntry>;
  /** Receives one diagnostic when a local fallback is selected. */
  logger?: ILogger;
  /** Permits a configured local fallback. Defaults to true. */
  fallbackToLocal?: boolean;
}

type ResolvedChoice =
  | { kind: 'stt'; id: string; provider: IStreamingSTT }
  | { kind: 'tts'; id: string; provider: IStreamingTTS };

/** The selected provider and the reason for any local fallback. */
export type ResolvedStreamingProvider = ResolvedChoice & {
  fellBackFrom?: { id: string; reason: FallbackReason };
};

/** Configuration and installation information for a provider that could not be selected. */
export class VoiceProviderUnavailableError extends Error {
  /** Stream direction requested. */
  readonly kind: Kind;
  /** The requested ID, or `auto`. */
  readonly requested: string;
  /** The attempted IDs and their failure reasons. */
  readonly tried: readonly { id: string; reason: FallbackReason }[];
  /** Environment variables, packages and executable names that are missing. */
  readonly install: readonly string[];

  constructor(kind: Kind, requested: string, tried: VoiceProviderUnavailableError['tried'], install: readonly string[]) {
    super(`No usable streaming ${kind} provider`);
    this.name = 'VoiceProviderUnavailableError';
    this.kind = kind;
    this.requested = requested;
    this.tried = tried;
    this.install = [...new Set(install)];
  }
}

type Attempt = { provider: StreamingProvider } | { reason: FallbackReason; install: string[] };

function asChoice(kind: Kind, id: string, provider: StreamingProvider): ResolvedChoice {
  return kind === 'stt'
    ? { kind, id, provider: provider as IStreamingSTT }
    : { kind, id, provider: provider as IStreamingTTS };
}

async function fromPack(
  manager: ExtensionManager,
  packageName: string,
  kind: Kind,
  id: string,
  options: Record<string, unknown>,
): Promise<StreamingProvider | undefined> {
  const extensionKind = kind === 'stt' ? EXTENSION_KIND_STREAMING_STT : EXTENSION_KIND_STREAMING_TTS;
  const registry = manager.getRegistry<StreamingProvider>(extensionKind);
  const findActive = () => registry.listActive()
    .find(({ payload }) => payload?.providerId === id && typeof payload.startSession === 'function')?.payload;
  const active = findActive();
  if (active) return active;
  const result = await manager.loadPackFromPackage(packageName, options);
  if (!result.loaded && !(result.skipped && result.reason === 'already_loaded')) return undefined;
  return findActive();
}

async function tryProvider(
  id: string,
  kind: Kind,
  options: Record<string, unknown>,
  context: ResolveStreamingProviderContext,
  env: Record<string, string | undefined>,
): Promise<Attempt> {
  const hostRow = context.registry?.get(id);
  const row = hostRow ?? VOICE_PROVIDER_TABLE.get(id);
  const catalogue = findSpeechProviderCatalogEntry(id);
  const packageName = !row && catalogue?.kind === kind && catalogue.streaming && catalogue.extensionName
    ? `@framers/agentos-ext-${catalogue.extensionName}` : undefined;
  if ((!row && !packageName) || (row && row.kind !== kind)) return { reason: 'load-failed', install: [] };

  const envVars = row?.local ? [] : catalogue?.envVars ?? [];
  const [keyName] = envVars;
  const apiKey = options.apiKey ?? (keyName ? env[keyName] : undefined);
  const voiceId = options.voiceId ?? (id === 'cartesia-sonic-stream' ? env.CARTESIA_VOICE_ID : undefined);
  const configuredEnv = Object.fromEntries(envVars.map((name) => [name, env[name]]));
  if (keyName && typeof apiKey === 'string') configuredEnv[keyName] = apiKey;
  if (id === 'cartesia-sonic-stream' && typeof voiceId === 'string') configuredEnv.CARTESIA_VOICE_ID = voiceId;
  const missingKeys = envVars.filter((name) => !configuredEnv[name]?.trim());
  if (missingKeys.length) {
    return { reason: 'no-key', install: packageName ? [...missingKeys, packageName] : missingKeys };
  }

  const probe = await probeSpeechProvider({
    id, kind, label: catalogue?.label ?? id, description: catalogue?.description ?? '',
    local: row?.local ?? false, envVars, available: hostRow ? true : catalogue?.available,
    peers: row?.usesDeclaredPeers?.(options) === false ? [] : row?.peers ?? catalogue?.peers,
    binaries: catalogue?.binaries,
  }, { env: configuredEnv, importer: context.importer, which: context.which });
  if (!probe.usable) {
    return { reason: 'probe-failed', install: [...probe.missing.packages, ...probe.missing.binaries] };
  }

  const providerOptions = {
    ...options,
    ...(apiKey !== undefined ? { apiKey } : {}),
    ...(voiceId !== undefined ? { voiceId } : {}),
  };
  try {
    const provider = row
      ? row.create(await row.load(context.importer), providerOptions)
      : context.extensionManager && packageName
        ? await fromPack(context.extensionManager, packageName, kind, id, providerOptions)
        : undefined;
    if (provider && typeof provider.startSession === 'function') return { provider };
  } catch {
    // Report a fixed reason instead of surfacing module or constructor errors.
  }
  return { reason: 'load-failed', install: packageName ? [packageName] : [] };
}

/** Resolves a streaming provider by catalogue ID. `auto` chooses a local provider of the given kind. */
export async function resolveStreamingProvider(
  selection: string | { kind: Kind; id?: string } = 'auto',
  options: Record<string, unknown> = {},
  context: ResolveStreamingProviderContext = {},
): Promise<ResolvedStreamingProvider> {
  const id = typeof selection === 'string' ? selection : selection.id ?? 'auto';
  const catalogue = findSpeechProviderCatalogEntry(id);
  const catalogueKind = catalogue?.kind === 'stt' || catalogue?.kind === 'tts' ? catalogue.kind : undefined;
  const kind = typeof selection === 'string'
    ? context.registry?.get(id)?.kind ?? VOICE_PROVIDER_TABLE.get(id)?.kind ?? catalogueKind ?? 'stt'
    : selection.kind;
  const env = context.env ?? globalThis.process?.env ?? {};
  const tried: Array<{ id: string; reason: FallbackReason }> = [];
  const install: string[] = [];
  let fellBackFrom: ResolvedStreamingProvider['fellBackFrom'];

  if (id !== 'auto') {
    const selected = await tryProvider(id, kind, options, context, env);
    if ('provider' in selected) return asChoice(kind, id, selected.provider);
    fellBackFrom = { id, reason: selected.reason };
    tried.push(fellBackFrom);
    install.push(...selected.install);
  }

  if (id === 'auto' || context.fallbackToLocal !== false) {
    const rows = [
      ...(context.registry?.values() ?? []),
      ...coreEntries.filter((row) => !context.registry?.has(row.id)),
    ];
    for (const row of rows) {
      if (row.id === id || row.kind !== kind || !row.local || row.availableByDefault?.() === false) continue;
      const selected = await tryProvider(row.id, kind, id === 'auto' ? options : {}, context, env);
      if ('provider' in selected) {
        const choice = asChoice(kind, row.id, selected.provider);
        if (!fellBackFrom) return choice;
        try {
          context.logger?.info('Streaming provider fallback', {
            requested: catalogue || context.registry?.has(id) ? id : 'unknown',
            selected: row.id,
            reason: fellBackFrom.reason,
          });
        } catch {
          // The selected provider remains usable when the host logger fails.
        }
        return { ...choice, fellBackFrom };
      }
      tried.push({ id: row.id, reason: selected.reason });
      install.push(...selected.install);
    }
  }

  throw new VoiceProviderUnavailableError(kind, id, tried, install);
}
