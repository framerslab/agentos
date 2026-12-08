import type { ILogger } from '../../core/logging/ILogger.js';
import type { ExtensionManager } from '../../extensions/ExtensionManager.js';
import type { TelephonyStreamTransportConfig } from '../channels/telephony/TelephonyStreamTransport.js';
import type { CallManager } from '../channels/telephony/CallManager.js';
import type { CallCapabilityRegistry } from '../channels/telephony/capabilities.js';
import type { CallId } from '../channels/telephony/types.js';
import type { LiveKitRoomLike } from '../hearing/LiveKitRoomAudioSource.js';
import type { ModuleImporter } from '../voice-pipeline/providerLoader.js';
import type { NodeAudioBackend } from './node/backends.js';
import type { WakeWordProvider } from '../speech/types.js';
import type { WebRTCStreamTransportConfig, RTCPeerConnectionLike } from '../voice-pipeline/WebRTCStreamTransport.js';
import type { WebSocketLike, WebSocketStreamTransportConfig } from '../voice-pipeline/WebSocketStreamTransport.js';
import type { CapturedTurn, IStreamTransport, IVoicePipelineAgentSession, TurnCapture, VoicePipelineSession } from '../voice-pipeline/types.js';

/** A connected media path. The session owns its transport until it closes. */
export type VoiceTransportConfig =
  | { kind: 'livekit'; room: LiveKitRoomLike; participant?: string; closeOnDisconnect?: boolean;
      playout?: 'native' | 'participant'; textInput?: boolean; transcriptionOutput?: boolean }
  | { kind: 'websocket'; socket: WebSocketLike; config?: Partial<WebSocketStreamTransportConfig> }
  | { kind: 'telephony'; socket: WebSocketLike; carrier: 'twilio' | 'telnyx' | 'plivo';
      authorizeStart: NonNullable<TelephonyStreamTransportConfig['authorizeStart']> }
  | { kind: 'webrtc'; peerConnection: RTCPeerConnectionLike; config?: WebRTCStreamTransportConfig }
  | { kind: 'transport'; transport: IStreamTransport }
  /**
   * The machine's own microphone and speaker, in Node (`@framers/agentos/io/voice/node`): the default backend, PvRecorder
   * with PvSpeaker (optional peers, loaded only for this kind), or a `NodeAudioBackend` of the program's own.
   */
  | { kind: 'device'; backend?: 'pvrecorder' | NodeAudioBackend; leadMs?: number;
      /**
       * A wake word: the session hears nothing until it is detected, which opens a user turn (`startUserTurn()`); once
       * the agent's reply has ended on its own, it waits for the word again. A turn opened by hand (`startUserTurn()`,
       * a push-to-talk key) is heard without the word, and the word is needed again once the reply to it has ended.
       */
      wake?: WakeWordProvider };

/** How speech becomes a turn and how it can interrupt playback. */
export interface VoiceTurnHandling {
  /** Defaults to classical heuristic detection. */
  turnDetection?: 'heuristic' | 'acoustic' | 'stt' | 'manual' | 'semantic';
  /** Silence timing for the classical detectors. */
  endpointing?: { minSilenceMs?: number; maxSilenceMs?: number };
  /** Supplies the model call for the optional semantic endpoint pack. */
  classifyEndpoint?(prompt: string): Promise<string>;
  /** Defaults to a soft fade. */
  interruption?: { mode?: 'soft-fade' | 'hard-cut' | 'off'; minSpeechMs?: number };
}

/** Configuration for an unscoped voice session. */
export interface VoiceSessionConfig {
  /** Streams the response to each accepted turn. */
  agent: IVoicePipelineAgentSession;
  /** A connected room, socket, peer, or host transport. */
  transport: VoiceTransportConfig;
  /** Ordered recognition IDs, optionally followed by :model. Local choices run last. */
  stt?: readonly string[];
  /** Ordered synthesis IDs, optionally followed by :model. Local choices run last. */
  tts?: readonly string[];
  /** Synthesis voice ID. */
  voice?: string;
  /** BCP-47 language tag. */
  language?: string;
  /** Turn detection and interruption controls. */
  turnHandling?: VoiceTurnHandling;
  /** Registry for optional providers and detector packs. */
  extensionManager?: ExtensionManager;
  /** Receives content-free fallback diagnostics. */
  logger?: ILogger;
  /** Optional module resolver for selected speech providers and native media peers. */
  importer?: ModuleImporter;
  /**
   * The phone call this session carries, in the host's `CallManager`. While the session is open it is the call's media
   * path (`attachCallMedia`): a call capability speaks through it and hears the caller's keys from its transport.
   * `media` names the kind of path: `livekit` for a `livekit` transport and `carrier-stream` for a `telephony` one by
   * default; a session on another transport is attached only when it is named.
   */
  call?: { manager: CallManager; callId: CallId; media?: 'livekit' | 'carrier-stream' };
  /**
   * Phone capability packs for `capability()`, loaded through `extensionManager` on the first `capability()` call and
   * never while the session opens: package names, or capability names (`call-hold`), each read as its curated package
   * (`@framers/agentos-ext-call-hold`).
   */
  capabilities?: readonly string[];
}

/** A running typed pipeline session with host controls. */
export interface VoiceSession extends VoicePipelineSession {
  /** Speaks a standalone prompt and waits for playout or interruption. */
  say(text: string, options?: { allowInterruptions?: boolean }): Promise<void>;
  /** Cuts current playback and cancels the active response, one still being prepared included. */
  interrupt(): Promise<void>;
  /** Submits the recognition results accumulated for the current turn. */
  commitUserTurn(): void;
  /** Discards the recognition results accumulated for the current turn. */
  clearUserTurn(): void;
  /** Starts or stops admitting inbound audio to recognition. */
  setAudioEnabled(enabled: boolean): void;
  /**
   * Opens a user turn, as a push-to-talk key does: a reply that is speaking or still being prepared is interrupted, what
   * was heard toward the turn so far is discarded, and inbound audio is admitted, on a device transport with a wake word
   * without the word. `commitUserTurn()` submits the turn and `clearUserTurn()` discards it.
   */
  startUserTurn(): void;
  /**
   * Takes the session's completed user turns for one owner, as an IVR gather does: until `release()`, each turn and each
   * typed text goes to `onTurn` and never to the agent or the conversation. A reply the agent is preparing or speaking
   * is cut as the capture begins; a prompt from `say()` is not. `release()` gives the turns back and drops what was heard
   * toward a turn not yet complete. Throws on a closed session and while another owner holds the turns.
   */
  captureTurns(onTurn: (turn: CapturedTurn) => void): TurnCapture;
  /**
   * The phone capability `name` (`call-transfer`, `call-hold`, ...) for the session's call (`call`), created on its first
   * use and kept for the call (`CallManager.useCapability`). The first call loads the packs `capabilities` names; every
   * call registers the call capabilities the extension manager holds active.
   *
   * @throws {CallCapabilityUnavailableError} With `reason: 'not-installed'` when no installed pack offers it (naming the
   *   listed package for it that did not load), `unsupported-provider` or `unsupported-transport` when its pack does not
   *   work with the call, and `unsupported-transport` on a session that carries no call.
   * @throws {Error} When the session is closed or the call is not live.
   */
  capability<K extends keyof CallCapabilityRegistry & string>(name: K): Promise<CallCapabilityRegistry[K]>;
  capability(name: string): Promise<unknown>;
}
