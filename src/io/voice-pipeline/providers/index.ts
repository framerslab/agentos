/**
 * @module voice-pipeline/providers
 *
 * Concrete provider implementations for the voice pipeline:
 * - {@link DeepgramStreamingSTT} — Deepgram WebSocket streaming STT
 * - {@link OpenAIRealtimeTranscriptionSTT}: OpenAI Realtime transcription streaming STT
 * - {@link MoonshineBrowserSTT}: on-device streaming STT in the browser (Moonshine through WebAssembly)
 * - {@link ElevenLabsStreamingTTS} — ElevenLabs WebSocket streaming TTS
 * - {@link AgentSessionVoiceAdapter} — AgentOS session → voice pipeline adapter
 * - {@link OpenAIBatchTTS} — OpenAI batch (one-shot) TTS on `/v1/audio/speech`, whose models OpenAI removes on 6 January 2027
 * - {@link OpenAIRealtimeBatchTTS}: OpenAI batch (one-shot) TTS on the Realtime API
 * - {@link ElevenLabsBatchTTS} — ElevenLabs batch (one-shot) TTS
 * - {@link GeminiBatchTTS} — Gemini batch (one-shot) TTS
 * - {@link BatchTTSFallback} — Priority-ordered multi-provider TTS fallback
 */

export { DeepgramStreamingSTT, type DeepgramStreamingSTTConfig } from './DeepgramStreamingSTT.js';
export {
  ElevenLabsStreamingSTT,
  type ElevenLabsStreamingSTTConfig,
} from './ElevenLabsStreamingSTT.js';
export {
  OpenAIRealtimeTranscriptionSTT,
  type OpenAIRealtimeTranscriptionSTTConfig,
  type OpenAIRealtimeTranscriptionRollover,
  type OpenAIRealtimeRolloverRequest,
  type OpenAIRealtimeTurnDetection,
} from './OpenAIRealtimeTranscriptionSTT.js';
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
} from './MoonshineBrowserSTT.js';
export {
  ElevenLabsStreamingTTS,
  type ElevenLabsStreamingTTSConfig,
} from './ElevenLabsStreamingTTS.js';
export {
  DeepgramAuraStreamingTTS,
  type DeepgramAuraStreamingTTSConfig,
} from './DeepgramAuraStreamingTTS.js';
export { AgentSessionVoiceAdapter } from './AgentSessionVoiceAdapter.js';
export {
  OpenAIBatchTTS,
  OPENAI_BATCH_TTS_NO_MODEL_MESSAGE,
  type OpenAIBatchTTSConfig,
} from './OpenAIBatchTTS.js';
export { ElevenLabsBatchTTS, type ElevenLabsBatchTTSConfig } from './ElevenLabsBatchTTS.js';
export {
  GeminiBatchTTS,
  GeminiTtsError,
  geminiStyle,
  geminiTranscript,
  type GeminiBatchTTSConfig,
} from './GeminiBatchTTS.js';
export {
  DeepgramAuraBatchTTS,
  type DeepgramAuraBatchTTSConfig,
  chunkForAura,
} from './DeepgramAuraBatchTTS.js';
export {
  CartesiaBatchTTS,
  CARTESIA_VERSION,
  type CartesiaBatchTTSConfig,
} from './CartesiaBatchTTS.js';
export {
  CartesiaStreamingTTS,
  type CartesiaStreamingTTSConfig,
} from './CartesiaStreamingTTS.js';
export {
  HumeBatchTTS,
  type HumeBatchTTSConfig,
  type HumeVoiceRef,
} from './HumeBatchTTS.js';
export {
  HumeStreamingTTS,
  type HumeStreamingTTSConfig,
} from './HumeStreamingTTS.js';
export { BatchTTSFallback } from './BatchTTSFallback.js';
// Batch (one-shot) STT providers.
export {
  BatchSTTFallback,
  EmptyTranscriptError,
} from './BatchSTTFallback.js';
export {
  DeepgramPreRecordedBatchSTT,
  type DeepgramPreRecordedBatchSTTConfig,
} from './DeepgramPreRecordedBatchSTT.js';
export {
  OpenAIWhisperBatchSTT,
  type OpenAIWhisperBatchSTTConfig,
} from './OpenAIWhisperBatchSTT.js';
export {
  OpenAIRealtimeTTS,
  type OpenAIRealtimeTTSConfig,
  type OpenAIRealtimeReplyTranscript,
  type OpenAIRealtimeReplyUsage,
} from './OpenAIRealtimeTTS.js';
export {
  OpenAIRealtimeBatchTTS,
  OPENAI_REALTIME_VOICES,
  OPENAI_REALTIME_SAMPLE_RATE_HZ,
  openAIRealtimeVoiceFor,
  wavFromPcm16Mono,
  type OpenAIRealtimeBatchTTSConfig,
  type OpenAIRealtimeVoice,
} from './OpenAIRealtimeBatchTTS.js';
export {
  StreamingSTTChain,
  type StreamingSTTChainOptions,
  type ProviderSelectedEvent,
  type ProviderFailedEvent,
  type ProviderFailoverEvent,
} from './StreamingSTTChain.js';
export {
  StreamingTTSChain,
  type StreamingTTSChainOptions,
  type TTSProviderSelectedEvent,
  type TTSProviderFailedEvent,
  type TTSProviderFailoverEvent,
} from './StreamingTTSChain.js';
export {
  classifySpeechAccountRefusal,
  fetchWithSpeechKeyFailover,
  parseSpeechKeys,
  type SpeechAccountProvider,
  type SpeechBatchFailureDetails,
  type SpeechKeyFailoverEvent,
} from './speechKeyPool.js';
