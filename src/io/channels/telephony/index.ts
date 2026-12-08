/**
 * Barrel exports for the AgentOS voice call system.
 *
 * @module @framers/agentos/io/channels/telephony
 */

export * from './types.js';
export type {
  IVoiceCallProvider,
  InitiateCallInput,
  InitiateCallResult,
  HangupCallInput,
  CallAnsweredInput,
  AnswerCallInput,
  RejectCallInput,
  PlayTtsInput,
  StartListeningInput,
  StopListeningInput,
} from './IVoiceCallProvider.js';
export { CallManager } from './CallManager.js';

// ── Call control and the capability seam for phone packs ─────────────────────
export { isCallControl } from './ICallControl.js';
export type { CallControlCapability, CallRecordingArtifact, CallRecordingHandle, ICallControl } from './ICallControl.js';
export { CallCapabilityUnavailableError } from './capabilities.js';
export type {
  CallAudioFrame,
  CallCapabilityContext,
  CallCapabilityPayload,
  CallCapabilityRegistry,
  CallMediaPath,
  CallOutputAudioEvent,
  CallTransportKind,
} from './capabilities.js';
export type {
  CallManagerEventType,
  CallManagerEvent,
  CallManagerEventHandler,
  WebhookProcessResult,
  DurableWebhookResult,
} from './CallManager.js';

// ── Inbound admission ─────────────────────────────────────────────────────────
export { evaluateInboundPolicy, admitSipParticipant, normalizePhoneNumber } from './inbound.js';
export type { InboundPolicyDecision } from './inbound.js';
export { InMemoryPairingStore, SqlPairingStore, pairingStoreDdl } from './PairingStore.js';
export {
  convertPcmToMulaw8k,
  convertMulawToPcm16,
  escapeXml,
  validateE164,
} from './telephony-audio.js';

// ── Media stream parsers ──────────────────────────────────────────────────────
export type { MediaStreamParser, MediaStreamIncoming } from './MediaStreamParser.js';
export { TwilioMediaStreamParser } from './parsers/TwilioMediaStreamParser.js';
export { TelnyxMediaStreamParser } from './parsers/TelnyxMediaStreamParser.js';
export { PlivoMediaStreamParser } from './parsers/PlivoMediaStreamParser.js';

// ── Telephony stream transport ────────────────────────────────────────────────
export { TelephonyStreamTransport } from './TelephonyStreamTransport.js';
export type { TelephonyStreamTransportConfig } from './TelephonyStreamTransport.js';

// ── Voice call providers ──────────────────────────────────────────────────────
export { TwilioVoiceProvider } from './providers/twilio.js';
export { TelnyxVoiceProvider } from './providers/telnyx.js';
export { PlivoVoiceProvider } from './providers/plivo.js';

// ── TwiML / XML helpers ───────────────────────────────────────────────────────
export {
  twilioConversationTwiml,
  twilioNotifyTwiml,
  twilioRejectTwiml,
  twilioGatherTwiml,
  twilioDialTwiml,
  twilioRecordTwiml,
  twilioPlayTwiml,
  telnyxStreamXml,
  plivoStreamXml,
  plivoNotifyXml,
  plivoRejectXml,
  plivoGetInputXml,
  plivoDialXml,
  plivoRecordXml,
} from './twiml.js';
export type {
  TwilioConversationOptions,
  CarrierGatherInput,
  TwilioGatherOptions,
  CarrierDialOptions,
  TwilioRecordOptions,
  TwilioPlayOptions,
  PlivoGetInputOptions,
  PlivoRecordOptions,
} from './twiml.js';

// ── WAVE files, for phone capability packs that keep or play a call's audio ──
// The reader and the writer read and write through DataView alone, so this entry stays free of any audio decoder.
export { readWavPcm, writeWavPcm, type WavPcm } from '../../hearing/pieces/wav.js';
