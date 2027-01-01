/**
 * @module voice-pipeline/providers/DeepgramAuraStreamingTTS
 *
 * Streaming text-to-speech adapter for Deepgram Aura over WebSocket,
 * implementing {@link IStreamingTTS} / {@link StreamingTTSSession} for
 * {@link VoicePipelineOrchestrator}.
 *
 * ## Deepgram Aura WebSocket protocol
 *
 * - **Endpoint:** `wss://api.deepgram.com/v1/speak?model={voice}&encoding={enc}`
 *   (plus `mip_opt_out=true` when the provider or the session opts out of
 *   Deepgram's Model Improvement Program).
 * - **Authentication:** `Authorization: Token {apiKey}` header (same as REST).
 * - **Inbound (client to Deepgram):** JSON control frames:
 *   `{ "type": "Speak", "text": "..." }`, `{ "type": "Flush" }`, `{ "type": "Clear" }`.
 * - **Outbound (Deepgram to client):** BINARY audio frames, plus text JSON
 *   control frames (`{ "type": "Flushed" | "Cleared" | "Metadata" | "Warning" }`).
 *
 * Audio arrives as raw binary (unlike ElevenLabs, which base64-encodes audio
 * inside JSON), so the message handler branches on the `ws` `isBinary` flag.
 *
 * ## Sentence segments
 *
 * The session synthesizes one sentence segment at a time
 * ({@link SegmentSynthesisQueue}): each segment goes out as one `Speak`
 * followed by one `Flush`, and `Flushed`, which Deepgram sends once it has
 * returned the final audio for the text sent so far, completes it. The
 * segment's boundary ({@link TtsTextBoundary}) rides on the last frame
 * `Flushed` proves complete; every earlier frame carries none. Deepgram
 * answers its `Flush` messages in order, so a `Flushed` answers the oldest
 * `Flush` of the socket that none has answered yet, or, when its
 * `sequence_id` is the number the session gave one of them (counting a
 * socket's `Flush` messages from 0, the id Deepgram's `Flush` example is
 * answered with), that one and every one before it. Deepgram's reference
 * gives the id only as "The sequence ID of the response", and its JavaScript
 * SDK's wire tests answer a `Flush` with the id it carried, or 0, so an id
 * that names none of them, or none at all, answers by order. A
 * segment with no `Flushed` within five seconds ends without a boundary, and
 * the next segment waits for that late `Flushed`, at most five seconds more,
 * before it starts. Meanwhile the segment's late audio goes out as it comes,
 * without a boundary, while its reply is the session's: once the next reply's
 * text has arrived it is dropped, so no reply plays the tail of the one
 * before. The late `Flushed` of a segment that timed out completes nothing,
 * and a `Flushed` that answers no `Flush` of the socket is written as one
 * console warning line. After a `cancel()`
 * that cut a segment, Deepgram stops sending audio "as soon as possible" and
 * answers the `Clear` with `Cleared`: what arrives before the `Cleared` is the
 * cleared text's, so its audio is dropped and its `Flushed` completes nothing,
 * and the next segment starts at the `Cleared`, or one second after the cancel
 * without it. A wait that ends without the response it waited for gives the
 * socket up: Deepgram's audio names no segment, so what it still sent of the
 * old text after the next segment's `Speak` would play as that segment's, and
 * the old `Flushed` would complete it. The socket is closed, nothing it still
 * sends reaches the session, one console warning line says so, and the next
 * segment opens a fresh socket. When the wait was for the late `Flushed` of a
 * timed-out segment whose late audio would still play, the rest of that audio
 * is lost with the socket, so a `'warning'` says so instead, one console
 * warning line when nothing listens for it. A reply whose last segment timed
 * out completes its `flush()` at the timeout, before that late audio could
 * come: one `'warning'` goes out before its `flush_complete`, saying so, one
 * console warning line when nothing listens for it, so the reply is not taken
 * as heard whole, and the wait's end reports that loss no more. Deepgram takes at most 20 `Flush` messages in 60
 * seconds and answers the rest with a `Warning`: a segment that would pass that
 * limit is spoken without a `Flush`, the segments after it join it, each as its
 * own `Speak`, and one `Flush` once the window has passed completes them
 * together, so the boundary of that frame covers their joined text. A segment's
 * five seconds run from its `Flush`.
 *
 * ## Sockets
 *
 * `startSession()` opens the session's first socket; a socket that fails to
 * open rejects it. Deepgram closes a socket on its side too: one that has had
 * no message from the client in time (`1011`, `NET-0001`), and one past its
 * 60-minute limit. A socket closed between replies closes nothing and reports
 * nothing: the next reply's first segment opens a fresh socket, the reply's one
 * try, and a reply that follows a cut one takes the socket still opening. A
 * socket the session gave up for a response it did not send in time is
 * followed the same way, by the next segment's fresh socket, and so is one
 * Deepgram closes while the next segment waits for such a response: that
 * response cannot come any more, and nothing of the waiting segment was sent
 * on the socket. When that response is the late `Flushed` of a timed-out
 * segment whose late audio would still play, before the next reply's text has
 * come, the close also loses the rest of that audio: a `'warning'` names the
 * close, never `'error'`, so the reply is not taken as heard whole. A
 * socket that fails to open for a reply (refused, closed or failed before it
 * opens, or not open within eight seconds) is a `'warning'` naming the cause,
 * one console warning line when nothing listens for it, never `'error'`, and
 * the reply ends unplayed: its segments are dropped, the rest of its text is
 * not spoken, and its `flush()` completes with `flush_complete`; the reply after
 * it tries again. A socket Deepgram closes while a segment is in flight, sent
 * on it, is the reply's failure: `'error'` (`deepgram aura ws closed`,
 * with the close code and the cause when known), the segments end without a
 * boundary, a flush under way completes with `flush_complete`, and the session
 * closes. An error the socket reports once open is the cause of the close that
 * follows it, never an `'error'` of its own. `close()` emits `close` once.
 *
 * @see https://developers.deepgram.com/docs/tts-websocket
 * @see https://developers.deepgram.com/reference/text-to-speech/speak-streaming
 * @see https://developers.deepgram.com/docs/tts-ws-flush
 * @see https://developers.deepgram.com/docs/tts-ws-clear
 * @see https://developers.deepgram.com/docs/streaming-text-to-speech
 * @see https://developers.deepgram.com/docs/tts-troubleshooting-websocket-net-and-data-errors
 */

import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { awaitStreamingSocketFactory, discardStreamingSocket, type StreamingSocketFactory } from './streamingSocket.js';
import type {
  IStreamingTTS,
  StreamingTTSSession,
  StreamingTTSConfig,
  EncodedAudioChunk,
} from '../types.js';
import { SegmentSynthesisQueue } from './SegmentSynthesisQueue.js';
import type { TextSegment } from '../ttsTextBoundaries.js';
import type { ApiKeyPool, ApiKeyPoolConfig } from '../../../core/providers/ApiKeyPool.js';
import {
  createDeepgramKeyPool,
  deepgramHealthProbe,
  drawDeepgramKey,
  readDeepgramUpgradeRefusal,
  withReadyDeepgramKey,
} from './deepgramKeyPool.js';
import {
  defaultCapabilities,
  type HealthyProvider,
  type HealthCheckResult,
  type ProviderCapabilities,
} from '../HealthyProvider.js';
import { VoicePipelineError } from '../VoicePipelineError.js';
import { createContentSafeConsole } from '../../../core/logging/contentSafeConsole.js';

/** This module's fixed diagnostic origin; no runtime name enters telemetry. */
const console = createContentSafeConsole('voice');

const DEFAULT_VOICE = 'aura-2-thalia-en';
const DEFAULT_SAMPLE_RATE = 24_000;
/** How long a Deepgram socket has to open before it is given up. */
const CONNECT_TIMEOUT_MS = 8_000;
/** How long the next segment waits for the late `Flushed` of a segment that timed out. */
const STALE_FLUSHED_MS = 5_000;
/** How long the next segment waits for the `Cleared` that answers a `Clear`, one round trip. */
const CLEARED_MS = 1_000;
/** The most `Flush` messages Deepgram takes in {@link FLUSH_WINDOW_MS}. */
const FLUSH_LIMIT = 20;
/** Deepgram's window for the `Flush` limit, 60 seconds, with one second for the clocks on either side. */
const FLUSH_WINDOW_MS = 61_000;

/** Configuration for the {@link DeepgramAuraStreamingTTS} provider. */
export interface DeepgramAuraStreamingTTSConfig {
  /** Optional connecting socket factory. It supplies its own upgrade authentication. */
  socketFactory?: StreamingSocketFactory;
  /** Deepgram API key. */
  apiKey: string;
  /** Options for this provider's Deepgram key pool, or an existing pool to share. */
  keyPool?: ApiKeyPoolConfig | ApiKeyPool;
  /** Base WS URL. @default 'wss://api.deepgram.com/v1/speak' */
  baseUrl?: string;
  /**
   * Opt every session out of Deepgram's Model Improvement Program by sending
   * `mip_opt_out=true`: Deepgram keeps an opted-out request's data only for
   * the duration necessary to process the request. Off by default: Deepgram's
   * API reference asks callers to refer to its docs for pricing impacts before
   * setting it. A single session can opt out with
   * `providerOptions.mip_opt_out: true`; a session's `false` does not undo
   * this option.
   * @default false
   */
  mipOptOut?: boolean;
  /** Default Aura voice model. @default 'aura-2-thalia-en' */
  voice?: string;
  /** Chain priority. Lower values are tried first. @default 5 */
  priority?: number;
  /** Optional capability overrides. */
  capabilities?: Partial<ProviderCapabilities>;
  /** Injectable health probe for tests. */
  healthProbe?: (apiKey: string) => Promise<{ ok: boolean; status: number; latencyMs: number }>;
}

/**
 * Map the pipeline audio-format union to a Deepgram STREAMING `encoding` value.
 *
 * The `/v1/speak` WebSocket accepts ONLY raw encodings — Deepgram rejects the
 * upgrade with `HTTP 400 UNSUPPORTED_AUDIO_FORMAT: encoding=mp3 is not
 * supported for streaming requests, expected one of linear16, mulaw, alaw`
 * (verified live 2026-07-08; mp3/opus are REST-only). So the wire is ALWAYS
 * `linear16`; when the caller asked for a compressed container (mp3/opus) each
 * emitted chunk is wrapped as a standalone WAV so browser consumers that
 * decode chunks via `AudioContext.decodeAudioData()` keep working unchanged.
 */
function toDeepgramEncoding(format: 'pcm' | 'mp3' | 'opus'): {
  encoding: string;
  container: 'wav' | 'raw';
} {
  if (format === 'pcm') return { encoding: 'linear16', container: 'raw' };
  return { encoding: 'linear16', container: 'wav' };
}

/**
 * Wrap a raw 16-bit mono PCM buffer in a standalone RIFF/WAVE header so the
 * chunk is independently decodable (`decodeAudioData` needs a container).
 */
function wrapWav(pcm: Buffer, sampleRate: number): Buffer {
  const header = Buffer.alloc(44);
  const byteRate = sampleRate * 2; // mono, 16-bit
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.byteLength, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16); // fmt chunk size
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(2, 32); // block align
  header.writeUInt16LE(16, 34); // bits/sample
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.byteLength, 40);
  return Buffer.concat([header, pcm]);
}

/**
 * The close code of a socket and what is known of its cause, for a message:
 * ` (code 1011: NET-0001)`, ` (code 1011)`, ` (NET-0001)`, or nothing when the
 * close carried neither.
 */
function closeCode(code: unknown, detail = ''): string {
  const parts = [typeof code === 'number' ? `code ${code}` : '', detail].filter((part) => part.length > 0);
  return parts.length > 0 ? ` (${parts.join(': ')})` : '';
}

/** What a failure says, for a warning that names its cause. */
function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * A live streaming TTS session connected to Deepgram Aura via WebSocket.
 * Emits `audio`, `flush_complete`, `warning`, `error`, and `close`.
 */
class DeepgramAuraStreamingTTSSession extends EventEmitter implements StreamingTTSSession {
  /**
   * The current socket: the open one, or the one opening for a reply; `null` once Deepgram has closed it between
   * replies, the session has given it up for a response it did not send in time, a socket has failed to open, or the
   * session has closed.
   */
  private ws: WebSocket | null = null;
  /** Whether the current socket has opened. */
  private ready = false;
  /** The open of a socket for a reply, while it is under way: a segment that starts meanwhile waits for the same socket. */
  private opening?: Promise<WebSocket>;
  private closed = false;
  private readonly segments: SegmentSynthesisQueue;
  /**
   * Set while the next segment waits for a stale response: the late `Flushed`
   * of a segment that timed out, or the `Cleared` that answers a `Clear`. The
   * timer bounds the wait, and gives the socket up when it runs out.
   */
  private stale?: ReturnType<typeof setTimeout>;
  /**
   * Whether the session waits for the `Cleared` that answers a `Clear` it sent
   * while a segment was outstanding: until then Deepgram may still send audio
   * and a `Flushed` of the cleared text, which are dropped. The wait for a
   * stale response bounds it.
   */
  private clearing = false;
  /** When each `Flush` of the last {@link FLUSH_WINDOW_MS} was sent, oldest first, on every socket the session opened. */
  private readonly flushes: number[] = [];
  /** Whether the segment in flight waits for a `Flush` slot: a new segment then joins it. */
  private waitingForSlot = false;
  /** The number the next `Flush` on the current socket takes, counting from 0, as Deepgram's example answers a socket's first. */
  private nextFlushId = 0;
  /**
   * The `Flush` messages sent on the current socket that no `Flushed` has answered yet, oldest first: each with its
   * number and whether the segment in flight waits for it. The `Flush` of a segment that timed out stays until its
   * late `Flushed` comes, which then completes nothing; a `Clear` settles them all.
   */
  private readonly unanswered: Array<{ id: number; flight: boolean }> = [];
  /** Set when a reply's socket failed to open before the reply's `flush()` came: the rest of its text is dropped until then. */
  private failed = false;
  /** Set by `flush()`: the reply's text has all been given, so the next `pushTokens()` starts the next reply. */
  private replyEnded = false;
  /**
   * Set when the next reply's text arrives while the next segment waits for the late `Flushed` of a timed-out segment
   * of the reply before: until the wait ends, Deepgram's audio is that segment's, which no reply plays any more.
   */
  private dropStale = false;
  /**
   * Set when a flush completed while the late `Flushed` of its reply's timed-out last segment was waited for, and its
   * `'warning'` said that the rest of that segment's audio may never come: the wait's end does not report that loss again.
   */
  private lateReported = false;
  /** How many times `cancel()` or `close()` has cut the session: a flush a warning's listener cut takes no `flush_complete`. */
  private cuts = 0;
  /** How many `flush()` calls wait for the queue. */
  private flushCalls = 0;
  private readonly voice: string;
  private readonly encoding: string;
  private readonly container: 'wav' | 'raw';
  private readonly sampleRate: number;
  private readonly mipOptOut: boolean;

  constructor(
    private readonly config: DeepgramAuraStreamingTTSConfig,
    private readonly keyPool: ApiKeyPool,
    sessionConfig: StreamingTTSConfig
  ) {
    super();
    this.voice = sessionConfig.voice ?? config.voice ?? DEFAULT_VOICE;
    const mapped = toDeepgramEncoding(sessionConfig.format ?? 'mp3');
    this.encoding = mapped.encoding;
    this.container = mapped.container;
    this.sampleRate = sessionConfig.sampleRate ?? DEFAULT_SAMPLE_RATE;
    this.mipOptOut = config.mipOptOut === true || sessionConfig.providerOptions?.mip_opt_out === true;
    this.segments = new SegmentSynthesisQueue({
      start: (segment, signal) => this.speak(segment, signal),
      // A segment arriving while the one in flight waits for a Flush slot is spoken now and completed with it.
      extend: (segment) => this.speakMore(segment),
      emit: (chunk) => this.emit('audio', chunk),
      flushed: () => this.flushCompleted(),
      // The segment's Flush is still outstanding: its Flushed may yet come, and must not complete the next segment.
      timedOut: () => {
        for (const flush of this.unanswered) flush.flight = false;
        this.holdFor(STALE_FLUSHED_MS);
      },
    });
  }

  /** Opens the session's first socket through the same pool as its reconnects. */
  async connect(): Promise<void> {
    await this.keyPool.ready();
    await this.socket();
  }

  /**
   * Opens a socket, which becomes the session's current one as it is created,
   * and resolves once it is open. Deepgram needs no beginning-of-stream
   * handshake. The `Flush` numbering starts again at 0 on it.
   *
   * The open settles exactly once, and every failure rejects it, never an
   * `'error'`, which at `startSession()` would find no listener: an unlistened
   * emit throws, and the open would never settle. A refused upgrade rejects
   * with Deepgram's response body (`unexpected-response`), which names the
   * offending parameter, such as UNSUPPORTED_AUDIO_FORMAT; so does a socket
   * that fails or closes before it opens, or that has not opened within eight
   * seconds. A socket given up is closed and no longer the session's, so
   * nothing it reports later changes anything.
   */
  private async open(apiKey: string): Promise<WebSocket> {
    if (this.closed) return Promise.reject(new Error('deepgram aura session closed'));
    const wsBase = this.config.baseUrl ?? 'wss://api.deepgram.com/v1/speak';
    const params = new URLSearchParams({ model: this.voice, encoding: this.encoding });
    // linear16 (raw PCM) requires an explicit sample_rate; container formats infer it.
    if (this.encoding === 'linear16') params.set('sample_rate', String(this.sampleRate));
    if (this.mipOptOut) params.set('mip_opt_out', 'true');
    const url = `${wsBase}?${params.toString()}`;
    const deadline = Date.now() + CONNECT_TIMEOUT_MS;
    const timeout = new Error(`deepgram aura ws connect timed out after ${CONNECT_TIMEOUT_MS}ms`);
    const ws = this.config.socketFactory ? await awaitStreamingSocketFactory(this.config.socketFactory, url, deadline, timeout) : new WebSocket(url, {
      headers: { Authorization: `Token ${apiKey}` },
    });
    if (this.closed) { discardStreamingSocket(ws); throw new Error('deepgram aura session closed'); }
    return new Promise<WebSocket>((resolve, reject) => {
      let settled = false;
      /** The error the socket reported once open; the close that follows names it. */
      let failure: Error | undefined;
      this.ws = ws;
      this.ready = false;
      this.nextFlushId = 0;
      this.unanswered.length = 0;
      const timer = setTimeout(() => giveUp(timeout), Math.max(0, deadline - Date.now()));
      const giveUp = (err: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.ws === ws) this.ws = null;
        ws.close();
        reject(err);
      };

      // The server refused the upgrade (4xx/5xx). Read the response body: Deepgram names the offending parameter in it.
      ws.on('unexpected-response', (_req, res) => {
        readDeepgramUpgradeRefusal(res, 'deepgram aura ws rejected', giveUp);
      });

      ws.on('open', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        // A close() while the socket opened made it no one's: it closes unused.
        if (this.ws !== ws) {
          ws.close(1000, 'session closed');
          reject(new Error('deepgram aura session closed'));
          return;
        }
        this.ready = true;
        resolve(ws);
      });
      // Before the socket opens the error fails the open. Once it is open, ws closes the socket next, and that close
      // names this error as its cause.
      ws.on('error', (err: Error) => {
        if (!settled) giveUp(err);
        else failure = err;
      });
      ws.on('message', (data: Buffer, isBinary: boolean) => {
        if (this.ws === ws) this._handleMessage(data, isBinary);
      });
      ws.on('close', (code: number, reason?: Buffer) => {
        if (!settled) {
          giveUp(new Error(`deepgram aura ws closed before the upgrade completed${closeCode(code)}`));
          return;
        }
        // The session's own close() has emitted close, and a socket the session no longer holds reports nothing.
        if (this.ws !== ws || this.closed) return;
        this.ws = null;
        this.ready = false;
        const detail = failure ? failure.message : reason && reason.length > 0 ? reason.toString('utf-8') : '';
        this.socketClosed(`deepgram aura ws closed${closeCode(code, detail)}`);
      });
    });
  }

  /**
   * The current socket closed at Deepgram's hand. With a segment in flight,
   * sent on that socket, the reply has lost its audio: `'error'` names the
   * close, the segments end without a boundary, a flush under way completes
   * with `flush_complete`, and the session closes. With none in flight it
   * closes nothing, between replies or while the next segment waits for a
   * stale response (the late `Flushed` of a timed-out segment, the `Cleared`
   * that answers a `Clear`): nothing of the waiting segment was sent on the
   * socket, the response waited for cannot come any more, and the next
   * segment starts on a fresh socket. A close while the late `Flushed` of a
   * timed-out segment is waited for, and its late audio would still play
   * ({@link lateAudioOwed}), takes the rest of that audio with it: one
   * `'warning'` names the close, so the reply is not taken as heard whole.
   *
   * @param message - The loss, with the close code and the cause when known.
   */
  private socketClosed(message: string): void {
    this.unanswered.length = 0;
    if (!this.segments.hasInFlight) {
      const lost = this.lateAudioOwed();
      this.release();
      if (lost) {
        this.warnOf(new Error(`${message} while the next segment waited for the late Flushed of a segment that timed out; what of that segment's audio had not come is lost`));
      }
      return;
    }
    this.closed = true;
    this._emitErrorSafe(new Error(message));
    // The segments in flight and queued end without a boundary, and a flush under way completes, so the reply ends.
    this.segments.lost();
    this.release();
    this.emit('close');
  }

  /**
   * Emit `'error'` only when a listener exists — an unlistened EventEmitter
   * `'error'` throws and takes the whole process down as an uncaughtException.
   */
  private _emitErrorSafe(err: Error): void {
    if (this.listenerCount('error') > 0) {
      this.emit('error', err);
    } else {
      console.warn('[deepgram-aura] session error (no listener attached):', err.message);
    }
  }

  /**
   * Reports a failure the session goes on after. `'error'` must not carry it:
   * the orchestrator ends the session on a TTS session's `'error'`. A
   * `'warning'` listener gets it; with none, it is one console warning line.
   */
  private warnOf(warning: Error): void {
    if (this.listenerCount('warning') > 0) this.emit('warning', warning);
    else console.warn(`[deepgram-aura] ${warning.message}`);
  }

  /**
   * Feeds the text to the segmenter; each sentence it completes is queued and
   * synthesized in turn. The rest of a reply whose socket failed to open is
   * dropped. The first text after a `flush()` starts the next reply: from then
   * on, what a timed-out segment of the reply before still sends is dropped.
   */
  pushTokens(tokens: string): void {
    if (this.closed || this.failed) return;
    if (this.replyEnded) {
      this.replyEnded = false;
      // The reply before has ended: the late audio of its timed-out segment must not play as this reply's.
      if (this.stale !== undefined && !this.clearing) this.dropStale = true;
    }
    this.segments.push(tokens);
  }

  /**
   * Queues the final, unterminated segment and resolves once every queued
   * segment has completed or timed out; `flush_complete` goes out once, then,
   * after a `'warning'` when the last segment timed out and its late audio
   * would still play ({@link flushCompleted}).
   * A cancel or `close()` ends the wait without `flush_complete`; a socket
   * Deepgram closes mid-reply ends it with `flush_complete`, after the
   * `'error'` that reports the lost reply, and so does a socket that fails to
   * open for the reply, after its warning. The flush of a reply whose socket
   * failed to open completes at once, and the next reply opens one again.
   */
  async flush(): Promise<void> {
    if (this.closed) return;
    this.failed = false;
    this.replyEnded = true;
    this.flushCalls++;
    try {
      await this.segments.flush();
    } finally {
      this.flushCalls--;
    }
  }

  /**
   * Drops the queued segments, the held frame and the segment in flight, and
   * sends `Clear` on an open socket, which discards the server's buffered text
   * and audio without tearing down the socket. The session stays usable: when
   * a segment was outstanding, what Deepgram sends before the `Cleared` that
   * answers the `Clear` belongs to the cleared text, so its audio is dropped
   * and its `Flushed` completes nothing, and the next segment starts at the
   * `Cleared`, or after one second without it, on a fresh socket, the one that
   * did not answer given up ({@link staleWaitEnded}). A socket still opening is
   * sent nothing: the next reply takes it.
   */
  cancel(): void {
    this.cuts++;
    const outstanding = this.segments.hasInFlight || this.stale !== undefined || this.unanswered.length > 0;
    this.segments.cancel();
    this.failed = false;
    // The Clear settles every Flush sent so far: a Flushed that answers one, before the Cleared, completes nothing.
    this.unanswered.length = 0;
    if (!this.isOpen()) {
      this.release();
      return;
    }
    this.send({ type: 'Clear' });
    if (outstanding) {
      this.clearing = true;
      this.holdFor(CLEARED_MS);
    }
  }

  /**
   * Ends the session: the segments are dropped, the socket is closed, and `close` is emitted, once. The socket's
   * closing handshake, when it completes, emits nothing more, and a socket still opening is closed as it opens.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.cuts++;
    this.segments.cancel();
    this.release();
    const ws = this.ws;
    this.ws = null;
    this.ready = false;
    if (ws && ws.readyState === WebSocket.OPEN) ws.close(1000, 'session closed');
    this.emit('close');
  }

  /** Whether the current socket is open: it has opened, and is not closing. */
  private isOpen(): boolean {
    return this.ws !== null && this.ready && this.ws.readyState === WebSocket.OPEN;
  }

  /** Sends one control message; a socket that is not open ends the segment being started without a boundary. */
  private send(message: { type: string; text?: string }): void {
    if (!this.isOpen()) throw new Error('deepgram aura ws is not open');
    this.ws!.send(JSON.stringify(message));
  }

  /**
   * Starts one segment: its `Speak`, then its `Flush` now or once a slot frees
   * ({@link speakOn}). On an open socket the `Speak` goes out within the call,
   * so the text a caller pushes reaches Deepgram in the same turn. With none,
   * Deepgram having closed the last one between replies, the segment waits for
   * a fresh socket first ({@link reopenThenSpeak}).
   */
  private speak(segment: TextSegment, signal: AbortSignal): void | Promise<void> {
    if (this.isOpen()) return this.speakOn(segment, signal);
    return this.reopenThenSpeak(segment, signal);
  }

  /** Sends the segment's `Speak` on the open socket, and its `Flush` now, or once a slot frees ({@link flushWhenSlotFrees}). */
  private speakOn(segment: TextSegment, signal: AbortSignal): void | Promise<void> {
    this.send({ type: 'Speak', text: segment.text });
    if (this.flushSlotFree()) {
      this.sendFlush();
      return undefined;
    }
    return this.flushWhenSlotFrees(signal);
  }

  /**
   * Opens a fresh socket for the segment, or waits for the one opening, then
   * sends the segment. A cancel or a close meanwhile sends nothing. A socket
   * that fails to open ends the reply with a warning ({@link endReply}), never
   * the session.
   */
  private async reopenThenSpeak(segment: TextSegment, signal: AbortSignal): Promise<void> {
    try {
      await this.socket();
    } catch (err) {
      // A cancel or a close while the socket opened is no failure of the reply.
      if (signal.aborted || this.closed) return;
      this.warnOf(new Error(`deepgram aura ws failed to open for a reply (${messageOf(err)}); the reply ends unplayed`));
      this.endReply();
      return;
    }
    if (signal.aborted || this.closed) return;
    await this.speakOn(segment, signal);
  }

  /** The open socket: the current one, the one opening, or a fresh one. */
  private socket(): Promise<WebSocket> {
    if (this.isOpen()) return Promise.resolve(this.ws!);
    this.opening ??= withReadyDeepgramKey(this.keyPool, (apiKey) => this.open(apiKey)).finally(() => {
      this.opening = undefined;
    });
    return this.opening;
  }

  /**
   * The reply ends unplayed: the segment in flight and the queued ones are
   * dropped, a `flush()` already waiting completes with `flush_complete`, and
   * until the reply's `flush()` comes the rest of its text is dropped. The
   * session stays open: the next reply opens a socket again.
   */
  private endReply(): void {
    if (this.flushCalls === 0) this.failed = true;
    this.segments.lost();
  }

  /** Whether another `Flush` may go out now: fewer than {@link FLUSH_LIMIT} went out in the last {@link FLUSH_WINDOW_MS}. */
  private flushSlotFree(): boolean {
    const since = Date.now() - FLUSH_WINDOW_MS;
    while (this.flushes.length > 0 && this.flushes[0]! <= since) this.flushes.shift();
    return this.flushes.length < FLUSH_LIMIT;
  }

  /** Sends the segment in flight's `Flush`, counts it against the window, and numbers it; the `Flushed` that answers it completes the segment. */
  private sendFlush(): void {
    this.send({ type: 'Flush' });
    this.flushes.push(Date.now());
    this.unanswered.push({ id: this.nextFlushId++, flight: true });
  }

  /**
   * Waits for a `Flush` slot, then sends the `Flush`; a cancel or a close (`signal`) ends the wait with nothing sent.
   * The segments that arrive meanwhile join the one in flight ({@link speakMore}).
   */
  private async flushWhenSlotFrees(signal: AbortSignal): Promise<void> {
    this.waitingForSlot = true;
    try {
      while (!this.flushSlotFree()) {
        await this.slotTimer(this.flushes[0]! + FLUSH_WINDOW_MS - Date.now(), signal);
        if (signal.aborted) return;
      }
    } finally {
      this.waitingForSlot = false;
    }
    this.sendFlush();
  }

  /** Resolves after `ms`, or at once when `signal` aborts. */
  private slotTimer(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const done = (): void => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, ms));
      signal.addEventListener('abort', done, { once: true });
    });
  }

  /**
   * Speaks a segment that joins the one waiting for a `Flush` slot, so one `Flush` completes them together; `false`
   * leaves it queued, when no segment waits for a slot or the socket is not open.
   */
  private speakMore(segment: TextSegment): boolean {
    if (!this.waitingForSlot) return false;
    try {
      this.send({ type: 'Speak', text: segment.text });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Keeps the next segment from starting until a stale `Flushed` or a `Cleared` arrives, or `ms` have passed, when the
   * socket is given up ({@link staleWaitEnded}).
   */
  private holdFor(ms: number): void {
    if (this.stale !== undefined) clearTimeout(this.stale);
    this.segments.hold();
    this.stale = setTimeout(() => this.staleWaitEnded(), ms);
  }

  /**
   * The wait for a stale response ran out: the late `Flushed` of a segment that timed out, or the `Cleared` that
   * answers a `Clear`, has not come. Deepgram may still send the old text's audio, and the `Flushed` that answers its
   * `Flush`, after the next segment's `Speak`, and its audio names no segment, so nothing would tell them from that
   * segment's. The socket is given up: closed, and no longer the session's, so nothing it still sends reaches the
   * session, and one console warning line says so. The next segment opens a fresh socket, as a reply does after
   * Deepgram closed the idle one. A late `Flushed` given up while the timed-out segment's late audio would still play
   * ({@link lateAudioOwed}) takes the rest of that audio with the socket: a `'warning'` says so in place of the console
   * line, which it still is when nothing listens, so the reply is not taken as heard whole.
   */
  private staleWaitEnded(): void {
    const ws = this.ws;
    if (ws && this.isOpen()) {
      const awaited = this.clearing ? 'Cleared' : 'Flushed';
      const lost = this.lateAudioOwed();
      this.ws = null;
      this.ready = false;
      this.unanswered.length = 0;
      ws.close(1000, 'response overdue');
      if (lost) {
        this.warnOf(new Error("no Flushed came within its wait; the socket is closed, the next segment opens a fresh one, and what of the timed-out segment's audio had not come is lost"));
      } else {
        console.warn(`[deepgram-aura] no ${awaited} came within its wait; the socket is closed, and the next segment opens a fresh one`);
      }
    }
    this.release();
  }

  /**
   * Whether the session waits for the late `Flushed` of a segment that timed out while that segment's late audio would
   * still play: not the `Cleared` of a `Clear`, whose audio is dropped, and not once the next reply's text has come,
   * from when it is dropped too, nor once a flush that completed meanwhile has warned of it ({@link flushCompleted}).
   * A wait that ends without that `Flushed`, the socket closed or given up, then loses what of the segment's audio had
   * not come.
   */
  private lateAudioOwed(): boolean {
    return this.stale !== undefined && !this.clearing && !this.dropStale && !this.lateReported;
  }

  /**
   * Every segment of a `flush()` has ended: `flush_complete` goes out. When the reply's last segment timed out and its
   * late audio would still play ({@link lateAudioOwed}), nothing proves the rest of that audio will come, so a
   * `'warning'` says so first, one console warning line when nothing listens for it, and the reply is not taken as
   * heard whole; the wait's end, the late `Flushed`, a close or the socket given up, reports that loss no more. A
   * listener of that warning that calls `cancel()` or `close()` ends the flush as those do, without `flush_complete`.
   */
  private flushCompleted(): void {
    if (this.lateAudioOwed()) {
      const cuts = this.cuts;
      this.lateReported = true;
      this.warnOf(new Error("the reply's last segment had no Flushed within its wait; its flush completes before the rest of that segment's audio is known to have come"));
      if (this.cuts !== cuts) return;
    }
    this.emit('flush_complete');
  }

  /**
   * The stale response arrived, or its wait ran out and the socket was given up: the next segment may start, and
   * Deepgram's audio is the session's again. The `Flush` of a timed-out segment stays unanswered while the next segment
   * waits for its `Flushed`, which completes nothing.
   */
  private release(): void {
    this.clearing = false;
    this.dropStale = false;
    this.lateReported = false;
    if (this.stale === undefined) return;
    clearTimeout(this.stale);
    this.stale = undefined;
    this.segments.release();
  }

  /**
   * A `Flushed`: Deepgram has sent the final audio of the text before the
   * `Flush` it answers. Deepgram answers in order, so it answers the `Flush`
   * its `sequence_id` names when that one is unanswered, with every unanswered
   * `Flush` before it, and else the oldest unanswered one. It completes the
   * segment in flight when it answers that segment's `Flush`; the late one of
   * a segment that timed out completes nothing, and ends the next segment's
   * wait. A wait that ended without it gave its socket up, so it no longer
   * reaches the session. One that finds no `Flush` unanswered completes
   * nothing and is written as one console warning line. Before the `Cleared`
   * that answers a `Clear`, a `Flushed` is the cleared text's and is dropped.
   *
   * @param sequenceId - The message's `sequence_id`.
   */
  private flushed(sequenceId: unknown): void {
    // A Flushed before the Cleared answers a Flush of the cleared text: it completes nothing and ends no wait.
    if (this.clearing) return;
    const id = typeof sequenceId === 'number' && Number.isInteger(sequenceId) ? sequenceId : undefined;
    const named = id === undefined ? -1 : this.unanswered.findIndex((flush) => flush.id === id);
    const answered = this.unanswered.splice(0, named >= 0 ? named + 1 : 1);
    if (answered.length === 0) {
      console.warn(`[deepgram-aura] a Flushed with sequence_id ${id ?? 'none'} answers no Flush of the socket; it completes nothing`);
      return;
    }
    if (answered.some((flush) => flush.flight)) {
      this.segments.completed();
      return;
    }
    // The late Flushed of a segment that timed out: it completes nothing, and the next segment waits for it no more.
    if (this.stale !== undefined) {
      this.release();
      return;
    }
    console.warn(`[deepgram-aura] a Flushed with sequence_id ${id ?? 'none'} answers the Flush of a segment that timed out; it completes nothing`);
  }

  private _handleMessage(data: Buffer, isBinary: boolean): void {
    if (isBinary) {
      // Audio sent before Deepgram read the Clear is the cleared text's, and audio of a timed-out segment of the reply
      // before, once the next reply has begun, is that reply's: no reply plays it.
      if (this.clearing || this.dropStale) return;
      const pcmBuffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
      // The wire is always linear16 (see toDeepgramEncoding): uncompressed
      // 16-bit mono at sampleRate * 2 bytes/sec — duration derives from the
      // RAW pcm bytes, before any container wrapping.
      const durationMs = Math.round((pcmBuffer.byteLength / (this.sampleRate * 2)) * 1000);
      // Compressed-container callers (mp3/opus) get each chunk wrapped as a
      // standalone WAV so per-chunk `decodeAudioData()` consumers work
      // unchanged; explicit 'pcm' callers get the raw samples.
      const audioBuffer =
        this.container === 'wav' ? wrapWav(pcmBuffer, this.sampleRate) : pcmBuffer;
      const chunk: EncodedAudioChunk = {
        audio: audioBuffer,
        format: 'pcm',
        container: this.container,
        sampleRate: this.sampleRate,
        durationMs,
        // Legacy: the text of the segment in flight, never read as the text this frame plays.
        text: this.segments.inFlightText,
      };
      this.segments.frame(chunk);
      return;
    }

    // Text control frame.
    let msg: { type?: string; sequence_id?: unknown };
    try {
      msg = JSON.parse(data.toString('utf-8'));
    } catch {
      return;
    }
    if (msg.type === 'Flushed') {
      this.flushed(msg.sequence_id);
    } else if (msg.type === 'Cleared') {
      // Everything sent before the Clear is settled: no Flushed of a cleared segment can follow.
      this.release();
    }
    // Metadata / Warning frames are ignored.
  }
}

/**
 * Streaming TTS provider that creates Deepgram Aura WebSocket sessions.
 * Implements {@link IStreamingTTS} for use with {@link VoicePipelineOrchestrator}.
 *
 * @example
 * ```typescript
 * const tts = new DeepgramAuraStreamingTTS({ apiKey: process.env.DEEPGRAM_API_KEY! });
 * const session = await tts.startSession({ voice: 'aura-2-arcas-en' });
 * session.on('audio', (chunk) => transport.sendAudio(chunk));
 * session.pushTokens('Hello there!');
 * await session.flush();
 * ```
 */
export class DeepgramAuraStreamingTTS implements IStreamingTTS, HealthyProvider {
  readonly providerId = 'deepgram-aura';
  readonly priority: number;
  readonly capabilities: ProviderCapabilities;
  private readonly keyPool: ApiKeyPool;
  private readonly healthProbe: NonNullable<DeepgramAuraStreamingTTSConfig['healthProbe']>;

  constructor(private readonly config: DeepgramAuraStreamingTTSConfig) {
    const target = { baseUrl: config.baseUrl, endpoint: 'speak' as const };
    this.keyPool = createDeepgramKeyPool(config.apiKey, config.keyPool, target);
    this.priority = config.priority ?? 5;
    this.capabilities = defaultCapabilities({
      languages: ['*'],
      streaming: true,
      costTier: 'cheap',
      latencyClass: 'realtime',
      ...(config.capabilities ?? {}),
    });
    this.healthProbe = config.healthProbe ?? ((key) => deepgramHealthProbe(key, target));
  }

  async healthCheck(): Promise<HealthCheckResult> {
    if (!this.keyPool.hasKeys) {
      return { ok: false, error: { class: 'auth', message: 'no api key available' } };
    }
    try {
      const res = await this.healthProbe(await drawDeepgramKey(this.keyPool));
      if (res.ok) return { ok: true, latencyMs: res.latencyMs };
      const classified = VoicePipelineError.classifyError(new Error(`HTTP ${res.status}`), {
        kind: 'tts',
        provider: this.providerId,
      });
      return {
        ok: false,
        latencyMs: res.latencyMs,
        error: { class: classified.errorClass, message: `HTTP ${res.status}` },
      };
    } catch (err) {
      const classified = VoicePipelineError.classifyError(err, {
        kind: 'tts',
        provider: this.providerId,
      });
      return { ok: false, error: { class: classified.errorClass, message: classified.message } };
    }
  }

  async startSession(config?: StreamingTTSConfig): Promise<StreamingTTSSession> {
    const session = new DeepgramAuraStreamingTTSSession(this.config, this.keyPool, config ?? {});
    await session.connect();
    return session;
  }
}
