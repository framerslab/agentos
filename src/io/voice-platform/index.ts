/** @module io/voice-platform
 * Node entry for scoped voice sessions, call lifecycle, and persistence.
 */

export {
  VoiceSessionFactory,
  ManagedVoiceSession,
  type StartVoiceSession,
  type VoiceSessionFactoryOptions,
  type VoiceSessionFunding,
} from './VoiceSessionFactory.js';
export {
  CallCredentials,
  type CallCredentialsOptions,
  type CallProofInput,
  type CallProofOperation,
} from './CallCredentials.js';
export {
  CallTransportBinding,
  type CallAttachment,
  type CallBindingPipeline,
  type CallTransportBindingOptions,
} from './CallTransportBinding.js';
export {
  CALL_WEBSOCKET_PROTOCOL,
  WebSocketCallServer,
  type WebSocketCallServerOptions,
} from './WebSocketCallServer.js';
export {
  VoiceCallManager,
  type CallActionContext,
  type PrepareVoiceCall,
  type VoiceCallHooks,
  type VoiceCallManagerOptions,
} from './VoiceCallManager.js';
export { CallMinuteMeter, type CallQuantityReport } from './CallMinuteMeter.js';
export {
  SlotLimiter,
  type SlotAdmission,
  type SlotCapacity,
  type SlotInitialization,
  type SlotLeaseHandle,
  type SlotLimiterOptions,
  type SlotReleaseEvidence,
  type SlotRequest,
} from './SlotLimiter.js';
export { ScopedVoiceMemory, type VoiceMemoryStore } from './ScopedVoiceMemory.js';
export {
  ReasoningProviderResolver,
  sealVoiceCredential,
  sealedVoiceCredentials,
  type ReasoningEndpointRegistry,
  type ReasoningResolverOptions,
  type RegisteredReasoningEndpoint,
  type SealedVoiceCredential,
} from './ReasoningProviderResolver.js';
export {
  captureVoiceScope,
  type VoiceCredentialRequest,
  type VoiceCredentialResolver,
  type VoiceScopeContext,
  type VoiceScopeIdentity,
} from './VoiceScopeContext.js';
export {
  VoiceToolRegistry,
  type VoiceNetworkDependencies,
  type VoiceStopEvidence,
  type VoiceToolRegistration,
} from './reasoning/tools.js';
export { InMemoryVoiceStore } from './stores/memory.js';
export { SqlVoiceStore, VOICE_PLATFORM_TABLES, voicePlatformDdl, type SqlVoiceStoreOptions } from './stores/sql.js';
export {
  VoiceStoreConflict,
  type CallAction,
  type CallFenceEvidence,
  type CallTranscriptDrain,
  type CredentialBinding,
  type StoredVoiceCall,
  type VoiceControlResult,
  type VoiceCredential,
  type VoiceIdempotency,
  type VoiceRow,
  type VoiceSlotLease,
  type VoiceStore,
  type VoiceTable,
  type VoiceTableValues,
  type VoiceTransaction,
} from './stores/types.js';
