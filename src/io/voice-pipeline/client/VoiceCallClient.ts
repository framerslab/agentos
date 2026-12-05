/**
 * @module voice-pipeline/client/VoiceCallClient
 *
 * The client half of `agentos.voice.v1`, the call protocol `WebSocketCallServer` speaks: it opens the media socket
 * with the protocol and no credential in the URL, sends the authentication frame, waits for the server's `ready`,
 * then sends the user's audio as sequenced PCM16 frames and plays the agent's chunks, answering each with a `playback`
 * receipt only once it has played, and each `clear` with a `cleared` receipt once the cleared generation's samples
 * are dropped. A chunk whose generation is cleared is never played and never acknowledged.
 *
 * The audio itself goes through a {@link VoiceCallAudio}: `WebAudioCallAudio` on a page, or a host's own (a test's
 * fake, a Node device). The socket is the platform's `WebSocket` unless the options pass a factory, so the client
 * imports nothing at run time but the library's own modules.
 *
 * @example
 * ```typescript
 * import { VoiceCallClient, WebAudioCallAudio } from '@framers/agentos/io/voice-pipeline/browser';
 *
 * // In the click handler of the page's call button, so the context may start.
 * const context = new AudioContext();
 * await context.resume();
 * const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
 * // The host's API answers the media connection: its URL, call id, token and transport epoch.
 * const connection = await (await fetch('/api/calls/connect', { method: 'POST' })).json();
 * const client = new VoiceCallClient({
 *   url: connection.url,
 *   callId: connection.callId,
 *   credential: { token: connection.token, transportEpoch: connection.transportEpoch },
 *   audio: new WebAudioCallAudio({ context, stream, captureModuleUrl: '/voice/capture-worklet.js' }),
 * });
 * client.on('close', ({ code }) => console.log('call ended', code));
 * await client.connect();
 * ```
 */
import { isClientTextInputMessage } from '../clientTextInput.js';
import type { ServerTextMessage, VoiceGeneration } from '../types.js';
import { isClearedReceipt, isPlaybackReceipt, type ClearedReceiptMessage, type PlaybackReceiptMessage } from './receipts.js';

/** The WebSocket subprotocol of the call protocol; the server refuses a connection that offers any other. */
export const VOICE_CALL_CLIENT_PROTOCOL = 'agentos.voice.v1';

/** One chunk of the agent's audio for a {@link VoiceCallAudio} to play. */
export interface VoiceCallAudioChunk {
  /** The chunk's generation as one string; a clear names the chunks it drops by it. */
  key: string;
  /** Mono PCM16 samples. */
  pcm: Int16Array;
  /** The rate of `pcm`, in Hz. */
  sampleRate: number;
}

/** A call client's microphone and speaker. */
export interface VoiceCallAudio {
  /** Starts the microphone: mono PCM16 at `sampleRate`, in blocks of any length, handed to `onFrame`. */
  startCapture(sampleRate: number, onFrame: (pcm: Int16Array) => void): Promise<void>;
  /** Stops the microphone; nothing captured after it is handed on. */
  stopCapture(): void;
  /**
   * Plays the chunk after those already queued; resolves `true` once every sample of it has played, `false` when a
   * clear of its key dropped it first.
   */
  play(chunk: VoiceCallAudioChunk): Promise<boolean>;
  /** Drops every queued or playing sample of the chunks of `key`; each of their plays resolves `false`. */
  clear(key: string): void | Promise<void>;
  /** Stops the microphone and drops every queued sample; called once the call's socket has closed. */
  close?(): void;
}

/** The members of a WebSocket the client uses: the browser's `WebSocket`, Node's global one, or the `ws` package's. */
export interface CallSocketLike {
  binaryType: string;
  readonly readyState: number;
  readonly bufferedAmount?: number;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  /** Each listener gets the platform's event: `data` on a message, `code` and `reason` on a close. */
  addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (event: never) => void): void;
}

/** The media credential the host's API issued for this connection. */
export interface VoiceCallCredential {
  /** The one-use media token; sent in the authentication frame, never in the URL. */
  token: string;
  /** The transport epoch the token was issued for. */
  transportEpoch: number;
}

/** Options of {@link VoiceCallClient}. */
export interface VoiceCallClientOptions {
  /** The media URL the host's API answered: `wss://<host><pathPrefix>/<call id>/media`, with no query. */
  url: string;
  /** The call's id, as the host's API answered it. */
  callId: string;
  /** The media credential for this connection. */
  credential: VoiceCallCredential;
  /** The microphone and speaker. */
  audio: VoiceCallAudio;
  /**
   * Opens the socket. Unset, the platform's `WebSocket` with the call protocol as its only subprotocol. A Node host
   * passes the `ws` package's with the `origin` option set to an origin the host allows for the call
   * (`new WebSocket(url, protocol, { origin })`): `WebSocketCallServer` refuses an upgrade with no `Origin` header,
   * and `ws` sends none by default.
   */
  socket?: (url: string, protocol: string) => CallSocketLike;
  /**
   * How long `connect()` waits for the server's `ready`, in milliseconds.
   * @defaultValue 10000
   */
  connectTimeoutMs?: number;
}

/** The server's `ready`: the call's generation and the audio format of the wire. */
export interface VoiceCallReady {
  generation: VoiceGeneration;
  /** The rate of the wire's audio both ways, in Hz. */
  sampleRate: number;
  /** The most PCM bytes one uploaded frame carries. */
  maxAudioBytes: number;
}

/** The events of a {@link VoiceCallClient}. */
export interface VoiceCallClientEventMap {
  /** The server is ready and the microphone has started. */
  open: VoiceCallReady;
  /** A chunk of the agent's audio has played and its `playback` receipt has been sent. */
  agent_audio: { generation: VoiceGeneration; sequence: number; samples: number };
  /** A `clear` has dropped its generation's samples and its `cleared` receipt has been sent. */
  cleared: { generation: VoiceGeneration };
  /** A text message of the server's that is not part of the media protocol: the session's own messages. */
  message: ServerTextMessage;
  /** The socket has closed. */
  close: { code: number; reason: string };
  /** The socket failed, or the server broke the protocol (the client then closes the socket). */
  error: { error: Error };
}

/** The client's state: before `connect()`, waiting for `ready`, open, or closed. */
export type VoiceCallClientState = 'idle' | 'connecting' | 'open' | 'closed';

/** The audio announcement of one chunk, waiting for its PCM. */
interface AudioAnnouncement {
  generation: VoiceGeneration;
  sequence: number;
  samples: number;
  sampleRate: number;
}

/** WebSocket's `OPEN` ready state. */
const SOCKET_OPEN = 1;
/** Bytes the socket may hold unsent before a captured frame is dropped: live audio that waits is no use to the call. */
const MAX_BUFFERED_BYTES = 262_144;
/** The cleared generations remembered, so a chunk announced before its clear is still dropped when its PCM lands. */
const CLEARED_REMEMBERED = 16;
/** The longest a `stop()` waits for the server to close the socket before it closes it itself. */
const STOP_GRACE_MS = 3000;

/** Whether a value is a whole number from `min` to `Number.MAX_SAFE_INTEGER`. */
function isWhole(value: unknown, min: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min;
}

/** Whether a value is a generation as the server announces it: three fences, each a whole number from 0. */
function isAnnouncedGeneration(value: unknown): value is VoiceGeneration {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const g = value as Record<string, unknown>;
  return isWhole(g.workerGeneration, 0) && isWhole(g.inferenceGeneration, 0) && isWhole(g.transportEpoch, 0);
}

/** A generation as one string: the key a {@link VoiceCallAudio} is handed with each chunk and each clear. */
export function voiceGenerationKey(generation: VoiceGeneration): string {
  return `${generation.workerGeneration}:${generation.inferenceGeneration}:${generation.transportEpoch}`;
}

/** A message's bytes, whatever the socket handed over for a binary message. */
function binaryBytes(data: unknown): Uint8Array | undefined {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return undefined;
}

/** The client half of `agentos.voice.v1`, with acknowledged playback. */
export class VoiceCallClient {
  private socket: CallSocketLike | undefined;
  private currentState: VoiceCallClientState = 'idle';
  private ready: VoiceCallReady | undefined;
  private current: VoiceGeneration | undefined;
  private announced: AudioAnnouncement | undefined;
  private readonly cleared: string[] = [];
  private muted = false;
  private sequence = 0;
  private closeEvent: { code: number; reason: string } | undefined;
  private readonly closeWaiters = new Set<(event: { code: number; reason: string }) => void>();
  /** Each event's listeners, kept as functions of no particular payload; `on()` and `emit()` pair them by event. */
  private readonly listeners = new Map<keyof VoiceCallClientEventMap, Set<(payload: never) => void>>();

  /** @throws {RangeError} When the call id, the token or the transport epoch is malformed. */
  constructor(private readonly options: VoiceCallClientOptions) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(options.callId)) throw new RangeError('VoiceCallClient: invalid call id');
    if (typeof options.credential.token !== 'string' || options.credential.token.length < 1 || options.credential.token.length > 8192) {
      throw new RangeError('VoiceCallClient: invalid media token');
    }
    if (!isWhole(options.credential.transportEpoch, 1) || options.credential.transportEpoch > 0xffffffff) {
      throw new RangeError('VoiceCallClient: invalid transport epoch');
    }
  }

  /** Where the client is: before `connect()`, waiting for `ready`, open, or closed. */
  get state(): VoiceCallClientState { return this.currentState; }

  /** The call's generation as the server last announced it; `undefined` before `ready`. */
  get generation(): VoiceGeneration | undefined { return this.current ? { ...this.current } : undefined; }

  /** Whether the microphone's audio is held back. */
  get isMuted(): boolean { return this.muted; }

  /** Adds a listener; answers the function that removes it. */
  on<K extends keyof VoiceCallClientEventMap>(event: K, listener: (payload: VoiceCallClientEventMap[K]) => void): () => void {
    let set = this.listeners.get(event);
    if (!set) { set = new Set(); this.listeners.set(event, set); }
    const entry = listener as (payload: never) => void;
    set.add(entry);
    return () => { set.delete(entry); };
  }

  /**
   * Opens the socket, authenticates, waits for the server's `ready` and starts the microphone. Rejects when the socket
   * closes or fails first, when `ready` is malformed, when the microphone cannot start (the socket is then closed), or
   * after `connectTimeoutMs`.
   */
  connect(): Promise<VoiceCallReady> {
    if (this.currentState !== 'idle') return Promise.reject(new Error('VoiceCallClient: connect() was already called'));
    this.currentState = 'connecting';
    const open = this.options.socket ?? ((url: string, protocol: string): CallSocketLike => {
      const Socket = (globalThis as { WebSocket?: new (url: string, protocol: string) => CallSocketLike }).WebSocket;
      if (!Socket) throw new Error('VoiceCallClient: no WebSocket on this platform; pass the socket option');
      return new Socket(url, protocol);
    });
    let socket: CallSocketLike;
    try {
      socket = open(this.options.url, VOICE_CALL_CLIENT_PROTOCOL);
    } catch (error) {
      this.currentState = 'closed';
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    this.socket = socket;
    socket.binaryType = 'arraybuffer';
    return new Promise<VoiceCallReady>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => fail(new Error('VoiceCallClient: the server did not answer ready in time')), this.options.connectTimeoutMs ?? 10_000);
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true; clearTimeout(timer);
        this.currentState = 'closed';
        this.shut(4000, 'connect failed');
        reject(error);
      };
      const succeed = (ready: VoiceCallReady): void => {
        if (settled) return;
        settled = true; clearTimeout(timer);
        resolve(ready);
      };
      socket.addEventListener('open', () => {
        const { token, transportEpoch } = this.options.credential;
        this.write(JSON.stringify({ type: 'authenticate', callId: this.options.callId, token, transportEpoch }));
      });
      socket.addEventListener('error', () => {
        this.emit('error', { error: new Error('VoiceCallClient: the call socket failed') });
        fail(new Error('VoiceCallClient: the call socket failed before ready'));
      });
      socket.addEventListener('close', (event: { code?: number; reason?: string }) => {
        this.closed({ code: typeof event?.code === 'number' ? event.code : 1006, reason: typeof event?.reason === 'string' ? event.reason : '' });
        fail(new Error('VoiceCallClient: the call socket closed before ready'));
      });
      socket.addEventListener('message', (event: { data?: unknown }) => {
        if (!this.ready) {
          if (this.currentState !== 'connecting') return;
          const ready = this.readReady(event.data);
          if (!ready) { fail(new Error('VoiceCallClient: the server answered no valid ready')); return; }
          this.ready = ready; this.current = { ...ready.generation };
          // The call is open once the server is ready: what it sends while the microphone starts (generation notices,
          // the agent's first audio, the session's messages) is taken as it comes.
          this.currentState = 'open';
          let starting: Promise<void>;
          // An audio that throws before it returns its promise fails the connection as one that rejects does.
          try { starting = this.options.audio.startCapture(ready.sampleRate, (pcm) => this.upload(pcm)); }
          catch (error) { fail(error instanceof Error ? error : new Error(String(error))); return; }
          starting.then(() => {
            if (settled || this.currentState !== 'open') return;
            this.emit('open', ready);
            succeed(ready);
          }, (error: unknown) => fail(error instanceof Error ? error : new Error(String(error))));
          return;
        }
        if (this.currentState === 'open') this.receive(event.data);
      });
    });
  }

  /** Holds the microphone's audio back and tells the call; captured audio is dropped, not queued, until `unmute()`. */
  mute(): void {
    if (this.muted) return;
    this.muted = true;
    this.control('mute');
  }

  /** Sends the microphone's audio again and tells the call. */
  unmute(): void {
    if (!this.muted) return;
    this.muted = false;
    this.control('unmute');
  }

  /**
   * Sends what the user typed; the call takes it as a user turn.
   * @throws {RangeError} When the text is empty, whitespace alone or longer than the call accepts.
   * @throws {Error} When the client is not open.
   */
  sendText(text: string): void {
    const message = { type: 'text_input' as const, text };
    if (!isClientTextInputMessage(message)) throw new RangeError('VoiceCallClient: text the call does not accept');
    if (this.currentState !== 'open') throw new Error('VoiceCallClient: the call is not open');
    this.write(JSON.stringify(message));
  }

  /**
   * Ends the call: stops the microphone, sends the `stop` control and waits for the server to close the socket, at
   * most three seconds before closing it itself. Resolves with the socket's close, or after those three seconds with
   * `{ code: 1000, reason: 'client stop' }`; at once when no socket was opened.
   */
  async stop(): Promise<{ code: number; reason: string }> {
    if (this.closeEvent) return this.closeEvent;
    this.options.audio.stopCapture();
    // No socket to close: stop() before connect(), or a socket factory that threw.
    if (!this.socket) { this.closed({ code: 1000, reason: '' }); return this.closeEvent!; }
    const closed = new Promise<{ code: number; reason: string }>((resolve) => { this.closeWaiters.add(resolve); });
    // An open call is asked to end, and the server closes the socket; one still connecting is closed at once.
    if (this.currentState === 'open') this.control('stop'); else this.shut(1000, 'client stop');
    // A socket that has not closed within the grace is closed by the client, and the call counts as closed then.
    const grace = setTimeout(() => { this.shut(1000, 'client stop'); this.closed({ code: 1000, reason: 'client stop' }); }, STOP_GRACE_MS);
    try { return await closed; } finally { clearTimeout(grace); }
  }

  /** Reads the server's `ready`; `undefined` when the message is not one. */
  private readReady(data: unknown): VoiceCallReady | undefined {
    if (typeof data !== 'string') return undefined;
    let value: Record<string, unknown>;
    try { value = JSON.parse(data) as Record<string, unknown>; } catch { return undefined; }
    if (typeof value !== 'object' || value === null || value.type !== 'ready') return undefined;
    if (!isAnnouncedGeneration(value.generation) || value.encoding !== 'pcm16le' || value.channels !== 1) return undefined;
    if (!isWhole(value.sampleRate, 1) || !isWhole(value.maxAudioBytes, 2) || value.maxAudioBytes % 2 !== 0) return undefined;
    const g = value.generation;
    return { generation: { workerGeneration: g.workerGeneration, inferenceGeneration: g.inferenceGeneration, transportEpoch: g.transportEpoch }, sampleRate: value.sampleRate, maxAudioBytes: value.maxAudioBytes };
  }

  /** Takes one message from the open socket. */
  private receive(data: unknown): void {
    const bytes = binaryBytes(data);
    if (bytes) { this.receivePcm(bytes); return; }
    if (typeof data !== 'string') { this.violation('a message that is neither text nor binary'); return; }
    let value: Record<string, unknown>;
    try { value = JSON.parse(data) as Record<string, unknown>; } catch { this.violation('a text message that is not JSON'); return; }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) { this.violation('a text message that is not an object'); return; }
    switch (value.type) {
      case 'generation':
        if (!isAnnouncedGeneration(value.generation)) { this.violation('a malformed generation notice'); return; }
        this.current = { ...value.generation };
        return;
      case 'audio': {
        if (this.announced) { this.violation('an audio announcement before the last one had its audio'); return; }
        if (!isAnnouncedGeneration(value.generation) || !isWhole(value.sequence, 1) || !isWhole(value.samples, 1) || !isWhole(value.sampleRate, 1)
          || value.encoding !== 'pcm16le' || value.channels !== 1) { this.violation('a malformed audio announcement'); return; }
        this.announced = { generation: { ...value.generation }, sequence: value.sequence, samples: value.samples, sampleRate: value.sampleRate };
        return;
      }
      case 'clear':
        if (!isAnnouncedGeneration(value.generation) || !isWhole(value.clearId, 1)) { this.violation('a malformed clear'); return; }
        void this.clear(value.generation, value.clearId);
        return;
      default:
        this.emit('message', value as unknown as ServerTextMessage);
    }
  }

  /** Takes the PCM of the chunk announced last: plays it, or drops it when its generation is cleared. */
  private receivePcm(bytes: Uint8Array): void {
    const announced = this.announced;
    this.announced = undefined;
    if (!announced) { this.violation('audio with no announcement'); return; }
    if (bytes.byteLength !== announced.samples * 2) { this.violation('audio whose length is not its announcement\'s'); return; }
    const key = voiceGenerationKey(announced.generation);
    if (this.cleared.includes(key)) return;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const pcm = new Int16Array(announced.samples);
    for (let i = 0; i < pcm.length; i += 1) pcm[i] = view.getInt16(i * 2, true);
    this.options.audio.play({ key, pcm, sampleRate: announced.sampleRate }).then((played) => {
      if (!played || this.cleared.includes(key) || this.currentState !== 'open') return;
      const receipt: PlaybackReceiptMessage = { type: 'playback', generation: { ...announced.generation }, sequence: announced.sequence, playedSamples: announced.samples, sampleRate: announced.sampleRate };
      if (!isPlaybackReceipt(receipt)) return;
      this.write(JSON.stringify(receipt));
      this.emit('agent_audio', { generation: { ...announced.generation }, sequence: announced.sequence, samples: announced.samples });
    }, (error: unknown) => {
      this.emit('error', { error: error instanceof Error ? error : new Error(String(error)) });
    });
  }

  /** Drops every sample of `generation`, then answers the clear. */
  private async clear(generation: VoiceGeneration, clearId: number): Promise<void> {
    const key = voiceGenerationKey(generation);
    if (!this.cleared.includes(key)) {
      this.cleared.push(key);
      if (this.cleared.length > CLEARED_REMEMBERED) this.cleared.shift();
    }
    try {
      await this.options.audio.clear(key);
    } catch (error) {
      this.emit('error', { error: error instanceof Error ? error : new Error(String(error)) });
      return;
    }
    if (this.currentState !== 'open') return;
    const receipt: ClearedReceiptMessage = { type: 'cleared', generation: { ...generation }, clearId };
    if (!isClearedReceipt(receipt)) return;
    this.write(JSON.stringify(receipt));
    this.emit('cleared', { generation: { ...generation } });
  }

  /** Sends captured PCM16 as frames of the server's size, each with its header; dropped while muted or not open. */
  private upload(pcm: Int16Array): void {
    const ready = this.ready; const socket = this.socket;
    if (this.muted || this.currentState !== 'open' || !ready || !this.current || !socket) return;
    const perFrame = ready.maxAudioBytes / 2;
    for (let offset = 0; offset < pcm.length; offset += perFrame) {
      const samples = pcm.subarray(offset, Math.min(pcm.length, offset + perFrame));
      const sequence = ++this.sequence;
      // A frame the socket cannot take now is dropped; its sequence is spent, so the server counts the gap.
      if ((socket.bufferedAmount ?? 0) > MAX_BUFFERED_BYTES) continue;
      const frame = new Uint8Array(12 + samples.length * 2);
      const view = new DataView(frame.buffer);
      view.setUint32(0, this.current.workerGeneration, true);
      view.setUint32(4, this.options.credential.transportEpoch, true);
      view.setUint32(8, sequence, true);
      for (let i = 0; i < samples.length; i += 1) view.setInt16(12 + i * 2, samples[i] ?? 0, true);
      this.write(frame);
    }
  }

  /** Sends a `control` message while the client is open. */
  private control(action: 'mute' | 'unmute' | 'stop'): void {
    if (this.currentState !== 'open') return;
    this.write(JSON.stringify({ type: 'control', action: { type: action } }));
  }

  /** Writes to the socket while it is open. */
  private write(data: string | Uint8Array): void {
    const socket = this.socket;
    if (!socket || socket.readyState !== SOCKET_OPEN) return;
    try { socket.send(data); } catch (error) { this.emit('error', { error: error instanceof Error ? error : new Error(String(error)) }); }
  }

  /** The server broke the protocol: reported, and the socket closed. */
  private violation(what: string): void {
    this.emit('error', { error: new Error(`VoiceCallClient: the server sent ${what}`) });
    this.shut(4000, 'protocol error');
  }

  /** Closes the socket. */
  private shut(code: number, reason: string): void {
    this.options.audio.stopCapture();
    try { this.socket?.close(code, reason); } catch { /* A socket already closing has nothing to close. */ }
  }

  /** The socket has closed: the audio stopped, the listeners told once. */
  private closed(event: { code: number; reason: string }): void {
    if (this.closeEvent) return;
    this.closeEvent = event;
    this.currentState = 'closed';
    this.announced = undefined;
    this.options.audio.stopCapture();
    this.options.audio.close?.();
    this.emit('close', event);
    for (const waiter of this.closeWaiters) waiter(event);
    this.closeWaiters.clear();
  }

  /** Calls the listeners of an event; one that throws does not stop the others. */
  private emit<K extends keyof VoiceCallClientEventMap>(event: K, payload: VoiceCallClientEventMap[K]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const listener of [...set]) {
      try { (listener as (value: VoiceCallClientEventMap[K]) => void)(payload); } catch { /* A listener's failure is its own. */ }
    }
  }
}
