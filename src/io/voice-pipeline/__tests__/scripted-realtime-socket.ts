/**
 * A scripted stand-in for the socket of OpenAI's Realtime API, handed to a provider through `socketFactory`, for the
 * tests of the one-shot Realtime providers. It answers as the API does: `session.created` once the session listens,
 * `session.updated` for a `session.update`, and for a `response.create` the reply its script holds
 * (`response.created`, the audio frames, the transcript, `response.done`).
 *
 * It opens no network socket and calls no vendor.
 */
import { EventEmitter } from 'node:events';
import type { StreamingSocketFactory } from '../providers/streamingSocket.js';

/** A frame on the socket, either way. */
export type RealtimeFrame = Record<string, any>;

/** What the scripted server answers a `response.create` with. */
export interface ScriptedReply {
  /** The reply's audio, one `response.output_audio.delta` a frame, in this order. */
  frames?: Buffer[];
  /** The model's transcript of its audio. Left out, the reply carries none. */
  transcript?: string;
  /** The status of the reply's `response.done`. @default 'completed' */
  status?: string;
  /** The `status_details` of the reply's `response.done`. */
  statusDetails?: RealtimeFrame | null;
  /** The `usage` of the reply's `response.done`. */
  usage?: RealtimeFrame;
  /** Answer `response.created` and nothing after it. */
  silent?: boolean;
  /** Close the socket in the middle of the reply: after its audio and its transcript, with no `response.done`. */
  lost?: boolean;
}

/** `WebSocket.OPEN`. */
const OPEN = 1;
/** `WebSocket.CLOSED`. */
const CLOSED = 3;

export class ScriptedRealtimeSocket extends EventEmitter {
  /** `WebSocket.OPEN` until the session closes the socket. */
  readyState = OPEN;
  /** Every frame the session sent, in order. */
  readonly sent: RealtimeFrame[] = [];
  /** How many times the session closed the socket. */
  closes = 0;
  private greeted = false;

  constructor(
    readonly url: string,
    private readonly reply: ScriptedReply
  ) {
    super();
    // The session attaches its listeners after the factory returns, so the greeting waits for the one that reads it.
    this.on('newListener', (event: string | symbol) => {
      if (event !== 'message' || this.greeted) return;
      this.greeted = true;
      queueMicrotask(() => this.deliver({ type: 'session.created', session: {} }));
    });
  }

  send(data: string): void {
    const frame = JSON.parse(data) as RealtimeFrame;
    this.sent.push(frame);
    queueMicrotask(() => this.answer(frame));
  }

  close(): void {
    this.closes += 1;
    if (this.readyState !== OPEN) return;
    this.readyState = CLOSED;
    queueMicrotask(() => this.emit('close', 1000));
  }

  terminate(): void {
    this.close();
  }

  /** The frames the session sent of one type. */
  sentOf(type: string): RealtimeFrame[] {
    return this.sent.filter((frame) => frame.type === type);
  }

  private deliver(frame: RealtimeFrame): void {
    if (this.readyState === OPEN) this.emit('message', JSON.stringify(frame));
  }

  private answer(frame: RealtimeFrame): void {
    if (frame.type === 'session.update') {
      this.deliver({ type: 'session.updated', session: frame.session });
      return;
    }
    if (frame.type !== 'response.create') return;
    const id = 'resp_1';
    const metadata = frame.response?.metadata ?? null;
    this.deliver({ type: 'response.created', response: { id, status: 'in_progress', metadata } });
    if (this.reply.silent) return;
    for (const pcm of this.reply.frames ?? []) {
      this.deliver({ type: 'response.output_audio.delta', response_id: id, delta: pcm.toString('base64') });
    }
    if (this.reply.transcript !== undefined) {
      this.deliver({
        type: 'response.output_audio_transcript.done',
        response_id: id,
        item_id: 'item_1',
        content_index: 0,
        transcript: this.reply.transcript,
      });
    }
    if (this.reply.lost) {
      this.readyState = CLOSED;
      this.emit('close', 1006);
      return;
    }
    this.deliver({
      type: 'response.done',
      response: {
        id,
        status: this.reply.status ?? 'completed',
        status_details: this.reply.statusDetails ?? null,
        metadata,
        ...(this.reply.usage ? { usage: this.reply.usage } : {}),
      },
    });
  }
}

/**
 * A socket factory whose every socket plays one scripted reply, and the sockets it has opened.
 *
 * @param reply - What each socket answers a `response.create` with.
 * @returns The factory to hand a provider, and the list its sockets are added to.
 */
export function scriptedRealtimeSockets(reply: ScriptedReply): {
  socketFactory: StreamingSocketFactory;
  sockets: ScriptedRealtimeSocket[];
} {
  const sockets: ScriptedRealtimeSocket[] = [];
  const socketFactory: StreamingSocketFactory = (url) => {
    const socket = new ScriptedRealtimeSocket(url, reply);
    sockets.push(socket);
    return socket as unknown as ReturnType<StreamingSocketFactory>;
  };
  return { socketFactory, sockets };
}
