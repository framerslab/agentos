/**
 * @module @framers/agentos/io/voice/node
 *
 * A voice session on the machine's own microphone and speaker, for command-line programs. Pass
 * `{ kind: 'device' }` as `createVoiceSession`'s transport, or build a {@link NodeAudioDeviceTransport} on a
 * {@link NodeAudioBackend} of your own. The default backend's packages, `@picovoice/pvrecorder-node` and
 * `@picovoice/pvspeaker-node`, are optional peers, loaded only when the default backend is asked for.
 *
 * @example
 * ```typescript
 * import { createVoiceSession } from '@framers/agentos/io/voice';
 *
 * const session = await createVoiceSession({ agent, transport: { kind: 'device' }, turnHandling: { turnDetection: 'manual' } });
 * session.startUserTurn();
 * // ... the user speaks ...
 * session.commitUserTurn();
 * ```
 */
export {
  createPvAudioBackend,
  loadNodeAudioBackend,
  NODE_AUDIO_BACKEND_PACKAGES,
  type NodeAudioBackend,
  type PvAudioClasses,
  type PvRecorderLike,
  type PvSpeakerLike,
} from './backends.js';
export { NodeAudioDeviceTransport, type NodeAudioDeviceTransportOptions } from './NodeAudioDeviceTransport.js';
export { pushToTalk, type PushToTalkInput, type PushToTalkOptions, type PushToTalkSession } from './pushToTalk.js';
export { connectLiveKitDevice, type ConnectLiveKitDeviceOptions, type LiveKitDevice, type LiveKitDeviceRoomLike } from './connectLiveKitDevice.js';
