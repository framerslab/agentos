export * from './types.js';
export * from './audio.js';
export * from './providerCatalog.js';
export * from './probe.js';
export * from './SpeechProviderRegistry.js';
export * from './SpeechProviderResolver.js';
export * from './FallbackProxy.js';
export * from './SpeechSession.js';
export * from './SpeechRuntime.js';
export * from './providers/OpenAITextToSpeechProvider.js';
export * from './providers/OpenAIRealtimeTextToSpeechProvider.js';
export * from './providers/ElevenLabsTextToSpeechProvider.js';
export * from './providers/DeepgramTextToSpeechProvider.js';
export * from './providers/AzureSpeechTTSProvider.js';
export * from './providers/MiniMaxTextToSpeechProvider.js';
// STT/VAD providers have moved to the hearing/ module
export {
  OpenAIWhisperSpeechToTextProvider,
  type OpenAIWhisperSpeechToTextProviderConfig,
} from '../hearing/providers/OpenAIWhisperSpeechToTextProvider.js';
export * from '../hearing/providers/BuiltInAdaptiveVadProvider.js';
export {
  DeepgramBatchSTTProvider,
  type DeepgramBatchSTTProviderConfig,
} from '../hearing/providers/DeepgramBatchSTTProvider.js';
export * from '../hearing/providers/AssemblyAISTTProvider.js';
export * from '../hearing/providers/AzureSpeechSTTProvider.js';
