/**
 * @module @framers/agentos/io/voice-pipeline/browser
 *
 * The voice pipeline's browser entry: modules whose static imports name no
 * Node built-in and no package, so a browser bundle can take them. One of
 * them loads a package at run time: `MoonshineBrowserSTT` imports its
 * optional peer, `@moonshine-ai/moonshine-wasm`, through a variable specifier
 * on first use when the host passes no `moonshine` option (a bundled page
 * passes one). The Node entry, `@framers/agentos/io/voice-pipeline`, carries
 * all of this as well, with the providers, transports and orchestrator that
 * run on a server.
 *
 * A test walks this entry's built module graph (static imports and
 * re-exports, and dynamic imports of a literal path) and fails on any import
 * that is not one of the library's own modules, so a module added here keeps
 * to that.
 *
 * @example
 * ```typescript
 * import { TranscriptLedger, transcriptEventFromLiveKit } from '@framers/agentos/io/voice-pipeline/browser';
 * import { StreamingSTTChain, type StreamingSTTSession } from '@framers/agentos/io/voice-pipeline/browser';
 * ```
 */

// A live transcript as lines keyed by item id, and LiveKit's transcription streams read into it.
export {
  LIVEKIT_TRANSCRIPTION_ATTRIBUTES,
  LIVEKIT_TRANSCRIPTION_TOPIC,
  TRANSCRIPTION_FAILED_ATTRIBUTE,
  TRANSCRIPTION_TIME_ATTRIBUTES,
  TRANSCRIPTION_SPEAKER_ATTRIBUTE,
  TRANSCRIPTION_RUN_OF_ATTRIBUTE,
  readingOrder,
  TranscriptLedger,
  transcriptEventFromLiveKit,
  type LedgerEvent,
  type LedgerItem,
  type TranscriptLedgerOptions,
} from './transcriptLedger.js';

// A line's single speaker and a final split into its speakers' runs; transcriptSpeakers.ts imports types alone.
export { lineSpeaker, splitFinalBySpeaker } from './transcriptSpeakers.js';

export { DTMF_EVENT_CODES, dtmfCode, isDtmfDigit, type TransportDtmfEvent } from './dtmf.js';

// An input's level and the watch for an input that carries no sound; inputLevel.ts imports nothing.
export { InputSilenceWatch, inputLevelDb, type InputSilenceWatchOptions } from './inputLevel.js';

// Whether a given sentence was said in a transcript's first lines; phraseHeard.ts imports only the library's word
// rule, cognition/library/tokens.ts, which imports graphemes.ts alone, and that imports nothing.
export { phraseHeard, type HeardLine, type PhraseHeardOptions, type PhraseHeardResult } from './phraseHeard.js';

// The entries a speech-to-text chain is built from, and their parser; sttEntries.ts imports nothing.
export { STT_CHAIN_VENDORS, parseSttEntry, type SttChainVendor, type SttEntry } from './sttEntries.js';

// Every type of the streaming contracts. The export is of types alone, so the call runtime's two fence
// functions in types.ts (sameVoiceGeneration and copyAudioIdentity) are not this entry's.
export type * from './types.js';

// The names of a voice session's events, for a page that relays them; types.ts imports nothing at run time.
export { VOICE_SESSION_EVENT_NAMES } from './types.js';

// The emitter the contracts extend, and the browser-safe sessions' base.
export { VoiceEventEmitter, type EventEmitterLike, type VoiceEventListener } from './VoiceEventEmitter.js';

// The speech-to-text chain and its parts.
export {
  StreamingSTTChain,
  type StreamingSTTChainOptions,
  type ProviderSelectedEvent,
  type ProviderFailedEvent,
  type ProviderFailoverEvent,
} from './providers/StreamingSTTChain.js';
export {
  CircuitBreaker,
  type BreakerState,
  type CircuitBreakerOptions,
  type StateChangeEvent,
} from './CircuitBreaker.js';
export {
  VoiceMetricsReporter,
  type VoiceMetricEvent,
  type VoiceMetricListener,
} from './VoiceMetricsReporter.js';
export {
  VoicePipelineError,
  AggregateVoiceError,
  type HealthErrorClass,
  type VoicePipelineErrorInit,
} from './VoicePipelineError.js';
export {
  defaultCapabilities,
  supportsLanguage,
  type HealthyProvider,
  type ProviderCapabilities,
  type HealthCheckResult,
} from './HealthyProvider.js';

// On-device streaming STT: Moonshine through WebAssembly.
export {
  MoonshineBrowserSTT,
  MOONSHINE_STREAMING_MODEL_FILES,
  checkMoonshineBrowserSupport,
  chooseMoonshineModel,
  readMoonshineDeviceSignals,
  loadMoonshineWasm,
  type MoonshineBrowserSTTConfig,
  type MoonshineLoadProgress,
  type MoonshineModelSize,
  type MoonshineModelChoice,
  type MoonshineDeviceSignals,
  type MoonshineBrowserScope,
  type MoonshineBrowserSupport,
  type MoonshineBrowserSupportOptions,
  type MoonshineBrowserRequirement,
  type MoonshineWasmModule,
  type MoonshineTranscriberLike,
  type MoonshineStreamLike,
  type MoonshineWorkerHostLike,
  type MoonshineLineLike,
  type MoonshineLineEvent,
  type MoonshineLineListener,
  type MoonshineWordLike,
  type MoonshineLoadOptionsLike,
  type MoonshineModelSource,
  type MoonshineProgressReport,
} from './providers/MoonshineBrowserSTT.js';

// The client transcript message's helpers: a client that transcribes on its
// own device sends its transcripts in place of audio.
export {
  toClientTranscriptMessage,
  isClientTranscriptMessage,
  transcriptEventFromClient,
} from './clientTranscript.js';
// The text input message's check: a user who types sends text in place of speech.
export { isClientTextInputMessage, MAX_TEXT_INPUT_LENGTH } from './clientTextInput.js';

// The client half of the call protocol (agentos.voice.v1): the socket, acknowledged playback and the page's audio.
// The client modules import only the library's own; WebAudioCallAudio reaches the capture worklet through
// io/hearing/AudioWorkletCapture.ts, which imports capture-worklet.ts alone.
export {
  VoiceCallClient,
  VOICE_CALL_CLIENT_PROTOCOL,
  voiceGenerationKey,
  type CallSocketLike,
  type VoiceCallAudio,
  type VoiceCallAudioChunk,
  type VoiceCallClientEventMap,
  type VoiceCallClientOptions,
  type VoiceCallClientState,
  type VoiceCallCredential,
  type VoiceCallReady,
} from './client/VoiceCallClient.js';
export { WebAudioCallAudio, type WebAudioCallAudioOptions } from './client/WebAudioCallAudio.js';
export {
  PLAYBACK_RECEIPT_TOPIC,
  isClearedReceipt,
  isPlaybackReceipt,
  isVoiceGeneration,
  type ClearedReceiptMessage,
  type PlaybackReceiptMessage,
} from './client/receipts.js';
export { LinearResampler, floatToPcm16, pcm16ToFloat, resampleBlock } from './client/resample.js';
// A LiveKit page's helper: the agent's audio attached, the receipt protocol answered when asked for, transcripts sent.
export {
  createLiveKitVoiceClient,
  type LiveKitClientParticipantLike,
  type LiveKitClientRoomLike,
  type LiveKitClientTextStreamReaderLike,
  type LiveKitClientTrackLike,
  type LiveKitClientTranscriptSource,
  type LiveKitVoiceClient,
  type LiveKitVoiceClientOptions,
} from './client/LiveKitVoiceClient.js';
